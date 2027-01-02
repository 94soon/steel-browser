import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { Actor, Principal } from "./auth.js";
import { safeEqual } from "./auth.js";
import type { Config } from "./config.js";
import { ApiError, notFound } from "./errors.js";
import { lastWords } from "./last-words.js";
import type { BrowserEndpoints, BrowserInstance, BrowserRunner } from "./runners/runner.js";
import {
  MemorySessionStore,
  type EndReason,
  type SessionRecord,
  type SessionStore,
} from "./session-store.js";
import {
  chromeProcess,
  createWorkerSession,
  currentWorkerSession,
  isReady,
  type WorkerSession,
} from "./worker.js";

const START_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 250;
const SWEEP_INTERVAL_MS = 5000;
/** Consecutive failed checks before a browser that still runs counts as hung. */
const MAX_FAILED_CHECKS = 6;
const ENDED_SESSIONS_KEPT = 50;
/** What a person adds at a time. */
const EXTENSION_MS = 30 * 60_000;
/** How long a check of the browsers may hold up a start or a stop. Nobody can connect meanwhile. */
const MAX_SWEEP_WAIT_MS = 1000;
/** How long a switch to another Chrome waits for what is running. */
const MAX_SWITCH_WAIT_MS = 60_000;

interface Connection {
  endpoints?: BrowserEndpoints;
  details?: WorkerSession;
  failedChecks: number;
  timer?: NodeJS.Timeout;
  switchTimer?: NodeJS.Timeout;
  /** Requests from an AI or the API that have no answer yet. */
  working: number;
  /** Called when the last of them is answered. */
  onRest?: () => void;
  /** Set while the browser is being removed. */
  stopping?: Promise<void>;
}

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
>;

const newConnection = (): Connection => ({ failedChecks: 0, working: 0 });

const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

export const shuttingDown = () =>
  new ApiError(
    503,
    "shutting_down",
    "The server is restarting. Send the same request again in about 10 seconds.",
  );

const reconnecting = () =>
  new ApiError(
    503,
    "browser_reconnecting",
    "The server has just restarted and is connecting to this browser again. Send the same request again in about 10 seconds.",
  );

const closedForChrome = () =>
  new ApiError(
    410,
    "session_ended",
    "The user closed this browser to switch to another version of Chrome. Nothing was run.",
  );

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function withApiToken(endpoints: BrowserEndpoints, token: string): BrowserEndpoints {
  return { ...endpoints, api: { ...endpoints.api, headers: { "x-steel-api-token": token } } };
}

export class SessionManager {
  /** What belongs to this process and can't be stored, by session ID. */
  private readonly connections = new Map<string, Connection>();
  private sweepTimer?: NodeJS.Timeout;
  private sweeping?: Promise<void>;
  private closing = false;
  /** False while browsers that only Docker knows about may still be missing from the store. */
  private foundAll = true;
  /** Tells the dashboard that another manager process took over. */
  readonly startedAt = new Date().toISOString();

