import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { apiKeyAuthenticator } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { buildMcpApp } from "../src/mcp/app.js";
import { OAuthServer } from "../src/mcp/oauth.js";
import { BrowserTools } from "../src/mcp/tools.js";
import { MemorySessionStore } from "../src/session-store.js";
import { SessionManager } from "../src/sessions.js";
import { FakeRunner, PICTURE } from "./fake-runner.js";
import { browserKeyOf, textOf } from "./mcp-client.js";
import { openView, serverKey } from "./view-client.js";

const KEY = "alice-key-0123456789";
const OWNER = { ownerId: "local" };
const MINUTE = 60_000;
const SITE = { origin: "https://shop.example", pageOrigin: "https://shop.example" };
const TYPING = [{ type: "text", text: "my-secret-code" }];

let runner: FakeRunner;
let store: MemorySessionStore;
let sessions: SessionManager;
let tools: BrowserTools;
let app: Awaited<ReturnType<typeof buildApp>>;
let mcp: Awaited<ReturnType<typeof buildMcpApp>>;
let logged: string;

async function start(env: Record<string, string> = {}) {
  const log = pino({}, { write: (line: string) => void (logged += line) });
  const config = loadConfig({ API_KEY: KEY, ...env });
  sessions = new SessionManager(runner, config, log, store);
  const authenticate = apiKeyAuthenticator(KEY);
  tools = await BrowserTools.create({
    sessions,
    log,
    dashboardUrl: "http://localhost:3000",
    allowScripts: true,
    allowTyping: config.CHAT_TYPING,
  });
  app = await buildApp({ sessions, authenticate });
  mcp = await buildMcpApp({ tools, oauth: new OAuthServer(KEY), authenticate });
}

async function stop() {
  tools.close();
  await Promise.all([app.close(), mcp.close()]);
}

beforeEach(async () => {
  logged = "";
  runner = new FakeRunner();
  store = new MemorySessionStore();
  await start();
});
afterEach(async () => {
  await sessions.close();
  await stop();
});

async function rpc(method: string, params: object) {
  const response = await mcp.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost:3001",
      authorization: `Bearer ${KEY}`,
      accept: "application/json, text/event-stream",
    },
    payload: { jsonrpc: "2.0", id: 1, method, params },
  });
  return response.json().result;
}
const tool = (name: string, args: object) => rpc("tools/call", { name, arguments: args });

async function api(method: "GET" | "POST", path: string) {
  const headers = { "steel-api-key": KEY };
  const response = await app.inject({ method, url: `/v1/sessions/${path}`, headers });
  return { status: response.statusCode, json: response.json() };
}

async function open() {
  const key = browserKeyOf(await tool("open_browser", {}));
  const session = sessions.byKey(OWNER, key);
  return { key, id: session.id, session, browser: runner.browsers.get(session.id)! };
}

const view = async (key: string, options = {}) =>
  openView(tool, key, { server: await serverKey(rpc), ...options });

const AI_CALLS: [string, object][] = [
  ["navigate", { url: "https://example.com" }],
  ["act", { steps: [{ do: "reload" }] }],
  ["read_page", {}],
  ["screenshot", {}],
  ["read_errors", {}],
  ["run_script", { script: "1" }],
  ["close_browser", {}],
];

