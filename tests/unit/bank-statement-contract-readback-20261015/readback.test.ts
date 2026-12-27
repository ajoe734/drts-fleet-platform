import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as contracts from "../../../packages/contracts/src/index";
import * as auth from "../../../packages/control-plane-auth/src/index";
import * as tokens from "../../../packages/ui-tokens/src/index";
import * as ui from "../../../packages/ui-web/src/index";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementService } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import type { SettlementStatementRecord } from "../../../apps/api/src/modules/billing-settlement/settlement-statement.types";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";

type StatementInput = Partial<SettlementStatementRecord> & {
  period: string;
  status: "published" | "paid" | "due";
  issued_at?: string;
  due_at?: string;
  generated_at?: string;
  issuedAt?: string;
  dueAt?: string;
};
type Statement = { period: string; issuedAt: string; dueAt: string };
type PageProps = {
  searchParams: Promise<Record<string, string>>;
  params: Promise<{ period: string; contractId: string }>;
};
const roles = ["bank_program_admin", "bank_finance", "bank_ops_viewer"];
const seedId = "ctr_acme_world_elite_2026";
const scopedContract: contracts.IssuerContractStatusRecord = {
  contractId: "scoped-contract",
  tenantId: "tenant-contoso-001",
  programId: "scoped-program",
  programCode: "SCOPED-CODE",
  displayName: "Scoped contract only",
  status: "at_risk",
  term: {
    startsAt: "2026-01-02T00:00:00+08:00",
    endsAt: null,
    billingCycle: "monthly",
    serviceProduct: "credit_card_airport_transfer",
    issuerTenantId: "tenant-contoso-001",
  },
  slaTargets: [
    {
      metric: "pickup_punctuality",
      thresholdPercent: 96,
      comparator: "gte",
      window: "current_period",
    },
    {
      metric: "completion_rate",
      thresholdPercent: 98,
      comparator: "gte",
      window: "current_period",
    },
  ],
  periodAttainment: {
    period: "2026-10",
    evaluatedAt: "2026-10-15T00:00:00+08:00",
    completedTrips: 37,
    totalTrips: 40,
    pickupPunctualityPercent: 0,
    completionRatePercent: null,
    breachedTargets: ["pickup_punctuality", "completion_rate"],
  },
  exceptions: [
    {
      exceptionId: "scoped-exception",
      orderId: "scoped-order",
      occurredAt: "2026-10-14T00:00:00+08:00",
      reasonCode: "pickup_delay",
      summary: "Scoped exception only",
      status: "open",
      benefitReferenceMasked: "BEN-****-0123",
      issuerAuthorizationRefMasked: null,
    },
  ],
};
const contractCases = roles.flatMap((role) =>
  (["snake", "camel"] as const).map((wire) => ({ role, wire })),
);
// An immutable git-archive copy can be selected for before/fixed comparison.
const appRoot = resolve(
  process.env.BANK_READBACK_APP_ROOT ?? "apps/bank-console-web",
);

