import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

const enterpriseRoot = resolve(__dirname, "../..");
const packagesRoot = resolve(enterpriseRoot, "../../packages");
const realRequire = createRequire(resolve(enterpriseRoot, "package.json"));

const react = realRequire("react") as {
  createElement: (
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: unknown[]
  ) => VNode;
};
const jsxRuntime = realRequire("react/jsx-runtime");
const { renderToStaticMarkup } = realRequire("react-dom/server") as {
  renderToStaticMarkup: (element: unknown) => string;
};

type Locale = "zh" | "en";

type VNode = {
  type: unknown;
  props: Record<string, unknown>;
};

type VerifiedSession = {
  accessToken: string;
  tenantId: string;
  actorId?: string;
  displayName?: string;
  roles?: string[];
};

type ShellSessionContext = {
  status: "authenticated" | "unauthenticated" | "error";
  tenantId: string | null;
  tenantName: string | null;
  userName: string | null;
  userRole: string | null;
  userEmail: string | null;
  actorId: string | null;
  supportEmail: string | null;
  quota: {
    status: "ready" | "unavailable" | "error";
    usedRides: number | null;
    limitRides: number | null;
    periodKey: string | null;
    enforcementMode: string | null;
    costCenterWarningCount: number | null;
    source: "tenant_quota" | "dashboard_summary" | "none";
  };
};

class RedirectSignal extends Error {
  readonly url: string;

  constructor(url: string) {
    super(`NEXT_REDIRECT:${url}`);
    this.name = "RedirectSignal";
    this.url = url;
  }
}

const SYNTHETIC_SESSION: VerifiedSession = {
  accessToken: "synthetic-enterprise-session",
  tenantId: "tenant-ent-01",
  actorId: "user-ent-01",
  displayName: "林宜君",
  roles: ["tenant_admin"],
};

const SYNTHETIC_CSRF_TOKEN = "synthetic-csrf-token";
const SYNTHETIC_RESET_TOKEN = "synthetic-enterprise-reset-token";

const AUTHENTICATED_SHELL_CONTEXT: ShellSessionContext = {
  status: "authenticated",
  tenantId: "tenant-ent-01",
  tenantName: "星辰精密工業",
  userName: "林宜君",
  userRole: "tenant_admin",
  userEmail: "lin@starprecision.example",
  actorId: "user-ent-01",
  supportEmail: "support@starprecision.example",
  quota: {
    status: "unavailable",
    usedRides: null,
    limitRides: null,
    periodKey: null,
    enforcementMode: null,
    costCenterWarningCount: null,
    source: "none",
  },
};

const UNAUTHENTICATED_SHELL_CONTEXT: ShellSessionContext = {
  status: "unauthenticated",
  tenantId: null,
  tenantName: null,
  userName: null,
  userRole: null,
  userEmail: null,
  actorId: null,
  supportEmail: null,
  quota: {
    status: "unavailable",
    usedRides: null,
    limitRides: null,
    periodKey: null,
    enforcementMode: null,
    costCenterWarningCount: null,
    source: "none",
  },
};

