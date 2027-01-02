import type { Protocol } from "puppeteer-core";
import { PdfError, readPdf as readText } from "../../pdf/read-pdf.js";
import type { Command } from "../commands.js";
import type { Download } from "../downloads.js";
import { CommandError } from "../errors.js";
import { checkUrl } from "../policy.js";
import type { CommandResult } from "../records.js";
import { withoutFragment, type Tab } from "../tabs.js";
import {
  activate,
  ending,
  goto,
  sleep,
  stopped,
  tabFor,
  waitWithin,
  type Context,
} from "./context.js";

const DOWNLOAD_WAIT_MS = 30_000;

const DOWNLOAD_POLL_MS = 50;

const DOWNLOAD_START_MS = 3_000;

const READ_MS = 20_000;

const MAX_CHARS = 20_000;

/** In base64. Claude takes pictures of tools up to about this size. */
const MAX_PICTURE = 125_000;

/** The addresses of what the page embeds, and the type that it gives them. */
const EMBEDDED = `[...document.querySelectorAll("iframe, frame, embed, object")]
  .map((element) => ({ url: element.src || element.data || "", type: element.type || "" }))`;

const SAVE = `function (url) {
  const link = document.createElement("a");
  link.href = url;
  link.download = "document.pdf";
  link.click();
}`;

type ReadPdf = Extract<Command, { command: "read_pdf" }>;

/** Chrome downloads PDFs instead of showing them, so this reads the file Chrome saved. */
export async function readPdf(ctx: Context, command: ReadPdf): Promise<CommandResult> {
  const download = command.file ? find(ctx, command.file) : await current(ctx, command.tab);
  const path = await saved(ctx, download);
  const page = command.page ?? 1;
  const read = command.picture
    ? await picture(ctx, download, page)
    : await text(ctx, download, { path, page, maxChars: command.maxChars ?? MAX_CHARS });
  return { ok: true, effect: "none", download: download.id, file: download.file, ...read };
}

async function text(
  ctx: Context,
  download: Download,
  request: { path: string; page: number; maxChars: number },
) {
  const abort = new AbortController();
  try {
    const reading = readText({ ...request, password: download.password }, abort.signal);
    const { text: value, ...pages } = await inTime(ctx, download, reading);
    return { value, ...pages };
  } catch (error) {
    if (!(error instanceof PdfError)) {
      throw error;
    }
    throw error.problem === "password"
      ? await locked(ctx, download)
      : new CommandError("pdf_unreadable", error.message, error.problem);
  } finally {
    abort.abort();
  }
}

async function picture(ctx: Context, download: Download, page: number) {
  const shown = ctx.active.pdfs.find(download);
  const view = shown ?? (await ctx.active.pdfs.open(download));
  let keep = shown !== undefined;
  try {
    // Chrome draws nothing in a tab that is behind another one.
    await activate(ctx, view.tab);
    if (await inTime(ctx, download, view.viewer.locked())) {
      keep = true;
      throw await locked(ctx, download);
    }
    const drawn = view.viewer.picture(page, MAX_PICTURE).catch(() => {
      throw new CommandError("pdf_unreadable", `Page ${page} can't be drawn.`, "invalid");
    });
    const { pages, data } = await inTime(ctx, download, drawn);
    if (!data) {
      const message = `The PDF has ${pages} pages, so there is no page ${page}.`;
      throw new CommandError("pdf_unreadable", message, "no_page");
    }
    return { format: "webp", data, pages, firstPage: page, lastPage: page };
  } finally {
    if (!keep) {
      await ctx.active.tabs.close(view.tab).catch(() => undefined);
    }
  }
}

/** Only the user types the password, into the viewer. */
async function locked(ctx: Context, download: Download): Promise<CommandError> {
  const { tab } = ctx.active.pdfs.find(download) ?? (await ctx.active.pdfs.open(download));
  return new CommandError(
    "pdf_unreadable",
    `The PDF is locked. Tab ${tab.id} asks for its password.`,
    "password",
  );
}

async function inTime<T>(ctx: Context, download: Download, reading: Promise<T>): Promise<T> {
  const read = await waitWithin(ctx, reading, READ_MS);
  if (read !== undefined) {
    return read;
  }
  throw ending(ctx)
    ? stopped(ctx)
    : new CommandError(
        "timeout",
        `${download.id} could not be read within ${READ_MS / 1000} seconds.`,
        "pdf",
      );
}

