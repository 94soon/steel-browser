import { useEffect, useState } from "react";
import { hasApiKey, setApiKey, type Session } from "./api";
import { Details } from "./components/details";
import { Notice } from "./components/notice";
import { Rail, type ApiStatus } from "./components/rail";
import { SessionConsole } from "./components/session-console";
import { SignIn } from "./components/sign-in";
import { Stage } from "./components/stage";
import { TopBar } from "./components/top-bar";
import { sessionPhase } from "./format";
import { useSelectedSession, useSessions, useShortcutKeys, useStoredToggle } from "./hooks";

const NARROW = "(max-width: 900px)";

function SessionView({
  session,
  consoleOpen,
  replayOpen,
}: {
  session: Session;
  consoleOpen: boolean;
  replayOpen: boolean;
}) {
  switch (sessionPhase(session)) {
    case "starting":
      return <Notice title="브라우저를 시작하는 중" busy />;
    case "ended":
      return (
        <div className="ended">
          <Notice title="끝난 세션이에요">
            로그와 다시 보기는 세션이 끝나면 함께 지워져요.
            {session.error && <code className="ended-error">{session.error}</code>}
          </Notice>
          <div className="stage-details">
            <Details session={session} />
          </div>
        </div>
      );
    case "live":
      return (
        <div className="workspace">
          <SessionConsole session={session} hidden={!consoleOpen} />
          <Stage session={session} replayOpen={replayOpen} />
        </div>
      );
  }
}

export function App() {
  const { list, signIn, offline, refresh } = useSessions();
  const [selectedId, select] = useSelectedSession();
  const [railOpen, toggleRail] = useStoredToggle(
    "steel-browser:rail",
    !window.matchMedia(NARROW).matches,
  );
  const [consoleOpen, toggleConsole] = useStoredToggle("steel-browser:console", true);
  const [replayOpen, setReplayOpen] = useState(false);
  useShortcutKeys();

  // Picks one session and stays on it, so that a session an AI starts doesn't take over the view.
  const selected = list?.sessions.find((session) => session.id === selectedId);
  const fallbackId =
    list && !selected
      ? list.sessions.find((session) => sessionPhase(session) !== "ended")?.id
      : undefined;
  useEffect(() => {
    if (fallbackId) select(fallbackId);
  }, [fallbackId, select]);

  if (signIn) return <SignIn wrong={signIn === "wrong"} onSubmit={refresh} />;

  const status: ApiStatus = offline
    ? list
      ? "reconnecting"
      : "offline"
    : list
    ? "online"
    : "connecting";

  const show = (id: string) => {
    select(id);
    setReplayOpen(false);
    if (railOpen && window.matchMedia(NARROW).matches) toggleRail();
  };

  return (
    <div className="shell" data-rail={railOpen ? "open" : "closed"}>
      {railOpen && (
        <Rail
          status={status}
          list={list}
          selectedId={selected?.id}
          onSelect={show}
          onCollapse={toggleRail}
          onSignOut={
            hasApiKey()
              ? () => {
                  setApiKey(null);
                  refresh();
                }
              : undefined
          }
        />
      )}
      <div className="body">
        <main className="panel">
          <TopBar
            session={selected}
            railOpen={railOpen}
            onToggleRail={toggleRail}
            consoleOpen={consoleOpen}
            onToggleConsole={toggleConsole}
            replayOpen={replayOpen}
            onToggleReplay={() => setReplayOpen((open) => !open)}
            onStarted={(session) => {
              show(session.id);
              refresh();
            }}
            onReleased={refresh}
          />
          {selected ? (
            <SessionView
              key={selected.id}
              session={selected}
              consoleOpen={consoleOpen}
              replayOpen={replayOpen}
            />
          ) : status === "offline" ? (
            <Notice title="서버에 연결할 수 없어요">
              서버가 켜져 있는지 확인하세요. 다시 연결되면 화면이 저절로 돌아와요.
            </Notice>
          ) : list ? (
            <Notice title="실행 중인 브라우저가 없어요">
              새 세션을 누르거나, 연결된 AI에게 브라우저를 열어 달라고 하세요.
            </Notice>
          ) : (
            <Notice title="연결하는 중" busy />
          )}
        </main>
      </div>
    </div>
  );
}
