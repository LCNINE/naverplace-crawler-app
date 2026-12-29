# CLAUDE.md — 네이버 플레이스 크롤러 (crawler-app)

## 무엇을 하는 앱인가

네이버 플레이스에서 **업종별 매장 정보**(빨래방/헤어/네일/속눈썹/왁싱/피부/타투 등)를 크롤링한다.

- **Electron 데스크톱 앱** (`src/main`, `src/renderer`, `src/preload`) — **유일한 운영 방식**(사무실 노트북). 크롤러 코드는 `src/main/crawler/**`.

> ℹ️ 과거엔 `server/`(Express, Railway) + `web/`(대시보드)에 크롤러 코드가 **중복**돼 있었으나, 데이터센터 IP 차단 위험 때문에 **`server/`는 삭제(2026-06-01)** 하고 노트북 단독 운영으로 일원화했다. → 더 이상 양쪽 동기화 불필요. (`web/`도 server 전용 대시보드라 함께 **삭제**)

---

## 배경 / 의도 (왜 지금 구조인가)

2026-05, 빨래방 크롤링이 정답 ~3,000건 대비 **1,400건만 수집되고 나머지가 조용히 누락**된 사고가 있었다.
원인: 네이버 **soft block**(검색은 성공시키되 결과를 0건으로 반환)을 크롤러가 **"빈 동"으로 오인** → 위음성 누락. DB에 최근 데이터가 들어오는 것만 보고 한동안 못 알아챘다.

이를 근본적으로 막기 위해 개발 팀장님 조언을 반영해 **data lake 방식**으로 재설계했다.

### 개발팀장님 조언 = 설계 원칙

1. **데이터센터 IP(Railway/AWS/Azure) 비권장** — 네이버가 IP 대역을 알아 즉시 차단. residential(가정용=노트북) IP가 유리 → **프록시 없이 사무실 노트북 운영**으로 결정.
2. **assert를 촘촘하게** — 예상 페이지 구조(클래스/계층)를 엄밀히 검사하고 불만족 시 **실패 처리**. 자동 스크래핑에선 위양성보다 **위음성(데이터 있는데 0건)이 치명적**. 단 정상인데 일부 필드(전화번호 등)가 없는 케이스는 옵셔널 허용.
3. **메모리 버퍼 Logger** — 페이지 이동마다 로그/스크린샷을 메모리에 모으고, **run 실패 시에만 dump**.
4. **Data Lake** — raw를 append-only 원장으로 쌓고(정규화 X), canonical(중복제거+정규화)은 **나중에 추출**. 실패 run의 raw는 추출에서 제외.
5. **비용/속도 최적화** — 이미지 로딩 차단(URL만 긁으면 되므로 렌더 불필요).

---

## 데이터 저장 구조 (Supabase 프로젝트: `sku_and_place` / `xsjyvxbnmwwsdvyofjfy`)

**핵심: 크롤러는 `raw_places` 한 테이블에만 저장한다. 업종 구분은 `category` 컬럼.**

| 테이블           | 역할                                                                                                                                                                                                                                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`raw_places`** | 크롤링 원본 원장. **append-only**(UPDATE/DELETE 금지 트리거 `trg_raw_places_no_mutation`). 모든 업종이 한 테이블, `category` 컬럼으로 구분. `payload`(jsonb)에 추출 원본 통째(shop_name/phone/address/...). `place_id` nullable, `partial` 플래그. 같은 가게를 또 긁으면 **새 row로 중복 누적**(추출 시 정리). |
| **`crawl_runs`** | 크롤링 실행 단위 = **동(dong) 1개 = 1 run**. `status`(running/completed/blocked/assert_failed/error/aborted — **CHECK 제약**), `host`(어느 노트북), `category`, `saved_count`, **`excluded_no_place_id`/`excluded_partial`**(canonical 제외 카운트 = 무음 손실 가시화) 등. run이 `completed`로 바뀌면 **트리거**가 그 run의 raw를 `canonical_places`로 증분 반영.                                                                                                                                               |

