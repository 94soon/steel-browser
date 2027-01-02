import { useEffect, useState } from "react";
import { hasApiKey, setApiKey, type Session } from "./api";
import { Paused } from "./components/control-bar";
import { Details } from "./components/details";
import { Notice } from "./components/notice";
import { Rail, RailStub, type ApiStatus } from "./components/rail";
import { SidePanel, SIDES, type Side } from "./components/side-panel";
import { SignIn } from "./components/sign-in";
import { Stage } from "./components/stage";
import { TopBar } from "./components/top-bar";
import { sessionPhase } from "./format";
import {
  useMediaQuery,
  useOpenPages,
  useSelectedSession,
  useSessions,
  useShortcutKeys,
  useStored,
  type OpenPage,
} from "./hooks";

// The same widths as in app.css.
const NARROW = "(max-width: 900px)";
const ROOM_FOR_RAIL = "(min-width: 1100px)";

function SessionView({
  session,
  page,
  serverStartedAt,
  side,
  replayOpen,
  onErrorsChange,
  onChanged,
}: {
  session: Session;
  page: OpenPage | undefined;
  serverStartedAt: string | undefined;
  side: Side;
  replayOpen: boolean;
  onErrorsChange: (hasErrors: boolean) => void;
  onChanged: () => void;
}) {
  switch (sessionPhase(session)) {
    case "starting":
      return <Notice title="Starting the browser" busy />;
    case "ended":
      return (
        <div className="ended">
          <Notice title="Session ended">
            Logs and replay are deleted when a session ends.
            {session.error && <code className="ended-error">{session.error}</code>}
          </Notice>
          <div className="ended-details">
            <Details session={session} onChanged={onChanged} />
          </div>
        </div>
      );
    case "live":
      if (session.pausedAt) {
        return (
          <div className="ended">
            <Paused session={session} onChanged={onChanged} />
            <div className="ended-details">
              <Details session={session} onChanged={onChanged} />
            </div>
          </div>
        );
      }
      return (
        <div className="workspace">
          <SidePanel
            session={session}
            side={side}
            origin={page && URL.canParse(page.url) ? new URL(page.url).origin : undefined}
            onErrorsChange={onErrorsChange}
            onChanged={onChanged}
          />
          <Stage
            session={session}
            serverStartedAt={serverStartedAt}
            replayOpen={replayOpen}
            onChanged={onChanged}
          />
        </div>
      );
  }
}

export function App() {
  const { list, signIn, offline, refresh } = useSessions();
  const [selectedId, select] = useSelectedSession();
  const narrow = useMediaQuery(NARROW);
  const roomy = useMediaQuery(ROOM_FOR_RAIL);
  const [rail, setRail] = useStored(
    "steel-browser:sidebar",
    ["open", "closed"],
    roomy ? "open" : "closed",
  );
  // On a phone the list covers the page, so it opens only when asked for.
  const [listOpen, setListOpen] = useState(false);
  const [side, setSide] = useStored<Side>("steel-browser:side", SIDES, "logs");
  const [hasErrors, setHasErrors] = useState(false);
  const [replayOpen, setReplayOpen] = useState(false);
  useShortcutKeys();

  const pages = useOpenPages(
    list?.sessions
      .filter((session) => sessionPhase(session) === "live" && !session.pausedAt)
      .map((session) => session.id) ?? [],
  );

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

  const railOpen = narrow ? listOpen : rail === "open";
  const live = selected && sessionPhase(selected) === "live" && !selected.pausedAt;
  const page = selected && pages[selected.id];

  const show = (id: string) => {
    select(id);
    setReplayOpen(false);
    setListOpen(false);
  };

  return (
    <div className="shell">
      {railOpen ? (
        <Rail
          status={status}
          list={list}
          pages={pages}
          narrow={narrow}
          selectedId={selected?.id}
          onChanged={refresh}
          onSelect={show}
          onCollapse={() => (narrow ? setListOpen(false) : setRail("closed"))}
          onSignOut={
            hasApiKey()
              ? () => {
                  setApiKey(null);
                  refresh();
                }
              : undefined
          }
        />
      ) : (
        !narrow && <RailStub onExpand={() => setRail("open")} />
      )}
      <div className="body">
        <main className="panel" data-side={live ? side : undefined}>
          <TopBar
            session={selected}
            page={page}
            narrow={narrow}
            shortId={!roomy}
            side={side}
            onSideChange={setSide}
            hasErrors={hasErrors}
            replayOpen={replayOpen}
            onToggleReplay={() => setReplayOpen((open) => !open)}
            onShowList={() => setListOpen(true)}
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
              page={page}
              serverStartedAt={list?.serverStartedAt}
              side={side}
              replayOpen={replayOpen}
              onErrorsChange={setHasErrors}
              onChanged={refresh}
            />
          ) : status === "offline" ? (
            <Notice title="Can't reach the server">
              Check that it is running. This page comes back by itself.
            </Notice>
          ) : list ? (
            <Notice title="No session">Start one, or ask your AI to open a browser.</Notice>
          ) : (
            <Notice title="Connecting" busy />
          )}
        </main>
      </div>
    </div>
  );
}
