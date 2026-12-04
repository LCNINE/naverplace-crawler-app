import type { Page } from "playwright";
import { PlaywrightController } from "./core/browser.js";
import { runSearch } from "./naver/map.search.js";
import {
  collectListItems,
  clickListItem,
  goToNextPage,
  goToSpecificPage,
  getCurrentPageNumber,
  readListState,
  type ListItem,
} from "./naver/map.list.js";
import { extractDetail } from "./naver/map.detail.js";
import { awaitFreshPlace, placeIdFromUrl } from "./naver/place-identity.js";
import { PlaceIndex } from "./naver/place-index.js";
import { Pacer, type PacerOptions } from "./core/pacer.js";
import { sleepUntilAborted, withDeadline } from "./utils/deadline.js";
import { matchesCategory, splitKeywords } from "./utils/category-match.js";
import { humanDelay, randMs } from "./utils/human.js";
import { notifyChat } from "../notifier.js";
import type { Logger } from "./logging/logger.js";
import type { ScrapedPlaceInfo } from "./extractors/place.js";
import type { PageRetry, RawCrawlRepo, RunStatus } from "./extractors/raw-repository.js";
import { isStructureAssertError, StructureAssertError } from "./asserts.js";
import type { RunRecorder } from "./logging/run-recorder.js";
import { KOREA_CITIES } from "./config/korea-data.js";
import { randomUUID } from "node:crypto";

const IP_BLOCK_ERROR = "IP_BLOCK";
const IP_BLOCK_MAX_RETRIES = 3;
// 점증 백오프 (분 단위). 동영님: 차단/0건이면 몇 시간 텀 두고 2~3회 재시도, 그래도
// 안되면 멈추고 구글챗 보고. env IP_BLOCK_BACKOFF_MIN 으로 조정 (예: "30,120,240").
const IP_BLOCK_BACKOFF_MIN = (process.env.IP_BLOCK_BACKOFF_MIN ?? "30,120,240")
  .split(",")
  .map((s) => parseInt(s.trim(), 10))
  .filter((n) => Number.isFinite(n) && n > 0);
function ipBlockBackoffMs(retry: number): number {
  const arr = IP_BLOCK_BACKOFF_MIN.length > 0 ? IP_BLOCK_BACKOFF_MIN : [30, 120, 240];
  return arr[Math.min(retry - 1, arr.length - 1)] * 60 * 1000;
}

/** 사용자 확인(캡차) 프레임이나 차단 문구가 보이는지. 풀지 않고 멈춰서 쉬기 위한 판정이다. */
async function detectIpBlock(page: Page): Promise<boolean> {
  const isBlockUrl = (url: string) => {
    try {
      const { hostname, pathname } = new URL(url);
      return /captcha/i.test(hostname + pathname) || /\/(block|restrict)/i.test(pathname);
    } catch {
      return false;
    }
  };
  if (page.frames().some((f) => isBlockUrl(f.url()))) return true;

  for (const frame of page.frames()) {
    const text = await frame
      .evaluate(() => document.body?.innerText ?? "")
      .catch(() => "");
    // 차단 화면은 짧다. 긴 화면의 "주차 이용이 제한" 같은 매장 안내문과 구분한다
    if (
      text.length < 1500 &&
      /비정상적인\s*(접근|검색)|이용이\s*제한|일시적으로\s*제한|자동\s*(등록|입력)\s*방지|과도한\s*접근|IP[^\n]{0,20}(차단|제한)/i.test(
        text
      )
    )
      return true;
  }
  return false;
}

// 자동 종료 / 알림 임계치
const MAX_CONSECUTIVE_SAVE_FAILURES = 10;  // 도달 시 세션 종료 + critical 알림
const ALERT_EMPTY_DONGS = 10;              // 알림만 (종료 X)
// 구조 깨짐(StructureAssertError)이 연속으로 누적되면 차단/구조변경 확정에 가까움 →
// 이 임계에 도달하면 세션을 멈추고 critical 알림을 보낸다(동영님: 멈추고 보고).
const ABORT_STRUCTURE_BROKEN = 5;
// 한 동에서 매장을 이 비율 넘게 못 열면 수집이 빠진 것이므로 completed 로 끝내지 않는다
const MAX_ITEM_FAILURE_RATIO = 0.3;
const ITEM_FAILURE_MIN_SAMPLE = 5;
// 상세를 연속으로 못 열면 소프트 차단으로 보고 쉰다
const BLOCK_AFTER_CONSECUTIVE_ITEM_FAILURES = 5;
const ITEM_DEADLINE_MS = 90_000;
const LIST_DEADLINE_MS = 120_000;
const SEARCH_DEADLINE_MS = 120_000;
const DONG_GAP_MS: [number, number] = [10_000, 25_000];
// 넘긴 페이지가 빈 화면이면 대개 새로 검색하면 열린다(12-03~04 실측: 20초 뒤 다음 동은 19번 중 15번 정상)
const NEXT_PAGE_RETRY_WAITS_MS = [30_000, 120_000, 300_000];

