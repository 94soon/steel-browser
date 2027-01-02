import { PdfError, readPdf as readText } from "../../pdf/read-pdf.js";
import type { Command } from "../commands.js";
import type { Download } from "../downloads.js";
import { CommandError } from "../errors.js";
import type { CommandResult } from "../records.js";
import { ending, sleep, stopped, waitWithin, type Context } from "./context.js";

const DOWNLOAD_WAIT_MS = 30_000;

const DOWNLOAD_POLL_MS = 50;

const READ_MS = 20_000;

const MAX_CHARS = 20_000;

/** Chrome downloads PDFs instead of showing them, so this reads the file Chrome saved. */
export async function readPdf(
  ctx: Context,
  command: Extract<Command, { command: "read_pdf" }>,
): Promise<CommandResult> {
  const download = command.file ? find(ctx, command.file) : await newest(ctx);
  const path = await saved(ctx, download);
  const abort = new AbortController();
  try {
    const read = await waitWithin(
      ctx,
      readText(
        { path, page: command.page ?? 1, maxChars: command.maxChars ?? MAX_CHARS },
        abort.signal,
      ),
      READ_MS,
    );
    if (!read) {
      throw ending(ctx)
        ? stopped(ctx)
        : new CommandError(
            "timeout",
            `${download.id} could not be read within ${READ_MS / 1000} seconds.`,
            "pdf",
          );
    }
    const { text, ...pages } = read;
    return {
      ok: true,
      effect: "none",
      download: download.id,
      file: download.file,
      value: text,
      ...pages,
    };
  } catch (error) {
    throw error instanceof PdfError
      ? new CommandError("pdf_unreadable", error.message, error.problem)
      : error;
  } finally {
    abort.abort();
  }
}

function find(ctx: Context, id: string): Download {
  const download = ctx.active.downloads.get(id);
  if (!download) {
    throw new CommandError("invalid_argument", `There is no download ${id}.`, "no_download");
  }
  return download;
}

/** A link that opens a new tab turns into a download only when the site answers. */
async function newest(ctx: Context): Promise<Download> {
  const { downloads, tabs } = ctx.active;
  const opening = () => tabs.opening(ctx.limits.navigationTimeoutMs);
  await sleep(ctx, ctx.limits.navigationTimeoutMs, () => !opening(), DOWNLOAD_POLL_MS);
  const download = downloads.latest();
  if (!download) {
    throw new CommandError(
      "invalid_argument",
      "No PDF was opened yet. Navigate to one or click it.",
      "no_download",
    );
  }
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
