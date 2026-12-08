import type { BrowserContext } from "playwright";

export interface FakeShop {
  id: string;
  name: string;
  category?: string;
  ad?: boolean;
}

export interface FakeOptions {
  /** 검색어 → 페이지별 매장 */
  results: (query: string) => FakeShop[][];
  /** 이 매장을 누르면 상세가 열린 뒤 목록이 1페이지로 되돌아간다 */
  resetAfter?: Set<string>;
  /** 이 매장은 눌러도 상세가 열리지 않는다 */
  dead?: Set<string>;
  captchaOn?: string;
  /** 페이지 버튼을 눌러도 아무 일도 안 일어난다 */
  stuckPager?: boolean;
  /** 한 곳뿐인 페이지로 넘기면 목록 프레임을 없애고 그 상세를 바로 연다(실제 네이버) */
  singlePageOpensDetail?: boolean;
  /** 상세 주소의 업종 경로. 속눈썹·네일은 nailshop 이다 */
  entryPath?: string;
  /** 목록 없이 끝나는 검색: 한 곳이면 상세를 바로 열고, empty 면 바깥에 결과 없음, blank 면 아무것도 */
  noList?: (query: string) => FakeShop | "empty" | "blank" | undefined;
}

const filler = "<i></i>".repeat(120);
const html = (body: string) => `<!doctype html><meta charset="utf-8">${body}${filler}`;

/** 네이버 지도의 iframe 3단 구조와 지연 렌더링만 흉내 낸다. 실제 네이버에는 요청하지 않는다. */
export async function installFakeNaver(ctx: BrowserContext, opts: FakeOptions) {
  const clicks: string[] = [];
  const searches: string[] = [];
  const entry = `https://pcmap.place.naver.com/${opts.entryPath ?? "place"}/`;
  await ctx.exposeBinding("__noList", (_src, q: string) => {
    searches.push(q);
    return opts.noList?.(q) ?? null;
  });
  await ctx.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const send = (body: string) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: html(body) });

    if (url.hostname === "map.naver.com") {
      return send(`<input class="input_search"><div id="box"></div><script>
        const box = document.getElementById('box');
        const frame = (id, src) => { document.getElementById(id)?.remove(); const f = document.createElement('iframe'); f.id = id; f.src = src; f.width = 400; f.height = 500; box.append(f); };
        const list = (q) => frame('searchIframe', 'https://pcmap.place.naver.com/place/list?query=' + encodeURIComponent(q));
        const entry = ${JSON.stringify(entry)};
        let q = '';
        document.querySelector('input').addEventListener('keydown', async (e) => {
          if (e.key !== 'Enter') return;
          q = e.target.value; history.pushState({}, '', '/p/search/' + encodeURIComponent(q));
          const only = await window.__noList(q);
          if (only === 'empty') return void (box.textContent = '검색 결과가 없습니다');
          if (only === 'blank') return;
          if (!only) return list(q);
          history.pushState({}, '', '/p/search/' + encodeURIComponent(q) + '?placePath=%2Fhome');
          openOnly(only);
        });
        const openOnly = (s) => frame('entryIframe', entry + s.id + '/home?n=' + encodeURIComponent(s.name) + '&c=' + encodeURIComponent(s.category ?? ''));
        addEventListener('message', (e) => {
          const { id, reset, only } = e.data;
          if (only) {
            document.getElementById('searchIframe')?.remove();
            history.pushState({}, '', '/p/search/' + encodeURIComponent(q) + '?placePath=%2Fhome');
            return void setTimeout(() => openOnly(only), 300);
          }
          setTimeout(() => {
            history.pushState({}, '', '/p/search/x/place/' + id);
            frame('entryIframe', entry + id + '/home?entry=pll');
          }, 300);
          if (reset) setTimeout(() => list(q), 3500);
        });
      </script>`);
    }
    if (url.pathname === "/place/list") {
      const query = url.searchParams.get("query")!;
      if (opts.captchaOn && query.includes(opts.captchaOn))
        return send(`<p>비정상적인 접근이 감지되었습니다</p>`);
      const pages = opts.results(query);
      if (pages.length === 0) return send("<p>검색 결과가 없습니다</p>");
      return send(`<div id="_pcmap_list_scroll_container" style="height:300px;overflow:auto"><ul></ul></div><div class="zRM9F"></div><script>
        const pages = ${JSON.stringify(pages)}, reset = ${JSON.stringify([...(opts.resetAfter ?? [])])}, dead = ${JSON.stringify([...(opts.dead ?? [])])}, stuck = ${!!opts.stuckPager}, single = ${!!opts.singlePageOpensDetail};
        window.__APOLLO_STATE__ = Object.fromEntries(pages[0].map((s) => ['PlaceSummary:' + s.id, { id: s.id, name: s.name }]));
        let cur = 0, shown = 0;
        const ul = document.querySelector('ul'), box = ul.parentElement, pg = document.querySelector('.zRM9F');
        const more = () => {
          for (const s of pages[cur].slice(shown, shown + 9)) {
            const li = document.createElement('li'); li.className = 'VLTHu'; li.style.height = '60px';
            li.innerHTML = '<a href="#" class="U70Fj"><span class="YwYLL">' + s.name + '</span><span class="YzBgS">' + (s.category ?? '') + '</span></a>' + (s.ad ? '<span>광고</span>' : '');
            li.querySelector('a').onclick = (e) => { e.preventDefault(); if (!dead.includes(s.name)) parent.postMessage({ id: s.id, reset: reset.includes(s.name) }, '*'); };
            ul.append(li);
          }
          shown += 9;
        };
        const draw = () => {
          ul.innerHTML = ''; shown = 0; box.scrollTop = 0;
          if (cur > 0 && single && pages[cur].length === 1) return void parent.postMessage({ only: pages[cur][0] }, '*');
          if (pages[cur].length === 0) ul.innerHTML = '<p>조건에 맞는 업체가 없습니다.</p>';
          more();
          pg.innerHTML = pages.map((_, i) => '<a href="#" class="mBN2s ' + (i === cur ? 'qxokY' : '') + '">' + (i + 1) + '</a>').join('') + '<a href="#" class="eUTV2" aria-disabled="' + (cur === pages.length - 1) + '">다음페이지</a>';
          [...pg.children].forEach((a, i) => a.onclick = (e) => { e.preventDefault(); if (stuck) return; const to = i < pages.length ? i : cur + 1; if (to < pages.length) setTimeout(() => { cur = to; draw(); }, 400); });
        };
        box.onscroll = () => { if (box.scrollTop + box.clientHeight > box.scrollHeight - 40) setTimeout(more, 100); };
        draw();
      </script>`);
    }
    const id = url.pathname.match(/^\/[a-z]+\/(\d+)\//)?.[1];
    if (id) {
      clicks.push(id);
      // 이름·카테고리 클래스가 없는 지금의 네이버 상세
      const n = url.searchParams.get("n");
      const title = n ? `<span class="ZZZ">${n}</span><span>${url.searchParams.get("c")}</span>` : `<span class="ZZZ">x</span>`;
      return send(`<div id="_title">${title}</div><div class="O8qbU tQY7D"><span class="LDgIH">서울 강남구 테스트로 ${id}</span></div><div class="O8qbU"><span class="xlx7Q">0507-0000-${id}</span></div><div class="O8qbU pSavy">영업 중</div><img id="business_1" src="https://ldb-phinf.pstatic.net/${id}.jpg">`);
    }
    return route.abort();
  });
  return { clicks, searches };
}
