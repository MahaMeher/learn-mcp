-- Step 07: Migration 009 - Tenant registry & per-company settings (with FORCE RLS)

CREATE TABLE IF NOT EXISTS tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
  database_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE' CHECK (database_binding IN ('HYPERDRIVE', 'ENTERPRISE_HYPERDRIVE')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'EUR', 'GBP')),
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold NUMERIC(12,2) NOT NULL DEFAULT 50000 CHECK (sales_threshold >= 0),
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Grant least-privilege DML (no DDL, no TRUNCATE) to stockroom_app
GRANT SELECT, INSERT, UPDATE, DELETE ON tenants, company_settings TO stockroom_app;
REVOKE TRUNCATE ON tenants, company_settings FROM PUBLIC, stockroom_app;

-- Enable & FORCE RLS on both tables, failing closed when app.tenant_id is unset
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenants_tenant_isolation ON tenants;
CREATE POLICY tenants_tenant_isolation ON tenants
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS company_settings_tenant_isolation ON company_settings;
CREATE POLICY company_settings_tenant_isolation ON company_settings
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Seed demo company tenant record & default settings
INSERT INTO tenants (org_id, tier, database_binding)
VALUES ('00000000-0000-0000-0000-000000000001', 'shared', 'HYPERDRIVE')
ON CONFLICT (org_id) DO NOTHING;

INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
VALUES ('00000000-0000-0000-0000-000000000001', 'PKR', 7, 50000)
ON CONFLICT (org_id) DO NOTHING;
