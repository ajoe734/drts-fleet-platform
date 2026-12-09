/** Select external rehearsal adapters explicitly. NODE_ENV describes the build,
 * so a production Cloud Run build may still be the shared development product.
 */
export function reviewDemoEnabled(env: NodeJS.ProcessEnv): boolean {
  if (env.PAX_REVIEW_DEMO_ENABLED !== "true") return false;
  if (!["development", "test", "staging"].includes(env.DRTS_ENV ?? ""))
    throw new Error("passenger_review_requires_nonproduction_environment");
  return true;
}

/** Covers both the original deploy-dev rehearsal block (+8869000000[00-99])
 * and the bureau-shared-run-reserved block (+8869000000[100-999]); the
 * bureau-only checks (shared-runtime-check.py, review-runtime.ts bureauPhone)
 * narrow that further so bureau runs can never draw a rehearsal number. */
export function isSyntheticReviewMobile(target: string): boolean {
  return /^\+886900000[0-9]{3}$/.test(target);
}
