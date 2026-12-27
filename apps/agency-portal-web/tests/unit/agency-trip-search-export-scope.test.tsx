// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as contracts from "@drts/contracts";
import * as uiTokens from "@drts/ui-tokens";
import { AGENCY_LOCALE_COOKIE } from "@/lib/locale-config";
import { t, type Locale } from "@/lib/translations";

// BUREAU-R13 §4: legalHold narrows the list only and the export API rejects
// it. These tests drive the real list page, export page and export panel. Only
// the session, the API answers and the browser's page loads are stand-ins.
const APP_ROOT = path.resolve(__dirname, "../..");
// Each case loads up to four full pages, which is slow on a busy runner.
vi.setConfig({ testTimeout: 30_000 });

type Row = { recordId: string; plateNo: string; hold: "active" | "none" };
const ROWS: Row[] = [
  { recordId: "mtr-held", plateNo: "HOLD-01", hold: "active" },
  { recordId: "mtr-free", plateNo: "HOLD-01", hold: "none" },
  { recordId: "mtr-other", plateNo: "OTHER-2", hold: "none" },
];

const ALL_SCOPE = {
  month: "2026-11",
  reservedFrom: "2026-11-01",
  reservedTo: "2026-11-30",
  plateNo: "HOLD-01",
  orderNo: "ORD-1",
  orderId: "order-1",
  tripId: "trip-1",
  recordId: "mtr-held",
};

let locale: Locale = "zh";
let listQueries: Array<Record<string, string | undefined>> = [];

function toRecord(row: Row) {
  return {
    recordId: row.recordId,
    orderId: `order-${row.recordId}`,
    tripId: `trip-${row.recordId}`,
    orderNoMasked: "OR***1",
    plateNo: row.plateNo,
    plateNoMasked: "HO***1",
    reservedAt: "2026-10-31T16:00:00.000Z",
    pickupAt: null,
    dropoffAt: null,
    route: {
      routeSummary: null,
      source: "unavailable",
      distanceMeters: null,
      durationSeconds: null,
    },
    payableFareMinor: 100,
    collectedFareMinor: null,
    paymentStatus: "authorized",
    tollMinor: null,
    currency: "TWD",
    retainUntil: "2030-01-01T00:00:00.000Z",
    legalHold: { state: row.hold },
  };
}

const firstParam = (value: string | string[] | undefined) => {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim() ? first.trim() : undefined;
};

const mocks: Record<string, unknown> = {
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "@drts/contracts": contracts,
  "@drts/ui-tokens": uiTokens,
  "next/link": {
    __esModule: true,
    default: ({ children, ...rest }: React.ComponentProps<"a">) =>
      React.createElement("a", rest, children),
  },
  "next/headers": {
    cookies: async () => ({
      get: (name: string) =>
        name === AGENCY_LOCALE_COOKIE ? { name, value: locale } : undefined,
    }),
  },
  "next/navigation": {
    redirect: (url: string) => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    },
    useRouter: () => ({ refresh: () => undefined }),
    usePathname: () => "/trip-records",
  },
  "@/lib/session.server": {
    firstParam,
    requireAgencyToken: async () => "test-token",
    readAgencyProfile: async () => null,
    loadAgencyData: async (
      _returnPath: string,
      _segments: readonly string[],
      query: Record<string, string | undefined>,
    ) => {
      listQueries.push(query);
      if (![undefined, "all", "active", "none"].includes(query.legalHold)) {
        return {
          status: 400,
          data: null,
          error: { code: "AGENCY_QUERY_INVALID", message: "Invalid." },
        };
      }
      const items = ROWS.filter(
        (row) =>
          (!query.plateNo || row.plateNo === query.plateNo) &&
          (!query.legalHold ||
            query.legalHold === "all" ||
            row.hold === query.legalHold),
      ).map(toRecord);
      return {
        status: 200,
        data: { items, page: 1, pageSize: 20, total: items.length },
        error: null,
      };
    },
  },
};

const moduleCache = new Map<string, { exports: Record<string, unknown> }>();

/** The app's tsconfig keeps JSX, so load its real sources through TypeScript. */
function loadModule(specifier: string, fromDir = APP_ROOT): unknown {
  if (specifier in mocks) return mocks[specifier];
  const base = specifier.startsWith("@/")
    ? path.resolve(APP_ROOT, specifier.slice(2))
    : specifier === "@drts/ui-web"
      ? path.resolve(APP_ROOT, "../../packages/ui-web/src/index.tsx")
      : specifier === "@drts/ui-web/client"
        ? path.resolve(APP_ROOT, "../../packages/ui-web/src/client.tsx")
        : specifier.startsWith(".")
          ? path.resolve(fromDir, specifier)
          : null;
  const file =
    base &&
    ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
      .map((suffix) => `${base}${suffix}`)
      .find((name) => fs.existsSync(name) && fs.statSync(name).isFile());
  if (!file) throw new Error(`Unmocked module in test loader: ${specifier}`);
  const cached = moduleCache.get(file);
  if (cached) return cached.exports;
  const loaded = { exports: {} as Record<string, unknown> };
  moduleCache.set(file, loaded);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  new Function("exports", "require", "module", outputText)(
    loaded.exports,
    (child: string) => loadModule(child, path.dirname(file)),
    loaded,
  );
  return loaded.exports;
}

type PageModule = {
  default: (props: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
  }) => Promise<React.ReactElement>;
};
const pages: Record<string, PageModule> = {
  "/trip-records": loadModule("@/app/trip-records/page") as PageModule,
  "/trip-records/exports": loadModule(
    "@/app/trip-records/exports/page",
  ) as PageModule,
};

