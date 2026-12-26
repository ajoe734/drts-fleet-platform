// The invoice step of the four journeys below the browser: the tenant page's
// own action, the real API client, and the API's controller and service. The
// same cases run on two API instances over PostgreSQL when DATABASE_URL is set.
import { randomUUID } from "node:crypto";
import type { TenantInvoiceRecord } from "@drts/contracts";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth/auth.types";
import { DatabaseService } from "../../../apps/api/src/common/db";
import { InMemoryDocumentArtifactStore } from "../../../apps/api/src/common/document-artifacts";
import { SnakeCaseExceptionFilter } from "../../../apps/api/src/common/snake-case.exception-filter";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementController } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.controller";
import { BillingSettlementRepository } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.repository";
import { BillingSettlementService } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { generateInvoiceFromBilling } from "../../../apps/tenant-console-web/app/billing/actions";
import { createTenantBearerClient } from "../../../packages/api-client/src/index";
import {
  createTurns,
  expectEachTripBilledOnce,
} from "../../e2e/pax-review-normal-partner-journey";
import {
  REQUIRED_CASES,
  type CaseId,
} from "../../e2e/shared-dev-noncore-journey/evidence";

const page = vi.hoisted(() => ({ session: vi.fn(), revalidate: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: page.revalidate }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("../../../apps/tenant-console-web/lib/api-client", () => ({
  getTenantClient: vi.fn(),
  getTenantSession: page.session,
  createTenantBearerClientFromSession: (session: {
    accessToken: string;
    tenantId: string;
  }) =>
    createTenantBearerClient(
      "https://api.example.test",
      session.accessToken,
      session.tenantId,
    ),
}));
vi.mock("../../../apps/tenant-console-web/lib/server-locale", () => ({
  getServerLocale: async () => "en",
}));

type Trip = { orderId: string; completedAt: string; amountMinor: number };
type Instance = {
  service: BillingSettlementService;
  api: BillingSettlementController;
  store: InMemoryDocumentArtifactStore;
  notices: ReturnType<typeof vi.spyOn>;
  repository: BillingSettlementRepository | undefined;
};

/** Taipei wall clock of each completion; the tour ends on the next day. */
const COMPLETIONS: Record<CaseId, string[]> = {
  airport_pickup: ["2026-10-14T09:12:33.417"],
  airport_dropoff: ["2026-10-15T17:40:05.000"],
  travel_single: ["2026-10-16T11:05:59.999"],
  travel_group: [
    "2026-10-20T23:59:59.998",
    "2026-10-20T23:59:59.999",
    "2026-10-21T00:00:00.000",
    "2026-10-21T00:00:00.001",
  ],
};
const utc = (taipei: string) => new Date(`${taipei}+08:00`).toISOString();
const shift = (taipei: string, ms: number) =>
  new Date(Date.parse(`${taipei}Z`) + ms).toISOString().slice(0, -1);

/** One connection pool per API instance, for the whole file. */
const databases: DatabaseService[] = [];
afterAll(() =>
  Promise.all(databases.map((database) => database.onModuleDestroy())),
);

describe.each([
  { name: "one API instance in memory", postgres: false },
  { name: "two API instances on PostgreSQL", postgres: true },
])("tenant invoice of finished trips, $name", ({ postgres }) => {
  describe.skipIf(postgres && !process.env.DATABASE_URL)("billing", () => {
    let tenantId: string;
    let instances: Instance[];
    let identity: BootstrapRequestIdentity;
    /** Which instance answers the next request, in turn. */
    let turn: number;
    let answers: number[];

    function instance(index = 0): Instance {
      const audit = new AuditNotificationService();
      const store = new InMemoryDocumentArtifactStore();
      const repository = postgres
        ? new BillingSettlementRepository(
            (databases[index] ??= new DatabaseService()),
          )
        : undefined;
      const service = new BillingSettlementService(
        audit,
        repository,
        undefined,
        undefined,
        store,
      );
      return {
        service,
        api: new BillingSettlementController(service),
        store,
        notices: vi.spyOn(audit, "recordNotification"),
        repository,
      };
    }

    /** A completed order, stored or reported the way dispatch does it. */
    async function complete(
      caseId: CaseId,
      taipei: string,
      amountMinor = 120_000,
      owner = tenantId,
    ): Promise<Trip> {
      const orderId = randomUUID();
      const completedAt = utc(taipei);
      const fare = { currency: "NTD", amountMinor };
      const facts = {
        orderId,
        tenantId: owner,
        orderSource: "partner_booking",
        serviceBucket: "business_dispatch",
        businessDispatchSubtype: caseId.startsWith("travel_")
          ? "travel_agency_transfer"
          : "credit_card_airport_transfer",
        partnerId: `partner-${owner}`,
      };
      if (!postgres) {
        await instances[0]!.service.handleOwnedMobilityTripCompleted({
          ...facts,
          driverId: "driver-noncore",
          completedAt,
          grossEarning: fare,
        } as never);
        return { orderId, completedAt, amountMinor };
      }
      await databases[0]!.query(
        `INSERT INTO ops.phase1_owned_orders (
           order_id, order_no, status, order_source, service_bucket,
           dispatch_semantics, created_at, updated_at, record
         ) VALUES ($1, $2, 'completed', 'partner_booking',
           'business_dispatch', 'reservation', $3, $3, $4::jsonb)`,
        [
          orderId,
          `SIM-${orderId.slice(0, 12)}`,
          completedAt,
          JSON.stringify({
            ...facts,
            status: "completed",
            quotedFare: fare,
            updatedAt: completedAt,
          }),
        ],
      );
      await databases[0]!.query(
        `INSERT INTO ops.phase1_driver_tasks (
           task_id, order_id, dispatch_job_id, assignment_id, status,
           created_at, updated_at, record
         ) VALUES ($1, $2, $3, $4, 'completed', $5, $5, $6::jsonb)`,
        [
          `task-${orderId}`,
          orderId,
          `job-${orderId}`,
          `assignment-${orderId}`,
          completedAt,
          JSON.stringify({
            taskId: `task-${orderId}`,
            orderId,
            driverId: "driver-noncore",
            status: "completed",
            fare,
            completedAt,
          }),
        ],
      );
      return { orderId, completedAt, amountMinor };
    }

    const submit = (periodStart: string, periodEnd: string) => {
      const data = new FormData();
      data.set("periodStart", periodStart);
      data.set("periodEnd", periodEnd);
      return generateInvoiceFromBilling(data);
    };

    /** The tenant's register, as each instance gives it after a reload. */
    async function register(): Promise<TenantInvoiceRecord[]> {
      const lists = await Promise.all(
        instances.map(({ api }) =>
          api.listTenantInvoices(tenantId, undefined, {
            ...identity,
            tenantId,
            scopes: ["tenant:billing:read"],
          }),
        ),
      );
      const [first, ...others] = lists.map(({ data }) =>
        [...data.items].sort((a, b) => a.invoiceId.localeCompare(b.invoiceId)),
      );
      for (const other of others)
        expect(other.map((item) => item.invoiceId)).toEqual(
          first!.map((item) => item.invoiceId),
        );
      return first!;
    }
    const billed = (invoices: TenantInvoiceRecord[]) =>
      invoices.flatMap(({ lines }) => lines.map(({ orderId }) => orderId));
    const ids = (trips: Trip[]) => trips.map(({ orderId }) => orderId).sort();
    const noticeCount = () =>
      instances.reduce(
        (sum, { notices }) => sum + notices.mock.calls.length,
        0,
      );

    beforeEach(() => {
      page.revalidate.mockReset();
      tenantId = `tenant-noncore-${randomUUID()}`;
      instances = postgres ? [instance(0), instance(1)] : [instance()];
      identity = {
        realm: "tenant",
        tenantId,
        actorId: "noncore-tenant-admin",
        scopes: ["tenant:billing:read", "tenant:billing:write"],
      } as unknown as BootstrapRequestIdentity;
      turn = 0;
      answers = [];
      page.session.mockResolvedValue({ accessToken: "unit", tenantId });
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        expect(url).toBe(
          "https://api.example.test/api/tenant/invoices/generate",
        );
        const { api } = instances[turn++ % instances.length]!;
        try {
          const body = await api.generateTenantInvoice(
            JSON.parse(String(init.body)),
            new Headers(init.headers).get("x-tenant-id") ?? undefined,
            undefined,
            identity,
          );
          answers.push(201);
          return Response.json(deepToSnakeCase(body), { status: 201 });
        } catch (error) {
          let refusal!: Response;
          const reply = {
            status: (status: number) => ({
              json: (body: unknown) => {
                answers.push(status);
                refusal = Response.json(body, { status });
              },
            }),
          };
          new SnakeCaseExceptionFilter().catch(error, {
            switchToHttp: () => ({ getResponse: () => reply }),
          } as never);
          return refusal;
        }
      });
    });
    afterEach(async () => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      if (!postgres) return;
      await databases[0]!.query(
        `WITH gone AS (
           DELETE FROM ops.phase1_owned_orders
            WHERE record->>'tenantId' LIKE $1 RETURNING order_id
         ), tasks AS (
           DELETE FROM ops.phase1_driver_tasks
            WHERE order_id IN (SELECT order_id FROM gone)
         )
         DELETE FROM billing.phase1_tenant_invoices WHERE tenant_id LIKE $1`,
        [`${tenantId}%`],
      );
    });

    it.each(REQUIRED_CASES)(
      "%s: one invoice with every order, its amounts and a stored PDF",
      async (caseId) => {
        const times = COMPLETIONS[caseId];
        const trips: Trip[] = [];
        for (const [index, time] of times.entries())
          trips.push(await complete(caseId, time, 120_000 + index));
        // A period of one instant is refused, so the page asks 1 ms further.
        const end = times.length > 1 ? times.at(-1)! : shift(times[0]!, 1);
        const issued = await submit(times[0]!, end);
        expect(issued).toMatchObject({ ok: true });
        if (!issued.ok) return;
        const [invoice, ...others] = await register();
        expect(others).toEqual([]);
        expect(issued.href).toBe(`/invoices?invoiceId=${invoice!.invoiceId}`);
        expect(invoice).toMatchObject({
          tenantId,
          periodStart: utc(times[0]!),
          periodEnd: utc(end),
          amount: {
            amountMinor: trips.reduce((sum, trip) => sum + trip.amountMinor, 0),
          },
        });
        expect(
          Object.fromEntries(
            invoice!.lines.map((line) => [
              line.orderId,
              line.amount.amountMinor,
            ]),
          ),
        ).toEqual(
          Object.fromEntries(
            trips.map((trip) => [trip.orderId, trip.amountMinor]),
          ),
        );
        const files = await Promise.all(
          instances.map(({ store }) =>
            store.get("tenant-invoice", invoice!.invoiceId),
          ),
        );
        const file = files.find(Boolean)!;
        expect(file.bytes.subarray(0, 5).toString()).toBe("%PDF-");
        expect(
          new URL(invoice!.artifactUrl!, "https://x.test").searchParams.get(
            "manifest_hash",
          ),
        ).toBe(file.record.sha256);
      },
    );

    it("counts both ends of the period to the millisecond", async () => {
      const time = COMPLETIONS.airport_pickup[0]!;
      const trip = await complete("airport_pickup", time);
      const besideTheTrip = async () => {
        for (const [from, to] of [
          [-1_000, -1],
          [1, 1_000],
        ])
          expect(
            await submit(shift(time, from!), shift(time, to!)),
          ).toMatchObject({ ok: false, refusalCode: "VALIDATION_ERROR" });
      };
      await besideTheTrip();
      expect(await register()).toEqual([]);
      expect(
        await submit(shift(time, -1_000), shift(time, 1_000)),
      ).toMatchObject({ ok: true });
      // Each of these shares one end with that invoice, but is not its period.
      await besideTheTrip();
      expect(billed(await register())).toEqual([trip.orderId]);
    });

    it.each([
      ["ends", -1, 0],
      ["starts", 0, 1],
    ])("bills a trip that the period %s on", async (_name, from, to) => {
      const time = COMPLETIONS.airport_pickup[0]!;
      const trip = await complete("airport_pickup", time);
      expect(await submit(shift(time, from), shift(time, to))).toMatchObject({
        ok: true,
      });
      expect(billed(await register())).toEqual([trip.orderId]);
    });

    it("bills a tour across the Taipei month end once, each trip in its own month", async () => {
      const october = [
        await complete("travel_group", "2026-10-31T23:10:00.000"),
        await complete("travel_group", "2026-10-31T23:59:59.999"),
      ];
      const november = [
        await complete("travel_group", "2026-11-01T00:00:00.000"),
        await complete("travel_group", "2026-11-01T01:20:00.000"),
      ];
      for (const [start, end] of [
        ["2026-10-01T00:00", "2026-10-31T23:59:59.999"],
        ["2026-11-01T00:00", "2026-11-30T23:59:59.999"],
      ])
        expect(await submit(start!, end!)).toMatchObject({ ok: true });
      const invoices = await register();
      const of = (start: string) =>
        billed(
          invoices.filter(({ periodStart }) => periodStart === utc(start)),
        );
      expect(of("2026-10-01T00:00").sort()).toEqual(ids(october));
      expect(of("2026-11-01T00:00").sort()).toEqual(ids(november));
    });

    it("answers the same period with the same invoice, on any instance", async () => {
      const time = COMPLETIONS.travel_single[0]!;
      const trip = await complete("travel_single", time);
      const files = instances.map(({ store }) => vi.spyOn(store, "put"));
      const results = [];
      for (let count = 0; count < 3; count += 1)
        results.push(await submit(time, shift(time, 1)));
      const invoices = await register();
      expect(billed(invoices)).toEqual([trip.orderId]);
      for (const result of results)
        expect(result).toMatchObject({
          ok: true,
          invoiceId: invoices[0]!.invoiceId,
        });
      // Only the first request may make a PDF.
      expect(files.flatMap(({ mock }) => mock.calls)).toHaveLength(1);
      expect(noticeCount()).toBe(1);
    });

    /**
     * Holds every PDF until this many are asked for: by then each request has
     * seen the trips as unbilled. Returns how many were asked for in total.
     */
    function holdPdfs(count: number) {
      let asked = 0;
      let release!: () => void;
      const together = new Promise<void>((resolve) => (release = resolve));
      for (const { store } of instances) {
        const put = store.put.bind(store);
        vi.spyOn(store, "put").mockImplementation(async (command) => {
          if (++asked === count) release();
          await together;
          return put(command);
        });
      }
      return () => asked;
    }

    /** No trip twice, and every invoice adds up to its own lines. */
    function expectBilledOnce(invoices: TenantInvoiceRecord[], trips: Trip[]) {
      expect(billed(invoices).sort()).toEqual(ids(trips));
      const fare = new Map(trips.map((trip) => [trip.orderId, trip]));
      for (const { lines, amount } of invoices) {
        for (const line of lines)
          expect(line.amount.amountMinor).toBe(
            fare.get(line.orderId)!.amountMinor,
          );
        expect(amount.amountMinor).toBe(
          lines.reduce((sum, line) => sum + line.amount.amountMinor, 0),
        );
      }
    }
    const alreadyBilled = {
      ok: false,
      refusalCode: "VALIDATION_ERROR",
      message: expect.stringContaining("already on an invoice"),
    };

    it.each([
      ["a later end", [0, 1], [0, 60_000]],
      ["an earlier start", [0, 1], [-60_000, 1]],
      ["a longer period on both sides", [0, 1], [-60_000, 60_000]],
      ["a shorter period", [-60_000, 60_000], [0, 1]],
      ["a period that starts on the same millisecond", [-1_000, 0], [0, 1_000]],
      ["a period that ends on the same millisecond", [0, 1_000], [-1_000, 0]],
    ])(
      "does not bill a trip again when it is sent with %s",
      async (_name, first, second) => {
        const time = COMPLETIONS.travel_single[0]!;
        const trip = await complete("travel_single", time);
        const send = ([from, to]: number[]) =>
          submit(shift(time, from!), shift(time, to!));
        const issued = await send(first);
        expect(issued).toMatchObject({ ok: true });
        page.revalidate.mockReset();
        const files = instances.map(({ store }) => vi.spyOn(store, "put"));
        // Once per instance: the one that did not issue it has to know as well.
        for (let turns = instances.length; turns > 0; turns -= 1)
          expect(await send(second)).toMatchObject(alreadyBilled);
        expect(page.revalidate).not.toHaveBeenCalled();
        expect(files.flatMap(({ mock }) => mock.calls)).toEqual([]);
        // The period that did bill it still gives its invoice.
        expect(await send(first)).toEqual(issued);
        const invoices = await register();
        expect(invoices).toHaveLength(1);
        expectBilledOnce(invoices, [trip]);
        expect(noticeCount()).toBe(1);
      },
    );

    it("bills only the new trips of a period that overlaps an invoice", async () => {
      const [first, second, third, fourth] = COMPLETIONS.travel_group;
      const early = [
        await complete("travel_group", first!, 110_000),
        await complete("travel_group", second!, 120_000),
      ];
      expect(await submit(first!, second!)).toMatchObject({ ok: true });
      const late = [
        await complete("travel_group", third!, 130_000),
        await complete("travel_group", fourth!, 0),
      ];
      const issued = await submit(first!, fourth!);
      const invoices = await register();
      expect(invoices).toHaveLength(2);
      const wider = invoices.find(
        ({ periodEnd }) => periodEnd === utc(fourth!),
      );
      expect(issued).toMatchObject({ ok: true, invoiceId: wider!.invoiceId });
      expect(wider).toMatchObject({
        periodStart: utc(first!),
        amount: { amountMinor: 130_000 },
      });
      expect(billed([wider!]).sort()).toEqual(ids(late));
      expectBilledOnce(invoices, [...early, ...late]);
      expect(await submit(third!, fourth!)).toMatchObject(alreadyBilled);
      expect(await register()).toHaveLength(2);
    });

    it("bills once when four requests with different ends really overlap", async () => {
      const time = COMPLETIONS.airport_pickup[0]!;
      const trip = await complete("airport_pickup", time);
      const asked = holdPdfs(4);
      const results = await Promise.all(
        [1, 2, 3, 4].map((end) => submit(time, shift(time, end))),
      );
      expect(asked()).toBe(4);
      expect([...answers].sort()).toEqual([201, 400, 400, 400]);
      const invoices = await register();
      expect(invoices).toHaveLength(1);
      expectBilledOnce(invoices, [trip]);
      expect(results.filter(({ ok }) => ok)).toMatchObject([
        { invoiceId: invoices[0]!.invoiceId },
      ]);
      for (const result of results.filter(({ ok }) => !ok))
        expect(result).toMatchObject(alreadyBilled);
      expect(noticeCount()).toBe(1);
    });

    it("bills a shared trip once and every other trip when two periods race", async () => {
      const [first, second, third, fourth] = COMPLETIONS.travel_group;
      const trips = [
        await complete("travel_group", first!, 110_000),
        await complete("travel_group", second!, 120_000),
        await complete("travel_group", third!, 130_000),
        await complete("travel_group", fourth!, 140_000),
      ];
      const asked = holdPdfs(2);
      const results = await Promise.all([
        submit(first!, third!),
        submit(second!, fourth!),
      ]);
      // The loser makes its PDF again, now without the trips it lost.
      expect(asked()).toBe(3);
      expect(answers).toEqual([201, 201]);
      const invoices = await register();
      expect(invoices.map(({ invoiceId }) => invoiceId).sort()).toEqual(
        results.map((result) => result.ok && result.invoiceId).sort(),
      );
      expectBilledOnce(invoices, trips);
      expect(noticeCount()).toBe(2);
      for (const { invoiceId, artifactUrl } of invoices) {
        const files = await Promise.all(
          instances.map(({ store }) => store.get("tenant-invoice", invoiceId)),
        );
        expect(
          new URL(artifactUrl!, "https://x.test").searchParams.get(
            "manifest_hash",
          ),
        ).toBe(files.find(Boolean)!.record.sha256);
      }
    });

    it("gives the invoice that the same period got between its two looks", async () => {
      const time = COMPLETIONS.airport_dropoff[0]!;
      const trip = await complete("airport_dropoff", time);
      const service = instances[0]!.service as unknown as {
        findInvoicedOrderIds(...of: unknown[]): Promise<Set<string>>;
      };
      const look = service.findInvoicedOrderIds.bind(service);
      let between: unknown;
      // This request has seen no invoice for its period; now one is issued.
      vi.spyOn(service, "findInvoicedOrderIds").mockImplementationOnce(
        async (...of) => {
          between = await submit(time, shift(time, 1));
          return look(...of);
        },
      );
      const result = await submit(time, shift(time, 1));
      expect(between).toMatchObject({ ok: true });
      expect(result).toEqual(between);
      expectBilledOnce(await register(), [trip]);
      expect(noticeCount()).toBe(1);
    });

    it("bills once when four requests for one period really overlap", async () => {
      const [start, end] = [
        COMPLETIONS.travel_group[0]!,
        COMPLETIONS.travel_group.at(-1)!,
      ];
      const trips = [
        await complete("travel_group", start),
        await complete("travel_group", end),
      ];
      const asked = holdPdfs(4);
      const results = await Promise.all(
        [1, 2, 3, 4].map(() => submit(start, end)),
      );
      expect(asked()).toBe(4);
      expect(answers).toEqual([201, 201, 201, 201]);
      const invoices = await register();
      expect(billed(invoices).sort()).toEqual(ids(trips));
      expect(
        new Set(results.map((result) => result.ok && result.invoiceId)),
      ).toEqual(new Set([invoices[0]!.invoiceId]));
      expect(noticeCount()).toBe(1);
    });

    it.each([
      [
        "no finished trip",
        400,
        "VALIDATION_ERROR",
        (time: string) => [shift(time, 60_000), shift(time, 120_000)],
      ],
      [
        "a period that is still open",
        400,
        "VALIDATION_ERROR",
        (time: string) => [time, "2999-01-01T00:00"],
      ],
      [
        "a period that ends before it starts",
        400,
        "VALIDATION_ERROR",
        (time: string) => [time, shift(time, -1)],
      ],
    ] as const)(
      "shows no success for %s",
      async (_name, status, code, period) => {
        const time = COMPLETIONS.airport_dropoff[0]!;
        await complete("airport_dropoff", time);
        const [start, end] = period(time);
        expect(await submit(start!, end!)).toMatchObject({
          ok: false,
          refusalCode: code,
        });
        expect(answers).toEqual([status]);
        expect(await register()).toEqual([]);
        expect(page.revalidate).not.toHaveBeenCalled();
      },
    );

    it("bills nothing for another tenant or without the billing permission", async () => {
      const time = COMPLETIONS.airport_dropoff[0]!;
      const period = [time, shift(time, 1)] as const;
      const trip = await complete("airport_dropoff", time);
      const other = `${tenantId}-other`;
      const allowed = identity;

      identity = { ...allowed, scopes: ["tenant:billing:read"] } as never;
      expect(await submit(...period)).toMatchObject({
        ok: false,
        refusalCode: "INVOICE_ACCESS_DENIED",
      });
      identity = { ...allowed, tenantId: other } as never;
      expect(await submit(...period)).toMatchObject({
        ok: false,
        refusalCode: "TENANT_SCOPE_MISMATCH",
      });
      // The other tenant's own session: allowed, but none of these trips.
      page.session.mockResolvedValue({ accessToken: "unit", tenantId: other });
      expect(await submit(...period)).toMatchObject({
        ok: false,
        refusalCode: "VALIDATION_ERROR",
      });
      expect(answers).toEqual([403, 403, 400]);
      expect(await register()).toEqual([]);

      identity = allowed;
      page.session.mockResolvedValue({ accessToken: "unit", tenantId });
      expect(await submit(...period)).toMatchObject({ ok: true });
      expect(billed(await register())).toEqual([trip.orderId]);
    });

    it("shows a failed PDF as a failure and bills once afterwards", async () => {
      const time = COMPLETIONS.airport_pickup[0]!;
      const trip = await complete("airport_pickup", time);
      for (const { store } of instances)
        vi.spyOn(store, "put").mockRejectedValueOnce(new Error("no storage"));
      for (let turns = instances.length; turns > 0; turns -= 1)
        expect(await submit(time, shift(time, 1))).toMatchObject({ ok: false });
      expect(await register()).toEqual([]);
      expect(page.revalidate).not.toHaveBeenCalled();
      expect(await submit(time, shift(time, 1))).toMatchObject({ ok: true });
      expect(billed(await register())).toEqual([trip.orderId]);
    });

    it.runIf(postgres)(
      "never reports an invoice that the database did not keep",
      async () => {
        const time = COMPLETIONS.airport_pickup[0]!;
        const trip = await complete("airport_pickup", time);
        const period = [time, shift(time, 1)] as const;
        for (const { repository } of instances)
          vi.spyOn(repository!, "persistChanges").mockRejectedValueOnce(
            new Error("connection lost"),
          );
        for (let turns = instances.length; turns > 0; turns -= 1)
          expect(await submit(...period)).toMatchObject({ ok: false });
        expect(answers).toEqual([500, 500]);
        expect(page.revalidate).not.toHaveBeenCalled();
        const results = [await submit(...period), await submit(...period)];
        const invoices = await register();
        expect(billed(invoices)).toEqual([trip.orderId]);
        for (const result of results)
          expect(result).toMatchObject({
            ok: true,
            invoiceId: invoices[0]!.invoiceId,
          });
        expect(noticeCount()).toBe(1);
      },
    );
  });
});

