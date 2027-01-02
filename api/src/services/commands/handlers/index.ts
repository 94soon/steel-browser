import type { Command } from "../commands.js";
import { describeDownloads } from "../downloads.js";
import { CommandError } from "../errors.js";
import type { CommandResult } from "../records.js";
import { failed } from "../results.js";
import { STEP_MS } from "../session.js";
import { ending, pdfsShown, sleep, type Context } from "./context.js";
import {
  check,
  dialog,
  drag,
  focus,
  pointer,
  press,
  scroll,
  select,
  upload,
  write,
} from "./elements.js";
import { get, is, pdf, screenshot, wait } from "./inspect.js";
import { history, navigate, reload, settle } from "./navigation.js";
import { find, snapshot, tab } from "./pages.js";
import { readPdf } from "./pdf.js";
import { key, mouse, release as releaseInput } from "./raw.js";
import { evaluate } from "./script.js";

export {
  crashedTab,
  dialogNote,
  heldNote,
  openDialogOn,
  pageInfo,
  watchBlocking,
  type Context,
} from "./context.js";
export { observe } from "./pages.js";

const DOWNLOAD_START_MS = 500;

const SETTLES = new Set([
  "click",
  "type",
  "fill",
  "press",
  "select",
  "check",
  "uncheck",
  "upload",
  "drag",
  "keyboard",
  "keydown",
  "keyup",
  "mouse",
  "release",
  "eval",
  "dialog",
]);

export async function execute(ctx: Context, command: Command): Promise<CommandResult> {
  const before = SETTLES.has(command.command) ? ctx.active.tabs.ids() : undefined;
  const since = Date.now();
  const mark = ctx.active.downloads.mark();
  const vanished = ctx.active.tabs.countVanished();
  try {
    const result = await dispatch(ctx, command);
    return result.ok && before
      ? await arrivals(ctx, before, { mark, vanished, since }, await settle(ctx, result, since))
      : result;
  } catch (error) {
    return failed(error, ctx.job.touched ? "unknown" : "none");
  } finally {
    release(ctx);
  }
}

async function arrivals(
  ctx: Context,
  before: ReadonlySet<string>,
  { mark, vanished, since }: { mark: number; vanished: number; since: number },
  result: CommandResult,
): Promise<CommandResult> {
  if (!result.ok) {
    return result;
  }
  const { downloads, tabs } = ctx.active;
  const arrived = () => tabs.openedSince(before, STEP_MS, () => ending(ctx));
  let opened = await arrived();
  const tab = ctx.job.tab ? tabs.get(ctx.job.tab) : undefined;
  // Chrome may report a download only after the page load that it ended.
  if (tabs.countVanished() > vanished || tab?.answeredWithFile(since)) {
    await sleep(ctx, DOWNLOAD_START_MS, () => downloads.since(mark).length > 0, 10);
  }
  if (downloads.since(mark).length > 0) {
    // A PDF gets a new tab when Chrome closed the one that its link opened.
    await pdfsShown(ctx, downloads.since(mark));
    opened = await arrived();
  }
  return {
    ...result,
    ...(opened.length > 0 ? { opened } : {}),
    ...describeDownloads(downloads.since(mark)),
  };
}

function release(ctx: Context) {
  const tab = ctx.job.tab ? ctx.active.tabs.get(ctx.job.tab) : undefined;
  for (const session of tab?.sessions() ?? []) {
    void session
      .send("Runtime.releaseObjectGroup", { objectGroup: ctx.group })
      .catch(() => undefined);
  }
}

async function dispatch(ctx: Context, command: Command): Promise<CommandResult> {
  switch (command.command) {
    case "navigate":
      return await navigate(ctx, command);
    case "back":
      return await history(ctx, command.tab, -1);
    case "forward":
      return await history(ctx, command.tab, 1);
    case "reload":
      return await reload(ctx, command.tab);
    case "snapshot":
      return await snapshot(ctx, command);
    case "click":
    case "hover":
      return await pointer(ctx, command);
    case "focus":
      return await focus(ctx, command);
    case "type":
    case "fill":
      return await write(ctx, command);
    case "press":
      return await press(ctx, command);
    case "keyboard":
    case "keydown":
    case "keyup":
      return await key(ctx, command);
    case "mouse":
      return await mouse(ctx, command);
    case "release":
      return await releaseInput(ctx, command);
    case "eval":
      return await evaluate(ctx, command);
    case "select":
      return await select(ctx, command);
    case "check":
    case "uncheck":
      return await check(ctx, command);
    case "scroll":
      return await scroll(ctx, command);
    case "upload":
      return await upload(ctx, command);
    case "drag":
      return await drag(ctx, command);
    case "get":
      return await get(ctx, command);
    case "is":
      return await is(ctx, command);
    case "wait":
      return await wait(ctx, command);
    case "screenshot":
      return await screenshot(ctx, command);
    case "pdf":
      return await pdf(ctx, command);
    case "read_pdf":
      return await readPdf(ctx, command);
    case "find":
      return await find(ctx, command);
    case "tab":
      return await tab(ctx, command);
    case "dialog":
      return await dialog(ctx, command);
    default:
      throw new CommandError(
        "unknown_command",
        `${(command as { command: string }).command} cannot run here.`,
      );
  }
}
