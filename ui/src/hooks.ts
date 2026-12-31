import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ApiError,
  getLiveDetails,
  getSessions,
  hasApiKey,
  setApiKey,
  wsUrl,
  type SessionList,
} from "./api";
import { describeEvent, isBrowserEvent, type BrowserEvent, type EventSummary } from "./format";

export type LogEntry = {
  id: number;
  event: BrowserEvent;
  summary: EventSummary;
};

type SessionsState = {
  list: SessionList | undefined;
  /** Set when the server wants a key. "wrong" when it refused the one it got. */
  signIn: "needed" | "wrong" | null;
  offline: boolean;
};

export function useSessions(intervalMs = 1000) {
  const [state, setState] = useState<SessionsState>({
    list: undefined,
    signIn: null,
    offline: false,
  });
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;

    const poll = async () => {
      if (document.visibilityState === "visible") {
        try {
          const list = await getSessions(controller.signal);
          setState({ list, signIn: null, offline: false });
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof ApiError && error.status === 401) {
            const signIn = hasApiKey() ? "wrong" : "needed";
            setApiKey(null);
            setState({ list: undefined, signIn, offline: false });
            return;
          }
          setState((current) => ({ ...current, offline: true }));
        }
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, intervalMs);
    };

    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [intervalMs, version]);

  return { ...state, refresh };
}

/** The selected session, kept in the address so that a reload shows the same one. */
export function useSelectedSession() {
  const [id, setId] = useState(() => window.location.hash.slice(1));

  useEffect(() => {
    const onHashChange = () => setId(window.location.hash.slice(1));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const select = useCallback((next: string) => {
    window.history.replaceState(null, "", `#${next}`);
    setId(next);
  }, []);
  return [id, select] as const;
}

/** What a live session has open, to tell sessions apart in the list. */
export function useOpenPage(sessionId: string, live: boolean, intervalMs = 5000) {
  const [page, setPage] = useState<{ title: string; url: string } | null>(null);

  useEffect(() => {
    if (!live) return;
    const controller = new AbortController();
    let timer: number | undefined;

    const poll = async () => {
      if (document.visibilityState === "visible") {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        const details = await getLiveDetails(sessionId, signal).catch(() => null);
        if (details && "pages" in details) setPage(details.pages.at(-1) ?? null);
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, intervalMs);
    };

    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [sessionId, live, intervalMs]);

  return page;
}

export function useSocket(path: string, onMessage: (data: unknown) => void) {
  const onData = useEffectEvent(onMessage);

  useEffect(() => {
    let socket: WebSocket | undefined;
    let timer: number | undefined;
    let attempt = 0;
    let disposed = false;

    const connect = () => {
      socket = new WebSocket(wsUrl(path));
      socket.onopen = () => {
        attempt = 0;
      };
      socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        let data: unknown;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        onData(data);
      };
      socket.onclose = () => {
        if (disposed) return;
        timer = window.setTimeout(connect, Math.min(1000 * 2 ** attempt, 10_000));
        attempt += 1;
      };
    };

    connect();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      socket?.close();
    };
  }, [path]);
}

export function useLogs(path: string, limit = 1000) {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const sequence = useRef(0);
  const pending = useRef<LogEntry[]>([]);
  const frame = useRef<number | null>(null);

  useSocket(`${path}/v1/sessions/logs`, (data) => {
    const events = (Array.isArray(data) ? data : [data]).filter(isBrowserEvent);
    if (events.length === 0) return;
    const next = events.map((event) => ({
      id: (sequence.current += 1),
      event,
      summary: describeEvent(event),
    }));
    pending.current = [...pending.current, ...next].slice(-limit);
    if (frame.current !== null) return;
    frame.current = window.requestAnimationFrame(() => {
      frame.current = null;
      const batch = pending.current;
      pending.current = [];
      setEntries((current) => [...current, ...batch].slice(-limit));
    });
  });

  useEffect(
    () => () => {
      if (frame.current !== null) window.cancelAnimationFrame(frame.current);
    },
    [],
  );

  return entries;
}

export function usePageId(path: string) {
  const [pageId, setPageId] = useState<string | null>(null);

  useSocket(`${path}/v1/sessions/pageId`, (data) => {
    if (typeof data === "object" && data !== null && "pageId" in data) {
      if (typeof data.pageId === "string") setPageId(data.pageId);
    }
  });

  return pageId;
}

export function useStoredToggle(key: string, initial: boolean) {
  const [value, setValue] = useState(() => {
    try {
      const stored = window.localStorage.getItem(key);
      return stored === null ? initial : stored === "1";
    } catch {
      return initial;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(key, value ? "1" : "0");
    } catch {
      return;
    }
  }, [key, value]);

  const toggle = useCallback(() => setValue((current) => !current), []);
  return [value, toggle] as const;
}

export function useShortcutKeys() {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.key.length !== 1) return;
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]"))
        return;
      const scope = document.querySelector("dialog[open]") ?? document;
      const key = CSS.escape(event.key.toLowerCase());
      const control = Array.from(
        scope.querySelectorAll<HTMLButtonElement>(`[data-shortcut="${key}"]`),
      ).find((element) => !element.disabled && element.getClientRects().length > 0);
      if (!control) return;
      event.preventDefault();
      control.click();
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

const darkScheme = "(prefers-color-scheme: dark)";

function subscribeToScheme(onChange: () => void) {
  const query = window.matchMedia(darkScheme);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export function useColorScheme(): "dark" | "light" {
  return useSyncExternalStore(subscribeToScheme, () =>
    window.matchMedia(darkScheme).matches ? "dark" : "light",
  );
}

async function writeClipboard(text: string) {
  if (window.isSecureContext && navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const field = document.createElement("textarea");
  field.value = text;
  field.style.position = "fixed";
  field.style.opacity = "0";
  document.body.append(field);
  field.select();
  document.execCommand("copy");
  field.remove();
}

export function useCopy(resetMs = 1500) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), resetMs);
    return () => window.clearTimeout(timer);
  }, [copied, resetMs]);

  const copy = useCallback(async (text: string | (() => string)) => {
    try {
      await writeClipboard(typeof text === "function" ? text() : text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }, []);

  return { copied, copy };
}
