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

// Mock only the external Playwright launcher so the real probe()/record()/save()
// from shared-dev-trip-record.mjs can be exercised offline with zero browser or
// socket usage.
const { launchMock } = vi.hoisted(() => ({
  launchMock: vi.fn(async () => ({
    close: async () => {},
  })),
}));
vi.mock("@playwright/test", () => ({
  chromium: {
    launch: launchMock,
  },
}));

// The hosted probes run as standalone JavaScript. Use typed dynamic imports at
// this boundary so the root TS project need not enable allowJs for E2E scripts.
const matrixProbePath =
  "../../e2e/agency-portal-business/shared-dev-locale-matrix.mjs";
const tripRecordProbePath =
  "../../e2e/agency-portal-business/shared-dev-trip-record.mjs";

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
type RouteStateReceipt = {
  routeKey: string;
  path: string;
  locale: Locale;
  role: string;
  status: "pending" | "verified";
  receiptStatus: string;
  stateStatuses: Record<RouteStateName, string>;
  verifiedStates: RouteStateName[];
  notApplicableStates: RouteStateName[];
  pendingStates: RouteStateName[];
  pendingConditions?: Array<Record<string, unknown>>;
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
) => Promise<Record<string, unknown>>;
type PathRouteStateReceipt = (
  page: unknown,
  cfg: unknown,
  entry: PathEntry,
  locale: Locale,
  expectImpl?: unknown,
  role?: string,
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
) => Promise<RouteStateReceipt>;
type RealProbe = (
  name: string,
  operation: (
    browser: unknown,
    cfg: Record<string, unknown>,
    record: (
      label: string,
      action: () => Promise<Record<string, unknown>>,
    ) => Promise<Record<string, unknown> | null>,
  ) => Promise<void>,
) => Promise<void>;

const {
  ALL_MATRIX_PATHS,
  AUTHENTICATED_PATHS,
  MATRIX_COPY,
  MISSING_RECORD_ID,
  ROUTE_STATE_PLAN,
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
  routeEmptyState,
  routeErrorState,
  tripExportsRouteStateReceipt,
  tripRecordDetailErrorState,
  tripRecordDetailRouteStateReceipt,
} = (await import(matrixProbePath)) as {
  ALL_MATRIX_PATHS: AllMatrixPathEntry[];
  AUTHENTICATED_PATHS: PathEntry[];
  MATRIX_COPY: Record<Locale, MatrixCopyEntry>;
  MISSING_RECORD_ID: string;
  ROUTE_STATE_PLAN: Record<string, RouteStatePlanEntry>;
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
  routeEmptyState: RouteEmptyState;
  routeErrorState: RouteErrorState;
  tripExportsRouteStateReceipt: TripExportsRouteStateReceipt;
  tripRecordDetailErrorState: TripRecordDetailErrorState;
  tripRecordDetailRouteStateReceipt: TripRecordDetailRouteStateReceipt;
};

