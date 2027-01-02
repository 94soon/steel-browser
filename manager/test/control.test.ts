import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemorySessionStore } from "../src/session-store.js";
import { FakeRunner, PICTURE } from "./fake-runner.js";
import { textOf } from "./mcp-client.js";
import { OWNER, startServers, type Servers } from "./servers.js";
import { openView, serverKey } from "./view-client.js";

const MINUTE = 60_000;
const SITE = { origin: "https://shop.example", pageOrigin: "https://shop.example" };
const TYPING = [{ type: "text", text: "my-secret-code" }];

let runner: FakeRunner;
let store: MemorySessionStore;
let servers: Servers;

const start = async (env: Record<string, string> = {}) => {
  servers = await startServers(runner, { store, env });
};

beforeEach(async () => {
  runner = new FakeRunner();
  store = new MemorySessionStore();
  await start();
});
afterEach(() => servers.closeAll());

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
    const { key, id, browser } = await servers.open();
    expect(browser.holder).toBe("ai");
    expect((await servers.api("GET", id)).json.control).toBe("ai");

    expect((await servers.api("POST", `${id}/take`)).json.control).toBe("person");
    expect(browser.holder).toBe("person");
    for (const [name, args] of AI_CALLS) {
      const result = await servers.tool(name, { browser_key: key, ...args });
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toContain("user is using this browser");
    }
    expect(browser.requests).toEqual([]);
    expect(runner.browsers.has(id)).toBe(true);

    expect((await servers.api("POST", `${id}/hand-back`)).json.control).toBe("ai");
    expect(browser.holder).toBe("ai");
    await servers.tool("act", { browser_key: key, steps: [{ do: "reload" }] });
    expect(browser.requests).toHaveLength(1);
  });

  it("gives no result of a step that was running", async () => {
    const { key, id, browser } = await servers.open();
    let finish = () => {};
    browser.delay = new Promise((resolve) => (finish = resolve));
    const running = servers.tool("read_page", { browser_key: key });
    await expect.poll(() => browser.requests.length).toBe(1);
    await servers.api("POST", `${id}/take`);
    finish();
    expect(textOf(await running)).toContain("user is using this browser");
  });

  it("stays open for 30 minutes at least, but not past its longest time", async () => {
    const { id, session } = await servers.open();
    const now = Date.now();
    session.expiresAt = now + 2 * MINUTE;
    await servers.api("POST", `${id}/take`);
    expect(servers.sessions.times.timeLeft(session).remaining).toBeGreaterThan(29 * MINUTE);

    await servers.api("POST", `${id}/hand-back`);
    Object.assign(session, { expiresAt: now + MINUTE, keepUntil: undefined });
    session.maxExpiresAt = now + 5 * MINUTE;
    await servers.api("POST", `${id}/take`);
    expect(servers.sessions.times.timeLeft(session).remaining).toBeLessThanOrEqual(5 * MINUTE);
  });

  it("stays the person's when the server starts again", async () => {
    const { key, id, browser } = await servers.open();
    await servers.api("POST", `${id}/take`);
    await servers.stop();
    await start();
    await servers.sessions.sweep();
    expect((await servers.api("GET", id)).json.control).toBe("person");
    expect((await servers.tool("read_page", { browser_key: key })).isError).toBe(true);

    // It was handed back, but the server stopped before it had noted that.
    browser.holder = "ai";
    await servers.stop();
    await start();
    await servers.sessions.sweep();
    expect((await servers.api("GET", id)).json.control).toBe("ai");
  });

  it("is also the person's while the AI's access is off", async () => {
    const { id, browser } = await servers.open();
    await servers.api("POST", `${id}/revoke`);
    expect(browser.holder).toBe("person");
    expect((await servers.api("POST", `${id}/take`)).status).toBe(409);
    await servers.api("POST", `${id}/restore`);
    expect(browser.holder).toBe("ai");
  });

  it("is only one that an AI uses, and that knows about it", async () => {
    const { id } = await servers.sessions.create(OWNER, {}, { via: "api" });
    expect((await servers.api("GET", id)).json.control).toBeUndefined();
    expect((await servers.api("POST", `${id}/take`)).json.code).toBe("no_ai_access");

    runner.isOld = true;
    const old = await servers.open();
    expect((await servers.api("POST", `${old.id}/take`)).status).toBe(501);
    // Nothing about it changed for the AI.
    await servers.tool("read_page", { browser_key: old.key });
    expect(old.browser.requests).toHaveLength(1);
    expect((await servers.api("POST", `${old.id}/revoke`)).status).toBe(200);
  });

  it("shows the AI the new page before it can go on with the old one", async () => {
    const { key, browser } = await servers.open();
    const page = { tab: "t1", url: "https://shop.example/account", title: "Account" };
    browser.answer = () => {
      const { commands } = JSON.parse(browser.requests.at(-1)!.body);
      if (commands[0].command !== "snapshot") {
        return { status: 409, error: { code: "read_first", message: "Changed. Read it first." } };
      }
      const results = [{ command: "snapshot", ok: true, effect: "none", snapshot: "Hello" }];
      return { id: "x", state: "completed", effect: "none", results, page, replayed: false };
    };
    const result = await servers.tool("act", { browser_key: key, steps: [{ do: "reload" }] });
    expect(textOf(result)).toMatch(/None of your steps ran[^]*Account[^]*Hello/);
  });
});

