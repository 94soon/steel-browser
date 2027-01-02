import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type CDPSession } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { CommandResult } from "../../modules/commands/commands.schema.js";
import { pdf } from "../pdf/fixtures.js";
import { CommandEngine } from "./engine.js";

const SESSION = "s1";

interface Result {
  ok: boolean;
  error?: { code: string; reason?: string; message: string };
  downloads?: { id: string; file: string }[];
  [field: string]: unknown;
}

const LINKS = `<!doctype html><title>Links</title>
  <a href="/report">Get report</a>
  <a href="/bill.pdf">Bill</a>
  <a href="/bill.pdf" target="_blank">Bill in a new tab</a>
  <a href="/late.pdf" target="_blank">Late</a>`;

describe("downloads", () => {
  let server: Server;
  let base: string;
  let browser: Browser;
  let events: CDPSession;
  let folder: string;
  let downloads: string;
  let engine: CommandEngine;
  /** What /bill.pdf says. */
  let bill: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const send = (type: string, body: string | Buffer, headers = {}) =>
        response.writeHead(200, { "content-type": type, ...headers }).end(body);
      switch (request.url) {
        case "/":
          return send("text/html", LINKS);
        case "/bill.pdf":
          return send("application/pdf", pdf([[bill], ["Page two"]]));
        case "/papers/1706.03762":
          // Like arXiv, the address doesn't say that it is a PDF.
          return send("application/pdf", pdf([["Attention"]]));
        case "/late.pdf":
          setTimeout(() => send("application/pdf", pdf([["Late"]])), 1500);
          return;
        case "/slow.pdf":
          response.writeHead(200, { "content-type": "application/pdf" }).write("%PDF-1.4\n");
          setTimeout(() => response.end(pdf([["Slow"]]).subarray(9)), 1000);
          return;
        case "/report":
          return send("application/octet-stream", "hello", {
            "content-disposition": "attachment; filename=report.txt",
          });
        default:
          return response.writeHead(204).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    folder = await mkdtemp(join(tmpdir(), "steel-downloads-"));
    downloads = join(folder, "files");
    // The same setting as CDPService gives every session.
    await mkdir(join(folder, "profile", "Default"), { recursive: true });
    await writeFile(
      join(folder, "profile", "Default", "Preferences"),
      JSON.stringify({ plugins: { always_open_pdf_externally: true } }),
    );
    browser = await puppeteer.launch({
      executablePath: process.env.CHROME_EXECUTABLE_PATH,
      headless: true,
      userDataDir: join(folder, "profile"),
      args: ["--no-sandbox"],
    });
    events = await browser.target().createCDPSession();
    await events.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: downloads,
      eventsEnabled: true,
    });
  });

  afterAll(async () => {
    await browser?.close();
    server?.close();
    await rm(folder, { recursive: true, force: true });
  });

  beforeEach(async () => {
    bill = "Total 1,234";
    const previous = await browser.pages();
    await browser.newPage();
    await Promise.all(previous.map((page) => page.close()));
    engine = new CommandEngine({
      browser: () => browser,
      waitForPageSetup: async () => undefined,
      endSession: async () => undefined,
      filesRoot: () => downloads,
      downloadEvents: () => events,
      released: () => false,
      quickActionsDone: async () => undefined,
    });
    engine.prepare(SESSION);
    engine.browserReady();
  });

  afterEach(() => engine.sessionEnded());

  async function run(...commands: object[]): Promise<Result[]> {
    const { status, body } = await engine.handle({ sessionId: SESSION, body: { commands } });
    expect(status, JSON.stringify(body)).toBe(200);
    for (const result of body.results as Result[]) {
      expect(CommandResult.safeParse(result).error, JSON.stringify(result)).toBeUndefined();
    }
    return body.results as Result[];
  }

  const open = (path: string) => ({ command: "navigate", url: base + path });
  const click = (text: string) => ({ command: "click", target: { text, exact: true } });
  const read = (options = {}) => ({ command: "read_pdf", ...options });

  test("wait returns each finished download once", async () => {
    const wait = { command: "wait", download: true };
    const [, , first, none] = await run(open("/"), click("Get report"), wait, {
      ...wait,
      timeout: 300,
    });
    expect(first).toMatchObject({ ok: true, waited: "download", file: "report.txt", bytes: 5 });
    expect(await readFile(join(downloads, "report.txt"), "utf8")).toBe("hello");
    expect(none).toMatchObject({ ok: false, error: { code: "timeout" } });
    const [, second] = await run(click("Get report"), wait);
    expect(second).toMatchObject({ ok: true, file: "report.txt" });
  });

  test("navigate to a PDF succeeds, keeps the page, and the text can be read", async () => {
    const [, opened, text] = await run(open("/"), open("/papers/1706.03762"), read());
    const [download] = opened!.downloads!;
    expect(opened).toMatchObject({ ok: true, url: `${base}/` });
    // Chrome leaves the name as it is, so it doesn't tell that this is a PDF.
    expect(download!.file).toBe("1706.03762");
    expect(text).toMatchObject({
      ok: true,
      effect: "none",
      download: download!.id,
      value: "[Page 1]\nAttention",
      pages: 1,
      hasText: true,
    });
  });

  test("a new tab and clicks say which file they downloaded", async () => {
    const [opened] = await run({ command: "tab", action: "new", url: `${base}/bill.pdf` });
    expect(opened).toMatchObject({ ok: true, downloads: [{ file: "bill.pdf" }] });
    for (const link of ["Bill", "Bill in a new tab"]) {
      const tab = opened!.tab as string;
      const [, clicked, text] = await run(
        { ...open("/"), tab },
        { ...click(link), tab },
        read({ page: 2 }),
      );
      expect(clicked, link).toMatchObject({ ok: true, downloads: [{ file: "bill.pdf" }] });
      expect(text, link).toMatchObject({
        download: clicked!.downloads![0]!.id,
        value: "[Page 2]\nPage two",
      });
    }
  });

  test("waits for a PDF that is still downloading", async () => {
    const [, text] = await run(open("/slow.pdf"), read());
    expect(text).toMatchObject({ ok: true, value: "[Page 1]\nSlow" });
  });

  test("waits for a new tab that the site has not answered yet", async () => {
    const [, , , text] = await run(open("/bill.pdf"), open("/"), click("Late"), read());
    expect(text).toMatchObject({ ok: true, file: "late.pdf", value: "[Page 1]\nLate" });
  });

  test("reads an earlier PDF by its id, but not one that a later file replaced", async () => {
    const [paper, first] = await run(open("/papers/1706.03762"), open("/bill.pdf"));
    bill = "Total 5,678";
    const [, latest, earlier, replaced] = await run(
      open("/bill.pdf"),
      read(),
      read({ file: paper!.downloads![0]!.id }),
    ).then(async (results) => [
      ...results,
      // An execution stops at a command that fails, so this one goes alone.
      ...(await run(read({ file: first!.downloads![0]!.id }))),
    ]);
    expect(latest!.value).toContain("Total 5,678");
    expect(earlier!.value).toContain("Attention");
    expect(replaced).toMatchObject({
      ok: false,
      error: { code: "download_failed", reason: "replaced" },
    });
  });

  test("says why there is nothing to read", async () => {
    const [nothing] = await run(read());
    expect(nothing).toMatchObject({
      error: { code: "invalid_argument", reason: "no_download" },
    });
    const [report] = await run(open("/report"));
    const [other] = await run(read({ file: report!.downloads![0]!.id }));
    expect(other).toMatchObject({ error: { code: "pdf_unreadable", reason: "invalid" } });
    const [empty] = await run(open("/nothing"));
    expect(empty).toMatchObject({ ok: false, error: { code: "navigation_failed" } });
  });
});
