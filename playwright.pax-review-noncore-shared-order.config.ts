import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";
import base from "./playwright.pax-review-shared-order.config";

// Only the existing isolated ui-shared-order-e2e job uses this extension.
// The shared-dev/deploy config and its other five consumers remain unchanged.
if (process.env.PAX_REVIEW_SHARED_DEV_SMOKE === "true")
  throw new Error(
    "Normal noncore acceptance requires the isolated hosted lane",
  );
const servers = Array.isArray(base.webServer)
  ? base.webServer
  : [base.webServer!];
// Only ci-integ's ui-shared-order-e2e step sets this. The airport config
// spreads this file, so without it workers and projects stay as they were.
const parallelLanes = process.env.PAX_REVIEW_NONCORE_PARALLEL_LANES === "true";
const demo = /pax-review-shared-order-demo\.spec\.ts/;
const travel = /pax-review-shared-order-travel\.spec\.ts/;
// The Passenger file and the single Partner journeys share no phone, order,
// driver or vehicle, so they overlap. The travel group case must run alone and
// last: its six Ops dispatch pages refresh every five seconds under one
// server-side Ops identity, which passes the API limit of 60 reads per minute
// on GET regulatory-registry/drivers. The API then refuses that read for five
// minutes, and a dispatch page without it shows no assign button, so any other
// journey fails to dispatch (run 51814537199, job 160209659206).
const lanes = [
  { name: "passenger", testMatch: demo },
  { name: "partner", testMatch: travel, grepInvert: /@runs-last/ },
  {
    name: "partner-group",
    testMatch: travel,
    grep: /@runs-last/,
    dependencies: ["passenger", "partner"],
  },
];
export default defineConfig({
  ...base,
  ...(parallelLanes ? { workers: 2, projects: lanes } : {}),
  // Run both original whole journeys, plus the independent normal travel case.
  testMatch: [demo, travel],
  webServer: [
    ...servers,
    {
      command:
        "pnpm --filter @drts/partner-booking-web exec next start --hostname 127.0.0.1 --port 3007",
      env: {
        ...process.env,
        DRTS_API_URL: "http://127.0.0.1:3001",
        DRTS_API_AUTH_AUDIENCE: process.env.WORKLOAD_IDENTITY_GOOGLE_AUDIENCE!,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${resolve(__dirname, "tests/e2e/helpers/noncore-partner-metadata-transport.cjs")}`,
      },
      url: "http://127.0.0.1:3007",
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command:
        "pnpm --filter @drts/tenant-console-web exec next start --hostname localhost --port 3004",
      env: {
        ...process.env,
        DRTS_API_URL: "http://127.0.0.1:3001",
        NEXT_PUBLIC_API_URL: "/control-plane-proxy",
      },
      url: "http://localhost:3004/healthz",
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