const isNextPageStuck = (err: unknown) =>
  err instanceof StructureAssertError && err.what === "next_page_stuck";

export type CrawlMode = "single" | "all_korea";

export interface ResumeFrom {
  cityIndex?: number;
  districtIndex?: number;
  dongIndex?: number;
}

export interface ProgressEvent {
  city: string;
  district: string;
  dong: string;
  cityIndex: number;
  districtIndex: number;
  dongIndex: number;
  page: number;
  listIndex: number;
  processed: number;
}

export interface CrawlSessionOptions {
  sessionId: string;
  mode: CrawlMode;
  keyword: string;
  /** 단일 모드일 때 사용 */
  city?: string;
  district?: string;
  dong?: string;
  headful: boolean;
  slowMo: number;
  /** 대표메뉴 수집 여부. 기본 true. false면 가게당 5~10초 절약. */
  collectMenu?: boolean;
  /** 사용자 정의 추가 카테고리 단어. matchesCategory에 그대로 전달. */
  extraCategoryKeywords?: string[];
  resumeFrom?: ResumeFrom;
  /** 전국 순회 완주 후 처음부터 자동 재시작 (all_korea 모드 전용) */
  autoRestart?: boolean;
  /** Playwright persistent context 프로파일 경로 (서버에서 워커별 분리용) */
  userDataDir?: string;
  /** v3 Data Lake 저장 레이어. 정규화 없이 raw 를 append-only 적재. */
  rawRepo: RawCrawlRepo;
  /** canonical category 키 (예: 'coin_laundry'). 없으면 keyword 사용. */
  category?: string;
  /** os.hostname() — crawl_runs/실패 dump 메타에 기록 (어느 노트북인지) */
  host?: string;
  /** QueueManager 슬롯 번호 */
  slotId?: number;
  /**
   * 메모리버퍼 Logger. 주입하면 동(run) 단위로 reset/finalize 하며,
   * run 실패 시 로그+스크린샷을 dump 한다. logger 는 보통 recorder.asLogger() 를 넘긴다.
   */
  recorder?: RunRecorder;
  /** 테스트에서 대기 시간을 줄일 때만 넘긴다 */
  pace?: PacerOptions;
  /** 테스트에서 대기 시간을 줄일 때만 넘긴다 */
  nextPageRetryWaitsMs?: number[];
  logger: Logger;
  onProgress: (e: ProgressEvent) => void;
  signal: AbortSignal;
}

const isFatalPageError = (msg: string) =>
  msg.includes("crash") ||
  msg.includes("Target closed") ||
  msg.includes("Target page, context or browser has been closed") ||
  msg.includes("has been closed");

interface ProcessOneArgs {
  city: string;
  district: string;
  dong: string;
}

export class CrawlSession {
  private browser: PlaywrightController;
  private page?: Page;
  private readonly keywords: string[];
  private readonly pacer: Pacer;
  /** 네이버가 429/403 으로 거절했는지 */
  private rejectedByServer = false;
  private readonly listIndex = new PlaceIndex();
  /** completed 로 끝난 동에서 저장한 매장. 실패한 동은 canonical 에서 빠지므로 넣지 않는다. */
  private readonly savedPlaceIds = new Set<string>();
  private processed = 0;
  private currentCity = "";
  private currentDistrict = "";
  private currentDong = "";
  private currentCityIndex = 0;
  private currentDistrictIndex = 0;
  private currentDongIndex = 0;
  private currentPage = 1;
  private currentListIndex = 0;
  private stopped = false;
  /** 현재 처리 중인 동(run)의 id */
  private currentRunId = "";

  // 알림/자동종료 카운터
  private consecutiveSaveFailures = 0;
  private consecutiveItemFailures = 0;
  private consecutiveEmptyDongs = 0;
  private consecutiveStructureBroken = 0;

  // "이미 알림 발송함" 플래그 — 한번 true 되면 세션 종료까지 sticky.
  // 자연 분포(시골/변두리 동) 에서도 임계 누적이 잦아 false positive 가 빈번하므로
  // 카테고리당 세션 1회만 알림. 사용자가 정지 후 다시 시작하면 새 세션이라 다시 알림 가능.
  private alertedEmptyDongs = false;

  constructor(private opts: CrawlSessionOptions) {
    this.keywords = splitKeywords(opts.keyword);
    if (this.keywords.length === 0) throw new Error("검색어가 비어 있습니다.");
    this.pacer = new Pacer(opts.logger, opts.signal, opts.pace);
    this.browser = new PlaywrightController({
      headful: opts.headful,
      slowMo: opts.slowMo,
      log: opts.logger,
      ...(opts.userDataDir ? { userDataDir: opts.userDataDir } : {}),
    });
    if (opts.mode === "single") {
      this.currentCity = opts.city ?? "";
      this.currentDistrict = opts.district ?? "";
      this.currentDong = opts.dong ?? "";
    }
  }

