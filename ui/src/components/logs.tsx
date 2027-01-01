import {
  memo,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type SVGProps,
  type UIEvent,
} from "react";
import { formatTime, shortenUrls, type LogKind } from "../format";
import type { LogEntry } from "../hooks";
import {
  ActivityIcon,
  AlertIcon,
  ArrowDownLeftIcon,
  ArrowUpRightIcon,
  CodeIcon,
  GlobeIcon,
  PointerIcon,
  TerminalIcon,
  XCircleIcon,
} from "./icons";

const icons: Record<LogKind, ComponentType<SVGProps<SVGSVGElement>>> = {
  console: TerminalIcon,
  request: ArrowUpRightIcon,
  response: ArrowDownLeftIcon,
  navigation: GlobeIcon,
  error: AlertIcon,
  failed: XCircleIcon,
  interaction: PointerIcon,
  cdp: CodeIcon,
  other: ActivityIcon,
};

/** One row. `count` is how many times in a row the same thing happened. */
export type LogGroup = { entry: LogEntry; count: number };

const LogRow = memo(function LogRow({
  entry,
  count,
  origin,
}: LogGroup & { origin: string | undefined }) {
  const [open, setOpen] = useState(false);
  const { event, summary } = entry;
  const Icon = icons[summary.kind];

  return (
    <details className="log" onToggle={(toggle) => setOpen(toggle.currentTarget.open)}>
      <summary className="log-row" data-tone={summary.tone} title={summary.message}>
        <span className="log-icon" role="img" aria-label={event.type} title={event.type}>
          <Icon />
        </span>
        <span className="log-message">{shortenUrls(summary.message, origin)}</span>
        {count > 1 && (
          <span className="log-count" aria-label={`${count} times`}>
            ×{count}
          </span>
        )}
        <span className="log-time">{formatTime(event.timestamp)}</span>
      </summary>
      {open && <pre className="log-json">{JSON.stringify(event, null, 2)}</pre>}
    </details>
  );
});

export const Logs = memo(function Logs({
  groups,
  origin,
  empty,
}: {
  groups: LogGroup[];
  origin: string | undefined;
  empty: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useLayoutEffect(() => {
    const element = list.current;
    if (element && pinned.current) element.scrollTop = element.scrollHeight;
  }, [groups]);

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
  };

  return (
    <div ref={list} className="logs" role="log" aria-live="off" onScroll={onScroll}>
      {groups.length === 0 ? (
        <p className="logs-empty">{empty}</p>
      ) : (
        groups.map(({ entry, count }) => (
          <LogRow key={entry.id} entry={entry} count={count} origin={origin} />
        ))
      )}
    </div>
  );
});
