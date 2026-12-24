import type { ArtifactReceipt } from "../voice-langgeoqa-evidence/reconcile";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import plan from "../../fixtures/voice-customer-service/stratified-corpus-plan.json";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import type {
  EvidenceRecord,
  EvidenceArtifact,
} from "../voice-telephony-evidence/reconcile";
import { expect, it } from "vitest";
import {
  releaseDenominator,
  reconcileReleaseCoverage,
  type LevelReceipt,
  type CoverageInput,
} from "./coverage";

it("counts overlapping obligations independently of executions and case totals", () => {
  expect(releaseDenominator()).toEqual({
    cases: 86,
    items: 295,
    byLevel: {
      D1_contract_unit: 78,
      D1_real_db: 55,
      D2_formal_composition_live_provider: 77,
      D3_live_telephony_pstn: 67,
      D3_human_audio_stratified: 16,
      D4_pilot_cutover: 2,
    },
  });
});

it("lists each original obligation as unexecuted without editing the ledger", () => {
  const before = structuredClone(initial);
  const report = reconcileReleaseCoverage();
  const ids = catalog.cases.flatMap((c) =>
    c.required_evidence_levels.map((l) => c.case_id + "/" + l),
  );
  expect(report.cases).toHaveLength(86);
  expect(report.unexecuted).toEqual(ids);
  expect(report.unresolved).toEqual(ids);
  expect(report.verified).toBe(0);
  expect(report.issues).toContain("freeze");
  expect(initial).toEqual(before);
});

const contract = "D1_contract_unit";
const db = "D1_real_db";
const d2 = "D2_formal_composition_live_provider";
const phone = "D3_live_telephony_pstn";
const human = "D3_human_audio_stratified";
const pilot = "D4_pilot_cutover";
const proof: Record<
  LevelReceipt["level"],
  [LevelReceipt["evidence_class"], EvidenceArtifact["kind"]]
> = {
  [contract]: ["contract_unit", "static_audit_report"],
  [db]: ["real_db", "db_receipt_snapshot"],
  [d2]: ["live_provider", "tool_execution_trace"],
  [phone]: ["live_pstn_telephony", "media_handoff_proof"],
  [human]: ["human_audio_eval", "human_rater_sheet"],
  [pilot]: ["pilot_cutover", "static_audit_report"],
};

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

// Only the external ledger, manifest, source observations and private byte
// store are synthetic. All QA checks run unchanged. No actual calls or DB.
function example(...ids: string[]) {
  const frozen = {
    merge_sha: "a".repeat(40),
    pr_candidate_sha: "b".repeat(40),
    manifest_ref: "urn:test:freeze",
    product_sha256: hash("product"),
    config_version: "cfg1",
    data_version: "db1",
    product_ref: "test-product",
    provider_profile_version: "profile1",
    prompt_version: "prompt1",
  };
  const deployment = {
    run_id: "987",
    deployed_sha: "c".repeat(40),
    deployed_product_sha256: frozen.product_sha256,
  };
  const store = new Map<string, Uint8Array>();
  const receipts: LevelReceipt[] = [];
  const records = structuredClone(
    initial.records,
  ) as unknown as EvidenceRecord[];
  for (const record of records) {
    const { case_id, required_evidence_levels: levels } = record;
    if (!ids.includes(case_id)) continue;
    const spec = catalog.cases.find((c) => c.case_id === case_id)!;
    function attach(kind: EvidenceArtifact["kind"], key: string) {
      const value = case_id + "/" + key;
      const ref = "urn:test:" + value;
      store.set(ref, Buffer.from(value));
      const artifact: EvidenceArtifact = {
        kind,
        immutable_ref: ref,
        sha256: hash(value),
        pii_redacted: true,
        storage_tier: "controlled_external_evidence_store",
      };
      record.artifacts.push(artifact);
      return artifact;
    }
    for (const level of levels) {
      if (level === "D0_design") throw new Error("unexpected design level");
      const [evidence_class, kind] = proof[level];
      const deployed = [phone, human, pilot].includes(level);
      receipts.push({
        ...frozen,
        case_id,
        level,
        evidence_class,
        candidate_sha: frozen.merge_sha,
        checkout_sha: frozen.merge_sha,
        run_id: "123",
        status: "passed",
        execution: "measured",
        ...(level === d2 && { provider_path: "formal_composition" as const }),
        samples: 1,
        environment: deployed ? "deployed" : "isolated_hosted",
        ...(deployed && { deployment: { ...deployment } }),
        artifact: { ...attach(kind, level) },
      });
      record.evidence_class = evidence_class;
    }
    if (levels.includes(human))
      attach("controlled_audio_recording", "recording");
    record.candidate_sha = frozen.merge_sha;
    record.evidence_levels = [...levels].reverse();
    record.scope = {
      product_ref: frozen.product_ref,
      line_ref: "line1",
      provider_profile_version: frozen.provider_profile_version,
      prompt_version: frozen.prompt_version,
      tool_schema_version: catalog.tool_contract_version,
      language_stratum: spec.stratification.language_stratum,
    };
    record.status = "passed";
    record.executed_at = "2026-12-12T00:01:00Z";
    record.reviewer = {
      reviewer_id: "reviewer",
      review_role: "independent_agent_reviewer",
      verdict: "approved",
      reviewed_at: "2026-12-12T00:02:00Z",
    };
    record.observed_effects = {
      dialogue_summary: "test",
      tool_calls_observed: ["trace"],
      domain_receipts_verified: ["snapshot"],
      media_and_handoff_verified: "media",
      negative_assertions_checked:
        spec.full_acceptance_owner === "VCS-JOURNEYQA-001"
          ? spec.negative_cases.map((_, i) => "negative_" + (i + 1) + "=pass")
          : ["negative"],
      discrepancies: [],
    };
    record.full_service_still_unverified = false;
  }
  return {
    ledger: {
      records,
      frozen_candidate_f_sha: frozen.merge_sha,
      frozen_candidate_f_manifest_ref: frozen.manifest_ref,
    },
    frozen,
    store,
    receipts,
    deployments: [
      { ...frozen, ...deployment, candidate_sha: frozen.merge_sha },
    ],
  } satisfies CoverageInput;
}

function item(input: CoverageInput, id: string, level: string) {
  return reconcileReleaseCoverage(input)
    .cases.find((c) => c.case_id === id)!
    .items.find((i) => i.level === level)!;
}

it("keeps the PR, merge, checkout, deploy and evidence identities distinct", () => {
  const input = example("VA-L01", "VA-C06", "VA-A03", "VA-A06", "VA-R01");
  const before = structuredClone(input);
  const result = reconcileReleaseCoverage(input);
  expect(result.verified).toBe(input.receipts.length);
  expect(result.full_acceptance_pass_credit).toBe(false);
  expect(result.pr_candidate_sha).toBe(input.frozen.pr_candidate_sha);
  expect(result.merge_sha).toBe(input.frozen.merge_sha);
  expect(item(input, "VA-L01", phone)).toMatchObject({
    status: "verified",
    candidate_sha: input.frozen.merge_sha,
    checkout_sha: input.frozen.merge_sha,
    deployed_sha: input.deployments[0]!.deployed_sha,
    run_id: "123",
    deployment_run_id: "987",
    artifact_sha256: hash("VA-L01/" + phone),
  });
  expect(structuredClone(input)).toEqual(before);
});

it.each([phone, human])(
  "removing only the %s receipt leaves exactly one extra gap",
  (level) => {
    const input = example("VA-C06");
    const before = reconcileReleaseCoverage(input);
    input.receipts = input.receipts.filter((r) => r.level !== level);
    const after = reconcileReleaseCoverage(input);
    expect(
      after.unresolved.filter((id) => !before.unresolved.includes(id)),
    ).toEqual(["VA-C06/" + level]);
    expect(after.verified).toBe(before.verified - 1);
    expect(item(input, "VA-C06", level)).toMatchObject({
      status: "unknown",
      gaps: ["missing_receipt"],
    });
  },
);

it.each([
  "candidate_sha",
  "pr_candidate_sha",
  "checkout_sha",
  "product_sha256",
  "config_version",
  "data_version",
  "prompt_version",
  "provider_profile_version",
  "product_ref",
  "run_id",
] as const)("rejects a mixed or missing %s on just one source", (key) => {
  const input = example("VA-L01");
  input.receipts.find((r) => r.level === db)![key] = "f".repeat(40);
  expect(item(input, "VA-L01", db).gaps).toContain("source");
  expect(item(input, "VA-L01", contract).verified).toBe(true);
});

it("does not infer F from a PR, matching ledger or a different manifest", () => {
  const input = example("VA-A03");
  input.frozen.merge_sha = input.frozen.pr_candidate_sha;
  expect(reconcileReleaseCoverage(input).verified).toBe(0);
  input.ledger.frozen_candidate_f_sha = input.frozen.merge_sha;
  expect(item(input, "VA-A03", contract).gaps).toContain("candidate_sha");
  input.ledger.frozen_candidate_f_manifest_ref = "urn:other:manifest";
  expect(reconcileReleaseCoverage(input).issues).toContain("freeze");
});

it("requires independent deployed product and run readback even on a green workflow", () => {
  const input = example("VA-L01");
  const r = input.receipts.find((r) => r.level === phone)!;
  expect(item({ ...input, deployments: [] }, "VA-L01", phone).gaps).toContain(
    "deployment",
  );
  r.deployment!.deployed_product_sha256 = hash("other");
  input.deployments[0]!.deployed_product_sha256 = hash("other");
  expect(item(input, "VA-L01", phone).gaps).toContain("deployment");
  delete r.deployment;
  r.environment = "isolated_hosted";
  expect(item(input, "VA-L01", phone).gaps).toContain("deployment");
});

it("blocks both sides of artifact reuse even with a matching ledger and same case", () => {
  const input = example("VA-C06");
  const r = input.receipts.find((r) => r.level === human)!;
  r.artifact = input.receipts.find((r) => r.level === phone)!.artifact;
  expect(item(input, "VA-C06", phone).gaps).toContain("reused_artifact");
  expect(item(input, "VA-C06", human).gaps).toContain("artifact_binding");
  input.receipts = [r];
  expect(item(input, "VA-C06", human).verified).toBe(false);
});

it("checks both the registered reference and actual bytes", () => {
  const input = example("VA-A03");
  const r = input.receipts[0]!;
  r.artifact.sha256 = hash("different");
  expect(item(input, "VA-A03", contract).gaps).toContain("artifact_binding");
  input.store.set(r.artifact.immutable_ref, Buffer.from("different"));
  expect(item(input, "VA-A03", contract).gaps).toContain("artifacts");
  input.store.clear();
  expect(item(input, "VA-A03", contract).gaps).toContain("artifacts");
});

it.each(["failed", "blocked", "not_run"] as const)(
  "preserves %s in both the case and source results",
  (status) => {
    const input = example("VA-R01", "VA-A03");
    const record = input.ledger.records.find((r) => r.case_id === "VA-A03")!;
    record.status = status;
    record.full_service_still_unverified = true;
    if (status === "blocked")
      record.blocker = {
        reason: "unavailable",
        unblock_condition: "restore",
        missing_environment: ["fixture"],
      };
    input.receipts.find((r) => r.level === d2)!.status = status;
    expect(item(input, "VA-R01", d2).status).toBe(status);
    expect(item(input, "VA-A03", contract).status).toBe(status);
    expect(
      reconcileReleaseCoverage(input).unexecuted.includes("VA-R01/" + d2),
    ).toBe(status === "not_run");
  },
);

it("retains conflicting results, never elects a winner or pads the denominator", () => {
  const input = example("VA-A03", "VA-A06");
  const row = input.ledger.records.find((r) => r.case_id === "VA-A06")!;
  input.ledger.records.push({ ...row, status: "failed" });
  const source = input.receipts.find((r) => r.case_id === "VA-A03")!;
  input.receipts.push({ ...source, status: "not_run" });
  const result = reconcileReleaseCoverage(input);
  expect(result.cases.find((c) => c.case_id === "VA-A06")).toMatchObject({
    statuses: ["passed", "failed"],
    gaps: ["duplicate_record"],
  });
  expect(item(input, "VA-A03", contract)).toMatchObject({
    receiptStatuses: ["passed", "not_run"],
    gaps: ["duplicate_receipt"],
    verified: false,
  });
  expect(result.unresolved).toHaveLength(295);
  expect(result.verified).toBe(0);
});

it("does not accept case or workflow success, skips, preflight, empty samples or simulations", () => {
  const input = example("VA-L01", "VA-R01");
  const reasons = [
    { execution: "preflight" },
    { execution: "skipped" },
    { execution: "simulated" },
    { samples: 0 },
    { status: "success" },
    { evidence_class: "contract_unit" },
  ];
  input.receipts.forEach((r, i) => Object.assign(r, reasons[i]));
  expect(reconcileReleaseCoverage(input).verified).toBe(0);
  expect(reconcileReleaseCoverage({ ...input, receipts: [] }).verified).toBe(0);
});

it("keeps unknown cases, malformed or missing records and extra levels out of the denominator", () => {
  const input = example("VA-A03", "VA-A06");
  const row = input.ledger.records.find((r) => r.case_id === "VA-A03")!;
  row.reviewer = null;
  input.receipts.push({ ...input.receipts[0]!, level: phone });
  const records = input.ledger.records.filter((r) => r.case_id !== "VA-A06");
  const report = reconcileReleaseCoverage({
    ...input,
    ledger: {
      ...input.ledger,
      records: [null, ...records, { case_id: "VA-A99" }],
    },
  });
  expect(report.issues).toEqual([
    "unexpected_record",
    "unexpected_record",
    "unexpected_receipt",
  ]);
  expect(report.verified).toBe(0);
  expect(report.cases.find((c) => c.case_id === "VA-A06")!.gaps).toContain(
    "missing_record",
  );
  expect(report.unresolved).toHaveLength(295);
});

it("does not substitute a smaller requirement list or the wrong owner", () => {
  const input = example("VA-R06");
  const row = input.ledger.records.find((r) => r.case_id === "VA-R06")!;
  row.required_evidence_levels = [db];
  row.evidence_levels = [db];
  row.full_acceptance_owner = "VCS-DBQA-001";
  row.requirement_ids = ["VC-15"];
  expect(item(input, "VA-R06", d2).gaps).toEqual(
    expect.arrayContaining([
      "required_evidence_levels",
      "owner",
      "requirement_ids",
      "missing_level",
    ]),
  );
  expect(reconcileReleaseCoverage(input).verified).toBe(0);
});

