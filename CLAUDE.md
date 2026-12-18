# wb-site — 에이전트 작업 안내

WB 독해력학원·웩슬러브레인센터의 원내 학습 웹앱 모음. 어떤 에이전트(Claude Code, Codex 등)든
이 문서와 각 앱의 문서를 읽고 같은 규칙으로 이어서 작업한다.

## 부모 포털 가족 자동 연결 (2026-09-23 원장 승인)

- 부모 포털에서 참여 자격을 확인한 가족은 브레인레터·청크브레인을 처음 열 때 자동 연결한다. 전용 서비스 키 `WB_PARENT_PORTAL_LINK_SECRET`로 인증한 `POST /api/portal/family-link`만 별도 가족 레코드를 만들며 무작위 키와 표시 이름만 받는다. 재시도는 같은 가족을 반환한다.
- 기존 가족 링크와 학생 기록은 그대로 유지한다. 자동 생성 가족은 두 앱의 가족 모드에만 연결하며 일반 학생 로그인·다른 앱 권한·자동 알림을 만들지 않는다. 이름으로 기존 학생을 추측해 합치지 않는다.
- 서비스 키 값은 저장소 코드·워크플로우 입력·로그에 넣지 않는다. GitHub 저장소 시크릿에서 `admin-secrets.yml`의 `portal_link` 선택으로 워커에 공급한다. 부모 포털의 같은 전용 키와 함께 설정한다.
- `reading-server/portal-family.test.mjs` 및 저장소 전체 검사를 통과하고 기존 main 자동 배포 절차를 따른다.

## 저장소 지도

