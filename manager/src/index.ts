import { buildApp } from "./app.js";
import { apiKeyAuthenticator } from "./auth.js";
import { loadConfig, type Config } from "./config.js";
import { OpenRequests } from "./drain.js";
import { buildMcpApp } from "./mcp/app.js";
import { OAuthServer } from "./mcp/oauth.js";
import { BrowserTools } from "./mcp/tools.js";
import { SqliteUsedTokens } from "./mcp/used-tokens.js";
import { SigningKeys } from "./mcp/view-channel.js";
import { ChromeWatch } from "./chrome-watch.js";
import { DiskWatch } from "./disk-watch.js";
import { dockerRunner } from "./runners/from-config.js";
import { SqliteSessionStore } from "./session-store.js";
import { SessionManager } from "./sessions.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { destination, multistream, pino } from "pino";
import { LogFile } from "./log-file.js";

/** Together with the time to end a browser that is starting, less than Docker's grace period. */
const MAX_DRAIN_MS = 25_000;

let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const logFile =
  config.STATE_DIR && new LogFile(join(config.STATE_DIR, "logs", `${config.INSTANCE_NAME}.log`));
const log = pino(
  {},
  multistream([{ stream: destination(1) }, ...(logFile ? [{ stream: logFile }] : [])]),
);
// Written by the Dockerfile.
const commit = await readFile(new URL("../COMMIT", import.meta.url), "utf8").catch(() => "");
log.info({ commit: commit.trim() || "unknown" }, "Starting");
// Node.js still stops with an error after this.
process.on("uncaughtExceptionMonitor", (error) => log.fatal({ err: error }, "Crashed"));

const runner = await dockerRunner(config);
const store = config.STATE_DIR
  ? new SqliteSessionStore(config.STATE_DIR, config.INSTANCE_NAME, (error) =>
      log.error({ err: error }, "Could not write the sessions to disk"),
    )
  : undefined;
const usedTokens = new SqliteUsedTokens(store?.path);
const sessions = new SessionManager(runner, config, log, store);
const authenticate = apiKeyAuthenticator(config.API_KEY);
const chrome = new ChromeWatch(runner, log);
const disk = new DiskWatch(runner, sessions, config.BROWSER_DISK_MB, log);
const app = await buildApp({ sessions, authenticate, chrome, loggerInstance: log });
const tools = await BrowserTools.create({
  sessions,
  log,
  dashboardUrl: config.PUBLIC_URL,
  allowScripts: config.MCP_ALLOW_SCRIPTS,
  allowTyping: config.CHAT_TYPING,
  signing: await SigningKeys.open(config.STATE_DIR),
});
const mcp = await buildMcpApp({
  tools,
  oauth: new OAuthServer(config.API_KEY, Date.now, usedTokens),
  authenticate,
  publicUrl: config.MCP_PUBLIC_URL,
  loggerInstance: log,
});

const requests = new OpenRequests([app.server, mcp.server]);

/** Docker sends this before it replaces the container. The browsers stay open for the next one. */
async function handOver(): Promise<void> {
  chrome.stop();
  disk.stop();
  sessions.refuseNew();
  tools.close();
  await requests.answered(MAX_DRAIN_MS);
  await Promise.all([app.close(), mcp.close()]);
  await sessions.handOver();
}

/** Ctrl+C, or stop.sh. */
async function endEverything(): Promise<void> {
  chrome.stop();
  disk.stop();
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
      usedTokens.close();
      process.exit(0);
    } catch (error) {
      log.error(error);
      process.exit(1);
    }
  });
}

try {
  await sessions.start();
  chrome.start();
  disk.start();
  await app.listen({ host: config.HOST, port: config.PORT });
  await mcp.listen({ host: config.HOST, port: config.MCP_PORT });
} catch (error) {
  log.error(error);
  process.exit(1);
}
