import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type {
  BrowserEndpoints,
  BrowserInstance,
  BrowserOutput,
  BrowserRunner,
  BrowserSpec,
} from "../src/runners/runner.js";

export interface FakeBrowser {
  spec: BrowserSpec;
  endpoints: BrowserEndpoints;
  requests: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[];
  createBody?: any;
  chrome: number;
  exit?: string;
  /** Who uses it, and "unknown" in a browser from before people could take control. */
  holder: "anyone" | "ai" | "person" | "unknown";
  downloading: boolean;
  /** Steps that run in it, also some that another manager sent. */
  working?: boolean;
  needs?: string;
  /** What the page asks, as long as nobody answered. */
  dialog?: object;
  warnings: object[];
  /** Everything that is asked of it now waits forever, so a test that does it fails. */
  paused: boolean;
  /** What a person did in it. */
  input: any[];
  /** What the next question about the focus gets. */
  focus?: object;
  /** Its tabs, for the live view. */
  pages: { id: string; type: "page"; url: string; title: string }[];
  /** What it answers to anything else, given the URL or not. A status in it is the HTTP status. */
  answer?: unknown;
  /** Holds back its answers to anything else. */
  delay?: Promise<void>;
  close(): void;
}

/** What every live view of these browsers shows. */
export const PICTURE = Buffer.from("a picture of the page");

/** Stands in for steel-browser containers: one small HTTP server per session. */
export class FakeRunner implements BrowserRunner {
  readonly browsers = new Map<string, FakeBrowser>();
  readonly stopped: string[] = [];
  readonly connected: string[] = [];
  connectError?: Error;
  readonly revoked = new Set<string>();
  /** What the next browsers report. */
  chromeVersion = "156.0";
  /** The next browsers can't be taken over, as those from before that was possible. */
  isOld = false;
  startDelay: Promise<void> = Promise.resolve();
  exitOnStart?: string;
  stopError?: Error;
  unmarkError?: Error;
  pauseError?: Error;
  readonly pauses: string[] = [];

  async start(spec: BrowserSpec): Promise<BrowserEndpoints> {
    await this.startDelay;
    const browser = await fakeBrowser(spec, this.chromeVersion);
    if (this.isOld) browser.holder = "unknown";
    this.browsers.set(spec.sessionId, browser);
    if (this.exitOnStart) this.crash(spec.sessionId, this.exitOnStart);
    return browser.endpoints;
  }

  async connect(sessionId: string): Promise<void> {
    this.connected.push(sessionId);
    if (this.connectError) throw this.connectError;
  }

  async markRevoked(sessionId: string): Promise<void> {
    this.revoked.add(sessionId);
  }

  async unmarkRevoked(sessionId: string): Promise<void> {
    if (this.unmarkError) throw this.unmarkError;
    this.revoked.delete(sessionId);
  }

  async pause(sessionId: string): Promise<void> {
    if (this.pauseError) throw this.pauseError;
    this.browsers.get(sessionId)!.paused = true;
    this.pauses.push(sessionId);
  }

  async unpause(sessionId: string): Promise<void> {
    this.browsers.get(sessionId)!.paused = false;
  }

  output: BrowserOutput = { stdout: "", stderr: "" };

  async lastOutput(): Promise<BrowserOutput> {
    return this.output;
  }

  async stop(sessionId: string): Promise<void> {
    if (this.stopError) throw this.stopError;
    this.stopped.push(sessionId);
    this.browsers.get(sessionId)?.close();
    this.browsers.delete(sessionId);
  }

  async list(): Promise<BrowserInstance[]> {
    return [...this.browsers.values()].map(({ spec, endpoints, exit, paused }) => ({
      sessionId: spec.sessionId,
      metadata: spec.metadata,
      revoked: this.revoked.has(spec.sessionId),
      paused,
      ...(exit ? { exit } : { endpoints }),
    }));
  }