**Medallion 2층 (이 레포는 Bronze+Silver만):**

- **Bronze** = `raw_places`(append-only 원장) + `crawl_runs`(run 메타). 정규화 X.
- **Silver** = `canonical_places`(물리 테이블, 중복제거+정규화) + 업종별 뷰(`coin_canonical` 등).
- **Gold** = 문자 발송 등 운영 상태 → **별도 SMS 프로젝트**가 canonical을 읽어 소유. **이 레포엔 없음**.

**canonical 채우기는 자동이다(사람 손 X):** run이 `completed`되면 트리거 `sync_canonical_on_run_complete()`가 그 run의 raw를 `canonical_places`로 **증분 upsert(최신 승리, 멀티PC 뒤섞임 안전)**. 매일 새벽(pg_cron `0 18 * * *` = 03:00 KST) `reconcile_canonical_places()`가 **전체 재계산으로 드리프트 교정 + `canonical_reconcile_log`에 기록**(drift>0이면 트리거 버그 조기경보).

추출 함수 `extract_latest_places(category)`는 그대로 살아있다 — reconcile의 기준 로직이자 즉석 검증/CSV export용:

```sql
SELECT * FROM canonical_places WHERE category='coin_laundry';  -- 평소 조회는 테이블/뷰
SELECT * FROM extract_latest_places('coin_laundry');           -- 원장에서 즉석 재계산(검증용)
```

→ **실패/차단 run의 raw는 canonical에서 자동 제외**(빨래방 누락 재발 방지 핵심). place_id 없음/partial 건도 제외하되 `crawl_runs.excluded_*`에 카운트로 남긴다.

- 기존 v2 테이블(`coin_laundry_v2`, `hair_shops_v2` 등)은 **보존만** 하고 신규 저장은 안 함.
- 운영 관측: `crawl_runs` 직접 조회(Supabase) — 어느 동이 blocked/assert_failed인지. (이전 `GET /api/runs`는 server 삭제로 폐지)

---

## category 규칙

- category 는 자동 수집 목록의 카테고리마다 하나씩 갖는다(`rotation.ts` 의 `RotationItem.category`). 새 카테고리는 화면에 넣은 이름(영어)이 그대로 category 가 되고, 한 번 모으기 시작하면 이름을 못 바꾼다.
- 처음부터 있는 피부샵·네일샵·속눈썹·반영구는 화면 이름만 한글이고 category 는 `skin_shops`·`nail_shops`·`lash_shops`·`PMU_Brows` 다.
- 같은 업종은 **항상 같은 값** 사용. 영문 권장. **별도 테이블을 만들 필요 없다**(저장은 `raw_places`).
- `raw_places`/`canonical` 같은 **시스템 테이블명은 이름으로 못 쓴다**(`Rotation.assertName`).

---

## 카테고리 매칭 (어느 가게를 저장할지) — `crawler/utils/category-match.ts`

`matchesCategory(keywords, category, extraKeywords)` — **검색어 + extraCategoryKeywords 로만** 매칭 (자동 별칭 alias 맵은 **제거됨**).

- 가게 카테고리에 검색어가 포함 → 통과 / extraKeywords 중 하나 포함 → 통과 / 카테고리가 비어있으면 통과.
- 빨래방처럼 **검색어 ≠ 가게 카테고리 표기**(예: "코인세탁소")인 업종은 `extraCategoryKeywords` 필수: 예) `["코인세탁","세탁","셀프"]`.

---

## 안정성 / 위음성 방지

