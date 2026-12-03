import type { PassengerKnowledgeCandidate } from "./passenger-knowledge.types";

/**
 * DB-free Chinese-aware lexical/alias search baseline (SD §4 step 3:
 * "中文專有名詞/地址另保留 exact alias matching" plus PostgreSQL
 * full-text/lexical as the measured starting point before any vector
 * service). This is the production ranking logic -- the repository (DB
 * layer, V0145 `idx_passenger_knowledge_chunk_body_trgm`) only narrows
 * candidate rows; it never re-implements or bypasses this scoring.
 *
 * Standard `simple`-config tsvector tokenization splits on whitespace/
 * punctuation, which gives one token per unsegmented CJK run (no Chinese
 * word boundaries) and so cannot usefully rank partial term overlap.
 * Character bigram (2-gram) shingling sidesteps that without a segmenter
 * dependency, the same principle `pg_trgm` applies at the SQL layer.
 */

export const LEXICAL_MIN_SCORE = 0.2;

export type PassengerKnowledgeMatchType = "alias_exact" | "lexical";

export interface PassengerKnowledgeLexicalHit {
  readonly candidate: PassengerKnowledgeCandidate;
  readonly score: number;
  readonly matchedTerms: readonly string[];
  readonly matchType: PassengerKnowledgeMatchType;
}

function normalize(text: string): string {
  return text.trim().toLowerCase();
}

function charBigrams(text: string): string[] {
  const chars = Array.from(text.replace(/\s+/g, ""));
  if (chars.length === 0) {
    return [];
  }
  if (chars.length === 1) {
    return [chars[0]!];
  }
  const grams: string[] = [];
  for (let i = 0; i < chars.length - 1; i++) {
    grams.push(chars[i]! + chars[i + 1]!);
  }
  return grams;
}

/**
 * Normalizes `query` the same way {@link searchCandidatesLexical} does,
 * exported so the repository's SQL-side candidate bound (UV-RAG-001 review
 * round 2) can use the identical substring-containment form for its exact-
 * alias predicate instead of re-deriving it.
 */
export function normalizeLexicalQuery(query: string): string {
  return normalize(query);
}

/**
 * The exact character bigrams {@link searchCandidatesLexical} would try to
 * match against a candidate's `heading`+`body`. The repository passes this
 * array into its SQL bound so the DB-side pre-filter is a provable superset
 * of what this module could ever score above zero for -- every row dropped
 * at the SQL layer is one `lexicalOverlapScore` would also find zero shared
 * grams for, so no in-scope match (and therefore no authoritative source
 * conflict) is ever silently lost to that bound.
 */
export function lexicalQueryBigrams(query: string): string[] {
  return charBigrams(normalize(query));
}

function findExactAliasMatch(
  candidate: PassengerKnowledgeCandidate,
  normalizedQuery: string,
): string | undefined {
  return candidate.chunk.aliases.find((alias) => {
    const normalizedAlias = normalize(alias);
    return (
      normalizedAlias.length > 0 &&
      (normalizedAlias === normalizedQuery || normalizedQuery.includes(normalizedAlias))
    );
  });
}

function lexicalOverlapScore(
  queryGrams: ReadonlySet<string>,
  candidate: PassengerKnowledgeCandidate,
): { score: number; matchedTerms: string[] } | undefined {
  const text = normalize(`${candidate.chunk.heading ?? ""} ${candidate.chunk.body}`);
  const textGrams = new Set(charBigrams(text));
  if (queryGrams.size === 0 || textGrams.size === 0) {
    return undefined;
  }

  const matchedTerms: string[] = [];
  for (const gram of queryGrams) {
    if (textGrams.has(gram)) {
      matchedTerms.push(gram);
    }
  }

  if (matchedTerms.length === 0) {
    return undefined;
  }

  return { score: matchedTerms.length / queryGrams.size, matchedTerms };
}

export interface PassengerKnowledgeLexicalSearchOptions {
  readonly limit?: number;
  readonly minScore?: number;
}

/**
 * Ranks already scope-filtered candidates against `query`. Exact alias
 * matches always outrank lexical overlap (score 1, matchType
 * "alias_exact"); everything else is scored by bigram overlap and dropped
 * below `minScore` (default {@link LEXICAL_MIN_SCORE}).
 */
export function searchCandidatesLexical(
  query: string,
  candidates: readonly PassengerKnowledgeCandidate[],
  options: PassengerKnowledgeLexicalSearchOptions = {},
): PassengerKnowledgeLexicalHit[] {
  const normalizedQuery = normalize(query);
  if (normalizedQuery.length === 0) {
    return [];
  }

  const minScore = options.minScore ?? LEXICAL_MIN_SCORE;
  const queryGrams = new Set(charBigrams(normalizedQuery));

  const hits: PassengerKnowledgeLexicalHit[] = [];
  for (const candidate of candidates) {
    const aliasMatch = findExactAliasMatch(candidate, normalizedQuery);
    if (aliasMatch !== undefined) {
      hits.push({
        candidate,
        score: 1,
        matchedTerms: [aliasMatch],
        matchType: "alias_exact",
      });
      continue;
    }

    const overlap = lexicalOverlapScore(queryGrams, candidate);
    if (overlap !== undefined && overlap.score >= minScore) {
      hits.push({
        candidate,
        score: overlap.score,
        matchedTerms: overlap.matchedTerms,
        matchType: "lexical",
      });
    }
  }

  // Review round 2 fix: break score ties by matchType so an exact alias hit
  // deterministically outranks a same-scoring lexical hit regardless of
  // input array order. Only `alias_exact` (hard-coded score 1) and a
  // perfect-overlap `lexical` hit can tie at score 1 -- without this,
  // Array.prototype.sort's stability would let whichever candidate appeared
  // first in the input decide the winner.
  hits.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (a.matchType === b.matchType) {
      return 0;
    }
    return a.matchType === "alias_exact" ? -1 : 1;
  });

  return options.limit !== undefined ? hits.slice(0, options.limit) : hits;
}