  getState() {
    return {
      city: this.currentCity,
      district: this.currentDistrict,
      dong: this.currentDong,
      cityIndex: this.currentCityIndex,
      districtIndex: this.currentDistrictIndex,
      dongIndex: this.currentDongIndex,
      page: this.currentPage,
      listIndex: this.currentListIndex,
      processed: this.processed,
    };
  }

  private async recreatePage(): Promise<void> {
    try {
      if (this.page && !this.page.isClosed()) {
        await this.page.close();
      }
    } catch {
      /* ignore */
    }
    this.page = await this.browser.newPage();
    this.page.setDefaultTimeout(5_000);
    this.page.setDefaultNavigationTimeout(60_000);
    this.page.on("crash", () => this.handleCrash());
    this.page.on("response", (res) => {
      const isDocument = res.request().resourceType() === "document";
      if (!/(^|\.)naver\.com$/.test(new URL(res.url()).hostname)) return;
      if (res.status() === 429 || (isDocument && res.status() === 403)) {
        this.rejectedByServer = true;
        this.opts.logger.warn(`🚫 네이버 응답 ${res.status()}`);
      }
      if (
        ["fetch", "xhr"].includes(res.request().resourceType()) &&
        new URL(res.url()).hostname.endsWith("place.naver.com")
      ) {
        res.json().then(
          (json) => this.listIndex.add(json),
          () => undefined
        );
      }
    });
  }

  private async throwIfBlocked(where: string): Promise<void> {
    const blocked =
      this.rejectedByServer ||
      (!!this.page && !this.page.isClosed() && (await detectIpBlock(this.page)));
    if (!blocked) return;
    this.rejectedByServer = false;
    this.opts.logger.warn(`🚫 차단 신호 감지: ${where}`);
    throw new Error(`${IP_BLOCK_ERROR}: ${where}`);
  }

  private async search(query: string): Promise<void> {
    if (!this.page) throw new Error("page not initialized");
    await withDeadline(
      runSearch(this.page, query, this.opts.logger),
      SEARCH_DEADLINE_MS,
      "검색"
    );
  }

  private async collect(): Promise<ListItem[]> {
    if (!this.page) throw new Error("page not initialized");
    return withDeadline(
      collectListItems(this.page, this.opts.logger),
      LIST_DEADLINE_MS,
      "목록 수집"
    );
  }

  /** 목록이 처리 중이던 페이지가 아니면 다시 검색해서 되돌린다. 못 돌아가면 throw. */
  private async ensureListPage(query: string): Promise<void> {
    if (!this.page) throw new Error("page not initialized");
    const { logger } = this.opts;
    const actual = (await getCurrentPageNumber(this.page, logger)) ?? 1;
    if (actual === this.currentPage) return;

    logger.warn(`⚠️ 목록이 ${this.currentPage}페이지가 아니라 ${actual}페이지 — 다시 검색해 복구`);
    await this.restoreList(query);
  }

  /** 다음 페이지가 빈 화면이면 쉬었다가 새로 검색해 그 페이지까지 다시 넘긴다. 끝까지 안 되면 마지막 next_page_stuck 을 던진다 */
  private async goToNextPageWithRetry(query: string, retries: PageRetry[]): Promise<boolean> {
    const { logger } = this.opts;
    const target = this.currentPage + 1;
    let lastErr: unknown;
    try {
      return await withDeadline(goToNextPage(this.page!, logger), LIST_DEADLINE_MS, "다음 페이지");
    } catch (err) {
      if (!isNextPageStuck(err)) throw err;
      lastErr = err;
    }

    for (const waitMs of this.opts.nextPageRetryWaitsMs ?? NEXT_PAGE_RETRY_WAITS_MS) {
      logger.warn(`⏸️ ${target}페이지가 빈 화면 — ${waitMs / 1000}초 쉬고 다시 검색`);
      await sleepUntilAborted(waitMs, this.opts.signal);
      if (this.stopped) return false;

      try {
        await this.search(query);
        await this.throwIfBlocked(query);
        const ok = await withDeadline(
          goToSpecificPage(this.page!, target, logger),
          LIST_DEADLINE_MS,
          "다음 페이지 재시도"
        );
        retries.push({ page: target, waitedMs: waitMs, ok: true });
        logger.info(`▶️ ${waitMs / 1000}초 쉬고 ${target}페이지 ${ok ? "열림" : "없음(마지막 페이지)"}`);

        return ok;
      } catch (err) {
        if (!isNextPageStuck(err)) throw err;
        retries.push({ page: target, waitedMs: waitMs, ok: false });
        lastErr = err;
      }
    }

    throw lastErr;
  }

  private async restoreList(query: string): Promise<void> {
    await this.search(query);
    await this.throwIfBlocked(query);
    const ok = await withDeadline(
      goToSpecificPage(this.page!, this.currentPage, this.opts.logger),
      LIST_DEADLINE_MS,
      "페이지 복구"
    );
    if (!ok) throw new StructureAssertError("list_page_lost", this.currentPage);
  }

