import http from "node:http";
import type {
  BrowserEndpoints,
  BrowserInstance,
  BrowserOutput,
  BrowserRunner,
  BrowserSpec,
  ChromeSource,
  DiskSource,
} from "./runner.js";

const API_PORT = 3000;
const CDP_PORT = 9223;
const STOP_GRACE_SECONDS = 10;
/** How much longer than its session a browser may run before it stops by itself. */
const LIFETIME_MARGIN_SECONDS = 300;
const OUTPUT_LINES = 200;
const LABEL = "dev.steel-browser.manager";
const SESSION_LABEL = `${LABEL}.session`;
const CHROME_LABEL = `${LABEL}.chrome`;
const METADATA_LABEL = `${LABEL}.metadata`;

/**
 * Keeps a browser away from the home or office network, the host, the manager and cloud metadata
 * services. DNS stays open because the resolver is usually the router. Replies stay open so that
 * the manager can connect in.
 */
const FIREWALL_SCRIPT = `set -e
apply() {
  "$1" -A OUTPUT -o lo -j ACCEPT
  "$1" -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  "$1" -A OUTPUT -p udp --dport 53 -j ACCEPT
  "$1" -A OUTPUT -p tcp --dport 53 -j ACCEPT
  for range in $2; do "$1" -A OUTPUT -d "$range" -j REJECT; done
}
apply iptables "0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 240.0.0.0/4"
if [ -e /proc/net/if_inet6 ]; then apply ip6tables "fc00::/7 fe80::/10 ff00::/8"; fi`;

export interface DockerRunnerOptions {
  socketPath: string;
  image: string;
  memoryMb: number;
  instanceName: string;
  /** Seccomp rules that let Chrome build its sandbox. Leave out to run Chrome without one. */
  sandboxProfile?: string;
  /** An image with iptables, used to block private networks. Leave out to allow them. */
  firewallImage?: string;
  /** Left out, the browsers ask the same DNS servers as this computer. */
  dns?: string[];
  /** The manager's own container, when it runs in one. */
  selfContainer?: string;
}

interface ContainerDetails {
  State: {
    Running: boolean;
    Paused: boolean;
    Status: string;
    ExitCode: number;
    OOMKilled: boolean;
  };
  Config: { Labels: Record<string, string> };
  NetworkSettings: { Ports: Record<string, { HostIp: string; HostPort: string }[] | null> };
}

class DockerError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(`Docker: ${message}`);
  }
}

/**
 * Docker sends both outputs as one stream of blocks. Each has a header of 8 bytes: the output in
 * the first one, and the length in the last four.
 */
export function splitOutput(stream: Buffer): BrowserOutput {
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  for (let at = 0; at + 8 <= stream.length; ) {
    const end = at + 8 + stream.readUInt32BE(at + 4);
    output[stream[at] === 2 ? "stderr" : "stdout"].push(stream.subarray(at + 8, end));
    at = end;
  }
  return {
    stdout: Buffer.concat(output.stdout).toString(),
    stderr: Buffer.concat(output.stderr).toString(),
  };
}

/** One container and one private network per session, so sessions can't reach each other. */
export class DockerRunner implements BrowserRunner, ChromeSource, DiskSource {
  constructor(private readonly options: DockerRunnerOptions) {}

