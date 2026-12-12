// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import * as React from "react";
import { isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FleetCaseTimelineEvent } from "../../lib/fleet-portal-data.server";
import { translations, t } from "../../lib/translations";

// Base SHA the FLEET-PORTAL-CASES-ENGLISH-20261209 gap inventory was taken
// against (docs/.../gap-inventory-20261209/inventory.md): cases/errors,
// cases/access-states, components/host/host-access-state.tsx never called
// t(); app/cases/[caseId]/page.tsx had several literal zh-only strings
// (breadcrumb, scope banner, summary/timeline card titles, linked entities).
const BASE_SHA = "f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5";

// CI checks out this repo with actions/checkout@v4's default depth (1 commit),
// so BASE_SHA's history is not fetched there and `git show <BASE_SHA>:...`
// below would fail the whole suite rather than exercise the regression. Gate
// on the commit actually being present so the default run only depends on
// the current production components; re-run with full history (e.g. a local
// clone or `git fetch --unshallow`) to re-exercise the historical proof.
function hasCommit(sha: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd: appRoot,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

// Follows the existing fleet-portal-no-fixture-fallback-pages.test.ts
// server-component harness: compile the real TSX with React's automatic
// runtime and mock only framework/API boundaries and leaf UI components, so
// assertions exercise the real page/component functions and the real t().
const appRoot = resolve(import.meta.dirname, "../..");
const requireExternal = createRequire(resolve(appRoot, "package.json"));
const hasBaseShaHistory = hasCommit(BASE_SHA);

// Candidate b2a3ded9e1db (the HEAD this round's Codex reopen reviewed) still
// had two gaps: case-reply-composer's catch-block treated every transport
// rejection as if it were a pre-localized Error (showing the raw
// "Failed to fetch" text instead of the bilingual network-error message),
// and the case detail page's type/category/severity/status summary+header
// values rendered the API's wire codes verbatim instead of going through
// formatFleetCodeLabel/t() like the case list already does.
const PRIOR_CANDIDATE_SHA = "b2a3ded9e1dba474b51ebebe4b144fba1270f1ce";
const hasPriorCandidateHistory = hasCommit(PRIOR_CANDIDATE_SHA);

let localeCookieValue: string | undefined;

function createLoader(overrides: Record<string, unknown> = {}) {
  const cache = new Map<string, unknown>();
  const Passthrough = () => null;
  const Link = (props: any) => props.children ?? null;
  const mocks: Record<string, unknown> = {
    "server-only": {},
    "next/headers": {
      headers: async () => new Headers(),
      cookies: async () => ({
        get: (name: string) =>
          name === "drts-locale-v2" && localeCookieValue
            ? { value: localeCookieValue }
            : undefined,
      }),
    },
    "next/navigation": {
      notFound: () => {
        throw new Error("NEXT_NOT_FOUND");
      },
    },
    "next/link": Link,
    "@drts/ui-web": {
      CanvasCard: Passthrough,
      CanvasPageHeader: Passthrough,
      CanvasIcon: Passthrough,
      CanvasEmptyState: Passthrough,
      CanvasBtn: Passthrough,
      CanvasBanner: Passthrough,
      CanvasDL: Passthrough,
      CanvasPill: ({ children }: { children: React.ReactNode }) => children,
    },
    "@/lib/fleet-portal-theme": { buildFleetTheme: () => ({} as any) },
    // Not stubbed: app/cases/[caseId]/page.tsx's case/category/severity/
    // status labels go through the real formatFleetCodeLabel + dictionary
    // lookup here (CanvasBanner/CanvasPill underneath it are already
    // Passthrough above), so the regression below exercises the real
    // lookup rather than a mocked constant.
    "@/lib/fleet-portal-data.server": {
      loadCaseDetail: () => loadCaseDetailMock(),
    },
    "./case-reply-composer": { CaseReplyComposer: Passthrough },
    "../case-response-action": { CaseResponseAction: Passthrough },
    "../case-export-action": { CaseExportAction: Passthrough },
    ...overrides,
  };
  function load<T>(target: string): T {
    const file = [target, `${target}.ts`, `${target}.tsx`].find((path) =>
      existsSync(path),
    );
    if (!file) throw new Error(`Missing test module: ${target}`);
    if (cache.has(file)) return cache.get(file) as T;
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

let caseDetailFixture: {
  caseDetail: Record<string, unknown> | null;
  timeline: FleetCaseTimelineEvent[];
  attachments: unknown[];
  source: "live" | "fallback";
  error: string | null;
};
let caseDetailThrows: Error | null = null;

async function loadCaseDetailMock() {
  if (caseDetailThrows) throw caseDetailThrows;
  return caseDetailFixture;
}

function liveCase(overrides: Record<string, unknown> = {}) {
  return {
    id: "case-2026-0042",
    caseNo: "CASE-0042",
    type: "complaint",
    cat: "service",
    desc: "late pickup",
    driver: "王小明",
    driverId: "drv_001",
    severity: "medium",
    responsibility: "fleet",
    fleetPartnerId: "fleet-unit-test",
    status: "open",
    slaDueAt: "2026-12-10T00:00:00Z",
    slaBreachedAt: null,
    slaBreach: false,
    slaTone: "success",
    slaLabel: "on_track",
    reopenCount: 2,
    relatedOrder: "ORD-9001",
    relatedCall: null,
    assignee: "ops_alice",
    openedAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    actionDescriptor: { action: "respond", enabled: true },
    ...overrides,
  };
}

// The canvas design-system components render most of their copy through
// named props (title/subtitle/body/items/action/...), not JSX children —
// e.g. CanvasDL's `items={[{ k, v }]}` — so this walks every own value of
// elements, arrays and plain objects rather than special-casing prop names.
function textOf(node: unknown, seen: Set<unknown> = new Set()): string {
  if (
    node === null ||
    node === undefined ||
    typeof node === "boolean" ||
    typeof node === "function"
  ) {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (typeof node !== "object") return "";
  if (seen.has(node)) return "";
  seen.add(node);
  if (Array.isArray(node)) {
    return node.map((child) => textOf(child, seen)).join("");
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    const { type, props } = node;
    // Mocked leaf components (Passthrough) are never invoked — their copy
    // lives entirely in props. Real local helpers like TimelineList are
    // plain sync functions; invoke them to see what they actually render.
    let rendered: unknown = null;
    if (typeof type === "function") {
      try {
        rendered = (type as (p: unknown) => unknown)(props);
      } catch {
        rendered = null;
      }
    }
    return textOf(props, seen) + textOf(rendered, seen);
  }
  return Object.values(node as Record<string, unknown>)
    .map((value) => textOf(value, seen))
    .join("");
}

function findElement(
  node: React.ReactNode,
  matches: (props: Record<string, unknown>) => boolean,
): React.ReactElement<Record<string, unknown>> | undefined {
  for (const child of React.Children.toArray(node)) {
    if (!isValidElement<Record<string, unknown>>(child)) continue;
    if (matches(child.props)) return child;
    const match = findElement(child.props.children as React.ReactNode, matches);
    if (match) return match;
  }
}

const load = createLoader();

const FleetCaseErrorsPage = load<typeof import("../../app/cases/errors/page")>(
  resolve(appRoot, "app/cases/errors/page.tsx"),
).default;
const FleetCaseAccessStatesPage = load<
  typeof import("../../app/cases/access-states/page")
>(resolve(appRoot, "app/cases/access-states/page.tsx")).default;
const FleetCaseDetailPage = load<
  typeof import("../../app/cases/[caseId]/page")
>(resolve(appRoot, "app/cases/[caseId]/page.tsx")).default;
const { HostAccessStateCard } = load<
  typeof import("../../components/host/host-access-state")
>(resolve(appRoot, "components/host/host-access-state.tsx"));

beforeEach(() => {
  localeCookieValue = undefined;
  caseDetailThrows = null;
  caseDetailFixture = {
    caseDetail: liveCase(),
    timeline: [
      {
        entryId: "evt-1",
        caseId: "case-2026-0042",
        at: "2026-12-01T01:00:00Z",
        tone: "accent",
        t: "opened",
        actor: "ops_alice",
        actorRealm: "ops",
        body: "case opened",
      },
    ],
    attachments: [],
    source: "live",
    error: null,
  };
});

describe("fleet cases i18n dictionary", () => {
  it("keeps English and zh-TW translation keys in lockstep", () => {
    const englishKeys = Object.keys(translations.en).sort();
    const zhKeys = Object.keys(translations.zh).sort();
    expect(zhKeys).toEqual(englishKeys);
  });

  it.each(["en", "zh"] as const)(
    "has non-empty %s translations for every key",
    (locale) => {
      for (const [key, value] of Object.entries(translations[locale])) {
        expect(value, `${locale}.${key}`).toEqual(expect.any(String));
        expect(value.trim(), `${locale}.${key}`).not.toHaveLength(0);
      }
    },
  );
});

describe("cases/errors page switches locale via the real page + t()", () => {
  it.each(["en", "zh"] as const)(
    "%s locale renders the breadcrumb, title and one error row in that language",
    async (locale) => {
      localeCookieValue = locale;
      const tree = await FleetCaseErrorsPage();
      const text = textOf(tree);
      expect(text).toContain(t("cases.title", locale));
      expect(text).toContain(t("cases.errors.breadcrumb", locale));
      expect(text).toContain(t("cases.errors.title", locale));
      expect(text).toContain(t("cases.backToIncidentsList", locale));
      expect(text).toContain(t("cases.viewAccessStates", locale));
      expect(text).toContain(t("cases.errors.caseNotFleetScoped.when", locale));
      expect(text).toContain(t("cases.errors.caseNotFleetScoped.fix", locale));
    },
  );
});

describe("cases/access-states page switches locale via the real page + t()", () => {
  it.each(["en", "zh"] as const)(
    "%s locale renders every card title/body in that language",
    async (locale) => {
      localeCookieValue = locale;
      const tree = await FleetCaseAccessStatesPage();
      const text = textOf(tree);
      expect(text).toContain(t("cases.accessStates.breadcrumb", locale));
      expect(text).toContain(t("cases.accessStates.title", locale));
      expect(text).toContain(
        t("cases.accessStates.attachmentNoPermissionTitle", locale),
      );
      expect(text).toContain(
        t("cases.accessStates.attachmentReadFailedBody", locale),
      );
      expect(text).toContain(t("cases.accessStates.refresh", locale));
      expect(text).toContain(t("cases.viewErrorGuide", locale));
    },
  );
});

describe("host-access-state card switches locale via the real component + t()", () => {
  const listHostVehicles = vi.fn();
  const loadWithHostGateway = createLoader({
    "./host-auth.server": {
      getServerHostClient: async () => ({ client: { listHostVehicles } }),
    },
  });
  const { loadHostVehicleDetail } = loadWithHostGateway<
    typeof import("../../app/host/lib/host-data.server")
  >(resolve(appRoot, "app/host/lib/host-data.server.ts"));

  async function readHostVehicleFailure(locale: "en" | "zh") {
    localeCookieValue = locale;
    const result = await loadHostVehicleDetail("veh-unit-404");
    if (result.ok) throw new Error("Expected host vehicle lookup to fail");
    const card = await HostAccessStateCard({
      theme: {} as any,
      state: result.accessState,
      detail: result.error,
    });
    return { result, copy: textOf(card) };
  }

  it.each([
    ["en", "This vehicle could not be found, or does not belong to you."],
    ["zh", "找不到此車輛，或該車輛不屬於您名下。"],
  ] as const)(
    "%s locale shows the scoped 404 guidance for an empty owned-vehicle list",
    async (locale, guidance) => {
      listHostVehicles.mockResolvedValueOnce({
        items: [],
        pageInfo: { page: 1, pageSize: 100, totalItems: 0, totalPages: 1 },
      });

      const { result, copy } = await readHostVehicleFailure(locale);

      expect(result.accessState).toBe("vehicle_not_found");
      expect(copy).toContain("HOST_VEHICLE_NOT_FOUND (404)");
      expect(copy).toContain(guidance);
      expect(copy).not.toContain(result.error);
    },
  );

  it.each([
    ["en", "Please try again later."],
    ["zh", "請稍後重試。"],
  ] as const)(
    "%s locale shows retry guidance for host network and API failures",
    async (locale, guidance) => {
      listHostVehicles
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockRejectedValueOnce({
          code: "HTTP_503",
          statusCode: 503,
          apiMessage: "Upstream gateway unavailable",
        });

      const network = await readHostVehicleFailure(locale);
      const api = await readHostVehicleFailure(locale);

      expect(network.result.accessState).toBe("fetch_failed");
      expect(network.copy).toContain(guidance);
      expect.soft(network.copy).not.toContain("Failed to fetch");
      expect(api.result.accessState).toBe("fetch_failed");
      expect(api.copy).toContain(guidance);
      expect(api.copy).toContain("HTTP_503");
      expect(api.copy).not.toContain("Upstream gateway unavailable");
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale renders the vehicle-not-found copy in that language",
    async (locale) => {
      localeCookieValue = locale;
      const tree = await HostAccessStateCard({
        theme: {} as any,
        state: "vehicle_not_found",
      });
      const text = textOf(tree);
      expect(text).toContain(t("host.access.vehicleNotFoundCard", locale));
      expect(text).toContain(t("host.access.vehicleNotFoundTitle", locale));
      expect(text).toContain(t("host.access.vehicleNotFoundBody", locale));
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale renders the unauthorized copy in that language",
    async (locale) => {
      localeCookieValue = locale;
      const tree = await HostAccessStateCard({
        theme: {} as any,
        state: "unauthorized",
      });
      const text = textOf(tree);
      expect(text).toContain(t("host.access.unauthorizedTitle", locale));
      expect(text).toContain(t("host.access.unauthorizedBody", locale));
    },
  );
});

describe("case detail page switches locale via the real page + t()", () => {
  it.each(["en", "zh"] as const)(
    "%s locale renders breadcrumb, scope banner, summary and timeline card copy in that language",
    async (locale) => {
      localeCookieValue = locale;
      const tree = await FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "case-2026-0042" }),
      });
      const text = textOf(tree);
      expect(text).toContain(t("cases.title", locale));
      expect(text).toContain(t("cases.backToIncidentsList", locale));
      expect(text).toContain(t("cases.errorGuide", locale));
      expect(text).toContain(t("cases.accessStates", locale));
      expect(text).toContain(t("case.responsibility.pillPrefix", locale));
      expect(text).toContain(t("case.detail.scopeBannerTitle", locale));
      expect(text).toContain(t("case.detail.scopeBannerBody", locale));
      expect(text).toContain(t("case.detail.summaryCardTitle", locale));
      expect(text).toContain(t("case.detail.attributionLabel", locale));
      expect(text).toContain(t("case.detail.driverLabel", locale));
      expect(text).toContain(
        t("case.detail.reopensCount", locale, { count: 2 }),
      );
      expect(text).toContain(t("case.detail.timelineCardTitle", locale));
      expect(text).toContain(t("case.detail.timelineCardSubtitle", locale));
    },
  );

  // Gap: the summary-card field labels (OPENED, CATEGORY, ASSIGNEE · Ops,
  // etc.) and the "Linked entities" card (title, RELATED CALL SESSION,
  // DRIVER, ...) were passed as fixed English string literals to CanvasDL/
  // CanvasCard, so they rendered in English even under the zh locale (and
  // vice versa, since there was no per-locale copy at all).
  it.each(["en", "zh"] as const)(
    "%s locale renders the summary-card field labels and the linked-entities card in that language",
    async (locale) => {
      localeCookieValue = locale;
      const tree = await FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "case-2026-0042" }),
      });
      const text = textOf(tree);
      expect(text).toContain(t("case.detail.field.caseId", locale));
      expect(text).toContain(t("case.detail.field.type", locale));
      expect(text).toContain(t("case.detail.field.openedAt", locale));
      expect(text).toContain(t("case.detail.field.category", locale));
      expect(text).toContain(t("case.detail.field.severity", locale));
      expect(text).toContain(t("case.detail.field.status", locale));
      expect(text).toContain(t("case.detail.field.slaStatus", locale));
      expect(text).toContain(t("case.detail.field.slaDueAt", locale));
      expect(text).toContain(t("case.detail.field.slaBreachedAt", locale));
      expect(text).toContain(t("case.detail.field.reopens", locale));
      expect(text).toContain(t("case.detail.field.assignee", locale));
      expect(text).toContain(t("case.detail.field.relatedOrder", locale));
      expect(text).toContain(t("case.detail.field.relatedCall", locale));
      expect(text).toContain(t("case.detail.linkedEntitiesTitle", locale));
      expect(text).toContain(
        t("case.detail.field.relatedCallSession", locale),
      );
      expect(text).toContain(t("case.detail.field.fleetPartner", locale));
      const other = locale === "en" ? "zh" : "en";
      expect(text).not.toContain(t("case.detail.linkedEntitiesTitle", other));
      expect(text).not.toContain(t("case.detail.field.assignee", other));
      expect(text).not.toContain(
        t("case.detail.field.relatedCallSession", other),
      );
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale renders the not-escalated linked-entity label for a complaint case",
    async (locale) => {
      localeCookieValue = locale;
      const tree = await FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "case-2026-0042" }),
      });
      expect(textOf(tree)).toContain(t("case.detail.notEscalated", locale));
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale renders the empty-timeline card copy",
    async (locale) => {
      localeCookieValue = locale;
      caseDetailFixture.timeline = [];
      const tree = await FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "case-2026-0042" }),
      });
      const text = textOf(tree);
      expect(text).toContain(t("cases.accessStates.timelineEmptyCard", locale));
      expect(text).toContain(t("cases.accessStates.timelineEmptyBody", locale));
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale renders the timeline-read-failure card copy",
    async (locale) => {
      localeCookieValue = locale;
      caseDetailFixture.error = "timeline unavailable";
      const tree = await FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "case-2026-0042" }),
      });
      const text = textOf(tree);
      expect(text).toContain(
        t("cases.accessStates.timelineReadFailedCard", locale),
      );
      expect(text).toContain(
        t("cases.accessStates.timelineReadFailedBody", locale),
      );
      expect(text).toContain(t("cases.accessStates.refresh", locale));
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale renders the CASE_NOT_FLEET_SCOPED error state",
    async (locale) => {
      localeCookieValue = locale;
      caseDetailThrows = new Error("CASE_NOT_FLEET_SCOPED");
      const tree = await FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "case-outside-fleet" }),
      });
      const text = textOf(tree);
      expect(text).toContain(t("case.detail.notFleetScopedTitle", locale));
      expect(text).toContain(t("case.detail.notFleetScopedBody", locale));
      expect(text).toContain(t("cases.backToIncidentsList", locale));
    },
  );

  // Gap: the header pills and summary-card rows showed c.type/c.cat/
  // c.severity/status straight off the API ("complaint", "driver_conduct",
  // "high", "under_investigation") instead of the translated label the case
  // list already renders for the same codes via formatFleetCodeLabel
  // (components/portal-tables.tsx:553-634).
  it.each(["en", "zh"] as const)(
    "%s locale renders case type/category/severity/status wire codes as their translated labels in the header and summary card",
    async (locale) => {
      localeCookieValue = locale;
      caseDetailFixture.caseDetail = liveCase({
        cat: "driver_conduct",
        severity: "high",
        status: "under_investigation",
      });
      const tree = await FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "case-2026-0042" }),
      });
      const text = textOf(tree);
      expect(text).toContain(t("case.type.complaint", locale));
      expect(text).toContain(t("case.category.driver_conduct", locale));
      expect(text).toContain(t("case.severity.high", locale));
      expect(text).toContain(t("case.status.under_investigation", locale));
      const other = locale === "en" ? "zh" : "en";
      expect(text).not.toContain(t("case.category.driver_conduct", other));
      expect(text).not.toContain(t("case.severity.high", other));
      expect(text).not.toContain(t("case.status.under_investigation", other));
    },
  );

  it.each([
    {
      type: "complaint",
      cat: "late_arrival",
      severity: "normal",
      status: "new",
      en: ["Late arrival", "Normal", "New"],
      zh: ["遲到", "一般", "新建"],
    },
    {
      type: "complaint",
      cat: "settlement_dispute",
      severity: "normal",
      status: "assigned",
      en: ["Settlement dispute", "Normal", "Assigned"],
      zh: ["對帳爭議", "一般", "已指派"],
    },
    {
      type: "incident",
      cat: "vehicle_damage",
      severity: "critical",
      status: "investigating",
      en: ["Vehicle damage", "Critical", "Under investigation"],
      zh: ["車輛損壞", "嚴重", "調查中"],
    },
  ] as const)(
    "switches locale for $cat in the detail header and summary",
    async ({ en, zh, ...codes }) => {
      caseDetailFixture.caseDetail = liveCase(
        codes.type === "incident"
          ? { ...codes, slaBreach: null, slaDueAt: null }
          : codes,
      );
      for (const [locale, [category, severity, status]] of [
        ["en", en],
        ["zh", zh],
      ] as const) {
        localeCookieValue = locale;
        const tree = await FleetCaseDetailPage({
          params: Promise.resolve({ caseId: "case-2026-0042" }),
        });
        const header = findElement(
          tree,
          ({ subtitle }) =>
            typeof subtitle === "string" && subtitle.endsWith(" · late pickup"),
        );
        const categoryField = t("case.detail.field.category", locale);
        type SummaryItem = { k: string; v: React.ReactNode };
        const summary = findElement(
          tree,
          ({ items }) =>
            Array.isArray(items) &&
            items.some((item: SummaryItem) => item.k === categoryField),
        );
        expect
          .soft(header?.props.subtitle, locale)
          .toBe(`${category} · late pickup`);
        expect.soft(textOf(header?.props.title), locale).toContain(severity);
        const items = summary?.props.items as SummaryItem[] | undefined;
        const values = ["category", "severity", "status"].map((field) => {
          const label = t(`case.detail.field.${field}`, locale);
          const value = items?.find(({ k }) => k === label)?.v;
          return textOf(
            isValidElement<{ children?: React.ReactNode }>(value)
              ? value.props.children
              : value,
          );
        });
        expect.soft(values, locale).toEqual([category, severity, status]);
      }
    },
  );

  it.each([
    ["en", false, "On track", "on track", "success", "Fleet"],
    ["zh", true, "已逾時", "SLA breached", "danger", "車行"],
  ] as const)(
    "%s locale renders the API SLA state and responsibility in the detail header",
    async (locale, slaBreach, slaText, slaLabel, slaTone, responsibility) => {
      localeCookieValue = locale;
      const slaBreachedAt = slaBreach ? "2026-12-11T00:00:00Z" : null;
      caseDetailFixture.caseDetail = liveCase({
        slaBreach,
        slaBreachedAt,
        slaLabel,
        slaTone,
      });
      const tree = await FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "case-2026-0042" }),
      });
      const header = React.Children.toArray(tree.props.children).find(
        (node) =>
          isValidElement<{ subtitle?: string }>(node) &&
          node.props.subtitle?.includes("late pickup"),
      );
      if (!isValidElement<{ title: React.ReactNode }>(header)) {
        throw new Error("Case detail header is missing");
      }
      const title = textOf(header.props.title);
      expect(title).toContain(slaText);
      expect(title).toContain(
        `${t("case.responsibility.pillPrefix", locale)} ${responsibility}`,
      );
    },
  );

  it.each([
    {
      type: "complaint",
      cat: "settlement_dispute",
      severity: "normal",
      status: "assigned",
      entries: [
        {
          title: "對帳爭議已建立",
          en: "Settlement dispute created",
          zh: "對帳爭議已建立",
          body: "March statement disputed",
          actorRealm: "ops",
        },
        {
          title: "車行回覆",
          en: "Fleet reply",
          zh: "車行回覆",
          body: "Customer contacted",
          actorRealm: "tenant",
        },
        {
          title: "評論",
          en: "Comment",
          zh: "評論",
          body: "[車行回覆 · fleet-unit-test] Ops quoted the reply (附件: evidence.pdf)",
          actorRealm: "ops",
        },
        {
          title: "opened",
          en: "opened",
          zh: "opened",
          body: "Case opened",
          actorRealm: "system",
        },
      ],
    },
    {
      type: "incident",
      cat: "vehicle_damage",
      severity: "critical",
      status: "investigating",
      entries: [
        {
          title: "incident_created",
          en: "Incident created",
          zh: "事故已建立",
          body: "Damage reported",
          actorRealm: "unknown",
        },
        {
          title: "incident_created",
          en: "Incident created",
          zh: "事故已建立",
          body: "Correlated from driver SOS event SOS-unknown.",
          actorRealm: "unknown",
        },
        {
          title: "legacy_action",
          en: "legacy_action",
          zh: "legacy_action",
          body: "Correlated from driver SOS event SOS-20261029000000-ABC123.",
          actorRealm: "unknown",
        },
        {
          title: "legacy_action",
          en: "legacy_action",
          zh: "legacy_action",
          body: "Status changed to investigating.",
          actorRealm: "unknown",
        },
        {
          title: "status_changed",
          en: "Status changed",
          zh: "狀態已更新",
          body: "Status changed to archived.",
          actorRealm: "unknown",
        },
        {
          title: "complaint_linked",
          en: "Complaint linked",
          zh: "已關聯申訴",
          body: "Linked to complaint case C-20261210-000001.",
          bodyZh: "已關聯申訴案件 C-20261210-000001。",
          actorRealm: "unknown",
        },
        {
          title: "dispatch_exception_handoff",
          en: "Dispatch exception handed off",
          zh: "派遣異常已交接",
          body: "Incident created from dispatch exception on order ord-1 (reason: vehicle_unavailable).",
          bodyZh:
            "因訂單 ord-1 發生派遣異常而建立事故（原因：vehicle_unavailable）。",
          actorRealm: "unknown",
        },
        {
          title: "service_recovery_action",
          en: "Service recovery action",
          zh: "服務補救措施",
          body: "Service recovery: apology_sent - Status changed to investigating. {status}",
          bodyEn:
            "Service recovery: Apology sent - Status changed to investigating. {status}",
          bodyZh:
            "服務補救：已致歉 - Status changed to investigating. {status}",
          actorRealm: "unknown",
        },
        {
          title: "matching_suppression_activated",
          en: "Matching paused",
          zh: "已暫停媒合",
          body: "Driver drv-1 matching suppressed until 2026-12-13T10:00:00.000Z.",
          bodyZh: "司機 drv-1 的媒合已暫停至 2026-12-13T10:00:00.000Z。",
          actorRealm: "unknown",
        },
        {
          title: "matching_suppression_extended",
          en: "Matching pause extended",
          zh: "已延長暫停媒合",
          body: "Driver matching suppression extended until 2026-12-14T10:00:00.000Z: Follow-up: driver requested additional time",
          bodyZh:
            "司機的媒合暫停已延長至 2026-12-14T10:00:00.000Z：Follow-up: driver requested additional time",
          actorRealm: "unknown",
        },
        {
          title: "matching_suppression_lifted",
          en: "Matching resumed",
          zh: "已恢復媒合",
          body: "Driver matching suppression lifted because incident resolved.",
          bodyEn:
            "Driver matching resumed because the incident status is “Resolved”.",
          bodyZh: "事故狀態為「已解決」，已恢復司機媒合。",
          actorRealm: "unknown",
        },
      ],
    },
  ] as const)(
    "switches locale for $type timeline headings and actor badges while preserving event data",
    async ({ entries, ...codes }) => {
      const caseId = "case-2026-0042";
      const actor = "車行負責人";
      const at = "2026-12-12T10:00:00Z";
      const realmLabels = {
        ops: { en: "Operations", zh: "營運人員" },
        tenant: { en: "Fleet partner", zh: "車行人員" },
        system: { en: "System", zh: "系統" },
        unknown: { en: "Unknown", zh: "未知角色" },
      };
      caseDetailFixture.caseDetail = liveCase(codes);
      caseDetailFixture.timeline = entries.map(
        ({ title, body, actorRealm }, index) => ({
          entryId: `evt-${index + 1}`,
          caseId,
          at,
          t: title,
          body,
          actor,
          actorRealm,
          tone: actorRealm === "tenant" ? "accent" : "warn",
        }),
      );

      for (const locale of ["en", "zh"] as const) {
        localeCookieValue = locale;
        const tree = await FleetCaseDetailPage({
          params: Promise.resolve({ caseId }),
        });
        const timeline = findElement(
          tree,
          ({ events }) => events === caseDetailFixture.timeline,
        );
        const markup = renderToStaticMarkup(timeline ?? null);
        const doc = new DOMParser().parseFromString(markup, "text/html");
        const rows = Array.from(doc.querySelectorAll("ol > li"));
        expect
          .soft(
            rows.map((row) => row.textContent),
            locale,
          )
          .toEqual(
            entries.map((entry) => {
              const body =
                locale === "en" && "bodyEn" in entry
                  ? entry.bodyEn
                  : locale === "zh" && "bodyZh" in entry
                    ? entry.bodyZh
                    : entry.body;
              return `${entry[locale]}${at}${realmLabels[entry.actorRealm][locale]}${actor}${body}`;
            }),
          );
      }
    },
  );
});

