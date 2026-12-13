/**
 * Zero-DB fixture & crosswalk sanity check for VOICE-W7-HANDOFF-RECOVERY-PG-20261212.
 * Runs locally (and in CI unit-tests) without PostgreSQL to verify:
 *  1. Every one of the 13 assigned cases in `cases-86.json` is mapped 1:1 in
 *     `case-matrix.json` and implemented in `w7-r03-handoff-recovery.integration.test.ts`.
 *  2. Honest scope boundaries (`component_trace_is_not_full_pass: true`,
 *     exact `full_acceptance_owner` alignment, non-DB obligations preserved).
 *  3. Top-level PG gating uses `UV_BOOKING_TEST_DATABASE_URL` (no `DATABASE_URL`
 *     fallback) and zero individual `.skip`/`.only` inside the 13 cases.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { W7_HANDOFF_RECOVERY_CASE_IDS } from "./harness";

interface Cases86Entry {
  case_id: string;
  full_acceptance_owner: string;
  component_trace_tasks: string[];
  component_trace_is_not_full_pass: boolean;
  required_evidence_levels: string[];
}

interface MatrixEntry {
  case_id: string;
  full_acceptance_owner: string;
  component_trace_tasks: string[];
  component_trace_is_not_full_pass: boolean;
  existing_hosted_pg_overlap: unknown[];
  new_w7_pg_test: {
    file: string;
    test_name: string;
    formal_services: string[];
    tables_read_back: string[];
    anti_regression_assertions: string[];
    hosted_pg_execution_status: string;
  };
  non_db_unobservable_retained_for_owner: string[];
}

describe("VOICE-W7-HANDOFF-RECOVERY-PG-20261212 case-matrix & suite sanity", () => {
  const cases86 = JSON.parse(
    readFileSync(
      new URL("../../../fixtures/voice-customer-service/cases-86.json", import.meta.url),
      "utf8",
    ),
  ) as { cases: Cases86Entry[] };

  const matrix = JSON.parse(
    readFileSync(new URL("./case-matrix.json", import.meta.url), "utf8"),
  ) as {
    task_id: string;
    target_suite_file: string;
    cases: MatrixEntry[];
  };

  const suiteSource = readFileSync(
    new URL("../w7-r03-handoff-recovery.integration.test.ts", import.meta.url),
    "utf8",
  );

  it("maps all 13 assigned cases 1:1 with cases-86.json and requires D1_real_db on every case", () => {
    expect(matrix.task_id).toBe("VOICE-W7-HANDOFF-RECOVERY-PG-20261212");
    expect(matrix.cases).toHaveLength(13);
    expect(matrix.cases.map((c) => c.case_id)).toEqual([
      ...W7_HANDOFF_RECOVERY_CASE_IDS,
    ]);

    const byId = new Map(cases86.cases.map((c) => [c.case_id, c]));
    for (const entry of matrix.cases) {
      const canonical = byId.get(entry.case_id);
      expect(canonical, `missing ${entry.case_id} in cases-86.json`).toBeDefined();
      expect(canonical!.required_evidence_levels).toContain("D1_real_db");
      expect(entry.full_acceptance_owner).toBe(canonical!.full_acceptance_owner);
      expect(entry.component_trace_tasks).toEqual(canonical!.component_trace_tasks);
      expect(entry.component_trace_is_not_full_pass).toBe(true);
      expect(entry.new_w7_pg_test.formal_services.length).toBeGreaterThan(0);
      expect(entry.new_w7_pg_test.tables_read_back.length).toBeGreaterThan(0);
      expect(entry.new_w7_pg_test.anti_regression_assertions.length).toBeGreaterThan(0);
      expect(entry.non_db_unobservable_retained_for_owner.length).toBeGreaterThan(0);
    }
  });

  it("defines every exact matrix test_name in w7-r03-handoff-recovery.integration.test.ts with strict UV_BOOKING_TEST_DATABASE_URL gating and zero per-case skips", () => {
    expect(suiteSource).toContain("process.env.UV_BOOKING_TEST_DATABASE_URL");
    expect(suiteSource).not.toContain("process.env.DATABASE_URL");
    expect(suiteSource).not.toMatch(/\bit\.(?:skip|only)\b/);
    expect(suiteSource).not.toMatch(/\bdescribe\.only\b/);

    for (const entry of matrix.cases) {
      expect(
        suiteSource,
        `missing test "${entry.new_w7_pg_test.test_name}" in suite`,
      ).toContain(`it("${entry.new_w7_pg_test.test_name}"`);
    }
  });
});
