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
  /** What it answers to anything else, given the URL or not. A status in it is the HTTP status. */
  answer?: unknown;
  /** Holds back its answers to anything else. */
  delay?: Promise<void>;
  close(): void;
}

/** Stands in for steel-browser containers: one small HTTP server per session. */
export class FakeRunner implements BrowserRunner {
  readonly browsers = new Map<string, FakeBrowser>();
  readonly stopped: string[] = [];
  readonly connected: string[] = [];
  connectError?: Error;
  readonly revoked = new Set<string>();
  /** What the next browsers report. */
  chromeVersion = "156.0";
  startDelay: Promise<void> = Promise.resolve();
  exitOnStart?: string;
  stopError?: Error;
  unmarkError?: Error;

  async start(spec: BrowserSpec): Promise<BrowserEndpoints> {
    await this.startDelay;
    const browser = await fakeBrowser(spec, this.chromeVersion);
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
    return [...this.browsers.values()].map(({ spec, endpoints, exit }) => ({
      sessionId: spec.sessionId,
      metadata: spec.metadata,
      revoked: this.revoked.has(spec.sessionId),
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
    close() {
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      server.close();
    },
  };
  return browser;
}
