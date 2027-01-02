import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
} from "react";
import { apiUrl, sessionPath, wsUrl, type Session } from "../api";
import { useColorScheme } from "../hooks";
import { relaySockets } from "../live-relay";
import { ControlBar } from "./control-bar";
import { Notice } from "./notice";

const Replay = lazy(() => import("./replay").then((module) => ({ default: module.Replay })));

type BridgeMessage = {
  type?: string;
  requestId?: string;
  text?: string;
};

function LiveFrame({ url, castUrl, ratio }: { url: string; castUrl: string; ratio: number }) {
  const container = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const theme = useColorScheme();

  const src = useMemo(() => {
    const target = new URL(url);
    target.searchParams.set("theme", theme);
    target.searchParams.set("clipboardBridge", "true");
    target.searchParams.set("flush", "true");
    target.searchParams.set("socketRelay", "true");
    return target;
  }, [url, theme]);

  // Before the frame loads, or its first request would be missed.
  useLayoutEffect(() => relaySockets(() => frame.current?.contentWindow, castUrl), [src, castUrl]);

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
    <div
      ref={container}
      className="player"
      data-view="live"
      style={{ "--ratio": ratio } as CSSProperties}
      tabIndex={0}
    >
      <iframe
        // A new frame for a new address, so that the old page can't use the new relay.
        key={src.toString()}
        ref={frame}
        src={src.toString()}
        title="Live view"
        className="live-frame"
        // Never allow-same-origin: it would let a page from the browser container read the key.
        sandbox="allow-scripts allow-forms"
      />
    </div>
  );
}

export function Stage({
  session,
  serverStartedAt,
  replayOpen,
  onChanged,
}: {
  session: Session;
  serverStartedAt: string | undefined;
  replayOpen: boolean;
  onChanged: () => void;
}) {
  const { width, height } = session.dimensions ?? { width: 1920, height: 1080 };

  return (
    <section className="stage" aria-label={replayOpen ? "Replay" : "Live view"}>
      <ControlBar session={session} onChanged={onChanged} />
      {replayOpen ? (
        <Suspense
          fallback={
            <div className="player">
              <Notice title="Loading replay" busy />
            </div>
          }
        >
          <Replay sessionId={session.id} />
        </Suspense>
      ) : session.isSelenium ? (
        <div className="player">
          <Notice title="No live view">Selenium sessions don't have a live view.</Notice>
        </div>
      ) : (
        <LiveFrame
          // The page in the frame doesn't recover by itself when the server restarts.
          key={serverStartedAt}
          url={apiUrl(`${sessionPath(session)}/v1/sessions/debug`)}
          castUrl={wsUrl(`${sessionPath(session)}/v1/sessions/cast`)}
          ratio={width / height}
        />
      )}
    </section>
  );
}
