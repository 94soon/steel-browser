import http from "node:http";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, expect, describe, test, vi } from "vitest";
import { schemas } from "../../plugins/schemas.js";
import { CDPService } from "../../services/cdp/cdp.service.js";
import { InMemoryStorage } from "../../services/cdp/instrumentation/storage/index.js";
import { ShutdownReason } from "../../services/cdp/plugins/core/base-plugin.js";
import logsRoutes from "./logs.routes.js";

vi.mock("../../services/file.service.js", () => ({
  FileService: {
    getInstance: () => ({
      cleanupFiles: vi.fn().mockResolvedValue(undefined),
      getBaseFilesPath: () => os.tmpdir(),
    }),
  },
}));

vi.mock("../../services/timezone-fetcher.service.js", () => ({
  TimezoneFetcher: class {
    getTimezone() {
      return Promise.resolve("UTC");
    }
  },
}));

vi.mock("../../utils/extensions.js", () => ({
  getExtensionPaths: vi.fn().mockResolvedValue([]),
}));

const logger = {
  child: () => logger,
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

const PAGE = `<!doctype html><title>Shop</title>
  <input id="name"><input id="password" type="password">
  <script>
    window.addEventListener("input", ({ target }) => console.error("invalid " + target.value), true);
  </script>`;

describe.skipIf(!process.env.CHROME_EXECUTABLE_PATH)("GET /v1/logs/errors", () => {
  let site: http.Server;
  let origin: string;
  let service: CDPService;
  let client: Browser;
  let page: Page;
  let app: FastifyInstance;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "errors-"));

  beforeAll(async () => {
    site = http.createServer((request, response) => {
      if (request.url!.startsWith("/missing")) response.statusCode = 404;
      response.setHeader("content-type", "text/html");
      response.setHeader("set-cookie", "sid=correct-horse-battery; HttpOnly");
      response.end(
        request.url === "/early" ? `<script>throw Error("too early")</script>${PAGE}` : PAGE,
      );
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

    const log = logger as unknown as FastifyBaseLogger;
    service = new CDPService({}, log, new InMemoryStorage(), false);
    await service.startNewSession({
      options: {
        headless: true,
        args: ["--no-sandbox", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"],
      },
      skipFingerprintInjection: true,
      userDataDir: dataDir,
    });
    client = await puppeteer.connect({
      browserWSEndpoint: service.getBrowserInstance()!.wsEndpoint(),
      defaultViewport: null,
    });
    page = (await client.pages())[0];
    app = Fastify();
    app.decorate("cdpService", service);
    for (const schema of schemas) app.addSchema(schema);
    await app.register(logsRoutes, { prefix: "/v1/logs" });
  });

  afterAll(async () => {
    await app?.close();
    await client?.disconnect();
    await service?.shutdown(ShutdownReason.SESSION_END);
    await new Promise((resolve) => site.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const read = async (query = "limit=100") => {
    const response = await app.inject(`/v1/logs/errors?${query}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };

  test("tells what went wrong on a real page, without its secrets", async () => {
    await page.goto(`${origin}/shop?user=QUERYSECRET`);
    await page.type("#name", "blue whale");
    await page.type("#password", "hunter2!");
    await page.evaluate(
      async (elsewhere) => {
        await fetch("/missing?q=QUERYSECRET", { method: "POST", body: "BODYSECRET" });
        await fetch(elsewhere).catch(() => {});
        await fetch("http://127.0.0.1:1/?q=QUERYSECRET").catch(() => {});
        const stop = new AbortController();
        const stopped = fetch("/stopped", { signal: stop.signal }).catch(() => {});
        stop.abort();
        await stopped;
        console.error("the server saw correct-horse-battery");
        console.warn("only a warning");
        setTimeout(() => {
          throw new TypeError("cart is empty");
        });
      },
      origin.replace("127.0.0.1", "localhost"),
    );
    await expect.poll(async () => JSON.stringify(await read())).toContain("cart is empty");

    const { errors } = await read();
    const text = JSON.stringify(errors);
    expect(text).not.toMatch(/SECRET|invalid [a-z]|whale|blue|hunt|horse|warning|stopped/);
    expect(text).toContain("blocked by CORS policy");
    expect(errors[0]).toMatchObject({
      kind: "exception",
      message: expect.stringMatching(/TypeError: cart is empty/),
      page: `${origin}/shop`,
      count: 1,
    });
    const requests = errors.filter(({ kind }: { kind: string }) => kind === "request");
    expect(requests).toMatchObject([
      { message: "net::ERR_UNSAFE_PORT", method: "GET", url: "http://127.0.0.1:1/" },
      { message: expect.stringContaining("net::ERR_FAILED"), method: "GET" },
      { status: 404, method: "POST", url: `${origin}/missing` },
    ]);
  });

  test("names the page that could not be opened", async () => {
    await page.goto(`${origin}/missing?q=QUERYSECRET`);
    await expect
      .poll(async () => (await read("limit=1")).errors[0])
      .toMatchObject({ status: 404, page: `${origin}/missing` });
  });

  test("covers frames from other sites", async () => {
    await page.goto(`${origin}/shop`);
    await page.evaluate(
      (src) => {
        const frame = document.createElement("iframe");
        frame.src = src;
        document.body.append(frame);
        return new Promise((resolve) => (frame.onload = resolve));
      },
      `${origin.replace("127.0.0.1", "localhost")}/early`,
    );
    const frame = page.frames()[1];
    const field = (await frame.$("#name"))!;
    // Chrome sometimes takes only the first letter while the frame is new.
    await expect
      .poll(async () => {
        await field.evaluate((input) => ((input as HTMLInputElement).value = ""));
        await field.type("green turtle");
        return field.evaluate((input) => (input as HTMLInputElement).value);
      })
      .toBe("green turtle");
    await frame.evaluate(() => fetch("/missing-in-frame"));
    await page.evaluate(() => console.error("the frame sent green turtle"));
    await expect.poll(async () => JSON.stringify(await read())).toContain("the frame sent ••••");

    const { errors } = await read("limit=10");
    expect(JSON.stringify(errors)).not.toMatch(/green|turtle/);
    const inFrame = { page: `${origin}/shop` };
    expect(errors).toContainEqual(
      expect.objectContaining({ ...inFrame, message: expect.stringContaining("too early") }),
    );
    expect(errors).toContainEqual(
      expect.objectContaining({
        ...inFrame,
        status: 404,
        url: expect.stringContaining("localhost"),
      }),
    );
  });

  test("gives as many as asked, within a limit", async () => {
    const { errors, total } = await read("limit=1");
    expect(errors).toHaveLength(1);
    expect(total).toBeGreaterThan(1);
    expect((await app.inject("/v1/logs/errors?limit=0")).statusCode).toBe(400);
    expect((await app.inject("/v1/logs/errors?limit=101")).statusCode).toBe(400);
  });
});
