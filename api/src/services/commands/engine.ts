import type { Browser, Protocol } from "puppeteer-core";
import {
  commandHash,
  isMutating,
  requestSchema,
  scopedKey,
  type Command,
  type CommandRequest,
} from "./commands.js";
import { dialogHint, openDialog, type Dialog } from "./dialogs.js";
import { statusFor, type RequestErrorCode } from "./errors.js";
import {
  crashedTab,
  dialogNote,
  execute,
  heldNote,
  observe,
  openDialogOn,
  pageInfo,
  watchBlocking,
  type Context,
} from "./handlers/index.js";
import {
  deprecationHeader,
  legacyControlSchema,
  upgradeLegacy,
  type LegacyControl,
  type LegacyRequest,
} from "./legacy.js";
import { noteChangedFields } from "../human-control/fields.js";
import { needsPerson } from "../human-control/needs-person.js";
import { hideIn } from "../human-control/person-values.js";
import { isFinal, type ErrorInfo, type Execution, type ExecutionState } from "./records.js";
import { combine, errorInfo, within } from "./results.js";
import {
  ActiveSession,
  Counters,
  DEFAULT_ENGINE_LIMITS,
  STEP_MS,
  type EngineHost,
  type EngineLimits,
  type Job,
} from "./session.js";
import { handleGroup } from "./targets.js";
import { OpenDialogs, type Tab } from "./tabs.js";

export type { EngineHost, EngineLimits } from "./session.js";

const BLOCKED_GRACE_MS = 200;

const BLOCKED = Symbol("blocked");

const RECOVERS = new Set(["navigate", "reload"]);

const MAX_IDEMPOTENCY_KEY = 255;

/** After a person used the browser, one of these has to come before the next change. */
const SHOWS_PAGE = new Set(["snapshot", "navigate", "screenshot"]);

const MAX_DIALOG_TEXT = 500;

const READ_FIRST = {
  person: "A person used the browser, so the page may be another one now. Read it first.",
  paused: "The browser was paused, so the page may have changed. Read it first.",
};

function changesBeforeReading(commands: Command[]): boolean {
  const first = commands.findIndex((command) => SHOWS_PAGE.has(command.command));
  const before = commands.slice(0, first < 0 ? undefined : first);
  // An open dialog has to be answered before the page can be read.
  return before.some((command) => isMutating(command) && command.command !== "dialog");
}

/** A dialog as the person sees it. */
export interface PageDialog {
  id: string;
  target: string;
  type: string;
  message: string;
}

export interface EngineOptions {
  limits?: Partial<EngineLimits>;
  now?: () => number;
}

export interface EngineRequest {
  sessionId: string;
  idempotencyKey?: string;
  body: unknown;
}

export interface EngineResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export class CommandEngine {
  private active: ActiveSession | null = null;
  private readonly counters = new Counters();
  private readonly openDialogs = new OpenDialogs();
  private browser: Browser | null = null;
  private ready = false;
  private readonly limits: EngineLimits;
  private readonly now: () => number;

  constructor(
    private readonly host: EngineHost,
    options: EngineOptions = {},
  ) {
    this.limits = { ...DEFAULT_ENGINE_LIMITS, ...options.limits };
    this.now = options.now ?? Date.now;
  }

  prepare(sessionId: string) {
    if (this.active) {
      this.end(this.active);
    }
    const active: ActiveSession = new ActiveSession(
      sessionId,
      this.host,
      this.limits,
      this.now,
      {
        dialogOpened: (tab, event) => this.dialogOpened(active, tab, event),
        dialogClosed: (tab, event) => this.dialogClosed(active, tab, event),
        closed: (tab) => {
          const dialog = openDialogOn(active, tab.id);
          if (dialog) {
            this.closeDialog(dialog);
          }
        },
      },
      this.counters,
      this.openDialogs,
    );
    this.active = active;
    this.ready = false;
  }

  browserLaunched(browser: Browser) {
    if (this.browser === browser) {
      return;
    }
    this.browser = browser;
    this.ready = false;
    this.openDialogs.attach(browser);
    this.active?.tabs.detach();
  }

