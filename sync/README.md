# WB 동기화 백엔드 (Cloudflare Workers + D1)

원장 로그인·업무지시서 Cloudflare 자산·관리용 API/MCP는
[`TASK_DIRECTOR_RUNBOOK.md`](TASK_DIRECTOR_RUNBOOK.md)를 따른다.
배포 전 `node sync/build-task-assets.mjs`로 기존 parent 자산과 task 자산을 조립한다.

## 아이디 로그인 — 업무지시서 직원 · 컨설팅 학생 (2026-12-02 대표, 운영 반영 전)

- 업무지시서 `POST /staff-login` (`app:'task'`): 아이디(`wb`+이름) + **지금 쓰는 4자리 출근 PIN**. 맞으면 QR과 같은 길(1회용 code → `/exchange`)로 기기 토큰을 주고(직원당 3대 제한 그대로), 출근 로그인까지 한다. PIN이 없거나 지금 PIN이 0000인 직원만 0000으로 시작해 3일 안에 `change_pin`으로 새 4자리로 바꾼다. 아이디 로그인에서 5번 틀리면 관리자가 `/staff-profile` `unlock`을 누를 때까지 잠근다(기기 화면 출근 PIN은 종전 5분 잠금).
- 관리: `/staff-profile` `set_login`(아이디 만들기, 기본 `wb`+이름) · `unlock` · `reset_pin`(0000이면 3일 안에 본인이 바꿈). 아이디는 `staff_login_ids`(096, 아이디 로그인 실패·잠금도 여기서 따로 셈), PIN은 기존 `staff_private_profiles`.
- (2026-12-02 이번 반영은 업무지시서만. 컨설팅 학생 로그인 화면은 검수 뒤 다음 반영 — 서버 경로·097 표는 먼저 들어가지만 화면이 없어 학생 아이디가 만들어지지 않는다.)
- 컨설팅 `POST /student-login` (`app:'consult'`): 원장이 `/student-account`(`list`·`set`·`reset`·`unlock`, 원장만)로 아이디를 만들고 처음 비밀번호 0000(3일), 첫 로그인에서 8자 이상으로 바꾼다. 5번 틀리면 5분 잠금. 개인 링크와 같은 기기 토큰을 준다(`consult_student_logins`, 097). 기기 연결은 검증한 비밀번호 버전이 그대로일 때만 한 트랜잭션으로 일어나고, 그 뒤의 재설정은 기존 기기를 끊지 않는다(관리 선생님 계정과 같은 규칙: 기기 해제는 따로). 이 브라우저에 다른 계정의 미전송 기록이 있으면 `expectStudentId`로 기기 연결 전에 거절한다.
- 업무지시서 QR · 개인 링크 연결은 2026-12-02 대표 결정으로 끝냈다: `WB_TASK_QR_DISABLED="true"`(wrangler.toml)면 task 의 `/bootstrap` · `/exchange` · `/handoff` · `/token` 이 410 `TASK_QR_DISABLED`. 이미 연결된 기기 토큰 · 미전송 기록 · 원장/관리 선생님 계정은 그대로이고, 컨설팅 학생 링크는 그대로다. 되돌리려면 이 값을 "false"로 Worker 재배포.
- 처음 비밀번호 0000(3일)은 WB 앱 계정 규칙대로 유지한다. 지금 출근 PIN이 이미 0000인 직원도 아이디를 만들 때 처음 비밀번호로 보고 3일 안에 바꾸게 한다(2026-12-02 대표 "0000 규칙 유지"). 아이디(`wb`+이름)를 아는 사람이 본인보다 먼저 바꿀 수 있는 위험을 알고 받아들인 결정이다. 지금 PIN을 쓰는 직원은 해당되지 않고, 관리자가 아이디를 만들거나 0000으로 재설정한 뒤 3일만 열린다.
- 반영 순서: 운영 D1 보호본 → (main의 `095_task_sync_order.sql` 적용 확인) → `096_staff_login_id.sql` → `097_consult_student_logins.sql` → 전체 검사 → Worker → task·consult Pages. 마이그레이션 전에 Worker를 올리면 아이디 로그인만 실패하고 기존 출근 로그인은 그대로 동작한다.

## 컨트롤타워 숫자 요약 (개발, 운영 반영 전)

- `GET /api/tower/summary`: 서버 간 전용. `Authorization: Bearer …`에 새 종류
  `wbt_ct_` + base64url 43자(무작위 32바이트)의 `TASK_TOWER_READ_SECRET`을 사용한다.
  기존 `TASK_MCP_READ_SECRET`과 같은 Worker secret 저장 방식이며 기존 키를 재사용하지 않는다.
  키 미설정·누락·오류는 401, GET 이외는 405, Origin이 있는 요청은 403, 조회 조건은 400이다.
- 고정 응답: `{version:1, source:"wb-task", timezone:"Asia/Seoul", generatedAt, asOf,
  counts:{center_unread, makeup_pending, blocked}}`. 세 건수는 0 이상의 정수 또는 null이다.
  성공·실패 모두 `Cache-Control: no-store, private`. 이름·제목·학생 정보·자유 글은 반환하지 않는다.
- `center_unread`: 대표(`director`)의 읽음 이후 타인 메시지(전체 기간)와 오늘 KST 등원 알림.
  센터 소통의 기존 unread 집계를 재사용하고 읽음 기록을 갱신하지 않는다. 개인대화는 제외한다.
- `makeup_pending`: 전체 보강 화면의 **보강 필요** KPI. 검토 대기·검토완료·보호자 대기와
  확정 보강 중 해당 일정 출결이 결석인 건. 기존 목록의 학생/원수업 확인·회차제/클리닉
  제외·확정 출결 검증을 재사용한다. 완료·취소·정상 예정은 제외하며 목록의 500건 제한은 적용하지 않는다.
- `blocked`: KST 오늘 현황판의 활성 직원(대표 포함) 업무 중 `check.blocked`인 건.
  유효 기간·요일·유효 시간표·비정기 예약/실제 방문을 따르며 주문 업무와 삭제된 업무는 제외한다.
  막힘은 완료보다 우선하고 이월이나 지난 날짜의 막힘은 더하지 않는다.
- 실제 빈 자료는 0, 원생 명단 부재/손상·테이블 미설치·DB 조회 실패 등 계산 불가는 해당 값만 null.
  `asOf`는 요청에서 조회를 시작한 시각, `generatedAt`은 응답 생성 시각(+09:00 ISO)이다.
  세 집계는 요청 안에서 각각 읽으며 하나의 DB 트랜잭션 스냅샷을 보장하지 않는다.
  오래된 업무라도 현재 원장에 남은 미처리 상태는 센다. 마지막 수정 시각을 자료 관측 시각으로 쓰지 않는다.
  CT는 수집 중단으로 오래된 `asOf`를 정상 최신 숫자로 표시하지 않아야 한다.
- 배포는 기존 `wb-sync` 수동 Worker 반영 절차를 따른다. 새 DB 마이그레이션·키 발급 화면은 없다.
  전용 키 설치·CT의 `CT_TASK_KEY_FILE` 설정·실제 수신 검증은 대표의 별도 운영 승인 뒤 총괄이 수행한다.

## 컨트롤타워 직원 사용 집계 (개발)

- `GET /api/tower/usage`는 summary와 같은 읽기 키·인증·캐시 정책을 쓴다. 2판의 출처는
  `wb-task`다. `login`은 활성 업무지시서 직원의 `staff.id`이며 CT 별칭으로 연결한다.
- `lesson_done`은 서울 오늘의 유효한 수업에서 공용 수업 완료 판정을 통과한 건의 `checks.data.at`를 센다.
  인계받은 수업은 인계 원장의 완료 시각으로 센다. `report_written`은 `feedback_requests`에 남은 취소되지 않은 수업 피드백의 첫 저장 시각을 센다.
- `report_today`는 담당자별로 완료 수업과 같은 수업 ID·기록일·담당 ID의 피드백이 있는 수를 비교한다.
  같은 담당 보강은 기존 피드백 저장과 같은 정규 수업 ID를 사용한다. 완료 수업이 0건이면 `null`이다. 응답에는 제목·직원 이름·학생·보호자·피드백 내용이 없다.

## 업무지시서 읽기 전용 API·MCP

- `POST /task-export`는 서버 간 연결 전용이다. `Origin`이 없는 요청에서만 동작하며,
  `Authorization: Bearer ...`의 별도 Worker secret `TASK_MCP_READ_SECRET`을 확인한다.
- 본문은 `{ "app":"task", "action":"list_work_orders" }`를 기본으로 하고 `date`,
  `staffId`, `cursor`, `limit(1~200)`만 선택적으로 받는다. `app`은 항상 `task`다.
- 응답은 관리자 화면의 `wb-task-transfer-v1`과 같은 허용 필드만 쓴다. 삭제 업무·수업·
  교재 주문·보강·체크·학생·연락처·설정·인증정보는 반환하지 않는다. 자유 입력 제목·상세·
  안내에는 개인정보를 적지 않고, 다른 프로그램에 반영하기 전에 사람이 확인한다.
- `scripts/task-mcp-server.mjs`는 이 API만 호출하는 무의존성 stdio MCP다. 쓰기 도구나
  임의 `/sync` 프록시는 제공하지 않는다. 클라이언트에는 비밀값을 직접 적지 않고
  `WB_TASK_MCP_READ_TOKEN` 환경변수로 주입한다.

Windows Codex 설치 예시:

```powershell
codex mcp add wb-task -- node "C:\절대경로\wb-site\scripts\task-mcp-server.mjs"
codex mcp list
```

`~/.codex/config.toml`의 생성된 항목에는 민감 환경변수가 보안 필터에서 빠지지 않도록
이름만 명시한다. 값 자체는 설정 파일에 쓰지 않는다.

```toml
[mcp_servers.wb-task]
command = "node"
args = ['C:\절대경로\wb-site\scripts\task-mcp-server.mjs']
env_vars = ["WB_TASK_MCP_READ_TOKEN"]
tool_timeout_sec = 30
```

운영 순서는 새 secret 등록 → Worker 배포 → 로컬 환경변수·MCP 등록 → `tools/list`와
읽기 1건 점검이다. D1 마이그레이션과 Pages 배포는 필요하지 않다. 기존
`TASK_ADMIN_SECRET`, 관리자·직원 개인 링크 토큰을 이 연결에 재사용하지 않는다.

### 앱 표준 읽기 키 (`/mcp`·`/task/mcp`, 반영 후보)

- 키 모양은 `tsk_` + base64url 43자다. D1 `task_read_keys`에는 SHA-256만 두고,
  범위는 `read`만, 기간은 1~365일(기본 90)이다. 이름마다 따로 폐기하며 대표 계정당 유효 키는 20개까지다.
  만들기·폐기는 `task_read_key_activity`에 `token_create`/`token_revoke`(경로 `cli`)로 남는다.
- 대표 계정(`task_director_account`)이 처음 암호를 바꾼 뒤에만 발급된다. 처음 암호 상태로 돌아가면
  이미 낸 키도 막힌다. 키로 들어온 요청은 `last_used`만 고치고 본문은 기록하지 않는다.
- 발급·폐기(저장소 루트, wrangler 로그인 뒤). 키는 표준출력 한 줄이므로 바로 파일로 넘긴다:
  `node sync/task-read-key.mjs --remote add-key <대표 계정> <이름> [일수] > <키 파일>` ·
  `node sync/task-read-key.mjs --remote revoke-key <대표 계정> <이름>`.
- MCP는 접두어와 관계없이 `TASK_MCP_READ_SECRET`을 먼저 비교한다. 일치하지 않는 `tsk_` 키는 D1에서 확인한다. `/task-export`는 기존 공용 비밀값을 쓴다.
- 반영 순서: 운영 D1 보호본 → `094_task_read_keys.sql` 한 번 → Worker 배포 → 발급 → `tools/list` 확인.

## 첫 결제 12회 선납

`sessionInitialCycleSize:12`이면 첫 세 개의 4회 불변 원장을 결제 회차 하나(12회)로 투영한다.
원장·출결·세대·DB 제약은 그대로이며, 첫 두 원장에서는 수강료 알림을 만들지 않는다.
세 번째 원장의 3번째 출석(총11회)에 한 번 안내하고 이후 원장은 종전처럼 4회/3회 안내다.
학생 정보·회차 탭·지난 회차·알림은 같은 투영을 사용한다. 결제 기록은 자동 생성하지 않는다.
마이그레이션 없이 전체 검사 → Worker → Pages → 관리자 원생 설정 순서다.

## 일반 직원의 운영 조회·장기 기기 연결 (2026-10-20)

- `TASK_OPERATIONS_READER_IDS`는 관리자와 별개인 읽기 전용 stable ID 목록이다.
  GitHub 저장소 시크릿 → `admin-secrets.yml`의 `task_operations_read`로 공급한다.
  `/operations-read`는 수업 일정·선택 주간 출결·담당자 표시 이름만 반환한다.
  `/roster`와 학생 출결 조회도 이 대상자에게 전체 학생을 허용하되 쓰기는 기존 관리자 검사 그대로다.
  `TASK_STAFF_IDS_EXCLUDE`에 있는 직원에게는 이 읽기 권한을 부여하지 않는다.
  다른 직원의 일반 업무·출퇴근 이력·출결 메모는 이 API로 반환하지 않는다.
