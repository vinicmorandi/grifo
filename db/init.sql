CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS documents (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  url         TEXT,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- char_start/char_end are what make a citation verifiable: they point at the
-- exact span of the source document the chunk was taken from, so an answer can
-- be traced back to the passage the model actually read.
CREATE TABLE IF NOT EXISTS chunks (
  id          BIGSERIAL PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  chunk_index INT  NOT NULL,
  char_start  INT  NOT NULL,
  char_end    INT  NOT NULL,
  content     TEXT NOT NULL,
  embedding   vector(1536),
  -- Which article the chunk belongs to, and whether a later copy of that same
  -- article exists in the document. Superseded chunks are kept so the decision
  -- stays auditable, and excluded from search so they cannot be cited as law
  -- in force.
  article_label TEXT,
  superseded    BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS chunks_current_idx ON chunks (document_id) WHERE NOT superseded;

CREATE INDEX IF NOT EXISTS chunks_embedding_idx
  ON chunks USING hnsw (embedding vector_cosine_ops);
