import { createHash } from "node:crypto";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import plan from "../../fixtures/voice-customer-service/stratified-corpus-plan.json";
import { expect, it } from "vitest";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import {
  reconcileLangGeoEvidence,
  type ArtifactReceipt,
  type EvidenceArtifact,
  type FrozenCandidate,
} from "./reconcile";

const originals = initial.records.filter(
  (row) => row.full_acceptance_owner === "VCS-LANGGEOQA-001",
);

it("joins the original 19 records to exactly M01–08 and G01–11", () => {
  const { cases, denominator, ledgerGaps } = reconcileLangGeoEvidence();
  const ids = cases.map((item) => item.caseId);
  expect(denominator).toBe(19);
  expect(ledgerGaps).toEqual(["frozen_candidate"]);
  expect(ids.filter((id) => /^VA-M0[1-8]$/.test(id))).toHaveLength(8);
  expect(ids.filter((id) => /^VA-G(0[1-9]|1[01])$/.test(id))).toHaveLength(11);
  expect(new Set(ids).size).toBe(19);
  expect(ids.sort()).toEqual(originals.map((row) => row.case_id).sort());
  for (const item of cases) {
    expect(item.status).toBe("not_run");
    expect(item.requiredLevels).toEqual(
      originals.find((row) => row.case_id === item.caseId)
        ?.required_evidence_levels,
    );
  }
});

it("retains every layer including M05 without D2 and G08/G11 without PSTN", () => {
  const { cases } = reconcileLangGeoEvidence();
  const requiring = (level: string) =>
    cases
      .filter((item) => item.requiredLevels.includes(level))
      .map((item) => item.caseId);
  expect(requiring("D1_contract_unit")).toHaveLength(14);
  expect(requiring("D1_real_db")).toEqual([
    "VA-G03",
    "VA-G08",
    "VA-G09",
    "VA-G11",
  ]);
  expect(requiring("D2_formal_composition_live_provider")).toHaveLength(18);
  expect(requiring("D3_live_telephony_pstn")).toHaveLength(17);
  expect(requiring("D3_human_audio_stratified")).toHaveLength(15);
  expect(
    cases.find((item) => item.caseId === "VA-M05")?.requiredLevels,
  ).toEqual(["D3_live_telephony_pstn", "D3_human_audio_stratified"]);
});

const denominators = {
  understanding: 17,
  output: 17,
  critical_readback: 8,
  location: 18,
  pickup_qualification: 13,
};

it("reports the untouched ledger as entirely unexecuted, without treating scripts as measured inputs", () => {
  const before = structuredClone(initial);
  const result = reconcileLangGeoEvidence(initial);
  expect(result).toMatchObject({
    frozenCandidateSha: null,
    reported: {
      not_run: 19,
      passed: 0,
      failed: 0,
      blocked: 0,
      not_applicable: 0,
    },
    passed: 0,
    unresolved: 19,
    complete: false,
    full_service_still_unverified: true,
  });
  for (const item of result.cases) {
    expect(item.missingLevels).toEqual(item.requiredLevels);
    expect(item.source).toBe("missing");
    expect(item.gaps).toContain("status:not_run");
  }
  expect(result.metrics).toEqual(
    Object.entries(denominators).map(([metric, applicable]) => ({
      metric,
      applicable,
      measured: 0,
      passed: 0,
      missing: applicable,
    })),
  );
  expect(result.bySource.find((g) => g.source === "missing")?.metrics).toEqual(
    result.metrics,
  );
  expect(result.byLanguage.map((g) => g.language)).toEqual([
    ...plan.mandatory_language_strata.map((s) => s.stratum_id),
    "multi_stratum_cohort",
  ]);
  expect(initial).toEqual(before);
});

