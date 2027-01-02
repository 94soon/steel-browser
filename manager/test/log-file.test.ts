import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { pino } from "pino";
import { loadConfig } from "../src/config.js";
import { lastWords } from "../src/last-words.js";
import { LogFile } from "../src/log-file.js";
import { splitOutput } from "../src/runners/docker.js";
import { SessionManager } from "../src/sessions.js";
import { FakeRunner } from "./fake-runner.js";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "log-"))));
afterEach(() => rmSync(dir, { recursive: true }));

test("goes on with the file of an earlier process, and drops the oldest of five", () => {
  const path = join(dir, "logs", "a.log");
  for (let index = 0; index < 8; index++) new LogFile(path, 10).write(`line ${index}\n`);
  expect(readdirSync(join(dir, "logs")).sort()).toEqual([
    "a.log",
    "a.log.1",
    "a.log.2",
    "a.log.3",
    "a.log.4",
  ]);
  expect(readFileSync(path, "utf8")).toBe("line 7\n");
  expect(readFileSync(`${path}.4`, "utf8")).toBe("line 3\n");
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test("does not throw when it can't write, and recovers", () => {
  const path = join(dir, "logs", "a.log");
  const file = new LogFile(path);
  rmSync(join(dir, "logs"), { recursive: true });
  file.write("lost\n");
  new LogFile(path);
  file.write("kept\n");
  expect(readFileSync(path, "utf8")).toBe("kept\n");
});

test("keeps warnings and crashes of a browser, but not what it was used for", () => {
  const line = (fields: object) => `${JSON.stringify(fields)}\n`;
  const words = lastWords({
    stdout:
      line({ level: 30, msg: "Request", request: { url: "http://a.test/?code=SECRET" } }) +
      "File saved: SECRET.pdf\n" +
      line({
        level: 50,
        msg: "Launch failed",
        err: { type: "Error", message: "at http://a.test/x?code=SECRET" },
      }),
    stderr:
      "FATAL ERROR: Reached heap limit\nproxy error for /a?token=SECRET token abcdefghijklmnopqrstuvwx12\n",
  });
  expect(words).toEqual([
    "Launch failed | Error | at http://a.test/x",
    "FATAL ERROR: Reached heap limit",
    "proxy error for /a token …",
  ]);
});

test("splits Docker's stream into its two outputs", () => {
  const block = (output: number, text: string) => {
    const header = Buffer.alloc(8);
    header[0] = output;
    header.writeUInt32BE(Buffer.byteLength(text), 4);
    return Buffer.concat([header, Buffer.from(text)]);
  };
  const stream = Buffer.concat([block(1, "한글"), block(2, "error"), block(1, " out")]);
  expect(splitOutput(stream)).toEqual({ stdout: "한글 out", stderr: "error" });
});

test("logs the last words of a browser that died, before its container is removed", async () => {
  const lines: any[] = [];
  const log = pino({}, { write: (line: string) => void lines.push(JSON.parse(line)) });
  const runner = new FakeRunner();
  runner.exitOnStart = "stopped with exit code 1";
  runner.output = { stdout: "", stderr: "FATAL ERROR" };
  const sessions = new SessionManager(runner, loadConfig({ API_KEY: "k".repeat(16) }), log);
  await expect(sessions.create({ ownerId: "a" }, {}, { via: "api" })).rejects.toThrow();
  expect(lines).toContainEqual(
    expect.objectContaining({ msg: "Last words of a browser", lines: ["FATAL ERROR"] }),
  );
  expect(runner.stopped).toHaveLength(1);
});
