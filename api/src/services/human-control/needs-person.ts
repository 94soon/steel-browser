import type { Tab } from "../commands/tabs.js";
import { callIn, documentsOf } from "./fields.js";
import { IS_QR_CODE } from "./page-scripts.js";

/** What only the person can do. The first that is found counts. */
const REASONS = ["bot_check", "qr", "phone_approval", "code", "sign_in"] as const;
export type NeedsPerson = (typeof REASONS)[number];

/** Long texts that mention signing in are articles, not sign-in pages. */
const MAX_TEXT = 2500;

const APPROVE_ON_PHONE = [
  /(approve|confirm|tap yes|open|check)[^.]{0,80}(on your (phone|other device|device|iphone|ipad|android)|in (the|your) [^.]{0,30}app\b)/i,
  /check your (phone|device)/i,
  /(휴대전화|휴대폰|스마트폰|기기|앱)[^.]{0,40}(승인|확인|인증)(해|하세요|하십시오|을 완료|이 필요)/,
  /(スマートフォン|スマホ|携帯電話|アプリ|デバイス|端末)[^。]{0,40}(承認|確認|認証)(して|を完了|が必要)/,
].map(String);
const SIGN_IN_WORDS = String(
  /log ?in|sign ?in|scan|authenticat|로그인|인증|스캔|ログイン|認証|スキャン|読み取/i,
);

/** Runs in every document of a tab, because these are often in a frame of another site. */
const LOOK = `function () {
  const found = [];
  const shown = (element) =>
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    element.getBoundingClientRect().width > 0;
  const all = (selector) => [...document.querySelectorAll(selector)].filter(shown);

  const solved = [...document.querySelectorAll(
    '[name="cf-turnstile-response"], [name="g-recaptcha-response"], [name="h-captcha-response"]',
  )].some((field) => field.value);
  const { hostname, pathname, search } = location;
  const isCheck =
    (hostname === "challenges.cloudflare.com" ||
      hostname.endsWith(".hcaptcha.com") ||
      (/^www\\.(google|recaptcha)\\.[a-z.]+$/.test(hostname) && /^\\/recaptcha\\/.*\\/anchor/.test(pathname))) &&
    !/size=invisible/.test(search + location.hash) &&
    innerWidth >= 200 && innerHeight >= 50;
  const puzzle = all('iframe[src*="/recaptcha/"][src*="bframe"]').length > 0;
  const waiting =
    document.querySelector("#challenge-form, #challenge-running, #cf-challenge-running") ||
    /^(just a moment|attention required|잠시만 기다리십시오|しばらくお待ちください)/i.test(document.title);
  if (isCheck || puzzle || waiting) found.push("bot_check");
  if (solved) found.push("solved");

  const text = (document.body?.innerText ?? "").trim();
  const short = text.length < ${MAX_TEXT};
  if (short && ${SIGN_IN_WORDS}.test(text) && all("img, canvas, svg, [id*=qr i], [class*=qr i]").some(${IS_QR_CODE})) {
    found.push("qr");
  }
  if (short && [${APPROVE_ON_PHONE.join(", ")}].some((pattern) => pattern.test(text))) {
    found.push("phone_approval");
  }
  const fields = all("input").filter((field) => !field.disabled && !field.readOnly);
  const names = (field) => [field.name, field.id, field.getAttribute("aria-label"), field.placeholder].join(" ");
  const isCode = (field) =>
    field.autocomplete === "one-time-code" ||
    (["text", "tel", "number", "password"].includes(field.type) &&
      /(^|[^a-z])(otp|totp|2fa|mfa)([^a-z]|$)|one.?time.?(pass)?code|verification.?code|security.?code|sms.?code|인증 ?번호|認証(コード|番号)|確認コード/i.test(names(field)));
  const boxes = fields.filter((field) => field.maxLength === 1);
  if (fields.some(isCode) || (boxes.length >= 4 && boxes.length <= 8)) found.push("code");
  if (fields.some((field) => field.type === "password")) found.push("sign_in");
  return found;
}`;

/** What on this page the AI can't do by itself, or null. A guess, so it never stops anything. */
export async function needsPerson(tab: Tab): Promise<NeedsPerson | null> {
  const found = new Set<string>();
  for (const document of await documentsOf(tab)) {
    for (const reason of await callIn<string[]>(document, LOOK)) found.add(reason);
  }
  if (found.has("solved")) found.delete("bot_check");
  return REASONS.find((reason) => found.has(reason)) ?? null;
}
