import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { paginate } from "../../../apps/api/src/modules/agency-access/agency-projections";
import { errorMessage } from "../../../apps/agency-portal-web/lib/format";
import {
  t,
  type Locale,
} from "../../../apps/agency-portal-web/lib/translations";

// Mock only the external Playwright launcher (and expect helper for offline
// main() replay) so the real probe()/record()/save() from
// shared-dev-trip-record.mjs and main() from shared-dev-locale.mjs can be
// exercised offline with zero browser or socket usage.
const { launchMock, playwrightExpectMock } = vi.hoisted(() => ({
  launchMock: vi.fn(async () => ({
    close: async () => {},
  })),
  playwrightExpectMock: vi.fn((target: Record<string, unknown>) => ({
    toHaveAttribute: async (_attr: string, expected: string) => {
      const actual = (target.__attr as (() => string) | undefined)?.();
      if (actual !== expected) {
        throw new Error(`expected lang "${actual}" to equal "${expected}"`);
      }
    },
    toBeVisible: async () => {
      if (target.__matches !== undefined) {
        if (!target.__matches) {
          throw new Error("heading-not-visible-or-mismatched");
        }
        return;
      }
      const count = (target.__count as (() => number) | undefined)?.();
      if (!count) {
        throw new Error("text-node-not-visible");
      }
    },
    toHaveText: async (expected: string) => {
      const actual = (target.__text as (() => string | null) | undefined)?.();
      if (actual !== expected) {
        throw new Error(
          (target.__textErrorCode as string | undefined) ??
            `expected alert text "${actual}" to equal "${expected}"`,
        );
      }
    },
    toHaveCount: async (expected: number) => {
      const actual = (target.__count as (() => number) | undefined)?.();
      if (actual !== expected) {
        throw new Error(`expected count ${actual} to equal ${expected}`);
      }
    },
  })),
}));
vi.mock("@playwright/test", () => ({
  chromium: {
    launch: launchMock,
  },
  expect: playwrightExpectMock,
}));

// The hosted probes run as standalone JavaScript. Use typed dynamic imports at
// this boundary so the root TS project need not enable allowJs for E2E scripts.
const matrixProbePath =
  "../../e2e/agency-portal-business/shared-dev-locale-matrix.mjs";
const localeProbePath =
  "../../e2e/agency-portal-business/shared-dev-locale.mjs";
const tripRecordProbePath =
  "../../e2e/agency-portal-business/shared-dev-trip-record.mjs";
const accessAuditProbePath =
  "../../e2e/agency-portal-business/shared-dev-access-audit.mjs";

const TITLE_KEY_TO_TRANSLATION_KEY = {
  loginTitle: "login.title",
  home: "home.title",
  drivers: "qualifications.drivers.title",
  vehicles: "qualifications.vehicles.title",
  complaints: "reports.complaints.title",
  dailyDispatch: "reports.dailyDispatch.title",
  operations: "reports.operations.title",
  tripRecords: "tripRecords.title",
  tripRecordDetail: "tripRecordDetail.title",
  tripExports: "tripExports.title",
  inviteTitle: "invite.title",
} as const;
type MatrixTitleKey = keyof typeof TITLE_KEY_TO_TRANSLATION_KEY;

type PathEntry = { key: string; path: string; titleKey: MatrixTitleKey };
type AllMatrixPathEntry = PathEntry & {
  number: number;
  auth: "public" | "authenticated";
};
// Named keys so dot access (MATRIX_COPY.zh.drivers) stays `string` under
// noUncheckedIndexedAccess; the index signature only affects the dynamic
// MATRIX_COPY[locale][someVariable] lookup used in the data-integrity test.
interface MatrixCopyEntry extends Record<MatrixTitleKey, string> {
  lang: string;
  loginCta: string;
  inviteCta: string;
  empty: string;
  queryInvalid: string;
  detailNotFound: string;
  previewBtn: string;
  previewCountZero: string;
  tripExportsForbidden: string;
  [key: string]: string;
}
type NarrowShellViewport = (
  page: unknown,
  width: number,
  opts?: { requireLogout?: boolean },
) => Promise<Record<string, unknown>>;
type IllegalLocaleCookieFallback = (
  page: unknown,
  cfg: unknown,
  path: string,
) => Promise<Record<string, unknown>>;
type CrossTabLocalePersistence = (
  page: unknown,
  cfg: unknown,
  path: string,
  locale: Locale,
) => Promise<Record<string, unknown>>;
type RedirectUriBounce = (
  page: unknown,
  cfg: unknown,
  path: string,
) => Promise<Record<string, unknown>>;
type PathApplicable = (
  page: unknown,
  cfg: unknown,
  entry: PathEntry,
  locale: Locale,
  expectImpl: unknown,
) => Promise<Record<string, unknown>>;
type PostLogoutLocalePersistence = (
  page: unknown,
  cfg: unknown,
  expectImpl: unknown,
) => Promise<Record<string, unknown>>;
type InviteTokenPreservedAcrossLocale = (
  page: unknown,
  cfg: unknown,
  expectImpl: unknown,
) => Promise<Record<string, unknown>>;
type LoginRedirectUriPreservedAcrossLocale = (
  page: unknown,
  cfg: unknown,
  expectImpl: unknown,
) => Promise<Record<string, unknown>>;
type PagerQueryPreservation = (
  page: unknown,
  cfg: unknown,
  opts: {
    apiPath: string;
    uiPath: string;
    titleKey: MatrixTitleKey;
    locale: Locale;
    nextLocale: Locale;
    expectImpl: unknown;
  },
) => Promise<Record<string, unknown>>;
type RouteStatePlanEntry = {
  kind: "public" | "home" | "table" | "detail" | "exports";
  emptyNotApplicable?: { reason: string; sourceRef: string };
  errorPending?: {
    reason: string;
    missingCondition: string;
    sourceRef: string;
  };
  normalPending?: {
    reason: string;
    missingCondition: string;
    sourceRef: string;
  };
  permissionNotApplicable?: { reason: string; sourceRef: string };
  apiPath?: string;
  emptyQuery?: Record<string, string>;
  errorQuery?: Record<string, string>;
  errorCoveredBy?: string;
  emptyLocatorCount?: number;
  deterministicEmpty?: boolean;
  missingRecordId?: string;
  invalidMonthQuery?: Record<string, string>;
};
type RouteStateName = "normal" | "empty" | "error" | "permission";
type SourceCheckObservation = {
  check: string;
  status: "pass" | "fail" | "pending" | "not-executed";
  reason?: string;
};
type ResolveCoveredByResult = {
  status: "verified" | "fail" | "pending" | "unobserved";
  reason?: string;
  sourceChecks: SourceCheckObservation[];
};
type ResolveCoveredBy = (
  sourceResults: unknown,
  coveredBy: string | string[],
  options?: { currentReceiptLabel?: string },
) => ResolveCoveredByResult;
type RouteStateReceipt = {
  routeKey: string;
  path: string;
  locale: Locale;
  role: string;
  status: "pending" | "verified" | "fail";
  receiptStatus: string;
  stateStatuses: Record<RouteStateName, string>;
  verifiedStates: RouteStateName[];
  notApplicableStates: RouteStateName[];
  pendingStates: RouteStateName[];
  failedStates: RouteStateName[];
  unobservedStates: RouteStateName[];
  pendingConditions?: Array<Record<string, unknown>>;
  failedConditions?: Array<Record<string, unknown>>;
  unobservedConditions?: Array<Record<string, unknown>>;
  routeStates: Record<RouteStateName, Record<string, unknown>>;
};
type BuildRouteStateReceipt = (args: {
  routeKey: string;
  path: string;
  locale: Locale;
  role: string;
  routeStates: Record<RouteStateName, Record<string, unknown>>;
}) => RouteStateReceipt;
type PublicRouteStateReceipt = (
  routeKey: "login" | "invite",
  locale: Locale,
  sourceResults?: unknown,
) => RouteStateReceipt;
type RouteEmptyState = (
  page: unknown,
  cfg: unknown,
  entry: PathEntry,
  locale: Locale,
  expectImpl?: unknown,
) => Promise<Record<string, unknown>>;
type RouteErrorState = (
  page: unknown,
  cfg: unknown,
  entry: PathEntry,
  locale: Locale,
  expectImpl?: unknown,
  role?: string,
  sourceResults?: unknown,
) => Promise<Record<string, unknown>>;
type PathRouteStateReceipt = (
  page: unknown,
  cfg: unknown,
  entry: PathEntry,
  locale: Locale,
  expectImpl?: unknown,
  role?: string,
  sourceResults?: unknown,
) => Promise<RouteStateReceipt>;
type TripRecordDetailErrorState = (
  page: unknown,
  cfg: unknown,
  locale: Locale,
  expectImpl?: unknown,
) => Promise<Record<string, unknown>>;
type TripRecordDetailRouteStateReceipt = (
  page: unknown,
  cfg: unknown,
  role: "viewer" | "exporter",
  locale: Locale,
  expectImpl?: unknown,
  sourceResults?: unknown,
) => Promise<RouteStateReceipt>;
type ExportStateHelper = (
  page: unknown,
  cfg: unknown,
  locale: Locale,
  expectImpl?: unknown,
) => Promise<Record<string, unknown>>;
type TripExportsRouteStateReceipt = (
  page: unknown,
  cfg: unknown,
  role: "viewer" | "exporter",
  locale: Locale,
  expectImpl?: unknown,
  sourceResults?: unknown,
) => Promise<RouteStateReceipt>;
type RealRecordFn = ((
  label: string,
  action: () => Promise<Record<string, unknown>>,
  options?: { prerequisiteChecks?: string[] },
) => Promise<Record<string, unknown> | null>) & {
  getCheck: (label: string) => Record<string, unknown> | null;
  getChecks: () => Array<Record<string, unknown>>;
};
type RealProbe = (
  name: string,
  operation: (
    browser: unknown,
    cfg: Record<string, unknown>,
    record: RealRecordFn,
  ) => Promise<void>,
) => Promise<void>;
type ExpectedRouteStateReceipt = {
  label: string;
  routeKey: string;
  path: string;
  role: string;
  locale: Locale;
};
type RouteStateReceiptSetResult = {
  status: "verified" | "fail";
  reason?: string;
  expectedCount: number;
  actualDistinctLabelCount: number;
  actualReceiptCount: number;
  missingLabels: string[];
  duplicateLabels: Array<{ label: string; count: number }>;
  malformedReceipts: Array<{ label: string; reason: string }>;
  mismatchedFields: Array<{
    label: string;
    expected: Record<string, unknown>;
    actual: Record<string, unknown>;
  }>;
  unexpectedLabels: string[];
};
type VerifyRouteStateReceiptSet = (
  sourceResults: unknown,
) => RouteStateReceiptSetResult;

const {
  ALL_MATRIX_PATHS,
  AUTHENTICATED_PATHS,
  EXPECTED_ROUTE_STATE_RECEIPTS,
  MATRIX_COPY,
  MISSING_RECORD_ID,
  REDIRECT_URI_BOUNCE_CHECKS,
  ROUTE_STATE_PLAN,
  authenticatedNarrowShellViewports,
  buildRouteStateReceipt,
  crossTabLocalePersistence,
  exportForbiddenForViewer,
  exportPreviewInvalidScope,
  exportPreviewZero,
  illegalLocaleCookieFallback,
  inviteTokenPreservedAcrossLocale,
  loginRedirectUriPreservedAcrossLocale,
  narrowShellViewport,
  pagerQueryPreservation,
  pathApplicable,
  pathRouteStateReceipt,
  postLogoutLocalePersistence,
  publicRouteStateReceipt,
  redirectUriBounce,
  resolveCoveredBy,
  routeEmptyState,
  routeErrorState,
  tripExportsRouteStateReceipt,
  tripRecordDetailErrorState,
  tripRecordDetailRouteStateReceipt,
  verifyRouteStateReceiptSet,
} = (await import(matrixProbePath)) as {
  ALL_MATRIX_PATHS: AllMatrixPathEntry[];
  AUTHENTICATED_PATHS: PathEntry[];
  EXPECTED_ROUTE_STATE_RECEIPTS: ExpectedRouteStateReceipt[];
  MATRIX_COPY: Record<Locale, MatrixCopyEntry>;
  MISSING_RECORD_ID: string;
  REDIRECT_URI_BOUNCE_CHECKS: string[];
  ROUTE_STATE_PLAN: Record<string, RouteStatePlanEntry>;
  authenticatedNarrowShellViewports: (
    page: unknown,
  ) => Promise<Record<string, unknown>>;
  buildRouteStateReceipt: BuildRouteStateReceipt;
  crossTabLocalePersistence: CrossTabLocalePersistence;
  exportForbiddenForViewer: ExportStateHelper;
  exportPreviewInvalidScope: ExportStateHelper;
  exportPreviewZero: ExportStateHelper;
  illegalLocaleCookieFallback: IllegalLocaleCookieFallback;
  inviteTokenPreservedAcrossLocale: InviteTokenPreservedAcrossLocale;
  loginRedirectUriPreservedAcrossLocale: LoginRedirectUriPreservedAcrossLocale;
  narrowShellViewport: NarrowShellViewport;
  pagerQueryPreservation: PagerQueryPreservation;
  pathApplicable: PathApplicable;
  pathRouteStateReceipt: PathRouteStateReceipt;
  postLogoutLocalePersistence: PostLogoutLocalePersistence;
  publicRouteStateReceipt: PublicRouteStateReceipt;
  redirectUriBounce: RedirectUriBounce;
  resolveCoveredBy: ResolveCoveredBy;
  routeEmptyState: RouteEmptyState;
  routeErrorState: RouteErrorState;
  tripExportsRouteStateReceipt: TripExportsRouteStateReceipt;
  tripRecordDetailErrorState: TripRecordDetailErrorState;
  tripRecordDetailRouteStateReceipt: TripRecordDetailRouteStateReceipt;
  verifyRouteStateReceiptSet: VerifyRouteStateReceiptSet;
};

const {
  main: runLocaleProbeMain,
  verifyLocaleDetail,
  verifyViewerTripExportsForbidden,
} = (await import(localeProbePath)) as {
  main: () => Promise<void>;
  verifyLocaleDetail: (
    page: unknown,
    cfg: Record<string, unknown>,
    row: Record<string, unknown>,
    locale: Locale,
    expectImpl?: unknown,
  ) => Promise<Record<string, unknown>>;
  verifyViewerTripExportsForbidden: (
    page: unknown,
    cfg: Record<string, unknown>,
    locale: Locale,
    expectImpl?: unknown,
  ) => Promise<Record<string, unknown>>;
};

const {
  CASCADING_FAILURE_REASON,
  PROBE_FAILURE_CODES,
  check: probeCheck,
  classifyProbeFailureReason,
  probe,
  cloudHeaders,
  save: saveLocaleProbeReceipt,
} = (await import(tripRecordProbePath)) as {
  CASCADING_FAILURE_REASON: string;
  PROBE_FAILURE_CODES: {
    NAVIGATION_TIMEOUT: string;
    REQUEST_TIMEOUT: string;
    ELEMENT_NOT_FOUND: string;
    TEXT_MISMATCH: string;
    CONNECTION_FAILED: string;
    HTTP_STATUS_MISMATCH: string;
    UNKNOWN: string;
  };
  check: (condition: unknown, code: string) => void;
  classifyProbeFailureReason: (error: unknown) => string;
  probe: RealProbe;
  cloudHeaders: () => Record<string, string>;
  save: (name: string, value: unknown) => void;
};

const { findSensitiveReceiptLeaks, hasSensitiveStringPattern } = (await import(
  accessAuditProbePath
)) as {
  findSensitiveReceiptLeaks: (
    value: unknown,
  ) => Array<{ path: string; kind: string }>;
  hasSensitiveStringPattern: (value: unknown) => boolean;
};

function createPassingSourceMap(labels: string[]) {
  return new Map(
    labels.map((label) => [label, { check: label, status: "pass" }]),
  );
}

const RUNTIME_SHA = "b".repeat(40);
const CFG = { origin: "https://fixture.invalid", runtimeSha: RUNTIME_SHA };

function toHtmlLang(locale: Locale): "zh-Hant" | "en" {
  return locale === "zh" ? "zh-Hant" : "en";
}

type PreviewClickBehavior = {
  kind: "setText" | "setAlert";
  text: string;
  httpStatus: number;
  body: Record<string, unknown>;
};

// Shared across pathApplicable / route-state / pager / post-logout / invite /
// login tests: exercises the real language()/visit()/clickResponse()/body()
// helpers from shared-dev-locale.mjs and shared-dev-trip-record.mjs.
function createShellPageStub({
  headings,
  logoutButton = false,
  logoutInvalidatesSession = true,
  logoutClearsLocale = false,
  pagerNextHrefBuilder = null,
  inviteCta = null,
  loginCtaHrefBuilder = null,
  apiData = {},
  apiGetHandler = null,
  alertText = null,
  alertCount = 1,
  textNodeCounts = {},
  previewButtonBehavior = null,
}: {
  headings: Record<string, Record<Locale, string>>;
  logoutButton?: boolean;
  logoutInvalidatesSession?: boolean;
  logoutClearsLocale?: boolean;
  pagerNextHrefBuilder?: ((pageNo: number) => string) | null;
  inviteCta?: { tokenParam: string } | null;
  loginCtaHrefBuilder?: ((url: URL) => string) | null;
  apiData?: Record<string, unknown>;
  apiGetHandler?:
    | ((url: URL) => { status: number; body: Record<string, unknown> })
    | null;
  alertText?: string | null;
  alertCount?: number;
  textNodeCounts?: Record<string, number>;
  previewButtonBehavior?: ((url: URL) => PreviewClickBehavior) | null;
}) {
  let currentUrl = new URL(CFG.origin);
  let activeLocale: Locale = "zh";
  let loggedOut = false;
  let liveAlertText: string | null = null;
  const liveTextNodeCounts: Record<string, number> = { ...textNodeCounts };
  const pendingResponseResolvers: Array<{
    predicate: (res: {
      url: () => string;
      request: () => { method: () => string };
    }) => boolean;
    resolve: (res: unknown) => void;
  }> = [];

  const emitResponse = (
    pathname: string,
    method: string,
    httpStatus: number,
    payload: Record<string, unknown>,
  ) => {
    const res = {
      url: () => `${CFG.origin}${pathname}`,
      status: () => httpStatus,
      json: async () => payload,
      request: () => ({ method: () => method }),
    };
    const index = pendingResponseResolvers.findIndex((entry) =>
      entry.predicate(res),
    );
    if (index >= 0) {
      const [entry] = pendingResponseResolvers.splice(index, 1);
      entry!.resolve(res);
    }
  };

  const headingFor = () => {
    const entry = headings[currentUrl.pathname];
    if (!entry) throw new Error(`no-heading-fixture-${currentUrl.pathname}`);
    return entry[activeLocale];
  };

  const page: Record<string, unknown> = {
    url: () => currentUrl.toString(),
    goto: async (target: string) => {
      const requested = new URL(target);
      currentUrl =
        loggedOut && requested.pathname !== "/login"
          ? new URL(
              `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
              CFG.origin,
            )
          : requested;
      liveAlertText = null;
      return {
        status: () => 200,
        headers: () => ({ "x-drts-candidate-sha": RUNTIME_SHA }),
      };
    },
    setViewportSize: async () => {},
    waitForTimeout: async () => {},
    waitForURL: async (target: string | ((url: URL) => boolean)) => {
      const matches = () =>
        typeof target === "string"
          ? currentUrl.toString() === target
          : target(currentUrl);
      for (let attempt = 0; attempt < 20; attempt++) {
        if (matches()) return;
        await new Promise((resolveFn) => setTimeout(resolveFn, 0));
      }
      throw new Error("wait-for-url-timeout");
    },
    waitForResponse: (
      predicate: (res: {
        url: () => string;
        request: () => { method: () => string };
      }) => boolean,
    ) =>
      new Promise((resolveFn) => {
        pendingResponseResolvers.push({ predicate, resolve: resolveFn });
      }),
    request: {
      get: async (target: string) => {
        const requested = new URL(target);
        if (loggedOut && requested.pathname !== "/login") {
          return {
            status: () => 307,
            headers: () => ({
              location: `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
            }),
          };
        }
        if (apiGetHandler) {
          const handled = apiGetHandler(requested);
          return {
            status: () => handled.status,
            headers: () => ({}),
            json: async () => handled.body,
          };
        }
        return {
          status: () => 200,
          headers: () => ({}),
          json: async () => ({ data: apiData }),
        };
      },
    },
    locator: (selector: string) => {
      if (selector === "html") {
        return {
          __attr: () => toHtmlLang(activeLocale),
          getAttribute: async (attr: string) =>
            attr === "lang" ? toHtmlLang(activeLocale) : null,
        };
      }
      if (selector === "main") {
        return {
          getByRole: (role: string) => {
            if (role !== "alert") return { __count: () => 0 };
            return {
              __text: () => liveAlertText ?? alertText,
              __count: () => ((liveAlertText ?? alertText) ? alertCount : 0),
            };
          },
          getByText: (text: string) => ({
            __count: () => liveTextNodeCounts[text] ?? 0,
          }),
        };
      }
      return { fill: async () => {}, click: async () => {} };
    },
    getByText: (text: string) => ({
      __count: () => liveTextNodeCounts[text] ?? 0,
    }),
    getByRole: (
      role: string,
      opts?: { name?: string | RegExp; exact?: boolean },
    ) => {
      const name = opts?.name;
      if (role === "button") {
        if (
          name === "切換語言至 English" ||
          name === "Switch language to Traditional Chinese"
        ) {
          return {
            click: async () => {
              activeLocale = name === "切換語言至 English" ? "en" : "zh";
            },
          };
        }
        if (
          logoutButton &&
          (name === "登出" ||
            name === "Sign out" ||
            (name instanceof RegExp &&
              (name.test("登出") || name.test("Sign out"))))
        ) {
          return {
            click: async () => {
              if (logoutInvalidatesSession) loggedOut = true;
              if (logoutClearsLocale) activeLocale = "zh";
              currentUrl = new URL("/login", CFG.origin);
            },
          };
        }
        if (
          previewButtonBehavior &&
          (name === MATRIX_COPY.en.previewBtn ||
            name === MATRIX_COPY.zh.previewBtn)
        ) {
          return {
            click: async () => {
              const behavior = previewButtonBehavior(currentUrl);
              if (behavior.kind === "setAlert") {
                liveAlertText = behavior.text;
              } else {
                liveTextNodeCounts[behavior.text] =
                  (liveTextNodeCounts[behavior.text] ?? 0) + 1;
              }
              emitResponse(
                "/api/agency/trip-records/export-jobs/preview",
                "POST",
                behavior.httpStatus,
                behavior.body,
              );
            },
          };
        }
        return { click: async () => {} };
      }
      if (role === "heading") {
        return { __matches: name === headingFor() };
      }
      if (role === "link") {
        if (
          pagerNextHrefBuilder &&
          (name === "下一頁" ||
            name === "Next" ||
            (name instanceof RegExp && /下一頁|Next/.test(name.source)))
        ) {
          const href = pagerNextHrefBuilder(2);
          return {
            getAttribute: async () => href,
            click: async () => {
              currentUrl = new URL(href, CFG.origin);
            },
          };
        }
        if (inviteCta) {
          const label =
            activeLocale === "zh"
              ? MATRIX_COPY.zh.inviteCta
              : MATRIX_COPY.en.inviteCta;
          if (name === label) {
            return {
              getAttribute: async () =>
                `/api/auth/agency/login?token=${inviteCta.tokenParam}`,
            };
          }
        }
        if (loginCtaHrefBuilder) {
          const label =
            activeLocale === "zh"
              ? MATRIX_COPY.zh.loginCta
              : MATRIX_COPY.en.loginCta;
          if (name === label) {
            return {
              getAttribute: async () => loginCtaHrefBuilder(currentUrl),
            };
          }
        }
        return { getAttribute: async () => null };
      }
      return { count: 0 };
    },
  };

  return { page, isLoggedOut: () => loggedOut };
}

function createExpectImpl() {
  return (target: Record<string, unknown>) => ({
    toHaveAttribute: async (_attr: string, expected: string) => {
      const actual = (target.__attr as (() => string) | undefined)?.();
      if (actual !== expected) {
        throw new Error(`expected lang "${actual}" to equal "${expected}"`);
      }
    },
    toBeVisible: async () => {
      if (target.__matches !== undefined) {
        if (!target.__matches) {
          throw new Error("heading-not-visible-or-mismatched");
        }
        return;
      }
      const count = (target.__count as (() => number) | undefined)?.();
      if (!count) {
        throw new Error("text-node-not-visible");
      }
    },
    toHaveText: async (expected: string) => {
      const actual = (target.__text as (() => string | null) | undefined)?.();
      if (actual !== expected) {
        throw new Error(
          `expected alert text "${actual}" to equal "${expected}"`,
        );
      }
    },
    toHaveCount: async (expected: number) => {
      const actual = (target.__count as (() => number) | undefined)?.();
      if (actual !== expected) {
        throw new Error(`expected count ${actual} to equal ${expected}`);
      }
    },
  });
}

