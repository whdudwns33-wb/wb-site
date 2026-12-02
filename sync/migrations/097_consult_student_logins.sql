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
