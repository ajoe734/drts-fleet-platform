// Normal shared portal UI only; no mocked data, seeded accounts or DOM edits.
/* global document, getComputedStyle, innerWidth */
import { pathToFileURL } from "node:url";
import {
  assertNoSensitiveReceiptFields,
  classifyViewerRefusalErrorCode,
  evaluatePlatformAdminAuditCheck,
} from "./shared-dev-access-audit.mjs";
import {
  PROBE_FAILURE_CODES,
  api,
  assertHttpStatus,
  assertRecord,
  body,
  check,
  clickResponse,
  cloudHeaders,
  detailCell,
  openContext,
  pageAlerts,
  probe,
  readApiResponse,
  readDetail,
  recordNormalRoleLogin,
  switchLanguage,
  taipeiTime,
  visit,
} from "./shared-dev-trip-record.mjs";
import {
  AUTHENTICATED_PATHS,
  MATRIX_COPY,
  MISSING_RECORD_ID,
  authenticatedNarrowShellViewports,
  crossTabLocalePersistence,
  illegalLocaleCookieFallback,
  inviteTokenPreservedAcrossLocale,
  loginRedirectUriPreservedAcrossLocale,
  pagerQueryPreservation,
  pathApplicable,
  pathRouteStateReceipt,
  postLogoutLocalePersistence,
  publicRouteStateReceipt,
  redirectUriBounce,
  tripExportsRouteStateReceipt,
  tripRecordDetailRouteStateReceipt,
  verifyRouteStateReceiptSet,
} from "./shared-dev-locale-matrix.mjs";

export const COPY = {
  en: {
    lang: "en",
    login: "Regulatory Agency Read-Only Portal",
    invite: "Accept Agency Account Invitation",
    invalidInvite:
      "Invalid invitation link. Please contact the platform administrator.",
    detail: "Trip Record Detail",
    collected: "Collected Fare",
    toll: "Toll",
    reserved: "Reserved Time",
    missing: "Not provided",
    invalid:
      "The filter is not valid. Use YYYY-MM for months and YYYY-MM-DD for dates.",
    window:
      "The report period is too long. Choose at most six calendar months.",
  },
  zh: {
    lang: "zh-Hant",
    login: "主管機關唯讀查詢",
    invite: "接受機關帳號邀請",
    invalidInvite: "邀請連結無效。請向平台管理者確認。",
    detail: "行程紀錄詳情",
    collected: "實收車資",
    toll: "通行費",
    reserved: "預約時間",
    missing: "未提供",
    invalid: "查詢條件格式不正確：月份請用 YYYY-MM，日期請用 YYYY-MM-DD。",
    window: "報表期間過長，最多選擇 6 個曆月。",
  },
};

export function formatMinorLocale(amountMinor, currency, locale) {
  if (
    amountMinor === null ||
    amountMinor === undefined ||
    !Number.isFinite(amountMinor)
  ) {
    return COPY[locale].missing;
  }
  const formatted = new Intl.NumberFormat(locale === "zh" ? "zh-TW" : "en-US", {
    maximumFractionDigits: 2,
  }).format(amountMinor / 100);
  return `${formatted} ${currency ?? ""}`.trim();
}

export async function language(page, locale, heading, expectImpl) {
  const expect = expectImpl ?? (await import("@playwright/test")).expect;
  const before = new URL(page.url());
  if ((await page.locator("html").getAttribute("lang")) !== COPY[locale].lang) {
    const label =
      locale === "en"
        ? "切換語言至 English"
        : "Switch language to Traditional Chinese";
    await switchLanguage(page, label, COPY[locale].lang);
  }
  await expect(page.locator("html")).toHaveAttribute("lang", COPY[locale].lang);
  await expect(
    page.getByRole("heading", { name: heading, exact: true }),
  ).toBeVisible();
  check(
    new URL(page.url()).pathname === before.pathname &&
      new URL(page.url()).search === before.search,
    "locale-preserves-route-and-query",
  );
}

