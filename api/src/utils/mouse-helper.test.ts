import http from "node:http";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getChromeExecutablePath, installMouseHelper } from "./browser.js";

/** Allows nothing from outside the site, not even images in data: addresses. */
const POLICY = "default-src 'self'; style-src 'self' 'unsafe-inline'";

describe("the mouse cursor drawn into pages", () => {
  let browser: Browser;
  let server: http.Server;
  let url: string;

  beforeAll(async () => {
    server = http.createServer((_request, response) => {
      response.setHeader("content-type", "text/html");
      response.setHeader("content-security-policy", POLICY);
      // Sites often style every icon they have.
      response.end("<style>svg, path { display: none; fill: red }</style><body></body>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    browser = await puppeteer.launch({
      executablePath: getChromeExecutablePath(),
      args: ["--no-sandbox"],
    });
  });

  afterAll(async () => {
    await browser?.close();
    server?.close();
  });

  it("shows at the pointer without loading anything that a site's policy blocks", async () => {
    const page = await browser.newPage();
    const problems: string[] = [];
    page.on("requestfailed", (request) => problems.push(request.url()));
    page.on("console", (message) => problems.push(message.text()));
    await installMouseHelper(page, "desktop");
    await page.goto(url);

    await page.mouse.move(100, 80);
    const around = { x: 90, y: 70, width: 40, height: 40 };
    const withCursor = await page.screenshot({ clip: around, encoding: "base64" });
    await page.mouse.move(300, 300);
    const without = await page.screenshot({ clip: around, encoding: "base64" });
    expect(problems).toEqual([]);
    expect(withCursor).not.toBe(without);
    // The AI reads the page through this tree, and the cursor is not part of the page.
    expect(JSON.stringify(await page.accessibility.snapshot())).not.toMatch(/image|img/);
    await page.close();
  });
});
