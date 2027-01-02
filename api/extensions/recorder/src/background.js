const API_URLS = ["localhost", "127.0.0.1", "0.0.0.0"].map(
  (host) => `http://${host}:${process.env.PORT}/v1/events`,
);
const MAX_QUEUED_BATCHES = 100;
const MAX_ATTEMPTS = 5;

const queue = [];
let apiUrl = API_URLS[0];
/** Tabs whose events were dropped, because a person was using the browser. */
const notKept = new Set();
let draining = false;

async function send(body) {
  let failure;
  for (const url of [apiUrl, ...API_URLS.filter((candidate) => candidate !== apiUrl)]) {
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
    } catch (error) {
      failure = error;
      continue;
    }
    apiUrl = url;
    if (response.ok) return (await response.json().catch(() => undefined))?.kept !== false;
    const error = new Error(`Saving events failed with status ${response.status}`);
    error.rejected = response.status < 500 && response.status !== 408 && response.status !== 429;
    throw error;
  }
  throw failure;
}

async function drain() {
  if (draining) return;
  draining = true;
  while (queue.length > 0) {
    const batch = queue.shift();
    try {
      const kept = await send(batch.body);
      if (!kept) notKept.add(batch.tabId);
      else if (notKept.delete(batch.tabId)) {
        // Changes alone can't be replayed after a gap.
        chrome.tabs.sendMessage(batch.tabId, { type: "START_OVER" }).catch(() => {});
      }
    } catch (error) {
      batch.attempts += 1;
      if (!error.rejected && batch.attempts < MAX_ATTEMPTS) {
        queue.unshift(batch);
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** batch.attempts));
      } else {
        console.error("[Recorder] Dropped a batch of events:", error);
      }
    }
  }
  draining = false;
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== "SAVE_EVENTS" || !Array.isArray(message.events)) return;
  if (message.events.length === 0) return;
  if (queue.length >= MAX_QUEUED_BATCHES) queue.shift();
  queue.push({
    body: JSON.stringify({ events: message.events, tabId: sender.tab?.id }),
    tabId: sender.tab?.id,
    attempts: 0,
  });
  void drain();
});
