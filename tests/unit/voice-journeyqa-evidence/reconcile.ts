import { createRequire } from "node:module";
import { resolve } from "node:path";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import schema from "../../fixtures/voice-customer-service/evidence-record.schema.json";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import w7 from "../../integration/voice-customer-service/w7-journey-geo/case-index.json";

const owner = "VCS-JOURNEYQA-001";
const assigned = catalog.cases.filter(
  (spec) => spec.full_acceptance_owner === owner,
);
const assignedIds = new Set(assigned.map((spec) => spec.case_id));
if (
  assignedIds.size !== assigned.length ||
  assigned.length !== catalog.summary.full_acceptance_owner_counts[owner]
) {
  throw new Error("Inconsistent VCS-JOURNEYQA-001 assignments in cases-86");
}
type Journey = (typeof assigned)[number];

// The locked pnpm tree includes both Ajv 6 and 8. Use ajv-formats' own
// Draft 2020-12 capable peer, including date-time validation.
const requireModule = createRequire(import.meta.url);
const formats = requireModule.resolve("ajv-formats", {
  paths: [resolve("node_modules/.pnpm")],
});
const Ajv2020 = createRequire(formats)("ajv/dist/2020");
const ajv = new Ajv2020({ strictTypes: false });
requireModule(formats)(ajv);
const validateRecord: {
  (value: unknown): value is EvidenceRecord;
  errors: unknown;
} = ajv.compile(schema);

interface Ledger {
  readonly frozen_candidate_f_sha: string | null;
  readonly frozen_candidate_f_manifest_ref: string | null;
  readonly records: readonly unknown[];
}

// Supply these independently from the authorized F manifest and controlled
// receipts. An unresolved reference must return undefined, never the claim
// from the ledger itself. No artifact contents or external I/O are needed here.
export interface FrozenCandidate {
  sha: string;
  manifestRef: string;
  providerProfileVersion: string;
  promptVersion: string;
  artifactSha256(
    caseId: string,
    kind: string,
    immutableRef: string,
  ): string | undefined;
}

// W7 describes partial D1 obligations only. Never take case membership or
// execution results from the index (which also includes other owners).
function dbObligation(spec: Journey) {
  const required = spec.required_evidence_levels.includes("D1_real_db");
  const rows = w7.cases.filter((row) => row.case_id === spec.case_id);
  if (
    rows.length !== (required ? 1 : 0) ||
    (required &&
      rows[0]?.db_obligation !== spec.expected_effects.domain_and_db_receipt)
  ) {
    throw new Error(`W7 DB obligation mismatch for ${spec.case_id}`);
  }
  return rows[0]?.db_obligation ?? null;
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function matchesFreeze(
  ledger: Ledger,
  frozen: FrozenCandidate | null,
): frozen is FrozenCandidate {
  return (
    frozen !== null &&
    new RegExp(schema.properties.candidate_sha.pattern).test(frozen.sha) &&
    frozen.sha === ledger.frozen_candidate_f_sha &&
    nonblank(frozen.manifestRef) &&
    frozen.manifestRef === ledger.frozen_candidate_f_manifest_ref &&
    nonblank(frozen.providerProfileVersion) &&
    nonblank(frozen.promptVersion) &&
    typeof frozen.artifactSha256 === "function"
  );
}

function sameSet(actual: string[], expected: string[]) {
  return (
    actual.length === expected.length &&
    expected.every((value) => actual.includes(value))
  );
}

// Only project fields consumed after schema validation.
type EvidenceRecord = Record<string, unknown> & {
  full_acceptance_owner: string;
  candidate_sha: string | null;
  requirement_ids: string[];
  required_evidence_levels: string[];
} & (
    | PassedEvidence
    | {
        status: "blocked" | "failed" | "not_run" | "not_applicable";
        reviewer: { verdict: string } | null;
      }
  );

interface PassedEvidence {
  status: "passed";
  executed_at: string;
  scope: {
    product_ref: string;
    line_ref: string | null;
    language_stratum: string | null;
    provider_profile_version: string | null;
    prompt_version: string | null;
    tool_schema_version: string;
  };
  evidence_class: string;
  artifacts: {
    kind: string;
    immutable_ref: string;
    sha256: string;
    storage_tier: string;
    pii_redacted: boolean;
  }[];
  observed_effects: {
    dialogue_summary: string;
    tool_calls_observed: string[];
    domain_receipts_verified: string[];
    media_and_handoff_verified: string | null;
    negative_assertions_checked: string[];
    discrepancies: string[];
  };
  reviewer: { reviewer_id: string; review_role: string; reviewed_at: string };
  full_service_still_unverified: boolean;
}

function negativeAssertionKeys(spec: Journey) {
  return spec.negative_cases.map((_, index) => `negative_${index + 1}`);
}

function checkNegativeAssertions(
  entries: readonly string[],
  expectedKeys: readonly string[],
) {
  const expected = new Set(expectedKeys);
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") return false;
    const trimmed = entry.trim();
    if (!trimmed) return false;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return false;
    const key = trimmed.slice(0, eq);
    const value = trimmed.slice(eq + 1).trim();
    if (!expected.has(key) || seen.has(key) || value !== "pass") return false;
    seen.add(key);
  }
  return seen.size === expected.size;
}

