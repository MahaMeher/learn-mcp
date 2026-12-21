-- Step 05: Migration 002 - 1NF: Customers table with composite tenant key (org_id, id)
-- Rule (1NF): One atomic value per cell, no repeating groups.
-- Also removes repeating customer facts (name, email, city) from order lines.

CREATE TABLE IF NOT EXISTS customers (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  city TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_org_email
  ON customers (org_id, email)
  WHERE email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customers_org_id ON customers (org_id);
