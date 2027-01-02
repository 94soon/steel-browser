import type { Session } from "../api";
import {
  formatBytes,
  formatDate,
  formatDuration,
  formatEndReason,
  formatProxy,
  sessionPhase,
} from "../format";
import { CopyButton } from "./copy-button";

type Detail = {
  label: string;
  value: string;
  copy?: boolean;
};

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
  if (ended) {
    if (session.endedAt) time.push({ label: "Ended", value: formatDate(session.endedAt) });
    time.push({ label: "End reason", value: formatEndReason(session) });
  } else {
    time.push({
      label: "Timeout",
      value: session.expiresAt ? formatDuration(session.timeout) : "None",
    });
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

  return [address, time, browser];
}

export function Details({ session }: { session: Session }) {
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
          </dd>
        </div>
      ))}
    </dl>
  ));
}
