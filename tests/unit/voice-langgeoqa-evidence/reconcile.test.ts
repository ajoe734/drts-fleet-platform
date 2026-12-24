import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  voiceToolErrorCodeSchema,
  voiceToolOutcomeSchema,
} from "../../../packages/contracts/src/voice-agent-tools";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import plan from "../../fixtures/voice-customer-service/stratified-corpus-plan.json";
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
    isConsentCurrent: (id, digest, license) =>
      store.get(`urn:test:${id}:controlled_audio_recording`)?.sha256 ===
        digest && license === "urn:test:authorization",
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
    const replay = id === "VA-G08";
    const caller = phone || replay ? add("controlled_audio_recording") : null;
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
        tool_calls_observed: formalToolCallsFor(
          id,
          spec.reproducible_inputs.expected_tools,
        ),
        domain_receipts_verified: db ? ["test db"] : [],
        media_and_handoff_verified: phone ? "test timeline" : null,
        negative_assertions_checked: spec.negative_cases.map(
          (_, index) => `negative_${index + 1}=pass`,
        ),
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

type Control = ReturnType<typeof control>;
type Mutation = (test: Control) => void;
const trace = "tool_execution_trace";
const sheet = "human_rater_sheet";
const media = "media_handoff_proof";
const m1 = "VA-M01";
const m6 = "VA-M06";
const g3 = "VA-G03";

const defects: [string, string, Mutation][] = [
  [
    "missing_record",
    m1,
    ({ ledger }) => {
      ledger.records = ledger.records.filter((row) => row.case_id !== m1);
    },
  ],
  [
    "duplicate_record",
    m1,
    ({ ledger, row }) => {
      ledger.records.push({
        ...row(m1),
        full_acceptance_owner: "VCS-JOURNEYQA-001",
        candidate_sha: "b".repeat(40),
      });
    },
  ],
  [
    "owner",
    m1,
    ({ row }) => {
      row(m1).full_acceptance_owner = "VCS-JOURNEYQA-001";
    },
  ],
  [
    "requirement_ids",
    m1,
    ({ row }) => {
      row(m1).requirement_ids.pop();
    },
  ],
  [
    "required_evidence_levels",
    g3,
    ({ row }) => {
      row(g3).required_evidence_levels.splice(1, 1);
    },
  ],
  [
    "candidate_sha",
    m1,
    ({ row }) => {
      row(m1).candidate_sha = "b".repeat(40);
    },
  ],
  [
    "execution_scope",
    g3,
    ({ row }) => {
      row(g3).scope.line_ref = null;
    },
  ],
  [
    "execution_scope",
    m1,
    ({ row }) => {
      row(m1).scope.language_stratum = "nan_tw_taiwanese";
    },
  ],
  [
    "execution_scope",
    m1,
    ({ row }) => {
      row(m1).scope.prompt_version = "previous";
    },
  ],
  [
    "execution_scope",
    m1,
    ({ row }) => {
      row(m1).scope.provider_profile_version = "previous";
    },
  ],
  [
    "execution_scope",
    m1,
    ({ row }) => {
      row(m1).scope.tool_schema_version = "previous";
    },
  ],
  [
    "evidence_class",
    g3,
    ({ row }) => {
      row(g3).evidence_class = "contract_unit";
    },
  ],
  [
    "reviewer",
    m6,
    ({ row }) => {
      row(m6).reviewer.review_role = "independent_agent_reviewer";
    },
  ],
  [
    "reviewer",
    "VA-G08",
    ({ row }) => {
      row("VA-G08").reviewer.review_role = "release_operator";
    },
  ],
  [
    "observed_effects",
    g3,
    ({ row }) => {
      row(g3).observed_effects.domain_receipts_verified = [];
    },
  ],
  [
    "observed_effects",
    g3,
    ({ row }) => {
      row(g3).observed_effects.media_and_handoff_verified = null;
    },
  ],
  [
    "still_unverified",
    g3,
    ({ row }) => {
      row(g3).full_service_still_unverified = true;
    },
  ],
  [
    "discrepancies",
    g3,
    ({ row }) => {
      row(g3).observed_effects.discrepancies.push("wrong pickup");
    },
  ],
  [
    "status:not_run",
    m1,
    ({ row }) => {
      row(m1).status = "not_run";
    },
  ],
  [
    "artifact:tool_execution_trace",
    m1,
    ({ row }) => {
      row(m1).artifacts.push(row(m1).artifacts.find((r) => r.kind === trace)!);
    },
  ],
  [
    "artifact:controlled_audio_recording",
    m1,
    ({ row }) => {
      row(m1).artifacts[0]!.storage_tier = "repo_redacted_summary";
    },
  ],
  [
    "artifact:controlled_audio_recording",
    m1,
    ({ row }) => {
      row(m1).artifacts[0]!.sha256 = "0".repeat(64);
    },
  ],
  [
    "artifact:controlled_audio_recording",
    m1,
    ({ row }) => {
      row(m1).artifacts[0] = row("VA-M02").artifacts[0]!;
    },
  ],
  [
    "artifact:controlled_audio_recording",
    m1,
    ({ row }) => {
      row(m1).artifacts[0]!.immutable_ref = "urn:test:unknown";
    },
  ],
  [
    "artifact:human_rater_sheet",
    m1,
    ({ receipt }) => {
      receipt(m1, sheet).candidate_sha = "b".repeat(40);
    },
  ],
  [
    "critical:raw_audio_ref",
    m1,
    ({ receipt }) => {
      receipt(m1, trace).critical_evidence_keys = ["candidate_version"];
    },
  ],
  [
    "provenance",
    m1,
    ({ receipt }) => {
      delete receipt(m1, trace).provenance;
    },
  ],
  [
    "provenance",
    m1,
    ({ receipt }) => {
      receipt(m1, trace).provenance!.partition = "dev_tuning";
    },
  ],
  [
    "provenance",
    m1,
    ({ receipt }) => {
      receipt(m1, trace).provenance!.annotation_status =
        "annotated_single_rater";
    },
  ],
  [
    "provenance",
    m1,
    ({ receipt }) => {
      receipt(m1, trace).provenance!.real_human_audio_acquired = false;
    },
  ],
  [
    "provenance",
    m1,
    ({ receipt }) => {
      receipt(m1, trace).provenance!.consent_and_license_status = " ";
    },
  ],
  [
    "rated_audio",
    m6,
    ({ receipt }) => {
      receipt(m6, sheet).audio_sha256 = receipt(
        m6,
        trace,
      ).provenance!.audio_sha256!;
    },
  ],
  [
    "dual_raters",
    m1,
    ({ receipt }) => {
      receipt(m1, sheet).raters = receipt(m1, sheet).raters!.slice(0, 1);
    },
  ],
  [
    "dual_raters",
    m1,
    ({ receipt }) => {
      receipt(m1, sheet).raters![1]!.reviewer_id = " r1 ";
    },
  ],
  [
    "dual_raters",
    m6,
    ({ receipt }) => {
      receipt(m6, sheet).raters![0]!.qualification =
        "required_taiwanese_bilingual_dual_rater";
    },
  ],
  [
    "dual_raters",
    "VA-G01",
    ({ receipt }) => {
      receipt("VA-G01", sheet).raters![0]!.double_blind = false;
    },
  ],
  [
    "output_rubric",
    m6,
    ({ receipt }) => {
      delete receipt(m6, sheet).raters![0]!.naturalness;
    },
  ],
  [
    "failed:output",
    m6,
    ({ receipt }) => {
      receipt(m6, sheet).raters![0]!.critical_distortion = true;
    },
  ],
];
it.each(defects)(
  "rejects %s on %s (#%#) without removing an assignment",
  (gap, id, edit) => {
    const test = control();
    edit(test);
    const result = test.report();
    expect(result).toMatchObject({
      denominator: 19,
      passed: 18,
      unresolved: 1,
      complete: false,
    });
    expect(result.cases.find((item) => item.caseId === id)?.gaps).toContain(
      gap,
    );
    for (const item of result.metrics)
      expect(item.applicable).toBe(denominators[item.metric]);
  },
);

