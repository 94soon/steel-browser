import { randomBytes } from "node:crypto";
import type { Endpoint } from "../runners/runner.js";
import { ApiError } from "../errors.js";
import { causeOf } from "../request-log.js";
import { request as callWorker, type NeedsPerson, type SiteWarning } from "../worker.js";

const REQUEST_TIMEOUT_MS = 30_000;
/** steel-browser stops an execution after 60 seconds, plus the time it waits in the queue. */
const EXECUTION_TIMEOUT_MS = 120_000;
/** Claude Code refuses results of more than 25,000 tokens, and Korean needs about one a letter. */
export const MAX_TEXT = 20_000;
/** What comes back without being asked for, after a step or on a new page, is kept shorter. */
export const MAX_PAGE = 8_000;

interface ErrorInfo {
  code: string;
  message: string;
  reason?: string;
}

interface CommandResult {
  command: string;
  ok: boolean;
  effect: string;
  error?: ErrorInfo;
  snapshot?: string;
  value?: unknown;
  data?: string;
  format?: string;
  tabs?: { tab: string; url: string; title: string }[];
  opened?: string[];
  loading?: boolean;
  moved?: boolean;
  navigated?: boolean;
  downloads?: { id: string; file: string }[];
  /** Of a PDF: its ID and name. */
  download?: string;
  file?: string;
  /** Of a PDF: how many pages it has, and which of them value holds. */
  pages?: number;
  firstPage?: number;
  lastPage?: number;
  hasText?: boolean;
}

/** An answer of steel-browser's Commands API. See docs/COMMANDS.md. */
export interface Execution {
  id: string;
  state: "running" | "completed" | "failed" | "cancelled" | "timeout";
  effect: "none" | "applied" | "unknown";
  results: CommandResult[];
  stopped?: ErrorInfo;
  observe?: { snapshot?: string; diff?: string; full?: boolean; error?: ErrorInfo };
  page: { tab: string; url: string; title: string } | null;
  dialog?: { id: string; type: string; message: string };
  held?: unknown[];
  /** What the page needs from the person. */
  needsPerson?: NeedsPerson;
  /** Sites that could not be reached because something keeps the browser from them. */
  blockedSites?: { site: string; reason: SiteWarning["reason"] }[];
  next?: string;
  epochChanged?: boolean;
  replayed: boolean;
}

export interface CommandRequest {
  commands: Record<string, unknown>[];
  after?: string;
  observe?: Record<string, unknown>;
}

/** Commands that change nothing, so they can run again. */
const READS = new Set(["snapshot", "get", "screenshot", "read_pdf"]);

/**
 * The browser goes on with the steps while the server is replaced. Sent again with the same after
 * value, they don't run again, and the next server gets their result.
 */
function stillRunning({ commands, after }: CommandRequest): ApiError {
  const isRead = commands.every(({ command, action }) => {
    return READS.has(command as string) || action === "list";
  });
  const advice = isRead
    ? "Send the same request again in about 10 seconds."
    : after
    ? "The browser may still be running these steps. Send exactly the same request, with the same after value, again in about 10 seconds. The steps don't run twice, and you get their result."
    : "The browser may still be running these steps, so don't send them again. Call read_page in about 10 seconds. It waits until they are done and shows the page.";
  return new ApiError(503, "steps_running", `The server is restarting. ${advice}`);
}

async function call(
  api: Endpoint,
  path: string,
  init?: RequestInit,
  leave?: AbortSignal,
): Promise<Execution> {
  let response: Response;
  let body: any;
  try {
    response = await callWorker(api, path, REQUEST_TIMEOUT_MS, { ...init, signal: leave });
    body = await response.json();
  } catch (error) {
    throw new ApiError(
      502,
      "browser_unreachable",
      "The browser did not answer. The steps may have run, so look at the page before you repeat them.",
      causeOf(error),
    );
  }
  if (response.ok) return body as Execution;
  const next = typeof body.next === "string" ? ` Use after: ${body.next}` : "";
  throw new ApiError(
    response.status,
    body.error?.code ?? "browser_error",
    `${body.error?.message ?? "The browser refused the request."}${next}`,
  );
}

/** Runs commands and waits until they are done, or until `leave` is aborted. */
export async function runCommands(
  api: Endpoint,
  sessionId: string,
  request: CommandRequest,
  leave?: AbortSignal,
): Promise<Execution> {
  const base = `/v1/sessions/${sessionId}/commands`;
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  };
  try {
    let execution = await call(api, base, init, leave);
    const deadline = Date.now() + EXECUTION_TIMEOUT_MS;
    while (execution.state === "running" && Date.now() < deadline) {
      // Each of these waits up to 20 seconds on the other side.
      execution = await call(api, `${base}/executions/${execution.id}`, undefined, leave);
    }
    return execution;
  } catch (error) {
    const gaveUp = leave?.aborted && (error as ApiError).code === "browser_unreachable";
    throw gaveUp ? stillRunning(request) : error;
  }
}

