import { pino } from "pino";
import { buildApp } from "../src/app.js";
import { apiKeyAuthenticator } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { buildMcpApp } from "../src/mcp/app.js";
import { OAuthServer } from "../src/mcp/oauth.js";
import { BrowserTools } from "../src/mcp/tools.js";
import type { SessionStore } from "../src/session-store.js";
import { SessionManager } from "../src/sessions.js";
import type { FakeRunner } from "./fake-runner.js";
import { browserKeyOf } from "./mcp-client.js";
import { openView, serverKey } from "./view-client.js";

const KEY = "alice-key-0123456789";
export const OWNER = { ownerId: "local" };

export type Servers = Awaited<ReturnType<typeof startServers>>;

/** Everything that the manager starts, with fake browsers and without open ports. */
export async function startServers(
  runner: FakeRunner,
  { store, env = {} }: { store?: SessionStore; env?: Record<string, string> } = {},
) {
  let logged = "";
  const log = pino({}, { write: (line: string) => void (logged += line) });
  const config = loadConfig({ API_KEY: KEY, ...env });
  const sessions = new SessionManager(runner, config, log, store);
  const authenticate = apiKeyAuthenticator(KEY);
  const tools = await BrowserTools.create({
    sessions,
    log,
    dashboardUrl: config.PUBLIC_URL,
    allowScripts: true,
    allowTyping: config.CHAT_TYPING,
  });
  const app = await buildApp({ sessions, authenticate });
  const mcp = await buildMcpApp({ tools, oauth: new OAuthServer(KEY), authenticate });

  const rpc = async (method: string, params: object) => {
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
  };
  const tool = (name: string, args: object) => rpc("tools/call", { name, arguments: args });

  /** Ends the servers. The browsers stay open for the next ones. */
  const stop = async () => {
    tools.close();
    await Promise.all([app.close(), mcp.close()]);
  };

  return {
    sessions,
    app,
    rpc,
    tool,
    logged: () => logged,
    /** Calls the session API as the dashboard does. */
    async api(method: "GET" | "POST", path: string) {
      const headers = { "steel-api-key": KEY };
      const response = await app.inject({ method, url: `/v1/sessions/${path}`, headers });
      return { status: response.statusCode, json: response.json() };
    },
    /** Opens a browser as an AI does. */
    async open() {
      const key = browserKeyOf(await tool("open_browser", {}));
      const session = sessions.byKey(OWNER, key);
      return { key, id: session.id, session, browser: runner.browsers.get(session.id)! };
    },
    view: async (key: string, options: { previous?: string; here?: boolean } = {}) =>
      openView(tool, key, { server: await serverKey(rpc), ...options }),
    stop,
    async closeAll() {
      await sessions.close();
      await stop();
    },
  };
}
