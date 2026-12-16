import type { Page, Frame } from "playwright";
import { Logger } from "../logging/logger.js";
import { findSearchFrameByUrl, waitForSearchFrame } from "../utils/selectors.js";
import { StructureAssertError } from "../asserts.js";
import { placeIdFromUrl } from "./place-identity.js";

export interface ListItem {
  index: number;
  name: string;
  category?: string;
  /** 결과가 한 곳이라 목록 없이 상세가 바로 열렸다. 이때 주소창엔 place_id 가 없다 */
  openedPlaceId?: string;
}

const SCROLL_CONTAINER = "#_pcmap_list_scroll_container";

/** 네이버가 클래스명을 바꿀 때 여기만 고친다. 앞쪽부터 시도해 처음 매칭된 것을 쓴다. */
const NAME_SELECTORS = ["span.nuCTT", "span.O_Uah", "span.YwYLL"];
const CATEGORY_SELECTOR = "span.ulItq, span.YzBgS";

// 한 페이지 70곳이면 한 화면씩 40번 가까이 내려야 끝에 닿는다
const MAX_SCROLLS = 100;
const SCROLL_SETTLE_MS = 900;

async function hasEmptyResultMarker(frame: Frame | Page): Promise<boolean> {
  const text = await frame
    .evaluate(() => document.body?.innerText ?? "")
    .catch(() => "");
  return /검색\s*결과가\s*없|조건에\s*맞는[^.]*없|결과가\s*없습니다|업체가\s*없|장소가\s*없|찾을\s*수\s*없습니다/.test(
    text
  );
}

/** 지금 화면에 렌더된 매장. 광고 카드는 클릭당 과금이라 수집 대상에서 뺀다. */
function readVisibleItems(
  frame: Frame
): Promise<{ name: string; category: string }[]> {
  return frame.evaluate(
    ({ nameSelectors, categorySelector }) => {
      const clean = (s?: string | null) => (s ?? "").replace(/\s+/g, " ").trim();
      let spans: Element[] = [];
      for (const sel of nameSelectors) {
        spans = Array.from(document.querySelectorAll(sel));
        if (spans.length > 0) break;
      }
      return spans
        .filter((span) => {
          const li = span.closest("li");
          if (!li) return true;
          return !Array.from(li.querySelectorAll("a, span, em")).some(
            (el) => clean(el.textContent) === "광고"
          );
        })
        .map((span) => ({
          name: clean(span.textContent),
          category: clean(
            span.closest("li")?.querySelector(categorySelector)?.textContent
          ),
        }))
        .filter((item) => item.name.length > 0);
    },
    { nameSelectors: NAME_SELECTORS, categorySelector: CATEGORY_SELECTOR }
  );
}

/** 한 화면만큼 내린다. 더 내려갈 곳이 없으면 false. */
function scrollDown(frame: Frame): Promise<boolean> {
  return frame.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (!el) return false;
    const before = el.scrollTop;
    el.scrollTop = before + Math.max(300, el.clientHeight * 0.9);
    return el.scrollTop > before;
  }, SCROLL_CONTAINER);
}

function scrollToTop(frame: Frame): Promise<void> {
  return frame.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (el) el.scrollTop = 0;
  }, SCROLL_CONTAINER);
}

export async function collectListItems(
  page: Page,
  log: Logger
): Promise<ListItem[]> {
  const frame = await waitForSearchFrame(page, log);
  if (!frame) return withoutListFrame(page, log);

  const byName = new Map<string, ListItem>();
  const absorb = async () => {
    for (const { name, category } of await readVisibleItems(frame)) {
      const known = byName.get(name);
      if (known) {
        known.category ||= category || undefined;
        continue;
      }
      byName.set(name, {
        index: byName.size,
        name,
        category: category || undefined,
      });
    }
  };

  await absorb();
  for (let i = 0, idle = 0; i < MAX_SCROLLS && idle < 2; i++) {
    const before = byName.size;
    const scrolled = await scrollDown(frame);
    await page.waitForTimeout(SCROLL_SETTLE_MS);
    await absorb();
    idle = !scrolled && byName.size === before ? idle + 1 : 0;
  }

  const items = [...byName.values()];
  if (items.length > 0) {
    const withCategory = items.filter((i) => i.category).length;
    log.info(`📋 매장 ${items.length}곳 수집 (카테고리 ${withCategory}곳)`);
    return items;
  }

  if (await hasEmptyResultMarker(frame)) {
    log.info("🪹 '검색 결과 없음' 마커 확인 — 실제 빈 동으로 처리");
    return [];
  }
  throw new StructureAssertError("list_empty_no_marker");
}

/**
 * 네이버는 결과가 한 곳이면 목록 없이 상세를 바로 열고, 없으면 목록 대신 바깥 화면에 알린다.
 * 둘 다 아니면 차단이나 구조 변경일 수 있으므로 빈 동으로 넘기지 않는다.
 */
