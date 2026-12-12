import { createHash } from "node:crypto";

const DEFAULT_CHUNK_SIZE = 800;
const DEFAULT_CHUNK_OVERLAP = 120;

function normalizeWhitespace(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\t/g, " ").replace(/[ \u00a0]+/g, " ").trim();
}

export function hashKnowledgeContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function estimateTokens(text: string): number {
  // rough: CJK ~1 token/char, latin ~1 token/4 chars
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  const rest = Math.max(0, text.length - cjk);
  return cjk + Math.ceil(rest / 4);
}

export function chunkKnowledgeText(
  content: string,
  options?: { size?: number; overlap?: number },
): Array<{ chunkIndex: number; content: string; tokenEstimate: number; searchText: string }> {
  const size = options?.size ?? DEFAULT_CHUNK_SIZE;
  const overlap = options?.overlap ?? DEFAULT_CHUNK_OVERLAP;
  const text = normalizeWhitespace(content);
  if (!text) return [];

  const chunks: Array<{
    chunkIndex: number;
    content: string;
    tokenEstimate: number;
    searchText: string;
  }> = [];

  // Prefer splitting on paragraph boundaries when possible
  const paragraphs = text.split(/\n{2,}/);
  let buffer = "";
  let index = 0;

  const flush = (piece: string) => {
    const body = piece.trim();
    if (!body) return;
    if (body.length <= size) {
      chunks.push({
        chunkIndex: index++,
        content: body,
        tokenEstimate: estimateTokens(body),
        searchText: body.toLowerCase(),
      });
      return;
    }
    const points = Array.from(body);
    let start = 0;
    while (start < points.length) {
      const end = Math.min(points.length, start + Math.max(1, size));
      const slice = points.slice(start, end).join("").trim();
      if (slice) {
        chunks.push({
          chunkIndex: index++,
          content: slice,
          tokenEstimate: estimateTokens(slice),
          searchText: slice.toLowerCase(),
        });
      }
      if (end >= points.length) break;
      start = Math.max(start + 1, end - Math.max(0, overlap));
    }
  };

  for (const para of paragraphs) {
    const candidate = buffer ? `${buffer}\n\n${para}` : para;
    if (candidate.length <= size) {
      buffer = candidate;
      continue;
    }
    if (buffer) flush(buffer);
    buffer = para;
  }
  if (buffer) flush(buffer);

  return chunks;
}

/** Words every English question shares: matching one says nothing about what a document is about. */
const QUERY_STOPWORDS = new Set([
  "the", "is", "are", "was", "to", "of", "in", "on", "at", "an", "and", "or", "for", "how", "do", "does", "did", "what",
  "why", "when", "where", "which", "who", "my", "me", "we", "our", "you", "your", "it", "its", "be", "as", "with", "this",
  "that", "can", "could", "should", "would", "will", "please", "from", "by", "if", "not", "no", "so", "about", "there",
]);
/** The same for Chinese: bigrams of question words and particles ("\u600e\u4e48", "\u4ec0\u4e48", "\u4e00\u4e0b"). */
const CJK_STOP_BIGRAMS = new Set([
  "\u600e\u4e48", "\u4ec0\u4e48", "\u5982\u4f55", "\u4e3a\u4ec0", "\u4e3a\u4f55", "\u54ea\u4e2a", "\u54ea\u4e9b", "\u662f\u5426", "\u53ef\u4ee5", "\u80fd\u5426", "\u4e00\u4e0b", "\u4e00\u4e2a", "\u8fd9\u4e2a", "\u90a3\u4e2a", "\u6211\u4eec", "\u4f60\u4eec",
  "\u8bf7\u95ee", "\u5e2e\u6211", "\u9700\u8981", "\u5e94\u8be5", "\u6709\u6ca1", "\u6ca1\u6709", "\u4e48\u529e", "\u4e48\u6837", "\u5417\u7684", "\u7684\u662f", "\u4e86\u5417",
]);

export function tokenizeQuery(query: string): string[] {
  const normalized = query.toLowerCase().trim();
  if (!normalized) return [];
  // Keep CJK bigrams + latin words
  const tokens = new Set<string>();
  for (const word of normalized.split(/[^a-z0-9_\u3400-\u9fff]+/i)) {
    const w = word.trim();
    // A whole CJK run is only a token when it is short: a long one is covered by its bigrams below.
    if (/[\u3400-\u9fff]/.test(w) && w.length > 4) continue;
    if (w.length >= 2 && !QUERY_STOPWORDS.has(w) && !CJK_STOP_BIGRAMS.has(w)) tokens.add(w);
  }
  // CJK bigrams from continuous runs
  const cjkRuns = normalized.match(/[\u3400-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      const bigram = run.slice(i, i + 2);
      if (!CJK_STOP_BIGRAMS.has(bigram)) tokens.add(bigram);
    }
  }
  return Array.from(tokens).slice(0, 24);
}

/** What an excerpt must reach before it is returned: a score, and a share of the question's terms. */
export type KnowledgeRelevance = { minScore: number; minCoverage: number };
/** An explicit search (the page's dry run, the model's search_knowledge call): loose, the caller asked. */
export const SEARCH_RELEVANCE: KnowledgeRelevance = { minScore: 3, minCoverage: 0.25 };
/**
 * Automatic retrieval, injected in front of every question: strict. It used to inject any chunk that shared one
 * two-character term with the question ("怎么", "is"), so unrelated questions carried unrelated runbooks.
 */
export const AUTOMATIC_RELEVANCE: KnowledgeRelevance = { minScore: 6, minCoverage: 0.5 };

/**
 * Whether a chunk answers the question well enough: the whole question appears in it, or enough of its distinct
 * terms do (at least `minCoverage` of them, and never a single short term on its own when there are several).
 */
export function isRelevantKnowledgeMatch(
  searchText: string,
  query: string,
  tokens: readonly string[],
  relevance: KnowledgeRelevance = SEARCH_RELEVANCE,
): boolean {
  const q = query.toLowerCase().trim();
  if (!q || !searchText) return false;
  if (q.length >= 4 && searchText.includes(q)) return true;
  const terms = tokens.filter(Boolean);
  if (terms.length === 0) return searchText.includes(q);
  const matched = terms.filter((term) => searchText.includes(term));
  if (matched.length === 0) return false;
  if (scoreChunkAgainstQuery(searchText, query, [...terms]) < relevance.minScore) return false;
  const needed = Math.max(1, Math.ceil(terms.length * relevance.minCoverage));
  if (matched.length < needed) return false;
  // One short term out of several is a coincidence, not a match.
  if (terms.length >= 3 && matched.length === 1 && matched[0]!.length < 4) return false;
  return true;
}

export function scoreChunkAgainstQuery(searchText: string, query: string, tokens: string[]): number {
  const q = query.toLowerCase().trim();
  if (!q || !searchText) return 0;
  let score = 0;
  if (searchText.includes(q)) score += 12;
  for (const token of tokens) {
    if (!token) continue;
    if (searchText.includes(token)) {
      score += token.length >= 4 ? 3 : 2;
      // density bonus
      let idx = 0;
      let hits = 0;
      while (hits < 5) {
        const found = searchText.indexOf(token, idx);
        if (found < 0) break;
        hits += 1;
        idx = found + token.length;
      }
      score += Math.max(0, hits - 1);
    }
  }
  return score;
}
