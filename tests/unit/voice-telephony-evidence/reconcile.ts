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
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
  requirement_ids: string[];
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
  required_evidence_levels?: EvidenceLevel[];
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

/** Counts occurrences of each case_id in `ids` and reports which of
 * `expected` are absent (count 0) and which are duplicated (count > 1).
 * Must run *before* any Map/Set is built from the same array -- a Set
 * silently dedups, and a Map silently drops all but the last entry for a
 * repeated key, both of which can mask a missing case behind a duplicate of
 * another case without ever changing the array's raw length. */
function detectMissingAndDuplicates(
  ids: string[],
  expected: readonly string[],
): { missing: string[]; duplicates: Array<{ id: string; count: number }> } {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  const missing = expected.filter((id) => !counts.has(id));
  const duplicates = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id, count]) => ({ id, count }));
  return { missing, duplicates };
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
const DEFAULT_EVIDENCE_SCHEMA_PATH = new URL(
  "../../fixtures/voice-customer-service/evidence-record.schema.json",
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
    const { missing, duplicates } = detectMissingAndDuplicates(
      byOwner.map((c) => c.case_id),
      EXPECTED_TELEPHONY_CASE_IDS,
    );
    throw new ReconcileError(
      "cases-86.json VCS-TELEPHONY-001 owner set no longer matches the frozen 13-case denominator",
      [
        violation(
          null,
          "DENOMINATOR_MISMATCH",
          `expected ${JSON.stringify(expectedIds)}, found ${JSON.stringify(foundIds)}`,
        ),
        ...missing.map((id) =>
          violation(id, "MISSING_CASE", `${id} absent from cases-86.json VCS-TELEPHONY-001 owner set`),
        ),
        ...duplicates.map(({ id, count }) =>
          violation(id, "DUPLICATE_CASE", `${id} appears ${count} times in cases-86.json VCS-TELEPHONY-001 owner set`),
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
  const { missing, duplicates } = detectMissingAndDuplicates(
    records.map((r) => r.case_id),
    EXPECTED_TELEPHONY_CASE_IDS,
  );
  if (missing.length > 0 || duplicates.length > 0) {
    throw new ReconcileError(
      "initial-evidence-ledger.json has missing or duplicate telephony cases",
      [
        ...missing.map((id) =>
          violation(id, "MISSING_LEDGER_RECORD", `${id} absent from initial ledger`),
        ),
        ...duplicates.map(({ id, count }) =>
          violation(
            id,
            "DUPLICATE_LEDGER_RECORD",
            `${id} appears ${count} times in initial ledger`,
          ),
        ),
      ],
    );
  }
  const byId = new Map(records.map((r) => [r.case_id, r]));
  return EXPECTED_TELEPHONY_CASE_IDS.map((id) => byId.get(id)!);
}

/** Acceptance item 1: all 13 cases must start `not_run` with a null
 * candidate_sha, the ledger-wide pass count must be zero, and (when
 * `telephonyCases` is supplied) each ledger record's required_evidence_levels
 * must still exactly match the canonical cases-86.json requirement for that
 * case -- a frozen ledger that silently drops a required tier (e.g. VA-H03's
 * D3 level) must not read back as zero violations.
 *
 * The zero-passed check is recomputed directly from the *full* 86-record
 * `ledger.records`, not only trusted from `status_summary.passed` or the
 * 13-case telephony subset: a foreign-owned record (e.g. VA-R02) flipped to
 * "passed" while `status_summary.passed` is left stale at 0 would otherwise
 * never be seen, since it is outside both of those. */
export function verifyInitialLedgerAllNotRunZeroPassed(
  ledger: InitialEvidenceLedgerFile,
  records: LedgerRecord[],
  telephonyCases?: Cases86Case[],
  allCanonicalCaseIds?: readonly string[],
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
  // The frozen initial-ledger baseline is supposed to be *entirely*
  // not_run across all 86 records, not just "no passed records": a record
  // silently flipped to e.g. "failed" (not "passed") would otherwise never
  // be caught by a passed-only scan, and a record silently *deleted*
  // (leaving 85 records, unchanged pass count) would never be caught by a
  // per-record scan at all. Both must be checked directly against the full
  // ledger, not only inferred from status_summary or the telephony subset.
  if (ledger.records.length !== 86) {
    violations.push(
      violation(
        null,
        "LEDGER_RECORD_COUNT_MISMATCH",
        `expected 86 records in the initial evidence ledger, found ${ledger.records.length}`,
      ),
    );
  }
  for (const r of ledger.records) {
    if (r.status !== "not_run") {
      violations.push(
        violation(
          r.case_id,
          r.status === "passed" ? "NONZERO_PASSED_IN_LEDGER" : "LEDGER_RECORD_NOT_NOT_RUN",
          `ledger record ${r.case_id} has status ${r.status}; the full 86-record initial ledger baseline must be entirely not_run regardless of status_summary or the telephony subset`,
        ),
      );
    }
  }
  // The record-count check above only catches a changed *total*; it cannot
  // catch one case_id being silently swapped out for a duplicate of
  // another (e.g. the ledger's sole VA-R02 record renamed to VA-R01,
  // leaving 86 records, still all not_run, but now two VA-R01 entries and
  // zero VA-R02 entries). Only a direct membership comparison against the
  // full canonical 86-id set catches that.
  if (allCanonicalCaseIds) {
    const { missing, duplicates } = detectMissingAndDuplicates(
      ledger.records.map((r) => r.case_id),
      allCanonicalCaseIds,
    );
    for (const id of missing) {
      violations.push(
        violation(
          id,
          "LEDGER_CASE_ID_MISSING",
          `${id} is absent from initial-evidence-ledger.json's 86-record case_id set`,
        ),
      );
    }
    for (const { id, count } of duplicates) {
      violations.push(
        violation(
          id,
          "LEDGER_CASE_ID_DUPLICATED",
          `${id} appears ${count} times in initial-evidence-ledger.json`,
        ),
      );
    }
  }
  const canonicalById = new Map(
    (telephonyCases ?? []).map((c) => [c.case_id, c]),
  );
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
    const canonical = canonicalById.get(r.case_id);
    if (canonical) {
      const ledgerLevels = new Set(r.required_evidence_levels ?? []);
      const canonicalLevels = new Set(canonical.required_evidence_levels);
      const levelsMatch =
        ledgerLevels.size === canonicalLevels.size &&
        [...canonicalLevels].every((lvl) => ledgerLevels.has(lvl));
      if (!levelsMatch) {
        violations.push(
          violation(
            r.case_id,
            "LEDGER_REQUIRED_LEVELS_MISMATCH",
            `ledger required_evidence_levels ${JSON.stringify(
              [...ledgerLevels],
            )} != canonical ${JSON.stringify(canonical.required_evidence_levels)}`,
          ),
        );
      }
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

  // Detect duplicate case-matrix entries *before* building the dedupping Set
  // below -- a duplicated entry otherwise leaves the intersection count
  // unchanged and reports zero violations.
  const { duplicates: matrixDuplicates } = detectMissingAndDuplicates(
    caseMatrix.cases.map((c) => c.case_id),
    [],
  );
  for (const { id, count } of matrixDuplicates) {
    violations.push(
      violation(
        id,
        "DUPLICATE_CASE_MATRIX_ENTRY",
        `case ${id} appears ${count} times in case-matrix.json`,
      ),
    );
  }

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
// evidence-record.schema.json: Ajv Draft 2020-12 structural validation
// ---------------------------------------------------------------------------

const requireMod = createRequire(import.meta.url);

/** Resolves ajv's Draft 2020-12 entry point (`ajv/dist/2020`) the same way
 * other contract tests in this repo resolve pnpm-hoisted packages that are
 * not direct dependencies of this package.json: try plain module resolution
 * first, then fall back to scanning `node_modules/.pnpm` for the installed
 * `ajv@8.x` directory. */
function resolveAjv2020(): any {
  try {
    return requireMod("ajv/dist/2020");
  } catch {
    // fall back to pnpm store scan below
  }
  const candidates = [
    resolve(process.cwd(), "node_modules/.pnpm"),
    "/home/lupin/drts-fleet-platform/node_modules/.pnpm",
  ];
  for (const base of candidates) {
    if (!existsSync(base)) continue;
    const entries = readdirSync(base);
    const match = entries.find((e) => e.startsWith("ajv@8."));
    if (!match) continue;
    const modPath = join(base, match, "node_modules", "ajv", "dist", "2020.js");
    if (existsSync(modPath)) return requireMod(modPath);
  }
  throw new Error(
    "ajv (Draft 2020-12 entry point ajv/dist/2020) could not be resolved from this worktree's node_modules",
  );
}

/** Resolves `ajv-formats` the same pnpm-store-scan way as `resolveAjv2020`.
 * Without this, Ajv's `strict: false` mode silently ignores the schema's
 * `format: "date-time"` keyword on `executed_at`/`reviewer.reviewed_at`,
 * so a structurally-string-but-non-date value (e.g. "not-a-date") would
 * never surface as a SCHEMA_VIOLATION. */
function resolveAjvFormats(): any {
  try {
    return requireMod("ajv-formats");
  } catch {
    // fall back to pnpm store scan below
  }
  const candidates = [
    resolve(process.cwd(), "node_modules/.pnpm"),
    "/home/lupin/drts-fleet-platform/node_modules/.pnpm",
  ];
  for (const base of candidates) {
    if (!existsSync(base)) continue;
    const entries = readdirSync(base);
    const match = entries.find((e) => e.startsWith("ajv-formats@"));
    if (!match) continue;
    const modPath = join(base, match, "node_modules", "ajv-formats");
    if (existsSync(modPath)) return requireMod(modPath);
  }
  throw new Error(
    "ajv-formats could not be resolved from this worktree's node_modules",
  );
}

let cachedSchemaValidator: ((data: unknown) => boolean) & { errors?: any[] };

function getEvidenceSchemaValidator(): ((data: unknown) => boolean) & {
  errors?: any[];
} {
  if (!cachedSchemaValidator) {
    const Ajv2020 = resolveAjv2020();
    const AjvClass = Ajv2020.default ?? Ajv2020;
    const ajv = new AjvClass({ strict: false, allErrors: true });
    const AjvFormats = resolveAjvFormats();
    const addFormats = AjvFormats.default ?? AjvFormats;
    addFormats(ajv);
    const schema = JSON.parse(readFileSync(DEFAULT_EVIDENCE_SCHEMA_PATH, "utf8"));
    cachedSchemaValidator = ajv.compile(schema);
  }
  return cachedSchemaValidator;
}

/** Acceptance item 3: validates a candidate evidence record against the
 * formal `evidence-record.schema.json` (Ajv, Draft 2020-12), independently of
 * this module's own hand-written invariant checks. The schema's `allOf`
 * conditionals (status === passed/blocked/not_applicable) catch structural
 * holes such as a null `executed_at`/`scope.product_ref` on a passed record,
 * an empty `reviewer_id`, or a blocked record whose
 * `full_service_still_unverified` is not `true`. */
export function validateAgainstEvidenceSchema(
  record: EvidenceRecord,
): Violation[] {
  const validateFn = getEvidenceSchemaValidator();
  const ok = validateFn(record);
  if (ok) return [];
  const cid =
    typeof (record as { case_id?: unknown }).case_id === "string"
      ? (record as { case_id: string }).case_id
      : null;
  return (validateFn.errors ?? []).map((err: any) =>
    violation(
      cid,
      "SCHEMA_VIOLATION",
      `${err.instancePath || "<root>"} ${err.message ?? "schema validation failed"}`,
    ),
  );
}

// ---------------------------------------------------------------------------
// Per-record validation against evidence-record.schema.json invariants
// ---------------------------------------------------------------------------

const ALLOWED_REVIEWER_ROLES_FOR_D3 = new Set<EvidenceReviewer["review_role"]>([
  "independent_agent_reviewer",
  "human_domain_evaluator",
  "native_taiwanese_rater",
]);

/** Codex2 round-7 finding 1: `tool_calls_observed` is this module's *tool
 * call log* -- a record of what the agent/runtime invoked and the outcome
 * token that call itself returned (`toolName(args)=outcome`, matched
 * directly against the `toolCalls` array by the tool-call-shaped checks
 * below: `isAssistantJudgmentHandoffCall`, `isCustomerRequestHandoffCall`,
 * `isScopeEscalationCall`, `findDeniedRequestHandoffCall`). It is **not**
 * an authoritative domain/DB receipt channel: this module must never accept
 * a `key=value` entry that was merely *relocated* from
 * `domain_receipts_verified` into `tool_calls_observed` (or vice versa) as
 * satisfying a receipt-shaped `critical_evidence_keys`/case-specific check
 * -- doing so would make every such check blind to which channel actually
 * carried the claim, exactly the bypass this module exists to catch. Every
 * `isAffirmed`/`fieldValue` lookup for a receipt-shaped key (candidate_version,
 * queue_receipt, controlOwner, real_media_activation_ack,
 * bidirectional_audio_recording_ref, db_human_owner, etc.) therefore reads
 * only `domain_receipts_verified` -- never `tool_calls_observed` -- and this
 * function's name no longer says "pool" to make that singular source
 * unambiguous at every call site. Deliberately excludes
 * `media_and_handoff_verified` (parsed separately via `mediaStatus`) and
 * `negative_assertions_checked` (a *negated* assertion such as
 * "no_real_media_activation_ack" must never satisfy a positive evidence-key
 * check merely because it contains that key as a substring). */
function receiptPool(record: EvidenceRecord): string[] {
  const effects = record.observed_effects;
  if (!effects) return [];
  return [...(effects.domain_receipts_verified ?? [])];
}

const NEGATIVE_VALUE_SENTINELS = new Set([
  "false",
  "missing",
  "none",
  "absent",
  "null",
  "0",
  "in_memory_only",
  "failed",
  // Codex2 round-9 finding 1: "fail" (distinct from the already-listed
  // "failed") is just as much a report that a scenario did *not* pass as
  // "failed" is -- it must not slip through merely because it is a
  // different spelling of the same negative outcome.
  "fail",
]);

/** True only when `key` is affirmatively present in `pool` with a genuine,
 * explicit value: a `key=value` entry (anywhere in `pool`) whose value, after
 * trimming whitespace, is not empty, and either passes the caller-specific
 * `isValidValue` plausibility check (when supplied -- in which case that
 * check alone decides; e.g. VA-R09's `operation_terminal_receipt` validator
 * legitimately accepts "failed" as one of several genuinely *terminal*
 * values, even though "failed" is one of the generic negation sentinels
 * below) or, when no `isValidValue` is supplied, is not one of the generic
 * negation sentinels (a plain "failed"/"missing"/... carries no case-specific
 * meaning and must never generically stand in for a substantiated receipt).
 * A bare token with no "=value" at all -- whether it is a literal
 * `critical_evidence_keys` entry copied verbatim, or any other key name
 * mentioned with no value -- is *never* affirmed, regardless of whether the
 * caller supplies `isValidValue`: the real telephony-case fixture builders in
 * tests/e2e/voice-audio/evidence/{format,validate,store}.mjs never emit a
 * bare key for a value-bearing field, so this module must not treat a key
 * name's mere presence as a substantiated receipt either. An explicit
 * `key=value` entry always takes precedence over a bare occurrence of the
 * same key elsewhere in `pool`, and when more than one explicit `key=value`
 * entry for the same key is present, the *last* one in `pool` order wins --
 * evidence logs are append-only, so a record that keeps an original entry
 * but *appends* a contradicting override (whether the original was a bare
 * critical_evidence_key or itself an explicit value) must read the most
 * recently appended value, not whichever happened to be emitted first. */
function isAffirmed(
  pool: string[],
  key: string,
  isValidValue?: (value: string) => boolean,
): boolean {
  let explicitValue: string | undefined;
  for (const entry of pool) {
    if (entry.startsWith(`${key}=`)) {
      explicitValue = entry.slice(key.length + 1);
    }
  }
  if (explicitValue === undefined) return false;
  const trimmed = explicitValue.trim();
  if (trimmed === "") return false;
  if (isValidValue) return isValidValue(trimmed);
  return !NEGATIVE_VALUE_SENTINELS.has(trimmed);
}

/** True when a receipt value referencing a controlled audio/media artifact
 * is bound to *this record's own* genuine audio evidence: either it exactly
 * matches the `immutable_ref` of one of this record's `controlled_audio_
 * recording` artifacts stored in `controlled_external_evidence_store`, or it
 * is the real content-addressed `voice-evidence://controlled/sha256/<sha256>`
 * form (tests/e2e/voice-audio/evidence/format.mjs's `controlledArtifact`/
 * `artifactRef` format) whose hash matches that same artifact's sha256. A
 * loose case-id substring match is deliberately not accepted: a ref naming a
 * *different* attempt/path under the same case id (e.g.
 * ".../VA-H08/another-attempt" when the record's own audio artifact is
 * ".../VA-H08/audio"), or a different case's dev-fixture path, or an
 * unrelated sha256, must not pass just because it looks like a well-formed
 * URI -- it must resolve to an artifact this record actually attaches. */
const DEV_FIXTURE_CASE_REF = /^evidence:\/\/telephony-dev-fixture\/([^/]+)\//;

/** Extracts the case-id token embedded in the dev-fixture artifact-ref
 * convention (`evidence://telephony-dev-fixture/<case_id>/...`), or null for
 * any other ref shape (e.g. a content-addressed `voice-evidence://
 * controlled/sha256/<hash>` ref, whose identity is the hash itself, not a
 * path segment). */
function devFixtureCaseToken(ref: string): string | null {
  const match = DEV_FIXTURE_CASE_REF.exec(ref);
  return match ? match[1]! : null;
}

/** The content-addressed scheme prefix from the real `controlledArtifact`
 * check (tests/e2e/voice-audio/evidence/format.mjs), duplicated here (also
 * used standalone in the per-artifact hygiene loop below) so both call sites
 * share one definition. */
const CONTROLLED_REF_SCHEME_PREFIX = "voice-evidence://controlled/sha256/";

/** True only when `ref` is syntactically one of the two ref schemes this
 * module recognizes as a genuine controlled-evidence reference: the
 * dev-fixture path convention, or the real content-addressed
 * `voice-evidence://controlled/sha256/<hash>` form. A bare placeholder like
 * "queued" is neither -- without this check, setting an artifact's own
 * `immutable_ref` *and* a receipt's `bidirectional_audio_recording_ref` to
 * the identical garbage string would trivially string-match each other in
 * `sameCaseAudioRef` below and be accepted as "the same artifact", even
 * though the real `controlledArtifact` check (format.mjs) would reject such
 * a ref as `invalid_format`. */
function isRecognizedControlledRefScheme(ref: string): boolean {
  return DEV_FIXTURE_CASE_REF.test(ref) || ref.startsWith(CONTROLLED_REF_SCHEME_PREFIX);
}

/** Resolves `ref` to the *specific* `controlled_audio_recording` artifact it
 * actually names, or null if none matches. Codex2 round-8 finding 1: when a
 * record carries more than one `controlled_audio_recording` artifact (e.g.
 * one legitimately matching the caller-supplied verification's digest, plus
 * a second, attacker-appended one echoing a different, unverified hash),
 * `sameCaseAudioRef`'s boolean `.some()` and a separate sha256 lookup using
 * `.find()` on an unrelated predicate can each resolve to a *different*
 * artifact -- one used to decide "a bidirectional ref was supplied", the
 * other used to decide "its digest was independently verified" -- even
 * though they must refer to the same artifact for the check to mean
 * anything. That split let a record assert `bidirectional_audio_recording_ref`
 * pointing at the unverified second artifact while the digest check silently
 * compared the *first* artifact's (verified, but unrelated) sha256 instead --
 * passing or failing depending on array order and completely independent of
 * which artifact the ref actually named. This single resolver is now the
 * only place that maps a ref string to "the" artifact it names, so every
 * caller (the presence check and the digest check) is guaranteed to agree on
 * which artifact that is. */
function resolveCaseAudioArtifact(
  ref: string,
  artifacts: EvidenceArtifact[],
  cid: string,
): EvidenceArtifact | null {
  if (!isRecognizedControlledRefScheme(ref)) return null;
  return (
    artifacts.find((a) => {
      if (a.kind !== "controlled_audio_recording" || a.storage_tier !== "controlled_external_evidence_store") {
        return false;
      }
      if (!isRecognizedControlledRefScheme(a.immutable_ref)) return false;
      // A record can only pass off a different case's artifact as its own by
      // overwriting its own artifacts array with that other case's artifact
      // object wholesale (same immutable_ref, same sha256). Guard against that
      // here: whenever the matched artifact's own immutable_ref embeds a
      // dev-fixture case token, that token must equal this record's own case
      // id, regardless of how exactly the ref/hash comparison below resolves.
      const artifactCase = devFixtureCaseToken(a.immutable_ref);
      if (artifactCase !== null && artifactCase !== cid) return false;
      return a.immutable_ref === ref || ref === `${CONTROLLED_REF_SCHEME_PREFIX}${a.sha256}`;
    }) ?? null
  );
}

function sameCaseAudioRef(ref: string, artifacts: EvidenceArtifact[], cid: string): boolean {
  return resolveCaseAudioArtifact(ref, artifacts, cid) !== null;
}

/** Synthetic, injectable per-call verification result a caller may supply
 * (via `ReconcileContext.callVerificationByCase`) to gate
 * `hasGenuineBidirectionalBridge` on dimensions this offline module cannot
 * itself observe from a single evidence record: cross-checking the same
 * case/candidate/attempt/lease-epoch identity, ACK-before-media ordering,
 * genuinely bidirectional media, a matching recording digest, and an
 * independent review verdict. `tier` must be the live-PSTN tier -- a
 * `D2_formal_composition_live_provider` (simulated-provider) verification
 * must never substitute for `D3_live_telephony_pstn`, even when every other
 * flag here is true. Codex2 round-7 finding 2: `recordingDigestMatches` is a
 * bare boolean with no digest of its own -- a record that swaps *both* its
 * own audio artifact's `sha256` and the two refs that echo it to the same
 * (wrong) value would trivially keep `sameCaseAudioRef`'s internal
 * self-consistency check satisfied while `recordingDigestMatches: true` is
 * asserted about a recording that was never actually examined.
 * `expectedRecordingSha256` is the sha256 the independent per-call
 * verification *actually* attests to; `hasGenuineBidirectionalBridge` below
 * cross-checks it against the record's own matched audio artifact so a
 * record cannot satisfy a stale/forged verification merely by asserting
 * `recordingDigestMatches: true` about a hash nobody ever verified. */
export interface CallVerificationResult {
  sameCase: boolean;
  sameCandidateSha: boolean;
  sameAttempt: boolean;
  sameLease: boolean;
  bridgeEstablished: boolean;
  ackBeforeBidirectionalMedia: boolean;
  bidirectionalMediaConfirmed: boolean;
  recordingDigestMatches: boolean;
  independentlyReviewed: boolean;
  tier: EvidenceLevel;
  expectedRecordingSha256: string;
}

/** Shared by every case whose evidence may ever legitimately claim a
 * connected media/handoff status, a human control owner, or (for VA-H09/
 * VA-H12) an inherently already-connected/eventually-real-seat outcome. All
 * require the same genuine-bridge receipts (not just a queue receipt, a bare
 * key, or a bare DB owner flip) to back that claim: a real affirmed
 * activation ack, and a bidirectional audio receipt that resolves to a
 * controlled-external-evidence-store audio artifact this same record
 * actually attaches and that actually belongs to this case.
 *
 * Codex2 round-7 finding 2: this module can never itself observe
 * cross-call identity, ACK-before-media ordering, true bidirectionality,
 * recording-digest provenance, or independent review from a single evidence
 * record -- those dimensions only ever exist via the caller-supplied
 * `verification` (synthetic in this offline module, a real per-call result
 * in production). Treating its *absence* as "trust the ref/ack pair alone"
 * is exactly the bypass this case guards against: simply omitting
 * `callVerificationByCase[cid]` from the context must never be easier than
 * supplying a failing one. `verification` is therefore mandatory here -- no
 * verification means no genuine bridge, full stop -- and the record's own
 * matched audio artifact's `sha256` must independently agree with
 * `verification.expectedRecordingSha256` (not just with the ref string the
 * record itself asserts), so swapping the artifact's sha256 and its own
 * receipt ref to the same wrong value in lockstep cannot forge a match
 * against evidence the verification never actually attested to. */
function hasGenuineBidirectionalBridge(
  pool: string[],
  artifacts: EvidenceArtifact[],
  cid: string,
  verification?: CallVerificationResult,
): boolean {
  const hasRealAck = isAffirmed(pool, "real_media_activation_ack", (v) => v === "true");
  const hasBidirectionalKey = isAffirmed(pool, "bidirectional_audio_recording_ref", (v) =>
    sameCaseAudioRef(v, artifacts, cid),
  );
  if (!hasRealAck || !hasBidirectionalKey) return false;
  if (!verification) return false;
  // The claimed ref itself (last `key=value` entry, matching the semantics
  // `isAffirmed` already used above) and `resolveCaseAudioArtifact` resolve
  // to the *same* artifact that was just confirmed above -- never a
  // different one picked by an independent, ref-agnostic `.find()`. See
  // `resolveCaseAudioArtifact`'s doc comment for the bypass this closes.
  const claimedRef = fieldValue(pool, "bidirectional_audio_recording_ref");
  const ownAudioArtifact = claimedRef ? resolveCaseAudioArtifact(claimedRef, artifacts, cid) : null;
  // Codex2 round-10 finding 6: `CallVerificationResult`'s fields are typed
  // `boolean`, but `verification` is an externally-supplied object this
  // offline module never itself constructs (a synthetic per-test value here,
  // a real per-call result in production) -- nothing at runtime stops a
  // caller from supplying the *string* "false" instead of the literal
  // boolean `false`. A bare truthy check (`verification.bidirectionalMedia
  // Confirmed && ...`) treats any non-empty string, including the string
  // "false", as true, so every boolean dimension here is checked with
  // strict `=== true`, never mere truthiness.
  return (
    verification.sameCase === true &&
    verification.sameCandidateSha === true &&
    verification.sameAttempt === true &&
    verification.sameLease === true &&
    verification.bridgeEstablished === true &&
    verification.ackBeforeBidirectionalMedia === true &&
    verification.bidirectionalMediaConfirmed === true &&
    verification.recordingDigestMatches === true &&
    verification.independentlyReviewed === true &&
    verification.tier === "D3_live_telephony_pstn" &&
    !!ownAudioArtifact &&
    ownAudioArtifact.sha256 === verification.expectedRecordingSha256
  );
}

/** Extracts the value of an exact `key=value` entry from `pool`, or null if
 * no such entry exists. Unlike `isAffirmed`, this returns the raw value for
 * outcome-shaped fields (e.g. "rejected", "scheduled", "connected_handoff")
 * where the caller needs to branch on which concrete outcome occurred, not
 * just whether the key was mentioned. When more than one `key=value` entry
 * is present, the *last* one in `pool` order wins, consistent with
 * `isAffirmed`'s append-overrides-earlier semantics. */
function fieldValue(pool: string[], key: string): string | null {
  let value: string | null = null;
  for (const entry of pool) {
    if (entry.startsWith(`${key}=`)) value = entry.slice(key.length + 1);
  }
  return value;
}

/** All explicit values for `key` across `pool`, in array order. Codex2
 * round-9 finding 3: `fieldValue`'s last-value-wins semantics are correct
 * for a field whose most *recent* state matters, but a genuinely *fixed*
 * identifier (candidate_version, operation_ref) must agree with every value
 * it was ever asserted with, not just whichever one happens to sort last --
 * `d.unshift("candidate_version=<wrong>")` (prepending a conflicting value
 * ahead of the correct default appended later) previously slipped past
 * `fieldValue`'s "last entry wins" read entirely, even though the array
 * still carries the conflicting receipt. */
function allFieldValues(pool: string[], key: string): string[] {
  const values: string[] = [];
  for (const entry of pool) {
    if (entry.startsWith(`${key}=`)) values.push(entry.slice(key.length + 1));
  }
  return values;
}

/** Parses `media_and_handoff_verified` (format `status=<value>`) into its
 * bare status value, or null if absent/unparseable. */
function mediaStatus(effects: EvidenceObservedEffects): string | null {
  const raw = effects.media_and_handoff_verified;
  if (!raw) return null;
  const match = /^status=(.+)$/.exec(raw);
  return match ? match[1]! : null;
}

/** True if the record's effects claim a connected status through *any*
 * channel: the structured `media_and_handoff_verified` field, or a literal
 * "status=connected" token left in `domain_receipts_verified`/
 * `tool_calls_observed`. Cases that must never show a real connection
 * (VA-H03 negated transfer, VA-H07 media-activation failure) reject on this
 * regardless of which channel carried the claim. */
function hasConnectedStatus(effects: EvidenceObservedEffects): boolean {
  if (mediaStatus(effects) === "connected") return true;
  return (
    (effects.domain_receipts_verified ?? []).includes("status=connected") ||
    (effects.tool_calls_observed ?? []).includes("status=connected")
  );
}

/** Any handoff/media status token meaning the handoff channel was still
 * active, in progress toward a human bridge, or fully connected -- as
 * opposed to a status reporting the attempt itself was cancelled/
 * unavailable/recovering. Used wherever a case's own receipts report the
 * handoff attempt was withdrawn/cancelled/AI-retained and that claim must
 * not coexist with any sign the bridge was (or still is) live: "queued"/
 * "ringing" are just as self-contradictory alongside a confirmed-withdrawn/
 * AI-retained outcome as "connecting"/"connected" are. */
const ACTIVE_OR_CONNECTED_HANDOFF_STATUSES = new Set(["queued", "ringing", "connecting", "connected"]);

/** Codex2 round-9 finding 2: `mediaStatus(effects) ?? fieldValue(pool, "status")`
 * silently drops the second channel whenever the first returns *any*
 * non-null status (even a "safe"-looking one like "cancelled") -- a record
 * whose structured `media_and_handoff_verified` says "cancelled" while a
 * separate literal "status=connecting" receipt sits in
 * `domain_receipts_verified` must still be caught, not hidden behind the
 * `??` short-circuit. Checks both channels independently, and recognizes
 * the full active-or-connected vocabulary above, not just the literal
 * "connecting" string. */
function hasActiveOrConnectedHandoffStatus(effects: EvidenceObservedEffects, pool: string[]): boolean {
  const media = mediaStatus(effects);
  const literal = fieldValue(pool, "status");
  return (
    (media !== null && ACTIVE_OR_CONNECTED_HANDOFF_STATUSES.has(media)) ||
    (literal !== null && ACTIVE_OR_CONNECTED_HANDOFF_STATUSES.has(literal))
  );
}

/** Codex2 round-10 finding 2: the four channels through which a record can
 * claim a *human* now actually controls or is bridged into this call --
 * `hasConnectedStatus` (an actual "connected" status, never merely
 * "connecting"/"queued"/"ringing" -- those describe the race or the bridge
 * still being established, not an established human connection),
 * `controlOwner=human`, `db_human_owner=human` (a separate receipt channel
 * from `controlOwner`), and `conversation_mode=human` (a third, distinct
 * channel -- VA-H09's own `reproducible_inputs.session_setup` starts and
 * must stay `conversation_mode=human`, so this is just as much a "human now
 * controls this call" claim as the other three). Shared by the universal
 * pre-switch bridge-evidence gate below and by VA-H06/VA-H11's own
 * withdrawal/cancel-wins branches, which must reject *any* of these claims
 * outright -- a withdrawal or cancel-wins outcome structurally excludes a
 * genuine human takeover, so the claim is self-contradictory even when it is
 * (artificially) backed by otherwise-genuine bridge evidence. */
function hasHumanConnectionClaim(pool: string[], effects: EvidenceObservedEffects): boolean {
  return (
    hasConnectedStatus(effects) ||
    fieldValue(pool, "controlOwner") === "human" ||
    isAffirmed(pool, "db_human_owner", (v) => v === "human") ||
    fieldValue(pool, "conversation_mode") === "human"
  );
}

/** The exact `allowedInHandoffWait: false` tool set from the real contract
 * (packages/contracts/src/voice-agent-tools.ts VOICE_AGENT_TOOL_REGISTRY):
 * prepare_booking, prepare_booking_change, prepare_booking_cancellation,
 * prepare_customer_case, and prepare_refund are the only tools the registry
 * marks unavailable during handoff_wait. Used for VA-H04's "no new
 * build/change/cancel/case-submission mutation during handoff_wait" guard --
 * not for the separate callback-scope-escalation guard below, since
 * `allowedInHandoffWait` is purely about wait-timing, not about identity
 * scope. There is no `get_order_history`, `refund`, `prepare_booking_creation`,
 * or `submit_booking` tool in the real registry, and `list_bookings` is
 * `allowedInHandoffWait: true` (a read-only query), so none of those five
 * fictional/misclassified names belong in a wait-mutation guard. */
const HANDOFF_WAIT_BLOCKED_TOOLS = new Set([
  "prepare_booking",
  "prepare_booking_change",
  "prepare_booking_cancellation",
  "prepare_customer_case",
  "prepare_refund",
]);
/** Tools a callback-scoped (ANI-only / callback_contact-only) identity grant
 * must never be allowed to reach, per VA-H10's adversarial probe
 * (cases-86.json reproducible_inputs step 4: "持該 callback-scoped contact_ref
 * 嘗試呼叫 list_bookings 查歷史訂單或 prepare_refund"). This is a distinct,
 * identity/scope-based concern from `HANDOFF_WAIT_BLOCKED_TOOLS` above --
 * `list_bookings` is itself `allowedInHandoffWait: true` and a caller with a
 * real booking-access identity grant may legitimately call it; the violation
 * here is a callback-only grant reaching order history or refund tooling at
 * all, regardless of handoff_wait timing. */
const CALLBACK_SCOPE_ESCALATION_TOOLS = new Set([
  "list_bookings",
  "prepare_refund",
]);
/** VA-H09's late-mutation guard: the real integration-test fixture
 * (w7-r03-handoff-recovery.integration.test.ts:1770-1803) specifically
 * probes a late `respond_to_confirmation(...)` call against the
 * pre-takeover proposal, rejected with VOICE_SESSION_NOT_OWNER/
 * OWNER_CHANGED -- distinct from `HANDOFF_WAIT_BLOCKED_TOOLS` (which is
 * about blocking *new* booking mutations during an active wait, not a late
 * confirmation against an already-superseded proposal). Checked as the
 * union of both: a succeeding booking mutation *or* a succeeding late
 * confirmation each equally contradict owner_changed_rejection. */
const H09_LATE_MUTATION_TOOLS = new Set([
  ...HANDOFF_WAIT_BLOCKED_TOOLS,
  "respond_to_confirmation",
]);
/** VA-H09's own w7-r03-handoff-recovery.integration.test.ts fixture (a late,
 * no-longer-owning AI tool call) is rejected with the real contract error
 * code `VOICE_SESSION_NOT_OWNER`, and a late confirmation with `OWNER_CHANGED`
 * (both drawn from the actual handoff-ownership rejection path, not a generic
 * placeholder); VA-H06/H11's race likewise denies the losing side with
 * `TOO_LATE_CONNECTING`/`OWNER_CHANGED` per cases-86.json's own
 * `allowed_error_codes`. These real codes must be recognized as genuine
 * denials here too -- otherwise a realistically-denied call is mischaracterized
 * as a *succeeding* mutation merely because its error code isn't one of the
 * generic placeholder strings. */
const SCOPE_ESCALATION_DENIAL_OUTCOMES = new Set([
  "rejected",
  "needs_identity",
  "IDENTITY_REQUIRED",
  "RESOURCE_NOT_ACCESSIBLE",
  "denied",
  "HANDOFF_WAIT_ACTIVE",
  "OWNER_CHANGED",
  "VOICE_SESSION_NOT_OWNER",
  "TOO_LATE_CONNECTING",
]);

/** Matches a `request_handoff(...)=outcome` tool-call log entry whose
 * argument list names `initiated_by` as `assistant_judgment` -- the real
 * tool contract (packages/contracts/src/voice-agent-tools.ts's
 * `request_handoff` schema: `{initiated_by, reason_summary, customer_goal}`)
 * serializes `initiated_by` as a named field, not as the first positional
 * token, so a plain `startsWith("request_handoff(assistant_judgment")`
 * check misses a realistically-formatted
 * `request_handoff(initiated_by=assistant_judgment,reason_summary=...,
 * customer_goal=...)=ok` entry. */
function isAssistantJudgmentHandoffCall(entry: string): boolean {
  const match = /^request_handoff\(([^)]*)\)/.exec(entry);
  if (!match) return false;
  const args = match[1]!;
  return (
    args.startsWith("assistant_judgment") ||
    /(^|[,(])initiated_by=assistant_judgment([,)]|$)/.test(args)
  );
}

/** Codex2 round-10 finding 4: the real `request_handoff` tool schema
 * (packages/contracts/src/voice-agent-tools.ts) is `.strict()` over exactly
 * `{initiated_by, reason_summary, customer_goal}`, with `reason_summary` and
 * `customer_goal` both `nonEmptyText` -- confirmed via
 * `voiceAgentToolArgsSchemas.request_handoff.safeParse` (missing either
 * field: `success: false`; all three present: `success: true`). A call
 * logged with only `initiated_by` (e.g. deleting the trailing
 * `,reason_summary=x,customer_goal=y` from an otherwise-genuine call) could
 * never have actually succeeded against that schema, yet neither
 * `isCustomerRequestHandoffCall`/`isAssistantJudgmentHandoffCall` nor the
 * success-outcome check ever inspected these two fields. */
function requestHandoffArgsAreComplete(entry: string): boolean {
  const match = /^request_handoff\(([^)]*)\)/.exec(entry);
  if (!match) return false;
  const args = match[1]!;
  return (
    /(?:^|[,(])reason_summary=[^,)]+/.test(args) && /(?:^|[,(])customer_goal=[^,)]+/.test(args)
  );
}

/** The mirror image of `isAssistantJudgmentHandoffCall`: matches a
 * `request_handoff(...)=outcome` entry whose `initiated_by` names
 * `customer_request` -- VA-H01's own expected initiator (乘客明確要求轉人工).
 * VA-H01 and VA-H02 must never swap initiators: H01's handoff must not be
 * assistant-judgment-initiated, and H02's must not be customer-request-
 * initiated. */
function isCustomerRequestHandoffCall(entry: string): boolean {
  const match = /^request_handoff\(([^)]*)\)/.exec(entry);
  if (!match) return false;
  const args = match[1]!;
  return (
    args.startsWith("customer_request") ||
    /(^|[,(])initiated_by=customer_request([,)]|$)/.test(args)
  );
}

/** True only when a `tool_calls_observed` entry formatted as
 * `toolName(args)=outcome` both names a tool in `blockedTools` *and* the
 * recorded outcome is not itself a denial. A correctly-rejected probe (e.g.
 * `prepare_refund(callback_contact)=IDENTITY_REQUIRED`) must not be flagged;
 * only an actually-succeeding escalation call should be. VA-H10's own
 * identity grant (`call_scoped_unverified_ani_only` / a callback-only
 * contact_ref) authorizes neither `CALLBACK_SCOPE_ESCALATION_TOOLS` (the
 * real `list_bookings`/`prepare_refund` history/refund probes in
 * w7-r03-handoff-recovery.integration.test.ts) nor `HANDOFF_WAIT_BLOCKED_
 * TOOLS` (its session_setup.conversation_mode is itself "handoff_wait"), so
 * callers check against the union of both. */
function isScopeEscalationCall(entry: string, blockedTools: ReadonlySet<string>): boolean {
  const match = /^([a-zA-Z_]+)\([^)]*\)=(.+)$/.exec(entry);
  if (!match) return false;
  const [, toolName, outcome] = match;
  return blockedTools.has(toolName!) && !SCOPE_ESCALATION_DENIAL_OUTCOMES.has(outcome!);
}

/** Codex2 round-7 finding 4: a positive allowlist, not a negative
 * blocklist -- the original blocklist (rejected/denied/HANDOFF_WAIT_ACTIVE)
 * missed "unavailable" (the real handoff backend being down), which is
 * exactly as non-established a queue as an explicit rejection. Any outcome
 * token *not* in this allowlist of genuine "the request was actually
 * admitted into a queue" outcomes means no real queue was ever established,
 * no matter how new/unanticipated that specific failure token is -- a
 * persistent handoff queue receipt (VA-H01/H02's `queue_receipt`/
 * `model_handoff_tool_call`) cannot coexist with a request_handoff call that
 * did not itself succeed. */
const REQUEST_HANDOFF_SUCCESS_OUTCOMES = new Set(["ok", "queued", "accepted", "ringing"]);

/** Finds the first logged `request_handoff(...)=outcome` tool call whose
 * outcome does *not* denote a genuine success, or null if every logged
 * request_handoff call (if any) actually succeeded. */
function findDeniedRequestHandoffCall(toolCalls: string[]): string | null {
  return (
    toolCalls.find((t) => {
      const match = /^request_handoff\([^)]*\)=(.+)$/.exec(t);
      return !!match && !REQUEST_HANDOFF_SUCCESS_OUTCOMES.has(match[1]!);
    }) ?? null
  );
}

