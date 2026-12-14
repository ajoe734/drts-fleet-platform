import { defineConfig } from "@playwright/test";

const localPartnerBookingBaseURL = "http://localhost:3007";
const partnerBookingBaseURL =
  process.env.DRTS_DEV_PARTNER_BOOKING_BASE_URL ??
  process.env.PARTNER_BOOKING_BASE_URL ??
  localPartnerBookingBaseURL;
const shouldStartLocalPartnerBooking =
  partnerBookingBaseURL === localPartnerBookingBaseURL ||
  partnerBookingBaseURL === "http://127.0.0.1:3007";
const skipLocalPartnerBookingWebServer =
  process.env.PARTNER_BOOKING_SKIP_WEBSERVER === "1";
const useLocalWebServers =
  shouldStartLocalPartnerBooking && !skipLocalPartnerBookingWebServer;
const healthyBaseURL = shouldStartLocalPartnerBooking
  ? "http://127.0.0.1:3007"
  : partnerBookingBaseURL;

// The bundled map mock lacks the card entry and uses legacy insurance and
// travel subtypes. Localization needs a host backed by the tenant registry.
const localizationProject = {
  name: "partner-booking-localization",
  testDir: "./tests/tenant-localization",
  testMatch: /tenant-localization\.spec\.ts$/,
  grep: /partner booking localization smoke/,
  fullyParallel: false,
  use: {
    baseURL: healthyBaseURL,
    viewport: { width: 1440, height: 960 },
  },
};

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: /partner-(booking-surfaces|map-booking-ui)\.spec\.ts/,
  fullyParallel: true,
  retries: 0,
  workers: 1,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: partnerBookingBaseURL,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "healthy",
      use: { baseURL: healthyBaseURL },
    },
    {
      name: "outage",
      use: {
        baseURL: shouldStartLocalPartnerBooking
          ? "http://127.0.0.1:3008"
          : (process.env.DRTS_DEV_PARTNER_BOOKING_OUTAGE_BASE_URL ??
            partnerBookingBaseURL),
      },
    },
    ...(useLocalWebServers ? [] : [localizationProject]),
  ],
  ...(useLocalWebServers
    ? {
        webServer: [
          {
            command:
              "MAP_BOOKING_AUTHORITY_PORT=3901 node tests/e2e/mock-map-booking-authority-server.mjs",
            url: "http://127.0.0.1:3901/api/partner/entries/acme",
            reuseExistingServer: !process.env.CI,
            timeout: 30_000,
          },
          {
            command:
              "pnpm --filter @drts/contracts build && pnpm --filter @drts/ui-tokens build && cd apps/partner-booking-web && AUTH_MODE=test DRTS_API_URL=http://127.0.0.1:3901 pnpm exec next dev --webpack --hostname 127.0.0.1 --port 3007",
            url: "http://127.0.0.1:3007",
            reuseExistingServer: !process.env.CI,
            timeout: 120_000,
          },
          {
            command:
              "pnpm --filter @drts/contracts build && pnpm --filter @drts/ui-tokens build && cd apps/partner-booking-web && AUTH_MODE=test DRTS_API_URL=http://127.0.0.1:3901/outage NEXT_PUBLIC_ADDRESS_PICKER_PROVIDER_MODE=unavailable DRTS_NEXT_DIST_DIR=.next-outage pnpm exec next dev --webpack --hostname 127.0.0.1 --port 3008",
            url: "http://127.0.0.1:3008",
            reuseExistingServer: !process.env.CI,
            timeout: 120_000,
          },
        ],
      }
    : {}),
  timeout: 30_000,
});