| 경로 | 내용 |
|------|------|
| `reading/` | 진로독서 학생 앱 (정적 PWA) + 지문 데이터 |
| `vocab/` | 워드브레인 — 어휘 SRS 앱 (`srs.js`·`quiz.js`는 순수 로직 모듈) |
| `naesin/` | 내신브레인 — 영어 내신 시험대비 앱. **상세: `naesin/README.md`** |
| `naesin-ko/` | 국어브레인 — 국어 내신 시험대비 앱. **상세: `naesin-ko/README.md`** |
| `naesin-tg/` | 탐구브레인 — 사회·과학 내신 시험대비 앱. 족보닷컴 문제지를 **지면 그대로**(쪽 그림) 보여 주고 답만 받는다. 채점은 서버가 하고 정답·해설 쪽은 제출 전에 나가지 않는다. 문제지·쪽 그림은 KV 전용(`naesintg:*`), 저장소에는 자체 창작 체험 문제지 `sheet-sample.json` 뿐. **상세: `naesin-tg/README.md`**, 기획 `docs/탐구내신-학습웹앱-기획서-v0.md` |
| `haru/` | 하루브레인 — 삼육중 대비 3년 학습 앱(학생 `/haru/`·부모 `parent.html`) + 순수 로직(좌표·SRS·원인·페이스·생성기·리포트) + `atoms.json`(원자 목록, 문항 0). 팩·대응표·플랜·시험지는 저장소에 없다(KV·관리 웹 업로드). **상세: `haru/README.md`**, 인수인계·고칠 때 깨지는 자리: `haru/AGENTS.md`. 앱 분리 첫 앱 — 맥 서버 `reading-server/haru-staff-server.mjs` 의 로컬 모드(`dataDir`, 학생 기록까지 맥이 정본)는 `docs/하루-개인계정-API-MCP-운영.md` 맨 위 |
| `reading-server/` | Cloudflare Worker(운영) + Node 로컬 서버 + 관리 웹(`public/`) + dist 조립 |
| `shared/` | 공용 모듈 (voice.js TTS, qr.js) |
| `docs/` | 기획서 + 자료 폴더 표준(`자료-폴더-표준.md`) — 내신 영어: `docs/영어내신-학습웹앱-기획서-v1.md` (v1.2) · 내신 국어: `docs/국어내신-학습웹앱-기획서-v1.md` (v1.1) · 프로그램데스크: `docs/외부프로그램-자료운영-직원웹앱-기획제안-3안-v0.md` (§8 방향 변경·구현 현황) · v1 3안(직원의 관리자): `docs/프로그램데스크-기획서-v1.md` · 삼육중 대비(코드는 `haru/`): `docs/삼육중-*.md` — 정본은 `삼육중-대비-학습웹앱-기획서-v1.md`, 기술 명세는 `삼육중-대비-앱-설계안-v1.md`, 전형 사실은 `삼육중-전형-사실-정본-v1.md`만 인용. `삼육중-정보수집-로그.md`는 주간 자동 스윕이 쓴다(원장이 정본 후보를 체크해야 정본이 바뀐다) · 영재원 트랙(하루브레인 확장, 초안·원장 결정 대기): `영재원-대비-기획서-v0.md`, 사실은 `광주전남-영재원-선발-사실-조사-v0.md`만 인용 · 원내 PC 를 서버로 외부 공개(Cloudflare Tunnel): `로컬-서버-외부공개-터널.md` — 결정 **A**(터널은 원장·강사 전용, 학생은 워커) + **A.5 「금고」**(국어 라이선스 자료만 원장 PC 2대로, 학생 기록은 KV 그대로 · 2026-10-11 원장 결정). 금고 착수 전에 §1.5 의 「착수 전에 정해 둔 네 줄」(Access 서비스 토큰·503 경로·쓰기 1대+지연 복제·버전＋포인터 2단 커밋)과 「남은 것」(원장 확인 4건)을 읽는다 |
| `hanja/` | 어휘브레인(옛 한자브레인 — 폴더·주소 `/hanja/`·KV 키 `hanja:*`·API는 유지) — 추천 교재의 어휘를 **단원 시험 → 부족한 낱말 학습 → 재확인**하는 앱(영어 없음). 문제집 한 권 = 단어장 하나(관리 웹 업로드·KV 전용, 낱말 id는 내용 기반). 주메뉴는 **오늘 할 일·내 교재·복습·학습 기록·한자 집중**. 어휘 시험은 뜻·문맥·회상 결과를 구분하며, 검수된 상황 자료가 있는 낱말은 별도 상황과 해설을 학습한다. 한자 집중은 어휘 교재 선택을 유지한 채 훈음·획순 수업·혼자 쓰기·한자 시험을 공부하는 별도 영역이다. 종이 교재로 공부한 학생은 앱 학습 기록 없이 바로 시험 볼 수 있고, 실제 출제 범위·스스로 정답·힌트 정답을 구별한다. 보조 한자·오답 재확인은 원래 단원 시험 점수를 덮지 않는다. 이번 주 단원(반·학생)·교사 현황·종이 시험지·밤 9시 알림. AI 연상은 자체(`own`) 단어장만 허용하고 교재(`textbook`) 뜻은 외부 AI로 보내지 않는다. 순수 로직 `book-check.js`·`srs.js`·`quiz.js`·`trace.js`·`bridge.js`, 도구 `extract/draft.mjs`·`strokes-convert.mjs`. `book-sample.json`은 자체 창작 체험, `books/`는 자체 교과 어휘 초3~초6(각 80낱말·8단원) + 급수 8급 50자·7급 추가 100자(공식 목록 대조 완료). `books.test.cjs`는 업로드 관문과 같은 검사·재검사 왕복에서 오류·경고 0을 요구한다. **상세: `hanja/README.md`**, 인수인계: `hanja/AGENTS.md` |
| `chunk/` | 청크브레인 — 의미단위 끊어읽기 학습 앱(유치 + 초1~고3 학년별 13단계: 배우기·연습·복습 + `print.html` 로 PDF 교재 + `class.html` 프로젝터 수업). 지문·카드는 자체 창작이라 저장소에 있다. **상세: `chunk/README.md`**, 고칠 때 깨지는 자리: `chunk/AGENTS.md`, 근거: `docs/의미단위-끊어읽기-앱-연구노트-v1.md` |
| `letter/` | **브레인레터** — 유치~중등 다섯 학년대 주간 뉴스레터(신문 짜임, 가족 링크 `/letter/?t=`·학생 앱·PDF 인쇄·새 호 푸시). 순수 로직 `letter.js`(검증기·렌더러·지표 순환·하루 한 장 7일 리듬 하나) + `shapes.js`(시공간 도형 생성기) + `drills.js`(나머지 네 지표 5분 놀이 생성기·오늘의 5분) + 자체 창작 체험 호 `issue-sample.json` + 주제 달력 `calendar.json` + 자체 제작 삽화 `img/` + 글꼴 `fonts/`(Noto Sans/Serif KR 조각, OFL — `fetch-fonts.mjs` 가 받는다). 읽어 주기·한자 따라쓰기는 `shared/voice.js`·`vocab/trace.js` 를 배급받아 쓴다. 호 본문·올린 사진은 KV 에만 — 단 **파일럿**은 편집실이 만든 자체 창작 호를 `issues/<주차>.json` + 목록 `issues.json` 으로 저장소에 두고 `/letter/` 가 링크만으로 연다(발행일이 되면 그 호로 자동 전환). **상세: `letter/README.md`**, 고칠 때 깨지는 자리·인수인계: `letter/AGENTS.md`, 기획 `docs/브레인레터-주간뉴스레터-기획서-v1.md` |
| `vocab-age/` | 어휘 나이 진단 (공개 체험 페이지) |
| `task/` | **업무지시서** — 직원 업무·수업·출결·교재·차량·기기 운영. GitHub Pages 화면 + `wb-sync` Worker/D1, 직원별 개인 기기 인증. **상세: `task/README.md`** |
| `consult/` | **컨설팅 플래너** — 학생의 오늘·주간·월간·학사·인강·학습·로드맵과 원장 배부·현황·결과지·보호자 공유. `wb-sync`의 `app:consult`로 task와 데이터를 분리한다. **상세: `consult/README.md`** |
| `sync/` | **학원 운영 백엔드** — `wb-sync`(직원·보호자·consult) + 별도 origin의 `wb-student`(학생), 같은 D1 + private R2. 마이그레이션 → Worker → Pages를 수동 배포한다. **상세: `sync/README.md`**, 포털 배포: `sync/PORTAL_RELEASE_RUNBOOK.md` |
| `parent/` | **보호자 포털** — task 자녀 운영 현황(`/`)과 별도 consult 학습 리포트(`/consult-guardian/`). `wb-sync` assets로 제공하고 같은 origin의 세션 쿠키를 쓴다. **상세: `parent/README.md`** |
| `student/` | **학생 포털** — 내 수업·출결·공개 숙제·준비물·차량·교재·시간표, 공개된 오늘 할 일의 완료/도움 필요. `wb-student` assets + 학생 세션 쿠키. **상세: `student/README.md`** |
| `backend/` | **그림검사 AI 해석 백엔드 MVP** — Node 서버·mock/Claude 파이프라인·발행/동의 게이트. 운영 인증·저장소는 별도 전환이 필요하다. **상세: `backend/README.md`** |
| `calc/` | **연산 체험** — 공개 Pages 페이지, 기록은 기기 안에만. 원장 PC 원본의 복사본이라 직접 수정하지 않는다. **상세: `calc/README.md`** |
| `workbench/` | **컨설팅 워크벤치** — 원장 전용, `src/app.html` → 암호화 `index.html`+`bulk.enc.json` 짝 빌드. 소스·문서는 브랜치 `claude/agent-performance-optimization-rj8ql6` 에만 있다 — main 의 `workbench/src/*`·`app.html` 은 낡은 사본(그 README 의 배포 명령을 따르지 않는다). 비밀번호 없이 재빌드하지 않는다. **상세: 그 브랜치의 `workbench/HANDOFF.md`** |
| `apps/` | **별도 프로토타입·전략 보드** — 그림검사 데모와 수완 신규 학원 준비 보드/브리핑. 학습 앱·운영 백엔드와 별개다. **상세: `apps/README.md`** |
| `scripts/` | 저장소 전체 검사·에이전트 문서 정합·Pages HTML 색인 차단 관문 (`check.mjs`·`docs-sync.test.mjs`·`pages-noindex.test.mjs`) |
| `desk/` | **프로그램데스크** — 학원과 별개 사업(구독 학생의 프로그램·자료 운영) 앱. 새 워커 `wb-desk` + 새 D1. **상세: `desk/README.md`** |
| `desk-ext/` | 프로그램데스크 크롬 확장(표 캡처, MV3). 학생 정보 없음. `desk/build.mjs`가 `dist/ext/`로 복사 |
| `crm/` | **세일즈데스크** — 상담·CS 가 끝난 가정의 전환 CRM(문의 → 검사 → 해석 → D+3·7·14 팔로업 → 등록/보류/이탈+사유 → 월 KPI) + **HubSpot 연동**(원장 승인 큐 → 연락처·딜·노트, 변경분 가져오기, 단계 자동 매핑, `wb_*` 속성) + **파트너 학원 연계**(포털 `/partner/`, `partner-api.mjs` — 같은 워커·D1 이지만 출입구·API·표를 분리해 둠, 기획 `docs/파트너학원-연계-기획서-v0.md`). 새 워커 `wb-crm` + 새 D1. 순수 로직 `crm-core.js` 를 브라우저·서버가 같이 쓴다. HubSpot 토큰은 워커 시크릿 `HUBSPOT_ACCESS_TOKEN` 뿐. **상세: `crm/README.md`**, 인수인계(지금 상태·다음 할 일·깨지는 자리): `crm/AGENTS.md` |

