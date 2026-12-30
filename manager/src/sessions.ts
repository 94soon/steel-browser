import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { Principal } from "./auth.js";
import { safeEqual } from "./auth.js";
import type { Config } from "./config.js";
import { ApiError, notFound } from "./errors.js";
import type { BrowserEndpoints, BrowserInstance, BrowserRunner } from "./runners/runner.js";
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

type EndReason =
  | "released"
  | "timeout"
  | "manager_shutdown"
  | "start_failed"
  | "browser_exited"
  | "unresponsive";

export interface Session {
  id: string;
  ownerId: string;
  /** Lets the live view and CDP links of this one session work without the API key. */
  linkToken: string;
  /** "idle" while the browser starts, as in the steel-browser API. */
  status: "idle" | "live" | "released" | "failed";
  createdAt: number;
  expiresAt: number;
  endedAt?: number;
  endReason?: EndReason;
  error?: string;
  endpoints?: BrowserEndpoints;
  details?: WorkerSession;
  chromeId?: string;
  failedChecks: number;
  timer?: NodeJS.Timeout;
  /** Set while the browser is being removed. */
  stopping?: Promise<void>;
  /** True once the browser is gone. Until then the session counts toward the limit. */
  stopped: boolean;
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
  "PUBLIC_URL" | "MAX_SESSIONS" | "SESSION_TIMEOUT_MS" | "MAX_SESSION_TIMEOUT_MS"
>;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function withApiToken(endpoints: BrowserEndpoints, token: string): BrowserEndpoints {
  return { ...endpoints, api: { ...endpoints.api, headers: { "x-steel-api-token": token } } };
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private sweepTimer?: NodeJS.Timeout;
  private sweeping?: Promise<void>;
  private closing = false;

  constructor(
    private readonly runner: BrowserRunner,
    private readonly config: SessionManagerConfig,
    private readonly log: FastifyBaseLogger,
  ) {}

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
      [...this.sessions.values()].map((session) =>
        this.end(session, "released", "manager_shutdown"),
      ),
    );
  }

  async create(principal: Principal, body: unknown): Promise<Session> {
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
    if (this.sessions.has(id)) {
      throw new ApiError(409, "session_exists", "A session with this ID already exists.");
    }
    // No await between this check and the insert below, so parallel requests can't pass it.
    const active = [...this.sessions.values()].filter((session) => !session.stopped).length;
    if (active >= this.config.MAX_SESSIONS) {
      throw new ApiError(
        429,
        "session_limit_reached",
        `All ${this.config.MAX_SESSIONS} browser sessions are in use. Release one, or raise MAX_SESSIONS.`,
      );
    }

    const now = Date.now();
    const session: Session = {
      id,
      ownerId: principal.ownerId,
      linkToken: randomBytes(24).toString("base64url"),
      status: "idle",
      createdAt: now,
      expiresAt: now + timeout,
      failedChecks: 0,
      stopped: false,
    };
    this.sessions.set(id, session);
    try {
      await this.launch(session, options);
    } catch (error) {
      if (session.status === "idle") {
        session.error = message(error);
        this.log.error({ err: error, sessionId: id }, "Session failed to start");
        await this.end(session, "failed", "start_failed");
      } else {
        // Ended while it was starting, and that stop may have run before the browser existed.
        await session.stopping;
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

  list(principal: Principal): Session[] {
    return [...this.sessions.values()]
      .filter((session) => session.ownerId === principal.ownerId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  get(principal: Principal, id: string): Session {
    const session = this.sessions.get(id.toLowerCase());
    // Someone else's session looks the same as one that doesn't exist.
    if (!session || session.ownerId !== principal.ownerId) throw notFound();
    return session;
  }

  /** The browser behind an ID, for a caller who may use it. */
  liveEndpoints(session: Session): BrowserEndpoints {
    if (session.status === "live" && session.endpoints) return session.endpoints;
    throw session.status === "idle"
      ? new ApiError(409, "session_starting", "The session is still starting.")
      : new ApiError(410, "session_ended", `The session has ended (${session.endReason}).`);
  }

  byLink(id: string, token: string): Session {
    const session = this.sessions.get(id);
    if (!session || !safeEqual(session.linkToken, token)) throw notFound();
    return session;
  }

  async release(principal: Principal, id: string): Promise<Session> {
    const session = this.get(principal, id);
    await this.end(session, "released", "released");
    return session;
  }

  async releaseAll(principal: Principal): Promise<Session[]> {
    const active = this.list(principal).filter((session) => !session.endedAt);
    await Promise.all(active.map((session) => this.end(session, "released", "released")));
    return active;
  }

  describe(session: Session) {
    return {
      ...session.details,
      id: session.id,
      status: session.status,
      createdAt: new Date(session.createdAt).toISOString(),
      expiresAt: new Date(session.expiresAt).toISOString(),
      timeout: session.expiresAt - session.createdAt,
      duration: (session.endedAt ?? Date.now()) - session.createdAt,
      ...(session.endedAt && {
        endedAt: new Date(session.endedAt).toISOString(),
        endReason: session.endReason,
        error: session.error,
      }),
    };
  }

  private async launch(session: Session, options: Record<string, unknown>): Promise<void> {
    const publicUrl = new URL(this.config.PUBLIC_URL);
    // steel-browser builds every link it returns from DOMAIN, so this makes the links in its
    // answers and in the live view page lead back through the manager.
    const domain = `${publicUrl.host}${publicUrl.pathname.replace(/\/$/, "")}/s/${session.id}/${
      session.linkToken
    }`;
    // Pages in the browser can reach steel-browser on localhost, but can't know this.
    const apiToken = randomBytes(24).toString("base64url");
    const endpoints = await this.runner.start({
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
        apiToken,
        createdAt: String(session.createdAt),
        expiresAt: String(session.expiresAt),
      },
    });
    session.endpoints = withApiToken(endpoints, apiToken);
    await this.waitUntilReady(session, session.endpoints);
    session.details = await createWorkerSession(session.endpoints, {
      ...options,
      sessionId: session.id,
    });
    session.chromeId = await chromeId(session.endpoints);
    this.assertStarting(session);
    session.status = "live";
    this.scheduleTimeout(session);
  }

  private async waitUntilReady(session: Session, endpoints: BrowserEndpoints): Promise<void> {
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

  private assertStarting(session: Session): void {
    if (session.status !== "idle") throw new Error("The session ended while it was starting");
  }

  private scheduleTimeout(session: Session): void {
    session.timer = setTimeout(
      () => void this.end(session, "released", "timeout"),
      Math.max(0, session.expiresAt - Date.now()),
    );
  }

  /** Ends a session once, whoever asks first. Resolves when its browser is gone. */
  private end(session: Session, status: "released" | "failed", reason: EndReason): Promise<void> {
    if (!session.endedAt) {
      clearTimeout(session.timer);
      session.status = status;
      session.endReason = reason;
      session.endedAt = Date.now();
      this.log.info({ sessionId: session.id, reason, error: session.error }, "Session ended");
      session.stopping = this.stopBrowser(session);
    }
    return session.stopping ?? Promise.resolve();
  }

  private async stopBrowser(session: Session): Promise<void> {
    try {
      await this.runner.stop(session.id);
      session.stopped = true;
      this.forgetOldSessions();
    } catch (error) {
      // The sweep tries again.
      this.log.error({ err: error, sessionId: session.id }, "Could not remove a browser");
    } finally {
      session.stopping = undefined;
    }
  }

  private forgetOldSessions(): void {
    const ended = [...this.sessions.values()]
      .filter((session) => session.stopped)
      .sort((a, b) => b.endedAt! - a.endedAt!);
    for (const session of ended.slice(ENDED_SESSIONS_KEPT)) this.sessions.delete(session.id);
  }

  /** Compares what should be running with what is, and cleans up the difference. */
  sweep(): Promise<void> {
    this.sweeping ??= this.runSweep().finally(() => (this.sweeping = undefined));
    return this.sweeping;
  }

  private async runSweep(): Promise<void> {
    // Taken before the list, so a session that goes live meanwhile isn't mistaken for a lost one.
    const live = [...this.sessions.values()].filter((session) => session.status === "live");
    const instances = new Map(
      (await this.runner.list()).map((instance) => [instance.sessionId, instance]),
    );
    await Promise.all([
      ...live.map((session) => this.check(session, instances.get(session.id))),
      ...[...instances.values()].map((instance) => this.reconcile(instance)),
    ]);
  }

  private async check(session: Session, instance: BrowserInstance | undefined): Promise<void> {
    if (Date.now() >= session.expiresAt) {
      // Timers stand still while a laptop sleeps.
      return this.end(session, "released", "timeout");
    }
    if (!instance?.endpoints) {
      return this.fail(session, "browser_exited", instance?.exit ?? "The browser is gone");
    }
    try {
      const current = await chromeId(instance.endpoints);
      session.failedChecks = 0;
      if (current !== session.chromeId) {
        return this.fail(session, "browser_exited", "Chrome was closed or crashed");
      }
    } catch (error) {
      session.failedChecks += 1;
      if (session.failedChecks >= MAX_FAILED_CHECKS) {
        return this.fail(
          session,
          "unresponsive",
          `The browser stopped answering. ${message(error)}`,
        );
      }
    }
  }

  private fail(session: Session, reason: EndReason, error: string): Promise<void> {
    if (!session.endedAt) session.error = error;
    return this.end(session, "failed", reason);
  }

  private async reconcile(instance: BrowserInstance): Promise<void> {
    const session = this.sessions.get(instance.sessionId);
    if (!session) {
      const adopted = await this.adopt(instance);
      if (adopted) return;
      this.log.warn({ sessionId: instance.sessionId }, "Removing a leftover browser");
      await this.runner
        .stop(instance.sessionId)
        .catch((error) => this.log.error({ err: error }, "Could not remove a leftover browser"));
    } else if (session.endedAt && !session.stopping) {
      await this.stopBrowser(session);
    }
  }

  private async adopt(instance: BrowserInstance): Promise<boolean> {
    const { sessionId, metadata } = instance;
    const { ownerId, linkToken, apiToken } = metadata;
    const createdAt = Number(metadata.createdAt);
    const expiresAt = Number(metadata.expiresAt);
    if (!instance.endpoints || !ownerId || !linkToken || !apiToken || !createdAt) return false;
    if (!(expiresAt > Date.now())) return false;
    const endpoints = withApiToken(instance.endpoints, apiToken);
    try {
      const details = await currentWorkerSession(endpoints);
      if (details.id !== sessionId || details.status !== "live") return false;
      const session: Session = {
        id: sessionId,
        ownerId,
        linkToken,
        status: "live",
        createdAt,
        expiresAt,
        endpoints,
        details,
        chromeId: await chromeId(endpoints),
        failedChecks: 0,
        stopped: false,
      };
      this.sessions.set(sessionId, session);
      this.scheduleTimeout(session);
      this.log.info({ sessionId }, "Picked up a running session");
      return true;
    } catch (error) {
      this.log.warn({ err: error, sessionId }, "Could not pick up a running browser");
      return false;
    }
  }
}
