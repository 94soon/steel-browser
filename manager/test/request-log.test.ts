import { pino } from "pino";
import { afterEach, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.js";
import { apiKeyAuthenticator } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { buildMcpApp } from "../src/mcp/app.js";
import { OAuthServer } from "../src/mcp/oauth.js";
import { BrowserTools } from "../src/mcp/tools.js";
import { SessionManager } from "../src/sessions.js";
import { FakeRunner } from "./fake-runner.js";
import { browserKeyOf, toolRequest } from "./mcp-client.js";

const KEY = "test-key-0123456789abcdef";
const headers = { "steel-api-key": KEY, host: "localhost:3001" };
let lines: any[];
let runner: FakeRunner;
let sessions: SessionManager;
let app: Awaited<ReturnType<typeof buildApp>>;
let mcp: Awaited<ReturnType<typeof buildMcpApp>>;

beforeEach(async () => {
  lines = [];
  const loggerInstance = pino({}, { write: (line: string) => void lines.push(JSON.parse(line)) });
  runner = new FakeRunner();
  sessions = new SessionManager(runner, loadConfig({ API_KEY: KEY }), loggerInstance);
  const authenticate = apiKeyAuthenticator(KEY);
  const tools = await BrowserTools.create({
    sessions,
    log: loggerInstance,
    dashboardUrl: "http://localhost:3000",
    allowScripts: false,
  });
  app = await buildApp({ sessions, authenticate, loggerInstance });
  mcp = await buildMcpApp({ tools, oauth: new OAuthServer(KEY), authenticate, loggerInstance });
});
afterEach(async () => {
  await sessions.close();
  await Promise.all([app.close(), mcp.close()]);
});

const failures = () => lines.filter(({ msg }) => /^Request (refused|failed)$/.test(msg));

async function call(name: string, args: object) {
  const { body, ...request } = toolRequest(KEY, name, args);
  return (await mcp.inject({ ...request, url: "/mcp", payload: body })).json().result;
}

test("logs what it refuses, without the address, the key or the body", async () => {
  await mcp.inject({ url: "/SECRET?code=SECRET", headers });
  await mcp.inject({ method: "POST", url: "/mcp?code=SECRET", payload: { method: "SECRET" } });
  await mcp.inject({
    method: "POST",
    url: "/oauth/token",
    headers,
    payload: { grant_type: "refresh_token", refresh_token: "SECRET" },
  });
  await app.inject({ url: "/v1/sessions/SECRET", headers });
  await app.inject({ url: "/s/SECRET/SECRET/", headers });
  expect(failures()).toMatchObject([
    { route: "unknown", status: 404 },
    { route: "/mcp", status: 401 },
    { route: "/oauth/token", status: 400, code: "invalid_grant" },
    { route: "/v1/sessions/:id", status: 404, code: "session_not_found" },
    { route: "/s/:id/:token/*", status: 404, code: "session_not_found" },
  ]);
  expect(JSON.stringify(lines)).not.toContain("SECRET");
  expect(JSON.stringify(lines)).not.toContain(KEY);
});

test("names the MCP method that this server doesn't have", async () => {
  const version = "2026-07-28";
  await mcp.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      ...headers,
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      "mcp-method": "prompts/list",
    },
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
  });
  expect(failures()).toMatchObject([{ route: "/mcp", status: 404, mcpMethod: "prompts/list" }]);
});

test("says why a tool failed, and sends the request's number to the browser", async () => {
  const browser_key = browserKeyOf(await call("open_browser", {}));
  const [browser] = runner.browsers.values();
  const error = { code: "stale_ref", message: "SECRET" };
  browser!.answer = {
    state: "completed",
    results: [{ command: "click", ok: false, error }],
    page: null,
  };
  await call("act", { browser_key, steps: [{ do: "click", target: "e1" }] });
  expect(lines.at(-1)).toMatchObject({ msg: "Tool call with a failed step", code: "stale_ref" });
  expect(browser!.requests.at(-1)!.headers["x-request-id"]).toBe(lines.at(-1).reqId);

  browser!.close();
  await call("read_page", { browser_key });
  expect(lines.at(-1)).toMatchObject({ code: "browser_unreachable", reason: "ECONNREFUSED" });
  const id = browser!.spec.sessionId;
  await app.inject({ url: `/v1/sessions/${id}/live-details?q=SECRET`, headers });
  expect(failures().at(-1)).toMatchObject({ status: 502, reason: "ECONNREFUSED" });
  expect(JSON.stringify(lines)).not.toContain("SECRET");
});