영어 내신브레인의 2026-10-12 사용자 결정은 **PC 정본·학생 원내 LAN 학습·인증된 외부 관리**다.
실행 기준은 `docs/내신브레인-원내PC-실운영-계획.md`이며 `setup-local.ps1`·`start-local.ps1`의
`WB_INHOUSE_ONLY`를 사용한다. 국어 A.5 금고 설계와 기존 다른 앱의 워커 운영 결정은 별도로 유지한다.

## 명령

```
node scripts/check.mjs              # ★ 저장소 전체 테스트 한 방 (고친 뒤엔 이것부터)
node scripts/check.mjs --only letter   # 고친 앱만 (경로에 letter 가 든 테스트)
node <앱>/<이름>.test.cjs           # 단위 테스트 (의존성 없음, 파일별 실행)
node reading-server/<이름>.test.mjs # 서버 테스트
node reading-server/build-dist.mjs  # dist 조립 (+ SW 캐시 이름 스탬프)
node reading/extract-source.mjs <주소|파일.html> -o <출력.txt>   # 진로독서: 출처 지면 → 본문 텍스트 (③ 확정·④ 브리프에 그대로 넘긴다)
node reading/draft-validate.mjs <지문.json> [--numbers]        # 진로독서: 병합 전 초안 한 편 검사 (--numbers 는 숫자가 든 문장을 뽑아 준다)
node reading/mirror-sync.mjs <미러 경로> [--dry]   # 진로독서: wb-reading 미러로 올릴 파일 복사 (목록 정본은 reading/mirror-files.mjs)
PORT=8890 ADMIN_PIN=<pin> DATA_DIR=<dir> node reading-server/server.mjs  # 로컬 서버
WB_ADMIN_ONLY=1 HOST=127.0.0.1 PORT=8890 ADMIN_PIN=<pin> DATA_DIR=<dir> node reading-server/server.mjs  # 관리 전용 모드 개발 확인(로컬 시험용). WB1 운영 관리 서버는 이 줄이 아니라 start-admin.ps1(8891·예약 작업, docs/코덱스-외부작업-인수인계-2026-10-14.md §3). WB1 에서 8890·8891 로 띄우지 않는다 — 운영 서버와 부딪힌다
node naesin/pack-validate.mjs <팩 디렉터리>     # 영어 레슨 팩 검증
node naesin-ko/pack-validate.mjs <팩 디렉터리>  # 국어 단원 팩 검증
node naesin-tg/extract/build-sheet.mjs <PDF> --id <id>   # 탐구: PDF → 올릴 문제지 파일(쪽 그림, 저장소 밖에서. poppler 필요)
node naesin-ko/extract/build-pack.mjs <단원 폴더>       # 국어: 폴더 하나 → 팩 초안 (시리즈 자동 판별)
python3 naesin-ko/extract/pdf-spans.py <PDF> --colors  # 새 출판사 자료 색 팔레트 점검
for f in haru/*.test.cjs haru/*.test.mjs; do node $f; done   # 하루브레인 순수 로직·달력·조판기
node reading-server/haru-score.test.mjs && node reading-server/haru-api.test.mjs   # 하루브레인 서버
node letter/letter.test.cjs && node letter/shapes.test.cjs && node letter/drills.test.cjs && node letter/fetch-fonts.test.mjs && node reading-server/letter-api.test.mjs   # 브레인레터 순수 로직·도형·5분 놀이·글꼴·서버
node letter/issue-validate.mjs [호.json]        # 브레인레터 호 검증 (기본: 저장소의 파일럿·샘플) — 관리 웹 [검증]과 같은 규칙
node letter/fetch-fonts.mjs                 # 브레인레터 글꼴 조각 다시 받기(Google Fonts → letter/fonts/, OFL)
node haru/sheet-build.mjs <팩.json> <출력 디렉터리> --frozen --key-id <id>   # 종이 회차 시험지·정답표·paperkey (저장소 밖에서)
for f in hanja/*.test.cjs; do node $f; done && node reading-server/hanja-api.test.mjs   # 어휘브레인 순수 로직·화면 정적 검사·서버
node hanja/extract/draft.test.mjs && node hanja/strokes-convert.test.mjs           # 어휘브레인 도구
node hanja/book-validate.mjs <단어장.json|.txt> [--id <id> --title <제목>]   # 어휘브레인 단어장 검사 (업로드 전)
node hanja/extract/draft.mjs <교재텍스트.txt> <출력 디렉터리>                 # 어휘브레인: 교재 텍스트 → words.txt 초안 + review/ (저장소 밖에서)
node hanja/strokes-convert.mjs <graphics.txt> <출력.json> --book <단어장.json>   # 어휘브레인: 공개 획순 데이터 → 획순 사전(원장 검수 뒤 관리 웹 업로드)
for f in chunk/*.test.cjs; do node $f; done && node reading-server/chunk-api.test.mjs   # 청크브레인 순수 로직·지문 무결성·서버
node crm/crm-core.test.cjs && node crm/hubspot.test.mjs && node crm/crm-api.test.mjs   # 세일즈데스크 순수 로직·HubSpot 클라이언트(가짜 fetch)·서버·파트너 포털
PORT=8892 node crm/dev-server.mjs            # 세일즈데스크 로컬 서버 (HUBSPOT_ACCESS_TOKEN=… 환경변수로 실제 연동 시험, 파일에 두지 않는다)
```