  /**
   * 브라우저(Chromium 프로세스) 통째로 재시작 — 메모리 누수 회수.
   * recreatePage는 페이지만 새로 만들기 때문에 Chromium 자체의 누수는 못 잡음.
   * 매 동 처리 후 / fatal error 시 호출.
   */
  private async recycleBrowser(reason: string): Promise<void> {
    this.opts.logger.info({ reason }, "♻️ browser recycle");
    try {
      if (this.page && !this.page.isClosed()) {
        await this.page.close({ runBeforeUnload: false });
      }
    } catch {
      /* ignore */
    }
    this.page = undefined;
    try {
      await this.browser.close();
    } catch {
      /* ignore */
    }
    // persistent context의 lock 파일 해제 + Chromium 프로세스 완전 종료 대기
    await new Promise((r) => setTimeout(r, 800));
    await this.browser.launch();
    await this.recreatePage();
    this.opts.logger.info("✅ browser recycled");
  }

  private async handleCrash(): Promise<void> {
    this.opts.logger.error("⚠️ page.crash detected");
    try {
      if (this.page && !this.page.isClosed()) {
        await this.page.close({ runBeforeUnload: false });
      }
    } catch {
      /* ignore */
    }
  }

  private emitProgress() {
    this.opts.onProgress({
      city: this.currentCity,
      district: this.currentDistrict,
      dong: this.currentDong,
      cityIndex: this.currentCityIndex,
      districtIndex: this.currentDistrictIndex,
      dongIndex: this.currentDongIndex,
      page: this.currentPage,
      listIndex: this.currentListIndex,
      processed: this.processed,
    });
  }

  async start(): Promise<void> {
    const { signal, logger } = this.opts;
    signal.addEventListener("abort", () => {
      this.stopped = true;
      logger.warn("🛑 stop signal received");
    });

    await this.browser.launch();
    await this.recreatePage();

    try {
      if (this.opts.mode === "all_korea") {
        await this.runAllKorea();
      } else {
        await this.runSingle();
      }
    } finally {
      await this.dispose();
    }
  }

  private async runSingle(): Promise<void> {
    const city = this.opts.city ?? "";
    const district = this.opts.district ?? "";
    const dong = this.opts.dong ?? "";
    if (!city || !district || !dong) {
      throw new Error("단일 모드는 city/district/dong이 모두 필요합니다.");
    }
    await this.processOne({ city, district, dong });
  }

