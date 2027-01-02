import type { FastifyBaseLogger } from "fastify";
import type { ChromeSource, ChromeVersions } from "./runners/runner.js";

const TICK_MS = 60_000;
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
  private reading?: Promise<string>;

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

  /** What a browser that opens now gets. update-chrome.sh can change it at any time. */
  installed(): Promise<string> {
    this.reading ??= this.readInstalled().finally(() => (this.reading = undefined));
    return this.reading;
  }

  private async readInstalled(): Promise<string> {
    const imageId = await this.source.imageId();
    if (!this.versions || imageId !== this.imageId) {
      const installed = await this.source.installedChrome();
      this.versions = { ...this.versions, installed };
      this.imageId = imageId;
    }
    return this.versions.installed;
  }

  async tick(now = Date.now()): Promise<void> {
    try {
      const installed = await this.installed();
      if (now < this.nextLookAt) return;
      this.nextLookAt = now + RETRY_MS;
      const newest = await this.source.newestChrome();
      this.versions = { ...this.versions!, newest };
      this.nextLookAt = now + LOOK_EVERY_MS;
      if (installed !== newest) this.log.info(this.versions, "A new Chrome is out");
    } catch (error) {
      this.log.warn({ err: error }, "Could not look for a new Chrome");
    }
  }
}
