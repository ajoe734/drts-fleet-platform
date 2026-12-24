import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  VOICE_AGENT_TOOL_NAMES,
  voiceToolOutcomeSchema,
} from "../../../packages/contracts/src/voice-agent-tools";
import manifest from "../../../docs/03-runbooks/target-voice-customer-service-task-manifest.json";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import schema from "../../fixtures/voice-customer-service/evidence-record.schema.json";
import plan from "../../fixtures/voice-customer-service/stratified-corpus-plan.json";

const owner = "VCS-LANGGEOQA-001";
const load = createRequire(import.meta.url);
// The shared ESM validator ships without declarations. Type its inputs here.
const caseMap: {
  buildCaseMap(
    fixture: typeof catalog,
    owners: typeof manifest.acceptance_case_owners,
  ): unknown;
} = load("../../e2e/voice-audio/case-map/case-map.mjs");

// Use the existing offline validator for the 86 unique IDs, layers and owners.
// Membership and applicability must never depend on the submitted records.
caseMap.buildCaseMap(catalog, manifest.acceptance_case_owners);
const assigned = catalog.cases.filter(
  (spec) => spec.full_acceptance_owner === owner,
);
type Spec = (typeof assigned)[number];
const ids = new Set(assigned.map((spec) => spec.case_id));

interface Ledger {
  readonly frozen_candidate_f_sha: string | null;
  readonly frozen_candidate_f_manifest_ref: string | null;
  readonly records: readonly unknown[];
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function indexRecords(ledger: Ledger) {
  const groups = new Map<string, Record<string, unknown>[]>();
  const ledgerGaps: string[] = [];
  for (const record of ledger.records) {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      ledgerGaps.push("invalid_record");
      continue;
    }
    const row = record as Record<string, unknown>;
    if (!nonblank(row.case_id)) {
      ledgerGaps.push("invalid_case_id");
    } else if (ids.has(row.case_id)) {
      // Include even wrong-owner / stale duplicates. Never pick a winning row.
      const rows = groups.get(row.case_id) ?? [];
      rows.push(row);
      groups.set(row.case_id, rows);
    } else if (row.full_acceptance_owner === owner) {
      ledgerGaps.push(`unexpected:${row.case_id}`);
    }
  }
  return { groups, ledgerGaps };
}

function obligations(spec: Spec) {
  return {
    caseId: spec.case_id,
    language: spec.stratification.language_stratum,
    fixtureSource: spec.data_provenance.synthetic_or_human,
    requiredEvaluator: spec.required_environment.human_evaluator,
    requiredLevels: [...spec.required_evidence_levels],
    criticalEvidenceKeys: [...spec.critical_evidence_keys],
    applicable: applicability(spec),
  };
}

// Draft 2020-12 with date-time checks. Resolve the locked ajv-formats peer
// (Ajv 8) in this pnpm workspace, which also has Ajv 6.
const formats = load.resolve("ajv-formats", {
  paths: [resolve("node_modules/.pnpm")],
});
const Ajv2020 = createRequire(formats)("ajv/dist/2020");
const ajv = new Ajv2020({ strictTypes: false });
load(formats)(ajv);
const validate: {
  (row: unknown): row is EvidenceRecord;
  errors: unknown;
} = ajv.compile(schema);

// Only the projection consumed after checking the complete formal schema.
interface EvidenceRecord {
  full_acceptance_owner: string;
  requirement_ids: string[];
  required_evidence_levels: string[];
  status: string;
  candidate_sha: string | null;
  executed_at: string | null;
  scope: Record<string, string | null>;
  evidence_levels: string[];
  evidence_class: string | null;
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
  } | null;
  reviewer: {
    reviewer_id: string;
    review_role: string;
    reviewed_at: string;
    verdict: string;
  } | null;
  blocker: { reason: string } | null;
  full_service_still_unverified: boolean;
}

export type EvidenceArtifact = EvidenceRecord["artifacts"][number];

