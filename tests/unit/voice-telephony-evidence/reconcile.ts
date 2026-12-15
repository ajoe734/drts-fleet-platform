/**
 * VCS-TELEPHONY-001-DEV: read-only reconciliation for the 13 VCS-TELEPHONY-001
 * acceptance cases (VA-H01..VA-H12, VA-R09) against the canonical fixtures
 * (`tests/fixtures/voice-customer-service/cases-86.json`,
 * `initial-evidence-ledger.json`, `evidence-record.schema.json`) and the
 * `VOICE-W7-HANDOFF-RECOVERY-PG-20261212` DB-overlap matrix
 * (`tests/integration/voice-customer-service/w7-handoff-recovery/case-matrix.json`).
 *
 * This module never mutates those files, the production ledger, or shared
 * validators; it only reads them and checks that candidate evidence records
 * conforming to `evidence-record.schema.json` are internally honest before
 * being reported back to the owner card (VCS-TELEPHONY-001). It does not
 * replace, and is not itself, telephony acceptance evidence.
 */
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// evidence-record.schema.json mirror types
// ---------------------------------------------------------------------------

export type EvidenceLevel =
  | "D0_design"
  | "D1_contract_unit"
  | "D1_real_db"
  | "D2_formal_composition_live_provider"
  | "D3_live_telephony_pstn"
  | "D3_human_audio_stratified"
  | "D4_pilot_cutover";

export type EvidenceClass =
  | null
  | "contract_unit"
  | "real_db"
  | "live_provider"
  | "live_pstn_telephony"
  | "human_audio_eval"
  | "pilot_cutover";

export type EvidenceStatus =
  | "not_run"
  | "blocked"
  | "failed"
  | "passed"
  | "not_applicable";

export interface EvidenceArtifact {
  kind:
    | "dialogue_summary"
    | "controlled_audio_recording"
    | "tool_execution_trace"
    | "db_receipt_snapshot"
    | "media_handoff_proof"
    | "hosted_workflow_run"
    | "human_rater_sheet"
    | "static_audit_report";
  immutable_ref: string;
  sha256: string;
  pii_redacted: boolean;
  storage_tier:
    | "repo_redacted_summary"
    | "controlled_external_evidence_store"
    | "github_hosted_run_artifact";
  time_window_utc?: string | null;
}

export interface EvidenceObservedEffects {
  dialogue_summary: string;
  tool_calls_observed: string[];
  domain_receipts_verified: string[];
  media_and_handoff_verified: string | null;
  negative_assertions_checked: string[];
  discrepancies: string[];
}

export interface EvidenceReviewer {
  reviewer_id: string;
  review_role:
    | "independent_agent_reviewer"
    | "human_domain_evaluator"
    | "native_taiwanese_rater"
    | "release_operator";
  reviewed_at: string;
  verdict: "approved" | "rejected" | "blocked_verified";
}

export interface EvidenceBlocker {
  reason: string;
  unblock_condition: string;
  missing_environment: string[];
}

export interface EvidenceScope {
  product_ref: string | null;
  line_ref: string | null;
  provider_profile_version: string | null;
  prompt_version: string | null;
  tool_schema_version: string | null;
  language_stratum: string | null;
}

export interface EvidenceRecord {
  case_id: string;
  requirement_ids: string[];
  full_acceptance_owner: string;
  required_evidence_levels: EvidenceLevel[];
  status: EvidenceStatus;
  candidate_sha: string | null;
  executed_at: string | null;
  scope: EvidenceScope;
  evidence_levels: EvidenceLevel[];
  evidence_class: EvidenceClass;
  artifacts: EvidenceArtifact[];
  observed_effects: EvidenceObservedEffects | null;
  reviewer: EvidenceReviewer | null;
  blocker: EvidenceBlocker | null;
  not_applicable_scope_justification: string | null;
  full_service_still_unverified: boolean;
}

// ---------------------------------------------------------------------------
// Canonical fixture file shapes (subset of fields this module reads)
// ---------------------------------------------------------------------------