// Only the HTTP transport and Next request/navigation boundaries are replaced.
// The real pages, loaders, mapper, session/role helpers and UI render on Node.
function harness(
  options: {
    statements?: StatementInput[];
    contracts?: unknown[];
    contractWire?: "snake" | "camel";
    orders?: unknown[];
    usage?: unknown[];
    unavailable?: string[];
    failure?: number | "timeout" | undefined;
    cookieRole?: string;
  } = {},
) {
  const fetchMock = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://synthetic-bank-api.invalid");
      expect(init?.method ?? "GET").toBe("GET");
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-tenant-id"]).toBe("tenant-contoso-001");
      expect(headers["x-actor-id"]).toMatch(
        /^bank-console:tenant-contoso-001:bank_/,
      );
      if (url.pathname === "/api/tenant/contracts" && options.failure) {
        if (options.failure === "timeout") throw new Error("synthetic timeout");
        return new Response("scoped contract unavailable", {
          status: options.failure,
        });
      }
      const source = url.pathname.split("/").at(-1)!;
      if (options.unavailable?.includes(source))
        return new Response("synthetic outage", { status: 503 });
      const items =
        {
          contracts: options.contracts,
          "settlement-statements": options.statements,
          orders: options.orders,
          "program-usage": options.usage,
        }[source] ?? [];
      const envelope = { data: { items } };
      return new Response(
        JSON.stringify(
          ["contracts", "orders"].includes(source) &&
            options.contractWire === "snake"
            ? deepToSnakeCase(envelope)
            : envelope,
        ),
      );
    },
  );
  const connect = () => {
    vi.stubEnv("DRTS_API_URL", "https://synthetic-bank-api.invalid");
    vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
    vi.stubEnv("BANK_SESSION_SECRET", "synthetic-bank-readback-session-secret");
    vi.stubGlobal("fetch", fetchMock);
  };
  connect();
  let sessionCookie: string | undefined;
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "server-only": {},
    "@drts/contracts": contracts,
    "@drts/control-plane-auth": auth,
    "@drts/ui-tokens": tokens,
    "@drts/ui-web": ui,
    "next/link": ({
      children,
      ...props
    }: React.AnchorHTMLAttributes<HTMLAnchorElement>) =>
      React.createElement("a", props, children),
    "next/headers": {
      cookies: async () => ({
        get: () => (sessionCookie ? { value: sessionCookie } : undefined),
      }),
    },
    "next/navigation": {
      notFound: () => {
        throw new Error("NEXT_NOT_FOUND");
      },
    },
  });
  const { signSessionRole } = load<{
    signSessionRole: (role: string, bank: string) => string;
  }>(resolve(appRoot, "lib/session.ts"));
  const model = load<{
    mapStatementsFromApi: (
      items: StatementInput[],
      label: string,
    ) => Statement[];
    deriveStatementDates: (record: StatementInput) => Omit<Statement, "period">;
    loadBankStatementsData: (
      tenant: string,
      role: string,
    ) => Promise<{
      data: { statements: Statement[] };
      degradedMessage: string | null;
    }>;
    loadBankContractsData: (
      tenant: string,
      role: string,
    ) => Promise<{
      data: { contracts: contracts.IssuerContractStatusRecord[] };
      degradedMessage: string | null;
    }>;
    loadBankHomeSnapshot: (
      tenant: string,
      role: string,
    ) => Promise<{
      data: { contracts: contracts.IssuerContractStatusRecord[] };
      degradedMessage: string | null;
    }>;
  }>(resolve(appRoot, "lib/bank-dev-read-models.ts"));
  const page = (path: string) =>
    load<{ default: (props: PageProps) => Promise<React.ReactElement> }>(
      resolve(appRoot, path),
    ).default;
  const props = (
    role = "bank_finance",
    contractId = seedId,
    locale = "en",
  ): PageProps => {
    sessionCookie = signSessionRole(options.cookieRole ?? role, "contoso");
    return {
      searchParams: Promise.resolve({ bank: "contoso", locale, role }),
      params: Promise.resolve({ period: "2026-10", contractId }),
    };
  };
  return { load, model, page, props, fetchMock, connect };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("C084 immutable producer projection", () => {
  it("keeps no-seed same-period dates stable across actual producer GETs", async () => {
    vi.useFakeTimers();
    const producer = new BillingSettlementService(
      new AuditNotificationService(),
    );
    // A non-seed tenant/trip enters through the production completion handler.
    await producer.handleOwnedMobilityTripCompleted({
      tenantId: "tenant-contoso-001",
      driverId: "synthetic-driver",
      orderId: "synthetic-trip",
      bookingId: null,
      completedAt: "2026-10-02T00:00:00+08:00",
      grossEarning: { amountMinor: 120000, currency: "TWD" },
      orderSource: "portal",
      serviceBucket: "business_dispatch",
      businessDispatchSubtype: "credit_card_airport_transfer",
      costCenterCode: null,
      riderId: null,
      partnerId: null,
      partnerProgramId: null,
      partnerEntrySlug: null,
      eligibilityVerificationId: null,
      issuerAuthorizationRef: "synthetic-authorization",
      benefitReference: "synthetic-benefit",
      serviceProduct: "credit_card_airport_transfer",
    });
    vi.setSystemTime(new Date("2026-10-15T01:00:00Z"));
    const first =
      await producer.listTenantSettlementStatements("tenant-contoso-001");
    vi.setSystemTime(new Date("2026-10-16T02:00:00Z"));
    const second =
      await producer.listTenantSettlementStatements("tenant-contoso-001");
    expect(first).toHaveLength(1);
    expect(first[0]?.lines).toHaveLength(1);
    expect(first[0]?.generatedAt).not.toBe(second[0]?.generatedAt);
    expect({ ...first[0], generatedAt: undefined }).toEqual({
      ...second[0],
      generatedAt: undefined,
    });
    const { model } = harness();
    expect(model.mapStatementsFromApi(first, "live")).toEqual(
      model.mapStatementsFromApi(second, "live"),
    );
    expect(model.mapStatementsFromApi(first, "live")[0]).toMatchObject({
      issuedAt: "2026-10-01T00:00:00+08:00",
      dueAt: "2026-10-31T23:59:59+08:00",
    });
  });

  it("preserves explicit snake/camel dates, seed, past/leap bounds, ordering and empty states", async () => {
    const { model, load } = harness();
    const explicit = {
      issuedAt: "2026-10-02T18:00:00Z",
      dueAt: "2026-11-01T16:30:00Z",
    };
    for (const fields of [
      explicit,
      { issued_at: explicit.issuedAt, due_at: explicit.dueAt },
    ]) {
      expect(
        model.mapStatementsFromApi(
          [
            {
              period: "2026-10",
              status: "paid",
              ...fields,
              generatedAt: "2026-10-29T00:00:00Z",
            },
          ],
          "live",
        )[0],
      ).toMatchObject(explicit);
    }
    const seeds = load<{ settlementStatements: Statement[] }>(
      resolve(appRoot, "lib/statements.ts"),
    ).settlementStatements;
    for (const seed of seeds) {
      expect(
        model.mapStatementsFromApi(
          [
            {
              period: seed.period,
              status: "due",
              generatedAt: `${seed.period}-15T00:00:00Z`,
            },
          ],
          "seed",
        )[0],
      ).toMatchObject({ issuedAt: seed.issuedAt, dueAt: seed.dueAt });
    }
    const mapped = model.mapStatementsFromApi(
      [
        { period: "2026-10", status: "due" },
        {
          period: "2024-02",
          status: "paid",
          generated_at: "2026-10-15T00:00:00Z",
        },
      ],
      "live",
    );
    expect(mapped.map((s) => s.period)).toEqual(["2026-10", "2024-02"]);
    expect(mapped[1]).toMatchObject({
      issuedAt: "2024-02-01T00:00:00+08:00",
      dueAt: "2024-02-29T23:59:59+08:00",
    });
    expect(
      model.deriveStatementDates({
        period: "2026-10",
        status: "due",
        issuedAt: "2026-11-03T00:00:00Z",
        dueAt: "2026-10-04T00:00:00Z",
      }),
    ).toEqual({
      issuedAt: "2026-10-01T00:00:00+08:00",
      dueAt: "2026-10-31T23:59:59+08:00",
    });
    expect(
      await model.loadBankStatementsData("tenant-contoso-001", "bank_finance"),
    ).toEqual({ data: { statements: [] }, degradedMessage: null });
  });
});

