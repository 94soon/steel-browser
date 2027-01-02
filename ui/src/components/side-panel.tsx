import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { sessionPath, type Session } from "../api";
import { useLogs, type LogEntry } from "../hooks";
import { CopyButton } from "./copy-button";
import { Details } from "./details";
import { ArrowDownIcon, CrossIcon, SearchIcon } from "./icons";
import { Logs, type LogGroup } from "./logs";
import { Segmented } from "./segmented";

export const SIDES = ["logs", "details", "none"] as const;
export type Side = (typeof SIDES)[number];

type Filter = "all" | "console" | "errors";

function matches({ event, summary }: LogEntry, filter: Filter, query: string) {
  if (filter === "console" && summary.kind !== "console") return false;
  if (filter === "errors" && summary.tone !== "red") return false;
  return (
    !query ||
    summary.message.toLowerCase().includes(query) ||
    event.type.toLowerCase().includes(query)
  );
}

/** Typing makes one event for each key, so the same action in a row becomes one row. */
function groupRepeats(entries: LogEntry[]): LogGroup[] {
  const groups: LogGroup[] = [];
  for (const entry of entries) {
    const last = groups.at(-1);
    if (
      last &&
      entry.summary.kind === "interaction" &&
      last.entry.summary.kind === "interaction" &&
      last.entry.summary.message === entry.summary.message
    ) {
      last.count += 1;
    } else {
      groups.push({ entry, count: 1 });
    }
  }
  return groups;
}

function downloadJson(name: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function LogsPanel({
  session,
  origin,
  hidden,
  onErrorsChange,
}: {
  session: Session;
  origin: string | undefined;
  hidden: boolean;
  onErrorsChange: (hasErrors: boolean) => void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query.trim().toLowerCase());
  const logs = useLogs(sessionPath(session));

  const visible = useMemo(
    () => logs.filter((entry) => matches(entry, filter, search)),
    [logs, filter, search],
  );
  const groups = useMemo(() => groupRepeats(visible), [visible]);
  const errorCount = useMemo(
    () => logs.filter((entry) => entry.summary.tone === "red").length,
    [logs],
  );
  const events = () => visible.map((entry) => entry.event);

  const hasErrors = errorCount > 0;
  useEffect(() => {
    onErrorsChange(hasErrors);
    return () => onErrorsChange(false);
  }, [hasErrors, onErrorsChange]);

  const closeSearch = () => {
    setSearching(false);
    setQuery("");
  };

  return (
    <section className="side" aria-label="Logs" hidden={hidden}>
      <div className="side-head">
        {searching ? (
          <div className="search-field">
            <SearchIcon />
            <input
              className="search-input"
              type="search"
              value={query}
              placeholder="Search logs"
              aria-label="Search logs"
              spellCheck={false}
              autoFocus
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") closeSearch();
              }}
            />
            <button
              type="button"
              className="tool"
              aria-label="Close search"
              title="Close search"
              onClick={closeSearch}
            >
              <CrossIcon />
            </button>
          </div>
        ) : (
          <>
            <Segmented
              label="Filter logs"
              value={filter}
              onChange={setFilter}
              options={[
                { value: "all", label: "All" },
                { value: "console", label: "Console" },
                {
                  value: "errors",
                  label: (
                    <>
                      Errors
                      {errorCount > 0 && <span className="segment-count">{errorCount}</span>}
                    </>
                  ),
                },
              ]}
            />
            <div className="tools">
              <button
                type="button"
                className="tool"
                aria-label="Search logs"
                title="Search logs"
                onClick={() => setSearching(true)}
              >
                <SearchIcon />
              </button>
              <CopyButton
                className="tool"
                value={() => JSON.stringify(events(), null, 2)}
                label="Copy logs"
                disabled={visible.length === 0}
              />
              <button
                type="button"
                className="tool"
                aria-label="Download logs"
                title="Download logs"
                disabled={visible.length === 0}
                onClick={() =>
                  downloadJson(`session-${session.id.slice(0, 8)}-logs.json`, events())
                }
              >
                <ArrowDownIcon />
              </button>
            </div>
          </>
        )}
      </div>
      <Logs
        groups={groups}
        origin={origin}
        empty={logs.length === 0 ? "Waiting for browser activity…" : "No logs match."}
      />
    </section>
  );
}

/** The logs stay mounted while they are hidden, so that they keep coming in. */
export function SidePanel({
  session,
  side,
  origin,
  onErrorsChange,
  onChanged,
}: {
  session: Session;
  side: Side;
  origin: string | undefined;
  onErrorsChange: (hasErrors: boolean) => void;
  onChanged: () => void;
}) {
  return (
    <>
      <LogsPanel
        session={session}
        origin={origin}
        hidden={side !== "logs"}
        onErrorsChange={onErrorsChange}
      />
      {side === "details" && (
        <section className="side" aria-label="Details">
          <div className="side-head">
            <h2 className="side-title">Details</h2>
          </div>
          <div className="side-body">
            <Details session={session} onChanged={onChanged} />
          </div>
        </section>
      )}
    </>
  );
}
