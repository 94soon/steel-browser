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

  test.each(Array.from({length:80},(_, n)=>n))("loop %i", async () => {
    const picture = async () => (await run({ command: "screenshot" })).results[0].data as string;
    await open(`${SITE}/boxes`);
    await person.switchTo("person");
    await page.focus("input");
    await type("482913");
    await person.switchTo("ai");
    await open(`${SITE}/boxes`);
    await snapshot();
    control = new HumanControl(); control.give("ai"); engine = startEngine(browser, control); person = new PersonControl(control, engine);
    await open(`${SITE}/login`);
    const empty = await picture();
    await person.switchTo("person");
    await page.focus("#code");
    await type("482913");
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await person.switchTo("ai");
    const now = await picture();
    if (now !== empty) { const again = await picture(); console.log("SHOT-A " + empty + "\nSHOT-B " + now + "\nSHOT-C same-again=" + (again === now) + " again-empty=" + (again === empty)); }
    expect(now === empty).toBe(true);
    // The page itself looks as before.
    expect(await page.$eval("#code", (field) => field.getAttribute("style"))).toBeNull();

  });
});