  browserReady() {
    const browser = this.host.browser();
    if (!browser) {
      return;
    }
    this.browser = browser;
    this.ready = true;
    this.openDialogs.attach(browser);
    const active = this.active;
    if (active) {
      active.browser = browser;
      active.tabs.attach(browser);
      active.downloads.attach(this.host.downloadEvents());
      void this.pump(active);
    }
  }

  browserClosed(browser: Browser) {
    if (this.browser !== browser) {
      return;
    }
    this.browser = null;
    this.ready = false;
    this.openDialogs.detach();
    const active = this.active;
    if (active?.browser === browser) {
      this.restart(active);
    }
    active?.tabs.detach();
  }

  pageChanged() {
    this.active?.records.bump();
  }

  busy(): boolean {
    const active = this.active;
    return !!active && (active.running !== null || active.queue.length > 0);
  }

  sessionEnded() {
    if (this.active) {
      this.end(this.active);
      this.active = null;
    }
  }

  async handle(request: EngineRequest): Promise<EngineResponse> {
    return this.forAi(() =>
      this.dispatch(request).catch((error) =>
        internal(error, request.idempotencyKey !== undefined || carriesAfter(request.body)),
      ),
    );
  }

  /**
   * Nothing gets out while a person uses the browser, also not what started before. Afterwards,
   * what they typed is hidden in every answer.
   */
  private async forAi(run: () => Promise<EngineResponse>): Promise<EngineResponse> {
    const { control } = this.host;
    if (control?.isPerson) return inUse();
    const response = await run();
    if (!control) return response;
    if (control.isPerson) return inUse();
    return { ...response, body: hideIn(response.body, (text) => control.values.hide(text)) };
  }

  /** Stops what runs and what waits, between two inputs. Resolves when it has stopped. */
  async stopWork(graceMs: number): Promise<void> {
    const active = this.active;
    if (!active) return;
    const error = { code: "person_in_control", message: "A person took over the browser." };
    for (const job of active.queue.splice(0)) {
      this.finish(active, job.execution, "cancelled", error);
    }
    const job = active.running;
    if (!job) return;
    job.cancelled = true;
    const inflight = job.inflight;
    await within(
      Promise.resolve(inflight).catch(() => undefined),
      graceMs,
    );
    // It can send no more input from here on, even if it goes on waiting for the page.
    this.interrupted(job, error);
    this.finish(active, job.execution, "cancelled", error);
    await within(
      Promise.resolve(this.activeTab(job)?.release()).catch(() => undefined),
      graceMs,
    );
  }

  private activeTab(job: Job): Tab | undefined {
    return job.tab ? this.active?.tabs.get(job.tab) : undefined;
  }

  tabs(): Tab[] {
    return this.active?.tabs.list() ?? [];
  }

  /** The dialog that holds up a tab, for the person who uses the browser. */
  openDialog(): PageDialog | undefined {
    for (const tab of this.tabs()) {
      const dialog = tab.blocking && openDialogOn(this.active!, tab.id);
      if (!dialog) continue;
      const { id, type, message } = dialog;
      return { id, target: tab.targetId, type, message: message.slice(0, MAX_DIALOG_TEXT) };
    }
    return undefined;
  }

  /** False when another dialog is open by now, which nobody has seen yet. */
  async answerDialog(tab: Tab, id: string, accept: boolean): Promise<boolean> {
    const dialog = tab.blocking ? openDialogOn(this.active!, tab.id) : undefined;
    if (dialog?.id !== id) return false;
    // Without a text, the page would get an empty one.
    const text = accept && dialog.type === "prompt" ? dialog.defaultPrompt ?? "" : undefined;
    await tab.answerDialog(accept, text);
    return true;
  }

  /** True while a file arrives. Pausing then would break it off. */
  downloading(): boolean {
    return this.active?.downloads.running() ?? false;
  }