describe("AGENCY-SHARED-LOCALE-ROUTE-STATE-EVIDENCE-20261203 data integrity", () => {
  it("keeps every matrix path title and §3.2 copy byte-identical to real translations and errorMessage()", () => {
    for (const locale of ["en", "zh"] as const) {
      for (const titleKey of Object.keys(
        TITLE_KEY_TO_TRANSLATION_KEY,
      ) as MatrixTitleKey[]) {
        const translationKey = TITLE_KEY_TO_TRANSLATION_KEY[titleKey];
        expect(MATRIX_COPY[locale][titleKey]).toBe(
          t(translationKey, undefined, locale),
        );
      }
      expect(MATRIX_COPY[locale].loginCta).toBe(
        t("login.cta", undefined, locale),
      );
      expect(MATRIX_COPY[locale].inviteCta).toBe(
        t("invite.cta", undefined, locale),
      );
      expect(MATRIX_COPY[locale].empty).toBe(
        t("common.empty", undefined, locale),
      );
      expect(MATRIX_COPY[locale].queryInvalid).toBe(
        t("common.error.queryInvalid", undefined, locale),
      );
      expect(MATRIX_COPY[locale].detailNotFound).toBe(
        errorMessage(
          {
            code: "AGENCY_TRIP_RECORD_NOT_FOUND",
            message: "Trip record was not found.",
          },
          404,
          locale,
        ),
      );
      expect(MATRIX_COPY[locale].previewBtn).toBe(
        t("tripExports.previewBtn", undefined, locale),
      );
      expect(MATRIX_COPY[locale].previewCountZero).toBe(
        t("tripExports.previewCount", { count: 0 }, locale),
      );
      expect(MATRIX_COPY[locale].tripExportsForbidden).toBe(
        t("tripExports.error.forbidden403", undefined, locale),
      );
    }
  });

  it("lists the 8 authenticated paths newly covered by this harness exactly once each", () => {
    expect(AUTHENTICATED_PATHS).toHaveLength(8);
    const paths = AUTHENTICATED_PATHS.map((entry) => entry.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const entry of AUTHENTICATED_PATHS) {
      expect(entry.path.startsWith("/")).toBe(true);
      expect(MATRIX_COPY.en[entry.titleKey]).toBeTruthy();
      expect(MATRIX_COPY.zh[entry.titleKey]).toBeTruthy();
    }
    expect(paths).not.toContain("/login");
    expect(paths).not.toContain("/invite");
    expect(paths.some((path) => path.includes("["))).toBe(false);
  });

  it("covers all 11 manual §3.2 paths with unique numbering and explicit ROUTE_STATE_PLAN entries", () => {
    expect(ALL_MATRIX_PATHS).toHaveLength(11);
    expect(ALL_MATRIX_PATHS.map((entry) => entry.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(new Set(ALL_MATRIX_PATHS.map((entry) => entry.path)).size).toBe(11);
    expect(new Set(ALL_MATRIX_PATHS.map((entry) => entry.key)).size).toBe(11);
    for (const entry of ALL_MATRIX_PATHS) {
      const plan = ROUTE_STATE_PLAN[entry.key];
      expect(plan, `missing ROUTE_STATE_PLAN for ${entry.key}`).toBeDefined();
      if (plan!.kind === "table") {
        expect(typeof plan!.apiPath).toBe("string");
        expect(plan!.emptyQuery).toBeTruthy();
        expect(typeof plan!.deterministicEmpty).toBe("boolean");
        if (plan!.errorCoveredBy) {
          expect(plan!.errorQuery).toBeUndefined();
        } else {
          expect(plan!.errorQuery).toBeTruthy();
        }
      }
    }
  });
});

describe("narrowShellViewport", () => {
  type FocusOutcome = {
    focused: boolean;
    outlineVisible: boolean;
    inBounds: boolean;
  };

  function createFocusLocator(outcome: FocusOutcome) {
    return {
      focus: async () => {},
      evaluate: async () => outcome,
    };
  }

  function createViewportPageStub({
    overflow = false,
    switchFocus = { focused: true, outlineVisible: true, inBounds: true },
    logoutFocus = { focused: true, outlineVisible: true, inBounds: true },
  }: {
    overflow?: boolean;
    switchFocus?: FocusOutcome;
    logoutFocus?: FocusOutcome;
  }) {
    return {
      setViewportSize: async () => {},
      keyboard: { press: async () => {} },
      evaluate: async () => !overflow,
      getByRole: (role: string, opts?: { name?: string | RegExp }) => {
        const name = opts?.name;
        const isSwitch =
          name instanceof RegExp &&
          /切換語言至|Switch language to/.test(name.source);
        const isLogout =
          name instanceof RegExp && /登出|Sign out/.test(name.source);
        if (role === "button" && isSwitch)
          return createFocusLocator(switchFocus);
        if (role === "button" && isLogout)
          return createFocusLocator(logoutFocus);
        return createFocusLocator({
          focused: false,
          outlineVisible: false,
          inBounds: false,
        });
      },
    };
  }

  it("passes when the page fits and both controls stay keyboard-focusable in viewport", async () => {
    const page = createViewportPageStub({});
    await expect(
      narrowShellViewport(page, 360, { requireLogout: true }),
    ).resolves.toEqual({
      width: 360,
      noHorizontalOverflow: true,
      languageSwitchVisible: true,
      logoutVisible: true,
    });
  });

  it("fails when the page scrolls horizontally at the narrow width", async () => {
    const page = createViewportPageStub({ overflow: true });
    await expect(narrowShellViewport(page, 360)).rejects.toThrow(
      "page-horizontal-overflow-at-width",
    );
  });

  it("fails when the language switch cannot receive a visible keyboard focus", async () => {
    const page = createViewportPageStub({
      switchFocus: { focused: true, outlineVisible: false, inBounds: true },
    });
    await expect(narrowShellViewport(page, 360)).rejects.toThrow(
      "language-switch-not-visible-or-focusable-in-viewport",
    );
  });

  it("fails when the language switch sits outside the viewport bounds", async () => {
    const page = createViewportPageStub({
      switchFocus: { focused: true, outlineVisible: true, inBounds: false },
    });
    await expect(narrowShellViewport(page, 360)).rejects.toThrow(
      "language-switch-not-visible-or-focusable-in-viewport",
    );
  });

  it("fails when logout is required but cannot receive a visible keyboard focus", async () => {
    const page = createViewportPageStub({
      logoutFocus: { focused: false, outlineVisible: true, inBounds: true },
    });
    await expect(
      narrowShellViewport(page, 360, { requireLogout: true }),
    ).rejects.toThrow("logout-focus-f0-o1-b1");
  });

  it("checks both widths and restores the viewport after distinct logout focus failures", async () => {
    const narrow360 = createViewportPageStub({
      logoutFocus: { focused: false, outlineVisible: true, inBounds: false },
    });
    const narrow768 = createViewportPageStub({
      logoutFocus: { focused: true, outlineVisible: false, inBounds: true },
    });
    const widths: number[] = [];
    const page = {
      ...narrow360,
      setViewportSize: async ({ width }: { width: number }) => {
        widths.push(width);
      },
      getByRole: (...args: Parameters<typeof narrow360.getByRole>) =>
        (widths.at(-1) === 360 ? narrow360 : narrow768).getByRole(...args),
    };
    await expect(authenticatedNarrowShellViewports(page)).rejects.toThrow(
      new Error("narrow-360-logout-focus-f0-o1-b0-768-logout-focus-f1-o0-b1"),
    );
    expect(widths).toEqual([360, 768, 1280]);
  });

  it("keeps arbitrary browser details out of the receipt", async () => {
    const page = {
      ...createViewportPageStub({}),
      setViewportSize: async ({ width }: { width: number }) => {
        if (width === 360) throw new Error("example raw browser details");
      },
    };
    await expect(authenticatedNarrowShellViewports(page)).rejects.toThrow(
      new Error("narrow-360-browser-768-ok"),
    );
  });

  it("preserves both successful viewport receipts", async () => {
    await expect(
      authenticatedNarrowShellViewports(createViewportPageStub({})),
    ).resolves.toMatchObject({
      narrow360: { width: 360, logoutVisible: true },
      narrow768: { width: 768, logoutVisible: true },
    });
  });

  it("does not require logout focusability for public pages", async () => {
    const page = createViewportPageStub({
      logoutFocus: { focused: false, outlineVisible: false, inBounds: false },
    });
    await expect(narrowShellViewport(page, 768)).resolves.toMatchObject({
      width: 768,
    });
  });
});

describe("illegalLocaleCookieFallback", () => {
  function createCookieFallbackPageStub({
    status = 200,
    lang = "zh-Hant",
  }: {
    status?: number;
    lang?: string;
  }) {
    const cookiesAdded: Array<{ name: string; value: string }> = [];
    return {
      cookiesAdded,
      page: {
        context: () => ({
          addCookies: async (
            cookies: Array<{ name: string; value: string }>,
          ) => {
            cookiesAdded.push(...cookies);
          },
        }),
        goto: async () => ({ status: () => status }),
        locator: (selector: string) =>
          selector === "html"
            ? {
                getAttribute: async (attr: string) =>
                  attr === "lang" ? lang : null,
              }
            : {},
      },
    };
  }

  it("sends the illegal cookie value and confirms the zh fallback", async () => {
    const { page, cookiesAdded } = createCookieFallbackPageStub({});
    await expect(
      illegalLocaleCookieFallback(page, CFG, "/login"),
    ).resolves.toMatchObject({ fellBackTo: "zh-Hant", httpStatus: 200 });
    expect(cookiesAdded).toEqual([
      { name: "drts-locale-v2", value: "fr", url: CFG.origin },
    ]);
  });

  it("fails if the illegal cookie 500s instead of falling back", async () => {
    const { page } = createCookieFallbackPageStub({ status: 500 });
    await expect(
      illegalLocaleCookieFallback(page, CFG, "/login"),
    ).rejects.toThrow("illegal-locale-cookie-must-not-500");
  });

  it("fails if the fallback locale is not zh", async () => {
    const { page } = createCookieFallbackPageStub({ lang: "en" });
    await expect(
      illegalLocaleCookieFallback(page, CFG, "/login"),
    ).rejects.toThrow("illegal-locale-cookie-must-fall-back-to-zh");
  });
});

describe("crossTabLocalePersistence", () => {
  function createCrossTabPrimaryStub(secondPageLang: "zh-Hant" | "en") {
    let secondUrl = new URL(CFG.origin);
    let closed = false;
    const secondPage = {
      url: () => secondUrl.toString(),
      goto: async (target: string) => {
        secondUrl = new URL(target);
        return {
          status: () => 200,
          headers: () => ({ "x-drts-candidate-sha": RUNTIME_SHA }),
        };
      },
      locator: (selector: string) =>
        selector === "html"
          ? {
              getAttribute: async (attr: string) =>
                attr === "lang" ? secondPageLang : null,
            }
          : {},
      close: async () => {
        closed = true;
      },
    };
    return {
      isClosed: () => closed,
      page: {
        context: () => ({
          newPage: async () => secondPage,
        }),
      },
    };
  }

  it("confirms a brand-new tab in the same context renders the persisted locale", async () => {
    const { page } = createCrossTabPrimaryStub("en");
    await expect(
      crossTabLocalePersistence(page, CFG, "/", "en"),
    ).resolves.toEqual({ path: "/", locale: "en", crossTabPersisted: true });
  });

  it("fails if the new tab does not reflect the cookie-selected locale", async () => {
    const { page } = createCrossTabPrimaryStub("zh-Hant");
    await expect(
      crossTabLocalePersistence(page, CFG, "/", "en"),
    ).rejects.toThrow("cross-tab-locale-not-persisted");
  });

  it("closes the second page even when the assertion fails", async () => {
    let closeCalled = false;
    const page = {
      context: () => ({
        newPage: async () => ({
          url: () => `${CFG.origin}/`,
          goto: async () => ({
            status: () => 200,
            headers: () => ({ "x-drts-candidate-sha": RUNTIME_SHA }),
          }),
          locator: () => ({ getAttribute: async () => "zh-Hant" }),
          close: async () => {
            closeCalled = true;
          },
        }),
      }),
    };
    await expect(
      crossTabLocalePersistence(page, CFG, "/", "en"),
    ).rejects.toThrow();
    expect(closeCalled).toBe(true);
  });
});

describe("redirectUriBounce", () => {
  // The real implementation resolves the 3xx via a raw, non-navigating
  // page.request.get() probe first (never letting Chromium auto-follow it,
  // which would otherwise either drop the Cloud Run auth header on the
  // follow-up hop or, if forwarded, leak it to a different-origin Location),
  // then does a fresh page.goto() to the already-verified destination.
  function createRedirectPageStub({
    status = 200,
    probeStatus = 307,
    buildRedirectTarget,
    finalUrlOverride,
  }: {
    status?: number;
    probeStatus?: number;
    buildRedirectTarget: (requestedPath: string) => string;
    finalUrlOverride?: (navigatedTo: URL) => string;
  }) {
    let currentUrl = new URL(CFG.origin);
    const probedHeaders: Array<Record<string, string>> = [];
    return {
      probedHeaders,
      url: () => currentUrl.toString(),
      request: {
        get: async (
          target: string,
          opts?: { headers?: Record<string, string> },
        ) => {
          probedHeaders.push(opts?.headers ?? {});
          const requestedPath = new URL(target).pathname;
          return {
            status: () => probeStatus,
            headers: () => ({ location: buildRedirectTarget(requestedPath) }),
          };
        },
      },
      goto: async (target: string) => {
        const navigatedTo = new URL(target, CFG.origin);
        currentUrl = finalUrlOverride
          ? new URL(finalUrlOverride(navigatedTo))
          : navigatedTo;
        return { status: () => status };
      },
    };
  }

  it("matches the exact literal redirect_uri for every authenticated path and trip detail path", async () => {
    const targets = [
      ...AUTHENTICATED_PATHS.map((entry) => entry.path),
      `/trip-records/${MISSING_RECORD_ID}`,
    ];
    for (const targetPath of targets) {
      const page = createRedirectPageStub({
        buildRedirectTarget: (requestedPath) =>
          `/login?redirect_uri=${encodeURIComponent(requestedPath)}`,
      });
      await expect(redirectUriBounce(page, CFG, targetPath)).resolves.toEqual({
        path: targetPath,
        redirectedTo: `/login?redirect_uri=${encodeURIComponent(targetPath)}`,
        noSessionCookie: true,
      });
    }
  });

  it("fails when the bounce does not land on HTTP 200", async () => {
    const page = createRedirectPageStub({
      status: 503,
      buildRedirectTarget: (path) =>
        `/login?redirect_uri=${encodeURIComponent(path)}`,
    });
    await expect(redirectUriBounce(page, CFG, "/")).rejects.toThrow(
      "redirect-bounce-http-200",
    );
  });

  it("fails when redirect_uri does not carry the exact requested path", async () => {
    const page = createRedirectPageStub({
      buildRedirectTarget: () => "/login",
    });
    await expect(
      redirectUriBounce(page, CFG, "/qualifications/drivers"),
    ).rejects.toThrow("redirect-bounce-uri-mismatch");
  });

  it("fails when the initial probe does not come back as a 3xx", async () => {
    const page = createRedirectPageStub({
      probeStatus: 200,
      buildRedirectTarget: (path) =>
        `/login?redirect_uri=${encodeURIComponent(path)}`,
    });
    await expect(redirectUriBounce(page, CFG, "/")).rejects.toThrow(
      "redirect-bounce-not-3xx",
    );
  });

  // Boundary regression: a Location pointing off this exact origin (e.g. a
  // signed export URL host) must be rejected before any navigation or
  // credential reuse, rather than silently followed or credentialed.
  it("fails when the Location points off this exact origin", async () => {
    const page = createRedirectPageStub({
      buildRedirectTarget: (path) =>
        `https://attacker.example.com/login?redirect_uri=${encodeURIComponent(path)}`,
    });
    await expect(redirectUriBounce(page, CFG, "/")).rejects.toThrow(
      "redirect-bounce-cross-origin-location",
    );
  });

  // Boundary regression: even after the Location is verified same-origin,
  // the page actually landing on a different origin (same path and search)
  // must still be rejected rather than passing on a pathname/search match
  // alone.
  it("fails when the final landed page is a different origin with the same path and search", async () => {
    const page = createRedirectPageStub({
      buildRedirectTarget: (path) =>
        `/login?redirect_uri=${encodeURIComponent(path)}`,
      finalUrlOverride: (navigatedTo) =>
        `https://attacker.example.com${navigatedTo.pathname}${navigatedTo.search}`,
    });
    await expect(redirectUriBounce(page, CFG, "/")).rejects.toThrow(
      "redirect-bounce-final-cross-origin",
    );
  });

  it("scopes the credentialed probe to the exact origin via cloudHeaders()", async () => {
    const page = createRedirectPageStub({
      buildRedirectTarget: (path) =>
        `/login?redirect_uri=${encodeURIComponent(path)}`,
    });
    await redirectUriBounce(page, CFG, "/");
    expect(page.probedHeaders).toEqual([cloudHeaders()]);
  });
});

describe("pagerQueryPreservation", () => {
  it("reports pending (not pass) against the real paginate() boundary when the live dataset has one page", async () => {
    const items = Array.from({ length: 12 }, (_, index) => ({ index }));
    const singlePage = paginate(items, 1, 50);
    const page = {
      url: () => `${CFG.origin}/`,
      request: {
        get: async () => ({
          status: () => 200,
          json: async () => ({
            data: {
              total: singlePage.total,
              page_size: 50,
              page: 1,
              items: [],
            },
          }),
        }),
      },
    };
    await expect(
      pagerQueryPreservation(page, CFG, {
        apiPath: "qualifications/drivers",
        uiPath: "/qualifications/drivers",
        titleKey: "drivers",
        locale: "zh",
        nextLocale: "en",
        expectImpl: createExpectImpl(),
      }),
    ).resolves.toEqual({
      path: "/qualifications/drivers",
      status: "pending",
      subcaseStatus: "not-applicable",
      reason: "single-page-dataset",
      total: singlePage.total,
      pageSize: 50,
    });
  });

  it("follows the real Next link to page 2 and re-verifies the heading after a locale switch", async () => {
    const items = Array.from({ length: 80 }, (_, index) => ({ index }));
    const firstPage = paginate(items, 1, 50);
    const { page } = createShellPageStub({
      headings: {
        "/qualifications/drivers": {
          zh: MATRIX_COPY.zh.drivers,
          en: MATRIX_COPY.en.drivers,
        },
      },
      pagerNextHrefBuilder: (pageNo) =>
        `/qualifications/drivers?page=${pageNo}`,
    });
    (page as { request: { get: () => unknown } }).request = {
      get: async () => ({
        status: () => 200,
        json: async () => ({
          data: {
            total: firstPage.total,
            page_size: 50,
            page: 1,
            items: [],
          },
        }),
      }),
    };
    await expect(
      pagerQueryPreservation(page, CFG, {
        apiPath: "qualifications/drivers",
        uiPath: "/qualifications/drivers",
        titleKey: "drivers",
        locale: "zh",
        nextLocale: "en",
        expectImpl: createExpectImpl(),
      }),
    ).resolves.toEqual({
      path: "/qualifications/drivers",
      status: "verified",
      total: firstPage.total,
      pageSize: 50,
      page2QueryPreservedAcrossLocale: true,
    });
  });
});

describe("pathApplicable", () => {
  it("visits the real path and confirms the bilingual heading renders without blanket coverageGaps", async () => {
    const { page } = createShellPageStub({
      headings: {
        "/qualifications/vehicles": {
          zh: MATRIX_COPY.zh.vehicles,
          en: MATRIX_COPY.en.vehicles,
        },
      },
    });
    const entry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "vehicles",
    ) as PathEntry;
    const result = await pathApplicable(
      page,
      CFG,
      entry,
      "en",
      createExpectImpl(),
    );
    expect(result).toEqual({
      path: "/qualifications/vehicles",
      locale: "en",
      routeState: "normal",
      stateStatus: "verified",
    });
    expect(result).not.toHaveProperty("coverageGaps");
  });
});

describe("loginRedirectUriPreservedAcrossLocale and publicRouteStateReceipt", () => {
  it("confirms /login preserves redirect_uri on the CTA href across en and zh switches", async () => {
    const { page } = createShellPageStub({
      headings: {
        "/login": {
          zh: MATRIX_COPY.zh.loginTitle,
          en: MATRIX_COPY.en.loginTitle,
        },
      },
      loginCtaHrefBuilder: (url) =>
        `/api/auth/agency/login?redirect_uri=${encodeURIComponent(
          url.searchParams.get("redirect_uri") ?? "/",
        )}`,
    });
    await expect(
      loginRedirectUriPreservedAcrossLocale(page, CFG, createExpectImpl()),
    ).resolves.toEqual({
      path: "/login",
      redirectUri: "/trip-records?month=2026-09",
      ctaHrefPreservedAcrossLocale: true,
      loginAttempted: false,
      status: "verified",
    });
  });

  it("fails if /login drops redirect_uri from the CTA href", async () => {
    const { page } = createShellPageStub({
      headings: {
        "/login": {
          zh: MATRIX_COPY.zh.loginTitle,
          en: MATRIX_COPY.en.loginTitle,
        },
      },
      loginCtaHrefBuilder: () => "/api/auth/agency/login?redirect_uri=%2F",
    });
    await expect(
      loginRedirectUriPreservedAcrossLocale(page, CFG, createExpectImpl()),
    ).rejects.toThrow("login-redirect-uri-not-preserved-across-locale");
  });

  it("marks /login error pending (disallowing ?error= URL substitute) and empty not-applicable when coveredBy sources pass", () => {
    const sources = createPassingSourceMap([
      "anonymous:/login:zh",
      "matrix:login-redirect-uri-preserved-across-locale",
      ...REDIRECT_URI_BOUNCE_CHECKS,
    ]);
    const receipt = publicRouteStateReceipt("login", "zh", sources);
    expect(receipt.status).toBe("pending");
    expect(receipt.receiptStatus).toBe("mixed-pending");
    expect(receipt.stateStatuses).toEqual({
      normal: "verified",
      empty: "not-applicable",
      error: "pending",
      permission: "verified",
    });
    expect(receipt.routeStates.empty.sourceRef).toBe(
      "apps/agency-portal-web/app/login/page.tsx",
    );
    expect(receipt.routeStates.error.disallowedSubstitute).toBe(
      "direct-error-query-url-rendering",
    );
  });

  it("marks /invite normal pending (SMTP/OAuth), error verified (missing token), and empty/permission not-applicable when anonymous:/invite:en passes", () => {
    const sources = createPassingSourceMap(["anonymous:/invite:en"]);
    const receipt = publicRouteStateReceipt("invite", "en", sources);
    expect(receipt.status).toBe("pending");
    expect(receipt.receiptStatus).toBe("mixed-pending");
    expect(receipt.stateStatuses).toEqual({
      normal: "pending",
      empty: "not-applicable",
      error: "verified",
      permission: "not-applicable",
    });
    expect(receipt.routeStates.error.missingTokenAlertVerified).toBe(true);
    expect(receipt.routeStates.error.doesNotSatisfyRealInviteAcceptance).toBe(
      true,
    );
    expect(receipt.routeStates.permission.sourceRef).toBe(
      "apps/agency-portal-web/app/invite/page.tsx",
    );
  });
});

describe("routeEmptyState", () => {
  const driversEntry = AUTHENTICATED_PATHS.find(
    (candidate) => candidate.key === "drivers",
  ) as PathEntry;
  const homeEntry = AUTHENTICATED_PATHS.find(
    (candidate) => candidate.key === "home",
  ) as PathEntry;
  const operationsEntry = AUTHENTICATED_PATHS.find(
    (candidate) => candidate.key === "operations",
  ) as PathEntry;
  const tripRecordsEntry = AUTHENTICATED_PATHS.find(
    (candidate) => candidate.key === "tripRecords",
  ) as PathEntry;

  it("records not-applicable with product sourceRef for home without probing the API", async () => {
    const { page } = createShellPageStub({ headings: {} });
    await expect(
      routeEmptyState(page, CFG, homeEntry, "en", createExpectImpl()),
    ).resolves.toEqual({
      path: "/",
      locale: "en",
      routeState: "empty",
      status: "not-applicable",
      reason: "home-page-renders-no-data-table-or-list",
      sourceRef: "apps/agency-portal-web/app/page.tsx",
    });
  });

  it("verifies the real DataTable empty copy on tripRecords when the filter returns zero rows", async () => {
    const { page } = createShellPageStub({
      headings: {
        "/trip-records": {
          zh: MATRIX_COPY.zh.tripRecords,
          en: MATRIX_COPY.en.tripRecords,
        },
      },
      apiData: { items: [], total: 0, page: 1, page_size: 50 },
      textNodeCounts: { [MATRIX_COPY.zh.empty]: 1 },
    });
    await expect(
      routeEmptyState(page, CFG, tripRecordsEntry, "zh", createExpectImpl()),
    ).resolves.toEqual({
      path: "/trip-records",
      locale: "zh",
      routeState: "empty",
      status: "verified",
      observedTotal: 0,
      emptyText: MATRIX_COPY.zh.empty,
      emptyCount: 1,
      query: ROUTE_STATE_PLAN.tripRecords!.emptyQuery,
    });
  });

  it("reports pending with the observed total when a live qualification filter is non-empty", async () => {
    const { page } = createShellPageStub({
      headings: {},
      apiData: {
        items: [{ driverId: "d1" }],
        total: 7,
        page: 1,
        page_size: 50,
      },
    });
    await expect(
      routeEmptyState(page, CFG, driversEntry, "en", createExpectImpl()),
    ).resolves.toEqual({
      path: "/qualifications/drivers",
      locale: "en",
      routeState: "empty",
      status: "pending",
      reason: "chosen-zero-match-filter-not-empty-this-run",
      missingCondition: "zero-matching-rows-for-approved-filter",
      observedTotal: 7,
      query: ROUTE_STATE_PLAN.drivers!.emptyQuery,
    });
  });

  it("requires both operations cards to show the empty copy and fails if only one renders", async () => {
    const { page: twoCardsPage } = createShellPageStub({
      headings: {
        "/reports/operations": {
          zh: MATRIX_COPY.zh.operations,
          en: MATRIX_COPY.en.operations,
        },
      },
      apiData: { items: [] },
      textNodeCounts: { [MATRIX_COPY.zh.empty]: 2 },
    });
    await expect(
      routeEmptyState(
        twoCardsPage,
        CFG,
        operationsEntry,
        "zh",
        createExpectImpl(),
      ),
    ).resolves.toMatchObject({
      status: "verified",
      observedTotal: 0,
      emptyCount: 2,
    });

    const { page: oneCardPage } = createShellPageStub({
      headings: {
        "/reports/operations": {
          zh: MATRIX_COPY.zh.operations,
          en: MATRIX_COPY.en.operations,
        },
      },
      apiData: { items: [] },
      textNodeCounts: { [MATRIX_COPY.zh.empty]: 1 },
    });
    await expect(
      routeEmptyState(
        oneCardPage,
        CFG,
        operationsEntry,
        "zh",
        createExpectImpl(),
      ),
    ).rejects.toThrow("expected count 1 to equal 2");
  });

  it("fails if the live run came back empty but the real empty copy never renders", async () => {
    const { page } = createShellPageStub({
      headings: {
        "/qualifications/drivers": {
          zh: MATRIX_COPY.zh.drivers,
          en: MATRIX_COPY.en.drivers,
        },
      },
      apiData: { items: [], total: 0, page: 1, page_size: 50 },
    });
    await expect(
      routeEmptyState(page, CFG, driversEntry, "en", createExpectImpl()),
    ).rejects.toThrow("expected count 0 to equal 1");
  });
});

describe("routeErrorState", () => {
  const tripRecordsEntry = AUTHENTICATED_PATHS.find(
    (candidate) => candidate.key === "tripRecords",
  ) as PathEntry;
  const homeEntry = AUTHENTICATED_PATHS.find(
    (candidate) => candidate.key === "home",
  ) as PathEntry;
  const operationsEntry = AUTHENTICATED_PATHS.find(
    (candidate) => candidate.key === "operations",
  ) as PathEntry;

  it("records pending for home because app/page.tsx has no ErrorNotice, only a session-failure redirect", async () => {
    const { page } = createShellPageStub({ headings: {} });
    await expect(
      routeErrorState(page, CFG, homeEntry, "zh", createExpectImpl(), "viewer"),
    ).resolves.toEqual({
      path: "/",
      locale: "zh",
      routeState: "error",
      status: "pending",
      reason:
        "home-page-has-no-error-notice-only-session-verification-redirect",
      missingCondition:
        "expired-or-revoked-session-token-without-forging-cookies",
      sourceRef: "apps/agency-portal-web/app/page.tsx:62-65",
    });
  });

  it("references existing dual-card 400 checks for operations while keeping 503 audit outage pending when both sources pass", async () => {
    const { page } = createShellPageStub({ headings: {} });
    const sources = createPassingSourceMap([
      "viewer:invalid:en",
      "viewer:window:en",
    ]);
    const state = await routeErrorState(
      page,
      CFG,
      operationsEntry,
      "en",
      createExpectImpl(),
      "viewer",
      sources,
    );
    expect(state).toMatchObject({
      path: "/reports/operations",
      locale: "en",
      routeState: "error",
      status: "verified",
      coveredBy: ["viewer:invalid:en", "viewer:window:en"],
      dualCardAlertsVerified: true,
    });
    expect(state.pendingSubcases).toEqual([
      expect.objectContaining({
        subcase: "audit-unavailable-503",
        status: "pending",
      }),
    ]);
  });

  it("verifies both the real API 400 envelope and localized ErrorNotice on tripRecords", async () => {
    const { page } = createShellPageStub({
      headings: {
        "/trip-records": {
          zh: MATRIX_COPY.zh.tripRecords,
          en: MATRIX_COPY.en.tripRecords,
        },
      },
      apiGetHandler: () => ({
        status: 400,
        body: {
          error: {
            code: "AGENCY_QUERY_INVALID",
            message: "month must use YYYY-MM.",
          },
        },
      }),
      alertText: MATRIX_COPY.en.queryInvalid,
    });
    const state = await routeErrorState(
      page,
      CFG,
      tripRecordsEntry,
      "en",
      createExpectImpl(),
      "viewer",
    );
    expect(state).toMatchObject({
      path: "/trip-records",
      locale: "en",
      routeState: "error",
      status: "verified",
      apiStatus: 400,
      errorCode: "AGENCY_QUERY_INVALID",
      visibleText: MATRIX_COPY.en.queryInvalid,
      query: ROUTE_STATE_PLAN.tripRecords!.errorQuery,
    });
    expect(state.pendingSubcases).toHaveLength(1);
  });

  it("fails if the API returns 200 instead of 400 or if the alert text mismatches", async () => {
    const { page: wrongApiPage } = createShellPageStub({
      headings: {
        "/trip-records": {
          zh: MATRIX_COPY.zh.tripRecords,
          en: MATRIX_COPY.en.tripRecords,
        },
      },
      alertText: MATRIX_COPY.en.queryInvalid,
    });
    await expect(
      routeErrorState(
        wrongApiPage,
        CFG,
        tripRecordsEntry,
        "en",
        createExpectImpl(),
      ),
    ).rejects.toThrow("http-200-expected-400");

    const { page: wrongAlertPage } = createShellPageStub({
      headings: {
        "/trip-records": {
          zh: MATRIX_COPY.zh.tripRecords,
          en: MATRIX_COPY.en.tripRecords,
        },
      },
      apiGetHandler: () => ({
        status: 400,
        body: { error: { code: "AGENCY_QUERY_INVALID" } },
      }),
      alertText: "wrong text",
    });
    await expect(
      routeErrorState(
        wrongAlertPage,
        CFG,
        tripRecordsEntry,
        "en",
        createExpectImpl(),
      ),
    ).rejects.toThrow("expected alert text");
  });
});

describe("pathRouteStateReceipt and tripRecordDetailRouteStateReceipt", () => {
  it("builds a mixed-pending receipt for home with empty=not-applicable, error=pending, permission=verified when sources pass", async () => {
    const homeEntry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "home",
    ) as PathEntry;
    const { page } = createShellPageStub({ headings: {} });
    const sources = createPassingSourceMap([
      "viewer:matrix:home:en",
      "matrix:redirect-uri-bounce:home",
    ]);
    const receipt = await pathRouteStateReceipt(
      page,
      CFG,
      homeEntry,
      "en",
      createExpectImpl(),
      "viewer",
      sources,
    );
    expect(receipt.status).toBe("pending");
    expect(receipt.receiptStatus).toBe("mixed-pending");
    expect(receipt.stateStatuses).toEqual({
      normal: "verified",
      empty: "not-applicable",
      error: "pending",
      permission: "verified",
    });
    expect(receipt.routeStates.permission.no403BranchInProductCode).toBe(true);
  });

  it("builds a mixed-pending receipt for tripRecords verifying empty+error400 while flagging 403/503 pending", async () => {
    const tripRecordsEntry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "tripRecords",
    ) as PathEntry;
    const { page } = createShellPageStub({
      headings: {
        "/trip-records": {
          zh: MATRIX_COPY.zh.tripRecords,
          en: MATRIX_COPY.en.tripRecords,
        },
      },
      apiGetHandler: (url) =>
        url.searchParams.has("month")
          ? {
              status: 400,
              body: { error: { code: "AGENCY_QUERY_INVALID" } },
            }
          : {
              status: 200,
              body: { data: { items: [], total: 0, page: 1, page_size: 50 } },
            },
      textNodeCounts: { [MATRIX_COPY.en.empty]: 1 },
      alertText: MATRIX_COPY.en.queryInvalid,
    });
    const sources = createPassingSourceMap([
      "viewer:matrix:tripRecords:en",
      "matrix:redirect-uri-bounce:tripRecords",
    ]);
    const receipt = await pathRouteStateReceipt(
      page,
      CFG,
      tripRecordsEntry,
      "en",
      createExpectImpl(),
      "viewer",
      sources,
    );
    expect(receipt.status).toBe("pending");
    expect(receipt.receiptStatus).toBe("mixed-pending");
    expect(receipt.stateStatuses).toEqual({
      normal: "verified",
      empty: "verified",
      error: "verified",
      permission: "pending",
    });
    expect(receipt.routeStates.empty.observedTotal).toBe(0);
    expect(receipt.routeStates.error.apiStatus).toBe(400);
    expect(receipt.routeStates.permission.verifiedSubcases).toEqual([
      {
        subcase: "unauthenticated-redirect-uri-bounce",
        status: "verified",
        coveredBy: "matrix:redirect-uri-bounce:tripRecords",
        sourceChecks: [
          {
            check: "matrix:redirect-uri-bounce:tripRecords",
            status: "pass",
          },
        ],
      },
    ]);
    expect(
      receipt.pendingConditions?.map((item) => item.subcase ?? item.state),
    ).toEqual(
      expect.arrayContaining([
        "audit-unavailable-503",
        "inactive-access-401-login-redirect",
      ]),
    );
  });

  it("verifies real 404 ErrorNotice in both zh and en for /trip-records/[recordId] (#10)", async () => {
    for (const locale of ["zh", "en"] as const) {
      const { page } = createShellPageStub({
        headings: {
          [`/trip-records/${MISSING_RECORD_ID}`]: {
            zh: MATRIX_COPY.zh.tripRecordDetail,
            en: MATRIX_COPY.en.tripRecordDetail,
          },
        },
        apiGetHandler: () => ({
          status: 404,
          body: {
            error: {
              code: "AGENCY_TRIP_RECORD_NOT_FOUND",
              message: "Trip record was not found.",
            },
          },
        }),
        alertText: MATRIX_COPY[locale].detailNotFound,
      });
      await expect(
        tripRecordDetailErrorState(page, CFG, locale, createExpectImpl()),
      ).resolves.toMatchObject({
        path: "/trip-records/[recordId]",
        locale,
        routeState: "error",
        status: "verified",
        apiStatus: 404,
        errorCode: "AGENCY_TRIP_RECORD_NOT_FOUND",
        visibleText: MATRIX_COPY[locale].detailNotFound,
      });
      const sources = createPassingSourceMap([
        `viewer:detail:${locale}`,
        "matrix:redirect-uri-bounce:tripRecordDetail",
      ]);
      const receipt = await tripRecordDetailRouteStateReceipt(
        page,
        CFG,
        "viewer",
        locale,
        createExpectImpl(),
        sources,
      );
      expect(receipt.status).toBe("pending");
      expect(receipt.receiptStatus).toBe("mixed-pending");
      expect(receipt.stateStatuses).toEqual({
        normal: "verified",
        empty: "not-applicable",
        error: "verified",
        permission: "pending",
      });
      expect(receipt.routeStates.empty.sourceRef).toBe(
        "apps/agency-portal-web/app/trip-records/[recordId]/page.tsx:39-169",
      );
    }
  });
});

