-- Step 05: Migration 006 - Order items (2NF & 3NF + copy on purpose)
-- unit_price is a COPY ON PURPOSE: it freezes the historical sale price on each order line
-- so later catalog price updates in products.current_price never rewrite past revenue.

CREATE TABLE IF NOT EXISTS order_items (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10,2) NOT NULL CHECK (unit_price > 0),
  total_price NUMERIC(12,2) GENERATED ALWAYS AS (quantity * unit_price) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, id)
);

CREATE INDEX IF NOT EXISTS idx_order_items_org_order ON order_items (org_id, order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_org_product ON order_items (org_id, product_id);