  executionStatus(sessionId: string, id: string): Promise<EngineResponse> {
    return this.control(sessionId, (active, deadline) => this.status(active, id, deadline));
  }

  cancelExecution(sessionId: string, id: string): Promise<EngineResponse> {
    return this.control(sessionId, (active, deadline) => this.cancel(active, id, deadline));
  }

  private async control(
    sessionId: string,
    run: (active: ActiveSession, deadline: number) => Promise<EngineResponse>,
  ): Promise<EngineResponse> {
    return this.forAi(() => this.runControl(sessionId, run));
  }

  private async runControl(
    sessionId: string,
    run: (active: ActiveSession, deadline: number) => Promise<EngineResponse>,
  ): Promise<EngineResponse> {
    try {
      const deadline = this.now() + this.limits.responseDeadlineMs;
      const active = this.live(sessionId);
      if (!active) {
        return ended(sessionId);
      }
      active.records.sweep();
      return await run(active, deadline);
    } catch (error) {
      return internal(error, true);
    }
  }

  private live(sessionId: string): ActiveSession | null {
    const active = this.active;
    if (!active || active.id !== sessionId) {
      return null;
    }
    if (this.host.released(active.id)) {
      this.sessionEnded();
      return null;
    }
    return active;
  }

  private async dispatch(request: EngineRequest): Promise<EngineResponse> {
    const deadline = this.now() + this.limits.responseDeadlineMs;
    const active = this.live(request.sessionId);
    if (!active) {
      return ended(request.sessionId);
    }
    const key = request.idempotencyKey;
    if (key !== undefined && (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY)) {
      return failure(
        "invalid_request",
        `Idempotency-Key must be 1 to ${MAX_IDEMPOTENCY_KEY} characters.`,
      );
    }
    const legacy = upgradeLegacy(request.body);
    const response = await this.accept(active, key, legacy, deadline);
    return { ...response, headers: { ...response.headers, ...deprecationHeader(legacy.forms) } };
  }

  private async accept(
    active: ActiveSession,
    key: string | undefined,
    legacy: LegacyRequest,
    deadline: number,
  ): Promise<EngineResponse> {
    if (legacy.mixed) {
      return failure("invalid_request", "Send a control command on its own.");
    }
    if (legacy.control !== undefined) {
      const control = legacyControlSchema.safeParse(legacy.control);
      if (!control.success) {
        return invalid(
          control.error.issues.map((issue) => ({ ...issue, path: ["commands", 0, ...issue.path] })),
        );
      }
      active.records.sweep();
      return this.legacyControl(active, control.data, deadline);
    }
    const parsed = requestSchema.safeParse(legacy.body);
    if (!parsed.success) {
      return invalid(parsed.error.issues);
    }
    active.records.sweep();
    return this.submit(active, key, parsed.data, deadline);
  }

  private legacyControl(
    active: ActiveSession,
    control: LegacyControl,
    deadline: number,
  ): Promise<EngineResponse> {
    switch (control.command) {
      case "status":
        return this.status(active, control.execution, deadline);
      case "cancel":
        return this.cancel(active, control.execution, deadline);
    }
  }