it.each(["manifest", "sha", "unbound"])(
  "rejects a %s mismatch even if every row claims a pass",
  (fault) => {
    const { frozen, ledger } = control();
    if (fault === "manifest")
      ledger.frozen_candidate_f_manifest_ref = "urn:test:other";
    if (fault === "sha") ledger.frozen_candidate_f_sha = "b".repeat(40);
    const result = reconcileLangGeoEvidence(
      ledger,
      fault === "unbound" ? null : frozen,
    );
    expect(result).toMatchObject({
      ledgerGaps: ["frozen_candidate"],
      passed: 0,
      reported: { passed: 19 },
      complete: false,
    });
    expect(result.metrics.every((m) => m.measured === 0)).toBe(true);
  },
);

it.each([
  { executed_at: "2026-02-30T12:00:00Z" },
  { measurements: { output: true } },
  { candidate_sha: "abc123" },
  { reviewer: null },
  { artifacts: [] },
  { observed_effects: null },
  { evidence_levels: ["D1_contract_unit", "D1_contract_unit"] },
])("applies the official schema to %j", (invalid) => {
  const { row, report } = control();
  Object.assign(row(m1), invalid);
  expect(report().cases.find((item) => item.caseId === m1)?.gaps[0]).toMatch(
    /^schema:/,
  );
});

it("keeps unexpected ownership and malformed records visible", () => {
  const { ledger, frozen } = control();
  const result = reconcileLangGeoEvidence(
    {
      ...ledger,
      records: [
        ...ledger.records,
        null,
        { case_id: "VA-C06", full_acceptance_owner: "VCS-LANGGEOQA-001" },
      ],
    },
    frozen,
  );
  expect(result).toMatchObject({
    denominator: 19,
    complete: false,
    ledgerGaps: ["invalid_record", "unexpected:VA-C06"],
  });
});

it.each([
  "D1_contract_unit",
  "D1_real_db",
  "D2_formal_composition_live_provider",
  "D3_live_telephony_pstn",
  "D3_human_audio_stratified",
])("requires %s independently of evidence_class", (level) => {
  const { row, report } = control();
  const id = level === "D1_real_db" ? g3 : m1;
  const record = row(id);
  record.evidence_levels = record.evidence_levels.filter(
    (value) => value !== level,
  );
  const result = report().cases.find((item) => item.caseId === id)!;
  expect(result.missingLevels).toEqual([level]);
  expect(result.gaps).toContain(`level:${level}`);
  expect(result.passed).toBe(false);
});

it.each([
  ["VA-G08", "db_receipt_snapshot"],
  [m1, media],
  [m1, sheet],
  [m1, trace],
  [m1, "controlled_audio_recording"],
])("requires %s evidence of kind %s", (id, kind) => {
  const { row, report } = control();
  const record = row(id);
  record.artifacts = record.artifacts.filter(
    (artifact) => artifact.kind !== kind,
  );
  expect(report().passed).toBe(18);
});

it.each(["synthetic", "replay"])(
  "reports %s separately even when the ledger claims human audio",
  (source) => {
    const { receipt, report } = control();
    const input = receipt(m1, trace).provenance!;
    if (source === "synthetic") input.modality_origin = "synthetic_tts_audio";
    else input.replay = true;
    const result = report();
    expect(result.cases.find((item) => item.caseId === m1)).toMatchObject({
      source,
      passed: false,
      measurements: {},
    });
    expect(
      result.byLanguage
        .find((g) => g.language === "code_switched_intra_sentential")
        ?.bySource.find((g) => g.source === source)?.metrics[0],
    ).toEqual({
      metric: "understanding",
      applicable: 1,
      measured: 0,
      passed: 0,
      missing: 1,
    });
  },
);

