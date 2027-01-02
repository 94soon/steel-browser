import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import ejs from "ejs";
import puppeteer, { type Browser } from "puppeteer-core";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { getChromeExecutablePath } from "../../utils/browser.js";

const TEMPLATE = new URL("../../templates/live-session-streamer.ejs", import.meta.url);
const RELAY = new URL("../../../../ui/src/live-relay.ts", import.meta.url);
const JPEG_COLOR = "rgb(200, 30, 30)";

describe("the live view in a browser that doesn't let a sandboxed page connect", () => {
  let browser: Browser;
  let server: http.Server;
  let sockets: WebSocketServer;
  let url: string;
  const received: any[] = [];
  const opened: string[] = [];

  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath: getChromeExecutablePath(),
      args: ["--no-sandbox"],
    });
    const painter = await browser.newPage();
    await painter.setContent(`<body style="background: ${JPEG_COLOR}">`);
    const frame = await painter.screenshot({ type: "jpeg" });
    await painter.close();

    const relay = ts.transpile(await readFile(RELAY, "utf8"), {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    });
    server = http.createServer(async (request, response) => {
      const { pathname } = new URL(request.url!, url);
      if (pathname === "/relay.js") {
        response.setHeader("content-type", "text/javascript").end(relay);
        return;
      }
      response.setHeader("content-type", "text/html");
      if (pathname === "/view") {
        // What the browser in the Claude app does to a page without an origin.
        response.setHeader("content-security-policy", "connect-src 'none'");
        response.end(
          await ejs.renderFile(TEMPLATE.pathname, {
            wsUrl: `${url.replace("http", "ws")}/cast`,
            showControls: true,
            theme: "light",
            interactive: true,
            dimensions: { width: 800, height: 600 },
            singlePageMode: false,
          }),
        );
        return;
      }
      response.end(`<script type="module">
        import { relaySockets } from "/relay.js";
        const frame = document.createElement("iframe");
        frame.sandbox = "allow-scripts";
        frame.width = 800;
        frame.height = 600;
        window.stop = relaySockets(() => frame.contentWindow, location.origin.replace("http", "ws") + "/cast");
        frame.src = "/view" + location.search;
        document.body.append(frame);
      </script>`);
    });
    sockets = new WebSocketServer({ server });
    sockets.on("connection", (socket, request) => {
      opened.push(request.url!);
      const query = new URL(request.url!, url).searchParams;
      if (query.get("tabInfo")) {
        const tabs = [{ id: "one", url: "https://example.com/", title: "Example", favicon: null }];
        socket.send(JSON.stringify({ type: "tabList", tabs, firstTabId: "one" }));
        return;
      }
      socket.on("message", (data) => received.push(JSON.parse(data.toString())));
      socket.send(frame);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await browser?.close();
    sockets?.close();
    server?.close();
  });

  const openView = async (query: string) => {
    const page = await browser.newPage();
    await page.goto(`${url}/${query}`);
    const frame = await page.waitForFrame((candidate) => candidate.url().includes("/view"));
    return { page, frame };
  };

  it("shows the browser, passes input on, and closes with the page", async () => {
    const { page, frame } = await openView("?socketRelay=true");
    await frame.waitForFunction(
      () => {
        const canvas = document.querySelector("canvas");
        if (!canvas?.width) return false;
        const [red, green] = canvas.getContext("2d")!.getImageData(5, 5, 1, 1).data;
        return red! > 150 && green! < 80;
      },
      { timeout: 10_000 },
    );
    expect(await frame.$eval("#connection-status", (status) => status.className)).toContain(
      "online",
    );
    expect(opened).toEqual(["/cast?tabInfo=true", "/cast?pageId=one&format=binary"]);

    await page.mouse.click(300, 300);
    await expect.poll(() => received.map(({ type }) => type)).toContain("mouseEvent");

    await page.evaluate(() => (window as any).stop());
    await expect.poll(() => sockets.clients.size).toBe(0);
    await page.close();
  });

  it("closes the sockets of a page that was reloaded", async () => {
    const { page, frame } = await openView("?socketRelay=true");
    await expect.poll(() => sockets.clients.size).toBe(2);
    const before = [...sockets.clients];
    await frame.evaluate(() => location.reload());
    await expect
      .poll(() => before.every(({ readyState }) => readyState === WebSocket.CLOSED))
      .toBe(true);
    await expect.poll(() => sockets.clients.size).toBe(2);
    await page.close();
  });

  it("can't connect by itself, so the relay is what makes it work", async () => {
    const { page, frame } = await openView("");
    await frame.waitForSelector("#connection-status.offline", { timeout: 10_000 });
    await page.close();
  });
});
