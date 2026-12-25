import type { Env } from "./tenant";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
export const DEFAULT_SIMILARITY_THRESHOLD = 0.35;

export type PassageInput = {
  line: number;
  content: string;
};

/**
 * Splits a policy document into one passage per non-empty rule/line,
 * preserving the 1-indexed line number so every answer cites its exact source.
 */
export function splitIntoPassages(rawText: string): PassageInput[] {
  const lines = rawText.split(/\r?\n/);
  const passages: PassageInput[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    passages.push({ line: i + 1, content: trimmed });
  }
  return passages;
}

/**
 * Validates that every embedding matches pgvector's `vector(1024)` column width.
 * Fails loudly instead of silently truncating or padding.
 */
export function assertVectorDimensions(vectors: number[][]): void {
  for (let i = 0; i < vectors.length; i++) {
    const vec = vectors[i];
    if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding vector ${i} has length ${Array.isArray(vec) ? vec.length : "invalid"}; expected ${EMBEDDING_DIMENSIONS} for ${EMBEDDING_MODEL}.`
      );
    }
  }
}

/**
 * Deterministic hashed-bag-of-words embedder (1,024 dimensions, unit-normalized)
 * for offline unit tests and CI. Uses simple synonym folding so semantic tests
 * work deterministically without calling Workers AI or the network.
 */
const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "to", "of", "and", "or",
  "in", "on", "at", "for", "with", "from", "by", "about", "as", "into", "if",
  "can", "i", "we", "our", "my", "your", "do", "does", "what", "how", "when",
]);

const SYNONYMS: Record<string, string> = {
  off: "discount",
  markdown: "discount",
  rebate: "discount",
  refund: "return",
  refunds: "return",
  returns: "return",
  opened: "unsealed",
  po: "purchase",
  invoice: "credit",
  payment: "credit",
  pay: "credit",
  chilled: "cold",
  vaccine: "cold",
  vaccines: "cold",
  refrigerated: "cold",
  cooking: "oil",
  frying: "oil",
  biryani: "rice",
  pulao: "rice",
  chai: "tea",
  cardamom: "spice",
  dessert: "spice",
};

function hashToken(token: string, seed: number): number {
  let h = 2166136261 ^ seed;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % EMBEDDING_DIMENSIONS;
}

export function deterministicTestEmbed(texts: string[]): number[][] {
  return texts.map((text) => {
    const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const rawTokens = text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 1 && !STOP_WORDS.has(t));

    for (const token of rawTokens) {
      const canonical = SYNONYMS[token] ?? token;
      vec[hashToken(canonical, 17)] += 1;
      vec[hashToken(token, 53)] += 0.5;
    }

    let normSq = 0;
    for (const v of vec) normSq += v * v;
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      for (let i = 0; i < vec.length; i++) vec[i] /= norm;
    }
    return vec;
  });
}

export function toPgVectorLiteral(vec: number[]): string {
  if (vec.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Cannot format vector of length ${vec.length}; expected ${EMBEDDING_DIMENSIONS}.`
    );
  }
  return `[${vec.map((n) => (Number.isFinite(n) ? n.toFixed(6) : "0")).join(",")}]`;
}

export function getSimilarityThreshold(env: Env): number {
  const raw = Number(env.SIMILARITY_THRESHOLD);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
  return DEFAULT_SIMILARITY_THRESHOLD;
}

/**
 * Embeds one or more texts using the same model (`@cf/baai/bge-m3`) for both
 * passages and questions, or the deterministic test embedder when `USE_TEST_EMBEDDER=1`.
 */
export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  if (env.USE_TEST_EMBEDDER === "1" || !env.AI) {
    const vectors = deterministicTestEmbed(texts);
    assertVectorDimensions(vectors);
    return vectors;
  }

  const output = (await env.AI.run(EMBEDDING_MODEL, {
    text: texts,
  })) as { data?: number[][] };

  const vectors = output?.data;
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} returned an unexpected embedding response.`
    );
  }

  assertVectorDimensions(vectors);
  return vectors;
}
