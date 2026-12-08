import type { Frame, Page } from "playwright";
import { normalizeText } from "../extractors/place.js";

/** 상세 주소는 업종마다 경로가 다르다: /place/{id}, /nailshop/{id}/home, /hairshop/{id}/home 등 */
export function placeIdFromUrl(url: string): string | undefined {
  return url.match(/\/[a-z]+\/(\d+)(?=[/?#]|$)/)?.[1];
}

async function entryContentFrame(page: Page): Promise<Frame | null> {
  const el = await page.$('iframe#entryIframe, iframe[id*="entryIframe"]');
  return (await el?.contentFrame()) ?? null;
}

/** 결과가 한 곳이라 상세가 바로 열리면 주소창엔 place_id 가 없다. 상세 프레임 주소를 먼저 본다 */
export async function openedPlaceId(page: Page): Promise<string | undefined> {
  const frame = await entryContentFrame(page).catch(() => null);

  return (frame && placeIdFromUrl(frame.url())) || placeIdFromUrl(page.url());
}

async function entryShowsName(page: Page, name: string): Promise<boolean> {
  const frame = await entryContentFrame(page);
  const text = await frame
    ?.evaluate(() =>
      [
        document.querySelector("#_title")?.textContent,
        document.querySelector("h1")?.textContent,
        document
          .querySelector('meta[property="og:title"]')
          ?.getAttribute("content"),
      ].join(" ")
    )
    .catch(() => "");
  return normalizeText(text).includes(normalizeText(name));
}

/**
 * 클릭한 매장의 상세가 실제로 열릴 때까지 기다린다.
 * 이전 매장 화면이 남은 채로 추출하면 이름과 place_id 가 서로 다른 매장의 것이 된다.
 */
export async function awaitFreshPlace(
  page: Page,
  previousId: string | undefined,
  name: string,
  timeoutMs = 12_000
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const id = placeIdFromUrl(page.url());
    if (id && id !== previousId) {
      const frame = await entryContentFrame(page).catch(() => null);
      if (frame?.url().includes(id)) return id;
    }
    await page.waitForTimeout(250);
  }

  // 검색이 첫 매장을 미리 열어 둔 경우 — 같은 id 라도 이름이 맞으면 그 매장이다
  const id = placeIdFromUrl(page.url());
  if (id && (await entryShowsName(page, name).catch(() => false))) return id;
  throw new Error(`매장 상세가 열리지 않음: "${name}"`);
}
