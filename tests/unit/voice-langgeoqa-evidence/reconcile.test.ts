import { expect, it } from "vitest";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import { reconcileLangGeoEvidence } from "./reconcile";

const originals = initial.records.filter(
  (row) => row.full_acceptance_owner === "VCS-LANGGEOQA-001",
);

it("joins the original 19 records to exactly M01–08 and G01–11", () => {
  const { cases, denominator, ledgerGaps } = reconcileLangGeoEvidence();
  const ids = cases.map((item) => item.caseId);
  expect(denominator).toBe(19);
  expect(ledgerGaps).toEqual([]);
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
