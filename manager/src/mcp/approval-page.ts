import type { AuthorizationRequest } from "./oauth.js";

const TEXT = {
  en: {
    title: "Connect to your browser server",
    lead: (name: string) => `${name} wants to open and control browsers on this server.`,
    returns: "After you approve, you return to",
    local: "This is a program on your own computer. Approve only if you just started it.",
    key: "API key",
    where: "It is the API_KEY value in the manager folder's .env file.",
    approve: "Approve",
    deny: "Cancel",
    wrong: "That key was not accepted.",
    slow: "Too many wrong keys. Try again in a minute.",
  },
  ko: {
    title: "브라우저 서버에 연결",
    lead: (name: string) => `${name}이(가) 이 서버에서 브라우저를 열고 조작하려고 해요.`,
    returns: "승인하면 돌아갈 곳:",
    local: "내 컴퓨터의 프로그램이에요. 방금 직접 연결을 시작했을 때만 승인하세요.",
    key: "비밀 키",
    where: "manager 폴더의 .env 파일에 있는 API_KEY 값이에요.",
    approve: "승인",
    deny: "취소",
    wrong: "비밀 키가 맞지 않아요.",
    slow: "틀린 키가 너무 많이 들어왔어요. 1분 뒤에 다시 시도하세요.",
  },
};

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ENTITIES[char]!);

const STYLE = `
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; }
main { width: min(24rem, 100vw - 2rem); padding: 1rem; line-height: 1.5; word-break: keep-all; }
h1 { font-size: 1.25rem; }
label { display: block; margin-top: 1.5rem; font-weight: 600; }
input, button { font: inherit; box-sizing: border-box; width: 100%; padding: .7rem; border-radius: .5rem; }
input { margin: .4rem 0; border: 1px solid GrayText; }
button { margin-top: .75rem; border: 1px solid GrayText; background: transparent; color: inherit; cursor: pointer; }
button.primary { background: #2457d6; border-color: #2457d6; color: #fff; font-weight: 600; }
small { opacity: .8; } .error { color: light-dark(#b00020, #ff8a8a); }`;

export function approvalPage(
  request: AuthorizationRequest,
  query: Record<string, string | undefined>,
  language: string | undefined,
  problem?: "wrong" | "slow",
): { html: string; csp: string } {
  const lang = /^ko\b/i.test(language ?? "") ? "ko" : "en";
  const text = TEXT[lang];
  const target = new URL(request.redirectUri);
  const hidden = Object.entries(query)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`)
    .join("");
  return {
    html: `<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text.title}</title><style>${STYLE}</style></head>
<body><main>
<h1>${text.title}</h1>
<p>${escape(text.lead(request.clientName))}</p>
<p>${text.returns} <strong>${escape(target.host)}</strong></p>
${target.protocol === "http:" ? `<p>${text.local}</p>` : ""}
<form method="post" action="/oauth/authorize">
${hidden}
<label for="key">${text.key}</label>
<input id="key" name="api_key" type="password" autocomplete="off" autofocus>
<small>${text.where}</small>
${problem ? `<p class="error" role="alert">${text[problem]}</p>` : ""}
<button class="primary" name="decision" value="approve">${text.approve}</button>
<button name="decision" value="deny">${text.deny}</button>
</form></main></body></html>`,
    // Browsers also apply form-action to the redirect that follows the form.
    csp:
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${target.origin}; ` +
      "base-uri 'none'; frame-ancestors 'none'",
  };
}