describe("C084 production SSR date consumers (run with TZ=UTC and TZ=Asia/Taipei)", () => {
  it.each(["app/statements/page.tsx", "app/statements/[period]/page.tsx"])(
    "%s renders Taipei midnight and trip dates",
    async (path) => {
      const h = harness({
        statements: [
          {
            period: "2026-10",
            status: "published",
            issuedAt: "2026-10-01T00:00:00+08:00",
            dueAt: "2026-11-01T16:30:00Z",
            lines: [
              {
                tripId: "synthetic-trip",
                completedAt: "2026-10-02T00:00:00+08:00",
              },
            ] as SettlementStatementRecord["lines"],
          },
        ],
      });
      const html = renderToStaticMarkup(await h.page(path)(h.props()));
      expect(html).toContain("2026-10-01");
      expect(html).toContain("2026-11-02");
      expect(html).not.toContain("2026-09-30");
      if (path.includes("[period]")) expect(html).toContain("2026-10-02");
    },
  );

  it.each([
    { now: "2026-10-29T15:59:59Z", today: "2026-10-29" },
    { now: "2026-10-29T16:00:00Z", today: "2026-10-30" },
    { now: "2026-10-29T16:04:25Z", today: "2026-10-30" },
    { now: "2026-10-30T15:59:59Z", today: "2026-10-30" },
    { now: "2026-10-30T16:00:00Z", today: "2026-10-31" },
  ])(
    "home keeps statement Taipei dates scoped to their fields at $now (today $today)",
    async ({ now, today }) => {
      // Freeze only the external Date clock; real SSR/loaders/formatters run.
      // afterEach restores it, including when an assertion fails.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(now));
      const h = harness({
        statements: [
          {
            period: "2026-10",
            status: "due",
            issuedAt: "2026-09-30T16:00:00Z",
            dueAt: "2026-10-30T16:30:00Z",
          },
        ],
      });
      const html = renderToStaticMarkup(
        await h.page("app/page.tsx")(h.props()),
      );
      const dom = JSDOM.fragment(html);
      expect(dom.querySelector(".bank-home-subtitle")?.textContent).toContain(
        today,
      );
      // A legitimate header can contain 10-30 or the expected due date.
      // Match each financial field exactly so it cannot mask a wrong value.
      const statementFields = Array.from(dom.querySelectorAll(".dl-item"));
      const fieldValues = (label: string) =>
        statementFields
          .filter(
            (item) => item.querySelector(".dl-key")?.textContent === label,
          )
          .map((item) => item.querySelector(".dl-val")?.textContent);
      const issued = fieldValues("Issued");
      const due = fieldValues("Due");
      expect(issued).toEqual(["2026-10-01"]);
      expect(due).toEqual(["2026-10-31"]);
      expect(issued).not.toContain("2026-09-30");
      expect(due).not.toContain("2026-10-30");
      const statementKpis = Array.from(dom.querySelectorAll(".bank-kpi"))
        .filter(
          (item) =>
            item.querySelector(".bank-kpi-label")?.textContent ===
            "Current statement",
        )
        .map((item) => item.querySelector(".bank-kpi-delta")?.textContent);
      expect(statementKpis).toEqual(["2026-10 · due 10-31"]);
      expect(statementKpis.join(" ")).not.toContain("10-30");
    },
  );

  it("signed ops role still masks finance despite a finance query", async () => {
    const h = harness({
      cookieRole: "bank_ops_viewer",
      statements: [
        {
          period: "2026-10",
          status: "due",
          totals: {
            issuerPayable: { amountMinor: 98765400, currency: "TWD" },
          } as SettlementStatementRecord["totals"],
        },
      ],
    });
    const html = renderToStaticMarkup(
      await h.page("app/statements/[period]/page.tsx")(h.props()),
    );
    expect(html).toContain("••••••");
    expect(html).not.toContain("987,654");
  });
});

