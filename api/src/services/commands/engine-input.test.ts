import { join } from "node:path";
import { CdpCDPSession } from "puppeteer-core/internal/cdp/CDPSession.js";
import { describe, expect, test, vi } from "vitest";
import {
  describeWithChrome,
  useEngine,
  SESSION,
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
  halt,
  closeDialog,
  open,
  snapshot,
  click,
  finished,
  press,
  held,
  count,
  type Result,
  type Envelope,
} from "./__tests__/engine-harness.js";

describeWithChrome("command engine: input", () => {
  useEngine();

  describe("forms", () => {
    function value(selector: string) {
      return page.evaluate(
        (css) => (document.querySelector(css) as HTMLInputElement).value,
        selector,
      );
    }

    test("fills and types into text fields", async () => {
      await open("/forms");
      await run({ command: "fill", target: { label: "Name" }, value: "Jun" });
      expect(await value("input")).toBe("Jun");
      expect(
        await page.evaluate(() => (window as unknown as { events: string[] }).events),
      ).toContain("input");
      await run({ command: "type", target: { label: "Name" }, text: " Kim" });
      expect(await value("input")).toBe("Jun Kim");
      await run({ command: "type", target: { label: "Name" }, text: "Lee", clear: true });
      expect(await value("input")).toBe("Lee");
      await run({ command: "fill", target: { label: "Name" }, value: "" });
      expect(await value("input")).toBe("");
      await run({ command: "type", target: { label: "Notes" }, text: "one\ntwo\r\nthree" });
      expect(await value("textarea")).toBe("one\ntwo\nthree");
      await run({ command: "fill", target: { label: "Editor" }, value: "hello" });
      expect(
        await page.evaluate(() => document.querySelector("[contenteditable]")!.textContent),
      ).toBe("hello");
    });

    test("fills selects and checkboxes too", async () => {
      await open("/forms");
      const body = await run([
        { command: "fill", target: { label: "Size" }, value: "Medium" },
        { command: "fill", target: { label: "Accept terms" }, value: "true" },
      ]);
      expect(body.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(body.results[1]).toMatchObject({ ok: true, effect: "applied" });
      expect(await value('select[aria-label="Size"]')).toBe("m");
      expect(
        await page.evaluate(() => (document.getElementById("terms") as HTMLInputElement).checked),
      ).toBe(true);
      await run({ command: "fill", target: { label: "Accept terms" }, value: "false" });
      expect(
        await page.evaluate(() => (document.getElementById("terms") as HTMLInputElement).checked),
      ).toBe(false);
      const vague = await run({
        command: "fill",
        target: { label: "Accept terms" },
        value: "maybe",
      });
      expect(vague.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "invalid_argument" },
      });
    });

    test("refuses to fill something that is not a field", async () => {
      await open("/forms");
      const body = await run({ command: "fill", target: { text: "tall" }, value: "m" });
      expect(body.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "not_editable" },
      });
    });

    test("presses keys in a focused field", async () => {
      await open("/forms");
      await run([
        { command: "fill", target: { label: "Search" }, value: "cats" },
        { command: "press", key: "Enter", target: { label: "Search" } },
      ]);
      expect(await page.title()).toBe("searched cats");
      await run({ command: "press", key: "Control+a" });
      expect(await page.title()).toBe("searched cats");
    });

    test("selects options by label or value", async () => {
      await open("/forms");
      const medium = await run({ command: "select", target: { label: "Size" }, values: "Medium" });
      expect(medium.results[0]).toMatchObject({ ok: true, selected: ["m"] });
      await run({ command: "select", target: { label: "Size" }, values: ["l"] });
      expect(await value('select[aria-label="Size"]')).toBe("l");
      const unknown = await run({ command: "select", target: { label: "Size" }, values: "Huge" });
      expect(unknown.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "invalid_argument" },
      });
      expect(unknown.results[0].error!.message).toContain("Small");
      const many = await run({
        command: "select",
        target: { label: "Toppings" },
        values: ["Cheese", "Olives"],
      });
      expect(many.results[0]).toMatchObject({ ok: true, selected: ["Cheese", "Olives"] });
      const single = await run({
        command: "select",
        target: { label: "Size" },
        values: ["s", "m"],
      });
      expect(single.results[0]).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
    });

    test("checks and unchecks boxes, including hidden ones behind a label", async () => {
      await open("/forms");
      const checked = await run({ command: "check", target: { label: "Accept terms" } });
      expect(checked.results[0]).toMatchObject({ ok: true, effect: "applied", checked: true });
      const again = await run({ command: "check", target: { label: "Accept terms" } });
      expect(again.results[0]).toMatchObject({ ok: true, effect: "none", checked: true });
      await run({ command: "uncheck", target: { label: "Accept terms" } });
      expect(
        await page.evaluate(() => (document.getElementById("terms") as HTMLInputElement).checked),
      ).toBe(false);
      const hidden = await run({ command: "check", target: { text: "Newsletter" } });
      expect(hidden.results[0]).toMatchObject({ ok: true, checked: true });
      expect(
        await page.evaluate(() => (document.getElementById("news") as HTMLInputElement).checked),
      ).toBe(true);
    });

    test("types the shifted character for Shift with a letter or digit", async () => {
      await open("/shift-keys");
      const body = await run([
        { command: "press", key: "Shift+a", target: { label: "Field" } },
        { command: "press", key: "Shift+1", target: { label: "Field" } },
        { command: "get", what: "value", target: { label: "Field" } },
      ]);
      expect(body.results[2]).toMatchObject({ ok: true, value: "A!" });
    });

    test("types with real key events and refuses fields it cannot edit", async () => {
      await open("/keys");
      await run({ command: "type", target: { label: "First" }, text: "a\tb" });
      expect(await value('[aria-label="First"]')).toBe("a");
      expect(await value('[aria-label="Second"]')).toBe("b");
      await refused(
        { command: "press", key: "Hyper+q", target: { label: "First" } },
        "is not a key name",
      );
      await run({ command: "press", key: "F2" });
      expect(await page.evaluate(() => (window as unknown as { keys: string[] }).keys)).toContain(
        "F2",
      );
      await run({ command: "fill", target: { label: "Limited" }, value: "abcdef" });
      expect(await value('[aria-label="Limited"]')).toBe("abc");
      const locked = await run({ command: "fill", target: { label: "Locked" }, value: "x" });
      expect(locked.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "read_only" },
      });
      expect(await value('[aria-label="Locked"]')).toBe("fixed");
      await run({ command: "fill", target: { label: "Day" }, value: "2025-01-31" });
      expect(await value('[aria-label="Day"]')).toBe("2025-01-31");
      const bad = await run({ command: "fill", target: { label: "Day" }, value: "tomorrow" });
      expect(bad.results[0]).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
      expect(await value('[aria-label="Day"]')).toBe("2025-01-31");
      const wrapper = await run({ command: "type", target: { label: "Wrapper" }, text: "x" });
      expect(wrapper.results[0]).toMatchObject({
        ok: false,
        error: { code: "not_actionable", reason: "not_focusable" },
      });
      const plain = await run({ command: "focus", target: { label: "Wrapper" } });
      expect(plain.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "not_focusable" },
      });
      await run({ command: "fill", target: { label: "Tracked" }, value: "" });
      expect(await value('[aria-label="Tracked"]')).toBe("");
      expect(
        await page.evaluate(() => (window as unknown as { inputTypes: string[] }).inputTypes),
      ).toEqual(["deleteContentForward"]);
    });

    test("types characters as key presses that pages and widgets read", async () => {
      await open("/key-widget");
      const body = await run([
        { command: "type", target: { label: "Logged" }, text: "ab" },
        { command: "type", target: { label: "Widget" }, text: "hi" },
        { command: "type", target: { label: "Plain" }, text: "é한😀 x" },
      ]);
      expect(body.execution.state).toBe("completed");
      expect(await value('[aria-label="Logged"]')).toBe("ab");
      expect(await page.evaluate(() => (window as unknown as { log: string[] }).log)).toEqual([
        "down:a",
        "up:a",
        "down:b",
        "up:b",
      ]);
      expect(
        await page.evaluate(() => document.querySelector('[aria-label="Widget"]')!.textContent),
      ).toBe("hi");
      expect(await value('[aria-label="Plain"]')).toBe("é한😀 x");
    });

    test("types after the current content unless the field already has the cursor", async () => {
      await open("/prefilled");
      await run([
        { command: "type", target: { label: "Filled" }, text: "new" },
        { command: "type", target: { label: "Notes" }, text: "new" },
        { command: "type", target: { label: "Editor" }, text: "new" },
      ]);
      expect(await value('[aria-label="Filled"]')).toBe("oldnew");
      expect(await value('[aria-label="Notes"]')).toBe("oldnew");
      expect(
        await page.evaluate(() => document.querySelector('[aria-label="Editor"]')!.textContent),
      ).toBe("oldnew");
      await page.evaluate(() => {
        const placed = document.querySelector('[aria-label="Placed"]') as HTMLInputElement;
        placed.focus();
        placed.setSelectionRange(0, 0);
      });
      await run({ command: "type", target: { label: "Placed" }, text: "x" });
      expect(await value('[aria-label="Placed"]')).toBe("xold");
    });

    test("types after the current value of email and number fields", async () => {
      await open("/typed-kinds");
      await run([
        { command: "type", target: { label: "Email" }, text: "new" },
        { command: "type", target: { label: "Count" }, text: "34" },
      ]);
      expect(await value('[aria-label="Email"]')).toBe("old@x.comnew");
      expect(await value('[aria-label="Count"]')).toBe("1234");
    });

    test("reads a redrawn checkbox on its tab when the click opens another tab", async () => {
      await open("/check-popup");
      const body = await run({ command: "check", target: { label: "Agree" } });
      expect(body.results[0], JSON.stringify(body.results[0])).toMatchObject({
        ok: true,
        checked: true,
      });
    });

    test("toggles checkboxes, switches, and toggle buttons with real input", async () => {
      await open("/toggles");
      const aria = await run({ command: "check", target: { label: "Aria box" } });
      expect(aria.results[0]).toMatchObject({ ok: true, effect: "applied", checked: true });
      expect(
        (await run({ command: "is", what: "checked", target: { label: "Aria box" } })).results[0],
      ).toMatchObject({ value: true });
      const bold = await run({ command: "check", target: { role: "button", name: "Bold" } });
      expect(bold.results[0]).toMatchObject({ ok: true, effect: "applied", checked: true });
      const radio = await run({ command: "uncheck", target: { label: "Small" } });
      expect(radio.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "invalid_argument" },
      });
      expect(
        (await run({ command: "check", target: { label: "Large" } })).results[0],
      ).toMatchObject({ ok: true, effect: "applied" });
      const covered = await run({ command: "check", target: { label: "Covered box" } });
      expect(covered.results[0]).toMatchObject({ ok: true, effect: "applied", checked: true });
      expect(
        await page.evaluate(() => (document.getElementById("covered") as HTMLInputElement).checked),
      ).toBe(true);
      const plain = await run({ command: "check", target: { text: "Plain text" } });
      expect(plain.results[0]).toMatchObject({
        ok: false,
        effect: "none",
        error: { code: "not_actionable", reason: "not_checkable" },
      });
    });

    test("does not press Space on a checkbox whose name changed under the mouse", async () => {
      await open("/renaming-checkbox");
      const checked = await run({ command: "check", target: { role: "checkbox", name: "Row A" } });
      expect(checked.results[0]).toMatchObject({
        ok: false,
        effect: "applied",
        error: { code: "not_actionable", reason: "content_changed" },
      });
      expect(await page.evaluate(() => document.querySelector("input")!.checked)).toBe(false);
    });

    test("checks an indeterminate checkbox", async () => {
      await open("/mixed");
      const body = await run({ command: "check", target: { label: "Mixed" } });
      expect(body.results[0]).toMatchObject({ ok: true, checked: true });
      expect(
        await page.evaluate(() => (document.getElementById("mixed") as HTMLInputElement).checked),
      ).toBe(true);
    });

    test("refuses to type into read-only fields and sets date fields", async () => {
      await open("/type-fields");
      const locked = await run({ command: "type", target: { label: "Locked" }, text: "abc" });
      expect(locked.results[0]).toMatchObject({
        ok: false,
        error: { code: "not_actionable", reason: "read_only" },
      });
      const day = await run({ command: "type", target: { label: "Day" }, text: "2025-01-31" });
      expect(day.results[0]).toMatchObject({ ok: true });
      expect(
        await page.evaluate(() => (document.getElementById("day") as HTMLInputElement).value),
      ).toBe("2025-01-31");
    });

    test("reports a field that leaves the page when it takes focus", async () => {
      await open("/vanish");
      const body = await run({ command: "type", target: { label: "Vanish" }, text: "abc" });
      expect(body.results[0]).toMatchObject({
        ok: false,
        error: { code: "stale_ref", reason: "detached" },
      });
    });

    test("checks a toggle that the page draws again when clicked", async () => {
      await open("/rerender-switch");
      const state = () =>
        page.evaluate(() => document.querySelector("[role=switch]")!.getAttribute("aria-checked"));
      const checked = await run({ command: "check", target: { role: "switch", name: "Wifi" } });
      expect(checked.results[0]).toMatchObject({ ok: true, effect: "applied", checked: true });
      expect(await state()).toBe("true");
      const ref = refOf(await snapshot(), 'switch "Wifi"');
      const unchecked = await run({ command: "uncheck", target: ref });
      expect(unchecked.results[0]).toMatchObject({
        ok: false,
        effect: "applied",
        error: { code: "stale_ref", reason: "detached" },
      });
      expect(await state()).toBe("false");
    });

    test("clicks the checkbox it found, not the middle of its container", async () => {
      await open("/toggle-row");
      const body = await run({ command: "check", target: "#row" });
      expect(body.results[0]).toMatchObject({ ok: true, checked: true });
      expect(await page.title()).toBe("Toggle row");
    });

    test("waits for a late toggle instead of pressing Space again", async () => {
      await open("/late-toggle");
      const body = await run({ command: "check", target: { role: "checkbox", name: "Late" } });
      expect(body.results[0]).toMatchObject({ ok: true, checked: true });
      await sleep(1000);
      expect(
        await page.evaluate(() => [
          document.querySelector("[role=checkbox]")!.getAttribute("aria-checked"),
          (window as unknown as { keys?: number }).keys ?? 0,
        ]),
      ).toEqual(["true", 0]);
    });

    test("treats controls in a disabled fieldset as disabled", async () => {
      await open("/fieldset");
      expect(
        (await run({ command: "is", what: "enabled", target: { label: "Size" } })).results[0],
      ).toMatchObject({ value: false });
      for (const command of [
        { command: "select", target: { label: "Size" }, values: "M" },
        { command: "fill", target: { label: "Day" }, value: "2026-10-22" },
        { command: "fill", target: { label: "Name" }, value: "x" },
      ]) {
        expect((await run(command)).results[0], JSON.stringify(command)).toMatchObject({
          ok: false,
          error: { code: "not_actionable", reason: "disabled" },
        });
      }
      expect(
        await page.evaluate(() =>
          [...document.querySelectorAll("select, input")].map(
            (field) => (field as HTMLInputElement).value,
          ),
        ),
      ).toEqual(["S", "", ""]);
    });

    test("selects options by value, label, or case and refuses disabled ones", async () => {
      await open("/options");
      const select = async (values: string) =>
        (await run({ command: "select", target: { label: "Plan" }, values })).results[0];
      expect(await select("pro")).toMatchObject({
        ok: false,
        error: { code: "not_actionable", reason: "disabled_option" },
      });
      expect(await select("team")).toMatchObject({
        ok: false,
        error: { reason: "disabled_option" },
      });
      expect(await select("Same")).toMatchObject({
        ok: false,
        error: { code: "invalid_argument" },
      });
      expect(await select("a2")).toMatchObject({ ok: true, effect: "applied", selected: ["a2"] });
      expect(await select("enterprise")).toMatchObject({ ok: true, selected: ["ent"] });
      const changes = await page.evaluate(() => (window as unknown as { changes: number }).changes);
      expect(await select("ent")).toMatchObject({ ok: true, effect: "none", selected: ["ent"] });
      expect(await page.evaluate(() => (window as unknown as { changes: number }).changes)).toBe(
        changes,
      );
    });

    test("scrolls the page", async () => {
      await open("/forms");
      const down = await run({ command: "scroll", direction: "down", amount: 500 });
      expect(down.results[0]).toMatchObject({ ok: true, effect: "applied", y: 500 });
      const up = await run({ command: "scroll", direction: "up", amount: 200 });
      expect(up.results[0]).toMatchObject({ y: 300 });
    });

    test("says when a scroll does not move anything", async () => {
      await open("/basic");
      const body = await run({ command: "scroll", direction: "down", amount: 500 });
      expect(body.results[0]).toMatchObject({ ok: true, effect: "none", moved: false, y: 0 });
    });
  });

  describe("older request forms", () => {
    test("reads dblclick as a click with two clicks", async () => {
      await open("/locators");
      const response = await send({
        commands: [{ command: "dblclick", target: { text: "Double" } }],
      });
      expect(response.status).toBe(200);
      expect(response.headers).toMatchObject({ "x-steel-deprecated": "dblclick" });
      expect((response.body as unknown as Envelope).results[0]).toMatchObject({
        command: "click",
        ok: true,
      });
      expect(await page.title()).toBe("double");
    });

    test("reads @ refs as plain refs, and takes ref= as snapshots print it", async () => {
      await open("/basic");
      const ref = refOf(await snapshot(), 'button "Save"');
      const response = await send({ commands: [{ command: "click", target: `@${ref}` }] });
      expect(response.status).toBe(200);
      expect(response.headers).toMatchObject({ "x-steel-deprecated": "ref" });
      expect((response.body as unknown as Envelope).results[0]).toMatchObject({ ok: true });
      expect(await page.title()).toBe("saved");
      const framed = await send({
        commands: [{ command: "find", target: "button", frame: [`@${ref}`] }],
      });
      expect(framed.headers).toMatchObject({ "x-steel-deprecated": "ref" });
      for (const target of [ref, `ref=${ref}`]) {
        await page.evaluate(() => {
          document.title = "Basic";
        });
        const plain = await send({ commands: [{ command: "click", target }] });
        expect(plain.status).toBe(200);
        expect(plain.headers["x-steel-deprecated"]).toBeUndefined();
        expect(await page.title()).toBe("saved");
      }
    });

    test("reads observe mode none as no observe", async () => {
      await open("/basic");
      const response = await send({
        commands: [{ command: "get", what: "title" }],
        observe: { mode: "none" },
      });
      expect(response.status).toBe(200);
      expect(response.headers).toMatchObject({ "x-steel-deprecated": "observe" });
      expect((response.body as unknown as Envelope).observe).toBeUndefined();
      expect((response.body as unknown as Envelope).results[0]).toMatchObject({ value: "Basic" });
    });

    test("waits for and cancels an execution with status and cancel commands", async () => {
      const quick = create({ limits: { responseDeadlineMs: 300 } });
      const first = await run({ command: "navigate", url: `${base}/slow?ms=800` }, {}, quick);
      expect(first.execution.state).toBe("running");
      const id = first.execution.id;
      const status = await send(
        { eventsAfter: "c-0", commands: [{ command: "status", execution: id }] },
        undefined,
        quick,
      );
      expect(status.status).toBe(200);
      expect(status.headers).toMatchObject({ "x-steel-deprecated": "eventsAfter, status" });
      expect(status.body).toMatchObject({ execution: { id }, epoch: expect.any(Number) });
      expect(status.body).not.toHaveProperty("events");
      const cancel = await send(
        { commands: { command: "cancel", execution: id } },
        undefined,
        quick,
      );
      expect(cancel.status).toBe(200);
      expect(cancel.headers).toMatchObject({ "x-steel-deprecated": "cancel" });
      expect(cancel.body).toMatchObject({ execution: { id }, epoch: expect.any(Number) });
      quick.sessionEnded();
    });

    test("runs the dialog command that older clients send, also with other commands", async () => {
      await open("/dialogs");
      const first = await press("Confirm");
      const alone = await send({
        commands: [{ command: "dialog", dialog: first.dialog!.id, action: "accept" }],
      });
      expect(alone.status).toBe(200);
      expect(alone.headers).not.toHaveProperty("x-steel-deprecated");
      expect(await page.title()).toBe("confirm true");
      const second = await press("Confirm");
      const mixed = await run([
        { command: "dialog", dialog: second.dialog!.id, action: "dismiss" },
        { command: "snapshot" },
      ]);
      expect(mixed.results).toMatchObject([{ ok: true }, { ok: true }]);
      expect(await page.title()).toBe("confirm false");
    });

    test("reads find by and value as a target", async () => {
      await open("/dialogs");
      const byRole = await send({
        commands: [{ command: "find", by: "role", value: "button", name: "Confirm" }],
      });
      expect(byRole.status).toBe(200);
      expect(byRole.headers).toMatchObject({ "x-steel-deprecated": "find" });
      const found = (byRole.body as unknown as Envelope).results[0];
      expect(found).toMatchObject({ command: "find", ok: true });
      expect(found.matches).toContainEqual(
        expect.objectContaining({ role: "button", name: "Confirm" }),
      );
      const byCss = await send({ commands: { command: "find", by: "css", value: "button" } });
      expect(byCss.status).toBe(200);
      expect((byCss.body as unknown as Envelope).results[0].count).toBeGreaterThan(1);
    });

    test("checks a control command the way it used to", async () => {
      const response = await send({ commands: [{ command: "status" }] });
      expect(response.status).toBe(400);
      expect((response.body as { error: { message: string } }).error.message).toContain(
        "commands.0.execution",
      );
      expect(response.headers).toMatchObject({ "x-steel-deprecated": "status" });
    });

    test("ignores eventsAfter and marks only requests in older forms", async () => {
      const old = await send({
        eventsAfter: "c-3",
        commands: [{ command: "tab", action: "list" }],
      });
      expect(old.status).toBe(200);
      expect(old.headers).toMatchObject({ "x-steel-deprecated": "eventsAfter" });
      expect(old.body).not.toHaveProperty("events");
      const current = await send({ commands: [{ command: "tab", action: "list" }] });
      expect(current.status).toBe(200);
      expect(current.headers).not.toHaveProperty("x-steel-deprecated");
    });
  });

  describe("coordinates and scripts", () => {
    async function log(): Promise<string[]> {
      return page.evaluate(() => (window as unknown as { log: string[] }).log);
    }

    test("drives the mouse at coordinates", async () => {
      await open("/pad");
      const body = await run([
        { command: "mouse", action: "move", x: 50, y: 60 },
        { command: "mouse", action: "down" },
        { command: "mouse", action: "move", x: 120, y: 90 },
        { command: "mouse", action: "up" },
        { command: "mouse", action: "click", x: 200, y: 100, clicks: 2 },
        { command: "mouse", action: "click", x: 10, y: 10, button: "right" },
        { command: "mouse", action: "wheel", x: 100, y: 100, deltaY: 120 },
      ]);
      expect(body.execution.state, JSON.stringify(body.results)).toBe("completed");
      const events = await log();
      expect(events).toContain("mousedown 50 60 0 1 false 0");
      expect(events).toContain("mousemove 120 90 0 1 false 0");
      expect(events).toContain("mouseup 120 90 0 0 false 0");
      expect(events).toContain("dblclick 200 100 0 0 false 0");
      expect(events).toContain("mousedown 10 10 2 2 false 0");
      expect(events.some((event) => event.startsWith("contextmenu 10 10"))).toBe(true);
      expect(events).toContain("wheel 100 100 0 0 false 120");
    });

    test("clicks an element with another button or several times", async () => {
      await open("/pad");
      const body = await run([
        { command: "click", target: "#pad", clicks: 2 },
        { command: "click", target: "#pad", button: "right" },
        { command: "click", target: "#pad", button: "middle" },
      ]);
      expect(body.execution.state, JSON.stringify(body.results)).toBe("completed");
      const types = (await log()).map((event) => event.split(" ")[0] + " " + event.split(" ")[3]);
      expect(types.filter((type) => type.startsWith("click"))).toEqual(["click 0", "click 0"]);
      expect(types).toContain("dblclick 0");
      expect(types).toContain("mousedown 2");
      expect(types).toContain("contextmenu 2");
      expect(types).toContain("mousedown 1");
      await refused({ command: "click", target: "#pad", clicks: 4 });
      await refused({ command: "click", target: "#pad", button: "back" });
    });

    test("needs a point for mouse input", async () => {
      await open("/pad");
      await refused({ command: "mouse", action: "click", x: 5 }, "Pass x and y together");
      await refused({ command: "mouse", action: "wheel", deltaY: 10 }, "mouse wheel needs x and y");
    });

    test("shows held input and lets it all go with release", async () => {
      await open("/pad");
      const holding = await run([
        { command: "keyboard", action: "down", key: "Shift" },
        { command: "mouse", action: "down", x: 30, y: 30 },
      ]);
      expect(holding.execution.state, JSON.stringify(holding.results)).toBe("completed");
      expect(holding.held).toEqual([{ tab: holding.page!.tab, keys: ["Shift"], button: "left" }]);
      expect((await run({ command: "tab", action: "list" })).held).toEqual(holding.held);
      const released = await run({ command: "release" });
      expect(released.results[0]).toMatchObject({
        command: "release",
        ok: true,
        effect: "applied",
        keys: ["Shift"],
        button: "left",
      });
      expect(released.held).toBeUndefined();
      expect(await log()).toContain("mouseup 30 30 0 0 false 0");
      const idle = await run({ command: "release" });
      expect(idle.results[0]).toMatchObject({ ok: true, effect: "none", keys: [] });
      expect(idle.results[0].button).toBeUndefined();
      await run({ command: "mouse", action: "click", x: 40, y: 40 });
      expect(await log()).toContain("click 40 40 0 0 false 0");
    });

    test("names held keys as they were sent, also under a held modifier", async () => {
      await open("/pad");
      await run({ command: "focus", target: "#field" });
      const holding = await run([
        { command: "keyboard", action: "down", key: "Shift" },
        { command: "keyboard", action: "down", key: "b" },
      ]);
      expect(holding.held).toEqual([{ tab: holding.page!.tab, keys: ["Shift", "b"] }]);
      const released = await run({ command: "release" });
      expect(released.results[0]).toMatchObject({ ok: true, keys: ["Shift", "b"] });
      expect(released.held).toBeUndefined();
      expect(await page.$eval("#field", (field) => (field as HTMLInputElement).value)).toBe("B");
    });

    test("reports a release that a cancel cut short as cancelled", async () => {
      await open("/pad");
      await run({ command: "mouse", action: "down", x: 30, y: 30 });
      const original = CdpCDPSession.prototype.send;
      let reach = () => {};
      const reached = new Promise<void>((resolve) => (reach = resolve));
      let go = () => {};
      const gate = new Promise<void>((resolve) => (go = resolve));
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
        const releasing = run({ command: "release" });
        await reached;
        const cancelled = await halt("x-3");
        expect(cancelled.state).toBe("cancelled");
        expect(cancelled.results[0]).toMatchObject({
          command: "release",
          ok: false,
          effect: "unknown",
          error: { code: "cancelled", reason: "halted" },
        });
        expect((await releasing).state).toBe("cancelled");
      } finally {
        go();
        spy.mockRestore();
      }
    });

    test("holds keys down until keyup and applies held modifiers", async () => {
      await open("/pad");
      const body = await run([
        { command: "focus", target: "#field" },
        { command: "keyboard", action: "down", key: "a" },
        { command: "keyboard", action: "up", key: "a" },
        { command: "keyboard", action: "down", key: "Shift" },
        { command: "keyboard", action: "down", key: "b" },
        { command: "keyboard", action: "up", key: "b" },
        { command: "mouse", action: "click", x: 30, y: 30 },
        { command: "keyboard", action: "up", key: "Shift" },
        { command: "mouse", action: "click", x: 40, y: 40 },
      ]);
      expect(body.execution.state, JSON.stringify(body.results)).toBe("completed");
      expect(await page.$eval("#field", (field) => (field as HTMLInputElement).value)).toBe("aB");
      const events = await log();
      expect(events).toContain("click 30 30 0 0 true 0");
      expect(events).toContain("click 40 40 0 0 false 0");
      await refused(
        { command: "keyboard", action: "down", key: "Shift+a" },
        "keyboard down takes one key",
      );
    });

    test("still runs keydown and keyup and names them in results", async () => {
      await open("/pad");
      await run({ command: "focus", target: "#field" });
      const response = await send({
        commands: [
          { command: "keydown", key: "Shift" },
          { command: "keydown", key: "c" },
          { command: "keyup", key: "c" },
          { command: "keyup", key: "Shift" },
        ],
      });
      expect(response.status).toBe(200);
      expect(response.headers).toMatchObject({ "x-steel-deprecated": "keydown, keyup" });
      const body = response.body as unknown as Envelope;
      expect(body.state).toBe("completed");
      expect(body.results.map((result) => result.command)).toEqual([
        "keydown",
        "keydown",
        "keyup",
        "keyup",
      ]);
      expect(await page.$eval("#field", (field) => (field as HTMLInputElement).value)).toBe("C");
      await refused({ command: "keydown", key: "Shift+a" }, "keydown takes one key");
    });

    test("runs a script in the page and returns its value", async () => {
      await open("/pad");
      await run({ command: "mouse", action: "click", x: 20, y: 20 });
      const length = await run({ command: "eval", script: "window.log.length" });
      expect(length.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(length.results[0].value).toBeGreaterThan(0);
      const later = await run({
        command: "eval",
        script: "new Promise((resolve) => setTimeout(() => resolve({ a: [1, 'x'] }), 50))",
      });
      expect(later.results[0].value).toEqual({ a: [1, "x"] });
      const nothing = await run({ command: "eval", script: "void 0" });
      expect(nothing.results[0]).toEqual({ command: "eval", ok: true, effect: "applied" });
      const thrown = await run({ command: "eval", script: "throw new Error('boom')" });
      expect(thrown.results[0]).toMatchObject({ ok: false, error: { code: "script_error" } });
      expect(thrown.results[0].error!.message).toContain("boom");
      const big = await run({ command: "eval", script: "'x'.repeat(200000)" });
      expect(big.results[0]).toMatchObject({
        ok: false,
        error: { code: "invalid_argument", reason: "too_large" },
      });
    });

    test("runs a function body with return and await", async () => {
      await open("/pad");
      const title = await run({ command: "eval", script: "return document.title" });
      expect(title.results[0]).toMatchObject({ ok: true, value: expect.any(String) });
      const awaited = await run({
        command: "eval",
        script:
          "await new Promise((r) => setTimeout(r, 50));\nconst a = 1;\nreturn { a, url: location.href }",
      });
      expect(awaited.results[0].value).toMatchObject({
        a: 1,
        url: expect.stringContaining("/pad"),
      });
      const again = await run({ command: "eval", script: "const a = 2;\nreturn a" });
      expect(again.results[0].value).toBe(2);
      const nested = await run({
        command: "eval",
        script: "return (async () => { await new Promise((r) => setTimeout(r, 50)); return 3; })()",
      });
      expect(nested.results[0].value).toBe(3);
      const commented = await run({ command: "eval", script: "return 4 // done" });
      expect(commented.results[0].value).toBe(4);
      const modern = await run({ command: "eval", script: "/(?i:a)/.test('A')" });
      expect(modern.results[0].value).toBe(true);
      const last = await run({
        command: "eval",
        script: "await new Promise((r) => setTimeout(r, 50));\nlocation.pathname",
      });
      expect(last.results[0].value).toBe("/pad");
      const first = await run({ command: "eval", script: "const b = 1;\nawait 0;\nb" });
      expect(first.results[0].value).toBe(1);
      const second = await run({ command: "eval", script: "const b = 2;\nawait 0;\nb" });
      expect(second.results[0].value).toBe(2);
      const nestedReturn = await run({
        command: "eval",
        script: "const xs = [1, 2];\nxs.map((x) => { return x * 2 });\nawait 0;\nxs",
      });
      expect(nestedReturn.results[0].value).toEqual([1, 2]);
      const quoted = await run({ command: "eval", script: "await 0;\n'return'" });
      expect(quoted.results[0].value).toBe("return");
      const promised = await run({ command: "eval", script: "await 0;\nPromise.resolve(5)" });
      expect(promised.results[0].value).toBe(5);
      const wrapped = await run({
        command: "eval",
        script: "const a = await Promise.resolve(1);\n({ a });",
      });
      expect(wrapped.results[0].value).toEqual({ a: 1 });
      const branched = await run({
        command: "eval",
        script: "await 0;\nif (location.pathname === '/pad') { 'yes' } else { 'no' }",
      });
      expect(branched.results[0].value).toBe("yes");
      const caught = await run({
        command: "eval",
        script: "try { await Promise.reject(new Error('nope')) } catch (e) { e.message }",
      });
      expect(caught.results[0].value).toBe("nope");
      const finished = await run({
        command: "eval",
        script: "try { await 0; 7 } finally { 8 }",
      });
      expect(finished.results[0].value).toBe(7);
      const modernAwait = await run({ command: "eval", script: "await 0;\n/(?i:a)/.test('A')" });
      expect(modernAwait.results[0].value).toBe(true);
      const called = await run({ command: "eval", script: "await (async () => 6)()" });
      expect(called.results[0].value).toBe(6);
      const looped = await run({
        command: "eval",
        script: "let n = 0;\nfor await (const x of [1, 2]) n += x;\nn",
      });
      expect(looped.results[0].value).toBe(3);
    });

    test("runs a script once when it throws a SyntaxError", async () => {
      await open("/pad");
      const thrown = await run({
        command: "eval",
        script: "window.runs = (window.runs || 0) + 1; JSON.parse('{')",
      });
      expect(thrown.results[0]).toMatchObject({ ok: false, error: { code: "script_error" } });
      expect(thrown.results[0].error!.message).toContain("SyntaxError");
      expect((await run({ command: "eval", script: "window.runs" })).results[0].value).toBe(1);
      const invalid = await run({ command: "eval", script: "return (" });
      expect(invalid.results[0]).toMatchObject({ ok: false, error: { code: "script_error" } });
      expect(invalid.results[0].error!.message).toContain("Illegal return statement");
      expect(invalid.results[0].error!.message).toContain("As a function body");
      const runtime = await run({ command: "eval", script: "null.x" });
      expect(runtime.results[0].error!.message).not.toContain("As a function body");
    });

    test("hides secrets in script results", async () => {
      await open("/article");
      const body = await run({
        command: "eval",
        script: "({ value: document.querySelector('input[type=password]').value })",
      });
      expect(body.results[0].value).toEqual({ value: "••••••••" });
    });

    test("stops a script that runs too long and keeps the page usable", async () => {
      await open("/pad");
      const pending = await run({ command: "eval", script: "new Promise(() => {})", timeout: 300 });
      expect(pending.results[0]).toMatchObject({ ok: false, error: { code: "timeout" } });
      const looping = await run({ command: "eval", script: "while (true) {}", timeout: 300 });
      expect(looping.results[0]).toMatchObject({ ok: false, error: { code: "timeout" } });
      const after = await run({ command: "eval", script: "1 + 1" });
      expect(after.results[0]).toMatchObject({ ok: true, value: 2 });
    });

    test("reports a dialog that a script opens", async () => {
      await open("/pad");
      const body = await run({ command: "eval", script: "alert('from script')" });
      expect(body.results[0]).toMatchObject({
        ok: false,
        effect: "applied",
        error: { code: "dialog_pending", reason: "during_script" },
      });
      expect(body.dialog).toMatchObject({ type: "alert", message: "from script" });
      await closeDialog(body.dialog!);
      expect((await run({ command: "eval", script: "1" })).results[0]).toMatchObject({ value: 1 });
    });
  });

  describe("upload and drag", () => {
    test("uploads files from the session files only", async () => {
      await open("/upload");
      const single = await run({
        command: "upload",
        target: { label: "Single" },
        files: "report.txt",
      });
      expect(single.results[0]).toMatchObject({
        ok: true,
        effect: "applied",
        files: ["report.txt"],
      });
      expect(await page.title()).toBe("got report.txt:5");
      await run({
        command: "upload",
        target: { label: "Many" },
        files: ["report.txt", "data.csv"],
      });
      expect(await page.title()).toBe("many 2");
      const refused: Array<[unknown, string, string]> = [
        ["../" + outside.split("/").pop() + "/secret.txt", "forbidden_file", "outside_files"],
        [join(outside, "secret.txt"), "forbidden_file", "outside_files"],
        ["link.txt", "forbidden_file", "outside_files"],
        ["missing.txt", "forbidden_file", "missing"],
        ["../no-such-folder/secret.txt", "forbidden_file", "outside_files"],
        ["/no/such/file.txt", "forbidden_file", "outside_files"],
      ];
      for (const [name, code, reason] of refused) {
        const body = await run({ command: "upload", target: { label: "Single" }, files: name });
        expect(body.results[0], String(name)).toMatchObject({
          ok: false,
          effect: "none",
          error: { code, reason },
        });
      }
      const two = await run({
        command: "upload",
        target: { label: "Single" },
        files: ["report.txt", "data.csv"],
      });
      expect(two.results[0]).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
      const button = await run({
        command: "upload",
        target: { text: "Not a file input" },
        files: "report.txt",
      });
      expect(button.results[0]).toMatchObject({
        ok: false,
        error: { code: "not_actionable", reason: "not_file_input" },
      });
    });

    test("drags one element onto another", async () => {
      await open("/drag");
      const body = await run({
        command: "drag",
        source: { text: "Card" },
        target: { text: "Drop zone" },
      });
      expect(body.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(await page.title()).toBe("dropped card");
    });
  });

  describe("observe, events, and secrets", () => {
    test("observes a diff against the last snapshot or a given base", async () => {
      await open("/rows");
      const first = await run({ command: "snapshot" });
      const base = first.results[0].snapshotId as string;
      await page.evaluate(() => (window as unknown as { shift: () => void }).shift());
      const changed = await run({ command: "tab", action: "list" }, { observe: { mode: "diff" } });
      expect(changed.observe).toMatchObject({ base, additions: 3, removals: 3 });
      expect(changed.observe?.diff).toContain("-");
      expect(changed.observe?.diff).toContain('+    - StaticText "Order 1003"');
      const same = await run({ command: "tab", action: "list" }, { observe: { mode: "diff" } });
      expect(same.observe).toMatchObject({ diff: "", additions: 0, removals: 0 });
      const unknown = await run(
        { command: "tab", action: "list" },
        { observe: { mode: "diff", base: "s-999" } },
      );
      expect(unknown.observe).toMatchObject({ full: true });
      expect(unknown.observe?.snapshot).toContain("Order 1003");
      const other = await run(
        { command: "tab", action: "list" },
        { observe: { mode: "diff", base, interactive: true } },
      );
      expect(other.observe).toMatchObject({ full: true });
    });

    test("diffs against the last snapshot taken with the same options", async () => {
      await open("/rows");
      const first = await run({ command: "snapshot" });
      await run({ command: "snapshot", interactive: true });
      await page.evaluate(() => (window as unknown as { shift: () => void }).shift());
      const changed = await run({ command: "tab", action: "list" }, { observe: { mode: "diff" } });
      expect(changed.observe).toMatchObject({
        base: first.results[0].snapshotId,
        additions: 3,
        removals: 3,
      });
    });

    test("waits for the requests a click starts before observing", async () => {
      await open("/search");
      await run({ command: "snapshot" });
      const clicked = await run(
        { command: "click", target: { role: "button", name: "Search" } },
        { observe: { mode: "diff" } },
      );
      expect(clicked.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(clicked.observe?.diff).toContain("Result one");
    });

    test("stops waiting for a slow request after a limit", async () => {
      await open("/search");
      const started = Date.now();
      const clicked = await run(
        { command: "click", target: { role: "button", name: "Slow" } },
        { observe: { mode: "diff" } },
      );
      expect(clicked.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(Date.now() - started).toBeGreaterThan(1_000);
      expect(Date.now() - started).toBeLessThan(2_400);
    });

    test("does not wait for requests when nothing is observed", async () => {
      await open("/search");
      const started = Date.now();
      const clicked = await run({ command: "click", target: { role: "button", name: "Slow" } });
      expect(clicked.results[0]).toMatchObject({ ok: true, effect: "applied" });
      expect(Date.now() - started).toBeLessThan(1_000);
    });

    test("sends the whole snapshot when a diff would be longer", async () => {
      await open("/rows");
      await run({ command: "snapshot" });
      const moved = await run(
        { command: "navigate", url: `${base}/reads` },
        { observe: { mode: "diff" } },
      );
      expect(moved.observe).toMatchObject({ full: true });
      expect(moved.observe?.snapshot).toContain("Hello");
      expect(moved.observe?.diff).toBeUndefined();
    });

    test("keeps the diff base when a snapshot ends after its execution", async () => {
      const short = create({ limits: { executionLimitMs: 400 } });
      await open("/rows", short);
      const first = await run({ command: "snapshot" }, {}, short);
      const base = first.results[0].snapshotId as string;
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
      const observed = await run(
        { command: "tab", action: "list" },
        { observe: { mode: "diff" } },
        short,
      );
      expect(observed.observe).toMatchObject({ base });
      short.sessionEnded();
    });

    test("refuses old refs and tabs after other sessions ran in between", async () => {
      await open("/basic");
      const ref = refOf(await snapshot(), 'button "Save"');
      engine.prepare("s2");
      engine.browserReady();
      engine.prepare(SESSION);
      engine.browserReady();
      await open("/danger");
      await snapshot();
      const clicked = await run({ command: "click", target: ref });
      expect(clicked.results[0], JSON.stringify(clicked.results[0])).toMatchObject({
        ok: false,
        error: { code: "stale_ref", reason: "unknown" },
      });
      expect(await page.title()).toBe("Danger");
      const old = await run({ command: "snapshot", tab: "t1" });
      expect(old.results[0], JSON.stringify(old.results[0])).toMatchObject({
        ok: false,
        error: { code: "tab_not_found" },
      });
    });

    test("refuses old refs and execution ids after the same session starts again", async () => {
      await open("/basic");
      const ref = refOf(await snapshot(), 'button "Save"');
      engine.prepare(SESSION);
      engine.browserReady();
      await open("/counter");
      await snapshot();
      const clicked = await run({ command: "click", target: ref });
      expect(clicked.results[0], JSON.stringify(clicked.results[0])).toMatchObject({
        ok: false,
        error: { code: "stale_ref" },
      });
      expect(await count()).toBeUndefined();
      const status = await engine.executionStatus(SESSION, "x-2");
      expect(status.status, JSON.stringify(status.body)).toBe(422);
    });

    test("hides secrets in find results, errors, text, html, and clickable text", async () => {
      await open("/secret-paths");
      const text = (await snapshot()) + (await snapshot({ interactive: true }));
      for (const secret of ["5150", "9876", "zzz-script", "hidden words"]) {
        expect(text, text).not.toContain(secret);
      }
      expect(text).toMatch(/"Open" \[ref=e\d+\] clickable/);
      const found = await run({ command: "find", target: { role: "button" } });
      expect(JSON.stringify(found.results[0])).not.toContain("9876");
      const mismatch = await run({
        command: "click",
        target: { role: "button" },
        expect: { name: "Something else" },
      });
      expect(mismatch.results[0]).toMatchObject({ error: { reason: "expect_mismatch" } });
      expect(mismatch.results[0].error!.message).not.toContain("9876");
      const reads = await run([
        { command: "get", what: "text", target: "#box" },
        { command: "get", what: "html", target: "#box" },
      ]);
      for (const result of reads.results) {
        expect(String(result.value)).not.toContain("hunter22");
        expect(String(result.value)).not.toContain("pass1234");
      }
    });

    test("hides a secret that HTML escapes", async () => {
      await open("/secret-html");
      const html = (await run({ command: "get", what: "html", target: "#box" })).results[0];
      expect(String(html.value)).toContain("Shown:");
      expect(String(html.value)).not.toContain("123");
    });

    test("hides the value of a secret textarea in the snapshot", async () => {
      await open("/secret-textarea");
      const text = await snapshot();
      expect(text).toContain('textbox "Recovery"');
      expect(text).not.toContain("swordfish");
    });

    test("hides a short secret in error messages", async () => {
      await open("/short-secret");
      const mismatch = await run({
        command: "click",
        target: { role: "button" },
        expect: { name: "Other" },
      });
      expect(mismatch.results[0].error!.message).toContain("PIN");
      expect(mismatch.results[0].error!.message).not.toContain("42");
      await open("/short-cover");
      const covered = await run({ command: "click", target: { text: "Under" } });
      expect(covered.results[0]).toMatchObject({ error: { reason: "covered" } });
      expect(covered.results[0].error!.message).toContain("PIN");
      expect(covered.results[0].error!.message).not.toContain("42");
    });

    test("hides secrets from closed shadow roots and editable secret fields", async () => {
      await open("/secret-closed");
      const read = await run({ command: "get", what: "text", target: "body" });
      expect(String(read.results[0].value)).toContain("Code:");
      expect(String(read.results[0].value)).not.toContain("closed-secret-99");
      expect(String(read.results[0].value)).not.toContain("editable-secret-77");
      const html = await run({ command: "get", what: "html", target: "body" });
      expect(String(html.results[0].value)).not.toContain("closed-secret-99");
      expect(String(html.results[0].value)).not.toContain("editable-secret-77");
    });

    test("hides editable secret regions in interactive snapshots", async () => {
      await open("/secret-closed");
      const text = (await snapshot()) + (await snapshot({ interactive: true }));
      expect(text).not.toContain("editable-secret-77");
      expect(text).not.toContain("closed-secret-99");
      await open("/secret-editable");
      const short = await snapshot({ interactive: true });
      expect(short).toContain("Note");
      expect(short).not.toContain("zqx");
    });

    test("hides short secrets from closed shadow roots in errors and find results", async () => {
      await open("/secret-shadow-name");
      const mismatch = await run({
        command: "click",
        target: { role: "button" },
        expect: { name: "Other" },
      });
      expect(mismatch.results[0].error!.message).toContain("PIN");
      expect(mismatch.results[0].error!.message).not.toContain("qzv");
      const found = await run({ command: "find", target: { role: "button" } });
      expect(found.results[0]).toMatchObject({ matches: [{ name: "PIN ••••••••" }] });
      await open("/secret-shadow-cover");
      const covered = await run({ command: "click", target: { text: "Under" } });
      expect(covered.results[0]).toMatchObject({ error: { reason: "covered" } });
      expect(covered.results[0].error!.message).toContain("PIN");
      expect(covered.results[0].error!.message).not.toContain("qzv");
    });

    test("hides the part of a secret region that a read targets", async () => {
      await open("/secret-inner");
      const reads = await run([
        { command: "get", what: "text", target: "#inner" },
        { command: "get", what: "html", target: "#inner" },
      ]);
      for (const result of reads.results) {
        expect(String(result.value), String(result.value)).not.toContain("bravo");
      }
    });

    test("hides a secret that the clickable text limit cuts through", async () => {
      await open("/secret-cut");
      const text = await snapshot({ interactive: true });
      expect(text).toContain("xxxx");
      expect(text).not.toContain("hunt");
    });

    test("hides secret editable regions that contain markup in text and html", async () => {
      await open("/secret-markup");
      const reads = await run([
        { command: "get", what: "text", target: "#box" },
        { command: "get", what: "html", target: "#box" },
      ]);
      for (const result of reads.results) {
        expect(String(result.value)).toContain("Note");
        for (const secret of ["qqqq", "zzzz", "wwww"]) {
          expect(String(result.value), String(result.value)).not.toContain(secret);
        }
      }
    });

    test("hides a short secret in find results", async () => {
      await open("/short-secret");
      const found = await run({ command: "find", target: { role: "button" } });
      expect(found.results[0]).toMatchObject({ matches: [{ name: "PIN ••••••••" }] });
    });

    test("hides a secret in the names of the elements around it", async () => {
      await open("/secret-name");
      const text = await snapshot();
      expect(text).not.toContain("9876");
      expect(text).not.toContain("4321");
      expect(text).toContain('button "Code ••••••••"');
    });

    test("hides passwords and filled credentials", async () => {
      await open("/secrets");
      const text = await snapshot();
      expect(text).toContain('textbox "User"');
      expect(text).toContain("jun@steel.dev");
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("vault-secret");
      expect(text).toMatch(/textbox "Password" \[ref=e\d+\]: ••••••••\n/);
      for (const label of ["Password", "Vault"]) {
        expect(
          (await run({ command: "get", what: "value", target: { label } })).results[0],
        ).toMatchObject({
          value: null,
          masked: true,
        });
      }
      expect(
        (
          await run({
            command: "get",
            what: "attr",
            target: { label: "Password" },
            attribute: "value",
          })
        ).results[0],
      ).toMatchObject({ masked: true });
      expect(
        (await run({ command: "get", what: "value", target: { label: "User" } })).results[0],
      ).toMatchObject({
        value: "jun@steel.dev",
      });
    });
  });
});
