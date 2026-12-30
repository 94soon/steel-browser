const english = {
  title: "Browser sessions",
  keyLabel: "API key",
  open: "Open",
  wrongKey: "That key was not accepted.",
  newSession: "New session",
  starting: "Starting…",
  signOut: "Forget key",
  endsAfter: "Ends after",
  minutes: (n) => (n < 60 ? `${n} min` : `${n / 60} h`),
  left: (n) => `${n} min left`,
  count: (active, max) => `${active} of ${max} in use`,
  empty: "No browser is running. Start one with New session.",
  ended: "Ended",
  view: "Open live view",
  copy: "Copy CDP address",
  copied: "Copied",
  release: "End",
  confirmRelease: "Click again to end",
  ending: "Ending…",
  offline: "Can't reach the session manager. Trying again…",
  reasons: {
    released: "ended on request",
    timeout: "time ran out",
    manager_shutdown: "the manager was stopped",
    start_failed: "did not start",
    browser_exited: "the browser closed or crashed",
    unresponsive: "the browser stopped answering",
  },
};
const korean = {
  title: "브라우저 세션",
  keyLabel: "비밀 키",
  open: "열기",
  wrongKey: "비밀 키가 맞지 않아요.",
  newSession: "새 세션",
  starting: "시작하는 중…",
  signOut: "키 지우기",
  endsAfter: "자동 종료",
  minutes: (n) => (n < 60 ? `${n}분 뒤` : `${n / 60}시간 뒤`),
  left: (n) => `${n}분 남음`,
  count: (active, max) => `최대 ${max}개 중 ${active}개 사용 중`,
  empty: "실행 중인 브라우저가 없어요. 새 세션을 눌러 시작하세요.",
  ended: "끝난 세션",
  view: "실시간 화면 열기",
  copy: "CDP 주소 복사",
  copied: "복사했어요",
  release: "종료",
  confirmRelease: "한 번 더 누르면 종료",
  ending: "종료하는 중…",
  offline: "관리 서버에 연결할 수 없어요. 다시 시도하고 있어요…",
  reasons: {
    released: "요청으로 종료",
    timeout: "시간이 다 됨",
    manager_shutdown: "관리 서버가 종료됨",
    start_failed: "시작하지 못함",
    browser_exited: "브라우저가 닫히거나 멈춤",
    unresponsive: "브라우저가 응답하지 않음",
  },
};

const text = navigator.language.startsWith("ko") ? korean : english;
document.documentElement.lang = text === korean ? "ko" : "en";
document.title = text.title;

const $ = (id) => document.getElementById(id);
const STORAGE_KEY = "steel-manager:key";
const POLL_MS = 2000;
const cards = new Map();
let key = sessionStorage.getItem(STORAGE_KEY);
let timer;

function translate(root) {
  for (const element of root.querySelectorAll("[data-text]")) {
    element.textContent = text[element.dataset.text];
  }
}

class Unauthorized extends Error {}

