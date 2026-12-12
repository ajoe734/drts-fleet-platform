import { describe, expect, it } from "vitest";
import canonical from "../../fixtures/voice-customer-service/cases-86.json";
import inputs from "../../fixtures/voice-no-pbx-acceptance/scenario-inputs.json";
import { buildReports, caseTestCounts, type VitestResult } from "./report";

function report(vitest: VitestResult | null, exitCode: number | null = 0) {
  return buildReports({
    candidateSha: "1c775f8c977dfba328c67dbb07b665da2260e107",
    executedAt: "2026-12-11T12:00:00.000Z",
    registryHash: "a".repeat(64),
    toolContractVersion: canonical.tool_contract_version,
    exitCode,
    vitest,
    canonicalCases: canonical.cases,
    sources: [],
  });
}
function successfulRun(): VitestResult {
  return {
    success: true,
    testResults: [
      {
        name: "/repo/tests/unit/voice-no-pbx-acceptance/scenarios.test.ts",
        assertionResults: Object.entries(caseTestCounts).flatMap(
          ([id, count]) =>
            Array.from({ length: count }, (_, index) => ({
              fullName: `${id} probe ${index}`,
              status: "passed",
            })),
        ),
      },
    ],
  };
}

describe("D1 evidence reporting fails closed", () => {
  it("keeps real DB/D2 and full-case pass credit pending even when every contract test passes", () => {
    const result = report(successfulRun());
    expect(result.cases.map((c) => c.case_id)).toEqual(
      inputs.cases.map((c) => c.case_id),
    );
    for (const entry of result.cases) {
      expect(entry.contract_status).toBe("passed");
      expect(entry.full_case_status).toBe("not_run");
      expect(entry.full_acceptance_pass_credit).toBe(false);
      expect(entry.pending_evidence).toEqual([
        expect.objectContaining({
          evidence_level: "D1_real_db",
          status: "not_run",
          artifact: null,
        }),
        expect.objectContaining({
          evidence_level: "D2_formal_composition_live_provider",
          status: "not_run",
          artifact: null,
        }),
      ]);
      const definition = canonical.cases.find(
        (c) => c.case_id === entry.case_id,
      )!;
      expect(entry.critical_evidence_keys).toEqual(
        definition.critical_evidence_keys,
      );
      expect(entry.required_environment).toEqual(
        definition.required_environment,
      );
      expect(entry.full_acceptance_owner).toBe(
        definition.full_acceptance_owner,
      );
    }
    expect(result.cohort.evidence_class).toBe("contract_unit");
    expect(result.cohort.denominator_integrity).toMatchObject({
      excluded_samples_count: 0,
      total_cohort_tasks: 3,
      unexecuted_or_blocked_tasks_count: 3,
      real_human_audio_count: 0,
    });
    expect(result.cohort.metrics.full_call_all_tasks_completion_rate).toEqual({
      numerator: 0,
      denominator: 3,
      rate: 0,
    });
    expect(result.cohort.taiwanese_output_evaluation.evaluated).toBe(false);
    expect(result.cohort.latency_measurements.threshold_acceptance_status).toBe(
      "not_measured",
    );
  });

  it("does not promote absent, skipped, incomplete, failed or timed-out execution to D1 pass", () => {
    expect(
      report(null).cases.every((c) => c.contract_status === "not_run"),
    ).toBe(true);
    const skipped = successfulRun();
    skipped.testResults![0]!.assertionResults[0]!.status = "pending";
    expect(report(skipped).cases[0]!.contract_status).toBe("not_run");
    const partial = successfulRun();
    partial.testResults![0]!.assertionResults.splice(1, 1);
    expect(report(partial).cases[1]!.contract_status).toBe("not_run");
    const failed = successfulRun();
    failed.testResults![0]!.assertionResults[0]!.status = "failed";
    expect(
      report(failed, 1).cases.every((c) => c.contract_status === "failed"),
    ).toBe(true);
    expect(
      report(successfulRun(), null).cases.every(
        (c) => c.contract_status !== "passed",
      ),
    ).toBe(true);
    const unrelated = successfulRun();
    unrelated.testResults![0]!.name = "/repo/other/scenarios.test.ts";
    expect(
      report(unrelated).cases.every((c) => c.contract_status === "not_run"),
    ).toBe(true);
  });
});
