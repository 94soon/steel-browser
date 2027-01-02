import { readFile, readdir } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { extname } from "node:path";
import type { Duplex } from "node:stream";
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { Actor, Authenticator, Principal } from "./auth.js";
import type { ChromeWatch } from "./chrome-watch.js";
import { z } from "zod";
import { ApiError, notFound } from "./errors.js";
import { proxyRequest, proxyUpgrade, refuseUpgrade } from "./proxy.js";
import { logFailures, newRequestId } from "./request-log.js";
import { shuttingDown } from "./session-errors.js";
import type { SessionManager } from "./sessions.js";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal;
  }
}

const MAX_CREATE_BODY = 100 * 1024 * 1024;
/** The built dashboard from the repository's ui folder. */
const DASHBOARD_DIR = new URL("../../ui/dist/", import.meta.url);
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
// Replays show recorded pages, which bring their own styles, images and fonts. Scripts never run.
const DASHBOARD_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https:",
  "connect-src 'self'",
  "frame-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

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
  chrome?: ChromeWatch;
  loggerInstance?: FastifyBaseLogger;
  dashboardDir?: URL;
}

const switchSchema = z.object({ minutes: z.number().min(0).max(60).default(5) });

const LINK: Actor = { via: "link" };
const actor = ({ app }: Principal): Actor => ({ via: "api", ...(app && { app }) });

/** Passes a request's number on, and notes why the browser could not be reached. */
const logged = (request: FastifyRequest) => ({
  requestId: request.id,
  onFailure: (reason: string) => {
    request.failure = { code: "browser_unreachable", reason };
  },
});

function splitUrl(url: string): { path: string; query: string } {
  const index = url.indexOf("?");
  return index < 0
    ? { path: url, query: "" }
    : { path: url.slice(0, index), query: url.slice(index) };
}