it("defers to the actual QA checks even with nominally green level receipts", () => {
  const input = example("VA-L01", "VA-H01", "VA-M01");
  input.ledger.records.find(
    (r) => r.case_id === "VA-L01",
  )!.observed_effects!.tool_calls_observed = [];
  const result = reconcileReleaseCoverage(input);
  for (const id of ["VA-L01", "VA-H01", "VA-M01"]) {
    const c = result.cases.find((c) => c.case_id === id)!;
    expect(c.gaps).toEqual([]);
    expect(c.ownerGaps.length).toBeGreaterThan(0);
    expect(c.items.some((i) => i.verified)).toBe(false);
  }
});

it("uses the A07/A08 reconciler for event provenance, even with matching deployment pins", () => {
  const input = example("VA-A07", "VA-A08");
  const cutover = {
    candidate_sha: input.frozen.merge_sha,
    product_sha256: input.frozen.product_sha256,
    config_version: input.frozen.config_version,
    data_version: input.frozen.data_version,
    scope: input.ledger.records.find((r) => r.case_id === "VA-A07")!
      .scope as Record<keyof EvidenceRecord["scope"], string>,
    deployed_sha: input.deployments[0]!.deployed_sha,
    run_id: "987",
    workflow_sha256: hash("absent"),
  };
  for (const id of ["VA-A07", "VA-A08"]) {
    expect(item(input, id, pilot).gaps).toContain("cutover_pins");
    const result = item({ ...input, cutover }, id, pilot);
    expect(result.gaps).toContain("hosted_workflow_run");
    expect(result.verified).toBe(false);
  }
});

it("does not borrow a provider pass for a missing or rejected Audio-SIP scope", () => {
  const input = example("VA-R01");
  const receipt = input.receipts.find((r) => r.level === d2)!;
  delete receipt.provider_path;
  expect(item(input, "VA-R01", d2).gaps).toContain("provider_path");
  receipt.provider_path = "audio_sip";
  expect(item(input, "VA-R01", d2).gaps).toContain("audio.unresolved");
  receipt.audio = {
    profile: "audio-sip",
    scopeSha256: hash("scope"),
    attemptedAt: "2026-12-12T00:01:00.000Z",
  };
  expect(item(input, "VA-R01", d2).gaps).toContain("audio.unresolved");
  const fake = {
    ...receipt.audio,
    candidateSha: input.frozen.merge_sha,
    profile: receipt.provider_profile_version,
    formalStatus: "passed",
    fullyAccepted: true,
    artifactsVerified: true,
  };
  expect(item({ ...input, audioAttempts: [fake] }, "VA-R01", d2).verified).toBe(
    false,
  );
});

it("all 77 positive D2 submissions still leave both D4 cases unexecuted", () => {
  const ids = catalog.cases
    .filter((c) => c.required_evidence_levels.includes(d2))
    .map((c) => c.case_id);
  const input = example(...ids);
  input.receipts = input.receipts.filter((r) => r.level === d2);
  expect(input.receipts.filter((r) => r.status === "passed")).toHaveLength(77);
  const report = reconcileReleaseCoverage(input);
  const provider = report.cases
    .flatMap((c) => c.items)
    .filter((i) => i.level === d2);
  expect(
    provider.filter((i) => i.receiptStatuses[0] === "passed"),
  ).toHaveLength(77);
  // The synthetic ledger supplies no independent bridge or language receipts.
  // Neither owner can be credited from provider submissions alone.
  const eligible = catalog.cases.filter(
    (c) =>
      ids.includes(c.case_id) &&
      ["VCS-JOURNEYQA-001", "VCS-INTEGRATION-001"].includes(
        c.full_acceptance_owner,
      ),
  );
  expect(provider.filter((i) => i.verified).map((i) => i.id)).toEqual(
    eligible.map((c) => c.case_id + "/" + d2),
  );
  for (const id of ["VA-A07", "VA-A08"]) {
    expect(report.unexecuted).toContain(id + "/" + pilot);
    expect(report.unresolved).toContain(id + "/" + pilot);
  }
  expect(report.full_service_still_unverified).toBe(true);
  expect(report.full_acceptance_pass_credit).toBe(false);
});

it("retains an explicit non-run without inventing a run ID or artifact", () => {
  const input = example("VA-R01");
  const result = item(
    {
      ...input,
      receipts: [{ case_id: "VA-R01", level: d2, status: "not_run" }],
    },
    "VA-R01",
    d2,
  );
  expect(result).toMatchObject({
    status: "not_run",
    unexecuted: true,
    verified: false,
    artifact_sha256: null,
    run_id: null,
  });
});

it("lists skipped and preflight only executions separately from unknown evidence", () => {
  const input = example("VA-R06");
  input.receipts.find((r) => r.level === db)!.execution = "skipped";
  input.receipts.find((r) => r.level === d2)!.execution = "preflight";
  input.receipts = input.receipts.filter((r) => r.level !== contract);
  expect(
    reconcileReleaseCoverage(input).unexecuted.filter((id) =>
      id.startsWith("VA-R06/"),
    ),
  ).toEqual(["VA-R06/" + db, "VA-R06/" + d2]);
  expect(item(input, "VA-R06", contract).status).toBe("unknown");
});

it("rejects a stale deployment readback even when product bytes match", () => {
  const input = example("VA-L01");
  input.deployments[0]!.config_version = "old";
  expect(item(input, "VA-L01", phone).gaps).toContain("deployment");
  expect(item(input, "VA-L01", d2).verified).toBe(true);
});

it("rejects a D2 trace relabeled as D1 even if the D2 receipt is omitted", () => {
  const input = example("VA-R01");
  const trace = input.receipts.find((r) => r.level === d2)!.artifact;
  input.receipts = input.receipts.filter((r) => r.level === contract);
  input.receipts[0]!.artifact = trace;
  expect(item(input, "VA-R01", contract).gaps).toContain("artifact_binding");
});

it("distinguishes shared auxiliary evidence from contradictory references", () => {
  const input = example("VA-A03", "VA-A06");
  const records = input.ledger.records.filter((r) => r.status === "passed");
  const ref = "urn:test:workflow";
  input.store.set(ref, Buffer.from("workflow"));
  for (const record of records)
    record.artifacts.push({
      immutable_ref: ref,
      sha256: hash("workflow"),
      pii_redacted: true,
      kind: "hosted_workflow_run",
      storage_tier: "github_hosted_run_artifact",
    });
  expect(reconcileReleaseCoverage(input).verified).toBe(2);
  records[1]!.artifacts.at(-1)!.sha256 = hash("different");
  expect(reconcileReleaseCoverage(input).verified).toBe(0);
  expect(item(input, "VA-A03", contract).gaps).toContain("conflicting_ref");
});

it.each([
  ["VA-C06", phone, human],
  ["VA-R01", d2, contract],
] as const)(
  "rejects %s primary bytes under another ref even without the original receipt",
  (id, from, to) => {
    const input = example(id);
    const original = input.receipts.find((r) => r.level === from)!.artifact;
    const copy = input.receipts.find((r) => r.level === to)!.artifact;
    const row = input.ledger.records.find((r) => r.case_id === id)!;
    const member = row.artifacts.find(
      (a) => a.immutable_ref === copy.immutable_ref,
    )!;
    input.store.set(
      copy.immutable_ref,
      input.store.get(original.immutable_ref)!,
    );
    member.sha256 = copy.sha256 = original.sha256;
    expect(item(input, id, from).gaps).toContain("reused_artifact");
    input.receipts = input.receipts.filter((r) => r.level !== from);
    expect(item(input, id, to).gaps).toContain("reused_artifact");
    expect(item(input, id, from).gaps).toContain("missing_receipt");
  },
);

it.each([
  ["VA-R02", db, "domain_receipts_verified"],
  ["VA-R05", d2, "domain_receipts_verified"],
  ["VA-R02", db, "tool_calls_observed"],
  ["VA-R01", d2, "tool_calls_observed"],
] as const)(
  "requires applicable %s %s observations in %s",
  (id, level, key) => {
    const input = example(id);
    const effects = input.ledger.records.find(
      (r) => r.case_id === id,
    )!.observed_effects!;
    expect(item(input, id, level).verified).toBe(true);
    for (const values of [[], ["   "], ["pending"]]) {
      effects[key] = values;
      expect(item(input, id, level)).toMatchObject({
        status: "unknown",
        verified: false,
        gaps: expect.arrayContaining(["observed_effects." + key]),
      });
    }
    expect(item(input, id, contract).verified).toBe(true);
  },
);

it("allows inapplicable tool and receipt observations on cleanup and tool-free D2", () => {
  const input = example("VA-A03", "VA-A01");
  for (const row of input.ledger.records) {
    if (!row.observed_effects) continue;
    row.observed_effects.tool_calls_observed = [];
    row.observed_effects.domain_receipts_verified = [];
  }
  expect(reconcileReleaseCoverage(input).verified).toBe(input.receipts.length);
});

function withRef(ref: string) {
  const input = example("VA-A03");
  const artifact = input.receipts[0]!.artifact;
  input.store.set(ref, input.store.get(artifact.immutable_ref)!);
  artifact.immutable_ref = ref;
  input.ledger.records.find(
    (r) => r.case_id === "VA-A03",
  )!.artifacts[0]!.immutable_ref = ref;
  return input;
}

it.each([
  "https://",
  "https://?id=1",
  "urn:test:",
  "store://",
  "voice-evidence://controlled/sha256/",
])("rejects an empty artifact target %s even with matching bytes", (ref) => {
  expect(item(withRef(ref), "VA-A03", contract).gaps).toContain("artifacts");
});

it.each([
  "https://",
  "urn:test:",
  "store://#id",
  "voice-evidence://controlled/sha256/",
])("rejects an empty freeze target %s even when repeated", (ref) => {
  const input = example("VA-A03");
  input.frozen.manifest_ref = input.ledger.frozen_candidate_f_manifest_ref =
    ref;
  expect(reconcileReleaseCoverage(input).issues).toContain("freeze");
  expect(reconcileReleaseCoverage(input).verified).toBe(0);
});

it("accepts a controlled primary with a matching digest and a URN manifest", () => {
  const input = withRef(
    "voice-evidence://controlled/sha256/" + hash("VA-A03/" + contract),
  );
  expect(item(input, "VA-A03", contract).verified).toBe(true);
});

it.each([
  ["not_run", "candidate_sha"],
  ["failed", "checkout_sha"],
  ["blocked", "pr_candidate_sha"],
  ["not_run", "config_version"],
  ["failed", "product_sha256"],
  ["blocked", "prompt_version"],
] as const)("isolates a %s receipt with a different %s", (status, key) => {
  const input = example("VA-R01");
  const r = input.receipts.find((r) => r.level === d2)!;
  r.status = status;
  r[key] = "d".repeat(40);
  r.execution = "skipped";
  expect(item(input, "VA-R01", d2)).toMatchObject({
    status: "unknown",
    receiptStatuses: [status],
    unexecuted: false,
    gaps: expect.arrayContaining(["source", "receipt." + status]),
  });
});

it("isolates a foreign ledger non-run and keeps its original status", () => {
  const input = example("VA-R01");
  const row = input.ledger.records.find((r) => r.case_id === "VA-R01")!;
  row.status = "not_run";
  row.candidate_sha = "d".repeat(40);
  row.full_service_still_unverified = true;
  const result = reconcileReleaseCoverage(input).cases.find(
    (c) => c.case_id === row.case_id,
  )!;
  expect(result.statuses).toEqual(["not_run"]);
  expect(result.gaps).toContain("candidate_sha");
  expect(
    result.items.every((i) => !i.unexecuted && i.status === "unknown"),
  ).toBe(true);
});

// Minimal single-case bundles go through the actual Audio-SIP report and
// its canonical case map. No synthetic report or injected verdict.
function audioExample(
  status: "not_run" | "blocked" | "fail",
  attemptedAt = "2026-12-14T00:00:00.000Z",
) {
  const {
    VERSION: version,
    DETERMINISTIC,
    fixtureSha256,
    artifactRef,
    manifestSha256,
  } = createRequire(import.meta.url)(
    "../../e2e/voice-audio/evidence/format.mjs",
  );
  const caseId = "VA-R01";
  const input = example(caseId);
  const receipt = input.receipts.find((r) => r.level === d2)!;
  const candidateSha = input.frozen.merge_sha;
  const profile = "media-only-deterministic-fixture";
  const scope = {
    candidateSha,
    profile,
    candidateIdHash: hash("candidate"),
    apiImageDigest: "sha256:" + hash("api"),
    workerImageDigest: "sha256:" + hash("worker"),
    pbxPackageDigest: "sha256:" + hash("pbx"),
    pbxModuleManifest: artifactRef(hash("modules")),
    schemaVersion: "1",
    migrationSha256: hash("migration"),
    fixtureSha256,
    dataSha256: hash("data"),
    configSha256: hash("config"),
    corpusSha256: hash("corpus"),
    promptSha256: hash("prompt"),
    toolSchemaSha256: hash("tools"),
    environment: "isolated_hosted",
    runNamespaceHash: hash("namespace"),
    evidenceClass: DETERMINISTIC,
    provider: "deterministic",
    model: "fixture-model",
    region: "fixture-region",
    protocol: "fixture-protocol",
    audioProfile: {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: 20,
    },
    costCeilingUsdMicros: 0,
  };
  const plan = {
    version,
    cases: [
      {
        caseId,
        audioSource: "synthetic_tts",
        tools: [],
        geo: false,
        dispatch: "none",
        handoff: "none",
        minIndependentRaters: 0,
      },
    ],
  };
  const scopeSha256 = manifestSha256(scope);
  const planSha256 = manifestSha256(plan);
  const runIdHash = hash(attemptedAt);
  const stage = "SIP_SIGNALING";
  const trace = artifactRef(hash("checkpoint"));
  const record = {
    version,
    caseId,
    status,
    scopeSha256,
    runIdHash,
    ...(status === "blocked" && {
      blocker: { stage, reason: "missing_runner", unblockEvidence: trace },
    }),
    ...(status === "fail" && {
      execution: {
        startedAt: attemptedAt,
        endedAt: new Date(Date.parse(attemptedAt) + 5000).toISOString(),
        collectorIdHash: hash("collector"),
        hostedExecution: artifactRef(hash("execution")),
        correlation: { attemptIdHash: hash("attempt") },
        observed: {},
        checkpoints: [{ stage, atMs: 0, result: "fail", trace }],
      },
      failure: { firstFailedStage: stage, lastSuccessfulStage: null, trace },
    }),
  };
  const run = {
    version,
    runIdHash,
    scope,
    planSha256,
    cases: [{ caseId, caseSha256: manifestSha256(record) }],
  };
  const attempt = {
    candidateSha,
    profile,
    attemptedAt,
    bundle: { run, plan, cases: [record] },
    pins: { scopeSha256, planSha256 },
  };
  receipt.provider_path = "audio_sip";
  receipt.audio = { profile, attemptedAt, scopeSha256 };
  return { input: { ...input, audioAttempts: [attempt] }, receipt };
}

