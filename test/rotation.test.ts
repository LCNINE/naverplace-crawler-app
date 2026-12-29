import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DONGS } from "../src/main/crawler/config/dongs.js";
import { CrawlSession } from "../src/main/crawler/runner.js";
import { StructureAssertError } from "../src/main/crawler/asserts.js";
import { Rotation, type RunItem } from "../src/main/rotation.js";

let file = "";
beforeEach(() => void (file = join(mkdtempSync(join(tmpdir(), "rotation-")), "rotation.json")));

const untilAborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) =>
    signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve())
  );
const at = (next: number, saved: number, failed: number[] = []) => ({ next, failed, ...DONGS[0], saved, settled: saved });
const tick = () => new Promise((r) => setTimeout(r, 5));

test("전국 동은 621개다", () => assert.equal(DONGS.length, 621));

test("순서대로 돌고 끝나면 처음부터 반복한다", async () => {
  const ran: string[] = [];
  const r: Rotation = new Rotation(file, async (item, signal, onProgress) => {
    ran.push(item.category);
    onProgress(at(621, 10, [0]));
    if (ran.length === 6) r.stop();
  });
  r.start();
  await r.idle();
  assert.deepEqual(ran, ["skin_shops", "nail_shops", "lash_shops", "PMU_Brows", "skin_shops", "nail_shops"]);
  const skin = r.view().items[0];
  assert.equal(skin.last?.saved, 10);
  assert.deepEqual(skin.last?.missed, ["서울 강남구 삼성동"]);
  assert.equal(skin.progress, undefined);
});

test("반복을 끄면 한 바퀴만 돈다", async () => {
  let count = 0;
  const r = new Rotation(file, async () => void count++);
  r.setRepeat(false);
  r.start();
  await r.idle();
  assert.equal(count, 4);
  assert.equal(r.view().running, false);
  assert.equal(r.view().currentId, r.view().items[0].id);
});

test("앱을 껐다 켜면 멈춘 동부터 이어서 돌고, 멈추기를 눌렀으면 가만히 있는다", async () => {
  const seen: unknown[] = [];
  const run: RunItem = async (item, signal, onProgress) => {
    seen.push([item.category, item.progress?.next, item.progress?.failed]);
    onProgress(at(44, 4102, [3]));
    await untilAborted(signal);
  };
  const first = new Rotation(file, run);
  first.start();
  await tick();
  await first.quit();

  const second = new Rotation(file, run);
  second.resume();
  await tick();
  assert.deepEqual(seen, [["skin_shops", undefined, undefined], ["skin_shops", 44, [3]]]);
  second.stop();
  await second.idle();

  new Rotation(file, run).resume();
  await tick();
  assert.equal(seen.length, 2);
});

test("실패하면 다음으로 넘어가지 않고 이유를 남긴 채 멈춘다", async () => {
  let count = 0;
  const r = new Rotation(file, async () => {
    count++;
    throw new Error("CRAWL_ABORT: IP 차단");
  });
  r.start();
  await r.idle();
  assert.equal(count, 1);
  assert.equal(r.view().running, false);
  assert.match(r.view().error ?? "", /IP 차단/);
});

test("돌던 카테고리를 빼면 다음 카테고리로 간다", async () => {
  const ran: string[] = [];
  const r = new Rotation(file, async (item, signal) => {
    ran.push(item.category);
    await untilAborted(signal);
  });
  r.start();
  await tick();
  r.remove(r.view().items[0].id);
  await tick();
  assert.deepEqual(ran, ["skin_shops", "nail_shops"]);
  r.stop();
  await r.idle();
});

test("이름은 영어만 받고, 한 번 모은 카테고리는 이름을 바꾸지 않는다", () => {
  const r = new Rotation(file, async () => {});
  const input = { keyword: "왁싱", extra: [] };
  assert.throws(() => r.save({ ...input, name: "왁싱샵" }), /영어/);
  assert.throws(() => r.save({ ...input, name: "Skin_Shops" }), /이미 있는/);
  assert.throws(() => r.save({ ...input, name: "raw_places" }), /쓸 수 없는/);
  assert.throws(() => r.save({ ...input, name: "waxing_shops", keyword: " , " }), /검색어/);
  assert.equal(r.view().items.length, 4);

  r.save({ ...input, name: "waxing_shops" });
  const added = r.view().items[4];
  r.save({ ...input, id: added.id, name: "waxing" });
  assert.equal(r.view().items[4].category, "waxing");
  r.lock(added.id);
  r.save({ ...input, id: added.id, name: "other", keyword: "왁싱샵" });
  assert.deepEqual([r.view().items[4].category, r.view().items[4].keyword], ["waxing", "왁싱샵"]);
  r.raise(added.id);
  assert.equal(r.view().items[3].id, added.id);
});

