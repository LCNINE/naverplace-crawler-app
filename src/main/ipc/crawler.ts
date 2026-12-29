import { ipcMain, BrowserWindow, powerSaveBlocker, app } from "electron";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { loadFullSecrets } from "../secrets.js";
import { SupabaseRawRepo } from "../storage/supabase.raw-repo.js";
import { getOptions } from "../storage/prefs.repo.js";
import { RunRecorder, FileDumpSink } from "../crawler/logging/run-recorder.js";
import { CrawlSession, type ProgressEvent, type ResumeFrom } from "../crawler/runner.js";
import { DONGS, type DongPlace } from "../crawler/config/dongs.js";
import { createLogger, recentLogs, clearLogs } from "../logger.js";
import { notifyChat } from "../notifier.js";
import { Rotation, type LegacySession, type RotationItem } from "../rotation.js";
import type { CrawlView, SingleView } from "../types.js";

const ItemSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  keyword: z.string(),
  extra: z.array(z.string()),
});

const SingleSchema = z.object({
  itemId: z.string(),
  city: z.string().min(1),
  district: z.string().min(1),
  dong: z.string().min(1),
});

const IdSchema = z.object({ id: z.string() });

let rotation: Rotation | null = null;
let single: SingleView | null = null;
let singleAbort: AbortController | null = null;
let singleDone: Promise<void> = Promise.resolve();

interface CrawlArgs {
  item: RotationItem;
  /** 없으면 전국 */
  place?: DongPlace;
  resumeFrom?: ResumeFrom;
  signal: AbortSignal;
  onProgress: (e: ProgressEvent) => void;
}

async function crawl({ item, place, resumeFrom, signal, onProgress }: CrawlArgs): Promise<void> {
  const secrets = await loadFullSecrets();
  if (!secrets?.url || !secrets.anonKey)
    throw new Error("설정에서 저장소를 먼저 연결해 주세요");

  const { headful, slowMo, collectMenu } = await getOptions();
  const logger = createLogger();
  // v3: 정규화 없이 raw_places 에 append-only 적재.
  const rawRepo = new SupabaseRawRepo({ url: secrets.url, key: secrets.anonKey });
  await rawRepo
    .abortStaleRuns(hostname())
    .catch((e) => logger.warn(e instanceof Error ? e.message : String(e)));
  if (signal.aborted) return;

  // 세션 시작 시 canonical 트리거 정합성 점검 — 야간 reconcile 이 드리프트를 잡았으면 알림.
  void rawRepo
    .getRecentDrift()
    .then((d) => {
      if (d && d.driftCount > 0) {
        return notifyChat({
          category: "canonical_drift",
          severity: "warning",
          title: `canonical 드리프트 ${d.driftCount}건 — 야간 정합성 점검에서 교정됨`,
          context: {
            "발생 시각": new Date(d.ranAt).toLocaleString("ko-KR"),
            "의미":
              "run완료 트리거가 일부 누락 → reconcile 이 자동 교정. 반복되면 트리거 로직 점검 필요.",
          },
        });
      }
    })
    .catch(() => undefined);

  // 메모리버퍼 Logger — 동(run) 단위 로그/스크린샷을 모아두다 실패 시 dump.
  const recorder = new RunRecorder({
    runId: "pending",
    base: logger,
    dumpSink: new FileDumpSink(app.getPath("userData")),
  });
  const session = new CrawlSession({
    sessionId: randomUUID(),
    mode: place ? "single" : "all_korea",
    keyword: item.keyword,
    ...place,
    headful,
    slowMo,
    collectMenu,
    extraCategoryKeywords: item.extra,
    resumeFrom,
    rawRepo,
    category: item.category,
    host: hostname(),
    recorder,
    logger: recorder.asLogger(),
    signal,
    onProgress,
  });

  const blockerId = powerSaveBlocker.start("prevent-display-sleep");
  try {
    await session.start();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // CRAWL_ABORT 는 runner 내부에서 이미 알림을 보냈다
    if (!signal.aborted && !msg.startsWith("CRAWL_ABORT:")) {
      await notifyChat({
        category: "session_fatal",
        severity: "critical",
        title: "수집이 비정상으로 멈췄습니다",
        context: { "카테고리": item.name, "에러": msg },
      }).catch(() => undefined);
    }
    throw e;
  } finally {
    if (powerSaveBlocker.isStarted(blockerId)) powerSaveBlocker.stop(blockerId);
  }
}