// Simulate only the externally verified artifact reader. The receipts,
// ratings, digests and all nominally human inputs are synthetic controls.
function control() {
  const store = new Map<string, ArtifactReceipt>();
  const frozen: FrozenCandidate = {
    sha: "a".repeat(40),
    manifestRef: "urn:test:freeze",
    providerProfileVersion: "test-profile",
    promptVersion: "test-prompt",
    resolveArtifact: (_id, _kind, ref) => store.get(ref),
  };
  const records = structuredClone(originals).map((original) => {
    const id = original.case_id;
    const spec = catalog.cases.find((item) => item.case_id === id)!;
    const levels = original.required_evidence_levels;
    const phone = levels.includes("D3_live_telephony_pstn");
    const human = levels.includes("D3_human_audio_stratified");
    const db = levels.includes("D1_real_db");
    const native = id === "VA-M06";
    const artifacts: EvidenceArtifact[] = [];
    function add(
      kind: string,
      detail: Partial<ArtifactReceipt> = {},
      suffix = "",
    ) {
      const immutable_ref = `urn:test:${id}:${kind}${suffix}`;
      const sha256 = createHash("sha256").update(immutable_ref).digest("hex");
      store.set(immutable_ref, {
        case_id: id,
        candidate_sha: frozen.sha,
        kind,
        sha256,
        ...detail,
      });
      artifacts.push({
        kind,
        immutable_ref,
        sha256,
        pii_redacted: true,
        storage_tier: "controlled_external_evidence_store",
      });
      return sha256;
    }
    const caller = phone ? add("controlled_audio_recording") : null;
    const replay = id === "VA-G08";
    add("tool_execution_trace", {
      critical_evidence_keys: [...spec.critical_evidence_keys],
      evidence_levels: levels.filter(
        (level) => level === "D1_contract_unit" || level.startsWith("D2_"),
      ),
      provenance: {
        synthetic_or_human: phone || replay ? "human" : "synthetic",
        modality_origin: phone
          ? "human_pstn_recording"
          : replay
            ? "human_studio_recording"
            : "synthetic_text_script",
        replay,
        real_human_audio_acquired: phone || replay,
        consent_and_license_status: "urn:test:authorization",
        annotation_status: human
          ? "adjudicated_dual_rater"
          : "spec_complete_no_audio_required",
        partition: "final_holdout",
        audio_sha256: caller,
      },
      measurements: { location: true, pickup_qualification: true },
    });
    if (db) add("db_receipt_snapshot", { evidence_levels: ["D1_real_db"] });
    if (phone)
      add("media_handoff_proof", {
        evidence_levels: ["D3_live_telephony_pstn"],
        measurements: {
          critical_readback: true,
          ...(!human && { understanding: true, output: true }),
        },
      });
    if (human)
      add("human_rater_sheet", {
        evidence_levels: ["D3_human_audio_stratified"],
        measurements: { understanding: true, output: true },
        audio_sha256: native
          ? add("controlled_audio_recording", {}, ":output")
          : caller!,
        raters: ["r1", "r2"].map((reviewer_id) => ({
          reviewer_id,
          qualification: spec.required_environment.human_evaluator,
          double_blind: true,
          ...(native && {
            intelligibility: 5,
            naturalness: 4,
            critical_content_fidelity: 5,
            critical_distortion: false,
          }),
        })),
        ...(id === "VA-M05" && {
          strata: plan.mandatory_language_strata.map((s) => ({
            stratum_id: s.stratum_id,
            human_samples: s.min_holdout_samples_required,
            distinct_speakers: s.min_distinct_speakers_required,
            minimum_raters_per_sample: 2,
            excluded_samples_count: 0,
          })),
        }),
      });
    return {
      ...original,
      status: "passed",
      candidate_sha: frozen.sha,
      executed_at: "2026-12-10T10:00:00Z",
      scope: {
        product_ref: spec.reproducible_inputs.session_setup.product_scope,
        line_ref: phone ? "test-line" : null,
        language_stratum: spec.stratification.language_stratum,
        provider_profile_version: frozen.providerProfileVersion,
        prompt_version: frozen.promptVersion,
        tool_schema_version: catalog.tool_contract_version,
      },
      evidence_levels: [...levels].reverse(),
      evidence_class: human
        ? "human_audio_eval"
        : phone
          ? "live_pstn_telephony"
          : "live_provider",
      artifacts,
      observed_effects: {
        dialogue_summary: "test summary",
        tool_calls_observed: spec.reproducible_inputs.expected_tools.slice(),
        domain_receipts_verified: db ? ["test db"] : [],
        media_and_handoff_verified: phone ? "test timeline" : null,
        negative_assertions_checked: spec.negative_cases.slice(),
        discrepancies: [] as string[],
      },
      reviewer: {
        reviewer_id: "test-reviewer",
        review_role: native
          ? "native_taiwanese_rater"
          : id === "VA-G11"
            ? "independent_agent_reviewer"
            : "human_domain_evaluator",
        reviewed_at: "2026-12-10T10:15:00Z",
        verdict: "approved",
      },
      full_service_still_unverified: false,
    };
  });
  const ledger = {
    frozen_candidate_f_sha: frozen.sha,
    frozen_candidate_f_manifest_ref: frozen.manifestRef,
    records,
  };
  return {
    frozen,
    ledger,
    row: (id: string) => records.find((r) => r.case_id === id)!,
    receipt: (id: string, kind: string) => store.get(`urn:test:${id}:${kind}`)!,
    report: () => reconcileLangGeoEvidence(ledger, frozen),
  };
}

it("matches a complete synthetic control without authorizing external acceptance", () => {
  const { ledger, report } = control();
  ledger.records.reverse();
  const before = structuredClone(ledger);
  const result = report();
  expect(result.cases.filter((r) => !r.passed)).toEqual([]);
  expect(result).toMatchObject({
    denominator: 19,
    passed: 19,
    unresolved: 0,
    complete: true,
    full_service_still_unverified: true,
    ledgerGaps: [],
  });
  for (const item of result.metrics) {
    const expected = denominators[item.metric];
    expect(item).toMatchObject({
      applicable: expected,
      measured: expected,
      passed: expected,
      missing: 0,
    });
    expect(
      result.byLanguage
        .flatMap((group) => group.bySource)
        .flatMap((group) => group.metrics)
        .filter((m) => m.metric === item.metric)
        .reduce((total, m) => total + m.passed, 0),
    ).toBe(expected);
  }
  const mandarin = result.byLanguage.find(
    (g) => g.language === "cmn_tw_mandarin",
  )!;
  expect(
    mandarin.bySource.map((g) => [
      g.source,
      g.metrics.find((m) => m.metric === "location")!.passed,
    ]),
  ).toEqual([
    ["human", 8],
    ["synthetic", 1],
    ["replay", 1],
    ["missing", 0],
  ]);
  expect(ledger).toEqual(before);
});
