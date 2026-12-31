import { useState, type FormEvent } from "react";
import { setApiKey } from "../api";
import { WindowIcon } from "./icons";

export function SignIn({ wrong, onSubmit }: { wrong: boolean; onSubmit: () => void }) {
  const [invalid, setInvalid] = useState(false);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const key = String(new FormData(event.currentTarget).get("key") ?? "").trim();
    // Anything else can't be sent in a header, and no key has it.
    if (!/^[\x21-\x7e]+$/.test(key)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setApiKey(key);
    onSubmit();
  };

  return (
    <main className="sign-in">
      <form className="sign-in-form" onSubmit={submit}>
        <WindowIcon className="sign-in-mark" />
        <h1 className="dialog-title">브라우저 세션</h1>
        <label className="field">
          <span>비밀 키</span>
          <input
            className="input"
            name="key"
            type="password"
            autoComplete="current-password"
            aria-describedby="key-hint"
            autoFocus
            required
          />
          <span id="key-hint" className="field-hint">
            서버의 .env 파일에 있는 API_KEY예요. 이 탭을 닫으면 지워져요.
          </span>
        </label>
        {(wrong || invalid) && (
          <p className="dialog-error" role="alert">
            비밀 키가 맞지 않아요.
          </p>
        )}
        <button type="submit" className="button" data-variant="primary">
          열기
        </button>
      </form>
    </main>
  );
}