- `/personal-devices`는 근무 로그인한 본인의 연결 목록/다른 연결 해제만 허용한다.
  목록의 ID는 bearer가 아니며 원문 토큰·저장 해시를 반환하지 않는다.
  task의 세 기기 제한은 코드 소비와 같은 batch 안에서 판정한다. 초과 시 코드를 소비하지 않고,
  기존 세 기기를 유지한다. consult의 기존 세션 정책은 변경하지 않는다.
- `TASK_DEVICE_PERSISTENT_AFTER`는 도입 당시 90일 만료 경계의 고정 시각이다. 이후 유효 task
  연결은 시간 경과로 만료되지 않는다. 이미 만료/해지된 키는 되살리지 않는다. 관리자 해제·
  직원 비활성화와 일일 근무 로그인은 계속 강제한다. 관리자 `/revoke`는 미사용 QR도 폐기한다.
- 스키마 변경·운영 출결 수정 없음. 전체 테스트 → Worker → Pages → 조회 권한 secret 적용.

## 담당자만 변경하는 기존 수업

동료 수업 읽기 그룹은 `TASK_PEER_LESSON_STAFF_IDS` 저장소 시크릿에서
`admin-secrets.yml`의 `task_peer_lesson_read`로 공급한다. 관리자 승격이 아니다.
`TASK_STAFF_IDS_EXCLUDE`에 있는 직원에게는 동료 수업 읽기 권한을 부여하지 않는다.
`/peer-lesson-read`는 근무 인증한 그룹 소속 직원에게 같은 그룹의 주간 일정과
출결·진도·과제·수업 메모만 반환한다. 연락처·관리 지시·보호자 안내는 제외한다.
편집용 `/sync` 데이터와 합치지 않으며 기존 타 담당자 쓰기 차단을 유지한다.
주간 플래너에서 대상/주 변경 또는 새로고침할 때만 조회한다.

원장/관리 담당의 담당자 이관은 같은 taskId·studentId와 확정 시간표(요일·시간·기간)가
그대로이면 기존 정규·보강 중복을 다시 차단하지 않는다. 새 수업, 학생 변경, 날짜/시간 변경,
미확정 시간표는 기존 충돌 검사를 유지한다. CAS·회차권 이관·출결 원문 보존은 그대로 적용한다.
스키마 변경 없이 wb-sync Worker만 배포한다.

## 개인대화 단계1 — 로컬 제안 / 기본 비활성

`087_private_chat.sql`과 `schema.sql`의 새 private_chat 테이블은 합성 메모리 SQLite에서만 검증한 제안이다.
이번 작업에서는 운영 DB·계정·설정·배포를 변경하지 않는다.

- `POST /private-chat`: 기존 person 인증과 업무 근무 gate를 유지한다. 공용 admin·inspection·consult 인증은 거부한다.
- 서버 신뢰 설정 `WB_PRIVATE_CHAT_ENABLED`가 정확히 `true`이고 `WB_PRIVATE_CHAT_ORGANIZATION_ID` 및
  `WB_PRIVATE_CHAT_STAFF_IDS`가 유효해야 한다. 값이 없으면 비활성/미구성으로 차단한다. 요청 body의 소속값은 사용하지 않는다.
- v0.2의 별도 서버 후보 설정 `WB_PRIVATE_CHAT_ADMIN_STAFF_IDS`는 검증된 task 개인 ID의 쉼표 목록이다.
  누락·빈 항목·잘못된 ID·중복은 미구성으로 거부한다. 업무 관리자/all scope/근무 대상에서 대체하지 않는다.
  이 목록은 기존 허용 직원·활성·PIN·기기·근무 보호를 넓히지 않는다. 실제 설정/ID 확인은 미실시다.
  상대 목록·방 열기/재사용·목록·본문·전송·읽음·미확인 수에 같은 쌍 판정을 적용한다.
  두 참여자 중 한 명 이상이 명시 메신저 관리자여야 하며 교사끼리의 옛 방은 삭제 없이 숨긴다.
  역할 목록도 개인 세션 구성 해시에 포함하므로 변경 후 기존 세션은 다시 본인 확인해야 한다.
- `confirm`은 검증된 person ID의 기존 private profile PIN 해시만 검증한다. 다른 관리자의 PIN을 순회하지 않으며,
  출퇴근 처리·근무 세션 생성·기존 업무 PIN 실패 횟수를 변경하지 않는다. 별도 개인대화 시도 원장으로 5회/5분 제한한다.
- 추가 개인 세션은 기기·개인·현재 staff·credential revision·데이터 세대·서버 조직/디렉터리에 결합한다.
  유휴 10분/절대 8시간이며 확인 가능한 상위 bearer/근무 세션 만료가 빠르면 그 시각을 따른다. 레거시 bearer에 임의 TTL을 붙이지 않는다.
  발급 당시 근무 세션이 있었다면 원본 해시를 저장하고, 이후 원본의 폐기·개인·기기·세대·자격·근무일·열린 출근을 쓰기 직전에도 검증한다. 생략/S2 교체로 재사용하지 못한다.
  처음부터 근무 세션 없이 허용된 개인+PIN 경로는 별도 출근을 만들거나 요구하지 않는다.
- `status`, `directory`, `rooms`, `unread`, `open(recipientId)`, `messages(roomId,before)`,
  `send(roomId,requestId,body)`, `read(roomId,sequences)`, `touch`, `logout`이 있다.
  confirm/status 잠금 안내 외 모든 동작은 추가 privateSession을 요구한다. 폴링은 유휴 시간을 갱신하지 않는다.
- 방은 서버 조직과 정렬된 두 참여자 조합에 유일하다. all scope인 관리자도 비참여 방에는 접근할 수 없다.
  전송 요청 ID는 발신자·방·본문이 같아야 재사용되며 다른 수신자로 옮기면 409다.
- 읽음은 실제 화면에 보인 메시지 sequence들만 본인 이름으로 append-only 저장한다. 최신 cursor 하나로
  화면 밖의 과거 메시지까지 읽음으로 만들지 않는다. 전송 성공은 서버 저장이며 상대 열람과 구분한다.
- 실제 원장/직원의 person 기기·PIN 구성 및 WB 전용 조직/허용 디렉터리 확인은 운영 활성화 전 선결조건이다.
  이 코드가 실제 계정을 만들거나 외부 앱 계정을 자동 매핑하지 않는다.

합성 검사: `node sync/private-chat.test.mjs`, `node task/private-chat.test.cjs`.

## 본인 계정 확인 — 단계3 합성 후보

`POST /self-identity`는 task 자기 정보의 최소 투영만 반환한다. 기존 bearer/활성 직원·근무 gate와
서버 조직 설정(`WB_PRIVATE_CHAT_ORGANIZATION_ID`, 해당 DB에 결합)을 요구하며 client target/조직 선택을 받지 않는다.
공용 admin/inspection에는 개인 이름·번호를 반환하지 않는다. 프로필 목록 API를 사용하지 않는다.
기존 구조/프로필이 없으면 확인 불가로 끝나며 schema 생성·기본행·revision·세션 touch·읽음 쓰기는 없다.
신규 schema/config 변경은 필요하지 않다. 운영 설정을 조회하거나 적용하지 않은 로컬 합성 후보다.

## 과목 한정 회차제 / 시작일 대기

운영 백업·복원 검증 → `086_session_subject_scope.sql` → Worker → Pages → 원생 설정 변경.
`sessionBillingSubject`가 있으면 해당 과목만 회차 집계·23:50 잠금 대상으로 삼는다.
시작일 미입력은 회차 계산·수강료 알림 대기이며 출결 기록은 허용한다. 해당 과목의
자동 결석보강은 시작일 미입력 상태에서도 만들지 않는다. 과거 출결·기존 보강은 삭제하지 않는다.


## 센터 소통과 당일 등원 현황

- 2026-10-17 단순화: `missing_arrived` / `missing_close`가 요청 종결과 안내 메시지를 CAS batch로 저장한다.
  동일 요청의 종결 메시지 ID를 고정해 반복·동시 클릭을 멱등 처리한다. 등원 현황 테이블·수업 출결은
  쓰지 않는다. 기존 상태 API는 구버전 호환용으로 유지하되 새 화면에서는 호출하지 않는다.
  스키마 변경 없이 Worker → Pages 배포. 과거 기록은 삭제하지 않는다.

- 미등원 요청: 백업·복원 검증 → `085_center_chat_missing.sql` → Worker → Pages.
  당일 학생별 유일 요청과 자동 메시지를 한 트랜잭션으로 생성한다. 관리자만 확인 중 지정 가능하며
  기존 등·하원 상태 저장 trigger로 종결한다. 수업 출결·회차 원장과 보호자 발송은 변경하지 않는다.

- 배포: 비공개 운영 DB 백업·복원 시험 → `084_center_chat.sql` → Worker → task Pages.
- `POST /center-chat`은 인증된 원장·관리 담당·활성 개인 직원만 사용한다. 메시지는 최근 기록을,
  등원 이벤트와 현재 상태는 서버가 계산한 KST 오늘 기록만 반환한다.
- 메시지·등원 이벤트의 작성자 이름은 요청값을 믿지 않고 현재 인증된 직원 정보에서 정한다.
  원생 응답은 stable ID·이름·학년만 포함하며 원생 명단의 연락처·메모·검사정보는 복사하거나 반환하지
  않는다. 자유 입력 메시지에는 이런 민감정보를 적지 않는다.
- 메시지와 등원 이벤트는 공통 순번의 append-only 피드다. 등원 현재 상태만 revision CAS로 바꾸며,
  읽음 표시는 전달받은 마지막 피드 항목까지만 단조 증가한다. 미확인 수는 본인이 쓴 항목을 제외한
  메시지와 오늘 등원 이벤트를 센다.

## 2단계 교재 주문취소 (2026-10-16)

- 백업·복원 시험 후 `083_book_order_stage2_cancellation.sql` → Worker → Pages 순서로 배포한다.
- 관리자 또는 원 주문자가 총판 취소 확인과 사유를 입력하면 수령 전 2단계 주문을 학생별 취소한다. 원 주문·봉인·문자 이력은 삭제하지 않는다.
- 취소 원장은 기존 학생별 append-only 원장을 사용한다. DB trigger가 수령·배부 및 발송 상태를 재검증하고 발송 잠금으로 재시도와 취소를 직렬화한다.
- 취소된 주문은 실패 문자 일괄 재발송에서 제외한다. 재주문은 취소 기록에서 새 주문처·학생을 고르고 별도 최종 확인 후 새 ID로 1단계 등록한다.
- 아카등록된 주문의 취소는 수정 필요로 남으며 관리자가 외부 아카플로우에서 직접 처리 후 확인한다. 자동 취소 문자·자동 아카 변경은 없다.

## 직원 실시간 요청 기기 알림

- 배포: 비공개 DB 백업·복원 시험 → `082_task_live_push.sql` → Worker → task Pages.
- 전용 `TASK_PUSH_PUBLIC_KEY`·`TASK_PUSH_PRIVATE_JWK`는 GitHub 저장소 시크릿에서 `admin-secrets.yml`의 `task_push`로 공급한다. 기존 학생 앱 VAPID 키를 교체하지 않는다. 키가 없으면 요청 저장·화면 팝업은 종전처럼 동작하며 기기 알림만 비활성이다.
- 실제 요청 INSERT와 함께 기기별 큐를 기록한다. 저장 응답 후 waitUntil에서 최대 50건 병렬 처리하며 기존 10분 cron은 잔여·실패 건을 재시도한다. 24시간 지난 건은 건너뛰고 최대 3회 시도한다. 푸시 제공자 접수는 사용자의 수신·확인과 다르다. 확인은 기존 요청 확인 버튼으로만 기록한다.
- 전송 전 직원·기기 토큰·관리 권한·요청 대상·확인 상태를 재검증한다. 404/410 기기는 비활성 처리한다. 기기당 일반 알림만 전송하며 요청 본문·학생 정보·연락처·개인 링크는 푸시로 보내지 않는다.
- `request-sw.js`는 /task/ 범위 전용이며 페이지 캐시·로그인 토큰을 저장하지 않는다. 알림을 누르면 /task/로 돌아오고 기존 인증으로 요청을 읽는다. 화면 점등·소리·절전 중 도착 시간은 OS가 결정한다.
- 최초 기기별 알림 허용이 필요하다. Windows Chrome/Edge·Android 태블릿 잠금 상태·알림 차단·로그아웃·토큰 해지·복수 관리자 수신을 운영 기기에서 확인한 뒤 완료로 보고한다.

## 교재 아카등록과 배송 분리 (2026-09-29)

- `080_book_order_academy.sql` → Worker → Pages 순서로 배포한다.
- 관리자 `academy_transition`은 주문완료·수령·배부 단계에서 별도 원장에 등록한다. 미발송·주문실패·연결 오류·금액 누락은 등록할 수 없다.
- 등록 당시 학생 ID·금액·교재·취소 상태를 비교해 `academyCorrectionNeeded`를 계산한다. 관리자가 아카플로우에서 직접 수정한 후 `correct`로 확인한다. 외부 시스템에 자동 쓰기나 메시지 발송을 하지 않는다.
- 수령·배부는 독립적으로 계속 진행하며, 배부와 아카등록이 모두 완료되고 수정 필요가 없을 때만 주문 기록으로 이동한다. 외부교재DB 생성도 두 조건이 완료된 뒤 진행한다.
- 기존 `academy_registered` 배송 원장은 유지한다. 기존 등록 건의 후속 금액 정정·학생 취소 역시 수정 필요로 표시한다.

학생 100명 이상을 감당하기 위해 기존 Apps Script 동기화를 대체한다.

