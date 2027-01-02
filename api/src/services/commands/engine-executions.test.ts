import puppeteer from "puppeteer-core";
import { CdpCDPSession } from "puppeteer-core/internal/cdp/CDPSession.js";
import { describe, expect, test, vi } from "vitest";
import { Tab } from "./tabs.js";
import {
  describeWithChrome,
  useEngine,
  chrome,
  SESSION,
  refOf,
  sleep,
  base,
  other,
  browser,
  page,
  engine,
  host,
  create,
  send,
  run,
  halt,
  open,
  snapshot,
  click,
  finished,
  holdPress,
  count,
  type Envelope,
  fake,
} from "./__tests__/engine-harness.js";

describeWithChrome("command engine: executions", () => {
  useEngine();

  describe("envelope and records", () => {
    test("returns next, page, and the execution", async () => {
      const body = await open("/basic");
      expect(body.next).toMatch(/^op_[a-z0-9]{10}$/);
      expect((body as unknown as { id: string }).id).toBe(body.execution.id);
      expect(body).toMatchObject({
        page: { tab: "t1", url: `${base}/basic`, title: "Basic" },
        execution: { state: "completed", effect: "applied", replayed: false, ran: 1 },
        results: [{ command: "navigate", ok: true, effect: "applied", url: `${base}/basic` }],
      });
      expect(body).not.toHaveProperty("epochChanged");
      expect(body).toHaveProperty("epoch", expect.any(Number));
      const read = await run({ command: "snapshot" });
      expect(read.results[0]).toMatchObject({ command: "snapshot", ok: true });
      expect(read.next).not.toBe(body.next);
    });

    test("replays a retry with the same after even when its Idempotency-Key changed", async () => {
      await open("/counter");
      const first = await run({ command: "click", target: { role: "button", name: "Add" } });
      const retry = {
        commands: { command: "click", target: { role: "button", name: "Add" } },
        after: first.next,
      };
      const second = (await send(retry, "key-a")).body as unknown as Envelope;
      const third = (await send(retry, "key-b")).body as unknown as Envelope;
      expect(third.execution).toMatchObject({ id: second.execution.id, replayed: true });
      expect(await count()).toBe(2);
    });

    test("remembers a new Idempotency-Key that replayed through after", async () => {
      await open("/counter");
      const start = await run({ command: "tab", action: "list" });
      const add = { command: "click", target: { role: "button", name: "Add" } };
      const first = (await send({ commands: add, after: start.next }, "key-a"))
        .body as unknown as Envelope;
      await send({ commands: add, after: start.next }, "key-b");
      const later = (await send({ commands: add }, "key-b")).body as unknown as Envelope;
      expect(later.execution).toMatchObject({ id: first.execution.id, replayed: true });
      expect(await count()).toBe(1);
    });

    test("replays a request sent again with the same Idempotency-Key", async () => {
      await open("/counter");
      const ref = refOf(await snapshot(), 'button "Add"');
      const first = await send({ commands: { command: "click", target: ref } }, "key-1");
      const second = await send({ commands: { command: "click", target: ref } }, "key-1");
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({
        next: (first.body as unknown as Envelope).next,
        execution: {
          id: (first.body as unknown as Envelope).execution.id,
          state: "completed",
          replayed: true,
        },
      });
      expect(await count()).toBe(1);
    });

    test("runs concurrent requests with the same key once", async () => {
      await open("/counter");
      const ref = refOf(await snapshot(), 'button "Add"');
      const responses = await Promise.all([
        send({ commands: { command: "click", target: ref } }, "key-2"),
        send({ commands: { command: "click", target: ref } }, "key-2"),
      ]);
      const bodies = responses.map((response) => response.body as unknown as Envelope);
      expect(bodies[0].execution.id).toBe(bodies[1].execution.id);
      expect(bodies.map((body) => body.execution.replayed).sort()).toEqual([false, true]);
      expect(await count()).toBe(1);
    });

    test("rejects a key reused with different commands", async () => {
      await send({ commands: { command: "snapshot" } }, "key-3");
      const response = await send({ commands: { command: "tab", action: "list" } }, "key-3");
      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({ error: { code: "key_conflict" } });
    });

    test("replays a retry with the same after and commands", async () => {
      await open("/counter");
      const ref = refOf(await snapshot(), 'button "Add"');
      const start = await run({ command: "snapshot" });
      const command = { command: "click", target: ref };
      const first = await run(command, { after: start.next });
      const retry = await run(command, { after: start.next });
      expect(retry.execution).toMatchObject({ id: first.execution.id, replayed: true });
      expect(retry.next).toBe(first.next);
      expect(await count()).toBe(1);
      const different = await run({ command: "snapshot" }, { after: start.next });
      expect(different.execution.replayed).toBe(false);
    });

    test("answers an unknown after with a fresh next", async () => {
      const response = await send({ commands: { command: "snapshot" }, after: "op_aaaaaaaaaa" });
      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({ error: { code: "invalid_operation_token" } });
      expect(response.body.next).toMatch(/^op_[a-z0-9]{10}$/);
      const retry = await run({ command: "snapshot" }, { after: response.body.next });
      expect(retry.execution.state).toBe("completed");
    });

    test("reports changes made by other clients since after", async () => {
      const mine = await open("/counter");
      const theirs = await run({ command: "snapshot" });
      await run({ command: "click", target: refOf(theirs.results[0].snapshot as string, "Add") });
      const stale = await run({ command: "snapshot" }, { after: mine.next });
      expect(stale.epochChanged).toBe(true);
      const fresh = await run({ command: "snapshot" }, { after: stale.next });
      expect(fresh.epochChanged).toBe(false);
      const own = await run({ command: "navigate", url: `${base}/basic` }, { after: fresh.next });
      expect(own.epochChanged).toBe(false);
      const after = await run({ command: "snapshot" }, { after: own.next });
      expect(after.epochChanged).toBe(false);
    });

    test("does not count its own execution that finished after the response", async () => {
      const quick = create({ limits: { responseDeadlineMs: 300 } });
      const first = await run({ command: "navigate", url: `${base}/slow?ms=800` }, {}, quick);
      expect(first.execution.state).toBe("running");
      expect(first.next).toMatch(/^op_/);
      const done = await finished(first.execution.id, quick);
      expect(done).toMatchObject({
        next: first.next,
        execution: { state: "completed", effect: "applied" },
        page: { title: "Slow" },
      });
      const next = await run({ command: "snapshot" }, { after: first.next }, quick);
      expect(next.epochChanged).toBe(false);
      quick.sessionEnded();
    });

    test("answers status for an unknown execution with 422", async () => {
      const response = await engine.executionStatus(SESSION, "x-99");
      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({ error: { code: "unknown_execution" } });
    });

    test("refuses status and cancel sent with other commands", async () => {
      for (const command of [
        { command: "status", execution: "x-1" },
        { command: "cancel", execution: "x-1" },
      ]) {
        const response = await send({ commands: [{ command: "snapshot" }, command] });
        expect(response.status, JSON.stringify(command)).toBe(400);
        expect(response.body).toMatchObject({
          error: { code: "invalid_request", message: "Send a control command on its own." },
        });
        expect(response.headers).toMatchObject({ "x-steel-deprecated": command.command });
      }
    });

    test("drops large bodies after their retention but keeps the summary", async () => {
      let offset = 0;
      const clock = create({ now: () => Date.now() + offset });
      const first = await send({ commands: { command: "snapshot" } }, "key-4", clock);
      expect((first.body as unknown as Envelope).results[0].snapshot).toBeDefined();
      offset = 11 * 60_000;
      const replay = (await send({ commands: { command: "snapshot" } }, "key-4", clock))
        .body as unknown as Envelope;
      expect(replay).toMatchObject({ bodyExpired: true, execution: { replayed: true } });
      expect(replay.results[0]).toMatchObject({ ok: true, snapshotId: expect.any(String) });
      expect(replay.results[0].snapshot).toBeUndefined();
      clock.sessionEnded();
    });
  });

  describe("history", () => {
    test("goes back in a frame without waiting for the page to navigate", async () => {
      await open("/frame-history");
      const text = await snapshot();
      await run({ command: "click", target: refOf(text, 'link "Next"') });
      const inner = () =>
        page
          .frames()
          .find((frame) => frame !== page.mainFrame())!
          .url();
      for (let attempt = 0; attempt < 20 && !inner().endsWith("/frame-b"); attempt++) {
        await sleep(100);
      }
      const started = Date.now();
      const back = await run({ command: "back" });
      expect(back.results[0], JSON.stringify(back.results[0])).toMatchObject({
        ok: true,
        navigated: true,
      });
      expect(Date.now() - started).toBeLessThan(10_000);
      for (let attempt = 0; attempt < 20 && !inner().endsWith("/frame-a"); attempt++) {
        await sleep(100);
      }
      expect(inner()).toMatch(/\/frame-a$/);
    });
  });

  describe("cancel", () => {
    test("does not scroll inside a frame after the click is cancelled", async () => {
      await open("/deep-frame");
      const ref = refOf(await snapshot(), 'button "Deep"');
      const original = CdpCDPSession.prototype.send;
      let reach = () => {};
      const reached = new Promise<void>((resolve) => (reach = resolve));
      let go = () => {};
      const gate = new Promise<void>((resolve) => (go = resolve));
      let armed = true;
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        if (method === "DOM.scrollIntoViewIfNeeded" && armed) {
          armed = false;
          reach();
          await gate;
        }
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const clicking = run({ command: "click", target: ref });
        await reached;
        const cancelling = halt("x-3");
        await sleep(100);
        go();
        expect((await cancelling).execution).toMatchObject({ state: "cancelled" });
        expect((await clicking).execution.state).toBe("cancelled");
      } finally {
        go();
        spy.mockRestore();
      }
      const inner = page.frames().find((frame) => frame.url().includes("/deep-inner"))!;
      expect(await inner.evaluate(() => window.scrollY)).toBe(0);
      expect(await inner.evaluate(() => document.title)).toBe("Deep inner");
    });

    test("does not scroll the page after a scroll command is cancelled", async () => {
      await open("/far");
      const original = CdpCDPSession.prototype.send;
      let reach = () => {};
      const reached = new Promise<void>((resolve) => (reach = resolve));
      let go = () => {};
      const gate = new Promise<void>((resolve) => (go = resolve));
      let trees = 0;
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        if (method === "Page.getFrameTree" && ++trees === 2) {
          reach();
          await gate;
        }
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const scrolling = run({ command: "scroll", direction: "down", amount: 500 });
        await reached;
        const cancelling = halt("x-2");
        await sleep(100);
        go();
        expect((await cancelling).execution).toMatchObject({ state: "cancelled" });
        expect((await scrolling).execution.state).toBe("cancelled");
      } finally {
        go();
        spy.mockRestore();
      }
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    });

    test("skips a frame that does not answer and keeps the tab", async () => {
      const quick = create({ limits: { responseDeadlineMs: 4000, frameReadMs: 1000 } });
      await open("/busy-frame", quick);
      await sleep(600);
      try {
        const body = await run({ command: "snapshot" }, {}, quick);
        expect(body.execution.state).toBe("completed");
        expect(body.results[0].snapshot).toContain("Outer");
        const tabs = await run({ command: "tab", action: "list" }, {}, quick);
        expect(tabs.results[0].tabs).toHaveLength(1);
      } finally {
        const inner = page
          .frames()
          .find((frame) => frame.url().includes("/busy-inner")) as unknown as
          | { client: { send(method: string): Promise<unknown> } }
          | undefined;
        await inner?.client.send("Runtime.terminateExecution").catch(() => undefined);
        quick.sessionEnded();
      }
    });

    test("leaves a stuck observe behind even after a click", async () => {
      const quick = create({ limits: { interruptGraceMs: 200 } });
      await open("/basic", quick);
      const ref = refOf(
        (await run({ command: "snapshot" }, {}, quick)).results[0].snapshot as string,
        'button "Save"',
      );
      const original = CdpCDPSession.prototype.send;
      let clicked = false;
      let unblock = () => {};
      const blocked = new Promise<void>((resolve) => (unblock = resolve));
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        if (
          method === "Input.dispatchMouseEvent" &&
          (params as { type?: string } | undefined)?.type === "mouseReleased"
        ) {
          clicked = true;
        }
        if (method === "Accessibility.getFullAXTree" && clicked) {
          await blocked;
        }
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const running = run(
          { command: "click", target: ref },
          { observe: { mode: "snapshot" } },
          quick,
        );
        for (let attempt = 0; attempt < 30 && !clicked; attempt++) {
          await sleep(100);
        }
        await sleep(300);
        const cancelled = await halt("x-3", quick);
        expect(cancelled.execution.state).toBe("cancelled");
        await running;
        expect(fake.endedByEngine).toBe(0);
        expect(page.isClosed()).toBe(false);
      } finally {
        unblock();
        spy.mockRestore();
        quick.sessionEnded();
      }
    });

    test("does not end a session that is already being released", async () => {
      await open("/counter");
      const spy = holdPress();
      try {
        const quick = create({
          limits: { interruptGraceMs: 200, responseDeadlineMs: 300, inputTimeoutMs: 20_000 },
        });
        const stuck = await run(
          { command: "click", target: { role: "button", name: "Add" } },
          {},
          quick,
        );
        const cancelling = quick.cancelExecution(SESSION, stuck.execution.id);
        await sleep(1000);
        fake.releasing = true;
        await cancelling;
        expect(fake.endedByEngine).toBe(0);
        quick.sessionEnded();
      } finally {
        spy.mockRestore();
      }
    });

    test("does not touch the tab of an earlier command when tab new gets stuck", async () => {
      const quick = create({ limits: { interruptGraceMs: 200 } });
      await open("/basic", quick);
      await run({ command: "tab", action: "new", url: `${base}/counter` }, {}, quick);
      const stuck = vi.spyOn(browser, "newPage").mockReturnValue(new Promise(() => {}));
      try {
        const running = run(
          [
            { command: "snapshot", tab: "t1" },
            { command: "tab", action: "new" },
          ],
          {},
          quick,
        );
        await sleep(500);
        const cancelled = await halt("x-3", quick);
        expect(cancelled.execution.state).toBe("cancelled");
        expect(cancelled.page).toMatchObject({ tab: "t1", title: "Basic" });
        await running;
        expect(page.isClosed()).toBe(false);
        expect(fake.endedByEngine).toBe(0);
      } finally {
        stuck.mockRestore();
        quick.sessionEnded();
      }
    });

    test("leaves a stuck read behind instead of closing the tab", async () => {
      const quick = create({ limits: { interruptGraceMs: 200 } });
      await open("/basic", quick);
      const original = CdpCDPSession.prototype.send;
      let unblock = () => {};
      const blocked = new Promise<void>((resolve) => (unblock = resolve));
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        if (method === "Accessibility.getFullAXTree") {
          await blocked;
        }
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const snapping = run({ command: "snapshot" }, {}, quick);
        await sleep(300);
        const cancelled = await halt("x-2", quick);
        expect(cancelled.execution.state).toBe("cancelled");
        await snapping;
        expect(fake.endedByEngine).toBe(0);
        expect(page.isClosed()).toBe(false);
        const tabs = await run({ command: "tab", action: "list" }, {}, quick);
        expect(tabs.results[0].tabs).toHaveLength(1);
      } finally {
        unblock();
        spy.mockRestore();
        quick.sessionEnded();
      }
    });

    test("stops a click stuck in a long script", async () => {
      const quick = create({ limits: { interruptGraceMs: 200 } });
      await open("/dialogs", quick);
      const text = (await run({ command: "snapshot" }, {}, quick)).results[0].snapshot as string;
      const clicking = run({ command: "click", target: refOf(text, 'button "Spin"') }, {}, quick);
      await sleep(300);
      const id = "x-3";
      const cancelled = await halt(id, quick);
      expect(cancelled.execution).toMatchObject({ id, state: "cancelled" });
      expect((await clicking).execution.state).toBe("cancelled");
      expect(fake.endedByEngine).toBe(0);
      const after = await run({ command: "snapshot" }, {}, quick);
      expect(after.results[0].snapshot).toContain('button "Spin"');
      quick.sessionEnded();
    });

    test("stops a cancelled page load without closing the tab", async () => {
      const uncached = await puppeteer.launch({
        executablePath: chrome,
        headless: true,
        args: [
          "--no-sandbox",
          "--host-resolver-rules=MAP *.test 127.0.0.1",
          "--disable-back-forward-cache",
        ],
      });
      try {
        fake.current = uncached;
        const quick = create({ limits: { responseDeadlineMs: 300 } });
        const home = `${base}/basic?again=9000`;
        await open("/basic?again=9000", quick);
        const cancel = async (command: Record<string, unknown>) => {
          const running = await run(command, {}, quick);
          expect(running.execution.state, JSON.stringify(command)).toBe("running");
          const started = Date.now();
          await halt(running.execution.id, quick);
          const done = await finished(running.execution.id, quick);
          expect(done.execution.state).toBe("cancelled");
          expect(Date.now() - started).toBeLessThan(3000);
          const listed = await run({ command: "tab", action: "list" }, {}, quick);
          return (listed.results[0].tabs as Array<{ url: string }>).map((tab) => tab.url);
        };
        expect(await cancel({ command: "reload" })).toEqual([home]);
        expect(await cancel({ command: "navigate", url: `${base}/slow?ms=9000` })).toEqual([home]);
        await open("/forms", quick);
        expect(await cancel({ command: "back" })).toEqual([`${base}/forms`]);
        const tabs = await cancel({ command: "tab", action: "new", url: `${base}/slow?ms=9000` });
        expect(tabs).toHaveLength(2);
        expect(tabs[0]).toBe(`${base}/forms`);
        quick.sessionEnded();
      } finally {
        await uncached.close();
      }
    });

    test("moves on when a stop step hangs", async () => {
      const stuck = vi.spyOn(Tab.prototype, "stopLoading").mockReturnValue(new Promise(() => {}));
      try {
        const quick = create({ limits: { interruptGraceMs: 200, responseDeadlineMs: 300 } });
        await open("/dialogs", quick);
        const text = (await run({ command: "snapshot" }, {}, quick)).results[0].snapshot as string;
        const spinning = await run(
          { command: "click", target: refOf(text, 'button "Spin"') },
          {},
          quick,
        );
        const started = Date.now();
        const cancelled = await halt(spinning.execution.id, quick);
        expect(cancelled.execution.state).toBe("cancelled");
        expect(Date.now() - started).toBeLessThan(5000);
        quick.sessionEnded();
      } finally {
        stuck.mockRestore();
      }
    });

    test("does not end a newer session when a stuck command finally gives up", async () => {
      await open("/counter");
      const spy = holdPress();
      try {
        const quick = create({
          limits: { interruptGraceMs: 200, responseDeadlineMs: 300, inputTimeoutMs: 20_000 },
        });
        const stuck = await run(
          { command: "click", target: { role: "button", name: "Add" } },
          {},
          quick,
        );
        const cancelling = quick.cancelExecution(SESSION, stuck.execution.id);
        await sleep(1000);
        quick.prepare("s2");
        quick.browserReady();
        await cancelling;
        expect(fake.endedByEngine).toBe(0);
        quick.sessionEnded();
      } finally {
        spy.mockRestore();
      }
    });

    test("cancels an execution that has not started", async () => {
      const slow = run({ command: "navigate", url: `${base}/slow?ms=3000` });
      await sleep(50);
      const queued = send({ commands: { command: "snapshot" } });
      await sleep(50);
      const cancelled = await halt("x-2");
      expect(cancelled).toMatchObject({
        state: "cancelled",
        effect: "none",
        ran: 0,
        stopped: { code: "cancelled" },
      });
      expect(((await queued).body as unknown as Envelope).execution.state).toBe("cancelled");
      expect((await slow).execution.state).toBe("completed");
    });
    test("stops a cancelled wait or typing without closing the tab", async () => {
      const quick = create({ limits: { responseDeadlineMs: 300 } });
      await open("/forms", quick);
      for (const command of [
        { command: "wait", target: "#never", timeout: 30000 },
        { command: "type", target: { label: "Name" }, text: "x".repeat(40), delay: 500 },
      ]) {
        const running = await run(command, {}, quick);
        expect(running.execution.state).toBe("running");
        const started = Date.now();
        await halt(running.execution.id, quick);
        const done = await finished(running.execution.id, quick);
        expect(done.execution.state).toBe("cancelled");
        expect(Date.now() - started).toBeLessThan(8000);
        const listed = await run({ command: "tab", action: "list" }, {}, quick);
        expect(listed.results[0].tabs).toHaveLength(1);
      }
      const typed = await page.evaluate(
        () => (document.querySelector('[aria-label="Name"]') as HTMLInputElement).value,
      );
      expect(typed.length).toBeLessThan("old".length + 40);
      quick.sessionEnded();
    });
  });

  describe("record cleanup", () => {
    test("clears records of expired afters when the records are full", async () => {
      let offset = 0;
      const small = create({ limits: { maxRecords: 3 }, now: () => Date.now() + offset });
      const start = (await send({ commands: { command: "tab", action: "list" } }, "k0", small))
        .body as unknown as Envelope;
      const one = await run({ command: "tab", action: "list" }, { after: start.next }, small);
      await run({ command: "tab", action: "list" }, { after: one.next }, small);
      expect(
        (await send({ commands: { command: "tab", action: "list" } }, "k1", small)).status,
      ).toBe(429);
      offset = 10 * 60_000;
      const fresh = await send({ commands: { command: "tab", action: "list" } }, "k2", small);
      expect(fresh.status).toBe(200);
      const next = (fresh.body as unknown as Envelope).next;
      const followed = await send(
        { commands: { command: "tab", action: "list" }, after: next },
        undefined,
        small,
      );
      expect(followed.status).toBe(200);
      const stale = await send(
        { commands: { command: "tab", action: "list" }, after: one.next },
        undefined,
        small,
      );
      expect(stale.status).toBe(422);
      expect(stale.body).toMatchObject({ error: { code: "invalid_operation_token" } });
    });

    test("frees header key records an hour after they finish when the records are full", async () => {
      let offset = 0;
      const small = create({ limits: { maxRecords: 3 }, now: () => Date.now() + offset });
      const list = { command: "tab", action: "list" };
      let next = (await run(list, {}, small)).next;
      for (const key of ["k1", "k2", "k3"]) {
        const response = await send({ commands: list, after: next }, key, small);
        expect(response.status).toBe(200);
        next = (response.body as unknown as Envelope).next;
      }
      offset = 30 * 60_000;
      expect((await send({ commands: list }, "k4", small)).status).toBe(429);
      offset = 61 * 60_000;
      expect((await send({ commands: list }, "k5", small)).status).toBe(200);
      const again = await send({ commands: list }, "k5", small);
      expect(again.body).toMatchObject({ execution: { replayed: true } });
      small.sessionEnded();
    });

    test("keeps a header key record after its after expires", async () => {
      let offset = 0;
      const small = create({ limits: { maxRecords: 3 }, now: () => Date.now() + offset });
      await open("/counter", small);
      const text = (await run({ command: "snapshot" }, {}, small)).results[0].snapshot as string;
      const start = await run({ command: "tab", action: "list" }, {}, small);
      const click = { command: "click", target: refOf(text, 'button "Add"') };
      const first = await send({ commands: click, after: start.next }, "click-1", small);
      expect(first.status).toBe(200);
      await send({ commands: { command: "tab", action: "list" } }, "k-a", small);
      await send({ commands: { command: "tab", action: "list" } }, "k-b", small);
      offset = 10 * 60_000;
      await send({ commands: { command: "tab", action: "list" } }, "k-c", small);
      let retry = await send({ commands: click, after: start.next }, "click-1", small);
      if (retry.status === 422) {
        const next = (retry.body as unknown as Envelope).next;
        retry = await send({ commands: click, after: next }, "click-1", small);
      }
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ execution: { replayed: true } });
      expect(await count()).toBe(1);
    });

    test("does not run a request whose after the cleanup just dropped", async () => {
      let offset = 0;
      const small = create({ limits: { maxRecords: 3 }, now: () => Date.now() + offset });
      await open("/counter", small);
      const start = (await send({ commands: { command: "tab", action: "list" } }, "k0", small))
        .body as unknown as Envelope;
      const one = await run({ command: "tab", action: "list" }, { after: start.next }, small);
      const two = await run({ command: "tab", action: "list" }, { after: one.next }, small);
      offset = 6 * 60_000;
      const click = {
        commands: { command: "click", target: { role: "button", name: "Add" } },
        after: two.next,
      };
      await send(click, undefined, small);
      let retry = await send(click, undefined, small);
      if (retry.status === 422) {
        const next = (retry.body as unknown as Envelope).next;
        retry = await send({ ...click, after: next }, undefined, small);
      }
      expect(retry.status).toBe(200);
      expect(await count()).toBe(1);
    });

    test("replays an after retry when its Idempotency-Key record expired", async () => {
      const quick = create({ limits: { responseDeadlineMs: 300 } });
      await open("/counter", quick);
      const start = await run({ command: "tab", action: "list" }, {}, quick);
      const click = {
        commands: { command: "click", target: { role: "button", name: "Add" } },
        after: start.next,
      };
      const busy = await run({ command: "wait", ms: 1000 }, {}, quick);
      expect((await send(click, "key-1", quick)).status).toBe(429);
      await finished(busy.execution.id, quick);
      const ran = (await send(click, "key-2", quick)).body as unknown as Envelope;
      const again = (await send(click, "key-1", quick)).body as unknown as Envelope;
      expect(again.execution).toMatchObject({ id: ran.execution.id, replayed: true });
      expect(await count()).toBe(1);
    });

    test("drops large bodies first when they pass the budget", async () => {
      const small = create({ limits: { maxBodyBytes: 200 } });
      await open("/basic", small);
      const first = await send({ commands: { command: "snapshot" } }, "body-1", small);
      expect((first.body as unknown as Envelope).results[0].snapshot).toBeDefined();
      await send({ commands: { command: "snapshot" } }, "body-2", small);
      const replay = (await send({ commands: { command: "snapshot" } }, "body-1", small))
        .body as unknown as Envelope;
      expect(replay).toMatchObject({ bodyExpired: true, execution: { replayed: true } });
      expect(replay.results[0].snapshot).toBeUndefined();
    });
  });
});