async function withoutListFrame(page: Page, log: Logger): Promise<ListItem[]> {
  const opened = await readOpenedPlace(page);
  if (opened) {
    log.info(`📍 목록 없이 상세가 바로 열림 — 한 곳: ${opened.name} (${opened.openedPlaceId})`);
    return [{ index: 0, ...opened }];
  }

  if (await hasEmptyResultMarker(page)) {
    log.info("🪹 목록 없이 '검색 결과 없음' 확인 — 실제 빈 동으로 처리");
    return [];
  }
  throw new StructureAssertError("search_iframe_missing");
}

async function readOpenedPlace(
  page: Page
): Promise<{ name: string; category?: string; openedPlaceId: string } | null> {
  const el = await page.$('iframe#entryIframe, iframe[id*="entryIframe"]');
  const frame = await el?.contentFrame();
  const openedPlaceId = frame && placeIdFromUrl(frame.url());
  if (!openedPlaceId) return null;

  const title = await frame
    .evaluate(() => {
      const spans = document.querySelectorAll("#_title span");
      const og = document.querySelector('meta[property="og:title"]')?.getAttribute("content");

      return {
        name: spans[0]?.textContent || og?.replace(/\s*:\s*네이버.*$/, "") || "",
        category: spans[1]?.textContent || "",
      };
    })
    .catch(() => null);
  const name = title?.name.replace(/\s+/g, " ").trim();
  if (!name) return null;

  return { name, category: title!.category.trim() || undefined, openedPlaceId };
}

/**
 * 순번이 아니라 매장명으로 찾아 누른다. 목록은 새로 그려지면 순번이 밀리고 일부만
 * 렌더되므로, 안 보이면 맨 위부터 내려가며 찾는다.
 */
export async function clickListItem(
  page: Page,
  name: string,
  log: Logger
): Promise<boolean> {
  const frame = await waitForSearchFrame(page, log);
  if (!frame) return false;

  const tryClick = async (): Promise<boolean> => {
    const handle = await frame.evaluateHandle(
      ({ name, nameSelectors }) => {
        const clean = (s?: string | null) =>
          (s ?? "").replace(/\s+/g, " ").trim();
        for (const sel of nameSelectors) {
          for (const span of Array.from(document.querySelectorAll(sel))) {
            if (clean(span.textContent) !== name) continue;
            const li = span.closest("li");
            const isAd =
              li &&
              Array.from(li.querySelectorAll("a, span, em")).some(
                (el) => clean(el.textContent) === "광고"
              );
            if (isAd) continue;
            return span.closest("a") ?? li?.querySelector("a") ?? null;
          }
        }
        return null;
      },
      { name, nameSelectors: NAME_SELECTORS }
    );
    const anchor = handle.asElement();
    if (!anchor) return false;
    await anchor.scrollIntoViewIfNeeded();
    await anchor.click({ timeout: 10_000 });
    return true;
  };

  try {
    if (await tryClick()) return true;
    await scrollToTop(frame);
    for (let i = 0, idle = 0; i < MAX_SCROLLS && idle < 2; i++) {
      await page.waitForTimeout(SCROLL_SETTLE_MS);
      if (await tryClick()) return true;
      idle = (await scrollDown(frame)) ? 0 : idle + 1;
    }
    log.warn(`❌ 목록에서 "${name}" 을 찾지 못함`);
    return false;
  } catch (e) {
    log.error(
      { error: e instanceof Error ? e.message : String(e) },
      `❌ "${name}" 클릭 실패`
    );
    return false;
  }
}

interface Pagination {
  current: number | null;
  nextNumberLink: boolean;
  nextArrow: boolean;
}

async function readPagination(frame: Frame): Promise<Pagination> {
  return frame.evaluate(() => {
    const links = Array.from(document.querySelectorAll("a"));
    const isEnabled = (a: Element) => a.getAttribute("aria-disabled") !== "true";
    const numbers = links.filter(
      (a) =>
        /mBN2s/.test(a.className) && /^\d+$/.test((a.textContent ?? "").trim())
    );
    const active = numbers.find(
      (a) => /qxokY/.test(a.className) || a.hasAttribute("aria-current")
    );
    const current = active ? Number((active.textContent ?? "").trim()) : null;
    return {
      current,
      nextNumberLink:
        current !== null &&
        numbers.some(
          (a) =>
            Number((a.textContent ?? "").trim()) === current + 1 && isEnabled(a)
        ),
      nextArrow: links.some(
        (a) => (a.textContent ?? "").trim() === "다음페이지" && isEnabled(a)
      ),
    };
  });
}

/** 현재 페이지 번호. 페이지 버튼이 없으면 null (한 페이지짜리 결과). */
export async function getCurrentPageNumber(
  page: Page,
  log: Logger
): Promise<number | null> {
  const frame = await waitForSearchFrame(page, log);
  return frame ? (await readPagination(frame)).current : null;
}

