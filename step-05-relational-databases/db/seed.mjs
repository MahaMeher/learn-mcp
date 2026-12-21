import { Client } from "pg";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEMO_ORG_ID = "00000000-0000-0000-0000-000000000001";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const stepRoot = path.resolve(__dirname, "..");

function loadDatabaseUrl() {
  if (process.env.DATABASE_URL?.trim()) {
    return process.env.DATABASE_URL.trim();
  }
  const devVarsPath = path.join(stepRoot, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf-8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const match = /^DATABASE_URL\s*=\s*(.+)$/.exec(trimmed);
      if (match) {
        return match[1].trim().replace(/^["']|["']$/g, "");
      }
    }
  }
  return "";
}

const targetOrgId = process.argv[2]?.trim() || process.env.TARGET_ORG_ID?.trim() || "";
if (!targetOrgId) {
  console.error("Usage: npm run seed -- <your-org-id>");
  console.error(
    "Tip: Check your organizationId in D1 (`npx wrangler d1 execute learn-mcp-step-05-auth --remote --command \"SELECT organizationId, userId, role FROM member\"`)."
  );
  process.exit(1);
}

const connectionString = loadDatabaseUrl();
if (!connectionString || connectionString.includes("user:password@localhost")) {
  console.error(
    "Missing real DATABASE_URL. Set DATABASE_URL in your environment or step-05-relational-databases/.dev.vars."
  );
  process.exit(1);
}

async function main() {
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err.message);
  });

  await client.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `
      INSERT INTO staging.flat_sales (
        org_id, customer_name, customer_email, customer_city,
        product_name, category, quantity, unit_price, total_price,
        order_date, month, year
      )
      SELECT
        $2, customer_name, customer_email, customer_city,
        product_name, category, quantity, unit_price, total_price,
        order_date, month, year
      FROM staging.flat_sales
      WHERE org_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM staging.flat_sales existing WHERE existing.org_id = $2
        )
      `,
      [DEMO_ORG_ID, targetOrgId]
    );

    await client.query(
      `
      INSERT INTO customers (org_id, id, name, email, city)
      SELECT $2, id, name, email, city
      FROM customers
      WHERE org_id = $1
      ON CONFLICT (org_id, id) DO NOTHING
      `,
      [DEMO_ORG_ID, targetOrgId]
    );

    await client.query(
      `
      INSERT INTO categories (org_id, id, name, description)
      SELECT $2, id, name, description
      FROM categories
      WHERE org_id = $1
      ON CONFLICT (org_id, id) DO NOTHING
      `,
      [DEMO_ORG_ID, targetOrgId]
    );

    await client.query(
      `
      INSERT INTO products (org_id, id, name, category_id, current_price, unit, active)
      SELECT $2, id, name, category_id, current_price, unit, active
      FROM products
      WHERE org_id = $1
      ON CONFLICT (org_id, id) DO NOTHING
      `,
      [DEMO_ORG_ID, targetOrgId]
    );

    await client.query(
      `
      INSERT INTO orders (org_id, id, user_id, customer_id, order_date, status, total_amount)
      SELECT $2, id, user_id, customer_id, order_date, status, total_amount
      FROM orders
      WHERE org_id = $1
      ON CONFLICT (org_id, id) DO NOTHING
      `,
      [DEMO_ORG_ID, targetOrgId]
    );

    await client.query(
      `
      INSERT INTO order_items (org_id, id, order_id, product_id, quantity, unit_price)
      SELECT $2, id, order_id, product_id, quantity, unit_price
      FROM order_items
      WHERE org_id = $1
      ON CONFLICT (org_id, id) DO NOTHING
      `,
      [DEMO_ORG_ID, targetOrgId]
    );

    await client.query("COMMIT");
    console.log(`Seeded Stockroom sample sales data into org "${targetOrgId}".`);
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
