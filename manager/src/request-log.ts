import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

declare module "fastify" {
  interface FastifyRequest {
    /** Why it failed, for the log. Never what the caller sent, unless it is checked first. */
    failure?: Record<string, string | undefined>;
  }
}

/** Sent to the browser's container too, so that both logs can be matched. */
export const REQUEST_ID_HEADER = "x-request-id";
export const newRequestId = () => randomUUID();

/**
 * Logs each request that was refused or failed. Addresses hold tokens and codes, so it names the
 * route and never the address itself.
 */
export function logFailures(app: FastifyInstance): void {
  app.decorateRequest("failure", undefined);
  app.addHook("onResponse", async (request, reply) => {
    const status = reply.raw.statusCode;
    if (status < 400) return;
    const entry = {
      method: request.method,
      route: request.routeOptions.url ?? "unknown",
      status,
      ms: Math.round(reply.elapsedTime),
      ...request.failure,
    };
    if (status >= 500) request.log.warn(entry, "Request failed");
    else request.log.info(entry, "Request refused");
  });
}

/** What went wrong with a connection, such as ECONNREFUSED or TimeoutError. Never its message. */
export function causeOf(error: unknown): string {
  const { cause, code, name } = error as {
    cause?: { code?: string };
    code?: unknown;
    name?: string;
  };
  return cause?.code ?? (typeof code === "string" ? code : undefined) ?? name ?? "unknown";
}
