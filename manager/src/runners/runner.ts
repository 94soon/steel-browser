export interface Endpoint {
  host: string;
  port: number;
  /** Sent with every request to this endpoint. Pages in the browser don't know them. */
  headers?: Record<string, string>;
}

export interface BrowserEndpoints {
  /** The steel-browser API. */
  api: Endpoint;
  /** Chrome's remote debugging port. */
  cdp: Endpoint;
}

export interface BrowserSpec {
  sessionId: string;
  env: Record<string, string>;
  /** Stored with the browser, so a restarted manager can pick the session up again. */
  metadata: Record<string, string>;
  /** It stops by itself after this time, in case no manager is left to stop it. */
  maxLifetimeMs: number;
}

export interface BrowserInstance {
  sessionId: string;
  metadata: Record<string, string>;
  /** Whether it has the mark that `markRevoked` sets. */
  revoked: boolean;
  /** Everything in it stands still. Its API can't answer. */
  paused?: boolean;
  /** Missing once the browser's environment has stopped. */
  endpoints?: BrowserEndpoints;
  /** Why it stopped, when it has. */
  exit?: string;
}

/** The end of what a browser's environment wrote. It can hold secrets. */
export interface BrowserOutput {
  stdout: string;
  stderr: string;
}

/** Such as 156.0.8078.159. */
export interface ChromeVersions {
  /** What a new browser gets. */
  installed: string;
  /** Missing until it is known. */
  newest?: string;
}

/**
 * Runs one steel-browser per session, each isolated from the others.
 * Docker is the first implementation. Kubernetes, for example, would be another.
 */
export interface BrowserRunner {
  /** Resolves once the browser's environment has started. The API may not answer yet. */
  start(spec: BrowserSpec): Promise<BrowserEndpoints>;
  /** Makes a running browser reachable for this manager, after another one started it. */
  connect(sessionId: string): Promise<void>;
  /** Notes that the AI's access was taken away, so that a restarted manager still knows it. */
  markRevoked(sessionId: string): Promise<void>;
  /** Takes that note back. Does nothing when there is none. */
  unmarkRevoked(sessionId: string): Promise<void>;
  /** Stops everything in it from running, and keeps it in memory. */
  pause(sessionId: string): Promise<void>;
  /** Lets it run again. Does nothing when it isn't paused. */
  unpause(sessionId: string): Promise<void>;
  /** Empty when nothing is left of it. Works until `stop`, also after the browser has died. */
  lastOutput(sessionId: string): Promise<BrowserOutput>;
  /** Removes everything that belongs to the session. Does nothing when it is already gone. */
  stop(sessionId: string): Promise<void>;
  /** Everything this manager has started that has not been removed, stopped ones included. */
  list(): Promise<BrowserInstance[]>;
}

export interface DiskSource {
  /** Bytes that each running browser has written, by session ID. */
  diskUse(): Promise<Map<string, number>>;
}

/** Knows which Chrome new browsers get, and whether there is a newer one. */
export interface ChromeSource {
  /** Changes when new browsers start from something else than before. */
  imageId(): Promise<string>;
  installedChrome(): Promise<string>;
  /** Looks on the internet, which takes a while. */
  newestChrome(): Promise<string>;
}
