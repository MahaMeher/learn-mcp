-- Step 10: Migration 011 - Per-company playbook settings for Skills over MCP (with FORCE RLS)

CREATE TABLE IF NOT EXISTS company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_targets TEXT NOT NULL DEFAULT 'No company sales targets recorded yet.' CHECK (char_length(sales_targets) <= 500),
  product_terms TEXT NOT NULL DEFAULT 'No company product terms recorded yet.' CHECK (char_length(product_terms) <= 500),
  sign_off_steps TEXT NOT NULL DEFAULT 'No company sign-off steps recorded yet.' CHECK (char_length(sign_off_steps) <= 500),
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Grant least-privilege DML (no DDL, no TRUNCATE) to stockroom_app
GRANT SELECT, INSERT, UPDATE, DELETE ON company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, stockroom_app;

-- Enable & FORCE RLS, failing closed when app.tenant_id is unset
ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS company_playbooks_tenant_isolation ON company_playbooks;
CREATE POLICY company_playbooks_tenant_isolation ON company_playbooks
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Seed default playbook for the demo company
INSERT INTO company_playbooks (org_id, sales_targets, product_terms, sign_off_steps)
VALUES (
  '00000000-0000-0000-0000-000000000001',
  'Monthly revenue target: PKR 500,000; repeat-customer share >= 40%.',
  'Standard cartons sold in whole units; wholesale price locked at order creation.',
  'Sales manager reviews summary before sharing with finance.'
)
ON CONFLICT (org_id) DO NOTHING;
