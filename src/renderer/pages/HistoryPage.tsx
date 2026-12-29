import { useEffect, useRef, useState } from "react";
import type { RotationView } from "../../main/rotation";
import type { LogEvent } from "../../main/types";
import { Page, Section } from "../components/ui";
import { count } from "../lib/api";

const MAX_LOGS = 500;

const LEVEL_COLOR: Partial<Record<LogEvent["level"], string>> = {
  warn: "font-semibold text-ink",
  error: "text-danger",
  fatal: "text-danger",
};

export default function HistoryPage({ rotation }: { rotation: RotationView }) {
  const finished = rotation.items
    .filter((i) => i.last)
    .sort((a, b) => b.last!.finishedAt.localeCompare(a.last!.finishedAt));

  return (
    <Page>
      <Section title="지난 수집">
        {finished.length === 0 && <p className="px-6 pb-4 text-sub">아직 다 모은 카테고리가 없어요</p>}
        {finished.map(({ id, name, last }) => (
          <div key={id} className="px-6 py-3">
            <div className="flex justify-between gap-3">
              <span className="font-semibold">{name}</span>
              <span>{count(last!.saved)}곳</span>
            </div>
            <p className="text-[15px] text-sub">
              {new Date(last!.finishedAt).toLocaleDateString("ko-KR", { month: "long", day: "numeric" })} 완료
            </p>
            {last!.missed.length > 0 && (
              <p className="text-[15px] text-danger">못 모은 동: {last!.missed.join(", ")}</p>
            )}
          </div>
        ))}
      </Section>
      <Logs />
    </Page>
  );
}

function Logs() {
  const [logs, setLogs] = useState<LogEvent[]>([]);
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    window.api.invoke<LogEvent[]>("logs:recent").then((all) => setLogs(all.slice(-MAX_LOGS)));

    return window.api.on("crawler:log", (raw) =>
      setLogs((prev) => [...prev, raw as LogEvent].slice(-MAX_LOGS))
    );
  }, []);

  useEffect(() => {
    if (pinned.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [logs]);

  const clear = async () => {
    await window.api.invoke("logs:clear");
    setLogs([]);
  };

  return (
    <Section title="로그">
      <div
        ref={box}
        onScroll={({ currentTarget: el }) => {
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
        className="mx-6 h-80 overflow-y-auto break-words text-[13px] leading-5 text-sub"
      >
        {logs.length === 0 && "수집을 시작하면 여기에 보여요"}
        {logs.map((l, i) => (
          <div key={`${l.time}-${i}`} className={LEVEL_COLOR[l.level]}>
            <span className="mr-2 tabular-nums">{new Date(l.time).toLocaleTimeString("ko-KR")}</span>
            {l.msg}
          </div>
        ))}
      </div>
      <button type="button" className="row mt-2 text-[15px] text-sub" onClick={clear}>
        로그 지우기
      </button>
    </Section>
  );
}
