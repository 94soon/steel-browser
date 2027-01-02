import { BrowserEventType } from "../../../types/enums.js";
import { MAX_MESSAGE, maskValues, redactMessage, redactUrl } from "./redact.js";
import { TypedText } from "./typed-text.js";
import type { BrowserEventUnion } from "./types.js";

const MAX_ENTRIES = 200;
const MAX_PAGES = 100;
const SHOWN_MESSAGE = 1000;
/** More than is shown, because hiding something later makes a message shorter. */
const KEPT_MESSAGE = 4000;
/** Short cookie values, such as "dark", are ordinary words. */
const MIN_COOKIE_LENGTH = 8;

export interface ErrorEntry {
  kind: "console" | "exception" | "crash" | "request";
  /** When it happened last. */
  timestamp: string;
  /** How many times in a row. */
  count: number;
  message: string;
  /** The page it happened on. */
  page?: string;
  method?: string;
  url?: string;
  status?: number;
}

type Found = Omit<ErrorEntry, "timestamp" | "count">;

/**
 * The errors of the pages, in a form that an AI may read. Secrets are taken out when an error
 * arrives, so only what may be shown is kept.
 */
export class ErrorLog {
  private readonly typed = new TypedText();
  private readonly pages = new Map<string, string>();
  private entries: ErrorEntry[] = [];

  /** Call it for each change of a field, before the page can write the text to the console. */
  addTyped(text: string, sensitive: boolean): void {
    this.typed.add(text, sensitive);
  }

  add(event: BrowserEventUnion): void {
    // Extensions are not part of the page.
    if ("extensionId" in event || event.targetType === "background_page") return;
    if (event.type === BrowserEventType.Navigation && "navigation" in event && event.pageId) {
      this.pages.delete(event.pageId);
      this.pages.set(event.pageId, this.cleanUrl(event.navigation.url));
      if (this.pages.size > MAX_PAGES) this.pages.delete(this.pages.keys().next().value!);
      return;
    }
    const found = this.find(event);
    if (!found) return;
    const page = this.pages.get(event.pageId ?? "");
    const entry: ErrorEntry = { page, ...found, timestamp: event.timestamp, count: 1 };
    const last = this.entries.at(-1);
    if (last && sameError(last, entry)) {
      last.count++;
      last.timestamp = entry.timestamp;
      return;
    }
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries.shift();
  }

  /** The newest errors first. The values of the browser's cookies are hidden too. */
  recent(limit: number, cookies: string[] = []): { errors: ErrorEntry[]; total: number } {
    const hideCookies = maskValues(cookies.filter(({ length }) => length >= MIN_COOKIE_LENGTH));
    // Something typed after an error can be the same as something in it.
    const hide = (text: string) => this.typed.hide(hideCookies(text));
    const errors = this.entries
      .slice(-limit)
      .reverse()
      .map((entry) => ({
        ...entry,
        // That of a request is from the browser, and a typed "404" must not hide its status.
        message: entry.kind === "request" ? entry.message : cut(hide(entry.message)),
        ...(entry.page && { page: cut(hide(entry.page)) }),
        ...(entry.url && { url: cut(hide(entry.url)) }),
      }));
    return { errors, total: this.entries.length };
  }

  clear(): void {
    this.entries = [];
    this.pages.clear();
    this.typed.clear();
  }

  private find(event: BrowserEventUnion): Found | undefined {
    if (event.type === BrowserEventType.Console && "console" in event) {
      const { level, text, loc } = event.console;
      if (level !== "error" && level !== "assert") return undefined;
      const message = this.cleanMessage(text);
      return { kind: "console", message, ...(loc && { url: this.cleanUrl(loc) }) };
    }
    if (event.type === BrowserEventType.Response && "response" in event) {
      const { status, method, isPage } = event.response;
      if (status < 400) return undefined;
      const url = this.cleanUrl(event.response.url);
      return {
        kind: "request",
        message: `HTTP ${status}`,
        status,
        method,
        url,
        // The tab still shows the page before this one.
        ...(isPage && { page: url }),
      };
    }
    if (!("error" in event) || !event.error.message) return undefined;
    const { message, stack, method, canceled, isPage } = event.error;
    const url = event.error.url && this.cleanUrl(event.error.url);
    if (event.type === BrowserEventType.RequestFailed) {
      // The page or a click on a link stopped it, so nothing went wrong.
      if (canceled) return undefined;
      return {
        kind: "request",
        message,
        method,
        ...(url && { url, ...(isPage && { page: url }) }),
      };
    }
    // Puppeteer reports the same exception a second time, with a stack of its own.
    if (event.type === BrowserEventType.PageError && stack !== undefined) return undefined;
    const kind = event.type === BrowserEventType.PageError ? "exception" : "crash";
    return { kind, message: this.cleanMessage(message), ...(url && { url }) };
  }

  private cleanMessage(text: string): string {
    if (text.length > MAX_MESSAGE) return `[A message of ${text.length} characters, left out.]`;
    return redactMessage(this.typed.hide(text)).slice(0, KEPT_MESSAGE);
  }

  private cleanUrl(url: string): string {
    return this.typed.hide(redactUrl(url).slice(0, KEPT_MESSAGE));
  }
}

const sameError = (a: ErrorEntry, b: ErrorEntry) =>
  a.kind === b.kind &&
  a.message === b.message &&
  a.url === b.url &&
  a.method === b.method &&
  a.page === b.page;

const cut = (text: string) =>
  text.length > SHOWN_MESSAGE ? `${text.slice(0, SHOWN_MESSAGE)}… [cut off]` : text;
