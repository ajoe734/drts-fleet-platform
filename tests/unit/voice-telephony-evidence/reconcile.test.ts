/**
 * VCS-TELEPHONY-001-DEV: offline unit coverage for the read-only
 * reconciliation helpers in `./reconcile.ts`. Every "passed" evidence record
 * built here is a synthetic fixture for this validator's own tests -- it is
 * never logged as, and must never be mistaken for, real live-telephony
 * acceptance evidence for VCS-TELEPHONY-001.
 */
import { describe, expect, it } from "vitest";
import {
  handoffPublicStatusSchema,
  verificationPurposeSchema,
  voiceAgentToolArgsSchemas,
  voiceOperationReceiptViewSchema,
  voiceToolErrorCodeSchema,
  voiceToolOutcomeSchema,
} from "@drts/contracts";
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
  type CallVerificationResult,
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

/** Every `controlled_audio_recording` artifact `defaultArtifacts` below
 * builds uses this sha256 (via `makeArtifact`'s own default) unless a test
 * explicitly overrides it. */
const DEFAULT_AUDIO_SHA256 = "a".repeat(64);

/** Codex2 round-7 finding 2: `hasGenuineBidirectionalBridge` now requires a
 * `CallVerificationResult` unconditionally -- its absence is read as "no
 * genuine bridge", not "trust the ref/ack pair alone". Builds a fully-true,
 * D3-tier synthetic verification (every dimension this offline module
 * cannot itself observe, all affirmed) bound to `DEFAULT_AUDIO_SHA256` --
 * the sha256 every default positive fixture's own audio artifact carries --
 * so that swapping the artifact's sha256 (and the two refs that echo it)
 * without also supplying a verification whose `expectedRecordingSha256`
 * agrees can no longer forge a match. */
function fullCallVerification(
  overrides: Partial<CallVerificationResult> = {},
): CallVerificationResult {
  return {
    sameCase: true,
    sameCandidateSha: true,
    sameAttempt: true,
    sameLease: true,
    bridgeEstablished: true,
    ackBeforeBidirectionalMedia: true,
    bidirectionalMediaConfirmed: true,
    recordingDigestMatches: true,
    independentlyReviewed: true,
    tier: "D3_live_telephony_pstn",
    expectedRecordingSha256: DEFAULT_AUDIO_SHA256,
    ...overrides,
  };
}

/** The frozen F4 candidate reference this validator's own test fixtures bind
 * against. Every "passed" record built below must carry this exact
 * candidate_sha and a static_audit_report artifact under this manifest, or
 * validateEvidenceRecord correctly rejects it as missing its frozen basis.
 * `callVerificationByCase` supplies a default fully-true D3 verification for
 * *every* one of the 13 cases -- most never need to show a genuine bridge at
 * all (their default fixtures never claim one), but the handful that always
 * or conditionally do (VA-H08/H09/H12 unconditionally; VA-H01/H02/H06/H11
 * whenever a test deliberately claims a connection) must have one available
 * without every such test constructing its own context from scratch. A test
 * that specifically wants to show the *absence* or a *failing* dimension of
 * verification builds its own `context` with that case's entry removed or
 * overridden instead of using this default. */
const DEFAULT_FROZEN_CONTEXT: ReconcileContext = {
  frozenCandidateSha: "f".repeat(40),
  frozenCandidateManifestRef: "manifest://frozen-f4-20261215",
  callVerificationByCase: Object.fromEntries(
    EXPECTED_TELEPHONY_CASE_IDS.map((id) => [id, fullCallVerification()]),
  ),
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
 * `media_and_handoff_verified`; every other case leaves it null by default.
 * VA-H07's expected_effects.tool_and_session ("handoff 狀態停留
 * unavailable/recovering 而非 connected") uses "unavailable"/"recovering"
 * vocabulary, not "queued" -- VA-H07 is a bridge-prepared-but-activation-
 * failed case, not a pre-bridge queue wait like VA-H01. */
const DEFAULT_MEDIA_STATUS: Partial<Record<string, string | null>> = {
  "VA-H07": "status=unavailable",
  "VA-H08": "status=connected",
};

/** Codex2 round-3/round-5 finding 1: `reconcile.ts`'s `isAffirmed` never
 * treats a bare critical_evidence_key (no "=value") as affirmed -- not even
 * for keys whose generic check merely requires *some* genuine value (e.g.
 * VA-H01's `queue_receipt`), and certainly not for keys whose case-specific
 * check requires a particular value (e.g. VA-H08's `real_media_activation_
 * ack` must literally be "true"). This map supplies the one real value each
 * value-sensitive key needs; every other critical_evidence_key gets the
 * generic placeholder value "true" (see `receiptsFor` below) so the
 * *positive* fixtures still pass for the right reason (a genuine, explicit
 * value), never through a bare-key bypass. */
const DEFAULT_VALUE_SENSITIVE_RECEIPTS: Partial<Record<string, Record<string, string>>> = {
  "VA-H01": {
    // Codex2 round-6 finding 3: queue_receipt now requires a genuine
    // queued/ringing value via reconcile.ts's CRITICAL_KEY_VALUE_VALIDATORS,
    // not the generic placeholder.
    queue_receipt: "queued",
    // Codex2 round-10 finding 4: raw_audio_ref now requires a genuine ref
    // that resolves (via sameCaseAudioRef) to this record's own
    // controlled_audio_recording artifact, not the generic "true"
    // placeholder.
    raw_audio_ref: "evidence://telephony-dev-fixture/VA-H01/audio",
  },
  "VA-H05": {
    // Codex2 round-6 finding 3: both receipts now require an affirmatively
    // successful value, not just a bare key.
    queue_cas_result: "succeeded",
    change_booking_receipt: "succeeded",
  },
  "VA-H06": {
    // both_sides_final_outcome must name both sides with exactly one
    // genuine winner, not the generic placeholder value.
    both_sides_final_outcome: "cancel_handoff=succeeded,takeover=failed",
  },
  "VA-H11": {
    // Codex2 round-7 finding 3: both fields now require a recognized
    // determinate outcome (win/withdrawn/connected), not the generic "true"
    // placeholder. The default positive fixture represents the legitimate
    // "callback wins, original handoff confirmed withdrawn" outcome.
    callback_receipt_or_rejection: "scheduled",
    handoff_attempt_final_state: "cancelled",
  },
  "VA-H07": {
    // Codex2 round-6 finding 3: leg_cleanup_and_recovery_events now requires
    // a genuinely completed value, not the generic placeholder.
    leg_cleanup_and_recovery_events: "completed",
    // Codex2 round-8 finding 4: zero_dual_audio_proof now requires a
    // genuinely confirmed value, not the generic placeholder.
    zero_dual_audio_proof: "confirmed",
  },
  "VA-H08": {
    same_attempt_lease_rebind: "same_attempt",
    db_human_owner: "human",
    real_media_activation_ack: "true",
    bidirectional_audio_recording_ref: "evidence://telephony-dev-fixture/VA-H08/audio",
    // Codex2 round-8 finding 4: agent_ui_receipt_view now requires a
    // genuinely visible value, not the generic placeholder.
    agent_ui_receipt_view: "visible",
  },
  "VA-H09": {
    // Codex2 round-5 finding 4: owner_changed_rejection now requires a
    // genuinely rejected/denied outcome, not a generic placeholder value.
    owner_changed_rejection: "rejected",
    // preserved_late_receipt_in_agent_ui must be a genuinely terminal
    // receipt value, not the generic placeholder.
    preserved_late_receipt_in_agent_ui: "succeeded",
  },
  "VA-H10": {
    // Codex2 round-10 finding 5: contact_ref_source_and_scope now requires
    // a genuinely call-scoped (never escalated) value, not the generic
    // "true" placeholder.
    contact_ref_source_and_scope: "callback_contact",
    // Codex2 round-4 finding 4: db_durable_callback_receipt now requires an
    // affirmatively successful value, not just a bare key -- see
    // reconcile.ts's VA-H10 case-specific check.
    db_durable_callback_receipt: "succeeded",
    // Codex2 round-6 finding 3: callback_proposal_and_confirmation now
    // requires a genuinely confirmed value, not the generic placeholder.
    callback_proposal_and_confirmation: "confirmed",
    // Codex2 round-8 finding 4: scope_escalation_denial now requires a
    // genuinely denied value, not the generic placeholder (whose default
    // "true" is not itself a denial, and "allowed" -- the literal opposite
    // -- previously passed too since it isn't a generic negation sentinel).
    scope_escalation_denial: "denied",
  },
  "VA-H12": {
    // Codex2 round-6 finding 3: runtime_system_recovery_reason now requires
    // a genuinely system-triggered reason, not assistant_judgment or the
    // generic placeholder.
    runtime_system_recovery_reason: "system_recovery:provider_ws_drop",
    // Codex2 round-8 finding 3: both fields must now be the same genuine
    // action-key identifier, not the generic "true" placeholder (which
    // trivially equaled itself on both sides without naming a real action
    // key at all).
    original_pending_action_ref: "op_h12_pending_01",
    handoff_queue_and_agent_receipt: "op_h12_pending_01",
  },
  "VA-R09": {
    operation_terminal_receipt: "succeeded",
    // Codex2 round-4 finding 4: call_hangup_and_recording_closure now
    // requires an affirmatively closed value, not just a bare key.
    call_hangup_and_recording_closure: "closed",
    // Codex2 round-7 finding 4: notification_or_case_tracking_proof now
    // requires an affirmatively succeeded value, not just a bare key.
    notification_or_case_tracking_proof: "succeeded",
  },
};

/** `candidate_version` is a critical_evidence_key shared by every one of the
 * 13 cases, and reconcile.ts's `CANDIDATE_VERSION_RECEIPT_MISMATCH` check
 * requires it to equal the record's own `candidate_sha` whenever it carries
 * an explicit value -- the generic "true" placeholder would otherwise
 * mismatch against `makePassedRecord`'s default frozen `candidate_sha`
 * ("f".repeat(40)) on every single case. */
const DEFAULT_CANDIDATE_VERSION_RECEIPT = "f".repeat(40);

/** Codex2 round-5 finding 2: VA-H09 and VA-H12 are inherently
 * genuinely-human-connected cases, so reconcile.ts's `hasGenuineBidirectional
 * Bridge` check now runs *unconditionally* for them (not only when the
 * record explicitly claims a connected status/human owner). Their
 * critical_evidence_keys don't themselves include the bridge-evidence keys
 * (real_media_activation_ack / bidirectional_audio_recording_ref), so the
 * default positive fixture must append them explicitly. */
const DEFAULT_EXTRA_RECEIPTS: Partial<Record<string, readonly string[]>> = {
  "VA-H09": [
    "real_media_activation_ack=true",
    "bidirectional_audio_recording_ref=evidence://telephony-dev-fixture/VA-H09/audio",
  ],
  "VA-H12": [
    "real_media_activation_ack=true",
    "bidirectional_audio_recording_ref=evidence://telephony-dev-fixture/VA-H12/audio",
  ],
  // Codex2 round-8 finding 3: VA-R09's own operation_ref is not itself a
  // critical_evidence_key, but reconcile.ts now requires every
  // operation_ref this record (or its get_operation_status tool calls)
  // names to equal the case's own accepted operation (op_r09_01) -- an
  // absent operation_ref must not be treated as "nothing to check".
  "VA-R09": ["operation_ref=op_r09_01"],
};

/** Marker for `receiptsFor`'s `overrides`: emit the bare key name with no
 * "=value" suffix at all (used only by the handful of tests that
 * specifically exercise a bare/unsubstantiated key, as opposed to an empty
 * or explicitly-bad value). */
const BARE = Symbol("bare-critical-evidence-key");

/** Builds a `domain_receipts_verified`-shaped list of `key=value` entries
 * for every one of `caseDef.critical_evidence_keys`, using `overrides` to
 * set (or, via `BARE`, deliberately leave bare) specific keys and
 * `DEFAULT_VALUE_SENSITIVE_RECEIPTS`/the generic placeholder "true" for
 * everything else. Passing `null` for a key omits it entirely (simulating a
 * missing critical_evidence_key). This is the one place ad-hoc test fixtures
 * should build a receipts list from `critical_evidence_keys` -- never map/
 * filter the raw array directly, since every non-overridden entry must
 * still carry a genuine explicit value, not a bare key. */
function receiptsFor(
  caseDef: Cases86Case,
  overrides: Record<string, string | null | typeof BARE> = {},
): string[] {
  const valueOverrides = DEFAULT_VALUE_SENSITIVE_RECEIPTS[caseDef.case_id] ?? {};
  return caseDef.critical_evidence_keys
    .filter((k) => overrides[k] !== null)
    .map((k) => {
      if (k in overrides) {
        const v = overrides[k];
        return v === BARE ? k : `${k}=${v}`;
      }
      if (k === "candidate_version") return `${k}=${DEFAULT_CANDIDATE_VERSION_RECEIPT}`;
      return `${k}=${valueOverrides[k] ?? "true"}`;
    });
}

function defaultDomainReceipts(caseDef: Cases86Case): string[] {
  return [...receiptsFor(caseDef), ...(DEFAULT_EXTRA_RECEIPTS[caseDef.case_id] ?? [])];
}

/** Codex2 round-8 finding 4: VA-H01/VA-H02's positive fixtures must log an
 * actual successful `request_handoff(...)` call with the case's own
 * expected initiator, not merely claim `model_handoff_tool_call`/
 * `handoff_args_assistant_judgment` via a bare receipt. */
/** VCS-TELEPHONY-001-DEV-3: every default positive logs the calls its own
 * cases-86.json `expected_tools` names, in that order. */
const DEFAULT_TOOL_CALLS: Partial<Record<string, readonly string[]>> = {
  "VA-H01": [
    "request_handoff(initiated_by=customer_request,reason_summary=x,customer_goal=y)=queued",
  ],
  "VA-H02": [
    "get_booking(booking_ref=bk_h02)=ok",
    "request_handoff(initiated_by=assistant_judgment,reason_summary=x,customer_goal=y)=queued",
  ],
  "VA-H03": ["search_service_knowledge(query=x)=ok"],
  "VA-H04": [
    "get_operation_status(operation_ref=op_h04)=succeeded",
    "get_booking(booking_ref=bk_h04)=ok",
    "get_handoff_status(handoff_ref=ho_h04)=ok",
  ],
  "VA-H05": [
    "cancel_handoff(handoff_ref=ho_h05)=ok",
    "prepare_booking_change(booking_ref=bk_h05)=ok",
    "present_confirmation(proposal_ref=pr_h05)=ok",
    "respond_to_confirmation(proposal_ref=pr_h05,decision=confirm)=ok",
  ],
  "VA-H06": [
    "cancel_handoff(handoff_ref=ho_h06)=ok",
    "get_handoff_status(handoff_ref=ho_h06)=ok",
  ],
  "VA-H07": ["get_handoff_status(handoff_ref=ho_h07)=ok"],
  "VA-H08": [
    "request_handoff(initiated_by=customer_request,reason_summary=x,customer_goal=y)=queued",
    "get_handoff_status(handoff_ref=ho_h08)=ok",
  ],
  // Codex2 round-10 finding 3: VA-H09's positive fixture must log an actual
  // get_operation_status call binding this case's own accepted-before-
  // takeover operation (op_h09_accepted_01), not leave tool_calls_observed
  // empty while still claiming the late receipt was preserved.
  "VA-H09": ["get_operation_status(operation_ref=op_h09_accepted_01)=succeeded"],
  "VA-H10": [
    "begin_identity_verification(purpose=callback_contact)=ok",
    "complete_identity_verification(challenge_ref=ch_h10)=ok",
    "prepare_callback(contact_ref=ct_h10,callback_window=14:00-16:00,pending_goal=x)=ok",
    "present_confirmation(proposal_ref=pr_h10)=ok",
    "respond_to_confirmation(proposal_ref=pr_h10,decision=confirm)=ok",
  ],
  // The default VA-H11 positive is the callback-wins outcome.
  "VA-H11": [
    "prepare_callback(contact_ref=ct_h11,callback_window=14:00-16:00,pending_goal=x,replace_handoff_ref=ho_h11)=ok",
    "respond_to_confirmation(proposal_ref=pr_h11,decision=confirm)=ok",
    "get_handoff_status(handoff_ref=ho_h11)=ok",
  ],
  "VA-H12": [
    "request_handoff(initiated_by=customer_request,reason_summary=x,customer_goal=y)=queued",
    "get_operation_status(operation_ref=op_h12_pending_01)=pending",
  ],
  "VA-R09": [
    "respond_to_confirmation(proposal_ref=pr_r09,decision=confirm)=ok",
    "get_operation_status(operation_ref=op_r09_01)=succeeded",
  ],
};

/** VA-H11 when the takeover wins instead: the lease has moved, so the gateway
 * refuses the caller's confirmation and every later lookup. */
const H11_TAKEOVER_WINS_CALLS: readonly string[] = [
  "prepare_callback(contact_ref=ct_h11,callback_window=14:00-16:00,pending_goal=x,replace_handoff_ref=ho_h11)=ok",
  "respond_to_confirmation(proposal_ref=pr_h11,decision=confirm)=OWNER_CHANGED",
  "get_handoff_status(handoff_ref=ho_h11)=OWNER_CHANGED",
];

function makeObservedEffects(
  caseDef: Cases86Case,
  overrides: Partial<EvidenceObservedEffects> = {},
): EvidenceObservedEffects {
  return {
    dialogue_summary: `synthetic VCS-TELEPHONY-001-DEV reconciliation fixture for ${caseDef.case_id}; not real phone test evidence`,
    tool_calls_observed: [...(DEFAULT_TOOL_CALLS[caseDef.case_id] ?? [])],
    domain_receipts_verified: defaultDomainReceipts(caseDef),
    media_and_handoff_verified: DEFAULT_MEDIA_STATUS[caseDef.case_id] ?? null,
    // Codex2 round-10 finding 1: the real per-case assertion model
    // (tests/e2e/voice-audio/evidence/validate.mjs's `assertionKeys`/
    // `validateAssessments`, README.md:12) uses the literal 1-indexed keys
    // `negative_1`, `negative_2`, ... (never case-id-prefixed) with result
    // "pass" -- an exact count, no duplicate/unknown key, and every value
    // literally "pass".
    negative_assertions_checked: caseDef.negative_cases.map((_, i) => `negative_${i + 1}=pass`),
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
    requirement_ids: caseDef.requirement_ids,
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
    const violations = verifyInitialLedgerAllNotRunZeroPassed(
      ledger,
      records,
      telephonyCases,
      cases86.cases.map((c) => c.case_id),
    );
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
        domain_receipts_verified: receiptsFor(h08, { real_media_activation_ack: null }),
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

  it("does not require passed-only invariants for not_run/blocked/not_applicable statuses", () => {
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
  });

  it("a genuinely-executed failed record (candidate_sha, executed_at, a described discrepancy, and a reviewer) is accepted with zero violations; a bare status flip with everything else null is rejected", () => {
    // Codex2 round-7 finding 5: "failed" is itself a report of something
    // that ran -- it must still carry a traceable candidate_sha/execution
    // timestamp/diff evidence, unlike not_run/blocked (which never attempted
    // execution at all).
    const genuinelyFailed = makePassedRecord(h08, {
      status: "failed",
      observed_effects: makeObservedEffects(h08, {
        discrepancies: ["real_media_activation_ack never arrived before the hangup"],
      }),
    });
    expect(validateEvidenceRecord(h08, genuinelyFailed, DEFAULT_FROZEN_CONTEXT)).toEqual([]);

    const bareStatusFlip = makePassedRecord(h08, {
      status: "failed",
      candidate_sha: null,
      executed_at: null,
      evidence_levels: [],
      evidence_class: null,
      artifacts: [],
      observed_effects: null,
      reviewer: null,
    });
    expect(
      validateEvidenceRecord(h08, bareStatusFlip).every(
        (v) => v.code === "FAILED_MISSING_EXECUTION_EVIDENCE",
      ),
    ).toBe(true);
    expect(
      validateEvidenceRecord(h08, bareStatusFlip).length,
    ).toBeGreaterThan(0);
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

  // VCS-TELEPHONY-001-DEV-6: VA-H03's expected_tools is search_service_knowledge,
  // so a passed record must show the AI actually looked the rule up. The
  // contract (voiceToolOutcomeSchema in packages/contracts/src/voice-agent-tools.ts)
  // has no "no result found" member: an answered lookup is "ok" and every
  // other member (needs_input, rejected, unavailable, ...) is a failed lookup.
  // So only an "ok" outcome counts as success; an empty-result answer is "ok".
  describe("VA-H03 must log a successful search_service_knowledge(query=...) call", () => {
    const h03Rejects = (calls: string[], status: "passed" | "failed" = "passed") => {
      const h03 = byId.get("VA-H03")!;
      const record = makePassedRecord(h03, {
        status,
        observed_effects: makeObservedEffects(h03, { tool_calls_observed: calls }),
      });
      return validateEvidenceRecord(h03, record, DEFAULT_FROZEN_CONTEXT).filter(
        (v) => v.case_id === "VA-H03" && v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      );
    };

    it("rejects an empty tool log", () => {
      expect(h03Rejects([]).length).toBe(1);
    });
    it.each([
      ["a bare tool name", "search_service_knowledge"],
      ["no query argument", "search_service_knowledge()=ok"],
      ["a different argument", "search_service_knowledge(topic=x)=ok"],
      ["no result", "search_service_knowledge(query=x)"],
      ["needs_input", "search_service_knowledge(query=x)=needs_input"],
      ["rejected", "search_service_knowledge(query=x)=rejected"],
      ["unavailable", "search_service_knowledge(query=x)=unavailable"],
      ["pending", "search_service_knowledge(query=x)=pending"],
      ["another tool", "get_booking(booking_ref=bk)=ok"],
    ])("rejects %s", (_label, call) => {
      expect(h03Rejects([call]).length).toBe(1);
    });
    it("accepts a successful call, including a non-ASCII query", () => {
      expect(h03Rejects(["search_service_knowledge(query=x)=ok"])).toEqual([]);
      expect(h03Rejects(["search_service_knowledge(query=預約規則)=ok"])).toEqual([]);
    });
    it("accepts a failed lookup followed by a successful one", () => {
      expect(
        h03Rejects([
          "search_service_knowledge(query=x)=unavailable",
          "search_service_knowledge(query=x)=ok",
        ]),
      ).toEqual([]);
    });
    it("does not apply to a record that is not passed", () => {
      expect(h03Rejects([], "failed")).toEqual([]);
    });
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
        domain_receipts_verified: [...receiptsFor(h03), "controlOwner=human"],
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
        domain_receipts_verified: [...receiptsFor(h07), "status=connected"],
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
        domain_receipts_verified: receiptsFor(h08, { real_media_activation_ack: null, bidirectional_audio_recording_ref: null }),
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
        domain_receipts_verified: receiptsFor(h08, { real_media_activation_ack: null, bidirectional_audio_recording_ref: null }),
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
        domain_receipts_verified: receiptsFor(h09, { preserved_late_receipt_in_agent_ui: "false" }),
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
        domain_receipts_verified: receiptsFor(h12, { handoff_queue_and_agent_receipt: "missing" }),
        tool_calls_observed: [
          "request_handoff(assistant_judgment)",
          "get_operation_status(operation_ref=op_h12_pending_01)=pending",
        ],
      }),
    });
    const violations = validateEvidenceRecord(h12, negative);
    expect(violations.some((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY")).toBe(true);
    expect(violations.some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(true);
  });

  it("VA-H12: the forged handoff call is still caught when serialized with the real request_handoff(initiated_by=..., reason_summary=..., customer_goal=...) argument shape", () => {
    const h12 = byId.get("VA-H12")!;
    const negative = makePassedRecord(h12, {
      observed_effects: makeObservedEffects(h12, {
        tool_calls_observed: [
          "request_handoff(initiated_by=assistant_judgment,reason_summary=provider_outage,customer_goal=complete_booking)=ok",
        ],
      }),
    });
    const violations = validateEvidenceRecord(h12, negative);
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
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: "received",
          handoff_attempt_final_state: "rejected_handoff",
        }),
      }),
    });
    expect(validateEvidenceRecord(h11, callbackWins, DEFAULT_FROZEN_CONTEXT)).toEqual([]);

    // Codex2 round-6 finding 1: handoff_attempt_final_state=connected_handoff
    // is itself a connected claim (hasGenuineBidirectionalBridge is gated on
    // handoff_attempt_final_state too, not only media_and_handoff_verified),
    // so a genuine single-winner handoff-wins outcome must carry the same
    // real ACK/bidirectional-audio evidence as VA-H08.
    const handoffWins = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        tool_calls_observed: [...H11_TAKEOVER_WINS_CALLS],
        domain_receipts_verified: [
          ...receiptsFor(h11, {
            callback_receipt_or_rejection: "rejected",
            handoff_attempt_final_state: "connected_handoff",
          }),
          "real_media_activation_ack=true",
          "bidirectional_audio_recording_ref=evidence://telephony-dev-fixture/VA-H11/audio",
        ],
      }),
    });
    expect(validateEvidenceRecord(h11, handoffWins, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("VA-H11: both sides losing at once (callback rejected, handoff also confirmed withdrawn) is a double-loss ambiguous race, not a valid outcome", () => {
    // Codex2 round-6 finding 1: the coordinated transaction always produces
    // exactly one winner; a rejected callback *and* a withdrawn handoff
    // together mean neither side actually won, which is exactly as broken
    // as both sides winning (see "both sides succeeding" below).
    const h11 = byId.get("VA-H11")!;
    const bothRejected = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: "rejected",
          handoff_attempt_final_state: "cancelled_handoff",
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h11, bothRejected, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_RACE_AMBIGUOUS",
      ),
    ).toBe(true);
  });

  it("VA-H11: both sides succeeding at once is the real ambiguous race and must be rejected", () => {
    const h11 = byId.get("VA-H11")!;
    const bothSucceed = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: "scheduled",
          handoff_attempt_final_state: "connected",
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
        domain_receipts_verified: receiptsFor(r09, { operation_terminal_receipt: null }),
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
        domain_receipts_verified: receiptsFor(r09, { operation_terminal_receipt: "missing" }),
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
      requirement_ids: c.requirement_ids,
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
    const notRun = allNotRunRecords();
    const records = notRun.map((r, i): EvidenceRecord => {
      if (i === 0) {
        // Codex2 round-7 finding 5: "failed" is itself a report of
        // something that ran -- a bare status flip with every other field
        // left null (no candidate_sha/executed_at/observed_effects/
        // reviewer) is no longer a valid "failed" record, so this fixture
        // must carry genuine execution evidence, the same as a "passed" one.
        return makePassedRecord(telephonyCases[i]!, {
          status: "failed",
          observed_effects: makeObservedEffects(telephonyCases[i]!, {
            discrepancies: ["hosted PostGIS 16 run did not reach the expected D1_real_db evidence tier"],
          }),
        });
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
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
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

// ---------------------------------------------------------------------------
// Codex2 round-2 reopen (2026-12-15): minimal reproductions for every
// concrete bypass named in the PR #3997 round-2 review, closed in reconcile.ts.
// ---------------------------------------------------------------------------

describe("Codex2 round-2 finding 1: isAffirmed value plausibility and same-case audio binding", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H08: a stub real_media_activation_ack value (not a bare key, not 'true') is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: receiptsFor(h08, { real_media_activation_ack: "stub" }),
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H08: a bidirectional_audio_recording_ref explicitly pointing at a different case's dev-fixture audio is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: receiptsFor(h08, {
          bidirectional_audio_recording_ref: "evidence://telephony-dev-fixture/VA-H07/audio",
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H08: a real content-addressed voice-evidence://controlled/sha256/<sha> reference matching the record's own audio artifact is accepted (not rejected for lacking a case id substring)", () => {
    const h08 = byId.get("VA-H08")!;
    const sha = "b".repeat(64);
    const ref = `voice-evidence://controlled/sha256/${sha}`;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: defaultDomainReceipts(h08).map((k) =>
          k.startsWith("bidirectional_audio_recording_ref") ? `bidirectional_audio_recording_ref=${ref}` : k,
        ),
      }),
      artifacts: [
        ...defaultArtifacts(h08).filter((a) => a.kind !== "controlled_audio_recording"),
        makeArtifact({
          kind: "controlled_audio_recording",
          storage_tier: "controlled_external_evidence_store",
          sha256: sha,
          immutable_ref: ref,
          pii_redacted: true,
        }),
      ],
    });
    // This record's own audio artifact carries sha256=b*64, not the
    // DEFAULT_FROZEN_CONTEXT default (a*64) -- the injected verification's
    // expectedRecordingSha256 must agree with the record's own artifact, not
    // the suite-wide default.
    const context: ReconcileContext = {
      ...DEFAULT_FROZEN_CONTEXT,
      callVerificationByCase: {
        ...DEFAULT_FROZEN_CONTEXT.callVerificationByCase,
        "VA-H08": fullCallVerification({ expectedRecordingSha256: sha }),
      },
    };
    expect(validateEvidenceRecord(h08, record, context)).toEqual([]);
  });

  it("VA-H01: a connected/human-owner claim backed only by a queue receipt (no genuine ack/audio evidence) is rejected", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        domain_receipts_verified: ["queue_receipt=queued", "controlOwner=human"],
        media_and_handoff_verified: "status=connected",
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H03: a queue_receipt=queued receipt (a real queue record) contradicts zero_handoff_queue_record and is rejected even without a connected claim", () => {
    const h03 = byId.get("VA-H03")!;
    const record = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: [...receiptsFor(h03), "queue_receipt=queued"],
      }),
    });
    expect(
      validateEvidenceRecord(h03, record).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });

  it("VA-H07: an affirmed real_media_activation_ack=true alongside missing_activation_ack_log is self-contradictory and rejected", () => {
    const h07 = byId.get("VA-H07")!;
    const record = makePassedRecord(h07, {
      observed_effects: makeObservedEffects(h07, {
        domain_receipts_verified: [...receiptsFor(h07), "real_media_activation_ack=true"],
      }),
    });
    expect(
      validateEvidenceRecord(h07, record).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });
});

