import type { Session } from "../api";
import {
  formatBytes,
  formatDate,
  formatDuration,
  formatEndReason,
  formatProxy,
  formatRemaining,
  sessionPhase,
} from "../format";
import { CopyButton } from "./copy-button";

type Detail = {
  label: string;
  value: string;
  copy?: boolean;
};

function detailsFor(session: Session): Detail[] {
  const details: Detail[] = [{ label: "ID", value: session.id, copy: true }];

  const ended = sessionPhase(session) === "ended";
  if (session.websocketUrl && !ended) {
    details.push({ label: "CDP 주소", value: session.websocketUrl, copy: true });
  }

  details.push(
    { label: "시작", value: formatDate(session.createdAt) },
    { label: "사용 시간", value: formatDuration(session.duration) },
  );
  if (ended) {
    details.push({ label: "종료 이유", value: formatEndReason(session) });
  } else {
    details.push({
      label: "자동 종료",
      value: session.expiresAt ? formatRemaining(session.expiresAt) : "없음",
    });
  }
  details.push(
    {
      label: "화면 크기",
      value: session.dimensions
        ? `${session.dimensions.width} × ${session.dimensions.height}`
        : "기본값",
    },
    { label: "User agent", value: session.userAgent || "기본값", copy: !!session.userAgent },
    { label: "프록시", value: session.proxy ? formatProxy(session.proxy) : "없음" },
  );

  if (session.proxy) {
    const sent = formatBytes(session.proxyTxBytes ?? 0);
    const received = formatBytes(session.proxyRxBytes ?? 0);
    details.push({ label: "프록시 사용량", value: `보냄 ${sent}, 받음 ${received}` });
  }
  if (session.isSelenium) details.push({ label: "Selenium", value: "사용" });

  return details;
}

export function Details({ session }: { session: Session }) {
  return (
    <dl className="details-grid">
      {detailsFor(session).map(({ label, value, copy }) => (
        <div key={label} className="detail-card">
          <dt>{label}</dt>
          <dd>
            {copy ? (
              <CopyButton className="detail-copy" value={value} label={`${label} 복사`}>
                <span className="detail-value">{value}</span>
              </CopyButton>
            ) : (
              <span className="detail-value" title={value}>
                {value}
              </span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}
