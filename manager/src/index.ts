import { readFile } from "node:fs/promises";
import { buildApp } from "./app.js";
import { apiKeyAuthenticator } from "./auth.js";
import { loadConfig, type Config } from "./config.js";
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
const app = await buildApp({
  sessions,
  authenticate: apiKeyAuthenticator(config.API_KEY),
  loggerInstance: log,
});

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${signal} received, ending all sessions`);
    try {
      await sessions.close();
      await app.close();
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
} catch (error) {
  log.error(error);
  process.exit(1);
}
