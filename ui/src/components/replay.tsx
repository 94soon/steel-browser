import { unpack } from "@rrweb/packer/unpack";
import { EventType, Replayer } from "rrweb";
import "rrweb/dist/style.css";
import { useEffect, useRef, useState } from "react";
import { getRecording, type RecordedEvent } from "../api";
import { formatDuration } from "../format";
import { PauseIcon, PlayIcon } from "./icons";
import { Notice } from "./notice";
import { Segmented } from "./segmented";

const SEEK_STEP_MS = 10;

type Tab = {
  id: string;
  href: string;
  events: RecordedEvent[];
};

type RecordingState = {
  status: "loading" | "ready" | "unavailable";
  truncated: boolean;
};

function pageHref(event: RecordedEvent | undefined): string | null {
  if (event === undefined) return null;
  try {
    const unpacked = typeof event === "string" ? unpack(event) : event;
    return unpacked.type === EventType.Meta ? unpacked.data.href : null;
  } catch {
    return null;
  }
}

function snapshotOffset(replayer: Replayer): number {
  const { events } = replayer.service.state.context;
  const snapshot = events.find((event) => event.type === EventType.FullSnapshot);
  return snapshot && events[0] ? snapshot.timestamp - events[0].timestamp : 0;
}

function useRecording(sessionId: string, intervalMs = 1000) {
  const tabs = useRef<Tab[]>([]);
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<RecordingState>({ status: "loading", truncated: false });

  useEffect(() => {
    const controller = new AbortController();
    let after = 0;
    let timer: number | undefined;
    tabs.current = [];

    const poll = async () => {
      if (document.visibilityState === "visible") {
        try {
          const page = await getRecording(sessionId, after, controller.signal);
          if (!page) {
            setState({ status: "unavailable", truncated: false });
            return;
          }
          after = page.next;
          for (const batch of page.batches) {
            const id = String(batch.tabId);
            let tab = tabs.current.find((candidate) => candidate.id === id);
            if (!tab) {
              const href = pageHref(batch.events[0]);
              if (href === null) continue;
              tab = { id, href, events: [] };
              tabs.current.push(tab);
            }
            for (const event of batch.events) tab.events.push(event);
          }
          if (page.batches.length > 0) setVersion((value) => value + 1);
          setState({ status: "ready", truncated: page.truncated });
        } catch {
          if (controller.signal.aborted) return;
        }
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, intervalMs);
    };

    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [sessionId, intervalMs]);

  return { tabs: tabs.current, version, ...state };
}

function Player({
  events,
  version,
  truncated,
}: {
  events: RecordedEvent[];
  version: number;
  truncated: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const replayer = useRef<Replayer | null>(null);
  const fed = useRef(0);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [scale, setScale] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [total, setTotal] = useState(0);

  useEffect(() => {
    const current = replayer.current;
    if (current) {
      for (const event of events.slice(fed.current)) current.addEvent(event);
    } else if (root.current) {
      const created = new Replayer(events, {
        root: root.current,
        unpackFn: unpack,
        mouseTail: false,
        showWarning: false,
      });
      created.on("resize", (dimension) => setSize(dimension as { width: number; height: number }));
      created.on("finish", () => setPlaying(false));
      created.pause(0);
      replayer.current = created;
    }
    fed.current = events.length;
    void Promise.resolve().then(() => setTotal(replayer.current?.getMetaData().totalTime ?? 0));
  }, [events, version]);

  useEffect(
    () => () => {
      replayer.current?.destroy();
      replayer.current = null;
    },
    [],
  );

  useEffect(() => {
    const element = viewport.current;
    if (!element || size.width === 0 || size.height === 0) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setScale(Math.min(width / size.width, height / size.height));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [size]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      if (replayer.current) setTime(replayer.current.getCurrentTime());
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [playing]);

  const toggle = () => {
    const current = replayer.current;
    if (!current) return;
    if (playing) {
      current.pause();
      setTime(current.getCurrentTime());
      setPlaying(false);
    } else {
      current.play(time >= total ? 0 : time);
      setPlaying(true);
    }
  };

  const seek = (offset: number) => {
    const current = replayer.current;
    if (!current) return;
    const target =
      offset > total - SEEK_STEP_MS ? total + 1 : Math.max(offset, snapshotOffset(current) + 1);
    if (playing) current.play(target);
    else current.pause(target);
    setTime(offset);
  };

  const playLabel = playing ? "멈춤" : "재생";

  return (
    <>
      <div ref={viewport} className="replay-viewport">
        <div
          ref={root}
          className="replay-root"
          style={{
            width: size.width,
            height: size.height,
            transform: `translate(-50%, -50%) scale(${scale})`,
          }}
        />
      </div>
      <div className="replay-controls">
        <button
          type="button"
          className="round-button"
          aria-label={playLabel}
          title={playLabel}
          onClick={toggle}
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <input
          type="range"
          className="replay-scrubber"
          aria-label="재생 위치"
          min={0}
          max={total}
          step={SEEK_STEP_MS}
          value={Math.min(time, total)}
          onChange={(event) => seek(Number(event.target.value))}
        />
        <span className="replay-time">
          {formatDuration(time)} / {formatDuration(total)}
        </span>
        {truncated && (
          <span
            className="replay-note"
            title="기록이 한도를 넘어 그 뒤의 내용은 저장되지 않았어요."
          >
            기록 한도에 도달함
          </span>
        )}
      </div>
    </>
  );
}

export function Replay({ sessionId }: { sessionId: string }) {
  const { tabs, version, status, truncated } = useRecording(sessionId);
  const [selected, setSelected] = useState<string | null>(null);
  const tab = tabs.find((candidate) => candidate.id === selected) ?? tabs[0];

  if (status === "loading") {
    return (
      <div className="player">
        <Notice title="기록을 불러오는 중" busy />
      </div>
    );
  }

  if (status === "unavailable") {
    return (
      <div className="player">
        <Notice title="다시 보기가 없어요">이 세션에는 기록이 없어요.</Notice>
      </div>
    );
  }

  if (!tab || tab.events.length < 2) {
    return (
      <div className="player">
        <Notice title="아직 기록된 내용이 없어요">페이지가 열리면 여기에 나타나요.</Notice>
      </div>
    );
  }

  return (
    <div className="player replay">
      {tabs.length > 1 && (
        <div className="replay-tabs">
          <Segmented
            label="기록된 탭"
            value={tab.id}
            onChange={setSelected}
            options={tabs.map(({ id, href }, index) => ({
              value: id,
              label: <span title={href}>탭 {index + 1}</span>,
            }))}
          />
        </div>
      )}
      <Player key={tab.id} events={tab.events} version={version} truncated={truncated} />
    </div>
  );
}
