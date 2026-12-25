import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EMBEDDING_DIMENSIONS = 1024;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const stepRoot = path.resolve(__dirname, "..");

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

function embed(text) {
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
}

function cosineSimilarity(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function loadPassages(documentId, filePath) {
  const lines = fs.readFileSync(filePath, "utf-8").split(/\r?\n/);
  const passages = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    passages.push({
      documentId,
      line: i + 1,
      content: trimmed,
      vector: embed(trimmed),
    });
  }
  return passages;
}

const config = JSON.parse(fs.readFileSync(path.join(__dirname, "retrieval.json"), "utf-8"));
const threshold = Number(process.env.SIMILARITY_THRESHOLD ?? config.threshold ?? 0.45);

const corpora = {
  "company-a": loadPassages(
    "company-a-sales.md",
    path.join(stepRoot, "policies", "company-a-sales.md")
  ),
  "company-b": loadPassages(
    "company-b-sales.md",
    path.join(stepRoot, "policies", "company-b-sales.md")
  ),
};

let answerableTotal = 0;
let hitTop3 = 0;
let abstainTotal = 0;
let correctAbstain = 0;

for (const item of config.questions) {
  const qVec = embed(item.question);
  const scored = corpora[item.company]
    .map((p) => ({
      ...p,
      similarity: cosineSimilarity(qVec, p.vector),
    }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);

  const topScore = scored[0]?.similarity ?? 0;
  const abstained = topScore < threshold;

  if (item.expected === "abstain") {
    abstainTotal++;
    const ok = abstained;
    if (ok) correctAbstain++;
    console.log(
      `${ok ? "PASS" : "FAIL"} [${item.company}] (abstain) top=${topScore.toFixed(3)} :: ${item.question}`
    );
  } else {
    answerableTotal++;
    const found =
      !abstained &&
      scored.some(
        (p) => p.documentId === item.expectedDocument && p.line === item.expectedLine
      );
    if (found) hitTop3++;
    console.log(
      `${found ? "PASS" : "FAIL"} [${item.company}] expected ${item.expectedDocument}:${item.expectedLine} top=${topScore.toFixed(3)} got=${scored[0]?.documentId}:${scored[0]?.line} :: ${item.question}`
    );
  }
}

console.log(
  `\nRetrieval summary (threshold=${threshold}): found-in-top-3 = ${hitTop3}/${answerableTotal}, abstentions = ${correctAbstain}/${abstainTotal}`
);

if (hitTop3 < answerableTotal || correctAbstain < abstainTotal) {
  process.exit(1);
}
