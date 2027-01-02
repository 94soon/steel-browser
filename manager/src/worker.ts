import http from "node:http";
import type { BrowserEndpoints, Endpoint } from "./runners/runner.js";
import { ApiError } from "./errors.js";
import { causeOf } from "./request-log.js";

/** The session as steel-browser describes it. */
export type WorkerSession = Record<string, unknown> & { id: string; status: string };

export async function request(
  endpoint: Endpoint,
  path: string,
  timeoutMs: number,
  init?: RequestInit,
) {
  return fetch(`http://${endpoint.host}:${endpoint.port}${path}`, {
    ...init,
    headers: { ...endpoint.headers, ...init?.headers },
    signal: AbortSignal.any([
      AbortSignal.timeout(timeoutMs),
      ...(init?.signal ? [init.signal] : []),
    ]),
  });
}

export async function isReady({ api }: BrowserEndpoints): Promise<boolean> {
  try {
    return (await request(api, "/v1/health", 3000)).ok;
  } catch {
    return false;
  }
}

export async function createWorkerSession(
  { api }: BrowserEndpoints,
  body: Record<string, unknown>,
): Promise<WorkerSession> {
  const response = await request(api, "/v1/sessions", 60_000, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = (await response.json()) as WorkerSession & { message?: unknown };
  if (response.ok) return result;
  const message = typeof result.message === "string" ? result.message : "Unknown error";
  throw response.status < 500
    ? new ApiError(response.status, "invalid_request", message)
    : new Error(message);
}

export async function currentWorkerSession({ api }: BrowserEndpoints): Promise<WorkerSession> {
  const response = await request(api, "/v1/sessions", 5000);
  const { sessions } = (await response.json()) as { sessions: WorkerSession[] };
  return sessions[0]!;
}

/** An error that a page caused. steel-browser has already taken secrets out of it. */
export interface PageError {
  kind: "console" | "exception" | "crash" | "request";
  timestamp: string;
  count: number;
  message: string;
  page?: string;
  method?: string;
  url?: string;
}

/** The newest errors first. */
export async function recentErrors(
  { api }: BrowserEndpoints,
  limit: number,
): Promise<{ errors: PageError[]; total: number }> {
  let response: Response;
  try {
    response = await request(api, `/v1/logs/errors?limit=${limit}`, 10_000);
    if (response.ok) return (await response.json()) as { errors: PageError[]; total: number };
  } catch (error) {
    const text = "The browser did not answer. Try again.";
    throw new ApiError(502, "browser_unreachable", text, causeOf(error));
  }
  if (response.status === 404) {
    throw new ApiError(
      501,
      "not_supported",
      "This browser was opened before the server could read errors. A new browser can do it.",
    );
  }
  throw new ApiError(
    502,
    "browser_error",
    "The browser could not read its errors. Try again.",
    `HTTP ${response.status}`,
  );
}

export interface ChromeProcess {
  id: string;
  /** Such as 156.0.8078.159. */
  version?: string;
}

/**
 * Identifies the running Chrome process. steel-browser starts a blank Chrome when the old one
 * exits and still reports the session as live, so this ID is the only sign that it happened.
 */
export async function chromeProcess({ cdp }: BrowserEndpoints): Promise<ChromeProcess> {
  // DevTools refuses host names other than localhost, and fetch can't set the Host header.
  return new Promise((resolve, reject) => {
    const request = http.get(
      { ...cdp, path: "/json/version", headers: { host: "localhost" }, timeout: 5000 },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (text += chunk));
        response.on("error", reject);
        response.on("end", () => {
          try {
            const { webSocketDebuggerUrl, Browser } = JSON.parse(text);
            resolve({
              id: new URL(webSocketDebuggerUrl).pathname,
              version: /^\w+\/([\d.]+)$/.exec(Browser)?.[1],
            });
          } catch {
            reject(new Error(`Chrome DevTools answered with status ${response.statusCode}`));
          }
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("Chrome DevTools did not answer")));
    request.on("error", reject);
  });
}

/** "anyone" when neither was ever said, as in a browser that a person opened. */
export type Holder = "anyone" | "ai" | "person";

export type NeedsPerson = "bot_check" | "qr" | "phone_approval" | "code" | "sign_in";

/** A site that the browser could not reach because something keeps it from it. */
export interface SiteWarning {
  at: string;
  count: number;
  site: string;
  reason: "malicious" | "private_network";
}

/** A question of the page, such as confirm(), that holds up everything until it is answered. */
export interface PageDialog {
  id: string;
  target: string;
  type: string;
  message: string;
}

export interface ControlState {
  holder: Holder;
  /** A step of the AI, or a download, that has not finished. */
  working: boolean;
  downloading: boolean;
  /** What the page needs from a person, as far as the AI's last look showed. */
  needs?: NeedsPerson | null;
  /** Only while a person has control. */
  dialog?: PageDialog;
  /** The newest first. */
  warnings?: SiteWarning[];
}

/** Where what a person types would go. */
export interface Focus {
  /** The site of the field, which can be in a frame of another site's page. */
  origin: string;
  pageOrigin: string;
  editable: boolean;
  password: boolean;
  /** Whether both are encrypted websites. */
  safe: boolean;
}

export const notInControl = () =>
  new ApiError(409, "not_in_control", "Take control of the browser first.");

/** Undefined when the browser was opened before it knew who controls it. */
async function controlRequest<Result>(
  { api }: BrowserEndpoints,
  path: string,
  body?: object,
): Promise<Result | undefined> {
  let response: Response;
  try {
    response = await request(api, `/v1/control${path}`, 15_000, {
      ...(body && {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    if (response.ok) return (await response.json()) as Result;
  } catch {
    throw new ApiError(502, "browser_unreachable", "The browser did not answer. Try again.");
  }
  if (response.status === 404) return undefined;
  // What a person typed may be in the request, so nothing of it is repeated.
  throw response.status === 409
    ? notInControl()
    : new ApiError(502, "browser_error", "The browser could not do that. Try again.");
}

export const controlState = (endpoints: BrowserEndpoints) =>
  controlRequest<ControlState>(endpoints, "");

/** The AI then has to read the page again before it changes anything. */
export const notePause = (endpoints: BrowserEndpoints) =>
  controlRequest<ControlState>(endpoints, "", { change: "paused" });

export const setHolder = (endpoints: BrowserEndpoints, holder: Holder) =>
  controlRequest<ControlState>(endpoints, "", { holder });

export const focusOf = (endpoints: BrowserEndpoints, target: string) =>
  controlRequest<Focus>(endpoints, `/focus?target=${encodeURIComponent(target)}`);

/** Not done when it stopped, such as before typing into another site than confirmed. */
export async function sendInput(
  endpoints: BrowserEndpoints,
  input: object,
): Promise<{ done: boolean; dialog?: PageDialog }> {
  const result = await controlRequest<{ done: boolean; dialog?: PageDialog }>(
    endpoints,
    "/input",
    input,
  );
  return result ?? { done: false };
}