  private async submit(
    active: ActiveSession,
    idempotencyKey: string | undefined,
    body: CommandRequest,
    deadline: number,
  ): Promise<EngineResponse> {
    const records = active.records;
    const hash = commandHash(body.commands);
    const headerKey = idempotencyKey ? scopedKey(active.id, "key", idempotencyKey) : null;
    const afterKey = body.after ? scopedKey(active.id, "after", body.after, hash) : null;
    const live = (execution: Execution | undefined) =>
      execution && execution.state !== "expired" ? execution : undefined;
    const existing =
      live(headerKey ? records.byKey(headerKey) : undefined) ??
      live(afterKey ? records.byKey(afterKey) : undefined);
    if (existing) {
      if (existing.hash !== hash) {
        return failure(
          "key_conflict",
          "This Idempotency-Key was already used with different commands.",
        );
      }
      if (headerKey && live(records.byKey(headerKey)) !== existing) {
        records.link(headerKey, existing);
      }
      return this.respond(active, existing, deadline, true);
    }
    if (records.full()) {
      records.relieve();
    }
    if (body.after && !records.valid(body.after)) {
      return failure(
        "invalid_operation_token",
        `Operation ${body.after} is unknown or expired. If you sent these commands before, check the page first, because they may have run. Then send again with the next value from this response.`,
        { next: records.issue() },
      );
    }
    const unread = this.host.control?.unread;
    if (unread && changesBeforeReading(body.commands)) {
      return failure("read_first", READ_FIRST[unread], { next: records.issue() });
    }
    if (active.queue.length >= this.limits.maxQueued) {
      return failure("queue_full", "Too many executions are waiting in this session.", {}, 1);
    }
    if (records.full()) {
      return failure("records_full", "This session holds too many execution records.", {}, 5);
    }
    const execution = records.create({
      key: headerKey ?? afterKey,
      afterKey: headerKey ? afterKey : null,
      headerKey: idempotencyKey !== undefined,
      hash,
      mutating: body.commands.some(isMutating),
      after: body.after,
    });
    active.queue.push({
      execution,
      commands: body.commands,
      observe: body.observe,
      expiresAt: deadline,
      limitAt: Infinity,
      current: null,
      inflight: null,
      touched: false,
      hanging: new Map(),
      answering: false,
      cancelled: false,
    });
    void this.pump(active);
    return this.respond(active, execution, deadline, false);
  }

  private async status(
    active: ActiveSession,
    id: string,
    deadline: number,
  ): Promise<EngineResponse> {
    const execution = active.records.get(id);
    if (!execution) {
      return unknownExecution(id);
    }
    await this.settle(active, execution, deadline);
    if (active.ended) {
      return ended(active.id);
    }
    if (execution.state === "expired") {
      return unknownExecution(id);
    }
    return ok(await this.envelope(active, execution, false));
  }

  private async cancel(
    active: ActiveSession,
    id: string,
    deadline: number,
  ): Promise<EngineResponse> {
    const execution = active.records.get(id);
    if (!execution) {
      return unknownExecution(id);
    }
    const index = active.queue.findIndex((job) => job.execution === execution);
    if (index >= 0) {
      active.queue.splice(index, 1);
      this.finish(active, execution, "cancelled", {
        code: "cancelled",
        message: "The execution was cancelled before it started.",
      });
    } else if (active.running?.execution === execution && !isFinal(execution.state)) {
      const job = active.running;
      job.cancelled = true;
      const interrupting = this.interrupt(active, job, this.limits.interruptGraceMs);
      job.interrupting = interrupting;
      if (!(await interrupting)) {
        const error = {
          code: "cancelled",
          message: "The execution was cancelled, but its last command did not stop.",
        };
        this.interrupted(job, error);
        this.finish(active, execution, "cancelled", error);
      }
    }
    await this.settle(active, execution, deadline);
    if (active.ended) {
      return ended(active.id);
    }
    if (execution.state === "expired") {
      return unknownExecution(id);
    }
    return ok(await this.envelope(active, execution, false));
  }

  private async respond(
    active: ActiveSession,
    execution: Execution,
    deadline: number,
    replayed: boolean,
  ): Promise<EngineResponse> {
    await this.settle(active, execution, deadline);
    if (active.ended) {
      return ended(active.id);
    }
    if (execution.state === "queued") {
      this.expire(active, execution);
    }
    if (execution.state === "expired") {
      return expired();
    }
    execution.next ??= active.records.issue(execution);
    return ok(await this.envelope(active, execution, replayed));
  }

  private async settle(active: ActiveSession, execution: Execution, deadline: number) {
    while (!active.ended && !isFinal(execution.state) && this.now() < deadline) {
      await active.records.waitForChange(execution, deadline);
    }
  }

  private expire(active: ActiveSession, execution: Execution) {
    const index = active.queue.findIndex((job) => job.execution === execution);
    if (index >= 0) {
      active.queue.splice(index, 1);
    }
    execution.state = "expired";
    execution.finishedAt = this.now();
    active.records.changed(execution);
  }