function readLegacySessions(): LegacySession[] {
  try {
    const raw = readFileSync(join(app.getPath("userData"), "progress.json"), "utf8");
    return Object.values((JSON.parse(raw) as { sessions: Record<string, LegacySession> }).sessions);
  } catch {
    return [];
  }
}

export function registerCrawlerIpc(mainWindow: BrowserWindow) {
  const view = (): CrawlView => ({ rotation: rotation!.view(), single });
  const broadcast = () => {
    if (rotation && !mainWindow.isDestroyed()) mainWindow.webContents.send("crawl:changed", view());
  };

  rotation = new Rotation(
    join(app.getPath("userData"), "rotation.json"),
    (item, signal, onProgress) => {
      const base = item.progress?.settled ?? 0;
      return crawl({
        item,
        resumeFrom: item.progress && { next: item.progress.next, failed: item.progress.failed },
        signal,
        onProgress: (e) =>
          onProgress({
            next: e.next,
            failed: e.failed,
            city: e.city,
            district: e.district,
            dong: e.dong,
            saved: base + e.processed,
            settled: base + e.settled,
          }),
      });
    },
    broadcast,
    (item, next) =>
      void notifyChat({
        category: "session_completed",
        severity: "info",
        title: `✅ ${item.name} 전국 수집 완료`,
        context: {
          "저장": `${item.last?.saved ?? 0}건`,
          "못 모은 동": item.last?.missed.join(", ") || "없음",
          "다음": next?.name ?? "없음 (한 바퀴 끝)",
        },
      }).catch(() => undefined),
    readLegacySessions
  );

  ipcMain.handle("crawl:get", () => view());

  ipcMain.handle("rotation:start", () => {
    if (single?.running) throw new Error("한 동네 수집이 끝난 뒤에 시작해 주세요");
    rotation!.start();
  });
  ipcMain.handle("rotation:stop", () => rotation!.stop());
  ipcMain.handle("rotation:save", (_e, raw) => rotation!.save(ItemSchema.parse(raw)));
  ipcMain.handle("rotation:remove", (_e, raw) => rotation!.remove(IdSchema.parse(raw).id));
  ipcMain.handle("rotation:raise", (_e, raw) => rotation!.raise(IdSchema.parse(raw).id));
  ipcMain.handle("rotation:setRepeat", (_e, raw) => rotation!.setRepeat(z.boolean().parse(raw)));

  ipcMain.handle("single:start", (_e, raw) => {
    const { itemId, ...place } = SingleSchema.parse(raw);
    const item = rotation!.view().items.find((i) => i.id === itemId);
    if (!item) throw new Error("카테고리를 골라 주세요");
    if (rotation!.view().running) throw new Error("자동 수집을 멈춘 뒤에 시작해 주세요");
    if (single?.running) throw new Error("이미 모으고 있어요");
    if (!DONGS.some((d) => d.city === place.city && d.district === place.district && d.dong === place.dong))
      throw new Error("동을 다시 골라 주세요");

    const state: SingleView = { name: item.name, ...place, saved: 0, running: true, error: null };
    const abort = new AbortController();
    single = state;
    singleAbort = abort;
    broadcast();

    rotation!.lock(itemId);
    // 방금 멈춘 자동 수집이 브라우저를 닫을 때까지 기다린다
    singleDone = rotation!
      .idle()
      .then(() =>
        crawl({
          item,
          place,
          signal: abort.signal,
          onProgress: (e) => {
            state.saved = e.processed;
            broadcast();
          },
        })
      )
      .catch((e) => {
        if (!abort.signal.aborted) state.error = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        state.running = false;
        state.stopped = abort.signal.aborted;
        broadcast();
      });
  });
  ipcMain.handle("single:stop", () => singleAbort?.abort());

  ipcMain.handle("logs:recent", () => recentLogs());
  ipcMain.handle("logs:clear", () => clearLogs());

  rotation.resume();
}

export async function stopAllSessions(): Promise<void> {
  singleAbort?.abort();
  // 매장 하나를 읽는 중이면 끝나길 잠깐만 기다린다. 남은 run 은 다음 시작 때 abortStaleRuns 가 정리한다.
  await Promise.race([
    Promise.all([rotation?.quit(), singleDone]),
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]);
}
