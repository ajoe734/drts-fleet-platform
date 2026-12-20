// validateBundle totals only reported usage. A subtotal (even zero) with
// missing usage must travel with the validator's count and budget verdict.
export function projectRunCost(summary, run, attemptedAt) {
  return {
    runIdHash: run.runIdHash,
    attemptedAt,
    billedUsdMicros: summary.billedUsdMicros,
    costCeilingUsdMicros: run.scope.costCeilingUsdMicros,
    casesWithUnverifiedUsage: summary.casesWithUnverifiedUsage,
    budgetExceeded: summary.budgetExceeded,
    budgetVerified: summary.budgetVerified,
  };
}
