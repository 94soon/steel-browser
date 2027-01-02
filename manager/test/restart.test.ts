import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import { apiKeyAuthenticator } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { OpenRequests } from "../src/drain.js";
import { buildMcpApp } from "../src/mcp/app.js";
import { OAuthServer } from "../src/mcp/oauth.js";
import { BrowserTools } from "../src/mcp/tools.js";
import { SqliteSessionStore } from "../src/session-store.js";
import { SessionManager } from "../src/sessions.js";
import { FakeRunner } from "./fake-runner.js";
import { browserKeyOf, callTool, listenRequest, textOf, toolRequest } from "./mcp-client.js";

const KEY = "alice-key-0123456789";
const log = pino({ level: "silent" });
const owner = { ownerId: "local" };

type Manager = Awaited<ReturnType<typeof startManager>>;

let dir: string;
let runner: FakeRunner;
let manager: Manager;
let killed: Manager[];

/** Everything that one manager process holds. The browsers belong to the runner. */
async function startManager(env: Record<string, string> = {}) {
  const config = loadConfig({ API_KEY: KEY, ...env });
  const store = new SqliteSessionStore(dir, "default");
  const sessions = new SessionManager(runner, config, log, store);
  const authenticate = apiKeyAuthenticator(KEY);
  const tools = await BrowserTools.create({
    sessions,
    log,
    dashboardUrl: "http://localhost:3000",
    allowScripts: false,
  });
  const app = await buildApp({ sessions, authenticate });
  const mcp = await buildMcpApp({ tools, oauth: new OAuthServer(KEY), authenticate });
  await sessions.start();
  return { store, sessions, tools, app, mcp };
}

async function handOver({ sessions, tools, app, mcp, store }: Manager) {
  sessions.refuseNew();
  tools.close();
  await Promise.all([app.close(), mcp.close()]);
  await sessions.handOver();
  store.close();
}

/** As when its container is replaced. */
async function replace(env?: Record<string, string>) {
  await handOver(manager);
  manager = await startManager(env);
}

/** As with kill -9: the old process gets no chance to do or write anything. */
async function kill(env?: Record<string, string>) {
  killed.push(manager);
  manager.store.save = (record) => void record;
  manager.store.delete = () => {};
  manager = await startManager(env);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "manager-state-"));
  runner = new FakeRunner();
  killed = [];
  manager = await startManager();
});
afterEach(async () => {
  runner.stopError = undefined;
  for (const old of killed) await handOver(old);
  await manager.sessions.close();
  await handOver(manager);
  for (const browser of runner.browsers.values()) browser.close();
  await rm(dir, { recursive: true });
});

async function tool(name: string, args: object) {
  const response = await manager.mcp.inject({ url: "/mcp", ...toolRequest(KEY, name, args) });
  return response.json().result;
}

async function open(args: object = {}) {
  const key = browserKeyOf(await tool("open_browser", args));
  return { key, id: manager.sessions.findByKey(owner, key)!.id };
}
const describeSession = (id: string) => {
  const { duration, remaining, ...rest } = manager.sessions.describe(
    manager.sessions.get(owner, id),
  );
  return rest;
};
const create = (options: object = {}) =>
  manager.sessions.create(owner, options, { via: "api" }).then(({ id }) => id);