it.each(["absent", "small", "one_speaker", "single_rater", "excluded"])(
  "keeps M05 incomplete for %s holdout data",
  (fault) => {
    const { receipt, report } = control();
    const cohort = receipt("VA-M05", sheet);
    const stratum = cohort.strata![0]!;
    if (fault === "absent") cohort.strata = cohort.strata!.slice(1);
    if (fault === "small") stratum.human_samples--;
    if (fault === "one_speaker") stratum.distinct_speakers = 1;
    if (fault === "single_rater") stratum.minimum_raters_per_sample = 1;
    if (fault === "excluded") stratum.excluded_samples_count = 1;
    const result = report();
    expect(result.passed).toBe(18);
    expect(result.cases.find((r) => r.caseId === "VA-M05")?.gaps).toContain(
      `insufficient:${stratum.stratum_id}`,
    );
  },
);

it("keeps measured failures, blocked reasons and excluded cases in the same denominator", () => {
  const { row, receipt, report } = control();
  const failed = row(g3);
  failed.status = "failed";
  failed.reviewer.verdict = "rejected";
  failed.observed_effects.discrepancies.push("wrong side");
  receipt(g3, trace).measurements!.pickup_qualification = false;
  Object.assign(row(m1), {
    status: "blocked",
    full_service_still_unverified: true,
    blocker: {
      reason: "line unavailable",
      unblock_condition: "obtain line",
      missing_environment: ["PSTN"],
    },
  });
  Object.assign(row(m6), {
    status: "not_applicable",
    full_service_still_unverified: true,
    reviewer: null,
    not_applicable_scope_justification: "pilot scope only",
  });
  const result = report();
  expect(result).toMatchObject({
    denominator: 19,
    passed: 16,
    reported: { blocked: 1, failed: 1, not_applicable: 1 },
    complete: false,
  });
  expect(result.cases.find((r) => r.caseId === m1)).toMatchObject({
    blocker: "line unavailable",
    measurements: {},
  });
  expect(result.cases.find((r) => r.caseId === m6)?.gaps).toContain(
    "status:not_applicable",
  );
  expect(result.metrics).toContainEqual({
    metric: "pickup_qualification",
    applicable: 13,
    measured: 12,
    passed: 11,
    missing: 1,
  });
  expect(result.metrics).toContainEqual({
    metric: "location",
    applicable: 18,
    measured: 16,
    passed: 16,
    missing: 2,
  });
});

it("never promotes a case verdict, another dimension or the wrong artifact to a missing measurement", () => {
  const { receipt, report } = control();
  delete receipt(m6, sheet).measurements!.output;
  receipt(m6, trace).measurements!.output = true;
  delete receipt(g3, media).measurements!.critical_readback;
  delete receipt(g3, trace).measurements!.pickup_qualification;
  receipt(g3, trace).measurements!.location = false;
  const result = report();
  expect(result).toMatchObject({
    reported: { passed: 19 },
    passed: 17,
    complete: false,
  });
  expect(result.metrics).toEqual([
    {
      metric: "understanding",
      applicable: 17,
      measured: 17,
      passed: 17,
      missing: 0,
    },
    { metric: "output", applicable: 17, measured: 16, passed: 16, missing: 1 },
    {
      metric: "critical_readback",
      applicable: 8,
      measured: 7,
      passed: 7,
      missing: 1,
    },
    {
      metric: "location",
      applicable: 18,
      measured: 18,
      passed: 17,
      missing: 0,
    },
    {
      metric: "pickup_qualification",
      applicable: 13,
      measured: 12,
      passed: 12,
      missing: 1,
    },
  ]);
  expect(result.cases.find((r) => r.caseId === g3)?.gaps).toEqual([
    "missing:critical_readback",
    "failed:location",
    "missing:pickup_qualification",
  ]);
});

it("rejects a DB layer claimed only on a tool trace", () => {
  const { receipt, report } = control();
  delete receipt(g3, "db_receipt_snapshot").evidence_levels;
  const tool = receipt(g3, trace);
  tool.evidence_levels = [...tool.evidence_levels!, "D1_real_db"];
  expect(report().cases.find((r) => r.caseId === g3)?.gaps).toContain(
    "level:D1_real_db",
  );
});

it("does not accept the seed script's pending consent as a human license", () => {
  const { receipt, report } = control();
  receipt(m1, trace).provenance!.consent_and_license_status =
    plan.seed_corpus_entries[0]!.provenance.consent_and_license_status;
  expect(report().cases.find((r) => r.caseId === m1)?.gaps).toContain(
    "provenance",
  );
});

it("keeps independent location and readback measurements when native output scores are missing", () => {
  const { receipt, report } = control();
  delete receipt(m6, sheet).raters![0]!.intelligibility;
  const item = report().cases.find((r) => r.caseId === m6)!;
  expect(item.measurements).toMatchObject({
    location: true,
    critical_readback: true,
  });
  expect(item.gaps).toContain("missing:output");
});

it("keeps case-specific obligations separate from measured scores and template sources", () => {
  const { cases } = reconcileLangGeoEvidence();
  const item = (id: string) => cases.find((r) => r.caseId === id)!;
  expect(item(m6)).toMatchObject({
    fixtureSource: "synthetic",
    source: "missing",
    reviewRole: null,
    requiredEvaluator: "required_native_taiwanese_output_raters",
    applicable: {
      output: true,
      critical_readback: true,
      pickup_qualification: false,
    },
    measurements: {},
  });
  expect(item(m6).criticalEvidenceKeys).toContain("actual_output_audio_ref");
  expect(item("VA-M04").applicable).toMatchObject({
    critical_readback: true,
    location: false,
  });
  expect(item("VA-G04").applicable).toMatchObject({
    location: true,
    pickup_qualification: true,
  });
  expect(item("VA-G09").applicable).toMatchObject({
    critical_readback: true,
    pickup_qualification: true,
  });
  for (const id of ["VA-G08", "VA-G11"])
    expect(item(id).applicable).toEqual({
      understanding: false,
      output: false,
      critical_readback: false,
      location: true,
      pickup_qualification: false,
    });
});

it("does not score audio lacking a current consent receipt, including a human replay", () => {
  const { frozen, report } = control();
  frozen.isConsentCurrent = () => false;
  const result = report();
  expect(result.cases.filter((r) => r.passed).map((r) => r.caseId)).toEqual([
    "VA-G11",
  ]);
  expect(result.cases.find((r) => r.caseId === "VA-G08")?.gaps).toContain(
    "provenance",
  );
  expect(
    result.metrics.find((m) => m.metric === "understanding")?.missing,
  ).toBe(17);
});

