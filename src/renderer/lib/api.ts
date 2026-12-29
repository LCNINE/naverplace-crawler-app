import { useEffect, useState } from "react";
import type { CrawlView } from "../../main/types";

/** ipcRenderer 가 앞에 붙이는 "Error invoking remote method ..." 를 뗀다 */
export function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, "");
}

export function useCrawl(): CrawlView | null {
  const [view, setView] = useState<CrawlView | null>(null);

  useEffect(() => {
    const off = window.api.on("crawl:changed", (raw) => setView(raw as CrawlView));
    window.api.invoke<CrawlView>("crawl:get").then(setView);

    return off;
  }, []);

  return view;
}

/** 수집이 멈춘 이유를 사람이 읽을 말로 바꾼다 */
export function stopReason(error: string): string {
  if (error.includes("IP 차단") || error.startsWith("IP_BLOCK"))
    return "네이버가 접속을 막았어요. 몇 시간 뒤에 다시 시작해 주세요";
  if (error.includes("ERR_INTERNET") || error.includes("ERR_NAME_NOT_RESOLVED"))
    return "인터넷이 끊겼어요. 연결을 확인하고 다시 시작해 주세요";
  if (error.includes("동 연속 실패"))
    return "여러 동을 연달아 못 모았어요. 기록에서 로그를 확인해 주세요";
  if (error.includes("저장이 연속 실패"))
    return "저장이 안 돼요. 설정에서 저장소 연결을 확인해 주세요";

  return error;
}

export const count = (n: number) => n.toLocaleString("ko-KR");
