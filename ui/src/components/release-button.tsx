import { useRef, useState } from "react";
import { releaseSession } from "../api";
import { formatError } from "../format";

export function ReleaseButton({
  sessionId,
  onReleased,
}: {
  sessionId: string;
  onReleased: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const release = async () => {
    setPending(true);
    setError(null);
    try {
      await releaseSession(sessionId);
      dialog.current?.close();
      onReleased();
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
        className="pill-button"
        data-variant="danger"
        aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}
      >
        세션 종료
      </button>
      <dialog
        ref={dialog}
        className="dialog"
        data-size="small"
        aria-labelledby="release-title"
        aria-describedby="release-description"
        onClose={() => setError(null)}
      >
        <div className="dialog-head">
          <h2 id="release-title" className="dialog-title">
            세션을 종료할까요?
          </h2>
          <p id="release-description" className="dialog-description">
            브라우저를 닫고 로그인 상태, 로그, 다시 보기를 모두 지워요. 되돌릴 수 없어요.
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
            취소
          </button>
          <button
            type="button"
            className="button"
            data-variant="danger"
            disabled={pending}
            onClick={() => void release()}
          >
            {pending ? "종료하는 중…" : "종료"}
          </button>
        </div>
      </dialog>
    </>
  );
}
