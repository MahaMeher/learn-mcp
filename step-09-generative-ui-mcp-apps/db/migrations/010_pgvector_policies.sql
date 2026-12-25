-- Step 08: Migration 010 - pgvector extension, policy documents/passages, product descriptions, FORCE RLS

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by TEXT NOT NULL DEFAULT 'seed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS policy_passages (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line > 0),
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- HNSW index for fast approximate cosine-distance search as passage counts grow.
-- (On small tables Postgres still chooses an exact sequential scan, which is fast and 100% accurate.)
CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_policy_passages_org_doc
  ON policy_passages (org_id, document_id, line);

-- Add plain-language description & embedding vector to products for semantic product discovery.
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

UPDATE products SET description = CASE name
  WHEN 'Basmati Rice 5kg' THEN 'Long-grain aged aromatic Basmati rice packed in 5kg wholesale bags for retail grocers and restaurants.'
  WHEN 'Sunflower Oil 2L' THEN 'Refined light sunflower cooking oil in sealed 2-litre bottles suited for frying and everyday kitchens.'
  WHEN 'Tea Bags 100ct' THEN 'Black tea bags in boxes of 100 individually wrapped sachets for offices, cafes, and home pantries.'
  WHEN 'Chickpeas 1kg' THEN 'Dried whole kabuli chickpeas in 1kg pouches, high in protein for wholesale food service and households.'
  WHEN 'Green Cardamom 200g' THEN 'Whole aromatic green cardamom pods packed in airtight 200g spice pouches for tea and desserts.'
  ELSE COALESCE(description, name || ' wholesale grocery item stocked by Stockroom.')
END
WHERE description IS NULL;

-- Least-privilege grants (no DDL, no TRUNCATE)
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app;

-- Enable & FORCE RLS on new tables, failing closed when app.tenant_id is unset.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS policy_documents_tenant_isolation ON policy_documents;
CREATE POLICY policy_documents_tenant_isolation ON policy_documents
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS policy_passages_tenant_isolation ON policy_passages;
CREATE POLICY policy_passages_tenant_isolation ON policy_passages
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
