import { lazy, Suspense, useEffect, useMemo, useRef } from "react";
import { apiUrl, sessionPath, type Session } from "../api";
import { useColorScheme } from "../hooks";
import { Details } from "./details";
import { Notice } from "./notice";

const Replay = lazy(() => import("./replay").then((module) => ({ default: module.Replay })));

type BridgeMessage = {
  type?: string;
  requestId?: string;
  text?: string;
};

function LiveFrame({ url }: { url: string }) {
  const container = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const theme = useColorScheme();

  const src = useMemo(() => {
    const target = new URL(url);
    target.searchParams.set("theme", theme);
    target.searchParams.set("clipboardBridge", "true");
    return target;
  }, [url, theme]);

  useEffect(() => {
    // The sandboxed frame has no origin to name here. Only that frame gets these messages.
    const post = (message: Record<string, unknown>) =>
      frame.current?.contentWindow?.postMessage(message, "*");

    const onMessage = async (event: MessageEvent<BridgeMessage | null>) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      // The frame's content comes from a browser container. It gets the clipboard only right
      // after a key press or click, never on its own.
      if (!navigator.userActivation.isActive) return;
      const { type, requestId, text } = event.data ?? {};
      if (type === "requestClipboardRead") {
        try {
          const value = await navigator.clipboard.readText();
          post({ type: "clipboardReadResponse", requestId, text: value });
        } catch {
          post({ type: "clipboardReadResponse", requestId, error: "Failed to read clipboard" });
        }
      } else if (type === "requestClipboardWrite") {
        try {
          await navigator.clipboard.writeText(text ?? "");
          post({ type: "clipboardWriteResponse", requestId, success: true });
        } catch {
          post({
            type: "clipboardWriteResponse",
            requestId,
            success: false,
            error: "Failed to write to clipboard",
          });
        }
      }
    };

    const onKeyDown = async (event: KeyboardEvent) => {
      if (!container.current?.contains(document.activeElement)) return;
      if (!event.ctrlKey && !event.metaKey) return;
      const key = event.key.toLowerCase();
      if (key === "c") {
        event.preventDefault();
        post({ type: "triggerCopy" });
      } else if (key === "v") {
        event.preventDefault();
        try {
          const text = await navigator.clipboard.readText();
          if (text) post({ type: "triggerPaste", text });
        } catch {
          return;
        }
      }
    };

    window.addEventListener("message", onMessage);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("message", onMessage);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [src]);

  return (
    <div ref={container} className="player" tabIndex={0}>
      <iframe
        ref={frame}
        src={src.toString()}
        title="실시간 화면"
        className="live-frame"
        // Never allow-same-origin: it would let a page from the browser container read the key.
        sandbox="allow-scripts allow-forms"
      />
    </div>
  );
}

export function Stage({ session, replayOpen }: { session: Session; replayOpen: boolean }) {
  return (
    <section className="stage" aria-label={replayOpen ? "다시 보기" : "실시간 화면"}>
      {replayOpen ? (
        <Suspense
          fallback={
            <div className="player">
              <Notice title="다시 보기를 불러오는 중" busy />
            </div>
          }
        >
          <Replay sessionId={session.id} />
        </Suspense>
      ) : session.isSelenium ? (
        <div className="player">
          <Notice title="실시간 화면이 없어요">
            Selenium 세션은 실시간 화면을 보여 주지 않아요.
          </Notice>
        </div>
      ) : (
        <LiveFrame url={apiUrl(`${sessionPath(session)}/v1/sessions/debug`)} />
      )}
      <div className="stage-details">
        <Details session={session} />
      </div>
    </section>
  );
}
