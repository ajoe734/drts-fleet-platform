import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { Children, isValidElement, type ReactNode } from "react";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCanvasTheme } from "../../../../packages/ui-web/src/canvas-tokens";
import { normalizeServerRuntimeEnv } from "../../../../packages/ui-web/src/environment-badge/environment-resolver";
import { t } from "../../lib/translations";

// Follow the existing fleet-password-public-entry server-component harness:
// compile the real TSX with React's automatic runtime (the app's Vite config
// preserves JSX). Mock only framework/API boundaries and leaf UI components.
const appRoot = resolve(import.meta.dirname, "../..");
const requireExternal = createRequire(resolve(appRoot, "package.json"));
const CanvasBanner = () => null;
const CanvasEmptyState = () => null;
const FleetPortalShell = () => null;
const DataSourceNotice = () => null;
const client = {
  get: vi.fn(),
  getList: vi.fn(),
  listFleetPortalDrivers: vi.fn(),
  listFleetPortalSupplySubmissions: vi.fn(),
  listFleetPortalStatements: vi.fn(),
  getFleetPortalQualityMetrics: vi.fn(),
};

function createLoader() {
  const cache = new Map<string, unknown>();
  const mocks: Record<string, unknown> = {
    "server-only": {},
    "next/headers": {
      headers: async () =>
        new Headers({ "x-drts-fleet-pathname": "/dashboard" }),
      cookies: async () => ({ get: () => undefined }),
    },
    "next/navigation": {
      notFound: () => {
        throw new Error("NEXT_NOT_FOUND");
      },
    },
    "@drts/ui-web": {
      normalizeServerRuntimeEnv,
      buildCanvasTheme,
      CanvasBanner,
      CanvasEmptyState,
    },
    "@/components/fleet-portal-shell": { FleetPortalShell },
    "@/components/portal-tables": { CasesTable: () => null },
    "@/components/fleet-statement-actions": {
      StatementDecisionNote: () => null,
    },
    "@/lib/i18n": { LanguageProvider: () => null },
    "@/lib/runtime-config": { RuntimeConfigScript: () => null },
    "@/lib/fleet-portal-ui": { DataSourceNotice },
    "./case-reply-composer": { CaseReplyComposer: () => null },
    "../case-response-action": { CaseResponseAction: () => null },
    "../case-export-action": { CaseExportAction: () => null },
    "./api-client.server": {
      getServerFleetPartnerClient: async () => ({
        client,
        fleetPartnerId: "fleet-unit-test",
      }),
    },
  };
  function load<T>(target: string): T {
    const file = [target, `${target}.ts`, `${target}.tsx`].find((path) =>
      existsSync(path),
    );
    if (!file) throw new Error(`Missing test module: ${target}`);
    if (cache.has(file)) return cache.get(file) as T;
    // Optional historical source read for the exact same regression against a
    // git ref, without resetting the active tree or copying the repository.
    const ref = process.env.FLEET_REGRESSION_SOURCE_REF;
    const source = ref
      ? execFileSync(
          "git",
          [
            "show",
            `${ref}:apps/fleet-partner-portal-web/${file.slice(appRoot.length + 1)}`,
          ],
          { cwd: appRoot, encoding: "utf8" },
        )
      : readFileSync(file, "utf8");
    const output = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const mod = { exports: {} };
    cache.set(file, mod.exports);
    const localRequire = (id: string): unknown => {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id.endsWith(".css")) return {};
      if (id.startsWith("@/")) return load(resolve(appRoot, id.slice(2)));
      if (id.startsWith(".")) return load(resolve(dirname(file), id));
      return requireExternal(id);
    };
    new Function("require", "module", "exports", output)(
      localRequire,
      mod,
      mod.exports,
    );
    cache.set(file, mod.exports);
    return mod.exports as T;
  }
  return load;
}
const load = createLoader();
const RootLayout = load<typeof import("../../app/layout")>(
  resolve(appRoot, "app/layout.tsx"),
).default;
const FleetQualityPage = load<typeof import("../../app/quality/page")>(
  resolve(appRoot, "app/quality/page.tsx"),
).default;
const FleetCasesPage = load<typeof import("../../app/cases/page")>(
  resolve(appRoot, "app/cases/page.tsx"),
).default;
const FleetCaseDetailPage = load<
  typeof import("../../app/cases/[caseId]/page")
