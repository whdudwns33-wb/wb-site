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
