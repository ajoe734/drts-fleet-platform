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

  hits.sort((a, b) => b.score - a.score);

  return options.limit !== undefined ? hits.slice(0, options.limit) : hits;
}
