import {
  check,
  commitSha,
  EvidenceError,
  STATUSES,
  timestamp,
} from "../../e2e/voice-audio/evidence/format.mjs";
import { validateBundle } from "../../e2e/voice-audio/evidence/validate.mjs";

// Harness-facing outcomes are strictly derived from the canonical `status`
// (STATUSES) plus, for `fail`, the canonical `failure.firstFailedStage` (one
// of the existing 17 stages). This is the explicit underlying-status ->
// formal-report-status mapping required by the REPORT milestone; it adds no
// new failure taxonomy beyond what format.mjs already defines.
export const HARNESS_OUTCOMES = Object.freeze([
  "success",
  "no_answer",
  "no_audio",
  "timeout",
  "failed",
  "blocked",
  "not_executed",
]);

const TASK_ID_PATTERN = /^[A-Z][A-Z0-9]*(-[A-Z0-9]+)+$/u;

function plainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deriveHarnessOutcome(record) {
  switch (record.status) {
    case "pass":
      return "success";
    case "not_run":
      return "not_executed";
    case "blocked":
      return "blocked";
    case "fail": {
      const stage = record.failure?.firstFailedStage;
      if (stage === "SIP_SIGNALING") return "no_answer";
      if (stage === "RTP_INGRESS" || stage === "OUTPUT_AUDIO") {
        return "no_audio";
      }
      if (stage === "PROVIDER_AUDIO" || stage === "WORKER_SESSION") {
        return "timeout";
      }
      return "failed";
    }
    default:
      throw new EvidenceError("record.status", "unknown_status");
  }
}

function correlationGaps(record) {
  if (!record.execution) return [];
  const { correlation } = record.execution;
  const missing = [];
  if (!correlation?.callIdHash) missing.push("call_id");
  if (!correlation?.channelIdHash) missing.push("channel_id");
  if (!correlation?.workerSessionIdHash) missing.push("worker_session_id");
  return missing;
}

function remediationGaps(remediation) {
  if (!plainObject(remediation)) {
    return ["missing_owner", "missing_fix_task", "missing_retest_scope"];
  }
  const gaps = [];
  if (typeof remediation.owner !== "string" || remediation.owner === "") {
    gaps.push("missing_owner");
  }
  if (
    typeof remediation.fixTaskId !== "string" ||
    !TASK_ID_PATTERN.test(remediation.fixTaskId)
  ) {
    gaps.push("missing_fix_task");
  }
  if (
    !Array.isArray(remediation.retestScope) ||
    remediation.retestScope.length === 0
  ) {
    gaps.push("missing_retest_scope");
  }
  return gaps;
}

function pendingApprovals(caseEntry) {
  return {
    d3: [...(caseEntry.unverified_approvals?.d3 ?? [])],
    d4: [...(caseEntry.unverified_approvals?.d4 ?? [])],
  };
}

function recordAttempt(attempt, path, state) {
  check(plainObject(attempt), path, "invalid_attempt_shape");
  const { candidateSha, profile, attemptedAt, bundle, pins, remediation } =
    attempt;
  commitSha(candidateSha, `${path}.candidateSha`);
  check(
    typeof profile === "string" && profile.length > 0,
    `${path}.profile`,
    "invalid_profile",
  );
  timestamp(attemptedAt, `${path}.attemptedAt`);
  check(
    remediation === undefined || plainObject(remediation),
    `${path}.remediation`,
    "invalid_remediation",
  );
  check(plainObject(bundle), `${path}.bundle`, "invalid_bundle");
  check(plainObject(pins), `${path}.pins`, "invalid_pins");

  // Directly use the existing validateBundle contract; it is the single
  // source of truth for schema, correlation and outcome checks against the
  // pinned scope/plan.
  const summary = validateBundle(bundle, pins);

  check(
    bundle.run.scope.candidateSha === candidateSha,
    `${path}.candidateSha`,
    "candidate_misbound",
  );
  check(
    bundle.run.scope.profile === profile,
    `${path}.profile`,
    "profile_misbound",
  );
  check(
    !state.seenRunIds.has(bundle.run.runIdHash),
    `${path}.bundle.run.runIdHash`,
    "duplicate_run",
  );

  const pendingEntries = [];
  for (const [caseIndex, planCase] of bundle.plan.cases.entries()) {
    const { caseId } = planCase;
    const casePath = `${path}.bundle.plan.cases[${caseIndex}]`;
    const caseEntry = state.caseEntries.get(caseId);
    check(Boolean(caseEntry), casePath, "case_outside_milestone_denominator");

    const attemptKey = `${candidateSha}\u0000${profile}\u0000${pins.scopeSha256}\u0000${caseId}`;
    const previousAt = state.latestAttemptAt.get(attemptKey);
    check(
      previousAt === undefined || attemptedAt > previousAt,
      casePath,
      "duplicate_or_out_of_order_attempt",
    );

    const record = bundle.cases[caseIndex];
    const harnessOutcome = deriveHarnessOutcome(record);
    const gaps = [];
    if (record.status === "fail" || record.status === "blocked") {
      if (correlationGaps(record).length > 0) {
        gaps.push("missing_deidentified_correlation");
      }
      gaps.push(...remediationGaps(remediation?.[caseId]));
    }

    pendingEntries.push({
      attemptKey,
      caseId,
      entry: {
        candidateSha,
        profile,
        scopeSha256: pins.scopeSha256,
        attemptedAt,
        formalStatus: record.status,
        harnessOutcome,
        firstFailedStage: record.failure?.firstFailedStage ?? null,
        lastSuccessfulStage: record.failure?.lastSuccessfulStage ?? null,
        blockerReason: record.blocker?.reason ?? null,
        blockerStage: record.blocker?.stage ?? null,
        evidenceLabel: record.evidenceLabel ?? null,
        gaps: [...new Set(gaps)],
        bundleSummary: {
          evidenceClass: summary.evidenceClass,
          structuralLivePasses: summary.structuralLivePasses,
          mediaOnlyPasses: summary.mediaOnlyPasses,
          budgetVerified: summary.budgetVerified,
        },
      },
    });
  }

  // Commit only after the whole attempt has validated and every case in it
  // is known to the milestone denominator; a rejected attempt leaves no
  // partial trace in case histories.
  state.seenRunIds.add(bundle.run.runIdHash);
  for (const { attemptKey, caseId, entry } of pendingEntries) {
    state.latestAttemptAt.set(attemptKey, attemptedAt);
    state.caseHistories.get(caseId).push(entry);
  }
}