describe("a browser that the person took over", () => {
  it("is closed to the AI until the person hands it back", async () => {
    const { key, id, browser } = await open();
    expect(browser.holder).toBe("ai");
    expect((await api("GET", id)).json.control).toBe("ai");

    expect((await api("POST", `${id}/take`)).json.control).toBe("person");
    expect(browser.holder).toBe("person");
    for (const [name, args] of AI_CALLS) {
      const result = await tool(name, { browser_key: key, ...args });
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toContain("user is using this browser");
    }
    expect(browser.requests).toEqual([]);
    expect(runner.browsers.has(id)).toBe(true);

    expect((await api("POST", `${id}/hand-back`)).json.control).toBe("ai");
    expect(browser.holder).toBe("ai");
    await tool("act", { browser_key: key, steps: [{ do: "reload" }] });
    expect(browser.requests).toHaveLength(1);
  });

  it("gives no result of a step that was running", async () => {
    const { key, id, browser } = await open();
    let finish = () => {};
    browser.delay = new Promise((resolve) => (finish = resolve));
    const running = tool("read_page", { browser_key: key });
    await expect.poll(() => browser.requests.length).toBe(1);
    await api("POST", `${id}/take`);
    finish();
    expect(textOf(await running)).toContain("user is using this browser");
  });

  it("stays open for 30 minutes at least, but not past its longest time", async () => {
    const { id, session } = await open();
    const now = Date.now();
    session.expiresAt = now + 2 * MINUTE;
    await api("POST", `${id}/take`);
    expect(sessions.timeLeft(session).remaining).toBeGreaterThan(29 * MINUTE);

    await api("POST", `${id}/hand-back`);
    Object.assign(session, { expiresAt: now + MINUTE, keepUntil: undefined });
    session.maxExpiresAt = now + 5 * MINUTE;
    await api("POST", `${id}/take`);
    expect(sessions.timeLeft(session).remaining).toBeLessThanOrEqual(5 * MINUTE);
  });

  it("stays the person's when the server starts again", async () => {
    const { key, id, browser } = await open();
    await api("POST", `${id}/take`);
    await stop();
    await start();
    await sessions.sweep();
    expect((await api("GET", id)).json.control).toBe("person");
    expect((await tool("read_page", { browser_key: key })).isError).toBe(true);

    // It was handed back, but the server stopped before it had noted that.
    browser.holder = "ai";
    await stop();
    await start();
    await sessions.sweep();
    expect((await api("GET", id)).json.control).toBe("ai");
  });

  it("is also the person's while the AI's access is off", async () => {
    const { id, browser } = await open();
    await api("POST", `${id}/revoke`);
    expect(browser.holder).toBe("person");
    expect((await api("POST", `${id}/take`)).status).toBe(409);
    await api("POST", `${id}/restore`);
    expect(browser.holder).toBe("ai");
  });

  it("is only one that an AI uses, and that knows about it", async () => {
    const { id } = await sessions.create(OWNER, {}, { via: "api" });
    expect((await api("GET", id)).json.control).toBeUndefined();
    expect((await api("POST", `${id}/take`)).json.code).toBe("no_ai_access");

    runner.isOld = true;
    const old = await open();
    expect((await api("POST", `${old.id}/take`)).status).toBe(501);
    // Nothing about it changed for the AI.
    await tool("read_page", { browser_key: old.key });
    expect(old.browser.requests).toHaveLength(1);
    expect((await api("POST", `${old.id}/revoke`)).status).toBe(200);
  });

  it("shows the AI the new page before it can go on with the old one", async () => {
    const { key, browser } = await open();
    const page = { tab: "t1", url: "https://shop.example/account", title: "Account" };
    browser.answer = () => {
      const { commands } = JSON.parse(browser.requests.at(-1)!.body);
      if (commands[0].command !== "snapshot") {
        return { status: 409, error: { code: "read_first", message: "Changed. Read it first." } };
      }
      const results = [{ command: "snapshot", ok: true, effect: "none", snapshot: "Hello" }];
      return { id: "x", state: "completed", effect: "none", results, page, replayed: false };
    };
    const result = await tool("act", { browser_key: key, steps: [{ do: "reload" }] });
    expect(textOf(result)).toMatch(/None of your steps ran[^]*Account[^]*Hello/);
  });
});

