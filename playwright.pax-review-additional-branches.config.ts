import { defineConfig } from "@playwright/test";
import base from "./playwright.pax-review-shared-order.config";

const sharedDev = process.env.PAX_REVIEW_SHARED_DEV_SMOKE === "true";

// Run 51982401430 (84ef2d6ccd39) passed 58/59 steps and reached G's final
// redispatched-order cancellation at 705.9s, then hit the inherited 720s cap
// during evidence readback at 720.0s. Reserve a bounded 18m total budget in
// shared-dev mode only; isolated mode keeps base.timeout (720s), expect
// (30s), per-step deadlines, and all other suites remain unchanged.
export const SHARED_DEV_ADDITIONAL_BRANCHES_TIMEOUT_MS = 1_080_000;

// A separate report preserves the original 48-stage journey and its budget.
export default defineConfig({
  ...base,
  ...(sharedDev ? { timeout: SHARED_DEV_ADDITIONAL_BRANCHES_TIMEOUT_MS } : {}),
  testMatch: /pax-review-additional-branches\.spec\.ts/,
  outputDir: ".artifacts/pax-review-additional-branches/results",
  reporter: [
    ["list"],
    [
      "json",
      { outputFile: ".artifacts/pax-review-additional-branches/report.json" },
    ],
  ],
});
