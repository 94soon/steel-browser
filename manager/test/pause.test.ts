import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemorySessionStore } from "../src/session-store.js";
import { FakeRunner } from "./fake-runner.js";
import { textOf } from "./mcp-client.js";
import { OWNER, startServers, type Servers } from "./servers.js";

const MINUTE = 60_000;
const RELOAD = [{ do: "reload" }];
/** What a browser answers to steps. */
const DONE = { id: "x-1", state: "completed", effect: "applied", results: [], page: null };

let runner: FakeRunner;
let store: MemorySessionStore;
let servers: Servers;

const start = async (env: Record<string, string> = {}) => {
  servers = await startServers(runner, { store, env });
};
/** As another manager process does after an update. */
const startAgain = async (env?: Record<string, string>) => {
  await servers.stop();
  await start(env);
  await servers.sessions.sweep();
};

beforeEach(async () => {
  runner = new FakeRunner();
  store = new MemorySessionStore();
  await start();
});
/** Opens a browser as an AI does. */
async function open() {
  const opened = await servers.open();
  opened.browser.answer = DONE;
  return opened;
}
afterEach(() => servers.closeAll());

const act = (key: string) => servers.tool("act", { browser_key: key, steps: RELOAD });
const state = async (id: string) => (await servers.api("GET", id)).json;
/** As if nobody had used it for 16 minutes. */
async function leaveAlone(id: string) {
  servers.sessions.get(OWNER, id).lastUsedAt -= 16 * MINUTE;
  await servers.sessions.sweep();
}
/** As if it had been paused this long ago. */
function pausedFor(id: string, minutes: number) {
  servers.sessions.get(OWNER, id).pausedAt! -= minutes * MINUTE;
}

describe("a browser that nobody uses", () => {
  it("is paused, and goes on with the AI's next call", async () => {
    const { key, id, session, browser } = await open();
    const { expiresAt } = session;
    await leaveAlone(id);
    expect(browser.paused).toBe(true);
    expect(await state(id)).toMatchObject({ status: "live", pausedBy: "idle" });
    expect((await state(id)).remaining).toBeGreaterThan(59 * MINUTE);

    pausedFor(id, 20);
    const answer = await act(key);
    expect(browser.paused).toBe(false);
    expect(browser.requests).toHaveLength(1);
    expect(JSON.stringify(answer)).toContain("was paused for 20 min");
    expect(JSON.stringify(await act(key))).not.toContain("was paused");
    expect((await state(id)).pausedAt).toBeUndefined();
    // The time that it stood still doesn't count.
    expect(session.expiresAt - expiresAt).toBeGreaterThanOrEqual(20 * MINUTE);
  });

  it("closes after an hour of pause", async () => {
    const { id } = await open();
    await leaveAlone(id);
    pausedFor(id, 59);
    await servers.sessions.sweep();
    expect((await state(id)).status).toBe("live");
    pausedFor(id, 2);
    await servers.sessions.sweep();
    expect(await state(id)).toMatchObject({ status: "released", endReason: "paused" });
  });

  it("never stays longer than its longest time, paused or not", async () => {
    const { key, id, session } = await open();
    session.maxExpiresAt = Date.now() + 40 * MINUTE;
    await leaveAlone(id);
    expect((await state(id)).remaining).toBeLessThanOrEqual(40 * MINUTE);
    pausedFor(id, 30);
    await act(key);
    expect(session.expiresAt).toBe(session.maxExpiresAt);
  });

  it("is not paused during a download, and closes if it can't be paused", async () => {
    const { id, browser } = await open();
    browser.downloading = true;
    await leaveAlone(id);
    expect([browser.paused, (await state(id)).status]).toEqual([false, "live"]);
    browser.downloading = false;
    runner.pauseError = new Error("not possible here");
    await servers.sessions.sweep();
    expect((await state(id)).endReason).toBe("idle");

    runner.isOld = true;
    const old = await open();
    await leaveAlone(old.id);
    expect((await state(old.id)).endReason).toBe("idle");
  });

  it("does not wake up because someone looks at it", async () => {
    const { key, id, browser } = await open();
    const live = await servers.view(key);
    await leaveAlone(id);
    expect((await live.watch()).value).toMatchObject({ status: "live", paused: "idle" });
    expect((await servers.tool("show_browser", { browser_key: key })).isError).toBeFalsy();
    expect((await servers.api("GET", `${id}/live-details`)).json.code).toBe("session_paused");
    expect(browser.paused).toBe(true);
    await live.act({ do: "take" });
    expect((await live.watch()).value).toMatchObject({ holder: "person", title: "Shop" });
    expect(browser.paused).toBe(false);
  });

  it("makes room for a new one, the one paused first", async () => {
    const all = [await open(), await open(), await open()];
    await servers.api("POST", `${all[0]!.id}/pause`);
    for (const { id } of all.slice(1)) await leaveAlone(id);
    pausedFor(all[2]!.id, 5);
    await servers.open();
    const states = await Promise.all(all.map(({ id }) => state(id)));
    expect(states.map(({ endReason }) => endReason)).toEqual([undefined, undefined, "made_room"]);
    await open();
    expect((await state(all[1]!.id)).endReason).toBe("made_room");
    // The one that the person paused stays, also when nothing else is left.
    expect(textOf(await servers.tool("open_browser", {}))).toContain("All 3 browsers are in use");
    expect((await state(all[0]!.id)).status).toBe("live");
  });
});

