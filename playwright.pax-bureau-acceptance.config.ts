import { defineConfig } from "@playwright/test";
import base from "./playwright.pax-review-shared-order.config";
import { resolve } from "node:path";

const sharedDev = process.env.PAX_REVIEW_SHARED_DEV_SMOKE === "true";

// OTP/consent-gate branches only exercise the Passenger entry against the
// original API; Ops and Driver are not involved there. The on_trip
// cancellation-rejection branch (UC05) added alongside them does need a real
// Ops dispatch/assignment and a real Driver trip through to on_trip, so this
// config also boots Ops (index 2) and the standalone Driver Web static
// server (index 5) from the same base array ui-shared-order-e2e already
// uses; Platform Admin (index 3) and the second API instance (index 1) are
// not needed by either branch. Keep the resend case's real sixty-second
// cooldown inside the default test timeout; the real five-minute code-expiry
// case calls test.setTimeout() itself to extend past this default rather
// than stretching every other test's budget.
//
// Shared-dev runs keep workers: 1 and the original two-project serial layout.
// Isolated hosted runs use workers: 5 with two dependency-ordered waves so
// Playwright's Wave-0 project barrier never stalls Wave 1 behind the 5-minute
// OTP expiry wait (which previously left Wave 1 idle for ~127s after
// matching-timeout finished). Putting otp-cases in Wave 1 overlaps the real
// 304s OTP expiry wait completely with the 309s on-trip-cancellation journey:
// - Wave 0: matching-timeout (prepares REVIEW_AUTHORIZATION_ID & supply A/B;
//   phone 0900000118)
// - Wave 1 (dependencies: ["matching-timeout"]):
//   - on-trip-cancellation (shares driver/vehicle A/B; phone 0900000116)
//   - public-trial (needs auth ID; trial phones 00-99 & pax-trial-driver-1..3)
//   - reliability (needs auth ID; phones 117/119, no driver)
//   - otp-cases (disjoint phones 0900000110/111/112/114/115, no supply needed;
//     fullyParallel: true so 5m expiry overlaps 60s resend & returning waits)
export default defineConfig({
  ...base,
  workers: sharedDev ? 1 : 5,
  fullyParallel: false,
  testMatch: [
    /pax-bureau-acceptance\.spec\.ts$/,
    /pax-bureau-acceptance\/on-trip-cancellation\.spec\.ts$/,
    /pax-bureau-acceptance\/reliability\.spec\.ts$/,
    /pax-bureau-acceptance\/matching-timeout\.spec\.ts$/,
  ],
  // The genuine trial chooses a random synthetic account. On shared-dev runs,
  // run it after the serial OTP cases that require a never-consented account
  // in this database.
  projects: sharedDev
    ? [
        {},
        {
          name: "public-trial",
          testMatch: /pax-bureau-acceptance\/public-trial-booking\.spec\.ts$/,
        },
      ]
    : [
        {
          name: "matching-timeout",
          testMatch: /pax-bureau-acceptance\/matching-timeout\.spec\.ts$/,
        },
        {
          name: "on-trip-cancellation",
          testMatch: /pax-bureau-acceptance\/on-trip-cancellation\.spec\.ts$/,
          dependencies: ["matching-timeout"],
        },
        {
          name: "public-trial",
          testMatch: /pax-bureau-acceptance\/public-trial-booking\.spec\.ts$/,
          dependencies: ["matching-timeout"],
        },
        {
          name: "reliability",
          testMatch: /pax-bureau-acceptance\/reliability\.spec\.ts$/,
          dependencies: ["matching-timeout"],
        },
        {
          name: "otp-cases",
          testMatch: /pax-bureau-acceptance\.spec\.ts$/,
          fullyParallel: true,
          dependencies: ["matching-timeout"],
        },
      ],
  timeout: 5 * 60_000,
  outputDir: ".artifacts/pax-bureau-acceptance/results",
  reporter: [
    ["list"],
    ["json", { outputFile: ".artifacts/pax-bureau-acceptance/report.json" }],
  ],
  webServer: Array.isArray(base.webServer)
    ? base.webServer.flatMap((server, index) => {
        if (![0, 2, 4, 5].includes(index)) return [];
        if (index !== 0) return [server];
        return [
          {
            ...server,
            env: {
              ...server.env,
              NODE_OPTIONS:
                `${server.env?.NODE_OPTIONS || ""} --require=${resolve(__dirname, "tests/e2e/pax-bureau-acceptance/external-map-port.cjs")}`.trim(),
              MAP_PROVIDER_MODE: "external",
              MAP_PROVIDER_BACKEND: "google",
              MAP_PROVIDER_NAME: "google",
              GOOGLE_MAPS_GEOCODING_API_KEY:
                "synthetic-hosted-external-map-port",
              GOOGLE_MAPS_ROUTES_API_KEY: "synthetic-hosted-external-map-port",
            },
          },
        ];
      })
    : (base.webServer ?? []),
});
