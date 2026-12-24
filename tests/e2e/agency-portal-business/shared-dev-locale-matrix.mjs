// Extends the existing shared-agency locale probe with the remaining 11-path
// matrix gaps from the original manual §3.2-§3.4: the 8 authenticated entries
// not yet covered by shared-dev-locale.mjs (applicable-state + 360/768 narrow
// width), illegal-cookie fallback, cross-tab persistence, post-logout
// persistence, pager query preservation and invite-token query preservation.
// Runs inside the same shared Cloud Run probe/session as shared-dev-locale.mjs;
// no new deployment, mock, seeded data or second test service.
/* global document, getComputedStyle, innerWidth */
import {
  api,
  body,
  check,
  clickResponse,
  cloudHeaders,
  pageAlerts,
  visit,
} from "./shared-dev-trip-record.mjs";
import { language } from "./shared-dev-locale.mjs";

export const MISSING_RECORD_ID = "mtr-00000000-0000-0000-0000-000000000000";

export const MATRIX_COPY = {
  en: {
    lang: "en",
    loginTitle: "Regulatory Agency Read-Only Portal",
    loginCta: "Sign in with Google",
    home: "Home",
    drivers: "Driver Qualifications & Expiry",
    vehicles: "Vehicle Qualifications & Expiry",
    complaints: "Monthly Complaint Statistics",
    dailyDispatch: "Daily Dispatch Report",
    operations: "Six-Month Operations Summary",
    tripRecords: "Trip Records",
    tripRecordDetail: "Trip Record Detail",
    tripExports: "Controlled Exports",
    inviteTitle: "Accept Agency Account Invitation",
    inviteCta: "Accept invitation with Google",
    // Byte-identical to translations.ts / lib/format.ts; verified against the
    // real product functions in shared-dev-locale-matrix.test.ts.
    empty: "No records found",
    queryInvalid:
      "The filter is not valid. Use YYYY-MM for months and YYYY-MM-DD for dates.",
    detailNotFound: "Trip record was not found.",
    previewBtn: "Preview Record Count",
    previewCountZero: "Retained records matching scope: 0",
    tripExportsForbidden:
      "This account lacks export permission (agency_exporter), or the requested data does not belong to this agency.",
  },
  zh: {
    lang: "zh-Hant",
    loginTitle: "主管機關唯讀查詢",
    loginCta: "使用 Google 帳號登入",
    home: "首頁",
    drivers: "駕駛資格與到期",
    vehicles: "車輛資格與到期",
    complaints: "投訴月統計",
    dailyDispatch: "每日派遣報表",
    operations: "六個月營運統計",
    tripRecords: "行程紀錄",
    tripRecordDetail: "行程紀錄詳情",
    tripExports: "受控匯出",
    inviteTitle: "接受機關帳號邀請",
    inviteCta: "以 Google 帳號接受邀請",
    empty: "查無資料",
    queryInvalid: "查詢條件格式不正確：月份請用 YYYY-MM，日期請用 YYYY-MM-DD。",
    detailNotFound: "查詢失敗（HTTP 404）：AGENCY_TRIP_RECORD_NOT_FOUND",
    previewBtn: "預覽筆數",
    previewCountZero: "符合保存期間的筆數：0",
    tripExportsForbidden:
      "此帳號沒有匯出權限（agency_exporter），或資料不屬於本機關。",
  },
};

// The 8 authenticated entries from the original manual's 11-path table that
// shared-dev-locale.mjs does not already cover with a bilingual heading
// check (#1 /login, #2 /invite and #10 /trip-records/[recordId] are already
// covered there). Order matches the manual's #3-#11 numbering minus #10.
export const AUTHENTICATED_PATHS = [
  { key: "home", path: "/", titleKey: "home" },
  { key: "drivers", path: "/qualifications/drivers", titleKey: "drivers" },
  { key: "vehicles", path: "/qualifications/vehicles", titleKey: "vehicles" },
  { key: "complaints", path: "/reports/complaints", titleKey: "complaints" },
  {
    key: "dailyDispatch",
    path: "/reports/daily-dispatch",
    titleKey: "dailyDispatch",
  },
  { key: "operations", path: "/reports/operations", titleKey: "operations" },
  { key: "tripRecords", path: "/trip-records", titleKey: "tripRecords" },
  {
    key: "tripExports",
    path: "/trip-records/exports",
    titleKey: "tripExports",
  },
];

// Complete 11-path catalog matching original manual §3.2 (#1-#11) so every
// route has an individually auditable route × locale × state receipt.
export const ALL_MATRIX_PATHS = [
  {
    number: 1,
    key: "login",
    path: "/login",
    titleKey: "loginTitle",
    auth: "public",
  },
  {
    number: 2,
    key: "invite",
    path: "/invite",
    titleKey: "inviteTitle",
    auth: "public",
  },
  {
    number: 3,
    key: "home",
    path: "/",
    titleKey: "home",
    auth: "authenticated",
  },
  {
    number: 4,
    key: "drivers",
    path: "/qualifications/drivers",
    titleKey: "drivers",
    auth: "authenticated",
  },
  {
    number: 5,
    key: "vehicles",
    path: "/qualifications/vehicles",
    titleKey: "vehicles",
    auth: "authenticated",
  },
  {
    number: 6,
    key: "complaints",
    path: "/reports/complaints",
    titleKey: "complaints",
    auth: "authenticated",
  },
  {
    number: 7,
    key: "dailyDispatch",
    path: "/reports/daily-dispatch",
    titleKey: "dailyDispatch",
    auth: "authenticated",
  },
  {
    number: 8,
    key: "operations",
    path: "/reports/operations",
    titleKey: "operations",
    auth: "authenticated",
  },
  {
    number: 9,
    key: "tripRecords",
    path: "/trip-records",
    titleKey: "tripRecords",
    auth: "authenticated",
  },
  {
    number: 10,
    key: "tripRecordDetail",
    path: "/trip-records/[recordId]",
    titleKey: "tripRecordDetail",
    auth: "authenticated",
  },
  {
    number: 11,
    key: "tripExports",
    path: "/trip-records/exports",
    titleKey: "tripExports",
    auth: "authenticated",
  },
];

export const REDIRECT_URI_BOUNCE_CHECKS = [
  ...AUTHENTICATED_PATHS.map(
    (entry) => `matrix:redirect-uri-bounce:${entry.key}`,
  ),
  "matrix:redirect-uri-bounce:tripRecordDetail",
];

const ROUTE_STATE_NAMES = ["normal", "empty", "error", "permission"];
const ROUTE_STATE_ALLOWED_STATUSES = [
  "verified",
  "not-applicable",
  "pending",
  "fail",
  "unobserved",
];
const ROUTE_STATE_RECEIPT_LABEL_PATTERN = /(^|:)matrix:route-state:/;
const SAFE_REASON_PATTERN = /^[a-zA-Z0-9-]{1,100}$/;

function sanitizeSafeReason(reason, fallback) {
  return typeof reason === "string" && SAFE_REASON_PATTERN.test(reason)
    ? reason
    : fallback;
}

function isReceiptLabel(label, currentReceiptLabel) {
  return (
    typeof label !== "string" ||
    label.length === 0 ||
    (Boolean(currentReceiptLabel) && label === currentReceiptLabel) ||
    ROUTE_STATE_RECEIPT_LABEL_PATTERN.test(label)
  );
}

function isReceiptEntry(entry) {
  return (
    Boolean(entry) &&
    typeof entry === "object" &&
    ("routeStates" in entry || "receiptStatus" in entry)
  );
}

function lookupRecordedCheck(sourceResults, label) {
  if (sourceResults == null) return null;
  if (typeof sourceResults.getCheck === "function") {
    return sourceResults.getCheck(label);
  }
  if (sourceResults instanceof Map) {
    return sourceResults.get(label) ?? null;
  }
  if (Array.isArray(sourceResults)) {
    const matches = sourceResults.filter((entry) => entry?.check === label);
    if (matches.length === 0) return null;
    const reversed = [...matches].reverse();
    return (
      reversed.find((entry) => entry.status === "fail") ??
      reversed.find((entry) => entry.status === "pending") ??
      reversed[0]
    );
  }
  if (
    typeof sourceResults === "object" &&
    Object.prototype.hasOwnProperty.call(sourceResults, label)
  ) {
    return sourceResults[label] ?? null;
  }
  return null;
}

