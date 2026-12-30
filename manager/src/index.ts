import { readFile } from "node:fs/promises";
import { buildApp } from "./app.js";
import { apiKeyAuthenticator } from "./auth.js";
import { loadConfig, type Config } from "./config.js";
import { buildMcpApp } from "./mcp/app.js";
import { OAuthServer } from "./mcp/oauth.js";
import { BrowserTools } from "./mcp/tools.js";
import { DockerRunner } from "./runners/docker.js";
import { SessionManager } from "./sessions.js";
import { pino } from "pino";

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
const sessions = new SessionManager(runner, config, log);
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

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${signal} received, ending all sessions`);
    try {
      tools.close();
      await sessions.close();
      await Promise.all([app.close(), mcp.close()]);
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