  crash(sessionId: string, exit: string): void {
    const browser = this.browsers.get(sessionId)!;
    browser.close();
    browser.exit = exit;
  }
}

async function fakeBrowser(spec: BrowserSpec, chromeVersion: string): Promise<FakeBrowser> {
  const sockets = new WebSocketServer({ noServer: true });
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (browser.paused) return;
    const url = request.url!;
    const reply = (value: unknown) => {
      response.setHeader("content-type", "application/json");
      response.setHeader("access-control-allow-origin", "*");
      response.end(JSON.stringify(value));
    };
    if (url === "/json/version") {
      return reply({
        Browser: `Chrome/${chromeVersion}`,
        webSocketDebuggerUrl: `ws://localhost/devtools/browser/${browser.chrome}`,
      });
    }
    if (url === "/json/list") return reply(browser.pages);
    if (request.headers["x-steel-api-token"] !== spec.env.API_TOKEN) {
      response.statusCode = 401;
      return reply({ message: "no token" });
    }
    if (url === "/v1/health") return reply({ status: "ok" });
    if (url === "/v1/sessions" && request.method === "POST") {
      browser.createBody = JSON.parse(body);
      if (browser.createBody.dimensions === "bad") {
        response.statusCode = 400;
        return reply({ message: "dimensions are wrong" });
      }
    }
    if (url === "/v1/sessions") {
      const session = {
        id: spec.sessionId,
        status: "live",
        timeout: 0,
        websocketUrl: `ws://${spec.env.DOMAIN}/`,
        debugUrl: `http://${spec.env.DOMAIN}/v1/sessions/debug`,
      };
      return reply(request.method === "POST" ? session : { sessions: [session] });
    }
    if (url.startsWith("/v1/control") && browser.holder !== "unknown") {
      const sent = body && JSON.parse(body);
      if (url === "/v1/control") {
        browser.holder = sent.holder ?? browser.holder;
        return reply({
          holder: browser.holder,
          working: browser.working ?? false,
          downloading: browser.downloading,
          needs: browser.needs,
          dialog: browser.dialog,
          warnings: browser.warnings,
        });
      }
      if (url.startsWith("/v1/control/focus")) return reply(browser.focus);
      browser.input.push(sent);
      if (sent.events[0].type === "dialog") browser.dialog = undefined;
      return reply({ done: true, dialog: browser.dialog });
    }
    if (url.startsWith("/v1/control")) {
      response.statusCode = 404;
      return reply({ message: "not found" });
    }
    browser.requests.push({ method: request.method!, url, headers: request.headers, body });
    const { answer } = browser;
    await browser.delay;
    if (answer) {
      const value = typeof answer === "function" ? answer(url) : answer;
      if (typeof value.status === "number") response.statusCode = value.status;
      return reply(value);
    }
    reply({ from: spec.sessionId, url });
  });
  server.on("upgrade", (request, socket, head) => {
    sockets.handleUpgrade(request, socket, head, (ws) => {
      if (request.url!.startsWith("/devtools/page/page-")) {
        ws.on("message", (data) => {
          if (JSON.parse(data.toString()).method !== "Page.startScreencast") return;
          const params = { data: PICTURE.toString("base64"), sessionId: 1 };
          ws.send(JSON.stringify({ method: "Page.screencastFrame", params }));
        });
        return;
      }
      ws.send(`${spec.sessionId} ${request.url}`);
      ws.on("message", (data) => ws.send(`echo ${data}`));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = { host: "127.0.0.1", port: (server.address() as AddressInfo).port };
  const browser: FakeBrowser = {
    spec,
    endpoints: { api: endpoint, cdp: endpoint },
    requests: [],
    chrome: 1,
    holder: "anyone",
    downloading: false,
    warnings: [],
    paused: false,
    input: [],
    focus: {},
    pages: [{ id: "page-1", type: "page", url: "https://shop.example/", title: "Shop" }],
    close() {
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      server.close();
    },
  };
  return browser;
}
