import type { Server } from "node:http";

/** Counts the requests that change something and have no answer yet. */
export class OpenRequests {
  private count = 0;
  private done?: () => void;

  constructor(servers: Server[]) {
    for (const server of servers) {
      server.on("request", (request, response) => {
        if (request.method === "GET") return;
        this.count += 1;
        response.once("close", () => {
          this.count -= 1;
          if (this.count === 0) this.done?.();
        });
      });
    }
  }

  /** Waits until all of them are answered, but not longer than `maxMs`. */
  async answered(maxMs: number): Promise<void> {
    if (this.count === 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, maxMs);
      this.done = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
