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
  controlState,
  createWorkerSession,
  currentWorkerSession,
  isReady,
  notInControl,
  notePause,
  sendInput,
  setHolder,
  type ControlState,
  type NeedsPerson,
  type SiteWarning,
  type WorkerSession,
} from "./worker.js";

const START_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 50;
const SWEEP_INTERVAL_MS = 5000;
/** Consecutive failed checks before a browser that still runs counts as hung. */
const MAX_FAILED_CHECKS = 6;
const ENDED_SESSIONS_KEPT = 50;
/** What a person adds at a time, and has at least after taking control. */
const EXTENSION_MS = 30 * 60_000;
/** How long a pause or a switch to another Chrome waits for what is running. */
const MAX_REST_WAIT_MS = 60_000;
/** How long Chrome has to answer after a pause. */
const WAKE_TIMEOUT_MS = 30_000;
/** How long a pause by a person lasts when PAUSE_TIMEOUT_MS is 0. */
const PERSON_PAUSE_MS = 60 * 60_000;
/** How long a check of the browsers may hold up a start or a stop. Nobody can connect meanwhile. */
const MAX_SWEEP_WAIT_MS = 1000;

interface Connection {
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

const newConnection = (): Connection => ({
  failedChecks: 0,
  working: 0,
  sockets: new Set(),
  turn: Promise.resolve(),
});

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

const withPerson = () =>
  new ApiError(423, "person_in_control", "The user is using this browser now. Nothing was run.");

const tooOld = () =>
  new ApiError(
    501,
    "not_supported",
    "This browser was opened before the server could do this. A new browser can.",
  );

const stillWorking = () =>
  new ApiError(409, "still_working", "The AI's steps take too long. Try again soon.");
const isPaused = () =>
  new ApiError(409, "session_paused", "This browser is paused. Resume it first.");

const pausedByPerson = () =>
  new ApiError(423, "paused_by_person", "The user paused this browser. Nothing was run.");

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