async function viewportAndFocus(page, width) {
  await page.setViewportSize({ width, height: 900 });
  // Exercise native keyboard focus on the actual language button at both sizes.
  const switcher = page.getByRole("button", {
    name: /切換語言至|Switch language to/,
  });
  await switcher.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  const focus = await switcher.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      focused: document.activeElement === element,
      visible:
        (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) ||
        (style.boxShadow && style.boxShadow !== "none"),
      inViewport: bounds.left >= 0 && bounds.right <= innerWidth + 1,
    };
  });
  const noHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= innerWidth + 1,
  );
  check(
    focus.focused && focus.visible && focus.inViewport,
    "visible-keyboard-focus-in-viewport",
  );
  check(noHorizontalOverflow, "page-horizontal-overflow");
  return { width, focusVisible: true, noHorizontalOverflow: true };
}

async function publicEntries(browser, cfg, record) {
  const context = await openContext(browser, cfg);
  try {
    const page = await context.newPage();
    for (const [path, title] of [
      ["/login", "login"],
      ["/invite", "invite"],
    ]) {
      await visit(page, path, cfg);
      for (const locale of ["en", "zh"]) {
        await record(`anonymous:${path}:${locale}`, async () => {
          const { expect } = await import("@playwright/test");
          await language(page, locale, COPY[locale][title]);
          if (path === "/invite")
            await expect(pageAlerts(page)).toHaveText(
              COPY[locale].invalidInvite,
            );
          const viewports = [];
          for (const width of [1280, 390])
            viewports.push(await viewportAndFocus(page, width));
          const response = await page.reload({ waitUntil: "domcontentloaded" });
          assertHttpStatus(
            response,
            200,
            PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH,
          );
          check(
            response.headers()["x-drts-candidate-sha"] === cfg.runtimeSha,
            "public-reload-sha",
          );
          await expect(
            page.getByRole("heading", {
              name: COPY[locale][title],
              exact: true,
            }),
          ).toBeVisible();
          return {
            locale,
            lang: COPY[locale].lang,
            text: COPY[locale][title],
            viewports,
            reloadPersisted: true,
          };
        });
      }
    }
  } finally {
    await context.close();
  }
}

// Unauthenticated-only matrix additions (no session needed): #3.2 permission
// bounces for the 8 newly-covered paths, the illegal-locale-cookie fallback
// and the invite-token query preservation. Shares one throwaway context so
// the probe opens a single extra browser context, not one per path.
async function unauthenticatedPathMatrix(browser, cfg, record) {
  const context = await openContext(browser, cfg);
  try {
    const page = await context.newPage();
    for (const entry of AUTHENTICATED_PATHS) {
      await record(`matrix:redirect-uri-bounce:${entry.key}`, () =>
        redirectUriBounce(page, cfg, entry.path),
      );
    }
    await record("matrix:redirect-uri-bounce:tripRecordDetail", () =>
      redirectUriBounce(page, cfg, `/trip-records/${MISSING_RECORD_ID}`),
    );
    await record("matrix:illegal-locale-cookie-fallback", () =>
      illegalLocaleCookieFallback(page, cfg, "/login"),
    );
    await record(
      "matrix:login-redirect-uri-preserved-across-locale",
      async () => {
        const { expect } = await import("@playwright/test");
        return loginRedirectUriPreservedAcrossLocale(page, cfg, expect);
      },
    );
    await record("matrix:invite-token-preserved-across-locale", async () => {
      const { expect } = await import("@playwright/test");
      return inviteTokenPreservedAcrossLocale(page, cfg, expect);
    });
    // §3.2 structured route-state receipts for the two public entries (#1 /login
    // and #2 /invite), bound to the same-run recorder outcomes while keeping
    // real OAuth/invite/SMTP requirements pending.
    for (const routeKey of ["login", "invite"]) {
      for (const locale of ["zh", "en"]) {
        await record(
          `anonymous:matrix:route-state:${routeKey}:${locale}`,
          async () => publicRouteStateReceipt(routeKey, locale, record),
        );
      }
    }
  } finally {
    await context.close();
  }
}