CI 둘: `.github/workflows/checks.yml` — **PR·작업 브랜치 푸시**에서 `node scripts/check.mjs`(저장소 전체
테스트) + reading·desk·crm 자산 조립/워커 번들 dry-run/Node 잔류 검사. 시크릿을 쓰지 않는다. `.github/workflows/deploy-reading.yml` — **main 푸시가
곧 배포**다(그 앱 몫 테스트 통과 시 Cloudflare Workers `wb-reading`으로). 별도 워커는 자기 워크플로우가 배포한다
(`deploy-desk.yml` → `wb-desk`, `deploy-crm.yml` → `wb-crm` — HubSpot 토큰도 여기서 저장소 시크릿 → 워커 시크릿으로 복사). PR은 스쿼시 머지, 제목에
`(#번호)`가 남는 관례.

`wb-sync`·`wb-student`에는 배포 워크플로우가 없다. `sync/README.md`의 마이그레이션 → Worker →
Pages 순서를 수동으로 따른다. task·consult 화면은 Pages, parent·student 화면은 각 Worker의 assets로 제공한다.
GitHub Pages는 `main/root`를 서비스하므로 main에 합친 정적 파일도 공개된다.

## 에이전트 작업 규칙 (Codex · Claude Code 공통)

사람이 보지 않는 사이에 고치는 일이 많다. 아래는 **어느 에이전트든** 지키는 순서다.
**처음 이어받으면** `docs/코덱스-업무인계서-2026-10-15.md`(자료 위치·접속·시크릿 이름·PC·워크벤치·급한 일 총람)부터 읽는다.

