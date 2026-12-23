import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import { reconcileJourneyEvidence, type FrozenCandidate } from "./reconcile";

const owner = "VCS-JOURNEYQA-001";
const originals = initial.records.filter(
  (row) => row.full_acceptance_owner === owner,
);
const outsideDb = ["VA-L02", "VA-L07", "VA-B12", "VA-C06", "VA-S02"];

it("keeps all 38 assignments including the five outside W7 DB coverage", () => {
  const { cases } = reconcileJourneyEvidence();
  const ids = cases.map((item) => item.caseId);
  expect(new Set(ids).size).toBe(38);
  expect(ids.sort()).toEqual(originals.map((record) => record.case_id).sort());
  expect(cases.filter((item) => item.dbObligation)).toHaveLength(33);
  expect(
    cases.filter((item) => !item.dbObligation).map((item) => item.caseId),
  ).toEqual(outsideDb);
});

it("reads the original 86-case ledger without upgrading historical component results", () => {
  const before = structuredClone(initial);
  const result = reconcileJourneyEvidence(initial);
  expect(result).toMatchObject({
    frozenCandidateSha: null,
    denominator: 38,
    reported: {
      not_run: 38,
      blocked: 0,
      failed: 0,
      passed: 0,
      not_applicable: 0,
    },
    passed: 0,
    unresolved: 38,
    complete: false,
    ledgerGaps: ["frozen_candidate"],
    full_service_still_unverified: true,
  });
  for (const item of result.cases) {
    expect(item.gaps, item.caseId).toEqual(["candidate_sha", "status:not_run"]);
    expect(item.missingLevels).toEqual(item.requiredLevels);
  }
  expect(initial).toEqual(before);
});

// In-memory receipts stand in for the external store only. Nothing here is
// acquired voice, provider, database or acceptance evidence.
const frozen: FrozenCandidate = {
  sha: "a".repeat(40),
  manifestRef: "urn:synthetic:freeze",
  providerProfileVersion: "synthetic-profile",
  promptVersion: "synthetic-prompt",
  artifactSha256(caseId, kind, ref) {
    if (ref !== `urn:synthetic:${caseId}:${kind}`) return undefined;
    return createHash("sha256").update(ref).digest("hex");
  },
};

function syntheticLedger() {
  const records = structuredClone(originals).map((row) => {
    const id = row.case_id;
    const spec = catalog.cases.find((item) => item.case_id === id)!;
    const human = id === "VA-C06";
    const phone = id !== "VA-C07";
    const kinds = ["tool_execution_trace"];
    if (!outsideDb.includes(id)) kinds.push("db_receipt_snapshot");
    if (phone) kinds.push("media_handoff_proof");
    if (human) kinds.push("controlled_audio_recording", "human_rater_sheet");
    return {
      ...row,
      status: "passed",
      candidate_sha: frozen.sha,
      executed_at: "2026-12-10T10:00:00Z",
      evidence_levels: [...row.required_evidence_levels].reverse(),
      evidence_class: human
        ? "human_audio_eval"
        : phone
          ? "live_pstn_telephony"
          : "live_provider",
      scope: {
        product_ref: "synthetic-product",
        line_ref: phone ? "synthetic-line" : null,
        language_stratum: spec.stratification.language_stratum,
        provider_profile_version: frozen.providerProfileVersion,
        prompt_version: frozen.promptVersion,
        tool_schema_version: catalog.tool_contract_version,
      },
      artifacts: kinds.map((kind) => {
        const ref = `urn:synthetic:${id}:${kind}`;
        return {
          kind,
          immutable_ref: ref,
          sha256: frozen.artifactSha256(id, kind, ref)!,
          pii_redacted: true,
          storage_tier: "controlled_external_evidence_store",
        };
      }),
      observed_effects: {
        dialogue_summary: "Synthetic dialogue",
        tool_calls_observed: ["synthetic trace"],
        domain_receipts_verified: outsideDb.includes(id)
          ? []
          : ["synthetic readback"],
        media_and_handoff_verified: phone ? "synthetic two-way timeline" : null,
        negative_assertions_checked: spec.negative_cases.map(
          (_, index) => `negative_${index + 1}=pass`,
        ),
        discrepancies: [] as string[],
      },
      reviewer: {
        reviewer_id: "synthetic-reviewer",
        review_role: "independent_agent_reviewer",
        reviewed_at: "2026-12-10T10:30:00Z",
        verdict: "approved",
      },
      full_service_still_unverified: false,
    };
  });
  return {
    frozen_candidate_f_sha: frozen.sha,
    frozen_candidate_f_manifest_ref: frozen.manifestRef,
    records,
  };
}