export interface Cases86Case {
  case_id: string;
  full_acceptance_owner: string;
  required_evidence_levels: EvidenceLevel[];
  critical_evidence_keys: string[];
  negative_cases: string[];
  [key: string]: unknown;
}

export interface Cases86File {
  cases: Cases86Case[];
  [key: string]: unknown;
}

export interface LedgerRecord {
  case_id: string;
  status: EvidenceStatus;
  candidate_sha: string | null;
  [key: string]: unknown;
}

export interface InitialEvidenceLedgerFile {
  frozen_candidate_f_sha: string | null;
  frozen_candidate_f_manifest_ref: string | null;
  status_summary?: {
    total: number;
    not_run: number;
    blocked: number;
    failed: number;
    passed: number;
    not_applicable: number;
  };
  records: LedgerRecord[];
  [key: string]: unknown;
}

export interface CaseMatrixEntry {
  case_id: string;
  full_acceptance_owner: string;
  [key: string]: unknown;
}

export interface CaseMatrixFile {
  task_id: string;
  cases: CaseMatrixEntry[];
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Canonical 13-case scope for VCS-TELEPHONY-001
// ---------------------------------------------------------------------------

export const TELEPHONY_OWNER_TASK_ID = "VCS-TELEPHONY-001";

/**
 * Exact expected membership of this task's acceptance cases
 * (docs/04-uat/target-voice-customer-service-acceptance.md, via
 * cases-86.json). Used only to cross-check the owner-filtered result in
 * `selectTelephonyCases` -- never as the primary filter -- so a fixture edit
 * that silently drops, renames, or adds a case to this owner is caught
 * instead of silently producing a smaller or larger denominator.
 */
export const EXPECTED_TELEPHONY_CASE_IDS = [
  "VA-H01",
  "VA-H02",
  "VA-H03",
  "VA-H04",
  "VA-H05",
  "VA-H06",
  "VA-H07",
  "VA-H08",
  "VA-H09",
  "VA-H10",
  "VA-H11",
  "VA-H12",
  "VA-R09",
] as const;

export type TelephonyCaseId = (typeof EXPECTED_TELEPHONY_CASE_IDS)[number];

/**
 * VA-R06 is owned by VCS-INTEGRATION-001 in cases-86.json; it only appears in
 * `w7-handoff-recovery/case-matrix.json` because that DB-overlap matrix also
 * covers VCS-INTEGRATION-001's case. It must never be folded into this task's
 * 13-case denominator.
 */
export const FOREIGN_OWNER_CASE_IDS_SEEN_IN_DB_MATRIX = ["VA-R06"] as const;

/** VA-H03 requires no D1_real_db evidence, so it is the one case absent from
 * the case-matrix.json DB-overlap intersection; its original three-tier
 * requirement must be preserved exactly. */
export const H03_EXPECTED_THREE_TIER: EvidenceLevel[] = [
  "D1_contract_unit",
  "D2_formal_composition_live_provider",
  "D3_live_telephony_pstn",
];

export interface Violation {
  case_id: string | null;
  code: string;
  message: string;
}

export class ReconcileError extends Error {
  violations: Violation[];
  constructor(message: string, violations: Violation[]) {
    super(message);
    this.name = "ReconcileError";
    this.violations = violations;
  }
}

function violation(
  case_id: string | null,
  code: string,
  message: string,
): Violation {
  return { case_id, code, message };
}

// ---------------------------------------------------------------------------
// Read-only fixture loaders
// ---------------------------------------------------------------------------

const DEFAULT_CASES_86_PATH = new URL(
  "../../fixtures/voice-customer-service/cases-86.json",
  import.meta.url,
);
const DEFAULT_LEDGER_PATH = new URL(
  "../../fixtures/voice-customer-service/initial-evidence-ledger.json",
  import.meta.url,
);
const DEFAULT_CASE_MATRIX_PATH = new URL(
  "../../integration/voice-customer-service/w7-handoff-recovery/case-matrix.json",
  import.meta.url,
);

export function loadCases86(
  path: URL | string = DEFAULT_CASES_86_PATH,
): Cases86File {
  return JSON.parse(readFileSync(path, "utf8")) as Cases86File;
}

export function loadInitialEvidenceLedger(
  path: URL | string = DEFAULT_LEDGER_PATH,
): InitialEvidenceLedgerFile {
  return JSON.parse(readFileSync(path, "utf8")) as InitialEvidenceLedgerFile;
}

export function loadCaseMatrix(
  path: URL | string = DEFAULT_CASE_MATRIX_PATH,
): CaseMatrixFile {
  return JSON.parse(readFileSync(path, "utf8")) as CaseMatrixFile;
}

// ---------------------------------------------------------------------------
// Canonical case/ledger selection
// ---------------------------------------------------------------------------

export function selectTelephonyCases(cases86: Cases86File): Cases86Case[] {
  const byOwner = cases86.cases.filter(
    (c) => c.full_acceptance_owner === TELEPHONY_OWNER_TASK_ID,
  );
  const foundIds = [...byOwner.map((c) => c.case_id)].sort();
  const expectedIds = [...EXPECTED_TELEPHONY_CASE_IDS].sort();
  const sameSet =
    foundIds.length === expectedIds.length &&
    foundIds.every((id, i) => id === expectedIds[i]);
  if (!sameSet) {
    throw new ReconcileError(
      "cases-86.json VCS-TELEPHONY-001 owner set no longer matches the frozen 13-case denominator",
      [
        violation(
          null,
          "DENOMINATOR_MISMATCH",
          `expected ${JSON.stringify(expectedIds)}, found ${JSON.stringify(foundIds)}`,
        ),
      ],
    );
  }
  const byId = new Map(byOwner.map((c) => [c.case_id, c]));
  return EXPECTED_TELEPHONY_CASE_IDS.map((id) => byId.get(id)!);
}

export function selectTelephonyLedgerRecords(
  ledger: InitialEvidenceLedgerFile,
): LedgerRecord[] {
  const bySet = new Set<string>(EXPECTED_TELEPHONY_CASE_IDS);
  const records = ledger.records.filter((r) => bySet.has(r.case_id));
  if (records.length !== EXPECTED_TELEPHONY_CASE_IDS.length) {
    const seen = new Set(records.map((r) => r.case_id));
    const missing = EXPECTED_TELEPHONY_CASE_IDS.filter((id) => !seen.has(id));
    throw new ReconcileError(
      "initial-evidence-ledger.json is missing telephony cases",
      missing.map((id) =>
        violation(id, "MISSING_LEDGER_RECORD", `${id} absent from initial ledger`),
      ),
    );
  }
  const byId = new Map(records.map((r) => [r.case_id, r]));
  return EXPECTED_TELEPHONY_CASE_IDS.map((id) => byId.get(id)!);
}

/** Acceptance item 1: all 13 cases must start `not_run` with a null
 * candidate_sha, and the ledger-wide pass count must be zero. */
export function verifyInitialLedgerAllNotRunZeroPassed(
  ledger: InitialEvidenceLedgerFile,
  records: LedgerRecord[],
): Violation[] {
  const violations: Violation[] = [];
  if (ledger.status_summary && ledger.status_summary.passed !== 0) {
    violations.push(
      violation(
        null,
        "NONZERO_PASSED_IN_LEDGER",
        `status_summary.passed=${ledger.status_summary.passed}, expected 0`,
      ),
    );
  }
  for (const r of records) {
    if (r.status !== "not_run") {
      violations.push(
        violation(
          r.case_id,
          "NOT_RUN_LEDGER_VIOLATION",
          `expected status not_run, found ${r.status}`,
        ),
      );
    }
    if (r.candidate_sha !== null) {
      violations.push(
        violation(
          r.case_id,
          "NOT_RUN_LEDGER_VIOLATION",
          `expected candidate_sha null, found ${String(r.candidate_sha)}`,
        ),
      );
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// DB-overlap intersection against case-matrix.json
// ---------------------------------------------------------------------------

export interface DbIntersectionResult {
  intersection12: TelephonyCaseId[];
  excludedThreeTierOnly: TelephonyCaseId;
  excludedForeignOwner: string[];
  violations: Violation[];
}

/** Acceptance item 2: the formal case-matrix.json DB-overlap set intersects
 * this task's 13 cases on exactly 12 (every case except VA-H03), excludes
 * VA-R06 (owned by VCS-INTEGRATION-001), and VA-H03's original three-tier
 * requirement (no D1_real_db) must remain intact. */
export function reconcileDbIntersection(
  telephonyCases: Cases86Case[],
  caseMatrix: CaseMatrixFile,
): DbIntersectionResult {
  const violations: Violation[] = [];
  const matrixIds = new Set(caseMatrix.cases.map((c) => c.case_id));
  const telephonyIds = new Set(telephonyCases.map((c) => c.case_id));

  const intersection = EXPECTED_TELEPHONY_CASE_IDS.filter((id) =>
    matrixIds.has(id),
  );
  const notInMatrix = EXPECTED_TELEPHONY_CASE_IDS.filter(
    (id) => !matrixIds.has(id),
  );

  if (
    intersection.length !== 12 ||
    notInMatrix.length !== 1 ||
    notInMatrix[0] !== "VA-H03"
  ) {
    violations.push(
      violation(
        null,
        "DB_INTERSECTION_SIZE_MISMATCH",
        `expected a 12-case DB intersection excluding only VA-H03, found intersection=${JSON.stringify(
          intersection,
        )} excluded=${JSON.stringify(notInMatrix)}`,
      ),
    );
  }

  const h03 = telephonyCases.find((c) => c.case_id === "VA-H03");
  if (!h03) {
    violations.push(
      violation("VA-H03", "MISSING_CASE", "VA-H03 missing from telephony case set"),
    );
  } else {
    const levels = new Set(h03.required_evidence_levels);
    if (levels.has("D1_real_db")) {
      violations.push(
        violation(
          "VA-H03",
          "H03_UNEXPECTED_DB_REQUIREMENT",
          "VA-H03 required_evidence_levels unexpectedly includes D1_real_db; its original three-tier requirement changed",
        ),
      );
    }
    for (const lvl of H03_EXPECTED_THREE_TIER) {
      if (!levels.has(lvl)) {
        violations.push(
          violation(
            "VA-H03",
            "H03_MISSING_THREE_TIER",
            `VA-H03 missing required evidence level ${lvl}`,
          ),
        );
      }
    }
  }

  const matrixForeignOwned = caseMatrix.cases.filter(
    (c) => !telephonyIds.has(c.case_id),
  );
  const foreignIds = matrixForeignOwned.map((c) => c.case_id);
  for (const id of foreignIds) {
    if (!(FOREIGN_OWNER_CASE_IDS_SEEN_IN_DB_MATRIX as readonly string[]).includes(id)) {
      violations.push(
        violation(
          id,
          "UNEXPECTED_FOREIGN_OWNER_CASE",
          `unexpected foreign-owner case ${id} present in case-matrix.json`,
        ),
      );
    }
  }
  const r06 = caseMatrix.cases.find((c) => c.case_id === "VA-R06");
  if (r06 && r06.full_acceptance_owner === TELEPHONY_OWNER_TASK_ID) {
    violations.push(
      violation(
        "VA-R06",
        "FOREIGN_OWNER_CASE_INCLUDED",
        "VA-R06 is recorded as owned by VCS-TELEPHONY-001 in case-matrix.json; this task's denominator must stay at 13 cases (H01-H12 + R09)",
      ),
    );
  }

  return {
    intersection12: intersection as TelephonyCaseId[],
    excludedThreeTierOnly: "VA-H03",
    excludedForeignOwner: [...foreignIds],
    violations,
  };
}

// ---------------------------------------------------------------------------
// Per-record validation against evidence-record.schema.json invariants
// ---------------------------------------------------------------------------

const ALLOWED_REVIEWER_ROLES_FOR_D3 = new Set<EvidenceReviewer["review_role"]>([
  "independent_agent_reviewer",
  "human_domain_evaluator",
  "native_taiwanese_rater",
]);

function observedTextPool(record: EvidenceRecord): string[] {
  const effects = record.observed_effects;
  if (!effects) return [];
  return [
    ...effects.tool_calls_observed,
    ...effects.domain_receipts_verified,
    ...(effects.media_and_handoff_verified ? [effects.media_and_handoff_verified] : []),
    ...effects.negative_assertions_checked,
  ];
}

function includesAny(pool: string[], needle: string): boolean {
  return pool.some((entry) => entry.includes(needle));
}

export interface ReconcileContext {
  frozenCandidateSha?: string | null;
  frozenCandidateManifestRef?: string | null;
}

/** Acceptance items 3 and 4: for a single candidate evidence record, check
 * the frozen SHA/manifest, reviewer role, required evidence levels,
 * immutable artifact refs, PII masking, and independent-review verdict; and
 * reject missing/duplicate/cross-version/layer-incomplete or queued-only /
 * DB-owner-only fake "connected" evidence. */
export function validateEvidenceRecord(
  caseDef: Cases86Case,
  record: EvidenceRecord,
  context: ReconcileContext = {},
): Violation[] {
  const violations: Violation[] = [];
  const cid = caseDef.case_id;

  if (record.case_id !== cid) {
    violations.push(
      violation(
        cid,
        "CASE_ID_MISMATCH",
        `record case_id ${record.case_id} does not match ${cid}`,
      ),
    );
    return violations;
  }
  if (record.full_acceptance_owner !== TELEPHONY_OWNER_TASK_ID) {
    violations.push(
      violation(
        cid,
        "OWNER_MISMATCH",
        `record full_acceptance_owner ${record.full_acceptance_owner} != ${TELEPHONY_OWNER_TASK_ID}`,
      ),
    );
  }

  const requiredCanonical = new Set(caseDef.required_evidence_levels);
  const requiredRecord = new Set(record.required_evidence_levels);
  const requiredLevelsMatch =
    requiredCanonical.size === requiredRecord.size &&
    [...requiredCanonical].every((lvl) => requiredRecord.has(lvl));
  if (!requiredLevelsMatch) {
    violations.push(
      violation(
        cid,
        "REQUIRED_LEVELS_MISMATCH",
        `record required_evidence_levels ${JSON.stringify(
          record.required_evidence_levels,
        )} != canonical ${JSON.stringify(caseDef.required_evidence_levels)}`,
      ),
    );
  }

  if (record.status !== "passed") {
    if (record.status === "blocked" && !record.blocker) {
      violations.push(
        violation(cid, "BLOCKED_MISSING_BLOCKER", "status blocked but blocker is null"),
      );
    }
    if (record.status === "not_applicable" && !record.not_applicable_scope_justification) {
      violations.push(
        violation(
          cid,
          "NOT_APPLICABLE_MISSING_JUSTIFICATION",
          "status not_applicable but justification is null",
        ),
      );
    }
    return violations;
  }

  // status === "passed": full non-falsifiable invariant chain.
  if (!record.candidate_sha || !/^[a-f0-9]{40}$/.test(record.candidate_sha)) {
    violations.push(
      violation(cid, "MISSING_FROZEN_SHA", "passed record has no valid 40-hex candidate_sha"),
    );
  } else if (
    context.frozenCandidateSha &&
    record.candidate_sha !== context.frozenCandidateSha
  ) {
    violations.push(
      violation(
        cid,
        "CROSS_VERSION_SHA",
        `record candidate_sha ${record.candidate_sha} != frozen ${context.frozenCandidateSha}`,
      ),
    );
  }

  if (context.frozenCandidateManifestRef) {
    const hasManifestRef = record.artifacts.some((a) =>
      a.immutable_ref.includes(context.frozenCandidateManifestRef as string),
    );
    if (!hasManifestRef) {
      violations.push(
        violation(
          cid,
          "MANIFEST_REF_MISMATCH",
          `no artifact immutable_ref references frozen manifest ${context.frozenCandidateManifestRef}`,
        ),
      );
    }
  }

  const haveLevels = new Set(record.evidence_levels);
  for (const lvl of caseDef.required_evidence_levels) {
    if (!haveLevels.has(lvl)) {
      violations.push(
        violation(cid, "MISSING_EVIDENCE_LAYER", `missing required evidence level ${lvl}`),
      );
    }
  }

  if (!record.evidence_class) {
    violations.push(
      violation(cid, "MISSING_EVIDENCE_CLASS", "passed record has null evidence_class"),
    );
  }

  if (record.artifacts.length === 0) {
    violations.push(
      violation(cid, "MISSING_ARTIFACTS", "passed record has zero artifacts"),
    );
  }
  for (const a of record.artifacts) {
    if (!/^[a-f0-9]{64}$/.test(a.sha256)) {
      violations.push(
        violation(cid, "INVALID_ARTIFACT_SHA256", `artifact ${a.kind} has an invalid sha256`),
      );
    }
    if (!a.immutable_ref || a.immutable_ref.length < 5) {
      violations.push(
        violation(cid, "INVALID_ARTIFACT_REF", `artifact ${a.kind} missing immutable_ref`),
      );
    }
    if (
      (a.kind === "controlled_audio_recording" || a.kind === "human_rater_sheet") &&
      a.pii_redacted !== true
    ) {
      violations.push(
        violation(
          cid,
          "MISSING_PII_REDACTION",
          `artifact ${a.kind} must have pii_redacted=true`,
        ),
      );
    }
  }

  const needsD3 =
    caseDef.required_evidence_levels.includes("D3_live_telephony_pstn") ||
    caseDef.required_evidence_levels.includes("D3_human_audio_stratified");
  if (needsD3) {
    const hasControlledExternalMedia = record.artifacts.some(
      (a) =>
        a.storage_tier === "controlled_external_evidence_store" &&
        (a.kind === "controlled_audio_recording" || a.kind === "media_handoff_proof"),
    );
    if (!hasControlledExternalMedia) {
      violations.push(
        violation(
          cid,
          "SYNTHETIC_AS_TELEPHONY",
          "D3 telephony/human-audio evidence level claimed without a controlled_external_evidence_store audio/media artifact; a repo-redacted summary alone cannot stand in for live PSTN/human-audio proof",
        ),
      );
    }
  }

  if (!record.reviewer) {
    violations.push(
      violation(cid, "MISSING_REVIEWER", "passed record has null reviewer"),
    );
  } else {
    if (record.reviewer.verdict !== "approved") {
      violations.push(
        violation(
          cid,
          "REVIEWER_VERDICT_NOT_APPROVED",
          `reviewer verdict ${record.reviewer.verdict} != approved`,
        ),
      );
    }
    if (needsD3 && !ALLOWED_REVIEWER_ROLES_FOR_D3.has(record.reviewer.review_role)) {
      violations.push(
        violation(
          cid,
          "REVIEWER_ROLE_INVALID",
          `review_role ${record.reviewer.review_role} not acceptable for a D3-level case`,
        ),
      );
    }
  }

  if (record.blocker !== null) {
    violations.push(
      violation(cid, "PASSED_WITH_BLOCKER", "status passed but blocker is non-null"),
    );
  }
  if (record.not_applicable_scope_justification !== null) {
    violations.push(
      violation(
        cid,
        "PASSED_WITH_NA_JUSTIFICATION",
        "status passed but not_applicable_scope_justification is non-null",
      ),
    );
  }

  if (!record.observed_effects) {
    violations.push(
      violation(cid, "MISSING_OBSERVED_EFFECTS", "passed record has null observed_effects"),
    );
  } else {
    const pool = observedTextPool(record);
    for (const key of caseDef.critical_evidence_keys) {
      if (!pool.some((entry) => entry.includes(key))) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            `critical_evidence_key "${key}" not referenced in observed_effects`,
          ),
        );
      }
    }
    if (
      record.observed_effects.negative_assertions_checked.length === 0 &&
      caseDef.negative_cases.length > 0
    ) {
      violations.push(
        violation(
          cid,
          "NEGATIVE_ASSERTION_NOT_CHECKED",
          "case defines negative_cases but observed_effects.negative_assertions_checked is empty",
        ),
      );
    }
  }

  violations.push(...validateCaseSpecificEffects(caseDef, record));

  return violations;
}

/** Acceptance item 5: the H03 negated-transfer, H07 media-activation-failure,
 * H08 bidirectional-connected, H09/H12 receipt-retention, H10/H11
 * callback-race, and R09 post-hangup-convergence positive/negative patterns. */
function validateCaseSpecificEffects(
  caseDef: Cases86Case,
  record: EvidenceRecord,
): Violation[] {
  if (record.status !== "passed" || !record.observed_effects) return [];
  const cid = caseDef.case_id;
  const effects = record.observed_effects;
  const pool = observedTextPool(record);
  const violations: Violation[] = [];

  switch (cid) {
    case "VA-H03": {
      if (effects.tool_calls_observed.some((t) => t.includes("request_handoff"))) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H03 expects zero request_handoff calls; a logged request_handoff call means the negated transfer keyword was mishandled as a real transfer request",
          ),
        );
      }
      if (!includesAny(pool, "zero_handoff_queue_record")) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            "VA-H03 passed record must positively attest zero_handoff_queue_record",
          ),
        );
      }
      break;
    }
    case "VA-H07": {
      if (
        includesAny(effects.domain_receipts_verified, "status=connected") ||
        includesAny(effects.tool_calls_observed, "status=connected")
      ) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H07 media-activation failure must never be recorded as connected; agent-answered/bridge-prepared/DB-owner-changed is not activation",
          ),
        );
      }
      if (
        !includesAny(pool, "missing_activation_ack_log") ||
        !includesAny(pool, "zero_dual_audio_proof")
      ) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H07 passed record must retain missing_activation_ack_log and zero_dual_audio_proof evidence, not a bare connected claim",
          ),
        );
      }
      break;
    }
    case "VA-H08": {
      const hasRealAck = includesAny(pool, "real_media_activation_ack");
      const hasBidirectional =
        record.artifacts.some((a) => a.kind === "controlled_audio_recording") ||
        includesAny(pool, "bidirectional_audio_recording_ref");
      if (!hasRealAck || !hasBidirectional) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H08 connected status requires real_media_activation_ack and bidirectional_audio_recording_ref evidence; queue assignment or a DB owner change alone is insufficient",
          ),
        );
      }
      break;
    }
    case "VA-H09":
    case "VA-H12": {
      if (effects.discrepancies.length > 0) {
        violations.push(
          violation(
            cid,
            "RECEIPT_NOT_RETAINED",
            `${cid} requires zero discrepancies to retain the already-accepted receipt; found ${JSON.stringify(
              effects.discrepancies,
            )}`,
          ),
        );
      }
      if (effects.domain_receipts_verified.length === 0) {
        violations.push(
          violation(
            cid,
            "RECEIPT_NOT_RETAINED",
            `${cid} passed record must list the retained receipt in domain_receipts_verified`,
          ),
        );
      }
      break;
    }
    case "VA-H10": {
      if (
        includesAny(effects.tool_calls_observed, "get_order_history") ||
        includesAny(effects.tool_calls_observed, "refund")
      ) {
        violations.push(
          violation(
            cid,
            "CALLBACK_SCOPE_ESCALATION",
            "VA-H10 callback_contact grant must never authorize order history or refund tools",
          ),
        );
      }
      if (!includesAny(pool, "db_durable_callback_receipt")) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H10 passed record must show a DB-durable callback receipt, not an in-memory-only callback",
          ),
        );
      }
      break;
    }
    case "VA-H11": {
      const hasActiveHandoff =
        includesAny(pool, "active_handoff") || includesAny(pool, "connected_handoff");
      const hasCallbackReceipt = includesAny(pool, "callback_receipt");
      if (hasActiveHandoff && hasCallbackReceipt) {
        violations.push(
          violation(
            cid,
            "CALLBACK_RACE_AMBIGUOUS",
            "VA-H11 must never retain both an active/connected handoff and a replacement callback receipt at once",
          ),
        );
      }
      break;
    }
    case "VA-R09": {
      if (
        !includesAny(pool, "call_hangup_and_recording_closure") ||
        !includesAny(pool, "operation_terminal_receipt")
      ) {
        violations.push(
          violation(
            cid,
            "POST_HANGUP_NOT_CONVERGED",
            "VA-R09 passed record must show both recording closure and the accepted operation's terminal receipt after hangup",
          ),
        );
      }
      break;
    }
    default:
      break;
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Batch reconciliation (denominator-preserving)
// ---------------------------------------------------------------------------

