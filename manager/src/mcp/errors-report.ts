import type { BrowserEndpoints } from "../runners/runner.js";
import { recentErrors, type PageError } from "../worker.js";
import { fromPage, MAX_TEXT } from "./commands.js";

export const MAX_ERRORS = 100;

/** One error on one line, and its stack, if any, below. */
function describe({ timestamp, count, kind, message, method, url, page }: PageError): string {
  const times = count > 1 ? ` x${count}` : "";
  const at = url && (kind === "request" ? ` | ${method ?? "GET"} ${url}` : ` | at ${url}`);
  const on = page && page !== url ? ` | page ${page}` : "";
  return `${timestamp} ${kind}${times}: ${message}${at ?? ""}${on}`;
}

/** The newest errors of a browser, as text for an AI. */
export async function reportErrors(endpoints: BrowserEndpoints, limit: number): Promise<string> {
  const { errors, total } = await recentErrors(endpoints, limit);
  if (errors.length === 0) return "No console errors and no failed requests so far.";
  const lines: string[] = [];
  let length = 0;
  for (const line of errors.map(describe)) {
    length += line.length + 1;
    if (length > MAX_TEXT) break;
    lines.push(line);
  }
  const older = total - lines.length;
  return [
    `The newest ${lines.length} errors, newest first.${
      older > 0 ? ` ${older} older are left out.` : ""
    }`,
    "•••••••• stands for something that may be secret. Addresses are shown without their query.",
    fromPage(lines.join("\n")),
  ].join("\n");
}
