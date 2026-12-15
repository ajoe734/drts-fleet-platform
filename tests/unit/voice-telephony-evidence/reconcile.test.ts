/**
 * VCS-TELEPHONY-001-DEV: offline unit coverage for the read-only
 * reconciliation helpers in `./reconcile.ts`. Every "passed" evidence record
 * built here is a synthetic fixture for this validator's own tests -- it is
 * never logged as, and must never be mistaken for, real live-telephony
 * acceptance evidence for VCS-TELEPHONY-001.
 */
import { describe, expect, it } from "vitest";
import {
  EXPECTED_TELEPHONY_CASE_IDS,
  H03_EXPECTED_THREE_TIER,
  ReconcileError,
  TELEPHONY_OWNER_TASK_ID,
  loadCases86,
  loadCaseMatrix,
  loadInitialEvidenceLedger,
  reconcileCanonicalBaseline,
  reconcileDbIntersection,
  reconcileEvidenceBatch,
  selectTelephonyCases,
  selectTelephonyLedgerRecords,
  validateEvidenceRecord,
  verifyInitialLedgerAllNotRunZeroPassed,
  type Cases86Case,
  type Cases86File,
  type CaseMatrixFile,
  type EvidenceArtifact,
  type EvidenceObservedEffects,
  type EvidenceRecord,
  type InitialEvidenceLedgerFile,
  type LedgerRecord,
  type ReconcileContext,
} from "./reconcile";

// ---------------------------------------------------------------------------
// Fixture builders (synthetic, for this validator's own tests only)
// ---------------------------------------------------------------------------

/** The frozen F4 candidate reference this validator's own test fixtures bind
 * against. Every "passed" record built below must carry this exact
 * candidate_sha and a static_audit_report artifact under this manifest, or
 * validateEvidenceRecord correctly rejects it as missing its frozen basis. */
const DEFAULT_FROZEN_CONTEXT: ReconcileContext = {
  frozenCandidateSha: "f".repeat(40),
  frozenCandidateManifestRef: "manifest://frozen-f4-20261215",
};

function makeArtifact(overrides: Partial<EvidenceArtifact> = {}): EvidenceArtifact {
  return {
    kind: "tool_execution_trace",
    immutable_ref: "evidence://telephony-dev-fixture/trace",
    sha256: "a".repeat(64),
    pii_redacted: true,
    storage_tier: "github_hosted_run_artifact",
    ...overrides,
  };
}

function defaultArtifacts(caseDef: Cases86Case): EvidenceArtifact[] {
  return [
    makeArtifact({
      kind: "tool_execution_trace",
      immutable_ref: `evidence://telephony-dev-fixture/${caseDef.case_id}/trace`,
    }),
    makeArtifact({
      kind: "controlled_audio_recording",
      storage_tier: "controlled_external_evidence_store",
      immutable_ref: `evidence://telephony-dev-fixture/${caseDef.case_id}/audio`,
      pii_redacted: true,
    }),
    makeArtifact({
      kind: "db_receipt_snapshot",
      immutable_ref: `evidence://telephony-dev-fixture/${caseDef.case_id}/db`,
    }),
    makeArtifact({
      kind: "static_audit_report",
      storage_tier: "repo_redacted_summary",
      immutable_ref: `manifest://frozen-f4-20261215/${caseDef.case_id}`,
      pii_redacted: true,
    }),
  ];
}

/** VA-H07 (media-activation failure) and VA-H08 (bidirectional connected)
 * are the two cases whose case-specific checks branch on
 * `media_and_handoff_verified`; every other case leaves it null by default,
 * same as before this task's fixes. */
const DEFAULT_MEDIA_STATUS: Partial<Record<string, string | null>> = {
  "VA-H07": "status=queued",
  "VA-H08": "status=connected",
};

function makeObservedEffects(
  caseDef: Cases86Case,
  overrides: Partial<EvidenceObservedEffects> = {},
): EvidenceObservedEffects {
  return {
    dialogue_summary: `synthetic VCS-TELEPHONY-001-DEV reconciliation fixture for ${caseDef.case_id}; not real phone test evidence`,
    tool_calls_observed: [],
    domain_receipts_verified: [...caseDef.critical_evidence_keys],
    media_and_handoff_verified: DEFAULT_MEDIA_STATUS[caseDef.case_id] ?? null,
    negative_assertions_checked:
      caseDef.negative_cases.length > 0 ? ["dev-fixture-placeholder-negative-assertion"] : [],
    discrepancies: [],
    ...overrides,
  };
}

function makePassedRecord(
  caseDef: Cases86Case,
  overrides: Partial<EvidenceRecord> = {},
): EvidenceRecord {
  return {
    case_id: caseDef.case_id,
    requirement_ids: ["VC-01"],
    full_acceptance_owner: TELEPHONY_OWNER_TASK_ID,
    required_evidence_levels: caseDef.required_evidence_levels,
    status: "passed",
    candidate_sha: "f".repeat(40),
    executed_at: "2026-12-15T00:00:00Z",
    scope: {
      product_ref: "drts-fleet-platform",
      line_ref: "general_taxi",
      provider_profile_version: "v1",
      prompt_version: "v1",
      tool_schema_version: "2026-12-07.v1",
      language_stratum: "cmn_tw_mandarin",
    },
    evidence_levels: caseDef.required_evidence_levels,
    evidence_class: "live_pstn_telephony",
    artifacts: defaultArtifacts(caseDef),
    observed_effects: makeObservedEffects(caseDef),
    reviewer: {
      reviewer_id: "codex2-reconcile-dev-fixture",
      review_role: "independent_agent_reviewer",
      reviewed_at: "2026-12-15T00:00:00Z",
      verdict: "approved",
    },
    blocker: null,
    not_applicable_scope_justification: null,
    full_service_still_unverified: false,
    ...overrides,
  };
}

function cloneCases86(cases86: Cases86File): Cases86File {
  return JSON.parse(JSON.stringify(cases86)) as Cases86File;
}

function cloneLedger(ledger: InitialEvidenceLedgerFile): InitialEvidenceLedgerFile {
  return JSON.parse(JSON.stringify(ledger)) as InitialEvidenceLedgerFile;
}

