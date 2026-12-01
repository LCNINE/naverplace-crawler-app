import { ipcMain, BrowserWindow, powerSaveBlocker, app } from "electron";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { loadFullSecrets } from "../secrets.js";
import { getProgressRepo } from "../storage/progress.repo.js";
import { SupabaseRawRepo } from "../storage/supabase.raw-repo.js";
import { RunRecorder, FileDumpSink } from "../crawler/logging/run-recorder.js";
import { CrawlSession } from "../crawler/runner.js";
import { createLogger } from "../logger.js";
import { notifyChat } from "../notifier.js";
import {
  makeSessionKey,
  type CrawlStartPayload,
  type SessionState,
} from "../types.js";

const StartSchema = z.object({
  mode: z.enum(["single", "all_korea"]),
  keyword: z.string().min(1),
  city: z.string().optional(),
  district: z.string().optional(),
  dong: z.string().optional(),
  headful: z.boolean(),
  slowMo: z.number().min(0).max(60000),
  collectMenu: z.boolean().optional(),
  extraCategoryKeywords: z.array(z.string()).optional(),
  resume: z.boolean(),
  autoRestart: z.boolean().optional(),
});

type SessionEntry = {
  id: string;
  session: CrawlSession;
  controller: AbortController;
  blockerId: number;
};

const activeSessions = new Map<string, SessionEntry>();

export function getActiveSessions() {
  return activeSessions;
}

function broadcast(window: BrowserWindow, channel: string, payload: unknown) {
  if (window.isDestroyed()) return;
  window.webContents.send(channel, payload);
}