function resolveSourceFile(basePath: string): string | undefined {
  return [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}/index.ts`,
    `${basePath}/index.tsx`,
  ].find((candidate) => {
    if (!existsSync(candidate)) return false;
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

function createEnterpriseModuleLoader(mocks: Record<string, unknown> = {}) {
  const cache = new Map<string, unknown>();

  function load<T>(targetPath: string): T {
    const file = resolveSourceFile(targetPath);
    if (!file) {
      throw new Error(`Missing test module: ${targetPath}`);
    }
    if (cache.has(file)) {
      return cache.get(file) as T;
    }
    const mod = { exports: {} as unknown };
    cache.set(file, mod.exports);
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
      if (id === "server-only" || id.endsWith(".css")) return {};
      if (id === "react") return react;
      if (id === "react/jsx-runtime") return jsxRuntime;
      if (id.startsWith("@/"))
        return load(resolve(enterpriseRoot, id.slice(2)));
      if (id === "@drts/ui-web/client") {
        return load(resolve(packagesRoot, "ui-web/src/client.tsx"));
      }
      if (id === "@drts/ui-web") {
        // EnterpriseShell only consumes resolveRuntimeHealth from @drts/ui-web.
        // Loading the real environment-badge barrel avoids pulling the unrelated
        // iam-capability-hints -> @drts/contracts -> zod graph into this loader.
        return load(
          resolve(packagesRoot, "ui-web/src/environment-badge/index.ts"),
        );
      }
      if (id === "@drts/ui-tokens") {
        return load(resolve(packagesRoot, "ui-tokens/src/index.ts"));
      }
      if (id === "@drts/tenant-auth/constants") {
        return load(resolve(packagesRoot, "tenant-auth/src/constants.ts"));
      }
      if (id.startsWith(".")) return load(resolve(dirname(file), id));
      return realRequire(id);
    };

    new Function("require", "module", "exports", output)(
      requireLocal,
      mod,
      mod.exports,
    );
    return mod.exports as T;
  }

  return load;
}

function collectElements(node: unknown, visited: VNode[] = []): VNode[] {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectElements(item, visited);
    }
    return visited;
  }
  if (!node || typeof node !== "object" || !("props" in node)) {
    return visited;
  }
  const element = node as VNode;
  visited.push(element);
  collectElements(element.props?.children, visited);
  return visited;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'");
}

function countOpeningTags(html: string, tagName: string): number {
  const pattern = new RegExp(`<${tagName}(?:\\s|>)`, "gi");
  return html.match(pattern)?.length ?? 0;
}

function extractHeadingTexts(html: string, tagName: string): string[] {
  const pattern = new RegExp(
    `<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`,
    "gi",
  );
  const results: string[] = [];
  for (const match of html.matchAll(pattern)) {
    const rawInner = match[1] ?? "";
    const stripped = rawInner.replace(/<[^>]*>/g, "");
    results.push(decodeHtmlEntities(stripped).trim());
  }
  return results;
}

function createEnterpriseHarness(options?: {
  pathname?: string;
  locale?: Locale;
  cookies?: Record<string, string | undefined>;
  session?: VerifiedSession | null;
}) {
  const pathname = options?.pathname ?? "/login";
  const locale: Locale = options?.locale ?? "zh";
  const cookieMap: Record<string, string | undefined> = options?.cookies ?? {};
  const session = options?.session ?? null;

  const redirectMock = vi.fn((url: string): never => {
    throw new RedirectSignal(url);
  });
  const verifySessionMock = vi.fn(async () => ({
    session,
    status: session ? 200 : 401,
  }));

  const load = createEnterpriseModuleLoader({
    "next/navigation": {
      usePathname: () => pathname,
      useRouter: () => ({ refresh: () => undefined }),
      redirect: redirectMock,
    },
    "next/headers": {
      cookies: async () => ({
        get: (name: string) => {
          const value = cookieMap[name];
          return value !== undefined ? { name, value } : undefined;
        },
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
        children?: unknown;
        [key: string]: unknown;
      }) => react.createElement("a", { href, ...rest }, children),
    },
    "@/lib/server-locale": {
      getServerLocale: async () => locale,
    },
    "@/lib/enterprise-session.server": {
      ENTERPRISE_TENANT_SESSION_COOKIE: "drts_tenant_session",
      verifyEnterpriseTenantSession: verifySessionMock,
    },
  });

  const { EnterpriseAppFrame } = load<{
    EnterpriseAppFrame: (props: {
      children: unknown;
      env?: string;
      sessionContext?: ShellSessionContext | null;
    }) => unknown;
  }>(resolve(enterpriseRoot, "components/enterprise-app-frame.tsx"));

  const { LanguageProvider } = load<{
    LanguageProvider: (props: {
      defaultLocale: Locale;
      children: unknown;
    }) => unknown;
  }>(resolve(enterpriseRoot, "lib/i18n.tsx"));

  const { t } = load<{
    t: (
      key: string,
      params?: Record<string, string | number>,
      locale?: Locale,
    ) => string;
  }>(resolve(enterpriseRoot, "lib/translations.ts"));

  const uiWebClient = load<{
    PortalPasswordLoginForm: unknown;
    PortalForgotPasswordForm: unknown;
    PortalResetPasswordForm: unknown;
    PortalAccountSecurityPanel: unknown;
    PortalTotpSetupPanel: unknown;
  }>(resolve(packagesRoot, "ui-web/src/client.tsx"));

  const LoginPage = load<{
    default: (props: {
      searchParams?: Promise<{ redirect_uri?: string; error?: string }>;
    }) => Promise<VNode>;
  }>(resolve(enterpriseRoot, "app/login/page.tsx")).default;

  const { EnterpriseGatePage } = load<{
    EnterpriseGatePage: (props: Record<string, unknown>) => Promise<VNode>;
  }>(resolve(enterpriseRoot, "components/enterprise-state-page.tsx"));
  const AuthRequiredPage = load<{
    default: (props: {
      searchParams?: Promise<{ error?: string }>;
    }) => Promise<VNode>;
  }>(resolve(enterpriseRoot, "app/auth-required/page.tsx")).default;
  // The page returns the async gate component; resolve it with its real props.
  const renderAuthRequired = async (searchParams: { error?: string }) => {
    const page = await AuthRequiredPage({
      searchParams: Promise.resolve(searchParams),
    });
    expect(page.type).toBe(EnterpriseGatePage);
    expect(page.props.kind).toBe("auth-required");
    return renderToStaticMarkup(await EnterpriseGatePage(page.props));
  };

  const ForgotPasswordPage = load<{
    default: () => Promise<VNode>;
  }>(resolve(enterpriseRoot, "app/forgot-password/page.tsx")).default;

  const ResetPasswordPage = load<{
    default: (props: {
      searchParams: Promise<Record<string, string | string[] | undefined>>;
    }) => Promise<VNode>;
  }>(resolve(enterpriseRoot, "app/reset-password/page.tsx")).default;

  const AccountSecurityPage = load<{
    default: () => Promise<VNode>;
  }>(resolve(enterpriseRoot, "app/account/security/page.tsx")).default;

  const TotpSetupPage = load<{
    default: () => Promise<VNode>;
  }>(resolve(enterpriseRoot, "app/account/security/totp/page.tsx")).default;

  return {
    redirectMock,
    verifySessionMock,
    EnterpriseAppFrame,
    LanguageProvider,
    t,
    uiWebClient,
    LoginPage,
    EnterpriseGatePage,
    renderAuthRequired,
    ForgotPasswordPage,
    ResetPasswordPage,
    AccountSecurityPage,
    TotpSetupPage,
  };
}

function renderInEnterpriseFrame(
  harness: ReturnType<typeof createEnterpriseHarness>,
  pageElement: VNode,
  locale: Locale,
  sessionContext: ShellSessionContext,
): string {
  return renderToStaticMarkup(
    react.createElement(
      harness.LanguageProvider,
      { defaultLocale: locale },
      react.createElement(
        harness.EnterpriseAppFrame,
        { env: "staging", sessionContext },
        pageElement,
      ),
    ),
  );
}

describe("SR-LIVE-GLOBAL-UX-20261007-DEV-4: enterprise account page landmarks and h1 headings", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  for (const locale of ["zh", "en"] as const) {
    describe(`locale=${locale}`, () => {
      it("/login (unauthenticated) renders exactly one main and one h1 inside EnterpriseAppFrame and preserves auth links/endpoints", async () => {
        const harness = createEnterpriseHarness({
          pathname: "/login",
          locale,
          session: null,
        });

        const pageElement = await harness.LoginPage({
          searchParams: Promise.resolve({ redirect_uri: "/bookings" }),
        });

        const pageHtml = renderToStaticMarkup(pageElement);
        expect(countOpeningTags(pageHtml, "main")).toBe(0);

        const framedHtml = renderInEnterpriseFrame(
          harness,
          pageElement,
          locale,
          UNAUTHENTICATED_SHELL_CONTEXT,
        );
        expect(framedHtml).toContain('data-testid="enterprise-shell"');
        expect(countOpeningTags(framedHtml, "main")).toBe(1);
        expect(countOpeningTags(framedHtml, "h1")).toBe(1);
        expect(extractHeadingTexts(framedHtml, "h1")).toEqual([
          harness.t("login.title", undefined, locale),
        ]);

        expect(framedHtml).toContain(
          'href="/api/auth/tenant/login?redirect_uri=%2Fbookings"',
        );
        const loginFormNode = collectElements(pageElement).find(
          (el) => el.type === harness.uiWebClient.PortalPasswordLoginForm,
        );
        expect(loginFormNode).toBeDefined();
        expect(loginFormNode?.props).toMatchObject({
          endpoint: "/api/auth/tenant/password-login",
          forgotPasswordHref: "/forgot-password",
          successHref: "/bookings",
        });

        const errorPageElement = await harness.LoginPage({
          searchParams: Promise.resolve({
            redirect_uri: "/bookings",
            error: "oauth_failed",
          }),
        });
        const errorHtml = renderToStaticMarkup(errorPageElement);
        expect(errorHtml).toContain('role="alert"');
        expect(errorHtml).toContain(
          harness.t("login.error.default", undefined, locale),
        );
        expect(errorHtml).not.toContain("oauth_failed");
      });

      it.each([
        ["AUTH_SESSION_EXCHANGE_DENIED", "login.error.exchangeDenied"],
        ["AUTH_LOGIN_CANCELLED", "login.error.cancelled"],
        ["AUTH_LOGIN_FAILED", "login.error.default"],
        ["AUTH_STATE_EXPIRED", "login.error.stateExpired"],
        ["AUTH_STATE_MISMATCH", "login.error.stateMismatch"],
        ["AUTH_CALLBACK_UNAVAILABLE", "login.error.unavailable"],
        ["<b>canary-from-url</b>", "login.error.default"],
        ["constructor", "login.error.default"],
      ])(
        "/auth-required and /login explain %s without showing the code",
        async (code, key) => {
          const harness = createEnterpriseHarness({
            pathname: "/auth-required",
            locale,
          });
          const expected = harness.t(key, undefined, locale);
          expect(expected).not.toBe(key);
          for (const html of [
            await harness.renderAuthRequired({ error: code }),
            renderToStaticMarkup(
              await harness.LoginPage({
                searchParams: Promise.resolve({ error: code }),
              }),
            ),
          ]) {
            const alert = /<div role="alert"[\s\S]*/.exec(html)?.[0] ?? "";
            expect(decodeHtmlEntities(alert)).toContain(expected);
            expect(html.match(/role="alert"/g)).toHaveLength(1);
            expect(html).not.toContain(code);
            expect(html).not.toContain("canary");
          }
        },
      );

      it("/auth-required without an error is the plain gate; an error only adds one alert", async () => {
        const harness = createEnterpriseHarness({
          pathname: "/auth-required",
          locale,
        });
        const plain = await harness.renderAuthRequired({});
        expect(plain).toBe(
          renderToStaticMarkup(
            await harness.EnterpriseGatePage({ kind: "auth-required" }),
          ),
        );
        expect(plain).not.toContain('role="alert"');
        expect(extractHeadingTexts(plain, "h1")).toEqual([
          harness.t("gate.authRequired.title", undefined, locale),
        ]);

        const failed = await harness.renderAuthRequired({
          error: "AUTH_LOGIN_CANCELLED",
        });
        const from = failed.indexOf('<div role="alert"');
        const added = failed.length - plain.length;
        expect(failed.slice(0, from) + failed.slice(from + added)).toBe(plain);
        expect(extractHeadingTexts(failed, "h1")).toEqual(
          extractHeadingTexts(plain, "h1"),
        );
      });

      it("/forgot-password renders exactly one main and one h1 inside EnterpriseAppFrame and preserves endpoint/back link", async () => {
        const harness = createEnterpriseHarness({
          pathname: "/forgot-password",
          locale,
          session: null,
        });

        const pageElement = await harness.ForgotPasswordPage();

        const pageHtml = renderToStaticMarkup(pageElement);
        expect(countOpeningTags(pageHtml, "main")).toBe(0);

        const framedHtml = renderInEnterpriseFrame(
          harness,
          pageElement,
          locale,
          UNAUTHENTICATED_SHELL_CONTEXT,
        );
        expect(framedHtml).toContain('data-testid="enterprise-shell"');
        expect(countOpeningTags(framedHtml, "main")).toBe(1);
        expect(countOpeningTags(framedHtml, "h1")).toBe(1);
        expect(extractHeadingTexts(framedHtml, "h1")).toEqual([
          harness.t("forgotPassword.title", undefined, locale),
        ]);

        const forgotFormNode = collectElements(pageElement).find(
          (el) => el.type === harness.uiWebClient.PortalForgotPasswordForm,
        );
        expect(forgotFormNode).toBeDefined();
        expect(forgotFormNode?.props).toMatchObject({
          endpoint: "/api/auth/tenant/password-reset/request",
        });
        expect(framedHtml).toContain('href="/login"');
      });

      it("/reset-password (with token) renders exactly one main and one h1 inside EnterpriseAppFrame and forwards token/endpoint", async () => {
        const harness = createEnterpriseHarness({
          pathname: "/reset-password",
          locale,
          session: null,
        });

        const pageElement = await harness.ResetPasswordPage({
          searchParams: Promise.resolve({ token: SYNTHETIC_RESET_TOKEN }),
        });

        const pageHtml = renderToStaticMarkup(pageElement);
        expect(countOpeningTags(pageHtml, "main")).toBe(0);

        const framedHtml = renderInEnterpriseFrame(
          harness,
          pageElement,
          locale,
          UNAUTHENTICATED_SHELL_CONTEXT,
        );
        expect(framedHtml).toContain('data-testid="enterprise-shell"');
        expect(countOpeningTags(framedHtml, "main")).toBe(1);
        expect(countOpeningTags(framedHtml, "h1")).toBe(1);
        expect(extractHeadingTexts(framedHtml, "h1")).toEqual([
          harness.t("resetPassword.title", undefined, locale),
        ]);

        const resetFormNode = collectElements(pageElement).find(
          (el) => el.type === harness.uiWebClient.PortalResetPasswordForm,
        );
        expect(resetFormNode).toBeDefined();
        expect(resetFormNode?.props).toMatchObject({
          endpoint: "/api/auth/tenant/password-reset/confirm",
          token: SYNTHETIC_RESET_TOKEN,
          successHref: "/login",
        });
        expect(pageHtml).not.toContain(
          harness.t("resetPassword.invalidLink", undefined, locale),
        );
      });

      it("/reset-password (without token) renders exactly one main and one h1 inside EnterpriseAppFrame and shows invalid-link alert", async () => {
        const harness = createEnterpriseHarness({
          pathname: "/reset-password",
          locale,
          session: null,
        });

        const pageElement = await harness.ResetPasswordPage({
          searchParams: Promise.resolve({}),
        });

        const pageHtml = renderToStaticMarkup(pageElement);
        expect(countOpeningTags(pageHtml, "main")).toBe(0);

        const framedHtml = renderInEnterpriseFrame(
          harness,
          pageElement,
          locale,
          UNAUTHENTICATED_SHELL_CONTEXT,
        );
        expect(framedHtml).toContain('data-testid="enterprise-shell"');
        expect(countOpeningTags(framedHtml, "main")).toBe(1);
        expect(countOpeningTags(framedHtml, "h1")).toBe(1);
        expect(extractHeadingTexts(framedHtml, "h1")).toEqual([
          harness.t("resetPassword.title", undefined, locale),
        ]);

        const resetFormNode = collectElements(pageElement).find(
          (el) => el.type === harness.uiWebClient.PortalResetPasswordForm,
        );
        expect(resetFormNode).toBeUndefined();
        expect(pageHtml).toContain('<p role="alert">');
        expect(pageHtml).toContain(
          harness.t("resetPassword.invalidLink", undefined, locale),
        );
      });

      it("/account/security (authenticated) renders exactly one main and one h1 inside EnterpriseAppFrame and preserves panel endpoints", async () => {
        const harness = createEnterpriseHarness({
          pathname: "/account/security",
          locale,
          cookies: {
            drts_tenant_session: SYNTHETIC_SESSION.accessToken,
            drts_tenant_csrf: SYNTHETIC_CSRF_TOKEN,
          },
          session: SYNTHETIC_SESSION,
        });

        const pageElement = await harness.AccountSecurityPage();

        const pageHtml = renderToStaticMarkup(pageElement);
        expect(countOpeningTags(pageHtml, "main")).toBe(0);

        const framedHtml = renderInEnterpriseFrame(
          harness,
          pageElement,
          locale,
          AUTHENTICATED_SHELL_CONTEXT,
        );
        expect(framedHtml).toContain('data-testid="enterprise-shell"');
        expect(countOpeningTags(framedHtml, "main")).toBe(1);
        expect(countOpeningTags(framedHtml, "h1")).toBe(1);
        expect(extractHeadingTexts(framedHtml, "h1")).toEqual([
          harness.t("accountSecurity.title", undefined, locale),
        ]);

        const securityPanelNode = collectElements(pageElement).find(
          (el) => el.type === harness.uiWebClient.PortalAccountSecurityPanel,
        );
        expect(securityPanelNode).toBeDefined();
        expect(securityPanelNode?.props).toMatchObject({
          csrfToken: SYNTHETIC_CSRF_TOKEN,
          sessionsEndpoint: "/api/auth/sessions",
          sessionRevokeBase: "/api/auth/sessions",
          logoutAllEndpoint: "/api/auth/logout-all",
          totpSetupHref: "/account/security/totp",
        });
        expect(framedHtml).toContain('href="/forgot-password"');
      });

      it("/account/security/totp (authenticated) renders exactly one main and one h1 inside EnterpriseAppFrame and preserves enrollment endpoints", async () => {
        const harness = createEnterpriseHarness({
          pathname: "/account/security/totp",
          locale,
          cookies: {
            drts_tenant_session: SYNTHETIC_SESSION.accessToken,
            drts_tenant_csrf: SYNTHETIC_CSRF_TOKEN,
          },
          session: SYNTHETIC_SESSION,
        });

        const pageElement = await harness.TotpSetupPage();

        const pageHtml = renderToStaticMarkup(pageElement);
        expect(countOpeningTags(pageHtml, "main")).toBe(0);

        const framedHtml = renderInEnterpriseFrame(
          harness,
          pageElement,
          locale,
          AUTHENTICATED_SHELL_CONTEXT,
        );
        expect(framedHtml).toContain('data-testid="enterprise-shell"');
        expect(countOpeningTags(framedHtml, "main")).toBe(1);
        expect(countOpeningTags(framedHtml, "h1")).toBe(1);
        expect(extractHeadingTexts(framedHtml, "h1")).toEqual([
          harness.t("totp.enrollTitle", undefined, locale),
        ]);

        const totpPanelNode = collectElements(pageElement).find(
          (el) => el.type === harness.uiWebClient.PortalTotpSetupPanel,
        );
        expect(totpPanelNode).toBeDefined();
        expect(totpPanelNode?.props).toMatchObject({
          csrfToken: SYNTHETIC_CSRF_TOKEN,
          enrollEndpoint: "/api/auth/tenant/mfa/totp/enroll",
          confirmEndpoint: "/api/auth/tenant/mfa/totp/confirm",
        });
        expect(framedHtml).toContain('href="/account/security"');
      });
    });
  }

  it("preserves login redirect sanitization and unauthenticated redirects on account security routes", async () => {
    const authedLoginHarness = createEnterpriseHarness({
      pathname: "/login",
      locale: "zh",
      cookies: { drts_tenant_session: SYNTHETIC_SESSION.accessToken },
      session: SYNTHETIC_SESSION,
    });

    await expect(
      authedLoginHarness.LoginPage({
        searchParams: Promise.resolve({ redirect_uri: "/bookings" }),
      }),
    ).rejects.toMatchObject({ url: "/bookings" });

    await expect(
      authedLoginHarness.LoginPage({
        searchParams: Promise.resolve({ redirect_uri: "//evil.example" }),
      }),
    ).rejects.toMatchObject({ url: "/" });

    const unauthAccountHarness = createEnterpriseHarness({
      pathname: "/account/security",
      locale: "zh",
      session: null,
    });

    await expect(
      unauthAccountHarness.AccountSecurityPage(),
    ).rejects.toMatchObject({
      url: "/login?redirect_uri=%2Faccount%2Fsecurity",
    });

    await expect(unauthAccountHarness.TotpSetupPage()).rejects.toMatchObject({
      url: "/login?redirect_uri=%2Faccount%2Fsecurity%2Ftotp",
    });
  });
});
