// SR-DRIVER-WEB-ACCEPTANCE-RUNNER-20260911: real Chromium acceptance for the
// real, `expo export -p web` static build of apps/driver-app, served by
// driver-web-static-server.mjs (see that file for why the COOP/COEP headers
// and index.html SPA fallback both exist).
//
// This runs with EXPO_PUBLIC_API_URL pointed at an intentionally-unreachable
// loopback address (see .github/workflows/driver-web-acceptance.yml), so the
// driver app never reaches a real backend here. That is deliberate, not a
// gap this spec hides: `driver-identity-bootstrap.ts`'s
// `syncDriverIdentityBootstrap` catches every identity-fetch failure and
// funnels it into `onWarning` -> `console.warn` (app/_layout.tsx:60-65), and
// `app/onboarding.tsx`'s own `initializeDriverIdentity().catch(...)` never
// reaches `console.error` either — so an unreachable backend on its own must
// never produce a console error or page error here. `/` and `/sos` are both
// in `PROTECTED_DRIVER_ROUTES` (driver-identity-routing.ts); with no
// provisioned identity, `resetDriverAppToOnboarding` client-side-redirects
// both of them to `/onboarding`, which is the real auth-boundary behavior
// this spec exercises and asserts, not a limitation of the test.
//
// What a genuine defect looks like here: `initializeDriverLocationOfflineQueue()`
// (driver-location-heartbeat.ts's `initializeDriverLocationHeartbeat`, called
// unconditionally from `_layout.tsx` on mount) is invoked with a bare `void`
// — no `.catch`. If expo-sqlite's web WASM/worker runtime fails to
// initialize (e.g. the COOP/COEP headers are missing, or the wasm asset
// 404s), that surfaces as an unhandled promise rejection, which Chromium
// reports as a page error / console error. The zero-console-error and
// zero-page-error assertions below are what actually catch that, not
// decoration.
import { expect, test, type ConsoleMessage, type Page } from "@playwright/test";

const BASE_URL =
  process.env.DRIVER_WEB_ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:3101";

const NOT_PROVISIONED_HEADING = "裝置未啟用";
const WASM_ASSET_PATTERN = /wa-sqlite.*\.wasm(\?.*)?$/i;

type PageDiagnostics = {
  consoleErrors: string[];
  pageErrors: string[];
  wasmResponses: { url: string; status: number }[];
};

function attachDiagnostics(page: Page): PageDiagnostics {
  const diagnostics: PageDiagnostics = {
    consoleErrors: [],
    pageErrors: [],
    wasmResponses: [],
  };

  page.on("console", (message: ConsoleMessage) => {
    if (message.type() === "error") {
      diagnostics.consoleErrors.push(message.text());
    }
  });

  page.on("pageerror", (error: Error) => {
    diagnostics.pageErrors.push(error.message);
  });

  page.on("response", (response) => {
    if (WASM_ASSET_PATTERN.test(response.url())) {
      diagnostics.wasmResponses.push({
        url: response.url(),
        status: response.status(),
      });
    }
  });

  return diagnostics;
}

function assertCleanRun(diagnostics: PageDiagnostics): void {
  expect(
    diagnostics.consoleErrors,
    `expected zero browser console errors, got: ${JSON.stringify(diagnostics.consoleErrors)}`,
  ).toEqual([]);
  expect(
    diagnostics.pageErrors,
    `expected zero uncaught page errors (this is what an unhandled SQLite/WASM init rejection would show up as), got: ${JSON.stringify(diagnostics.pageErrors)}`,
  ).toEqual([]);
}

async function waitForSqliteWasmLoaded(
  diagnostics: PageDiagnostics,
): Promise<void> {
  // `initializeDriverLocationOfflineQueue()` is invoked with a bare `void`
  // from `_layout.tsx`'s mount effect, so the wasm fetch is fire-and-forget
  // relative to the "not provisioned" heading becoming visible. Routes that
  // arrive at `/onboarding` via a client-side redirect (from `/` or `/sos`)
  // get an extra round-trip's worth of wall-clock time for that fetch to
  // land before this assertion runs; a direct `goto("/onboarding")` does
  // not, so this must poll rather than read the array's length synchronously
  // or it flakes on the direct-navigation case.
  await expect
    .poll(() => diagnostics.wasmResponses.length, {
      timeout: 15_000,
      message:
        "expected at least one network response for expo-sqlite's wa-sqlite.wasm asset (the offline location queue must actually initialize, not be skipped)",
    })
    .toBeGreaterThan(0);
  for (const response of diagnostics.wasmResponses) {
    expect(
      [200, 304],
      `wa-sqlite wasm asset ${response.url} responded with ${response.status}`,
    ).toContain(response.status);
  }
}

test("an incomplete link leads to a single registration form that requires a phone and a code", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests: string[] = [];
  await page.route("**/api/auth/driver/device/register", async (route) => {
    requests.push(route.request().method());
    await route.abort();
  });
  await page.goto(`${BASE_URL}/driver-activate`);
  await expect(
    page.getByText(/啟用連結無效。.*車隊登記的手機號碼和六位數註冊碼/),
  ).toBeVisible();
  await page.getByRole("button", { name: "手動輸入註冊碼" }).click();
  await expect(page).toHaveURL(/\/onboarding\/?$/);
  await expect(
    page.getByText(/啟用連結，或輸入車隊登記的手機號碼和六位數註冊碼/),
  ).toBeVisible();
  await expect(page.getByText("使用舊版註冊碼")).toHaveCount(0);
  await expect(page.getByLabel("登記手機號碼")).toBeVisible();
  const code = page.getByLabel("裝置註冊碼");
  await expect(code).toHaveAttribute("maxlength", "6");
  await code.fill("012345");
  await page.getByRole("button", { name: "註冊此裝置" }).click();
  await expect(page.getByText("請輸入在車隊登記的手機號碼。")).toBeVisible();
  expect(requests).toEqual([]);
});

for (const route of ["/", "/onboarding", "/sos"] as const) {
  test(`route ${route} renders the real unprovisioned auth boundary with a working SQLite offline queue`, async ({
    page,
  }) => {
    const diagnostics = attachDiagnostics(page);

    await page.goto(`${BASE_URL}${route}`, { waitUntil: "domcontentloaded" });

    await expect(page.getByText(NOT_PROVISIONED_HEADING)).toBeVisible({
      timeout: 15_000,
    });

    // `/` and `/sos` are protected routes; with no provisioned identity the
    // real app client-side-redirects them to `/onboarding`. `/onboarding`
    // itself never redirects. Assert the real routing outcome instead of a
    // hardcoded expectation, so this fails loudly if the redirect logic ever
    // regresses to *not* redirecting (a broken auth boundary) rather than
    // silently passing either way.
    await expect(page).toHaveURL(new RegExp(`/onboarding/?$`));

    // Wait for the async SQLite/WASM init before checking for console/page
    // errors: that init is what an unhandled promise rejection would come
    // from, so asserting a clean run before it has had time to settle would
    // only prove the assertion ran too early to see the failure.
    await waitForSqliteWasmLoaded(diagnostics);
    assertCleanRun(diagnostics);
  });
}
