import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import { apiKeyAuthenticator } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { buildMcpApp } from "../src/mcp/app.js";
import { OAuthServer } from "../src/mcp/oauth.js";
import { BrowserTools } from "../src/mcp/tools.js";
import { SessionManager } from "../src/sessions.js";
import { FakeRunner } from "./fake-runner.js";
import { openView, serverKey } from "./view-client.js";

const KEY = "alice-key-0123456789";

/** Everything an AI can do with a browser that is already open. */
const TOOL_CALLS: [string, object][] = [
  ["navigate", { url: "https://example.com" }],
  ["act", { steps: [{ do: "reload" }] }],
  ["read_page", {}],
  ["screenshot", {}],
  ["read_errors", {}],
  ["run_script", { script: "1" }],
  ["show_browser", {}],
  ["live_open", { key_id: "k", view_key: "v" }],
  ["live_message", { channel: "c", lane: "watch", number: 1, data: "x" }],
  ["close_browser", {}],
];

let runner: FakeRunner;
let sessions: SessionManager;
let tools: BrowserTools;
let app: Awaited<ReturnType<typeof buildApp>>;
let mcp: Awaited<ReturnType<typeof buildMcpApp>>;
let logged: string;

async function start(env: Record<string, string> = {}) {
  const log = pino({}, { write: (line: string) => void (logged += line) });
  sessions = new SessionManager(
    runner,
    loadConfig({ API_KEY: KEY, PAUSE_TIMEOUT_MS: "0", ...env }),
    log,
  );
  const authenticate = apiKeyAuthenticator(KEY);
  tools = await BrowserTools.create({
    sessions,
    log,
    dashboardUrl: "http://localhost:3000",
    allowScripts: true,
  });
  app = await buildApp({ sessions, authenticate });
  mcp = await buildMcpApp({ tools, oauth: new OAuthServer(KEY), authenticate });
}

async function stop() {
  tools.close();
  await sessions.close();
  await Promise.all([app.close(), mcp.close()]);
}

beforeEach(async () => {
  logged = "";
  runner = new FakeRunner();
  await start();
});
afterEach(stop);

/** Conversations share one connector, so all of them sign in the same way. */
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
const text = (result: any): string => result.content[0].text;
const refused = (result: any) => result.isError || result.structuredContent?.status === "ended";

async function open() {
  const answer = text(await tool("open_browser", {}));
  const key = /^browser_key: (\S+)$/m.exec(answer)?.[1];
  expect(key, answer).toBeDefined();
  const id = sessions.list({ ownerId: "local" })[0]!.id;
  return { key: key!, id, browser: runner.browsers.get(id)! };
}

async function api(method: "GET" | "POST", path: string, payload?: object) {
  const response = await app.inject({
    method,
    url: path,
    headers: { "steel-api-key": KEY },
    payload,
  });
  return { status: response.statusCode, json: response.json() };
}

describe("another conversation's browser", () => {
  it("can't be used, watched or closed with anything except its key", async () => {
    const { key, id, browser } = await open();
    const other = await open();
    const { linkToken, controlKeyHash } = sessions.get({ ownerId: "local" }, id);
    const guesses = [id, linkToken, controlKeyHash!, key.slice(0, -1), `${key}x`, "", "undefined"];
    for (const [name, args] of TOOL_CALLS) {
      for (const guess of guesses) {
        const result = await tool(name, { ...args, browser_key: guess });
        expect(refused(result), `${name} with ${guess}`).toBe(true);
        expect(JSON.stringify(result)).not.toContain(key);
      }
      // The old way in
      expect(refused(await tool(name, { ...args, browser_id: id })), name).toBe(true);
    }
    expect(browser.requests).toEqual([]);
    expect(sessions.get({ ownerId: "local" }, id).status).toBe("live");

    // The same calls reach the browser that the key is for, and only that one.
    await tool("close_browser", { browser_key: other.key });
    expect([...runner.browsers.keys()]).toEqual([id]);
    await tool("act", { browser_key: key, steps: [{ do: "reload" }] });
    expect(browser.requests).toHaveLength(1);
  });

  it("isn't mentioned anywhere an AI can look", async () => {
    const { key, id } = await open();
    const { tools: list } = await rpc("tools/list", {});
    const names = list.map(({ name }: { name: string }) => name);
    expect(names.sort()).toEqual(["open_browser", ...TOOL_CALLS.map(([name]) => name)].sort());
    // An unknown tool is an error of the protocol, without a result.
    expect(await tool("list_browsers", {})).toBeUndefined();

    await open();
    await open();
    const full = text(await tool("open_browser", {}));
    expect(full).toMatch(/closes by itself at \d{4}-\d\d-\d\dT/);
    for (const session of sessions.list({ ownerId: "local" })) {
      expect(full).not.toContain(session.id);
    }
    expect(full).not.toContain(key);
    expect(full).not.toContain(id);
  });

  it("does not leak its key to the dashboard, the log or the container", async () => {
    const { key, id, browser } = await open();
    await tool("read_page", { browser_key: key });
    await tool("read_page", { browser_key: "a-wrong-key" });
    await api("POST", `/v1/sessions/${id}/revoke`);
    await tool("read_page", { browser_key: key });
    const { json } = await api("GET", "/v1/sessions");
    expect(JSON.stringify(json)).not.toContain(key);
    expect(JSON.stringify([browser.spec, browser.requests])).not.toContain(key);
    expect(logged).toContain(id);
    expect(logged).not.toContain(key);
    expect(logged).not.toContain("a-wrong-key");
  });
});

