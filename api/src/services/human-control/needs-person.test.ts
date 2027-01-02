import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { CommandEngine } from "../commands/engine.js";
import { startEngine } from "./test-engine.js";

const chrome = process.env.CHROME_EXECUTABLE_PATH;
const FORM = `<form><input name="user"><input type="password"><button>Sign in</button></form>`;
const BOX = `<div style="width: 200px; height: 200px`;

/** What a page shows, and what it needs from the person. */
const PAGES: [name: string, html: string, needs: string | undefined][] = [
  ["a sign-in form", FORM, "sign_in"],
  ["a sign-in form that is not open", `<h1>Shop</h1><div hidden>${FORM}</div>`, undefined],
  ["a code field", `<input autocomplete="one-time-code">`, "code"],
  ["a code field by its name", `<label>인증번호 <input aria-label="인증번호"></label>`, "code"],
  ["a box per digit", "<input maxlength=1>".repeat(6), "code"],
  ["a discount code", `<input name="coupon_code" placeholder="Discount code">`, undefined],
  [
    "a wait for the phone",
    "<h1>Check your phone</h1><p>Tap Yes on your phone</p>",
    "phone_approval",
  ],
  ["the same in Korean", "<p>스마트폰 앱에서 로그인을 승인해 주세요</p>", "phone_approval"],
  ["the same in Japanese", "<p>スマートフォンで承認してください</p>", "phone_approval"],
  [
    "a sign-in QR code",
    `<p>Scan to log in</p><canvas id="qr" width=200 height=200></canvas>`,
    "qr",
  ],
  [
    "a QR code of a shop",
    `<p>Our app</p><canvas id="qr" width=200 height=200></canvas>`,
    undefined,
  ],
  ["a full-page bot check", "<title>Just a moment...</title><p>Verifying</p>", "bot_check"],
  [
    "a bot check in a frame",
    `${FORM}<iframe width=300 height=65 src="https://challenges.cloudflare.com/turnstile"></iframe>`,
    "bot_check",
  ],
  [
    "a bot check that is done",
    `${FORM}<input type=hidden name="cf-turnstile-response" value="ok">
      <iframe width=300 height=65 src="https://challenges.cloudflare.com/turnstile"></iframe>`,
    "sign_in",
  ],
  [
    "a bot check that nobody sees",
    `<iframe width=256 height=60 src="https://www.google.com/recaptcha/api2/anchor?size=invisible"></iframe>`,
    undefined,
  ],
  ["an article about signing in", `<p>${"Approve it on your phone. ".repeat(200)}</p>`, undefined],
  ["a shop", `<h1>Shoes</h1><input type="search">${BOX}">A picture</div>`, undefined],
];

let browser: Browser;
let page: Page;
let engine: CommandEngine;
let html = "";

beforeAll(async () => {
  if (!chrome) return;
  const args = ["--no-sandbox", "--site-per-process"];
  browser = await puppeteer.launch({ executablePath: chrome, args });
  page = (await browser.pages())[0]!;
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    const isPage = request.url() === "https://shop.test/";
    void request.respond({ contentType: "text/html; charset=utf-8", body: isPage ? html : "ok" });
  });
  engine = startEngine(browser);
});
afterAll(() => browser?.close());

test.skipIf(!chrome).each(PAGES)("sees what %s needs", async (_name, body, needs) => {
  html = `<!doctype html>${body}`;
  const answer = await engine.handle({
    sessionId: "s1",
    body: {
      commands: [{ command: "navigate", url: "https://shop.test/" }, { command: "snapshot" }],
    },
  });
  const { results, needsPerson } = answer.body as {
    results: { ok: boolean }[];
    needsPerson?: string;
  };
  expect(results.every(({ ok }) => ok)).toBe(true);
  expect(needsPerson).toBe(needs);
});