function find(ctx: Context, id: string): Download {
  const download = ctx.active.downloads.get(id);
  if (!download) {
    throw new CommandError("invalid_argument", `There is no download ${id}.`, "no_download");
  }
  return download;
}

/** The PDF that the tab shows or embeds, unless a later one was downloaded. */
async function current(ctx: Context, tabId?: string): Promise<Download> {
  const { downloads, pdfs, tabs } = ctx.active;
  // A link that opens a new tab turns into a download only when the site answers.
  const opening = () => tabs.opening(ctx.limits.navigationTimeoutMs);
  await sleep(ctx, ctx.limits.navigationTimeoutMs, () => !opening(), DOWNLOAD_POLL_MS);
  const open = tabs.list().filter((tab) => !tab.crashed && !tab.blocking);
  const tab = tabId ? tabFor(ctx, tabId) : open.length === 1 ? open[0] : undefined;
  const latest = downloads.latest();
  // What another tab downloaded says nothing about a tab that was asked for by name.
  const later = tabId ? downloads.latest(tab!.targetId) : latest;
  if (later && tab && later.startedAt > tab.committedAt) {
    return later;
  }
  if (tab) {
    const found = pdfs.of(tab) ?? (await embedded(ctx, tab));
    if (found) {
      return found;
    }
  }
  if (!latest) {
    throw new CommandError(
      "invalid_argument",
      "No PDF was opened yet. Navigate to one or click it.",
      "no_download",
    );
  }
  return latest;
}

/** Chrome leaves a PDF inside a page alone, so this saves the first one. */
async function embedded(ctx: Context, tab: Tab): Promise<Download | undefined> {
  const session = await tab.session();
  const { frameTree } = await session.send("Page.getFrameTree");
  const contextId = await tab.world(session, frameTree.frame.id, frameTree.frame.loaderId);
  const { result } = await session.send("Runtime.evaluate", {
    expression: EMBEDDED,
    contextId,
    returnByValue: true,
  });
  const elements: { url: string; type: string }[] = result.value ?? [];
  const url = elements.find(
    (element) =>
      element.url &&
      (element.type === "application/pdf" ||
        tab.framedPdfs.has(withoutFragment(element.url)) ||
        /^data:application\/pdf|^https?:[^?#]*\.pdf([?#]|$)/i.test(element.url)),
  )?.url;
  if (!url) {
    return undefined;
  }
  const earlier = tab.savedPdfs.get(url);
  if (earlier && !earlier.replaced && earlier.state !== "canceled") {
    return earlier;
  }
  const mark = ctx.active.downloads.mark();
  const started = () => ctx.active.downloads.since(mark)[0];
  if (/^https?:/.test(url)) {
    const opened = await ctx.active.tabs.create();
    try {
      await goto(ctx, opened, checkUrl(url));
    } finally {
      await ctx.active.tabs.close(opened).catch(() => undefined);
    }
  } else {
    const args: Protocol.Runtime.CallArgument[] = [{ value: url }];
    await session.send("Runtime.callFunctionOn", {
      functionDeclaration: SAVE,
      executionContextId: contextId,
      arguments: args,
      userGesture: true,
    });
  }
  await sleep(ctx, DOWNLOAD_START_MS, () => started() !== undefined, DOWNLOAD_POLL_MS);
  const download = started();
  if (!download) {
    throw new CommandError("download_failed", "The PDF inside the page could not be saved.");
  }
  tab.savedPdfs.set(url, download);
  return download;
}

async function saved(ctx: Context, download: Download): Promise<string> {
  await sleep(ctx, DOWNLOAD_WAIT_MS, () => download.state !== undefined, DOWNLOAD_POLL_MS);
  if (ending(ctx)) {
    throw stopped(ctx);
  }
  if (!download.state) {
    throw new CommandError("timeout", `${download.id} is still downloading. Try again.`, "pdf");
  }
  if (download.replaced) {
    throw new CommandError(
      "download_failed",
      `A later download with the same name replaced ${download.id}. Open it again.`,
      "replaced",
    );
  }
  if (!download.path) {
    throw new CommandError("download_failed", `The download ${download.id} did not finish.`);
  }
  return download.path;
}
