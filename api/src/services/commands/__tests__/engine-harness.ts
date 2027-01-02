import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type CDPSession, type Page } from "puppeteer-core";
import { CdpCDPSession } from "puppeteer-core/internal/cdp/CDPSession.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
  CommandEngine,
  type EngineHost,
  type EngineOptions,
  type EngineResponse,
} from "../engine.js";
import { CommandResult } from "../../../modules/commands/commands.schema.js";
import { fixtures } from "./engine-site.js";

export const chrome = process.env.CHROME_EXECUTABLE_PATH;
export const describeWithChrome: ReturnType<typeof describe.skipIf> = describe.skipIf(!chrome);

export const SESSION = "s1";

export interface Result {
  ok: boolean;
  effect: string;
  error?: { code: string; message: string; reason?: string };
  [field: string]: unknown;
}

export interface Envelope {
  id: string;
  state: string;
  effect: string;
  ran: number;
  stopped?: { code: string; message: string };
  replayed: boolean;
  next?: string;
  epochChanged?: boolean;
  page: { tab: string; url: string; title: string } | null;
  execution: {
    id: string;
    state: string;
    effect: string;
    replayed: boolean;
    ran: number;
    error?: { code: string };
  };
  results: Result[];
  observe?: {
    snapshotId?: string;
    snapshot?: string;
    diff?: string;
    base?: string;
    full?: boolean;
    error?: { code: string };
  };
  dialog?: { id: string; tab: string; type: string; message: string };
  dialogs?: Array<{ id: string; type: string; accepted: boolean; by: string }>;
  answered?: { id: string; accepted: boolean; by: string };
  held?: Array<{ tab: string; keys: string[]; button?: string }>;
  bodyExpired?: boolean;
  error?: { code: string; message: string };
}