const metrics = [
  "understanding",
  "output",
  "critical_readback",
  "location",
  "pickup_qualification",
] as const;
type Metric = (typeof metrics)[number];
const sources = ["human", "synthetic", "replay", "missing"] as const;
type Source = (typeof sources)[number];
const humanLevel = "D3_human_audio_stratified";
const pstnLevel = "D3_live_telephony_pstn";
const protocol = plan.human_annotation_and_adjudication_protocol;

// Case-level diagnostics for the 19 assignments. Output
// includes appropriate fallback (M07). Only M06 tests native output quality.
// A confirmation/correction or explicit critical-field check needs readback.
// Include negative pickup decisions alongside successful booking scenarios.
function applicability(spec: Spec): Record<Metric, boolean> {
  const { expected_tools: tools, expected_proposal_effects: effects } =
    spec.reproducible_inputs;
  const tasks = spec.stratification.task_types;
  const speech = spec.reproducible_inputs.turns_or_steps.some(
    (step) =>
      step.modality === "audio_speech" ||
      step.modality === "stratified_human_audio_batch",
  );
  return {
    understanding: speech,
    output: speech,
    critical_readback:
      tools.includes("present_confirmation") ||
      tools.includes("respond_to_confirmation") ||
      tasks.includes("critical_fields_taiwanese"),
    location: tools.includes("resolve_location"),
    pickup_qualification:
      effects.some((effect) => effect === "create_booking") ||
      tasks.includes("poi_centroid_vs_pickup_point") ||
      tasks.includes("geo_not_found_and_honest_uncertainty") ||
      tasks.includes("geo_typed_clue_delta"),
  };
}

// A projection supplied by the authorized evidence reader, never fields
// added to ledger records. Return undefined for any unverifiable reference.
// Only explicit adjudicated findings can supply measurements. A case verdict
// and the synthetic seed plan cannot supply a dimension score.
export interface ArtifactReceipt {
  candidate_sha: string;
  case_id: string;
  kind: string;
  sha256: string;
  critical_evidence_keys?: readonly string[];
  evidence_levels?: readonly string[];
  measurements?: Partial<Record<Metric, boolean>>;
  // Input provenance from the execution trace, referring to the caller audio.
  provenance?: {
    synthetic_or_human: "synthetic" | "human";
    modality_origin: string;
    replay: boolean;
    real_human_audio_acquired: boolean;
    consent_and_license_status: string;
    annotation_status: string;
    partition: string;
    audio_sha256: string | null;
  };
  // Controlled rater sheet, including the actual output audio for M06.
  audio_sha256?: string;
  raters?: readonly {
    reviewer_id: string;
    qualification: string;
    double_blind: boolean;
    intelligibility?: number;
    naturalness?: number;
    critical_content_fidelity?: number;
    critical_distortion?: boolean;
  }[];
  // M05 per-stratum results from the controlled holdout report.
  strata?: readonly {
    stratum_id: string;
    human_samples: number;
    distinct_speakers: number;
    minimum_raters_per_sample: number;
    excluded_samples_count: number;
  }[];
}

export interface FrozenCandidate {
  sha: string;
  manifestRef: string;
  providerProfileVersion: string;
  promptVersion: string;
  // Lookup against independently checked consent receipts for this F.
  isConsentCurrent(
    caseId: string,
    audioSha256: string,
    licenseRef: string,
  ): boolean;
  resolveArtifact(
    caseId: string,
    kind: string,
    immutableRef: string,
  ): ArtifactReceipt | undefined;
}

function matchesFreeze(
  ledger: Ledger,
  frozen: FrozenCandidate | null,
): frozen is FrozenCandidate {
  return (
    !!frozen &&
    nonblank(frozen.sha) &&
    new RegExp(schema.properties.candidate_sha.pattern).test(frozen.sha) &&
    ledger.frozen_candidate_f_sha === frozen.sha &&
    nonblank(frozen.manifestRef) &&
    ledger.frozen_candidate_f_manifest_ref === frozen.manifestRef &&
    nonblank(frozen.providerProfileVersion) &&
    nonblank(frozen.promptVersion) &&
    typeof frozen.resolveArtifact === "function"
  );
}