describe("C085 scoped contract detail", () => {
  it.each(
    roles.flatMap((role) =>
      [403, 404, 503, "timeout", undefined].map((failure) => ({
        role,
        failure,
      })),
    ),
  )(
    "$role fails closed on $failure or missing scoped data even for a known seed ID",
    async ({ role, failure }) => {
      const h = harness({ failure: failure as number | "timeout" | undefined });
      await expect(
        h.page("app/contracts/[contractId]/page.tsx")(h.props(role)),
      ).rejects.toThrow("NEXT_NOT_FOUND");
    },
  );

  it.each(contractCases)(
    "$role renders authorized $wire scoped details and aliases read-only without SSR errors",
    async ({ role, wire }) => {
      const h = harness({
        contracts: [scopedContract],
        contractWire: wire,
      });
      for (const alias of [
        "scoped-contract",
        "scoped-program",
        "scoped-code",
      ]) {
        const html = renderToStaticMarkup(
          await h.page("app/contracts/[contractId]/page.tsx")(
            h.props(role, alias),
          ),
        );
        expect(html).toContain("Scoped contract only");
        expect(html).toContain("2026-01-02");
        expect(html).toContain("2026/10/15");
        expect(html).toContain("37");
        expect(html).toContain("40");
        expect(html).toContain("96%");
        expect(html).toContain("0.0%");
        expect(html).toContain("-96.0%");
        expect(html).toContain("N/A");
        expect(html).toContain("scoped-order");
        expect(html).toContain("2026/10/14");
        expect(html).toContain("Scoped exception only");
        expect(html).toContain("BEN-****-0123");
        expect(html).not.toContain("<form");
        expect(html).not.toContain("<button");
      }
      // Both consumers receive the complete contract, including fields that
      // are not rendered, nulls, zero metrics and unchanged enum values.
      expect(
        await h.model.loadBankContractsData("tenant-contoso-001", role),
      ).toEqual({
        data: { contracts: [scopedContract] },
        degradedMessage: null,
      });
      expect(
        (await h.model.loadBankHomeSnapshot("tenant-contoso-001", role)).data
          .contracts,
      ).toEqual([scopedContract]);
    },
  );

  it.each(contractCases)(
    "$role rejects an unrelated seed ID with nonempty $wire scoped data",
    async ({ role, wire }) => {
      const h = harness({ contracts: [scopedContract], contractWire: wire });
      await expect(
        h.page("app/contracts/[contractId]/page.tsx")(h.props(role, seedId)),
      ).rejects.toThrow("NEXT_NOT_FOUND");
    },
  );
});

