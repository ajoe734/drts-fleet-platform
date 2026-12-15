import fs from "node:fs";
import path from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as contracts from "@drts/contracts";
import * as uiTokens from "@drts/ui-tokens";
import {
  AGENCY_PROFILE_COOKIE_NAME,
  AGENCY_SESSION_COOKIE_NAME,
} from "@drts/agency-auth/constants";
import { AGENCY_LOCALE_COOKIE } from "@/lib/locale-config";
import { displayRoleCode } from "@/lib/format";
import { t, type Locale } from "@/lib/translations";

// AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025: independent dev-only
// regression for the original card's session-validity x locale follow-through.
// This file does not modify or re-run the shared probes/matrix owned by
// `agency-locale-render.test.ts` (fb09ca0e9); it reproduces the request's own
// loader because write_scopes for this task is limited to this one file.

const APP_ROOT = path.resolve(__dirname, "../..");

type AgencyRoleCode = "agency_viewer" | "agency_exporter";

interface DecodedAgencyProfile {
  agencyId: string | null;
  agencyDisplayName: string | null;
  roleCode: string | null;
  accessValidTo: string | null;
}

function resolveSourceFile(basePath: string): string {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(`Cannot resolve module at ${basePath}`);
}

function createAppLoader(mocks: Record<string, unknown>) {
  const cache = new Map<string, Record<string, unknown>>();

  function loadModule(specifier: string, fromDir = APP_ROOT): unknown {
    if (specifier in mocks) {
      return mocks[specifier];
    }
    if (specifier === "react") {
      return React;
    }
    if (
      specifier === "react/jsx-runtime" ||
      specifier === "react/jsx-dev-runtime"
    ) {
      return jsxRuntime;
    }

    let targetPath: string;
    if (specifier.startsWith("@/")) {
      targetPath = resolveSourceFile(path.resolve(APP_ROOT, specifier.slice(2)));
    } else if (specifier === "@drts/ui-web") {
      targetPath = resolveSourceFile(
        path.resolve(APP_ROOT, "../../packages/ui-web/src/index.tsx"),
      );
    } else if (specifier === "@drts/ui-web/client") {
      targetPath = resolveSourceFile(
        path.resolve(APP_ROOT, "../../packages/ui-web/src/client.tsx"),
      );
    } else if (specifier.startsWith(".")) {
      targetPath = resolveSourceFile(path.resolve(fromDir, specifier));
    } else {
      throw new Error(`Unmocked external module in test loader: ${specifier}`);
    }

    const existing = cache.get(targetPath);
    if (existing) {
      return existing;
    }

    const exportsObj: Record<string, unknown> = {};
    const moduleObj = { exports: exportsObj };
    cache.set(targetPath, exportsObj);

    const source = fs.readFileSync(targetPath, "utf8");
    const { outputText } = ts.transpileModule(source, {
      fileName: targetPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    });

    const localRequire = (childSpecifier: string) =>
      loadModule(childSpecifier, path.dirname(targetPath));
    const fn = new Function(
      "exports",
      "require",
      "module",
      "__filename",
      "__dirname",
      outputText,
    );
    fn(
      moduleObj.exports,
      localRequire,
      moduleObj,
      targetPath,
      path.dirname(targetPath),
    );
    cache.set(targetPath, moduleObj.exports);
    return moduleObj.exports;
  }

  return { loadModule };
}