// Binds single or multiple coveredBy references to actual same-run recorder
// outcomes. A referenced state/subcase is "verified" ONLY when every
// independent source check ran in this run and ended with status="pass".
// Fails take precedence over missing/unobserved, which take precedence over
// pending; route-state receipts themselves are never valid verification sources.
export function resolveCoveredBy(sourceResults, coveredBy, options = {}) {
  const { currentReceiptLabel } = options;
  const refs = Array.isArray(coveredBy)
    ? coveredBy
    : typeof coveredBy === "string" && coveredBy.length > 0
      ? [coveredBy]
      : [];
  if (refs.length === 0) {
    return {
      status: "unobserved",
      reason: "covered-by-source-missing",
      sourceChecks: [],
    };
  }
  const sourceChecks = [];
  for (const ref of refs) {
    if (isReceiptLabel(ref, currentReceiptLabel)) {
      sourceChecks.push({
        check: typeof ref === "string" ? ref : "",
        status: "fail",
        reason: "receipt-cannot-reference-receipt-as-source",
      });
      continue;
    }
    const entry = lookupRecordedCheck(sourceResults, ref);
    if (!entry) {
      sourceChecks.push({
        check: ref,
        status: "not-executed",
        reason:
          sourceResults == null
            ? "source-results-unavailable"
            : "source-check-not-executed",
      });
      continue;
    }
    if (isReceiptEntry(entry)) {
      sourceChecks.push({
        check: ref,
        status: "fail",
        reason: "receipt-cannot-reference-receipt-as-source",
      });
      continue;
    }
    if (entry.status === "pass") {
      sourceChecks.push({ check: ref, status: "pass" });
    } else if (entry.status === "fail") {
      sourceChecks.push({
        check: ref,
        status: "fail",
        reason: sanitizeSafeReason(entry.reason, "source-check-failed"),
      });
    } else if (entry.status === "pending") {
      sourceChecks.push({
        check: ref,
        status: "pending",
        reason: sanitizeSafeReason(entry.reason, "source-check-pending"),
      });
    } else {
      sourceChecks.push({
        check: ref,
        status: "fail",
        reason: "source-check-invalid-status",
      });
    }
  }
  const failed = sourceChecks.filter((item) => item.status === "fail");
  if (failed.length > 0) {
    const receiptSourceRejected = failed.some(
      (item) => item.reason === "receipt-cannot-reference-receipt-as-source",
    );
    return {
      status: "fail",
      reason: receiptSourceRejected
        ? "receipt-cannot-reference-receipt-as-source"
        : "source-check-failed",
      sourceChecks,
    };
  }
  const unobserved = sourceChecks.filter(
    (item) => item.status === "not-executed",
  );
  if (unobserved.length > 0) {
    return {
      status: "unobserved",
      reason:
        sourceResults == null
          ? "source-results-unavailable"
          : "source-check-not-executed",
      sourceChecks,
    };
  }
  const pending = sourceChecks.filter((item) => item.status === "pending");
  if (pending.length > 0) {
    return {
      status: "pending",
      reason: "source-check-pending",
      sourceChecks,
    };
  }
  return { status: "verified", sourceChecks };
}

const AUDIT_UNAVAILABLE_503_PENDING = {
  subcase: "audit-unavailable-503",
  status: "pending",
  reason: "cannot-disable-shared-audit-storage-on-live-dev",
  missingCondition:
    "isolated-audit-sink-outage-injection-without-mutating-shared-dev",
  sourceRef: "apps/agency-portal-web/lib/format.ts:226-228",
};

// A suspended or expired account never reaches the 403 in
// agency-portal.service.ts: the API re-checks the account on every request and
// answers 401 first, and the portal then returns to the login page.
const INACTIVE_ACCESS_REDIRECT_PENDING = {
  subcase: "inactive-access-401-login-redirect",
  status: "pending",
  reason: "authorized-active-fixtures-cannot-become-inactive-on-shared-dev",
  missingCondition:
    "isolated-inactive-or-expired-membership-run-showing-401-and-login-redirect",
  sourceRef:
    "apps/api/src/common/auth/jwt-auth.service.ts:1396-1492; apps/agency-portal-web/lib/session.server.ts:39-41",
};

// §3.2 per-path plan for all 11 routes, grounded in the real product pages and
// API validators. Every "not-applicable" cites the product file that lacks the
// branch; every "pending" cites the concrete missing data, reachability or
// permission condition. No route uses a blanket coverageGaps array.
export const ROUTE_STATE_PLAN = {
  login: {
    kind: "public",
    emptyNotApplicable: {
      reason: "login-page-renders-no-data-table-or-list",
      sourceRef: "apps/agency-portal-web/app/login/page.tsx",
    },
    errorPending: {
      reason: "real-oauth-error-callback-requires-google-oidc-round-trip",
      missingCondition: "real-google-oidc-account-or-external-sim-manual-3-7",
      disallowedSubstitute: "direct-error-query-url-rendering",
      trackedBy: "matrix:real-oauth-invite-smtp-round-trip",
      sourceRef: "apps/agency-portal-web/app/login/page.tsx:12-26,58-62",
    },
  },
  invite: {
    kind: "public",
    normalPending: {
      reason: "real-invite-acceptance-requires-deliverable-mailbox-and-oidc",
      missingCondition:
        "platform-issued-valid-invite-token-smtp-mailbox-and-oidc-manual-3-7",
      placeholderHrefCoveredBy: "matrix:invite-token-preserved-across-locale",
      trackedBy: "matrix:real-oauth-invite-smtp-round-trip",
      sourceRef: "apps/agency-portal-web/app/invite/page.tsx:38-67",
    },
    emptyNotApplicable: {
      reason: "invite-page-renders-no-data-table-or-list",
      sourceRef: "apps/agency-portal-web/app/invite/page.tsx",
    },
    permissionNotApplicable: {
      reason: "invite-page-is-public-with-no-session-or-403-branch",
      sourceRef: "apps/agency-portal-web/app/invite/page.tsx",
    },
  },
  home: {
    kind: "home",
    emptyNotApplicable: {
      reason: "home-page-renders-no-data-table-or-list",
      sourceRef: "apps/agency-portal-web/app/page.tsx",
    },
    errorPending: {
      reason:
        "home-page-has-no-error-notice-only-session-verification-redirect",
      missingCondition:
        "expired-or-revoked-session-token-without-forging-cookies",
      sourceRef: "apps/agency-portal-web/app/page.tsx:62-65",
    },
  },
  drivers: {
    kind: "table",
    apiPath: "qualifications/drivers",
    // windowDays=0 + status=expiring means "expiry date is between now and
    // now+0 days", i.e. expiring at this exact millisecond. If live data is
    // still non-empty, routeEmptyState reports pending with observedTotal.
    emptyQuery: { windowDays: "0", status: "expiring" },
    errorQuery: { windowDays: "9999" },
    deterministicEmpty: false,
  },
  vehicles: {
    kind: "table",
    apiPath: "qualifications/vehicles",
    emptyQuery: { windowDays: "0", status: "expiring" },
    errorQuery: { windowDays: "9999" },
    deterministicEmpty: false,
  },
  complaints: {
    kind: "table",
    apiPath: "reports/complaint-monthly-statistics",
    // A future calendar month cannot yet have any recorded complaints.
    emptyQuery: { periodMonthFrom: "2099-01", periodMonthTo: "2099-01" },
    errorQuery: { periodMonthFrom: "2099-13" },
    deterministicEmpty: true,
  },
  dailyDispatch: {
    kind: "table",
    apiPath: "reports/daily-dispatch-records",
    emptyQuery: { serviceDateFrom: "2099-01-01", serviceDateTo: "2099-01-01" },
    errorQuery: { serviceDateFrom: "2099-01-05", serviceDateTo: "2099-01-01" },
    deterministicEmpty: true,
  },
  operations: {
    kind: "table",
    apiPath: "reports/operations-summary",
    emptyQuery: { periodMonthFrom: "2099-01", periodMonthTo: "2099-01" },
    deterministicEmpty: true,
    // Both cards share one fetch (sameBatchMonthly is derived from
    // summary.data), so an empty result shows the empty copy twice.
    emptyLocatorCount: 2,
    // Dual-card 400 invalid/window rejections are already exercised per
    // role/locale by shared-dev-locale.mjs rejection(); referenced, not duped.
    errorCoveredBy: "existing rejection() invalid/window 400 checks",
  },
  tripRecords: {
    kind: "table",
    apiPath: "trip-records",
    emptyQuery: { recordId: MISSING_RECORD_ID },
    errorQuery: { month: "2099-13" },
    deterministicEmpty: true,
  },
  tripRecordDetail: {
    kind: "detail",
    emptyNotApplicable: {
      reason:
        "detail-page-renders-single-record-card-missing-id-uses-404-error-notice",
      sourceRef:
        "apps/agency-portal-web/app/trip-records/[recordId]/page.tsx:39-169",
    },
    missingRecordId: MISSING_RECORD_ID,
  },
  tripExports: {
    kind: "exports",
    missingRecordId: MISSING_RECORD_ID,
    invalidMonthQuery: { month: "2099-13" },
  },
};

