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
