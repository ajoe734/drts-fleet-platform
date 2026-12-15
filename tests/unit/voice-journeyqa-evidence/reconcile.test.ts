import { expect, it } from "vitest";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import { journeyAssignments } from "./reconcile";

it("keeps all 38 VCS-JOURNEYQA-001 assignments including the five outside W7 DB coverage", () => {
  const cases = journeyAssignments();
  const records = initial.records.filter(
    (record) => record.full_acceptance_owner === "VCS-JOURNEYQA-001",
  );
  const ids = cases.map((item) => item.caseId);
  expect(new Set(ids).size).toBe(38);
  expect(ids.sort()).toEqual(records.map((record) => record.case_id).sort());
  expect(cases.filter((item) => item.dbObligation)).toHaveLength(33);
  expect(
    cases.filter((item) => !item.dbObligation).map((item) => item.caseId),
  ).toEqual(["VA-L02", "VA-L07", "VA-B12", "VA-C06", "VA-S02"]);
});
