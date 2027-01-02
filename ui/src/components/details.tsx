import { restoreAiAccess, revokeAiAccess, type Session } from "../api";
import {
  formatActor,
  formatBytes,
  formatDate,
  formatDuration,
  formatEndReason,
  formatProxy,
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
    use.push({ label: "AI access", value: aiAccess[session.aiAccess] });
  }
  if (ended) {
    if (session.endedAt) time.push({ label: "Ended", value: formatDate(session.endedAt) });
    time.push({ label: "End reason", value: formatEndReason(session) });
    if (session.endedBy) time.push({ label: "Ended by", value: formatActor(session.endedBy) });
  } else {
    time.push({
      label: "Timeout",
      value: session.expiresAt ? formatDuration(session.timeout) : "None",
    });
    if (session.idleTimeout) {
      time.push({ label: "Idle timeout", value: formatDuration(session.idleTimeout) });
    }
  }

  const browser: Detail[] = [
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

  return [address, use, time, browser].filter((group) => group.length > 0);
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
