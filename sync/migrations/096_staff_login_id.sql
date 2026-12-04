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
