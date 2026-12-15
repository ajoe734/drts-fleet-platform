import {
  check,
  commitSha,
  EvidenceError,
  LIVE,
  timestamp,
} from "../../e2e/voice-audio/evidence/format.mjs";
import { validateBundle } from "../../e2e/voice-audio/evidence/validate.mjs";

// Harness-facing outcomes are strictly derived from the canonical `status`
// (pass/fail/blocked/not_run) plus, for `fail`, the canonical
// `failure.firstFailedStage` (one of the existing 17 stages). This is the
// explicit underlying-status -> formal-report-status mapping required by the
// REPORT milestone; it adds no new failure taxonomy beyond what format.mjs
// already defines.
export const HARNESS_OUTCOMES = Object.freeze([
  "success",
  "no_answer",
  "no_audio",
  "timeout",
  "failed",
  "blocked",
  "not_executed",
]);

// Canonical formal report vocabulary (UAT §7 / execution plan §6). This is
// distinct from the underlying bundle's `pass`/`fail`/`blocked`/`not_run`
// status: the mapping between the two is recorded explicitly on every
// attempt entry (`underlyingStatus` -> `formalStatus`) instead of reusing one
// vocabulary for both. `not_applicable` is reserved for cases whose
// `required_evidence_levels` never include the D2 live-composition
// obligation this report covers; `per_scope` is reserved for the case-level
// rollup when more than one candidate/profile/scope has attempts, so that a
// case is never silently reported as a single pass or fail across versions.
export const FORMAL_STATUSES = Object.freeze([
  "passed",
  "failed",
  "blocked",
  "not_run",
  "not_applicable",
]);
const CASE_FORMAL_BUCKETS = Object.freeze([...FORMAL_STATUSES, "per_scope"]);

const FORMAL_STATUS_BY_UNDERLYING = Object.freeze({
  pass: "passed",
  fail: "failed",
  blocked: "blocked",
  not_run: "not_run",
});

// This is the identifier the 86-case manifest and `tests/e2e/voice-audio/
// case-map/case-map.mjs` use for the canonical D2 live-composition
// obligation (see docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212
// .md §3). Only cases carrying this obligation are in scope for this D2
// audio-simulation report at all; the other cases are D1/D3/D4-only and are
// reported `not_applicable` here regardless of any attempt submitted against
// them.
const D2_FORMAL_LEVEL = "D2_formal_composition_live_provider";

const TASK_ID_PATTERN = /^[A-Z][A-Z0-9]*(-[A-Z0-9]+)+$/u;
const OWNER_PATTERN = /^VCS-[A-Z]+-001$/u;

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

// Remediation claims are only accepted when they are actually scoped to the
// failing case (not an arbitrary non-empty array), reference a known case in
// this milestone's denominator, and name an owner in the same canonical
// `VCS-<TEAM>-001` identity space as the case's own accountable owner. This
// still does not make the claim verified fix evidence; `withRetestVerification`
// below is what actually clears a fail/blocked attempt's gaps, once a later
// attempt for the same case actually passes.
function remediationGaps(remediation, caseId, state) {
  if (!plainObject(remediation)) {
    return ["missing_owner", "missing_fix_task", "missing_retest_scope"];
  }
  const gaps = [];
  if (
    typeof remediation.owner !== "string" ||
    !OWNER_PATTERN.test(remediation.owner)
  ) {
    gaps.push("missing_owner");
  }
  if (
    typeof remediation.fixTaskId !== "string" ||
    !TASK_ID_PATTERN.test(remediation.fixTaskId)
  ) {
    gaps.push("missing_fix_task");
  }
  const { retestScope } = remediation;
  if (
    !Array.isArray(retestScope) ||
    retestScope.length === 0 ||
    !retestScope.every(
      (id) => typeof id === "string" && state.caseEntries.has(id),
    ) ||
    !retestScope.includes(caseId)
  ) {
    gaps.push("missing_retest_scope");
  }
  return gaps;
}