  private async envelope(
    active: ActiveSession,
    execution: Execution,
    replayed: boolean,
  ): Promise<Record<string, unknown>> {
    if (isFinal(execution.state) && execution.page === undefined) {
      execution.page = (await within(pageInfo(active, execution.tab), STEP_MS)) ?? null;
    }
    const page = isFinal(execution.state)
      ? execution.page ?? null
      : (await within(pageInfo(active, execution.tab), STEP_MS)) ?? null;
    return {
      id: execution.id,
      state: execution.state,
      effect: execution.effect,
      ran: execution.ran,
      ...(execution.error ? { stopped: execution.error } : {}),
      results: execution.results,
      ...(execution.observe ? { observe: execution.observe } : {}),
      ...(execution.blockedSites ? { blockedSites: execution.blockedSites } : {}),
      ...(execution.needsPerson ? { needsPerson: execution.needsPerson } : {}),
      page,
      ...dialogNote(active, execution.tab ? active.tabs.get(execution.tab) : undefined),
      ...heldNote(active),
      ...(execution.next ? { next: execution.next } : {}),
      ...(execution.epochChanged !== undefined ? { epochChanged: execution.epochChanged } : {}),
      replayed,
      ...(execution.bodyExpired ? { bodyExpired: true } : {}),
      epoch: active.records.epoch,
      execution: {
        id: execution.id,
        state: execution.state,
        effect: execution.effect,
        replayed,
        ran: execution.ran,
        ...(execution.error ? { error: execution.error } : {}),
      },
    };
  }

  private async pump(active: ActiveSession) {
    if (active.pumping) {
      return;
    }
    active.pumping = true;
    try {
      while (this.active === active && this.ready && active.queue.length > 0) {
        const head = active.queue[0];
        const drained = await within(
          this.host.quickActionsDone().then(() => true),
          head.expiresAt - this.now(),
        );
        if (this.active !== active || !this.ready || active.queue.length === 0) {
          break;
        }
        if (!drained) {
          if (active.queue.includes(head)) {
            this.expire(active, head.execution);
          }
          continue;
        }
        const job = active.queue.shift()!;
        if (this.now() >= job.expiresAt) {
          this.expire(active, job.execution);
          continue;
        }
        active.running = job;
        try {
          await this.run(active, job);
        } catch (error) {
          this.finish(active, job.execution, "failed", errorInfo(error));
        } finally {
          active.running = null;
        }
        await job.interrupting;
      }
    } finally {
      active.pumping = false;
    }
  }

  private async run(active: ActiveSession, job: Job) {
    const { execution } = job;
    execution.state = "running";
    execution.startedAt = this.now();
    job.limitAt = execution.startedAt + this.limits.executionLimitMs;
    if (execution.after) {
      execution.epochChanged = active.records.epochChangedSince(execution);
    }
    active.records.changed(execution);
    for (const command of job.commands) {
      if (await this.stopped(active, job)) {
        return;
      }
      job.touched = false;
      job.answering = false;
      job.tab = undefined;
      execution.ran++;
      const ctx = this.context(active, job);
      const work = this.checkTabs(job).then(() => execute(ctx, command));
      const result = await this.track(active, job, command, ctx, work);
      if (!result) {
        return;
      }
      execution.results.push({ command: command.command, ...result });
      execution.effect = combine(execution.results);
      if (!result.ok) {
        break;
      }
      if (SHOWS_PAGE.has(command.command)) {
        this.host.control?.pageRead();
      }
    }
    if (job.observe) {
      if (await this.stopped(active, job)) {
        return;
      }
      job.touched = false;
      const ctx = this.context(active, job);
      const { observe: options } = job;
      const work = this.checkTabs(job).then(() => observe(ctx, options));
      const observed = await this.track(active, job, null, ctx, work);
      if (!observed) {
        return;
      }
      execution.observe = observed;
    }
    if (await this.stopped(active, job)) {
      return;
    }
    execution.page = (await within(pageInfo(active, execution.tab), STEP_MS)) ?? null;
    const blocked = await this.host.control?.warnings.news();
    if (blocked?.length) {
      execution.blockedSites = blocked.map(({ site, reason }) => ({ site, reason }));
    }
    if (job.observe || job.commands.some(({ command }) => SHOWS_PAGE.has(command))) {
      await this.lookForNeeds(active, execution);
    }
    this.finish(
      active,
      execution,
      execution.results.every((result) => result.ok) ? "completed" : "failed",
    );
  }