it.each([
  ["not_run", "not_run"],
  ["blocked", "blocked"],
  ["fail", "failed"],
] as const)(
  "retains formal audio %s alongside a rejected attempt",
  (underlying, formal) => {
    const { input } = audioExample(underlying);
    expect(item(input, "VA-R01", d2).audioStatus).toBe(formal);
    const report = reconcileReleaseCoverage({
      ...input,
      audioAttempts: [...input.audioAttempts, {}],
    });
    const result = report.cases
      .find((c) => c.case_id === "VA-R01")!
      .items.find((i) => i.level === d2)!;
    expect(result).toMatchObject({
      audioStatus: formal,
      status: formal,
      receiptStatuses: ["passed"],
      verified: false,
      unexecuted: formal === "not_run",
    });
    expect(result.gaps).toContain("audio.rejected");
    expect(report.audioRejected).toMatchObject([
      { index: 1, code: expect.any(String) },
    ]);
  },
);

it("retains formal audio non-run alongside a blocked receipt", () => {
  const { input, receipt } = audioExample("not_run");
  receipt.status = "blocked";
  expect(item(input, "VA-R01", d2)).toMatchObject({
    receiptStatuses: ["blocked"],
    audioStatus: "not_run",
    unexecuted: true,
    verified: false,
    gaps: expect.arrayContaining(["receipt.blocked", "audio.not_run"]),
  });
  receipt.audio!.attemptedAt = "2026-12-15T00:00:00.000Z";
  expect(item(input, "VA-R01", d2).audioStatus).toBeNull();
});

it("keeps matched audio evidence when duplicate receipts conflict", () => {
  const { input, receipt } = audioExample("not_run");
  input.receipts.push({ ...receipt, status: "blocked" });
  expect(item(input, "VA-R01", d2)).toMatchObject({
    receiptStatuses: ["passed", "blocked"],
    audioStatus: "not_run",
    unexecuted: true,
    verified: false,
    gaps: expect.arrayContaining(["duplicate_receipt", "audio.not_run"]),
  });
});

it("keeps the audio result but excludes a different checkout from F", () => {
  const { input, receipt } = audioExample("not_run");
  receipt.checkout_sha = "d".repeat(40);
  expect(item(input, "VA-R01", d2)).toMatchObject({
    audioStatus: "not_run",
    verified: false,
    unexecuted: false,
    status: "unknown",
    gaps: expect.arrayContaining(["source"]),
  });
});

it("does not attribute a mismatched ledger scope or duplicate source to F", () => {
  const input = example("VA-R01");
  const row = input.ledger.records.find((r) => r.case_id === "VA-R01")!;
  row.status = "failed";
  row.scope.prompt_version = "other";
  input.receipts.push({
    ...input.receipts.find((r) => r.level === d2)!,
    status: "not_run",
    checkout_sha: "d".repeat(40),
  });
  expect(item(input, "VA-R01", d2)).toMatchObject({
    receiptStatuses: ["passed", "not_run"],
    verified: false,
    unexecuted: false,
    status: "unknown",
    gaps: expect.arrayContaining(["scope", "source", "duplicate_receipt"]),
  });
});

// Synthetic byte store and call records for the real telephony batch check.
function phoneCase(
  id: string,
  media: string,
  domain: string[],
  tools?: string[],
) {
  const input = example(id);
  const row = input.ledger.records.find((r) => r.case_id === id)!;
  const spec = catalog.cases.find((s) => s.case_id === id)!;
  const receipt = input.receipts.find((r) => r.level === phone)!;
  const base = "evidence://telephony-dev-fixture/" + id + "/";
  const artifact = (
    kind: EvidenceArtifact["kind"],
    ref: string,
  ): EvidenceArtifact => {
    input.store.set(ref, Buffer.from(ref));
    return {
      kind,
      immutable_ref: ref,
      sha256: hash(ref),
      pii_redacted: true,
      storage_tier: "controlled_external_evidence_store",
    };
  };
  const a = artifact("controlled_audio_recording", base + "audio");
  const b = artifact("controlled_audio_recording", base + "other");
  input.frozen.manifest_ref = input.ledger.frozen_candidate_f_manifest_ref =
    "manifest://frozen-f4-20261215";
  input.deployments[0]!.manifest_ref = input.frozen.manifest_ref;
  const audit = artifact(
    "static_audit_report",
    input.frozen.manifest_ref + "/" + id,
  );
  const trace = artifact("tool_execution_trace", base + "trace");
  const snapshot = artifact("db_receipt_snapshot", base + "db");
  row.artifacts = [trace, a, snapshot, audit];
  for (const r of input.receipts) {
    r.manifest_ref = input.frozen.manifest_ref;
    r.artifact =
      r.level === phone
        ? a
        : row.artifacts.find((x) => x.kind === r.artifact.kind)!;
  }
  row.observed_effects = {
    dialogue_summary: media,
    tool_calls_observed: tools ?? spec.reproducible_inputs.expected_tools,
    domain_receipts_verified: [
      "candidate_version=" + row.candidate_sha,
      ...domain,
      ...(media === "connected"
        ? [
            "real_media_activation_ack=true",
            "bidirectional_audio_recording_ref=" + a.immutable_ref,
          ]
        : []),
    ],
    media_and_handoff_verified: "status=" + media,
    negative_assertions_checked: spec.negative_cases.map(
      (_, i) => "negative_" + (i + 1) + "=pass",
    ),
    discrepancies: [],
  };
  const calls = {
    [row.case_id]: {
      sameCase: true,
      sameCandidateSha: true,
      sameAttempt: true,
      sameLease: true,
      bridgeEstablished: true,
      ackBeforeBidirectionalMedia: true,
      bidirectionalMediaConfirmed: true,
      recordingDigestMatches: true,
      independentlyReviewed: true,
      tier: phone,
      expectedRecordingSha256: a.sha256,
    },
  } satisfies CoverageInput["calls"];
  return {
    input: { ...input, calls },
    row,
    receipt,
    b,
    audit,
    call: calls[id]!,
  };
}

function connectedCall() {
  const fixture = phoneCase(
    "VA-H08",
    "connected",
    [
      "same_attempt_lease_rebind=same_attempt",
      "db_human_owner=human",
      "agent_ui_receipt_view=visible",
    ],
    [
      "request_handoff(initiated_by=customer_request,reason_summary=x,customer_goal=y)=ok",
      "get_handoff_status(handoff_ref=ho_h08)=ok",
    ],
  );
  fixture.row.artifacts.unshift(fixture.b);
  return fixture;
}

it("binds H08 to the recording verified by the call owner regardless of attachment order", () => {
  const { input, receipt, b } = connectedCall();
  expect(item(input, "VA-H08", phone).gaps).toEqual([]);
  receipt.artifact = b;
  expect(item(input, "VA-H08", phone).gaps).toContain("artifact_binding");
});

it("preserves the H08 batch veto even if H07 also lacks a reviewer", () => {
  const { input, audit } = connectedCall();
  const sibling = input.ledger.records.find((r) => r.case_id === "VA-H07")!;
  Object.assign(
    sibling,
    example("VA-H07").ledger.records.find((r) => r.case_id === "VA-H07"),
  );
  sibling.artifacts = [{ ...audit }];
  sibling.reviewer = null;
  expect(item(input, "VA-H08", phone).verified).toBe(true);
  sibling.artifacts[0]!.sha256 = "c".repeat(64);
  const result = reconcileReleaseCoverage(input).cases.find(
    (c) => c.case_id === "VA-H08",
  )!;
  expect(result.ownerGaps).toContain(
    "CROSS_RECORD_ARTIFACT_REFERENCE_CONFLICT",
  );
  expect(result.gaps).toContain("conflicting_ref");
  expect(result.items.some((i) => i.verified)).toBe(false);
});

it("isolates malformed batch entries and retains recognizable sibling claims", () => {
  const { input, audit } = connectedCall();
  const records = input.ledger.records.filter((r) => r.case_id !== "VA-H07");
  for (const [artifacts, verified] of [
    [null, true],
    [{}, true],
    [[null], true],
    [[null, { ...audit, sha256: "c".repeat(64) }], false],
  ] as const) {
    const mixed = {
      ...input,
      ledger: {
        ...input.ledger,
        records: [null, ...records, { case_id: "VA-H07", artifacts }],
      },
    };
    expect(item(mixed, "VA-H08", phone).verified).toBe(verified);
  }
});

it.each([
  ["VA-R02", db, "domain_receipts_verified", ["not_run"]],
  ["VA-R01", d2, "tool_calls_observed", ["skipped"]],
  ["VA-R01", d2, "tool_calls_observed", ["trace", "preflight"]],
  ["VA-R01", d2, "negative_assertions_checked", ["negative_1=fail"]],
  [
    "VA-R01",
    d2,
    "negative_assertions_checked",
    ["negative_1=pass", "negative_2=failed"],
  ],
  ["VA-R05", d2, "media_and_handoff_verified", null],
  ["VA-R06", d2, "media_and_handoff_verified", "not_run"],
  ["VA-R06", d2, "domain_receipts_verified", []],
  ["VA-R06", d2, "domain_receipts_verified", ["snapshot=skipped"]],
] as const)("rejects incomplete %s %s %s (%j)", (id, level, key, value) => {
  const input = example(id);
  expect(item(input, id, level).verified).toBe(true);
  Object.assign(
    input.ledger.records.find((r) => r.case_id === id)!.observed_effects!,
    { [key]: value },
  );
  expect(item(input, id, level)).toMatchObject({
    verified: false,
    status: "unknown",
    gaps: expect.arrayContaining(["observed_effects." + key]),
  });
});

it("checks the D4 receipt run against the event pins independently of missing event bytes", () => {
  const input = example("VA-A07");
  const receipt = input.receipts[0]!;
  const cutover = {
    ...input.frozen,
    ...receipt.deployment!,
    candidate_sha: receipt.candidate_sha,
    scope: input.ledger.records.find((r) => r.case_id === "VA-A07")!
      .scope as Record<keyof EvidenceRecord["scope"], string>,
    workflow_sha256: hash("missing"),
  };
  const withPins = { ...input, cutover };
  expect(item(withPins, "VA-A07", pilot).gaps).toContain("source");
  receipt.run_id = cutover.run_id;
  expect(item(withPins, "VA-A07", pilot).gaps).not.toContain("source");
});

it.each([
  "candidate_sha",
  "pr_candidate_sha",
  "checkout_sha",
  "run_id",
  "product_sha256",
] as const)("does not attribute measured failures without %s to F", (key) => {
  const input = example("VA-R01");
  const r = input.receipts.find((r) => r.level === d2)!;
  const failed: CoverageInput["receipts"][number] = { ...r, status: "failed" };
  delete failed[key];
  expect(item({ ...input, receipts: [failed] }, "VA-R01", d2)).toMatchObject({
    receiptStatuses: ["failed"],
    status: "unknown",
    gaps: expect.arrayContaining(["source"]),
  });
});

it("retains an executed ledger failure with missing F only in raw statuses", () => {
  const input = example("VA-R01");
  const row = input.ledger.records.find((r) => r.case_id === "VA-R01")!;
  row.status = "failed";
  row.full_service_still_unverified = true;
  row.candidate_sha = null;
  const result = reconcileReleaseCoverage(input).cases.find(
    (c) => c.case_id === row.case_id,
  )!;
  expect(result.statuses).toEqual(["failed"]);
  expect(result.gaps).toContain("candidate_sha");
  expect(result.items.every((i) => i.status === "unknown")).toBe(true);
});

it("does not elect a negative status by submission order", () => {
  const input = example("VA-R01");
  const receipt = input.receipts.find((r) => r.level === d2)!;
  const receipts: LevelReceipt[] = [
    { ...receipt, status: "failed", run_id: "121" },
    { ...receipt, status: "blocked", run_id: "122" },
  ];
  for (const ordered of [receipts, [...receipts].reverse()]) {
    expect(item({ ...input, receipts: ordered }, "VA-R01", d2)).toMatchObject({
      status: "unknown",
      receiptStatuses: ordered.map((r) => r.status),
      verified: false,
    });
  }
});

function languageToolCalls(spec: (typeof catalog.cases)[number]): string[] {
  const { case_id } = spec;
  const { expected_tools, allowed_error_codes } = spec.reproducible_inputs;
  const resolveOutcome =
    case_id === "VA-G06"
      ? allowed_error_codes.some((code) => code === "LOCATION_AMBIGUOUS")
        ? "needs_input"
        : "unavailable"
      : "ok";
  return expected_tools.map((tool) => {
    if (tool === "resolve_location")
      return `resolve_location(mode=search)=${resolveOutcome}`;
    if (
      case_id === "VA-G11" &&
      tool === "prepare_booking" &&
      allowed_error_codes.some((code) => code === "RESOURCE_NOT_ACCESSIBLE")
    )
      return "prepare_booking(scope=cross_scope)=RESOURCE_NOT_ACCESSIBLE";
    if (tool === "respond_to_confirmation")
      return `respond_to_confirmation(decision=${case_id === "VA-M04" ? "correct" : "confirm"})=ok`;
    return `${tool}(case=${case_id})=ok`;
  });
}