export async function buildApp({
  sessions,
  authenticate,
  chrome,
  loggerInstance,
  dashboardDir = DASHBOARD_DIR,
}: AppOptions) {
  const app = Fastify({
    ...(loggerInstance ? { loggerInstance } : { logger: false }),
    // Session links hold a token, so only failures are logged, without their address.
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: newRequestId,
    bodyLimit: MAX_CREATE_BODY,
    forceCloseConnections: true,
  });
  logFailures(app);

  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) request.log.error({ err: error }, "Request failed");
    request.failure = {
      code: error.code,
      reason: error instanceof ApiError ? error.reason : undefined,
    };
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
  await registerDashboard(app, dashboardDir);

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
      if (sessions.isClosing && request.method !== "GET") throw shuttingDown();
    });

    api.post("/v1/sessions", async (request) =>
      sessions.describe(
        await sessions.create(request.principal, request.body, actor(request.principal)),
      ),
    );
    api.get("/v1/sessions", async (request) => ({
      sessions: sessions.list(request.principal).map((session) => sessions.describe(session)),
      maxSessions: sessions.maxSessions,
      serverStartedAt: sessions.startedAt,
      chrome: chrome?.versions,
    }));
    api.get<{ Params: { id: string } }>("/v1/sessions/:id", async (request) =>
      sessions.describe(sessions.get(request.principal, request.params.id)),
    );

    // Closes the browsers with another Chrome than new ones get, after some minutes or at once.
    api.post("/v1/chrome/switch", async (request) => {
      const parsed = switchSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new ApiError(400, "invalid_request", "minutes: Send a number from 0 to 60.");
      }
      const version = await chrome?.installed();
      if (!version) {
        throw new ApiError(503, "chrome_unknown", "Can't tell which Chrome new browsers get.");
      }
      const { principal } = request;
      const delayMs = parsed.data.minutes * 60_000;
      const count = sessions.closeOtherChromes(principal, version, delayMs, actor(principal));
      return { success: true, count };
    });

    await api.register(async (bodyless) => {
      // These need no body, and some clients send an empty one marked as JSON.
      ignoreBodies(bodyless);
      bodyless.post<{ Params: { id: string } }>("/v1/sessions/:id/release", async (request) => {
        const session = sessions.get(request.principal, request.params.id);
        await sessions.release(session, actor(request.principal));
        return { success: true, ...sessions.describe(session) };
      });
      // Takes the browser away from the AI that opened it. The person can go on using it.
      bodyless.post<{ Params: { id: string } }>("/v1/sessions/:id/revoke", async (request) => {
        const session = sessions.get(request.principal, request.params.id);
        await sessions.revokeControl(session);
        return { success: true, ...sessions.describe(session) };
      });
      bodyless.post<{ Params: { id: string } }>("/v1/sessions/:id/restore", async (request) => {
        const session = sessions.get(request.principal, request.params.id);
        await sessions.restoreControl(session, actor(request.principal));
        return { success: true, ...sessions.describe(session) };
      });
      // The AI waits while the person uses the browser.
      bodyless.post<{ Params: { id: string } }>("/v1/sessions/:id/take", async (request) => {
        const session = sessions.get(request.principal, request.params.id);
        await sessions.takeControl(session, actor(request.principal));
        return { success: true, ...sessions.describe(session) };
      });
      bodyless.post<{ Params: { id: string } }>("/v1/sessions/:id/hand-back", async (request) => {
        const session = sessions.get(request.principal, request.params.id);
        await sessions.handBack(session, actor(request.principal));
        return { success: true, ...sessions.describe(session) };
      });
      // Answers what the page asks, such as with confirm(), while the person uses the browser.
      for (const [path, accept] of [
        ["accept", true],
        ["dismiss", false],
      ] as const) {
        bodyless.post<{ Params: { id: string; dialog: string } }>(
          `/v1/sessions/:id/dialogs/:dialog/${path}`,
          async (request) => {
            const session = sessions.get(request.principal, request.params.id);
            const target = sessions.controlOf(session).dialog?.target;
            const event = { type: "dialog", id: request.params.dialog, accept };
            const input = { target, events: [event] };
            if (target) await sessions.input(session, input, actor(request.principal));
            return { success: true, ...sessions.describe(session) };
          },
        );
      }
      bodyless.post<{ Params: { id: string } }>("/v1/sessions/:id/pause", async (request) => {
        const session = sessions.get(request.principal, request.params.id);
        await sessions.pause(session, "person");
        return { success: true, ...sessions.describe(session) };
      });
      bodyless.post<{ Params: { id: string } }>("/v1/sessions/:id/resume", async (request) => {
        const session = sessions.get(request.principal, request.params.id);
        await sessions.wake(session, actor(request.principal));
        return { success: true, ...sessions.describe(session) };
      });
      // Only a person can let these go on again.
      bodyless.post("/v1/sessions/pause", async (request) => {
        const open = sessions.list(request.principal).filter(({ status }) => status === "live");
        const results = await Promise.allSettled(
          open.map((session) => sessions.pause(session, "person")),
        );
        const failed = open.filter((_session, index) => results[index]!.status === "rejected");
        return {
          success: failed.length === 0,
          paused: open.length - failed.length,
          failed: failed.map(({ id }) => id),
        };
      });
      bodyless.post<{ Params: { id: string } }>("/v1/sessions/:id/extend", async (request) => {
        const session = sessions.get(request.principal, request.params.id);
        sessions.extend(session, actor(request.principal));
        return { success: true, ...sessions.describe(session) };
      });
      bodyless.post("/v1/chrome/switch/cancel", async (request) => {
        sessions.keepOtherChromes(request.principal, actor(request.principal));
        return { success: true };
      });
      bodyless.post("/v1/sessions/release", async (request) => {
        const released = await sessions.releaseAll(request.principal, actor(request.principal));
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
        let endpoints;
        if (request.method === "GET") {
          // The dashboard reads in the background, so reading doesn't keep a browser open.
          endpoints = sessions.liveEndpoints(session);
        } else {
          const work = sessions.beginWork(session, actor(request.principal));
          endpoints = work.endpoints;
          reply.raw.once("close", work.done);
        }
        reply.hijack();
        proxyRequest(
          request.raw,
          reply.raw,
          endpoints.api,
          `/${rest.join("/")}${query}`,
          logged(request),
        );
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
      // Chrome DevTools can't start in a sandbox. The dashboard opens it in its own tab, which
      // doesn't share its session storage, and the dashboard's own frames are always sandboxed.
      const target = rest.slice("/cdp".length) + query;
      proxyRequest(request.raw, reply.raw, cdp, target, {
        ...logged(request),
        sandbox: false,
      });
    } else if (LINK_PAGES.includes(rest)) {
      reply.hijack();
      proxyRequest(request.raw, reply.raw, target, rest + query, logged(request));
    } else {
      throw notFound();
    }
  });

  // The HTTP server waits for these when it closes, but doesn't close them.
  const sockets = new Set<Duplex>();
  app.addHook("preClose", async () => {
    for (const socket of sockets) socket.destroy();
  });
  app.server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    const refused = (status: number, reason: string, sessionId?: string) =>
      app.log.info({ route: "WebSocket", status, reason, sessionId }, "Request refused");
    try {
      if (sessions.isClosing) throw shuttingDown();
      const { path, query } = splitUrl(request.url ?? "");
      const [, prefix, id, token, ...segments] = path.split("/");
      if (prefix !== "s" || !id || !token) throw notFound();
      const session = sessions.byLink(id, token);
      const { api: target, cdp } = sessions.liveEndpoints(session);
      const onUse = () => sessions.touch(session, LINK);
      socket.on("close", sessions.addSocket(session, socket));
      const onFailure = (cause: string) => refused(502, cause, session.id);
      const rest = `/${segments.join("/")}`;
      if (rest.startsWith("/cdp/")) {
        proxyUpgrade(
          request,
          socket,
          head,
          cdp,
          rest.slice("/cdp".length) + query,
          onUse,
          onFailure,
        );
      } else if (LINK_SOCKETS.test(rest)) {
        proxyUpgrade(request, socket, head, target, rest + query, onUse, onFailure);
      } else {
        throw notFound();
      }
    } catch (error) {
      if (!(error instanceof ApiError)) app.log.error({ err: error }, "Upgrade failed");
      else refused(error.statusCode, error.code);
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

async function registerDashboard(app: FastifyInstance, dir: URL): Promise<void> {
  const names = await readdir(dir, { recursive: true }).catch(() => []);
  const files = names.filter((name) => extname(name) in CONTENT_TYPES);
  if (!files.includes("index.html")) {
    app.log.warn("The dashboard is not built. Run: npm run build:manager -w ui");
    return;
  }
  for (const name of files) {
    const content = await readFile(new URL(name, dir));
    app.get(name === "index.html" ? "/" : `/${name}`, async (_request, reply) =>
      reply
        .headers({
          "content-type": CONTENT_TYPES[extname(name)],
          "content-security-policy": DASHBOARD_POLICY,
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          // The names of built files change with their content.
          "cache-control": name.startsWith("assets/")
            ? "public, max-age=31536000, immutable"
            : "no-cache",
        })
        .send(content),
    );
  }
}
