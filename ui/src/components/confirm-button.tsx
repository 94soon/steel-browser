import { useId, useRef, useState } from "react";
import { formatError } from "../format";

/** A button that asks first. Red by default, for something that closes or takes away. */
export function ConfirmButton({
  label,
  pendingLabel,
  description,
  className,
  variant = "danger",
  buttonLabel = label,
  onConfirm,
  onDone,
}: {
  label: string;
  pendingLabel: string;
  description: string;
  className: string;
  variant?: "danger" | "primary";
  /** What the button itself says, when that is shorter than the dialog's title. */
  buttonLabel?: string;
  onConfirm: () => Promise<unknown>;
  onDone: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setPending(true);
    setError(null);
    try {
      await onConfirm();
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
        className={className}
        data-variant={variant}
        aria-haspopup="dialog"
        aria-label={label}
        onClick={() => dialog.current?.showModal()}
      >
        {buttonLabel}
      </button>
      <dialog
        ref={dialog}
        className="dialog"
        data-size="small"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-description`}
        onClose={() => setError(null)}
      >
        <div className="dialog-head">
          <h2 id={`${id}-title`} className="dialog-title">
            {label}
          </h2>
          <p id={`${id}-description`} className="dialog-description">
            {description}
          </p>
          {error && (
            <p className="dialog-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="dialog-foot">
          <button
            type="button"
            className="button"
            disabled={pending}
            onClick={() => dialog.current?.close()}
          >
            Cancel
          </button>
          <button
            type="button"
            className="button"
            data-variant={variant}
            disabled={pending}
            onClick={() => void confirm()}
          >
            {pending ? pendingLabel : label}
          </button>
        </div>
      </dialog>
    </>
  );
}
