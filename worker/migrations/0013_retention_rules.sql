-- Azhar Kashaf Center — Retention Rules by Upload Type & Source Tab

-- 1. Track source_tab, retention_type, and text_content on links_files.
-- Existing records automatically receive 'legacy' so they are never auto-deleted
-- and remain eligible for manual/storage cleanup after 7 days.
ALTER TABLE links_files ADD COLUMN source_tab TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE links_files ADD COLUMN retention_type TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE links_files ADD COLUMN text_content TEXT;

CREATE INDEX IF NOT EXISTS idx_links_files_retention
  ON links_files (status, retention_type, created_at ASC, id ASC);

-- 2. Track source_tab and retention_type on bundles (existing bundles default to 'legacy').
ALTER TABLE bundles ADD COLUMN source_tab TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE bundles ADD COLUMN retention_type TEXT NOT NULL DEFAULT 'legacy';

-- 3. Track source_tab on upload_reservations so reserved uploads preserve their tab.
ALTER TABLE upload_reservations ADD COLUMN source_tab TEXT NOT NULL DEFAULT 'document';