function receiptsFor(
  caseId: string,
  record: EvidenceRecord,
  frozen: FrozenCandidate,
  gaps: string[],
) {
  const seen = new Set<string>();
  const receipts: ArtifactReceipt[] = [];
  for (const {
    kind,
    immutable_ref: ref,
    storage_tier,
    pii_redacted,
    sha256,
  } of record.artifacts) {
    const receipt = frozen.resolveArtifact(caseId, kind, ref);
    if (
      !nonblank(ref) ||
      seen.has(ref) ||
      !receipt ||
      receipt.case_id !== caseId ||
      receipt.kind !== kind ||
      receipt.candidate_sha !== frozen.sha ||
      receipt.sha256 !== sha256 ||
      (storage_tier === "repo_redacted_summary" && !pii_redacted) ||
      (kind === "controlled_audio_recording" &&
        storage_tier !== "controlled_external_evidence_store")
    ) {
      gaps.push(`artifact:${kind}`);
    } else {
      receipts.push(receipt);
    }
    seen.add(ref);
  }
  return receipts;
}

function inputSource(provenance: ArtifactReceipt["provenance"]): Source {
  if (!provenance) return "missing";
  if (
    provenance.synthetic_or_human === "synthetic" ||
    ["synthetic_text_script", "synthetic_tts_audio"].includes(
      provenance.modality_origin,
    )
  )
    return "synthetic";
  if (
    provenance.synthetic_or_human !== "human" ||
    !["human_pstn_recording", "human_studio_recording"].includes(
      provenance.modality_origin,
    ) ||
    provenance.real_human_audio_acquired !== true
  )
    return "missing";
  if (provenance.replay === true) return "replay";
  return provenance.replay === false &&
    provenance.modality_origin === "human_pstn_recording"
    ? "human"
    : "missing";
}

function checkCohort(sheet: ArtifactReceipt | undefined, gaps: string[]) {
  const strata = sheet?.strata ?? [];
  for (const required of plan.mandatory_language_strata) {
    const matches = strata.filter(
      (entry) => entry.stratum_id === required.stratum_id,
    );
    const row = matches[0];
    if (
      !row ||
      matches.length !== 1 ||
      row.excluded_samples_count !== 0 ||
      !Number.isInteger(row.human_samples) ||
      row.human_samples < required.min_holdout_samples_required ||
      !Number.isInteger(row.distinct_speakers) ||
      row.distinct_speakers < required.min_distinct_speakers_required ||
      row.distinct_speakers > row.human_samples ||
      !Number.isInteger(row.minimum_raters_per_sample) ||
      row.minimum_raters_per_sample < protocol.minimum_raters_per_holdout_sample
    )
      gaps.push(`insufficient:${required.stratum_id}`);
  }
}

function checkRatings(
  expected: ReturnType<typeof obligations>,
  sheet: ArtifactReceipt | undefined,
  audio: Set<string>,
  inputHash: string | null | undefined,
  gaps: string[],
) {
  const evaluator = expected.requiredEvaluator;
  const native = evaluator === "required_native_taiwanese_output_raters";
  if (
    !sheet?.audio_sha256 ||
    !audio.has(sheet.audio_sha256) ||
    (native
      ? sheet.audio_sha256 === inputHash
      : sheet.audio_sha256 !== inputHash)
  )
    gaps.push("rated_audio");
  const raters = sheet?.raters ?? [];
  const ids = new Set(
    raters.map((rater) =>
      nonblank(rater.reviewer_id) ? rater.reviewer_id.trim() : "",
    ),
  );
  if (
    ids.size < protocol.minimum_raters_per_holdout_sample ||
    ids.size !== raters.length ||
    ids.has("") ||
    !raters.every(
      (rater) =>
        rater.double_blind === true && rater.qualification === evaluator,
    )
  )
    gaps.push("dual_raters");
  if (expected.language === "multi_stratum_cohort") checkCohort(sheet, gaps);
}

