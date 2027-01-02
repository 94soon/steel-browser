import { DatabaseSync } from "node:sqlite";

/** Which refresh tokens were exchanged for new ones. Only their IDs, which open nothing. */
export interface UsedTokens {
  usedAt(id: string): number | undefined;
  add(id: string, usedAt: number, expiresAt: number): void;
  /** Forgets those that would be refused for their age anyway. */
  forgetExpired(now: number): void;
}

/**
 * Keeps them in the manager's database. Otherwise a copied token would work again after the
 * server is replaced. ":memory:" keeps them only as long as the process.
 */
export class SqliteUsedTokens implements UsedTokens {
  private readonly db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS used_refresh_tokens (
        id TEXT PRIMARY KEY, used_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      ) STRICT;
    `);
  }

  usedAt(id: string): number | undefined {
    const row = this.db.prepare("SELECT used_at FROM used_refresh_tokens WHERE id = ?").get(id);
    return row?.used_at as number | undefined;
  }

  add(id: string, usedAt: number, expiresAt: number): void {
    this.db
      .prepare("INSERT INTO used_refresh_tokens (id, used_at, expires_at) VALUES (?, ?, ?)")
      .run(id, usedAt, expiresAt);
  }

  forgetExpired(now: number): void {
    this.db.prepare("DELETE FROM used_refresh_tokens WHERE expires_at <= ?").run(now);
  }

  close(): void {
    this.db.close();
  }
}
