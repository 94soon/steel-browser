import { SECRET_MASK } from "../../commands/secrets.js";
import { isLongEnough } from "./redact.js";

const MAX_TYPED_CHARS = 25_000;
/** After an eviction there is room for more, so that not each key starts another one. */
const KEPT_CHARS = 20_000;
/** A message can repeat a part of a value. Shorter parts would hide ordinary phrases. */
const PART = 12;
const WIDE_PART = 4;
const SENSITIVE_PART = 6;
const MIN_WORD = 3;
/** Names and addresses have few words. In a sentence, a capital letter says nothing. */
const MAX_NAMED_WORDS = 6;
/** So many digits are a card or phone number, of which pages show the last four. */
const MIN_NUMBER = 9;
const LAST_DIGITS = 4;
const MIN_BASE64 = 6;
const MAX_BASE64_SOURCE = 1000;

/** Korean, Japanese, Chinese and others that aren't Latin. */
const WIDE = /[^\u0000-\u024f]/;

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t" };
/** One letter as an address, JSON or HTML writes it. */
const ENCODED =
  /%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-7](?:%[89ab][\da-f]){3}|\\u([\da-f]{4})|\\([nrt"'\\/])|&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi;
const GAP = /[\s+_-]/;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** `app.js:10:` or `/cart:`, where a line or column number follows. */
const BEFORE_POSITION = /[./][^\s:/]*:(?:\d{1,7}:)?$/;

interface Plain {
  text: string;
  /** Where each letter starts in the source, and where the last one ends. */
  starts: number[];
}

function decode(match: string, ...groups: (string | undefined)[]): string {
  const [unicode, escape, decimal, hex, entity] = groups;
  if (unicode) return String.fromCharCode(parseInt(unicode, 16));
  if (escape) return ESCAPES[escape] ?? escape;
  if (entity) return ENTITIES[entity.toLowerCase()];
  try {
    if (decimal || hex) return String.fromCodePoint(parseInt(decimal ?? hex!, decimal ? 10 : 16));
    return decodeURIComponent(match);
  } catch {
    return match;
  }
}

/**
 * The text in one common form: no codes for letters, lower case, and one space for any gap. A value
 * is then found in whichever of these ways a message writes it.
 */
function toPlain(source: string, decodes = true): Plain {
  let text = "";
  const starts: number[] = [];
  const append = (piece: string, at: number, step: number) => {
    for (let index = 0; index < piece.length; index++) {
      let letter = piece[index];
      if (letter > "\u00ff") {
        const usual = letter.normalize("NFKC");
        if (usual.length === 1) letter = usual;
      }
      // The Turkish "İ" becomes "i" and a separate dot in lower case.
      if (letter === "\u0307") continue;
      letter = letter.toLowerCase()[0];
      if (GAP.test(letter)) {
        if (text.endsWith(" ")) continue;
        letter = " ";
      }
      text += letter;
      starts.push(at + index * step);
    }
  };
  let done = 0;
  if (decodes) {
    for (const match of source.matchAll(ENCODED)) {
      append(source.slice(done, match.index), done, 1);
      append(decode(match[0], ...match.slice(1)), match.index, 0);
      done = match.index + match[0].length;
    }
  }
  append(source.slice(done), done, 1);
  starts.push(source.length);
  return { text, starts };
}

/** What base64 has for the value, wherever in the encoded text it begins. */
function base64Forms(value: string): string[] {
  const bytes = Buffer.from(value.slice(0, MAX_BASE64_SOURCE));
  return [0, 1, 2].flatMap((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    // The first and the last letters also depend on what is around the value.
    const own = encoded.replace(/=+$/, "");
    const end = own.length === encoded.length ? own.length : own.length - 1;
    const core = own.slice(offset && offset + 1, end);
    if (core.length < MIN_BASE64) return [];
    return [core, core.replace(/\+/g, "-").replace(/\//g, "_")];
  });
}

/** Texts by their length, to look for all of them in one pass for each length. */
class Lookup {
  private readonly sets = new Map<number, Set<string>>();

  add(text: string): void {
    const set = this.sets.get(text.length);
    if (set) set.add(text);
    else this.sets.set(text.length, new Set([text]));
  }

  /** Also with its gaps, because in "ben_" the last one is a part of the word. */
  addShort(text: string): void {
    if (!text.trim()) return;
    for (const form of [text, text.trimStart(), text.trimEnd(), text.trim()]) this.add(form);
  }

  find(text: string, found: (start: number, end: number) => void): void {
    for (const [length, set] of this.sets) {
      for (let start = 0; start + length <= text.length; start++) {
        if (set.has(text.slice(start, start + length))) found(start, start + length);
      }
    }
  }

  clear(): void {
    this.sets.clear();
  }
}

/** Remembers what was typed into the pages, only to hide it. Nothing reads it back. */
export class TypedText {
  /** The values, and whether each was in a field for a password, card or code. Newest last. */
  private readonly values = new Map<string, boolean>();
  private size = 0;
  /** Hidden wherever they are. */
  private readonly anywhere = new Lookup();
  /** Hidden only as whole words, because they are short. */
  private readonly words = new Lookup();
  private last = "";

  /** Call it for each change of a field. */
  add(text: string, sensitive: boolean): void {
    for (const line of text.split(/[\r\n]+/)) this.addValue(line.trim(), sensitive);
    if (this.size > MAX_TYPED_CHARS) this.evict();
  }

  hide(source: string): string {
    if (!this.last) return source;
    const { text, starts } = toPlain(source);
    const hidden = new Uint8Array(text.length + 1);
    this.anywhere.find(text, (start, end) => hidden.fill(1, start, end));

    const isWordAt = (index: number) =>
      index >= 0 &&
      index < text.length &&
      (LETTER_OR_DIGIT.test(text[index]) || source[starts[index]] === "_");
    const hideWord = (start: number, end: number) => {
      if (isWordAt(start - 1) || isWordAt(end)) return;
      if (/^\d+$/.test(text.slice(start, end))) {
        const before = source.slice(Math.max(0, starts[start] - 200), starts[start]);
        if (BEFORE_POSITION.test(before)) return;
      }
      hidden.fill(1, start, end);
    };
    this.words.find(text, hideWord);
    // A page can complain after the first letter.
    const newest = new Lookup();
    newest.addShort(toPlain(this.last).text);
    newest.find(text, hideWord);

    let result = "";
    let done = 0;
    for (let start = hidden.indexOf(1); start >= 0; start = hidden.indexOf(1, start)) {
      const end = hidden.indexOf(0, start);
      result += source.slice(done, starts[start]) + SECRET_MASK;
      done = starts[end];
      start = end;
    }
    return result + source.slice(done);
  }

  clear(): void {
    this.values.clear();
    this.size = 0;
    this.anywhere.clear();
    this.words.clear();
    this.last = "";
  }

  private addValue(value: string, sensitive: boolean): void {
    if (!value) return;
    const previous = this.last;
    this.last = value;
    if (previous && previous !== value) {
      const goesOn = value.startsWith(previous);
      // Every part of the earlier text is also in this one.
      if (goesOn && (previous.length >= PART || !isLongEnough(previous))) this.forget(previous);
      const wasErased = previous.length === value.length + 1 && previous.startsWith(value);
      // What was there on the way to a longer text would only hide ordinary short words.
      if (!goesOn && !wasErased && previous.length > 1 && !isLongEnough(previous)) {
        this.words.addShort(toPlain(previous).text);
      }
    }
    const wasSensitive = this.values.get(value);
    this.forget(value);
    this.values.set(value, sensitive || wasSensitive === true);
    this.size += value.length;
    if (wasSensitive === undefined || (sensitive && !wasSensitive)) this.index(value, sensitive);
  }

  private forget(value: string): void {
    if (this.values.delete(value)) this.size -= value.length;
  }

  /** The oldest go first, but those of password, card and code fields last. */
  private evict(): void {
    for (const sensitive of [false, true]) {
      for (const [value, isSensitive] of this.values) {
        if (this.size <= KEPT_CHARS) break;
        if (isSensitive === sensitive && value !== this.last) this.forget(value);
      }
    }
    this.anywhere.clear();
    this.words.clear();
    for (const [value, isSensitive] of this.values) {
      if (value === this.last && !isLongEnough(value)) continue;
      if (isLongEnough(value)) this.index(value, isSensitive);
      else if (value.length > 1) this.words.addShort(toPlain(value).text);
    }
  }

  private index(value: string, sensitive: boolean): void {
    if (!isLongEnough(value)) return;
    for (const form of new Set([toPlain(value).text, toPlain(value, false).text])) {
      // Otherwise this would hide the start of every address.
      const text = form.trim().replace(/^https?:\/\/(?:www\.)?/, "");
      if (!isLongEnough(text)) {
        // Gaps and codes were counted before, as in "1--2".
        this.words.addShort(form);
        continue;
      }
      this.indexParts(text, PART);
      if (sensitive) this.indexParts(text, SENSITIVE_PART);
      if (WIDE.test(text)) {
        this.indexParts(
          text,
          WIDE_PART,
          (part) => [...part].filter((c) => WIDE.test(c)).length > 1,
        );
      }
    }
    for (const form of base64Forms(value)) this.indexParts(toPlain(form, false).text, PART);
    this.indexWords(value);
  }

  private indexParts(text: string, length: number, counts = (_part: string) => true): void {
    if (text.length <= length) this.anywhere.add(text);
    for (let start = 0; start + length < text.length + 1; start++) {
      const part = text.slice(start, start + length);
      if (counts(part)) this.anywhere.add(part);
    }
  }

  /** The words that can tell who someone is, such as those of a name or an email address. */
  private indexWords(value: string): void {
    const digits = value.replace(/\D/g, "");
    const isNumber = digits.length >= MIN_NUMBER && /^[\d\s()+.-]+$/.test(value);
    if (isNumber) this.words.add(digits.slice(-LAST_DIGITS));
    const [account, isEmail] = /^([^\s@]+)@[^\s@]+$/.exec(value)
      ? [value.slice(0, value.indexOf("@")), true]
      : [value, false];
    const words = account.split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= MIN_WORD);
    const isNamed = words.length <= MAX_NAMED_WORDS;
    for (const word of words) {
      // Longer ones are already hidden by their parts.
      if (word.length >= PART) continue;
      const text = toPlain(word, false).text;
      if (WIDE.test(word)) {
        if (isNamed) this.anywhere.add(text);
      } else if (/^\d+$/.test(word)) {
        if (isNumber && word.length >= LAST_DIGITS) this.words.add(text);
      } else if (isEmail || /\d/.test(word) || (isNamed && /^\p{Lu}/u.test(word))) {
        this.words.add(text);
      }
    }
  }
}