describe("a browser that a person paused", () => {
  it("goes on only when the person says so", async () => {
    const { key, id, browser } = await open();
    expect((await servers.api("POST", `${id}/pause`)).json).toMatchObject({ pausedBy: "person" });
    for (const [name, args] of [
      ["act", { steps: RELOAD }],
      ["read_page", {}],
      ["close_browser", {}],
    ] as const) {
      const result = await servers.tool(name, { browser_key: key, ...args });
      expect(textOf(result), name).toContain("The user paused this browser");
    }
    expect(browser.paused).toBe(true);
    await servers.api("POST", `${id}/resume`);
    // What was sent during the pause did not wait for the end of it.
    expect(browser.requests).toEqual([]);
    await act(key);
    expect(browser.requests).toHaveLength(1);
  });

  it("lasts an hour, also when unused browsers close without a pause", async () => {
    await startAgain({ PAUSE_TIMEOUT_MS: "0" });
    const { id } = await open();
    await servers.api("POST", `${id}/pause`);
    await servers.sessions.sweep();
    expect(await state(id)).toMatchObject({ status: "live", pausedBy: "person" });
  });

  it("is closed to the AI also while an earlier pause gives up", async () => {
    const { key, session } = await open();
    const idle = servers.sessions.pause(session, "idle");
    const person = servers.sessions.pause(session, "person");
    await idle;
    expect(() => servers.sessions.forAi(OWNER, key)).toThrow(/paused/);
    await person;
    expect(session.pausedBy).toBe("person");
  });

  it("finishes what the AI is doing first, once", async () => {
    const { key, id, browser } = await open();
    let finish = () => {};
    browser.delay = new Promise((resolve) => (finish = resolve));
    const running = act(key);
    await expect.poll(() => browser.requests.length).toBe(1);
    const pausing = servers.api("POST", `${id}/pause`);
    expect(textOf(await act(key))).toContain("paused");
    expect(browser.paused).toBe(false);
    finish();
    await running;
    expect((await pausing).json.pausedBy).toBe("person");
    expect([browser.paused, browser.requests.length]).toEqual([true, 1]);
  });

  it("also waits for steps that the manager before this one began", async () => {
    const { id, browser } = await open();
    browser.working = true;
    await startAgain();
    const pausing = servers.api("POST", `${id}/pause`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(browser.paused).toBe(false);
    browser.working = false;
    expect((await pausing).json.pausedBy).toBe("person");
  });

  it("does not happen on its own when someone came back while it waited", async () => {
    const { id, browser, session } = await open();
    browser.working = true;
    session.lastUsedAt -= 16 * MINUTE;
    const pausing = servers.sessions.pause(session, "idle");
    await new Promise((resolve) => setTimeout(resolve, 50));
    session.lastUsedAt = Date.now();
    browser.working = false;
    await pausing;
    expect([browser.paused, (await state(id)).pausedBy]).toEqual([false, undefined]);
  });

  it("is every browser after pausing all, also those that were paused before", async () => {
    const [used, idle, busy] = [await open(), await open(), await open()];
    await leaveAlone(idle.id);
    busy.browser.downloading = true;
    const { json } = await servers.api("POST", "pause");
    expect(json).toEqual({ success: false, paused: 2, failed: [busy.id] });
    for (const { key } of [used, idle]) expect((await act(key)).isError).toBe(true);
    expect((await act(busy.key)).isError).toBeFalsy();
  });

  it("stays so for the next manager, and then goes on", async () => {
    const { key, id, browser } = await open();
    await servers.api("POST", `${id}/pause`);
    const { pausedAt } = await state(id);
    await startAgain();
    expect(await state(id)).toMatchObject({ pausedAt, pausedBy: "person", status: "live" });
    expect((await act(key)).isError).toBe(true);
    await servers.api("POST", `${id}/resume`);
    await act(key);
    expect(browser.requests).toHaveLength(1);
  });

  it("is also one that was paused without the manager", async () => {
    const { id, browser } = await open();
    browser.paused = true;
    await servers.sessions.sweep();
    expect((await state(id)).pausedBy).toBe("person");
    // And the other way round
    browser.paused = false;
    await servers.sessions.sweep();
    expect((await state(id)).pausedBy).toBeUndefined();

    browser.paused = true;
    store = new MemorySessionStore();
    await startAgain();
    expect(await state(id)).toMatchObject({ pausedBy: "person", status: "live" });
    await servers.api("POST", `${id}/resume`);
    expect(await state(id)).toMatchObject({ chromeVersion: "156.0", status: "live" });
  });

  it("keeps the AI out if its access was turned off meanwhile", async () => {
    const { id, browser } = await open();
    await servers.api("POST", `${id}/pause`);
    expect((await servers.api("POST", `${id}/revoke`)).json.aiAccess).toBe("revoked");
    await servers.api("POST", `${id}/resume`);
    expect(browser.holder).toBe("person");
  });

  it("says so when it does not go on", async () => {
    const { id, browser } = await open();
    await servers.api("POST", `${id}/pause`);
    browser.chrome = 2;
    const sessions = servers.sessions as any;
    const waits = sessions.answers;
    // Without the 30 seconds that it would wait for Chrome
    sessions.answers = async () => {
      throw new Error("Chrome did not answer");
    };
    await servers.api("POST", `${id}/resume`);
    sessions.answers = waits;
    expect(await state(id)).toMatchObject({ status: "failed", endReason: "unresponsive" });
  });
});
