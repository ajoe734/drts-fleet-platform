// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { act, cleanup, render } from "@testing-library/react";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as apiClientPkg from "@drts/api-client";
import * as contractsPkg from "@drts/contracts";
import * as tenantAuthConstants from "../../../../packages/tenant-auth/src/constants";
import * as tenantAuthSession from "../../../../packages/tenant-auth/src/session";
import * as tenantAuthVerifiedSession from "../../../../packages/tenant-auth/src/verified-tenant-session.server";
import * as uiWebPkg from "@drts/ui-web";
import { TENANT_SESSION_COOKIE_NAME } from "../../../../apps/tenant-console-web/lib/auth/constants";

const APP_ROOT = resolve("apps/tenant-console-web");
const NOTICES_PATH =
  "/control-plane-proxy/tenant/notifications/platform-notices";

const state = { token: null as string | null, verifyCalls: 0 };

function createLoader() {
  const realRequire = createRequire(resolve(APP_ROOT, "package.json"));
  const mocks: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": apiClientPkg,
    "@drts/contracts": contractsPkg,
    "@drts/ui-web": uiWebPkg,
    "@drts/tenant-auth/constants": tenantAuthConstants,
    "@drts/tenant-auth/session": tenantAuthSession,
    "@drts/tenant-auth/verified-tenant-session.server": {
      ...tenantAuthVerifiedSession,
      verifyTenantSession: async (...args: unknown[]) => {
        state.verifyCalls += 1;
        return (
          tenantAuthVerifiedSession.verifyTenantSession as (
            ...a: unknown[]
          ) => Promise<unknown>
        )(...args);
      },
    },
    "next/headers": {
      cookies: async () => ({
        get: (name: string) =>
          name === TENANT_SESSION_COOKIE_NAME && state.token
            ? { value: state.token }
            : undefined,
      }),
    },
    "next/navigation": {
      usePathname: () => "/login",
      useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
      redirect: vi.fn(),
    },
    "next/link": {
      __esModule: true,
      default: ({ href, children, ...rest }: Record<string, unknown>) =>
        React.createElement(
          "a",
          { href, ...rest },
          children as React.ReactNode,
        ),
    },
  };
  const cache = new Map<string, unknown>();
  function load<T>(targetPath: string): T {
    const file = [targetPath, `${targetPath}.ts`, `${targetPath}.tsx`].find(
      existsSync,
    );
    if (!file) throw new Error(`Missing module: ${targetPath}`);
    if (cache.has(file)) return cache.get(file) as T;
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

function findBanner(node: React.ReactNode): React.ReactElement | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findBanner(child);
      if (hit) return hit;
    }
    return null;
  }
  const element = node as React.ReactElement<{ children?: React.ReactNode }>;
  if (
    typeof element.type === "function" &&
    element.type.name === "PlatformNoticeBanner"
  ) {
    return element;
  }
  return findBanner(element.props?.children);
}

function stubFetch(session: "ok" | "rejected") {
  const noticeUrls: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("platform-notices")) {
      noticeUrls.push(url);
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (session === "rejected" || !auth) {
      return new Response(
        JSON.stringify({ error: "AUTHENTICATION_REQUIRED" }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    if (url.endsWith("/api/auth/session")) {
      return new Response(
        JSON.stringify({
          data: {
            active: true,
            identity: { realm: "tenant", tenant_id: "tenant-a" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return noticeUrls;
}

async function renderLayoutAndMount() {
  const load = createLoader();
  const RootLayout = load<{
    default: (props: {
      children: React.ReactNode;
    }) => Promise<React.ReactElement>;
  }>(resolve(APP_ROOT, "app/layout.tsx")).default;
  const { LanguageProvider } = load<{
    LanguageProvider: React.ComponentType<{
      defaultLocale: string;
      children: React.ReactNode;
    }>;
  }>(resolve(APP_ROOT, "lib/i18n.tsx"));
  const tree = await RootLayout({
    children: React.createElement("div", null, "page-body"),
  });
  const banner = findBanner(tree);
  const bodyKept = JSON.stringify(
    (tree as React.ReactElement<{ children?: unknown }>).props,
    (_k, v) => (typeof v === "function" ? undefined : v),
  ).includes("page-body");
  if (banner) {
    render(
      React.createElement(LanguageProvider, { defaultLocale: "en" }, banner),
    );
  }
  return { mounted: banner !== null, bodyKept };
}

describe("tenant console root layout mounts platform notices only when signed in", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("DRTS_ENV", "development");
    state.token = null;
    state.verifyCalls = 0;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("makes zero notice requests for 60s without a session cookie", async () => {
    const noticeUrls = stubFetch("ok");
    const { mounted, bodyKept } = await renderLayoutAndMount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(noticeUrls).toHaveLength(0);
    expect(mounted).toBe(false);
    expect(bodyKept).toBe(true);
  });

  it("makes zero notice requests when session verification fails, page still renders", async () => {
    state.token = "stale-token";
    const noticeUrls = stubFetch("rejected");
    const { mounted, bodyKept } = await renderLayoutAndMount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(noticeUrls).toHaveLength(0);
    expect(mounted).toBe(false);
    expect(bodyKept).toBe(true);
  });

  it("reads notices once immediately and again after 30s when signed in, verifying the session once", async () => {
    state.token = "good-token";
    const noticeUrls = stubFetch("ok");
    const { mounted, bodyKept } = await renderLayoutAndMount();
    expect(state.verifyCalls).toBe(1);
    expect(mounted).toBe(true);
    expect(bodyKept).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(noticeUrls).toHaveLength(1);
    expect(noticeUrls[0]).toContain(NOTICES_PATH);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(noticeUrls).toHaveLength(2);
  });
});
