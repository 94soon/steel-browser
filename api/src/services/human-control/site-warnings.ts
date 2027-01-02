import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { within } from "../commands/results.js";

const MAX_WARNINGS = 50;
const MAX_LOOKUPS = 20;
/** An answer for the AI waits this long for a lookup. */
const LOOKUP_MS = 1000;
const KNOWN_MS = 60_000;

/** The same addresses as in the manager's firewall, except this container itself. */
const PRIVATE = new BlockList();
for (const range of [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
]) {
  const [address, bits] = range.split("/");
  PRIVATE.addSubnet(address!, Number(bits), "ipv4");
}
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");

export type WarningReason = "malicious" | "private_network";

/** Never a full address, because a path or a query can hold something private. */
export interface SiteWarning {
  /** When it happened last. */
  at: string;
  count: number;
  site: string;
  reason: WarningReason;
}

function reasonFor(addresses: string[]): WarningReason | undefined {
  // How a DNS server that filters says that a site is dangerous.
  if (addresses.some((address) => address === "0.0.0.0" || address === "::")) return "malicious";
  const isPrivate = addresses.some((address) =>
    PRIVATE.check(address, isIP(address) === 6 ? "ipv6" : "ipv4"),
  );
  return isPrivate ? "private_network" : undefined;
}

const resolveAll = async (host: string) =>
  (await lookup(host, { all: true })).map(({ address }) => address);

/** Finds out which failed requests went to a dangerous site or into the private network. */
export class SiteWarnings {
  private entries: SiteWarning[] = [];
  private untold: SiteWarning[] = [];
  private readonly known = new Map<string, { reason?: WarningReason; until: number }>();
  private readonly pending = new Map<string, Promise<void>>();
  private session = 0;
  /** Counts how often a person stopped using the browser. */
  private turn = 0;

  constructor(
    private readonly resolve: (host: string) => Promise<string[]> = resolveAll,
    private readonly now = Date.now,
  ) {}

  /** Call it for each request that failed. */
  failed(url: string | undefined): void {
    if (!url || !URL.canParse(url)) return;
    const { protocol, hostname } = new URL(url);
    if (!/^(https?|wss?):$/.test(protocol) || !hostname) return;
    const host = hostname.replace(/^\[|\]$/g, "");
    const known = this.known.get(host);
    if (known && known.until > this.now()) return this.warn(host, known.reason);
    // A page that tries many names must not keep the resolver busy.
    if (this.pending.has(host) || this.pending.size >= MAX_LOOKUPS) return;
    const { session, turn } = this;
    const looking = (isIP(host) ? Promise.resolve([host]) : this.resolve(host))
      .then(reasonFor, () => undefined)
      .then((reason) => {
        if (session !== this.session) return;
        this.pending.delete(host);
        if (this.known.size > 1000) this.known.clear();
        this.known.set(host, { reason, until: this.now() + KNOWN_MS });
        this.warn(host, reason, turn === this.turn);
      });
    this.pending.set(host, looking);
  }

  /** The newest first. */
  list(): SiteWarning[] {
    return [...this.entries].reverse();
  }

  /** What the AI was not told yet. Waits this long for the sites that are being looked up. */
  async news(waitMs = LOOKUP_MS): Promise<SiteWarning[]> {
    await within(Promise.all(this.pending.values()), waitMs);
    return this.untold.splice(0);
  }

  /** What happened while the person used the browser is not for the AI. */
  forget(): void {
    this.turn++;
    this.untold = [];
  }

  clear(): void {
    this.session++;
    this.entries = [];
    this.untold = [];
    this.known.clear();
    this.pending.clear();
  }

  private warn(site: string, reason: WarningReason | undefined, forAi = true): void {
    if (!reason) return;
    const at = new Date(this.now()).toISOString();
    const last = this.entries.find((entry) => entry.site === site && entry.reason === reason);
    if (last) {
      last.at = at;
      last.count++;
      this.entries = [...this.entries.filter((entry) => entry !== last), last];
    } else {
      this.entries.push({ at, count: 1, site, reason });
      if (this.entries.length > MAX_WARNINGS) this.entries.shift();
    }
    if (forAi && !this.untold.some((entry) => entry.site === site)) {
      this.untold.push({ at, count: 1, site, reason });
      if (this.untold.length > MAX_WARNINGS) this.untold.shift();
    }
  }
}
