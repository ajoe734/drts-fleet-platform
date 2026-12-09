import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as apiClientPkg from "@drts/api-client";
import type { TenantIntegrationReadinessItem } from "@drts/contracts";
import * as uiWebPkg from "@drts/ui-web";
import {
  buildDisplayItems,
  getStateVariant,
} from "@/app/integration-governance/readiness-display";

/**
 * Q-TEN10: `/integration-governance` renders readiness state computed by
 * `buildDisplayItems`/`getStateVariant` from the
 * `GET /api/tenant/integration-governance/readiness` payload. These tests
 * call the real functions (extracted to this `.ts` module specifically so
 * they can be imported from vitest; `page.tsx` contains JSX and this app's
 * vitest project has no JSX/TSX transform configured — tsconfig sets
 * `jsx: "preserve"` and vitest.config.ts has no React plugin, so importing
 * any `.tsx` file, even for a non-JSX named export, fails with an esbuild
 * parse error). `app/webhooks/page.tsx` cannot be given the same
 * treatment: its `write_scopes` entry is the single file path, not a
 * directory glob, so a sibling non-JSX helper module is out of scope
 * there. It is instead covered further below by transpiling its source
 * with `ts.transpileModule` and evaluating it against a mocked `require`,
 * the same technique `tenant-users-management-actions.test.ts` uses for
 * other app pages.
 */

function buildItem(
  subSystem: TenantIntegrationReadinessItem["subSystem"],
  status: TenantIntegrationReadinessItem["status"],
): TenantIntegrationReadinessItem {
  return { subSystem, status };
}

const SEVEN_SUBSYSTEMS: TenantIntegrationReadinessItem["subSystem"][] = [
  "api_keys",
  "webhooks",
  "notifications",
  "sla",
  "reports",
  "modules",
  "partner_entries",
];

describe("buildDisplayItems", () => {
  it("passes through all 7 real items untouched when the route returns the full subsystem set", () => {
    const items = SEVEN_SUBSYSTEMS.map((subSystem) => buildItem(subSystem, "ready"));

    const display = buildDisplayItems(items, "en");

    expect(display).toHaveLength(7);
    expect(display.every((item) => item.status === "ready")).toBe(true);
    expect(display.every((item) => item.detail === undefined)).toBe(true);
  });

  it("documents the current gap: a 5-item payload (missing reports/modules) synthesizes 2 blocked payload-missing items", () => {
    const items = (
      ["api_keys", "webhooks", "notifications", "sla", "partner_entries"] as const
    ).map((subSystem) => buildItem(subSystem, "ready"));

    const display = buildDisplayItems(items, "en");

    expect(display).toHaveLength(7);
    const reports = display.find((item) => item.subSystem === "reports");
    const modules = display.find((item) => item.subSystem === "modules");
    expect(reports).toMatchObject({
      status: "blocked",
      detail:
        "The aggregated payload did not return this subsystem. Verify upstream readiness evidence.",
    });
    expect(modules).toMatchObject({
      status: "blocked",
      detail:
        "The aggregated payload did not return this subsystem. Verify upstream readiness evidence.",
    });
  });

  it("synthesizes not_provisioned (not blocked) for partner_entries specifically, since that subsystem declares emptyReason: not_provisioned", () => {
    const items = SEVEN_SUBSYSTEMS.filter((s) => s !== "partner_entries").map(
      (subSystem) => buildItem(subSystem, "ready"),
    );

    const display = buildDisplayItems(items, "en");

    expect(display.find((item) => item.subSystem === "partner_entries")).toMatchObject({
      status: "not_provisioned",
    });
  });
});

describe("getStateVariant", () => {
  it("reports Fully ready only when every real subsystem item is ready", () => {
    const allReady = SEVEN_SUBSYSTEMS.map((subSystem) => buildItem(subSystem, "ready"));
    expect(getStateVariant(allReady, "en")).toMatchObject({ label: "Fully ready" });
  });

  it("reports First-time setup when every item is not_provisioned", () => {
    const allNotProvisioned = SEVEN_SUBSYSTEMS.map((subSystem) =>
      buildItem(subSystem, "not_provisioned"),
    );
    expect(getStateVariant(allNotProvisioned, "en")).toMatchObject({
      label: "First-time setup",
    });
  });

  it("reports Partially ready for a mixed set, which is what the current 5-item route gap produces", () => {
    const items = (
      ["api_keys", "webhooks", "notifications", "sla", "partner_entries"] as const
    ).map((subSystem) => buildItem(subSystem, "ready"));
    const display = buildDisplayItems(items, "en");

    expect(getStateVariant(display, "en")).toMatchObject({ label: "Partially ready" });
  });
});

