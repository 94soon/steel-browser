import type { IncomingHttpHeaders } from "node:http";
import {
  createMcpHandler,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { Authenticator, Principal } from "../auth.js";
import { logFailures, newRequestId } from "../request-log.js";
import { approvalPage } from "./approval-page.js";
import { OAuthError, type OAuthServer } from "./oauth.js";
import type { BrowserTools } from "./tools.js";

const MCP_PATH = "/mcp";
const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
const MAX_WRONG_KEYS_PER_MINUTE = 10;

interface McpAppOptions {
  tools: BrowserTools;
  oauth: OAuthServer;
  /** Checks the API key, both in the Authorization header and on the approval page. */
  authenticate: Authenticator;
  /** The address clients use. Left out, it is taken from each request. */
  publicUrl?: string;
  loggerInstance?: FastifyBaseLogger;
}

type Fields = Record<string, string | undefined>;

/** Takes the first value of each field, so a repeated one can't mean two things. */
function fields(params: URLSearchParams): Fields {
  return Object.fromEntries([...params.keys()].map((name) => [name, params.get(name)!]));
}

/** The name of an MCP method in a request. Anything else in its place stays out of the log. */
function mcpMethod(body: unknown): string | undefined {
  const method = (body as { method?: unknown } | null)?.method;
  return typeof method === "string" && /^[a-z]+(\/[a-zA-Z]+){0,3}$/.test(method)
    ? method.slice(0, 60)
    : undefined;
}

/**
 * The only part that may be open to the internet, so it listens on a port of its own. The
 * dashboard, the session API and the session links are not reachable through it.
 */
export async function buildMcpApp(options: McpAppOptions) {
  const { tools, oauth, authenticate, publicUrl, loggerInstance } = options;
  const app = Fastify({
    ...(loggerInstance ? { loggerInstance } : { logger: false }),
    // Sign-in requests hold codes, so only failures are logged, without their address.
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: newRequestId,
    bodyLimit: 1024 * 1024,
    // For sending a request, not for its answer. Strangers could hold connections open otherwise.
    requestTimeout: 30_000,
    forceCloseConnections: true,
  });
  logFailures(app);
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => done(null, fields(new URLSearchParams(body as string))),
  );

  app.setErrorHandler<FastifyError | OAuthError>((error, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) request.log.error({ err: error }, "Request failed");
    request.failure = { code: error.code };
    return reply.code(status).send({
      error:
        error instanceof OAuthError
          ? error.code
          : status < 500
          ? "invalid_request"
          : "server_error",
      error_description: status < 500 ? error.message : "Something went wrong.",
    });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "not_found" }));

  /**
   * A temporary tunnel gets a new address each time, so by default the address is the one the
   * client used. Tokens name it, and are refused at any other address.
   */
  const origin = (headers: IncomingHttpHeaders): string => {
    if (publicUrl) return publicUrl;
    const host = headers.host ?? "";
    if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host)) {
      throw new OAuthError("invalid_request", "The Host header is not valid.");
    }
    // Tunnels take HTTPS outside and pass on HTTP. Plain HTTP is only right on this computer.
    const local = /^(localhost|127\.0\.0\.1)(:|$)/i.test(host);
    return `${local ? "http" : "https"}://${host.toLowerCase()}`;
  };
  const resource = (request: FastifyRequest) => origin(request.headers) + MCP_PATH;

  const identify = async (request: FastifyRequest): Promise<Principal | null> => {
    const token = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1];
    return (
      (token && oauth.verify(token, resource(request))) || (await authenticate(request.headers))
    );
  };

  app.get("/health", async () => ({ status: "ok" }));

  // Clients look under the path of the MCP address first, then at the root.
  for (const path of [RESOURCE_METADATA_PATH, RESOURCE_METADATA_PATH + MCP_PATH]) {
    app.get(path, async (request) => ({
      resource: resource(request),
      authorization_servers: [origin(request.headers)],
      bearer_methods_supported: ["header"],
      resource_name: "Remote browser",
    }));
  }
  app.get("/.well-known/oauth-authorization-server", async (request) =>
    oauth.metadata(origin(request.headers)),
  );
  app.post("/oauth/register", async (request, reply) =>
    reply.code(201).header("cache-control", "no-store").send(oauth.register(request.body)),
  );
  app.post("/oauth/token", async (request, reply) =>
    reply
      .header("cache-control", "no-store")
      .send(oauth.token((request.body ?? {}) as Fields, resource(request))),
  );

  const showApproval = (
    request: FastifyRequest,
    reply: FastifyReply,
    query: Fields,
    problem?: "wrong" | "slow",
  ) => {
    const authorization = oauth.parseAuthorization(query, resource(request));
    const { html, csp } = approvalPage(
      authorization,
      query,
      request.headers["accept-language"],
      problem,
    );
    return reply
      .code(problem === "slow" ? 429 : problem ? 401 : 200)
      .headers({
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": csp,
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      })
      .send(html);
  };
  app.get("/oauth/authorize", async (request, reply) =>
    showApproval(request, reply, fields(new URL(request.url, "http://localhost").searchParams)),
  );

  let wrongKeys: number[] = [];
  app.post("/oauth/authorize", async (request, reply) => {
    const { api_key: key = "", decision, ...query } = (request.body ?? {}) as Fields;
    const authorization = oauth.parseAuthorization(query, resource(request));
    const issuer = origin(request.headers);
    if (decision === "deny") return reply.redirect(oauth.deny(authorization, issuer), 303);
    wrongKeys = wrongKeys.filter((time) => Date.now() - time < 60_000);
    if (wrongKeys.length >= MAX_WRONG_KEYS_PER_MINUTE) {
      return showApproval(request, reply, query, "slow");
    }
    const principal = await authenticate({ "steel-api-key": key.trim() });
    if (!principal) {
      wrongKeys.push(Date.now());
      return showApproval(request, reply, query, "wrong");
    }
    request.log.info({ client: authorization.clientName }, "Approved an MCP client");
    return reply.redirect(oauth.approve(authorization, principal, issuer), 303);
  });

  // Plain JSON answers, because Cloudflare's temporary tunnels don't carry event streams. Only a
  // subscription is a stream, and nothing depends on it: the list of tools doesn't change.
  const onerror = (error: Error) => app.log.warn({ err: error }, "MCP request failed");
  const serve = async (
    request: Request,
    requestId: string,
    principal: Principal,
    parsedBody: unknown,
    clientLeft: AbortSignal,
  ) => {
    if (await isLegacyRequest(request, parsedBody)) {
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const server = tools.createServer(principal, requestId);
      await server.connect(transport);
      try {
        return await transport.handleRequest(request, { parsedBody });
      } finally {
        await server.close();
      }
    }
    const handler = createMcpHandler(() => tools.createServer(principal, requestId), {
      legacy: "reject",
      responseMode: "json",
      onerror,
    });
    const isSubscription =
      (parsedBody as { method?: unknown } | null)?.method === "subscriptions/listen";
    if (isSubscription && tools.closing.aborted) return new Response(null, { status: 503 });
    const answer = await handler.fetch(request, { parsedBody });
    if (isSubscription) {
      // It stays open until someone ends it, so it would hold up the replacement of this server.
      const end = () => void handler.close();
      if (tools.closing.aborted) end();
      else tools.closing.addEventListener("abort", end, { once: true, signal: clientLeft });
    }
    return answer;
  };

  app.route({
    // There are no server-sent messages and no MCP sessions, so GET and DELETE have no use.
    method: ["GET", "POST", "DELETE"],
    url: MCP_PATH,
    handler: async (request, reply) => {
      const principal = await identify(request);
      if (!principal) {
        const metadata = origin(request.headers) + RESOURCE_METADATA_PATH + MCP_PATH;
        return reply
          .code(401)
          .header("www-authenticate", `Bearer resource_metadata="${metadata}"`)
          .send({ error: "unauthorized", error_description: "Sign in, or send the API key." });
      }
      if (request.method !== "POST") {
        return reply.code(405).header("allow", "POST").send({ error: "method_not_allowed" });
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string" && name !== "content-length") headers.set(name, value);
      }
      const clientLeft = new AbortController();
      reply.raw.once("close", () => clientLeft.abort());
      const answer = await serve(
        new Request(resource(request), {
          method: "POST",
          headers,
          body: JSON.stringify(request.body),
        }),
        request.id,
        principal,
        request.body,
        clientLeft.signal,
      );
      // A method that this server doesn't have gets a 404 in newer versions of the protocol.
      if (answer.status >= 400) request.failure = { mcpMethod: mcpMethod(request.body) };
      const streamed = answer.headers.get("content-type")?.startsWith("text/event-stream");
      return reply
        .code(answer.status)
        .headers(Object.fromEntries(answer.headers))
        .send(streamed ? answer.body : Buffer.from(await answer.arrayBuffer()));
    },
  });

  return app;
}
