import type { Session, SessionList } from "../api";
import {
  formatEndReason,
  formatRemaining,
  formatTime,
  sessionPhase,
  type SessionPhase,
  type Tone,
} from "../format";
import type { OpenPage } from "../hooks";
import { ChromeStatus } from "./chrome-status";
import { PauseAll } from "./pause-all";
import { CrossIcon, KeyIcon, RailIcon, WindowIcon } from "./icons";

export type ApiStatus = "connecting" | "online" | "reconnecting" | "offline";

const ENDED_SHOWN = 10;

const problems: Partial<Record<ApiStatus, { label: string; tone: Tone }>> = {
  reconnecting: { label: "Reconnecting to the server…", tone: "yellow" },
  offline: { label: "Can't reach the server", tone: "red" },
};

function describe(session: Session, phase: SessionPhase): string {
  if (phase === "starting") return "Starting…";
  if (phase === "live") {
    const waits = session.control === "ai" && session.needsPerson && !session.pausedAt;
    return waits ? "Your turn" : formatRemaining(session);
  }
  const reason = formatEndReason(session);
  return session.endedAt ? `${formatTime(session.endedAt).slice(0, 5)} · ${reason}` : reason;
}

function SessionItem({
  session,
  page,
  selected,
  onSelect,
}: {
  session: Session;
  page: OpenPage | undefined;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const phase = sessionPhase(session);
  const shortId = session.id.slice(0, 8);
  const blank = !page || page.url === "about:blank";
  const name =
    phase !== "live" ? shortId : blank ? `Blank page · ${shortId}` : page.title || page.url;

  return (
    <button
      type="button"
      className="rail-item"
      aria-current={selected ? "page" : undefined}
      title={blank ? session.id : `${page.title}\n${page.url}\n${session.id}`}
      onClick={() => onSelect(session.id)}
    >
      <span
        className="session-dot"
        data-phase={phase === "live" && session.pausedAt ? "paused" : phase}
      />
      <span className="session-text">
        <span className="rail-item-label">{name}</span>
        <span className="session-state">{describe(session, phase)}</span>
      </span>
    </button>
  );
}

export function Rail({
  status,
  list,
  pages,
  narrow,
  selectedId,
  onSelect,
  onCollapse,
  onSignOut,
  onChanged,
}: {
  status: ApiStatus;
  list: SessionList | undefined;
  pages: Record<string, OpenPage | undefined>;
  narrow: boolean;
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  onCollapse: () => void;
  onSignOut?: () => void;
  onChanged: () => void;
}) {
  const problem = problems[status];
  const sessions = list?.sessions ?? [];
  const active = sessions.filter((session) => sessionPhase(session) !== "ended");
  const ended = sessions.filter((session) => sessionPhase(session) === "ended");
  const items = (group: Session[]) =>
    group.map((session) => (
      <SessionItem
        key={session.id}
        session={session}
        page={pages[session.id]}
        selected={session.id === selectedId}
        onSelect={onSelect}
      />
    ));

  return (
    <aside className="rail" aria-label="Sidebar">
      <div className="rail-head">
        <WindowIcon className="rail-logo" />
        <button
          type="button"
          className="bar-button"
          aria-label="Collapse sidebar"
          aria-expanded={true}
          title="Collapse sidebar"
          onClick={onCollapse}
        >
          {narrow ? <CrossIcon /> : <RailIcon />}
        </button>
      </div>
      <nav className="rail-nav" aria-label="Sessions">
        <div className="rail-group">
          <p className="rail-group-title">
            Browsers
            {list?.maxSessions !== undefined && (
              <span title={`Up to ${list.maxSessions} at the same time`}>
                {active.length}/{list.maxSessions}
              </span>
            )}
          </p>
          <div className="rail-items">
            {active.length > 0 ? items(active) : <p className="rail-empty">No sessions running</p>}
          </div>
        </div>
        {ended.length > 0 && (
          <div className="rail-group">
            <p className="rail-group-title">Ended</p>
            <div className="rail-items">{items(ended.slice(0, ENDED_SHOWN))}</div>
          </div>
        )}
      </nav>
      {(problem || onSignOut || list) && (
        <div className="rail-foot">
          {problem && (
            <div className="api-status" role="status" data-tone={problem.tone}>
              <span className="api-status-dot" />
              {problem.label}
            </div>
          )}
          <PauseAll sessions={active} onChanged={onChanged} />
          {list && <ChromeStatus list={list} onChanged={onChanged} />}
          {onSignOut && (
            <button type="button" className="rail-item" onClick={onSignOut}>
              <KeyIcon />
              <span className="rail-item-label">Clear key</span>
            </button>
          )}
        </div>
      )}
    </aside>
  );
}

/** What is left of the sidebar while it is collapsed. */
export function RailStub({ onExpand }: { onExpand: () => void }) {
  return (
    <aside className="rail" data-collapsed="true" aria-label="Sidebar">
      <div className="rail-head">
        <button
          type="button"
          className="bar-button"
          aria-label="Expand sidebar"
          aria-expanded={false}
          title="Expand sidebar"
          onClick={onExpand}
        >
          <RailIcon />
        </button>
      </div>
    </aside>
  );
}