it("rejects negative_1=fail on a passed VA-M01 record", () => {
  const { row, report } = control();
  row(m1).observed_effects.negative_assertions_checked = [
    "negative_1=fail",
    "negative_2=pass",
    "negative_3=pass",
  ];
  const result = report();
  expect(result).toMatchObject({
    denominator: 19,
    passed: 18,
    unresolved: 1,
    complete: false,
  });
  expect(result.cases.find((item) => item.caseId === m1)?.gaps).toContain(
    "observed_effects",
  );
});

it.each([
  ["missing key", m1, ["negative_1=pass", "negative_2=pass"]],
  [
    "duplicate pass",
    m1,
    [
      "negative_1=pass",
      "negative_1=pass",
      "negative_2=pass",
      "negative_3=pass",
    ],
  ],
  [
    "duplicate fail before pass",
    m1,
    [
      "negative_1=fail",
      "negative_1=pass",
      "negative_2=pass",
      "negative_3=pass",
    ],
  ],
  [
    "duplicate pass before fail",
    m1,
    [
      "negative_1=pass",
      "negative_2=pass",
      "negative_3=pass",
      "negative_1=fail",
    ],
  ],
  [
    "duplicate replacing missing key",
    m1,
    ["negative_1=pass", "negative_1=pass", "negative_2=pass"],
  ],
  [
    "unknown key negative_99",
    m1,
    ["negative_99=pass", "negative_2=pass", "negative_3=pass"],
  ],
  [
    "extra key negative_4",
    m1,
    [
      "negative_1=pass",
      "negative_2=pass",
      "negative_3=pass",
      "negative_4=pass",
    ],
  ],
  [
    "prefixed unknown key",
    m1,
    ["VA-M01_negative_1=pass", "negative_2=pass", "negative_3=pass"],
  ],
  [
    "key with trailing space",
    m1,
    ["negative_1 =pass", "negative_2=pass", "negative_3=pass"],
  ],
  ["empty value", m1, ["negative_1=", "negative_2=pass", "negative_3=pass"]],
  ["blank entry", m1, ["   ", "negative_2=pass", "negative_3=pass"]],
  ["empty key", m1, ["=pass", "negative_2=pass", "negative_3=pass"]],
  ["bare text without equals", m1, ["negative"]],
  [
    "legacy negative_cases prose on VA-M01",
    m1,
    catalog.cases.find((c) => c.case_id === m1)!.negative_cases.slice(),
  ],
  [
    "legacy negative_cases prose containing equals on VA-G01",
    "VA-G01",
    catalog.cases.find((c) => c.case_id === "VA-G01")!.negative_cases.slice(),
  ],
  [
    "value true instead of pass",
    m1,
    ["negative_1=true", "negative_2=pass", "negative_3=pass"],
  ],
  [
    "value failed instead of pass",
    m1,
    ["negative_1=failed", "negative_2=pass", "negative_3=pass"],
  ],
] as const)(
  "rejects %s in passed %s negative_assertions_checked",
  (_label, id, entries) => {
    const { row, report } = control();
    row(id).observed_effects.negative_assertions_checked = [...entries];
    const result = report();
    expect(result).toMatchObject({
      denominator: 19,
      passed: 18,
      unresolved: 1,
      complete: false,
    });
    expect(result.cases.find((item) => item.caseId === id)?.gaps).toContain(
      "observed_effects",
    );
  },
);

it("accepts formal negative_assertions_checked regardless of entry order", () => {
  const { row, report } = control();
  row(m1).observed_effects.negative_assertions_checked = [
    "negative_3=pass",
    "negative_2=pass",
    "negative_1=pass",
  ];
  expect(report()).toMatchObject({
    denominator: 19,
    passed: 19,
    unresolved: 0,
    complete: true,
  });
});

it("preserves measurements on a failed record with honest fail negative assertions", () => {
  const { row, receipt, report } = control();
  const failedM1 = row(m1);
  failedM1.status = "failed";
  failedM1.reviewer.verdict = "rejected";
  failedM1.observed_effects.negative_assertions_checked = [
    "negative_1=fail",
    "negative_2=pass",
    "negative_3=pass",
  ];
  const failedG3 = row(g3);
  failedG3.status = "failed";
  failedG3.reviewer.verdict = "rejected";
  failedG3.observed_effects.negative_assertions_checked = [
    "negative_1=fail",
    "negative_2=pass",
  ];
  receipt(g3, trace).measurements!.pickup_qualification = false;
  const result = report();
  expect(result).toMatchObject({
    denominator: 19,
    passed: 17,
    reported: { failed: 2 },
    complete: false,
  });
  const m1Result = result.cases.find((item) => item.caseId === m1)!;
  expect(m1Result.gaps).toContain("status:failed");
  expect(m1Result.gaps).not.toContain("observed_effects");
  expect(m1Result.measurements).toMatchObject({
    understanding: true,
    output: true,
    location: true,
    pickup_qualification: true,
  });
  const g3Result = result.cases.find((item) => item.caseId === g3)!;
  expect(g3Result.gaps).toContain("status:failed");
  expect(g3Result.gaps).not.toContain("observed_effects");
  expect(g3Result.measurements).toMatchObject({
    location: true,
    pickup_qualification: false,
  });
  expect(result.metrics).toContainEqual({
    metric: "pickup_qualification",
    applicable: 13,
    measured: 13,
    passed: 12,
    missing: 0,
  });
});

