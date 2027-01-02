import { pino } from "pino";
import { beforeEach, expect, it } from "vitest";
import { ChromeWatch } from "../src/chrome-watch.js";

const HOUR = 60 * 60_000;
let source: { image: string; newest: string; looks: number; offline: boolean };
let watch: ChromeWatch;

beforeEach(() => {
  source = { image: "1", newest: "157.0", looks: 0, offline: false };
  watch = new ChromeWatch(
    {
      imageId: async () => source.image,
      installedChrome: async () => (source.image === "1" ? "156.0" : "157.0"),
      newestChrome: async () => {
        source.looks += 1;
        if (source.offline) throw new Error("No internet");
        return source.newest;
      },
    },
    pino({ level: "silent" }),
  );
});

it("looks once a day", async () => {
  await watch.tick(0);
  expect(watch.versions).toEqual({ installed: "156.0", newest: "157.0" });
  source.newest = "158.0";
  await watch.tick(23 * HOUR);
  expect(source.looks).toBe(1);
  await watch.tick(24 * HOUR);
  expect(watch.versions?.newest).toBe("158.0");
});

it("notices at once that new browsers get another Chrome", async () => {
  await watch.tick(0);
  source.image = "2";
  await watch.tick(1);
  expect(watch.versions?.installed).toBe("157.0");
});

it("tries again after an hour without internet, and keeps what it knew", async () => {
  await watch.tick(0);
  source.offline = true;
  await watch.tick(24 * HOUR);
  await watch.tick(24.5 * HOUR);
  expect(source.looks).toBe(2);
  expect(watch.versions?.installed).toBe("156.0");
  source.offline = false;
  await watch.tick(25 * HOUR);
  expect(source.looks).toBe(3);
});