1. **고치기 전에 읽는다**: 이 문서 + 그 앱의 `README.md`(위 지도의 "상세"). 규칙은 앱마다 다르다.
2. **고친 뒤 `node scripts/check.mjs`** — 저장소의 모든 테스트를 돌린다(1분 안쪽, 외부 의존성·망 없음).
   빠르게 보려면 `--only <경로 조각>`. 초록이 아닌 상태로 PR 을 올리지 않는다.
3. **새 로직에는 테스트를 같이 만든다**(`.test.cjs`/`.test.mjs`). `check.mjs` 가 파일을 저절로 찾아 돌린다 —
   목록에 등록할 필요가 없다. 배포 CI 에도 넣어야 하면 `deploy-reading.yml` 에 한 줄 더한다.
4. **main 에 직접 밀지 않는다.** main 푸시는 곧 배포다. 작업 브랜치 → PR → `checks.yml` 초록 → 스쿼시 머지.
5. **시크릿·개인정보는 저장소에 두지 않는다**(절대 규칙 1). 키는 GitHub 저장소 시크릿 → 워커 시크릿
   (`admin-secrets.yml`·`vocab-secrets.yml`)으로만 흐른다. 값을 워크플로우 입력이나 로그로 받지 않는다.
6. **`CLAUDE.md` 와 `AGENTS.md` 는 같은 파일이어야 한다** — 한쪽만 고치면 `scripts/docs-sync.test.mjs` 가 막는다.
   한쪽을 고쳤으면 `cp CLAUDE.md AGENTS.md` (또는 그 반대).