function hasOutputScores(sheet: ArtifactReceipt | undefined) {
  const { scale_min, scale_max } = protocol.taiwanese_output_rubric;
  return sheet?.raters?.every(
    (rater) =>
      typeof rater.critical_distortion === "boolean" &&
      [
        rater.intelligibility,
        rater.naturalness,
        rater.critical_content_fidelity,
      ].every(
        (score) =>
          typeof score === "number" && score >= scale_min && score <= scale_max,
      ),
  );
}

function negativeAssertionKeys(spec: Spec) {
  return spec.negative_cases.map((_, index) => `negative_${index + 1}`);
}

function checkNegativeAssertions(
  entries: readonly string[],
  expectedKeys: readonly string[],
  allowFail: boolean,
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
    if (!expected.has(key) || seen.has(key)) return false;
    if (value !== "pass" && !(allowFail && value === "fail")) return false;
    seen.add(key);
  }
  return seen.size === expected.size;
}

const validToolNames = new Set<string>(VOICE_AGENT_TOOL_NAMES);

// Only tools explicitly written as optional branches in cases-86.json may be omitted:
// - VA-G06: turns_or_steps[1] ("提重試／分享位置／人工協調"),
//   expected_effects.dialogue_and_audio ("自然詢問附近可見路名／地標、可用位置分享或人工協助"),
//   expected_effects.media_and_handoff ("不適用。").
const optionalExpectedTools: Readonly<Record<string, readonly string[]>> = {
  "VA-G06": ["request_handoff"],
};

