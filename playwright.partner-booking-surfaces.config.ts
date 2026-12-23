import { defineConfig, type ReporterDescription } from "@playwright/test";
import {
  apiOrigin,
  routeApiServer,
} from "./playwright.deterministic-route-suite.config";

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
const useRouteRegistry = process.env.PARTNER_BOOKING_ROUTE_REGISTRY === "1";
if (useRouteRegistry) {
  const database = URL.parse(process.env.DATABASE_URL ?? "");
  if (
    !useLocalWebServers ||
    !database ||
    !["localhost", "127.0.0.1"].includes(database.hostname) ||
    database.pathname !== "/drts_route_suite"
  ) {
    throw new Error(
      "Partner route registry requires local servers and the seeded route database",
    );
  }
}
const registryBaseURL = "http://127.0.0.1:3307";
const registryServers = useRouteRegistry
  ? [
      routeApiServer,
      {
        // next dev rewrites manifests and chunks while it compiles each route,
        // so a request can read a partial file. Finish the build before serving.
        command: `cd apps/partner-booking-web && export AUTH_MODE=test DRTS_API_URL=${apiOrigin} NEXT_PUBLIC_API_URL=/control-plane-proxy DRTS_NEXT_DIST_DIR=.next-registry && pnpm exec next build --webpack && pnpm exec next start --hostname 127.0.0.1 --port 3307`,
        url: registryBaseURL,
        reuseExistingServer: false,
        timeout: 300_000,
      },
    ]
  : [];
const localizationProject = {
  name: "partner-booking-localization",
  testDir: "./tests/tenant-localization",
  testMatch: /tenant-localization\.spec\.ts$/,
  grep: /partner booking localization smoke/,
  fullyParallel: false,
  use: {
    baseURL: useRouteRegistry ? registryBaseURL : healthyBaseURL,
    viewport: { width: 1440, height: 960 },
  },
};

const reporters: ReporterDescription[] = [
  ["list"],
  ["html", { open: "never" }],
];
if (useRouteRegistry) {
  reporters.push([
    "json",
    { outputFile: ".artifacts/partner-booking-results.json" },
  ]);
}

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: /partner-(booking-surfaces|map-booking-ui)\.spec\.ts/,
  fullyParallel: true,
  retries: 0,
  workers: 1,
  reporter: reporters,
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
    ...(useRouteRegistry || !useLocalWebServers ? [localizationProject] : []),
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
          ...registryServers,
        ],
      }
    : {}),
  timeout: 30_000,
});