export async function verifyLocaleDetail(page, cfg, row, locale, expectImpl) {
  const expect = expectImpl ?? (await import("@playwright/test")).expect;
  check(
    Boolean(row) &&
      (row.collected_fare_minor === null ||
        (typeof row.collected_fare_minor === "number" &&
          Number.isFinite(row.collected_fare_minor))),
    "fixture-collected-fare-type",
  );
  check(row.toll_minor === 0, "fixture-needs-zero-toll");
  const expectedCollected = formatMinorLocale(
    row.collected_fare_minor,
    row.currency,
    locale,
  );
  const expectedZeroToll = formatMinorLocale(0, row.currency, locale);
  await expect(detailCell(page, COPY[locale].collected)).toContainText(
    expectedCollected,
  );
  if (row.collected_fare_minor !== null) {
    await expect(detailCell(page, COPY[locale].collected)).not.toContainText(
      COPY[locale].missing,
    );
  }
  await expect(detailCell(page, COPY[locale].toll)).toContainText(
    expectedZeroToll,
  );
  await expect(detailCell(page, COPY[locale].toll)).not.toContainText(
    COPY[locale].missing,
  );
  const formatted = taipeiTime(row.reserved_at, locale);
  await expect(detailCell(page, COPY[locale].reserved)).toHaveText(formatted);
  const viewports = [];
  for (const width of [1280, 390])
    viewports.push(await viewportAndFocus(page, width));
  const response = await page.reload({ waitUntil: "domcontentloaded" });
  assertHttpStatus(response, 200, PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH);
  check(
    response.headers()["x-drts-candidate-sha"] === cfg.runtimeSha,
    "detail-locale-refresh-sha",
  );
  await expect(
    page.getByRole("heading", { name: COPY[locale].detail, exact: true }),
  ).toBeVisible();
  await expect(detailCell(page, COPY[locale].collected)).toContainText(
    expectedCollected,
  );
  await expect(detailCell(page, COPY[locale].toll)).toContainText(
    expectedZeroToll,
  );
  return {
    locale,
    recordId: row.record_id,
    orderId: row.order_id,
    tripId: row.trip_id,
    collectedFareMinor: row.collected_fare_minor,
    paymentStatus: row.payment_status,
    tollMinor: row.toll_minor,
    rawCollectedIsNull: row.collected_fare_minor === null,
    rawTollIsZero: true,
    collectedText: expectedCollected,
    ...(row.collected_fare_minor === null
      ? { nullText: COPY[locale].missing }
      : {}),
    zeroText: expectedZeroToll,
    taipeiTime: formatted,
    browserTimeZone: "UTC",
    viewports,
    reloadPersisted: true,
  };
}

export async function nullZeroAndTime(page, cfg, row, locale, expectImpl) {
  // Fail explicitly when the controlled fixture lacks the required source
  // sample. Undefined, another null field or a mocked zero is not a substitute.
  check(
    Boolean(row) && row.collected_fare_minor === null && row.toll_minor === 0,
    "fixture-needs-null-collected-and-zero-toll",
  );
  const facts = await verifyLocaleDetail(page, cfg, row, locale, expectImpl);
  return {
    ...facts,
    rawCollectedIsNull: true,
    rawTollIsZero: true,
    nullText: COPY[locale].missing,
    subcaseStatus: "verified",
  };
}

export async function resolveNullZeroSubcase(
  page,
  cfg,
  primaryRow,
  secondRow,
  locale,
  expectImpl,
) {
  check(Boolean(primaryRow), "detail-prerequisite");
  if (primaryRow.collected_fare_minor === null && primaryRow.toll_minor === 0) {
    await visit(
      page,
      `/trip-records/${encodeURIComponent(cfg.fixture.recordId)}`,
      cfg,
    );
    await language(page, locale, COPY[locale].detail, expectImpl);
    return {
      ...(await nullZeroAndTime(page, cfg, primaryRow, locale, expectImpl)),
      fixtureSlot: "primary",
    };
  }
  if (secondRow) {
    check(Boolean(cfg.secondFixture), "second-fixture-config-required");
    if (secondRow.collected_fare_minor === null && secondRow.toll_minor === 0) {
      const secondCfg = { ...cfg, fixture: cfg.secondFixture };
      await visit(
        page,
        `/trip-records/${encodeURIComponent(cfg.secondFixture.recordId)}`,
        secondCfg,
      );
      await language(page, locale, COPY[locale].detail, expectImpl);
      return {
        ...(await nullZeroAndTime(
          page,
          secondCfg,
          secondRow,
          locale,
          expectImpl,
        )),
        fixtureSlot: "secondary",
        primaryRecordId: primaryRow.record_id,
        primaryCollectedFareMinor: primaryRow.collected_fare_minor,
        primaryCollectedText: formatMinorLocale(
          primaryRow.collected_fare_minor,
          primaryRow.currency,
          locale,
        ),
      };
    }
  }
  check(
    typeof primaryRow.collected_fare_minor === "number" &&
      Number.isFinite(primaryRow.collected_fare_minor) &&
      primaryRow.toll_minor === 0,
    "primary-fixture-captured-zero-toll-required",
  );
  if (secondRow) {
    check(
      typeof secondRow.collected_fare_minor === "number" &&
        Number.isFinite(secondRow.collected_fare_minor) &&
        secondRow.toll_minor === 0,
      "second-fixture-captured-zero-toll-required",
    );
  }
  return {
    status: "pending",
    subcaseStatus: "pending",
    reason: secondRow
      ? "second-sample-also-captured-null-collected-sample-pending"
      : "second-null-collected-sample-pending",
    locale,
    primaryRecordId: primaryRow.record_id,
    primaryCollectedFareMinor: primaryRow.collected_fare_minor,
    primaryCollectedText: formatMinorLocale(
      primaryRow.collected_fare_minor,
      primaryRow.currency,
      locale,
    ),
    primaryTollMinor: primaryRow.toll_minor,
    ...(secondRow
      ? {
          secondRecordId: secondRow.record_id,
          secondCollectedFareMinor: secondRow.collected_fare_minor,
          secondCollectedText: formatMinorLocale(
            secondRow.collected_fare_minor,
            secondRow.currency,
            locale,
          ),
          secondTollMinor: secondRow.toll_minor,
        }
      : {}),
    rawCollectedIsNull: false,
    rawTollIsZero: true,
  };
}