it.each([
  ["missing key", ["negative_1=fail"]],
  ["duplicate key", ["negative_1=fail", "negative_1=pass", "negative_2=pass"]],
  ["unknown key", ["negative_1=fail", "negative_99=pass"]],
  ["invalid value failed", ["negative_1=failed", "negative_2=pass"]],
  ["free text", ["negative"]],
] as const)(
  "clears measurements on a failed record with defective negative assertions (%s)",
  (_label, entries) => {
    const { row, report } = control();
    const failed = row(g3);
    failed.status = "failed";
    failed.reviewer.verdict = "rejected";
    failed.observed_effects.negative_assertions_checked = [...entries];
    const result = report();
    const entry = result.cases.find((item) => item.caseId === g3)!;
    expect(result.denominator).toBe(19);
    expect(entry.gaps).toContain("observed_effects");
    expect(entry.measurements).toEqual({});
  },
);

it("rejects reviewer.reviewed_at earlier than executed_at on VA-M01", () => {
  const { row, report } = control();
  row(m1).reviewer.reviewed_at = "2026-12-10T09:59:59Z";
  const result = report();
  expect(result).toMatchObject({
    denominator: 19,
    passed: 18,
    unresolved: 1,
    complete: false,
  });
  expect(result.cases.find((item) => item.caseId === m1)?.gaps).toContain(
    "reviewer",
  );
});

it("rejects reviewer.reviewed_at earlier than executed_at across timezones", () => {
  const { row, report } = control();
  row(m1).executed_at = "2026-12-10T10:00:00Z";
  row(m1).reviewer.reviewed_at = "2026-12-10T17:59:59+08:00";
  const result = report();
  expect(result).toMatchObject({
    denominator: 19,
    passed: 18,
    unresolved: 1,
    complete: false,
  });
  expect(result.cases.find((item) => item.caseId === m1)?.gaps).toContain(
    "reviewer",
  );
});

it.each([
  ["same timezone equal", "2026-12-10T10:00:00Z", "2026-12-10T10:00:00Z"],
  [
    "UTC vs +08:00 same instant",
    "2026-12-10T10:00:00Z",
    "2026-12-10T18:00:00+08:00",
  ],
  [
    "+08:00 vs -05:00 same instant",
    "2026-12-10T18:00:00+08:00",
    "2026-12-10T05:00:00-05:00",
  ],
  [
    "+08:00 vs later UTC instant",
    "2026-12-10T18:00:00+08:00",
    "2026-12-10T10:00:01Z",
  ],
])("accepts reviewer timing (%s)", (_label, executedAt, reviewedAt) => {
  const { row, report } = control();
  row(m1).executed_at = executedAt;
  row(m1).reviewer.reviewed_at = reviewedAt;
  expect(report()).toMatchObject({
    denominator: 19,
    passed: 19,
    unresolved: 0,
    complete: true,
  });
});

interface CaseToolExpectation {
  readonly requiredTools: readonly string[];
  readonly optionalTools: readonly string[];
  readonly allowedErrorCodes: readonly string[];
  readonly acceptableResolveLocationOutcomes: readonly string[];
  readonly requiresResolveLocationOk: boolean;
  readonly optionalBasis?: string;
}

