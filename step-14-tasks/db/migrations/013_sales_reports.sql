-- Step 13: Migration 013 - Durable sales reports table (with FORCE RLS)

CREATE TABLE IF NOT EXISTS sales_reports (
  org_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  started_by TEXT NOT NULL,
  report_year INTEGER NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed')),
  current_step TEXT NOT NULL DEFAULT 'queued',
  total_orders INTEGER NOT NULL DEFAULT 0 CHECK (total_orders >= 0),
  total_revenue NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (total_revenue >= 0),
  summary_json JSONB,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  error_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_id)
);

-- Least-privilege DML (no DDL, no TRUNCATE) for stockroom_app
GRANT SELECT, INSERT, UPDATE, DELETE ON sales_reports TO stockroom_app;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, stockroom_app;

-- Enable & FORCE RLS, failing closed when app.tenant_id is unset
ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sales_reports_tenant_isolation ON sales_reports;
CREATE POLICY sales_reports_tenant_isolation ON sales_reports
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