/** Loads a portal URL the way the browser does after a link or a GET form. */
async function open(href: string) {
  cleanup();
  const url = new URL(href, "http://agency.invalid");
  const page = pages[url.pathname];
  if (!page) throw new Error(`Unexpected page ${url.pathname}`);
  const params: Record<string, string | string[]> = {};
  for (const key of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(key);
    params[key] = values.length > 1 ? values : values[0]!;
  }
  render(await page.default({ searchParams: Promise.resolve(params) }));
}

const text = (key: Parameters<typeof t>[0]) => t(key, undefined, locale);
const field = (name: string) =>
  document.querySelector<HTMLInputElement | HTMLSelectElement>(
    `form [name="${name}"]`,
  )!;
const formLink = (key: Parameters<typeof t>[0]) =>
  [...document.querySelectorAll<HTMLAnchorElement>("form a")].find(
    (link) => link.textContent === text(key),
  ) ?? null;
const exportLink = () => formLink("tripRecords.exportCurrentScope");
const exportNote = () => document.querySelector('form [role="note"]');
const listed = () =>
  ROWS.map((row) => row.recordId).filter((id) =>
    document.querySelector(`a[href="/trip-records/${id}"]`),
  );

async function submitSearch(values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    fireEvent.change(field(name), { target: { value } });
  }
  const form = document.querySelector("form")!;
  expect(form.method).toBe("get");
  const params = new URLSearchParams();
  new FormData(form).forEach((value, key) => params.set(key, String(value)));
  await open(`/trip-records?${params.toString()}`);
}

/** Opens the export page from the list and returns the scope it previews. */
async function previewFromExportLink(count: number) {
  const requests: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ data: { record_count: count } }), {
        status: 200,
      });
    }),
  );
  await open(exportLink()!.getAttribute("href")!);
  fireEvent.click(
    screen.getByRole("button", { name: text("tripExports.previewBtn") }),
  );
  await screen.findByText(t("tripExports.previewCount", { count }, locale));
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe("/api/agency/trip-records/export-jobs/preview");
  return (requests[0]!.body as { scope: unknown }).scope;
}

beforeEach(() => {
  locale = "zh";
  listQueries = [];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each(["zh", "en"] as const)(
  "trip record search and its export scope in %s",
  (language) => {
    beforeEach(() => {
      locale = language;
    });

    it.each([
      ["active", ["mtr-held"]],
      ["none", ["mtr-free"]],
    ])(
      "does not offer a wider export while legalHold is %s, and leads back to one that matches",
      async (legalHold, expected) => {
        await open("/trip-records");
        expect(exportLink()).not.toBeNull();

        await submitSearch({ plateNo: "HOLD-01", legalHold });
        expect(listed()).toEqual(expected);
        expect(exportLink()).toBeNull();
        expect(
          document.querySelector('form a[href*="/trip-records/exports"]'),
        ).toBeNull();
        expect(exportNote()?.textContent).toContain(
          text("tripRecords.exportLegalHoldUnsupported"),
        );
        // The general export page stays in the navigation.
        expect(
          document.querySelector('nav a[href="/trip-records/exports"]'),
        ).not.toBeNull();

        const back = formLink("tripRecords.showAllLegalHolds")!;
        await open(back.getAttribute("href")!);
        expect(listed()).toEqual(["mtr-held", "mtr-free"]);
        expect(field("legalHold").value).toBe("all");
        expect(field("plateNo").value).toBe("HOLD-01");
        expect(exportNote()).toBeNull();
        expect(await previewFromExportLink(2)).toEqual({ plateNo: "HOLD-01" });
      },
    );

    it("exports all eight supported filters when legalHold is all", async () => {
      await open("/trip-records");
      await submitSearch({ ...ALL_SCOPE, legalHold: "all" });
      expect(listQueries.at(-1)).toMatchObject({
        ...ALL_SCOPE,
        legalHold: "all",
      });
      expect(await previewFromExportLink(1)).toEqual(ALL_SCOPE);
    });
  },
);

describe("trip record export link boundaries", () => {
  it("keeps every other filter and the page size when returning to all states", async () => {
    const query = new URLSearchParams({
      ...ALL_SCOPE,
      legalHold: "active",
      page: "3",
      pageSize: "50",
    });
    await open(`/trip-records?${query.toString()}`);
    const back = new URL(
      formLink("tripRecords.showAllLegalHolds")!.getAttribute("href")!,
      "http://agency.invalid",
    );
    expect(back.pathname).toBe("/trip-records");
    expect(Object.fromEntries(back.searchParams)).toEqual({
      ...ALL_SCOPE,
      pageSize: "50",
    });
  });

  it.each(["", "?legalHold=", "?legalHold=all"])(
    "keeps the general export for the unfiltered list %s",
    async (search) => {
      await open(`/trip-records${search}`);
      expect(exportLink()?.getAttribute("href")).toBe("/trip-records/exports");
      expect(exportNote()).toBeNull();
    },
  );

  it.each([
    ["an unknown value", "?legalHold=held"],
    [
      "a repeated filter whose first value applies",
      "?legalHold=none&legalHold=all",
    ],
  ])("offers no export for %s", async (_name, search) => {
    await open(`/trip-records${search}`);
    expect(exportLink()).toBeNull();
    expect(exportNote()).not.toBeNull();
  });

  it("keeps the export link for an empty result", async () => {
    await open("/trip-records?plateNo=NO-MATCH");
    expect(listed()).toEqual([]);
    expect(exportLink()?.getAttribute("href")).toBe(
      "/trip-records/exports?plateNo=NO-MATCH",
    );
    expect(document.body.textContent).toContain(text("common.empty"));
  });
});
