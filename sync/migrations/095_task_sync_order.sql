-- Keep only the latest sequence for each shared task. Writes and sequences commit together.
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