// case-reply-composer.tsx is a "use client" component with hooks (useState/
// useRef), so unlike the server-component tree above it can't be invoked as
// a plain function via textOf() -- React's hook dispatcher is only set up
// during a real render pass. This loads the real component plus the real
// LanguageProvider/useTranslation/translations through the same
// transpile-and-require harness, replacing only the Next router, the
// upload network boundary, the theme builder, and the design-system leaf
// components (as minimal stand-ins that still render their title/body/
// label/children props and the real <textarea>), then renders it with
// react-dom/server so hooks run for real.
function createComposerLoader(opts: { realUpload?: boolean } = {}) {
  const cache = new Map<string, unknown>();
  const text = (...children: React.ReactNode[]) =>
    React.createElement(React.Fragment, null, ...children);
  const mocks: Record<string, unknown> = {
    "next/navigation": { useRouter: () => ({ refresh: () => {} }) },
    "@drts/ui-web": {
      CanvasCard: ({ title, subtitle, children }: any) =>
        text(
          React.createElement("h2", null, title),
          subtitle ? React.createElement("p", null, subtitle) : null,
          children,
        ),
      CanvasBanner: ({ title, body, actions }: any) =>
        text(
          title ? React.createElement("strong", null, title) : null,
          body ? React.createElement("div", null, body) : null,
          actions ?? null,
        ),
      CanvasField: ({ label, hint, children }: any) =>
        text(
          React.createElement("label", null, label),
          children,
          hint ? React.createElement("div", null, hint) : null,
        ),
      CanvasBtn: ({ children, onClick }: any) =>
        React.createElement("button", { onClick }, children),
      CanvasIcon: () => null,
    },
    "../../../lib/fleet-portal-theme": { buildFleetTheme: () => ({} as any) },
    "@/lib/fleet-portal-theme": { buildFleetTheme: () => ({} as any) },
  };
  // The real submit-failure tests above only exercise the reply POST, which
  // the component sends via a bare global.fetch call. Attachment uploads go
  // through lib/fleet-document-upload's executeStagedFleetUpload, so a
  // probe for an attachment-upload error.code needs the REAL helper (not
  // this stub) wired to the real uploadAttachment flow; only the fetch
  // network boundary underneath it is faked by the caller.
  if (!opts.realUpload) {
    mocks["../../../lib/fleet-document-upload"] = {
      executeStagedFleetUpload: async () => {},
      fleetDocumentRequest: async () => ({}),
      fleetMutationHeaders: (init: any) => init?.headers ?? {},
      fleetDocumentProxyPath: (url: string) => url,
      putFleetDocument: async () => {},
    };
  }
  function load<T>(target: string): T {
    const file = [target, `${target}.ts`, `${target}.tsx`].find((path) =>
      existsSync(path),
    );
    if (!file) throw new Error(`Missing test module: ${target}`);
    if (cache.has(file)) return cache.get(file) as T;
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

describe("case-reply-composer switches locale via the real component + real LanguageProvider", () => {
  const composerLoad = createComposerLoader();
  const { LanguageProvider } = composerLoad<typeof import("../../lib/i18n")>(
    resolve(appRoot, "lib/i18n.tsx"),
  );
  const { CaseReplyComposer } = composerLoad<
    typeof import("../../app/cases/[caseId]/case-reply-composer")
  >(resolve(appRoot, "app/cases/[caseId]/case-reply-composer.tsx"));

  function renderComposer(
    locale: "en" | "zh",
    caseDetail: Record<string, unknown>,
  ) {
    return renderToStaticMarkup(
      React.createElement(LanguageProvider, {
        defaultLocale: locale,
        children: React.createElement(CaseReplyComposer, {
          caseDetail: caseDetail as any,
          initialAttachments: [],
        }),
      }),
    );
  }

  it.each(["en", "zh"] as const)(
    "%s locale renders the replyable (open, fleet) card title, field and submit copy in that language",
    (locale) => {
      const html = renderComposer(locale, liveCase());
      expect(html).toContain(t("cases.reply.cardTitle", locale));
      expect(html).toContain(t("cases.reply.cardSubtitle", locale));
      expect(html).toContain(t("cases.replyContent", locale));
      expect(html).toContain(t("cases.reply.fieldHint", locale));
      expect(html).toContain(t("cases.reply.placeholder", locale));
      expect(html).toContain(t("cases.reply.submitLabel", locale));
      expect(html).toContain(t("cases.reply.attachmentsHeading", locale));
      expect(html).toContain(t("cases.reply.addAttachment", locale));
      if (locale === "en") {
        expect(/[一-鿿]/u.test(html)).toBe(false);
      }
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale renders the closed (CASE_CLOSED_NO_REPLY) banner and attachments notice in that language",
    (locale) => {
      const html = renderComposer(locale, liveCase({ status: "closed" }));
      expect(html).toContain(t("cases.reply.closedTitle", locale));
      expect(html).toContain(t("cases.reply.closedBody", locale));
      expect(html).toContain(t("cases.reply.closedAttachmentsNotice", locale));
      expect(html).not.toContain(t("cases.reply.submitLabel", locale));
      if (locale === "en") {
        expect(/[一-鿿]/u.test(html)).toBe(false);
      }
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale renders the platform-owned read-only banner and attachments heading in that language",
    (locale) => {
      const html = renderComposer(
        locale,
        liveCase({ responsibility: "platform" }),
      );
      expect(html).toContain(t("cases.reply.platformOwnedTitle", locale));
      expect(html).toContain(t("cases.reply.platformOwnedBody", locale));
      expect(html).toContain(
        t("cases.reply.attachmentsHeadingReadOnly", locale),
      );
      if (locale === "en") {
        expect(/[一-鿿]/u.test(html)).toBe(false);
      }
    },
  );
});

// Gap: a real reply-submit failure (fetch resolves, but the API responds
// non-2xx) rendered the API's single-language error.message verbatim --
// e.g. the real CASE_CLOSED_NO_REPLY text is zh-only -- so the en UI showed
// Chinese. This renders the real component interactively (fireEvent on the
// real submit button, not a prop/mock standing in for the submit path) with
// a stubbed fetch boundary, so only the network edge is faked.
const RAW_API_CASE_CLOSED_MESSAGE =
  "案件已 closed 仍嘗試回覆：需請 Ops 執行 reopen 才能再次回覆。";

describe("case-reply-composer maps a real submit-failure error.code to a bilingual message", () => {
  const composerLoad = createComposerLoader();
  const { LanguageProvider } = composerLoad<typeof import("../../lib/i18n")>(
    resolve(appRoot, "lib/i18n.tsx"),
  );
  const { CaseReplyComposer } = composerLoad<
    typeof import("../../app/cases/[caseId]/case-reply-composer")
  >(resolve(appRoot, "app/cases/[caseId]/case-reply-composer.tsx"));
  const originalFetch = global.fetch;

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
  });

  async function submitDraft(locale: "en" | "zh") {
    render(
      React.createElement(LanguageProvider, {
        defaultLocale: locale,
        children: React.createElement(CaseReplyComposer, {
          caseDetail: liveCase() as any,
          initialAttachments: [],
        }),
      }),
    );
    const draft = "We dispatched a replacement driver to the rider.";
    fireEvent.change(screen.getByLabelText(t("cases.replyContent", locale)), {
      target: { value: draft },
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: t("cases.reply.submitLabel", locale),
      }),
    );
    return draft;
  }

  it.each(["en", "zh"] as const)(
    "%s locale shows the bilingual CASE_CLOSED_NO_REPLY message (not the API's zh-only text) and keeps the draft",
    async (locale) => {
      global.fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: "CASE_CLOSED_NO_REPLY",
              message: RAW_API_CASE_CLOSED_MESSAGE,
            },
          }),
          { status: 409 },
        ),
      );
      const draft = await submitDraft(locale);
      expect(
        await screen.findByText(
          t("cases.reply.error.caseClosedNoReply", locale),
        ),
      ).toBeTruthy();
      expect(screen.queryByText(RAW_API_CASE_CLOSED_MESSAGE)).toBeNull();
      expect(
        (screen.getByLabelText(t("cases.replyContent", locale)) as HTMLTextAreaElement)
          .value,
      ).toBe(draft);
      if (locale === "en") {
        expect(/[一-鿿]/u.test(document.body.textContent ?? "")).toBe(false);
      }
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale falls back to the generic submit-failed message for an unknown/missing error.code",
    async (locale) => {
      global.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: "boom" } }), {
          status: 500,
        }),
      );
      await submitDraft(locale);
      expect(
        await screen.findByText(t("cases.reply.submitFailedFallback", locale)),
      ).toBeTruthy();
    },
  );

  // Gap: the catch block showed `err.message` for ANY Error, not just a
  // pre-localized one -- but the only thing that ever throws into this catch
  // is the fetch() call itself, so every real case is a transport rejection
  // (e.g. the browser's TypeError("Failed to fetch")) whose message is raw,
  // unlocalized runtime text, not something meant for display.
  it.each(["en", "zh"] as const)(
    "%s locale shows the localized transport error and retries with the same reply and idempotency key",
    async (locale) => {
      const fetchReply = vi
        .fn<typeof fetch>()
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockResolvedValueOnce(new Response(null, { status: 201 }));
      global.fetch = fetchReply;
      const draft = await submitDraft(locale);
      expect(
        await screen.findByText(t("cases.reply.networkError", locale)),
      ).toBeTruthy();
      expect(screen.queryByText("Failed to fetch")).toBeNull();
      expect(
        (screen.getByLabelText(t("cases.replyContent", locale)) as HTMLTextAreaElement)
          .value,
      ).toBe(draft);
      if (locale === "en") {
        expect(/[一-鿿]/u.test(document.body.textContent ?? "")).toBe(false);
      }
      fireEvent.click(
        screen.getByRole("button", {
          name: t("cases.reply.retrySubmit", locale),
        }),
      );
      expect(
        await screen.findByText(t("cases.reply.sentTitle", locale)),
      ).toBeTruthy();
      expect(fetchReply).toHaveBeenCalledTimes(2);
      const [firstCall, retryCall] = fetchReply.mock.calls;
      if (!firstCall || !retryCall) {
        throw new Error("Expected an initial reply request and its retry");
      }
      const [firstUrl, firstRequest] = firstCall;
      const [retryUrl, retryRequest] = retryCall;
      expect(firstUrl).toBe(
        "/control-plane-proxy/fleet-partner/cases/case-2026-0042/reply",
      );
      expect(firstRequest?.method).toBe("POST");
      expect(typeof firstRequest?.body).toBe("string");
      const firstPayload = JSON.parse(String(firstRequest?.body));
      const firstKey = new Headers(firstRequest?.headers).get("idempotency-key");
      expect(firstPayload.content).toBe(draft);
      expect(firstKey).toBeTruthy();
      expect(firstPayload.idempotencyKey).toBe(firstKey);
      expect(retryUrl).toBe(firstUrl);
      expect(retryRequest?.method).toBe("POST");
      expect(retryRequest?.body).toBe(firstRequest?.body);
      expect(new Headers(retryRequest?.headers).get("idempotency-key")).toBe(
        firstKey,
      );
    },
  );
});

