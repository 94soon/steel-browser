import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { ApiError, messageOf } from "./errors.js";
import type { Pauses } from "./pauses.js";
import type { RunningBrowsers } from "./running-browsers.js";
import type { BrowserInstance, BrowserRunner } from "./runners/runner.js";
import { MAX_REST_WAIT_MS, type Connection, type SessionLife } from "./session-life.js";
import type { SessionRecord } from "./session-store.js";
import { chromeProcess, controlState } from "./worker.js";

const SWEEP_INTERVAL_MS = 5000;
/** Consecutive failed checks before a browser that still runs counts as hung. */
const MAX_FAILED_CHECKS = 6;
/** How long a check of the browsers may hold up a start or a stop. Nobody can connect meanwhile. */
export const MAX_SWEEP_WAIT_MS = 1000;

/** Compares every few seconds what should be running with what is. */
export class Supervisor {
  private timer?: NodeJS.Timeout;
  private sweeping?: Promise<void>;
  /** False while browsers that only Docker knows about may still be missing from the store. */
  foundAll = true;

  constructor(
    private readonly life: SessionLife,
    private readonly browsers: RunningBrowsers,
    private readonly pauses: Pauses,
    private readonly runner: BrowserRunner,
    private readonly pausesIdle: boolean,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** Resolves when the browsers that run already are known, or soon if one of them hangs. */
  async start(): Promise<void> {
    this.foundAll = false;
    const first = this.sweep();
    first
      .catch((error) => this.log.error({ err: error }, "First sweep failed"))
      .finally(() => (this.foundAll = true));
    // One browser that hangs must not keep the others waiting. Until it answers, its session says
    // that the server is connecting to it again.
    await Promise.race([first, sleep(MAX_SWEEP_WAIT_MS)]);
    const loop = () => {
      this.timer = setTimeout(async () => {
        await this.sweep().catch((error) => this.log.error({ err: error }, "Sweep failed"));
        if (!this.life.closing) loop();
      }, SWEEP_INTERVAL_MS);
    };
    loop();
  }

  /** Resolves when the running check is done, or after `maxWaitMs`. */
  async stop(maxWaitMs = Infinity): Promise<void> {
    clearTimeout(this.timer);
    const running = this.sweeping?.catch(() => {});
    await (maxWaitMs === Infinity ? running : Promise.race([running, sleep(maxWaitMs)]));
  }

  /** Compares what should be running with what is, and cleans up the difference. */
  sweep(): Promise<void> {
    this.sweeping ??= this.runSweep().finally(() => (this.sweeping = undefined));
    return this.sweeping;
  }

  private async runSweep(): Promise<void> {
    // Taken before the list, so a session that goes live meanwhile isn't mistaken for a lost one.
    const live = this.life.store.list().filter((session) => session.status === "live");
    const instances = new Map(
      (await this.runner.list()).map((instance) => [instance.sessionId, instance]),
    );
    await Promise.all([
      ...live.map((session) => this.check(session, instances.get(session.id))),
      // Ended, but the manager stopped before it had noted that the browser is gone.
      ...this.life.store
        .list()
        .filter(({ id, endedAt, stopped }) => endedAt && !stopped && !instances.has(id))
        .filter(({ id }) => !this.life.connections.get(id)?.stopping)
        .map((session) => this.life.stopBrowser(session)),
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
      return this.life.end(session, { status: "released", reason: "timeout" });
    }
    if (session.switchAt && now >= session.switchAt + MAX_REST_WAIT_MS) {
      return this.life.end(session, { status: "released", reason: "chrome_update" });
    }
    const connection = this.life.connections.get(session.id);
    if (!connection) return;
    if (now >= this.life.times.closesAt(session) && !this.life.isSwitching(session)) {
      if (session.pausedAt) return this.life.end(session, { status: "released", reason: "paused" });
      // Before this manager is connected to it, it can't be paused.
      const canRest = connection.endpoints || !this.pausesIdle;
      if (canRest) return this.restOrEnd(session, connection);
    }
    if (!instance?.endpoints) {
      return this.life.fail(session, "browser_exited", instance?.exit ?? "The browser is gone");
    }
    if (connection.pausing) return;
    if (instance.paused !== undefined && instance.paused !== Boolean(session.pausedAt)) {
      return this.followPause(session, connection);
    }
    if (session.pausedAt) return;
    try {
      if (!connection.endpoints) return await this.browsers.resume(session, connection, instance);
      const { id: current } = await chromeProcess(instance.endpoints);
      connection.failedChecks = 0;
      if (current !== session.chromeId) {
        return this.life.fail(session, "browser_exited", "Chrome was closed or crashed");
      }
      if (connection.control) {
        // Only for the dashboard, so the browser isn't given up when this fails.
        const control = await controlState(connection.endpoints).catch(() => undefined);
        if (control) connection.control = control;
      }
    } catch (error) {
      connection.failedChecks += 1;
      if (connection.failedChecks >= MAX_FAILED_CHECKS) {
        return this.life.fail(
          session,
          "unresponsive",
          `The browser stopped answering. ${messageOf(error)}`,
        );
      }
    }
  }

  private async restOrEnd(session: SessionRecord, connection: Connection): Promise<void> {
    if (connection.pausing || connection.working > 0) return;
    if (this.pausesIdle) {
      try {
        return await this.pauses.pause(session, "idle");
      } catch (error) {
        // It is not idle after all. The next sweep looks again.
        const busy = ["downloading", "still_working", "shutting_down"];
        if (error instanceof ApiError && busy.includes(error.code)) return;
        this.log.warn({ sessionId: session.id, reason: messageOf(error) }, "Could not pause");
      }
    }
    await this.life.end(session, { status: "released", reason: "idle" });
  }

  /** The manager stopped between a pause and its record, or someone paused it in Docker. */
  private followPause(session: SessionRecord, connection: Connection): Promise<void> {
    return this.life.inTurn(connection, async () => {
      // Asked again, because it may have changed since the sweep began.
      const instance = (await this.runner.list()).find((one) => one.sessionId === session.id);
      if (!instance?.endpoints || session.endedAt) return;
      if (instance.paused && !session.pausedAt) {
        session.pausedAt = Date.now();
        // Nobody knows who it was, so it waits for a person.
        session.pausedBy = "person";
        clearTimeout(connection.timer);
      } else if (!instance.paused && session.pausedAt) {
        this.life.times.addPause(session, Date.now() - session.pausedAt);
        session.pausedAt = session.pausedBy = undefined;
        session.lastUsedAt = Date.now();
        if (connection.endpoints) this.life.scheduleTimeout(session, connection);
      }
      this.life.store.save(session);
    });
  }

  private async reconcile(instance: BrowserInstance): Promise<void> {
    const session = this.life.store.get(instance.sessionId);
    if (!session) {
      const adopted = await this.browsers.adopt(instance);
      if (adopted) return;
      this.log.warn({ sessionId: instance.sessionId }, "Removing a leftover browser");
      await this.runner
        .stop(instance.sessionId)
        .catch((error) => this.log.error({ err: error }, "Could not remove a leftover browser"));
    } else if (session.endedAt && !this.life.connections.get(session.id)?.stopping) {
      await this.life.stopBrowser(session);
    }
  }
}
