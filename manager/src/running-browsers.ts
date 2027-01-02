import type { FastifyBaseLogger } from "fastify";
import type { Actor } from "./auth.js";
import type { BrowserInstance, BrowserRunner } from "./runners/runner.js";
import { newConnection, withApiToken, type Connection, type SessionLife } from "./session-life.js";
import type { SessionRecord } from "./session-store.js";
import { chromeProcess, controlState, currentWorkerSession, type ControlState } from "./worker.js";

/** Goes on with browsers that an earlier manager process started. */
export class RunningBrowsers {
  constructor(
    private readonly life: SessionLife,
    private readonly runner: BrowserRunner,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** Goes on with a session from the store. Throws when its browser doesn't answer yet. */
  async resume(
    session: SessionRecord,
    connection: Connection,
    instance: BrowserInstance,
  ): Promise<void> {
    const { ownerId, linkToken } = instance.metadata;
    if (ownerId !== session.ownerId || linkToken !== session.linkToken) {
      return this.life.fail(session, "browser_exited", "The browser belongs to another session");
    }
    const { endpoints, details, control, chrome, isLive } = await this.reconnect(instance);
    if (session.endedAt) return;
    // Unknown when it was paused as this manager found it.
    session.chromeId ??= chrome.id;
    if (!isLive || chrome.id !== session.chromeId) {
      return this.life.fail(session, "browser_exited", "Chrome was closed or crashed");
    }
    if (instance.revoked && !session.controlRevokedAt) {
      session.controlRevokedAt = Date.now();
    }
    this.followHolder(session, control);
    session.chromeVersion = chrome.version;
    this.life.store.save(session);
    connection.control = control;
    connection.endpoints = endpoints;
    connection.details = details;
    connection.failedChecks = 0;
    this.life.scheduleTimeout(session, connection);
    this.life.scheduleSwitch(session);
    this.log.info({ sessionId: session.id }, "Went on with a running session");
  }

  /** Makes a session for a browser that the store doesn't know, from what its runner knows. */
  async adopt(instance: BrowserInstance): Promise<boolean> {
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
        this.life.scheduleTimeout(session, connection);
      }
      this.life.connections.set(sessionId, connection);
      this.life.store.save(session);
      this.log.info({ sessionId }, "Picked up a running session");
      return true;
    } catch (error) {
      this.log.warn({ err: error, sessionId }, "Could not pick up a running browser");
      return false;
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

  /** The browser decides, because the manager may have stopped while it was changing. */
  private followHolder(session: SessionRecord, control: ControlState | undefined): void {
    if (!control || session.controlRevokedAt) return;
    session.personSince =
      control.holder === "person" ? session.personSince ?? Date.now() : undefined;
  }
}