describe("the live view in a chat", () => {
  it("shows the browser, and who uses it", async () => {
    const { key } = await servers.open();
    const live = await servers.view(key);
    const { value, picture } = await live.watch();
    expect(value).toMatchObject({ status: "live", holder: "ai", title: "Shop", typing: false });
    expect(Buffer.from(picture!).equals(PICTURE)).toBe(true);
    // Another place takes control. The view hears of it without waiting for a new picture.
    const next = live.watch({ version: value.version, state: value.state });
    await servers.sessions.takeControl(servers.sessions.byKey(OWNER, key), { via: "api" });
    expect((await next).value).toMatchObject({ holder: "person" });
  });

  it("lets the person take control, click and hand back", async () => {
    const { key, browser } = await servers.open();
    const live = await servers.view(key);
    const click = [{ type: "down" }, { type: "up" }];
    const input = { do: "input", target: "page-1", events: click };
    expect(await live.act(input)).toMatchObject({ problem: "not_in_control" });
    expect(await live.act({ do: "take" })).toMatchObject({ done: true, holder: "person" });
    expect(await live.act(input)).toMatchObject({ done: true });
    expect(browser.input).toEqual([{ target: "page-1", events: click }]);
    expect(await live.act({ do: "hand_back" })).toMatchObject({ done: true, holder: "ai" });
    expect(browser.holder).toBe("ai");
  });

  it("lets the person answer what the page asks, here and in the dashboard", async () => {
    const { key, id, browser } = await servers.open();
    const live = await servers.view(key);
    await live.act({ do: "take" });
    const dialog = { id: "d-1", target: "page-1", type: "confirm", message: "Send it?" };
    const answer = {
      do: "input",
      target: "page-1",
      events: [{ type: "dialog", id: "d-1", accept: true }],
    };
    const press = { ...answer, events: [{ type: "up" }] };
    browser.dialog = dialog;
    await live.act(press);
    expect((await live.watch()).value.dialog).toEqual(dialog);
    await live.act(answer);
    expect((await live.watch()).value.dialog).toBeUndefined();

    browser.dialog = dialog;
    await servers.sessions.sweep();
    expect((await servers.api("GET", id)).json.dialog).toEqual(dialog);
    await servers.api("POST", `${id}/dialogs/d-1/dismiss`);
    expect(browser.input.at(-1).events).toEqual([{ type: "dialog", id: "d-1", accept: false }]);
    expect((await servers.api("GET", id)).json.dialog).toBeUndefined();
  });

  it("types only when that is turned on", async () => {
    const typing = { do: "input", target: "page-1", events: TYPING, confirmed: SITE };
    const first = await servers.open();
    const off = await servers.view(first.key);
    await off.act({ do: "take" });
    expect(await off.act(typing)).toMatchObject({ problem: "typing_off" });
    const enter = [{ type: "key", key: "Enter" }];
    expect(await off.act({ ...typing, events: enter })).toMatchObject({ problem: "typing_off" });
    expect(first.browser.input).toEqual([]);

    await servers.stop();
    await start({ CHAT_TYPING: "true" });
    await servers.sessions.sweep();
    first.browser.focus = { ...SITE, editable: true, password: false, safe: true };
    const on = await servers.view(first.key);
    expect(await on.act({ do: "focus", target: "page-1" })).toMatchObject({ focus: SITE });
    expect(await on.act(typing)).toMatchObject({ done: true });
    expect(first.browser.input).toEqual([{ target: "page-1", events: TYPING, confirmed: SITE }]);
    // Neither the chat app nor the server's log can read it.
    expect(JSON.stringify(on.sent)).not.toMatch(/secret|shop/);
    expect(servers.logged()).not.toMatch(/secret-code/);

    // It has arrived, even if the page can't say any more where the focus is.
    first.browser.focus = undefined;
    expect(await on.act(typing)).toMatchObject({ done: true });
  });

  it("is in one place at a time, and never jumps back by itself", async () => {
    const { key } = await servers.open();
    const first = await servers.view(key);
    const second = await servers.view(key);
    expect((await first.watch()).value).toEqual({ status: "elsewhere" });
    expect(await servers.view(key, { previous: first.id })).toEqual({ status: "elsewhere" });
    await second.act({ do: "take" });
    expect(await first.act({ do: "hand_back" })).toEqual({ status: "elsewhere" });
    expect(await servers.view(key)).toEqual({ status: "elsewhere" });

    // A new key for the same view
    const renewed = await servers.view(key, { previous: second.id });
    expect((await second.watch()).value).toEqual({ status: "reopen" });
    const here = await servers.view(key, { previous: first.id, here: true });
    expect((await here.watch()).value.status).toBe("live");
    expect((await renewed.watch()).value).toEqual({ status: "elsewhere" });
  });

  it("can be opened again after the server started again", async () => {
    const { key } = await servers.open();
    const server = await serverKey(servers.rpc);
    const before = await openView((...call) => servers.tool(...call), key, { server });
    await servers.stop();
    await start();
    await servers.sessions.sweep();
    expect((await before.watch()).value).toEqual({ status: "reopen" });
    const after = await servers.view(key, { previous: before.id });
    expect((await after.watch()).value.status).toBe("live");
  });

  it("gets nothing for a message that was sent before", async () => {
    const { key, browser } = await servers.open();
    const live = await servers.view(key);
    await live.act({ do: "take" });
    await live.act({ do: "input", target: "page-1", events: [{ type: "up" }] });
    const again = await servers.tool("live_message", { browser_key: key, ...live.sent.at(-1) });
    expect(again.structuredContent).toEqual({ status: "reopen" });
    expect(browser.input).toHaveLength(1);
  });
});
