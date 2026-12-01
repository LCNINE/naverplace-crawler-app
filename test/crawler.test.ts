import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { CrawlSession } from "../src/main/crawler/runner.js";
import { Pacer } from "../src/main/crawler/core/pacer.js";
import { matchesCategory, splitKeywords } from "../src/main/crawler/utils/category-match.js";
import { installFakeNaver, type FakeOptions, type FakeShop } from "./fake-naver.js";

const debug = process.env.DEBUG_CRAWL === "1";
const write = (a: unknown, b?: string) => debug && console.log(b ?? a, b ? a : "");
const logger = { trace: () => {}, debug: () => {}, info: write, warn: write, error: write, fatal: write };
const noPace = { placesPerHour: 1e6, gapMs: [0, 1], restEvery: [1e6, 1e6 + 1], restMs: [0, 1] } as any;

let browser: Browser;
before(async () => {
  browser = await chromium.launch({ channel: process.env.TEST_CHROME_CHANNEL || undefined });
});
after(() => browser.close());

const shops = (from: number, n: number): FakeShop[] =>
  Array.from({ length: n }, (_, i) => ({ id: String(1000 + from + i), name: `매장${from + i}`, category: "반영구화장" }));

async function crawl(fake: FakeOptions, keyword = "반영구") {
  const rows: any[] = [];
  const finished: any[] = [];
  const abort = new AbortController();
  const session = new CrawlSession({
    sessionId: "t", mode: "single", keyword, city: "서울", district: "강남구", dong: "삼성동",
    headful: false, slowMo: 0, collectMenu: false, logger, pace: noPace,
    onProgress: () => {}, signal: abort.signal,
    rawRepo: {
      startRun: async (m) => m.runId,
      insertRaw: async (r) => void rows.push(r),
      updateCounts: async () => {},
      finishRun: async (_id, s) => void finished.push(s),
    },
  });
  let clicks: string[] = [];
  let ctx: any;
  (session as any).browser = {
    launch: async () => {
      ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      clicks = await installFakeNaver(ctx, fake);
    },
    newPage: () => ctx.newPage(),
    close: async () => void (await ctx?.close().catch(() => {})),
  };
  const error = await session.start().then(() => null, (e) => e as Error);
  return { rows, finished, clicks, error };
}

test("2페이지에서 목록이 1페이지로 튀어도 중복·섞임 없이 끝난다", { timeout: 240_000 }, async () => {
  const page1 = shops(0, 12);
  const page2 = shops(12, 4);
  const { rows, finished, error } = await crawl({
    results: () => [page1, page2],
    resetAfter: new Set(["매장12"]),
  });
  assert.equal(error, null);
  assert.equal(finished[0].status, "completed");
  assert.deepEqual(
    rows.map((r) => [r.payload.shop_name, r.placeId]),
    [...page1, ...page2].map((s) => [s.name, s.id])
  );
  assert.equal(rows[0].payload.category_main, "반영구화장");
  assert.equal(rows[0].payload.address, "서울 강남구 테스트로 1000");
});

test("검색어를 나눠 찾고 겹치는 매장은 한 번만, 광고·다른 업종은 열지 않는다", { timeout: 120_000 }, async () => {
  const [a, b, c] = shops(0, 3);
  const ad = { id: "9001", name: "광고매장", category: "반영구화장", ad: true };
  const other = { id: "9002", name: "카페", category: "카페,디저트" };
  const { rows, finished, clicks, error } = await crawl(
    { results: (q) => (q.endsWith("반영구") ? [[ad, a, b, other]] : q.endsWith("미용문신") ? [[b, c]] : []) },
    "반영구, 미용문신,"
  );
  assert.equal(error, null);
  assert.equal(finished[0].status, "completed");
  assert.deepEqual(rows.map((r) => r.placeId), [a.id, b.id, c.id]);
  assert.deepEqual(clicks, [a.id, b.id, c.id]);
  assert.equal(rows[2].payload.naver_search, "강남구 삼성동 미용문신");
});

test("차단 화면이면 blocked 로 멈춘다", { timeout: 60_000 }, async () => {
  const { rows, finished, error } = await crawl({ results: () => [], captchaOn: "반영구" });
  assert.match(error!.message, /^IP_BLOCK:/);
  assert.equal(finished[0].status, "blocked");
  assert.equal(rows.length, 0);
});

test("상세를 많이 못 열면 completed 로 끝내지 않는다", { timeout: 180_000 }, async () => {
  const list = shops(0, 6);
  const { rows, finished } = await crawl({
    results: () => [list],
    dead: new Set(["매장1", "매장3"]),
  });
  assert.deepEqual(rows.map((r) => r.placeId), ["1000", "1002", "1004", "1005"]);
  assert.equal(finished[0].status, "assert_failed");
});

test("시간당 한도", () => {
  const pacer = new Pacer(logger, new AbortController().signal, { ...noPace, placesPerHour: 2 });
  const t = 10_000_000;
  (pacer as any).opened = [t - 1_800_000, t - 600_000];
  assert.equal(pacer.quotaWaitMs(t), 1_800_000);
  (pacer as any).opened = [t - 3_700_000, t - 600_000];
  assert.equal(pacer.quotaWaitMs(t), 0);
});

test("검색어 분리와 업종 매칭은 띄어쓰기를 무시한다", () => {
  const words = splitKeywords("반영구,반영구 화장,반영구화장,미용문신,");
  assert.deepEqual(words, ["반영구", "반영구 화장", "미용문신"]);
  assert.ok(matchesCategory(words, "반영구화장"));
  assert.ok(matchesCategory(["빨래방"], "코인세탁소", ["세탁"]));
  assert.ok(!matchesCategory(words, "카페"));
});