describe("the live view in a chat", () => {
  it("shows the browser, and who uses it", async () => {
    const { key } = await open();
    const live = await view(key);
    const { value, picture } = await live.watch();
    expect(value).toMatchObject({ status: "live", holder: "ai", title: "Shop", typing: false });
    expect(Buffer.from(picture!).equals(PICTURE)).toBe(true);
    // Another place takes control. The view hears of it without waiting for a new picture.
    const next = live.watch({ version: value.version, state: value.state });
    await sessions.takeControl(sessions.byKey(OWNER, key), { via: "api" });
    expect((await next).value).toMatchObject({ holder: "person" });
  });

  it("lets the person take control, click and hand back", async () => {
    const { key, browser } = await open();
    const live = await view(key);
    const click = [{ type: "down" }, { type: "up" }];
    const input = { do: "input", target: "page-1", events: click };
    expect(await live.act(input)).toMatchObject({ problem: "not_in_control" });
    expect(await live.act({ do: "take" })).toMatchObject({ done: true, holder: "person" });
    expect(await live.act(input)).toMatchObject({ done: true });
    expect(browser.input).toEqual([{ target: "page-1", events: click }]);
    expect(await live.act({ do: "hand_back" })).toMatchObject({ done: true, holder: "ai" });
    expect(browser.holder).toBe("ai");
  });

  it("types only when that is turned on", async () => {
    const typing = { do: "input", target: "page-1", events: TYPING, confirmed: SITE };
    const first = await open();
    const off = await view(first.key);
    await off.act({ do: "take" });
    expect(await off.act(typing)).toMatchObject({ problem: "typing_off" });
    const enter = [{ type: "key", key: "Enter" }];
    expect(await off.act({ ...typing, events: enter })).toMatchObject({ problem: "typing_off" });
    expect(first.browser.input).toEqual([]);

    await stop();
    await start({ CHAT_TYPING: "true" });
    await sessions.sweep();
    first.browser.focus = { ...SITE, editable: true, password: false, safe: true };
    const on = await view(first.key);
    expect(await on.act({ do: "focus", target: "page-1" })).toMatchObject({ focus: SITE });
    expect(await on.act(typing)).toMatchObject({ done: true });
    expect(first.browser.input).toEqual([{ target: "page-1", events: TYPING, confirmed: SITE }]);
    // Neither the chat app nor the server's log can read it.
    expect(JSON.stringify(on.sent)).not.toMatch(/secret|shop/);
    expect(logged).not.toMatch(/secret-code/);
  });

  it("is in one place at a time, and never jumps back by itself", async () => {
    const { key } = await open();
    const first = await view(key);
    const second = await view(key);
    expect((await first.watch()).value).toEqual({ status: "elsewhere" });
    expect(await view(key, { previous: first.id })).toEqual({ status: "elsewhere" });
    await second.act({ do: "take" });
    expect(await first.act({ do: "hand_back" })).toEqual({ status: "elsewhere" });
    expect(await view(key)).toEqual({ status: "elsewhere" });

    // A new key for the same view
    const renewed = await view(key, { previous: second.id });
    expect((await second.watch()).value).toEqual({ status: "reopen" });
    const here = await view(key, { previous: first.id, here: true });
    expect((await here.watch()).value.status).toBe("live");
    expect((await renewed.watch()).value).toEqual({ status: "elsewhere" });
  });

  it("can be opened again after the server started again", async () => {
    const { key } = await open();
    const before = await view(key);
    await stop();
    await start();
    await sessions.sweep();
    expect((await before.watch()).value).toEqual({ status: "reopen" });
    const after = await view(key, { previous: before.id });
    expect((await after.watch()).value.status).toBe("live");
  });

  it("gets nothing for a message that was sent before", async () => {
    const { key, browser } = await open();
    const live = await view(key);
    await live.act({ do: "take" });
    await live.act({ do: "input", target: "page-1", events: [{ type: "up" }] });
    const again = await tool("live_message", { browser_key: key, ...live.sent.at(-1) });
    expect(again.structuredContent).toEqual({ status: "reopen" });
    expect(browser.input).toHaveLength(1);
  });
});
