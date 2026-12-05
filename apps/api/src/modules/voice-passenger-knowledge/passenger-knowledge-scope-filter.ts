import {
  PASSENGER_KNOWLEDGE_VISIBILITY,
  type PassengerKnowledgeCandidate,
  type PassengerKnowledgeScopeContext,
} from "./passenger-knowledge.types";

/**
 * SD §4 step 2: metadata hard filter -- approved, passenger-visible,
 * within its effective window, and matching the trusted call-session
 * scope. Every reason a candidate is excluded here is deliberate and
 * fail-closed: an unrecognized/missing required field never widens access.
 *
 * `lineId`/`serviceAreaId`/`productCode` being `null` on the document is an
 * authored "applies to everything within tenantId" breadth; the scope
 * context's corresponding field being `null` is NOT treated as a wildcard
 * on the candidate side -- a document scoped to a specific line/area/
 * product only matches a session whose resolved scope names that same
 * value, never an unresolved one.
 */
export function isCandidateInScope(
  candidate: PassengerKnowledgeCandidate,
  scope: PassengerKnowledgeScopeContext,
): boolean {
  const { document } = candidate;

  if (document.visibility !== PASSENGER_KNOWLEDGE_VISIBILITY) {
    return false;
  }

  if (document.approvalStatus !== "approved") {
    return false;
  }

  if (!document.tenantId || document.tenantId !== scope.tenantId) {
    return false;
  }

  if (!document.language || document.language !== scope.language) {
    return false;
  }

  if (document.lineId !== null && document.lineId !== scope.lineId) {
    return false;
  }

  if (
    document.serviceAreaId !== null &&
    document.serviceAreaId !== scope.serviceAreaId
  ) {
    return false;
  }

  if (document.productCode !== null && document.productCode !== scope.productCode) {
    return false;
  }

  const effectiveFrom = new Date(document.effectiveFrom);
  if (Number.isNaN(effectiveFrom.getTime()) || scope.asOf < effectiveFrom) {
    return false;
  }

  if (document.effectiveTo !== null) {
    const effectiveTo = new Date(document.effectiveTo);
    if (Number.isNaN(effectiveTo.getTime()) || scope.asOf >= effectiveTo) {
      return false;
    }
  }

  return true;
}

export function filterCandidatesInScope(
  candidates: readonly PassengerKnowledgeCandidate[],
  scope: PassengerKnowledgeScopeContext,
): PassengerKnowledgeCandidate[] {
  return candidates.filter((candidate) => isCandidateInScope(candidate, scope));
}