/** 지금 목록에 그려진 매장 이름을 이어 붙인 것. 페이지가 바뀌었는지 번호와 별개로 확인한다 */
function readListSignature(frame: Frame): Promise<string> {
  return frame.evaluate((nameSelectors) => {
    for (const sel of nameSelectors) {
      const spans = Array.from(document.querySelectorAll(sel));
      if (spans.length > 0) return spans.map((s) => (s.textContent ?? "").trim()).join("|");
    }
    return "";
  }, NAME_SELECTORS);
}

/**
 * 마지막 페이지면 false. 네이버는 마지막 페이지 뒤에도 버튼을 하나 더 띄울 때가 있어
 * 누르면 '조건에 맞는 업체가 없습니다' 가 뜨는데, 이것도 마지막 페이지다.
 * 넘긴 페이지에 한 곳만 있으면 목록 대신 그 상세가 바로 열리므로 그 매장을 돌려준다.
 * 다음 페이지가 있는데 넘어가지 못하면 누락이므로 throw.
 */
export async function goToNextPage(page: Page, log: Logger): Promise<boolean | ListItem> {
  const frame = await waitForSearchFrame(page, log);
  if (!frame) throw new StructureAssertError("search_iframe_missing");

  const before = await readPagination(frame);
  if (!before.nextNumberLink && !before.nextArrow) return false;
  const beforeList = await readListSignature(frame).catch(() => "");
  const beforeOpenedId = (await readOpenedPlace(page).catch(() => null))?.openedPlaceId;

  const target = before.nextNumberLink
    ? frame
        .locator('a[class*="mBN2s"]')
        .filter({ hasText: new RegExp(`^\\s*${before.current! + 1}\\s*$`) })
    : frame.locator("a").filter({ hasText: /^\s*다음페이지\s*$/ });
  await target.first().click({ timeout: 15_000 });

  let after: Pagination | null = null;
  let afterList = "";
  let afterUrl = "";
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(500);
    const listFrame = await findSearchFrameByUrl(page);
    if (!listFrame) {
      const opened = await readOpenedPlace(page).catch(() => null);
      if (opened && opened.openedPlaceId !== beforeOpenedId) {
        log.info(`📍 ${(before.current ?? 1) + 1}페이지는 한 곳이라 상세가 바로 열림: ${opened.name} (${opened.openedPlaceId})`);
        return { index: 0, ...opened };
      }
    }
    // 클릭으로 목록 프레임이 새로 그려지면 잡아 둔 frame 은 옛것이 된다
    const now = listFrame ?? frame;
    after = await readPagination(now).catch(() => null);
    afterList = await readListSignature(now).catch(() => "");
    afterUrl = now.url();
    const numberMoved = after?.current != null && after.current > (before.current ?? 1);
    const listMoved = afterList !== "" && beforeList !== "" && afterList !== beforeList;
    if (numberMoved || listMoved) {
      // 번호가 먼저 바뀌고 목록이 뒤따라 그려진다
      await page.waitForTimeout(2000);
      log.info(`📄 ${after?.current ?? "?"}페이지로 이동${numberMoved ? "" : " (번호 대신 목록 변화로 확인)"}`);
      return true;
    }
    if (listFrame && afterList === "" && (await hasEmptyResultMarker(listFrame))) {
      log.info(`📌 ${(before.current ?? 1) + 1}페이지 버튼은 있지만 '결과 없음' — 마지막 페이지`);
      return false;
    }
  }
  throw new StructureAssertError("next_page_stuck", {
    before,
    after,
    clicked: before.nextNumberLink ? `${before.current! + 1}` : "다음페이지",
    beforeFirst: beforeList.split("|").slice(0, 3),
    afterFirst: afterList.split("|").slice(0, 3),
    frameUrl: afterUrl,
    staleFrameDetached: frame.isDetached(),
  });
}

/** 검색 직후(1페이지)에서 목표 페이지까지 순서대로 넘긴다. */
export async function goToSpecificPage(
  page: Page,
  targetPage: number,
  log: Logger
): Promise<boolean> {
  let current = (await getCurrentPageNumber(page, log)) ?? 1;
  while (current < targetPage) {
    if ((await goToNextPage(page, log)) !== true) return false;
    current = (await getCurrentPageNumber(page, log)) ?? current + 1;
  }
  return current === targetPage;
}

/** 목록 프레임이 처음에 담아 온 데이터. 없으면 빈 배열. */
export async function readListState(page: Page, log: Logger): Promise<unknown[]> {
  const frame = await waitForSearchFrame(page, log);
  if (!frame) return [];
  return frame
    .evaluate(() => {
      const state = (window as { __APOLLO_STATE__?: Record<string, unknown> })
        .__APOLLO_STATE__;
      return Object.values(state ?? {}).flatMap((v) => {
        const { id, name } = (v ?? {}) as { id?: unknown; name?: unknown };
        return typeof name === "string" && id ? [{ id: String(id), name }] : [];
      });
    })
    .catch(() => []);
}