## 관리자 근무 로그인 구분 (2026-09-14)

- `TASK_MANAGER_STAFF_IDS_CONFIG`는 관리 권한, `TASK_WORK_LOGIN_MANAGER_IDS_CONFIG`는
  그중 일일 출퇴근 로그인을 적용할 직원 ID 목록이다. 이름과 표시 순서는 바꾸지 않는다.
- 근무 로그인 대상 관리자는 private profile의 연락처와 해시 PIN을 설정하고
  `login_enabled=1`로 사용한다. 개인 기기 인증만으로 업무 데이터나 직원 연락처에 접근할 수 없고,
  출근 로그인 후에는 다른 관리자와 같은 기능을 사용한다.
- 기존 로그인 면제 관리자와 원장 인증은 유지한다. 새 근무 관리자도 최초 로그인·최종 로그아웃을
  출퇴근 요약으로 기록하며, 기기 연결은 로그아웃으로 해제하지 않는다.

## 개인 기기 동기화 충돌 복구 (2026-09-08)

- `/sync`의 409 저장 충돌은 인증 만료와 구분한다. task 화면은 미전송 내용을
  현재 기기·계정·데이터 세대별로 보존하고, `changes: []`, `recoveryPull: {}`로
  인증된 읽기 전용 조회를 시작한다. 반환된 `recoveryPull`과 삭제 커서를 이어 보내
  모든 페이지를 확인한 뒤 로컬 동기화 캐시를 교체한다. 운영 데이터에는 쓰지 않는다.
- 키 기반 테이블별 페이지로 같은 시각의 대량 행도 누락 없이 순회한다. 완전한 DB
  트랜잭션 스냅샷은 아니며, 조회 중 변경은 이후 일반 델타 동기화로 이어 받는다.
- 보존본은 **보존된 미전송 내용 확인**에서 최신 수업과 비교해 필요한 내용만 옮긴다.
  자동 재전송하지 않으며 인증정보는 포함하지 않는다. 검증된 같은 계정/권한만
  표시하고, 개인 연결 해제·권한 강등 시 민감 캐시와 함께 제거한다.
- 보존 기록 창의 **확인 완료**는 당시 표시된 기록의 안내만 숨긴다. 원본은 그대로
  두며 화면 아래 **보존 기록 보기**에서 다시 연다. 확인 상태는 같은 기기에 남고,
  이후 새 기록이 생기면 다시 안내한다. 확인은 서버 재전송이나 수정 반영을 뜻하지 않는다.
- 보존 저장 실패, 불완전 응답, 다른 탭의 변경이 감지되면 캐시 교체를 중단한다.
  인증 실패와 데이터 세대 변경에 대한 기존 보호는 유지한다. `/sync` 응답은
  20초 후 시간 초과로 표시하여 인증 확인 화면에서 무한 대기하지 않는다.
- 새 마이그레이션은 없다. Worker를 먼저 배포하고 task Pages를 배포한다.

## 보강 지난 날짜 및 수업 중단 (2026-09-08)

- 직접 보강 생성·일정 변경은 지난 날짜도 허용한다. 날짜 형식, 시간 순서, 권한,
  학생의 수업 중복, 회차 규칙은 유지한다. 생성만으로 출석·보강완료하지 않으며,
  아직 종료되지 않은 보강을 완료할 수 없다. 구형 보호자 제안·확인 흐름의 종료 일시 제한은 유지한다.
- 지시 목록에서 정규수업 **중단**은 `/lesson-stop`에 taskId·studentId·staffId와
  expectedUpdatedAt을 보내 원장/관리 담당 권한으로 처리한다. 일반 업무 동기화로
  중단하지 않으며 서버 성공 뒤에만 화면을 숨긴다. 수업·출결·메모는 물리 삭제하지 않는다.
- 중단은 학생 시간표 revision과 수업 본문 CAS를 한 batch로 묶어 기록하고,
  `lesson_delete` 감사 이력을 남긴다. 연결된 진행 중 보강이 있으면 먼저 완료/보강없음
  처리를 안내하며 임의 취소하지 않는다. 새 마이그레이션은 없다.

## 왜 바꾸나

| | 기존 (Apps Script + 시트) | 여기 (Workers + D1) |
|---|---|---|
| 한 번에 오가는 양 | **전체 상태** (모든 학생·업무·체크) | 바뀐 행만 (델타) |
| 학생 한 명이 체크 하나를 누르면 | 나머지 99명 데이터까지 왕복 | 자기 1건만 |
| 저장 방식 | JSON 한 덩어리를 시트 셀에 쪼개 저장, 매번 전체 재작성 | 테이블 + 인덱스, 해당 행만 갱신 |
| 동시 처리 | 30개 한계 → 20~30명에서 실패 시작 | 사실상 무제한 |
| 개인 링크 권한 | 링크마다 **전체 접근 비밀키**가 들어감 | 링크마다 다른 토큰, 자기 것만 |

## 배포 순서

사전 준비: Node 설치, Cloudflare 로그인 (`npx wrangler login`)

```bash
cd sync

# 1) D1 데이터베이스 생성 → 출력된 database_id를 wrangler.toml에 붙여넣는다
npx wrangler d1 create wb-sync

# consult 인증사진·질문 JPEG를 저장할 private R2 버킷 (r2.dev/public access를 켜지 않는다)
npx wrangler r2 bucket create wb-consult-private
npx --yes wrangler@4 r2 bucket lifecycle add wb-consult-private consult-media-90d consult/ --expire-days 90 --force

# 2-a) 새 데이터베이스는 전체 스키마 적용 (원격)
npx wrangler d1 execute wb-sync --remote --file=./schema.sql

# 2-b) 기존 운영 데이터베이스는 2-a 대신 새 마이그레이션만 적용
npx wrangler d1 execute wb-sync --remote --file=./migrations/019_private_roster.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/020_book_order_dispatch_lock.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/021_parent_feedback_student_ids.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/022_book_issues.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/023_transport.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/024_transport_integrity.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/025_makeup.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/026_session_packs.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/027_parent_portal.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/028_guardian_ops_notifications.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/029_transport_notifications.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/030_lesson_assignment_requests.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/031_book_order_fulfillments.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/032_acaflow_student_links.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/033_consult_admin_accounts.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/034_parent_portal_scope.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/035_parent_portal_phase2.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/036_guardian_announcements.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/037_book_order_identity_snapshots.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/038_student_portal.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/039_student_portal_scope_v2.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/040_student_lesson_self_checks.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/041_consult_submissions.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/042_consult_guardian_portal.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/043_book_order_item_prices.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/044_book_order_item_price_corrections.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/045_student_change_history.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/046_app_data_generations.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/047_lesson_assignment_details.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/048_admin_directives.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/049_consult_result_sheets.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/050_weekend_actual_visits.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/051_feedback_template_v2.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/052_completed_book_catalog.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/053_consult_link_send.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/054_lesson_staff_scope.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/055_task_write_cas_guards.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/056_book_order_item_cancellations.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/057_teacher_requests_tuition_alerts.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/058_weekend_visit_source_date.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/059_weekend_multi_visits.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/060_lesson_handoffs.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/061_consult_reward_processing_guard.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/062_feedback_ai_budget_cache.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/063_student_session_cycles.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/064_student_session_ledger_generations.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/065_makeup_assignee_integrity.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/066_makeup_student_overlap_only.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/067_feedback_template_v3.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/068_lesson_check_key_redirects.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/069_student_lesson_time_overlap.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/070_remove_heavy_student_schedule_triggers.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/071_task_revocations.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/072_consult_link_phone_owner.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/073_staff_work_login.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/074_makeup_completion_links.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/075_manager_inspection_sessions.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/076_makeup_absence_retry.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/077_weekend_open_visit_per_day.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/078_makeup_instructions.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/079_book_order_received_student_cancellations.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/080_book_order_academy.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/082_task_live_push.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/083_book_order_stage2_cancellation.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/084_center_chat.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/085_center_chat_missing.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/086_session_subject_scope.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/087_private_chat.sql
npx wrangler d1 execute wb-sync --remote --file=./migrations/088_consult_manager_accounts.sql
```

운영 DB에는 **미적용 파일만** 백업·복원 확인 후 위 순서로 적용한다. `081` 파일은 없으며 번호를
채우거나 기존 파일명을 바꾸지 않는다. 새 DB의 `schema.sql`에 포함된 스키마를 재적용하지 않는다.

> `076`은 보강 수업 자체가 결석된 뒤 새 일정을 잡는 재보강 경로를 추가한다. 기존 결석
> 출결과 원래 보강 일정은 append-only 이력으로 보존하고, 재보강 일정만 새로 저장한다.

> `077_weekend_open_visit_per_day.sql`은 실제 주말 등·하원 기록의 열린 상태를 학생·방문일별로 제한한다. 이전 날짜의
> 하원 누락은 오늘 등원을 막지 않고 관리자 보정 목록에 날짜와 함께 표시하며, 같은 날짜의
> 열린 중복 기록은 계속 차단한다.

**동일한 077 번호의 금액 정정은 별도 1회성 운영 작업이다.**
`077_book_order_amount_correction_100ball_3_2.sql`은 스키마가 아니라 이미 배부한 특정 교재의
14,400원 → 16,000원 정정을 불변 원장에 기록한다. 번호만으로 적용 여부를 판단하지 말고 두 파일을
파일명으로 구분한다. 이미 운영에 적용됐을 수 있으므로 **파일명을 바꾸지 않고**, 원장이 기존 정정 이력과
대상 주문을 확인한 뒤 미적용인 경우에만 실행한다. `031_book_order_fulfillments.sql`과
`044_book_order_item_price_corrections.sql`이 먼저 적용돼 있어야 한다. 새 빈 DB에서는 대상 주문이
없으므로 이 데이터 정정을 설치 절차에 자동으로 넣지 않는다.

```bash
# 원장 확인 후 해당 데이터 정정이 필요한 기존 DB에서만 1회 실행
npx wrangler d1 execute wb-sync --remote --file=./migrations/077_book_order_amount_correction_100ball_3_2.sql
```

`080`은 아카등록과 배송 원장을 분리하고, `082`는 요청 기기 알림의 구독·발송 큐를 만들며,
`084`는 센터 소통 메시지·당일 등원 상태·읽음 원장을 만든다. 새 DB는 `schema.sql`에 이 스키마들이
포함됐는지 확인한다. 알림 전용 키·허용 절차는 문서 첫 절을 따른다.

> `070`은 이미 적용된 `069` 이력을 되돌리지 않고, 그 migration이 만든 JSON 전개 view·trigger만
> 제거한 뒤 학생별 일정 revision 원장과 경량 보강 revision trigger를 설치한다. 운영 DB에는 반드시
> `069` 다음 순서로 적용하고, 신규 설치에는 같은 최종 상태를 담은 `schema.sql`을 사용한다.

> `071`은 물리 삭제된 수업이 오래 열린 태블릿 캐시에서 되살아나는 일을 막는다. 학생 정보나
> 수업 내용 대신 현재 데이터 세대의 opaque task ID와 이전 담당자 ID만 append-only로 기록한다.
> 운영 DB 전체 백업과 복원 시험을 마친 뒤 `071` → 직원 Worker → task Pages 순서로 배포한다.

> `072`는 consult 학생용 연락처에 학생 번호·엄마 번호 구분을 추가한다. 기존 번호는 추측하지
> 않고 `unknown`으로 유지하며, 새 consult 화면에서 종류와 전체 번호를 한 번 다시 확인한다.