describe("a browser opened in the dashboard", () => {
  it("has no key, so no AI can use it", async () => {
    const { json } = await api("POST", "/v1/sessions", {});
    expect(json.aiAccess).toBe("none");
    expect(refused(await tool("read_page", { browser_key: json.id }))).toBe(true);
    expect((await api("POST", `/v1/sessions/${json.id}/revoke`)).status).toBe(409);
  });
});

describe("a revoked key", () => {
  it("stops working at once, for everything, while the person can go on", async () => {
    const { key, id, browser } = await open();
    const other = await open();
    expect((await api("GET", `/v1/sessions/${id}`)).json.aiAccess).toBe("on");
    const revoked = await api("POST", `/v1/sessions/${id}/revoke`);
    expect(revoked).toMatchObject({ status: 200, json: { aiAccess: "revoked", status: "live" } });
    for (const [name, args] of TOOL_CALLS) {
      const result = await tool(name, { ...args, browser_key: key });
      expect(refused(result), name).toBe(true);
    }
    expect(text(await tool("read_page", { browser_key: key }))).toContain("turned off");
    const view = await openView(tool, key);
    expect(view).toEqual({ status: "ended", reason: "revoked" });
    expect(browser.requests).toEqual([]);

    expect((await api("POST", `/v1/sessions/${id}/commands`, {})).status).toBe(200);
    await tool("act", { browser_key: other.key, steps: [{ do: "reload" }] });
    expect(other.browser.requests).toHaveLength(1);
    expect((await api("POST", `/v1/sessions/${id}/release`)).json.status).toBe("released");
  });

  it("gives no result of a call that was running", async () => {
    const { key, id, browser } = await open();
    let finish = () => {};
    browser.answer = { errors: [], total: 0 };
    browser.delay = new Promise((resolve) => (finish = resolve));
    const running = ["read_page", "read_errors"].map((name) => tool(name, { browser_key: key }));
    await expect.poll(() => browser.requests.length).toBe(running.length);
    await api("POST", `/v1/sessions/${id}/revoke`);
    finish();
    for (const result of await Promise.all(running)) expect(text(result)).toContain("turned off");
  });

  it("stays revoked when the manager starts again, and other keys keep working", async () => {
    const first = await open();
    const second = await open();
    await api("POST", `/v1/sessions/${first.id}/revoke`);
    const previous = { app, mcp, sessions, tools };
    await start();
    await sessions.start();
    expect(text(await tool("read_page", { browser_key: first.key }))).toContain("turned off");
    await tool("act", { browser_key: second.key, steps: [{ do: "reload" }] });
    expect(second.browser.requests).toHaveLength(1);
    expect((await api("GET", `/v1/sessions/${second.id}`)).json.openedBy).toEqual({ via: "mcp" });
    previous.tools.close();
    await Promise.all([previous.app.close(), previous.mcp.close()]);
    await previous.sessions.close();
  });

  it("works again after the person turns it back on, and only that key", async () => {
    const first = await open();
    const other = await open();
    const act = (key: string) => tool("act", { browser_key: key, steps: [{ do: "reload" }] });
    await api("POST", `/v1/sessions/${first.id}/revoke`);
    runner.unmarkError = new Error("Docker is busy");
    expect((await api("POST", `/v1/sessions/${first.id}/restore`)).status).toBe(500);
    expect(text(await act(first.key))).toContain("turned off");
    runner.unmarkError = undefined;

    const restored = await api("POST", `/v1/sessions/${first.id}/restore`);
    expect(restored).toMatchObject({ status: 200, json: { aiAccess: "on", status: "live" } });
    await act(first.key);
    expect(first.browser.requests).toHaveLength(1);
    await act(other.key);
    await act(first.id);
    expect(first.browser.requests).toHaveLength(1);

    // A manager that starts again agrees.
    const previous = { app, mcp, sessions, tools };
    await start();
    await sessions.start();
    await act(first.key);
    expect(first.browser.requests).toHaveLength(2);
    previous.tools.close();
    await Promise.all([previous.app.close(), previous.mcp.close()]);
    await previous.sessions.close();
  });

  it("can't be turned back on by an AI, for a closed browser or without a key", async () => {
    const { key, id } = await open();
    await api("POST", `/v1/sessions/${id}/revoke`);
    const { tools: list } = await rpc("tools/list", {});
    expect(JSON.stringify(list)).not.toMatch(/restore|revoke/);
    const fromInternet = await mcp.inject({
      method: "POST",
      url: `/v1/sessions/${id}/restore`,
      headers: { host: "localhost:3001", "steel-api-key": KEY },
    });
    expect(fromInternet.statusCode).toBe(404);
    const withKey = await app.inject({
      method: "POST",
      url: `/v1/sessions/${id}/restore`,
      headers: { "steel-api-key": key },
    });
    expect(withKey.statusCode).toBe(401);
    await api("POST", `/v1/sessions/${id}/release`);
    expect((await api("POST", `/v1/sessions/${id}/restore`)).status).toBe(410);
    expect(refused(await tool("read_page", { browser_key: key }))).toBe(true);

    const mine = (await api("POST", "/v1/sessions", {})).json;
    expect((await api("POST", `/v1/sessions/${mine.id}/restore`)).status).toBe(409);
  });

  it("can't be revoked from the side that is open to the internet", async () => {
    const { id } = await open();
    const response = await mcp.inject({
      method: "POST",
      url: `/v1/sessions/${id}/revoke`,
      headers: { host: "localhost:3001", "steel-api-key": KEY },
    });
    expect(response.statusCode).toBe(404);
  });
});

