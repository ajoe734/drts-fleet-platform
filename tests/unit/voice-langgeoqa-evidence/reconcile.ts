import manifest from "../../../docs/03-runbooks/target-voice-customer-service-task-manifest.json";
import { buildCaseMap } from "../../e2e/voice-audio/case-map/case-map.mjs";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";

const owner = "VCS-LANGGEOQA-001";
// Use the existing offline validator for the 86 unique IDs, layers and owners.
// Membership and applicability must never depend on the submitted records.
buildCaseMap(catalog, manifest.acceptance_case_owners);
const assigned = catalog.cases.filter(
  (spec) => spec.full_acceptance_owner === owner,
);
type Spec = (typeof assigned)[number];
const ids = new Set(assigned.map((spec) => spec.case_id));

interface Ledger {
  readonly frozen_candidate_f_sha: string | null;
  readonly frozen_candidate_f_manifest_ref: string | null;
  readonly records: readonly unknown[];
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function indexRecords(ledger: Ledger) {
  const groups = new Map<string, Record<string, unknown>[]>();
  const ledgerGaps: string[] = [];
  for (const record of ledger.records) {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      ledgerGaps.push("invalid_record");
      continue;
    }
    const row = record as Record<string, unknown>;
    if (!nonblank(row.case_id)) {
      ledgerGaps.push("invalid_case_id");
    } else if (ids.has(row.case_id)) {
      // Include even wrong-owner / stale duplicates. Never pick a winning row.
      const rows = groups.get(row.case_id) ?? [];
      rows.push(row);
      groups.set(row.case_id, rows);
    } else if (row.full_acceptance_owner === owner) {
      ledgerGaps.push(`unexpected:${row.case_id}`);
    }
  }
  return { groups, ledgerGaps };
}

function obligations(spec: Spec) {
  return {
    caseId: spec.case_id,
    language: spec.stratification.language_stratum,
    requiredEvaluator: spec.required_environment.human_evaluator,
    requiredLevels: [...spec.required_evidence_levels],
  };
}

export function reconcileLangGeoEvidence(ledger: Ledger = initial) {
  const { groups, ledgerGaps } = indexRecords(ledger);
  const cases = assigned.map((spec) => {
    const rows = groups.get(spec.case_id) ?? [];
    const row = rows.length === 1 ? rows[0] : undefined;
    return {
      ...obligations(spec),
      status: row?.status ?? null,
      gaps: row ? [] : [rows.length ? "duplicate_record" : "missing_record"],
    };
  });
  return {
    denominator: cases.length,
    cases,
    ledgerGaps,
    full_service_still_unverified: true,
  };
}
