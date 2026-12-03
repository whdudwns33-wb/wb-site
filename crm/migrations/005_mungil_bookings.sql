-- 전화 등 개인정보는 기존 리드 문서에만 저장한다. 이 표는 재전송과 동시 접수를 판정한다.
CREATE TABLE IF NOT EXISTS crm_mungil_bookings (
  ref           TEXT PRIMARY KEY,
  lead_id       TEXT NOT NULL,
  merged        INTEGER NOT NULL CHECK (merged IN (0, 1)),
  status        TEXT NOT NULL CHECK (status IN ('booked', 'cancelled')),
  payload_hash  TEXT NOT NULL CHECK (length(payload_hash) = 64),
  event_id      TEXT NOT NULL
);