- **`crawler/asserts.ts` `StructureAssertError`** — `collectListItems`가 search iframe을 못 찾거나, 0건인데 "검색결과 없음" 마커도 없으면 **조용히 `[]` 반환하지 않고 throw**. 단 네이버는 결과가 한 곳이면 목록 없이 상세(entryIframe)를 바로 열고, 없으면 목록 대신 바깥 화면에 결과 없음을 띄운다 — 이 둘은 실패가 아니다(`withoutListFrame`). 2026-12-01 매장이 드문 동(강화군 읍·면 등)이 이걸로 연속 실패해 세션이 자동 종료됐다. runner가 차단판정 → 재검색(`recoverList`) → 그래도 실패면 run을 `assert_failed`로 기록.
- **`crawler/logging/run-recorder.ts` `RunRecorder`** — 동 단위로 로그/스크린샷을 메모리에 모으다 run 실패 시 `dataDir|userData/run-dumps/<runId>`로 dump(`FileDumpSink`). 성공 run은 버림.
- **목록 항목은 순번이 아니라 매장명으로 누른다**(`clickListItem`). 상세는 `awaitFreshPlace` 가 URL 과 entryIframe 의 place_id 가 같고 이전 매장과 다를 때만 추출하고, 추출이 끝난 뒤 한 번 더 확인한다. 2026-11 에 추출 도중 새로고침으로 목록이 1페이지로 돌아가 같은 매장을 3,032번 저장하고 이름과 place_id 가 섞인 사고가 있었다.
- **목록 페이지가 어긋나면 `ensureListPage` 가 다시 검색해 되돌린다.** 못 돌아가면 `assert_failed`. 실제 페이지 번호에 `currentPage` 를 맞추지 않는다(그게 무한 반복의 원인이었다).
- **추출 도중 페이지를 새로고침하는 감시자를 두지 않는다.** 멈춤은 `setDefaultTimeout(5초)` 와 `withDeadline` 이 끊는다.
- **매장 30% 초과가 열리지 않으면 completed 로 끝내지 않는다.** 상세를 연속 5번 못 열면 차단으로 보고 쉰다.
- **시·구는 주소에서 읽는다**(`extractors/region.ts`). 인접 구 매장도 검색에 나오므로 검색한 구를 그대로 쓰지 않는다. 주소로 알 수 없을 때만 검색한 값을 쓴다.
- **같은 세션의 다른 동에서 저장한 매장은 열지 않는다.** 목록이 받아 온 데이터에서 place_id 가 하나로 확인될 때만 건너뛴다(`naver/place-index.ts`). 같은 구에도 이름이 같은 매장이 많아 이름만으로 건너뛰면 누락된다.
- **이어하기는 동 단위다.** 중단된 run 은 canonical 에서 빠지므로 그 동은 처음부터 다시 돈다.
- **전화번호 추출**(`naver/map.detail.ts`): ① 바로 보이는 `.xlx7Q` → ② "전화번호 보기"(`a.BfF3H`, svg를 감싼 a) 클릭 후 `.J7eF_ em`(휴대전화번호) 펼치기 → ③ 없으면 빈값. (무인/안심번호 매장 대응)

---

## 운영 (노트북, 프록시 없음)

- **`MAX_SLOTS`** env (기본 1) — 같은 공유기 IP 과부하 방지. 노트북 대수에 **반비례**로 설정.
- **속도는 `core/pacer.ts` 한 곳이 정한다** — 매장 사이 4~9초, 25~40곳마다 1~2.5분 휴식, 시간당 상한(`PLACES_PER_HOUR`, 기본 180). 동 사이 10~25초.
- 차단 신호는 429/403 응답, 캡차 프레임, 차단 문구다. 캡차를 풀거나 우회하지 않고 멈춰서 쉰다. 쉬는 동안 브라우저는 닫는다.
- 검색 광고 카드는 클릭당 과금이라 누르지 않는다.
- IP 차단 시 **점증 백오프** (`IP_BLOCK_BACKOFF_MIN`, 기본 `30,120,240`분) 후 멈추고 구글챗 보고.
- 이미지/미디어/폰트 요청 차단(`core/browser.ts`) — 속도↑·대역폭↓·차단위험↓.
- **자동 순환**(`rotation.ts`): 카테고리를 목록 순서대로 전국(621개 동)씩 돌고, 다 돌면 처음부터 반복한다. 못 모은 동은 그 카테고리 끝에 한 번 더 돈다. 차단이 안 풀리거나 5개 동이 연달아 실패하면 다음 카테고리로 넘어가지 않고 멈춘다.
- **순환 상태는 각 PC 로컬 파일**(`userData/rotation.json`) — **컴퓨터 간 공유 안 됨**. 돌던 중에 앱이 꺼지면 다음에 켤 때 멈춘 동부터 자동으로 이어 돈다. 멈추기를 눌렀으면 시작하기를 눌러야 이어진다. 위치는 `config/dongs.ts` 의 `DONGS` 번호라 동 목록을 바꾸면 돌던 위치가 어긋난다. 여러 대로 나눌 땐 업종을 분할(겹치면 같은 동 중복 크롤).
- 알림: Google Chat webhook(`notifier.ts`) — `blocked_backoff`, `structure_broken`, `save_failures`, `empty_dongs`, **`canonical_drift`**(세션 시작 시 야간 reconcile 드리프트 감지, `ipc/crawler.ts`) 등.