async function call(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: { "steel-api-key": key, ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
  if (response.status === 401) throw new Unauthorized();
  const result = await response.json();
  if (!response.ok) throw new Error(result.message);
  return result;
}

function signOut(error = "") {
  clearTimeout(timer);
  sessionStorage.removeItem(STORAGE_KEY);
  key = null;
  for (const card of cards.values()) card.remove();
  cards.clear();
  $("main").hidden = true;
  $("sign-in").hidden = false;
  $("sign-in-error").textContent = error;
  $("key").focus();
}

function report(error) {
  if (error instanceof Unauthorized) signOut(text.wrongKey);
  else $("notice").textContent = error instanceof TypeError ? text.offline : error.message;
}

/** The link as seen from this page, which may be open under another host name. */
const localPath = (url) => new URL(url).pathname;

function createCard(session) {
  const card = $("session").content.firstElementChild.cloneNode(true);
  translate(card);
  card.querySelector(".id").textContent = session.id.slice(0, 8);
  card.querySelector(".id").title = session.id;

  const copy = card.querySelector(".copy");
  copy.addEventListener("click", async () => {
    await navigator.clipboard.writeText(card.dataset.cdp);
    copy.textContent = text.copied;
    setTimeout(() => (copy.textContent = text.copy), 1500);
  });

  const release = card.querySelector(".release");
  let confirming;
  release.addEventListener("click", async () => {
    if (!confirming) {
      release.textContent = text.confirmRelease;
      release.classList.add("confirm");
      confirming = setTimeout(() => {
        confirming = undefined;
        release.textContent = text.release;
        release.classList.remove("confirm");
      }, 3000);
      return;
    }
    clearTimeout(confirming);
    release.disabled = true;
    release.textContent = text.ending;
    try {
      await call("POST", `v1/sessions/${session.id}/release`);
    } catch (error) {
      release.disabled = false;
      release.textContent = text.release;
      report(error);
    }
    refresh();
  });
  $("sessions").append(card);
  return card;
}

function updateCard(card, session) {
  const live = session.status === "live";
  const minutes = Math.max(0, Math.ceil((Date.parse(session.expiresAt) - Date.now()) / 60_000));
  card.querySelector(".status").textContent = live ? text.left(minutes) : text.starting;
  card.querySelector(".view").hidden = !live;
  card.querySelector(".copy").hidden = !live;
  const screen = card.querySelector(".screen");
  if (!live) {
    screen.textContent = text.starting;
  } else if (!screen.querySelector("iframe")) {
    const path = localPath(session.debugUrl);
    card.querySelector(".view").href = path;
    card.dataset.cdp = session.websocketUrl;
    const frame = document.createElement("iframe");
    frame.title = session.id;
    // Never allow-same-origin: it would let a page from the browser container read the key.
    frame.sandbox = "allow-scripts allow-forms";
    frame.src = path;
    screen.replaceChildren(frame);
  }
}

function render({ sessions, maxSessions }) {
  const active = sessions.filter((session) => !session.endedAt).reverse();
  const ended = sessions.filter((session) => session.endedAt);
  $("count").textContent = text.count(active.length, maxSessions);
  $("empty").hidden = active.length > 0;

  const activeIds = new Set(active.map((session) => session.id));
  for (const [id, card] of cards) {
    if (activeIds.has(id)) continue;
    card.remove();
    cards.delete(id);
  }
  for (const session of active) {
    if (!cards.has(session.id)) cards.set(session.id, createCard(session));
    updateCard(cards.get(session.id), session);
  }

  $("ended").hidden = ended.length === 0;
  $("ended-list").replaceChildren(
    ...ended.slice(0, 10).map((session) => {
      const item = document.createElement("li");
      const time = new Date(session.endedAt).toLocaleTimeString();
      item.textContent = `${session.id.slice(0, 8)} · ${time} · ${text.reasons[session.endReason]}`;
      if (session.error) item.title = session.error;
      return item;
    }),
  );
}

let refreshing = 0;
async function refresh() {
  clearTimeout(timer);
  const turn = ++refreshing;
  try {
    const result = await call("GET", "v1/sessions");
    if (turn !== refreshing || !key) return;
    render(result);
    if ($("notice").textContent === text.offline) $("notice").textContent = "";
  } catch (error) {
    if (turn !== refreshing || !key) return;
    report(error);
  }
  if (key) timer = setTimeout(refresh, POLL_MS);
}

function openMain() {
  $("sign-in").hidden = true;
  $("main").hidden = false;
  refresh();
}

translate(document);
for (const minutes of [10, 30, 60, 240, 720]) {
  const option = new Option(text.minutes(minutes), String(minutes * 60_000));
  option.selected = minutes === 30;
  $("timeout").append(option);
}

$("sign-in").addEventListener("submit", (event) => {
  event.preventDefault();
  key = $("key").value.trim();
  $("key").value = "";
  sessionStorage.setItem(STORAGE_KEY, key);
  openMain();
});
$("sign-out").addEventListener("click", () => signOut());
$("create").addEventListener("click", async () => {
  $("notice").textContent = "";
  $("create").disabled = true;
  setTimeout(refresh, 100);
  try {
    await call("POST", "v1/sessions", { timeout: Number($("timeout").value) });
  } catch (error) {
    report(error);
  } finally {
    $("create").disabled = false;
  }
  if (key) refresh();
});

if (key) openMain();
else signOut();