// Gap: an attachment-upload failure's catch block stored the API's raw,
// single-language error.message into the SAME errorMessage state the
// reply-submit-failed banner reads, so in the en UI it could both (a) leak
// the API's zh-only text and (b) silently overwrite an unrelated reply
// failure's already-localized message. This drives the real uploadAttachment
// path (not a mocked helper) with only the fetch network boundary faked, via
// a real <input type="file"> change event and a real oversized File, after
// a real reply submit has already failed -- so both banners must coexist.
//
// Gap 2 (Codex reopen on candidate 4f42a84e4): the bilingual tooLarge message
// baked in a fixed "10 MiB" rather than reading error.details.maxSize from
// the API response (fleet-cases-screen-contract.md:184-189 requires the UI
// to use the API-provided limit). These cases use a non-10-MiB maxSize
// (4 MiB, matching Codex's own repro) and a second, different value (2 MiB)
// to prove the number shown tracks the API response rather than a constant,
// plus a details-missing case that must fall back to a no-number message.
const RAW_API_ATTACHMENT_TOO_LARGE_MESSAGE =
  "附件超過大小限制（上限 4 MiB），請壓縮或分件上傳。";

describe("case-reply-composer maps a real attachment-upload error.code to a bilingual message", () => {
  const composerLoad = createComposerLoader({ realUpload: true });
  const { LanguageProvider } = composerLoad<typeof import("../../lib/i18n")>(
    resolve(appRoot, "lib/i18n.tsx"),
  );
  const { CaseReplyComposer } = composerLoad<
    typeof import("../../app/cases/[caseId]/case-reply-composer")
  >(resolve(appRoot, "app/cases/[caseId]/case-reply-composer.tsx"));
  const originalFetch = global.fetch;

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
  });

  function mockUploadUrlTooLarge(
    details: Record<string, unknown> | undefined,
  ) {
    return vi.fn((url: unknown) => {
      const href = String(url);
      if (href.includes("/attachments/upload-url")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: "CASE_ATTACHMENT_TOO_LARGE",
                message: RAW_API_ATTACHMENT_TOO_LARGE_MESSAGE,
                ...(details ? { details } : {}),
              },
            }),
            { status: 400 },
          ),
        );
      }
      if (href.endsWith("/reply")) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "boom" } }), {
            status: 500,
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ data: {} }), { status: 200 }),
      );
    });
  }

  async function selectOversizedFile(locale: "en" | "zh", fileSize: number) {
    const oversized = new File([new Uint8Array(fileSize)], "proof.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(
      screen.getByLabelText(t("supply.table.fileName", locale)),
      { target: { files: [oversized] } },
    );
  }

  it.each(["en", "zh"] as const)(
    "%s locale shows the API's maxSize (4 MiB) in the bilingual attachment-too-large message without overwriting an existing reply-failed banner",
    async (locale) => {
      global.fetch = mockUploadUrlTooLarge({
        fileSize: 4 * 1024 * 1024 + 1,
        maxSize: 4 * 1024 * 1024,
      });

      render(
        React.createElement(LanguageProvider, {
          defaultLocale: locale,
          children: React.createElement(CaseReplyComposer, {
            caseDetail: liveCase() as any,
            initialAttachments: [],
          }),
        }),
      );
      const draft = "We dispatched a replacement driver to the rider.";
      fireEvent.change(screen.getByLabelText(t("cases.replyContent", locale)), {
        target: { value: draft },
      });
      fireEvent.click(
        screen.getByRole("button", {
          name: t("cases.reply.submitLabel", locale),
        }),
      );
      expect(
        await screen.findByText(t("cases.reply.submitFailedFallback", locale)),
      ).toBeTruthy();

      await selectOversizedFile(locale, 4 * 1024 * 1024 + 1);

      expect(
        await screen.findByText(
          t("cases.reply.attachmentError.tooLarge", locale, {
            maxSize: "4 MiB",
          }),
        ),
      ).toBeTruthy();
      expect(
        screen.queryByText(RAW_API_ATTACHMENT_TOO_LARGE_MESSAGE),
      ).toBeNull();
      // Must not still be showing the old fixed-10-MiB wording for a 4 MiB limit.
      expect(
        screen.queryByText(
          t("cases.reply.attachmentError.tooLarge", locale, {
            maxSize: "10 MiB",
          }),
        ),
      ).toBeNull();
      // The reply-submit failure's own banner must still show its own
      // (unrelated) message, not have been clobbered by the attachment error.
      expect(
        screen.getByText(t("cases.reply.submitFailedFallback", locale)),
      ).toBeTruthy();
      expect(
        (screen.getByLabelText(t("cases.replyContent", locale)) as HTMLTextAreaElement)
          .value,
      ).toBe(draft);
      if (locale === "en") {
        expect(/[一-鿿]/u.test(document.body.textContent ?? "")).toBe(false);
      }
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale tracks a different API maxSize (2 MiB) instead of a fixed number",
    async (locale) => {
      global.fetch = mockUploadUrlTooLarge({
        fileSize: 2 * 1024 * 1024 + 1,
        maxSize: 2 * 1024 * 1024,
      });
      render(
        React.createElement(LanguageProvider, {
          defaultLocale: locale,
          children: React.createElement(CaseReplyComposer, {
            caseDetail: liveCase() as any,
            initialAttachments: [],
          }),
        }),
      );
      await selectOversizedFile(locale, 2 * 1024 * 1024 + 1);
      expect(
        await screen.findByText(
          t("cases.reply.attachmentError.tooLarge", locale, {
            maxSize: "2 MiB",
          }),
        ),
      ).toBeTruthy();
    },
  );

  it.each(["en", "zh"] as const)(
    "%s locale falls back to a no-number bilingual message when the API omits details.maxSize",
    async (locale) => {
      global.fetch = mockUploadUrlTooLarge(undefined);
      render(
        React.createElement(LanguageProvider, {
          defaultLocale: locale,
          children: React.createElement(CaseReplyComposer, {
            caseDetail: liveCase() as any,
            initialAttachments: [],
          }),
        }),
      );
      await selectOversizedFile(locale, 4 * 1024 * 1024 + 1);
      expect(
        await screen.findByText(
          t("cases.reply.attachmentError.tooLargeUnknownLimit", locale),
        ),
      ).toBeTruthy();
      expect(
        screen.queryByText(RAW_API_ATTACHMENT_TOO_LARGE_MESSAGE),
      ).toBeNull();
      if (locale === "en") {
        expect(/[一-鿿]/u.test(document.body.textContent ?? "")).toBe(false);
      }
    },
  );
});

