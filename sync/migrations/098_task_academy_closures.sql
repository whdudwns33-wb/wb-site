CREATE TABLE IF NOT EXISTS task_academy_closures (
  day TEXT PRIMARY KEY CHECK(length(day)=10 AND date(day,'+0 days')=day),
  closed INTEGER NOT NULL CHECK(closed IN (0,1)),
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
