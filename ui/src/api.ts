import type { eventWithTime } from "rrweb";
import type {
  CreateSession,
  GetSessionLiveDetailsResponse,
  ReleaseSession,
  SessionDetails,
} from "./client";

/** Who did something: an AI app, the dashboard or the API, or a session link. */
export type Actor = { via: "mcp" | "api" | "link"; app?: string };

/** A site that the browser was kept from, the newest first. */
export type Warning = {
  at: string;
  count: number;
  site: string;
  reason: "malicious" | "private_network";
};

/** A session as the session manager (manager/) or a single steel-browser describes it. */
export type Session = Pick<SessionDetails, "id" | "status" | "createdAt" | "duration" | "timeout"> &
  Partial<SessionDetails> & {
    expiresAt?: string;
    /** When it closes if nobody uses it from now on. */
    closesAt?: string;
    idleTimeout?: number;
    /** Milliseconds until closesAt, by the server's clock. */
    remaining?: number;
    closesBecause?: "idle" | "timeout" | "chrome_update" | "paused";
    canExtend?: boolean;
    chromeVersion?: string;
    /** Whether the AI that opened it may still use it. "none" when a person opened it. */
    aiAccess?: "on" | "revoked" | "none";
    /** Who uses it now, when an AI opened it. The other one waits. */
    control?: "ai" | "person";
    /** What the page needs from a person. */
    needsPerson?: "sign_in" | "bot_check" | "code" | "qr" | "phone_approval";
    /** What the page asks the person in control. Everything else waits for the answer. */
    dialog?: { id: string; type: string; message: string };
    pausedAt?: string;
    pausedBy?: "person" | "idle";
    /** How long a pause may last. 0 when browsers close instead. */
    pauseTimeout?: number;
    warnings?: Warning[];
    openedBy?: Actor;
    lastUsedAt?: string;
    lastUsedBy?: Actor;
    endedBy?: Actor;
    endedAt?: string;
    endReason?: string;
    error?: string;
  };

export type SessionList = {
  sessions: Session[];
  maxSessions?: number;
  /** Changes when the session manager restarts, which browsers survive. */
  serverStartedAt?: string;
  /** Missing until the session manager has looked for a new Chrome. */
  chrome?: { installed: string; newest?: string };
};

export type RecordedEvent = eventWithTime | string;

export type RecordingPage = {
  batches: { seq: number; tabId: number | null; events: RecordedEvent[] }[];
  next: number;
  truncated: boolean;
};

const apiBase = import.meta.env.VITE_API_URL ?? "/api";
const wsBase = import.meta.env.VITE_WS_URL ?? "/ws";

export function apiUrl(path: string): string {
  return new URL(`${apiBase}${path}`, window.location.href).toString();
}

export function wsUrl(path: string): string {
  const url = new URL(`${wsBase}${path}`, window.location.href);
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  return url.toString();
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

// Kept only until the tab closes, and never shared with other tabs.
const KEY_STORAGE = "steel-manager:key";

export function hasApiKey(): boolean {
  return sessionStorage.getItem(KEY_STORAGE) !== null;
}

export function setApiKey(key: string | null): void {
  if (key === null) sessionStorage.removeItem(KEY_STORAGE);
  else sessionStorage.setItem(KEY_STORAGE, key);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  const key = sessionStorage.getItem(KEY_STORAGE);
  if (key !== null) headers.set("steel-api-key", key);
  const response = await fetch(apiUrl(path), { ...init, headers });
  if (response.ok) return (await response.json()) as T;
  const body = (await response.json().catch(() => null)) as {
    message?: unknown;
    code?: string;
  } | null;
  throw new ApiError(
    typeof body?.message === "string"
      ? body.message
      : `Request to ${path} failed with ${response.status}`,
    response.status,
    body?.code,
  );
}

export function getSessions(signal: AbortSignal): Promise<SessionList> {
  return request<SessionList>("/v1/sessions", { signal });
}

export function getLiveDetails(
  id: string,
  signal: AbortSignal,
): Promise<GetSessionLiveDetailsResponse> {
  return request(`/v1/sessions/${encodeURIComponent(id)}/live-details`, { signal });
}

/**
 * Where one session's own pages and sockets are. The session manager gives each session a link
 * such as /s/<id>/<token>. A single steel-browser has them at its root.
 */
export function sessionPath(session: Session): string {
  const { pathname } = new URL(session.debugUrl!, window.location.href);
  return /\/s\/[^/]+\/[^/]+(?=\/v1\/sessions\/debug$)/.exec(pathname)?.[0] ?? "";
}

/** Only the session manager ends a session by itself after `timeout` milliseconds. */
export function createSession(body: CreateSession & { timeout: number }): Promise<Session> {
  return request<Session>("/v1/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function releaseSession(id: string): Promise<ReleaseSession> {
  return request<ReleaseSession>(`/v1/sessions/${encodeURIComponent(id)}/release`, {
    method: "POST",
  });
}

export function revokeAiAccess(id: string): Promise<Session> {
  return request<Session>(`/v1/sessions/${encodeURIComponent(id)}/revoke`, { method: "POST" });
}

/** Only the key that the AI got when it opened the browser works again. */
export function restoreAiAccess(id: string): Promise<Session> {
  return request<Session>(`/v1/sessions/${encodeURIComponent(id)}/restore`, { method: "POST" });
}

const change = (action: string) => (id: string) =>
  request<Session>(`/v1/sessions/${encodeURIComponent(id)}/${action}`, { method: "POST" });

/** The AI waits until it is handed back. */
export const takeControl = change("take");
export const handBack = change("hand-back");
export const answerDialog = (dialog: string, answer: "accept" | "dismiss") =>
  change(`dialogs/${encodeURIComponent(dialog)}/${answer}`);
export const pauseSession = change("pause");
export const resumeSession = change("resume");

export function pauseAll(): Promise<{ paused: number; failed: string[] }> {
  return request("/v1/sessions/pause", { method: "POST" });
}

/** Keeps the browser open for 30 minutes more. */
export function extendSession(id: string): Promise<Session> {
  return request<Session>(`/v1/sessions/${encodeURIComponent(id)}/extend`, { method: "POST" });
}

/** Closes the browsers that have another Chrome than new ones get. */
export function switchChrome(minutes: number): Promise<unknown> {
  return request("/v1/chrome/switch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ minutes }),
  });
}

export function cancelSwitch(): Promise<unknown> {
  return request("/v1/chrome/switch/cancel", { method: "POST" });
}

export async function getRecording(
  sessionId: string,
  after: number,
  signal: AbortSignal,
): Promise<RecordingPage | null> {
  const path = `/v1/sessions/${encodeURIComponent(sessionId)}/recording?after=${after}`;
  try {
    return await request<RecordingPage>(path, { signal });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}