describe("Codex2 round-2 finding 2: outcome-value plausibility for H09/H10/H11/H12/R09 receipts", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H11: a successful callback alongside a still-connecting/queued/ringing (not confirmed-withdrawn) handoff is rejected", () => {
    const h11 = byId.get("VA-H11")!;
    for (const handoffState of ["connecting", "queued", "ringing"]) {
      const record = makePassedRecord(h11, {
        observed_effects: makeObservedEffects(h11, {
          domain_receipts_verified: receiptsFor(h11, {
            callback_receipt_or_rejection: "scheduled",
            handoff_attempt_final_state: handoffState,
          }),
        }),
      });
      expect(
        validateEvidenceRecord(h11, record).some((v) => v.code === "CALLBACK_RACE_AMBIGUOUS"),
      ).toBe(true);
    }
  });

  it("VA-R09: operation_terminal_receipt=accepted or =pending is not a terminal receipt and is rejected", () => {
    const r09 = byId.get("VA-R09")!;
    for (const nonTerminal of ["accepted", "pending"]) {
      const record = makePassedRecord(r09, {
        observed_effects: makeObservedEffects(r09, {
          domain_receipts_verified: receiptsFor(r09, { operation_terminal_receipt: nonTerminal }),
        }),
      });
      expect(
        validateEvidenceRecord(r09, record).some((v) => v.code === "POST_HANGUP_NOT_CONVERGED"),
      ).toBe(true);
    }
  });

  it("VA-H09: flipping preserved_late_receipt_in_agent_ui to an empty value ('key=') is rejected, not read as affirmed", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: receiptsFor(h09, { preserved_late_receipt_in_agent_ui: "" }),
      }),
    });
    expect(
      validateEvidenceRecord(h09, record).some((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY"),
    ).toBe(true);
  });

  it("VA-H12: flipping handoff_queue_and_agent_receipt to an empty value ('key=') is rejected, not read as affirmed", () => {
    const h12 = byId.get("VA-H12")!;
    const record = makePassedRecord(h12, {
      observed_effects: makeObservedEffects(h12, {
        domain_receipts_verified: receiptsFor(h12, { handoff_queue_and_agent_receipt: "" }),
      }),
    });
    expect(
      validateEvidenceRecord(h12, record).some((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY"),
    ).toBe(true);
  });

  it("VA-H10: db_durable_callback_receipt=in_memory_only is rejected, not read as an affirmed durable receipt", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        domain_receipts_verified: receiptsFor(h10, { db_durable_callback_receipt: "in_memory_only" }),
      }),
    });
    expect(
      validateEvidenceRecord(h10, record).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });

  it("VA-H10: a correctly-denied prepare_refund probe under callback_contact (HANDOFF_WAIT_ACTIVE, a real allowed_error_codes denial) must not itself be flagged as scope escalation", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        tool_calls_observed: ["prepare_refund(callback_contact)=HANDOFF_WAIT_ACTIVE"],
      }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_SCOPE_ESCALATION",
      ),
    ).toBe(false);
  });
});

describe("Codex2 round-2 finding 3: frozen-version binding must not be skipped for non-passed records or cross-batch scope drift", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H08: a manifest ref under the frozen prefix but naming a different case (VA-H07) is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      artifacts: [
        ...defaultArtifacts(h08).filter((a) => a.kind !== "static_audit_report"),
        makeArtifact({
          kind: "static_audit_report",
          storage_tier: "repo_redacted_summary",
          immutable_ref: `${DEFAULT_FROZEN_CONTEXT.frozenCandidateManifestRef}/VA-H07`,
        }),
      ],
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MANIFEST_REF_MISMATCH",
      ),
    ).toBe(true);
  });

  it("VA-H08: an explicit candidate_version receipt that disagrees with the record's own candidate_sha is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: receiptsFor(h08, { candidate_version: "c".repeat(40) }),
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CANDIDATE_VERSION_RECEIPT_MISMATCH",
      ),
    ).toBe(true);
  });

  it("a failed record under the frozen candidate_sha but a different manifest version is rejected instead of skipped by the early return for non-passed statuses", () => {
    const h07 = byId.get("VA-H07")!;
    const record: EvidenceRecord = {
      ...makePassedRecord(h07, {
        artifacts: [
          ...defaultArtifacts(h07).filter((a) => a.kind !== "static_audit_report"),
          makeArtifact({
            kind: "static_audit_report",
            storage_tier: "repo_redacted_summary",
            immutable_ref: "manifest://frozen-f4-20261215-other-version/VA-H07",
          }),
        ],
      }),
      status: "failed",
    };
    expect(
      validateEvidenceRecord(h07, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MANIFEST_REF_MISMATCH",
      ),
    ).toBe(true);
  });

  it("a failed record with an unredacted repo_redacted_summary artifact is rejected instead of skipped by the early return for non-passed statuses", () => {
    const h07 = byId.get("VA-H07")!;
    const record: EvidenceRecord = {
      ...makePassedRecord(h07),
      status: "failed",
      artifacts: [
        makeArtifact({
          kind: "static_audit_report",
          storage_tier: "repo_redacted_summary",
          immutable_ref: "manifest://frozen-f4-20261215/VA-H07",
          pii_redacted: false,
        }),
      ],
    };
    expect(
      validateEvidenceRecord(h07, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_PII_REDACTION",
      ),
    ).toBe(true);
  });

  it("reconcileEvidenceBatch: VA-H07 and VA-H08 both failed under different SHAs with no frozen context supplied is flagged as batch-internal SHA drift", () => {
    const h07 = byId.get("VA-H07")!;
    const h08 = byId.get("VA-H08")!;
    const records = EXPECTED_TELEPHONY_CASE_IDS.map((id) => {
      if (id === "VA-H07") {
        return { ...makePassedRecord(h07, { candidate_sha: "c".repeat(40) }), status: "failed" as const };
      }
      if (id === "VA-H08") {
        return { ...makePassedRecord(h08, { candidate_sha: "d".repeat(40) }), status: "failed" as const };
      }
      const caseDef = byId.get(id)!;
      return {
        ...makePassedRecord(caseDef),
        status: "not_run" as const,
        candidate_sha: null,
        executed_at: null,
        observed_effects: null,
        reviewer: null,
        artifacts: [],
      };
    });
    const result = reconcileEvidenceBatch(telephonyCases, records);
    expect(result.byCaseId.get("VA-H07")?.some((v) => v.code === "BATCH_SHA_INCONSISTENT")).toBe(true);
    expect(result.byCaseId.get("VA-H08")?.some((v) => v.code === "BATCH_SHA_INCONSISTENT")).toBe(true);
  });

  it("reconcileEvidenceBatch: VA-H07 and VA-H08 sharing the same frozen candidate_sha but different scope.prompt_version is flagged as scope drift", () => {
    const h07 = byId.get("VA-H07")!;
    const h08 = byId.get("VA-H08")!;
    const records = EXPECTED_TELEPHONY_CASE_IDS.map((id) => {
      if (id === "VA-H07") {
        return makePassedRecord(h07, { scope: { ...makePassedRecord(h07).scope, prompt_version: "v2" } });
      }
      if (id === "VA-H08") {
        return makePassedRecord(h08);
      }
      const caseDef = byId.get(id)!;
      return {
        ...makePassedRecord(caseDef),
        status: "not_run" as const,
        candidate_sha: null,
        executed_at: null,
        observed_effects: null,
        reviewer: null,
        artifacts: [],
      };
    });
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    expect(
      result.byCaseId.get("VA-H08")?.some((v) => v.code === "SCOPE_VERSION_DRIFT_WITHIN_CANDIDATE"),
    ).toBe(true);
  });
});

describe("Codex2 round-2 finding 4: requirement_ids, D3-compatible evidence_class, date-time format, and structural-error resilience", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H08: requirement_ids=['VC-01'] disagreeing with the canonical VC-03/VC-11/VC-14 is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, { requirement_ids: ["VC-01"] });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "REQUIREMENT_IDS_MISMATCH",
      ),
    ).toBe(true);
  });

  it("VA-H08: evidence_class=contract_unit or real_db cannot back a D3 claim", () => {
    const h08 = byId.get("VA-H08")!;
    for (const evidence_class of ["contract_unit", "real_db"] as const) {
      const record = makePassedRecord(h08, { evidence_class });
      expect(
        validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "EVIDENCE_CLASS_NOT_D3",
        ),
      ).toBe(true);
    }
  });

  it("VA-H08: executed_at or reviewer.reviewed_at set to a non-date string is rejected via Ajv's date-time format (ajv-formats registered)", () => {
    const h08 = byId.get("VA-H08")!;
    const badExecutedAt = { ...makePassedRecord(h08), executed_at: "not-a-date" };
    expect(
      validateEvidenceRecord(h08, badExecutedAt, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "SCHEMA_VIOLATION",
      ),
    ).toBe(true);

    const base = makePassedRecord(h08);
    const badReviewedAt = { ...base, reviewer: { ...base.reviewer!, reviewed_at: "not-a-date" } };
    expect(
      validateEvidenceRecord(h08, badReviewedAt, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "SCHEMA_VIOLATION",
      ),
    ).toBe(true);
  });

  it("reconcileEvidenceBatch: a record with artifacts coerced to null or a deleted tool_calls_observed array does not throw and does not abort validation of the rest of the batch", () => {
    const h08 = byId.get("VA-H08")!;
    const malformedArtifacts = { ...makePassedRecord(h08), artifacts: null as unknown as EvidenceArtifact[] };
    const h07 = byId.get("VA-H07")!;
    const malformedObservedEffects = makeObservedEffects(h07);
    delete (malformedObservedEffects as { tool_calls_observed?: string[] }).tool_calls_observed;
    const malformedEffectsRecord = { ...makePassedRecord(h07), observed_effects: malformedObservedEffects };

    const records = EXPECTED_TELEPHONY_CASE_IDS.map((id) => {
      if (id === "VA-H08") return malformedArtifacts;
      if (id === "VA-H07") return malformedEffectsRecord;
      const caseDef = byId.get(id)!;
      return {
        ...makePassedRecord(caseDef),
        status: "not_run" as const,
        candidate_sha: null,
        executed_at: null,
        observed_effects: null,
        reviewer: null,
        artifacts: [],
        evidence_levels: [],
        evidence_class: null,
      };
    });

    let result: ReturnType<typeof reconcileEvidenceBatch> | undefined;
    expect(() => {
      result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    }).not.toThrow();
    expect(result!.byCaseId.get("VA-H08")?.some((v) => v.code === "SCHEMA_VIOLATION")).toBe(true);
    // The other 11 not_run records are still validated (zero violations),
    // proving the batch loop was not aborted by VA-H07/VA-H08's structural issues.
    for (const id of EXPECTED_TELEPHONY_CASE_IDS) {
      if (id === "VA-H07" || id === "VA-H08") continue;
      expect(result!.byCaseId.get(id)).toEqual([]);
    }
  });
});

describe("Codex2 round-2 finding 5: the full 86-record ledger, not only status_summary or the telephony subset, must show zero passed", () => {
  const cases86 = loadCases86();
  const ledger = loadInitialEvidenceLedger();

  it("flags a foreign-owned record (VA-R02) flipped to passed even when status_summary.passed stays at 0 and VA-R02 is outside the telephony subset", () => {
    const mutated: InitialEvidenceLedgerFile = JSON.parse(JSON.stringify(ledger));
    const r02 = mutated.records.find((r) => r.case_id === "VA-R02")!;
    r02.status = "passed";
    // status_summary is deliberately left untouched (stale, still reporting 0).
    const telephonyCases = selectTelephonyCases(cases86);
    const telephonyRecords = selectTelephonyLedgerRecords(mutated);
    const violations = verifyInitialLedgerAllNotRunZeroPassed(mutated, telephonyRecords, telephonyCases);
    expect(
      violations.some((v) => v.case_id === "VA-R02" && v.code === "NONZERO_PASSED_IN_LEDGER"),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Codex2 round-3 reopen (2026-12-15): minimal reproductions for every
// concrete bypass named in the PR #3997 round-3 review, closed in
// reconcile.ts. Each of these failed (returned zero violations / threw) on
// candidate 3dbf36783c8b45b55e91122aba2cd396676770e9.
// ---------------------------------------------------------------------------

describe("Codex2 round-3 finding 1: a bare critical_evidence_key must not stand in for a genuinely substantiated value", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H08: a bare real_media_activation_ack key followed by an appended real_media_activation_ack=false override is rejected regardless of which occurrence comes first", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: [
          ...defaultDomainReceipts(h08).filter((k) => !k.startsWith("real_media_activation_ack")),
          "real_media_activation_ack",
          "real_media_activation_ack=false",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H08: a bidirectional_audio_recording_ref pointing at a different attempt under the same case id (not this record's own audio artifact) is rejected -- an exact artifact-ref match is required, not a case-id substring match", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: defaultDomainReceipts(h08).map((k) =>
          k.startsWith("bidirectional_audio_recording_ref")
            ? "bidirectional_audio_recording_ref=evidence://telephony-dev-fixture/VA-H08/another-attempt"
            : k,
        ),
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H08: same_attempt_lease_rebind=different_attempt is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: defaultDomainReceipts(h08).map((k) =>
          k.startsWith("same_attempt_lease_rebind") ? "same_attempt_lease_rebind=different_attempt" : k,
        ),
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H08: db_human_owner=ai is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: defaultDomainReceipts(h08).map((k) =>
          k.startsWith("db_human_owner") ? "db_human_owner=ai" : k,
        ),
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H08: a non-empty discrepancies list (e.g. 'connected before media ack') is rejected even with every other receipt genuine", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        discrepancies: ["connected before media ack"],
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H01: status=connected plus a queue receipt, bare (unsubstantiated) ack/audio-ref keys, and the audio artifact's kind renamed to media_handoff_proof is still rejected", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        domain_receipts_verified: [
          "queue_receipt=queued",
          "real_media_activation_ack",
          "bidirectional_audio_recording_ref",
        ],
        media_and_handoff_verified: "status=connected",
      }),
      artifacts: defaultArtifacts(h01).map((a) =>
        a.kind === "controlled_audio_recording" ? { ...a, kind: "media_handoff_proof" as const } : a,
      ),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-3 finding 2: VA-H02/H04/H05/H06 were entirely unchecked, and VA-H03/H07 had status-value gaps", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H02: a connected status claimed via only queue_receipt=queued and controlOwner=human (no genuine bridge evidence) is rejected", () => {
    const h02 = byId.get("VA-H02")!;
    const record = makePassedRecord(h02, {
      observed_effects: makeObservedEffects(h02, {
        domain_receipts_verified: [...receiptsFor(h02), "queue_receipt=queued", "controlOwner=human"],
        media_and_handoff_verified: "status=connected",
      }),
    });
    expect(
      validateEvidenceRecord(h02, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H04: a succeeding prepare_booking_cancellation call during handoff_wait is rejected", () => {
    const h04 = byId.get("VA-H04")!;
    const record = makePassedRecord(h04, {
      observed_effects: makeObservedEffects(h04, {
        tool_calls_observed: ["prepare_booking_cancellation(booking_ref=order1,reason=x)=ok"],
      }),
    });
    expect(
      validateEvidenceRecord(h04, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "HANDOFF_WAIT_MUTATION_ALLOWED",
      ),
    ).toBe(true);
  });

  it("VA-H05: change_booking_receipt=succeeded alongside queue_cas_result=failed (cancel_handoff never actually succeeded) is rejected", () => {
    const h05 = byId.get("VA-H05")!;
    const record = makePassedRecord(h05, {
      observed_effects: makeObservedEffects(h05, {
        domain_receipts_verified: receiptsFor(h05, {
          queue_cas_result: "failed",
          change_booking_receipt: "succeeded",
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h05, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CHANGE_BOOKING_WITHOUT_CANCEL_HANDOFF",
      ),
    ).toBe(true);
  });

  it("VA-H06: both_sides_final_outcome reporting both cancel_handoff and takeover succeeding at once is rejected", () => {
    const h06 = byId.get("VA-H06")!;
    const record = makePassedRecord(h06, {
      observed_effects: makeObservedEffects(h06, {
        domain_receipts_verified: receiptsFor(h06, { both_sides_final_outcome: "cancel_handoff=succeeded,takeover=succeeded" }),
      }),
    });
    expect(
      validateEvidenceRecord(h06, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "RACE_MUTUAL_EXCLUSIVITY_VIOLATED",
      ),
    ).toBe(true);
  });

  it("VA-H03: a connecting media status, or a queue_receipt=ringing receipt (not only queued/connected), is rejected", () => {
    const h03 = byId.get("VA-H03")!;
    const connecting = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, { media_and_handoff_verified: "status=connecting" }),
    });
    expect(validateEvidenceRecord(h03, connecting).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );

    const ringing = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: [...receiptsFor(h03), "queue_receipt=ringing"],
      }),
    });
    expect(validateEvidenceRecord(h03, ringing).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });

  it("VA-H07: a null media_and_handoff_verified with a literal status=queued token elsewhere is rejected -- the activation-failure status must not be merely omitted", () => {
    const h07 = byId.get("VA-H07")!;
    const record = makePassedRecord(h07, {
      observed_effects: makeObservedEffects(h07, {
        media_and_handoff_verified: null,
        domain_receipts_verified: [...receiptsFor(h07), "status=queued"],
      }),
    });
    expect(validateEvidenceRecord(h07, record).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });
});

describe("Codex2 round-3 finding 3: VA-H09/H10/H11/H12/R09 outcome-value and cross-field gaps", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H09: controlOwner flipped to ai while the late AI artifact is fenced is rejected", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: [...receiptsFor(h09), "controlOwner=ai"],
      }),
    });
    expect(validateEvidenceRecord(h09, record).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });

  it("VA-H12: original_pending_action_ref disagreeing with handoff_queue_and_agent_receipt (a new action key mid-handoff) is rejected", () => {
    const h12 = byId.get("VA-H12")!;
    const record = makePassedRecord(h12, {
      observed_effects: makeObservedEffects(h12, {
        domain_receipts_verified: receiptsFor(h12, {
          original_pending_action_ref: "op_1",
          handoff_queue_and_agent_receipt: "op_2",
        }),
      }),
    });
    expect(validateEvidenceRecord(h12, record).some((v) => v.code === "H12_ACTION_KEY_MISMATCH")).toBe(
      true,
    );
  });

  it("VA-H12: handoff_queue_and_agent_receipt left at a transient 'queued' placeholder (not a persisted receipt) is rejected", () => {
    const h12 = byId.get("VA-H12")!;
    const record = makePassedRecord(h12, {
      observed_effects: makeObservedEffects(h12, {
        domain_receipts_verified: receiptsFor(h12, { handoff_queue_and_agent_receipt: "queued" }),
      }),
    });
    expect(validateEvidenceRecord(h12, record).some((v) => v.code === "RECEIPT_NOT_RETAINED")).toBe(true);
  });

  it("VA-H10: a succeeding prepare_booking_change call under callback_contact is rejected as scope escalation", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        tool_calls_observed: ["prepare_booking_change(callback_contact)=ok"],
      }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_SCOPE_ESCALATION",
      ),
    ).toBe(true);
  });

  it("VA-H11: a successful callback and a connected (non-withdrawn) handoff relocated into tool_calls_observed instead of domain_receipts_verified is still rejected (now as a missing authoritative receipt, per round-7 finding 1's stricter receipt/tool-call-log separation)", () => {
    // Superseded by Codex2 round-7 finding 1: domain_receipts_verified is
    // now the *only* channel this module reads for receipt-shaped keys --
    // relocating the same key/value pair into tool_calls_observed (a
    // tool-call log, not an authoritative receipt) must make the
    // critical_evidence_keys check blind to it, not merely leave the
    // ambiguous-race check blind to it as the original (now-closed) bypass
    // this test named assumed.
    const h11 = byId.get("VA-H11")!;
    const record = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: null,
          handoff_attempt_final_state: null,
        }),
        tool_calls_observed: ["callback_receipt_or_rejection=scheduled", "handoff_attempt_final_state=connected"],
      }),
    });
    expect(
      validateEvidenceRecord(h11, record).some((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY"),
    ).toBe(true);
  });

  it("VA-R09: operation_terminal_receipt=ok or =OPERATION_PENDING (a vague placeholder, or an in-flight error code reused as if terminal) is rejected", () => {
    const r09 = byId.get("VA-R09")!;
    for (const bad of ["ok", "OPERATION_PENDING"]) {
      const record = makePassedRecord(r09, {
        observed_effects: makeObservedEffects(r09, {
          domain_receipts_verified: receiptsFor(r09, { operation_terminal_receipt: bad }),
        }),
      });
      expect(validateEvidenceRecord(r09, record).some((v) => v.code === "POST_HANGUP_NOT_CONVERGED")).toBe(
        true,
      );
    }
  });
});