```bash
# 3) 비밀키 등록 — 코드나 wrangler.toml에 적지 않는다
npx wrangler secret put TASK_ADMIN_SECRET
npx wrangler secret put CONSULT_ADMIN_SECRET
npx wrangler secret put TASK_MANAGER_STAFF_IDS # task 운영 관리자 staff ID, 쉼표로 구분
npx wrangler secret put SOLAPI_KAKAO_DIRECTOR_REPORT_TEMPLATE_ID # 승인된 수행보고 알림톡 템플릿 ID
npx wrangler secret put SOLAPI_KAKAO_CONSULT_LINK_APPROVED_TEMPLATE_ID # 승인된 consult 학생 링크 알림톡 템플릿 ID
npx wrangler secret put SOLAPI_KAKAO_API_KEY        # 카카오 알림톡 전용 API 키
npx wrangler secret put SOLAPI_KAKAO_API_SECRET     # 카카오 알림톡 전용 API 시크릿
npx wrangler secret put SOLAPI_KAKAO_PF_ID          # 연동된 카카오 채널 ID
npx wrangler secret put SOLAPI_KAKAO_TEMPLATE_ID    # 승인된 학부모 수업 피드백 V1 템플릿 ID
npx wrangler secret put SOLAPI_KAKAO_FEEDBACK_TEMPLATE_ID_V2 # 승인된 학부모 수업 피드백 V2 템플릿 ID
npx wrangler secret put SOLAPI_KAKAO_FEEDBACK_TEMPLATE_ID_V3 # 승인된 학부모 수업 피드백 V3 템플릿 ID
npx wrangler secret put SOLAPI_SENDER_NUMBER        # Solapi에 등록된 발신번호
npx wrangler secret put WB_PARENT_FEEDBACK_SEND_ENABLED # 승인·연락처 점검 뒤에만 true
npx wrangler secret put SOLAPI_KAKAO_MAKEUP_PROPOSAL_APPROVED_TEMPLATE_ID
npx wrangler secret put SOLAPI_KAKAO_MAKEUP_CONFIRMED_APPROVED_TEMPLATE_ID
npx wrangler secret put SOLAPI_KAKAO_MAKEUP_CANCELLED_APPROVED_TEMPLATE_ID
npx wrangler secret put SOLAPI_KAKAO_SESSION_BALANCE_APPROVED_TEMPLATE_ID
npx wrangler secret put WB_GUARDIAN_OPS_SEND_ENABLED # 4개 템플릿 승인·별도 동의 확인 뒤에만 true
npx wrangler secret put SOLAPI_KAKAO_TRANSPORT_BOARDED_APPROVED_TEMPLATE_ID
npx wrangler secret put SOLAPI_KAKAO_TRANSPORT_DROPPED_APPROVED_TEMPLATE_ID
npx wrangler secret put WB_TRANSPORT_NOTIFY_ENABLED # 두 템플릿 APPROVED·차량 목적 동의 확인 뒤에만 true
npx wrangler secret put WB_CONSULT_LINK_SEND_ENABLED # 학생 링크 템플릿 승인·연락처 동의 확인 뒤에만 true
npx wrangler secret put WB_BOOK_ORDER_SAMPLE_ENABLED # 본인 교재문자 샘플 때만 true, 확인 뒤 false
npx wrangler secret put BOOK_VENDOR_PHONE_SANGHYUNG # 상형총판 전용 수신번호(저장소에 값 기록 금지)
npx wrangler secret put NAVER_ID        # 네이버 검색 API Client ID (강좌 검색용)
npx wrangler secret put NAVER_SECRET    # 네이버 검색 API Client Secret
npx wrangler secret put NAVER_MAPS_ID       # 네이버 지도 API Key ID (Geocoding + Directions 5)
npx wrangler secret put NAVER_MAPS_SECRET   # 네이버 지도 API Key (Geocoding + Directions 5)

consult 학생 링크 알림톡 템플릿은 버튼 URL을
`https://whdudwns33-wb.github.io/wb-site/consult/#c=#{연결코드}`로 승인받아 사용한다.
학생 ID는 일회용 코드 교환 때 서버가 확인하며, 치환 뒤 URL은 99자로 유지한다.
모바일·PC 링크를 같게 넣고 외부 브라우저 열기(`targetOut`)를 사용한다.
기존 템플릿에서 전환할 때는 `WB_CONSULT_LINK_SEND_ENABLED=false`로 발송을 멈추고
Worker와 consult Pages를 배포한 뒤, 새 승인 템플릿 ID를 등록하고 발송을 다시 켠다.

# 4) 보호자·직원 Worker 배포 후, 별도 origin의 학생 Worker 배포
npx --yes wrangler@4.129.0 deploy
npx wrangler deploy --config wrangler.student.toml
```

업무지시서 Worker는 `TASK_STAFF_IDS_EXCLUDE`를 필수 비밀로 확인한다. 배포에는 이 검사를 지원하는 Wrangler 4.129.0을 사용한다.
퇴사 직원 제외값을 처음 등록하거나 변경할 때는 비공개 입력 파일에 줄바꿈 없는 stable ID 하나를 넣고,
형식과 운영 D1 직원 행·비공개 계정 파일의 대상이 정확히 일치하는지 확인한 뒤 표준입력으로 `wrangler secret put TASK_STAFF_IDS_EXCLUDE`에 전달한다.
등록된 비밀은 후속 코드 배포에도 유지된다. 코드가 활성화되면 D1 변경 전에 대상 개인 링크에서
`/sync`의 `authRole: 'staff'`와 관리 API의 HTTP 403을 확인한다. 실패하면 진행을 중단하고 승인된 이전 Worker 버전으로 복귀한다.

학생 앱을 포함한 기존 운영 DB 배포는 반드시 `036 → 037 → 038 → 039 → 040` 마이그레이션을 모두 적용한 뒤
각 마이그레이션의 신규 객체와 `student_visible` 열을 확인하고, `wrangler.toml`의 보호자·직원 Worker,
`wrangler.student.toml`의 학생 Worker, 마지막으로 task Pages 순서로 진행한다. 학생 Worker를 생략하면
관리자 화면에서 초대 링크를 만들 수 있어도 학생 화면은 열리지 않는다. 두 설정의
`WB_STUDENT_PORTAL_BASE_URL`은 query/hash 없는 동일한 학생 Worker HTTPS 루트여야 한다.
기존 운영 DB의 사전 확인, 중복 적용 방지, 휴대폰·태블릿 연결과 해제 확인은
[`PORTAL_RELEASE_RUNBOOK.md`](./PORTAL_RELEASE_RUNBOOK.md)를 그대로 따른다.

consult 원장 계정 로그인을 추가하는 배포는 `033_consult_admin_accounts.sql`을 먼저
운영 D1에 적용한 뒤 Worker, Pages 순서로 배포한다. 기존 `task` 인증과 데이터는
변경하지 않는다. 기존 consult 원장 기기의 설정에서 아이디·비밀번호를 한 번
저장하면 최대 5대의 기기가 각각 90일간 자동 로그인한다.

consult 관리 선생님별 계정은 `088_consult_manager_accounts.sql`을 운영 D1에 먼저 적용한 뒤
Worker, consult Pages 순서로 배포한다. 원장이 consult 설정의 **관리 선생님 계정**에서
선생님별 이름·아이디·비밀번호를 등록하며, 비밀번호는 PBKDF2 100,000회 해시만 저장한다.
관리 선생님 기기는 계정별 최대 5대, 90일이고 비밀번호·아이디 변경이나 사용 중지 시 해당
계정의 기기만 해제한다. `manager_device`는 `app:'consult'`와 `scope:'manager'`에만 유효하며,
학습 운영 화면·배부·제출함 검토만 허용한다. 결과지, 학생·구독·연락처/링크, 기프트 카드,
백업·원장 QR·원장/선생님 계정 관리는 계속 원장 전체 권한만 허용한다. 기존 task 인증과
데이터에는 이 역할을 사용하지 않는다.

consult 인증사진·질문 제출함은 `041_consult_submissions.sql` 적용과 private
`wb-consult-private` R2 버킷 준비를 마친 뒤 보호자·직원 Worker와 consult Pages 순서로
배포한다. 버킷의 public development URL과 custom domain은 사용하지 않으며, R2 설정에서
`consult/` prefix 객체를 90일 뒤 삭제하는 lifecycle rule을 반드시 켠다. 사진은 인증된
`POST /consult-submission` 조회를 통해서만 제공하며 task·학생 전용 Worker는 변경하지 않는다.

consult 보호자 리포트 공유는 운영 D1에 `042_consult_guardian_portal.sql`을 먼저 적용하고,
신규 표 4개와 `trg_consult_guardian_*` 트리거를 확인한 뒤 보호자·직원 Worker, consult Pages
순서로 배포한다. 기존 `/parent-portal` 표와 쿠키는 사용하지 않으므로 task 보호자 앱은 이
마이그레이션의 대상이 아니다. 배포 후 원장 화면에서 테스트 학생의 공유 동의 → 초대 링크 →
휴대폰 조회 → 확인 기록 → 공유 끄기 순서로 점검한다.

consult 영어·수학 PDF 결과지는 운영 D1에 `049_consult_result_sheets.sql`을 먼저 적용하고,
보호자·직원 Worker, consult Pages 순서로 배포한다. PDF는 기존 private
`wb-consult-private` 버킷의 `consult-results/` prefix에 저장하며 public development URL과
custom domain을 사용하지 않는다. `consult/` 인증사진용 90일 lifecycle rule은
`consult-results/`에 확대 적용하지 않는다. 결과지 공유 범위가 추가되므로 기존 보호자 공유는
원장 화면에서 새 범위 동의를 다시 확인한 뒤 새 일회용 초대 링크를 발급한다.

consult 인강 목차 사진 인식은 `wrangler.toml`의 Workers AI `AI` binding을 사용한다.
D1 마이그레이션이나 R2 저장은 없으며, 브라우저에서 압축·메타데이터 제거한 사진을 한 번에
최대 6장만 받아 인식 결과 텍스트를 반환하고 사진은 보관하지 않는다. `/consult-curriculum-image`는
consult 원장과 지정 관리자만 사용할 수 있고 `task` 요청은 거부한다. 이 기능 배포는 보호자·직원
Worker를 먼저 배포한 뒤 consult Pages를 배포하며 학생 전용 Worker와 task Pages는 변경하지 않는다.
로그인 없이 공개되는 강좌 상세 주소는 `/consult-curriculum-url`에서 목차를 가져오며, 로그인·자바스크립트가
필요한 페이지는 서버가 읽을 수 없으므로 같은 등록 화면의 사진 가져오기를 사용한다.

원생 정적 파일을 제거하는 배포에서는 `019_private_roster.sql` 적용 → Worker 배포 → 관리자
`/roster replace` 등록·조회 확인 → 프런트 전환 순서를 지킨다. 비공개 원생 데이터나 seed SQL은
저장소에 커밋하지 않는다. 운영 배포에 `deploy.ps1`을 다시 실행하면 관리자 비밀키가 교체되므로
기존 서비스에는 위 수동 명령을 사용한다.

교재 주문 발송 잠금을 추가하는 배포에서는 반드시 `020_book_order_dispatch_lock.sql`을 운영 D1에
먼저 적용한 뒤 Worker를 배포한다. 역순이면 재시도·예약·개별 발송이 잠금 테이블 오류로 차단된다.

학부모 알림톡 stable-ID 전환에서는 `021_parent_feedback_student_ids.sql`을 먼저 적용한다. 기존
이름 기반 보호자 연락처는 동명이인·개명 오발송 위험 때문에 자동 이관하지 않는다. 원장이 현재
원생 명단의 학생을 다시 선택해 연락처와 동의를 저장해야 하며, 실제 발송은
`guardian_contacts_by_student.student_id`만 사용한다. 학부모 수업 피드백 템플릿이
`APPROVED`이고 변수 `#{선생님}`, `#{학생명}`, `#{학습내용}`, `#{잘한점}`, `#{보완점}`이 정확히
일치하는 것을 확인한 뒤에만 `WB_PARENT_FEEDBACK_SEND_ENABLED=true`로 켠다. SMS 대체 발송은
항상 비활성화한다(`disableSms: true`).

학생별 교재 출고 기능은 `022_book_issues.sql`을 먼저 적용한 뒤 Worker를 배포한다. 출고 원장은
원생 이름·연락처를 저장하지 않고 `private_rosters.bookStudents`의 stable 배정 ID·학생 ID·교재
ID를 매 요청 다시 대조한다. `prepared` 또는 `issued` 상태인 배정을 원생 문서에서 삭제하거나
다른 학생·교재로 바꾸는 교체 요청은 409로 차단된다.

주문 교재의 4단계 배송 현황과 아카등록 업무를 추가하는 배포에서는
`031_book_order_fulfillments.sql`을 운영 D1에 먼저 적용한 뒤 Worker, Pages 순서로 배포한다.
원장에는 주문 task ID, 교재 ID, stable studentId 목록과 단계별 시각만 저장하며 학생 표시명과
연락처는 저장하지 않는다.

아카등록 완료 일반 교재의 공용 DB와 온라인 직접 주문을 추가하는 배포에서는
`052_completed_book_catalog.sql`을 운영 D1에 먼저 적용한 뒤 Worker, task Pages 순서로 배포한다.
완료 교재 원장은 교재 ID·검색 검증 교재명/출판사·주문 당시 선택 출판사·기존 raw 주문처·완료 시각과 검색 검증 상태·근거 URL만
저장하고 주문 ID, 학생 ID·이름, 연락처는 저장하지 않는다. 같은 정규화 출판사+교재명은 최초 한 행만
남긴다. `WB_BOOK_CATALOG_WEB_SEARCH_ENABLED="true"`이고 `AI` binding을 사용할 수 있을 때에만 최초
고유 교재를 `xai/grok-4.20-multi-agent-0309`의 `web_search`로 비동기 검증한다. 12초 내 실패·불일치·
AI 미설정은 주문 입력값 후보로 보존하며, 아카등록 완료 자체는 검색 결과를 기다리거나 되돌리지 않는다.
자동 확정은 NFKC 후 공백·기호를 제외한 제목이 정확히 같을 때도 모델이 명시한 근거 중 허용된 HTTPS 상품
상세 URL만 제한된 시간·개수·응답 크기로 직접 확인한다. 수동 redirect의 모든 목적지를 다시 허용 목록과
상품 상세 경로로 검사하고, 최종 200 HTML 본문에 전체 교재명과 호환 출판사가 함께 확인될 때만 허용한다.
접근 불가·무관한 본문·허용 밖 redirect·과대 응답은 확정하지 않는다. 그 외 검색 대기·실패·불일치·근거 부족·과거 보강 행은
`reviewCandidates`로 분리하고, 관리자가 `review_approve` CAS로 정확한 교재명·출판사를 확정할 수 있다.
관리자 확정은 선택 출판사와 raw 주문처를 바꾸지 않으며 별도 append-only 검토 event에 같은 batch로 남긴다.
재주문용 `/book-catalog`의 `books`에는 웹 근거 또는 관리자 검토로 확정된 `verified` 교재만 노출한다.