// The ID the tenant service builds, and the way Next hands it to the page.
const serviceContract: contracts.IssuerContractStatusRecord = {
  ...scopedContract,
  contractId: "issuer-contract:program-acme-world-elite",
  programId: "program-acme-world-elite",
  programCode: "ACME-WORLD-ELITE",
};
const detailPath = "app/contracts/[contractId]/page.tsx";
// The first render in a test compiles every page module it needs.
const COLD_RENDER_TIMEOUT_MS = 20_000;

describe("C085 contract opened from the list", () => {
  it.each(contractCases)(
    "$role opens the service ID, the Next-encoded ID and the aliases ($wire)",
    async ({ role, wire }) => {
      const h = harness({
        contracts: [
          { ...scopedContract, displayName: "Another contract" },
          serviceContract,
        ],
        contractWire: wire,
      });
      for (const id of [
        "issuer-contract%3Aprogram-acme-world-elite",
        "issuer-contract%3aprogram-acme-world-elite",
        "issuer-contract:program-acme-world-elite",
        "program-acme-world-elite",
        "acme-world-elite",
      ]) {
        const html = renderToStaticMarkup(
          await h.page(detailPath)(h.props(role, id)),
        );
        expect(html).toContain("Scoped contract only");
        expect(html).not.toContain("Another contract");
        expect(html).toContain("2026-01-02");
        expect(
          JSDOM.fragment(html)
            .querySelector(".contracts-table")
            ?.querySelectorAll("tbody tr"),
        ).toHaveLength(2);
      }
    },
    COLD_RENDER_TIMEOUT_MS,
  );

  it.each([
    ["encoded twice", "issuer-contract%253Aprogram-acme-world-elite"],
    ["malformed", "issuer-contract%3Aprogram-acme-world-elite%E0%A4%A"],
    ["another program", "issuer-contract%3Aprogram-other"],
    ["ID prefix only", "issuer-contract%3A"],
  ])("still finds nothing for an ID that is %s", async (_label, id) => {
    const h = harness({ contracts: [serviceContract] });
    await expect(
      h.page(detailPath)(h.props("bank_ops_viewer", id)),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("does not call a target without a sample breached", async () => {
    const h = harness({
      contracts: [
        {
          ...serviceContract,
          exceptions: [],
          periodAttainment: {
            ...serviceContract.periodAttainment,
            totalTrips: 0,
            completedTrips: 0,
            pickupPunctualityPercent: null,
            completionRatePercent: null,
            breachedTargets: [],
          },
        },
      ],
    });
    const html = renderToStaticMarkup(
      await h.page(detailPath)(
        h.props("bank_ops_viewer", serviceContract.contractId),
      ),
    );
    const results = Array.from(
      JSDOM.fragment(html).querySelectorAll(".contracts-table tbody tr"),
    ).map((row) => row.lastElementChild?.textContent);
    expect(results).toEqual(["N/A", "N/A"]);
    expect(html).not.toContain("Breached");
  });
});

const homeContract = (
  index: number,
  overrides: Partial<contracts.IssuerContractStatusRecord> = {},
  attainment: Partial<contracts.IssuerContractPeriodAttainment> = {},
): contracts.IssuerContractStatusRecord => ({
  ...serviceContract,
  contractId: `issuer-contract:program-${index}`,
  programId: `program-${index}`,
  displayName: `Program ${index}`,
  status: "active",
  exceptions: [],
  periodAttainment: {
    period: "2026-10",
    evaluatedAt: "2026-10-15T00:00:00+08:00",
    totalTrips: 2,
    completedTrips: 2,
    pickupPunctualityPercent: 100,
    completionRatePercent: 100,
    breachedTargets: [],
    ...attainment,
  },
  ...overrides,
});
const completionBreach = {
  completedTrips: 1,
  completionRatePercent: 50,
  breachedTargets: ["completion_rate" as const],
};
const openCases = (...reasonCodes: string[]) =>
  reasonCodes.map((reasonCode, index) => ({
    ...scopedContract.exceptions[0]!,
    exceptionId: `case-${index}`,
    orderId: `case-order-${index}`,
    reasonCode,
  }));
const homeOrder = (index: number, status = "submitted") => ({
  orderId: `order-${index}`,
  orderNo: `BK-${index}`,
  status,
  passenger: { name: "Synthetic", phone: "0900001001" },
  pickup: { address: "A", maskedAddress: null },
  dropoff: { address: "B", maskedAddress: null },
  direction: "dropoff",
  flightNo: "BR198",
  terminal: "T2",
  reservationWindowStart: "2026-10-20T03:00:00.000Z",
  createdAt: "2026-10-15T00:00:00.000Z",
});

// Loading the page modules is the slow part, so every home case shares one
// load and only swaps the API answers.
type HomeOptions = NonNullable<Parameters<typeof harness>[0]>;
const homeOptions: HomeOptions = {};
let homeHarness: ReturnType<typeof harness> | undefined;

async function readHome(
  options: HomeOptions,
  { role = "bank_ops_viewer", locale = "en" } = {},
) {
  for (const key of Object.keys(homeOptions))
    delete homeOptions[key as keyof HomeOptions];
  Object.assign(homeOptions, { contractWire: "snake", ...options });
  const h = (homeHarness ??= harness(homeOptions));
  h.connect();
  const dom = JSDOM.fragment(
    renderToStaticMarkup(
      await h.page("app/page.tsx")(h.props(role, seedId, locale)),
    ),
  );
  // Intl separates date and time with a special space in some Node versions.
  const text = (node?: Element | null) =>
    node?.textContent?.replace(/\s/g, " ") ?? null;
  const card = (selector: string) =>
    Array.from(dom.querySelectorAll(".bank-card")).find((item) =>
      item.querySelector(selector),
    );
  const upcoming = Array.from(dom.querySelectorAll(".bank-card")).find((item) =>
    /Upcoming|即將到來/.test(text(item.querySelector("h3")) ?? ""),
  );
  return {
    text: text(dom.querySelector(".bank-home")) ?? "",
    kpis: Array.from(dom.querySelectorAll(".bank-kpi")).map((item) => [
      text(item.querySelector(".bank-kpi-value")),
      text(item.querySelector(".bank-kpi-sub, .bank-kpi-delta")),
    ]),
    badge: text(card(".exception-list")?.querySelector(".bank-card-actions")),
    exceptionNote: text(card(".exception-list")?.querySelector(".empty-state")),
    exceptions: Array.from(dom.querySelectorAll(".exception")).map((item) => ({
      kind: text(item.querySelector(".exception-code")),
      title: text(item.querySelector("strong")),
      body: text(item.querySelector("p")),
      href: item.querySelector("a")?.getAttribute("href")?.split("?")[0],
    })),
    upcomingNote: text(upcoming?.querySelector(".bank-card-head p")),
    upcomingEmpty: text(upcoming?.querySelector(".empty-state")),
    upcomingRows: Array.from(upcoming?.querySelectorAll("tbody tr") ?? []).map(
      (row) => Array.from(row.querySelectorAll("td")).map(text),
    ),
    sla: Array.from(dom.querySelectorAll(".sla-row")).map((row) => [
      text(row.querySelector(".sla-value")),
      text(row.querySelector(".sla-target")),
      text(row.querySelector(".pill")),
    ]),
    degraded: (text(dom.querySelector(".bank-home")) ?? "").includes(
      "Partially degraded",
    ),
    nav: dom.querySelectorAll('a[href^="/bookings?"]').length,
  };
}

describe("R16 bank home: unknown sources, complete counts and SLA wording", () => {
  const sources = {
    contracts: [homeContract(0, { status: "breached" }, completionBreach)],
    orders: [homeOrder(0), homeOrder(1, "completed")],
  };

  it(
    "separates measured zeros from a source that did not answer",
    async () => {
      const empty = await readHome({});
      expect(empty.degraded).toBe(false);
      expect(empty.kpis[0]).toEqual([
        "0",
        "Reserved 0 · Live 0 · Done 0 · Cancelled 0",
      ]);
      expect(empty.kpis[3]).toEqual(["0", "Manual 0 · No-supply 0 · SLA 0"]);
      expect(empty.badge).toBe("0 open");
      expect(empty.exceptionNote).toBe("No open exceptions to show.");
      expect(empty.upcomingEmpty).toBe("No upcoming transfers in this period.");

      const normal = await readHome(sources);
      expect(normal.degraded).toBe(false);
      expect(normal.kpis[0]).toEqual([
        "2",
        "Reserved 1 · Live 0 · Done 1 · Cancelled 0",
      ]);
      expect(normal.kpis[3]).toEqual(["1", "Manual 0 · No-supply 0 · SLA 1"]);
      expect(normal.badge).toBe("1 open");

      const noOrders = await readHome({ ...sources, unavailable: ["orders"] });
      expect(noOrders.degraded).toBe(true);
      expect(noOrders.nav).toBe(1);
      expect(noOrders.kpis[0]).toEqual([
        "—",
        "Reserved — · Live — · Done — · Cancelled —",
      ]);
      expect(noOrders.upcomingNote).toBe("Unavailable");
      expect(noOrders.upcomingEmpty).toContain("could not be loaded");
      expect(noOrders.upcomingRows).toEqual([]);
      expect(noOrders.kpis[3]).toEqual(normal.kpis[3]);
      expect(noOrders.exceptions).toEqual(normal.exceptions);

      const noContracts = await readHome({
        ...sources,
        unavailable: ["contracts"],
      });
      expect(noContracts.degraded).toBe(true);
      expect(noContracts.kpis[3]).toEqual([
        "—",
        "Manual — · No-supply — · SLA —",
      ]);
      expect(noContracts.badge).toBe("Unavailable");
      expect(noContracts.exceptionNote).toContain("could not be loaded");
      expect(noContracts.kpis[0]).toEqual(normal.kpis[0]);
      expect(noContracts.upcomingRows).toEqual(normal.upcomingRows);

      const noUsage = await readHome({
        ...sources,
        unavailable: ["program-usage"],
      });
      expect(noUsage.kpis[0]).toEqual(normal.kpis[0]);
      expect(noUsage.kpis[3]).toEqual(normal.kpis[3]);
      expect(noUsage.text).not.toContain("/ 0 trips");
    },
    COLD_RENDER_TIMEOUT_MS,
  );

  it("names a statement outage instead of an empty statement list", async () => {
    const role = "bank_finance";
    expect((await readHome({}, { role })).text).toContain(
      "No statements match",
    );
    const outage = await readHome(
      { unavailable: ["settlement-statements"] },
      { role },
    );
    expect(outage.text).not.toContain("No statements match");
    expect(outage.text).toContain("could not be loaded");
  });

  it("shows the order number, flight and Taipei pickup time of a snake_case order, and counts every upcoming order", async () => {
    const home = await readHome({
      orders: Array.from({ length: 8 }, (_, index) => homeOrder(index)),
    });
    expect(home.upcomingNote).toContain("Next 8 ");
    expect(home.upcomingRows).toHaveLength(6);
    expect(home.upcomingRows[0]?.slice(0, 4)).toEqual([
      "BK-0",
      "Outbound",
      "BR198 · T2",
      "10/20 11:00",
    ]);
  });

  it("counts the fourth open case and keeps the preview at three", async () => {
    const reasons = ["review", "review", "review", "no_supply"];
    const home = await readHome({
      contracts: [homeContract(0, { exceptions: openCases(...reasons) })],
    });
    expect(home.kpis[3]).toEqual(["4", "Manual 3 · No-supply 1 · SLA 0"]);
    expect(home.badge).toBe("4 open");
    expect(home.exceptions).toHaveLength(3);

    // A breach the API confirmed on the same contract is one more item. The
    // open cases of that contract do not hide it.
    const breached = await readHome({
      contracts: [
        homeContract(
          0,
          { status: "breached", exceptions: openCases(...reasons) },
          completionBreach,
        ),
      ],
    });
    expect(breached.kpis[3]).toEqual(["5", "Manual 3 · No-supply 1 · SLA 1"]);
    expect(breached.badge).toBe("5 open");
  });

  it("counts four breached contracts and ignores resolved cases", async () => {
    const home = await readHome({
      contracts: [0, 1, 2, 3].map((index) =>
        homeContract(
          index,
          {
            status: "breached",
            exceptions: openCases("no_supply").map((item) => ({
              ...item,
              status: "resolved" as const,
            })),
          },
          completionBreach,
        ),
      ),
    });
    expect(home.kpis[3]).toEqual(["4", "Manual 0 · No-supply 0 · SLA 4"]);
    expect(home.badge).toBe("4 open");
    expect(home.exceptions.map((item) => item.kind)).toEqual(
      Array(3).fill("sla_breach"),
    );
  });

  it("lets finance count and open the SLA group only, wherever it sits in the list", async () => {
    const contractsWithCases = [
      homeContract(
        0,
        {
          status: "breached",
          exceptions: openCases("review", "no_supply", "manual_escalation"),
        },
        completionBreach,
      ),
    ];
    for (const [role, badge, kinds] of [
      ["bank_finance", "1 open", ["sla_breach"]],
      [
        "bank_program_admin",
        "4 open",
        ["manual_review", "no_supply", "manual_review"],
      ],
    ] as const) {
      const home = await readHome({ contracts: contractsWithCases }, { role });
      expect(home.badge).toBe(badge);
      expect(home.exceptions.map((item) => item.kind)).toEqual(kinds);
      expect(home.text.includes("case-order-0")).toBe(role !== "bank_finance");
    }
  });

  it.each(["zh", "en"])(
    "does not turn a contract without trips into a breach (%s)",
    async (locale) => {
      const home = await readHome(
        {
          contracts: [0, 1, 2, 3, 4, 5].map((index) =>
            homeContract(
              index,
              { status: "at_risk" },
              {
                totalTrips: 0,
                completedTrips: 0,
                pickupPunctualityPercent: null,
                completionRatePercent: null,
              },
            ),
          ),
        },
        { locale },
      );
      expect(home.kpis[3]?.[0]).toBe("0");
      expect(home.kpis[3]?.[1]).toMatch(/SLA 0$/);
      expect(home.exceptions).toEqual([]);
      expect(home.sla).toEqual(Array(3).fill(["N/A", "API", "N/A"]));
      expect(home.text).not.toMatch(/94\.2/);
    },
  );

  it.each([
    {
      locale: "zh",
      title: "SLA 未達 · Program 1",
      body: "2026-10 完乘率 0%，合約門檻 98%。依合約 issuer-contract:program-1 於 2026/10/15 00:00 的評估結果。",
      sla: [
        ["100%", "目標 96%", "達標"],
        ["0%", "目標 98%", "未達"],
      ],
    },
    {
      locale: "en",
      title: "SLA breach · Program 1",
      body: "2026-10: Completion rate 0%, contract target 98%. Evaluated 2026/10/15 00:00 on contract issuer-contract:program-1.",
      sla: [
        ["100%", "Target 96%", "met"],
        ["0%", "Target 98%", "breach"],
      ],
    },
  ])(
    "states the breached metric, value and target the API returned ($locale)",
    async ({ locale, title, body, sla }) => {
      const home = await readHome(
        {
          contracts: [
            homeContract(0, { status: "at_risk" }, { totalTrips: 0 }),
            homeContract(
              1,
              { status: "breached" },
              {
                totalTrips: 1,
                completedTrips: 0,
                completionRatePercent: 0,
                breachedTargets: ["completion_rate"],
              },
            ),
          ],
        },
        { locale },
      );
      expect(home.exceptions).toEqual([
        {
          kind: "sla_breach",
          title,
          body,
          href: "/contracts/issuer-contract:program-1",
        },
      ]);
      expect(home.sla.slice(0, 2)).toEqual(sla);
      expect(home.text).not.toMatch(/94\.2|95%|99%/);
    },
  );

  it("says no data when the API confirms a breach without a value", async () => {
    const home = await readHome({
      contracts: [
        homeContract(
          0,
          { status: "breached", slaTargets: [] },
          { completionRatePercent: null, breachedTargets: ["completion_rate"] },
        ),
      ],
    });
    expect(home.exceptions[0]?.body).toContain(
      "Completion rate no data, contract target no data",
    );
  });

  it("reports an open dispatch timeout without calling it a breach", async () => {
    const home = await readHome({
      contracts: [
        homeContract(0, { exceptions: openCases("acceptance_timeout") }),
      ],
    });
    expect(home.kpis[3]).toEqual(["1", "Manual 0 · No-supply 0 · SLA 1"]);
    expect(home.exceptions).toMatchObject([
      {
        kind: "sla_exception",
        title: "Open SLA case · Program 0",
        href: "/contracts/issuer-contract:program-0",
      },
    ]);
    expect(home.exceptions[0]?.body).toContain("acceptance_timeout");
    expect(home.sla[0]).toEqual(["100%", "Target 96%", "met"]);
  });

  it("weights measured contracts only and shows differing targets as a range", async () => {
    const home = await readHome({
      contracts: [
        homeContract(0, {}, { totalTrips: 3, pickupPunctualityPercent: 100 }),
        homeContract(
          1,
          {
            slaTargets: [
              {
                metric: "pickup_punctuality",
                thresholdPercent: 90,
                comparator: "gte",
                window: "current_period",
              },
            ],
          },
          { totalTrips: 1, completedTrips: 0, pickupPunctualityPercent: 92 },
        ),
        homeContract(2, {}, { pickupPunctualityPercent: null }),
      ],
    });
    expect(home.sla[0]).toEqual(["98%", "Target 90–96%", "met"]);
    expect(home.kpis[2]).toEqual(["98%", "Target 90–96%"]);
  });
});
