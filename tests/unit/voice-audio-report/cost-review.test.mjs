import assert from "node:assert/strict";
import { test } from "node:test";
import { projectRunCost } from "./cost-review.mjs";

const attemptedAt = "2026-12-14T00:00:00.000Z";
const runIdHash = "a".repeat(64);

test("cost projection keeps only the run identity, time and validated budget fields", () => {
  const run = {
    runIdHash,
    scope: {
      costCeilingUsdMicros: 100,
      budgetReservation: { uri: "controlled-location" },
      pricingSha256: "b".repeat(64),
    },
    cases: [{ receipt: "private" }],
  };
  const summary = {
    billedUsdMicros: 25,
    casesWithUnverifiedUsage: 1,
    budgetExceeded: false,
    budgetVerified: false,
    counts: { fail: 2 },
  };
  const cost = projectRunCost(summary, run, attemptedAt);
  summary.billedUsdMicros = 0;
  run.scope.costCeilingUsdMicros = 0;
  assert.deepEqual(cost, {
    runIdHash,
    attemptedAt,
    billedUsdMicros: 25,
    costCeilingUsdMicros: 100,
    casesWithUnverifiedUsage: 1,
    budgetExceeded: false,
    budgetVerified: false,
  });
});

test("complete usage within the ceiling cannot substitute for budget verification", () => {
  const summary = {
    billedUsdMicros: 0,
    casesWithUnverifiedUsage: 0,
    budgetExceeded: false,
    budgetVerified: false,
  };
  const run = { runIdHash, scope: { costCeilingUsdMicros: 100 } };
  assert.deepEqual(projectRunCost(summary, run, attemptedAt), {
    runIdHash,
    attemptedAt,
    costCeilingUsdMicros: 100,
    ...summary,
  });
});
