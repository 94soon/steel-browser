import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import { apiKeyAuthenticator } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { SessionManager } from "../src/sessions.js";
import { FakeRunner } from "./fake-runner.js";

const KEY = "alice-key-0123456789";
const OTHER_KEY = "bob-key-0123456789ab";
const log = pino({ level: "silent" });

let runner: FakeRunner;
let sessions: SessionManager;
let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;

async function setup(env: Record<string, string> = {}) {
  sessions = new SessionManager(runner, loadConfig({ API_KEY: KEY, ...env }), log);
  const alice = apiKeyAuthenticator(KEY, "alice");
  const bob = apiKeyAuthenticator(OTHER_KEY, "bob");
  app = await buildApp({
    sessions,
    authenticate: async (headers) => (await alice(headers)) ?? (await bob(headers)),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  runner = new FakeRunner();
  await setup();
});
afterEach(async () => {
  runner.stopError = undefined;
  await sessions.close();
  await app.close();
  for (const browser of runner.browsers.values()) browser.close();
});

async function call(method: string, path: string, body?: unknown, key: string | null = KEY) {
  const response = await fetch(base + path, {
    method,
    redirect: "manual",
    headers: {
      ...(key && { "steel-api-key": key }),
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: response.status, headers: response.headers, json };
}

const create = async (body: unknown = {}, key = KEY) => {
  const { status, json } = await call("POST", "/v1/sessions", body, key);
  expect(status).toBe(200);
  return json;
};
/** The path of a session link on this test's server. */
const link = (session: any) =>
  new URL(session.debugUrl).pathname.replace(/v1\/sessions\/debug$/, "");

describe("access", () => {
  it("refuses every API route without the key", async () => {
    const { id } = await create();
    for (const [method, path] of [
      ["GET", "/v1/sessions"],
      ["POST", "/v1/sessions"],
      ["GET", `/v1/sessions/${id}`],
      ["POST", `/v1/sessions/${id}/release`],
      ["POST", "/v1/sessions/release"],
      ["POST", `/v1/sessions/${id}/commands`],
      ["GET", `/v1/sessions/${id}/files`],
    ] as const) {
      expect((await call(method, path, undefined, null)).status, path).toBe(401);
      expect((await call(method, path, undefined, "wrong-key-012345678")).status, path).toBe(401);
    }
    expect(runner.browsers.size).toBe(1);
  });

  it("accepts the key as a Bearer token", async () => {
    const response = await fetch(`${base}/v1/sessions`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    expect(response.status).toBe(200);
  });

  it("hides one owner's sessions from another", async () => {
    const { id } = await create();
    expect((await call("GET", "/v1/sessions", undefined, OTHER_KEY)).json.sessions).toEqual([]);
    for (const [method, path] of [
      ["GET", `/v1/sessions/${id}`],
      ["POST", `/v1/sessions/${id}/release`],
      ["POST", `/v1/sessions/${id}/commands`],
      ["GET", `/v1/sessions/${id}/context`],
    ] as const) {
      expect((await call(method, path, undefined, OTHER_KEY)).status, path).toBe(404);
    }
    await call("POST", "/v1/sessions/release", undefined, OTHER_KEY);
    expect((await call("GET", `/v1/sessions/${id}`)).json.status).toBe("live");
  });

  it("needs a key of a sensible length to start", () => {
    expect(() => loadConfig({})).toThrow(/API_KEY is required/);
    expect(() => loadConfig({ API_KEY: "short" })).toThrow(/at least 16/);
    expect(() => loadConfig({ API_KEY: KEY, MAX_SESSIONS: "0" })).toThrow(/MAX_SESSIONS/);
    expect(loadConfig({ API_KEY: KEY, MAX_SESSIONS: "" }).MAX_SESSIONS).toBe(3);
  });
});

describe("sessions", () => {
  it("keeps earlier sessions when a new one is created", async () => {
    const first = await create({ blockAds: true });
    const second = await create();
    expect(first.id).not.toBe(second.id);
    expect(runner.browsers.get(first.id)!.createBody).toEqual({
      blockAds: true,
      sessionId: first.id,
    });
    const { json } = await call("GET", "/v1/sessions");
    expect(json.sessions.map((s: any) => [s.id, s.status]).sort()).toEqual(
      [
        [first.id, "live"],
        [second.id, "live"],
      ].sort(),
    );
  });

  it("releases only the session it was asked to", async () => {
    const first = await create();
    const second = await create();
    const { json } = await call("POST", `/v1/sessions/${first.id}/release`, {});
    expect(json).toMatchObject({ success: true, status: "released", endReason: "released" });
    expect([...runner.browsers.keys()]).toEqual([second.id]);
    // Releasing again is harmless.
    expect((await call("POST", `/v1/sessions/${first.id}/release`)).status).toBe(200);
    expect((await call("POST", "/v1/sessions/release")).json.sessions).toHaveLength(1);
    expect(runner.browsers.size).toBe(0);
  });

  it("refuses sessions over the limit, even when asked in parallel, and ends none", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => call("POST", "/v1/sessions", {})),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 429, 429, 429]);
    expect(runner.stopped).toEqual([]);
    const live = results.find((r) => r.status === 200)!.json;
    await call("POST", `/v1/sessions/${live.id}/release`);
    await create();
  });

  it("ends a session when its time is up", async () => {
    const session = await create({ timeout: 200 });
    expect(session.timeout).toBe(200);
    await expect
      .poll(async () => (await call("GET", `/v1/sessions/${session.id}`)).json, { timeout: 3000 })
      .toMatchObject({ status: "released", endReason: "timeout" });
    expect(runner.stopped).toEqual([session.id]);
    expect((await call("GET", `/v1/sessions/${session.id}/context`)).status).toBe(410);
  });

  it("refuses requests it can't honour", async () => {
    for (const body of [
      { timeout: 0 },
      { timeout: 25 * 60 * 60_000 },
      { sessionId: "nope" },
      { isSelenium: true },
      { persist: true },
      { userDataDir: "/data" },
    ]) {
      expect((await call("POST", "/v1/sessions", body)).status, JSON.stringify(body)).toBe(400);
    }
    const sessionId = "11111111-1111-4111-8111-111111111111";
    await create({ sessionId });
    expect((await call("POST", "/v1/sessions", { sessionId })).status).toBe(409);
  });

  it("cleans up when the browser refuses the options or doesn't start", async () => {
    const refused = await call("POST", "/v1/sessions", { dimensions: "bad" });
    expect(refused).toMatchObject({ status: 400, json: { message: "dimensions are wrong" } });
    runner.exitOnStart = "stopped with exit code 1";
    const failed = await call("POST", "/v1/sessions", {});
    expect(failed.status).toBe(502);
    expect(failed.json.message).toContain("stopped with exit code 1");
    expect(runner.browsers.size).toBe(0);
  });

  it("leaves nothing behind when released while starting", async () => {
    let finishStart = () => {};
    runner.startDelay = new Promise((resolve) => (finishStart = resolve));
    const sessionId = "22222222-2222-4222-8222-222222222222";
    const creating = call("POST", "/v1/sessions", { sessionId });
    await expect
      .poll(async () => (await call("GET", `/v1/sessions/${sessionId}`)).json.status)
      .toBe("idle");
    await call("POST", `/v1/sessions/${sessionId}/release`);
    finishStart();
    expect((await creating).status).toBe(409);
    expect(runner.browsers.size).toBe(0);
  });
});