/**
 * `app/webhooks/page.tsx` has JSX, so this app's vitest project (tsconfig
 * `jsx: "preserve"`, no React vite plugin) cannot import it directly via a
 * static `import` statement. Loading it the same way
 * `tenant-users-management-actions.test.ts` loads other app pages --
 * transpiling the source text with `ts.transpileModule` and evaluating it
 * against a mocked `require` -- lets this test call the real exported
 * `getWebhookReadiness`/`getReadinessDetailCopy` functions instead of
 * reimplementing or mocking the logic under test.
 */
function loadWebhooksPageModule(): {
  getWebhookReadiness: typeof import("@/app/webhooks/page").getWebhookReadiness;
  getReadinessDetailCopy: typeof import("@/app/webhooks/page").getReadinessDetailCopy;
} {
  const APP_ROOT = resolve(__dirname, "../..");
  const realRequire = createRequire(resolve(APP_ROOT, "package.json"));

  const mocks: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": apiClientPkg,
    "@drts/ui-web": uiWebPkg,
    "next/link": () => null,
    "next/navigation": {
      redirect: (url: string) => {
        throw new Error(`NEXT_REDIRECT:${url}`);
      },
    },
    "next/dist/client/components/redirect-error": {
      isRedirectError: () => false,
    },
    "next/cache": { revalidatePath: () => {} },
    "next/headers": { cookies: async () => ({ get: () => undefined }) },
    "@/lib/api-client": { getTenantClient: async () => ({}) },
    "@/lib/server-locale": { getServerLocale: async () => "en" },
    "./secret-reveal-card": { SecretRevealCard: () => null },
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

    const mod = { exports: {} as Record<string, unknown> };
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
      if (id.endsWith(".css")) return {};
      if (id.startsWith("@/")) return load(resolve(APP_ROOT, id.slice(2)));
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

  return load(resolve(APP_ROOT, "app/webhooks/page"));
}

describe("webhooks page readiness fallback copy", () => {
  const { getWebhookReadiness, getReadinessDetailCopy } =
    loadWebhooksPageModule();

  function summaryWith(
    item: Partial<TenantIntegrationReadinessItem> & {
      subSystem: TenantIntegrationReadinessItem["subSystem"];
    },
  ) {
    return {
      tenantId: "test-tenant",
      computedAt: "2026-12-09T00:00:00.000Z",
      items: [
        { status: "ready", ...item } as TenantIntegrationReadinessItem,
      ],
    };
  }

  it("shows the item's detail when present", () => {
    const readiness = getWebhookReadiness(
      summaryWith({ subSystem: "webhooks", status: "partial", detail: "1 of 2 endpoints active" }),
    );
    expect(getReadinessDetailCopy(readiness, "en")).toBe(
      "1 of 2 endpoints active",
    );
  });

  it("falls back to the no-detail copy (not the unavailable copy) when the webhooks item is present without a detail string -- this is the Round 3 regression: the old code used `webhookReadiness?.detail ?? unavailable`, which could not distinguish a present-but-detail-less item from a wholly missing readiness summary", () => {
    const readiness = getWebhookReadiness(
      summaryWith({ subSystem: "webhooks", status: "ready" }),
    );
    expect(readiness).not.toBeNull();
    expect(getReadinessDetailCopy(readiness, "en")).toBe(
      "No additional detail reported for this subsystem.",
    );
  });

  it("falls back to the unavailable copy only when the webhooks item is absent from the summary", () => {
    const readiness = getWebhookReadiness(summaryWith({ subSystem: "sla" }));
    expect(readiness).toBeNull();
    expect(getReadinessDetailCopy(readiness, "en")).toBe(
      "Integration readiness summary is not currently available.",
    );
  });

  it("falls back to the unavailable copy when there is no readiness summary at all", () => {
    expect(getReadinessDetailCopy(getWebhookReadiness(null), "en")).toBe(
      "Integration readiness summary is not currently available.",
    );
  });
});