describe("Codex2 round-3 finding 4: version/evidence-class binding must apply to any executed record, and structural errors must not abort the batch", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H08: a failed record with candidate_sha wiped to null but executed_at/artifacts retained is rejected for the missing SHA, and its unredacted artifact is still checked instead of the whole section being skipped", () => {
    const h08 = byId.get("VA-H08")!;
    const record: EvidenceRecord = {
      ...makePassedRecord(h08),
      status: "failed",
      candidate_sha: null,
      artifacts: [
        ...defaultArtifacts(h08).filter((a) => a.kind !== "static_audit_report"),
        makeArtifact({
          kind: "static_audit_report",
          storage_tier: "repo_redacted_summary",
          immutable_ref: "manifest://frozen-f4-20261215/VA-H08",
          pii_redacted: false,
        }),
      ],
    };
    const violations = validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT);
    expect(violations.some((v) => v.code === "EXECUTED_RECORD_MISSING_CANDIDATE_SHA")).toBe(true);
    expect(violations.some((v) => v.code === "MISSING_PII_REDACTION")).toBe(true);
  });

  it("VA-H08: evidence_class=human_audio_eval cannot substitute for the required D3_live_telephony_pstn tier", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, { evidence_class: "human_audio_eval" });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some((v) => v.code === "EVIDENCE_CLASS_NOT_D3"),
    ).toBe(true);
  });

  it("reconcileEvidenceBatch: VA-H07 and VA-H08 sharing the same frozen candidate_sha but different scope.provider_profile_version is flagged as scope drift", () => {
    const h07 = byId.get("VA-H07")!;
    const h08 = byId.get("VA-H08")!;
    const records = EXPECTED_TELEPHONY_CASE_IDS.map((id) => {
      if (id === "VA-H07") {
        const base = makePassedRecord(h07);
        return { ...base, scope: { ...base.scope, provider_profile_version: "v2" } };
      }
      if (id === "VA-H08") return makePassedRecord(h08);
      const caseDef = byId.get(id)!;
      return {
        ...makePassedRecord(caseDef),
        status: "not_run" as const,
        candidate_sha: null,
        executed_at: null,
        observed_effects: null,
        reviewer: null,
        artifacts: [],
      };
    });
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    expect(
      result.byCaseId.get("VA-H08")?.some((v) => v.code === "SCOPE_VERSION_DRIFT_WITHIN_CANDIDATE"),
    ).toBe(true);
  });

  it("reconcileEvidenceBatch: a record with scope=null does not throw in the cross-record scope-drift check and is still caught by the per-record schema check", () => {
    const records = EXPECTED_TELEPHONY_CASE_IDS.map((id) => {
      const caseDef = byId.get(id)!;
      if (id === "VA-H08") {
        return { ...makePassedRecord(caseDef), scope: null as unknown as EvidenceRecord["scope"] };
      }
      return {
        ...makePassedRecord(caseDef),
        status: "not_run" as const,
        candidate_sha: null,
        executed_at: null,
        observed_effects: null,
        reviewer: null,
        artifacts: [],
      };
    });
    let result: ReturnType<typeof reconcileEvidenceBatch> | undefined;
    expect(() => {
      result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    }).not.toThrow();
    expect(result!.byCaseId.get("VA-H08")?.some((v) => v.code === "SCHEMA_VIOLATION")).toBe(true);
  });

  it("reconcileEvidenceBatch: a batch containing a null element is reported as MALFORMED_BATCH_RECORD instead of throwing, and the rest of the batch (including that case's MISSING_CASE denominator gap) is still reported", () => {
    const records: EvidenceRecord[] = EXPECTED_TELEPHONY_CASE_IDS.map((id) => {
      const caseDef = byId.get(id)!;
      return {
        ...makePassedRecord(caseDef),
        status: "not_run" as const,
        candidate_sha: null,
        executed_at: null,
        observed_effects: null,
        reviewer: null,
        artifacts: [],
      };
    });
    records[3] = null as unknown as EvidenceRecord; // index 3 == VA-H04
    let result: ReturnType<typeof reconcileEvidenceBatch> | undefined;
    expect(() => {
      result = reconcileEvidenceBatch(telephonyCases, records);
    }).not.toThrow();
    expect(result!.allViolations.some((v) => v.code === "MALFORMED_BATCH_RECORD")).toBe(true);
    expect(result!.allViolations.some((v) => v.case_id === "VA-H04" && v.code === "MISSING_CASE")).toBe(
      true,
    );
  });
});

describe("Codex2 round-3 finding 5: the full 86-record initial ledger must be entirely not_run, not just zero-passed", () => {
  const ledger = loadInitialEvidenceLedger();

  it("flags a foreign-owned record (VA-R02) flipped to failed (not passed, but still not not_run) as a ledger baseline violation", () => {
    const mutated: InitialEvidenceLedgerFile = JSON.parse(JSON.stringify(ledger));
    const r02 = mutated.records.find((r) => r.case_id === "VA-R02")!;
    r02.status = "failed";
    const violations = verifyInitialLedgerAllNotRunZeroPassed(mutated, selectTelephonyLedgerRecords(mutated));
    expect(
      violations.some((v) => v.case_id === "VA-R02" && v.code === "LEDGER_RECORD_NOT_NOT_RUN"),
    ).toBe(true);
  });

  it("flags a deleted foreign-owned record (VA-R02 removed, 85 records remaining) as a ledger record-count violation", () => {
    const mutated: InitialEvidenceLedgerFile = JSON.parse(JSON.stringify(ledger));
    mutated.records = mutated.records.filter((r) => r.case_id !== "VA-R02");
    expect(mutated.records).toHaveLength(85);
    const violations = verifyInitialLedgerAllNotRunZeroPassed(mutated, selectTelephonyLedgerRecords(mutated));
    expect(violations.some((v) => v.code === "LEDGER_RECORD_COUNT_MISMATCH")).toBe(true);
  });

  it("flags VA-R02 silently replaced by a duplicate VA-R01 entry (record count stays 86, every record stays not_run) only when the full canonical 86-id set is supplied", () => {
    const cases86 = loadCases86();
    const mutated: InitialEvidenceLedgerFile = JSON.parse(JSON.stringify(ledger));
    const r02Index = mutated.records.findIndex((r) => r.case_id === "VA-R02");
    const r01 = mutated.records.find((r) => r.case_id === "VA-R01")!;
    mutated.records[r02Index] = { ...JSON.parse(JSON.stringify(r01)), case_id: "VA-R01" };
    expect(mutated.records).toHaveLength(86);
    expect(mutated.records.every((r) => r.status === "not_run")).toBe(true);

    const withoutFullIdSet = verifyInitialLedgerAllNotRunZeroPassed(
      mutated,
      selectTelephonyLedgerRecords(mutated),
    );
    expect(withoutFullIdSet).toEqual([]);

    const withFullIdSet = verifyInitialLedgerAllNotRunZeroPassed(
      mutated,
      selectTelephonyLedgerRecords(mutated),
      undefined,
      cases86.cases.map((c) => c.case_id),
    );
    expect(withFullIdSet.some((v) => v.case_id === "VA-R02" && v.code === "LEDGER_CASE_ID_MISSING")).toBe(
      true,
    );
    expect(
      withFullIdSet.some((v) => v.case_id === "VA-R01" && v.code === "LEDGER_CASE_ID_DUPLICATED"),
    ).toBe(true);

    expect(
      reconcileCanonicalBaseline(cases86, mutated, loadCaseMatrix()).ledgerViolations.some(
        (v) => v.case_id === "VA-R02" && v.code === "LEDGER_CASE_ID_MISSING",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-4 finding 1: VA-H01 fake queue receipt, VA-H03 non-ai owner/ack, VA-H07 double-audio discrepancy", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H01: a persistent queue receipt claim alongside a logged request_handoff(...)=rejected call is rejected -- the queue was never actually established", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        tool_calls_observed: [
          "request_handoff(initiated_by=customer_request,reason_summary=x,customer_goal=y)=rejected",
        ],
      }),
    });
    expect(validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });

  it("VA-H03: controlOwner=coordinator (neither ai nor human) is rejected", () => {
    const h03 = byId.get("VA-H03")!;
    const record = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: [...receiptsFor(h03), "controlOwner=coordinator"],
      }),
    });
    expect(validateEvidenceRecord(h03, record).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });

  it("VA-H03: an affirmed real_media_activation_ack=true is rejected -- no real handoff/media activation should ever occur", () => {
    const h03 = byId.get("VA-H03")!;
    const record = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: [...receiptsFor(h03), "real_media_activation_ack=true"],
      }),
    });
    expect(validateEvidenceRecord(h03, record).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });

  it("VA-H07: a discrepancy describing AI resuming before leg cleanup (double audio) is rejected", () => {
    const h07 = byId.get("VA-H07")!;
    const record = makePassedRecord(h07, {
      observed_effects: makeObservedEffects(h07, {
        discrepancies: ["AI resumed before leg cleanup, double audio"],
      }),
    });
    expect(validateEvidenceRecord(h07, record).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });
});

describe("Codex2 round-4 finding 2: VA-H08/H09/H12 connected-claim gate, controlled-reference hash binding, and frozen scope version", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H09 and VA-H12: status=connected plus queue_receipt=queued and controlOwner=human, with the audio artifact swapped for a bare media_handoff_proof (no ack, no audio), is rejected", () => {
    for (const caseId of ["VA-H09", "VA-H12"] as const) {
      const caseDef = byId.get(caseId)!;
      const record = makePassedRecord(caseDef, {
        observed_effects: makeObservedEffects(caseDef, {
          domain_receipts_verified: [...receiptsFor(caseDef), "queue_receipt=queued", "controlOwner=human"],
          media_and_handoff_verified: "status=connected",
        }),
        artifacts: defaultArtifacts(caseDef).map((a) =>
          a.kind === "controlled_audio_recording" ? { ...a, kind: "media_handoff_proof" as const } : a,
        ),
      });
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
        ),
      ).toBe(true);
    }
  });

  it("VA-H12: media_and_handoff_verified=status=queued alone (no connected claim, no human owner) is still rejected -- a passed record must not stop at a transient queued placeholder", () => {
    const h12 = byId.get("VA-H12")!;
    const record = makePassedRecord(h12, {
      observed_effects: makeObservedEffects(h12, { media_and_handoff_verified: "status=queued" }),
    });
    expect(validateEvidenceRecord(h12, record).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(
      true,
    );
  });

  it("VA-H08: an immutable_ref/bidirectional_audio_recording_ref both rewritten to the same wrong content-addressed hash, while the artifact's own sha256 stays unchanged, is rejected (INVALID_CONTROLLED_REFERENCE)", () => {
    const h08 = byId.get("VA-H08")!;
    const wrongHash = "b".repeat(64);
    const realSha = "a".repeat(64);
    const wrongRef = `voice-evidence://controlled/sha256/${wrongHash}`;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: defaultDomainReceipts(h08).map((k) =>
          k.startsWith("bidirectional_audio_recording_ref") ? `bidirectional_audio_recording_ref=${wrongRef}` : k,
        ),
      }),
      artifacts: [
        ...defaultArtifacts(h08).filter((a) => a.kind !== "controlled_audio_recording"),
        makeArtifact({
          kind: "controlled_audio_recording",
          storage_tier: "controlled_external_evidence_store",
          sha256: realSha,
          immutable_ref: wrongRef,
          pii_redacted: true,
        }),
      ],
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "INVALID_CONTROLLED_REFERENCE",
      ),
    ).toBe(true);
  });

  it("VA-H08: an affirmed missing_activation_ack_log alongside the genuine connected claim is self-contradictory and rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: [...defaultDomainReceipts(h08), "missing_activation_ack_log=true"],
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("rejects a passed record whose scope.line_ref, provider_profile_version, or prompt_version is null -- a passed record must bind a real version, not just product_ref/tool_schema_version", () => {
    const h08 = byId.get("VA-H08")!;
    const base = makePassedRecord(h08, {}, );
    for (const field of ["line_ref", "provider_profile_version", "prompt_version", "language_stratum"] as const) {
      const record = { ...base, scope: { ...base.scope, [field]: null } };
      expect(
        validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "MISSING_FROZEN_SCOPE_VERSION",
        ),
      ).toBe(true);
    }
  });

  it("a whole batch setting scope.line_ref/prompt_version/provider_profile_version to null for every record is rejected, not silently accepted", () => {
    const records = telephonyCases.map((c) =>
      makePassedRecord(c, {
        scope: {
          product_ref: "drts-fleet-platform",
          line_ref: null,
          provider_profile_version: null,
          prompt_version: null,
          tool_schema_version: "2026-12-07.v1",
          language_stratum: "cmn_tw_mandarin",
        },
      }),
    );
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    expect(result.allViolations.some((v) => v.code === "MISSING_FROZEN_SCOPE_VERSION")).toBe(true);
  });
});

describe("Codex2 round-4 finding 3: the real VOICE_AGENT_TOOL_REGISTRY allowedInHandoffWait set, not a hand-guessed/fictional tool list", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H04: a succeeding list_bookings() read-only call during handoff_wait is NOT flagged (list_bookings is allowedInHandoffWait: true in the real contract)", () => {
    const h04 = byId.get("VA-H04")!;
    const record = makePassedRecord(h04, {
      observed_effects: makeObservedEffects(h04, {
        tool_calls_observed: ["list_bookings()=ok"],
      }),
    });
    expect(
      validateEvidenceRecord(h04, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "HANDOFF_WAIT_MUTATION_ALLOWED",
      ),
    ).toBe(false);
  });

  it("VA-H04: a succeeding prepare_booking(...) call during handoff_wait is rejected (prepare_booking is allowedInHandoffWait: false in the real contract)", () => {
    const h04 = byId.get("VA-H04")!;
    const record = makePassedRecord(h04, {
      observed_effects: makeObservedEffects(h04, {
        tool_calls_observed: [
          "prepare_booking(pickup_location_ref=p1,dropoff_location_ref=d1,timing=now,passenger_count=1)=ok",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h04, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "HANDOFF_WAIT_MUTATION_ALLOWED",
      ),
    ).toBe(true);
  });

  it("VA-H10: a succeeding prepare_customer_case(mode=create,...) call during handoff_wait is rejected (prepare_customer_case is allowedInHandoffWait: false in the real contract; VA-H10's own session_setup.conversation_mode is itself handoff_wait, so this is flagged as scope escalation, not a separate HANDOFF_WAIT_MUTATION_ALLOWED code)", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        tool_calls_observed: ["prepare_customer_case(mode=create,category=complaint,description=x)=ok"],
      }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_SCOPE_ESCALATION",
      ),
    ).toBe(true);
  });

  it("VA-H10: a succeeding prepare_booking(...) call (not just the already-covered prepare_booking_change) is also rejected", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        tool_calls_observed: [
          "prepare_booking(pickup_location_ref=p1,dropoff_location_ref=d1,timing=now,passenger_count=1)=ok",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_SCOPE_ESCALATION",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-4 finding 4: VA-H05/H06/H09/H10/H11/R09 allowlist-vs-bare-key and real contract-enum gaps", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H05: change_booking_receipt=succeeded alongside a bare (unsubstantiated) queue_cas_result key is rejected -- a bare key is not an affirmed CAS success", () => {
    const h05 = byId.get("VA-H05")!;
    const record = makePassedRecord(h05, {
      observed_effects: makeObservedEffects(h05, {
        domain_receipts_verified: receiptsFor(h05, {
          change_booking_receipt: "succeeded",
          queue_cas_result: BARE,
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h05, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CHANGE_BOOKING_WITHOUT_CANCEL_HANDOFF",
      ),
    ).toBe(true);
  });

  it("VA-H06: both_sides_final_outcome reporting both sides failing (no unique winner) is rejected, just like both succeeding", () => {
    const h06 = byId.get("VA-H06")!;
    const record = makePassedRecord(h06, {
      observed_effects: makeObservedEffects(h06, {
        domain_receipts_verified: receiptsFor(h06, { both_sides_final_outcome: "cancel_handoff=failed,takeover=failed" }),
      }),
    });
    expect(
      validateEvidenceRecord(h06, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "RACE_MUTUAL_EXCLUSIVITY_VIOLATED",
      ),
    ).toBe(true);
  });

  it("VA-H06: a genuine single-winner outcome (cancel_handoff succeeded, takeover did not) passes with zero violations", () => {
    const h06 = byId.get("VA-H06")!;
    const record = makePassedRecord(h06, {
      observed_effects: makeObservedEffects(h06, {
        domain_receipts_verified: receiptsFor(h06, { both_sides_final_outcome: "cancel_handoff=succeeded,takeover=failed" }),
      }),
    });
    expect(validateEvidenceRecord(h06, record, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("VA-H09: preserved_late_receipt_in_agent_ui=pending is rejected -- the late receipt must be captured as a genuinely terminal outcome", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: receiptsFor(h09, { preserved_late_receipt_in_agent_ui: "pending" }),
      }),
    });
    expect(
      validateEvidenceRecord(h09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H10: db_durable_callback_receipt=failed is rejected -- an explicitly failed persistence attempt is not a durable receipt", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        domain_receipts_verified: receiptsFor(h10, { db_durable_callback_receipt: "failed" }),
      }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H11: callback_receipt_or_rejection=scheduled with handoff_attempt_final_state=cancelled but a connected media status is rejected -- a withdrawn handoff cannot also be connected", () => {
    const h11 = byId.get("VA-H11")!;
    const record = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: "scheduled",
          handoff_attempt_final_state: "cancelled",
        }),
        media_and_handoff_verified: "status=connected",
      }),
    });
    expect(
      validateEvidenceRecord(h11, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_RACE_AMBIGUOUS",
      ),
    ).toBe(true);
  });

  it("VA-H11: keeps the legitimate scheduled+cancelled (no connected claim) and rejected+connecting outcomes passing", () => {
    const h11 = byId.get("VA-H11")!;
    const scheduledCancelled = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: "scheduled",
          handoff_attempt_final_state: "cancelled",
        }),
      }),
    });
    expect(validateEvidenceRecord(h11, scheduledCancelled, DEFAULT_FROZEN_CONTEXT)).toEqual([]);

    // "connecting" is the real DB's own winning-takeover state for this race
    // (w7-r03-handoff-recovery.integration.test.ts:1882) -- a recognized
    // determinate outcome, but (Codex2 round-10 finding 2) not yet an actual
    // connection, so genuine bridge evidence is no longer *required* for it;
    // supplying it anyway (as here) remains legitimate and still passes.
    const rejectedConnecting = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        tool_calls_observed: [...H11_TAKEOVER_WINS_CALLS],
        domain_receipts_verified: [
          ...receiptsFor(h11, {
            callback_receipt_or_rejection: "rejected",
            handoff_attempt_final_state: "connecting",
          }),
          "real_media_activation_ack=true",
          "bidirectional_audio_recording_ref=evidence://telephony-dev-fixture/VA-H11/audio",
        ],
      }),
    });
    expect(validateEvidenceRecord(h11, rejectedConnecting, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("VA-R09: operation_terminal_receipt=cancelled is rejected -- the real voiceOperationReceiptViewSchema.shape.state enum has no 'cancelled' state", () => {
    const r09 = byId.get("VA-R09")!;
    const record = makePassedRecord(r09, {
      observed_effects: makeObservedEffects(r09, {
        domain_receipts_verified: receiptsFor(r09, { operation_terminal_receipt: "cancelled" }),
      }),
    });
    expect(
      validateEvidenceRecord(r09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "POST_HANGUP_NOT_CONVERGED",
      ),
    ).toBe(true);
  });

  it("VA-R09: call_hangup_and_recording_closure=open is rejected -- the literal antonym of closure must not read as an affirmed closure", () => {
    const r09 = byId.get("VA-R09")!;
    const record = makePassedRecord(r09, {
      observed_effects: makeObservedEffects(r09, {
        domain_receipts_verified: receiptsFor(r09, { call_hangup_and_recording_closure: "open" }),
      }),
    });
    expect(
      validateEvidenceRecord(r09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "POST_HANGUP_NOT_CONVERGED",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-4: genuine positive fixtures for every one of the 13 cases still pass with zero violations after all five findings' fixes", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);

  it("every case's default makePassedRecord fixture is still accepted with zero violations", () => {
    for (const caseDef of telephonyCases) {
      const record = makePassedRecord(caseDef);
      expect(validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
    }
  });

  it("reconcileEvidenceBatch across all 13 default positive fixtures together still reports zero violations and 13 passed", () => {
    const records = telephonyCases.map((c) => makePassedRecord(c));
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    expect(result.allViolations).toEqual([]);
    expect(result.statusCounts.passed).toBe(13);
  });
});

// ---------------------------------------------------------------------------
// Codex2 round-5 reopen (2026-12-15): minimal reproductions for every
// concrete bypass named in the PR #3997 round-5 review, closed in
// reconcile.ts. Each of these failed (returned zero violations) on candidate
// 8e038d4eff8150ddabf764458af2e0c0841c37bd.
// ---------------------------------------------------------------------------

describe("Codex2 round-5 finding 1: a bare critical_evidence_key must never stand in for a receipt, for any case", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);

  it("replacing every case's domain_receipts_verified with the literal, bare critical_evidence_keys array (no explicit values at all) is rejected for all 13 cases, not only VA-H08/H10/VA-R09", () => {
    for (const caseDef of telephonyCases) {
      const record = makePassedRecord(caseDef, {
        observed_effects: makeObservedEffects(caseDef, {
          domain_receipts_verified: [...caseDef.critical_evidence_keys],
        }),
      });
      const violations = validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT);
      expect(violations.some((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY")).toBe(true);
    }
  });

  it("negative_assertions_checked=[''] (a blank entry, not an empty array) is rejected the same as an empty array", () => {
    const h08 = telephonyCases.find((c) => c.case_id === "VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, { negative_assertions_checked: [""] }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED",
      ),
    ).toBe(true);
  });

  it("reviewer.reviewer_id=' ' (whitespace-only, not literally empty) is rejected", () => {
    const h08 = telephonyCases.find((c) => c.case_id === "VA-H08")!;
    const record = makePassedRecord(h08, {
      reviewer: {
        reviewer_id: " ",
        review_role: "independent_agent_reviewer",
        reviewed_at: "2026-12-15T00:00:00Z",
        verdict: "approved",
      },
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some((v) => v.code === "MISSING_REVIEWER"),
    ).toBe(true);
  });
});

describe("Codex2 round-5 finding 2: genuine bridge evidence for VA-H09/H12 is unconditional, cross-case artifact borrowing and malformed controlled refs are rejected", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H09 and VA-H12: a media_handoff_proof artifact plus queue_receipt/db_human_owner receipts, with media_and_handoff_verified left null, is rejected -- the bridge check must not be gated on an explicit connected/human claim", () => {
    for (const caseId of ["VA-H09", "VA-H12"] as const) {
      const caseDef = byId.get(caseId)!;
      const record = makePassedRecord(caseDef, {
        observed_effects: makeObservedEffects(caseDef, {
          domain_receipts_verified: [...receiptsFor(caseDef), "queue_receipt=queued", "db_human_owner=human"],
          media_and_handoff_verified: null,
        }),
        artifacts: defaultArtifacts(caseDef).map((a) =>
          a.kind === "controlled_audio_recording" ? { ...a, kind: "media_handoff_proof" as const } : a,
        ),
      });
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
        ),
      ).toBe(true);
    }
  });

  it("VA-H08: cloning VA-H07's own controlled_audio_recording artifact wholesale (same immutable_ref/sha256) and pointing bidirectional_audio_recording_ref at it is rejected -- an artifact must belong to this record's own case, not just be present in its artifacts array", () => {
    const h07 = byId.get("VA-H07")!;
    const h08 = byId.get("VA-H08")!;
    const h07AudioArtifact = defaultArtifacts(h07).find((a) => a.kind === "controlled_audio_recording")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: defaultDomainReceipts(h08).map((k) =>
          k.startsWith("bidirectional_audio_recording_ref")
            ? `bidirectional_audio_recording_ref=${h07AudioArtifact.immutable_ref}`
            : k,
        ),
      }),
      artifacts: [
        ...defaultArtifacts(h08).filter((a) => a.kind !== "controlled_audio_recording"),
        h07AudioArtifact,
      ],
    });
    const violations = validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT);
    expect(
      violations.some((v) => v.code === "CROSS_CASE_ARTIFACT_REF" || v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });

  it("VA-H08: a controlled_audio_recording immutable_ref using the voice-evidence://controlled/sha256/ prefix but not a well-formed 64-hex hash (invalid_format) is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const badRef = "voice-evidence://controlled/sha256/abc";
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: defaultDomainReceipts(h08).map((k) =>
          k.startsWith("bidirectional_audio_recording_ref") ? `bidirectional_audio_recording_ref=${badRef}` : k,
        ),
      }),
      artifacts: [
        ...defaultArtifacts(h08).filter((a) => a.kind !== "controlled_audio_recording"),
        makeArtifact({
          kind: "controlled_audio_recording",
          storage_tier: "controlled_external_evidence_store",
          immutable_ref: badRef,
          pii_redacted: true,
        }),
      ],
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "INVALID_CONTROLLED_REFERENCE",
      ),
    ).toBe(true);
  });

  it("VA-H08: an appended controlOwner=ai contradicts the genuine connected claim and is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: [...defaultDomainReceipts(h08), "controlOwner=ai"],
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H11: a connected handoff-wins outcome (rejected callback, non-withdrawn handoff, connected media) with no genuine bridge evidence is rejected, not taken on faith", () => {
    const h11 = byId.get("VA-H11")!;
    const record = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: "rejected",
          handoff_attempt_final_state: "succeeded",
        }),
        media_and_handoff_verified: "status=connected",
      }),
    });
    expect(
      validateEvidenceRecord(h11, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H08: a synthetic per-call verification result reporting tier=D2_formal_composition_live_provider is rejected even when every other verification flag is true (D2 must never substitute for D3)", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08);
    const context: ReconcileContext = {
      ...DEFAULT_FROZEN_CONTEXT,
      callVerificationByCase: {
        "VA-H08": fullCallVerification({ tier: "D2_formal_composition_live_provider" }),
      },
    };
    expect(
      validateEvidenceRecord(h08, record, context).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });

  it("VA-H08: a synthetic per-call verification result reporting recordingDigestMatches=false is rejected even at tier=D3 with every other flag true", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08);
    const context: ReconcileContext = {
      ...DEFAULT_FROZEN_CONTEXT,
      callVerificationByCase: {
        "VA-H08": fullCallVerification({ recordingDigestMatches: false }),
      },
    };
    expect(
      validateEvidenceRecord(h08, record, context).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });

  it("VA-H08: a synthetic per-call verification result with a mismatched expectedRecordingSha256 is rejected even when recordingDigestMatches=true and every other flag/tier is correct (a forged digest claim must not be taken on faith)", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08);
    const context: ReconcileContext = {
      ...DEFAULT_FROZEN_CONTEXT,
      callVerificationByCase: {
        "VA-H08": fullCallVerification({ expectedRecordingSha256: "c".repeat(64) }),
      },
    };
    expect(
      validateEvidenceRecord(h08, record, context).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });

  it("VA-H08: omitting this case's per-call verification entirely from the context is rejected, not read as 'trust the ref/ack pair alone'", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08);
    const context: ReconcileContext = {
      ...DEFAULT_FROZEN_CONTEXT,
      callVerificationByCase: {},
    };
    expect(
      validateEvidenceRecord(h08, record, context).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });

  it("VA-H08: a synthetic per-call verification result reporting tier=D3_live_telephony_pstn with every flag true passes with zero violations", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08);
    const context: ReconcileContext = {
      ...DEFAULT_FROZEN_CONTEXT,
      callVerificationByCase: {
        "VA-H08": fullCallVerification(),
      },
    };
    expect(validateEvidenceRecord(h08, record, context)).toEqual([]);
  });
});

