import {
  chmodSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

const MAX_BYTES = 10 * 1024 * 1024;
const FILES = 5;

/**
 * A log that outlives the manager's container, which Docker deletes with its own log on every
 * update. When the file is full it becomes name.1, and the oldest one is dropped. Writes are
 * synchronous, so that the last lines before a crash are there too.
 */
export class LogFile {
  private fd?: number;
  private size = 0;

  constructor(
    private readonly path: string,
    private readonly maxBytes = MAX_BYTES,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    chmodSync(dirname(path), 0o700);
  }

  /** Never throws: a full disk must not stop the server. The next line tries again. */
  write(line: string): void {
    try {
      const bytes = Buffer.byteLength(line);
      this.open();
      if (this.size > 0 && this.size + bytes > this.maxBytes) {
        this.rotate();
        this.open();
      }
      writeSync(this.fd!, line);
      this.size += bytes;
    } catch {
      this.close();
    }
  }

  private open(): void {
    if (this.fd !== undefined) return;
    this.fd = openSync(this.path, "a", 0o600);
    this.size = fstatSync(this.fd).size;
  }

  private close(): void {
    const { fd } = this;
    this.fd = undefined;
    try {
      if (fd !== undefined) closeSync(fd);
    } catch {
      // It is given up either way.
    }
  }

  private rotate(): void {
    this.close();
    for (let index = FILES - 1; index > 0; index--) {
      const from = index === 1 ? this.path : `${this.path}.${index - 1}`;
      try {
        renameSync(from, `${this.path}.${index}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}
