import { Client } from "pg";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;
const DEMO_ORG_A = "00000000-0000-0000-0000-000000000001";
const DEMO_ORG_B = "00000000-0000-0000-0000-000000000002";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const stepRoot = path.resolve(__dirname, "..");

function readDevVars() {
  const vars = {};
  const devVarsPath = path.join(stepRoot, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return vars;
  for (const line of fs.readFileSync(devVarsPath, "utf-8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Z0-9_]+)\s*=\s*(.+)$/.exec(trimmed);
    if (match) vars[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
  }
  return vars;
}

const fileVars = readDevVars();
const getVar = (name) => process.env[name]?.trim() || fileVars[name]?.trim() || "";

const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "to", "of", "and", "or",
  "in", "on", "at", "for", "with", "from", "by", "about", "as", "into", "if",
  "can", "i", "we", "our", "my", "your", "do", "does", "what", "how", "when",
]);
const SYNONYMS = {
  off: "discount", markdown: "discount", rebate: "discount",
  refund: "return", refunds: "return", returns: "return",
  opened: "unsealed", po: "purchase", invoice: "credit",
  payment: "credit", pay: "credit", chilled: "cold",
  vaccine: "cold", vaccines: "cold", refrigerated: "cold",
  cooking: "oil", frying: "oil", biryani: "rice", pulao: "rice",
  chai: "tea", cardamom: "spice", dessert: "spice",
};

function hashToken(token, seed) {
  let h = 2166136261 ^ seed;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % EMBEDDING_DIMENSIONS;
}

function deterministicTestEmbed(texts) {
  return texts.map((text) => {
    const vec = new Array(EMBEDDING_DIMENSIONS).fill(0);
    const tokens = text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
    for (const t of tokens) {
      vec[hashToken(SYNONYMS[t] ?? t, 17)] += 1;
      vec[hashToken(t, 53)] += 0.5;
    }
    const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
    return norm > 0 ? vec.map((v) => v / norm) : vec;
  });
}

function splitIntoPassages(rawText) {
  const lines = rawText.split(/\r?\n/);
  const passages = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    passages.push({ line: i + 1, content: trimmed });
  }
  return passages;
}

async function embedTexts(texts) {
  const accountId = getVar("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = getVar("WORKERS_AI_API_TOKEN");
  const useTest = getVar("USE_TEST_EMBEDDER") === "1" || !accountId || !apiToken;

  if (useTest) {
    console.log("Using deterministic test embedder (1,024 dims).");
    return deterministicTestEmbed(texts);
  }

  console.log(`Calling Workers AI ${EMBEDDING_MODEL} for ${texts.length} passage(s)...`);
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    }
  );
  if (!res.ok) {
    throw new Error(`Workers AI API error (${res.status}): ${await res.text()}`);
  }
  const json = await res.json();
  const vectors = json?.result?.data;
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error("Unexpected Workers AI embedding response shape.");
  }
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Vector dimension mismatch: expected ${EMBEDDING_DIMENSIONS}.`);
    }
  }
  return vectors;
}

const toPgVector = (vec) => `[${vec.map((n) => n.toFixed(6)).join(",")}]`;

async function loadPolicy(client, orgId, documentId, title, filePath) {
  const raw = fs.readFileSync(filePath, "utf-8");
  const passages = splitIntoPassages(raw);
  const vectors = await embedTexts(passages.map((p) => p.content));

  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  await client.query(
    `INSERT INTO policy_documents (org_id, document_id, title, version, created_by, updated_at)
     VALUES ($1, $2, $3, 1, 'seed', now())
     ON CONFLICT (org_id, document_id) DO UPDATE SET
       title = EXCLUDED.title,
       version = policy_documents.version + 1,
       updated_at = now()`,
    [orgId, documentId, title]
  );
  await client.query(
    `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`,
    [orgId, documentId]
  );
  for (let i = 0; i < passages.length; i++) {
    const p = passages[i];
    await client.query(
      `INSERT INTO policy_passages (org_id, id, document_id, line, content, embedding)
       VALUES ($1, $2, $3, $4, $5, $6::vector)`,
      [orgId, `${documentId}-L${p.line}`, documentId, p.line, p.content, toPgVector(vectors[i])]
    );
  }
  await client.query("COMMIT");
  console.log(`Loaded ${passages.length} passages for org=${orgId} doc=${documentId}.`);
}

async function embedProducts(client, orgId) {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const res = await client.query(
    `SELECT id, name, description FROM products WHERE org_id = $1 AND description IS NOT NULL`,
    [orgId]
  );
  if (res.rows.length > 0) {
    const vectors = await embedTexts(res.rows.map((r) => `${r.name}: ${r.description}`));
    for (let i = 0; i < res.rows.length; i++) {
      await client.query(
        `UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND id = $2`,
        [orgId, res.rows[i].id, toPgVector(vectors[i])]
      );
    }
    console.log(`Embedded ${res.rows.length} product description(s) for org=${orgId}.`);
  }
  await client.query("COMMIT");
}

async function main() {
  const connectionString = getVar("DATABASE_URL");
  if (!connectionString || connectionString.includes("user:password@localhost")) {
    console.error("Missing real DATABASE_URL in environment or .dev.vars.");
    process.exit(1);
  }

  const targetOrgArg = process.argv[2]?.trim();
  const client = new Client({ connectionString });
  client.on("error", (err) => console.error("Postgres error:", err.message));
  await client.connect();
  try {
    if (targetOrgArg) {
      await loadPolicy(
        client,
        targetOrgArg,
        "sales-policy.md",
        "Sales Policy",
        path.join(stepRoot, "policies", "company-a-sales.md")
      );
      await embedProducts(client, targetOrgArg);
    } else {
      await loadPolicy(
        client,
        DEMO_ORG_A,
        "company-a-sales.md",
        "Company A Sales Policy",
        path.join(stepRoot, "policies", "company-a-sales.md")
      );
      await loadPolicy(
        client,
        DEMO_ORG_B,
        "company-b-sales.md",
        "Company B Sales Policy",
        path.join(stepRoot, "policies", "company-b-sales.md")
      );
      await embedProducts(client, DEMO_ORG_A);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("Embed script failed:", err.message);
  process.exit(1);
});
