-- Step 05: Migration 007 - Load normalized 3NF data from staging.flat_sales
-- Also resolves 1NF multi-product cells into individual order_items rows
-- and updates orders.total_amount from the normalized line totals.

-- 1. Customers: canonical single row per (org_id, customer_name).
-- Notice: Karachi Foods had both "Karachi" and "Lahore" in flat_sales; MIN(customer_city)
-- picks the primary city "Karachi" here (eliminating the update anomaly).
INSERT INTO customers (org_id, id, name, email, city)
SELECT
  org_id,
  md5(org_id || '|' || customer_name),
  customer_name,
  MAX(customer_email),
  MIN(customer_city)
FROM staging.flat_sales
GROUP BY org_id, customer_name
ON CONFLICT (org_id, id) DO NOTHING;

-- 2. Categories: distinct categories
INSERT INTO categories (org_id, id, name, description)
SELECT DISTINCT
  org_id,
  md5(org_id || '|' || category),
  category,
  'Stockroom product category: ' || category
FROM staging.flat_sales
WHERE category IS NOT NULL
GROUP BY org_id, category
ON CONFLICT (org_id, id) DO NOTHING;

-- 3. Products: extract from atomic (single-product) rows, taking latest unit_price as current_price
INSERT INTO products (org_id, id, name, category_id, current_price)
SELECT DISTINCT ON (sf.org_id, sf.product_name)
  sf.org_id,
  md5(sf.org_id || '|' || sf.product_name),
  sf.product_name,
  md5(sf.org_id || '|' || sf.category),
  sf.unit_price
FROM staging.flat_sales sf
WHERE sf.product_name NOT LIKE '%,%'
ORDER BY sf.org_id, sf.product_name, sf.order_date DESC
ON CONFLICT (org_id, id) DO NOTHING;

-- 4. Orders: one order per (org_id, customer_name, order_date)
INSERT INTO orders (org_id, id, user_id, customer_id, order_date, status)
SELECT
  org_id,
  'order-' || md5(org_id || '|' || customer_name || '|' || order_date::TEXT),
  'user-demo',
  md5(org_id || '|' || customer_name),
  order_date,
  'completed'
FROM staging.flat_sales
GROUP BY org_id, customer_name, order_date
ON CONFLICT (org_id, id) DO NOTHING;

-- 5. Order items: split any comma-separated 1NF multi-product cells into separate items
WITH expanded AS (
  SELECT
    sf.id AS staging_id,
    sf.org_id,
    sf.customer_name,
    sf.order_date,
    sf.quantity,
    sf.unit_price AS raw_unit_price,
    trim(prod.name) AS product_name,
    count(*) OVER (PARTITION BY sf.id) AS part_count,
    row_number() OVER (PARTITION BY sf.id) AS part_num
  FROM staging.flat_sales sf
  CROSS JOIN LATERAL regexp_split_to_table(sf.product_name, ',\s*') AS prod(name)
)
INSERT INTO order_items (org_id, id, order_id, product_id, quantity, unit_price)
SELECT
  e.org_id,
  'oi-' || e.staging_id || '-' || e.part_num,
  'order-' || md5(e.org_id || '|' || e.customer_name || '|' || e.order_date::TEXT),
  p.id,
  e.quantity,
  CASE
    WHEN e.part_count = 1 THEN e.raw_unit_price
    ELSE COALESCE(
      (
        SELECT sf2.unit_price
        FROM staging.flat_sales sf2
        WHERE sf2.org_id = e.org_id
          AND sf2.product_name = e.product_name
          AND sf2.order_date <= e.order_date
        ORDER BY sf2.order_date DESC
        LIMIT 1
      ),
      p.current_price
    )
  END
FROM expanded e
JOIN products p ON p.org_id = e.org_id AND p.name = e.product_name
ON CONFLICT (org_id, id) DO NOTHING;

-- 6. Populate orders.total_amount accurately from normalized order_items
UPDATE orders o
SET total_amount = COALESCE((
  SELECT SUM(oi.total_price)
  FROM order_items oi
  WHERE oi.org_id = o.org_id AND oi.order_id = o.id
), 0);

-- 7. Analytical indexes
CREATE INDEX IF NOT EXISTS idx_order_items_total ON order_items (org_id, total_price DESC);