// Supply the projections consumed by the real language/geo reconciler.
// Each product has a separate deployment readback under one freeze.
function languageCases(...ids: string[]) {
  const input = example(...(ids.length ? ids : ["VA-M06", "VA-G04", "VA-G09"]));
  const projections = new Map<string, ArtifactReceipt>();
  input.frozen.product_ref = "general_taxi";
  const deployment = input.deployments[0]!;
  input.deployments = [];
  for (const row of input.ledger.records.filter((r) => r.status === "passed")) {
    const { case_id } = row;
    const spec = catalog.cases.find((c) => c.case_id === case_id)!;
    row.observed_effects!.tool_calls_observed = languageToolCalls(spec);
    row.observed_effects!.negative_assertions_checked = spec.negative_cases.map(
      (_, i) => "negative_" + (i + 1) + "=pass",
    );
    const product_ref = spec.reproducible_inputs.session_setup.product_scope;
    row.scope.product_ref = product_ref;
    const run_id = String(900 + input.deployments.length);
    input.deployments.push({ ...deployment, product_ref, run_id });
    const native = case_id === "VA-M06";
    row.reviewer!.review_role = native
      ? "native_taiwanese_rater"
      : spec.required_environment.human_evaluator ===
          "automated_and_reviewer_audit"
        ? "independent_agent_reviewer"
        : "human_domain_evaluator";
    const caller = row.artifacts.find(
      (a) => a.kind === "controlled_audio_recording",
    );
    function attach(
      key: string,
      kind: EvidenceArtifact["kind"] = "controlled_audio_recording",
    ) {
      const immutable_ref = "urn:test:" + case_id + ":" + key;
      const artifact: EvidenceArtifact = {
        kind,
        immutable_ref,
        sha256: hash(immutable_ref),
        storage_tier: "controlled_external_evidence_store",
        pii_redacted: true,
      };
      row.artifacts.push(artifact);
      input.store.set(immutable_ref, Buffer.from(immutable_ref));
      return artifact;
    }
    const audio = caller ?? attach("caller");
    const output = native ? attach("output") : audio;
    if (!row.required_evidence_levels.includes(d2)) {
      attach("trace", "tool_execution_trace");
    }
    for (const a of row.artifacts) {
      const p: ArtifactReceipt = {
        case_id,
        kind: a.kind,
        sha256: a.sha256,
        candidate_sha: input.frozen.merge_sha,
      };
      projections.set(a.immutable_ref, p);
      if (a.kind === "tool_execution_trace") {
        p.evidence_levels = row.required_evidence_levels.filter(
          (l) => l === contract || l === d2,
        );
        p.critical_evidence_keys = spec.critical_evidence_keys;
        p.provenance = {
          synthetic_or_human: "human",
          modality_origin: "human_pstn_recording",
          replay: false,
          real_human_audio_acquired: true,
          consent_and_license_status: "licensed",
          annotation_status: "adjudicated_dual_rater",
          partition: "final_holdout",
          audio_sha256: audio.sha256,
        };
        p.measurements = { location: true, pickup_qualification: true };
      }
    }
    for (const r of input.receipts.filter((r) => r.case_id === case_id)) {
      r.product_ref = product_ref;
      if (r.deployment) r.deployment.run_id = run_id;
      const p = projections.get(r.artifact.immutable_ref)!;
      if (r.level !== d2) p.evidence_levels = [r.level];
      if (r.level === phone)
        p.measurements = {
          critical_readback: true,
          understanding: true,
          output: true,
        };
      if (r.level === human) {
        if (spec.stratification.language_stratum === "multi_stratum_cohort")
          p.strata = plan.mandatory_language_strata.map((s) => ({
            stratum_id: s.stratum_id,
            human_samples: s.min_holdout_samples_required,
            distinct_speakers: s.min_distinct_speakers_required,
            minimum_raters_per_sample: 2,
            excluded_samples_count: 0,
          }));
        p.audio_sha256 = output.sha256;
        p.raters = ["one", "two"].map((reviewer_id) => ({
          reviewer_id,
          qualification: spec.required_environment.human_evaluator,
          double_blind: true,
          intelligibility: 5,
          naturalness: 4,
          critical_content_fidelity: 5,
          critical_distortion: false,
        }));
        p.measurements = { understanding: true, output: true };
      }
    }
  }
  const langGeo: CoverageInput["langGeo"] = {
    resolveArtifact: (_id, _kind, ref) => projections.get(ref),
    isConsentCurrent: (_id, _digest, license) => license === "licensed",
  };
  return { ...input, langGeo };
}

it("keeps M06 rating output and caller audio separate from the PSTN proof", () => {
  const input = languageCases();
  const r = input.receipts.find(
    (r) => r.case_id === "VA-M06" && r.level === phone,
  )!;
  expect(item(input, r.case_id, phone).gaps).toEqual([]);
  for (const a of input.ledger.records
    .find((row) => row.case_id === r.case_id)!
    .artifacts.filter((a) => a.kind === "controlled_audio_recording")) {
    r.artifact = a;
    expect(item(input, r.case_id, phone).gaps).toContain("artifact_binding");
    expect(item(input, r.case_id, human).verified).toBe(true);
  }
});

it("allows M06, G04 and G09 product scopes to coexist on one candidate", () => {
  const input = languageCases();
  const report = reconcileReleaseCoverage(input);
  expect(
    report.cases
      .filter((c) => ["VA-M06", "VA-G04", "VA-G09"].includes(c.case_id))
      .map((c) => c.ownerGaps),
  ).toEqual([[], [], []]);
  expect(report.verified).toBe(input.receipts.length);
  const r = input.receipts.find(
    (r) => r.case_id === "VA-G04" && r.level === phone,
  )!;
  const readback = input.deployments.find(
    (d) => d.run_id === r.deployment!.run_id,
  )!;
  readback.product_ref = input.frozen.product_ref;
  expect(item(input, r.case_id, phone).gaps).toContain("deployment");
  r.product_ref = readback.product_ref;
  expect(item(input, r.case_id, phone).gaps).toContain("source");
  input.ledger.records.find(
    (row) => row.case_id === r.case_id,
  )!.scope.product_ref = r.product_ref;
  expect(item(input, r.case_id, phone).gaps).toContain("scope");
  expect(item(input, "VA-G09", phone).verified).toBe(true);
});

it("rejects release coverage for a language case when a negative assertion fails", () => {
  const input = languageCases("VA-M06");
  expect(reconcileReleaseCoverage(input).verified).toBe(input.receipts.length);
  const row = input.ledger.records.find((r) => r.case_id === "VA-M06")!;
  row.observed_effects!.negative_assertions_checked[0] = "negative_1=fail";
  const result = reconcileReleaseCoverage(input);
  const entry = result.cases.find((c) => c.case_id === "VA-M06")!;
  expect(entry.ownerGaps).toContain("observed_effects");
  expect(entry.items.some((i) => i.verified)).toBe(false);
  expect(result.verified).toBe(0);
});

it("rejects release coverage for a journey case when a negative assertion fails or review predates execution", () => {
  const input = example("VA-L01");
  expect(reconcileReleaseCoverage(input).verified).toBe(input.receipts.length);
  const row = input.ledger.records.find((r) => r.case_id === "VA-L01")!;
  row.observed_effects!.negative_assertions_checked[0] = "negative_1=fail";
  const failedNeg = reconcileReleaseCoverage(input);
  const negEntry = failedNeg.cases.find((c) => c.case_id === "VA-L01")!;
  expect(negEntry.ownerGaps).toContain("observed_effects");
  expect(negEntry.items.some((i) => i.verified)).toBe(false);
  expect(failedNeg.verified).toBe(0);

  const timedInput = example("VA-L01");
  const timedRow = timedInput.ledger.records.find(
    (r) => r.case_id === "VA-L01",
  )!;
  timedRow.reviewer!.reviewed_at = "2026-12-12T00:00:59Z";
  const failedTiming = reconcileReleaseCoverage(timedInput);
  const timingEntry = failedTiming.cases.find((c) => c.case_id === "VA-L01")!;
  expect(timingEntry.ownerGaps).toContain("reviewer");
  expect(timingEntry.items.some((i) => i.verified)).toBe(false);
  expect(failedTiming.verified).toBe(0);
});

it("matches separate scope readbacks from a shared deployment run without accepting duplicates", () => {
  const input = languageCases();
  for (const r of input.receipts) if (r.deployment) r.deployment.run_id = "765";
  for (const d of input.deployments) d.run_id = "765";
  expect(reconcileReleaseCoverage(input).verified).toBe(input.receipts.length);
  const duplicate = input.deployments.find(
    (d) => d.product_ref === "general_taxi",
  )!;
  input.deployments.push({ ...duplicate });
  expect(item(input, "VA-M06", phone).gaps).toContain("deployment");
  expect(item(input, "VA-G04", phone).verified).toBe(true);
});

it("does not replace a missing ledger with a positive source or lose a pinned failure", () => {
  const input = example("VA-R01");
  input.ledger.records = input.ledger.records.filter(
    (r) => r.case_id !== "VA-R01",
  );
  const r = input.receipts.find((r) => r.level === d2)!;
  expect(item(input, r.case_id, d2).verified).toBe(false);
  r.status = "failed";
  expect(item(input, r.case_id, d2)).toMatchObject({
    verified: false,
    status: "failed",
    receiptStatuses: ["failed"],
    gaps: expect.arrayContaining(["missing_record"]),
  });
});

function queuedCall() {
  const fixture = phoneCase(
    "VA-H01",
    "queued",
    [
      "raw_audio_ref=evidence://telephony-dev-fixture/VA-H01/audio",
      "model_handoff_tool_call=true",
      "queue_receipt=queued",
    ],
    [
      "request_handoff(initiated_by=customer_request,reason_summary=x,customer_goal=y)=queued",
    ],
  );
  Object.assign(fixture.call, {
    bridgeEstablished: false,
    ackBeforeBidirectionalMedia: false,
    bidirectionalMediaConfirmed: false,
  });
  return fixture;
}

it.each([
  "sameCase",
  "sameCandidateSha",
  "sameAttempt",
  "independentlyReviewed",
  "recordingDigestMatches",
] as const)(
  "requires %s on a recording pin even before a bridge exists",
  (flag) => {
    const { input, row, call } = queuedCall();
    expect(item(input, row.case_id, phone).gaps).toEqual([]);
    Object.assign(call, { [flag]: false });
    expect(item(input, row.case_id, phone).gaps).toContain("artifact_binding");
  },
);

it("does not let unrelated verification select another queued recording", () => {
  const { input, row, receipt, b, call } = queuedCall();
  const withoutPin = { ...input, calls: {} };
  expect(item(withoutPin, row.case_id, phone).verified).toBe(true);
  row.artifacts.push(b);
  expect(item(input, row.case_id, phone).verified).toBe(true);
  receipt.artifact = b;
  expect(item(withoutPin, row.case_id, phone).gaps).toContain(
    "artifact_binding",
  );
  Object.assign(call, {
    sameCandidateSha: false,
    sameAttempt: false,
    sameCase: false,
    independentlyReviewed: false,
    expectedRecordingSha256: b.sha256,
  });
  expect(item(input, row.case_id, phone).gaps).toContain("artifact_binding");
});

it.each([d2, human])("rejects a G04 audit projected only for %s", (level) => {
  const input = languageCases();
  const r = input.receipts.find(
    (r) => r.case_id === "VA-G04" && r.level === contract,
  )!;
  const p = input.langGeo.resolveArtifact(
    r.case_id,
    r.artifact.kind,
    r.artifact.immutable_ref,
  )!;
  expect(item(input, r.case_id, contract).verified).toBe(true);
  p.evidence_levels = [level];
  expect(item(input, r.case_id, contract).gaps).toContain("artifact_binding");
  expect(item(input, r.case_id, d2).verified).toBe(true);
});

function postHangup() {
  return phoneCase(
    "VA-R09",
    "closed",
    [
      "call_hangup_and_recording_closure=closed",
      "operation_terminal_receipt=failed",
      "notification_or_case_tracking_proof=succeeded",
      "operation_ref=op_r09_01",
    ],
    [
      "respond_to_confirmation",
      "get_operation_status(operation_ref=op_r09_01)=failed",
    ],
  );
}

it.each([
  ["R09 failed operation", postHangup],
  [
    "H09 failed late receipt",
    () =>
      phoneCase(
        "VA-H09",
        "connected",
        [
          "output_fence_drop_log=true",
          "owner_changed_rejection=rejected",
          "preserved_late_receipt_in_agent_ui=failed",
        ],
        ["get_operation_status(operation_ref=op_h09_accepted_01)=succeeded"],
      ),
  ],
  [
    "H10 blocked escalation",
    () =>
      phoneCase("VA-H10", "queued", [
        "contact_ref_source_and_scope=callback_contact",
        "callback_proposal_and_confirmation=confirmed",
        "db_durable_callback_receipt=succeeded",
        "scope_escalation_denial=blocked",
      ]),
  ],
] as const)("honors the telephony verdict for %s", (_, build) => {
  const { input, row } = build();
  const result = reconcileReleaseCoverage(input).cases.find(
    (c) => c.case_id === row.case_id,
  )!;
  expect(result.ownerGaps).toEqual([]);
  expect(result.items.filter((i) => !i.verified)).toEqual([]);
});

it.each([
  "notification_or_case_tracking_proof=failed",
  "operation_terminal_receipt=pending",
])("keeps the R09 owner veto on %s", (entry) => {
  const { input, row } = postHangup();
  row.observed_effects!.domain_receipts_verified.push(entry);
  const result = reconcileReleaseCoverage(input).cases.find(
    (c) => c.case_id === row.case_id,
  )!;
  expect(result.ownerGaps.length).toBeGreaterThan(0);
  expect(result.items.some((i) => i.verified)).toBe(false);
});

it.each([false, true])(
  "keeps a failed D2 separate from D1 (explicit non-run %s)",
  (explicit) => {
    const input = example("VA-R01");
    const row = input.ledger.records.find((r) => r.case_id === "VA-R01")!;
    row.status = "failed";
    row.full_service_still_unverified = true;
    row.reviewer!.verdict = "rejected";
    row.observed_effects!.discrepancies = ["provider response timeout"];
    row.evidence_levels = [d2];
    row.artifacts = row.artifacts.filter(
      (a) => a.kind === "tool_execution_trace",
    );
    const r = input.receipts.find((r) => r.level === d2)!;
    r.status = "failed";
    const receipts: CoverageInput["receipts"] = explicit
      ? [r, { case_id: row.case_id, level: contract, status: "not_run" }]
      : [r];
    const result = reconcileReleaseCoverage({ ...input, receipts }).cases.find(
      (c) => c.case_id === row.case_id,
    )!;
    expect(result.gaps).toContain("status.failed");
    expect(result.items.find((i) => i.level === d2)?.status).toBe("failed");
    expect(result.items.find((i) => i.level === contract)).toMatchObject({
      status: explicit ? "not_run" : "unknown",
      unexecuted: explicit,
      verified: false,
    });
  },
);

