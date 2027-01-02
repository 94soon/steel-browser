import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { CommandEngine } from "../commands/engine.js";
import { SECRET_MASK as MASK } from "../commands/secrets.js";
import { HumanControl } from "./human-control.js";
import { PersonControl, type PersonInput } from "./person-control.js";
import { startEngine } from "./test-engine.js";

const chrome = process.env.CHROME_EXECUTABLE_PATH;
const SITE = "https://bank.test";
const FRAME = "https://pay.test";

const PAGES: Record<string, string> = {
  [`${SITE}/login`]: `<!doctype html><title>Sign in</title>
    <label>Name <input id="name" value="Guest"></label>
    <label>Code <input id="code" oninput="document.title = 'Typed ' + this.value; echo.textContent = this.value.split('').join(' ')"></label>
    <label>CVC <input id="cvc" maxlength="3"></label>
    <p id="echo" style="height: 20px; margin: 0"></p>
    <button onclick="pin.value += '7'">7</button><input id="pin" aria-label="PIN">
    <div id="host"></div><script>host.attachShadow({mode: 'open'}).innerHTML = '<input id="inner" aria-label="Inner">'</script>`,
  [`${SITE}/boxes`]: `<!doctype html><title>Code</title>
    ${"<input maxlength=1 oninput='this.nextElementSibling?.focus()'>".repeat(6)}
    <p>Sent to 482913</p>`,
  [`${SITE}/pay`]: `<!doctype html><title>Pay</title><iframe src="${FRAME}/card"></iframe>`,
  [`${FRAME}/card`]: `<!doctype html><input id="card" aria-label="Card">`,
  [`${SITE}/ask`]: `<!doctype html><title>Ask</title><input id="cvc" aria-label="CVC">
    <button style="position: fixed; inset: 50% 0 0 0" onclick="document.title = confirm('Send it?') ? 'Sent' : 'Not sent'">Send</button>`,
  [`${SITE}/drag`]: `<!doctype html><title>Drag</title>
    <script>onmousemove = (event) => { document.title = "Moved with " + event.buttons }</script>`,
  [`${SITE}/press`]: `<!doctype html><title>Press</title><script>
    onmousedown = () => { document.title = "Hello " + prompt("Name?", "Guest") };
    onmousemove = (event) => { document.title = "Moved with " + event.buttons }</script>`,
  [`${SITE}/editor`]: `<!doctype html><title>Editor</title><iframe></iframe>
    <script>frames[0].document.write('<input id="inner" autofocus>'); frames[0].document.close()</script>`,
  [`${SITE}/qr`]: `<!doctype html><title>QR</title><canvas id="login-qr" width="200" height="200"></canvas>
    <script>const c = document.querySelector("canvas").getContext("2d"); c.fillRect(0, 0, 90, 90)</script>`,
  ["http://plain.test/"]: `<!doctype html><title>Plain</title><input id="name">`,
};