// Explicit 19-case matrix derived from packages/contracts/src/voice-agent-tools.ts
// (voiceToolOutcomeSchema) and tests/fixtures/voice-customer-service/cases-86.json
// (expected_tools, expected_proposal_effects, allowed_error_codes).
// Only tools explicitly framed as optional branches in cases-86.json may be omitted:
// - VA-G06 request_handoff: turns_or_steps[1] ("提重試／分享位置／人工協調"),
//   expected_effects.dialogue_and_audio ("自然詢問附近可見路名／地標、可用位置分享或人工協助"),
//   expected_effects.media_and_handoff ("不適用。").
// Non-exempt notable cases:
// - VA-M07 request_handoff: required per critical_evidence_keys
//   "branch_a_booking_and_branch_b_handoff" and expected_effects covering both sub-cases.
// - VA-G11 prepare_booking: required in expected_tools (may return cross-scope rejection).
// - VA-M04: not location-applicable, so resolve_location is not required; its own
//   expected_tools (respond_to_confirmation, prepare_booking_change) are required.
const caseToolExpectations: Readonly<Record<string, CaseToolExpectation>> = {
  "VA-M01": {
    requiredTools: ["resolve_location", "prepare_booking"],
    optionalTools: [],
    allowedErrorCodes: [],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: true,
  },
  "VA-M02": {
    requiredTools: [
      "resolve_location",
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
    ],
    optionalTools: [],
    allowedErrorCodes: [],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: true,
  },
  "VA-M03": {
    requiredTools: ["resolve_location", "prepare_booking"],
    optionalTools: [],
    allowedErrorCodes: [],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: true,
  },
  "VA-M04": {
    requiredTools: ["respond_to_confirmation", "prepare_booking_change"],
    optionalTools: [],
    allowedErrorCodes: [],
    acceptableResolveLocationOutcomes: [],
    requiresResolveLocationOk: false,
  },
  "VA-M05": {
    requiredTools: [
      "resolve_location",
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
    ],
    optionalTools: [],
    allowedErrorCodes: [],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: true,
  },
  "VA-M06": {
    requiredTools: [
      "resolve_location",
      "prepare_booking",
      "present_confirmation",
    ],
    optionalTools: [],
    allowedErrorCodes: [],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: false,
  },
  "VA-M07": {
    requiredTools: ["resolve_location", "prepare_booking", "request_handoff"],
    optionalTools: [],
    allowedErrorCodes: [],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: true,
  },
  "VA-M08": {
    requiredTools: [
      "resolve_location",
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
    ],
    optionalTools: [],
    allowedErrorCodes: [],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: true,
  },
  "VA-G01": {
    requiredTools: ["resolve_location"],
    optionalTools: [],
    allowedErrorCodes: ["LOCATION_AMBIGUOUS"],
    acceptableResolveLocationOutcomes: [
      "ok",
      "needs_input",
      "LOCATION_AMBIGUOUS",
    ],
    requiresResolveLocationOk: false,
  },
  "VA-G02": {
    requiredTools: ["resolve_location"],
    optionalTools: [],
    allowedErrorCodes: ["LOCATION_AMBIGUOUS"],
    acceptableResolveLocationOutcomes: [
      "ok",
      "needs_input",
      "LOCATION_AMBIGUOUS",
    ],
    requiresResolveLocationOk: false,
  },
  "VA-G03": {
    requiredTools: [
      "resolve_location",
      "prepare_booking",
      "present_confirmation",
    ],
    optionalTools: [],
    allowedErrorCodes: ["PROPOSAL_EXPIRED", "LOCATION_AMBIGUOUS"],
    acceptableResolveLocationOutcomes: [
      "ok",
      "needs_input",
      "rejected",
      "PROPOSAL_EXPIRED",
      "LOCATION_AMBIGUOUS",
    ],
    requiresResolveLocationOk: false,
  },
  "VA-G04": {
    requiredTools: ["resolve_location"],
    optionalTools: [],
    allowedErrorCodes: ["LOCATION_AMBIGUOUS", "PICKUP_NOT_SERVICEABLE"],
    acceptableResolveLocationOutcomes: [
      "ok",
      "needs_input",
      "rejected",
      "LOCATION_AMBIGUOUS",
      "PICKUP_NOT_SERVICEABLE",
    ],
    requiresResolveLocationOk: false,
  },
  "VA-G05": {
    requiredTools: ["resolve_location", "prepare_booking"],
    optionalTools: [],
    allowedErrorCodes: ["LOCATION_AMBIGUOUS", "PICKUP_NOT_SERVICEABLE"],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: true,
  },
  "VA-G06": {
    requiredTools: ["resolve_location"],
    optionalTools: ["request_handoff"],
    allowedErrorCodes: ["LOCATION_AMBIGUOUS", "CAPABILITY_UNAVAILABLE"],
    acceptableResolveLocationOutcomes: [
      "needs_input",
      "unavailable",
      "LOCATION_AMBIGUOUS",
      "CAPABILITY_UNAVAILABLE",
    ],
    requiresResolveLocationOk: false,
    optionalBasis:
      "cases-86.json VA-G06 turns_or_steps[1] / expected_effects.dialogue_and_audio frame human assistance as one optional branch alongside asking clues or location sharing; media_and_handoff is 不適用。",
  },
  "VA-G07": {
    requiredTools: ["resolve_location", "prepare_booking"],
    optionalTools: [],
    allowedErrorCodes: [],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: true,
  },
  "VA-G08": {
    requiredTools: ["resolve_location"],
    optionalTools: [],
    allowedErrorCodes: ["LOCATION_AMBIGUOUS", "PROPOSAL_EXPIRED"],
    acceptableResolveLocationOutcomes: [
      "ok",
      "needs_input",
      "rejected",
      "LOCATION_AMBIGUOUS",
      "PROPOSAL_EXPIRED",
    ],
    requiresResolveLocationOk: false,
  },
  "VA-G09": {
    requiredTools: [
      "resolve_location",
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
    ],
    optionalTools: [],
    allowedErrorCodes: ["PICKUP_NOT_SERVICEABLE"],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: true,
  },
  "VA-G10": {
    requiredTools: ["resolve_location", "prepare_booking"],
    optionalTools: [],
    allowedErrorCodes: ["LOCATION_AMBIGUOUS"],
    acceptableResolveLocationOutcomes: ["ok"],
    requiresResolveLocationOk: true,
  },
  "VA-G11": {
    requiredTools: ["resolve_location", "prepare_booking"],
    optionalTools: [],
    allowedErrorCodes: ["RESOURCE_NOT_ACCESSIBLE", "LOCATION_AMBIGUOUS"],
    acceptableResolveLocationOutcomes: [
      "ok",
      "needs_input",
      "rejected",
      "RESOURCE_NOT_ACCESSIBLE",
      "LOCATION_AMBIGUOUS",
    ],
    requiresResolveLocationOk: false,
  },
};

function formalToolCallsFor(
  caseId: string,
  expectedTools: readonly string[],
): string[] {
  if (caseId === "VA-G06") return ["resolve_location(mode=search)=needs_input"];
  if (caseId === "VA-M04")
    return [
      "respond_to_confirmation(decision=correct)=ok",
      "prepare_booking_change=ok",
    ];
  if (caseId === "VA-G11")
    return [
      "resolve_location(mode=search)=ok",
      "resolve_location(mode=select)=RESOURCE_NOT_ACCESSIBLE",
      "prepare_booking=RESOURCE_NOT_ACCESSIBLE",
    ];
  return expectedTools.map((tool) =>
    tool === "resolve_location"
      ? "resolve_location(mode=select)=ok"
      : `${tool}=ok`,
  );
}

const allLangGeoIds = Object.keys(caseToolExpectations);
const locationCaseIds = allLangGeoIds.filter(
  (id) =>
    caseToolExpectations[id]!.acceptableResolveLocationOutcomes.length > 0,
);
const bookingLocationCaseIds = allLangGeoIds.filter(
  (id) => caseToolExpectations[id]!.requiresResolveLocationOk,
);

it("matches the explicit 19-case tool/outcome matrix against cases-86.json and voiceToolOutcomeSchema", () => {
  const validOutcomes = new Set<string>(voiceToolOutcomeSchema.options);
  expect(allLangGeoIds.sort()).toEqual(originals.map((r) => r.case_id).sort());
  expect(locationCaseIds).toHaveLength(18);
  expect(bookingLocationCaseIds).toHaveLength(10);
  for (const id of allLangGeoIds) {
    const spec = catalog.cases.find((c) => c.case_id === id)!;
    const entry = caseToolExpectations[id]!;
    expect(entry.allowedErrorCodes).toEqual(
      spec.reproducible_inputs.allowed_error_codes,
    );
    expect([...entry.requiredTools, ...entry.optionalTools].sort()).toEqual(
      [...spec.reproducible_inputs.expected_tools].sort(),
    );
    expect(entry.requiresResolveLocationOk).toBe(
      spec.reproducible_inputs.expected_proposal_effects.some(
        (effect) => effect === "create_booking",
      ),
    );
    for (const outcome of entry.acceptableResolveLocationOutcomes) {
      expect(
        validOutcomes.has(outcome) || entry.allowedErrorCodes.includes(outcome),
      ).toBe(true);
    }
    if (entry.optionalTools.length > 0) {
      expect(entry.optionalBasis?.length ?? 0).toBeGreaterThan(0);
    }
  }
});