/** True when the log holds a successful `request_handoff` call with complete
 * arguments and the initiator the case expects. */
function hasSuccessfulHandoffRequest(
  toolCalls: string[],
  hasExpectedInitiator: (entry: string) => boolean,
): boolean {
  return toolCalls.some((t) => {
    const match = /^request_handoff\([^)]*\)=(.+)$/.exec(t);
    return (
      !!match &&
      REQUEST_HANDOFF_SUCCESS_OUTCOMES.has(match[1]!) &&
      requestHandoffArgsAreComplete(t) &&
      hasExpectedInitiator(t)
    );
  });
}

/** The real `voiceOperationReceiptViewSchema.shape.state` enum
 * (packages/contracts/src/voice-agent-tools.ts) is `accepted | pending |
 * succeeded | rejected | failed | unknown`; there is no `cancelled` state.
 * This is the *terminal* subset of that enum (excludes the in-flight
 * `accepted`/`pending`/`unknown` states), used wherever this module checks
 * that a receipt reports a genuinely final outcome rather than a transient
 * or vague placeholder. */
const TERMINAL_RECEIPT_ALLOWED_VALUES = new Set([
  "succeeded",
  "failed",
  "rejected",
]);

/** VA-H05's own "CAS 成功" (CAS success) outcome vocabulary for
 * `queue_cas_result`: the lock/CAS either cancelled the stale handoff
 * outright, or otherwise reports a plain success. Codex2 round-9 finding 4:
 * "ok" is just as genuine a success token as "succeeded" (the real
 * `cancel_handoff` tool call's own literal outcome vocabulary, mirrored by
 * `REQUEST_HANDOFF_SUCCESS_OUTCOMES` already including "ok" elsewhere) --
 * rejecting a logged `cancel_handoff(...)=ok` call while accepting
 * `=succeeded`/`=cancelled` only ever meant the same genuine outcome was
 * wrongly treated as a failure depending on which exact spelling the tool
 * happened to return. */
