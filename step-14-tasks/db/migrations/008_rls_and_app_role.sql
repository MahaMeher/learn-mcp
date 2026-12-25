-- Step 06: Migration 008 - Least-privilege connector role + Forced Row-Level Security (RLS)
--
-- Why create stockroom_app in SQL instead of the Neon console:
--   Roles created via the Neon console or API join `neon_superuser` and receive BYPASSRLS,
--   which silently skips every RLS policy. Creating the role in SQL gives it NOBYPASSRLS.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    -- On Neon, neondb_owner is not SUPERUSER so we omit NOSUPERUSER/NOBYPASSRLS;
    -- Postgres defaults both rolsuper and rolbypassrls to false for new SQL roles.
    -- migrate.mjs verifies rolbypassrls = false right after applying this migration.
    CREATE ROLE stockroom_app LOGIN
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT;
  END IF;
END
$$;

ALTER ROLE stockroom_app
  NOCREATEDB
  NOCREATEROLE
  NOINHERIT;

-- Revoke broad defaults and grant least-privilege access (no DDL, no TRUNCATE).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;

REVOKE ALL ON staging.flat_sales, customers, categories, products, orders, order_items FROM PUBLIC;
REVOKE ALL ON staging.flat_sales, customers, categories, products, orders, order_items FROM stockroom_app;

GRANT SELECT ON staging.flat_sales TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items TO stockroom_app;

-- Lesson 19.10: RLS does not block TRUNCATE, so revoke it explicitly from PUBLIC and connector role.
REVOKE TRUNCATE ON staging.flat_sales, customers, categories, products, orders, order_items FROM PUBLIC, stockroom_app;

-- Keep migration history invisible to the app connector role.
REVOKE ALL ON ran_migrations FROM PUBLIC, stockroom_app;

-- Enable AND FORCE row-level security on every business table (applies even to table owner).
-- Policies apply TO PUBLIC (all roles, not only stockroom_app) and fail closed when app.tenant_id is unset/empty.

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS staging_flat_sales_tenant_isolation ON staging.flat_sales;
CREATE POLICY staging_flat_sales_tenant_isolation ON staging.flat_sales
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS customers_tenant_isolation ON customers;
CREATE POLICY customers_tenant_isolation ON customers
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS categories_tenant_isolation ON categories;
CREATE POLICY categories_tenant_isolation ON categories
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS products_tenant_isolation ON products;
CREATE POLICY products_tenant_isolation ON products
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS orders_tenant_isolation ON orders;
CREATE POLICY orders_tenant_isolation ON orders
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_items_tenant_isolation ON order_items;
CREATE POLICY order_items_tenant_isolation ON order_items
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