async function rejection(page, cfg, kind, locale) {
  const { expect } = await import("@playwright/test");
  const query = new URLSearchParams(
    kind === "invalid"
      ? { periodMonthFrom: "2026-13", periodMonthTo: "2026-11" }
      : { periodMonthFrom: "2025-01", periodMonthTo: "2026-11" },
  );
  // A native type=month input cannot enter an invalid month. Open the real
  // query URL for that negative; submit the overlong range through the form.
  if (kind === "invalid")
    await visit(page, `/reports/operations?${query}`, cfg);
  else {
    await visit(page, "/reports/operations", cfg);
    await page
      .locator('input[name="periodMonthFrom"]')
      .fill(query.get("periodMonthFrom"));
    await page
      .locator('input[name="periodMonthTo"]')
      .fill(query.get("periodMonthTo"));
    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get("periodMonthFrom") ===
            query.get("periodMonthFrom") &&
          url.searchParams.get("periodMonthTo") === query.get("periodMonthTo"),
      ),
      page.locator('button[type="submit"]').click(),
    ]);
  }
  const response = await page.request.get(
    `${cfg.origin}/api/agency/reports/operations-summary?${query}`,
    { headers: cloudHeaders() },
  );
  const envelope = await body(response, 400);
  const code =
    kind === "invalid"
      ? "AGENCY_QUERY_INVALID"
      : "AGENCY_REPORT_WINDOW_TOO_LARGE";
  check(envelope.error?.code === code, "report-rejection-code");
  const alerts = pageAlerts(page);
  await expect(alerts).toHaveCount(2);
  for (const alert of await alerts.all())
    await expect(alert).toHaveText(COPY[locale][kind]);
  return {
    locale,
    apiStatus: 400,
    errorCode: code,
    visibleText: COPY[locale][kind],
  };
}

export async function verifyViewerTripExportsForbidden(
  page,
  cfg,
  locale,
  expectImpl,
) {
  const expect = expectImpl ?? (await import("@playwright/test")).expect;
  const forwardedToApi = cfg?.apiRequestIdForwarded === true;
  await visit(page, "/trip-records/exports", cfg);
  await language(page, locale, MATRIX_COPY[locale].tripExports, expect);
  const response = await clickResponse(
    page,
    "trip-records/export-jobs/preview",
    "POST",
    () =>
      page
        .getByRole("button", {
          name: MATRIX_COPY[locale].previewBtn,
          exact: true,
        })
        .click(),
  );
  const res = await readApiResponse(response, 403, { forwardedToApi });
  await expect(pageAlerts(page)).toHaveText(
    MATRIX_COPY[locale].tripExportsForbidden,
  );
  const verdict = classifyViewerRefusalErrorCode(res.errorCode, {
    errorEnvelopeFormat: res.errorEnvelopeFormat,
    envelope: res.envelope,
  });
  const receipt = {
    path: "/trip-records/exports",
    locale,
    routeState: "permission",
    status: verdict.status,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    role: "viewer",
    httpStatus: 403,
    errorCode: verdict.projectedErrorCode,
    observedAt: res.observedAt,
    requestId: res.requestIdInfo.requestId,
    requestIdProvenance: res.requestIdInfo.provenance,
    visibleText: MATRIX_COPY[locale].tripExportsForbidden,
    unauthenticatedCoveredBy: "matrix:redirect-uri-bounce:tripExports",
  };
  assertNoSensitiveReceiptFields(receipt);
  return receipt;
}