it("reconciles the complete synthetic set independent of order and keeps C07 at D2", () => {
  const ledger = syntheticLedger();
  ledger.records.reverse();
  const before = structuredClone(ledger);
  const result = reconcileJourneyEvidence(ledger, frozen);
  expect(result.cases.filter((item) => !item.passed)).toEqual([]);
  expect(result).toMatchObject({
    frozenCandidateSha: frozen.sha,
    denominator: 38,
    passed: 38,
    unresolved: 0,
    complete: true,
    full_service_still_unverified: true,
    ledgerGaps: [],
  });
  expect(
    result.cases.find((item) => item.caseId === "VA-C07")?.requiredLevels,
  ).toEqual([
    "D1_contract_unit",
    "D1_real_db",
    "D2_formal_composition_live_provider",
  ]);
  expect(ledger).toEqual(before);
});

it("leaves the five non-DB cases unresolved when only the W7 subset is supplied", () => {
  const ledger = syntheticLedger();
  ledger.records = ledger.records.filter(
    (row) => !outsideDb.includes(row.case_id),
  );
  const result = reconcileJourneyEvidence(ledger, frozen);
  expect(result).toMatchObject({
    denominator: 38,
    passed: 33,
    unresolved: 5,
    complete: false,
  });
  expect(
    result.cases
      .filter((item) => item.gaps.includes("missing_record"))
      .map((item) => item.caseId),
  ).toEqual(outsideDb);
});

it("rejects both a missing ID and a duplicate even if the count matches and the duplicate claims another owner", () => {
  const ledger = syntheticLedger();
  ledger.records[1] = {
    ...ledger.records[0]!,
    full_acceptance_owner: "VCS-DBQA-001",
  };
  const result = reconcileJourneyEvidence(ledger, frozen);
  expect(result).toMatchObject({
    denominator: 38,
    passed: 36,
    unresolved: 2,
    complete: false,
  });
  expect(result.cases[0]?.gaps).toContain("duplicate_record");
  expect(result.cases[1]?.gaps).toContain("missing_record");
});

it("ignores other owners but reports a foreign case claiming journey ownership", () => {
  const ledger = syntheticLedger();
  const other = initial.records.find((row) => row.case_id === "VA-G03")!;
  const records = [...ledger.records, other];
  expect(
    reconcileJourneyEvidence({ ...ledger, records }, frozen).complete,
  ).toBe(true);
  const result = reconcileJourneyEvidence(
    {
      ...ledger,
      records: [...ledger.records, { ...other, full_acceptance_owner: owner }],
    },
    frozen,
  );
  expect(result).toMatchObject({
    denominator: 38,
    complete: false,
    ledgerGaps: ["unexpected:VA-G03"],
  });
});

it("does not let an internally consistent ledger choose its own F or substitute the manifest", () => {
  const ledger = syntheticLedger();
  for (const candidate of [
    null,
    { ...frozen, sha: "b".repeat(40) },
    { ...frozen, manifestRef: "urn:other" },
  ]) {
    expect(reconcileJourneyEvidence(ledger, candidate)).toMatchObject({
      ledgerGaps: ["frozen_candidate"],
      complete: false,
      passed: 0,
      unresolved: 38,
    });
  }
});

it("keeps blocked, failed, not_run and excluded cases in the denominator, even with evidence attached", () => {
  const ledger = syntheticLedger();
  const excluded = {
    status: "not_applicable",
    not_applicable_scope_justification: "Outside the declared limited pilot.",
    full_service_still_unverified: true,
  };
  const changes = [
    {
      status: "blocked",
      full_service_still_unverified: true,
      blocker: {
        reason: "No provider",
        unblock_condition: "Authorize provider",
        missing_environment: ["provider"],
      },
    },
    {
      status: "failed",
      observed_effects: {
        ...ledger.records[1]!.observed_effects,
        discrepancies: ["missing receipt"],
      },
    },
    { status: "not_run" },
    { ...excluded, reviewer: null },
    excluded,
  ];
  const records = ledger.records.map((row, i) => ({ ...row, ...changes[i] }));
  const result = reconcileJourneyEvidence({ ...ledger, records }, frozen);
  expect(result).toMatchObject({
    denominator: 38,
    passed: 33,
    unresolved: 5,
    complete: false,
    reported: {
      passed: 33,
      failed: 1,
      blocked: 1,
      not_run: 1,
      not_applicable: 2,
    },
  });
  for (const [i, change] of changes.entries()) {
    expect(result.cases[i]?.gaps).toContain(`status:${change.status}`);
  }
  expect(result.cases[3]?.gaps).toContain("unapproved_exclusion");
  expect(result.cases[4]?.gaps).toEqual(["status:not_applicable"]);
});