/**
 * Pure reconciliation of per-attempt voice milestone results against the
 * existing `loadCaseMap()` denominator and the `validateBundle` evidence
 * contract. Every one of the case map's cases is always present in the
 * result, including cases with zero attempts. Every attempt for a case is
 * retained in arrival order; a later attempt never replaces or removes an
 * earlier one, and the function performs no I/O, scheduling, self
 * assignment or self approval.
 */
export function reconcileMilestoneEvidence(caseMap, attempts) {
  check(
    plainObject(caseMap) &&
      Array.isArray(caseMap.cases) &&
      caseMap.cases.length > 0,
    "caseMap",
    "invalid_case_map",
  );
  check(Array.isArray(attempts), "attempts", "invalid_attempts_list");

  const state = {
    caseEntries: new Map(caseMap.cases.map((entry) => [entry.case_id, entry])),
    caseHistories: new Map(caseMap.cases.map((entry) => [entry.case_id, []])),
    seenRunIds: new Set(),
    latestAttemptAt: new Map(),
  };
  check(
    state.caseEntries.size === caseMap.cases.length,
    "caseMap.cases",
    "duplicate_case_id",
  );

  const rejected = [];
  attempts.forEach((attempt, index) => {
    const path = `attempts[${index}]`;
    try {
      recordAttempt(attempt, path, state);
    } catch (error) {
      if (!(error instanceof EvidenceError)) throw error;
      rejected.push({
        index,
        candidateSha:
          typeof attempt?.candidateSha === "string"
            ? attempt.candidateSha
            : null,
        profile: typeof attempt?.profile === "string" ? attempt.profile : null,
        path: error.path,
        code: error.code,
      });
    }
  });

  const cases = [...state.caseEntries.entries()].map(([caseId, caseEntry]) => {
    const history = [...state.caseHistories.get(caseId)].sort((a, b) =>
      a.attemptedAt < b.attemptedAt
        ? -1
        : a.attemptedAt > b.attemptedAt
          ? 1
          : 0,
    );
    const everPassed = history.some((entry) => entry.formalStatus === "pass");
    const last = history.at(-1) ?? null;
    const approvals = pendingApprovals(caseEntry);
    const needsRetest = (last?.formalStatus ?? "not_run") !== "pass";
    return {
      caseId,
      group: caseEntry.group,
      owner: caseEntry.full_acceptance_owner,
      requiredEvidenceLevels: [...caseEntry.required_evidence_levels],
      attempts: history,
      everPassed,
      latestFormalStatus: last?.formalStatus ?? "not_run",
      latestHarnessOutcome: last?.harnessOutcome ?? "not_executed",
      needsRetest,
      pendingApprovals: approvals,
      fullyAccepted:
        everPassed && approvals.d3.length === 0 && approvals.d4.length === 0,
      gaps: needsRetest ? [...(last?.gaps ?? [])] : [],
    };
  });

  const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  for (const entry of cases) counts[entry.latestFormalStatus] += 1;

  return {
    denominator: cases.length,
    counts,
    cases,
    rejected,
  };
}
