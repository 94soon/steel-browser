import { useState } from "react";
import { extendSession, restoreAiAccess, revokeAiAccess, type Session } from "../api";
import {
  describeWarning,
  formatActor,
  formatBytes,
  formatDate,
  formatDuration,
  formatEndReason,
  formatError,
  formatProxy,
  formatRemaining,
  formatTime,
  sessionPhase,
} from "../format";
import { ConfirmButton } from "./confirm-button";
import { CopyButton } from "./copy-button";

type Detail = {
  label: string;
  value: string;
  copy?: boolean;
};

/** The names of the limits, as in the rows below. */
const closesBy = {
  idle: "Idle timeout",
  timeout: "Timeout",
  chrome_update: "Chrome update",
  paused: "Pause",
};

const aiAccess = { on: "On", revoked: "Turned off", none: "None" };

function detailsFor(session: Session): Detail[][] {
  const ended = sessionPhase(session) === "ended";

  const address: Detail[] = [{ label: "ID", value: session.id, copy: true }];
  if (session.websocketUrl && !ended) {
    address.push({ label: "WebSocket URL", value: session.websocketUrl, copy: true });
  }

  const time: Detail[] = [
    { label: "Started", value: formatDate(session.createdAt) },
    { label: "Duration", value: formatDuration(session.duration) },
  ];
  const use: Detail[] = [];
  if (session.openedBy) use.push({ label: "Opened by", value: formatActor(session.openedBy) });
  if (session.lastUsedBy && session.lastUsedAt) {
    const time = formatTime(session.lastUsedAt).slice(0, 5);
    use.push({ label: "Last used", value: `${time} · ${formatActor(session.lastUsedBy)}` });
  }
  if (session.aiAccess && !ended) {
    if (session.control) {
      const holder = session.control === "person" ? "A person" : "The AI";
      use.push({ label: "In control", value: holder });
    }
    use.push({ label: "AI access", value: aiAccess[session.aiAccess] });
  }
  if (ended) {
    if (session.endedAt) time.push({ label: "Ended", value: formatDate(session.endedAt) });
    time.push({ label: "End reason", value: formatEndReason(session) });
    if (session.endedBy) time.push({ label: "Ended by", value: formatActor(session.endedBy) });
  } else {
    if (session.remaining !== undefined) {
      time.push({ label: "Time left", value: formatRemaining(session) });
    }
    if (session.closesBecause) {
      time.push({ label: "Closes by", value: closesBy[session.closesBecause] });
    }
    time.push({
      label: "Timeout",
      value: session.expiresAt ? formatDuration(session.timeout) : "None",
    });
    if (session.idleTimeout) {
      time.push({ label: "Idle timeout", value: formatDuration(session.idleTimeout) });
    }
  }

  const browser: Detail[] = [
    ...(session.chromeVersion ? [{ label: "Chrome", value: session.chromeVersion }] : []),
    {
      label: "Viewport",
      value: session.dimensions
        ? `${session.dimensions.width} × ${session.dimensions.height}`
        : "Default",
    },
    { label: "User agent", value: session.userAgent || "Default", copy: !!session.userAgent },
    { label: "Proxy", value: session.proxy ? formatProxy(session.proxy) : "None" },
  ];
  if (session.proxy) {
    const sent = formatBytes(session.proxyTxBytes ?? 0);
    const received = formatBytes(session.proxyRxBytes ?? 0);
    browser.push({ label: "Proxy traffic", value: `${sent} sent, ${received} received` });
  }
  browser.push({ label: "Selenium", value: session.isSelenium ? "On" : "Off" });

  const blocked = (session.warnings ?? []).map((warning, index) => ({
    label: index === 0 ? "Blocked" : `Blocked ${index + 1}`,
    value: describeWarning(warning),
  }));

  return [address, use, time, blocked, browser].filter((group) => group.length > 0);
}

function TurnOffAi({ sessionId, onDone }: { sessionId: string; onDone: () => void }) {
  return (
    <ConfirmButton
      className="fact-action"
      label="Turn off AI access"
      buttonLabel="Turn off"
      pendingLabel="Turning off…"
      description="The AI that opened this browser can no longer see, use or close it. A step that is already running still finishes. The browser stays open for you. You can turn it on again while the browser is open."
      onConfirm={() => revokeAiAccess(sessionId)}
      onDone={onDone}
    />
  );
}

function TurnOnAi({ sessionId, onDone }: { sessionId: string; onDone: () => void }) {
  return (
    <ConfirmButton
      className="fact-action"
      variant="primary"
      label="Turn on AI access"
      buttonLabel="Turn on"
      pendingLabel="Turning on…"
      description="The conversation that opened this browser can see, use and close it again, including everything you did in it since. Other conversations still can't."
      onConfirm={() => restoreAiAccess(sessionId)}
      onDone={onDone}
    />
  );
}

function AddTime({ sessionId, onDone }: { sessionId: string; onDone: () => void }) {
  const [state, setState] = useState<"ready" | "pending" | { error: string }>("ready");

  const add = async () => {
    setState("pending");
    try {
      await extendSession(sessionId);
      setState("ready");
      onDone();
    } catch (cause) {
      setState({ error: formatError(cause) });
    }
  };

  return (
    <>
      <button
        type="button"
        className="fact-action"
        disabled={state === "pending"}
        title="Keeps this browser open for 30 more minutes, even if nobody uses it"
        onClick={() => void add()}
      >
        Add 30 min
      </button>
      {typeof state === "object" && (
        <span className="fact-error" role="alert">
          {state.error}
        </span>
      )}
    </>
  );
}

export function Details({ session, onChanged }: { session: Session; onChanged: () => void }) {
  return detailsFor(session).map((group) => (
    <dl key={group[0]?.label} className="facts">
      {group.map(({ label, value, copy }) => (
        <div key={label} className="fact">
          <dt>{label}</dt>
          <dd>
            {copy ? (
              <CopyButton className="fact-copy" value={value} label={`Copy ${label}`}>
                <span className="fact-value">{value}</span>
              </CopyButton>
            ) : (
              <span className="fact-value" title={value}>
                {value}
              </span>
            )}
            {label === "Time left" && session.canExtend && (
              <AddTime key={session.id} sessionId={session.id} onDone={onChanged} />
            )}
            {label === "AI access" && session.aiAccess === "on" && (
              <TurnOffAi sessionId={session.id} onDone={onChanged} />
            )}
            {label === "AI access" && session.aiAccess === "revoked" && (
              <TurnOnAi sessionId={session.id} onDone={onChanged} />
            )}
          </dd>
        </div>
      ))}
    </dl>
  ));
}