export async function main() {
  await probe("locale", async (browser, cfg, record) => {
    const windowStartedAt = new Date().toISOString();
    const roleBindings = {};
    const operations = [];
    await publicEntries(browser, cfg, record);
    await unauthenticatedPathMatrix(browser, cfg, record);
    // §3.7 needs a real Google OIDC agency account and a deliverable invite
    // mailbox; neither is available to this probe, so it stays pending rather
    // than faked. §3.6 audit read-back is evaluated after role operations via
    // the formal evaluatePlatformAdminAuditCheck() entrypoint.
    await record("matrix:real-oauth-invite-smtp-round-trip", async () => ({
      status: "pending",
      reason:
        "no real Google OIDC agency account or deliverable invite mailbox available to this probe",
    }));
    for (const role of ["viewer", "exporter"]) {
      const opened = await recordNormalRoleLogin({
        browser,
        role,
        cfg,
        record,
        label: `${role}:locale-normal-ui-login`,
        roleBindings,
      });
      if (!opened) continue;
      try {
        const { page } = opened;
        let row;
        let secondRow = null;
        await record(`${role}:locale-detail-via-list`, async () => {
          row = await readDetail(page, cfg);
          assertRecord(row, cfg.fixture);
          return {
            fixtureSlot: "primary",
            recordId: row.record_id,
            orderId: row.order_id,
            tripId: row.trip_id,
            collectedFareMinor: row.collected_fare_minor,
            paymentStatus: row.payment_status,
            tollMinor: row.toll_minor,
            sameRecord: true,
          };
        });
        if (cfg.secondFixture) {
          const secondCfg = { ...cfg, fixture: cfg.secondFixture };
          await record(`${role}:second-fixture-detail-via-list`, async () => {
            secondRow = await readDetail(page, secondCfg);
            assertRecord(secondRow, cfg.secondFixture);
            return {
              fixtureSlot: "secondary",
              recordId: secondRow.record_id,
              orderId: secondRow.order_id,
              tripId: secondRow.trip_id,
              collectedFareMinor: secondRow.collected_fare_minor,
              paymentStatus: secondRow.payment_status,
              tollMinor: secondRow.toll_minor,
              sameRecord: true,
            };
          });
        }
        for (const locale of ["zh", "en"]) {
          await record(
            `${role}:detail:${locale}`,
            async () => {
              check(row, "detail-prerequisite");
              await visit(
                page,
                `/trip-records/${encodeURIComponent(cfg.fixture.recordId)}`,
                cfg,
              );
              await language(page, locale, COPY[locale].detail);
              return {
                ...(await verifyLocaleDetail(page, cfg, row, locale)),
                fixtureSlot: "primary",
              };
            },
            { prerequisiteChecks: [`${role}:locale-detail-via-list`] },
          );
          if (cfg.secondFixture) {
            const secondCfg = { ...cfg, fixture: cfg.secondFixture };
            await record(
              `${role}:second-fixture-detail:${locale}`,
              async () => {
                check(secondRow, "second-detail-prerequisite");
                await visit(
                  page,
                  `/trip-records/${encodeURIComponent(cfg.secondFixture.recordId)}`,
                  secondCfg,
                );
                await language(page, locale, COPY[locale].detail);
                return {
                  ...(await verifyLocaleDetail(
                    page,
                    secondCfg,
                    secondRow,
                    locale,
                  )),
                  fixtureSlot: "secondary",
                };
              },
              {
                prerequisiteChecks: [`${role}:second-fixture-detail-via-list`],
              },
            );
          }
          await record(
            `${role}:null-collected-zero-toll:${locale}`,
            async () =>
              resolveNullZeroSubcase(page, cfg, row, secondRow, locale),
            { prerequisiteChecks: [`${role}:locale-detail-via-list`] },
          );
          for (const kind of ["invalid", "window"])
            await record(`${role}:${kind}:${locale}`, () =>
              rejection(page, cfg, kind, locale),
            );
        }
        // Confirm language switching also preserves the exact list filter.
        await record(`${role}:locale-list-filter-preserved`, async () => {
          await visit(
            page,
            `/trip-records?recordId=${encodeURIComponent(cfg.fixture.recordId)}`,
            cfg,
          );
          await language(page, "zh", "行程紀錄");
          await language(page, "en", "Trip Records");
          const result = await api(
            page,
            `trip-records?recordId=${encodeURIComponent(cfg.fixture.recordId)}`,
          );
          check(
            result.total === 1 && result.items.length === 1,
            "locale-list-still-exact-record",
          );
          return { queryPreserved: true };
        });
        // Remaining 11-path matrix: the 8 authenticated entries not already
        // covered above, each bilingual + narrow (360/768) width.
        for (const entry of AUTHENTICATED_PATHS) {
          for (const locale of ["zh", "en"]) {
            await record(`${role}:matrix:${entry.key}:${locale}`, async () => {
              const { expect } = await import("@playwright/test");
              const applicable = await pathApplicable(
                page,
                cfg,
                entry,
                locale,
                expect,
              );
              const narrow = await authenticatedNarrowShellViewports(page);
              return { ...applicable, ...narrow };
            });
            // §3.2 explicit per-state receipt (normal/empty/error/permission),
            // named individually so confirmed headings/layout above stay pass
            // while any pending or not-applicable state is preserved verbatim.
            if (entry.key !== "tripExports") {
              await record(
                `${role}:matrix:route-state:${entry.key}:${locale}`,
                async () => {
                  const { expect } = await import("@playwright/test");
                  return pathRouteStateReceipt(
                    page,
                    cfg,
                    entry,
                    locale,
                    expect,
                    role,
                    record,
                  );
                },
              );
            }
          }
        }
        // §3.2 #10 (/trip-records/[recordId]) and #11 (/trip-records/exports)
        // structured route-state receipts.
        for (const locale of ["zh", "en"]) {
          await record(
            `${role}:matrix:route-state:tripRecordDetail:${locale}`,
            async () => {
              const { expect } = await import("@playwright/test");
              return tripRecordDetailRouteStateReceipt(
                page,
                cfg,
                role,
                locale,
                expect,
                record,
              );
            },
          );
          if (role === "viewer") {
            const forbiddenFacts = await record(
              `viewer:matrix:tripExports-forbidden:${locale}`,
              async () => {
                const { expect } = await import("@playwright/test");
                return verifyViewerTripExportsForbidden(
                  page,
                  cfg,
                  locale,
                  expect,
                );
              },
            );
            if (forbiddenFacts && forbiddenFacts.status !== "fail") {
              const observedReasonCode =
                typeof forbiddenFacts.errorCode === "string" &&
                forbiddenFacts.errorCode.trim()
                  ? forbiddenFacts.errorCode.trim()
                  : null;
              operations.push({
                operationKey: `viewer:tripExports-forbidden:${locale}`,
                locale,
                role: "viewer",
                agencyId: cfg.fixture.agencyId,
                action: "export_preview",
                resourceType: "trip_record_export",
                expectedOutcome: "denied",
                expectedReasonCode: observedReasonCode,
                ...(observedReasonCode === "AUTH_SCOPE_DENIED" ||
                observedReasonCode === "AUTH_REALM_DENIED"
                  ? { denialLayer: "guard" }
                  : {}),
                expectedResourceId: null,
                expectedFilter: {},
                expectedRowCount: null,
                expectedTotalCount: null,
                expectedManifestHash: null,
                httpStatus: forbiddenFacts.httpStatus ?? 403,
                requestId: forbiddenFacts.requestId ?? null,
                requestIdProvenance:
                  forbiddenFacts.requestIdProvenance ??
                  "unavailable-bff-proxy-strips-x-request-id",
                observedAt:
                  forbiddenFacts.observedAt ?? new Date().toISOString(),
              });
            }
          }
          const tripExportsReceipt = await record(
            `${role}:matrix:route-state:tripExports:${locale}`,
            async () => {
              const { expect } = await import("@playwright/test");
              return tripExportsRouteStateReceipt(
                page,
                cfg,
                role,
                locale,
                expect,
                record,
              );
            },
          );
          if (role === "exporter" && tripExportsReceipt?.routeStates) {
            const emptyState = tripExportsReceipt.routeStates.empty;
            if (emptyState?.status === "verified") {
              operations.push({
                operationKey: `exporter:tripExports-empty:${locale}`,
                locale,
                role: "exporter",
                agencyId: cfg.fixture.agencyId,
                action: "export_preview",
                resourceType: "trip_record_export",
                expectedOutcome: "success",
                expectedResourceId: null,
                expectedFilter:
                  typeof emptyState.recordId === "string" &&
                  emptyState.recordId.trim()
                    ? { recordId: emptyState.recordId.trim() }
                    : {},
                expectedRowCount: 0,
                expectedTotalCount: emptyState.previewCount ?? 0,
                expectedManifestHash: null,
                httpStatus: emptyState.apiStatus ?? 201,
                requestId: null,
                requestIdProvenance:
                  "unavailable-bff-proxy-strips-x-request-id",
                observedAt: new Date().toISOString(),
              });
            }
            const errorState = tripExportsReceipt.routeStates.error;
            if (errorState?.status === "verified") {
              operations.push({
                operationKey: `exporter:tripExports-error:${locale}`,
                locale,
                role: "exporter",
                agencyId: cfg.fixture.agencyId,
                action: "export_preview",
                resourceType: "trip_record_export",
                expectedOutcome: "error",
                expectedReasonCode:
                  typeof errorState.errorCode === "string" &&
                  errorState.errorCode.trim()
                    ? errorState.errorCode.trim()
                    : null,
                expectedResourceId: null,
                expectedFilter: { month: "2099-13" },
                expectedRowCount: null,
                expectedTotalCount: null,
                expectedManifestHash: null,
                httpStatus: errorState.apiStatus ?? 400,
                requestId: null,
                requestIdProvenance:
                  "unavailable-bff-proxy-strips-x-request-id",
                observedAt: new Date().toISOString(),
              });
            }
          }
        }
        // §3.4 item 8 (Pager) for the two paths newly covered here.
        await record(
          `${role}:matrix:drivers-pager-query-preserved`,
          async () => {
            const { expect } = await import("@playwright/test");
            return pagerQueryPreservation(page, cfg, {
              apiPath: "qualifications/drivers",
              uiPath: "/qualifications/drivers",
              titleKey: "drivers",
              locale: "zh",
              nextLocale: "en",
              expectImpl: expect,
            });
          },
        );
        await record(
          `${role}:matrix:vehicles-pager-query-preserved`,
          async () => {
            const { expect } = await import("@playwright/test");
            return pagerQueryPreservation(page, cfg, {
              apiPath: "qualifications/vehicles",
              uiPath: "/qualifications/vehicles",
              titleKey: "vehicles",
              locale: "zh",
              nextLocale: "en",
              expectImpl: expect,
            });
          },
        );
        // §3.4 item 6 (cross-tab half): same-context second page/tab.
        await record(
          `${role}:matrix:cross-tab-locale-persistence`,
          async () => {
            const { expect } = await import("@playwright/test");
            await visit(page, "/", cfg);
            await language(page, "en", MATRIX_COPY.en.home, expect);
            return crossTabLocalePersistence(page, cfg, "/", "en");
          },
        );
        // §3.4 item 6 (logout half); ends this role's session on purpose, so
        // it stays the last check before this role's context closes.
        await record(
          `${role}:matrix:post-logout-locale-persistence`,
          async () => {
            const { expect } = await import("@playwright/test");
            return postLogoutLocalePersistence(page, cfg, expect);
          },
        );
      } finally {
        await opened.context.close();
      }
    }
    await record("matrix:platform-admin-audit-chain", async () =>
      evaluatePlatformAdminAuditCheck(cfg, {
        window: {
          startedAt: windowStartedAt,
          finishedAt: new Date().toISOString(),
        },
        roleBindings,
        operations,
      }),
    );
    // §3.2 full-set completeness gate, last so it sees every route-state
    // receipt this run recorded above. Verifies the denominator itself
    // (every expected route × role × locale receipt present exactly once,
    // correctly tagged), not just how many route-state receipts happened to
    // be produced.
    await record("matrix:route-state-receipt-completeness", async () =>
      verifyRouteStateReceiptSet(record),
    );
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main();
  } catch {
    console.error(
      "Agency shared locale failed; inspect allowlisted locale checkpoints.",
    );
    process.exitCode = 1;
  }
}