  /** What happens when nobody uses a browser, in words. */
  describeIdle(): string {
    const minutes = (time: number) => `${Math.round(time / 60_000)} minutes`;
    const { IDLE_TIMEOUT_MS: idle, PAUSE_TIMEOUT_MS: pause } = this.config;
    return pause > 0
      ? `It pauses when it isn't used for ${minutes(
          idle,
        )} and goes on with your next call, but it closes after ${minutes(pause)} of pause.`
      : `It closes when it isn't used for ${minutes(idle)}.`;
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
    const active = this.store
      .list()
      .filter(({ stopped, endReason }) => !stopped && endReason !== "made_room");
    const room = active.length >= this.config.MAX_SESSIONS ? this.leastNeeded(active) : undefined;
    if (active.length - (room ? 1 : 0) >= this.config.MAX_SESSIONS) {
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
      // Before the new one starts, so that the computer's memory is enough for both.
      if (room) await this.end(room, { status: "released", reason: "made_room" });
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

  /** The browser that was paused first because nobody used it. */
  private leastNeeded(sessions: SessionRecord[]): SessionRecord | undefined {
    return sessions
      .filter(({ pausedBy, endedAt }) => pausedBy === "idle" && !endedAt)
      .filter(({ id }) => !this.connections.get(id)?.pausing)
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
    if (!session) throw this.foundAll ? notFound() : reconnecting();
    if (session.controlRevokedAt) {
      throw new ApiError(403, "access_revoked", "The user turned off your access to this browser.");
    }
    return session;
  }

  /** As `byKey`, for anything that reads or changes the browser. */
  forAi(principal: Principal, key: string): SessionRecord {
    const session = this.byKey(principal, key);
    if (session.personSince) throw withPerson();
    if (this.pausedBy(session) === "person") throw pausedByPerson();
    return session;
  }

  private pausedBy(session: SessionRecord): "person" | "idle" | undefined {
    return session.pausedBy ?? this.connections.get(session.id)?.pausing;
  }

  /**
   * Stops a browser after what is running in it. What arrives while it is paused is refused, so
   * nothing that was sent in the meantime happens when it goes on.
   */
  pause(session: SessionRecord, by: "person" | "idle"): Promise<void> {
    const connection = this.connections.get(session.id);
    if (!connection) return Promise.resolve();
    // From now on, nothing of the AI starts if it was a person.
    const announce = () => {
      if (!session.pausedBy && connection.pausing !== "person") connection.pausing = by;
    };
    announce();
    return this.inTurn(connection, async () => {
      try {
        // Again, because one that gave up before this one has cleared it.
        announce();
        if (session.endedAt) return;
        if (session.pausedAt) {
          // Someone who pauses everything means this one too.
          if (by === "person") session.pausedBy = by;
          return this.store.save(session);
        }
        await this.pauseNow(session, connection, by);
      } finally {
        // A person may have asked for one while this was an idle one.
        if (connection.pausing === by) connection.pausing = undefined;
      }
    });
  }

  private async pauseNow(
    session: SessionRecord,
    connection: Connection,
    by: "person" | "idle",
  ): Promise<void> {
    const endpoints = this.liveEndpoints(session);
    if (!(await this.rested(connection))) {
      throw stillWorking();
    }
    // Someone used it after the time was up.
    if (by === "idle" && Date.now() < this.closesAt(session)) return;
    // Also steps that another manager began, which this one doesn't know about.
    const deadline = Date.now() + MAX_REST_WAIT_MS;
    while ((await controlState(endpoints))?.working) {
      if (Date.now() > deadline) throw stillWorking();
      await sleep(READY_POLL_MS);
    }
    // That can have taken a while.
    if (by === "idle" && Date.now() < this.closesAt(session)) return;
    const control = await notePause(endpoints);
    if (!control) throw tooOld();
    if (control.downloading) {
      throw new ApiError(409, "downloading", "The browser is downloading a file. Try again soon.");
    }
    // The next manager would not know who paused it.
    if (this.closing) throw shuttingDown();
    clearTimeout(connection.timer);
    for (const socket of connection.sockets) socket.destroy();
    await this.runner.pause(session.id);
    session.pausedAt = Date.now();
    session.pausedBy = by;
    this.store.save(session);
    this.log.info({ sessionId: session.id, by }, "Paused");
  }

  /** Lets a paused browser go on. An AI can't do that after a person paused it. */
  wake(session: SessionRecord, by: Actor): Promise<void> {
    const connection = this.connections.get(session.id);
    if (!connection || (!session.pausedAt && !connection.pausing)) return Promise.resolve();
    return this.inTurn(connection, async () => {
      if (!session.pausedAt || session.endedAt) return;
      if (by.via === "mcp" && session.pausedBy === "person") throw pausedByPerson();
      if (this.closing) throw shuttingDown();
      const pausedFor = Date.now() - session.pausedAt;
      try {
        await this.runner.unpause(session.id);
        await this.answers(session, connection);
      } catch (error) {
        await this.fail(
          session,
          "unresponsive",
          `The browser did not go on after a pause. ${message(error)}`,
        );
      }
      if (session.endedAt) return;
      session.pausedAt = session.pausedBy = undefined;
      // The time that it stood still doesn't count, except toward the longest time.
      session.expiresAt = Math.min(session.expiresAt + pausedFor, this.maxExpiresAt(session));
      connection.wasPausedFor = pausedFor;
      this.touch(session, by);
      this.scheduleTimeout(session, connection);
      this.log.info({ sessionId: session.id, by, pausedFor }, "Went on after a pause");
      // The AI's access was turned off while the browser could not be told.
      if (session.controlRevokedAt && connection.control && connection.endpoints) {
        await this.hold(session, connection.endpoints, "person");
      }
    });
  }

  /** With the firewall off, a site in the private network that fails is only down. */
  readonly isBlocked = ({ reason }: Pick<SiteWarning, "reason">): boolean =>
    reason !== "private_network" || !this.config.ALLOW_PRIVATE_NETWORKS;

  /** What the AI's last look at the page showed. The next sweep asks the browser itself. */
  noteNeeds(session: SessionRecord, needs: NeedsPerson | undefined): void {
    const control = this.connections.get(session.id)?.control;
    if (control) control.needs = needs;
  }

  /** How long the browser was paused, if the AI doesn't know it yet. */
  tellPause(session: SessionRecord): number | undefined {
    const connection = this.connections.get(session.id);
    const time = connection?.wasPausedFor;
    if (connection) connection.wasPausedFor = undefined;
    return time;
  }

  /** Waits until Chrome answers, and connects to it if another manager had paused it. */
  private async answers(session: SessionRecord, connection: Connection): Promise<void> {
    const deadline = Date.now() + WAKE_TIMEOUT_MS;
    for (;;) {
      try {
        if (connection.endpoints) {
          const { id } = await chromeProcess(connection.endpoints);
          if (id !== session.chromeId) throw new Error("Chrome was closed or crashed");
          return;
        }
        const instance = (await this.runner.list()).find((one) => one.sessionId === session.id);
        if (!instance?.endpoints) throw new Error(instance?.exit ?? "The browser is gone");
        return await this.resume(session, connection, instance);
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await sleep(READY_POLL_MS);
      }
    }
  }

  private inTurn(connection: Connection, run: () => Promise<void>): Promise<void> {
    const result = connection.turn.then(run);
    connection.turn = result.catch(() => undefined);
    return result;
  }

  /** Waits for what an AI or the API is doing. False when that takes too long. */
  private async rested(connection: Connection): Promise<boolean> {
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

  /** Remembers a connection to the browser, so that it can be cut before a pause. */
  addSocket(session: SessionRecord, socket: { destroy(): unknown }): () => void {
    const sockets = this.connections.get(session.id)?.sockets;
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
    if (this.isSwitching(session)) throw closedForChrome();
    const before = session.personSince;
    // First, so that nothing of the AI starts meanwhile.
    session.personSince ??= Date.now();
    try {
      await this.hold(session, endpoints, "person");
    } catch (error) {
      session.personSince = before;
      throw error;
    }
    this.touch(session, by);
    this.keepAtLeast(session, EXTENSION_MS);
    this.log.info({ sessionId: session.id, by }, "A person took control");
  }

  /** Lets the AI go on. Only ever because the person asked for it. */
  async handBack(session: SessionRecord, by: Actor): Promise<void> {
    const endpoints = this.liveEndpoints(session);
    if (!session.personSince) return;
    await this.hold(session, endpoints, "ai");
    session.personSince = undefined;
    this.touch(session, by);
    this.log.info({ sessionId: session.id, by }, "The AI has control again");
  }

  /** Passes on what the person did in the browser. Not done when a part of it was not. */
  async input(session: SessionRecord, input: object, by: Actor) {
    const endpoints = this.liveEndpoints(session);
    if (!session.personSince) throw notInControl();
    this.touch(session, by);
    const { done, dialog } = await sendInput(endpoints, input);
    const control = this.connections.get(session.id)?.control;
    if (control) control.dialog = dialog;
    return { done, dialog };
  }

  private async hold(
    session: SessionRecord,
    endpoints: BrowserEndpoints,
    holder: "ai" | "person",
  ): Promise<void> {
    const control = await setHolder(endpoints, holder);
    const connection = this.connections.get(session.id);
    if (connection) connection.control = control;
    if (!control) throw tooOld();
  }

  /** As far as the browser's longest time allows. */
  private keepAtLeast(session: SessionRecord, time: number): void {
    const until = Math.min(Date.now() + time, this.maxExpiresAt(session));
    session.keepUntil = Math.max(session.keepUntil ?? 0, until);
    session.expiresAt = Math.max(session.expiresAt, session.keepUntil);
    this.store.save(session);
    this.scheduleTimeout(session, this.connections.get(session.id)!);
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
    const connection = this.connections.get(session.id);
    const canBeTold = session.status === "live" && !session.pausedAt;
    if (canBeTold && connection?.endpoints && connection.control) {
      await this.hold(session, connection.endpoints, "person");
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
    if (this.connections.get(session.id)?.control) await this.hold(session, endpoints, "ai");
    session.controlRevokedAt = undefined;
    session.personSince = undefined;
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
        await this.rested(connection);
        await this.end(session, { status: "released", reason: "chrome_update" });
      },
      Math.max(0, session.switchAt - Date.now()),
    );
  }

  private maxExpiresAt(session: SessionRecord): number {
    return session.maxExpiresAt ?? session.createdAt + this.config.MAX_SESSION_TIMEOUT_MS;
  }

  /** When the session is paused or ends because of no use, if nobody uses it from now on. */
  private idleAt({ lastUsedAt, keepUntil = 0 }: SessionRecord): number {
    return Math.max(lastUsedAt + this.config.IDLE_TIMEOUT_MS, keepUntil);
  }

  /** When the session ends if nobody uses it from now on. */
  private closesAt(session: SessionRecord): number {
    const { endedAt, expiresAt, pausedAt, switchAt = Infinity } = session;
    if (!endedAt && pausedAt) {
      // Without pauses for browsers that nobody uses, a person can still pause one.
      const pauseEnd = pausedAt + (this.config.PAUSE_TIMEOUT_MS || PERSON_PAUSE_MS);
      return Math.min(pauseEnd, switchAt, this.maxExpiresAt(session));
    }
    return endedAt ?? Math.min(expiresAt, switchAt, this.idleAt(session));
  }

  private closesBecause(session: SessionRecord): "chrome_update" | "idle" | "timeout" | "paused" {
    const closesAt = this.closesAt(session);
    if (closesAt === session.switchAt) return "chrome_update";
    if (session.pausedAt) return "paused";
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
    if (connection.pausing) throw isPaused();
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

  /** What a person can do with the browser now. */
  controlOf(session: SessionRecord) {
    const control = this.connections.get(session.id)?.control;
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
      pauseTimeout: this.config.PAUSE_TIMEOUT_MS,
      ...(session.pausedAt &&
        !session.endedAt && {
          pausedAt: new Date(session.pausedAt).toISOString(),
          pausedBy: session.pausedBy,
        }),
      ...(!session.endedAt && {
        ...this.timeLeft(session),
        canExtend:
          session.status === "live" &&
          !session.switchAt &&
          !session.pausedAt &&
          this.closesAt(session) < this.maxExpiresAt(session),
      }),
      chromeVersion: session.chromeVersion,
      ...(session.status === "live" && {
        control: this.controlOf(session).holder,
        needsPerson: this.controlOf(session).needs,
        dialog: this.controlOf(session).dialog,
      }),
      warnings: (this.connections.get(session.id)?.control?.warnings ?? []).filter(this.isBlocked),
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
        // The session below starts the only browser that is needed.
        LAUNCH_ON_START: "false",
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
    this.touch(session, session.openedBy);
    this.scheduleTimeout(session, connection);
  }

  private async waitUntilReady(session: SessionRecord, endpoints: BrowserEndpoints): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (let attempt = 1; ; attempt++) {
      this.assertStarting(session);
      if (await isReady(endpoints)) return;
      // About once a second, because this asks Docker about every browser.
      if (attempt % 20 === 0) {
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
    if (!session.pausedAt && now >= session.expiresAt) {
      // Timers stand still while a laptop sleeps.
      return this.end(session, { status: "released", reason: "timeout" });
    }
    if (session.switchAt && now >= session.switchAt + MAX_REST_WAIT_MS) {
      return this.end(session, { status: "released", reason: "chrome_update" });
    }
    const connection = this.connections.get(session.id);
    if (!connection) return;
    if (now >= this.closesAt(session) && !this.isSwitching(session)) {
      if (session.pausedAt) return this.end(session, { status: "released", reason: "paused" });
      // Before this manager is connected to it, it can't be paused.
      const canRest = connection.endpoints || this.config.PAUSE_TIMEOUT_MS === 0;
      if (canRest) return this.restOrEnd(session, connection);
    }
    if (!instance?.endpoints) {
      return this.fail(session, "browser_exited", instance?.exit ?? "The browser is gone");
    }
    if (connection.pausing) return;
    if (instance.paused !== undefined && instance.paused !== Boolean(session.pausedAt)) {
      return this.followPause(session, connection);
    }
    if (session.pausedAt) return;
    try {
      if (!connection.endpoints) return await this.resume(session, connection, instance);
      const { id: current } = await chromeProcess(instance.endpoints);
      connection.failedChecks = 0;
      if (current !== session.chromeId) {
        return this.fail(session, "browser_exited", "Chrome was closed or crashed");
      }
      if (connection.control) {
        // Only for the dashboard, so the browser isn't given up when this fails.
        const control = await controlState(connection.endpoints).catch(() => undefined);
        if (control) connection.control = control;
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

  private async restOrEnd(session: SessionRecord, connection: Connection): Promise<void> {
    if (connection.pausing || connection.working > 0) return;
    if (this.config.PAUSE_TIMEOUT_MS > 0) {
      try {
        return await this.pause(session, "idle");
      } catch (error) {
        // It is not idle after all. The next sweep looks again.
        const busy = ["downloading", "still_working", "shutting_down"];
        if (error instanceof ApiError && busy.includes(error.code)) return;
        this.log.warn({ sessionId: session.id, reason: message(error) }, "Could not pause");
      }
    }
    await this.end(session, { status: "released", reason: "idle" });
  }

  /** The manager stopped between a pause and its record, or someone paused it in Docker. */
  private followPause(session: SessionRecord, connection: Connection): Promise<void> {
    return this.inTurn(connection, async () => {
      // Asked again, because it may have changed since the sweep began.
      const instance = (await this.runner.list()).find((one) => one.sessionId === session.id);
      if (!instance?.endpoints || session.endedAt) return;
      if (instance.paused && !session.pausedAt) {
        session.pausedAt = Date.now();
        // Nobody knows who it was, so it waits for a person.
        session.pausedBy = "person";
        clearTimeout(connection.timer);
      } else if (!instance.paused && session.pausedAt) {
        session.expiresAt = Math.min(
          session.expiresAt + Date.now() - session.pausedAt,
          this.maxExpiresAt(session),
        );
        session.pausedAt = session.pausedBy = undefined;
        session.lastUsedAt = Date.now();
        if (connection.endpoints) this.scheduleTimeout(session, connection);
      }
      this.store.save(session);
    });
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
      control: await controlState(connected),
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
    const { endpoints, details, control, chrome, isLive } = await this.reconnect(instance);
    if (session.endedAt) return;
    // Unknown when it was paused as this manager found it.
    session.chromeId ??= chrome.id;
    if (!isLive || chrome.id !== session.chromeId) {
      return this.fail(session, "browser_exited", "Chrome was closed or crashed");
    }
    if (instance.revoked && !session.controlRevokedAt) {
      session.controlRevokedAt = Date.now();
    }
    this.followHolder(session, control);
    session.chromeVersion = chrome.version;
    this.store.save(session);
    connection.control = control;
    connection.endpoints = endpoints;
    connection.details = details;
    connection.failedChecks = 0;
    this.scheduleTimeout(session, connection);
    this.scheduleSwitch(session);
    this.log.info({ sessionId: session.id }, "Went on with a running session");
  }

  /** The browser decides, because the manager may have stopped while it was changing. */
  private followHolder(session: SessionRecord, control: ControlState | undefined): void {
    if (!control || session.controlRevokedAt) return;
    session.personSince =
      control.holder === "person" ? session.personSince ?? Date.now() : undefined;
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
      const connected = instance.paused ? undefined : await this.reconnect(instance);
      if (connected && !connected.isLive) return false;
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
        ...(connected
          ? { chromeId: connected.chrome.id, chromeVersion: connected.chrome.version }
          : // Nobody knows who paused it, so it waits for a person.
            { pausedAt: Date.now(), pausedBy: "person" }),
        stopped: false,
      };
      const connection: Connection = newConnection();
      if (connected) {
        const { endpoints, details, control } = connected;
        this.followHolder(session, control);
        Object.assign(connection, { endpoints, details, control });
        this.scheduleTimeout(session, connection);
      }
      this.connections.set(sessionId, connection);
      this.store.save(session);
      this.log.info({ sessionId }, "Picked up a running session");
      return true;
    } catch (error) {
      this.log.warn({ err: error, sessionId }, "Could not pick up a running browser");
      return false;
    }
  }
}
