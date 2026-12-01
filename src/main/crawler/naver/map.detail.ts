import type { Page } from "playwright";
import { Logger } from "../logging/logger.js";
import { entryFrame } from "../utils/selectors.js";
import { regionFromAddress } from "../extractors/region.js";
import { placeIdFromUrl } from "./place-identity.js";
import {
  extractDongFromAddress,
  extractInstagramUsername,
  normalizeText,
  ScrapedPlaceInfo,
} from "../extractors/place.js";

export async function extractDetail(
  page: Page,
  ctx: {
    city: string;
    district: string;
    dong: string;
    pageNo: number;
    listIndex: number;
    shopName: string;
    /** 목록 카드에서 읽은 업종. 상세에서 못 읽었을 때 쓴다. */
    category?: string;
    /** 이 매장으로 확인된 place_id (awaitFreshPlace 결과) */
    placeId: string;
    /**
     * 대표메뉴 수집 여부. 기본 true.
     * false면 메뉴 탭 이동/메뉴 수집 루프를 모두 skip해 가게당 5~10초 절약.
     * 메뉴가 없는 업종(네일/왁싱/속눈썹 등)에서 강력 권장.
     */
    collectMenu?: boolean;
  },
  log: Logger
): Promise<ScrapedPlaceInfo> {
  // lash_scraper_seoul.js와 동일: 새로운 entryIframe이 로드될 때까지 대기
  log.info("⏳ Waiting for new entryIframe to load...");

  let f = null;
  let retryCount = 0;
  const maxRetries = 3;

  while (!f && retryCount < maxRetries) {
    try {
      // 새로운 entryIframe 로딩 대기
      await page.waitForFunction(
        () => {
          const frames = document.querySelectorAll("iframe");
          for (const frame of frames) {
            if (
              frame.id === "entryIframe" ||
              (frame.src.includes("/place/") && frame.src.includes("entry=")) ||
              (frame.src.includes("/Lashshop/") && frame.src.includes("entry="))
            ) {
              return true;
            }
          }
          return false;
        },
        { timeout: 5000 }
      );

      // entryIframe 찾기
      f = entryFrame(page);

      // entryIframe이 제대로 로드되었는지 확인
      try {
        const frameElement = await page.$("#entryIframe");
        if (frameElement) {
          const contentFrame = await frameElement.contentFrame();
          if (contentFrame) {
            const hasContent = await contentFrame
              .evaluate(() => {
                return document.querySelectorAll("*").length > 100;
              })
              .catch(() => false);

            if (hasContent) {
              log.info("✅ New entryIframe loaded successfully");
              break;
            }
          }
        }
        log.debug(
          `EntryIframe content check failed (attempt ${retryCount + 1})`
        );
        f = null;
      } catch (e) {
        log.debug(
          `EntryIframe content check failed: ${e instanceof Error ? e.message : String(e)
          }`
        );
        f = null;
      }
    } catch (e) {
      log.debug(
        `EntryIframe loading attempt ${retryCount + 1} failed: ${e instanceof Error ? e.message : String(e)
        }`
      );
    }

    retryCount++;
    if (retryCount < maxRetries) {
      await page.waitForTimeout(2000);
    }
  }

  if (!f) {
    log.error("❌ Failed to load entryIframe after all retries");
    throw new Error("EntryIframe loading failed");
  }

  // 주요 요소가 렌더링될 때까지 추가 대기
  try {
    await f
      .locator("#_title, .O8qbU, .place_section")
      .first()
      .waitFor({ state: "attached", timeout: 8000 });
  } catch (e) {
    log.debug(
      `Key selectors not found within timeout: ${e instanceof Error ? e.message : String(e)
      }`
    );
  }

  // 이름으로 눌러 열었고 place_id 로 확인했으므로 목록 이름이 이 매장의 이름이다
  const shop_name = normalizeText(ctx.shopName);

  const addressCandidates = (
    await f
      .locator(
        '[data-testid*="address"], .LDgIH, .O8qbU.tQY7D a, .O8qbU.tQY7D span'
      )
      .allTextContents()
      .catch(() => [])
  )
    .map((text) => normalizeText(text))
    .filter((text) => {
      if (text.length === 0) return false;
      if (text === "주소") return false;
      if (text === "도로명") return false;
      if (text === "지번") return false;
      if (text === "복사") return false;
      return true;
    });

  const address = addressCandidates[0] ?? "";
  // 주소 드롭다운이 닫혀 있으면 클릭해서 지번 노출
  try {
    const addressToggle = f
      .locator(
        "a.PkgBl, button.PkgBl, .PkgBl[role='button'], .O8qbU.tQY7D a[aria-expanded='false']"
      )
      .first();
    if ((await addressToggle.count()) > 0) {
      await addressToggle.click();
      await page.waitForTimeout(800);
      await f
        .locator("div.Y31Sf div.nQ7Lh", { hasText: "지번" })
        .first()
        .waitFor({ timeout: 3000 })
        .catch(() => undefined);
    }
  } catch (e) {
    // 토글 실패는 무시
  }

  let jibunAddress = "";
  try {
    const jibunLocator = f
      .locator("div.Y31Sf div.nQ7Lh", { hasText: "지번" })
      .first();
    if ((await jibunLocator.count()) > 0) {
      const text = normalizeText(await jibunLocator.textContent());
      jibunAddress = text.replace(/^지번/, "").replace(/복사/g, "").trim();
    }
  } catch (e) {
    // ignore
  }

  if (!jibunAddress) {
    jibunAddress = await f
      .locator("body")
      .evaluate(() => {
        const clean = (text?: string | null) =>
          (text ?? "").replace(/\s+/g, " ").trim();
        const label = Array.from(
          document.querySelectorAll("span, em, strong, dt")
        ).find((node) => clean(node.textContent) === "지번");
        if (!label) return "";
        const container = label.closest("div");
        if (!container) return "";
        const text = clean(container.textContent);
        return text.replace(/^지번/, "").replace(/복사/g, "").trim();
      })
      .catch(() => "");
  }

  const dongFromJibun = extractDongFromAddress(jibunAddress);
  const dongFromAddress =
    dongFromJibun ||
    (jibunAddress
      ? undefined
      : extractDongFromAddress(address) ||
      addressCandidates.map(extractDongFromAddress).find(Boolean));
  // 전화번호 추출
  let phone = "";

  // 1. 상세 진입 시 바로 노출된 번호 (.xlx7Q 에 보이는 경우)
  try {
    const phoneElement = f
      .locator('a[href^="tel:"], .xlx7Q, .O8qbU.nbXkr .xlx7Q')
      .first();
    if ((await phoneElement.count()) > 0) {
      phone = normalizeText(await phoneElement.textContent());
      if (phone) log.info(`✅ Phone extracted from standard selector: "${phone}"`);
    }
  } catch (e) {
    log.debug(
      `Standard phone extraction failed: ${e instanceof Error ? e.message : String(e)}`
    );
  }

  // 2. "전화번호 보기" 버튼을 눌러야 번호가 펼쳐지는 케이스 (화이트365 등 무인/안심번호 매장).
  //    실제 DOM:  <a class="BfF3H">전화번호 보기 ... <svg class="wHa0T"></a>  ← 클릭 대상
  //          → 클릭 후  <div class="J7eF_">휴대전화번호 <em>010-6836-7609</em></div>  노출
  //    svg(aria-hidden) 직접 클릭은 안 먹으므로, svg 를 감싼 a(=BfF3H, "전화번호 보기")를 클릭한다.
  if (!phone || phone.trim().length === 0) {
    try {
      const seeBtn = f
        .locator(
          'a:has(svg.wHa0T), a.BfF3H, a[role="button"]:has-text("전화번호 보기")'
        )
        .first();
      if ((await seeBtn.count()) > 0) {
        // 클릭 후 안심번호 레이어(.J7eF_)가 뜨는 타이밍이 가게/네트워크마다 달라
        // 고정 대기로는 간헐 실패한다. '번호가 보일 때까지' 명시적으로 대기하고,
        // 안 뜨면 최대 2회까지 다시 클릭한다.
        for (
          let attempt = 0;
          attempt < 2 && (!phone || phone.trim().length === 0);
          attempt++
        ) {
          await seeBtn.scrollIntoViewIfNeeded().catch(() => undefined);
          await seeBtn.hover().catch(() => undefined);
          await seeBtn.click().catch(() => undefined);
          // 펼쳐진 번호(.J7eF_ em)가 실제로 나타날 때까지 대기 (고정 대기보다 안정적)
          await f
            .locator(".J7eF_ em")
            .first()
            .waitFor({ state: "visible", timeout: 5000 })
            .catch(() => undefined);
          const el = f.locator('.J7eF_ em, .xlx7Q, a[href^="tel:"]').first();
          if ((await el.count()) > 0) phone = normalizeText(await el.textContent());
        }
        if (phone)
          log.info(`📞 Phone extracted after '전화번호 보기' click: "${phone}"`);
      }
    } catch (e) {
      log.debug(
        `'전화번호 보기' 펼치기 실패: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  // 3. 그래도 없으면 빈 문자열 (실제로 번호가 없는 매장)
  if (!phone || phone.trim().length === 0) {
    phone = "";
    log.warn("⚠️ 전화번호 추출 실패 (번호 없는 매장이거나 구조 변경 가능)");
  }

  // 영업시간 추출 (lash_scraper_seoul.js 패턴)
  const business_hours = normalizeText(
    await f
      .locator(".O8qbU.pSavy")
      .first()
      .textContent({ timeout: 1500 })
      .catch(() => "")
  );

  // 웹사이트 링크들 추출
  const linkElements = await f
    .locator(".O8qbU.yIPfO a")
    .all()
    .catch(() => []);
  const links: string[] = [];
  for (const link of linkElements) {
    const href = await link.getAttribute("href").catch(() => null);
    if (href) links.push(href);
  }

  // 대표 이미지 추출 (locator 우선)
  let image = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const imgLocator = f
      .locator(
        "a.place_thumb img#business_1, img#business_1, img[alt='업체'], img.K0PDV._div"
      )
      .first();
    try {
      await imgLocator.waitFor({ state: "attached", timeout: 2000 });
      const src = await imgLocator.getAttribute("src");
      const dataSrc = await imgLocator.getAttribute("data-src");
      image = normalizeText(src || dataSrc || "");
    } catch (e) {
      image = "";
    }

    if (!image) {
      image = normalizeText(
        await f
          .locator("body")
          .evaluate(() => {
            const candidates: string[] = [];
            const push = (value?: string | null) => {
              const v = value?.trim();
              if (!v) return;
              candidates.push(v);
            };

            const isValid = (url: string) =>
              /pstatic\.net|phinf\.naver\.net/.test(url) &&
              !/sprite|icon|logo|svg/.test(url);

            const mainThumb = document.querySelector(
              "img#business_1, img#business_0, img#business_2, img.K0PDV__div, img.K0PDV._div, img[alt='업체']"
            ) as HTMLImageElement | null;
            if (mainThumb) {
              push(mainThumb.getAttribute("src"));
              push(mainThumb.getAttribute("data-src"));
            }

            for (const img of Array.from(document.querySelectorAll("img"))) {
              push(img.getAttribute("src"));
              push(img.getAttribute("data-src"));
              const srcset = img.getAttribute("srcset");
              if (srcset) {
                srcset
                  .split(",")
                  .map((part) => part.trim().split(" ")[0])
                  .forEach((url) => push(url));
              }
            }

            for (const el of Array.from(
              document.querySelectorAll<HTMLElement>(
                '[style*="background-image"]'
              )
            )) {
              const style = el.style.backgroundImage || "";
              const match = style.match(/url\(["']?(.*?)["']?\)/);
              if (match) push(match[1]);
            }

            const filtered = candidates.filter(isValid);
            if (filtered.length === 0) return "";

            const preferred =
              filtered.find((url) => /w1500|w1200|type=w/.test(url)) ??
              filtered[0];
            return preferred;
          })
          .catch(() => "")
      );
    }

    if (image) break;
    await page.waitForTimeout(1200);
  }

  const categoryMainFromTitle = normalizeText(
    await f
      .locator("#_title span.lnJFt, #_title span[class*='category']")
      .first()
      .textContent({ timeout: 1000 })
      .catch(() => "")
  );

  // 메뉴 탭이 열려 있지 않으면 시도 (대표메뉴 수집용) — collectMenu=false면 통째 skip
  if (ctx.collectMenu === false) {
    log.info("⏭️ 메뉴 수집 비활성화 — 메뉴 탭 이동 skip");
  } else try {
    // 메뉴 섹션이 보이도록 스크롤 (지연 로딩 대응)
    await f
      .locator("body")
      .evaluate(() => {
        window.scrollTo(0, document.body.scrollHeight);
      })
      .catch(() => undefined);
    await page.waitForTimeout(500);

    const menuSection = f
      .locator("div.place_section:has(h2:has-text('메뉴'))")
      .first();
    if ((await menuSection.count()) > 0) {
      await menuSection.scrollIntoViewIfNeeded().catch(() => undefined);
      await page.waitForTimeout(500);
    }

    // 상단 탭의 "메뉴" 탭 클릭하여 메뉴 페이지로 이동
    const menuTab = f.locator(
      "a[role='tab'][href*='/menu']:has-text('메뉴'), a._tab-menu[href*='/menu']:has-text('메뉴')"
    );
    if ((await menuTab.count()) > 0) {
      // 이미 메뉴 탭이 선택되어 있는지 확인
      const isSelected = await menuTab.first().getAttribute("aria-selected").catch(() => null);
      if (isSelected !== "true") {
        log.info("🔍 상단 메뉴 탭 클릭하여 메뉴 페이지로 이동...");
        await menuTab.first().click();
        await page.waitForTimeout(2000);
        // 메뉴 리스트가 로드될 때까지 대기
        await f
          .locator("li.E2jtL")
          .first()
          .waitFor({ timeout: 5000 })
          .catch(() => undefined);
        log.info("✅ 메뉴 페이지 로드 완료");
      } else {
        log.info("✅ 이미 메뉴 탭이 선택되어 있음");
      }
    } else {
      log.debug("메뉴 탭을 찾을 수 없음, 현재 페이지에서 메뉴 수집 시도");
    }
  } catch (e) {
    log.debug(
      `메뉴 페이지 이동 실패: ${e instanceof Error ? e.message : String(e)}`
    );
  }

  // 카테고리/태그/대표메뉴 추출 (렌더링 지연 대비 재시도)
  let categories: string[] = [];
  let tags: string[] = [];
  let mainMenu = "";

  // collectMenu=false면 메뉴 수집 루프(3회 재시도) 통째 skip하고 카테고리/태그만 1회 빠르게 추출
  if (ctx.collectMenu === false) {
    const result = await f
      .locator("body")
      .evaluate(() => {
        const clean = (text?: string | null) =>
          (text ?? "").replace(/\s+/g, " ").trim();
        const excluded = new Set([
          "전화", "주소", "길찾기", "홈", "예약", "주차",
          "영업시간", "메뉴", "대표메뉴", "사진", "리뷰",
        ]);
        const pickTexts = (nodes: Element[]) =>
          nodes
            .map((n) => clean(n.textContent))
            .filter((t) => t.length > 0 && t.length <= 30 && !excluded.has(t));
        const categorySelectors = [
          "span.lnJFt", "span.YzBgS", "span.DJJ", "span.DJJl",
          "span[class*='category']", "a[class*='category']",
          "span[class*='Category']", "a[href*='/category']",
        ];
        const tagSelectors = [
          "span[class*='tag']", "a[class*='tag']", "a[href*='/tag']",
        ];
        const cats = new Set<string>();
        const tgs = new Set<string>();
        for (const sel of categorySelectors) {
          pickTexts(Array.from(document.querySelectorAll(sel))).forEach((t) =>
            cats.add(t)
          );
        }
        for (const sel of tagSelectors) {
          pickTexts(Array.from(document.querySelectorAll(sel)))
            .map((t) => t.replace(/^#/, ""))
            .forEach((t) => tgs.add(t));
        }
        return { categories: Array.from(cats), tags: Array.from(tgs) };
      })
      .catch(() => ({ categories: [], tags: [] }));
    categories = result.categories;
    tags = result.tags;
    log.info("⏭️ 메뉴 수집 비활성화 — 카테고리/태그만 1회 추출");
  } else for (let attempt = 0; attempt < 3; attempt++) {
    // locator로 메뉴 수집 (가격이 0원이 아닌 메뉴만)
    try {
      // 전체 메뉴 페이지의 li.E2jtL 우선 시도
      let menuItems = f.locator("li.E2jtL");
      let itemCount = await menuItems.count();

      // E2jtL이 없으면 기존 BLsus로 fallback
      if (itemCount === 0) {
        menuItems = f.locator(
          "div.place_section:has(h2:has-text('메뉴')) li.BLsus"
        );
        itemCount = await menuItems.count();
      }
      if (itemCount === 0) {
        menuItems = f.locator("li.BLsus");
        itemCount = await menuItems.count();
      }

      const menuNames: string[] = [];

      for (let i = 0; i < itemCount; i++) {
        const item = menuItems.nth(i);

        // 메뉴명 추출 (span.lPzHi 또는 span.JfbYN)
        let name = normalizeText(
          await item.locator("span.lPzHi").first().textContent().catch(() => "")
        );
        if (!name) {
          name = normalizeText(
            await item.locator("span.JfbYN").first().textContent().catch(() => "")
          );
        }
        if (!name) continue;

        // 가격 확인 (무료/0원 제외)
        const priceText = normalizeText(
          await item
            .locator("div.VnGiV, div.GXS1X, em")
            .first()
            .textContent()
            .catch(() => "")
        );

        // 0원이거나 무료인 경우 제외
        if (
          priceText.includes("무료") ||
          priceText === "0원" ||
          priceText === "0" ||
          /^0\s*원$/.test(priceText)
        ) {
          continue;
        }

        menuNames.push(name);
      }

      if (menuNames.length > 0) {
        const unique = Array.from(new Set(menuNames));
        mainMenu = unique.slice(0, 10).join("/");
        log.info(`✅ 메뉴 수집 완료 (${menuNames.length}개): ${mainMenu}`);
        break; // 성공하면 루프 탈출
      } else {
        log.debug(`메뉴를 찾지 못함 (시도 ${attempt + 1}/3)`);
      }
    } catch (e) {
      log.debug(
        `메뉴 수집 실패 (시도 ${attempt + 1}/3): ${e instanceof Error ? e.message : String(e)
        }`
      );
    }

    const result = await f
      .locator("body")
      .evaluate(() => {
        const clean = (text?: string | null) =>
          (text ?? "").replace(/\s+/g, " ").trim();
        const excluded = new Set([
          "전화",
          "주소",
          "길찾기",
          "홈",
          "예약",
          "주차",
          "영업시간",
          "메뉴",
          "대표메뉴",
          "사진",
          "리뷰",
        ]);

        const pickTexts = (nodes: Element[]) =>
          nodes
            .map((node) => clean(node.textContent))
            .filter(
              (text) =>
                text.length > 0 &&
                text.length <= 30 &&
                !excluded.has(text)
            );

        const categorySelectors = [
          "span.lnJFt",
          "span.YzBgS",
          "span.DJJ",
          "span.DJJl",
          "span[class*='category']",
          "a[class*='category']",
          "span[class*='Category']",
          "a[href*='/category']",
        ];

        const tagSelectors = [
          "span[class*='tag']",
          "a[class*='tag']",
          "a[href*='/tag']",
        ];

        const categoriesSet = new Set<string>();
        const tagsSet = new Set<string>();

        for (const selector of categorySelectors) {
          const nodes = Array.from(document.querySelectorAll(selector));
          pickTexts(nodes).forEach((text) => categoriesSet.add(text));
        }

        for (const selector of tagSelectors) {
          const nodes = Array.from(document.querySelectorAll(selector));
          pickTexts(nodes)
            .map((text) => text.replace(/^#/, ""))
            .forEach((text) => tagsSet.add(text));
        }

        // 메뉴 추출 (가격이 0원이 아닌 메뉴만)
        let mainMenu = "";

        // 1. 전체 메뉴 페이지에서 메뉴 찾기 (li.E2jtL)
        const menuListItems = Array.from(
          document.querySelectorAll("li.E2jtL")
        );

        const collectedMenuNames: string[] = [];

        if (menuListItems.length > 0) {
          menuListItems.forEach((item) => {
            // 메뉴명 추출 (span.lPzHi 또는 span.JfbYN)
            const nameEl = item.querySelector("span.lPzHi, span.JfbYN");
            const priceEl = item.querySelector("div.VnGiV, div.GXS1X, em");
            const name = clean(nameEl?.textContent);
            const price = clean(priceEl?.textContent);

            if (!name) return;
            if (name.length === 0 || name.length > 50) return;
            if (/^[0-9,]+원$/.test(name)) return;
            if (excluded.has(name)) return;

            // 0원이거나 무료인 경우 제외
            if (price.includes("무료")) return;
            if (price === "0원" || price === "0") return;
            if (price.replace(/\s+/g, "") === "0원") return;

            collectedMenuNames.push(name);
          });

          if (collectedMenuNames.length > 0) {
            const unique = Array.from(new Set(collectedMenuNames));
            mainMenu = unique.slice(0, 10).join("/");
          }
        }

        // 2. E2jtL이 없으면 기존 BLsus 방식으로 fallback
        if (!mainMenu) {
          const menuItems = Array.from(
            document.querySelectorAll("li.BLsus")
          );
          const menuNames = menuItems
            .map((item) => {
              const nameEl = item.querySelector("span.JfbYN");
              const priceEl = item.querySelector("div.VnGiV");
              const name = clean(nameEl?.textContent);
              const price = clean(priceEl?.textContent);
              if (!name) return "";
              if (price.includes("무료")) return "";
              if (price.replace(/\s+/g, "") === "0원") return "";
              return name;
            })
            .filter(
              (text) =>
                text.length > 0 &&
                text.length <= 30 &&
                !/[0-9]+원/.test(text) &&
                !excluded.has(text)
            );

          if (menuNames.length > 0) {
            const unique = Array.from(new Set(menuNames));
            mainMenu = unique.slice(0, 10).join("/");
          }
        }

        if (!mainMenu) {
          const menuLabels = Array.from(
            document.querySelectorAll("span, strong, h2, h3")
          ).filter((node) => clean(node.textContent) === "대표메뉴");

          if (menuLabels.length > 0) {
            const container = menuLabels[0].parentElement;
            if (container) {
              const menuCandidates = Array.from(
                container.querySelectorAll("li, span, a, div")
              )
                .map((node) => clean(node.textContent))
                .filter(
                  (text) =>
                    text.length > 0 &&
                    text.length <= 30 &&
                    !/[0-9]+원/.test(text) &&
                    !excluded.has(text)
                );
              if (menuCandidates.length > 0) {
                mainMenu = menuCandidates[0];
              }
            }
          }
        }

        if (!mainMenu && tagsSet.size > 0) {
          const tagWithSlash = Array.from(tagsSet).find((tag) =>
            tag.includes("/")
          );
          if (tagWithSlash) mainMenu = tagWithSlash;
        }

        return {
          categories: Array.from(categoriesSet),
          tags: Array.from(tagsSet),
          mainMenu,
        };
      })
      .catch(() => ({ categories: [], tags: [], mainMenu: "" }));

    categories = result.categories;
    tags = result.tags;
    if (!mainMenu) {
      mainMenu = result.mainMenu;
    }

    if (categories.length > 0 || tags.length > 0 || mainMenu) break;
    await page.waitForTimeout(1200);
  }

  // 추출하는 사이에 다른 매장으로 바뀌었으면 필드가 섞였을 수 있다
  const placeIdNow = placeIdFromUrl(page.url());
  if (placeIdNow !== ctx.placeId) {
    throw new Error(
      `상세 화면이 추출 도중 바뀜: ${ctx.placeId} → ${placeIdNow ?? "없음"}`
    );
  }

  const region = regionFromAddress(address) ?? {
    city: ctx.city,
    district: ctx.district,
  };
  const instagramUsername = extractInstagramUsername(links);

  const info: ScrapedPlaceInfo = {
    shop_name,
    place_id: ctx.placeId,
    address: address || undefined,
    phone: phone || undefined,
    business_hours: business_hours || undefined,
    links: links.length > 0 ? links.join(";") : undefined,
    city: region.city,
    district: region.district,
    dong: dongFromAddress || ctx.dong,
    image: image || undefined,
    category_main:
      categoryMainFromTitle || categories[0] || ctx.category || undefined,
    category_sub:
      categories.length > 1 ? categories.slice(1).join("/") : undefined,
    main_menu: mainMenu || undefined,
    tags: tags.length > 0 ? tags.join(",") : undefined,
    instagram: instagramUsername,
    page: ctx.pageNo,
    scraped_at: new Date().toISOString(),
  };

  log.info(
    {
      shop_name,
      image: info.image,
      category_main: info.category_main,
      dong: info.dong,
      main_menu: info.main_menu,
      jibun: jibunAddress,
    },
    "detail.fields"
  );

  log.info({ shop_name }, "detail.extracted");
  return info;
}