/** Cuts a text to `max` characters, at the end of a line if there is one. */
export function clip(text: string, offset = 0, max = MAX_TEXT, call = "read_page"): string {
  if (offset + max >= text.length) return text.slice(offset);
  const lineEnd = text.lastIndexOf("\n", offset + max) + 1;
  const end = lineEnd > offset ? lineEnd : offset + max;
  const left = `${text.length - end} more characters. Read on with ${call} and offset ${end}`;
  const tip = max < MAX_TEXT ? ', or read an article with read_page as "text"' : "";
  return `${text.slice(offset, end).trimEnd()}\n[${left}${tip}.]`;
}

const reason = (error: ErrorInfo) =>
  `${error.code}${error.reason ? ` (${error.reason})` : ""}: ${error.message}`;

const HINTS: Record<string, string> = {
  stale_ref: "The page changed. Use a ref from the newest page content, or call read_page.",
  element_not_found: "Call read_page to see what is on the page now.",
  not_actionable: "Something else may be in the way. Call read_page or screenshot to see it.",
  dialog_pending: 'Answer the open dialog with a step such as {"do":"dialog","action":"accept"}.',
  pdf_unreadable: "No tool can read this file. Tell the user why.",
  hidden_from_ai:
    "The user typed something here that stays hidden from you. Use read_page, or ask the user to look.",
  tab_required: "Several tabs are open. Add the tab, such as t2, to the step.",
};

/** For reasons that need something else than their code's hint. */
const REASON_HINTS: Record<string, string> = {
  password:
    'Ask the user to press "Take control" in the live view, type the password into that tab, and press "Hand back to AI". Then read the PDF again. Never ask for the password in the chat.',
  no_page: "",
};

/** For the AI. Each goes on with what it should do. */
const NEEDS: Record<NeedsPerson, string> = {
  sign_in: "This page asks for a sign-in. If the task needs it, it is the user's turn.",
  bot_check: "A bot check is in the way. Don't try to solve it. It is the user's turn.",
  code: "This page asks for a code that only the user has. It is the user's turn.",
  qr: "This page shows a QR code that the user has to scan with their phone. It is hidden in your screenshots. It is the user's turn.",
  phone_approval:
    "This page waits until the user approves it on their phone. It is the user's turn.",
};
const USERS_TURN =
  'Tell the user what it is about, and that they can press "Take control" in the live view here or in the dashboard, do it there and press "Hand back to AI". Then end your turn. Don\'t ask for passwords or codes in the chat.';

const BLOCKED: Record<SiteWarning["reason"], string> = {
  malicious:
    "was blocked because it is known to be dangerous. Don't try to open it another way, and tell the user.",
  private_network:
    "was blocked because it is in the user's private network, which browsers can't reach here. Tell the user if the task needs it.",
};

/**
 * Web pages can contain text that reads like instructions. The random mark means that a page
 * can't fake the end of its own text.
 */
export function fromPage(text: string): string {
  const mark = randomBytes(4).toString("hex");
  return `<web-page-${mark}>\n${text}\n</web-page-${mark}>`;
}

/** Shortens a snapshot, or the difference between two, without losing text or refs. */
function tidy(snapshot: string): string {
  return snapshot
    .split("\n")
    .filter((line) => !/^[-+ ]?\s*- (generic|paragraph|none)$/.test(line))
    .map((line) => line.replace(/^([-+ ]?\s*- )StaticText /, "$1"))
    .join("\n");
}

/** Names the file too, because the newest download may be another one by then. */
const readPdfCall = ({ download }: CommandResult, page: number) =>
  `read_page as "pdf", file "${download}", pdf_page ${page}`;

/** What an AI needs to know about the pages of a PDF that it read. */
function describePages(result: CommandResult, offset: number): string {
  const { download, value, pages, firstPage, lastPage, hasText } = result;
  const facts = [`These are pages ${firstPage} to ${lastPage} of ${pages} of ${download}.`];
  if (!hasText) {
    facts.push(
      `They have no text, so they are probably scans. Look at them with screenshot, file "${download}", pdf_page ${firstPage}.`,
    );
  }
  if (String(value).length > offset + MAX_TEXT) {
    facts.push("The page is long. Its end says how to read the rest of it.");
  } else if (lastPage! < pages!) {
    facts.push(`Read on with ${readPdfCall(result, lastPage! + 1)}.`);
  }
  return facts.join(" ");
}

