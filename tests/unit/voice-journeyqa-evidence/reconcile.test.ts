import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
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
        language_stratum: catalog.cases.find((spec) => spec.case_id === id)!
          .stratification.language_stratum,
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
        negative_assertions_checked: ["synthetic negative assertion"],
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

describe("synthetic reconciliation only", () => {
  it("matches every ID independent of order and keeps C07 at its actual D2 requirement", () => {
    const ledger = syntheticLedger();
    ledger.records.reverse();
    const before = structuredClone(ledger);
    const result = reconcileJourneyEvidence(ledger, frozen);
    expect(result.cases.filter((item) => !item.passed)).toEqual([]);
    expect(result).toMatchObject({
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
});