function passedGaps(
  spec: Journey,
  record: PassedEvidence,
  frozen: FrozenCandidate,
) {
  const { scope, artifacts, observed_effects: effects, reviewer } = record;
  const levels = spec.required_evidence_levels;
  const telephony = levels.includes("D3_live_telephony_pstn");
  const human = levels.includes("D3_human_audio_stratified");
  const db = levels.includes("D1_real_db");
  const gaps: string[] = [];
  if (record.full_service_still_unverified) gaps.push("still_unverified");
  const executedAt =
    typeof record.executed_at === "string"
      ? Date.parse(record.executed_at)
      : Number.NaN;
  const reviewedAt =
    typeof reviewer.reviewed_at === "string"
      ? Date.parse(reviewer.reviewed_at)
      : Number.NaN;
  if (
    !nonblank(reviewer.reviewer_id) ||
    reviewer.review_role === "release_operator" ||
    !(reviewedAt >= executedAt)
  )
    gaps.push("reviewer");
  if (
    !nonblank(scope.product_ref) ||
    (telephony && !nonblank(scope.line_ref)) ||
    scope.language_stratum !== spec.stratification.language_stratum
  )
    gaps.push("scope");
  if (
    scope.provider_profile_version !== frozen.providerProfileVersion ||
    scope.prompt_version !== frozen.promptVersion ||
    scope.tool_schema_version !== catalog.tool_contract_version
  )
    gaps.push("scope_version");

  const expectedClass = human
    ? "human_audio_eval"
    : telephony
      ? "live_pstn_telephony"
      : "live_provider";
  if (record.evidence_class !== expectedClass) gaps.push("evidence_class");
  if (
    !nonblank(effects.dialogue_summary) ||
    !effects.tool_calls_observed.some(nonblank) ||
    !checkNegativeAssertions(
      effects.negative_assertions_checked,
      negativeAssertionKeys(spec),
    ) ||
    effects.discrepancies.length ||
    (db && !effects.domain_receipts_verified.some(nonblank)) ||
    (telephony && !nonblank(effects.media_and_handoff_verified))
  )
    gaps.push("observed_effects");

  for (const artifact of artifacts) {
    const { kind, immutable_ref: ref, storage_tier: tier } = artifact;
    if (
      !nonblank(ref) ||
      (tier === "repo_redacted_summary" && !artifact.pii_redacted) ||
      (kind === "controlled_audio_recording" &&
        tier !== "controlled_external_evidence_store") ||
      frozen.artifactSha256(spec.case_id, kind, ref) !== artifact.sha256
    ) {
      gaps.push(`artifact:${kind}`);
    }
  }
  const has = (kind: string) => artifacts.some((item) => item.kind === kind);
  if (!has("tool_execution_trace") && !has("hosted_workflow_run"))
    gaps.push("tool_execution_trace");
  if (db && !has("db_receipt_snapshot")) gaps.push("db_receipt_snapshot");
  if (
    telephony &&
    !has("media_handoff_proof") &&
    !has("controlled_audio_recording")
  )
    gaps.push("media_handoff_proof");
  if (human) {
    if (!has("controlled_audio_recording"))
      gaps.push("controlled_audio_recording");
    if (!has("human_rater_sheet")) gaps.push("human_rater_sheet");
  }
  return gaps;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read-only reconciliation for Claude2 on VCS-JOURNEYQA-001. Even a complete
 * report cannot grant acceptance or verify the contents of live evidence. */
export function reconcileJourneyEvidence(
  ledger: Ledger = initial,
  frozen: FrozenCandidate | null = null,
) {
  const candidate = matchesFreeze(ledger, frozen) ? frozen : null;
  const ledgerGaps: string[] = [];
  if (!candidate) ledgerGaps.push("frozen_candidate");
  const byId = new Map<string, Record<string, unknown>[]>();
  for (const row of ledger.records) {
    if (!isObject(row) || !nonblank(row.case_id)) {
      ledgerGaps.push("invalid_record");
      continue;
    }
    if (!assignedIds.has(row.case_id)) {
      if (row.full_acceptance_owner === owner)
        ledgerGaps.push(`unexpected:${row.case_id}`);
      continue;
    }
    // Group by canonical ID before checking the claimed owner or version.
    const group = byId.get(row.case_id) ?? [];
    group.push(row);
    byId.set(row.case_id, group);
  }

  const reported = Object.fromEntries(
    schema.properties.status.enum.map((status) => [status, 0]),
  );
  const cases = assigned.map((spec) => {
    const rows = byId.get(spec.case_id) ?? [];
    const row = rows.length === 1 ? rows[0] : undefined;
    const status = nonblank(row?.status) ? row.status : null;
    const gaps: string[] = [];
    const requiredLevels = [...spec.required_evidence_levels];
    const levels = Array.isArray(row?.evidence_levels)
      ? row.evidence_levels
      : [];
    const missingLevels = requiredLevels.filter(
      (level) => !levels.includes(level),
    );
    if (status && Object.hasOwn(reported, status))
      reported[status] = (reported[status] ?? 0) + 1;
    if (!row) {
      gaps.push(rows.length ? "duplicate_record" : "missing_record");
    } else if (!validateRecord(row)) {
      gaps.push(`schema:${ajv.errorsText(validateRecord.errors)}`);
    } else {
      if (row.full_acceptance_owner !== owner) gaps.push("owner");
      if (!sameSet(row.requirement_ids, spec.requirement_ids))
        gaps.push("requirement_ids");
      if (!sameSet(row.required_evidence_levels, requiredLevels))
        gaps.push("required_evidence_levels");
      if (!candidate || row.candidate_sha !== candidate.sha)
        gaps.push("candidate_sha");
      if (row.status !== "passed") {
        gaps.push(`status:${row.status}`);
        if (
          row.status === "not_applicable" &&
          row.reviewer?.verdict !== "approved"
        )
          gaps.push("unapproved_exclusion");
      } else {
        if (missingLevels.length) gaps.push("evidence_levels");
        if (candidate) gaps.push(...passedGaps(spec, row, candidate));
      }
    }
    return {
      caseId: spec.case_id,
      candidateSha: nonblank(row?.candidate_sha) ? row.candidate_sha : null,
      dbObligation: dbObligation(spec),
      requiredLevels,
      status,
      missingLevels,
      gaps,
      passed: gaps.length === 0,
    };
  });
  const passed = cases.filter((item) => item.passed).length;
  return {
    frozenCandidateSha: candidate?.sha ?? null,
    denominator: cases.length,
    reported,
    passed,
    unresolved: cases.length - passed,
    complete: ledgerGaps.length === 0 && passed === cases.length,
    full_service_still_unverified: true,
    ledgerGaps,
    cases,
  };
}