it.each(["stale", "latest", "missing", "independent"])(
  "keeps formal audio history when the D2 receipt is %s",
  (binding) => {
    const { input, receipt } = audioExample("fail");
    const later = audioExample("blocked", "2026-12-15T00:00:00.000Z");
    input.audioAttempts.push(...later.input.audioAttempts);
    if (binding === "latest") receipt.audio = later.receipt.audio!;
    if (binding === "missing") input.receipts = [];
    if (binding === "independent") input.receipts = example("VA-R01").receipts;
    const report = reconcileReleaseCoverage(input);
    expect(report.audioRejected).toEqual([]);
    const result = report.cases
      .find((c) => c.case_id === "VA-R01")!
      .items.find((i) => i.level === d2)!;
    expect(result).toMatchObject({
      audioStatus: binding === "latest" ? "blocked" : null,
      audioStatuses: ["failed", "blocked"],
      audioScopes: [
        {
          candidateSha: input.frozen.merge_sha,
          profile: receipt.audio!.profile,
          scopeSha256: receipt.audio!.scopeSha256,
          latestFormalStatus: "blocked",
          attempts: [
            {
              attemptedAt: input.audioAttempts[0]!.attemptedAt,
              formalStatus: "failed",
            },
            {
              attemptedAt: input.audioAttempts[1]!.attemptedAt,
              formalStatus: "blocked",
            },
          ],
        },
      ],
      verified: binding === "independent",
    });
    if (binding === "stale") expect(result.gaps).toContain("audio.unresolved");
    if (binding === "latest") expect(result.status).toBe("blocked");
    if (binding === "independent") expect(result.status).toBe("verified");
  },
);

it("retains a single formal failure with no receipt", () => {
  const { input } = audioExample("fail");
  expect(item({ ...input, receipts: [] }, "VA-R01", d2)).toMatchObject({
    verified: false,
    audioStatuses: ["failed"],
    audioScopes: [
      { latestFormalStatus: "failed", attempts: [{ formalStatus: "failed" }] },
    ],
    gaps: expect.arrayContaining(["missing_receipt"]),
  });
});

it("checks every explicit candidate_version even before a matching receipt", () => {
  const input = example("VA-R02");
  const effects = input.ledger.records.find(
    (r) => r.case_id === "VA-R02",
  )!.observed_effects!;
  effects.domain_receipts_verified.push(
    "candidate_version=" + input.frozen.merge_sha,
  );
  expect(item(input, "VA-R02", db).verified).toBe(true);
  effects.domain_receipts_verified.unshift(
    "candidate_version=" + "e".repeat(40),
  );
  expect(item(input, "VA-R02", db).gaps).toContain("candidate_version");
});

it.each([
  ["VA-H08", phone, "not_applicable"],
  ["VA-R05", d2, null],
  ["VA-R05", d2, "nan_tw_taiwanese"],
] as const)(
  "matches the applicable language for %s %s against %s",
  (id, level, language) => {
    const input = id === "VA-H08" ? connectedCall().input : example(id);
    expect(item(input, id, level).verified).toBe(true);
    input.ledger.records.find((r) => r.case_id === id)!.scope.language_stratum =
      language;
    expect(item(input, id, level).gaps).toContain("scope");
  },
);

it("matches the queued raw audio reference and the verified digest on one primary", () => {
  const { input, row, receipt, b, call } = queuedCall();
  row.artifacts.push(b);
  receipt.artifact = b;
  call.expectedRecordingSha256 = b.sha256;
  expect(item(input, row.case_id, phone).gaps).toContain("artifact_binding");
  row.observed_effects!.domain_receipts_verified[1] =
    "raw_audio_ref=voice-evidence://controlled/sha256/" + b.sha256;
  expect(item(input, row.case_id, phone).verified).toBe(true);
});

it("does not count an earlier formal non-run as a current skipped execution", () => {
  const { input, receipt } = audioExample("not_run");
  const later = audioExample("fail", "2026-12-15T00:00:00.000Z");
  input.audioAttempts.push(...later.input.audioAttempts);
  receipt.audio = later.receipt.audio!;
  expect(item(input, "VA-R01", d2)).toMatchObject({
    status: "failed",
    audioStatus: "failed",
    audioStatuses: ["not_run", "failed"],
    unexecuted: false,
    verified: false,
  });
});

it("does not assign a multi-layer case failure to a layer without a verdict", () => {
  const input = example("VA-R01");
  const record = input.ledger.records.find((r) => r.case_id === "VA-R01")!;
  record.status = "failed";
  record.reviewer!.verdict = "rejected";
  record.full_service_still_unverified = true;
  record.observed_effects!.discrepancies = ["provider response timeout"];
  input.receipts = input.receipts.filter((r) => r.level === d2);
  input.receipts[0]!.status = "failed";
  expect(item(input, record.case_id, contract)).toMatchObject({
    verified: false,
    status: "unknown",
    gaps: expect.arrayContaining(["status.failed", "missing_receipt"]),
  });
  expect(item(input, record.case_id, d2).status).toBe("failed");
});

it("does not let a bidirectional reference override queued raw audio", () => {
  const { input, row, receipt, b, call } = queuedCall();
  row.artifacts.push(b);
  row.observed_effects!.domain_receipts_verified.push(
    "bidirectional_audio_recording_ref=" + b.immutable_ref,
  );
  receipt.artifact = b;
  call.expectedRecordingSha256 = b.sha256;
  expect(item(input, row.case_id, phone).gaps).toContain("artifact_binding");
  receipt.artifact = row.artifacts.find((a) =>
    a.immutable_ref.endsWith("/audio"),
  )!;
  call.expectedRecordingSha256 = receipt.artifact.sha256;
  expect(item(input, row.case_id, phone).verified).toBe(true);
});

it("binds the connected recording even if raw audio was retained separately", () => {
  const { input, row, b } = connectedCall();
  row.observed_effects!.domain_receipts_verified.push(
    "raw_audio_ref=" + b.immutable_ref,
  );
  expect(item(input, row.case_id, phone).verified).toBe(true);
});

it.each([
  ["VA-R02", db],
  ["VA-R05", d2],
  ["VA-R06", db],
  ["VA-R06", d2],
  ["VA-A06", db],
] as const)(
  "requires a business receipt beyond the version for %s %s",
  (id, level) => {
    const input = example(id);
    const effects = input.ledger.records.find(
      (r) => r.case_id === id,
    )!.observed_effects!;
    effects.domain_receipts_verified = [
      "candidate_version=" + input.frozen.merge_sha,
    ];
    expect(item(input, id, level).gaps).toContain(
      "observed_effects.domain_receipts_verified",
    );
    effects.domain_receipts_verified.push("snapshot=verified");
    expect(item(input, id, level).verified).toBe(true);
  },
);

it.each(["none", "in_memory_only", "absent", "missing", "0"])(
  "rejects an explicit receipt=%s for real DB",
  (value) => {
    const input = example("VA-R02");
    const effects = input.ledger.records.find(
      (r) => r.case_id === "VA-R02",
    )!.observed_effects!;
    effects.domain_receipts_verified = ["receipt=" + value];
    expect(item(input, "VA-R02", db).gaps).toContain(
      "observed_effects.domain_receipts_verified",
    );
  },
);

it.each([
  ["skipped", "not_run"],
  ["simulated", "simulated"],
  ["preflight", "preflight"],
  ["succeeded", "not_executed"],
])("rejects unmeasured tool calls with arguments (%s, %s)", (first, second) => {
  const input = example("VA-R01");
  const effects = input.ledger.records.find(
    (r) => r.case_id === "VA-R01",
  )!.observed_effects!;
  effects.tool_calls_observed = [
    "resolve_location(query=x)=" + first,
    "search_service_knowledge(query=y)=" + second,
  ];
  expect(item(input, "VA-R01", d2).gaps).toContain(
    "observed_effects.tool_calls_observed",
  );
  effects.tool_calls_observed = [
    "resolve_location(query=skipped)=succeeded",
    "search_service_knowledge(query=y)=no_match",
  ];
  expect(item(input, "VA-R01", d2).verified).toBe(true);
});

it.each(["pending", "unknown", "failed"])(
  "preserves a measured operation lookup returning %s before the terminal receipt",
  (state) => {
    const { input, row } = postHangup();
    row.observed_effects!.tool_calls_observed.splice(
      1,
      0,
      "get_operation_status(operation_ref=op_r09_01)=" + state,
    );
    expect(item(input, row.case_id, d2).gaps).toEqual([]);
  },
);

it.each([
  ["VA-H08", () => connectedCall().input],
  ["VA-L01", () => example("VA-L01")],
  ["VA-M06", () => languageCases()],
] as const)("requires an actual line for %s PSTN", (id, build) => {
  const input = build();
  const scope = input.ledger.records.find((r) => r.case_id === id)!.scope;
  expect(item(input, id, phone).verified).toBe(true);
  for (const line of [
    "tw-test-line-id",
    "run-tw-test-line",
    "tw-test-line-id-1",
  ]) {
    scope.line_ref = line;
    expect(item(input, id, phone).verified).toBe(true);
  }
  for (const line of [
    "run_id=123",
    "status=success",
    "job_url=https://github.com/org/repo/actions/runs/123",
    jobUrl,
    jobLink,
    "not_applicable",
    "unknown",
    "pending",
    "none",
    "not_required",
    null,
  ]) {
    scope.line_ref = line;
    expect(item(input, id, phone).gaps).toContain("scope.line_ref");
  }
});

it("allows a missing line without PSTN obligations", () => {
  const input = languageCases("VA-G08", "VA-G11");
  for (const row of input.ledger.records) row.scope.line_ref = null;
  expect(reconcileReleaseCoverage(input).verified).toBe(input.receipts.length);
});

function activationFailure() {
  return phoneCase(
    "VA-H07",
    "unavailable",
    [
      "bridge_proof=true",
      "missing_activation_ack_log=true",
      "leg_cleanup_and_recovery_events=completed",
      "zero_dual_audio_proof=confirmed",
    ],
    ["get_handoff_status(handoff_ref=ho_h07)=ok"],
  );
}

it("allows the explicitly absent activation ack only for the expected failure", () => {
  const { input, row } = activationFailure();
  expect(item(input, row.case_id, db).verified).toBe(true);
  row.observed_effects!.domain_receipts_verified.push(
    "real_media_activation_ack=false",
  );
  expect(item(input, row.case_id, db).verified).toBe(true);
  row.observed_effects!.negative_assertions_checked[0] = "negative_1=fail";
  expect(item(input, row.case_id, db).verified).toBe(false);
});

it.each([
  [activationFailure, "true"],
  [activationFailure, "not_run"],
  [connectedCall, "false"],
] as const)("keeps the activation ack veto for %s with %s", (build, value) => {
  const { input, row } = build();
  row.observed_effects!.domain_receipts_verified.push(
    "real_media_activation_ack=" + value,
  );
  const result = reconcileReleaseCoverage(input).cases.find(
    (c) => c.case_id === row.case_id,
  )!;
  expect(result.ownerGaps.length).toBeGreaterThan(0);
  expect(result.items.some((i) => i.verified)).toBe(false);
});

it.each(["dry_run", "mock", "mocked", "dry-run"])(
  "rejects explicit %s tool outcomes without inspecting arguments",
  (outcome) => {
    const input = example("VA-R01");
    const effects = input.ledger.records.find(
      (r) => r.case_id === "VA-R01",
    )!.observed_effects!;
    const calls = [
      "resolve_location(query=x)",
      "search_service_knowledge(query=y)",
    ];
    effects.tool_calls_observed = calls.map((call) => call + "=" + outcome);
    expect(item(input, "VA-R01", d2).gaps).toContain(
      "observed_effects.tool_calls_observed",
    );
    effects.tool_calls_observed = [
      "resolve_location(query=dry_run)=succeeded",
      "search_service_knowledge(query=mock)=no_match",
    ];
    expect(item(input, "VA-R01", d2).verified).toBe(true);
    effects.tool_calls_observed.push("trace=" + outcome);
    expect(item(input, "VA-R01", d2).verified).toBe(false);
    expect(item(input, "VA-R01", contract).verified).toBe(true);
  },
);

it("keeps the hosted A06 migration dry run with measured DB effects", () => {
  const input = example("VA-A06");
  const effects = input.ledger.records.find(
    (r) => r.case_id === "VA-A06",
  )!.observed_effects!;
  effects.domain_receipts_verified = [
    "migration=dry_run",
    "pre_post_row_count_conservation=verified",
  ];
  expect(item(input, "VA-A06", db).verified).toBe(true);
});

it.each([
  [],
  ["receipt=in_memory_only"],
  ["receipt=not_run"],
  ["domain_service_invocation_proof=skipped"],
  ["receipt=simulated"],
  ["receipt=dry_run"],
  ["receipt=mock"],
  ["domain_service_invocation_proof=0"],
])("requires measured A05 domain invocation evidence (%j)", (...receipts) => {
  const input = example("VA-A05");
  const effects = input.ledger.records.find(
    (r) => r.case_id === "VA-A05",
  )!.observed_effects!;
  effects.domain_receipts_verified = receipts;
  expect(item(input, "VA-A05", d2).gaps).toContain(
    "observed_effects.domain_receipts_verified",
  );
  effects.tool_calls_observed = [];
  expect(item(input, "VA-A05", d2).verified).toBe(false);
  expect(item(input, "VA-A05", contract).verified).toBe(true);
  effects.domain_receipts_verified = [
    "domain_service_invocation_proof=verified",
  ];
  expect(item(input, "VA-A05", d2).verified).toBe(true);
});

it.each([
  ["VA-R05", d2],
  ["VA-R06", d2],
  ["VA-L01", phone],
  ["VA-M06", phone],
] as const)("requires more than a source pin for %s %s media", (id, level) => {
  const input = id === "VA-M06" ? languageCases() : example(id);
  const effects = input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!;
  expect(item(input, id, level).verified).toBe(true);
  effects.media_and_handoff_verified =
    "candidate_version=" + input.frozen.merge_sha;
  expect(item(input, id, level).gaps).toContain(
    "observed_effects.media_and_handoff_verified",
  );
  expect(reconcileReleaseCoverage(input).verified).toBe(
    input.receipts.length - 1,
  );
});

