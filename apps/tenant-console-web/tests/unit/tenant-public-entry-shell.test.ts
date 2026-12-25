import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as apiClientPkg from "@drts/api-client";
import * as contractsPkg from "@drts/contracts";
import * as tenantAuthConstants from "@drts/tenant-auth/constants";
import * as tenantAuthSession from "@drts/tenant-auth/session";
import * as tenantAuthVerifiedSession from "@drts/tenant-auth/verified-tenant-session.server";
import * as uiWebPkg from "@drts/ui-web";
import * as uiWebClientPkg from "@drts/ui-web/client";
import {
  TENANT_FORGOT_PASSWORD_PATH,
  TENANT_INVITE_PATH,
  TENANT_LOGIN_PATH,
  TENANT_RESET_PASSWORD_PATH,
  TENANT_SESSION_COOKIE_NAME,
} from "@/lib/auth/constants";
import { TENANT_LOCALE_COOKIE } from "@/lib/locale-config";
import {
  TENANT_PUBLIC_ENTRY_PAGE_PATHS,
  isTenantPublicEntryPath,
} from "@/lib/public-entry-paths";
import { t } from "@/lib/translations";

const APP_ROOT = resolve(__dirname, "../..");

const mockState = {
  pathname: "/",
  locale: "zh" as "en" | "zh",
  sessionToken: null as string | null,
};

function createAppModuleLoader(extraMocks: Record<string, unknown> = {}) {
  const realRequire = createRequire(resolve(APP_ROOT, "package.json"));
  const mocks: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": apiClientPkg,
    "@drts/contracts": contractsPkg,
    "@drts/ui-web": uiWebPkg,
    "@drts/ui-web/client": uiWebClientPkg,
    "@drts/tenant-auth/constants": tenantAuthConstants,
    "@drts/tenant-auth/session": tenantAuthSession,
    "@drts/tenant-auth/verified-tenant-session.server":
      tenantAuthVerifiedSession,
    "next/headers": {
      cookies: async () => ({
        get: (name: string) => {
          if (name === TENANT_SESSION_COOKIE_NAME && mockState.sessionToken) {
            return { value: mockState.sessionToken };
          }
          if (name === TENANT_LOCALE_COOKIE) {
            return { value: mockState.locale };
          }
          return undefined;
        },
      }),
    },
    "next/navigation": {
      usePathname: () => mockState.pathname,
      useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
      redirect: vi.fn((url: string) => {
        throw new Error(`NEXT_REDIRECT:${url}`);
      }),
    },
    "next/link": {
      __esModule: true,
      default: ({
        href,
        children,
        ...rest
      }: {
        href: string;
        children?: React.ReactNode;
        [key: string]: unknown;
      }) => React.createElement("a", { href, ...rest }, children),
    },
    ...extraMocks,
  };

  const cache = new Map<string, unknown>();

  function load<T>(targetPath: string): T {
    const file = [targetPath, `${targetPath}.ts`, `${targetPath}.tsx`].find(
      existsSync,
    );
    if (!file) {
      throw new Error(`Missing module: ${targetPath}`);
    }
    if (cache.has(file)) {
      return cache.get(file) as T;
    }

    const module = { exports: {} as Record<string, unknown> };
    cache.set(file, module.exports);
    const output = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;

    const requireLocal = (id: string): unknown => {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id === "@drts/ui-tokens") {
        return load(resolve(APP_ROOT, "../../packages/ui-tokens/src/index.ts"));
      }
      if (id.endsWith(".css")) return {};
      if (id.startsWith("@/")) return load(resolve(APP_ROOT, id.slice(2)));
      if (id.startsWith(".")) return load(resolve(dirname(file), id));
      return realRequire(id);
    };

    new Function("require", "module", "exports", output)(
      requireLocal,
      module,
      module.exports,
    );
    return module.exports as T;
  }

  return load;
}

