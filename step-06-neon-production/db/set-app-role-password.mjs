import { Client } from "pg";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const ownerUrl = loadDatabaseUrl();
if (!ownerUrl || ownerUrl.includes("user:password@localhost")) {
  console.error(
    "Missing owner DATABASE_URL. Set DATABASE_URL in environment or step-06-neon-production/.dev.vars first."
  );
  process.exit(1);
}

const password =
  process.env.APP_DB_PASSWORD?.trim() ||
  crypto.randomBytes(24).toString("base64url");

async function main() {
  const client = new Client({ connectionString: ownerUrl });
  client.on("error", (err) => console.error("Postgres error:", err.message));
  await client.connect();
  try {
    // Postgres ALTER ROLE ... PASSWORD cannot use $1 bind parameters directly in DDL;
    // base64url contains only [A-Za-z0-9_-] so quoting with replace("'", "''") is safe.
    const safeLiteral = password.replace(/'/g, "''");
    await client.query(`ALTER ROLE stockroom_app WITH PASSWORD '${safeLiteral}'`);

    const roleCheck = await client.query(
      `SELECT rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_app'`
    );
    if (!roleCheck.rows[0] || roleCheck.rows[0].rolbypassrls) {
      throw new Error("Role stockroom_app is missing or has BYPASSRLS enabled!");
    }

    const parsed = new URL(ownerUrl);
    parsed.username = "stockroom_app";
    parsed.password = password;
    const appConnectionString = parsed.toString();

    console.log("Updated password for least-privilege role stockroom_app (rolbypassrls = false).");
    console.log("");
    console.log("Use this connection string for Hyperdrive and .dev.vars (APP_DATABASE_URL / CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE):");
    console.log(appConnectionString);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("Failed to set stockroom_app password:", err);
  process.exit(1);
});
