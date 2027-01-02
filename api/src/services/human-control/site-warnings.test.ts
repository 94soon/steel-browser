import { expect, test } from "vitest";
import { SiteWarnings } from "./site-warnings.js";

const SITES: Record<string, string[]> = {
  "bad.test": ["0.0.0.0", "::"],
  "router.test": ["192.168.0.1"],
  "six.test": ["fd00::1"],
  "down.test": ["93.184.216.34"],
  "self.test": ["127.0.0.1"],
};

function warnings() {
  const asked: string[] = [];
  const sites = new SiteWarnings(async (host) => {
    asked.push(host);
    if (!SITES[host]) throw new Error("ENOTFOUND");
    return SITES[host];
  });
  return { sites, asked };
}
const short = (found: { site: string; reason: string }[]) =>
  found.map(({ site, reason }) => `${site} ${reason}`);

test("tells dangerous sites and the private network from sites that are only down", async () => {
  const { sites } = warnings();
  for (const url of [
    "https://bad.test/login?user=me",
    "http://router.test:8080/",
    "wss://six.test/",
    "http://10.1.2.3/admin",
    "http://[fe80::1]/",
    "https://down.test/",
    "https://unknown.test/",
    "http://self.test/",
    "chrome-extension://abc/x",
    "not an address",
  ]) {
    sites.failed(url);
  }
  expect(short(await sites.news()).sort()).toEqual([
    "10.1.2.3 private_network",
    "bad.test malicious",
    "fe80::1 private_network",
    "router.test private_network",
    "six.test private_network",
  ]);
  expect(JSON.stringify(sites.list())).not.toMatch(/login|user=me|admin/);
});

test("counts the same site once, and tells the AI once", async () => {
  const { sites, asked } = warnings();
  sites.failed("https://bad.test/1");
  sites.failed("https://bad.test/2");
  expect(await sites.news()).toHaveLength(1);
  sites.failed("https://bad.test/3");
  sites.failed("https://router.test/");
  expect(asked).toEqual(["bad.test", "router.test"]);
  await sites.news();
  expect(sites.list().map(({ site, count }) => [site, count])).toEqual([
    ["router.test", 1],
    ["bad.test", 2],
  ]);
});

test("keeps what happened with a person from the AI, and nothing for the next session", async () => {
  const { sites } = warnings();
  sites.failed("http://10.0.0.1/");
  await sites.news();
  sites.failed("http://10.0.0.1/");
  sites.forget();
  expect(await sites.news()).toEqual([]);
  expect(sites.list()).toHaveLength(1);

  sites.failed("https://bad.test/");
  sites.clear();
  await new Promise((resolve) => setImmediate(resolve));
  expect([sites.list(), await sites.news()]).toEqual([[], []]);
});

test("does not lose what it finds after the answer was sent", async () => {
  let found = (_: string[]) => {};
  const sites = new SiteWarnings(() => new Promise((resolve) => (found = resolve)));
  sites.failed("https://slow.test/");
  expect(await sites.news(1)).toEqual([]);
  found(["0.0.0.0"]);
  expect(await sites.news()).toHaveLength(1);

  // Unless it was the person who went there.
  sites.failed("https://private.test/");
  sites.forget();
  found(["10.0.0.1"]);
  expect(await sites.news()).toEqual([]);
  expect(sites.list()).toHaveLength(2);
});
