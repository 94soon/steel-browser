import type { FastifyBaseLogger } from "fastify";
import type { Actor } from "./auth.js";
import { ApiError } from "./errors.js";
import { lastWords } from "./last-words.js";
import type { BrowserEndpoints, BrowserRunner } from "./runners/runner.js";
import { closedForChrome, isPaused, reconnecting, tooOld } from "./session-errors.js";
import type { EndReason, SessionRecord, SessionStore } from "./session-store.js";
import type { SessionTimes } from "./session-times.js";
import { setHolder, type ControlState, type WorkerSession } from "./worker.js";

const ENDED_SESSIONS_KEPT = 50;
/** How long a pause or a switch to another Chrome waits for what is running. */
export const MAX_REST_WAIT_MS = 60_000;

export interface Connection {
  endpoints?: BrowserEndpoints;
  details?: WorkerSession;
  /** Missing when the browser was opened before a person could take control of it. */
  control?: ControlState;
  failedChecks: number;
  timer?: NodeJS.Timeout;
  switchTimer?: NodeJS.Timeout;
  /** Requests from an AI or the API that have no answer yet. */
  working: number;
  /** Called when the last of them is answered. */
  onRest?: () => void;
  /** What is connected to the browser through this manager, such as live views. */
  sockets: Set<{ destroy(): unknown }>;
  /** Pausing and resuming, one after the other. */
  turn: Promise<unknown>;
  /** Set from the moment that someone wants it paused. */
  pausing?: "person" | "idle";
  /** How long the last pause was, until the AI was told. */
  wasPausedFor?: number;
  /** Set while the browser is being removed. */
  stopping?: Promise<void>;
}

export const newConnection = (): Connection => ({
  failedChecks: 0,
  working: 0,
  sockets: new Set(),
  turn: Promise.resolve(),
});

export function withApiToken(endpoints: BrowserEndpoints, token: string): BrowserEndpoints {
  return { ...endpoints, api: { ...endpoints.api, headers: { "x-steel-api-token": token } } };
}

/**
 * The open browsers and how each session ends. Everything else that works with sessions uses this,
 * so that a session ends once and its timers stop with it.
 */
export class SessionLife {
  /** What belongs to this process and can't be stored, by session ID. */
  readonly connections = new Map<string, Connection>();
  /** True when this process is about to stop and takes no more work. */
  closing = false;

  constructor(
    private readonly runner: BrowserRunner,
    readonly store: SessionStore,
    readonly times: SessionTimes,
    private readonly log: FastifyBaseLogger,
  ) {
    // Sessions of an earlier manager process. The sweep connects to their browsers.
    for (const session of store.list()) {
      if (!session.stopped) this.connections.set(session.id, newConnection());
    }
  }

  /** The browser behind a session, for a caller who may use it. */
  liveEndpoints(session: SessionRecord): BrowserEndpoints {
    const endpoints = this.connections.get(session.id)?.endpoints;
    if (session.status === "live" && session.pausedAt) {
      throw isPaused();
    }
    if (session.status === "live") {
      if (endpoints) return endpoints;
      throw reconnecting();
    }
    if (session.endReason === "chrome_update") throw closedForChrome();
    throw session.status === "idle"
      ? new ApiError(409, "session_starting", "The session is still starting.")
      : new ApiError(410, "session_ended", `The session has ended (${session.endReason}).`);
  }

  /** Notes that someone uses the browser, which keeps it from closing early. */
  touch(session: SessionRecord, by: Actor): void {
    if (session.endedAt) return;
    session.lastUsedAt = Date.now();
    session.lastUsedBy = by;
    this.store.save(session);
  }

  async hold(
    session: SessionRecord,
    endpoints: BrowserEndpoints,
    holder: "ai" | "person",
  ): Promise<void> {
    const control = await setHolder(endpoints, holder);
    const connection = this.connections.get(session.id);
    if (connection) connection.control = control;
    if (!control) throw tooOld();
  }

  inTurn(connection: Connection, run: () => Promise<void>): Promise<void> {
    const result = connection.turn.then(run);
    connection.turn = result.catch(() => undefined);
    return result;
  }

  /** Waits for what an AI or the API is doing. False when that takes too long. */
  async rested(connection: Connection): Promise<boolean> {
    if (connection.working > 0) {
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        connection.onRest = resolve;
        timer = setTimeout(resolve, MAX_REST_WAIT_MS);
      });
      clearTimeout(timer);
    }
    return connection.working === 0;
  }

  isSwitching({ switchAt }: SessionRecord): boolean {
    return switchAt !== undefined && Date.now() >= switchAt;
  }

  scheduleTimeout(session: SessionRecord, connection: Connection): void {
    clearTimeout(connection.timer);
    connection.timer = setTimeout(
      () => void this.end(session, { status: "released", reason: "timeout" }),
      Math.max(0, session.expiresAt - Date.now()),
    );
  }

  scheduleSwitch(session: SessionRecord): void {
    const connection = this.connections.get(session.id);
    if (!connection || session.switchAt === undefined) return;
    clearTimeout(connection.switchTimer);
    connection.switchTimer = setTimeout(
      async () => {
        await this.rested(connection);
        await this.end(session, { status: "released", reason: "chrome_update" });
      },
      Math.max(0, session.switchAt - Date.now()),
    );
  }

  fail(session: SessionRecord, reason: EndReason, error: string): Promise<void> {
    if (!session.endedAt) session.error = error;
    return this.end(session, { status: "failed", reason });
  }

  /** Ends a session once, whoever asks first. Resolves when its browser is gone. */
  end(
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

  async stopBrowser(session: SessionRecord): Promise<void> {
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
}
