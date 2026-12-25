import { Client } from "pg";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEMO_ORG_ID = "00000000-0000-0000-0000-000000000001";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const stepRoot = path.resolve(__dirname, "..");

function readDevVars() {
  const vars = {};
  const devVarsPath = path.join(stepRoot, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return vars;
  const content = fs.readFileSync(devVarsPath, "utf-8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Z0-9_]+)\s*=\s*(.+)$/.exec(trimmed);
    if (match) {
      vars[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  return vars;
}

const args = process.argv.slice(2);
const targetOrgId = args.find((a) => !a.startsWith("--"))?.trim() || "";
const isDedicated = args.includes("--dedicated");
const vars = readDevVars();

if (!targetOrgId) {
  console.error("Usage: npm run seed -- <your-org-id> [--dedicated]");
  process.exit(1);
}

const envKey = isDedicated ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL";
const connectionString = process.env[envKey]?.trim() || vars[envKey]?.trim() || "";
if (!connectionString || connectionString.includes("user:password@localhost")) {
  console.error(`Missing owner ${envKey} in environment or step-07-multi-tenancy/.dev.vars.`);
  process.exit(1);
}

async function main() {
  const client = new Client({ connectionString });
  client.on("error", (err) => console.error("Postgres error:", err.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);

    const flatRows = (
      await client.query(
        `SELECT customer_name, customer_email, customer_city, product_name, category,
                quantity, unit_price, total_price, order_date, month, year
         FROM staging.flat_sales WHERE org_id = $1`,
        [DEMO_ORG_ID]
      )
    ).rows;
    const customers = (
      await client.query(`SELECT id, name, email, city FROM customers WHERE org_id = $1`, [DEMO_ORG_ID])
    ).rows;
    const categories = (
      await client.query(`SELECT id, name, description FROM categories WHERE org_id = $1`, [DEMO_ORG_ID])
    ).rows;
    const products = (
      await client.query(
        `SELECT id, name, category_id, current_price, unit, active FROM products WHERE org_id = $1`,
        [DEMO_ORG_ID]
      )
    ).rows;
    const orders = (
      await client.query(
        `SELECT id, user_id, customer_id, order_date, status, total_amount FROM orders WHERE org_id = $1`,
        [DEMO_ORG_ID]
      )
    ).rows;
    const orderItems = (
      await client.query(
        `SELECT id, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $1`,
        [DEMO_ORG_ID]
      )
    ).rows;

    await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrgId]);

    await client.query(
      `INSERT INTO tenants (org_id, tier, database_binding)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding, updated_at = now()`,
      [targetOrgId, isDedicated ? "dedicated" : "shared", isDedicated ? "ENTERPRISE_HYPERDRIVE" : "HYPERDRIVE"]
    );
    await client.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
       VALUES ($1, 'PKR', 7, 50000)
       ON CONFLICT (org_id) DO NOTHING`,
      [targetOrgId]
    );

    const existingStaging = await client.query(
      `SELECT 1 FROM staging.flat_sales WHERE org_id = $1 LIMIT 1`,
      [targetOrgId]
    );
    if (existingStaging.rowCount === 0) {
      for (const r of flatRows) {
        await client.query(
          `INSERT INTO staging.flat_sales (
             org_id, customer_name, customer_email, customer_city, product_name, category,
             quantity, unit_price, total_price, order_date, month, year
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            targetOrgId, r.customer_name, r.customer_email, r.customer_city, r.product_name, r.category,
            r.quantity, r.unit_price, r.total_price, r.order_date, r.month, r.year,
          ]
        );
      }
    }

    for (const c of customers) {
      await client.query(
        `INSERT INTO customers (org_id, id, name, email, city) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, id) DO NOTHING`,
        [targetOrgId, c.id, c.name, c.email, c.city]
      );
    }
    for (const cat of categories) {
      await client.query(
        `INSERT INTO categories (org_id, id, name, description) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, id) DO NOTHING`,
        [targetOrgId, cat.id, cat.name, cat.description]
      );
    }
    for (const p of products) {
      await client.query(
        `INSERT INTO products (org_id, id, name, category_id, current_price, unit, active) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (org_id, id) DO NOTHING`,
        [targetOrgId, p.id, p.name, p.category_id, p.current_price, p.unit, p.active]
      );
    }
    for (const o of orders) {
      await client.query(
        `INSERT INTO orders (org_id, id, user_id, customer_id, order_date, status, total_amount) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (org_id, id) DO NOTHING`,
        [targetOrgId, o.id, o.user_id, o.customer_id, o.order_date, o.status, o.total_amount]
      );
    }
    for (const oi of orderItems) {
      await client.query(
        `INSERT INTO order_items (org_id, id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (org_id, id) DO NOTHING`,
        [targetOrgId, oi.id, oi.order_id, oi.product_id, oi.quantity, oi.unit_price]
      );
    }

    await client.query("COMMIT");
    console.log(`Seeded "${targetOrgId}" (${isDedicated ? "dedicated" : "shared"} tier) under FORCE RLS.`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
