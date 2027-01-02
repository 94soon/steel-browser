import type { ReactNode } from "react";
import { apiUrl, releaseSession, sessionPath, type Session } from "../api";
import { formatEndReason, formatRemaining, formatTime, sessionPhase } from "../format";
import { usePageId, type OpenPage } from "../hooks";
import { ConfirmButton } from "./confirm-button";
import { CopyButton } from "./copy-button";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DevToolsIcon,
  InfoIcon,
  LogsIcon,
  ReplayIcon,
} from "./icons";
import { NewSessionButton } from "./new-session";
import type { Side } from "./side-panel";

function ToggleButton({
  label,
  pressed,
  alert,
  onClick,
  children,
}: {
  label: string;
  pressed: boolean;
  alert?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="bar-button"
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      data-alert={alert || undefined}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/**
 * Opens in its own tab. Chrome's DevTools can't start in a sandboxed frame, and without a sandbox
 * a page from a browser container could read the key that this page holds.
 */
function DevToolsLink({ path }: { path: string }) {
  const pageId = usePageId(path);
  const query = pageId ? `?pageId=${encodeURIComponent(pageId)}` : "";
  const label = "Open DevTools in a new tab";

  return (
    <a
      className="bar-button devtools-link"
      href={apiUrl(`${path}/v1/devtools/inspector.html${query}`)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      title={label}
    >
      <DevToolsIcon />
    </a>
  );
}

/** What the session has open and how long it still runs, or how it ended. */
function Meta({ session, page }: { session: Session; page: OpenPage | undefined }) {
  const phase = sessionPhase(session);
  if (phase === "starting") return <p className="meta">Starting…</p>;
  if (phase === "ended") {
    const ended = session.endedAt ? `Ended ${formatTime(session.endedAt).slice(0, 5)}` : "Ended";
    return (
      <p className="meta">
        {ended} · {formatEndReason(session)}
      </p>
    );
  }

  const blank = !page || page.url === "about:blank";
  const host = !blank && URL.canParse(page.url) ? new URL(page.url).host : "";
  return (
    <p className="meta">
      <span className="meta-title" title={page?.title}>
        {blank ? "Blank page" : page.title || page.url}
      </span>
      <span className="meta-facts">
        {host && <span className="meta-host">{host} · </span>}
        {session.closesAt ? formatRemaining(session.closesAt) : "Running"}
      </span>
    </p>
  );
}

export function TopBar({
  session,
  page,
  narrow,
  shortId,
  side,
  onSideChange,
  hasErrors,
  replayOpen,
  onToggleReplay,
  onShowList,
  onStarted,
  onReleased,
}: {
  session: Session | undefined;
  page: OpenPage | undefined;
  narrow: boolean;
  shortId: boolean;
  side: Side;
  onSideChange: (side: Side) => void;
  hasErrors: boolean;
  replayOpen: boolean;
  onToggleReplay: () => void;
  onShowList: () => void;
  onStarted: (session: Session) => void;
  onReleased: () => void;
}) {
  const live = session && sessionPhase(session) === "live";
  const toggle = (value: Side) => onSideChange(side === value ? "none" : value);

  return (
    <header className="top-bar">
      {live && (
        <div className="bar-icons">
          <ToggleButton
            label={side === "logs" ? "Hide logs" : "Show logs"}
            pressed={side === "logs"}
            alert={hasErrors && side !== "logs"}
            onClick={() => toggle("logs")}
          >
            <LogsIcon />
          </ToggleButton>
          <ToggleButton
            label={replayOpen ? "Show live view" : "Show replay"}
            pressed={replayOpen}
            onClick={onToggleReplay}
          >
            <ReplayIcon />
          </ToggleButton>
          <DevToolsLink key={session.id} path={sessionPath(session)} />
          <ToggleButton
            label={side === "details" ? "Hide details" : "Show details"}
            pressed={side === "details"}
            onClick={() => toggle("details")}
          >
            <InfoIcon />
          </ToggleButton>
        </div>
      )}
      <nav className="crumbs" aria-label="Breadcrumb">
        {narrow ? (
          <button type="button" className="crumb-parent" onClick={onShowList}>
            <ChevronLeftIcon />
            Sessions
          </button>
        ) : (
          <span className="crumb-parent">Sessions</span>
        )}
        {session && (
          <>
            <ChevronRightIcon className="crumb-sep" />
            <span className="crumb-current" aria-current="page" title={session.id}>
              {shortId ? session.id.slice(0, 8) : session.id}
            </span>
            <CopyButton className="crumb-copy" value={session.id} label="Copy session ID" />
          </>
        )}
      </nav>
      {session && <Meta session={session} page={page} />}
      <div className="top-bar-actions">
        {session?.status === "live" && (
          <ConfirmButton
            key={session.id}
            className="pill-button"
            label="Release session"
            pendingLabel="Releasing…"
            description="This closes the browser and deletes its sign-ins, logs and replay. This can't be undone."
            onConfirm={() => releaseSession(session.id)}
            onDone={onReleased}
          />
        )}
        <NewSessionButton onStarted={onStarted} />
      </div>
    </header>
  );
}