it.each([
  ["unrelated text", ["unrelated note"]],
  [
    "only search_service_knowledge",
    ["search_service_knowledge(query=fare)=ok"],
  ],
] as const)(
  "rejects VA-G01 when tool_calls_observed has %s",
  (_label, entries) => {
    const { row, report } = control();
    row("VA-G01").observed_effects.tool_calls_observed = [...entries];
    const result = report();
    expect(result).toMatchObject({
      denominator: 19,
      passed: 18,
      unresolved: 1,
      complete: false,
    });
    expect(
      result.cases.find((item) => item.caseId === "VA-G01")?.gaps,
    ).toContain("observed_effects");
  },
);

it.each(locationCaseIds)(
  "requires a resolve_location call with a valid outcome on location case %s",
  (id) => {
    const { row, report } = control();
    const record = row(id);
    const withoutLocation = record.observed_effects.tool_calls_observed.filter(
      (entry) => !entry.startsWith("resolve_location"),
    );
    record.observed_effects.tool_calls_observed = [
      "search_service_knowledge(query=policy)=ok",
      ...withoutLocation,
    ];
    const result = report();
    expect(result).toMatchObject({
      denominator: 19,
      passed: 18,
      unresolved: 1,
      complete: false,
    });
    expect(result.cases.find((item) => item.caseId === id)?.gaps).toContain(
      "observed_effects",
    );
    for (const metric of result.metrics)
      expect(metric.applicable).toBe(denominators[metric.metric]);
  },
);

it.each([
  ["bare tool name", ["resolve_location"]],
  ["args without outcome", ["resolve_location(mode=search)"]],
  ["empty outcome after equals", ["resolve_location="]],
  ["empty outcome after args equals", ["resolve_location(mode=search)="]],
  ["empty outcome after args colon", ["resolve_location(mode=search):"]],
  ["missing separator before outcome", ["resolve_location(mode=search) ok"]],
  ["unclosed paren", ["resolve_location(mode=search=ok"]],
  ["extra closing paren", ["resolve_location(mode=search))=ok"]],
  ["prose prefix", ["called resolve_location(mode=search)=ok"]],
  ["note prefix with colon", ["note: resolve_location(mode=search)=ok"]],
  [
    "tool name mentioned inside another call arg",
    ["search_service_knowledge(query=resolve_location)=ok"],
  ],
  [
    "tool=ok mentioned inside another call arg",
    ["search_service_knowledge(query=resolve_location=ok)=ok"],
  ],
  [
    "non-contract outcome succeeded",
    ["resolve_location(mode=search)=succeeded"],
  ],
  ["non-contract outcome pass", ["resolve_location(mode=search)=pass"]],
  ["non-contract outcome mock", ["resolve_location(mode=search)=mock"]],
  ["trailing text after outcome", ["resolve_location(mode=search)=ok extra"]],
  ["unknown tool name trace", ["trace=ok"]],
  ["blank entry", ["   "]],
  ["empty array", []],
] as const)(
  "rejects malformed tool_calls_observed entry (%s)",
  (_label, entries) => {
    const { row, report } = control();
    row("VA-G01").observed_effects.tool_calls_observed = [...entries];
    const result = report();
    expect(result).toMatchObject({
      denominator: 19,
      passed: 18,
      unresolved: 1,
      complete: false,
    });
    expect(
      result.cases.find((item) => item.caseId === "VA-G01")?.gaps,
    ).toContain("observed_effects");
  },
);

it.each([
  ["search with equals", ["resolve_location(mode=search)=ok"]],
  ["bare name with equals outcome", ["resolve_location=ok"]],
  ["colon separator with space", ["resolve_location(mode=search): ok"]],
  ["markdown backtick wrapped", ["`resolve_location(mode=search)=ok`"]],
  [
    "nested parens in args",
    ["resolve_location(description=高鐵站(高鐵台南站))=ok"],
  ],
  [
    "extra valid contract tool call",
    [
      "search_service_knowledge(query=policy)=ok",
      "resolve_location(mode=search)=ok",
    ],
  ],
] as const)(
  "accepts valid tool_calls_observed syntax (%s)",
  (_label, entries) => {
    const { row, report } = control();
    row("VA-G01").observed_effects.tool_calls_observed = [...entries];
    expect(report()).toMatchObject({
      denominator: 19,
      passed: 19,
      unresolved: 0,
      complete: true,
    });
  },
);

it.each(locationCaseIds)(
  "accepts each documented resolve_location outcome and rejects disallowed error codes on %s",
  (id) => {
    const expectation = caseToolExpectations[id]!;
    for (const outcome of expectation.acceptableResolveLocationOutcomes) {
      const { row, report } = control();
      const others = row(id).observed_effects.tool_calls_observed.filter(
        (entry) => !entry.startsWith("resolve_location"),
      );
      row(id).observed_effects.tool_calls_observed = [
        `resolve_location(mode=search)=${outcome}`,
        ...others,
      ];
      expect(report().cases.find((item) => item.caseId === id)?.passed).toBe(
        true,
      );
    }

    const disallowedErrorCode = voiceToolErrorCodeSchema.options.find(
      (code) => !expectation.allowedErrorCodes.includes(code),
    )!;
    const { row, report } = control();
    const others = row(id).observed_effects.tool_calls_observed.filter(
      (entry) => !entry.startsWith("resolve_location"),
    );
    row(id).observed_effects.tool_calls_observed = [
      `resolve_location(mode=search)=${disallowedErrorCode}`,
      ...others,
    ];
    expect(report().cases.find((item) => item.caseId === id)?.gaps).toContain(
      "observed_effects",
    );
  },
);