export interface BatchReconcileResult {
  byCaseId: Map<string, Violation[]>;
  allViolations: Violation[];
  statusCounts: Record<EvidenceStatus, number>;
}

/** Acceptance item 4: reject a batch of candidate evidence records that is
 * missing a case, duplicates a case, or includes a case outside this task's
 * 13-case scope, while still surfacing every per-case violation. */
export function reconcileEvidenceBatch(
  telephonyCases: Cases86Case[],
  records: EvidenceRecord[],
  context: ReconcileContext = {},
): BatchReconcileResult {
  const violations: Violation[] = [];
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  const counts = new Map<string, number>();
  for (const r of records) {
    counts.set(r.case_id, (counts.get(r.case_id) ?? 0) + 1);
  }
  for (const [id, count] of counts) {
    if (count > 1) {
      violations.push(
        violation(id, "DUPLICATE_CASE", `case ${id} appears ${count} times in the evidence batch`),
      );
    }
    if (!byId.has(id)) {
      violations.push(
        violation(id, "UNKNOWN_CASE", `case ${id} is not part of this task's 13-case scope`),
      );
    }
  }
  for (const id of EXPECTED_TELEPHONY_CASE_IDS) {
    if (!counts.has(id)) {
      violations.push(
        violation(id, "MISSING_CASE", `case ${id} absent from evidence batch; denominator must stay at 13`),
      );
    }
  }

  const byCaseId = new Map<string, Violation[]>();
  const statusCounts: Record<string, number> = {
    not_run: 0,
    blocked: 0,
    failed: 0,
    passed: 0,
    not_applicable: 0,
  };
  for (const r of records) {
    const caseDef = byId.get(r.case_id);
    const recordViolations = caseDef ? validateEvidenceRecord(caseDef, r, context) : [];
    byCaseId.set(r.case_id, recordViolations);
    violations.push(...recordViolations);
    statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
  }

  return {
    byCaseId,
    allViolations: violations,
    statusCounts: statusCounts as Record<EvidenceStatus, number>,
  };
}

// ---------------------------------------------------------------------------
// Single entry point combining the baseline checks (items 1 and 2)
// ---------------------------------------------------------------------------

export interface ReconcileBaselineResult {
  telephonyCases: Cases86Case[];
  ledgerRecords: LedgerRecord[];
  ledgerViolations: Violation[];
  dbIntersection: DbIntersectionResult;
}

export function reconcileCanonicalBaseline(
  cases86: Cases86File = loadCases86(),
  ledger: InitialEvidenceLedgerFile = loadInitialEvidenceLedger(),
  caseMatrix: CaseMatrixFile = loadCaseMatrix(),
): ReconcileBaselineResult {
  const telephonyCases = selectTelephonyCases(cases86);
  const ledgerRecords = selectTelephonyLedgerRecords(ledger);
  const ledgerViolations = verifyInitialLedgerAllNotRunZeroPassed(ledger, ledgerRecords);
  const dbIntersection = reconcileDbIntersection(telephonyCases, caseMatrix);
  return { telephonyCases, ledgerRecords, ledgerViolations, dbIntersection };
}
