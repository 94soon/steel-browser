import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { Actor, Principal } from "./auth.js";
import { safeEqual } from "./auth.js";
import type { Config } from "./config.js";
import { ApiError, messageOf, notFound } from "./errors.js";
import { Pauses } from "./pauses.js";
import { RunningBrowsers } from "./running-browsers.js";
import type { BrowserEndpoints, BrowserRunner } from "./runners/runner.js";
import {
  closedForChrome,
  isPaused,
  pausedByPerson,
  reconnecting,
  shuttingDown,
  withPerson,
} from "./session-errors.js";
import { MemorySessionStore, type SessionRecord, type SessionStore } from "./session-store.js";
import { newConnection, SessionLife, withApiToken, type Connection } from "./session-life.js";
import { SessionTimes } from "./session-times.js";
import { MAX_SWEEP_WAIT_MS, Supervisor } from "./supervisor.js";
import {
  chromeProcess,
  controlState,
  createWorkerSession,
  isReady,
  notInControl,
  sendInput,
  setHolder,
  type NeedsPerson,
  type SiteWarning,
} from "./worker.js";

const START_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 250;
/** What a person adds at a time, and has at least after taking control. */
const EXTENSION_MS = 30 * 60_000;

const unsupported = (message: string) => z.literal(false, { error: message }).optional();

const createSchema = z.looseObject({
  sessionId: z.uuid().optional(),
  timeout: z.number().int().positive().optional(),
  isSelenium: unsupported("Selenium sessions are not supported here."),
  persist: unsupported("Saved profiles are not supported yet."),
  userDataDir: z.never({ error: "Saved profiles are not supported yet." }).optional(),
});

export type SessionManagerConfig = Pick<
  Config,
  | "PUBLIC_URL"
  | "MAX_SESSIONS"
  | "SESSION_TIMEOUT_MS"
  | "MAX_SESSION_TIMEOUT_MS"
  | "IDLE_TIMEOUT_MS"
  | "PAUSE_TIMEOUT_MS"
  | "ALLOW_PRIVATE_NETWORKS"
>;

const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

export class SessionManager {
  /** Tells the dashboard that another manager process took over. */
  readonly startedAt = new Date().toISOString();
  readonly times: SessionTimes;
  private readonly life: SessionLife;
  private readonly pauses: Pauses;
  private readonly supervisor: Supervisor;

  constructor(
    private readonly runner: BrowserRunner,
    private readonly config: SessionManagerConfig,
    private readonly log: FastifyBaseLogger,
    private readonly store: SessionStore = new MemorySessionStore(),
  ) {
    this.times = new SessionTimes(config);
    this.life = new SessionLife(runner, store, this.times, log);
    const browsers = new RunningBrowsers(this.life, runner, log);
    this.pauses = new Pauses(this.life, browsers, runner, log);
    this.supervisor = new Supervisor(
      this.life,
      browsers,
      this.pauses,
      runner,
      config.PAUSE_TIMEOUT_MS > 0,
      log,
    );
  }

  get idleTimeoutMs(): number {
    return this.config.IDLE_TIMEOUT_MS;
  }

  get maxSessions(): number {
    return this.config.MAX_SESSIONS;
  }

  /** Picks up the browsers that an earlier manager process left running, then keeps watch. */
  async start(): Promise<void> {
    // The answer with the browser's key or ID never arrived, so nobody can use these.
    for (const session of this.store.list().filter(({ status }) => status === "idle")) {
      session.error = "The server restarted while the browser was starting";
      await this.life.end(session, { status: "failed", reason: "start_failed" });
    }
    await this.supervisor.start();
  }

  /** True when this process is about to stop and takes no more work. */
  get isClosing(): boolean {
    return this.life.closing;
  }

  /** Starts no more browsers. Those that are open keep working. */
  refuseNew(): void {
    this.life.closing = true;
  }

  /** Ends every session. */
  async close(): Promise<void> {
    // Waits for the whole sweep, because it may still find browsers that have to end too.
    this.life.closing = true;
    await this.supervisor.stop();
    await this.endAll(this.store.list());
  }

