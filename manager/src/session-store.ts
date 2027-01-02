import type { Actor } from "./auth.js";

export type EndReason =
  | "released"
  | "timeout"
  | "idle"
  | "manager_shutdown"
  | "start_failed"
  | "browser_exited"
  | "unresponsive";

/** What is known about a session. Only plain values, so that any store can hold it. */
export interface SessionRecord {
  /** Shown to people. Knowing it gives no access. */
  id: string;
  ownerId: string;
  /** Lets the live view and CDP links of this one session work without the API key. */
  linkToken: string;
  /**
   * A hash of the key that the conversation which opened the browser got. An AI needs that key
   * for every call. Missing when a person opened the browser, and then no AI can use it.
   */
  controlKeyHash?: string;
  /** When a person took that key's access away. */
  controlRevokedAt?: number;
  /** "idle" while the browser starts, as in the steel-browser API. */
  status: "idle" | "live" | "released" | "failed";
  createdAt: number;
  expiresAt: number;
  openedBy: Actor;
  lastUsedAt: number;
  lastUsedBy: Actor;
  endedAt?: number;
  /** Missing when it ended by itself. */
  endedBy?: Actor;
  endReason?: EndReason;
  error?: string;
  /** True once the browser is gone. Until then the session counts toward the limit. */
  stopped: boolean;
}

/**
 * Where sessions are kept. Connections, timers and the like stay in the SessionManager.
 *
 * The methods are synchronous, which fits memory and a local database such as SQLite. Several
 * managers that share one store would need more than another implementation of this.
 */
export interface SessionStore {
  get(id: string): SessionRecord | undefined;
  list(): SessionRecord[];
  /** Adds a record, or stores the changes made to one. */
  save(record: SessionRecord): void;
  delete(id: string): void;
}

export class MemorySessionStore implements SessionStore {
  private readonly records = new Map<string, SessionRecord>();

  get(id: string): SessionRecord | undefined {
    return this.records.get(id);
  }

  list(): SessionRecord[] {
    return [...this.records.values()];
  }

  save(record: SessionRecord): void {
    this.records.set(record.id, record);
  }

  delete(id: string): void {
    this.records.delete(id);
  }
}
