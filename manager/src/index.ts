import { readFile } from "node:fs/promises";
import { buildApp } from "./app.js";
import { apiKeyAuthenticator } from "./auth.js";
import { loadConfig, type Config } from "./config.js";
import { OpenRequests } from "./drain.js";
import { buildMcpApp } from "./mcp/app.js";
import { OAuthServer } from "./mcp/oauth.js";
import { BrowserTools } from "./mcp/tools.js";
import { DockerRunner } from "./runners/docker.js";
import { SqliteSessionStore } from "./session-store.js";
import { SessionManager } from "./sessions.js";
import { pino } from "pino";

/** Together with the time to end a browser that is starting, less than Docker's grace period. */
const MAX_DRAIN_MS = 25_000;

let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const log = pino();
const sandboxProfile = new URL("../seccomp/browser.json", import.meta.url);
const runner = new DockerRunner({
  socketPath: config.DOCKER_SOCKET,
  image: config.BROWSER_IMAGE,
  memoryMb: config.BROWSER_MEMORY_MB,
  instanceName: config.INSTANCE_NAME,
  sandboxProfile: config.CHROME_SANDBOX ? await readFile(sandboxProfile, "utf8") : undefined,
  firewallImage: config.ALLOW_PRIVATE_NETWORKS ? undefined : config.FIREWALL_IMAGE,
  selfContainer: config.MANAGER_IN_DOCKER ? config.MANAGER_CONTAINER : undefined,
});
const store = config.STATE_DIR
  ? new SqliteSessionStore(config.STATE_DIR, config.INSTANCE_NAME)
  : undefined;
const sessions = new SessionManager(runner, config, log, store);
const authenticate = apiKeyAuthenticator(config.API_KEY);
const app = await buildApp({ sessions, authenticate, loggerInstance: log });
const tools = await BrowserTools.create({
  sessions,
  log,
  dashboardUrl: config.PUBLIC_URL,
  allowScripts: config.MCP_ALLOW_SCRIPTS,
});
const mcp = await buildMcpApp({
  tools,
  oauth: new OAuthServer(config.API_KEY),
  authenticate,
  publicUrl: config.MCP_PUBLIC_URL,
  loggerInstance: log,
});

const requests = new OpenRequests([app.server, mcp.server]);

/** Docker sends this before it replaces the container. The browsers stay open for the next one. */
async function handOver(): Promise<void> {
  sessions.refuseNew();
  tools.close();
  await requests.answered(MAX_DRAIN_MS);
  await Promise.all([app.close(), mcp.close()]);
  await sessions.handOver();
}

/** Ctrl+C, or stop.sh. */
async function endEverything(): Promise<void> {
  tools.close();
  await sessions.close();
  await Promise.all([app.close(), mcp.close()]);
}

let stopping = false;
for (const [signal, stop] of [
  ["SIGINT", endEverything],
  ["SIGTERM", handOver],
] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    log.info(`${signal} received`);
    try {
      await stop();
      store?.close();
      process.exit(0);
    } catch (error) {
      log.error(error);
      process.exit(1);
    }
  });
}

try {
  await sessions.start();
  await app.listen({ host: config.HOST, port: config.PORT });
  await mcp.listen({ host: config.HOST, port: config.MCP_PORT });
} catch (error) {
  log.error(error);
  process.exit(1);
}
