import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { Actor, Principal } from "./auth.js";
import { safeEqual } from "./auth.js";
import type { Config } from "./config.js";
import { ApiError, notFound } from "./errors.js";
import type { BrowserEndpoints, BrowserInstance, BrowserRunner } from "./runners/runner.js";
import {
  MemorySessionStore,
  type EndReason,
  type SessionRecord,
  type SessionStore,
} from "./session-store.js";
import {
  chromeId,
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

interface Connection {
  endpoints?: BrowserEndpoints;
  details?: WorkerSession;
  chromeId?: string;
  failedChecks: number;
  timer?: NodeJS.Timeout;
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

const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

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

  constructor(
    private readonly runner: BrowserRunner,
    private readonly config: SessionManagerConfig,
    private readonly log: FastifyBaseLogger,
    private readonly store: SessionStore = new MemorySessionStore(),
  ) {}

  get idleTimeoutMs(): number {
    return this.config.IDLE_TIMEOUT_MS;
  }

  get maxSessions(): number {
    return this.config.MAX_SESSIONS;
  }

  /** Picks up the browsers that an earlier manager process left running, then keeps watch. */
  async start(): Promise<void> {
    await this.sweep();
    const loop = () => {
      this.sweepTimer = setTimeout(async () => {
        await this.sweep().catch((error) => this.log.error({ err: error }, "Sweep failed"));
        if (!this.closing) loop();
      }, SWEEP_INTERVAL_MS);
    };
    loop();
  }

  /** Ends every session. A manager that is killed instead leaves them for the next one. */
  async close(): Promise<void> {
    this.closing = true;
    clearTimeout(this.sweepTimer);
    await this.sweeping?.catch(() => {});
    await Promise.all(
      this.store
        .list()
        .map((session) => this.end(session, { status: "released", reason: "manager_shutdown" })),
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
    if (this.closing) {
      throw new ApiError(503, "shutting_down", "The manager is shutting down.");
    }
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
      openedBy: by,
      lastUsedAt: now,
      lastUsedBy: by,
      stopped: false,
    };
    const connection: Connection = { failedChecks: 0 };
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
    if (!session) throw notFound();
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

  /** When the session ends if nobody uses it from now on. */
  private closesAt(session: SessionRecord): number {
    return (
      session.endedAt ??
      Math.min(session.expiresAt, session.lastUsedAt + this.config.IDLE_TIMEOUT_MS)
    );
  }

  /** The browser behind a session, for a caller who may use it. */
  liveEndpoints(session: SessionRecord): BrowserEndpoints {
    const endpoints = this.connections.get(session.id)?.endpoints;
    if (session.status === "live" && endpoints) return endpoints;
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
    });
    const endpoints = withApiToken(started, apiToken);
    connection.endpoints = endpoints;
    await this.waitUntilReady(session, endpoints);
    connection.details = await createWorkerSession(endpoints, {
      ...options,
      sessionId: session.id,
    });
    connection.chromeId = await chromeId(endpoints);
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
    if (now >= this.closesAt(session)) {
      return this.end(session, { status: "released", reason: "idle" });
    }
    if (!instance?.endpoints) {
      return this.fail(session, "browser_exited", instance?.exit ?? "The browser is gone");
    }
    const connection = this.connections.get(session.id);
    if (!connection) return;
    try {
      const current = await chromeId(instance.endpoints);
      connection.failedChecks = 0;
      if (current !== connection.chromeId) {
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

  private async adopt(instance: BrowserInstance): Promise<boolean> {
    const { sessionId, metadata } = instance;
    const { ownerId, linkToken, controlKeyHash, apiToken } = metadata;
    const createdAt = Number(metadata.createdAt);
    const expiresAt = Number(metadata.expiresAt);
    if (!instance.endpoints || !ownerId || !linkToken || !apiToken || !createdAt) return false;
    if (!(expiresAt > Date.now())) return false;
    const endpoints = withApiToken(instance.endpoints, apiToken);
    try {
      const details = await currentWorkerSession(endpoints);
      if (details.id !== sessionId || details.status !== "live") return false;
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
        stopped: false,
      };
      const connection: Connection = {
        endpoints,
        details,
        chromeId: await chromeId(endpoints),
        failedChecks: 0,
      };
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