it("rejects a valid reference and matching digest borrowed from another case", () => {
  const ledger = syntheticLedger();
  ledger.records[0]!.artifacts[0] = ledger.records[1]!.artifacts[0]!;
  const result = reconcileJourneyEvidence(ledger, frozen);
  expect(result.cases[0]).toMatchObject({
    passed: false,
    gaps: ["artifact:tool_execution_trace"],
  });
});

it.each([
  ["bad timestamp", { executed_at: "2026-02-30T00:00:00Z" }],
  ["short SHA", { candidate_sha: "a".repeat(7) }],
  ["unknown status", { status: "skipped" }],
  ["unapproved pass", { reviewer: null }],
  ["missing effects", { observed_effects: null }],
  ["no artifacts", { artifacts: [] }],
  ["custom evidence level", { evidence_levels: ["synthetic_pass"] }],
  ["extra field", { acceptance: true }],
  [
    "blocked without reason",
    { status: "blocked", full_service_still_unverified: true },
  ],
  [
    "unjustified exclusion",
    { status: "not_applicable", full_service_still_unverified: true },
  ],
] as const)(
  "applies the official evidence-record schema to %s",
  (_, change) => {
    const ledger = syntheticLedger();
    Object.assign(ledger.records[0]!, change);
    const result = reconcileJourneyEvidence(ledger, frozen);
    expect(result).toMatchObject({
      denominator: 38,
      passed: 37,
      complete: false,
    });
    expect(result.cases[0]?.gaps[0]).toMatch(/^schema:/);
  },
);

type SyntheticRecord = ReturnType<typeof syntheticLedger>["records"][number];
const defects: [string, (row: SyntheticRecord) => void, string][] = [
  ["foreign owner", (r) => (r.full_acceptance_owner = "VCS-DBQA-001"), "owner"],
  [
    "foreign requirement",
    (r) => (r.requirement_ids = ["VC-15"]),
    "requirement_ids",
  ],
  ["different F", (r) => (r.candidate_sha = "b".repeat(40)), "candidate_sha"],
  [
    "release operator alone",
    (r) => (r.reviewer.review_role = "release_operator"),
    "reviewer",
  ],
  [
    "mixed profile",
    (r) => (r.scope.provider_profile_version = "old"),
    "scope_version",
  ],
  ["mixed prompt", (r) => (r.scope.prompt_version = "old"), "scope_version"],
  [
    "old tool schema",
    (r) => (r.scope.tool_schema_version = "old"),
    "scope_version",
  ],
  [
    "downgraded requirements",
    (r) => (r.required_evidence_levels = ["D1_contract_unit"]),
    "required_evidence_levels",
  ],
  [
    "contract class",
    (r) => (r.evidence_class = "contract_unit"),
    "evidence_class",
  ],
  [
    "unverified result",
    (r) => (r.full_service_still_unverified = true),
    "still_unverified",
  ],
  [
    "discrepancy",
    (r) => r.observed_effects.discrepancies.push("wrong order"),
    "observed_effects",
  ],
  [
    "missing receipt",
    (r) =>
      (r.artifacts = r.artifacts.filter(
        (a) => a.kind !== "db_receipt_snapshot",
      )),
    "db_receipt_snapshot",
  ],
  [
    "unresolvable reference",
    (r) => (r.artifacts[0]!.immutable_ref = "urn:missing"),
    "artifact:tool_execution_trace",
  ],
  [
    "replaced digest",
    (r) => (r.artifacts[0]!.sha256 = "b".repeat(64)),
    "artifact:tool_execution_trace",
  ],
];
it.each(defects)(
  "keeps a schema-valid claim with %s unresolved",
  (_, change, expected) => {
    const ledger = syntheticLedger();
    change(ledger.records[0]!);
    const result = reconcileJourneyEvidence(ledger, frozen);
    expect(result).toMatchObject({
      reported: { passed: 38 },
      passed: 37,
      unresolved: 1,
      complete: false,
    });
    expect(result.cases[0]?.gaps).toContain(expected);
  },
);

