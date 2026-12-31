import type { Session, SessionList } from "../api";
import {
  formatEndReason,
  formatRemaining,
  formatTime,
  sessionPhase,
  type SessionPhase,
  type Tone,
} from "../format";
import { useOpenPage } from "../hooks";
import { KeyIcon, RailIcon, WindowIcon } from "./icons";

export type ApiStatus = "connecting" | "online" | "reconnecting" | "offline";

const ENDED_SHOWN = 10;

const problems: Partial<Record<ApiStatus, { label: string; tone: Tone }>> = {
  reconnecting: { label: "서버에 다시 연결하는 중…", tone: "yellow" },
  offline: { label: "서버에 연결할 수 없어요", tone: "red" },
};

function describe(session: Session, phase: SessionPhase): string {
  if (phase === "starting") return "시작하는 중…";
  if (phase === "live") return session.expiresAt ? formatRemaining(session.expiresAt) : "실행 중";
  const reason = formatEndReason(session);
  return session.endedAt ? `${formatTime(session.endedAt).slice(0, 5)} · ${reason}` : reason;
}

function SessionItem({
  session,
  selected,
  onSelect,
}: {
  session: Session;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const phase = sessionPhase(session);
  const page = useOpenPage(session.id, phase === "live");
  const shortId = session.id.slice(0, 8);
  const blank = !page || page.url === "about:blank";
  const name =
    phase !== "live" ? shortId : blank ? `빈 페이지 · ${shortId}` : page.title || page.url;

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

export function Rail({
  status,
  list,
  selectedId,
  onSelect,
  onCollapse,
  onSignOut,
}: {
  status: ApiStatus;
  list: SessionList | undefined;
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  onCollapse: () => void;
  onSignOut?: () => void;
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
        selected={session.id === selectedId}
        onSelect={onSelect}
      />
    ));

  return (
    <aside className="rail" aria-label="사이드바">
      <div className="rail-head">
        <WindowIcon className="rail-logo" />
        <button
          type="button"
          className="bar-button"
          aria-label="사이드바 접기"
          aria-expanded={true}
          title="사이드바 접기"
          onClick={onCollapse}
        >
          <RailIcon />
        </button>
      </div>
      <nav className="rail-nav" aria-label="세션">
        <div className="rail-group">
          <p className="rail-group-title">
            브라우저 세션
            {list?.maxSessions !== undefined && (
              <span title={`동시에 ${list.maxSessions}개까지 띄울 수 있어요`}>
                {active.length}/{list.maxSessions}
              </span>
            )}
          </p>
          <div className="rail-items">
            {active.length > 0 ? (
              items(active)
            ) : (
              <p className="rail-empty">실행 중인 세션이 없어요</p>
            )}
          </div>
        </div>
        {ended.length > 0 && (
          <div className="rail-group">
            <p className="rail-group-title">끝난 세션</p>
            <div className="rail-items">{items(ended.slice(0, ENDED_SHOWN))}</div>
          </div>
        )}
      </nav>
      {(problem || onSignOut) && (
        <div className="rail-foot">
          {problem && (
            <div className="api-status" role="status" data-tone={problem.tone}>
              <span className="api-status-dot" />
              {problem.label}
            </div>
          )}
          {onSignOut && (
            <button type="button" className="rail-item" onClick={onSignOut}>
              <KeyIcon />
              <span className="rail-item-label">비밀 키 지우기</span>
            </button>
          )}
        </div>
      )}
    </aside>
  );
}