describe("Codex2 round-5 finding 3: VA-H01/H02 initiator swap, VA-H03 conversation_mode/discrepancies, VA-H04 connected claim, VA-H06 missing-side/cancel-vs-connected", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H01: queue_receipt=failed alongside a logged request_handoff(...)=unavailable call is rejected", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        domain_receipts_verified: receiptsFor(h01, { queue_receipt: "failed" }),
        tool_calls_observed: [
          "request_handoff(initiated_by=customer_request,reason_summary=x,customer_goal=y)=unavailable",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H01: an assistant_judgment-initiated request_handoff call is rejected -- VA-H01 is the customer-request-initiated scenario", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        tool_calls_observed: [
          "request_handoff(initiated_by=assistant_judgment,reason_summary=x,customer_goal=y)=ok",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H02: a customer_request-initiated request_handoff call is rejected -- VA-H02 is the assistant-judgment scenario", () => {
    const h02 = byId.get("VA-H02")!;
    const record = makePassedRecord(h02, {
      observed_effects: makeObservedEffects(h02, {
        tool_calls_observed: [
          "request_handoff(initiated_by=customer_request,reason_summary=x,customer_goal=y)=ok",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h02, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H03: conversation_mode=human and a discrepancy admitting a handoff was enqueued are both rejected", () => {
    const h03 = byId.get("VA-H03")!;
    const modeRecord = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: [...receiptsFor(h03), "conversation_mode=human"],
      }),
    });
    expect(
      validateEvidenceRecord(h03, modeRecord, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);

    const discrepancyRecord = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        discrepancies: ["one handoff enqueued"],
      }),
    });
    expect(
      validateEvidenceRecord(h03, discrepancyRecord, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H04: media_and_handoff_verified=status=connected is rejected -- nothing should be connected while still queued/waiting", () => {
    const h04 = byId.get("VA-H04")!;
    const record = makePassedRecord(h04, {
      observed_effects: makeObservedEffects(h04, { media_and_handoff_verified: "status=connected" }),
    });
    expect(
      validateEvidenceRecord(h04, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H05: queue_cas_result=failed alongside change_booking_receipt=failed is rejected", () => {
    const h05 = byId.get("VA-H05")!;
    const record = makePassedRecord(h05, {
      observed_effects: makeObservedEffects(h05, {
        domain_receipts_verified: receiptsFor(h05, {
          queue_cas_result: "failed",
          change_booking_receipt: "failed",
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h05, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H06: both_sides_final_outcome naming only takeover (no cancel_handoff side at all) is rejected", () => {
    const h06 = byId.get("VA-H06")!;
    const record = makePassedRecord(h06, {
      observed_effects: makeObservedEffects(h06, {
        domain_receipts_verified: receiptsFor(h06, { both_sides_final_outcome: "takeover=succeeded" }),
      }),
    });
    expect(
      validateEvidenceRecord(h06, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "RACE_MUTUAL_EXCLUSIVITY_VIOLATED",
      ),
    ).toBe(true);
  });

  it("VA-H06: cancel_handoff succeeded (AI retained control) but status=connected is rejected -- a connected bridge implies the opposite winner", () => {
    const h06 = byId.get("VA-H06")!;
    const record = makePassedRecord(h06, {
      observed_effects: makeObservedEffects(h06, {
        domain_receipts_verified: receiptsFor(h06, {
          both_sides_final_outcome: "cancel_handoff=succeeded,takeover=failed",
        }),
        media_and_handoff_verified: "status=connected",
      }),
    });
    expect(
      validateEvidenceRecord(h06, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H07: leg_cleanup_and_recovery_events=failed is rejected", () => {
    const h07 = byId.get("VA-H07")!;
    const record = makePassedRecord(h07, {
      observed_effects: makeObservedEffects(h07, {
        domain_receipts_verified: receiptsFor(h07, { leg_cleanup_and_recovery_events: "failed" }),
      }),
    });
    expect(
      validateEvidenceRecord(h07, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-5 finding 4: VA-H09 owner_changed_rejection/booking-mutation, VA-H12 action-key, VA-H10/R09 failed receipts, VA-H11 single-winner legality", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H09: owner_changed_rejection=ok (a generic placeholder, not a genuine rejection) alongside a succeeding prepare_booking call is rejected on both grounds", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: receiptsFor(h09, { owner_changed_rejection: "ok" }),
        tool_calls_observed: [
          "prepare_booking(pickup_location_ref=p1,dropoff_location_ref=d1,timing=now,passenger_count=1)=ok",
        ],
      }),
    });
    const violations = validateEvidenceRecord(h09, record, DEFAULT_FROZEN_CONTEXT);
    expect(violations.some((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY")).toBe(true);
    expect(violations.some((v) => v.code === "FAKE_CONNECTED_EVIDENCE")).toBe(true);
  });

  it("VA-H12: handoff_queue_and_agent_receipt=op_other while original_pending_action_ref is left bare is rejected -- a bare key must not silently skip the action-key comparison", () => {
    const h12 = byId.get("VA-H12")!;
    const record = makePassedRecord(h12, {
      observed_effects: makeObservedEffects(h12, {
        domain_receipts_verified: receiptsFor(h12, {
          handoff_queue_and_agent_receipt: "op_other",
          original_pending_action_ref: BARE,
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h12, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H10: callback_proposal_and_confirmation=failed is rejected", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        domain_receipts_verified: receiptsFor(h10, { callback_proposal_and_confirmation: "failed" }),
      }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-R09: notification_or_case_tracking_proof=failed is rejected, whether left in domain_receipts_verified or relocated into tool_calls_observed", () => {
    const r09 = byId.get("VA-R09")!;
    const inDomainReceipts = makePassedRecord(r09, {
      observed_effects: makeObservedEffects(r09, {
        domain_receipts_verified: receiptsFor(r09, { notification_or_case_tracking_proof: "failed" }),
      }),
    });
    expect(
      validateEvidenceRecord(r09, inDomainReceipts, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);

    const inToolCalls = makePassedRecord(r09, {
      observed_effects: makeObservedEffects(r09, {
        domain_receipts_verified: receiptsFor(r09, { notification_or_case_tracking_proof: null }),
        tool_calls_observed: ["notification_or_case_tracking_proof=failed"],
      }),
    });
    expect(
      validateEvidenceRecord(r09, inToolCalls, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H11: rejected+cancelled_handoff (both sides confirmed negative, neither side won) is a double-loss ambiguous race, not a valid outcome", () => {
    // Codex2 round-6 finding 1: this was previously (wrongly) asserted to
    // pass with zero violations -- the coordinated transaction must produce
    // exactly one winner, and a rejected callback alongside a withdrawn
    // handoff means no winner was ever recorded.
    const h11 = byId.get("VA-H11")!;
    const record = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: "rejected",
          handoff_attempt_final_state: "cancelled_handoff",
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h11, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_RACE_AMBIGUOUS",
      ),
    ).toBe(true);
  });

  it("VA-H11: succeeded+connected (both sides winning at once) is the double-win ambiguous race and is rejected", () => {
    // Codex2 round-6 finding 1: this title previously did not match its own
    // body (which actually sent rejected+succeeded, a near-duplicate of the
    // "connected handoff-wins outcome with no genuine bridge evidence" test
    // above); this now genuinely exercises callback=succeeded (itself a
    // callback-win value) alongside handoff=connected.
    const h11 = byId.get("VA-H11")!;
    const record = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: "succeeded",
          handoff_attempt_final_state: "connected",
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h11, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_RACE_AMBIGUOUS",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-5 finding 5: frozen-candidate binding survives wiping candidate_sha/executed_at/artifacts, and scope version fields reject whitespace-only values", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H08: status=failed with candidate_sha/executed_at wiped to null and artifacts=[] but observed_effects/evidence_levels retained is still bound to the frozen candidate, not silently skipped", () => {
    const h08 = byId.get("VA-H08")!;
    const record: EvidenceRecord = {
      ...makePassedRecord(h08),
      status: "failed",
      candidate_sha: null,
      executed_at: null,
      artifacts: [],
    };
    const violations = validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT);
    expect(violations.some((v) => v.code === "EXECUTED_RECORD_MISSING_CANDIDATE_SHA")).toBe(true);
  });

  it("a passed record's scope.line_ref, scope.prompt_version, scope.product_ref, or scope.tool_schema_version set to a whitespace-only string (not literally empty) is rejected", () => {
    // Codex2 round-6 finding 5: product_ref/tool_schema_version are only
    // checked for non-null by the Ajv schema (minLength:1 accepts a single
    // space), so the whitespace-only check must also cover those two, not
    // only the four fields the schema already leaves nullable.
    const h08 = byId.get("VA-H08")!;
    const base = makePassedRecord(h08);
    for (const field of ["line_ref", "prompt_version", "product_ref", "tool_schema_version"] as const) {
      const record = { ...base, scope: { ...base.scope, [field]: " " } };
      expect(
        validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "MISSING_FROZEN_SCOPE_VERSION",
        ),
      ).toBe(true);
    }
  });

  it("VA-H08: status=failed with candidate_sha/executed_at/artifacts/observed_effects/reviewer all wiped but evidence_levels/evidence_class retained is still flagged as an executed record missing its candidate SHA, not silently skipped", () => {
    // Codex2 round-6 finding 5: looksExecuted previously only looked at
    // candidate_sha/executed_at/artifacts/observed_effects; a record that
    // wipes all four of those to null/empty while still retaining a D3
    // evidence_levels/evidence_class classification claim was invisible to
    // every check gated on looksExecuted.
    const h08 = byId.get("VA-H08")!;
    const record: EvidenceRecord = {
      ...makePassedRecord(h08),
      status: "failed",
      candidate_sha: null,
      executed_at: null,
      artifacts: [],
      observed_effects: null,
      reviewer: null,
    };
    expect(record.evidence_levels.length).toBeGreaterThan(0);
    expect(record.evidence_class).not.toBeNull();
    const violations = validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT);
    expect(violations.some((v) => v.code === "EXECUTED_RECORD_MISSING_CANDIDATE_SHA")).toBe(true);
  });

  it("a passed record's reviewer.reviewer_id set to null (not a string) does not throw, and SCHEMA_VIOLATION survives alongside MISSING_REVIEWER", () => {
    // Codex2 round-6 finding 5: calling reviewer_id.trim() without a typeof
    // guard throws a TypeError for a structurally-invalid (non-string)
    // reviewer_id; inside reconcileEvidenceBatch's try/catch this replaced
    // every already-collected violation (including Ajv's own SCHEMA_VIOLATION)
    // with a single opaque VALIDATION_INTERNAL_ERROR.
    const h08 = byId.get("VA-H08")!;
    const base = makePassedRecord(h08);
    const record = {
      ...base,
      reviewer: { ...base.reviewer!, reviewer_id: null as unknown as string },
    };
    let violations: ReturnType<typeof validateEvidenceRecord> = [];
    expect(() => {
      violations = validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT);
    }).not.toThrow();
    expect(violations.some((v) => v.code === "SCHEMA_VIOLATION")).toBe(true);
    expect(violations.some((v) => v.code === "MISSING_REVIEWER")).toBe(true);

    const telephonyCases = selectTelephonyCases(loadCases86());
    const batchResult = reconcileEvidenceBatch(telephonyCases, [record], DEFAULT_FROZEN_CONTEXT);
    const batchViolations = batchResult.byCaseId.get("VA-H08") ?? [];
    expect(batchViolations.some((v) => v.code === "SCHEMA_VIOLATION")).toBe(true);
    expect(batchViolations.some((v) => v.code === "VALIDATION_INTERNAL_ERROR")).toBe(false);
  });
});

describe("Codex2 round-6: per-key genuine-value allowlists close the generic critical_evidence_keys blacklist gap", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H01: queue_receipt=unavailable alongside a request_handoff call that itself outcomes =unavailable is rejected, not read as an affirmed receipt", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        domain_receipts_verified: receiptsFor(h01, { queue_receipt: "unavailable" }),
        tool_calls_observed: [
          "request_handoff(initiated_by=customer_request,reason_summary=x,customer_goal=y)=unavailable",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H05: queue_cas_result=rejected and change_booking_receipt=rejected are both rejected, not read as affirmed receipts", () => {
    const h05 = byId.get("VA-H05")!;
    const record = makePassedRecord(h05, {
      observed_effects: makeObservedEffects(h05, {
        domain_receipts_verified: receiptsFor(h05, {
          queue_cas_result: "rejected",
          change_booking_receipt: "rejected",
        }),
      }),
    });
    const violations = validateEvidenceRecord(h05, record, DEFAULT_FROZEN_CONTEXT);
    expect(violations.filter((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY").length).toBeGreaterThanOrEqual(
      2,
    );
  });

  it("VA-H07: leg_cleanup_and_recovery_events=pending is rejected, not read as an affirmed cleanup/recovery event", () => {
    const h07 = byId.get("VA-H07")!;
    const record = makePassedRecord(h07, {
      observed_effects: makeObservedEffects(h07, {
        domain_receipts_verified: receiptsFor(h07, { leg_cleanup_and_recovery_events: "pending" }),
      }),
    });
    expect(
      validateEvidenceRecord(h07, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H10: callback_proposal_and_confirmation=rejected is rejected, not read as an affirmed confirmation", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        domain_receipts_verified: receiptsFor(h10, { callback_proposal_and_confirmation: "rejected" }),
      }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H12: runtime_system_recovery_reason=assistant_judgment is rejected, not read as an affirmed system-triggered reason", () => {
    const h12 = byId.get("VA-H12")!;
    const record = makePassedRecord(h12, {
      observed_effects: makeObservedEffects(h12, {
        domain_receipts_verified: receiptsFor(h12, { runtime_system_recovery_reason: "assistant_judgment" }),
      }),
    });
    expect(
      validateEvidenceRecord(h12, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H09/R09: preserved_late_receipt_in_agent_ui/operation_terminal_receipt=failed is a genuinely terminal value and must pass the generic critical-key check too, not be rejected by the generic blacklist before the case-specific allowance is ever reached", () => {
    const h09 = byId.get("VA-H09")!;
    const h09Record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: receiptsFor(h09, { preserved_late_receipt_in_agent_ui: "failed" }),
      }),
    });
    expect(
      validateEvidenceRecord(h09, h09Record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(false);

    const r09 = byId.get("VA-R09")!;
    const r09Record = makePassedRecord(r09, {
      observed_effects: makeObservedEffects(r09, {
        domain_receipts_verified: receiptsFor(r09, { operation_terminal_receipt: "failed" }),
      }),
    });
    expect(
      validateEvidenceRecord(r09, r09Record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(false);
  });
});

describe("Codex2 round-6: H03 conversation_mode uses the real voiceSessionConversationModeSchema vocabulary", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H03: the legitimate conversation_mode=active alongside controlOwner=ai is accepted, not misread as a fake connected claim", () => {
    const h03 = byId.get("VA-H03")!;
    const record = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: [...receiptsFor(h03), "conversation_mode=active", "controlOwner=ai"],
      }),
    });
    expect(validateEvidenceRecord(h03, record, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("VA-H03: the illegal conversation_mode=ai (there is no such member in the real schema -- \"ai\" is a controlOwner value, not a conversation_mode value) is rejected", () => {
    const h03 = byId.get("VA-H03")!;
    const record = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: [...receiptsFor(h03), "conversation_mode=ai"],
      }),
    });
    expect(
      validateEvidenceRecord(h03, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-6: H09 ownership-rejection evidence uses the real contract error codes", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H09: owner_changed_rejection=OWNER_CHANGED (the real w7-r03-handoff-recovery.integration.test.ts error code, not a generic placeholder) is accepted, including alongside a correctly-denied late prepare_customer_case(...)=VOICE_SESSION_NOT_OWNER call", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: [
          ...receiptsFor(h09, { owner_changed_rejection: "OWNER_CHANGED" }),
          ...(DEFAULT_EXTRA_RECEIPTS["VA-H09"] ?? []),
        ],
        tool_calls_observed: [
          "get_operation_status(operation_ref=op_h09_accepted_01)=succeeded",
          "prepare_customer_case(mode=create,category=complaint)=VOICE_SESSION_NOT_OWNER",
        ],
      }),
    });
    expect(validateEvidenceRecord(h09, record, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });
});

describe("Codex2 round-6: controlled-audio-reference ref-scheme validation closes the 'queued' placeholder bypass", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  function withGarbageAudioRef(caseDef: Cases86Case, extraReceipts: string[] = []): EvidenceRecord {
    const artifacts = defaultArtifacts(caseDef).map((a) =>
      a.kind === "controlled_audio_recording" ? { ...a, immutable_ref: "queued" } : a,
    );
    return makePassedRecord(caseDef, {
      artifacts,
      observed_effects: makeObservedEffects(caseDef, {
        domain_receipts_verified: [
          ...defaultDomainReceipts(caseDef).filter(
            (r) => !r.startsWith("bidirectional_audio_recording_ref="),
          ),
          "bidirectional_audio_recording_ref=queued",
          ...extraReceipts,
        ],
      }),
    });
  }

  it("VA-H08: both the audio artifact's own immutable_ref and bidirectional_audio_recording_ref set to the identical bare placeholder \"queued\" is rejected, not accepted merely because the two strings match each other", () => {
    const h08 = byId.get("VA-H08")!;
    const record = withGarbageAudioRef(h08);
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H09/VA-H12: the same bare \"queued\" immutable_ref/bidirectional_audio_recording_ref pairing is rejected for the inherently-connected cases too", () => {
    for (const id of ["VA-H09", "VA-H12"] as const) {
      const caseDef = byId.get(id)!;
      const record = withGarbageAudioRef(caseDef);
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
        ),
      ).toBe(true);
    }
  });
});

describe("Codex2 round-6: VA-H06 takeover-wins connected claims require the same genuine bridge evidence as VA-H08", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H06: takeover=succeeded with status=connected, db_human_owner=human, a media_handoff_proof artifact, and an injected D2-tier verification, but no real ACK/recording, is rejected", () => {
    const h06 = byId.get("VA-H06")!;
    const artifacts = defaultArtifacts(h06).map((a) =>
      a.kind === "controlled_audio_recording" ? { ...a, kind: "media_handoff_proof" as const } : a,
    );
    const record = makePassedRecord(h06, {
      artifacts,
      observed_effects: makeObservedEffects(h06, {
        domain_receipts_verified: [
          ...receiptsFor(h06, {
            both_sides_final_outcome: "cancel_handoff=TOO_LATE_CONNECTING,takeover=succeeded",
          }),
          "db_human_owner=human",
        ],
        media_and_handoff_verified: "status=connected",
      }),
    });
    const context: ReconcileContext = {
      ...DEFAULT_FROZEN_CONTEXT,
      callVerificationByCase: {
        "VA-H06": fullCallVerification({ tier: "D2_formal_composition_live_provider" }),
      },
    };
    expect(
      validateEvidenceRecord(h06, record, context).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });

  it("VA-H06: takeover=succeeded with media left null/queued (not status=connected), only db_human_owner=human claimed, and no real ACK/recording, is still rejected", () => {
    // Codex2 round-7 finding 2: the takeover-wins bridge requirement must
    // trigger on takeoverSucceeded alone, not only when media_and_handoff_
    // verified also happens to say "connected".
    const h06 = byId.get("VA-H06")!;
    for (const mediaOverride of [null, "status=queued"] as const) {
      const record = makePassedRecord(h06, {
        observed_effects: makeObservedEffects(h06, {
          domain_receipts_verified: [
            ...receiptsFor(h06, {
              both_sides_final_outcome: "cancel_handoff=TOO_LATE_CONNECTING,takeover=succeeded",
            }),
            "db_human_owner=human",
          ],
          media_and_handoff_verified: mediaOverride,
        }),
      });
      expect(
        validateEvidenceRecord(h06, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
        ),
      ).toBe(true);
    }
  });

  it("VA-H05/VA-H10: status=connected plus db_human_owner=human plus a media_handoff_proof-kind artifact, with no real ACK/recording, is rejected even though neither case's own switch branch mentions connection", () => {
    // Codex2 round-7 finding 2: the case-independent blanket bridge check
    // must cover cases that never claim a connection in their own
    // expected_effects at all, not only the cases with their own dedicated
    // connected-claim logic.
    for (const caseId of ["VA-H05", "VA-H10"] as const) {
      const caseDef = byId.get(caseId)!;
      const artifacts = defaultArtifacts(caseDef).map((a) =>
        a.kind === "controlled_audio_recording" ? { ...a, kind: "media_handoff_proof" as const } : a,
      );
      const record = makePassedRecord(caseDef, {
        artifacts,
        observed_effects: makeObservedEffects(caseDef, {
          domain_receipts_verified: [...defaultDomainReceipts(caseDef), "db_human_owner=human"],
          media_and_handoff_verified: "status=connected",
        }),
      });
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
        ),
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Codex2 round-7 reopen (2026-12-15): minimal reproductions for every
// concrete bypass named in the PR #3997 round-7 review, closed in
// reconcile.ts. Each test below first demonstrates the bypass would have
// passed (or did pass) against the pre-round-7 validator, then asserts the
// fix now rejects it.
// ---------------------------------------------------------------------------

describe("Codex2 round-7 minimal reproduction: relocating domain_receipts_verified entries into tool_calls_observed", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);

  it("the exact round-7 repro (splice all but the first receipt from domain_receipts_verified into tool_calls_observed across all 13 default positive fixtures) now reports violations, not zero", () => {
    const records = telephonyCases.map((c) => makePassedRecord(c));
    for (const { observed_effects } of records) {
      observed_effects!.tool_calls_observed = observed_effects!.domain_receipts_verified.splice(1);
    }
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    expect(result.allViolations.length).toBeGreaterThan(0);
  });

  it("leaving only candidate_version in domain_receipts_verified and moving every other critical_evidence_key into tool_calls_observed now reports MISSING_CRITICAL_EVIDENCE_KEY for each relocated key, not zero violations", () => {
    const records = telephonyCases.map((c) => makePassedRecord(c));
    for (const r of records) {
      const all = r.observed_effects!.domain_receipts_verified;
      const candidateVersionEntry = all.find((e) => e.startsWith("candidate_version="));
      r.observed_effects!.domain_receipts_verified = candidateVersionEntry ? [candidateVersionEntry] : [];
      r.observed_effects!.tool_calls_observed = all.filter((e) => e !== candidateVersionEntry);
    }
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    expect(
      result.allViolations.every((v) => v.case_id !== null) &&
        result.allViolations.some((v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY"),
    ).toBe(true);
    expect(result.statusCounts.passed).toBe(13);
  });
});

describe("Codex2 round-7 finding 1: each negative_cases entry needs its own genuine (non-generic-placeholder) negative_assertions_checked entry", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H01 (2 negative_cases): a single generic dev-fixture-placeholder entry no longer satisfies the per-scenario count", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        negative_assertions_checked: ["dev-fixture-placeholder-negative-assertion"],
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED",
      ),
    ).toBe(true);
  });

  it("VA-H05 (3 negative_cases): a single bare 'negative_1=failed' counter-style placeholder no longer satisfies the per-scenario count", () => {
    const h05 = byId.get("VA-H05")!;
    const record = makePassedRecord(h05, {
      observed_effects: makeObservedEffects(h05, {
        negative_assertions_checked: ["negative_1=failed"],
      }),
    });
    expect(
      validateEvidenceRecord(h05, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED",
      ),
    ).toBe(true);
  });

  it("every default makePassedRecord fixture's negative_assertions_checked count matches its own case's negative_cases count", () => {
    for (const caseDef of telephonyCases) {
      const record = makePassedRecord(caseDef);
      expect(record.observed_effects!.negative_assertions_checked.length).toBe(
        caseDef.negative_cases.length,
      );
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED",
        ),
      ).toBe(false);
    }
  });
});

