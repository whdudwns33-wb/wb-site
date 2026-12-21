-- 이음길 마감 원본은 바꾸지 않는다. 월은 최초 접수 시각(한국 시간) 기준이다.
CREATE TABLE IF NOT EXISTS crm_eumgil_results (
  ref TEXT PRIMARY KEY NOT NULL,
  product_group TEXT NOT NULL,
  product TEXT NOT NULL,
  stage TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  reason TEXT NOT NULL,
  channel TEXT NOT NULL,
  grade TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  CHECK ((stage='성사' AND reason='') OR
         (stage='미성사' AND amount=0 AND reason IN ('P','T','C','W','N','U')))
);
CREATE INDEX IF NOT EXISTS crm_eumgil_received ON crm_eumgil_results(received_at);
