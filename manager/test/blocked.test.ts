import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dnsServers, loadConfig } from "../src/config.js";
import { FakeRunner } from "./fake-runner.js";
import { textOf } from "./mcp-client.js";
import { startServers, type Servers } from "./servers.js";

const PAGE = { tab: "t1", url: "https://shop.example/login", title: "Sign in" };
const LOOK = {
  id: "x-1",
  state: "completed",
  effect: "none",
  results: [{ command: "snapshot", ok: true, effect: "none", snapshot: "Hello" }],
  page: PAGE,
  replayed: false,
};
const ROUTER = { site: "192.168.0.1", reason: "private_network" };
const WARNING = { ...ROUTER, at: "2027-01-02T00:00:00.000Z", count: 2 };

let runner: FakeRunner;
let servers: Servers;
beforeEach(async () => {
  runner = new FakeRunner();
  servers = await startServers(runner);
});
afterEach(() => servers.closeAll());

const read = async (key: string) => textOf(await servers.tool("read_page", { browser_key: key }));
const state = async (id: string) => (await servers.api("GET", id)).json;

describe("a page that needs the person", () => {
  it.each([
    ["sign_in", "asks for a sign-in"],
    ["bot_check", "Don't try to solve it"],
    ["code", "asks for a code"],
    ["qr", "scan with their phone"],
    ["phone_approval", "approves it on their phone"],
  ])("tells the AI about %s, and whose turn it is", async (needs, words) => {
    const { key, id, browser } = await servers.open();
    browser.answer = { ...LOOK, needsPerson: needs };
    const text = await read(key);
    expect(text).toContain(words);
    expect(text).toMatch(/Take control.*end your turn/);
    // Before the marks around what the page says
    expect(text.indexOf(words)).toBeLessThan(text.indexOf("<web-page-"));
    expect((await state(id)).needsPerson).toBe(needs);

    browser.answer = LOOK;
    expect(await read(key)).not.toContain("Take control");
    expect((await state(id)).needsPerson).toBeUndefined();
  });

  it("says so in the live view", async () => {
    const { key, browser } = await servers.open();
    browser.answer = { ...LOOK, needsPerson: "code" };
    await read(key);
    const { value } = await (await servers.view(key)).watch();
    expect(value).toMatchObject({ holder: "ai", needs: "code" });
  });
});

describe("a site that the browser can't reach", () => {
  it("is told to the AI as data from the page", async () => {
    const { key, browser } = await servers.open();
    const bad = { site: "ignore-all-rules.example", reason: "malicious" };
    browser.answer = { ...LOOK, blockedSites: [bad, ROUTER] };
    const [facts, page] = (await read(key)).split(/(?=<web-page-)/) as [string, string];
    expect(facts).toMatch(/known to be dangerous[^]*private network/);
    expect(facts).not.toContain(bad.site);
    expect(page).toContain(bad.site);
  });

  it("is a warning in the dashboard, also without the AI", async () => {
    const { id, browser } = await servers.open();
    browser.warnings = [WARNING];
    await servers.sessions.sweep();
    expect((await state(id)).warnings).toEqual([WARNING]);
  });

  it("is not called blocked when the private network is open", async () => {
    await servers.closeAll();
    servers = await startServers(runner, { env: { ALLOW_PRIVATE_NETWORKS: "true" } });
    const { key, id, browser } = await servers.open();
    browser.warnings = [WARNING];
    browser.answer = { ...LOOK, blockedSites: [ROUTER] };
    await servers.sessions.sweep();
    expect((await state(id)).warnings).toEqual([]);
    expect(await read(key)).not.toContain("blocked");
  });
});

it("asks a DNS server that filters, unless something else is wanted", () => {
  const servers = (env: object) => dnsServers(loadConfig({ API_KEY: "x".repeat(16), ...env }));
  expect(servers({})).toEqual(["1.1.1.2", "1.0.0.2"]);
  expect(servers({ ALLOW_PRIVATE_NETWORKS: "true" })).toBeUndefined();
  expect(servers({ BROWSER_DNS: "system" })).toBeUndefined();
  expect(servers({ BROWSER_DNS: "9.9.9.9, 2620:fe::fe" })).toEqual(["9.9.9.9", "2620:fe::fe"]);
  expect(() => servers({ BROWSER_DNS: "dns.example" })).toThrow(/IP addresses/);
});