  /** Leaves the open browsers to the next manager process. */
  async handOver(): Promise<void> {
    this.life.closing = true;
    await this.supervisor.stop(MAX_SWEEP_WAIT_MS);
    for (const { timer, switchTimer } of this.life.connections.values()) {
      clearTimeout(timer);
      clearTimeout(switchTimer);
    }
    // Whoever asked for these gets no answer any more.
    await this.endAll(this.store.list().filter(({ status }) => status === "idle"));
  }

  private async endAll(sessions: SessionRecord[]): Promise<void> {
    await Promise.all(
      sessions.map((session) =>
        this.life.end(session, { status: "released", reason: "manager_shutdown" }),
      ),
    );
  }

  /**
   * Opens a browser for an AI. The key is not kept, so this is the only time it can be given out.
   * It separates one person's conversations. What separates people is the principal.
   */
  async createForAi(
    principal: Principal,
    body: unknown,
    by: Actor,
  ): Promise<{ session: SessionRecord; controlKey: string }> {
    const controlKey = `bk_${randomBytes(18).toString("base64url")}`;
    const session = await this.create(principal, body, by, hashKey(controlKey));
    return { session, controlKey };
  }

  async create(
    principal: Principal,
    body: unknown,
    by: Actor,
    controlKeyHash?: string,
  ): Promise<SessionRecord> {
    const parsed = createSchema.safeParse(body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new ApiError(400, "invalid_request", `${issue.path.join(".")}: ${issue.message}`);
    }
    const { sessionId, timeout = this.config.SESSION_TIMEOUT_MS, ...options } = parsed.data;
    if (timeout > this.config.MAX_SESSION_TIMEOUT_MS) {
      const max = this.config.MAX_SESSION_TIMEOUT_MS;
      throw new ApiError(400, "invalid_request", `timeout: The longest allowed is ${max} ms.`);
    }
    if (this.life.closing) throw shuttingDown();
    const id = sessionId?.toLowerCase() ?? randomUUID();
    if (this.store.get(id)) {
      throw new ApiError(409, "session_exists", "A session with this ID already exists.");
    }
    // No await between this check and the insert below, so parallel requests can't pass it.
    const active = this.store
      .list()
      .filter(({ stopped, endReason }) => !stopped && endReason !== "made_room");
    const room = active.length >= this.config.MAX_SESSIONS ? this.leastNeeded(active) : undefined;
    if (active.length - (room ? 1 : 0) >= this.config.MAX_SESSIONS) {
      const closing = Math.min(...active.map((session) => this.times.closesAt(session)));
      const time = new Date(Math.max(closing, Date.now())).toISOString();
      throw new ApiError(
        429,
        "session_limit_reached",
        `All ${this.config.MAX_SESSIONS} browsers are in use. The next one closes by itself at ${time}, or later if it is used until then.`,
      );
    }

    const now = Date.now();
    const session: SessionRecord = {
      id,
      ownerId: principal.ownerId,
      linkToken: randomBytes(24).toString("base64url"),
      controlKeyHash,
      status: "idle",
      createdAt: now,
      expiresAt: now + timeout,
      maxExpiresAt: now + this.config.MAX_SESSION_TIMEOUT_MS,
      openedBy: by,
      lastUsedAt: now,
      lastUsedBy: by,
      stopped: false,
    };
    const connection = newConnection();
    this.life.connections.set(id, connection);
    this.store.save(session);
    try {
      // Before the new one starts, so that the computer's memory is enough for both.
      if (room) await this.life.end(room, { status: "released", reason: "made_room" });
      await this.launch(session, connection, options);
    } catch (error) {
      if (session.status === "idle") {
        session.error = messageOf(error);
        this.log.error({ err: error, sessionId: id }, "Session failed to start");
        await this.life.end(session, { status: "failed", reason: "start_failed" });
      } else {
        // Ended while it was starting, and that stop may have run before the browser existed.
        await connection.stopping;
        await this.life.stopBrowser(session);
      }
      if (error instanceof ApiError) throw error;
      throw session.endReason === "start_failed"
        ? new ApiError(502, "start_failed", `The browser did not start. ${session.error}`)
        : new ApiError(409, "session_ended", "The session ended while it was starting.");
    }
    this.log.info({ sessionId: id }, "Session is live");
    return session;
  }

