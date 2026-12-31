import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { Authenticator, Principal } from "./auth.js";
import { ApiError, notFound } from "./errors.js";
import { proxyRequest, proxyUpgrade, refuseUpgrade } from "./proxy.js";
import type { SessionManager } from "./sessions.js";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal;
  }
}

const MAX_CREATE_BODY = 100 * 1024 * 1024;
const PUBLIC_DIR = new URL("../public/", import.meta.url);

// steel-browser calls these on "the current session". Here they go under a session's ID.
const CURRENT_SESSION_ACTIONS = new Set(["scrape", "screenshot", "pdf"]);
const SESSION_RESOURCES = new Set([
  "commands",
  "context",
  "files",
  "files.zip",
  "live-details",
  "recording",
]);

// A session link can watch and control that browser, but not create or end sessions.
const LINK_PAGES = ["/v1/sessions/debug", "/v1/devtools/inspector.html"];
const LINK_SOCKETS = /^\/(v1\/sessions\/(cast|logs|pageId|recording))?$/;

interface AppOptions {
  sessions: SessionManager;
  authenticate: Authenticator;
  loggerInstance?: FastifyBaseLogger;
}

function splitUrl(url: string): { path: string; query: string } {
  const index = url.indexOf("?");
  return index < 0
    ? { path: url, query: "" }
    : { path: url.slice(0, index), query: url.slice(index) };
}

export async function buildApp({ sessions, authenticate, loggerInstance }: AppOptions) {
  const app = Fastify({
    ...(loggerInstance ? { loggerInstance } : { logger: false }),
    // Session links hold a token, so requests are not logged.
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: MAX_CREATE_BODY,
    forceCloseConnections: true,
  });

  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) request.log.error({ err: error }, "Request failed");
    const known = error instanceof ApiError || status < 500;
    return reply.code(status).send({
      success: false,
      code: error.code ?? "internal_error",
      message: known ? error.message : "Something went wrong. See the manager's log.",
    });
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ success: false, code: "not_found", message: "Not found." }),
  );

  app.get("/health", async () => ({ status: "ok" }));
  await registerDashboard(app);

  await app.register(async (api) => {
    api.decorateRequest("principal");
    api.addHook("onRequest", async (request) => {
      const principal = await authenticate(request.headers);
      if (!principal) {
        throw new ApiError(
          401,
          "unauthorized",
          "Send the API key in the steel-api-key header, or as a Bearer token.",
        );
      }
      request.principal = principal;
    });

    api.post("/v1/sessions", async (request) =>
      sessions.describe(await sessions.create(request.principal, request.body)),
    );
    api.get("/v1/sessions", async (request) => ({
      sessions: sessions.list(request.principal).map((session) => sessions.describe(session)),
      maxSessions: sessions.maxSessions,
    }));
    api.get<{ Params: { id: string } }>("/v1/sessions/:id", async (request) =>
      sessions.describe(sessions.get(request.principal, request.params.id)),
    );

    await api.register(async (bodyless) => {
      // These need no body, and some clients send an empty one marked as JSON.
      ignoreBodies(bodyless);
      bodyless.post<{ Params: { id: string } }>("/v1/sessions/:id/release", async (request) => ({
        success: true,
        ...sessions.describe(await sessions.release(request.principal, request.params.id)),
      }));
      bodyless.post("/v1/sessions/release", async (request) => {
        const released = await sessions.releaseAll(request.principal);
        return {
          success: true,
          message: `Released ${released.length} session(s).`,
          sessions: released.map((session) => sessions.describe(session)),
        };
      });

      const forward = async (
        request: FastifyRequest<{ Params: { id: string } }>,
        reply: FastifyReply,
      ) => {
        const session = sessions.get(request.principal, request.params.id);
        const { path, query } = splitUrl(request.raw.url!);
        const rest = path.split("/").slice(4);
        const resource = rest[0] ?? "";
        if (rest.length === 1 && CURRENT_SESSION_ACTIONS.has(resource)) {
          rest.unshift("v1", "sessions");
        } else if (SESSION_RESOURCES.has(resource)) {
          rest.unshift("v1", "sessions", session.id);
        } else {
          throw new ApiError(404, "not_found", "Not found.");
        }
        const { api: target } = sessions.liveEndpoints(session);
        reply.hijack();
        proxyRequest(request.raw, reply.raw, target, `/${rest.join("/")}${query}`);
      };
      bodyless.all("/v1/sessions/:id/*", forward);
    });
  });

  app.get<{ Params: { id: string; token: string } }>("/s/:id/:token/*", async (request, reply) => {
    const session = sessions.byLink(request.params.id, request.params.token);
    const { path, query } = splitUrl(request.raw.url!);
    const rest = `/${path.split("/").slice(4).join("/")}`;
    const { api: target, cdp } = sessions.liveEndpoints(session);
    if (rest === "/") {
      return reply.header("referrer-policy", "no-referrer").redirect(`./v1/sessions/debug${query}`);
    }
    if (rest.startsWith("/cdp/")) {
      reply.hijack();
      // Chrome DevTools can't start in a sandbox. It opens in its own tab, which doesn't share
      // the dashboard's session storage, and the dashboard's own frames are always sandboxed.
      const target = rest.slice("/cdp".length) + query;
      proxyRequest(request.raw, reply.raw, cdp, target, { sandbox: false });
    } else if (LINK_PAGES.includes(rest)) {
      reply.hijack();
      proxyRequest(request.raw, reply.raw, target, rest + query);
    } else {
      throw notFound();
    }
  });

  app.server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    try {
      const { path, query } = splitUrl(request.url ?? "");
      const [, prefix, id, token, ...segments] = path.split("/");
      if (prefix !== "s" || !id || !token) throw notFound();
      const { api: target, cdp } = sessions.liveEndpoints(sessions.byLink(id, token));
      const rest = `/${segments.join("/")}`;
      if (rest.startsWith("/cdp/")) {
        proxyUpgrade(request, socket, head, cdp, rest.slice("/cdp".length) + query);
      } else if (LINK_SOCKETS.test(rest)) {
        proxyUpgrade(request, socket, head, target, rest + query);
      } else {
        throw notFound();
      }
    } catch (error) {
      if (!(error instanceof ApiError)) app.log.error({ err: error }, "Upgrade failed");
      refuseUpgrade(socket, error instanceof ApiError ? error.statusCode : 500);
    }
  });

  return app;
}

/** Leaves request bodies unread, so that they can be passed on as they are. */
function ignoreBodies(app: FastifyInstance): void {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", (_request, _payload, done) => done(null));
}

async function registerDashboard(app: FastifyInstance): Promise<void> {
  const files = [
    { path: "/", file: "index.html", type: "text/html; charset=utf-8" },
    { path: "/dashboard.js", file: "dashboard.js", type: "text/javascript; charset=utf-8" },
    { path: "/dashboard.css", file: "dashboard.css", type: "text/css; charset=utf-8" },
  ];
  for (const { path, file, type } of files) {
    const content = await readFile(new URL(file, PUBLIC_DIR));
    app.get(path, async (_request, reply) =>
      reply
        .headers({
          "content-type": type,
          "content-security-policy":
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
            "frame-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "cache-control": "no-cache",
        })
        .send(content),
    );
  }
}