function assertVerifiedCoveredByProven(item, errorCode) {
  if (item?.coveredBy === undefined) return;
  const refs = Array.isArray(item.coveredBy)
    ? item.coveredBy
    : typeof item.coveredBy === "string"
      ? [item.coveredBy]
      : [];
  check(refs.length > 0 && Array.isArray(item.sourceChecks), errorCode);
  for (const ref of refs) {
    check(!isReceiptLabel(ref), errorCode);
    const matched = item.sourceChecks.find(
      (source) => source?.check === ref && source?.status === "pass",
    );
    check(Boolean(matched), errorCode);
  }
}

function collectPendingConditions(routeStates) {
  const details = [];
  for (const stateName of ROUTE_STATE_NAMES) {
    const state = routeStates[stateName];
    if (!state) continue;
    if (state.status === "pending") {
      details.push({
        state: stateName,
        reason: state.reason ?? "state-pending",
        ...(state.missingCondition
          ? { missingCondition: state.missingCondition }
          : {}),
      });
    }
    if (Array.isArray(state.pendingSubcases)) {
      for (const sub of state.pendingSubcases) {
        if (sub?.status === "pending") {
          details.push({
            state: stateName,
            subcase: sub.subcase,
            reason: sub.reason,
            ...(sub.missingCondition
              ? { missingCondition: sub.missingCondition }
              : {}),
          });
        }
      }
    }
  }
  return details;
}

function collectIssueConditions(routeStates, targetStatus, subcaseField) {
  const details = [];
  for (const stateName of ROUTE_STATE_NAMES) {
    const state = routeStates[stateName];
    if (!state) continue;
    if (state.status === targetStatus) {
      details.push({
        state: stateName,
        reason:
          state.reason ??
          (targetStatus === "fail"
            ? "source-check-failed"
            : "source-check-not-executed"),
        ...(Array.isArray(state.sourceChecks)
          ? { sourceChecks: state.sourceChecks }
          : {}),
      });
    }
    if (Array.isArray(state[subcaseField])) {
      for (const sub of state[subcaseField]) {
        if (sub?.status === targetStatus) {
          details.push({
            state: stateName,
            subcase: sub.subcase,
            reason:
              sub.reason ??
              (targetStatus === "fail"
                ? "source-check-failed"
                : "source-check-not-executed"),
            ...(Array.isArray(sub.sourceChecks)
              ? { sourceChecks: sub.sourceChecks }
              : {}),
          });
        }
      }
    }
  }
  return details;
}

// Normalizes a route × locale × role §3.2 receipt for shared-dev-trip-record.mjs's
// record() helper. Because record() sets top-level `status` to "fail" for
// status="fail", "pending" for status="pending", and "pass" otherwise, any
// receipt containing a failed or unobserved coveredBy source MUST emit
// top-level status="fail", and any receipt containing a pending state or
// pending subcase (without fail/unobserved) MUST emit top-level status="pending"
// so mixed or failed results are never masked as "pass".
export function buildRouteStateReceipt({
  routeKey,
  path,
  locale,
  role,
  routeStates,
}) {
  const stateStatuses = {};
  const verifiedStates = [];
  const notApplicableStates = [];
  const pendingStates = [];
  const failedStates = [];
  const unobservedStates = [];
  for (const stateName of ROUTE_STATE_NAMES) {
    const state = routeStates[stateName];
    check(
      Boolean(state) && ROUTE_STATE_ALLOWED_STATUSES.includes(state.status),
      `invalid-route-state-${stateName}`,
    );
    if (state.status === "verified") {
      assertVerifiedCoveredByProven(
        state,
        `unverified-covered-by-${stateName}`,
      );
    }
    if (Array.isArray(state.verifiedSubcases)) {
      for (const sub of state.verifiedSubcases) {
        check(
          sub?.status === "verified",
          `unverified-subcase-covered-by-${stateName}`,
        );
        assertVerifiedCoveredByProven(
          sub,
          `unverified-subcase-covered-by-${stateName}`,
        );
      }
    }
    stateStatuses[stateName] = state.status;
    if (state.status === "verified") verifiedStates.push(stateName);
    else if (state.status === "not-applicable")
      notApplicableStates.push(stateName);
    else if (state.status === "fail") failedStates.push(stateName);
    else if (state.status === "unobserved") unobservedStates.push(stateName);
    else pendingStates.push(stateName);
  }
  const pendingConditions = collectPendingConditions(routeStates);
  const failedConditions = collectIssueConditions(
    routeStates,
    "fail",
    "failedSubcases",
  );
  const unobservedConditions = collectIssueConditions(
    routeStates,
    "unobserved",
    "unobservedSubcases",
  );
  const hasFailed = failedStates.length > 0 || failedConditions.length > 0;
  const hasUnobserved =
    unobservedStates.length > 0 || unobservedConditions.length > 0;
  const hasPending = pendingStates.length > 0 || pendingConditions.length > 0;
  const receiptStatus = hasFailed
    ? verifiedStates.length > 0 ||
      notApplicableStates.length > 0 ||
      pendingStates.length > 0 ||
      unobservedStates.length > 0
      ? "mixed-fail"
      : "failed"
    : hasUnobserved
      ? verifiedStates.length > 0 ||
        notApplicableStates.length > 0 ||
        pendingStates.length > 0
        ? "mixed-unobserved"
        : "unobserved"
      : hasPending
        ? verifiedStates.length > 0 || notApplicableStates.length > 0
          ? "mixed-pending"
          : "pending"
        : notApplicableStates.length > 0
          ? verifiedStates.length > 0
            ? "verified-with-not-applicable"
            : "not-applicable"
          : "verified";
  return {
    routeKey,
    path,
    locale,
    role,
    status:
      hasFailed || hasUnobserved ? "fail" : hasPending ? "pending" : "verified",
    receiptStatus,
    stateStatuses,
    verifiedStates,
    notApplicableStates,
    pendingStates,
    failedStates,
    unobservedStates,
    ...(pendingConditions.length > 0 ? { pendingConditions } : {}),
    ...(failedConditions.length > 0 ? { failedConditions } : {}),
    ...(unobservedConditions.length > 0 ? { unobservedConditions } : {}),
    routeStates,
  };
}

export const ROUTE_STATE_ROLES = ["viewer", "exporter"];
export const ROUTE_STATE_LOCALES = ["zh", "en"];

// §3.2 full denominator: 2 public paths × 2 locales (anonymous) + 9
// authenticated paths × 2 roles × 2 locales = 40 expected route-state
// receipts, derived from ALL_MATRIX_PATHS itself so a future change to the
// manual's path catalog changes this denominator too instead of drifting.
export const EXPECTED_ROUTE_STATE_RECEIPTS = ALL_MATRIX_PATHS.flatMap(
  (entry) =>
    entry.auth === "public"
      ? ROUTE_STATE_LOCALES.map((locale) => ({
          label: `anonymous:matrix:route-state:${entry.key}:${locale}`,
          routeKey: entry.key,
          path: entry.path,
          role: "anonymous",
          locale,
        }))
      : ROUTE_STATE_ROLES.flatMap((role) =>
          ROUTE_STATE_LOCALES.map((locale) => ({
            label: `${role}:matrix:route-state:${entry.key}:${locale}`,
            routeKey: entry.key,
            path: entry.path,
            role,
            locale,
          })),
        ),
);

