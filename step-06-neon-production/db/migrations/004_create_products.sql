-- Step 05: Migration 004 - Products table (2NF & 3NF)
-- Rule (2NF): Attributes of a product depend on the product key alone, not on an order line.
-- Composite PK (org_id, id) and composite FK (org_id, category_id) guarantee same-org integrity.

CREATE TABLE IF NOT EXISTS products (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  category_id TEXT NOT NULL,
  current_price NUMERIC(10,2) NOT NULL CHECK (current_price > 0),
  unit TEXT NOT NULL DEFAULT 'unit',
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, id)
);

CREATE INDEX IF NOT EXISTS idx_products_org_category ON products (org_id, category_id);
