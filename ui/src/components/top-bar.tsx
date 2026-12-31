import type { ReactNode } from "react";
import { apiUrl, sessionPath, type Session } from "../api";
import { sessionPhase } from "../format";
import { usePageId } from "../hooks";
import { CopyButton } from "./copy-button";
import {
  ArrowUpRightIcon,
  ChevronRightIcon,
  ConsoleIcon,
  DevToolsIcon,
  RailIcon,
  ReplayIcon,
} from "./icons";
import { NewSessionButton } from "./new-session";
import { ReleaseButton } from "./release-button";

function ToggleButton({
  label,
  pressed,
  onClick,
  children,
}: {
  label: string;
  pressed: boolean;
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
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function TabLink({ label, href, children }: { label: string; href: string; children: ReactNode }) {
  return (
    <a
      className="bar-button"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      title={label}
    >
      {children}
    </a>
  );
}

/**
 * Opens in its own tab. Chrome's DevTools can't start in a sandboxed frame, and without a sandbox
 * a page from a browser container could read the key that this page holds.
 */
function DevToolsLink({ path }: { path: string }) {
  const pageId = usePageId(path);
  const query = pageId ? `?pageId=${encodeURIComponent(pageId)}` : "";

  return (
    <TabLink
      label="개발자 도구를 새 탭에서 열기"
      href={apiUrl(`${path}/v1/devtools/inspector.html${query}`)}
    >
      <DevToolsIcon />
    </TabLink>
  );
}

export function TopBar({
  session,
  railOpen,
  onToggleRail,
  consoleOpen,
  onToggleConsole,
  replayOpen,
  onToggleReplay,
  onStarted,
  onReleased,
}: {
  session: Session | undefined;
  railOpen: boolean;
  onToggleRail: () => void;
  consoleOpen: boolean;
  onToggleConsole: () => void;
  replayOpen: boolean;
  onToggleReplay: () => void;
  onStarted: (session: Session) => void;
  onReleased: () => void;
}) {
  const live = session && sessionPhase(session) === "live";

  return (
    <header className="top-bar">
      {!railOpen && (
        <button
          type="button"
          className="bar-button"
          aria-label="사이드바 펼치기"
          aria-expanded={false}
          title="사이드바 펼치기"
          onClick={onToggleRail}
        >
          <RailIcon />
        </button>
      )}
      {live && (
        <>
          <ToggleButton
            label={consoleOpen ? "로그 숨기기" : "로그 보기"}
            pressed={consoleOpen}
            onClick={onToggleConsole}
          >
            <ConsoleIcon />
          </ToggleButton>
          <ToggleButton
            label={replayOpen ? "실시간 화면 보기" : "다시 보기"}
            pressed={replayOpen}
            onClick={onToggleReplay}
          >
            <ReplayIcon />
          </ToggleButton>
          <DevToolsLink key={session.id} path={sessionPath(session)} />
          <TabLink
            label="실시간 화면을 새 탭에서 열기"
            href={apiUrl(`${sessionPath(session)}/v1/sessions/debug`)}
          >
            <ArrowUpRightIcon />
          </TabLink>
        </>
      )}
      <nav className="crumbs" aria-label="현재 위치">
        <span className="crumb-parent">세션</span>
        {session && (
          <>
            <ChevronRightIcon className="crumb-sep" />
            <span className="crumb-current" aria-current="page" title={session.id}>
              {session.id}
            </span>
            <CopyButton className="crumb-copy" value={session.id} label="세션 ID 복사" />
          </>
        )}
      </nav>
      <div className="top-bar-actions">
        {session?.status === "live" && (
          <ReleaseButton key={session.id} sessionId={session.id} onReleased={onReleased} />
        )}
        <NewSessionButton onStarted={onStarted} />
      </div>
    </header>
  );
}
