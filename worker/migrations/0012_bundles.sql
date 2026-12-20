-- Azhar Kashaf Center — Multi-file Bundle Support ("Overall" QR tab)

CREATE TABLE IF NOT EXISTS bundles (
  id TEXT PRIMARY KEY,
  delete_token_hash TEXT,
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed', 'blocked')),
  removed_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_bundles_status_created
  ON bundles (status, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS bundle_items (
  bundle_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bundle_id, file_id),
  FOREIGN KEY (bundle_id) REFERENCES bundles(id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES links_files(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_bundle_items_file_id
  ON bundle_items (file_id);

CREATE INDEX IF NOT EXISTS idx_bundle_items_bundle_order
  ON bundle_items (bundle_id, sort_order ASC);