describe("tripExports route-state helpers (#11)", () => {
  it("exportPreviewZero verifies API 201 record_count=0 and localized zero count text", async () => {
    const { page } = createShellPageStub({
      headings: {
        "/trip-records/exports": {
          zh: MATRIX_COPY.zh.tripExports,
          en: MATRIX_COPY.en.tripExports,
        },
      },
      previewButtonBehavior: () => ({
        kind: "setText",
        text: MATRIX_COPY.en.previewCountZero,
        httpStatus: 201,
        body: { data: { record_count: 0 } },
      }),
    });
    await expect(
      exportPreviewZero(page, CFG, "en", createExpectImpl()),
    ).resolves.toEqual({
      path: "/trip-records/exports",
      locale: "en",
      routeState: "empty",
      status: "verified",
      recordId: MISSING_RECORD_ID,
      apiStatus: 201,
      previewCount: 0,
      visibleText: MATRIX_COPY.en.previewCountZero,
    });
  });

  describe("exportPreviewInvalidScope", () => {
    const API_MESSAGE = "month must use YYYY-MM.";
    const exportPageShowing = (text: string) =>
      createShellPageStub({
        headings: {
          "/trip-records/exports": {
            zh: MATRIX_COPY.zh.tripExports,
            en: MATRIX_COPY.en.tripExports,
          },
        },
        previewButtonBehavior: () => ({
          kind: "setAlert",
          text,
          httpStatus: 400,
          body: {
            error: { code: "AGENCY_QUERY_INVALID", message: API_MESSAGE },
          },
        }),
      }).page;

    it.each(["zh", "en"] as const)(
      "verifies the API 400 and the portal's own %s text",
      async (locale) => {
        // The text the export panel really shows for this answer.
        const shown = errorMessage(
          { code: "AGENCY_QUERY_INVALID", message: API_MESSAGE },
          400,
          locale,
        );
        await expect(
          exportPreviewInvalidScope(
            exportPageShowing(shown),
            CFG,
            locale,
            createExpectImpl(),
          ),
        ).resolves.toEqual({
          path: "/trip-records/exports",
          locale,
          routeState: "error",
          status: "verified",
          apiStatus: 400,
          errorCode: "AGENCY_QUERY_INVALID",
          visibleText: MATRIX_COPY[locale].queryInvalid,
        });
      },
    );

    it.each([
      ["zh", "the API's English message", API_MESSAGE],
      ["zh", "the English copy", MATRIX_COPY.en.queryInvalid],
      ["en", "the API's English message", API_MESSAGE],
      ["en", "the Chinese copy", MATRIX_COPY.zh.queryInvalid],
    ] as const)(
      "fails when the %s page shows %s",
      async (locale, _what, shown) => {
        await expect(
          exportPreviewInvalidScope(
            exportPageShowing(shown),
            CFG,
            locale,
            createExpectImpl(),
          ),
        ).rejects.toThrow("expected alert text");
      },
    );
  });

  it("exportForbiddenForViewer verifies API 403 and localized forbidden alert in zh and en", async () => {
    for (const locale of ["zh", "en"] as const) {
      const { page } = createShellPageStub({
        headings: {
          "/trip-records/exports": {
            zh: MATRIX_COPY.zh.tripExports,
            en: MATRIX_COPY.en.tripExports,
          },
        },
        previewButtonBehavior: () => ({
          kind: "setAlert",
          text: MATRIX_COPY[locale].tripExportsForbidden,
          httpStatus: 403,
          body: { error: { code: "MULTI_TAXI_EXPORT_FORBIDDEN" } },
        }),
      });
      await expect(
        exportForbiddenForViewer(page, CFG, locale, createExpectImpl()),
      ).resolves.toEqual({
        path: "/trip-records/exports",
        locale,
        routeState: "permission",
        status: "verified",
        role: "viewer",
        httpStatus: 403,
        visibleText: MATRIX_COPY[locale].tripExportsForbidden,
        unauthenticatedCoveredBy: "matrix:redirect-uri-bounce:tripExports",
      });
    }
  });

  it("marks viewer tripExports receipt verified-with-not-applicable and exporter verified when independent sources pass", async () => {
    const { page: viewerPage } = createShellPageStub({
      headings: {
        "/trip-records/exports": {
          zh: MATRIX_COPY.zh.tripExports,
          en: MATRIX_COPY.en.tripExports,
        },
      },
      previewButtonBehavior: () => ({
        kind: "setAlert",
        text: MATRIX_COPY.en.tripExportsForbidden,
        httpStatus: 403,
        body: { error: { code: "MULTI_TAXI_EXPORT_FORBIDDEN" } },
      }),
    });
    const viewerSources = createPassingSourceMap([
      "viewer:matrix:tripExports:en",
      "matrix:redirect-uri-bounce:tripExports",
    ]);
    const viewerReceipt = await tripExportsRouteStateReceipt(
      viewerPage,
      CFG,
      "viewer",
      "en",
      createExpectImpl(),
      viewerSources,
    );
    expect(viewerReceipt.status).toBe("verified");
    expect(viewerReceipt.receiptStatus).toBe("verified-with-not-applicable");
    expect(viewerReceipt.notApplicableStates).toEqual(["empty", "error"]);
    expect(viewerReceipt.verifiedStates).toEqual(["normal", "permission"]);

    const { page: exporterPage } = createShellPageStub({
      headings: {
        "/trip-records/exports": {
          zh: MATRIX_COPY.zh.tripExports,
          en: MATRIX_COPY.en.tripExports,
        },
      },
      previewButtonBehavior: (url) =>
        url.searchParams.has("month")
          ? {
              kind: "setAlert",
              text: MATRIX_COPY.en.queryInvalid,
              httpStatus: 400,
              body: {
                error: {
                  code: "AGENCY_QUERY_INVALID",
                  message: "month must use YYYY-MM.",
                },
              },
            }
          : {
              kind: "setText",
              text: MATRIX_COPY.en.previewCountZero,
              httpStatus: 201,
              body: { data: { record_count: 0 } },
            },
    });
    const exporterSources = createPassingSourceMap([
      "exporter:matrix:tripExports:en",
      "matrix:redirect-uri-bounce:tripExports",
      "viewer:matrix:tripExports-forbidden:en",
    ]);
    const exporterReceipt = await tripExportsRouteStateReceipt(
      exporterPage,
      CFG,
      "exporter",
      "en",
      createExpectImpl(),
      exporterSources,
    );
    expect(exporterReceipt.status).toBe("verified");
    expect(exporterReceipt.receiptStatus).toBe("verified");
    expect(exporterReceipt.verifiedStates).toEqual([
      "normal",
      "empty",
      "error",
      "permission",
    ]);
    expect(exporterReceipt.notApplicableStates).toEqual([]);
  });
});