수업별 담당자 권한 정본 전환에서는 `054_lesson_staff_scope.sql`, `055_task_write_cas_guards.sql`을
운영 D1에 순서대로 먼저 적용한 뒤 Worker, task Pages 순서로 배포한다(마이그레이션 → Worker → Pages).
두 마이그레이션은 회차권 담당 이전과 다중 쓰기 CAS의 원자성을 함께 보호한다. 회차 사용 차감 트리거는
원생 명단의 기존 `teacherIds`를 권한 조건으로 사용하지 않으며, 수업 task의
`owner`와 `data.staffId`, stable `studentId`가 일치하는 활성 수업만 담당 범위로 인정하게 한다.
원생 명단의 `teacher`와 `teacherIds`는 기존 문서 호환용 선택 필드일 뿐 새 권한 판정에는 사용하지 않는다.

금액 없이 생성된 기존 주문에 1회성 권당 금액 입력을 추가하는 배포에서는
`043_book_order_item_prices.sql`을 운영 D1에 먼저 적용한 뒤 Worker, Pages 순서로 배포한다.
보조 원장은 주문 task ID와 항목 번호, 금액, 기록 시각·처리자 ID만 저장하고 수정·삭제를
DB 트리거로 차단한다. 기존 주문 task와 학생 연결 봉인 데이터는 변경하지 않는다.

승인된 1회성 금액 정정은 기존 금액을 덮어쓰지 않고 `044_book_order_item_price_corrections.sql`의
별도 불변 원장에 남긴다. 운영 D1 적용 뒤 Worker를 배포하며, 정정 전·후 금액과 고정 사유 코드만
보관한다. 대상 주문·담당 stable ID·교재명·현재 단계·기존 금액이 모두 일치하지 않으면 정정 행은
생성되지 않으므로 배포를 중단하고 대상 상태를 다시 확인한다.

`077_book_order_amount_correction_100ball_3_2.sql`은 학생배부 완료된 `100발100중 영어 3-2 중간고사`
주문의 14,400원 금액을 원 주문과 연결정보를 건드리지 않고 16,000원 정정 원장에 기록한다.

토·일 실제 등·하원 기록 기능은 `050_weekend_actual_visits.sql`과
`058_weekend_visit_source_date.sql`, `059_weekend_multi_visits.sql`을 운영 D1에 순서대로 먼저 적용한 뒤 Worker, task Pages
순서로 배포한다. 실제 방문일(`visit_date`)과 원래 수업 카드 날짜(`source_date`)를 분리하며,
기존 행의 `source_date`는 구형 클라이언트 호환을 위해 NULL일 수 있다. 기존 예정 시간표와
출석·회차 원장은 변경하지 않고, stable studentId와 수업 task ID로 연결된 별도 기록과
append-only 수정 이력을 저장한다. 같은 학생·수업·실제 방문일의 재등원은 명시적인
`visit_sequence`로 구분하며, 같은 날짜의 여러 방문은 출결·메모·회차 기록 한 건을 공유한다.
선생님은 본인 담당 토·일 수업만 당일 23:50 전까지 정정할 수 있고 관리자는 감사 사유를
남긴 뒤 이전 기록을 정정할 수 있다.

수업 담당 변경·퇴원·휴원과 학생정보/업무지시 수정 확인 기능은
`045_student_change_history.sql`을 운영 D1에 먼저 적용한 뒤 Worker, task Pages 순서로 배포한다.
이력은 stable studentId로 누적하고 원장·관리 담당·각 선생님의 확인 상태는 서로 독립적으로
append-only 저장한다. 승인된 수업삭제의 감사 행은 DB에만 보관하며 학생 변경 이력 API와 화면에는
노출하지 않는다.

차량 기능은 `023_transport.sql`을 먼저 적용한 뒤 Worker를 배포한다. 설정·상태에는 stable ID와
운행 정보만 저장하고 전화·주소·보호자 정보는 저장하지 않는다. 날짜와 관계없이 승차 후 미하차 기록이 있는
노선·차량·운전 담당자·학생 배정은 설정 교체로 제거하거나 변경할 수 없다.

차량 원장의 동시 변경 보호를 추가하는 배포에서는 `024_transport_integrity.sql`을 운영 D1에
먼저 적용한 뒤 Worker와 Pages를 순서대로 배포한다. 이 트리거는 승차 처리와 원생 명단·기사·노선
변경이 동시에 들어와도 미하차 기록의 참조가 사라지지 않게 최종 DB 쓰기에서 차단한다. 직원 삭제는
`/staff-deactivate` CAS 경로만 사용해 직원 비활성화와 개인 토큰·1회용 링크 해지를 함께 확정한다.

차량 노선 자동 계산은 네이버 클라우드 Maps 애플리케이션에서 Geocoding과 Directions 5를 함께
선택한 전용 `NAVER_MAPS_ID`·`NAVER_MAPS_SECRET`을 사용한다. 기존 검색용
`NAVER_ID`·`NAVER_SECRET`은 인증 체계가 달라 지도에 재사용하지 않는다. 전용 키가 없으면
버튼을 설정 필요 상태로 잠근다. 실시간 교통량을 반영한 제안이므로 저장 전에 정류장 순서와 시간을 확인한다.

보강·회차제·보호자 웹앱 배포는 `025_makeup.sql` → `026_session_packs.sql` →
`027_parent_portal.sql` → `028_guardian_ops_notifications.sql` → `034_parent_portal_scope.sql` →
`035_parent_portal_phase2.sql` → `036_guardian_announcements.sql` →
`037_book_order_identity_snapshots.sql` 순서로 먼저 적용하고 Worker를
배포한 뒤 Pages를 배포한다. 월제 수업은
회차권 행을 만들지 않으며, 실제 횟수제 학생·수업만 원장이 명시적으로 등록한다. 보호자 웹앱 동의는
기존 수업 피드백 알림톡 동의와 별도이고, 꺼지면 해당 학생의 초대코드와 세션이 모두 해지된다.
보호자 앱에는 전화번호·학생 특징·상담 메모·다른 학생 정보가 반환되지 않는다.
특정 학생 공지는 지정 당시 stable 학생 ID와 이름의 비가역 identity snapshot을 함께 저장하며,
보호자가 읽을 때 현재 활성 원생 명단과 다시 일치하는 경우에만 공개한다.

선생님→관리자 실시간 요청과 학생 단위 4회제 3회 수강료 알림은
`057_teacher_requests_tuition_alerts.sql` → Worker → Pages 순서로 배포한다. 결제 구분과
회차 시작일은 비공개 roster의 stable studentId에 저장하고, 23:50 KST 확정 출결 중
출석·지각·조퇴를 모든 과목에서 합산한다. 알림 원장에는 이름이나 연락처를 저장하지 않는다.

학생 단위 회차제 원장은 `063_student_session_cycles.sql` → Worker → Pages 순서로 배포한다.
설정된 회차 시작일부터 모든 담당 과목의 확정 출석·지각·조퇴를 합쳐 4회 단위의 append-only
원장으로 저장하며, 결석은 0회이고 자동 보강을 생성하지 않는다. 4회 완료 후에는 다음 확정
출석일을 새 회차 시작일로 삼는다. 원장에는 이름·연락처를 저장하지 않고 stable studentId만 쓴다.

과거 회차 출석일을 정정할 때는 `064_student_session_ledger_generations.sql` →
`065_makeup_assignee_integrity.sql` → Worker → 정정 세대
등록 → Pages 순서를 지킨다. 기존 원장을 수정·삭제하지 않고 새 append-only 세대에 관리자 확인
출석을 기록하며, 화면·회차 계산·3회 수강료 알림은 최신 세대만 사용한다. 정정 기준일까지의
회차 산입 raw 출결은 최신 세대가 대체하고, 결석·비산입 보강은 달력에 보존한다. 그 이후 확정
출결은 같은 세대에 계속 누적한다. 수강료 알림도 append-only 상태 이력으로 최신 회차와 함께
교정하므로 정정에서 사라진 회차의 알림을 다시 표시하거나 확인하지 않는다. 065는 실제 보강
담당자(`makeup_cases.confirmed_staff_id`)와 생성된 보강 task의 owner가 일치하는 출결만 최신
회차 원장 근거로 허용한다. 일정 없이 끝난 결석보강을 관리자가 과거 날짜로 직접 완료하면
server-only append-only 증빙과 P/L/E 출결을 한 transaction에 기록한다. 이미 더 최신 출결이
원장에 있으면 이 증빙을 durable outbox로 삼아 다음 원장 동기화가 새 정정 세대를 만들며,
시험·기타 보강은 계속 0회로 유지한다. 담당자가 바뀐 보강의 과거 담당자에게는 전체 학생
정보 대신 로컬 보강 task 폐기에 필요한 최소 revocation 식별자만 반환한다.

보호자 교재 주문 현황을 추가하는 배포는 반드시
`037_book_order_identity_snapshots.sql` → Worker → Pages 순서로 진행한다. 새
`/book-order create`만 현재 재원생 ID·이름 해시와 교재·학생 집합을 불변
원장에 봉인한다. 기존 주문은 오연결 위험 때문에 자동 이관하지 않고 보호자에게
표시하지 않는다. `BOOK_VENDOR_PHONES`의 유효한 문자 주문처만 봉인할 수 있으며,
원본 거래처 키가 `상형출판사`인 주문은 선택적으로 `BOOK_VENDOR_PHONE_SANGHYUNG`
전용 비밀키를 우선 사용한다. 전용 값이 설정됐지만 유효하지 않으면 과거 공용 번호로
대체 발송하지 않고 차단한다. Solapi 상태조회는 `messageIds`를 같은 query key의 반복값으로
보내며, 응답의 `messageList`가 객체 또는 배열인 경우를 모두 정규화한다.
쿠팡 등 온라인 직접 주문은 기존 `manual_online_v1` 경로를 유지하고 보호자 주문
현황에는 표시하지 않는다. 보호자에는 서버 교재 DB 정본이 없는 현재 단계에서
임의 교재명을 보내지 않고 `주문 교재`로만 표시한다.

보강·회차 운영 알림톡은 기존 수업 피드백 알림톡 동의를 재사용하지 않는다. 원장이 학생별
`makeup`·`session` 동의를 따로 저장하고, 위 4개 템플릿이 Solapi에서 `APPROVED`이며 변수 계약이
정확히 일치하는 것을 확인하기 전까지 `WB_GUARDIAN_OPS_SEND_ENABLED`를 설정하지 않는다.

기존 `roster.json`과 `textbooks.json`의 학생 배정을 처음 이관할 때는 비밀키를 명령줄에 직접
쓰지 말고 보안 입력으로 환경변수에 넣은 뒤 이관 도구를 실행한다.

```bash
cd sync
export SYNC_URL='https://wb-sync.<계정>.workers.dev'
read -rsp 'TASK_ADMIN_SECRET: ' TASK_ADMIN_SECRET && echo
export TASK_ADMIN_SECRET
# 현재 작업공간처럼 저장소 루트의 Git 제외 폴더에 원본을 보관한 경우
node ./import-private-roster.mjs ../.private/roster.json ../.private/textbooks-source.json
# 다른 위치라면 위 두 경로만 /secure/path/... 로 바꾼다.
unset TASK_ADMIN_SECRET
```

도구는 원생 원장의 공통 `teacher`/`teacherIds`를 새로 만들지 않으며, 교재 배정 행에만 해당 배정의
직원 이름을 서버에서 조회해 assignment-specific `teacherIds`로 매핑한다. 이미 이관된 문서가 있으면
기존 원생·교재 배정 ID를 보존한다. 담당 학생 권한의 정본은 교재 배정 값이 아니라 활성 수업 task의
`owner`와 `data.staffId`다. 같은 이름의 학생이 한 명뿐이면 학년 승급 뒤에도
ID를 유지하고, 이름 정정 때는 원본 행에 기존 `id`를 명시하면 같은 ID를 유지한다. 도구는 교체
직후 `/roster get`을 다시 호출해 원생 ID와 교재 배정 ID·연결을 대조한다. 성공 출력의
`readbackVerified`가 `true`이고 원생·교재 배정 건수가 원본과 같을 때만 프런트를 배포한다.
대조가 다르면 `ROSTER_READBACK_MISMATCH`로 실패하며 Pages 병합을 진행하지 않는다. 정적 파일
삭제 전의 두 원본은 Git에서 제외된 보안 경로에 보관한다.

배포가 끝나면 `https://wb-sync.<계정>.workers.dev` 주소가 나온다. 이 주소를 앱에 넣는다.

확인:
```bash
curl https://wb-sync.<계정>.workers.dev/health
# {"ok":true,"now":...}
```

## API

모두 `POST`, 본문은 JSON.

### `/sync`
```jsonc
{
  "app": "consult",                 // task | consult
  "auth": { "mode": "admin", "secret": "..." },
  //  또는 { "mode": "person", "id": "<staffId>", "token": "..." }
  "since": 1785651000000,           // 마지막으로 받은 서버 시각. 처음이면 0
  "changes": [                      // 올릴 변경 (최대 500건)
    { "table": "checks", "k": "__st__S1|2026-08-02", "owner": "S1",
      "data": { }, "updated_at": 1785650000000 }
  ]
}
```
응답의 `authRole`은 서버가 판정한 `admin | manager | staff` 값이다. task 앱은 이 값을
권한 표시의 정본으로 사용하며, 수정 가능한 직원 명부의 `manager` 표시는 권한을 부여하지 않는다.
운영 관리 담당은 기존 secret `TASK_MANAGER_STAFF_IDS`와 배포 설정의
`TASK_MANAGER_STAFF_IDS_CONFIG`를 합친 뒤 Worker 비밀 `TASK_STAFF_IDS_EXCLUDE`에 있는
직원 ID를 뺀다. 제외 목록은 쉼표로 구분한다. 각 stable ID는 앞뒤 공백을 제거한 뒤 영문자·숫자·밑줄·하이픈 1~128자만 허용한다.
제외는 관리자 계정 로그인·기존 관리자 세션·관리자 알림과 별도 운영 현황·동료 수업 읽기에 적용된다.