it.each(["VA-L01", "VA-C06"])(
  "rejects each missing evidence level of %s even with the expected class and all references",
  (caseId) => {
    const ledger = syntheticLedger();
    const row = ledger.records.find((r) => r.case_id === caseId)!;
    const required = row.required_evidence_levels;
    for (const level of required) {
      row.evidence_levels = required.filter((value) => value !== level);
      const result = reconcileJourneyEvidence(ledger, frozen);
      expect(result.complete).toBe(false);
      expect(result.cases.find((item) => item.caseId === caseId)).toMatchObject(
        {
          missingLevels: [level],
          passed: false,
          gaps: ["evidence_levels"],
        },
      );
    }
  },
);

it("never takes a shortened C06 requirement list as authority for dropping human evidence", () => {
  const ledger = syntheticLedger();
  const row = ledger.records.find((r) => r.case_id === "VA-C06")!;
  row.required_evidence_levels = row.required_evidence_levels.filter(
    (level) => level !== "D3_human_audio_stratified",
  );
  row.evidence_levels = row.required_evidence_levels;
  const result = reconcileJourneyEvidence(ledger, frozen);
  expect(
    result.cases.find((item) => item.caseId === row.case_id),
  ).toMatchObject({
    passed: false,
    missingLevels: ["D3_human_audio_stratified"],
    gaps: ["required_evidence_levels", "evidence_levels"],
  });
});

it.each(["controlled_audio_recording", "human_rater_sheet"])(
  "requires C06 %s despite both D3 labels",
  (kind) => {
    const ledger = syntheticLedger();
    const row = ledger.records.find((r) => r.case_id === "VA-C06")!;
    row.artifacts = row.artifacts.filter((item) => item.kind !== kind);
    const result = reconcileJourneyEvidence(ledger, frozen);
    expect(result.complete).toBe(false);
    expect(
      result.cases.find((item) => item.caseId === row.case_id)?.gaps,
    ).toContain(kind);
  },
);

it("rejects C06 without the assigned language stratum and two-way media observations", () => {
  const ledger = syntheticLedger();
  const row = ledger.records.find((r) => r.case_id === "VA-C06")!;
  row.scope.language_stratum = "not_applicable";
  row.observed_effects.media_and_handoff_verified = null;
  const result = reconcileJourneyEvidence(ledger, frozen);
  expect(
    result.cases.find((item) => item.caseId === row.case_id),
  ).toMatchObject({
    passed: false,
    gaps: expect.arrayContaining(["scope", "observed_effects"]),
  });
});

it("rejects negative_1=fail on a passed VA-L01 record", () => {
  const ledger = syntheticLedger();
  const row = ledger.records.find((r) => r.case_id === "VA-L01")!;
  row.observed_effects.negative_assertions_checked = [
    "negative_1=fail",
    "negative_2=pass",
    "negative_3=pass",
  ];
  const result = reconcileJourneyEvidence(ledger, frozen);
  expect(result).toMatchObject({
    denominator: 38,
    passed: 37,
    unresolved: 1,
    complete: false,
  });
  expect(result.cases.find((item) => item.caseId === "VA-L01")?.gaps).toContain(
    "observed_effects",
  );
});

