import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { CrawlSession } from "../src/main/crawler/runner.js";
import { Pacer } from "../src/main/crawler/core/pacer.js";
import { matchesCategory, splitKeywords } from "../src/main/crawler/utils/category-match.js";
import { regionFromAddress } from "../src/main/crawler/extractors/region.js";
import { PlaceIndex } from "../src/main/crawler/naver/place-index.js";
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
  Array.from({ length: n }, (_, i) => ({ id: String(10001000 + from + i), name: `매장${from + i}`, category: "반영구화장" }));

async function crawl(
  fake: FakeOptions,
  keyword = "반영구",
  run = (s: CrawlSession): Promise<void> => s.start()
) {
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
  let searches: string[] = [];
  let ctx: any;
  (session as any).browser = {
    launch: async () => {
      ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      ({ clicks, searches } = await installFakeNaver(ctx, fake));
    },
    newPage: () => ctx.newPage(),
    close: async () => void (await ctx?.close().catch(() => {})),
  };
  const error = await run(session).then(() => null, (e) => e as Error);
  return { rows, finished, clicks, searches, error };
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
  assert.equal(rows[0].payload.district, "강남구");
  assert.equal(rows[0].payload.address, "서울 강남구 테스트로 10001000");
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

test("결과가 한 곳이라 상세가 바로 열리면 그 매장을 저장한다", { timeout: 120_000 }, async () => {
  const only = { id: "10005555", name: "길상 반영구", category: "반영구화장" };
  const { rows, finished, searches, error } = await crawl({ results: () => [], noList: () => only });
  assert.equal(error, null);
  assert.equal(finished[0].status, "completed");
  assert.deepEqual(rows.map((r) => [r.payload.shop_name, r.placeId]), [[only.name, only.id]]);
  assert.equal(rows[0].payload.category_main, "반영구화장");
  assert.equal(searches.length, 1);
});

test("목록 없이 바깥에 결과 없음이 뜨면 다시 검색하지 않고 빈 동으로 끝낸다", { timeout: 120_000 }, async () => {
  const { rows, finished, searches, error } = await crawl({ results: () => [], noList: () => "empty" });
  assert.equal(error, null);
  assert.equal(finished[0].status, "completed");
  assert.equal(rows.length, 0);
  assert.equal(searches.length, 1);
});

test("목록도 결과 없음도 없으면 빈 동으로 넘기지 않는다", { timeout: 180_000 }, async () => {
  const { rows, finished, error } = await crawl({ results: () => [], noList: () => "blank" });
  assert.match(error?.message ?? "", /search_iframe_missing/);
  assert.equal(finished[0].status, "assert_failed");
  assert.equal(rows.length, 0);
});

test("다음 페이지로 못 넘어가면 그때 페이지 버튼 상태를 남긴다", { timeout: 120_000 }, async () => {
  const { finished, error } = await crawl({ results: () => [shops(0, 3), shops(3, 2)], stuckPager: true });
  assert.match(error!.message, /next_page_stuck/);
  assert.equal(finished[0].status, "assert_failed");
  assert.equal(finished[0].failureDetail.clicked, "2");
  assert.equal(finished[0].failureDetail.before.current, 1);
  assert.deepEqual(finished[0].failureDetail.afterFirst, ["매장0", "매장1", "매장2"]);
});

test("마지막 페이지 뒤 빈 페이지 버튼을 누르면 결과 없음을 보고 마지막 페이지로 끝낸다", { timeout: 120_000 }, async () => {
  const { rows, finished, error } = await crawl({ results: () => [shops(0, 3), shops(3, 2), []] });
  assert.equal(error, null);
  assert.equal(finished[0].status, "completed");
  assert.deepEqual(rows.map((r) => r.payload.shop_name), ["매장0", "매장1", "매장2", "매장3", "매장4"]);
});

test("넘긴 페이지가 한 곳이라 상세가 바로 열리면 그 매장까지 저장한다", { timeout: 120_000 }, async () => {
  const last = { id: "10009999", name: "마지막 한 곳", category: "반영구화장" };
  const { rows, finished, error } = await crawl({
    results: () => [shops(0, 3), [last]],
    singlePageOpensDetail: true,
    entryPath: "nailshop",
  });
  assert.equal(error, null);
  assert.equal(finished[0].status, "completed");
  assert.deepEqual(
    rows.map((r) => [r.payload.shop_name, r.placeId]),
    [...shops(0, 3), last].map((s) => [s.name, s.id])
  );
});

test("결과가 한 곳인 상세 주소가 업종 경로(/nailshop/)여도 저장한다", { timeout: 120_000 }, async () => {
  const only = { id: "10006666", name: "래쉬 한 곳", category: "반영구화장" };
  const { rows, finished, error } = await crawl({ results: () => [], noList: () => only, entryPath: "nailshop" });
  assert.equal(error, null);
  assert.equal(finished[0].status, "completed");
  assert.deepEqual(rows.map((r) => [r.payload.shop_name, r.placeId]), [[only.name, only.id]]);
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
  assert.deepEqual(rows.map((r) => r.placeId), ["10001000", "10001002", "10001004", "10001005"]);
  assert.equal(finished[0].status, "assert_failed");
});

test("다른 동에서 저장한 매장은 열지 않고, 이름만 같은 다른 매장은 연다", { timeout: 120_000 }, async () => {
  const [a, b, c] = shops(0, 3);
  const twin = { ...a, id: "10007777" };
  const { rows, clicks, finished, error } = await crawl(
    { results: (q) => (q.includes("삼성동") ? [[a, b]] : q.includes("역삼동") ? [[b, c]] : [[twin]]) },
    "반영구",
    async (session) => {
      const s = session as any;
      await s.browser.launch();
      await s.recreatePage();
      for (const dong of ["삼성동", "역삼동", "청담동"])
        await s.processOne({ city: "서울", district: "강남구", dong });
      await session.dispose();
    }
  );
  assert.equal(error, null);
  assert.deepEqual(clicks, [a.id, b.id, c.id, twin.id]);
  assert.equal(rows.length, 4);
  assert.ok(finished.every((f) => f.status === "completed"));
});

test("목록 데이터에서 이름이 겹치면 place_id 를 단정하지 않는다", () => {
  const index = new PlaceIndex();
  index.add([{ data: { items: [{ id: "12345", name: "<b>수노아</b>" }, { id: 67890, name: "보뉴" }] } }]);
  assert.equal(index.idFor("수노아"), "12345");
  index.add({ id: "99999", name: "수노아" });
  assert.equal(index.idFor("수노아"), undefined);
  assert.equal(index.idFor("보뉴"), "67890");
});

test("주소에서 시·구를 읽는다", () => {
  assert.deepEqual(regionFromAddress("서울 광진구 뚝섬로36길 49"), { city: "서울", district: "광진구" });
  assert.deepEqual(regionFromAddress("경기 성남시 분당구 판교로 1"), { city: "경기", district: "성남시" });
  assert.deepEqual(regionFromAddress("전남광주 광산구 마항1길 1"), { city: "광주", district: "광산구" });
  assert.deepEqual(regionFromAddress("강원특별자치 동해시 임항로 1"), { city: "강원", district: "동해시" });
  assert.deepEqual(regionFromAddress("세종 가름로 253"), { city: "세종", district: "세종시" });
  assert.equal(regionFromAddress(""), undefined);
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