```jsonc
{ "ok": true, "now": 1785651111111, "more": false, "authRole": "staff", "changes": [ /* since 이후 바뀐 행 */ ] }
```
`more: true`면 아직 남은 게 있다는 뜻이니 받은 `now`로 한 번 더 호출한다.

### `/token` — 개인 링크 토큰 발급 (원장만)
```jsonc
{ "app": "consult", "auth": { "mode": "admin", "secret": "..." }, "staffId": "S1" }
→ { "ok": true, "token": "..." }
```

### `/roster` — 비공개 원생·교재 배정 문서

모든 레코드는 변경되지 않는 ID가 필요하다. 원생의 담당 범위는 종료되지 않은 현재·예정 structured
수업 task의 `owner`와 `data.staffId`가 일치하는 수업을 `studentId`로 결합해 파생한다. roster 학생의 `teacherIds`는
legacy 문서 호환 필드일 뿐 담당 권한의 정본이 아니다. 교재 배정은 여러 권을 지원하기 위해
행 고유 `id`와 원생을 가리키는 `studentId`를 따로 쓴다. legacy 교재 배정의 `teacherIds`는
입력 문서에 남을 수 있지만 응답에는 포함되지 않는다. `/book-issue`의 legacy 조회·출고 변경은
현재 활성 수업으로 파생한 학생 범위와 해당 교재 배정 행의 `teacherIds`를 모두 만족해야 한다.

```jsonc
// 원장만 전체 문서 교체
{
  "app": "task", "auth": { "mode": "admin", "secret": "..." }, "action": "replace",
  "document": {
    "roster": {
      "updated": "2026-08-10", "baseline": "2026-08", "note": "",
      "students": [{
        "id": "student-001", "name": "홍길동", "grade": "중1",
        "subject": "수학", "subjects": ["수학"],
        "start": "2026-08", "end": "", "reason": ""
      }]
    },
    "bookStudents": [{
      "id": "book-assignment-001", "studentId": "student-001", "name": "홍길동",
      "teacher": "김선생", "bookId": "BK01", "at": "1단원", "perWeek": 2,
      "goal": "1회독", "teacherIds": ["staff-kim"]
    }]
  }
}

// 원장: 전체, 개인 링크: 활성 수업 task에서 owner/data.staffId가 본인인 학생 행만 반환
{ "app": "task", "auth": { "mode": "person", "id": "staff-kim", "token": "..." }, "action": "get" }
→ { "ok": true, "updatedAt": 178..., "roster": { ... }, "bookStudents": [ ... ] }
```

### `/center-chat` — 전 직원 센터 소통·당일 등원 현황

원장·관리 담당·활성 개인 직원이 같은 공용 흐름을 본다. `list`는 KST 오늘 날짜, 현재 재원생의
`id/name/grade`, 오늘의 현재 등원 상태, 최근 메시지와 오늘 등원 이벤트를 합친 최신 100건을
오래된 순서로 반환한다. `items`의 공통 식별자는 `kind`와 `id`이고, 마지막 피드 항목은
`lastItemId`다. 미확인 수는 본인이 쓴 항목을 제외한 메시지와 오늘 등원 이벤트를 함께 센다.

```jsonc
// 목록
{ "app":"task", "auth":{ /* admin | person */ }, "action":"list" }
→ {
  "ok":true, "date":"2026-10-17", "lastItemId":"cpe_example_001",
  "unreadCount":1, "hiddenUnreadCount":0,
  "students":[{ "id":"student-001", "name":"테스트 학생", "grade":"초4" }],
  "presence":[{ "studentId":"student-001", "status":"arrived", "revision":1,
    "updatedAt":179..., "actorId":"staff-a", "actorName":"테스트 선생님" }],
  "items":[
    { "kind":"message", "id":"ccm_example_001", "messageId":"ccm_example_001",
      "messageDate":"2026-10-17", "body":"전달 내용", "actorId":"staff-a",
      "actorName":"테스트 선생님", "createdAt":179... },
    { "kind":"presence", "id":"cpe_example_001", "eventId":"cpe_example_001",
      "studentId":"student-001", "status":"arrived", "revision":1,
      "actorId":"staff-a", "actorName":"테스트 선생님", "createdAt":179... }
  ]
}

// 메시지: client ID와 정규화한 본문이 같으면 멱등 재시도
{ "app":"task", "auth":{ /* admin | person */ }, "action":"send",
  "messageId":"ccm_example_003", "body":"  확인 부탁드립니다.  " }

// 등원 상태: 서버 KST 오늘만, expectedRevision CAS
{ "app":"task", "auth":{ /* admin | person */ }, "action":"presence",
  "eventId":"cpe_example_002", "studentId":"student-001",
  "status":"left", "expectedRevision":1 }

// 현재 화면에서 받은 마지막 피드 항목까지만 읽음 처리
{ "app":"task", "auth":{ /* admin | person */ }, "action":"read",
  "itemId":"cpe_example_002" }
```

메시지 본문은 NFKC 정규화 후 1,000자까지다. 자유 입력이므로 전화번호·검사 결과 같은 민감정보를
넣지 않는다. 상태는 `arrived | left | absent`만 허용한다.
같은 `messageId`·`eventId`에 다른 내용을 재사용하면 409이며, 등원 revision 충돌도 최신
`current`와 함께 409를 반환한다. actor ID·이름·서버 시각·날짜는 클라이언트 입력을 사용하지 않는다.
미확인이 최신 100건의 표시 범위를 넘으면 `hiddenUnreadCount`로 알리고 화면은 자동 읽음 처리하지 않는다.
사용자가 화면의 별도 확인 버튼을 눌렀을 때만 표시 밖의 이전 항목까지 읽은 것으로 처리한다.

### `/book-order` — 보호자 공개 가능한 봉인 주문

새 문자 주문은 generic `/sync`로 지시서를 먼저 만들지 않고 이 API를 사용한다.
`taskId`는 `ord_`로 시작하는 전용 ID이며 클라이언트가 한 번 생성해 재시도할 때 같은 값을 쓴다. 서버는 재원
원생·담당 범위·문자 주문처를 확인한 뒤 canonical task와 identity snapshot을 한
D1 batch로 저장한다. 같은 학생·교재의 미완료 주문은 DB 고유 제약으로 동시에 두 개
생성되지 않으며, 취소나 학생 전달 완료 후에만 다시 주문할 수 있다.

```jsonc
{
  "app": "task", "auth": { /* admin | person */ }, "action": "create",
  "taskId": "ord_01examplestable", "vendorName": "출판사",
  "items": [{ "bookId": "BK01", "title": "교재명", "studentIds": ["student-001"] }]
}
→ { "ok": true, "idempotent": false, "task": { "orderIdentityVersion": 1 /* ... */ } }
```

같은 `taskId`·같은 payload 재시도는 `idempotent:true` 정본 task를 돌려준다.
다른 payload의 ID 재사용은 `ORDER_ID_CONFLICT`, 미완료 중복은
`ORDER_ALREADY_ACTIVE`, 서버 주문처 미설정은 `ORDER_VENDOR_NOT_CONFIGURED`,
문자 2,000바이트를 넘는 단일 주문은 `ORDER_MESSAGE_TOO_LARGE`로 차단한다.
검증 뒤 저장 사이 원생 명단이 바뀌면 부분 원장을 남기지 않고
`ROSTER_REVISION_CONFLICT`로 재시도를 요청한다. 봉인 학생은 취소되거나
아카플로우 등록 완료가 확인될 때까지 이름 변경·삭제·현재월 비활성화를 막는다.

봉인된 주문 취소도 generic LWW가 아니라 공용 발송 lease를 획득하는 전용 action을
사용한다. `reserved`, `dispatching`, `accepted`, `unknown` 발송이 있거나 배치
발송 중이면 `ORDER_CANCEL_SEND_ACTIVE`로 차단한다.

```jsonc
{
  "app": "task", "auth": { /* admin | person */ }, "action": "cancel",
  "taskId": "ord_01examplestable", "expectedUpdatedAt": 178...
}
→ { "ok": true, "idempotent": false, "task": { "deleted": true, "orderCancelledAt": 178... } }
```

### `/book-order-send` — 교재 주문 문자

관리자 발송 기록 조회는 운영 D1 복구 지점 확인 → `101_book_order_cron_runs.sql` →
직원·보호자 Worker → task Pages 순서로 반영한다. 적용 전에는 20시 배치 기록이 없다.


관리자 선택 재발송과 교재명 정정은 `100_book_order_title_corrections.sql` → 직원·보호자 Worker →
task Pages 순서로 반영한다. 화면은 같은 거래처의 주문 ID만 전송하고, 교재명 정정은 이전 제목과
대조한 뒤 원 주문 봉인은 보존하며 정정 제목을 발송 예약과 함께 별도 기록한다.


실제 주문은 수신번호와 문구를 서버가 결정한다. 새 `orderIdentityVersion:1`
주문은 개별 `taskId` 발송을 전원 `ORDER_SCHEDULED_ONLY`로 차단하고 20시
일괄 발송으로만 처리한다. 아래 `taskId` 형식은 배포 전 기존 legacy 주문 호환용이다.

```jsonc
{ "app":"task", "auth":{...}, "taskId":"order-task-id" }
```

본인 샘플은 원장 또는 서버 허용목록의 관리 담당만 요청할 수 있다. 요청에서 번호·문구·주문을
지정할 수 없고 `SOLAPI_TEST_RECIPIENT_PHONE`의 고정 번호로 KST 하루 한 번만 접수된다. 실제 주문
배치와 장부 집계에는 포함되지 않는다. `WB_SEND_MODE=test`, `WB_TEST_RECIPIENT_ID=TEST-SMS-001`,
`WB_ACTUAL_TEST_SEND_APPROVED=true`, `WB_BOOK_ORDER_SAMPLE_ENABLED=true`가 모두 일치해야 하며,
확인 직후 마지막 값을 `false`로 되돌린다.

```jsonc
{ "app":"task", "auth":{...}, "action":"sample" }
```

확정 거절된 예약 주문은 원장 또는 서버 허용목록의 관리 담당만 즉시 재시도할 수 있다. 요청에서
거래처·번호·문구·주문 ID를 지정할 수 없으며, 서버가 현재 장부의 `rejected` 매핑만 다시 읽어
거래처별 한 통으로 묶는다. `accepted`, `unknown`, `reserved`, `dispatching`은 제외하고,
KST 날짜·거래처·주문 집합으로 멱등 처리해 같은 날 반복 요청도 실제 발송은 한 번뿐이다. 재시도,
20시 예약 발송, legacy 개별 발송은 동일한 D1 lease를 사용해 동시에 Solapi를
호출하지 않는다. 20시 배치가 거절되어도 다음 cron은 자동 재발송하지 않고 이 action만
재시도한다. 거래처 문자가 2,000바이트를 넘으면 주문 task 경계로 나누며,
하루 30통 한도 밖의 거절 주문은 기존 `rejected` 매핑을 유지해 다음날 이어서 처리한다.

발송 직후의 Solapi `2000`은 최종 성공이 아니다. Worker는 진행 중인 같은
`provider_message_id`만 10분마다 조회해 `2000`(문자 접수·발송 대기),
`3000`(통신사 전달 중), `4000`(문자 수신 완료)을 구분한다. 숫자 코드는 UI에
직접 노출하지 않으며 `4000` 또는 명시적인 수동 주문 완료만 수령 가능 상태로
본다. 2000이 24시간, 3000이 72시간을 넘으면 자동 재발송하지 않고 결과 확인
필요 상태로 닫는다. 전화로 대신 주문한 장부에는 `MANUAL_PHONE_ORDERED`를
기록하며 상태 조회와 확정 거절 재시도에서 모두 제외한다.

```jsonc
{ "app":"task", "auth":{...}, "action":"retry-rejected" }
```

### `/book-issue` — 학생별 교재 출고·인계

현재 비공개 원생 문서의 교재 배정이 정본이다. 원장·관리 담당은 전체, 개인 링크는 종료되지 않은
현재·예정 수업 task의 `owner`와 `data.staffId`가 본인으로 일치하고 해당 legacy 교재 배정의
assignment-specific `teacherIds`에도 본인이 포함된 건만 조회·변경한다. 응답의 학생
이름·학년은 현재 원생 문서에서 그때 파생하며 출고 원장에는 저장하지 않는다. 관리자 `warnings`에는 삭제된 배정(orphan)이나
stable ID 정체성 불일치가 나오고, 일반 직원에게는 그런 이력을 노출하지 않는다.

```jsonc
// 전체/담당 배정과 상태 조회. 아직 시작하지 않은 배정은 status:none, revision:0
{ "app":"task", "auth":{...}, "action":"list" }
→ { "ok":true, "issues":[{
  "assignmentId":"book-assignment-001", "studentId":"student-001",
  "studentName":"홍길동", "grade":"중1", "bookId":"BK01",
  "status":"none", "cycle":0, "revision":0,
  "preparedAt":null, "issuedAt":null, "handedAt":null,
  "cancelledAt":null, "cancelReason":"", "reissueReason":"", "history":[]
}], "warnings":[] }

// CAS 상태 변경. next가 정식 필드이며 event/expectedRevision은 전환기 호환 별칭이다.
{ "app":"task", "auth":{...}, "action":"transition",
  "assignmentId":"book-assignment-001", "next":"prepared", "revision":0 }
→ { "ok":true, "idempotent":false, "issue":{ "status":"prepared", "revision":1, ... } }
```