  private async runAllKorea(): Promise<void> {
    const { logger, keyword } = this.opts;
    const cities = Object.keys(KOREA_CITIES);
    let startCi = this.opts.resumeFrom?.cityIndex ?? 0;
    let startDi = this.opts.resumeFrom?.districtIndex ?? 0;
    let startDoi = this.opts.resumeFrom?.dongIndex ?? 0;
    let roundCount = 0;

    while (!this.stopped) {
      roundCount += 1;
      if (roundCount > 1) {
        logger.info(`🔁 전국 자동 재시작 (${roundCount}회차)`);
        await notifyChat({
          category: "session_restarted",
          severity: "info",
          title: `🔁 전국 순회 자동 재시작 (${roundCount}회차)`,
          context: {
            "검색어": this.opts.keyword,
            "세션 ID": this.opts.sessionId,
          },
        }).catch(() => undefined);
        // 재시작 시에는 카운터/알림 플래그 리셋
        this.consecutiveEmptyDongs = 0;
        this.consecutiveStructureBroken = 0;
        this.consecutiveSaveFailures = 0;
        this.alertedEmptyDongs = false;
        this.savedPlaceIds.clear();
      }

      logger.info(
        `🌐 전국 자동 순회 시작 (도시 ${cities.length}개, 시작: ${cities[startCi] ?? cities[0]})`
      );

      for (let ci = startCi; ci < cities.length && !this.stopped; ci++) {
        const city = cities[ci] as keyof typeof KOREA_CITIES;
        const districts = Object.keys(KOREA_CITIES[city]);
        this.currentCity = city;
        this.currentCityIndex = ci;

        for (
          let di = ci === startCi ? startDi : 0;
          di < districts.length && !this.stopped;
          di++
        ) {
          const district = districts[di];
          const dongs = (
            KOREA_CITIES[city] as Record<string, string[]>
          )[district];
          this.currentDistrict = district;
          this.currentDistrictIndex = di;

          for (
            let doi =
              ci === startCi && di === startDi ? startDoi : 0;
            doi < dongs.length && !this.stopped;
            doi++
          ) {
            const dong = dongs[doi];
            this.currentDong = dong;
            this.currentDongIndex = doi;

            let ipBlockRetry = 0;
            while (!this.stopped) {
              try {
                // 중단된 run 은 canonical 에서 빠지므로, 이어하기도 그 동을 처음부터 다시 돈다
                await this.processOne({ city, district, dong });
                // 정상 처리(빈 동 확인 포함) → 구조 깨짐 카운터 리셋
                this.consecutiveStructureBroken = 0;
                break;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);

                if (msg.startsWith("CRAWL_ABORT:")) {
                  logger.fatal(`🛑 ${msg}`);
                  throw err;
                }

                if (msg.startsWith(`${IP_BLOCK_ERROR}:`)) {
                  ipBlockRetry++;
                  const waitMs = ipBlockBackoffMs(ipBlockRetry);
                  if (ipBlockRetry > IP_BLOCK_MAX_RETRIES) {
                    // 동영님 방향: 다음 동으로 슬쩍 넘어가지 않고 멈추고 보고한다.
                    await notifyChat({
                      category: "blocked_backoff",
                      severity: "critical",
                      title: `IP 차단 ${IP_BLOCK_MAX_RETRIES}회 백오프 실패 — 세션 자동 종료`,
                      context: {
                        "검색어": keyword,
                        "최근 위치": `${city} ${district} ${dong}`,
                        "세션 ID": this.opts.sessionId,
                        "권장 조치":
                          "IP 변경 / 동시 슬롯 축소(MAX_SLOTS↓) / 잠시 후 재개 권장.",
                      },
                    }).catch(() => undefined);
                    throw new Error(
                      `CRAWL_ABORT: IP 차단 백오프 ${IP_BLOCK_MAX_RETRIES}회 초과 — 세션 종료 (${city} ${district} ${dong})`
                    );
                  }
                  logger.warn(
                    `🚫 IP 차단 감지 — ${Math.round(waitMs / 60000)}분 대기 후 재시도 (${ipBlockRetry}/${IP_BLOCK_MAX_RETRIES})`
                  );
                  await notifyChat({
                    category: "blocked_backoff",
                    severity: "warning",
                    title: `IP 차단 백오프 진입 (${ipBlockRetry}/${IP_BLOCK_MAX_RETRIES}) — ${Math.round(waitMs / 60000)}분 대기`,
                    context: {
                      "검색어": keyword,
                      "최근 위치": `${city} ${district} ${dong}`,
                      "세션 ID": this.opts.sessionId,
                    },
                  }).catch(() => undefined);
                  // 쉬는 동안은 브라우저를 닫아 요청이 나가지 않게 한다
                  await this.browser.close().catch(() => undefined);
                  await sleepUntilAborted(waitMs, this.opts.signal);
                  if (this.stopped) break;
                  await this.recycleBrowser("차단 대기 종료");
                  continue;
                }

                if (isStructureAssertError(err)) {
                  this.consecutiveStructureBroken += 1;
                  logger.error(
                    { error: msg },
                    `🧱 구조 깨짐 의심 (연속 ${this.consecutiveStructureBroken}/${ABORT_STRUCTURE_BROKEN}): ${city} ${district} ${dong}`
                  );
                  if (this.consecutiveStructureBroken >= ABORT_STRUCTURE_BROKEN) {
                    await notifyChat({
                      category: "structure_broken",
                      severity: "critical",
                      title: `구조 깨짐 ${this.consecutiveStructureBroken}회 연속 — 세션 자동 종료`,
                      context: {
                        "검색어": keyword,
                        "최근 위치": `${city} ${district} ${dong}`,
                        "세션 ID": this.opts.sessionId,
                        "권장 조치":
                          "list/detail 셀렉터 또는 search iframe 구조 변경, 혹은 IP 차단 확인. run dump 로그 참고.",
                      },
                    }).catch(() => undefined);
                    throw new Error(
                      `CRAWL_ABORT: 구조 깨짐 ${this.consecutiveStructureBroken}회 연속 — 세션 종료 (${city} ${district} ${dong})`
                    );
                  }
                  break; // 다음 동으로
                }

                logger.error(
                  { error: msg },
                  `❌ ${city} ${district} ${dong} 처리 실패`
                );
                if (isFatalPageError(msg)) {
                  await this.recycleBrowser("fatal error in dong loop").catch(
                    () => {}
                  );
                }
                break;
              }
            }

            if (this.stopped || this.opts.signal.aborted) break;

            // 메모리 누수 회수: 동 단위로 Chromium 프로세스 통째 재시작
            try {
              await this.recycleBrowser(`완료: ${city} ${district} ${dong}`);
            } catch (e) {
              logger.error(
                { error: e instanceof Error ? e.message : String(e) },
                "browser recycle 실패"
              );
            }
            await sleepUntilAborted(randMs(...DONG_GAP_MS), this.opts.signal);
          }
        }
      }

      if (this.stopped) break;

      logger.info(`🎉 전국 자동 순회 완료 (${roundCount}회차)`);

      if (!this.opts.autoRestart) break;

      // 다음 회차는 처음부터
      startCi = 0;
      startDi = 0;
      startDoi = 0;
    }

