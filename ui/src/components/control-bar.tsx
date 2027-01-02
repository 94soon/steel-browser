import { useState } from "react";
import {
  answerDialog,
  handBack,
  pauseSession,
  resumeSession,
  takeControl,
  type Session,
} from "../api";
import { describeWarning, formatError, formatPause, needsPerson } from "../format";

type Action = { label: string; run: (id: string) => Promise<unknown> };

function useAction(sessionId: string, onDone: () => void) {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const start = async ({ label, run }: Action) => {
    setPending(label);
    setError(null);
    try {
      await run(sessionId);
      onDone();
    } catch (cause) {
      setError(formatError(cause));
    } finally {
      setPending(null);
    }
  };
  return { pending, error, start };
}

const pause: Action = { label: "Pause", run: pauseSession };
const resume: Action = { label: "Resume", run: resumeSession };
const accept = (dialog: string): Action => ({ label: "OK", run: answerDialog(dialog, "accept") });
const dismiss = (dialog: string): Action => ({
  label: "Cancel",
  run: answerDialog(dialog, "dismiss"),
});
const take: Action = { label: "Take control", run: takeControl };
const giveBack: Action = { label: "Hand back to AI", run: handBack };

/** Who uses the browser, and the buttons that change it. Only for browsers that an AI uses. */
export function ControlBar({ session, onChanged }: { session: Session; onChanged: () => void }) {
  const { pending, error, start } = useAction(session.id, onChanged);
  const [seen, setSeen] = useState<string>();
  const person = session.control === "person";
  const needs = person ? undefined : needsPerson(session);
  const dialog = person ? session.dialog : undefined;
  const warning = session.warnings?.[0];

  return (
    <>
      {session.control && (
        <div className="control-bar" data-attention={Boolean(needs) || undefined} role="status">
          <p className="control-text">
            {person
              ? "You have control. The AI waits and can't see this."
              : needs ?? "The AI is using this browser. Take control to click or type."}
            {error && <span className="control-error"> {error}</span>}
          </p>
          {(person ? [giveBack] : [pause, take]).map((action) => (
            <button
              key={action.label}
              type="button"
              className="pill-button"
              disabled={pending !== null}
              onClick={() => void start(action)}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
      {dialog && (
        <div className="control-bar" data-attention={true} role="alert">
          <p className="control-text">
            {dialog.type === "beforeunload"
              ? "Leave this page?"
              : `The page asks: ${dialog.message}`}
          </p>
          {(dialog.type === "alert" ? [accept] : [dismiss, accept])
            .map((answer) => answer(dialog.id))
            .map((action) => (
              <button
                key={action.label}
                type="button"
                className="pill-button"
                disabled={pending !== null}
                onClick={() => void start(action)}
              >
                {action.label}
              </button>
            ))}
        </div>
      )}
      {warning && warning.at !== seen && (
        <div className="control-bar" data-attention={true} role="alert">
          <p className="control-text">{describeWarning(warning)}</p>
          <button type="button" className="pill-button" onClick={() => setSeen(warning.at)}>
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}

/** In place of the live view, because a paused browser shows nothing. */
export function Paused({ session, onChanged }: { session: Session; onChanged: () => void }) {
  const { pending, error, start } = useAction(session.id, onChanged);
  return (
    <div className="notice">
      <h2 className="notice-title">Paused</h2>
      <p className="notice-body">{formatPause(session)}</p>
      <button
        type="button"
        className="pill-button"
        disabled={pending !== null}
        onClick={() => void start(resume)}
      >
        {pending ? "Resuming…" : resume.label}
      </button>
      {error && (
        <p className="control-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