it.each([
  ["missing key", "VA-L01", ["negative_1=pass", "negative_2=pass"]],
  [
    "duplicate pass",
    "VA-L01",
    [
      "negative_1=pass",
      "negative_1=pass",
      "negative_2=pass",
      "negative_3=pass",
    ],
  ],
  [
    "duplicate fail before pass",
    "VA-L01",
    [
      "negative_1=fail",
      "negative_1=pass",
      "negative_2=pass",
      "negative_3=pass",
    ],
  ],
  [
    "duplicate pass before fail",
    "VA-L01",
    [
      "negative_1=pass",
      "negative_2=pass",
      "negative_3=pass",
      "negative_1=fail",
    ],
  ],
  [
    "duplicate replacing missing key",
    "VA-L01",
    ["negative_1=pass", "negative_1=pass", "negative_2=pass"],
  ],
  [
    "out-of-range key negative_4",
    "VA-L01",
    [
      "negative_1=pass",
      "negative_2=pass",
      "negative_3=pass",
      "negative_4=pass",
    ],
  ],
  [
    "out-of-range key negative_3 on 2-case VA-L03",
    "VA-L03",
    ["negative_1=pass", "negative_2=pass", "negative_3=pass"],
  ],
  [
    "unknown key negative_99",
    "VA-L01",
    ["negative_99=pass", "negative_2=pass", "negative_3=pass"],
  ],
  [
    "zero-indexed key negative_0",
    "VA-L01",
    ["negative_0=pass", "negative_1=pass", "negative_2=pass"],
  ],
  [
    "case-prefixed key",
    "VA-L01",
    ["VA-L01_negative_1=pass", "negative_2=pass", "negative_3=pass"],
  ],
  [
    "key with trailing space",
    "VA-L01",
    ["negative_1 =pass", "negative_2=pass", "negative_3=pass"],
  ],
  [
    "empty value",
    "VA-L01",
    ["negative_1=", "negative_2=pass", "negative_3=pass"],
  ],
  ["blank entry", "VA-L01", ["   ", "negative_2=pass", "negative_3=pass"]],
  ["empty key", "VA-L01", ["=pass", "negative_2=pass", "negative_3=pass"]],
  ["bare text without equals", "VA-L01", ["synthetic negative assertion"]],
  [
    "legacy negative_cases prose on VA-L01",
    "VA-L01",
    catalog.cases.find((c) => c.case_id === "VA-L01")!.negative_cases.slice(),
  ],
  [
    "value true instead of pass",
    "VA-L01",
    ["negative_1=true", "negative_2=pass", "negative_3=pass"],
  ],
  [
    "value failed instead of pass",
    "VA-L01",
    ["negative_1=failed", "negative_2=pass", "negative_3=pass"],
  ],
  [
    "uppercase value PASS",
    "VA-L01",
    ["negative_1=PASS", "negative_2=pass", "negative_3=pass"],
  ],
] as const)(
  "rejects %s in passed %s negative_assertions_checked",
  (_label, caseId, entries) => {
    const ledger = syntheticLedger();
    const row = ledger.records.find((r) => r.case_id === caseId)!;
    row.observed_effects.negative_assertions_checked = [...entries];
    const result = reconcileJourneyEvidence(ledger, frozen);
    expect(result).toMatchObject({
      denominator: 38,
      passed: 37,
      unresolved: 1,
      complete: false,
    });
    expect(result.cases.find((item) => item.caseId === caseId)?.gaps).toContain(
      "observed_effects",
    );
  },
);

it("accepts formal negative_assertions_checked regardless of entry order", () => {
  const ledger = syntheticLedger();
  const row = ledger.records.find((r) => r.case_id === "VA-L01")!;
  row.observed_effects.negative_assertions_checked = [
    "negative_3=pass",
    "negative_2=pass",
    "negative_1=pass",
  ];
  expect(reconcileJourneyEvidence(ledger, frozen)).toMatchObject({
    denominator: 38,
    passed: 38,
    unresolved: 0,
    complete: true,
  });
});

it.each([
  ["same timezone 1s earlier", "2026-12-10T10:00:00Z", "2026-12-10T09:59:59Z"],
  [
    "same timezone 1ms earlier",
    "2026-12-10T10:00:00.000Z",
    "2026-12-10T09:59:59.999Z",
  ],
  [
    "cross-timezone earlier",
    "2026-12-10T10:00:00Z",
    "2026-12-10T17:59:59+08:00",
  ],
] as const)(
  "rejects reviewer.reviewed_at earlier than executed_at (%s)",
  (_label, executedAt, reviewedAt) => {
    const ledger = syntheticLedger();
    const row = ledger.records.find((r) => r.case_id === "VA-L01")!;
    row.executed_at = executedAt;
    row.reviewer.reviewed_at = reviewedAt;
    const result = reconcileJourneyEvidence(ledger, frozen);
    expect(result).toMatchObject({
      denominator: 38,
      passed: 37,
      unresolved: 1,
      complete: false,
    });
    expect(
      result.cases.find((item) => item.caseId === "VA-L01")?.gaps,
    ).toContain("reviewer");
  },
);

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
] as const)(
  "accepts reviewer timing (%s)",
  (_label, executedAt, reviewedAt) => {
    const ledger = syntheticLedger();
    const row = ledger.records.find((r) => r.case_id === "VA-L01")!;
    row.executed_at = executedAt;
    row.reviewer.reviewed_at = reviewedAt;
    expect(reconcileJourneyEvidence(ledger, frozen)).toMatchObject({
      denominator: 38,
      passed: 38,
      unresolved: 0,
      complete: true,
    });
  },
);