// Gap 3 (Codex reopen on candidate 9da11198): a legitimate upload's
// upload-url response is read directly off the wire without translating the
// API's snake_case fields (upload_url/attachment_id/object_key -- the real
// SnakeCaseInterceptor serializes every API response this way) into the
// camelCase fields the rest of the composer/putFleetDocument/confirm flow
// expects, so intent.uploadUrl was undefined and a valid upload could never
// complete in either locale. This drives the real uploadAttachment path
// (executeStagedFleetUpload + putFleetDocument, not mocked) via a real
// <input type="file"> change event, faking only the three real fetch calls
// (upload-url POST, content PUT, confirm POST) at the network boundary with
// the same snake_case shape the live API actually returns.
describe("case-reply-composer completes a real attachment upload end-to-end with the API's snake_case response", () => {
  const composerLoad = createComposerLoader({ realUpload: true });
  const { LanguageProvider } = composerLoad<typeof import("../../lib/i18n")>(
    resolve(appRoot, "lib/i18n.tsx"),
  );
  const { CaseReplyComposer } = composerLoad<
    typeof import("../../app/cases/[caseId]/case-reply-composer")
  >(resolve(appRoot, "app/cases/[caseId]/case-reply-composer.tsx"));
  const originalFetch = global.fetch;

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
  });

  function mockSuccessfulUpload(caseId: string) {
    const objectKey = `fleet-partner/fleet-unit-test/cases/${caseId}/att-upload-1-proof.pdf`;
    const uploadUrl = `/api/fleet-partner/cases/${caseId}/attachments/content?objectKey=${encodeURIComponent(objectKey)}`;
    return vi.fn((url: unknown) => {
      const href = String(url);
      if (href.includes("/attachments/upload-url")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                attachment_id: "att-upload-1",
                object_key: objectKey,
                upload_url: uploadUrl,
                expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
                method: "PUT",
                headers: { "content-type": "application/octet-stream" },
              },
            }),
            { status: 201 },
          ),
        );
      }
      if (href.includes("/attachments/content")) {
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      if (href.endsWith("/attachments/confirm")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                attachment_id: "att-upload-1",
                object_key: objectKey,
                case_id: caseId,
                fleet_partner_id: "fleet-unit-test",
                name: "proof.pdf",
                size: "3 B",
                file_size: 3,
                content_type: "application/pdf",
                state: "done",
                pct: 100,
                uploaded_at: new Date().toISOString(),
                uploaded_by: "demo-user",
              },
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ data: {} }), { status: 200 }),
      );
    });
  }

  it.each(["en", "zh"] as const)(
    "%s locale uploads a legitimate file through upload-url -> PUT -> confirm instead of failing generically",
    async (locale) => {
      const caseDetail = liveCase();
      const fetchMock = mockSuccessfulUpload(caseDetail.id);
      global.fetch = fetchMock;

      render(
        React.createElement(LanguageProvider, {
          defaultLocale: locale,
          children: React.createElement(CaseReplyComposer, {
            caseDetail: caseDetail as any,
            initialAttachments: [],
          }),
        }),
      );

      const file = new File([new Uint8Array([1, 2, 3])], "proof.pdf", {
        type: "application/pdf",
      });
      fireEvent.change(
        screen.getByLabelText(t("supply.table.fileName", locale)),
        { target: { files: [file] } },
      );

      expect(
        await screen.findByText(t("cases.reply.attachmentStateDone", locale)),
      ).toBeTruthy();
      expect(
        screen.queryByText(t("cases.reply.attachmentError.unknown", locale)),
      ).toBeNull();
      expect(
        screen.queryByText(t("cases.reply.attachmentStateFailed", locale)),
      ).toBeNull();

      const calledUrls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(calledUrls.some((u) => u.includes("/attachments/upload-url"))).toBe(
        true,
      );
      expect(calledUrls.some((u) => u.includes("/attachments/content"))).toBe(
        true,
      );
      expect(calledUrls.some((u) => u.endsWith("/attachments/confirm"))).toBe(
        true,
      );
    },
  );
});