it.each(["dialogue_summary", "line_ref"] as const)(
  "cannot substitute a matching source pin for %s",
  (key) => {
    const input = example("VA-L01");
    const row = input.ledger.records.find((r) => r.case_id === "VA-L01")!;
    const claim = "config_version=" + input.frozen.config_version;
    if (key === "line_ref") row.scope.line_ref = claim;
    else row.observed_effects!.dialogue_summary = claim;
    expect(item(input, "VA-L01", phone).verified).toBe(false);
  },
);

it.each([
  "candidate_sha",
  "checkout_sha",
  "merge_sha",
  "pr_candidate_sha",
  "product_sha256",
  "config_version",
  "data_version",
  "prompt_version",
  "provider_profile_version",
  "tool_schema_version",
] as const)("checks every explicit %s against its own pin", (key) => {
  const input = example("VA-R02");
  const effects = input.ledger.records.find(
    (r) => r.case_id === "VA-R02",
  )!.observed_effects!;
  const pins = {
    ...input.frozen,
    candidate_sha: input.frozen.merge_sha,
    checkout_sha: input.frozen.merge_sha,
    tool_schema_version: catalog.tool_contract_version,
  };
  effects.domain_receipts_verified.push(key + "=" + pins[key]);
  expect(item(input, "VA-R02", db).verified).toBe(true);
  effects.domain_receipts_verified.unshift(
    key + "=" + "e".repeat(pins[key].length),
  );
  expect(item(input, "VA-R02", db).gaps).toContain(key);
});

it.each(["tool_calls_observed", "negative_assertions_checked"] as const)(
  "checks standalone pins in %s without reading embedded tool arguments",
  (key) => {
    const input = example("VA-R01");
    const effects = input.ledger.records.find(
      (r) => r.case_id === "VA-R01",
    )!.observed_effects!;
    effects.tool_calls_observed = [
      "resolve_location(query=x,config_version=other)=succeeded",
      "search_service_knowledge(query=y)=no_match",
    ];
    expect(item(input, "VA-R01", d2).verified).toBe(true);
    effects[key].push("CONFIG_VERSION : other");
    expect(item(input, "VA-R01", d2).gaps).toContain("config_version");
  },
);

it("delegates LangGeo consent to the original reader including prototype methods", () => {
  const input = languageCases();
  const original = input.langGeo;
  class Reader {
    #current = true;
    resolveArtifact = original.resolveArtifact;
    isConsentCurrent(...args: Parameters<typeof original.isConsentCurrent>) {
      return this.#current && original.isConsentCurrent(...args);
    }
    revoke() {
      this.#current = false;
    }
  }
  const reader = new Reader();
  input.langGeo = reader;
  expect(reconcileReleaseCoverage(input).verified).toBe(input.receipts.length);
  reader.revoke();
  expect(item(input, "VA-M06", phone).gaps).toContain("provenance");
  input.langGeo = {
    resolveArtifact: original.resolveArtifact,
  } as typeof original;
  expect(item(input, "VA-M06", phone).gaps).toContain("provenance");
});

it.each([
  ["VA-R02", db, "domain_receipts_verified", ["run_id=123"]],
  ["VA-R01", d2, "tool_calls_observed", ["run_id=123"]],
  ["VA-R05", d2, "media_and_handoff_verified", "run_id=123"],
  ["VA-A05", d2, "domain_receipts_verified", ["manifest_ref=urn:test:freeze"]],
  [
    "VA-A06",
    db,
    "domain_receipts_verified",
    ["migration=dry_run", "run_id=123"],
  ],
  ["VA-L01", phone, "media_and_handoff_verified", "deployment_run_id=987"],
  ["VA-R01", d2, "negative_assertions_checked", ["workflow_run_id=123"]],
  ["VA-R01", d2, "tool_calls_observed", ["run_attempt=1", "job_id=123"]],
  ["VA-L01", phone, "media_and_handoff_verified", "line_ref=line1"],
  [
    "VA-R02",
    db,
    "domain_receipts_verified",
    ["deployment_id=987", "artifact_id=42"],
  ],
  [
    "VA-R02",
    db,
    "domain_receipts_verified",
    ["workflow_sha=" + "c".repeat(40)],
  ],
  [
    "VA-R02",
    db,
    "domain_receipts_verified",
    ["DEPLOYED_SHA : " + "c".repeat(40)],
  ],
  [
    "VA-R02",
    db,
    "domain_receipts_verified",
    ["deployed_product_sha256=" + hash("product")],
  ],
  ["VA-R02", db, "domain_receipts_verified", ["product_ref=test-product"]],
  [
    "VA-R02",
    db,
    "domain_receipts_verified",
    ["artifact_sha256=" + hash("VA-R02/" + db)],
  ],
] as const)(
  "rejects source metadata alone for %s %s %s (%j)",
  (id, level, field, value) => {
    const input = example(id);
    const effects = input.ledger.records.find(
      (r) => r.case_id === id,
    )!.observed_effects!;
    Object.assign(effects, { [field]: value });
    expect(item(input, id, level)).toMatchObject({
      status: "unknown",
      gaps: expect.arrayContaining(["observed_effects." + field]),
    });
    Object.assign(effects, {
      [field]: typeof value === "string" ? "timeline" : [...value, "verified"],
    });
    expect(item(input, id, level).verified).toBe(true);
  },
);

it("keeps measured effects beside distinct test and deployment identities", () => {
  const input = example("VA-L01");
  const effects = input.ledger.records.find(
    (r) => r.case_id === "VA-L01",
  )!.observed_effects!;
  effects.domain_receipts_verified.push(
    "run_id=123",
    "deployment_run_id=987",
    "manifest_ref=urn:test:freeze",
  );
  expect(reconcileReleaseCoverage(input).verified).toBe(4);
  effects.domain_receipts_verified.push("manifest_ref=urn:test:other");
  expect(item(input, "VA-L01", db).gaps).toContain("manifest_ref");
});

it.each([
  ["tool_calls_observed", ["not_run"]],
  ["tool_calls_observed", ["simulated"]],
  ["tool_calls_observed", ["resolve_location(query=x)=mock"]],
  ["tool_calls_observed", ["resolve_location(query=x)=succeeded"]],
  ["tool_calls_observed", ["run_id=123"]],
  ["domain_receipts_verified", []],
  ["domain_receipts_verified", ["receipt=not_run"]],
  ["domain_receipts_verified", ["receipt=simulated"]],
  ["domain_receipts_verified", ["manifest_ref=urn:test:freeze"]],
] as const)(
  "requires M05 cohort observations for both D3 levels (%s %j)",
  (key, entries) => {
    const input = languageCases("VA-M05");
    const row = input.ledger.records.find((r) => r.case_id === "VA-M05")!;
    expect(reconcileReleaseCoverage(input).verified).toBe(2);
    row.observed_effects![key] = [...entries];
    const result = reconcileReleaseCoverage(input).cases.find(
      (c) => c.case_id === row.case_id,
    )!;
    const expectedOwnerGaps =
      key === "tool_calls_observed"
        ? [
            "observed_effects",
            "missing:understanding",
            "missing:output",
            "missing:critical_readback",
            "missing:location",
            "missing:pickup_qualification",
          ]
        : [];
    expect(result.ownerGaps).toEqual(expectedOwnerGaps);
    expect(result.items.map((i) => i.level)).toEqual([phone, human]);
    for (const i of result.items)
      expect(i).toMatchObject({
        status: "unknown",
        gaps: [...expectedOwnerGaps, "observed_effects." + key],
      });
  },
);

it.each([
  ["VA-A04", []],
  ["VA-A04", ["db_receipt=mock"]],
  ["VA-A04", ["receipt=in_memory_only"]],
  ["VA-S02", []],
  ["VA-S02", ["queue_receipt=not_run"]],
  ["VA-S02", ["snapshot", "queue_receipt=failed"]],
  ["VA-S02", ["queue_receipt=0"]],
] as const)("requires hosted DB observations for %s (%j)", (id, receipts) => {
  const input = example(id);
  const effects = input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!;
  expect(item(input, id, d2).verified).toBe(true);
  effects.domain_receipts_verified = [...receipts];
  expect(item(input, id, d2)).toMatchObject({
    status: "unknown",
    gaps: ["observed_effects.domain_receipts_verified"],
  });
  expect(item(input, id, contract).verified).toBe(true);
});

it.each(["VA-A01", "VA-R01"])("permits %s without a DB obligation", (id) => {
  const input = example(id);
  input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!.domain_receipts_verified = [];
  expect(item(input, id, d2).verified).toBe(true);
});

it.each([
  "config_version",
  "data_version",
  "provider_profile_version",
  "prompt_version",
] as const)("rejects a consistently missing freeze field %s", (key) => {
  const input = example("VA-L01");
  for (const value of [
    "opaque-missing-v1",
    "missing",
    "ABSENT",
    "none",
    "not_set",
    "undefined",
  ]) {
    for (const source of [
      input.frozen,
      ...input.receipts,
      ...input.deployments,
    ])
      source[key] = value;
    if (key === "provider_profile_version" || key === "prompt_version")
      input.ledger.records.find((r) => r.case_id === "VA-L01")!.scope[key] =
        value;
    const report = reconcileReleaseCoverage(input);
    if (value === "opaque-missing-v1") expect(report.verified).toBe(4);
    else {
      expect(report.issues).toContain("freeze");
      expect(report.verified).toBe(0);
    }
  }
});

it.each([
  ["merge_sha", "e".repeat(40)],
  ["manifest_ref", "urn:test:other"],
] as const)("checks an optional receipt %s against F", (key, value) => {
  const input = example("VA-R01");
  const r = input.receipts.find((r) => r.level === d2)!;
  delete r[key];
  expect(item(input, "VA-R01", d2).verified).toBe(true);
  r[key] = value;
  expect(item(input, "VA-R01", d2)).toMatchObject({
    status: "unknown",
    gaps: ["source"],
  });
  expect(item(input, "VA-R01", contract).verified).toBe(true);
});

const jobUrl =
  "https://github.com/ajoe734/drts-fleet-platform/actions/runs/48190712412/job/147919748304";
const jobLink = "[`147919748304`](" + jobUrl + ")";

it.each([
  ["VA-R01", d2, "tool_calls_observed", [jobUrl]],
  ["VA-R01", d2, "negative_assertions_checked", [jobUrl]],
  ["VA-R05", d2, "media_and_handoff_verified", jobUrl],
  ["VA-R01", d2, "tool_calls_observed", [jobLink]],
  ["VA-R01", d2, "negative_assertions_checked", [jobLink]],
  ["VA-R05", d2, "media_and_handoff_verified", jobLink],
  ...[
    jobUrl,
    jobLink,
    "<" + jobUrl + ">",
    "proof=123/456",
    "proof: " + jobLink,
    "proof=<" + jobUrl + ">",
    "proof=`123/456`",
    "`proof=123/456`",
    "**" + jobLink + "**",
    "proof=**" + jobLink + "**",
    "hosted_pg_run_and_job_ref=" + jobUrl,
    "evidence=" + jobUrl,
    "proof: " + jobUrl,
    "123/456",
    "github_run_number=123",
    "github.job.id=456",
    "actions/runs/123",
    "success",
    "PASSED",
    "completed",
    "succeeded",
  ].map(
    (entry) =>
      [
        "VA-A06",
        db,
        "domain_receipts_verified",
        ["migration=dry_run", entry],
      ] as const,
  ),
  [
    "VA-A06",
    db,
    "domain_receipts_verified",
    ["migration=dry_run", "hosted_pg_run_and_job_ref=123/456"],
  ],
  [
    "VA-A06",
    db,
    "domain_receipts_verified",
    ["migration=dry_run", "workflow_conclusion=success"],
  ],
  [
    "VA-A04",
    d2,
    "domain_receipts_verified",
    ["effective_config_manifest=urn:test:config"],
  ],
  ["VA-R01", d2, "tool_calls_observed", ["workflow_conclusion=success"]],
  ["VA-R05", d2, "media_and_handoff_verified", "workflow_conclusion=success"],
  ["VA-R01", d2, "negative_assertions_checked", ["job_result=success"]],
  ["VA-R01", d2, "tool_calls_observed", ["CI_WORKFLOW_STATUS : completed"]],
  [
    "VA-R02",
    db,
    "domain_receipts_verified",
    ["artifact.immutable_ref=urn:test:db", "build_manifest_ref=urn:test:build"],
  ],
  [
    "VA-R02",
    db,
    "domain_receipts_verified",
    ["deployed_sha_and_workflow_run=abc/123"],
  ],
] as const)(
  "separates workflow provenance from %s %s %s (%j)",
  (id, level, field, value) => {
    const input = example(id);
    const effects = input.ledger.records.find(
      (r) => r.case_id === id,
    )!.observed_effects!;
    Object.assign(effects, { [field]: value });
    expect(item(input, id, level).gaps).toContain("observed_effects." + field);
    Object.assign(effects, {
      [field]:
        typeof value === "string"
          ? "timeline"
          : [
              ...value,
              id === "VA-A06"
                ? "pre_post_row_count_conservation=verified"
                : "verified",
            ],
    });
    expect(item(input, id, level).verified).toBe(true);
  },
);

it.each([
  ["merge_sha", "d".repeat(40)],
  ["manifest_ref", "urn:test:other"],
  ["pr_candidate_sha", "d".repeat(40)],
  ["product_sha256", "e".repeat(64)],
] as const)(
  "checks explicit deployment readback %s without requiring it",
  (key, value) => {
    const input = example("VA-L01");
    const readback = input.deployments[0]!;
    Reflect.deleteProperty(readback, key);
    expect(reconcileReleaseCoverage(input).verified).toBe(4);
    readback[key] = value;
    expect(item(input, "VA-L01", phone)).toMatchObject({
      status: "unknown",
      gaps: ["deployment"],
    });
    expect(reconcileReleaseCoverage(input).verified).toBe(3);
    readback[key] = input.frozen[key];
    input.receipts.find((r) => r.level === phone)!.deployment![key] = value;
    expect(item(input, "VA-L01", phone).gaps).toEqual(["deployment"]);
  },
);

