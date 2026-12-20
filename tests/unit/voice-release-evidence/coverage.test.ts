import { expect, it } from "vitest";
import { releaseDenominator } from "./coverage";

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