7. 사람 확인이 필요한 것: 운영 데이터 삭제, 시크릿 교체, 가정에 나가는 문구·링크, 라이선스가 걸린 자료.

**브레인레터 주간 호(가장 잦은 작업)**: `letter/issues/<주차>.json` 을 새로 쓰고 `letter/issues.json` 에 한 줄 더한다.
발행일(그 주 월요일)이 되면 `/letter/` 가 저절로 그 호로 넘어간다 — 파일을 갈아 끼우러 다시 오지 않는다.
쓴 뒤 `node letter/issue-validate.mjs` 로 오류 0 을 확인한다 — 다섯 학년대(K·E1·E2·E3·M)를 모두 덮어야 하고,
모든 글은 자체 창작, 사진에는 `alt`·`credit` 이 있어야 한다. 주제는 `letter/calendar.json` 에 주차별로 적혀 있다.
자세한 절차는 `letter/README.md`.

## 절대 규칙

1. **라이선스 콘텐츠를 저장소에 커밋하지 않는다.** 저장소는 public이다. 이그잼포유 팩,
   교재 코칭 원문(textbook.json), 학생 개인정보는 서버 저장소(KV / 로컬 db)에만 산다.
   원문·팩은 관리 웹 업로드로 들어간다. 시드·테스트 데이터는 자체 창작만
   (`naesin/pack-sample.json`이 그 예). **`docs/`에도 제3자 온라인 식별자를 쓰지 않는다** — 카페·블로그·
   지식iN의 개인 글 URL·아이디·글번호는 `[출처 Q-nnn]` 키로 적고 대응표는 저장소 밖(원장 드라이브)에 둔다.
   학원·언론·기관의 공식 자료 링크만 그대로 남긴다.
2. **하우스 스타일**: vanilla HTML/CSS/JS 정적 PWA, 순수 로직은 `'use strict'` + IIFE
   var 전역 + `module.exports` 가드(브라우저/Node 공용), 외부 의존성 없음, 한국어 주석은
   "왜"를 적는다. 새 로직 모듈에는 반드시 `.test.cjs`/`.test.mjs`를 같이 만든다.
3. **인증 없이 콘텐츠를 내보내지 않는다.** 학생 토큰(`wbr.auth`) 또는 관리 토큰(PIN 또는 아이디·비밀번호 — 판정은 `reading-server/admin-auth.mjs` 하나, 시크릿 등록은 `admin-secrets.yml`).
   배포되는 `_headers`는 `reading/_headers` 하나다(noindex + 앱 경로 no-store) — `naesin/_headers`·
   `vocab/_headers`·`naesin-ko/_headers`·`haru/_headers`는 그리로 안내하는 주석 파일이다.
   **Node 로컬 서버도 같은 파일을 읽어 붙인다** — `reading-server/sec-headers.mjs` 가 `reading/_headers` 를
   파싱해 모든 응답에 얹고(`server.mjs` 핸들러 맨 앞 한 곳), `/*` 블록에 noindex 가 없으면 **서버 기동을
   거부한다**. 터널로 공개할 때 헤더 한 벌을 두 번 관리하지 않기 위해서다(`docs/로컬-서버-외부공개-터널.md` §2).
   내신 팩은 자기 시험 범위에 배정된 것만 받는다.
   하루브레인은 `GET /api/haru/pack`·`/gen`이 정답·해설·오답 태그를 뺀다(정답은 `/answer` 응답에만). 외부 초6 학생
   (`student.apps:['haru']`)은 호스트가 `who` 검증 직후 한 곳에서 거는 `allowedApp` 게이트로 다른 앱(브레인레터 포함)을 열지 못한다.
   브레인레터 가족 링크와 청크브레인 가족 모드(`/chunk/?t=`)는 진로독서 학부모 토큰(`parent:<t>`)을 그대로 쓴다 — 가정마다 링크 하나. 가족의 읽기 기록(`/api/letter/parent/state`)도 이 토큰으로 학생 코드 자리에 쓴다. 올린 사진(`/api/letter/img/<id>`)은
   128비트 무작위 id 가 열쇠다(가족 링크와 같은 방식) — 사진에는 출처(credit)가 없으면 저장되지 않고, SVG 는 올리지 못한다.
   어휘브레인 단어장(문제집 낱말)은 `GET /api/hanja/book`으로만 나가고, 공개 범위 `assigned`면 배정받은 학생만 받는다.
