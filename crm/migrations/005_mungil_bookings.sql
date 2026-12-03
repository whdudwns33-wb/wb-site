-- 예약 순번과 예약별 원본을 저장한다. 예약보다 취소가 먼저 오면 리드 없이 순번만 남긴다.
CREATE TABLE IF NOT EXISTS crm_mungil_bookings (
  ref           TEXT PRIMARY KEY,
  lead_id       TEXT,
  merged        INTEGER NOT NULL CHECK (merged IN (0, 1)),
  status        TEXT NOT NULL CHECK (status IN ('booked', 'cancelled')),
  version       INTEGER NOT NULL CHECK (version > 0),
  booking       TEXT,
  updated_at    INTEGER NOT NULL,
  event_id      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crm_mungil_lead ON crm_mungil_bookings(lead_id, status, updated_at);