// Real recorder regression: invokes the actual exported probe() + record() +
// save() JSON writer from shared-dev-trip-record.mjs (with only @playwright/test
// mocked so no browser or socket is created) and reads back the serialized JSON
// receipt from disk.
describe("real probe()/record() receipt serialization and mixed-result preservation", () => {
  async function runRealProbe(
    probeName: string,
    operation: Parameters<RealProbe>[1],
  ) {
    const originalCwd = process.cwd();
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const gitDir = resolve(
      originalCwd,
      execFileSync("git", ["rev-parse", "--git-dir"], {
        encoding: "utf8",
      }).trim(),
    );
    const tmpDir = mkdtempSync(join(tmpdir(), "agency-locale-recorder-"));
    const savedEnv: Record<string, string | undefined> = {};
    const fixture = {
      agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
      recordId: "mtr_fixture_recorder",
      orderId: "order_fixture_recorder",
      tripId: "trip_fixture_recorder",
      serviceDate: "2026-11-20",
    };
    const nextEnv: Record<string, string> = {
      GITHUB_ACTIONS: "true",
      GITHUB_SHA: headSha,
      EXPECTED_DEFINITION_SHA: headSha,
      EXPECTED_RUNTIME_SHA: headSha,
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DEV_GCP_REGION: "us-central1",
      AGENCY_SHARED_FIXTURE: JSON.stringify(fixture),
      GITHUB_RUN_ID: "9990001",
      GITHUB_RUN_ATTEMPT: "1",
      GIT_DIR: gitDir,
    };
    mkdirSync(join(tmpDir, ".artifacts", "agency-shared"), { recursive: true });
    writeFileSync(
      join(tmpDir, ".artifacts", "agency-shared", "runtime-before.json"),
      JSON.stringify({
        definitionSha: headSha,
        runtimeSha: headSha,
        services: {
          agency: { origin: CFG.origin },
        },
      }),
    );
    for (const [key, value] of Object.entries(nextEnv)) {
      savedEnv[key] = process.env[key];
      process.env[key] = value;
    }
    let caughtError: Error | null = null;
    const callsBefore = launchMock.mock.calls.length;
    try {
      process.chdir(tmpDir);
      try {
        await probe(probeName, operation);
      } catch (error) {
        caughtError = error as Error;
      }
      expect(launchMock.mock.calls.length).toBe(callsBefore + 1);
      const raw = readFileSync(
        join(tmpDir, ".artifacts", "agency-shared", `${probeName}.json`),
        "utf8",
      );
      return {
        serialized: JSON.parse(raw) as {
          status: string;
          pendingChecks?: string[];
          checks: Array<Record<string, unknown>>;
        },
        caughtError,
      };
    } finally {
      process.chdir(originalCwd);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it("never collapses mixed pending receipts to pass, keeps confirmed normal checks pass, and preserves not-applicable reasons", async () => {
    const homeEntry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "home",
    ) as PathEntry;
    const driversEntry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "drivers",
    ) as PathEntry;
    const tripRecordsEntry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "tripRecords",
    ) as PathEntry;

    const { serialized, caughtError } = await runRealProbe(
      "locale-mixed-regression",
      async (_browser, _cfg, record) => {
        // Record independent prerequisite checks in this same probe run.
        await record("anonymous:/login:en", async () => ({ locale: "en" }));
        await record("anonymous:/invite:zh", async () => ({ locale: "zh" }));
        for (const bounceCheck of REDIRECT_URI_BOUNCE_CHECKS) {
          await record(bounceCheck, async () => ({ noSessionCookie: true }));
        }
        await record(
          "matrix:login-redirect-uri-preserved-across-locale",
          async () => ({ status: "verified" }),
        );
        const { page: normalPage } = createShellPageStub({
          headings: {
            "/": { zh: MATRIX_COPY.zh.home, en: MATRIX_COPY.en.home },
            "/qualifications/drivers": {
              zh: MATRIX_COPY.zh.drivers,
              en: MATRIX_COPY.en.drivers,
            },
            "/trip-records": {
              zh: MATRIX_COPY.zh.tripRecords,
              en: MATRIX_COPY.en.tripRecords,
            },
            "/trip-records/exports": {
              zh: MATRIX_COPY.zh.tripExports,
              en: MATRIX_COPY.en.tripExports,
            },
          },
        });
        await record("viewer:matrix:tripRecords:en", () =>
          pathApplicable(
            normalPage,
            CFG,
            tripRecordsEntry,
            "en",
            createExpectImpl(),
          ),
        );
        await record("viewer:matrix:home:en", () =>
          pathApplicable(normalPage, CFG, homeEntry, "en", createExpectImpl()),
        );
        await record("viewer:matrix:drivers:en", () =>
          pathApplicable(
            normalPage,
            CFG,
            driversEntry,
            "en",
            createExpectImpl(),
          ),
        );
        const tripExportsEntry = AUTHENTICATED_PATHS.find(
          (candidate) => candidate.key === "tripExports",
        ) as PathEntry;
        await record("viewer:matrix:tripExports:en", () =>
          pathApplicable(
            normalPage,
            CFG,
            tripExportsEntry,
            "en",
            createExpectImpl(),
          ),
        );
        await record("anonymous:matrix:route-state:login:en", async () =>
          publicRouteStateReceipt("login", "en", record),
        );
        await record("anonymous:matrix:route-state:invite:zh", async () =>
          publicRouteStateReceipt("invite", "zh", record),
        );
        const { page: homePage } = createShellPageStub({ headings: {} });
        await record("viewer:matrix:route-state:home:en", () =>
          pathRouteStateReceipt(
            homePage,
            CFG,
            homeEntry,
            "en",
            createExpectImpl(),
            "viewer",
            record,
          ),
        );
        const { page: nonEmptyDriversPage } = createShellPageStub({
          headings: {
            "/qualifications/drivers": {
              zh: MATRIX_COPY.zh.drivers,
              en: MATRIX_COPY.en.drivers,
            },
          },
          apiGetHandler: (url) =>
            url.searchParams.get("windowDays") === "9999"
              ? {
                  status: 400,
                  body: { error: { code: "AGENCY_QUERY_INVALID" } },
                }
              : {
                  status: 200,
                  body: { data: { items: [{ driverId: "d1" }], total: 3 } },
                },
          alertText: MATRIX_COPY.en.queryInvalid,
        });
        await record("viewer:matrix:route-state:drivers:en", () =>
          pathRouteStateReceipt(
            nonEmptyDriversPage,
            CFG,
            driversEntry,
            "en",
            createExpectImpl(),
            "viewer",
            record,
          ),
        );
        const { page: viewerExportsPage } = createShellPageStub({
          headings: {
            "/trip-records/exports": {
              zh: MATRIX_COPY.zh.tripExports,
              en: MATRIX_COPY.en.tripExports,
            },
          },
          previewButtonBehavior: () => ({
            kind: "setAlert",
            text: MATRIX_COPY.en.tripExportsForbidden,
            httpStatus: 403,
            body: { error: { code: "MULTI_TAXI_EXPORT_FORBIDDEN" } },
          }),
        });
        await record("viewer:matrix:tripExports-forbidden:en", () =>
          exportForbiddenForViewer(
            viewerExportsPage,
            CFG,
            "en",
            createExpectImpl(),
          ),
        );
        await record("viewer:matrix:route-state:tripExports:en", () =>
          tripExportsRouteStateReceipt(
            viewerExportsPage,
            CFG,
            "viewer",
            "en",
            createExpectImpl(),
            record,
          ),
        );
      },
    );

    expect(caughtError).toBeNull();
    expect(serialized.status).toBe("pending");
    expect(serialized.pendingChecks).toEqual([
      "anonymous:matrix:route-state:login:en",
      "anonymous:matrix:route-state:invite:zh",
      "viewer:matrix:route-state:home:en",
      "viewer:matrix:route-state:drivers:en",
    ]);

    const byCheck = new Map(
      serialized.checks.map((item) => [item.check as string, item]),
    );
    // Confirmed normal heading check stays independent pass with no coverageGaps.
    expect(byCheck.get("viewer:matrix:tripRecords:en")).toMatchObject({
      status: "pass",
      routeState: "normal",
      stateStatus: "verified",
    });
    expect(byCheck.get("viewer:matrix:tripRecords:en")).not.toHaveProperty(
      "coverageGaps",
    );

    // Mixed receipts with pending items stay top-level "pending", never "pass".
    const homeCheck = byCheck.get("viewer:matrix:route-state:home:en")!;
    expect(homeCheck.status).toBe("pending");
    expect(homeCheck.receiptStatus).toBe("mixed-pending");
    expect(homeCheck.notApplicableStates).toEqual(["empty"]);
    expect(homeCheck.pendingStates).toEqual(["error"]);
    expect(
      (homeCheck.routeStates as Record<string, Record<string, unknown>>).empty,
    ).toMatchObject({
      status: "not-applicable",
      reason: "home-page-renders-no-data-table-or-list",
      sourceRef: "apps/agency-portal-web/app/page.tsx",
    });

    const driversCheck = byCheck.get("viewer:matrix:route-state:drivers:en")!;
    expect(driversCheck.status).toBe("pending");
    expect(driversCheck.pendingStates).toEqual(["empty", "permission"]);
    expect(
      (driversCheck.routeStates as Record<string, Record<string, unknown>>)
        .empty,
    ).toMatchObject({
      status: "pending",
      observedTotal: 3,
    });
    expect(
      (driversCheck.routeStates as Record<string, Record<string, unknown>>)
        .error,
    ).toMatchObject({
      status: "verified",
      apiStatus: 400,
    });

    // Verified + not-applicable (zero pending) keeps not-applicable explicit.
    const viewerExportsCheck = byCheck.get(
      "viewer:matrix:route-state:tripExports:en",
    )!;
    expect(viewerExportsCheck.status).toBe("pass");
    expect(viewerExportsCheck.receiptStatus).toBe(
      "verified-with-not-applicable",
    );
    expect(viewerExportsCheck.notApplicableStates).toEqual(["empty", "error"]);
    expect(
      (
        viewerExportsCheck.routeStates as Record<
          string,
          Record<string, unknown>
        >
      ).empty,
    ).toMatchObject({
      status: "not-applicable",
      sourceRef:
        "apps/api/src/modules/agency-access/agency-portal.controller.ts:59",
    });
  });

  it("propagates a real assertion failure as status=fail and rejects probe()", async () => {
    const operationsEntry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "operations",
    ) as PathEntry;
    const { serialized, caughtError } = await runRealProbe(
      "locale-fail-regression",
      async (_browser, _cfg, record) => {
        const { page } = createShellPageStub({
          headings: {
            "/reports/operations": {
              zh: MATRIX_COPY.zh.operations,
              en: MATRIX_COPY.en.operations,
            },
          },
          apiData: { items: [] },
          textNodeCounts: { [MATRIX_COPY.en.empty]: 1 }, // missing 2nd card empty
        });
        await record("viewer:matrix:route-state:operations:en", () =>
          pathRouteStateReceipt(
            page,
            CFG,
            operationsEntry,
            "en",
            createExpectImpl(),
            "viewer",
            record,
          ),
        );
      },
    );

    expect(caughtError?.message).toBe("probe-has-failed-checks");
    expect(serialized.status).toBe("fail");
    expect(serialized.checks[0]?.status).toBe("fail");
  });

  it("serializes all 11 manual §3.2 routes individually under the real probe()/record() writer", async () => {
    const headings: Record<string, Record<Locale, string>> = {
      "/": { zh: MATRIX_COPY.zh.home, en: MATRIX_COPY.en.home },
      "/qualifications/drivers": {
        zh: MATRIX_COPY.zh.drivers,
        en: MATRIX_COPY.en.drivers,
      },
      "/qualifications/vehicles": {
        zh: MATRIX_COPY.zh.vehicles,
        en: MATRIX_COPY.en.vehicles,
      },
      "/reports/complaints": {
        zh: MATRIX_COPY.zh.complaints,
        en: MATRIX_COPY.en.complaints,
      },
      "/reports/daily-dispatch": {
        zh: MATRIX_COPY.zh.dailyDispatch,
        en: MATRIX_COPY.en.dailyDispatch,
      },
      "/reports/operations": {
        zh: MATRIX_COPY.zh.operations,
        en: MATRIX_COPY.en.operations,
      },
      "/trip-records": {
        zh: MATRIX_COPY.zh.tripRecords,
        en: MATRIX_COPY.en.tripRecords,
      },
      [`/trip-records/${MISSING_RECORD_ID}`]: {
        zh: MATRIX_COPY.zh.tripRecordDetail,
        en: MATRIX_COPY.en.tripRecordDetail,
      },
      "/trip-records/exports": {
        zh: MATRIX_COPY.zh.tripExports,
        en: MATRIX_COPY.en.tripExports,
      },
    };
    const { serialized, caughtError } = await runRealProbe(
      "locale-all-11-routes",
      async (_browser, _cfg, record) => {
        await record("anonymous:/login:en", async () => ({ locale: "en" }));
        await record("anonymous:/invite:en", async () => ({ locale: "en" }));
        for (const bounceCheck of REDIRECT_URI_BOUNCE_CHECKS) {
          await record(bounceCheck, async () => ({ noSessionCookie: true }));
        }
        await record(
          "matrix:login-redirect-uri-preserved-across-locale",
          async () => ({ status: "verified" }),
        );
        await record("viewer:detail:en", async () => ({ locale: "en" }));
        await record("viewer:invalid:en", async () => ({ apiStatus: 400 }));
        await record("viewer:window:en", async () => ({ apiStatus: 400 }));
        const { page: normalPage } = createShellPageStub({ headings });
        for (const entry of AUTHENTICATED_PATHS) {
          await record(`viewer:matrix:${entry.key}:en`, () =>
            pathApplicable(normalPage, CFG, entry, "en", createExpectImpl()),
          );
        }
        for (const routeKey of ["login", "invite"] as const) {
          await record(
            `anonymous:matrix:route-state:${routeKey}:en`,
            async () => publicRouteStateReceipt(routeKey, "en", record),
          );
        }
        for (const entry of AUTHENTICATED_PATHS) {
          if (entry.key === "tripExports") continue;
          const emptyCount = entry.key === "operations" ? 2 : 1;
          const { page } = createShellPageStub({
            headings,
            apiGetHandler: (url) => {
              const isError =
                url.searchParams.get("windowDays") === "9999" ||
                url.searchParams.get("periodMonthFrom") === "2099-13" ||
                url.searchParams.get("serviceDateFrom") === "2099-01-05" ||
                url.searchParams.get("month") === "2099-13";
              return isError
                ? {
                    status: 400,
                    body: { error: { code: "AGENCY_QUERY_INVALID" } },
                  }
                : {
                    status: 200,
                    body: {
                      data: { items: [], total: 0, page: 1, page_size: 50 },
                    },
                  };
            },
            textNodeCounts: { [MATRIX_COPY.en.empty]: emptyCount },
            alertText: MATRIX_COPY.en.queryInvalid,
          });
          await record(`viewer:matrix:route-state:${entry.key}:en`, () =>
            pathRouteStateReceipt(
              page,
              CFG,
              entry,
              "en",
              createExpectImpl(),
              "viewer",
              record,
            ),
          );
        }
        const { page: detailPage } = createShellPageStub({
          headings,
          apiGetHandler: () => ({
            status: 404,
            body: {
              error: {
                code: "AGENCY_TRIP_RECORD_NOT_FOUND",
                message: "Trip record was not found.",
              },
            },
          }),
          alertText: MATRIX_COPY.en.detailNotFound,
        });
        await record("viewer:matrix:route-state:tripRecordDetail:en", () =>
          tripRecordDetailRouteStateReceipt(
            detailPage,
            CFG,
            "viewer",
            "en",
            createExpectImpl(),
            record,
          ),
        );
        const { page: exportsPage } = createShellPageStub({
          headings,
          previewButtonBehavior: () => ({
            kind: "setAlert",
            text: MATRIX_COPY.en.tripExportsForbidden,
            httpStatus: 403,
            body: { error: { code: "MULTI_TAXI_EXPORT_FORBIDDEN" } },
          }),
        });
        await record("viewer:matrix:tripExports-forbidden:en", () =>
          exportForbiddenForViewer(exportsPage, CFG, "en", createExpectImpl()),
        );
        await record("viewer:matrix:route-state:tripExports:en", () =>
          tripExportsRouteStateReceipt(
            exportsPage,
            CFG,
            "viewer",
            "en",
            createExpectImpl(),
            record,
          ),
        );
      },
    );

    expect(caughtError).toBeNull();
    const receipts = serialized.checks.filter((item) =>
      String(item.check).includes(":matrix:route-state:"),
    );
    expect(receipts).toHaveLength(11);
    expect(receipts.map((item) => item.routeKey)).toEqual(
      ALL_MATRIX_PATHS.map((entry) => entry.key),
    );
    expect(serialized.status).toBe("pending");
    expect(serialized.pendingChecks).toHaveLength(10);
  });

  it("keeps probe status pass when only verified and verified-with-not-applicable receipts and passing sources are recorded", async () => {
    let viewerForbiddenPreviewClicks = 0;
    const { serialized, caughtError } = await runRealProbe(
      "locale-verified-only",
      async (_browser, _cfg, record) => {
        const tripExportsEntry = AUTHENTICATED_PATHS.find(
          (candidate) => candidate.key === "tripExports",
        ) as PathEntry;
        await record("matrix:redirect-uri-bounce:tripExports", async () => ({
          noSessionCookie: true,
        }));
        const { page: viewerPage } = createShellPageStub({
          headings: {
            "/trip-records/exports": {
              zh: MATRIX_COPY.zh.tripExports,
              en: MATRIX_COPY.en.tripExports,
            },
          },
          previewButtonBehavior: () => {
            viewerForbiddenPreviewClicks += 1;
            return {
              kind: "setAlert",
              text: MATRIX_COPY.en.tripExportsForbidden,
              httpStatus: 403,
              body: { error: { code: "MULTI_TAXI_EXPORT_FORBIDDEN" } },
            };
          },
        });
        await record("viewer:matrix:tripExports:en", () =>
          pathApplicable(
            viewerPage,
            CFG,
            tripExportsEntry,
            "en",
            createExpectImpl(),
          ),
        );
        await record("viewer:matrix:tripExports-forbidden:en", () =>
          exportForbiddenForViewer(viewerPage, CFG, "en", createExpectImpl()),
        );
        await record("viewer:matrix:route-state:tripExports:en", () =>
          tripExportsRouteStateReceipt(
            viewerPage,
            CFG,
            "viewer",
            "en",
            createExpectImpl(),
            record,
          ),
        );
        const { page: exporterPage } = createShellPageStub({
          headings: {
            "/trip-records/exports": {
              zh: MATRIX_COPY.zh.tripExports,
              en: MATRIX_COPY.en.tripExports,
            },
          },
          previewButtonBehavior: (url) =>
            url.searchParams.has("month")
              ? {
                  kind: "setAlert",
                  text: MATRIX_COPY.en.queryInvalid,
                  httpStatus: 400,
                  body: { error: { code: "AGENCY_QUERY_INVALID" } },
                }
              : {
                  kind: "setText",
                  text: MATRIX_COPY.en.previewCountZero,
                  httpStatus: 201,
                  body: { data: { record_count: 0 } },
                },
        });
        await record("exporter:matrix:tripExports:en", () =>
          pathApplicable(
            exporterPage,
            CFG,
            tripExportsEntry,
            "en",
            createExpectImpl(),
          ),
        );
        await record("exporter:matrix:route-state:tripExports:en", () =>
          tripExportsRouteStateReceipt(
            exporterPage,
            CFG,
            "exporter",
            "en",
            createExpectImpl(),
            record,
          ),
        );
      },
    );

    // viewer:matrix:route-state:tripExports:en reused viewer:matrix:tripExports-forbidden:en
    // without duplicating the preview button click.
    expect(viewerForbiddenPreviewClicks).toBe(1);
    expect(caughtError).toBeNull();
    expect(serialized.status).toBe("pass");
    expect(serialized.pendingChecks).toBeUndefined();
    const byCheck = new Map(
      serialized.checks.map((item) => [item.check as string, item]),
    );
    expect(
      byCheck.get("viewer:matrix:route-state:tripExports:en"),
    ).toMatchObject({
      status: "pass",
      receiptStatus: "verified-with-not-applicable",
      notApplicableStates: ["empty", "error"],
    });
    expect(
      byCheck.get("exporter:matrix:route-state:tripExports:en"),
    ).toMatchObject({
      status: "pass",
      receiptStatus: "verified",
      notApplicableStates: [],
    });
  });

  it("buildRouteStateReceipt rejects unknown state statuses and unverified coveredBy claims", () => {
    expect(() =>
      buildRouteStateReceipt({
        routeKey: "home",
        path: "/",
        locale: "en",
        role: "viewer",
        routeStates: {
          normal: { status: "verified" },
          empty: { status: "applicable" },
          error: { status: "pending" },
          permission: { status: "verified" },
        },
      }),
    ).toThrow("invalid-route-state-empty");

    expect(() =>
      buildRouteStateReceipt({
        routeKey: "invite",
        path: "/invite",
        locale: "zh",
        role: "anonymous",
        routeStates: {
          normal: { status: "pending" },
          empty: { status: "not-applicable" },
          error: {
            status: "verified",
            coveredBy: "anonymous:/invite:zh",
          },
          permission: { status: "not-applicable" },
        },
      }),
    ).toThrow("unverified-covered-by-error");

    expect(() =>
      buildRouteStateReceipt({
        routeKey: "invite",
        path: "/invite",
        locale: "zh",
        role: "anonymous",
        routeStates: {
          normal: { status: "pending" },
          empty: { status: "not-applicable" },
          error: {
            status: "verified",
            coveredBy: "anonymous:/invite:zh",
            sourceChecks: [
              {
                check: "anonymous:/invite:zh",
                status: "fail",
                reason: "missing-token-alert-absent",
              },
            ],
          },
          permission: { status: "not-applicable" },
        },
      }),
    ).toThrow("unverified-covered-by-error");

    expect(() =>
      buildRouteStateReceipt({
        routeKey: "tripExports",
        path: "/trip-records/exports",
        locale: "en",
        role: "exporter",
        routeStates: {
          normal: { status: "verified" },
          empty: { status: "verified" },
          error: { status: "verified" },
          permission: {
            status: "verified",
            coveredBy: "viewer:matrix:route-state:tripExports:en",
            sourceChecks: [
              {
                check: "viewer:matrix:route-state:tripExports:en",
                status: "pass",
              },
            ],
          },
        },
      }),
    ).toThrow("unverified-covered-by-permission");
  });

  // Exact offline regression for 1405-agency-real-recorder-failed-reference.json:
  // when anonymous:/invite:zh fails inside the real recorder, the invite receipt
  // MUST NOT serialize error as verified or missingTokenAlertVerified=true.
  it("reproduces and blocks the failed anonymous:/invite:zh reference from serializing as verified on disk", async () => {
    const { serialized, caughtError } = await runRealProbe(
      "locale-failed-invite-repro",
      async (_browser, _cfg, record) => {
        await record("anonymous:/invite:zh", async () => {
          probeCheck(false, "missing-token-alert-absent");
          return {};
        });
        await record("anonymous:matrix:route-state:invite:zh", async () =>
          publicRouteStateReceipt("invite", "zh", record),
        );
      },
    );

    expect(caughtError?.message).toBe("probe-has-failed-checks");
    expect(serialized.status).toBe("fail");
    const byCheck = new Map(
      serialized.checks.map((item) => [item.check as string, item]),
    );
    expect(byCheck.get("anonymous:/invite:zh")).toEqual({
      check: "anonymous:/invite:zh",
      status: "fail",
      reason: "missing-token-alert-absent",
      failureOrigin: "independent",
      startedOffsetMs: expect.any(Number),
      durationMs: expect.any(Number),
    });
    const receipt = byCheck.get("anonymous:matrix:route-state:invite:zh")!;
    expect(receipt.status).toBe("fail");
    expect(receipt.receiptStatus).toBe("mixed-fail");
    expect(receipt.failedStates).toEqual(["error"]);
    expect(receipt.pendingStates).toEqual(["normal"]);
    expect(receipt.notApplicableStates).toEqual(["empty", "permission"]);
    expect(receipt.verifiedStates).toEqual([]);
    const routeStates = receipt.routeStates as Record<
      string,
      Record<string, unknown>
    >;
    expect(routeStates.error).toEqual({
      path: "/invite",
      locale: "zh",
      routeState: "error",
      status: "fail",
      coveredBy: "anonymous:/invite:zh",
      missingTokenAlertVerified: false,
      doesNotSatisfyRealInviteAcceptance: true,
      sourceRef: "apps/agency-portal-web/app/invite/page.tsx:68-70",
      reason: "source-check-failed",
      sourceChecks: [
        {
          check: "anonymous:/invite:zh",
          status: "fail",
          reason: "missing-token-alert-absent",
        },
      ],
    });
    expect(routeStates.normal).toMatchObject({
      status: "pending",
      trackedBy: "matrix:real-oauth-invite-smtp-round-trip",
    });
    expect(routeStates.empty).toMatchObject({
      status: "not-applicable",
      sourceRef: "apps/agency-portal-web/app/invite/page.tsx",
    });
    expect(routeStates.permission).toMatchObject({
      status: "not-applicable",
      sourceRef: "apps/agency-portal-web/app/invite/page.tsx",
    });
  });

  it("refuses to serialize missing/unexecuted coveredBy sources as verified and fails the probe safely", async () => {
    const { serialized, caughtError } = await runRealProbe(
      "locale-missing-source-repro",
      async (_browser, _cfg, record) => {
        await record("anonymous:matrix:route-state:invite:zh", async () =>
          publicRouteStateReceipt("invite", "zh", record),
        );
      },
    );

    expect(caughtError?.message).toBe("probe-has-failed-checks");
    expect(serialized.status).toBe("fail");
    const receipt = serialized.checks[0]!;
    expect(receipt.status).toBe("fail");
    expect(receipt.receiptStatus).toBe("mixed-unobserved");
    expect(receipt.unobservedStates).toEqual(["error"]);
    expect(receipt.verifiedStates).toEqual([]);
    expect(receipt.pendingStates).toEqual(["normal"]);
    expect(receipt.notApplicableStates).toEqual(["empty", "permission"]);
    const errorState = (
      receipt.routeStates as Record<string, Record<string, unknown>>
    ).error!;
    expect(errorState.status).toBe("unobserved");
    expect(errorState.missingTokenAlertVerified).toBe(false);
    expect(errorState.reason).toBe("source-check-not-executed");
    expect(errorState.sourceChecks).toEqual([
      {
        check: "anonymous:/invite:zh",
        status: "not-executed",
        reason: "source-check-not-executed",
      },
    ]);
  });

  it("propagates a pending coveredBy source as pending without marking verified or failing", async () => {
    const { serialized, caughtError } = await runRealProbe(
      "locale-pending-source-repro",
      async (_browser, _cfg, record) => {
        await record("anonymous:/invite:zh", async () => ({
          status: "pending",
          reason: "invite-probe-deferred",
        }));
        await record("anonymous:matrix:route-state:invite:zh", async () =>
          publicRouteStateReceipt("invite", "zh", record),
        );
      },
    );

    expect(caughtError).toBeNull();
    expect(serialized.status).toBe("pending");
    expect(serialized.pendingChecks).toEqual([
      "anonymous:/invite:zh",
      "anonymous:matrix:route-state:invite:zh",
    ]);
    const receipt = serialized.checks[1]!;
    expect(receipt.status).toBe("pending");
    expect(receipt.receiptStatus).toBe("mixed-pending");
    expect(receipt.pendingStates).toEqual(["normal", "error"]);
    expect(receipt.failedStates).toEqual([]);
    expect(receipt.unobservedStates).toEqual([]);
    const errorState = (
      receipt.routeStates as Record<string, Record<string, unknown>>
    ).error!;
    expect(errorState.status).toBe("pending");
    expect(errorState.missingTokenAlertVerified).toBe(false);
    expect(errorState.sourceChecks).toEqual([
      {
        check: "anonymous:/invite:zh",
        status: "pending",
        reason: "invite-probe-deferred",
      },
    ]);
  });

  it("enforces all-pass multi-reference semantics on operations, login, path receipts, detail, and tripExports while keeping normal entries independent", async () => {
    const operationsEntry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "operations",
    ) as PathEntry;
    const tripRecordsEntry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "tripRecords",
    ) as PathEntry;

    const { serialized, caughtError } = await runRealProbe(
      "locale-multi-ref-and-subcase-repro",
      async (_browser, _cfg, record) => {
        // 1. Login: normal passes (2/2), permission fails because 1 of 9 bounces fails.
        await record("anonymous:/login:zh", async () => ({ locale: "zh" }));
        await record(
          "matrix:login-redirect-uri-preserved-across-locale",
          async () => ({ status: "verified" }),
        );
        for (const bounceCheck of REDIRECT_URI_BOUNCE_CHECKS) {
          if (bounceCheck === "matrix:redirect-uri-bounce:tripRecords") {
            await record(bounceCheck, async () => {
              probeCheck(false, "redirect-bounce-uri-mismatch");
              return {};
            });
          } else {
            await record(bounceCheck, async () => ({ noSessionCookie: true }));
          }
        }
        await record("anonymous:matrix:route-state:login:zh", async () =>
          publicRouteStateReceipt("login", "zh", record),
        );

        // 2. Operations: normal passes, invalid passes, window fails -> dualCardAlertsVerified=false.
        const { page: opsPage } = createShellPageStub({
          headings: {
            "/reports/operations": {
              zh: MATRIX_COPY.zh.operations,
              en: MATRIX_COPY.en.operations,
            },
          },
          apiData: { items: [] },
          textNodeCounts: { [MATRIX_COPY.en.empty]: 2 },
        });
        await record("viewer:matrix:operations:en", () =>
          pathApplicable(
            opsPage,
            CFG,
            operationsEntry,
            "en",
            createExpectImpl(),
          ),
        );
        await record("viewer:invalid:en", async () => ({ apiStatus: 400 }));
        await record("viewer:window:en", async () => {
          probeCheck(false, "report-rejection-code");
          return {};
        });
        await record("viewer:matrix:route-state:operations:en", () =>
          pathRouteStateReceipt(
            opsPage,
            CFG,
            operationsEntry,
            "en",
            createExpectImpl(),
            "viewer",
            record,
          ),
        );

        // 3. TripRecords: normal entry passes independently, bounce failed -> permission=fail,
        // verifiedSubcases=[], failedSubcases populated, pendingSubcases preserved.
        const { page: tripRecordsPage } = createShellPageStub({
          headings: {
            "/trip-records": {
              zh: MATRIX_COPY.zh.tripRecords,
              en: MATRIX_COPY.en.tripRecords,
            },
          },
          apiGetHandler: (url) =>
            url.searchParams.has("month")
              ? {
                  status: 400,
                  body: { error: { code: "AGENCY_QUERY_INVALID" } },
                }
              : {
                  status: 200,
                  body: {
                    data: { items: [], total: 0, page: 1, page_size: 50 },
                  },
                },
          textNodeCounts: { [MATRIX_COPY.en.empty]: 1 },
          alertText: MATRIX_COPY.en.queryInvalid,
        });
        await record("viewer:matrix:tripRecords:en", () =>
          pathApplicable(
            tripRecordsPage,
            CFG,
            tripRecordsEntry,
            "en",
            createExpectImpl(),
          ),
        );
        await record("viewer:matrix:route-state:tripRecords:en", () =>
          pathRouteStateReceipt(
            tripRecordsPage,
            CFG,
            tripRecordsEntry,
            "en",
            createExpectImpl(),
            "viewer",
            record,
          ),
        );

        // 4. TripRecordDetail: viewer:detail:en failed -> normal=fail while direct 404 error=verified.
        await record("viewer:detail:en", async () => {
          probeCheck(false, "detail-locale-refresh-sha");
          return {};
        });
        const { page: detailPage } = createShellPageStub({
          headings: {
            [`/trip-records/${MISSING_RECORD_ID}`]: {
              zh: MATRIX_COPY.zh.tripRecordDetail,
              en: MATRIX_COPY.en.tripRecordDetail,
            },
          },
          apiGetHandler: () => ({
            status: 404,
            body: {
              error: {
                code: "AGENCY_TRIP_RECORD_NOT_FOUND",
                message: "Trip record was not found.",
              },
            },
          }),
          alertText: MATRIX_COPY.en.detailNotFound,
        });
        await record("viewer:matrix:route-state:tripRecordDetail:en", () =>
          tripRecordDetailRouteStateReceipt(
            detailPage,
            CFG,
            "viewer",
            "en",
            createExpectImpl(),
            record,
          ),
        );

        // 5. TripExports: viewer:matrix:tripExports-forbidden:en never ran (e.g. viewer skipped),
        // even if a fake passing viewer receipt existed -> exporter permission MUST be unobserved!
        await record("exporter:matrix:tripExports:en", async () => ({
          routeState: "normal",
        }));
        const { page: exporterPage } = createShellPageStub({
          headings: {
            "/trip-records/exports": {
              zh: MATRIX_COPY.zh.tripExports,
              en: MATRIX_COPY.en.tripExports,
            },
          },
          previewButtonBehavior: (url) =>
            url.searchParams.has("month")
              ? {
                  kind: "setAlert",
                  text: MATRIX_COPY.en.queryInvalid,
                  httpStatus: 400,
                  body: { error: { code: "AGENCY_QUERY_INVALID" } },
                }
              : {
                  kind: "setText",
                  text: MATRIX_COPY.en.previewCountZero,
                  httpStatus: 201,
                  body: { data: { record_count: 0 } },
                },
        });
        await record("exporter:matrix:route-state:tripExports:en", () =>
          tripExportsRouteStateReceipt(
            exporterPage,
            CFG,
            "exporter",
            "en",
            createExpectImpl(),
            record,
          ),
        );
      },
    );

    expect(caughtError?.message).toBe("probe-has-failed-checks");
    expect(serialized.status).toBe("fail");
    const byCheck = new Map(
      serialized.checks.map((item) => [item.check as string, item]),
    );

    // Independent normal entries remain pass.
    expect(byCheck.get("viewer:matrix:operations:en")?.status).toBe("pass");
    expect(byCheck.get("viewer:matrix:tripRecords:en")?.status).toBe("pass");

    // Login: normal verified (2/2), permission failed (1 of 9 bounces failed).
    const loginReceipt = byCheck.get("anonymous:matrix:route-state:login:zh")!;
    expect(loginReceipt.status).toBe("fail");
    expect(loginReceipt.stateStatuses).toEqual({
      normal: "verified",
      empty: "not-applicable",
      error: "pending",
      permission: "fail",
    });

    // Operations: error failed because 1 of 2 rejection checks failed; 503 pending preserved.
    const opsReceipt = byCheck.get("viewer:matrix:route-state:operations:en")!;
    expect(opsReceipt.status).toBe("fail");
    expect(opsReceipt.stateStatuses).toEqual({
      normal: "verified",
      empty: "verified",
      error: "fail",
      permission: "pending",
    });
    const opsError = (
      opsReceipt.routeStates as Record<string, Record<string, unknown>>
    ).error!;
    expect(opsError.dualCardAlertsVerified).toBe(false);
    expect(opsError.sourceChecks).toEqual([
      { check: "viewer:invalid:en", status: "pass" },
      {
        check: "viewer:window:en",
        status: "fail",
        reason: "report-rejection-code",
      },
    ]);
    expect(opsError.pendingSubcases).toHaveLength(1);

    // TripRecords: bounce failed -> permission=fail, verifiedSubcases empty, 403 pending preserved.
    const tripRecordsReceipt = byCheck.get(
      "viewer:matrix:route-state:tripRecords:en",
    )!;
    expect(tripRecordsReceipt.status).toBe("fail");
    expect(tripRecordsReceipt.stateStatuses).toEqual({
      normal: "verified",
      empty: "verified",
      error: "verified",
      permission: "fail",
    });
    const tripRecordsPerm = (
      tripRecordsReceipt.routeStates as Record<string, Record<string, unknown>>
    ).permission!;
    expect(tripRecordsPerm.verifiedSubcases).toEqual([]);
    expect(tripRecordsPerm.failedSubcases).toEqual([
      expect.objectContaining({
        subcase: "unauthenticated-redirect-uri-bounce",
        status: "fail",
        coveredBy: "matrix:redirect-uri-bounce:tripRecords",
      }),
    ]);
    expect(tripRecordsPerm.pendingSubcases).toHaveLength(1);

    // TripRecordDetail: normal failed, direct 404 error still verified.
    const detailReceipt = byCheck.get(
      "viewer:matrix:route-state:tripRecordDetail:en",
    )!;
    expect(detailReceipt.status).toBe("fail");
    expect(detailReceipt.stateStatuses).toEqual({
      normal: "fail",
      empty: "not-applicable",
      error: "verified",
      permission: "pending",
    });

    // Exporter tripExports: viewer 403 never executed -> permission unobserved, receipt fail.
    const exporterReceipt = byCheck.get(
      "exporter:matrix:route-state:tripExports:en",
    )!;
    expect(exporterReceipt.status).toBe("fail");
    expect(exporterReceipt.stateStatuses).toEqual({
      normal: "verified",
      empty: "verified",
      error: "verified",
      permission: "unobserved",
    });
    const exporterPerm = (
      exporterReceipt.routeStates as Record<string, Record<string, unknown>>
    ).permission!;
    expect(exporterPerm.sourceChecks).toEqual([
      { check: "matrix:redirect-uri-bounce:tripExports", status: "pass" },
      {
        check: "viewer:matrix:tripExports-forbidden:en",
        status: "not-executed",
        reason: "source-check-not-executed",
      },
    ]);
  });

  // End-to-end offline replay through the exact shared-dev-locale.mjs main()
  // -> probe() -> publicEntries() -> unauthenticatedPathMatrix() -> save() ->
  // readFileSync() path with only @playwright/test mocked.
  it("replays shared-dev-locale.mjs main() offline and marks invite:zh receipt error fail when anonymous:/invite:zh fails", async () => {
    const originalCwd = process.cwd();
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const gitDir = resolve(
      originalCwd,
      execFileSync("git", ["rev-parse", "--git-dir"], {
        encoding: "utf8",
      }).trim(),
    );
    const tmpDir = mkdtempSync(join(tmpdir(), "agency-locale-main-repro-"));
    const savedEnv: Record<string, string | undefined> = {};
    const fixture = {
      agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
      recordId: "mtr_fixture_main",
      orderId: "order_fixture_main",
      tripId: "trip_fixture_main",
      serviceDate: "2026-11-20",
    };
    const nextEnv: Record<string, string | undefined> = {
      GITHUB_ACTIONS: "true",
      GITHUB_SHA: headSha,
      EXPECTED_DEFINITION_SHA: headSha,
      EXPECTED_RUNTIME_SHA: headSha,
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DEV_GCP_REGION: "us-central1",
      AGENCY_SHARED_FIXTURE: JSON.stringify(fixture),
      GITHUB_RUN_ID: "9990002",
      GITHUB_RUN_ATTEMPT: "1",
      GIT_DIR: gitDir,
      OPS_DEV_TEST_INVITEE_EMAIL: undefined,
      OPS_DEV_AGENCY_VIEWER_PASSWORD: undefined,
      OPS_DEV_AGENCY_EXPORTER_PASSWORD: undefined,
      AGENCY_ID_TOKEN: undefined,
    };
    mkdirSync(join(tmpDir, ".artifacts", "agency-shared"), { recursive: true });
    writeFileSync(
      join(tmpDir, ".artifacts", "agency-shared", "runtime-before.json"),
      JSON.stringify({
        definitionSha: headSha,
        runtimeSha: headSha,
        services: { agency: { origin: CFG.origin } },
      }),
    );
    for (const [key, value] of Object.entries(nextEnv)) {
      savedEnv[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }

    const createPublicPageStub = () => {
      let currentUrl = new URL(CFG.origin);
      let activeLocale: Locale = "zh";
      const page: Record<string, unknown> = {
        url: () => currentUrl.toString(),
        goto: async (target: string) => {
          const requested = new URL(target);
          if (
            requested.pathname !== "/login" &&
            requested.pathname !== "/invite"
          ) {
            currentUrl = new URL(
              `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
              CFG.origin,
            );
          } else {
            currentUrl = requested;
          }
          return {
            status: () => 200,
            headers: () => ({ "x-drts-candidate-sha": headSha }),
          };
        },
        reload: async () => ({
          status: () => 200,
          headers: () => ({ "x-drts-candidate-sha": headSha }),
        }),
        request: {
          get: async (target: string) => {
            const requested = new URL(target);
            if (
              requested.pathname !== "/login" &&
              requested.pathname !== "/invite"
            ) {
              return {
                status: () => 307,
                headers: () => ({
                  location: `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
                }),
              };
            }
            return { status: () => 200, headers: () => ({}) };
          },
        },
        setViewportSize: async () => {},
        waitForTimeout: async () => {},
        keyboard: { press: async () => {} },
        evaluate: async () => true,
        context: () => ({
          addCookies: async (
            cookies: Array<{ name: string; value: string }>,
          ) => {
            if (cookies.some((c) => c.name === "drts-locale-v2")) {
              activeLocale = "zh";
            }
          },
        }),
        locator: (selector: string) => {
          if (selector === "html") {
            return {
              __attr: () => toHtmlLang(activeLocale),
              getAttribute: async (attr: string) =>
                attr === "lang" ? toHtmlLang(activeLocale) : null,
            };
          }
          if (selector === "main") {
            return {
              getByRole: (role: string) => {
                if (role !== "alert") return { __count: () => 0 };
                // Reproduce exact failure: /invite in zh misses the invalid-invite alert,
                // while /invite in en renders the expected invalid-invite alert.
                if (
                  currentUrl.pathname === "/invite" &&
                  activeLocale === "zh"
                ) {
                  return {
                    __text: () => null,
                  };
                }
                if (
                  currentUrl.pathname === "/invite" &&
                  activeLocale === "en"
                ) {
                  return {
                    __text: () =>
                      "Invalid invitation link. Please contact the platform administrator.",
                  };
                }
                return { __text: () => null };
              },
            };
          }
          return {};
        },
        getByRole: (
          role: string,
          opts?: { name?: string | RegExp; exact?: boolean },
        ) => {
          const name = opts?.name;
          if (role === "button") {
            if (
              name === "切換語言至 English" ||
              name === "Switch language to Traditional Chinese"
            ) {
              return {
                click: async () => {
                  activeLocale = name === "切換語言至 English" ? "en" : "zh";
                },
              };
            }
            return {
              focus: async () => {},
              evaluate: async () => ({
                focused: true,
                visible: true,
                inViewport: true,
              }),
            };
          }
          if (role === "heading") {
            const expectedHeading =
              currentUrl.pathname === "/login"
                ? MATRIX_COPY[activeLocale].loginTitle
                : MATRIX_COPY[activeLocale].inviteTitle;
            return { __matches: name === expectedHeading };
          }
          if (role === "link") {
            if (currentUrl.pathname === "/login") {
              const redirectUri =
                currentUrl.searchParams.get("redirect_uri") ?? "/";
              return {
                getAttribute: async () =>
                  `/api/auth/agency/login?redirect_uri=${encodeURIComponent(redirectUri)}`,
              };
            }
            if (currentUrl.pathname === "/invite") {
              const token = currentUrl.searchParams.get("token");
              return {
                getAttribute: async () =>
                  token ? `/api/auth/agency/login?token=${token}` : null,
              };
            }
            return { getAttribute: async () => null };
          }
          return {};
        },
      };
      return page;
    };

    launchMock.mockImplementationOnce(async () => ({
      newContext: async () => ({
        setDefaultTimeout: () => {},
        setDefaultNavigationTimeout: () => {},
        newPage: async () => createPublicPageStub(),
        close: async () => {},
      }),
      close: async () => {},
    }));

    let caughtError: Error | null = null;
    try {
      process.chdir(tmpDir);
      try {
        await runLocaleProbeMain();
      } catch (error) {
        caughtError = error as Error;
      }
      const raw = readFileSync(
        join(tmpDir, ".artifacts", "agency-shared", "locale.json"),
        "utf8",
      );
      const serialized = JSON.parse(raw) as {
        status: string;
        checks: Array<Record<string, unknown>>;
      };
      expect(caughtError?.message).toBe("probe-has-failed-checks");
      expect(serialized.status).toBe("fail");

      const byCheck = new Map(
        serialized.checks.map((item) => [item.check as string, item]),
      );
      expect(byCheck.get("anonymous:/invite:zh")).toEqual({
        check: "anonymous:/invite:zh",
        status: "fail",
        reason: PROBE_FAILURE_CODES.TEXT_MISMATCH,
        failureOrigin: "independent",
        startedOffsetMs: expect.any(Number),
        durationMs: expect.any(Number),
      });
      expect(byCheck.get("anonymous:/invite:en")?.status).toBe("pass");

      // Failed anonymous:/invite:zh -> invite:zh receipt error is fail (never verified).
      const inviteZhReceipt = byCheck.get(
        "anonymous:matrix:route-state:invite:zh",
      )!;
      expect(inviteZhReceipt.status).toBe("fail");
      expect(inviteZhReceipt.failureOrigin).toBe("cascading");
      expect(inviteZhReceipt.cascadedFrom).toEqual(["anonymous:/invite:zh"]);
      expect(
        (inviteZhReceipt.routeStates as Record<string, Record<string, unknown>>)
          .error,
      ).toMatchObject({
        status: "fail",
        coveredBy: "anonymous:/invite:zh",
        missingTokenAlertVerified: false,
        reason: "source-check-failed",
        sourceChecks: [
          {
            check: "anonymous:/invite:zh",
            status: "fail",
            reason: PROBE_FAILURE_CODES.TEXT_MISMATCH,
          },
        ],
      });

      // Passing anonymous:/invite:en -> invite:en receipt error stays verified.
      const inviteEnReceipt = byCheck.get(
        "anonymous:matrix:route-state:invite:en",
      )!;
      expect(inviteEnReceipt.status).toBe("pending");
      expect(
        (inviteEnReceipt.routeStates as Record<string, Record<string, unknown>>)
          .error,
      ).toMatchObject({
        status: "verified",
        coveredBy: "anonymous:/invite:en",
        missingTokenAlertVerified: true,
      });

      // Passing login + all 9 bounces -> login:zh normal/permission stay verified.
      const loginZhReceipt = byCheck.get(
        "anonymous:matrix:route-state:login:zh",
      )!;
      expect(loginZhReceipt.status).toBe("pending");
      expect(loginZhReceipt.stateStatuses).toEqual({
        normal: "verified",
        empty: "not-applicable",
        error: "pending",
        permission: "verified",
      });

      // Both role logins fail offline (no real credentials), so none of the
      // 36 authenticated route-state receipts exist in this run; the §3.2
      // full-set completeness gate added at the end of main() must locate
      // that gap instead of only counting how many route-state receipts
      // happened to be produced, and it must never claim the denominator is
      // satisfied on a run this incomplete.
      const completenessCheck = byCheck.get(
        "matrix:route-state-receipt-completeness",
      )!;
      expect(completenessCheck.status).toBe("fail");
      expect(completenessCheck.missingLabels).toHaveLength(36);
      expect(
        (completenessCheck.missingLabels as string[]).every(
          (label) =>
            label.startsWith("viewer:") || label.startsWith("exporter:"),
        ),
      ).toBe(true);
      expect(completenessCheck.duplicateLabels).toEqual([]);
    } finally {
      process.chdir(originalCwd);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("verifyRouteStateReceiptSet §3.2 full-set completeness gate", () => {
  // Minimal always-valid routeStates (all 4 required states "not-applicable")
  // built through the real buildRouteStateReceipt(), so these fixtures carry
  // genuine receipt shape without needing a page/browser stub. Individual
  // route content (empty/error/permission correctness per path) is already
  // covered by the other describe blocks in this file; this block tests only
  // whether the SET of 40 receipts a run produced is complete, unique and
  // correctly tagged.
  function syntheticState(
    path: string,
    locale: Locale,
    routeState: RouteStateName,
  ) {
    return {
      path,
      locale,
      routeState,
      status: "not-applicable" as const,
      reason: "synthetic-completeness-fixture",
      sourceRef: "test-fixture",
    };
  }

  function toRecordedStatus(factsStatus: string | undefined): string {
    return factsStatus === "fail"
      ? "fail"
      : factsStatus === "pending"
        ? "pending"
        : "pass";
  }

  function buildFullSyntheticChecks(): Array<Record<string, unknown>> {
    return EXPECTED_ROUTE_STATE_RECEIPTS.map((expected) => {
      const receipt = buildRouteStateReceipt({
        routeKey: expected.routeKey,
        path: expected.path,
        locale: expected.locale,
        role: expected.role,
        routeStates: {
          normal: syntheticState(expected.path, expected.locale, "normal"),
          empty: syntheticState(expected.path, expected.locale, "empty"),
          error: syntheticState(expected.path, expected.locale, "error"),
          permission: syntheticState(
            expected.path,
            expected.locale,
            "permission",
          ),
        },
      });
      return {
        check: expected.label,
        ...receipt,
        status: toRecordedStatus(receipt.status),
      };
    });
  }

  it("confirms the official §3.2 denominator: 2 public paths × 2 locales + 9 authenticated paths × 2 roles × 2 locales = 40", () => {
    expect(EXPECTED_ROUTE_STATE_RECEIPTS).toHaveLength(40);
    expect(
      new Set(EXPECTED_ROUTE_STATE_RECEIPTS.map((e) => e.label)).size,
    ).toBe(40);
  });

  it("verifies a complete, uniquely-tagged 40-receipt set as the full denominator, without upgrading or downgrading any individual receipt", () => {
    const checks = buildFullSyntheticChecks();
    expect(checks).toHaveLength(40);
    const result = verifyRouteStateReceiptSet(checks);
    expect(result.status).toBe("verified");
    expect(result.expectedCount).toBe(40);
    expect(result.actualReceiptCount).toBe(40);
    expect(result.actualDistinctLabelCount).toBe(40);
    expect(result.missingLabels).toEqual([]);
    expect(result.duplicateLabels).toEqual([]);
    expect(result.malformedReceipts).toEqual([]);
    expect(result.mismatchedFields).toEqual([]);
    expect(result.unexpectedLabels).toEqual([]);
  });

  it("catches a dropped exporter-locale receipt masked by a duplicate of another receipt, which a bare total-count === 40 check would miss", () => {
    const checks = buildFullSyntheticChecks();
    const droppedLabel = "exporter:matrix:route-state:drivers:zh";
    const withoutDropped = checks.filter((c) => c.check !== droppedLabel);
    const duplicateSource = withoutDropped.find(
      (c) => c.check === "exporter:matrix:route-state:vehicles:zh",
    )!;
    const broken = [...withoutDropped, { ...duplicateSource }];

    // The gap this task closes: a naive aggregate count check alone would
    // accept this broken set because the raw total never moved off 40.
    expect(broken).toHaveLength(40);

    const result = verifyRouteStateReceiptSet(broken);
    expect(result.status).toBe("fail");
    expect(result.actualReceiptCount).toBe(40);
    expect(result.missingLabels).toEqual([droppedLabel]);
    expect(result.duplicateLabels).toEqual([
      { label: "exporter:matrix:route-state:vehicles:zh", count: 2 },
    ]);
  });

  it("flags a duplicate receipt even when nothing else is missing", () => {
    const checks = buildFullSyntheticChecks();
    const dup = checks.find(
      (c) => c.check === "viewer:matrix:route-state:home:en",
    )!;
    const broken = [...checks, { ...dup }];
    const result = verifyRouteStateReceiptSet(broken);
    expect(result.status).toBe("fail");
    expect(result.actualReceiptCount).toBe(41);
    expect(result.missingLabels).toEqual([]);
    expect(result.duplicateLabels).toEqual([
      { label: "viewer:matrix:route-state:home:en", count: 2 },
    ]);
  });

  it("locates a receipt recorded under the right label but tagged with the wrong role", () => {
    const checks = buildFullSyntheticChecks();
    const idx = checks.findIndex(
      (c) => c.check === "viewer:matrix:route-state:operations:zh",
    );
    const broken = checks.map((c, i) =>
      i === idx ? { ...c, role: "exporter" } : c,
    );
    const result = verifyRouteStateReceiptSet(broken);
    expect(result.status).toBe("fail");
    expect(result.missingLabels).toEqual([]);
    expect(result.duplicateLabels).toEqual([]);
    expect(result.mismatchedFields).toEqual([
      {
        label: "viewer:matrix:route-state:operations:zh",
        expected: {
          path: "/reports/operations",
          role: "viewer",
          locale: "zh",
          routeKey: "operations",
        },
        actual: {
          path: "/reports/operations",
          role: "exporter",
          locale: "zh",
          routeKey: "operations",
        },
      },
    ]);
  });

  it("locates a receipt recorded under the right label but tagged with a mismatched locale", () => {
    const checks = buildFullSyntheticChecks();
    const idx = checks.findIndex(
      (c) => c.check === "anonymous:matrix:route-state:invite:en",
    );
    const broken = checks.map((c, i) =>
      i === idx ? { ...c, locale: "zh" } : c,
    );
    const result = verifyRouteStateReceiptSet(broken);
    expect(result.status).toBe("fail");
    expect(result.mismatchedFields).toEqual([
      {
        label: "anonymous:matrix:route-state:invite:en",
        expected: {
          path: "/invite",
          role: "anonymous",
          locale: "en",
          routeKey: "invite",
        },
        actual: {
          path: "/invite",
          role: "anonymous",
          locale: "zh",
          routeKey: "invite",
        },
      },
    ]);
  });

  it("locates a receipt recorded under the right label but tagged with a mismatched path/routeKey", () => {
    const checks = buildFullSyntheticChecks();
    const idx = checks.findIndex(
      (c) => c.check === "exporter:matrix:route-state:tripRecords:en",
    );
    const broken = checks.map((c, i) =>
      i === idx
        ? { ...c, path: "/qualifications/vehicles", routeKey: "vehicles" }
        : c,
    );
    const result = verifyRouteStateReceiptSet(broken);
    expect(result.status).toBe("fail");
    expect(result.mismatchedFields).toEqual([
      {
        label: "exporter:matrix:route-state:tripRecords:en",
        expected: {
          path: "/trip-records",
          role: "exporter",
          locale: "en",
          routeKey: "tripRecords",
        },
        actual: {
          path: "/qualifications/vehicles",
          role: "exporter",
          locale: "en",
          routeKey: "vehicles",
        },
      },
    ]);
  });

  it("flags an entire disabled role as 18 missing labels instead of a silent pass", () => {
    const checks = buildFullSyntheticChecks().filter(
      (c) => !String(c.check).startsWith("exporter:"),
    );
    const result = verifyRouteStateReceiptSet(checks);
    expect(result.status).toBe("fail");
    expect(result.missingLabels).toHaveLength(18);
    expect(
      result.missingLabels.every((label) => label.startsWith("exporter:")),
    ).toBe(true);
    expect(result.duplicateLabels).toEqual([]);
  });

  it("locates a receipt that is missing a required route state instead of silently matching", () => {
    const checks = buildFullSyntheticChecks();
    const idx = checks.findIndex(
      (c) => c.check === "viewer:matrix:route-state:complaints:en",
    );
    // Reproduces exactly what probe()'s own catch block writes when
    // buildRouteStateReceipt() throws on a missing required state: only
    // {check, status, reason} survive, with no path/role/locale/routeKey.
    const broken = checks.map((c, i) =>
      i === idx
        ? {
            check: c.check,
            status: "fail",
            reason: "invalid-route-state-permission",
          }
        : c,
    );
    const result = verifyRouteStateReceiptSet(broken);
    expect(result.status).toBe("fail");
    expect(result.missingLabels).toEqual([]);
    expect(result.malformedReceipts).toEqual([
      {
        label: "viewer:matrix:route-state:complaints:en",
        reason: "invalid-route-state-permission",
      },
    ]);
  });

  it("flags an unexpected route-state label outside the official 11-path catalog", () => {
    const checks = buildFullSyntheticChecks();
    checks.push({
      check: "admin:matrix:route-state:home:en",
      path: "/",
      role: "admin",
      locale: "en",
      routeKey: "home",
      status: "pass",
    });
    const result = verifyRouteStateReceiptSet(checks);
    expect(result.status).toBe("fail");
    expect(result.missingLabels).toEqual([]);
    expect(result.unexpectedLabels).toEqual([
      "admin:matrix:route-state:home:en",
    ]);
  });

  it("passes the completeness gate without upgrading or downgrading any individual receipt's own fail/pending/not-applicable status", () => {
    const checks = buildFullSyntheticChecks();
    const pendingIdx = checks.findIndex(
      (c) => c.check === "anonymous:matrix:route-state:login:zh",
    );
    // A real login receipt is legitimately "pending" (real OAuth error
    // round-trip is tracked separately, per §3.7) even on an otherwise
    // complete run; the completeness gate must not treat that as a gap.
    checks[pendingIdx] = {
      ...checks[pendingIdx],
      status: "pending",
      receiptStatus: "mixed-pending",
    };
    const failIdx = checks.findIndex(
      (c) => c.check === "viewer:matrix:route-state:tripRecords:zh",
    );
    checks[failIdx] = {
      ...checks[failIdx],
      status: "fail",
      receiptStatus: "mixed-fail",
    };

    const result = verifyRouteStateReceiptSet(checks);
    expect(result.status).toBe("verified");
    expect(result.missingLabels).toEqual([]);
    expect(result.duplicateLabels).toEqual([]);
    // The completeness gate is read-only: it never mutates or re-derives any
    // individual receipt's own fail/pending/not-applicable status.
    expect(checks[pendingIdx]!.status).toBe("pending");
    expect(checks[failIdx]!.status).toBe("fail");
  });
});

describe("resolveCoveredBy cross-reference semantics", () => {
  it("handles pass, fail, pending, not-executed, and missing sourceResults for single references", () => {
    expect(
      resolveCoveredBy(
        createPassingSourceMap(["anonymous:/invite:zh"]),
        "anonymous:/invite:zh",
      ),
    ).toEqual({
      status: "verified",
      sourceChecks: [{ check: "anonymous:/invite:zh", status: "pass" }],
    });

    expect(
      resolveCoveredBy(
        new Map([
          [
            "anonymous:/invite:zh",
            {
              check: "anonymous:/invite:zh",
              status: "fail",
              reason: "missing-token-alert-absent",
            },
          ],
        ]),
        "anonymous:/invite:zh",
      ),
    ).toEqual({
      status: "fail",
      reason: "source-check-failed",
      sourceChecks: [
        {
          check: "anonymous:/invite:zh",
          status: "fail",
          reason: "missing-token-alert-absent",
        },
      ],
    });

    expect(
      resolveCoveredBy(
        new Map([
          [
            "anonymous:/invite:zh",
            {
              check: "anonymous:/invite:zh",
              status: "pending",
              reason: "awaiting-sample",
            },
          ],
        ]),
        "anonymous:/invite:zh",
      ),
    ).toEqual({
      status: "pending",
      reason: "source-check-pending",
      sourceChecks: [
        {
          check: "anonymous:/invite:zh",
          status: "pending",
          reason: "awaiting-sample",
        },
      ],
    });

    expect(resolveCoveredBy(new Map(), "anonymous:/invite:zh")).toEqual({
      status: "unobserved",
      reason: "source-check-not-executed",
      sourceChecks: [
        {
          check: "anonymous:/invite:zh",
          status: "not-executed",
          reason: "source-check-not-executed",
        },
      ],
    });

    expect(resolveCoveredBy(undefined, "anonymous:/invite:zh")).toEqual({
      status: "unobserved",
      reason: "source-results-unavailable",
      sourceChecks: [
        {
          check: "anonymous:/invite:zh",
          status: "not-executed",
          reason: "source-results-unavailable",
        },
      ],
    });
  });

  it("enforces fail > unobserved > pending > verified precedence for multi-reference coveredBy arrays", () => {
    const refs = ["viewer:invalid:en", "viewer:window:en"];
    expect(
      resolveCoveredBy(
        [
          { check: "viewer:invalid:en", status: "pass" },
          { check: "viewer:window:en", status: "pass" },
        ],
        refs,
      ).status,
    ).toBe("verified");

    expect(
      resolveCoveredBy(
        [
          { check: "viewer:invalid:en", status: "pass" },
          {
            check: "viewer:window:en",
            status: "fail",
            reason: "report-rejection-code",
          },
        ],
        refs,
      ).status,
    ).toBe("fail");

    expect(
      resolveCoveredBy(
        [
          {
            check: "viewer:invalid:en",
            status: "fail",
            reason: "report-rejection-code",
          },
        ],
        refs,
      ).status,
    ).toBe("fail");

    expect(
      resolveCoveredBy(
        [
          {
            check: "viewer:invalid:en",
            status: "pending",
            reason: "deferred-check",
          },
        ],
        refs,
      ).status,
    ).toBe("unobserved");

    expect(
      resolveCoveredBy(
        [
          { check: "viewer:invalid:en", status: "pass" },
          {
            check: "viewer:window:en",
            status: "pending",
            reason: "deferred-check",
          },
        ],
        refs,
      ).status,
    ).toBe("pending");

    expect(resolveCoveredBy(new Map(), []).status).toBe("unobserved");
  });

  it("rejects route-state receipts as verification sources and sanitizes unsafe error text", () => {
    const withReceiptPass = new Map<string, Record<string, unknown>>([
      [
        "viewer:matrix:route-state:tripExports:en",
        {
          check: "viewer:matrix:route-state:tripExports:en",
          status: "pass",
          routeStates: {},
        },
      ],
      [
        "disguised-receipt-check",
        {
          check: "disguised-receipt-check",
          status: "pass",
          receiptStatus: "verified",
        },
      ],
      [
        "anonymous:/invite:zh",
        {
          check: "anonymous:/invite:zh",
          status: "fail",
          reason: "Error: Bearer secret_token https://internal.example/pii",
        },
      ],
    ]);

    expect(
      resolveCoveredBy(
        withReceiptPass,
        "viewer:matrix:route-state:tripExports:en",
      ),
    ).toEqual({
      status: "fail",
      reason: "receipt-cannot-reference-receipt-as-source",
      sourceChecks: [
        {
          check: "viewer:matrix:route-state:tripExports:en",
          status: "fail",
          reason: "receipt-cannot-reference-receipt-as-source",
        },
      ],
    });

    expect(
      resolveCoveredBy(withReceiptPass, "disguised-receipt-check"),
    ).toEqual({
      status: "fail",
      reason: "receipt-cannot-reference-receipt-as-source",
      sourceChecks: [
        {
          check: "disguised-receipt-check",
          status: "fail",
          reason: "receipt-cannot-reference-receipt-as-source",
        },
      ],
    });

    const sanitized = resolveCoveredBy(withReceiptPass, "anonymous:/invite:zh");
    expect(sanitized).toEqual({
      status: "fail",
      reason: "source-check-failed",
      sourceChecks: [
        {
          check: "anonymous:/invite:zh",
          status: "fail",
          reason: "source-check-failed",
        },
      ],
    });
    expect(JSON.stringify(sanitized)).not.toContain("secret_token");
    expect(JSON.stringify(sanitized)).not.toContain("internal.example");
  });
});

describe("postLogoutLocalePersistence", () => {
  const HOME_HEADINGS = {
    "/": { zh: MATRIX_COPY.zh.home, en: MATRIX_COPY.en.home },
  };

  it("keeps the en selection after a real sign-out, and the protected readback also rejects the dead session", async () => {
    const { page, isLoggedOut } = createShellPageStub({
      headings: HOME_HEADINGS,
      logoutButton: true,
    });
    await expect(
      postLogoutLocalePersistence(page, CFG, createExpectImpl()),
    ).resolves.toEqual({
      localeBeforeLogout: "en",
      localeAfterLogout: "en",
      protectedPathRedirect: "/login?redirect_uri=%2F",
      loggedOut: true,
    });
    expect(isLoggedOut()).toBe(true);
  });

  it("fails if logout also clears the locale cookie and SSR falls back to zh", async () => {
    const { page } = createShellPageStub({
      headings: HOME_HEADINGS,
      logoutButton: true,
      logoutClearsLocale: true,
    });
    await expect(
      postLogoutLocalePersistence(page, CFG, createExpectImpl()),
    ).rejects.toThrow("post-logout-locale-not-persisted");
  });

  it("fails if the server-side session was not actually invalidated", async () => {
    const { page } = createShellPageStub({
      headings: HOME_HEADINGS,
      logoutButton: true,
      logoutInvalidatesSession: false,
    });
    // redirectUriBounce's probe now resolves the 3xx itself before any
    // navigation: a still-valid session means the protected path answers
    // 200 directly (no redirect at all), which this surfaces as
    // redirect-bounce-not-3xx rather than a URI mismatch on the final page.
    await expect(
      postLogoutLocalePersistence(page, CFG, createExpectImpl()),
    ).rejects.toThrow("redirect-bounce-not-3xx");
  });
});

describe("inviteTokenPreservedAcrossLocale", () => {
  it("keeps the exact token query value across both language switches", async () => {
    const { page } = createShellPageStub({
      headings: {
        "/invite": {
          zh: MATRIX_COPY.zh.inviteTitle,
          en: MATRIX_COPY.en.inviteTitle,
        },
      },
      inviteCta: { tokenParam: "matrix-harness-placeholder-token" },
    });
    await expect(
      inviteTokenPreservedAcrossLocale(page, CFG, createExpectImpl()),
    ).resolves.toEqual({
      token: "matrix-harness-placeholder-token",
      syntheticPlaceholderToken: true,
      loginAttempted: false,
      status: "verified",
    });
  });
});

// A full main() replay logs both roles in and rewrites the whole receipt after
// every check, so its time depends on how busy the machine is. Cases that make
// one full replay use this limit; replays where both logins fail, and all other
// cases, keep the default.
const FULL_REPLAY_TIMEOUT_MS = 30_000;

describe("shared-dev-locale.mjs matrix:platform-admin-audit-chain integration", () => {
  async function replayLocaleWithAuditBundle(
    bundle: Record<string, unknown> | null,
  ) {
    const originalCwd = process.cwd();
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const gitDir = resolve(
      originalCwd,
      execFileSync("git", ["rev-parse", "--git-dir"], {
        encoding: "utf8",
      }).trim(),
    );
    const tmpDir = mkdtempSync(join(tmpdir(), "agency-locale-audit-"));
    const savedEnv: Record<string, string | undefined> = {};
    const fixture = {
      agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
      recordId: "mtr_fixture_audit",
      orderId: "order_fixture_audit",
      tripId: "trip_fixture_audit",
      serviceDate: "2026-11-20",
    };

    let bundlePath: string | undefined;
    if (bundle) {
      bundlePath = join(tmpDir, "locale-audit-bundle.json");
      const hydrated = JSON.parse(
        JSON.stringify(bundle).replaceAll("__HEAD_SHA__", headSha),
      ) as Record<string, unknown>;
      writeFileSync(bundlePath, JSON.stringify(hydrated));
    }

    const nextEnv: Record<string, string | undefined> = {
      GITHUB_ACTIONS: "true",
      GITHUB_SHA: headSha,
      EXPECTED_DEFINITION_SHA: headSha,
      EXPECTED_RUNTIME_SHA: headSha,
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DEV_GCP_REGION: "us-central1",
      AGENCY_SHARED_FIXTURE: JSON.stringify(fixture),
      GITHUB_RUN_ID: "9990004",
      GITHUB_RUN_ATTEMPT: "1",
      GIT_DIR: gitDir,
      OPS_DEV_TEST_INVITEE_EMAIL: undefined,
      OPS_DEV_AGENCY_VIEWER_PASSWORD: undefined,
      OPS_DEV_AGENCY_EXPORTER_PASSWORD: undefined,
      AGENCY_ID_TOKEN: undefined,
      AGENCY_ACCESS_AUDIT_EVIDENCE_PATH: bundlePath,
    };

    mkdirSync(join(tmpDir, ".artifacts", "agency-shared"), { recursive: true });
    writeFileSync(
      join(tmpDir, ".artifacts", "agency-shared", "runtime-before.json"),
      JSON.stringify({
        definitionSha: headSha,
        runtimeSha: headSha,
        services: { agency: { origin: CFG.origin } },
      }),
    );

    for (const [k, v] of Object.entries(nextEnv)) {
      savedEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    const createPassingPublicPage = () => {
      let currentUrl = new URL(CFG.origin);
      let activeLocale: Locale = "zh";
      return {
        url: () => currentUrl.toString(),
        goto: async (target: string) => {
          const requested = new URL(target);
          currentUrl =
            requested.pathname !== "/login" && requested.pathname !== "/invite"
              ? new URL(
                  `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
                  CFG.origin,
                )
              : requested;
          return {
            status: () => 200,
            headers: () => ({ "x-drts-candidate-sha": headSha }),
          };
        },
        reload: async () => ({
          status: () => 200,
          headers: () => ({ "x-drts-candidate-sha": headSha }),
        }),
        request: {
          get: async (target: string) => {
            const requested = new URL(target);
            if (
              requested.pathname !== "/login" &&
              requested.pathname !== "/invite"
            ) {
              return {
                status: () => 307,
                headers: () => ({
                  location: `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
                }),
              };
            }
            return { status: () => 200, headers: () => ({}) };
          },
        },
        setViewportSize: async () => {},
        waitForTimeout: async () => {},
        keyboard: { press: async () => {} },
        evaluate: async () => true,
        context: () => ({
          addCookies: async (
            cookies: Array<{ name: string; value: string }>,
          ) => {
            if (cookies.some((c) => c.name === "drts-locale-v2")) {
              activeLocale = "zh";
            }
          },
        }),
        locator: (selector: string) => {
          if (selector === "html") {
            return {
              __attr: () => toHtmlLang(activeLocale),
              getAttribute: async (attr: string) =>
                attr === "lang" ? toHtmlLang(activeLocale) : null,
            };
          }
          if (selector === "main") {
            return {
              getByRole: (role: string) => {
                if (role !== "alert") return { __count: () => 0 };
                if (currentUrl.pathname === "/invite") {
                  return {
                    __text: () =>
                      activeLocale === "zh"
                        ? "邀請連結無效。請向平台管理者確認。"
                        : "Invalid invitation link. Please contact the platform administrator.",
                  };
                }
                return { __text: () => null };
              },
            };
          }
          return {};
        },
        getByRole: (
          role: string,
          opts?: { name?: string | RegExp; exact?: boolean },
        ) => {
          const name = opts?.name;
          if (role === "button") {
            if (
              name === "切換語言至 English" ||
              name === "Switch language to Traditional Chinese"
            ) {
              return {
                click: async () => {
                  activeLocale = name === "切換語言至 English" ? "en" : "zh";
                },
              };
            }
            return {
              focus: async () => {},
              evaluate: async () => ({
                focused: true,
                visible: true,
                inViewport: true,
              }),
            };
          }
          if (role === "heading") {
            const expectedHeading =
              currentUrl.pathname === "/login"
                ? MATRIX_COPY[activeLocale].loginTitle
                : MATRIX_COPY[activeLocale].inviteTitle;
            return { __matches: name === expectedHeading };
          }
          if (role === "link") {
            if (currentUrl.pathname === "/login") {
              const redirectUri =
                currentUrl.searchParams.get("redirect_uri") ?? "/";
              return {
                getAttribute: async () =>
                  `/api/auth/agency/login?redirect_uri=${encodeURIComponent(redirectUri)}`,
              };
            }
            if (currentUrl.pathname === "/invite") {
              const token = currentUrl.searchParams.get("token");
              return {
                getAttribute: async () =>
                  token ? `/api/auth/agency/login?token=${token}` : null,
              };
            }
            return { getAttribute: async () => null };
          }
          return {};
        },
      };
    };

    launchMock.mockImplementationOnce(async () => ({
      newContext: async () => ({
        setDefaultTimeout: () => {},
        setDefaultNavigationTimeout: () => {},
        newPage: async () => createPassingPublicPage(),
        close: async () => {},
      }),
      close: async () => {},
    }));

    let caughtError: Error | null = null;
    try {
      process.chdir(tmpDir);
      try {
        await runLocaleProbeMain();
      } catch (err) {
        caughtError = err as Error;
      }
      const serialized = JSON.parse(
        readFileSync(
          join(tmpDir, ".artifacts", "agency-shared", "locale.json"),
          "utf8",
        ),
      ) as {
        status: string;
        checks: Array<Record<string, unknown>>;
      };
      return {
        caughtError,
        serialized,
        auditCheck: serialized.checks.find(
          (entry) => entry.check === "matrix:platform-admin-audit-chain",
        ),
      };
    } finally {
      process.chdir(originalCwd);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  describe("evaluates matrix:platform-admin-audit-chain via the shared verifier (pending when observed operations are empty even with same-SHA bundle, fail on cross-SHA/stale-window, and records actual viewer/exporter ops on formal main() run)", () => {
    const failedChecks = (res: {
      serialized: { checks: Array<Record<string, unknown>> };
    }) =>
      res.serialized.checks
        .filter((c) => c.status === "fail")
        .map((c) => c.check);

    it("stays pending without an evidence bundle, and only the two role logins and the receipt completeness gate fail", async () => {
      const withoutEvidence = await replayLocaleWithAuditBundle(null);
      expect(failedChecks(withoutEvidence)).toEqual([
        "viewer:locale-normal-ui-login",
        "exporter:locale-normal-ui-login",
        "matrix:route-state-receipt-completeness",
      ]);
      expect(withoutEvidence.auditCheck).toMatchObject({
        check: "matrix:platform-admin-audit-chain",
        status: "pending",
        reason: "no-observed-operations-to-correlate",
      });
    });

    it("fails when the evidence bundle comes from another runtime SHA", async () => {
      const crossVersion = await replayLocaleWithAuditBundle({
        window: {
          startedAt: "2026-11-20T04:00:00.000Z",
          finishedAt: "2026-11-20T04:01:00.000Z",
        },
        roleBindings: {
          viewer: {
            role: "viewer",
            agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
            principalId: "p-viewer",
            membershipId: "m-viewer",
            sessionId: "s-viewer",
            roles: ["agency_viewer"],
          },
        },
        operations: [
          {
            operationKey: "viewer:export_create",
            role: "viewer",
            agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
            action: "export_create",
            resourceType: "trip_record_export",
            expectedOutcome: "denied",
            expectedReasonCode: "AUTH_SCOPE_DENIED",
            denialLayer: "guard",
            expectedResourceId: null,
            expectedFilter: {},
            httpStatus: 403,
            requestId: "req-locale-cross",
            requestIdProvenance: "confirmed-x-request-id",
            observedAt: "2026-11-20T04:00:10.000Z",
          },
        ],
        auditEvidence: {
          runtimeSha: "0".repeat(40),
          agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
          records: [],
        },
        persistenceEvidence: {
          runtimeSha: "__HEAD_SHA__",
          agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
          jobs: [],
        },
      });
      expect(crossVersion.caughtError?.message).toBe("probe-has-failed-checks");
      expect(failedChecks(crossVersion)).toContain(
        "matrix:platform-admin-audit-chain",
      );
      expect(crossVersion.auditCheck).toMatchObject({
        check: "matrix:platform-admin-audit-chain",
        status: "fail",
        reason: "audit-evidence-runtime-sha-mismatch",
      });
    });

    it("fails when a same-SHA bundle has a stale audit window and both logins failed", async () => {
      // When both logins fail (operations: []), an old same-SHA bundle from
      // 11/20 MUST NOT grant pass (fails on stale window when window is given,
      // or stays pending when no window mismatch exists).
      const staleSameShaBundle = await replayLocaleWithAuditBundle({
        window: {
          startedAt: "2026-11-20T04:00:00.000Z",
          finishedAt: "2026-11-20T04:01:00.000Z",
        },
        roleBindings: {
          viewer: {
            role: "viewer",
            agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
            principalId: "p-viewer",
            membershipId: "m-viewer",
            sessionId: "s-viewer",
            roles: ["agency_viewer"],
          },
          exporter: {
            role: "exporter",
            agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
            principalId: "p-exporter",
            membershipId: "m-exporter",
            sessionId: "s-exporter",
            roles: ["agency_exporter"],
          },
        },
        operations: [
          {
            operationKey: "viewer:export_create",
            role: "viewer",
            agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
            action: "export_create",
            resourceType: "trip_record_export",
            expectedOutcome: "denied",
            expectedReasonCode: "AUTH_SCOPE_DENIED",
            denialLayer: "guard",
            expectedResourceId: null,
            expectedFilter: {},
            httpStatus: 403,
            requestId: "req-locale-viewer-create",
            requestIdProvenance: "confirmed-x-request-id",
            observedAt: "2026-11-20T04:00:10.000Z",
          },
        ],
        auditEvidence: {
          runtimeSha: "__HEAD_SHA__",
          definitionSha: "__HEAD_SHA__",
          agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
          window: {
            startedAt: "2026-11-20T04:00:00.000Z",
            finishedAt: "2026-11-20T04:01:00.000Z",
          },
          records: [
            {
              access_id: "acc-locale-1",
              occurred_at: "2026-11-20T04:00:10.500Z",
              agency_id: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
              principal_id: "p-viewer",
              membership_id: "m-viewer",
              session_id: "s-viewer",
              action: "export_create",
              resource_type: "trip_record_export",
              route_key: "agency:trip-records:export:POST",
              resource_id: null,
              filter: {},
              row_count: null,
              total_count: null,
              outcome: "denied",
              reason_code: "AUTH_SCOPE_DENIED",
              export_manifest_hash: null,
              request_id: "req-locale-viewer-create",
              source_ip_prefix: "198.51.100.0/24",
              user_agent_hash: `sha256:${"0".repeat(64)}`,
            },
          ],
        },
        persistenceEvidence: {
          runtimeSha: "__HEAD_SHA__",
          definitionSha: "__HEAD_SHA__",
          agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
          jobs: [],
        },
      });
      expect(staleSameShaBundle.auditCheck).toMatchObject({
        check: "matrix:platform-admin-audit-chain",
        status: "fail",
        reason: "audit-window-does-not-cover-probe",
        correlatedOperationCount: 0,
      });
    });

    it("stays pending with a same-SHA bundle when no operation was observed", async () => {
      const emptyObservedSameSha = await replayLocaleWithAuditBundle({
        window: {
          startedAt: "2026-11-20T04:00:00.000Z",
          finishedAt: "2026-11-20T04:01:00.000Z",
        },
        roleBindings: {
          viewer: {
            role: "viewer",
            agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
            principalId: "p-viewer",
            membershipId: "m-viewer",
            sessionId: "s-viewer",
            roles: ["agency_viewer"],
          },
        },
        operations: [
          {
            operationKey: "viewer:export_create",
            role: "viewer",
            agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
            action: "export_create",
            resourceType: "trip_record_export",
            expectedOutcome: "denied",
            expectedReasonCode: "AUTH_SCOPE_DENIED",
            denialLayer: "guard",
            expectedResourceId: null,
            expectedFilter: {},
            httpStatus: 403,
            requestId: "req-locale-viewer-create",
            requestIdProvenance: "confirmed-x-request-id",
            observedAt: "2026-11-20T04:00:10.000Z",
          },
        ],
        auditEvidence: {
          runtimeSha: "__HEAD_SHA__",
          definitionSha: "__HEAD_SHA__",
          agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
          records: [
            {
              access_id: "acc-locale-1",
              occurred_at: "2026-11-20T04:00:10.500Z",
              agency_id: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
              principal_id: "p-viewer",
              membership_id: "m-viewer",
              session_id: "s-viewer",
              action: "export_create",
              resource_type: "trip_record_export",
              route_key: "agency:trip-records:export:POST",
              resource_id: null,
              filter: {},
              row_count: null,
              total_count: null,
              outcome: "denied",
              reason_code: "AUTH_SCOPE_DENIED",
              export_manifest_hash: null,
              request_id: "req-locale-viewer-create",
              source_ip_prefix: "198.51.100.0/24",
              user_agent_hash: `sha256:${"0".repeat(64)}`,
            },
          ],
        },
        persistenceEvidence: {
          runtimeSha: "__HEAD_SHA__",
          definitionSha: "__HEAD_SHA__",
          agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
          jobs: [],
        },
      });
      expect(emptyObservedSameSha.auditCheck).toMatchObject({
        check: "matrix:platform-admin-audit-chain",
        status: "pending",
        reason: "no-observed-operations-to-correlate",
        correlatedOperationCount: 0,
        totalOperationCount: 0,
      });
    });
  });

  describe("collects actual viewer forbidden and exporter 201 zero-count + 400 error operations through formal shared-dev-locale.mjs main() without fabricating reasons", () => {
    const runFullLocaleOps = async (withSameShaAuditBundle: boolean) => {
      const originalCwd = process.cwd();
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      const gitDir = resolve(
        originalCwd,
        execFileSync("git", ["rev-parse", "--git-dir"], {
          encoding: "utf8",
        }).trim(),
      );
      const tmpDir = mkdtempSync(join(tmpdir(), "agency-locale-full-ops-"));
      const savedEnv: Record<string, string | undefined> = {};
      const fixture = {
        agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
        recordId: "mtr_fixture_ops",
        orderId: "order_fixture_ops",
        tripId: "trip_fixture_ops",
        serviceDate: "2026-11-20",
      };
      const tripRow = {
        record_id: fixture.recordId,
        order_id: fixture.orderId,
        trip_id: fixture.tripId,
        order_no_masked: "ORD...01",
        plate_no_masked: "TDA...08",
        reserved_at: "2026-11-19T21:01:00.000Z",
        pickup_at: "2026-11-19T21:01:33.000Z",
        dropoff_at: "2026-11-19T21:03:21.000Z",
        route: { source: "driver_gps" },
        collected_fare_minor: 25000,
        currency: "TWD",
        payment_status: "captured",
        toll_minor: 0,
        retain_until: "2030-01-01T00:00:00Z",
      };

      let bundlePath: string | undefined;
      if (withSameShaAuditBundle) {
        bundlePath = join(tmpDir, "same-sha-audit-bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: {
              runtimeSha: headSha,
              definitionSha: headSha,
              agencyId: fixture.agencyId,
              records: [
                {
                  access_id: "acc-full-1",
                  occurred_at: new Date().toISOString(),
                  agency_id: fixture.agencyId,
                  principal_id: "p-viewer-ops",
                  membership_id: "m-viewer-ops",
                  session_id: "s-viewer-ops",
                  action: "export_preview",
                  resource_type: "trip_record_export",
                  route_key: "agency:trip-records:export:POST",
                  resource_id: null,
                  filter: {},
                  row_count: null,
                  total_count: null,
                  outcome: "denied",
                  reason_code: "AUTH_SCOPE_DENIED",
                  export_manifest_hash: null,
                  request_id: null,
                  source_ip_prefix: "198.51.100.0/24",
                  user_agent_hash: `sha256:${"0".repeat(64)}`,
                },
              ],
            },
            persistenceEvidence: null,
          }),
        );
      }

      const nextEnv: Record<string, string | undefined> = {
        GITHUB_ACTIONS: "true",
        GITHUB_SHA: headSha,
        EXPECTED_DEFINITION_SHA: headSha,
        EXPECTED_RUNTIME_SHA: headSha,
        DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        DEV_GCP_REGION: "us-central1",
        AGENCY_SHARED_FIXTURE: JSON.stringify(fixture),
        GITHUB_RUN_ID: "9990005",
        GITHUB_RUN_ATTEMPT: "1",
        GIT_DIR: gitDir,
        OPS_DEV_TEST_INVITEE_EMAIL: "agency-ops@example.invalid",
        OPS_DEV_AGENCY_VIEWER_PASSWORD: "synth-viewer-password",
        OPS_DEV_AGENCY_EXPORTER_PASSWORD: "synth-exporter-password",
        AGENCY_ID_TOKEN: undefined,
        AGENCY_ACCESS_AUDIT_EVIDENCE_PATH: bundlePath,
      };

      mkdirSync(join(tmpDir, ".artifacts", "agency-shared"), {
        recursive: true,
      });
      writeFileSync(
        join(tmpDir, ".artifacts", "agency-shared", "runtime-before.json"),
        JSON.stringify({
          definitionSha: headSha,
          runtimeSha: headSha,
          services: { agency: { origin: CFG.origin } },
        }),
      );

      for (const [k, v] of Object.entries(nextEnv)) {
        savedEnv[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }

      const createFullRoleContext = () => {
        let activeRole: "viewer" | "exporter" = "viewer";
        let currentUrl = new URL(CFG.origin);
        let activeLocale: Locale = "zh";
        let alertText: string | null = null;
        let previewZeroVisible = false;
        const resolvers: Array<{
          predicate: (res: {
            url: () => string;
            request: () => { method: () => string };
          }) => boolean;
          resolve: (res: unknown) => void;
        }> = [];

        const emit = (
          pathname: string,
          method: string,
          status: number,
          payload: Record<string, unknown>,
        ) => {
          const res = {
            url: () => `${CFG.origin}${pathname}`,
            status: () => status,
            headers: () => ({}),
            request: () => ({ method: () => method, headers: () => ({}) }),
            json: async () => payload,
          };
          const idx = resolvers.findIndex((r) => r.predicate(res));
          if (idx >= 0) {
            const [entry] = resolvers.splice(idx, 1);
            entry!.resolve(res);
          }
        };

        const headingForPath = (pathname: string, loc: Locale): string => {
          if (pathname === "/login") return MATRIX_COPY[loc].loginTitle;
          if (pathname === "/invite") return MATRIX_COPY[loc].inviteTitle;
          if (pathname === "/") return MATRIX_COPY[loc].home;
          if (pathname === "/trip-records") return MATRIX_COPY[loc].tripRecords;
          if (pathname === "/trip-records/exports")
            return MATRIX_COPY[loc].tripExports;
          if (pathname.startsWith("/trip-records/"))
            return loc === "zh" ? "行程紀錄詳情" : "Trip Record Detail";
          if (pathname === "/reports/operations")
            return MATRIX_COPY[loc].operations;
          if (pathname === "/reports/daily-dispatch")
            return MATRIX_COPY[loc].dailyDispatch;
          if (pathname === "/reports/complaints")
            return MATRIX_COPY[loc].complaints;
          if (pathname === "/qualifications/vehicles")
            return MATRIX_COPY[loc].vehicles;
          if (pathname === "/qualifications/drivers")
            return MATRIX_COPY[loc].drivers;
          return MATRIX_COPY[loc].home;
        };

        const page = {
          url: () => currentUrl.toString(),
          goto: async (target: string) => {
            const requested = new URL(target);
            currentUrl = requested;
            alertText = null;
            previewZeroVisible = false;
            if (requested.pathname === "/reports/operations") {
              const pFrom = requested.searchParams.get("periodMonthFrom");
              if (pFrom === "2026-13") {
                alertText =
                  activeLocale === "zh"
                    ? "查詢條件格式不正確：月份請用 YYYY-MM，日期請用 YYYY-MM-DD。"
                    : "The filter is not valid. Use YYYY-MM for months and YYYY-MM-DD for dates.";
              }
            }
            return {
              status: () => 200,
              headers: () => ({ "x-drts-candidate-sha": headSha }),
            };
          },
          reload: async () => ({
            status: () => 200,
            headers: () => ({ "x-drts-candidate-sha": headSha }),
          }),
          waitForURL: async (cond: string | ((u: URL) => boolean)) => {
            if (typeof cond === "string") currentUrl = new URL(cond);
          },
          waitForResponse: (
            predicate: (res: {
              url: () => string;
              request: () => { method: () => string };
            }) => boolean,
          ) =>
            new Promise((resolveFn) => {
              resolvers.push({ predicate, resolve: resolveFn });
            }),
          waitForTimeout: async () => {},
          keyboard: { press: async () => {} },
          evaluate: async () => true,
          setViewportSize: async () => {},
          context: () => ({
            addCookies: async (
              cookies: Array<{ name: string; value: string }>,
            ) => {
              if (cookies.some((c) => c.name === "drts-locale-v2")) {
                activeLocale = "zh";
              }
            },
          }),
          request: {
            get: async (target: string) => {
              const requested = new URL(target);
              if (
                requested.pathname === "/api/agency/trip-records" ||
                requested.pathname === "/api/agency/reports/operations-summary"
              ) {
                if (
                  requested.searchParams.get("periodMonthFrom") === "2026-13"
                ) {
                  return {
                    status: () => 400,
                    json: async () => ({
                      error: { code: "AGENCY_QUERY_INVALID" },
                    }),
                  };
                }
                if (
                  requested.searchParams.get("periodMonthFrom") === "2025-01"
                ) {
                  return {
                    status: () => 400,
                    json: async () => ({
                      error: { code: "AGENCY_REPORT_WINDOW_TOO_LARGE" },
                    }),
                  };
                }
                return {
                  status: () => 200,
                  json: async () => ({
                    data: { total: 1, items: [tripRow] },
                  }),
                };
              }
              if (
                requested.pathname ===
                `/api/agency/trip-records/${fixture.recordId}`
              ) {
                return {
                  status: () => 200,
                  json: async () => ({ data: tripRow }),
                };
              }
              if (
                requested.pathname.startsWith("/api/agency/trip-records/") &&
                requested.pathname.includes("missing")
              ) {
                return { status: () => 404, json: async () => ({}) };
              }
              if (
                requested.pathname !== "/login" &&
                requested.pathname !== "/invite" &&
                !requested.pathname.startsWith("/api/")
              ) {
                return {
                  status: () => 307,
                  headers: () => ({
                    location: `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
                  }),
                };
              }
              return {
                status: () => 200,
                headers: () => ({}),
                json: async () => ({ data: { items: [], total: 0 } }),
              };
            },
          },
          locator: (selector: string) => {
            if (selector === "html") {
              return {
                __attr: () => toHtmlLang(activeLocale),
                getAttribute: async (attr: string) =>
                  attr === "lang" ? toHtmlLang(activeLocale) : null,
              };
            }
            if (selector === 'input[type="email"]') {
              return {
                fill: async (email: string) => {
                  activeRole = email.includes("+exporter@")
                    ? "exporter"
                    : "viewer";
                },
              };
            }
            if (selector === 'button[type="submit"]') {
              return {
                click: async () => {
                  if (currentUrl.pathname === "/login") {
                    currentUrl = new URL(`${CFG.origin}/`);
                    emit("/api/auth/agency/password-login", "POST", 200, {
                      data: { ok: true },
                    });
                  } else if (currentUrl.pathname === "/trip-records") {
                    currentUrl.searchParams.set("recordId", fixture.recordId);
                  } else if (currentUrl.pathname === "/reports/operations") {
                    currentUrl.searchParams.set("periodMonthFrom", "2025-01");
                    currentUrl.searchParams.set("periodMonthTo", "2026-11");
                    alertText =
                      activeLocale === "zh"
                        ? "報表期間過長，最多選擇 6 個曆月。"
                        : "The report period is too long. Choose at most six calendar months.";
                  }
                },
              };
            }
            if (selector.startsWith("main a[href=")) {
              return {
                click: async () => {
                  currentUrl = new URL(
                    `${CFG.origin}/trip-records/${fixture.recordId}`,
                  );
                },
              };
            }
            if (selector === "main tbody tr") {
              return { __count: () => 1 };
            }
            if (selector === "main dt") {
              return {
                filter: (opts: { hasText: RegExp }) => ({
                  locator: () => {
                    const re = opts.hasText;
                    let text = "";
                    if (re.test("Record ID")) text = fixture.recordId;
                    else if (re.test("Order ID / Trip ID"))
                      text = `${fixture.orderId} / ${fixture.tripId}`;
                    else if (re.test("Route Source (Provenance)"))
                      text = "Driver GPS trajectory";
                    else if (re.test("Collected Fare") || re.test("實收車資"))
                      text =
                        activeLocale === "zh"
                          ? "250 TWD (已請款)"
                          : "250 TWD (Captured (collected))";
                    else if (re.test("Toll") || re.test("通行費"))
                      text = "0 TWD";
                    else if (re.test("Reserved Time") || re.test("預約時間"))
                      text =
                        activeLocale === "zh"
                          ? "2026/11/20 05:01:00"
                          : "11/20/2026, 05:01:00";
                    else if (re.test("Generated At / Retained Until"))
                      text = "01/01/2030, 08:00:00";
                    return { __text: () => text };
                  },
                }),
              };
            }
            if (selector === "main") {
              return {
                getByRole: (role: string) => {
                  if (role !== "alert") return { __count: () => 0 };
                  if (currentUrl.pathname === "/invite") {
                    const txt =
                      activeLocale === "zh"
                        ? "邀請連結無效。請向平台管理者確認。"
                        : "Invalid invitation link. Please contact the platform administrator.";
                    return {
                      __text: () => txt,
                      __count: () => 1,
                      all: async () => [{ __text: () => txt }],
                    };
                  }
                  if (
                    currentUrl.pathname === "/reports/operations" &&
                    alertText
                  ) {
                    const txt = alertText;
                    return {
                      __text: () => txt,
                      __count: () => 2,
                      all: async () => [
                        { __text: () => txt },
                        { __text: () => txt },
                      ],
                    };
                  }
                  return {
                    __text: () => alertText,
                    __count: () => (alertText ? 1 : 0),
                    all: async () =>
                      alertText ? [{ __text: () => alertText }] : [],
                  };
                },
                getByText: (txt: string) => ({
                  __count: () =>
                    previewZeroVisible &&
                    txt === MATRIX_COPY[activeLocale].previewCountZero
                      ? 1
                      : 0,
                }),
              };
            }
            return { fill: async () => {}, click: async () => {} };
          },
          getByRole: (
            role: string,
            opts?: { name?: string | RegExp; exact?: boolean },
          ) => {
            const name = opts?.name;
            if (role === "button") {
              if (
                name === "切換語言至 English" ||
                name === "Switch language to Traditional Chinese"
              ) {
                return {
                  click: async () => {
                    activeLocale = name === "切換語言至 English" ? "en" : "zh";
                  },
                };
              }
              if (
                name === MATRIX_COPY.zh.previewBtn ||
                name === MATRIX_COPY.en.previewBtn
              ) {
                return {
                  click: async () => {
                    if (activeRole === "viewer") {
                      alertText =
                        MATRIX_COPY[activeLocale].tripExportsForbidden;
                      emit(
                        "/api/agency/trip-records/export-jobs/preview",
                        "POST",
                        403,
                        {
                          error: { code: "AUTH_SCOPE_DENIED" },
                        },
                      );
                    } else if (
                      currentUrl.searchParams.get("month") === "2099-13"
                    ) {
                      alertText = MATRIX_COPY[activeLocale].queryInvalid;
                      emit(
                        "/api/agency/trip-records/export-jobs/preview",
                        "POST",
                        400,
                        {
                          error: { code: "AGENCY_QUERY_INVALID" },
                        },
                      );
                    } else {
                      previewZeroVisible = true;
                      emit(
                        "/api/agency/trip-records/export-jobs/preview",
                        "POST",
                        201,
                        {
                          data: { record_count: 0 },
                        },
                      );
                    }
                  },
                };
              }
              return {
                focus: async () => {},
                evaluate: async () => ({
                  focused: true,
                  outlineVisible: true,
                  inBounds: true,
                }),
              };
            }
            if (role === "heading") {
              return {
                __matches:
                  name === headingForPath(currentUrl.pathname, activeLocale),
                waitFor: async () => {},
              };
            }
            if (role === "link") {
              if (currentUrl.pathname === "/login") {
                const redirectUri =
                  currentUrl.searchParams.get("redirect_uri") ?? "/";
                return {
                  getAttribute: async () =>
                    `/api/auth/agency/login?redirect_uri=${encodeURIComponent(redirectUri)}`,
                };
              }
              if (currentUrl.pathname === "/invite") {
                const token = currentUrl.searchParams.get("token");
                return {
                  getAttribute: async () =>
                    token ? `/api/auth/agency/login?token=${token}` : null,
                };
              }
              return { getAttribute: async () => null };
            }
            return {};
          },
        };

        return {
          setDefaultTimeout: () => {},
          setDefaultNavigationTimeout: () => {},
          newPage: async () => page,
          request: {
            get: async () => {
              const binding =
                activeRole === "viewer"
                  ? {
                      principal_id: "p-viewer-ops",
                      membership_id: "m-viewer-ops",
                      session_id: "s-viewer-ops",
                      roles: ["agency_viewer"],
                    }
                  : {
                      principal_id: "p-exporter-ops",
                      membership_id: "m-exporter-ops",
                      session_id: "s-exporter-ops",
                      roles: ["agency_exporter"],
                    };
              return {
                status: () => 200,
                json: async () => ({
                  data: {
                    active: true,
                    identity: {
                      realm: "agency",
                      actor_type: "agency_user",
                      agency_id: fixture.agencyId,
                      ...binding,
                    },
                  },
                }),
              };
            },
          },
          close: async () => {},
        };
      };

      launchMock.mockImplementationOnce(async () => ({
        newContext: async () => createFullRoleContext(),
        close: async () => {},
      }));

      try {
        process.chdir(tmpDir);
        try {
          await runLocaleProbeMain();
        } catch {
          // Other unrelated matrix checks may fail or remain pending; inspect the
          // actual operations collected into matrix:platform-admin-audit-chain.
        }
        const serialized = JSON.parse(
          readFileSync(
            join(tmpDir, ".artifacts", "agency-shared", "locale.json"),
            "utf8",
          ),
        ) as {
          checks: Array<Record<string, unknown>>;
        };
        return serialized.checks.find(
          (entry) => entry.check === "matrix:platform-admin-audit-chain",
        ) as Record<string, unknown>;
      } finally {
        process.chdir(originalCwd);
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    it(
      "reports the audit evidence as not provided when no bundle is given",
      async () => {
        const withoutBundle = await runFullLocaleOps(false);
        expect(withoutBundle).toBeDefined();
        expect(withoutBundle.status).toBe("pending");
        expect(withoutBundle.reason).toBe(
          "platform-admin-audit-evidence-not-provided",
        );
        expect(withoutBundle.totalOperationCount).toBe(6);
        expect(withoutBundle.correlatedOperationCount).toBe(0);
        expect(
          (
            withoutBundle.operationResults as Array<Record<string, unknown>>
          ).map((op) => op.operationKey),
        ).toEqual([
          "viewer:tripExports-forbidden:zh",
          "viewer:tripExports-forbidden:en",
          "exporter:tripExports-empty:zh",
          "exporter:tripExports-error:zh",
          "exporter:tripExports-empty:en",
          "exporter:tripExports-error:en",
        ]);
      },
      FULL_REPLAY_TIMEOUT_MS,
    );

    it(
      "reports the request id as missing when a same-SHA bundle is given",
      async () => {
        const withUnforwardedBundle = await runFullLocaleOps(true);
        expect(withUnforwardedBundle).toBeDefined();
        expect(withUnforwardedBundle.status).toBe("pending");
        expect(withUnforwardedBundle.reason).toBe(
          "correlatable-request-id-missing",
        );
        expect(withUnforwardedBundle.totalOperationCount).toBe(6);
        expect(withUnforwardedBundle.correlatedOperationCount).toBe(0);
        expect(
          (
            withUnforwardedBundle.operationResults as Array<
              Record<string, unknown>
            >
          ).map((op) => op.operationKey),
        ).toEqual([
          "viewer:tripExports-forbidden:zh",
          "viewer:tripExports-forbidden:en",
          "exporter:tripExports-empty:zh",
          "exporter:tripExports-error:zh",
          "exporter:tripExports-empty:en",
          "exporter:tripExports-error:en",
        ]);
      },
      FULL_REPLAY_TIMEOUT_MS,
    );
  });

  const runDirectForbidden = async (
    payload: Record<string, unknown>,
    locale: Locale = "en",
  ) => {
    const { page } = createShellPageStub({
      headings: {
        "/trip-records/exports": {
          zh: MATRIX_COPY.zh.tripExports,
          en: MATRIX_COPY.en.tripExports,
        },
      },
      previewButtonBehavior: () => ({
        kind: "setAlert",
        text: MATRIX_COPY[locale].tripExportsForbidden,
        httpStatus: 403,
        body: payload,
      }),
    });
    return verifyViewerTripExportsForbidden(
      page,
      CFG,
      locale,
      createExpectImpl(),
    );
  };

  const runMainWithViewerPreviewPayload = async (
    viewerPreviewPayload: Record<string, unknown>,
  ) => {
    const originalCwd = process.cwd();
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const gitDir = resolve(
      originalCwd,
      execFileSync("git", ["rev-parse", "--git-dir"], {
        encoding: "utf8",
      }).trim(),
    );
    const tmpDir = mkdtempSync(join(tmpdir(), "agency-locale-f5-"));
    const savedEnv: Record<string, string | undefined> = {};
    const fixture = {
      agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
      recordId: "mtr_fixture_f5",
      orderId: "order_fixture_f5",
      tripId: "trip_fixture_f5",
      serviceDate: "2026-11-20",
    };
    const tripRow = {
      record_id: fixture.recordId,
      order_id: fixture.orderId,
      trip_id: fixture.tripId,
      order_no_masked: "ORD...01",
      plate_no_masked: "TDA...08",
      reserved_at: "2026-11-19T21:01:00.000Z",
      pickup_at: "2026-11-19T21:01:33.000Z",
      dropoff_at: "2026-11-19T21:03:21.000Z",
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      currency: "TWD",
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00Z",
    };
    const nextEnv: Record<string, string | undefined> = {
      GITHUB_ACTIONS: "true",
      GITHUB_SHA: headSha,
      EXPECTED_DEFINITION_SHA: headSha,
      EXPECTED_RUNTIME_SHA: headSha,
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DEV_GCP_REGION: "us-central1",
      AGENCY_SHARED_FIXTURE: JSON.stringify(fixture),
      GITHUB_RUN_ID: "9990006",
      GITHUB_RUN_ATTEMPT: "1",
      GIT_DIR: gitDir,
      OPS_DEV_TEST_INVITEE_EMAIL: "agency-ops@example.invalid",
      OPS_DEV_AGENCY_VIEWER_PASSWORD: "synth-viewer-password",
      OPS_DEV_AGENCY_EXPORTER_PASSWORD: "synth-exporter-password",
      AGENCY_ID_TOKEN: undefined,
      AGENCY_ACCESS_AUDIT_EVIDENCE_PATH: undefined,
    };
    mkdirSync(join(tmpDir, ".artifacts", "agency-shared"), {
      recursive: true,
    });
    writeFileSync(
      join(tmpDir, ".artifacts", "agency-shared", "runtime-before.json"),
      JSON.stringify({
        definitionSha: headSha,
        runtimeSha: headSha,
        services: { agency: { origin: CFG.origin } },
      }),
    );
    for (const [k, v] of Object.entries(nextEnv)) {
      savedEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    const createRoleContext = () => {
      let activeRole: "viewer" | "exporter" = "viewer";
      let currentUrl = new URL(CFG.origin);
      let activeLocale: Locale = "zh";
      let alertText: string | null = null;
      let previewZeroVisible = false;
      const resolvers: Array<{
        predicate: (res: {
          url: () => string;
          request: () => { method: () => string };
        }) => boolean;
        resolve: (res: unknown) => void;
      }> = [];
      const emit = (
        pathname: string,
        method: string,
        status: number,
        payload: Record<string, unknown>,
      ) => {
        const res = {
          url: () => `${CFG.origin}${pathname}`,
          status: () => status,
          headers: () => ({}),
          request: () => ({ method: () => method, headers: () => ({}) }),
          json: async () => payload,
        };
        const idx = resolvers.findIndex((r) => r.predicate(res));
        if (idx >= 0) {
          const [entry] = resolvers.splice(idx, 1);
          entry!.resolve(res);
        }
      };
      const headingForPath = (pathname: string, loc: Locale): string => {
        if (pathname === "/login") return MATRIX_COPY[loc].loginTitle;
        if (pathname === "/invite") return MATRIX_COPY[loc].inviteTitle;
        if (pathname === "/") return MATRIX_COPY[loc].home;
        if (pathname === "/trip-records") return MATRIX_COPY[loc].tripRecords;
        if (pathname === "/trip-records/exports")
          return MATRIX_COPY[loc].tripExports;
        if (pathname.startsWith("/trip-records/"))
          return loc === "zh" ? "行程紀錄詳情" : "Trip Record Detail";
        if (pathname === "/reports/operations")
          return MATRIX_COPY[loc].operations;
        if (pathname === "/reports/daily-dispatch")
          return MATRIX_COPY[loc].dailyDispatch;
        if (pathname === "/reports/complaints")
          return MATRIX_COPY[loc].complaints;
        if (pathname === "/qualifications/vehicles")
          return MATRIX_COPY[loc].vehicles;
        if (pathname === "/qualifications/drivers")
          return MATRIX_COPY[loc].drivers;
        return MATRIX_COPY[loc].home;
      };
      const page = {
        url: () => currentUrl.toString(),
        goto: async (target: string) => {
          currentUrl = new URL(target);
          alertText = null;
          previewZeroVisible = false;
          return {
            status: () => 200,
            headers: () => ({ "x-drts-candidate-sha": headSha }),
          };
        },
        reload: async () => ({
          status: () => 200,
          headers: () => ({ "x-drts-candidate-sha": headSha }),
        }),
        waitForURL: async (cond: string | ((u: URL) => boolean)) => {
          if (typeof cond === "string") currentUrl = new URL(cond);
        },
        waitForResponse: (
          predicate: (res: {
            url: () => string;
            request: () => { method: () => string };
          }) => boolean,
        ) =>
          new Promise((resolveFn) => {
            resolvers.push({ predicate, resolve: resolveFn });
          }),
        waitForTimeout: async () => {},
        keyboard: { press: async () => {} },
        evaluate: async () => true,
        setViewportSize: async () => {},
        context: () => ({ addCookies: async () => {} }),
        request: {
          get: async (target: string) => {
            const requested = new URL(target);
            if (
              requested.pathname === "/api/agency/trip-records" ||
              requested.pathname === "/api/agency/reports/operations-summary"
            ) {
              return {
                status: () => 200,
                json: async () => ({ data: { total: 1, items: [tripRow] } }),
              };
            }
            if (
              requested.pathname ===
              `/api/agency/trip-records/${fixture.recordId}`
            ) {
              return {
                status: () => 200,
                json: async () => ({ data: tripRow }),
              };
            }
            if (
              requested.pathname !== "/login" &&
              requested.pathname !== "/invite" &&
              !requested.pathname.startsWith("/api/")
            ) {
              return {
                status: () => 307,
                headers: () => ({
                  location: `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
                }),
              };
            }
            return {
              status: () => 200,
              headers: () => ({}),
              json: async () => ({ data: { items: [], total: 0 } }),
            };
          },
        },
        locator: (selector: string) => {
          if (selector === "html") {
            return {
              __attr: () => toHtmlLang(activeLocale),
              getAttribute: async (attr: string) =>
                attr === "lang" ? toHtmlLang(activeLocale) : null,
            };
          }
          if (selector === 'input[type="email"]') {
            return {
              fill: async (email: string) => {
                activeRole = email.includes("+exporter@")
                  ? "exporter"
                  : "viewer";
              },
            };
          }
          if (selector === 'button[type="submit"]') {
            return {
              click: async () => {
                if (currentUrl.pathname === "/login") {
                  currentUrl = new URL(`${CFG.origin}/`);
                  emit("/api/auth/agency/password-login", "POST", 200, {
                    data: { ok: true },
                  });
                } else if (currentUrl.pathname === "/trip-records") {
                  currentUrl.searchParams.set("recordId", fixture.recordId);
                }
              },
            };
          }
          if (selector.startsWith("main a[href=")) {
            return {
              click: async () => {
                currentUrl = new URL(
                  `${CFG.origin}/trip-records/${fixture.recordId}`,
                );
              },
            };
          }
          if (selector === "main tbody tr") return { __count: () => 1 };
          if (selector === "main dt") {
            return {
              filter: (opts: { hasText: RegExp }) => ({
                locator: () => {
                  const re = opts.hasText;
                  let text = "";
                  if (re.test("Record ID")) text = fixture.recordId;
                  else if (re.test("Order ID / Trip ID"))
                    text = `${fixture.orderId} / ${fixture.tripId}`;
                  else if (re.test("Route Source (Provenance)"))
                    text = "Driver GPS trajectory";
                  else if (re.test("Collected Fare") || re.test("實收車資"))
                    text =
                      activeLocale === "zh"
                        ? "250 TWD (已請款)"
                        : "250 TWD (Captured (collected))";
                  else if (re.test("Toll") || re.test("通行費")) text = "0 TWD";
                  else if (re.test("Reserved Time") || re.test("預約時間"))
                    text =
                      activeLocale === "zh"
                        ? "2026/11/20 05:01:00"
                        : "11/20/2026, 05:01:00";
                  else if (re.test("Generated At / Retained Until"))
                    text = "01/01/2030, 08:00:00";
                  return { __text: () => text };
                },
              }),
            };
          }
          if (selector === "main") {
            return {
              getByRole: (r: string) =>
                r === "alert"
                  ? {
                      __text: () => alertText,
                      __count: () => (alertText ? 1 : 0),
                    }
                  : { __count: () => 0 },
              getByText: (txt: string) => ({
                __count: () =>
                  previewZeroVisible &&
                  txt === MATRIX_COPY[activeLocale].previewCountZero
                    ? 1
                    : 0,
              }),
            };
          }
          return { fill: async () => {}, click: async () => {} };
        },
        getByRole: (
          r: string,
          opts?: { name?: string | RegExp; exact?: boolean },
        ) => {
          const name = opts?.name;
          if (r === "button") {
            if (
              name === "切換語言至 English" ||
              name === "Switch language to Traditional Chinese"
            ) {
              return {
                click: async () => {
                  activeLocale = name === "切換語言至 English" ? "en" : "zh";
                },
              };
            }
            if (
              name === MATRIX_COPY.zh.previewBtn ||
              name === MATRIX_COPY.en.previewBtn
            ) {
              return {
                click: async () => {
                  if (activeRole === "viewer") {
                    alertText = MATRIX_COPY[activeLocale].tripExportsForbidden;
                    emit(
                      "/api/agency/trip-records/export-jobs/preview",
                      "POST",
                      403,
                      viewerPreviewPayload,
                    );
                  } else if (
                    currentUrl.searchParams.get("month") === "2099-13"
                  ) {
                    alertText = MATRIX_COPY[activeLocale].queryInvalid;
                    emit(
                      "/api/agency/trip-records/export-jobs/preview",
                      "POST",
                      400,
                      { error: { code: "AGENCY_QUERY_INVALID" } },
                    );
                  } else {
                    previewZeroVisible = true;
                    emit(
                      "/api/agency/trip-records/export-jobs/preview",
                      "POST",
                      201,
                      { data: { record_count: 0 } },
                    );
                  }
                },
              };
            }
            return {
              focus: async () => {},
              evaluate: async () => ({
                focused: true,
                outlineVisible: true,
                inBounds: true,
              }),
            };
          }
          if (r === "heading") {
            return {
              __matches:
                name === headingForPath(currentUrl.pathname, activeLocale),
              waitFor: async () => {},
            };
          }
          if (r === "link") {
            return { getAttribute: async () => "/api/auth/agency/login" };
          }
          return {};
        },
      };
      return {
        setDefaultTimeout: () => {},
        setDefaultNavigationTimeout: () => {},
        newPage: async () => page,
        request: {
          get: async () => ({
            status: () => 200,
            json: async () => ({
              data: {
                active: true,
                identity: {
                  realm: "agency",
                  actor_type: "agency_user",
                  agency_id: fixture.agencyId,
                  principal_id: activeRole === "viewer" ? "p-v-f5" : "p-e-f5",
                  membership_id: activeRole === "viewer" ? "m-v-f5" : "m-e-f5",
                  session_id: activeRole === "viewer" ? "s-v-f5" : "s-e-f5",
                  roles: [
                    activeRole === "viewer"
                      ? "agency_viewer"
                      : "agency_exporter",
                  ],
                },
              },
            }),
          }),
        },
        close: async () => {},
      };
    };

    launchMock.mockImplementationOnce(async () => ({
      newContext: async () => createRoleContext(),
      close: async () => {},
    }));

    try {
      process.chdir(tmpDir);
      let caughtError: Error | null = null;
      try {
        await runLocaleProbeMain();
      } catch (err) {
        caughtError = err as Error;
      }
      const serialized = JSON.parse(
        readFileSync(
          join(tmpDir, ".artifacts", "agency-shared", "locale.json"),
          "utf8",
        ),
      ) as {
        status: string;
        checks: Array<Record<string, unknown>>;
      };
      return { caughtError, serialized };
    } finally {
      process.chdir(originalCwd);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  describe("Round-2 Finding 5: verifyViewerTripExportsForbidden and shared-dev-locale.mjs main() reject BFF CSRF_TOKEN_INVALID and keep missing-code 403 pending", () => {
    it("verifyViewerTripExportsForbidden classifies all three refusals", async () => {
      const apiDenied = await runDirectForbidden({
        error: { code: "AUTH_SCOPE_DENIED" },
      });
      expect(apiDenied).toMatchObject({
        status: "verified",
        httpStatus: 403,
        errorCode: "AUTH_SCOPE_DENIED",
      });

      const csrfDenied = await runDirectForbidden({
        error: "CSRF_TOKEN_INVALID",
      });
      expect(csrfDenied).toMatchObject({
        status: "fail",
        reason: "bff-proxy-denial-not-api-scope-refusal",
        httpStatus: 403,
        errorCode: "CSRF_TOKEN_INVALID",
      });

      const missingCodeDenied = await runDirectForbidden({});
      expect(missingCodeDenied).toMatchObject({
        status: "pending",
        reason: "viewer-refusal-error-code-missing",
        httpStatus: 403,
        errorCode: null,
      });
    });

    it(
      "main() fails on BFF CSRF_TOKEN_INVALID",
      async () => {
        const csrfMain = await runMainWithViewerPreviewPayload({
          error: "CSRF_TOKEN_INVALID",
        });
        expect(csrfMain.caughtError?.message).toBe("probe-has-failed-checks");
        expect(csrfMain.serialized.status).toBe("fail");
        const csrfCheck = csrfMain.serialized.checks.find(
          (c) => c.check === "viewer:matrix:tripExports-forbidden:en",
        );
        expect(csrfCheck).toMatchObject({
          status: "fail",
          reason: "bff-proxy-denial-not-api-scope-refusal",
          errorCode: "CSRF_TOKEN_INVALID",
        });
        const csrfRouteState = csrfMain.serialized.checks.find(
          (c) => c.check === "viewer:matrix:route-state:tripExports:en",
        );
        expect(csrfRouteState?.status).toBe("fail");
      },
      FULL_REPLAY_TIMEOUT_MS,
    );

    it(
      "main() keeps a 403 without an error code pending",
      async () => {
        const missingCodeMain = await runMainWithViewerPreviewPayload({});
        const missingCheck = missingCodeMain.serialized.checks.find(
          (c) => c.check === "viewer:matrix:tripExports-forbidden:en",
        );
        expect(missingCheck).toMatchObject({
          status: "pending",
          reason: "viewer-refusal-error-code-missing",
          errorCode: null,
        });
        const missingRouteState = missingCodeMain.serialized.checks.find(
          (c) => c.check === "viewer:matrix:route-state:tripExports:en",
        );
        expect(missingRouteState?.status).toBe("pending");
      },
      FULL_REPLAY_TIMEOUT_MS,
    );

    it(
      "main() passes on API AUTH_SCOPE_DENIED",
      async () => {
        const scopeDeniedMain = await runMainWithViewerPreviewPayload({
          error: { code: "AUTH_SCOPE_DENIED" },
        });
        const scopeDeniedCheck = scopeDeniedMain.serialized.checks.find(
          (c) => c.check === "viewer:matrix:tripExports-forbidden:en",
        );
        expect(scopeDeniedCheck).toMatchObject({
          status: "pass",
          errorCode: "AUTH_SCOPE_DENIED",
        });
        const scopeDeniedRouteState = scopeDeniedMain.serialized.checks.find(
          (c) => c.check === "viewer:matrix:route-state:tripExports:en",
        );
        expect(scopeDeniedRouteState?.status).toBe("pass");
      },
      FULL_REPLAY_TIMEOUT_MS,
    );
  });

  describe.each([
    { shape: "flat", payload: { error: "SYNTHETIC_MARKER@example.invalid" } },
    {
      shape: "nested",
      payload: { error: { code: "SYNTHETIC_MARKER@example.invalid" } },
    },
  ])(
    "Round-3 Finding 2: never echoes unknown or email-like error codes into verifyViewerTripExportsForbidden or locale.json ($shape error code)",
    ({ payload }) => {
      it("verifyViewerTripExportsForbidden", async () => {
        const direct = await runDirectForbidden(payload);
        expect(direct).toMatchObject({
          status: "fail",
          reason: "unexpected-viewer-refusal-error-code",
          httpStatus: 403,
          errorCode: null,
        });
        expect(findSensitiveReceiptLeaks(direct)).toEqual([]);
        expect(JSON.stringify(direct)).not.toContain(
          "SYNTHETIC_MARKER@example.invalid",
        );
      });

      it(
        "main() and locale.json",
        async () => {
          const mainRun = await runMainWithViewerPreviewPayload(payload);
          expect(mainRun.caughtError?.message).toBe("probe-has-failed-checks");
          expect(mainRun.serialized.status).toBe("fail");
          const checkEntry = mainRun.serialized.checks.find(
            (c) => c.check === "viewer:matrix:tripExports-forbidden:en",
          );
          expect(checkEntry).toMatchObject({
            status: "fail",
            reason: "unexpected-viewer-refusal-error-code",
            errorCode: null,
          });
          expect(findSensitiveReceiptLeaks(checkEntry)).toEqual([]);
          expect(hasSensitiveStringPattern(mainRun.serialized)).toBe(false);
          expect(JSON.stringify(mainRun.serialized)).not.toContain(
            "SYNTHETIC_MARKER@example.invalid",
          );
        },
        FULL_REPLAY_TIMEOUT_MS,
      );
    },
  );

  it(
    "Round-4 Finding 4: rejects contradictory 403 viewer refusal responses that also contain data in verifyViewerTripExportsForbidden and locale.mjs main()",
    async () => {
      const contradictoryPayload = {
        error: { code: "AUTH_SCOPE_DENIED" },
        data: { job_id: "JOB-v", status: "pending", idempotent_replay: false },
      };
      await expect(runDirectForbidden(contradictoryPayload)).rejects.toThrow(
        "api-error-envelope-unexpected-data",
      );

      const mainRun =
        await runMainWithViewerPreviewPayload(contradictoryPayload);
      expect(mainRun.caughtError?.message).toBe("probe-has-failed-checks");
      expect(mainRun.serialized.status).toBe("fail");
      const checkEntry = mainRun.serialized.checks.find(
        (c) => c.check === "viewer:matrix:tripExports-forbidden:en",
      );
      expect(checkEntry).toMatchObject({
        status: "fail",
        reason: "api-error-envelope-unexpected-data",
      });
      expect(JSON.stringify(mainRun.serialized)).not.toContain("JOB-v");
    },
    FULL_REPLAY_TIMEOUT_MS,
  );

  it(
    "Round-5 Finding 6: rejects flat proxy { error: AUTH_SCOPE_DENIED } in verifyViewerTripExportsForbidden and locale.mjs main()",
    async () => {
      const flatDenied = await runDirectForbidden({
        error: "AUTH_SCOPE_DENIED",
      });
      expect(flatDenied).toMatchObject({
        status: "fail",
        reason: "bff-proxy-denial-not-api-scope-refusal",
        httpStatus: 403,
        errorCode: null,
      });

      const flatMain = await runMainWithViewerPreviewPayload({
        error: "AUTH_SCOPE_DENIED",
      });
      expect(flatMain.caughtError?.message).toBe("probe-has-failed-checks");
      expect(flatMain.serialized.status).toBe("fail");
      const checkEntry = flatMain.serialized.checks.find(
        (c) => c.check === "viewer:matrix:tripExports-forbidden:en",
      );
      expect(checkEntry).toMatchObject({
        status: "fail",
        reason: "bff-proxy-denial-not-api-scope-refusal",
        errorCode: null,
      });
    },
    FULL_REPLAY_TIMEOUT_MS,
  );

  it("Round-12 Finding 1B: scopes locale save() sensitive-key exceptions strictly to the three safe matrix entries and blocks arbitrary token/cookieValue/noSessionCookie leaks", () => {
    const originalCwd = process.cwd();
    const tmpDir = mkdtempSync(join(tmpdir(), "r12-f1b-"));
    try {
      process.chdir(tmpDir);
      for (const forbiddenField of [
        "token",
        "cookieValue",
        "noSessionCookie",
      ]) {
        expect(() =>
          saveLocaleProbeReceipt("locale", {
            checks: [
              {
                check: "matrix:platform-admin-audit-chain",
                nested: { [forbiddenField]: "SYNTHETIC_PRIVATE_VALUE" },
              },
            ],
          }),
        ).toThrow("sensitive-field-detected-in-receipt");

        expect(() =>
          saveLocaleProbeReceipt("trip-record", {
            checks: [
              {
                check: "matrix:invite-token-preserved-across-locale",
                [forbiddenField]:
                  forbiddenField === "token"
                    ? "matrix-harness-placeholder-token"
                    : forbiddenField === "cookieValue"
                      ? "fr"
                      : true,
                syntheticPlaceholderToken: true,
              },
            ],
          }),
        ).toThrow("sensitive-field-detected-in-receipt");
      }

      // Wrong value or missing syntheticPlaceholderToken on matching check label still fails
      expect(() =>
        saveLocaleProbeReceipt("locale", {
          checks: [
            {
              check: "matrix:invite-token-preserved-across-locale",
              token: "SYNTHETIC_PRIVATE_VALUE",
              syntheticPlaceholderToken: true,
            },
          ],
        }),
      ).toThrow("sensitive-field-detected-in-receipt");

      expect(() =>
        saveLocaleProbeReceipt("locale", {
          checks: [
            {
              check: "matrix:illegal-locale-cookie-fallback",
              cookieValue: "en",
            },
          ],
        }),
      ).toThrow("sensitive-field-detected-in-receipt");

      // Preserves the three legitimate locale-matrix entries
      expect(() =>
        saveLocaleProbeReceipt("locale", {
          checks: [
            {
              check: "matrix:illegal-locale-cookie-fallback",
              path: "/login",
              cookieValue: "fr",
              fellBackTo: "zh-Hant",
              httpStatus: 200,
            },
            {
              check: "matrix:redirect-uri-bounce:tripExports",
              path: "/trip-records/exports",
              redirectedTo: "/login?redirect_uri=%2Ftrip-records%2Fexports",
              noSessionCookie: true,
            },
            {
              check: "matrix:invite-token-preserved-across-locale",
              token: "matrix-harness-placeholder-token",
              syntheticPlaceholderToken: true,
              loginAttempted: false,
              status: "verified",
            },
          ],
        }),
      ).not.toThrow();

      const written = JSON.parse(
        readFileSync(
          join(tmpDir, ".artifacts", "agency-shared", "locale.json"),
          "utf8",
        ),
      ) as { checks: Array<Record<string, unknown>> };
      expect(written.checks).toHaveLength(3);
    } finally {
      process.chdir(originalCwd);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("DEV-FIX-0E07152987158BAC probe failure reason codes, timing, cascading separation, and secret non-leakage", () => {
  async function runOfflineProbe(
    probeName: string,
    operation: Parameters<RealProbe>[1],
  ) {
    const originalCwd = process.cwd();
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const gitDir = resolve(
      originalCwd,
      execFileSync("git", ["rev-parse", "--git-dir"], {
        encoding: "utf8",
      }).trim(),
    );
    const tmpDir = mkdtempSync(join(tmpdir(), "agency-failure-codes-"));
    const savedEnv: Record<string, string | undefined> = {};
    const fixture = {
      agencyId: "agency_1f1710fc6d5041e785f9ed529d2fcdd0",
      recordId: "mtr_fixture_failure_codes",
      orderId: "order_fixture_failure_codes",
      tripId: "trip_fixture_failure_codes",
      serviceDate: "2026-11-20",
    };
    const nextEnv: Record<string, string> = {
      GITHUB_ACTIONS: "true",
      GITHUB_SHA: headSha,
      EXPECTED_DEFINITION_SHA: headSha,
      EXPECTED_RUNTIME_SHA: headSha,
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DEV_GCP_REGION: "us-central1",
      AGENCY_SHARED_FIXTURE: JSON.stringify(fixture),
      GITHUB_RUN_ID: "9990042",
      GITHUB_RUN_ATTEMPT: "1",
      GIT_DIR: gitDir,
    };
    mkdirSync(join(tmpDir, ".artifacts", "agency-shared"), { recursive: true });
    writeFileSync(
      join(tmpDir, ".artifacts", "agency-shared", "runtime-before.json"),
      JSON.stringify({
        definitionSha: headSha,
        runtimeSha: headSha,
        services: { agency: { origin: CFG.origin } },
      }),
    );
    for (const [key, value] of Object.entries(nextEnv)) {
      savedEnv[key] = process.env[key];
      process.env[key] = value;
    }
    let caughtError: Error | null = null;
    try {
      process.chdir(tmpDir);
      try {
        await probe(probeName, operation);
      } catch (error) {
        caughtError = error as Error;
      }
      const raw = readFileSync(
        join(tmpDir, ".artifacts", "agency-shared", `${probeName}.json`),
        "utf8",
      );
      return {
        raw,
        serialized: JSON.parse(raw) as {
          status: string;
          pendingChecks?: string[];
          checks: Array<Record<string, unknown>>;
        },
        caughtError,
      };
    } finally {
      process.chdir(originalCwd);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it("distinguishes navigation timeout from text mismatch instead of collapsing both to native-browser-or-contract-check-failed", async () => {
    const { serialized, caughtError } = await runOfflineProbe(
      "locale-reason-red-repro",
      async (_browser, _cfg, record) => {
        await record("exporter:matrix:complaints:en", async () => {
          throw new Error(
            'page.goto: Timeout 60000ms exceeded.\nCall log:\n  - navigating to "https://fixture.invalid/reports/complaints?token=fake-query-token", waiting until "load"',
          );
        });
        await record("exporter:matrix:operations:en", async () => {
          throw new Error(
            'expect(locator).toHaveText(expected) failed\n\nLocator:  locator(\'h1\')\nExpected: "Monthly Complaint Statistics"\nReceived: "Wrong Heading"\nTimeout:  1200ms\n\nCall log:\n  - Expect "to.have.text" with timeout 1200ms\n  - waiting for locator(\'h1\')\n    5 × locator resolved to <h1>Wrong Heading</h1>\n      - unexpected value "Wrong Heading"',
          );
        });
      },
    );

    expect(caughtError?.message).toBe("probe-has-failed-checks");
    expect(serialized.status).toBe("fail");
    const complaints = serialized.checks.find(
      (c) => c.check === "exporter:matrix:complaints:en",
    );
    const operations = serialized.checks.find(
      (c) => c.check === "exporter:matrix:operations:en",
    );
    expect(complaints?.reason).toBe("navigation-timeout");
    expect(operations?.reason).toBe("text-mismatch");
  });

  it("classifies real Playwright 1.59.1 Chromium error messages accurately and falls back to the generic code only for unclassifiable, non-mapped, or untrusted errors", async () => {
    const ESC = String.fromCharCode(27);
    const cases: Array<{ label: string; error: unknown; expected: string }> = [
      {
        label: "nav-goto-timeout",
        error: new Error(
          'page.goto: Timeout 60000ms exceeded.\nCall log:\n  - navigating to "https://fixture.invalid/reports/complaints?token=fake-secret", waiting until "load"',
        ),
        expected: PROBE_FAILURE_CODES.NAVIGATION_TIMEOUT,
      },
      {
        label: "nav-reload-timeout",
        error: new Error("page.reload: Timeout 60000ms exceeded."),
        expected: PROBE_FAILURE_CODES.NAVIGATION_TIMEOUT,
      },
      {
        label: "nav-wait-for-url-timeout",
        error: new Error("page.waitForURL: Timeout 30000ms exceeded."),
        expected: PROBE_FAILURE_CODES.NAVIGATION_TIMEOUT,
      },
      {
        label: "req-page-request-timeout",
        error: new Error(
          "apiRequestContext.get: Timeout 1500ms exceeded.\nCall log:\n  - → GET http://127.0.0.1:45227/slow\n    - user-agent: HeadlessChrome",
        ),
        expected: PROBE_FAILURE_CODES.REQUEST_TIMEOUT,
      },
      {
        label: "req-wait-for-response-timeout",
        error: new Error(
          'page.waitForResponse: Timeout 1500ms exceeded while waiting for event "response"\n=========================== logs ===========================\nwaiting for response "**/never"\n============================================================',
        ),
        expected: PROBE_FAILURE_CODES.REQUEST_TIMEOUT,
      },
      {
        label: "req-redirect-loop",
        error: new Error(
          "apiRequestContext.get: Max redirect count exceeded\nCall log:\n  21 × → GET http://127.0.0.1:37355/loop\n    - ← 302 Found",
        ),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
      {
        label: "elem-to-be-visible-missing",
        error: new Error(
          "expect(locator).toBeVisible() failed\n\nLocator: getByRole('heading', { name: 'Trips', exact: true })\nExpected: visible\nTimeout: 1200ms\nError: element(s) not found\n\nCall log:\n  - Expect \"to.be.visible\" with timeout 1200ms\n  - waiting for getByRole('heading', { name: 'Trips', exact: true })",
        ),
        expected: PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND,
      },
      {
        label: "elem-to-be-visible-hidden",
        error: new Error(
          "expect(locator).toBeVisible() failed\n\nLocator: locator('h1')\nExpected: visible\nReceived: hidden\nTimeout: 1200ms\n\nCall log:\n  - Expect \"to.be.visible\" with timeout 1200ms\n  - waiting for locator('h1')",
        ),
        expected: PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND,
      },
      {
        label: "elem-strict-mode-duplicate",
        error: new Error(
          "expect(locator).toBeVisible() failed\n\nLocator: getByRole('heading', { name: 'Trips', exact: true })\nExpected: visible\nError: strict mode violation: getByRole('heading', { name: 'Trips', exact: true }) resolved to 2 elements:\n    1) <h1>Trips</h1> aka getByRole('heading', { name: 'Trips' }).first()\n    2) <h1>Trips</h1> aka getByRole('heading', { name: 'Trips' }).nth(1)\n\nCall log:\n  - Expect \"to.be.visible\" with timeout 1200ms\n  - waiting for getByRole('heading', { name: 'Trips', exact: true })",
        ),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
      {
        label: "elem-click-missing-timeout",
        error: new Error(
          'locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for getByRole("button", { name: "Sign out" })',
        ),
        expected: PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND,
      },
      {
        label: "elem-click-disabled-timeout",
        error: new Error(
          "locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Go' })\n    - locator resolved to <button disabled>Go</button>\n  - attempting click action\n    2 × waiting for element to be visible, enabled and stable\n      - element is not enabled",
        ),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
      {
        label: "elem-click-covered-timeout",
        error: new Error(
          "locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for getByRole('button')\n    - locator resolved to <button>Go</button>\n  - attempting click action\n    2 × waiting for element to be visible, enabled and stable\n      - element is visible, enabled and stable\n      - scrolling into view if needed\n      - done scrolling\n      - <div>cover</div> intercepts pointer events\n    - retrying click action",
        ),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
      {
        label: "elem-click-moving-timeout",
        error: new Error(
          "locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator('button')\n    - locator resolved to <button>Go</button>\n  - attempting click action\n    2 × waiting for element to be visible, enabled and stable\n      - element is not stable\n    - retrying click action",
        ),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
      {
        label: "elem-fill-readonly-timeout",
        error: new Error(
          'locator.fill: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator(\'input[name=a]\')\n    - locator resolved to <input name="a" readonly/>\n    - fill("a")\n  - attempting fill action\n    2 × waiting for element to be visible, enabled and editable\n      - element is not editable\n    - retrying fill action',
        ),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
      {
        label: "elem-to-have-text-missing",
        error: new Error(
          "expect(locator).toHaveText(expected) failed\n\nLocator:  locator('main').getByRole('alert')\nExpected: \"Expected copy\"\nTimeout:  1200ms\nError: element(s) not found\n\nCall log:\n  - Expect \"to.have.text\" with timeout 1200ms\n  - waiting for locator('main').getByRole('alert')",
        ),
        expected: PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND,
      },
      {
        label: "text-to-have-text-alert-with-call-log",
        error: new Error(
          'expect(locator).toHaveText(expected) failed\n\nLocator:  locator(\'main\').getByRole(\'alert\')\nExpected: "Expected copy"\nReceived: "Other text"\nTimeout:  1200ms\n\nCall log:\n  - Expect "to.have.text" with timeout 1200ms\n  - waiting for locator(\'main\').getByRole(\'alert\')\n    5 × locator resolved to <p role="alert">Other text</p>\n      - unexpected value "Other text"',
        ),
        expected: PROBE_FAILURE_CODES.TEXT_MISMATCH,
      },
      {
        label: "text-to-have-text-css-with-call-log",
        error: new Error(
          'expect(locator).toHaveText(expected) failed\n\nLocator:  locator(\'h1\')\nExpected: "Trips"\nReceived: "Wrong Heading"\nTimeout:  1200ms\n\nCall log:\n  - Expect "to.have.text" with timeout 1200ms\n  - waiting for locator(\'h1\')\n    5 × locator resolved to <h1>Wrong Heading</h1>\n      - unexpected value "Wrong Heading"',
        ),
        expected: PROBE_FAILURE_CODES.TEXT_MISMATCH,
      },
      {
        label: "text-to-contain-text-with-call-log",
        error: new Error(
          'expect(locator).toContainText(expected) failed\n\nLocator: locator(\'dd\')\nExpected substring: "0 TWD!"\nReceived string:    "9 TWD"\nTimeout: 1200ms\n\nCall log:\n  - Expect "to.have.text" with timeout 1200ms\n  - waiting for locator(\'dd\')\n    5 × locator resolved to <dd>9 TWD</dd>\n      - unexpected value "9 TWD"',
        ),
        expected: PROBE_FAILURE_CODES.TEXT_MISMATCH,
      },
      {
        label: "text-not-to-contain-text-with-call-log",
        error: new Error(
          'expect(locator).not.toContainText(expected) failed\n\nLocator: locator(\'dd\')\nExpected substring: not "TWD"\nReceived string: "9 TWD"\nTimeout: 1200ms\n\nCall log:\n  - Expect "to.have.text" with timeout 1200ms\n  - waiting for locator(\'dd\')\n    5 × locator resolved to <dd>9 TWD</dd>\n      - unexpected value "9 TWD"',
        ),
        expected: PROBE_FAILURE_CODES.TEXT_MISMATCH,
      },
      {
        label: "text-to-have-attribute-with-call-log",
        error: new Error(
          'expect(locator).toHaveAttribute(expected) failed\n\nLocator:  locator(\'html\')\nExpected: "en"\nReceived: "zh-Hant"\nTimeout:  1200ms\n\nCall log:\n  - Expect "to.have.attribute.value" with timeout 1200ms\n  - waiting for locator(\'html\')\n    5 × locator resolved to <html lang="zh-Hant">…</html>\n      - unexpected value "zh-Hant"',
        ),
        expected: PROBE_FAILURE_CODES.TEXT_MISMATCH,
      },
      {
        label: "text-page-says-status-code-404",
        error: new Error(
          'expect(locator).toHaveText(expected) failed\n\nLocator:  locator(\'main\').getByRole(\'alert\')\nExpected: "Expected copy"\nReceived: "Request failed with status code 404"\nTimeout:  1200ms\n\nCall log:\n  - Expect "to.have.text" with timeout 1200ms\n  - waiting for locator(\'main\').getByRole(\'alert\')\n    5 × locator resolved to <p role="alert">Request failed with status code 404</p>\n      - unexpected value "Request failed with status code 404"',
        ),
        expected: PROBE_FAILURE_CODES.TEXT_MISMATCH,
      },
      {
        label: "count-expected-2-received-0",
        error: new Error(
          "expect(locator).toHaveCount(expected) failed\n\nLocator:  locator('main').getByRole('alert')\nExpected: 2\nReceived: 0\nTimeout:  1200ms\n\nCall log:\n  - Expect \"to.have.count\" with timeout 1200ms\n  - waiting for locator('main').getByRole('alert')",
        ),
        expected: PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND,
      },
      {
        label: "count-expected-1-received-2",
        error: new Error(
          "expect(locator).toHaveCount(expected) failed\n\nLocator:  locator('main tbody tr')\nExpected: 1\nReceived: 2\nTimeout:  1200ms\n\nCall log:\n  - Expect \"to.have.count\" with timeout 1200ms\n  - waiting for locator('main tbody tr')\n    5 × locator resolved to 2 elements\n      - unexpected value \"2\"",
        ),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
      {
        label: "count-expected-0-received-1",
        error: new Error(
          "expect(locator).toHaveCount(expected) failed\n\nLocator:  locator('main').getByRole('alert')\nExpected: 0\nReceived: 1\nTimeout:  1200ms\n\nCall log:\n  - Expect \"to.have.count\" with timeout 1200ms\n  - waiting for locator('main').getByRole('alert')\n    5 × locator resolved to 1 element\n      - unexpected value \"1\"",
        ),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
      {
        label: "page-closed-mid-check",
        error: new Error(
          "locator.click: Target page, context or browser has been closed\nCall log:\n  - waiting for locator('nope')",
        ),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
      {
        label: "conn-refused",
        error: new Error("page.goto: net::ERR_CONNECTION_REFUSED at https://x"),
        expected: PROBE_FAILURE_CODES.CONNECTION_FAILED,
      },
      {
        label: "conn-reset",
        error: new Error("net::ERR_CONNECTION_RESET"),
        expected: PROBE_FAILURE_CODES.CONNECTION_FAILED,
      },
      {
        label: "conn-econnrefused",
        error: new Error("connect ECONNREFUSED 127.0.0.1:443"),
        expected: PROBE_FAILURE_CODES.CONNECTION_FAILED,
      },
      {
        label: "conn-fetch-cause",
        error: new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }),
        expected: PROBE_FAILURE_CODES.CONNECTION_FAILED,
      },
      {
        label: "conn-socket-hang-up",
        error: new Error("socket hang up"),
        expected: PROBE_FAILURE_CODES.CONNECTION_FAILED,
      },
      {
        label: "conn-request-aborted",
        error: new Error(
          "apiRequestContext.get: aborted\nCall log:\n  - → GET http://127.0.0.1:37355/partial\n  - ← 200 OK\n    - content-length: 999",
        ),
        expected: PROBE_FAILURE_CODES.CONNECTION_FAILED,
      },
      {
        label: "http-net-err",
        error: new Error(
          "page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE at https://x",
        ),
        expected: PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH,
      },
      {
        label: "http-to-be-ok",
        error: new Error("expect(response).toBeOK() failed with status 503"),
        expected: PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH,
      },
      {
        label: "http-to-be-ok-ansi-colored",
        error: new Error(
          `${ESC}[2mexpect(${ESC}[22m${ESC}[31mapiResponse${ESC}[39m${ESC}[2m).${ESC}[22mtoBeOK${ESC}[2m()${ESC}[22m failed`,
        ),
        expected: PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH,
      },
      {
        label: "http-unexpected-status",
        error: new Error("Unexpected HTTP status 502 (expected 200)"),
        expected: PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH,
      },
      {
        label: "preserved-observed-viewer-refusal-required",
        error: new Error("observed-viewer-refusal-required"),
        expected: "observed-viewer-refusal-required",
      },
      {
        label: "preserved-viewer-refusal-persistence-override-not-allowed",
        error: new Error("viewer-refusal-persistence-override-not-allowed"),
        expected: "viewer-refusal-persistence-override-not-allowed",
      },
      {
        label: "preserved-api-error-envelope-unexpected-data",
        error: new Error("api-error-envelope-unexpected-data"),
        expected: "api-error-envelope-unexpected-data",
      },
      {
        label: "unknown-unclassifiable",
        error: new Error("something completely unexpected happened"),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
      {
        label: "unknown-hyphenated-fake-secret",
        error: new Error("synth-viewer-secret-value"),
        expected: PROBE_FAILURE_CODES.UNKNOWN,
      },
    ];

    for (const item of cases) {
      expect(classifyProbeFailureReason(item.error)).toBe(item.expected);
    }

    const { serialized, caughtError } = await runOfflineProbe(
      "locale-all-codes",
      async (_browser, _cfg, record) => {
        for (const item of cases) {
          await record(`check:${item.label}`, async () => {
            throw item.error;
          });
        }
      },
    );
    expect(caughtError?.message).toBe("probe-has-failed-checks");
    expect(serialized.status).toBe("fail");
    for (const item of cases) {
      const entry = serialized.checks.find(
        (c) => c.check === `check:${item.label}`,
      );
      expect(entry).toMatchObject({
        status: "fail",
        reason: item.expected,
        failureOrigin: "independent",
      });
    }
  });

  it("reports http-status-mismatch with observed httpStatus when verifyLocaleDetail reload returns HTTP 503", async () => {
    const row = {
      record_id: "mtr_fixture_reload_503",
      order_id: "order_fixture_reload_503",
      trip_id: "trip_fixture_reload_503",
      collected_fare_minor: 25000,
      currency: "TWD",
      payment_status: "captured",
      toll_minor: 0,
      reserved_at: "2026-11-19T21:01:00.000Z",
    };
    const fakePage = {
      url: () => `${CFG.origin}/trip-records/${row.record_id}`,
      setViewportSize: async () => {},
      keyboard: { press: async () => {} },
      evaluate: async () => true,
      getByRole: () => ({
        focus: async () => {},
        evaluate: async () => ({
          focused: true,
          visible: true,
          inViewport: true,
        }),
      }),
      locator: (selector: string) => {
        if (selector === "main dt") {
          return {
            filter: (opts: { hasText: RegExp }) => ({
              locator: () => {
                const re = opts.hasText;
                let text = "";
                if (re.test("Collected Fare")) text = "250 TWD";
                else if (re.test("Toll")) text = "0 TWD";
                else if (re.test("Reserved Time"))
                  text = "11/20/2026, 05:01:00";
                return { __text: () => text };
              },
            }),
          };
        }
        return {};
      },
      reload: async () => ({
        status: () => 503,
        headers: () => ({ "x-drts-candidate-sha": CFG.runtimeSha }),
      }),
    };
    const expectStub = (target: Record<string, unknown>) => ({
      toContainText: async (expected: string) => {
        const text = (target.__text as (() => string) | undefined)?.() ?? "";
        if (!text.includes(expected)) {
          throw new Error(`expected "${text}" to contain "${expected}"`);
        }
      },
      not: {
        toContainText: async (unexpected: string) => {
          const text = (target.__text as (() => string) | undefined)?.() ?? "";
          if (text.includes(unexpected)) {
            throw new Error(
              `expected "${text}" not to contain "${unexpected}"`,
            );
          }
        },
      },
      toHaveText: async (expected: string) => {
        const text = (target.__text as (() => string) | undefined)?.() ?? "";
        if (text !== expected) {
          throw new Error(`expected "${text}" to equal "${expected}"`);
        }
      },
      toBeVisible: async () => {},
    });

    const { serialized, caughtError } = await runOfflineProbe(
      "locale-reload-503",
      async (_browser, cfg, record) => {
        await record("exporter:detail:en", () =>
          verifyLocaleDetail(fakePage, cfg, row, "en", expectStub),
        );
      },
    );
    expect(caughtError?.message).toBe("probe-has-failed-checks");
    expect(serialized.status).toBe("fail");
    const entry = serialized.checks.find(
      (c) => c.check === "exporter:detail:en",
    );
    expect(entry).toMatchObject({
      status: "fail",
      reason: PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH,
      httpStatus: 503,
      failureOrigin: "independent",
    });
  });

  it("records monotonically non-decreasing startedOffsetMs and durationMs on pass, pending, and fail checks", async () => {
    const { serialized, caughtError } = await runOfflineProbe(
      "locale-timing-fields",
      async (_browser, _cfg, record) => {
        await record("step:pass-delayed", async () => {
          await new Promise((resolveFn) => setTimeout(resolveFn, 25));
          return { ok: true };
        });
        await record("step:pending", async () => ({
          status: "pending",
          reason: "awaiting-sample",
        }));
        await record("step:fail", async () => {
          throw new Error("page.goto: Timeout 60000ms exceeded.");
        });
      },
    );

    expect(caughtError?.message).toBe("probe-has-failed-checks");
    expect(serialized.status).toBe("fail");
    expect(serialized.checks).toHaveLength(3);
    let prevOffset = 0;
    for (const entry of serialized.checks) {
      expect(Number.isInteger(entry.startedOffsetMs)).toBe(true);
      expect(Number.isInteger(entry.durationMs)).toBe(true);
      expect(entry.startedOffsetMs as number).toBeGreaterThanOrEqual(
        prevOffset,
      );
      expect(entry.durationMs as number).toBeGreaterThanOrEqual(0);
      prevOffset = entry.startedOffsetMs as number;
    }
    expect(serialized.checks[0]!.durationMs as number).toBeGreaterThan(0);
    expect(serialized.checks[1]!.startedOffsetMs as number).toBeGreaterThan(
      serialized.checks[0]!.startedOffsetMs as number,
    );
  });

  it("separates cascading route-state and prerequisite failures from independent failures without retrying", async () => {
    const complaintsEntry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "complaints",
    ) as PathEntry;
    const bounceCheck = "matrix:redirect-uri-bounce:complaints";

    const buildComplaintsPage = () =>
      createShellPageStub({
        headings: {
          "/reports/complaints": {
            zh: MATRIX_COPY.zh.complaints,
            en: MATRIX_COPY.en.complaints,
          },
        },
        apiGetHandler: (url) =>
          url.searchParams.has("periodMonthFrom") &&
          url.searchParams.get("periodMonthFrom") === "2099-13"
            ? {
                status: 400,
                body: { error: { code: "AGENCY_QUERY_INVALID" } },
              }
            : {
                status: 200,
                body: { data: { items: [], total: 0 } },
              },
        textNodeCounts: { [MATRIX_COPY.en.empty]: 1 },
        alertText: MATRIX_COPY.en.queryInvalid,
      }).page;

    // Case A: route-state cascades from primary failure; Case B: both independent;
    // Case C: prerequisite check cascades from prior detail-via-list failure.
    let primaryAttempts = 0;
    let independentAttempts = 0;
    const { serialized, caughtError } = await runOfflineProbe(
      "locale-cascade-separation",
      async (_browser, _cfg, record) => {
        await record(bounceCheck, async () => ({ noSessionCookie: true }));

        // Case A: exact complaints:en pair (primary timeout -> route-state cascading)
        await record("exporter:matrix:complaints:en", async () => {
          primaryAttempts += 1;
          throw new Error(
            'page.goto: Timeout 60000ms exceeded.\nCall log:\n  - navigating to "https://fixture.invalid/reports/complaints"',
          );
        });
        await record("exporter:matrix:route-state:complaints:en", () =>
          pathRouteStateReceipt(
            buildComplaintsPage(),
            CFG,
            complaintsEntry,
            "en",
            createExpectImpl(),
            "exporter",
            record,
          ),
        );

        // Case B: independent failure on route-state itself
        await record("exporter:matrix:operations:en", async () => {
          throw new Error("page.goto: Timeout 60000ms exceeded.");
        });
        await record("exporter:matrix:route-state:operations:en", async () => {
          independentAttempts += 1;
          throw new Error(
            'Error: expect(locator).toHaveText(expected)\nExpected string: "Six-Month Operations Summary"\nReceived string: "Unexpected"',
          );
        });

        // Case C: prerequisite failure cascades from failed list lookup
        await record("exporter:locale-detail-via-list", async () => {
          throw new TypeError("fetch failed", {
            cause: { code: "ECONNREFUSED" },
          });
        });
        await record(
          "exporter:detail:zh",
          async () => {
            probeCheck(false, "detail-prerequisite");
            return {};
          },
          { prerequisiteChecks: ["exporter:locale-detail-via-list"] },
        );
      },
    );

    expect(caughtError?.message).toBe("probe-has-failed-checks");
    expect(serialized.status).toBe("fail");
    expect(primaryAttempts).toBe(1);
    expect(independentAttempts).toBe(1);

    const byName = new Map(
      serialized.checks.map((entry) => [String(entry.check), entry]),
    );
    const primary = byName.get("exporter:matrix:complaints:en")!;
    expect(primary.status).toBe("fail");
    expect(primary.reason).toBe(PROBE_FAILURE_CODES.NAVIGATION_TIMEOUT);
    expect(primary.failureOrigin).toBe("independent");
    expect(primary.cascadedFrom).toBeUndefined();

    const cascadedRouteState = byName.get(
      "exporter:matrix:route-state:complaints:en",
    )!;
    expect(cascadedRouteState.status).toBe("fail");
    expect(cascadedRouteState.failureOrigin).toBe("cascading");
    expect(cascadedRouteState.cascadedFrom).toEqual([
      "exporter:matrix:complaints:en",
    ]);
    expect(cascadedRouteState.reason).toBe(CASCADING_FAILURE_REASON);
    const normalState = (
      cascadedRouteState.routeStates as Record<string, Record<string, unknown>>
    ).normal!;
    expect(
      (normalState.sourceChecks as Array<Record<string, unknown>>)[0]?.reason,
    ).toBe(PROBE_FAILURE_CODES.NAVIGATION_TIMEOUT);

    const independentRouteState = byName.get(
      "exporter:matrix:route-state:operations:en",
    )!;
    expect(independentRouteState.status).toBe("fail");
    expect(independentRouteState.failureOrigin).toBe("independent");
    expect(independentRouteState.cascadedFrom).toBeUndefined();
    expect(independentRouteState.reason).toBe(
      PROBE_FAILURE_CODES.TEXT_MISMATCH,
    );

    const listCheck = byName.get("exporter:locale-detail-via-list")!;
    expect(listCheck.reason).toBe(PROBE_FAILURE_CODES.CONNECTION_FAILED);
    expect(listCheck.failureOrigin).toBe("independent");

    const detailCheck = byName.get("exporter:detail:zh")!;
    expect(detailCheck.reason).toBe("detail-prerequisite");
    expect(detailCheck.failureOrigin).toBe("cascading");
    expect(detailCheck.cascadedFrom).toEqual([
      "exporter:locale-detail-via-list",
    ]);
  });

  it("never leaks raw error text, URL query params, emails, tokens, or PII into receipts or logs", async () => {
    const fakeEmail = "fake-agency-secret@example.invalid";
    const fakeBearer = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.sig123";
    const fakeQuery = `?token=fake-secret-tok&email=${fakeEmail}`;
    const fakeNationalId = "A123456789";
    const fakePhone = "0912-345-678";
    const fakeHyphenSecret = "synth-viewer-secret-value";
    const rawMarker = "RAW_ERROR_DETAIL_MUST_NOT_APPEAR";

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { raw, serialized, caughtError } = await runOfflineProbe(
        "locale-secret-nonleak",
        async (_browser, _cfg, record) => {
          await record("exporter:matrix:complaints:en", async () => {
            throw new Error(
              `page.goto: Timeout 60000ms exceeded. navigating to "https://fixture.invalid/reports/complaints${fakeQuery}" ${fakeBearer} ${fakeNationalId} ${fakePhone} ${rawMarker}`,
            );
          });
          await record("exporter:matrix:operations:en", async () => {
            throw new Error(fakeHyphenSecret);
          });
          await record("exporter:matrix:tripRecords:en", async () => {
            throw new Error(
              `expect(locator).toHaveText() failed: received ${fakeEmail} ${fakeBearer} ${fakeNationalId} ${fakePhone} ${rawMarker}`,
            );
          });
        },
      );

      expect(caughtError?.message).toBe("probe-has-failed-checks");
      expect(serialized.status).toBe("fail");
      expect(findSensitiveReceiptLeaks(serialized)).toEqual([]);

      const logged = [
        ...errSpy.mock.calls.flat(),
        ...logSpy.mock.calls.flat(),
      ].join("\n");
      for (const secret of [
        fakeEmail,
        fakeBearer,
        "fake-secret-tok",
        fakeNationalId,
        fakePhone,
        fakeHyphenSecret,
        rawMarker,
      ]) {
        expect(raw).not.toContain(secret);
        expect(logged).not.toContain(secret);
      }
      expect(
        serialized.checks.find(
          (c) => c.check === "exporter:matrix:complaints:en",
        )?.reason,
      ).toBe(PROBE_FAILURE_CODES.NAVIGATION_TIMEOUT);
      expect(
        serialized.checks.find(
          (c) => c.check === "exporter:matrix:operations:en",
        )?.reason,
      ).toBe(PROBE_FAILURE_CODES.UNKNOWN);
      expect(
        serialized.checks.find(
          (c) => c.check === "exporter:matrix:tripRecords:en",
        )?.reason,
      ).toBe(PROBE_FAILURE_CODES.TEXT_MISMATCH);
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