describe("replacing the manager", () => {
  for (const [how, next] of [
    ["in a planned way", replace],
    ["after it was killed", kill],
  ] as const) {
    it(`${how} changes nothing about the open browsers`, async () => {
      const first = await open({ minutes: 20 });
      const second = await open();
      const byHand = await create();
      await manager.sessions.revokeControl(manager.sessions.get(owner, second.id));
      // Not used for a while, which a new manager can't see from the browser.
      const session = manager.sessions.get(owner, first.id);
      session.lastUsedAt -= 5 * 60_000;
      manager.store.save(session);
      const ids = [first.id, second.id, byHand];
      const before = ids.map(describeSession);

      await next();
      expect(ids.map(describeSession)).toEqual(before);
      expect(before[0]).toMatchObject({ status: "live", lastUsedBy: { via: "mcp" } });
      expect(runner.stopped).toEqual([]);
      expect([...runner.connected].sort()).toEqual([...ids].sort());

      await tool("act", { browser_key: first.key, steps: [{ do: "reload" }] });
      expect(runner.browsers.get(first.id)!.requests).toHaveLength(1);
      expect(
        textOf(await tool("act", { browser_key: second.key, steps: [{ do: "reload" }] })),
      ).toMatch(/turned off your access/);
      expect(runner.browsers.get(second.id)!.requests).toEqual([]);

      // The access can be turned on again, and that lasts too.
      await manager.sessions.restoreControl(manager.sessions.get(owner, second.id), { via: "api" });
      await next();
      expect(describeSession(second.id).aiAccess).toBe("on");
    });
  }

  it("closes what ran out of time in between", async () => {
    const ranOut = await create({ timeout: 150 });
    const unused = await create();
    const session = manager.sessions.get(owner, unused);
    session.lastUsedAt -= 15 * 60_000;
    manager.store.save(session);
    await handOver(manager);
    await sleep(200);
    manager = await startManager();
    expect(describeSession(ranOut).endReason).toBe("timeout");
    expect(describeSession(unused).endReason).toBe("idle");
    expect(runner.browsers.size).toBe(0);
  });

  it("still closes them at the same time as before", async () => {
    const id = await create({ timeout: 300 });
    await replace();
    expect(describeSession(id).status).toBe("live");
    await expect.poll(() => describeSession(id).endReason).toBe("timeout");
  });

  it("notices a browser that crashed or disappeared in between", async () => {
    const [crashed, exited, gone] = [await create(), await create(), await create()];
    await handOver(manager);
    runner.browsers.get(crashed)!.chrome = 2;
    runner.crash(exited, "exit code 137");
    runner.browsers.get(gone)!.close();
    runner.browsers.delete(gone);
    manager = await startManager();
    for (const id of [crashed, exited, gone]) {
      expect(describeSession(id)).toMatchObject({ status: "failed", endReason: "browser_exited" });
    }
    expect(runner.browsers.size).toBe(0);
    expect(describeSession(exited).error).toBe("exit code 137");
  });

  it("doesn't give up a browser that can't be reached at once", async () => {
    const { key, id } = await open();
    runner.connectError = new Error("the network is not ready");
    await replace();
    const waiting = await tool("read_page", { browser_key: key });
    expect(textOf(waiting)).toMatch(/connecting to this browser again/);
    expect((await tool("live_frame", { browser_key: key })).structuredContent.status).toBe("retry");

    runner.connectError = undefined;
    await manager.sessions.sweep();
    await tool("read_page", { browser_key: key });
    expect(runner.browsers.get(id)!.requests).toHaveLength(1);
  });

  it("doesn't wait for a browser that hangs", async () => {
    const [hangs, works] = [await open(), await open()];
    let answer = () => {};
    const hanging = new Promise<void>((resolve) => (answer = resolve));
    runner.connect = async (id) => (id === hangs.id ? hanging : undefined);
    const startedAt = Date.now();
    await replace();
    expect(Date.now() - startedAt).toBeLessThan(3000);
    await tool("read_page", { browser_key: works.key });
    expect(runner.browsers.get(works.id)!.requests).toHaveLength(1);
    const waiting = await tool("read_page", { browser_key: hangs.key });
    expect(textOf(waiting)).toMatch(/connecting to this browser again/);

    answer();
    await manager.sessions.sweep();
    await tool("read_page", { browser_key: hangs.key });
    expect(runner.browsers.get(hangs.id)!.requests).toHaveLength(1);
  });

  it("doesn't deny a browser that it is still finding without the stored list", async () => {
    const { key, id } = await open();
    let answer = () => {};
    const hanging = new Promise<void>((resolve) => (answer = resolve));
    runner.connect = () => hanging;
    await handOver(manager);
    await rm(dir, { recursive: true });
    await mkdir(dir, { mode: 0o700 });
    manager = await startManager();
    const waiting = await tool("read_page", { browser_key: key });
    expect(textOf(waiting)).toMatch(/connecting to this browser again/);

    // Ending everything includes the browsers that it finds only now.
    const closing = manager.sessions.close();
    setTimeout(answer, 1200);
    await closing;
    expect(runner.stopped).toEqual([id]);
  });

  it("gives up after a while", async () => {
    const id = await create();
    runner.connectError = new Error("the network is not ready");
    await replace();
    for (let i = 0; i < 6; i++) await manager.sessions.sweep();
    expect(describeSession(id).endReason).toBe("unresponsive");
    expect(runner.browsers.size).toBe(0);
  });

  it("never connects a session to another one's browser", async () => {
    const [first, second] = [await create(), await create()];
    await handOver(manager);
    const [a, b] = [runner.browsers.get(first)!, runner.browsers.get(second)!];
    [a.spec.metadata, b.spec.metadata] = [b.spec.metadata, a.spec.metadata];
    manager = await startManager();
    expect(runner.connected).toEqual([]);
    expect([first, second].map((id) => describeSession(id).status)).toEqual(["failed", "failed"]);
    expect(runner.browsers.size).toBe(0);
  });

  it("closes a browser that was still starting", async () => {
    let started = () => {};
    runner.startDelay = new Promise((resolve) => (started = resolve));
    const creating = create().catch((error) => error);
    await sleep(20);
    const { id } = manager.sessions.list(owner)[0]!;
    await handOver(manager);
    started();
    expect((await creating).code).toBe("session_ended");

    manager = await startManager();
    expect(describeSession(id).endReason).toBe("manager_shutdown");
    runner.startDelay = new Promise((resolve) => (started = resolve));
    const interrupted = create().catch((error) => error);
    await sleep(20);
    const other = manager.sessions.list(owner).find(({ status }) => status === "idle")!.id;
    await kill();
    expect(describeSession(other)).toMatchObject({ status: "failed", endReason: "start_failed" });
    started();
    await interrupted;
  });

  it("finishes closing what the old one could not", async () => {
    const [stuck, gone] = [await create(), await create()];
    runner.stopError = new Error("Docker is busy");
    for (const id of [stuck, gone]) {
      await manager.sessions.release(manager.sessions.get(owner, id), { via: "api" });
    }
    runner.stopError = undefined;
    runner.browsers.get(gone)!.close();
    runner.browsers.delete(gone);
    await replace({ MAX_SESSIONS: "1" });
    expect(runner.browsers.size).toBe(0);
    await create();
  });

  it("goes on while the disk refuses writes, and writes the changes later", async () => {
    const [id, other] = [await create(), await create()];
    const disk = new DatabaseSync(join(dir, "default.db"));
    disk.exec("BEGIN IMMEDIATE");
    await manager.sessions.release(manager.sessions.get(owner, id), { via: "api" });
    expect(runner.browsers.has(id)).toBe(false);
    disk.exec("ROLLBACK");
    disk.close();

    manager.sessions.touch(manager.sessions.get(owner, other), { via: "api" });
    await kill();
    expect(describeSession(id)).toMatchObject({ status: "released", endReason: "released" });
  });

  it("keeps the links' tokens from other users of the computer", async () => {
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });
});