4. **서버 응답은 래핑 계약**: 경로 명사 = 응답 키, `scope`는 학생→default 폴백 표시다.
   `/pack` → `{pack, updatedAt}` · `/state` → `{state, updatedAt}` · `/exam` → `{exam, scope}` ·
   `/task` → `{task, scope}` · (국어) `/overlay` → `{overlay, scope}` · `/review` → `{reviews, updatedAt}` ·
   (하루) `/today` → `{today, dday, updatedAt}` · `/attempt` → `{accepted, at}`(채점 결과는 돌려주지 않는다) ·
   (레터) `/issue` → `{issue, tier, updatedAt}` · `/issues` → `{issues, tier}` · `/parent` → `{parent, issue, issues}`.
   (한자) `/books` → `{books, updatedAt}` · `/book` → `{book, updatedAt}`.
   클라이언트와 함께 맞춘다.
   학생이 올린 `state.summary`는 서버가 화이트리스트로 정규화하고 화면은 다시 이스케이프한다 —
   강사 화면은 학생 기기가 올린 값을 그리는 곳이라 두 겹을 모두 유지한다.
5. 배포 자산 캐시는 `build-dist.mjs`가 내용 해시로 스탬프한다 — SW `VERSION`을 손으로
   만지지 않는다.

## 운영 주소 (학습·관리 링크는 원내 전용 — 외부 공유 금지)

- GitHub Pages: `https://whdudwns33-wb.github.io/wb-site/` — 뿌리 `index.html`은 공개 마케팅 페이지,
  `vocab-age/`·`calc/`는 공개 체험이다. task·consult·workbench·apps 등의 화면도 이 면에서 서비스된다.
  **Pages에는 `reading/_headers`나 `build-dist.mjs`가 적용되지 않는다.** 내부 HTML은 `meta robots noindex`를
  유지한다(`scripts/pages-noindex.test.mjs`). noindex는 색인 차단이며 접근 인증을 대신하지 않는다.
- 학원 운영: Pages `/task/`·`/consult/` → `wb-sync` API. 보호자 `/`·`/consult-guardian/`는 `wb-sync`,
  학생 `/`는 별도 `wb-student` origin에서 제공한다. 정확한 배포 주소와 포털 활성 조건은 `sync/wrangler*.toml`·`sync/README.md`를 읽는다.

- 학생: `/` 진로독서 · `/vocab/` 워드브레인 · `/naesin/` 내신브레인(영어) · `/naesin-ko/` 국어브레인 · `/naesin-tg/` 탐구브레인(사회·과학) · `/haru/` 하루브레인(부모 `/haru/parent.html?t=`) · `/chunk/` 청크브레인(교재 `/chunk/print.html`, 화면 수업 `/chunk/class.html`, 가족 `/chunk/?t=` — 브레인레터와 같은 학부모 토큰) ·
  `/letter/` 브레인레터(가족 `/letter/?t=`) · `/hanja/` 어휘브레인
- 관리: `/admin/` 진로독서(+교재 코칭 원문 업로드) · `/admin/naesin-admin.html` 내신브레인
  (팩 업로드·시험 등록·반 성취도) · `/admin/naesin-ko-admin.html` 국어브레인
  (팩 업로드·시험 등록·과제 배정·학교 오버레이·서술형 검토·서술형 루브릭 저작·주석 복원 시험지 인쇄) ·
  `/admin/naesin-tg-admin.html` 탐구브레인(문제지 올리기·정답 확인·시험 배정·현황·서술형 확정) ·
  `/admin/haru-admin.html` 하루브레인(코치 보드·등록·팩/대응표/플랜·종이 회수·파기) ·
  `/admin/chunk-admin.html` 청크브레인(반 현황[주의 순·미완료 CSV]·학생 상세·약한 규칙·단계/과제 지정·반 단위 과제·글 저작[선생님 지문·진로독서 가져오기]·가족 링크·교재 출력) ·
  `/admin/letter-admin.html` 브레인레터(호 목록·편집·AI 초안·발행·발송 문구·열람 현황·학년대 지정·인쇄) ·
  `/admin/hanja-admin.html` 어휘브레인(단어장 업로드·공개 범위·학생 배정·이번 주 단원·진도표·획순 사전·안내 QR·현황) · `/admin/hanja-print.html` 어휘브레인 종이 시험지
- 베이스: `https://wb-reading.whdudwns33.workers.dev`

