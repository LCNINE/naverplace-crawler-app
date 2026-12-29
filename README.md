# NaverPlace Crawler (Electron 데스크톱 앱)

네이버 플레이스를 **검색어 + 지역(시/구/동)** 단위로 크롤링하여 Supabase에 저장하는 데스크톱 앱입니다.
**macOS / Windows / Linux** 모두 지원합니다.

## 핵심 기능

- **로그인 기반 접근 제어** — 앱 진입 시 Supabase Auth(이메일/비밀번호) 로그인 필요. 세션은 OS 보안 저장소에 암호화되어 자동 복원됨
- **눈으로 보이는 크롤링** — "시작"을 누르면 Playwright Chromium 창이 별도로 떠서 실제 페이지를 탐색하는 과정을 그대로 볼 수 있음
- **다중 세션 동시 실행** — 검색조건이 다른 작업을 여러 개 동시에 돌릴 수 있고, 상단 "활동로그" 탭의 뱃지로 활성 세션 수가 표시됨
- **재시작 시 이어하기** — 진행 상황을 검색조건별로 저장 → 중지 후 동일 조건으로 다시 시작하면 "이어하기" 토글이 자동 표시됨
- **자격증명 안전 저장** — Supabase URL/anon key/(선택) service role key/테이블명은 Electron `safeStorage`로 암호화 저장 (macOS Keychain / Windows DPAPI / Linux libsecret). 평문 .env 파일 없음
- **테이블 자동 감지/생성** — 지정한 테이블이 없으면 감지 → Supabase 프로젝트에 `exec_sql(sql text)` RPC가 정의되어 있고 Service Role Key가 입력돼 있으면 자동 생성, 없으면 SQL 스니펫을 화면에 표시
- **수면 방지** — 크롤링 중 `powerSaveBlocker`로 디스플레이가 잠들지 않음

## 화면 구성

로그인 후 상단에 네 개의 메뉴가 나타납니다.

| 메뉴          | 설명                                                                   |
| ------------- | ---------------------------------------------------------------------- |
| **자동 수집** | 카테고리를 순서대로 전국씩 돌고, 다 돌면 처음부터 반복 → 시작/멈추기   |
| **한 동네만** | 고른 카테고리를 동 하나에서만 수집                                     |
| **기록**      | 카테고리별 마지막 수집 결과와 못 모은 동, 최근 로그                    |
| **설정**      | 브라우저 창·대표메뉴, 저장소(Supabase)·구글챗 연결, 버전, 로그아웃     |

## 개발 실행

```bash
pnpm install         # 또는 npm install
pnpm dev             # Electron + Vite HMR
```

처음 설치 시 `postinstall` 훅으로 Playwright Chromium(~150MB)이 자동 다운로드됩니다.

## 빌드 (배포용)

```bash
pnpm dist:mac        # → dist/*.dmg, dist/*.zip (arm64 + x64)
pnpm dist:win        # → dist/*.exe (nsis + portable, x64)
pnpm dist:linux      # → dist/*.AppImage, dist/*.deb (x64)
```

Playwright 브라우저(약 150MB)는 번들하지 않고 첫 크롤링 때 자동으로 내려받습니다.

## 릴리즈 / 자동 업데이트

본 앱은 `electron-updater`로 GitHub 릴리즈에서 자동 업데이트를 가져옵니다.

### 릴리즈 절차

세 가지 방법 중 편한 것 사용 — 어느 방법이든 GitHub Actions가 macOS/Windows/Linux 러너에서 빌드하고 GitHub 릴리즈에 publish합니다.

**A. 로컬 npm 스크립트 (가장 빠름)**
```bash
pnpm release:patch    # 0.1.0 → 0.1.1
pnpm release:minor    # 0.1.0 → 0.2.0
pnpm release:major    # 0.1.0 → 1.0.0
```
package.json 버전을 bump하고 커밋·태그를 만들어 자동으로 push까지 합니다.

**B. GitHub UI에서 수동 실행**
Repo → Actions 탭 → "Release" 워크플로 → "Run workflow" → bump 종류 선택. 워크플로가 직접 버전 bump + 태그 생성 + 빌드까지 수행합니다.

**C. 수동 태그 푸시**
```bash
git tag v0.1.1
git push origin v0.1.1
```

publish 완료 후, 실행 중인 모든 클라이언트 앱은 5초 ~ 6시간 이내에 새 버전을 감지하여 다운로드합니다.

### 동작 방식

