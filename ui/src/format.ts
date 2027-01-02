import { ApiError, type Actor, type Session, type Warning } from "./api";

export type Tone = "neutral" | "red" | "yellow" | "blue";

export type LogKind =
  | "console"
  | "request"
  | "response"
  | "navigation"
  | "error"
  | "failed"
  | "interaction"
  | "cdp"
  | "other";

export type BrowserEvent = {
  type: string;
  timestamp?: string;
  request?: { method?: string; url?: string };
  response?: { status?: number; url?: string };
  navigation?: { url?: string };
  console?: { level?: string; text?: string };
  error?: { message?: string; url?: string };
  interaction?: {
    action?: string;
    target?: { accessibleName?: string; text?: string; tagName?: string };
    navigation?: { url?: string };
  };
  control?: { holder?: string };
  cdp?: { name?: string; command?: string; duration?: number };
  message?: string;
  logLevel?: string;
};

export type EventSummary = {
  kind: LogKind;
  tone: Tone;
  message: string;
};

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const join = (...parts: (string | number | undefined)[]) =>
  parts.filter((part) => part !== undefined && part !== "").join(" ");

const tag = (value: string | number | undefined) =>
  value === undefined || value === "" ? undefined : `[${value}]`;

function summarize(event: BrowserEvent): EventSummary {
  switch (event.type) {
    case "Request":
      return {
        kind: "request",
        tone: "neutral",
        message: join(tag(event.request?.method), event.request?.url),
      };
    case "Response": {
      const status = event.response?.status;
      return {
        kind: "response",
        tone: status !== undefined && status >= 400 ? "red" : "neutral",
        message: join(tag(status), event.response?.url),
      };
    }
    case "Navigation":
      return { kind: "navigation", tone: "blue", message: event.navigation?.url ?? "" };
    case "Console": {
      const level = event.console?.level ?? event.logLevel ?? "log";
      return {
        kind: "console",
        tone: level === "error" ? "red" : level.startsWith("warn") ? "yellow" : "neutral",
        message: event.console?.text ?? event.message ?? "",
      };
    }
    case "RequestFailed":
      return {
        kind: "failed",
        tone: "red",
        message: [event.error?.message ?? event.message, event.error?.url]
          .filter(Boolean)
          .join(" @ "),
      };
    case "PageError":
    case "BrowserError":
    case "Error":
      return {
        kind: "error",
        tone: "red",
        message: event.error?.message ?? event.message ?? "",
      };
    case "BrowserInteraction": {
      const target = event.interaction?.target;
      return {
        kind: "interaction",
        tone: "neutral",
        message: join(
          event.interaction?.action,
          target?.accessibleName || target?.text || target?.tagName?.toLowerCase(),
          event.interaction?.navigation?.url,
        ),
      };
    }
    case "Control":
      return {
        kind: "interaction",
        tone: "blue",
        message:
          event.control?.holder === "person"
            ? "A person took control. What they do is not logged."
            : "The person handed the browser back.",
      };
    case "CDPEvent":
      return { kind: "cdp", tone: "neutral", message: event.cdp?.name ?? "" };
    case "CDPCommand":
    case "CDPCommandResult":
      return {
        kind: "cdp",
        tone: "neutral",
        message: join(
          event.cdp?.command,
          event.cdp?.duration !== undefined ? `${event.cdp.duration}ms` : undefined,
        ),
      };
    default:
      return { kind: "other", tone: "neutral", message: "" };
  }
}

export function describeEvent(event: BrowserEvent): EventSummary {
  const summary = summarize(event);
  return summary.message ? summary : { ...summary, message: JSON.stringify(event) };
}

export function isBrowserEvent(value: unknown): value is BrowserEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

export function formatTime(timestamp?: string): string {
  const date = timestamp ? new Date(timestamp) : null;
  return date && !Number.isNaN(date.getTime()) ? timeFormat.format(date) : "--:--:--";
}

export function formatDate(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? timestamp : date.toLocaleString("en-US");
}

