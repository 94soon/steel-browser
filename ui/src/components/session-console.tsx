import { useDeferredValue, useMemo, useRef, useState } from "react";
import { sessionPath, type Session } from "../api";
import { useLogs, type LogEntry } from "../hooks";
import { CopyButton } from "./copy-button";
import { ArrowDownIcon, CrossIcon, SearchIcon } from "./icons";
import { Logs } from "./logs";
import { Segmented } from "./segmented";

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

function downloadJson(name: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function SessionConsole({ session, hidden }: { session: Session; hidden: boolean }) {
  const [scrolled, setScrolled] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query.trim().toLowerCase());
  const input = useRef<HTMLInputElement>(null);
  const logs = useLogs(sessionPath(session));

  const visible = useMemo(
    () => logs.filter((entry) => matches(entry, filter, search)),
    [logs, filter, search],
  );
  const errorCount = useMemo(
    () => logs.filter((entry) => entry.summary.tone === "red").length,
    [logs],
  );
  const events = () => visible.map((entry) => entry.event);

  return (
    <section className="console" aria-label="로그" hidden={hidden}>
      <div className="console-head" data-scrolled={scrolled}>
        <div className="console-bar">
          <Segmented
            label="로그 종류"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: "전체" },
              { value: "console", label: "콘솔" },
              {
                value: "errors",
                label: (
                  <>
                    오류
                    {errorCount > 0 && <span className="segment-count">{errorCount}</span>}
                  </>
                ),
              },
            ]}
          />
          <div className="console-actions">
            <CopyButton
              className="round-button"
              value={() => JSON.stringify(events(), null, 2)}
              label="로그 복사"
              disabled={visible.length === 0}
            />
            <button
              type="button"
              className="round-button"
              aria-label="로그 내려받기"
              title="로그 내려받기"
              disabled={visible.length === 0}
              onClick={() => downloadJson(`session-${session.id.slice(0, 8)}-logs.json`, events())}
            >
              <ArrowDownIcon />
            </button>
          </div>
        </div>
        <div className="console-search">
          <div className="search-field">
            <SearchIcon />
            <input
              ref={input}
              className="search-input"
              type="search"
              value={query}
              placeholder="로그 검색"
              aria-label="로그 검색"
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query && (
              <button
                type="button"
                className="search-clear"
                aria-label="검색어 지우기"
                title="검색어 지우기"
                onClick={() => {
                  setQuery("");
                  input.current?.focus();
                }}
              >
                <CrossIcon />
              </button>
            )}
          </div>
        </div>
      </div>
      <Logs
        entries={visible}
        empty={logs.length === 0 ? "브라우저 기록을 기다리는 중…" : "찾는 로그가 없어요."}
        onScrolledChange={setScrolled}
      />
    </section>
  );
}