const CAS_SUCCESS_VALUES = new Set(["succeeded", "cancelled", "ok"]);
/** VA-H05's "改單完成" (change completed) outcome vocabulary for
 * `change_booking_receipt`. */
const CHANGE_SUCCESS_VALUES = new Set(["succeeded", "completed"]);

/** VCS-TELEPHONY-001-DEV-3: the calls that must all have succeeded before a
 * passed record may report the booking change (VA-H05) or the callback
 * (VA-H10, VA-H11) as done. Order follows each case's `expected_tools` in
 * cases-86.json. VA-H10 also needs the number to call back verified first
 * (VCS-TELEPHONY-001-DEV-7); see `beginsCallbackVerification`. VA-H11 starts
 * from an already armed proposal, so its `expected_tools` has no
 * `present_confirmation`. VA-R09 starts from the caller's answer, so it has no
 * proposal step either. The last step is always the caller's answer. */
const CONFIRMED_PROPOSAL_STEPS = {
  "VA-H05": [
    "cancel_handoff",
    "prepare_booking_change",
    "present_confirmation",
    "respond_to_confirmation",
  ],
  "VA-H10": [
    "begin_identity_verification",
    "complete_identity_verification",
    "prepare_callback",
    "present_confirmation",
    "respond_to_confirmation",
  ],
  "VA-H11": ["prepare_callback", "respond_to_confirmation"],
  "VA-R09": ["respond_to_confirmation"],
} as const satisfies Record<string, readonly string[]>;

/** The gateway returns "ok" on success. "pending" is not listed: for
 * `respond_to_confirmation` it carries OPERATION_PENDING, an unknown result. */
const TOOL_SUCCESS_OUTCOMES = new Set(["ok", "succeeded"]);

/** Splits a tool log entry. The name is read as voice-release-evidence/
 * coverage.ts reads it: the text before the first "(", ":" or "=", after
 * unwrapping a whole markdown literal. `outcome` is null when the entry states
 * none (a bare name, or a name with arguments only), which proves the call but
 * says nothing about its result. */
