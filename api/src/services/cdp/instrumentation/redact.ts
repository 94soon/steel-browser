import { SECRET_MASK, secretMask } from "../../commands/secrets.js";

export const MAX_MESSAGE = 20_000;
/** Shorter ones would hide parts of ordinary words. Two Korean or Chinese letters make a word. */
const MIN_LENGTH = 4;
const MIN_WIDE_LENGTH = 2;
/** Half of what secretMask takes, because it also adds a form with single spaces. */
const MASK_CHARS = 50_000;
const WEB_ADDRESS = /\b[a-z][a-z\d+.-]{1,20}:\/\/[^\s"'`<>()]+/gi;
const SCRIPT_POSITION = /(:\d{1,7}){1,2}$/;
// The mask counts as a name, because someone may have typed the word "token" itself.
const SECRET_NAME = `[\\w-]{0,40}(?:${SECRET_MASK}|pass(?:word|wd|phrase|code)|pwd|secret|token|api[-_]?key|credential|session|cookie|otp|csrf|xsrf|jwt|signature|\\bsid|\\bpin|\\bauth)[\\w-]{0,40}`;

type Rule = [RegExp, string | ((match: string, offset: number, text: string) => string)];

const hasLetterAndDigit = (text: string) => /[a-z]/i.test(text) && /\d/.test(text);
const maskRandom = (match: string) => (hasLetterAndDigit(match) ? SECRET_MASK : match);

/** Words before a number, or after it, that say what it counts. */
const COUNTED_BEFORE =
  /\b(?:errno|(?:error|status)(?: code)?|line|column|index|offset|position|length|size|width|height|timeout|limit|max(?:imum)?|min(?:imum)?|port)(?: (?:of|is|was))?[\s:=(-]{1,3}$/i;
const COUNTED_AFTER =
  /^ ?(?:m?s|milliseconds?|seconds?|[kmg]?i?b|bytes?|px|characters?|chars|items?|rows?|times|밀리초|초|바이트|글자|개|ミリ秒|秒|バイト|文字|件|回)(?![\p{L}\p{N}])/iu;
const SCRIPT_NAME_AFTER = /^[\w.-]{0,100}\.(?:m?js|css)\b/;
const SECRET_BEFORE =
  /(?:code|account|card|phone|mobile|tel|number|\bno\.|코드|번호|계좌|카드|전화|コード|番号|口座|電話)[^\d\n]{0,15}$/i;
/** Seconds or milliseconds since 1970, for the years 2020 to 2033. */
const isClock = (number: string) => /^1(?:5[89]|[6-9]\d)\d{7}(?:\d{3})?$/.test(number);
/** A day since 2020. Earlier ones are often birthdays. */
const isDay = (number: string) =>
  /^20[2-9]\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?: \d{2})?$/.test(number);

/** The check digit that every card number has. */
function isCard(number: string): boolean {
  if (number.length < 13 || number.length > 19) return false;
  const sum = [...number].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}

/** Hides a number that can be a code, a card or a phone number, unless it is clearly another. */
function maskNumber(number: string, offset: number, text: string): string {
  if (isDay(number)) return number;
  const isPlain = /^\d+$/.test(number);
  if (!isPlain || isCard(number)) return SECRET_MASK;
  const before = text.slice(Math.max(0, offset - 40), offset);
  const after = text.slice(offset + number.length, offset + number.length + 120);
  const isOrdinary =
    COUNTED_BEFORE.test(before) ||
    (!SECRET_BEFORE.test(before) &&
      (isClock(number) ||
        /^[1-9]\d{0,2}0{4,}$/.test(number) ||
        /(?<![\d.])0\.$/.test(before) ||
        SCRIPT_NAME_AFTER.test(after) ||
        COUNTED_AFTER.test(after)));
  return isOrdinary ? number : SECRET_MASK;
}

/** Long random values, wherever they are. File names of scripts stay, to find the code. */
const RANDOM_VALUES: Rule[] = [
  [/(?<![\w-])[\w-]{24,}(?![\w-]|\.(?:m?js|css)\b)/g, maskRandom],
  [/(?<![a-z\d])[a-z\d]{16,}(?![a-z\d]|\.(?:m?js|css)\b)/gi, maskRandom],
  // A column of a minified script is not one.
  [/(?<!:\d{1,7}:|\d)\d(?:[ -]?\d){5,}/g, maskNumber],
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