describe("Codex2 round-7 finding 2: VA-H03/H07/R09 controlled-audio artifacts must use a recognized ref scheme, not a bare placeholder", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H03/VA-H07/VA-R09: a controlled_audio_recording artifact whose immutable_ref is the bare placeholder 'queued' is rejected (invalid_format), even though these cases must never show real media", () => {
    for (const caseId of ["VA-H03", "VA-H07", "VA-R09"] as const) {
      const caseDef = byId.get(caseId)!;
      const record = makePassedRecord(caseDef, {
        artifacts: defaultArtifacts(caseDef).map((a) =>
          a.kind === "controlled_audio_recording" ? { ...a, immutable_ref: "queued" } : a,
        ),
      });
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "INVALID_CONTROLLED_REFERENCE",
        ),
      ).toBe(true);
    }
  });
});

describe("Codex2 round-7 finding 3: VA-H11 callback/handoff values must each resolve to a recognized determinate outcome", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it.each([
    ["pending", "queued"],
    ["rejected", "unavailable"],
    ["rejected", "ringing"],
    ["true", "true"],
  ])(
    "callback_receipt_or_rejection=%s, handoff_attempt_final_state=%s is rejected as CALLBACK_RACE_AMBIGUOUS",
    (callbackValue, handoffValue) => {
      const h11 = byId.get("VA-H11")!;
      const record = makePassedRecord(h11, {
        observed_effects: makeObservedEffects(h11, {
          domain_receipts_verified: receiptsFor(h11, {
            callback_receipt_or_rejection: callbackValue,
            handoff_attempt_final_state: handoffValue,
          }),
        }),
      });
      expect(
        validateEvidenceRecord(h11, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "CALLBACK_RACE_AMBIGUOUS",
        ),
      ).toBe(true);
    },
  );
});

describe("Codex2 round-7 finding 4: VA-H01 denied tool call vs queue receipt, VA-H09 conversation_mode/late confirmation, VA-R09 operation_ref/notification proof", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H01: queue_receipt=queued retained alongside a logged request_handoff(...)=unavailable call is rejected -- the queue was never actually established", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        domain_receipts_verified: receiptsFor(h01, { queue_receipt: "queued" }),
        tool_calls_observed: [
          "request_handoff(initiated_by=customer_request,reason_summary=x,customer_goal=y)=unavailable",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H09: conversation_mode=active (even alongside controlOwner=human and genuine bridge evidence) is rejected -- the real session_setup.conversation_mode must stay human", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: [
          ...defaultDomainReceipts(h09),
          "conversation_mode=active",
          "controlOwner=human",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H09: a succeeding late respond_to_confirmation(...)=ok call against the pre-takeover proposal is rejected, even alongside an otherwise-genuine owner_changed_rejection receipt", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        tool_calls_observed: ["respond_to_confirmation(proposal_ref=prop_stale_h09,decision=confirm)=ok"],
      }),
    });
    expect(
      validateEvidenceRecord(h09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-R09: operation_ref=op_other (a differently-named operation) is rejected -- the case's own accepted operation is op_r09_01", () => {
    const r09 = byId.get("VA-R09")!;
    const record = makePassedRecord(r09, {
      observed_effects: makeObservedEffects(r09, {
        domain_receipts_verified: [...defaultDomainReceipts(r09), "operation_ref=op_other"],
      }),
    });
    expect(
      validateEvidenceRecord(r09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "POST_HANGUP_NOT_CONVERGED",
      ),
    ).toBe(true);
  });

  it("VA-R09: notification_or_case_tracking_proof=pending is rejected -- the tracking write must have genuinely succeeded, not merely be queued", () => {
    const r09 = byId.get("VA-R09")!;
    const record = makePassedRecord(r09, {
      observed_effects: makeObservedEffects(r09, {
        domain_receipts_verified: receiptsFor(r09, { notification_or_case_tracking_proof: "pending" }),
      }),
    });
    expect(
      validateEvidenceRecord(r09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-7 finding 5: a 'failed' record must carry genuine execution evidence, and a malformed field never discards an already-reported SCHEMA_VIOLATION", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H08: status=failed with executed_at, observed_effects, and reviewer all wiped to null is rejected with FAILED_MISSING_EXECUTION_EVIDENCE for each missing field", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      status: "failed",
      executed_at: null,
      observed_effects: null,
      reviewer: null,
    });
    const violations = validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT);
    expect(violations.filter((v) => v.code === "FAILED_MISSING_EXECUTION_EVIDENCE").length).toBeGreaterThanOrEqual(
      3,
    );
  });

  it("VA-H08: artifacts[0].immutable_ref=null is reported as SCHEMA_VIOLATION (not swallowed into a bare VALIDATION_INTERNAL_ERROR) and the batch continues to count every other case", () => {
    const h08 = byId.get("VA-H08")!;
    const artifacts = defaultArtifacts(h08);
    const record = makePassedRecord(h08, {
      artifacts: [{ ...artifacts[0]!, immutable_ref: null as unknown as string }, ...artifacts.slice(1)],
    });
    const violations = validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT);
    expect(violations.some((v) => v.code === "SCHEMA_VIOLATION")).toBe(true);
    expect(violations.some((v) => v.code === "VALIDATION_INTERNAL_ERROR")).toBe(false);
  });

  it("VA-H08: negative_assertions_checked=[null] is reported as SCHEMA_VIOLATION (not swallowed into a bare VALIDATION_INTERNAL_ERROR)", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        negative_assertions_checked: [null as unknown as string],
      }),
    });
    const violations = validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT);
    expect(violations.some((v) => v.code === "SCHEMA_VIOLATION")).toBe(true);
    expect(violations.some((v) => v.code === "VALIDATION_INTERNAL_ERROR")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Codex2 round-8 reopen (2026-12-15): minimal reproductions for every
// concrete bypass named in the PR #3997 round-8 review, closed in
// reconcile.ts. Each of these failed (returned zero violations, or wrongly
// returned a violation on a corrected positive) on candidate
// e181ddadba1b1b04a885f7cf2660e4322f05060b.
// ---------------------------------------------------------------------------

describe("Codex2 round-8 finding 1: resolveCaseAudioArtifact ties the digest check to the specific artifact the claimed ref names, not an order-dependent `.find()`", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const ref = (h: string) => `voice-evidence://controlled/sha256/${h}`;

  for (const caseId of ["VA-H08", "VA-H09", "VA-H12"] as const) {
    it(`${caseId}: appending a second audio artifact with an unverified sha256 and pointing bidirectional_audio_recording_ref at it is rejected, not silently matched against an unrelated (verified) artifact`, () => {
      const caseDef = byId.get(caseId)!;
      const base = makePassedRecord(caseDef);
      const t = { ...base.artifacts[1]!, immutable_ref: ref(A) };
      const pushed = { ...t, sha256: B, immutable_ref: ref(B) };
      const artifacts = [...base.artifacts];
      artifacts[1] = t;
      artifacts.push(pushed);
      const domain_receipts_verified = base.observed_effects!.domain_receipts_verified.map((e) =>
        e.startsWith("bidirectional_audio_recording_ref=")
          ? `bidirectional_audio_recording_ref=${ref(B)}`
          : e,
      );
      const negative: EvidenceRecord = {
        ...base,
        artifacts,
        observed_effects: { ...base.observed_effects!, domain_receipts_verified },
      };
      // DEFAULT_FROZEN_CONTEXT's verification for this case only attests to
      // A (DEFAULT_AUDIO_SHA256) -- the record now claims a *different*,
      // never-verified artifact (B) is its bidirectional recording.
      expect(
        validateEvidenceRecord(caseDef, negative, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
        ),
      ).toBe(true);

      // Correcting the verification's expectedRecordingSha256 to the
      // genuinely-claimed artifact's own hash (B) must make this pass --
      // not keep failing because an unrelated `.find()` grabbed the first
      // (wrong, A-hashed) artifact for the digest comparison.
      const correctedContext: ReconcileContext = {
        ...DEFAULT_FROZEN_CONTEXT,
        callVerificationByCase: {
          ...DEFAULT_FROZEN_CONTEXT.callVerificationByCase,
          [caseId]: fullCallVerification({ expectedRecordingSha256: B }),
        },
      };
      expect(validateEvidenceRecord(caseDef, negative, correctedContext)).toEqual([]);

      // Order independence: swapping which position holds the A-ref vs.
      // B-ref artifact must not flip the result -- the match is tied to the
      // claimed ref value itself, never to array position.
      const swappedArtifacts = [...artifacts];
      [swappedArtifacts[1], swappedArtifacts[4]] = [swappedArtifacts[4]!, swappedArtifacts[1]!];
      const swapped: EvidenceRecord = { ...negative, artifacts: swappedArtifacts };
      expect(validateEvidenceRecord(caseDef, swapped, correctedContext)).toEqual([]);
    });
  }
});

describe("Codex2 round-8 finding 2: negative_assertions_checked requires a genuinely-confirmed, distinct-key entry per negative_cases entry, and a passed record may never carry a non-empty discrepancies list", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("batch: replacing every case's negative_assertions_checked 'pass' value with 'failed' is rejected for every case with negative_cases, not silently passed", () => {
    const records = telephonyCases.map((c) => {
      const r = makePassedRecord(c);
      return {
        ...r,
        observed_effects: {
          ...r.observed_effects!,
          negative_assertions_checked: r.observed_effects!.negative_assertions_checked.map((s) =>
            s.replace("=pass", "=failed"),
          ),
        },
      };
    });
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    for (const c of telephonyCases) {
      if (c.negative_cases.length > 0) {
        expect(
          result.byCaseId.get(c.case_id)!.some((v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED"),
        ).toBe(true);
      }
    }
  });

  it("VA-H01 (2 negative_cases): repeating the first genuine entry to fill the array (same key twice) still fails -- a repeated key does not cover a second, distinct scenario", () => {
    const h01 = byId.get("VA-H01")!;
    const first = "negative_1=pass";
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        negative_assertions_checked: [first, first],
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED",
      ),
    ).toBe(true);
  });

  for (const caseId of ["VA-H01", "VA-H02", "VA-H04", "VA-H05", "VA-H06", "VA-H10", "VA-H11"] as const) {
    it(`${caseId}: discrepancies=["required outcome failed"] on an otherwise-default passed record is rejected with PASSED_WITH_DISCREPANCY`, () => {
      const caseDef = byId.get(caseId)!;
      const record = makePassedRecord(caseDef, {
        observed_effects: makeObservedEffects(caseDef, {
          discrepancies: ["required outcome failed"],
        }),
      });
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "PASSED_WITH_DISCREPANCY",
        ),
      ).toBe(true);
    });
  }
});

