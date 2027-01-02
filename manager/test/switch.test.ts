import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { apiKeyAuthenticator } from "../src/auth.js";
import { ChromeWatch } from "../src/chrome-watch.js";
import { loadConfig } from "../src/config.js";
import { buildMcpApp } from "../src/mcp/app.js";
import { OAuthServer } from "../src/mcp/oauth.js";
import { BrowserTools } from "../src/mcp/tools.js";
import { MemorySessionStore } from "../src/session-store.js";
import { SessionManager } from "../src/sessions.js";
import { FakeRunner } from "./fake-runner.js";
import { browserKeyOf, textOf, toolRequest } from "./mcp-client.js";

const KEY = "alice-key-0123456789";
const MINUTE = 60_000;
const log = pino({ level: "silent" });
const authenticate = apiKeyAuthenticator(KEY);
const owner = { ownerId: "local" };

let runner: FakeRunner;
let store: MemorySessionStore;
let sessions: SessionManager;
let tools: BrowserTools;
let app: Awaited<ReturnType<typeof buildApp>>;
let mcp: Awaited<ReturnType<typeof buildMcpApp>>;
/** What new browsers get. */
let installed: string;

async function startManager() {
  sessions = new SessionManager(runner, loadConfig({ API_KEY: KEY }), log, store);
  const source = {
    imageId: async () => installed,
    installedChrome: async () => installed,
    newestChrome: async () => installed,
  };
  app = await buildApp({ sessions, authenticate, chrome: new ChromeWatch(source, log) });
  const options = { sessions, log, dashboardUrl: "http://localhost:3000", allowScripts: false };
  tools = await BrowserTools.create(options);
  mcp = await buildMcpApp({ tools, oauth: new OAuthServer(KEY), authenticate });
}

beforeEach(async () => {
  runner = new FakeRunner();
  store = new MemorySessionStore();
  installed = runner.chromeVersion = "156.0";
  await startManager();
});
afterEach(async () => {
  vi.useRealTimers();
  tools.close();
  await sessions.close();
});

async function tool(name: string, args: object) {
  return (await mcp.inject({ url: "/mcp", ...toolRequest(KEY, name, args) })).json().result;
}
async function api(method: "GET" | "POST", url: string, payload?: object) {
  const answer = await app.inject({ method, url, payload, headers: { "steel-api-key": KEY } });
  return { status: answer.statusCode, json: answer.json() };
}
const read = (key: string) => tool("read_page", { browser_key: key });
const state = (id: string) => sessions.describe(sessions.get(owner, id)) as any;
const close = (minutes: number) => api("POST", "/v1/chrome/switch", { minutes });

async function open() {
  const key = browserKeyOf(await tool("open_browser", {}));
  const { id, linkToken } = sessions.findByKey(owner, key)!;
  const browser = runner.browsers.get(id)!;
  browser.answer = { state: "completed", results: [], next: "op_1" };
  return { key, id, linkToken, browser };
}

/** As after update-chrome.sh. */
function updateChrome() {
  installed = runner.chromeVersion = "157.0";
}

describe("closing the browsers with another Chrome", () => {
  it("leaves those alone that have the one new browsers get", async () => {
    const old = await open();
    updateChrome();
    const fresh = await open();
    expect((await close(0)).json.count).toBe(1);
    await expect.poll(() => state(old.id).endReason).toBe("chrome_update");
    expect(state(fresh.id)).toMatchObject({ status: "live", chromeVersion: "157.0" });

    // Nothing of the old one works any more, and the AI learns why.
    const refused = await read(old.key);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/another version of Chrome.*open_browser/);
    const link = await app.inject({ url: `/s/${old.id}/${old.linkToken}/v1/sessions/debug` });
    expect(link.statusCode).toBe(410);
  });

  it("says so for some minutes first, and can be called off", async () => {
    const { key, id } = await open();
    updateChrome();
    await close(4);
    expect(state(id)).toMatchObject({ closesBecause: "chrome_update", canExtend: false });
    expect((await api("POST", `/v1/sessions/${id}/extend`)).status).toBe(409);
    const { content } = await read(key);
    expect(content.at(-1).text).toContain("closing this browser in 3 min");
    await api("POST", "/v1/chrome/switch/cancel");
    expect(state(id)).toMatchObject({ closesBecause: "idle", canExtend: true });
    expect((await read(key)).content).toHaveLength(1);
  });

  it("lets a running step finish, and runs nothing new", async () => {
    const { key, id, browser } = await open();
    let finish = () => {};
    browser.delay = new Promise((resolve) => (finish = resolve));
    const running = read(key);
    await expect.poll(() => browser.requests.length).toBe(1);
    updateChrome();
    await close(0);
    expect(textOf(await read(key))).toContain("Nothing was run");
    expect(browser.requests).toHaveLength(1);
    expect(state(id).status).toBe("live");
    finish();
    expect((await running).isError).toBeFalsy();
    await expect.poll(() => state(id).endReason).toBe("chrome_update");
  });

  it("cuts off a step that takes more than a minute", async () => {
    const { key, id, browser } = await open();
    browser.delay = new Promise(() => {});
    const running = read(key);
    await expect.poll(() => browser.requests.length).toBe(1);
    updateChrome();
    await close(0);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + MINUTE });
    await sessions.sweep();
    expect(state(id).endReason).toBe("chrome_update");
    expect((await running).isError).toBe(true);
  });

  it("goes on with it after the manager was replaced", async () => {
    const { id } = await open();
    updateChrome();
    await close(5);
    await sessions.handOver();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 6 * MINUTE });
    await startManager();
    await sessions.sweep();
    await expect.poll(() => state(id).endReason).toBe("chrome_update");
  });

  it("closes nothing when it can't tell which Chrome new browsers get", async () => {
    const { id } = await open();
    installed = "";
    expect((await close(0)).status).toBe(503);
    expect(state(id).status).toBe("live");
  });
});