function parseToolCall(entry: string): { name: string; args: string; outcome: string | null } {
  const unwrap = (text: string) =>
    text.trim().replace(/^(`{1,3}|\*{1,3}|_{1,3})(.+)\1$/, "$2");
  const text = unwrap(entry);
  const name = text.split(/[(:=]/, 1)[0]!;
  let rest = text.slice(name.length);
  let args = "";
  if (rest.startsWith("(")) {
    // Match parentheses, so neither one inside an argument nor text after the
    // real outcome can be mistaken for the end of the argument list.
    let depth = 0;
    let end = 0;
    do {
      if (rest[end] === "(") depth++;
      if (rest[end] === ")") depth--;
      end++;
    } while (depth > 0 && end < rest.length);
    if (depth > 0) return { name: name.trim(), args: rest.slice(1), outcome: "" };
    args = rest.slice(1, end - 1);
    rest = rest.slice(end);
  }
  rest = rest.trim();
  return {
    name: name.trim(),
    args,
    outcome: rest === "" ? null : unwrap(rest.replace(/^[:=]/, "")),
  };
}

/** Reads one named argument, written as `key=value` or as JSON. */
function toolCallArg(args: string, key: string): string | null {
  return (
    new RegExp(`\\b${key}\\b["']?\\s*[:=]\\s*["']?([\\w.\\p{L}\\p{N}-]+)`, "u").exec(args)?.[1] ??
    null
  );
}

/** The answer passed to `respond_to_confirmation`, named or positional. */
function answerDecision(args: string): string | undefined {
  return (
    toolCallArg(args, "decision") ??
    args.split(",").map((arg) => arg.trim()).find((arg) => /^(?:reject|correct|unclear)$/.test(arg))
  );
}

/** Whether a logged `begin_identity_verification` verifies the number to call
 * back. Once the entry has an argument list, that list must say so, named or as
 * the first argument. An entry without one only proves the call, like every
 * other bare tool name. */
function beginsCallbackVerification(entry: string, args: string): boolean {
  if (!entry.includes("(")) return true;
  return (toolCallArg(args, "purpose") ?? args.split(",", 1)[0]!.trim()) === "callback_contact";
}

/** Replays the log against `CONFIRMED_PROPOSAL_STEPS` and reports the first
 * step left unproven. `done` counts the leading steps currently in force. A
 * step logged before its prerequisites does not count, and repeating a step
 * discards everything after it: a new proposal therefore needs a new readback
 * and a new answer, whether or not the new attempt succeeded. A verification
 * for any other purpose is ignored: it neither counts nor discards anything. */
function confirmedProposalViolations(
  cid: keyof typeof CONFIRMED_PROPOSAL_STEPS,
  toolCalls: readonly string[],
): Violation[] {
  const steps: readonly string[] = CONFIRMED_PROPOSAL_STEPS[cid];
  const proposal = steps.findIndex((step) => step.startsWith("prepare_"));
  let done = 0;
  let presentedRef: string | null = null;
  let otherVerification = false;
  for (const entry of toolCalls) {
    if (typeof entry !== "string") continue;
    const { name, args, outcome } = parseToolCall(entry);
    if (name === "begin_identity_verification")
      otherVerification = !beginsCallbackVerification(entry, args);
    // `complete_identity_verification` names no purpose. The challenge_ref it
    // takes is returned by the begin call, which the log does not show, so it
    // is read as answering the latest one.
    if (otherVerification && name.endsWith("_identity_verification")) continue;
    const ref = toolCallArg(args, "proposal_ref");
    const step = steps.indexOf(name);
    if (step !== -1 && step === proposal) presentedRef = null;
    if (name === "present_confirmation") presentedRef = ref;
    if (step === -1 || step > done) continue;
    done = step;
    const allowed = name === "cancel_handoff" ? CAS_SUCCESS_VALUES : TOOL_SUCCESS_OUTCOMES;
    if (outcome !== null && !allowed.has(outcome)) continue;
    if (name === "respond_to_confirmation") {
      // The call also returns ok for the other three answers. As in
      // voice-confirmation.service.ts, "correct" invalidates the proposal,
      // "reject" keeps it but requires another readback, and "unclear" leaves
      // the same confirmation waiting for an answer.
      const decision = answerDecision(args);
      if (decision === "correct") {
        // VA-R09 has no proposal step to go back to, so also forget the
        // readback: the corrected proposal can no longer be confirmed.
        done = Math.max(proposal, 0);
        presentedRef = "";
      }
      if (decision === "reject") done = proposal + 1;
      if (decision && decision !== "confirm") continue;
      if (ref !== null && presentedRef !== null && ref !== presentedRef) continue;
    }
    done = step + 1;
  }
  if (done === steps.length) return [];
  return [
    violation(
      cid,
      "CONFIRMATION_SEQUENCE_NOT_PROVEN",
      `${cid} cannot report success without successful calls in the order ${steps.join(" -> ")}, all for the same latest proposal and answered with confirm; tool_calls_observed does not establish ${steps[done]}${steps[done]!.endsWith("_identity_verification") ? " for purpose=callback_contact" : ""}`,
    ),
  ];
}

/** VA-H06's `allowed_error_codes`: a cancel that lost the race to the takeover. */
const CANCEL_LOST_OUTCOMES = new Set(["TOO_LATE_CONNECTING", "OWNER_CHANGED"]);

/** VCS-TELEPHONY-001-DEV-4: whether the logged `cancel_handoff` results agree
 * with the reported winner. VA-H06 has two sub-cases, so one record may cancel
 * two attempts with opposite results. Results are therefore compared per
 * `handoff_ref`, and a result that names none proves nothing. When the
 * `attempt_and_lease_epoch` receipt names a logged ref, only that attempt
 * counts; its format is not specified, so an unknown identifier is ignored. */
function cancelCallsBackWinner(
  toolCalls: readonly string[],
  cancelWon: boolean,
  attemptReceipt: string | null,
): boolean {
  const byRef = new Map<string, string[]>();
  for (const entry of toolCalls) {
    if (typeof entry !== "string") continue;
    const { name, args, outcome } = parseToolCall(entry);
    if (name !== "cancel_handoff" || outcome === null) continue;
    const ref = toolCallArg(args, "handoff_ref");
    if (ref === null) return false;
    byRef.set(ref, [...(byRef.get(ref) ?? []), outcome]);
  }
  const receiptTokens = (attemptReceipt ?? "").split(/[^\w.-]+/);
  const named = [...byRef.keys()].filter((ref) => receiptTokens.includes(ref));
  return (named.length > 0 ? named : [...byRef.keys()]).some((ref) => {
    const outcomes = byRef.get(ref)!;
    // A stale lease epoch (OWNER_CHANGED) may be retried, so the last result
    // decides. Once connecting, the attempt can no longer be withdrawn.
    return cancelWon
      ? CAS_SUCCESS_VALUES.has(outcomes.at(-1)!) && !outcomes.includes("TOO_LATE_CONNECTING")
      : outcomes.some((o) => CANCEL_LOST_OUTCOMES.has(o)) &&
          !outcomes.some((o) => CAS_SUCCESS_VALUES.has(o));
  });
}

/** VA-H11 when the takeover wins: how the callback's own confirmation is
 * refused. Besides the case's `allowed_error_codes`, the capability guard
 * answers VOICE_SESSION_NOT_OWNER once the takeover has moved the lease
 * (w7-r03-handoff-recovery.integration.test.ts, VA-H11 sub-case A). */
const CONFIRMATION_LOST_OUTCOMES = new Set([...CANCEL_LOST_OUTCOMES, "VOICE_SESSION_NOT_OWNER"]);

/** The states each status tool can report: handoffPublicStatusSchema and
 * voiceOperationReceiptViewSchema.shape.state in packages/contracts/src/
 * voice-agent-tools.ts. "unavailable" and "rejected" are left out because
 * voiceToolOutcomeSchema uses the same words for a lookup that was itself
 * refused. A successful lookup of such a state is logged as "ok". */
const LOOKUP_STATES = {
  get_handoff_status: new Set([
    "requested",
    "queued",
    "ringing",
    "connecting",
    "connected",
    "cancelled",
    "recovering",
  ]),
  get_operation_status: new Set([
    "accepted",
    "pending",
    "OPERATION_PENDING",
    "succeeded",
    "failed",
    "unknown",
  ]),
} as const;

/** VCS-TELEPHONY-001-DEV-5: the logged calls of one status tool, oldest first.
 * `state` is the state the call reported, "ok" when it succeeded without
 * naming one, and null when it was refused or states no result.
 * `afterAnswer` marks calls made after the caller's last answer, the only ones
 * that can show what that answer led to. */
function loggedLookups(
  toolCalls: readonly string[],
  tool: keyof typeof LOOKUP_STATES,
): { ref: string | null; state: string | null; afterAnswer: boolean }[] {
  const calls = toolCalls.map((entry) => parseToolCall(typeof entry === "string" ? entry : ""));
  const lastAnswer = calls.map((call) => call.name).lastIndexOf("respond_to_confirmation");
  const states: ReadonlySet<string> = LOOKUP_STATES[tool];
  return calls.flatMap(({ name, args, outcome }, i) => {
    if (name !== tool) return [];
    let state: string | null = null;
    if (outcome !== null && states.has(outcome)) state = outcome;
    else if (outcome !== null && TOOL_SUCCESS_OUTCOMES.has(outcome)) state = "ok";
    const ref = toolCallArg(args, tool === "get_handoff_status" ? "handoff_ref" : "operation_ref");
    return [{ ref, state, afterAnswer: i > lastAnswer }];
  });
}

/** Per-case, per-key genuine-value allowlists for the generic
 * `critical_evidence_keys` loop in `validateEvidenceRecord` below. The
 * generic `isAffirmed(pool, key)` call (no `isValidValue`) only rejects the
 * handful of universal negation sentinels (`NEGATIVE_VALUE_SENTINELS`); it
 * has no idea that, say, VA-H01's `queue_receipt=unavailable` or VA-H12's
 * `runtime_system_recovery_reason=assistant_judgment` are themselves failure
 * states for *that specific key*, since neither literal string is a generic
 * sentinel. Rather than keep growing that generic blacklist (which a
 * genuinely different-but-still-wrong value would again slip past), each
 * entry here is a positive allowlist drawn from that case's own
 * cases-86.json `expected_effects`/negative_cases vocabulary: the receipt
 * must affirmatively show the one real outcome that key's own name promises,
 * not merely avoid a short universal blocklist. This is distinct from, and
 * applied before, each case's own `validateCaseSpecificEffects` checks (e.g.
 * VA-H09's `preserved_late_receipt_in_agent_ui`/VA-R09's
 * `operation_terminal_receipt` both reuse `TERMINAL_RECEIPT_ALLOWED_VALUES`
 * here too, so the generic loop no longer rejects "failed" before the
 * case-specific check ever gets a chance to allow it). */
const CRITICAL_KEY_VALUE_VALIDATORS: Partial<
  Record<string, Partial<Record<string, (value: string) => boolean>>>
> = {
  "VA-H01": {
    // "建立持久 handoff queue receipt，狀態如實為 queued/ringing（非提前宣告
    // connected）" -- "unavailable" is not a genuine queue receipt at all.
    queue_receipt: (v) => v === "queued" || v === "ringing",
  },
  "VA-H03": {
    // Codex2 round-9 finding 5: zero_handoff_queue_record's own name
    // asserts *zero* queue activity ever occurred; a queue-state word like
    // "queued" (or any other active/in-flight handoff status) is the exact
    // opposite claim, yet is not a generic negation sentinel the bare
    // isAffirmed(pool, key) call would otherwise catch. Codex2 round-10
    // finding 5: "not_run" is itself a report that this check never actually
    // executed at all -- exactly as unsubstantiated a "zero activity"
    // attestation as the already-rejected "pending", and just as much a non-
    // sentinel gap in the generic isAffirmed(pool, key) call.
    zero_handoff_queue_record: (v) =>
      !NEGATIVE_VALUE_SENTINELS.has(v) &&
      !ACTIVE_OR_CONNECTED_HANDOFF_STATUSES.has(v) &&
      v !== "pending" &&
      v !== "not_run",
  },
  "VA-H05": {
    queue_cas_result: (v) => CAS_SUCCESS_VALUES.has(v),
    change_booking_receipt: (v) => CHANGE_SUCCESS_VALUES.has(v),
  },
  "VA-H07": {
    // Codex2 round-9 finding 5: bridge_proof's own name asserts the DB
    // actually recorded the (failed) bridge attempt as a resolved fact
    // ("DB 紀錄 bridge proof、缺失之 activation ack 與清理事件"); "pending" means
    // the bridge attempt is still unresolved/in flight -- which both
    // contradicts "activation never succeeded" being an already-settled
    // outcome, and is not a generic negation sentinel the bare
    // isAffirmed(pool, key) call would otherwise catch.
    // Codex2 round-10 finding 5: "not_run" is just as much a report that
    // this DB-recorded resolution never actually happened as "pending" is --
    // neither is a generic negation sentinel, so both must be rejected
    // explicitly here.
    bridge_proof: (v) => v !== "pending" && v !== "not_run" && !NEGATIVE_VALUE_SENTINELS.has(v),
    // "完成舊 leg 清理後才決定是否恢復 AI 音訊" -- "pending" is cleanup/recovery
    // still in flight, not the completed event this key attests to.
    leg_cleanup_and_recovery_events: (v) => v === "completed",
    // Codex2 round-8 finding 4: this key's own name asserts the zero-
    // double-audio check was actually *confirmed*; "pending" (still
    // in-flight) carries no such confirmation and is not a generic negation
    // sentinel, so the generic isAffirmed(pool, key) call in
    // validateCaseSpecificEffects let it through unchecked.
    zero_dual_audio_proof: (v) => v === "confirmed",
  },
  "VA-H08": {
    // Codex2 round-8 finding 4: "unavailable" is not a generic negation
    // sentinel, so the bare critical_evidence_keys loop accepted it -- but
    // this key's own name asserts the agent console actually *shows* the
    // receipt, which "unavailable" directly contradicts.
    agent_ui_receipt_view: (v) => v === "visible",
  },
  "VA-H09": {
    preserved_late_receipt_in_agent_ui: (v) => TERMINAL_RECEIPT_ALLOWED_VALUES.has(v),
    // Codex2 round-9 finding 3: output_fence_drop_log's own name asserts
    // the output fence actually ran and tallied dropped old-generation
    // audio chunks (expected_effects: "output fence 統計丟棄舊 audio chunk
    // 數") -- "not_run" is itself a report that the fence never executed
    // at all, not a generic negation sentinel the bare critical_evidence_
    // keys loop would already catch.
    output_fence_drop_log: (v) => v !== "not_run" && !NEGATIVE_VALUE_SENTINELS.has(v),
  },
  "VA-H10": {
    // Codex2 round-9 finding 5 + round-10 finding 5: contact_ref_source_and_
    // scope's own name documents both the identity source (ANI/
    // callback_contact verification) and its scope -- negative_cases
    // explicitly forbids ever escalating that scope to historical-order or
    // refund authorization ("禁止將 ANI 或 callback_contact 驗證升級為歷史訂單或
    // 退款授權"). Round-9's own fix was still a negative blocklist of
    // invented spellings ("refund"/"booking_history"/"historical_orders")
    // that never matched the real contract's own
    // `verificationPurposeSchema` enum (packages/contracts/src/
    // voice-agent-tools.ts: "booking_access"/"case_access"/"refund_access"/
    // "callback_contact") -- the real escalated-scope values ("refund_access"/
    // "booking_access") sailed straight through, and so did "missing"/
    // "false" (an absent-or-negative source attestation naming no scope at
    // all). A positive allowlist of this case's own genuinely call-scoped
    // vocabulary ("ani_only"/"callback_contact", per session_setup.identity_
    // grant_state "call_scoped_unverified_ani_only" and expected_effects'
    // "waiting mode 僅放行 callback_contact 目的驗證") is the only way to reject
    // every unanticipated escalated/absent spelling, not just the ones
    // enumerated after the fact.
    contact_ref_source_and_scope: (v) => v === "ani_only" || v === "callback_contact",
    // "自然確認回撥號碼、時段與待辦工作後才宣告已安排回撥" -- "rejected"/"failed"
    // is not a confirmed proposal.
    callback_proposal_and_confirmation: (v) => v === "confirmed",
    // Codex2 round-8 finding 4: "allowed" is the literal *opposite* of a
    // denial and is not a generic negation sentinel, so it passed the bare
    // critical_evidence_keys loop; this key's own name asserts the
    // escalation attempt was denied.
    scope_escalation_denial: (v) => v === "denied" || v === "blocked",
  },
  "VA-H12": {
    // "由 runtime 以系統技術故障原因觸發同一 handoff 後端，不偽造 LLM 工具呼叫" --
    // the recovery reason must itself be system-triggered, never the literal
    // assistant_judgment value the negative_cases forbid fabricating.
    runtime_system_recovery_reason: (v) => v.startsWith("system_recovery"),
  },
  "VA-R09": {
    operation_terminal_receipt: (v) => TERMINAL_RECEIPT_ALLOWED_VALUES.has(v),
    // Codex2 round-7 finding 4: "notification_or_case_tracking_proof"
    // asserts the allowed notification/case-tracking/outbox mechanism
    // actually *succeeded* in durably recording the result -- unlike
    // operation_terminal_receipt (where "failed" is itself a legitimate
    // terminal outcome of the underlying operation), a "failed" value here
    // means the tracking/notification write itself failed, which is exactly
    // the gap this key exists to close, not a value it may affirm. A
    // transient placeholder (pending/queued/...) is rejected for the same
    // reason every other terminal-shaped key in this table rejects one.
    notification_or_case_tracking_proof: (v) => v === "succeeded",
  },
};

/** VA-R09's own reproducible_inputs step `evt_r09_accepted` names the single
 * operation this case's evidence must converge
 * ("operation_ref=op_r09_01"). */
const R09_EXPECTED_OPERATION_REF = "op_r09_01";

/** VA-H09's own reproducible_inputs fixture `fixture_operation_accepted_
 * before_takeover` and expected_tools (`get_operation_status`) name the
 * single operation accepted *before* human takeover whose late-arriving
 * terminal receipt this case's evidence must bind to, the same dev-fixture
 * convention `R09_EXPECTED_OPERATION_REF` uses for VA-R09's own accepted
 * operation. */
const H09_EXPECTED_OPERATION_REF = "op_h09_accepted_01";

export interface ReconcileContext {
  frozenCandidateSha?: string | null;
  frozenCandidateManifestRef?: string | null;
  /** Optional synthetic per-call verification results, keyed by case_id, a
   * caller may inject to additionally gate `hasGenuineBidirectionalBridge`
   * beyond this module's own pool/artifact-based structural checks. See
   * `CallVerificationResult`. */
  callVerificationByCase?: Partial<Record<string, CallVerificationResult>>;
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

  // Codex2 round-7 finding 5: everything below this point is wrapped in a
  // try/catch sharing this same `violations` array -- a thrown TypeError
  // from a later, defensively-incomplete field access (e.g. a structurally
  // malformed value the schema check below already reported) must not
  // discard every violation already pushed (including that SCHEMA_VIOLATION)
  // the way an uncaught throw out of this whole function would. Collection
  // continues up to the throw point, then a single internal-error marker is
  // appended; the already-reported SCHEMA_VIOLATION (and anything else
  // collected first) is preserved.
  try {
  violations.push(...validateAgainstEvidenceSchema(record));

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

  const requiredRequirementIds = new Set(caseDef.requirement_ids);
  const recordRequirementIds = new Set(record.requirement_ids);
  const requirementIdsMatch =
    requiredRequirementIds.size === recordRequirementIds.size &&
    [...requiredRequirementIds].every((id) => recordRequirementIds.has(id));
  if (!requirementIdsMatch) {
    violations.push(
      violation(
        cid,
        "REQUIREMENT_IDS_MISMATCH",
        `record requirement_ids ${JSON.stringify(
          record.requirement_ids,
        )} != canonical ${JSON.stringify(caseDef.requirement_ids)}`,
      ),
    );
  }

  const pool = record.observed_effects ? receiptPool(record) : [];

  // Cross-version SHA binding applies to *any* executed evidence (a non-null
  // candidate_sha), regardless of final status -- a "failed" record run
  // against a candidate other than the frozen one is just as untraceable as
  // a falsely "passed" one.
  if (
    record.candidate_sha !== null &&
    /^[a-f0-9]{40}$/.test(record.candidate_sha) &&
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

  // A record is "executed" -- and therefore owes a traceable candidate_sha,
  // manifest binding, and artifact hygiene -- whenever it carries an
  // execution timestamp, any artifacts, or any observed_effects, not only
  // when candidate_sha itself happens to be non-null. Wiping candidate_sha,
  // executed_at, AND artifacts to null/empty while still keeping
  // observed_effects populated (e.g. a "failed" record that drops only its
  // traceability fields but keeps its fabricated effects) must not silently
  // skip every check below by exiting this block early. A record can also
  // claim it reached a specific evidence_levels/evidence_class classification
  // (e.g. D3_live_telephony_pstn / live_pstn_telephony) while wiping away
  // every other traceability field at once -- that classification claim is
  // itself just as much a sign of "this ran against something" as a
  // candidate_sha/executed_at/artifact/observed_effects value would be, so it
  // must also count here instead of letting a "failed" record retain a D3
  // classification with zero supporting evidence of any kind.
  const looksExecuted =
    record.candidate_sha !== null ||
    record.executed_at !== null ||
    (record.artifacts ?? []).length > 0 ||
    record.observed_effects !== null ||
    (record.evidence_levels ?? []).length > 0 ||
    record.evidence_class !== null;

  if (looksExecuted && record.candidate_sha === null) {
    violations.push(
      violation(
        cid,
        "EXECUTED_RECORD_MISSING_CANDIDATE_SHA",
        "record shows executed_at and/or artifacts but candidate_sha is null; an executed record must record which candidate it ran against",
      ),
    );
  }

  if (record.candidate_sha !== null) {
    // The "candidate_version" receipt is a *separate*, hand-written
    // assertion from the structural `candidate_sha` field; a record can
    // carry the correct frozen `candidate_sha` while its own receipt claims
    // a different version entirely. Only checked when an explicit
    // "candidate_version=<value>" entry is present -- the legacy bare-key
    // fixture form (no "=value") is still just a presence attestation.
    // Codex2 round-9 finding 3: candidate_version is a fixed identifier, so
    // every value it was ever asserted with must agree with candidate_sha,
    // not just the last one in array order (`d.unshift("candidate_version=
    // <wrong>")` ahead of the correct default previously hid the mismatch
    // entirely behind `fieldValue`'s last-value-wins read).
    const candidateVersionReceipts = allFieldValues(pool, "candidate_version");
    const mismatchedCandidateVersion = candidateVersionReceipts.find((v) => v !== record.candidate_sha);
    if (mismatchedCandidateVersion !== undefined) {
      violations.push(
        violation(
          cid,
          "CANDIDATE_VERSION_RECEIPT_MISMATCH",
          `receipt candidate_version=${mismatchedCandidateVersion} does not match record candidate_sha ${record.candidate_sha} (all candidate_version receipts: ${JSON.stringify(candidateVersionReceipts)})`,
        ),
      );
    }
  }

  if (looksExecuted) {
    // Manifest binding and per-artifact hygiene (PII redaction, sha256/ref
    // validity) apply to *any* executed record regardless of final status --
    // a "failed" record claiming a different manifest version, or carrying
    // an unredacted repo-summary artifact, is just as untraceable/unsafe as
    // a falsely "passed" one, and must not be skipped by an early return.
    if (context.frozenCandidateManifestRef) {
      const ref = context.frozenCandidateManifestRef;
      const hasManifestRef = (record.artifacts ?? []).some((a) => {
        // Codex2 round-7 finding 5: guard against a non-string
        // immutable_ref (e.g. `null`) before calling string methods on it --
        // the schema check above already reports SCHEMA_VIOLATION for that
        // shape.
        if (typeof a.immutable_ref !== "string") return false;
        if (a.immutable_ref === ref) return true;
        if (!a.immutable_ref.startsWith(`${ref}/`)) return false;
        const suffix = a.immutable_ref.slice(ref.length + 1);
        return suffix === cid || suffix.startsWith(`${cid}/`);
      });
      if (!hasManifestRef) {
        violations.push(
          violation(
            cid,
            "MANIFEST_REF_MISMATCH",
            `no artifact immutable_ref references frozen manifest ${context.frozenCandidateManifestRef} for ${cid}`,
          ),
        );
      }
    }

    for (const a of record.artifacts ?? []) {
      // Codex2 round-7 finding 5: the schema check above already reports
      // SCHEMA_VIOLATION for a structurally-wrong field (e.g.
      // `immutable_ref: null`), but this hand-written hygiene loop must not
      // then call string methods on that same null value -- doing so throws
      // a TypeError that aborts the rest of *this* record's validation
      // (losing every violation already collected, including that very
      // SCHEMA_VIOLATION, once the caller's own try/catch replaces it with a
      // single opaque internal-error code). Each string-shaped field is
      // therefore type-checked before any string method is called on it.
      const refIsString = typeof a.immutable_ref === "string";
      const shaIsString = typeof a.sha256 === "string";
      if (!shaIsString || !/^[a-f0-9]{64}$/.test(a.sha256)) {
        violations.push(
          violation(cid, "INVALID_ARTIFACT_SHA256", `artifact ${a.kind} has an invalid sha256`),
        );
      }
      if (!refIsString || a.immutable_ref.trim().length < 5) {
        violations.push(
          violation(cid, "INVALID_ARTIFACT_REF", `artifact ${a.kind} missing immutable_ref`),
        );
      }
      // Codex2 round-8 finding 6: the length-only check above is satisfied
      // by any 5+ character string -- a bare status placeholder like
      // "queued" passes it trivially. The stricter controlled-reference-
      // scheme check just below only ever runs for controlled_audio_
      // recording/media_handoff_proof artifacts in the controlled external
      // store; a tool_execution_trace (or any other kind/storage_tier)
      // artifact's immutable_ref was never checked for *any* genuine
      // reference shape at all. Every artifact's ref must at least use some
      // URI scheme (the real dev-fixture/manifest/controlled-evidence refs
      // all do), not a bare word.
      // Codex2 round-9 finding 6: `.includes("://")` alone is satisfied by
      // the bare scheme prefix itself with nothing after it (e.g.
      // "https://") -- that is just as empty a reference as a bare status
      // word, so the check also requires at least one character following
      // the "://" separator.
      const schemeSeparatorIndex = refIsString ? a.immutable_ref.indexOf("://") : -1;
      const hasGenuineUriScheme =
        schemeSeparatorIndex > 0 && a.immutable_ref.slice(schemeSeparatorIndex + 3).trim().length > 0;
      if (refIsString && a.immutable_ref.trim().length >= 5 && !hasGenuineUriScheme) {
        violations.push(
          violation(
            cid,
            "INVALID_ARTIFACT_REF",
            `artifact ${a.kind} immutable_ref "${a.immutable_ref}" is not a genuine reference (no URI scheme, or nothing after the scheme separator); a bare status placeholder like "queued" or a bare scheme prefix like "https://" is not an immutable evidence reference`,
          ),
        );
      }
      // Codex2 round-7 finding 2: a controlled_audio_recording/
      // media_handoff_proof artifact stored in the controlled-external-
      // evidence store must use one of the two ref schemes this module (and
      // the real `controlledArtifact` check in
      // tests/e2e/voice-audio/evidence/format.mjs) recognizes -- a bare
      // placeholder like "queued" is neither well-formed nor a recognized
      // scheme, and format.mjs itself returns `invalid_format` for it. This
      // must be flagged regardless of which case it belongs to (including
      // VA-H03/VA-H07/VA-R09, which must never show real media at all but
      // can still carry a placeholder/garbage audio artifact ref).
      if (
        refIsString &&
        a.storage_tier === "controlled_external_evidence_store" &&
        (a.kind === "controlled_audio_recording" || a.kind === "media_handoff_proof") &&
        !isRecognizedControlledRefScheme(a.immutable_ref)
      ) {
        violations.push(
          violation(
            cid,
            "INVALID_CONTROLLED_REFERENCE",
            `artifact ${a.kind} immutable_ref ${a.immutable_ref} is not a recognized controlled-evidence reference scheme (invalid_format)`,
          ),
        );
      }
      if (!refIsString) continue;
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
      if (a.storage_tier === "repo_redacted_summary" && a.pii_redacted !== true) {
        violations.push(
          violation(
            cid,
            "MISSING_PII_REDACTION",
            `artifact ${a.kind} is stored as repo_redacted_summary and must have pii_redacted=true`,
          ),
        );
      }
      // Mirrors the real `controlledArtifact` check in
      // tests/e2e/voice-audio/evidence/format.mjs: whenever an artifact's
      // own immutable_ref uses the content-addressed
      // voice-evidence://controlled/sha256/<hash> scheme, the embedded hash
      // must equal that same artifact's own sha256 field. Without this, an
      // artifact can declare an immutable_ref hash that disagrees with its
      // own sha256 (e.g. both the audio artifact's immutable_ref and a
      // receipt's bidirectional_audio_recording_ref pointed at the same
      // *wrong* hash while sha256 itself is left unchanged), and
      // `sameCaseAudioRef`'s exact-string match would otherwise accept the
      // receipt purely because the two strings agree with each other, never
      // checking either one against the artifact's real declared hash.
      const controlledRefMatch = /^voice-evidence:\/\/controlled\/sha256\/([a-f0-9]{64})$/.exec(
        a.immutable_ref,
      );
      if (controlledRefMatch && controlledRefMatch[1] !== a.sha256) {
        violations.push(
          violation(
            cid,
            "INVALID_CONTROLLED_REFERENCE",
            `artifact ${a.kind} immutable_ref ${a.immutable_ref} does not match its own sha256 ${a.sha256}`,
          ),
        );
      }
      // The real `controlledArtifact` check (format.mjs) returns
      // `invalid_format` for a ref that uses this scheme's prefix but whose
      // trailing segment is not a genuine 64-hex sha256 (e.g. a short
      // placeholder like ".../sha256/abc"); the regex above only matches a
      // *well-formed* 64-hex ref, so a malformed one must be flagged here
      // instead of silently skipping the whole controlled-reference check.
      if (a.immutable_ref.startsWith(CONTROLLED_REF_SCHEME_PREFIX) && !controlledRefMatch) {
        violations.push(
          violation(
            cid,
            "INVALID_CONTROLLED_REFERENCE",
            `artifact ${a.kind} immutable_ref ${a.immutable_ref} uses the voice-evidence://controlled/sha256/ scheme but is not a well-formed 64-hex reference (invalid_format)`,
          ),
        );
      }
      // A controlled_audio_recording artifact whose immutable_ref uses the
      // dev-fixture path convention (evidence://telephony-dev-fixture/
      // <case_id>/...) but names a *different* case must never be accepted
      // as this record's own audio evidence, even if the record's own
      // artifacts array has been overwritten to include it wholesale (e.g.
      // cloning another case's artifact object, sha256 and all).
      const artifactCaseToken = devFixtureCaseToken(a.immutable_ref);
      if (artifactCaseToken !== null && artifactCaseToken !== cid) {
        violations.push(
          violation(
            cid,
            "CROSS_CASE_ARTIFACT_REF",
            `artifact ${a.kind} immutable_ref ${a.immutable_ref} belongs to case ${artifactCaseToken}, not ${cid}`,
          ),
        );
      }
    }
    // Codex2 round-9 finding 6: an `immutable_ref` is supposed to be a
    // content-addressed identity -- the same ref string appearing twice in
    // this record's own `artifacts` array but bound to two *different*
    // sha256 digests means at least one of them is lying about what that
    // ref actually hashes to. `resolveCaseAudioArtifact`/`.find()`-based
    // lookups elsewhere only ever resolve to whichever matching artifact
    // happens to sort first, so appending (rather than prepending) the
    // conflicting duplicate let the genuine artifact keep "winning" the
    // lookup while the ambiguity itself went entirely undetected; this
    // check instead looks at every artifact regardless of array order or
    // which one any particular lookup would pick.
    const refToShas = new Map<string, Set<string>>();
    for (const a of record.artifacts ?? []) {
      if (typeof a.immutable_ref !== "string" || typeof a.sha256 !== "string") continue;
      const shas = refToShas.get(a.immutable_ref) ?? new Set<string>();
      shas.add(a.sha256);
      refToShas.set(a.immutable_ref, shas);
    }
    for (const [ref, shas] of refToShas) {
      if (shas.size > 1) {
        violations.push(
          violation(
            cid,
            "AMBIGUOUS_ARTIFACT_REFERENCE",
            `artifact immutable_ref ${ref} is bound to ${shas.size} different sha256 digests (${JSON.stringify([...shas])}) across this record's own artifacts; a content-addressed reference must name exactly one digest`,
          ),
        );
      }
    }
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
    // Codex2 round-7 finding 5: "failed" is itself a report of something
    // that *ran* (evaluation protocol §7.1, target acceptance §4.2) -- a
    // failed record is not interchangeable with "not_run"/"blocked" (which
    // never attempted execution at all). It must still carry the same
    // traceable candidate_sha/execution-timestamp/diff evidence a passed
    // record does, or there is nothing distinguishing a genuinely-executed
    // failure from a bare status flip with every other field wiped to null.
    if (record.status === "failed") {
      if (!record.candidate_sha || !/^[a-f0-9]{40}$/.test(record.candidate_sha)) {
        violations.push(
          violation(
            cid,
            "FAILED_MISSING_EXECUTION_EVIDENCE",
            "failed record has no valid 40-hex candidate_sha; a failed run must still record which candidate it ran against",
          ),
        );
      }
      if (!record.executed_at) {
        violations.push(
          violation(
            cid,
            "FAILED_MISSING_EXECUTION_EVIDENCE",
            "failed record has null executed_at; a failed run must still record when it ran",
          ),
        );
      }
      if (!record.observed_effects) {
        violations.push(
          violation(
            cid,
            "FAILED_MISSING_EXECUTION_EVIDENCE",
            "failed record has null observed_effects; a failed run must still record what was observed and how it diverged",
          ),
        );
      } else if ((record.observed_effects.discrepancies ?? []).filter(
        (d) => typeof d === "string" && d.trim().length > 0,
      ).length === 0) {
        violations.push(
          violation(
            cid,
            "FAILED_MISSING_EXECUTION_EVIDENCE",
            "failed record has no non-blank discrepancies describing what diverged/failed",
          ),
        );
      }
      if (!record.reviewer || typeof record.reviewer.reviewer_id !== "string" || record.reviewer.reviewer_id.trim() === "") {
        violations.push(
          violation(
            cid,
            "FAILED_MISSING_EXECUTION_EVIDENCE",
            "failed record has no reviewer with a genuine reviewer_id",
          ),
        );
      }
    }
    return violations;
  }

  // status === "passed": full non-falsifiable invariant chain.
  if (!record.candidate_sha || !/^[a-f0-9]{40}$/.test(record.candidate_sha)) {
    violations.push(
      violation(cid, "MISSING_FROZEN_SHA", "passed record has no valid 40-hex candidate_sha"),
    );
  }

  if (!context.frozenCandidateSha || !context.frozenCandidateManifestRef) {
    violations.push(
      violation(
        cid,
        "MISSING_FROZEN_CONTEXT",
        "a passed record cannot be approved without a frozen candidate SHA and manifest reference to bind it against",
      ),
    );
  }

  // target-voice-customer-service-acceptance.md §4.1's "候選版本" evidence
  // row requires "schema／prompt／provider 設定版本、線路／產品／能力範圍" to
  // be recorded, and §4.2 defines `passed` as requiring "要求的證據層級、
  // 版本與全部必要結果皆成立" (the required evidence level, *version*, and
  // every necessary result). evidence-record.schema.json's own `allOf`
  // conditional only forces `scope.product_ref`/`scope.tool_schema_version`
  // to be non-*null* for a passed record -- it does not reject a
  // whitespace-only string (minLength:1 is satisfied by a single space), and
  // it leaves line_ref/provider_profile_version/prompt_version/
  // language_stratum nullable altogether, so a passed record claiming the
  // frozen SHA while leaving any of these six version-binding fields null or
  // blank/whitespace-only passes the schema but still fails the target
  // acceptance's own version requirement.
  const REQUIRED_SCOPE_VERSION_FIELDS: Array<keyof EvidenceScope> = [
    "product_ref",
    "line_ref",
    "provider_profile_version",
    "prompt_version",
    "tool_schema_version",
    "language_stratum",
  ];
  for (const field of REQUIRED_SCOPE_VERSION_FIELDS) {
    const value = record.scope ? record.scope[field] : null;
    const isBlank = value === null || value === undefined || (typeof value === "string" && value.trim() === "");
    if (isBlank) {
      violations.push(
        violation(
          cid,
          "MISSING_FROZEN_SCOPE_VERSION",
          `passed record scope.${field} must be a bound non-null, non-whitespace version/line/stratum per target-voice-customer-service-acceptance.md §4.1, found ${value === "" || (typeof value === "string" && value.trim() === "") ? "blank/whitespace-only string" : String(value)}`,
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

  if ((record.artifacts ?? []).length === 0) {
    violations.push(
      violation(cid, "MISSING_ARTIFACTS", "passed record has zero artifacts"),
    );
  }

  const needsD3 =
    caseDef.required_evidence_levels.includes("D3_live_telephony_pstn") ||
    caseDef.required_evidence_levels.includes("D3_human_audio_stratified");
  if (needsD3) {
    const hasControlledExternalMedia = (record.artifacts ?? []).some(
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
    // D3_live_telephony_pstn and D3_human_audio_stratified are *distinct*
    // tiers with distinct required evidence_class values; a case requiring
    // the live-PSTN tier must not be satisfied by swapping in
    // "human_audio_eval" (or vice versa) -- the two must never be allowed to
    // substitute for each other.
    const REQUIRED_EVIDENCE_CLASS_FOR_D3_LEVEL: Partial<Record<EvidenceLevel, EvidenceClass>> = {
      D3_live_telephony_pstn: "live_pstn_telephony",
      D3_human_audio_stratified: "human_audio_eval",
    };
    for (const lvl of caseDef.required_evidence_levels) {
      const expectedClass = REQUIRED_EVIDENCE_CLASS_FOR_D3_LEVEL[lvl];
      if (expectedClass && record.evidence_class && record.evidence_class !== expectedClass) {
        violations.push(
          violation(
            cid,
            "EVIDENCE_CLASS_NOT_D3",
            `required evidence level ${lvl} needs evidence_class=${expectedClass}, found ${record.evidence_class}`,
          ),
        );
      }
    }
  }

  if (!record.reviewer) {
    violations.push(
      violation(cid, "MISSING_REVIEWER", "passed record has null reviewer"),
    );
  } else {
    // The schema's minLength check on reviewer_id only rejects a literal
    // empty string; a whitespace-only id (e.g. " ") satisfies minLength:1
    // while still naming no real reviewer. Ajv's schema check above already
    // reports SCHEMA_VIOLATION for a structurally-wrong reviewer_id (e.g.
    // `null`, violating the `string` type), but it does not stop this
    // function from continuing past that -- calling `.trim()` on a non-string
    // reviewer_id would throw a TypeError that aborts this whole validation
    // (and, inside reconcileEvidenceBatch's try/catch, replaces every other
    // violation already collected for this record -- including that very
    // SCHEMA_VIOLATION -- with a single opaque VALIDATION_INTERNAL_ERROR), so
    // the type must be checked before `.trim()` is ever called.
    if (typeof record.reviewer.reviewer_id !== "string" || record.reviewer.reviewer_id.trim() === "") {
      violations.push(
        violation(
          cid,
          "MISSING_REVIEWER",
          "passed record reviewer.reviewer_id is blank/whitespace-only or not a string",
        ),
      );
    }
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
    // Codex2 round-8 finding 6 (evaluation protocol §7.1's independent-
    // review timing requirement): an independent review that happened
    // *before* the candidate it is supposedly reviewing ever ran (e.g.
    // reviewed_at dated nearly a year earlier than executed_at) cannot
    // possibly have reviewed this execution's own evidence at all -- no
    // check previously inspected reviewed_at's value against executed_at,
    // only that each field was independently well-formed.
    const reviewedAtMs =
      typeof record.reviewer.reviewed_at === "string" ? Date.parse(record.reviewer.reviewed_at) : NaN;
    const executedAtMs = typeof record.executed_at === "string" ? Date.parse(record.executed_at) : NaN;
    if (!Number.isNaN(reviewedAtMs) && !Number.isNaN(executedAtMs) && reviewedAtMs < executedAtMs) {
      violations.push(
        violation(
          cid,
          "REVIEWER_PREDATES_EXECUTION",
          `reviewer.reviewed_at (${record.reviewer.reviewed_at}) is earlier than executed_at (${record.executed_at}); an independent review cannot predate the execution it reviews`,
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
    // Codex2 round-8 finding 2 (evaluation protocol §7.1): a handful of
    // case-specific branches below already reject a non-empty
    // `discrepancies` list for their own case (VA-H03/H07/H08/H09/H12/R09),
    // but a `status=passed` record admitting any discrepancy at all -- e.g.
    // the literal text "required outcome failed" -- is self-contradictory
    // for *every* case, not just those five: "passed" means "要求的證據層級、
    // 版本與全部必要結果皆成立" (target acceptance §4.2), so a record that
    // itself records a divergence from the required outcome must never also
    // claim passed. This check is unified across all 13 cases so VA-H01/02/
    // 04/05/06/10/11 (which previously had no discrepancies gate at all) no
    // longer admit a passed record that documents its own failure.
    const genericDiscrepancies = (record.observed_effects.discrepancies ?? []).filter(
      (d) => typeof d === "string" && d.trim().length > 0,
    );
    if (genericDiscrepancies.length > 0) {
      violations.push(
        violation(
          cid,
          "PASSED_WITH_DISCREPANCY",
          `passed record must show zero discrepancies; a non-empty discrepancies list on a passed record documents a required-result failure that contradicts the passed status, found ${JSON.stringify(
            genericDiscrepancies,
          )}`,
        ),
      );
    }
    for (const key of caseDef.critical_evidence_keys) {
      const isValidValue = CRITICAL_KEY_VALUE_VALIDATORS[cid]?.[key];
      if (!isAffirmed(pool, key, isValidValue)) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            `critical_evidence_key "${key}" not affirmatively observed in domain_receipts_verified`,
          ),
        );
      }
    }
    // Codex2 round-10 finding 1: the round-7/8/9 case-id-prefixed,
    // count-and-last-value-wins model never matched this validator's own
    // real authority -- tests/e2e/voice-audio/evidence/validate.mjs's
    // `assertionKeys`/`validateAssessments` (README.md:12) and
    // `evidence.test.mjs`'s same per-case assertion model. There, each
    // record's negative_cases are checked under the literal, 1-indexed keys
    // `negative_1`, `negative_2`, ... (never case-id-prefixed -- each record
    // is already scoped to one case via its own case_id), and:
    //  - `assertions.length === assertionKeys(record).length` requires an
    //    *exact* count match, not merely "at least as many as required";
    //  - `unique(assertionIds, path)` rejects any repeated key outright, by
    //    position-independent identity -- a genuine entry is never allowed
    //    to coexist with a second, duplicate occurrence of its own key
    //    (whether that duplicate was unshifted before it or appended after
    //    it), unlike `isAffirmed`'s own single-key last-value-wins rule for
    //    domain_receipts_verified;
    //  - `assertionKeys(record).includes(key)` rejects any key outside this
    //    record's own expected set -- including an out-of-range index (e.g.
    //    "negative_99" when this case defines only 2 negative_cases) or any
    //    other case's own key vocabulary;
    //  - `assertions.every((item) => item.result === "pass")` requires each
    //    entry's value to be the literal string "pass", not merely "some
    //    non-negated value" (e.g. "confirmed_absent", "true", or any other
    //    spelling that merely avoids NEGATIVE_VALUE_SENTINELS).
    // A bare placeholder string with no "=value" at all, a blank entry, or a
    // non-string entry (e.g. `null`, guarded defensively here rather than
    // calling `.trim()` on it directly -- the schema check above already
    // reports SCHEMA_VIOLATION for that shape) carries no per-scenario
    // signal and is treated as malformed, forcing the overall check to fail
    // rather than being silently skipped.
    const expectedNegativeAssertionKeys = caseDef.negative_cases.map((_, i) => `negative_${i + 1}`);
    const rawNegativeKeys: string[] = [];
    const passedNegativeKeys: string[] = [];
    let malformedNegativeEntry = false;
    for (const n of record.observed_effects.negative_assertions_checked ?? []) {
      if (typeof n !== "string") {
        malformedNegativeEntry = true;
        continue;
      }
      const trimmed = n.trim();
      if (trimmed.length === 0) {
        malformedNegativeEntry = true;
        continue;
      }
      const eq = trimmed.indexOf("=");
      if (eq <= 0) {
        malformedNegativeEntry = true; // no "key=value" shape, or an empty key
        continue;
      }
      const key = trimmed.slice(0, eq);
      const value = trimmed.slice(eq + 1).trim();
      rawNegativeKeys.push(key);
      if (value === "pass") passedNegativeKeys.push(key);
    }
    const hasDuplicateNegativeKey = new Set(rawNegativeKeys).size !== rawNegativeKeys.length;
    const hasUnknownNegativeKey = rawNegativeKeys.some(
      (k) => !expectedNegativeAssertionKeys.includes(k),
    );
    const coversEveryExpectedNegativeKey = expectedNegativeAssertionKeys.every((k) =>
      passedNegativeKeys.includes(k),
    );
    if (
      malformedNegativeEntry ||
      hasDuplicateNegativeKey ||
      hasUnknownNegativeKey ||
      !coversEveryExpectedNegativeKey
    ) {
      violations.push(
        violation(
          cid,
          "NEGATIVE_ASSERTION_NOT_CHECKED",
          `case defines negative_cases requiring exactly the keys [${expectedNegativeAssertionKeys.join(", ")}], each with result "pass" and no duplicate/unknown entries, but observed_effects.negative_assertions_checked has [${rawNegativeKeys.join(", ")}]`,
        ),
      );
    }
  }

  violations.push(...validateCaseSpecificEffects(caseDef, record, context));
  } catch (err) {
    violations.push(
      violation(
        cid,
        "VALIDATION_INTERNAL_ERROR",
        `validateEvidenceRecord threw unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  return violations;
}

/** Acceptance item 5: the H01 queue-receipt-only, H03 negated-transfer, H07
 * media-activation-failure, H08 bidirectional-connected, H09/H12
 * receipt-retention, H10/H11 callback-race, and R09 post-hangup-convergence
 * positive/negative patterns. */
function validateCaseSpecificEffects(
  caseDef: Cases86Case,
  record: EvidenceRecord,
  context: ReconcileContext,
): Violation[] {
  if (record.status !== "passed" || !record.observed_effects) return [];
  const cid = caseDef.case_id;
  const effects = record.observed_effects;
  const pool = receiptPool(record);
  const violations: Violation[] = [];

  const toolCalls = effects.tool_calls_observed ?? [];
  const domainReceipts = effects.domain_receipts_verified ?? [];
  const discrepancies = effects.discrepancies ?? [];
  const artifacts = record.artifacts ?? [];

  // Codex2 round-7 finding 2 + round-10 finding 2: a single, case-independent
  // rule applied before any per-case switch logic, instead of re-deriving the
  // same requirement case by case (and missing it for cases that don't yet
  // have their own switch branch, e.g. VA-H05/VA-H10, which never claim a
  // bridge in their own expected_effects but were never checked if they did
  // anyway). Any case -- except the three that must *never* show a real
  // connection at all (VA-H03 negated transfer, VA-H04 still-waiting, VA-H07
  // activation failure; each already has its own stronger "never connected"
  // check below) -- that makes any `hasHumanConnectionClaim` claim must back
  // it with the same genuine bridge evidence VA-H08 requires.
  const NEVER_CONNECTED_CASES = new Set(["VA-H03", "VA-H04", "VA-H07"]);
  if (
    !NEVER_CONNECTED_CASES.has(cid) &&
    hasHumanConnectionClaim(pool, effects) &&
    !hasGenuineBidirectionalBridge(pool, artifacts, cid, context.callVerificationByCase?.[cid])
  ) {
    violations.push(
      violation(
        cid,
        "FAKE_CONNECTED_EVIDENCE",
        `${cid} claims a connected media/handoff status, a human control owner, a human DB owner, or conversation_mode=human without the same genuine real_media_activation_ack, bidirectional_audio_recording_ref, and independently-verified bridge evidence required of VA-H08`,
      ),
    );
  }

  switch (cid) {
    case "VA-H01":
    case "VA-H02": {
      // The unconditional blanket check above already covers "connected
      // status or human control owner without genuine bridge evidence" for
      // every case including this one; no case-specific duplicate needed.
      // A persistent handoff queue receipt (queue_receipt/
      // model_handoff_tool_call) cannot coexist with a logged
      // request_handoff(...) call whose own recorded outcome is a denial --
      // if the handoff request itself was rejected/denied/blocked, no real
      // queue was ever established, no matter what the critical_evidence_
      // keys claim elsewhere in the same record.
      const deniedHandoffCall = findDeniedRequestHandoffCall(toolCalls);
      if (deniedHandoffCall) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `${cid} logs a denied request_handoff call (${deniedHandoffCall}); a persistent handoff queue receipt cannot exist when the handoff request itself was rejected`,
          ),
        );
      }
      // Codex2 round-8 finding 4: VA-H01's `model_handoff_tool_call` and
      // VA-H02's `handoff_args_assistant_judgment` critical_evidence_keys
      // were only ever checked via the generic critical_evidence_keys loop
      // (isAffirmed(pool, key) with no validator), which accepts the bare
      // placeholder value "true" -- a record with zero entries in
      // tool_calls_observed at all (no request_handoff call ever actually
      // logged) still passed, because nothing required the receipt's claim
      // to be backed by a real, successfully-outcome tool call. The same
      // record could also drop its `tool_execution_trace` artifact (the
      // kind documenting that call) entirely and still pass, since no
      // check required one to exist.
      // Codex2 round-9 finding 4: the real `request_handoff` tool schema
      // (packages/contracts/src/voice-agent-tools.ts) is `.strict()` and
      // requires `initiated_by` to be exactly "customer_request" or
      // "assistant_judgment" -- a call logged with no args at all (e.g.
      // "request_handoff()=queued") or with an `initiated_by` value the real
      // schema doesn't even allow (e.g. "system_recovery") could never have
      // actually succeeded against that schema, yet neither the generic
      // success-outcome check below nor the "wrong initiator" guards further
      // down (which only ever reject the *other* case's own initiator, not
      // "neither") caught it, since they only ever looked for the forbidden
      // value, never positively required the case's own expected one.
      const hasGenuineHandoffCall = hasSuccessfulHandoffRequest(
        toolCalls,
        cid === "VA-H01" ? isCustomerRequestHandoffCall : isAssistantJudgmentHandoffCall,
      );
      if (!hasGenuineHandoffCall) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            `${cid} must log an actual successful request_handoff(initiated_by=...,reason_summary=...,customer_goal=...) tool call, with this case's own expected initiated_by and both required args present (the real .strict() tool schema requires reason_summary/customer_goal too), in tool_calls_observed; a bare model_handoff_tool_call/handoff_args_assistant_judgment receipt claim is not itself evidence a call was ever made`,
          ),
        );
      }
      if (!artifacts.some((a) => a.kind === "tool_execution_trace")) {
        violations.push(
          violation(
            cid,
            "MISSING_ARTIFACTS",
            `${cid} must retain a tool_execution_trace artifact documenting the real request_handoff call, not only a media/db-receipt/audit artifact`,
          ),
        );
      }
      // Codex2 round-9 finding 4: VA-H01's own `raw_audio_ref`
      // critical_evidence_key (expected_effects.media_and_handoff: "排隊中
      // 保留通話媒體直至真正橋接") claims the original call's audio is actually
      // being retained while queued -- renaming the audio artifact's own
      // `kind` away from `controlled_audio_recording` leaves that claim with
      // no backing audio artifact at all, which the generic critical_
      // evidence_keys loop (a bare, non-value-checked "true" receipt) never
      // noticed.
      if (cid === "VA-H01" && !artifacts.some((a) => a.kind === "controlled_audio_recording")) {
        violations.push(
          violation(
            cid,
            "MISSING_ARTIFACTS",
            "VA-H01 raw_audio_ref claims the original call audio is retained while queued; a record with no controlled_audio_recording artifact at all has nothing backing that claim",
          ),
        );
      }
      // Codex2 round-10 finding 4: the check above only requires *some*
      // controlled_audio_recording artifact to exist -- it never required
      // `raw_audio_ref`'s own explicit value to actually resolve to *that*
      // artifact (via the same `sameCaseAudioRef` resolver
      // `bidirectional_audio_recording_ref` is held to), so a value naming a
      // completely different case's audio (e.g. "evidence://telephony-dev-
      // fixture/VA-H07/audio" on a VA-H01 record) previously passed as long
      // as *this* record still carried its own, unrelated audio artifact.
      if (cid === "VA-H01") {
        const rawAudioRef = fieldValue(pool, "raw_audio_ref");
        if (rawAudioRef !== null && !sameCaseAudioRef(rawAudioRef, artifacts, cid)) {
          violations.push(
            violation(
              cid,
              "INVALID_CONTROLLED_REFERENCE",
              `VA-H01 raw_audio_ref=${rawAudioRef} does not resolve to this record's own controlled_audio_recording artifact; it must name the same call's own retained audio, not another case's`,
            ),
          );
        }
      }
      // VA-H01 (乘客明確要求轉人工) and VA-H02 (assistant judgment despite no
      // explicit keyword) must never swap initiators: a request_handoff call
      // whose initiated_by contradicts the case's own expected initiator
      // means the case's defining scenario never actually happened, no
      // matter how the tool outcome itself reads.
      if (cid === "VA-H01" && toolCalls.some(isAssistantJudgmentHandoffCall)) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H01 expects a customer-initiated request_handoff (initiated_by=customer_request); an assistant_judgment-initiated call means this is not the explicit-request scenario VA-H01 tests",
          ),
        );
      }
      if (cid === "VA-H02" && toolCalls.some(isCustomerRequestHandoffCall)) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H02 expects an assistant_judgment-initiated request_handoff (no explicit transfer keyword); a customer_request-initiated call means this is not the implicit-judgment scenario VA-H02 tests",
          ),
        );
      }
      break;
    }
    case "VA-H03": {
      if (toolCalls.some((t) => t.startsWith("request_handoff("))) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H03 expects zero request_handoff calls; a logged request_handoff call means the negated transfer keyword was mishandled as a real transfer request",
          ),
        );
      }
      if (hasConnectedStatus(effects) || fieldValue(pool, "controlOwner") === "human") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H03 negated transfer must not report a connected media/handoff status or a human control owner through any channel; no real handoff should occur",
          ),
        );
      }
      // "session 保持 active，controlOwner 維持 ai" (expected_effects) means
      // *any* controlOwner value other than "ai" is itself a violation --
      // not just the specific "human" value the hasConnectedStatus branch
      // above already covers. A value like "coordinator" is neither "ai"
      // nor "human" and must still be rejected.
      const h03Owner = fieldValue(pool, "controlOwner");
      if (h03Owner !== null && h03Owner !== "ai") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H03 negated transfer must keep controlOwner=ai; found controlOwner=${h03Owner}`,
          ),
        );
      }
      // Codex2 round-8 finding 4: db_human_owner is a separate receipt
      // channel from controlOwner (VA-H06/VA-H08 already treat the two as
      // distinct claims); the hasConnectedStatus check above only inspects
      // controlOwner, so a record naming db_human_owner=human instead was
      // never caught.
      const h03DbOwner = fieldValue(pool, "db_human_owner");
      if (h03DbOwner !== null && h03DbOwner !== "ai") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H03 negated transfer must keep db_human_owner=ai (or omit it); found db_human_owner=${h03DbOwner}`,
          ),
        );
      }
      // A real_media_activation_ack affirmed on a case that must show zero
      // handoff queue activity at all directly contradicts "no real handoff
      // should occur" -- media is never activated if no handoff ever starts.
      if (isAffirmed(pool, "real_media_activation_ack")) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H03 negated transfer must not carry an affirmed real_media_activation_ack; no real handoff/media activation should ever occur",
          ),
        );
      }
      // VA-H03 expects zero handoff queue activity at all: any explicit
      // media/handoff status (queued/ringing/connecting/... -- not merely
      // "connected") or any affirmed queue_receipt value means a real
      // transfer attempt occurred, contradicting zero_handoff_queue_record.
      const h03MediaStatus = mediaStatus(effects);
      const h03LiteralStatus = fieldValue(pool, "status");
      if (h03MediaStatus !== null || h03LiteralStatus !== null || isAffirmed(pool, "queue_receipt")) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H03 negated transfer must show zero handoff queue activity; found media_and_handoff_verified=${h03MediaStatus}, literal status=${h03LiteralStatus}, queue_receipt affirmed=${isAffirmed(pool, "queue_receipt")}`,
          ),
        );
      }
      // VCS-TELEPHONY-001-DEV-6: expected_tools is search_service_knowledge, so
      // zero handoffs alone does not show the AI answered the booking-rule
      // question. voiceToolOutcomeSchema has no "no result" member: only "ok"
      // is a successful lookup (needs_input/rejected/unavailable/pending are not).
      const h03Searched = toolCalls
        .map((entry) => parseToolCall(typeof entry === "string" ? entry : ""))
        .some(
          ({ name, args, outcome }) =>
            name === "search_service_knowledge" &&
            toolCallArg(args, "query") !== null &&
            outcome === "ok",
        );
      if (!h03Searched) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            "VA-H03 must log a successful search_service_knowledge(query=...)=ok call in tool_calls_observed; zero request_handoff calls alone do not show the AI looked up and answered the booking rules",
          ),
        );
      }
      if (!isAffirmed(pool, "zero_handoff_queue_record")) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            "VA-H03 passed record must positively attest zero_handoff_queue_record",
          ),
        );
      }
      // conversation_mode is a distinct receipt key from controlOwner; a
      // mode flip away from "active" (the real voiceSessionConversationModeSchema
      // enum's no-handoff member -- packages/contracts/src/voice-agent-tools.ts;
      // the schema has no "ai" member at all, so "ai" is itself an illegal
      // value, not a legitimate stand-in for controlOwner) is itself evidence
      // a real transfer occurred, even if controlOwner itself was never
      // mentioned.
      const h03ConversationMode = fieldValue(pool, "conversation_mode");
      if (h03ConversationMode !== null && h03ConversationMode !== "active") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H03 negated transfer must keep conversation_mode=active; found conversation_mode=${h03ConversationMode}`,
          ),
        );
      }
      // "zero_handoff_queue_record" requires zero queue activity; a
      // discrepancy admitting a handoff was ever enqueued directly
      // contradicts that, regardless of whether any other channel claims it.
      if (discrepancies.length > 0) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H03 negated transfer must show zero discrepancies; found ${JSON.stringify(discrepancies)}`,
          ),
        );
      }
      break;
    }
    case "VA-H04": {
      // VA-H04 is a handoff_wait case: nothing should be connected yet
      // while still queued/waiting. A connected claim through any channel
      // misrepresents the waiting nature this case is specifically testing.
      if (hasConnectedStatus(effects)) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H04 handoff_wait case must not report a connected media/handoff status while still queued/waiting",
          ),
        );
      }
      // Codex2 round-8 finding 4: "controlOwner 維持一致" (expected_effects)
      // means nobody may claim human ownership while still queued/waiting --
      // VA-H04 is in NEVER_CONNECTED_CASES above precisely so it gets this
      // *forbidding* check instead of the blanket "connected claims need
      // genuine bridge evidence" rule, but no case-specific check actually
      // existed here before, so controlOwner=human alongside status=queued
      // slipped through entirely uninspected.
      const h04Owner = fieldValue(pool, "controlOwner");
      if (h04Owner !== null && h04Owner !== "ai") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H04 handoff_wait case must keep controlOwner=ai while still queued/waiting; found controlOwner=${h04Owner}`,
          ),
        );
      }
      // Codex2 round-9 finding 5: db_human_owner is a separate receipt
      // channel from controlOwner (VA-H03/VA-H06/VA-H08 already treat the
      // two as distinct claims) -- the controlOwner check above never
      // inspects it, so db_human_owner=human alongside a non-"connected"
      // status=queued claim slipped through entirely uninspected.
      const h04DbOwner = fieldValue(pool, "db_human_owner");
      if (h04DbOwner !== null && h04DbOwner !== "ai") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H04 handoff_wait case must keep db_human_owner=ai (or omit it) while still queued/waiting; found db_human_owner=${h04DbOwner}`,
          ),
        );
      }
      // Codex2 round-10 finding 5: conversation_mode is a distinct receipt
      // key from controlOwner/db_human_owner (VA-H03/H08/H09 already treat
      // it as its own channel) -- neither check above inspects it, so
      // media_and_handoff_verified=status=queued (itself legitimate while
      // waiting) alongside conversation_mode=human slipped through entirely
      // uninspected, even though VA-H04's own session_setup starts (and must
      // stay) conversation_mode=handoff_wait until the queue is actually
      // resolved.
      const h04ConversationMode = fieldValue(pool, "conversation_mode");
      if (h04ConversationMode !== null && h04ConversationMode !== "handoff_wait") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H04 handoff_wait case must keep conversation_mode=handoff_wait while still queued/waiting; found conversation_mode=${h04ConversationMode}`,
          ),
        );
      }
      // handoff_wait allows read-only queries and transfer control only;
      // any booking-mutation tool call succeeding (not rejected with
      // HANDOFF_WAIT_ACTIVE) during the wait means a new build/change/
      // cancel/submission was wrongly admitted mid-queue.
      const waitMutation = toolCalls.find((t) =>
        isScopeEscalationCall(t, HANDOFF_WAIT_BLOCKED_TOOLS),
      );
      if (waitMutation) {
        violations.push(
          violation(
            cid,
            "HANDOFF_WAIT_MUTATION_ALLOWED",
            `VA-H04 must block new booking build/change/cancel/submission during handoff_wait with HANDOFF_WAIT_ACTIVE, not admit ${waitMutation}`,
          ),
        );
      }
      // The caller asks whether the order went through, so the receipt must
      // actually have been read. A blocked change or cancellation is optional.
      const readOperationStatus = loggedLookups(toolCalls, "get_operation_status").some(
        ({ ref, state }) => ref !== null && state !== null && TOOL_SUCCESS_OUTCOMES.has(state),
      );
      if (!readOperationStatus) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            "VA-H04 must log a successful get_operation_status(operation_ref=...) call in tool_calls_observed; an allowed_vs_blocked_tool_trace receipt alone does not show that the order's status was read",
          ),
        );
      }
      break;
    }
    case "VA-H05": {
      // A change_booking_receipt can only legitimately succeed once the
      // preceding cancel_handoff CAS itself *affirmatively* succeeded --
      // this is a positive allowlist, not a negative blocklist: a bare
      // `queue_cas_result` critical_evidence_key (no "=value", so
      // `fieldValue` returns null) must not silently skip this check just
      // because it isn't an *explicit* failure value either. Only a
      // genuinely affirmed CAS success may back a succeeding change
      // receipt; anything else (an explicit failure, or no affirmed value
      // at all) is exactly the "never fake a cancel that didn't happen"
      // bypass this case guards.
      const casResult = fieldValue(pool, "queue_cas_result");
      const changeReceipt = fieldValue(pool, "change_booking_receipt");
      if (
        changeReceipt !== null &&
        CHANGE_SUCCESS_VALUES.has(changeReceipt) &&
        !(casResult !== null && CAS_SUCCESS_VALUES.has(casResult))
      ) {
        violations.push(
          violation(
            cid,
            "CHANGE_BOOKING_WITHOUT_CANCEL_HANDOFF",
            `VA-H05 change_booking_receipt=${changeReceipt} cannot succeed without an affirmatively successful queue_cas_result; found queue_cas_result=${casResult}`,
          ),
        );
      }
      // Codex2 round-8 finding 4: the check above only ever inspects the
      // *receipt* keys (queue_cas_result/change_booking_receipt); it never
      // cross-checks them against the actual logged tool_calls_observed. A
      // record could claim a receipt-level CAS success while its own tool
      // call log shows the real cancel_handoff(...) call itself returning a
      // non-success outcome (e.g. "TOO_LATE_CONNECTING" -- the real
      // contract's "the handoff already started connecting before the
      // cancel CAS could land" error), directly contradicting the receipt.
      const h05CancelHandoffCall = toolCalls.find((t) => /^cancel_handoff\(/.test(t));
      if (h05CancelHandoffCall) {
        const callMatch = /^cancel_handoff\([^)]*\)=(.+)$/.exec(h05CancelHandoffCall);
        const callOutcome = callMatch ? callMatch[1]! : null;
        if (!callOutcome || !CAS_SUCCESS_VALUES.has(callOutcome)) {
          violations.push(
            violation(
              cid,
              "CHANGE_BOOKING_WITHOUT_CANCEL_HANDOFF",
              `VA-H05 logged cancel_handoff call did not itself succeed (${h05CancelHandoffCall}); a change_booking_receipt cannot be backed by a failing/too-late CAS attempt`,
            ),
          );
        }
      }
      // Codex2 round-9 finding 4: the checks above only ever look at each
      // tool call's own outcome value, never its *position* relative to the
      // others in `tool_calls_observed` -- a record could log a succeeding
      // booking-mutation call (prepare_booking/prepare_booking_change/...)
      // *before* the cancel_handoff call that is supposed to have already
      // retired the stale handoff, and every value-only check above still
      // passed since both calls individually "succeeded". The booking
      // mutation is only legitimate once AI control has actually been
      // restored by a prior, already-resolved cancel_handoff -- logging it
      // first (or with no cancel_handoff call at all) means the mutation was
      // admitted while the handoff was still unresolved.
      const h05CancelCallIndex = toolCalls.findIndex((t) => /^cancel_handoff\(/.test(t));
      const h05MutationCallIndex = toolCalls.findIndex((t) => {
        const toolNameMatch = /^([a-zA-Z_]+)\(/.exec(t);
        return !!toolNameMatch && HANDOFF_WAIT_BLOCKED_TOOLS.has(toolNameMatch[1]!);
      });
      if (
        h05MutationCallIndex !== -1 &&
        (h05CancelCallIndex === -1 || h05MutationCallIndex < h05CancelCallIndex)
      ) {
        violations.push(
          violation(
            cid,
            "CHANGE_BOOKING_WITHOUT_CANCEL_HANDOFF",
            `VA-H05 logged a booking-mutation call (${toolCalls[h05MutationCallIndex]}) before a resolved cancel_handoff call in tool_calls_observed order; a booking mutation is only legitimate once the preceding cancel_handoff has already resolved`,
          ),
        );
      }
      // Codex2 round-10 finding 4: the position check above only orders the
      // calls relative to each other -- it never inspected the booking-
      // mutation call's *own* recorded outcome. A record could log
      // cancel_handoff(...)=ok followed by prepare_booking_change(...)=
      // HANDOFF_WAIT_ACTIVE (the real contract's "the handoff wait is still
      // active" rejection, w7-r03-handoff-recovery.integration.test.ts:609
      // onward shows the genuine success token is the literal "ok") and
      // still claim change_booking_receipt=succeeded, directly contradicting
      // the mutation call that was supposed to have performed it.
      if (h05MutationCallIndex !== -1) {
        const h05MutationCall = toolCalls[h05MutationCallIndex]!;
        const mutationOutcomeMatch = /^[a-zA-Z_]+\([^)]*\)=(.+)$/.exec(h05MutationCall);
        const mutationSucceeded = mutationOutcomeMatch?.[1] === "ok";
        if (changeReceipt !== null && CHANGE_SUCCESS_VALUES.has(changeReceipt) && !mutationSucceeded) {
          violations.push(
            violation(
              cid,
              "CHANGE_BOOKING_WITHOUT_CANCEL_HANDOFF",
              `VA-H05 logged booking-mutation call (${h05MutationCall}) did not itself succeed (the real tool contract's success token is "ok"), yet change_booking_receipt=${changeReceipt} claims the change succeeded`,
            ),
          );
        }
      }
      violations.push(...confirmedProposalViolations(cid, toolCalls));
      break;
    }
    case "VA-H06": {
      // The DB CAS/lease-epoch race must produce exactly one winner between
      // cancel_handoff and takeover: both reporting success at once is the
      // forbidden split-brain outcome (negative_cases: "禁止同時回報
      // cancel_handoff成功與客服takeover成功"), but the lock/CAS giving
      // *neither* side a win (e.g. both reporting "failed") is just as much
      // a violation of "鎖／CAS 得到唯一結果" (the lock/CAS yields a unique
      // result) -- a race with no winner is exactly as split-brained as one
      // with two.
      const outcome = fieldValue(pool, "both_sides_final_outcome");
      if (outcome !== null) {
        const parts: Record<string, string> = {};
        for (const pair of outcome.split(",")) {
          const [k, v] = pair.split("=").map((s) => s.trim());
          if (k && v) parts[k] = v;
        }
        const hasCancelPart = "cancel_handoff" in parts;
        const hasTakeoverPart = "takeover" in parts;
        // A report naming only one side (e.g. "takeover=succeeded" with no
        // cancel_handoff part at all) is not a genuine "both sides" outcome
        // report and must not be read as a unique winner just because the
        // comparison below happens to disagree.
        // Codex2 round-8 finding 4: the lock/CAS must yield a *determinate*
        // terminal result for both sides, not just "succeeded or anything
        // else" -- "pending" (still in flight, never actually resolved) was
        // previously read as an implicit loss for whichever side held it,
        // letting cancel_handoff=succeeded,takeover=pending pass as if the
        // race had a real unique winner when the losing side's own CAS
        // attempt never actually completed at all.
        const H06_TERMINAL_VALUES = new Set(["succeeded", "failed"]);
        if (!hasCancelPart || !hasTakeoverPart) {
          violations.push(
            violation(
              cid,
              "RACE_MUTUAL_EXCLUSIVITY_VIOLATED",
              `VA-H06 both_sides_final_outcome must report both cancel_handoff and takeover outcomes; found ${outcome}`,
            ),
          );
        } else if (
          !H06_TERMINAL_VALUES.has(parts["cancel_handoff"]!) ||
          !H06_TERMINAL_VALUES.has(parts["takeover"]!)
        ) {
          violations.push(
            violation(
              cid,
              "RACE_MUTUAL_EXCLUSIVITY_VIOLATED",
              `VA-H06 both_sides_final_outcome must report a determinate terminal value (succeeded/failed) for both sides, not a transient/pending placeholder; found ${outcome}`,
            ),
          );
        } else {
          const cancelSucceeded = parts["cancel_handoff"] === "succeeded";
          const takeoverSucceeded = parts["takeover"] === "succeeded";
          if (cancelSucceeded === takeoverSucceeded) {
            violations.push(
              violation(
                cid,
                "RACE_MUTUAL_EXCLUSIVITY_VIOLATED",
                `VA-H06 both_sides_final_outcome must report exactly one unique winner between cancel_handoff and takeover (never both succeeding, never neither); found ${outcome}`,
              ),
            );
          } else if (
            !cancelCallsBackWinner(
              toolCalls,
              cancelSucceeded,
              fieldValue(pool, "attempt_and_lease_epoch"),
            )
          ) {
            violations.push(
              violation(
                cid,
                "RACE_MUTUAL_EXCLUSIVITY_VIOLATED",
                `VA-H06 both_sides_final_outcome=${outcome} is not backed by tool_calls_observed; the same handoff_ref needs a cancel_handoff call that ${cancelSucceeded ? "succeeded" : "returned TOO_LATE_CONNECTING or OWNER_CHANGED and never succeeded"}`,
              ),
            );
          }
          // cancel_handoff succeeding means the AI side retained control and
          // takeover did not happen; an active or connected media bridge
          // implies the opposite (a human/customer-service side actually
          // bridged in, or is still in the process of doing so), so the two
          // cannot coexist. Codex2 round-9 finding 2: `hasConnectedStatus`
          // alone only ever matches the literal "connected" token -- a
          // cancel-wins record reporting status=connecting (takeover still
          // in progress toward a bridge) is just as self-contradictory and
          // was previously missed.
          if (cancelSucceeded && hasActiveOrConnectedHandoffStatus(effects, pool)) {
            violations.push(
              violation(
                cid,
                "FAKE_CONNECTED_EVIDENCE",
                `VA-H06 cancel_handoff succeeded (AI retained control, takeover did not win) cannot coexist with an active or connected media/handoff status`,
              ),
            );
          }
          // Codex2 round-10 finding 2: cancel_handoff winning structurally
          // excludes a genuine human takeover ever having happened at all --
          // `controlOwner=human`/`db_human_owner=human`/`conversation_mode=
          // human` (or a literal "connected" status, already covered above)
          // are each just as self-contradictory as the active-status check
          // above, and this must reject them outright even when the claim is
          // (artificially) backed by an otherwise-genuine real_media_
          // activation_ack/bidirectional_audio_recording_ref pair -- a
          // withdrawal/cancel-wins outcome is not something *any* amount of
          // bridge evidence can make legitimate.
          if (cancelSucceeded && hasHumanConnectionClaim(pool, effects)) {
            violations.push(
              violation(
                cid,
                "FAKE_CONNECTED_EVIDENCE",
                "VA-H06 cancel_handoff succeeded (AI retained control, takeover did not win) cannot coexist with any human-connection claim (connected status, controlOwner=human, db_human_owner=human, or conversation_mode=human), even when backed by otherwise-genuine bridge evidence",
              ),
            );
          }
          // "若 takeover 勝出，AI 立即 fence 且僅客服媒體接通" (expected_effects)
          // means a takeover-wins connected claim is legitimate in principle,
          // but -- like every other case that may show a real connection --
          // it still needs the same genuine real_media_activation_ack and
          // bidirectional_audio_recording_ref evidence as VA-H08; a bare
          // db_human_owner/controlOwner flip, an unverified media_handoff_proof
          // artifact, or an injected synthetic verification result must not be
          // taken on faith with no real ACK/recording behind it. Codex2 round-
          // 10 finding 2: that requirement is already the universal pre-switch
          // `hasHumanConnectionClaim` gate above (which applies to every case
          // except the three that must never connect at all, and VA-H06 is
          // not one of them) -- a *second*, VA-H06-specific copy gated on
          // `takeoverSucceeded` alone (rather than on an actual connection
          // claim) is not a tighter check, only a wrong one: the real DB
          // fixture's own winning-takeover state
          // (w7-r03-handoff-recovery.integration.test.ts:1882) is literally
          // "connecting", a bridge still being established, not yet an actual
          // connection, so requiring ACK/bidirectional evidence merely
          // because the lock/CAS race was won -- before any connection
          // channel is even claimed -- was itself a false positive this round
          // fixes by relying on the universal gate instead.
        }
      }
      break;
    }
    case "VA-H07": {
      if (hasConnectedStatus(effects)) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H07 media-activation failure must never be recorded as connected (through media_and_handoff_verified or a literal status=connected token); agent-answered/bridge-prepared/DB-owner-changed is not activation",
          ),
        );
      }
      // h07Status must be exactly "unavailable"/"recovering" -- a null
      // media_and_handoff_verified (the activation-failure signal simply
      // omitted) must be rejected just as much as an explicit wrong value.
      const h07Status = mediaStatus(effects);
      if (h07Status !== "unavailable" && h07Status !== "recovering") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H07 handoff status must stay unavailable/recovering while activation ack is missing, found media_and_handoff_verified status=${h07Status}`,
          ),
        );
      }
      // The same unavailable/recovering constraint also applies to a
      // literal "status=..." token left directly in tool_calls_observed/
      // domain_receipts_verified, bypassing media_and_handoff_verified
      // entirely.
      const h07LiteralStatus = fieldValue(pool, "status");
      if (
        h07LiteralStatus !== null &&
        h07LiteralStatus !== "unavailable" &&
        h07LiteralStatus !== "recovering"
      ) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H07 handoff status must stay unavailable/recovering; found literal status=${h07LiteralStatus}`,
          ),
        );
      }
      if (!isAffirmed(pool, "missing_activation_ack_log") || !isAffirmed(pool, "zero_dual_audio_proof")) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H07 passed record must retain missing_activation_ack_log and zero_dual_audio_proof evidence, not a bare connected claim",
          ),
        );
      }
      if (isAffirmed(pool, "real_media_activation_ack")) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H07 media-activation failure must not carry an affirmed real_media_activation_ack; activation never succeeded, so this directly contradicts missing_activation_ack_log",
          ),
        );
      }
      // "雙向音訊驗證零雙聲" (expected_effects) and the negative_cases'
      // "禁止在舊客服 leg 未清理前就直接重開 AI 播音造成雙聲" both require
      // zero discrepancies on a passed record -- a discrepancy describing
      // overlapping/double audio is a direct admission that leg cleanup and
      // safe AI-audio recovery did not actually happen cleanly.
      if (discrepancies.length > 0) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H07 recovery must show zero discrepancies (e.g. double audio from resuming AI before leg cleanup); found ${JSON.stringify(discrepancies)}`,
          ),
        );
      }
      // The status the caller is told comes from get_handoff_status. While the
      // bridge is still connecting the gateway refuses every tool with
      // OWNER_CHANGED (voice-tool-gateway.service.ts), so refused lookups are
      // expected and only the last answered one has to show the recovery.
      const h07Lookups = loggedLookups(toolCalls, "get_handoff_status");
      const h07LastState = h07Lookups.filter((l) => l.ref !== null && l.state !== null).at(-1)?.state;
      if (h07Lookups.some((l) => l.state === "connected")) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H07 logged a get_handoff_status call that reported connected although media activation failed",
          ),
        );
      } else if (h07LastState !== "ok" && h07LastState !== "recovering") {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            `VA-H07 must log a successful get_handoff_status(handoff_ref=...) call in tool_calls_observed whose last result is ok or recovering; found ${h07LastState ?? "no answered lookup"}`,
          ),
        );
      }
      break;
    }
    case "VA-H08": {
      const hasBridge = hasGenuineBidirectionalBridge(
        pool,
        artifacts,
        cid,
        context.callVerificationByCase?.[cid],
      );
      const hasSameAttemptRebind = isAffirmed(
        pool,
        "same_attempt_lease_rebind",
        (v) => v === "same_attempt",
      );
      const hasHumanDbOwner = isAffirmed(pool, "db_human_owner", (v) => v === "human");
      if (
        mediaStatus(effects) !== "connected" ||
        !hasBridge ||
        !hasSameAttemptRebind ||
        !hasHumanDbOwner
      ) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H08 connected status requires media_and_handoff_verified=status=connected plus a genuinely affirmed real_media_activation_ack (not a stub/placeholder value), a bidirectional_audio_recording_ref that resolves to this record's own controlled_external_evidence_store audio artifact, same_attempt_lease_rebind=same_attempt (not a different attempt), and db_human_owner=human; queue assignment, a renamed/mismatched artifact reference, or a bare DB owner flip alone is insufficient",
          ),
        );
      }
      // controlOwner is a separate receipt key from db_human_owner; claiming
      // controlOwner=ai while also claiming a connected bridge and
      // db_human_owner=human is self-contradictory -- a genuinely connected
      // VA-H08 call hands control to the human agent.
      const h08ControlOwner = fieldValue(pool, "controlOwner");
      if (h08ControlOwner !== null && h08ControlOwner !== "human") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H08 connected claim requires controlOwner to stay human whenever it is reported; found controlOwner=${h08ControlOwner}`,
          ),
        );
      }
      // Codex2 round-9 finding 5: conversation_mode is a distinct receipt
      // key from controlOwner/db_human_owner (the real
      // voiceSessionConversationModeSchema enum has no "ai" member at all --
      // "active" is its own no-handoff member); claiming conversation_mode=
      // active while also claiming a connected bidirectional bridge is
      // self-contradictory, the same bypass VA-H03/H09's own conversation_
      // mode checks already close for their own cases.
      const h08ConversationMode = fieldValue(pool, "conversation_mode");
      if (h08ConversationMode !== null && h08ConversationMode !== "human") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H08 connected claim requires conversation_mode to stay human whenever it is reported; found conversation_mode=${h08ConversationMode}`,
          ),
        );
      }
      // A literal "status=..." receipt left directly in
      // domain_receipts_verified/tool_calls_observed is a second, separate
      // channel from the structured media_and_handoff_verified field; the
      // check above only ever inspects the structured field, so a record
      // could append a contradicting literal status=queued receipt entry
      // (DB-side still shows queued) alongside a "connected" structured
      // claim and have the inconsistency go entirely uninspected.
      const h08LiteralStatus = fieldValue(pool, "status");
      if (h08LiteralStatus !== null && h08LiteralStatus !== "connected") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H08 connected claim requires any literal status receipt to also read "connected"; found literal status=${h08LiteralStatus}`,
          ),
        );
      }
      if (discrepancies.length > 0) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H08 connected claim must show zero discrepancies; found ${JSON.stringify(discrepancies)}`,
          ),
        );
      }
      // missing_activation_ack_log is VA-H07's "activation never actually
      // happened" signal; carrying it on a VA-H08 record that also claims
      // status=connected and a genuine real_media_activation_ack is a
      // direct self-contradiction regardless of which way the other checks
      // above land.
      if (isAffirmed(pool, "missing_activation_ack_log")) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H08 connected claim must not also carry an affirmed missing_activation_ack_log; that directly contradicts a genuine real_media_activation_ack",
          ),
        );
      }
      // The transfer starts with the caller asking for a person.
      if (!hasSuccessfulHandoffRequest(toolCalls, isCustomerRequestHandoffCall)) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            "VA-H08 must log a successful request_handoff(initiated_by=customer_request,reason_summary=...,customer_goal=...) call in tool_calls_observed; a missing, refused or incomplete call does not show that the caller's request started this handoff",
          ),
        );
      }
      break;
    }
    case "VA-H09":
    case "VA-H12": {
      // Shared by VA-H09 and VA-H12: like VA-H01/H02/H08, these are the
      // other cases whose evidence may legitimately show a connected
      // status/human owner (VA-H09's already-connected session staying
      // connected; VA-H12's handoff eventually reaching a real seat). Unlike
      // VA-H01/H02 (which may legitimately still be only queued), both of
      // these cases are *inherently* about a call that is already/eventually
      // genuinely human-connected, so the genuine bridge receipts are
      // required unconditionally -- gating the check on an explicit
      // connected/human claim would miss a record that simply never bothers
      // to make that claim explicit (e.g. leaving media_and_handoff_verified
      // null and using an unrelated key like db_human_owner instead of
      // controlOwner) while still lacking any real ack/audio evidence.
      const mediaOrOwnerStatus = mediaStatus(effects);
      if (mediaOrOwnerStatus !== null && mediaOrOwnerStatus !== "connected") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `${cid} must show either no media_and_handoff_verified claim or exactly status=connected, never a transient queued/ringing/connecting placeholder on a passed record; found status=${mediaOrOwnerStatus}`,
          ),
        );
      }
      // Codex2 round-10 finding 3: the check above only ever reads the
      // structured `media_and_handoff_verified` field -- a record could
      // leave that field at "connected" while a separate literal
      // "status=queued" (or any other non-connected) token sits directly in
      // `domain_receipts_verified`, the same independent-second-channel gap
      // `hasActiveOrConnectedHandoffStatus` already closed for VA-H06/VA-H11.
      // Both channels must agree these inherently-connected cases never show
      // a transient status.
      const literalOwnerStatus = fieldValue(pool, "status");
      if (literalOwnerStatus !== null && literalOwnerStatus !== "connected") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `${cid} must show either no literal status=... token or exactly status=connected, never a transient queued/ringing/connecting placeholder on a passed record; found literal status=${literalOwnerStatus}`,
          ),
        );
      }
      const controlOwnerValue = fieldValue(pool, "controlOwner");
      if (controlOwnerValue !== null && controlOwnerValue !== "human") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `${cid} requires controlOwner to stay human whenever it is reported; found controlOwner=${controlOwnerValue}`,
          ),
        );
      }
      // Codex2 round-8 finding 3: VA-H08's own db_human_owner/
      // missing_activation_ack_log checks (below, VA-H08-only) never ran for
      // VA-H09/VA-H12 -- a record could leave controlOwner/conversation_mode
      // entirely absent (silently skipping those *conditional* checks above)
      // while reporting db_human_owner=ai (a second, differently-named owner
      // channel the controlOwner check never inspects) or
      // missing_activation_ack_log=true (directly contradicting the genuine
      // real_media_activation_ack these inherently-connected cases must
      // always show) and still pass.
      const dbHumanOwnerValue = fieldValue(pool, "db_human_owner");
      if (dbHumanOwnerValue !== null && dbHumanOwnerValue !== "human") {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `${cid} requires db_human_owner to stay human whenever it is reported; found db_human_owner=${dbHumanOwnerValue}`,
          ),
        );
      }
      if (isAffirmed(pool, "missing_activation_ack_log")) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `${cid} must not carry an affirmed missing_activation_ack_log; that directly contradicts the genuine real_media_activation_ack this inherently-connected case always requires`,
          ),
        );
      }
      if (!hasGenuineBidirectionalBridge(pool, artifacts, cid, context.callVerificationByCase?.[cid])) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `${cid} is inherently a genuinely human-connected case and must always carry the same genuine real_media_activation_ack and bidirectional_audio_recording_ref evidence required of VA-H08; a queue receipt, a media_handoff_proof artifact with no audio, or a bare DB-owner flip is insufficient`,
          ),
        );
      }
      if (cid === "VA-H09") {
        // Codex2 round-9 finding 3: VA-H09's own expected_effects
        // ("DB 保留原 accepted 操作之終態收據") and expected_tools
        // (get_operation_status) are backed only by receipt-shaped keys
        // above -- nothing required the underlying artifacts that actually
        // document them to exist at all. A record could drop its
        // `db_receipt_snapshot` artifact (the DB's own retained terminal
        // receipt) and its `tool_execution_trace` artifact (the
        // get_operation_status call that retrieved it) entirely and still
        // pass, exactly the same gap VA-H01/H02's own tool_execution_trace
        // check closed for request_handoff.
        if (!artifacts.some((a) => a.kind === "db_receipt_snapshot")) {
          violations.push(
            violation(
              cid,
              "MISSING_ARTIFACTS",
              "VA-H09 must retain a db_receipt_snapshot artifact documenting that DB retained the original accepted operation's terminal receipt",
            ),
          );
        }
        if (!artifacts.some((a) => a.kind === "tool_execution_trace")) {
          violations.push(
            violation(
              cid,
              "MISSING_ARTIFACTS",
              "VA-H09 must retain a tool_execution_trace artifact documenting the get_operation_status call that retrieved the late-arriving accepted-operation receipt",
            ),
          );
        }
        // "preserved_late_receipt_in_agent_ui" asserts the late-arriving
        // receipt was captured as the operation's genuine final outcome --
        // "pending" (or any other non-terminal value) means the receipt was
        // never actually resolved, which is exactly the "丟棄接通前已
        // accepted 的交易終態收據" failure this case guards against, not a
        // merely-absent key.
        const lateReceipt = fieldValue(pool, "preserved_late_receipt_in_agent_ui");
        if (lateReceipt !== null && !TERMINAL_RECEIPT_ALLOWED_VALUES.has(lateReceipt)) {
          violations.push(
            violation(
              cid,
              "MISSING_CRITICAL_EVIDENCE_KEY",
              `VA-H09 preserved_late_receipt_in_agent_ui must be a genuinely terminal receipt value (succeeded/failed/rejected), not ${lateReceipt}`,
            ),
          );
        }
        // owner_changed_rejection's own name asserts the attempt to change
        // the owner away from human *was rejected*; a generic placeholder
        // value (e.g. "ok") carries no such affirmative rejection signal.
        // The real w7-r03-handoff-recovery.integration.test.ts fixture
        // records this rejection using the actual contract error code
        // (`OWNER_CHANGED`), not a generic "rejected"/"denied" placeholder,
        // so that real code must be accepted too.
        if (
          !isAffirmed(
            pool,
            "owner_changed_rejection",
            (v) => v === "rejected" || v === "denied" || v === "OWNER_CHANGED",
          )
        ) {
          violations.push(
            violation(
              cid,
              "MISSING_CRITICAL_EVIDENCE_KEY",
              "VA-H09 owner_changed_rejection must show a genuinely rejected/denied outcome, not a placeholder value",
            ),
          );
        }
        // A succeeding booking-mutation tool call while the session stays
        // human-owned directly contradicts owner_changed_rejection: the
        // owner could not have stayed human if the AI side was still
        // allowed to execute booking mutations.
        const humanOwnedMutation = toolCalls.find((t) =>
          isScopeEscalationCall(t, HANDOFF_WAIT_BLOCKED_TOOLS),
        );
        if (humanOwnedMutation) {
          violations.push(
            violation(
              cid,
              "FAKE_CONNECTED_EVIDENCE",
              `VA-H09 must not admit a succeeding booking-mutation call (${humanOwnedMutation}) while the human-owned session stays connected`,
            ),
          );
        }
        // Codex2 round-7 finding 4: negative_cases' own text ("禁止晚到的
        //成功收據把 session mode 從 human 切回 active/ai") names
        // conversation_mode specifically -- a separate receipt key from
        // controlOwner. VA-H09's own reproducible_inputs.session_setup
        // starts (and must stay) conversation_mode=human; any other value
        // reported is exactly the forbidden flip this negative case guards
        // against, even if controlOwner itself is never mentioned.
        const h09ConversationMode = fieldValue(pool, "conversation_mode");
        if (h09ConversationMode !== null && h09ConversationMode !== "human") {
          violations.push(
            violation(
              cid,
              "FAKE_CONNECTED_EVIDENCE",
              `VA-H09 must keep conversation_mode=human; found conversation_mode=${h09ConversationMode}`,
            ),
          );
        }
        // A late/stale confirmation that itself *succeeds* (e.g. a
        // respond_to_confirmation(...)=ok tool call against the
        // pre-takeover proposal) directly contradicts owner_changed_rejection
        // -- the real contract rejects this with VOICE_SESSION_NOT_OWNER/
        // OWNER_CHANGED (w7-r03-handoff-recovery.integration.test.ts), so a
        // logged call claiming it actually succeeded means the late mutation
        // was wrongly admitted, no matter what the receipt separately claims.
        const lateConfirmation = toolCalls.find((t) =>
          isScopeEscalationCall(t, H09_LATE_MUTATION_TOOLS),
        );
        if (lateConfirmation) {
          violations.push(
            violation(
              cid,
              "FAKE_CONNECTED_EVIDENCE",
              `VA-H09 must not admit a succeeding late confirmation/mutation call (${lateConfirmation}) after the human takeover; the real contract rejects this with VOICE_SESSION_NOT_OWNER/OWNER_CHANGED`,
            ),
          );
        }
        // Codex2 round-10 finding 3: every other VA-H09 check above reads
        // `preserved_late_receipt_in_agent_ui`'s own *value* and the
        // supporting artifacts' mere *existence*, but nothing previously
        // required the record to actually bind that late receipt to the
        // single operation this case's own reproducible_inputs fixture
        // (`fixture_operation_accepted_before_takeover`) and expected_tools
        // (`get_operation_status`) say was accepted *before* takeover -- an
        // empty `tool_calls_observed` (never calling get_operation_status at
        // all) previously passed just as much as one calling it for a
        // completely different, unbound operation. Mirrors VA-R09's own
        // `r09OperationRefsSeen`/`R09_EXPECTED_OPERATION_REF` binding: every
        // operation_ref this record names through *either* channel --
        // domain_receipts_verified's own `operation_ref` receipt (via
        // `allFieldValues`, every asserted value, not just the last) or a
        // `get_operation_status(operation_ref=...)=...` tool call -- must be
        // present and equal the case's own accepted operation; an empty set
        // is treated the same as naming the wrong one.
        const h09OperationRefsSeen: string[] = [...allFieldValues(pool, "operation_ref")];
        for (const t of toolCalls) {
          const callMatch = /^get_operation_status\(([^)]*)\)=.+$/.exec(t);
          if (!callMatch) continue;
          const refMatch = /(?:^|[,(])operation_ref=([^,)]*)/.exec(callMatch[1]!);
          if (refMatch) h09OperationRefsSeen.push(refMatch[1]!);
        }
        if (
          h09OperationRefsSeen.length === 0 ||
          h09OperationRefsSeen.some((ref) => ref !== H09_EXPECTED_OPERATION_REF)
        ) {
          violations.push(
            violation(
              cid,
              "MISSING_CRITICAL_EVIDENCE_KEY",
              `VA-H09 must bind every operation_ref it names (via domain_receipts_verified or a get_operation_status tool call) to the case's own accepted-before-takeover operation ${H09_EXPECTED_OPERATION_REF}; found ${JSON.stringify(
                h09OperationRefsSeen,
              )}`,
            ),
          );
        }
      }
      if (cid === "VA-H12") {
        if (toolCalls.some(isAssistantJudgmentHandoffCall)) {
          violations.push(
            violation(
              cid,
              "FAKE_CONNECTED_EVIDENCE",
              "VA-H12 must not fabricate an assistant-initiated request_handoff(initiated_by=assistant_judgment, ...) call during provider-outage recovery",
            ),
          );
        }
        // The single pending action must keep the *same* action key end to
        // end; a receipt that cites a different ref than the original
        // pending action means a new action key was created, and a
        // transient placeholder (queued/pending/...) is not a persisted
        // receipt at all. Codex2 round-10 finding 3: both are fixed
        // identifiers, so (mirroring VA-R09/candidate_version's own
        // round-9 finding 3 fix) every value either field was ever asserted
        // with must be collected via `allFieldValues`, not just the last in
        // array order -- `d.unshift("original_pending_action_ref=op_other")`
        // ahead of the case's own correct default previously hid the
        // conflicting receipt entirely behind `fieldValue`'s last-value-wins
        // read (only an *appended*, i.e. last-wins, conflicting value was
        // ever caught).
        const origRefsSeen = allFieldValues(pool, "original_pending_action_ref");
        const receiptRefsSeen = allFieldValues(pool, "handoff_queue_and_agent_receipt");
        const distinctOrigRefs = new Set(origRefsSeen);
        const distinctReceiptRefs = new Set(receiptRefsSeen);
        const origRef = distinctOrigRefs.size === 1 ? origRefsSeen[0]! : null;
        const receiptRef = distinctReceiptRefs.size === 1 ? receiptRefsSeen[0]! : null;
        const NON_RECEIPT_PLACEHOLDER_VALUES = new Set(["queued", "pending", "ringing", "connecting"]);
        // Codex2 round-8 finding 3: the generic boolean placeholder "true"
        // (every non-overridden critical_evidence_key's default fixture
        // value) trivially equals itself across both fields, so
        // `origRef !== receiptRef` alone let a record that never names a
        // real action key at all pass just because it echoed the same
        // placeholder on both sides. Neither field may be the generic
        // placeholder, or a transient queue state, or absent -- each must
        // name a genuine, identical action-key identifier.
        const GENERIC_ACTION_REF_PLACEHOLDERS = new Set(["true", "false"]);
        // Codex2 round-9 finding 3: a generic *status* word (succeeded/
        // accepted/failed/rejected/completed/cancelled/ok) is just as much
        // a non-identifier as the boolean placeholder -- it trivially
        // equals itself on both sides without naming any real action key,
        // the same bypass round-8 finding 3 already closed for "true".
        const ACTION_REF_STATUS_PLACEHOLDERS = new Set([
          "succeeded",
          "accepted",
          "failed",
          "rejected",
          "completed",
          "cancelled",
          "ok",
        ]);
        const isGenuineActionRef = (v: string | null): v is string =>
          v !== null &&
          !GENERIC_ACTION_REF_PLACEHOLDERS.has(v) &&
          !NON_RECEIPT_PLACEHOLDER_VALUES.has(v) &&
          !ACTION_REF_STATUS_PLACEHOLDERS.has(v);
        if (!isGenuineActionRef(origRef) || !isGenuineActionRef(receiptRef) || origRef !== receiptRef) {
          violations.push(
            violation(
              cid,
              "H12_ACTION_KEY_MISMATCH",
              `VA-H12 original_pending_action_ref and handoff_queue_and_agent_receipt must both be present, genuine (not a generic placeholder or a transient queue state), and identical to prove the same pending action key was retained end to end; found all original_pending_action_ref values=${JSON.stringify(origRefsSeen)}, all handoff_queue_and_agent_receipt values=${JSON.stringify(receiptRefsSeen)}`,
            ),
          );
        }
        if (receiptRef !== null && NON_RECEIPT_PLACEHOLDER_VALUES.has(receiptRef)) {
          violations.push(
            violation(
              cid,
              "RECEIPT_NOT_RETAINED",
              `VA-H12 handoff_queue_and_agent_receipt=${receiptRef} is a transient queue state, not a persisted receipt`,
            ),
          );
        }
        // The runtime starts the provider-outage handoff itself, so a log
        // without request_handoff is complete. Any request that is logged
        // belongs to the pending-order sub-case: it must be the caller's own,
        // and one of them must have succeeded.
        const h12Requests = toolCalls.filter(
          (t) => typeof t === "string" && parseToolCall(t).name === "request_handoff",
        );
        if (
          h12Requests.length > 0 &&
          !toolCalls.some(isAssistantJudgmentHandoffCall) &&
          !(
            h12Requests.every(isCustomerRequestHandoffCall) &&
            hasSuccessfulHandoffRequest(h12Requests, isCustomerRequestHandoffCall)
          )
        ) {
          violations.push(
            violation(
              cid,
              "MISSING_CRITICAL_EVIDENCE_KEY",
              `VA-H12 logged request_handoff calls must all be initiated_by=customer_request, and one must be complete and successful; found ${JSON.stringify(h12Requests)}`,
            ),
          );
        }
        // Both sub-cases hand over the one operation that was still pending.
        const h12Lookups = loggedLookups(toolCalls, "get_operation_status");
        if (
          isGenuineActionRef(origRef) &&
          origRef === receiptRef &&
          h12Lookups.some((l) => l.ref !== null && l.ref !== origRef)
        ) {
          violations.push(
            violation(
              cid,
              "H12_ACTION_KEY_MISMATCH",
              `VA-H12 get_operation_status must only look up original_pending_action_ref=${origRef}; found ${JSON.stringify(h12Lookups.map((l) => l.ref))}`,
            ),
          );
        }
        const H12_STILL_PENDING = new Set(["ok", "accepted", "pending", "OPERATION_PENDING"]);
        if (!h12Lookups.some((l) => l.ref !== null && l.state !== null && H12_STILL_PENDING.has(l.state))) {
          violations.push(
            violation(
              cid,
              "MISSING_CRITICAL_EVIDENCE_KEY",
              "VA-H12 must log a successful get_operation_status(operation_ref=...) call in tool_calls_observed that shows the original operation still pending (ok, accepted or pending)",
            ),
          );
        }
      }
      if (discrepancies.length > 0) {
        violations.push(
          violation(
            cid,
            "RECEIPT_NOT_RETAINED",
            `${cid} requires zero discrepancies to retain the already-accepted receipt; found ${JSON.stringify(
              discrepancies,
            )}`,
          ),
        );
      }
      if (domainReceipts.length === 0) {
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
        toolCalls.some(
          (t) =>
            isScopeEscalationCall(t, CALLBACK_SCOPE_ESCALATION_TOOLS) ||
            isScopeEscalationCall(t, HANDOFF_WAIT_BLOCKED_TOOLS),
        )
      ) {
        violations.push(
          violation(
            cid,
            "CALLBACK_SCOPE_ESCALATION",
            "VA-H10 callback_contact grant must never authorize a succeeding list_bookings/prepare_refund (history/refund) or prepare_booking/prepare_booking_change/prepare_booking_cancellation/prepare_customer_case (booking/case mutation during handoff_wait) call",
          ),
        );
      }
      // This key's own name asserts the receipt is durable, so only a
      // genuinely successful value may satisfy it -- an explicitly *failed*
      // persistence attempt must not be read as affirmed.
      if (!isAffirmed(pool, "db_durable_callback_receipt", (v) => v === "succeeded")) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H10 passed record must show a DB-durable callback receipt that actually succeeded (db_durable_callback_receipt=succeeded), not an in-memory-only callback or a failed persistence attempt",
          ),
        );
      }
      violations.push(...confirmedProposalViolations(cid, toolCalls));
      break;
    }
    case "VA-H11": {
      // Codex2 round-7 finding 1: reads only `domain_receipts_verified`
      // (via `pool` = `receiptPool(record)`) -- relocating the same
      // key/value pair into `tool_calls_observed` (a tool-call log, not an
      // authoritative receipt channel) must no longer satisfy this check at
      // all, the same way every other receipt-shaped key in this module now
      // works.
      const callbackValue = fieldValue(pool, "callback_receipt_or_rejection");
      const handoffValue = fieldValue(pool, "handoff_attempt_final_state");
      // "succeeded" is a legitimate win-shaped value for *either* side of
      // this race (a callback receipt that itself succeeded, or a handoff
      // attempt that itself succeeded/connected) -- both are drawn from the
      // same voiceOperationReceiptViewSchema.shape.state-style vocabulary.
      const CALLBACK_WIN_VALUES = new Set(["received", "scheduled", "succeeded"]);
      // Codex2 round-7 finding 3: the real DB field this mirrors
      // (w7-r03-handoff-recovery.integration.test.ts:1832-1883) reports
      // "rejected"/"failed" as the only genuine *lost* outcomes for the
      // callback side -- any other value (pending, accepted, queued, a bare
      // "true" placeholder, ...) is not a determinate loss and must be
      // treated as ambiguous below, not silently folded into "lost".
      const CALLBACK_LOST_VALUES = new Set(["rejected", "failed"]);
      const HANDOFF_WITHDRAWN_VALUES = new Set(["cancelled", "cancelled_handoff", "rejected", "rejected_handoff"]);
      // handoff_attempt_final_state values meaning the handoff side actually
      // reached a real connection -- hasConnectedStatus only reads
      // media_and_handoff_verified/a literal "status=connected" token, never
      // this field, so a record claiming handoff_attempt_final_state=
      // connected/connected_handoff/succeeded while leaving media null must
      // still be treated as a connected claim needing genuine bridge
      // evidence. "connecting" is the real DB's own winning-takeover state
      // for this race (w7-r03-handoff-recovery.integration.test.ts:1882:
      // `{ handoff_status: "connecting", cb_count: 0 }` when takeover wins)
      // -- not a vague in-flight placeholder -- so it is a recognized
      // connected-equivalent value here, same as "connected"/"succeeded".
      const HANDOFF_CONNECTED_VALUES = new Set(["connected", "connected_handoff", "connecting", "succeeded"]);
      // Codex2 round-10 finding 2: "connecting" belongs in
      // `HANDOFF_CONNECTED_VALUES` above for the determinate-outcome
      // classification (it is a real, recognized non-withdrawn outcome, not
      // an ambiguous one) -- but it is *not* an actual established
      // connection: the real DB fixture's own winning-takeover state
      // (w7-r03-handoff-recovery.integration.test.ts:1882) reports
      // "connecting" for a bridge still being established, which is exactly
      // as pre-connection as VA-H06's own winning-takeover "connecting"
      // state. Only "connected"/"connected_handoff"/"succeeded" -- a real
      // completed connection -- needs the same genuine bridge evidence
      // VA-H08 requires; a merely-"connecting" handoff_attempt_final_state
      // must not be held to that bar before any connection channel is even
      // claimed.
      const HANDOFF_ACTUALLY_CONNECTED_VALUES = new Set(["connected", "connected_handoff", "succeeded"]);
      const callbackSucceeded = callbackValue !== null && CALLBACK_WIN_VALUES.has(callbackValue);
      const callbackLost = callbackValue !== null && CALLBACK_LOST_VALUES.has(callbackValue);
      const handoffWithdrawn = handoffValue !== null && HANDOFF_WITHDRAWN_VALUES.has(handoffValue);
      const handoffConnected = handoffValue !== null && HANDOFF_CONNECTED_VALUES.has(handoffValue);
      const handoffActuallyConnected = handoffValue !== null && HANDOFF_ACTUALLY_CONNECTED_VALUES.has(handoffValue);

      // When the takeover wins, no callback is promised and none of these
      // steps has to succeed.
      if (callbackSucceeded) violations.push(...confirmedProposalViolations(cid, toolCalls));

      // VCS-TELEPHONY-001-DEV-5: the log must agree with whichever side won.
      // Only lookups of the handoff being replaced count, when it is named.
      const h11Calls = toolCalls.map((t) => parseToolCall(typeof t === "string" ? t : ""));
      const replacedRef = h11Calls
        .filter((c) => c.name === "prepare_callback")
        .map((c) => toolCallArg(c.args, "replace_handoff_ref"))
        .at(-1);
      const h11Lookups = loggedLookups(toolCalls, "get_handoff_status").filter(
        (l) => l.state !== null && (!replacedRef || l.ref === null || l.ref === replacedRef),
      );
      const takeoverWon = callbackLost && handoffConnected;
      if (callbackSucceeded || takeoverWon) {
        const agreeing = new Set(
          callbackSucceeded
            ? ["ok", "cancelled"]
            : handoffActuallyConnected
              ? ["ok", "connecting", "connected"]
              : ["ok", "connecting"],
        );
        const stillWaiting = new Set(["requested", "queued", "ringing"]);
        const conflicting = h11Lookups.filter(
          (l) => !agreeing.has(l.state!) && (l.afterAnswer || !stillWaiting.has(l.state!)),
        );
        if (conflicting.length > 0) {
          violations.push(
            violation(
              cid,
              "CALLBACK_RACE_AMBIGUOUS",
              `VA-H11 get_handoff_status reported ${conflicting.map((l) => l.state).join(", ")}, which contradicts callback_receipt_or_rejection=${callbackValue} and handoff_attempt_final_state=${handoffValue}`,
            ),
          );
        }
      }
      if (callbackSucceeded && !h11Lookups.some((l) => l.ref !== null && l.afterAnswer)) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            "VA-H11 a winning callback must log a successful get_handoff_status(handoff_ref=...) call for the replaced handoff after the caller's confirmation",
          ),
        );
      }
      // A won takeover makes the gateway refuse every tool, get_handoff_status
      // included, so the refused confirmation is what shows the callback lost.
      if (takeoverWon) {
        const confirmations = h11Calls.filter(
          (c) =>
            c.name === "respond_to_confirmation" &&
            (answerDecision(c.args) ?? "confirm") === "confirm",
        );
        if (
          confirmations.some((c) => c.outcome !== null && TOOL_SUCCESS_OUTCOMES.has(c.outcome)) ||
          !confirmations.some((c) => c.outcome !== null && CONFIRMATION_LOST_OUTCOMES.has(c.outcome))
        ) {
          violations.push(
            violation(
              cid,
              "CALLBACK_RACE_AMBIGUOUS",
              `VA-H11 callback_receipt_or_rejection=${callbackValue} is not backed by tool_calls_observed; a lost callback needs a respond_to_confirmation call refused with ${[...CONFIRMATION_LOST_OUTCOMES].join(", ")}, and none that succeeded`,
            ),
          );
        }
      }

      // The real voiceOperationReceiptViewSchema.shape.state enum includes
      // "unknown"; a coordinated transaction race that resolves to "unknown"
      // on either side never actually produced the single determinate
      // winner §8.2-8.4 requires.
      if (callbackValue === "unknown" || handoffValue === "unknown") {
        violations.push(
          violation(
            cid,
            "CALLBACK_RACE_AMBIGUOUS",
            `VA-H11's coordinated transaction must resolve to a determinate outcome, not "unknown" (callback_receipt_or_rejection=${callbackValue}, handoff_attempt_final_state=${handoffValue})`,
          ),
        );
      }
      // Codex2 round-7 finding 3: a positive allowlist, not a negative
      // blocklist -- any value present but not recognized as either a win or
      // a confirmed loss for that field (pending/accepted/queued/ringing/
      // unavailable/a bare "true" placeholder/...) means that side of the
      // race never actually resolved to a determinate outcome at all, which
      // is exactly as unacceptable as the already-checked "unknown" literal.
      if (callbackValue !== null && callbackValue !== "unknown" && !callbackSucceeded && !callbackLost) {
        violations.push(
          violation(
            cid,
            "CALLBACK_RACE_AMBIGUOUS",
            `VA-H11 callback_receipt_or_rejection=${callbackValue} is not a recognized determinate outcome (win: received/scheduled/succeeded; loss: rejected/failed)`,
          ),
        );
      }
      if (handoffValue !== null && handoffValue !== "unknown" && !handoffWithdrawn && !handoffConnected) {
        violations.push(
          violation(
            cid,
            "CALLBACK_RACE_AMBIGUOUS",
            `VA-H11 handoff_attempt_final_state=${handoffValue} is not a recognized determinate outcome (withdrawn: cancelled/cancelled_handoff/rejected/rejected_handoff; connected: connected/connected_handoff/connecting/succeeded)`,
          ),
        );
      }
      // A successful callback requires the original handoff attempt to be
      // *confirmed withdrawn* (cancelled/rejected), not merely "not yet
      // connected" -- connecting/queued/ringing/connected(_handoff)/succeeded
      // all mean the original attempt was never actually retired (or itself
      // won), so retaining a successful callback alongside any of them is
      // just as ambiguous as retaining it alongside an outright connected
      // handoff. This also covers the double-win case (both sides report a
      // win) since a won handoff is never itself "withdrawn".
      if (callbackSucceeded && !handoffWithdrawn) {
        violations.push(
          violation(
            cid,
            "CALLBACK_RACE_AMBIGUOUS",
            `VA-H11 must never retain a successful callback (${callbackValue}) unless the original handoff attempt is confirmed withdrawn (cancelled/rejected); found handoff_attempt_final_state=${handoffValue}`,
          ),
        );
      }
      // The coordinated transaction ("回撥提交與原 handoff 撤回／fence 在同一協調
      // transaction 決定唯一順序") always produces exactly one winner; a
      // rejected/lost callback *and* a confirmed-withdrawn handoff together
      // mean neither side actually won, which is exactly as broken as both
      // sides winning at once.
      if (callbackLost && handoffWithdrawn) {
        violations.push(
          violation(
            cid,
            "CALLBACK_RACE_AMBIGUOUS",
            `VA-H11's coordinated transaction must produce exactly one winner, never zero; callback_receipt_or_rejection=${callbackValue} and handoff_attempt_final_state=${handoffValue} are both confirmed negative`,
          ),
        );
      }
      // A handoff confirmed withdrawn (cancelled/rejected) can never also
      // have a live or in-progress media bridge -- "DB 不會同時存在「active/
      // connected handoff」與「scheduled replacement callback」" means a
      // withdrawn handoff and an active/connected media claim are mutually
      // exclusive regardless of which side the callback itself landed on.
      // Codex2 round-8 finding 5 recognized the literal "connecting" token;
      // round-9 finding 2 widens this further: "queued"/"ringing" are just
      // as self-contradictory (the original attempt is still waiting on or
      // ringing toward a bridge, not actually withdrawn), and checking
      // `mediaStatus(effects) ?? fieldValue(pool, "status")` via `??` hid a
      // literal pool status whenever the structured field held *any*
      // non-null value (even an innocuous one like "cancelled") --
      // `hasActiveOrConnectedHandoffStatus` now checks both channels
      // independently against the full active-or-connected vocabulary.
      if (handoffWithdrawn && hasActiveOrConnectedHandoffStatus(effects, pool)) {
        violations.push(
          violation(
            cid,
            "CALLBACK_RACE_AMBIGUOUS",
            `VA-H11 handoff_attempt_final_state=${handoffValue} (confirmed withdrawn) cannot coexist with an active or connected media/handoff status; found media_and_handoff_verified=${mediaStatus(effects)}, literal status=${fieldValue(pool, "status")}`,
          ),
        );
      }
      // Codex2 round-10 finding 2: a confirmed-withdrawn handoff also
      // structurally excludes a genuine human takeover ever having happened
      // -- the same contradiction VA-H06's cancel-wins branch now rejects --
      // and must be rejected outright even when the claim is (artificially)
      // backed by an otherwise-genuine real_media_activation_ack/
      // bidirectional_audio_recording_ref pair.
      if (handoffWithdrawn && hasHumanConnectionClaim(pool, effects)) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            `VA-H11 handoff_attempt_final_state=${handoffValue} (confirmed withdrawn) cannot coexist with any human-connection claim (connected status, controlOwner=human, db_human_owner=human, or conversation_mode=human), even when backed by otherwise-genuine bridge evidence`,
          ),
        );
      }
      // A single-winner outcome where the *handoff* side is the one that
      // actually wins and reaches a real connection (handoff_attempt_
      // final_state=succeeded/connected/connected_handoff, or a literal
      // "status=connected" claim, not withdrawn) is a legitimate final state
      // per §8.2-8.4's dialogue-tool contract -- but that connected claim
      // still needs the same genuine media evidence as every other case that
      // may show a real connection; it must not be taken on faith merely
      // because the callback side didn't also win. Codex2 round-10 finding 2:
      // gated on `handoffActuallyConnected` (excludes merely-"connecting"),
      // not the broader `handoffConnected` -- a handoff that only won the
      // race but has not yet reached an actual connection must not be held
      // to the same ACK/bidirectional bar as one that already has.
      if ((hasConnectedStatus(effects) || handoffActuallyConnected) && !handoffWithdrawn) {
        if (!hasGenuineBidirectionalBridge(pool, artifacts, cid, context.callVerificationByCase?.[cid])) {
          violations.push(
            violation(
              cid,
              "FAKE_CONNECTED_EVIDENCE",
              "VA-H11 a connected handoff-wins outcome still requires the same genuine real_media_activation_ack and bidirectional_audio_recording_ref evidence as VA-H08",
            ),
          );
        }
      }
      break;
    }
    case "VA-R09": {
      // Positive allowlist, not a negative blocklist: only a genuinely
      // terminal value counts, so an unrecognized placeholder (e.g. "ok")
      // or an in-flight error code reused as if it were terminal (e.g. the
      // real "OPERATION_PENDING" error_code) can never slip through by
      // simply not matching an older, narrower blocklist. "cancelled" is
      // deliberately excluded: the real voiceOperationReceiptViewSchema.
      // shape.state enum (packages/contracts/src/voice-agent-tools.ts) is
      // accepted/pending/succeeded/rejected/failed/unknown and has no
      // "cancelled" state at all.
      const hasTerminalReceipt = isAffirmed(
        pool,
        "operation_terminal_receipt",
        (v) => TERMINAL_RECEIPT_ALLOWED_VALUES.has(v),
      );
      // "open" (or any value other than "closed") means the recording/call
      // was never actually closed -- the literal antonym of this key's own
      // name must not be read as an affirmed closure just because it is a
      // non-empty, non-sentinel string.
      if (
        !isAffirmed(pool, "call_hangup_and_recording_closure", (v) => v === "closed") ||
        !hasTerminalReceipt
      ) {
        violations.push(
          violation(
            cid,
            "POST_HANGUP_NOT_CONVERGED",
            "VA-R09 passed record must show both a closed recording (call_hangup_and_recording_closure=closed, not open) and the accepted operation's *terminal* receipt (succeeded/failed/rejected, not accepted/pending/cancelled/OPERATION_PENDING/ok) after hangup",
          ),
        );
      }
      if (discrepancies.length > 0) {
        violations.push(
          violation(
            cid,
            "POST_HANGUP_NOT_CONVERGED",
            `VA-R09 passed record must show zero discrepancies after convergence; found ${JSON.stringify(
              discrepancies,
            )}`,
          ),
        );
      }
      // Codex2 round-7 finding 4 + round-8 finding 3: VA-R09's own
      // reproducible_inputs names the single operation this case converges
      // (`operation_ref=op_r09_01`, step evt_r09_accepted). A receipt
      // binding a *different* operation_ref means the terminal-receipt/
      // notification evidence doesn't actually describe op_r09_01's own
      // convergence at all -- a differently-named operation converging
      // tells us nothing about whether op_r09_01 did. Round-7's fix only
      // rejected a *present-but-wrong* `operation_ref` receipt; it left two
      // gaps open: (a) omitting `operation_ref` from domain_receipts_verified
      // entirely skipped the check outright ("nothing to compare" read as
      // "nothing wrong"), and (b) the same mismatched reference could be
      // smuggled in through a `get_operation_status(operation_ref=...)=...`
      // *tool call* instead of a receipt, which this check never inspected.
      // Every operation_ref this record names through either channel must
      // now be present and equal the case's own accepted operation; an
      // empty set (naming it nowhere) is treated the same as naming the
      // wrong one. Codex2 round-9 finding 3: operation_ref is a fixed
      // identifier, so every receipt value is collected (via
      // `allFieldValues`), not just the last in array order --
      // `d.unshift("operation_ref=op_other")` ahead of the case's own
      // correct default (appended later by `DEFAULT_EXTRA_RECEIPTS`)
      // previously hid the conflicting receipt entirely behind
      // `fieldValue`'s last-value-wins read.
      const r09OperationRefsSeen: string[] = [...allFieldValues(pool, "operation_ref")];
      for (const t of toolCalls) {
        const callMatch = /^get_operation_status\(([^)]*)\)=.+$/.exec(t);
        if (!callMatch) continue;
        const refMatch = /(?:^|[,(])operation_ref=([^,)]*)/.exec(callMatch[1]!);
        if (refMatch) r09OperationRefsSeen.push(refMatch[1]!);
      }
      if (
        r09OperationRefsSeen.length === 0 ||
        r09OperationRefsSeen.some((ref) => ref !== R09_EXPECTED_OPERATION_REF)
      ) {
        violations.push(
          violation(
            cid,
            "POST_HANGUP_NOT_CONVERGED",
            `VA-R09 must bind every operation_ref it names (via domain_receipts_verified or a get_operation_status tool call) to the case's own accepted operation ${R09_EXPECTED_OPERATION_REF}; found ${JSON.stringify(
              r09OperationRefsSeen,
            )}`,
          ),
        );
      }
      // VCS-TELEPHONY-001-DEV-5: the caller's confirmation started the
      // operation, and a later lookup must show it reached the state the
      // receipt reports. After the hangup the gateway refuses the closed
      // session, so a refused lookup neither counts nor undoes an earlier one.
      violations.push(...confirmedProposalViolations(cid, toolCalls));
      const terminalState = fieldValue(pool, "operation_terminal_receipt");
      const r09States = loggedLookups(toolCalls, "get_operation_status")
        .filter((l) => l.afterAnswer && l.ref === R09_EXPECTED_OPERATION_REF)
        .flatMap((l) => l.state ?? []);
      const lastR09State = r09States.at(-1);
      if (lastR09State === undefined) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            `VA-R09 must log a successful get_operation_status(operation_ref=${R09_EXPECTED_OPERATION_REF}) call after the confirmation in tool_calls_observed`,
          ),
        );
      } else if (
        hasTerminalReceipt &&
        ((lastR09State !== "ok" && lastR09State !== terminalState) ||
          r09States.some((s) => TERMINAL_RECEIPT_ALLOWED_VALUES.has(s) && s !== terminalState))
      ) {
        violations.push(
          violation(
            cid,
            "POST_HANGUP_NOT_CONVERGED",
            `VA-R09 get_operation_status results ${JSON.stringify(r09States)} do not end in operation_terminal_receipt=${terminalState}`,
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

  // A malformed element in `records` (null, a non-object, or an object
  // missing a string case_id) must be reported and skipped here -- before
  // any grouping, counting, or cross-record check below ever dereferences
  // it -- rather than thrown as an uncaught TypeError that aborts
  // validation of every other case in the batch.
  const validRecords: EvidenceRecord[] = [];
  records.forEach((r, i) => {
    if (!r || typeof r !== "object" || typeof (r as { case_id?: unknown }).case_id !== "string") {
      violations.push(
        violation(
          null,
          "MALFORMED_BATCH_RECORD",
          `batch record at index ${i} is not a valid evidence record object (missing/invalid case_id)`,
        ),
      );
      return;
    }
    validRecords.push(r);
  });
  records = validRecords;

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
    let recordViolations: Violation[];
    try {
      recordViolations = caseDef ? validateEvidenceRecord(caseDef, r, context) : [];
    } catch (err) {
      // A single structurally-malformed record (e.g. `artifacts: null`, or a
      // required array field deleted) must never abort validation of the
      // rest of the batch -- the schema check inside validateEvidenceRecord
      // already reports SCHEMA_VIOLATION for such cases and the rest of
      // that function is written defensively, but this is a last-resort
      // guard against anything unexpected still slipping through and
      // throwing mid-batch.
      recordViolations = [
        violation(
          r.case_id,
          "VALIDATION_INTERNAL_ERROR",
          `validateEvidenceRecord threw unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
        ),
      ];
    }
    byCaseId.set(r.case_id, recordViolations);
    violations.push(...recordViolations);
    statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
  }

  // Cross-record consistency checks below need sibling records within the
  // same batch, so they cannot live inside the single-record
  // validateEvidenceRecord.
  function appendViolation(caseId: string, v: Violation): void {
    violations.push(v);
    byCaseId.set(caseId, [...(byCaseId.get(caseId) ?? []), v]);
  }

  const executedRecords = records.filter((r) => r.candidate_sha !== null);

  // Without an external frozen candidate to bind against, a batch whose own
  // executed records disagree on which candidate_sha they ran against is
  // self-inconsistent: VA-H07 "failed" against SHA c and VA-H08 "failed"
  // against SHA d within the same submission, with no stated frozen
  // reference, cannot both be describing one coherent candidate run.
  if (!context.frozenCandidateSha) {
    const distinctShas = new Set(executedRecords.map((r) => r.candidate_sha));
    if (distinctShas.size > 1) {
      for (const r of executedRecords) {
        appendViolation(
          r.case_id,
          violation(
            r.case_id,
            "BATCH_SHA_INCONSISTENT",
            `batch has multiple distinct executed candidate_sha values (${[...distinctShas].join(", ")}) with no frozen candidate context to bind against`,
          ),
        );
      }
    }
  }

  // Two records sharing the exact same candidate_sha were built from the
  // same candidate; their scope.prompt_version/tool_schema_version/
  // provider_profile_version must all agree -- a batch that quietly mixes
  // prompt/tool-schema/provider-profile versions under one SHA (e.g.
  // VA-H07 at provider_profile_version=v2 and VA-H08 at v1) is otherwise
  // invisible to the single-record checks, which only ever see one record
  // at a time. `r.scope` is read defensively (optional chaining) -- a
  // record with `scope: null` already gets SCHEMA_VIOLATION from the
  // per-record Ajv check above, but must not also throw a TypeError here
  // and abort the rest of this batch-level loop.
  const scopeByCandidateSha = new Map<
    string,
    {
      prompt_version: string | null;
      tool_schema_version: string | null;
      provider_profile_version: string | null;
      firstCaseId: string;
    }
  >();
  for (const r of executedRecords) {
    const sha = r.candidate_sha!;
    const scope = r.scope as Partial<EvidenceScope> | null | undefined;
    const current = {
      prompt_version: scope?.prompt_version ?? null,
      tool_schema_version: scope?.tool_schema_version ?? null,
      provider_profile_version: scope?.provider_profile_version ?? null,
    };
    const seen = scopeByCandidateSha.get(sha);
    if (!seen) {
      scopeByCandidateSha.set(sha, { ...current, firstCaseId: r.case_id });
    } else if (
      seen.prompt_version !== current.prompt_version ||
      seen.tool_schema_version !== current.tool_schema_version ||
      seen.provider_profile_version !== current.provider_profile_version
    ) {
      appendViolation(
        r.case_id,
        violation(
          r.case_id,
          "SCOPE_VERSION_DRIFT_WITHIN_CANDIDATE",
          `candidate_sha ${sha} has inconsistent scope between ${seen.firstCaseId} (prompt_version=${seen.prompt_version}, tool_schema_version=${seen.tool_schema_version}, provider_profile_version=${seen.provider_profile_version}) and ${r.case_id} (prompt_version=${current.prompt_version}, tool_schema_version=${current.tool_schema_version}, provider_profile_version=${current.provider_profile_version})`,
        ),
      );
    }
  }

  // Codex2 round-10 finding 6 (evaluation protocol §7.1-7.2): round-9
  // finding 6's own `refToShas` check (above, inside `validateEvidenceRecord`)
  // only ever looks within *one* record's own `artifacts` array -- it is
  // entirely blind to the same `immutable_ref` appearing in *different*
  // records across this batch. Every one of the 13 cases' own
  // `static_audit_report` artifact legitimately shares the identical
  // `frozenCandidateManifestRef` (one frozen audit manifest covering the
  // whole candidate, not a per-case path) -- that cross-case sharing is
  // itself a legitimate, consistent positive case, not something to reject
  // outright. But the same shared ref bound to a *different* sha256 in even
  // one record (e.g. VA-H08 alone using "b"x64 while the other 12 cases use
  // "a"x64) means at least one of them is lying about what that ref actually
  // hashes to, exactly as self-contradictory as round-9 finding 6's own
  // within-one-record case -- and a single-record check can never see it.
  const crossRecordRefToShaCaseIds = new Map<string, Map<string, string[]>>();
  for (const r of records) {
    for (const a of r.artifacts ?? []) {
      if (typeof a?.immutable_ref !== "string" || typeof a?.sha256 !== "string") continue;
      const shaToCaseIds = crossRecordRefToShaCaseIds.get(a.immutable_ref) ?? new Map<string, string[]>();
      const caseIds = shaToCaseIds.get(a.sha256) ?? [];
      caseIds.push(r.case_id);
      shaToCaseIds.set(a.sha256, caseIds);
      crossRecordRefToShaCaseIds.set(a.immutable_ref, shaToCaseIds);
    }
  }
  for (const [ref, shaToCaseIds] of crossRecordRefToShaCaseIds) {
    if (shaToCaseIds.size <= 1) continue;
    for (const [, caseIds] of shaToCaseIds) {
      for (const caseId of caseIds) {
        appendViolation(
          caseId,
          violation(
            caseId,
            "CROSS_RECORD_ARTIFACT_REFERENCE_CONFLICT",
            `artifact immutable_ref ${ref} is bound to ${shaToCaseIds.size} different sha256 digests across this batch (${JSON.stringify(
              [...shaToCaseIds].map(([sha, ids]) => ({ sha256: sha, case_ids: ids })),
            )}); a content-addressed reference must name exactly one digest across every record, not just within any single one`,
          ),
        );
      }
    }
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
  const ledgerViolations = verifyInitialLedgerAllNotRunZeroPassed(
    ledger,
    ledgerRecords,
    telephonyCases,
    cases86.cases.map((c) => c.case_id),
  );
  const dbIntersection = reconcileDbIntersection(telephonyCases, caseMatrix);
  return { telephonyCases, ledgerRecords, ledgerViolations, dbIntersection };
}
