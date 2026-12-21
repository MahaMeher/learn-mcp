-- Step 05: Migration 001 - Staging flat sales table (the messy spreadsheet)
-- Intentionally unnormalized:
--   - 1NF violation: two rows pack multiple products into one comma-separated cell.
--   - 2NF / 3NF violations: customer and product/category facts repeat on every order line.
--   - Update anomaly: "Karachi Foods" appears with both "Karachi" and "Lahore".
--   - Delete anomaly target: "Green Cardamom 200g" ("Spices") appears on a single row.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  id SERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT,
  customer_city TEXT,
  product_name TEXT NOT NULL,
  category TEXT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10,2) NOT NULL CHECK (unit_price > 0),
  total_price NUMERIC(12,2) NOT NULL,
  order_date DATE NOT NULL,
  month TEXT NOT NULL,
  year INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_staging_flat_sales_org_id ON staging.flat_sales (org_id);

-- A full 12-month sales dataset (2025-04 through 2026-03) for the Stockroom demo company
INSERT INTO staging.flat_sales (
  org_id,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category,
  quantity,
  unit_price,
  total_price,
  order_date,
  month,
  year
) VALUES
('00000000-0000-0000-0000-000000000001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'Basmati Rice 5kg', 'Staples', 10, 2200.00, 22000.00, '2025-04-12', 'April', 2025),
('00000000-0000-0000-0000-000000000001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'Sunflower Oil 2L', 'Cooking Oil', 20, 650.00, 13000.00, '2025-04-12', 'April', 2025),
('00000000-0000-0000-0000-000000000001', 'Lahore Wholesale', 'buy@lahorewholesale.pk', 'Lahore', 'Tea Bags 100ct', 'Beverages', 35, 420.00, 14700.00, '2025-05-08', 'May', 2025),
('00000000-0000-0000-0000-000000000001', 'Karachi Foods', 'orders@karachifoods.pk', 'Lahore', 'Basmati Rice 5kg', 'Staples', 8, 2200.00, 17600.00, '2025-06-15', 'June', 2025),
('00000000-0000-0000-0000-000000000001', 'Islamabad Grocers', 'procurement@isbgrocers.pk', 'Islamabad', 'Chickpeas 1kg', 'Staples', 45, 320.00, 14400.00, '2025-07-19', 'July', 2025),
('00000000-0000-0000-0000-000000000001', 'Lahore Wholesale', 'buy@lahorewholesale.pk', 'Lahore', 'Basmati Rice 5kg, Sunflower Oil 2L', 'Staples', 5, 2850.00, 14250.00, '2025-08-11', 'August', 2025),
('00000000-0000-0000-0000-000000000001', 'Karachi Foods', 'orders@karachifoods.pk', 'Lahore', 'Tea Bags 100ct', 'Beverages', 28, 440.00, 12320.00, '2025-09-12', 'September', 2025),
('00000000-0000-0000-0000-000000000001', 'Multan Mart', 'orders@multanmart.pk', 'Multan', 'Sunflower Oil 2L', 'Cooking Oil', 30, 680.00, 20400.00, '2025-10-07', 'October', 2025),
('00000000-0000-0000-0000-000000000001', 'Islamabad Grocers', 'procurement@isbgrocers.pk', 'Islamabad', 'Green Cardamom 200g', 'Spices', 12, 950.00, 11400.00, '2025-11-14', 'November', 2025),
('00000000-0000-0000-0000-000000000001', 'Lahore Wholesale', 'buy@lahorewholesale.pk', 'Lahore', 'Basmati Rice 5kg', 'Staples', 50, 2300.00, 115000.00, '2025-12-20', 'December', 2025),
('00000000-0000-0000-0000-000000000001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'Tea Bags 100ct, Chickpeas 1kg', 'Beverages', 10, 760.00, 7600.00, '2026-01-16', 'January', 2026),
('00000000-0000-0000-0000-000000000001', 'Multan Mart', 'orders@multanmart.pk', 'Multan', 'Chickpeas 1kg', 'Staples', 60, 350.00, 21000.00, '2026-02-18', 'February', 2026),
('00000000-0000-0000-0000-000000000001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'Basmati Rice 5kg', 'Staples', 22, 2350.00, 51700.00, '2026-03-10', 'March', 2026),
('00000000-0000-0000-0000-000000000001', 'Lahore Wholesale', 'buy@lahorewholesale.pk', 'Lahore', 'Sunflower Oil 2L', 'Cooking Oil', 40, 700.00, 28000.00, '2026-03-18', 'March', 2026);
