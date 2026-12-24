import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as contracts from "../../../packages/contracts/src/index";
import * as sdk from "../../../packages/api-client/src/index";
import * as controlPlaneAuth from "../../../packages/control-plane-auth/src/index";
import * as canvas from "../../../packages/ui-web/src/index";
import * as canvasClient from "../../../packages/ui-web/src/client";
import * as canvasTokens from "../../../packages/ui-web/src/canvas-tokens";
import * as tokens from "../../../packages/ui-tokens/src/index";
import { toApiListData } from "../../../apps/api/src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { IdentityController } from "../../../apps/api/src/modules/identity/identity.controller";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { t } from "../../../apps/ops-console-web/lib/translations";
import { apiWireResponse } from "../pax-web-shell-20261009/api-wire-fixtures";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";
import { createFixture, stubAuthEnvironment } from "./fixture";

beforeEach(stubAuthEnvironment);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Renders the real page; only upstream HTTP and Next request ports are fake. */
async function renderGovernanceBoard(identity: BootstrapRequestIdentity) {
  vi.stubEnv("DRTS_API_URL", "https://ops-job-role.example.test");
  vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/api/identity/context")
        return Response.json(
          deepToSnakeCase(
            IdentityController.prototype.getContext.call(null, identity),
          ),
        );
      if (pathname === "/api/health")
        return Response.json({ service: "api", status: "healthy" });
      return apiWireResponse(toApiListData([]));
    }),
  );
  const modules: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/contracts": contracts,
    "@drts/api-client": sdk,
    "@drts/control-plane-auth": controlPlaneAuth,
    "@drts/ui-web": canvas,
    "@drts/ui-web/client": canvasClient,
    "@drts/ui-web/canvas-tokens": canvasTokens,
    "@drts/ui-tokens": tokens,
    "next/navigation": {
      useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
      usePathname: () => "/dispatch",
      useSearchParams: () => new URLSearchParams(),
    },
    "next/headers": {
      headers: async () => new Headers(),
      cookies: async () => ({ get: () => ({ value: "en" }) }),
    },
  };
  const appRoot = resolve("apps/ops-console-web");
  const load = createUiModuleLoader(appRoot, modules);
  modules["@/components/ops-assistant"] = load(
    resolve(appRoot, "components/ops-assistant/index.ts"),
  );
  const { default: Page } = load<{
    default: (props: {
      searchParams: Promise<Record<string, string>>;
    }) => Promise<React.ReactNode>;
  }>(resolve(appRoot, "app/dispatch/page.tsx"));
  return renderToStaticMarkup(
    await Page({ searchParams: Promise.resolve({ board: "governance" }) }),
  );
}

it("opens the dispatch governance board only to dispatcher and manager identities", async () => {
  const f = await createFixture();
  const denied = t("dispatch.empty.permissionDenied.title", "en");
  const empty = t("dispatch.empty.noData.title", "en");
  for (const [role, allowed] of [
    [null, false],
    ["ops_dispatcher", true],
    ["ops_manager", true],
    ["ops_compliance", false],
  ] as const) {
    if (role) await f.update({ opsJobRoles: { assign: [role] } });
    for (const { token } of [await f.proxySession(), await f.iapSession()]) {
      const html = await renderGovernanceBoard(await f.sessionIdentity(token));
      expect(html.includes(denied), `${role} denied`).toBe(!allowed);
      expect(html.includes(empty), `${role} open`).toBe(allowed);
    }
    if (role) await f.update({ opsJobRoles: { remove: [role] } });
  }
}, 60_000);
