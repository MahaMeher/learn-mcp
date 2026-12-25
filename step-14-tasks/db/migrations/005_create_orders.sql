-- Step 05: Migration 005 - Orders table
-- Composite PK (org_id, id) and composite FK (org_id, customer_id) ensure no cross-company links.

CREATE TABLE IF NOT EXISTS orders (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL DEFAULT CURRENT_DATE,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'cancelled')),
  total_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, id)
);

CREATE INDEX IF NOT EXISTS idx_orders_org_date ON orders (org_id, order_date DESC);
CREATE INDEX IF NOT EXISTS idx_orders_org_customer ON orders (org_id, customer_id);