function extractAllChecks(sourceResults) {
  if (sourceResults == null) return [];
  if (typeof sourceResults.getChecks === "function")
    return sourceResults.getChecks();
  if (Array.isArray(sourceResults)) return sourceResults;
  return [];
}

// §3.2 full-set completeness gate. Every other route-state helper above only
// shapes and binds ONE receipt; nothing previously checked that the same run
// actually produced every expected route × role × locale receipt exactly
// once, correctly tagged. A dropped receipt masked by an unrelated duplicate
// keeps the raw total at 40, so this checks each expected label's count and
// tagged fields individually instead of trusting the aggregate total alone.
// This is a denominator check only: it never changes an individual receipt's
// own fail/pending/not-applicable status, so legitimate pending/fail/
// not-applicable receipts still count as present once correctly tagged.
export function verifyRouteStateReceiptSet(sourceResults) {
  const allChecks = extractAllChecks(sourceResults);
  const routeStateChecks = allChecks.filter(
    (entry) =>
      entry &&
      typeof entry.check === "string" &&
      ROUTE_STATE_RECEIPT_LABEL_PATTERN.test(entry.check),
  );
  const byLabel = new Map();
  for (const entry of routeStateChecks) {
    const bucket = byLabel.get(entry.check) ?? [];
    bucket.push(entry);
    byLabel.set(entry.check, bucket);
  }
  const missingLabels = [];
  const duplicateLabels = [];
  const malformedReceipts = [];
  const mismatchedFields = [];
  for (const expected of EXPECTED_ROUTE_STATE_RECEIPTS) {
    const matches = byLabel.get(expected.label) ?? [];
    if (matches.length === 0) {
      missingLabels.push(expected.label);
      continue;
    }
    if (matches.length > 1) {
      duplicateLabels.push({ label: expected.label, count: matches.length });
    }
    for (const entry of matches) {
      const hasReceiptShape =
        entry.path !== undefined &&
        entry.role !== undefined &&
        entry.locale !== undefined &&
        entry.routeKey !== undefined;
      if (!hasReceiptShape) {
        malformedReceipts.push({
          label: expected.label,
          reason: sanitizeSafeReason(
            entry.reason,
            "receipt-missing-required-fields",
          ),
        });
        continue;
      }
      if (
        entry.path !== expected.path ||
        entry.role !== expected.role ||
        entry.locale !== expected.locale ||
        entry.routeKey !== expected.routeKey
      ) {
        mismatchedFields.push({
          label: expected.label,
          expected: {
            path: expected.path,
            role: expected.role,
            locale: expected.locale,
            routeKey: expected.routeKey,
          },
          actual: {
            path: entry.path,
            role: entry.role,
            locale: entry.locale,
            routeKey: entry.routeKey,
          },
        });
      }
    }
  }
  const expectedLabelSet = new Set(
    EXPECTED_ROUTE_STATE_RECEIPTS.map((entry) => entry.label),
  );
  const unexpectedLabels = [...byLabel.keys()].filter(
    (label) => !expectedLabelSet.has(label),
  );
  const ok =
    missingLabels.length === 0 &&
    duplicateLabels.length === 0 &&
    malformedReceipts.length === 0 &&
    mismatchedFields.length === 0 &&
    unexpectedLabels.length === 0;
  return {
    status: ok ? "verified" : "fail",
    ...(ok ? {} : { reason: "route-state-receipt-set-incomplete" }),
    expectedCount: EXPECTED_ROUTE_STATE_RECEIPTS.length,
    actualDistinctLabelCount: byLabel.size,
    actualReceiptCount: routeStateChecks.length,
    missingLabels,
    duplicateLabels,
    malformedReceipts,
    mismatchedFields,
    unexpectedLabels,
  };
}

// #3-#11 "normal" applicable state: the page loads under the bound session and
// the bilingual heading renders for the given locale (reuses shared-dev-locale.mjs
// language(), which already asserts <html lang> and route/query preservation).
// Empty/error/permission states are audited separately by the structured
// route-state receipts below so confirmed headings/layout stay independent pass
// checks without blanket coverageGaps.
export async function pathApplicable(page, cfg, entry, locale, expectImpl) {
  await visit(page, entry.path, cfg);
  await language(page, locale, MATRIX_COPY[locale][entry.titleKey], expectImpl);
  return {
    path: entry.path,
    locale,
    routeState: "normal",
    stateStatus: "verified",
  };
}

// §3.2 #1 + §3.4 item 3: /login?redirect_uri=... must preserve the exact
// redirect_uri on the Google login CTA href across en/zh language switches.
export async function loginRedirectUriPreservedAcrossLocale(
  page,
  cfg,
  expectImpl,
) {
  const redirectUri = "/trip-records?month=2026-09";
  const encoded = encodeURIComponent(redirectUri);
  await visit(page, `/login?redirect_uri=${encoded}`, cfg);
  for (const locale of ["en", "zh"]) {
    await language(page, locale, MATRIX_COPY[locale].loginTitle, expectImpl);
    const href = await page
      .getByRole("link", { name: MATRIX_COPY[locale].loginCta, exact: true })
      .getAttribute("href");
    check(
      href === `/api/auth/agency/login?redirect_uri=${encoded}`,
      "login-redirect-uri-not-preserved-across-locale",
    );
  }
  return {
    path: "/login",
    redirectUri,
    ctaHrefPreservedAcrossLocale: true,
    loginAttempted: false,
    status: "verified",
  };
}

// §3.2 structured receipt for the 2 public entries (#1 /login and #2 /invite).
// Binds every coveredBy reference to the same-run recorder outcomes and keeps
// real OAuth/invite/SMTP requirements explicitly pending per manual §3.7.
export function publicRouteStateReceipt(routeKey, locale, sourceResults) {
  if (routeKey === "login") {
    const plan = ROUTE_STATE_PLAN.login;
    const receiptLabel = `anonymous:matrix:route-state:login:${locale}`;
    const normalCoveredBy = [
      `anonymous:/login:${locale}`,
      "matrix:login-redirect-uri-preserved-across-locale",
    ];
    const normalResolved = resolveCoveredBy(sourceResults, normalCoveredBy, {
      currentReceiptLabel: receiptLabel,
    });
    const permissionCoveredBy = [
      ...REDIRECT_URI_BOUNCE_CHECKS,
      "matrix:login-redirect-uri-preserved-across-locale",
    ];
    const permissionResolved = resolveCoveredBy(
      sourceResults,
      permissionCoveredBy,
      { currentReceiptLabel: receiptLabel },
    );
    return buildRouteStateReceipt({
      routeKey: "login",
      path: "/login",
      locale,
      role: "anonymous",
      routeStates: {
        normal: {
          path: "/login",
          locale,
          routeState: "normal",
          status: normalResolved.status,
          coveredBy: normalCoveredBy,
          sourceChecks: normalResolved.sourceChecks,
          ...(normalResolved.reason ? { reason: normalResolved.reason } : {}),
          note: "Real Google OIDC sign-in round-trip stays tracked separately under matrix:real-oauth-invite-smtp-round-trip.",
        },
        empty: {
          path: "/login",
          locale,
          routeState: "empty",
          status: "not-applicable",
          ...plan.emptyNotApplicable,
        },
        error: {
          path: "/login",
          locale,
          routeState: "error",
          status: "pending",
          ...plan.errorPending,
        },
        permission: {
          path: "/login",
          locale,
          routeState: "permission",
          status: permissionResolved.status,
          coveredBy: permissionCoveredBy,
          sourceChecks: permissionResolved.sourceChecks,
          ...(permissionResolved.reason
            ? { reason: permissionResolved.reason }
            : {}),
        },
      },
    });
  }
  if (routeKey === "invite") {
    const plan = ROUTE_STATE_PLAN.invite;
    const receiptLabel = `anonymous:matrix:route-state:invite:${locale}`;
    const errorCoveredBy = `anonymous:/invite:${locale}`;
    const errorResolved = resolveCoveredBy(sourceResults, errorCoveredBy, {
      currentReceiptLabel: receiptLabel,
    });
    return buildRouteStateReceipt({
      routeKey: "invite",
      path: "/invite",
      locale,
      role: "anonymous",
      routeStates: {
        normal: {
          path: "/invite",
          locale,
          routeState: "normal",
          status: "pending",
          ...plan.normalPending,
        },
        empty: {
          path: "/invite",
          locale,
          routeState: "empty",
          status: "not-applicable",
          ...plan.emptyNotApplicable,
        },
        error: {
          path: "/invite",
          locale,
          routeState: "error",
          status: errorResolved.status,
          coveredBy: errorCoveredBy,
          missingTokenAlertVerified: errorResolved.status === "verified",
          doesNotSatisfyRealInviteAcceptance: true,
          sourceRef: "apps/agency-portal-web/app/invite/page.tsx:68-70",
          sourceChecks: errorResolved.sourceChecks,
          ...(errorResolved.reason ? { reason: errorResolved.reason } : {}),
        },
        permission: {
          path: "/invite",
          locale,
          routeState: "permission",
          status: "not-applicable",
          ...plan.permissionNotApplicable,
        },
      },
    });
  }
  throw new Error(`unknown-public-route-${routeKey}`);
}