describe("a manager that is about to stop", () => {
  it("says so, and starts nothing new", async () => {
    const { key, id } = await open();
    manager.sessions.refuseNew();
    for (const [name, args] of [
      ["open_browser", {}],
      ["act", { browser_key: key, steps: [{ do: "reload" }] }],
      ["close_browser", { browser_key: key }],
    ] as const) {
      const result = await tool(name, args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/same request again.*browser_key stays the same/);
    }
    expect((await tool("live_frame", { browser_key: key })).structuredContent.status).toBe("retry");
    const release = await manager.app.inject({
      method: "POST",
      url: `/v1/sessions/${id}/release`,
      headers: { "steel-api-key": KEY },
    });
    expect([release.statusCode, release.json().code]).toEqual([503, "shutting_down"]);
    expect(runner.browsers.get(id)!.requests).toEqual([]);
    expect(describeSession(id).status).toBe("live");
  });

  it("waits for what an AI is doing, but not for its open subscription", async () => {
    const { key, id } = await open();
    await manager.mcp.listen({ host: "127.0.0.1", port: 0 });
    const { port } = manager.mcp.server.address() as AddressInfo;
    const requests = new OpenRequests([manager.mcp.server]);
    const address = `http://127.0.0.1:${port}`;

    const subscription = await fetch(`${address}/mcp`, listenRequest(KEY));
    expect(subscription.headers.get("content-type")).toBe("text/event-stream");
    let finish = () => {};
    const browser = runner.browsers.get(id)!;
    browser.delay = new Promise((resolve) => (finish = resolve));
    const reading = callTool(address, KEY, "read_page", { browser_key: key });
    await expect.poll(() => browser.requests.length).toBe(1);

    manager.tools.close();
    expect(await subscription.text()).toContain('"resultType":"complete"');
    expect((await fetch(`${address}/mcp`, listenRequest(KEY))).status).toBe(503);
    let drained = false;
    const draining = requests.answered(60_000).then(() => (drained = true));
    await sleep(50);
    expect(drained).toBe(false);
    finish();
    await draining;
    expect(textOf(await reading)).toBeTruthy();
  });

  it("leaves long steps to the next one, without running them twice", async () => {
    const { key, id } = await open();
    const browser = runner.browsers.get(id)!;
    let finish = () => {};
    browser.delay = new Promise((resolve) => (finish = resolve));
    const steps = [{ do: "reload" }];
    const calls = [
      tool("act", { browser_key: key, steps, after: "op_1" }),
      tool("act", { browser_key: key, steps }),
      tool("read_page", { browser_key: key }),
    ];
    await expect.poll(() => browser.requests.length).toBe(3);
    manager.tools.close(20);
    const [withAfter, without, reading] = (await Promise.all(calls)).map(textOf);
    expect(withAfter).toMatch(/exactly the same request, with the same after value/);
    expect(without).toMatch(/don't send them again. Call read_page/);
    expect(reading).toMatch(/Send the same request again/);
    finish();
  });

  it("says that the page is still empty when a browser opens late", async () => {
    let started = () => {};
    runner.startDelay = new Promise((resolve) => (started = resolve));
    const opening = tool("open_browser", { url: "https://example.com" });
    await expect.poll(() => manager.sessions.list(owner).length).toBe(1);
    manager.tools.close(0);
    await sleep(20);
    started();
    const opened = await opening;
    expect(textOf(opened)).toMatch(/page is empty.*Call navigate in about 10 seconds/);
    const { id } = manager.sessions.findByKey(owner, browserKeyOf(opened))!;
    expect(runner.browsers.get(id)!.requests).toEqual([]);
  });

  it("closes the sockets of people who watch", async () => {
    const id = await create();
    const { linkToken } = manager.sessions.get(owner, id);
    await manager.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = manager.app.server.address() as AddressInfo;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/s/${id}/${linkToken}/v1/sessions/cast`);
    await new Promise((resolve) => socket.once("message", resolve));
    const closed = new Promise((resolve) => socket.once("close", resolve));
    await replace();
    await closed;
    expect(describeSession(id).status).toBe("live");
  });
});
