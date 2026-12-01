import { Injectable } from "@nestjs/common";

import { filterCandidatesInScope } from "./passenger-knowledge-scope-filter";
import {
  searchCandidatesLexical,
  type PassengerKnowledgeLexicalHit,
} from "./passenger-knowledge-lexical-search";
import { PassengerKnowledgeRepository } from "./passenger-knowledge.repository";
import type {
  PassengerKnowledgeCandidate,
  PassengerKnowledgeEvidence,
  PassengerKnowledgeRetrievalResult,
  PassengerKnowledgeScopeContext,
} from "./passenger-knowledge.types";

/** SD §4 step 5: how many ranked chunks to hand to the model as evidence. */
export const PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT = 5;

/**
 * SD §4 step 4: if a second, independently-approved document scores within
 * this margin of the top hit for the same in-scope query, the retrieval
 * authors a KNOWLEDGE_CONFLICT instead of silently preferring one -- two
 * approved sources this close for the same resolved scope is itself the
 * governance failure the conflict status exists to surface, since this
 * baseline has no semantic contradiction detector.
 */
export const PASSENGER_KNOWLEDGE_CONFLICT_SCORE_MARGIN = 0.15;

function toEvidence(hit: PassengerKnowledgeLexicalHit): PassengerKnowledgeEvidence {
  const { candidate } = hit;
  return {
    documentId: candidate.document.documentId,
    version: candidate.document.version,
    chunkId: candidate.chunk.chunkId,
    sourceHash: candidate.document.sourceHash,
    effectiveFrom: candidate.document.effectiveFrom,
    effectiveTo: candidate.document.effectiveTo,
    text: candidate.chunk.body,
    matchedTerms: hit.matchedTerms,
    score: hit.score,
  };
}

/**
 * Review F2 fix: once a set of conflicting (documentId, version) sources is
 * known, every one of them must keep at least one evidence slot before the
 * remaining budget is filled by score -- otherwise several equally-scoring
 * chunks from one source can crowd a conflicting source's only chunk out of
 * `PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT` entirely. `hits` is already sorted by
 * score desc, so each source's first (best) hit is reserved in score order,
 * then every remaining hit (duplicates of an already-reserved source) fills
 * out the rest of the budget in the same score order.
 */
function buildConflictEvidence(
  hits: readonly PassengerKnowledgeLexicalHit[],
  conflictingDocumentIds: ReadonlySet<string>,
): PassengerKnowledgeEvidence[] {
  const relevant = hits.filter((hit) =>
    conflictingDocumentIds.has(hit.candidate.document.documentId),
  );

  const seenSourceKeys = new Set<string>();
  const reserved: PassengerKnowledgeLexicalHit[] = [];
  const rest: PassengerKnowledgeLexicalHit[] = [];
  for (const hit of relevant) {
    const sourceKey = `${hit.candidate.document.documentId}:${hit.candidate.document.version}`;
    if (seenSourceKeys.has(sourceKey)) {
      rest.push(hit);
    } else {
      seenSourceKeys.add(sourceKey);
      reserved.push(hit);
    }
  }

  return [...reserved, ...rest]
    .slice(0, PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT)
    .map(toEvidence);
}

/**
 * Pure retrieval pipeline (SD §4 steps 2-7) over a candidate set that is
 * already fetched from the repository. Exported standalone so unit tests
 * exercise the exact function the service below calls, with no Postgres.
 */
export function retrievePassengerKnowledge(
  query: string,
  candidates: readonly PassengerKnowledgeCandidate[],
  scope: PassengerKnowledgeScopeContext,
): PassengerKnowledgeRetrievalResult {
  const inScope = filterCandidatesInScope(candidates, scope);
  if (inScope.length === 0) {
    return { status: "no_answer", reason: "no_candidates_in_scope" };
  }

  const hits = searchCandidatesLexical(query, inScope);
  if (hits.length === 0) {
    return { status: "no_answer", reason: "no_lexical_match" };
  }

  const topHit = hits[0]!;
  const topDocumentId = topHit.candidate.document.documentId;
  const conflictingDocumentIds = new Set<string>();

  // Review F1 fix: governance allows more than one version of the same
  // document to be independently approved and simultaneously effective
  // (approving v2 does not retire v1 -- see V0145's append-only audit
  // model). If the top document's own matching chunks span more than one
  // version, that is itself an opposing-current-versions conflict and must
  // never be reported grounded, regardless of score margin.
  const topDocumentVersions = new Set(
    hits
      .filter((hit) => hit.candidate.document.documentId === topDocumentId)
      .map((hit) => hit.candidate.document.version),
  );
  if (topDocumentVersions.size > 1) {
    conflictingDocumentIds.add(topDocumentId);
  }

  for (const hit of hits) {
    const documentId = hit.candidate.document.documentId;
    if (
      documentId !== topDocumentId &&
      topHit.score - hit.score <= PASSENGER_KNOWLEDGE_CONFLICT_SCORE_MARGIN
    ) {
      conflictingDocumentIds.add(documentId);
    }
  }

  if (conflictingDocumentIds.size > 0) {
    conflictingDocumentIds.add(topDocumentId);
    const evidence = buildConflictEvidence(hits, conflictingDocumentIds);
    return {
      status: "conflict",
      conflictingDocumentIds: Array.from(conflictingDocumentIds),
      evidence,
    };
  }

  const evidence = hits.slice(0, PASSENGER_KNOWLEDGE_EVIDENCE_LIMIT).map(toEvidence);
  return { status: "grounded", evidence };
}

/**
 * Nest-wired entry point: resolves scoped, query-bounded candidates from
 * the repository (DB-backed, V0145 schema) and delegates ranking/decision-
 * making to {@link retrievePassengerKnowledge}. The no_answer-reason
 * disambiguation above is exercised by this task's unit tests against a
 * stub repository (no Postgres); `findApprovedCandidates`/
 * `hasApprovedCandidatesInScope` themselves need a live Postgres
 * connection, which this VM does not run -- that SQL is verified by
 * authorized hosted CI per the task's required_acceptance.
 */
@Injectable()
export class PassengerKnowledgeRetrievalService {
  constructor(private readonly repository: PassengerKnowledgeRepository) {}

  async search(
    query: string,
    scope: PassengerKnowledgeScopeContext,
  ): Promise<PassengerKnowledgeRetrievalResult> {
    const candidates = await this.repository.findApprovedCandidates(scope, query);

    // Review round 2 fix: `candidates` is now query-bounded (see the
    // repository doc comment), so an empty result here no longer means "no
    // in-scope candidates" -- it can equally mean "in-scope candidates
    // exist but none match the query". Disambiguate with the cheap,
    // scope-only existence probe only on this empty path, so the
    // no_candidates_in_scope vs no_lexical_match distinction this task's
    // acceptance requires stays correct for the production entry point.
    if (candidates.length === 0) {
      const anyInScope = await this.repository.hasApprovedCandidatesInScope(scope);
      return anyInScope
        ? { status: "no_answer", reason: "no_lexical_match" }
        : { status: "no_answer", reason: "no_candidates_in_scope" };
    }

    return retrievePassengerKnowledge(query, candidates, scope);
  }
}