const { probe } = (await import(tripRecordProbePath)) as {
  probe: RealProbe;
};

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
        if (apiGetHandler) {
          const handled = apiGetHandler(new URL(target));
          return {
            status: () => handled.status,
            json: async () => handled.body,
          };
        }
        return {
          status: () => 200,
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
    ).rejects.toThrow("logout-button-not-visible-or-focusable-in-viewport");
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
  function createRedirectPageStub({
    status = 200,
    buildRedirectTarget,
  }: {
    status?: number;
    buildRedirectTarget: (requestedPath: string) => string;
  }) {
    let currentUrl = new URL(CFG.origin);
    return {
      url: () => currentUrl.toString(),
      goto: async (target: string) => {
        const requestedPath = new URL(target).pathname;
        currentUrl = new URL(buildRedirectTarget(requestedPath), CFG.origin);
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

  it("marks /login error pending (disallowing ?error= URL substitute) and empty not-applicable", () => {
    const receipt = publicRouteStateReceipt("login", "zh");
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

  it("marks /invite normal pending (SMTP/OAuth), error verified (missing token), and empty/permission not-applicable", () => {
    const receipt = publicRouteStateReceipt("invite", "en");
    expect(receipt.status).toBe("pending");
    expect(receipt.receiptStatus).toBe("mixed-pending");
    expect(receipt.stateStatuses).toEqual({
      normal: "pending",
      empty: "not-applicable",
      error: "verified",
      permission: "not-applicable",
    });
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

  it("references existing dual-card 400 checks for operations while keeping 503 audit outage pending", async () => {
    const { page } = createShellPageStub({ headings: {} });
    const state = await routeErrorState(
      page,
      CFG,
      operationsEntry,
      "en",
      createExpectImpl(),
      "viewer",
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
  it("builds a mixed-pending receipt for home with empty=not-applicable, error=pending, permission=verified", async () => {
    const homeEntry = AUTHENTICATED_PATHS.find(
      (candidate) => candidate.key === "home",
    ) as PathEntry;
    const { page } = createShellPageStub({ headings: {} });
    const receipt = await pathRouteStateReceipt(
      page,
      CFG,
      homeEntry,
      "en",
      createExpectImpl(),
      "viewer",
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
    const receipt = await pathRouteStateReceipt(
      page,
      CFG,
      tripRecordsEntry,
      "en",
      createExpectImpl(),
      "viewer",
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
      },
    ]);
    expect(
      receipt.pendingConditions?.map((item) => item.subcase ?? item.state),
    ).toEqual(
      expect.arrayContaining([
        "audit-unavailable-503",
        "forbidden-403-inactive-access",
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
      const receipt = await tripRecordDetailRouteStateReceipt(
        page,
        CFG,
        "viewer",
        locale,
        createExpectImpl(),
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

  it("exportPreviewInvalidScope verifies API 400 AGENCY_QUERY_INVALID and raw alert text", async () => {
    const { page } = createShellPageStub({
      headings: {
        "/trip-records/exports": {
          zh: MATRIX_COPY.zh.tripExports,
          en: MATRIX_COPY.en.tripExports,
        },
      },
      previewButtonBehavior: () => ({
        kind: "setAlert",
        text: "month must use YYYY-MM.",
        httpStatus: 400,
        body: {
          error: {
            code: "AGENCY_QUERY_INVALID",
            message: "month must use YYYY-MM.",
          },
        },
      }),
    });
    await expect(
      exportPreviewInvalidScope(page, CFG, "zh", createExpectImpl()),
    ).resolves.toEqual({
      path: "/trip-records/exports",
      locale: "zh",
      routeState: "error",
      status: "verified",
      apiStatus: 400,
      errorCode: "AGENCY_QUERY_INVALID",
      visibleText: "month must use YYYY-MM.",
      rawUnlocalizedMessage: true,
    });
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

  it("marks viewer tripExports receipt verified-with-not-applicable and exporter verified", async () => {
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
    const viewerReceipt = await tripExportsRouteStateReceipt(
      viewerPage,
      CFG,
      "viewer",
      "en",
      createExpectImpl(),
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
              text: "month must use YYYY-MM.",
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
    const exporterReceipt = await tripExportsRouteStateReceipt(
      exporterPage,
      CFG,
      "exporter",
      "en",
      createExpectImpl(),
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
        const { page: normalPage } = createShellPageStub({
          headings: {
            "/trip-records": {
              zh: MATRIX_COPY.zh.tripRecords,
              en: MATRIX_COPY.en.tripRecords,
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
        await record("anonymous:matrix:route-state:login:en", async () =>
          publicRouteStateReceipt("login", "en"),
        );
        await record("anonymous:matrix:route-state:invite:zh", async () =>
          publicRouteStateReceipt("invite", "zh"),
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
        await record("viewer:matrix:route-state:tripExports:en", () =>
          tripExportsRouteStateReceipt(
            viewerExportsPage,
            CFG,
            "viewer",
            "en",
            createExpectImpl(),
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
        for (const routeKey of ["login", "invite"] as const) {
          await record(
            `anonymous:matrix:route-state:${routeKey}:en`,
            async () => publicRouteStateReceipt(routeKey, "en"),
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
        await record("viewer:matrix:route-state:tripExports:en", () =>
          tripExportsRouteStateReceipt(
            exportsPage,
            CFG,
            "viewer",
            "en",
            createExpectImpl(),
          ),
        );
      },
    );

    expect(caughtError).toBeNull();
    expect(serialized.checks).toHaveLength(11);
    expect(serialized.checks.map((item) => item.routeKey)).toEqual(
      ALL_MATRIX_PATHS.map((entry) => entry.key),
    );
    expect(serialized.status).toBe("pending");
    expect(serialized.pendingChecks).toHaveLength(10);
  });

  it("keeps probe status pass when only verified and verified-with-not-applicable receipts are recorded", async () => {
    const { serialized, caughtError } = await runRealProbe(
      "locale-verified-only",
      async (_browser, _cfg, record) => {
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
        await record("viewer:matrix:route-state:tripExports:en", () =>
          tripExportsRouteStateReceipt(
            viewerPage,
            CFG,
            "viewer",
            "en",
            createExpectImpl(),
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
                  text: "month must use YYYY-MM.",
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
          ),
        );
      },
    );

    expect(caughtError).toBeNull();
    expect(serialized.status).toBe("pass");
    expect(serialized.pendingChecks).toBeUndefined();
    expect(serialized.checks[0]).toMatchObject({
      status: "pass",
      receiptStatus: "verified-with-not-applicable",
      notApplicableStates: ["empty", "error"],
    });
    expect(serialized.checks[1]).toMatchObject({
      status: "pass",
      receiptStatus: "verified",
      notApplicableStates: [],
    });
  });

  it("buildRouteStateReceipt rejects unknown state statuses instead of silently passing", () => {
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
    await expect(
      postLogoutLocalePersistence(page, CFG, createExpectImpl()),
    ).rejects.toThrow("redirect-bounce-uri-mismatch");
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
