import type { Target, Protocol } from "puppeteer-core";
import { safeStringify } from "./storage/safe-json.js";

export function extractTargetId(target: Target): string {
  return (target as any)._targetId as string;
}

export function serializeRemoteObject(obj: Protocol.Runtime.RemoteObject): string {
  if (obj.value !== undefined) {
    return typeof obj.value === "object" ? safeStringify(obj.value) : String(obj.value);
  }
  return obj.description ?? "<unknown>";
}

/** The message of an uncaught exception, and where it happened. */
export function describeException(details: Protocol.Runtime.ExceptionDetails): {
  message: string;
  url?: string;
} {
  const { exception, text, url, lineNumber, columnNumber, stackTrace } = details;
  return {
    message: exception?.description ?? text,
    url:
      formatLocation(stackTrace) ??
      (url ? `${url}:${lineNumber + 1}:${columnNumber + 1}` : undefined),
  };
}

export function formatLocation(stackTrace?: Protocol.Runtime.StackTrace): string | undefined {
  if (!stackTrace?.callFrames?.[0]) return undefined;
  const frame = stackTrace.callFrames[0];
  return `${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`;
}