describe("a browser that nobody uses", () => {
  /** As if this much of the allowed time had passed since the last use. */
  const pass = (id: string, share: number) => {
    sessions.get({ ownerId: "local" }, id).lastUsedAt -= sessions.idleTimeoutMs * share;
  };
  const state = async (id: string) => {
    await sessions.sweep();
    return (await api("GET", `/v1/sessions/${id}`)).json;
  };

  it("closes, although its live view is open", async () => {
    const { key, id, browser } = await open();
    pass(id, 0.6);
    const server = await serverKey(rpc);
    const view = await openView(tool, key, { server });
    expect((await view.watch()).value.status).toBe("live");
    await api("GET", `/v1/sessions/${id}/live-details`);
    pass(id, 0.6);
    expect(await state(id)).toMatchObject({ status: "released", endReason: "idle" });
    expect(browser.requests.map(({ method }) => method)).toEqual(["GET"]);
    expect(text(await tool("read_page", { browser_key: key }))).toContain("open_browser");
  });

  it("stays open while an AI or a person uses it", async () => {
    const { key, id } = await open();
    pass(id, 0.6);
    await tool("act", { browser_key: key, steps: [{ do: "reload" }] });
    pass(id, 0.6);
    expect(await state(id)).toMatchObject({ status: "live", lastUsedBy: { via: "mcp" } });
    await api("POST", `/v1/sessions/${id}/commands`, {});
    pass(id, 0.6);
    expect(await state(id)).toMatchObject({ status: "live", lastUsedBy: { via: "api" } });

    // Clicks and keys in the live view arrive over a session link. Answers to pings don't count.
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { linkToken } = sessions.get({ ownerId: "local" }, id);
    const { port } = app.server.address() as { port: number };
    const socket = new WebSocket(`ws://127.0.0.1:${port}/s/${id}/${linkToken}/v1/sessions/cast`);
    await new Promise((resolve) => socket.once("message", resolve));
    socket.send("click");
    await expect
      .poll(async () => (await state(id)).lastUsedBy, { interval: 10 })
      .toEqual({
        via: "link",
      });
    pass(id, 1);
    socket.pong();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await state(id)).endReason).toBe("idle");
  });

  it("is not kept open past its own time limit", async () => {
    const { json } = await api("POST", "/v1/sessions", { timeout: 300 });
    expect(json.closesAt).toBe(json.expiresAt);
    const { json: long } = await api("POST", "/v1/sessions", {});
    expect(Date.parse(long.closesAt)).toBeLessThan(Date.parse(long.expiresAt));
  });
});

describe("the record of who used a browser", () => {
  it("says who opened, used and ended it", async () => {
    const { key, id } = await open();
    expect((await api("GET", `/v1/sessions/${id}`)).json).toMatchObject({
      openedBy: { via: "mcp" },
      lastUsedBy: { via: "mcp" },
    });
    await tool("close_browser", { browser_key: key });
    expect((await api("GET", `/v1/sessions/${id}`)).json.endedBy).toEqual({ via: "mcp" });
    const mine = (await api("POST", "/v1/sessions", {})).json;
    expect(mine.openedBy).toEqual({ via: "api" });
    const released = await api("POST", `/v1/sessions/${mine.id}/release`);
    expect(released.json.endedBy).toEqual({ via: "api" });
  });
});
