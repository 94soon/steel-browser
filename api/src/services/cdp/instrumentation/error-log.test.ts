import { TargetType } from "puppeteer-core";
import { beforeEach, describe, expect, it } from "vitest";
import { BrowserEventType } from "../../../types/enums.js";
import { ErrorLog } from "./error-log.js";
import type { BrowserEventUnion, ConsoleEvent, ErrorEvent, ResponseEvent } from "./types.js";

const base = { timestamp: "2027-01-03T00:00:00.000Z", pageId: "p1", targetType: TargetType.PAGE };
const logged = (text: string, level = "error"): ConsoleEvent => ({
  ...base,
  type: BrowserEventType.Console,
  console: { level, text },
});
const failed = (error: ErrorEvent["error"], type: ErrorEvent["type"]): ErrorEvent => ({
  ...base,
  type,
  error,
});
const answered = (status: number): ResponseEvent => ({
  ...base,
  type: BrowserEventType.Response,
  response: { status, method: "GET", url: "https://a.example/api?token=SECRET" },
});

let log: ErrorLog;
const add = (...events: BrowserEventUnion[]) => events.forEach((event) => log.add(event));
const recent = (limit = 100, cookies?: string[]) => log.recent(limit, cookies).errors;
const messages = () => recent().map(({ message }) => message);

beforeEach(() => {
  log = new ErrorLog();
});

describe("ErrorLog", () => {
  it("keeps errors only", () => {
    const { PageError, RequestFailed, Error: Crash } = BrowserEventType;
    add(
      logged("info", "log"),
      logged("careful", "warning"),
      logged("broken"),
      answered(200),
      answered(302),
      answered(404),
      failed({ message: "TypeError: x" }, PageError),
      failed({ message: "TypeError: x", stack: "a second report" }, PageError),
      failed(
        { message: "net::ERR_FAILED", method: "POST", url: "https://a.example/" },
        RequestFailed,
      ),
      failed({ message: "net::ERR_ABORTED", canceled: true }, RequestFailed),
      failed({ message: "Page crashed!", stack: "at x" }, Crash),
      { ...logged("extension page"), targetType: TargetType.BACKGROUND_PAGE },
      {
        type: BrowserEventType.Console,
        timestamp: base.timestamp,
        extensionId: "recorder",
        logLevel: "error",
        message: "extension",
      },
    );
    expect(recent().reverse()).toMatchObject([
      { kind: "console", message: "broken" },
      { kind: "request", status: 404, method: "GET", url: "https://a.example/api" },
      { kind: "exception", message: "TypeError: x" },
      { kind: "request", message: "net::ERR_FAILED", method: "POST" },
      { kind: "crash", message: "Page crashed!" },
    ]);
  });

  it("gives the newest first, and counts repeats as one", () => {
    add(logged("one"), logged("two"), logged("two"), logged("three"));
    expect(recent(2)).toMatchObject([
      { message: "three", count: 1 },
      { message: "two", count: 2 },
    ]);
    expect(log.recent(1).total).toBe(3);
  });

  it("keeps the newest 200", () => {
    for (let index = 0; index < 250; index++) add(logged(`error ${index}`));
    expect(log.recent(1)).toMatchObject({ total: 200, errors: [{ message: "error 249" }] });
  });

  it("names the page, without its query", () => {
    const url = "https://a.example/cart?user=SECRET";
    add({ ...base, type: BrowserEventType.Navigation, navigation: { url } }, logged("broken"));
    expect(recent()[0].page).toBe("https://a.example/cart");
  });

  it("names the address that was opened, and not the page before it", () => {
    const opened = answered(404);
    add({ ...opened, response: { ...opened.response, isPage: true } });
    add(
      failed(
        { message: "net::ERR_FAILED", url: "https://b.example/", isPage: true },
        BrowserEventType.RequestFailed,
      ),
    );
    expect(recent().map(({ page }) => page)).toEqual([
      "https://b.example/",
      "https://a.example/api",
    ]);
  });

  it("keeps the status of a request when someone typed the same number", () => {
    log.addTyped("404", false);
    add(answered(404));
    expect(messages()).toEqual(["HTTP 404"]);
  });

  it("hides text that was typed before or after the error", () => {
    log.addTyped("blue whale", false);
    add(logged("not found: blue whale, red panda"));
    log.addTyped("red panda", false);
    expect(messages()[0]).not.toMatch(/whale|panda/);
  });

  it("hides a secret also when its name was typed", () => {
    log.addTyped("token", false);
    add(logged("refused access_token=SECRET"));
    expect(messages()[0]).not.toContain("SECRET");
  });

  it("hides the values of cookies, but not ordinary words", () => {
    add(logged("theme dark, id correct-horse"));
    expect(recent(1, ["dark", "correct-horse"])[0].message).toBe("theme dark, id ••••••••");
  });

  it("shortens a long message only after secrets are hidden, and leaves out a huge one", () => {
    const typed = "blue whale ".repeat(90).trim();
    log.addTyped(typed, false);
    add(
      logged(`${"-".repeat(500)} ${typed}`),
      logged("- ".repeat(600)),
      logged("x".repeat(20_001)),
    );
    expect(messages()[0]).toBe("[A message of 20001 characters, left out.]");
    expect(messages()[1]).toMatch(/^(- ){500}… \[cut off\]$/);
    expect(messages()[2]).not.toContain("whale");
  });

  it("forgets everything when the session ends", () => {
    log.addTyped("blue whale", false);
    add(logged("broken"));
    log.clear();
    expect(log.recent(1)).toEqual({ errors: [], total: 0 });
    add(logged("blue whale"));
    expect(messages()).toEqual(["blue whale"]);
  });
});
