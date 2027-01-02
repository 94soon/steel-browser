import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import type { Endpoint } from "../runners/runner.js";

const FRAME = { format: "jpeg", quality: 55, maxWidth: 960, maxHeight: 960 };
/** At most four frames a second, which is more than a viewer asks for. */
const FRAME_INTERVAL_MS = 250;
const TAB_CHECK_MS = 1000;
const IDLE_CLOSE_MS = 15_000;
const POLL_MS = 100;

interface Target {
  id: string;
  type: string;
  url: string;
  title: string;
}

export interface Frame {
  /** Changes with every frame. A viewer sends it back to wait for a newer one. */
  version: string;
  /** Base64 JPEG. */
  image: string;
  /** Names the tab for as long as it is open. */
  target: string;
  url: string;
  title: string;
}

interface Wanted {
  after?: string;
  waitMs: number;
  /** The tab to show, if there is one with this address. */
  tabUrl?: string;
  /** Shows a tab that was opened since the last look. */
  followNew?: boolean;
  /** Ends the wait for a picture when something else has to be told. */
  isNews?: () => boolean;
}

function listTargets(cdp: Endpoint): Promise<Target[]> {
  return new Promise((resolve, reject) => {
    // DevTools refuses host names other than localhost, and fetch can't set the Host header.
    const request = http.get(
      { ...cdp, path: "/json/list", headers: { host: "localhost" }, timeout: 5000 },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (text += chunk));
        response.on("error", reject);
        response.on("end", () => {
          try {
            resolve(JSON.parse(text));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("Chrome DevTools did not answer")));
    request.on("error", reject);
  });
}

/**
 * The newest picture of one browser, small enough to send through a tool call. It uses Chrome's
 * own screencast, so watching doesn't wait for the AI's commands or get in their way.
 */
class Screencast {
  private socket?: WebSocket;
  private target?: Target;
  private frame?: { version: string; image: string };
  private known?: Set<string>;
  private count = 0;
  private checkedAt = 0;
  private checking?: Promise<void>;
  private idleTimer?: NodeJS.Timeout;
  private readonly run = Math.random().toString(36).slice(2, 8);

  constructor(
    private readonly cdp: Endpoint,
    private readonly onIdle: () => void,
    private readonly stopped: () => boolean,
  ) {}

  /** Resolves with a frame other than `after`, or with undefined when the time is up. */
  async next({ after, waitMs, tabUrl, followNew, isNews }: Wanted): Promise<Frame | undefined> {
    clearTimeout(this.idleTimer);
    const deadline = Date.now() + waitMs;
    try {
      for (;;) {
        await this.followTab(tabUrl, followNew);
        if (this.frame && this.target && this.frame.version !== after) {
          const { id, url, title } = this.target;
          return { ...this.frame, target: id, url, title };
        }
        if (Date.now() >= deadline || this.stopped() || isNews?.()) return undefined;
        await sleep(POLL_MS);
      }
    } finally {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
    }
  }

  close(): void {
    clearTimeout(this.idleTimer);
    this.socket?.terminate();
    this.onIdle();
  }

  /** Shows the tab the AI used last, and otherwise the one Chrome lists first. */
  private followTab(tabUrl?: string, followNew?: boolean): Promise<void> {
    if (Date.now() - this.checkedAt < TAB_CHECK_MS) return this.checking ?? Promise.resolve();
    this.checkedAt = Date.now();
    this.checking = (async () => {
      const pages = (await listTargets(this.cdp)).filter(({ type }) => type === "page");
      const opened = this.known && pages.find(({ id }) => !this.known!.has(id));
      this.known = new Set(pages.map(({ id }) => id));
      const wanted =
        (followNew ? opened : undefined) ??
        pages.find(({ url }) => url === tabUrl) ??
        pages.find(({ id }) => id === this.target?.id) ??
        pages[0];
      const connected = this.socket && this.socket.readyState <= WebSocket.OPEN;
      if (wanted && (wanted.id !== this.target?.id || !connected)) this.watch(wanted);
      this.target = wanted;
    })().finally(() => (this.checking = undefined));
    return this.checking;
  }

  private watch(target: Target): void {
    this.socket?.terminate();
    this.frame = undefined;
    const socket = new WebSocket(
      `ws://${this.cdp.host}:${this.cdp.port}/devtools/page/${target.id}`,
      { headers: { host: "localhost" }, perMessageDeflate: false },
    );
    this.socket = socket;
    let id = 0;
    const send = (method: string, params: object = {}) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ id: ++id, method, params }));
      }
    };
    socket.on("open", () => {
      send("Page.bringToFront");
      send("Page.startScreencast", FRAME);
    });
    socket.on("message", (data) => {
      const { method, params } = JSON.parse(data.toString());
      if (socket !== this.socket) return;
      // Chrome draws only the tab in front. When another one opens over it, bring it back.
      if (method === "Page.screencastVisibilityChanged" && !params.visible) {
        send("Page.bringToFront");
      }
      if (method !== "Page.screencastFrame") return;
      this.frame = { version: `${this.run}-${++this.count}`, image: params.data };
      setTimeout(
        () => send("Page.screencastFrameAck", { sessionId: params.sessionId }),
        FRAME_INTERVAL_MS,
      );
    });
    // The next check of the tabs connects again.
    socket.on("error", () => socket.terminate());
  }
}

export class LiveFrames {
  private readonly screencasts = new Map<string, Screencast>();
  private closed = false;

  next(sessionId: string, cdp: Endpoint, wanted: Wanted): Promise<Frame | undefined> {
    let screencast = this.screencasts.get(sessionId);
    if (!screencast) {
      screencast = new Screencast(
        cdp,
        () => this.screencasts.delete(sessionId),
        () => this.closed,
      );
      this.screencasts.set(sessionId, screencast);
    }
    return screencast.next(wanted);
  }

  /** Lets go of one browser. */
  stop(sessionId: string): void {
    this.screencasts.get(sessionId)?.close();
  }

  close(): void {
    this.closed = true;
    for (const screencast of [...this.screencasts.values()]) screencast.close();
  }
}
