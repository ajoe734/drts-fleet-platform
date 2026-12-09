import { describe, expect, it } from "vitest";
import type { TenantIntegrationReadinessItem } from "@drts/contracts";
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
 * parse error. `app/webhooks/page.tsx` could not be given the same
 * treatment: its `write_scopes` entry is the single file path, not a
 * directory glob, so a sibling non-JSX helper module is out of scope
 * there.)
 *
 * A prior revision of this file tried a different route: marking
 * `getWebhookReadiness`/`getReadinessDetailCopy` etc. as named exports of
 * `app/webhooks/page.tsx` and loading them here via `ts.transpileModule` +
 * a mocked `require` (the technique `tenant-users-management-actions.test.ts`
 * uses for other app pages). That broke `next build`: Next's App Router
 * generates a type check on every `page.tsx` requiring
 * `typeof import(file)` to contain only an allow-listed key set (`default`,
 * `metadata`, `generateMetadata`, `dynamic`, …) — any other named export
 * fails with "does not satisfy the constraint '{ [x: string]: never }'".
 * Confirmed by `pnpm --filter @drts/tenant-console-web build` locally and
 * by the hosted "build" check failing on PR #3725 @ 7599ddc9d. Since a
 * page.tsx file cannot have additional named exports under any syntax and
 * no sibling helper file is in scope for app/webhooks (see above), real
 * function-call test coverage for that file's readiness fallback copy is
 * not achievable within this task's write_scopes; reverted the exports.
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
