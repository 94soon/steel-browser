import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Actor } from "./auth.js";

export type EndReason =
  | "released"
  | "timeout"
  | "idle"
  | "chrome_update"
  | "paused"
  | "made_room"
  | "manager_shutdown"
  | "start_failed"
  | "browser_exited"
  | "unresponsive"
  | "disk_limit";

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
  /** Since when a person uses the browser and the AI waits. The browser itself also knows it. */
  personSince?: number;
  /** "idle" while the browser starts, as in the steel-browser API. */
  status: "idle" | "live" | "released" | "failed";
  createdAt: number;
  /** When it ends even if it is used. */
  expiresAt: number;
  /** How far expiresAt can move. The browser's container was started with this limit. */
  maxExpiresAt?: number;
  /** A person asked for it to stay open until then, used or not. */
  keepUntil?: number;
  /** A person chose to close it then, because it has another Chrome than new browsers get. */
  switchAt?: number;
  /** Since when everything in the browser stands still. */
  pausedAt?: number;
  /** "idle" when nobody used it. One that a person paused goes on only when a person says so. */
  pausedBy?: "person" | "idle";
  openedBy: Actor;
  lastUsedAt: number;
  lastUsedBy: Actor;
  /** Which Chrome process it is. Another one means that the browser crashed. */
  chromeId?: string;
  chromeVersion?: string;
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

/**
 * Keeps the records on disk too, so that the next manager process can go on with them. Only one
 * process may use the file at a time, because the records are read once, at the start.
 *
 * Memory is what counts while the process runs. When the disk is full, open browsers must go on and
 * close in time, so a failed write is only reported, and tried again with the next one.
 */
export class SqliteSessionStore extends MemorySessionStore {
  private readonly db: DatabaseSync;
  /** IDs of the records that are newer than the ones on disk. */
  private readonly unwritten = new Set<string>();

  /** Other tables of the manager can go in this file too. */
  readonly path: string;

  constructor(
    dir: string,
    name: string,
    private readonly onError: (error: unknown) => void = () => {},
  ) {
    super();
    mkdirSync(dir, { recursive: true });
    // The records hold the tokens of the session links.
    chmodSync(dir, 0o700);
    this.path = join(dir, `${name}.db`);
    this.db = new DatabaseSync(this.path);
    // Browsers don't outlive a power cut, so their records needn't be safe from one either.
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT;
    `);
    for (const { record } of this.db.prepare("SELECT record FROM sessions").all()) {
      super.save(JSON.parse(record as string));
    }
  }

  override save(record: SessionRecord): void {
    super.save(record);
    this.write(record.id);
  }

  override delete(id: string): void {
    super.delete(id);
    this.write(id);
  }

  private write(changedId: string): void {
    this.unwritten.add(changedId);
    try {
      for (const id of this.unwritten) {
        const record = this.get(id);
        if (record) {
          this.db
            .prepare("INSERT OR REPLACE INTO sessions (id, record) VALUES (?, ?)")
            .run(id, JSON.stringify(record));
        } else this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
        this.unwritten.delete(id);
      }
    } catch (error) {
      this.onError(error);
    }
  }

  close(): void {
    this.db.close();
  }
}
