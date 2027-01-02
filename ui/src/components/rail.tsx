import { useId, useRef } from "react";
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
import { CrossIcon, InfoIcon, KeyIcon, RailIcon, WindowIcon } from "./icons";

export type ApiStatus = "connecting" | "online" | "reconnecting" | "offline";

const ENDED_SHOWN = 10;

const problems: Partial<Record<ApiStatus, { label: string; tone: Tone }>> = {
  reconnecting: { label: "Reconnecting to the server…", tone: "yellow" },
  offline: { label: "Can't reach the server", tone: "red" },
};

function describe(session: Session, phase: SessionPhase): string {
  if (phase === "starting") return "Starting…";
  if (phase === "live") return formatRemaining(session);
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
      <span className="session-dot" data-phase={phase} />
      <span className="session-text">
        <span className="rail-item-label">{name}</span>
        <span className="session-state">{describe(session, phase)}</span>
      </span>
    </button>
  );
}

/** Only says so, because the update builds an image, which the server can't do by itself. */
function ChromeUpdate({ installed, newest }: { installed: string; newest: string }) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);

  return (
    <>
      <button
        type="button"
        className="rail-item"
        aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}
      >
        <InfoIcon />
        <span className="rail-item-label">New Chrome available</span>
      </button>
      <dialog ref={dialog} className="dialog" data-size="small" aria-labelledby={id}>
        <div className="dialog-head">
          <h2 id={id} className="dialog-title">
            Chrome {newest} is available
          </h2>
          <p className="dialog-description">
            New browsers use Chrome {installed}. To update, run ./update-chrome.sh in the manager
            folder on the computer that runs this server. It tries the new Chrome first. Open
            browsers stay open and keep the Chrome they have.
          </p>
        </div>
        <div className="dialog-foot">
          <button type="button" className="button" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
      </dialog>
    </>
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
}: {
  status: ApiStatus;
  list: SessionList | undefined;
  pages: Record<string, OpenPage | undefined>;
  narrow: boolean;
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  onCollapse: () => void;
  onSignOut?: () => void;
}) {
  const problem = problems[status];
  const newChrome =
    list?.chrome && list.chrome.installed !== list.chrome.newest ? list.chrome : undefined;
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
      {(problem || onSignOut || newChrome) && (
        <div className="rail-foot">
          {problem && (
            <div className="api-status" role="status" data-tone={problem.tone}>
              <span className="api-status-dot" />
              {problem.label}
            </div>
          )}
          {newChrome && <ChromeUpdate {...newChrome} />}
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
