import { hostname } from "node:os";
import { z } from "zod";

/** Cloudflare's servers for families, in the variant that only leaves out malware. */
const SAFE_DNS = "1.1.1.2,1.0.0.2";

const positiveInt = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const envSchema = z.object({
  API_KEY: z
    .string({ error: "API_KEY is required. Create one with: openssl rand -hex 32" })
    .min(16, "API_KEY must be at least 16 characters. Create one with: openssl rand -hex 32"),
  HOST: z.string().default("127.0.0.1"),
  PORT: positiveInt(3000),
  PUBLIC_URL: z.url({ protocol: /^https?$/ }).optional(),
  // The MCP server for AI apps. Only this port is meant to be opened to the internet.
  MCP_PORT: positiveInt(3001),
  // Its address when that is fixed. Without it, each request's own address is used.
  MCP_PUBLIC_URL: z
    .url({ protocol: /^https?$/ })
    .transform((url) => new URL(url).origin)
    .optional(),
  // Adds a tool that lets an AI run any JavaScript in a page.
  MCP_ALLOW_SCRIPTS: z.stringbool().default(false),
  // Lets a person type in the live view inside a chat. Off until that was tried in the real apps.
  CHAT_TYPING: z.stringbool().default(false),
  MAX_SESSIONS: positiveInt(3),
  SESSION_TIMEOUT_MS: positiveInt(30 * 60_000),
  MAX_SESSION_TIMEOUT_MS: positiveInt(24 * 60 * 60_000).pipe(
    // Longer delays overflow setTimeout.
    z.number().max(2 ** 31 - 1),
  ),
  // When a browser is paused because neither an AI nor a person uses it.
  IDLE_TIMEOUT_MS: positiveInt(15 * 60_000),
  // How long a browser stays paused before it closes. With 0, one that nobody uses closes at once.
  PAUSE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(0)
    .default(60 * 60_000),
  INSTANCE_NAME: z
    .string()
    // Longer names don't fit in a host name together with the session's ID.
    .regex(/^[a-z0-9][a-z0-9-]{0,11}$/, "Use at most 12 lowercase letters, digits and dashes.")
    .default("default"),
  BROWSER_IMAGE: z.string().default("steel-session-browser:local"),
  BROWSER_MEMORY_MB: positiveInt(2048),
  // A browser that writes more than this is closed.
  BROWSER_DISK_MB: positiveInt(5120),
  // Chrome's own sandbox, which keeps a malicious page away from the rest of the container.
  CHROME_SANDBOX: z.stringbool().default(true),
  // Lets browsers open addresses on the home or office network.
  ALLOW_PRIVATE_NETWORKS: z.stringbool().default(false),
  // The DNS servers of the browsers, separated by commas. Left out, they are Cloudflare's, which
  // don't answer for dangerous sites. "system" means those of this computer.
  BROWSER_DNS: z
    .string()
    .regex(/^(system|[\d.:a-f]+(\s*,\s*[\d.:a-f]+)*)$/i, "Use IP addresses, or the word system.")
    .optional(),
  FIREWALL_IMAGE: z.string().default("steel-session-manager:local"),
  DOCKER_SOCKET: z.string().default("/var/run/docker.sock"),
  // Where the list of sessions is kept, so that the next manager can go on with them. Without it,
  // a new manager still finds running browsers, but not when they were last used.
  STATE_DIR: z.string().optional(),
  // Set when the manager itself runs in a container. It then joins each session's network
  // instead of publishing the session's ports on the host.
  MANAGER_IN_DOCKER: z.stringbool().default(false),
  MANAGER_CONTAINER: z.string().default(hostname()),
});

export type Config = Omit<z.infer<typeof envSchema>, "PUBLIC_URL"> & { PUBLIC_URL: string };

/** Undefined for the DNS servers of this computer. */
export function dnsServers(
  config: Pick<Config, "BROWSER_DNS" | "ALLOW_PRIVATE_NETWORKS">,
): string[] | undefined {
  // Whoever opens the home network probably also uses names that only its router knows.
  const fallback = config.ALLOW_PRIVATE_NETWORKS ? "system" : SAFE_DNS;
  const servers = config.BROWSER_DNS ?? fallback;
  return servers === "system" ? undefined : servers.split(",").map((server) => server.trim());
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  // Compose passes unset variables as empty strings.
  const given = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  const parsed = envSchema.safeParse(given);
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("\n"),
    );
  }
  const config = parsed.data;
  if (config.SESSION_TIMEOUT_MS > config.MAX_SESSION_TIMEOUT_MS) {
    throw new Error("SESSION_TIMEOUT_MS can't be longer than MAX_SESSION_TIMEOUT_MS");
  }
  const publicUrl = config.PUBLIC_URL ?? `http://localhost:${config.PORT}`;
  return { ...config, PUBLIC_URL: publicUrl.replace(/\/+$/, "") };
}
