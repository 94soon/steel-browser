import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { env } from "../env.js";

export const API_TOKEN_HEADER = "x-steel-api-token";

/**
 * True when API_TOKEN is unset or the request carries it. Web pages in the browser can reach this
 * API on localhost and read its answers, cookies of other sites included. They can't know the token.
 */
export function hasApiToken(request: IncomingMessage, token = env.API_TOKEN): boolean {
  if (!token) return true;
  const given = Buffer.from(String(request.headers[API_TOKEN_HEADER] ?? ""));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const apiToken: FastifyPluginAsync<{ token?: string }> = async (fastify, { token }) => {
  fastify.addHook("onRequest", async (request, reply) => {
    // The recorder extension runs inside the browser, so it can't be given the token either.
    if (request.method === "POST" && request.raw.url === "/v1/events") return;
    if (!hasApiToken(request.raw, token)) {
      return reply.code(401).send({ message: `Send the API token in ${API_TOKEN_HEADER}.` });
    }
  });
};

export default fp(apiToken, { name: "api-token" });
