-- Step 05: Migration 003 - Categories table (addresses 3NF transitive dependency)
-- Rule (3NF): No non-key column depends on another non-key column.
-- Product category belongs to categories, referenced by products via (org_id, category_id).

CREATE TABLE IF NOT EXISTS categories (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name)
);

CREATE INDEX IF NOT EXISTS idx_categories_org_id ON categories (org_id);
