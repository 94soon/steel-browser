import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { pino } from "pino";
import puppeteer from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { apiKeyAuthenticator } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { buildMcpApp } from "../src/mcp/app.js";
import { OAuthServer } from "../src/mcp/oauth.js";
import { BrowserTools } from "../src/mcp/tools.js";
import { DockerRunner } from "../src/runners/docker.js";
import { SessionManager } from "../src/sessions.js";

const KEY = "docker-test-key-0123";
const instanceName = `test-${randomUUID().slice(0, 8)}`;
const image = process.env.BROWSER_IMAGE ?? "steel-session-browser:local";
const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
const leftovers = () =>
  docker("ps", "-aq", "--filter", `label=dev.steel-browser.manager=${instanceName}`) +
  docker("network", "ls", "-q", "--filter", `label=dev.steel-browser.manager=${instanceName}`) +
  docker("volume", "ls", "-q", "--filter", `label=dev.steel-browser.manager=${instanceName}`);

/** Without a table of its objects. Readers build it themselves. */
const onePagePdf = (text: string) => {
  const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const font = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  return Buffer.from(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R
  /Resources << /Font << /F1 ${font} >> >> >> endobj
4 0 obj << /Length ${content.length} >>
stream
${content}
endstream endobj
trailer << /Root 1 0 R >>
%%EOF`);
};

/** Needs Docker and the browser image. Run it with: npm run test:docker */
describe.runIf(process.env.DOCKER_TESTS)("with real browsers in Docker", () => {
  let runner: DockerRunner;
  let sessions: SessionManager;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let base: string;

  const call = async (method: string, path: string, body: unknown = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { "steel-api-key": KEY, "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body),
    });
    return (await response.json()) as any;
  };
  const connect = (session: any) =>
    puppeteer.connect({
      browserWSEndpoint: base.replace("http", "ws") + new URL(session.websocketUrl).pathname,
    });
  const container = (session: any) => `steel-session-${instanceName}-${session.id}`;

  beforeAll(async () => {
    const config = loadConfig({ API_KEY: KEY });
    runner = new DockerRunner({
      socketPath: config.DOCKER_SOCKET,
      image,
      memoryMb: 1024,
      instanceName,
      sandboxProfile: readFileSync(new URL("../seccomp/browser.json", import.meta.url), "utf8"),
      firewallImage: config.FIREWALL_IMAGE,
    });
    sessions = new SessionManager(runner, config, pino({ level: "silent" }));
    app = await buildApp({ sessions, authenticate: apiKeyAuthenticator(KEY) });
    await app.listen({ host: "0.0.0.0", port: 0 });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    await sessions.start();
  });
  afterAll(async () => {
    await sessions.close();
    await app.close();
    expect(leftovers()).toBe("");
  });

  it("keeps two browsers apart and cleans up after both", { timeout: 90_000 }, async () => {
    const [first, second] = await Promise.all([
      call("POST", "/v1/sessions"),
      call("POST", "/v1/sessions"),
    ]);
    expect([first.status, second.status]).toEqual(["live", "live"]);

    const browsers = await Promise.all([connect(first), connect(second)]);
    const pages = await Promise.all(browsers.map(async (browser) => (await browser.pages())[0]!));
    // The only site that a test without internet access has is the container itself.
    const site = "http://localhost:3000/ui-test";
    await Promise.all(pages.map((page) => page.goto(site)));
    await pages[0]!.evaluate(() => void (document.cookie = "user=first"));
    expect(await pages[0]!.evaluate(() => document.cookie)).toBe("user=first");
    expect(await pages[1]!.evaluate(() => document.cookie)).toBe("");

    // A page can't use the API of its own container, which would give it every site's cookies.
    const fromPage = await pages[0]!.evaluate(async (id) => {
      const status = async (url: string) =>
        (await fetch(url).catch(() => null))?.status ?? "failed";
      const socket = await new Promise((resolve) => {
        const ws = new WebSocket("ws://localhost:3000/");
        ws.onopen = () => resolve("open");
        ws.onerror = () => resolve("failed");
      });
      const api = "http://localhost:3000/v1/sessions";
      return [await status(api), await status(`${api}/${id}/context`), socket];
    }, first.id);
    expect(fromPage).toEqual([401, 401, "failed"]);
    const context = await call("GET", `/v1/sessions/${first.id}/context`);
    expect(JSON.stringify(context.cookies)).toContain("first");

    // Pages run in Chrome's sandbox: other namespaces than Chrome itself, and no way to skip it.
    const inspect = `
      for pid in $(pgrep chromium); do
        echo "$(readlink /proc/$pid/ns/user) $(tr '\\0' ' ' < /proc/$pid/cmdline)"
      done`;
    const processes = docker("exec", container(first), "sh", "-c", inspect).split("\n");
    expect(processes.join()).not.toContain("--no-sandbox");
    const namespaceOf = (match: (line: string) => boolean) => processes.find(match)?.split(" ")[0];
    const renderer = namespaceOf((line) => line.includes("--type=renderer"));
    expect(renderer).toMatch(/^user:/);
    expect(renderer).not.toBe(namespaceOf((line) => !line.includes("--type=")));

    const address = docker(
      "inspect",
      "-f",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      container(first),
    );
    const reach = (from: any, host: string) => {
      try {
        const url = `http://${host}:3000/v1/health`;
        return docker("exec", container(from), "curl", "-s", "-m", "3", url);
      } catch {
        return "unreachable";
      }
    };
    expect(reach(first, "localhost")).toContain("ok");
    expect(reach(second, address)).toBe("unreachable");
    // The gateway stands for the host and, behind it, the local network.
    const gateway = docker(
      "inspect",
      "-f",
      "{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}",
      container(first),
    );
    const port = new URL(base).port;
    const curl = ["-s", "-m", "3", `http://${gateway}:${port}/health`];
    // Not blocking, because the answer comes from the server in this process.
    const run = (...args: string[]) => promisify(execFile)("docker", args);
    await expect(run("exec", container(first), "curl", ...curl)).rejects.toThrow();
    // It works from a container without the firewall, so the port is really open.
    const open = await run(
      ...["run", "--rm", "--network", container(first), "--entrypoint", "curl", image, ...curl],
    );
    expect(open.stdout).toContain("ok");

    docker("exec", container(first), "pkill", "-9", "-f", "chromium");
    await expect
      .poll(async () => (await call("GET", `/v1/sessions/${first.id}`)).endReason, {
        timeout: 15_000,
        interval: 500,
      })
      .toBe("browser_exited");
    expect(await pages[1]!.title()).toBeDefined();

    await call("POST", `/v1/sessions/${second.id}/release`);
    await expect.poll(leftovers, { timeout: 15_000 }).toBe("");
    for (const browser of browsers) await browser.disconnect();
  });

  it("gives each conversation a browser that only it can use", { timeout: 90_000 }, async () => {
    const log = pino({ level: "silent" });
    const tools = await BrowserTools.create({
      sessions,
      log,
      dashboardUrl: base,
      allowScripts: false,
    });
    const server = await buildMcpApp({
      tools,
      oauth: new OAuthServer(KEY),
      authenticate: apiKeyAuthenticator(KEY),
    });
    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    const tool = async (name: string, args: object) => {
      const response = await fetch(`${address}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${KEY}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      return ((await response.json()) as any).result;
    };

    const opened = (await tool("open_browser", { url: "about:blank" })).content[0].text;
    const key = /browser_key: (\S+)/.exec(opened)![1]!;
    const frame = async () => (await tool("live_frame", { browser_key: key })).structuredContent;
    expect(await frame()).toMatchObject({ status: "live", url: "about:blank" });
    expect((await frame()).image).toMatch(/^\/9j\//);

    // The live view follows the AI to another tab.
    const url = "http://localhost:3000/v1/health";
    const acted = await tool("act", { browser_key: key, steps: [{ do: "new_tab", url }] });
    expect(acted.isError, acted.content[0].text).toBeFalsy();
    await expect.poll(async () => (await frame()).url, { timeout: 10_000 }).toBe(url);

    // That address refuses pages, and the AI can read why it looks broken.
    const errors = (await tool("read_errors", { browser_key: key })).content[0].text;
    expect(errors).toContain(`request: HTTP 401 | GET ${url}`);

    // Chrome in the image downloads a PDF, and the AI can read it. The container is the only site
    // that a test without internet access has, so it serves the file itself.
    const site = `require("http").createServer((request, response) => {
      response.setHeader("content-type", "application/pdf");
      response.end(Buffer.from("${onePagePdf("Total 1,234").toString("base64")}", "base64"));
    }).listen(8099)`;
    docker(
      "exec",
      "-d",
      container(sessions.findByKey({ ownerId: "local" }, key)),
      "node",
      "-e",
      site,
    );
    const bill = { browser_key: key, url: "http://localhost:8099/bill", tab: "t2" };
    await expect
      .poll(async () => (await tool("navigate", bill)).content[0].text, { timeout: 15_000 })
      .toContain('read_page as "pdf"');
    const text = (await tool("read_page", { browser_key: key, as: "pdf" })).content[0].text;
    expect(text).toContain("[Page 1]\nTotal 1,234");

    // Another conversation has a browser of its own, and knows the ID of this one.
    const owner = { ownerId: "local" };
    const other = (await tool("open_browser", { url: "about:blank" })).content[0].text;
    const otherKey = /browser_key: (\S+)/.exec(other)![1]!;
    const session = sessions.findByKey(owner, key)!;
    for (const name of ["read_page", "screenshot", "close_browser"]) {
      expect((await tool(name, { browser_key: session.id })).isError, name).toBe(true);
    }
    const watched = await tool("live_frame", { browser_key: session.id });
    expect(watched.structuredContent).toEqual({ status: "ended" });
    const read = await tool("read_page", { browser_key: otherKey, as: "tabs" });
    expect(read.content[0].text).toContain("about:blank");
    expect(read.content[0].text).not.toContain(url);
    expect((await frame()).status).toBe("live");

    // A revoked key stays revoked for a manager that starts after a crash.
    await call("POST", `/v1/sessions/${session.id}/revoke`);
    expect(await frame()).toEqual({ status: "ended", reason: "revoked" });
    const restarted = new SessionManager(runner, loadConfig({ API_KEY: KEY }), log);
    await restarted.sweep();
    expect(() => restarted.byKey(owner, key)).toThrow(/turned off/);
    expect(restarted.byKey(owner, otherKey).status).toBe("live");

    // So does one that was turned on again.
    await call("POST", `/v1/sessions/${session.id}/restore`);
    expect((await frame()).status).toBe("live");
    const again = new SessionManager(runner, loadConfig({ API_KEY: KEY }), log);
    await again.sweep();
    expect(again.byKey(owner, key).status).toBe("live");

    await tool("close_browser", { browser_key: otherKey });
    await call("POST", `/v1/sessions/${session.id}/release`);
    tools.close();
    await server.close();
  });
});