describe("cleaning up", () => {
  it("reports a stopped container and frees its place", async () => {
    const [first] = [await create(), await create(), await create()];
    runner.crash(first.id, "ran out of memory");
    await sessions.sweep();
    expect((await call("GET", `/v1/sessions/${first.id}`)).json).toMatchObject({
      status: "failed",
      endReason: "browser_exited",
      error: "ran out of memory",
    });
    await create();
  });

  it("notices when Chrome was replaced by a blank one", async () => {
    const { id } = await create();
    await sessions.sweep();
    expect((await call("GET", `/v1/sessions/${id}`)).json.status).toBe("live");
    runner.browsers.get(id)!.chrome = 2;
    await sessions.sweep();
    expect((await call("GET", `/v1/sessions/${id}`)).json.status).toBe("failed");
  });

  it("ends a browser that stays silent, but not after one missed check", async () => {
    const { id } = await create();
    runner.browsers.get(id)!.close();
    await sessions.sweep();
    expect((await call("GET", `/v1/sessions/${id}`)).json.status).toBe("live");
    for (let i = 0; i < 5; i++) await sessions.sweep();
    expect((await call("GET", `/v1/sessions/${id}`)).json.endReason).toBe("unresponsive");
  });

  it("tries again when a browser could not be removed, and counts it until then", async () => {
    const { id } = await create();
    await create();
    await create();
    runner.stopError = new Error("Docker is busy");
    await call("POST", `/v1/sessions/${id}/release`);
    expect((await call("POST", "/v1/sessions", {})).status).toBe(429);
    runner.stopError = undefined;
    await sessions.sweep();
    expect(runner.browsers.has(id)).toBe(false);
    await create();
  });

  it("picks up running sessions after a crash and removes leftovers", async () => {
    const kept = await create();
    const expired = await create();
    const stopped = await create();
    runner.browsers.get(expired.id)!.spec.metadata.expiresAt = String(Date.now() - 1);
    runner.crash(stopped.id, "exit code 137");

    const previous = { app, sessions };
    await setup();
    await sessions.start();
    expect([...runner.browsers.keys()]).toEqual([kept.id]);
    const { json } = await call("GET", `/v1/sessions/${kept.id}`);
    expect(json).toMatchObject({ status: "live", expiresAt: kept.expiresAt });
    expect((await call("GET", `/v1/sessions/${kept.id}`, undefined, OTHER_KEY)).status).toBe(404);
    expect((await call("GET", `${link(kept)}v1/sessions/debug`, undefined, null)).status).toBe(200);
    await previous.app.close();
    await previous.sessions.close();
  });

  it("ends all sessions on shutdown", async () => {
    await create();
    await create();
    await sessions.close();
    expect(runner.browsers.size).toBe(0);
    expect((await call("POST", "/v1/sessions", {})).status).toBe(503);
  });
});