function unwrapMarkdown(text: string): string {
  return text
    .trim()
    .replace(/^(`{1,3}|\*{1,3}|_{1,3})(.+)\1$/, "$2")
    .trim();
}

function parseToolCall(
  entry: string,
): { name: string; args: string; outcome: string } | null {
  if (typeof entry !== "string") return null;
  const text = unwrapMarkdown(entry);
  if (!text) return null;
  const name = text.split(/[(:=]/, 1)[0]!;
  let rest = text.slice(name.length);
  let args = "";
  if (rest.startsWith("(")) {
    let depth = 0;
    let end = 0;
    do {
      if (rest[end] === "(") depth++;
      if (rest[end] === ")") depth--;
      end++;
    } while (depth > 0 && end < rest.length);
    if (depth > 0) return null;
    args = rest.slice(1, end - 1);
    rest = rest.slice(end);
  }
  rest = rest.trim();
  if (!rest || (rest[0] !== "=" && rest[0] !== ":")) return null;
  const trimmedName = name.trim();
  const outcome = unwrapMarkdown(rest.slice(1));
  if (!trimmedName || !outcome) return null;
  return { name: trimmedName, args, outcome };
}

function qualifyingToolOutcomes(spec: Spec, tool: string): Set<string> {
  const {
    allowed_error_codes: allowedErrorCodes,
    expected_proposal_effects: effects,
  } = spec.reproducible_inputs;
  if (tool === "resolve_location") {
    if (effects.some((effect) => effect === "create_booking"))
      return new Set(["ok"]);
    if (spec.case_id === "VA-G06") {
      return new Set(["needs_input", "unavailable", ...allowedErrorCodes]);
    }
    const qualifying = new Set<string>(["ok", ...allowedErrorCodes]);
    if (allowedErrorCodes.some((code) => code === "LOCATION_AMBIGUOUS"))
      qualifying.add("needs_input");
    if (
      allowedErrorCodes.some((code) =>
        [
          "PICKUP_NOT_SERVICEABLE",
          "PROPOSAL_EXPIRED",
          "RESOURCE_NOT_ACCESSIBLE",
        ].includes(code),
      )
    )
      qualifying.add("rejected");
    return qualifying;
  }
  if (tool === "prepare_booking") {
    if (spec.case_id === "VA-G11") {
      return new Set([
        "ok",
        "needs_confirmation",
        "needs_input",
        "rejected",
        ...allowedErrorCodes,
      ]);
    }
    return new Set(["ok", "needs_confirmation"]);
  }
  if (tool === "prepare_booking_change" || tool === "present_confirmation")
    return new Set(["ok", "needs_confirmation"]);
  if (tool === "respond_to_confirmation" || tool === "request_handoff")
    return new Set(["ok"]);
  return new Set(["ok"]);
}

function checkToolCalls(spec: Spec, entries: readonly string[]): boolean {
  const validCaseOutcomes = new Set<string>([
    ...voiceToolOutcomeSchema.options,
    ...spec.reproducible_inputs.allowed_error_codes,
  ]);
  const byTool = new Map<string, string[]>();
  for (const entry of entries) {
    const parsed = parseToolCall(entry);
    if (
      !parsed ||
      !validToolNames.has(parsed.name) ||
      !validCaseOutcomes.has(parsed.outcome)
    )
      return false;
    const outcomes = byTool.get(parsed.name) ?? [];
    outcomes.push(parsed.outcome);
    byTool.set(parsed.name, outcomes);
  }
  const optional = new Set(optionalExpectedTools[spec.case_id] ?? []);
  const requiredTools = spec.reproducible_inputs.expected_tools.filter(
    (tool) => !optional.has(tool),
  );
  for (const tool of requiredTools) {
    const outcomes = byTool.get(tool) ?? [];
    const qualifying = qualifyingToolOutcomes(spec, tool);
    if (!outcomes.some((outcome) => qualifying.has(outcome))) return false;
  }
  return true;
}

function checkExecution(
  expected: ReturnType<typeof obligations>,
  spec: Spec,
  row: EvidenceRecord,
  frozen: FrozenCandidate,
  gaps: string[],
) {
  const { scope, observed_effects: effects, reviewer } = row;
  const { requiredLevels, language, requiredEvaluator, applicable } = expected;
  const pstn = requiredLevels.includes(pstnLevel);
  const human = requiredLevels.includes(humanLevel);
  const db = requiredLevels.includes("D1_real_db");
  const expectedClass = human
    ? "human_audio_eval"
    : pstn
      ? "live_pstn_telephony"
      : "live_provider";
  if (row.evidence_class !== expectedClass) gaps.push("evidence_class");
  if (
    !row.executed_at ||
    !nonblank(scope.product_ref) ||
    (pstn && !nonblank(scope.line_ref)) ||
    scope.language_stratum !== language ||
    scope.provider_profile_version !== frozen.providerProfileVersion ||
    scope.prompt_version !== frozen.promptVersion ||
    scope.tool_schema_version !== catalog.tool_contract_version
  )
    gaps.push("execution_scope");
  const reviewerRole =
    requiredEvaluator === "automated_and_reviewer_audit"
      ? "independent_agent_reviewer"
      : requiredEvaluator === "required_native_taiwanese_output_raters"
        ? "native_taiwanese_rater"
        : "human_domain_evaluator";
  const executedAt = row.executed_at ? Date.parse(row.executed_at) : Number.NaN;
  const reviewedAt = reviewer?.reviewed_at
    ? Date.parse(reviewer.reviewed_at)
    : Number.NaN;
  if (
    !nonblank(reviewer?.reviewer_id) ||
    reviewer?.review_role !== reviewerRole ||
    !(reviewedAt >= executedAt) ||
    (row.status === "failed" && reviewer.verdict !== "rejected")
  )
    gaps.push("reviewer");
  if (
    !effects ||
    !nonblank(effects.dialogue_summary) ||
    (row.status === "passed" &&
      !checkToolCalls(spec, effects.tool_calls_observed)) ||
    !checkNegativeAssertions(
      effects.negative_assertions_checked,
      negativeAssertionKeys(spec),
      row.status === "failed",
    ) ||
    (db && !effects.domain_receipts_verified.some(nonblank)) ||
    (pstn && !nonblank(effects.media_and_handoff_verified))
  )
    gaps.push("observed_effects");

  const receipts = receiptsFor(expected.caseId, row, frozen, gaps);
  const one = (kind: string) => {
    const matches = receipts.filter((receipt) => receipt.kind === kind);
    if (matches.length === 1) return matches[0];
    gaps.push(kind);
  };
  const trace = one("tool_execution_trace");
  const media = pstn ? one("media_handoff_proof") : undefined;
  const sheet = human ? one("human_rater_sheet") : undefined;
  const proof: Record<string, ArtifactReceipt | undefined> = {
    D1_contract_unit: trace,
    D1_real_db: db ? one("db_receipt_snapshot") : undefined,
    D2_formal_composition_live_provider: trace,
    [pstnLevel]: media,
    [humanLevel]: sheet,
  };
  const input = trace?.provenance;
  const source = inputSource(input);
  const audio = new Set(
    receipts
      .filter((r) => r.kind === "controlled_audio_recording")
      .map((r) => r.sha256),
  );
  if (
    !input ||
    source === "missing" ||
    !nonblank(input.consent_and_license_status) ||
    (pstn && source !== "human") ||
    (source === "synthetic" && input.real_human_audio_acquired !== false) ||
    (input.synthetic_or_human === "human" &&
      (!input.audio_sha256 ||
        !audio.has(input.audio_sha256) ||
        frozen.isConsentCurrent?.(
          expected.caseId,
          input.audio_sha256,
          input.consent_and_license_status,
        ) !== true)) ||
    (human &&
      (input.partition !== "final_holdout" ||
        input.annotation_status !== "adjudicated_dual_rater"))
  )
    gaps.push("provenance");
  if (human) checkRatings(expected, sheet, audio, input?.audio_sha256, gaps);

  const keys = new Set(receipts.flatMap((r) => r.critical_evidence_keys ?? []));
  for (const level of requiredLevels)
    if (
      !row.evidence_levels.includes(level) ||
      !proof[level]?.evidence_levels?.includes(level)
    )
      gaps.push(`level:${level}`);
  for (const key of expected.criticalEvidenceKeys)
    if (!keys.has(key)) gaps.push(`critical:${key}`);

  const measurements: Partial<Record<Metric, boolean>> = {};
  if (gaps.length) return { source, measurements };

  // Only the corresponding verified projection can establish each result.
  // A missing dimension does not erase measurements of its siblings.
  const speech = human ? sheet : media;
  const evidence = {
    understanding: speech,
    output: speech,
    critical_readback: media,
    location: trace,
    pickup_qualification: trace,
  };
  for (const metric of metrics) {
    const value = evidence[metric]?.measurements?.[metric];
    if (applicable[metric] && typeof value === "boolean")
      measurements[metric] = value;
  }
  if (requiredEvaluator === "required_native_taiwanese_output_raters") {
    if (!hasOutputScores(sheet)) {
      gaps.push("output_rubric");
      delete measurements.output;
    } else if (sheet?.raters?.some((r) => r.critical_distortion)) {
      measurements.output = false;
    }
  }
  return { source, measurements };
}

function sameMembers(actual: string[], expected: string[]) {
  return (
    actual.length === expected.length &&
    expected.every((item) => actual.includes(item))
  );
}

function checkCase(
  spec: Spec,
  rows: Record<string, unknown>[],
  frozen: FrozenCandidate | null,
) {
  const row = rows.length === 1 ? rows[0] : undefined;
  const expected = obligations(spec);
  const gaps: string[] = [];
  let source: Source = "missing";
  let measurements: Partial<Record<Metric, boolean>> = {};
  let blocker: string | null = null;
  let reviewRole: string | null = null;
  let evidenceClass: string | null = null;
  if (!row) {
    gaps.push(rows.length ? "duplicate_record" : "missing_record");
  } else if (!validate(row)) {
    gaps.push(`schema:${ajv.errorsText(validate.errors)}`);
  } else {
    if (row.full_acceptance_owner !== owner) gaps.push("owner");
    if (!sameMembers(row.requirement_ids, spec.requirement_ids))
      gaps.push("requirement_ids");
    if (
      !sameMembers(row.required_evidence_levels, spec.required_evidence_levels)
    )
      gaps.push("required_evidence_levels");
    if (!frozen || row.candidate_sha !== frozen.sha) gaps.push("candidate_sha");
    if (
      frozen &&
      !gaps.length &&
      (row.status === "passed" || row.status === "failed")
    )
      ({ source, measurements } = checkExecution(
        expected,
        spec,
        row,
        frozen,
        gaps,
      ));
    if (row.status !== "passed") gaps.push(`status:${row.status}`);
    if (row.status === "passed" && row.full_service_still_unverified)
      gaps.push("still_unverified");
    if (row.observed_effects?.discrepancies.length) gaps.push("discrepancies");
    blocker = row.blocker?.reason ?? null;
    reviewRole = row.reviewer?.review_role ?? null;
    evidenceClass = row.evidence_class;
  }
  for (const metric of metrics) {
    if (!expected.applicable[metric]) continue;
    if (measurements[metric] === undefined) gaps.push(`missing:${metric}`);
    else if (!measurements[metric]) gaps.push(`failed:${metric}`);
  }
  const levels = Array.isArray(row?.evidence_levels) ? row.evidence_levels : [];
  return {
    ...expected,
    missingLevels: spec.required_evidence_levels.filter(
      (level) => !levels.includes(level) || gaps.includes(`level:${level}`),
    ),
    candidateSha: nonblank(row?.candidate_sha) ? row.candidate_sha : null,
    status: nonblank(row?.status) ? row.status : null,
    blocker,
    source,
    reviewRole,
    evidenceClass,
    measurements,
    gaps,
    passed: gaps.length === 0,
  };
}

function summarize(cases: ReturnType<typeof checkCase>[]) {
  return metrics.map((metric) => {
    const applicable = cases.filter((item) => item.applicable[metric]);
    const measured = applicable.filter(
      (item) => item.measurements[metric] !== undefined,
    );
    return {
      metric,
      applicable: applicable.length,
      measured: measured.length,
      passed: measured.filter((item) => item.measurements[metric]).length,
      missing: applicable.length - measured.length,
    };
  });
}

/** VCS-LANGGEOQA-001 offline reconciliation only. Even a complete match
 * cannot grant F4, INTEGRATION, human evaluation or 86-case RELEASE. */
export function reconcileLangGeoEvidence(
  ledger: Ledger = initial,
  frozen: FrozenCandidate | null = null,
) {
  const { groups, ledgerGaps } = indexRecords(ledger);
  const candidate = matchesFreeze(ledger, frozen) ? frozen : null;
  if (!candidate) ledgerGaps.push("frozen_candidate");
  const cases = assigned.map((spec) =>
    checkCase(spec, groups.get(spec.case_id) ?? [], candidate),
  );
  const passed = cases.filter((item) => item.passed).length;
  const reported = Object.fromEntries(
    schema.properties.status.enum.map((status) => [
      status,
      cases.filter((item) => item.status === status).length,
    ]),
  );
  const bySource = (items: typeof cases) =>
    sources.map((source) => ({
      source,
      metrics: summarize(items.filter((item) => item.source === source)),
    }));
  // M05 is one multi-stratum case, never five additional successful cases.
  const languages = new Set([
    ...plan.mandatory_language_strata.map((s) => s.stratum_id),
    ...cases.map((item) => item.language),
  ]);
  return {
    frozenCandidateSha: candidate?.sha ?? null,
    denominator: cases.length,
    reported,
    passed,
    unresolved: cases.length - passed,
    complete: !ledgerGaps.length && passed === cases.length,
    full_service_still_unverified: true,
    cases,
    ledgerGaps,
    metrics: summarize(cases),
    bySource: bySource(cases),
    byLanguage: [...languages].map((language) => {
      const group = cases.filter((item) => item.language === language);
      return { language, metrics: summarize(group), bySource: bySource(group) };
    }),
  };
}
