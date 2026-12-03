import { describe, expect, it } from "vitest";

import { paginate } from "../../../apps/api/src/modules/agency-access/agency-projections";
import {
  t,
  type Locale,
} from "../../../apps/agency-portal-web/lib/translations";
// The hosted probes run as standalone JavaScript. Use typed dynamic imports at
// this boundary so the root TS project need not enable allowJs for E2E scripts.
const matrixProbePath =
  "../../e2e/agency-portal-business/shared-dev-locale-matrix.mjs";

const TITLE_KEY_TO_TRANSLATION_KEY = {
  home: "home.title",
  drivers: "qualifications.drivers.title",
  vehicles: "qualifications.vehicles.title",
  complaints: "reports.complaints.title",
  dailyDispatch: "reports.dailyDispatch.title",
  operations: "reports.operations.title",
  tripRecords: "tripRecords.title",
  tripExports: "tripExports.title",
} as const;
type MatrixTitleKey = keyof typeof TITLE_KEY_TO_TRANSLATION_KEY;

type PathEntry = { key: string; path: string; titleKey: MatrixTitleKey };
// Named keys so dot access (MATRIX_COPY.zh.drivers) stays `string` under
// noUncheckedIndexedAccess; the index signature only affects the dynamic
// MATRIX_COPY[locale][someVariable] lookup used in the data-integrity test.
interface MatrixCopyEntry extends Record<MatrixTitleKey, string> {
  lang: string;
  inviteTitle: string;
  inviteCta: string;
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
const {
  AUTHENTICATED_PATHS,
  MATRIX_COPY,
  crossTabLocalePersistence,
  illegalLocaleCookieFallback,
  inviteTokenPreservedAcrossLocale,
  narrowShellViewport,
  pagerQueryPreservation,
  pathApplicable,
  postLogoutLocalePersistence,
  redirectUriBounce,
} = (await import(matrixProbePath)) as {
  AUTHENTICATED_PATHS: PathEntry[];
  MATRIX_COPY: Record<Locale, MatrixCopyEntry>;
  crossTabLocalePersistence: CrossTabLocalePersistence;
  illegalLocaleCookieFallback: IllegalLocaleCookieFallback;
  inviteTokenPreservedAcrossLocale: InviteTokenPreservedAcrossLocale;
  narrowShellViewport: NarrowShellViewport;
  pagerQueryPreservation: PagerQueryPreservation;
  pathApplicable: PathApplicable;
  postLogoutLocalePersistence: PostLogoutLocalePersistence;
  redirectUriBounce: RedirectUriBounce;
};

const RUNTIME_SHA = "b".repeat(40);
const CFG = { origin: "https://fixture.invalid", runtimeSha: RUNTIME_SHA };

function toHtmlLang(locale: Locale): "zh-Hant" | "en" {
  return locale === "zh" ? "zh-Hant" : "en";
}

// Shared across pathApplicable / pager / post-logout / invite-token tests:
// these all exercise the real language()/visit() helpers from
// shared-dev-locale.mjs and shared-dev-trip-record.mjs, which only need
// goto/url/locator("html")/getByRole/waitForURL/waitForTimeout on the page.
function createShellPageStub({
  headings,
  logoutButton = false,
  logoutInvalidatesSession = true,
  logoutClearsLocale = false,
  pagerNextHrefBuilder = null,
  inviteCta = null,
}: {
  headings: Record<string, Record<Locale, string>>;
  logoutButton?: boolean;
  logoutInvalidatesSession?: boolean;
  logoutClearsLocale?: boolean;
  pagerNextHrefBuilder?: ((pageNo: number) => string) | null;
  inviteCta?: { tokenParam: string } | null;
}) {
  let currentUrl = new URL(CFG.origin);
  let activeLocale: Locale = "zh";
  let loggedOut = false;

  const headingFor = () => {
    const entry = headings[currentUrl.pathname];
    if (!entry) throw new Error(`no-heading-fixture-${currentUrl.pathname}`);
    return entry[activeLocale];
  };

  const page: Record<string, unknown> = {
    url: () => currentUrl.toString(),
    // requireAgencyToken (lib/session.server.ts): once logged out, any
    // protected path bounces to /login?redirect_uri=<path>, same as
    // redirectUriBounce's own fixture simulates for a never-logged-in page.
    goto: async (target: string) => {
      const requested = new URL(target);
      currentUrl =
        loggedOut && requested.pathname !== "/login"
          ? new URL(
              `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
              CFG.origin,
            )
          : requested;
      return {
        status: () => 200,
        headers: () => ({ "x-drts-candidate-sha": RUNTIME_SHA }),
      };
    },
    setViewportSize: async () => {},
    waitForTimeout: async () => {},
    // Real Playwright resolves once navigation completes, after the click
    // that triggers it; poll a few ticks so this stub tolerates the same
    // `Promise.all([page.waitForURL(...), locator.click()])` ordering.
    waitForURL: async (target: string | ((url: URL) => boolean)) => {
      const matches = () =>
        typeof target === "string"
          ? currentUrl.toString() === target
          : target(currentUrl);
      for (let attempt = 0; attempt < 20; attempt++) {
        if (matches()) return;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      throw new Error("wait-for-url-timeout");
    },
    request: {
      get: async () => ({
        status: () => 200,
        json: async () => ({ data: {} }),
      }),
    },
    locator: (selector: string) => {
      if (selector === "html") {
        return {
          __attr: () => toHtmlLang(activeLocale),
          getAttribute: async (attr: string) =>
            attr === "lang" ? toHtmlLang(activeLocale) : null,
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
          logoutButton &&
          (name === "登出" ||
            name === "Sign out" ||
            (name instanceof RegExp &&
              (name.test("登出") || name.test("Sign out"))))
        ) {
          return {
            click: async () => {
              // Mirrors components/logout-button.tsx: it navigates to
              // /login unconditionally, even when its own fetch call fails,
              // so a broken server-side sign-out would not show up here.
              if (logoutInvalidatesSession) loggedOut = true;
              if (logoutClearsLocale) activeLocale = "zh";
              currentUrl = new URL("/login", CFG.origin);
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
              ? "以 Google 帳號接受邀請"
              : "Accept invitation with Google";
          if (name === label) {
            return {
              getAttribute: async () =>
                `/api/auth/agency/login?token=${inviteCta.tokenParam}`,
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
      if (!target.__matches) {
        throw new Error("heading-not-visible-or-mismatched");
      }
    },
  });
}

describe("AGENCY-SHARED-LOCALE-MATRIX-HARNESS-20261203 data integrity", () => {
  it("keeps every matrix path title byte-identical to the real translation table", () => {
    for (const locale of ["en", "zh"] as const) {
      for (const titleKey of Object.keys(
        TITLE_KEY_TO_TRANSLATION_KEY,
      ) as MatrixTitleKey[]) {
        const translationKey = TITLE_KEY_TO_TRANSLATION_KEY[titleKey];
        expect(MATRIX_COPY[locale][titleKey]).toBe(
          t(translationKey, undefined, locale),
        );
      }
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
    // Already covered elsewhere: /login, /invite (shared-dev-locale.mjs
    // publicEntries) and /trip-records/[recordId] (its detail checks).
    expect(paths).not.toContain("/login");
    expect(paths).not.toContain("/invite");
    expect(paths.some((path) => path.includes("["))).toBe(false);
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

  it("matches the exact literal redirect_uri for every newly-covered path", async () => {
    for (const entry of AUTHENTICATED_PATHS) {
      const page = createRedirectPageStub({
        buildRedirectTarget: (requestedPath) =>
          `/login?redirect_uri=${encodeURIComponent(requestedPath)}`,
      });
      await expect(redirectUriBounce(page, CFG, entry.path)).resolves.toEqual({
        path: entry.path,
        redirectedTo: `/login?redirect_uri=${encodeURIComponent(entry.path)}`,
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
  it("visits the real path and confirms the bilingual heading renders", async () => {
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
    await expect(
      pathApplicable(page, CFG, entry, "en", createExpectImpl()),
    ).resolves.toEqual({
      path: "/qualifications/vehicles",
      locale: "en",
      status: "applicable",
      coverageGaps: ["empty", "error"],
    });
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

  // en (not zh) is required so this check can actually distinguish
  // "locale cookie correctly persisted" from "logout cleared the locale
  // cookie too and SSR fell back to zh" (zh is also the fallback value).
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

  // logout-button.tsx navigates to /login even when its own fetch call
  // fails; this must not be mistaken for the session actually ending.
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
