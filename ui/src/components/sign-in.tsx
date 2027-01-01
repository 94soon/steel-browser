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
        <h1 className="dialog-title">Browser sessions</h1>
        <label className="field">
          <span>API key</span>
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
            The API_KEY value in the server's .env file. It is cleared when you close this tab.
          </span>
        </label>
        {(wrong || invalid) && (
          <p className="dialog-error" role="alert">
            That key was not accepted.
          </p>
        )}
        <button type="submit" className="button" data-variant="primary">
          Continue
        </button>
      </form>
    </main>
  );
}
