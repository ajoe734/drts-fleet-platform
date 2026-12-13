import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.acceptance\.ts/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: [
    ["list"],
    [
      "json",
      {
        outputFile:
          process.env.BUREAU_BANQIAO_PLAYWRIGHT_REPORT_PATH ||
          "../../../.artifacts/bureau-banqiao-map-acceptance/playwright-report.json",
      },
    ],
  ],
  use: {
    viewport: { width: 1440, height: 1000 },
    timezoneId: "Asia/Taipei",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
