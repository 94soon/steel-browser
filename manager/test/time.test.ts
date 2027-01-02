import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { apiKeyAuthenticator } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { buildMcpApp } from "../src/mcp/app.js";
import { OAuthServer } from "../src/mcp/oauth.js";
import { BrowserTools } from "../src/mcp/tools.js";
import { MemorySessionStore } from "../src/session-store.js";
import { SessionManager } from "../src/sessions.js";
import { FakeRunner } from "./fake-runner.js";
import { browserKeyOf, toolRequest } from "./mcp-client.js";

const KEY = "alice-key-0123456789";
const MINUTE = 60_000;
const log = pino({ level: "silent" });
// Idle after 15 minutes, closed after 30, and never open for longer than 100.
const config = loadConfig({
  API_KEY: KEY,
  PAUSE_TIMEOUT_MS: "0",
  MAX_SESSION_TIMEOUT_MS: String(100 * MINUTE),
});

let runner: FakeRunner;
let store: MemorySessionStore;
let sessions: SessionManager;

beforeEach(() => {
  // Only the clock. Timers and sockets go on as usual.
  vi.useFakeTimers({ toFake: ["Date"] });
  runner = new FakeRunner();
  store = new MemorySessionStore();
  sessions = new SessionManager(runner, config, log, store);
});
afterEach(async () => {
  vi.useRealTimers();
  await sessions.close();
});

async function request(method: "GET" | "POST", path: string, body?: object) {
  const app = await buildApp({ sessions, authenticate: apiKeyAuthenticator(KEY) });
  const answer = await app.inject({
    method,
    url: `/v1/sessions${path}`,
    headers: { "steel-api-key": KEY },
    ...(body && { payload: body }),
  });
  return { status: answer.statusCode, json: answer.json() };
}

const create = async (body: object = {}) => (await request("POST", "", body)).json.id as string;
const extend = (id: string) => request("POST", `/${id}/extend`);

async function after(minutes: number) {
  vi.setSystemTime(Date.now() + minutes * MINUTE);
  await sessions.sweep();
}

/** Minutes left, and which limit closes it. */
async function closing(id: string) {
  const { json } = await request("GET", `/${id}`);
  return [json.remaining / MINUTE, json.closesBecause];
}

async function useTool(name: string, args: object) {
  const tools = await BrowserTools.create({
    sessions,
    log,
    dashboardUrl: "http://localhost:3000",
    allowScripts: false,
  });
  const authenticate = apiKeyAuthenticator(KEY);
  const app = await buildMcpApp({ tools, oauth: new OAuthServer(KEY), authenticate });
  const answer = await app.inject({ url: "/mcp", ...toolRequest(KEY, name, args) });
  return answer.json().result;
}

describe("the time a browser has left", () => {
  it("says which limit closes it first", async () => {
    const id = await create();
    expect(await closing(id)).toEqual([15, "idle"]);
    expect(await closing(await create({ timeout: 10 * MINUTE }))).toEqual([10, "timeout"]);
    await after(15);
    const { json } = await request("GET", `/${id}`);
    expect(json.endReason).toBe("idle");
    expect(json).not.toHaveProperty("remaining");
  });

  it("grows by 30 minutes, whichever limit was next", async () => {
    const id = await create();
    await after(5);
    expect((await extend(id)).status).toBe(200);
    expect(await closing(id)).toEqual([40, "timeout"]);
    const long = await create({ timeout: 90 * MINUTE });
    await extend(long);
    expect(await closing(long)).toEqual([45, "idle"]);
    await after(39);
    expect((await closing(id))[0]).toBe(1);
    await after(1);
    expect((await request("GET", `/${id}`)).json.endReason).toBe("timeout");
  });

  it("stops at the longest time that the browser's container allows", async () => {
    const id = await create({ timeout: 60 * MINUTE });
    for (const left of [45, 75, 100]) {
      await extend(id);
      expect((await closing(id))[0]).toBe(left);
    }
    expect((await request("GET", `/${id}`)).json.canExtend).toBe(false);
    const refused = await extend(id);
    expect([refused.status, refused.json.code]).toEqual([409, "longest_time_reached"]);
  });

  it("moves the timer that closes it", async () => {
    const id = await create({ timeout: 100 });
    await extend(id);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await request("GET", `/${id}`)).json.status).toBe("live");
  });

  it("stays the same for the next manager, also when its limits are others", async () => {
    const id = await create();
    await extend(id);
    await sessions.handOver();
    const larger = { ...config, MAX_SESSION_TIMEOUT_MS: 1000 * MINUTE };
    sessions = new SessionManager(runner, larger, log, store);
    await sessions.sweep();
    expect(await closing(id)).toEqual([45, "timeout"]);
    await extend(id);
    await extend(id);
    expect((await closing(id))[0]).toBe(100);
  });

  it("can't be given to a browser that has ended", async () => {
    const id = await create();
    await after(15);
    expect((await extend(id)).status).toBe(410);
  });

  it("is told to the AI when it runs out", async () => {
    const opened = await useTool("open_browser", { minutes: 20 });
    const key = browserKeyOf(opened);
    const { id } = sessions.list({ ownerId: "local" })[0]!;
    runner.browsers.get(id)!.answer = { state: "completed", results: [], next: "op_1" };
    const read = async () => {
      const { content, isError } = await useTool("read_page", { browser_key: key });
      expect(isError).toBeFalsy();
      return content.map(({ text }: { text: string }) => text).join("\n");
    };
    await after(14);
    expect(await read()).not.toContain("closes in");
    await after(1.5);
    expect(await read()).toContain("closes in 4 min");
    await extend(id);
    expect(await read()).not.toContain("closes in");
  });
});