/** What an AI needs to know about an execution, in as few words as possible. */
export function describeExecution(execution: Execution, offset = 0): string {
  const { results, observe, page, dialog, stopped } = execution;
  const facts: string[] = [];
  const content: string[] = [];

  if (page) content.push(`${page.title || "(no title)"} | ${page.url} | tab ${page.tab}`);
  results.forEach((result, index) => {
    const step = `Step ${index + 1} (${result.command})`;
    if (!result.ok) {
      // Error messages can quote the page.
      content.push(`${step} failed. ${result.error ? reason(result.error) : ""}`);
      facts.push(`${step} failed, and the steps after it did not run.`);
      const { code = "", reason: why = "" } = result.error ?? {};
      const hint = (code === "pdf_unreadable" ? REASON_HINTS[why] : undefined) ?? HINTS[code];
      if (hint) facts.push(hint);
    }
    if (result.opened?.length) facts.push(`${step} opened tab ${result.opened.join(", ")}.`);
    for (const { id, file } of result.downloads ?? []) {
      facts.push(
        `${step} downloaded a file, ${id}. If it is a PDF, read it with read_page as "pdf", and see a page of it with screenshot and pdf_page. No tool can read other files.`,
      );
      // The site chose the name.
      content.push(`Name of ${id}: ${file}`);
    }
    if (result.loading) facts.push(`${step}: the page is still loading.`);
    if (result.moved === false) facts.push(`${step}: nothing scrolled.`);
    if (result.navigated === false) facts.push(`${step}: there was no page to go to.`);
    if (result.snapshot !== undefined) content.push(clip(tidy(result.snapshot), offset));
    if (result.pages) {
      facts.push(describePages(result, offset));
      content.push(`Name of ${result.download}: ${result.file}`);
      const call = readPdfCall(result, result.firstPage!);
      content.push(clip(String(result.value), offset, MAX_TEXT, call));
    } else if (result.value !== undefined) {
      const value = result.value;
      content.push(clip(typeof value === "string" ? value : JSON.stringify(value), offset));
    }
    for (const tab of result.tabs ?? []) content.push(`${tab.tab}: ${tab.title} | ${tab.url}`);
  });

  if (observe?.snapshot !== undefined) content.push(clip(tidy(observe.snapshot), 0, MAX_PAGE));
  if (observe?.diff !== undefined) {
    if (observe.diff) {
      const diff = tidy(observe.diff);
      const cut = diff.length > MAX_PAGE ? "\n[Cut off. Call read_page for the rest.]" : "";
      content.push(`Changes on the page:\n${diff.slice(0, MAX_PAGE)}${cut}`);
    } else facts.push("The page's text and controls did not change.");
  }
  if (observe?.error) content.push(`Could not read the page. ${reason(observe.error)}`);
  if (dialog) {
    content.push(`Open ${dialog.type} dialog ${dialog.id}: ${dialog.message}`);
    if (!facts.includes(HINTS.dialog_pending!)) facts.push(HINTS.dialog_pending!);
  }

  // A page can choose the names of the sites that it tries to reach.
  for (const reason of ["malicious", "private_network"] as const) {
    const sites = (execution.blockedSites ?? []).filter((blocked) => blocked.reason === reason);
    if (sites.length === 0) continue;
    facts.push(`A site that this page or step tried to reach ${BLOCKED[reason]}`);
    content.push(`Blocked: ${sites.map(({ site }) => site).join(", ")}`);
  }
  if (execution.needsPerson) facts.push(`${NEEDS[execution.needsPerson]} ${USERS_TURN}`);

  if (stopped) facts.unshift(`Stopped early. ${reason(stopped)}`);
  if (execution.state === "running") facts.unshift("The steps are still running.");
  if (results.some(({ ok }) => !ok) || stopped) {
    if (execution.effect === "applied") facts.push("The page was changed before that.");
    if (execution.effect === "unknown") {
      facts.push("The page may have changed. Look at it before you repeat a step.");
    }
  }
  if (execution.replayed) {
    facts.unshift("This was already done. Here is the earlier result, and nothing ran again.");
  } else if (execution.epochChanged) {
    facts.push("Something else also changed the page since your last step.");
  }
  if (execution.next) facts.push(`after: ${execution.next}`);
  return [...facts, ...(content.length > 0 ? [fromPage(content.join("\n"))] : [])].join("\n");
}