/** Leaves out the site that is open now, so that the part that differs fits in a narrow row. */
export function shortenUrls(message: string, origin: string | undefined): string {
  return origin ? message.replaceAll(`${origin}/`, "/") : message;
}

export type SessionPhase = "starting" | "live" | "ended";

export function sessionPhase(session: Session): SessionPhase {
  if (session.status === "released" || session.status === "failed") return "ended";
  // The session manager has no links for a browser that is still starting. A single
  // steel-browser calls its unused browser "idle", and that one can be shown.
  return session.debugUrl || session.pausedAt ? "live" : "starting";
}

/** Rounds down, so that it never promises more time than there is. */
export function formatRemaining(session: Session): string {
  const { remaining, closesBecause } = session;
  if (remaining === undefined) return "Running";
  const time = formatMinutesLeft(remaining);
  if (closesBecause === "paused") return `Paused · ${time}`;
  return closesBecause === "chrome_update" ? `Chrome update · ${time}` : time;
}

const needs: Record<NonNullable<Session["needsPerson"]>, string> = {
  sign_in: "This page asks for a sign-in.",
  bot_check: "This page checks for bots.",
  code: "This page asks for a code.",
  qr: "This page shows a QR code to scan with your phone.",
  phone_approval: "This page waits for your approval on your phone.",
};

/** What a person has to do on the page, in one sentence. */
export function needsPerson({ needsPerson }: Session): string | undefined {
  return needsPerson && `${needs[needsPerson]} It's your turn.`;
}

export function formatPause({ pausedBy }: Session): string {
  return pausedBy === "person"
    ? "A person paused this browser. The AI can't go on until you resume it."
    : "Nobody used this browser for a while. It goes on when the AI needs it, or when you resume it.";
}

const warnings: Record<Warning["reason"], string> = {
  malicious: "Blocked a dangerous site",
  private_network: "Blocked a try to reach your private network",
};

export function describeWarning({ reason, site, count, at }: Warning): string {
  const times = count > 1 ? `, ${count} times` : "";
  return `${warnings[reason]}: ${site}${times} (${formatTime(at).slice(0, 5)})`;
}

function formatMinutesLeft(remaining: number): string {
  const minutes = Math.floor(remaining / 60_000);
  if (minutes < 1) return "Under 1 min left";
  if (minutes < 60) return `${minutes} min left`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} hr${rest > 0 ? ` ${rest} min` : ""} left`;
}

const endReasons: Record<string, string> = {
  released: "Released",
  timeout: "Timed out",
  idle: "Closed after no use",
  chrome_update: "Closed for another Chrome",
  paused: "Closed after a long pause",
  made_room: "Closed to make room for a new one",
  manager_shutdown: "Server shut down",
  start_failed: "Failed to start",
  browser_exited: "Browser closed or crashed",
  unresponsive: "Browser stopped responding",
  disk_limit: "Used too much disk space",
};

export function formatEndReason(session: Session): string {
  return endReasons[session.endReason ?? ""] ?? "Ended";
}

export function formatActor({ via, app }: Actor): string {
  if (via === "mcp") return app ?? "AI app";
  return via === "api" ? "Dashboard or API" : "Live view or session link";
}

const errorMessages: Record<string, string> = {
  session_limit_reached: "All sessions are in use. Release one and try again.",
  start_failed: "The browser didn't start. Try again.",
  session_ended: "The session ended while it was starting.",
  shutting_down: "The server is restarting. Try again in a moment.",
  chrome_unknown: "Can't tell which Chrome new browsers get. Try again in a moment.",
  longest_time_reached: "This browser can't stay open any longer.",
};

export function formatError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.status === 401
      ? "Enter your API key again."
      : errorMessages[error.code ?? ""] ?? error.message;
  }
  return "Can't reach the server. Try again in a moment.";
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => value.toString().padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

export function formatProxy(proxy: string): string {
  const host = URL.canParse(proxy) ? new URL(proxy).host : "";
  return host || proxy.slice(proxy.lastIndexOf("@") + 1);
}