허용 전이는 `none → prepared|issued`, `prepared → issued|cancelled`,
`issued → handed|cancelled`, `handed|cancelled → reissue(새 cycle의 prepared)`이다.
`cancelled`와 `reissue`에는 300자 이내 `reason`이 필수다. 성공한 요청을 같은 이전 revision으로
즉시 다시 보내면 `idempotent:true`, 다른 변경과 충돌하면 최신 `current`와 함께 409를 반환한다.

### `/transport` — 차량 노선·승하차 현황

원장·관리 담당은 전체, 개인 링크는 본인이 운전 담당인 노선만 조회한다. 개인 링크의 상태 변경은
KST 오늘 본인 노선으로 제한된다. 전체 관리 권한은 오늘 기준 ±31일 이내 상태를 처리하며, 별도
`unresolved` 목록에 잡힌 과거 미하차 기록은 날짜 제한 없이 사유를 남겨 초기화할 수 있다.

```jsonc
// 날짜별 조회. row가 없으면 scheduled/revision 0
{ "app":"task", "auth":{...}, "action":"list", "date":"2026-08-11" }
→ { "ok":true, "config":{"vehicles":[],"drivers":[],"routes":[]},
    "routes":[], "states":[], "unresolved":[], "revision":0, "warnings":[], "summary":{...} }

// 전체 관리 권한만 설정 교체. revision은 list/replace 응답의 설정 revision
{ "app":"task", "auth":{...}, "action":"replace", "revision":0,
  "config":{"vehicles":[{"id":"van-1","name":"1호차","plate":"12가3456","capacity":12}],
    "routes":[{"id":"route-1","name":"월수금 귀가","direction":"dropoff",
      "vehicleId":"van-1","driverId":"staff-kim","days":[1,3,5],"startTime":"19:00",
      "stops":[{"id":"stop-1","name":"중앙공원","time":"19:15","studentIds":["student-1"]}],
      "active":true}]}}

// CAS 상태 변경
{ "app":"task", "auth":{...}, "action":"state", "date":"2026-08-11",
  "routeId":"route-1", "studentId":"student-1", "next":"boarded", "revision":0,
  "notifyGuardian":true }

// stable studentId별 차량 통화·승하차 알림 동의(전체 관리 권한만)
{ "app":"task", "auth":{...}, "action":"guardian_get", "studentId":"student-1" }
{ "app":"task", "auth":{...}, "action":"guardian_set", "studentId":"student-1",
  "phone":"01012345678", "confirmNewIdentity":true,
  "callAllowed":true, "boardedConsent":true, "droppedConsent":true,
  "expectedContactUpdatedAt":0, "expectedConsentUpdatedAt":0 }
```

허용 전이는 `scheduled → boarded|absent`, `boarded → dropped`이다. 전체 관리 권한만 `next:"scheduled"`와
필수 `reason`으로 초기화할 수 있다. 같은 이전 revision의 중복 클릭은 409로 차단된다. 관리자
조회에는 설정에서 누락됐더라도 `boarded`인 기록을 숨기지 않고 `ORPHAN_BOARDED` 경고로 반환한다.

기사 개인 링크(관리 담당 기사 포함)는 KST 오늘 본인 배정 노선에서만, 별도 `callAllowed` 동의가
현재 보호자 번호 identity와 일치하는 학생의 번호를 받을 수 있다. 관리자·다른 노선·과거/미래에는
번호를 응답하지 않는다. 승차/하차 상태 저장 뒤 각각 승인된 고정 Solapi ATA 템플릿으로 알림을
시도하며 SMS 대체는 끈다. 기존 화면이 `notifyGuardian`을 생략해도 기본 발송을 시도하고,
명시적 `false`만 보내지 않는다. 연락처·해당 이벤트 동의·전용 gate·승인 템플릿이 없으면 provider를
호출하지 않고 차단 결과를 남긴다. `accepted`/`unknown`/확정 `rejected` 원장은 같은 날짜·노선·학생·
상태 revision에서 재발송하지 않는다. 상태 저장과 외부 호출은 한 DB transaction으로 묶지 않으며,
공급자 호출 전에 append-only 예약을 만들어 exactly-once를 보장한다. 알림 변수는 `학생명`, `운행일`,
`확인시각`, `노선명`, `확인지점`뿐이고 기사 정보·주소는 포함하지 않는다.

운영 배포는 `029_transport_notifications.sql` D1 migration을 먼저 적용한 뒤 Worker를 배포한다.
실발송 전 `WB_TRANSPORT_NOTIFY_ENABLED=true`와 탑승/하차 승인 템플릿 ID를 별도로 등록해야 한다.

### `/makeup` — 전 학생 공통 보강 원장

결석 출결 한 건에서 보강 검토를 만들고 `review_pending → reviewed → awaiting_parent →
confirmed → completed`로 관리한다. 모든 변경은 `revision` CAS이며, 같은 학생의 정규 수업·
확정·완료 보강과 시간이 겹치는지 서버에서 다시 검사한다. 한 선생님이 다른 학생의 정규 수업이나
보강을 동시에 담당하는 것은 허용한다. 담당 선생님은 자기 학생의 검토 요청과 자기 담당
보강 완료만 할 수 있고, 원장·허용된 관리 담당만 검토·일정 제안·확정·취소를 할 수 있다.

```jsonc
{ "app":"task", "auth":{...}, "action":"create_from_absence",
  "sourceTaskId":"lesson-1", "sourceDate":"2026-08-11" }
{ "app":"task", "auth":{...}, "action":"propose", "caseId":"mu_...",
  "revision":2, "date":"2026-08-14", "startTime":"18:00",
  "endTime":"18:50", "staffId":"staff-1" }
```

결석 즉시 보호자에게 자동 발송하지 않는다. 관리자가 보강 가능 여부와 일정을 확인한 이후에만
`notificationNeeded` 이벤트가 생성된다. 보호자 웹앱의 동일 revision 거절 응답이 있으면 확정을
차단한다.

### `/session-pack` — 지정 학생·수업의 횟수권

월제 수업은 행이 없고, 횟수제 학생·수업만 `create`로 등록한다. 잔여 횟수는 append-only 사용
원장의 합계로 계산하며 과거 행을 수정하지 않는다. 기본 정책은 출석·지각·당일취소·무단결석을
1회 차감하고, 사전 인정 결석·학원 취소는 차감하지 않으며 실제 보강 완료 때 한 번만 차감한다.

```jsonc
{ "app":"task", "auth":{...}, "action":"create", "studentId":"student-1",
  "lessonTaskId":"lesson-1", "totalSessions":8,
  "validFrom":"2026-08-01", "expiresOn":"2026-08-31" }
{ "app":"task", "auth":{...}, "action":"record", "packId":"sp_...",
  "revision":1, "sourceType":"regular", "sourceKey":"check-..." }
```

같은 정규 출결·보강 consumption group은 두 번 차감되지 않고, 수동 증감은 사유가 있는 별도
조정 행으로만 남는다.

### `/parent-portal` — 보호자 전용 웹앱

원장·관리 담당이 stable 학생 ID별 웹앱 동의를 별도로 저장하고 1회용 초대코드를 발급한다. 공개 범위
v2는 확정 수업·오늘 출결/수업 기록 진행·차량 확인·보강·회차·피드백을 포함한다. v3는 내부 메모와
분리된 공개 숙제·준비물과 정형 보호자 요청을 추가하고, v4는 학원 공지와 교재 준비·인계 상태를 추가한다.
기존 v1~v3 동의는 자동 승계하지 않고 관리자
화면에서 다시 확인하되, 이미 연결된 세션은 기존 동의 범위 안에서 계속 읽을 수 있다. 코드는
교환 즉시 폐기되며 서버에는 해시만 저장된다. 보호자 세션은 한 학생만 볼 수 있고, 확정 시간표·보강
제안/확정·횟수 잔여·이미 접수된 피드백의 안전한 요약만 반환한다.

```jsonc
// 관리자
{ "app":"task", "auth":{...}, "action":"access_set",
  "studentId":"student-1", "enabled":true, "scopeVersion":4, "expectedUpdatedAt":0 }
{ "app":"task", "auth":{...}, "action":"invite", "studentId":"student-1" }

// 담당 선생님: 서버 KST 오늘의 확정·현재 담당 수업만 공개한다.
{ "app":"task", "auth":{...}, "action":"publication_list", "lessonDate":"2026-08-17" }
{ "app":"task", "auth":{...}, "action":"publication_set", "taskId":"lesson-1",
  "lessonDate":"2026-08-17", "publicHomework":"2쪽 풀기", "publicReadiness":"연필",
  "published":true, "expectedRevision":0 }

// 원장·관리 담당: 보호자 요청함 조회와 CAS 처리.
{ "app":"task", "auth":{...}, "action":"request_list", "status":"open" }
{ "app":"task", "auth":{...}, "action":"request_resolve", "requestId":"grq_...",
  "resolution":"resolved", "expectedRevision":1 }

// 원장·관리 담당: 공지 초안 저장 뒤 revision CAS로 게시한다.
{ "app":"task", "auth":{...}, "action":"announcement_save", "announcementId":"notice-...",
  "expectedRevision":0, "title":"운영 안내", "body":"준비 안내", "publishDate":"2026-08-17",
  "expiresDate":"2026-08-24", "targetType":"students", "studentIds":["student-1"] }
{ "app":"task", "auth":{...}, "action":"announcement_publish",
  "announcementId":"notice-...", "expectedRevision":1 }

// Worker origin의 보호자 웹앱: /#code=<1회용 코드>를 즉시 지운 뒤 교환한다.
// exchange 응답은 HttpOnly·Secure·SameSite=Strict 쿠키를 설정한다.
{ "app":"task", "action":"exchange", "code":"..." }
{ "app":"task", "action":"view" }
{ "app":"task", "action":"respond",
  "caseId":"mu_...", "revision":3, "response":"accept" }
{ "app":"task", "action":"submit_request",
  "requestType":"consultation", "clientRequestId":"req_20260817_a1b2c3d4" }
```

보호자 앱 정적 파일과 API는 같은 Worker origin에서 제공하고, 직원 GitHub Pages와 origin을
분리한다. 초대·세션 원문, 전화번호, 내부 메모는 응답이나 장부에 저장하지 않으며 세션 토큰은
자바스크립트나 localStorage에 노출하지 않는다. 오프라인 캐시는 사용하지 않고, 웹앱 동의나
보호자 연락처 연결이 바뀌면 기존 코드·세션을 즉시 무효화한다.
보호자 요청 종류는 `consultation`, `schedule_check`, `info_correction`뿐이며 학생 ID는 세션에서만
결정한다. 자유문구·전화번호·주소·첨부는 받지 않는다. 같은 종류의 open 요청은 하나로 합치고 학생별
24시간 5건으로 제한한다. 공개 숙제·준비물은 현재 assignment의 최근 14일 최신 1건만 보인다.
교재 상태는 현재 원생 명단의 학생 identity snapshot과 일치하는 배정·인계 원장만 공개한다. 과거 주문
task에는 불변 학생 identity snapshot이 없으므로 보호자 화면에 추정해 표시하지 않는다. 공지는 게시 당시
대상 학생 identity를 저장하고 게시 직전과 보호자 조회 때 현재 재원 명단을 다시 확인한다.

### `/consult-guardian` — consult 보호자 학습 리포트

원장 전체 권한만 학생별 공유 동의를 켜고 24시간 1회용 초대 링크를 만들 수 있다. 대표·관리자
계정은 공유 대상에서 제외한다. 공개 화면은 Worker와 exact same-origin에서만 동작하며
`__Host-wb_consult_guardian` HttpOnly·Secure·SameSite=Strict 쿠키를 사용한다. 세션은 90일,
학생별 최근 3대까지만 유지한다.

```jsonc
// 원장 Pages
{ "app":"consult", "auth":{...}, "action":"access_list" }
{ "app":"consult", "auth":{...}, "action":"access_set", "staffId":"student-1",
  "enabled":true, "consentConfirmed":true, "expectedUpdatedAt":0 }
{ "app":"consult", "auth":{...}, "action":"invite", "staffId":"student-1" }
{ "app":"consult", "auth":{...}, "action":"preview", "staffId":"student-1" }

// 같은 Worker origin의 /consult-guardian/ 정적 화면
{ "app":"consult", "action":"exchange", "code":"..." }
{ "app":"consult", "action":"view" }
{ "app":"consult", "action":"ack", "reportId":"cgr_...", "reportRevision":2 }
{ "app":"consult", "action":"logout" }
```

보호자에게는 학생별·기간별 최신 `admin` 발행 리포트만 반환하며 최신 revision이 철회 상태면
그 기간은 숨긴다. 학생 ID, 내부 task ID·origin, URL·설정, 인증사진·질문 원문은 DTO에서 제외한다.
과목·수행·공부시간·학생 회고·원장 피드백·다음 집중 목표만 길이 제한과 URL 제거 후 공개한다.
확인 기록은 현재 공개 중인 정확한 리포트 revision에만 멱등 저장한다. 공유 해제, 학생 이름·역할·
활성 identity 변경, 공개 scope 상향은 기존 코드·세션을 폐기하며 새 동의를 요구한다.

### `/student-portal` — 학생 전용 최소권한 앱

