import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import type { Actor } from "./auth.js";
import { ApiError, messageOf } from "./errors.js";
import type { RunningBrowsers } from "./running-browsers.js";
import type { BrowserRunner } from "./runners/runner.js";
import { pausedByPerson, shuttingDown, stillWorking, tooOld } from "./session-errors.js";
import { MAX_REST_WAIT_MS, type Connection, type SessionLife } from "./session-life.js";
import type { SessionRecord } from "./session-store.js";
import { chromeProcess, controlState, notePause } from "./worker.js";

const POLL_MS = 250;
/** How long Chrome has to answer after a pause. */
const WAKE_TIMEOUT_MS = 30_000;

/** Stops browsers that nobody uses, or that a person wants to stop, and lets them go on. */
export class Pauses {
  constructor(
    private readonly life: SessionLife,
    private readonly browsers: RunningBrowsers,
    private readonly runner: BrowserRunner,
    private readonly log: FastifyBaseLogger,
  ) {}

  pausedBy(session: SessionRecord): "person" | "idle" | undefined {
    return session.pausedBy ?? this.life.connections.get(session.id)?.pausing;
  }

  /**
   * Stops a browser after what is running in it. What arrives while it is paused is refused, so
   * nothing that was sent in the meantime happens when it goes on.
   */
  pause(session: SessionRecord, by: "person" | "idle"): Promise<void> {
    const connection = this.life.connections.get(session.id);
    if (!connection) return Promise.resolve();
    // From now on, nothing of the AI starts if it was a person.
    const announce = () => {
      if (!session.pausedBy && connection.pausing !== "person") connection.pausing = by;
    };
    announce();
    return this.life.inTurn(connection, async () => {
      try {
        // Again, because one that gave up before this one has cleared it.
        announce();
        if (session.endedAt) return;
        if (session.pausedAt) {
          // Someone who pauses everything means this one too.
          if (by === "person") session.pausedBy = by;
          return this.life.store.save(session);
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
    const endpoints = this.life.liveEndpoints(session);
    if (!(await this.life.rested(connection))) {
      throw stillWorking();
    }
    // Someone used it after the time was up.
    if (by === "idle" && Date.now() < this.life.times.closesAt(session)) return;
    // Also steps that another manager began, which this one doesn't know about.
    const deadline = Date.now() + MAX_REST_WAIT_MS;
    while ((await controlState(endpoints))?.working) {
      if (Date.now() > deadline) throw stillWorking();
      await sleep(POLL_MS);
    }
    // That can have taken a while.
    if (by === "idle" && Date.now() < this.life.times.closesAt(session)) return;
    const control = await notePause(endpoints);
    if (!control) throw tooOld();
    if (control.downloading) {
      throw new ApiError(409, "downloading", "The browser is downloading a file. Try again soon.");
    }
    // The next manager would not know who paused it.
    if (this.life.closing) throw shuttingDown();
    clearTimeout(connection.timer);
    for (const socket of connection.sockets) socket.destroy();
    await this.runner.pause(session.id);
    session.pausedAt = Date.now();
    session.pausedBy = by;
    this.life.store.save(session);
    this.log.info({ sessionId: session.id, by }, "Paused");
  }

  /** Lets a paused browser go on. An AI can't do that after a person paused it. */
  wake(session: SessionRecord, by: Actor): Promise<void> {
    const connection = this.life.connections.get(session.id);
    if (!connection || (!session.pausedAt && !connection.pausing)) return Promise.resolve();
    return this.life.inTurn(connection, async () => {
      if (!session.pausedAt || session.endedAt) return;
      if (by.via === "mcp" && session.pausedBy === "person") throw pausedByPerson();
      if (this.life.closing) throw shuttingDown();
      const pausedFor = Date.now() - session.pausedAt;
      try {
        await this.runner.unpause(session.id);
        await this.answers(session, connection);
      } catch (error) {
        await this.life.fail(
          session,
          "unresponsive",
          `The browser did not go on after a pause. ${messageOf(error)}`,
        );
      }
      if (session.endedAt) return;
      session.pausedAt = session.pausedBy = undefined;
      this.life.times.addPause(session, pausedFor);
      connection.wasPausedFor = pausedFor;
      this.life.touch(session, by);
      this.life.scheduleTimeout(session, connection);
      this.log.info({ sessionId: session.id, by, pausedFor }, "Went on after a pause");
      // The AI's access was turned off while the browser could not be told.
      if (session.controlRevokedAt && connection.control && connection.endpoints) {
        await this.life.hold(session, connection.endpoints, "person");
      }
    });
  }

  /** How long the browser was paused, if the AI doesn't know it yet. */
  tellPause(session: SessionRecord): number | undefined {
    const connection = this.life.connections.get(session.id);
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
        return await this.browsers.resume(session, connection, instance);
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await sleep(POLL_MS);
      }
    }
  }
}
