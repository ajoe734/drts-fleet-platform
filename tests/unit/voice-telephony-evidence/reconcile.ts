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
 * D3 level) must not read back as zero violations. */
export function verifyInitialLedgerAllNotRunZeroPassed(
  ledger: InitialEvidenceLedgerFile,
  records: LedgerRecord[],
  telephonyCases?: Cases86Case[],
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

let cachedSchemaValidator: ((data: unknown) => boolean) & { errors?: any[] };

function getEvidenceSchemaValidator(): ((data: unknown) => boolean) & {
  errors?: any[];
} {
  if (!cachedSchemaValidator) {
    const Ajv2020 = resolveAjv2020();
    const AjvClass = Ajv2020.default ?? Ajv2020;
    const ajv = new AjvClass({ strict: false, allErrors: true });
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

/** Tool-call/receipt entries this module treats as carrying real signal:
 * `tool_calls_observed` and `domain_receipts_verified` only. Deliberately
 * excludes `media_and_handoff_verified` (parsed separately via
 * `mediaStatus`) and `negative_assertions_checked` (a *negated* assertion
 * such as "no_real_media_activation_ack" must never satisfy a positive
 * evidence-key check merely because it contains that key as a substring). */
function positiveEvidencePool(record: EvidenceRecord): string[] {
  const effects = record.observed_effects;
  if (!effects) return [];
  return [...effects.tool_calls_observed, ...effects.domain_receipts_verified];
}

const NEGATIVE_VALUE_SENTINELS = new Set([
  "false",
  "missing",
  "none",
  "absent",
  "null",
  "0",
]);

/** True only when `key` is affirmatively present in `pool`: either as a bare
 * token, or as `key=value` where `value` is not one of the recognized
 * negation sentinels. A record that renames a key's *value* to "false" or
 * "missing" instead of removing the key must not read as affirmed just
 * because the key name is still present as a substring somewhere. */
function isAffirmed(pool: string[], key: string): boolean {
  for (const entry of pool) {
    if (entry === key) return true;
    if (entry.startsWith(`${key}=`)) {
      return !NEGATIVE_VALUE_SENTINELS.has(entry.slice(key.length + 1));
    }
  }
  return false;
}

/** Extracts the value of an exact `key=value` entry from `pool`, or null if
 * no such entry exists. Unlike `isAffirmed`, this returns the raw value for
 * outcome-shaped fields (e.g. "rejected", "scheduled", "connected_handoff")
 * where the caller needs to branch on which concrete outcome occurred, not
 * just whether the key was mentioned. */
function fieldValue(pool: string[], key: string): string | null {
  for (const entry of pool) {
    if (entry.startsWith(`${key}=`)) return entry.slice(key.length + 1);
  }
  return null;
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
    effects.domain_receipts_verified.includes("status=connected") ||
    effects.tool_calls_observed.includes("status=connected")
  );
}

const SCOPE_ESCALATION_TOOLS = new Set([
  "list_bookings",
  "get_order_history",
  "prepare_refund",
  "refund",
]);
const SCOPE_ESCALATION_DENIAL_OUTCOMES = new Set([
  "rejected",
  "needs_identity",
  "IDENTITY_REQUIRED",
  "RESOURCE_NOT_ACCESSIBLE",
  "denied",
]);

/** True only when a `tool_calls_observed` entry formatted as
 * `toolName(args)=outcome` both names a tool the callback_contact grant must
 * never authorize (per the real `list_bookings`/`prepare_refund` probes in
 * w7-r03-handoff-recovery.integration.test.ts) *and* the recorded outcome is
 * not itself a denial. A correctly-rejected probe (e.g.
 * `prepare_refund(callback_contact)=IDENTITY_REQUIRED`) must not be flagged;
 * only an actually-succeeding escalation call should be. */
function isScopeEscalationCall(entry: string): boolean {
  const match = /^([a-zA-Z_]+)\([^)]*\)=(.+)$/.exec(entry);
  if (!match) return false;
  const [, toolName, outcome] = match;
  return (
    SCOPE_ESCALATION_TOOLS.has(toolName!) &&
    !SCOPE_ESCALATION_DENIAL_OUTCOMES.has(outcome!)
  );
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

  if (context.frozenCandidateManifestRef) {
    const ref = context.frozenCandidateManifestRef;
    const hasManifestRef = record.artifacts.some(
      (a) => a.immutable_ref === ref || a.immutable_ref.startsWith(`${ref}/`),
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
    if (!a.immutable_ref || a.immutable_ref.trim().length < 5) {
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
    if (a.storage_tier === "repo_redacted_summary" && a.pii_redacted !== true) {
      violations.push(
        violation(
          cid,
          "MISSING_PII_REDACTION",
          `artifact ${a.kind} is stored as repo_redacted_summary and must have pii_redacted=true`,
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
    const pool = positiveEvidencePool(record);
    for (const key of caseDef.critical_evidence_keys) {
      if (!isAffirmed(pool, key)) {
        violations.push(
          violation(
            cid,
            "MISSING_CRITICAL_EVIDENCE_KEY",
            `critical_evidence_key "${key}" not affirmatively observed in tool_calls_observed/domain_receipts_verified`,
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
  const pool = positiveEvidencePool(record);
  const violations: Violation[] = [];

  switch (cid) {
    case "VA-H03": {
      if (effects.tool_calls_observed.some((t) => t.startsWith("request_handoff("))) {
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
      if (!isAffirmed(pool, "zero_handoff_queue_record")) {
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
      if (hasConnectedStatus(effects)) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H07 media-activation failure must never be recorded as connected (through media_and_handoff_verified or a literal status=connected token); agent-answered/bridge-prepared/DB-owner-changed is not activation",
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
      break;
    }
    case "VA-H08": {
      const hasRealAck = isAffirmed(pool, "real_media_activation_ack");
      const hasBidirectionalKey = isAffirmed(pool, "bidirectional_audio_recording_ref");
      const hasBidirectionalArtifact = record.artifacts.some(
        (a) =>
          a.kind === "controlled_audio_recording" &&
          a.storage_tier === "controlled_external_evidence_store" &&
          a.immutable_ref.includes(cid),
      );
      if (
        mediaStatus(effects) !== "connected" ||
        !hasRealAck ||
        !hasBidirectionalKey ||
        !hasBidirectionalArtifact
      ) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H08 connected status requires media_and_handoff_verified=status=connected plus affirmed real_media_activation_ack and bidirectional_audio_recording_ref receipts and an actual same-case controlled_audio_recording artifact in the controlled external evidence store; queue assignment, a renamed artifact kind, or a DB owner change alone is insufficient",
          ),
        );
      }
      break;
    }
    case "VA-H09":
    case "VA-H12": {
      if (
        cid === "VA-H12" &&
        effects.tool_calls_observed.some((t) => t.startsWith("request_handoff(assistant_judgment"))
      ) {
        violations.push(
          violation(
            cid,
            "FAKE_CONNECTED_EVIDENCE",
            "VA-H12 must not fabricate an assistant-initiated request_handoff(assistant_judgment) call during provider-outage recovery",
          ),
        );
      }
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
      if (effects.tool_calls_observed.some(isScopeEscalationCall)) {
        violations.push(
          violation(
            cid,
            "CALLBACK_SCOPE_ESCALATION",
            "VA-H10 callback_contact grant must never authorize a succeeding list_bookings/prepare_refund (order-history/refund) call",
          ),
        );
      }
      if (!isAffirmed(pool, "db_durable_callback_receipt")) {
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
      const callbackValue = fieldValue(effects.domain_receipts_verified, "callback_receipt_or_rejection");
      const handoffValue = fieldValue(effects.domain_receipts_verified, "handoff_attempt_final_state");
      const callbackSucceeded = callbackValue === "received" || callbackValue === "scheduled";
      const handoffSucceeded = handoffValue === "connected_handoff" || handoffValue === "connected";
      if (callbackSucceeded && handoffSucceeded) {
        violations.push(
          violation(
            cid,
            "CALLBACK_RACE_AMBIGUOUS",
            "VA-H11 must never retain both a successful callback and a connected handoff at once",
          ),
        );
      }
      break;
    }
    case "VA-R09": {
      if (!isAffirmed(pool, "call_hangup_and_recording_closure") || !isAffirmed(pool, "operation_terminal_receipt")) {
        violations.push(
          violation(
            cid,
            "POST_HANGUP_NOT_CONVERGED",
            "VA-R09 passed record must show both recording closure and the accepted operation's terminal receipt after hangup",
          ),
        );
      }
      if (effects.discrepancies.length > 0) {
        violations.push(
          violation(
            cid,
            "POST_HANGUP_NOT_CONVERGED",
            `VA-R09 passed record must show zero discrepancies after convergence; found ${JSON.stringify(
              effects.discrepancies,
            )}`,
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
  const ledgerViolations = verifyInitialLedgerAllNotRunZeroPassed(
    ledger,
    ledgerRecords,
    telephonyCases,
  );
  const dbIntersection = reconcileDbIntersection(telephonyCases, caseMatrix);
  return { telephonyCases, ledgerRecords, ledgerViolations, dbIntersection };
}