// The six-vehicle tour of ui-shared-order-e2e: five trips finish together and
// share one invoice, the held-back sixth is billed afterwards.
describe("the hosted tour's own invoice check", () => {
  const fare = (amountMinor: number) => ({ currency: "NTD", amountMinor });
  const trips = [1, 2, 3, 4, 5, 6].map((n) => ({
    invoiceId: n === 6 ? "invoice-last" : "invoice-shared",
    orderId: `order-${n}`,
    line: { amount: fare(100_000 + n) },
  }));
  const line = ({ orderId, line: own }: (typeof trips)[number]) => ({
    orderId,
    ...own,
  });
  const shared = {
    invoiceId: "invoice-shared",
    lines: trips.slice(0, 5).map(line),
  };
  const last = { invoiceId: "invoice-last", lines: [line(trips[5]!)] };

  it("accepts six trips that are each on their own invoice once", () => {
    expect(() => expectEachTripBilledOnce([shared, last], trips)).not.toThrow();
  });

  it.each([
    ["a trip on a second invoice", [shared, last, { ...last, invoiceId: "x" }]],
    [
      "a trip twice on one invoice",
      [{ ...shared, lines: [...shared.lines, shared.lines[0]!] }, last],
    ],
    [
      "a trip on no invoice",
      [{ ...shared, lines: shared.lines.slice(1) }, last],
    ],
    ["a missing invoice", [shared]],
    [
      "a trip on another trip's invoice",
      [
        { ...shared, lines: shared.lines.slice(1) },
        { ...last, lines: [...last.lines, shared.lines[0]!] },
      ],
    ],
    [
      "a wrong fare",
      [shared, { ...last, lines: [{ ...last.lines[0]!, amount: fare(1) }] }],
    ],
  ])("refuses %s", (_name, invoices) => {
    expect(() => expectEachTripBilledOnce(invoices, trips)).toThrow();
  });

  it("lets one vehicle at a time ask for the shared invoice, also after a failure", async () => {
    const inTurn = createTurns();
    const seen: string[] = [];
    const ask = (name: string, fails = false) =>
      inTurn(async () => {
        seen.push(`${name} starts`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.push(`${name} ends`);
        if (fails) throw new Error(name);
        return name;
      });
    const outcomes = await Promise.allSettled([
      ask("one"),
      ask("two", true),
      ask("three"),
    ]);
    expect(outcomes.map(({ status }) => status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
    ]);
    expect(seen).toEqual(
      ["one", "two", "three"].flatMap((name) => [
        `${name} starts`,
        `${name} ends`,
      ]),
    );
  });
});