- 부팅 직후 + 6시간마다 GitHub 릴리즈를 폴링
- 새 버전 발견 → 백그라운드 다운로드 → 완료 시 다이얼로그/뱃지로 알림
- 사용자가 "지금 재시작" 클릭 시 즉시 적용, "나중에" 시 앱 종료 시 자동 적용
- 헤더 우측에 현재 버전과 업데이트 진행상태(다운로드 %)가 표시됨

### 코드 사이닝 메모

- **Windows (NSIS) / Linux (AppImage)**: 코드 사이닝 없이도 자동 다운로드 + 설치 동작
- **macOS**: 정식 자동 설치는 Apple Developer ID로 사이닝 + Notarize된 빌드여야 가능. 이 앱은 ad-hoc 서명만 하므로 새 버전 *알림*만 띄우고, 사용자가 dmg를 받아 직접 교체합니다

## Supabase 준비

### 1) 인증 백엔드

앱 사용자는 미리 발급된 Supabase Auth 계정으로 로그인합니다. 신규 사용자는 관리자가 Supabase 대시보드에서 추가해야 합니다.

### 2) 크롤링 결과 저장 테이블

모든 업종이 `raw_places` 한 테이블에 저장되고 `category` 컬럼으로 구분합니다. 앱은 테이블을 만들지 않습니다. 자세한 구조는 `CLAUDE.md` 를 보세요.

## 트러블슈팅

### macOS — "확인되지 않은 개발자" 차단

맥미니·맥북 M 시리즈는 `arm64.dmg`, 인텔 맥은 `arm64`가 없는 dmg를 받아 응용 프로그램에 넣습니다.
Apple 공증이 없어 처음 실행할 때 Gatekeeper가 차단하므로, 설치·교체 때마다 한 번 실행합니다.

```bash
xattr -cr "/Applications/NaverPlace Crawler.app"
```

또는 시스템 설정 → 개인정보 보호 및 보안 → "그래도 열기".

### Windows — SmartScreen 차단

"추가 정보" → "실행", 또는 우클릭 → 속성 → "차단 해제".

### Linux — AppImage 실행 권한

```bash
chmod +x "NaverPlace Crawler-*.AppImage"
./NaverPlace*.AppImage
```

libsecret이 설치되지 않은 환경에서는 자격증명이 평문으로 저장됩니다.

### 이어서 모으기

돌던 중에 앱이 꺼지면 다음에 켤 때 멈춘 동부터 자동으로 이어서 돕니다. 멈추기를 눌렀다면 시작하기를 눌러야 이어집니다.

## 파일/디렉토리 위치

카테고리 목록과 진행 상황(`rotation.json`)·자격증명(`secrets.json`)·세션(`session.json`)은 모두 OS별 userData 디렉토리에 저장됩니다.

| OS      | 경로                                         |
| ------- | -------------------------------------------- |
| macOS   | `~/Library/Application Support/crawler-app/` |
| Windows | `%APPDATA%\crawler-app\`                     |
| Linux   | `~/.config/crawler-app/`                     |

## 스택

- **셸**: Electron 32 + electron-vite + electron-builder
- **UI**: React 18 + React Router 6 + Tailwind CSS 3
- **크롤러**: Playwright 1.46 (headful Chromium)
- **데이터/인증**: @supabase/supabase-js 2
- **유틸**: pino (로깅), zod (IPC 페이로드 검증), ws (Auth realtime transport)

## 디렉토리 구조

```
src/
├── main/                  Electron main 프로세스
│   ├── index.ts           앱 진입점 (윈도우/생명주기/IPC 등록)
│   ├── auth.ts            Supabase Auth 로그인/세션 복원
│   ├── rotation.ts        카테고리 순환과 진행 위치 저장
│   ├── secrets.ts         safeStorage 기반 자격증명 암호화 저장
│   ├── updater.ts         electron-updater 기반 자동 업데이트
│   ├── ipc/               렌더러 ↔ 메인 IPC 채널
│   ├── crawler/           Playwright 크롤러 본체 (검색/리스트/상세/추출)
│   └── storage/           Supabase 클라이언트·설정 저장
├── preload/index.ts       contextBridge로 화이트리스트된 채널만 노출
└── renderer/              React UI
    ├── App.tsx            로그인 가드 + 라우터
    ├── components/        공용 컴포넌트 (UpdateBadge 등)
    └── pages/             로그인·자동 수집·한 동네만·기록·설정
```
