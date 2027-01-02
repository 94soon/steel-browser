import { useState } from "react";
import { pauseAll, type Session } from "../api";
import { formatError } from "../format";
import { PauseIcon } from "./icons";

/** Stops every browser at once. Each goes on only when a person resumes it. */
export function PauseAll({ sessions, onChanged }: { sessions: Session[]; onChanged: () => void }) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const running = sessions.filter(
    ({ status, pauseTimeout, pausedBy }) =>
      status === "live" && pauseTimeout !== undefined && pausedBy !== "person",
  );
  if (running.length === 0 && !problem) return null;

  const pause = async () => {
    setPending(true);
    setProblem(null);
    try {
      const { failed } = await pauseAll();
      if (failed.length > 0) {
        const count = failed.length === 1 ? "1 browser is" : `${failed.length} browsers are`;
        setProblem(`${count} still busy or too old to pause.`);
      }
    } catch (cause) {
      setProblem(formatError(cause));
    } finally {
      setPending(false);
      onChanged();
    }
  };

  return (
    <>
      <button
        type="button"
        className="rail-item"
        disabled={pending}
        title="The AI can't go on in any of them until you resume it"
        onClick={() => void pause()}
      >
        <PauseIcon />
        <span className="rail-item-label">{pending ? "Pausing…" : "Pause all browsers"}</span>
      </button>
      {problem && (
        <p className="rail-problem" role="alert">
          {problem}
        </p>
      )}
    </>
  );
}
