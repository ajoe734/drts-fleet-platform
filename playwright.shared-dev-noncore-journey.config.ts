import { defineConfig } from "@playwright/test";

// Walks the deployed shared dev sites; it cannot start a local application.
export default defineConfig({
  testDir: "./tests/e2e/shared-dev-noncore-journey",
  testMatch: "noncore-journey.spec.ts",
  workers: 1,
  retries: 0,
  forbidOnly: true,
  fullyParallel: false,
  timeout: 44 * 60_000,
  expect: { timeout: 15_000 },
  // Pages and API answers hold credentials and phone numbers, so nothing here
  // may record them; receipt.json is the evidence.
  reporter: [["line"]],
  outputDir: ".artifacts/shared-dev-noncore-journey/test-output",
  use: {
    trace: "off",
    screenshot: "off",
    video: "off",
    actionTimeout: 20_000,
    navigationTimeout: 45_000,
  },
});