  /**
   * Looks for what the person typed in tabs where that was not possible before. Until it is, no
   * command can use such a tab. See `usable`.
   */
  private async checkTabs(job: Job): Promise<void> {
    const { control } = this.host;
    const check = async (tab: Tab) => {
      // After a crash the page starts again, without what was in its fields.
      if (tab.closed || tab.crashed) return void control!.unchecked.delete(tab);
      // A tab that hangs would hold up each command, also those for other tabs.
      if (tab.blocking || job.hanging.get(tab) === tab.commits) return;
      const until = this.now() + STEP_MS;
      while (this.now() < until && !tab.blocking) {
        const checking = noteChangedFields(tab, control!.values).then(
          () => true,
          () => false,
        );
        if (await within(checking, until - this.now())) return void control!.unchecked.delete(tab);
        // The page was just replaced by another one.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (!tab.blocking) job.hanging.set(tab, tab.commits);
    };
    await Promise.all([...(control?.unchecked ?? [])].map(check));
  }

  /** Notes what the page needs from a person, for the AI and for whoever watches. */
  private async lookForNeeds(active: ActiveSession, execution: Execution): Promise<void> {
    const tab = execution.page ? active.tabs.get(execution.page.tab) : undefined;
    if (!this.host.control || !tab || tab.blocking || tab.crashed) return;
    const needs = await within(
      needsPerson(tab).catch(() => undefined),
      STEP_MS,
    );
    if (needs === undefined) return;
    this.host.control.needs = needs;
    if (needs) execution.needsPerson = needs;
  }

  private context(active: ActiveSession, job: Job): Context {
    return {
      active,
      job,
      host: this.host,
      limits: this.limits,
      now: this.now,
      group: handleGroup(),
    };
  }

  private async stopped(active: ActiveSession, job: Job): Promise<boolean> {
    if (this.active === active && this.host.released(active.id)) {
      this.sessionEnded();
    }
    if (active.ended || isFinal(job.execution.state)) {
      return true;
    }
    if (job.cancelled) {
      this.finish(active, job.execution, "cancelled", {
        code: "cancelled",
        message: "The execution was cancelled.",
      });
      return true;
    }
    if (this.now() >= job.limitAt) {
      this.finish(active, job.execution, "timeout", this.overtime());
      return true;
    }
    return false;
  }

  private async track<T>(
    active: ActiveSession,
    job: Job,
    command: Command | null,
    ctx: Context,
    pending: Promise<T>,
  ): Promise<T | undefined> {
    job.current = command;
    job.inflight = pending;
    let settled = false;
    try {
      for (;;) {
        if (active.ended || isFinal(job.execution.state)) {
          return undefined;
        }
        const remaining = job.cancelled ? STEP_MS : Math.min(job.limitAt - this.now(), STEP_MS);
        if (remaining <= 0) {
          this.interrupted(job, this.overtime());
          this.finish(active, job.execution, "timeout", this.overtime());
          await this.interrupt(active, job, this.limits.navigationTimeoutMs);
          return undefined;
        }
        const tab = job.tab ? active.tabs.get(job.tab) : undefined;
        const watch =
          tab && !job.answering
            ? watchBlocking(tab, !(command && RECOVERS.has(command.command)))
            : undefined;
        let result = await within<T | typeof BLOCKED>(
          watch
            ? Promise.race<T | typeof BLOCKED>([
                pending,
                watch.promise.then((): typeof BLOCKED => BLOCKED),
              ])
            : pending,
          remaining,
        ).finally(() => watch?.stop());
        if (result === BLOCKED) {
          result = await within(pending, BLOCKED_GRACE_MS);
          if (result === undefined) {
            if (tab && !tab.blocking && !tab.crashed) {
              continue;
            }
            return this.blockedResult(active, job, command) as T;
          }
        }
        if (result !== undefined) {
          settled = true;
          return active.ended || isFinal(job.execution.state) ? undefined : (result as T);
        }
      }
    } finally {
      job.current = null;
      job.inflight = null;
      if (!settled) {
        ctx.abandoned = true;
      }
    }
  }

  private blockedResult(active: ActiveSession, job: Job, command: Command | null) {
    const tab = job.tab ? active.tabs.get(job.tab) : undefined;
    if (tab?.crashed && !tab.blocking) {
      const error = { code: "tab_crashed", message: crashedTab(tab).message };
      return command ? { ok: false, effect: job.touched ? "unknown" : "none", error } : { error };
    }
    const dialog = openDialogOn(active, job.tab);
    const hint = dialogHint(job.tab, dialog?.id);
    const error = {
      code: "dialog_pending",
      message: dialog
        ? `Tab ${dialog.tab} shows ${dialog.type} dialog ${dialog.id}: "${dialog.message}". ${hint}`
        : `A dialog opened and blocked the page. ${hint}`,
    };
    if (!command) {
      return { error };
    }
    return { ok: false, effect: job.touched ? "unknown" : "none", error };
  }

  private interrupted(job: Job, error: ErrorInfo) {
    if (job.current && !isFinal(job.execution.state)) {
      job.execution.results.push({
        command: job.current.command,
        ok: false,
        effect: job.touched ? "unknown" : "none",
        error,
      });
    }
  }

  private async interrupt(active: ActiveSession, job: Job, grace: number): Promise<boolean> {
    const pending = job.inflight;
    if (!pending) {
      return true;
    }
    const tab = job.tab ? active.tabs.get(job.tab) : undefined;
    const settles = async (ms: number) =>
      (await within(
        pending.then(() => true),
        ms,
      )) === true;
    if (await settles(grace)) {
      return true;
    }
    const steps: Array<() => Promise<unknown> | undefined> = [
      () => tab?.stopLoading(),
      () => tab?.terminate(),
      ...(job.touched && tab
        ? [
            () => tab?.release(),
            () => (tab && !tab.closed ? this.closeTab(active, tab) : undefined),
            () => this.endFor(active),
          ]
        : []),
    ];
    for (const step of steps) {
      const running = Promise.resolve()
        .then(step)
        .catch(() => undefined);
      await within(running, STEP_MS);
      if (await settles(STEP_MS)) {
        await within(running, STEP_MS);
        return true;
      }
    }
    return false;
  }

  private endFor(active: ActiveSession) {
    if (this.active !== active || active.ended || active.ending || this.host.released(active.id)) {
      return undefined;
    }
    active.ending = true;
    return this.host.endSession(active.id);
  }

  private async closeTab(active: ActiveSession, tab: Tab) {
    if (active.tabs.list().filter((other) => !other.closed).length <= 1) {
      await active.tabs.create();
    }
    await active.tabs.close(tab);
  }

  private overtime(): ErrorInfo {
    return {
      code: "timeout",
      message: `The execution ran longer than ${this.limits.executionLimitMs / 1000} seconds.`,
    };
  }

  private finish(
    active: ActiveSession,
    execution: Execution,
    state: ExecutionState,
    error?: ErrorInfo,
  ) {
    if (isFinal(execution.state)) {
      return;
    }
    execution.state = state;
    if (error) {
      execution.error = error;
    }
    execution.effect = combine(execution.results);
    execution.finishedAt = this.now();
    if (execution.mutating && execution.effect !== "none") {
      active.records.bump(execution);
    }
    active.records.changed(execution);
  }

  private restart(active: ActiveSession) {
    const error = {
      code: "browser_restarted",
      message: "The browser restarted, so tabs and refs changed. Run tab list again.",
    };
    for (const job of active.queue.splice(0)) {
      this.finish(active, job.execution, "failed", error);
    }
    if (active.running) {
      this.interrupted(active.running, error);
      this.finish(active, active.running.execution, "failed", error);
    }
    this.closeDialogs(active);
    active.refs.retire();
    active.records.bump();
    active.browser = null;
  }

  private end(active: ActiveSession) {
    active.ended = true;
    active.downloads.detach();
    active.pdfs.closeAll();
    const error = { code: "session_ended", message: "The session ended." };
    for (const job of active.queue.splice(0)) {
      this.finish(active, job.execution, "failed", error);
    }
    if (active.running) {
      this.finish(active, active.running.execution, "failed", error);
    }
    this.closeDialogs(active);
    active.tabs.detach();
  }

  private dialogOpened(
    active: ActiveSession,
    tab: Tab,
    event: Protocol.Page.JavascriptDialogOpeningEvent,
  ) {
    if (this.active !== active) {
      return;
    }
    this.remember(active, openDialog(`d-${++active.dialogSequence}`, tab.id, event));
    tab.markBlocking();
  }

  private dialogClosed(
    active: ActiveSession,
    tab: Tab,
    event: Protocol.Page.JavascriptDialogClosedEvent,
  ) {
    const dialog = openDialogOn(active, tab.id);
    if (!dialog) {
      return;
    }
    this.closeDialog(dialog);
    if (tab.holding()) {
      void tab.release().catch(() => undefined);
    }
  }

  private remember(active: ActiveSession, dialog: Dialog) {
    active.dialogs.set(dialog.id, dialog);
    for (const [id, candidate] of active.dialogs) {
      if (active.dialogs.size <= this.limits.maxDialogs) {
        return;
      }
      if (!candidate.open) {
        active.dialogs.delete(id);
      }
    }
  }

  private closeDialog(dialog: Dialog) {
    dialog.open = false;
    dialog.close();
  }

  private closeDialogs(active: ActiveSession) {
    for (const dialog of active.dialogs.values()) {
      if (dialog.open) {
        this.closeDialog(dialog);
      }
    }
  }
}

function ok(body: Record<string, unknown>): EngineResponse {
  return { status: 200, headers: {}, body };
}

function internal(
  error: unknown,
  retry: boolean,
  fields: Record<string, unknown> = {},
): EngineResponse {
  return {
    status: 500,
    headers: { "x-should-retry": String(retry) },
    body: {
      ...fields,
      error: { code: "internal_error", message: (error as Error)?.message ?? String(error) },
    },
  };
}

function invalid(issues: { path: PropertyKey[]; message: string }[]): EngineResponse {
  return failure(
    "invalid_request",
    issues
      .map((issue) => `${issue.path.map(String).join(".") || "body"}: ${issue.message}`)
      .join("; "),
  );
}

function carriesAfter(body: unknown): boolean {
  const after = (body as { after?: unknown } | null)?.after;
  return typeof after === "string" && after.length > 0;
}

function failure(
  code: RequestErrorCode,
  message: string,
  fields: Record<string, unknown> = {},
  retryAfter?: number,
): EngineResponse {
  return {
    status: statusFor(code),
    headers: retryAfter ? { "retry-after": String(retryAfter) } : {},
    body: { ...fields, error: { code, message } },
  };
}

function inUse(): EngineResponse {
  return failure(
    "person_in_control",
    "A person is using this browser now. Nothing can be read or done until they hand it back.",
  );
}

function expired(): EngineResponse {
  return failure(
    "expired",
    "The execution could not start before the response deadline. Send the same request again.",
    {},
    1,
  );
}

function ended(sessionId: string): EngineResponse {
  return failure("session_ended", `Session ${sessionId} is not running in this browser.`);
}

function unknownExecution(id: string): EngineResponse {
  return failure("unknown_execution", `Execution ${id} is not known in this session.`);
}
