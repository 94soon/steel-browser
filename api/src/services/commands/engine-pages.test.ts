import { ProtocolError } from "puppeteer-core";
import { CdpCDPSession } from "puppeteer-core/internal/cdp/CDPSession.js";
import { describe, expect, test, vi } from "vitest";
import {
  describeWithChrome,
  useEngine,
  refOf,
  sleep,
  base,
  other,
  page,
  engine,
  files,
  outside,
  create,
  send,
  run,
  refused,
  changedSince,
  halt,
  open,
  snapshot,
  click,
  finished,
  press,
  count,
  type Envelope,
} from "./__tests__/engine-harness.js";

describeWithChrome("command engine: pages", () => {
  useEngine();

  describe("snapshot and click", () => {
    test("renders roles, names, and refs", async () => {
      await open("/basic");
      const text = await snapshot();
      expect(text).toMatch(/- heading "Account" \[level=1, ref=e\d+\]/);
      expect(text).toMatch(/- textbox "Name" \[ref=e\d+\]/);
      expect(text).toMatch(/- button "Save" \[ref=e\d+\]/);
      expect(text).toMatch(/- link "Next page" \[ref=e\d+\]/);
    });

    test("leaves out bullets, line breaks, and text its control already names", async () => {
      await open("/tidy");
      const text = await snapshot();
      for (const noise of ["ListMarker", "LineBreak", "LabelText", "Legend"]) {
        expect(text).not.toContain(noise);
      }
      expect(text).toMatch(/- textbox "Telephone:" \[ref=e\d+\]/);
      expect(text).toMatch(/- group "Size"/);
      expect(text).toMatch(/- radio "Small" \[checked=false, ref=e\d+\]/);
      expect(text).toMatch(/- button "Register" \[ref=e\d+\]/);
      for (const named of ["Telephone", "Size", "Small", "Register"]) {
        expect(text.split(named)).toHaveLength(2);
      }
      for (const kept of ["First", "Second", "one", "two", "1"]) {
        expect(text).toContain(`StaticText "${kept}"`);
      }
    });

    test("does not press another control inside the element it clicks", async () => {
      await open("/close-account");
      const body = await run({ command: "click", target: { label: "Close account" } });
      expect(body.results[0], JSON.stringify(body.results[0])).toMatchObject({ ok: true });
      expect(await page.title()).toBe("Close account");
      await open("/close-account-full");
      const full = await run({ command: "click", target: { label: "Danger zone" } });
      expect(full.results[0], JSON.stringify(full.results[0])).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "covered" },
      });
      expect(full.results[0].error!.message).toContain("Yes, close it");
      expect(await page.title()).toBe("Close account");
    });

    test("says when a string target is not a valid CSS selector", async () => {
      await open("/basic");
      const meant = await run({ command: "fill", target: "label=Name", value: "x" });
      expect(meant.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: {
          code: "invalid_argument",
          message:
            'The locator css="label=Name" is not a valid CSS selector. To find by label, use the locator {"label": "..."}.',
        },
      });
      const broken = await run({ command: "click", target: "button[" });
      expect(broken.results[0].error).toMatchObject({
        code: "invalid_argument",
        message: 'The locator css="button[" is not a valid CSS selector.',
      });
    });

    test("refuses a locator that matches several elements unless nth picks one", async () => {
      await open("/ambiguous");
      for (const target of [{ text: "Save" }, { role: "button", name: "Save" }]) {
        const body = await run({ command: "click", target });
        expect(body.results[0], JSON.stringify(target)).toMatchObject({
          ok: false,
          effect: "none",
          error: { code: "invalid_argument", reason: "ambiguous" },
        });
      }
      expect(await page.title()).toBe("Ambiguous");
      await run({ command: "click", target: { text: "Save", nth: 1 } });
      expect(await page.title()).toBe("second");
      const send = await run({ command: "click", target: { text: "Send" } });
      expect(send.results[0], JSON.stringify(send.results[0])).toMatchObject({ ok: true });
      expect(await page.title()).toBe("send");
      const count = await run({ command: "get", what: "count", target: { text: "Save" } });
      expect(count.results[0]).toMatchObject({ value: 2 });
    });

    test("reads labels inside the shadow root of the field", async () => {
      await open("/shadow-label");
      await run({ command: "fill", target: { label: "Email" }, value: "a@b.c" });
      expect(await page.title()).toBe("email a@b.c");
      await run({ command: "fill", target: { label: "Phone" }, value: "123" });
      expect(await page.title()).toBe("phone 123");
    });

    test("does not treat a card with a hidden checkbox inside as a checkbox", async () => {
      await open("/card-check");
      const text = await snapshot({ interactive: true });
      expect(text).not.toContain("checkbox");
      const checked = await run({ command: "check", target: { css: "#deep" } });
      expect(checked.results[0], JSON.stringify(checked.results[0])).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "not_checkable" },
      });
      const shallow = await run({ command: "check", target: { css: "#shallow" } });
      expect(shallow.results[0], JSON.stringify(shallow.results[0])).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable" },
      });
      expect(await page.title()).toBe("Card check");
    });

    test("refuses disabled controls instead of reporting a click", async () => {
      await open("/disabled-controls");
      const refused = [
        { command: "click", target: { role: "button", name: "Locked", exact: true } },
        { command: "click", target: { text: "Aria locked" } },
        { command: "check", target: { label: "Off" } },
        { command: "upload", target: { label: "Attach" }, files: "report.txt" },
      ];
      for (const command of refused) {
        const body = await run(command);
        expect(body.results[0], JSON.stringify(command)).toMatchObject({
          ok: false,
          effect: "none",
          error: { code: "not_actionable", reason: "disabled" },
        });
      }
      expect(await page.title()).toBe("Disabled");
    });

    test("keeps the refs a snapshot shows when the page has more than the ref limit", async () => {
      const small = create({ limits: { maxRefs: 5 } });
      await open("/many-buttons", small);
      const text = (await run({ command: "snapshot" }, {}, small)).results[0].snapshot as string;
      const clicked = await run(
        { command: "click", target: refOf(text, 'button "B1"') },
        {},
        small,
      );
      expect(clicked.results[0], JSON.stringify(clicked.results[0])).toMatchObject({ ok: true });
      expect(await page.title()).toBe("B1");
      small.sessionEnded();
    });

    test("keeps every ref a find returns when there are more than the ref limit", async () => {
      const small = create({ limits: { maxRefs: 5 } });
      await open("/many-buttons", small);
      const found = await run({ command: "find", target: { role: "button" } }, {}, small);
      const matches = found.results[0].matches as Array<{ ref: string; name: string }>;
      expect(matches).toHaveLength(8);
      const clicked = await run({ command: "click", target: matches[0].ref }, {}, small);
      expect(clicked.results[0], JSON.stringify(clicked.results[0])).toMatchObject({ ok: true });
      expect(await page.title()).toBe("B1");
      small.sessionEnded();
    });

    test("keeps a ref that find returned for a hidden element once it shows", async () => {
      await open("/hidden-later");
      const found = await run({ command: "find", target: { css: "#later" } });
      const ref = (found.results[0].matches as Array<{ ref: string }>)[0].ref;
      await page.evaluate(() => (document.getElementById("later")!.style.display = ""));
      const clicked = await run({ command: "click", target: ref });
      expect(clicked.results[0], JSON.stringify(clicked.results[0])).toMatchObject({ ok: true });
      expect(await page.title()).toBe("later");
    });

    test("keeps a ref outside lists when text next to it changes", async () => {
      await open("/status-row");
      const ref = refOf(await snapshot(), 'button "Save"');
      await page.evaluate(() => (document.getElementById("status")!.textContent = "Saved 4"));
      const clicked = await run({ command: "click", target: ref });
      expect(clicked.results[0], JSON.stringify(clicked.results[0])).toMatchObject({ ok: true });
      expect(await page.title()).toBe("saved");
    });

    test("leaves the mouse helper out of locators and html", async () => {
      await open("/with-cursor");
      const count = await run({ command: "get", what: "count", target: { css: "div" } });
      expect(count.results[0]).toMatchObject({ value: 2 });
      const html = await run({ command: "get", what: "html", target: "body" });
      expect(String(html.results[0].value)).toContain("Two");
      expect(String(html.results[0].value)).not.toContain("__cursor__");
    });

    test("reads only the text a person can see", async () => {
      await open("/hidden-text");
      const text = await run({ command: "get", what: "text", target: "#t" });
      expect(text.results[0]).toMatchObject({ ok: true, value: "" });
    });

    test("waits on a locator that matches several hidden elements", async () => {
      await open("/hidden-pair");
      const hidden = await run({
        command: "wait",
        target: { text: "Retry" },
        state: "hidden",
        timeout: 1000,
      });
      expect(hidden.results[0], JSON.stringify(hidden.results[0])).toMatchObject({ ok: true });
      const none = await run({ command: "is", what: "visible", target: { text: "Retry" } });
      expect(none.results[0], JSON.stringify(none.results[0])).toMatchObject({ value: false });
      await page.evaluate(() =>
        setTimeout(() => (window as unknown as { reveal(): void }).reveal(), 300),
      );
      const visible = await run({
        command: "wait",
        target: { text: "Retry" },
        state: "visible",
        timeout: 3000,
      });
      expect(visible.results[0], JSON.stringify(visible.results[0])).toMatchObject({ ok: true });
      const some = await run({ command: "is", what: "visible", target: { text: "Retry" } });
      expect(some.results[0], JSON.stringify(some.results[0])).toMatchObject({ value: true });
    });

    test("treats a hidden element's ref as still in the page", async () => {
      await open("/basic");
      const ref = refOf(await snapshot(), 'button "Save"');
      await page.evaluate(() => (document.querySelector("button")!.style.display = "none"));
      const visible = await run({ command: "is", what: "visible", target: ref });
      expect(visible.results[0], JSON.stringify(visible.results[0])).toMatchObject({
        ok: true,
        value: false,
      });
      const gone = await run({ command: "wait", target: ref, state: "detached", timeout: 500 });
      expect(gone.results[0], JSON.stringify(gone.results[0])).toMatchObject({
        ok: false,
        error: { code: "timeout" },
      });
      const hidden = await run({ command: "wait", target: ref, state: "hidden", timeout: 500 });
      expect(hidden.results[0]).toMatchObject({ ok: true });
    });

    test("reports the box of an element in a cross-origin frame in page coordinates", async () => {
      await open("/offset-frame");
      const ref = refOf(await snapshot(), 'button "Inside"');
      const body = await run({ command: "get", what: "box", target: ref });
      const box = body.results[0].value as { x: number; y: number; width: number; height: number };
      const inner = page.frames().find((frame) => frame.url().includes("/offset-inner"))!;
      const expected = (await (await inner.$("button"))!.boundingBox())!;
      expect(Math.abs(box.x - expected.x), JSON.stringify(box)).toBeLessThan(1);
      expect(Math.abs(box.y - expected.y), JSON.stringify(box)).toBeLessThan(1);
      expect(box.y).toBeGreaterThan(140);
    });

    test("gives the same node the same ref and clicks it", async () => {
      await open("/basic");
      const first = refOf(await snapshot(), 'button "Save"');
      const second = refOf(await snapshot(), 'button "Save"');
      expect(second).toBe(first);
      expect(await click(first)).toMatchObject({ ok: true, effect: "applied" });
      expect(await page.title()).toBe("saved");
    });

    test("rejects a ref whose node was replaced", async () => {
      await open("/replace");
      const old = refOf(await snapshot(), 'button "Delete"');
      await page.evaluate(() =>
        (window as unknown as { replaceButton: () => void }).replaceButton(),
      );
      expect(await click(old)).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "stale_ref", reason: "detached" },
      });
      const fresh = refOf(await snapshot(), 'button "Delete"');
      expect(fresh).not.toBe(old);
      expect(await click(fresh)).toMatchObject({ ok: true });
      expect(await page.title()).toBe("second");
    });

    test("gives refs to date, time, and color inputs and to summary", async () => {
      await open("/pickers");
      const text = await snapshot({ interactive: true });
      for (const line of [
        'Date "Day"',
        'InputTime "Slot"',
        'ColorWell "Tint"',
        'DisclosureTriangle "More"',
      ]) {
        expect(text).toMatch(new RegExp(`${line} \\[[^\\]]*ref=e\\d+\\]`));
      }
      const body = await run([
        { command: "fill", target: refOf(text, 'Date "Day"'), value: "2026-10-22" },
        { command: "click", target: refOf(text, 'DisclosureTriangle "More"') },
        { command: "get", what: "value", target: refOf(text, 'Date "Day"') },
      ]);
      expect(body.results[2], JSON.stringify(body.results)).toMatchObject({
        ok: true,
        value: "2026-10-22",
      });
      expect(await page.evaluate(() => document.querySelector("details")!.open)).toBe(true);
    });

    test("finds cursor-interactive elements without touching the DOM", async () => {
      await open("/cursor");
      const text = await snapshot({ interactive: true });
      expect(text).toMatch(/"Open card" \[ref=e\d+\] clickable \[cursor:pointer\]/);
      expect(
        await page.evaluate(() => (window as unknown as { mutations: number }).mutations),
      ).toBe(0);
      expect(await click(refOf(text, "Open card"))).toMatchObject({ ok: true });
      expect(await page.title()).toBe("card");
    });

    test("notices a reused row in a virtual list", async () => {
      await open("/virtual");
      const deleteRef = refOf(await snapshot(), 'button "Delete"');
      expect(await click(deleteRef)).toMatchObject({ ok: true });
      expect(await page.title()).toBe("deleted Item 0");
      await page.evaluate(() => (window as unknown as { shift: () => void }).shift());
      expect(await click(deleteRef)).toMatchObject({
        ok: false,
        error: { code: "stale_ref", reason: "content_changed" },
      });
    });

    test("notices a reused card when the card itself is the ref", async () => {
      await open("/mail-cards");
      const lines = (await snapshot()).split("\n");
      const above = (fragment: string) =>
        lines[lines.findIndex((line) => line.includes(fragment)) - 1].match(/ref=(e\d+)/)![1];
      const card = above("Email 0");
      const note = above("Note 0");
      await page.evaluate(() => (window as unknown as { shift: () => void }).shift());
      for (const ref of [card, note]) {
        const result = await click(ref);
        expect(result, `${ref} ${JSON.stringify(result)}`).toMatchObject({
          ok: false,
          error: { code: "stale_ref", reason: "content_changed" },
        });
      }
      expect(await page.title()).toBe("Inbox");
    });

    test("notices a reused row in a list without roles", async () => {
      await open("/rows");
      const archive = refOf(await snapshot(), 'button "Archive"');
      await page.evaluate(() => (window as unknown as { shift: () => void }).shift());
      expect(await click(archive)).toMatchObject({
        ok: false,
        error: { code: "stale_ref", reason: "content_changed" },
      });
    });

    test("keeps a ref inside a list item that holds nested tables", async () => {
      await open("/table-item");
      expect(await click(refOf(await snapshot(), 'button "Open"'))).toMatchObject({ ok: true });
      expect(await page.title()).toBe("opened");
    });

    test("keeps a ref when text is only added around it", async () => {
      await open("/rows");
      const archive = refOf(await snapshot(), 'button "Archive"');
      await page.evaluate(() => (window as unknown as { badge: () => void }).badge());
      expect(await click(archive)).toMatchObject({ ok: true });
      expect(await page.title()).toBe("archived Order 1000");
    });

    test("keeps refs when the fields next to them change", async () => {
      await open("/edit");
      const text = await snapshot({ interactive: true });
      const body = await run([
        { command: "fill", target: refOf(text, 'textbox "Name"'), value: "new" },
        { command: "fill", target: "#notes", value: "second draft" },
        { command: "fill", target: refOf(text, 'textbox "Task"'), value: "Buy bread" },
        { command: "click", target: refOf(text, 'button "Keep"') },
        { command: "get", what: "title" },
        { command: "click", target: refOf(text, 'button "Save"') },
        { command: "get", what: "title" },
      ]);
      expect(body.execution.state, JSON.stringify(body.results)).toBe("completed");
      expect(body.results[4].value).toBe("kept Buy bread");
      expect(body.results[6].value).toBe("saved new second draft");
    });

    test("does not click on a page that hovering navigated to", async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await open("/hover-leave");
        const result = await click(refOf(await snapshot(), 'button "Save"'));
        expect(result.ok, JSON.stringify(result)).toBe(false);
        await sleep(300);
        expect(await page.title()).not.toBe("deleted");
      }
    });

    test("does not click a ref whose item changed when the mouse moved onto it", async () => {
      await open("/recycle-hover");
      const result = await click(refOf(await snapshot(), 'button "Delete"'));
      expect(result).toMatchObject({
        ok: false,
        effect: "applied",
        error: { code: "stale_ref", reason: "content_changed" },
      });
      expect(await page.title()).toBe("Recycle");
    });

    test("does not click a ref in a long card that changed when the mouse moved onto it", async () => {
      await open("/long-cards");
      const result = await click(refOf(await snapshot(), 'button "Open"'));
      expect(result).toMatchObject({
        ok: false,
        effect: "applied",
        error: { code: "stale_ref", reason: "content_changed" },
      });
      expect(await page.title()).toBe("Cards");
    });

    test("keeps a ref's content check when a snapshot finishes after its execution", async () => {
      const short = create({ limits: { executionLimitMs: 400 } });
      await open("/order-row", short);
      const first = await run({ command: "snapshot" }, {}, short);
      const ref = refOf(first.results[0].snapshot as string, 'button "Delete"');
      await page.evaluate(() => (document.querySelector("span")!.textContent = "Order B"));
      const original = CdpCDPSession.prototype.send;
      let delayed = false;
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        if (method === "Accessibility.getFullAXTree" && !delayed) {
          delayed = true;
          await sleep(1000);
        }
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const late = await run({ command: "snapshot" }, {}, short);
        expect(late.execution.state).toBe("timeout");
        await sleep(1500);
      } finally {
        spy.mockRestore();
      }
      const clicked = await run({ command: "click", target: ref }, {}, short);
      expect(clicked.results[0]).toMatchObject({
        ok: false,
        error: { code: "stale_ref", reason: "content_changed" },
      });
      expect(await page.title()).toBe("Orders");
      short.sessionEnded();
    });

    test("keeps a ref's content check when a later snapshot did not show it", async () => {
      await open("/order-row");
      const ref = refOf(await snapshot(), 'button "Delete"');
      await page.evaluate(() => (document.querySelector("span")!.textContent = "Order B"));
      const shallow = await run({ command: "snapshot", depth: 0 });
      expect(shallow.results[0].snapshot).not.toContain(ref);
      const result = await click(ref);
      expect(result).toMatchObject({
        ok: false,
        error: { code: "stale_ref", reason: "content_changed" },
      });
      expect(await page.title()).toBe("Orders");
    });

    test("keeps the ref of a cell whose input value changed", async () => {
      await open("/cell-input");
      const text = await snapshot();
      const cell = refOf(text, "cell");
      await run({ command: "fill", target: { label: "Qty" }, value: "5" });
      const read = await run({ command: "get", what: "text", target: cell });
      expect(read.results[0]).toMatchObject({ ok: true });
    });

    test("clicks and hovers the visible part of a clipped element", async () => {
      await open("/clipped");
      const hovered = await run({ command: "hover", target: { role: "button", name: "Tall" } });
      expect(hovered.results[0]).toMatchObject({ ok: true });
      expect(await page.title()).toBe("hovered");
      const clicked = await run({ command: "click", target: { role: "button", name: "Tall" } });
      expect(clicked.results[0]).toMatchObject({ ok: true });
      expect(await page.title()).toBe("clicked");
    });

    test("refuses to click when hovering uncovers something on top", async () => {
      await open("/hover-cover");
      const result = await click(refOf(await snapshot(), 'button "Save"'));
      expect(result).toMatchObject({
        ok: false,
        effect: "applied",
        error: { code: "not_actionable", reason: "covered" },
      });
      expect(result.error!.message).toContain('id="menu"');
      expect(await page.title()).toBe("Hover cover");
    });

    test("reports the scroll before a click that something covers", async () => {
      await open("/covered-far");
      const before = await run({ command: "tab", action: "list" });
      const body = await run({ command: "click", target: "#far" });
      expect(body.results[0]).toMatchObject({
        ok: false,
        effect: "applied",
        error: { code: "not_actionable", reason: "covered" },
      });
      expect(await changedSince(before.next)).toBe(true);
    });

    test("refuses to click a covered element", async () => {
      await open("/covered");
      const result = await click(refOf(await snapshot(), 'button "Buy"'));
      expect(result).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "covered" },
      });
      expect(await page.title()).toBe("");
    });

    test("keeps only lines with refs or values and their ancestors when compact", async () => {
      await open("/outline");
      const full = await snapshot();
      expect(full).toMatch(/- textbox "Notes" \[ref=e\d+\]: line one\\nline two/);
      expect(full.split("\n")).not.toContain("line two");
      const body = await run({ command: "snapshot", compact: true });
      const compact = body.results[0].snapshot as string;
      expect(compact.match(/- listitem/g)).toHaveLength(1);
      expect(compact).toMatch(/- link "link" \[ref=e\d+\]/);
      expect(compact).not.toContain("Note: plain text");
    });

    test("tells what covers an element and clicks through what does not", async () => {
      await open("/cover");
      const covered = await click(refOf(await snapshot(), 'button "Inner"'));
      expect(covered).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "covered" },
      });
      expect(covered.error!.message).toContain('id="card"');
      expect(
        (await run({ command: "click", target: { css: "#icon span" } })).results[0],
      ).toMatchObject({ ok: true });
      expect(await page.title()).toBe("icon");
      expect(
        (await run({ command: "click", target: { role: "link", name: "wrapped link here" } }))
          .results[0],
      ).toMatchObject({
        ok: true,
      });
      expect(await page.title()).toBe("wrapped");
      expect(
        (await run({ command: "click", target: { label: "Field" } })).results[0],
      ).toMatchObject({
        ok: true,
      });
      expect(await page.title()).toBe("field");
      const story = await run({
        command: "click",
        target: { role: "heading", name: "Story title" },
      });
      expect(story.results[0]).toMatchObject({ ok: true });
      expect(await page.title()).toBe("stretched");
      const low = await click(refOf(await snapshot(), 'button "Low"'));
      expect(low).toMatchObject({ ok: true });
      expect(await page.title()).toBe("low");
      const shaded = await click(refOf(await snapshot(), 'button "Shaded"'));
      expect(shaded).toMatchObject({ ok: false, error: { reason: "covered" } });
      expect(await page.title()).toBe("low");
    });

    test("clicks refs inside large items and inside list items of an iframe", async () => {
      await open("/long");
      expect(await click(refOf(await snapshot(), 'link "Read more"'))).toMatchObject({ ok: true });
      expect(await page.title()).toBe("read more");
      await open("/frame-item");
      expect(await click(refOf(await snapshot(), 'button "Go"'))).toMatchObject({ ok: true });
      expect(await page.title()).toBe("inner item");
    });

    test("snapshots and clicks inside a same-origin iframe", async () => {
      await open("/frame");
      const text = await snapshot();
      expect(text).toMatch(/- Iframe \[ref=e\d+\]\n\s+- button "Inner" \[ref=e\d+\]/);
      expect(await click(refOf(text, 'button "Inner"'))).toMatchObject({ ok: true });
      expect(await page.title()).toBe("inner");
    });

    test("snapshots and clicks inside a cross-origin iframe", async () => {
      await open("/oopif");
      const text = await snapshot();
      expect(await click(refOf(text, 'button "Remote"'))).toMatchObject({ ok: true });
      const frame = page.frames().find((candidate) => candidate.url().endsWith("/remote"));
      expect(await frame?.evaluate(() => document.body.dataset.clicked)).toBe("yes");
    });

    test("checks the parent page before clicking inside a cross-origin iframe", async () => {
      const clicked = async (fixture: string) => {
        const frame = page.frames().find((candidate) => candidate.url().endsWith(fixture))!;
        return frame.evaluate(() => document.body.dataset.clicked ?? "");
      };
      await open("/oopif-cover");
      const covered = await click(refOf(await snapshot(), 'button "Remote"'));
      expect(covered).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "covered" },
      });
      expect(covered.error!.message).toContain('id="cover"');
      expect(await clicked("/remote?cover")).toBe("");
      await open("/oopif-low");
      expect(await click(refOf(await snapshot(), 'button "Remote"'))).toMatchObject({ ok: true });
      expect(await clicked("/remote?low")).toBe("yes");
    });

    test("maps click points through scaled cross-origin iframes", async () => {
      const clicked = async (fixture: string) => {
        const frame = page.frames().find((candidate) => candidate.url().endsWith(fixture))!;
        return frame.evaluate(() => document.body.dataset.clicked ?? "");
      };
      await open("/scaled-cover");
      expect(await click(refOf(await snapshot(), 'button "Remote"'))).toMatchObject({
        ok: false,
        error: { code: "not_actionable", reason: "covered" },
      });
      expect(await clicked("/remote-corner")).toBe("");
      await open("/scaled-far");
      expect(await click(refOf(await snapshot(), 'button "Remote"'))).toMatchObject({ ok: true });
      expect(await clicked("/remote-far")).toBe("yes");
    });

    test("reads and targets an iframe with role presentation", async () => {
      await open("/presentational-frame");
      await sleep(200);
      const text = await snapshot();
      expect(text).toContain('button "Inner"');
      const body = await run({
        command: "click",
        target: { text: "Inner" },
        frame: refOf(text, "Iframe"),
      });
      expect(body.results[0]).toMatchObject({ ok: true });
      expect(await page.title()).toBe("inner");
    });

    test("invalidates refs after navigation", async () => {
      await open("/basic");
      const old = refOf(await snapshot(), 'button "Save"');
      await open("/basic");
      expect(await click(old)).toMatchObject({
        ok: false,
        error: { code: "stale_ref", reason: "detached" },
      });
      expect(refOf(await snapshot(), 'button "Save"')).not.toBe(old);
    });

    test("stops a batch at the first failure", async () => {
      const body = await run([{ command: "click", target: "e999" }, { command: "snapshot" }]);
      expect(body.results).toEqual([
        expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "stale_ref" }),
        }),
      ]);
      expect(body.execution).toMatchObject({ state: "failed", effect: "none", ran: 1 });
    });

    test("observes a snapshot after the commands", async () => {
      await open("/basic");
      const ref = refOf(await snapshot(), 'button "Save"');
      const body = await run(
        { command: "click", target: ref },
        { observe: { mode: "snapshot", interactive: true } },
      );
      expect(body.observe?.snapshotId).toMatch(/^s-\d+$/);
      expect(body.observe?.snapshot).toContain(`button "Save" [ref=${ref}]`);
    });
  });

  describe("targets", () => {
    test("refuses blank locators and fields the request would ignore", async () => {
      await open("/locators");
      for (const commands of [
        { command: "click", target: { text: "   " } },
        { command: "click", target: "  " },
        { command: "click", target: { text: "Save", name: "Close" } },
      ]) {
        const response = await send({ commands });
        expect(response.status, JSON.stringify(commands)).toBe(400);
      }
      await refused(
        { command: "wait", text: "Save", state: "hidden" },
        "state works only with target",
      );
      await refused({ command: "find", target: { text: "Save", name: "Close" } });
      expect(await page.title()).toBe("Locators");
    });

    test("refuses fields it does not know", async () => {
      const list = { command: "tab", action: "list" };
      expect((await send({ commands: list, aftr: "op_typo" })).status).toBe(400);
      expect((await send({ commands: { command: "snapshot", interactiv: true } })).status).toBe(
        400,
      );
      expect(
        (await send({ commands: list, observe: { mode: "snapshot", interactiv: true } })).status,
      ).toBe(400);
    });

    test("acts on locators", async () => {
      await open("/locators");
      const cases: Array<[unknown, string]> = [
        [{ role: "button", name: "Save" }, "saved"],
        [{ testid: "save-button" }, "saved"],
        [{ title: "Close panel" }, "closed"],
        [{ css: "button[title]" }, "closed"],
        ["button[data-testid=save-button]", "saved"],
        [{ label: "Labelled by caption" }, "labelled"],
        [{ role: "button", name: "Item", nth: 1 }, "second"],
        [{ role: "button", name: "Item", nth: -2 }, "first"],
      ];
      for (const [target, title] of cases) {
        await page.evaluate(() => (document.title = ""));
        const body = await run({ command: "click", target });
        expect(body.results[0], JSON.stringify(target)).toMatchObject({ ok: true });
        expect(await page.title(), JSON.stringify(target)).toBe(title);
      }
    });

    test("counts role matches in page order", async () => {
      await open("/role-order");
      await run({ command: "click", target: { role: "button", name: "Save", nth: 0 } });
      expect(await page.title()).toBe("deep");
      await run({ command: "click", target: { role: "button", name: "Save", nth: 1 } });
      expect(await page.title()).toBe("shallow");
    });

    test("finds elements and gives them the refs a snapshot would", async () => {
      await open("/locators");
      const cases: Array<[Record<string, unknown>, string, string]> = [
        [{ target: { label: "email address" } }, "textbox", "Email address"],
        [{ target: { placeholder: "Search" } }, "textbox", ""],
        [{ target: { alt: "Company logo", exact: true } }, "image", "Company logo"],
        [{ target: { text: "terms" } }, "generic", ""],
        [{ target: { role: "button", name: "item" } }, "button", "Item"],
      ];
      for (const [query, role, name] of cases) {
        const result = (await run({ command: "find", ...query })).results[0];
        expect(result, JSON.stringify(query)).toMatchObject({ ok: true, effect: "none" });
        const first = (result.matches as Array<{ ref: string; role: string; name: string }>)[0];
        expect(first.role === role || role === "generic", JSON.stringify(result)).toBe(true);
        if (name) {
          expect(first.name).toBe(name);
        }
      }
      const items = (await run({ command: "find", target: { role: "button", name: "Item" } }))
        .results[0];
      expect(items.count).toBe(2);
      const refs = (items.matches as Array<{ ref: string }>).map((match) => match.ref);
      const text = await snapshot();
      expect(text).toContain(`button "Item" [ref=${refs[0]}]`);
      expect(text).toContain(`button "Item" [ref=${refs[1]}]`);
      const second = (
        await run({ command: "find", target: { role: "button", name: "Item", nth: -1 } })
      ).results[0];
      expect(second).toMatchObject({ count: 1, matches: [{ ref: refs[1] }] });
      const css = (await run({ command: "find", target: "button" })).results[0];
      expect(css.count).toBeGreaterThanOrEqual(2);
      expect(await click(refs[1])).toMatchObject({ ok: true });
      expect(await page.title()).toBe("second");
    });

    test("refuses a batch with a bad command before running any of it", async () => {
      await open("/counter");
      const add = { command: "click", target: { role: "button", name: "Add" } };
      await refused([add, { command: "wait", text: "Added", url: "*/counter" }], "commands.1");
      await refused([add, { command: "get", what: "attr", target: "button" }], "attribute name");
      await refused([add, { command: "get", what: "count", target: "e1" }], "a CSS selector");
      await refused([add, { command: "find", target: "@e1" }], "find needs a locator");
      await refused([add, { command: "click", target: "e1", frame: "iframe" }], "knows its frame");
      await refused([add, { command: "drag", source: "ref=e1", target: "#x", frame: "iframe" }]);
      await refused(
        [add, { command: "keyboard", action: "up", key: "Control+Shift" }],
        "keyboard up takes one key",
      );
      expect(await count()).toBeUndefined();
      expect((await run(add)).results[0]).toMatchObject({ command: "click", ok: true });
      expect(await count()).toBe(1);
    });

    test("reports a locator without a match and a bad selector", async () => {
      await open("/locators");
      expect(await click({ text: "Missing words" } as unknown as string)).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "element_not_found" },
      });
      expect(await click("button[[")).toMatchObject({
        ok: false,
        error: { code: "invalid_argument" },
      });
      const invalid = await send({
        commands: { command: "click", target: { role: "button", text: "x" } },
      });
      expect(invalid.status).toBe(400);
    });

    test("checks expect against the current element", async () => {
      await open("/locators");
      const ref = refOf(await snapshot(), 'button "Save"');
      const mismatch = await run({
        command: "click",
        target: ref,
        expect: { role: "button", name: "Close panel" },
      });
      expect(mismatch.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "stale_ref", reason: "expect_mismatch" },
      });
      const fits = await run({ command: "click", target: ref, expect: { name: "Save" } });
      expect(fits.results[0]).toMatchObject({ ok: true });
    });

    test("describes an element as locators that find it again", async () => {
      await open("/describe");
      const text = await snapshot();
      const describe = async (target: unknown) =>
        (await run({ command: "get", what: "locator", target })).results[0];
      const refs = (fragment: string) =>
        text
          .split("\n")
          .filter((line) => line.includes(fragment))
          .map((line) => line.match(/ref=(e\d+)/)![1]);
      const save = await describe(refOf(text, 'button "Save"'));
      expect(save).toMatchObject({ ok: true, effect: "none" });
      expect(save.value).toEqual([
        { target: { testid: "save" } },
        { target: { role: "button", name: "Save", exact: true } },
        { target: { text: "Save", exact: true } },
      ]);
      expect((await describe(refOf(text, 'button "Cancel"'))).value).toContainEqual({
        target: { css: '[data-test="cancel"]' },
      });
      const [, second, third] = refs('button "Add"');
      expect((await describe(second)).value).toEqual([
        { target: { role: "button", name: "Add", exact: true, nth: 1 } },
      ]);
      const thirdPlaces = (await describe(third)).value as { target: unknown }[];
      expect(thirdPlaces[0]).toEqual({ target: { css: "#add-third" } });
      await open("/describe");
      expect((await run({ command: "click", ...thirdPlaces[0] })).results[0]).toMatchObject({
        ok: true,
      });
      expect(await page.title()).toBe("add-3");
      expect(
        (
          await run({
            command: "click",
            target: { role: "button", name: "Add", exact: true, nth: 1 },
          })
        ).results[0],
      ).toMatchObject({ ok: true });
      expect(await page.title()).toBe("add-2");
      const email = (await describe({ label: "Email" })).value;
      expect(email).toContainEqual({ target: { label: "Email", exact: true } });
      expect(email).toContainEqual({ target: { css: 'input[name="email"]' } });
      expect((await describe({ placeholder: "Search docs" })).value).toContainEqual({
        target: { placeholder: "Search docs", exact: true },
      });
      const generated = (await describe({ text: "Generated" })).value as unknown[];
      expect(JSON.stringify(generated)).not.toContain("r7");
      expect(generated[0]).toEqual({ target: { role: "button", name: "Generated", exact: true } });
      expect((await describe({ css: "select" })).value).toEqual([
        { target: { css: "select.month-select" } },
      ]);
      const leak = await describe({ css: "span.leak" });
      expect(leak).toMatchObject({ ok: true });
      expect(JSON.stringify(leak)).not.toContain("hunter2");
      const quoted = await describe({ css: "span.quoted" });
      expect(quoted).toMatchObject({ ok: true });
      expect(JSON.stringify(quoted)).not.toContain("secret-77");
    });

    test("describes elements inside frames with a frame locator", async () => {
      await open("/consent");
      const text = await snapshot();
      const accept = await run({
        command: "get",
        what: "locator",
        target: refOf(text, 'button "Accept and Continue"'),
      });
      const [best] = accept.results[0].value as { target: unknown; frame: unknown }[];
      expect(best.frame).toEqual({ role: "iframe", name: "Consent Message", exact: true });
      const inner = await run({
        command: "get",
        what: "locator",
        target: refOf(text, 'button "Inner"'),
      });
      const [inside] = inner.results[0].value as { target: unknown; frame: unknown }[];
      expect(inside).toEqual({
        target: { role: "button", name: "Inner", exact: true },
        frame: { css: 'iframe[src="/inner"]' },
      });
      await open("/consent");
      expect((await run({ command: "click", ...best })).results[0]).toMatchObject({ ok: true });
      const consent = page.frames().find((frame) => frame.url().endsWith("/consent-inner"));
      expect(await consent?.evaluate(() => document.body.dataset.accepted)).toBe("yes");
      expect((await run({ command: "click", ...inside })).results[0]).toMatchObject({ ok: true });
      expect(await page.title()).toBe("inner");
      await open("/nested");
      const nested = await run({
        command: "get",
        what: "locator",
        target: refOf(await snapshot(), 'button "Remote"'),
      });
      const [deep] = nested.results[0].value as { target: unknown; frame: unknown }[];
      expect(deep.frame).toEqual([
        { css: 'iframe[src="/oopif"]' },
        { css: `iframe[src="${other}/remote"]` },
      ]);
      await open("/nested");
      expect((await run({ command: "click", ...deep })).results[0]).toMatchObject({ ok: true });
      const remote = page.frames().find((frame) => frame.url().endsWith("/remote"));
      expect(await remote?.evaluate(() => document.body.dataset.clicked)).toBe("yes");
    });

    test("describes a frame inside a shadow root by its role", async () => {
      await open("/shadow-frame");
      const placed = await run({
        command: "get",
        what: "locator",
        target: refOf(await snapshot(), 'button "Inner"'),
      });
      const [first] = placed.results[0].value as { frame: unknown }[];
      expect(first.frame).toEqual({ role: "iframe", nth: 0 });
      await open("/shadow-frame");
      expect((await run({ command: "click", ...first })).results[0]).toMatchObject({ ok: true });
      expect(await page.title()).toBe("inner");
    });

    test("leaves the query out of a frame src", async () => {
      await open("/query-frame");
      const placed = await run({
        command: "get",
        what: "locator",
        target: refOf(await snapshot(), 'button "Inner"'),
      });
      const [first] = placed.results[0].value as { frame: unknown }[];
      expect(first.frame).toEqual({ css: 'iframe[src^="/inner?"]' });
      await open("/query-frame");
      expect((await run({ command: "click", ...first })).results[0]).toMatchObject({ ok: true });
    });

    test("treats a frame that is not there yet like an element that is not there", async () => {
      await open("/late-frame");
      const frame = { title: "Late" };
      const inner = { role: "button", name: "Inner" };
      expect(
        (await run({ command: "is", what: "visible", target: inner, frame })).results[0],
      ).toMatchObject({ ok: true, value: false });
      expect(
        (await run({ command: "get", what: "count", target: inner, frame })).results[0],
      ).toMatchObject({ ok: true, value: 0 });
      expect((await run({ command: "click", target: inner, frame })).results[0]).toMatchObject({
        ok: false,
        error: { code: "frame_not_found", reason: "missing" },
      });
      const waited = await run({ command: "wait", target: inner, frame, timeout: 5000 });
      expect(waited.results[0]).toMatchObject({ ok: true });
      const gone = await run([
        { command: "eval", script: "document.querySelector('iframe').remove()" },
        { command: "wait", target: inner, frame, state: "detached", timeout: 5000 },
      ]);
      expect(gone.results[1]).toMatchObject({ ok: true });
      const wrong = await run({ command: "wait", target: inner, frame: "h1", timeout: 3000 });
      expect(wrong.results[0]).toMatchObject({
        ok: false,
        error: { code: "frame_not_found", reason: "not_frame" },
      });
    });

    test("takes a frame as a CSS selector, a locator, or a list from the outside in", async () => {
      await open("/frame");
      expect(
        (
          await run({
            command: "click",
            target: { role: "button", name: "Inner" },
            frame: "iframe",
          })
        ).results[0],
      ).toMatchObject({ ok: true });
      expect(await page.title()).toBe("inner");
      await open("/nested");
      const chained = await run({
        command: "click",
        target: { text: "Remote" },
        frame: ["iframe", { css: "iframe" }],
      });
      expect(chained.results[0]).toMatchObject({ ok: true });
      const remote = page.frames().find((frame) => frame.url().endsWith("/remote"));
      expect(await remote?.evaluate(() => document.body.dataset.clicked)).toBe("yes");
      await open("/frame");
      expect(
        (await run({ command: "click", target: { text: "Inner" }, frame: "h1" })).results[0],
      ).toMatchObject({ ok: false, error: { code: "frame_not_found" } });
      const ref = refOf(await snapshot(), "Iframe");
      await refused(
        { command: "click", target: { text: "Inner" }, frame: [ref] },
        "already names its frame",
      );
      await open("/consent");
      expect(
        (await run({ command: "click", target: { text: "Inner" }, frame: "iframe" })).results[0],
      ).toMatchObject({ ok: false, error: { code: "invalid_argument", reason: "ambiguous" } });
      expect(
        (await send({ commands: { command: "click", target: { text: "Inner" }, frame: [] } }))
          .status,
      ).toBe(400);
    });

    test("finds a locator inside an iframe", async () => {
      await open("/frame");
      const frame = refOf(await snapshot(), "Iframe");
      const body = await run({
        command: "click",
        target: { role: "button", name: "Inner" },
        frame,
      });
      expect(body.results[0]).toMatchObject({ ok: true });
      expect(await page.title()).toBe("inner");
      await open("/oopif");
      const remote = refOf(await snapshot(), "Iframe");
      expect(
        (await run({ command: "click", target: { text: "Remote" }, frame: remote })).results[0],
      ).toMatchObject({ ok: true });
      const child = page.frames().find((candidate) => candidate.url().endsWith("/remote"));
      expect(await child?.evaluate(() => document.body.dataset.clicked)).toBe("yes");
    });

    test("hovers, double clicks, and focuses", async () => {
      await open("/locators");
      await run({ command: "hover", target: { text: "Hover me" } });
      expect(await page.title()).toBe("hovered");
      await run({ command: "click", clicks: 2, target: { text: "Double" } });
      expect(await page.title()).toBe("double");
      const focused = await run({ command: "focus", target: { label: "Focus target" } });
      expect(focused).toMatchObject({
        results: [{ command: "focus", ok: true, effect: "applied" }],
      });
      expect(await page.title()).toBe("focused");
    });

    test("waits for a page that is still loading before network idle", async () => {
      const quick = create({ limits: { navigationTimeoutMs: 500 } });
      await open("/stream-link", quick);
      const clicked = await run(
        { command: "click", target: { role: "link", name: "Stream" } },
        {},
        quick,
      );
      expect(clicked.results[0]).toMatchObject({ ok: true, loading: true });
      const waited = await run({ command: "wait", load: "networkidle" }, {}, quick);
      expect(waited.results[0]).toMatchObject({ ok: true, waited: "load" });
      expect(await page.evaluate(() => document.readyState)).toBe("complete");
      quick.sessionEnded();
    });

    test("reports the scroll that an element screenshot needs", async () => {
      await open("/far-element");
      const before = await run({ command: "tab", action: "list" });
      const scrolled = await run({ command: "screenshot", target: "#far" });
      expect(scrolled.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(await changedSince(before.next)).toBe(true);
      const again = await run({ command: "screenshot", target: "#far" });
      expect(again.results[0]).toMatchObject({ ok: true, effect: "none" });
      expect(await changedSince(scrolled.next)).toBe(false);
    });

    test("captures the parts of an element below the viewport", async () => {
      await open("/tall");
      const body = await run({ command: "screenshot", target: "#tall" });
      const pixel = await page.evaluate(async (data: string) => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        return [image.height, ...context.getImageData(100, image.height - 10, 1, 1).data];
      }, body.results[0].data as string);
      expect(pixel[0]).toBeGreaterThan(1500);
      expect(pixel.slice(1, 4)).toEqual([255, 0, 0]);
    });

    test("goes back, forward, and reloads", async () => {
      const fresh = await run({ command: "back" });
      expect(fresh.results[0]).toMatchObject({ ok: true, effect: "none", navigated: false });
      await open("/basic");
      await open("/counter");
      const back = await run({ command: "back" });
      expect(back.results[0]).toMatchObject({ ok: true, navigated: true, url: `${base}/basic` });
      expect(back.page).toMatchObject({ title: "Basic" });
      const forward = await run({ command: "forward" });
      expect(forward.results[0]).toMatchObject({ url: `${base}/counter` });
      await page.evaluate(() => ((window as unknown as { count: number }).count = 5));
      const reload = await run({ command: "reload" });
      expect(reload.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(await count()).toBeUndefined();
    });
  });

  describe("reads", () => {
    test("says what a get read", async () => {
      await open("/basic");
      const body = await run([
        { command: "get", what: "title" },
        { command: "get", what: "text", target: "h1" },
        { command: "get", what: "count", target: "button" },
        { command: "get", what: "box", target: "h1" },
      ]);
      expect(body.results).toMatchObject([
        { command: "get", what: "title", value: "Basic" },
        { command: "get", what: "text", value: "Account" },
        { command: "get", what: "count", value: 1 },
        { command: "get", what: "box", value: { x: expect.any(Number) } },
      ]);
    });

    test("reads the page or an element as Markdown without secrets", async () => {
      await open("/article");
      const page = (await run({ command: "get", what: "markdown" })).results[0];
      expect(page, JSON.stringify(page)).toMatchObject({ ok: true, effect: "none" });
      const text = page.value as string;
      expect(text).toContain("Release notes");
      expect(text).toContain(`[the docs](${base}/docs)`);
      expect(text).toContain("Second point");
      expect(text).not.toContain("hunter2-secret");
      expect(text).not.toContain("base64,");
      const list = (await run({ command: "get", what: "markdown", target: { css: "ul" } }))
        .results[0];
      expect(list.value).toContain("First point");
      expect(list.value).not.toContain("Release notes");
    });

    test("reads all of an element as Markdown", async () => {
      await open("/article");
      expect((await get("markdown", { target: { css: "h1" } })).value).toBe("# Release notes");
      expect((await get("markdown", { target: { css: "article a" } })).value).toBe(
        `[the docs](${base}/docs)`,
      );
      const article = (await get("markdown", { target: { css: "article" } })).value as string;
      expect(article.startsWith("# Release notes\n\nThe engine now reads")).toBe(true);
      expect(article).toContain(`[the docs](${base}/docs)`);
      expect(article).toContain("- Second point");
      expect(article).not.toContain("hunter2-secret");
    });

    async function get(what: string, extra: Record<string, unknown> = {}) {
      const result = (await run({ command: "get", what, ...extra })).results[0];
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, effect: "none" });
      return result;
    }

    test("gets text, html, values, attributes, counts, and boxes", async () => {
      await open("/reads");
      expect((await get("text", { target: { css: "#head" } })).value).toBe("Hello world");
      expect((await get("html", { target: "#head" })).value).toBe("Hello <b>world</b>");
      expect((await get("attr", { target: "#head", attribute: "data-kind" })).value).toBe("title");
      expect((await get("value", { target: { label: "Email" } })).value).toBe("a@b.c");
      expect(await get("value", { target: { label: "Password" } })).toMatchObject({
        value: null,
        masked: true,
      });
      expect((await get("title")).value).toBe("Reads");
      expect((await get("url")).value).toMatch(/\/reads/);
      expect((await get("count", { target: "input" })).value).toBe(3);
      const box = (await get("box", { target: "#head" })).value as {
        width: number;
        height: number;
      };
      expect(box.width).toBeGreaterThan(0);
      expect(box.height).toBeGreaterThan(0);
      await refused({ command: "get", what: "text" }, "get text needs a target");
    });

    test("answers is visible, enabled, and checked", async () => {
      await open("/reads");
      const is = async (what: string, target: unknown) =>
        (await run({ command: "is", what, target })).results[0];
      expect(await is("visible", { text: "Hello" })).toMatchObject({ ok: true, value: true });
      expect(await is("visible", { text: "Hidden text" })).toMatchObject({ value: false });
      expect(await is("visible", { text: "Nowhere at all" })).toMatchObject({
        ok: true,
        value: false,
      });
      expect(await is("enabled", { role: "button", name: "Off" })).toMatchObject({ value: false });
      expect(await is("enabled", { role: "button", name: "On" })).toMatchObject({ value: true });
      expect(await is("checked", { label: "Agree" })).toMatchObject({ value: true });
    });

    test("counts an element under a transparent parent as hidden", async () => {
      await open("/options");
      const is = async (name: string) =>
        (await run({ command: "is", what: "visible", target: { role: "button", name } }))
          .results[0];
      expect(await is("Ghost")).toMatchObject({ ok: true, value: false });
      expect(await is("Shown")).toMatchObject({ ok: true, value: true });
    });

    test("waits for elements, text, urls, and load states", async () => {
      await open("/reads");
      const target = await run({ command: "wait", target: { role: "button", name: "Ready" } });
      expect(target.results[0]).toMatchObject({ ok: true, effect: "none", waited: "target" });
      expect((await run({ command: "wait", text: "Ready" })).results[0]).toMatchObject({
        ok: true,
      });
      expect((await run({ command: "wait", url: "*/reads/done" })).results[0]).toMatchObject({
        ok: true,
        waited: "url",
      });
      expect((await run({ command: "wait", load: "load" })).results[0]).toMatchObject({ ok: true });
      expect((await run({ command: "wait", load: "networkidle" })).results[0]).toMatchObject({
        ok: true,
      });
      expect((await run({ command: "wait", ms: 50 })).results[0]).toMatchObject({ ok: true });
      expect(
        (await run({ command: "wait", target: { text: "Hidden text" }, state: "hidden" }))
          .results[0],
      ).toMatchObject({ ok: true });
      const never = await run({ command: "wait", text: "Never shows up", timeout: 300 });
      expect(never.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "timeout", reason: "wait" },
      });
      await refused({ command: "wait", text: "Ready", ms: 10 }, "exactly one of");
    });

    test("finds text inside open shadow roots", async () => {
      await open("/shadow-text");
      const waited = await run({ command: "wait", text: "Shadow hello", timeout: 3000 });
      expect(waited.results[0]).toMatchObject({ ok: true });
    });

    test("keeps polling through a protocol error while the page changes", async () => {
      await open("/basic");
      await page.evaluate(() => setTimeout(() => document.body.append("arrived"), 600));
      const original = CdpCDPSession.prototype.send;
      let thrown = false;
      const spy = vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(async function (
        this: CdpCDPSession,
        method: string,
        params?: unknown,
        options?: unknown,
      ) {
        if (method === "Runtime.callFunctionOn" && !thrown) {
          thrown = true;
          throw new ProtocolError("Execution context was destroyed.");
        }
        return (original as (...args: unknown[]) => Promise<unknown>).call(
          this,
          method,
          params,
          options,
        );
      } as never);
      try {
        const waited = await run({ command: "wait", text: "arrived", timeout: 3000 });
        expect(waited.results[0]).toMatchObject({ ok: true });
        expect(thrown).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    test("reports a cancelled timed wait as cancelled", async () => {
      const quick = create({ limits: { responseDeadlineMs: 300 } });
      await open("/basic", quick);
      const started = (await send({ commands: { command: "wait", ms: 5000 } }, undefined, quick))
        .body as unknown as Envelope;
      expect(started.execution.state).toBe("running");
      await halt(started.execution.id, quick);
      const body = await finished(started.execution.id, quick);
      expect(body.results[0]).toMatchObject({ ok: false, error: { code: "cancelled" } });
      quick.sessionEnded();
    });

    test("does not treat an unknown ref as gone", async () => {
      await open("/reads");
      const waited = await run({
        command: "wait",
        target: "e999",
        state: "detached",
        timeout: 300,
      });
      expect(waited.results[0]).toMatchObject({
        ok: false,
        error: { code: "stale_ref", reason: "unknown" },
      });
    });

    test("waits for requests that started before a networkidle wait", async () => {
      await open("/nav");
      const loaded = await run([
        { command: "click", target: { role: "button", name: "Load" } },
        { command: "wait", load: "networkidle" },
        { command: "get", what: "title" },
      ]);
      expect(loaded.results[2]).toMatchObject({ value: "loaded" });
    });

    test("lets the page free elements that commands looked up", async () => {
      await open("/grow");
      const client = await page.createCDPSession();
      const nodes = async () => {
        await client.send("HeapProfiler.collectGarbage");
        return (await client.send("Memory.getDOMCounters")).nodes;
      };
      const before = await nodes();
      for (let round = 0; round < 10; round++) {
        await page.evaluate(() => (window as unknown as { grow: () => void }).grow());
        await run([
          { command: "get", what: "count", target: { css: "#box span" } },
          { command: "get", what: "text", target: { css: "#box button" } },
        ]);
        await page.evaluate(() => (window as unknown as { shrink: () => void }).shrink());
      }
      const after = await nodes();
      await client.detach();
      expect(after - before).toBeLessThan(1000);
    });

    test("takes screenshots and prints a pdf", async () => {
      await open("/reads");
      const page = (await run({ command: "screenshot" })).results[0];
      expect(page).toMatchObject({ ok: true, effect: "none", format: "png" });
      expect(page.data as string).toMatch(/^iVBOR/);
      const element = (await run({ command: "screenshot", target: "#head" })).results[0];
      expect(element.data as string).toMatch(/^iVBOR/);
      expect((element.data as string).length).toBeLessThan((page.data as string).length);
      const full = (
        await run({ command: "screenshot", fullPage: true, format: "jpeg", quality: 50 })
      ).results[0];
      expect(full.data as string).toMatch(/^\/9j\//);
      const pdf = (await run({ command: "pdf" })).results[0];
      expect(pdf).toMatchObject({ ok: true, format: "pdf" });
      expect(pdf.data as string).toMatch(/^JVBER/);
    });
  });
});
