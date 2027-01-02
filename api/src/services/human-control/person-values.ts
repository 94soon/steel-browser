import { maskValues } from "../cdp/instrumentation/redact.js";
import { SECRET_MASK, htmlForms } from "../commands/secrets.js";

/** Longer ones are only hidden as they are written, because a loose pattern gets slow. */
const MAX_LOOSE_LENGTH = 100;
/** A page may search for each letter, so what was there in between is hidden too. */
const MIN_DRAFT_LENGTH = 4;
const MAX_DRAFT_LENGTH = 32;
const REF = /(\[ref=e\d+\])/;

const withoutGaps = (text: string) => text.replace(/[\s-]+/g, "");
/** Shorter ones would hide parts of ordinary words. They stay hidden inside their own field. */
const MIN_LENGTH = 4;
/** Two letters of Chinese, Japanese or Korean are already a word. */
const MIN_WIDE_LENGTH = 2;
const WIDE = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const canHide = (value: string) =>
  withoutGaps(value).length >= (WIDE.test(value) ? MIN_WIDE_LENGTH : MIN_LENGTH);
const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

/** The value with any spaces and dashes between its letters, as in 4111 1111 or 4111-1111. */
const loosely = (value: string) => [...withoutGaps(value)].map(escaped).join("[\\s-]*");

/** maskValues adds the other forms that a value can have. */
const pageForms = (value: string) => [
  value,
  ...htmlForms([value]),
  ...(/ /.test(value) ? [value.replace(/ /g, "+")] : []),
];

/**
 * What a person typed or chose in the pages, only to hide it from the AI. It stays in memory until
 * the browser closes, and no answer ever contains it.
 */
export class PersonValues {
  private readonly values = new Set<string>();
  /** What was in a field before the next letter. */
  private readonly drafts = new Set<string>();
  private last = "";
  /** Single keys so far. Codes are often typed into one box per digit, so no field holds them. */
  private keys = "";
  private mask?: (text: string) => string;
  /** Also when everything was too short to hide outside its field. */
  any = false;

  add(text: string): void {
    for (const line of text.split(/[\r\n]+/)) {
      const value = line.trim();
      if (value) this.any = true;
      if (!canHide(value) || this.values.has(value)) continue;
      this.values.add(value);
      this.mask = undefined;
    }
  }

  /** Call it for each change of a field. */
  addChange(text: string): void {
    const previous = this.last;
    this.last = text.trim();
    if (previous && this.last !== previous && this.last.startsWith(previous)) {
      const { length } = previous;
      const isDraft = length >= MIN_DRAFT_LENGTH && length <= MAX_DRAFT_LENGTH;
      if (this.values.delete(previous) && isDraft) this.drafts.add(previous);
    }
    this.add(text);
  }

  key(text: string): void {
    this.any = true;
    this.keys += text;
    this.mask = undefined;
  }

  erase(): void {
    // What was on the screen until now can already be in an address or a message.
    this.add(this.keys);
    this.keys = [...this.keys].slice(0, -1).join("");
  }

  /** Call it when the next key starts something else, such as after a click. */
  endKeys(): void {
    this.add(this.keys);
    this.keys = "";
  }

  /** For finding the values on a page. Without spaces and dashes, in lower case. */
  forSearch(): string[] {
    const all = [...this.values, this.keys].map((value) => withoutGaps(value).toLowerCase());
    return [...new Set(all.filter(canHide))];
  }

  hide(text: string): string {
    this.mask ??= this.createMask();
    return this.mask(text);
  }

  clear(): void {
    this.values.clear();
    this.drafts.clear();
    this.last = "";
    this.keys = "";
    this.any = false;
    this.mask = undefined;
  }

  private createMask(): (text: string) => string {
    const values = [...this.values, this.keys.trim()]
      .filter(canHide)
      // So that a value is hidden whole when another one is a part of it.
      .sort((a, b) => b.length - a.length);
    if (values.length === 0) return (text) => text;
    const exact = maskValues([...values, ...this.drafts].flatMap(pageForms));
    const patterns = values.filter(({ length }) => length <= MAX_LOOSE_LENGTH).map(loosely);
    const loose = patterns.length > 0 && new RegExp(patterns.join("|"), "giu");
    return (text) =>
      // The AI needs the refs, and numbers in them are not what someone typed.
      text
        .split(REF)
        .map((part) =>
          REF.test(part) ? part : exact(loose ? part.replace(loose, SECRET_MASK) : part),
        )
        .join("");
  }
}

/** Parts of an answer that name things for the AI, and pictures, which are covered instead. */
const KEPT = new Set([
  "id",
  "command",
  "state",
  "effect",
  "code",
  "reason",
  "next",
  "tab",
  "snapshotId",
  "base",
  "data",
  "format",
  "what",
  "download",
  "type",
  "waited",
]);

/** Hides the values in every text of an answer. */
export function hideIn<T>(value: T, hide: (text: string) => string): T {
  if (typeof value === "string") return hide(value) as T;
  if (Array.isArray(value)) return value.map((item) => hideIn(item, hide)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      KEPT.has(key) && typeof item === "string" ? item : hideIn(item, hide),
    ]),
  ) as T;
}