function routeStateItemCount(data) {
  if (!data) return null;
  if (Array.isArray(data.items)) return data.items.length;
  return null;
}

// Real "empty" applicable state for a DataTable-backed route (or not-applicable
// for home): read the live total for a filter chosen to return zero rows, then
// (only when this run's fixture actually came back empty) load the real UI and
// assert the real DataTable empty copy. A non-zero result is reported pending
// with the observed total, never silently treated as a pass.
export async function routeEmptyState(page, cfg, entry, locale, expectImpl) {
  const plan = ROUTE_STATE_PLAN[entry.key];
  if (plan?.emptyNotApplicable) {
    return {
      path: entry.path,
      locale,
      routeState: "empty",
      status: "not-applicable",
      ...plan.emptyNotApplicable,
    };
  }
  const expect = expectImpl ?? (await import("@playwright/test")).expect;
  const query = new URLSearchParams(plan.emptyQuery);
  const probeData = await api(page, `${plan.apiPath}?${query}`);
  const itemCount = routeStateItemCount(probeData);
  const total =
    typeof probeData?.total === "number" ? probeData.total : itemCount;
  if (total !== 0) {
    return {
      path: entry.path,
      locale,
      routeState: "empty",
      status: "pending",
      reason: "chosen-zero-match-filter-not-empty-this-run",
      missingCondition: "zero-matching-rows-for-approved-filter",
      observedTotal: total,
      query: plan.emptyQuery,
    };
  }
  await visit(page, `${entry.path}?${query}`, cfg);
  await language(page, locale, MATRIX_COPY[locale][entry.titleKey], expect);
  const expectedCount = plan.emptyLocatorCount ?? 1;
  const emptyLocator = page
    .locator("main")
    .getByText(MATRIX_COPY[locale].empty, { exact: true });
  await expect(emptyLocator).toHaveCount(expectedCount);
  return {
    path: entry.path,
    locale,
    routeState: "empty",
    status: "verified",
    observedTotal: 0,
    emptyText: MATRIX_COPY[locale].empty,
    emptyCount: expectedCount,
    query: plan.emptyQuery,
  };
}

// Real "error" applicable state: a genuine AGENCY_QUERY_INVALID 400 verified
// against both the real API envelope and the localized ErrorNotice alert
// (never mocked). Home has no ErrorNotice (pending session-failure redirect);
// operations references its existing dual-card 400 rejection() checks.
export async function routeErrorState(
  page,
  cfg,
  entry,
  locale,
  expectImpl,
  role,
  sourceResults,
) {
  const plan = ROUTE_STATE_PLAN[entry.key];
  if (plan?.errorPending) {
    return {
      path: entry.path,
      locale,
      routeState: "error",
      status: "pending",
      ...plan.errorPending,
    };
  }
  if (plan?.errorCoveredBy) {
    const coveredBy = role
      ? [`${role}:invalid:${locale}`, `${role}:window:${locale}`]
      : [];
    const resolved = resolveCoveredBy(sourceResults, coveredBy, {
      currentReceiptLabel: role
        ? `${role}:matrix:route-state:${entry.key}:${locale}`
        : undefined,
    });
    return {
      path: entry.path,
      locale,
      routeState: "error",
      status: resolved.status,
      coveredBy,
      dualCardAlertsVerified: resolved.status === "verified",
      sourceChecks: resolved.sourceChecks,
      ...(resolved.reason ? { reason: resolved.reason } : {}),
      pendingSubcases: [AUDIT_UNAVAILABLE_503_PENDING],
    };
  }
  const expect = expectImpl ?? (await import("@playwright/test")).expect;
  const query = new URLSearchParams(plan.errorQuery);
  const response = await page.request.get(
    `${cfg.origin}/api/agency/${plan.apiPath}?${query}`,
    { headers: cloudHeaders() },
  );
  const envelope = await body(response, 400);
  check(
    envelope.error?.code === "AGENCY_QUERY_INVALID",
    "route-error-query-invalid-code",
  );
  await visit(page, `${entry.path}?${query}`, cfg);
  await language(page, locale, MATRIX_COPY[locale][entry.titleKey], expect);
  await expect(pageAlerts(page)).toHaveText(MATRIX_COPY[locale].queryInvalid);
  return {
    path: entry.path,
    locale,
    routeState: "error",
    status: "verified",
    apiStatus: 400,
    errorCode: "AGENCY_QUERY_INVALID",
    visibleText: MATRIX_COPY[locale].queryInvalid,
    query: plan.errorQuery,
    pendingSubcases: [AUDIT_UNAVAILABLE_503_PENDING],
  };
}

function buildPermissionWithBounceSubcase({
  path,
  locale,
  bounceCheck,
  sourceResults,
  currentReceiptLabel,
}) {
  const resolved = resolveCoveredBy(sourceResults, bounceCheck, {
    currentReceiptLabel,
  });
  const subcase = {
    subcase: "unauthenticated-redirect-uri-bounce",
    status: resolved.status,
    coveredBy: bounceCheck,
    sourceChecks: resolved.sourceChecks,
    ...(resolved.reason ? { reason: resolved.reason } : {}),
  };
  if (resolved.status === "verified") {
    return {
      path,
      locale,
      routeState: "permission",
      status: "pending",
      reason: INACTIVE_ACCESS_REDIRECT_PENDING.reason,
      missingCondition: INACTIVE_ACCESS_REDIRECT_PENDING.missingCondition,
      verifiedSubcases: [subcase],
      pendingSubcases: [INACTIVE_ACCESS_REDIRECT_PENDING],
    };
  }
  if (resolved.status === "pending") {
    return {
      path,
      locale,
      routeState: "permission",
      status: "pending",
      reason: INACTIVE_ACCESS_REDIRECT_PENDING.reason,
      missingCondition: INACTIVE_ACCESS_REDIRECT_PENDING.missingCondition,
      verifiedSubcases: [],
      pendingSubcases: [subcase, INACTIVE_ACCESS_REDIRECT_PENDING],
    };
  }
  return {
    path,
    locale,
    routeState: "permission",
    status: resolved.status,
    reason: resolved.reason,
    missingCondition: INACTIVE_ACCESS_REDIRECT_PENDING.missingCondition,
    verifiedSubcases: [],
    ...(resolved.status === "fail"
      ? { failedSubcases: [subcase] }
      : { unobservedSubcases: [subcase] }),
    pendingSubcases: [INACTIVE_ACCESS_REDIRECT_PENDING],
    sourceChecks: resolved.sourceChecks,
  };
}