  async start(spec: BrowserSpec): Promise<BrowserEndpoints> {
    const name = this.name(spec.sessionId);
    const labels = { [LABEL]: this.options.instanceName, [SESSION_LABEL]: spec.sessionId };

    await this.request("POST", "/networks/create", {
      Name: name,
      Driver: "bridge",
      Labels: labels,
    });
    await this.connect(spec.sessionId);
    const loopback = [{ HostIp: "127.0.0.1", HostPort: "" }];
    await this.request("POST", `/containers/create?name=${name}`, {
      Image: this.options.image,
      // Chrome turns its sandbox off when it runs as root.
      User: "node",
      // The image's own entrypoint, with a time limit.
      Entrypoint: [
        "/usr/bin/tini",
        "--",
        "timeout",
        "--kill-after=10",
        String(Math.ceil(spec.maxLifetimeMs / 1000) + LIFETIME_MARGIN_SECONDS),
        "/app/api/entrypoint.sh",
      ],
      Env: Object.entries({
        ...spec.env,
        DISABLE_CHROME_SANDBOX: String(!this.options.sandboxProfile),
      }).map(([key, value]) => `${key}=${value}`),
      Labels: { ...labels, [METADATA_LABEL]: JSON.stringify(spec.metadata) },
      ExposedPorts: { [`${API_PORT}/tcp`]: {}, [`${CDP_PORT}/tcp`]: {} },
      HostConfig: {
        NetworkMode: name,
        Memory: this.options.memoryMb * 1024 * 1024,
        PidsLimit: 2048,
        ...(this.options.dns && { Dns: this.options.dns }),
        SecurityOpt: [
          "no-new-privileges",
          ...(this.options.sandboxProfile ? [`seccomp=${this.options.sandboxProfile}`] : []),
        ],
        CapDrop: ["ALL"],
        LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "2" } },
        PortBindings: this.options.selfContainer
          ? {}
          : { [`${API_PORT}/tcp`]: loopback, [`${CDP_PORT}/tcp`]: loopback },
      },
    });
    await this.request("POST", `/containers/${name}/start`);
    if (this.options.firewallImage) {
      await this.blockPrivateNetworks(name, labels, this.options.firewallImage);
    }

    const details = await this.request<ContainerDetails>("GET", `/containers/${name}/json`);
    return this.endpoints(name, details);
  }

  async connect(sessionId: string): Promise<void> {
    const { selfContainer } = this.options;
    if (!selfContainer) return;
    try {
      await this.request("POST", `/networks/${this.name(sessionId)}/connect`, {
        Container: selfContainer,
        // Docker publishes the manager's own port through its preferred network. If that moved
        // here, every open connection to the manager would drop. Docker before version 28
        // ignores this and prefers the first name in the alphabet, hence the name in compose.yml.
        EndpointConfig: { GwPriority: -1 },
      });
    } catch (error) {
      // A container that only restarted is still connected.
      const connected = error instanceof DockerError && /already exists/.test(error.message);
      if (!connected) throw error;
    }
  }

  /**
   * Sets the rules from a second container that shares the browser's network for a moment. The
   * browser's own container has no right to change them. If this fails, so does the session.
   */
  private async blockPrivateNetworks(
    browser: string,
    labels: Record<string, string>,
    image: string,
  ): Promise<void> {
    const name = `${browser}-firewall`;
    await this.request("POST", `/containers/create?name=${name}`, {
      Image: image,
      Entrypoint: ["sh", "-c", FIREWALL_SCRIPT],
      Cmd: [],
      User: "0",
      Tty: true,
      Labels: labels,
      HostConfig: {
        NetworkMode: `container:${browser}`,
        CapDrop: ["ALL"],
        CapAdd: ["NET_ADMIN", "NET_RAW"],
      },
    });
    await this.request("POST", `/containers/${name}/start`);
    const { StatusCode } = await this.request<{ StatusCode: number }>(
      "POST",
      `/containers/${name}/wait`,
    );
    if (StatusCode !== 0) {
      throw new Error(`Could not block private networks (iptables exit code ${StatusCode})`);
    }
    await this.request("DELETE", `/containers/${name}?force=1`, undefined, [404, 409]);
  }

  /** Labels of a running container can't change, so an empty volume serves as the mark. */
  async markRevoked(sessionId: string): Promise<void> {
    await this.request("POST", "/volumes/create", {
      Name: this.revokedMark(sessionId),
      Labels: { [LABEL]: this.options.instanceName, [SESSION_LABEL]: sessionId },
    });
  }

  async unmarkRevoked(sessionId: string): Promise<void> {
    await this.request("DELETE", `/volumes/${this.revokedMark(sessionId)}`, undefined, [404]);
  }

  async pause(sessionId: string): Promise<void> {
    await this.request("POST", `/containers/${this.name(sessionId)}/pause`);
  }

  async unpause(sessionId: string): Promise<void> {
    // 409 and 500 are how Docker says that the container isn't paused.
    const allowed = [409, 500];
    await this.request("POST", `/containers/${this.name(sessionId)}/unpause`, undefined, allowed);
  }

  async lastOutput(sessionId: string): Promise<BrowserOutput> {
    const path = `/containers/${this.name(sessionId)}/logs?stdout=1&stderr=1&tail=${OUTPUT_LINES}`;
    const { status, body } = await this.send("GET", path);
    if (status === 404) return { stdout: "", stderr: "" };
    if (status >= 300) throw new DockerError(status, `HTTP ${status}`);
    return splitOutput(body);
  }

  async stop(sessionId: string): Promise<void> {
    const name = this.name(sessionId);
    // A paused one would not notice that it has to stop.
    await this.request("POST", `/containers/${name}/unpause`, undefined, [404, 409, 500]);
    await this.request("DELETE", `/containers/${name}-firewall?force=1`, undefined, [404, 409]);
    // 304: already stopped. 404: already gone. 409: another call is removing it.
    await this.request(
      "POST",
      `/containers/${name}/stop?t=${STOP_GRACE_SECONDS}`,
      undefined,
      [304, 404],
    );
    await this.request("DELETE", `/containers/${name}?force=1&v=1`, undefined, [404, 409]);
    await this.unmarkRevoked(sessionId);
    if (this.options.selfContainer) {
      await this.request(
        "POST",
        `/networks/${name}/disconnect`,
        { Container: this.options.selfContainer, Force: true },
        // 403 and 500 are how Docker says that the container isn't connected.
        [403, 404, 500],
      );
    }
    await this.request("DELETE", `/networks/${name}`, undefined, [404]);
  }

  async list(): Promise<BrowserInstance[]> {
    const filters = encodeURIComponent(
      JSON.stringify({ label: [`${LABEL}=${this.options.instanceName}`] }),
    );
    const [containers, networks, { Volumes: marks }] = await Promise.all([
      this.request<{ Labels: Record<string, string> }[]>(
        "GET",
        `/containers/json?all=1&filters=${filters}`,
      ),
      this.request<{ Labels: Record<string, string> }[]>("GET", `/networks?filters=${filters}`),
      this.request<{ Volumes: { Labels: Record<string, string> }[] | null }>(
        "GET",
        `/volumes?filters=${filters}`,
      ),
    ]);
    const idsOf = (entries: { Labels: Record<string, string> }[]) =>
      entries.flatMap((entry) => entry.Labels[SESSION_LABEL] ?? []);
    const revoked = new Set(idsOf(marks ?? []));
    // A start that was cut short can leave a network without a container.
    const sessionIds = new Set([...idsOf(containers), ...idsOf(networks), ...revoked]);
    return Promise.all(
      [...sessionIds].map(async (sessionId) => ({
        ...(await this.inspect(sessionId)),
        revoked: revoked.has(sessionId),
      })),
    );
  }

  async diskUse(): Promise<Map<string, number>> {
    const filters = encodeURIComponent(
      JSON.stringify({ label: [`${LABEL}=${this.options.instanceName}`] }),
    );
    const containers = await this.request<{ Labels: Record<string, string>; SizeRw?: number }[]>(
      "GET",
      `/containers/json?size=1&filters=${filters}`,
    );
    return new Map(
      containers.map(({ Labels, SizeRw = 0 }) => [Labels[SESSION_LABEL] ?? "", SizeRw]),
    );
  }

  async installedChrome(): Promise<string> {
    return this.chromeVersion("installed", "none", "chromium --version");
  }

  async newestChrome(): Promise<string> {
    // The same sources that an update installs from, so this never promises one too early.
    const script = "apt-get update -qq && apt-cache policy chromium | grep Candidate";
    return this.chromeVersion("newest", "bridge", script);
  }

  /** Runs a script in the browser image for a moment, and reads the version that it prints. */
  private async chromeVersion(kind: string, network: string, script: string): Promise<string> {
    const name = `steel-chrome-${kind}-${this.options.instanceName}`;
    const remove = () =>
      this.request("DELETE", `/containers/${name}?force=1&v=1`, undefined, [404, 409]);
    await remove();
    await this.request("POST", `/containers/create?name=${name}`, {
      Image: this.options.image,
      Entrypoint: ["sh", "-c", script],
      Cmd: [],
      User: "0",
      Tty: true,
      // Not LABEL, because it belongs to no session.
      Labels: { [CHROME_LABEL]: this.options.instanceName },
      HostConfig: { NetworkMode: network, Memory: 512 * 1024 * 1024 },
    });
    try {
      await this.request("POST", `/containers/${name}/start`);
      const { StatusCode } = await this.request<{ StatusCode: number }>(
        "POST",
        `/containers/${name}/wait`,
      );
      const output = await this.request<string>("GET", `/containers/${name}/logs?stdout=1`);
      const version = /(?:Chromium|Candidate:) (\d[\d.]+)/.exec(output)?.[1];
      if (StatusCode !== 0 || !version) {
        throw new Error(`Could not read the ${kind} Chrome. ${String(output).trim().slice(-300)}`);
      }
      return version;
    } finally {
      await remove();
    }
  }

  async imageId(): Promise<string> {
    const { Id } = await this.request<{ Id: string }>(
      "GET",
      `/images/${encodeURIComponent(this.options.image)}/json`,
    );
    return Id;
  }

  private async inspect(sessionId: string): Promise<Omit<BrowserInstance, "revoked">> {
    const name = this.name(sessionId);
    const details = await this.request<ContainerDetails | undefined>(
      "GET",
      `/containers/${name}/json`,
      undefined,
      [404],
    );
    if (!details?.State) {
      return { sessionId, metadata: {}, exit: "The browser container is gone" };
    }
    const metadata = JSON.parse(details.Config.Labels[METADATA_LABEL] ?? "{}");
    if (details.State.Running) {
      const { Paused: paused } = details.State;
      return { sessionId, metadata, paused, endpoints: this.endpoints(name, details) };
    }
    if (details.State.Status === "created") {
      return { sessionId, metadata, exit: "The browser container has not started" };
    }
    const exit = details.State.OOMKilled
      ? `The browser ran out of memory (limit ${this.options.memoryMb} MB)`
      : `The browser container stopped with exit code ${details.State.ExitCode}`;
    return { sessionId, metadata, exit };
  }

  private endpoints(name: string, details: ContainerDetails): BrowserEndpoints {
    if (this.options.selfContainer) {
      return { api: { host: name, port: API_PORT }, cdp: { host: name, port: CDP_PORT } };
    }
    const published = (port: number) => {
      const binding = details.NetworkSettings.Ports[`${port}/tcp`]?.[0];
      // The container can stop right after it starts, and then it has no ports. Port 0 makes
      // the readiness check fail until the caller notices the exit.
      return { host: "127.0.0.1", port: Number(binding?.HostPort ?? 0) };
    };
    return { api: published(API_PORT), cdp: published(CDP_PORT) };
  }

  private name(sessionId: string): string {
    return `steel-session-${this.options.instanceName}-${sessionId}`;
  }

  private revokedMark(sessionId: string): string {
    return `${this.name(sessionId)}-revoked`;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    allowedStatuses: number[] = [],
  ): Promise<T> {
    const answer = await this.send(method, path, body);
    const text = answer.body.toString();
    let parsed: any;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // Logs are plain text.
      parsed = text;
    }
    const { status } = answer;
    if (status < 300 || allowedStatuses.includes(status)) return parsed;
    throw new DockerError(status, parsed?.message ?? `HTTP ${status}`);
  }

  private send(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const request = http.request(
        {
          socketPath: this.options.socketPath,
          method,
          path,
          headers: payload
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
            : {},
          timeout: 60_000,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("error", reject);
          response.on("end", () =>
            resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }),
          );
        },
      );
      request.on("timeout", () => request.destroy(new Error("Docker did not answer in time")));
      request.on("error", (error: NodeJS.ErrnoException) =>
        reject(
          error.code === "ENOENT" || error.code === "ECONNREFUSED" || error.code === "EACCES"
            ? new Error(`Can't reach Docker at ${this.options.socketPath}. Is it running?`)
            : error,
        ),
      );
      request.end(payload);
    });
  }
}
