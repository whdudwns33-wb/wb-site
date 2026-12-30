CREATE TABLE IF NOT EXISTS book_order_cron_runs (
  scheduled_at INTEGER PRIMARY KEY,
  finished_at INTEGER,
  result TEXT
);
