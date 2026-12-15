import {
  check,
  commitSha,
  EvidenceError,
  LIVE,
  timestamp,
} from "../../e2e/voice-audio/evidence/format.mjs";
import { validateBundle } from "../../e2e/voice-audio/evidence/validate.mjs";
import { verifyBundleArtifacts } from "../../e2e/voice-audio/evidence/store.mjs";
import { loadCaseMap } from "../../e2e/voice-audio/case-map/case-map.mjs";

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

// docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md §7:
// `media_only_deterministic` never counts towards a real D2 provider pass.
// A `pass` record whose evidence is not on the LIVE path can never become
// the formal `passed` status for a case that owes this report a D2 run: the
// case still reads `not_run` (it still owes a qualifying run), while the
// attempt's own `underlyingStatus` keeps recording the technical pass. Cases
// that do not carry the D2 obligation at all have nothing to gate on here;
// their formal status is decided at the case level (`not_applicable`).
export function deriveFormalStatus(record, requiresD2Report) {
  if (record.status !== "pass")
    return FORMAL_STATUS_BY_UNDERLYING[record.status];
  if (requiresD2Report && record.evidenceLabel !== LIVE) return "not_run";
  return "passed";
}

function caseRequiresD2Report(caseEntry) {
  return caseEntry.required_evidence_levels.includes(D2_FORMAL_LEVEL);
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
// this milestone's denominator, and name the exact same owner as the case's
// own accountable `full_acceptance_owner` from the (cross-checked, see
// `validateCaseMapDenominator`) case map entry -- not merely a string that
// happens to match the canonical `VCS-<TEAM>-001` identity shape. A
// syntactically valid but wrong owner is still a false remediation claim.
// This still does not make the claim verified fix evidence;
// `withRetestVerification`/`remediationFulfilled` below are what actually
// clear a fail/blocked attempt's gaps, once every case named in the claim's
// own `retestScope` has a later, explicitly `retestOf`-tagged attempt under
// a genuinely new candidate SHA and the same profile that actually passes
// (and, for a case that owes this report a D2 run, also carries verified
// artifact bytes).
function remediationGaps(remediation, caseId, state) {
  if (!plainObject(remediation)) {
    return ["missing_owner", "missing_fix_task", "missing_retest_scope"];
  }
  const gaps = [];
  const caseEntry = state.caseEntries.get(caseId);
  if (
    typeof remediation.owner !== "string" ||
    !OWNER_PATTERN.test(remediation.owner) ||
    remediation.owner !== caseEntry?.full_acceptance_owner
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

// A caller's `artifactVerification` claim must be distinguishable from a
// hand-assembled lookalike, not merely internally consistent with the
// bundle it describes. Every field `evidence/store.mjs`'s real
// `verifyBundleArtifacts` returns (`runSha256`/`scopeSha256`/`planSha256`/
// `livePasses`/`budgetVerified`/`verifiedArtifactCount`) is itself a pure
// function of the bundle's own already-public JSON, so matching those
// values alone -- as earlier review rounds showed -- can be replicated by a
// caller that never resolved or hashed a single artifact byte. Genuineness
// is instead tracked by *object identity*, via this module-private
// `WeakMap`: `verifyAttemptArtifacts` below is the only function that can
// produce a value `recordAttempt` accepts, and it does so by actually
// calling the real `verifyBundleArtifacts` (performing the byte-level
// resolve/hash/PCM/echo checks `evidence/store.mjs` defines).
//
// Object identity alone is not enough, though: a plain mutable object
// registered in a `WeakSet` can still be *mutated in place* after real
// verification -- e.g. overwriting its own `runSha256`/`scopeSha256`/
// `planSha256`/`livePasses`/`budgetVerified` fields to match a second,
// never-verified bundle -- and would still pass a membership-plus
// -current-fields check for that second bundle, since the check has no
// record of what was true *at verification time*. This `WeakMap` instead
// stores a frozen snapshot of the verified digest captured the moment
// verification happened; `recordAttempt` below compares an attempt's
// bundle only against that immutable snapshot, never against the returned
// object's own (potentially mutated) current fields. The returned
// attestation object is itself frozen too, so there is no supported way to
// mutate it at all -- but even disregarding that, the snapshot used for
// comparison can never drift from what was genuinely verified.
const verifiedArtifactAttestations = new WeakMap();

/**
 * The only supported way to obtain a value for an attempt's
 * `artifactVerification` field. Genuinely calls `evidence/store.mjs`'s
 * `verifyBundleArtifacts(bundle, pins, resolveArtifact)` -- the resolver is
 * the caller's own artifact byte source (an in-memory map in tests, the
 * authorized hosted environment's controlled-artifact store in a formal
 * run) -- and returns a frozen attestation object that `recordAttempt` can
 * recognize as genuine, together with an immutable snapshot of its digest
 * recorded at this exact moment. A caller that wants to assert unverified
 * evidence simply omits `artifactVerification` entirely; there is no path
 * to a value this function did not itself produce, and no way to make its
 * later behavior diverge from what was true when it was produced.
 */
export async function verifyAttemptArtifacts(bundle, pins, resolveArtifact) {
  const result = await verifyBundleArtifacts(bundle, pins, resolveArtifact);
  const snapshot = Object.freeze({
    runSha256: result.runSha256,
    scopeSha256: result.scopeSha256,
    planSha256: result.planSha256,
    livePasses: result.livePasses,
    budgetVerified: result.budgetVerified,
    verifiedArtifactCount: result.verifiedArtifactCount,
  });
  const attestation = Object.freeze({ ...snapshot });
  verifiedArtifactAttestations.set(attestation, snapshot);
  return attestation;
}

function groupCounts(cases) {
  const counts = {};
  for (const { group } of cases) counts[group] = (counts[group] ?? 0) + 1;
  return counts;
}

function evidenceLevelCounts(cases) {
  const counts = {};
  for (const { required_evidence_levels } of cases) {
    for (const level of required_evidence_levels ?? []) {
      counts[level] = (counts[level] ?? 0) + 1;
    }
  }
  return counts;
}

function sameCounts(declared, actual) {
  if (!plainObject(declared)) return false;
  const keys = new Set([...Object.keys(declared), ...Object.keys(actual)]);
  return [...keys].every((key) => (declared[key] ?? 0) === (actual[key] ?? 0));
}

// Exact-set equality (no duplicates on either side, same members), used to
// compare a declared case's `required_evidence_levels` or one
// `unverified_approvals` tier against the matching canonical case so a
// caller cannot drop or add an individual obligation while keeping the
// milestone's own aggregate `coverage` counters internally consistent.
function sameSet(declared, canonical) {
  if (!Array.isArray(declared)) return false;
  const declaredSet = new Set(declared);
  const canonicalSet = new Set(canonical);
  return (
    declaredSet.size === declared.length &&
    declaredSet.size === canonicalSet.size &&
    [...canonicalSet].every((item) => declaredSet.has(item))
  );
}

function sameApprovalTiers(declared, canonical) {
  return (
    plainObject(declared) &&
    ["d1", "d2", "d3", "d4"].every((tier) =>
      sameSet(declared[tier], canonical[tier] ?? []),
    )
  );
}

// A caller must never be able to silently narrow the milestone's own
// denominator, e.g. by passing `{...loadCaseMap(), cases: cases.slice(0, 1)}`
// through unchecked. The case map's own declared `coverage` is cross-checked
// against its actual `cases` array first (catching any caller that forgets
// to recompute it).
//
// Dropping `fixture` entirely must never be an escape hatch from that
// cross-check: the formal, public `reconcileMilestoneEvidence` entry point
// below always passes `requireCanonicalFixture: true`, which rejects any
// case map that does not carry (and match) the real canonical
// `loadCaseMap()` fixture -- a caller cannot substitute an arbitrary
// self-made map, canonical-derived or not, for the real 86-case milestone
// denominator. Only the separate, test-only
// `reconcileMilestoneEvidenceForTesting` entry point (never used by the
// formal path) passes `requireCanonicalFixture: false`, so unit tests can
// exercise non-denominator behavior against small synthetic case maps
// without ever letting that lenient branch be mistaken for a formal report.
function validateCaseMapDenominator(caseMap, requireCanonicalFixture) {
  check(
    plainObject(caseMap.coverage) &&
      Number.isInteger(caseMap.coverage.total_cases) &&
      caseMap.coverage.total_cases === caseMap.cases.length &&
      sameCounts(caseMap.coverage.group_counts, groupCounts(caseMap.cases)) &&
      sameCounts(
        caseMap.coverage.evidence_level_counts,
        evidenceLevelCounts(caseMap.cases),
      ),
    "caseMap.coverage",
    "case_map_coverage_mismatch",
  );
  if (caseMap.fixture === undefined) {
    check(
      !requireCanonicalFixture,
      "caseMap.fixture",
      "missing_case_map_fixture",
    );
    return;
  }
  check(
    plainObject(caseMap.fixture) && typeof caseMap.fixture.sha256 === "string",
    "caseMap.fixture",
    "invalid_case_map_fixture",
  );
  const canonical = loadCaseMap();
  const canonicalById = new Map(
    canonical.cases.map((entry) => [entry.case_id, entry]),
  );
  const suppliedById = new Map(
    caseMap.cases.map((entry) => [entry.case_id, entry]),
  );
  // The aggregate `coverage` check above only catches a caller that forgets
  // to recompute its totals; it cannot catch a caller that narrows or
  // rewrites one case's own authoritative fields (its obligation, owner, or
  // pending-approval tiers) while compensating the aggregate counters to
  // stay internally consistent. Once the case map claims to be the
  // canonical 86-case fixture, every one of its cases must match that same
  // canonical case's own `group`/`full_acceptance_owner`/
  // `required_evidence_levels`/`unverified_approvals`, not just its ID.
  check(
    caseMap.fixture.sha256 === canonical.fixture.sha256 &&
      suppliedById.size === canonicalById.size &&
      [...canonicalById.entries()].every(([id, canonicalEntry]) => {
        const suppliedEntry = suppliedById.get(id);
        return (
          suppliedEntry !== undefined &&
          suppliedEntry.group === canonicalEntry.group &&
          suppliedEntry.full_acceptance_owner ===
            canonicalEntry.full_acceptance_owner &&
          sameSet(
            suppliedEntry.required_evidence_levels,
            canonicalEntry.required_evidence_levels,
          ) &&
          sameApprovalTiers(
            suppliedEntry.unverified_approvals,
            canonicalEntry.unverified_approvals,
          )
        );
      }),
    "caseMap.fixture",
    "case_map_fixture_mismatch",
  );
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
    artifactVerification,
    retestOf,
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
  // `retestOf` names the specific fix task a later attempt is retesting, so
  // that `remediationFulfilled` below never has to *infer* a relationship
  // between an unrelated later pass and an earlier failure's remediation
  // claim just because they happen to share a case and profile -- it is
  // only ever read from this explicit tag.
  check(
    retestOf === undefined ||
      (plainObject(retestOf) &&
        typeof retestOf.fixTaskId === "string" &&
        TASK_ID_PATTERN.test(retestOf.fixTaskId)),
    `${path}.retestOf`,
    "invalid_retest_of",
  );
  const retestOfFixTaskId = retestOf?.fixTaskId ?? null;
  check(plainObject(bundle), `${path}.bundle`, "invalid_bundle");
  check(plainObject(pins), `${path}.pins`, "invalid_pins");

  // Directly use the existing validateBundle contract; it is the single
  // source of truth for schema, correlation and outcome checks against the
  // pinned scope/plan. It only checks structure/consistency, never artifact
  // bytes; `artifactVerification` below is how a caller that genuinely ran
  // `verifyAttemptArtifacts` (which itself calls `evidence/store.mjs`'s real
  // `verifyBundleArtifacts`) hands over that result. Acceptance requires
  // both (a) a `WeakMap` entry -- proof this exact object was produced by a
  // real, byte-level verification call, never a hand-assembled lookalike --
  // and (b) that the *immutable snapshot recorded at verification time*
  // (never the passed-in object's own, potentially since-mutated, current
  // fields) has `runSha256`/`scopeSha256`/`planSha256` matching this exact
  // bundle's own `validateBundle` summary, since `runSha256` hashes
  // `bundle.run` (which transitively hashes every case's full record,
  // including every controlled-artifact reference it carries); a caller
  // cannot attach a genuine attestation obtained for a *different* bundle to
  // this one, and cannot launder that mismatch by mutating the attestation
  // object's own fields after the fact, since those fields are never what
  // is compared. Its absence is treated as unverified rather than as a pass.
  const summary = validateBundle(bundle, pins);
  const verifiedSnapshot =
    artifactVerification === undefined
      ? undefined
      : verifiedArtifactAttestations.get(artifactVerification);
  check(
    artifactVerification === undefined ||
      (verifiedSnapshot !== undefined &&
        verifiedSnapshot.runSha256 === summary.runSha256 &&
        verifiedSnapshot.scopeSha256 === summary.scopeSha256 &&
        verifiedSnapshot.planSha256 === summary.planSha256 &&
        verifiedSnapshot.livePasses === summary.structuralLivePasses &&
        verifiedSnapshot.budgetVerified === summary.budgetVerified),
    `${path}.artifactVerification`,
    "invalid_artifact_verification",
  );
  const artifactsVerified = artifactVerification !== undefined;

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
    const requiresD2Report = caseRequiresD2Report(caseEntry);
    const formalStatus = deriveFormalStatus(record, requiresD2Report);
    const gaps = [];
    // A later pass can only ever be a credible *retest of a remediation*
    // (see `withRetestVerification` below) when this failure itself carried
    // a verifiable remediation claim at the time it was recorded. A failure
    // that never named a real owner/fix task/retest scope has nothing for
    // any later attempt to be a retest *of*; `hasValidRemediation` records
    // that fact once, here, so it cannot be bypassed by an unrelated later
    // pass that merely happens to share the case and profile.
    let hasValidRemediation = null;
    let remediationClaim = null;
    if (record.status === "fail" || record.status === "blocked") {
      if (correlationGaps(record).length > 0) {
        gaps.push("missing_deidentified_correlation");
      }
      const caseRemediation = remediation?.[caseId];
      const remediationIssues = remediationGaps(caseRemediation, caseId, state);
      gaps.push(...remediationIssues);
      hasValidRemediation = remediationIssues.length === 0;
      if (hasValidRemediation) {
        remediationClaim = {
          fixTaskId: caseRemediation.fixTaskId,
          retestScope: [...caseRemediation.retestScope],
        };
      }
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
        formalStatus,
        harnessOutcome,
        firstFailedStage: record.failure?.firstFailedStage ?? null,
        lastSuccessfulStage: record.failure?.lastSuccessfulStage ?? null,
        blockerReason: record.blocker?.reason ?? null,
        blockerStage: record.blocker?.stage ?? null,
        evidenceLabel: record.evidenceLabel ?? null,
        artifactsVerified,
        hasValidRemediation,
        remediation: remediationClaim,
        retestOfFixTaskId,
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

function retestGroupKey(candidateSha, profile, fixTaskId, scopeSha256) {
  return JSON.stringify([candidateSha, profile, fixTaskId, scopeSha256]);
}

function latestEntryKey(candidateSha, profile, caseId) {
  return JSON.stringify([candidateSha, profile, caseId]);
}

// For every candidate SHA + profile + case, the single attempt that is
// actually governing right now -- the chronologically latest one, whatever
// it is tagged (or not tagged) with. This is deliberately independent of
// `retestOf`: an explicit fix-task tag says what an attempt *claims* to be
// evidence of, but it is this untagged, SHA/profile/case-wide view that
// `remediationFulfilled` cross-checks a tagged retest pass against, so a
// later attempt that regresses away from `passed` -- whether it carries no
// `retestOf` at all, or one naming a different fix task -- can never be
// invisible to the check just because it was not explicitly claimed as a
// retest of *this* fix task.
function buildLatestEntryIndex(state) {
  const latest = new Map();
  for (const [caseId, history] of state.caseHistories) {
    for (const entry of history) {
      const key = latestEntryKey(entry.candidateSha, entry.profile, caseId);
      const current = latest.get(key);
      if (!current || entry.attemptedAt > current.attemptedAt) {
        latest.set(key, entry);
      }
    }
  }
  return latest;
}

// Identifies every candidate SHA + profile + fix-task + pinned-scope
// identity a later attempt has ever declared itself a retest of (via the
// explicit `retestOf` tag), across *all* cases -- grouping is global because
// a remediation's own `retestScope` can name multiple cases, and whether
// that claim is fulfilled can only be answered by looking at every named
// case's history at once, not any single case's history in isolation.
//
// The group identity includes `scopeSha256`, not just candidate SHA +
// profile + fix task: UAT §7 requires one remediation's full `retestScope`
// to pass together under a single pinned data/config/scope, never by
// patchworking each named case's own pass from a *different* pinned scope
// under the same SHA/profile. Without this, two cases named in the same
// `retestScope` could each independently pick up a tagged pass recorded
// against a different `scopeSha256` -- neither pinned scope actually
// retesting the full affected range -- and still appear, when read case by
// case, as if the whole `retestScope` had passed together. Keying groups by
// `scopeSha256` as well means `remediationFulfilled` below can only credit a
// `retestScope` as fulfilled when every one of its cases passed inside the
// *same* group, i.e. the same single pinned scope.
//
// For each such group, `byCase` records -- for every case that has at least
// one attempt explicitly tagged `retestOf` this exact `fixTaskId` under that
// exact candidate SHA + profile + pinned scope (never a case whose only
// attempt under that SHA/profile/scope is untagged or tagged with a
// *different* fix task, however unrelated-but-passing it may be) -- the
// single *latest* (by `attemptedAt`) such attempt. This is deliberately not
// "the first passing attempt": a candidate SHA's own later, still-correctly-
// tagged attempt for the same case/profile/scope/fix-task can regress from a
// pass to a fail/blocked/not_run, and an earlier pass that the SHA's own
// subsequent attempt superseded must never be read back out as if it were
// still that SHA's current, governing result for the case. `remediationFulfilled`
// below only credits a group's case as retested when this latest entry
// itself is a formal `passed`.
function buildRetestIndex(state) {
  const groups = new Map();
  for (const [, history] of state.caseHistories) {
    for (const entry of history) {
      if (!entry.retestOfFixTaskId) continue;
      const key = retestGroupKey(
        entry.candidateSha,
        entry.profile,
        entry.retestOfFixTaskId,
        entry.scopeSha256,
      );
      if (!groups.has(key)) {
        groups.set(key, {
          candidateSha: entry.candidateSha,
          profile: entry.profile,
          fixTaskId: entry.retestOfFixTaskId,
          scopeSha256: entry.scopeSha256,
        });
      }
    }
  }
  for (const group of groups.values()) {
    group.byCase = new Map();
    for (const [caseId, history] of state.caseHistories) {
      let latest = null;
      for (const entry of history) {
        if (
          entry.candidateSha !== group.candidateSha ||
          entry.profile !== group.profile ||
          entry.retestOfFixTaskId !== group.fixTaskId ||
          entry.scopeSha256 !== group.scopeSha256
        ) {
          continue;
        }
        if (!latest || entry.attemptedAt > latest.attemptedAt) latest = entry;
      }
      if (latest) group.byCase.set(caseId, latest);
    }
  }
  return [...groups.values()];
}

// A fail/blocked attempt's remediation metadata (owner/fix-task/retest-scope)
// is only a claim. It is never treated as verified fix evidence; the gap is
// only cleared once every case the claim itself named in `retestScope` --
// not just this one case -- has a later, explicitly `retestOf`-tagged
// attempt (naming this exact `fixTaskId`, never an unrelated one) that ran
// under a genuinely new candidate SHA (a retest that reuses the same
// candidate SHA that failed is not evidence anything was fixed) and the
// same `profile` (a retest that instead switches to a different, possibly
// weaker, profile is not evidence that the original failure was fixed),
// reports a `passed` formal status (never a media-only "pass" that never
// reached `passed` in the first place), and, for whichever of those cases
// owes this report a D2 run, also carries its own verified artifact bytes
// (`artifactsVerified === true`). This keeps "no evidence yet" and "every
// named case retested, under one new candidate, and actually passed"
// distinguishable instead of crediting a partial retest (some but not all
// of `retestScope` passing) or an unrelated later pass that merely happens
// to share the case and profile.
//
// A later pass is only ever a credible *retest of this specific failure's
// remediation* when the failure itself actually carried a verifiable
// remediation claim (`entry.remediation`, set once in `recordAttempt` from
// the same-case/known-owner checks in `remediationGaps`). A failure that
// never named a real fix task, owner or retest scope has no remediation for
// any later attempt to be a retest of.
//
// `group.byCase.get(scopedCaseId)` (see `buildRetestIndex`) is the retest
// SHA/profile's own *latest* attempt **explicitly tagged with this exact
// fix task**, not merely some earlier attempt that happened to pass -- so
// this also re-checks `formalStatus === "passed"` here explicitly: a scoped
// case whose latest *tagged* attempt under the claimed retest SHA/profile
// has since regressed to a fail/blocked/not_run must never be treated as
// fulfilled just because an earlier attempt under that same SHA/profile once
// passed. That tagged-only view is deliberately incomplete on its own,
// though: it cannot see a *later, untagged* (or differently-tagged) attempt
// for the exact same candidate SHA/profile/case, which is exactly how this
// case's current real-world state under that SHA is actually determined. A
// tagged retest pass is therefore never sufficient by itself -- it is cross-
// checked here against `state.latestEntryByCandidateProfileCase` (see
// `buildLatestEntryIndex`), the case's own *overall* latest attempt for that
// candidate SHA/profile regardless of any `retestOf` tag. Both views must
// independently read `formalStatus === "passed"`: the explicit fix-task
// retest is evidence the fix was tested at all, and the untagged overall
// latest is evidence the case has not since regressed under an attempt that
// never bothered to (or could not truthfully) re-claim the same tag. Neither
// view alone is trusted in isolation.
//
// For a case that owes this report a D2 run, `formalStatus === "passed"`
// alone -- on either view -- is a structural fact about `evidenceLabel`,
// never proof the pass's artifact bytes were actually verified. The tagged
// `retestEntry` and the untagged `overallLatest` can be two different
// attempts (the tagged retest pass superseded by a later, untagged LIVE
// pass that never submitted `artifactVerification`), so checking only
// `retestEntry.artifactsVerified` would let that later, unverified-bytes
// attempt stand in as "the" current result while only the earlier, already-
// verified one is actually inspected. Both the explicitly tagged evidence
// and whatever attempt is genuinely governing right now must each carry
// their own verified artifact bytes; checking just one can never vouch for
// the other.
function remediationFulfilled(entry, retestGroups, state) {
  if (!entry.remediation) return false;
  const { fixTaskId, retestScope } = entry.remediation;
  return retestGroups.some(
    (group) =>
      group.fixTaskId === fixTaskId &&
      group.profile === entry.profile &&
      group.candidateSha !== entry.candidateSha &&
      retestScope.every((scopedCaseId) => {
        const retestEntry = group.byCase.get(scopedCaseId);
        if (
          !retestEntry ||
          retestEntry.formalStatus !== "passed" ||
          !(retestEntry.attemptedAt > entry.attemptedAt)
        ) {
          return false;
        }
        const overallLatest = state.latestEntryByCandidateProfileCase.get(
          latestEntryKey(group.candidateSha, group.profile, scopedCaseId),
        );
        if (!overallLatest || overallLatest.formalStatus !== "passed") {
          return false;
        }
        const scopedCaseEntry = state.caseEntries.get(scopedCaseId);
        return (
          !caseRequiresD2Report(scopedCaseEntry) ||
          (retestEntry.artifactsVerified === true &&
            overallLatest.artifactsVerified === true)
        );
      }),
  );
}

function withRetestVerification(history, retestGroups, state) {
  return history.map((entry) => {
    if (entry.formalStatus !== "failed" && entry.formalStatus !== "blocked") {
      return entry;
    }
    if (remediationFulfilled(entry, retestGroups, state)) return entry;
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
    const gaps = new Set(needsRetest ? last.gaps : []);
    // A technically-passing run against a case that owes this report a D2
    // run still has to say what stands between it and full acceptance: a
    // non-live evidence class, unverified artifact bytes, and any tier
    // (D1/D2/D3/D4) whose approvals are still pending. This is independent
    // of `needsRetest`/`last.gaps`, which only cover fail/blocked remediation.
    if (requiresD2Report && last.underlyingStatus === "pass") {
      if (last.evidenceLabel !== LIVE) {
        gaps.add("media_only_pass_is_not_live_acceptance");
      }
      if (last.artifactsVerified !== true) {
        gaps.add("missing_verified_artifacts");
      }
      for (const level of pendingApprovalLevels) {
        gaps.add(`pending_${level}_approval`);
      }
    }
    const isFullyAcceptedPass =
      requiresD2Report &&
      last.formalStatus === "passed" &&
      last.artifactsVerified === true &&
      pendingApprovalLevels.length === 0;
    return {
      candidateSha: group.candidateSha,
      profile: group.profile,
      scopeSha256: group.scopeSha256,
      attempts: group.attempts,
      latestFormalStatus: last.formalStatus,
      latestHarnessOutcome: last.harnessOutcome,
      needsRetest,
      fullyAccepted: isFullyAcceptedPass,
      gaps: [...gaps],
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

// Every candidate SHA/profile/pinned-scope that has ever been attempted gets
// its own complete denominator across all of the case map's cases, not just
// the subset it happened to touch: a case this scope never attempted reads
// `not_run` *for that scope* (never borrowed from another scope's result),
// and a case outside the D2 obligation always reads `not_applicable`. This is
// the "執行及未執行分母" (executed/not-executed denominator) the execution
// plan's REPORT milestone requires per candidate SHA/profile/attempt.
function scopeReports(cases) {
  const keys = new Map();
  for (const caseResult of cases) {
    for (const scope of caseResult.byScope) {
      const key = scopeIdentity(
        scope.candidateSha,
        scope.profile,
        scope.scopeSha256,
      );
      if (!keys.has(key)) {
        keys.set(key, {
          candidateSha: scope.candidateSha,
          profile: scope.profile,
          scopeSha256: scope.scopeSha256,
        });
      }
    }
  }

  return [...keys.entries()].map(([key, identity]) => {
    const perCase = cases.map((caseResult) => {
      if (!caseResult.requiresD2Report) {
        return {
          caseId: caseResult.caseId,
          formalStatus: "not_applicable",
          needsRetest: false,
          fullyAccepted: false,
          gaps: [],
        };
      }
      const match = caseResult.byScope.find(
        (scope) =>
          scopeIdentity(
            scope.candidateSha,
            scope.profile,
            scope.scopeSha256,
          ) === key,
      );
      if (!match) {
        return {
          caseId: caseResult.caseId,
          formalStatus: "not_run",
          needsRetest: true,
          fullyAccepted: false,
          gaps: [],
        };
      }
      return {
        caseId: caseResult.caseId,
        formalStatus: match.latestFormalStatus,
        needsRetest: match.needsRetest,
        fullyAccepted: match.fullyAccepted,
        gaps: match.gaps,
      };
    });
    const counts = Object.fromEntries(FORMAL_STATUSES.map((s) => [s, 0]));
    for (const entry of perCase) counts[entry.formalStatus] += 1;
    return {
      ...identity,
      denominator: perCase.length,
      counts,
      cases: perCase,
    };
  });
}

/**
 * Pure reconciliation of per-attempt voice milestone results against the
 * existing `loadCaseMap()` denominator and the `validateBundle` evidence
 * contract. Every one of the case map's cases is always present in the
 * result, including cases with zero attempts. Every attempt for a case is
 * retained in arrival order, grouped (never merged) by the exact candidate
 * SHA/profile/scope it ran under; a later attempt never replaces or removes
 * an earlier one, and the function performs no I/O beyond reading the
 * canonical case-map fixture (via `loadCaseMap()`, for denominator
 * cross-checking), and performs no scheduling, self assignment or self
 * approval.
 *
 * This is the only entry point a formal report may use. `caseMap` must
 * always be (or exactly match) the real canonical 86-case fixture from
 * `loadCaseMap()`; dropping `fixture` or supplying any other self-made map
 * is always rejected, never silently accepted as a narrower denominator.
 */
export function reconcileMilestoneEvidence(caseMap, attempts) {
  return reconcile(caseMap, attempts, true);
}

/**
 * Test-only variant of `reconcileMilestoneEvidence` that skips the
 * canonical-fixture requirement (a case map still has its own aggregate
 * `coverage` self-consistency checked, and any `fixture` it does supply is
 * still cross-checked against `loadCaseMap()`). This exists solely so unit
 * tests can exercise non-denominator reconciliation behavior -- outcome
 * mapping, per-scope grouping, remediation/retest verification, artifact
 * binding -- against small synthetic case maps. No formal-report call site
 * may use this function; only `reconcileMilestoneEvidence` above may.
 */
export function reconcileMilestoneEvidenceForTesting(caseMap, attempts) {
  return reconcile(caseMap, attempts, false);
}

function reconcile(caseMap, attempts, requireCanonicalFixture) {
  check(
    plainObject(caseMap) &&
      Array.isArray(caseMap.cases) &&
      caseMap.cases.length > 0,
    "caseMap",
    "invalid_case_map",
  );
  check(Array.isArray(attempts), "attempts", "invalid_attempts_list");
  validateCaseMapDenominator(caseMap, requireCanonicalFixture);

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

  state.latestEntryByCandidateProfileCase = buildLatestEntryIndex(state);
  const retestGroups = buildRetestIndex(state);
  const cases = [...state.caseEntries.entries()].map(([caseId, caseEntry]) => {
    const requiresD2Report = caseRequiresD2Report(caseEntry);
    const history = withRetestVerification(
      [...state.caseHistories.get(caseId)].sort((a, b) =>
        a.attemptedAt < b.attemptedAt
          ? -1
          : a.attemptedAt > b.attemptedAt
            ? 1
            : 0,
      ),
      retestGroups,
      state,
    );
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
    scopeReports: scopeReports(cases),
    rejected,
  };
}
