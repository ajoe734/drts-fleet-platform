// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToString } from "react-dom/server";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as contracts from "@drts/contracts";
import * as uiTokens from "@drts/ui-tokens";
import * as agencyAuthConstants from "@drts/agency-auth/constants";
import { AGENCY_LOCALE_COOKIE } from "@/lib/locale-config";
import type { Locale } from "@/lib/translations";

const APP_ROOT = path.resolve(__dirname, "../..");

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

function createClientLoader(mocks: Record<string, unknown>) {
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
      targetPath = resolveSourceFile(
        path.resolve(APP_ROOT, specifier.slice(2)),
      );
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
      throw new Error(
        `Unmocked external module in client loader: ${specifier}`,
      );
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

describe("Agency portal client language switch and logout/CSRF preservation", () => {
  const refreshMock = vi.fn();
  const loader = createClientLoader({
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
    "next/navigation": {
      useRouter: () => ({
        refresh: refreshMock,
      }),
      usePathname: () => "/",
    },
  });

  const { LanguageProvider } = loader.loadModule("@/lib/i18n") as {
    LanguageProvider: React.ComponentType<{
      defaultLocale?: Locale;
      children?: React.ReactNode;
    }>;
  };
  const { PortalShell } = loader.loadModule("@/components/portal-shell") as {
    PortalShell: React.ComponentType<{
      agencyName?: string | null;
      locale?: Locale;
      children?: React.ReactNode;
    }>;
  };
  const { QualificationFilter } = loader.loadModule(
    "@/components/qualification-filter",
  ) as {
    QualificationFilter: React.ComponentType<{
      status: string | undefined;
      windowDays: string | undefined;
      locale?: Locale;
    }>;
  };
  const { Pager } = loader.loadModule("@/components/pager") as {
    Pager: React.ComponentType<{
      basePath: string;
      query: Record<string, string | undefined>;
      page: number;
      pageSize: number;
      total: number;
      locale?: Locale;
    }>;
  };
  const { ErrorNotice } = loader.loadModule("@/components/error-notice") as {
    ErrorNotice: React.ComponentType<{
      status: number;
      error: { code: string | null; message: string | null } | null;
      locale?: Locale;
    }>;
  };
  const { TripExportPanel } = loader.loadModule(
    "@/components/trip-export-panel",
  ) as {
    TripExportPanel: React.ComponentType<{
      initialScope?: Record<string, string | undefined>;
      locale?: Locale;
    }>;
  };

  beforeEach(() => {
    refreshMock.mockReset();
    window.localStorage.clear();
    document.cookie = `${AGENCY_LOCALE_COOKIE}=; Max-Age=0; path=/`;
    document.cookie = "drts_agency_csrf=csrf-token-agency-99; path=/";
    document.documentElement.lang = "zh-Hant";
    window.history.replaceState(
      {},
      "",
      "/qualifications/drivers?status=expired&windowDays=30&page=2",
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("toggles zh <-> en via accessible button, persists drts-locale-v2 cookie/localStorage, refreshes same URL/query, and updates displayed UI copy", () => {
    const shellChildren = [
      React.createElement(QualificationFilter, {
        key: "filter",
        status: "expired",
        windowDays: "30",
      }),
      React.createElement(Pager, {
        key: "pager",
        basePath: "/qualifications/drivers",
        query: { status: "expired", windowDays: "30" },
        page: 2,
        pageSize: 20,
        total: 45,
      }),
      React.createElement(ErrorNotice, {
        key: "err",
        status: 503,
        error: null,
      }),
    ];

    render(
      React.createElement(LanguageProvider, {
        defaultLocale: "zh",
        children: React.createElement(PortalShell, {
          agencyName: "Taipei City DOT",
          children: shellChildren,
        }),
      }),
    );

    // Initial zh state
    expect(document.documentElement.lang).toBe("zh-Hant");
    expect(screen.getByText("DRTS 主管機關唯讀查詢")).toBeTruthy();
    expect(screen.getByText("唯讀")).toBeTruthy();
    expect(screen.getByText("個資已遮罩")).toBeTruthy();
    expect(screen.getByText("共 45 筆 · 第 2 / 3 頁")).toBeTruthy();
    expect(
      screen.getByText("存取紀錄服務暫時無法使用，基於稽核要求不提供資料。"),
    ).toBeTruthy();

    const switchToEnBtn = screen.getByRole("button", {
      name: "切換語言至 English",
    });
    expect(switchToEnBtn.textContent).toContain("English");

    // Click language switch -> en
    fireEvent.click(switchToEnBtn);

    expect(window.localStorage.getItem(AGENCY_LOCALE_COOKIE)).toBe("en");
    expect(document.cookie).toContain(`${AGENCY_LOCALE_COOKIE}=en`);
    expect(document.documentElement.lang).toBe("en");
    expect(refreshMock).toHaveBeenCalledTimes(1);

    // URL and filter query remain unchanged
    expect(window.location.pathname).toBe("/qualifications/drivers");
    expect(window.location.search).toBe("?status=expired&windowDays=30&page=2");

    // Displayed copy updates to English
    expect(
      screen.getByText("DRTS Regulatory Agency Read-Only Portal"),
    ).toBeTruthy();
    expect(screen.getByText("Read-only")).toBeTruthy();
    expect(screen.getByText("PII Masked")).toBeTruthy();
    expect(screen.getByText("Total 45 records · Page 2 of 3")).toBeTruthy();
    expect(
      screen.getByText(
        "Access audit logging is temporarily unavailable; data is withheld per audit policy.",
      ),
    ).toBeTruthy();

    // Accessible name updated to switch back to Traditional Chinese
    const switchToZhBtn = screen.getByRole("button", {
      name: "Switch language to Traditional Chinese",
    });
    expect(switchToZhBtn.textContent).toContain("繁體中文");

    // Click language switch -> zh
    fireEvent.click(switchToZhBtn);
    expect(window.localStorage.getItem(AGENCY_LOCALE_COOKIE)).toBe("zh");
    expect(document.cookie).toContain(`${AGENCY_LOCALE_COOKIE}=zh`);
    expect(document.documentElement.lang).toBe("zh-Hant");
    expect(refreshMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText("DRTS 主管機關唯讀查詢")).toBeTruthy();
  });

  it("preserves same-origin logout POST and x-csrf-token header after switching locale", () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
    global.fetch = fetchMock;

    render(
      React.createElement(LanguageProvider, {
        defaultLocale: "en",
        children: React.createElement(PortalShell, {
          agencyName: "Taipei City DOT",
          children: React.createElement("div", null, "content"),
        }),
      }),
    );

    const logoutBtn = screen.getByRole("button", { name: "Sign out" });
    fireEvent.click(logoutBtn);

    expect(fetchMock).toHaveBeenCalledWith("/api/auth/logout", {
      method: "POST",
      headers: { "x-csrf-token": "csrf-token-agency-99" },
      credentials: "same-origin",
    });
  });

  it("exposes the full navigation list in a keyboard-reachable overlay drawer, alongside the language and logout controls, once the narrow-width toggle is activated", () => {
    render(
      React.createElement(LanguageProvider, {
        defaultLocale: "en",
        children: React.createElement(PortalShell, {
          agencyName: "Taipei City DOT",
          children: React.createElement("div", null, "content"),
        }),
      }),
    );

    // The toggle is only ever revealed by the <480px CSS media query, which
    // jsdom does not evaluate, so it is queried by test id rather than by
    // role/name even though it's always present in the DOM for keyboard/AT
    // users once that breakpoint applies.
    const toggle = screen.getByTestId("canvas-shell-nav-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Open navigation menu");
    expect(
      screen.queryByRole("navigation", { name: "Main navigation" }),
    ).toBeNull();

    // Same row as the other header controls that must stay reachable.
    screen.getByRole("button", {
      name: "Switch language to Traditional Chinese",
    });
    screen.getByRole("button", { name: "Sign out" });

    fireEvent.click(toggle);

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Close navigation menu");

    const drawer = screen.getByRole("navigation", { name: "Main navigation" });
    const homeLink = within(drawer).getByRole("link", { name: "Home" });
    const tripRecordsLink = within(drawer).getByRole("link", {
      name: "Trip Records",
    });
    expect(homeLink.getAttribute("href")).toBe("/");
    expect(tripRecordsLink.getAttribute("href")).toBe("/trip-records");
    // Opening the drawer moves focus straight to its first link.
    expect(document.activeElement).toBe(homeLink);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(
      screen.queryByRole("navigation", { name: "Main navigation" }),
    ).toBeNull();
  });

  it("traps Tab focus inside the open narrow nav drawer and hides the drawer/backdrop once the viewport is no longer narrow", () => {
    render(
      React.createElement(LanguageProvider, {
        defaultLocale: "en",
        children: React.createElement(PortalShell, {
          agencyName: "Taipei City DOT",
          children: React.createElement("div", null, "content"),
        }),
      }),
    );

    const toggle = screen.getByTestId("canvas-shell-nav-toggle");
    fireEvent.click(toggle);

    const drawer = screen.getByRole("navigation", { name: "Main navigation" });
    const links = within(drawer).getAllByRole("link");
    const firstLink = links[0]!;
    const lastLink = links[links.length - 1]!;
    expect(firstLink.getAttribute("href")).toBe("/");
    expect(lastLink.getAttribute("href")).toBe("/qualifications/drivers");

    // Tab from the last link wraps back to the first, instead of leaving
    // the drawer into the backdrop-covered header/page behind it.
    lastLink.focus();
    fireEvent.keyDown(drawer, { key: "Tab" });
    expect(document.activeElement).toBe(firstLink);

    // Shift+Tab from the first link wraps to the last.
    fireEvent.keyDown(drawer, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastLink);

    // The drawer/backdrop are only ever visible at the narrow breakpoint:
    // once the viewport widens past it, this rule removes both from the
    // layout (and the keyboard/focus order) even if navOpen state lingers.
    const styleTags = Array.from(document.querySelectorAll("style"));
    const responsiveStyle = styleTags.find((tag) =>
      tag.textContent?.includes("canvas-shell--responsive"),
    );
    expect(responsiveStyle?.textContent).toContain("min-width: 481px");
    expect(responsiveStyle?.textContent).toContain(
      "canvas-shell__nav-backdrop",
    );
    expect(responsiveStyle?.textContent).toContain("canvas-shell__nav-drawer");
  });

  it("keeps R11 export inputs inactive before client attachment, then previews the exact entered record", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { record_count: 1 } }), {
        status: 200,
      }),
    );
    global.fetch = fetchMock;
    const props = { locale: "en" as const };
    const serverHost = document.createElement("div");
    serverHost.innerHTML = renderToString(
      React.createElement(TripExportPanel, props),
    );
    const serverControls = serverHost.querySelectorAll(
      "input, textarea, button",
    );
    expect(serverControls.length).toBeGreaterThan(0);
    for (const control of serverControls)
      expect(control.matches(":disabled")).toBe(true);
    within(serverHost)
      .getByRole("button", { name: "Preview Record Count" })
      .click();
    expect(fetchMock).not.toHaveBeenCalled();

    render(React.createElement(TripExportPanel, props));
    const record = screen.getByLabelText("Record ID (Exact)", { exact: true });
    const preview = screen.getByRole("button", {
      name: "Preview Record Count",
    });
    expect(record.matches(":disabled")).toBe(false);
    expect(preview.matches(":disabled")).toBe(false);
    const recordId = "mtr-client-ready-001";
    fireEvent.change(record, { target: { value: recordId } });
    fireEvent.click(preview);
    expect(
      await screen.findByText("Retained records matching scope: 1"),
    ).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, request] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/agency/trip-records/export-jobs/preview");
    expect(request.method).toBe("POST");
    expect(JSON.parse(request.body).scope).toEqual({ recordId });
  });

  it("localizes R11 TripExportPanel preview, create, status refresh, download link, and 403 permission error across zh and en", async () => {
    const fetchMock = vi
      .fn()
      // 1. preview ok
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { record_count: 7 } }), {
          status: 200,
        }),
      )
      // 2. create job ok
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { job_id: "job-r11-001", status: "running" },
          }),
          { status: 200 },
        ),
      )
      // 3. refresh status ok -> completed
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { status: "completed" } }), {
          status: 200,
        }),
      )
      // 4. get download link ok
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              download: {
                download_url:
                  "/downloads/multi-taxi-trip-exports/job-r11-001?expires=1&signature=abc",
              },
            },
          }),
          { status: 200 },
        ),
      )
      // 5. preview 403 forbidden
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "FORBIDDEN", message: "Forbidden" },
          }),
          { status: 403 },
        ),
      );
    global.fetch = fetchMock;

    render(
      React.createElement(LanguageProvider, {
        defaultLocale: "en",
        children: React.createElement(TripExportPanel, {
          initialScope: { month: "2026-11", plateNo: "BKR-2208" },
        }),
      }),
    );

    const previewBtn = screen.getByRole("button", {
      name: "Preview Record Count",
    });
    fireEvent.click(previewBtn);
    expect(
      await screen.findByText("Retained records matching scope: 7"),
    ).toBeTruthy();

    const purposeBox = screen.getByRole("textbox", {
      name: "Export Purpose (Required)",
    });
    fireEvent.change(purposeBox, {
      target: { value: "Monthly statutory audit" },
    });

    const createBtn = screen.getByRole("button", { name: "Create Export Job" });
    fireEvent.click(createBtn);
    expect(await screen.findByText("job-r11-001")).toBeTruthy();
    expect(screen.getByText(/Status: Running/)).toBeTruthy();

    const refreshBtn = screen.getByRole("button", { name: "Refresh Status" });
    fireEvent.click(refreshBtn);
    expect(await screen.findByText(/Status: Completed/)).toBeTruthy();

    const downloadBtn = screen.getByRole("button", {
      name: "Get Download Link",
    });
    fireEvent.click(downloadBtn);
    const link = await screen.findByRole("link", {
      name: "Download (while signed link is valid)",
    });
    expect(link.getAttribute("href")).toContain(
      "/downloads/multi-taxi-trip-exports/job-r11-001",
    );

    // 403 permission error localized in English
    fireEvent.click(previewBtn);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "This account lacks export permission (agency_exporter), or the requested data does not belong to this agency.",
    );
  });

  describe("Login page error copy", () => {
    let locale: Locale = "zh";
    const { default: LoginPage } = createClientLoader({
      "@drts/contracts": contracts,
      "@drts/ui-tokens": uiTokens,
      "@drts/agency-auth": {},
      "@drts/agency-auth/agency-api": {},
      "@drts/agency-auth/constants": agencyAuthConstants,
      "next/link": { __esModule: true, default: "a" },
      "next/headers": {
        cookies: async () => ({ get: () => ({ value: locale }) }),
      },
      "next/navigation": {
        useRouter: () => ({ refresh: refreshMock }),
        redirect: () => {},
      },
    }).loadModule("@/app/login/page") as {
      default: (props: {
        searchParams: Promise<Record<string, string>>;
      }) => Promise<React.ReactElement>;
    };

    // The codes auth-bff-routes.test.ts proves the Google callback sends.
    it.each([
      [
        "AUTH_LOGIN_CANCELLED",
        "您已取消 Google 登入。如要繼續，請重新登入。",
        "Google sign-in was cancelled. Sign in again to continue.",
      ],
      [
        "AUTH_STATE_EXPIRED",
        "登入已逾時或登入狀態已遺失，請重新登入。",
        "The sign-in expired or its state was lost. Please sign in again.",
      ],
      [
        "AUTH_STATE_MISMATCH",
        "登入狀態不符，請重新登入。",
        "Authentication state mismatch. Please sign in again.",
      ],
      [
        "AUTH_CALLBACK_UNAVAILABLE",
        "登入服務暫時無法使用，請稍後再試。",
        "The sign-in service is temporarily unavailable. Please try again later.",
      ],
      [
        "AUTH_SESSION_EXCHANGE_DENIED",
        "此 Google 帳號未綁定有效的機關帳號、存取期限已到期，或邀請已失效。",
        "This Google account is not bound to an active agency membership, access has expired, or the invitation is no longer valid.",
      ],
      // Everything else, including text someone typed into the URL.
      ...["AUTH_LOGIN_FAILED", "AUTH_SOMETHING_NEW", "constructor", "Hi!"].map(
        (error) => [
          error,
          "登入失敗，請重新嘗試。",
          "Sign-in failed. Please try again.",
        ],
      ),
    ])("%s", async (error, zh, en) => {
      for (const [next, text] of [
        ["zh", zh],
        ["en", en],
      ] as const) {
        locale = next;
        render(
          await LoginPage({
            searchParams: Promise.resolve({
              error: error!,
              error_description: "Untrusted text",
            }),
          }),
        );
        expect(screen.getByRole("alert").textContent).toBe(text);
        expect(document.body.textContent).not.toContain("Untrusted text");
        cleanup();
      }
    });
  });

  describe("R11 TripExportPanel failures", () => {
    const API_MESSAGE = "month must use YYYY-MM.";
    const COPY = {
      zh: {
        preview: "預覽筆數",
        purpose: "匯出目的（必填）",
        create: "建立匯出",
        refresh: "重新查詢狀態",
        download: "取得下載連結",
        month: "月份",
        invalid: "查詢條件格式不正確：月份請用 YYYY-MM，日期請用 YYYY-MM-DD。",
        unavailable: "存取紀錄服務暫時無法使用，基於稽核要求不提供資料。",
        forbidden:
          "此帳號沒有匯出權限（agency_exporter），或資料不屬於本機關。",
        failed: (status: number) => `操作失敗（HTTP ${status}）`,
      },
      en: {
        preview: "Preview Record Count",
        purpose: "Export Purpose (Required)",
        create: "Create Export Job",
        refresh: "Refresh Status",
        download: "Get Download Link",
        month: "Month",
        invalid:
          "The filter is not valid. Use YYYY-MM for months and YYYY-MM-DD for dates.",
        unavailable:
          "Access audit logging is temporarily unavailable; data is withheld per audit policy.",
        forbidden:
          "This account lacks export permission (agency_exporter), or the requested data does not belong to this agency.",
        failed: (status: number) => `Operation failed (HTTP ${status})`,
      },
    };
    type Action = "preview" | "create" | "refresh" | "download";
    const answer = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status });
    const apiError = (status: number, code: string) =>
      answer(status, { error: { code, message: API_MESSAGE } });
    const click = (name: string) =>
      fireEvent.click(screen.getByRole("button", { name }));

    const realLocation = window.location;
    const assign = vi.fn();
    beforeEach(() => {
      assign.mockReset();
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { assign },
      });
    });
    afterEach(() => {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: realLocation,
      });
    });

    /** Opens the panel and runs one action against `failure`. */
    async function fail(
      locale: Locale,
      action: Action,
      failure: Response | Error,
    ) {
      const copy = COPY[locale];
      const fetchMock = vi.fn();
      global.fetch = fetchMock;
      render(
        React.createElement(TripExportPanel, {
          initialScope: { month: "2026-11" },
          locale,
        }),
      );
      if (action !== "preview")
        fireEvent.change(screen.getByLabelText(copy.purpose), {
          target: { value: "audit" },
        });
      if (action === "refresh" || action === "download") {
        fetchMock.mockResolvedValueOnce(
          answer(200, { data: { job_id: "job-1", status: "completed" } }),
        );
        click(copy.create);
        await screen.findByText("job-1");
      }
      if (failure instanceof Error) fetchMock.mockRejectedValueOnce(failure);
      else fetchMock.mockResolvedValueOnce(failure);
      click(copy[action]);
    }

    it.each(
      (["zh", "en"] as const).flatMap((locale) =>
        (["preview", "create", "refresh", "download"] as const).map(
          (action) => ({ locale, action }),
        ),
      ),
    )(
      "$action in $locale never shows the API's English message",
      async ({ locale, action }) => {
        const copy = COPY[locale];
        const cases: Array<[Response | Error, string]> = [
          [apiError(400, "AGENCY_QUERY_INVALID"), copy.invalid],
          [apiError(503, "AGENCY_AUDIT_UNAVAILABLE"), copy.unavailable],
          [apiError(403, "AUTH_SCOPE_DENIED"), copy.forbidden],
          [apiError(409, "SOMETHING_NEW"), copy.failed(409)],
          // The portal's own proxy puts the code directly in `error`.
          [
            answer(400, { error: "AGENCY_PATH_INVALID", message: API_MESSAGE }),
            copy.failed(400),
          ],
          [new Error("network down"), copy.failed(0)],
        ];
        for (const [failure, text] of cases) {
          await fail(locale, action, failure);
          const alert = await screen.findByRole("alert");
          expect(alert.textContent).not.toContain(API_MESSAGE);
          expect(alert.textContent).toBe(text);
          cleanup();
        }
        expect(assign).not.toHaveBeenCalled();
      },
    );

    it.each(["preview", "create", "refresh", "download"] as const)(
      "%s returns an ended session to the login page and back to exports",
      async (action) => {
        await fail("zh", action, apiError(401, "AUTHENTICATION_REQUIRED"));
        await vi.waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
        const target = new URL(assign.mock.calls[0]![0], "http://localhost");
        expect(target.pathname).toBe("/login");
        expect([...target.searchParams]).toEqual([
          ["redirect_uri", "/trip-records/exports"],
        ]);
        expect(screen.queryByRole("alert")).toBeNull();
      },
    );

    it.each(["preview", "create", "refresh", "download"] as const)(
      "%s: a 401 for conditions that have since changed does not navigate",
      async (action) => {
        let settle!: (response: Response) => void;
        const late = new Promise<Response>((resolve) => {
          settle = resolve;
        });
        await fail("zh", action, late as unknown as Response);
        fireEvent.change(screen.getByLabelText(COPY.zh.month), {
          target: { value: "2026-10" },
        });
        await React.act(async () => {
          settle(apiError(401, "AUTHENTICATION_REQUIRED"));
        });
        expect(assign).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert")).toBeNull();
      },
    );
  });
});