export function refOf(snapshot: string, fragment: string): string {
  const line = snapshot.split("\n").find((candidate) => candidate.includes(fragment));
  const match = line?.match(/ref=(e\d+)/);
  if (!match) {
    throw new Error(`No ref for ${fragment} in:\n${snapshot}`);
  }
  return match[1];
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let server: Server;
export let port: number;
export let base: string;
export let other: string;
export let browser: Browser;
export let page: Page;
export let engine: CommandEngine;
export let host: EngineHost;
export let files: string;
export let outside: string;

/** What the rest of steel-browser would tell the engine. Every test starts with these values. */
export const fake = {
  current: undefined as unknown as Browser,
  releasing: false,
  quickActions: Promise.resolve() as Promise<void>,
  endedByEngine: 0,
};

/** Starts a Chrome and a site for the tests of one file, and a new engine for each test. */
export function useEngine() {
  beforeAll(async () => {
    const seen = new Map<string, number>();
    server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://fixture");
      if (url.pathname === "/stream") {
        response.writeHead(200, { "content-type": "text/html" });
        response.write(`<!doctype html><title>Stream</title><p>start</p>${" ".repeat(4096)}`);
        setTimeout(() => response.end("<p>end</p>"), 2500);
        return;
      }
      const fixture = fixtures[url.pathname];
      if (!fixture) {
        response.writeHead(404).end();
        return;
      }
      const visits = (seen.get(request.url ?? "") ?? 0) + 1;
      seen.set(request.url ?? "", visits);
      const again = url.searchParams.get("again");
      setTimeout(
        () =>
          response
            .writeHead(200, {
              "content-type": "text/html",
              ...(again ? { "cache-control": "no-store" } : {}),
            })
            .end(fixture(other)),
        Number((visits > 1 && again) || url.searchParams.get("ms") || 0),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    base = `http://main.test:${port}`;
    other = `http://frame.test:${port}`;
    browser = await puppeteer.launch({
      executablePath: chrome,
      headless: true,
      args: ["--no-sandbox", "--site-per-process", "--host-resolver-rules=MAP *.test 127.0.0.1"],
    });
    files = await mkdtemp(join(tmpdir(), "steel-files-"));
    outside = await mkdtemp(join(tmpdir(), "steel-outside-"));
    await writeFile(join(files, "report.txt"), "hello");
    await writeFile(join(files, "data.csv"), "a,b\n");
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(join(outside, "secret.txt"), join(files, "link.txt"));
    fake.current = browser;
    host = {
      browser: () => fake.current,
      waitForPageSetup: async () => undefined,
      endSession: async () => {
        fake.endedByEngine++;
      },
      filesRoot: () => files,
      downloadEvents: () => null,
      released: () => fake.releasing,
      quickActionsDone: () => fake.quickActions,
    };
  });

  afterAll(async () => {
    await browser?.close();
    server?.close();
    await Promise.all(
      [files, outside].filter(Boolean).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  beforeEach(async () => {
    const previous = await browser.pages();
    page = await browser.newPage();
    await Promise.all(previous.map((candidate) => candidate.close()));
    engine = create();
  });

  afterEach(() => {
    engine.sessionEnded();
    fake.endedByEngine = 0;
    fake.releasing = false;
    fake.quickActions = Promise.resolve();
    fake.current = browser;
  });
}

export function create(options: EngineOptions = {}): CommandEngine {
  engine?.sessionEnded();
  engine = new CommandEngine(host, options);
  engine.prepare(SESSION);
  engine.browserReady();
  return engine;
}

export async function send(body: unknown, key?: string, target = engine): Promise<EngineResponse> {
  return target.handle({ sessionId: SESSION, idempotencyKey: key, body });
}

export function described(body: Envelope): Envelope {
  expect(body).toMatchObject({
    id: body.execution.id,
    state: body.execution.state,
    effect: body.execution.effect,
    ran: body.execution.ran,
    replayed: body.execution.replayed,
  });
  expect(body.stopped).toEqual(body.execution.error);
  for (const result of body.results ?? []) {
    const parsed = CommandResult.safeParse(result);
    expect(parsed.success, `${JSON.stringify(result)} ${parsed.error?.message ?? ""}`).toBe(true);
  }
  return body;
}

export async function run(commands: unknown, extra: Record<string, unknown> = {}, target = engine) {
  const response = await send({ commands, ...extra }, undefined, target);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return described(response.body as unknown as Envelope);
}

export async function refused(commands: unknown, message?: string) {
  const response = await send({ commands });
  expect(response.status, JSON.stringify(commands)).toBe(400);
  if (message) {
    expect((response.body as { error: { message: string } }).error.message).toContain(message);
  }
}

export async function okBody(pending: Promise<EngineResponse>): Promise<Envelope> {
  const response = await pending;
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return described(response.body as unknown as Envelope);
}

export async function changedSince(next: string | undefined, target = engine) {
  return (await run({ command: "tab", action: "list" }, { after: next }, target)).epochChanged;
}

export function waitFor(id: string, target = engine): Promise<Envelope> {
  return okBody(target.executionStatus(SESSION, id));
}

export function halt(id: string, target = engine): Promise<Envelope> {
  return okBody(target.cancelExecution(SESSION, id));
}

export function engineDialogs(target = engine) {
  return (
    target as unknown as {
      active: {
        tabs: {
          get(
            id: string,
          ):
            | { client: { send(method: string, params: object): Promise<unknown> } | null }
            | undefined;
        };
        dialogs: Map<string, { open: boolean }>;
      };
    }
  ).active;
}

export async function closeDialog(
  dialog: { id: string; tab: string },
  accept = true,
  target = engine,
) {
  const active = engineDialogs(target);
  await active.tabs.get(dialog.tab)!.client!.send("Page.handleJavaScriptDialog", { accept });
  for (let attempt = 0; attempt < 40 && active.dialogs.get(dialog.id)?.open; attempt++) {
    await sleep(50);
  }
  expect(active.dialogs.get(dialog.id)?.open).toBe(false);
}

export async function open(path: string, target = engine) {
  const first = await run({ command: "navigate", url: base + path }, {}, target);
  // A target with a short deadline answers before a slow machine has opened the page.
  const body =
    first.execution.state === "running" ? await finished(first.execution.id, target) : first;
  expect(body.results[0].ok, JSON.stringify(body)).toBe(true);
  return body;
}

export async function snapshot(options: { interactive?: boolean } = {}): Promise<string> {
  const body = await run({ command: "snapshot", ...options });
  expect(body.results[0].ok, JSON.stringify(body)).toBe(true);
  return body.results[0].snapshot as string;
}

export async function click(target: string): Promise<Result> {
  return (await run({ command: "click", target })).results[0];
}

export async function finished(id: string, target = engine): Promise<Envelope> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const body = await waitFor(id, target);
    if (body.execution.state !== "running") {
      return body;
    }
  }
  throw new Error(`Execution ${id} did not finish`);
}

export async function press(label: string, extra: Record<string, unknown> = {}, target = engine) {
  const text = (await run({ command: "snapshot" }, {}, target)).results[0].snapshot as string;
  return run({ command: "click", target: refOf(text, `button "${label}"`) }, extra, target);
}

/** Crashes what the client shows, and waits until Chrome has told everyone, the engine too. */
export async function crash(client: Pick<CDPSession, "send" | "once">): Promise<void> {
  const crashed = new Promise((resolve) => client.once("Inspector.targetCrashed", resolve));
  void client.send("Page.crash").catch(() => undefined);
  await crashed;
  // The engine has its own connection to the page. Its news comes before this answer.
  await browser.version();
}

export async function tabWith(fragment: string, target = engine): Promise<string> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const listed = await run({ command: "tab", action: "list" }, {}, target);
    const tabs = listed.results[0].tabs as Array<{ tab: string; url: string }>;
    const found = tabs.find((tab) => tab.url.includes(fragment));
    if (found) {
      return found.tab;
    }
    await sleep(100);
  }
  throw new Error(`No tab shows ${fragment}`);
}

export async function held(): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const { count, doubled, dragged, released, keyUp } = window as unknown as Record<
      string,
      unknown
    >;
    return { count, doubled, dragged, released, keyUp };
  });
}

export function holdPress() {
  const original = CdpCDPSession.prototype.send;
  return vi.spyOn(CdpCDPSession.prototype, "send").mockImplementation(function (
    this: CdpCDPSession,
    method: string,
    params?: unknown,
    options?: unknown,
  ) {
    if (
      method === "Input.dispatchMouseEvent" &&
      (params as { type?: string } | undefined)?.type === "mousePressed"
    ) {
      return new Promise(() => {});
    }
    return (original as (...args: unknown[]) => Promise<unknown>).call(
      this,
      method,
      params,
      options,
    );
  } as never);
}

export async function count(): Promise<number | undefined> {
  return page.evaluate(() => (window as unknown as { count?: number }).count);
}