function pendingApprovals(caseEntry) {
  return {
    d1: [...(caseEntry.unverified_approvals?.d1 ?? [])],
    d2: [...(caseEntry.unverified_approvals?.d2 ?? [])],
    d3: [...(caseEntry.unverified_approvals?.d3 ?? [])],
    d4: [...(caseEntry.unverified_approvals?.d4 ?? [])],
  };
}

function scopeIdentity(candidateSha, profile, scopeSha256) {
  return `${candidateSha}\u0000${profile}\u0000${scopeSha256}`;
}

function recordAttempt(attempt, path, state) {
  check(plainObject(attempt), path, "invalid_attempt_shape");
  const {
    candidateSha,
    profile,
    attemptedAt,
    bundle,
    pins,
    remediation,
    artifactsVerified,
  } = attempt;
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
  check(
    artifactsVerified === undefined || typeof artifactsVerified === "boolean",
    `${path}.artifactsVerified`,
    "invalid_artifacts_verified",
  );
  check(plainObject(bundle), `${path}.bundle`, "invalid_bundle");
  check(plainObject(pins), `${path}.pins`, "invalid_pins");

  // Directly use the existing validateBundle contract; it is the single
  // source of truth for schema, correlation and outcome checks against the
  // pinned scope/plan. It only checks structure/consistency, never artifact
  // bytes; `artifactsVerified` above is how a caller that separately ran
  // `evidence/store.mjs`'s `verifyBundleArtifacts` can say so, and its
  // absence is treated as unverified rather than as a pass.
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

    const scopeSha256 = pins.scopeSha256;
    const attemptKey = `${candidateSha}\u0000${profile}\u0000${scopeSha256}\u0000${caseId}`;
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
      gaps.push(...remediationGaps(remediation?.[caseId], caseId, state));
    }

    pendingEntries.push({
      attemptKey,
      caseId,
      entry: {
        candidateSha,
        profile,
        scopeSha256,
        attemptedAt,
        underlyingStatus: record.status,
        formalStatus: FORMAL_STATUS_BY_UNDERLYING[record.status],
        harnessOutcome,
        firstFailedStage: record.failure?.firstFailedStage ?? null,
        lastSuccessfulStage: record.failure?.lastSuccessfulStage ?? null,
        blockerReason: record.blocker?.reason ?? null,
        blockerStage: record.blocker?.stage ?? null,
        evidenceLabel: record.evidenceLabel ?? null,
        artifactsVerified: artifactsVerified === true,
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

// A fail/blocked attempt's remediation metadata (owner/fix-task/retest-scope)
// is only a claim. It is never treated as verified fix evidence; the gap is
// only cleared once some later attempt for the same case (any candidate SHA
// or profile, since a fix normally lands as a new candidate and is retested)
// actually reports a `passed` formal status. This keeps "no evidence yet" and
// "retested and actually passed" distinguishable instead of collapsing both
// into an empty gap list as soon as a remediation record is attached.
function withRetestVerification(history) {
  return history.map((entry, index) => {
    if (entry.formalStatus !== "failed" && entry.formalStatus !== "blocked") {
      return entry;
    }
    const laterPass = history
      .slice(index + 1)
      .some((later) => later.formalStatus === "passed");
    if (laterPass) return entry;
    return {
      ...entry,
      gaps: [...new Set([...entry.gaps, "pending_remediation_verification"])],
    };
  });
}

// Groups one case's full chronological attempt history by the exact
// candidate SHA + profile + pinned scope it ran under. A later or earlier
// scope's result never overwrites or lends its status to another scope; each
// scope reports its own 86-case-denominator-relative status and acceptance
// gaps from only its own attempts.
function byScope(caseEntry, history, requiresD2Report) {
  const groups = new Map();
  const order = [];
  for (const entry of history) {
    const key = scopeIdentity(
      entry.candidateSha,
      entry.profile,
      entry.scopeSha256,
    );
    if (!groups.has(key)) {
      groups.set(key, {
        candidateSha: entry.candidateSha,
        profile: entry.profile,
        scopeSha256: entry.scopeSha256,
        attempts: [],
      });
      order.push(key);
    }
    groups.get(key).attempts.push(entry);
  }

  const approvals = pendingApprovals(caseEntry);
  const pendingApprovalLevels = ["d1", "d2", "d3", "d4"].filter(
    (level) => approvals[level].length > 0,
  );

  return order.map((key) => {
    const group = groups.get(key);
    const last = group.attempts.at(-1);
    const needsRetest = last.formalStatus !== "passed";
    const gaps = needsRetest ? [...new Set(last.gaps)] : [];
    const isFullyAcceptedPass =
      requiresD2Report &&
      last.formalStatus === "passed" &&
      last.evidenceLabel === LIVE &&
      last.artifactsVerified === true &&
      pendingApprovalLevels.length === 0;
    if (requiresD2Report && last.formalStatus === "passed") {
      if (last.evidenceLabel !== LIVE) {
        gaps.push("media_only_pass_is_not_live_acceptance");
      }
      if (last.artifactsVerified !== true) {
        gaps.push("missing_verified_artifacts");
      }
      for (const level of pendingApprovalLevels) {
        gaps.push(`pending_${level}_approval`);
      }
    }
    return {
      candidateSha: group.candidateSha,
      profile: group.profile,
      scopeSha256: group.scopeSha256,
      attempts: group.attempts,
      latestFormalStatus: last.formalStatus,
      latestHarnessOutcome: last.harnessOutcome,
      needsRetest,
      fullyAccepted: isFullyAcceptedPass,
      gaps: [...new Set(gaps)],
    };
  });
}

function caseFormalStatus(requiresD2Report, scopes) {
  if (!requiresD2Report) return "not_applicable";
  if (scopes.length === 0) return "not_run";
  if (scopes.length === 1) return scopes[0].latestFormalStatus;
  // More than one candidate/profile/scope has attempted this case. Reporting
  // any single one of them as "the" case status would let a later SHA's
  // fail erase an earlier SHA's pass, or let one SHA borrow another SHA's
  // pass. Surface the ambiguity instead; callers must read `byScope`.
  return "per_scope";
}

/**
 * Pure reconciliation of per-attempt voice milestone results against the
 * existing `loadCaseMap()` denominator and the `validateBundle` evidence
 * contract. Every one of the case map's cases is always present in the
 * result, including cases with zero attempts. Every attempt for a case is
 * retained in arrival order, grouped (never merged) by the exact candidate
 * SHA/profile/scope it ran under; a later attempt never replaces or removes
 * an earlier one, and the function performs no I/O, scheduling, self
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
    const history = withRetestVerification(
      [...state.caseHistories.get(caseId)].sort((a, b) =>
        a.attemptedAt < b.attemptedAt
          ? -1
          : a.attemptedAt > b.attemptedAt
            ? 1
            : 0,
      ),
    );
    const requiresD2Report =
      caseEntry.required_evidence_levels.includes(D2_FORMAL_LEVEL);
    const scopes = byScope(caseEntry, history, requiresD2Report);
    return {
      caseId,
      group: caseEntry.group,
      owner: caseEntry.full_acceptance_owner,
      requiredEvidenceLevels: [...caseEntry.required_evidence_levels],
      requiresD2Report,
      attempts: history,
      byScope: scopes,
      formalStatus: caseFormalStatus(requiresD2Report, scopes),
      pendingApprovals: pendingApprovals(caseEntry),
    };
  });

  const counts = Object.fromEntries(CASE_FORMAL_BUCKETS.map((s) => [s, 0]));
  for (const entry of cases) counts[entry.formalStatus] += 1;

  return {
    denominator: cases.length,
    counts,
    cases,
    rejected,
  };
}