describe.skipIf(!chrome)("a person in control of the browser", () => {
  let browser: Browser;
  let page: Page;
  let engine: CommandEngine;
  let control: HumanControl;
  let person: PersonControl;

  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath: chrome,
      headless: true,
      // Another site in a frame then gets its own process, as in a real browser.
      args: ["--no-sandbox", "--site-per-process"],
    });
    browser.on("targetcreated", async (target) => {
      const opened = await target.page().catch(() => null);
      if (opened && opened !== page) await answerFor(opened);
    });
    page = (await browser.pages())[0]!;
    await answerFor(page);
  });

  afterAll(() => browser?.close());

  async function answerFor(target: Page) {
    await target.setRequestInterception(true);
    target.on("request", (request) => {
      const body = PAGES[request.url()];
      void request.respond(body ? { contentType: "text/html", body } : { status: 404, body: "" });
    });
  }

  beforeEach(async () => {
    control = new HumanControl();
    control.give("ai");
    engine = startEngine(browser, control);
    person = new PersonControl(control, engine);
  });

  const run = async (...commands: object[]) =>
    (await engine.handle({ sessionId: "s1", body: { commands } })).body as any;
  const open = (url: string) => run({ command: "navigate", url });
  const targetId = () => engine.tabs()[0]!.targetId;
  const confirmed = { origin: SITE, pageOrigin: SITE };
  const text = (value: string): PersonInput => ({ type: "text", text: value });
  const type = (value: string, sites = confirmed) => person.input(targetId(), [text(value)], sites);
  const snapshot = async () => (await run({ command: "snapshot" })).results[0].snapshot as string;

  const changedPixels = (...pictures: [string, string]) =>
    page.evaluate(async (both) => {
      const [a, b] = await Promise.all(
        both.map(async (base64) => {
          const bytes = Uint8Array.from(atob(base64), (letter) => letter.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes]));
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
          canvas.drawImage(bitmap, 0, 0);
          return new Uint32Array(
            canvas.getImageData(0, 0, bitmap.width, bitmap.height).data.buffer,
          );
        }),
      );
      return a!.filter((pixel, index) => pixel !== b![index]).length;
    }, pictures);

  test("the AI's work stops, and nothing more is read, done or shown", async () => {
    await open(`${SITE}/login`);
    const waiting = run({ command: "wait", text: "never", timeout: 20_000 }, { command: "reload" });
    while (!engine.busy()) await new Promise((resolve) => setTimeout(resolve, 10));
    const started = Date.now();
    await person.switchTo("person");
    expect((await waiting).error.code).toBe("person_in_control");
    expect(Date.now() - started).toBeLessThan(4000);
    for (const command of [{ command: "snapshot" }, { command: "click", target: "#name" }]) {
      const answer = await engine.handle({ sessionId: "s1", body: { commands: command } });
      expect(answer).toMatchObject({ status: 423, body: { error: { code: "person_in_control" } } });
      expect(Object.keys(answer.body)).toEqual(["error"]);
    }
  });

  test("the AI reads the page again before it changes anything", async () => {
    await open(`${SITE}/login`);
    await person.switchTo("person");
    await person.switchTo("ai");
    const click = { command: "click", target: "#name" };
    expect((await run(click)).error.code).toBe("read_first");
    expect((await run({ command: "tab", action: "list" }, click)).error.code).toBe("read_first");
    expect((await run({ command: "snapshot" }, click)).state).toBe("completed");
    expect((await run(click)).state).toBe("completed");
  });

  test("what was typed is hidden in its field and everywhere else", async () => {
    await open(`${SITE}/login`);
    await person.switchTo("person");
    await page.focus("#code");
    expect(await type("482913")).toBe(true);
    await page.focus("#cvc");
    await type("123");
    await page.evaluate(() => {
      const inner = document.querySelector("#host")!.shadowRoot!.querySelector("input")!;
      inner.focus();
    });
    await type("Tokyo 1-2");
    // A keypad on the page, without a single key.
    await page.click("button");
    await person.switchTo("ai");

    const body = await run(
      { command: "snapshot" },
      { command: "get", what: "value", target: "#cvc" },
      { command: "get", what: "text", target: "#echo" },
      { command: "get", what: "html", target: "body" },
      { command: "get", what: "value", target: "#pin" },
      { command: "get", what: "value", target: "#name" },
    );
    expect(body.state).toBe("completed");
    const [{ snapshot: shown }, cvc, echo, , pin, name] = body.results;
    expect(shown).toContain("Guest");
    expect([cvc.masked, pin.masked, echo.value, name.value]).toEqual([true, true, MASK, "Guest"]);
    expect(body.page.title).toBe(`Typed ${MASK}`);
    for (const typed of ["482913", "4 8 2 9 1 3", "123", "Tokyo 1"]) {
      expect(JSON.stringify(body)).not.toContain(typed);
    }
  });

  test("a code typed into one box per digit is hidden on the next page too", async () => {
    await open(`${SITE}/boxes`);
    await person.switchTo("person");
    await page.focus("input");
    await type("482913");
    await person.switchTo("ai");
    await open(`${SITE}/boxes`);
    expect(await snapshot()).toContain(`Sent to ${MASK}`);
  });

  test("pictures for the AI show neither what was typed nor a sign-in QR code", async () => {
    const picture = async () => (await run({ command: "screenshot" })).results[0].data as string;
    await open(`${SITE}/login`);
    const empty = await picture();
    // Chrome may draw the edge of a button a little differently the next time.
    const A_FEW = 10;
    await person.switchTo("person");
    await page.focus("#code");
    await type("482913");
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    const shown = await page.screenshot({ encoding: "base64" });
    expect(await changedPixels(shown, empty)).toBeGreaterThan(5 * A_FEW);
    await person.switchTo("ai");
    expect(await changedPixels(await picture(), empty)).toBeLessThan(A_FEW);
    // The page itself looks as before.
    expect(await page.$eval("#code", (field) => field.getAttribute("style"))).toBeNull();

    await open(`${SITE}/qr`);
    const hidden = await picture();
    await page.$eval("canvas", (canvas) => canvas.remove());
    expect(await changedPixels(await picture(), hidden)).toBeLessThan(A_FEW);
  });

  test("scripts and PDFs, which could show it, are refused from then on", async () => {
    await open(`${SITE}/login`);
    const script = { command: "eval", script: "1" };
    expect((await run(script)).state).toBe("completed");
    await person.switchTo("person");
    await page.focus("#cvc");
    await type("1");
    await person.switchTo("ai");
    for (const command of [script, { command: "pdf" }]) {
      const { results } = await run({ command: "snapshot" }, command);
      expect(results[1].error.code).toBe("hidden_from_ai");
    }
  });

  test("text goes only to the site that the person confirmed", async () => {
    await open(`${SITE}/pay`);
    await person.switchTo("person");
    const frame = page.frames()[1]!;
    await frame.waitForSelector("#card");
    await page.focus("iframe");
    await frame.focus("#card");
    const sites = { origin: FRAME, pageOrigin: SITE };
    expect(await person.focus(targetId())).toMatchObject({ ...sites, editable: true, safe: true });
    expect(await type("4111")).toBe(false);
    expect(await type("4111 1111 1111 1111", sites)).toBe(true);
    expect(await frame.$eval("#card", (field) => (field as HTMLInputElement).value)).toBe(
      "4111 1111 1111 1111",
    );
    await person.switchTo("ai");
    expect(await snapshot()).not.toContain("4111");
  });

  test("a frame without an address of its own counts as the page around it", async () => {
    await open(`${SITE}/editor`);
    await person.switchTo("person");
    const frame = page.frames()[1]!;
    await page.focus("iframe");
    await frame.focus("#inner");
    expect(await person.focus(targetId())).toMatchObject({ origin: SITE, safe: true });
    expect(await type("hello")).toBe(true);
  });

  test("taking control twice does not reveal what was typed before", async () => {
    await open(`${SITE}/login`);
    await person.switchTo("person");
    await page.focus("#cvc");
    await type("123");
    // This field was not there before.
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", '<input id="late" aria-label="Late">');
      document.querySelector<HTMLInputElement>("#late")!.focus();
    });
    await type("456");
    await person.switchTo("person");
    await person.switchTo("ai");
    const { results } = await run(
      { command: "snapshot" },
      { command: "get", what: "value", target: "#cvc" },
      { command: "get", what: "value", target: "#late" },
    );
    expect([results[1].masked, results[2].masked]).toEqual([true, true]);
  });

  test("the person answers a dialog, and nothing else reaches the page before", async () => {
    await open(`${SITE}/ask`);
    await person.switchTo("person");
    const at = { x: 0.5, y: 0.8, modifiers: 0, clicks: 1 };
    const click: PersonInput[] = [
      { type: "down", ...at },
      { type: "up", ...at },
    ];
    const started = Date.now();
    expect(await person.input(targetId(), click)).toBe(true);
    const target = targetId();
    const { id, ...dialog } = person.state().dialog!;
    expect(dialog).toEqual({ target, type: "confirm", message: "Send it?" });
    expect(await person.input(target, [{ type: "reload" }])).toBe(false);
    const accept = { type: "dialog", accept: true } as const;
    expect(await person.input(target, [{ ...accept, id: `${id}0` }])).toBe(false);
    expect(await person.input(target, [{ ...accept, id }])).toBe(true);
    await expect.poll(() => page.title()).toBe("Sent");
    expect(person.state().dialog).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2500);
  });

  test("what was typed stays hidden when a dialog was open at the hand-back", async () => {
    await open(`${SITE}/ask`);
    await person.switchTo("person");
    await page.focus("#cvc");
    await type("123");
    const at = { x: 0.5, y: 0.8, modifiers: 0, clicks: 1 };
    await person.input(targetId(), [
      { type: "down", ...at },
      { type: "up", ...at },
    ]);
    await person.switchTo("ai");
    expect(person.state().dialog).toBeUndefined();
    const refused = await run({ command: "snapshot" });
    expect(refused.results[0].error.code).toBe("dialog_pending");
    const { results } = await run(
      { command: "dialog", dialog: refused.dialog.id, action: "dismiss" },
      { command: "snapshot" },
      { command: "get", what: "value", target: "#cvc" },
    );
    expect(results[2].masked).toBe(true);
    expect(JSON.stringify(results)).not.toContain("123");
  });

  test("accepting a question keeps the text that the page suggests", async () => {
    await open(`${SITE}/press`);
    await person.switchTo("person");
    const at = { x: 0.5, y: 0.5, modifiers: 0 };
    await person.input(targetId(), [{ type: "down", ...at, clicks: 1 }]);
    // The button goes up while the question is open.
    expect(await person.input(targetId(), [{ type: "up", ...at, clicks: 1 }])).toBe(false);
    const { id } = person.state().dialog!;
    await person.input(targetId(), [{ type: "dialog", id, accept: true }]);
    await expect.poll(() => page.title()).toBe("Hello Guest");
    await person.input(targetId(), [{ type: "move", ...at, x: 0.6 }]);
    await expect.poll(() => page.title()).toBe("Moved with 0");
  });

  test("a tab that hangs at the hand-back holds up only its own commands", async () => {
    await open(`${SITE}/login`);
    const opened = await run({ command: "tab", action: "new" });
    const other = opened.results[0].tab;
    await run({ command: "navigate", url: `${FRAME}/card`, tab: other });
    const pages = await browser.pages();
    const hanging = pages.find((candidate) => candidate.url().startsWith(FRAME))!;
    await person.switchTo("person");
    await hanging.focus("#card");
    const tab = engine.tabs().find(({ id }) => id === other)!;
    const sites = { origin: FRAME, pageOrigin: FRAME };
    await person.input(tab.targetId, [text("4111 1111")], sites);
    const hang = hanging.evaluate(() => {
      for (const end = Date.now() + 4000; Date.now() < end; );
    });
    await person.switchTo("ai");
    const read = { command: "snapshot", tab: engine.tabs()[0]!.id };
    const { results } = await run(read, { command: "snapshot", tab: other });
    expect(results[0].ok).toBe(true);
    expect(results[1].error.code).toBe("hidden_from_ai");
    await hang;
    const after = await run({ command: "get", what: "value", target: "#card", tab: other });
    expect(after.results[0].masked).toBe(true);
    await hanging.close();
  });

  test("dragging holds the button down", async () => {
    await open(`${SITE}/drag`);
    await person.switchTo("person");
    const at = { x: 0.5, y: 0.5, modifiers: 0 };
    await person.input(targetId(), [{ type: "down", ...at, clicks: 1 }]);
    await person.input(targetId(), [{ type: "move", ...at, x: 0.6 }]);
    await expect.poll(() => page.title()).toBe("Moved with 1");
    await person.input(targetId(), [{ type: "up", ...at, clicks: 1 }]);
    await person.input(targetId(), [{ type: "move", ...at, x: 0.7 }]);
    await expect.poll(() => page.title()).toBe("Moved with 0");
  });

  test("nothing can be typed into a page without HTTPS", async () => {
    await page.goto("http://plain.test/");
    await person.switchTo("person");
    await page.focus("#name");
    const origin = "http://plain.test";
    expect(await person.focus(targetId())).toMatchObject({ origin, safe: false });
    expect(await type("secret", { origin, pageOrigin: origin })).toBe(false);
  });

  test("clicks land on the same part of the page, and stop with the control", async () => {
    await open(`${SITE}/login`);
    await person.switchTo("person");
    const { x, y, width, height } = (await (await page.$("button"))!.boundingBox())!;
    const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const at = { x: (x + width / 2) / view.width, y: (y + height / 2) / view.height, modifiers: 0 };
    const click: PersonInput[] = [
      { type: "down", ...at, clicks: 1 },
      { type: "up", ...at, clicks: 1 },
    ];
    const pin = () => page.$eval("#pin", (field) => (field as HTMLInputElement).value);
    expect(await person.input(targetId(), click)).toBe(true);
    expect(await pin()).toBe("7");
    await person.switchTo("ai");
    expect(await person.input(targetId(), click)).toBe(false);
    expect(await pin()).toBe("7");
  });
});
