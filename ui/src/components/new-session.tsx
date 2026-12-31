import { useRef, useState, type FormEvent } from "react";
import { createSession, type Session } from "../api";
import { formatError } from "../format";
import { KeyChip } from "./key-chip";
import { Segmented } from "./segmented";

type Device = "desktop" | "mobile";

const devices = [
  { value: "desktop", label: "PC" },
  { value: "mobile", label: "모바일" },
] as const;

const timeouts = [
  { minutes: 10, label: "10분 뒤" },
  { minutes: 30, label: "30분 뒤" },
  { minutes: 60, label: "1시간 뒤" },
  { minutes: 240, label: "4시간 뒤" },
  { minutes: 720, label: "12시간 뒤" },
];

export function NewSessionButton({ onStarted }: { onStarted: (session: Session) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [device, setDevice] = useState<Device>("desktop");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const text = (name: string) => String(data.get(name) ?? "").trim() || undefined;
    const width = text("width");
    const height = text("height");
    if (Boolean(width) !== Boolean(height)) {
      setError("너비와 높이를 모두 넣거나 모두 비워 두세요.");
      return;
    }

    setPending(true);
    setError(null);
    try {
      const session = await createSession({
        timeout: Number(data.get("timeout")) * 60_000,
        deviceConfig: { device },
        dimensions: width && height ? { width: Number(width), height: Number(height) } : undefined,
        userAgent: text("userAgent"),
        proxyUrl: text("proxyUrl"),
        blockAds: data.get("blockAds") === "on",
      });
      dialog.current?.close();
      form.reset();
      setDevice("desktop");
      onStarted(session);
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
        className="button"
        data-variant="primary"
        data-shortcut="s"
        aria-keyshortcuts="S"
        aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}
      >
        새 세션
        <KeyChip k="S" />
      </button>
      <dialog
        ref={dialog}
        className="dialog"
        aria-labelledby="new-session-title"
        aria-describedby="new-session-description"
        onClose={() => setError(null)}
      >
        <form className="dialog-form" onSubmit={(event) => void submit(event)}>
          <div className="dialog-head">
            <h2 id="new-session-title" className="dialog-title">
              새 세션 시작
            </h2>
            <p id="new-session-description" className="dialog-description">
              브라우저를 하나 더 띄워요. 실행 중인 다른 세션은 그대로 있어요.
            </p>
          </div>
          <div className="dialog-body">
            <label className="field">
              <span>자동 종료</span>
              <select className="input" name="timeout" defaultValue={30}>
                {timeouts.map(({ minutes, label }) => (
                  <option key={minutes} value={minutes}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <div className="field">
              <span>기기</span>
              <Segmented label="기기" value={device} onChange={setDevice} options={devices} />
            </div>
            <div className="field" role="group" aria-labelledby="viewport-label">
              <span id="viewport-label">화면 크기</span>
              <div className="viewport-inputs">
                <input
                  className="input"
                  name="width"
                  type="number"
                  inputMode="numeric"
                  min={320}
                  max={7680}
                  placeholder="1920"
                  aria-label="너비"
                />
                <span aria-hidden="true">×</span>
                <input
                  className="input"
                  name="height"
                  type="number"
                  inputMode="numeric"
                  min={240}
                  max={4320}
                  placeholder="1080"
                  aria-label="높이"
                />
              </div>
              <p className="field-hint">비워 두면 기본 크기를 써요.</p>
            </div>
            <label className="field">
              <span>User agent</span>
              <input
                className="input"
                name="userAgent"
                placeholder="기본값"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="field">
              <span>프록시 주소</span>
              <input
                className="input"
                name="proxyUrl"
                type="url"
                placeholder="http://user:pass@host:port"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="switch-row">
              <span className="switch-text">
                <span>광고 차단</span>
                <span className="field-hint">알려진 광고 서버의 요청을 막아요.</span>
              </span>
              <input
                className="switch"
                name="blockAds"
                type="checkbox"
                role="switch"
                defaultChecked
              />
            </label>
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
            <button type="submit" className="button" data-variant="primary" disabled={pending}>
              {pending ? "시작하는 중…" : "시작"}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