function cloneCaseMatrix(matrix: CaseMatrixFile): CaseMatrixFile {
  return JSON.parse(JSON.stringify(matrix)) as CaseMatrixFile;
}

// ---------------------------------------------------------------------------
// Real-fixture baseline: acceptance items 1 and 2
// ---------------------------------------------------------------------------

describe("VCS-TELEPHONY-001-DEV canonical baseline against the real fixtures", () => {
  const cases86 = loadCases86();
  const ledger = loadInitialEvidenceLedger();
  const caseMatrix = loadCaseMatrix();

  it("loads cases-86.json, initial-evidence-ledger.json, and case-matrix.json read-only", () => {
    expect(cases86.cases.length).toBe(86);
    expect(ledger.records.length).toBe(86);
    expect(caseMatrix.task_id).toBe("VOICE-W7-HANDOFF-RECOVERY-PG-20261212");
  });

  it("selects exactly the 13 VCS-TELEPHONY-001 cases H01..H12 + R09, excluding R02 from any assertion text", () => {
    const selected = selectTelephonyCases(cases86);
    expect(selected.map((c) => c.case_id)).toEqual([...EXPECTED_TELEPHONY_CASE_IDS]);
    expect(selected).toHaveLength(13);
    for (const c of selected) {
      expect(c.full_acceptance_owner).toBe(TELEPHONY_OWNER_TASK_ID);
    }
    // The task brief's own prose mentions "R02" only inside an assertion
    // string (dbqa-v0147 dedup primitive); R02 must never be treated as part
    // of this task's structured case_id denominator.
    expect(selected.some((c) => c.case_id === "VA-R02")).toBe(false);
  });

  it("verifies the initial ledger is all not_run with zero passed, and every ledger record's required_evidence_levels matches cases-86.json", () => {
    const telephonyCases = selectTelephonyCases(cases86);
    const records = selectTelephonyLedgerRecords(ledger);
    expect(records).toHaveLength(13);
    const violations = verifyInitialLedgerAllNotRunZeroPassed(ledger, records, telephonyCases);
    expect(violations).toEqual([]);
    expect(ledger.status_summary?.passed).toBe(0);
  });

  it("reconciles the 12-case DB intersection against case-matrix.json, excluding VA-R06 and preserving VA-H03's three-tier requirement", () => {
    const telephonyCases = selectTelephonyCases(cases86);
    const result = reconcileDbIntersection(telephonyCases, caseMatrix);
    expect(result.violations).toEqual([]);
    expect(result.intersection12).toHaveLength(12);
    expect(result.intersection12).not.toContain("VA-H03");
    expect(result.excludedThreeTierOnly).toBe("VA-H03");
    expect(result.excludedForeignOwner).toEqual(["VA-R06"]);

    const h03 = telephonyCases.find((c) => c.case_id === "VA-H03")!;
    expect(h03.required_evidence_levels).toEqual(H03_EXPECTED_THREE_TIER);
    expect(h03.required_evidence_levels).not.toContain("D1_real_db");
  });

  it("confirms VA-R06 in case-matrix.json is owned by VCS-INTEGRATION-001, not this task", () => {
    const r06 = caseMatrix.cases.find((c) => c.case_id === "VA-R06");
    expect(r06?.full_acceptance_owner).toBe("VCS-INTEGRATION-001");
  });

  it("runs the single-entry-point reconcileCanonicalBaseline() against the real fixtures with zero violations", () => {
    const result = reconcileCanonicalBaseline(cases86, ledger, caseMatrix);
    expect(result.telephonyCases).toHaveLength(13);
    expect(result.ledgerRecords).toHaveLength(13);
    expect(result.ledgerViolations).toEqual([]);
    expect(result.dbIntersection.violations).toEqual([]);
  });

  it("defaults to loading the real fixture files directly when called with no arguments", () => {
    const result = reconcileCanonicalBaseline();
    expect(result.telephonyCases).toHaveLength(13);
    expect(result.ledgerViolations).toEqual([]);
    expect(result.dbIntersection.violations).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Denominator-protection failure modes (acceptance items 1, 2, 4)
// ---------------------------------------------------------------------------

describe("denominator protection: rejects drift in the canonical case set", () => {
  const cases86 = loadCases86();
  const ledger = loadInitialEvidenceLedger();
  const caseMatrix = loadCaseMatrix();

  it("throws ReconcileError when cases-86.json drops one of the 13 owner cases", () => {
    const mutated = cloneCases86(cases86);
    mutated.cases = mutated.cases.filter((c) => c.case_id !== "VA-H05");
    expect(() => selectTelephonyCases(mutated)).toThrow(ReconcileError);
  });

  it("throws ReconcileError when cases-86.json reassigns an extra case to VCS-TELEPHONY-001", () => {
    const mutated = cloneCases86(cases86);
    const r06 = mutated.cases.find((c) => c.case_id === "VA-R06")!;
    r06.full_acceptance_owner = TELEPHONY_OWNER_TASK_ID;
    expect(() => selectTelephonyCases(mutated)).toThrow(ReconcileError);
  });

  it("throws ReconcileError when the initial ledger is missing one of the 13 telephony records", () => {
    const mutated = cloneLedger(ledger);
    mutated.records = mutated.records.filter((r) => r.case_id !== "VA-H09");
    expect(() => selectTelephonyLedgerRecords(mutated)).toThrow(ReconcileError);
  });

  it("throws ReconcileError (not a TypeError from reading undefined.status) when the ledger silently replaces one case's record with a duplicate of another, leaving the total record count unchanged", () => {
    const mutated = cloneLedger(ledger);
    const h01 = mutated.records.find((r) => r.case_id === "VA-H01")!;
    const h02Index = mutated.records.findIndex((r) => r.case_id === "VA-H02");
    mutated.records[h02Index] = { ...h01 };
    expect(mutated.records).toHaveLength(86);

    expect(() => selectTelephonyLedgerRecords(mutated)).toThrow(ReconcileError);
    expect(() => reconcileCanonicalBaseline(cases86, mutated, caseMatrix)).toThrow(ReconcileError);

    try {
      selectTelephonyLedgerRecords(mutated);
      throw new Error("expected selectTelephonyLedgerRecords to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ReconcileError);
      const violations = (err as ReconcileError).violations;
      expect(
        violations.some((v) => v.case_id === "VA-H02" && v.code === "MISSING_LEDGER_RECORD"),
      ).toBe(true);
      expect(
        violations.some((v) => v.case_id === "VA-H01" && v.code === "DUPLICATE_LEDGER_RECORD"),
      ).toBe(true);
    }
  });

  it("flags LEDGER_REQUIRED_LEVELS_MISMATCH when the ledger drops VA-H03's D3 requirement without changing the record count", () => {
    const mutated = cloneLedger(ledger);
    const h03 = mutated.records.find((r) => r.case_id === "VA-H03")!;
    h03.required_evidence_levels = (h03.required_evidence_levels ?? []).filter(
      (lvl) => lvl !== "D3_live_telephony_pstn",
    );
    const telephonyCases = selectTelephonyCases(cases86);
    const records = selectTelephonyLedgerRecords(mutated);
    expect(records).toHaveLength(13);
    const violations = verifyInitialLedgerAllNotRunZeroPassed(mutated, records, telephonyCases);
    expect(
      violations.some((v) => v.case_id === "VA-H03" && v.code === "LEDGER_REQUIRED_LEVELS_MISMATCH"),
    ).toBe(true);
  });

  it("flags a ledger record that is not not_run or has a non-null candidate_sha as a violation instead of silently passing", () => {
    const mutated = cloneLedger(ledger);
    const records = mutated.records.map((r): LedgerRecord =>
      r.case_id === "VA-H06"
        ? { ...r, status: "passed", candidate_sha: "b".repeat(40) }
        : r,
    );
    const telephonyRecords = records.filter((r) =>
      (EXPECTED_TELEPHONY_CASE_IDS as readonly string[]).includes(r.case_id),
    );
    const violations = verifyInitialLedgerAllNotRunZeroPassed(mutated, telephonyRecords);
    expect(violations.some((v) => v.case_id === "VA-H06" && v.code === "NOT_RUN_LEDGER_VIOLATION")).toBe(
      true,
    );
  });

  it("flags a nonzero ledger-wide passed count even if every telephony record itself is still not_run", () => {
    const mutated = cloneLedger(ledger);
    mutated.status_summary = { ...mutated.status_summary!, passed: 1, not_run: 85 };
    const telephonyRecords = selectTelephonyLedgerRecords(mutated);
    const violations = verifyInitialLedgerAllNotRunZeroPassed(mutated, telephonyRecords);
    expect(violations.some((v) => v.code === "NONZERO_PASSED_IN_LEDGER")).toBe(true);
  });

  it("flags VA-H03 if its three-tier requirement is weakened to add D1_real_db", () => {
    const telephonyCases = selectTelephonyCases(cases86);
    const mutatedCases = telephonyCases.map((c) =>
      c.case_id === "VA-H03"
        ? { ...c, required_evidence_levels: [...c.required_evidence_levels, "D1_real_db" as const] }
        : c,
    );
    const result = reconcileDbIntersection(mutatedCases, caseMatrix);
    expect(result.violations.some((v) => v.code === "H03_UNEXPECTED_DB_REQUIREMENT")).toBe(true);
  });

  it("flags VA-H03 if one of its required three tiers is dropped", () => {
    const telephonyCases = selectTelephonyCases(cases86);
    const mutatedCases = telephonyCases.map((c) =>
      c.case_id === "VA-H03"
        ? { ...c, required_evidence_levels: ["D1_contract_unit" as const, "D3_live_telephony_pstn" as const] }
        : c,
    );
    const result = reconcileDbIntersection(mutatedCases, caseMatrix);
    expect(
      result.violations.some(
        (v) =>
          v.code === "H03_MISSING_THREE_TIER" &&
          v.message.includes("D2_formal_composition_live_provider"),
      ),
    ).toBe(true);
  });

  it("flags an unexpected foreign-owner case appearing in case-matrix.json beyond VA-R06", () => {
    const telephonyCases = selectTelephonyCases(cases86);
    const mutatedMatrix = cloneCaseMatrix(caseMatrix);
    mutatedMatrix.cases = [
      ...mutatedMatrix.cases,
      { case_id: "VA-R07", full_acceptance_owner: "VCS-INTEGRATION-001" },
    ];
    const result = reconcileDbIntersection(telephonyCases, mutatedMatrix);
    expect(result.violations.some((v) => v.code === "UNEXPECTED_FOREIGN_OWNER_CASE")).toBe(true);
  });

  it("flags VA-R06 if case-matrix.json ever reassigns it to VCS-TELEPHONY-001", () => {
    const telephonyCases = selectTelephonyCases(cases86);
    const mutatedMatrix = cloneCaseMatrix(caseMatrix);
    const r06 = mutatedMatrix.cases.find((c) => c.case_id === "VA-R06")!;
    r06.full_acceptance_owner = TELEPHONY_OWNER_TASK_ID;
    const result = reconcileDbIntersection(telephonyCases, mutatedMatrix);
    expect(result.violations.some((v) => v.code === "FOREIGN_OWNER_CASE_INCLUDED")).toBe(true);
  });

  it("flags DUPLICATE_CASE_MATRIX_ENTRY when case-matrix.json repeats VA-H01 without changing the intersection size", () => {
    const telephonyCases = selectTelephonyCases(cases86);
    const mutatedMatrix = cloneCaseMatrix(caseMatrix);
    const h01 = mutatedMatrix.cases.find((c) => c.case_id === "VA-H01")!;
    mutatedMatrix.cases = [...mutatedMatrix.cases, { ...h01 }];
    const result = reconcileDbIntersection(telephonyCases, mutatedMatrix);
    expect(result.intersection12).toHaveLength(12);
    expect(
      result.violations.some((v) => v.case_id === "VA-H01" && v.code === "DUPLICATE_CASE_MATRIX_ENTRY"),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Per-record schema invariants (acceptance item 3)
// ---------------------------------------------------------------------------

describe("validateEvidenceRecord: schema invariants", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const h08 = telephonyCases.find((c) => c.case_id === "VA-H08")!;

  it("accepts a fully conformant synthetic passed record with zero violations", () => {
    const record = makePassedRecord(h08);
    expect(validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("rejects a record whose case_id does not match the case definition", () => {
    const record = makePassedRecord(h08, { case_id: "VA-H07" });
    const violations = validateEvidenceRecord(h08, record);
    expect(violations).toEqual([
      { case_id: "VA-H08", code: "CASE_ID_MISMATCH", message: expect.any(String) },
    ]);
  });

  it("rejects a record owned by a different task", () => {
    const record = makePassedRecord(h08, { full_acceptance_owner: "VCS-INTEGRATION-001" });
    expect(validateEvidenceRecord(h08, record).some((v) => v.code === "OWNER_MISMATCH")).toBe(true);
  });

  it("rejects a record whose declared required_evidence_levels drop a canonical tier", () => {
    const record = makePassedRecord(h08, {
      required_evidence_levels: h08.required_evidence_levels.slice(0, -1),
    });
    expect(validateEvidenceRecord(h08, record).some((v) => v.code === "REQUIRED_LEVELS_MISMATCH")).toBe(
      true,
    );
  });

  it("rejects a passed record with a missing or malformed candidate_sha (frozen SHA)", () => {
    const record = makePassedRecord(h08, { candidate_sha: "not-a-sha" });
    expect(validateEvidenceRecord(h08, record).some((v) => v.code === "MISSING_FROZEN_SHA")).toBe(true);
  });

  it("rejects cross-version evidence whose candidate_sha disagrees with the frozen candidate", () => {
    const record = makePassedRecord(h08, { candidate_sha: "c".repeat(40) });
    const violations = validateEvidenceRecord(h08, record, {
      frozenCandidateSha: "d".repeat(40),
    });
    expect(violations.some((v) => v.code === "CROSS_VERSION_SHA")).toBe(true);
  });

  it("rejects a non-passed (e.g. failed) record whose candidate_sha disagrees with the frozen candidate, not only passed ones", () => {
    const record = { ...makePassedRecord(h08, { candidate_sha: "c".repeat(40) }), status: "failed" as const };
    const violations = validateEvidenceRecord(h08, record, { frozenCandidateSha: "d".repeat(40) });
    expect(violations.some((v) => v.code === "CROSS_VERSION_SHA")).toBe(true);
  });

  it("accepts matching candidate_sha against the frozen candidate", () => {
    const sha = "e".repeat(40);
    const record = makePassedRecord(h08, { candidate_sha: sha });
    expect(
      validateEvidenceRecord(h08, record, { frozenCandidateSha: sha, frozenCandidateManifestRef: "x" }).some(
        (v) => v.code === "CROSS_VERSION_SHA",
      ),
    ).toBe(false);
  });

  it("rejects a passed record with no frozen context at all (no frozen basis to approve passed against)", () => {
    const record = makePassedRecord(h08);
    expect(validateEvidenceRecord(h08, record).some((v) => v.code === "MISSING_FROZEN_CONTEXT")).toBe(
      true,
    );
  });

  it("rejects a passed record whose artifacts do not reference the frozen candidate manifest", () => {
    const record = makePassedRecord(h08, {
      artifacts: defaultArtifacts(h08).filter((a) => a.kind !== "static_audit_report"),
    });
    const violations = validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT);
    expect(violations.some((v) => v.code === "MANIFEST_REF_MISMATCH")).toBe(true);
  });

  it("accepts the exact frozen candidate manifest reference but rejects a ref that appends extra characters after it instead of a path separator", () => {
    const goodRecord = makePassedRecord(h08);
    expect(
      validateEvidenceRecord(h08, goodRecord, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MANIFEST_REF_MISMATCH",
      ),
    ).toBe(false);

    const suffixedRecord = makePassedRecord(h08, {
      artifacts: [
        ...defaultArtifacts(h08).filter((a) => a.kind !== "static_audit_report"),
        makeArtifact({
          kind: "static_audit_report",
          storage_tier: "repo_redacted_summary",
          immutable_ref: "manifest://frozen-f4-20261215-other/VA-H08",
        }),
      ],
    });
    expect(
      validateEvidenceRecord(h08, suffixedRecord, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MANIFEST_REF_MISMATCH",
      ),
    ).toBe(true);
  });

  it("rejects a passed record missing a required evidence layer", () => {
    const record = makePassedRecord(h08, {
      evidence_levels: h08.required_evidence_levels.filter(
        (l) => l !== "D3_live_telephony_pstn",
      ),
    });
    expect(validateEvidenceRecord(h08, record).some((v) => v.code === "MISSING_EVIDENCE_LAYER")).toBe(
      true,
    );
  });

  it("rejects a passed record with no artifacts", () => {
    const record = makePassedRecord(h08, { artifacts: [] });
    const violations = validateEvidenceRecord(h08, record);
    expect(violations.some((v) => v.code === "MISSING_ARTIFACTS")).toBe(true);
  });

  it("rejects an artifact with an invalid sha256 or missing immutable_ref", () => {
    const record = makePassedRecord(h08, {
      artifacts: [makeArtifact({ sha256: "not-hex", immutable_ref: "" })],
    });
    const violations = validateEvidenceRecord(h08, record);
    expect(violations.some((v) => v.code === "INVALID_ARTIFACT_SHA256")).toBe(true);
    expect(violations.some((v) => v.code === "INVALID_ARTIFACT_REF")).toBe(true);
  });

  it("rejects an artifact whose immutable_ref is whitespace-only despite being 5+ characters long", () => {
    const record = makePassedRecord(h08, {
      artifacts: [
        ...defaultArtifacts(h08).filter((a) => a.kind !== "static_audit_report"),
        makeArtifact({ kind: "static_audit_report", immutable_ref: "     " }),
      ],
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some((v) => v.code === "INVALID_ARTIFACT_REF"),
    ).toBe(true);
  });

  it("rejects an unredacted controlled_audio_recording artifact (masking/rejection-of-PII check)", () => {
    const record = makePassedRecord(h08, {
      artifacts: [
        ...defaultArtifacts(h08).map((a) =>
          a.kind === "controlled_audio_recording" ? { ...a, pii_redacted: false } : a,
        ),
      ],
    });
    expect(validateEvidenceRecord(h08, record).some((v) => v.code === "MISSING_PII_REDACTION")).toBe(
      true,
    );
  });

  it("rejects a repo_redacted_summary artifact with pii_redacted=false even when evidence_class is contract_unit", () => {
    const record = makePassedRecord(h08, {
      evidence_class: "contract_unit",
      artifacts: [
        ...defaultArtifacts(h08).filter((a) => a.kind !== "static_audit_report"),
        makeArtifact({
          kind: "static_audit_report",
          storage_tier: "repo_redacted_summary",
          immutable_ref: "manifest://frozen-f4-20261215/VA-H08",
          pii_redacted: false,
        }),
      ],
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some((v) => v.code === "MISSING_PII_REDACTION"),
    ).toBe(true);
  });

  it("rejects a D3 claim backed only by a repo-redacted-summary artifact (synthetic-as-telephony guardrail)", () => {
    const record = makePassedRecord(h08, {
      artifacts: [
        makeArtifact({
          kind: "dialogue_summary",
          storage_tier: "repo_redacted_summary",
          immutable_ref: "evidence://telephony-dev-fixture/VA-H08/summary-only",
        }),
      ],
    });
    const violations = validateEvidenceRecord(h08, record);
    expect(violations.some((v) => v.code === "SYNTHETIC_AS_TELEPHONY")).toBe(true);
  });

  it("rejects a passed record with no reviewer, a non-approved verdict, or an invalid reviewer role for D3", () => {
    expect(
      validateEvidenceRecord(h08, makePassedRecord(h08, { reviewer: null })).some(
        (v) => v.code === "MISSING_REVIEWER",
      ),
    ).toBe(true);
    expect(
      validateEvidenceRecord(
        h08,
        makePassedRecord(h08, {
          reviewer: {
            reviewer_id: "x",
            review_role: "independent_agent_reviewer",
            reviewed_at: "2026-12-15T00:00:00Z",
            verdict: "rejected",
          },
        }),
      ).some((v) => v.code === "REVIEWER_VERDICT_NOT_APPROVED"),
    ).toBe(true);
    expect(
      validateEvidenceRecord(
        h08,
        makePassedRecord(h08, {
          reviewer: {
            reviewer_id: "x",
            review_role: "release_operator",
            reviewed_at: "2026-12-15T00:00:00Z",
            verdict: "approved",
          },
        }),
      ).some((v) => v.code === "REVIEWER_ROLE_INVALID"),
    ).toBe(true);
  });

  it("rejects a passed record that still carries a blocker or a not_applicable justification", () => {
    expect(
      validateEvidenceRecord(
        h08,
        makePassedRecord(h08, {
          blocker: { reason: "x", unblock_condition: "y", missing_environment: ["z"] },
        }),
      ).some((v) => v.code === "PASSED_WITH_BLOCKER"),
    ).toBe(true);
    expect(
      validateEvidenceRecord(
        h08,
        makePassedRecord(h08, { not_applicable_scope_justification: "n/a reason" }),
      ).some((v) => v.code === "PASSED_WITH_NA_JUSTIFICATION"),
    ).toBe(true);
  });

  it("rejects a passed record missing a required critical_evidence_key or any negative-assertion check", () => {
    const missingKey = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: h08.critical_evidence_keys.filter(
          (k) => k !== "real_media_activation_ack",
        ),
      }),
    });
    expect(
      validateEvidenceRecord(h08, missingKey).some((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY"),
    ).toBe(true);

    const missingNegative = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, { negative_assertions_checked: [] }),
    });
    expect(
      validateEvidenceRecord(h08, missingNegative).some(
        (v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED",
      ),
    ).toBe(true);
  });

  it("does not require passed-only invariants for not_run/blocked/failed/not_applicable statuses", () => {
    const notRun = makePassedRecord(h08, {
      status: "not_run",
      candidate_sha: null,
      executed_at: null,
      evidence_levels: [],
      evidence_class: null,
      artifacts: [],
      observed_effects: null,
      reviewer: null,
      full_service_still_unverified: true,
    });
    expect(validateEvidenceRecord(h08, notRun)).toEqual([]);

    const failed = { ...notRun, status: "failed" as const };
    expect(validateEvidenceRecord(h08, failed)).toEqual([]);
  });

  it("rejects a blocked record missing blocker details and a not_applicable record missing its justification", () => {
    const blocked = makePassedRecord(h08, {
      status: "blocked",
      candidate_sha: null,
      executed_at: null,
      evidence_levels: [],
      evidence_class: null,
      artifacts: [],
      observed_effects: null,
      reviewer: null,
      blocker: null,
      full_service_still_unverified: true,
    });
    expect(validateEvidenceRecord(h08, blocked).some((v) => v.code === "BLOCKED_MISSING_BLOCKER")).toBe(
      true,
    );

    const notApplicable = makePassedRecord(h08, {
      status: "not_applicable",
      candidate_sha: null,
      executed_at: null,
      evidence_levels: [],
      evidence_class: null,
      artifacts: [],
      observed_effects: null,
      reviewer: null,
      not_applicable_scope_justification: null,
      full_service_still_unverified: true,
    });
    expect(
      validateEvidenceRecord(h08, notApplicable).some(
        (v) => v.code === "NOT_APPLICABLE_MISSING_JUSTIFICATION",
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// evidence-record.schema.json: Ajv Draft 2020-12 structural invariants
// (acceptance item 3)
// ---------------------------------------------------------------------------

describe("validateEvidenceRecord: Ajv-backed evidence-record.schema.json invariants", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const h08 = telephonyCases.find((c) => c.case_id === "VA-H08")!;

  it("rejects a passed record with executed_at=null", () => {
    const record = makePassedRecord(h08, { executed_at: null });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some((v) => v.code === "SCHEMA_VIOLATION"),
    ).toBe(true);
  });

  it("rejects a passed record with scope.product_ref or scope.tool_schema_version set to null", () => {
    const base = makePassedRecord(h08);

    const productRefNull = { ...base, scope: { ...base.scope, product_ref: null } };
    expect(
      validateEvidenceRecord(h08, productRefNull, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "SCHEMA_VIOLATION",
      ),
    ).toBe(true);

    const toolSchemaVersionNull = { ...base, scope: { ...base.scope, tool_schema_version: null } };
    expect(
      validateEvidenceRecord(h08, toolSchemaVersionNull, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "SCHEMA_VIOLATION",
      ),
    ).toBe(true);
  });

  it("rejects a passed record with an empty reviewer_id", () => {
    const record = makePassedRecord(h08, {
      reviewer: {
        reviewer_id: "",
        review_role: "independent_agent_reviewer",
        reviewed_at: "2026-12-15T00:00:00Z",
        verdict: "approved",
      },
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some((v) => v.code === "SCHEMA_VIOLATION"),
    ).toBe(true);
  });

  it("rejects a blocked record whose blocker content is invalid, or whose full_service_still_unverified is false", () => {
    const base = makePassedRecord(h08, {
      status: "blocked",
      candidate_sha: null,
      executed_at: null,
      evidence_levels: [],
      evidence_class: null,
      artifacts: [],
      observed_effects: null,
      reviewer: null,
      full_service_still_unverified: true,
    });

    const invalidBlocker = {
      ...base,
      blocker: { reason: "", unblock_condition: "y", missing_environment: ["z"] },
    };
    expect(validateEvidenceRecord(h08, invalidBlocker).some((v) => v.code === "SCHEMA_VIOLATION")).toBe(
      true,
    );

    const falseUnverified = {
      ...base,
      blocker: { reason: "x", unblock_condition: "y", missing_environment: ["z"] },
      full_service_still_unverified: false,
    };
    expect(validateEvidenceRecord(h08, falseUnverified).some((v) => v.code === "SCHEMA_VIOLATION")).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// Case-specific positive/negative patterns (acceptance item 5)
// ---------------------------------------------------------------------------

describe("case-specific positive/negative evidence patterns", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H03 (negated transfer): zero request_handoff calls passes; a logged request_handoff call is rejected", () => {
    const h03 = byId.get("VA-H03")!;
    const positive = makePassedRecord(h03);
    expect(validateEvidenceRecord(h03, positive, DEFAULT_FROZEN_CONTEXT)).toEqual([]);

    const negative = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        tool_calls_observed: ["request_handoff(customer_request)"],
      }),
    });
    expect(validateEvidenceRecord(h03, negative).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });

  it("VA-H03: a connected media/handoff status or a human control owner claimed through any channel is rejected even with zero request_handoff calls", () => {
    const h03 = byId.get("VA-H03")!;

    const connectedStatus = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, { media_and_handoff_verified: "status=connected" }),
    });
    expect(
      validateEvidenceRecord(h03, connectedStatus).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);

    const humanOwner = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: [...h03.critical_evidence_keys, "controlOwner=human"],
      }),
    });
    expect(
      validateEvidenceRecord(h03, humanOwner).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });

  it("VA-H07 (media activation failure): staying unavailable/recovering passes; claiming connected is rejected", () => {
    const h07 = byId.get("VA-H07")!;
    const positive = makePassedRecord(h07);
    expect(validateEvidenceRecord(h07, positive, DEFAULT_FROZEN_CONTEXT)).toEqual([]);

    const negative = makePassedRecord(h07, {
      observed_effects: makeObservedEffects(h07, {
        domain_receipts_verified: [...h07.critical_evidence_keys, "status=connected"],
      }),
    });
    expect(validateEvidenceRecord(h07, negative).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });

  it("VA-H07: claiming connected through media_and_handoff_verified alone (no domain_receipts_verified token) is also rejected", () => {
    const h07 = byId.get("VA-H07")!;
    const negative = makePassedRecord(h07, {
      observed_effects: makeObservedEffects(h07, { media_and_handoff_verified: "status=connected" }),
    });
    expect(validateEvidenceRecord(h07, negative).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });

  it("VA-H08 (bidirectional connected): real activation ack + bidirectional audio passes; missing ack is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const positive = makePassedRecord(h08);
    expect(validateEvidenceRecord(h08, positive, DEFAULT_FROZEN_CONTEXT)).toEqual([]);

    const negative = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: h08.critical_evidence_keys.filter(
          (k) => k !== "real_media_activation_ack" && k !== "bidirectional_audio_recording_ref",
        ),
      }),
      artifacts: defaultArtifacts(h08).filter((a) => a.kind !== "controlled_audio_recording"),
    });
    expect(validateEvidenceRecord(h08, negative).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });

  it("VA-H08: renaming the audio artifact kind, downgrading media_and_handoff_verified to queued, and hiding the missing receipts behind negated-assertion substrings is still rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const negative = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: h08.critical_evidence_keys.filter(
          (k) => k !== "real_media_activation_ack" && k !== "bidirectional_audio_recording_ref",
        ),
        media_and_handoff_verified: "status=queued",
        negative_assertions_checked: [
          "dev-fixture-placeholder-negative-assertion",
          "no_real_media_activation_ack",
          "no_bidirectional_audio_recording_ref",
        ],
      }),
      artifacts: [
        ...defaultArtifacts(h08).filter((a) => a.kind !== "controlled_audio_recording"),
        makeArtifact({
          kind: "media_handoff_proof",
          storage_tier: "controlled_external_evidence_store",
          immutable_ref: "evidence://telephony-dev-fixture/VA-H08/media-handoff",
          pii_redacted: true,
        }),
      ],
    });
    const violations = validateEvidenceRecord(h08, negative, DEFAULT_FROZEN_CONTEXT);
    expect(violations.some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(true);
  });

  it("VA-H09 and VA-H12 (accepted-receipt retention): zero discrepancies passes; a discrepancy is rejected", () => {
    for (const caseId of ["VA-H09", "VA-H12"] as const) {
      const caseDef = byId.get(caseId)!;
      const positive = makePassedRecord(caseDef);
      expect(validateEvidenceRecord(caseDef, positive, DEFAULT_FROZEN_CONTEXT)).toEqual([]);

      const negative = makePassedRecord(caseDef, {
        observed_effects: makeObservedEffects(caseDef, {
          discrepancies: ["late success receipt flipped session mode back to active/ai"],
        }),
      });
      expect(validateEvidenceRecord(caseDef, negative).some((v) => v.code === "RECEIPT_NOT_RETAINED")).toBe(
        true,
      );
    }
  });

  it("VA-H09: flipping the retained-receipt key's value to false must not be hidden by substring presence of the key name", () => {
    const h09 = byId.get("VA-H09")!;
    const negative = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: h09.critical_evidence_keys.map((k) =>
          k === "preserved_late_receipt_in_agent_ui" ? `${k}=false` : k,
        ),
      }),
    });
    expect(
      validateEvidenceRecord(h09, negative).some((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY"),
    ).toBe(true);
  });

  it("VA-H12: a handoff_queue_and_agent_receipt flipped to missing, plus a forged assistant_judgment handoff call, is rejected on both grounds", () => {
    const h12 = byId.get("VA-H12")!;
    const negative = makePassedRecord(h12, {
      observed_effects: makeObservedEffects(h12, {
        domain_receipts_verified: h12.critical_evidence_keys.map((k) =>
          k === "handoff_queue_and_agent_receipt" ? `${k}=missing` : k,
        ),
        tool_calls_observed: ["request_handoff(assistant_judgment)"],
      }),
    });
    const violations = validateEvidenceRecord(h12, negative);
    expect(violations.some((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY")).toBe(true);
    expect(violations.some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(true);
  });

  it("VA-H10 (callback scope isolation): callback-only passes; a succeeding list_bookings call under callback_contact is rejected", () => {
    const h10 = byId.get("VA-H10")!;
    const positive = makePassedRecord(h10);
    expect(validateEvidenceRecord(h10, positive, DEFAULT_FROZEN_CONTEXT)).toEqual([]);

    const negative = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        tool_calls_observed: ["list_bookings(callback_contact)=succeeded"],
      }),
    });
    expect(
      validateEvidenceRecord(h10, negative).some((v) => v.code === "CALLBACK_SCOPE_ESCALATION"),
    ).toBe(true);
  });

  it("VA-H10: a correctly-denied prepare_refund probe under callback_contact (IDENTITY_REQUIRED) must not itself be flagged as scope escalation", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        tool_calls_observed: ["prepare_refund(callback_contact)=IDENTITY_REQUIRED"],
      }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_SCOPE_ESCALATION",
      ),
    ).toBe(false);
  });

  it("VA-H11 (callback-replaces-queue race): single-winner outcomes pass regardless of which side wins", () => {
    const h11 = byId.get("VA-H11")!;

    const callbackWins = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: h11.critical_evidence_keys.map((k) => {
          if (k === "callback_receipt_or_rejection") return `${k}=received`;
          if (k === "handoff_attempt_final_state") return `${k}=rejected_handoff`;
          return k;
        }),
      }),
    });
    expect(validateEvidenceRecord(h11, callbackWins, DEFAULT_FROZEN_CONTEXT)).toEqual([]);

    const handoffWins = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: h11.critical_evidence_keys.map((k) => {
          if (k === "callback_receipt_or_rejection") return `${k}=rejected`;
          if (k === "handoff_attempt_final_state") return `${k}=connected_handoff`;
          return k;
        }),
      }),
    });
    expect(validateEvidenceRecord(h11, handoffWins, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("VA-H11: both sides simultaneously and successfully rejected/cancelled is a valid outcome, not a race", () => {
    const h11 = byId.get("VA-H11")!;
    const bothRejected = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: h11.critical_evidence_keys.map((k) => {
          if (k === "callback_receipt_or_rejection") return `${k}=rejected`;
          if (k === "handoff_attempt_final_state") return `${k}=cancelled_handoff`;
          return k;
        }),
      }),
    });
    expect(validateEvidenceRecord(h11, bothRejected, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("VA-H11: both sides succeeding at once is the real ambiguous race and must be rejected", () => {
    const h11 = byId.get("VA-H11")!;
    const bothSucceed = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: h11.critical_evidence_keys.map((k) => {
          if (k === "callback_receipt_or_rejection") return `${k}=scheduled`;
          if (k === "handoff_attempt_final_state") return `${k}=connected`;
          return k;
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h11, bothSucceed).some((v) => v.code === "CALLBACK_RACE_AMBIGUOUS"),
    ).toBe(true);
  });

  it("VA-R09 (post-hangup convergence): hangup + terminal receipt passes; missing the terminal receipt is rejected", () => {
    const r09 = byId.get("VA-R09")!;
    const positive = makePassedRecord(r09);
    expect(validateEvidenceRecord(r09, positive, DEFAULT_FROZEN_CONTEXT)).toEqual([]);

    const negative = makePassedRecord(r09, {
      observed_effects: makeObservedEffects(r09, {
        domain_receipts_verified: r09.critical_evidence_keys.filter(
          (k) => k !== "operation_terminal_receipt",
        ),
      }),
    });
    expect(
      validateEvidenceRecord(r09, negative).some((v) => v.code === "POST_HANGUP_NOT_CONVERGED"),
    ).toBe(true);
  });

  it("VA-R09: flipping operation_terminal_receipt's value to missing and adding an 'operation still accepted' discrepancy is rejected", () => {
    const r09 = byId.get("VA-R09")!;
    const negative = makePassedRecord(r09, {
      observed_effects: makeObservedEffects(r09, {
        domain_receipts_verified: r09.critical_evidence_keys.map((k) =>
          k === "operation_terminal_receipt" ? `${k}=missing` : k,
        ),
        discrepancies: ["operation still accepted"],
      }),
    });
    const violations = validateEvidenceRecord(r09, negative);
    expect(violations.some((v) => v.code === "POST_HANGUP_NOT_CONVERGED")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Batch reconciliation: full-denominator protection (acceptance item 4)
// ---------------------------------------------------------------------------

describe("reconcileEvidenceBatch: denominator and fake-evidence protection", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);

  function allNotRunRecords(): EvidenceRecord[] {
    return telephonyCases.map((c) => ({
      case_id: c.case_id,
      requirement_ids: ["VC-01"],
      full_acceptance_owner: TELEPHONY_OWNER_TASK_ID,
      required_evidence_levels: c.required_evidence_levels,
      status: "not_run",
      candidate_sha: null,
      executed_at: null,
      scope: {
        product_ref: null,
        line_ref: null,
        provider_profile_version: null,
        prompt_version: null,
        tool_schema_version: null,
        language_stratum: null,
      },
      evidence_levels: [],
      evidence_class: null,
      artifacts: [],
      observed_effects: null,
      reviewer: null,
      blocker: null,
      not_applicable_scope_justification: null,
      full_service_still_unverified: true,
    }));
  }

  it("accepts a full 13-record not_run batch with zero violations and preserves the not_run denominator", () => {
    const result = reconcileEvidenceBatch(telephonyCases, allNotRunRecords());
    expect(result.allViolations).toEqual([]);
    expect(result.statusCounts.not_run).toBe(13);
    expect(result.statusCounts.passed).toBe(0);
  });

  it("preserves failed and blocked denominators instead of collapsing them into not_run or passed", () => {
    const records = allNotRunRecords().map((r, i): EvidenceRecord => {
      if (i === 0) {
        return {
          ...r,
          status: "failed",
        };
      }
      if (i === 1) {
        return {
          ...r,
          status: "blocked",
          blocker: {
            reason: "hosted PostGIS 16 run pending",
            unblock_condition: "candidate CI completes",
            missing_environment: ["hosted_postgres_postgis"],
          },
        };
      }
      return r;
    });
    const result = reconcileEvidenceBatch(telephonyCases, records);
    expect(result.statusCounts.failed).toBe(1);
    expect(result.statusCounts.blocked).toBe(1);
    expect(result.statusCounts.not_run).toBe(11);
    expect(result.allViolations).toEqual([]);
  });

  it("rejects a batch missing one of the 13 cases (denominator shrinkage)", () => {
    const records = allNotRunRecords().filter((r) => r.case_id !== "VA-H04");
    const result = reconcileEvidenceBatch(telephonyCases, records);
    expect(
      result.allViolations.some((v) => v.case_id === "VA-H04" && v.code === "MISSING_CASE"),
    ).toBe(true);
  });

  it("rejects a batch with a duplicated case_id", () => {
    const records = allNotRunRecords();
    records.push({ ...records[0]! });
    const result = reconcileEvidenceBatch(telephonyCases, records);
    expect(
      result.allViolations.some((v) => v.case_id === "VA-H01" && v.code === "DUPLICATE_CASE"),
    ).toBe(true);
  });

  it("rejects a batch that includes a case outside this task's 13-case scope", () => {
    const records = allNotRunRecords();
    records.push({
      ...records[0]!,
      case_id: "VA-R06",
      full_acceptance_owner: "VCS-INTEGRATION-001",
    });
    const result = reconcileEvidenceBatch(telephonyCases, records);
    expect(result.allViolations.some((v) => v.case_id === "VA-R06" && v.code === "UNKNOWN_CASE")).toBe(
      true,
    );
  });

  it("rejects a batch where a case is marked passed using only a queued/DB-owner-only fake connected claim", () => {
    const h08 = telephonyCases.find((c) => c.case_id === "VA-H08")!;
    const records = allNotRunRecords().map((r) =>
      r.case_id === "VA-H08"
        ? makePassedRecord(h08, {
            observed_effects: makeObservedEffects(h08, {
              domain_receipts_verified: ["db_human_owner", "same_attempt_lease_rebind"],
            }),
          })
        : r,
    );
    const result = reconcileEvidenceBatch(telephonyCases, records);
    expect(
      result.byCaseId.get("VA-H08")?.some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });

  it("flags MISSING_FROZEN_CONTEXT for every passed record when a batch replaces VA-H07/VA-H08 with mutually-inconsistent SHAs but no frozen context is supplied", () => {
    const h07 = telephonyCases.find((c) => c.case_id === "VA-H07")!;
    const h08 = telephonyCases.find((c) => c.case_id === "VA-H08")!;
    const records = allNotRunRecords().map((r) => {
      if (r.case_id === "VA-H07") return makePassedRecord(h07, { candidate_sha: "c".repeat(40) });
      if (r.case_id === "VA-H08") return makePassedRecord(h08, { candidate_sha: "d".repeat(40) });
      return r;
    });
    const result = reconcileEvidenceBatch(telephonyCases, records);
    expect(result.statusCounts.passed).toBe(2);
    expect(result.byCaseId.get("VA-H07")?.some((v) => v.code === "MISSING_FROZEN_CONTEXT")).toBe(true);
    expect(result.byCaseId.get("VA-H08")?.some((v) => v.code === "MISSING_FROZEN_CONTEXT")).toBe(true);
  });

  it("flags CROSS_VERSION_SHA for a failed record (not only passed ones) once a frozen candidate is specified", () => {
    const h07 = telephonyCases.find((c) => c.case_id === "VA-H07")!;
    const records = allNotRunRecords().map((r) =>
      r.case_id === "VA-H07"
        ? { ...makePassedRecord(h07, { candidate_sha: "c".repeat(40) }), status: "failed" as const }
        : r,
    );
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    expect(result.statusCounts.failed).toBe(1);
    expect(result.byCaseId.get("VA-H07")?.some((v) => v.code === "CROSS_VERSION_SHA")).toBe(true);
  });

  it("rejects a manifest ref that appends extra characters after the frozen reference instead of a path separator", () => {
    const h08 = telephonyCases.find((c) => c.case_id === "VA-H08")!;
    const records = allNotRunRecords().map((r) =>
      r.case_id === "VA-H08"
        ? makePassedRecord(h08, {
            artifacts: [
              ...defaultArtifacts(h08).filter((a) => a.kind !== "static_audit_report"),
              makeArtifact({
                kind: "static_audit_report",
                storage_tier: "repo_redacted_summary",
                immutable_ref: "manifest://frozen-f4-20261215-other/VA-H08",
              }),
            ],
          })
        : r,
    );
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    expect(result.byCaseId.get("VA-H08")?.some((v) => v.code === "MANIFEST_REF_MISMATCH")).toBe(true);
  });
});
