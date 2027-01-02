import type { FastifyBaseLogger } from "fastify";
import type { ChromeSource, ChromeVersions } from "./runners/runner.js";

const TICK_MS = 5 * 60_000;
const LOOK_EVERY_MS = 24 * 60 * 60_000;
/** After a failure, such as no internet, it doesn't wait a whole day. */
const RETRY_MS = 60 * 60_000;

/** Looks for a new Chrome once a day, so that the dashboard can say so. It changes nothing. */
export class ChromeWatch {
  versions?: ChromeVersions;
  private nextLookAt = 0;
  private imageId?: string;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly source: ChromeSource,
    private readonly log: FastifyBaseLogger,
  ) {}

  start(): void {
    const loop = async () => {
      await this.tick();
      if (!this.stopped) this.timer = setTimeout(loop, TICK_MS);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** Also looks again when update-chrome.sh has changed the image. */
  async tick(now = Date.now()): Promise<void> {
    try {
      const imageId = await this.source.imageId();
      if (imageId === this.imageId && now < this.nextLookAt) return;
      this.imageId = imageId;
      this.nextLookAt = now + RETRY_MS;
      const versions = await this.source.chrome();
      this.versions = versions;
      this.nextLookAt = now + LOOK_EVERY_MS;
      if (versions.installed !== versions.newest) this.log.info(versions, "A new Chrome is out");
    } catch (error) {
      this.log.warn({ err: error }, "Could not look for a new Chrome");
    }
  }
}