describe("reaching a browser", () => {
  it("sends each call to its own session, without the manager's key", async () => {
    const first = await create();
    const second = await create();
    const body = { commands: [{ type: "snapshot" }] };
    const { json, headers } = await call("POST", `/v1/sessions/${second.id}/commands?a=1`, body);
    expect(json).toEqual({ from: second.id, url: `/v1/sessions/${second.id}/commands?a=1` });
    expect(headers.has("access-control-allow-origin")).toBe(false);
    expect(headers.get("content-security-policy")).toMatch(/^sandbox/);
    const [request] = runner.browsers.get(second.id)!.requests;
    expect(JSON.parse(request!.body)).toEqual(body);
    expect(request!.headers).not.toHaveProperty("steel-api-key");
    expect(runner.browsers.get(first.id)!.requests).toEqual([]);

    const shot = await call("POST", `/v1/sessions/${first.id}/screenshot`, {});
    expect(shot.json).toEqual({ from: first.id, url: "/v1/sessions/screenshot" });
    const file = await call("GET", `/v1/sessions/${first.id}/files/a%2Fb%20c.txt`);
    expect(file.json.url).toBe(`/v1/sessions/${first.id}/files/a%2Fb%20c.txt`);
  });

  it("does not pass on calls that would replace or end the session behind its back", async () => {
    const session = await create();
    const path = link(session);
    expect((await call("GET", `${path}v1/sessions/debug`, undefined, null)).status).toBe(200);
    expect(
      (await call("GET", `${path}?theme=light`, undefined, null)).headers.get("location"),
    ).toBe("./v1/sessions/debug?theme=light");
    const before = runner.browsers.get(session.id)!.requests.length;
    for (const [method, target] of [
      ["POST", `${path}v1/sessions`],
      ["POST", `${path}v1/sessions/release`],
      ["GET", `${path}v1/sessions`],
      ["GET", `${path}v1/sessions/${session.id}/files`],
      ["POST", `/v1/sessions/${session.id}/sessions`],
      ["GET", `/v1/sessions/${session.id}/..%2frelease`],
    ] as const) {
      expect((await call(method, target)).status, target).toBe(404);
    }
    expect(runner.browsers.get(session.id)!.requests).toHaveLength(before);
  });

  it("opens a session link only with that session's token", async () => {
    const first = await create();
    const second = await create();
    const [, , , token] = link(first).split("/");
    expect((await call("GET", `/s/${second.id}/${token}/v1/sessions/debug`)).status).toBe(404);
    expect((await call("GET", `/s/${first.id}/x/v1/sessions/debug`)).status).toBe(404);
    await call("POST", `/v1/sessions/${first.id}/release`);
    expect((await call("GET", `${link(first)}v1/sessions/debug`)).status).toBe(410);
  });

  const connect = (path: string) => new WebSocket(base.replace("http", "ws") + path);

  it("carries WebSockets both ways and closes them with the session", async () => {
    const session = await create();
    for (const [path, expected] of [
      ["", "/"],
      ["v1/sessions/cast?pageId=1", "/v1/sessions/cast?pageId=1"],
      ["cdp/devtools/page/1", "/devtools/page/1"],
    ] as const) {
      const socket = connect(link(session) + path);
      const [greeting] = await once(socket, "message");
      expect(String(greeting)).toBe(`${session.id} ${expected}`);
      socket.send("hi");
      const [echo] = await once(socket, "message");
      expect(String(echo)).toBe("echo hi");
      if (path === "cdp/devtools/page/1") {
        const closed = once(socket, "close");
        await call("POST", `/v1/sessions/${session.id}/release`);
        await closed;
      } else {
        socket.close();
      }
    }
  });

  it("refuses WebSockets without a valid link", async () => {
    const session = await create();
    for (const [path, status] of [
      ["/", 404],
      [`/v1/sessions/cast`, 404],
      [`/s/${session.id}/wrong/`, 404],
      [`${link(session)}v1/selenium`, 404],
    ] as const) {
      const socket = connect(path);
      socket.on("error", () => {});
      const [, response] = await once(socket, "unexpected-response");
      expect(response.statusCode, path).toBe(status);
    }
  });
});

