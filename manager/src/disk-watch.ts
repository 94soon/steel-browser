import type { FastifyBaseLogger } from "fastify";
import type { DiskSource } from "./runners/runner.js";
import type { SessionManager } from "./sessions.js";

const CHECK_MS = 15_000;

/**
 * Closes a browser that has written too much. Any page can fill the computer's disk, which would
 * hurt the other browsers too, and Docker has no limit for it on a Mac.
 */
export class DiskWatch {
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly source: DiskSource,
    private readonly sessions: SessionManager,
    private readonly maxMb: number,
    private readonly log: FastifyBaseLogger,
  ) {}

  start(): void {
    const loop = async () => {
      await this.check();
      if (!this.stopped) this.timer = setTimeout(loop, CHECK_MS);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  async check(): Promise<void> {
    try {
      for (const [sessionId, bytes] of await this.source.diskUse()) {
        if (bytes <= this.maxMb * 1024 * 1024 || this.stopped) continue;
        void this.sessions.closeForDisk(sessionId, this.maxMb);
      }
    } catch (error) {
      this.log.warn({ err: error }, "Could not check how much disk the browsers use");
    }
  }
}
