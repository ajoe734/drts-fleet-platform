import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import schema from "../../fixtures/voice-customer-service/evidence-record.schema.json";
import type {
  EvidenceClass,
  EvidenceLevel,
} from "../voice-telephony-evidence/reconcile";

const classes = {
  D1_contract_unit: "contract_unit",
  D1_real_db: "real_db",
  D2_formal_composition_live_provider: "live_provider",
  D3_live_telephony_pstn: "live_pstn_telephony",
  D3_human_audio_stratified: "human_audio_eval",
  D4_pilot_cutover: "pilot_cutover",
} satisfies Record<Exclude<EvidenceLevel, "D0_design">, NonNullable<EvidenceClass>>;
type Level = keyof typeof classes;

// Keep the canonical order. A repeated case or level must never enlarge the denominator.
function requirements() {
  const cases = new Map<string, Level[]>();
  for (const spec of catalog.cases) {
    const levels = spec.required_evidence_levels;
    if (
      cases.has(spec.case_id) ||
      !levels.length ||
      new Set(levels).size !== levels.length ||
      levels.some((level) =>
        !schema.$defs.evidence_level.enum.includes(level) || !Object.hasOwn(classes, level)
      )
    ) throw new Error("Invalid cases-86 requirements for " + spec.case_id);
    cases.set(spec.case_id, [...levels] as Level[]);
  }
  if (cases.size !== catalog.governance.total_cases)
    throw new Error("Incomplete cases-86 denominator");
  return cases;
}

const required = requirements();

export function releaseDenominator() {
  const byLevel: Record<string, number> = {};
  let items = 0;
  for (const levels of required.values()) {
    for (const level of levels) {
      byLevel[level] = (byLevel[level] ?? 0) + 1;
      items++;
    }
  }
  return { cases: required.size, items, byLevel };
}
