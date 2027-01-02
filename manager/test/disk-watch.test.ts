import { pino } from "pino";
import { expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { DiskWatch } from "../src/disk-watch.js";
import { SessionManager } from "../src/sessions.js";
import { FakeRunner } from "./fake-runner.js";

const MB = 1024 * 1024;

it("closes only the browser that wrote too much", async () => {
  const log = pino({ level: "silent" });
  const runner = new FakeRunner();
  const sessions = new SessionManager(runner, loadConfig({ API_KEY: "a-key-of-16-letters" }), log);
  const open = () => sessions.create({ ownerId: "local" }, {}, { via: "api" });
  const [greedy, other] = [await open(), await open()];
  const use = new Map([
    [greedy.id, 101 * MB],
    [other.id, 100 * MB],
    ["not-a-session", 101 * MB],
  ]);

  await new DiskWatch({ diskUse: async () => use }, sessions, 100, log).check();
  await expect.poll(() => greedy.stopped).toBe(true);
  expect(greedy).toMatchObject({ status: "failed", endReason: "disk_limit" });
  expect(other.status).toBe("live");
  await sessions.close();
});