// Full §3.2 receipt for the 7 non-export AUTHENTICATED_PATHS entries (home +
// the 6 DataTable-backed routes). Names every normal/empty/error/permission
// state, binds every coveredBy reference to same-run recorder outcomes, and
// preserves top-level status="pending" (or "fail" when a referenced source
// failed/was not observed).
export async function pathRouteStateReceipt(
  page,
  cfg,
  entry,
  locale,
  expectImpl,
  role,
  sourceResults,
) {
  const receiptLabel = role
    ? `${role}:matrix:route-state:${entry.key}:${locale}`
    : `matrix:route-state:${entry.key}:${locale}`;
  const empty = await routeEmptyState(page, cfg, entry, locale, expectImpl);
  const error = await routeErrorState(
    page,
    cfg,
    entry,
    locale,
    expectImpl,
    role,
    sourceResults,
  );
  const normalCoveredBy = role
    ? `${role}:matrix:${entry.key}:${locale}`
    : `matrix:${entry.key}:${locale}`;
  const normalResolved = resolveCoveredBy(sourceResults, normalCoveredBy, {
    currentReceiptLabel: receiptLabel,
  });
  let permission;
  if (entry.key === "home") {
    const homeBounceCheck = "matrix:redirect-uri-bounce:home";
    const homePermResolved = resolveCoveredBy(sourceResults, homeBounceCheck, {
      currentReceiptLabel: receiptLabel,
    });
    permission = {
      path: entry.path,
      locale,
      routeState: "permission",
      status: homePermResolved.status,
      coveredBy: homeBounceCheck,
      no403BranchInProductCode: true,
      sourceRef: "apps/agency-portal-web/app/page.tsx:61",
      sourceChecks: homePermResolved.sourceChecks,
      ...(homePermResolved.reason ? { reason: homePermResolved.reason } : {}),
    };
  } else {
    permission = buildPermissionWithBounceSubcase({
      path: entry.path,
      locale,
      bounceCheck: `matrix:redirect-uri-bounce:${entry.key}`,
      sourceResults,
      currentReceiptLabel: receiptLabel,
    });
  }
  return buildRouteStateReceipt({
    routeKey: entry.key,
    path: entry.path,
    locale,
    role: role ?? "authenticated",
    routeStates: {
      normal: {
        path: entry.path,
        locale,
        routeState: "normal",
        status: normalResolved.status,
        coveredBy: normalCoveredBy,
        sourceChecks: normalResolved.sourceChecks,
        ...(normalResolved.reason ? { reason: normalResolved.reason } : {}),
      },
      empty,
      error,
      permission,
    },
  });
}

// §3.2 #10 /trip-records/[recordId] real 404 error state: a non-existent
// recordId returns 404 AGENCY_TRIP_RECORD_NOT_FOUND and renders ErrorNotice
// (en: raw API message; zh: localized queryFailed + code per lib/format.ts).
export async function tripRecordDetailErrorState(
  page,
  cfg,
  locale,
  expectImpl,
) {
  const expect = expectImpl ?? (await import("@playwright/test")).expect;
  const response = await page.request.get(
    `${cfg.origin}/api/agency/trip-records/${encodeURIComponent(MISSING_RECORD_ID)}`,
    { headers: cloudHeaders() },
  );
  const envelope = await body(response, 404);
  check(
    envelope.error?.code === "AGENCY_TRIP_RECORD_NOT_FOUND",
    "detail-error-not-found-code",
  );
  await visit(
    page,
    `/trip-records/${encodeURIComponent(MISSING_RECORD_ID)}`,
    cfg,
  );
  await language(page, locale, MATRIX_COPY[locale].tripRecordDetail, expect);
  await expect(pageAlerts(page)).toHaveText(MATRIX_COPY[locale].detailNotFound);
  return {
    path: "/trip-records/[recordId]",
    locale,
    routeState: "error",
    status: "verified",
    apiStatus: 404,
    errorCode: "AGENCY_TRIP_RECORD_NOT_FOUND",
    visibleText: MATRIX_COPY[locale].detailNotFound,
    missingRecordId: MISSING_RECORD_ID,
    pendingSubcases: [AUDIT_UNAVAILABLE_503_PENDING],
  };
}

// Full §3.2 #10 receipt for /trip-records/[recordId].
export async function tripRecordDetailRouteStateReceipt(
  page,
  cfg,
  role,
  locale,
  expectImpl,
  sourceResults,
) {
  const receiptLabel = `${role}:matrix:route-state:tripRecordDetail:${locale}`;
  const error = await tripRecordDetailErrorState(page, cfg, locale, expectImpl);
  const normalCoveredBy = `${role}:detail:${locale}`;
  const normalResolved = resolveCoveredBy(sourceResults, normalCoveredBy, {
    currentReceiptLabel: receiptLabel,
  });
  const permission = buildPermissionWithBounceSubcase({
    path: "/trip-records/[recordId]",
    locale,
    bounceCheck: "matrix:redirect-uri-bounce:tripRecordDetail",
    sourceResults,
    currentReceiptLabel: receiptLabel,
  });
  return buildRouteStateReceipt({
    routeKey: "tripRecordDetail",
    path: "/trip-records/[recordId]",
    locale,
    role,
    routeStates: {
      normal: {
        path: "/trip-records/[recordId]",
        locale,
        routeState: "normal",
        status: normalResolved.status,
        coveredBy: normalCoveredBy,
        sourceChecks: normalResolved.sourceChecks,
        ...(normalResolved.reason ? { reason: normalResolved.reason } : {}),
      },
      empty: {
        path: "/trip-records/[recordId]",
        locale,
        routeState: "empty",
        status: "not-applicable",
        ...ROUTE_STATE_PLAN.tripRecordDetail.emptyNotApplicable,
      },
      error,
      permission,
    },
  });
}

// §3.2 #11 tripExports "empty": no DataTable exists on this route, so the real
// zero state is the controlled-export preview's own real record count (0, not
// Not provided), forced to zero with a recordId that cannot exist. Only
// reachable by agency_exporter (see exportForbiddenForViewer for viewer).
export async function exportPreviewZero(page, cfg, locale, expectImpl) {
  const expect = expectImpl ?? (await import("@playwright/test")).expect;
  await visit(
    page,
    `/trip-records/exports?recordId=${encodeURIComponent(MISSING_RECORD_ID)}`,
    cfg,
  );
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
  const preview = await body(response, 201);
  check(preview.record_count === 0, "export-preview-zero-record");
  await expect(
    page
      .locator("main")
      .getByText(MATRIX_COPY[locale].previewCountZero, { exact: true }),
  ).toBeVisible();
  return {
    path: "/trip-records/exports",
    locale,
    routeState: "empty",
    status: "verified",
    recordId: MISSING_RECORD_ID,
    apiStatus: 201,
    previewCount: 0,
    visibleText: MATRIX_COPY[locale].previewCountZero,
  };
}

// §3.2 #11 tripExports "error": the preview endpoint reuses trip-records' own
// month/date validation (toExportScope -> toRecordQuery), so an invalid month
// is a real 400 AGENCY_QUERY_INVALID. trip-export-panel.tsx's fail() shows the
// same localized text as ErrorNotice, so each locale is checked against its own
// copy; the API's English message is a failure. Only reachable by
// agency_exporter.
export async function exportPreviewInvalidScope(page, cfg, locale, expectImpl) {
  const expect = expectImpl ?? (await import("@playwright/test")).expect;
  await visit(page, "/trip-records/exports?month=2099-13", cfg);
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
  const envelope = await body(response, 400);
  check(
    envelope.error?.code === "AGENCY_QUERY_INVALID",
    "export-preview-invalid-scope-code",
  );
  await expect(pageAlerts(page)).toHaveText(MATRIX_COPY[locale].queryInvalid);
  return {
    path: "/trip-records/exports",
    locale,
    routeState: "error",
    status: "verified",
    apiStatus: 400,
    errorCode: "AGENCY_QUERY_INVALID",
    visibleText: MATRIX_COPY[locale].queryInvalid,
  };
}