describe.skipIf(!hasBaseShaHistory)(
  "regression: these pages were locale-blind at base SHA " + BASE_SHA,
  () => {
  afterEach(() => {
    delete process.env.FLEET_REGRESSION_SOURCE_REF;
  });

  it("cases/errors page at base SHA ignored the en locale and showed zh text", async () => {
    const historicalLoad = createLoader();
    process.env.FLEET_REGRESSION_SOURCE_REF = BASE_SHA;
    const HistoricalErrorsPage = historicalLoad<
      typeof import("../../app/cases/errors/page")
    >(resolve(appRoot, "app/cases/errors/page.tsx")).default;
    localeCookieValue = "en";
    const text = textOf(await HistoricalErrorsPage());
    expect(text).toContain("事故 / 申訴");
    expect(text).not.toContain(t("cases.errors.title", "en"));
  });

  it("cases/access-states page at base SHA ignored the en locale and showed zh text", async () => {
    const historicalLoad = createLoader();
    process.env.FLEET_REGRESSION_SOURCE_REF = BASE_SHA;
    const HistoricalAccessStatesPage = historicalLoad<
      typeof import("../../app/cases/access-states/page")
    >(resolve(appRoot, "app/cases/access-states/page.tsx")).default;
    localeCookieValue = "en";
    const text = textOf(await HistoricalAccessStatesPage());
    expect(text).toContain("讀取狀態");
    expect(text).not.toContain(t("cases.accessStates.title", "en"));
  });

  it("host-access-state card at base SHA ignored the en locale and showed zh text", async () => {
    const historicalLoad = createLoader();
    process.env.FLEET_REGRESSION_SOURCE_REF = BASE_SHA;
    const { HostAccessStateCard: HistoricalCard } = historicalLoad<
      typeof import("../../components/host/host-access-state")
    >(resolve(appRoot, "components/host/host-access-state.tsx"));
    localeCookieValue = "en";
    const text = textOf(
      await HistoricalCard({ theme: {} as any, state: "unauthorized" }),
    );
    expect(text).toContain("登入已失效");
    expect(text).not.toContain(t("host.access.unauthorizedTitle", "en"));
  });

  it("case detail page at base SHA ignored the en locale for the scope banner/summary card", async () => {
    const historicalLoad = createLoader();
    process.env.FLEET_REGRESSION_SOURCE_REF = BASE_SHA;
    const HistoricalDetailPage = historicalLoad<
      typeof import("../../app/cases/[caseId]/page")
    >(resolve(appRoot, "app/cases/[caseId]/page.tsx")).default;
    localeCookieValue = "en";
    const text = textOf(
      await HistoricalDetailPage({
        params: Promise.resolve({ caseId: "case-2026-0042" }),
      }),
    );
    expect(text).toContain("車行可見範圍 · fleet-scoped");
    expect(text).not.toContain(t("case.detail.scopeBannerTitle", "en"));
  });
  },
);