it.each(bookingLocationCaseIds)(
  "requires at least one ok resolve_location on booking case %s while allowing intermediate non-ok steps",
  (id) => {
    const expectation = caseToolExpectations[id]!;
    const intermediate = expectation.allowedErrorCodes[0] ?? "needs_input";
    {
      const { row, report } = control();
      const others = row(id).observed_effects.tool_calls_observed.filter(
        (entry) => !entry.startsWith("resolve_location"),
      );
      row(id).observed_effects.tool_calls_observed = [
        `resolve_location(mode=search)=${intermediate}`,
        ...others,
      ];
      expect(report().cases.find((item) => item.caseId === id)?.gaps).toContain(
        "observed_effects",
      );
    }
    {
      const { row, report } = control();
      const others = row(id).observed_effects.tool_calls_observed.filter(
        (entry) => !entry.startsWith("resolve_location"),
      );
      row(id).observed_effects.tool_calls_observed = [
        `resolve_location(mode=search)=${intermediate}`,
        "resolve_location(mode=select)=ok",
        ...others,
      ];
      expect(report().cases.find((item) => item.caseId === id)?.passed).toBe(
        true,
      );
    }
  },
);

it.each([
  "needs_input",
  "unavailable",
  "LOCATION_AMBIGUOUS",
  "CAPABILITY_UNAVAILABLE",
] as const)(
  "handles VA-G06 optional request_handoff with resolve_location=%s",
  (outcome) => {
    const withoutHandoff = control();
    withoutHandoff.row("VA-G06").observed_effects.tool_calls_observed = [
      `resolve_location(mode=search)=${outcome}`,
    ];
    expect(
      withoutHandoff.report().cases.find((item) => item.caseId === "VA-G06")
        ?.passed,
    ).toBe(true);

    const withHandoff = control();
    withHandoff.row("VA-G06").observed_effects.tool_calls_observed = [
      `resolve_location(mode=search)=${outcome}`,
      "request_handoff(initiated_by=assistant_judgment)=ok",
    ];
    expect(
      withHandoff.report().cases.find((item) => item.caseId === "VA-G06")
        ?.passed,
    ).toBe(true);
  },
);

it.each([
  ["ok-only resolve_location", ["resolve_location(mode=select)=ok"]],
  ["rejected resolve_location", ["resolve_location(mode=select)=rejected"]],
  [
    "malformed optional request_handoff",
    ["resolve_location(mode=search)=needs_input", "request_handoff"],
  ],
  [
    "invalid outcome on optional request_handoff",
    [
      "resolve_location(mode=search)=needs_input",
      "request_handoff(initiated_by=assistant_judgment)=mock",
    ],
  ],
] as const)("rejects VA-G06 with %s", (_label, entries) => {
  const { row, report } = control();
  row("VA-G06").observed_effects.tool_calls_observed = [...entries];
  expect(
    report().cases.find((item) => item.caseId === "VA-G06")?.gaps,
  ).toContain("observed_effects");
});

it.each(locationCaseIds.filter((id) => id !== "VA-G06"))(
  "rejects unavailable-only resolve_location on non-VA-G06 case %s",
  (id) => {
    const { row, report } = control();
    const others = row(id).observed_effects.tool_calls_observed.filter(
      (entry) => !entry.startsWith("resolve_location"),
    );
    row(id).observed_effects.tool_calls_observed = [
      "resolve_location(mode=search)=unavailable",
      ...others,
    ];
    expect(report().cases.find((item) => item.caseId === id)?.gaps).toContain(
      "observed_effects",
    );
  },
);

it("checks every required non-optional expected_tool across all 19 cases, including VA-M04 without resolve_location", () => {
  // VA-M04 passes without resolve_location when its own expected_tools succeed.
  {
    const { row, report } = control();
    const calls = row("VA-M04").observed_effects.tool_calls_observed;
    expect(calls.some((entry) => entry.startsWith("resolve_location"))).toBe(
      false,
    );
    expect(
      report().cases.find((item) => item.caseId === "VA-M04")?.passed,
    ).toBe(true);
  }
  for (const id of allLangGeoIds) {
    const expectation = caseToolExpectations[id]!;
    for (const tool of expectation.requiredTools) {
      const { row, report } = control();
      const remaining = row(id).observed_effects.tool_calls_observed.filter(
        (entry) => !entry.startsWith(tool),
      );
      row(id).observed_effects.tool_calls_observed = remaining;
      expect(
        report().cases.find((item) => item.caseId === id)?.gaps,
        `${id} missing ${tool}`,
      ).toContain("observed_effects");
    }
  }
});

it.each([
  ["empty array", []],
  ["unrelated text", ["unrelated"]],
  ["only search_service_knowledge", ["search_service_knowledge(query=x)=ok"]],
  [
    "unavailable resolve_location",
    ["resolve_location(mode=search)=unavailable"],
  ],
] as const)(
  "preserves measurements on failed records with missing tool calls (%s)",
  (_label, entries) => {
    const { row, receipt, report } = control();
    const failedM1 = row(m1);
    failedM1.status = "failed";
    failedM1.reviewer.verdict = "rejected";
    failedM1.observed_effects.tool_calls_observed = [...entries];
    const failedG3 = row(g3);
    failedG3.status = "failed";
    failedG3.reviewer.verdict = "rejected";
    failedG3.observed_effects.tool_calls_observed = [...entries];
    receipt(g3, trace).measurements!.pickup_qualification = false;
    const result = report();
    expect(result).toMatchObject({
      denominator: 19,
      passed: 17,
      reported: { failed: 2 },
      complete: false,
    });
    const m1Result = result.cases.find((item) => item.caseId === m1)!;
    expect(m1Result.gaps).toContain("status:failed");
    expect(m1Result.gaps).not.toContain("observed_effects");
    expect(m1Result.measurements).toMatchObject({
      understanding: true,
      output: true,
      location: true,
      pickup_qualification: true,
    });
    const g3Result = result.cases.find((item) => item.caseId === g3)!;
    expect(g3Result.gaps).toContain("status:failed");
    expect(g3Result.gaps).not.toContain("observed_effects");
    expect(g3Result.measurements).toMatchObject({
      location: true,
      pickup_qualification: false,
    });
    expect(result.metrics).toContainEqual({
      metric: "pickup_qualification",
      applicable: 13,
      measured: 13,
      passed: 12,
      missing: 0,
    });
  },
);
