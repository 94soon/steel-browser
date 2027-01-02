import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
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
  <a href="/attached.pdf">Attached</a>
  <a href="/bill.pdf" target="_blank">Bill in a new tab</a>
  <a href="/late.pdf" target="_blank">Late</a>`;

const PASSWORD = "k7-open-sesame";

/** Pretends to be the viewer. */
const SIGN_IN = `<title>Sign in</title><script>
  const given = [];
  const pdfViewer = { ready: Promise.resolve(), locked: true, unlock: (it) => given.push(it) };
</script>`;

const EMBEDS_BLOB = `<!doctype html><script type="module">
  const file = await (await fetch("/bill.pdf")).blob();
  document.body.innerHTML = '<embed type="application/pdf">';
  document.querySelector("embed").src = URL.createObjectURL(file);
</script>`;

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
  let signedOut: boolean;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const send = (type: string, body: string | Buffer, headers = {}) =>
        response.writeHead(200, { "content-type": type, ...headers }).end(body);
      switch (request.url) {
        case "/":
          return send("text/html", LINKS);
        case "/bill.pdf":
          return send("application/pdf", pdf([[bill], ["Page two"]]));
        case "/attached.pdf":
          return send("application/pdf", pdf([["Attached"]]), {
            "content-disposition": "attachment",
          });
        case "/locked.pdf":
          if (signedOut) {
            return send("text/html", SIGN_IN);
          }
          return send("application/pdf", pdf([["Salary"]], { password: PASSWORD }));
        case "/embeds":
          return send("text/html", '<h1>Order</h1><iframe src="/papers/1706.03762"></iframe>');
        case "/moved":
          return response.writeHead(302, { location: "/papers/1706.03762" }).end();
        case "/embeds-moved":
          return send("text/html", '<iframe src="/moved"></iframe>');
        case "/embeds-blob":
          return send("text/html", EMBEDS_BLOB);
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
    signedOut = false;
    const previous = await browser.pages();
    await browser.newPage();
    await Promise.all(previous.map((page) => page.close()));
    engine = create(events);
  });

  function create(session: CDPSession) {
    const created = new CommandEngine({
      browser: () => browser,
      waitForPageSetup: async () => undefined,
      endSession: async () => undefined,
      filesRoot: () => downloads,
      downloadEvents: () => session,
      released: () => false,
      quickActionsDone: async () => undefined,
    });
    created.prepare(SESSION);
    created.browserReady();
    return created;
  }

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

  test("navigate to a PDF shows it at its address, and the text can be read", async () => {
    const [, opened, text] = await run(open("/"), open("/papers/1706.03762"), read());
    const [download] = opened!.downloads!;
    expect(opened).toMatchObject({ ok: true, url: `${base}/papers/1706.03762` });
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

  test("a shown PDF has its pages drawn, and can do nothing to the site", async () => {
    const [, , back, forward, seen] = await run(
      ...[open("/"), open("/bill.pdf"), { command: "back" }, { command: "forward" }],
      { command: "snapshot" },
    );
    expect(back).toMatchObject({ ok: true, url: `${base}/` });
    expect(forward).toMatchObject({ ok: true, url: `${base}/bill.pdf` });
    expect(seen!.snapshot).toContain("Page 2 of 2");
    const [page] = await browser.pages();
    expect(await page!.evaluate("origin")).toBe("null");
    expect(await page!.evaluate(`fetch("/").then(() => "reached", () => "blocked")`)).toBe(
      "blocked",
    );
    // Going back to it must not keep the tab from the site's other pages.
    expect((await run(open("/")))[0]).toMatchObject({ ok: true, url: `${base}/` });
  });

  test("a click waits for a download that Chrome reports late", async () => {
    const late = new EventEmitter();
    const names = ["Browser.downloadWillBegin", "Browser.downloadProgress"] as const;
    for (const name of names) {
      events.on(name, (event) => setTimeout(() => late.emit(name, event), 200));
    }
    engine.sessionEnded();
    engine = create(late as unknown as CDPSession);
    const [, clicked] = await run(open("/"), click("Bill"));
    expect(clicked).toMatchObject({ ok: true, downloads: [{ file: "bill.pdf" }] });
    names.forEach((name) => events.removeAllListeners(name));
  });

  test("a PDF that the site wants saved leaves the page as it is", async () => {
    const [, clicked, text] = await run(open("/"), click("Attached"), read());
    expect(clicked).toMatchObject({ ok: true, downloads: [{ file: "attached.pdf" }] });
    expect(text).toMatchObject({ value: "[Page 1]\nAttached" });
    expect((await browser.pages()).map((page) => page.url())).toEqual([`${base}/`]);
  });

  test("a PDF in a new tab gets a tab, and each tab is read on its own", async () => {
    const [, , bill] = await run(open("/"), click("Attached"), click("Bill in a new tab"));
    const [tab] = bill!.opened as string[];
    const [shown, other] = await run(read({ tab }), read({ tab: "t1" }));
    expect(shown!.value).toContain("Total 1,234");
    expect(other!.value).toContain("Attached");
  });

  test("the site answers again for a PDF on show, which stays if nothing replaces it", async () => {
    await run(open("/bill.pdf#page=2"));
    bill = "Total 5,678";
    const [reloaded, newer, , kept] = await run(
      ...[
        { command: "reload" },
        read(),
        open("/attached.pdf"),
        read({ picture: true, file: "f-2" }),
      ],
    );
    expect(reloaded).toMatchObject({ url: `${base}/bill.pdf`, downloads: [{ id: "f-2" }] });
    expect(newer!.value).toContain("Total 5,678");
    expect(kept).toMatchObject({ ok: true });
  });

  test("a page that takes the address of a PDF gets neither its place nor its password", async () => {
    await run(open("/locked.pdf"));
    const [page] = await browser.pages();
    await page!.type("input", PASSWORD);
    await page!.keyboard.press("Enter");
    await page!.waitForSelector("canvas");
    signedOut = true;
    await run({ command: "reload" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await page!.evaluate("document.title")).toBe("Sign in");
    expect(await page!.evaluate("given")).toEqual([]);
  });

  test("goes back within a page that took the address of a PDF", async () => {
    await run(open("/locked.pdf"));
    signedOut = true;
    await run({ command: "reload" });
    const [page] = await browser.pages();
    await page!.evaluate(`history.pushState(null, "", "#step")`);
    const [back, title] = await run({ command: "back" }, { command: "get", what: "title" });
    expect(back).toMatchObject({ ok: true, url: `${base}/locked.pdf` });
    expect(title!.value).toBe("Sign in");
  }, 15_000);

  test("goes back to a PDF that only the page had", async () => {
    await run(open("/embeds-blob"), { command: "wait", ms: 300 });
    const [page] = await browser.pages();
    await page!.evaluate(`location.href = document.querySelector("embed").src`);
    // The user can leave before the viewer has drawn anything.
    await page!.waitForSelector("header");
    const shown = page!.url();
    await run(open("/"));
    const before = await page!.evaluate("history.length");
    const [back, text] = await run({ command: "back" }, read());
    expect(back).toMatchObject({ ok: true, url: shown });
    expect(await page!.evaluate("history.length")).toBe(before);
    expect(text!.value).toContain("Total 1,234");
  });

  test("returns a page as a picture, whether a tab shows the PDF or not", async () => {
    const [, shown, , hidden] = await run(
      ...[open("/bill.pdf"), read({ picture: true, page: 2 })],
      ...[open("/"), read({ picture: true, file: "f-1" })],
    );
    for (const result of [shown, hidden]) {
      expect(result).toMatchObject({ ok: true, format: "webp", pages: 2 });
      const bytes = Buffer.from(result!.data as string, "base64");
      expect(bytes.subarray(8, 12).toString()).toBe("WEBP");
    }
    expect(await browser.pages()).toHaveLength(1);
    const [missing] = await run(read({ picture: true, file: "f-1", page: 3 }));
    expect(missing).toMatchObject({ error: { code: "pdf_unreadable", reason: "no_page" } });
  });

  test("reads a locked PDF once the user typed its password into the tab", async () => {
    await run(open("/locked.pdf"));
    for (const picture of [false, true]) {
      const [refused] = await run(read({ picture }));
      expect(refused).toMatchObject({ error: { code: "pdf_unreadable", reason: "password" } });
    }
    const [page] = await browser.pages();
    await page!.type("input", "wrong");
    await page!.keyboard.press("Enter");
    await page!.waitForFunction(`document.querySelector("p")?.textContent.includes("wrong")`);
    await page!.type("input", PASSWORD);
    await page!.keyboard.press("Enter");
    await page!.waitForSelector("canvas");
    await page!.reload();
    await page!.waitForSelector("canvas");
    const results = await run(read(), open("/"), read({ picture: true, file: "f-2" }));
    expect(results).toMatchObject([{ value: "[Page 1]\nSalary" }, { ok: true }, { ok: true }]);
    expect(JSON.stringify(results)).not.toContain(PASSWORD);
  });

  test.each([
    ["/embeds", "Attention"],
    ["/embeds-moved", "Attention"],
    ["/embeds-blob", "Total 1,234"],
  ])("reads the PDF inside %s, and leaves the page as it is", async (path, value) => {
    const [, , , text] = await run(
      ...[open("/late.pdf"), open(path), { command: "wait", ms: 300 }, read()],
    );
    expect(text!.value).toContain(value);
    expect((await browser.pages()).map((page) => page.url())).toEqual([base + path]);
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