describe.skipIf(!hasPriorCandidateHistory)(
  "regression: candidate " + PRIOR_CANDIDATE_SHA + " still leaked raw codes/text",
  () => {
    const originalFetch = global.fetch;

    afterEach(() => {
      delete process.env.FLEET_REGRESSION_SOURCE_REF;
      cleanup();
      global.fetch = originalFetch;
    });

    it("case detail page at the prior candidate SHA showed raw wire codes instead of translated labels", async () => {
      const historicalLoad = createLoader();
      process.env.FLEET_REGRESSION_SOURCE_REF = PRIOR_CANDIDATE_SHA;
      const HistoricalDetailPage = historicalLoad<
        typeof import("../../app/cases/[caseId]/page")
      >(resolve(appRoot, "app/cases/[caseId]/page.tsx")).default;
      localeCookieValue = "zh";
      caseDetailFixture.caseDetail = liveCase({
        cat: "driver_conduct",
        severity: "high",
        status: "under_investigation",
      });
      const text = textOf(
        await HistoricalDetailPage({
          params: Promise.resolve({ caseId: "case-2026-0042" }),
        }),
      );
      expect(text).toContain("driver_conduct");
      expect(text).toContain("under_investigation");
      expect(text).not.toContain(t("case.category.driver_conduct", "zh"));
      expect(text).not.toContain(t("case.status.under_investigation", "zh"));
    });

    it("case-reply-composer at the prior candidate SHA leaked the raw fetch rejection text instead of the bilingual network-error message", async () => {
      const historicalComposerLoad = createComposerLoader();
      process.env.FLEET_REGRESSION_SOURCE_REF = PRIOR_CANDIDATE_SHA;
      const { LanguageProvider: HistoricalLanguageProvider } =
        historicalComposerLoad<typeof import("../../lib/i18n")>(
          resolve(appRoot, "lib/i18n.tsx"),
        );
      const { CaseReplyComposer: HistoricalComposer } =
        historicalComposerLoad<
          typeof import("../../app/cases/[caseId]/case-reply-composer")
        >(resolve(appRoot, "app/cases/[caseId]/case-reply-composer.tsx"));
      global.fetch = vi
        .fn()
        .mockRejectedValue(new TypeError("Failed to fetch"));
      render(
        React.createElement(HistoricalLanguageProvider, {
          defaultLocale: "zh",
          children: React.createElement(HistoricalComposer, {
            caseDetail: liveCase() as any,
            initialAttachments: [],
          }),
        }),
      );
      fireEvent.change(screen.getByLabelText(t("cases.replyContent", "zh")), {
        target: { value: "draft" },
      });
      fireEvent.click(
        screen.getByRole("button", {
          name: t("cases.reply.submitLabel", "zh"),
        }),
      );
      expect(await screen.findByText("Failed to fetch")).toBeTruthy();
      expect(
        screen.queryByText(t("cases.reply.networkError", "zh")),
      ).toBeNull();
    });
  },
);