// §3.2 #11 tripExports "permission": agency_viewer can load the page itself
// (session-only), while every preview/create action is scope-gated with 403
// and renders the localized tripExports.error.forbidden403 alert.
export async function exportForbiddenForViewer(page, cfg, locale, expectImpl) {
  const expect = expectImpl ?? (await import("@playwright/test")).expect;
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
  await body(response, 403);
  await expect(pageAlerts(page)).toHaveText(
    MATRIX_COPY[locale].tripExportsForbidden,
  );
  return {
    path: "/trip-records/exports",
    locale,
    routeState: "permission",
    status: "verified",
    role: "viewer",
    httpStatus: 403,
    visibleText: MATRIX_COPY[locale].tripExportsForbidden,
    unauthenticatedCoveredBy: "matrix:redirect-uri-bounce:tripExports",
  };
}

// Full §3.2 #11 receipt for /trip-records/exports. "empty"/"error" are only
// reachable by agency_exporter (agency_viewer is always blocked by the 403
// export-scope guard before reaching either state, which is a product-code
// not-applicable condition, not an omission); "permission" binds to the
// independent viewer 403 check (never another route-state receipt) and the
// unauthenticated redirect-uri bounce check.
export async function tripExportsRouteStateReceipt(
  page,
  cfg,
  role,
  locale,
  expectImpl,
  sourceResults,
) {
  const receiptLabel = `${role}:matrix:route-state:tripExports:${locale}`;
  const normalCoveredBy = `${role}:matrix:tripExports:${locale}`;
  const normalResolved = resolveCoveredBy(sourceResults, normalCoveredBy, {
    currentReceiptLabel: receiptLabel,
  });
  const empty =
    role === "exporter"
      ? await exportPreviewZero(page, cfg, locale, expectImpl)
      : {
          path: "/trip-records/exports",
          locale,
          routeState: "empty",
          status: "not-applicable",
          reason:
            "agency_viewer-is-blocked-by-403-before-reaching-preview-success",
          sourceRef:
            "apps/api/src/modules/agency-access/agency-portal.controller.ts:59",
        };
  const error =
    role === "exporter"
      ? await exportPreviewInvalidScope(page, cfg, locale, expectImpl)
      : {
          path: "/trip-records/exports",
          locale,
          routeState: "error",
          status: "not-applicable",
          reason:
            "agency_viewer-is-blocked-by-403-before-reaching-preview-validation",
          sourceRef:
            "apps/api/src/modules/agency-access/agency-portal.controller.ts:59",
        };
  const bounceCheck = "matrix:redirect-uri-bounce:tripExports";
  const viewerForbiddenCheck = `viewer:matrix:tripExports-forbidden:${locale}`;
  let permission;
  if (role === "viewer") {
    const recordedForbidden = lookupRecordedCheck(
      sourceResults,
      viewerForbiddenCheck,
    );
    if (recordedForbidden) {
      const permCoveredBy = [bounceCheck, viewerForbiddenCheck];
      const permResolved = resolveCoveredBy(sourceResults, permCoveredBy, {
        currentReceiptLabel: receiptLabel,
      });
      const forbiddenPassed =
        recordedForbidden.status === "pass" &&
        !isReceiptEntry(recordedForbidden);
      permission = {
        path: "/trip-records/exports",
        locale,
        routeState: "permission",
        status: permResolved.status,
        role: "viewer",
        coveredBy: permCoveredBy,
        unauthenticatedCoveredBy: bounceCheck,
        ...(forbiddenPassed
          ? {
              httpStatus: 403,
              visibleText: MATRIX_COPY[locale].tripExportsForbidden,
            }
          : {}),
        sourceChecks: permResolved.sourceChecks,
        ...(permResolved.reason ? { reason: permResolved.reason } : {}),
      };
    } else {
      const direct = await exportForbiddenForViewer(
        page,
        cfg,
        locale,
        expectImpl,
      );
      const bounceResolved = resolveCoveredBy(sourceResults, bounceCheck, {
        currentReceiptLabel: receiptLabel,
      });
      permission = {
        ...direct,
        status: bounceResolved.status,
        coveredBy: bounceCheck,
        unauthenticatedCoveredBy: bounceCheck,
        viewer403Verified: true,
        sourceChecks: bounceResolved.sourceChecks,
        ...(bounceResolved.reason ? { reason: bounceResolved.reason } : {}),
      };
    }
  } else {
    const permCoveredBy = [bounceCheck, viewerForbiddenCheck];
    const permResolved = resolveCoveredBy(sourceResults, permCoveredBy, {
      currentReceiptLabel: receiptLabel,
    });
    permission = {
      path: "/trip-records/exports",
      locale,
      routeState: "permission",
      status: permResolved.status,
      role: "exporter-allowed",
      coveredBy: permCoveredBy,
      forbidden403CoveredBy: viewerForbiddenCheck,
      sourceChecks: permResolved.sourceChecks,
      ...(permResolved.reason ? { reason: permResolved.reason } : {}),
    };
  }
  return buildRouteStateReceipt({
    routeKey: "tripExports",
    path: "/trip-records/exports",
    locale,
    role,
    routeStates: {
      normal: {
        path: "/trip-records/exports",
        locale,
        routeState: "normal",
        status: normalResolved.status,
        coveredBy: normalCoveredBy,
        sourceChecks: normalResolved.sourceChecks,
        ...(normalResolved.reason ? { reason: normalResolved.reason } : {}),
      },
      empty,
      error,
      permission,
    },
  });
}

// Real Tab-order keyboard focus, not just a bounding-box: focus the element,
// Tab away and back, then read the actual post-focus DOM state. Mirrors the
// existing /login,/invite viewportAndFocus() check in shared-dev-locale.mjs.
async function focusedVisibleInBounds(page, locator) {
  await locator.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      focused: document.activeElement === element,
      outlineVisible:
        (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) ||
        (style.boxShadow && style.boxShadow !== "none"),
      inBounds: bounds.left >= 0 && bounds.right <= innerWidth + 1,
    };
  });
}

// §3.3 narrow viewport + keyboard focus: the page itself must not scroll
// horizontally, and the language switch (and, for authenticated shell pages,
// the logout button) must stay reachable by keyboard and visibly focused at
// the given width, not merely present somewhere in the DOM.
export async function narrowShellViewport(
  page,
  width,
  { requireLogout = false } = {},
) {
  await page.setViewportSize({ width, height: 900 });
  const noHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= innerWidth + 1,
  );
  check(noHorizontalOverflow, "page-horizontal-overflow-at-width");
  const switcher = page.getByRole("button", {
    name: /切換語言至|Switch language to/,
  });
  const switcherFocus = await focusedVisibleInBounds(page, switcher);
  check(
    switcherFocus.focused &&
      switcherFocus.outlineVisible &&
      switcherFocus.inBounds,
    "language-switch-not-visible-or-focusable-in-viewport",
  );
  const facts = { width, noHorizontalOverflow, languageSwitchVisible: true };
  if (requireLogout) {
    const logout = page.getByRole("button", { name: /^(登出|Sign out)$/ });
    const logoutFocus = await focusedVisibleInBounds(page, logout);
    const { focused, outlineVisible, inBounds } = logoutFocus;
    check(
      focused && outlineVisible && inBounds,
      `logout-focus-f${Number(Boolean(focused))}-o${Number(Boolean(outlineVisible))}-b${Number(Boolean(inBounds))}`,
    );
    facts.logoutVisible = true;
  }
  return facts;
}

// Keep receipt reasons short and finite. Native browser errors may include
// request details that the hosted receipt must not persist.
function narrowViewportFailureCode(error) {
  const reason = error instanceof Error ? error.message : "";
  if (reason === "page-horizontal-overflow-at-width") return "overflow";
  if (reason === "language-switch-not-visible-or-focusable-in-viewport")
    return "language-focus";
  if (/^logout-focus-f[01]-o[01]-b[01]$/.test(reason)) return reason;
  return "browser";
}

export async function authenticatedNarrowShellViewports(page) {
  const facts = {};
  const outcomes = [];
  // A failure at the first width must not hide the second observed width.
  for (const width of [360, 768]) {
    try {
      facts[`narrow${width}`] = await narrowShellViewport(page, width, {
        requireLogout: true,
      });
      outcomes.push(`${width}-ok`);
    } catch (error) {
      outcomes.push(`${width}-${narrowViewportFailureCode(error)}`);
    }
  }
  const receipt = `narrow-${outcomes.join("-")}`;
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
  } catch {
    throw new Error(`${receipt}-restore-failed`);
  }
  check(facts.narrow360 && facts.narrow768, receipt);
  return facts;
}