---

## 빌드 / 실행

- **Electron 앱**(유일 운영): `npm run dev`(개발) · `npm run build`(electron-vite) · `npm run typecheck` · `npm test`(가짜 네이버 페이지로 전체 흐름. 로컬 크롬을 쓰려면 `TEST_CHROME_CHANNEL=chrome`) · `npm run dist:mac` / `dist:win`(배포)
- ~~서버~~: `server/`는 **삭제됨**(2026-06-01, 데이터센터 IP 차단 위험). Railway 운영 폐지 — 아직 Railway에 떠 있으면 **서비스 중지** 필요.
- ~~웹 대시보드~~: `web/`는 **삭제됨**(server 전용 대시보드라 함께 폐지). canonical 추출은 `canonical_places`/뷰 또는 `extract_latest_places()` SQL로.

---

## 주요 파일

- 크롤 흐름: `crawler/runner.ts`(CrawlSession) · `naver/map.search.ts` · `map.list.ts` · `map.detail.ts`
- 브라우저: `crawler/core/browser.ts` (Playwright, 스텔스 init script, 이미지 차단)
- 저장(Bronze): `storage/supabase.raw-repo.ts`(`RawCrawlRepo`, raw append-only insert + run 메타) · `crawler/extractors/raw-repository.ts`(타입). **canonical 채우기는 앱이 아니라 DB 트리거가 담당**.
- Silver/canonical (전부 DB 객체): `canonical_places` 테이블 · `sync_canonical_on_run_complete()` 트리거 · `reconcile_canonical_places()`(pg_cron) · `extract_latest_places()` 함수 · 업종별 뷰(`coin_canonical` 등) · `canonical_reconcile_log`.
- 주입: Electron `src/main/ipc/crawler.ts`. (server의 `queue-manager.ts`/`manager.ts`(WORKERS)는 삭제됨)
- 알림: `notifier.ts` · 순환·진행상태: `rotation.ts`
- DB 작업: Supabase MCP 또는 SQL Editor. 마이그레이션 이력은 Supabase에 기록됨.

> 참고: `src/main/storage/schema.ts`(테이블 자동생성, `exec_sql` RPC 의존)는 v3에서 import 0건인 **죽은 코드**. 테이블은 마이그레이션으로 사전 생성하므로 런타임 DDL 불필요.

---

## Agent skills

### Issue tracker

이슈/PRD는 GitHub Issues(`LCNINE/naverplace-crawler-app`)에서 `gh` CLI로 관리한다. See `docs/agents/issue-tracker.md`.

### Triage labels

표준 5종 라벨(needs-triage / needs-info / ready-for-agent / ready-for-human / wontfix)을 이름 그대로 사용한다. See `docs/agents/triage-labels.md`.

### Domain docs

단일 컨텍스트 — 루트 `CONTEXT.md` + `docs/adr/`. See `docs/agents/domain.md`.