test("예전 버전의 진행 기록을 이어받는다", () => {
  const base = { mode: "all_korea", keyword: "피부관리, 피부관리실, 에스테틱, 피부샵", processed: 4102, updatedAt: "2026-12-29T00:00:00Z" };
  const nail = { ...base, ...DONGS[620], keyword: "네일, 네일샵, 젤네일, 네일아트", status: "completed", updatedAt: "2026-12-24T00:00:00Z" };
  const open = (status: string) =>
    new Rotation(join(mkdtempSync(join(tmpdir(), "legacy-")), "r.json"), async () => {}, undefined, undefined, () => [
      nail,
      { ...base, ...DONGS[44], status },
    ]).view();

  const midway = open("stopped");
  assert.equal(midway.items[0].progress?.next, 44);
  assert.equal(midway.items[1].last?.saved, 4102);
  assert.equal(midway.currentId, midway.items[0].id);

  const finished = open("completed");
  assert.equal(finished.currentId, finished.items[1].id);
});

test("깨진 파일은 옆에 남기고 새로 시작한다", () => {
  writeFileSync(file, "{oops");
  assert.equal(new Rotation(file, async () => {}).view().items.length, 4);
  assert.equal(readFileSync(`${file}.broken`, "utf8"), "{oops");
});

/** 브라우저 없이 동 순회만 본다 */
function korea(resumeFrom: { next: number; failed: number[] }, result: (dong: string, attempt: number) => Error | null) {
  const tried: number[] = [];
  const quiet = () => {};
  const session = new CrawlSession({
    sessionId: "t", mode: "all_korea", keyword: "k", headful: false, slowMo: 0, resumeFrom, dongGapMs: [0, 1],
    logger: { trace: quiet, debug: quiet, info: quiet, warn: quiet, error: quiet, fatal: quiet },
    onProgress: quiet, signal: new AbortController().signal, rawRepo: {} as any,
  });
  const s = session as any;
  s.recycleBrowser = async () => {};
  s.processOne = async (place: (typeof DONGS)[number]) => {
    const index = DONGS.indexOf(place);
    tried.push(index);
    s.processed += 5;
    const error = result(place.dong, tried.filter((i) => i === index).length);
    if (error) throw error;
  };
  return { tried, session, run: () => s.runAllKorea() as Promise<void> };
}

test("못 모은 동은 마지막에 한 번만 더 돈다", async () => {
  const { tried, session, run } = korea({ next: 617, failed: [2] }, (dong, attempt) => {
    if (dong === DONGS[618].dong && attempt === 1) return new StructureAssertError("x");
    return dong === DONGS[619].dong ? new Error("closed") : null;
  });
  await run();
  assert.deepEqual(tried, [617, 618, 619, 620, 2, 618, 619]);
  const state = session.getState();
  assert.deepEqual([state.next, state.failed, state.processed], [621, [619], 20]);
});

test("다섯 동이 연달아 실패하면 멈추고, 그 자리부터 이어갈 수 있다", async () => {
  const { tried, session, run } = korea({ next: 100, failed: [] }, () => new Error("net::ERR_INTERNET_DISCONNECTED"));
  await assert.rejects(run(), /CRAWL_ABORT/);
  assert.equal(tried.length, 5);
  assert.deepEqual([session.getState().next, session.getState().failed], [104, [100, 101, 102, 103]]);
});

test("다시 도는 동이 전부 실패해도 다음 카테고리로 넘어갈 수 있게 끝난다", async () => {
  const { tried, run } = korea({ next: 621, failed: [1, 2, 3, 4, 5, 6] }, () => new StructureAssertError("x"));
  await run();
  assert.equal(tried.length, 6);
});