학생 앱은 보호자 앱과 다른 Worker origin과 `__Host-wb_student_session` 쿠키를 사용한다. 관리자 화면에서
현재 보호자 연락처를 먼저 저장한 뒤, 보호자에게 공개 범위를 안내하고 별도 동의를 확인해야 access를
활성화할 수 있다. access·초대코드·세션에는 현재 stable 학생 identity와 보호자 identity, 동의 scope,
동의 시각을 함께 봉인한다. 학생 이름이나 보호자 연락처가 바뀌면 기존 코드와 세션을 즉시 폐기한다.
외부학습 이동은 scope v2, 오늘 할 일 자기 체크는 scope v3다. 기존 v1 세션은 종전 읽기 정보만,
v2 세션은 외부학습 링크까지 유지하며 자기 체크 필드와 쓰기 capability는 받지 않는다. v3는 보호자에게
학생 선택과 담당 선생님 확인 범위를 다시 안내·확인한 뒤에만 저장하고, 기존 코드·세션을 폐기해 새
초대 링크로 연결한다. 기존 `effective_scope_version IN (1,2)` 열은 재작성하지 않고 v3 자기 체크 동의
비트와 확인 시각을 별도로 봉인한다.

```jsonc
// 직원·보호자 Worker의 원장·관리 담당 인증 경로
{ "app":"task", "auth":{...}, "action":"access_set", "studentId":"student-1",
  "enabled":true, "consentConfirmed":true, "scopeVersion":3, "expectedUpdatedAt":0 }
{ "app":"task", "auth":{...}, "action":"invite", "studentId":"student-1" }
{ "app":"task", "auth":{...}, "action":"preview", "studentId":"student-1" }
{ "app":"task", "auth":{...}, "action":"self_check_list", "lessonDate":"YYYY-MM-DD" }
{ "app":"task", "auth":{...}, "action":"self_check_confirm",
  "activityId":"glp_...", "expectedRevision":1 }

// 별도 학생 Worker의 exact same-origin 경로
{ "app":"task", "action":"exchange", "code":"..." }
{ "app":"task", "action":"view" }
{ "app":"task", "action":"self_check_set", "activityId":"glp_...", "publicationRevision":1,
  "response":"completed", "expectedRevision":0 }
{ "app":"task", "action":"logout" }
```

학생 화면에는 오늘 수업·출결·5단계 진행, 오늘 차량의 방향·예정 시각·안전 상태, 주간 시간표,
최근 14일 중 선생님이 `학생 앱에도 공개`를 명시한 숙제·준비물 기록, identity가 검증된 배정 교재 상태만 표시한다.
보호자 연락처·주소·정류장·기사 정보·내부 메모·보호자 요청·보강·회차·공지·수업 피드백·교재 주문
상태는 반환하지 않는다. 기존 보호자 공개 숙제는 `student_visible=0`으로 유지되어 자동 승계되지 않는다.
외부 서비스 URL도 API DTO에 넣지 않고, scope v2 세션과 관리자 미리보기에만
`capabilities.externalLearning=true`를 반환한다. 정적 학생 화면은 이 boolean이 true일 때만 사전에 검토한
공식 학습 링크를 표시한다.
scope v3의 자기 체크는 KST 오늘의 `published + student_visible=1` 공개 수업에만 붙는다. 학생 ID는
세션에서만 결정하고 입력값은 `completed` 또는 `help_needed`뿐이다. 학생 선택은 업무지시서의 출결이나
5단계 체크를 바꾸지 않으며, 담당 선생님의 개인 인증으로 확인하기 전에는 최종 완료가 아니다. 관리
담당도 자신의 수업만 확인할 수 있고 원장 비밀키는 담당자 흉내 내기에 사용할 수 없다. 학생 변경은
24시간 30회로 제한하며 current 행은 CAS, 이력은 UPDATE/DELETE 불가 event로 보존한다. 공개 내용이
수정·철회되면 이전 선택은 표시·확인할 수 없고 현재 공개 revision에 다시 선택해야 한다.
같은 공개 revision에서 담당자가 확인한 `completed`는 최종 상태라 학생이 되돌릴 수 없다. 확인된
`help_needed`는 학생이 `completed`로 바꿀 수 있지만 다시 담당 확인 대기가 된다.
학생 앱 정적 파일은 `student/`, 전용 Worker 설정은 `sync/wrangler.student.toml`에 있다. 한 학생 기기에
다른 초대코드를 연결하려면 먼저 로그아웃해야 하며, 유효 세션이 있으면 코드를 소비하지 않고 409로 막는다.

### `/guardian-ops-send` — 보강·회차 운영 알림톡

원장·허용된 관리 담당 전용이다. `consent_set`으로 기존 수업 피드백 알림톡과 별개의
`makeup`·`session` 동의를 학생별 저장하고, `preview`로 서버 정본 변수와 차단 사유를 확인한 뒤
`send`한다. 요청에서 전화번호·수신자·본문을 지정할 수 없다.

```jsonc
{ "app":"task", "auth":{...}, "action":"consent_set",
  "studentId":"student-1", "scope":"makeup", "consent":true, "expectedUpdatedAt":0 }
{ "app":"task", "auth":{...}, "action":"preview",
  "eventType":"makeup_proposal", "sourceId":"mu_...", "revision":3 }
{ "app":"task", "auth":{...}, "action":"send",
  "eventType":"session_balance", "sourceId":"sp_...", "revision":5 }
```

지원 이벤트는 `makeup_proposal`, `makeup_confirmed`, `makeup_cancelled`, `session_balance`다.
서버가 현재 명단·보호자 연락처·별도 동의·원 수업/보강/회차 revision을 다시 대조한다. ATA만
사용하고 SMS 대체 발송을 끈다. accepted는 접수로만 표시하고, unknown/dispatching은 공급자 확인
전 재발송하지 않으며, 확정 rejected만 새 attempt로 재시도한다.
보호자 앱의 공개 기준 주소는 비밀값이 아니므로 `wrangler.toml`의
`WB_PARENT_PORTAL_BASE_URL`에 query/hash 없는 Worker origin 루트로 고정한다.

### `/onboarding-patch` — 신규 학생 30일 관리 CAS 저장

기존 `checks`의 `__onboarding__<studentId>|all` 행을 그대로 쓰되, 원장·관리 담당의 동시 수정이
서로 덮이지 않도록 현재 `updatedAt`을 조건으로 한 필드만 갱신한다. 지원 작업은 `create`, `item`,
`package`, `classroom`, `date`, `cancel`, `restore`이며 서버가 stable 학생 ID·재원 기간·항목
목록·시각·처리자를 검증한다. 충돌하면 409와 최신 `current`를 반환하므로 화면이 최신 상태를
반영한 뒤 사용자가 다시 시도한다. 이 경로를 한 번 거친 `casVersion:1` 행은 예전 generic
`/sync` LWW 요청으로 덮어쓸 수 없다.

### `/search` — 강좌명으로 강좌 페이지 찾기 (네이버 웹문서 검색)
```jsonc
{ "app":"consult", "auth":{...}, "q":"현우진 뉴런", "platform":"메가스터디" }
→ { "ok":true, "items":[{ "title":"...", "url":"https://...", "desc":"..." }] }
```
`platform`을 주면 그 도메인 결과만 남기고, 강좌 상세 페이지로 보이는 주소를 위로 정렬한다.

### `/curriculum` — 강좌 주소에서 목차 추출
```jsonc
{ "app":"consult", "auth":{...}, "url":"https://..." }
→ { "ok":true, "text":"1강. 개념 52:10\n...", "count":59 }
→ 못 읽으면 { "ok":true, "text":"", "count":0, "hint":"..." }
```
사이트별 선택자가 아니라 "회차 번호 + 시간 표기" 패턴으로 표를 훑는다.
euc-kr 페이지도 인코딩을 판별해 읽는다. 자바스크립트로 목록을 그리는 페이지는
서버에서 못 잡으므로 붙여넣기로 안내한다. 내부망·비HTTP 주소는 거부한다(SSRF 방어).

### `/revoke` — 토큰 해지 (원장만)
```jsonc
{ "app": "consult", "auth": { "mode":"admin", "secret":"..." }, "token": "..." }
```

## 설계 메모

### consult 문화상품권 교환 잠금

`061_consult_reward_processing_guard.sql` → Worker → consult Pages 순서로 배포한다.
교환이 `processing`인 학생은 완료 또는 취소 전까지 삭제하거나 대표·관리자로 전환할 수 없다.
Worker의 사전 검사와 D1 트리거를 함께 사용해 교환 선점과 학생 변경이 동시에 일어나는 경우도
`REWARD_PROCESSING_LOCK`으로 원자적으로 차단한다.

### 당일 남은 수업 인계

`060_lesson_handoffs.sql` + `091_simple_lesson_handoffs.sql` → 직원·보호자 Worker → task Pages 순서로 배포한다.
새 원장과 이벤트 테이블만 추가하며 기존 수업, 정규 담당, 출결, 회차권, 실제 방문 행을
마이그레이션에서 변경하지 않는다. 배포 전 운영 D1 전체 SQL을 저장소 밖의 접근 제한된
백업 디렉터리에 내보내고, 임시 SQLite 복원 및 신규 마이그레이션 적용 후 기존 핵심 건수와
외래키 무결성을 확인한다. 학생 전용 Worker나 외부 메시지 설정은 이번 변경의 대상이 아니다.

`POST /lesson-handoff`는 `list`, `create`, `accept`, `save`, `complete`, `cancel`을 지원한다.
요청마다 `dataGeneration`을 확인한다. 새 화면의 `simple:true` 등록은 오늘 또는 미래 날짜를
허용하며 바로 accepted로 저장한다. 기본 전체 수업, 선택적으로 중간부터 시작 시각을 받는다.
시수 입력·별도 수락·완료 버튼은 없다. 출결·메모 수정과 피드백 권한은 수업 당일 23:50 전까지만
허용한다. 인계는 원 수업 ID, stable studentId, 예정일, 실제 기록일, 확정 시간대에 결합한다.
서버가 확정 시간대의 시수를 확인하고 진행 시수와 남은 시수의 합이 일치하는지 검사한다.
시수는 분 단위 수업 시간으로 환산하지 않는다. 같은 원 수업·예정일에는 취소되지 않은
인계가 하나만 존재한다. 요청자는 원 담당자 또는 관리자이며 수락·메모·완료는 수신자 또는
관리자만 처리한다. 취소 사유와 각 변경은 삭제되지 않는 이벤트로 남긴다.

구형 인계만 원 담당자의 출석·지각 저장을 먼저 요구한다. 새 인계는 미입력 상태에서도 예약한다.
출결 체크나 회차권을 복제하지 않는다. 새 인계의 save는 수신자·관리자만 해당 날짜의 출결과
메모를 원 수업 check에 CAS로 함께 저장한다. 원 메모를 보존하고 후반 메모를 합치며 재저장 시 중복하지 않는다.
기존 `taskId|실제 기록일` 출결과 23:50 차감 규칙이 그대로 적용된다. 원 담당자의 메모는
인계 당시 원문을 보존하고 수신자의 메모는 별도 필드에 저장하여 서로 덮어쓰지 않는다.
수신자에게는 인계된 당일 수업의 최소 정보만 반환하고 정규 수업 수정·학생 전체 조회·
다른 수업의 보호자 발송 권한은 추가하지 않는다. 새 인계의 해당 수업·당일 출석/지각 기록에만
피드백 작성·다듬기·발송을 허용한다. 원 수업의 기존 발송 키를 사용하여 이중 발송을 방지한다.
인계 정보는 generic `/sync` 업로드 대상이 아니다. 취소되거나 담당자·시간대가 바뀐 인계는 권한이 닫힌다.

실제 방문은 선생님 교체 시 하원·재등원하지 않는다. 인계에 연결된 정확한 방문에 한해
수락한 수신자도 `/weekend-visit check_out`을 사용할 수 있다. 하원은 당일 자정 전까지
허용하며, 다른 방문 생성·시간 수정·취소 권한은 주지 않는다. 실제 저장 직전에도 수업
정체성, 인계 revision·상태·수신자, 데이터 세대를 SQL로 대조하여 취소·담당자 변경과의
경합에서 방문이나 감사 이벤트가 부분 저장되지 않게 한다.

- **충돌 처리**는 `updated_at`(클라이언트 시각) 기준 last-write-wins. 늦게 도착한 옛 기록이 최신을 덮지 않도록 `ON CONFLICT ... WHERE excluded.updated_at > 기존.updated_at` 으로 막는다.
- **델타 기준은 `srv_at`(서버 시각)** 을 따로 둔다. 기기 시계가 틀어져도 빠지는 행이 생기지 않는다.
- **개인 접속의 쓰기 범위**도 서버에서 검사한다. 클라이언트가 남의 `owner`를 붙여 보내도 저장되지 않는다.
- `ALLOW_ORIGIN`을 비우면 모든 출처를 허용하므로 운영에서는 반드시 채운다.

## 검증

저장소 뿌리의 공통 입구가 `*.test.mjs`·`*.test.cjs`를 찾아 실행한다.

```bash
node scripts/check.mjs --only sync
node scripts/check.mjs --only task
node scripts/check.mjs --only consult
node scripts/check.mjs
```

sync 테스트는 인증·출처·델타·앱/소유자 격리·개인 토큰·수업/교재/포털 계약 등을 검증한다.
개별 파일은 `node sync/<이름>.test.mjs`로 실행한다. PR 전에는 전체 검사를 통과시키며,
실제 운영 DB의 마이그레이션 적용·쿠키·기기 연결·발송은 테스트와 구분해 배포 절차대로 확인한다.
