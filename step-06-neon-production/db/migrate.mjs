import { Pool } from "pg";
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

const connectionString = loadDatabaseUrl();
if (!connectionString || connectionString.includes("user:password@localhost")) {
  console.error(
    "Missing owner DATABASE_URL. Set DATABASE_URL in your environment or step-06-neon-production/.dev.vars."
  );
  process.exit(1);
}

const migrationDir = path.resolve(__dirname, "migrations");
const pool = new Pool({ connectionString });
pool.on("error", (err) => {
  console.error("Postgres pool error:", err.message);
});

async function getAppliedMigrations() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ran_migrations (
      migration_name VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  const { rows } = await pool.query("SELECT migration_name FROM ran_migrations");
  return new Set(rows.map((r) => r.migration_name));
}

async function main() {
  console.log("Step 06: Running Neon Postgres migrations (owner role)...");
  const applied = await getAppliedMigrations();
  const files = fs
    .readdirSync(migrationDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const migrationName = file.replace(/\.sql$/, "");
    if (applied.has(migrationName)) {
      console.log(`Skipping (already applied): ${migrationName}`);
      continue;
    }

    console.log(`Applying migration: ${migrationName}...`);
    const sql = fs.readFileSync(path.join(migrationDir, file), "utf-8");
    const client = await pool.connect();
    client.on("error", (err) => {
      console.error("Postgres client error:", err.message);
    });

    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
      await client.query(sql);
      await client.query(
        "INSERT INTO ran_migrations (migration_name) VALUES ($1) ON CONFLICT DO NOTHING",
        [migrationName]
      );
      await client.query("COMMIT");
      console.log(`Applied: ${migrationName}`);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error(`Failed to apply ${migrationName}:`, err);
      process.exitCode = 1;
      break;
    } finally {
      client.release();
    }
  }

  // Verify RLS and connector role post-conditions
  const roleRes = await pool.query(
    `SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_app'`
  );
  if (roleRes.rows.length === 0 || roleRes.rows[0].rolbypassrls !== false) {
    console.error("SECURITY CHECK FAILED: stockroom_app missing or has rolbypassrls = true!");
    process.exitCode = 1;
  } else {
    console.log("Verified: stockroom_app has rolbypassrls = false.");
  }

  await pool.end();
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