it.each([
  "case_id=VA-R04",
  "level=" + d2,
  "evidence_class=live_provider",
  "samples=0",
  "samples=-1",
  "samples=1.5",
  "environment=offline",
  "provider_path=formal_composition",
  "execution=simulated",
  "language_stratum=other",
])(
  "rejects a contradictory measured case claim %s alongside DB proof",
  (claim) => {
    const input = example("VA-A06");
    const effects = input.ledger.records.find(
      (r) => r.case_id === "VA-A06",
    )!.observed_effects!;
    effects.domain_receipts_verified = [
      "pre_post_row_count_conservation=verified",
      "multi_order_and_action_dedup_proof=verified",
      "case_id=VA-A06",
      "level=" + db,
      "evidence_class=real_db",
      "samples=2",
      "environment=isolated_hosted",
      "execution=measured",
    ];
    expect(item(input, "VA-A06", db).verified).toBe(true);
    effects.domain_receipts_verified.unshift(claim);
    expect(item(input, "VA-A06", db).gaps).toContain(claim.split("=")[0]);
  },
);

it("permits measured case claims from different required levels and runs", () => {
  const input = example("VA-L01");
  input.receipts.find((r) => r.level === phone)!.run_id = "456";
  const effects = input.ledger.records.find(
    (r) => r.case_id === "VA-L01",
  )!.observed_effects!;
  effects.domain_receipts_verified.push(
    "level=" + db,
    "evidence_class=real_db",
    "run_id=123",
    "environment=isolated_hosted",
    "level=" + phone,
    "evidence_class=live_pstn_telephony",
    "run_id=456",
    "environment=deployed",
  );
  expect(reconcileReleaseCoverage(input).verified).toBe(4);
  effects.domain_receipts_verified[4] = "environment=deployed";
  expect(item(input, "VA-L01", db).gaps).toEqual(["environment"]);
  expect(reconcileReleaseCoverage(input).verified).toBe(3);
});

it.each([
  ["VA-L07", "zero_side_effect_db_proof"],
  ["VA-M07", "branch_a_booking_and_branch_b_handoff"],
  ["VA-B12", "zero_side_effect_proof"],
  ["VA-C06", "zero_false_commit_proof"],
] as const)(
  "requires the hosted observation for %s even when the effect is zero",
  (id, key) => {
    const input = id === "VA-M07" ? languageCases(id) : example(id);
    const effects = input.ledger.records.find(
      (r) => r.case_id === id,
    )!.observed_effects!;
    effects.domain_receipts_verified = [key + "=verified"];
    expect(reconcileReleaseCoverage(input).verified).toBe(
      input.receipts.length,
    );
    for (const entries of [[key + "=not_run"], []]) {
      effects.domain_receipts_verified = entries;
      expect(item(input, id, d2)).toMatchObject({
        status: "unknown",
        gaps: ["observed_effects.domain_receipts_verified"],
      });
      expect(reconcileReleaseCoverage(input).verified).toBe(
        input.receipts.length - 1,
      );
    }
  },
);

it("distinguishes a domain workflow trace from a workflow verdict", () => {
  const input = example("VA-B11");
  const effects = input.ledger.records.find(
    (r) => r.case_id === "VA-B11",
  )!.observed_effects!;
  effects.domain_receipts_verified = ["result=success"];
  expect(item(input, "VA-B11", db).verified).toBe(false);
  effects.domain_receipts_verified.push("domain_workflow_trace=verified");
  expect(item(input, "VA-B11", db).verified).toBe(true);
});

it.each([
  ["fail", "failed"],
  ["blocked", "blocked"],
  ["not_run", "not_run"],
] as const)(
  "rejects relabelling the same %s audio measurement as non-SIP",
  (status, formal) => {
    const { input, receipt } = audioExample(status);
    const effects = input.ledger.records.find(
      (r) => r.case_id === receipt.case_id,
    )!.observed_effects!;
    effects.domain_receipts_verified = [
      "level=" + d2,
      "provider_path=audio_sip",
      "run_id=" + receipt.run_id,
      "artifact.sha256=" + receipt.artifact.sha256,
    ];
    expect(item(input, receipt.case_id, d2).status).toBe(formal);
    receipt.provider_path = "formal_composition";
    delete receipt.audio;
    expect(item(input, receipt.case_id, d2)).toMatchObject({
      status: "unknown",
      verified: false,
      audioStatuses: [formal],
      gaps: ["provider_path"],
    });
    expect(item(input, receipt.case_id, contract).verified).toBe(true);
    effects.domain_receipts_verified = [
      "level=" + d2,
      "provider_path=audio_sip",
      "run_id=" + receipt.run_id,
      "artifact.sha256=" + hash("other"),
    ];
    expect(item(input, receipt.case_id, d2)).toMatchObject({
      verified: true,
      audioStatuses: [formal],
    });
  },
);

it("binds the only DB measurement to its declared environment", () => {
  const input = example("VA-A06");
  const receipt = input.receipts[0]!;
  const effects = input.ledger.records.find(
    (r) => r.case_id === receipt.case_id,
  )!.observed_effects!;
  const deployments = input.deployments;
  input.deployments = [];
  effects.domain_receipts_verified.push("environment=isolated_hosted");
  expect(item(input, receipt.case_id, db).verified).toBe(true);
  effects.domain_receipts_verified.pop();
  effects.domain_receipts_verified.push("environment=deployed");
  expect(item(input, receipt.case_id, db).gaps).toContain("environment");
  receipt.environment = "deployed";
  receipt.deployment = { ...deployments[0]! };
  expect(item(input, receipt.case_id, db).gaps).toEqual(["deployment"]);
  input.deployments = deployments;
  expect(item(input, receipt.case_id, db).verified).toBe(true);
});

it.each([
  "candidate_sha",
  "config_version",
  "data_version",
  "prompt_version",
  "provider_profile_version",
  "product_ref",
] as const)(
  "checks embedded deployment %s against the independent readback",
  (key) => {
    const input = example("VA-L01");
    const receipt = input.receipts.find((r) => r.level === phone)!;
    const deployment = { ...input.deployments[0]! };
    receipt.deployment = deployment;
    expect(reconcileReleaseCoverage(input).verified).toBe(4);
    deployment[key] = "e".repeat(40);
    expect(item(input, receipt.case_id, phone).gaps).toEqual(["deployment"]);
    expect(reconcileReleaseCoverage(input).verified).toBe(3);
  },
);

it("leaves workflow links inside tool arguments to the owning QA", () => {
  const input = example("VA-R01");
  const row = input.ledger.records.find((r) => r.case_id === "VA-R01")!;
  row.observed_effects!.tool_calls_observed = [
    "search_service_knowledge(query=" + jobUrl + ")=no_match",
  ];
  expect(item(input, row.case_id, d2).verified).toBe(true);
});

function measurement(r: LevelReceipt) {
  return [
    "level=" + r.level,
    "evidence_class=" + r.evidence_class,
    "run_id=" + r.run_id,
    "environment=" + r.environment,
    "artifact.sha256=" + r.artifact.sha256,
    "artifact.immutable_ref=" + r.artifact.immutable_ref,
  ];
}

it.each(["level", "evidence_class", "both", "ref", "digest"])(
  "rejects conflicting D3 primary assignments by %s on both affected layers",
  (field) => {
    const id = "VA-C06";
    const input = example(id);
    const t = input.receipts.find((r) => r.level === phone)!;
    const h = input.receipts.find((r) => r.level === human)!;
    const effects = input.ledger.records.find(
      (r) => r.case_id === id,
    )!.observed_effects!;
    effects.domain_receipts_verified = [
      "snapshot",
      ...measurement(t),
      ...measurement(h),
    ];
    expect(reconcileReleaseCoverage(input).verified).toBe(4);
    const mixed = structuredClone(t);
    if (field === "both" || field === "level") mixed.level = h.level;
    if (field === "both" || field === "evidence_class")
      mixed.evidence_class = h.evidence_class;
    if (field === "ref")
      mixed.artifact.immutable_ref = h.artifact.immutable_ref;
    if (field === "digest") mixed.artifact.sha256 = h.artifact.sha256;
    effects.domain_receipts_verified = ["snapshot", ...measurement(mixed)];
    expect(item(input, id, phone).verified).toBe(false);
    expect(item(input, id, human).verified).toBe(false);
    expect(reconcileReleaseCoverage(input).verified).toBe(2);
  },
);

it.each(["VA-C06", "VA-L01"])(
  "binds the declared deployment to the matching primary for %s",
  (id) => {
    const input = example(id);
    const t = input.receipts.find((r) => r.level === phone)!;
    const effects = input.ledger.records.find(
      (r) => r.case_id === id,
    )!.observed_effects!;
    const claims = [
      "snapshot",
      ...measurement(t),
      "deployment.run_id=987",
      "deployed_sha=" + "c".repeat(40),
    ];
    effects.domain_receipts_verified = claims;
    expect(reconcileReleaseCoverage(input).verified).toBe(4);
    for (const conflict of [
      "deployment.run_id=888",
      "deployed_sha=" + "e".repeat(40),
      "deployment_run_id=123",
      "deployment.deployed_sha=" + t.candidate_sha,
    ]) {
      effects.domain_receipts_verified = [...claims, conflict];
      expect(item(input, id, phone).verified).toBe(false);
      expect(reconcileReleaseCoverage(input).verified).toBe(3);
    }
  },
);

it.each(["domain_receipts_verified", "tool_calls_observed"] as const)(
  "attributes grouped %s to the declared layer only",
  (field) => {
    const id = "VA-R06";
    const input = example(id);
    const d = input.receipts.find((r) => r.level === db)!;
    const p = input.receipts.find((r) => r.level === d2)!;
    p.run_id = "456";
    const effects = input.ledger.records.find(
      (r) => r.case_id === id,
    )!.observed_effects!;
    const group = (r: LevelReceipt) => [
      "level=" + r.level,
      "run_id=" + r.run_id,
      "artifact.sha256=" + r.artifact.sha256,
    ];
    const claims = [...group(d), "db_receipt=verified", ...group(p)];
    effects[field] = [...claims, "restored_snapshot_and_receipts=verified"];
    expect(reconcileReleaseCoverage(input).verified).toBe(3);
    for (const extra of [[], ["restored_snapshot_and_receipts=not_run"]]) {
      effects[field] = [...claims, ...extra];
      expect(item(input, id, d2).gaps).toEqual(["observed_effects." + field]);
      expect(item(input, id, db).verified).toBe(true);
      expect(reconcileReleaseCoverage(input).verified).toBe(2);
    }
    effects[field] = ["shared_observation", ...claims];
    expect(reconcileReleaseCoverage(input).verified).toBe(3);
  },
);

it.each([
  [
    "VA-H05",
    [
      "queue_cas_result=succeeded",
      "owner_transition_order=true",
      "change_booking_receipt=succeeded",
    ],
  ],
  [
    "VA-H06",
    [
      "race_sequence_log=true",
      "attempt_and_lease_epoch=true",
      "both_sides_final_outcome=cancel_handoff=succeeded,takeover=failed",
    ],
  ],
  [
    "VA-H11",
    [
      "coordinated_transaction_race_log=true",
      "callback_receipt_or_rejection=scheduled",
      "handoff_attempt_final_state=cancelled",
    ],
  ],
] as const)(
  "preserves the telephony owner's cancelled handoff for %s",
  (id, domain) => {
    const { input, row, call } = phoneCase(
      id,
      "cancelled",
      [...domain],
      {
        "VA-H05": undefined,
        "VA-H06": [
          "cancel_handoff(handoff_ref=ho_h06)=ok",
          "get_handoff_status(handoff_ref=ho_h06)=ok",
        ],
        "VA-H11": [
          "prepare_callback",
          "respond_to_confirmation",
          "get_handoff_status(handoff_ref=ho_h11)=cancelled",
        ],
      }[id],
    );
    const effects = row.observed_effects!;
    effects.dialogue_summary = "handoff cancelled after CAS";
    Object.assign(call, {
      bridgeEstablished: false,
      ackBeforeBidirectionalMedia: false,
      bidirectionalMediaConfirmed: false,
    });
    const result = reconcileReleaseCoverage(input);
    expect(result.cases.find((c) => c.case_id === id)!.ownerGaps).toEqual([]);
    expect(result.verified).toBe(4);
    effects.media_and_handoff_verified = "workflow_conclusion=cancelled";
    expect(item(input, id, phone).verified).toBe(false);
    if (id !== "VA-H05") {
      effects.media_and_handoff_verified = "status=connecting";
      expect(reconcileReleaseCoverage(input).verified).toBe(0);
    }
  },
);

it("separates class-only measurements without merging their runs", () => {
  const id = "VA-L01";
  const input = example(id);
  const d = input.receipts.find((r) => r.level === db)!;
  const t = input.receipts.find((r) => r.level === phone)!;
  t.run_id = "456";
  const effects = input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!;
  effects.domain_receipts_verified = [
    "snapshot",
    ...measurement(d).slice(1, -1),
    ...measurement(t).slice(1, -1),
  ];
  expect(reconcileReleaseCoverage(input).verified).toBe(4);
  effects.domain_receipts_verified.push("run_id=123");
  expect(item(input, id, phone).gaps).toEqual(["run_id"]);
  expect(reconcileReleaseCoverage(input).verified).toBe(3);
});

it("keeps incompatible ledger purposes visible when the original receipt is missing", () => {
  const id = "VA-C06";
  const input = example(id);
  const t = input.receipts.find((r) => r.level === phone)!;
  const h = input.receipts.find((r) => r.level === human)!;
  const effects = input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!;
  effects.domain_receipts_verified = [
    "snapshot",
    ...measurement({ ...h, artifact: t.artifact }),
  ];
  input.receipts = input.receipts.filter((r) => r !== t);
  expect(item(input, id, human).gaps).toContain("artifact_binding");
  effects.domain_receipts_verified = [
    "snapshot",
    ...measurement(h),
    "raw_audio_ref=" + t.artifact.immutable_ref,
  ];
  expect(reconcileReleaseCoverage(input).verified).toBe(3);
});

