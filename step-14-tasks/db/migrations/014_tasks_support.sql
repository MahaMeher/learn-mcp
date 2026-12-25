-- Step 14: Migration 014 - MCP Tasks lifecycle columns & statuses on sales_reports (FORCE RLS preserved)

ALTER TABLE sales_reports
  ADD COLUMN IF NOT EXISTS range_months INTEGER NOT NULL DEFAULT 12 CHECK (range_months BETWEEN 1 AND 60),
  ADD COLUMN IF NOT EXISTS progress_pct INTEGER NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS input_prompt TEXT;

ALTER TABLE sales_reports DROP CONSTRAINT IF EXISTS sales_reports_status_check;
ALTER TABLE sales_reports
  ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'input_required', 'awaiting_approval', 'published', 'refused', 'cancelled', 'failed'));