>(resolve(appRoot, "app/cases/[caseId]/page.tsx")).default;
const StatementDetailPage = load<
  typeof import("../../app/statements/[id]/page")
>(resolve(appRoot, "app/statements/[id]/page.tsx")).default;

function elements(
  node: ReactNode,
): React.ReactElement<Record<string, unknown>>[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<Record<string, unknown>>(child)) return [];
    return [child, ...elements(child.props.children as ReactNode)];
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("DRTS_HOST_PARTNER_ID", "");
  client.listFleetPortalDrivers.mockResolvedValue([]);
  client.listFleetPortalSupplySubmissions.mockResolvedValue([]);
  client.getList.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllEnvs());

describe("RootLayout document demo navigation", () => {
  it.each([
    [undefined, "true", false],
    ["", "true", false],
    ["unknown", "true", false],
    ["invalid-tier", "true", false],
    ["production", "true", false],
    [" PROD ", "true", false],
    ["development", undefined, false],
    ["staging", undefined, false],
    ["preview", "false", false],
    ["test", "TRUE", false],
    ["development", "true", true],
    ["staging", "true", true],
    ["preview", "true", true],
    ["test", "true", true],
  ])(
    "DRTS_ENV=%s, FLEET_DOCUMENT_DEMO_ENABLED=%s => visible=%s",
    async (env, flag, visible) => {
      vi.stubEnv("DRTS_ENV", env);
      vi.stubEnv("FLEET_DOCUMENT_DEMO_ENABLED", flag);
      const tree = await RootLayout({ children: null });
      const shell = elements(tree).find(
        (element) => element.type === FleetPortalShell,
      );
      expect(shell).toBeDefined();
      const nav = shell!.props.fleetNav as { href?: string; key?: string }[];
      expect(nav.some((item) => item.href === "/demo")).toBe(visible);
      expect(nav.some((item) => item.key === "documents")).toBe(true);
    },
  );
});

describe("Empty-message API errors reach the real page error branches", () => {
  beforeEach(() => {
    for (const method of Object.values(client))
      method.mockRejectedValue(new Error(""));
  });

  it.each([
    ["quality", () => FleetQualityPage()],
    ["cases", () => FleetCasesPage({})],
    [
      "statement detail",
      () =>
        StatementDetailPage({ params: Promise.resolve({ id: "fst_2026_04" }) }),
    ],
  ] as const)(
    "%s shows READ_FAILED, without a fixture notice or false 404",
    async (_name, page) => {
      const tree = elements(await page());
      expect(
        tree.some(
          (element) =>
            element.type === CanvasBanner &&
            element.props.tone === "danger" &&
            element.props.body === "READ_FAILED",
        ),
      ).toBe(true);
      expect(tree.some((element) => element.type === DataSourceNotice)).toBe(
        false,
      );
    },
  );

  it("case detail shows the unavailable state instead of a false 404", async () => {
    const tree = elements(
      await FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "case-real-missing-999" }),
      }),
    );
    expect(
      tree.some(
        (element) =>
          element.type === CanvasEmptyState &&
          element.props.title === t("cases.detailUnavailable", "zh"),
      ),
    ).toBe(true);
    expect(tree.some((element) => element.type === DataSourceNotice)).toBe(
      false,
    );
  });

  it("preserves the statement 404 for a successful empty scoped read", async () => {
    client.listFleetPortalStatements.mockResolvedValue([]);
    await expect(
      StatementDetailPage({
        params: Promise.resolve({ id: "other-fleet-or-missing" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("preserves the case 404 for a successful missing-case read", async () => {
    client.get.mockResolvedValue({ caseDetail: null, attachments: [] });
    client.getList.mockResolvedValue([]);
    await expect(
      FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "missing-case" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
