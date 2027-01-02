import { createServer } from "node:http";
import { type AddressInfo } from "node:net";
import puppeteer, { type Page } from "puppeteer-core";
import { CdpCDPSession } from "puppeteer-core/internal/cdp/CDPSession.js";
import { describe, expect, test, vi } from "vitest";
import { CommandEngine } from "./engine.js";
import { PREPARE_EDIT } from "./forms.js";
import {
  describeWithChrome,
  useEngine,
  chrome,
  SESSION,
  refOf,
  sleep,
  port,
  base,
  other,
  browser,
  page,
  engine,
  host,
  outside,
  create,
  send,
  run,
  refused,
  engineDialogs,
  closeDialog,
  open,
  snapshot,
  click,
  press,
  tabWith,
  held,
  count,
  type Envelope,
  fake,
} from "./__tests__/engine-harness.js";

describeWithChrome("command engine: session", () => {
  useEngine();

  describe("session", () => {
    test("answers 410 for a session it does not hold", async () => {
      const response = await engine.handle({
        sessionId: "other",
        body: { commands: { command: "snapshot" } },
      });
      expect(response.status).toBe(410);
      expect(response.body).toMatchObject({ error: { code: "session_ended" } });
      const restarted = new CommandEngine(host);
      expect((await send({ commands: { command: "snapshot" } }, "key-6", restarted)).status).toBe(
        410,
      );
    });

    test("stops typing once the session release has begun", async () => {
      await open("/submit");
      const pending = send({
        commands: { command: "type", target: { label: "Name" }, text: "abc\n", delay: 200 },
      });
      await sleep(300);
      fake.releasing = true;
      expect((await pending).status).toBe(410);
      fake.releasing = false;
      expect(await page.title()).toBe("Submit");
    });

    test("stops running commands once the session release has begun", async () => {
      await open("/counter");
      const add = { command: "click", target: { role: "button", name: "Add" } };
      const pending = send({ commands: [{ command: "wait", ms: 500 }, add] });
      await sleep(100);
      fake.releasing = true;
      expect((await pending).status).toBe(410);
      fake.releasing = false;
      expect((await send({ commands: add })).status).toBe(410);
      expect(await count()).toBeUndefined();
    });

    test("answers 410 to a waiting request when the session ends", async () => {
      const pending = send({ commands: { command: "navigate", url: `${base}/slow?ms=1000` } });
      await sleep(100);
      engine.sessionEnded();
      expect((await pending).status).toBe(410);
      expect((await send({ commands: { command: "snapshot" } })).status).toBe(410);
    });

    test("starts over when a new session is prepared", async () => {
      const before = await open("/basic");
      engine.prepare("s3");
      engine.browserReady();
      const response = await engine.handle({
        sessionId: "s3",
        body: { commands: { command: "tab", action: "list" } },
      });
      expect(response.body).toMatchObject({
        results: [{ tabs: [{ url: `${base}/basic` }] }],
      });
      const listed = (response.body as unknown as Envelope).results[0].tabs as Array<{
        tab: string;
      }>;
      expect(listed[0].tab).not.toBe(before.page!.tab);
      expect((await send({ commands: { command: "snapshot" } })).status).toBe(410);
    });
  });

  describe("tabs", () => {
    test("opens, lists, and closes tabs", async () => {
      await open("/basic");
      const created = await run({ command: "tab", action: "new", url: `${base}/counter` });
      expect(created.results[0]).toMatchObject({ ok: true, effect: "applied", tab: "t2" });
      expect(created.page).toMatchObject({ tab: "t2", url: `${base}/counter`, title: "Counter" });
      const ambiguous = await run({ command: "snapshot" });
      expect(ambiguous.results[0]).toMatchObject({ ok: false, error: { code: "tab_required" } });
      const listed = await run({ command: "tab", action: "list" });
      expect(listed.results[0].tabs).toEqual([
        { tab: "t1", url: `${base}/basic`, title: "Basic" },
        { tab: "t2", url: `${base}/counter`, title: "Counter" },
      ]);
      expect(listed.page).toBeNull();
      const second = await run({ command: "snapshot", tab: "t2" });
      expect(second.results[0].snapshot).toContain('button "Add"');
      expect((await run({ command: "tab", action: "close", tab: "t2" })).results[0]).toMatchObject({
        ok: true,
        tab: "t2",
      });
      expect((await run({ command: "tab", action: "close" })).results[0]).toMatchObject({
        ok: false,
        error: { code: "invalid_argument", reason: "last_tab" },
      });
      expect((await run({ command: "snapshot", tab: "t2" })).results[0]).toMatchObject({
        ok: false,
        error: { code: "tab_not_found" },
      });
    });

    test("finds the tab from a ref", async () => {
      await open("/basic");
      const ref = refOf(await snapshot(), 'button "Save"');
      await run({ command: "tab", action: "new", url: `${base}/counter` });
      const clicked = await run({ command: "click", target: ref });
      expect(clicked).toMatchObject({ results: [{ ok: true }], page: { tab: "t1" } });
      expect(await page.title()).toBe("saved");
      expect((await run({ command: "click", target: ref, tab: "t2" })).results[0]).toMatchObject({
        ok: false,
        error: { code: "invalid_argument" },
      });
    });

    test("tracks tabs the page opens", async () => {
      await open("/opener");
      await run({ command: "click", target: refOf(await snapshot(), 'button "Open"') });
      let tabs: unknown;
      for (let attempt = 0; attempt < 20; attempt++) {
        tabs = (await run({ command: "tab", action: "list" })).results[0].tabs;
        if (JSON.stringify(tabs).includes(`${base}/basic`)) {
          break;
        }
        await sleep(100);
      }
      expect(tabs).toEqual([
        expect.objectContaining({ tab: "t1" }),
        expect.objectContaining({ tab: "t2", url: `${base}/basic` }),
      ]);
    });
    test("waits for a navigation that an input starts", async () => {
      await open("/nav");
      const text = await snapshot();
      const linked = await run([
        { command: "click", target: refOf(text, 'link "Slow link"') },
        { command: "snapshot" },
      ]);
      expect(linked.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(linked.results[0].loading).toBeUndefined();
      expect(linked.results[1].snapshot).toContain("Done");
      await open("/nav");
      const later = await run(
        { command: "click", target: { role: "button", name: "Later" } },
        { observe: { mode: "snapshot" } },
      );
      expect(later.observe?.snapshot).toContain("Done");
      await open("/nav");
      const hash = await run({ command: "click", target: { role: "link", name: "Hash" } });
      expect(hash.results[0]).toMatchObject({ ok: true });
      expect(hash.results[0].loading).toBeUndefined();
    });

    test("names the tabs that a command opens", async () => {
      await open("/openers");
      const home = (await run({ command: "get", what: "url" })).page!.tab;
      const seen = new Set([home]);
      for (const target of [
        { role: "button", name: "Script" },
        { role: "link", name: "Link" },
        { role: "button", name: "Script" },
        { role: "link", name: "Link" },
      ]) {
        const clicked = await run({ command: "click", target, tab: home });
        expect(clicked.results[0], JSON.stringify(clicked.results[0])).toMatchObject({
          ok: true,
          opened: [expect.stringMatching(/^t\d+$/)],
        });
        const [opened] = clicked.results[0].opened as string[];
        expect(seen.has(opened)).toBe(false);
        seen.add(opened);
        expect(await tabWith(target.role === "button" ? "/basic" : "/counter")).toBe(opened);
        await run({ command: "tab", action: "close", tab: opened });
      }
      const stayed = await run({
        command: "click",
        target: { role: "button", name: "Stay" },
        tab: home,
      });
      expect(stayed.results[0]).toMatchObject({ ok: true });
      expect(stayed.results[0].opened).toBeUndefined();
      const made = await run({ command: "tab", action: "new" });
      expect(made.results[0].opened).toBeUndefined();
    });

    test("returns from a navigation once the DOM is ready and the page still loads", async () => {
      const quick = create({ limits: { navigationTimeoutMs: 400 } });
      const slow = await run({ command: "navigate", url: `${base}/slow-load` }, {}, quick);
      expect(slow.execution).toMatchObject({ state: "completed", effect: "applied" });
      expect(slow.results[0]).toMatchObject({
        command: "navigate",
        ok: true,
        effect: "applied",
        url: `${base}/slow-load`,
        loading: true,
      });
      const read = await run(
        [
          { command: "get", what: "text", target: "p" },
          { command: "wait", load: "load", timeout: 5000 },
        ],
        {},
        quick,
      );
      expect(read.results).toMatchObject([{ ok: true, value: "Ready" }, { ok: true }]);
      const again = await run({ command: "reload" }, {}, quick);
      expect(again.results[0]).toMatchObject({ ok: true, effect: "applied", loading: true });
      await run({ command: "wait", load: "load", timeout: 5000 }, {}, quick);
      const made = await run(
        { command: "tab", action: "new", url: `${base}/slow-load` },
        {},
        quick,
      );
      expect(made.results[0]).toMatchObject({ ok: true, effect: "applied", loading: true });
      const fast = await run(
        { command: "navigate", url: `${base}/basic`, tab: made.results[0].tab },
        {},
        quick,
      );
      expect(fast.results[0]).toMatchObject({ ok: true });
      expect(fast.results[0].loading).toBeUndefined();
      quick.sessionEnded();
    });

    test("still fails a navigation whose page has not arrived in time", async () => {
      const quick = create({ limits: { navigationTimeoutMs: 300 } });
      const body = await run({ command: "navigate", url: `${base}/slow?ms=1500` }, {}, quick);
      expect(body.results[0]).toMatchObject({
        ok: false,
        effect: "unknown",
        error: { code: "timeout", reason: "navigation" },
      });
      expect(body.results[0].loading).toBeUndefined();
      quick.sessionEnded();
    });

    test("says the page is still loading and lets wait load finish it", async () => {
      const quick = create({ limits: { navigationTimeoutMs: 300 } });
      await open("/nav", quick);
      const text = (await run({ command: "snapshot" }, {}, quick)).results[0].snapshot as string;
      const slow = await run(
        { command: "click", target: refOf(text, 'link "Very slow link"') },
        {},
        quick,
      );
      expect(slow.results[0]).toMatchObject({ ok: true, loading: true });
      const waited = await run(
        [{ command: "wait", load: "load" }, { command: "snapshot" }],
        {},
        quick,
      );
      expect(waited.results[1].snapshot).toContain("Done");
      quick.sessionEnded();
    });

    test("leaves pages of other browser contexts alone", async () => {
      await open("/basic");
      const context = await browser.createBrowserContext();
      await context.newPage();
      await sleep(200);
      const listed = await run({ command: "tab", action: "list" });
      expect(listed.results[0].tabs).toHaveLength(1);
      expect((await run({ command: "snapshot" })).results[0]).toMatchObject({ ok: true });
      await context.close();
    });
  });

  describe("policy", () => {
    test("refuses file and script urls", async () => {
      let next = (await run({ command: "tab", action: "list" })).next;
      for (const url of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings"]) {
        const body = await run({ command: "navigate", url });
        expect(body.results[0], url).toMatchObject({
          ok: false,
          effect: "none",
          error: { code: "forbidden_url", reason: "protocol" },
        });
        expect(body.execution).toMatchObject({ state: "failed", effect: "none" });
        const check = await run({ command: "tab", action: "list" }, { after: next });
        expect(check.epochChanged, url).toBe(false);
        next = check.next;
      }
    });

    test("waits for the new document when it replaces its URL while loading", async () => {
      await open("/to-replace");
      const body = await run([
        { command: "click", target: { role: "link", name: "Go" } },
        { command: "get", what: "text", target: "body" },
      ]);
      expect(body.results[1]).toMatchObject({ ok: true });
      expect(String(body.results[1].value)).toContain("Loaded");
    });

    test("stops waiting on a tab that closes", async () => {
      await open("/basic");
      await run({ command: "tab", action: "new", url: `${base}/counter` });
      const waiting = run({ command: "wait", text: "Never shows up", tab: "t1", timeout: 8000 });
      await sleep(300);
      const started = Date.now();
      await page.close();
      const body = await waiting;
      expect(body.results[0]).toMatchObject({ ok: false, error: { code: "tab_not_found" } });
      expect(Date.now() - started).toBeLessThan(3000);
    });

    test("leaves pages of another client's browser context out of its tabs", async () => {
      await open("/basic");
      const raw = await browser.target().createCDPSession();
      const { browserContextId } = await raw.send("Target.createBrowserContext");
      await raw.send("Target.createTarget", { url: `${base}/counter`, browserContextId });
      await sleep(500);
      try {
        const listed = await run({ command: "tab", action: "list" });
        expect(listed.results[0].tabs).toEqual([
          { tab: "t1", url: `${base}/basic`, title: "Basic" },
        ]);
      } finally {
        await raw.send("Target.disposeBrowserContext", { browserContextId });
        await raw.detach();
      }
    });

    test("keeps waiting on its tab when another tab opens", async () => {
      await open("/popup-later");
      const body = await run([
        { command: "click", target: { role: "button", name: "Start" } },
        { command: "wait", text: "ready now", timeout: 5000 },
      ]);
      expect(body.results[1]).toMatchObject({ ok: true });
    });

    test("keeps waiting for an element on its tab when another tab opens", async () => {
      await open("/popup-later");
      const body = await run([
        { command: "click", target: { role: "button", name: "Start" } },
        { command: "wait", target: { text: "ready now" }, timeout: 5000 },
      ]);
      expect(body.results[1], JSON.stringify(body.results[1])).toMatchObject({
        ok: true,
        waited: "target",
      });
    });

    test("fails a timed wait when its tab closes and stops the batch", async () => {
      await open("/counter");
      const pending = send({
        commands: [
          { command: "wait", ms: 2000 },
          { command: "get", what: "title" },
        ],
      });
      await sleep(300);
      const other = await browser.newPage();
      await other.goto(`${base}/basic`);
      await page.close();
      const body = (await pending).body as unknown as Envelope;
      expect(body.execution, JSON.stringify(body)).toMatchObject({ state: "failed", ran: 1 });
      expect(body.results[0]).toMatchObject({ ok: false, error: { code: "tab_not_found" } });
    });

    test("fails a network idle wait when its tab closes", async () => {
      await open("/chatty");
      const pending = send({
        commands: { command: "wait", load: "networkidle", timeout: 5000 },
      });
      await sleep(500);
      const other = await browser.newPage();
      await other.goto(`${base}/basic`);
      await page.close();
      const body = (await pending).body as unknown as Envelope;
      expect(body.results[0], JSON.stringify(body.results[0])).toMatchObject({
        ok: false,
        error: { code: "tab_not_found" },
      });
    });

    test("fails a wait for an element when its tab closes", async () => {
      await open("/counter");
      const pending = send({
        commands: { command: "wait", target: { text: "Account" }, timeout: 5000 },
      });
      await sleep(300);
      const other = await browser.newPage();
      await other.goto(`${base}/basic`);
      await page.close();
      const body = (await pending).body as unknown as Envelope;
      expect(body.results[0]).toMatchObject({ ok: false, error: { code: "tab_not_found" } });
    });

    test("opens a tab when navigate runs with none open", async () => {
      await open("/basic");
      await page.close();
      const body = await run({ command: "navigate", url: `${base}/counter` });
      expect(body.results[0], JSON.stringify(body)).toMatchObject({
        ok: true,
        effect: "applied",
        url: `${base}/counter`,
      });
    });

    test("observes the tab it names when several are open", async () => {
      await open("/basic");
      await run({ command: "tab", action: "new", url: `${base}/counter` });
      const body = await run(
        { command: "tab", action: "list" },
        { observe: { mode: "snapshot", tab: "t1" } },
      );
      expect(body.observe?.snapshot).toContain('heading "Account"');
    });

    test("reports itself busy while a request waits for quick actions", async () => {
      const started = Date.now();
      const quick = create({
        limits: { responseDeadlineMs: 300 },
        now: () => started + (Date.now() - started) * 0.9,
      });
      fake.quickActions = new Promise(() => {});
      expect(quick.busy()).toBe(false);
      const pending = send({ commands: { command: "tab", action: "list" } }, undefined, quick);
      await sleep(50);
      expect(quick.busy()).toBe(true);
      expect((await pending).status).toBe(429);
      expect(quick.busy()).toBe(false);
      quick.sessionEnded();
    });

    test("starts fresh when the same session id starts again", async () => {
      const first = await send({ commands: { command: "tab", action: "list" } }, "same-key");
      expect(first.status).toBe(200);
      engine.prepare(SESSION);
      engine.browserReady();
      const again = await send({ commands: { command: "tab", action: "list" } }, "same-key");
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ execution: { replayed: false } });
    });

    test("reports a failed navigation", async () => {
      const closed = createServer();
      await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
      const unused = (closed.address() as AddressInfo).port;
      await new Promise((resolve) => closed.close(resolve));
      const body = await run({ command: "navigate", url: `http://127.0.0.1:${unused}/` });
      expect(body.results[0]).toMatchObject({
        ok: false,
        effect: "applied",
        error: { code: "navigation_failed", reason: "ERR_CONNECTION_REFUSED" },
      });
    });

    test("reloads the address of a navigation that failed", async () => {
      const server = createServer((_, response) =>
        response.writeHead(200, { "content-type": "text/html" }).end("<title>Back</title>"),
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      await new Promise((resolve) => server.close(resolve));
      const failed = await run({ command: "navigate", url: `http://127.0.0.1:${port}/` });
      expect(failed.results[0]).toMatchObject({ error: { code: "navigation_failed" } });
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      try {
        const reloaded = await run({ command: "reload" });
        expect(reloaded.results[0]).toMatchObject({ ok: true, url: `http://127.0.0.1:${port}/` });
        expect(await page.title()).toBe("Back");
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    });

    test("reads the history again while the tab is still switching pages", async () => {
      await open("/basic");
      await open("/counter");
      const original = CdpCDPSession.prototype.send;
      let refused = 0;
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        if (method === "Page.getNavigationHistory" && refused % 4 < 3) {
          refused++;
          return Promise.reject(
            new Error("Protocol error (Page.getNavigationHistory): Not attached to an active page"),
          );
        }
        refused++;
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const reloaded = await run({ command: "reload" });
        expect(reloaded.results[0], JSON.stringify(reloaded.results[0])).toMatchObject({
          ok: true,
          url: `${base}/counter`,
        });
        refused = 0;
        const back = await run({ command: "back" });
        expect(back.results[0], JSON.stringify(back.results[0])).toMatchObject({
          ok: true,
          navigated: true,
          url: `${base}/basic`,
        });
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("crashed tabs", () => {
    test("knows about a dialog that opened before the session started", async () => {
      const fresh = create({ limits: { responseDeadlineMs: 4000 } });
      fresh.sessionEnded();
      const blocked = await browser.newPage();
      void blocked.goto(`${base}/confirm-now`).catch(() => undefined);
      await sleep(500);
      fresh.prepare(SESSION);
      fresh.browserReady();
      const tab = await tabWith("/confirm-now", fresh);
      const body = await run({ command: "snapshot", tab }, {}, fresh);
      expect(body.results[0], JSON.stringify(body)).toMatchObject({
        ok: false,
        error: { code: "dialog_pending" },
      });
      await closeDialog(body.dialog!, true, fresh);
      fresh.sessionEnded();
    });

    test("navigates away from a busy tab that commands never used", async () => {
      const quick = create({ limits: { responseDeadlineMs: 4000 } });
      await open("/basic", quick);
      const busy = await browser.newPage();
      await busy.goto(`http://busy.test:${port}/busy-later`);
      const tab = await tabWith("/busy-later", quick);
      await sleep(600);
      try {
        const started = Date.now();
        const moved = await run({ command: "navigate", tab, url: `${base}/counter` }, {}, quick);
        expect(moved.results[0], JSON.stringify(moved)).toMatchObject({ ok: true });
        expect(Date.now() - started).toBeLessThan(3500);
      } finally {
        quick.sessionEnded();
        await sleep(6000);
      }
    }, 30_000);

    test("fails fast on a ref in a frame whose renderer crashed", async () => {
      const quick = create({ limits: { responseDeadlineMs: 4000 } });
      await open("/deep-frame", quick);
      const text = (await run({ command: "snapshot" }, {}, quick)).results[0].snapshot as string;
      const ref = refOf(text, 'button "Deep"');
      const inner = page
        .frames()
        .find((frame) => frame.url().includes("/deep-inner")) as unknown as {
        client: { send(method: string): Promise<unknown> };
      };
      void inner.client.send("Page.crash").catch(() => undefined);
      await sleep(1000);
      try {
        const clicked = await run({ command: "click", target: ref }, {}, quick);
        expect(clicked.execution.state, JSON.stringify(clicked)).toBe("failed");
        expect(clicked.results[0]).toMatchObject({ ok: false, error: { code: "stale_ref" } });
      } finally {
        quick.sessionEnded();
      }
    });

    test("recovers a crashed tab that commands never used", async () => {
      const quick = create({ limits: { responseDeadlineMs: 5000 } });
      await open("/basic", quick);
      const fresh = await browser.newPage();
      await fresh.goto(`${base}/counter`);
      const tab = await tabWith("/counter", quick);
      const cdp = await fresh.createCDPSession();
      void cdp.send("Page.crash").catch(() => undefined);
      await sleep(1000);
      try {
        const back = await run({ command: "navigate", tab, url: `${base}/basic` }, {}, quick);
        expect(back.execution.state, JSON.stringify(back)).toBe("completed");
        const snap = await run({ command: "snapshot", tab }, {}, quick);
        expect(snap.results[0].snapshot).toContain('heading "Account"');
      } finally {
        quick.sessionEnded();
      }
    });

    test("recovers a crashed tab with a navigation that takes a while", async () => {
      await open("/basic");
      const cdp = await page.createCDPSession();
      void cdp.send("Page.crash").catch(() => undefined);
      for (let attempt = 0; attempt < 50; attempt++) {
        const probe = await run({ command: "snapshot" });
        if (probe.results[0].error?.code === "tab_crashed") {
          break;
        }
        await sleep(100);
      }
      const back = await run({ command: "navigate", url: `${base}/slow?ms=1500` });
      expect(back.results[0], JSON.stringify(back.results[0])).toMatchObject({ ok: true });
      expect((await run({ command: "get", what: "title" })).results[0]).toMatchObject({
        value: "Slow",
      });
    });

    test("forgets held keys and buttons when the tab crashes", async () => {
      await open("/pad");
      const holding = await run([
        { command: "keyboard", action: "down", key: "Shift" },
        { command: "mouse", action: "down", x: 30, y: 30 },
      ]);
      expect(holding.held).toEqual([{ tab: holding.page!.tab, keys: ["Shift"], button: "left" }]);
      const cdp = await page.createCDPSession();
      void cdp.send("Page.crash").catch(() => undefined);
      let held = holding.held;
      for (let attempt = 0; attempt < 50 && held; attempt++) {
        await sleep(100);
        held = (await run({ command: "tab", action: "list" })).held;
      }
      expect(held).toBeUndefined();
      expect((await run({ command: "reload" })).results[0]).toMatchObject({ ok: true });
      await run({ command: "mouse", action: "click", x: 40, y: 40 });
      const events = await page.evaluate(() => (window as unknown as { log: string[] }).log);
      expect(events).toContain("click 40 40 0 0 false 0");
    });

    test("fails fast on a tab whose renderer crashed and recovers with navigate", async () => {
      await open("/basic");
      const cdp = await page.createCDPSession();
      void cdp.send("Page.crash").catch(() => undefined);
      await sleep(500);
      const started = Date.now();
      const snap = await run({ command: "snapshot" });
      expect(snap.results[0]).toMatchObject({ ok: false, error: { code: "tab_crashed" } });
      expect(Date.now() - started).toBeLessThan(3000);
      const reloaded = await run({ command: "reload" });
      expect(reloaded.results[0]).toMatchObject({ ok: true });
      expect((await run({ command: "snapshot" })).results[0]).toMatchObject({ ok: true });
    });

    test("fails a click or key press with tab_crashed when the renderer dies during it", async () => {
      for (const [method, phase, command] of [
        [
          "Input.dispatchMouseEvent",
          "mousePressed",
          { command: "click", target: { text: "Save" } },
        ],
        [
          "Input.dispatchKeyEvent",
          "keyDown",
          { command: "type", target: { label: "Name" }, text: "x" },
        ],
      ] as const) {
        await open("/basic");
        const cdp = await page.createCDPSession();
        const original = CdpCDPSession.prototype.send;
        let armed = true;
        const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
          this: CdpCDPSession,
          sent: string,
          params?: unknown,
          options?: unknown,
        ) {
          if (
            armed &&
            sent === method &&
            (params as { type?: string } | undefined)?.type === phase
          ) {
            armed = false;
            void cdp.send("Page.crash").catch(() => undefined);
            await sleep(500);
          }
          return (original as (...args: unknown[]) => Promise<unknown>).call(
            this,
            sent,
            params,
            options,
          );
        } as never);
        try {
          const body = await run(command);
          expect(body.results[0], JSON.stringify(body.results[0])).toMatchObject({
            ok: false,
            error: { code: "tab_crashed" },
          });
        } finally {
          spy.mockRestore();
        }
      }
    });

    test("fails a running command when its tab crashes", async () => {
      await open("/basic");
      const cdp = await page.createCDPSession();
      const waiting = run({ command: "wait", text: "Never shows up", timeout: 8000 });
      await sleep(300);
      void cdp.send("Page.crash").catch(() => undefined);
      const started = Date.now();
      const body = await waiting;
      expect(body.results[0]).toMatchObject({ ok: false, error: { code: "tab_crashed" } });
      expect(Date.now() - started).toBeLessThan(3000);
      const back = await run({ command: "navigate", url: `${base}/basic` });
      expect(back.results[0]).toMatchObject({ ok: true });
    });
  });

  describe("dialogs", () => {
    function client() {
      return (
        page as unknown as {
          _client(): { send(method: string, params?: object): Promise<unknown> };
        }
      )._client();
    }

    test("keeps the next command's elements when a command a dialog left behind ends", async () => {
      await open("/focus-confirm");
      const button = refOf(await snapshot(), 'button "Go"');
      const original = CdpCDPSession.prototype.send;
      let resume = () => {};
      const resumed = new Promise<void>((resolve) => (resume = resolve));
      let freed = () => {};
      const released = new Promise<void>((resolve) => (freed = resolve));
      let armed = false;
      let watching = false;
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        const result = await (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
        const fields = (params ?? {}) as { functionDeclaration?: string; objectGroup?: string };
        if (method === "Runtime.callFunctionOn" && fields.functionDeclaration === PREPARE_EDIT) {
          await resumed;
        }
        if (
          watching &&
          method === "Runtime.releaseObjectGroup" &&
          fields.objectGroup?.startsWith("steel-command")
        ) {
          freed();
        }
        if (method === "DOM.resolveNode" && armed) {
          armed = false;
          watching = true;
          resume();
          await Promise.race([released, sleep(2000)]);
        }
        return result;
      } as never);
      try {
        const typed = await run({ command: "type", target: { label: "Trap" }, text: "x" });
        expect(typed.results[0]).toMatchObject({ ok: false, error: { code: "dialog_pending" } });
        await closeDialog(typed.dialog!);
        armed = true;
        const clicked = await run({ command: "click", target: button });
        expect(clicked.results[0], JSON.stringify(clicked.results[0])).toMatchObject({ ok: true });
      } finally {
        resume();
        spy.mockRestore();
      }
      expect(await page.title()).toBe("clicked");
    });

    test("stops a command a dialog left behind before it types", async () => {
      await open("/focus-confirm");
      const original = CdpCDPSession.prototype.send;
      let armed = false;
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        const fields = (params ?? {}) as { functionDeclaration?: string };
        if (method === "Runtime.callFunctionOn" && fields.functionDeclaration === PREPARE_EDIT) {
          armed = true;
        }
        if (method === "Target.getTargetInfo" && armed) {
          armed = false;
          await client().send("Page.handleJavaScriptDialog", { accept: true });
          await sleep(500);
        }
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const typed = await run({ command: "type", target: { label: "Trap" }, text: "x" });
        expect(typed.results[0]).toMatchObject({ ok: false, error: { code: "dialog_pending" } });
      } finally {
        spy.mockRestore();
      }
      await sleep(300);
      expect(
        await page.$eval('[aria-label="Trap"]', (input) => (input as HTMLInputElement).value),
      ).toBe("");
    });

    test("leaves an alert open until a client closes it", async () => {
      await open("/dialogs");
      const body = await press("Alert");
      expect(body).toMatchObject({
        execution: { state: "completed", effect: "applied" },
        dialog: { type: "alert", message: "Hello" },
      });
      const blocked = await run({ command: "snapshot" });
      expect(blocked.results[0]).toMatchObject({ error: { code: "dialog_pending" } });
      await closeDialog(body.dialog!);
      expect(await page.title()).toBe("alerted");
    });

    test("leaves a confirm open until a client closes it", async () => {
      await open("/dialogs");
      const clicked = await press("Confirm");
      expect(clicked).toMatchObject({
        execution: { state: "completed", effect: "applied" },
        results: [{ ok: true, effect: "applied", dialog: { tab: "t1", type: "confirm" } }],
        dialog: { type: "confirm", message: "Sure?" },
      });
      const id = clicked.dialog!.id;
      const blocked = await run({ command: "snapshot" });
      expect(blocked.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "dialog_pending" },
      });
      expect(blocked.results[0].error!.message).toContain(id);
      expect(blocked.results[0].error!.message).toContain(`dialog ${id}, and action accept`);
      expect(blocked.results[0].error!.message).toContain("Or press Enter on tab t1");
      expect(blocked.dialog).toMatchObject({ id });
      expect((await run({ command: "tab", action: "list" })).results[0]).toMatchObject({
        ok: true,
      });
      await closeDialog(clicked.dialog!);
      expect(await page.title()).toBe("confirm true");
      expect((await run({ command: "snapshot" })).results[0]).toMatchObject({ ok: true });
    });

    test("keeps loading a page after a dialog that opened during navigate", async () => {
      const body = await run({ command: "navigate", url: `${base}/confirm-load` });
      expect(body.results[0]).toMatchObject({ error: { code: "dialog_pending" } });
      await sleep(1500);
      await closeDialog(body.dialog!);
      for (let attempt = 0; attempt < 20 && (await page.title()) !== "loaded"; attempt++) {
        await sleep(100);
      }
      expect(await page.title()).toBe("loaded");
      expect(await page.evaluate(() => !!document.getElementById("end"))).toBe(true);
    });

    test("notices a dialog that opens during a timed wait or observe", async () => {
      const quick = create({ limits: { executionLimitMs: 3000, responseDeadlineMs: 4000 } });
      await open("/armed", quick);
      await page.evaluate(() => (window as unknown as { arm: (ms: number) => void }).arm(100));
      const started = Date.now();
      const waited = await run({ command: "wait", ms: 2000 }, {}, quick);
      expect(Date.now() - started).toBeLessThan(1800);
      expect(waited.results[0]).toMatchObject({ ok: false, error: { code: "dialog_pending" } });
      await closeDialog(waited.dialog!, true, quick);
      await page.evaluate(() => (window as unknown as { arm: (ms: number) => void }).arm(30));
      const observed = await run(
        { command: "wait", ms: 30 },
        { observe: { mode: "snapshot" } },
        quick,
      );
      const pending =
        observed.dialog ?? (await run({ command: "tab", action: "list" }, {}, quick)).dialog;
      expect(pending).toBeDefined();
      await closeDialog(pending!, true, quick);
      expect((await run({ command: "tab", action: "list" }, {}, quick)).execution.state).toBe(
        "completed",
      );
      quick.sessionEnded();
    });

    test("lets the key go after a dialog that its keydown opened", async () => {
      await open("/key-confirm");
      const pressed = await run({
        command: "press",
        key: "Space",
        target: { role: "button", name: "Go" },
      });
      expect(pressed.dialog).toMatchObject({ type: "confirm" });
      await closeDialog(pressed.dialog!);
      for (let attempt = 0; attempt < 20 && !(await held()).keyUp; attempt++) {
        await sleep(100);
      }
      expect(await held()).toMatchObject({ keyUp: true });
    });

    test("says how much it typed when a dialog stops typing", async () => {
      await open("/type-dialog");
      const body = await run({ command: "type", target: { label: "Name" }, text: "abcdef" });
      expect(body.results[0]).toMatchObject({
        ok: false,
        effect: "applied",
        error: { code: "dialog_pending", reason: "during_type" },
      });
      expect(body.results[0].error!.message).toContain("2 of 6");
      expect(body.dialog).toMatchObject({ type: "confirm" });
    });

    test("leaves a confirm that opens outside an execution for the agent", async () => {
      await open("/dialogs");
      expect((await press("Later")).execution.state).toBe("completed");
      await sleep(500);
      const blocked = await run({ command: "snapshot" });
      expect(blocked.results[0]).toMatchObject({ error: { code: "dialog_pending" } });
      await closeDialog(blocked.dialog!, false);
      expect(await page.title()).toBe("later false");
    });

    test("stops waiting when a dialog blocks a command midway", async () => {
      await open("/dialogs");
      await press("Later");
      const started = Date.now();
      const body = await run({ command: "wait", text: "Never shows up", timeout: 5000 });
      expect(Date.now() - started).toBeLessThan(2500);
      expect(body.results[0]).toMatchObject({ ok: false, error: { code: "dialog_pending" } });
      await closeDialog(body.dialog!);
      expect(await page.title()).toBe("later true");
    });

    test("releases a button held by a dialog from mousedown", async () => {
      await open("/dialogs");
      const clicked = await press("Hold");
      expect(clicked.dialog).toMatchObject({ type: "confirm", message: "Down?" });
      await closeDialog(clicked.dialog!);
      await sleep(200);
      expect(await page.title()).toBe("clicked after true");
    });

    test("accepts a dialog when Enter is pressed on its tab", async () => {
      await open("/dialogs");
      const clicked = await press("Confirm");
      const pressed = await run({ command: "press", key: "Enter" });
      expect(pressed).toMatchObject({
        execution: { state: "completed", effect: "applied" },
        results: [{ command: "press", ok: true, effect: "applied" }],
      });
      expect(pressed.dialog).toBeUndefined();
      expect(engineDialogs().dialogs.get(clicked.dialog!.id)?.open).toBe(false);
      expect(await page.title()).toBe("confirm true");
      expect((await run({ command: "snapshot" })).results[0]).toMatchObject({ ok: true });
    });

    test("dismisses a dialog when Escape is pressed on its tab", async () => {
      await open("/dialogs");
      const clicked = await press("Confirm");
      const pressed = await run({ command: "press", key: "esc", tab: clicked.dialog!.tab });
      expect(pressed.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(pressed.dialog).toBeUndefined();
      expect(await page.title()).toBe("confirm false");
    });

    test("closes an alert with either key", async () => {
      for (const key of ["Enter", "Escape"]) {
        await open("/dialogs");
        await press("Alert");
        expect((await run({ command: "press", key })).results[0]).toMatchObject({ ok: true });
        expect(await page.title()).toBe("alerted");
      }
    });

    test("accepts a prompt with its default text and dismisses it without one", async () => {
      await open("/dialogs");
      const clicked = await press("Prompt");
      expect(clicked.dialog).toMatchObject({ type: "prompt", defaultPrompt: "anon" });
      await run({ command: "press", key: "Enter" });
      expect(await page.title()).toBe("prompt anon");
      await press("Prompt");
      await run({ command: "press", key: "Escape" });
      expect(await page.title()).toBe("prompt null");
    });

    test("shows the next dialog when a key closes one and another opens", async () => {
      await open("/dialog-chain");
      const clicked = await press("Chain");
      expect(clicked.dialog).toMatchObject({ message: "One?" });
      const first = await run({ command: "press", key: "Enter" });
      expect(first.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(first.dialog).toMatchObject({ type: "confirm", message: "Two?" });
      expect(first.dialog!.id).not.toBe(clicked.dialog!.id);
      const second = await run({ command: "press", key: "Escape" });
      expect(second.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(second.dialog).toBeUndefined();
      expect(await page.title()).toBe("chain true false");
    });

    test("answers only the dialog that the dialog command names and sends no key", async () => {
      await open("/dialog-keys");
      const clicked = await press("Confirm");
      const id = clicked.dialog!.id;
      const answered = await run({ command: "dialog", dialog: id, action: "accept" });
      expect(answered.results[0]).toEqual({ command: "dialog", ok: true, effect: "applied" });
      expect(await page.title()).toBe("confirm true");
      const again = await run({ command: "dialog", dialog: id, action: "accept" });
      expect(again.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "dialog_closed" },
      });
      expect(again.page).toMatchObject({ tab: clicked.dialog!.tab, title: "confirm true" });
      expect(await page.evaluate(() => (window as unknown as { keys: string[] }).keys)).toEqual([]);
      const unguarded = await run({ command: "press", key: "Escape" });
      expect(unguarded.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(unguarded.results[0].answered).toBeUndefined();
      expect(await page.evaluate(() => (window as unknown as { keys: string[] }).keys)).toEqual([
        "Escape",
      ]);
    });

    test("names the dialog that a press answered", async () => {
      await open("/dialog-keys");
      const clicked = await press("Confirm");
      const answered = await run({ command: "press", key: "Enter" });
      expect(answered.results[0]).toMatchObject({ ok: true, answered: clicked.dialog!.id });
      expect(await page.title()).toBe("confirm true");
    });

    test("finds the tab of the dialog that the dialog command names", async () => {
      await open("/dialog-keys");
      const clicked = await press("Confirm");
      await run({ command: "tab", action: "new" });
      const answered = await run({
        command: "dialog",
        dialog: clicked.dialog!.id,
        action: "dismiss",
      });
      expect(answered.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(answered.page).toMatchObject({ tab: clicked.dialog!.tab });
      expect(await page.title()).toBe("confirm false");
    });

    test("types text into a prompt with the dialog command", async () => {
      await open("/dialogs");
      const prompted = await press("Prompt");
      const typed = await run({
        command: "dialog",
        dialog: prompted.dialog!.id,
        action: "accept",
        text: "Jun",
      });
      expect(typed.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(await page.title()).toBe("prompt Jun");
      const defaulted = await press("Prompt");
      await run({ command: "dialog", dialog: defaulted.dialog!.id, action: "accept" });
      expect(await page.title()).toBe("prompt anon");
      const confirmed = await press("Confirm");
      const wrong = await run({
        command: "dialog",
        dialog: confirmed.dialog!.id,
        action: "accept",
        text: "Jun",
      });
      expect(wrong.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "invalid_argument" },
      });
      expect(wrong.results[0].error!.message).toContain("not a prompt");
      expect(wrong.dialog).toMatchObject({ id: confirmed.dialog!.id, type: "confirm" });
      expect(wrong.page).toMatchObject({ tab: confirmed.dialog!.tab });
      expect(engineDialogs().dialogs.get(confirmed.dialog!.id)?.open).toBe(true);
      await closeDialog(confirmed.dialog!);
    });

    test("refuses a dialog command that does not fit", async () => {
      await refused(
        { command: "dialog", dialog: "d-1", action: "dismiss", text: "Jun" },
        "text works only with accept",
      );
      await refused({ command: "dialog", dialog: "x-1", action: "accept" });
      await refused({ command: "dialog", action: "accept" });
      await refused({ command: "dialog", dialog: "d-1", action: "accept", tab: "t1" });
      await refused({ command: "press", key: "Enter", dialog: "d-1" });
    });

    test("keeps other keys and other commands away from a dialog", async () => {
      await open("/dialogs");
      const clicked = await press("Confirm");
      for (const command of [
        { command: "press", key: "a" },
        { command: "press", key: "Shift+Enter" },
        { command: "press", key: "Enter", target: { role: "button", name: "Alert" } },
        { command: "keyboard", action: "down", key: "Enter" },
        { command: "mouse", action: "click", x: 5, y: 5 },
      ]) {
        const blocked = await run(command);
        expect(blocked.results[0], JSON.stringify(command)).toMatchObject({
          ok: false,
          effect: "none",
          error: { code: "dialog_pending" },
        });
        expect(blocked.results[0].error!.message).toContain("without a target");
        expect(blocked.results[0].error!.message).toContain(`dialog ${clicked.dialog!.id}`);
      }
      expect(engineDialogs().dialogs.get(clicked.dialog!.id)?.open).toBe(true);
      await closeDialog(clicked.dialog!);
    });

    test("answers a dialog once when the same request is sent again", async () => {
      await open("/dialogs");
      await press("Confirm");
      const commands = { command: "press", key: "Enter" };
      const first = await send({ commands }, "answer-once");
      const again = await send({ commands }, "answer-once");
      expect(first.body).toMatchObject({
        execution: { replayed: false },
        results: [{ ok: true, effect: "applied" }],
      });
      expect(again.body).toMatchObject({
        execution: { id: (first.body as unknown as Envelope).execution.id, replayed: true },
        results: [{ ok: true, effect: "applied" }],
      });
      expect(await page.title()).toBe("confirm true");
    });

    test("answers a dialog that asks before leaving a page", async () => {
      await open("/leave-link");
      await run({ command: "click", target: { role: "button", name: "Touch" } });
      const away = { command: "click", target: { role: "link", name: "Away" } };
      expect((await run(away)).dialog).toMatchObject({ type: "beforeunload" });
      const stayed = await run({ command: "press", key: "Escape" });
      expect(stayed.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(await page.title()).toBe("Leave link");
      expect((await run(away)).dialog).toMatchObject({ type: "beforeunload" });
      const left = await run([
        { command: "press", key: "Enter" },
        { command: "wait", url: "*/basic" },
      ]);
      expect(left.results).toMatchObject([{ ok: true, effect: "applied" }, { ok: true }]);
      expect(left.page).toMatchObject({ title: "Basic" });
    });

    test("says so when the key does not close the dialog", async () => {
      await open("/dialogs");
      const clicked = await press("Confirm");
      const tab = engineDialogs().tabs.get(clicked.dialog!.tab) as unknown as {
        answerDialog(accept: boolean): Promise<void>;
      };
      const answer = tab.answerDialog.bind(tab);
      tab.answerDialog = () => Promise.reject(new Error("lost"));
      const unanswered = await run({ command: "press", key: "Enter" });
      expect(unanswered.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "dialog_pending", reason: "unanswered" },
      });
      expect(unanswered.dialog).toMatchObject({ id: clicked.dialog!.id });
      tab.answerDialog = async () => {
        await answer(false);
        throw new Error("No dialog is showing");
      };
      const late = await run({ command: "press", key: "Enter" });
      expect(late.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "dialog_closed" },
      });
      expect(await page.title()).toBe("confirm false");
    });

    test("lets a CDP client answer a dialog", async () => {
      await open("/dialogs");
      const clicked = await press("Alert");
      expect(clicked.dialog).toMatchObject({ type: "alert" });
      await client().send("Page.handleJavaScriptDialog", { accept: true });
      await sleep(100);
      expect(await page.title()).toBe("alerted");
      expect((await run({ command: "snapshot" })).results[0]).toMatchObject({ ok: true });
    });

    test("refuses bad requests without running them", async () => {
      const mixed = await send({
        commands: [{ command: "status", execution: "x-1" }, { command: "snapshot" }],
      });
      expect(mixed.status).toBe(400);
      const stale = await send({ commands: { command: "snapshot" }, after: "op_unknown" });
      expect(stale.status).toBe(422);
      const unknown = await engine.executionStatus(SESSION, "x-9");
      expect(unknown.status).toBe(422);
    });

    test("never answers a dialog on its own", async () => {
      await page.goto(`${base}/dialogs`);
      await run({ command: "tab", action: "list" });
      void page.evaluate(() => setTimeout(() => alert("Untouched"), 50)).catch(() => undefined);
      await sleep(400);
      await expect(
        client().send("Page.handleJavaScriptDialog", { accept: true }),
      ).resolves.toBeDefined();
    });

    test("reports dialogs that open as a tab starts", async () => {
      await open("/popups");
      const text = await snapshot();
      await run({ command: "click", target: refOf(text, 'button "Alert popup"') });
      const alerted = await tabWith("popup-alert");
      const alerting = await run({ command: "snapshot", tab: alerted });
      expect(alerting.results[0]).toMatchObject({ ok: false, error: { code: "dialog_pending" } });
      expect(alerting.dialog).toMatchObject({ tab: alerted, type: "alert" });
      await closeDialog(alerting.dialog!);
      const after = await run({ command: "wait", text: "after alert", tab: alerted });
      expect(after.results[0]).toMatchObject({ ok: true });
      await run({ command: "click", target: refOf(text, 'button "Confirm popup"') });
      const confirming = await tabWith("popup-confirm");
      const pending = await run({ command: "snapshot", tab: confirming });
      expect(pending.results[0]).toMatchObject({ ok: false, error: { code: "dialog_pending" } });
      expect(pending.dialog).toMatchObject({ tab: confirming, type: "confirm", message: "early?" });
      await closeDialog(pending.dialog!);
      const answered = await run({ command: "wait", text: "confirm true", tab: confirming });
      expect(answered.results[0]).toMatchObject({ ok: true });
    });
    test("stops waiting for a navigation that beforeunload cancelled", async () => {
      await open("/leave-link");
      await run({ command: "click", target: { role: "button", name: "Touch" } });
      const clicked = await run({ command: "click", target: { role: "link", name: "Away" } });
      expect(clicked.dialog).toMatchObject({ type: "beforeunload" });
      await closeDialog(clicked.dialog!, false);
      const started = Date.now();
      const waited = await run({ command: "wait", load: "load", timeout: 5000 });
      expect(waited.results[0]).toMatchObject({ ok: true });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(await page.title()).toBe("Leave link");
    });

    test("leaves a beforeunload dialog for the agent", async () => {
      await open("/leave");
      await run({ command: "click", target: { role: "button", name: "Touch" } });
      const left = await run({ command: "navigate", url: `${base}/basic` });
      expect(left.results[0]).toMatchObject({ ok: false, error: { code: "dialog_pending" } });
      expect(left.dialog).toMatchObject({ type: "beforeunload" });
      await closeDialog(left.dialog!);
      const title = () => page.title().catch(() => "");
      for (let attempt = 0; attempt < 20 && (await title()) !== "Basic"; attempt++) {
        await sleep(100);
      }
      expect(await title()).toBe("Basic");
    });

    test("reports a dialog that opens before the click", async () => {
      await open("/dialogs");
      const first = await run({ command: "click", target: { text: "Hover trap" } });
      expect(first.results[0]).toMatchObject({
        ok: false,
        effect: "applied",
        error: { code: "dialog_pending", reason: "before_click" },
      });
      expect(first.dialog).toMatchObject({ type: "confirm", message: "Hover?" });
      await closeDialog(first.dialog!);
      const second = await run({ command: "click", target: { text: "Hover trap" } });
      expect(second.results[0]).toMatchObject({ ok: true });
      expect(await page.title()).toBe("trap clicked");
    });

    test("gets past a dialog on the only tab by opening a new tab", async () => {
      await open("/dialogs");
      const clicked = await press("Confirm");
      const id = clicked.dialog!.id;
      expect((await run({ command: "tab", action: "new" })).results[0]).toMatchObject({
        ok: true,
        tab: "t2",
      });
      expect((await run({ command: "tab", action: "close", tab: "t1" })).results[0]).toMatchObject({
        ok: true,
        tab: "t1",
      });
      expect(engineDialogs().dialogs.get(id)?.open).toBe(false);
      expect((await run({ command: "navigate", url: `${base}/basic` })).results[0]).toMatchObject({
        ok: true,
      });
    });

    test("closes the dialog of a tab that closes", async () => {
      await open("/popups");
      const text = await snapshot();
      await run({ command: "click", target: refOf(text, 'button "Confirm popup"') });
      const confirming = await tabWith("popup-confirm");
      const pending = await run({ command: "snapshot", tab: confirming });
      const id = pending.dialog!.id;
      expect(engineDialogs().dialogs.get(id)?.open).toBe(true);
      const closed = await run({ command: "tab", action: "close", tab: confirming });
      expect(closed.results[0]).toMatchObject({ ok: true });
      expect(engineDialogs().dialogs.get(id)?.open).toBe(false);
    });
  });

  describe("browser restart", () => {
    test("ends running work and old refs, then opens the queue again", async () => {
      await open("/basic");
      const ref = refOf(await snapshot(), 'button "Save"');
      const before = await run({ command: "tab", action: "list" });
      const replacement = await puppeteer.launch({
        executablePath: chrome,
        headless: true,
        args: ["--no-sandbox"],
      });
      const slow = send({ commands: { command: "navigate", url: `${base}/slow?ms=3000` } });
      await sleep(100);
      try {
        fake.current = replacement;
        engine.browserClosed(browser);
        expect((await slow).body).toMatchObject({
          execution: { state: "failed", effect: "unknown", error: { code: "browser_restarted" } },
        });
        const waiting = send({ commands: { command: "tab", action: "list" }, after: before.next });
        engine.browserLaunched(replacement);
        engine.browserReady();
        const listed = (await waiting).body as unknown as Envelope;
        expect(listed.results[0].tabs).toEqual([expect.objectContaining({ tab: "t2" })]);
        expect(listed.epochChanged).toBe(true);
        expect(await click(ref)).toMatchObject({
          ok: false,
          error: { code: "stale_ref", reason: "browser_restarted" },
        });
        expect((await run({ command: "snapshot", tab: "t1" })).results[0]).toMatchObject({
          error: { code: "tab_not_found" },
        });
      } finally {
        engine.sessionEnded();
        await replacement.close();
      }
    });
  });
});