describe("Agency HomePage session validity and login redirect across zh/en and viewer/exporter roles", () => {
  let mockedLocaleCookie: Locale = "zh";
  let mockedSessionCookie: string | undefined;
  let mockedProfileCookieValue: string | undefined;
  let mockedProfileDecoded: DecodedAgencyProfile | null = null;
  let mockedVerifiedSession: {
    agencyId: string;
    roles: string[];
    scopes: string[];
  } | null = null;

  const decodeAgencyProfile = vi.fn(
    (value: string | null | undefined): DecodedAgencyProfile | null => {
      if (!value) return null;
      return mockedProfileDecoded;
    },
  );
  const verifyAgencySession = vi.fn(async (accessToken: string) => ({
    response: new Response(null, { status: mockedVerifiedSession ? 200 : 401 }),
    body: null,
    session: mockedVerifiedSession
      ? { accessToken, ...mockedVerifiedSession }
      : null,
  }));

  const loader = createAppLoader({
    "@drts/contracts": contracts,
    "@drts/ui-tokens": uiTokens,
    "next/link": {
      __esModule: true,
      default: ({
        href,
        children,
        ...rest
      }: {
        href: string;
        children?: React.ReactNode;
      }) => React.createElement("a", { href, ...rest }, children),
    },
    "next/headers": {
      cookies: vi.fn(async () => ({
        get: (name: string) => {
          if (name === AGENCY_LOCALE_COOKIE) {
            return { name, value: mockedLocaleCookie };
          }
          if (name === AGENCY_SESSION_COOKIE_NAME) {
            return mockedSessionCookie
              ? { name, value: mockedSessionCookie }
              : undefined;
          }
          if (name === AGENCY_PROFILE_COOKIE_NAME) {
            return mockedProfileCookieValue
              ? { name, value: mockedProfileCookieValue }
              : undefined;
          }
          return undefined;
        },
      })),
    },
    "next/navigation": {
      redirect: vi.fn((url: string) => {
        throw new Error(`NEXT_REDIRECT:${url}`);
      }),
      useRouter: () => ({
        refresh: vi.fn(),
      }),
      usePathname: () => "/",
    },
    "@drts/tenant-auth/api-fetch": {
      resolveTenantApiUrl: () => "http://localhost:3001",
    },
    "@drts/agency-auth/verified-agency-session.server": {
      verifyAgencySession,
    },
    "@drts/agency-auth/agency-api": {
      agencyApiGet: vi.fn(),
    },
    "@drts/agency-auth": {
      decodeAgencyProfile,
    },
    "@drts/agency-auth/constants": {
      AGENCY_SESSION_COOKIE_NAME,
      AGENCY_PROFILE_COOKIE_NAME,
    },
  });

  const homeMod = loader.loadModule("@/app/page") as {
    default: () => Promise<React.ReactElement>;
  };
  const loginMod = loader.loadModule("@/app/login/page") as {
    default: (props: {
      searchParams: Promise<Record<string, string | string[] | undefined>>;
    }) => Promise<React.ReactElement>;
  };

  beforeEach(() => {
    mockedLocaleCookie = "zh";
    mockedSessionCookie = undefined;
    mockedProfileCookieValue = undefined;
    mockedProfileDecoded = null;
    mockedVerifiedSession = null;
    decodeAgencyProfile.mockClear();
    verifyAgencySession.mockClear();
  });

  function arrangeValidSession(locale: Locale, roleCode: AgencyRoleCode) {
    mockedLocaleCookie = locale;
    mockedSessionCookie = `tok-valid-${roleCode}-${locale}`;
    mockedVerifiedSession = {
      agencyId: "AGY-TPE-001",
      roles: [roleCode],
      scopes: [],
    };
    mockedProfileCookieValue = `raw-profile-${roleCode}-${locale}`;
    mockedProfileDecoded = {
      agencyId: "AGY-TPE-001",
      agencyDisplayName: "Taipei City DOT",
      roleCode,
      accessValidTo: "2027-12-31T15:59:59.000Z",
    };
  }

  const ROLE_LOCALE_MATRIX: Array<{ locale: Locale; roleCode: AgencyRoleCode }> = [
    { locale: "zh", roleCode: "agency_viewer" },
    { locale: "zh", roleCode: "agency_exporter" },
    { locale: "en", roleCode: "agency_viewer" },
    { locale: "en", roleCode: "agency_exporter" },
  ];

  it.each(ROLE_LOCALE_MATRIX)(
    "renders the real HomePage and LoginPage for a valid $roleCode session in $locale",
    async ({ locale, roleCode }) => {
      arrangeValidSession(locale, roleCode);

      const homeHtml = renderToStaticMarkup(await homeMod.default());
      expect(homeHtml).toContain(t("home.title", undefined, locale));
      expect(homeHtml).toContain(t("home.accessValidTo", undefined, locale));
      expect(homeHtml).toContain("AGY-TPE-001");
      expect(homeHtml).toContain("Taipei City DOT");
      expect(homeHtml).toContain(
        displayRoleCode(roleCode, locale).replaceAll("&", "&amp;"),
      );

      mockedLocaleCookie = locale;
      const loginHtml = renderToStaticMarkup(
        await loginMod.default({ searchParams: Promise.resolve({}) }),
      );
      expect(loginHtml).toContain(t("login.title", undefined, locale));
      expect(loginHtml).toContain(t("login.cta", undefined, locale));
    },
  );

  it("preserves the HomePage return path and keeps the login page in the original locale when the session cookie is missing", async () => {
    for (const locale of ["zh", "en"] as const) {
      mockedLocaleCookie = locale;
      mockedSessionCookie = undefined;
      mockedVerifiedSession = null;

      await expect(homeMod.default()).rejects.toThrow(
        "NEXT_REDIRECT:/login?redirect_uri=%2F",
      );
      expect(decodeAgencyProfile).not.toHaveBeenCalled();
      expect(verifyAgencySession).not.toHaveBeenCalled();

      const loginHtml = renderToStaticMarkup(
        await loginMod.default({
          searchParams: Promise.resolve({ redirect_uri: "/" }),
        }),
      );
      expect(loginHtml).toContain(t("login.title", undefined, locale));
      expect(loginHtml).toContain(
        'href="/api/auth/agency/login?redirect_uri=%2F"',
      );
    }
  });

  it("redirects to login without rendering protected HomePage content when session verification fails, keeping the original locale on the login page", async () => {
    for (const locale of ["zh", "en"] as const) {
      mockedLocaleCookie = locale;
      mockedSessionCookie = `tok-revoked-${locale}`;
      mockedVerifiedSession = null;
      mockedProfileCookieValue = `raw-profile-${locale}`;
      mockedProfileDecoded = {
        agencyId: "AGY-TPE-001",
        agencyDisplayName: "Taipei City DOT",
        roleCode: "agency_viewer",
        accessValidTo: "2027-12-31T15:59:59.000Z",
      };
      decodeAgencyProfile.mockClear();

      let thrown: unknown;
      try {
        renderToStaticMarkup(await homeMod.default());
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe("NEXT_REDIRECT:/login");
      // The session check runs before the profile/locale Promise.all in the
      // real app/page.tsx, so a failed verification must never decode the
      // stale role/profile cookie or render it into protected content.
      expect(decodeAgencyProfile).not.toHaveBeenCalled();

      const loginHtml = renderToStaticMarkup(
        await loginMod.default({ searchParams: Promise.resolve({}) }),
      );
      expect(loginHtml).toContain(t("login.title", undefined, locale));
      expect(loginHtml).toContain(t("login.cta", undefined, locale));
      expect(loginHtml).not.toContain("AGY-TPE-001");
      expect(loginHtml).not.toContain("Taipei City DOT");
    }
  });
});