function stubUnauthenticatedFetch() {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ error: "AUTHENTICATION_REQUIRED" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function expectNoTenantShellChrome(html: string) {
  expect(html).not.toContain('data-testid="tenant-console-shell"');
  expect(html).not.toContain('href="/users"');
  expect(html).not.toContain('href="/settings"');
  expect(html).not.toContain('href="/audit"');
  expect(html).not.toContain(t("shell.health.checking", "zh"));
  expect(html).not.toContain(t("shell.health.down", "zh"));
  expect(html).not.toContain(t("shell.language.switch", "zh"));
}

function expectTenantShellChrome(html: string) {
  expect(html).toContain('data-testid="tenant-console-shell"');
  expect(html).toContain('href="/"');
  expect(html).toContain('href="/settings"');
  expect(html).toContain('href="/audit"');
  expect(html).toContain(t("shell.health.checking", "zh"));
  expect(html).toContain(t("shell.language.switch", "zh"));
}

function renderWithTenantShell(pathname: string, bodyMarker: string) {
  mockState.pathname = pathname;
  mockState.locale = "zh";
  const load = createAppModuleLoader();
  const { LanguageProvider } = load<{
    LanguageProvider: React.FC<{
      defaultLocale: "en" | "zh";
      children?: React.ReactNode;
    }>;
  }>(resolve(APP_ROOT, "lib/i18n.tsx"));
  const { TenantShell } = load<{
    TenantShell: React.FC<{
      children?: React.ReactNode;
      env?: string;
    }>;
  }>(resolve(APP_ROOT, "components/tenant-shell.tsx"));

  return renderToStaticMarkup(
    React.createElement(
      LanguageProvider,
      { defaultLocale: "zh" },
      React.createElement(
        TenantShell,
        { env: "development" },
        React.createElement("div", { "data-testid": "page-body" }, bodyMarker),
      ),
    ),
  );
}

describe("Tenant public entry shell exemption", () => {
  beforeEach(() => {
    mockState.pathname = "/";
    mockState.locale = "zh";
    mockState.sessionToken = null;
    stubUnauthenticatedFetch();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete (globalThis as { window?: unknown }).window;
  });

  describe("RootLayout with unauthenticated public account-entry pages", () => {
    it("renders /login content without TenantShell chrome, sidebar, or API status indicator", async () => {
      mockState.pathname = TENANT_LOGIN_PATH;
      const load = createAppModuleLoader();
      const RootLayout = load<{
        default: (props: {
          children: React.ReactNode;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/layout.tsx")).default;
      const LoginPage = load<{
        default: (props: {
          searchParams?: Promise<Record<string, string>>;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/login/page.tsx")).default;

      const pageElement = await LoginPage({
        searchParams: Promise.resolve({}),
      });
      const html = renderToStaticMarkup(
        await RootLayout({ children: pageElement }),
      );

      expectNoTenantShellChrome(html);
      expect(html).toContain(t("login.title", "zh"));
      expect(html).toContain("/api/auth/tenant/login");
      expect(html).toContain(t("login.password.signIn", "zh"));
      expect(html).toContain('href="/forgot-password"');
    });

    it("renders /invite content with token without TenantShell chrome, sidebar, or API status indicator", async () => {
      mockState.pathname = TENANT_INVITE_PATH;
      const load = createAppModuleLoader();
      const RootLayout = load<{
        default: (props: {
          children: React.ReactNode;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/layout.tsx")).default;
      const InvitePage = load<{
        default: (props: {
          searchParams: Promise<Record<string, string>>;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/invite/page.tsx")).default;

      const pageElement = await InvitePage({
        searchParams: Promise.resolve({ token: "invite-token-123" }),
      });
      const html = renderToStaticMarkup(
        await RootLayout({ children: pageElement }),
      );

      expectNoTenantShellChrome(html);
      expect(html).toContain(t("invite.title", "zh"));
      expect(html).toContain("/api/auth/tenant/login?token=invite-token-123");
      expect(html).toContain(t("invite.passwordSectionTitle", "zh"));
      expect(html).toContain(t("passwordSetup.save", "zh"));
    });

    it("renders /invite invalid-link state without token and without TenantShell chrome", async () => {
      mockState.pathname = TENANT_INVITE_PATH;
      const load = createAppModuleLoader();
      const RootLayout = load<{
        default: (props: {
          children: React.ReactNode;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/layout.tsx")).default;
      const InvitePage = load<{
        default: (props: {
          searchParams: Promise<Record<string, string>>;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/invite/page.tsx")).default;

      const pageElement = await InvitePage({
        searchParams: Promise.resolve({}),
      });
      const html = renderToStaticMarkup(
        await RootLayout({ children: pageElement }),
      );

      expectNoTenantShellChrome(html);
      expect(html).toContain(t("invite.title", "zh"));
      expect(html).toContain(t("invite.invalidLink", "zh"));
    });

    it("renders /forgot-password content without TenantShell chrome, sidebar, or API status indicator", async () => {
      mockState.pathname = TENANT_FORGOT_PASSWORD_PATH;
      const load = createAppModuleLoader();
      const RootLayout = load<{
        default: (props: {
          children: React.ReactNode;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/layout.tsx")).default;
      const ForgotPasswordPage = load<{
        default: () => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/forgot-password/page.tsx")).default;

      const pageElement = await ForgotPasswordPage();
      const html = renderToStaticMarkup(
        await RootLayout({ children: pageElement }),
      );

      expectNoTenantShellChrome(html);
      expect(html).toContain(t("forgotPassword.title", "zh"));
      expect(html).toContain(t("forgotPassword.requestReset", "zh"));
      expect(html).toContain('href="/login"');
      expect(html).toContain(t("passwordSetup.backToLogin", "zh"));
    });

    it("renders /reset-password content without TenantShell chrome, sidebar, or API status indicator", async () => {
      mockState.pathname = TENANT_RESET_PASSWORD_PATH;
      const load = createAppModuleLoader();
      const RootLayout = load<{
        default: (props: {
          children: React.ReactNode;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/layout.tsx")).default;
      const ResetPasswordPage = load<{
        default: (props: {
          searchParams: Promise<Record<string, string>>;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/reset-password/page.tsx")).default;

      const pageElement = await ResetPasswordPage({
        searchParams: Promise.resolve({ token: "reset-token-456" }),
      });
      const html = renderToStaticMarkup(
        await RootLayout({ children: pageElement }),
      );

      expectNoTenantShellChrome(html);
      expect(html).toContain(t("resetPassword.title", "zh"));
      expect(html).toContain(t("resetPassword.description", "zh"));
      expect(html).toContain(t("passwordSetup.save", "zh"));
    });
  });

  describe.each(["zh", "en"] as const)(
    "/login explains a failed Google sign-in (locale=%s)",
    (locale) => {
      async function renderLogin(searchParams: Record<string, string>) {
        mockState.pathname = TENANT_LOGIN_PATH;
        mockState.locale = locale;
        const LoginPage = createAppModuleLoader()<{
          default: (props: {
            searchParams?: Promise<Record<string, string>>;
          }) => Promise<React.ReactElement>;
        }>(resolve(APP_ROOT, "app/login/page.tsx")).default;
        return renderToStaticMarkup(
          await LoginPage({ searchParams: Promise.resolve(searchParams) }),
        );
      }
      const alertPattern = /<div role="alert"[^>]*>([^<]*)<\/div>/;
      const alertText = (html: string) =>
        alertPattern.exec(html)?.[1]?.replaceAll("&#x27;", "'");

      it.each([
        ["AUTH_SESSION_EXCHANGE_DENIED", "login.error.exchangeDenied"],
        ["AUTH_LOGIN_CANCELLED", "login.error.cancelled"],
        ["AUTH_LOGIN_FAILED", "login.error.default"],
        ["AUTH_STATE_EXPIRED", "login.error.stateExpired"],
        ["AUTH_STATE_MISMATCH", "login.error.stateMismatch"],
        ["AUTH_CALLBACK_UNAVAILABLE", "login.error.unavailable"],
        ["<b>canary-from-url</b>", "login.error.default"],
        ["constructor", "login.error.default"],
      ])("explains %s without showing the code", async (code, key) => {
        const html = await renderLogin({
          error: code,
          message: "canary-message-from-url",
        });
        expect(alertText(html)).toBe(t(key, locale));
        expect(t(key, locale)).not.toBe(key);
        expect(html).not.toContain(code);
        expect(html).not.toContain("canary");
      });

      it("shows no alert without an error", async () => {
        const plain = await renderLogin({});
        expect(plain).not.toContain('role="alert"');
        const failed = await renderLogin({ error: "AUTH_LOGIN_FAILED" });
        expect(failed.replace(alertPattern, "")).toBe(plain);
      });
    },
  );

  it("asks for a new invitation without saying whether the account exists", () => {
    expect(t("login.error.exchangeDenied", "zh")).toMatch(/管理員重新寄送邀請/);
    expect(t("login.error.exchangeDenied", "en")).toMatch(
      /ask your administrator to send a new one/,
    );
    expect(t("login.error.exchangeDenied", "zh")).not.toMatch(
      /不存在|未註冊|未綁定|未開通|停用/,
    );
    expect(t("login.error.exchangeDenied", "en")).not.toMatch(
      /not (found|registered|linked|bound)|does not exist|no account|disabled|suspended/i,
    );
  });

  describe("TenantShell subpath, signed-in, and similar-prefix behavior", () => {
    it.each([
      "/login/callback",
      "/invite/step-2",
      "/forgot-password/sent",
      "/reset-password/confirm",
    ])("exempts nested public entry subpath %s from TenantShell", (path) => {
      const marker = `PUBLIC_SUBPATH:${path}`;
      const html = renderWithTenantShell(path, marker);

      expectNoTenantShellChrome(html);
      expect(html).toContain(marker);
    });

    it.each(["/", "/bookings", "/account/security"])(
      "keeps TenantShell chrome for signed-in route %s",
      (path) => {
        const marker = `SIGNED_IN:${path}`;
        const html = renderWithTenantShell(path, marker);

        expectTenantShellChrome(html);
        expect(html).toContain(marker);
      },
    );

    it.each([
      "/login-history",
      "/reset-password-x",
      "/invite-admin",
      "/forgot-password-help",
      "/partner",
    ])(
      "does not misclassify similar-prefix or removed-exemption path %s as public",
      (path) => {
        const marker = `NON_PUBLIC:${path}`;
        const html = renderWithTenantShell(path, marker);

        expectTenantShellChrome(html);
        expect(html).toContain(marker);
      },
    );
  });

  describe("public entry path helper and single-source contract", () => {
    it("derives TENANT_PUBLIC_ENTRY_PAGE_PATHS from @/lib/auth/constants", () => {
      expect(TENANT_PUBLIC_ENTRY_PAGE_PATHS).toEqual([
        TENANT_LOGIN_PATH,
        TENANT_INVITE_PATH,
        TENANT_FORGOT_PASSWORD_PATH,
        TENANT_RESET_PASSWORD_PATH,
      ]);
    });

    it("matches only exact public entry paths or nested subpaths", () => {
      for (const path of [
        "/login",
        "/login/callback",
        "/invite",
        "/invite/step-2",
        "/forgot-password",
        "/forgot-password/sent",
        "/reset-password",
        "/reset-password/confirm",
      ]) {
        expect(isTenantPublicEntryPath(path), path).toBe(true);
      }

      for (const path of [
        "/login-history",
        "/reset-password-x",
        "/invite-2",
        "/forgot-password-2",
        "/",
        "/bookings",
        "/account/security",
        "/partner",
        "",
        null,
        undefined,
      ]) {
        expect(isTenantPublicEntryPath(path), String(path)).toBe(false);
      }
    });

    it("uses isTenantPublicEntryPath in tenant-shell.tsx with no hardcoded /login or /partner prefix checks", () => {
      const source = readFileSync(
        resolve(APP_ROOT, "components/tenant-shell.tsx"),
        "utf8",
      );

      expect(source).toContain('from "@/lib/public-entry-paths"');
      expect(source).toContain("isTenantPublicEntryPath(pathname)");
      expect(source).not.toContain('pathname.startsWith("/login")');
      expect(source).not.toContain('pathname.startsWith("/partner")');
    });
  });
});
