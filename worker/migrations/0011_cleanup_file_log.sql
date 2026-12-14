-- Per-file cleanup & reconciliation audit log, plus run-level note on cleanup_log

ALTER TABLE cleanup_log ADD COLUMN note TEXT;

CREATE TABLE IF NOT EXISTS cleanup_file_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_time INTEGER NOT NULL,
  file_id TEXT NOT NULL,
  original_name TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  file_created_at INTEGER,
  reason TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('upload', 'daily', 'manual', 'reconcile')),
  status TEXT NOT NULL CHECK (status IN ('deleted', 'failed', 'reconciled')),
  error_message TEXT
);

CREATE INDEX IF NOT EXISTS idx_cleanup_file_log_run_time
  ON cleanup_file_log (run_time DESC);
