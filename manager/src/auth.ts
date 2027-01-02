import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

/** Who is calling. Every session belongs to one owner, and only that owner can reach it. */
export interface Principal {
  ownerId: string;
  /** The name of the app that signed in, as the app itself gave it. */
  app?: string;
}

/** Who did something, as far as the server can tell. Kept for the record, never checked. */
export interface Actor {
  /** An AI app, the dashboard or a program with the API key, or a session link. */
  via: "mcp" | "api" | "link";
  app?: string;
}

/** Turns a request into a caller. Another sign-in method is added by implementing this. */
export type Authenticator = (headers: IncomingHttpHeaders) => Promise<Principal | null>;

export function safeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function apiKeyAuthenticator(apiKey: string, ownerId = "local"): Authenticator {
  return async (headers) => {
    const header = headers["steel-api-key"];
    const given =
      typeof header === "string" ? header : /^Bearer (.+)$/i.exec(headers.authorization ?? "")?.[1];
    return given && safeEqual(given, apiKey) ? { ownerId } : null;
  };
}
