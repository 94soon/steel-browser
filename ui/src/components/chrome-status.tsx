import { useId, useRef, useState, type ReactNode } from "react";
import { cancelSwitch, switchChrome, type SessionList } from "../api";
import { formatError, sessionPhase } from "../format";
import { InfoIcon } from "./icons";

type Action = { label: string; run: () => Promise<unknown>; danger?: boolean };

function RailDialog({
  label,
  title,
  children,
  actions = [],
  onDone,
}: {
  label: string;
  title: string;
  children: ReactNode;
  actions?: Action[];
  onDone: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (run: Action["run"]) => {
    setPending(true);
    setError(null);
    try {
      await run();
      dialog.current?.close();
      onDone();
    } catch (cause) {
      setError(formatError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="rail-item"
        aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}
      >
        <InfoIcon />
        <span className="rail-item-label">{label}</span>
      </button>
      <dialog
        ref={dialog}
        className="dialog"
        data-size="small"
        aria-labelledby={id}
        onClose={() => setError(null)}
      >
        <div className="dialog-head">
          <h2 id={id} className="dialog-title">
            {title}
          </h2>
          <p className="dialog-description">{children}</p>
          {error && (
            <p className="dialog-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="dialog-foot">
          <button type="button" className="button" onClick={() => dialog.current?.close()}>
            {actions.length > 0 ? "Cancel" : "Close"}
          </button>
          {actions.map(({ label, run, danger }) => (
            <button
              key={label}
              type="button"
              className="button"
              data-variant={danger ? "danger" : undefined}
              disabled={pending}
              onClick={() => void start(run)}
            >
              {label}
            </button>
          ))}
        </div>
      </dialog>
    </>
  );
}

/** What there is to know or do about Chrome's version. Shows nothing most of the time. */
export function ChromeStatus({ list, onChanged }: { list: SessionList; onChanged: () => void }) {
  const { chrome, sessions } = list;
  if (!chrome) return null;
  const { installed, newest } = chrome;
  const live = sessions.filter((session) => sessionPhase(session) === "live");
  const others = live.filter(({ chromeVersion }) => chromeVersion !== installed);
  const closing = live.filter(({ closesBecause }) => closesBecause === "chrome_update");
  const browsers = (count: number) => `${count} browser${count === 1 ? "" : "s"}`;

  return (
    <>
      {newest && newest !== installed && (
        <RailDialog
          label="New Chrome available"
          title={`Chrome ${newest} is available`}
          onDone={onChanged}
        >
          New browsers use Chrome {installed}. To update, run ./update-chrome.sh in the manager
          folder on the computer that runs this server. It tries the new Chrome first. Open browsers
          stay open and keep the Chrome they have.
        </RailDialog>
      )}
      {closing.length > 0 ? (
        <RailDialog
          label={`Closing ${browsers(closing.length)}`}
          title={`Closing ${browsers(closing.length)} for another Chrome`}
          actions={[
            { label: "Keep open", run: cancelSwitch },
            { label: "Close now", run: () => switchChrome(0), danger: true },
          ]}
          onDone={onChanged}
        >
          The list shows how much time is left. What is running then gets up to one minute to
          finish.
        </RailDialog>
      ) : (
        others.length > 0 && (
          <RailDialog
            label={`${browsers(others.length)} on another Chrome`}
            title={`Close ${browsers(others.length)} on another Chrome?`}
            actions={[
              { label: "Close in 5 min", run: () => switchChrome(5), danger: true },
              { label: "Close now", run: () => switchChrome(0), danger: true },
            ]}
            onDone={onChanged}
          >
            New browsers use Chrome {installed}. Others can usually stay until they close by
            themselves. Close them if their Chrome has a serious security problem. Their sign-ins,
            pages and logs are deleted, and nothing moves to a new browser. This can't be undone.
          </RailDialog>
        )
      )}
    </>
  );
}
