import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import { causeOf, REQUEST_ID_HEADER } from "./request-log.js";
import type { Endpoint } from "./runners/runner.js";

const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
// The browser container must never see the manager's credentials.
const PRIVATE_REQUEST_HEADERS = ["authorization", "cookie", "steel-api-key", "origin", "referer"];

function without(headers: IncomingHttpHeaders, names: string[]): IncomingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name)));
}

function requestHeaders(request: IncomingMessage, target: Endpoint): IncomingHttpHeaders {
  return {
    ...without(request.headers, [...HOP_BY_HOP, ...PRIVATE_REQUEST_HEADERS]),
    // Chrome's DevTools refuses any host name except localhost.
    host: "localhost",
    ...target.headers,
  };
}

interface ProxyOptions {
  sandbox?: boolean;
  requestId?: string;
  /** Called with the cause, when the browser can't be reached. */
  onFailure?: (cause: string) => void;
}

/** Forwards a request whose body has not been read yet. */
export function proxyRequest(
  request: IncomingMessage,
  response: ServerResponse,
  target: Endpoint,
  path: string,
  { sandbox = true, requestId, onFailure }: ProxyOptions = {},
): void {
  const upstream = http.request(
    {
      ...target,
      method: request.method,
      path,
      headers: {
        ...requestHeaders(request, target),
        ...(requestId && { [REQUEST_ID_HEADER]: requestId }),
      },
    },
    (answer) => {
      const headers = Object.fromEntries(
        Object.entries(without(answer.headers, [...HOP_BY_HOP, "set-cookie"])).filter(
          ([name]) => !name.startsWith("access-control-"),
        ),
      );
      response.writeHead(answer.statusCode ?? 502, {
        ...headers,
        // Session pages are shown on the manager's own address. The sandbox gives them a
        // separate origin, so a page from a browser container can't act as the dashboard.
        ...(sandbox && {
          "content-security-policy":
            "sandbox allow-scripts allow-forms allow-popups allow-downloads",
        }),
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      answer.on("error", () => response.destroy());
      answer.pipe(response);
    },
  );
  upstream.on("error", (error) => {
    // Otherwise the caller left, and that ended it.
    if (!response.destroyed) onFailure?.(causeOf(error));
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(502, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        success: false,
        code: "browser_unreachable",
        message: "The session's browser did not answer.",
      }),
    );
  });
  response.on("close", () => upstream.destroy());
  request.pipe(upstream);
}

export function refuseUpgrade(socket: Duplex, status: number): void {
  if (socket.writable) {
    socket.end(
      `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? "Error"}\r\n` +
        "Content-Length: 0\r\nConnection: close\r\n\r\n",
      () => socket.destroy(),
    );
  } else {
    socket.destroy();
  }
}

/** Pongs and the like are sent by themselves, so only text and binary frames show that it's used. */
const isControlFrame = (chunk: Buffer) => ((chunk[0] ?? 0) & 0x0f) >= 8;

/**
 * Forwards a WebSocket. Both sides close together. Calls `onUse` when the client sends something.
 * It looks at the start of each chunk only, which is enough to tell a busy client from a silent one.
 */
export function proxyUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  target: Endpoint,
  path: string,
  onUse: () => void,
  onFailure?: (cause: string) => void,
): void {
  const upstream = http.request({
    ...target,
    path,
    headers: { ...requestHeaders(request, target), connection: "Upgrade", upgrade: "websocket" },
  });
  socket.on("close", () => upstream.destroy());
  upstream.on("error", (error) => {
    if (!socket.destroyed) onFailure?.(causeOf(error));
    refuseUpgrade(socket, 502);
  });
  upstream.on("response", (answer) => {
    onFailure?.(`HTTP ${answer.statusCode}`);
    answer.resume();
    refuseUpgrade(socket, 502);
  });
  upstream.on("upgrade", (answer, upstreamSocket, upstreamHead) => {
    const lines = [`HTTP/1.1 101 ${answer.statusMessage}`];
    for (let i = 0; i < answer.rawHeaders.length; i += 2) {
      lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
    }
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) upstreamSocket.write(head);
    upstreamSocket.setNoDelay(true);
    upstreamSocket.on("error", () => socket.destroy());
    upstreamSocket.on("close", () => socket.destroy());
    socket.on("close", () => upstreamSocket.destroy());
    socket.on("data", (chunk: Buffer) => {
      if (!isControlFrame(chunk)) onUse();
    });
    upstreamSocket.pipe(socket).pipe(upstreamSocket);
  });
  upstream.end();
}