it("checks optional deployment pins explicitly attached to a primary", () => {
  const id = "VA-L01";
  const input = example(id);
  const t = input.receipts.find((r) => r.level === phone)!;
  const effects = input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!;
  const claims = ["snapshot", ...measurement(t)];
  for (const [key, value] of Object.entries(input.deployments[0]!)) {
    effects.domain_receipts_verified = [
      ...claims,
      "deployment." + key + "=" + value,
    ];
    expect(reconcileReleaseCoverage(input).verified, key).toBe(4);
    effects.domain_receipts_verified = [
      ...claims,
      "deployment." + key + "=other",
    ];
    expect(item(input, id, phone).verified, key).toBe(false);
    expect(reconcileReleaseCoverage(input).verified, key).toBe(3);
  }
});

it("keeps a shared negative check and a scoped failure distinct", () => {
  const id = "VA-R06";
  const input = example(id);
  const effects = input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!;
  effects.negative_assertions_checked = [
    "negative_1=pass",
    "evidence_class=live_provider",
    "negative_2=fail",
  ];
  expect(item(input, id, d2).gaps).toEqual([
    "observed_effects.negative_assertions_checked",
  ]);
  expect(reconcileReleaseCoverage(input).verified).toBe(2);
});

const runLink = "[run 48190712412](" + jobUrl.split("/job/")[0] + ")";

it.each([
  runLink + " " + jobLink,
  runLink + " / " + jobLink,
  runLink + " result = `success`",
  "run 48190712412",
  "job 147919748304",
  "result=`success`",
  "status=**completed**",
  "proof: " + runLink + " → " + jobLink,
  jobUrl + " " + runLink,
  runLink + " result=success",
])("requires A06 reconciliation alongside %s", (source) => {
  const input = example("VA-A06");
  const effects = input.ledger.records.find(
    (r) => r.case_id === "VA-A06",
  )!.observed_effects!;
  effects.domain_receipts_verified = ["migration=dry_run", source];
  expect(item(input, "VA-A06", db)).toMatchObject({
    status: "unknown",
    gaps: ["observed_effects.domain_receipts_verified"],
  });
  effects.domain_receipts_verified.push(
    "pre_post_row_count_conservation=verified " + runLink,
  );
  expect(item(input, "VA-A06", db).verified).toBe(true);
});

it.each([
  "checkout_sha=" + "e".repeat(40),
  "config_version=other",
  "execution=simulated",
  "samples=0",
])(
  "checks inline source claims without changing the ledger for %s",
  (entry) => {
    const input = example("VA-A06");
    const effects = input.ledger.records.find(
      (r) => r.case_id === "VA-A06",
    )!.observed_effects!;
    const [key, value] = entry.split("=");
    for (const formatted of [
      "`" + entry + "`",
      "**" + entry + "**",
      key + "=`" + value + "`",
    ]) {
      effects.domain_receipts_verified = [
        "migration=dry_run",
        "pre_post_row_count_conservation=verified",
        formatted,
      ];
      expect(item(input, "VA-A06", db).gaps).toContain(key);
      expect(effects.domain_receipts_verified.at(-1)).toBe(formatted);
    }
  },
);

it.each([
  ["VA-R01", "tool_calls_observed", ["`skipped`"]],
  ["VA-R01", "tool_calls_observed", ["`resolve_location(query=x)=simulated`"]],
  [
    "VA-R01",
    "tool_calls_observed",
    ["resolve_location(query=x)=**preflight**"],
  ],
  ["VA-R01", "negative_assertions_checked", ["`negative_1=fail`"]],
  ["VA-R01", "negative_assertions_checked", ["negative_1=`fail`"]],
  ["VA-R05", "media_and_handoff_verified", "`preflight`"],
] as const)("checks inline outcomes on %s %s %j", (id, field, entries) => {
  const input = example(id);
  const effects = input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!;
  Object.assign(effects, { [field]: entries });
  expect(item(input, id, d2).gaps).toContain("observed_effects." + field);
  effects.tool_calls_observed = ["`resolve_location(query=simulated)=failed`"];
  effects.negative_assertions_checked = ["negative_1=pass"];
  effects.media_and_handoff_verified = "timeline";
  expect(item(input, id, d2).verified).toBe(true);
});

it.each([
  ["human_rater_verdict=not_run", "not_run"],
  ["human_rater_verdict=failed", "failed"],
  ["human_rater_verdict=skipped", "not_run"],
  ["status=blocked", "blocked"],
  ["status=not_run", "not_run"],
  ["`status=failed`", "failed"],
  ["provider_path=audio_sip", "unknown"],
  ["artifact.kind=media_handoff_proof", "unknown"],
  ["samples=2", "unknown"],
] as const)(
  "keeps a human measurement contradiction local to its primary for %s",
  (entry, status) => {
    const id = "VA-C06";
    const input = example(id);
    const h = input.receipts.find((r) => r.level === human)!;
    const effects = input.ledger.records.find(
      (r) => r.case_id === id,
    )!.observed_effects!;
    effects.domain_receipts_verified = ["snapshot", ...measurement(h), entry];
    const result = reconcileReleaseCoverage(input);
    expect(result.verified).toBe(3);
    expect(
      result.cases
        .find((c) => c.case_id === id)!
        .items.find((i) => i.level === human),
    ).toMatchObject({
      verified: false,
      status,
      unexecuted: status === "not_run",
    });
    expect(result.unexecuted.includes(id + "/" + human)).toBe(
      status === "not_run",
    );
    expect(item(input, id, phone).verified).toBe(true);
    effects.domain_receipts_verified = [
      "snapshot",
      ...measurement(h),
      "artifact.kind=human_rater_sheet",
      "samples=1",
      "human_rater_verdict=passed",
    ];
    expect(reconcileReleaseCoverage(input).verified).toBe(4);
  },
);

it.each([
  ["level=" + human, "artifact.sha256=" + "e".repeat(64)],
  ["level=" + human, "artifact.immutable_ref=urn:test:other"],
  ["evidence_class=human_audio_eval", "artifact_sha256=" + "e".repeat(64)],
  ["evidence_class=human_audio_eval", "artifact_ref=urn:test:other"],
])(
  "keeps an unresolved %s primary local to its layer for %s",
  (header, primary) => {
    const id = "VA-C06";
    const input = example(id);
    const effects = input.ledger.records.find(
      (r) => r.case_id === id,
    )!.observed_effects!;
    effects.domain_receipts_verified = ["snapshot", header, primary];
    expect(item(input, id, human)).toMatchObject({
      verified: false,
      status: "unknown",
      gaps: ["artifact_binding"],
    });
    for (const status of ["not_run", "blocked", "failed"]) {
      effects.domain_receipts_verified = [
        "snapshot",
        header,
        primary,
        "human_rater_verdict=" + status,
      ];
      const result = reconcileReleaseCoverage(input);
      const row = result.cases.find((c) => c.case_id === id)!;
      expect(row.ownerGaps).toEqual([]);
      expect(result.verified).toBe(3);
      expect(row.items.find((i) => i.level === phone)?.verified).toBe(true);
      expect(row.items.find((i) => i.level === human)).toMatchObject({
        verified: false,
        status,
        measurementStatuses: [status],
        gaps: expect.arrayContaining([
          "artifact_binding",
          "measurement." + status,
        ]),
      });
      expect(result.unexecuted.includes(id + "/" + human)).toBe(
        status === "not_run",
      );
    }
  },
);

it("isolates another human sheet only when its primary claims resolve together", () => {
  const id = "VA-C06";
  const input = example(id);
  const h = input.receipts.find((r) => r.level === human)!;
  const row = input.ledger.records.find((r) => r.case_id === id)!;
  const recording = row.artifacts.find(
    (a) => a.kind === "controlled_audio_recording",
  )!;
  const other = {
    ...row.artifacts.find((a) => a.kind === "human_rater_sheet")!,
    immutable_ref: "urn:test:other",
    sha256: hash("other"),
  };
  input.store.set(other.immutable_ref, Buffer.from("other"));
  row.artifacts.push(other);
  const shared = "raw_audio_ref=" + recording.immutable_ref;
  const effects = row.observed_effects!;
  for (const run_id of [h.run_id, "456"]) {
    effects.domain_receipts_verified = [
      "snapshot",
      ...measurement(h),
      shared,
      "human_rater_verdict=passed",
      ...measurement({ ...h, run_id, artifact: other }),
      shared,
      "human_rater_verdict=not_run",
    ];
    expect(reconcileReleaseCoverage(input).verified).toBe(4);
  }
  effects.domain_receipts_verified = [
    "snapshot",
    "level=" + human,
    "artifact.immutable_ref=" + other.immutable_ref,
    "artifact.sha256=" + "e".repeat(64),
    "human_rater_verdict=not_run",
  ];
  expect(item(input, id, human)).toMatchObject({
    verified: false,
    unexecuted: true,
    measurementStatuses: ["not_run"],
  });
  expect(reconcileReleaseCoverage(input).verified).toBe(3);
  h.checkout_sha = "e".repeat(40);
  expect(item(input, id, human).unexecuted).toBe(false);
});

it.each(["domain_receipts_verified", "tool_calls_observed"] as const)(
  "cannot borrow %s from another D2 attempt",
  (field) => {
    const id = "VA-R06";
    const input = example(id);
    const d = input.receipts.find((r) => r.level === db)!;
    const p = input.receipts.find((r) => r.level === d2)!;
    p.run_id = "456";
    const row = input.ledger.records.find((r) => r.case_id === id)!;
    const artifact = {
      ...row.artifacts.find((a) => a.sha256 === p.artifact.sha256)!,
      immutable_ref: "urn:test:another",
      sha256: hash("other"),
    };
    row.artifacts.push(artifact);
    input.store.set(artifact.immutable_ref, Buffer.from("other"));
    const other = { ...p, run_id: "789", artifact };
    const effects = row.observed_effects!;
    const outcome = "restored_snapshot_and_receipts=verified";
    const first = [...measurement(d), "db_receipt=verified", ...measurement(p)];
    for (const second of [
      measurement(other),
      measurement({ ...other, run_id: p.run_id }),
      measurement(other).slice(0, 4),
    ]) {
      effects[field] = [...first, ...second, outcome];
      expect(item(input, id, d2).gaps).toEqual(["observed_effects." + field]);
      expect(reconcileReleaseCoverage(input).verified).toBe(2);
      effects[field] = [...first, outcome, ...second, "status=not_run"];
      expect(reconcileReleaseCoverage(input).verified).toBe(3);
      effects[field] = [
        "shared_observation",
        ...first,
        ...second,
        "status=not_run",
      ];
      expect(reconcileReleaseCoverage(input).verified).toBe(3);
    }
  },
);

it.each([
  "candidate_sha",
  "config_version",
  "deployed_sha",
  "run_id",
  "product_ref",
] as const)(
  "checks deployment.%s on a unique execution without requiring extra headers",
  (key) => {
    const input = example("VA-A06");
    const r = input.receipts[0]!;
    r.environment = "deployed";
    const deployment = input.deployments[0]!;
    r.deployment = { ...deployment };
    const effects = input.ledger.records.find(
      (row) => row.case_id === r.case_id,
    )!.observed_effects!;
    for (const prefix of [[], ["level=" + r.level]]) {
      effects.domain_receipts_verified = [
        "pre_post_row_count_conservation=verified",
        ...prefix,
        "environment=deployed",
        "run_id=123",
        "deployment.run_id=987",
        "deployment.product_ref=test-product",
        "deployment." + key + "=" + deployment[key],
      ];
      expect(item(input, r.case_id, db).verified).toBe(true);
      effects.domain_receipts_verified.pop();
      effects.domain_receipts_verified.push(
        "deployment." +
          key +
          "=" +
          (key.endsWith("sha") ? "e".repeat(40) : "other"),
      );
      expect(item(input, r.case_id, db).gaps).toContain("deployment");
    }
  },
);

it("separates mixed headers after a primary but keeps adjacent contradictions", () => {
  const id = "VA-L01";
  const input = example(id);
  const d = input.receipts.find((r) => r.level === db)!;
  const t = input.receipts.find((r) => r.level === phone)!;
  t.run_id = "456";
  const effects = input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!;
  const variants = (r: LevelReceipt) => [
    measurement(r).slice(1),
    measurement(r).filter((_, index) => index !== 1),
    measurement(r),
  ];
  for (const first of variants(d))
    for (const second of variants(t)) {
      effects.domain_receipts_verified = ["snapshot", ...first, ...second];
      expect(reconcileReleaseCoverage(input).verified).toBe(4);
    }
  effects.domain_receipts_verified = [
    "snapshot",
    "level=" + db,
    ...measurement(t).slice(1),
  ];
  expect(reconcileReleaseCoverage(input).verified).toBe(2);
});

it("keeps a zero-sample non-run and conflicting verdicts visible on the same primary", () => {
  const id = "VA-C06";
  const input = example(id);
  const h = input.receipts.find((r) => r.level === human)!;
  const effects = input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!;
  effects.domain_receipts_verified = [
    "snapshot",
    ...measurement(h),
    "samples=0",
    "human_rater_verdict=`not_run`",
  ];
  expect(item(input, id, human)).toMatchObject({
    status: "not_run",
    unexecuted: true,
    verified: false,
  });
  effects.domain_receipts_verified.push("status=blocked");
  expect(item(input, id, human)).toMatchObject({
    status: "unknown",
    measurementStatuses: ["not_run", "blocked"],
    unexecuted: true,
    verified: false,
  });
  expect(reconcileReleaseCoverage(input).verified).toBe(3);
  h.checkout_sha = "e".repeat(40);
  expect(item(input, id, human).unexecuted).toBe(false);
});

it("does not split conflicting selectors around a run without a separate primary", () => {
  const id = "VA-C06";
  const input = example(id);
  const t = input.receipts.find((r) => r.level === phone)!;
  const effects = input.ledger.records.find(
    (r) => r.case_id === id,
  )!.observed_effects!;
  effects.domain_receipts_verified = [
    "snapshot",
    "level=" + human,
    "run_id=" + t.run_id,
    ...measurement(t).slice(1),
  ];
  expect(reconcileReleaseCoverage(input).verified).toBe(2);
});

it("rejects a list of workflow references as a phone line", () => {
  const id = "VA-L01";
  const input = example(id);
  const row = input.ledger.records.find((r) => r.case_id === id)!;
  row.scope.line_ref = runLink + " " + jobLink;
  expect(item(input, id, phone).gaps).toContain("scope.line_ref");
  row.scope.line_ref = "run-tw-test-line-id";
  expect(reconcileReleaseCoverage(input).verified).toBe(4);
});