  constructor(
    private readonly runner: BrowserRunner,
    private readonly config: SessionManagerConfig,
    private readonly log: FastifyBaseLogger,
    private readonly store: SessionStore = new MemorySessionStore(),
  ) {
    // Sessions of an earlier manager process. The sweep connects to their browsers.
    for (const session of store.list()) {
      if (!session.stopped) this.connections.set(session.id, newConnection());
    }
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
      await this.end(session, { status: "failed", reason: "start_failed" });
    }
    this.foundAll = false;
    const first = this.sweep();
    first
      .catch((error) => this.log.error({ err: error }, "First sweep failed"))
      .finally(() => (this.foundAll = true));
    // One browser that hangs must not keep the others waiting. Until it answers, its session says
    // that the server is connecting to it again.
    await Promise.race([first, sleep(MAX_SWEEP_WAIT_MS)]);
    const loop = () => {
      this.sweepTimer = setTimeout(async () => {
        await this.sweep().catch((error) => this.log.error({ err: error }, "Sweep failed"));
        if (!this.closing) loop();
      }, SWEEP_INTERVAL_MS);
    };
    loop();
  }

  /** True when this process is about to stop and takes no more work. */
  get isClosing(): boolean {
    return this.closing;
  }

  /** Starts no more browsers. Those that are open keep working. */
  refuseNew(): void {
    this.closing = true;
  }

  /** Ends every session. */
  async close(): Promise<void> {
    // Waits for the whole sweep, because it may still find browsers that have to end too.
    this.stopWatching();
    await this.sweeping?.catch(() => {});
    await this.endAll(this.store.list());
  }

  /** Leaves the open browsers to the next manager process. */
  async handOver(): Promise<void> {
    this.stopWatching();
    await Promise.race([this.sweeping?.catch(() => {}), sleep(MAX_SWEEP_WAIT_MS)]);
    for (const { timer, switchTimer } of this.connections.values()) {
      clearTimeout(timer);
      clearTimeout(switchTimer);
    }
    // Whoever asked for these gets no answer any more.
    await this.endAll(this.store.list().filter(({ status }) => status === "idle"));
  }

  private stopWatching(): void {
    this.closing = true;
    clearTimeout(this.sweepTimer);
  }

  private async endAll(sessions: SessionRecord[]): Promise<void> {
    await Promise.all(
      sessions.map((session) =>
        this.end(session, { status: "released", reason: "manager_shutdown" }),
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
    if (this.closing) throw shuttingDown();
    const id = sessionId?.toLowerCase() ?? randomUUID();
    if (this.store.get(id)) {
      throw new ApiError(409, "session_exists", "A session with this ID already exists.");
    }
    // No await between this check and the insert below, so parallel requests can't pass it.
    const active = this.store.list().filter((session) => !session.stopped);
    if (active.length >= this.config.MAX_SESSIONS) {
      const closing = Math.min(...active.map((session) => this.closesAt(session)));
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
    this.connections.set(id, connection);
    this.store.save(session);
    try {
      await this.launch(session, connection, options);
    } catch (error) {
      if (session.status === "idle") {
        session.error = message(error);
        this.log.error({ err: error, sessionId: id }, "Session failed to start");
        await this.end(session, { status: "failed", reason: "start_failed" });
      } else {
        // Ended while it was starting, and that stop may have run before the browser existed.
        await connection.stopping;
        await this.stopBrowser(session);
      }
      if (error instanceof ApiError) throw error;
      throw session.endReason === "start_failed"
        ? new ApiError(502, "start_failed", `The browser did not start. ${session.error}`)
        : new ApiError(409, "session_ended", "The session ended while it was starting.");
    }
    this.log.info({ sessionId: id }, "Session is live");
    return session;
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
    if (!session) throw this.foundAll ? notFound() : reconnecting();
    if (session.controlRevokedAt) {
      throw new ApiError(403, "access_revoked", "The user turned off your access to this browser.");
    }
    return session;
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
  }

  /** Lets the key that the AI already has work again. No other key ever does. */
  async restoreControl(session: SessionRecord, by: Actor): Promise<void> {
    if (!session.controlKeyHash) {
      throw new ApiError(409, "no_ai_access", "No AI opened this browser, so none has a key.");
    }
    this.liveEndpoints(session);
    if (!session.controlRevokedAt) return;
    // First, so that the access stays off if this fails.
    await this.runner.unmarkRevoked(session.id);
    session.controlRevokedAt = undefined;
    this.touch(session, by);
    this.log.info({ sessionId: session.id }, "AI access restored");
  }

  /** Notes that someone uses the browser, which keeps it from closing early. */
  touch(session: SessionRecord, by: Actor): void {
    if (session.endedAt) return;
    session.lastUsedAt = Date.now();
    session.lastUsedBy = by;
    this.store.save(session);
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
    const latest = this.maxExpiresAt(session);
    const closesAt = this.closesAt(session);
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
    this.scheduleTimeout(session, this.connections.get(session.id)!);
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
        !this.isSwitching(session),
    );
    for (const session of others) {
      session.switchAt = Date.now() + delayMs;
      this.store.save(session);
      this.scheduleSwitch(session);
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
      if (session.endedAt || !session.switchAt || this.isSwitching(session)) continue;
      session.switchAt = undefined;
      this.store.save(session);
      clearTimeout(this.connections.get(session.id)?.switchTimer);
      this.log.info({ sessionId: session.id, by }, "Not closing for Chrome");
    }
  }

  private isSwitching({ switchAt }: SessionRecord): boolean {
    return switchAt !== undefined && Date.now() >= switchAt;
  }

  private scheduleSwitch(session: SessionRecord): void {
    const connection = this.connections.get(session.id);
    if (!connection || session.switchAt === undefined) return;
    clearTimeout(connection.switchTimer);
    connection.switchTimer = setTimeout(
      async () => {
        if (connection.working > 0) {
          await new Promise<void>((resolve) => {
            connection.onRest = resolve;
            connection.switchTimer = setTimeout(resolve, MAX_SWITCH_WAIT_MS);
          });
          clearTimeout(connection.switchTimer);
        }
        await this.end(session, { status: "released", reason: "chrome_update" });
      },
      Math.max(0, session.switchAt - Date.now()),
    );
  }

  private maxExpiresAt(session: SessionRecord): number {
    return session.maxExpiresAt ?? session.createdAt + this.config.MAX_SESSION_TIMEOUT_MS;
  }

  /** When the session ends because of no use, if nobody uses it from now on. */
  private idleAt({ lastUsedAt, keepUntil = 0 }: SessionRecord): number {
    return Math.max(lastUsedAt + this.config.IDLE_TIMEOUT_MS, keepUntil);
  }

  /** When the session ends if nobody uses it from now on. */
  private closesAt(session: SessionRecord): number {
    const { endedAt, expiresAt, switchAt = Infinity } = session;
    return endedAt ?? Math.min(expiresAt, switchAt, this.idleAt(session));
  }

  private closesBecause(session: SessionRecord): "chrome_update" | "idle" | "timeout" {
    const closesAt = this.closesAt(session);
    if (closesAt === session.switchAt) return "chrome_update";
    return closesAt === session.expiresAt ? "timeout" : "idle";
  }

  /** Computed here, because the clock of whoever looks may be wrong. */
  timeLeft(session: SessionRecord) {
    return {
      remaining: Math.max(0, this.closesAt(session) - Date.now()),
      closesBecause: this.closesBecause(session),
    };
  }

  /** Call `done` when the request is answered, so that the browser doesn't close during it. */
  beginWork(session: SessionRecord, by: Actor): { endpoints: BrowserEndpoints; done: () => void } {
    const endpoints = this.liveEndpoints(session);
    if (this.isSwitching(session)) throw closedForChrome();
    const connection = this.connections.get(session.id)!;
    this.touch(session, by);
    connection.working += 1;
    return {
      endpoints,
      done: () => {
        connection.working -= 1;
        if (connection.working === 0) connection.onRest?.();
      },
    };
  }

  /** The browser behind a session, for a caller who may use it. */
  liveEndpoints(session: SessionRecord): BrowserEndpoints {
    const endpoints = this.connections.get(session.id)?.endpoints;
    if (session.status === "live") {
      if (endpoints) return endpoints;
      throw reconnecting();
    }
    if (session.endReason === "chrome_update") throw closedForChrome();
    throw session.status === "idle"
      ? new ApiError(409, "session_starting", "The session is still starting.")
      : new ApiError(410, "session_ended", `The session has ended (${session.endReason}).`);
  }

  byLink(id: string, token: string): SessionRecord {
    const session = this.store.get(id);
    if (!session || !safeEqual(session.linkToken, token)) throw notFound();
    return session;
  }

  release(session: SessionRecord, by: Actor): Promise<void> {
    return this.end(session, { status: "released", reason: "released", by });
  }

  async closeForDisk(id: string, maxMb: number): Promise<void> {
    const session = this.store.get(id);
    if (session?.status !== "live") return;
    await this.fail(session, "disk_limit", `The browser wrote more than ${maxMb} MB to the disk`);
  }

  async releaseAll(principal: Principal, by: Actor): Promise<SessionRecord[]> {
    const active = this.list(principal).filter((session) => !session.endedAt);
    await Promise.all(active.map((session) => this.release(session, by)));
    return active;
  }

  /** For the person's side only. An AI gets neither the links nor the IDs of other sessions. */
  describe(session: SessionRecord) {
    return {
      ...this.connections.get(session.id)?.details,
      id: session.id,
      status: session.status,
      createdAt: new Date(session.createdAt).toISOString(),
      expiresAt: new Date(session.expiresAt).toISOString(),
      timeout: session.expiresAt - session.createdAt,
      closesAt: new Date(this.closesAt(session)).toISOString(),
      idleTimeout: this.config.IDLE_TIMEOUT_MS,
      ...(!session.endedAt && {
        ...this.timeLeft(session),
        canExtend:
          session.status === "live" &&
          !session.switchAt &&
          this.closesAt(session) < this.maxExpiresAt(session),
      }),
      chromeVersion: session.chromeVersion,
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
    const chrome = await chromeProcess(endpoints);
    session.chromeId = chrome.id;
    session.chromeVersion = chrome.version;
    this.assertStarting(session);
    session.status = "live";
    this.touch(session, session.openedBy);
    this.scheduleTimeout(session, connection);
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

  private scheduleTimeout(session: SessionRecord, connection: Connection): void {
    clearTimeout(connection.timer);
    connection.timer = setTimeout(
      () => void this.end(session, { status: "released", reason: "timeout" }),
      Math.max(0, session.expiresAt - Date.now()),
    );
  }

  /** Ends a session once, whoever asks first. Resolves when its browser is gone. */
  private end(
    session: SessionRecord,
    { status, reason, by }: { status: "released" | "failed"; reason: EndReason; by?: Actor },
  ): Promise<void> {
    const connection = this.connections.get(session.id);
    if (!session.endedAt) {
      clearTimeout(connection?.timer);
      clearTimeout(connection?.switchTimer);
      session.status = status;
      session.endReason = reason;
      session.endedBy = by;
      session.endedAt = Date.now();
      this.store.save(session);
      this.log.info({ sessionId: session.id, reason, by, error: session.error }, "Session ended");
      const stopping = this.stopBrowser(session);
      if (connection) connection.stopping = stopping;
    }
    return connection?.stopping ?? Promise.resolve();
  }

  private async stopBrowser(session: SessionRecord): Promise<void> {
    const connection = this.connections.get(session.id);
    try {
      if (session.status === "failed") await this.logLastWords(session);
      await this.runner.stop(session.id);
      session.stopped = true;
      this.store.save(session);
      this.forgetOldSessions();
    } catch (error) {
      // The sweep tries again.
      this.log.error({ err: error, sessionId: session.id }, "Could not remove a browser");
    } finally {
      if (connection) connection.stopping = undefined;
    }
  }

  /** The container's own log goes away with it. */
  private async logLastWords({ id, endReason }: SessionRecord): Promise<void> {
    try {
      const lines = lastWords(await this.runner.lastOutput(id));
      this.log.warn({ sessionId: id, reason: endReason, lines }, "Last words of a browser");
    } catch (error) {
      this.log.warn({ err: error, sessionId: id }, "Could not read the log of a browser");
    }
  }

  private forgetOldSessions(): void {
    const ended = this.store
      .list()
      .filter((session) => session.stopped)
      .sort((a, b) => b.endedAt! - a.endedAt!);
    for (const { id } of ended.slice(ENDED_SESSIONS_KEPT)) {
      this.store.delete(id);
      this.connections.delete(id);
    }
  }

  /** Compares what should be running with what is, and cleans up the difference. */
  sweep(): Promise<void> {
    this.sweeping ??= this.runSweep().finally(() => (this.sweeping = undefined));
    return this.sweeping;
  }

  private async runSweep(): Promise<void> {
    // Taken before the list, so a session that goes live meanwhile isn't mistaken for a lost one.
    const live = this.store.list().filter((session) => session.status === "live");
    const instances = new Map(
      (await this.runner.list()).map((instance) => [instance.sessionId, instance]),
    );
    await Promise.all([
      ...live.map((session) => this.check(session, instances.get(session.id))),
      // Ended, but the manager stopped before it had noted that the browser is gone.
      ...this.store
        .list()
        .filter(({ id, endedAt, stopped }) => endedAt && !stopped && !instances.has(id))
        .filter(({ id }) => !this.connections.get(id)?.stopping)
        .map((session) => this.stopBrowser(session)),
      ...[...instances.values()].map((instance) => this.reconcile(instance)),
    ]);
  }

  private async check(
    session: SessionRecord,
    instance: BrowserInstance | undefined,
  ): Promise<void> {
    const now = Date.now();
    if (now >= session.expiresAt) {
      // Timers stand still while a laptop sleeps.
      return this.end(session, { status: "released", reason: "timeout" });
    }
    if (session.switchAt && now >= session.switchAt + MAX_SWITCH_WAIT_MS) {
      return this.end(session, { status: "released", reason: "chrome_update" });
    }
    if (now >= this.closesAt(session) && !this.isSwitching(session)) {
      return this.end(session, { status: "released", reason: "idle" });
    }
    if (!instance?.endpoints) {
      return this.fail(session, "browser_exited", instance?.exit ?? "The browser is gone");
    }
    const connection = this.connections.get(session.id);
    if (!connection) return;
    try {
      if (!connection.endpoints) return await this.resume(session, connection, instance);
      const { id: current } = await chromeProcess(instance.endpoints);
      connection.failedChecks = 0;
      if (current !== session.chromeId) {
        return this.fail(session, "browser_exited", "Chrome was closed or crashed");
      }
    } catch (error) {
      connection.failedChecks += 1;
      if (connection.failedChecks >= MAX_FAILED_CHECKS) {
        return this.fail(
          session,
          "unresponsive",
          `The browser stopped answering. ${message(error)}`,
        );
      }
    }
  }

  private fail(session: SessionRecord, reason: EndReason, error: string): Promise<void> {
    if (!session.endedAt) session.error = error;
    return this.end(session, { status: "failed", reason });
  }

  private async reconcile(instance: BrowserInstance): Promise<void> {
    const session = this.store.get(instance.sessionId);
    if (!session) {
      const adopted = await this.adopt(instance);
      if (adopted) return;
      this.log.warn({ sessionId: instance.sessionId }, "Removing a leftover browser");
      await this.runner
        .stop(instance.sessionId)
        .catch((error) => this.log.error({ err: error }, "Could not remove a leftover browser"));
    } else if (session.endedAt && !this.connections.get(session.id)?.stopping) {
      await this.stopBrowser(session);
    }
  }

  /** Connects to a browser that an earlier manager process started. */
  private async reconnect({ sessionId, metadata, endpoints }: BrowserInstance) {
    await this.runner.connect(sessionId);
    const connected = withApiToken(endpoints!, metadata.apiToken ?? "");
    const details = await currentWorkerSession(connected);
    return {
      endpoints: connected,
      details,
      chrome: await chromeProcess(connected),
      isLive: details.id === sessionId && details.status === "live",
    };
  }

  /** Goes on with a session from the store. Throws when its browser doesn't answer yet. */
  private async resume(
    session: SessionRecord,
    connection: Connection,
    instance: BrowserInstance,
  ): Promise<void> {
    const { ownerId, linkToken } = instance.metadata;
    if (ownerId !== session.ownerId || linkToken !== session.linkToken) {
      return this.fail(session, "browser_exited", "The browser belongs to another session");
    }
    const { endpoints, details, chrome, isLive } = await this.reconnect(instance);
    if (session.endedAt) return;
    if (!isLive || chrome.id !== session.chromeId) {
      return this.fail(session, "browser_exited", "Chrome was closed or crashed");
    }
    if (instance.revoked && !session.controlRevokedAt) {
      session.controlRevokedAt = Date.now();
    }
    session.chromeVersion = chrome.version;
    this.store.save(session);
    connection.endpoints = endpoints;
    connection.details = details;
    connection.failedChecks = 0;
    this.scheduleTimeout(session, connection);
    this.scheduleSwitch(session);
    this.log.info({ sessionId: session.id }, "Went on with a running session");
  }

  /** Makes a session for a browser that the store doesn't know, from what its runner knows. */
  private async adopt(instance: BrowserInstance): Promise<boolean> {
    const { sessionId, metadata } = instance;
    const { ownerId, linkToken, controlKeyHash, apiToken } = metadata;
    const createdAt = Number(metadata.createdAt);
    const expiresAt = Number(metadata.expiresAt);
    if (!instance.endpoints || !ownerId || !linkToken || !apiToken || !createdAt) return false;
    if (!(expiresAt > Date.now())) return false;
    try {
      const { endpoints, details, chrome, isLive } = await this.reconnect(instance);
      if (!isLive) return false;
      const openedBy: Actor = JSON.parse(metadata.openedBy ?? '{"via":"api"}');
      const session: SessionRecord = {
        id: sessionId,
        ownerId,
        linkToken,
        controlKeyHash,
        ...(instance.revoked && { controlRevokedAt: Date.now() }),
        status: "live",
        createdAt,
        expiresAt,
        openedBy,
        // When it was really used last is not known any more.
        lastUsedAt: Date.now(),
        lastUsedBy: openedBy,
        chromeId: chrome.id,
        chromeVersion: chrome.version,
        stopped: false,
      };
      const connection = { ...newConnection(), endpoints, details };
      this.connections.set(sessionId, connection);
      this.store.save(session);
      this.scheduleTimeout(session, connection);
      this.log.info({ sessionId }, "Picked up a running session");
      return true;
    } catch (error) {
      this.log.warn({ err: error, sessionId }, "Could not pick up a running browser");
      return false;
    }
  }
}