export function registerCrawlerIpc(mainWindow: BrowserWindow) {
  // v3 Data Lake: 데이터는 raw_places 에 적재되므로 업종별 테이블 존재확인/생성
  // (crawler:preflight / crawler:create-table)은 더 이상 필요 없어 제거됨.

  ipcMain.handle("crawler:start", async (_e, raw) => {
    const parsed = StartSchema.parse(raw) as CrawlStartPayload;
    const secrets = await loadFullSecrets();
    if (!secrets) throw new Error("자격증명이 없습니다.");

    if (parsed.mode === "single") {
      if (!parsed.city || !parsed.district || !parsed.dong) {
        throw new Error("단일 모드는 시/구/동을 모두 선택해야 합니다.");
      }
    }

    const sessionId = randomUUID();
    const key = makeSessionKey({
      mode: parsed.mode,
      keyword: parsed.keyword,
      city: parsed.city,
      district: parsed.district,
      dong: parsed.dong,
    });
    const progressRepo = getProgressRepo();
    const prev = await progressRepo.get(key);

    const resumeFrom =
      parsed.resume && prev
        ? {
            cityIndex: prev.cityIndex,
            districtIndex: prev.districtIndex,
            dongIndex: prev.dongIndex,
          }
        : undefined;

    const initState: SessionState = {
      mode: parsed.mode,
      keyword: parsed.keyword,
      city:
        parsed.mode === "single"
          ? parsed.city!
          : prev?.city ?? "",
      district:
        parsed.mode === "single"
          ? parsed.district!
          : prev?.district ?? "",
      dong:
        parsed.mode === "single" ? parsed.dong! : prev?.dong ?? "",
      page: 1,
      listIndex: 0,
      processed: parsed.resume ? prev?.processed ?? 0 : 0,
      cityIndex: resumeFrom?.cityIndex ?? 0,
      districtIndex: resumeFrom?.districtIndex ?? 0,
      dongIndex: resumeFrom?.dongIndex ?? 0,
      status: "running",
      updatedAt: new Date().toISOString(),
    };
    await progressRepo.set(key, initState);

    const controller = new AbortController();
    const logger = createLogger();
    // v3: 정규화 없이 raw_places 에 append-only 적재.
    const rawRepo = new SupabaseRawRepo({
      url: secrets.url,
      key: secrets.anonKey,
    });
    if (activeSessions.size === 0) {
      await rawRepo
        .abortStaleRuns(hostname())
        .catch((e) => logger.warn(e instanceof Error ? e.message : String(e)));
    }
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
    // canonical category — secrets.table('coin_laundry_v2') → 'coin_laundry'
    const category = secrets.table
      ? secrets.table.replace(/_v\d+$/i, "")
      : parsed.keyword;
    // 메모리버퍼 Logger — 동(run) 단위 로그/스크린샷을 모아두다 실패 시 dump.
    const recorder = new RunRecorder({
      runId: "pending",
      base: logger,
      dumpSink: new FileDumpSink(app.getPath("userData")),
    });

    const blockerId = powerSaveBlocker.start("prevent-display-sleep");

    const baseProcessed = initState.processed;
    const session = new CrawlSession({
      sessionId,
      mode: parsed.mode,
      keyword: parsed.keyword,
      city: parsed.city,
      district: parsed.district,
      dong: parsed.dong,
      headful: parsed.headful,
      slowMo: parsed.slowMo,
      collectMenu: parsed.collectMenu,
      extraCategoryKeywords: parsed.extraCategoryKeywords,
      resumeFrom,
      autoRestart: parsed.mode === "all_korea" ? (parsed.autoRestart ?? false) : false,
      rawRepo,
      category,
      host: hostname(),
      recorder,
      logger: recorder.asLogger(),
      signal: controller.signal,
      onProgress: async (e) => {
        const total = baseProcessed + e.processed;
        await progressRepo
          .patch(key, {
            city: e.city,
            district: e.district,
            dong: e.dong,
            cityIndex: e.cityIndex,
            districtIndex: e.districtIndex,
            dongIndex: e.dongIndex,
            page: e.page,
            listIndex: e.listIndex,
            processed: total,
            status: "running",
          })
          .catch(() => {});
        broadcast(mainWindow, "crawler:progress", {
          sessionId,
          mode: parsed.mode,
          city: e.city,
          district: e.district,
          dong: e.dong,
          cityIndex: e.cityIndex,
          districtIndex: e.districtIndex,
          dongIndex: e.dongIndex,
          page: e.page,
          listIndex: e.listIndex,
          processed: total,
        });
      },
    });

    activeSessions.set(sessionId, {
      id: sessionId,
      session,
      controller,
      blockerId,
    });

    session
      .start()
      .then(async () => {
        const stoppedByUser = controller.signal.aborted;
        const s = session.getState();
        const totalProcessed = baseProcessed + s.processed;
        await progressRepo
          .patch(key, {
            city: s.city,
            district: s.district,
            dong: s.dong,
            cityIndex: s.cityIndex,
            districtIndex: s.districtIndex,
            dongIndex: s.dongIndex,
            page: s.page,
            listIndex: s.listIndex,
            processed: totalProcessed,
            status: stoppedByUser ? "stopped" : "completed",
          })
          .catch(() => {});
        broadcast(mainWindow, "crawler:done", { sessionId, ok: true });

        // 사용자가 직접 정지한 경우는 알림 X (의도적 종료),
        // 자연스럽게 완주한 경우만 완료 알림.
        if (!stoppedByUser) {
          await notifyChat({
            category: "session_completed",
            severity: "info",
            title: "✅ 크롤링 완료",
            context: {
              "검색어": parsed.keyword,
              "모드": parsed.mode === "all_korea" ? "🌐 전국 자동 순회" : "📍 단일 지역",
              "위치":
                parsed.mode === "single"
                  ? `${parsed.city ?? ""} ${parsed.district ?? ""} ${parsed.dong ?? ""}`.trim()
                  : "전국 17개 시·도 완주",
              "최종 누적 저장": `${totalProcessed}건`,
              "마지막 위치": `${s.city} ${s.district} ${s.dong}`.trim(),
              "세션 ID": sessionId,
            },
          }).catch(() => undefined);
        }
      })
      .catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        await progressRepo
          .patch(key, { status: "error", error: msg })
          .catch(() => {});
        broadcast(mainWindow, "crawler:done", {
          sessionId,
          ok: false,
          error: msg,
        });
        // CRAWL_ABORT 는 runner 내부에서 이미 webhook 전송함 → 중복 전송 방지
        if (!msg.startsWith("CRAWL_ABORT:")) {
          await notifyChat({
            category: "session_fatal",
            severity: "critical",
            title: "세션 비정상 종료",
            context: {
              "검색어": parsed.keyword,
              "모드": parsed.mode,
              "위치":
                parsed.mode === "single"
                  ? `${parsed.city ?? ""} ${parsed.district ?? ""} ${parsed.dong ?? ""}`.trim()
                  : "전국",
              "세션 ID": sessionId,
              "에러": msg,
            },
          }).catch(() => undefined);
        }
      })
      .finally(() => {
        try {
          if (powerSaveBlocker.isStarted(blockerId)) {
            powerSaveBlocker.stop(blockerId);
          }
        } catch {
          /* ignore */
        }
        activeSessions.delete(sessionId);
      });

    return { sessionId };
  });

  ipcMain.handle("crawler:stop", async (_e, raw) => {
    const parsed = z.object({ sessionId: z.string() }).parse(raw);
    const entry = activeSessions.get(parsed.sessionId);
    if (!entry) return { ok: false, error: "세션을 찾을 수 없습니다." };
    entry.controller.abort();
    await entry.session.stop();
    return { ok: true };
  });

  ipcMain.handle("sessions:listActive", async () => {
    return Array.from(activeSessions.values()).map((entry) => ({
      sessionId: entry.id,
      state: entry.session.getState(),
    }));
  });
}

export async function stopAllSessions(): Promise<void> {
  for (const entry of activeSessions.values()) {
    try {
      entry.controller.abort();
      await entry.session.stop();
      await entry.session.dispose();
    } catch {
      /* ignore */
    }
  }
  activeSessions.clear();
}
