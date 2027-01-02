import type { CDPSession, Protocol } from "puppeteer-core";

const KEPT_DOWNLOADS = 50;

/** Chrome sends the path since version 136, and puppeteer's types don't have it yet. */
type DownloadProgress = Protocol.Browser.DownloadProgressEvent & { filePath?: string };

export interface Download {
  id: string;
  file: string;
  url: string;
  startedAt: number;
  /** The tab's target for a download of its top page, another frame's ID for the rest. */
  frameId: string;
  state?: "completed" | "canceled";
  bytes?: number;
  path?: string;
  /** Chrome wrote a later download with the same name over it. */
  replaced: boolean;
  /** A wait has returned it. */
  taken: boolean;
  /** What the user typed to open it. It never leaves this process, and no result may show it. */
  password?: string;
  /** Resolves once it is over, and whatever had to follow is done too. */
  done: Promise<void>;
}

/** The files that the session's tabs downloaded, oldest first. */
export class Downloads {
  private readonly items = new Map<string, Download>();
  private session: CDPSession | null = null;
  private readonly finish = new WeakMap<Download, () => void>();
  private started = 0;

  constructor(
    private readonly nextId: () => string,
    private readonly saved: (download: Download) => Promise<unknown> = async () => undefined,
  ) {}

  /** Follows the session that turned Chrome's download events on. */
  attach(session: CDPSession | null) {
    if (session === this.session) {
      return;
    }
    this.detach();
    this.session = session;
    session?.on("Browser.downloadWillBegin", this.onStarted);
    session?.on("Browser.downloadProgress", this.onProgress);
  }

  detach() {
    this.session?.off("Browser.downloadWillBegin", this.onStarted);
    this.session?.off("Browser.downloadProgress", this.onProgress);
    this.session = null;
  }

  /** Counts every download so far. Pass it to since. */
  mark(): number {
    return this.started;
  }

  since(mark: number): Download[] {
    const count = Math.min(this.started - mark, this.items.size);
    return count > 0 ? [...this.items.values()].slice(-count) : [];
  }

  get(id: string): Download | undefined {
    return [...this.items.values()].find((item) => item.id === id);
  }

  nextUntaken(): Download | undefined {
    return [...this.items.values()].find((item) => !item.taken);
  }

  latest(frameId?: string): Download | undefined {
    return [...this.items.values()].findLast((item) => !frameId || item.frameId === frameId);
  }

  /** True while a file is arriving. */
  running(): boolean {
    return [...this.items.values()].some(({ state }) => !state);
  }

  private readonly onStarted = (event: Protocol.Browser.DownloadWillBeginEvent) => {
    this.started++;
    const { promise, resolve } = Promise.withResolvers<void>();
    const download: Download = {
      id: this.nextId(),
      file: event.suggestedFilename,
      url: event.url,
      startedAt: Date.now(),
      frameId: event.frameId,
      replaced: false,
      taken: false,
      done: promise,
    };
    this.finish.set(download, resolve);
    this.items.set(event.guid, download);
    if (this.items.size > KEPT_DOWNLOADS) {
      this.items.delete(this.items.keys().next().value!);
    }
  };

  private readonly onProgress = (event: DownloadProgress) => {
    const download = this.items.get(event.guid);
    if (event.state === "inProgress" || !download || download.state) {
      return;
    }
    download.state = event.state;
    download.bytes = event.receivedBytes;
    const finish = this.finish.get(download)!;
    if (!event.filePath || event.state !== "completed") {
      finish();
      return;
    }
    for (const earlier of this.items.values()) {
      if (earlier.path === event.filePath) {
        earlier.replaced = true;
      }
    }
    download.path = event.filePath;
    void this.saved(download)
      .catch(() => undefined)
      .then(finish);
  };
}

/** How results name downloads. */
export function describeDownloads(downloads: Download[]) {
  return downloads.length > 0 ? { downloads: downloads.map(({ id, file }) => ({ id, file })) } : {};
}