    if (!this.stopped) {
      logger.info("✅ 전국 순회 모든 회차 완료");
    }
  }

  /**
   * 1페이지 리스트 수집이 실패(StructureAssertError)했을 때, 그게 "진짜 빈 동"인지
   * "차단/일시 실패/구조 변경"인지 가린다.
   *  1) 차단 시그널이 보이면 즉시 IP_BLOCK 으로 승격 → 백오프/재시도/알림 흐름을 탄다.
   *  2) 시그널이 없으면 soft block 또는 일시 로딩 실패일 수 있으니 재검색을 2회까지 시도.
   *     - 항목이 나오면 반환(빈 동/구조 오판 회피)
   *     - collectListItems 가 [] 를 반환하면 '검색 결과 없음' 마커가 확인된 진짜 빈 동
   *     - 끝까지 StructureAssertError 면 진짜 구조 깨짐으로 보고 throw (run = assert_failed)
   * 이전 버전은 0건을 무조건 "빈 동"으로 처리해 soft block 으로 누락된 데이터를
   * 정상으로 오인했다 — 빨래방 1400건 누락의 핵심 원인.
   */
  private async recoverList(
    city: string,
    district: string,
    dong: string,
    query: string,
    originalErr: unknown
  ): Promise<ListItem[]> {
    const { logger, recorder } = this.opts;
    if (!this.page) return [];
    if (recorder) await recorder.screenshot(this.page, "list_failure");

    await this.throwIfBlocked(query);

    const RETRY = 2;
    for (let r = 1; r <= RETRY; r++) {
      logger.warn(
        `🔍 ${city} ${district} ${dong} 리스트 수집 실패 — 재검색 ${r}/${RETRY}`
      );
      await humanDelay(this.page, 4000, 8000);
      await this.search(query);
      await this.throwIfBlocked(query);

      try {
        const retried = await this.collect();
        if (retried.length > 0) {
          logger.info(
            `✅ 재검색 ${r}회차에서 ${retried.length}건 수집 — 빈 동/구조 오판 회피`
          );
          return retried;
        }
        // [] = '검색 결과 없음' 마커가 확인된 진짜 빈 동
        logger.info("🪹 재검색에서 '결과 없음' 마커 확인 — 실제 빈 동");
        return [];
      } catch (e) {
        if (isStructureAssertError(e)) {
          continue; // 여전히 구조 문제 → 다음 재검색
        }
        throw e;
      }
    }

    // 재검색을 다 했는데도 구조 문제 → 진짜 구조 깨짐으로 보고 throw
    if (recorder) await recorder.screenshot(this.page, "list_unrecoverable");
    throw originalErr instanceof Error
      ? originalErr
      : new StructureAssertError("list_unrecoverable");
  }

  private async processOne(args: ProcessOneArgs): Promise<void> {
    const { logger, rawRepo, recorder, keyword } = this.opts;
    const { city, district, dong } = args;
    if (!this.page) throw new Error("page not initialized");

    this.currentPage = 1;
    this.currentListIndex = 0;
    const processedAtStart = this.processed;
    const category = this.opts.category ?? keyword;

    // run 경계: 동 1개 = 1 run. crawl_runs 에 기록하고 RunRecorder 를 초기화한다.
    const runId = randomUUID();
    this.currentRunId = runId;
    recorder?.reset(runId);
    recorder?.marker(`dong_start ${city} ${district} ${dong}`);
    let collected = 0; // 추출 시도 성공 건수
    let saved = 0; // raw insert 성공 건수
    let attempted = 0;
    let failed = 0;
    let known = 0; // 이 세션의 다른 동에서 이미 저장해 열지 않은 매장
    const pageRetries: PageRetry[] = [];
    this.listIndex.clear();
    const seenPlaceIds = new Set<string>();
    // 검색어가 여러 개면 같은 매장이 겹쳐 나온다
    const doneNames = new Set<string>();
    let runStarted = false;
    try {
      await rawRepo.startRun({
        runId,
        sessionId: this.opts.sessionId,
        keyword,
        category,
        host: this.opts.host,
        slotId: this.opts.slotId,
        city,
        district,
        dong,
        source: "naver_place",
      });
      runStarted = true;
    } catch (e) {
      logger.error(
        `crawl_runs startRun 실패: ${e instanceof Error ? e.message : String(e)}`
      );
    }

    try {
      logger.info(
        `🎯 ${city} ${district} ${dong} (검색어 ${this.keywords.length}개: ${this.keywords.join(" / ")}) 처리 시작`
      );

      for (const word of this.keywords) {
        if (this.stopped) break;
        const query = `${district} ${dong} ${word}`;
        this.currentPage = 1;
        this.currentListIndex = 0;

        await this.search(query);
        if (recorder) await recorder.screenshot(this.page, "after_search");
        await this.throwIfBlocked(query);
        this.emitProgress();

        while (!this.stopped) {
          let items: ListItem[];
          try {
            items = await this.collect();
          } catch (err) {
            if (!isStructureAssertError(err) || this.currentPage !== 1) throw err;
            items = await this.recoverList(city, district, dong, query, err);
          }
          // [] 는 '검색 결과 없음' 마커가 확인된 경우뿐이다
          if (items.length === 0) {
            logger.info(`🪹 결과 없음 확인: ${query} (page ${this.currentPage})`);
            break;
          }

          const opened = items[0].openedPlaceId !== undefined;
          if (!opened) this.listIndex.add(await readListState(this.page!, logger));
          const todo = items.filter((item) => {
            if (doneNames.has(item.name)) return false;
            if (matchesCategory(this.keywords, item.category, this.opts.extraCategoryKeywords))
              return true;
            logger.info(`🚫 카테고리 미스매치 skip: "${item.name}" [${item.category}]`);
            return false;
          });
          logger.info(`Page ${this.currentPage}: ${items.length}건 중 ${todo.length}건 처리`);

          let repeated = 0;
          for (const item of todo) {
            if (this.stopped) break;
            this.currentListIndex = item.index;
            doneNames.add(item.name);

            const listedId = item.openedPlaceId ?? this.listIndex.idFor(item.name);
            if (listedId && this.savedPlaceIds.has(listedId)) {
              known += 1;
              logger.info(`⏩ 다른 동에서 저장한 매장 skip: ${item.name} (${listedId})`);
              continue;
            }

            await this.pacer.beforePlace();
            if (this.stopped) break;
            attempted += 1;

            let detail: ScrapedPlaceInfo;
            try {
              detail = await withDeadline(
                this.openAndExtract(args, item, query),
                ITEM_DEADLINE_MS,
                `"${item.name}" 추출`
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (msg.startsWith(`${IP_BLOCK_ERROR}:`) || isStructureAssertError(err)) throw err;
              failed += 1;
              this.consecutiveItemFailures += 1;
              logger.error(`❌ "${item.name}" 추출 실패 (연속 ${this.consecutiveItemFailures}): ${msg}`);

              if (recorder && this.page && !this.page.isClosed())
                await recorder.screenshot(this.page, "item_failure");
              if (!isFatalPageError(msg)) await this.throwIfBlocked(query);
              if (this.consecutiveItemFailures >= BLOCK_AFTER_CONSECUTIVE_ITEM_FAILURES) {
                this.consecutiveItemFailures = 0;
                throw new Error(`${IP_BLOCK_ERROR}: 상세를 연속으로 열지 못함 (${query})`);
              }
              if (isFatalPageError(msg) || msg.startsWith("DEADLINE:")) {
                await this.recycleBrowser("매장 추출 중 페이지 이상");
                await this.restoreList(query);
              }
              continue;
            }
            this.consecutiveItemFailures = 0;
            collected += 1;

            if (seenPlaceIds.has(detail.place_id!)) {
              repeated += 1;
              logger.info(`🔁 이미 저장한 매장 skip: ${detail.shop_name} (${detail.place_id})`);
              continue;
            }
            if (
              !matchesCategory(this.keywords, detail.category_main, this.opts.extraCategoryKeywords)
            ) {
              logger.info(`🚫 detail 카테고리 미스매치 skip: "${detail.shop_name}" [${detail.category_main}]`);
              continue;
            }

            await this.saveRaw(runId, category, query, detail);
            if (!detail.place_id) continue;
            seenPlaceIds.add(detail.place_id);
            saved += 1;
            this.processed += 1;
            this.emitProgress();
            logger.info(`💾 raw 저장 (#${this.processed}): ${detail.shop_name} · ${detail.address ?? "주소 없음"}`);
            if (runStarted)
              await rawRepo
                .updateCounts(runId, { collectedCount: collected, savedCount: saved })
                .catch((e) => logger.debug(`updateCounts 실패: ${String(e)}`));
          }
          if (this.stopped) break;

          // 이름은 다른데 place_id 가 전부 겹치면 엉뚱한 목록을 도는 중이다
          if (repeated >= 3 && repeated === todo.length)
            throw new StructureAssertError("page_repeats", this.currentPage);

          if (opened) break;

          await this.ensureListPage(query);
          const moved = await this.goToNextPageWithRetry(query, pageRetries);
          if (!moved) {
            logger.info(`📌 마지막 페이지: ${query} (${this.currentPage}페이지)`);
            break;
          }
          this.currentPage += 1;
          this.currentListIndex = 0;
          this.emitProgress();
          await humanDelay(this.page!, 1500, 3500);
        }
      }

      if (
        !this.stopped &&
        attempted >= ITEM_FAILURE_MIN_SAMPLE &&
        failed / attempted > MAX_ITEM_FAILURE_RATIO
      )
        throw new StructureAssertError(`item_failures ${failed}/${attempted}`);

      const savedInThisDong = this.processed - processedAtStart;
      if (savedInThisDong === 0 && known === 0) {
        this.consecutiveEmptyDongs += 1;
        logger.warn(
          `🪹 ${city} ${district} ${dong}에서 저장 0건 (연속 빈 동 ${this.consecutiveEmptyDongs})`
        );
        // 임계치 도달 + 아직 알림 안 보낸 상태에서만 1회 알림.
        if (
          this.consecutiveEmptyDongs >= ALERT_EMPTY_DONGS &&
          !this.alertedEmptyDongs
        ) {
          this.alertedEmptyDongs = true;
          await notifyChat({
            category: "empty_dongs",
            severity: "warning",
            title: `차단 의심: ${this.consecutiveEmptyDongs}개 동 연속 저장 0건`,
            context: {
              "검색어": keyword,
              "최근 위치": `${city} ${district} ${dong}`,
              "세션 ID": this.opts.sessionId,
              "권장 조치":
                "이 세션에서는 더 이상 같은 알림 안 옵니다. 정지 후 SlowMo↑ 또는 IP 변경 권장.",
            },
          }).catch(() => undefined);
        }
      } else {
        // 정상 동 만나면 카운터는 reset (다만 alertedEmptyDongs 는 세션 끝까지 sticky)
        this.consecutiveEmptyDongs = 0;
      }

      // missing 판정은 v3 에선 크롤러가 하지 않는다 — canonical sync 함수가
      // completed run 커버리지를 근거로 일괄 처리한다(빨래방 누락 재발 방지의 일부).

      logger.info(
        this.stopped
          ? `🛑 중지됨 (${city} ${district} ${dong} page=${this.currentPage}, idx=${this.currentListIndex})`
          : `✅ ${city} ${district} ${dong} 완료 (이 동에서 ${savedInThisDong}건, 다른 동에서 저장해 건너뜀 ${known}건, 누적 ${this.processed}건)`
      );

      // run 정상 종료
      if (runStarted) {
        try {
          await rawRepo.finishRun(runId, {
            status: this.stopped ? "aborted" : "completed",
            collectedCount: collected,
            savedCount: saved,
            pageRetries,
          });
          if (!this.stopped)
            for (const id of seenPlaceIds) this.savedPlaceIds.add(id);
        } catch (e) {
          logger.warn(
            `finishRun(completed) 실패: ${e instanceof Error ? e.message : String(e)}`
          );
        }
      }
      recorder?.finalizeSuccess({ city, district, dong, collected, saved });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status: RunStatus = msg.startsWith(`${IP_BLOCK_ERROR}:`)
        ? "blocked"
        : msg.startsWith("CRAWL_ABORT:")
        ? "aborted"
        : isStructureAssertError(err)
        ? "assert_failed"
        : "error";
      const dump = recorder ? await recorder.finalizeFailure(`${status}: ${msg}`) : null;
      if (runStarted) {
        await rawRepo
          .finishRun(runId, {
            status,
            collectedCount: collected,
            savedCount: saved,
            error: msg,
            dumpLocation: dump?.location,
            failureDetail: err instanceof StructureAssertError ? err.detail : undefined,
            pageRetries,
          })
          .catch(() => undefined);
      }
      throw err;
    }
  }

  private async openAndExtract(
    { city, district, dong }: ProcessOneArgs,
    item: ListItem,
    query: string
  ): Promise<ScrapedPlaceInfo> {
    const { logger } = this.opts;
    const page = this.page!;
    const placeId = item.openedPlaceId ?? (await this.clickAndAwait(item, query));

    return extractDetail(
      page,
      {
        city,
        district,
        dong,
        pageNo: this.currentPage,
        listIndex: item.index,
        shopName: item.name,
        category: item.category,
        placeId,
        collectMenu: this.opts.collectMenu,
      },
      logger
    );
  }

  private async clickAndAwait(item: ListItem, query: string): Promise<string> {
    await this.ensureListPage(query);
    const page = this.page!;
    const previousId = placeIdFromUrl(page.url());
    if (!(await clickListItem(page, item.name, this.opts.logger)))
      throw new Error("목록에서 누르지 못함");

    return awaitFreshPlace(page, previousId, item.name);
  }

  private async saveRaw(
    runId: string,
    category: string,
    query: string,
    detail: ScrapedPlaceInfo
  ): Promise<void> {
    const { rawRepo, logger, keyword, sessionId } = this.opts;
    for (;;) {
      try {
        await rawRepo.insertRaw({
          runId,
          placeId: detail.place_id ?? null,
          category,
          source: "naver_place",
          payload: { ...detail, naver_search: query },
          partial: !detail.place_id,
          scrapedAt: detail.scraped_at,
        });
        this.consecutiveSaveFailures = 0;
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.consecutiveSaveFailures += 1;
        logger.error(
          `❌ 저장 실패 (연속 ${this.consecutiveSaveFailures}/${MAX_CONSECUTIVE_SAVE_FAILURES}): ${msg}`
        );
        if (this.consecutiveSaveFailures >= MAX_CONSECUTIVE_SAVE_FAILURES) {
          await notifyChat({
            category: "save_failures",
            severity: "critical",
            title: `저장 ${MAX_CONSECUTIVE_SAVE_FAILURES}회 연속 실패 — 세션 자동 종료`,
            context: {
              "검색어": keyword,
              "세션 ID": sessionId,
              "마지막 에러": msg,
            },
          }).catch(() => undefined);
          throw new Error(`CRAWL_ABORT: 저장이 연속 실패 — 세션 자동 종료 (마지막: ${msg})`);
        }
        await sleepUntilAborted(3_000 * this.consecutiveSaveFailures, this.opts.signal);
        if (this.stopped) throw new Error(`중지됨 (저장 실패: ${msg})`);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  async dispose(): Promise<void> {
    try {
      await this.browser.close();
    } catch {
      /* ignore */
    }
  }
}