describe("dashboard", () => {
  it("serves the built files and nothing around them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dashboard-"));
    try {
      await mkdir(join(dir, "dist", "assets"), { recursive: true });
      await writeFile(join(dir, "dist", "index.html"), "<title>page</title>");
      await writeFile(join(dir, "dist", "assets", "app-1a2b.js"), "1");
      await writeFile(join(dir, "secret.js"), "secret");
      await app.close();
      app = await buildApp({
        sessions,
        authenticate: apiKeyAuthenticator(KEY),
        dashboardDir: pathToFileURL(`${join(dir, "dist")}/`),
      });

      const page = await app.inject("/");
      expect([page.statusCode, page.body]).toEqual([200, "<title>page</title>"]);
      expect(page.headers["cache-control"]).toBe("no-cache");
      const policy = String(page.headers["content-security-policy"]);
      expect(policy).toContain("default-src 'none'; script-src 'self';");
      expect(policy).toContain("frame-ancestors 'none'");
      const script = await app.inject("/assets/app-1a2b.js");
      expect(script.headers["content-type"]).toContain("text/javascript");
      expect(script.headers["cache-control"]).toContain("immutable");
      for (const path of ["/../secret.js", "/assets/%2e%2e/%2e%2e/secret.js"]) {
        expect((await app.inject(path)).statusCode, path).toBe(404);
      }
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
