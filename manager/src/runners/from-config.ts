import { readFile } from "node:fs/promises";
import { dnsServers, type Config } from "../config.js";
import { DockerRunner } from "./docker.js";

export async function dockerRunner(config: Config): Promise<DockerRunner> {
  const sandboxProfile = new URL("../../seccomp/browser.json", import.meta.url);
  return new DockerRunner({
    socketPath: config.DOCKER_SOCKET,
    image: config.BROWSER_IMAGE,
    memoryMb: config.BROWSER_MEMORY_MB,
    instanceName: config.INSTANCE_NAME,
    sandboxProfile: config.CHROME_SANDBOX ? await readFile(sandboxProfile, "utf8") : undefined,
    firewallImage: config.ALLOW_PRIVATE_NETWORKS ? undefined : config.FIREWALL_IMAGE,
    dns: dnsServers(config),
    selfContainer: config.MANAGER_IN_DOCKER ? config.MANAGER_CONTAINER : undefined,
  });
}
