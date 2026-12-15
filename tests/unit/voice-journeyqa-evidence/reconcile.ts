import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import w7 from "../../integration/voice-customer-service/w7-journey-geo/case-index.json";

const owner = "VCS-JOURNEYQA-001";
const assigned = catalog.cases.filter(
  (spec) => spec.full_acceptance_owner === owner,
);

// W7 describes partial D1 obligations only. Never take case membership or
// execution results from the index (which also includes other owners).
export function journeyAssignments() {
  return assigned.map((spec) => {
    const dbRequired = spec.required_evidence_levels.includes("D1_real_db");
    const rows = w7.cases.filter((row) => row.case_id === spec.case_id);
    if (
      rows.length !== Number(dbRequired) ||
      (dbRequired &&
        rows[0]?.db_obligation !== spec.expected_effects.domain_and_db_receipt)
    ) {
      throw new Error(`W7 DB obligation mismatch for ${spec.case_id}`);
    }
    return {
      caseId: spec.case_id,
      requiredLevels: [...spec.required_evidence_levels],
      dbObligation: rows[0]?.db_obligation ?? null,
    };
  });
}
