-- WB 동기화 백엔드 (Cloudflare D1)

-- 연락처와 짧은 PIN 검증정보는 generic staff sync에 절대 포함하지 않는다.
CREATE TABLE IF NOT EXISTS staff_private_profiles (
  app TEXT NOT NULL CHECK (app='task'),
  staff_id TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  login_enabled INTEGER NOT NULL DEFAULT 0 CHECK (login_enabled IN (0,1)),
  pin_salt TEXT NOT NULL DEFAULT '',
  pin_hash TEXT NOT NULL DEFAULT '',
  pin_iterations INTEGER NOT NULL DEFAULT 100000,
  credential_revision INTEGER NOT NULL DEFAULT 1,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  attempt_revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(app,staff_id)
);
CREATE TABLE IF NOT EXISTS staff_work_sessions (
  app TEXT NOT NULL CHECK (app='task'),
  token_hash TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  work_date TEXT NOT NULL,
  credential_revision INTEGER NOT NULL,
  data_generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  PRIMARY KEY(app,token_hash)
);
CREATE INDEX IF NOT EXISTS idx_staff_work_sessions_staff_day
  ON staff_work_sessions(app,staff_id,work_date,revoked);

-- 선생님 태블릿에서 관리 담당자가 점검할 때만 쓰는 짧은 관리자 세션.
-- 개인 링크 토큰·직원 PIN과 분리하고 원문 토큰은 저장하지 않는다.
CREATE TABLE IF NOT EXISTS manager_inspection_sessions (
  app TEXT NOT NULL CHECK (app='task'),
  token_hash TEXT NOT NULL,
  manager_staff_id TEXT NOT NULL,
  source_staff_id TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  PRIMARY KEY(app,token_hash)
);
CREATE INDEX IF NOT EXISTS idx_manager_inspection_sessions_device
  ON manager_inspection_sessions(app,device_hash,revoked,expires_at);

CREATE TABLE IF NOT EXISTS manager_inspection_attempts (
  app TEXT NOT NULL CHECK (app='task'),
  device_hash TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  attempt_revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(app,device_hash)
);

--
-- 설계 원칙
--  1) 학생·직원별로 분할한다. 한 사람이 자기 데이터를 저장할 때 남의 데이터를 건드리지 않는다.
--     (기존 Apps Script는 매번 전체 상태를 통째로 주고받아 30명 부근에서 무너졌다)
--  2) 델타 동기화. srv_at(서버 시각) 이후 바뀐 행만 주고받는다.
--  3) 충돌은 updated_at(클라이언트 시각) 기준 last-write-wins.
--     서버가 srv_at을 따로 찍는 이유는 기기 시계가 틀어져도 델타 기준이 흔들리지 않게 하기 위함이다.

CREATE TABLE IF NOT EXISTS staff (
  app        TEXT    NOT NULL,          -- 'task' | 'consult'
  id         TEXT    NOT NULL,
  owner      TEXT,                      -- 본인 id. 조회 규칙을 세 테이블에서 동일하게 쓰기 위함
  data       TEXT    NOT NULL,          -- JSON 원본
  updated_at INTEGER NOT NULL,          -- 클라이언트 시각 (충돌 판정)
  srv_at     INTEGER NOT NULL,          -- 서버 시각 (델타 기준)
  PRIMARY KEY (app, id)
);
CREATE INDEX IF NOT EXISTS idx_staff_srv   ON staff(app, srv_at);
CREATE INDEX IF NOT EXISTS idx_staff_owner ON staff(app, owner, srv_at);

CREATE TABLE IF NOT EXISTS tasks (
  app        TEXT    NOT NULL,
  id         TEXT    NOT NULL,
  owner      TEXT,                      -- 담당 staffId
  data       TEXT    NOT NULL,
  updated_at INTEGER NOT NULL,
  srv_at     INTEGER NOT NULL,
  PRIMARY KEY (app, id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_srv   ON tasks(app, srv_at);
CREATE INDEX IF NOT EXISTS idx_tasks_owner ON tasks(app, owner, srv_at);

CREATE TABLE IF NOT EXISTS checks (
  app        TEXT    NOT NULL,
  k          TEXT    NOT NULL,          -- 'taskId|date' 또는 '__st__staffId|date' 등
  owner      TEXT,                      -- 이 기록이 누구 것인지 (분할 키)
  data       TEXT    NOT NULL,
  updated_at INTEGER NOT NULL,
  srv_at     INTEGER NOT NULL,
  PRIMARY KEY (app, k)
);
CREATE INDEX IF NOT EXISTS idx_checks_srv   ON checks(app, srv_at);
CREATE INDEX IF NOT EXISTS idx_checks_owner ON checks(app, owner, srv_at);

-- 개인 링크 토큰. 링크마다 다른 토큰을 줘서, 링크 하나가 새어도 그 사람 것만 열린다.
-- (기존 구조는 모든 개인 링크에 전체 접근 비밀키가 들어 있었다)
CREATE TABLE IF NOT EXISTS tokens (
  app        TEXT    NOT NULL,
  token      TEXT    NOT NULL,
  staff_id   TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  revoked    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app, token)
);
CREATE INDEX IF NOT EXISTS idx_tokens_staff ON tokens(app, staff_id);

-- consult 원장 로그인 계정. 비밀번호 원문은 저장하지 않는다.
CREATE TABLE IF NOT EXISTS admin_accounts (
  app                 TEXT    NOT NULL PRIMARY KEY CHECK (app = 'consult'),
  login_id            TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_salt       TEXT    NOT NULL,
  password_hash       TEXT    NOT NULL,
  password_iterations INTEGER NOT NULL,
  failed_attempts     INTEGER NOT NULL DEFAULT 0,
  locked_until        INTEGER NOT NULL DEFAULT 0,
  updated_at          INTEGER NOT NULL
);

-- consult 관리 선생님별 로그인 계정. 원장 계정과 권한·기기 토큰을 분리한다.
CREATE TABLE IF NOT EXISTS consult_manager_accounts (
  account_id          TEXT    NOT NULL PRIMARY KEY,
  login_id            TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  display_name        TEXT    NOT NULL,
  password_salt       TEXT    NOT NULL,
  password_hash       TEXT    NOT NULL,
  password_iterations INTEGER NOT NULL,
  failed_attempts     INTEGER NOT NULL DEFAULT 0,
  locked_until        INTEGER NOT NULL DEFAULT 0,
  active              INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  last_login_at       INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_consult_manager_accounts_active
  ON consult_manager_accounts(active, display_name, login_id);

-- 개인 링크에는 장기 bearer 대신 짧게 유효한 1회용 code만 넣는다.
CREATE TABLE IF NOT EXISTS bootstrap_codes (
  app         TEXT    NOT NULL,
  code_hash   TEXT    NOT NULL,
  staff_id    TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  consumed_at INTEGER,
  revoked     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app, code_hash)
);
CREATE INDEX IF NOT EXISTS idx_bootstrap_staff
  ON bootstrap_codes(app, staff_id, revoked, expires_at);

-- 학생 체계 초기화 세대. 다른 세대의 generic sync 쓰기는 적용 전에 거절한다.
CREATE TABLE IF NOT EXISTS app_data_generations (
  app TEXT PRIMARY KEY CHECK (app IN ('task', 'consult')),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO app_data_generations(app, generation, updated_at) VALUES
  ('task', 0, 0),
  ('consult', 0, 0);

-- 물리 삭제된 task가 오래 열린 태블릿 캐시에서 다시 살아나지 않게 한다.
-- 학생 정보·수업 내용은 저장하지 않고, 캐시 정리에 필요한 taskId와 예전 담당자만 남긴다.
CREATE TABLE IF NOT EXISTS task_revocations (
  revocation_seq  INTEGER PRIMARY KEY AUTOINCREMENT,
  app             TEXT    NOT NULL CHECK (app = 'task'),
  data_generation INTEGER NOT NULL CHECK (data_generation >= 0),
  task_id         TEXT    NOT NULL CHECK (
    length(task_id) BETWEEN 1 AND 128 AND task_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  former_owner    TEXT    NOT NULL CHECK (
    former_owner = '' OR (
      length(former_owner) BETWEEN 1 AND 128 AND former_owner NOT GLOB '*[^A-Za-z0-9_-]*'
    )
  ),
  revoked_at      INTEGER NOT NULL CHECK (revoked_at > 0),
  UNIQUE (app, data_generation, task_id, former_owner)
);

CREATE INDEX IF NOT EXISTS idx_task_revocations_generation_seq
  ON task_revocations(app, data_generation, revocation_seq);

CREATE INDEX IF NOT EXISTS idx_task_revocations_owner_seq
  ON task_revocations(app, data_generation, former_owner, revocation_seq);

CREATE TRIGGER IF NOT EXISTS trg_task_revocations_no_update
BEFORE UPDATE ON task_revocations
BEGIN
  SELECT RAISE(ABORT, 'TASK_REVOCATION_APPEND_ONLY');
END;

-- 완료한 수업을 별도 결석 보강에 연결한 이력. 출결·회차 원장은 재기록하지 않는다.
CREATE TABLE IF NOT EXISTS makeup_completion_links (
  app TEXT NOT NULL CHECK (app='task'),
  pending_case_id TEXT NOT NULL,
  completed_case_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (app,pending_case_id),
  UNIQUE (app,completed_case_id)
);
CREATE INDEX IF NOT EXISTS idx_makeup_completion_links_student
  ON makeup_completion_links(app,student_id,created_at);

CREATE TRIGGER IF NOT EXISTS trg_task_revocations_no_delete
BEFORE DELETE ON task_revocations
BEGIN
  SELECT RAISE(ABORT, 'TASK_REVOCATION_APPEND_ONLY');
END;

-- task 물리 삭제와 표식 생성은 하나의 SQLite transaction에서 같이 성립한다.
CREATE TRIGGER IF NOT EXISTS trg_tasks_capture_revocation_delete
AFTER DELETE ON tasks
WHEN OLD.app = 'task'
BEGIN
  INSERT INTO task_revocations(app, data_generation, task_id, former_owner, revoked_at)
  SELECT OLD.app, generation, OLD.id, COALESCE(OLD.owner, ''),
    max(OLD.updated_at, OLD.srv_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  FROM app_data_generations
  WHERE app = OLD.app
  ON CONFLICT(app, data_generation, task_id, former_owner) DO NOTHING;
END;

-- 구형 브라우저가 삭제 전 task/check를 다시 올려도 해당 행만 무시한다.
CREATE TRIGGER IF NOT EXISTS trg_tasks_ignore_revoked_insert
BEFORE INSERT ON tasks
WHEN NEW.app = 'task' AND EXISTS (
  SELECT 1 FROM task_revocations AS revocation
  JOIN app_data_generations AS generation
    ON generation.app = revocation.app AND generation.generation = revocation.data_generation
  WHERE revocation.app = NEW.app AND revocation.task_id = NEW.id
)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS trg_tasks_ignore_revoked_update
BEFORE UPDATE ON tasks
WHEN NEW.app = 'task' AND EXISTS (
  SELECT 1 FROM task_revocations AS revocation
  JOIN app_data_generations AS generation
    ON generation.app = revocation.app AND generation.generation = revocation.data_generation
  WHERE revocation.app = NEW.app AND revocation.task_id = NEW.id
)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS trg_checks_ignore_revoked_task_insert
BEFORE INSERT ON checks
WHEN NEW.app = 'task' AND instr(NEW.k, '|') > 1 AND EXISTS (
  SELECT 1 FROM task_revocations AS revocation
  JOIN app_data_generations AS generation
    ON generation.app = revocation.app AND generation.generation = revocation.data_generation
  WHERE revocation.app = NEW.app
    AND revocation.task_id = substr(NEW.k, 1, instr(NEW.k, '|') - 1)
)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS trg_checks_ignore_revoked_task_update
BEFORE UPDATE ON checks
WHEN NEW.app = 'task' AND instr(NEW.k, '|') > 1 AND EXISTS (
  SELECT 1 FROM task_revocations AS revocation
  JOIN app_data_generations AS generation
    ON generation.app = revocation.app AND generation.generation = revocation.data_generation
  WHERE revocation.app = NEW.app
    AND revocation.task_id = substr(NEW.k, 1, instr(NEW.k, '|') - 1)
)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- 학부모 피드백 문구의 검토 요청 원장.
-- 원장 지시(2026-08)로 별도 승인 클릭 없이 제출 즉시 카카오 알림톡 실발송을 시도한다.
-- status는 그 시도 결과다 — 'sent'는 성공, 'content_approved_send_blocked'는 "아직 안 나감"
-- (보호자 연락처·동의 미등록, 발송 스위치 꺼짐, 카카오 반려 등 — 사유는 review_note에 남는다).
-- v1의 teacher_name/content_text/plus_text/minus_text, v2의 subject_text/homework_text/
-- comment_text, v3의 notice_text는 알림톡 템플릿 변수에 그대로 들어가는
-- 항목별 값이다(parent-feedback-send.js).
-- body/body_hash는 화면 미리보기와 실제 변수 렌더링이 일치하는지 검증하고 이력을 보존한다.
CREATE TABLE IF NOT EXISTS feedback_requests (
  app              TEXT    NOT NULL,
  request_key      TEXT    NOT NULL,
  task_id          TEXT    NOT NULL,
  owner            TEXT    NOT NULL,
  feedback_date    TEXT    NOT NULL,
  feedback_type    TEXT    NOT NULL,
  template_version TEXT    NOT NULL,
  body             TEXT    NOT NULL,
  body_hash        TEXT    NOT NULL,
  teacher_name     TEXT,
  student_id       TEXT,              -- private_rosters.roster.students[].id (수신자 결합 정본)
  student_name     TEXT,
  content_text     TEXT,
  subject_text     TEXT,
  homework_text    TEXT,
  comment_text     TEXT,
  notice_text      TEXT,
  plus_text        TEXT,
  minus_text       TEXT,
  revision         INTEGER NOT NULL DEFAULT 1,
  status           TEXT    NOT NULL CHECK (status IN (
    'approval_waiting',
    'content_approved_send_blocked',
    'sent',
    'revision_requested',
    'cancelled'
  )),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  reviewed_at      INTEGER,
  reviewed_by      TEXT,
  review_note      TEXT,
  PRIMARY KEY (app, request_key),
  UNIQUE (app, task_id, feedback_date, feedback_type, template_version)
);
CREATE INDEX IF NOT EXISTS idx_feedback_requests_owner
  ON feedback_requests(app, owner, updated_at);
CREATE INDEX IF NOT EXISTS idx_feedback_requests_status
  ON feedback_requests(app, status, updated_at);

-- 원장 본인(TEST-SMS-001)에게만 보내는 오늘 수행 보고 테스트 발송 원장.
-- 전화번호, 문자 본문, 공급자 원본 응답은 저장하지 않는다.
CREATE TABLE IF NOT EXISTS director_report_sends (
  app                    TEXT    NOT NULL CHECK (app = 'task'),
  send_id                TEXT    NOT NULL,
  idempotency_key        TEXT    NOT NULL,
  report_date            TEXT    NOT NULL,
  staff_id               TEXT    NOT NULL,
  recipient_slot         TEXT    NOT NULL CHECK (recipient_slot = 'TEST-SMS-001'),
  total_count            INTEGER NOT NULL CHECK (total_count >= 0),
  done_count             INTEGER NOT NULL CHECK (done_count >= 0),
  doing_count            INTEGER NOT NULL CHECK (doing_count >= 0),
  todo_count             INTEGER NOT NULL CHECK (todo_count >= 0),
  blocked_count          INTEGER NOT NULL CHECK (blocked_count >= 0),
  message_hash           TEXT    NOT NULL CHECK (length(message_hash) = 64),
  status                 TEXT    NOT NULL CHECK (status IN (
    'reserved',
    'dispatching',
    'accepted',
    'rejected',
    'unknown'
  )),
  provider_group_id      TEXT,
  provider_message_id    TEXT,
  provider_status_code   TEXT,
  safe_error_code        TEXT,
  created_at             INTEGER NOT NULL,
  dispatch_started_at    INTEGER,
  updated_at             INTEGER NOT NULL,
  PRIMARY KEY (app, send_id),
  UNIQUE (app, idempotency_key),
  CHECK (done_count + doing_count + todo_count + blocked_count = total_count)
);

CREATE INDEX IF NOT EXISTS idx_director_report_sends_staff_day
  ON director_report_sends(app, report_date, staff_id, created_at);
CREATE INDEX IF NOT EXISTS idx_director_report_sends_day
  ON director_report_sends(app, report_date, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_director_report_sends_provider_message
  ON director_report_sends(app, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- 수업 지시서(요일·시간·교재 진도 등) 변경 요청
-- 원장이 등록한 [수업] 지시서는 직원이 직접 고칠 수 없다(서버가 막음).
-- 대신 직원은 여기에 "바꿔 달라"는 제안만 남기고, 원장이 승인해야 실제 지시서에 반영된다.
-- 한 지시서(task_id)당 열려 있는 제안은 하나뿐 — 다시 제출하면 같은 행을 revision만 올려서 갱신한다.
CREATE TABLE IF NOT EXISTS lesson_change_requests (
  app          TEXT    NOT NULL,
  request_key  TEXT    NOT NULL,
  task_id      TEXT    NOT NULL,
  owner        TEXT    NOT NULL,          -- 제안한 직원(=지시서 담당 staffId)
  changes      TEXT    NOT NULL,          -- JSON. 일반 수업 필드 또는 서버가 검증한 operation/effectiveDate
  changes_hash TEXT    NOT NULL,
  note         TEXT,                      -- 직원이 남기는 사유
  revision     INTEGER NOT NULL DEFAULT 1,
  status       TEXT    NOT NULL CHECK (status IN (
    'approval_waiting',
    'approved',
    'rejected',
    'cancelled'
  )),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  reviewed_at  INTEGER,
  reviewed_by  TEXT,
  review_note  TEXT,
  PRIMARY KEY (app, request_key),
  UNIQUE (app, task_id)
);
CREATE INDEX IF NOT EXISTS idx_lesson_change_requests_owner
  ON lesson_change_requests(app, owner, updated_at);
CREATE INDEX IF NOT EXISTS idx_lesson_change_requests_status
  ON lesson_change_requests(app, status, updated_at);

-- 원생 정보·수업 업무지시 변경의 누적 이력과 사용자별 독립 확인 상태.
-- lesson_delete 행은 감사 보존용이며 student-change API에서 항상 제외한다.
CREATE TABLE IF NOT EXISTS student_change_events (
  app                TEXT    NOT NULL CHECK (app = 'task'),
  event_id           TEXT    NOT NULL CHECK (length(event_id) BETWEEN 8 AND 80 AND event_id LIKE 'sce_%'),
  student_id         TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 128),
  task_id            TEXT    CHECK (task_id IS NULL OR length(task_id) BETWEEN 1 AND 160),
  event_type         TEXT    NOT NULL CHECK (event_type IN (
    'student_information','work_instruction','teacher_assignment','withdrawal','leave',
    'information_request','lesson_delete'
  )),
  changed_fields     TEXT    NOT NULL CHECK (json_valid(changed_fields) AND json_type(changed_fields) = 'array'),
  details            TEXT    NOT NULL CHECK (json_valid(details) AND json_type(details) = 'object'),
  audience_staff_ids TEXT    NOT NULL CHECK (json_valid(audience_staff_ids) AND json_type(audience_staff_ids) = 'array'),
  effective_date     TEXT    CHECK (effective_date IS NULL OR length(effective_date) = 10),
  requires_ack       INTEGER NOT NULL DEFAULT 0 CHECK (requires_ack IN (0,1)),
  request_key        TEXT,
  request_revision   INTEGER CHECK (request_revision IS NULL OR request_revision >= 1),
  changed_at         INTEGER NOT NULL CHECK (changed_at > 0),
  changed_by         TEXT    NOT NULL CHECK (length(changed_by) BETWEEN 1 AND 128),
  PRIMARY KEY (app, event_id),
  UNIQUE (app, request_key, request_revision),
  CHECK ((request_key IS NULL AND request_revision IS NULL) OR
         (request_key IS NOT NULL AND request_revision IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_student_change_events_student
  ON student_change_events(app, student_id, changed_at);
CREATE INDEX IF NOT EXISTS idx_student_change_events_task
  ON student_change_events(app, task_id, changed_at);

CREATE TABLE IF NOT EXISTS student_change_acknowledgements (
  app                TEXT    NOT NULL CHECK (app = 'task'),
  acknowledgement_id TEXT   NOT NULL CHECK (length(acknowledgement_id) BETWEEN 8 AND 80 AND acknowledgement_id LIKE 'sca_%'),
  event_id           TEXT    NOT NULL,
  actor_key          TEXT    NOT NULL CHECK (length(actor_key) BETWEEN 1 AND 160),
  acknowledged_at    INTEGER NOT NULL CHECK (acknowledged_at > 0),
  PRIMARY KEY (app, acknowledgement_id),
  UNIQUE (app, event_id, actor_key),
  FOREIGN KEY (app, event_id) REFERENCES student_change_events(app, event_id)
);
CREATE INDEX IF NOT EXISTS idx_student_change_ack_actor
  ON student_change_acknowledgements(app, actor_key, acknowledged_at);

CREATE TRIGGER IF NOT EXISTS trg_student_change_events_no_update
BEFORE UPDATE ON student_change_events
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_CHANGE_EVENT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_student_change_events_no_delete
BEFORE DELETE ON student_change_events
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_CHANGE_EVENT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_student_change_ack_no_update
BEFORE UPDATE ON student_change_acknowledgements
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_CHANGE_ACK_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_student_change_ack_no_delete
BEFORE DELETE ON student_change_acknowledgements
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_CHANGE_ACK_APPEND_ONLY');
END;

-- 요일별 담당 분리로 새 taskId에 이동한 과거 수업 check의 옛 키를 영구 봉인한다.
-- 키와 시각만 저장하며 학생 이름·연락처·수업 메모는 저장하지 않는다.
CREATE TABLE IF NOT EXISTS lesson_check_key_redirects (
  app            TEXT    NOT NULL CHECK (app = 'task'),
  old_key        TEXT    NOT NULL CHECK (length(old_key) BETWEEN 12 AND 180 AND old_key LIKE '%|____-__-__'),
  new_key        TEXT    NOT NULL CHECK (length(new_key) BETWEEN 12 AND 180 AND new_key LIKE '%|____-__-__'),
  old_updated_at INTEGER NOT NULL CHECK (old_updated_at >= 0),
  created_at     INTEGER NOT NULL CHECK (created_at > 0),
  created_by     TEXT    NOT NULL CHECK (length(created_by) BETWEEN 1 AND 128),
  PRIMARY KEY (app, old_key),
  UNIQUE (app, new_key),
  CHECK (old_key <> new_key)
);
CREATE INDEX IF NOT EXISTS idx_lesson_check_key_redirects_new
  ON lesson_check_key_redirects(app, new_key);
CREATE TRIGGER IF NOT EXISTS trg_lesson_check_key_redirects_no_update
BEFORE UPDATE ON lesson_check_key_redirects
BEGIN
  SELECT RAISE(ABORT, 'LESSON_CHECK_REDIRECT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_lesson_check_key_redirects_no_delete
BEFORE DELETE ON lesson_check_key_redirects
BEGIN
  SELECT RAISE(ABORT, 'LESSON_CHECK_REDIRECT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_checks_ignore_moved_lesson_key_insert
BEFORE INSERT ON checks
WHEN NEW.app = 'task' AND EXISTS (
  SELECT 1 FROM lesson_check_key_redirects redirect
  WHERE redirect.app = NEW.app AND redirect.old_key = NEW.k
)
BEGIN
  SELECT RAISE(IGNORE);
END;
CREATE TRIGGER IF NOT EXISTS trg_checks_reject_moved_lesson_key_update
BEFORE UPDATE OF k ON checks
WHEN NEW.app = 'task' AND EXISTS (
  SELECT 1 FROM lesson_check_key_redirects redirect
  WHERE redirect.app = NEW.app AND redirect.old_key = NEW.k
)
BEGIN
  SELECT RAISE(ABORT, 'LESSON_CHECK_KEY_MOVED');
END;

-- 다중 문장 D1 batch의 optimistic UPDATE가 0건일 때 후속 쓰기가 부분 커밋되지 않게 한다.
-- guard 행에는 개인정보나 원문 payload가 없고 성공한 CAS의 최소 감사 정보만 append-only로 남긴다.
CREATE TABLE IF NOT EXISTS task_write_cas_guards (
  app              TEXT    NOT NULL CHECK (app = 'task'),
  guard_id         TEXT    NOT NULL CHECK (length(guard_id) BETWEEN 8 AND 80 AND guard_id LIKE 'twcg_%'),
  operation        TEXT    NOT NULL CHECK (length(operation) BETWEEN 1 AND 80),
  previous_changes INTEGER NOT NULL CHECK (previous_changes = 1),
  created_at       INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, guard_id)
);

CREATE TRIGGER IF NOT EXISTS trg_task_write_cas_guard
BEFORE INSERT ON task_write_cas_guards
WHEN NEW.previous_changes <> 1
BEGIN
  SELECT RAISE(ABORT, 'TASK_WRITE_CAS_CONFLICT');
END;

CREATE TRIGGER IF NOT EXISTS trg_task_write_cas_guard_no_update
BEFORE UPDATE ON task_write_cas_guards
BEGIN
  SELECT RAISE(ABORT, 'TASK_WRITE_CAS_GUARD_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_task_write_cas_guard_no_delete
BEFORE DELETE ON task_write_cas_guards
BEGIN
  SELECT RAISE(ABORT, 'TASK_WRITE_CAS_GUARD_APPEND_ONLY');
END;

-- 관리자가 여러 선생님에게 전달하는 공통 요청을 버전별로 보관한다.
CREATE TABLE IF NOT EXISTS admin_directives (
  app TEXT NOT NULL CHECK (app = 'task'),
  directive_id TEXT NOT NULL CHECK (length(directive_id) BETWEEN 8 AND 80 AND directive_id LIKE 'adr_%' AND directive_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  status TEXT NOT NULL CHECK (status IN ('active', 'ended')),
  current_revision INTEGER NOT NULL CHECK (current_revision >= 1),
  created_at INTEGER NOT NULL CHECK (created_at > 0),
  created_by TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 100),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  updated_by TEXT NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 100),
  ended_at INTEGER,
  ended_by TEXT,
  PRIMARY KEY (app, directive_id),
  CHECK ((status = 'active' AND ended_at IS NULL AND ended_by IS NULL) OR (status = 'ended' AND ended_at IS NOT NULL AND ended_at >= created_at AND ended_by IS NOT NULL AND length(ended_by) BETWEEN 1 AND 100))
);
CREATE TABLE IF NOT EXISTS admin_directive_revisions (
  app TEXT NOT NULL CHECK (app = 'task'),
  directive_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 100),
  body TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 2000),
  priority TEXT NOT NULL CHECK (priority IN ('normal', 'important')),
  starts_date TEXT NOT NULL CHECK (length(starts_date) = 10 AND starts_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  expires_date TEXT CHECK (expires_date IS NULL OR (length(expires_date) = 10 AND expires_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND expires_date >= starts_date)),
  audience_staff_ids TEXT NOT NULL CHECK (json_valid(audience_staff_ids) AND json_type(audience_staff_ids) = 'array' AND json_array_length(audience_staff_ids) BETWEEN 1 AND 100),
  created_at INTEGER NOT NULL CHECK (created_at > 0),
  created_by TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 100),
  PRIMARY KEY (app, directive_id, revision),
  FOREIGN KEY (app, directive_id) REFERENCES admin_directives(app, directive_id)
);
CREATE INDEX IF NOT EXISTS idx_admin_directive_revisions_created ON admin_directive_revisions(app, created_at DESC);
CREATE TABLE IF NOT EXISTS admin_directive_receipt_events (
  app TEXT NOT NULL CHECK (app = 'task'),
  receipt_event_id TEXT NOT NULL CHECK (length(receipt_event_id) BETWEEN 9 AND 90 AND receipt_event_id LIKE 'adre_%' AND receipt_event_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  directive_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  staff_id TEXT NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 80 AND staff_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  event_type TEXT NOT NULL CHECK (event_type IN ('opened', 'acknowledged')),
  created_at INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, receipt_event_id),
  UNIQUE (app, directive_id, revision, staff_id, event_type),
  FOREIGN KEY (app, directive_id, revision) REFERENCES admin_directive_revisions(app, directive_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_admin_directive_receipts_lookup ON admin_directive_receipt_events(app, directive_id, revision, staff_id, event_type);
CREATE TRIGGER IF NOT EXISTS trg_admin_directive_audience_insert
BEFORE INSERT ON admin_directive_revisions
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM json_each(NEW.audience_staff_ids) WHERE type <> 'text' OR length(value) NOT BETWEEN 1 AND 80 OR value GLOB '*[^A-Za-z0-9_-]*') THEN RAISE(ABORT, 'ADMIN_DIRECTIVE_INVALID_AUDIENCE') END;
  SELECT CASE WHEN (SELECT COUNT(*) FROM json_each(NEW.audience_staff_ids)) <> (SELECT COUNT(DISTINCT value) FROM json_each(NEW.audience_staff_ids)) THEN RAISE(ABORT, 'ADMIN_DIRECTIVE_DUPLICATE_AUDIENCE') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_admin_directives_update_guard
BEFORE UPDATE ON admin_directives
BEGIN
  SELECT CASE WHEN NEW.app <> OLD.app OR NEW.directive_id <> OLD.directive_id OR NEW.created_at <> OLD.created_at OR NEW.created_by <> OLD.created_by THEN RAISE(ABORT, 'ADMIN_DIRECTIVE_IMMUTABLE_FIELDS') END;
  SELECT CASE WHEN NOT (OLD.status = 'active' AND NEW.updated_at > OLD.updated_at AND ((NEW.status = 'active' AND NEW.current_revision = OLD.current_revision + 1 AND NEW.ended_at IS NULL AND NEW.ended_by IS NULL) OR (NEW.status = 'ended' AND NEW.current_revision = OLD.current_revision AND NEW.ended_at IS NOT NULL AND NEW.ended_by IS NOT NULL))) THEN RAISE(ABORT, 'ADMIN_DIRECTIVE_INVALID_TRANSITION') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_admin_directives_no_delete BEFORE DELETE ON admin_directives BEGIN SELECT RAISE(ABORT, 'ADMIN_DIRECTIVE_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS trg_admin_directive_revisions_no_update BEFORE UPDATE ON admin_directive_revisions BEGIN SELECT RAISE(ABORT, 'ADMIN_DIRECTIVE_REVISION_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS trg_admin_directive_revisions_no_delete BEFORE DELETE ON admin_directive_revisions BEGIN SELECT RAISE(ABORT, 'ADMIN_DIRECTIVE_REVISION_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS trg_admin_directive_receipts_no_update BEFORE UPDATE ON admin_directive_receipt_events BEGIN SELECT RAISE(ABORT, 'ADMIN_DIRECTIVE_RECEIPT_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS trg_admin_directive_receipts_no_delete BEFORE DELETE ON admin_directive_receipt_events BEGIN SELECT RAISE(ABORT, 'ADMIN_DIRECTIVE_RECEIPT_APPEND_ONLY'); END;

-- 교재 주문 문자를 거래처(출판사)에 실제로 보낸 이력.
-- 전화번호·문구는 저장하지 않는다 — 어느 거래처에 몇 건 보냈는지와 결과만 남긴다.
CREATE TABLE IF NOT EXISTS book_order_sends (
  app                  TEXT    NOT NULL CHECK (app = 'task'),
  send_id              TEXT    NOT NULL,
  idempotency_key      TEXT    NOT NULL,
  task_id              TEXT    NOT NULL,
  vendor_name          TEXT    NOT NULL,
  item_count           INTEGER NOT NULL CHECK (item_count >= 1),
  message_hash         TEXT    NOT NULL CHECK (length(message_hash) = 64),
  status               TEXT    NOT NULL CHECK (status IN (
    'reserved',
    'dispatching',
    'accepted',
    'rejected',
    'unknown'
  )),
  provider_group_id    TEXT,
  provider_message_id  TEXT,
  provider_status_code TEXT,
  safe_error_code      TEXT,
  created_at           INTEGER NOT NULL,
  dispatch_started_at  INTEGER,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (app, send_id),
  UNIQUE (app, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_book_order_sends_task
  ON book_order_sends(app, task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_book_order_sends_day
  ON book_order_sends(app, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_book_order_sends_provider_message
  ON book_order_sends(app, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- 저녁 일괄 발송에 포함된 원본 주문. 한 주문이 두 번 발송 묶음에 들어가지 않게 한다.
CREATE TABLE IF NOT EXISTS book_order_batch_items (
  app        TEXT    NOT NULL CHECK (app = 'task'),
  task_id    TEXT    NOT NULL,
  send_id    TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (app, task_id)
);
CREATE INDEX IF NOT EXISTS idx_book_order_batch_items_send
  ON book_order_batch_items(app, send_id);

-- 예약 cron과 수동·직접 발송이 같은 주문을 동시에 발송하지 않게 하는 단일 lease.
-- owner가 일치하는 실행만 해제하며, 비정상 종료 시 10분 뒤 다음 실행이 인계한다.
CREATE TABLE IF NOT EXISTS book_order_dispatch_lock (
  app         TEXT    NOT NULL CHECK (app = 'task'),
  owner       TEXT    NOT NULL,
  lease_until INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (app)
);

-- 교재 DB(textbooks.json)는 저장소의 정적 파일이라 앱에서 직접 고칠 수 없다.
-- 여기서는 그 자리를 메운다: 선생님이 "이 교재를 새로 추가해 주세요"를 신청하면(request),
-- 원장이 검토(review)해 승인해야 교재 목록에 실제로 나타난다. 원장이 직접 신청하면
-- 검토 없이 바로 승인 상태로 등록된다(book-add-request.js에서 처리).
-- 같은 사람이 같은 이름을 다시 신청하면 새 행이 아니라 같은 행을 revision만 올려서 갱신한다.
CREATE TABLE IF NOT EXISTS book_add_requests (
  app          TEXT    NOT NULL,
  request_key  TEXT    NOT NULL,
  book_id      TEXT    NOT NULL,          -- 승인되면 클라이언트가 교재 목록에 병합할 때 쓰는 id (ADD 접두)
  owner        TEXT    NOT NULL,          -- 신청한 직원(staffId) 또는 'director'
  title        TEXT    NOT NULL,
  subject      TEXT,
  level        TEXT,
  vendor_name  TEXT,
  units        TEXT    NOT NULL DEFAULT '[]',  -- JSON. [{name, sections:[...]}]
  note         TEXT,
  content_hash TEXT    NOT NULL,          -- subject·level·vendor·units·note 해시 — 같은 내용 재신청 감지용
  revision     INTEGER NOT NULL DEFAULT 1,
  status       TEXT    NOT NULL CHECK (status IN (
    'approval_waiting',
    'approved',
    'rejected',
    'cancelled'
  )),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  reviewed_at  INTEGER,
  reviewed_by  TEXT,
  review_note  TEXT,
  request_data TEXT,
  PRIMARY KEY (app, request_key)
);
CREATE INDEX IF NOT EXISTS idx_book_add_requests_owner
  ON book_add_requests(app, owner, updated_at);
CREATE INDEX IF NOT EXISTS idx_book_add_requests_status
  ON book_add_requests(app, status, updated_at);

-- 기존 교재(textbooks.json 정적 항목이든, book_add_requests로 승인 등록된 항목이든) 수정 신청.
-- 정적 파일은 앱에서 직접 못 고치므로, 여기서도 book_add_requests와 같은 방식을 쓴다:
-- 선생님이 "이렇게 고쳐 주세요"를 신청하면(request), 원장이 검토(review)해 승인해야
-- 실제 목록에 반영된다(클라이언트가 승인된 수정을 읽어와 해당 책 위에 덮어씌운다).
-- 원장이 직접 신청하면 검토 없이 바로 승인 상태로 등록된다.
-- 한 책(book_id)당 열려 있는 신청은 하나뿐 — 다시 제출하면 같은 행을 revision만 올려서 갱신한다.
CREATE TABLE IF NOT EXISTS book_edit_requests (
  app          TEXT    NOT NULL,
  request_key  TEXT    NOT NULL,
  book_id      TEXT    NOT NULL,          -- 수정 대상 교재 id (기존 BK.. 또는 승인된 ADD.. id)
  owner        TEXT    NOT NULL,          -- 신청한 직원(staffId) 또는 'director'
  title        TEXT    NOT NULL,          -- 최종 상태 스냅샷 — 항상 값이 있어야 함(교재명은 비울 수 없음)
  subject      TEXT,
  level        TEXT,
  vendor_name  TEXT,
  units        TEXT    NOT NULL DEFAULT '[]',  -- JSON. [{name, sections:[...]}]
  note         TEXT,
  content_hash TEXT    NOT NULL,
  revision     INTEGER NOT NULL DEFAULT 1,
  status       TEXT    NOT NULL CHECK (status IN (
    'approval_waiting',
    'approved',
    'rejected',
    'cancelled'
  )),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  reviewed_at  INTEGER,
  reviewed_by  TEXT,
  review_note  TEXT,
  PRIMARY KEY (app, request_key),
  UNIQUE (app, book_id)
);
CREATE INDEX IF NOT EXISTS idx_book_edit_requests_owner
  ON book_edit_requests(app, owner, updated_at);
CREATE INDEX IF NOT EXISTS idx_book_edit_requests_status
  ON book_edit_requests(app, status, updated_at);

-- 보호자 연락처·발송 동의 원장. 전화번호는 GitHub Pages 정적 파일에 절대 올리지 않고
-- 여기 D1(비공개 서버 DB)에만 둔다. 원장(scope='all')만 넣고 고칠 수 있다.
CREATE TABLE IF NOT EXISTS guardian_contacts (
  app          TEXT    NOT NULL,
  student_name TEXT    NOT NULL,        -- private_rosters의 학생 이름과 동일 표기로 맞춘다
  phone        TEXT,                    -- 정규화된 숫자만(010########). 비어 있으면 미등록
  consent      INTEGER NOT NULL DEFAULT 0 CHECK (consent IN (0, 1)),  -- 보호자 알림 발송 동의
  updated_at   INTEGER NOT NULL,
  updated_by   TEXT,
  PRIMARY KEY (app, student_name)
);

-- 이름 기반 guardian_contacts는 기존 데이터 확인·정리용으로만 남긴다. 실제 발송은
-- 동명이인·개명 오연결을 막기 위해 stable studentId PK를 가진 이 테이블만 읽는다.
CREATE TABLE IF NOT EXISTS guardian_contacts_by_student (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  student_id   TEXT    NOT NULL,
  student_name TEXT    NOT NULL,        -- 화면·감사용 스냅샷; 조회 키로 사용하지 않음
  phone        TEXT,
  consent      INTEGER NOT NULL DEFAULT 0 CHECK (consent IN (0, 1)),
  updated_at   INTEGER NOT NULL,
  updated_by   TEXT,
  transport_call_allowed INTEGER NOT NULL DEFAULT 0 CHECK (transport_call_allowed IN (0,1)),
  transport_boarded_consent INTEGER NOT NULL DEFAULT 0 CHECK (transport_boarded_consent IN (0,1)),
  transport_dropped_consent INTEGER NOT NULL DEFAULT 0 CHECK (transport_dropped_consent IN (0,1)),
  transport_guardian_identity_hash TEXT CHECK (
    transport_guardian_identity_hash IS NULL OR (
      length(transport_guardian_identity_hash) = 64
      AND transport_guardian_identity_hash NOT GLOB '*[^0-9a-f]*'
    )
  ),
  transport_updated_at INTEGER NOT NULL DEFAULT 0,
  transport_updated_by TEXT,
  PRIMARY KEY (app, student_id)
);
CREATE INDEX IF NOT EXISTS idx_guardian_contacts_by_student_name
  ON guardian_contacts_by_student(app, student_name);

-- 아카플로우 학생번호와 WB stable studentId의 비공개 불변 연결.
-- 담당 강사명은 5계정 운영 때문에 식별값으로 저장하지 않는다.
CREATE TABLE IF NOT EXISTS acaflow_student_links (
  app                 TEXT    NOT NULL CHECK (app = 'task'),
  external_student_no TEXT    NOT NULL CHECK (
    length(external_student_no) BETWEEN 1 AND 128
    AND external_student_no NOT GLOB '*[^A-Za-z0-9._-]*'
  ),
  student_id          TEXT    NOT NULL,
  linked_at           INTEGER NOT NULL,
  linked_by           TEXT    NOT NULL,
  PRIMARY KEY (app, external_student_no),
  UNIQUE (app, student_id)
);
CREATE INDEX IF NOT EXISTS idx_acaflow_student_links_student
  ON acaflow_student_links(app, student_id);

-- 학부모 피드백 실제 발송 이력 — book_order_sends와 같은 골격
-- (예약→발송중→결과, 멱등키로 중복 발송 방지, 하루 발송 한도).
CREATE TABLE IF NOT EXISTS parent_feedback_sends (
  app                  TEXT    NOT NULL CHECK (app = 'task'),
  send_id              TEXT    NOT NULL,
  idempotency_key      TEXT    NOT NULL,
  feedback_request_key TEXT    NOT NULL,
  student_id           TEXT    NOT NULL,
  student_name         TEXT    NOT NULL,
  message_hash         TEXT    NOT NULL CHECK (length(message_hash) = 64),
  status               TEXT    NOT NULL CHECK (status IN (
    'reserved',
    'dispatching',
    'accepted',
    'rejected',
    'unknown'
  )),
  provider_group_id    TEXT,
  provider_message_id  TEXT,
  provider_status_code TEXT,
  safe_error_code      TEXT,
  created_at           INTEGER NOT NULL,
  dispatch_started_at  INTEGER,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (app, send_id),
  UNIQUE (app, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_parent_feedback_sends_request
  ON parent_feedback_sends(app, feedback_request_key, updated_at);

-- 원생 명단과 학생별 교재 배정. GitHub Pages에 공개되는 정적 JSON 대신 D1에만 둔다.
-- 개인 링크의 학생 범위는 활성 수업 task의 owner와 data.staffId를 일치시켜 서버에서 파생한다.
CREATE TABLE IF NOT EXISTS private_rosters (
  app        TEXT    NOT NULL CHECK (app = 'task'),
  data       TEXT    NOT NULL CHECK (json_valid(data) AND length(CAST(data AS BLOB)) <= 524288),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app)
);

-- 학생별 교재 출고·인계 원장. 이름·연락처는 저장하지 않고 현재 private_rosters의
-- stable assignment/student/book ID와 학생 표시명 해시를 매 요청 다시 대조한다.
CREATE TABLE IF NOT EXISTS book_issues (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  assignment_id         TEXT    NOT NULL,
  student_id            TEXT    NOT NULL,
  book_id               TEXT    NOT NULL,
  student_identity_hash TEXT    NOT NULL CHECK (length(student_identity_hash) = 64),
  status                TEXT    NOT NULL CHECK (status IN ('prepared','issued','handed','cancelled')),
  cycle                 INTEGER NOT NULL CHECK (cycle >= 1),
  revision              INTEGER NOT NULL CHECK (revision >= 1),
  prepared_at           INTEGER,
  prepared_by           TEXT,
  issued_at             INTEGER,
  issued_by             TEXT,
  handed_at             INTEGER,
  handed_by             TEXT,
  cancelled_at          INTEGER,
  cancelled_by          TEXT,
  cancel_reason         TEXT,
  reissue_reason        TEXT,
  history               TEXT    NOT NULL CHECK (json_valid(history)),
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  PRIMARY KEY (app, assignment_id)
);
CREATE INDEX IF NOT EXISTS idx_book_issues_status
  ON book_issues(app, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_book_issues_student
  ON book_issues(app, student_id, updated_at);

-- 주문 교재의 수령·배부·아카등록 원장. 표시명·연락처 대신 주문 task의 stable studentId를 저장한다.
CREATE TABLE IF NOT EXISTS book_order_fulfillments (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  task_id               TEXT    NOT NULL,
  item_index            INTEGER NOT NULL CHECK (item_index >= 0),
  book_id               TEXT    NOT NULL,
  student_ids           TEXT    NOT NULL CHECK (json_valid(student_ids)),
  status                TEXT    NOT NULL CHECK (status IN ('teacher_received','student_handed','academy_registered')),
  revision              INTEGER NOT NULL CHECK (revision >= 1),
  teacher_received_at   INTEGER,
  teacher_received_by   TEXT,
  student_handed_at     INTEGER,
  student_handed_by     TEXT,
  academy_registered_at INTEGER,
  academy_registered_by TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  PRIMARY KEY (app, task_id, item_index)
);
CREATE INDEX IF NOT EXISTS idx_book_order_fulfillments_status
  ON book_order_fulfillments(app, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_book_order_fulfillments_task
  ON book_order_fulfillments(app, task_id, updated_at);

-- 아카등록 완료된 일반 주문 교재의 공용 카탈로그. 학생·주문 식별자는 저장하지 않는다.
CREATE TABLE IF NOT EXISTS completed_book_catalog (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  catalog_id            TEXT    NOT NULL CHECK (
    length(catalog_id) BETWEEN 1 AND 128 AND catalog_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  title                 TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  normalized_title      TEXT    NOT NULL CHECK (length(normalized_title) BETWEEN 1 AND 160),
  publisher_name        TEXT    NOT NULL CHECK (length(publisher_name) <= 100),
  normalized_publisher  TEXT    NOT NULL CHECK (length(normalized_publisher) <= 100),
  selected_publisher_name       TEXT NOT NULL CHECK (length(selected_publisher_name) <= 100),
  selected_normalized_title     TEXT NOT NULL CHECK (length(selected_normalized_title) BETWEEN 1 AND 160),
  selected_normalized_publisher TEXT NOT NULL CHECK (length(selected_normalized_publisher) <= 100),
  vendor_name           TEXT    NOT NULL CHECK (length(vendor_name) BETWEEN 1 AND 100),
  completed_at          INTEGER NOT NULL CHECK (completed_at > 0),
  verification_status   TEXT    NOT NULL CHECK (verification_status IN (
    'pending',
    'verified',
    'fallback_search_disabled',
    'fallback_ai_unavailable',
    'fallback_ai_error',
    'fallback_mismatch',
    'fallback_no_source',
    'fallback_insufficient_evidence',
    'legacy_fallback'
  )),
  source_urls           TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(source_urls) AND json_type(source_urls) = 'array'),
  verified_at           INTEGER,
  revision              INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 1000000),
  review_method         TEXT    NOT NULL DEFAULT 'none' CHECK (review_method IN ('none','web_search','admin','legacy')),
  reviewed_at           INTEGER CHECK (reviewed_at IS NULL OR reviewed_at > 0),
  reviewed_by           TEXT    CHECK (reviewed_by IS NULL OR (
    length(reviewed_by) BETWEEN 1 AND 128 AND reviewed_by NOT GLOB '*[^A-Za-z0-9_-]*'
  )),
  created_at            INTEGER NOT NULL CHECK (created_at > 0),
  updated_at            INTEGER NOT NULL CHECK (updated_at >= created_at),
  CHECK (verified_at IS NULL OR verified_at >= completed_at),
  CHECK (verification_status <> 'verified' OR (verified_at IS NOT NULL AND length(publisher_name) > 0)),
  CHECK (verification_status <> 'verified' OR review_method <> 'web_search' OR json_array_length(source_urls) > 0),
  CHECK ((review_method = 'admin') = (reviewed_at IS NOT NULL AND reviewed_by IS NOT NULL)),
  CHECK (
    (review_method = 'none' AND verification_status IN ('pending','fallback_search_disabled','fallback_ai_unavailable')) OR
    (review_method = 'web_search' AND verification_status IN (
      'verified','fallback_ai_error','fallback_mismatch','fallback_no_source','fallback_insufficient_evidence'
    )) OR
    (review_method = 'admin' AND verification_status = 'verified') OR
    (review_method = 'legacy' AND verification_status = 'legacy_fallback')
  ),
  PRIMARY KEY (app, catalog_id),
  UNIQUE (app, normalized_publisher, normalized_title),
  UNIQUE (app, selected_normalized_publisher, selected_normalized_title)
);
CREATE INDEX IF NOT EXISTS idx_completed_book_catalog_completed
  ON completed_book_catalog(app, completed_at DESC);

-- 관리자가 검색 실패 후보를 확정한 이력. 교재 메타데이터와 직원 감사 ID만 보관한다.
CREATE TABLE IF NOT EXISTS completed_book_catalog_review_events (
  app             TEXT    NOT NULL CHECK (app = 'task'),
  event_id        TEXT    NOT NULL CHECK (
    length(event_id) BETWEEN 1 AND 128 AND event_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  catalog_id      TEXT    NOT NULL CHECK (
    length(catalog_id) BETWEEN 1 AND 128 AND catalog_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  from_status     TEXT    NOT NULL CHECK (from_status IN (
    'fallback_search_disabled','fallback_ai_unavailable','fallback_ai_error','fallback_mismatch',
    'fallback_no_source','fallback_insufficient_evidence','legacy_fallback'
  )),
  from_revision   INTEGER NOT NULL CHECK (from_revision BETWEEN 0 AND 999999),
  to_revision     INTEGER NOT NULL CHECK (to_revision = from_revision + 1),
  title           TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  publisher_name  TEXT    NOT NULL CHECK (length(publisher_name) BETWEEN 1 AND 100),
  reviewed_by     TEXT    NOT NULL CHECK (
    length(reviewed_by) BETWEEN 1 AND 128 AND reviewed_by NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  reviewed_at     INTEGER NOT NULL CHECK (reviewed_at > 0),
  PRIMARY KEY (app, event_id),
  UNIQUE (app, catalog_id, to_revision)
);
CREATE INDEX IF NOT EXISTS idx_completed_book_catalog_reviews
  ON completed_book_catalog_review_events(app, catalog_id, reviewed_at DESC);
CREATE TRIGGER IF NOT EXISTS trg_completed_book_catalog_review_insert
BEFORE INSERT ON completed_book_catalog_review_events
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM completed_book_catalog catalog
    WHERE catalog.app=NEW.app AND catalog.catalog_id=NEW.catalog_id
      AND catalog.verification_status=NEW.from_status AND catalog.revision=NEW.from_revision
      AND catalog.verification_status NOT IN ('pending','verified')
  ) THEN RAISE(ABORT, 'COMPLETED_BOOK_CATALOG_REVIEW_STALE') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_completed_book_catalog_review_no_update
BEFORE UPDATE ON completed_book_catalog_review_events
BEGIN
  SELECT RAISE(ABORT, 'COMPLETED_BOOK_CATALOG_REVIEW_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_completed_book_catalog_review_no_delete
BEFORE DELETE ON completed_book_catalog_review_events
BEGIN
  SELECT RAISE(ABORT, 'COMPLETED_BOOK_CATALOG_REVIEW_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_completed_book_catalog_update
BEFORE UPDATE ON completed_book_catalog
BEGIN
  SELECT CASE WHEN
    NEW.app <> OLD.app OR NEW.catalog_id <> OLD.catalog_id OR NEW.vendor_name <> OLD.vendor_name OR
    NEW.selected_publisher_name <> OLD.selected_publisher_name OR
    NEW.selected_normalized_title <> OLD.selected_normalized_title OR
    NEW.selected_normalized_publisher <> OLD.selected_normalized_publisher OR
    NEW.completed_at <> OLD.completed_at OR NEW.created_at <> OLD.created_at OR
    NEW.revision <> OLD.revision + 1 OR OLD.verification_status = 'verified' OR
    NEW.verification_status = 'pending' OR NEW.verified_at IS NULL OR
    ((NEW.title <> OLD.title OR NEW.normalized_title <> OLD.normalized_title OR
      NEW.publisher_name <> OLD.publisher_name OR NEW.normalized_publisher <> OLD.normalized_publisher) AND
      NEW.verification_status <> 'verified') OR
    NEW.updated_at < OLD.updated_at OR NOT (
      (OLD.verification_status = 'pending' AND NEW.review_method = 'web_search' AND
        NEW.verification_status IN (
          'verified','fallback_ai_error','fallback_mismatch','fallback_no_source','fallback_insufficient_evidence'
        ) AND NEW.reviewed_at IS NULL AND NEW.reviewed_by IS NULL) OR
      (OLD.verification_status NOT IN ('pending','verified') AND NEW.verification_status = 'verified' AND
        NEW.review_method = 'admin' AND NEW.reviewed_at IS NOT NULL AND NEW.reviewed_by IS NOT NULL AND
        NEW.source_urls = OLD.source_urls AND EXISTS (
          SELECT 1 FROM completed_book_catalog_review_events event
          WHERE event.app=NEW.app AND event.catalog_id=NEW.catalog_id
            AND event.from_status=OLD.verification_status AND event.from_revision=OLD.revision
            AND event.to_revision=NEW.revision AND event.title=NEW.title
            AND event.publisher_name=NEW.publisher_name AND event.reviewed_by=NEW.reviewed_by
            AND event.reviewed_at=NEW.reviewed_at
        ))
    )
  THEN RAISE(ABORT, 'COMPLETED_BOOK_CATALOG_IMMUTABLE') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_completed_book_catalog_no_delete
BEFORE DELETE ON completed_book_catalog
BEGIN
  SELECT RAISE(ABORT, 'COMPLETED_BOOK_CATALOG_APPEND_ONLY');
END;

-- 금액 없이 생성된 기존 주문 항목에 권당 금액을 한 번만 기록하는 보조 원장.
-- 주문 task의 봉인 데이터는 변경하지 않으며 표시명·연락처·학생 정보는 저장하지 않는다.
CREATE TABLE IF NOT EXISTS book_order_item_prices (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  task_id      TEXT    NOT NULL CHECK (
    length(task_id) BETWEEN 1 AND 128 AND task_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  item_index   INTEGER NOT NULL CHECK (item_index BETWEEN 0 AND 49),
  unit_price   INTEGER NOT NULL CHECK (unit_price BETWEEN 1 AND 10000000),
  created_at   INTEGER NOT NULL CHECK (created_at > 0),
  created_by   TEXT    NOT NULL CHECK (
    length(created_by) BETWEEN 1 AND 128 AND created_by NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  PRIMARY KEY (app, task_id, item_index)
);

CREATE TRIGGER IF NOT EXISTS trg_book_order_item_prices_no_update
BEFORE UPDATE ON book_order_item_prices
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_ITEM_PRICE_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_book_order_item_prices_no_delete
BEFORE DELETE ON book_order_item_prices
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_ITEM_PRICE_APPEND_ONLY');
END;

-- 승인된 금액 정정을 원기록과 분리해 한 번만 남기는 불변 원장.
CREATE TABLE IF NOT EXISTS book_order_item_price_corrections (
  app                  TEXT    NOT NULL CHECK (app = 'task'),
  task_id              TEXT    NOT NULL CHECK (
    length(task_id) BETWEEN 1 AND 128 AND task_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  item_index           INTEGER NOT NULL CHECK (item_index BETWEEN 0 AND 49),
  previous_unit_price  INTEGER NOT NULL CHECK (previous_unit_price BETWEEN 1 AND 10000000),
  corrected_unit_price INTEGER NOT NULL CHECK (
    corrected_unit_price BETWEEN 1 AND 10000000 AND corrected_unit_price <> previous_unit_price
  ),
  reason_code          TEXT    NOT NULL CHECK (reason_code = 'director_amount_correction'),
  created_at           INTEGER NOT NULL CHECK (created_at > 0),
  created_by           TEXT    NOT NULL CHECK (
    length(created_by) BETWEEN 1 AND 128 AND created_by NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  PRIMARY KEY (app, task_id, item_index)
);

CREATE TRIGGER IF NOT EXISTS trg_book_order_item_price_corrections_no_update
BEFORE UPDATE ON book_order_item_price_corrections
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_ITEM_PRICE_CORRECTION_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_book_order_item_price_corrections_no_delete
BEFORE DELETE ON book_order_item_price_corrections
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_ITEM_PRICE_CORRECTION_APPEND_ONLY');
END;

-- 새 주문 생성 시점의 학생 정체성 봉인. 이름 원문은 저장하지 않으며 과거 주문은 자동 이관하지 않는다.
CREATE TABLE IF NOT EXISTS book_order_student_snapshots (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  task_id               TEXT    NOT NULL CHECK (
    length(task_id) BETWEEN 12 AND 124 AND task_id GLOB 'ord_*'
    AND task_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  item_index            INTEGER NOT NULL CHECK (item_index >= 0),
  owner_id              TEXT    NOT NULL CHECK (
    owner_id = '' OR (length(owner_id) BETWEEN 1 AND 128 AND owner_id NOT GLOB '*[^A-Za-z0-9_-]*')
  ),
  book_id               TEXT    NOT NULL CHECK (
    length(book_id) BETWEEN 1 AND 128 AND book_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  public_title          TEXT    NOT NULL CHECK (public_title = '주문 교재'),
  student_id            TEXT    NOT NULL CHECK (
    length(student_id) BETWEEN 1 AND 128 AND student_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  student_identity_hash TEXT    NOT NULL CHECK (
    length(student_identity_hash) = 64 AND student_identity_hash NOT GLOB '*[^a-f0-9]*'
  ),
  student_set_hash      TEXT    NOT NULL CHECK (
    length(student_set_hash) = 64 AND student_set_hash NOT GLOB '*[^a-f0-9]*'
  ),
  item_identity_hash    TEXT    NOT NULL CHECK (
    length(item_identity_hash) = 64 AND item_identity_hash NOT GLOB '*[^a-f0-9]*'
  ),
  task_identity_hash    TEXT    NOT NULL CHECK (
    length(task_identity_hash) = 64 AND task_identity_hash NOT GLOB '*[^a-f0-9]*'
  ),
  expected_item_count   INTEGER NOT NULL CHECK (expected_item_count BETWEEN 1 AND 50),
  expected_row_count    INTEGER NOT NULL CHECK (expected_row_count BETWEEN 1 AND 200),
  created_at            INTEGER NOT NULL,
  PRIMARY KEY (app, task_id, item_index, student_id)
);
CREATE INDEX IF NOT EXISTS idx_book_order_student_snapshots_student
  ON book_order_student_snapshots(app, student_id, created_at);
CREATE INDEX IF NOT EXISTS idx_book_order_student_snapshots_task
  ON book_order_student_snapshots(app, task_id, item_index);

-- 같은 학생·같은 교재의 미완료 주문을 DB 수준에서 하나로 제한한다.
CREATE TABLE IF NOT EXISTS book_order_active_targets (
  app        TEXT    NOT NULL CHECK (app = 'task'),
  book_id    TEXT    NOT NULL,
  student_id TEXT    NOT NULL,
  task_id    TEXT    NOT NULL,
  item_index INTEGER NOT NULL CHECK (item_index >= 0),
  created_at INTEGER NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  PRIMARY KEY (app, task_id, item_index, student_id)
);
CREATE INDEX IF NOT EXISTS idx_book_order_active_targets_task
  ON book_order_active_targets(app, task_id, item_index);
CREATE UNIQUE INDEX IF NOT EXISTS idx_book_order_one_active_target
  ON book_order_active_targets(app, book_id, student_id) WHERE active=1;

CREATE TRIGGER IF NOT EXISTS trg_book_order_active_targets_no_delete
BEFORE DELETE ON book_order_active_targets
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_ACTIVE_TARGET_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_active_targets_release_only
BEFORE UPDATE ON book_order_active_targets
WHEN NOT (
  OLD.active=1 AND NEW.active=0
  AND NEW.app IS OLD.app AND NEW.book_id IS OLD.book_id AND NEW.student_id IS OLD.student_id
  AND NEW.task_id IS OLD.task_id AND NEW.item_index IS OLD.item_index AND NEW.created_at IS OLD.created_at
)
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_ACTIVE_TARGET_APPEND_ONLY');
END;

CREATE TABLE IF NOT EXISTS book_order_cancellations (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  task_id      TEXT    NOT NULL,
  cancelled_at INTEGER NOT NULL,
  PRIMARY KEY (app, task_id)
);

CREATE TABLE IF NOT EXISTS book_order_item_cancellations (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  task_id      TEXT    NOT NULL,
  item_index   INTEGER NOT NULL CHECK (item_index >= 0),
  book_id      TEXT    NOT NULL,
  cancelled_at INTEGER NOT NULL CHECK (cancelled_at > 0),
  cancelled_by TEXT    NOT NULL CHECK (cancelled_by IN ('admin','manager','staff')),
  PRIMARY KEY (app, task_id, item_index)
);
CREATE INDEX IF NOT EXISTS idx_book_order_item_cancellations_book
  ON book_order_item_cancellations(app, book_id, cancelled_at);

-- 내부·제본교재는 주문 즉시 3단계가 되므로, 원 주문은 봉인한 채 학생별 취소 이력만 추가한다.
CREATE TABLE IF NOT EXISTS book_order_received_student_cancellations (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  task_id      TEXT    NOT NULL,
  item_index   INTEGER NOT NULL CHECK (item_index >= 0),
  book_id      TEXT    NOT NULL,
  student_id   TEXT    NOT NULL,
  reason       TEXT    NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 300),
  cancelled_at INTEGER NOT NULL CHECK (cancelled_at > 0),
  cancelled_by TEXT    NOT NULL,
  PRIMARY KEY (app, task_id, item_index, student_id)
);
CREATE INDEX IF NOT EXISTS idx_book_order_received_student_cancellations_student
  ON book_order_received_student_cancellations(app, student_id, cancelled_at);

CREATE TRIGGER IF NOT EXISTS trg_book_order_snapshots_no_update
BEFORE UPDATE ON book_order_student_snapshots
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_SNAPSHOT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_snapshots_no_delete
BEFORE DELETE ON book_order_student_snapshots
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_SNAPSHOT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_snapshot_activate
AFTER INSERT ON book_order_student_snapshots
BEGIN
  INSERT INTO book_order_active_targets(app,book_id,student_id,task_id,item_index,created_at,active)
  VALUES(NEW.app,NEW.book_id,NEW.student_id,NEW.task_id,NEW.item_index,NEW.created_at,1);
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_fulfillment_deactivate_insert
AFTER INSERT ON book_order_fulfillments
WHEN NEW.status IN ('student_handed','academy_registered')
  AND json_valid(NEW.student_ids)
  AND (SELECT COUNT(*) FROM book_order_student_snapshots snapshot
       WHERE snapshot.app=NEW.app AND snapshot.task_id=NEW.task_id AND snapshot.item_index=NEW.item_index
         AND snapshot.book_id=NEW.book_id) = json_array_length(NEW.student_ids)
  AND NOT EXISTS (
    SELECT 1 FROM book_order_student_snapshots snapshot
    WHERE snapshot.app=NEW.app AND snapshot.task_id=NEW.task_id AND snapshot.item_index=NEW.item_index
      AND snapshot.book_id=NEW.book_id
      AND NOT EXISTS (SELECT 1 FROM json_each(NEW.student_ids) student WHERE student.value=snapshot.student_id)
  )
BEGIN
  UPDATE book_order_active_targets SET active=0
  WHERE app=NEW.app AND task_id=NEW.task_id AND item_index=NEW.item_index AND active=1;
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_fulfillment_deactivate_update
AFTER UPDATE OF status ON book_order_fulfillments
WHEN NEW.status IN ('student_handed','academy_registered')
  AND OLD.status NOT IN ('student_handed','academy_registered')
  AND json_valid(NEW.student_ids)
  AND (SELECT COUNT(*) FROM book_order_student_snapshots snapshot
       WHERE snapshot.app=NEW.app AND snapshot.task_id=NEW.task_id AND snapshot.item_index=NEW.item_index
         AND snapshot.book_id=NEW.book_id) = json_array_length(NEW.student_ids)
  AND NOT EXISTS (
    SELECT 1 FROM book_order_student_snapshots snapshot
    WHERE snapshot.app=NEW.app AND snapshot.task_id=NEW.task_id AND snapshot.item_index=NEW.item_index
      AND snapshot.book_id=NEW.book_id
      AND NOT EXISTS (SELECT 1 FROM json_each(NEW.student_ids) student WHERE student.value=snapshot.student_id)
  )
BEGIN
  UPDATE book_order_active_targets SET active=0
  WHERE app=NEW.app AND task_id=NEW.task_id AND item_index=NEW.item_index AND active=1;
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_cancellations_no_update
BEFORE UPDATE ON book_order_cancellations
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_CANCELLATION_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_cancellations_no_delete
BEFORE DELETE ON book_order_cancellations
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_CANCELLATION_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_item_cancellations_guard
BEFORE INSERT ON book_order_item_cancellations
WHEN NOT (
  EXISTS (
    SELECT 1 FROM book_order_student_snapshots snapshot
    WHERE snapshot.app=NEW.app AND snapshot.task_id=NEW.task_id
      AND snapshot.item_index=NEW.item_index AND snapshot.book_id=NEW.book_id
  )
  AND EXISTS (
    SELECT 1 FROM tasks task
    WHERE task.app=NEW.app AND task.id=NEW.task_id
      AND COALESCE(json_extract(task.data, '$.deleted'), 0)=0
      AND json_extract(task.data, '$.orderDelivery') IN ('scheduled_batch_v1','manual_online_v1')
      AND json_type(task.data, '$.orderItems[' || NEW.item_index || ']')='object'
      AND CAST(json_extract(task.data, '$.orderItems[' || NEW.item_index || '].bookId') AS TEXT)=NEW.book_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM book_order_cancellations cancellation
    WHERE cancellation.app=NEW.app AND cancellation.task_id=NEW.task_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM book_order_fulfillments fulfillment
    WHERE fulfillment.app=NEW.app AND fulfillment.task_id=NEW.task_id
      AND fulfillment.item_index=NEW.item_index
  )
  AND NOT EXISTS (
    SELECT 1 FROM book_order_sends send
    LEFT JOIN book_order_batch_items item
      ON item.app=send.app AND item.send_id=send.send_id
    WHERE send.app=NEW.app AND (send.task_id=NEW.task_id OR item.task_id=NEW.task_id)
  )
  AND NOT EXISTS (
    SELECT 1 FROM book_order_dispatch_lock dispatch
    WHERE dispatch.app=NEW.app AND dispatch.owner NOT GLOB 'cancel_item_*'
      AND dispatch.lease_until > NEW.cancelled_at
  )
)
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_ITEM_CANCEL_NOT_WAITING');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_item_cancellations_release
AFTER INSERT ON book_order_item_cancellations
BEGIN
  UPDATE book_order_active_targets SET active=0
  WHERE app=NEW.app AND task_id=NEW.task_id AND item_index=NEW.item_index AND active=1;
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_item_cancellations_no_update
BEFORE UPDATE ON book_order_item_cancellations
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_ITEM_CANCELLATION_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_item_cancellations_no_delete
BEFORE DELETE ON book_order_item_cancellations
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_ITEM_CANCELLATION_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_received_student_cancellations_guard
BEFORE INSERT ON book_order_received_student_cancellations
WHEN NOT (
  EXISTS (
    SELECT 1 FROM book_order_student_snapshots snapshot
    WHERE snapshot.app=NEW.app AND snapshot.task_id=NEW.task_id
      AND snapshot.item_index=NEW.item_index AND snapshot.book_id=NEW.book_id
      AND snapshot.student_id=NEW.student_id
  )
  AND EXISTS (
    SELECT 1 FROM tasks task
    WHERE task.app=NEW.app AND task.id=NEW.task_id
      AND COALESCE(json_extract(task.data, '$.deleted'), 0)=0
      AND json_type(task.data, '$.orderItems[' || NEW.item_index || ']')='object'
      AND CAST(json_extract(task.data, '$.orderItems[' || NEW.item_index || '].bookId') AS TEXT)=NEW.book_id
  )
  AND (EXISTS (
    SELECT 1 FROM book_order_fulfillments fulfillment
    WHERE fulfillment.app=NEW.app AND fulfillment.task_id=NEW.task_id
      AND fulfillment.item_index=NEW.item_index AND fulfillment.book_id=NEW.book_id
      AND fulfillment.status='teacher_received'
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.app=NEW.app AND t.id=NEW.task_id
        AND json_extract(t.data,'$.orderDelivery') IN ('bound_print_v1','internal_book_v1'))
  ) OR (
    NOT EXISTS (SELECT 1 FROM book_order_fulfillments f WHERE f.app=NEW.app AND f.task_id=NEW.task_id AND f.item_index=NEW.item_index)
    AND NEW.reason LIKE '[총판 취소 확인 완료] %'
    AND EXISTS (
      SELECT 1 FROM book_order_sends s WHERE s.app=NEW.app
        AND (s.task_id=NEW.task_id OR EXISTS (SELECT 1 FROM book_order_batch_items b WHERE b.app=s.app AND b.send_id=s.send_id AND b.task_id=NEW.task_id))
        AND (s.safe_error_code='MANUAL_PHONE_ORDERED' OR (s.status='accepted' AND COALESCE(s.provider_status_code,'') IN ('','4000')))
        AND NOT EXISTS (SELECT 1 FROM book_order_sends newer WHERE newer.app=s.app AND newer.created_at>s.created_at
          AND (newer.task_id=NEW.task_id OR EXISTS (SELECT 1 FROM book_order_batch_items nb WHERE nb.app=newer.app AND nb.send_id=newer.send_id AND nb.task_id=NEW.task_id)))
    )
  ))
  AND NOT EXISTS (
    SELECT 1 FROM book_order_cancellations cancellation
    WHERE cancellation.app=NEW.app AND cancellation.task_id=NEW.task_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM book_order_item_cancellations item_cancellation
    WHERE item_cancellation.app=NEW.app AND item_cancellation.task_id=NEW.task_id
      AND item_cancellation.item_index=NEW.item_index
  )
)
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_RECEIVED_STUDENT_CANCEL_NOT_ALLOWED');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_received_student_cancellations_release
AFTER INSERT ON book_order_received_student_cancellations
BEGIN
  UPDATE book_order_active_targets SET active=0
  WHERE app=NEW.app AND task_id=NEW.task_id AND item_index=NEW.item_index
    AND student_id=NEW.student_id AND active=1;
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_received_student_cancellations_no_update
BEFORE UPDATE ON book_order_received_student_cancellations
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_RECEIVED_STUDENT_CANCELLATION_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_received_student_cancellations_no_delete
BEFORE DELETE ON book_order_received_student_cancellations
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_RECEIVED_STUDENT_CANCELLATION_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_book_order_sealed_task_update
BEFORE UPDATE OF data ON tasks
WHEN EXISTS (
    SELECT 1 FROM book_order_student_snapshots snapshot
    WHERE snapshot.app=OLD.app AND snapshot.task_id=OLD.id
  )
  AND NOT (
    COALESCE(json_extract(OLD.data, '$.deleted'), 0) = 0
    AND json_extract(NEW.data, '$.deleted') = 1
    AND json_extract(NEW.data, '$.orderCancelledAt') = NEW.updated_at
    AND json_remove(NEW.data, '$.deleted', '$.updatedAt', '$.lastEditBy', '$.orderCancelledAt')
        = json_remove(OLD.data, '$.deleted', '$.updatedAt', '$.lastEditBy', '$.orderCancelledAt')
  )
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_SEALED');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_sealed_task_cancel_busy
BEFORE UPDATE OF data ON tasks
WHEN EXISTS (
    SELECT 1 FROM book_order_student_snapshots snapshot
    WHERE snapshot.app=OLD.app AND snapshot.task_id=OLD.id
  )
  AND COALESCE(json_extract(OLD.data, '$.deleted'), 0) = 0
  AND json_extract(NEW.data, '$.deleted') = 1
  AND (
    EXISTS (
      SELECT 1 FROM book_order_dispatch_lock dispatch
      WHERE dispatch.app=OLD.app AND dispatch.owner NOT LIKE 'cancel_%'
        AND dispatch.lease_until > CAST(json_extract(NEW.data, '$.orderCancelledAt') AS INTEGER)
    )
    OR EXISTS (
      SELECT 1 FROM book_order_sends send
      LEFT JOIN book_order_batch_items item
        ON item.app=send.app AND item.send_id=send.send_id
      WHERE send.app=OLD.app
        AND (item.task_id=OLD.id OR (send.task_id=OLD.id AND send.task_id LIKE 'ord_%'))
        AND send.status IN ('reserved','dispatching','accepted','unknown')
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'BOOK_ORDER_SEND_ACTIVE');
END;
CREATE TRIGGER IF NOT EXISTS trg_book_order_sealed_task_cancel
AFTER UPDATE OF data ON tasks
WHEN EXISTS (
    SELECT 1 FROM book_order_student_snapshots snapshot
    WHERE snapshot.app=NEW.app AND snapshot.task_id=NEW.id
  )
  AND COALESCE(json_extract(OLD.data, '$.deleted'), 0) = 0
  AND json_extract(NEW.data, '$.deleted') = 1
BEGIN
  INSERT INTO book_order_cancellations(app, task_id, cancelled_at)
  VALUES(
    NEW.app,
    NEW.id,
    CAST(json_extract(NEW.data, '$.orderCancelledAt') AS INTEGER)
  );
  UPDATE book_order_active_targets SET active=0 WHERE app=NEW.app AND task_id=NEW.id AND active=1;
END;

-- 생성과 명단 수정이 엇갈려도 봉인된 학생 ID/이름/재원 상태가 바뀌지 않게 DB에서 직렬화한다.
-- 학생 전달 후에도 아카플로우 등록까지는 같은 정체성을 유지해야 한다.
CREATE TRIGGER IF NOT EXISTS trg_book_order_roster_identity_update
BEFORE UPDATE OF data ON private_rosters
WHEN OLD.app='task' AND EXISTS (
  SELECT 1 FROM book_order_student_snapshots snapshot
  WHERE snapshot.app=OLD.app
    AND NOT EXISTS (
      SELECT 1 FROM book_order_cancellations cancellation
      WHERE cancellation.app=snapshot.app AND cancellation.task_id=snapshot.task_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM book_order_item_cancellations item_cancellation
      WHERE item_cancellation.app=snapshot.app AND item_cancellation.task_id=snapshot.task_id
        AND item_cancellation.item_index=snapshot.item_index
    )
    AND NOT EXISTS (
      SELECT 1 FROM book_order_received_student_cancellations student_cancellation
      WHERE student_cancellation.app=snapshot.app AND student_cancellation.task_id=snapshot.task_id
        AND student_cancellation.item_index=snapshot.item_index
        AND student_cancellation.student_id=snapshot.student_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM book_order_fulfillments fulfillment
      WHERE fulfillment.app=snapshot.app AND fulfillment.task_id=snapshot.task_id
        AND fulfillment.item_index=snapshot.item_index AND fulfillment.book_id=snapshot.book_id
        AND fulfillment.status='academy_registered' AND json_valid(fulfillment.student_ids)
        AND (SELECT COUNT(*) FROM book_order_student_snapshots expected
             WHERE expected.app=snapshot.app AND expected.task_id=snapshot.task_id
               AND expected.item_index=snapshot.item_index AND expected.book_id=snapshot.book_id)
            = json_array_length(fulfillment.student_ids)
        AND NOT EXISTS (
          SELECT 1 FROM book_order_student_snapshots expected
          WHERE expected.app=snapshot.app AND expected.task_id=snapshot.task_id
            AND expected.item_index=snapshot.item_index AND expected.book_id=snapshot.book_id
            AND NOT EXISTS (
              SELECT 1 FROM json_each(fulfillment.student_ids) selected
              WHERE selected.value=expected.student_id
            )
        )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM json_each(OLD.data, '$.roster.students') old_student
      JOIN json_each(NEW.data, '$.roster.students') new_student
        ON CAST(json_extract(new_student.value, '$.id') AS TEXT)=snapshot.student_id
      WHERE CAST(json_extract(old_student.value, '$.id') AS TEXT)=snapshot.student_id
        AND CAST(json_extract(new_student.value, '$.name') AS TEXT)
            = CAST(json_extract(old_student.value, '$.name') AS TEXT)
        AND (
          (
            CAST(json_extract(new_student.value, '$.start') AS TEXT) <= strftime('%Y-%m','now','+9 hours')
            AND (
              COALESCE(CAST(json_extract(new_student.value, '$.end') AS TEXT),'')=''
              OR CAST(json_extract(new_student.value, '$.end') AS TEXT) > strftime('%Y-%m','now','+9 hours')
            )
          )
          OR (
            CAST(json_extract(new_student.value, '$.start') AS TEXT)
                = CAST(json_extract(old_student.value, '$.start') AS TEXT)
            AND COALESCE(CAST(json_extract(new_student.value, '$.end') AS TEXT),'')
                = COALESCE(CAST(json_extract(old_student.value, '$.end') AS TEXT),'')
          )
        )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'ACTIVE_BOOK_ORDER_CONFLICT');
END;

CREATE TRIGGER IF NOT EXISTS trg_book_order_roster_identity_delete
BEFORE DELETE ON private_rosters
WHEN OLD.app='task' AND EXISTS (
  SELECT 1 FROM book_order_student_snapshots snapshot
  WHERE snapshot.app=OLD.app
    AND NOT EXISTS (
      SELECT 1 FROM book_order_cancellations cancellation
      WHERE cancellation.app=snapshot.app AND cancellation.task_id=snapshot.task_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM book_order_item_cancellations item_cancellation
      WHERE item_cancellation.app=snapshot.app AND item_cancellation.task_id=snapshot.task_id
        AND item_cancellation.item_index=snapshot.item_index
    )
    AND NOT EXISTS (
      SELECT 1 FROM book_order_received_student_cancellations student_cancellation
      WHERE student_cancellation.app=snapshot.app AND student_cancellation.task_id=snapshot.task_id
        AND student_cancellation.item_index=snapshot.item_index
        AND student_cancellation.student_id=snapshot.student_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM book_order_fulfillments fulfillment
      WHERE fulfillment.app=snapshot.app AND fulfillment.task_id=snapshot.task_id
        AND fulfillment.item_index=snapshot.item_index AND fulfillment.book_id=snapshot.book_id
        AND fulfillment.status='academy_registered' AND json_valid(fulfillment.student_ids)
        AND (SELECT COUNT(*) FROM book_order_student_snapshots expected
             WHERE expected.app=snapshot.app AND expected.task_id=snapshot.task_id
               AND expected.item_index=snapshot.item_index AND expected.book_id=snapshot.book_id)
            = json_array_length(fulfillment.student_ids)
        AND NOT EXISTS (
          SELECT 1 FROM book_order_student_snapshots expected
          WHERE expected.app=snapshot.app AND expected.task_id=snapshot.task_id
            AND expected.item_index=snapshot.item_index AND expected.book_id=snapshot.book_id
            AND NOT EXISTS (
              SELECT 1 FROM json_each(fulfillment.student_ids) selected
              WHERE selected.value=expected.student_id
            )
        )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'ACTIVE_BOOK_ORDER_CONFLICT');
END;

-- 차량 노선 설정. 전화·주소·보호자 정보는 저장하지 않는다.
CREATE TABLE IF NOT EXISTS transport_configs (
  app        TEXT    NOT NULL CHECK (app = 'task'),
  data       TEXT    NOT NULL CHECK (json_valid(data) AND length(CAST(data AS BLOB)) <= 524288),
  updated_at INTEGER NOT NULL,
  updated_by TEXT    NOT NULL,
  PRIMARY KEY (app)
);

-- row가 없으면 scheduled. 실제 상태가 생긴 학생만 날짜·노선·stable student ID로 저장한다.
CREATE TABLE IF NOT EXISTS transport_states (
  app         TEXT    NOT NULL CHECK (app = 'task'),
  date        TEXT    NOT NULL,
  route_id    TEXT    NOT NULL,
  student_id  TEXT    NOT NULL,
  status      TEXT    NOT NULL CHECK (status IN ('scheduled','boarded','dropped','absent')),
  revision    INTEGER NOT NULL CHECK (revision >= 1),
  boarded_at  INTEGER,
  boarded_by  TEXT,
  dropped_at  INTEGER,
  dropped_by  TEXT,
  absent_at   INTEGER,
  absent_by   TEXT,
  history     TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(history)),
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (app, date, route_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_transport_states_day
  ON transport_states(app, date, status, route_id);
CREATE INDEX IF NOT EXISTS idx_transport_states_student
  ON transport_states(app, student_id, date);
CREATE INDEX IF NOT EXISTS idx_transport_states_unresolved
  ON transport_states(app, status, date, updated_at);
-- 차량 승차 상태와 명단·직원·노선 설정 사이의 불변식을 DB 쓰기 시점에 보장한다.
-- API의 사전 조회만으로는 동시 요청 사이에 상태가 바뀌는 TOCTOU 경쟁을 막을 수 없으므로,
-- 최종 쓰기와 같은 SQLite 트랜잭션 안에서 중단한다.

CREATE TRIGGER IF NOT EXISTS trg_transport_boarded_insert_guard
BEFORE INSERT ON transport_states
WHEN NEW.status = 'boarded'
BEGIN
  SELECT CASE WHEN NOT (
    COALESCE(length(NEW.date) = 10 AND strftime('%Y-%m-%d', NEW.date) = NEW.date, 0) = 1
    AND EXISTS (
      SELECT 1
      FROM private_rosters AS pr, json_each(pr.data, '$.roster.students') AS student
      WHERE pr.app = NEW.app
        AND json_extract(student.value, '$.id') = NEW.student_id
        AND json_extract(student.value, '$.start') <= substr(NEW.date, 1, 7)
        AND (
          COALESCE(json_extract(student.value, '$.end'), '') = ''
          OR json_extract(student.value, '$.end') > substr(NEW.date, 1, 7)
        )
    )
    AND EXISTS (
      SELECT 1
      FROM transport_configs AS config, json_each(config.data, '$.routes') AS route
      WHERE config.app = NEW.app
        AND json_extract(route.value, '$.id') = NEW.route_id
        AND json_extract(route.value, '$.active') = 1
        AND EXISTS (
          SELECT 1 FROM json_each(route.value, '$.days') AS day
          WHERE CAST(day.value AS INTEGER) = CAST(strftime('%w', NEW.date) AS INTEGER)
        )
        AND EXISTS (
          SELECT 1
          FROM json_each(route.value, '$.stops') AS stop,
               json_each(stop.value, '$.studentIds') AS route_student
          WHERE route_student.value = NEW.student_id
        )
        AND EXISTS (
          SELECT 1 FROM json_each(config.data, '$.vehicles') AS vehicle
          WHERE json_extract(vehicle.value, '$.id') = json_extract(route.value, '$.vehicleId')
        )
        AND EXISTS (
          SELECT 1 FROM staff AS driver
          WHERE driver.app = NEW.app
            AND driver.id = json_extract(route.value, '$.driverId')
            AND CASE WHEN json_valid(driver.data) THEN
              json_type(driver.data) = 'object' AND COALESCE(json_extract(driver.data, '$.deleted'), 0) = 0
            ELSE 0 END
        )
    )
  ) THEN RAISE(ABORT, 'BOARDING_LOCK') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_transport_boarded_update_guard
BEFORE UPDATE ON transport_states
WHEN NEW.status = 'boarded'
BEGIN
  SELECT CASE WHEN NOT (
    COALESCE(length(NEW.date) = 10 AND strftime('%Y-%m-%d', NEW.date) = NEW.date, 0) = 1
    AND EXISTS (
      SELECT 1
      FROM private_rosters AS pr, json_each(pr.data, '$.roster.students') AS student
      WHERE pr.app = NEW.app
        AND json_extract(student.value, '$.id') = NEW.student_id
        AND json_extract(student.value, '$.start') <= substr(NEW.date, 1, 7)
        AND (
          COALESCE(json_extract(student.value, '$.end'), '') = ''
          OR json_extract(student.value, '$.end') > substr(NEW.date, 1, 7)
        )
    )
    AND EXISTS (
      SELECT 1
      FROM transport_configs AS config, json_each(config.data, '$.routes') AS route
      WHERE config.app = NEW.app
        AND json_extract(route.value, '$.id') = NEW.route_id
        AND json_extract(route.value, '$.active') = 1
        AND EXISTS (
          SELECT 1 FROM json_each(route.value, '$.days') AS day
          WHERE CAST(day.value AS INTEGER) = CAST(strftime('%w', NEW.date) AS INTEGER)
        )
        AND EXISTS (
          SELECT 1
          FROM json_each(route.value, '$.stops') AS stop,
               json_each(stop.value, '$.studentIds') AS route_student
          WHERE route_student.value = NEW.student_id
        )
        AND EXISTS (
          SELECT 1 FROM json_each(config.data, '$.vehicles') AS vehicle
          WHERE json_extract(vehicle.value, '$.id') = json_extract(route.value, '$.vehicleId')
        )
        AND EXISTS (
          SELECT 1 FROM staff AS driver
          WHERE driver.app = NEW.app
            AND driver.id = json_extract(route.value, '$.driverId')
            AND CASE WHEN json_valid(driver.data) THEN
              json_type(driver.data) = 'object' AND COALESCE(json_extract(driver.data, '$.deleted'), 0) = 0
            ELSE 0 END
        )
    )
  ) THEN RAISE(ABORT, 'BOARDING_LOCK') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_transport_roster_insert_guard
BEFORE INSERT ON private_rosters
WHEN EXISTS (
  SELECT 1 FROM transport_states AS state
  WHERE state.app = NEW.app AND state.status = 'boarded'
    AND NOT EXISTS (
      SELECT 1 FROM json_each(NEW.data, '$.roster.students') AS student
      WHERE json_extract(student.value, '$.id') = state.student_id
        AND length(state.date) = 10
        AND strftime('%Y-%m-%d', state.date) = state.date
        AND json_extract(student.value, '$.start') <= substr(state.date, 1, 7)
        AND (
          COALESCE(json_extract(student.value, '$.end'), '') = ''
          OR json_extract(student.value, '$.end') > substr(state.date, 1, 7)
        )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'BOARDING_LOCK');
END;

CREATE TRIGGER IF NOT EXISTS trg_transport_roster_update_guard
BEFORE UPDATE OF data ON private_rosters
WHEN EXISTS (
  SELECT 1 FROM transport_states AS state
  WHERE state.app = NEW.app AND state.status = 'boarded'
    AND NOT EXISTS (
      SELECT 1 FROM json_each(NEW.data, '$.roster.students') AS student
      WHERE json_extract(student.value, '$.id') = state.student_id
        AND length(state.date) = 10
        AND strftime('%Y-%m-%d', state.date) = state.date
        AND json_extract(student.value, '$.start') <= substr(state.date, 1, 7)
        AND (
          COALESCE(json_extract(student.value, '$.end'), '') = ''
          OR json_extract(student.value, '$.end') > substr(state.date, 1, 7)
        )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'BOARDING_LOCK');
END;

CREATE TRIGGER IF NOT EXISTS trg_transport_roster_delete_guard
BEFORE DELETE ON private_rosters
WHEN EXISTS (
  SELECT 1 FROM transport_states AS state
  WHERE state.app = OLD.app AND state.status = 'boarded'
)
BEGIN
  SELECT RAISE(ABORT, 'BOARDING_LOCK');
END;

-- 설정 변경은 미하차 기록이 하나라도 남아 있으면 보수적으로 막는다. 미하차를 하차·인계
-- 또는 사유 있는 초기화로 먼저 정리하면 정상적으로 변경할 수 있다.
CREATE TRIGGER IF NOT EXISTS trg_transport_config_insert_guard
BEFORE INSERT ON transport_configs
WHEN EXISTS (
  SELECT 1 FROM transport_states AS state
  WHERE state.app = NEW.app AND state.status = 'boarded'
)
BEGIN
  SELECT RAISE(ABORT, 'BOARDING_LOCK');
END;

CREATE TRIGGER IF NOT EXISTS trg_transport_config_update_guard
BEFORE UPDATE ON transport_configs
WHEN EXISTS (
  SELECT 1 FROM transport_states AS state
  WHERE state.app = OLD.app AND state.status = 'boarded'
)
BEGIN
  SELECT RAISE(ABORT, 'BOARDING_LOCK');
END;

CREATE TRIGGER IF NOT EXISTS trg_transport_config_delete_guard
BEFORE DELETE ON transport_configs
WHEN EXISTS (
  SELECT 1 FROM transport_states AS state
  WHERE state.app = OLD.app AND state.status = 'boarded'
)
BEGIN
  SELECT RAISE(ABORT, 'BOARDING_LOCK');
END;

-- 정상 노선에서는 해당 기사만 막고, 설정/차량/학생/요일/기사 중 하나라도 손상된
-- 고아 미하차 기록이 있으면 어떤 활성 직원의 비활성화도 fail-closed로 막는다.
CREATE TRIGGER IF NOT EXISTS trg_transport_staff_update_guard
BEFORE UPDATE OF data ON staff
WHEN OLD.app = 'task'
  AND CASE WHEN json_valid(OLD.data) THEN
    json_type(OLD.data) = 'object' AND COALESCE(json_extract(OLD.data, '$.deleted'), 0) = 0
  ELSE 0 END
  AND CASE WHEN json_valid(NEW.data) THEN
    json_type(NEW.data) <> 'object' OR COALESCE(json_extract(NEW.data, '$.deleted'), 0) <> 0
  ELSE 1 END
  AND EXISTS (
    SELECT 1
    FROM transport_states AS state
    WHERE state.app = OLD.app AND state.status = 'boarded'
      AND (
        NOT EXISTS (
          SELECT 1
          FROM transport_configs AS config, json_each(config.data, '$.routes') AS route
          WHERE config.app = state.app
            AND json_extract(route.value, '$.id') = state.route_id
            AND json_extract(route.value, '$.active') = 1
            AND EXISTS (
              SELECT 1 FROM json_each(route.value, '$.days') AS day
              WHERE CAST(day.value AS INTEGER) = CAST(strftime('%w', state.date) AS INTEGER)
            )
            AND EXISTS (
              SELECT 1
              FROM json_each(route.value, '$.stops') AS stop,
                   json_each(stop.value, '$.studentIds') AS route_student
              WHERE route_student.value = state.student_id
            )
            AND EXISTS (
              SELECT 1 FROM json_each(config.data, '$.vehicles') AS vehicle
              WHERE json_extract(vehicle.value, '$.id') = json_extract(route.value, '$.vehicleId')
            )
            AND EXISTS (
              SELECT 1 FROM staff AS driver
              WHERE driver.app = state.app
                AND driver.id = json_extract(route.value, '$.driverId')
                AND CASE WHEN json_valid(driver.data) THEN
                  json_type(driver.data) = 'object' AND COALESCE(json_extract(driver.data, '$.deleted'), 0) = 0
                ELSE 0 END
            )
            AND EXISTS (
              SELECT 1
              FROM private_rosters AS roster, json_each(roster.data, '$.roster.students') AS student
              WHERE roster.app = state.app
                AND json_extract(student.value, '$.id') = state.student_id
                AND length(state.date) = 10
                AND strftime('%Y-%m-%d', state.date) = state.date
                AND json_extract(student.value, '$.start') <= substr(state.date, 1, 7)
                AND (
                  COALESCE(json_extract(student.value, '$.end'), '') = ''
                  OR json_extract(student.value, '$.end') > substr(state.date, 1, 7)
                )
            )
        )
        OR EXISTS (
          SELECT 1
          FROM transport_configs AS config, json_each(config.data, '$.routes') AS route
          WHERE config.app = state.app
            AND json_extract(route.value, '$.id') = state.route_id
            AND json_extract(route.value, '$.driverId') = OLD.id
        )
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'BOARDING_LOCK');
END;

CREATE TRIGGER IF NOT EXISTS trg_transport_staff_delete_guard
BEFORE DELETE ON staff
WHEN OLD.app = 'task'
  AND CASE WHEN json_valid(OLD.data) THEN
    json_type(OLD.data) = 'object' AND COALESCE(json_extract(OLD.data, '$.deleted'), 0) = 0
  ELSE 0 END
  AND EXISTS (
    SELECT 1
    FROM transport_states AS state
    WHERE state.app = OLD.app AND state.status = 'boarded'
      AND (
        NOT EXISTS (
          SELECT 1
          FROM transport_configs AS config, json_each(config.data, '$.routes') AS route
          WHERE config.app = state.app
            AND json_extract(route.value, '$.id') = state.route_id
            AND json_extract(route.value, '$.active') = 1
            AND EXISTS (
              SELECT 1 FROM json_each(route.value, '$.days') AS day
              WHERE CAST(day.value AS INTEGER) = CAST(strftime('%w', state.date) AS INTEGER)
            )
            AND EXISTS (
              SELECT 1
              FROM json_each(route.value, '$.stops') AS stop,
                   json_each(stop.value, '$.studentIds') AS route_student
              WHERE route_student.value = state.student_id
            )
            AND EXISTS (
              SELECT 1 FROM json_each(config.data, '$.vehicles') AS vehicle
              WHERE json_extract(vehicle.value, '$.id') = json_extract(route.value, '$.vehicleId')
            )
            AND EXISTS (
              SELECT 1 FROM staff AS driver
              WHERE driver.app = state.app
                AND driver.id = json_extract(route.value, '$.driverId')
                AND CASE WHEN json_valid(driver.data) THEN
                  json_type(driver.data) = 'object' AND COALESCE(json_extract(driver.data, '$.deleted'), 0) = 0
                ELSE 0 END
            )
            AND EXISTS (
              SELECT 1
              FROM private_rosters AS roster, json_each(roster.data, '$.roster.students') AS student
              WHERE roster.app = state.app
                AND json_extract(student.value, '$.id') = state.student_id
                AND length(state.date) = 10
                AND strftime('%Y-%m-%d', state.date) = state.date
                AND json_extract(student.value, '$.start') <= substr(state.date, 1, 7)
                AND (
                  COALESCE(json_extract(student.value, '$.end'), '') = ''
                  OR json_extract(student.value, '$.end') > substr(state.date, 1, 7)
                )
            )
        )
        OR EXISTS (
          SELECT 1
          FROM transport_configs AS config, json_each(config.data, '$.routes') AS route
          WHERE config.app = state.app
            AND json_extract(route.value, '$.id') = state.route_id
            AND json_extract(route.value, '$.driverId') = OLD.id
        )
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'BOARDING_LOCK');
END;

-- 구형 Pages나 generic /sync 경로로 직원을 비활성화해도 기존 개인 링크가 나중에
-- 직원 재등록과 함께 되살아나지 않도록, 직원 tombstone과 같은 statement에서 해지한다.
CREATE TRIGGER IF NOT EXISTS trg_transport_staff_revoke_after_update
AFTER UPDATE OF data ON staff
WHEN OLD.app = 'task'
  AND CASE WHEN json_valid(OLD.data) THEN
    json_type(OLD.data) = 'object' AND COALESCE(json_extract(OLD.data, '$.deleted'), 0) = 0
  ELSE 0 END
  AND CASE WHEN json_valid(NEW.data) THEN
    json_type(NEW.data) <> 'object' OR COALESCE(json_extract(NEW.data, '$.deleted'), 0) <> 0
  ELSE 1 END
BEGIN
  UPDATE tokens SET revoked = 1 WHERE app = NEW.app AND staff_id = NEW.id;
  UPDATE bootstrap_codes SET revoked = 1 WHERE app = NEW.app AND staff_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_transport_staff_revoke_after_delete
AFTER DELETE ON staff
WHEN OLD.app = 'task'
BEGIN
  UPDATE tokens SET revoked = 1 WHERE app = OLD.app AND staff_id = OLD.id;
  UPDATE bootstrap_codes SET revoked = 1 WHERE app = OLD.app AND staff_id = OLD.id;
END;

-- 모든 학생의 결석 수업과 보강 일정을 잇는 운영 원장.
-- 이름·전화·보호자·상담 메모는 저장하지 않고 stable ID만 보관한다.
CREATE TABLE IF NOT EXISTS makeup_cases (
  app                         TEXT    NOT NULL CHECK (app = 'task'),
  case_id                     TEXT    NOT NULL,
  student_id                  TEXT    NOT NULL,
  source_task_id              TEXT    NOT NULL,
  source_date                 TEXT    NOT NULL CHECK (
    length(source_date) = 10 AND strftime('%Y-%m-%d', source_date) = source_date
  ),
  source_teacher_id           TEXT    NOT NULL,
  consumption_group_id        TEXT    NOT NULL,
  status                      TEXT    NOT NULL CHECK (status IN (
    'review_pending','reviewed','awaiting_parent','confirmed','completed','cancelled'
  )),
  revision                    INTEGER NOT NULL CHECK (revision >= 1),
  proposed_start_at           TEXT,
  proposed_end_at             TEXT,
  proposed_staff_id           TEXT,
  confirmed_start_at          TEXT,
  confirmed_end_at            TEXT,
  confirmed_staff_id          TEXT,
  completed_at                INTEGER,
  completed_by                TEXT,
  cancelled_at                INTEGER,
  cancelled_by                TEXT,
  reason                      TEXT CHECK (reason IS NULL OR reason IN (
    'policy_ineligible','already_resolved','parent_declined',
    'schedule_unavailable','student_inactive','other'
  )),
  notification_needed         INTEGER NOT NULL DEFAULT 0 CHECK (notification_needed IN (0,1)),
  notification_event          TEXT,
  notification_event_revision INTEGER NOT NULL DEFAULT 0 CHECK (notification_event_revision >= 0),
  history                     TEXT    NOT NULL CHECK (json_valid(history)),
  created_at                  INTEGER NOT NULL,
  updated_at                  INTEGER NOT NULL,
  PRIMARY KEY (app, case_id),
  UNIQUE (app, source_task_id, source_date),
  UNIQUE (app, consumption_group_id),
  CHECK (
    (proposed_start_at IS NULL AND proposed_end_at IS NULL AND proposed_staff_id IS NULL)
    OR (
      proposed_start_at IS NOT NULL AND proposed_end_at IS NOT NULL AND proposed_staff_id IS NOT NULL
      AND length(proposed_start_at) = 25 AND length(proposed_end_at) = 25
      AND substr(proposed_start_at, 11, 1) = 'T' AND substr(proposed_end_at, 11, 1) = 'T'
      AND substr(proposed_start_at, 20, 6) = '+09:00' AND substr(proposed_end_at, 20, 6) = '+09:00'
      AND substr(proposed_start_at, 1, 10) = substr(proposed_end_at, 1, 10)
      AND proposed_start_at < proposed_end_at
    )
  ),
  CHECK (
    (confirmed_start_at IS NULL AND confirmed_end_at IS NULL AND confirmed_staff_id IS NULL)
    OR (
      confirmed_start_at IS NOT NULL AND confirmed_end_at IS NOT NULL AND confirmed_staff_id IS NOT NULL
      AND length(confirmed_start_at) = 25 AND length(confirmed_end_at) = 25
      AND substr(confirmed_start_at, 11, 1) = 'T' AND substr(confirmed_end_at, 11, 1) = 'T'
      AND substr(confirmed_start_at, 20, 6) = '+09:00' AND substr(confirmed_end_at, 20, 6) = '+09:00'
      AND substr(confirmed_start_at, 1, 10) = substr(confirmed_end_at, 1, 10)
      AND confirmed_start_at < confirmed_end_at
    )
  ),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL AND completed_by IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL)),
  CHECK (
    notification_needed = 0 OR (
      notification_event IN ('proposal','confirmed','cancelled')
      AND notification_event_revision >= 1 AND notification_event_revision <= revision
    )
  )
);
CREATE INDEX IF NOT EXISTS idx_makeup_status
  ON makeup_cases(app, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_makeup_student
  ON makeup_cases(app, student_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_makeup_staff_time
  ON makeup_cases(app, confirmed_staff_id, confirmed_start_at, confirmed_end_at);
CREATE INDEX IF NOT EXISTS idx_makeup_student_time
  ON makeup_cases(app, student_id, confirmed_start_at, confirmed_end_at);

-- 보강 수업 자체가 결석된 뒤 새 일정을 잡을 때의 append-only 감사 원장.
-- 기존 결석 출결은 지우지 않고 재보강으로 일정이 이동된 정확한 출결 키만
-- 이후 일정 기록 검증에서 제외한다.
CREATE TABLE IF NOT EXISTS makeup_absence_retries (
  app                 TEXT NOT NULL CHECK (app = 'task'),
  case_id             TEXT NOT NULL,
  revision            INTEGER NOT NULL CHECK (revision >= 1),
  lesson_task_id      TEXT NOT NULL,
  check_key           TEXT NOT NULL,
  previous_date       TEXT NOT NULL CHECK (
    length(previous_date) = 10 AND strftime('%Y-%m-%d', previous_date) = previous_date
  ),
  previous_start_time TEXT NOT NULL CHECK (
    length(previous_start_time) = 5 AND previous_start_time GLOB '[0-2][0-9]:[0-5][0-9]' AND previous_start_time < '24:00'
  ),
  previous_end_time   TEXT NOT NULL CHECK (
    length(previous_end_time) = 5 AND previous_end_time GLOB '[0-2][0-9]:[0-5][0-9]' AND previous_end_time < '24:00'
  ),
  previous_staff_id   TEXT NOT NULL,
  attendance_status   TEXT NOT NULL CHECK (attendance_status = 'A'),
  created_at          INTEGER NOT NULL,
  created_by          TEXT NOT NULL,
  PRIMARY KEY (app, case_id, revision),
  UNIQUE (app, case_id, lesson_task_id, check_key)
);
CREATE INDEX IF NOT EXISTS idx_makeup_absence_retries_check
  ON makeup_absence_retries(app, lesson_task_id, check_key);

CREATE TRIGGER IF NOT EXISTS trg_makeup_confirmed_time_insert
BEFORE INSERT ON makeup_cases
WHEN NEW.status IN ('confirmed','completed') AND EXISTS (
  SELECT 1 FROM makeup_cases AS other
  WHERE other.app = NEW.app AND other.status IN ('confirmed','completed') AND other.case_id <> NEW.case_id
    AND other.confirmed_start_at < NEW.confirmed_end_at
    AND NEW.confirmed_start_at < other.confirmed_end_at
    AND other.student_id = NEW.student_id
)
BEGIN
  SELECT RAISE(ABORT, 'MAKEUP_TIME_CONFLICT');
END;

CREATE TRIGGER IF NOT EXISTS trg_makeup_confirmed_time_update
BEFORE UPDATE OF status,confirmed_start_at,confirmed_end_at,confirmed_staff_id,student_id ON makeup_cases
WHEN NEW.status IN ('confirmed','completed') AND EXISTS (
  SELECT 1 FROM makeup_cases AS other
  WHERE other.app = NEW.app AND other.status IN ('confirmed','completed') AND other.case_id <> NEW.case_id
    AND other.confirmed_start_at < NEW.confirmed_end_at
    AND NEW.confirmed_start_at < other.confirmed_end_at
    AND other.student_id = NEW.student_id
)
BEGIN
  SELECT RAISE(ABORT, 'MAKEUP_TIME_CONFLICT');
END;

-- 학생 일정 충돌 쓰기를 학생별로 직렬화하기 위한 CAS revision 원장이다.
-- 이름·학교·학년·연락처 같은 개인정보는 저장하지 않는다.
CREATE TABLE IF NOT EXISTS student_schedule_revisions (
  app        TEXT    NOT NULL CHECK (app = 'task'),
  student_id TEXT    NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app, student_id)
);

-- 보강이 실제 일정에 들어올 때만 해당 학생의 일정 revision을 한 번 올린다.
CREATE TRIGGER IF NOT EXISTS trg_makeup_schedule_revision_insert
AFTER INSERT ON makeup_cases
WHEN NEW.status IN ('confirmed', 'completed')
BEGIN
  INSERT INTO student_schedule_revisions(app, student_id, revision, updated_at)
  VALUES(NEW.app, NEW.student_id, 1, NEW.updated_at)
  ON CONFLICT(app, student_id) DO UPDATE SET
    revision = student_schedule_revisions.revision + 1,
    updated_at = excluded.updated_at;
END;

-- 활성 보강의 학생·상태·시간이 바뀌면 이전/새 학생 캐시를 모두 무효화한다.
-- 학생이 같으면 두 번째 INSERT를 생략해 한 변경당 한 번만 증가시킨다.
CREATE TRIGGER IF NOT EXISTS trg_makeup_schedule_revision_update
AFTER UPDATE OF student_id, status, confirmed_start_at, confirmed_end_at ON makeup_cases
WHEN (
  OLD.student_id IS NOT NEW.student_id
  OR OLD.status IS NOT NEW.status
  OR OLD.confirmed_start_at IS NOT NEW.confirmed_start_at
  OR OLD.confirmed_end_at IS NOT NEW.confirmed_end_at
) AND (
  OLD.status IN ('confirmed', 'completed')
  OR NEW.status IN ('confirmed', 'completed')
)
BEGIN
  INSERT INTO student_schedule_revisions(app, student_id, revision, updated_at)
  VALUES(OLD.app, OLD.student_id, 1, NEW.updated_at)
  ON CONFLICT(app, student_id) DO UPDATE SET
    revision = student_schedule_revisions.revision + 1,
    updated_at = excluded.updated_at;

  INSERT INTO student_schedule_revisions(app, student_id, revision, updated_at)
  SELECT NEW.app, NEW.student_id, 1, NEW.updated_at
  WHERE NEW.app IS NOT OLD.app OR NEW.student_id IS NOT OLD.student_id
  ON CONFLICT(app, student_id) DO UPDATE SET
    revision = student_schedule_revisions.revision + 1,
    updated_at = excluded.updated_at;
END;
-- API 실수나 직접 쓰기로도 원장/타 담당자가 완료자로 기록될 수 없다.
CREATE TRIGGER IF NOT EXISTS trg_makeup_complete_assignee
BEFORE UPDATE OF status,completed_by ON makeup_cases
WHEN NEW.status = 'completed' AND (
  OLD.status <> 'confirmed'
  OR NEW.confirmed_staff_id IS NOT OLD.confirmed_staff_id
  OR OLD.confirmed_staff_id IS NULL
  OR NEW.completed_by IS NULL
  OR NEW.completed_by <> OLD.confirmed_staff_id
)
BEGIN
  SELECT RAISE(ABORT, 'MAKEUP_COMPLETE_ASSIGNEE');
END;

-- 지정한 학생·수업에만 여는 회차권. 월제 수업은 행을 만들지 않는다.
-- 금액·결제·연락처·자유 메모는 저장하지 않고 수업 사용 횟수만 관리한다.
CREATE TABLE IF NOT EXISTS session_packs (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  pack_id               TEXT    NOT NULL,
  student_id            TEXT    NOT NULL,
  lesson_task_id        TEXT    NOT NULL,
  task_owner            TEXT    NOT NULL,
  lesson_assignment_key TEXT    NOT NULL CHECK (length(lesson_assignment_key) BETWEEN 1 AND 256),
  student_identity_hash TEXT    NOT NULL CHECK (length(student_identity_hash) = 64),
  task_identity_hash    TEXT    NOT NULL CHECK (length(task_identity_hash) = 64),
  total_sessions        INTEGER NOT NULL CHECK (total_sessions BETWEEN 1 AND 200),
  valid_from            TEXT    NOT NULL CHECK (
    length(valid_from) = 10 AND strftime('%Y-%m-%d', valid_from) = valid_from
  ),
  expires_on            TEXT    NOT NULL CHECK (
    length(expires_on) = 10 AND strftime('%Y-%m-%d', expires_on) = expires_on
    AND expires_on >= valid_from
  ),
  deduction_policy      TEXT    NOT NULL CHECK (deduction_policy = 'recommended_v1'),
  status                TEXT    NOT NULL CHECK (status IN ('active','closed')),
  revision              INTEGER NOT NULL CHECK (revision >= 1),
  created_at            INTEGER NOT NULL,
  created_by            TEXT    NOT NULL,
  updated_at            INTEGER NOT NULL,
  updated_by            TEXT    NOT NULL,
  closed_at             INTEGER,
  closed_by             TEXT,
  PRIMARY KEY (app, pack_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_session_packs_one_active
  ON session_packs(app, student_id, lesson_task_id)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_session_packs_student
  ON session_packs(app, student_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_session_packs_owner
  ON session_packs(app, task_owner, updated_at);

CREATE TABLE IF NOT EXISTS session_pack_usage (
  app                  TEXT    NOT NULL CHECK (app = 'task'),
  entry_id             TEXT    NOT NULL,
  pack_id              TEXT    NOT NULL,
  expected_revision    INTEGER NOT NULL CHECK (expected_revision >= 1),
  source_type          TEXT    NOT NULL CHECK (source_type IN ('regular','makeup','adjustment')),
  source_ref           TEXT    NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 200),
  source_date          TEXT    CHECK (
    source_date IS NULL OR (length(source_date) = 10 AND strftime('%Y-%m-%d', source_date) = source_date)
  ),
  attendance_event     TEXT    NOT NULL CHECK (attendance_event IN (
    'present','late','approved_absence','same_day','no_show','academy_cancel',
    'makeup_completed','manual_adjustment'
  )),
  delta                INTEGER NOT NULL CHECK (delta BETWEEN -200 AND 200),
  consumption_group_id TEXT,
  reason_code          TEXT,
  actor_id             TEXT    NOT NULL,
  created_at           INTEGER NOT NULL,
  PRIMARY KEY (app, entry_id),
  UNIQUE (app, source_type, source_ref),
  FOREIGN KEY (app, pack_id) REFERENCES session_packs(app, pack_id)
);

CREATE INDEX IF NOT EXISTS idx_session_pack_usage_pack
  ON session_pack_usage(app, pack_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_pack_usage_one_consumption
  ON session_pack_usage(app, pack_id, consumption_group_id)
  WHERE delta > 0 AND consumption_group_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS trg_session_pack_usage_guard
BEFORE INSERT ON session_pack_usage
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM session_packs AS pack
    WHERE pack.app = NEW.app AND pack.pack_id = NEW.pack_id AND pack.status = 'active'
  ) THEN RAISE(ABORT, 'SESSION_PACK_NOT_ACTIVE') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM session_packs AS pack
    WHERE pack.app = NEW.app AND pack.pack_id = NEW.pack_id
      AND pack.revision = NEW.expected_revision
  ) THEN RAISE(ABORT, 'SESSION_PACK_REVISION_CONFLICT') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM session_packs AS pack
    JOIN tasks AS task
      ON task.app = pack.app AND task.id = pack.lesson_task_id
    JOIN staff AS teacher
      ON teacher.app = pack.app AND teacher.id = pack.task_owner
    JOIN private_rosters AS roster
      ON roster.app = pack.app
    WHERE pack.app = NEW.app AND pack.pack_id = NEW.pack_id
      AND task.owner = pack.task_owner
      AND json_valid(task.data)
      AND json_type(task.data) = 'object'
      AND json_extract(task.data, '$.id') = pack.lesson_task_id
      AND json_extract(task.data, '$.studentId') = pack.student_id
      AND json_extract(task.data, '$.staffId') = pack.task_owner
      AND COALESCE(json_extract(task.data, '$.deleted'), 0) = 0
      AND (
        json_extract(task.data, '$.taskKind') = 'lesson_instruction'
        OR COALESCE(json_extract(task.data, '$.lessonFormVersion'), 0) <> 0
        OR COALESCE(json_extract(task.data, '$.intakeVersion'), 0) <> 0
      )
      AND CAST(COALESCE(
        NULLIF(json_extract(task.data, '$.lessonAssignmentKey'), ''),
        NULLIF(json_extract(task.data, '$.lessonDedupeKey'), ''),
        json_extract(task.data, '$.id')
      ) AS TEXT) = pack.lesson_assignment_key
      AND json_valid(teacher.data)
      AND json_type(teacher.data) = 'object'
      AND COALESCE(json_extract(teacher.data, '$.deleted'), 0) = 0
      AND json_valid(roster.data)
      AND json_type(roster.data) = 'object'
      AND EXISTS (
        SELECT 1 FROM json_each(roster.data, '$.roster.students') AS student
        WHERE json_type(student.value) = 'object'
          AND json_extract(student.value, '$.id') = pack.student_id
          AND json_extract(student.value, '$.start') <= strftime('%Y-%m', 'now', '+9 hours')
          AND (
            COALESCE(json_extract(student.value, '$.end'), '') = ''
            OR strftime('%Y-%m', 'now', '+9 hours') < json_extract(student.value, '$.end')
          )
      )
  ) THEN RAISE(ABORT, 'SESSION_PACK_IDENTITY_MISMATCH') END;
  SELECT CASE WHEN NEW.source_type <> 'adjustment' AND NOT EXISTS (
    SELECT 1 FROM session_packs AS pack
    WHERE pack.app = NEW.app AND pack.pack_id = NEW.pack_id
      AND NEW.source_date BETWEEN pack.valid_from AND pack.expires_on
  ) THEN RAISE(ABORT, 'SESSION_PACK_DATE_OUT_OF_RANGE') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM session_packs AS pack
    WHERE pack.app = NEW.app AND pack.pack_id = NEW.pack_id
      AND (SELECT COALESCE(SUM(delta), 0) FROM session_pack_usage
           WHERE app = NEW.app AND pack_id = NEW.pack_id) + NEW.delta
          BETWEEN 0 AND pack.total_sessions
  ) THEN RAISE(ABORT, 'SESSION_PACK_BALANCE_INVALID') END;
END;

-- 보강 완료 UPDATE 바로 다음 문장만 makeup 사용 원장을 쓸 수 있다. D1 batch에서
-- 첫 CAS가 0건이면 changes()가 0이므로 두 번째 문장이 실패하고 전체 batch가 롤백된다.
CREATE TRIGGER IF NOT EXISTS trg_session_pack_makeup_usage_guard
BEFORE INSERT ON session_pack_usage
WHEN NEW.source_type = 'makeup' AND NEW.reason_code = 'makeup_atomic_v1'
BEGIN
  SELECT CASE WHEN changes() <> 1
    THEN RAISE(ABORT, 'MAKEUP_REVISION_CONFLICT') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM makeup_cases AS item
    WHERE item.app = NEW.app AND item.case_id = NEW.source_ref
      AND item.status = 'completed'
      AND item.consumption_group_id = NEW.consumption_group_id
      AND item.completed_by = NEW.actor_id
  ) THEN RAISE(ABORT, 'MAKEUP_USAGE_EVIDENCE_INVALID') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_session_pack_usage_revision
AFTER INSERT ON session_pack_usage
BEGIN
  UPDATE session_packs
  SET revision = revision + 1, updated_at = NEW.created_at, updated_by = NEW.actor_id
  WHERE app = NEW.app AND pack_id = NEW.pack_id AND revision = NEW.expected_revision;
END;

CREATE TRIGGER IF NOT EXISTS trg_session_pack_usage_no_update
BEFORE UPDATE ON session_pack_usage
BEGIN
  SELECT RAISE(ABORT, 'SESSION_PACK_LEDGER_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_session_pack_usage_no_delete
BEFORE DELETE ON session_pack_usage
BEGIN
  SELECT RAISE(ABORT, 'SESSION_PACK_LEDGER_APPEND_ONLY');
END;

-- 담당자 이전은 task CAS와 활성 회차권 CAS를 한 D1 batch에서 묶는다. 민감정보가
-- 없는 guard 행은 감사 원장으로 남기며 task/pack 중 하나라도 0건이면 batch 전체를 중단한다.
CREATE TABLE IF NOT EXISTS session_pack_transfer_guards (
  app                         TEXT    NOT NULL CHECK (app = 'task'),
  transfer_id                 TEXT    NOT NULL,
  lesson_task_id              TEXT    NOT NULL,
  pack_id                     TEXT,
  expected_owner              TEXT    NOT NULL,
  expected_assignment_key     TEXT    NOT NULL,
  expected_task_identity_hash TEXT    NOT NULL CHECK (length(expected_task_identity_hash) = 64),
  expected_revision           INTEGER,
  expected_task_updated_at    INTEGER NOT NULL,
  previous_changes            INTEGER NOT NULL,
  created_at                  INTEGER NOT NULL,
  PRIMARY KEY (app, transfer_id)
);

CREATE TRIGGER IF NOT EXISTS trg_session_pack_transfer_guard
BEFORE INSERT ON session_pack_transfer_guards
BEGIN
  SELECT CASE WHEN NEW.previous_changes <> 1 AND NEW.pack_id IS NULL
    THEN RAISE(ABORT, 'SESSION_PACK_TRANSFER_TASK_CONFLICT') END;
  SELECT CASE WHEN NEW.previous_changes <> 1 AND NEW.pack_id IS NOT NULL
    THEN RAISE(ABORT, 'SESSION_PACK_TRANSFER_PACK_CONFLICT') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tasks AS task
    WHERE task.app = NEW.app AND task.id = NEW.lesson_task_id
      AND task.owner = NEW.expected_owner AND task.updated_at = NEW.expected_task_updated_at
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_extract(task.data, '$.id') = NEW.lesson_task_id
      AND json_extract(task.data, '$.staffId') = NEW.expected_owner
      AND COALESCE(json_extract(task.data, '$.deleted'), 0) = 0
      AND CAST(COALESCE(
        NULLIF(json_extract(task.data, '$.lessonAssignmentKey'), ''),
        NULLIF(json_extract(task.data, '$.lessonDedupeKey'), ''),
        json_extract(task.data, '$.id')
      ) AS TEXT) = NEW.expected_assignment_key
  ) THEN RAISE(ABORT, 'SESSION_PACK_TRANSFER_IDENTITY_CONFLICT') END;
  SELECT CASE WHEN NEW.pack_id IS NULL AND EXISTS (
    SELECT 1 FROM session_packs AS pack
    WHERE pack.app = NEW.app AND pack.lesson_task_id = NEW.lesson_task_id AND pack.status = 'active'
  ) THEN RAISE(ABORT, 'SESSION_PACK_TRANSFER_PACK_CONFLICT') END;
  SELECT CASE WHEN NEW.pack_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM session_packs AS pack
    JOIN tasks AS task ON task.app = pack.app AND task.id = pack.lesson_task_id
    WHERE pack.app = NEW.app AND pack.pack_id = NEW.pack_id
      AND pack.lesson_task_id = NEW.lesson_task_id AND pack.status = 'active'
      AND pack.task_owner = NEW.expected_owner
      AND pack.lesson_assignment_key = NEW.expected_assignment_key
      AND pack.task_identity_hash = NEW.expected_task_identity_hash
      AND pack.revision = NEW.expected_revision
      AND task.owner = pack.task_owner
      AND json_extract(task.data, '$.studentId') = pack.student_id
  ) THEN RAISE(ABORT, 'SESSION_PACK_TRANSFER_PACK_CONFLICT') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_session_pack_transfer_guard_no_update
BEFORE UPDATE ON session_pack_transfer_guards
BEGIN
  SELECT RAISE(ABORT, 'SESSION_PACK_TRANSFER_GUARD_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_session_pack_transfer_guard_no_delete
BEFORE DELETE ON session_pack_transfer_guards
BEGIN
  SELECT RAISE(ABORT, 'SESSION_PACK_TRANSFER_GUARD_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_session_pack_immutable
BEFORE UPDATE ON session_packs
WHEN NEW.app IS NOT OLD.app
  OR NEW.pack_id IS NOT OLD.pack_id
  OR NEW.student_id IS NOT OLD.student_id
  OR NEW.lesson_task_id IS NOT OLD.lesson_task_id
  OR NEW.task_owner IS NOT OLD.task_owner
  OR NEW.lesson_assignment_key IS NOT OLD.lesson_assignment_key
  OR NEW.student_identity_hash IS NOT OLD.student_identity_hash
  OR NEW.task_identity_hash IS NOT OLD.task_identity_hash
  OR NEW.total_sessions IS NOT OLD.total_sessions
  OR NEW.valid_from IS NOT OLD.valid_from
  OR NEW.expires_on IS NOT OLD.expires_on
  OR NEW.deduction_policy IS NOT OLD.deduction_policy
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.created_by IS NOT OLD.created_by
BEGIN
  SELECT CASE WHEN (
    OLD.status = 'active' AND NEW.status = 'active'
    AND NEW.app IS OLD.app AND NEW.pack_id IS OLD.pack_id
    AND NEW.student_id IS OLD.student_id AND NEW.lesson_task_id IS OLD.lesson_task_id
    AND NEW.student_identity_hash IS OLD.student_identity_hash
    AND NEW.total_sessions IS OLD.total_sessions AND NEW.valid_from IS OLD.valid_from
    AND NEW.expires_on IS OLD.expires_on AND NEW.deduction_policy IS OLD.deduction_policy
    AND NEW.created_at IS OLD.created_at AND NEW.created_by IS OLD.created_by
    AND NEW.task_owner IS NOT OLD.task_owner
    AND NEW.lesson_assignment_key IS NOT OLD.lesson_assignment_key
    AND NEW.task_identity_hash IS NOT OLD.task_identity_hash
    AND changes() <> 1
  ) THEN RAISE(ABORT, 'SESSION_PACK_TRANSFER_TASK_CONFLICT') END;
  SELECT CASE WHEN NOT (
    OLD.status = 'active' AND NEW.status = 'active'
    AND NEW.app IS OLD.app
    AND NEW.pack_id IS OLD.pack_id
    AND NEW.student_id IS OLD.student_id
    AND NEW.lesson_task_id IS OLD.lesson_task_id
    AND NEW.student_identity_hash IS OLD.student_identity_hash
    AND NEW.total_sessions IS OLD.total_sessions
    AND NEW.valid_from IS OLD.valid_from
    AND NEW.expires_on IS OLD.expires_on
    AND NEW.deduction_policy IS OLD.deduction_policy
    AND NEW.created_at IS OLD.created_at
    AND NEW.created_by IS OLD.created_by
    AND NEW.task_owner IS NOT OLD.task_owner
    AND NEW.lesson_assignment_key IS NOT OLD.lesson_assignment_key
    AND NEW.task_identity_hash IS NOT OLD.task_identity_hash
    AND changes() = 1
    AND EXISTS (
      SELECT 1
      FROM tasks AS task
      JOIN staff AS teacher ON teacher.app = task.app AND teacher.id = NEW.task_owner
      WHERE task.app = NEW.app AND task.id = NEW.lesson_task_id
        AND task.owner = NEW.task_owner
        AND json_valid(task.data) AND json_type(task.data) = 'object'
        AND json_extract(task.data, '$.id') = NEW.lesson_task_id
        AND json_extract(task.data, '$.studentId') = NEW.student_id
        AND json_extract(task.data, '$.staffId') = NEW.task_owner
        AND CAST(COALESCE(
          NULLIF(json_extract(task.data, '$.lessonAssignmentKey'), ''),
          NULLIF(json_extract(task.data, '$.lessonDedupeKey'), ''),
          json_extract(task.data, '$.id')
        ) AS TEXT) = NEW.lesson_assignment_key
        AND task.updated_at <= NEW.updated_at
        AND json_valid(teacher.data) AND json_type(teacher.data) = 'object'
        AND COALESCE(json_extract(teacher.data, '$.deleted'), 0) = 0
    )
  ) THEN RAISE(ABORT, 'SESSION_PACK_IMMUTABLE') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_session_pack_transition
BEFORE UPDATE ON session_packs
WHEN NEW.revision <> OLD.revision + 1
  OR NEW.updated_at < OLD.updated_at
  OR NOT (
    NEW.status = OLD.status
    OR (OLD.status = 'active' AND NEW.status = 'closed')
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION_PACK_INVALID_TRANSITION');
END;

CREATE TRIGGER IF NOT EXISTS trg_session_pack_no_delete
BEFORE DELETE ON session_packs
BEGIN
  SELECT RAISE(ABORT, 'SESSION_PACK_APPEND_ONLY');
END;

-- 보호자 웹앱 초대·세션·정형 응답.
-- 원본 초대코드/세션토큰/전화번호는 저장하지 않는다. 한 세션은 한 stable studentId만 본다.
CREATE TABLE IF NOT EXISTS guardian_portal_access (
  app         TEXT    NOT NULL CHECK (app = 'task'),
  student_id  TEXT    NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  guardian_identity_hash TEXT CHECK (
    guardian_identity_hash IS NULL OR (
      length(guardian_identity_hash) = 64 AND guardian_identity_hash NOT GLOB '*[^0-9a-f]*'
    )
  ),
  accepted_at INTEGER,
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT    NOT NULL,
  scope_version INTEGER NOT NULL DEFAULT 1 CHECK (scope_version >= 1),
  CHECK (enabled = 0 OR guardian_identity_hash IS NOT NULL),
  PRIMARY KEY (app, student_id)
);

CREATE TABLE IF NOT EXISTS guardian_portal_codes (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  code_hash    TEXT    NOT NULL CHECK (length(code_hash) = 71 AND code_hash LIKE 'sha256:%'),
  student_id   TEXT    NOT NULL,
  guardian_identity_hash TEXT NOT NULL CHECK (length(guardian_identity_hash) = 64),
  access_updated_at INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  consumed_at  INTEGER,
  revoked      INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  issued_by    TEXT    NOT NULL,
  claim_id     TEXT CHECK (claim_id IS NULL OR length(claim_id) = 48),
  PRIMARY KEY (app, code_hash)
);
CREATE INDEX IF NOT EXISTS idx_guardian_portal_codes_student
  ON guardian_portal_codes(app, student_id, revoked, expires_at);

CREATE TABLE IF NOT EXISTS guardian_portal_sessions (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  token_hash   TEXT    NOT NULL CHECK (length(token_hash) = 71 AND token_hash LIKE 'sha256:%'),
  student_id   TEXT    NOT NULL,
  guardian_identity_hash TEXT NOT NULL CHECK (length(guardian_identity_hash) = 64),
  access_updated_at INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked      INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  PRIMARY KEY (app, token_hash)
);
CREATE INDEX IF NOT EXISTS idx_guardian_portal_sessions_student
  ON guardian_portal_sessions(app, student_id, revoked, expires_at);

CREATE TABLE IF NOT EXISTS guardian_portal_responses (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  response_id  TEXT    NOT NULL,
  student_id   TEXT    NOT NULL,
  object_type  TEXT    NOT NULL CHECK (object_type = 'makeup'),
  object_id    TEXT    NOT NULL,
  revision     INTEGER NOT NULL CHECK (revision >= 1),
  response     TEXT    NOT NULL CHECK (response IN ('accept', 'decline')),
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (app, response_id),
  UNIQUE (app, object_type, object_id, student_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_guardian_portal_responses_object
  ON guardian_portal_responses(app, object_type, object_id, created_at);

-- 철회 또는 동의 대상 보호자 identity 변경은 기존 초대·세션을 같은 DB
-- 쓰기 안에서 막는다. 휴대폰 번호가 바뀌면 새 보호자에게 기존 동의를 승계하지 않는다.
CREATE TRIGGER IF NOT EXISTS trg_guardian_portal_access_revoke
AFTER UPDATE OF enabled, guardian_identity_hash, scope_version ON guardian_portal_access
WHEN NEW.enabled = 0
  OR OLD.guardian_identity_hash IS NOT NEW.guardian_identity_hash
  OR OLD.scope_version IS NOT NEW.scope_version
BEGIN
  UPDATE guardian_portal_codes SET revoked=1
  WHERE app=NEW.app AND student_id=NEW.student_id AND revoked=0;
  UPDATE guardian_portal_sessions SET revoked=1
  WHERE app=NEW.app AND student_id=NEW.student_id AND revoked=0;
END;

-- 보호자 응답의 사전 SELECT와 INSERT 사이에 관리자가 일정을 바꾸는 경합도 DB가 막는다.
CREATE TRIGGER IF NOT EXISTS trg_guardian_portal_response_current
BEFORE INSERT ON guardian_portal_responses
WHEN NOT EXISTS (
  SELECT 1 FROM makeup_cases item
  WHERE item.app=NEW.app AND item.case_id=NEW.object_id AND item.student_id=NEW.student_id
    AND item.status='awaiting_parent' AND item.revision=NEW.revision
)
BEGIN
  SELECT RAISE(ABORT, 'PARENT_RESPONSE_STALE');
END;

-- decline이 먼저 저장됐으면 관리자 confirm이 같은 revision을 확정하지 못한다.
CREATE TRIGGER IF NOT EXISTS trg_makeup_parent_decline_confirm
BEFORE UPDATE OF status ON makeup_cases
WHEN OLD.status='awaiting_parent' AND NEW.status='confirmed' AND EXISTS (
  SELECT 1 FROM guardian_portal_responses response
  WHERE response.app=OLD.app AND response.object_type='makeup' AND response.object_id=OLD.case_id
    AND response.student_id=OLD.student_id AND response.revision=OLD.revision AND response.response='decline'
)
BEGIN
  SELECT RAISE(ABORT, 'PARENT_DECLINED');
END;

-- 보강·회차 운영 알림톡은 기존 수업 피드백 동의를 재사용하지 않는다.
CREATE TABLE IF NOT EXISTS guardian_ops_notification_consents (
  app                    TEXT    NOT NULL CHECK (app = 'task'),
  student_id             TEXT    NOT NULL,
  scope                  TEXT    NOT NULL CHECK (scope IN ('makeup','session')),
  consent                INTEGER NOT NULL DEFAULT 0 CHECK (consent IN (0,1)),
  guardian_identity_hash TEXT    NOT NULL CHECK (
    length(guardian_identity_hash) = 64 AND guardian_identity_hash NOT GLOB '*[^0-9a-f]*'
  ),
  updated_at             INTEGER NOT NULL,
  updated_by             TEXT    NOT NULL,
  PRIMARY KEY (app, student_id, scope)
);
CREATE INDEX IF NOT EXISTS idx_guardian_ops_consents_scope
  ON guardian_ops_notification_consents(app, scope, consent, student_id);

CREATE TABLE IF NOT EXISTS guardian_ops_notification_sends (
  app             TEXT    NOT NULL CHECK (app = 'task'),
  send_id         TEXT    NOT NULL,
  idempotency_key TEXT    NOT NULL CHECK (length(idempotency_key) = 64),
  event_type      TEXT    NOT NULL CHECK (event_type IN (
    'makeup_proposal','makeup_confirmed','makeup_cancelled','session_balance'
  )),
  source_id       TEXT    NOT NULL,
  source_revision INTEGER NOT NULL CHECK (source_revision >= 1),
  student_id      TEXT    NOT NULL,
  variables_hash  TEXT    NOT NULL CHECK (length(variables_hash) = 64),
  template_id     TEXT    NOT NULL,
  attempt_no      INTEGER NOT NULL CHECK (attempt_no >= 1),
  created_at      INTEGER NOT NULL,
  created_by      TEXT    NOT NULL,
  PRIMARY KEY (app, send_id),
  UNIQUE (app, idempotency_key),
  UNIQUE (app, event_type, source_id, source_revision, attempt_no)
);
CREATE INDEX IF NOT EXISTS idx_guardian_ops_sends_target
  ON guardian_ops_notification_sends(app, event_type, source_id, source_revision, attempt_no);
CREATE INDEX IF NOT EXISTS idx_guardian_ops_sends_day
  ON guardian_ops_notification_sends(app, created_at);

CREATE TABLE IF NOT EXISTS guardian_ops_notification_send_events (
  app                  TEXT    NOT NULL CHECK (app = 'task'),
  ledger_event_id      TEXT    NOT NULL,
  send_id              TEXT    NOT NULL,
  status               TEXT    NOT NULL CHECK (status IN ('accepted','rejected','unknown')),
  provider_group_id    TEXT,
  provider_message_id  TEXT,
  provider_status_code TEXT,
  safe_error_code      TEXT,
  created_at           INTEGER NOT NULL,
  PRIMARY KEY (app, ledger_event_id),
  UNIQUE (app, send_id),
  FOREIGN KEY (app, send_id) REFERENCES guardian_ops_notification_sends(app, send_id)
);
CREATE INDEX IF NOT EXISTS idx_guardian_ops_events_send
  ON guardian_ops_notification_send_events(app, send_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_guardian_ops_events_provider_message
  ON guardian_ops_notification_send_events(app, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS trg_guardian_ops_sends_no_update
BEFORE UPDATE ON guardian_ops_notification_sends
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_OPS_SEND_LEDGER_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_ops_sends_no_delete
BEFORE DELETE ON guardian_ops_notification_sends
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_OPS_SEND_LEDGER_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_ops_events_no_update
BEFORE UPDATE ON guardian_ops_notification_send_events
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_OPS_EVENT_LEDGER_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_ops_events_no_delete
BEFORE DELETE ON guardian_ops_notification_send_events
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_OPS_EVENT_LEDGER_APPEND_ONLY');
END;

-- 차량 승·하차 알림톡은 전화번호·문구 원문 없이 예약과 결과만 append-only로 보관한다.
CREATE TABLE IF NOT EXISTS transport_notification_sends (
  app             TEXT    NOT NULL CHECK (app = 'task'),
  send_id         TEXT    NOT NULL,
  idempotency_key TEXT    NOT NULL CHECK (length(idempotency_key) = 64),
  event_state     TEXT    NOT NULL CHECK (event_state IN ('boarded','dropped')),
  transport_date  TEXT    NOT NULL CHECK (
    COALESCE(length(transport_date) = 10 AND
      strftime('%Y-%m-%d', transport_date) = transport_date, 0) = 1
  ),
  route_id        TEXT    NOT NULL,
  student_id      TEXT    NOT NULL,
  source_revision INTEGER NOT NULL CHECK (source_revision >= 1),
  variables_hash  TEXT    NOT NULL CHECK (length(variables_hash) = 64),
  template_id     TEXT    NOT NULL,
  created_at      INTEGER NOT NULL,
  created_by      TEXT    NOT NULL,
  PRIMARY KEY (app, send_id),
  UNIQUE (app, idempotency_key),
  UNIQUE (app, transport_date, route_id, student_id, event_state, source_revision)
);
CREATE INDEX IF NOT EXISTS idx_transport_notification_sends_day
  ON transport_notification_sends(app, transport_date, route_id, created_at);

CREATE TABLE IF NOT EXISTS transport_notification_send_events (
  app                  TEXT    NOT NULL CHECK (app = 'task'),
  ledger_event_id      TEXT    NOT NULL,
  send_id              TEXT    NOT NULL,
  status               TEXT    NOT NULL CHECK (status IN ('accepted','rejected','unknown')),
  provider_group_id    TEXT,
  provider_message_id  TEXT,
  provider_status_code TEXT,
  safe_error_code      TEXT,
  created_at           INTEGER NOT NULL,
  PRIMARY KEY (app, ledger_event_id),
  UNIQUE (app, send_id),
  FOREIGN KEY (app, send_id) REFERENCES transport_notification_sends(app, send_id)
);
CREATE INDEX IF NOT EXISTS idx_transport_notification_events_send
  ON transport_notification_send_events(app, send_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_transport_notification_events_provider_message
  ON transport_notification_send_events(app, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- 개인 링크 선생님이 자기 학생을 배정 요청하고, 원장 승인만 실제 원생 담당자 목록을 바꾼다.
CREATE TABLE IF NOT EXISTS lesson_assignment_requests (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  request_key  TEXT    NOT NULL,
  staff_id     TEXT    NOT NULL,
  student_name TEXT    NOT NULL,
  grade        TEXT    NOT NULL,
  student_id   TEXT,
  revision     INTEGER NOT NULL CHECK (revision >= 1),
  status       TEXT    NOT NULL CHECK (status IN ('approval_waiting','approved','rejected','cancelled')),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  reviewed_at  INTEGER,
  reviewed_by  TEXT,
  review_note  TEXT,
  PRIMARY KEY (app, request_key)
);
CREATE INDEX IF NOT EXISTS idx_lesson_assignment_requests_staff
  ON lesson_assignment_requests(app, staff_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_lesson_assignment_requests_status
  ON lesson_assignment_requests(app, status, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lesson_assignment_requests_open_student
  ON lesson_assignment_requests(app, staff_id, student_id)
  WHERE status='approval_waiting' AND student_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_lesson_assignment_requests_open_legacy
  ON lesson_assignment_requests(app, staff_id, student_name, grade)
  WHERE status='approval_waiting' AND student_id IS NULL;

CREATE TRIGGER IF NOT EXISTS trg_transport_notification_sends_no_update
BEFORE UPDATE ON transport_notification_sends
BEGIN
  SELECT RAISE(ABORT, 'TRANSPORT_NOTIFICATION_SEND_LEDGER_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_transport_notification_sends_no_delete
BEFORE DELETE ON transport_notification_sends
BEGIN
  SELECT RAISE(ABORT, 'TRANSPORT_NOTIFICATION_SEND_LEDGER_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_transport_notification_events_no_update
BEFORE UPDATE ON transport_notification_send_events
BEGIN
  SELECT RAISE(ABORT, 'TRANSPORT_NOTIFICATION_EVENT_LEDGER_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_transport_notification_events_no_delete
BEFORE DELETE ON transport_notification_send_events
BEGIN
  SELECT RAISE(ABORT, 'TRANSPORT_NOTIFICATION_EVENT_LEDGER_APPEND_ONLY');
END;

-- 보호자 공개용 숙제·준비물은 내부 checks/task 메모와 물리적으로 분리한다.
-- 현재 projection은 CAS로 고치되 모든 공개/수정/철회 이력은 append-only event로 남긴다.
CREATE TABLE IF NOT EXISTS guardian_lesson_publications (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  publication_id        TEXT    NOT NULL,
  source_task_id        TEXT    NOT NULL,
  task_owner            TEXT    NOT NULL,
  student_id            TEXT    NOT NULL,
  student_identity_hash TEXT    NOT NULL CHECK (length(student_identity_hash) = 64),
  task_identity_hash    TEXT    NOT NULL CHECK (length(task_identity_hash) = 64),
  lesson_date           TEXT    NOT NULL CHECK (
    COALESCE(length(lesson_date) = 10 AND strftime('%Y-%m-%d', lesson_date) = lesson_date, 0) = 1
  ),
  status                TEXT    NOT NULL CHECK (status IN ('published','withdrawn')),
  public_homework       TEXT    NOT NULL CHECK (length(public_homework) <= 500),
  public_readiness      TEXT    NOT NULL CHECK (length(public_readiness) <= 500),
  revision              INTEGER NOT NULL CHECK (revision >= 1),
  updated_at            INTEGER NOT NULL,
  updated_by            TEXT    NOT NULL,
  student_visible       INTEGER NOT NULL DEFAULT 0 CHECK (student_visible IN (0,1)),
  CHECK (
    (status = 'published' AND (length(public_homework) > 0 OR length(public_readiness) > 0))
    OR (status = 'withdrawn' AND public_homework = '' AND public_readiness = '')
  ),
  PRIMARY KEY (app, publication_id),
  UNIQUE (app, task_identity_hash, lesson_date)
);
CREATE INDEX IF NOT EXISTS idx_guardian_lesson_publications_student
  ON guardian_lesson_publications(app, student_id, lesson_date, status);
CREATE INDEX IF NOT EXISTS idx_guardian_lesson_publications_owner
  ON guardian_lesson_publications(app, task_owner, lesson_date);

CREATE TABLE IF NOT EXISTS guardian_lesson_publication_events (
  app              TEXT    NOT NULL CHECK (app = 'task'),
  event_id         TEXT    NOT NULL,
  publication_id   TEXT    NOT NULL,
  revision         INTEGER NOT NULL CHECK (revision >= 1),
  event_type       TEXT    NOT NULL CHECK (event_type IN ('published','updated','withdrawn')),
  public_homework  TEXT    NOT NULL CHECK (length(public_homework) <= 500),
  public_readiness TEXT    NOT NULL CHECK (length(public_readiness) <= 500),
  created_at       INTEGER NOT NULL,
  created_by       TEXT    NOT NULL,
  student_visible  INTEGER NOT NULL DEFAULT 0 CHECK (student_visible IN (0,1)),
  PRIMARY KEY (app, event_id),
  UNIQUE (app, publication_id, revision),
  FOREIGN KEY (app, publication_id) REFERENCES guardian_lesson_publications(app, publication_id)
);

CREATE TRIGGER IF NOT EXISTS trg_guardian_lesson_publications_update
BEFORE UPDATE ON guardian_lesson_publications
WHEN NEW.publication_id IS NOT OLD.publication_id
  OR NEW.source_task_id IS NOT OLD.source_task_id
  OR NEW.task_owner IS NOT OLD.task_owner
  OR NEW.student_id IS NOT OLD.student_id
  OR NEW.student_identity_hash IS NOT OLD.student_identity_hash
  OR NEW.task_identity_hash IS NOT OLD.task_identity_hash
  OR NEW.lesson_date IS NOT OLD.lesson_date
  OR NEW.revision <> OLD.revision + 1
  OR NEW.updated_at <= OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_PUBLICATION_INVALID_TRANSITION');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_lesson_publications_no_delete
BEFORE DELETE ON guardian_lesson_publications
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_PUBLICATION_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_lesson_publication_events_no_update
BEFORE UPDATE ON guardian_lesson_publication_events
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_PUBLICATION_EVENT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_lesson_publication_events_no_delete
BEFORE DELETE ON guardian_lesson_publication_events
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_PUBLICATION_EVENT_APPEND_ONLY');
END;

-- 보호자 요청은 정해진 세 종류만 받으며 상세 자유문구·연락처·주소·첨부를 저장하지 않는다.
CREATE TABLE IF NOT EXISTS guardian_requests (
  app               TEXT    NOT NULL CHECK (app = 'task'),
  request_id        TEXT    NOT NULL,
  student_id        TEXT    NOT NULL,
  client_request_id TEXT    NOT NULL CHECK (
    length(client_request_id) BETWEEN 16 AND 64
    AND client_request_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  request_type      TEXT    NOT NULL CHECK (request_type IN (
    'consultation','schedule_check','info_correction'
  )),
  status            TEXT    NOT NULL CHECK (status IN ('open','resolved','dismissed')),
  revision          INTEGER NOT NULL CHECK (revision >= 1),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  resolved_at       INTEGER,
  resolved_by       TEXT,
  CHECK (
    (status = 'open' AND resolved_at IS NULL AND resolved_by IS NULL)
    OR (status IN ('resolved','dismissed') AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL)
  ),
  PRIMARY KEY (app, request_id),
  UNIQUE (app, student_id, client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_guardian_requests_status
  ON guardian_requests(app, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_guardian_requests_student
  ON guardian_requests(app, student_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_guardian_requests_open_type
  ON guardian_requests(app, student_id, request_type)
  WHERE status='open';

CREATE TABLE IF NOT EXISTS guardian_request_events (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  event_id     TEXT    NOT NULL,
  request_id   TEXT    NOT NULL,
  revision     INTEGER NOT NULL CHECK (revision >= 1),
  event_type   TEXT    NOT NULL CHECK (event_type IN ('submitted','resolved','dismissed')),
  created_at   INTEGER NOT NULL,
  created_by   TEXT    NOT NULL,
  PRIMARY KEY (app, event_id),
  UNIQUE (app, request_id, revision),
  FOREIGN KEY (app, request_id) REFERENCES guardian_requests(app, request_id)
);

CREATE TRIGGER IF NOT EXISTS trg_guardian_requests_rate_limit
BEFORE INSERT ON guardian_requests
WHEN NOT EXISTS (
    SELECT 1 FROM guardian_requests existing
    WHERE existing.app=NEW.app AND existing.student_id=NEW.student_id
      AND existing.client_request_id=NEW.client_request_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM guardian_requests existing_open
    WHERE existing_open.app=NEW.app AND existing_open.student_id=NEW.student_id
      AND existing_open.request_type=NEW.request_type AND existing_open.status='open'
  )
  AND (
    SELECT COUNT(*) FROM guardian_requests recent
    WHERE recent.app=NEW.app AND recent.student_id=NEW.student_id
      AND recent.created_at >= NEW.created_at - 86400000
  ) >= 5
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_REQUEST_RATE_LIMIT');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_requests_update
BEFORE UPDATE ON guardian_requests
WHEN NEW.request_id IS NOT OLD.request_id
  OR NEW.student_id IS NOT OLD.student_id
  OR NEW.client_request_id IS NOT OLD.client_request_id
  OR NEW.request_type IS NOT OLD.request_type
  OR NEW.created_at IS NOT OLD.created_at
  OR OLD.status <> 'open'
  OR NEW.status NOT IN ('resolved','dismissed')
  OR NEW.revision <> OLD.revision + 1
  OR NEW.updated_at <= OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_REQUEST_INVALID_TRANSITION');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_requests_no_delete
BEFORE DELETE ON guardian_requests
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_REQUEST_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_request_events_no_update
BEFORE UPDATE ON guardian_request_events
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_REQUEST_EVENT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_request_events_no_delete
BEFORE DELETE ON guardian_request_events
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_REQUEST_EVENT_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_guardian_portal_responses_no_update
BEFORE UPDATE ON guardian_portal_responses
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_PORTAL_RESPONSE_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_portal_responses_no_delete
BEFORE DELETE ON guardian_portal_responses
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_PORTAL_RESPONSE_APPEND_ONLY');
END;

-- 보호자 공지는 관리자만 작성·게시·종료하고 대상 학생의 활성 세션에는 공개 필드만 보낸다.
CREATE TABLE IF NOT EXISTS guardian_announcements (
  app                TEXT    NOT NULL CHECK (app = 'task'),
  announcement_id    TEXT    NOT NULL,
  title              TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  body               TEXT    NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  publish_date       TEXT    NOT NULL CHECK (
    COALESCE(length(publish_date) = 10 AND strftime('%Y-%m-%d', publish_date) = publish_date, 0) = 1
  ),
  expires_date       TEXT    NOT NULL CHECK (
    COALESCE(length(expires_date) = 10 AND strftime('%Y-%m-%d', expires_date) = expires_date, 0) = 1
    AND expires_date >= publish_date
  ),
  target_type        TEXT    NOT NULL CHECK (target_type IN ('all','students')),
  target_students    TEXT    NOT NULL CHECK (
    CASE WHEN json_valid(target_students) THEN
      json_type(target_students) = 'array'
      AND (
        (target_type = 'all' AND json_array_length(target_students) = 0)
        OR (target_type = 'students' AND json_array_length(target_students) BETWEEN 1 AND 200)
      )
    ELSE 0 END
  ),
  status             TEXT    NOT NULL CHECK (status IN ('draft','published','ended')),
  revision           INTEGER NOT NULL CHECK (revision >= 1),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  updated_by         TEXT    NOT NULL,
  PRIMARY KEY (app, announcement_id)
);
CREATE INDEX IF NOT EXISTS idx_guardian_announcements_active
  ON guardian_announcements(app, status, publish_date, expires_date);
CREATE INDEX IF NOT EXISTS idx_guardian_announcements_updated
  ON guardian_announcements(app, updated_at);

CREATE TABLE IF NOT EXISTS guardian_announcement_events (
  app                TEXT    NOT NULL CHECK (app = 'task'),
  event_id           TEXT    NOT NULL,
  announcement_id    TEXT    NOT NULL,
  revision           INTEGER NOT NULL CHECK (revision >= 1),
  event_type         TEXT    NOT NULL CHECK (event_type IN ('created','updated','published','ended')),
  status             TEXT    NOT NULL CHECK (status IN ('draft','published','ended')),
  title              TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  body               TEXT    NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  publish_date       TEXT    NOT NULL CHECK (
    COALESCE(length(publish_date) = 10 AND strftime('%Y-%m-%d', publish_date) = publish_date, 0) = 1
  ),
  expires_date       TEXT    NOT NULL CHECK (
    COALESCE(length(expires_date) = 10 AND strftime('%Y-%m-%d', expires_date) = expires_date, 0) = 1
    AND expires_date >= publish_date
  ),
  target_type        TEXT    NOT NULL CHECK (target_type IN ('all','students')),
  target_students    TEXT    NOT NULL CHECK (
    CASE WHEN json_valid(target_students) THEN
      json_type(target_students) = 'array'
      AND (
        (target_type = 'all' AND json_array_length(target_students) = 0)
        OR (target_type = 'students' AND json_array_length(target_students) BETWEEN 1 AND 200)
      )
    ELSE 0 END
  ),
  created_at         INTEGER NOT NULL,
  created_by         TEXT    NOT NULL,
  PRIMARY KEY (app, event_id),
  UNIQUE (app, announcement_id, revision),
  FOREIGN KEY (app, announcement_id) REFERENCES guardian_announcements(app, announcement_id),
  CHECK (
    (event_type IN ('created','updated') AND status = 'draft')
    OR (event_type = 'published' AND status = 'published')
    OR (event_type = 'ended' AND status = 'ended')
  )
);

CREATE TRIGGER IF NOT EXISTS trg_guardian_announcements_targets_insert
BEFORE INSERT ON guardian_announcements
WHEN CASE WHEN json_valid(NEW.target_students) THEN
  EXISTS (
    SELECT 1 FROM json_each(NEW.target_students) target
    WHERE target.type <> 'object'
      OR json_type(target.value, '$.id') <> 'text'
      OR length(json_extract(target.value, '$.id')) NOT BETWEEN 1 AND 128
      OR json_extract(target.value, '$.id') GLOB '*[^A-Za-z0-9_-]*'
      OR json_type(target.value, '$.identityHash') <> 'text'
      OR length(json_extract(target.value, '$.identityHash')) <> 64
      OR json_extract(target.value, '$.identityHash') GLOB '*[^a-f0-9]*'
      OR (SELECT COUNT(*) FROM json_each(target.value)) <> 2
  ) OR (
    SELECT COUNT(*) <> COUNT(DISTINCT json_extract(value, '$.id')) FROM json_each(NEW.target_students)
  )
ELSE 0 END
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_ANNOUNCEMENT_TARGET_INVALID');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_announcements_targets_update
BEFORE UPDATE ON guardian_announcements
WHEN CASE WHEN json_valid(NEW.target_students) THEN
  EXISTS (
    SELECT 1 FROM json_each(NEW.target_students) target
    WHERE target.type <> 'object'
      OR json_type(target.value, '$.id') <> 'text'
      OR length(json_extract(target.value, '$.id')) NOT BETWEEN 1 AND 128
      OR json_extract(target.value, '$.id') GLOB '*[^A-Za-z0-9_-]*'
      OR json_type(target.value, '$.identityHash') <> 'text'
      OR length(json_extract(target.value, '$.identityHash')) <> 64
      OR json_extract(target.value, '$.identityHash') GLOB '*[^a-f0-9]*'
      OR (SELECT COUNT(*) FROM json_each(target.value)) <> 2
  ) OR (
    SELECT COUNT(*) <> COUNT(DISTINCT json_extract(value, '$.id')) FROM json_each(NEW.target_students)
  )
ELSE 0 END
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_ANNOUNCEMENT_TARGET_INVALID');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_announcements_update
BEFORE UPDATE ON guardian_announcements
WHEN NEW.announcement_id IS NOT OLD.announcement_id
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.revision <> OLD.revision + 1
  OR NEW.updated_at <= OLD.updated_at
  OR NOT (
    (OLD.status = 'draft' AND NEW.status IN ('draft','published'))
    OR (OLD.status = 'published' AND NEW.status = 'ended')
  )
  OR (
    (NEW.title IS NOT OLD.title OR NEW.body IS NOT OLD.body
      OR NEW.publish_date IS NOT OLD.publish_date OR NEW.expires_date IS NOT OLD.expires_date
      OR NEW.target_type IS NOT OLD.target_type
      OR NEW.target_students IS NOT OLD.target_students)
    AND NOT (OLD.status = 'draft' AND NEW.status = 'draft')
  )
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_ANNOUNCEMENT_INVALID_TRANSITION');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_announcements_no_delete
BEFORE DELETE ON guardian_announcements
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_ANNOUNCEMENT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_announcement_events_no_update
BEFORE UPDATE ON guardian_announcement_events
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_ANNOUNCEMENT_EVENT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_guardian_announcement_events_no_delete
BEFORE DELETE ON guardian_announcement_events
BEGIN
  SELECT RAISE(ABORT, 'GUARDIAN_ANNOUNCEMENT_EVENT_APPEND_ONLY');
END;

-- 학생 웹앱은 보호자 인증과 분리된 stable studentId 전용 읽기 세션을 사용한다.
CREATE TABLE IF NOT EXISTS student_portal_access (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  student_id            TEXT    NOT NULL,
  enabled               INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  student_identity_hash TEXT CHECK (
    student_identity_hash IS NULL OR (
      length(student_identity_hash) = 64 AND student_identity_hash NOT GLOB '*[^a-f0-9]*'
    )
  ),
  guardian_identity_hash TEXT CHECK (
    guardian_identity_hash IS NULL OR (
      length(guardian_identity_hash) = 64 AND guardian_identity_hash NOT GLOB '*[^a-f0-9]*'
    )
  ),
  scope_version         INTEGER NOT NULL DEFAULT 1 CHECK (scope_version = 1),
  accepted_at           INTEGER,
  updated_at            INTEGER NOT NULL,
  updated_by            TEXT    NOT NULL,
  effective_scope_version INTEGER NOT NULL DEFAULT 1 CHECK (effective_scope_version IN (1,2)),
  scope_confirmed_at    INTEGER CHECK (scope_confirmed_at IS NULL OR scope_confirmed_at>0),
  self_check_enabled    INTEGER NOT NULL DEFAULT 0 CHECK (self_check_enabled IN (0,1)),
  self_check_confirmed_at INTEGER CHECK (self_check_confirmed_at IS NULL OR self_check_confirmed_at>0),
  CHECK (enabled = 0 OR (
    student_identity_hash IS NOT NULL AND guardian_identity_hash IS NOT NULL
    AND scope_version = 1 AND accepted_at IS NOT NULL
  )),
  PRIMARY KEY (app, student_id)
);

CREATE TABLE IF NOT EXISTS student_portal_codes (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  code_hash             TEXT    NOT NULL CHECK (length(code_hash) = 71 AND code_hash LIKE 'sha256:%'),
  student_id            TEXT    NOT NULL,
  student_identity_hash TEXT    NOT NULL CHECK (length(student_identity_hash) = 64),
  guardian_identity_hash TEXT   NOT NULL CHECK (length(guardian_identity_hash) = 64),
  scope_version         INTEGER NOT NULL CHECK (scope_version = 1),
  access_updated_at     INTEGER NOT NULL,
  created_at            INTEGER NOT NULL,
  expires_at            INTEGER NOT NULL,
  consumed_at           INTEGER,
  revoked               INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  issued_by             TEXT    NOT NULL,
  claim_id              TEXT CHECK (claim_id IS NULL OR length(claim_id) = 48),
  effective_scope_version INTEGER NOT NULL DEFAULT 1 CHECK (effective_scope_version IN (1,2)),
  self_check_enabled    INTEGER NOT NULL DEFAULT 0 CHECK (self_check_enabled IN (0,1)),
  PRIMARY KEY (app, code_hash)
);
CREATE INDEX IF NOT EXISTS idx_student_portal_codes_student
  ON student_portal_codes(app, student_id, revoked, expires_at);

CREATE TABLE IF NOT EXISTS student_portal_sessions (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  token_hash            TEXT    NOT NULL CHECK (length(token_hash) = 71 AND token_hash LIKE 'sha256:%'),
  student_id            TEXT    NOT NULL,
  student_identity_hash TEXT    NOT NULL CHECK (length(student_identity_hash) = 64),
  guardian_identity_hash TEXT   NOT NULL CHECK (length(guardian_identity_hash) = 64),
  scope_version         INTEGER NOT NULL CHECK (scope_version = 1),
  access_updated_at     INTEGER NOT NULL,
  created_at            INTEGER NOT NULL,
  expires_at            INTEGER NOT NULL,
  last_seen_at          INTEGER NOT NULL,
  revoked               INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  effective_scope_version INTEGER NOT NULL DEFAULT 1 CHECK (effective_scope_version IN (1,2)),
  self_check_enabled    INTEGER NOT NULL DEFAULT 0 CHECK (self_check_enabled IN (0,1)),
  PRIMARY KEY (app, token_hash)
);
CREATE INDEX IF NOT EXISTS idx_student_portal_sessions_student
  ON student_portal_sessions(app, student_id, revoked, expires_at);

CREATE TRIGGER IF NOT EXISTS trg_student_portal_access_revoke
AFTER UPDATE OF enabled, student_identity_hash, guardian_identity_hash,
  scope_version, effective_scope_version, scope_confirmed_at ON student_portal_access
WHEN NEW.enabled=0
  OR OLD.student_identity_hash IS NOT NEW.student_identity_hash
  OR OLD.guardian_identity_hash IS NOT NEW.guardian_identity_hash
  OR OLD.scope_version IS NOT NEW.scope_version
  OR OLD.effective_scope_version IS NOT NEW.effective_scope_version
  OR OLD.scope_confirmed_at IS NOT NEW.scope_confirmed_at
BEGIN
  UPDATE student_portal_codes SET revoked=1
  WHERE app=NEW.app AND student_id=NEW.student_id AND revoked=0;
  UPDATE student_portal_sessions SET revoked=1
  WHERE app=NEW.app AND student_id=NEW.student_id AND revoked=0;
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_code_scope_insert
BEFORE INSERT ON student_portal_codes
WHEN NOT EXISTS (
  SELECT 1 FROM student_portal_access access
  WHERE access.app=NEW.app AND access.student_id=NEW.student_id AND access.enabled=1
    AND access.student_identity_hash=NEW.student_identity_hash
    AND access.guardian_identity_hash=NEW.guardian_identity_hash
    AND access.updated_at=NEW.access_updated_at
    AND access.scope_version=1
    AND access.effective_scope_version=NEW.effective_scope_version
    AND (access.effective_scope_version=1 OR access.scope_confirmed_at=access.updated_at)
)
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_PORTAL_CODE_SCOPE_MISMATCH');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_session_scope_insert
BEFORE INSERT ON student_portal_sessions
WHEN NOT EXISTS (
  SELECT 1 FROM student_portal_access access
  WHERE access.app=NEW.app AND access.student_id=NEW.student_id AND access.enabled=1
    AND access.student_identity_hash=NEW.student_identity_hash
    AND access.guardian_identity_hash=NEW.guardian_identity_hash
    AND access.updated_at=NEW.access_updated_at
    AND access.scope_version=1
    AND access.effective_scope_version=NEW.effective_scope_version
    AND (access.effective_scope_version=1 OR access.scope_confirmed_at=access.updated_at)
)
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_PORTAL_SESSION_SCOPE_MISMATCH');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_access_disable_scope
AFTER UPDATE OF enabled ON student_portal_access
WHEN NEW.enabled=0 AND NEW.effective_scope_version<>1
BEGIN
  UPDATE student_portal_access SET effective_scope_version=1,scope_confirmed_at=NULL
  WHERE app=NEW.app AND student_id=NEW.student_id AND effective_scope_version<>1;
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_access_scope_mismatch
AFTER UPDATE OF updated_at ON student_portal_access
WHEN NEW.enabled=1 AND NEW.effective_scope_version=2
  AND NEW.scope_confirmed_at IS NOT NEW.updated_at
BEGIN
  UPDATE student_portal_access SET effective_scope_version=1,scope_confirmed_at=NULL
  WHERE app=NEW.app AND student_id=NEW.student_id AND effective_scope_version=2;
END;

-- v3는 기존 v2 봉인을 유지하면서 학생 자기 체크 동의를 별도로 합성한다.
CREATE TRIGGER IF NOT EXISTS trg_student_portal_self_check_access_revoke
AFTER UPDATE OF self_check_enabled, self_check_confirmed_at ON student_portal_access
WHEN OLD.self_check_enabled IS NOT NEW.self_check_enabled
  OR OLD.self_check_confirmed_at IS NOT NEW.self_check_confirmed_at
BEGIN
  UPDATE student_portal_codes SET revoked=1
  WHERE app=NEW.app AND student_id=NEW.student_id AND revoked=0;
  UPDATE student_portal_sessions SET revoked=1
  WHERE app=NEW.app AND student_id=NEW.student_id AND revoked=0;
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_self_check_code_scope_insert
BEFORE INSERT ON student_portal_codes
WHEN NOT EXISTS (
  SELECT 1 FROM student_portal_access access
  WHERE access.app=NEW.app AND access.student_id=NEW.student_id AND access.enabled=1
    AND access.updated_at=NEW.access_updated_at
    AND access.effective_scope_version=NEW.effective_scope_version
    AND access.self_check_enabled=NEW.self_check_enabled
    AND (access.self_check_enabled=0 OR (
      access.effective_scope_version=2
      AND access.scope_confirmed_at=access.updated_at
      AND access.self_check_confirmed_at=access.updated_at
    ))
)
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_PORTAL_CODE_SELF_CHECK_SCOPE_MISMATCH');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_self_check_session_scope_insert
BEFORE INSERT ON student_portal_sessions
WHEN NOT EXISTS (
  SELECT 1 FROM student_portal_access access
  WHERE access.app=NEW.app AND access.student_id=NEW.student_id AND access.enabled=1
    AND access.updated_at=NEW.access_updated_at
    AND access.effective_scope_version=NEW.effective_scope_version
    AND access.self_check_enabled=NEW.self_check_enabled
    AND (access.self_check_enabled=0 OR (
      access.effective_scope_version=2
      AND access.scope_confirmed_at=access.updated_at
      AND access.self_check_confirmed_at=access.updated_at
    ))
)
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_PORTAL_SESSION_SELF_CHECK_SCOPE_MISMATCH');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_self_check_disable_scope
AFTER UPDATE OF enabled ON student_portal_access
WHEN NEW.enabled=0 AND (NEW.self_check_enabled<>0 OR NEW.self_check_confirmed_at IS NOT NULL)
BEGIN
  UPDATE student_portal_access SET self_check_enabled=0,self_check_confirmed_at=NULL
  WHERE app=NEW.app AND student_id=NEW.student_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_self_check_scope_mismatch
AFTER UPDATE OF updated_at ON student_portal_access
WHEN NEW.enabled=1 AND NEW.self_check_enabled=1
  AND (NEW.effective_scope_version<>2
    OR NEW.scope_confirmed_at IS NOT NEW.updated_at
    OR NEW.self_check_confirmed_at IS NOT NEW.updated_at)
BEGIN
  UPDATE student_portal_access SET self_check_enabled=0,self_check_confirmed_at=NULL
  WHERE app=NEW.app AND student_id=NEW.student_id AND self_check_enabled=1;
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_roster_identity_update
AFTER UPDATE OF data ON private_rosters
WHEN NEW.app='task'
BEGIN
  UPDATE student_portal_codes SET revoked=1
  WHERE app=NEW.app AND revoked=0 AND NOT EXISTS (
    SELECT 1
    FROM json_each(OLD.data, '$.roster.students') old_student
    JOIN json_each(NEW.data, '$.roster.students') new_student
      ON json_extract(new_student.value, '$.id')=student_portal_codes.student_id
    WHERE json_extract(old_student.value, '$.id')=student_portal_codes.student_id
      AND json_extract(new_student.value, '$.name') IS json_extract(old_student.value, '$.name')
      AND json_extract(new_student.value, '$.start') IS json_extract(old_student.value, '$.start')
      AND json_extract(new_student.value, '$.end') IS json_extract(old_student.value, '$.end')
  );
  UPDATE student_portal_sessions SET revoked=1
  WHERE app=NEW.app AND revoked=0 AND NOT EXISTS (
    SELECT 1
    FROM json_each(OLD.data, '$.roster.students') old_student
    JOIN json_each(NEW.data, '$.roster.students') new_student
      ON json_extract(new_student.value, '$.id')=student_portal_sessions.student_id
    WHERE json_extract(old_student.value, '$.id')=student_portal_sessions.student_id
      AND json_extract(new_student.value, '$.name') IS json_extract(old_student.value, '$.name')
      AND json_extract(new_student.value, '$.start') IS json_extract(old_student.value, '$.start')
      AND json_extract(new_student.value, '$.end') IS json_extract(old_student.value, '$.end')
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_roster_delete
AFTER DELETE ON private_rosters
WHEN OLD.app='task'
BEGIN
  UPDATE student_portal_codes SET revoked=1 WHERE app=OLD.app AND revoked=0;
  UPDATE student_portal_sessions SET revoked=1 WHERE app=OLD.app AND revoked=0;
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_guardian_identity_update
AFTER UPDATE OF student_name, phone ON guardian_contacts_by_student
WHEN NEW.app='task' AND (OLD.student_name IS NOT NEW.student_name OR OLD.phone IS NOT NEW.phone)
BEGIN
  UPDATE student_portal_codes SET revoked=1
  WHERE app=NEW.app AND student_id=NEW.student_id AND revoked=0;
  UPDATE student_portal_sessions SET revoked=1
  WHERE app=NEW.app AND student_id=NEW.student_id AND revoked=0;
END;

CREATE TRIGGER IF NOT EXISTS trg_student_portal_guardian_identity_delete
AFTER DELETE ON guardian_contacts_by_student
WHEN OLD.app='task'
BEGIN
  UPDATE student_portal_codes SET revoked=1
  WHERE app=OLD.app AND student_id=OLD.student_id AND revoked=0;
  UPDATE student_portal_sessions SET revoked=1
  WHERE app=OLD.app AND student_id=OLD.student_id AND revoked=0;
END;

-- 학생의 선택은 수업 지시서 체크와 분리한다. 담당 확인 전에는 최종 완료가 아니다.
CREATE TABLE IF NOT EXISTS student_lesson_self_checks (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  publication_id        TEXT    NOT NULL CHECK (length(publication_id) BETWEEN 1 AND 128),
  publication_revision  INTEGER NOT NULL CHECK (publication_revision >= 1),
  student_id            TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 128),
  student_identity_hash TEXT    NOT NULL CHECK (
    length(student_identity_hash) = 64 AND student_identity_hash NOT GLOB '*[^a-f0-9]*'
  ),
  response              TEXT    NOT NULL CHECK (response IN ('completed','help_needed')),
  revision              INTEGER NOT NULL CHECK (revision >= 1),
  responded_at          INTEGER NOT NULL CHECK (responded_at > 0),
  confirmed_at          INTEGER CHECK (confirmed_at IS NULL OR confirmed_at > 0),
  confirmed_by          TEXT CHECK (confirmed_by IS NULL OR length(confirmed_by) BETWEEN 1 AND 128),
  created_at            INTEGER NOT NULL CHECK (created_at > 0),
  updated_at            INTEGER NOT NULL CHECK (updated_at > 0),
  CHECK ((confirmed_at IS NULL AND confirmed_by IS NULL)
    OR (confirmed_at IS NOT NULL AND confirmed_by IS NOT NULL)),
  PRIMARY KEY (app, publication_id),
  FOREIGN KEY (app, publication_id) REFERENCES guardian_lesson_publications(app, publication_id)
);
CREATE INDEX IF NOT EXISTS idx_student_lesson_self_checks_student
  ON student_lesson_self_checks(app, student_id, updated_at);

CREATE TABLE IF NOT EXISTS student_lesson_self_check_events (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  event_id              TEXT    NOT NULL CHECK (length(event_id)=52 AND event_id LIKE 'sce_%'),
  publication_id        TEXT    NOT NULL CHECK (length(publication_id) BETWEEN 1 AND 128),
  publication_revision  INTEGER NOT NULL CHECK (publication_revision >= 1),
  student_id            TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 128),
  student_identity_hash TEXT    NOT NULL CHECK (
    length(student_identity_hash) = 64 AND student_identity_hash NOT GLOB '*[^a-f0-9]*'
  ),
  revision              INTEGER NOT NULL CHECK (revision >= 1),
  event_type            TEXT    NOT NULL CHECK (event_type IN ('student_set','teacher_confirmed')),
  response              TEXT    NOT NULL CHECK (response IN ('completed','help_needed')),
  actor_type            TEXT    NOT NULL CHECK (actor_type IN ('student','staff')),
  actor_id              TEXT    NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
  created_at            INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, event_id),
  UNIQUE (app, publication_id, publication_revision, revision),
  FOREIGN KEY (app, publication_id) REFERENCES guardian_lesson_publications(app, publication_id)
);
CREATE INDEX IF NOT EXISTS idx_student_lesson_self_check_events_rate
  ON student_lesson_self_check_events(app, student_id, event_type, created_at);

CREATE TRIGGER IF NOT EXISTS trg_student_lesson_self_checks_rate_insert
BEFORE INSERT ON student_lesson_self_checks
WHEN (SELECT COUNT(*) FROM student_lesson_self_check_events event
  WHERE event.app=NEW.app AND event.student_id=NEW.student_id
    AND event.event_type='student_set' AND event.created_at>NEW.updated_at-86400000) >= 30
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SELF_CHECK_RATE_LIMIT');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_lesson_self_checks_update_guard
BEFORE UPDATE ON student_lesson_self_checks
WHEN OLD.app IS NOT NEW.app
  OR OLD.publication_id IS NOT NEW.publication_id
  OR OLD.student_id IS NOT NEW.student_id
  OR OLD.student_identity_hash IS NOT NEW.student_identity_hash
  OR OLD.created_at IS NOT NEW.created_at
  OR NEW.revision<>OLD.revision+1
  OR NEW.updated_at<=OLD.updated_at
  OR NEW.publication_revision<OLD.publication_revision
  OR NOT (
    (NEW.confirmed_at IS NULL AND NEW.confirmed_by IS NULL
      AND NEW.responded_at=NEW.updated_at
      AND NOT (OLD.response='completed' AND OLD.confirmed_at IS NOT NULL
        AND NEW.publication_revision=OLD.publication_revision)
      AND (NEW.response IS NOT OLD.response OR NEW.publication_revision>OLD.publication_revision))
    OR
    (OLD.confirmed_at IS NULL AND OLD.confirmed_by IS NULL
      AND NEW.confirmed_at IS NOT NULL AND NEW.confirmed_by IS NOT NULL
      AND NEW.publication_revision=OLD.publication_revision
      AND NEW.response=OLD.response AND NEW.responded_at=OLD.responded_at)
  )
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SELF_CHECK_INVALID_TRANSITION');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_lesson_self_checks_rate_update
BEFORE UPDATE OF response, publication_revision ON student_lesson_self_checks
WHEN (OLD.response IS NOT NEW.response OR OLD.publication_revision IS NOT NEW.publication_revision)
  AND (SELECT COUNT(*) FROM student_lesson_self_check_events event
    WHERE event.app=NEW.app AND event.student_id=NEW.student_id
      AND event.event_type='student_set' AND event.created_at>NEW.updated_at-86400000) >= 30
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SELF_CHECK_RATE_LIMIT');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_lesson_self_checks_no_delete
BEFORE DELETE ON student_lesson_self_checks
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SELF_CHECK_HISTORY_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_lesson_self_check_events_no_update
BEFORE UPDATE ON student_lesson_self_check_events
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SELF_CHECK_EVENT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_student_lesson_self_check_events_no_delete
BEFORE DELETE ON student_lesson_self_check_events
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SELF_CHECK_EVENT_APPEND_ONLY');
END;

-- consult 학생 인증사진·질문: D1은 불변 제출 이력, JPEG 원본은 private R2에 둔다.
CREATE TABLE IF NOT EXISTS consult_submissions (
  app               TEXT    NOT NULL CHECK (app = 'consult'),
  submission_id     TEXT    NOT NULL CHECK (length(submission_id) BETWEEN 4 AND 128 AND submission_id LIKE 'cs_%'),
  client_request_id TEXT    NOT NULL CHECK (length(client_request_id) BETWEEN 1 AND 128),
  owner             TEXT    NOT NULL CHECK (length(owner) BETWEEN 1 AND 128),
  kind              TEXT    NOT NULL CHECK (kind IN ('proof','question')),
  task_id           TEXT    CHECK (task_id IS NULL OR length(task_id) BETWEEN 1 AND 128),
  task_date         TEXT    CHECK (task_date IS NULL OR length(task_date) = 10),
  body_text         TEXT    NOT NULL CHECK (length(body_text) <= 2000),
  object_key        TEXT    CHECK (object_key IS NULL OR (length(object_key) BETWEEN 1 AND 200 AND object_key LIKE 'consult/%')),
  media_bytes       INTEGER CHECK (media_bytes IS NULL OR media_bytes BETWEEN 1 AND 2097152),
  media_expires_at  INTEGER CHECK (media_expires_at IS NULL OR media_expires_at > 0),
  status            TEXT    NOT NULL CHECK (status IN ('pending','approved','rejected','answered','cancelled')),
  answer_text       TEXT    CHECK (answer_text IS NULL OR length(answer_text) BETWEEN 1 AND 5000),
  revision          INTEGER NOT NULL CHECK (revision >= 1),
  created_at        INTEGER NOT NULL CHECK (created_at > 0),
  updated_at        INTEGER NOT NULL CHECK (updated_at >= created_at),
  reviewed_at       INTEGER CHECK (reviewed_at IS NULL OR reviewed_at > 0),
  reviewed_by       TEXT    CHECK (reviewed_by IS NULL OR length(reviewed_by) BETWEEN 1 AND 128),
  review_note       TEXT    CHECK (review_note IS NULL OR length(review_note) BETWEEN 1 AND 1000),
  PRIMARY KEY (app, submission_id),
  UNIQUE (app, owner, client_request_id),
  UNIQUE (app, object_key),
  CHECK ((object_key IS NULL AND media_bytes IS NULL AND media_expires_at IS NULL)
    OR (object_key IS NOT NULL AND media_bytes IS NOT NULL AND media_expires_at > created_at)),
  CHECK ((kind = 'proof' AND task_id IS NOT NULL AND task_date IS NOT NULL AND object_key IS NOT NULL
      AND status IN ('pending','approved','rejected','cancelled'))
    OR (kind = 'question' AND ((task_id IS NULL AND task_date IS NULL) OR (task_id IS NOT NULL AND task_date IS NOT NULL))
      AND (length(body_text) > 0 OR object_key IS NOT NULL)
      AND status IN ('pending','answered','rejected','cancelled'))),
  CHECK ((status IN ('pending','cancelled') AND answer_text IS NULL
      AND reviewed_at IS NULL AND reviewed_by IS NULL AND review_note IS NULL)
    OR (status = 'approved' AND answer_text IS NULL
      AND reviewed_at IS NOT NULL AND reviewed_by IS NOT NULL AND review_note IS NULL)
    OR (status = 'rejected' AND answer_text IS NULL
      AND reviewed_at IS NOT NULL AND reviewed_by IS NOT NULL AND review_note IS NOT NULL)
    OR (status = 'answered' AND answer_text IS NOT NULL
      AND reviewed_at IS NOT NULL AND reviewed_by IS NOT NULL AND review_note IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_consult_submissions_owner
  ON consult_submissions(app, owner, updated_at);
CREATE INDEX IF NOT EXISTS idx_consult_submissions_owner_created
  ON consult_submissions(app, owner, created_at);
CREATE INDEX IF NOT EXISTS idx_consult_submissions_status
  ON consult_submissions(app, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_consult_submissions_task
  ON consult_submissions(app, task_id, task_date, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_consult_submissions_one_pending_proof
  ON consult_submissions(app, owner, task_id, task_date)
  WHERE kind = 'proof' AND status = 'pending';

CREATE TRIGGER IF NOT EXISTS trg_consult_submissions_daily_limit
BEFORE INSERT ON consult_submissions
WHEN (SELECT COUNT(*) FROM consult_submissions row
  WHERE row.app = NEW.app AND row.owner = NEW.owner AND row.created_at > NEW.created_at - 86400000) >= 20
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_SUBMISSION_DAILY_LIMIT');
END;

CREATE TRIGGER IF NOT EXISTS trg_consult_submissions_pending_limit
BEFORE INSERT ON consult_submissions
WHEN (SELECT COUNT(*) FROM consult_submissions row
  WHERE row.app = NEW.app AND row.owner = NEW.owner AND row.status = 'pending') >= 10
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_SUBMISSION_PENDING_LIMIT');
END;

-- 제출 내용과 R2 key는 고치지 않는다. pending 상태를 한 번 결정하는 CAS만 허용한다.
CREATE TRIGGER IF NOT EXISTS trg_consult_submissions_update_guard
BEFORE UPDATE ON consult_submissions
WHEN OLD.app IS NOT NEW.app
  OR OLD.submission_id IS NOT NEW.submission_id
  OR OLD.client_request_id IS NOT NEW.client_request_id
  OR OLD.owner IS NOT NEW.owner
  OR OLD.kind IS NOT NEW.kind
  OR OLD.task_id IS NOT NEW.task_id
  OR OLD.task_date IS NOT NEW.task_date
  OR OLD.body_text IS NOT NEW.body_text
  OR OLD.object_key IS NOT NEW.object_key
  OR OLD.media_bytes IS NOT NEW.media_bytes
  OR OLD.media_expires_at IS NOT NEW.media_expires_at
  OR OLD.created_at IS NOT NEW.created_at
  OR NEW.revision <> OLD.revision + 1
  OR NEW.updated_at <= OLD.updated_at
  OR NOT (OLD.status = 'pending' AND (
    (OLD.kind = 'proof' AND NEW.status IN ('approved','rejected','cancelled'))
    OR (OLD.kind = 'question' AND NEW.status IN ('answered','rejected','cancelled'))
  ))
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_SUBMISSION_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_consult_submissions_no_delete
BEFORE DELETE ON consult_submissions
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_SUBMISSION_HISTORY_REQUIRED');
END;

-- consult 보호자 읽기 전용 리포트 포털.
-- task 보호자 포털과 표·쿠키·app 범위를 완전히 분리한다.
CREATE TABLE IF NOT EXISTS consult_guardian_access (
  app               TEXT    NOT NULL CHECK (app = 'consult'),
  staff_id          TEXT    NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 128),
  enabled           INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  identity_revision TEXT    NOT NULL CHECK (
    length(identity_revision) = 64 AND identity_revision NOT GLOB '*[^a-f0-9]*'
  ),
  scope_version     INTEGER NOT NULL CHECK (scope_version >= 1),
  accepted_at       INTEGER CHECK (accepted_at IS NULL OR accepted_at > 0),
  updated_at        INTEGER NOT NULL CHECK (updated_at > 0),
  updated_by        TEXT    NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 128),
  CHECK (enabled = 0 OR accepted_at IS NOT NULL),
  PRIMARY KEY (app, staff_id)
);

CREATE TABLE IF NOT EXISTS consult_guardian_codes (
  app               TEXT    NOT NULL CHECK (app = 'consult'),
  code_hash         TEXT    NOT NULL CHECK (length(code_hash) = 71 AND code_hash LIKE 'sha256:%'),
  staff_id          TEXT    NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 128),
  identity_revision TEXT    NOT NULL CHECK (
    length(identity_revision) = 64 AND identity_revision NOT GLOB '*[^a-f0-9]*'
  ),
  scope_version     INTEGER NOT NULL CHECK (scope_version >= 1),
  access_updated_at INTEGER NOT NULL CHECK (access_updated_at > 0),
  created_at        INTEGER NOT NULL CHECK (created_at > 0),
  expires_at        INTEGER NOT NULL CHECK (expires_at > created_at),
  consumed_at       INTEGER CHECK (consumed_at IS NULL OR consumed_at >= created_at),
  revoked           INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  issued_by         TEXT    NOT NULL CHECK (length(issued_by) BETWEEN 1 AND 128),
  claim_id          TEXT CHECK (claim_id IS NULL OR length(claim_id) = 48),
  PRIMARY KEY (app, code_hash)
);
CREATE INDEX IF NOT EXISTS idx_consult_guardian_codes_staff
  ON consult_guardian_codes(app, staff_id, revoked, expires_at);

CREATE TABLE IF NOT EXISTS consult_guardian_sessions (
  app               TEXT    NOT NULL CHECK (app = 'consult'),
  token_hash        TEXT    NOT NULL CHECK (length(token_hash) = 71 AND token_hash LIKE 'sha256:%'),
  staff_id          TEXT    NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 128),
  identity_revision TEXT    NOT NULL CHECK (
    length(identity_revision) = 64 AND identity_revision NOT GLOB '*[^a-f0-9]*'
  ),
  scope_version     INTEGER NOT NULL CHECK (scope_version >= 1),
  access_updated_at INTEGER NOT NULL CHECK (access_updated_at > 0),
  created_at        INTEGER NOT NULL CHECK (created_at > 0),
  expires_at        INTEGER NOT NULL CHECK (expires_at > created_at),
  last_seen_at      INTEGER NOT NULL CHECK (last_seen_at >= created_at),
  revoked           INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  PRIMARY KEY (app, token_hash)
);
CREATE INDEX IF NOT EXISTS idx_consult_guardian_sessions_staff
  ON consult_guardian_sessions(app, staff_id, revoked, expires_at);

CREATE TABLE IF NOT EXISTS consult_guardian_acknowledgements (
  app               TEXT    NOT NULL CHECK (app = 'consult'),
  ack_id            TEXT    NOT NULL CHECK (length(ack_id) = 52 AND ack_id LIKE 'cga_%'),
  report_ref        TEXT    NOT NULL CHECK (length(report_ref) = 52 AND report_ref LIKE 'cgr_%'),
  source_report_id  TEXT    NOT NULL CHECK (length(source_report_id) BETWEEN 1 AND 128),
  staff_id          TEXT    NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 128),
  report_revision   INTEGER NOT NULL CHECK (report_revision >= 1),
  acknowledged_at  INTEGER NOT NULL CHECK (acknowledged_at > 0),
  PRIMARY KEY (app, ack_id),
  UNIQUE (app, staff_id, report_ref, report_revision)
);
CREATE INDEX IF NOT EXISTS idx_consult_guardian_ack_staff
  ON consult_guardian_acknowledgements(app, staff_id, acknowledged_at);

-- 공유 해제나 학생 identity revision 변경은 기존 코드와 쿠키 세션을 즉시 폐기한다.
CREATE TRIGGER IF NOT EXISTS trg_consult_guardian_access_revoke
AFTER UPDATE OF enabled, identity_revision, scope_version, updated_at ON consult_guardian_access
WHEN NEW.enabled = 0
  OR OLD.identity_revision IS NOT NEW.identity_revision
  OR OLD.scope_version IS NOT NEW.scope_version
  OR OLD.updated_at IS NOT NEW.updated_at
BEGIN
  UPDATE consult_guardian_codes SET revoked=1
  WHERE app=NEW.app AND staff_id=NEW.staff_id AND revoked=0;
  UPDATE consult_guardian_sessions SET revoked=1
  WHERE app=NEW.app AND staff_id=NEW.staff_id AND revoked=0;
END;

CREATE TRIGGER IF NOT EXISTS trg_consult_guardian_access_delete
AFTER DELETE ON consult_guardian_access
BEGIN
  UPDATE consult_guardian_codes SET revoked=1
  WHERE app=OLD.app AND staff_id=OLD.staff_id AND revoked=0;
  UPDATE consult_guardian_sessions SET revoked=1
  WHERE app=OLD.app AND staff_id=OLD.staff_id AND revoked=0;
END;

CREATE TRIGGER IF NOT EXISTS trg_consult_guardian_staff_identity_update
AFTER UPDATE OF id, data ON staff
WHEN NEW.app='consult' AND (
  OLD.id IS NOT NEW.id
  OR json_extract(OLD.data,'$.id') IS NOT json_extract(NEW.data,'$.id')
  OR json_extract(OLD.data,'$.name') IS NOT json_extract(NEW.data,'$.name')
  OR COALESCE(json_extract(OLD.data,'$.deleted'),0) IS NOT COALESCE(json_extract(NEW.data,'$.deleted'),0)
  OR COALESCE(json_extract(OLD.data,'$.owner'),0) IS NOT COALESCE(json_extract(NEW.data,'$.owner'),0)
  OR COALESCE(json_extract(OLD.data,'$.manager'),0) IS NOT COALESCE(json_extract(NEW.data,'$.manager'),0)
)
BEGIN
  -- 이름·활성·역할이 원래 값으로 되돌아가도 과거 동의가 다시 살아나면 안 된다.
  -- 기존 access를 영구 비활성화하고 원장이 새 동의를 받아야만 다시 켤 수 있게 한다.
  UPDATE consult_guardian_access
  SET enabled=0, accepted_at=NULL,
      updated_at=MAX(updated_at+1, CAST(strftime('%s','now') AS INTEGER)*1000),
      updated_by='identity-change'
  WHERE app='consult' AND (staff_id=OLD.id OR staff_id=NEW.id);
  UPDATE consult_guardian_codes SET revoked=1
  WHERE app='consult' AND (staff_id=OLD.id OR staff_id=NEW.id) AND revoked=0;
  UPDATE consult_guardian_sessions SET revoked=1
  WHERE app='consult' AND (staff_id=OLD.id OR staff_id=NEW.id) AND revoked=0;
END;

CREATE TRIGGER IF NOT EXISTS trg_consult_guardian_staff_identity_delete
AFTER DELETE ON staff
WHEN OLD.app='consult'
BEGIN
  UPDATE consult_guardian_access
  SET enabled=0, accepted_at=NULL,
      updated_at=MAX(updated_at+1, CAST(strftime('%s','now') AS INTEGER)*1000),
      updated_by='identity-delete'
  WHERE app='consult' AND staff_id=OLD.id;
  UPDATE consult_guardian_codes SET revoked=1
  WHERE app='consult' AND staff_id=OLD.id AND revoked=0;
  UPDATE consult_guardian_sessions SET revoked=1
  WHERE app='consult' AND staff_id=OLD.id AND revoked=0;
END;

-- 보호자가 확인한 판의 내용은 이후 수정·삭제하지 않고 새 revision으로만 발행한다.
-- 동일 JSON을 다시 동기화하며 srv_at만 갱신하는 멱등 upsert는 허용한다.
CREATE TRIGGER IF NOT EXISTS trg_consult_guardian_report_no_update
BEFORE UPDATE ON tasks
WHEN OLD.app='consult'
  AND json_valid(OLD.data)
  AND json_extract(OLD.data,'$.kind')='report_snapshot'
  AND json_extract(OLD.data,'$.origin')='admin'
  AND (
    NEW.app IS NOT OLD.app OR NEW.id IS NOT OLD.id OR NEW.owner IS NOT OLD.owner
    OR NEW.data IS NOT OLD.data
  )
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_GUARDIAN_REPORT_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_consult_guardian_report_no_delete
BEFORE DELETE ON tasks
WHEN OLD.app='consult'
  AND json_valid(OLD.data)
  AND json_extract(OLD.data,'$.kind')='report_snapshot'
  AND json_extract(OLD.data,'$.origin')='admin'
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_GUARDIAN_REPORT_IMMUTABLE');
END;

-- 한 학생의 활성 보호자 기기는 최근 3개만 유지한다.
CREATE TRIGGER IF NOT EXISTS trg_consult_guardian_session_max_three
AFTER INSERT ON consult_guardian_sessions
BEGIN
  UPDATE consult_guardian_sessions SET revoked=1
  WHERE app=NEW.app AND staff_id=NEW.staff_id AND revoked=0
    AND expires_at>=NEW.created_at AND token_hash NOT IN (
      SELECT token_hash FROM consult_guardian_sessions
      WHERE app=NEW.app AND staff_id=NEW.staff_id AND revoked=0 AND expires_at>=NEW.created_at
      ORDER BY created_at DESC, token_hash DESC LIMIT 3
    );
END;

-- 보호자가 확인하는 순간에도 해당 발행본이 그 기간의 최신 published revision인지 재검증한다.
CREATE TRIGGER IF NOT EXISTS trg_consult_guardian_ack_current_report
BEFORE INSERT ON consult_guardian_acknowledgements
WHEN NOT EXISTS (
  SELECT 1 FROM tasks current
  WHERE current.app='consult' AND current.id=NEW.source_report_id AND current.owner=NEW.staff_id
    AND json_valid(current.data) AND json_extract(current.data,'$.id')=current.id
    AND json_extract(current.data,'$.staffId')=current.owner
    AND json_extract(current.data,'$.kind')='report_snapshot'
    AND json_extract(current.data,'$.origin')='admin'
    AND json_extract(current.data,'$.reportStatus')='published'
    AND CAST(json_extract(current.data,'$.reportRevision') AS INTEGER)=NEW.report_revision
    AND COALESCE(json_extract(current.data,'$.deleted'),0)=0
    AND NOT EXISTS (
      SELECT 1 FROM tasks newer
      WHERE newer.app=current.app AND newer.owner=current.owner AND json_valid(newer.data)
        AND json_extract(newer.data,'$.kind')='report_snapshot'
        AND json_extract(newer.data,'$.origin')='admin'
        AND COALESCE(json_extract(newer.data,'$.deleted'),0)=0
        AND json_extract(newer.data,'$.reportType')=json_extract(current.data,'$.reportType')
        AND json_extract(newer.data,'$.periodKey')=json_extract(current.data,'$.periodKey')
        AND (
          CAST(json_extract(newer.data,'$.reportRevision') AS INTEGER) > NEW.report_revision
          OR (CAST(json_extract(newer.data,'$.reportRevision') AS INTEGER)=NEW.report_revision
            AND (newer.updated_at>current.updated_at
              OR (newer.updated_at=current.updated_at AND newer.id>current.id)))
        )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_GUARDIAN_REPORT_STALE');
END;

CREATE TRIGGER IF NOT EXISTS trg_consult_guardian_ack_no_update
BEFORE UPDATE ON consult_guardian_acknowledgements
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_GUARDIAN_ACK_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_consult_guardian_ack_no_delete
BEFORE DELETE ON consult_guardian_acknowledgements
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_GUARDIAN_ACK_APPEND_ONLY');
END;

-- consult 영어·수학 PDF 결과지. 파일 본문은 private R2에만 저장한다.
CREATE TABLE IF NOT EXISTS consult_result_sheets (
  app          TEXT NOT NULL CHECK (app = 'consult'),
  result_id    TEXT NOT NULL CHECK (
    result_id GLOB 'crs_[0-9a-f]*' AND substr(result_id,5) NOT GLOB '*[^0-9a-f]*' AND length(result_id) = 36
  ),
  owner        TEXT NOT NULL CHECK (length(owner) BETWEEN 1 AND 128),
  subject      TEXT NOT NULL CHECK (subject IN ('english','math')),
  title        TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  result_date  TEXT NOT NULL CHECK (result_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  object_key   TEXT NOT NULL UNIQUE CHECK (object_key GLOB 'consult-results/*.pdf'),
  media_bytes  INTEGER NOT NULL CHECK (media_bytes BETWEEN 1 AND 10485760),
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  revision     INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at   INTEGER NOT NULL CHECK (created_at > 0),
  updated_at   INTEGER NOT NULL CHECK (updated_at >= created_at),
  uploaded_by  TEXT NOT NULL CHECK (length(uploaded_by) BETWEEN 1 AND 128),
  PRIMARY KEY (app, result_id)
);

CREATE INDEX IF NOT EXISTS idx_consult_result_sheets_owner
  ON consult_result_sheets(app, owner, status, result_date DESC, created_at DESC);

CREATE TRIGGER IF NOT EXISTS trg_consult_result_sheets_update_guard
BEFORE UPDATE ON consult_result_sheets
WHEN NEW.app <> OLD.app
  OR NEW.result_id <> OLD.result_id
  OR NEW.owner <> OLD.owner
  OR NEW.subject <> OLD.subject
  OR NEW.title <> OLD.title
  OR NEW.result_date <> OLD.result_date
  OR NEW.object_key <> OLD.object_key
  OR NEW.media_bytes <> OLD.media_bytes
  OR NEW.created_at <> OLD.created_at
  OR NEW.uploaded_by <> OLD.uploaded_by
  OR NOT (OLD.status = 'active' AND NEW.status = 'archived')
  OR NEW.revision <> OLD.revision + 1
  OR NEW.updated_at <= OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_RESULT_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_consult_result_sheets_no_delete
BEFORE DELETE ON consult_result_sheets
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_RESULT_NO_DELETE');
END;

-- 토·일 예정 시간표와 분리해서 기록하는 실제 등·하원 원장.
-- 학생·수업 연결은 stable studentId와 lesson task id만 사용한다.
CREATE TABLE IF NOT EXISTS weekend_actual_visits (
  app             TEXT    NOT NULL CHECK (app = 'task'),
  visit_id        TEXT    NOT NULL CHECK (
    visit_id GLOB 'wv_[0-9a-f]*' AND substr(visit_id,4) NOT GLOB '*[^0-9a-f]*' AND length(visit_id) = 35
  ),
  student_id      TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 128),
  lesson_task_id  TEXT    NOT NULL CHECK (length(lesson_task_id) BETWEEN 1 AND 128),
  staff_id        TEXT    NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 128),
  visit_date      TEXT    NOT NULL CHECK (visit_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  source_date     TEXT    CHECK (
    source_date IS NULL OR source_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  ),
  visit_sequence  INTEGER NOT NULL DEFAULT 1 CHECK (visit_sequence BETWEEN 1 AND 99),
  check_in_at     INTEGER NOT NULL CHECK (check_in_at > 0),
  check_out_at    INTEGER CHECK (check_out_at IS NULL OR check_out_at >= check_in_at),
  status          TEXT    NOT NULL CHECK (status IN ('active','completed','cancelled')),
  revision        INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at      INTEGER NOT NULL CHECK (created_at > 0),
  updated_at      INTEGER NOT NULL CHECK (updated_at >= created_at),
  created_by      TEXT    NOT NULL CHECK (length(created_by) BETWEEN 1 AND 128),
  updated_by      TEXT    NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 128),
  PRIMARY KEY (app, visit_id),
  UNIQUE (app, student_id, lesson_task_id, visit_date, visit_sequence)
);

CREATE INDEX IF NOT EXISTS idx_weekend_actual_visits_date_staff
  ON weekend_actual_visits(app, visit_date, staff_id, status);
CREATE INDEX IF NOT EXISTS idx_weekend_actual_visits_student
  ON weekend_actual_visits(app, student_id, visit_date DESC);
CREATE INDEX IF NOT EXISTS idx_weekend_actual_visits_lesson_day
  ON weekend_actual_visits(app, student_id, lesson_task_id, visit_date, visit_sequence);
CREATE UNIQUE INDEX IF NOT EXISTS idx_weekend_actual_visits_one_open
  ON weekend_actual_visits(app, student_id, visit_date)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS weekend_actual_visit_events (
  app          TEXT    NOT NULL CHECK (app = 'task'),
  event_id     TEXT    NOT NULL CHECK (
    event_id GLOB 'wve_[0-9a-f]*' AND substr(event_id,5) NOT GLOB '*[^0-9a-f]*' AND length(event_id) = 36
  ),
  visit_id     TEXT    NOT NULL CHECK (length(visit_id) BETWEEN 1 AND 128),
  event_type   TEXT    NOT NULL CHECK (event_type IN ('check_in','check_out','correct','cancel','reopen')),
  event_data   TEXT    NOT NULL,
  actor_id     TEXT    NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
  created_at   INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, event_id),
  FOREIGN KEY (app, visit_id) REFERENCES weekend_actual_visits(app, visit_id)
);

CREATE INDEX IF NOT EXISTS idx_weekend_actual_visit_events_visit
  ON weekend_actual_visit_events(app, visit_id, created_at);

CREATE TRIGGER IF NOT EXISTS trg_weekend_actual_visits_update_guard
BEFORE UPDATE ON weekend_actual_visits
WHEN NEW.app <> OLD.app
  OR NEW.visit_id <> OLD.visit_id
  OR NEW.student_id <> OLD.student_id
  OR NEW.lesson_task_id <> OLD.lesson_task_id
  OR NEW.staff_id <> OLD.staff_id
  OR NEW.visit_date <> OLD.visit_date
  OR NEW.visit_sequence <> OLD.visit_sequence
  OR NEW.created_at <> OLD.created_at
  OR NEW.created_by <> OLD.created_by
  OR NEW.revision <> OLD.revision + 1
  OR NEW.updated_at <= OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'WEEKEND_VISIT_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_weekend_actual_visits_source_date_guard
BEFORE UPDATE OF source_date ON weekend_actual_visits
WHEN NEW.source_date IS NOT OLD.source_date
BEGIN
  SELECT RAISE(ABORT, 'WEEKEND_VISIT_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_weekend_actual_visits_source_date_insert_guard
BEFORE INSERT ON weekend_actual_visits
WHEN NEW.status <> 'cancelled'
  AND NEW.source_date IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM weekend_actual_visits linked
    WHERE linked.app = NEW.app
      AND linked.student_id = NEW.student_id
      AND linked.lesson_task_id = NEW.lesson_task_id
      AND linked.source_date = NEW.source_date
      AND linked.visit_date <> NEW.visit_date
      AND linked.status <> 'cancelled'
  )
BEGIN
  SELECT RAISE(ABORT, 'WEEKEND_SOURCE_DATE_ALREADY_LINKED');
END;

CREATE TRIGGER IF NOT EXISTS trg_weekend_actual_visits_source_date_reopen_guard
BEFORE UPDATE OF status ON weekend_actual_visits
WHEN OLD.status = 'cancelled'
  AND NEW.status <> 'cancelled'
  AND NEW.source_date IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM weekend_actual_visits linked
    WHERE linked.app = NEW.app
      AND linked.student_id = NEW.student_id
      AND linked.lesson_task_id = NEW.lesson_task_id
      AND linked.source_date = NEW.source_date
      AND linked.visit_date <> NEW.visit_date
      AND linked.status <> 'cancelled'
  )
BEGIN
  SELECT RAISE(ABORT, 'WEEKEND_SOURCE_DATE_ALREADY_LINKED');
END;

CREATE TRIGGER IF NOT EXISTS trg_weekend_actual_visits_time_insert_guard
BEFORE INSERT ON weekend_actual_visits
WHEN NEW.status <> 'cancelled'
  AND EXISTS (
    SELECT 1 FROM weekend_actual_visits sibling
    WHERE sibling.app = NEW.app
      AND sibling.student_id = NEW.student_id
      AND sibling.lesson_task_id = NEW.lesson_task_id
      AND sibling.visit_date = NEW.visit_date
      AND sibling.status <> 'cancelled'
      AND NOT (
        COALESCE(NEW.check_out_at, 9223372036854775807) <= sibling.check_in_at
        OR COALESCE(sibling.check_out_at, 9223372036854775807) <= NEW.check_in_at
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'WEEKEND_VISIT_TIME_OVERLAP');
END;

CREATE TRIGGER IF NOT EXISTS trg_weekend_actual_visits_time_update_guard
BEFORE UPDATE OF check_in_at, check_out_at, status ON weekend_actual_visits
WHEN NEW.status <> 'cancelled'
  AND (
    EXISTS (
      SELECT 1 FROM weekend_actual_visits sibling
      WHERE sibling.app = NEW.app
        AND sibling.student_id = NEW.student_id
        AND sibling.lesson_task_id = NEW.lesson_task_id
        AND sibling.visit_date = NEW.visit_date
        AND sibling.visit_id <> NEW.visit_id
        AND sibling.status <> 'cancelled'
        AND NOT (
          COALESCE(NEW.check_out_at, 9223372036854775807) <= sibling.check_in_at
          OR COALESCE(sibling.check_out_at, 9223372036854775807) <= NEW.check_in_at
        )
    )
    OR EXISTS (
      SELECT 1 FROM weekend_actual_visits earlier
      WHERE earlier.app = NEW.app
        AND earlier.student_id = NEW.student_id
        AND earlier.lesson_task_id = NEW.lesson_task_id
        AND earlier.visit_date = NEW.visit_date
        AND earlier.visit_sequence < NEW.visit_sequence
        AND earlier.status <> 'cancelled'
        AND (earlier.check_out_at IS NULL OR earlier.check_out_at > NEW.check_in_at)
    )
    OR EXISTS (
      SELECT 1 FROM weekend_actual_visits later
      WHERE later.app = NEW.app
        AND later.student_id = NEW.student_id
        AND later.lesson_task_id = NEW.lesson_task_id
        AND later.visit_date = NEW.visit_date
        AND later.visit_sequence > NEW.visit_sequence
        AND later.status <> 'cancelled'
        AND (NEW.check_out_at IS NULL OR NEW.check_out_at > later.check_in_at)
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'WEEKEND_VISIT_TIME_OVERLAP');
END;

CREATE TRIGGER IF NOT EXISTS trg_weekend_actual_visits_no_delete
BEFORE DELETE ON weekend_actual_visits
BEGIN
  SELECT RAISE(ABORT, 'WEEKEND_VISIT_NO_DELETE');
END;

CREATE TRIGGER IF NOT EXISTS trg_weekend_actual_visit_events_no_update
BEFORE UPDATE ON weekend_actual_visit_events
BEGIN
  SELECT RAISE(ABORT, 'WEEKEND_VISIT_EVENT_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_weekend_actual_visit_events_no_delete
BEFORE DELETE ON weekend_actual_visit_events
BEGIN
  SELECT RAISE(ABORT, 'WEEKEND_VISIT_EVENT_NO_DELETE');
END;

-- consult 학생 개인 링크 수신 연락처와 알림톡 접수 원장.
-- 전화번호는 동기화 staff JSON과 분리해 D1에만 둔다.
CREATE TABLE IF NOT EXISTS consult_link_contacts (
  app          TEXT NOT NULL CHECK (app = 'consult'),
  staff_id     TEXT NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 128),
  student_name TEXT NOT NULL CHECK (length(student_name) BETWEEN 1 AND 40),
  phone        TEXT,
  phone_owner  TEXT NOT NULL DEFAULT 'unknown'
    CHECK (phone_owner IN ('unknown','student','mother')),
  consent      INTEGER NOT NULL DEFAULT 0 CHECK (consent IN (0,1)),
  updated_at   INTEGER NOT NULL CHECK (updated_at > 0),
  updated_by   TEXT NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 128),
  CHECK (
    phone IS NULL OR (
      length(phone) IN (10,11)
      AND phone GLOB '01[016789][0-9]*'
      AND phone NOT GLOB '*[^0-9]*'
    )
  ),
  CHECK (consent = 0 OR phone IS NOT NULL),
  PRIMARY KEY (app, staff_id)
);

CREATE INDEX IF NOT EXISTS idx_consult_link_contacts_updated
  ON consult_link_contacts(app, updated_at DESC, staff_id);

-- 학생이 삭제되거나 원장·관리자 역할로 바뀌면 번호 원문을 남기지 않는다.
-- 행 자체는 설정 이력과 CAS 기준을 위해 유지한다.
CREATE TRIGGER IF NOT EXISTS trg_consult_link_contacts_clear_inactive
AFTER UPDATE OF data ON staff
WHEN OLD.app = 'consult' AND NEW.app = 'consult'
  AND CASE WHEN json_valid(NEW.data) THEN
    COALESCE(json_extract(NEW.data,'$.deleted'),0) <> 0
    OR COALESCE(json_extract(NEW.data,'$.owner'),0) <> 0
    OR COALESCE(json_extract(NEW.data,'$.manager'),0) <> 0
  ELSE 1 END
BEGIN
  UPDATE consult_link_contacts
  SET phone = NULL,
      consent = 0,
      updated_at = CASE WHEN updated_at >= NEW.srv_at THEN updated_at + 1 ELSE NEW.srv_at END,
      updated_by = 'system'
  WHERE app = 'consult' AND staff_id = NEW.id
    AND (phone IS NOT NULL OR consent <> 0);
END;

CREATE TABLE IF NOT EXISTS consult_link_sends (
  app                   TEXT NOT NULL CHECK (app = 'consult'),
  send_id               TEXT NOT NULL CHECK (
    length(send_id) = 52
    AND send_id GLOB 'cls_[0-9a-f]*'
    AND substr(send_id,5) NOT GLOB '*[^0-9a-f]*'
  ),
  idempotency_key       TEXT NOT NULL CHECK (
    length(idempotency_key) = 64
    AND idempotency_key NOT GLOB '*[^0-9a-f]*'
  ),
  send_date             TEXT NOT NULL CHECK (
    send_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  ),
  staff_id              TEXT NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 128),
  contact_revision      INTEGER NOT NULL CHECK (contact_revision > 0),
  template_id           TEXT NOT NULL CHECK (length(template_id) BETWEEN 1 AND 128),
  attempt_no            INTEGER NOT NULL CHECK (attempt_no >= 1),
  status                TEXT NOT NULL CHECK (
    status IN ('dispatching','accepted','rejected','unknown')
  ),
  provider_group_id     TEXT,
  provider_message_id   TEXT,
  provider_status_code  TEXT,
  safe_error_code       TEXT,
  dispatch_started_at   INTEGER NOT NULL CHECK (dispatch_started_at > 0),
  created_at            INTEGER NOT NULL CHECK (created_at > 0),
  updated_at            INTEGER NOT NULL CHECK (updated_at >= created_at),
  CHECK (
    (provider_group_id IS NULL AND provider_message_id IS NULL AND provider_status_code IS NULL)
    OR
    (provider_group_id IS NOT NULL AND provider_message_id IS NOT NULL AND provider_status_code IS NOT NULL)
  ),
  CHECK (status <> 'accepted' OR (
    provider_group_id IS NOT NULL AND safe_error_code IS NULL
  )),
  CHECK (status NOT IN ('rejected','unknown') OR safe_error_code IS NOT NULL),
  PRIMARY KEY (app, send_id),
  UNIQUE (app, idempotency_key),
  UNIQUE (app, send_date, staff_id, attempt_no)
);

-- 같은 학생은 KST 하루 동안 접수 중·접수됨·불명 상태를 하나만 가진다.
-- 명시적으로 rejected가 된 경우에만 다음 attempt를 허용한다.
CREATE UNIQUE INDEX IF NOT EXISTS ux_consult_link_sends_daily_blocker
  ON consult_link_sends(app, send_date, staff_id)
  WHERE status IN ('dispatching','accepted','unknown');

CREATE INDEX IF NOT EXISTS idx_consult_link_sends_daily_status
  ON consult_link_sends(app, send_date, status, created_at DESC);

CREATE TRIGGER IF NOT EXISTS trg_consult_link_sends_update_guard
BEFORE UPDATE ON consult_link_sends
WHEN NEW.app IS NOT OLD.app
  OR NEW.send_id IS NOT OLD.send_id
  OR NEW.idempotency_key IS NOT OLD.idempotency_key
  OR NEW.send_date IS NOT OLD.send_date
  OR NEW.staff_id IS NOT OLD.staff_id
  OR NEW.contact_revision IS NOT OLD.contact_revision
  OR NEW.template_id IS NOT OLD.template_id
  OR NEW.attempt_no IS NOT OLD.attempt_no
  OR NEW.dispatch_started_at IS NOT OLD.dispatch_started_at
  OR NEW.created_at IS NOT OLD.created_at
  OR OLD.status <> 'dispatching'
  OR NEW.status NOT IN ('accepted','rejected','unknown')
  OR NEW.updated_at <= OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_LINK_SEND_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_consult_link_sends_no_delete
BEFORE DELETE ON consult_link_sends
BEGIN
  SELECT RAISE(ABORT, 'CONSULT_LINK_SEND_APPEND_ONLY');
END;

-- 선생님→관리자 실시간 요청. 지정 수신자는 책임 표시용이며 모든 관리자가 같은 요청을 조회한다.
CREATE TABLE IF NOT EXISTS teacher_live_requests (
  app                 TEXT    NOT NULL CHECK (app = 'task'),
  request_id          TEXT    NOT NULL CHECK (
    length(request_id) BETWEEN 8 AND 80
    AND request_id GLOB 'tlr_[A-Za-z0-9_-]*'
    AND substr(request_id,5) NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  lesson_task_id      TEXT    NOT NULL CHECK (length(lesson_task_id) BETWEEN 1 AND 128),
  lesson_date         TEXT    NOT NULL CHECK (lesson_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  student_id          TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 128),
  sender_staff_id     TEXT    NOT NULL CHECK (length(sender_staff_id) BETWEEN 1 AND 128),
  recipient_admin_id TEXT    NOT NULL CHECK (length(recipient_admin_id) BETWEEN 1 AND 128),
  body                 TEXT    NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 2000),
  created_at           INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, request_id)
);

CREATE INDEX IF NOT EXISTS idx_teacher_live_requests_created
  ON teacher_live_requests(app, created_at DESC, request_id DESC);
CREATE INDEX IF NOT EXISTS idx_teacher_live_requests_student
  ON teacher_live_requests(app, student_id, created_at DESC);

CREATE TABLE IF NOT EXISTS teacher_live_request_receipt_events (
  app              TEXT    NOT NULL CHECK (app = 'task'),
  receipt_event_id TEXT    NOT NULL CHECK (
    length(receipt_event_id) = 57
    AND receipt_event_id GLOB 'tlre_[0-9a-f]*'
    AND substr(receipt_event_id,6) NOT GLOB '*[^0-9a-f]*'
  ),
  request_id       TEXT    NOT NULL CHECK (length(request_id) BETWEEN 8 AND 80),
  admin_id         TEXT    NOT NULL CHECK (length(admin_id) BETWEEN 1 AND 128),
  event_type       TEXT    NOT NULL CHECK (event_type IN ('opened','acknowledged')),
  created_at       INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, receipt_event_id),
  UNIQUE (app, request_id, admin_id, event_type),
  FOREIGN KEY (app, request_id) REFERENCES teacher_live_requests(app, request_id)
);

CREATE INDEX IF NOT EXISTS idx_teacher_live_request_receipts_request
  ON teacher_live_request_receipt_events(app, request_id, admin_id, created_at);

CREATE TRIGGER IF NOT EXISTS trg_teacher_live_requests_no_update
BEFORE UPDATE ON teacher_live_requests
BEGIN
  SELECT RAISE(ABORT, 'TEACHER_LIVE_REQUEST_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_teacher_live_requests_no_delete
BEFORE DELETE ON teacher_live_requests
BEGIN
  SELECT RAISE(ABORT, 'TEACHER_LIVE_REQUEST_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_teacher_live_request_receipts_no_update
BEFORE UPDATE ON teacher_live_request_receipt_events
BEGIN
  SELECT RAISE(ABORT, 'TEACHER_LIVE_REQUEST_RECEIPT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_teacher_live_request_receipts_no_delete
BEFORE DELETE ON teacher_live_request_receipt_events
BEGIN
  SELECT RAISE(ABORT, 'TEACHER_LIVE_REQUEST_RECEIPT_APPEND_ONLY');
END;

-- 학생 단위 4회제의 3회 출석 확정 알림. 이름·연락처는 저장하지 않고 roster에서 표시한다.
CREATE TABLE IF NOT EXISTS tuition_generation_alerts (
  app               TEXT    NOT NULL CHECK (app = 'task'),
  alert_id          TEXT    NOT NULL CHECK (
    length(alert_id) = 56 AND alert_id GLOB 'tga_[0-9a-f]*'
    AND substr(alert_id,5) NOT GLOB '*[^0-9a-f]*'
  ),
  student_id        TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 128),
  cycle_start_date  TEXT    NOT NULL CHECK (cycle_start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  threshold_count   INTEGER NOT NULL CHECK (threshold_count = 3),
  trigger_task_id   TEXT    NOT NULL CHECK (length(trigger_task_id) BETWEEN 1 AND 128),
  trigger_date      TEXT    NOT NULL CHECK (trigger_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  created_at        INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, alert_id),
  UNIQUE (app, student_id, cycle_start_date)
);

CREATE INDEX IF NOT EXISTS idx_tuition_generation_alerts_student
  ON tuition_generation_alerts(app, student_id, cycle_start_date DESC);
CREATE INDEX IF NOT EXISTS idx_tuition_generation_alerts_created
  ON tuition_generation_alerts(app, created_at DESC, alert_id DESC);

CREATE TABLE IF NOT EXISTS tuition_generation_alert_confirmations (
  app             TEXT    NOT NULL CHECK (app = 'task'),
  confirmation_id TEXT    NOT NULL CHECK (
    length(confirmation_id) = 56 AND confirmation_id GLOB 'tgc_[0-9a-f]*'
    AND substr(confirmation_id,5) NOT GLOB '*[^0-9a-f]*'
  ),
  alert_id        TEXT    NOT NULL CHECK (length(alert_id) = 56),
  confirmed_at    INTEGER NOT NULL CHECK (confirmed_at > 0),
  confirmed_by    TEXT    NOT NULL CHECK (length(confirmed_by) BETWEEN 1 AND 160),
  PRIMARY KEY (app, confirmation_id),
  UNIQUE (app, alert_id),
  FOREIGN KEY (app, alert_id) REFERENCES tuition_generation_alerts(app, alert_id)
);

CREATE INDEX IF NOT EXISTS idx_tuition_generation_confirmations_alert
  ON tuition_generation_alert_confirmations(app, alert_id, confirmed_at);

CREATE TRIGGER IF NOT EXISTS trg_tuition_generation_alerts_no_update
BEFORE UPDATE ON tuition_generation_alerts
BEGIN
  SELECT RAISE(ABORT, 'TUITION_ALERT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_tuition_generation_alerts_no_delete
BEFORE DELETE ON tuition_generation_alerts
BEGIN
  SELECT RAISE(ABORT, 'TUITION_ALERT_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_tuition_generation_confirmations_no_update
BEFORE UPDATE ON tuition_generation_alert_confirmations
BEGIN
  SELECT RAISE(ABORT, 'TUITION_CONFIRMATION_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS trg_tuition_generation_confirmations_no_delete
BEFORE DELETE ON tuition_generation_alert_confirmations
BEGIN
  SELECT RAISE(ABORT, 'TUITION_CONFIRMATION_APPEND_ONLY');
END;

-- 학생 단위 4회제 원장. 이름·연락처 없이 stable studentId와 최종 P/L/E 근거만 보존한다.
CREATE TABLE IF NOT EXISTS student_session_cycles (
  app TEXT NOT NULL CHECK (app = 'task'),
  student_id TEXT NOT NULL CHECK (length(student_id) BETWEEN 1 AND 160),
  configured_start_date TEXT NOT NULL CHECK (
    length(configured_start_date) = 10 AND strftime('%Y-%m-%d', configured_start_date) = configured_start_date
  ),
  cycle_number INTEGER NOT NULL CHECK (cycle_number >= 1),
  cycle_start_date TEXT NOT NULL CHECK (
    length(cycle_start_date) = 10 AND strftime('%Y-%m-%d', cycle_start_date) = cycle_start_date
  ),
  created_at INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, student_id, configured_start_date, cycle_number)
);
CREATE INDEX IF NOT EXISTS idx_student_session_cycles_current
  ON student_session_cycles(app, student_id, configured_start_date, cycle_number DESC);

CREATE TABLE IF NOT EXISTS student_session_attendance_events (
  app TEXT NOT NULL CHECK (app = 'task'),
  student_id TEXT NOT NULL CHECK (length(student_id) BETWEEN 1 AND 160),
  configured_start_date TEXT NOT NULL CHECK (
    length(configured_start_date) = 10 AND strftime('%Y-%m-%d', configured_start_date) = configured_start_date
  ),
  cycle_number INTEGER NOT NULL CHECK (cycle_number >= 1),
  session_number INTEGER NOT NULL CHECK (session_number BETWEEN 1 AND 4),
  lesson_task_id TEXT NOT NULL CHECK (length(lesson_task_id) BETWEEN 1 AND 160),
  attendance_date TEXT NOT NULL CHECK (
    length(attendance_date) = 10 AND strftime('%Y-%m-%d', attendance_date) = attendance_date
  ),
  attendance_status TEXT NOT NULL CHECK (attendance_status IN ('P','L','E')),
  check_key TEXT NOT NULL CHECK (length(check_key) BETWEEN 3 AND 180),
  created_at INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, student_id, configured_start_date, lesson_task_id, attendance_date),
  UNIQUE (app, student_id, configured_start_date, cycle_number, session_number),
  FOREIGN KEY (app, student_id, configured_start_date, cycle_number)
    REFERENCES student_session_cycles(app, student_id, configured_start_date, cycle_number)
);
CREATE INDEX IF NOT EXISTS idx_student_session_attendance_cycle
  ON student_session_attendance_events(app, student_id, configured_start_date, cycle_number, session_number);

CREATE TRIGGER IF NOT EXISTS trg_student_session_cycle_eligible
BEFORE INSERT ON student_session_cycles
WHEN NOT EXISTS (
  SELECT 1 FROM private_rosters AS roster, json_each(roster.data, '$.roster.students') AS student
  WHERE roster.app = NEW.app AND json_valid(roster.data)
    AND json_extract(student.value, '$.id') = NEW.student_id
    AND json_extract(student.value, '$.billingMode') = 'session4'
    AND json_extract(student.value, '$.sessionCycleStartDate') = NEW.configured_start_date
)
BEGIN SELECT RAISE(ABORT, 'STUDENT_SESSION_NOT_ELIGIBLE'); END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_cycle_sequence
BEFORE INSERT ON student_session_cycles
WHEN (NEW.cycle_number = 1 AND NEW.cycle_start_date <> NEW.configured_start_date)
  OR (NEW.cycle_number > 1 AND NOT EXISTS (
    SELECT 1 FROM student_session_cycles AS previous
    WHERE previous.app = NEW.app AND previous.student_id = NEW.student_id
      AND previous.configured_start_date = NEW.configured_start_date
      AND previous.cycle_number = NEW.cycle_number - 1
      AND (SELECT COUNT(*) FROM student_session_attendance_events AS event
        WHERE event.app = previous.app AND event.student_id = previous.student_id
          AND event.configured_start_date = previous.configured_start_date
          AND event.cycle_number = previous.cycle_number) = 4
  ))
BEGIN SELECT RAISE(ABORT, 'STUDENT_SESSION_CYCLE_SEQUENCE'); END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_event_eligible
BEFORE INSERT ON student_session_attendance_events
WHEN NOT EXISTS (
  SELECT 1 FROM private_rosters AS roster, json_each(roster.data, '$.roster.students') AS student
  WHERE roster.app = NEW.app AND json_valid(roster.data)
    AND json_extract(student.value, '$.id') = NEW.student_id
    AND json_extract(student.value, '$.billingMode') = 'session4'
    AND json_extract(student.value, '$.sessionCycleStartDate') = NEW.configured_start_date
)
BEGIN SELECT RAISE(ABORT, 'STUDENT_SESSION_NOT_ELIGIBLE'); END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_event_source
BEFORE INSERT ON student_session_attendance_events
WHEN NEW.check_key <> NEW.lesson_task_id || '|' || NEW.attendance_date OR NOT EXISTS (
  SELECT 1 FROM tasks AS task JOIN checks AS attendance
    ON attendance.app = task.app AND attendance.k = NEW.check_key
  WHERE task.app = NEW.app AND task.id = NEW.lesson_task_id AND task.owner = attendance.owner
    AND json_valid(task.data) AND json_type(task.data) = 'object'
    AND json_valid(attendance.data) AND json_type(attendance.data) = 'object'
    AND json_extract(task.data, '$.id') = NEW.lesson_task_id
    AND json_extract(task.data, '$.studentId') = NEW.student_id
    AND json_extract(task.data, '$.staffId') = task.owner
    AND (COALESCE(json_extract(task.data, '$.deleted'), 0) = 0 OR (
      COALESCE(json_extract(task.data, '$.deleted'), 0) = 1
      AND strftime('%Y-%m-%d', CAST(json_extract(task.data, '$.end') AS TEXT)) =
        CAST(json_extract(task.data, '$.end') AS TEXT)
      AND NEW.attendance_date <= CAST(json_extract(task.data, '$.end') AS TEXT)
    ))
    AND ((COALESCE(json_extract(task.data, '$.lessonInstanceType'), '') <> 'makeup'
      AND COALESCE(json_extract(task.data, '$.makeupCaseId'), '') = '') OR EXISTS (
      SELECT 1 FROM makeup_cases AS makeup
      WHERE makeup.app = task.app AND makeup.case_id = json_extract(task.data, '$.makeupCaseId')
        AND task.id = 'makeup_lesson_' || makeup.case_id
        AND makeup.student_id = NEW.student_id AND makeup.status IN ('confirmed','completed')
        AND json_extract(task.data, '$.lessonInstanceType') = 'makeup'
        AND json_extract(task.data, '$.start') = NEW.attendance_date
        AND json_extract(task.data, '$.end') = NEW.attendance_date
        AND (json_extract(makeup.history, '$[0].action') = 'create_from_absence'
          OR (json_extract(makeup.history, '$[0].action') = 'create_manual'
            AND json_extract(makeup.history, '$[0].reason') = 'manual_absence'))
    ))
    AND json_extract(attendance.data, '$.taskId') = NEW.lesson_task_id
    AND json_extract(attendance.data, '$.date') = NEW.attendance_date
    AND json_extract(attendance.data, '$.att') = NEW.attendance_status
    AND NEW.attendance_status IN ('P','L','E')
)
BEGIN SELECT RAISE(ABORT, 'STUDENT_SESSION_ATTENDANCE_SOURCE'); END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_event_sequence
BEFORE INSERT ON student_session_attendance_events
WHEN NOT EXISTS (
  SELECT 1 FROM student_session_cycles AS cycle
  WHERE cycle.app = NEW.app AND cycle.student_id = NEW.student_id
    AND cycle.configured_start_date = NEW.configured_start_date AND cycle.cycle_number = NEW.cycle_number
    AND NEW.attendance_date >= cycle.cycle_start_date
    AND (cycle.cycle_number = 1 OR NEW.session_number <> 1 OR NEW.attendance_date = cycle.cycle_start_date)
    AND NEW.session_number = 1 + (SELECT COUNT(*) FROM student_session_attendance_events AS prior
      WHERE prior.app = cycle.app AND prior.student_id = cycle.student_id
        AND prior.configured_start_date = cycle.configured_start_date
        AND prior.cycle_number = cycle.cycle_number)
)
BEGIN SELECT RAISE(ABORT, 'STUDENT_SESSION_EVENT_SEQUENCE'); END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_cycles_no_update
BEFORE UPDATE ON student_session_cycles
BEGIN SELECT RAISE(ABORT, 'STUDENT_SESSION_CYCLE_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS trg_student_session_cycles_no_delete
BEFORE DELETE ON student_session_cycles
BEGIN SELECT RAISE(ABORT, 'STUDENT_SESSION_CYCLE_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS trg_student_session_events_no_update
BEFORE UPDATE ON student_session_attendance_events
BEGIN SELECT RAISE(ABORT, 'STUDENT_SESSION_EVENT_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS trg_student_session_events_no_delete
BEFORE DELETE ON student_session_attendance_events
BEGIN SELECT RAISE(ABORT, 'STUDENT_SESSION_EVENT_APPEND_ONLY'); END;


-- 한 번 회차 원장의 사용 근거가 된 check는 학생의 현재 결제 방식·회차 시작일·보강
-- 상태가 바뀌어도 영구 정본이다. generic LWW의 stale 재전송과 동일 att 메모 수정만 허용한다.
CREATE TRIGGER IF NOT EXISTS trg_session4_event_check_att_lock_insert
BEFORE INSERT ON checks
WHEN NEW.app = 'task'
  AND json_valid(NEW.data)
  AND EXISTS (
    SELECT 1 FROM student_session_attendance_events AS event
    WHERE event.app = NEW.app AND event.check_key = NEW.k
  )
  AND (
    NOT EXISTS (
      SELECT 1 FROM checks AS current WHERE current.app = NEW.app AND current.k = NEW.k
    )
    OR EXISTS (
      SELECT 1 FROM checks AS current
      WHERE current.app = NEW.app AND current.k = NEW.k
        AND NEW.updated_at > current.updated_at
        AND (
          NOT json_valid(current.data)
          OR CAST(json_extract(current.data, '$.att') AS TEXT)
            IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

CREATE TRIGGER IF NOT EXISTS trg_session4_event_check_att_lock_update
BEFORE UPDATE OF data ON checks
WHEN OLD.app = 'task'
  AND json_valid(OLD.data) AND json_valid(NEW.data)
  AND CAST(json_extract(OLD.data, '$.att') AS TEXT)
    IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
  AND EXISTS (
    SELECT 1 FROM student_session_attendance_events AS event
    WHERE event.app = OLD.app AND event.check_key = OLD.k
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;


-- 회차제 출결은 수업일 KST 23:50에 확정된다. generic /sync의 INSERT ... ON CONFLICT도
-- BEFORE INSERT를 먼저 거치므로, 기존 att와 같은 재전송만 통과시키고 신규·변경은 막는다.
CREATE TRIGGER IF NOT EXISTS trg_session4_check_att_lock_insert
BEFORE INSERT ON checks
WHEN NEW.app = 'task'
  AND json_valid(NEW.data)
  AND instr(NEW.k, '|') > 1
  AND instr(substr(NEW.k, instr(NEW.k, '|') + 1), '|') = 0
  AND strftime('%Y-%m-%d', substr(NEW.k, instr(NEW.k, '|') + 1)) =
    substr(NEW.k, instr(NEW.k, '|') + 1)
  AND (
    substr(NEW.k, instr(NEW.k, '|') + 1) < date('now', '+9 hours')
    OR (
      substr(NEW.k, instr(NEW.k, '|') + 1) = date('now', '+9 hours')
      AND time('now', '+9 hours') >= '23:50:00'
    )
  )
  AND COALESCE(CAST(json_extract(NEW.data, '$.att') AS TEXT), '') <> ''
  AND EXISTS (
    SELECT 1
    FROM tasks AS task, private_rosters AS roster,
      json_each(roster.data, '$.roster.students') AS student
    WHERE task.app = NEW.app
      AND roster.app = NEW.app
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_valid(roster.data)
      AND task.id = substr(NEW.k, 1, instr(NEW.k, '|') - 1)
      AND json_extract(task.data, '$.id') = task.id
      AND json_extract(task.data, '$.staffId') = task.owner
      AND (
        json_extract(task.data, '$.taskKind') = 'lesson_instruction'
        OR COALESCE(json_extract(task.data, '$.lessonFormVersion'), 0) >= 1
        OR COALESCE(json_extract(task.data, '$.intakeVersion'), 0) >= 1
      )
      AND (
        (
          COALESCE(CAST(json_extract(task.data, '$.lessonInstanceType') AS TEXT), '') <> 'makeup'
          AND COALESCE(CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT), '') = ''
        )
        OR (
          json_extract(task.data, '$.lessonInstanceType') = 'makeup'
          AND task.id = 'makeup_lesson_' || CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
          AND json_extract(task.data, '$.start') = substr(NEW.k, instr(NEW.k, '|') + 1)
          AND json_extract(task.data, '$.end') = substr(NEW.k, instr(NEW.k, '|') + 1)
          AND EXISTS (
            SELECT 1 FROM makeup_cases AS makeup
            WHERE makeup.app = task.app
              AND makeup.case_id = json_extract(task.data, '$.makeupCaseId')
              AND makeup.student_id = json_extract(task.data, '$.studentId')
              AND makeup.confirmed_staff_id = task.owner
              AND (
                (
                  makeup.status = 'confirmed'
                  AND substr(makeup.confirmed_start_at, 1, 10) = substr(NEW.k, instr(NEW.k, '|') + 1)
                  AND substr(makeup.confirmed_end_at, 1, 10) = substr(NEW.k, instr(NEW.k, '|') + 1)
                )
                OR (
                  makeup.status = 'completed'
                  AND makeup.completed_at IS NOT NULL AND makeup.completed_by IS NOT NULL
                  AND json_extract(makeup.history,
                    '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'complete'
                )
              )
              AND (
                json_extract(makeup.history, '$[0].action') = 'create_from_absence'
                OR (
                  json_extract(makeup.history, '$[0].action') = 'create_manual'
                  AND json_extract(makeup.history, '$[0].reason') = 'manual_absence'
                )
              )
          )
        )
      )
      AND (
        COALESCE(json_extract(task.data, '$.deleted'), 0) = 0
        OR strftime('%Y-%m-%d', CAST(json_extract(task.data, '$.end') AS TEXT)) =
          CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.start') AS TEXT), '') = ''
        OR substr(NEW.k, instr(NEW.k, '|') + 1) >= CAST(json_extract(task.data, '$.start') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.end') AS TEXT), '') = ''
        OR substr(NEW.k, instr(NEW.k, '|') + 1) <= CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND json_extract(student.value, '$.id') = json_extract(task.data, '$.studentId')
      AND json_extract(student.value, '$.billingMode') = 'session4'
      AND strftime('%Y-%m-%d', CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)) =
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
      AND substr(NEW.k, instr(NEW.k, '|') + 1) >=
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
  )
  AND (
    NOT EXISTS (
      SELECT 1 FROM checks AS current WHERE current.app = NEW.app AND current.k = NEW.k
    )
    OR EXISTS (
      SELECT 1 FROM checks AS current
      WHERE current.app = NEW.app AND current.k = NEW.k
        AND NEW.updated_at > current.updated_at
        AND (
          NOT json_valid(current.data)
          OR CAST(json_extract(current.data, '$.att') AS TEXT)
            IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

CREATE TRIGGER IF NOT EXISTS trg_session4_check_att_lock_update
BEFORE UPDATE OF data ON checks
WHEN OLD.app = 'task'
  AND json_valid(OLD.data) AND json_valid(NEW.data)
  AND CAST(json_extract(OLD.data, '$.att') AS TEXT)
    IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
  AND instr(OLD.k, '|') > 1
  AND instr(substr(OLD.k, instr(OLD.k, '|') + 1), '|') = 0
  AND strftime('%Y-%m-%d', substr(OLD.k, instr(OLD.k, '|') + 1)) =
    substr(OLD.k, instr(OLD.k, '|') + 1)
  AND (
    substr(OLD.k, instr(OLD.k, '|') + 1) < date('now', '+9 hours')
    OR (
      substr(OLD.k, instr(OLD.k, '|') + 1) = date('now', '+9 hours')
      AND time('now', '+9 hours') >= '23:50:00'
    )
  )
  AND EXISTS (
    SELECT 1
    FROM tasks AS task, private_rosters AS roster,
      json_each(roster.data, '$.roster.students') AS student
    WHERE task.app = OLD.app
      AND roster.app = OLD.app
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_valid(roster.data)
      AND task.id = substr(OLD.k, 1, instr(OLD.k, '|') - 1)
      AND json_extract(task.data, '$.id') = task.id
      AND json_extract(task.data, '$.staffId') = task.owner
      AND (
        json_extract(task.data, '$.taskKind') = 'lesson_instruction'
        OR COALESCE(json_extract(task.data, '$.lessonFormVersion'), 0) >= 1
        OR COALESCE(json_extract(task.data, '$.intakeVersion'), 0) >= 1
      )
      AND (
        (
          COALESCE(CAST(json_extract(task.data, '$.lessonInstanceType') AS TEXT), '') <> 'makeup'
          AND COALESCE(CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT), '') = ''
        )
        OR (
          json_extract(task.data, '$.lessonInstanceType') = 'makeup'
          AND task.id = 'makeup_lesson_' || CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
          AND json_extract(task.data, '$.start') = substr(OLD.k, instr(OLD.k, '|') + 1)
          AND json_extract(task.data, '$.end') = substr(OLD.k, instr(OLD.k, '|') + 1)
          AND EXISTS (
            SELECT 1 FROM makeup_cases AS makeup
            WHERE makeup.app = task.app
              AND makeup.case_id = json_extract(task.data, '$.makeupCaseId')
              AND makeup.student_id = json_extract(task.data, '$.studentId')
              AND makeup.confirmed_staff_id = task.owner
              AND (
                (
                  makeup.status = 'confirmed'
                  AND substr(makeup.confirmed_start_at, 1, 10) = substr(OLD.k, instr(OLD.k, '|') + 1)
                  AND substr(makeup.confirmed_end_at, 1, 10) = substr(OLD.k, instr(OLD.k, '|') + 1)
                )
                OR (
                  makeup.status = 'completed'
                  AND makeup.completed_at IS NOT NULL AND makeup.completed_by IS NOT NULL
                  AND json_extract(makeup.history,
                    '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'complete'
                )
              )
              AND (
                json_extract(makeup.history, '$[0].action') = 'create_from_absence'
                OR (
                  json_extract(makeup.history, '$[0].action') = 'create_manual'
                  AND json_extract(makeup.history, '$[0].reason') = 'manual_absence'
                )
              )
          )
        )
      )
      AND (
        COALESCE(json_extract(task.data, '$.deleted'), 0) = 0
        OR strftime('%Y-%m-%d', CAST(json_extract(task.data, '$.end') AS TEXT)) =
          CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.start') AS TEXT), '') = ''
        OR substr(OLD.k, instr(OLD.k, '|') + 1) >= CAST(json_extract(task.data, '$.start') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.end') AS TEXT), '') = ''
        OR substr(OLD.k, instr(OLD.k, '|') + 1) <= CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND json_extract(student.value, '$.id') = json_extract(task.data, '$.studentId')
      AND json_extract(student.value, '$.billingMode') = 'session4'
      AND strftime('%Y-%m-%d', CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)) =
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
      AND substr(OLD.k, instr(OLD.k, '|') + 1) >=
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;


-- 당일 남은 수업 인계. 정규 tasks/checks/session_packs는 변경하지 않는다.
CREATE TABLE IF NOT EXISTS lesson_handoffs (
  app                   TEXT NOT NULL CHECK (app = 'task'),
  handoff_id            TEXT NOT NULL CHECK (
    length(handoff_id) = 35 AND handoff_id GLOB 'lh_[0-9a-f]*'
    AND substr(handoff_id,4) NOT GLOB '*[^0-9a-f]*'
  ),
  data_generation       INTEGER NOT NULL CHECK (data_generation >= 0),
  lesson_task_id        TEXT NOT NULL CHECK (length(lesson_task_id) BETWEEN 1 AND 128),
  student_id            TEXT NOT NULL CHECK (length(student_id) BETWEEN 1 AND 128),
  source_date           TEXT NOT NULL CHECK (length(source_date) = 10 AND strftime('%Y-%m-%d',source_date) = source_date),
  record_date           TEXT NOT NULL CHECK (length(record_date) = 10 AND strftime('%Y-%m-%d',record_date) = record_date),
  slot_id               TEXT NOT NULL DEFAULT '' CHECK (length(slot_id) <= 128),
  source_staff_id       TEXT NOT NULL CHECK (length(source_staff_id) BETWEEN 1 AND 128),
  recipient_staff_id    TEXT NOT NULL CHECK (length(recipient_staff_id) BETWEEN 1 AND 128 AND recipient_staff_id <> source_staff_id),
  visit_id              TEXT,
  start_time            TEXT NOT NULL CHECK (length(start_time) = 5 AND start_time GLOB '[0-2][0-9]:[0-5][0-9]' AND start_time < '24:00'),
  total_half_units      INTEGER NOT NULL CHECK (total_half_units BETWEEN 1 AND 12),
  completed_half_units  INTEGER NOT NULL CHECK (completed_half_units >= 0),
  remaining_half_units  INTEGER NOT NULL CHECK (remaining_half_units >= 1),
  note                  TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 2000),
  source_memo_json      TEXT NOT NULL CHECK (json_valid(source_memo_json) AND json_type(source_memo_json) = 'object'),
  memo_json             TEXT NOT NULL CHECK (json_valid(memo_json) AND json_type(memo_json) = 'object'),
  student_snapshot_json TEXT NOT NULL CHECK (json_valid(student_snapshot_json) AND json_type(student_snapshot_json) = 'object'),
  lesson_snapshot_json  TEXT NOT NULL CHECK (json_valid(lesson_snapshot_json) AND json_type(lesson_snapshot_json) = 'object'),
  status                TEXT NOT NULL CHECK (status IN ('pending','accepted','completed','cancelled')),
  revision              INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at            INTEGER NOT NULL CHECK (created_at > 0),
  updated_at            INTEGER NOT NULL CHECK (updated_at >= created_at),
  created_by            TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 128),
  updated_by            TEXT NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 128),
  accepted_at           INTEGER,
  completed_at          INTEGER,
  cancelled_at          INTEGER,
  cancel_reason         TEXT NOT NULL DEFAULT '' CHECK (length(cancel_reason) <= 500),
  PRIMARY KEY (app,handoff_id),
  CHECK (completed_half_units + remaining_half_units = total_half_units),
  CHECK (accepted_at IS NULL OR accepted_at >= created_at),
  CHECK (completed_at IS NULL OR (accepted_at IS NOT NULL AND completed_at >= accepted_at)),
  CHECK (cancelled_at IS NULL OR cancelled_at >= created_at),
  CHECK (
    (status = 'pending' AND accepted_at IS NULL AND completed_at IS NULL AND cancelled_at IS NULL)
    OR (status = 'accepted' AND accepted_at IS NOT NULL AND completed_at IS NULL AND cancelled_at IS NULL)
    OR (status = 'completed' AND accepted_at IS NOT NULL AND completed_at IS NOT NULL AND cancelled_at IS NULL)
    OR (status = 'cancelled' AND cancelled_at IS NOT NULL AND length(trim(cancel_reason)) > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_lesson_handoffs_one_source
  ON lesson_handoffs(app,lesson_task_id,source_date)
  WHERE status <> 'cancelled';
CREATE INDEX IF NOT EXISTS idx_lesson_handoffs_day_source
  ON lesson_handoffs(app,data_generation,record_date,source_staff_id);
CREATE INDEX IF NOT EXISTS idx_lesson_handoffs_day_recipient
  ON lesson_handoffs(app,data_generation,record_date,recipient_staff_id);

CREATE TABLE IF NOT EXISTS lesson_handoff_events (
  app          TEXT NOT NULL CHECK (app = 'task'),
  event_id     TEXT NOT NULL CHECK (
    length(event_id) = 36 AND event_id GLOB 'lhe_[0-9a-f]*'
    AND substr(event_id,5) NOT GLOB '*[^0-9a-f]*'
  ),
  handoff_id   TEXT NOT NULL,
  revision     INTEGER NOT NULL CHECK (revision >= 1),
  event_type   TEXT NOT NULL CHECK (event_type IN ('create','accept','save','complete','cancel')),
  event_data   TEXT NOT NULL CHECK (json_valid(event_data)),
  actor_id     TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
  created_at   INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app,event_id),
  UNIQUE (app,handoff_id,revision),
  FOREIGN KEY (app,handoff_id) REFERENCES lesson_handoffs(app,handoff_id)
);

CREATE INDEX IF NOT EXISTS idx_lesson_handoff_events_handoff
  ON lesson_handoff_events(app,handoff_id,revision);

CREATE TRIGGER IF NOT EXISTS trg_lesson_handoffs_immutable
BEFORE UPDATE ON lesson_handoffs
WHEN NEW.app IS NOT OLD.app
  OR NEW.handoff_id IS NOT OLD.handoff_id
  OR NEW.data_generation IS NOT OLD.data_generation
  OR NEW.lesson_task_id IS NOT OLD.lesson_task_id
  OR NEW.student_id IS NOT OLD.student_id
  OR NEW.source_date IS NOT OLD.source_date
  OR NEW.record_date IS NOT OLD.record_date
  OR NEW.slot_id IS NOT OLD.slot_id
  OR NEW.source_staff_id IS NOT OLD.source_staff_id
  OR NEW.recipient_staff_id IS NOT OLD.recipient_staff_id
  OR NEW.visit_id IS NOT OLD.visit_id
  OR NEW.start_time IS NOT OLD.start_time
  OR NEW.total_half_units IS NOT OLD.total_half_units
  OR NEW.completed_half_units IS NOT OLD.completed_half_units
  OR NEW.remaining_half_units IS NOT OLD.remaining_half_units
  OR NEW.note IS NOT OLD.note
  OR NEW.source_memo_json IS NOT OLD.source_memo_json
  OR NEW.student_snapshot_json IS NOT OLD.student_snapshot_json
  OR NEW.lesson_snapshot_json IS NOT OLD.lesson_snapshot_json
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.created_by IS NOT OLD.created_by
  OR NEW.revision <> OLD.revision + 1
  OR NEW.updated_at <= OLD.updated_at
  OR (OLD.accepted_at IS NOT NULL AND NEW.accepted_at IS NOT OLD.accepted_at)
  OR (OLD.completed_at IS NOT NULL AND NEW.completed_at IS NOT OLD.completed_at)
BEGIN
  SELECT RAISE(ABORT, 'LESSON_HANDOFF_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_lesson_handoffs_transition
BEFORE UPDATE ON lesson_handoffs
WHEN NOT (
  (OLD.status = 'pending' AND NEW.status IN ('accepted','cancelled'))
  OR (OLD.status = 'accepted' AND NEW.status IN ('accepted','completed','cancelled'))
  OR (OLD.status = 'completed' AND NEW.status IN ('completed','cancelled'))
)
BEGIN
  SELECT RAISE(ABORT, 'LESSON_HANDOFF_TRANSITION_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS trg_lesson_handoffs_no_delete
BEFORE DELETE ON lesson_handoffs
BEGIN
  SELECT RAISE(ABORT, 'LESSON_HANDOFF_NO_DELETE');
END;
CREATE TRIGGER IF NOT EXISTS trg_lesson_handoff_events_no_update
BEFORE UPDATE ON lesson_handoff_events
BEGIN
  SELECT RAISE(ABORT, 'LESSON_HANDOFF_EVENT_IMMUTABLE');
END;
CREATE TRIGGER IF NOT EXISTS trg_lesson_handoff_events_no_delete
BEFORE DELETE ON lesson_handoff_events
BEGIN
  SELECT RAISE(ABORT, 'LESSON_HANDOFF_EVENT_IMMUTABLE');
END;

-- consult 문화상품권 교환이 처리 중인 학생은 삭제하거나 대표·관리자로 전환할 수 없다.
-- Worker 선조회와 함께 D1에서 claim/직원 변경 경합을 원자적으로 차단한다.
CREATE TRIGGER IF NOT EXISTS trg_consult_reward_staff_update_guard
BEFORE UPDATE ON staff
WHEN OLD.app = 'consult'
  AND json_valid(NEW.data) = 1
  AND (
    COALESCE(json_extract(NEW.data, '$.deleted'), 0) = 1
    OR COALESCE(json_extract(NEW.data, '$.owner'), 0) = 1
    OR COALESCE(json_extract(NEW.data, '$.manager'), 0) = 1
  )
  AND EXISTS (
    SELECT 1
    FROM checks AS reward_row
    WHERE reward_row.app = 'consult'
      AND reward_row.owner = OLD.id
      AND json_valid(reward_row.data) = 1
      AND json_extract(reward_row.data, '$.kind') = 'consult_reward_redemption'
      AND json_extract(reward_row.data, '$.version') = 1
      AND json_extract(reward_row.data, '$.staffId') = OLD.id
      AND json_extract(reward_row.data, '$.status') = 'processing'
      AND reward_row.k = '__rewardtx__' || OLD.id || '|' || json_extract(reward_row.data, '$.requestId')
  )
BEGIN
  SELECT RAISE(ABORT, 'REWARD_PROCESSING_LOCK');
END;

CREATE TRIGGER IF NOT EXISTS trg_consult_reward_staff_delete_guard
BEFORE DELETE ON staff
WHEN OLD.app = 'consult'
  AND EXISTS (
    SELECT 1
    FROM checks AS reward_row
    WHERE reward_row.app = 'consult'
      AND reward_row.owner = OLD.id
      AND json_valid(reward_row.data) = 1
      AND json_extract(reward_row.data, '$.kind') = 'consult_reward_redemption'
      AND json_extract(reward_row.data, '$.version') = 1
      AND json_extract(reward_row.data, '$.staffId') = OLD.id
      AND json_extract(reward_row.data, '$.status') = 'processing'
      AND reward_row.k = '__rewardtx__' || OLD.id || '|' || json_extract(reward_row.data, '$.requestId')
  )
BEGIN
  SELECT RAISE(ABORT, 'REWARD_PROCESSING_LOCK');
END;

-- 학부모 피드백 AI 다듬기의 호출 상한과 개인정보 비노출 결과 캐시.
-- 캐시 키는 Worker secret으로 HMAC 처리하며 원문·학생명·학생/수업 ID를 저장하지 않는다.
CREATE TABLE IF NOT EXISTS feedback_polish_daily_usage (
  app           TEXT    NOT NULL CHECK (app = 'task'),
  usage_day_utc TEXT    NOT NULL CHECK (
    length(usage_day_utc) = 10
    AND strftime('%Y-%m-%d', usage_day_utc) = usage_day_utc
  ),
  ai_calls      INTEGER NOT NULL CHECK (ai_calls BETWEEN 1 AND 150),
  updated_at    INTEGER NOT NULL CHECK (updated_at > 0),
  PRIMARY KEY (app, usage_day_utc)
);

CREATE TABLE IF NOT EXISTS feedback_polish_cache (
  app            TEXT    NOT NULL CHECK (app = 'task'),
  cache_key      TEXT    NOT NULL CHECK (
    length(cache_key) = 64 AND cache_key NOT GLOB '*[^0-9a-f]*'
  ),
  prompt_version TEXT    NOT NULL CHECK (length(prompt_version) BETWEEN 1 AND 32),
  state          TEXT    NOT NULL CHECK (state IN ('pending', 'ready', 'failed')),
  result_text    TEXT,
  failure_reason TEXT,
  claim_token    TEXT,
  lease_until    INTEGER,
  max_chars      INTEGER NOT NULL CHECK (max_chars BETWEEN 20 AND 600),
  created_at     INTEGER NOT NULL CHECK (created_at > 0),
  updated_at     INTEGER NOT NULL CHECK (updated_at >= created_at),
  expires_at     INTEGER NOT NULL CHECK (expires_at > created_at),
  PRIMARY KEY (app, cache_key),
  CHECK (
    (state = 'pending'
      AND result_text IS NULL
      AND failure_reason IS NULL
      AND claim_token IS NOT NULL
      AND length(claim_token) = 64
      AND claim_token NOT GLOB '*[^0-9a-f]*'
      AND lease_until IS NOT NULL
      AND lease_until > created_at)
    OR
    (state = 'ready'
      AND result_text IS NOT NULL
      AND length(result_text) BETWEEN 20 AND max_chars
      AND failure_reason IS NULL
      AND claim_token IS NULL
      AND lease_until IS NULL)
    OR
    (state = 'failed'
      AND result_text IS NULL
      AND failure_reason IN ('busy', 'ai_failed', 'ai_invalid')
      AND claim_token IS NULL
      AND lease_until IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_feedback_polish_cache_expiry
  ON feedback_polish_cache(app, expires_at);

-- 회차 원장 정정은 기존 063 원장을 수정하지 않고 새 세대를 append-only로 쌓는다.
-- 이름·연락처는 저장하지 않으며 stable studentId와 출결 근거만 보존한다.

CREATE TABLE IF NOT EXISTS student_session_ledger_generations (
  app                      TEXT    NOT NULL CHECK (app = 'task'),
  student_id               TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 160),
  configured_start_date    TEXT    NOT NULL CHECK (
    length(configured_start_date) = 10
    AND strftime('%Y-%m-%d', configured_start_date) = configured_start_date
  ),
  generation               INTEGER NOT NULL CHECK (generation >= 1),
  source_cutoff_date       TEXT    NOT NULL CHECK (
    length(source_cutoff_date) = 10
    AND strftime('%Y-%m-%d', source_cutoff_date) = source_cutoff_date
  ),
  kind                     TEXT    NOT NULL CHECK (kind IN ('system_backfill','admin_reconciliation')),
  supersedes_generation    INTEGER,
  supersedes_event_count   INTEGER NOT NULL CHECK (supersedes_event_count >= 0),
  reason_code              TEXT    NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 80),
  actor                    TEXT    NOT NULL CHECK (length(actor) BETWEEN 1 AND 160),
  created_at               INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, student_id, configured_start_date, generation),
  FOREIGN KEY (app, student_id, configured_start_date, supersedes_generation)
    REFERENCES student_session_ledger_generations(
      app, student_id, configured_start_date, generation
    ),
  CHECK (
    (generation = 1 AND supersedes_generation IS NULL AND supersedes_event_count = 0)
    OR
    (generation > 1 AND supersedes_generation IS NOT NULL
      AND supersedes_generation = generation - 1)
  )
);

CREATE INDEX IF NOT EXISTS idx_student_session_ledger_generations_latest
  ON student_session_ledger_generations(
    app, student_id, configured_start_date, generation DESC
  );

CREATE TABLE IF NOT EXISTS student_session_ledger_cycles (
  app                      TEXT    NOT NULL CHECK (app = 'task'),
  student_id               TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 160),
  configured_start_date    TEXT    NOT NULL CHECK (
    length(configured_start_date) = 10
    AND strftime('%Y-%m-%d', configured_start_date) = configured_start_date
  ),
  generation               INTEGER NOT NULL CHECK (generation >= 1),
  cycle_number             INTEGER NOT NULL CHECK (cycle_number >= 1),
  cycle_start_date         TEXT    NOT NULL CHECK (
    length(cycle_start_date) = 10
    AND strftime('%Y-%m-%d', cycle_start_date) = cycle_start_date
  ),
  created_at               INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (
    app, student_id, configured_start_date, generation, cycle_number
  ),
  FOREIGN KEY (app, student_id, configured_start_date, generation)
    REFERENCES student_session_ledger_generations(
      app, student_id, configured_start_date, generation
    )
);

CREATE INDEX IF NOT EXISTS idx_student_session_ledger_cycles_latest
  ON student_session_ledger_cycles(
    app, student_id, configured_start_date, generation DESC, cycle_number DESC
  );

CREATE TABLE IF NOT EXISTS student_session_ledger_events (
  app                      TEXT    NOT NULL CHECK (app = 'task'),
  student_id               TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 160),
  configured_start_date    TEXT    NOT NULL CHECK (
    length(configured_start_date) = 10
    AND strftime('%Y-%m-%d', configured_start_date) = configured_start_date
  ),
  generation               INTEGER NOT NULL CHECK (generation >= 1),
  cycle_number             INTEGER NOT NULL CHECK (cycle_number >= 1),
  session_number           INTEGER NOT NULL CHECK (session_number BETWEEN 1 AND 4),
  lesson_task_id           TEXT    NOT NULL CHECK (length(lesson_task_id) BETWEEN 1 AND 160),
  attendance_date          TEXT    NOT NULL CHECK (
    length(attendance_date) = 10
    AND strftime('%Y-%m-%d', attendance_date) = attendance_date
  ),
  attendance_status        TEXT    NOT NULL CHECK (attendance_status IN ('P','L','E')),
  source_kind              TEXT    NOT NULL CHECK (source_kind IN ('check','admin_attested')),
  check_key                TEXT    NOT NULL CHECK (length(check_key) BETWEEN 3 AND 180),
  created_at               INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (
    app, student_id, configured_start_date, generation, cycle_number, session_number
  ),
  UNIQUE (
    app, student_id, configured_start_date, generation, lesson_task_id, attendance_date
  ),
  FOREIGN KEY (
    app, student_id, configured_start_date, generation, cycle_number
  ) REFERENCES student_session_ledger_cycles(
    app, student_id, configured_start_date, generation, cycle_number
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_student_session_ledger_events_source
  ON student_session_ledger_events(
    app, student_id, configured_start_date, generation, check_key
  );

CREATE INDEX IF NOT EXISTS idx_student_session_ledger_events_cycle
  ON student_session_ledger_events(
    app, student_id, configured_start_date, generation DESC, cycle_number, session_number
  );

-- 063의 모든 정본을 세대 1로 복사한다. WHERE NOT EXISTS 덕분에 이후 세대가 생긴 뒤
-- 이 파일을 다시 실행해도 superseded 세대에 INSERT trigger가 발동하지 않는다.
INSERT INTO student_session_ledger_generations(
  app, student_id, configured_start_date, generation, source_cutoff_date, kind,
  supersedes_generation, supersedes_event_count, reason_code, actor, created_at
)
SELECT cycle.app,
  cycle.student_id,
  cycle.configured_start_date,
  1,
  CASE
    WHEN MAX(event.attendance_date) IS NOT NULL
      AND MAX(event.attendance_date) > cycle.configured_start_date
      THEN MAX(event.attendance_date)
    ELSE cycle.configured_start_date
  END,
  'system_backfill',
  NULL,
  0,
  'legacy_063_migration',
  'system:migration:064',
  MIN(cycle.created_at)
FROM student_session_cycles AS cycle
LEFT JOIN student_session_attendance_events AS event
  ON event.app = cycle.app
  AND event.student_id = cycle.student_id
  AND event.configured_start_date = cycle.configured_start_date
WHERE NOT EXISTS (
  SELECT 1
  FROM student_session_ledger_generations AS existing
  WHERE existing.app = cycle.app
    AND existing.student_id = cycle.student_id
    AND existing.configured_start_date = cycle.configured_start_date
    AND existing.generation = 1
)
GROUP BY cycle.app, cycle.student_id, cycle.configured_start_date;

INSERT INTO student_session_ledger_cycles(
  app, student_id, configured_start_date, generation,
  cycle_number, cycle_start_date, created_at
)
SELECT legacy.app,
  legacy.student_id,
  legacy.configured_start_date,
  1,
  legacy.cycle_number,
  legacy.cycle_start_date,
  legacy.created_at
FROM student_session_cycles AS legacy
WHERE NOT EXISTS (
  SELECT 1
  FROM student_session_ledger_cycles AS existing
  WHERE existing.app = legacy.app
    AND existing.student_id = legacy.student_id
    AND existing.configured_start_date = legacy.configured_start_date
    AND existing.generation = 1
    AND existing.cycle_number = legacy.cycle_number
)
AND NOT EXISTS (
  SELECT 1
  FROM student_session_ledger_generations AS newer
  WHERE newer.app = legacy.app
    AND newer.student_id = legacy.student_id
    AND newer.configured_start_date = legacy.configured_start_date
    AND newer.generation > 1
);

INSERT INTO student_session_ledger_events(
  app, student_id, configured_start_date, generation, cycle_number, session_number,
  lesson_task_id, attendance_date, attendance_status, source_kind, check_key, created_at
)
SELECT legacy.app,
  legacy.student_id,
  legacy.configured_start_date,
  1,
  legacy.cycle_number,
  legacy.session_number,
  legacy.lesson_task_id,
  legacy.attendance_date,
  legacy.attendance_status,
  'check',
  legacy.check_key,
  legacy.created_at
FROM student_session_attendance_events AS legacy
WHERE NOT EXISTS (
  SELECT 1
  FROM student_session_ledger_events AS existing
  WHERE existing.app = legacy.app
    AND existing.student_id = legacy.student_id
    AND existing.configured_start_date = legacy.configured_start_date
    AND existing.generation = 1
    AND existing.cycle_number = legacy.cycle_number
    AND existing.session_number = legacy.session_number
)
AND NOT EXISTS (
  SELECT 1
  FROM student_session_ledger_generations AS newer
  WHERE newer.app = legacy.app
    AND newer.student_id = legacy.student_id
    AND newer.configured_start_date = legacy.configured_start_date
    AND newer.generation > 1
);

-- 세대 생성은 바로 직전의 최신 세대와 그 이벤트 수를 정확히 알고 있을 때만 성공한다.
-- append-only 이벤트 수가 CAS 역할을 하므로 동시에 시작된 정정 중 하나만 확정된다.
CREATE TRIGGER IF NOT EXISTS trg_student_session_ledger_generation_sequence
BEFORE INSERT ON student_session_ledger_generations
WHEN (
  NEW.generation = 1
  AND EXISTS (
    SELECT 1 FROM student_session_ledger_generations AS existing
    WHERE existing.app = NEW.app
      AND existing.student_id = NEW.student_id
      AND existing.configured_start_date = NEW.configured_start_date
  )
) OR (
  NEW.generation > 1
  AND (
    NOT EXISTS (
      SELECT 1 FROM student_session_ledger_generations AS previous
      WHERE previous.app = NEW.app
        AND previous.student_id = NEW.student_id
        AND previous.configured_start_date = NEW.configured_start_date
    )
    OR NEW.supersedes_generation <> (
      SELECT MAX(previous.generation)
      FROM student_session_ledger_generations AS previous
      WHERE previous.app = NEW.app
        AND previous.student_id = NEW.student_id
        AND previous.configured_start_date = NEW.configured_start_date
    )
    OR NEW.generation <> NEW.supersedes_generation + 1
    OR NEW.supersedes_event_count <> (
      SELECT COUNT(*)
      FROM student_session_ledger_events AS previous_event
      WHERE previous_event.app = NEW.app
        AND previous_event.student_id = NEW.student_id
        AND previous_event.configured_start_date = NEW.configured_start_date
        AND previous_event.generation = NEW.supersedes_generation
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_GENERATION_CONFLICT');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_ledger_cycle_current
BEFORE INSERT ON student_session_ledger_cycles
WHEN NEW.generation <> COALESCE((
  SELECT MAX(current.generation)
  FROM student_session_ledger_generations AS current
  WHERE current.app = NEW.app
    AND current.student_id = NEW.student_id
    AND current.configured_start_date = NEW.configured_start_date
), 0)
OR (NEW.cycle_number = 1 AND NEW.cycle_start_date <> NEW.configured_start_date)
OR (
  NEW.cycle_number > 1
  AND NOT EXISTS (
    SELECT 1
    FROM student_session_ledger_cycles AS previous
    JOIN student_session_ledger_events AS final_event
      ON final_event.app = previous.app
      AND final_event.student_id = previous.student_id
      AND final_event.configured_start_date = previous.configured_start_date
      AND final_event.generation = previous.generation
      AND final_event.cycle_number = previous.cycle_number
      AND final_event.session_number = 4
    WHERE previous.app = NEW.app
      AND previous.student_id = NEW.student_id
      AND previous.configured_start_date = NEW.configured_start_date
      AND previous.generation = NEW.generation
      AND previous.cycle_number = NEW.cycle_number - 1
      AND NEW.cycle_start_date >= final_event.attendance_date
      AND 4 = (
        SELECT COUNT(*)
        FROM student_session_ledger_events AS previous_event
        WHERE previous_event.app = previous.app
          AND previous_event.student_id = previous.student_id
          AND previous_event.configured_start_date = previous.configured_start_date
          AND previous_event.generation = previous.generation
          AND previous_event.cycle_number = previous.cycle_number
      )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_CYCLE_SEQUENCE');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_ledger_event_current
BEFORE INSERT ON student_session_ledger_events
WHEN NEW.generation <> COALESCE((
  SELECT MAX(current.generation)
  FROM student_session_ledger_generations AS current
  WHERE current.app = NEW.app
    AND current.student_id = NEW.student_id
    AND current.configured_start_date = NEW.configured_start_date
), 0)
OR NOT EXISTS (
  SELECT 1
  FROM student_session_ledger_generations AS current
  WHERE current.app = NEW.app
    AND current.student_id = NEW.student_id
    AND current.configured_start_date = NEW.configured_start_date
    AND current.generation = NEW.generation
    AND (
      (current.kind = 'system_backfill' AND NEW.source_kind = 'check')
      OR
      (
        current.kind = 'admin_reconciliation'
        AND (
          (NEW.source_kind = 'admin_attested'
            AND NEW.attendance_date <= current.source_cutoff_date)
          OR
          (NEW.source_kind = 'check'
            AND NEW.attendance_date > current.source_cutoff_date)
        )
      )
    )
)
OR NOT EXISTS (
  SELECT 1
  FROM student_session_ledger_cycles AS cycle
  WHERE cycle.app = NEW.app
    AND cycle.student_id = NEW.student_id
    AND cycle.configured_start_date = NEW.configured_start_date
    AND cycle.generation = NEW.generation
    AND cycle.cycle_number = NEW.cycle_number
    AND NEW.attendance_date >= cycle.cycle_start_date
    AND (
      NEW.cycle_number = 1
      OR NEW.session_number <> 1
      OR NEW.attendance_date = cycle.cycle_start_date
    )
)
OR (
  NEW.session_number > 1
  AND NOT EXISTS (
    SELECT 1
    FROM student_session_ledger_events AS previous
    WHERE previous.app = NEW.app
      AND previous.student_id = NEW.student_id
      AND previous.configured_start_date = NEW.configured_start_date
      AND previous.generation = NEW.generation
      AND previous.cycle_number = NEW.cycle_number
      AND previous.session_number = NEW.session_number - 1
      AND NEW.attendance_date >= previous.attendance_date
  )
)
OR NEW.session_number <> 1 + (
  SELECT COUNT(*)
  FROM student_session_ledger_events AS prior
  WHERE prior.app = NEW.app
    AND prior.student_id = NEW.student_id
    AND prior.configured_start_date = NEW.configured_start_date
    AND prior.generation = NEW.generation
    AND prior.cycle_number = NEW.cycle_number
)
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_EVENT_SEQUENCE');
END;

-- admin_attested도 실제 수업 task의 stable studentId를 반드시 가리킨다. 다만 관리자가
-- 과거 출석을 증빙하여 정정하는 경우 raw check 행이 없어도 허용한다.
CREATE TRIGGER IF NOT EXISTS trg_student_session_ledger_event_source
BEFORE INSERT ON student_session_ledger_events
WHEN NEW.check_key <> NEW.lesson_task_id || '|' || NEW.attendance_date
OR NOT EXISTS (
  SELECT 1
  FROM tasks AS task
  WHERE task.app = NEW.app
    AND task.id = NEW.lesson_task_id
    AND json_valid(task.data)
    AND json_type(task.data) = 'object'
    AND json_extract(task.data, '$.id') = NEW.lesson_task_id
    AND json_extract(task.data, '$.studentId') = NEW.student_id
    AND json_extract(task.data, '$.staffId') = task.owner
    AND (
      json_extract(task.data, '$.taskKind') = 'lesson_instruction'
      OR COALESCE(json_extract(task.data, '$.lessonFormVersion'), 0) >= 1
      OR COALESCE(json_extract(task.data, '$.intakeVersion'), 0) >= 1
    )
    AND (
      (
        COALESCE(CAST(json_extract(task.data, '$.lessonInstanceType') AS TEXT), '') <> 'makeup'
        AND COALESCE(CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT), '') = ''
      )
      OR EXISTS (
        SELECT 1
        FROM makeup_cases AS makeup
        WHERE makeup.app = task.app
          AND makeup.case_id = CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
          AND task.id = 'makeup_lesson_' || makeup.case_id
          AND makeup.student_id = NEW.student_id
          AND makeup.status IN ('confirmed','completed')
          AND json_extract(task.data, '$.lessonInstanceType') = 'makeup'
          AND (
            json_extract(makeup.history, '$[0].action') = 'create_from_absence'
            OR (
              json_extract(makeup.history, '$[0].action') = 'create_manual'
              AND json_extract(makeup.history, '$[0].reason') = 'manual_absence'
            )
          )
      )
    )
)
OR (
  NEW.source_kind = 'check'
  AND NOT EXISTS (
    SELECT 1
    FROM tasks AS task
    JOIN checks AS attendance
      ON attendance.app = task.app
      AND attendance.k = NEW.check_key
      AND attendance.owner = task.owner
    WHERE task.app = NEW.app
      AND task.id = NEW.lesson_task_id
      AND json_valid(attendance.data)
      AND json_type(attendance.data) = 'object'
      AND json_extract(attendance.data, '$.taskId') = NEW.lesson_task_id
      AND json_extract(attendance.data, '$.date') = NEW.attendance_date
      AND json_extract(attendance.data, '$.att') = NEW.attendance_status
  )
)
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_EVENT_SOURCE');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_ledger_generations_no_update
BEFORE UPDATE ON student_session_ledger_generations
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_GENERATION_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_ledger_generations_no_delete
BEFORE DELETE ON student_session_ledger_generations
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_GENERATION_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_ledger_cycles_no_update
BEFORE UPDATE ON student_session_ledger_cycles
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_CYCLE_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_ledger_cycles_no_delete
BEFORE DELETE ON student_session_ledger_cycles
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_CYCLE_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_ledger_events_no_update
BEFORE UPDATE ON student_session_ledger_events
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_EVENT_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_student_session_ledger_events_no_delete
BEFORE DELETE ON student_session_ledger_events
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_EVENT_APPEND_ONLY');
END;

-- admin_attested가 raw check 없이 먼저 만들어져도 이후 stale 태블릿 업로드가 정본을
-- 바꾸지 못한다. 같은 출결 상태의 메모 갱신과 generic LWW stale no-op는 계속 허용한다.
CREATE TRIGGER IF NOT EXISTS trg_session4_generation_event_check_att_lock_insert
BEFORE INSERT ON checks
WHEN NEW.app = 'task'
  AND json_valid(NEW.data)
  AND EXISTS (
    SELECT 1 FROM student_session_ledger_events AS event
    WHERE event.app = NEW.app AND event.check_key = NEW.k
  )
  AND (
    NOT EXISTS (
      SELECT 1 FROM checks AS current WHERE current.app = NEW.app AND current.k = NEW.k
    )
    OR EXISTS (
      SELECT 1 FROM checks AS current
      WHERE current.app = NEW.app AND current.k = NEW.k
        AND NEW.updated_at > current.updated_at
        AND (
          NOT json_valid(current.data)
          OR CAST(json_extract(current.data, '$.att') AS TEXT)
            IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

CREATE TRIGGER IF NOT EXISTS trg_session4_generation_event_check_att_lock_update
BEFORE UPDATE OF data ON checks
WHEN OLD.app = 'task'
  AND json_valid(OLD.data) AND json_valid(NEW.data)
  AND CAST(json_extract(OLD.data, '$.att') AS TEXT)
    IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
  AND EXISTS (
    SELECT 1 FROM student_session_ledger_events AS event
    WHERE event.app = OLD.app AND event.check_key = OLD.k
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

-- 기존 수강료 알림은 지우지 않고, 회차 원장의 각 세대에서 유효한지 별도 상태로 남긴다.
-- 상태가 없는 057 알림은 Worker가 legacy active로 읽어 이전 배포와 호환한다.
CREATE TABLE IF NOT EXISTS tuition_generation_alert_states (
  app                      TEXT    NOT NULL CHECK (app = 'task'),
  alert_id                 TEXT    NOT NULL CHECK (
    length(alert_id) = 56
    AND alert_id GLOB 'tga_[0-9a-f]*'
    AND substr(alert_id,5) NOT GLOB '*[^0-9a-f]*'
  ),
  student_id               TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 128),
  configured_start_date    TEXT    NOT NULL CHECK (
    length(configured_start_date) = 10
    AND strftime('%Y-%m-%d', configured_start_date) = configured_start_date
  ),
  ledger_generation        INTEGER NOT NULL CHECK (ledger_generation >= 1),
  state_revision           INTEGER NOT NULL CHECK (state_revision >= 1),
  state_sequence           INTEGER NOT NULL CHECK (state_sequence >= 1),
  cycle_start_date         TEXT    NOT NULL CHECK (
    length(cycle_start_date) = 10
    AND strftime('%Y-%m-%d', cycle_start_date) = cycle_start_date
  ),
  effective_status         TEXT    NOT NULL CHECK (effective_status IN ('active','suppressed')),
  trigger_task_id          TEXT,
  trigger_date             TEXT,
  reason_code              TEXT    NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 80),
  actor                    TEXT    NOT NULL CHECK (length(actor) BETWEEN 1 AND 160),
  created_at               INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (
    app, alert_id, configured_start_date, ledger_generation, state_revision
  ),
  UNIQUE (app, alert_id, state_sequence),
  FOREIGN KEY (app, alert_id)
    REFERENCES tuition_generation_alerts(app, alert_id),
  FOREIGN KEY (app, student_id, configured_start_date, ledger_generation)
    REFERENCES student_session_ledger_generations(
      app, student_id, configured_start_date, generation
    ),
  CHECK (
    (
      effective_status = 'active'
      AND trigger_task_id IS NOT NULL
      AND length(trigger_task_id) BETWEEN 1 AND 128
      AND trigger_date IS NOT NULL
      AND length(trigger_date) = 10
      AND strftime('%Y-%m-%d', trigger_date) = trigger_date
    )
    OR
    (
      effective_status = 'suppressed'
      AND trigger_task_id IS NULL
      AND trigger_date IS NULL
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_tuition_generation_alert_states_latest
  ON tuition_generation_alert_states(
    app, alert_id, configured_start_date,
    ledger_generation DESC, state_revision DESC
  );

CREATE INDEX IF NOT EXISTS idx_tuition_generation_alert_states_global
  ON tuition_generation_alert_states(app, alert_id, state_sequence DESC);

CREATE INDEX IF NOT EXISTS idx_tuition_generation_alert_states_student
  ON tuition_generation_alert_states(
    app, student_id, configured_start_date, ledger_generation DESC,
    effective_status, cycle_start_date, state_revision DESC
  );

-- alert의 원래 학생·회차와 같고 현재 최신 원장 세대에 대한 상태만 추가할 수 있다.
CREATE TRIGGER IF NOT EXISTS trg_tuition_generation_alert_state_identity
BEFORE INSERT ON tuition_generation_alert_states
WHEN NEW.ledger_generation <> COALESCE((
  SELECT MAX(current.generation)
  FROM student_session_ledger_generations AS current
  WHERE current.app = NEW.app
    AND current.student_id = NEW.student_id
    AND current.configured_start_date = NEW.configured_start_date
), 0)
OR NEW.state_revision <> 1 + COALESCE((
  SELECT MAX(existing.state_revision)
  FROM tuition_generation_alert_states AS existing
  WHERE existing.app = NEW.app
    AND existing.alert_id = NEW.alert_id
    AND existing.configured_start_date = NEW.configured_start_date
    AND existing.ledger_generation = NEW.ledger_generation
), 0)
OR NEW.state_sequence <> 1 + COALESCE((
  SELECT MAX(existing.state_sequence)
  FROM tuition_generation_alert_states AS existing
  WHERE existing.app = NEW.app
    AND existing.alert_id = NEW.alert_id
), 0)
OR NOT EXISTS (
  SELECT 1
  FROM tuition_generation_alerts AS alert
  WHERE alert.app = NEW.app
    AND alert.alert_id = NEW.alert_id
    AND alert.student_id = NEW.student_id
    AND alert.cycle_start_date = NEW.cycle_start_date
)
BEGIN
  SELECT RAISE(ABORT, 'TUITION_ALERT_STATE_IDENTITY');
END;

-- active는 최신 원장의 정확한 3회차 근거와 일치해야 한다. suppressed는 그 회차가
-- 사라졌거나 아직 3회에 도달하지 않은 정정 세대에서만 허용한다.
CREATE TRIGGER IF NOT EXISTS trg_tuition_generation_alert_state_effective
BEFORE INSERT ON tuition_generation_alert_states
WHEN (
  NEW.effective_status = 'active'
  AND NOT EXISTS (
    SELECT 1
    FROM student_session_ledger_cycles AS cycle
    JOIN student_session_ledger_events AS event
      ON event.app = cycle.app
      AND event.student_id = cycle.student_id
      AND event.configured_start_date = cycle.configured_start_date
      AND event.generation = cycle.generation
      AND event.cycle_number = cycle.cycle_number
    WHERE cycle.app = NEW.app
      AND cycle.student_id = NEW.student_id
      AND cycle.configured_start_date = NEW.configured_start_date
      AND cycle.generation = NEW.ledger_generation
      AND cycle.cycle_start_date = NEW.cycle_start_date
      AND event.session_number = 3
      AND event.lesson_task_id = NEW.trigger_task_id
      AND event.attendance_date = NEW.trigger_date
  )
)
OR (
  NEW.effective_status = 'suppressed'
  AND 3 <= (
    SELECT COUNT(*)
    FROM student_session_ledger_cycles AS cycle
    JOIN student_session_ledger_events AS event
      ON event.app = cycle.app
      AND event.student_id = cycle.student_id
      AND event.configured_start_date = cycle.configured_start_date
      AND event.generation = cycle.generation
      AND event.cycle_number = cycle.cycle_number
    WHERE cycle.app = NEW.app
      AND cycle.student_id = NEW.student_id
      AND cycle.configured_start_date = NEW.configured_start_date
      AND cycle.generation = NEW.ledger_generation
      AND cycle.cycle_start_date = NEW.cycle_start_date
  )
)
BEGIN
  SELECT RAISE(ABORT, 'TUITION_ALERT_STATE_EFFECTIVE');
END;

CREATE TRIGGER IF NOT EXISTS trg_tuition_generation_alert_states_no_update
BEFORE UPDATE ON tuition_generation_alert_states
BEGIN
  SELECT RAISE(ABORT, 'TUITION_ALERT_STATE_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_tuition_generation_alert_states_no_delete
BEFORE DELETE ON tuition_generation_alert_states
BEGIN
  SELECT RAISE(ABORT, 'TUITION_ALERT_STATE_APPEND_ONLY');
END;

-- 상태 원장이 있는 알림은 모든 configured namespace를 통틀어 가장 최근 상태가 active이고
-- 그 원장의 최신 세대일 때만 확인한다. 상태가 전혀 없는 057 legacy 알림은 그대로 허용한다.
CREATE TRIGGER IF NOT EXISTS trg_tuition_generation_confirmation_effective
BEFORE INSERT ON tuition_generation_alert_confirmations
WHEN EXISTS (
  SELECT 1
  FROM tuition_generation_alert_states AS state
  WHERE state.app = NEW.app
    AND state.alert_id = NEW.alert_id
)
AND NOT EXISTS (
  SELECT 1
  FROM (
    SELECT latest.student_id,
      latest.configured_start_date,
      latest.ledger_generation,
      latest.effective_status
    FROM tuition_generation_alert_states AS latest
    WHERE latest.app = NEW.app
      AND latest.alert_id = NEW.alert_id
    ORDER BY latest.state_sequence DESC
    LIMIT 1
  ) AS effective
  WHERE effective.effective_status = 'active'
    AND effective.ledger_generation = (
      SELECT MAX(current.generation)
      FROM student_session_ledger_generations AS current
      WHERE current.app = NEW.app
        AND current.student_id = effective.student_id
        AND current.configured_start_date = effective.configured_start_date
    )
)
BEGIN
  SELECT RAISE(ABORT, 'TUITION_ALERT_SUPPRESSED');
END;

-- 065: 실제 보강 담당자와 생성된 보강 task owner가 다르면 최신 회차 원장 근거로
-- 사용할 수 없다. 064 정본은 위에 그대로 보존하고 additive migration과 같은 방식으로
-- source trigger만 교체한다.
DROP TRIGGER IF EXISTS trg_student_session_ledger_event_source;

CREATE TRIGGER trg_student_session_ledger_event_source
BEFORE INSERT ON student_session_ledger_events
WHEN NEW.check_key <> NEW.lesson_task_id || '|' || NEW.attendance_date
OR NOT EXISTS (
  SELECT 1
  FROM tasks AS task
  WHERE task.app = NEW.app
    AND task.id = NEW.lesson_task_id
    AND json_valid(task.data)
    AND json_type(task.data) = 'object'
    AND json_extract(task.data, '$.id') = NEW.lesson_task_id
    AND json_extract(task.data, '$.studentId') = NEW.student_id
    AND json_extract(task.data, '$.staffId') = task.owner
    AND (
      json_extract(task.data, '$.taskKind') = 'lesson_instruction'
      OR COALESCE(json_extract(task.data, '$.lessonFormVersion'), 0) >= 1
      OR COALESCE(json_extract(task.data, '$.intakeVersion'), 0) >= 1
    )
    AND (
      (
        COALESCE(CAST(json_extract(task.data, '$.lessonInstanceType') AS TEXT), '') <> 'makeup'
        AND COALESCE(CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT), '') = ''
      )
      OR EXISTS (
        SELECT 1
        FROM makeup_cases AS makeup
        WHERE makeup.app = task.app
          AND makeup.case_id = CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
          AND task.id = 'makeup_lesson_' || makeup.case_id
          AND makeup.student_id = NEW.student_id
          AND makeup.confirmed_staff_id = task.owner
          AND makeup.status IN ('confirmed','completed')
          AND json_extract(task.data, '$.lessonInstanceType') = 'makeup'
          AND (
            json_extract(makeup.history, '$[0].action') = 'create_from_absence'
            OR (
              json_extract(makeup.history, '$[0].action') = 'create_manual'
              AND json_extract(makeup.history, '$[0].reason') = 'manual_absence'
            )
          )
      )
    )
)
OR (
  NEW.source_kind = 'check'
  AND NOT EXISTS (
    SELECT 1
    FROM tasks AS task
    JOIN checks AS attendance
      ON attendance.app = task.app
      AND attendance.k = NEW.check_key
      AND attendance.owner = task.owner
    WHERE task.app = NEW.app
      AND task.id = NEW.lesson_task_id
      AND json_valid(attendance.data)
      AND json_type(attendance.data) = 'object'
      AND json_extract(attendance.data, '$.taskId') = NEW.lesson_task_id
      AND json_extract(attendance.data, '$.date') = NEW.attendance_date
      AND json_extract(attendance.data, '$.att') = NEW.attendance_status
  )
)
BEGIN
  SELECT RAISE(ABORT, 'STUDENT_SESSION_LEDGER_EVENT_SOURCE');
END;

-- 일정 없이 이미 끝난 보강을 관리자가 직접 완료할 때만 과거 회차제 출결 한 건을
-- 만들 수 있도록 서버 전용 증빙을 남긴다. generic /sync에는 이 테이블 쓰기 경로가 없고,
-- check.data의 source 문자열만 흉내 내서는 아래 잠금 예외를 통과할 수 없다.
CREATE TABLE IF NOT EXISTS makeup_direct_completion_attestations (
  app               TEXT    NOT NULL CHECK (app = 'task'),
  case_id           TEXT    NOT NULL CHECK (length(case_id) BETWEEN 1 AND 128),
  case_revision     INTEGER NOT NULL CHECK (case_revision >= 2),
  lesson_task_id    TEXT    NOT NULL CHECK (length(lesson_task_id) BETWEEN 1 AND 160),
  check_key         TEXT    NOT NULL CHECK (length(check_key) BETWEEN 3 AND 180),
  student_id        TEXT    NOT NULL CHECK (length(student_id) BETWEEN 1 AND 160),
  staff_id          TEXT    NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 128),
  attendance_date   TEXT    NOT NULL CHECK (
    length(attendance_date) = 10 AND strftime('%Y-%m-%d', attendance_date) = attendance_date
  ),
  start_time        TEXT    NOT NULL CHECK (
    length(start_time) = 5 AND start_time GLOB '[0-2][0-9]:[0-5][0-9]' AND start_time < '24:00'
  ),
  end_time          TEXT    NOT NULL CHECK (
    length(end_time) = 5 AND end_time GLOB '[0-2][0-9]:[0-5][0-9]' AND end_time < '24:00'
  ),
  attendance_status TEXT    NOT NULL CHECK (attendance_status IN ('P','L','E')),
  actor_id          TEXT    NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
  provenance        TEXT    NOT NULL CHECK (provenance = 'makeup_direct_completion_v1'),
  created_at        INTEGER NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (app, case_id),
  UNIQUE (app, check_key),
  FOREIGN KEY (app, case_id) REFERENCES makeup_cases(app, case_id)
);

CREATE INDEX IF NOT EXISTS idx_makeup_direct_completion_attestations_task
ON makeup_direct_completion_attestations(app, lesson_task_id);

CREATE TRIGGER IF NOT EXISTS trg_makeup_direct_completion_attestation_identity
BEFORE INSERT ON makeup_direct_completion_attestations
WHEN NEW.lesson_task_id <> 'makeup_lesson_' || NEW.case_id
OR NEW.check_key <> NEW.lesson_task_id || '|' || NEW.attendance_date
OR NEW.start_time >= NEW.end_time
OR EXISTS (
  SELECT 1 FROM checks AS current WHERE current.app = NEW.app AND current.k = NEW.check_key
)
OR NOT EXISTS (
  SELECT 1
  FROM makeup_cases AS makeup
  JOIN tasks AS task
    ON task.app = makeup.app AND task.id = NEW.lesson_task_id
  WHERE makeup.app = NEW.app
    AND makeup.case_id = NEW.case_id
    AND makeup.student_id = NEW.student_id
    AND makeup.status = 'confirmed'
    AND makeup.revision = NEW.case_revision
    AND makeup.completed_at IS NULL AND makeup.completed_by IS NULL
    AND makeup.confirmed_staff_id = NEW.staff_id
    AND substr(makeup.confirmed_start_at, 1, 10) = NEW.attendance_date
    AND substr(makeup.confirmed_end_at, 1, 10) = NEW.attendance_date
    AND substr(makeup.confirmed_start_at, 12, 5) = NEW.start_time
    AND substr(makeup.confirmed_end_at, 12, 5) = NEW.end_time
    AND makeup.updated_at = NEW.created_at
    AND json_valid(makeup.history) AND json_type(makeup.history) = 'array'
    AND json_array_length(makeup.history) > 0
    AND json_extract(makeup.history,
      '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'schedule_for_completion'
    AND json_extract(makeup.history,
      '$[' || (json_array_length(makeup.history) - 1) || '].actorId') = NEW.actor_id
    AND json_extract(makeup.history,
      '$[' || (json_array_length(makeup.history) - 1) || '].staffId') = NEW.staff_id
    AND json_extract(makeup.history,
      '$[' || (json_array_length(makeup.history) - 1) || '].date') = NEW.attendance_date
    AND json_extract(makeup.history,
      '$[' || (json_array_length(makeup.history) - 1) || '].startTime') = NEW.start_time
    AND json_extract(makeup.history,
      '$[' || (json_array_length(makeup.history) - 1) || '].endTime') = NEW.end_time
    AND task.owner = NEW.staff_id
    AND task.updated_at = NEW.created_at
    AND json_valid(task.data) AND json_type(task.data) = 'object'
    AND json_extract(task.data, '$.id') = NEW.lesson_task_id
    AND json_extract(task.data, '$.staffId') = task.owner
    AND json_extract(task.data, '$.studentId') = NEW.student_id
    AND json_extract(task.data, '$.lessonInstanceType') = 'makeup'
    AND json_extract(task.data, '$.makeupCaseId') = NEW.case_id
    AND json_extract(task.data, '$.start') = NEW.attendance_date
    AND json_extract(task.data, '$.end') = NEW.attendance_date
    AND EXISTS (
      SELECT 1 FROM json_each(task.data, '$.scheduleSlots') AS slot
      WHERE json_extract(slot.value, '$.startTime') = NEW.start_time
        AND json_extract(slot.value, '$.endTime') = NEW.end_time
        AND json_extract(slot.value, '$.validFrom') = NEW.attendance_date
        AND json_extract(slot.value, '$.validTo') = NEW.attendance_date
    )
)
BEGIN
  SELECT RAISE(ABORT, 'MAKEUP_DIRECT_ATTESTATION_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS trg_makeup_direct_completion_attestations_no_update
BEFORE UPDATE ON makeup_direct_completion_attestations
BEGIN
  SELECT RAISE(ABORT, 'MAKEUP_DIRECT_ATTESTATION_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_makeup_direct_completion_attestations_no_delete
BEFORE DELETE ON makeup_direct_completion_attestations
BEGIN
  SELECT RAISE(ABORT, 'MAKEUP_DIRECT_ATTESTATION_APPEND_ONLY');
END;

-- 063의 일반 과거 출결 잠금은 그대로 유지하되, 위 증빙과 현재 confirmed case/task/check가
-- 한 치도 다르지 않은 직접완료 INSERT만 예외로 둔다. UPDATE 잠금은 교체하지 않는다.
DROP TRIGGER IF EXISTS trg_session4_check_att_lock_insert;

CREATE TRIGGER trg_session4_check_att_lock_insert
BEFORE INSERT ON checks
WHEN NEW.app = 'task'
  AND json_valid(NEW.data)
  AND instr(NEW.k, '|') > 1
  AND instr(substr(NEW.k, instr(NEW.k, '|') + 1), '|') = 0
  AND strftime('%Y-%m-%d', substr(NEW.k, instr(NEW.k, '|') + 1)) =
    substr(NEW.k, instr(NEW.k, '|') + 1)
  AND (
    substr(NEW.k, instr(NEW.k, '|') + 1) < date('now', '+9 hours')
    OR (
      substr(NEW.k, instr(NEW.k, '|') + 1) = date('now', '+9 hours')
      AND time('now', '+9 hours') >= '23:50:00'
    )
  )
  AND COALESCE(CAST(json_extract(NEW.data, '$.att') AS TEXT), '') <> ''
  AND EXISTS (
    SELECT 1
    FROM tasks AS task, private_rosters AS roster,
      json_each(roster.data, '$.roster.students') AS student
    WHERE task.app = NEW.app
      AND roster.app = NEW.app
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_valid(roster.data)
      AND task.id = substr(NEW.k, 1, instr(NEW.k, '|') - 1)
      AND json_extract(task.data, '$.id') = task.id
      AND json_extract(task.data, '$.staffId') = task.owner
      AND (
        json_extract(task.data, '$.taskKind') = 'lesson_instruction'
        OR COALESCE(json_extract(task.data, '$.lessonFormVersion'), 0) >= 1
        OR COALESCE(json_extract(task.data, '$.intakeVersion'), 0) >= 1
      )
      AND (
        (
          COALESCE(CAST(json_extract(task.data, '$.lessonInstanceType') AS TEXT), '') <> 'makeup'
          AND COALESCE(CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT), '') = ''
        )
        OR (
          json_extract(task.data, '$.lessonInstanceType') = 'makeup'
          AND task.id = 'makeup_lesson_' || CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
          AND json_extract(task.data, '$.start') = substr(NEW.k, instr(NEW.k, '|') + 1)
          AND json_extract(task.data, '$.end') = substr(NEW.k, instr(NEW.k, '|') + 1)
          AND EXISTS (
            SELECT 1 FROM makeup_cases AS makeup
            WHERE makeup.app = task.app
              AND makeup.case_id = json_extract(task.data, '$.makeupCaseId')
              AND makeup.student_id = json_extract(task.data, '$.studentId')
              AND makeup.confirmed_staff_id = task.owner
              AND (
                (
                  makeup.status = 'confirmed'
                  AND substr(makeup.confirmed_start_at, 1, 10) = substr(NEW.k, instr(NEW.k, '|') + 1)
                  AND substr(makeup.confirmed_end_at, 1, 10) = substr(NEW.k, instr(NEW.k, '|') + 1)
                )
                OR (
                  makeup.status = 'completed'
                  AND makeup.completed_at IS NOT NULL AND makeup.completed_by IS NOT NULL
                  AND json_extract(makeup.history,
                    '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'complete'
                )
              )
              AND (
                json_extract(makeup.history, '$[0].action') = 'create_from_absence'
                OR (
                  json_extract(makeup.history, '$[0].action') = 'create_manual'
                  AND json_extract(makeup.history, '$[0].reason') = 'manual_absence'
                )
              )
          )
        )
      )
      AND (
        COALESCE(json_extract(task.data, '$.deleted'), 0) = 0
        OR strftime('%Y-%m-%d', CAST(json_extract(task.data, '$.end') AS TEXT)) =
          CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.start') AS TEXT), '') = ''
        OR substr(NEW.k, instr(NEW.k, '|') + 1) >= CAST(json_extract(task.data, '$.start') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.end') AS TEXT), '') = ''
        OR substr(NEW.k, instr(NEW.k, '|') + 1) <= CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND json_extract(student.value, '$.id') = json_extract(task.data, '$.studentId')
      AND json_extract(student.value, '$.billingMode') = 'session4'
      AND strftime('%Y-%m-%d', CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)) =
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
      AND substr(NEW.k, instr(NEW.k, '|') + 1) >=
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
  )
  AND NOT EXISTS (
    SELECT 1
    FROM makeup_direct_completion_attestations AS attestation
    JOIN makeup_cases AS makeup
      ON makeup.app = attestation.app AND makeup.case_id = attestation.case_id
    JOIN tasks AS task
      ON task.app = attestation.app AND task.id = attestation.lesson_task_id
    WHERE attestation.app = NEW.app
      AND attestation.check_key = NEW.k
      AND attestation.lesson_task_id = substr(NEW.k, 1, instr(NEW.k, '|') - 1)
      AND attestation.attendance_date = substr(NEW.k, instr(NEW.k, '|') + 1)
      AND attestation.staff_id = NEW.owner
      AND attestation.attendance_status = CAST(json_extract(NEW.data, '$.att') AS TEXT)
      AND attestation.provenance = CAST(json_extract(NEW.data, '$.source') AS TEXT)
      AND attestation.lesson_task_id = CAST(json_extract(NEW.data, '$.taskId') AS TEXT)
      AND attestation.attendance_date = CAST(json_extract(NEW.data, '$.date') AS TEXT)
      AND attestation.created_at = NEW.updated_at
      AND attestation.created_at = NEW.srv_at
      AND attestation.case_revision = makeup.revision
      AND makeup.status = 'confirmed'
      AND makeup.student_id = attestation.student_id
      AND makeup.confirmed_staff_id = attestation.staff_id
      AND makeup.updated_at = attestation.created_at
      AND substr(makeup.confirmed_start_at, 1, 10) = attestation.attendance_date
      AND substr(makeup.confirmed_end_at, 1, 10) = attestation.attendance_date
      AND substr(makeup.confirmed_start_at, 12, 5) = attestation.start_time
      AND substr(makeup.confirmed_end_at, 12, 5) = attestation.end_time
      AND json_extract(makeup.history,
        '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'schedule_for_completion'
      AND json_extract(makeup.history,
        '$[' || (json_array_length(makeup.history) - 1) || '].actorId') = attestation.actor_id
      AND task.owner = attestation.staff_id
      AND task.updated_at = attestation.created_at
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_extract(task.data, '$.id') = attestation.lesson_task_id
      AND json_extract(task.data, '$.staffId') = task.owner
      AND json_extract(task.data, '$.studentId') = attestation.student_id
      AND json_extract(task.data, '$.lessonInstanceType') = 'makeup'
      AND json_extract(task.data, '$.makeupCaseId') = attestation.case_id
      AND json_extract(task.data, '$.start') = attestation.attendance_date
      AND json_extract(task.data, '$.end') = attestation.attendance_date
  )
  AND (
    NOT EXISTS (
      SELECT 1 FROM checks AS current WHERE current.app = NEW.app AND current.k = NEW.k
    )
    OR EXISTS (
      SELECT 1 FROM checks AS current
      WHERE current.app = NEW.app AND current.k = NEW.k
        AND NEW.updated_at > current.updated_at
        AND (
          NOT json_valid(current.data)
          OR CAST(json_extract(current.data, '$.att') AS TEXT)
            IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

-- 완료 원장이 가리키는 출결은 서버 정본이다. 완료 직전 generic sync 사전검사와
-- 완료 트랜잭션 사이의 race도 DB가 막도록 핵심 식별자와 출결을 불변화한다.
-- note/steps/source 같은 비출결 필드는 동일한 정본 식별자·출결을 유지하면 계속 수정할 수 있다.
CREATE TRIGGER IF NOT EXISTS trg_makeup_completed_check_identity_lock
BEFORE UPDATE ON checks
WHEN EXISTS (
  SELECT 1
  FROM tasks AS task
  JOIN makeup_cases AS makeup
    ON makeup.app = task.app
   AND makeup.case_id = CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
  WHERE OLD.app = 'task'
    AND task.app = OLD.app
    AND task.id = substr(OLD.k, 1, instr(OLD.k, '|') - 1)
    AND OLD.k = task.id || '|' || CAST(json_extract(task.data, '$.start') AS TEXT)
    AND OLD.owner = task.owner
    AND json_valid(OLD.data) AND json_type(OLD.data) = 'object'
    AND CAST(json_extract(OLD.data, '$.taskId') AS TEXT) = task.id
    AND CAST(json_extract(OLD.data, '$.date') AS TEXT) = CAST(json_extract(task.data, '$.start') AS TEXT)
    AND CAST(json_extract(OLD.data, '$.att') AS TEXT) IN ('P','L','E')
    AND json_valid(task.data) AND json_type(task.data) = 'object'
    AND CAST(json_extract(task.data, '$.id') AS TEXT) = task.id
    AND CAST(json_extract(task.data, '$.staffId') AS TEXT) = task.owner
    AND CAST(json_extract(task.data, '$.lessonInstanceType') AS TEXT) = 'makeup'
    AND task.id = 'makeup_lesson_' || CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
    AND (
      CAST(json_extract(task.data, '$.taskKind') AS TEXT) = 'lesson_instruction'
      OR COALESCE(CAST(json_extract(task.data, '$.lessonFormVersion') AS INTEGER), 0) >= 1
      OR COALESCE(CAST(json_extract(task.data, '$.intakeVersion') AS INTEGER), 0) >= 1
    )
    AND CAST(json_extract(task.data, '$.repeat') AS TEXT) = 'once'
    AND strftime('%Y-%m-%d', CAST(json_extract(task.data, '$.start') AS TEXT)) =
      CAST(json_extract(task.data, '$.start') AS TEXT)
    AND CAST(json_extract(task.data, '$.end') AS TEXT) = CAST(json_extract(task.data, '$.start') AS TEXT)
    AND makeup.status = 'completed'
    AND makeup.student_id = CAST(json_extract(task.data, '$.studentId') AS TEXT)
    AND makeup.source_task_id = CAST(json_extract(task.data, '$.makeupSourceTaskId') AS TEXT)
    AND makeup.source_date = CAST(json_extract(task.data, '$.makeupSourceDate') AS TEXT)
    AND makeup.confirmed_staff_id = task.owner
    AND substr(makeup.confirmed_start_at, 1, 10) = CAST(json_extract(task.data, '$.start') AS TEXT)
    AND substr(makeup.confirmed_end_at, 1, 10) = CAST(json_extract(task.data, '$.start') AS TEXT)
    AND makeup.completed_at IS NOT NULL
    AND makeup.completed_by = task.owner
    AND json_valid(makeup.history) AND json_type(makeup.history) = 'array'
    AND json_array_length(makeup.history) > 0
    AND json_extract(makeup.history,
      '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'complete'
    AND CAST(json_extract(makeup.history,
      '$[' || (json_array_length(makeup.history) - 1) || '].revision') AS INTEGER) = makeup.revision
)
AND (
  NEW.app IS NOT OLD.app
  OR NEW.k IS NOT OLD.k
  OR NEW.owner IS NOT OLD.owner
  OR NOT json_valid(NEW.data)
  OR CASE WHEN json_valid(NEW.data)
      THEN CAST(json_extract(NEW.data, '$.taskId') AS TEXT) ELSE NULL END
    IS NOT CASE WHEN json_valid(OLD.data)
      THEN CAST(json_extract(OLD.data, '$.taskId') AS TEXT) ELSE NULL END
  OR CASE WHEN json_valid(NEW.data)
      THEN CAST(json_extract(NEW.data, '$.date') AS TEXT) ELSE NULL END
    IS NOT CASE WHEN json_valid(OLD.data)
      THEN CAST(json_extract(OLD.data, '$.date') AS TEXT) ELSE NULL END
  OR CASE WHEN json_valid(NEW.data)
      THEN CAST(json_extract(NEW.data, '$.att') AS TEXT) ELSE NULL END
    IS NOT CASE WHEN json_valid(OLD.data)
      THEN CAST(json_extract(OLD.data, '$.att') AS TEXT) ELSE NULL END
)
BEGIN
  SELECT RAISE(ABORT, 'MAKEUP_COMPLETED_ATTENDANCE_LOCKED');
END;
-- 보강 전달사항은 일정 revision과 분리해 확인만으로 일정/보호자 응답이 무효화되지 않는다.
CREATE TABLE IF NOT EXISTS makeup_instructions (
  app TEXT NOT NULL,
  case_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  instruction_text TEXT NOT NULL,
  author_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  history TEXT NOT NULL DEFAULT '[]',
  ack_version INTEGER NOT NULL DEFAULT 0,
  ack_staff_id TEXT NOT NULL DEFAULT '',
  ack_assignment TEXT NOT NULL DEFAULT '',
  ack_at INTEGER,
  PRIMARY KEY(app, case_id)
);

-- 배송 원장과 분리하여 주문완료 직후에도 아카등록을 기록한다.
CREATE TABLE IF NOT EXISTS book_order_academy (
  app TEXT NOT NULL CHECK(app='task'),
  task_id TEXT NOT NULL,
  item_index INTEGER NOT NULL CHECK(item_index>=0),
  registered_at INTEGER NOT NULL,
  confirmed_at INTEGER NOT NULL,
  confirmed_by TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>=1),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  PRIMARY KEY(app,task_id,item_index)
);

-- 실시간 요청 전용: 본문·학생 정보·인증 원문을 담지 않는 기기 알림.
CREATE TABLE IF NOT EXISTS task_push_subscriptions (
 endpoint_id TEXT PRIMARY KEY,
 endpoint TEXT NOT NULL,
 staff_id TEXT NOT NULL,
 auth_kind TEXT NOT NULL CHECK(auth_kind IN ('person','admin')),
 auth_hash TEXT NOT NULL,
 manager INTEGER NOT NULL CHECK(manager IN (0,1)),
 active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_push_staff ON task_push_subscriptions(staff_id,active);
CREATE TABLE IF NOT EXISTS task_push_jobs (
 endpoint_id TEXT NOT NULL,
 event_key TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('teacher','admin')),
 source_id TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL,
 next_at INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','accepted','failed','skipped')),
 PRIMARY KEY(endpoint_id,event_key),
 FOREIGN KEY(endpoint_id) REFERENCES task_push_subscriptions(endpoint_id)
);
CREATE INDEX IF NOT EXISTS idx_task_push_pending ON task_push_jobs(status,next_at);
-- 요청과 같은 트랜잭션에서 큐에 기록하여 저장 직후 프로세스 종료에도 놓치지 않는다.
CREATE TRIGGER IF NOT EXISTS trg_task_push_teacher AFTER INSERT ON teacher_live_requests
WHEN NEW.app='task'
BEGIN
 INSERT OR IGNORE INTO task_push_jobs(endpoint_id,event_key,kind,source_id,created_at)
 SELECT endpoint_id,'teacher:'||NEW.request_id,'teacher',NEW.request_id,NEW.created_at
 FROM task_push_subscriptions WHERE active=1 AND manager=1;
END;
CREATE TRIGGER IF NOT EXISTS trg_task_push_admin AFTER INSERT ON admin_directive_revisions
WHEN NEW.app='task'
BEGIN
 INSERT OR IGNORE INTO task_push_jobs(endpoint_id,event_key,kind,source_id,revision,created_at)
 SELECT endpoint_id,'admin:'||NEW.directive_id||':'||NEW.revision,'admin',NEW.directive_id,NEW.revision,NEW.created_at
 FROM task_push_subscriptions
 WHERE active=1 AND EXISTS(SELECT 1 FROM json_each(NEW.audience_staff_ids) WHERE value=staff_id);
END;

-- 모든 업무지시서 직원이 함께 쓰는 센터 소통 피드와 당일 등원 상태.
-- 이름은 인증된 현재 직원/원생 명단에서만 가져오며 명단의 연락처·메모·검사정보는 복사하지 않는다.

CREATE TABLE IF NOT EXISTS center_chat_events (
  feed_seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  app             TEXT    NOT NULL CHECK (app = 'task'),
  kind            TEXT    NOT NULL CHECK (kind IN ('message','presence')),
  item_id         TEXT    NOT NULL CHECK (length(item_id) BETWEEN 8 AND 80),
  event_date      TEXT    NOT NULL CHECK (
    event_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  ),
  actor_staff_id  TEXT    NOT NULL CHECK (
    length(actor_staff_id) BETWEEN 1 AND 128
    AND actor_staff_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  actor_name      TEXT    NOT NULL CHECK (length(trim(actor_name)) BETWEEN 1 AND 80),
  body            TEXT,
  student_id      TEXT,
  status          TEXT,
  revision        INTEGER,
  created_at      INTEGER NOT NULL CHECK (created_at > 0),
  UNIQUE (app, item_id),
  CHECK (
    (
      kind = 'message'
      AND item_id GLOB 'ccm_[A-Za-z0-9_-]*'
      AND substr(item_id,5) NOT GLOB '*[^A-Za-z0-9_-]*'
      AND body IS NOT NULL AND length(trim(body)) BETWEEN 1 AND 1000
      AND student_id IS NULL AND status IS NULL AND revision IS NULL
    )
    OR
    (
      kind = 'presence'
      AND item_id GLOB 'cpe_[A-Za-z0-9_-]*'
      AND substr(item_id,5) NOT GLOB '*[^A-Za-z0-9_-]*'
      AND body IS NULL
      AND length(student_id) BETWEEN 1 AND 128
      AND student_id NOT GLOB '*[^A-Za-z0-9_-]*'
      AND status IN ('arrived','left','absent')
      AND revision >= 1
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_center_chat_events_recent
  ON center_chat_events(app, feed_seq DESC);
CREATE INDEX IF NOT EXISTS idx_center_chat_events_today
  ON center_chat_events(app, event_date, feed_seq DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_center_chat_presence_event_revision
  ON center_chat_events(app, event_date, student_id, revision)
  WHERE kind = 'presence';

CREATE TABLE IF NOT EXISTS center_chat_presence (
  app                   TEXT    NOT NULL CHECK (app = 'task'),
  presence_date         TEXT    NOT NULL CHECK (
    presence_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  ),
  student_id            TEXT    NOT NULL CHECK (
    length(student_id) BETWEEN 1 AND 128
    AND student_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  status                TEXT    NOT NULL CHECK (status IN ('arrived','left','absent')),
  revision              INTEGER NOT NULL CHECK (revision >= 1),
  updated_at            INTEGER NOT NULL CHECK (updated_at > 0),
  updated_by_staff_id   TEXT    NOT NULL CHECK (
    length(updated_by_staff_id) BETWEEN 1 AND 128
    AND updated_by_staff_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  updated_by_name       TEXT    NOT NULL CHECK (length(trim(updated_by_name)) BETWEEN 1 AND 80),
  PRIMARY KEY (app, presence_date, student_id)
);

CREATE INDEX IF NOT EXISTS idx_center_chat_presence_day
  ON center_chat_presence(app, presence_date, updated_at DESC);

CREATE TABLE IF NOT EXISTS center_chat_reads (
  app                    TEXT    NOT NULL CHECK (app = 'task'),
  reader_staff_id        TEXT    NOT NULL CHECK (
    length(reader_staff_id) BETWEEN 1 AND 128
    AND reader_staff_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  read_through_feed_seq  INTEGER NOT NULL CHECK (read_through_feed_seq >= 1),
  read_through_item_id   TEXT    NOT NULL CHECK (length(read_through_item_id) BETWEEN 8 AND 80),
  updated_at             INTEGER NOT NULL CHECK (updated_at > 0),
  PRIMARY KEY (app, reader_staff_id)
);

CREATE INDEX IF NOT EXISTS idx_center_chat_reads_marker
  ON center_chat_reads(app, read_through_feed_seq);

CREATE TRIGGER IF NOT EXISTS trg_center_chat_events_presence_matches_current
BEFORE INSERT ON center_chat_events
WHEN NEW.kind = 'presence' AND NOT EXISTS (
  SELECT 1 FROM center_chat_presence current
  WHERE current.app = NEW.app
    AND current.presence_date = NEW.event_date
    AND current.student_id = NEW.student_id
    AND current.status = NEW.status
    AND current.revision = NEW.revision
    AND current.updated_at = NEW.created_at
    AND current.updated_by_staff_id = NEW.actor_staff_id
    AND current.updated_by_name = NEW.actor_name
)
BEGIN
  SELECT RAISE(ABORT, 'CENTER_CHAT_PRESENCE_EVENT_STATE_MISMATCH');
END;

CREATE TRIGGER IF NOT EXISTS trg_center_chat_events_no_update
BEFORE UPDATE ON center_chat_events
BEGIN
  SELECT RAISE(ABORT, 'CENTER_CHAT_EVENT_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_center_chat_events_no_delete
BEFORE DELETE ON center_chat_events
BEGIN
  SELECT RAISE(ABORT, 'CENTER_CHAT_EVENT_APPEND_ONLY');
END;

CREATE TRIGGER IF NOT EXISTS trg_center_chat_presence_first_revision
BEFORE INSERT ON center_chat_presence
WHEN NEW.revision <> 1
BEGIN
  SELECT RAISE(ABORT, 'CENTER_CHAT_PRESENCE_REVISION_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS trg_center_chat_presence_revision
BEFORE UPDATE ON center_chat_presence
WHEN NEW.app IS NOT OLD.app
  OR NEW.presence_date IS NOT OLD.presence_date
  OR NEW.student_id IS NOT OLD.student_id
  OR NEW.revision <> OLD.revision + 1
  OR NEW.updated_at <= OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'CENTER_CHAT_PRESENCE_REVISION_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS trg_center_chat_presence_no_delete
BEFORE DELETE ON center_chat_presence
BEGIN
  SELECT RAISE(ABORT, 'CENTER_CHAT_PRESENCE_NO_DELETE');
END;

CREATE TRIGGER IF NOT EXISTS trg_center_chat_reads_target_insert
BEFORE INSERT ON center_chat_reads
WHEN NOT EXISTS (
  SELECT 1 FROM center_chat_events event
  WHERE event.app = NEW.app
    AND event.feed_seq = NEW.read_through_feed_seq
    AND event.item_id = NEW.read_through_item_id
)
BEGIN
  SELECT RAISE(ABORT, 'CENTER_CHAT_READ_TARGET_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS trg_center_chat_reads_monotonic
BEFORE UPDATE ON center_chat_reads
WHEN NEW.app IS NOT OLD.app
  OR NEW.reader_staff_id IS NOT OLD.reader_staff_id
  OR NEW.read_through_feed_seq <= OLD.read_through_feed_seq
  OR NEW.updated_at < OLD.updated_at
  OR NOT EXISTS (
    SELECT 1 FROM center_chat_events event
    WHERE event.app = NEW.app
      AND event.feed_seq = NEW.read_through_feed_seq
      AND event.item_id = NEW.read_through_item_id
  )
BEGIN
  SELECT RAISE(ABORT, 'CENTER_CHAT_READ_MARKER_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS trg_center_chat_reads_no_delete
BEFORE DELETE ON center_chat_reads
BEGIN
  SELECT RAISE(ABORT, 'CENTER_CHAT_READ_NO_DELETE');
END;

-- 기존 출결 원장과 분리한다. 하루 한 학생 한 요청이며 등원 상태가 생기면 자동 종결한다.
CREATE TABLE IF NOT EXISTS center_chat_missing (
 app TEXT NOT NULL CHECK(app='task'), request_date TEXT NOT NULL,
 student_id TEXT NOT NULL, request_id TEXT NOT NULL,
 student_name TEXT NOT NULL, actor_id TEXT NOT NULL, actor_name TEXT NOT NULL,
 created_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','handling','resolved')),
 handler_id TEXT NOT NULL DEFAULT '', handler_name TEXT NOT NULL DEFAULT '', handled_at INTEGER,
 resolved_at INTEGER, PRIMARY KEY(app,request_date,student_id), UNIQUE(app,request_id)
);
CREATE TRIGGER IF NOT EXISTS center_chat_missing_message AFTER INSERT ON center_chat_missing
BEGIN
 INSERT INTO center_chat_events(app,kind,item_id,event_date,actor_staff_id,actor_name,body,created_at)
 VALUES(NEW.app,'message',NEW.request_id,NEW.request_date,NEW.actor_id,NEW.actor_name,
 NEW.student_name || ' 학생이 아직 등원하지 않았습니다.',NEW.created_at);
END;
CREATE TRIGGER IF NOT EXISTS center_chat_missing_resolve_insert AFTER INSERT ON center_chat_presence
BEGIN
 UPDATE center_chat_missing SET state='resolved',resolved_at=NEW.updated_at
 WHERE app=NEW.app AND request_date=NEW.presence_date AND student_id=NEW.student_id AND state<>'resolved';
END;
CREATE TRIGGER IF NOT EXISTS center_chat_missing_resolve_update AFTER UPDATE ON center_chat_presence
BEGIN
 UPDATE center_chat_missing SET state='resolved',resolved_at=NEW.updated_at
 WHERE app=NEW.app AND request_date=NEW.presence_date AND student_id=NEW.student_id AND state<>'resolved';
END;
-- 회차 대상 외 과목은 출결 잠금을 적용하지 않는다. 과목 미지정 기존 설정은 유지한다.
DROP TRIGGER IF EXISTS trg_session4_check_att_lock_insert;
CREATE TRIGGER trg_session4_check_att_lock_insert
BEFORE INSERT ON checks
WHEN NEW.app = 'task'
  AND json_valid(NEW.data)
  AND instr(NEW.k, '|') > 1
  AND instr(substr(NEW.k, instr(NEW.k, '|') + 1), '|') = 0
  AND strftime('%Y-%m-%d', substr(NEW.k, instr(NEW.k, '|') + 1)) =
    substr(NEW.k, instr(NEW.k, '|') + 1)
  AND (
    substr(NEW.k, instr(NEW.k, '|') + 1) < date('now', '+9 hours')
    OR (
      substr(NEW.k, instr(NEW.k, '|') + 1) = date('now', '+9 hours')
      AND time('now', '+9 hours') >= '23:50:00'
    )
  )
  AND COALESCE(CAST(json_extract(NEW.data, '$.att') AS TEXT), '') <> ''
  AND EXISTS (
    SELECT 1
    FROM tasks AS task, private_rosters AS roster,
      json_each(roster.data, '$.roster.students') AS student
    WHERE task.app = NEW.app
      AND roster.app = NEW.app
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_valid(roster.data)
      AND task.id = substr(NEW.k, 1, instr(NEW.k, '|') - 1)
      AND json_extract(task.data, '$.id') = task.id
      AND json_extract(task.data, '$.staffId') = task.owner
      AND (
        json_extract(task.data, '$.taskKind') = 'lesson_instruction'
        OR COALESCE(json_extract(task.data, '$.lessonFormVersion'), 0) >= 1
        OR COALESCE(json_extract(task.data, '$.intakeVersion'), 0) >= 1
      )
      AND (
        (
          COALESCE(CAST(json_extract(task.data, '$.lessonInstanceType') AS TEXT), '') <> 'makeup'
          AND COALESCE(CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT), '') = ''
        )
        OR (
          json_extract(task.data, '$.lessonInstanceType') = 'makeup'
          AND task.id = 'makeup_lesson_' || CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
          AND json_extract(task.data, '$.start') = substr(NEW.k, instr(NEW.k, '|') + 1)
          AND json_extract(task.data, '$.end') = substr(NEW.k, instr(NEW.k, '|') + 1)
          AND EXISTS (
            SELECT 1 FROM makeup_cases AS makeup
            WHERE makeup.app = task.app
              AND makeup.case_id = json_extract(task.data, '$.makeupCaseId')
              AND makeup.student_id = json_extract(task.data, '$.studentId')
              AND makeup.confirmed_staff_id = task.owner
              AND (
                (
                  makeup.status = 'confirmed'
                  AND substr(makeup.confirmed_start_at, 1, 10) = substr(NEW.k, instr(NEW.k, '|') + 1)
                  AND substr(makeup.confirmed_end_at, 1, 10) = substr(NEW.k, instr(NEW.k, '|') + 1)
                )
                OR (
                  makeup.status = 'completed'
                  AND makeup.completed_at IS NOT NULL AND makeup.completed_by IS NOT NULL
                  AND json_extract(makeup.history,
                    '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'complete'
                )
              )
              AND (
                json_extract(makeup.history, '$[0].action') = 'create_from_absence'
                OR (
                  json_extract(makeup.history, '$[0].action') = 'create_manual'
                  AND json_extract(makeup.history, '$[0].reason') = 'manual_absence'
                )
              )
          )
        )
      )
      AND (
        COALESCE(json_extract(task.data, '$.deleted'), 0) = 0
        OR strftime('%Y-%m-%d', CAST(json_extract(task.data, '$.end') AS TEXT)) =
          CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.start') AS TEXT), '') = ''
        OR substr(NEW.k, instr(NEW.k, '|') + 1) >= CAST(json_extract(task.data, '$.start') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.end') AS TEXT), '') = ''
        OR substr(NEW.k, instr(NEW.k, '|') + 1) <= CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND json_extract(student.value, '$.id') = json_extract(task.data, '$.studentId')
      AND json_extract(student.value, '$.billingMode') = 'session4'
      AND (COALESCE(json_extract(student.value, '$.sessionBillingSubject'), '') = ''
        OR json_extract(task.data, '$.subject') = json_extract(student.value, '$.sessionBillingSubject'))
      AND strftime('%Y-%m-%d', CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)) =
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
      AND substr(NEW.k, instr(NEW.k, '|') + 1) >=
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
  )
  AND NOT EXISTS (
    SELECT 1
    FROM makeup_direct_completion_attestations AS attestation
    JOIN makeup_cases AS makeup
      ON makeup.app = attestation.app AND makeup.case_id = attestation.case_id
    JOIN tasks AS task
      ON task.app = attestation.app AND task.id = attestation.lesson_task_id
    WHERE attestation.app = NEW.app
      AND attestation.check_key = NEW.k
      AND attestation.lesson_task_id = substr(NEW.k, 1, instr(NEW.k, '|') - 1)
      AND attestation.attendance_date = substr(NEW.k, instr(NEW.k, '|') + 1)
      AND attestation.staff_id = NEW.owner
      AND attestation.attendance_status = CAST(json_extract(NEW.data, '$.att') AS TEXT)
      AND attestation.provenance = CAST(json_extract(NEW.data, '$.source') AS TEXT)
      AND attestation.lesson_task_id = CAST(json_extract(NEW.data, '$.taskId') AS TEXT)
      AND attestation.attendance_date = CAST(json_extract(NEW.data, '$.date') AS TEXT)
      AND attestation.created_at = NEW.updated_at
      AND attestation.created_at = NEW.srv_at
      AND attestation.case_revision = makeup.revision
      AND makeup.status = 'confirmed'
      AND makeup.student_id = attestation.student_id
      AND makeup.confirmed_staff_id = attestation.staff_id
      AND makeup.updated_at = attestation.created_at
      AND substr(makeup.confirmed_start_at, 1, 10) = attestation.attendance_date
      AND substr(makeup.confirmed_end_at, 1, 10) = attestation.attendance_date
      AND substr(makeup.confirmed_start_at, 12, 5) = attestation.start_time
      AND substr(makeup.confirmed_end_at, 12, 5) = attestation.end_time
      AND json_extract(makeup.history,
        '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'schedule_for_completion'
      AND json_extract(makeup.history,
        '$[' || (json_array_length(makeup.history) - 1) || '].actorId') = attestation.actor_id
      AND task.owner = attestation.staff_id
      AND task.updated_at = attestation.created_at
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_extract(task.data, '$.id') = attestation.lesson_task_id
      AND json_extract(task.data, '$.staffId') = task.owner
      AND json_extract(task.data, '$.studentId') = attestation.student_id
      AND json_extract(task.data, '$.lessonInstanceType') = 'makeup'
      AND json_extract(task.data, '$.makeupCaseId') = attestation.case_id
      AND json_extract(task.data, '$.start') = attestation.attendance_date
      AND json_extract(task.data, '$.end') = attestation.attendance_date
  )
  AND (
    NOT EXISTS (
      SELECT 1 FROM checks AS current WHERE current.app = NEW.app AND current.k = NEW.k
    )
    OR EXISTS (
      SELECT 1 FROM checks AS current
      WHERE current.app = NEW.app AND current.k = NEW.k
        AND NEW.updated_at > current.updated_at
        AND (
          NOT json_valid(current.data)
          OR CAST(json_extract(current.data, '$.att') AS TEXT)
            IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

DROP TRIGGER IF EXISTS trg_session4_check_att_lock_update;
CREATE TRIGGER IF NOT EXISTS trg_session4_check_att_lock_update
BEFORE UPDATE OF data ON checks
WHEN OLD.app = 'task'
  AND json_valid(OLD.data) AND json_valid(NEW.data)
  AND CAST(json_extract(OLD.data, '$.att') AS TEXT)
    IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
  AND instr(OLD.k, '|') > 1
  AND instr(substr(OLD.k, instr(OLD.k, '|') + 1), '|') = 0
  AND strftime('%Y-%m-%d', substr(OLD.k, instr(OLD.k, '|') + 1)) =
    substr(OLD.k, instr(OLD.k, '|') + 1)
  AND (
    substr(OLD.k, instr(OLD.k, '|') + 1) < date('now', '+9 hours')
    OR (
      substr(OLD.k, instr(OLD.k, '|') + 1) = date('now', '+9 hours')
      AND time('now', '+9 hours') >= '23:50:00'
    )
  )
  AND EXISTS (
    SELECT 1
    FROM tasks AS task, private_rosters AS roster,
      json_each(roster.data, '$.roster.students') AS student
    WHERE task.app = OLD.app
      AND roster.app = OLD.app
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_valid(roster.data)
      AND task.id = substr(OLD.k, 1, instr(OLD.k, '|') - 1)
      AND json_extract(task.data, '$.id') = task.id
      AND json_extract(task.data, '$.staffId') = task.owner
      AND (
        json_extract(task.data, '$.taskKind') = 'lesson_instruction'
        OR COALESCE(json_extract(task.data, '$.lessonFormVersion'), 0) >= 1
        OR COALESCE(json_extract(task.data, '$.intakeVersion'), 0) >= 1
      )
      AND (
        (
          COALESCE(CAST(json_extract(task.data, '$.lessonInstanceType') AS TEXT), '') <> 'makeup'
          AND COALESCE(CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT), '') = ''
        )
        OR (
          json_extract(task.data, '$.lessonInstanceType') = 'makeup'
          AND task.id = 'makeup_lesson_' || CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
          AND json_extract(task.data, '$.start') = substr(OLD.k, instr(OLD.k, '|') + 1)
          AND json_extract(task.data, '$.end') = substr(OLD.k, instr(OLD.k, '|') + 1)
          AND EXISTS (
            SELECT 1 FROM makeup_cases AS makeup
            WHERE makeup.app = task.app
              AND makeup.case_id = json_extract(task.data, '$.makeupCaseId')
              AND makeup.student_id = json_extract(task.data, '$.studentId')
              AND makeup.confirmed_staff_id = task.owner
              AND (
                (
                  makeup.status = 'confirmed'
                  AND substr(makeup.confirmed_start_at, 1, 10) = substr(OLD.k, instr(OLD.k, '|') + 1)
                  AND substr(makeup.confirmed_end_at, 1, 10) = substr(OLD.k, instr(OLD.k, '|') + 1)
                )
                OR (
                  makeup.status = 'completed'
                  AND makeup.completed_at IS NOT NULL AND makeup.completed_by IS NOT NULL
                  AND json_extract(makeup.history,
                    '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'complete'
                )
              )
              AND (
                json_extract(makeup.history, '$[0].action') = 'create_from_absence'
                OR (
                  json_extract(makeup.history, '$[0].action') = 'create_manual'
                  AND json_extract(makeup.history, '$[0].reason') = 'manual_absence'
                )
              )
          )
        )
      )
      AND (
        COALESCE(json_extract(task.data, '$.deleted'), 0) = 0
        OR strftime('%Y-%m-%d', CAST(json_extract(task.data, '$.end') AS TEXT)) =
          CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.start') AS TEXT), '') = ''
        OR substr(OLD.k, instr(OLD.k, '|') + 1) >= CAST(json_extract(task.data, '$.start') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.end') AS TEXT), '') = ''
        OR substr(OLD.k, instr(OLD.k, '|') + 1) <= CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND json_extract(student.value, '$.id') = json_extract(task.data, '$.studentId')
      AND json_extract(student.value, '$.billingMode') = 'session4'
      AND (COALESCE(json_extract(student.value, '$.sessionBillingSubject'), '') = ''
        OR json_extract(task.data, '$.subject') = json_extract(student.value, '$.sessionBillingSubject'))
      AND strftime('%Y-%m-%d', CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)) =
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
      AND substr(OLD.k, instr(OLD.k, '|') + 1) >=
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

-- 제안 전용: 운영 적용/기능 활성화는 별도 승인한다. 기존 업무·출결 테이블은 변경하지 않는다.
CREATE TABLE IF NOT EXISTS private_chat_sessions (
  organization_id TEXT NOT NULL, token_hash TEXT NOT NULL, staff_id TEXT NOT NULL,
  device_hash TEXT NOT NULL, staff_hash TEXT NOT NULL, credential_revision INTEGER NOT NULL,
  data_generation INTEGER NOT NULL, config_hash TEXT NOT NULL, parent_work_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, last_user_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
  PRIMARY KEY(organization_id,token_hash)
);
CREATE TABLE IF NOT EXISTS private_chat_attempts (
  organization_id TEXT NOT NULL, staff_id TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(organization_id,staff_id)
);
CREATE TABLE IF NOT EXISTS private_chat_rooms (
  organization_id TEXT NOT NULL, id TEXT NOT NULL,
  participant_low TEXT NOT NULL, participant_high TEXT NOT NULL,
  created_at INTEGER NOT NULL, CHECK(participant_low < participant_high),
  PRIMARY KEY(organization_id,id), UNIQUE(organization_id,participant_low,participant_high)
);
CREATE TABLE IF NOT EXISTS private_chat_messages (
  organization_id TEXT NOT NULL, room_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0),
  request_id TEXT NOT NULL, sender_id TEXT NOT NULL, body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 1000),
  created_at INTEGER NOT NULL, PRIMARY KEY(organization_id,room_id,sequence),
  UNIQUE(organization_id,sender_id,request_id),
  FOREIGN KEY(organization_id,room_id) REFERENCES private_chat_rooms(organization_id,id)
);
CREATE TABLE IF NOT EXISTS private_chat_reads (
  organization_id TEXT NOT NULL, room_id TEXT NOT NULL, reader_id TEXT NOT NULL,
  message_sequence INTEGER NOT NULL CHECK(message_sequence>0), read_at INTEGER NOT NULL,
  PRIMARY KEY(organization_id,room_id,reader_id,message_sequence),
  FOREIGN KEY(organization_id,room_id) REFERENCES private_chat_rooms(organization_id,id)
);
CREATE TRIGGER IF NOT EXISTS private_chat_room_immutable BEFORE UPDATE ON private_chat_rooms
BEGIN SELECT RAISE(ABORT,'PRIVATE_CHAT_ROOM_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS private_chat_message_member BEFORE INSERT ON private_chat_messages
WHEN NOT EXISTS(SELECT 1 FROM private_chat_rooms r WHERE r.organization_id=NEW.organization_id
  AND r.id=NEW.room_id AND NEW.sender_id IN(r.participant_low,r.participant_high))
BEGIN SELECT RAISE(ABORT,'PRIVATE_CHAT_PARTICIPANT_REQUIRED'); END;
CREATE TRIGGER IF NOT EXISTS private_chat_message_immutable BEFORE UPDATE ON private_chat_messages
BEGIN SELECT RAISE(ABORT,'PRIVATE_CHAT_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS private_chat_message_no_delete BEFORE DELETE ON private_chat_messages
BEGIN SELECT RAISE(ABORT,'PRIVATE_CHAT_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS private_chat_read_member BEFORE INSERT ON private_chat_reads
WHEN NOT EXISTS(SELECT 1 FROM private_chat_rooms r JOIN private_chat_messages m
  ON m.organization_id=r.organization_id AND m.room_id=r.id
  WHERE r.organization_id=NEW.organization_id AND r.id=NEW.room_id
  AND NEW.reader_id IN(r.participant_low,r.participant_high) AND m.sequence=NEW.message_sequence)
BEGIN SELECT RAISE(ABORT,'PRIVATE_CHAT_READ_INVALID'); END;
CREATE TRIGGER IF NOT EXISTS private_chat_read_immutable BEFORE UPDATE ON private_chat_reads
BEGIN SELECT RAISE(ABORT,'PRIVATE_CHAT_READ_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS private_chat_read_no_delete BEFORE DELETE ON private_chat_reads
BEGIN SELECT RAISE(ABORT,'PRIVATE_CHAT_READ_IMMUTABLE'); END;

-- 업무지시서 원장 계정: 초기 비밀번호·API 키 원문은 저장하지 않는다.
CREATE TABLE IF NOT EXISTS task_director_account (
  id INTEGER PRIMARY KEY CHECK(id=1), login_id TEXT NOT NULL UNIQUE,
  salt TEXT NOT NULL, password_hash TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
  failures INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS task_director_sessions (
  token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('session','api')),
  label TEXT NOT NULL, revision INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0, manager_id TEXT
);
CREATE TABLE IF NOT EXISTS task_manager_accounts (
  staff_id TEXT PRIMARY KEY, login_id TEXT NOT NULL UNIQUE,
  salt TEXT NOT NULL, password_hash TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
  failures INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

-- 관리자 정정은 일회용 허용 행과 출결·원장을 같은 트랜잭션에 기록한다.
CREATE TABLE IF NOT EXISTS session_attendance_corrections (
 app TEXT NOT NULL CHECK(app='task'), correction_id TEXT NOT NULL PRIMARY KEY,
 student_id TEXT NOT NULL, task_id TEXT NOT NULL, check_key TEXT NOT NULL,
 before_data TEXT, after_data TEXT NOT NULL, reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 300),
 actor TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS session_corrections_no_update BEFORE UPDATE ON session_attendance_corrections
BEGIN SELECT RAISE(ABORT,'CORRECTION_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS session_corrections_no_delete BEFORE DELETE ON session_attendance_corrections
BEGIN SELECT RAISE(ABORT,'CORRECTION_APPEND_ONLY'); END;
CREATE TABLE IF NOT EXISTS session_attendance_correction_permits (
 app TEXT NOT NULL, check_key TEXT NOT NULL, expected_data TEXT, expected_updated_at INTEGER NOT NULL,
 next_data TEXT NOT NULL, next_updated_at INTEGER NOT NULL, task_id TEXT NOT NULL,
 task_data TEXT NOT NULL, roster_data TEXT NOT NULL, PRIMARY KEY(app,check_key)
);
CREATE TRIGGER IF NOT EXISTS session_correction_cas BEFORE INSERT ON session_attendance_correction_permits
WHEN (SELECT data FROM checks WHERE app=NEW.app AND k=NEW.check_key) IS NOT NEW.expected_data
 OR COALESCE((SELECT updated_at FROM checks WHERE app=NEW.app AND k=NEW.check_key),0)<>NEW.expected_updated_at
 OR (SELECT data FROM tasks WHERE app=NEW.app AND id=NEW.task_id) IS NOT NEW.task_data
 OR (SELECT data FROM private_rosters WHERE app=NEW.app) IS NOT NEW.roster_data
BEGIN SELECT RAISE(ABORT,'SESSION_CORRECTION_CONFLICT'); END;

DROP TRIGGER IF EXISTS trg_session4_check_att_lock_insert;
CREATE TRIGGER trg_session4_check_att_lock_insert
BEFORE INSERT ON checks
WHEN NEW.app = 'task'
  AND json_valid(NEW.data)
  AND instr(NEW.k, '|') > 1
  AND instr(substr(NEW.k, instr(NEW.k, '|') + 1), '|') = 0
  AND strftime('%Y-%m-%d', substr(NEW.k, instr(NEW.k, '|') + 1)) =
    substr(NEW.k, instr(NEW.k, '|') + 1)
  AND (
    substr(NEW.k, instr(NEW.k, '|') + 1) < date('now', '+9 hours')
    OR (
      substr(NEW.k, instr(NEW.k, '|') + 1) = date('now', '+9 hours')
      AND time('now', '+9 hours') >= '23:50:00'
    )
  )
  AND COALESCE(CAST(json_extract(NEW.data, '$.att') AS TEXT), '') <> ''
  AND EXISTS (
    SELECT 1
    FROM tasks AS task, private_rosters AS roster,
      json_each(roster.data, '$.roster.students') AS student
    WHERE task.app = NEW.app
      AND roster.app = NEW.app
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_valid(roster.data)
      AND task.id = substr(NEW.k, 1, instr(NEW.k, '|') - 1)
      AND json_extract(task.data, '$.id') = task.id
      AND json_extract(task.data, '$.staffId') = task.owner
      AND (
        json_extract(task.data, '$.taskKind') = 'lesson_instruction'
        OR COALESCE(json_extract(task.data, '$.lessonFormVersion'), 0) >= 1
        OR COALESCE(json_extract(task.data, '$.intakeVersion'), 0) >= 1
      )
      AND (
        (
          COALESCE(CAST(json_extract(task.data, '$.lessonInstanceType') AS TEXT), '') <> 'makeup'
          AND COALESCE(CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT), '') = ''
        )
        OR (
          json_extract(task.data, '$.lessonInstanceType') = 'makeup'
          AND task.id = 'makeup_lesson_' || CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
          AND json_extract(task.data, '$.start') = substr(NEW.k, instr(NEW.k, '|') + 1)
          AND json_extract(task.data, '$.end') = substr(NEW.k, instr(NEW.k, '|') + 1)
          AND EXISTS (
            SELECT 1 FROM makeup_cases AS makeup
            WHERE makeup.app = task.app
              AND makeup.case_id = json_extract(task.data, '$.makeupCaseId')
              AND makeup.student_id = json_extract(task.data, '$.studentId')
              AND makeup.confirmed_staff_id = task.owner
              AND (
                (
                  makeup.status = 'confirmed'
                  AND substr(makeup.confirmed_start_at, 1, 10) = substr(NEW.k, instr(NEW.k, '|') + 1)
                  AND substr(makeup.confirmed_end_at, 1, 10) = substr(NEW.k, instr(NEW.k, '|') + 1)
                )
                OR (
                  makeup.status = 'completed'
                  AND makeup.completed_at IS NOT NULL AND makeup.completed_by IS NOT NULL
                  AND json_extract(makeup.history,
                    '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'complete'
                )
              )
              AND (
                json_extract(makeup.history, '$[0].action') = 'create_from_absence'
                OR (
                  json_extract(makeup.history, '$[0].action') = 'create_manual'
                  AND json_extract(makeup.history, '$[0].reason') = 'manual_absence'
                )
              )
          )
        )
      )
      AND (
        COALESCE(json_extract(task.data, '$.deleted'), 0) = 0
        OR strftime('%Y-%m-%d', CAST(json_extract(task.data, '$.end') AS TEXT)) =
          CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.start') AS TEXT), '') = ''
        OR substr(NEW.k, instr(NEW.k, '|') + 1) >= CAST(json_extract(task.data, '$.start') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.end') AS TEXT), '') = ''
        OR substr(NEW.k, instr(NEW.k, '|') + 1) <= CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND json_extract(student.value, '$.id') = json_extract(task.data, '$.studentId')
      AND json_extract(student.value, '$.billingMode') = 'session4'
      AND (COALESCE(json_extract(student.value, '$.sessionBillingSubject'), '') = ''
        OR json_extract(task.data, '$.subject') = json_extract(student.value, '$.sessionBillingSubject'))
      AND strftime('%Y-%m-%d', CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)) =
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
      AND substr(NEW.k, instr(NEW.k, '|') + 1) >=
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
  )
  AND NOT EXISTS (
    SELECT 1
    FROM makeup_direct_completion_attestations AS attestation
    JOIN makeup_cases AS makeup
      ON makeup.app = attestation.app AND makeup.case_id = attestation.case_id
    JOIN tasks AS task
      ON task.app = attestation.app AND task.id = attestation.lesson_task_id
    WHERE attestation.app = NEW.app
      AND attestation.check_key = NEW.k
      AND attestation.lesson_task_id = substr(NEW.k, 1, instr(NEW.k, '|') - 1)
      AND attestation.attendance_date = substr(NEW.k, instr(NEW.k, '|') + 1)
      AND attestation.staff_id = NEW.owner
      AND attestation.attendance_status = CAST(json_extract(NEW.data, '$.att') AS TEXT)
      AND attestation.provenance = CAST(json_extract(NEW.data, '$.source') AS TEXT)
      AND attestation.lesson_task_id = CAST(json_extract(NEW.data, '$.taskId') AS TEXT)
      AND attestation.attendance_date = CAST(json_extract(NEW.data, '$.date') AS TEXT)
      AND attestation.created_at = NEW.updated_at
      AND attestation.created_at = NEW.srv_at
      AND attestation.case_revision = makeup.revision
      AND makeup.status = 'confirmed'
      AND makeup.student_id = attestation.student_id
      AND makeup.confirmed_staff_id = attestation.staff_id
      AND makeup.updated_at = attestation.created_at
      AND substr(makeup.confirmed_start_at, 1, 10) = attestation.attendance_date
      AND substr(makeup.confirmed_end_at, 1, 10) = attestation.attendance_date
      AND substr(makeup.confirmed_start_at, 12, 5) = attestation.start_time
      AND substr(makeup.confirmed_end_at, 12, 5) = attestation.end_time
      AND json_extract(makeup.history,
        '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'schedule_for_completion'
      AND json_extract(makeup.history,
        '$[' || (json_array_length(makeup.history) - 1) || '].actorId') = attestation.actor_id
      AND task.owner = attestation.staff_id
      AND task.updated_at = attestation.created_at
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_extract(task.data, '$.id') = attestation.lesson_task_id
      AND json_extract(task.data, '$.staffId') = task.owner
      AND json_extract(task.data, '$.studentId') = attestation.student_id
      AND json_extract(task.data, '$.lessonInstanceType') = 'makeup'
      AND json_extract(task.data, '$.makeupCaseId') = attestation.case_id
      AND json_extract(task.data, '$.start') = attestation.attendance_date
      AND json_extract(task.data, '$.end') = attestation.attendance_date
  )
  AND (
    NOT EXISTS (
      SELECT 1 FROM checks AS current WHERE current.app = NEW.app AND current.k = NEW.k
    )
    OR EXISTS (
      SELECT 1 FROM checks AS current
      WHERE current.app = NEW.app AND current.k = NEW.k
        AND NEW.updated_at > current.updated_at
        AND (
          NOT json_valid(current.data)
          OR CAST(json_extract(current.data, '$.att') AS TEXT)
            IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
        )
    )
  )
  AND NOT EXISTS (SELECT 1 FROM session_attendance_correction_permits AS permit
    WHERE permit.app=NEW.app AND permit.check_key=NEW.k
      AND permit.next_data=NEW.data AND permit.next_updated_at=NEW.updated_at)
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

DROP TRIGGER IF EXISTS trg_session4_check_att_lock_update;
CREATE TRIGGER IF NOT EXISTS trg_session4_check_att_lock_update
BEFORE UPDATE OF data ON checks
WHEN OLD.app = 'task'
  AND json_valid(OLD.data) AND json_valid(NEW.data)
  AND CAST(json_extract(OLD.data, '$.att') AS TEXT)
    IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
  AND instr(OLD.k, '|') > 1
  AND instr(substr(OLD.k, instr(OLD.k, '|') + 1), '|') = 0
  AND strftime('%Y-%m-%d', substr(OLD.k, instr(OLD.k, '|') + 1)) =
    substr(OLD.k, instr(OLD.k, '|') + 1)
  AND (
    substr(OLD.k, instr(OLD.k, '|') + 1) < date('now', '+9 hours')
    OR (
      substr(OLD.k, instr(OLD.k, '|') + 1) = date('now', '+9 hours')
      AND time('now', '+9 hours') >= '23:50:00'
    )
  )
  AND EXISTS (
    SELECT 1
    FROM tasks AS task, private_rosters AS roster,
      json_each(roster.data, '$.roster.students') AS student
    WHERE task.app = OLD.app
      AND roster.app = OLD.app
      AND json_valid(task.data) AND json_type(task.data) = 'object'
      AND json_valid(roster.data)
      AND task.id = substr(OLD.k, 1, instr(OLD.k, '|') - 1)
      AND json_extract(task.data, '$.id') = task.id
      AND json_extract(task.data, '$.staffId') = task.owner
      AND (
        json_extract(task.data, '$.taskKind') = 'lesson_instruction'
        OR COALESCE(json_extract(task.data, '$.lessonFormVersion'), 0) >= 1
        OR COALESCE(json_extract(task.data, '$.intakeVersion'), 0) >= 1
      )
      AND (
        (
          COALESCE(CAST(json_extract(task.data, '$.lessonInstanceType') AS TEXT), '') <> 'makeup'
          AND COALESCE(CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT), '') = ''
        )
        OR (
          json_extract(task.data, '$.lessonInstanceType') = 'makeup'
          AND task.id = 'makeup_lesson_' || CAST(json_extract(task.data, '$.makeupCaseId') AS TEXT)
          AND json_extract(task.data, '$.start') = substr(OLD.k, instr(OLD.k, '|') + 1)
          AND json_extract(task.data, '$.end') = substr(OLD.k, instr(OLD.k, '|') + 1)
          AND EXISTS (
            SELECT 1 FROM makeup_cases AS makeup
            WHERE makeup.app = task.app
              AND makeup.case_id = json_extract(task.data, '$.makeupCaseId')
              AND makeup.student_id = json_extract(task.data, '$.studentId')
              AND makeup.confirmed_staff_id = task.owner
              AND (
                (
                  makeup.status = 'confirmed'
                  AND substr(makeup.confirmed_start_at, 1, 10) = substr(OLD.k, instr(OLD.k, '|') + 1)
                  AND substr(makeup.confirmed_end_at, 1, 10) = substr(OLD.k, instr(OLD.k, '|') + 1)
                )
                OR (
                  makeup.status = 'completed'
                  AND makeup.completed_at IS NOT NULL AND makeup.completed_by IS NOT NULL
                  AND json_extract(makeup.history,
                    '$[' || (json_array_length(makeup.history) - 1) || '].action') = 'complete'
                )
              )
              AND (
                json_extract(makeup.history, '$[0].action') = 'create_from_absence'
                OR (
                  json_extract(makeup.history, '$[0].action') = 'create_manual'
                  AND json_extract(makeup.history, '$[0].reason') = 'manual_absence'
                )
              )
          )
        )
      )
      AND (
        COALESCE(json_extract(task.data, '$.deleted'), 0) = 0
        OR strftime('%Y-%m-%d', CAST(json_extract(task.data, '$.end') AS TEXT)) =
          CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.start') AS TEXT), '') = ''
        OR substr(OLD.k, instr(OLD.k, '|') + 1) >= CAST(json_extract(task.data, '$.start') AS TEXT)
      )
      AND (
        COALESCE(CAST(json_extract(task.data, '$.end') AS TEXT), '') = ''
        OR substr(OLD.k, instr(OLD.k, '|') + 1) <= CAST(json_extract(task.data, '$.end') AS TEXT)
      )
      AND json_extract(student.value, '$.id') = json_extract(task.data, '$.studentId')
      AND json_extract(student.value, '$.billingMode') = 'session4'
      AND (COALESCE(json_extract(student.value, '$.sessionBillingSubject'), '') = ''
        OR json_extract(task.data, '$.subject') = json_extract(student.value, '$.sessionBillingSubject'))
      AND strftime('%Y-%m-%d', CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)) =
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
      AND substr(OLD.k, instr(OLD.k, '|') + 1) >=
        CAST(json_extract(student.value, '$.sessionCycleStartDate') AS TEXT)
  )
  AND NOT EXISTS (SELECT 1 FROM session_attendance_correction_permits AS permit
    WHERE permit.app=NEW.app AND permit.check_key=NEW.k
      AND permit.next_data=NEW.data AND permit.next_updated_at=NEW.updated_at)
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

DROP TRIGGER IF EXISTS trg_session4_event_check_att_lock_insert;
CREATE TRIGGER IF NOT EXISTS trg_session4_event_check_att_lock_insert
BEFORE INSERT ON checks
WHEN NEW.app = 'task'
  AND json_valid(NEW.data)
  AND EXISTS (
    SELECT 1 FROM student_session_attendance_events AS event
    WHERE event.app = NEW.app AND event.check_key = NEW.k
  )
  AND (
    NOT EXISTS (
      SELECT 1 FROM checks AS current WHERE current.app = NEW.app AND current.k = NEW.k
    )
    OR EXISTS (
      SELECT 1 FROM checks AS current
      WHERE current.app = NEW.app AND current.k = NEW.k
        AND NEW.updated_at > current.updated_at
        AND (
          NOT json_valid(current.data)
          OR CAST(json_extract(current.data, '$.att') AS TEXT)
            IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
        )
    )
  )
  AND NOT EXISTS (SELECT 1 FROM session_attendance_correction_permits AS permit
    WHERE permit.app=NEW.app AND permit.check_key=NEW.k
      AND permit.next_data=NEW.data AND permit.next_updated_at=NEW.updated_at)
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

DROP TRIGGER IF EXISTS trg_session4_event_check_att_lock_update;
CREATE TRIGGER IF NOT EXISTS trg_session4_event_check_att_lock_update
BEFORE UPDATE OF data ON checks
WHEN OLD.app = 'task'
  AND json_valid(OLD.data) AND json_valid(NEW.data)
  AND CAST(json_extract(OLD.data, '$.att') AS TEXT)
    IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
  AND EXISTS (
    SELECT 1 FROM student_session_attendance_events AS event
    WHERE event.app = OLD.app AND event.check_key = OLD.k
  )
  AND NOT EXISTS (SELECT 1 FROM session_attendance_correction_permits AS permit
    WHERE permit.app=NEW.app AND permit.check_key=NEW.k
      AND permit.next_data=NEW.data AND permit.next_updated_at=NEW.updated_at)
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

DROP TRIGGER IF EXISTS trg_session4_generation_event_check_att_lock_insert;
CREATE TRIGGER IF NOT EXISTS trg_session4_generation_event_check_att_lock_insert
BEFORE INSERT ON checks
WHEN NEW.app = 'task'
  AND json_valid(NEW.data)
  AND EXISTS (
    SELECT 1 FROM student_session_ledger_events AS event
    WHERE event.app = NEW.app AND event.check_key = NEW.k
  )
  AND (
    NOT EXISTS (
      SELECT 1 FROM checks AS current WHERE current.app = NEW.app AND current.k = NEW.k
    )
    OR EXISTS (
      SELECT 1 FROM checks AS current
      WHERE current.app = NEW.app AND current.k = NEW.k
        AND NEW.updated_at > current.updated_at
        AND (
          NOT json_valid(current.data)
          OR CAST(json_extract(current.data, '$.att') AS TEXT)
            IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
        )
    )
  )
  AND NOT EXISTS (SELECT 1 FROM session_attendance_correction_permits AS permit
    WHERE permit.app=NEW.app AND permit.check_key=NEW.k
      AND permit.next_data=NEW.data AND permit.next_updated_at=NEW.updated_at)
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;

DROP TRIGGER IF EXISTS trg_session4_generation_event_check_att_lock_update;
CREATE TRIGGER IF NOT EXISTS trg_session4_generation_event_check_att_lock_update
BEFORE UPDATE OF data ON checks
WHEN OLD.app = 'task'
  AND json_valid(OLD.data) AND json_valid(NEW.data)
  AND CAST(json_extract(OLD.data, '$.att') AS TEXT)
    IS NOT CAST(json_extract(NEW.data, '$.att') AS TEXT)
  AND EXISTS (
    SELECT 1 FROM student_session_ledger_events AS event
    WHERE event.app = OLD.app AND event.check_key = OLD.k
  )
  AND NOT EXISTS (SELECT 1 FROM session_attendance_correction_permits AS permit
    WHERE permit.app=NEW.app AND permit.check_key=NEW.k
      AND permit.next_data=NEW.data AND permit.next_updated_at=NEW.updated_at)
BEGIN
  SELECT RAISE(ABORT, 'SESSION4_ATTENDANCE_LOCKED');
END;
-- 점검 세션은 직원 기기·출퇴근 정보와 분리한다. 원문 토큰은 쿠키에만 둔다.
CREATE TABLE IF NOT EXISTS task_checker_sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

-- 앱 표준 읽기 키(094): 원문 없이 SHA-256만. 기존 TASK_MCP_READ_SECRET과 별개.
CREATE TABLE IF NOT EXISTS task_read_keys (
  id INTEGER PRIMARY KEY,
  app TEXT NOT NULL CHECK (app = 'task-sheet'),
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL CHECK (scope = 'read'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used TEXT
);
CREATE TABLE IF NOT EXISTS task_read_key_activity (
  id INTEGER PRIMARY KEY, token_id INTEGER NOT NULL REFERENCES task_read_keys(id),
  app TEXT NOT NULL, owner TEXT NOT NULL, name TEXT NOT NULL, scope TEXT NOT NULL,
  kind TEXT NOT NULL, via TEXT NOT NULL DEFAULT 'cli',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TRIGGER IF NOT EXISTS task_read_keys_limit BEFORE INSERT ON task_read_keys
WHEN (SELECT COUNT(*) FROM task_read_keys WHERE owner=NEW.owner
      AND revoked_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) >= 20
  OR EXISTS (SELECT 1 FROM task_read_keys WHERE owner=NEW.owner AND name=NEW.name
             AND revoked_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
BEGIN SELECT RAISE(ABORT,'active_key_limit_or_name'); END;
CREATE TRIGGER IF NOT EXISTS task_read_keys_created AFTER INSERT ON task_read_keys
BEGIN
  INSERT INTO task_read_key_activity(token_id,app,owner,name,scope,kind)
  VALUES(NEW.id,NEW.app,NEW.owner,NEW.name,NEW.scope,'token_create');
END;
CREATE TRIGGER IF NOT EXISTS task_read_keys_revoked AFTER UPDATE OF revoked_at ON task_read_keys
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  INSERT INTO task_read_key_activity(token_id,app,owner,name,scope,kind)
  VALUES(NEW.id,NEW.app,NEW.owner,NEW.name,NEW.scope,'token_revoke');
END;
-- See migrations/095_task_sync_order.sql. Pull order follows committed task writes.
CREATE TABLE IF NOT EXISTS task_sync_order (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL UNIQUE,
  owner   TEXT
);

CREATE INDEX IF NOT EXISTS idx_task_sync_order_owner_seq ON task_sync_order(owner, seq);

CREATE TRIGGER IF NOT EXISTS trg_task_sync_order_insert
AFTER INSERT ON tasks
WHEN NEW.app = 'task'
BEGIN
  INSERT INTO task_sync_order(task_id, owner) VALUES(NEW.id, NEW.owner)
  ON CONFLICT(task_id) DO UPDATE SET seq = excluded.seq, owner = excluded.owner;
END;

CREATE TRIGGER IF NOT EXISTS trg_task_sync_order_update
AFTER UPDATE ON tasks
WHEN OLD.app = 'task' OR NEW.app = 'task'
BEGIN
  UPDATE task_sync_order SET owner = NULL
  WHERE OLD.app = 'task' AND task_id = OLD.id AND (NEW.app <> 'task' OR NEW.id <> OLD.id);
  INSERT INTO task_sync_order(task_id, owner) SELECT NEW.id, NEW.owner WHERE NEW.app = 'task'
  ON CONFLICT(task_id) DO UPDATE SET seq = excluded.seq, owner = excluded.owner;
END;

CREATE TRIGGER IF NOT EXISTS trg_task_sync_order_delete
AFTER DELETE ON tasks
WHEN OLD.app = 'task'
BEGIN
  UPDATE task_sync_order SET owner = NULL WHERE task_id = OLD.id;
END;

INSERT INTO task_sync_order(task_id, owner)
SELECT t.id, t.owner FROM tasks t
WHERE t.app = 'task' AND NOT EXISTS (SELECT 1 FROM task_sync_order v WHERE v.task_id = t.id)
ORDER BY t.id;

-- 직원 아이디 로그인: 아이디(wb+이름) + 지금 쓰는 4자리 출근 PIN. PIN·출근 기록·기기 연결은 기존 표를 쓰고,
-- 아이디 로그인 실패·잠금은 출근 PIN과 따로 센다(5번 틀리면 관리자가 잠금 풀기까지 locked=1).
-- PIN이 없던 직원만 0000으로 시작해 3일 안에 첫 로그인에서 새 4자리로 바꾼다(must_change·initial_expires_at).
CREATE TABLE IF NOT EXISTS staff_login_ids (
  app TEXT NOT NULL CHECK (app='task'),
  staff_id TEXT NOT NULL,
  login_id TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 0 CHECK (must_change IN (0,1)),
  initial_expires_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0,1)),
  attempt_revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(app,staff_id),
  UNIQUE(app,login_id)
);

-- 컨설팅 학생 아이디·비밀번호 로그인. 원장이 아이디를 정하고 처음 비밀번호는 0000(3일), 첫 로그인에서 8자 이상으로 바꾼다.
-- 로그인하면 개인 링크와 같은 기기 토큰(tokens)을 받는다. 기존 링크·기기 연결은 그대로 둔다.
CREATE TABLE IF NOT EXISTS consult_student_logins (
  student_id TEXT NOT NULL PRIMARY KEY,
  login_id TEXT NOT NULL UNIQUE COLLATE NOCASE,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 1 CHECK (must_change IN (0,1)),
  initial_expires_at INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  failures INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  attempt_revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_academy_closures (
  day TEXT PRIMARY KEY CHECK(length(day)=10 AND date(day,'+0 days')=day),
  closed INTEGER NOT NULL CHECK(closed IN (0,1)),
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);

-- 원래 교재·학생 봉인은 유지하고 재발송에 사용한 교재명 정정을 기록한다.
CREATE TABLE IF NOT EXISTS book_order_title_corrections (
  app TEXT NOT NULL CHECK (app = 'task'),
  task_id TEXT NOT NULL,
  item_index INTEGER NOT NULL CHECK (item_index >= 0),
  original_title TEXT NOT NULL,
  corrected_title TEXT NOT NULL,
  send_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (app, task_id, item_index, send_id),
  FOREIGN KEY (app, send_id) REFERENCES book_order_sends(app, send_id)
);

CREATE TABLE IF NOT EXISTS book_order_cron_runs (
  scheduled_at INTEGER PRIMARY KEY,
  finished_at INTEGER,
  result TEXT
);