// §3.4 item 7: an illegal locale cookie value must fall back to zh, not 500.
// Exercised against the public /login entry so it needs no session.
export async function illegalLocaleCookieFallback(page, cfg, path) {
  await page
    .context()
    .addCookies([{ name: "drts-locale-v2", value: "fr", url: cfg.origin }]);
  const response = await page.goto(`${cfg.origin}${path}`, {
    waitUntil: "domcontentloaded",
  });
  check(response?.status() === 200, "illegal-locale-cookie-must-not-500");
  check(
    (await page.locator("html").getAttribute("lang")) === "zh-Hant",
    "illegal-locale-cookie-must-fall-back-to-zh",
  );
  return { path, cookieValue: "fr", fellBackTo: "zh-Hant", httpStatus: 200 };
}

// §3.4 item 6 (cross-tab half): the locale cookie is read by the server on
// every fresh load, so a second page/tab in the same context must render the
// same locale without repeating the LanguageSwitch click.
export async function crossTabLocalePersistence(page, cfg, path, locale) {
  const second = await page.context().newPage();
  try {
    await visit(second, path, cfg);
    const expectedLang = locale === "zh" ? "zh-Hant" : "en";
    check(
      (await second.locator("html").getAttribute("lang")) === expectedLang,
      "cross-tab-locale-not-persisted",
    );
    return { path, locale, crossTabPersisted: true };
  } finally {
    await second.close();
  }
}

// §3.4 item 6 (logout half): sign-out clears only the session cookie
// (components/logout-button.tsx); the separate drts-locale-v2 cookie must
// still select the same locale on the /login landing page. Uses "en", not
// "zh": zh is also the no-cookie/illegal-cookie fallback, so a zh assertion
// here could not tell "locale correctly persisted" apart from "the logout
// cleared the locale cookie too and it fell back to the default".
export async function postLogoutLocalePersistence(page, cfg, expectImpl) {
  await visit(page, "/", cfg);
  await language(page, "en", MATRIX_COPY.en.home, expectImpl);
  await Promise.all([
    page.waitForURL(`${cfg.origin}/login`),
    page.getByRole("button", { name: "Sign out", exact: true }).click(),
  ]);
  check(
    (await page.locator("html").getAttribute("lang")) === "en",
    "post-logout-locale-not-persisted",
  );
  // logout-button.tsx navigates to /login even if its own fetch call fails
  // (.catch(() => null)); re-probe a protected path to confirm the session
  // was actually invalidated server-side, not just that the UI moved on.
  const readback = await redirectUriBounce(page, cfg, "/");
  check(
    (await page.locator("html").getAttribute("lang")) === "en",
    "post-logout-protected-readback-locale-not-persisted",
  );
  return {
    localeBeforeLogout: "en",
    localeAfterLogout: "en",
    protectedPathRedirect: readback.redirectedTo,
    loggedOut: true,
  };
}

// §3.2 permission state for the 8 newly-covered paths: no session cookie must
// bounce to /login with redirect_uri set to the exact literal return path
// requireAgencyToken/loadAgencyData were called with (lib/session.server.ts);
// none of these pages forward their query string into redirect_uri.
export async function redirectUriBounce(page, cfg, path) {
  // A browser-followed 3xx bypasses context.route() for the follow-up hop
  // (Playwright/Chromium only ever reuses a route's own continue() header
  // override, never route.fetch()+fulfill()'s, for that continuation), so
  // page.goto() alone could not reach /login's second hop without either
  // dropping the Cloud Run auth header there or, via continue(), leaking it
  // to a different-origin Location. Resolve the 3xx explicitly first with a
  // raw, non-navigating request scoped to this exact origin, confirm the
  // Location stays same-origin and exactly the expected literal redirect_uri,
  // then navigate to that already-verified destination as its own fresh,
  // independently-intercepted top-level request.
  const probe = await page.request.get(`${cfg.origin}${path}`, {
    headers: cloudHeaders(),
    maxRedirects: 0,
  });
  check(
    probe.status() >= 300 && probe.status() < 400,
    "redirect-bounce-not-3xx",
  );
  const expected = `/login?redirect_uri=${encodeURIComponent(path)}`;
  const location = new URL(probe.headers()["location"] ?? "", cfg.origin);
  check(
    location.origin === cfg.origin,
    "redirect-bounce-cross-origin-location",
  );
  check(
    `${location.pathname}${location.search}` === expected,
    "redirect-bounce-uri-mismatch",
  );
  const response = await page.goto(
    `${location.origin}${location.pathname}${location.search}`,
    { waitUntil: "domcontentloaded" },
  );
  check(response?.status() === 200, "redirect-bounce-http-200");
  const current = new URL(page.url());
  check(current.origin === cfg.origin, "redirect-bounce-final-cross-origin");
  check(
    `${current.pathname}${current.search}` === expected,
    "redirect-bounce-final-uri-mismatch",
  );
  return { path, redirectedTo: expected, noSessionCookie: true };
}

// §3.4 item 4: the invite CTA href must keep carrying whatever token query
// value the page was opened with across a language switch. Uses a synthetic,
// non-functional token to test the DOM/href behaviour only; it never submits
// the CTA, so it does not attempt to complete an invitation or OIDC login
// (see §3.7, where a real invite/SMTP round trip is tracked separately).
export async function inviteTokenPreservedAcrossLocale(page, cfg, expectImpl) {
  const token = "matrix-harness-placeholder-token";
  await visit(page, `/invite?token=${token}`, cfg);
  for (const locale of ["en", "zh"]) {
    await language(page, locale, MATRIX_COPY[locale].inviteTitle, expectImpl);
    const href = await page
      .getByRole("link", { name: MATRIX_COPY[locale].inviteCta, exact: true })
      .getAttribute("href");
    check(
      href === `/api/auth/agency/login?token=${token}`,
      "invite-token-not-preserved-across-locale",
    );
  }
  return {
    token,
    syntheticPlaceholderToken: true,
    loginAttempted: false,
    status: "verified",
  };
}

// §3.4 item 8 (Pager, for the two paths newly covered here): only exercised
// when the live agency dataset actually has a second page. A single-page
// dataset means this specific requirement was not actually verified, so it
// is recorded as `status: "pending"` (the one value probe()'s record()
// treats specially, see shared-dev-trip-record.mjs) with the observed
// total/pageSize, not faked or silently folded into "pass".
export async function pagerQueryPreservation(
  page,
  cfg,
  { apiPath, uiPath, titleKey, locale, nextLocale, expectImpl },
) {
  const probeResult = await api(page, apiPath);
  check(
    Number.isSafeInteger(probeResult.total) &&
      Number.isSafeInteger(probeResult.page_size),
    "pager-preservation-needs-paginated-contract",
  );
  if (probeResult.total <= probeResult.page_size) {
    return {
      path: uiPath,
      status: "pending",
      subcaseStatus: "not-applicable",
      reason: "single-page-dataset",
      total: probeResult.total,
      pageSize: probeResult.page_size,
    };
  }
  await visit(page, uiPath, cfg);
  await language(page, locale, MATRIX_COPY[locale][titleKey], expectImpl);
  const next = page.getByRole("link", { name: /^(下一頁|Next)$/ });
  const href = await next.getAttribute("href");
  check(typeof href === "string" && href.length > 0, "pager-next-link-missing");
  const nextUrl = new URL(href, cfg.origin);
  check(
    nextUrl.searchParams.get("page") === "2",
    "pager-next-link-missing-page-2",
  );
  await Promise.all([
    page.waitForURL((url) => url.searchParams.get("page") === "2"),
    next.click(),
  ]);
  await language(
    page,
    nextLocale,
    MATRIX_COPY[nextLocale][titleKey],
    expectImpl,
  );
  check(
    new URL(page.url()).searchParams.get("page") === "2",
    "pager-page-lost-after-locale-switch",
  );
  return {
    path: uiPath,
    status: "verified",
    total: probeResult.total,
    pageSize: probeResult.page_size,
    page2QueryPreservedAcrossLocale: true,
  };
}
