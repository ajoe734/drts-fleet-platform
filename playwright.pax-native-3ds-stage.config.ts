import { defineConfig } from "@playwright/test";
import path from "node:path";

/**
 * ECPay 3DS return to the App's payment methods, through the passenger web app.
 * Started by hand only; see tests/e2e/pax-native-3ds-stage/README.md. The check
 * refuses to run without PAX_NATIVE_3DS_STAGE_RUN.
 *
 * No retries: each run binds another Stage card. Trace, video and automatic
 * screenshots stay off because they would record the typed card number.
 */
// Read by pax-psp-sandbox/evidence.ts when a worker imports it.
process.env.PAX_PSP_SANDBOX_EVIDENCE_DIR ??= ".artifacts/pax-native-3ds-stage";

const nestDecorators = {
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
  testDir: "./tests/e2e/pax-native-3ds-stage",
  testMatch: /stage-return\.acceptance\.ts$/,
  tsconfig: "./tsconfig.json",
  ...nestDecorators,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  // Every step has its own shorter limit, so clean-up runs before this one.
  timeout: 40 * 60_000,
  outputDir: ".artifacts/pax-native-3ds-stage-playwright-output",
  reporter: [["list"]],
  use: { trace: "off", video: "off", screenshot: "off" },
});
