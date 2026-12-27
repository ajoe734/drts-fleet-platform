import { defineConfig, devices } from "@playwright/test";
import path from "node:path";

/**
 * PAX-PSP-SANDBOX-EVIDENCE-20261101 & PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123:
 * real ECPay Stage bind/3DS/product-order/capture/ledger/refund/unbind evidence.
 * SR-LIVE-FINANCE-001-DEV-4 adds the timeout, duplicate-callback and declined
 * scenarios, which run after the success flow in the same worker.
 *
 * Executed only by .github/workflows/psp-sandbox-acceptance.yml on a
 * GitHub-hosted runner. No webServer: the spec starts its own minimal
 * 127.0.0.1 harness page and mounted NestJS product controllers inside the
 * runner against an isolated formal PostgreSQL database and calls the merged
 * EcpayPaymentProvider in-process. Trace, video and automatic screenshots are
 * disabled because they would capture keystrokes typed into the ECPay card
 * iframe; the spec takes its own masked screenshots instead. No retries: a
 * retry would bind another Stage card for the same run.
 */
const playwrightLoaderOptions = {
  "@playwright/test": {
    babelPlugins: [
      [
        path.resolve(
          __dirname,
          "tests/e2e/pax-psp-sandbox/legacy-decorators-babel-plugin.cjs",
        ),
      ],
    ],
  },
};

export default defineConfig({
  testDir: "./tests/e2e/pax-psp-sandbox",
  testMatch: /ecpay-stage-(?:sandbox|scenarios)\.spec\.ts/,
  tsconfig: "./tsconfig.json",
  ...playwrightLoaderOptions,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 10 * 60_000,
  expect: { timeout: 30_000 },
  // Not uploaded: Playwright failure context may contain page snapshots.
  outputDir: ".artifacts/pax-psp-sandbox-playwright-output",
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    headless: true,
    locale: "zh-TW",
    timezoneId: "Asia/Taipei",
    trace: "off",
    video: "off",
    screenshot: "off",
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
  },
});
