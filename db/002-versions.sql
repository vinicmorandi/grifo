-- Idempotent, for a database created before article version tracking existed.
-- A fresh volume gets these columns from init.sql instead.
ALTER TABLE chunks ADD COLUMN IF NOT EXISTS article_label TEXT;
ALTER TABLE chunks ADD COLUMN IF NOT EXISTS superseded BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS chunks_current_idx ON chunks (document_id) WHERE NOT superseded;
