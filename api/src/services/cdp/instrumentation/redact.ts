import { SECRET_MASK, secretMask } from "../../commands/secrets.js";

export const MAX_MESSAGE = 20_000;
/** Shorter ones would hide parts of ordinary words. Two Korean or Chinese letters make a word. */
const MIN_LENGTH = 4;
const MIN_WIDE_LENGTH = 2;
/** In a password or card field, even a security code of three digits counts. */
const MIN_SENSITIVE_LENGTH = 3;
const MAX_TYPED_CHARS = 25_000;
/** Half of what secretMask takes, because it also adds a form with single spaces. */
const MASK_CHARS = 50_000;
/** A message can repeat only a part of a long text, so each part is hidden by itself. */
const CHUNK = 1000;
const WEB_ADDRESS = /\b[a-z][a-z\d+.-]{1,20}:\/\/[^\s"'`<>()]+/gi;
const SCRIPT_POSITION = /(:\d{1,7}){1,2}$/;
// The mask counts as a name, because someone may have typed the word "token" itself.
const SECRET_NAME = `[\\w-]{0,40}(?:${SECRET_MASK}|pass(?:word|wd|phrase|code)|pwd|secret|token|api[-_]?key|credential|session|cookie|otp|csrf|xsrf|jwt|signature|\\bsid|\\bpin|\\bauth)[\\w-]{0,40}`;

type Rule = [RegExp, string | ((match: string, ...groups: string[]) => string)];

const hasLetterAndDigit = (text: string) => /[a-z]/i.test(text) && /\d/.test(text);
const maskRandom = (match: string) => (hasLetterAndDigit(match) ? SECRET_MASK : match);

/** Long random values, wherever they are. File names of scripts stay, to find the code. */
const RANDOM_VALUES: Rule[] = [
  [/(?<![\w-])[\w-]{24,}(?![\w-]|\.(?:m?js|css)\b)/g, maskRandom],
  [/(?<![a-z\d])[a-z\d]{16,}(?![a-z\d]|\.(?:m?js|css)\b)/gi, maskRandom],
  // Codes, cards and phone numbers. A column of a minified script is not one.
  [/(?<!:\d{1,7}:|\d)\d(?:[ -]?\d){5,}/g, SECRET_MASK],
];

const TEXT_RULES: Rule[] = [
  // A parse error quotes the start of the response. That of an HTML page explains the error.
  [
    /(?<=, (?:\.\.\.)?)"(?!<(?:!doctype|html))[^\n]{0,200}(?=(?:\.\.\.)? is not valid JSON)/gi,
    `"${SECRET_MASK}"`,
  ],
  [
    /\b((?:set-)?cookie|(?:proxy-)?authorization)(["'\\]{0,3}\s{0,3}[:=])[^\n]+/gi,
    `$1$2 ${SECRET_MASK}`,
  ],
  [/\b(bearer|basic)\s{1,3}[\w+/=.~-]{6,}/gi, `$1 ${SECRET_MASK}`],
  // JSON in a message is usually the body of a request or a response.
  [
    /("(?:[^"\\\n]|\\.){1,100}"\s{0,3}:\s{0,3})(?:"(?:[^"\\]|\\.)*"?|-?\d[\d.e+-]*)/gi,
    `$1"${SECRET_MASK}"`,
  ],
  [
    new RegExp(
      `(?<![\\w-])(${SECRET_NAME}(?<!error|exception)["'\\\\]{0,3}\\s{0,3}[:=]\\s{0,3})(?:"[^"\\n]*"?|'[^'\\n]*'?|[^\\s,;&]+)`,
      "gi",
    ),
    `$1${SECRET_MASK}`,
  ],
  // The query of an address without a host. In a sentence, a space or a quote follows `?`.
  [/\?[^\s"'`<>).?:][^\s"'`<>)]*/g, ""],
  [/#[\w.~%[\]-]{1,100}=[^\s"'`<>)]*/g, ""],
  [/(?<![a-z\d+/])(?=[a-z\d+/]{0,500}\d)[a-z\d+/]{32,}={0,2}/gi, SECRET_MASK],
];

const apply = (text: string, rules: Rule[]) =>
  rules.reduce((result, [pattern, by]) => result.replace(pattern, by as string), text);

/** `a=1; b=2` is how a page reads its cookies. */
const maskCookieList = (line: string) =>
  /=[^\s;=]*;\s?[\w.-]{1,100}=/.test(line)
    ? line.replace(/=[^\s;=][^\s;]*/g, `=${SECRET_MASK}`)
    : line;

/** An address without what follows `?` or `#`, and without a user name and password. */
export function redactUrl(url: string): string {
  const scheme = /^[a-z][a-z\d+.-]*:/i.exec(url)?.[0].toLowerCase();
  if (scheme === "data:" || scheme === "blob:") return scheme;
  const end = url.search(/[?#]/);
  let address = end < 0 ? url : url.slice(0, end);
  if (end >= 0 && /\.(?:m?js|tsx?|jsx)$/i.test(address)) {
    address += SCRIPT_POSITION.exec(url)?.[0] ?? "";
  }
  return apply(address.replace(/^([a-z][a-z\d+.-]*:\/\/)[^/]*@/i, "$1"), RANDOM_VALUES);
}

/** Takes out of a message what may be secret. What someone typed is hidden by TypedText. */
export function redactMessage(text: string): string {
  const plain = (part: string) =>
    apply(part.split("\n").map(maskCookieList).join("\n"), [...TEXT_RULES, ...RANDOM_VALUES]);
  // The rules for text see a placeholder, so that a secret's name still reaches its value.
  const addresses: string[] = [];
  const withoutAddresses = text
    .replace(/\b(?:data|blob):[^\s"'`<>()]+/gi, (url) => redactUrl(url))
    .replace(WEB_ADDRESS, (url) => `\u0001${addresses.push(redactUrl(url)) - 1}\u0002`);
  return plain(withoutAddresses).replace(
    /\u0001(\d+)\u0002/g,
    (_, index) => addresses[index] ?? "",
  );
}

/** The forms in which a value can appear in a message. */
function formsOf(value: string): string[] {
  const forms = [value, value.toLowerCase(), JSON.stringify(value).slice(1, -1)];
  for (const change of [encodeURIComponent, decodeURIComponent]) {
    try {
      forms.push(change(value));
    } catch {
      // Half of an emoji can't be encoded, and not every % is a code.
    }
  }
  return forms;
}

/** Hides values that are known. */
export function maskValues(values: string[]): (text: string) => string {
  const batches: string[][] = [];
  let room = 0;
  for (const form of new Set(values.flatMap(formsOf))) {
    // secretMask leaves out what is over its limit, so it gets a part at a time.
    if (form.length > room) {
      batches.push([]);
      room = MASK_CHARS;
    }
    batches.at(-1)!.push(form);
    room -= form.length;
  }
  const masks = batches.map((batch) => secretMask(batch, 1));
  return (text) => masks.reduce((result, mask) => mask(result), text);
}

/** Two letters of Korean, Japanese or Chinese are already a word. */
export const isLongEnough = (value: string) =>
  value.length >= (/[^\u0000-\u024f]/.test(value) ? MIN_WIDE_LENGTH : MIN_LENGTH);

interface TypedValue {
  /** Hidden only as a whole word. */
  isShort: boolean;
  /** Typing went on after it, so it goes first when there are too many. */
  draft: boolean;
}

/** Remembers what was typed into the pages, only to hide it. Nothing reads it back. */
export class TypedText {
  private readonly values = new Map<string, TypedValue>();
  private last = "";
  private size = 0;
  private mask: ((text: string) => string) | undefined;

  add(text: string, sensitive: boolean): void {
    for (const line of text.split(/[\r\n]+/)) {
      for (let start = 0; start < line.length; start += CHUNK) {
        this.addValue(line.slice(start, start + CHUNK).trim(), sensitive);
      }
    }
    for (const draft of [true, false]) {
      for (const [value, entry] of this.values) {
        if (this.size <= MAX_TYPED_CHARS) return;
        if (entry.draft === draft) this.delete(value);
      }
    }
  }

  hide(text: string): string {
    this.mask ??= this.createMask();
    return this.mask(text);
  }

  clear(): void {
    this.values.clear();
    this.last = "";
    this.size = 0;
    this.mask = undefined;
  }

  private addValue(value: string, sensitive: boolean): void {
    const previous = this.last;
    this.last = value;
    this.mask = undefined;
    const isShort = !isLongEnough(value);
    if (isShort && !(sensitive && value.length >= MIN_SENSITIVE_LENGTH)) return;
    const entry = this.values.get(previous);
    if (entry && previous !== value && value.startsWith(previous)) entry.draft = true;
    this.delete(value);
    this.values.set(value, { isShort, draft: false });
    this.size += value.length;
  }

  private delete(value: string): void {
    if (this.values.delete(value)) this.size -= value.length;
    this.mask = undefined;
  }

  private createMask(): (text: string) => string {
    const newestFirst = [...this.values].reverse();
    const long = maskValues(
      newestFirst.filter(([, { isShort }]) => !isShort).map(([value]) => value),
    );
    const short = newestFirst.filter(([, { isShort }]) => isShort).map(([value]) => value);
    // A page can complain after the first letter.
    if (this.last) short.push(this.last);
    if (short.length === 0) return long;
    const escaped = short.map((value) => value.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&"));
    const words = new RegExp(
      `(?<![\\p{L}\\p{N}_])(?:${escaped.join("|")})(?![\\p{L}\\p{N}_])`,
      "gu",
    );
    return (text) => long(text).replace(words, SECRET_MASK);
  }
}
