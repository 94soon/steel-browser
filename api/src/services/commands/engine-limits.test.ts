import puppeteer from "puppeteer-core";
import { CdpCDPSession } from "puppeteer-core/internal/cdp/CDPSession.js";
import { describe, expect, test, vi } from "vitest";
import { CommandEngine } from "./engine.js";
import {
  describeWithChrome,
  useEngine,
  SESSION,
  sleep,
  base,
  browser,
  page,
  engine,
  host,
  create,
  send,
  run,
  changedSince,
  closeDialog,
  open,
  click,
  finished,
  press,
  held,
  holdPress,
  count,
  type Envelope,
  fake,
} from "./__tests__/engine-harness.js";

describeWithChrome("command engine: limits", () => {
  useEngine();

  describe("queue and time limits", () => {
    test("never shows an execution that could not start", async () => {
      const quick = create({ limits: { responseDeadlineMs: 400 } });
      const slow = run({ command: "navigate", url: `${base}/slow?ms=1500` }, {}, quick);
      await sleep(50);
      const waiting = await send({ commands: { command: "snapshot" } }, undefined, quick);
      expect(waiting.status).toBe(429);
      const started = (await slow).execution.id;
      const unstarted = `x-${Number(started.slice(2)) + 1}`;
      for (const response of [
        await quick.executionStatus(SESSION, unstarted),
        await quick.cancelExecution(SESSION, unstarted),
      ]) {
        expect(response.status).toBe(422);
        expect(response.body).toMatchObject({ error: { code: "unknown_execution" } });
      }
      await finished(started, quick);
      quick.sessionEnded();
    });

    test("expires an execution that cannot start before the deadline", async () => {
      const quick = create({ limits: { responseDeadlineMs: 400 } });
      const slow = run({ command: "navigate", url: `${base}/slow?ms=1500` }, {}, quick);
      await sleep(50);
      const waiting = await send({ commands: { command: "snapshot" } }, undefined, quick);
      expect(waiting.status).toBe(429);
      expect(waiting.headers["retry-after"]).toBe("1");
      expect(waiting.body).toMatchObject({ error: { code: "expired" } });
      await finished((await slow).execution.id, quick);
      quick.sessionEnded();
    });

    test("rejects new executions when the queue is full", async () => {
      const small = create({ limits: { maxQueued: 1 } });
      const slow = run({ command: "navigate", url: `${base}/slow?ms=600` }, {}, small);
      await sleep(50);
      const waiting = send({ commands: { command: "snapshot" } }, undefined, small);
      await sleep(50);
      const rejected = await send({ commands: { command: "snapshot" } }, undefined, small);
      expect(rejected.status).toBe(429);
      expect(rejected.body).toMatchObject({ error: { code: "queue_full" } });
      expect((await slow).execution.state).toBe("completed");
      expect(((await waiting).body as unknown as Envelope).execution.state).toBe("completed");
      small.sessionEnded();
    });

    test("rejects new executions when the records are full but still answers status and replays", async () => {
      const small = create({ limits: { maxRecords: 2 } });
      const first = await send({ commands: { command: "snapshot" } }, "key-5", small);
      await send({ commands: { command: "snapshot" } }, "key-5b", small);
      const rejected = await send({ commands: { command: "snapshot" } }, undefined, small);
      expect(rejected.status).toBe(429);
      expect(rejected.headers["retry-after"]).toBe("5");
      expect(rejected.body).toMatchObject({ error: { code: "records_full" } });
      const id = (first.body as unknown as Envelope).execution.id;
      expect((await finished(id, small)).execution.state).toBe("completed");
      const replay = await send({ commands: { command: "snapshot" } }, "key-5", small);
      expect(replay.body).toMatchObject({ execution: { id, replayed: true } });
      small.sessionEnded();
    });

    test("ends an execution that runs past the time limit", async () => {
      const short = create({ limits: { executionLimitMs: 400 } });
      const start = await run({ command: "tab", action: "list" }, {}, short);
      const body = await run({ command: "navigate", url: `${base}/slow?ms=1200` }, {}, short);
      expect(body.execution).toMatchObject({
        state: "timeout",
        effect: "unknown",
        error: { code: "timeout" },
      });
      expect(body.results[0]).toMatchObject({ ok: false, effect: "unknown" });
      expect(await changedSince(start.next, short)).toBe(true);
      const next = await run({ command: "snapshot" }, {}, short);
      expect(next.execution.state).toBe("completed");
      short.sessionEnded();
    });

    test("does not click after the execution ran out of time", async () => {
      await open("/counter");
      const setup = host.waitForPageSetup;
      host.waitForPageSetup = async () => {
        await sleep(1500);
      };
      try {
        const short = create({ limits: { executionLimitMs: 300 } });
        const body = await run(
          { command: "click", target: { role: "button", name: "Add" } },
          {},
          short,
        );
        expect(body.execution).toMatchObject({ state: "timeout", effect: "none" });
        await sleep(2000);
        expect(await count()).toBeUndefined();
        short.sessionEnded();
      } finally {
        host.waitForPageSetup = setup;
      }
    });

    test("does not scroll after the execution ran out of time", async () => {
      await open("/far");
      const original = CdpCDPSession.prototype.send;
      let armed = false;
      let delayed = false;
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: { expression?: string },
        options?: unknown,
      ) {
        if (method === "Runtime.evaluate" && params?.expression === "document.visibilityState") {
          armed = true;
        } else if (method === "DOM.getBoxModel" && armed && !delayed) {
          delayed = true;
          await sleep(1500);
        }
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const short = create({ limits: { executionLimitMs: 300 } });
        const body = await run(
          { command: "click", target: { role: "button", name: "Far" } },
          {},
          short,
        );
        expect(body.execution).toMatchObject({ state: "timeout", effect: "none" });
        await sleep(2000);
        expect(delayed).toBe(true);
        expect(await page.evaluate(() => window.scrollY)).toBe(0);
        short.sessionEnded();
      } finally {
        spy.mockRestore();
      }
    });

    test("keeps a tab open when it has to close the last tab of a stuck command", async () => {
      await open("/counter");
      const spy = holdPress();
      try {
        const short = create({
          limits: { executionLimitMs: 300, navigationTimeoutMs: 100, inputTimeoutMs: 20_000 },
        });
        const body = await run(
          { command: "click", target: { role: "button", name: "Add" } },
          {},
          short,
        );
        expect(body.execution).toMatchObject({ state: "timeout" });
        await sleep(6000);
        const open = (await browser.pages()).filter((candidate) => !candidate.isClosed());
        expect(open.length).toBeGreaterThan(0);
        expect(page.isClosed()).toBe(true);
        short.sessionEnded();
      } finally {
        spy.mockRestore();
      }
    }, 30_000);

    test("finishes a click whose button went down before the execution ran out of time", async () => {
      await open("/hold");
      const short = create({ limits: { executionLimitMs: 800 } });
      const body = await run(
        { command: "click", target: { role: "button", name: "Add" } },
        {},
        short,
      );
      expect(body.execution).toMatchObject({ state: "timeout", effect: "unknown" });
      await sleep(2500);
      expect(await held()).toEqual({ count: 1, released: "Add" });
      short.sessionEnded();
    });

    test("sends no second click after the execution ran out of time", async () => {
      await open("/hold");
      const short = create({ limits: { executionLimitMs: 800 } });
      const body = await run(
        { command: "click", clicks: 2, target: { role: "button", name: "Add" } },
        {},
        short,
      );
      expect(body.execution).toMatchObject({ state: "timeout", effect: "unknown" });
      await sleep(2500);
      expect(await held()).toEqual({ count: 1, released: "Add" });
      short.sessionEnded();
    });

    test("lets the mouse button go where a timed-out drag stopped", async () => {
      await open("/hold");
      const short = create({ limits: { executionLimitMs: 800 } });
      const body = await run(
        { command: "drag", source: { text: "Handle" }, target: { text: "Target" } },
        {},
        short,
      );
      expect(body.execution).toMatchObject({ state: "timeout", effect: "unknown" });
      await sleep(2500);
      expect(await held()).toEqual({ released: "Handle" });
      short.sessionEnded();
    });

    test("reports unknown when the page does not take the mouse move before a click", async () => {
      await open("/busy-hover");
      const slow = create({ limits: { inputTimeoutMs: 500 } });
      const body = await run(
        { command: "click", target: { role: "button", name: "Busy" } },
        {},
        slow,
      );
      expect(body.results[0]).toMatchObject({
        ok: false,
        effect: "unknown",
        error: { code: "timeout" },
      });
      slow.sessionEnded();
    });

    test("finishes a run without the page details when the browser is slow to give them", async () => {
      await open("/basic");
      const original = CdpCDPSession.prototype.send;
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        if (method === "Target.getTargetInfo") {
          await sleep(4000);
        }
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const started = Date.now();
        const body = await run({ command: "wait", ms: 10 });
        expect(body.execution.state).toBe("completed");
        expect(body.page).toBeNull();
        expect(Date.now() - started).toBeLessThan(3000);
      } finally {
        spy.mockRestore();
      }
    });

    test("starts the next execution only after a cancel finished its steps", async () => {
      await open("/counter");
      const setup = host.waitForPageSetup;
      host.waitForPageSetup = async () => {
        await sleep(1000);
      };
      const original = CdpCDPSession.prototype.send;
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        if (method === "Page.stopLoading") {
          await sleep(1500);
        }
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const quick = create({ limits: { interruptGraceMs: 100 } });
        const clicking = send(
          { commands: { command: "click", target: { role: "button", name: "Add" } } },
          undefined,
          quick,
        );
        await sleep(100);
        const cancelling = quick.cancelExecution(SESSION, "x-1");
        const next = await run({ command: "navigate", url: `${base}/slow?ms=800` }, {}, quick);
        await clicking;
        await cancelling;
        expect(next.results[0]).toMatchObject({ ok: true });
        expect(await page.title()).toBe("Slow");
        quick.sessionEnded();
      } finally {
        spy.mockRestore();
        host.waitForPageSetup = setup;
      }
    }, 30_000);

    test("lets go of the button once when an alert opens on mousedown", async () => {
      await open("/down-alert");
      const body = await press("Down");
      expect(body.results[0]).toMatchObject({ ok: true });
      expect(body.dialog).toMatchObject({ type: "alert", message: "down" });
      await closeDialog(body.dialog!);
      for (let attempt = 0; attempt < 20 && (await page.title()) !== "clicked"; attempt++) {
        await sleep(100);
      }
      expect(await page.evaluate(() => (window as unknown as { ups?: number }).ups)).toBe(1);
      expect(await page.title()).toBe("clicked");
    });

    test("keeps waiting when a client closes a dialog right away", async () => {
      await open("/basic");
      const cdp = await page.createCDPSession();
      await cdp.send("Page.enable");
      cdp.on("Page.javascriptDialogOpening", () => {
        void cdp.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined);
      });
      await page.evaluate(() => {
        setTimeout(() => alert("ping"), 300);
        setTimeout(() => document.body.append("done later"), 900);
      });
      const waited = await run({ command: "wait", text: "done later", timeout: 5000 });
      expect(waited.results[0]).toMatchObject({ ok: true });
      await cdp.detach();
    });

    test("lets the mouse button and key go when the page takes too long to take them", async () => {
      await open("/hold");
      const slow = create({ limits: { inputTimeoutMs: 500 } });
      const clicked = await run(
        { command: "click", target: { role: "button", name: "Add" } },
        {},
        slow,
      );
      expect(clicked.results[0]).toMatchObject({
        ok: false,
        effect: "unknown",
        error: { code: "timeout", reason: "input" },
      });
      const pressed = await run(
        { command: "press", key: "a", target: { label: "Keys" } },
        {},
        slow,
      );
      expect(pressed.results[0]).toMatchObject({
        ok: false,
        effect: "unknown",
        error: { code: "timeout", reason: "input" },
      });
      await sleep(2500);
      expect(await held()).toEqual({ count: 1, released: "Add", keyUp: true });
      slow.sessionEnded();
    });

    test("waits for a quick action on the tab to finish", async () => {
      await open("/counter");
      let finishAction = () => {};
      fake.quickActions = new Promise<void>((resolve) => (finishAction = resolve));
      const pending = run({ command: "click", target: { role: "button", name: "Add" } });
      await sleep(300);
      expect(await count()).toBeUndefined();
      finishAction();
      expect((await pending).execution.state).toBe("completed");
      expect(await count()).toBe(1);
    });

    test("queues commands until the browser is ready", async () => {
      const waiting = new CommandEngine(host);
      waiting.prepare("s2");
      let settled = false;
      const pending = waiting
        .handle({ sessionId: "s2", body: { commands: { command: "tab", action: "list" } } })
        .finally(() => {
          settled = true;
        });
      await sleep(200);
      expect(settled).toBe(false);
      waiting.browserReady();
      const response = await pending;
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ execution: { state: "completed" } });
      waiting.sessionEnded();
    });
  });
});