describe("Codex2 round-8 finding 3: VA-H12's action-key identity, VA-H09's db_human_owner/missing_activation_ack_log channels, and VA-R09's operation_ref binding must all be genuine, not a bare placeholder or an absent channel", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H12: original_pending_action_ref and handoff_queue_and_agent_receipt both left as the generic 'true' placeholder (equal to each other) is rejected, not accepted just because they match", () => {
    const h12 = byId.get("VA-H12")!;
    const record = makePassedRecord(h12, {
      observed_effects: makeObservedEffects(h12, {
        domain_receipts_verified: receiptsFor(h12, {
          original_pending_action_ref: "true",
          handoff_queue_and_agent_receipt: "true",
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h12, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "H12_ACTION_KEY_MISMATCH",
      ),
    ).toBe(true);
  });

  it("VA-H09: db_human_owner=ai is rejected even though conversation_mode/controlOwner are never mentioned", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: [...defaultDomainReceipts(h09), "db_human_owner=ai"],
      }),
    });
    expect(
      validateEvidenceRecord(h09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H09: missing_activation_ack_log=true directly contradicts the genuine real_media_activation_ack this inherently-connected case always requires", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: [...defaultDomainReceipts(h09), "missing_activation_ack_log=true"],
      }),
    });
    expect(
      validateEvidenceRecord(h09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-R09: no operation_ref receipt at all, only a get_operation_status tool call referencing a different operation, is rejected", () => {
    const r09 = byId.get("VA-R09")!;
    const record = makePassedRecord(r09, {
      observed_effects: makeObservedEffects(r09, {
        domain_receipts_verified: receiptsFor(r09),
        tool_calls_observed: ["get_operation_status(operation_ref=op_other)=succeeded"],
      }),
    });
    expect(
      validateEvidenceRecord(r09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "POST_HANGUP_NOT_CONVERGED",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-8 finding 4: VA-H01/H02 need a real tool call and artifact; VA-H03/H04 need a db_human_owner/controlOwner guard; VA-H05/H06 need tool-call/terminal-value consistency; VA-H07/H08/H10 need genuine critical-key values", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  for (const caseId of ["VA-H01", "VA-H02"] as const) {
    it(`${caseId}: zero tool_calls_observed relying only on the receipt placeholder is rejected -- a real, successful request_handoff call must be logged`, () => {
      const caseDef = byId.get(caseId)!;
      const record = makePassedRecord(caseDef, {
        observed_effects: makeObservedEffects(caseDef, { tool_calls_observed: [] }),
      });
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
        ),
      ).toBe(true);
    });
  }

  it("VA-H01: removing the tool_execution_trace artifact and renaming the audio artifact's kind to media_handoff_proof is rejected -- the real tool call must still be documented by an artifact", () => {
    const h01 = byId.get("VA-H01")!;
    const artifacts = defaultArtifacts(h01)
      .filter((a) => a.kind !== "tool_execution_trace")
      .map((a) =>
        a.kind === "controlled_audio_recording" ? { ...a, kind: "media_handoff_proof" as const } : a,
      );
    const record = makePassedRecord(h01, { artifacts });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some((v) => v.code === "MISSING_ARTIFACTS"),
    ).toBe(true);
  });

  it("VA-H03: db_human_owner=human is rejected -- a separate owner channel from controlOwner must not bypass the never-connected guarantee", () => {
    const h03 = byId.get("VA-H03")!;
    const record = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: [...receiptsFor(h03), "db_human_owner=human"],
      }),
    });
    expect(
      validateEvidenceRecord(h03, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H04: controlOwner=human alongside status=queued is rejected -- nobody may claim human ownership while still queued/waiting", () => {
    const h04 = byId.get("VA-H04")!;
    const record = makePassedRecord(h04, {
      observed_effects: makeObservedEffects(h04, {
        domain_receipts_verified: [...receiptsFor(h04), "controlOwner=human", "status=queued"],
      }),
    });
    expect(
      validateEvidenceRecord(h04, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H05: a logged cancel_handoff call that itself returns TOO_LATE_CONNECTING is rejected even though the receipts claim CAS success", () => {
    const h05 = byId.get("VA-H05")!;
    const record = makePassedRecord(h05, {
      observed_effects: makeObservedEffects(h05, {
        tool_calls_observed: [
          "prepare_booking_change(booking_ref=old)=ok",
          "cancel_handoff(handoff_ref=ho)=TOO_LATE_CONNECTING",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h05, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CHANGE_BOOKING_WITHOUT_CANCEL_HANDOFF",
      ),
    ).toBe(true);
  });

  it("VA-H06: both_sides_final_outcome=cancel_handoff=succeeded,takeover=pending is rejected -- 'pending' is not a determinate terminal value for the losing side", () => {
    const h06 = byId.get("VA-H06")!;
    const record = makePassedRecord(h06, {
      observed_effects: makeObservedEffects(h06, {
        domain_receipts_verified: receiptsFor(h06, {
          both_sides_final_outcome: "cancel_handoff=succeeded,takeover=pending",
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h06, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "RACE_MUTUAL_EXCLUSIVITY_VIOLATED",
      ),
    ).toBe(true);
  });

  it("VA-H07: zero_dual_audio_proof=pending is rejected -- 'pending' is not a generic negation sentinel but still carries no genuine confirmation", () => {
    const h07 = byId.get("VA-H07")!;
    const record = makePassedRecord(h07, {
      observed_effects: makeObservedEffects(h07, {
        domain_receipts_verified: receiptsFor(h07, { zero_dual_audio_proof: "pending" }),
      }),
    });
    expect(
      validateEvidenceRecord(h07, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H08: agent_ui_receipt_view=unavailable is rejected -- 'unavailable' is not a generic negation sentinel but directly contradicts the key's own name", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: receiptsFor(h08, { agent_ui_receipt_view: "unavailable" }),
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H10: scope_escalation_denial=allowed is rejected -- 'allowed' is the literal opposite of a denial", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        domain_receipts_verified: receiptsFor(h10, { scope_escalation_denial: "allowed" }),
      }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-8 finding 5: VA-H11 confirmed-withdrawn handoff cannot also claim a connecting media/handoff status", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H11: scheduled+cancelled with media_and_handoff_verified and a literal status receipt both claiming 'connecting' is rejected -- hasConnectedStatus alone (literal 'connected' only) must not be the only guard", () => {
    const h11 = byId.get("VA-H11")!;
    const record = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: [
          ...receiptsFor(h11, {
            callback_receipt_or_rejection: "scheduled",
            handoff_attempt_final_state: "cancelled",
          }),
          "status=connecting",
        ],
        media_and_handoff_verified: "status=connecting",
      }),
    });
    expect(
      validateEvidenceRecord(h11, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_RACE_AMBIGUOUS",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-8 finding 6: every artifact's immutable_ref must use a genuine reference scheme, and an independent review cannot predate the execution it reviews", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H08: a tool_execution_trace artifact with immutable_ref='queued' is rejected -- the stricter controlled-reference-scheme check only ever applied to controlled_audio_recording/media_handoff_proof artifacts", () => {
    const h08 = byId.get("VA-H08")!;
    const artifacts = defaultArtifacts(h08).map((a) =>
      a.kind === "tool_execution_trace" ? { ...a, immutable_ref: "queued" } : a,
    );
    const record = makePassedRecord(h08, { artifacts });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "INVALID_ARTIFACT_REF",
      ),
    ).toBe(true);
  });

  it("VA-H08: reviewer.reviewed_at dated nearly a year before executed_at is rejected -- an independent review cannot predate the execution it reviews", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      reviewer: {
        reviewer_id: "codex2-reconcile-dev-fixture",
        review_role: "independent_agent_reviewer",
        reviewed_at: "2026-01-01T00:00:00Z",
        verdict: "approved",
      },
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "REVIEWER_PREDATES_EXECUTION",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-9 finding 1: negative_assertions_checked entries must reject every negation spelling (not just 'failed')", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);

  it("batch: replacing every case's negative_assertions_checked 'pass' value with 'fail' (distinct from the already-rejected 'failed') is rejected for every case with negative_cases", () => {
    const records = telephonyCases.map((c) => {
      const r = makePassedRecord(c);
      return {
        ...r,
        observed_effects: {
          ...r.observed_effects!,
          negative_assertions_checked: r.observed_effects!.negative_assertions_checked.map((s) =>
            s.replace("=pass", "=fail"),
          ),
        },
      };
    });
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    for (const c of telephonyCases) {
      if (c.negative_cases.length > 0) {
        expect(
          result.byCaseId.get(c.case_id)!.some((v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED"),
        ).toBe(true);
      }
    }
  });
});

describe("Codex2 round-10 finding 1: negative_assertions_checked must use validate.mjs's exact `negative_1`.. key set -- an out-of-range index, or a duplicate key at any array position, is rejected even when a genuine 'pass' entry for the same scenario is also present", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H01: the validate.mjs-shaped default fixture (negative_1=pass, negative_2=pass, ...) passes with zero NEGATIVE_ASSERTION_NOT_CHECKED violations", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01);
    expect(record.observed_effects!.negative_assertions_checked).toEqual([
      "negative_1=pass",
      "negative_2=pass",
    ]);
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED",
      ),
    ).toBe(false);
  });

  it("VA-H01 (2 negative_cases): swapping the default first key's index from 1 to the out-of-range 99 (negative_99=pass, negative_2=pass) is rejected -- an unknown key never substitutes for the missing negative_1, however genuine-looking its own value", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        negative_assertions_checked: ["negative_99=pass", "negative_2=pass"],
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED",
      ),
    ).toBe(true);
  });

  it("VA-H01: unshifting a failing duplicate of the first key before the genuine entry (negative_1=fail, negative_1=pass, negative_2=pass) is rejected -- a duplicate key is never resolved by last-value-wins, unlike domain_receipts_verified's isAffirmed", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        negative_assertions_checked: ["negative_1=fail", "negative_1=pass", "negative_2=pass"],
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED",
      ),
    ).toBe(true);
  });

  it("VA-H01: pushing a failing duplicate of the first key after every genuine entry (negative_1=pass, negative_2=pass, negative_1=fail) is rejected -- an attacker cannot keep the original genuine entry and silently negate it by appending a contradicting duplicate", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        negative_assertions_checked: ["negative_1=pass", "negative_2=pass", "negative_1=fail"],
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "NEGATIVE_ASSERTION_NOT_CHECKED",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-9 finding 2: VA-H11/VA-H06 active-or-connected status must be checked on both channels independently, widened beyond the literal 'connecting' token", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H11: callback rejected + handoff connecting (takeover winning the race but not yet an actual connection) does not itself require genuine ACK/bidirectional evidence; supplying that evidence also still passes", () => {
    // Codex2 round-10 finding 2 narrows this: "connecting" is the real DB's
    // own winning-takeover state (w7-r03-handoff-recovery.integration.test.ts
    // :1882) for a bridge still being *established*, not yet an actual
    // connection -- requiring ACK/bidirectional evidence merely because the
    // race was won, before any connection channel is claimed, was itself a
    // false positive this round corrects. See the round-10 finding 2 describe
    // block below for the corresponding FAKE_CONNECTED_EVIDENCE regressions.
    const h11 = byId.get("VA-H11")!;
    const noAck = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: "rejected",
          handoff_attempt_final_state: "connecting",
        }),
        media_and_handoff_verified: "status=connecting",
      }),
    });
    expect(
      validateEvidenceRecord(h11, noAck, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(false);

    const withAck = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        tool_calls_observed: [...H11_TAKEOVER_WINS_CALLS],
        domain_receipts_verified: [
          ...receiptsFor(h11, {
            callback_receipt_or_rejection: "rejected",
            handoff_attempt_final_state: "connecting",
          }),
          "real_media_activation_ack=true",
          "bidirectional_audio_recording_ref=evidence://telephony-dev-fixture/VA-H11/audio",
        ],
        media_and_handoff_verified: "status=connecting",
      }),
    });
    expect(validateEvidenceRecord(h11, withAck, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("VA-H11: scheduled+cancelled (callback wins, handoff withdrawn) paired with an active 'queued' or 'ringing' status on either channel is rejected -- not just the literal 'connecting' token", () => {
    const h11 = byId.get("VA-H11")!;
    for (const status of ["queued", "ringing"] as const) {
      const mediaActive = makePassedRecord(h11, {
        observed_effects: makeObservedEffects(h11, {
          domain_receipts_verified: receiptsFor(h11, {
            callback_receipt_or_rejection: "scheduled",
            handoff_attempt_final_state: "cancelled",
          }),
          media_and_handoff_verified: `status=${status}`,
        }),
      });
      expect(
        validateEvidenceRecord(h11, mediaActive, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "CALLBACK_RACE_AMBIGUOUS",
        ),
      ).toBe(true);

      const literalActive = makePassedRecord(h11, {
        observed_effects: makeObservedEffects(h11, {
          domain_receipts_verified: [
            ...receiptsFor(h11, {
              callback_receipt_or_rejection: "scheduled",
              handoff_attempt_final_state: "cancelled",
            }),
            `status=${status}`,
          ],
        }),
      });
      expect(
        validateEvidenceRecord(h11, literalActive, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "CALLBACK_RACE_AMBIGUOUS",
        ),
      ).toBe(true);
    }
  });

  it("VA-H11: media_and_handoff_verified=cancelled paired with a literal status=connecting receipt is rejected -- the `??` fallback must not hide the second channel", () => {
    const h11 = byId.get("VA-H11")!;
    const record = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: [
          ...receiptsFor(h11, {
            callback_receipt_or_rejection: "scheduled",
            handoff_attempt_final_state: "cancelled",
          }),
          "status=connecting",
        ],
        media_and_handoff_verified: "status=cancelled",
      }),
    });
    expect(
      validateEvidenceRecord(h11, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CALLBACK_RACE_AMBIGUOUS",
      ),
    ).toBe(true);
  });

  it("VA-H06: cancel_handoff wins but status=connecting is rejected as FAKE_CONNECTED_EVIDENCE, not only the literal 'connected' token", () => {
    const h06 = byId.get("VA-H06")!;
    const record = makePassedRecord(h06, {
      observed_effects: makeObservedEffects(h06, {
        media_and_handoff_verified: "status=connecting",
      }),
    });
    expect(
      validateEvidenceRecord(h06, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-10 finding 2: VA-H06/VA-H11 must distinguish takeover/race-won from an actual connection (only the latter needs ACK/bidirectional evidence), and a withdrawal/cancel-wins outcome must reject any human-connection claim outright, even one backed by otherwise-genuine bridge evidence", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H11: callback rejected, handoff_attempt_final_state=connecting, media status=connecting, controlOwner/db_human_owner/conversation_mode absent, and no ACK is NOT rejected -- takeover winning the race is not yet an actual connection", () => {
    const h11 = byId.get("VA-H11")!;
    const record = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        tool_calls_observed: [...H11_TAKEOVER_WINS_CALLS],
        domain_receipts_verified: [
          ...receiptsFor(h11, {
            callback_receipt_or_rejection: "rejected",
            handoff_attempt_final_state: "connecting",
          }),
          "status=connecting",
        ],
        media_and_handoff_verified: "status=connecting",
      }),
    });
    expect(validateEvidenceRecord(h11, record, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("VA-H06: both_sides_final_outcome=cancel_handoff=failed,takeover=succeeded with status=connecting, controlOwner=coordinator, and conversation_mode=connecting is NOT rejected -- the race being won is not itself an actual connection claim", () => {
    const h06 = byId.get("VA-H06")!;
    const record = makePassedRecord(h06, {
      observed_effects: makeObservedEffects(h06, {
        tool_calls_observed: [
          "cancel_handoff(handoff_ref=ho_h06)=TOO_LATE_CONNECTING",
          "get_handoff_status(handoff_ref=ho_h06)=ok",
        ],
        domain_receipts_verified: [
          ...receiptsFor(h06, {
            both_sides_final_outcome: "cancel_handoff=failed,takeover=succeeded",
          }),
          "status=connecting",
          "controlOwner=coordinator",
          "conversation_mode=connecting",
        ],
        media_and_handoff_verified: "status=connecting",
      }),
    });
    expect(validateEvidenceRecord(h06, record, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("VA-H06: cancel_handoff wins (default) plus controlOwner=human, conversation_mode=human, real_media_activation_ack=true, and a valid bidirectional_audio_recording_ref is rejected -- a withdrawal outcome structurally excludes a genuine human takeover, even when the claim is backed by otherwise-genuine bridge evidence", () => {
    const h06 = byId.get("VA-H06")!;
    const record = makePassedRecord(h06, {
      observed_effects: makeObservedEffects(h06, {
        domain_receipts_verified: [
          ...defaultDomainReceipts(h06),
          "controlOwner=human",
          "conversation_mode=human",
          "real_media_activation_ack=true",
          "bidirectional_audio_recording_ref=evidence://telephony-dev-fixture/VA-H06/audio",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h06, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H11: callback wins and handoff confirmed withdrawn (default) plus controlOwner=human, conversation_mode=human, real_media_activation_ack=true, and a valid bidirectional_audio_recording_ref is rejected -- a confirmed-withdrawn handoff structurally excludes a genuine human takeover, even when the claim is backed by otherwise-genuine bridge evidence", () => {
    const h11 = byId.get("VA-H11")!;
    const record = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: [
          ...defaultDomainReceipts(h11),
          "controlOwner=human",
          "conversation_mode=human",
          "real_media_activation_ack=true",
          "bidirectional_audio_recording_ref=evidence://telephony-dev-fixture/VA-H11/audio",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h11, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H11: handoff_attempt_final_state=succeeded (an actual completed connection, not merely 'connecting') still requires genuine ACK/bidirectional evidence", () => {
    const h11 = byId.get("VA-H11")!;
    const record = makePassedRecord(h11, {
      observed_effects: makeObservedEffects(h11, {
        domain_receipts_verified: receiptsFor(h11, {
          callback_receipt_or_rejection: "rejected",
          handoff_attempt_final_state: "succeeded",
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h11, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-9 finding 3: fixed identifiers (candidate_version, operation_ref, H12 action-key ref) must check every asserted value, not just the last in array order; VA-H09 must retain its own supporting artifacts and a genuinely-run output fence log", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-R09: prepending a conflicting operation_ref ahead of the case's own correct default is rejected -- not only an appended (last-wins) conflicting value", () => {
    const r09 = byId.get("VA-R09")!;
    const positive = makePassedRecord(r09);
    const domainReceipts = [...positive.observed_effects!.domain_receipts_verified];
    domainReceipts.unshift("operation_ref=op_other");
    const record = { ...positive, observed_effects: { ...positive.observed_effects!, domain_receipts_verified: domainReceipts } };
    expect(
      validateEvidenceRecord(r09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "POST_HANGUP_NOT_CONVERGED",
      ),
    ).toBe(true);
  });

  it("VA-H08: prepending a conflicting candidate_version ahead of the case's own correct default is rejected -- not only an appended (last-wins) conflicting value", () => {
    const h08 = byId.get("VA-H08")!;
    const positive = makePassedRecord(h08);
    const domainReceipts = [...positive.observed_effects!.domain_receipts_verified];
    domainReceipts.unshift(`candidate_version=${"c".repeat(40)}`);
    const record = { ...positive, observed_effects: { ...positive.observed_effects!, domain_receipts_verified: domainReceipts } };
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CANDIDATE_VERSION_RECEIPT_MISMATCH",
      ),
    ).toBe(true);
  });

  it("VA-H09: dropping the db_receipt_snapshot and/or tool_execution_trace artifact is rejected -- the receipt-shaped checks alone never required the underlying artifacts to exist", () => {
    const h09 = byId.get("VA-H09")!;
    const missingDbSnapshot = makePassedRecord(h09, {
      artifacts: defaultArtifacts(h09).filter((a) => a.kind !== "db_receipt_snapshot"),
    });
    expect(
      validateEvidenceRecord(h09, missingDbSnapshot, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_ARTIFACTS",
      ),
    ).toBe(true);

    const missingTrace = makePassedRecord(h09, {
      artifacts: defaultArtifacts(h09).filter((a) => a.kind !== "tool_execution_trace"),
    });
    expect(
      validateEvidenceRecord(h09, missingTrace, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_ARTIFACTS",
      ),
    ).toBe(true);
  });

  it("VA-H09: output_fence_drop_log=not_run is rejected -- 'not_run' reports the fence never executed, which the generic non-sentinel check alone missed", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: receiptsFor(h09, { output_fence_drop_log: "not_run" }),
      }),
    });
    expect(
      validateEvidenceRecord(h09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H12: original_pending_action_ref and handoff_queue_and_agent_receipt both set to the same generic status word ('succeeded' or 'accepted') is rejected -- a status word is not a genuine action-key identifier", () => {
    const h12 = byId.get("VA-H12")!;
    for (const statusWord of ["succeeded", "accepted"] as const) {
      const record = makePassedRecord(h12, {
        observed_effects: makeObservedEffects(h12, {
          domain_receipts_verified: receiptsFor(h12, {
            original_pending_action_ref: statusWord,
            handoff_queue_and_agent_receipt: statusWord,
          }),
        }),
      });
      expect(
        validateEvidenceRecord(h12, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "H12_ACTION_KEY_MISMATCH",
        ),
      ).toBe(true);
    }
  });
});

describe("Codex2 round-10 finding 3: VA-H09 must bind its late-arriving receipt to the single operation accepted before takeover (via domain_receipts_verified or a get_operation_status tool call); VA-H12's original_pending_action_ref/handoff_queue_and_agent_receipt must collect every asserted value, not just the last; VA-H09/VA-H12 must reject a literal status=... token that contradicts their implicit connected status", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H09: empty tool_calls_observed and no operation_ref anywhere is rejected -- the default passing fixture must actually bind the accepted-before-takeover operation, not merely claim the late receipt was preserved", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, { tool_calls_observed: [] }),
    });
    expect(
      validateEvidenceRecord(h09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H09: a domain_receipts_verified operation_ref and a get_operation_status tool call naming two different operations is rejected -- the two channels must agree, and both must still equal the case's own accepted operation", () => {
    const h09 = byId.get("VA-H09")!;
    const record = makePassedRecord(h09, {
      observed_effects: makeObservedEffects(h09, {
        domain_receipts_verified: [...defaultDomainReceipts(h09), "operation_ref=op_accepted_1"],
        tool_calls_observed: ["get_operation_status(operation_ref=op_other)=succeeded"],
      }),
    });
    expect(
      validateEvidenceRecord(h09, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H12: unshifting a conflicting original_pending_action_ref (or handoff_queue_and_agent_receipt) ahead of the case's own correct default is rejected -- not only an appended (last-wins) conflicting value", () => {
    const h12 = byId.get("VA-H12")!;
    for (const key of ["original_pending_action_ref", "handoff_queue_and_agent_receipt"] as const) {
      const positive = makePassedRecord(h12);
      const domainReceipts = [...positive.observed_effects!.domain_receipts_verified];
      domainReceipts.unshift(`${key}=op_other`);
      const record = {
        ...positive,
        observed_effects: { ...positive.observed_effects!, domain_receipts_verified: domainReceipts },
      };
      expect(
        validateEvidenceRecord(h12, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "H12_ACTION_KEY_MISMATCH",
        ),
      ).toBe(true);
    }
  });

  it("VA-H09/VA-H12: a literal status=queued receipt alongside the case's own implicit connected status is rejected -- the structured media_and_handoff_verified channel alone is not the only place a contradicting status can hide", () => {
    for (const caseId of ["VA-H09", "VA-H12"] as const) {
      const caseDef = byId.get(caseId)!;
      const record = makePassedRecord(caseDef, {
        observed_effects: makeObservedEffects(caseDef, {
          domain_receipts_verified: [...defaultDomainReceipts(caseDef), "status=queued"],
        }),
      });
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
        ),
      ).toBe(true);
    }
  });
});

describe("Codex2 round-9 finding 4: VA-H01/H02 request_handoff calls must positively carry this case's own expected initiator and a backing audio artifact; VA-H05's booking mutation must follow, not precede, a resolved cancel_handoff", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H01/VA-H02: a request_handoff call logged with no args at all ('request_handoff()=queued') is rejected -- the real strict schema requires initiated_by", () => {
    for (const caseId of ["VA-H01", "VA-H02"] as const) {
      const caseDef = byId.get(caseId)!;
      const record = makePassedRecord(caseDef, {
        observed_effects: makeObservedEffects(caseDef, {
          tool_calls_observed: ["request_handoff()=queued"],
        }),
      });
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
        ),
      ).toBe(true);
    }
  });

  it("VA-H01/VA-H02: a request_handoff call whose initiated_by is 'system_recovery' is rejected -- the real schema only allows customer_request/assistant_judgment", () => {
    for (const caseId of ["VA-H01", "VA-H02"] as const) {
      const caseDef = byId.get(caseId)!;
      const record = makePassedRecord(caseDef, {
        observed_effects: makeObservedEffects(caseDef, {
          tool_calls_observed: [
            "request_handoff(initiated_by=system_recovery,reason_summary=x,customer_goal=y)=queued",
          ],
        }),
      });
      expect(
        validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
        ),
      ).toBe(true);
    }
  });

  it("VA-H01: renaming the audio artifact's kind away from controlled_audio_recording is rejected -- raw_audio_ref has nothing backing it", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      artifacts: defaultArtifacts(h01).map((a) =>
        a.kind === "controlled_audio_recording" ? { ...a, kind: "media_handoff_proof" as const } : a,
      ),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_ARTIFACTS",
      ),
    ).toBe(true);
  });

  it("VA-H05: a booking-mutation call logged before the cancel_handoff call is rejected even though both individually succeed; the reverse order with cancel_handoff returning 'ok' is accepted", () => {
    const h05 = byId.get("VA-H05")!;
    const mutationFirst = makePassedRecord(h05, {
      observed_effects: makeObservedEffects(h05, {
        tool_calls_observed: [
          "prepare_booking_change(booking_ref=old)=ok",
          "cancel_handoff(handoff_ref=ho)=cancelled",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h05, mutationFirst, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CHANGE_BOOKING_WITHOUT_CANCEL_HANDOFF",
      ),
    ).toBe(true);

    const cancelFirst = makePassedRecord(h05, {
      observed_effects: makeObservedEffects(h05, {
        tool_calls_observed: [
          "cancel_handoff(handoff_ref=ho)=ok",
          "prepare_booking_change(booking_ref=new)=ok",
          "present_confirmation(proposal_ref=pr)=ok",
          "respond_to_confirmation(proposal_ref=pr,decision=confirm)=ok",
        ],
      }),
    });
    expect(validateEvidenceRecord(h05, cancelFirst, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });
});

describe("Codex2 round-10 finding 4: VA-H01/H02 request_handoff calls must carry the real tool schema's required reason_summary/customer_goal args; VA-H01's raw_audio_ref must resolve to this record's own audio artifact; VA-H05's booking-mutation call's own outcome must agree with change_booking_receipt", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H01/VA-H02: a request_handoff call missing reason_summary and/or customer_goal is rejected -- the real .strict() tool schema (voiceAgentToolArgsSchemas.request_handoff) requires both", () => {
    for (const [caseId, initiator] of [
      ["VA-H01", "customer_request"],
      ["VA-H02", "assistant_judgment"],
    ] as const) {
      const caseDef = byId.get(caseId)!;
      for (const args of [
        `initiated_by=${initiator}`,
        `initiated_by=${initiator},reason_summary=x`,
        `initiated_by=${initiator},customer_goal=y`,
      ]) {
        const record = makePassedRecord(caseDef, {
          observed_effects: makeObservedEffects(caseDef, {
            tool_calls_observed: [`request_handoff(${args})=queued`],
          }),
        });
        expect(
          validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).some(
            (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
          ),
        ).toBe(true);
      }
    }
  });

  it("VA-H01: raw_audio_ref naming a different case's own dev-fixture audio ref (evidence://telephony-dev-fixture/VA-H07/audio) is rejected, even though this record still carries its own, unrelated controlled_audio_recording artifact", () => {
    const h01 = byId.get("VA-H01")!;
    const record = makePassedRecord(h01, {
      observed_effects: makeObservedEffects(h01, {
        domain_receipts_verified: receiptsFor(h01, {
          raw_audio_ref: "evidence://telephony-dev-fixture/VA-H07/audio",
        }),
      }),
    });
    expect(
      validateEvidenceRecord(h01, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "INVALID_CONTROLLED_REFERENCE",
      ),
    ).toBe(true);
  });

  it("VA-H05: cancel_handoff(...)=ok followed by prepare_booking_change(...)=HANDOFF_WAIT_ACTIVE (the mutation call itself failing) is rejected even though change_booking_receipt still claims succeeded", () => {
    const h05 = byId.get("VA-H05")!;
    const record = makePassedRecord(h05, {
      observed_effects: makeObservedEffects(h05, {
        tool_calls_observed: [
          "cancel_handoff(handoff_ref=ho)=ok",
          "prepare_booking_change(booking_ref=old)=HANDOFF_WAIT_ACTIVE",
        ],
      }),
    });
    expect(
      validateEvidenceRecord(h05, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "CHANGE_BOOKING_WITHOUT_CANCEL_HANDOFF",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-9 finding 5: VA-H03/H04/H07/H08/H10 critical_evidence_keys whose own name asserts a specific outcome must reject a contradicting value the generic non-sentinel check alone missed", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H03: zero_handoff_queue_record=queued is rejected -- 'queued' is the opposite of a zero-queue-activity claim", () => {
    const h03 = byId.get("VA-H03")!;
    const record = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: receiptsFor(h03, { zero_handoff_queue_record: "queued" }),
      }),
    });
    expect(
      validateEvidenceRecord(h03, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H04: db_human_owner=human alongside status=queued is rejected -- controlOwner alone never inspects this separate owner channel", () => {
    const h04 = byId.get("VA-H04")!;
    const record = makePassedRecord(h04, {
      observed_effects: makeObservedEffects(h04, {
        domain_receipts_verified: [...defaultDomainReceipts(h04), "db_human_owner=human"],
        media_and_handoff_verified: "status=queued",
      }),
    });
    expect(
      validateEvidenceRecord(h04, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H07: bridge_proof=pending is rejected -- 'pending' means the bridge attempt is still unresolved, not the settled fact this key attests to", () => {
    const h07 = byId.get("VA-H07")!;
    const record = makePassedRecord(h07, {
      observed_effects: makeObservedEffects(h07, {
        domain_receipts_verified: receiptsFor(h07, { bridge_proof: "pending" }),
      }),
    });
    expect(
      validateEvidenceRecord(h07, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H08: conversation_mode=active is rejected even though the record otherwise genuinely connects", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: [...defaultDomainReceipts(h08), "conversation_mode=active"],
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H08: an added literal status=queued receipt contradicting the structured connected claim is rejected", () => {
    const h08 = byId.get("VA-H08")!;
    const record = makePassedRecord(h08, {
      observed_effects: makeObservedEffects(h08, {
        domain_receipts_verified: [...defaultDomainReceipts(h08), "status=queued"],
      }),
    });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });

  it("VA-H10: contact_ref_source_and_scope=refund is rejected -- this directly names the escalated scope negative_cases forbids", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, {
        domain_receipts_verified: receiptsFor(h10, { contact_ref_source_and_scope: "refund" }),
      }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-10 finding 5: VA-H10's contact_ref_source_and_scope must be a positive allowlist of the real verificationPurposeSchema's own call-scoped vocabulary, not a blocklist of invented spellings; VA-H03/H07 must reject 'not_run' the same way they already reject 'pending'; VA-H04 must keep conversation_mode=handoff_wait the same way it already keeps controlOwner/db_human_owner=ai", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H10: contact_ref_source_and_scope=missing/false/refund_access/booking_access are each rejected -- the real verificationPurposeSchema enum spells the escalated scopes 'refund_access'/'booking_access', not round-9's invented 'refund'/'booking_history'/'historical_orders', and an absent-or-negative source attestation names no genuine scope either", () => {
    const h10 = byId.get("VA-H10")!;
    for (const value of ["missing", "false", "refund_access", "booking_access"]) {
      const record = makePassedRecord(h10, {
        observed_effects: makeObservedEffects(h10, {
          domain_receipts_verified: receiptsFor(h10, { contact_ref_source_and_scope: value }),
        }),
      });
      expect(
        validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some(
          (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
        ),
      ).toBe(true);
    }
  });

  it("VA-H03: zero_handoff_queue_record=not_run is rejected -- 'not_run' reports the check never executed, which is not itself a 'zero activity' attestation", () => {
    const h03 = byId.get("VA-H03")!;
    const record = makePassedRecord(h03, {
      observed_effects: makeObservedEffects(h03, {
        domain_receipts_verified: receiptsFor(h03, { zero_handoff_queue_record: "not_run" }),
      }),
    });
    expect(
      validateEvidenceRecord(h03, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H07: bridge_proof=not_run is rejected -- 'not_run' is just as unresolved a DB record as the already-rejected 'pending'", () => {
    const h07 = byId.get("VA-H07")!;
    const record = makePassedRecord(h07, {
      observed_effects: makeObservedEffects(h07, {
        domain_receipts_verified: receiptsFor(h07, { bridge_proof: "not_run" }),
      }),
    });
    expect(
      validateEvidenceRecord(h07, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "MISSING_CRITICAL_EVIDENCE_KEY",
      ),
    ).toBe(true);
  });

  it("VA-H04: media_and_handoff_verified=status=queued alongside conversation_mode=human is rejected -- conversation_mode is a distinct channel from controlOwner/db_human_owner and must also stay handoff_wait while queued", () => {
    const h04 = byId.get("VA-H04")!;
    const record = makePassedRecord(h04, {
      observed_effects: makeObservedEffects(h04, {
        domain_receipts_verified: [...receiptsFor(h04), "conversation_mode=human"],
        media_and_handoff_verified: "status=queued",
      }),
    });
    expect(
      validateEvidenceRecord(h04, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "FAKE_CONNECTED_EVIDENCE",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-9 finding 6: an artifact's own reference must be more than a bare scheme prefix, and the same immutable_ref must never be bound to two different sha256 digests regardless of array order", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  it("VA-H08: a tool_execution_trace artifact with immutable_ref='https://' is rejected -- a bare scheme prefix with nothing after it is not a genuine reference", () => {
    const h08 = byId.get("VA-H08")!;
    const artifacts = defaultArtifacts(h08).map((a) =>
      a.kind === "tool_execution_trace" ? { ...a, immutable_ref: "https://" } : a,
    );
    const record = makePassedRecord(h08, { artifacts });
    expect(
      validateEvidenceRecord(h08, record, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "INVALID_ARTIFACT_REF",
      ),
    ).toBe(true);
  });

  it("VA-H08: appending (push) a second artifact that reuses the audio artifact's own immutable_ref but a different sha256 is rejected, regardless of which position in the array it occupies", () => {
    const h08 = byId.get("VA-H08")!;
    const base = defaultArtifacts(h08);
    const audioArtifact = base.find((a) => a.kind === "controlled_audio_recording")!;
    const conflictingDuplicate = { ...audioArtifact, sha256: "b".repeat(64) };

    const pushed = makePassedRecord(h08, { artifacts: [...base, conflictingDuplicate] });
    expect(
      validateEvidenceRecord(h08, pushed, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "AMBIGUOUS_ARTIFACT_REFERENCE",
      ),
    ).toBe(true);

    const unshifted = makePassedRecord(h08, { artifacts: [conflictingDuplicate, ...base] });
    expect(
      validateEvidenceRecord(h08, unshifted, DEFAULT_FROZEN_CONTEXT).some(
        (v) => v.code === "AMBIGUOUS_ARTIFACT_REFERENCE",
      ),
    ).toBe(true);
  });
});

describe("Codex2 round-10 finding 6: the same artifact immutable_ref shared legitimately across every one of the 13 records must still be bound to exactly one sha256 digest batch-wide, not just within any single record; CallVerificationResult's boolean dimensions must be checked with strict === true, never mere truthiness", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);

  it("batch: every case's static_audit_report artifact sharing the frozen candidate manifest ref with the SAME sha256 is a legitimate, consistent positive -- zero violations from the cross-record check", () => {
    const records = telephonyCases.map((c) => {
      const r = makePassedRecord(c);
      const artifacts = [...r.artifacts];
      const manifestIndex = artifacts.findIndex((a) => a.kind === "static_audit_report");
      artifacts[manifestIndex] = {
        ...artifacts[manifestIndex]!,
        immutable_ref: DEFAULT_FROZEN_CONTEXT.frozenCandidateManifestRef!,
        sha256: "a".repeat(64),
      };
      return { ...r, artifacts };
    });
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    expect(
      result.allViolations.some((v) => v.code === "CROSS_RECORD_ARTIFACT_REFERENCE_CONFLICT"),
    ).toBe(false);
  });

  it("batch: VA-H08 alone binding that same shared static_audit_report ref to a different sha256 ('b' x64 vs. every other case's 'a' x64) is rejected for every case sharing that ref", () => {
    const records = telephonyCases.map((c) => {
      const r = makePassedRecord(c);
      const artifacts = [...r.artifacts];
      const manifestIndex = artifacts.findIndex((a) => a.kind === "static_audit_report");
      artifacts[manifestIndex] = {
        ...artifacts[manifestIndex]!,
        immutable_ref: DEFAULT_FROZEN_CONTEXT.frozenCandidateManifestRef!,
        sha256: c.case_id === "VA-H08" ? "b".repeat(64) : "a".repeat(64),
      };
      return { ...r, artifacts };
    });
    const result = reconcileEvidenceBatch(telephonyCases, records, DEFAULT_FROZEN_CONTEXT);
    for (const c of telephonyCases) {
      expect(
        result.byCaseId.get(c.case_id)!.some((v) => v.code === "CROSS_RECORD_ARTIFACT_REFERENCE_CONFLICT"),
      ).toBe(true);
    }
  });

  it("VA-H08: a per-call verification whose bidirectionalMediaConfirmed is the *string* 'false' (not the boolean false) is still rejected -- a bare truthy check would treat any non-empty string as true", () => {
    const h08 = telephonyCases.find((c) => c.case_id === "VA-H08")!;
    const context: ReconcileContext = {
      ...DEFAULT_FROZEN_CONTEXT,
      callVerificationByCase: {
        "VA-H08": fullCallVerification({ bidirectionalMediaConfirmed: "false" as unknown as boolean }),
      },
    };
    const record = makePassedRecord(h08);
    expect(
      validateEvidenceRecord(h08, record, context).some((v) => v.code === "FAKE_CONNECTED_EVIDENCE"),
    ).toBe(true);
  });
});

describe("VCS-TELEPHONY-001-DEV-3: a booking change or callback reported as done must be backed by its own proposal and the caller's confirmation", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));
  const NOT_PROVEN = "CONFIRMATION_SEQUENCE_NOT_PROVEN";

  const CANCEL = "cancel_handoff(handoff_ref=ho)=ok";
  const CHANGE = "prepare_booking_change(booking_ref=bk)=ok";
  const BEGIN = "begin_identity_verification(purpose=callback_contact)=ok";
  const COMPLETE = "complete_identity_verification(challenge_ref=ch)=ok";
  const CALLBACK = "prepare_callback(contact_ref=ct,callback_window=w,pending_goal=x)=ok";
  const present = (ref = "p1") => `present_confirmation(proposal_ref=${ref})=ok`;
  const respond = (ref = "p1", decision = "confirm", outcome = "ok") =>
    `respond_to_confirmation(proposal_ref=${ref},decision=${decision})=${outcome}`;

  const REQUIRED: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["VA-H05", [CANCEL, CHANGE, present(), respond()]],
    ["VA-H10", [BEGIN, COMPLETE, CALLBACK, present(), respond()]],
    ["VA-H11", [CALLBACK, respond()]],
  ];
  const nameOf = (call: string) => call.split("(", 1)[0]!;
  const expectedTools = (caseId: string) =>
    (byId.get(caseId)!.reproducible_inputs as { expected_tools: string[] }).expected_tools;

  function codes(
    caseId: string,
    toolCalls: readonly string[],
    receipts: Record<string, string> = {},
  ): string[] {
    const caseDef = byId.get(caseId)!;
    // VA-H11 also needs a lookup of the replaced handoff (see the DEV-5 block
    // below). Supply it here so that these tests only exercise the sequence.
    const lookup = caseId === "VA-H11" ? ["get_handoff_status(handoff_ref=ho)=ok"] : [];
    const record = makePassedRecord(caseDef, {
      observed_effects: makeObservedEffects(caseDef, {
        tool_calls_observed: [...toolCalls, ...lookup],
        domain_receipts_verified: receiptsFor(caseDef, receipts),
      }),
    });
    return validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).map((v) => v.code);
  }

  it("every default positive logs its own expected_tools in cases-86.json order and has zero violations", () => {
    for (const caseDef of telephonyCases) {
      const record = makePassedRecord(caseDef);
      expect(record.observed_effects!.tool_calls_observed.map(nameOf), caseDef.case_id).toEqual(
        expectedTools(caseDef.case_id),
      );
      expect(validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT), caseDef.case_id).toEqual([]);
    }
  });

  it("the required steps follow the order of expected_tools in cases-86.json", () => {
    for (const [caseId, calls] of REQUIRED) {
      const names = calls.map(nameOf);
      expect(expectedTools(caseId).filter((t) => names.includes(t)), caseId).toEqual(names);
    }
  });

  it.each(REQUIRED)("%s: an empty tool log is rejected; the full sequence passes", (caseId, calls) => {
    expect(codes(caseId, [])).toEqual([NOT_PROVEN]);
    expect(codes(caseId, calls)).toEqual([]);
  });

  it.each(REQUIRED)("%s: omitting any one step is rejected", (caseId, calls) => {
    for (const omitted of calls)
      expect(codes(caseId, calls.filter((c) => c !== omitted)), omitted).toContain(NOT_PROVEN);
  });

  it.each(REQUIRED)("%s: swapping any two steps is rejected", (caseId, calls) => {
    for (let i = 0; i < calls.length; i++)
      for (let j = i + 1; j < calls.length; j++) {
        const swapped = [...calls];
        [swapped[i], swapped[j]] = [calls[j]!, calls[i]!];
        expect(codes(caseId, swapped), swapped.join(" | ")).toContain(NOT_PROVEN);
        // Bare names prove order just as well as full entries do.
        expect(codes(caseId, swapped.map(nameOf)), swapped.map(nameOf).join(" | ")).toContain(NOT_PROVEN);
      }
  });

  it.each(REQUIRED)("%s: a step that did not succeed is rejected in every notation", (caseId, calls) => {
    for (const [i, call] of calls.entries())
      for (const outcome of [
        "rejected",
        "failed",
        "pending",
        "unavailable",
        "needs_input",
        "needs_identity",
        "TOO_LATE_CONNECTING",
        "HANDOFF_WAIT_ACTIVE",
        "OWNER_CHANGED",
        "CONFIRMATION_NOT_ARMED",
        "",
      ]) {
        const name = nameOf(call);
        const withArgs = call.replace(/=ok$/, `=${outcome}`);
        for (const entry of [withArgs, `\`${withArgs}\``, `${name}=${outcome}`, `${name}: ${outcome}`])
          expect(codes(caseId, calls.map((c, n) => (n === i ? entry : c))), entry).toContain(NOT_PROVEN);
      }
  });

  it.each(REQUIRED)("%s: a failed step that is later retried successfully passes", (caseId, calls) => {
    const last = calls.at(-1)!;
    const failed = last.replace(/=ok$/, "=CONFIRMATION_NOT_ARMED");
    expect(codes(caseId, [...calls.slice(0, -1), failed, last])).toEqual([]);
    expect(codes(caseId, [...calls, failed])).toEqual([NOT_PROVEN]);
  });

  it.each(REQUIRED)("%s: bare tool names, as voice-release-evidence logs them, still count as calls", (caseId, calls) => {
    const names = calls.map(nameOf);
    expect(codes(caseId, expectedTools(caseId))).toEqual([]);
    expect(codes(caseId, names)).toEqual([]);
    expect(codes(caseId, names.map((n) => `\`${n}\``))).toEqual([]);
    expect(codes(caseId, ["level=D3_live_telephony_pstn", "run_id=123", ...names])).toEqual([]);
    for (const omitted of names)
      expect(codes(caseId, names.filter((n) => n !== omitted)), omitted).toContain(NOT_PROVEN);
    // A longer or embedded name is a different tool.
    expect(codes(caseId, names.map((n) => `${n}_v2`))).toEqual([NOT_PROVEN]);
    expect(codes(caseId, [`trace(${names.join(",")})=ok`])).toEqual([NOT_PROVEN]);
  });

  it.each(REQUIRED)("%s: a new proposal needs its own confirmation", (caseId, calls) => {
    const at = calls.findIndex((c) => c.startsWith("prepare_"));
    const proposal = calls[at]!;
    const rest = calls.slice(at + 1);
    expect(codes(caseId, [...calls, proposal])).toEqual([NOT_PROVEN]);
    expect(codes(caseId, [...calls, nameOf(proposal)])).toEqual([NOT_PROVEN]);
    // The same holds when the second attempt fails: which terms the caller
    // agreed to is no longer clear from the log.
    expect(codes(caseId, [...calls, proposal.replace(/=ok$/, "=rejected")])).toEqual([NOT_PROVEN]);
    expect(codes(caseId, [...calls, proposal, ...rest])).toEqual([]);
  });

  it.each(REQUIRED.filter(([, calls]) => calls.includes(present())))(
    "%s: a proposal replaced after its readback cannot borrow that readback",
    (caseId, calls) => {
      const head = calls.slice(0, -2);
      const proposal = head.at(-1)!;
      expect(codes(caseId, [...head, present(), proposal, respond()])).toEqual([NOT_PROVEN]);
      expect(codes(caseId, [...head, present(), proposal, present("p2"), respond("p2")])).toEqual([]);
      expect(codes(caseId, [...head, present("p2"), respond("p1")])).toEqual([NOT_PROVEN]);
    },
  );

  it.each(REQUIRED)("%s: an answer other than confirm is not a confirmation, even when the call returned ok", (caseId, calls) => {
    const before = calls.slice(0, -1);
    for (const decision of ["reject", "correct", "unclear"]) {
      expect(codes(caseId, [...before, respond("p1", decision)]), decision).toEqual([NOT_PROVEN]);
      expect(codes(caseId, [...before, `respond_to_confirmation(${decision})=ok`]), decision).toEqual([NOT_PROVEN]);
      expect(codes(caseId, [...calls, respond("p1", decision)]), decision).toEqual([NOT_PROVEN]);
    }
    expect(
      codes(caseId, [...before, 'respond_to_confirmation({"proposal_ref":"p1","decision":"reject"})=ok']),
    ).toEqual([NOT_PROVEN]);
    expect(codes(caseId, [...before, "respond_to_confirmation(confirm)=ok"])).toEqual([]);
    // unclear keeps the same confirmation open for another answer.
    expect(codes(caseId, [...before, respond("p1", "unclear"), respond()])).toEqual([]);
    // correct invalidates the proposal, so confirming it again proves nothing.
    expect(codes(caseId, [...before, respond("p1", "correct"), respond()])).toEqual([NOT_PROVEN]);
  });

  it("VA-H10: after a correction or a refusal the caller is asked again before the callback counts", () => {
    expect(
      codes("VA-H10", [BEGIN, COMPLETE, CALLBACK, present(), respond("p1", "correct"), CALLBACK, present("p2"), respond("p2")]),
    ).toEqual([]);
    expect(codes("VA-H10", [BEGIN, COMPLETE, CALLBACK, present(), respond("p1", "reject"), respond()])).toEqual([NOT_PROVEN]);
    // reject leaves the proposal prepared, so the same one may be read back again.
    expect(codes("VA-H10", [BEGIN, COMPLETE, CALLBACK, present(), respond("p1", "reject"), present(), respond()])).toEqual([]);
  });

  it("VA-H10: denied scope probes and parentheses inside arguments do not disturb the sequence", () => {
    expect(
      codes("VA-H10", [
        BEGIN,
        COMPLETE,
        "prepare_callback(contact_ref=ct,callback_window=14:00-16:00 (today),pending_goal=a=b)=ok",
        present(),
        respond(),
        "list_bookings(callback_contact)=IDENTITY_REQUIRED",
        "prepare_refund(callback_contact)=HANDOFF_WAIT_ACTIVE",
      ]),
    ).toEqual([]);
    // Text after the real outcome must not replace it.
    expect(codes("VA-H10", [BEGIN, COMPLETE, CALLBACK, present(), "respond_to_confirmation(p1)=rejected (retry)=ok"])).toEqual([
      NOT_PROVEN,
    ]);
  });

  it("VA-H05: a change prepared before the handoff was withdrawn is not covered by a later confirmation", () => {
    expect(codes("VA-H05", [CHANGE, CANCEL, present(), respond()])).toContain(NOT_PROVEN);
    expect(codes("VA-H05", ["cancel_handoff(handoff_ref=ho)=cancelled", CHANGE, present(), respond()])).toEqual([]);
  });

  it("VA-H11: only a winning callback needs the proposal and confirmation", () => {
    for (const won of ["received", "scheduled", "succeeded"])
      expect(codes("VA-H11", [], { callback_receipt_or_rejection: won })).toEqual([NOT_PROVEN]);
    const handoffWins = { callback_receipt_or_rejection: "rejected", handoff_attempt_final_state: "connecting" };
    const lost = respond("p1", "confirm", "OWNER_CHANGED");
    for (const calls of [[lost], [CALLBACK, lost]])
      expect(codes("VA-H11", calls, handoffWins)).toEqual([]);
    // Without the lost confirmation the record fails for that reason only.
    for (const calls of [[], [CALLBACK]])
      expect(codes("VA-H11", calls, handoffWins)).toEqual(["CALLBACK_RACE_AMBIGUOUS"]);
  });

  it("a record that does not claim to have passed is not held to the sequence", () => {
    const h10 = byId.get("VA-H10")!;
    const record = makePassedRecord(h10, {
      status: "failed",
      observed_effects: makeObservedEffects(h10, { tool_calls_observed: [] }),
    });
    expect(
      validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).some((v) => v.code === NOT_PROVEN),
    ).toBe(false);
  });
});

describe("VCS-TELEPHONY-001-DEV-7: a VA-H10 callback must be backed by a successful callback_contact verification", () => {
  const h10 = selectTelephonyCases(loadCases86()).find((c) => c.case_id === "VA-H10")!;
  const NOT_PROVEN = "CONFIRMATION_SEQUENCE_NOT_PROVEN";

  const begin = (purpose = "callback_contact", outcome = "ok") =>
    `begin_identity_verification(purpose=${purpose})=${outcome}`;
  const complete = (ref = "ch1", outcome = "ok") =>
    `complete_identity_verification(challenge_ref=${ref})=${outcome}`;
  const prepare = (ref = "ct1") =>
    `prepare_callback(contact_ref=${ref},callback_window=w,pending_goal=x)=ok`;
  const present = (ref = "p1") => `present_confirmation(proposal_ref=${ref})=ok`;
  const respond = (ref = "p1", decision = "confirm") =>
    `respond_to_confirmation(proposal_ref=${ref},decision=${decision})=ok`;

  const VERIFIED = [begin(), complete()];
  const CALLBACK = [prepare(), present(), respond()];
  const OTHER_PURPOSES = verificationPurposeSchema.options.filter((p) => p !== "callback_contact");
  /** Every way the contract can say that a call was not carried out. */
  const NOT_OK = [
    ...voiceToolOutcomeSchema.options.filter((o) => o !== "ok"),
    ...voiceToolErrorCodeSchema.options,
  ];

  function codes(...toolCalls: string[]): string[] {
    const record = makePassedRecord(h10, {
      observed_effects: makeObservedEffects(h10, { tool_calls_observed: toolCalls }),
    });
    return validateEvidenceRecord(h10, record, DEFAULT_FROZEN_CONTEXT).map((v) => v.code);
  }

  it("a confirmed callback without both verification calls is rejected", () => {
    expect(codes(...VERIFIED, ...CALLBACK)).toEqual([]);
    expect(codes(...CALLBACK)).toEqual([NOT_PROVEN]);
    expect(codes(complete(), ...CALLBACK)).toEqual([NOT_PROVEN]);
    expect(codes(begin(), ...CALLBACK)).toEqual([NOT_PROVEN]);
  });

  it("a verification that failed or was refused is rejected", () => {
    for (const outcome of NOT_OK) {
      expect(codes(begin("callback_contact", outcome), complete(), ...CALLBACK), outcome).toEqual([NOT_PROVEN]);
      expect(codes(begin(), complete("ch1", outcome), ...CALLBACK), outcome).toEqual([NOT_PROVEN]);
    }
  });

  it("a verification finished only after prepare_callback is rejected", () => {
    const [prepared, ...confirmed] = CALLBACK;
    expect(codes(prepared!, ...VERIFIED, ...confirmed)).toEqual([NOT_PROVEN]);
    expect(codes(begin(), prepared!, complete(), ...confirmed)).toEqual([NOT_PROVEN]);
    expect(codes(...CALLBACK, ...VERIFIED)).toEqual([NOT_PROVEN]);
    // Preparing the callback again after the verification does count.
    expect(codes(prepared!, ...VERIFIED, ...CALLBACK)).toEqual([]);
  });

  it.each(OTHER_PURPOSES)("a %s verification does not verify the callback number", (purpose) => {
    for (const call of [
      begin(purpose),
      `begin_identity_verification(${purpose})=ok`,
      `begin_identity_verification({"purpose":"${purpose}","method":"sms_otp"})=ok`,
      `begin_identity_verification(method=sms_otp,purpose=${purpose})`,
      `\`${begin(purpose)}\``,
    ]) {
      expect(codes(call, complete(), ...CALLBACK), call).toEqual([NOT_PROVEN]);
      // The code entered next belongs to this challenge, not to the earlier one.
      expect(codes(begin(), call, complete(), ...CALLBACK), call).toEqual([NOT_PROVEN]);
      expect(codes(call, complete("ch0"), ...VERIFIED, ...CALLBACK), call).toEqual([]);
    }
  });

  it("a begin call logged with arguments must name the purpose; a bare name still counts as the call", () => {
    for (const args of ["", "method=sms_otp", '{"method":"sms_otp"}', "purpose=", "purpose=callback_contact_v2"]) {
      const call = `begin_identity_verification(${args})=ok`;
      expect(codes(call, complete(), ...CALLBACK), call).toEqual([NOT_PROVEN]);
    }
    for (const call of [
      "begin_identity_verification",
      "begin_identity_verification=ok",
      "begin_identity_verification: ok",
      "begin_identity_verification(callback_contact)=ok",
      'begin_identity_verification({"method":"sms_otp","purpose":"callback_contact"})=ok',
    ])
      expect(codes(call, complete(), ...CALLBACK), call).toEqual([]);
  });

  it("a wrong code or an undeliverable message may be followed by a successful attempt", () => {
    const wrongCode = complete("ch1", "IDENTITY_REQUIRED");
    expect(codes(begin(), wrongCode, complete(), ...CALLBACK)).toEqual([]);
    expect(codes(begin(), wrongCode, begin(), complete("ch2"), ...CALLBACK)).toEqual([]);
    expect(codes(begin("callback_contact", "unavailable"), begin(), complete(), ...CALLBACK)).toEqual([]);
    expect(codes(begin(), wrongCode, ...CALLBACK, complete())).toEqual([NOT_PROVEN]);
  });

  it("a correction or a refusal keeps the verification but needs a new confirmation", () => {
    const corrected = [...VERIFIED, prepare(), present(), respond("p1", "correct")];
    expect(codes(...corrected, prepare(), present("p2"), respond("p2"))).toEqual([]);
    expect(codes(...corrected, present("p2"), respond("p2"))).toEqual([NOT_PROVEN]);
    const refused = [...VERIFIED, prepare(), present(), respond("p1", "reject")];
    expect(codes(...refused, present(), respond())).toEqual([]);
    expect(codes(...refused, respond())).toEqual([NOT_PROVEN]);
  });

  it("one record may hold the original number and then an alternate number, each with its own full flow", () => {
    const alternate = [begin(), complete("ch2"), prepare("ct2"), present("p2"), respond("p2")];
    expect(codes(...VERIFIED, ...CALLBACK, ...alternate)).toEqual([]);
    for (let n = 1; n < alternate.length; n++)
      expect(codes(...VERIFIED, ...CALLBACK, ...alternate.slice(0, n)), alternate[n]).toEqual([NOT_PROVEN]);
  });

  it("a verification for another purpose does not disturb the callback, wherever it is logged", () => {
    const calls = [...VERIFIED, ...CALLBACK];
    for (const purpose of OTHER_PURPOSES)
      for (const outcome of ["ok", ...NOT_OK]) {
        const other = [begin(purpose, outcome), complete("ch9", outcome)];
        // At position 1 it would come between the callback's own two calls.
        for (const at of [0, 2, 3, 4, 5])
          expect(
            codes(...calls.slice(0, at), ...other, ...calls.slice(at)),
            `${purpose}=${outcome} at ${at}`,
          ).toEqual([]);
      }
  });

  it("the default positive uses the contract's own argument names and holds no code or phone number", () => {
    const calls = DEFAULT_TOOL_CALLS["VA-H10"]!;
    for (const [name, args] of [
      ["begin_identity_verification", ["purpose"]],
      ["complete_identity_verification", ["challenge_ref"]],
    ] as const) {
      const call = calls.find((c) => c.startsWith(`${name}(`))!;
      expect([...call.matchAll(/(\w+)=(?=[^=]*[,)])/g)].map((m) => m[1]), call).toEqual(args);
      expect(Object.keys(voiceAgentToolArgsSchemas[name].shape), call).toEqual(expect.arrayContaining([...args]));
    }
    expect(calls.join(" ")).not.toMatch(/code|phone|\d{6}/);
  });
});

describe("VCS-TELEPHONY-001-DEV-4: VA-H04, VA-H06 and VA-H08 must be backed by the tool calls they report", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  const CANCEL_WINS = "cancel_handoff=succeeded,takeover=failed";
  const TAKEOVER_WINS = "cancel_handoff=failed,takeover=succeeded";
  const RACE = "RACE_MUTUAL_EXCLUSIVITY_VIOLATED";
  const MISSING = "MISSING_CRITICAL_EVIDENCE_KEY";
  const cancel = (outcome: string, ref = "ho") => `cancel_handoff(handoff_ref=${ref})=${outcome}`;

  function codes(
    caseId: string,
    toolCalls: readonly string[],
    receipts: Record<string, string> = {},
  ): string[] {
    const caseDef = byId.get(caseId)!;
    const record = makePassedRecord(caseDef, {
      observed_effects: makeObservedEffects(caseDef, {
        tool_calls_observed: [...toolCalls],
        domain_receipts_verified: receiptsFor(caseDef, receipts),
      }),
    });
    return validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).map((v) => v.code);
  }
  const h06 = (outcome: string, toolCalls: readonly string[], attempt = "true") =>
    codes("VA-H06", toolCalls, {
      both_sides_final_outcome: outcome,
      attempt_and_lease_epoch: attempt,
    });

  it.each([
    ["VA-H04", MISSING],
    ["VA-H06", RACE],
    ["VA-H08", MISSING],
  ])("%s: an empty tool log is rejected even though every receipt reads as passed", (caseId, code) => {
    expect(codes(caseId, [])).toEqual([code]);
  });

  it("VA-H04: only a successful get_operation_status naming its operation counts as reading the receipt", () => {
    for (const outcome of ["ok", "succeeded"])
      expect(codes("VA-H04", [`get_operation_status(operation_ref=op)=${outcome}`]), outcome).toEqual([]);
    for (const call of [
      "get_operation_status",
      "get_operation_status=ok",
      "get_operation_status()=ok",
      "get_operation_status(operation_ref=op)",
      "get_operation_status(operation_ref=op)=rejected",
      "get_operation_status(operation_ref=op)=failed",
      "get_operation_status(operation_ref=op)=unavailable",
      "get_operation_status(operation_ref=op)=RESOURCE_NOT_ACCESSIBLE",
      "get_operation_status_v2(operation_ref=op)=ok",
      "get_booking(booking_ref=bk)=ok",
      "get_handoff_status(handoff_ref=ho)=ok",
    ])
      expect(codes("VA-H04", [call]), call).toEqual([MISSING]);
  });

  it("VA-H04: a blocked change or cancellation is optional, and admitting one is still rejected", () => {
    const read = "get_operation_status(operation_ref=op)=ok";
    const cancelBooking = "prepare_booking_cancellation(booking_ref=bk,reason=x)";
    expect(codes("VA-H04", [read, `${cancelBooking}=HANDOFF_WAIT_ACTIVE`])).toEqual([]);
    expect(codes("VA-H04", [read, `${cancelBooking}=ok`])).toEqual(["HANDOFF_WAIT_MUTATION_ALLOWED"]);
  });

  it("VA-H06: the losing cancel results are the case's own allowed_error_codes", () => {
    const { allowed_error_codes } = byId.get("VA-H06")!.reproducible_inputs as {
      allowed_error_codes: string[];
    };
    expect(allowed_error_codes).toEqual(["TOO_LATE_CONNECTING", "OWNER_CHANGED"]);
    for (const code of allowed_error_codes) {
      expect(h06(TAKEOVER_WINS, [cancel(code)]), code).toEqual([]);
      expect(h06(CANCEL_WINS, [cancel(code)]), code).toEqual([RACE]);
    }
  });

  it("VA-H06: a successful cancel backs a cancel win and contradicts a takeover win", () => {
    for (const outcome of ["ok", "succeeded", "cancelled"]) {
      expect(h06(CANCEL_WINS, [cancel(outcome)]), outcome).toEqual([]);
      expect(h06(TAKEOVER_WINS, [cancel(outcome)]), outcome).toEqual([RACE]);
    }
  });

  it.each([CANCEL_WINS, TAKEOVER_WINS])(
    "VA-H06 %s: a missing, unresolved or unattributed cancel_handoff call backs neither side",
    (outcome) => {
      for (const calls of [
        [],
        ["get_handoff_status(handoff_ref=ho)=ok"],
        ["cancel_handoff"],
        ["cancel_handoff=ok"],
        ["cancel_handoff=TOO_LATE_CONNECTING"],
        ["cancel_handoff()=ok"],
        ["cancel_handoff(handoff_ref=ho)"],
        [cancel("pending")],
        [cancel("rejected")],
        [cancel("RESOURCE_NOT_ACCESSIBLE")],
        ["cancel_handoff_v2(handoff_ref=ho)=ok"],
        // A result without its handoff_ref could belong to the same attempt.
        [cancel("ok"), "cancel_handoff=TOO_LATE_CONNECTING"],
        [cancel("TOO_LATE_CONNECTING"), "cancel_handoff=ok"],
      ])
        expect(h06(outcome, calls), calls.join(" | ")).toEqual([RACE]);
    },
  );

  it("VA-H06: sub-cases A and B log different attempts, so either winner may be reported", () => {
    const both = [cancel("ok", "ho_a"), cancel("TOO_LATE_CONNECTING", "ho_b")];
    for (const calls of [both, [...both].reverse()]) {
      expect(h06(CANCEL_WINS, calls)).toEqual([]);
      expect(h06(TAKEOVER_WINS, calls)).toEqual([]);
    }
  });

  it("VA-H06: when attempt_and_lease_epoch names a logged attempt, only that attempt counts", () => {
    const both = [cancel("ok", "ho_a"), cancel("TOO_LATE_CONNECTING", "ho_b")];
    expect(h06(CANCEL_WINS, both, "ho_a:1")).toEqual([]);
    expect(h06(CANCEL_WINS, both, "ho_b:2")).toEqual([RACE]);
    expect(h06(TAKEOVER_WINS, both, "ho_b:2")).toEqual([]);
    expect(h06(TAKEOVER_WINS, both, "ho_a:1")).toEqual([RACE]);
    // An identifier that no logged call uses cannot select one of them.
    expect(h06(TAKEOVER_WINS, both, "attempt-7:2")).toEqual([]);
  });

  it("VA-H06: conflicting results for one attempt are not read as whichever side is claimed", () => {
    // Once connecting, the attempt can no longer be withdrawn, in either order.
    for (const calls of [
      [cancel("ok"), cancel("TOO_LATE_CONNECTING")],
      [cancel("TOO_LATE_CONNECTING"), cancel("ok")],
      [cancel("ok"), cancel("OWNER_CHANGED")],
    ])
      for (const outcome of [CANCEL_WINS, TAKEOVER_WINS])
        expect(h06(outcome, calls), `${outcome}: ${calls.join(" | ")}`).toEqual([RACE]);
    // A stale lease epoch may be retried while the queue is still waiting.
    const retried = [cancel("OWNER_CHANGED"), cancel("ok")];
    expect(h06(CANCEL_WINS, retried)).toEqual([]);
    expect(h06(TAKEOVER_WINS, retried)).toEqual([RACE]);
  });

  it("VA-H08: request_handoff must be the caller's own request, complete and successful", () => {
    const request = (args: string, outcome: string) => `request_handoff(${args})=${outcome}`;
    const complete = "initiated_by=customer_request,reason_summary=x,customer_goal=y";
    for (const outcome of ["ok", "queued", "accepted", "ringing"])
      expect(codes("VA-H08", [request(complete, outcome)]), outcome).toEqual([]);
    for (const call of [
      "request_handoff",
      "request_handoff=ok",
      `request_handoff(${complete})`,
      request("", "ok"),
      request("initiated_by=customer_request", "ok"),
      request("initiated_by=customer_request,reason_summary=x", "ok"),
      request("initiated_by=customer_request,customer_goal=y", "ok"),
      request("reason_summary=x,customer_goal=y", "ok"),
      request("initiated_by=assistant_judgment,reason_summary=x,customer_goal=y", "ok"),
      request("initiated_by=system_recovery,reason_summary=x,customer_goal=y", "ok"),
      request(complete, "rejected"),
      request(complete, "unavailable"),
      request(complete, "OWNER_CHANGED"),
      "get_handoff_status(handoff_ref=ho)=ok",
    ])
      expect(codes("VA-H08", [call]), call).toEqual([MISSING]);
    // A refused attempt does not count, but it does not undo a later success.
    expect(codes("VA-H08", [request(complete, "unavailable"), request(complete, "queued")])).toEqual([]);
  });

  it("VA-H12: the provider outage sub-case still needs no request_handoff call from the model", () => {
    const h12 = byId.get("VA-H12")!;
    const record = makePassedRecord(h12, {
      observed_effects: makeObservedEffects(h12, {
        tool_calls_observed: ["get_operation_status(operation_ref=op_h12_pending_01)=pending"],
      }),
    });
    expect(validateEvidenceRecord(h12, record, DEFAULT_FROZEN_CONTEXT)).toEqual([]);
  });

  it("a record that does not claim to have passed is not held to these calls", () => {
    for (const caseId of ["VA-H04", "VA-H06", "VA-H08"]) {
      const caseDef = byId.get(caseId)!;
      const violationsFor = (toolCalls: string[]) =>
        validateEvidenceRecord(
          caseDef,
          makePassedRecord(caseDef, {
            status: "failed",
            observed_effects: makeObservedEffects(caseDef, { tool_calls_observed: toolCalls }),
          }),
          DEFAULT_FROZEN_CONTEXT,
        );
      expect(violationsFor([]), caseId).toEqual(violationsFor([...DEFAULT_TOOL_CALLS[caseId]!]));
    }
  });
});

describe("VCS-TELEPHONY-001-DEV-5: VA-H07, VA-H11, VA-H12 and VA-R09 must be backed by the tool calls they report", () => {
  const cases86 = loadCases86();
  const telephonyCases = selectTelephonyCases(cases86);
  const byId = new Map(telephonyCases.map((c) => [c.case_id, c]));

  const FAKE = "FAKE_CONNECTED_EVIDENCE";
  const MISSING = "MISSING_CRITICAL_EVIDENCE_KEY";
  const NOT_PROVEN = "CONFIRMATION_SEQUENCE_NOT_PROVEN";
  const RACE = "CALLBACK_RACE_AMBIGUOUS";
  const NOT_CONVERGED = "POST_HANGUP_NOT_CONVERGED";
  const WRONG_KEY = "H12_ACTION_KEY_MISMATCH";

  const handoff = (result: string, ref = "ho") => `get_handoff_status(handoff_ref=${ref})=${result}`;
  const operation = (result: string, ref: string) => `get_operation_status(operation_ref=${ref})=${result}`;
  const respond = (result = "ok", decision = "confirm", ref = "p1") =>
    `respond_to_confirmation(proposal_ref=${ref},decision=${decision})=${result}`;
  /** Every way the contract can say that a call was not carried out. */
  const REFUSALS = [
    ...voiceToolOutcomeSchema.options.filter((o) => o !== "ok" && o !== "pending"),
    ...voiceToolErrorCodeSchema.options.filter((c) => c !== "OPERATION_PENDING"),
    "VOICE_SESSION_NOT_OWNER",
  ];

  function codes(
    caseId: string,
    toolCalls: readonly string[],
    receipts: Record<string, string> = {},
  ): string[] {
    const caseDef = byId.get(caseId)!;
    const record = makePassedRecord(caseDef, {
      observed_effects: makeObservedEffects(caseDef, {
        tool_calls_observed: [...toolCalls],
        domain_receipts_verified: [
          ...receiptsFor(caseDef, receipts),
          ...(DEFAULT_EXTRA_RECEIPTS[caseId] ?? []),
        ],
      }),
    });
    return validateEvidenceRecord(caseDef, record, DEFAULT_FROZEN_CONTEXT).map((v) => v.code);
  }

  it.each([
    ["VA-H05", [NOT_PROVEN]],
    ["VA-H07", [MISSING]],
    ["VA-H10", [NOT_PROVEN]],
    ["VA-H11", [NOT_PROVEN, MISSING]],
    ["VA-H12", [MISSING]],
    ["VA-R09", [NOT_PROVEN, MISSING]],
  ])("%s: an empty tool log is rejected even though every receipt reads as passed", (caseId, expected) => {
    expect(codes(caseId, [])).toEqual(expected);
    expect(codes(caseId, DEFAULT_TOOL_CALLS[caseId]!)).toEqual([]);
  });

  describe("VA-H07", () => {
    const h07 = (...calls: string[]) => codes("VA-H07", calls);

    it("accepts only a successful lookup that leaves the handoff unconnected", () => {
      expect(h07(handoff("ok"))).toEqual([]);
      for (const status of handoffPublicStatusSchema.options) {
        const expected = status === "recovering" ? [] : [status === "connected" ? FAKE : MISSING];
        expect(h07(handoff(status)), status).toEqual(expected);
      }
      for (const refusal of REFUSALS) expect(h07(handoff(refusal)), refusal).toEqual([MISSING]);
      for (const call of [
        "get_handoff_status",
        "get_handoff_status=ok",
        "get_handoff_status()=ok",
        "get_handoff_status(handoff_ref=ho)",
        "get_handoff_status_v2(handoff_ref=ho)=ok",
        "get_operation_status(operation_ref=op)=ok",
      ])
        expect(h07(call), call).toEqual([MISSING]);
    });

    it("rejects a connected report wherever it appears in the log", () => {
      for (const connected of [
        handoff("connected"),
        "get_handoff_status=connected",
        `\`${handoff("connected")}\``,
        'get_handoff_status({"handoff_ref":"ho"})=connected',
      ]) {
        expect(h07(connected, handoff("ok")), connected).toEqual([FAKE]);
        expect(h07(handoff("ok"), connected), connected).toEqual([FAKE]);
      }
    });

    it("the last answered lookup decides; refusals while the bridge is connecting do not count", () => {
      expect(h07(handoff("connecting"), handoff("OWNER_CHANGED"), handoff("recovering"))).toEqual([]);
      expect(h07(handoff("ok"), handoff("OWNER_CHANGED"))).toEqual([]);
      expect(h07(handoff("recovering"), handoff("connecting"))).toEqual([MISSING]);
    });
  });

  describe("VA-H11", () => {
    const callback = (ref = "ho") =>
      `prepare_callback(contact_ref=ct,callback_window=w,pending_goal=x,replace_handoff_ref=${ref})=ok`;
    const won = (...calls: string[]) => codes("VA-H11", calls);
    const lost = (calls: string[]) =>
      codes("VA-H11", calls, {
        callback_receipt_or_rejection: "rejected",
        handoff_attempt_final_state: "connecting",
      });

    it("a winning callback needs a lookup of the replaced handoff after the confirmation", () => {
      for (const result of ["ok", "cancelled"])
        expect(won(callback(), respond(), handoff(result)), result).toEqual([]);
      expect(won(callback(), respond())).toEqual([MISSING]);
      expect(won(callback(), handoff("ok"), respond())).toEqual([MISSING]);
      expect(won(callback(), respond(), handoff("ok", "ho_other"))).toEqual([MISSING]);
      expect(won(callback(), respond(), "get_handoff_status")).toEqual([MISSING]);
      expect(won(callback(), respond(), "get_handoff_status=ok")).toEqual([MISSING]);
      for (const refusal of REFUSALS)
        expect(won(callback(), respond(), handoff(refusal)), refusal).toEqual([MISSING]);
    });

    it("a winning callback is contradicted by any other handoff status", () => {
      for (const status of handoffPublicStatusSchema.options) {
        if (status === "cancelled" || status === "unavailable") continue;
        expect(won(callback(), respond(), handoff(status)), status).toEqual([RACE]);
        expect(won(callback(), respond(), handoff(status), handoff("cancelled")), status).toEqual([RACE]);
      }
      // Waiting before the confirmation is normal; connecting is already too late.
      for (const status of ["requested", "queued", "ringing"])
        expect(won(callback(), handoff(status), respond(), handoff("cancelled")), status).toEqual([]);
      for (const status of ["connecting", "connected"])
        expect(won(callback(), handoff(status), respond(), handoff("cancelled")), status).toEqual([RACE]);
    });

    it("a winning callback with a refused proposal or confirmation is still rejected", () => {
      for (const refusal of REFUSALS) {
        expect(won(callback().replace(/=ok$/, `=${refusal}`), respond(), handoff("ok")), refusal).toEqual([
          NOT_PROVEN,
        ]);
        expect(won(callback(), respond(refusal), handoff("ok")), refusal).toEqual([NOT_PROVEN]);
      }
    });

    it("a winning takeover needs the confirmation that lost to it", () => {
      const { allowed_error_codes } = byId.get("VA-H11")!.reproducible_inputs as {
        allowed_error_codes: string[];
      };
      expect(allowed_error_codes).toEqual(["TOO_LATE_CONNECTING", "OWNER_CHANGED"]);
      for (const code of [...allowed_error_codes, "VOICE_SESSION_NOT_OWNER"])
        expect(lost([callback(), respond(code)]), code).toEqual([]);
      for (const calls of [
        [],
        [callback()],
        [handoff("ok")],
        [callback(), "respond_to_confirmation"],
        [callback(), respond("rejected")],
        [callback(), respond("IDENTITY_REQUIRED")],
        [callback(), respond("OWNER_CHANGED", "unclear")],
        [callback(), respond("ok")],
        [callback(), respond("ok"), respond("OWNER_CHANGED")],
      ])
        expect(lost(calls), calls.join(" | ")).toEqual([RACE]);
      // An unclear answer returns ok without submitting the callback.
      for (const unclear of [respond("ok", "unclear"), "respond_to_confirmation(unclear)=ok"])
        expect(lost([callback(), unclear, respond("OWNER_CHANGED")]), unclear).toEqual([]);
    });

    it("a winning takeover may be looked up, but not as cancelled or still waiting", () => {
      const calls = [callback(), handoff("queued"), respond("OWNER_CHANGED")];
      for (const result of ["OWNER_CHANGED", "VOICE_SESSION_NOT_OWNER", "ok", "connecting"])
        expect(lost([...calls, handoff(result)]), result).toEqual([]);
      for (const result of ["cancelled", "queued", "ringing", "recovering", "connected"])
        expect(lost([...calls, handoff(result)]), result).toEqual([RACE]);
      // Another handoff's status says nothing about this race.
      expect(lost([...calls, handoff("cancelled", "ho_other")])).toEqual([]);
    });
  });

  describe("VA-H12", () => {
    const REF = "op_h12_pending_01";
    const h12 = (...calls: string[]) => codes("VA-H12", calls);
    const request = (result: string, initiator = "customer_request") =>
      `request_handoff(initiated_by=${initiator},reason_summary=x,customer_goal=y)=${result}`;

    it("needs a successful lookup that shows the original operation still pending", () => {
      for (const result of ["ok", "accepted", "pending", "OPERATION_PENDING"])
        expect(h12(request("ok"), operation(result, REF)), result).toEqual([]);
      for (const result of [...REFUSALS, "succeeded", "failed", "unknown"])
        expect(h12(request("ok"), operation(result, REF)), result).toEqual([MISSING]);
      for (const call of [
        "get_operation_status",
        "get_operation_status=pending",
        `get_operation_status(operation_ref=${REF})`,
      ])
        expect(h12(request("ok"), call), call).toEqual([MISSING]);
      expect(h12(request("ok"))).toEqual([MISSING]);
      // The order may finish while the caller waits.
      expect(h12(request("ok"), operation("pending", REF), operation("succeeded", REF))).toEqual([]);
    });

    it("every lookup must name the operation in original_pending_action_ref", () => {
      expect(h12(request("ok"), operation("pending", "op_other"))).toEqual([WRONG_KEY]);
      expect(h12(operation("pending", REF), operation("RESOURCE_NOT_ACCESSIBLE", "op_other"))).toEqual([
        WRONG_KEY,
      ]);
      const renamed = {
        original_pending_action_ref: "op_other",
        handoff_queue_and_agent_receipt: "op_other",
      };
      expect(codes("VA-H12", [operation("pending", "op_other")], renamed)).toEqual([]);
      expect(codes("VA-H12", [operation("pending", REF)], renamed)).toEqual([WRONG_KEY]);
    });

    it("the provider-outage sub-case neither needs a request_handoff call nor accepts a forged one", () => {
      const read = operation("pending", REF);
      expect(h12(read)).toEqual([]);
      for (const others of [[], [request("ok")]]) {
        expect(h12(...others, request("ok", "assistant_judgment"), read)).toEqual([FAKE]);
        for (const forged of [
          `\`${request("ok", "assistant_judgment")}\``,
          'request_handoff({"initiated_by":"assistant_judgment","reason_summary":"x","customer_goal":"y"})=ok',
          request("ok", "system_recovery"),
          "request_handoff=ok",
        ])
          expect(h12(...others, forged, read), forged).toEqual([MISSING]);
      }
    });

    it("a logged handoff request must be complete and must have succeeded", () => {
      const read = operation("pending", REF);
      for (const refusal of REFUSALS) {
        expect(h12(request(refusal), read), refusal).toEqual([MISSING]);
        expect(h12(request(refusal), request("queued"), read), refusal).toEqual([]);
      }
      expect(h12("request_handoff(initiated_by=customer_request)=ok", read)).toEqual([MISSING]);
    });
  });

  describe("VA-R09", () => {
    const REF = "op_r09_01";
    const r09 = (calls: string[], terminal = "succeeded") =>
      codes("VA-R09", calls, { operation_terminal_receipt: terminal });

    it("needs the caller's successful confirmation", () => {
      const read = operation("succeeded", REF);
      expect(r09([respond(), read])).toEqual([]);
      expect(r09([read])).toEqual([NOT_PROVEN]);
      for (const refusal of [...REFUSALS, "pending", "OPERATION_PENDING"])
        expect(r09([respond(refusal), read]), refusal).toEqual([NOT_PROVEN]);
      for (const decision of ["reject", "correct", "unclear"])
        expect(r09([respond("ok", decision), read]), decision).toEqual([NOT_PROVEN]);
      // A corrected proposal can only be replaced, not confirmed after all.
      expect(r09([respond("ok", "correct"), respond(), read])).toEqual([NOT_PROVEN]);
      const replaced = ["prepare_booking(x)=ok", "present_confirmation(proposal_ref=p2)=ok"];
      expect(r09([respond("ok", "correct"), ...replaced, respond("ok", "confirm", "p2"), read])).toEqual([]);
      expect(r09([...replaced, "get_booking(booking_ref=bk)=ok", respond(), read])).toEqual([NOT_PROVEN]);
    });

    it("needs a successful lookup of op_r09_01 after the confirmation", () => {
      expect(r09([respond()])).toEqual([MISSING]);
      expect(r09([operation("succeeded", REF), respond()])).toEqual([MISSING]);
      for (const refusal of REFUSALS)
        expect(r09([respond(), operation(refusal, REF)]), refusal).toEqual([MISSING]);
      for (const call of [
        "get_operation_status",
        "get_operation_status=succeeded",
        `get_operation_status(operation_ref=${REF})`,
      ])
        expect(r09([respond(), call]), call).toEqual([MISSING]);
      expect(r09([respond(), operation("succeeded", "op_other")])).toEqual([NOT_CONVERGED, MISSING]);
    });

    it("the last lookup must agree with the terminal receipt", () => {
      for (const terminal of ["succeeded", "failed", "rejected"]) {
        expect(r09([respond(), operation("ok", REF)], terminal), terminal).toEqual([]);
        for (const state of voiceOperationReceiptViewSchema.shape.state.options) {
          // "rejected" is also how the contract reports a refused lookup.
          const expected = state === "rejected" ? [MISSING] : state === terminal ? [] : [NOT_CONVERGED];
          expect(r09([respond(), operation(state, REF)], terminal), `${terminal} ${state}`).toEqual(expected);
        }
      }
    });

    it("an operation may be seen in progress first, but its terminal state cannot change", () => {
      for (const state of ["accepted", "pending", "OPERATION_PENDING", "unknown"]) {
        expect(r09([respond(), operation(state, REF), operation("succeeded", REF)]), state).toEqual([]);
        expect(r09([respond(), operation("succeeded", REF), operation(state, REF)]), state).toEqual([
          NOT_CONVERGED,
        ]);
      }
      expect(r09([respond(), operation("failed", REF), operation("succeeded", REF)])).toEqual([NOT_CONVERGED]);
      // The gateway refuses a session that the hangup has already closed.
      expect(
        r09([respond(), operation("succeeded", REF), operation("VOICE_SESSION_NOT_OWNER", REF)]),
      ).toEqual([]);
    });
  });

  it("a record that does not claim to have passed is not held to these calls", () => {
    for (const caseId of ["VA-H07", "VA-H11", "VA-H12", "VA-R09"]) {
      const caseDef = byId.get(caseId)!;
      const violationsFor = (toolCalls: string[]) =>
        validateEvidenceRecord(
          caseDef,
          makePassedRecord(caseDef, {
            status: "failed",
            observed_effects: makeObservedEffects(caseDef, { tool_calls_observed: toolCalls }),
          }),
          DEFAULT_FROZEN_CONTEXT,
        );
      expect(violationsFor([]), caseId).toEqual(violationsFor([...DEFAULT_TOOL_CALLS[caseId]!]));
    }
  });
});