## 어휘 앱 두 개의 역할

- **워드브레인 `/vocab/`**: 진로독서 지문에서 모은 어휘장이 1순위 입력이고 영어까지 다룬다. 강사 배정은 「이번 주 단어」 묶음.
- **어휘브레인 `/hanja/`**: 한글 어휘가 약한 학생이 **추천 교재의 단원 시험 → 낱말 학습 → 재확인**을 하는 앱. 영어 없음. 한자는 별도의 한자 집중에서 학습하고, 어휘 카드의 한자 설명은 선택해서 연다.
  강사 지정은 「이번 주 단원」. 진로독서 어휘장은 `hanja/bridge.js` 로 이 앱에서도 단어장으로 가져올 수 있다(기기 안에서만, 서버에 안 올린다).
  단어장 종류가 자체(`own`)면 AI 연상이 열리고 교재(`textbook`)면 닫힌다 — 체험 단어장·진로독서 어휘장은 자체, 올린 문제집은 교재가 기본이다.
  한 학생이 둘 다 쓰면 기억 기록은 앱마다 따로다 — 같은 낱말을 두 앱에 심지 않도록 배정 단위를 나눈다(워드브레인=읽기 어휘·영어, 어휘브레인=교재).

## 진행 중인 큰 작업: 내신브레인

기획서 v1.2(`docs/`)가 정본, 구현 현황과 다음 단계는 `naesin/README.md`의
"현재 상태 / Phase 2 백로그" 절을 본다. 팩(콘텐츠) 제작 파이프라인 절차도 그 문서에 있다.

## 진행 중인 큰 작업: 국어브레인 (Phase 1a 완료)

정본 기획서 `docs/국어내신-학습웹앱-기획서-v1.md` (v1.1), 구현 현황은 `naesin-ko/README.md`.
영어 앱의 형제이지만 **학습 모델이 다르다**: 게이트가 어휘가 아니라 '구절 적용 정답률'이고,
사다리는 5단계(읽기→개념 빈칸→구절 적용→주석 복원→서술형)이며, 서술형 루브릭 채점이 핵심이다.

라이선스: **권리 두 갈래 모두 해소됐다**(2026-09-03 원장 회신). 트랙 A — 족보닷컴 "학원 내부 무료 사용은
상관없다"(§10-1). 트랙 B — 원작자 관련도 족보닷컴이 문제 없게 해결(§10-2). 팩 배포·원문 표시가 열렸고
남은 것은 **회신본 서면 보관**이다. 그래도 원문 없이 위치 참조만으로 성립하는 설계는 지우지 않는다 —
이용권·출판사가 바뀌면 다시 쓴다.

**자료를 올리는 자리와 이름 규칙은 `docs/자료-폴더-표준.md`, 추출 절차는
`naesin-ko/extract/README.md` 가 정본이다.** 구글 드라이브 공유 폴더 하나 아래 앱별로 폴더를 나누되
이름을 저장소 디렉터리와 같게 두고(`naesin-ko/`·`naesin/`…), **단원 폴더 이름을 곧 팩 id로** 쓴다.
PDF 파일명은 도구가 보지 않는다 — 드라이브에서 한글이 깨지므로 시리즈는 **지면 내용**으로 판별한다.

족보닷컴 4종(이해완성·직전 요약노트·단원집중·서술형 공략) 추출기가 다 있고 `build-pack.mjs` 가 묶어
부른다. 빈칸 정답은 도형이 아니라 지면의 **흰 글씨 텍스트**다. 공용 규칙(시리즈 판별·공백 복원·
연 나누기·id 규약)은 `extract/spans-util.mjs` 하나에 모은다 — 추출기가 각자 다시 구현하면 안 된다.
추출은 전부 오프라인 로컬 도구다 — **구매 자료를 외부 AI API로 보내지 않는다.**

추출기가 지키는 두 가지: ① **검수 부속물은 팩에 넣지 않는다**(병합기가 알 수 없는 최상위 키를 팩 루트로
복사해 학생 기기까지 간다) ② **못 뽑은 것은 조용히 넘기지 않는다** — 지문 없는 문항·루브릭 없는 서술형·
대조 미달은 `review/` 로 내리고 이유를 남긴다.

학생 성취·시험대비 수치화는 `naesin-ko/readiness.js`(준비도 0~100 + 반 집계) 하나로 모은다 —
학생 앱 성취도 탭과 관리 웹 반 성취도가 같은 모듈을 쓴다.