  /** The browser that was paused first because nobody used it. */
  private leastNeeded(sessions: SessionRecord[]): SessionRecord | undefined {
    return sessions
      .filter(({ pausedBy, endedAt }) => pausedBy === "idle" && !endedAt)
      .filter(({ id }) => !this.life.connections.get(id)?.pausing)
      .sort((a, b) => a.pausedAt! - b.pausedAt!)[0];
  }

  list(principal: Principal): SessionRecord[] {
    return this.store
      .list()
      .filter((session) => session.ownerId === principal.ownerId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  get(principal: Principal, id: string): SessionRecord {
    const session = this.store.get(id.toLowerCase());
    // Someone else's session looks the same as one that doesn't exist.
    if (!session || session.ownerId !== principal.ownerId) throw notFound();
    return session;
  }

  /** The session a key was given out for, also when the key no longer gives access. */
  findByKey(principal: Principal, key: string): SessionRecord | undefined {
    const hash = hashKey(key);
    return this.list(principal).find((session) => session.controlKeyHash === hash);
  }

  /** The session an AI may use with this key. Check again for every call. */
  byKey(principal: Principal, key: string): SessionRecord {
    const session = this.findByKey(principal, key);
    if (!session) throw this.supervisor.foundAll ? notFound() : reconnecting();
    if (session.controlRevokedAt) {
      throw new ApiError(403, "access_revoked", "The user turned off your access to this browser.");
    }
    return session;
  }

  /** As `byKey`, for anything that reads or changes the browser. */
  forAi(principal: Principal, key: string): SessionRecord {
    const session = this.byKey(principal, key);
    if (session.personSince) throw withPerson();
    if (this.pauses.pausedBy(session) === "person") throw pausedByPerson();
    return session;
  }

  /** With the firewall off, a site in the private network that fails is only down. */
  readonly isBlocked = ({ reason }: Pick<SiteWarning, "reason">): boolean =>
    reason !== "private_network" || !this.config.ALLOW_PRIVATE_NETWORKS;

  /** What the AI's last look at the page showed. The next sweep asks the browser itself. */
  noteNeeds(session: SessionRecord, needs: NeedsPerson | undefined): void {
    const control = this.life.connections.get(session.id)?.control;
    if (control) control.needs = needs;
  }

  /** Remembers a connection to the browser, so that it can be cut before a pause. */
  addSocket(session: SessionRecord, socket: { destroy(): unknown }): () => void {
    const sockets = this.life.connections.get(session.id)?.sockets;
    sockets?.add(socket);
    return () => sockets?.delete(socket);
  }

  /** Gives the browser to the person. The AI can't use it until the person hands it back. */
  async takeControl(session: SessionRecord, by: Actor): Promise<void> {
    const endpoints = this.liveEndpoints(session);
    if (!session.controlKeyHash || session.controlRevokedAt) {
      throw new ApiError(
        409,
        "no_ai_access",
        "No AI uses this browser, so you control it already.",
      );
    }
    if (this.life.isSwitching(session)) throw closedForChrome();
    const before = session.personSince;
    // First, so that nothing of the AI starts meanwhile.
    session.personSince ??= Date.now();
    try {
      await this.life.hold(session, endpoints, "person");
    } catch (error) {
      session.personSince = before;
      throw error;
    }
    this.life.touch(session, by);
    this.keepAtLeast(session, EXTENSION_MS);
    this.log.info({ sessionId: session.id, by }, "A person took control");
  }

  /** Lets the AI go on. Only ever because the person asked for it. */
  async handBack(session: SessionRecord, by: Actor): Promise<void> {
    const endpoints = this.liveEndpoints(session);
    if (!session.personSince) return;
    await this.life.hold(session, endpoints, "ai");
    session.personSince = undefined;
    this.life.touch(session, by);
    this.log.info({ sessionId: session.id, by }, "The AI has control again");
  }

  /** Passes on what the person did in the browser. Not done when a part of it was not. */
  async input(session: SessionRecord, input: object, by: Actor) {
    const endpoints = this.liveEndpoints(session);
    if (!session.personSince) throw notInControl();
    this.life.touch(session, by);
    const { done, dialog } = await sendInput(endpoints, input);
    const control = this.life.connections.get(session.id)?.control;
    if (control) control.dialog = dialog;
    return { done, dialog };
  }

  /** As far as the browser's longest time allows. */
  private keepAtLeast(session: SessionRecord, time: number): void {
    const until = Math.min(Date.now() + time, this.times.maxExpiresAt(session));
    session.keepUntil = Math.max(session.keepUntil ?? 0, until);
    session.expiresAt = Math.max(session.expiresAt, session.keepUntil);
    this.store.save(session);
    this.life.scheduleTimeout(session, this.life.connections.get(session.id)!);
  }

  /** Takes the browser away from the AI that opened it. It stays open for the person. */
  async revokeControl(session: SessionRecord): Promise<void> {
    if (!session.controlKeyHash) {
      throw new ApiError(409, "no_ai_access", "No AI has access to this browser.");
    }
    if (!session.controlRevokedAt) {
      session.controlRevokedAt = Date.now();
      this.store.save(session);
      this.log.info({ sessionId: session.id }, "AI access revoked");
    }
    // Also when it was revoked before, in case this failed then.
    if (!session.endedAt) await this.runner.markRevoked(session.id);
    // So that what the person types from now on stays hidden if the AI gets its access back.
    const connection = this.life.connections.get(session.id);
    const canBeTold = session.status === "live" && !session.pausedAt;
    if (canBeTold && connection?.endpoints && connection.control) {
      await this.life.hold(session, connection.endpoints, "person");
    }
  }

  /** Lets the key that the AI already has work again. No other key ever does. */
  async restoreControl(session: SessionRecord, by: Actor): Promise<void> {
    if (!session.controlKeyHash) {
      throw new ApiError(409, "no_ai_access", "No AI opened this browser, so none has a key.");
    }
    const endpoints = this.liveEndpoints(session);
    if (!session.controlRevokedAt) return;
    // First, so that the access stays off if this fails.
    await this.runner.unmarkRevoked(session.id);
    if (this.life.connections.get(session.id)?.control)
      await this.life.hold(session, endpoints, "ai");
    session.controlRevokedAt = undefined;
    session.personSince = undefined;
    this.life.touch(session, by);
    this.log.info({ sessionId: session.id }, "AI access restored");
  }

  /** Lets a browser stay open longer. Only for people, so that an AI can't keep one forever. */
  extend(session: SessionRecord, by: Actor): void {
    this.liveEndpoints(session);
    if (session.switchAt) {
      throw new ApiError(
        409,
        "chrome_update",
        "This browser is about to close for another Chrome.",
      );
    }
    const latest = this.times.maxExpiresAt(session);
    const closesAt = this.times.closesAt(session);
    if (closesAt >= latest) {
      throw new ApiError(
        409,
        "longest_time_reached",
        `This browser can't stay open longer than until ${new Date(latest).toISOString()}.`,
      );
    }
    session.keepUntil = Math.min(closesAt + EXTENSION_MS, latest);
    session.expiresAt = Math.max(session.expiresAt, session.keepUntil);
    this.store.save(session);
    this.life.scheduleTimeout(session, this.life.connections.get(session.id)!);
    this.log.info({ sessionId: session.id, by, keepUntil: session.keepUntil }, "Session extended");
  }

  /**
   * Closes the browsers that have another Chrome than new ones get, for when an old one has a
   * serious hole. Nothing moves to a new browser, so nothing can end up in the wrong one.
   */
  closeOtherChromes(principal: Principal, version: string, delayMs: number, by: Actor): number {
    const others = this.list(principal).filter(
      (session) =>
        session.status === "live" &&
        session.chromeVersion !== version &&
        !this.life.isSwitching(session),
    );
    for (const session of others) {
      session.switchAt = Date.now() + delayMs;
      this.store.save(session);
      this.life.scheduleSwitch(session);
      this.log.info(
        { sessionId: session.id, by, switchAt: session.switchAt },
        "Closing for Chrome",
      );
    }
    return others.length;
  }

  /** Only until the time has come. After that they close. */
  keepOtherChromes(principal: Principal, by: Actor): void {
    for (const session of this.list(principal)) {
      if (session.endedAt || !session.switchAt || this.life.isSwitching(session)) continue;
      session.switchAt = undefined;
      this.store.save(session);
      clearTimeout(this.life.connections.get(session.id)?.switchTimer);
      this.log.info({ sessionId: session.id, by }, "Not closing for Chrome");
    }
  }

  /** Call `done` when the request is answered, so that the browser doesn't close during it. */
  beginWork(session: SessionRecord, by: Actor): { endpoints: BrowserEndpoints; done: () => void } {
    const endpoints = this.liveEndpoints(session);
    if (this.life.isSwitching(session)) throw closedForChrome();
    const connection = this.life.connections.get(session.id)!;
    if (connection.pausing) throw isPaused();
    this.life.touch(session, by);
    connection.working += 1;
    return {
      endpoints,
      done: () => {
        connection.working -= 1;
        if (connection.working === 0) connection.onRest?.();
      },
    };
  }

  /** What a person can do with the browser now. */
  controlOf(session: SessionRecord) {
    const control = this.life.connections.get(session.id)?.control;
    return {
      /** Who uses it. Missing when nobody has to wait for the other. */
      holder:
        !session.controlKeyHash || session.controlRevokedAt || !control
          ? undefined
          : session.personSince
          ? ("person" as const)
          : ("ai" as const),
      needs: control?.needs ?? undefined,
      dialog: session.personSince ? control?.dialog : undefined,
      paused: session.pausedBy,
    };
  }

  byLink(id: string, token: string): SessionRecord {
    const session = this.store.get(id);
    if (!session || !safeEqual(session.linkToken, token)) throw notFound();
    return session;
  }

  release(session: SessionRecord, by: Actor): Promise<void> {
    return this.life.end(session, { status: "released", reason: "released", by });
  }

  async closeForDisk(id: string, maxMb: number): Promise<void> {
    const session = this.store.get(id);
    if (session?.status !== "live") return;
    await this.life.fail(
      session,
      "disk_limit",
      `The browser wrote more than ${maxMb} MB to the disk`,
    );
  }

  async releaseAll(principal: Principal, by: Actor): Promise<SessionRecord[]> {
    const active = this.list(principal).filter((session) => !session.endedAt);
    await Promise.all(active.map((session) => this.release(session, by)));
    return active;
  }

  /** For the person's side only. An AI gets neither the links nor the IDs of other sessions. */
  describe(session: SessionRecord) {
    return {
      ...this.life.connections.get(session.id)?.details,
      id: session.id,
      status: session.status,
      createdAt: new Date(session.createdAt).toISOString(),
      expiresAt: new Date(session.expiresAt).toISOString(),
      timeout: session.expiresAt - session.createdAt,
      closesAt: new Date(this.times.closesAt(session)).toISOString(),
      idleTimeout: this.config.IDLE_TIMEOUT_MS,
      pauseTimeout: this.config.PAUSE_TIMEOUT_MS,
      ...(session.pausedAt &&
        !session.endedAt && {
          pausedAt: new Date(session.pausedAt).toISOString(),
          pausedBy: session.pausedBy,
        }),
      ...(!session.endedAt && {
        ...this.times.timeLeft(session),
        canExtend:
          session.status === "live" &&
          !session.switchAt &&
          !session.pausedAt &&
          this.times.closesAt(session) < this.times.maxExpiresAt(session),
      }),
      chromeVersion: session.chromeVersion,
      ...(session.status === "live" && {
        control: this.controlOf(session).holder,
        needsPerson: this.controlOf(session).needs,
        dialog: this.controlOf(session).dialog,
      }),
      warnings: (this.life.connections.get(session.id)?.control?.warnings ?? []).filter(
        this.isBlocked,
      ),
      aiAccess: !session.controlKeyHash ? "none" : session.controlRevokedAt ? "revoked" : "on",
      openedBy: session.openedBy,
      lastUsedAt: new Date(session.lastUsedAt).toISOString(),
      lastUsedBy: session.lastUsedBy,
      duration: (session.endedAt ?? Date.now()) - session.createdAt,
      ...(session.endedAt && {
        endedAt: new Date(session.endedAt).toISOString(),
        endedBy: session.endedBy,
        endReason: session.endReason,
        error: session.error,
      }),
    };
  }

  private async launch(
    session: SessionRecord,
    connection: Connection,
    options: Record<string, unknown>,
  ): Promise<void> {
    const publicUrl = new URL(this.config.PUBLIC_URL);
    // steel-browser builds every link it returns from DOMAIN, so this makes the links in its
    // answers and in the live view page lead back through the manager.
    const domain = `${publicUrl.host}${publicUrl.pathname.replace(/\/$/, "")}/s/${session.id}/${
      session.linkToken
    }`;
    // Pages in the browser can reach steel-browser on localhost, but can't know this.
    const apiToken = randomBytes(24).toString("base64url");
    const started = await this.runner.start({
      sessionId: session.id,
      env: {
        DOMAIN: domain,
        CDP_DOMAIN: `${domain}/cdp`,
        USE_SSL: String(publicUrl.protocol === "https:"),
        ENABLE_COMMANDS_API: "true",
        API_TOKEN: apiToken,
      },
      metadata: {
        ownerId: session.ownerId,
        linkToken: session.linkToken,
        ...(session.controlKeyHash && { controlKeyHash: session.controlKeyHash }),
        openedBy: JSON.stringify(session.openedBy),
        apiToken,
        createdAt: String(session.createdAt),
        expiresAt: String(session.expiresAt),
      },
      maxLifetimeMs: this.config.MAX_SESSION_TIMEOUT_MS,
    });
    const endpoints = withApiToken(started, apiToken);
    connection.endpoints = endpoints;
    await this.waitUntilReady(session, endpoints);
    connection.details = await createWorkerSession(endpoints, {
      ...options,
      sessionId: session.id,
    });
    connection.control = session.controlKeyHash
      ? await setHolder(endpoints, "ai")
      : await controlState(endpoints);
    const chrome = await chromeProcess(endpoints);
    session.chromeId = chrome.id;
    session.chromeVersion = chrome.version;
    this.assertStarting(session);
    session.status = "live";
    this.life.touch(session, session.openedBy);
    this.life.scheduleTimeout(session, connection);
  }

  private async waitUntilReady(session: SessionRecord, endpoints: BrowserEndpoints): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (let attempt = 1; ; attempt++) {
      this.assertStarting(session);
      if (await isReady(endpoints)) return;
      if (attempt % 4 === 0) {
        const instances = await this.runner.list();
        const exit = instances.find(({ sessionId }) => sessionId === session.id)?.exit;
        if (exit) throw new Error(exit);
      }
      if (Date.now() > deadline) {
        throw new Error(`It was not ready after ${START_TIMEOUT_MS / 1000} seconds`);
      }
      await sleep(READY_POLL_MS);
    }
  }

  private assertStarting(session: SessionRecord): void {
    if (session.status !== "idle") throw new Error("The session ended while it was starting");
  }

  // What the routes and tools use of the parts.

  sweep(): Promise<void> {
    return this.supervisor.sweep();
  }

  pause(session: SessionRecord, by: "person" | "idle"): Promise<void> {
    return this.pauses.pause(session, by);
  }

  /** Lets a paused browser go on. An AI can't do that after a person paused it. */
  wake(session: SessionRecord, by: Actor): Promise<void> {
    return this.pauses.wake(session, by);
  }

  /** How long the browser was paused, if the AI doesn't know it yet. */
  tellPause(session: SessionRecord): number | undefined {
    return this.pauses.tellPause(session);
  }

  /** Notes that someone uses the browser, which keeps it from closing early. */
  touch(session: SessionRecord, by: Actor): void {
    this.life.touch(session, by);
  }

  /** The browser behind a session, for a caller who may use it. */
  liveEndpoints(session: SessionRecord): BrowserEndpoints {
    return this.life.liveEndpoints(session);
  }
}
