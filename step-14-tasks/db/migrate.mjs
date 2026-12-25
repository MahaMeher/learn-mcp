import { Pool } from "pg";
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

const fileVars = readDevVars();
const runAll = process.argv.includes("--all");

function getVar(name) {
  return process.env[name]?.trim() || fileVars[name]?.trim() || "";
}

const targets = [];
const sharedUrl = getVar("DATABASE_URL");
if (sharedUrl && !sharedUrl.includes("user:password@localhost")) {
  targets.push({ label: "shared", connectionString: sharedUrl });
}

if (runAll) {
  const enterpriseUrl = getVar("ENTERPRISE_DATABASE_URL");
  if (enterpriseUrl && !enterpriseUrl.includes("user:password@localhost")) {
    targets.push({ label: "dedicated-enterprise", connectionString: enterpriseUrl });
  }
}

if (targets.length === 0) {
  console.error(
    "No real DATABASE_URL found. Set DATABASE_URL (and optionally ENTERPRISE_DATABASE_URL for --all) in environment or step-07-multi-tenancy/.dev.vars."
  );
  process.exit(1);
}

const migrationDir = path.resolve(__dirname, "migrations");

async function migrateDatabase(target) {
  console.log(`\n=== Migrating [${target.label}] database ===`);
  const pool = new Pool({ connectionString: target.connectionString });
  pool.on("error", (err) => console.error(`[${target.label}] pool error:`, err.message));

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ran_migrations (
        migration_name VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const { rows } = await pool.query("SELECT migration_name FROM ran_migrations");
    const applied = new Set(rows.map((r) => r.migration_name));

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

      console.log(`Applying: ${migrationName}...`);
      const sql = fs.readFileSync(path.join(migrationDir, file), "utf-8");
      const client = await pool.connect();
      client.on("error", (err) => console.error(`[${target.label}] client error:`, err.message));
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
        throw new Error(`[${target.label}] failed on ${migrationName}: ${err.message}`);
      } finally {
        client.release();
      }
    }

    const roleRes = await pool.query(
      `SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_app'`
    );
    if (roleRes.rows.length === 0 || roleRes.rows[0].rolbypassrls !== false) {
      throw new Error(`[${target.label}] SECURITY CHECK FAILED: stockroom_app missing or rolbypassrls = true`);
    }
    console.log(`[${target.label}] Verified: stockroom_app has rolbypassrls = false.`);
  } finally {
    await pool.end();
  }
}

async function main() {
  for (const target of targets) {
    await migrateDatabase(target);
  }
  console.log(`\nCompleted migrations across ${targets.length} database(s).`);
}

main().catch((err) => {
  console.error("Migration failed:", err.message);
  process.exit(1);
});
