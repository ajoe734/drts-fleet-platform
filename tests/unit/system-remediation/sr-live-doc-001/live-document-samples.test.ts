import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buffer, text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  toApiListData,
  toApiSuccessEnvelope,
} from "../../../../apps/api/src/common/api-envelope";
import { InMemoryDocumentArtifactStore } from "../../../../apps/api/src/common/document-artifacts";
import type { BootstrapRequestIdentity } from "../../../../apps/api/src/common/auth/auth.types";
import { SnakeCaseExceptionFilter } from "../../../../apps/api/src/common/snake-case.exception-filter";
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementController } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.controller";
import { BillingSettlementService } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { ControlledDownloadController } from "../../../../apps/api/src/modules/controlled-download/controlled-download.controller";
import { IncidentService } from "../../../../apps/api/src/modules/incident/incident.service";
import { PlatformAdminService } from "../../../../apps/api/src/modules/platform-admin/platform-admin.service";
import { ReportingFilingService } from "../../../../apps/api/src/modules/reporting-filing/reporting-filing.service";
import {
  sha256Hex,
  TENANT_ACCEPTANCE_IDENTITY,
  TENANT_SESSION_ENV_KEY,
  type FetchLike,
} from "../../../e2e/system-remediation/sr-live-doc-001/live-document-runner";
import {
  EXPIRY_MARGIN_MS,
  MAX_GENERATE_MS,
  MAX_WAIT_MS,
  resolveSignedLink,
  runDocumentSamples,
  waitUntil,
  // @ts-expect-error -- TS7016: no declaration file for live-document-samples.mjs
} from "../../../e2e/system-remediation/sr-live-doc-001/live-document-samples.mjs";

const repoRoot = resolve(__dirname, "../../../..");
const MINUTE = 60_000;
const START = Date.parse("2026-12-24T08:00:00.000Z");
const CANDIDATE = "a".repeat(40);
const TENANT = TENANT_ACCEPTANCE_IDENTITY.tenantId;
const OTHER_TENANT = "10000000-0000-0000-0000-000000000202";

const API = "https://api.example.invalid";
const TENANT_CONSOLE = "https://tenant.example.invalid";
const PLATFORM_ADMIN = "https://platform.example.invalid";
const INVOICES = `${TENANT_CONSOLE}/control-plane-proxy/tenant/invoices`;
const PLACARDS = `${PLATFORM_ADMIN}/control-plane-proxy/platform-admin/placards`;
const REPORTS = `${PLATFORM_ADMIN}/control-plane-proxy/reports/jobs`;
const API_INVOICES = `${API}/api/tenant/invoices`;
const GENERATE = `${API_INVOICES}/generate`;
const SERVICES: [string, string][] = [
  ["Tenant console (invoice list)", INVOICES],
  ["Platform admin console (placard list)", PLACARDS],
  ["Platform admin console (report list)", REPORTS],
];

const SECRETS = {
  [TENANT_SESSION_ENV_KEY]: "tenant-session.payload.signature",
  SR_LIVE_DOC_ID_TOKEN_TENANT: "google-token-for-tenant-console",
  SR_LIVE_DOC_ID_TOKEN_PLATFORM: "google-token-for-platform-admin",
  SR_LIVE_DOC_ID_TOKEN_API: "google-token-for-api",
};

/** What the registered tenant_admin session gives the API's own guards. */
const TENANT_ADMIN = {
  realm: "tenant",
  tenantId: TENANT,
  actorId: TENANT_ACCEPTANCE_IDENTITY.actorId,
  scopes: ["tenant:billing:read", "tenant:billing:write"],
} as BootstrapRequestIdentity;

describe("DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-4: document samples", () => {
  let root: string;
  let billing: BillingSettlementService;
  let platformAdmin: PlatformAdminService;
  let controller: ControlledDownloadController;
  let billingApi: BillingSettlementController;
  let identity: BootstrapRequestIdentity;
  // What each list returns. The bodies come from the product services; a test
  // may change one, or replace the whole response.
  let lists: Record<string, () => Promise<unknown>>;
  let change: (url: string, items: any[]) => void;
  let respond: (url: string) => Response | undefined;
  let calls: { url: string; init: RequestInit }[];
  let slept: number[];
  let output: string[];

  const envFile = () => join(root, "github-env");
  const logFile = () => join(root, "execution-log.txt");
  const written = () =>
    existsSync(envFile()) ? readFileSync(envFile(), "utf8") : "";
  const invoiceLink = () => billing.listTenantInvoices(TENANT)[0]!.artifactUrl!;
  const placardLink = async () =>
    (await platformAdmin.listPlacardVersions())[0]!.downloadMetadata!
      .downloadUrl;

  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const replaced = respond(url);
    if (replaced) return replaced;
    if (url.startsWith(API)) return callBillingApi(url, init);
    const body = deepToSnakeCase(
      toApiSuccessEnvelope(await lists[url]!()),
    ) as any;
    change(url, body.data.items);
    return Response.json(body, {
      headers: { "x-drts-candidate-sha": CANDIDATE },
    });
  }) as unknown as FetchLike;

  /** The product's controller, guards and error format, without the network. */
  async function callBillingApi(url: string, init: RequestInit) {
    const headers = { "x-drts-candidate-sha": CANDIDATE };
    const tenantId = new Headers(init.headers).get("x-tenant-id") ?? undefined;
    try {
      const body =
        url === GENERATE
          ? await billingApi.generateTenantInvoice(
              JSON.parse(String(init.body)),
              tenantId,
              undefined,
              identity,
            )
          : await billingApi.listTenantInvoices(tenantId, undefined, identity);
      return Response.json(deepToSnakeCase(body), {
        status: url === GENERATE ? 201 : 200,
        headers,
      });
    } catch (error) {
      let response!: Response;
      const reply = {
        status: (status: number) => ({
          json: (body: unknown) =>
            void (response = Response.json(body, { status, headers })),
        }),
      };
      new SnakeCaseExceptionFilter().catch(error, {
        switchToHttp: () => ({ getResponse: () => reply }),
      } as any);
      return response;
    }
  }

  /** One finished trip, reported the way the dispatch module reports it. */
  const completeTrip = (completedAt: string, tenantId: string = TENANT) =>
    billing.handleOwnedMobilityTripCompleted({
      tenantId,
      driverId: "drv-demo-001",
      orderId: `order-${tenantId}-${completedAt}`,
      completedAt,
      grossEarning: { currency: "NTD", amountMinor: 120_000 },
      orderSource: "portal",
      serviceBucket: "business_dispatch",
      businessDispatchSubtype: "enterprise_dispatch",
    } as any);

  /** A tenant that has these trips and no invoice. */
  async function startWithoutInvoice(...trips: string[]) {
    await createProduct({ invoiced: false });
    for (const completedAt of trips) await completeTrip(completedAt);
  }
  /** The months of the generate requests, in the order they were sent. */
  const askedMonths = () =>
    calls
      .filter(({ url }) => url === GENERATE)
      .map(({ init }) => JSON.parse(String(init.body)).periodStart.slice(0, 7));

  const run = (sleep?: (ms: number) => Promise<void>) =>
    runDocumentSamples({
      now: Date.now,
      sleep:
        sleep ??
        (async (ms: number) => {
          slept.push(ms);
          vi.setSystemTime(Date.now() + ms);
        }),
      fetchImpl,
    }) as Promise<number>;

  /** Follows a link through the product's download controller. */
  async function download(link: string) {
    const url = new URL(resolveSignedLink(link, API));
    const [kind, subjectId] = url.pathname
      .replace("/api/downloads/", "")
      .split("/")
      .map(decodeURIComponent) as [string, string];
    const query = (name: string) => url.searchParams.get(name) ?? undefined;
    try {
      const file = await controller.resolve(
        kind,
        subjectId,
        query("signed_at"),
        query("expires_at"),
        query("key_id"),
        query("manifest_hash"),
        query("sig"),
        query("sig_v"),
      );
      return {
        status: 200,
        sha256: sha256Hex(await buffer(file.getStream())),
        manifestHash: query("manifest_hash"),
      };
    } catch (error: any) {
      return {
        status: error.getStatus(),
        code: error.getResponse().error.code,
      };
    }
  }

  async function createProduct({ invoiced = true } = {}) {
    const audit = new AuditNotificationService();
    const store = new InMemoryDocumentArtifactStore();
    billing = new BillingSettlementService(
      audit,
      undefined,
      undefined,
      undefined,
      store,
    );
    platformAdmin = new PlatformAdminService(
      audit,
      undefined,
      undefined,
      store,
    );
    controller = new ControlledDownloadController(store);
    billingApi = new BillingSettlementController(billing);
    if (invoiced) {
      await completeTrip("2026-03-05T09:40:00.000Z");
      await billing.generateTenantInvoice(TENANT, {
        tenantId: TENANT,
        periodStart: "2026-03-01T00:00:00Z",
        periodEnd: "2026-03-31T23:59:59Z",
      });
    }

    const incidents = new IncidentService(audit);
    incidents.createIncident({
      title: "Synthetic incident",
      description: "Gives the report one row",
      category: "other",
      severity: "low",
      reportedBy: "pa-admin-001",
    });
    const reporting = new ReportingFilingService(audit);
    reporting.registerIncidentFeedProvider(() => incidents.listIncidents());
    reporting.createReportJob({ jobType: "incident_register", format: "csv" });
    // Not vi.waitFor: it would move the faked clock.
    while (reporting.listReportJobs()[0]!.status !== "completed")
      await new Promise((next) => setImmediate(next));

    lists = {
      [INVOICES]: () => billing.listTenantInvoicesFresh(TENANT),
      [PLACARDS]: async () => ({
        items: await platformAdmin.listPlacardVersions(),
      }),
      [REPORTS]: async () =>
        toApiListData(await reporting.listReportJobsForRead()),
    };
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "document-samples-"));
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    for (const [name, value] of Object.entries({
      ...SECRETS,
      CANDIDATE_SHA: CANDIDATE,
      GITHUB_ENV: envFile(),
      SR_LIVE_DOC_EXECUTION_LOG_PATH: logFile(),
      SR_LIVE_DOC_LIVE_TARGET_ORIGIN: "https://bank.example.invalid",
      SR_LIVE_DOC_LIVE_API_ORIGIN: API,
      SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN: TENANT_CONSOLE,
      SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN: PLATFORM_ADMIN,
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DEV_CONTROL_PLANE_API_ORIGIN: API,
      DEV_TENANT_CONSOLE_ORIGIN: TENANT_CONSOLE,
    }))
      vi.stubEnv(name, value);
    identity = TENANT_ADMIN;
    change = () => {};
    respond = () => undefined;
    calls = [];
    slept = [];
    output = [];
    const capture = (line: unknown) => void output.push(String(line));
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    await createProduct();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const NO_INVOICE =
    "Missing: a tenant invoice with a manifest hash and a download link";
  // The twelve closed months before START, newest first.
  const ALL_MONTHS = [
    ...["11", "10", "09", "08", "07", "06", "05", "04", "03", "02", "01"].map(
      (month) => `2026-${month}`,
    ),
    "2025-12",
  ];
  const noInvoice = (listed: number, asked: string[]) =>
    `${NO_INVOICE} (${listed} listed). None was made: no eligible trips in the closed months asked for (${asked.join(", ") || "none"}).`;

  /** The run stopped before the wait and set no input. */
  async function expectStopped(...messages: string[]) {
    expect(await run()).toBe(1);
    expect(slept).toEqual([]);
    expect(written()).toBe("");
    const errors = output.filter((line) => line.startsWith("::error::"));
    expect(errors).toEqual(messages.map((message) => `::error::${message}`));
    expect(readFileSync(logFile(), "utf8")).toContain(errors.join("\n"));
  }

  it("hands over the links the product signed, once the product refuses them as expired", async () => {
    const links = [invoiceLink(), await placardLink()];
    const beforeExpiry = async () => {
      for (const link of links) {
        const file = await download(link);
        expect(file).toMatchObject({ status: 200 });
        expect(file.sha256).toBe(file.manifestHash);
      }
    };
    await beforeExpiry();

    const status = await run(async (ms) => {
      // Still valid, and not handed over, one second before they expire.
      vi.setSystemTime(Date.now() + ms - EXPIRY_MARGIN_MS - 1000);
      await beforeExpiry();
      expect(written()).toBe("");
      vi.setSystemTime(Date.now() + EXPIRY_MARGIN_MS + 1000);
      slept.push(ms);
    });

    expect(output.filter((line) => line.startsWith("::error"))).toEqual([]);
    expect(status).toBe(0);
    expect(slept).toEqual([15 * MINUTE + EXPIRY_MARGIN_MS]);
    expect(written()).toMatch(
      /^SR_LIVE_DOC_LIVE_REPORT_PATH=\/control-plane-proxy\/reports\/[\w-]+\/artifact$/m,
    );
    expect(written().split("\n").slice(0, 2)).toEqual([
      `SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH=${links[0]}`,
      `SR_LIVE_DOC_LIVE_PLACARD_PATH=${links[1]}`,
    ]);
    for (const link of links)
      expect(await download(link)).toEqual({
        status: 410,
        code: "CONTROLLED_DOWNLOAD_EXPIRED",
      });

    // Reading either list now returns a new, valid link for the same file.
    // That is why each list is read once and before the wait.
    const renewed = [invoiceLink(), await placardLink()];
    for (const [index, link] of renewed.entries()) {
      expect(link).not.toBe(links[index]);
      expect((await download(link)).status).toBe(200);
    }
  });

  it("reads each list once, with the identities the live cases use, and makes no invoice when one is usable", async () => {
    // A closed month that could be invoiced is not a reason to do it.
    await completeTrip("2026-11-05T09:40:00.000Z");
    expect(await run()).toBe(0);
    expect(calls.map(({ url }) => url)).toEqual([INVOICES, PLACARDS, REPORTS]);
    for (const { init } of calls) {
      expect(init.method).toBeUndefined();
      expect(init.body).toBeUndefined();
    }
    const platform = {
      authorization: `Bearer ${SECRETS.SR_LIVE_DOC_ID_TOKEN_PLATFORM}`,
    };
    expect(calls.map(({ init }) => init.headers)).toEqual([
      {
        cookie: `drts_tenant_session=${SECRETS[TENANT_SESSION_ENV_KEY]}`,
        authorization: `Bearer ${SECRETS.SR_LIVE_DOC_ID_TOKEN_TENANT}`,
      },
      platform,
      platform,
    ]);
    expect(billing.listTenantInvoices(TENANT)).toHaveLength(1);
  });

  it("does nothing without live_target_origin", async () => {
    vi.stubEnv("SR_LIVE_DOC_LIVE_TARGET_ORIGIN", "");
    expect(await run()).toBe(0);
    expect(calls).toEqual([]);
    expect(slept).toEqual([]);
    expect(written()).toBe("");
    expect(existsSync(logFile())).toBe(false);
  });

  it("names every missing setting before it sends a request", async () => {
    const names = [
      "CANDIDATE_SHA",
      "SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN",
      TENANT_SESSION_ENV_KEY,
    ];
    for (const name of names) vi.stubEnv(name, "");
    await expectStopped(...names.map((name) => `Missing: ${name}.`));
    expect(calls).toEqual([]);
  });

  describe("the wait", () => {
    it("follows the later expiry in the product's answers, not a fixed 15 minutes", async () => {
      // The invoice was signed at START. The first list read renders and signs
      // the placard four minutes later.
      vi.setSystemTime(START + 4 * MINUTE);
      await placardLink();
      vi.setSystemTime(START + 10 * MINUTE);
      expect(await run()).toBe(0);
      expect(slept).toEqual([9 * MINUTE + EXPIRY_MARGIN_MS]);
    });

    it("stops at once when a link expires later than the limit", async () => {
      change = (url, items) => {
        if (url !== PLACARDS) return;
        const meta = items[0].download_metadata;
        const later = new Date(START + 25 * MINUTE).toISOString();
        meta.download_url = meta.download_url.replace(
          /expires_at=[^&]+/,
          `expires_at=${encodeURIComponent(later)}`,
        );
        meta.expires_at = later;
      };
      await expectStopped(
        "The links expire too late: 1530 s of waiting needed, 1200 s allowed.",
      );
    });

    it("sleeps again after an early wake-up, but never longer than the limit in total", async () => {
      let time = 0;
      const steps: number[] = [];
      const clock = (speed: number) => ({
        now: () => Math.ceil(time),
        sleep: async (ms: number) => {
          if (steps.length === 50) throw new Error("the wait does not end");
          steps.push(ms);
          time += ms * speed;
        },
      });
      await waitUntil(8 * MINUTE, clock(0.5));
      expect(steps.length).toBeGreaterThan(1);
      expect(time).toBeGreaterThanOrEqual(8 * MINUTE - 1);

      time = 0;
      steps.length = 0;
      await expect(waitUntil(8 * MINUTE, clock(0))).rejects.toThrow(
        "expire too late",
      );
      expect(steps).toEqual([8 * MINUTE, 8 * MINUTE]);
      expect(2 * 8 * MINUTE).toBeLessThanOrEqual(MAX_WAIT_MS);
    });
  });

  describe("missing documents", () => {
    const NO_PLACARD = "Missing: a placard with a download link";
    const NO_REPORT =
      "Missing: a completed report that has rows and is not limited to one tenant";

    it("lists every kind that is missing", async () => {
      await startWithoutInvoice();
      change = (_url, items) => void items.splice(0);
      await expectStopped(
        noInvoice(0, ALL_MONTHS),
        `${NO_PLACARD} (0 listed).`,
        `${NO_REPORT} (0 listed).`,
      );
    });

    it.each<[string, string, string, (item: any) => void]>([
      [
        "a placard without download metadata",
        PLACARDS,
        NO_PLACARD,
        (item) => (item.download_metadata = null),
      ],
      [
        "a report that is still running",
        REPORTS,
        NO_REPORT,
        (item) => (item.status = "processing"),
      ],
      ["a report without rows", REPORTS, NO_REPORT, (item) => (item.rows = [])],
      [
        "a report made for one tenant",
        REPORTS,
        NO_REPORT,
        (item) => (item.filters.tenant_id = TENANT),
      ],
    ])("does not use %s", async (_name, list, message, edit) => {
      let listed = 0;
      change = (url, items) => {
        if (url !== list) return;
        listed = items.length;
        items.forEach(edit);
      };
      expect(await run()).toBe(1);
      const errors = output.filter((line) => line.startsWith("::error::"));
      expect(errors).toEqual([`::error::${message} (${listed} listed).`]);
      expect(slept).toEqual([]);
      expect(written()).toBe("");
    });

    it("skips an unusable report and takes the next usable one", async () => {
      change = (url, items) => {
        if (url === REPORTS)
          items.unshift({ ...items[0], job_id: "JOB-empty", rows: [] });
      };
      expect(await run()).toBe(0);
      expect(written()).not.toContain("JOB-empty");
    });
  });

  describe("no usable invoice", () => {
    const API_LIST = "API (invoice list)";
    const API_GENERATE = "API (invoice generation)";
    const made = () => billing.listTenantInvoices(TENANT);
    const writes = () => calls.filter(({ init }) => init.method);
    /** Replaces the answer to the generate request, before or after the product acts. */
    const answerGenerate = (response: () => Response) => {
      respond = (url) => (url === GENERATE ? response() : undefined);
    };
    const errorAnswer =
      (status: number, code: string, message = "x") =>
      () =>
        Response.json(
          { error: { code, message } },
          { status, headers: { "x-drts-candidate-sha": CANDIDATE } },
        );
    /** The product acts on the request, but its answer is replaced. */
    const loseAnswer = (replacement: () => Response) => {
      respond = (url) => {
        if (url !== GENERATE) return undefined;
        const { init } = calls.at(-1)!;
        return (async () => {
          await callBillingApi(url, init);
          return replacement();
        })() as unknown as Response;
      };
    };

    it("makes one through the product API for the newest closed month with trips, and hands over the product's own link after it expired", async () => {
      await startWithoutInvoice(
        "2026-12-05T09:40:00.000Z", // this month is still open
        "2026-10-05T09:40:00.000Z",
        "2026-08-05T09:40:00.000Z",
      );
      let link = "";
      const status = await run(async (ms) => {
        slept.push(ms);
        link = invoiceLink();
        vi.setSystemTime(Date.now() + ms - EXPIRY_MARGIN_MS - 1000);
        const file = await download(link);
        expect(file).toMatchObject({ status: 200 });
        expect(file.sha256).toBe(file.manifestHash);
        expect(written()).toBe("");
        vi.setSystemTime(Date.now() + EXPIRY_MARGIN_MS + 1000);
      });

      expect(output.filter((line) => line.startsWith("::error"))).toEqual([]);
      expect(status).toBe(0);
      expect(slept).toEqual([15 * MINUTE + EXPIRY_MARGIN_MS]);
      expect(written()).toContain(
        `SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH=${link}\n`,
      );
      expect(await download(link)).toEqual({
        status: 410,
        code: "CONTROLLED_DOWNLOAD_EXPIRED",
      });

      expect(calls.map(({ url }) => url)).toEqual([
        INVOICES,
        API_INVOICES,
        GENERATE,
        GENERATE,
        INVOICES,
        PLACARDS,
        REPORTS,
      ]);
      expect(askedMonths()).toEqual(["2026-11", "2026-10"]);
      expect(JSON.parse(String(calls[3]!.init.body))).toEqual({
        tenantId: TENANT,
        periodStart: "2026-10-01T00:00:00.000Z",
        periodEnd: "2026-10-31T23:59:59.999Z",
      });
      expect(calls[3]!.init.headers).toEqual({
        authorization: `Bearer ${SECRETS[TENANT_SESSION_ENV_KEY]}`,
        "x-serverless-authorization": `Bearer ${SECRETS.SR_LIVE_DOC_ID_TOKEN_API}`,
        "x-tenant-id": TENANT,
        "content-type": "application/json",
      });
      // One invoice, for the one trip of that month.
      expect(made()).toHaveLength(1);
      expect(made()[0]).toMatchObject({
        tenantId: TENANT,
        periodStart: "2026-10-01T00:00:00.000Z",
        lines: [{ orderId: `order-${TENANT}-2026-10-05T09:40:00.000Z` }],
      });
      expect(readFileSync(logFile(), "utf8")).toContain(
        `Invoice ${made()[0]!.invoiceId}: made by this run for 2026-10.`,
      );
    });

    it("says so when no closed month has an eligible trip, and makes nothing", async () => {
      // Trips that do not count: this month, too long ago, another tenant.
      await startWithoutInvoice(
        "2026-12-05T09:40:00.000Z",
        "2025-11-30T23:59:59.999Z",
      );
      await completeTrip("2026-10-05T09:40:00.000Z", OTHER_TENANT);
      await expectStopped(noInvoice(0, ALL_MONTHS));
      expect(askedMonths()).toEqual(ALL_MONTHS);
      expect(made()).toEqual([]);
    });

    it("does not call another 400 missing trips", async () => {
      await startWithoutInvoice("2026-10-05T09:40:00.000Z");
      // The product's other answers with the same code, from the real service.
      const real = billing.generateTenantInvoice.bind(billing);
      for (const period of [
        { periodStart: "x" },
        { periodEnd: new Date(START + MINUTE).toISOString() },
      ]) {
        vi.spyOn(billing, "generateTenantInvoice").mockImplementation(
          (tenantId, command) => real(tenantId, { ...command, ...period }),
        );
        calls = [];
        output = [];
        await expectStopped(
          `${API_GENERATE} did not make an invoice for 2026-11: HTTP 400 (VALIDATION_ERROR).`,
        );
        expect(askedMonths()).toEqual(["2026-11"]);
      }
      expect(made()).toEqual([]);
    });

    it.each([
      ["another code with the same text", 400, "TRIP_READ_FAILED"],
      ["another status with the same text", 409, "VALIDATION_ERROR"],
    ])("does not call %s missing trips", async (_name, status, code) => {
      await startWithoutInvoice();
      answerGenerate(
        errorAnswer(
          status,
          code,
          "No eligible trips found for the requested billing period.",
        ),
      );
      await expectStopped(
        `${API_GENERATE} did not make an invoice for 2026-11: HTTP ${status} (${code}).`,
      );
      expect(askedMonths()).toEqual(["2026-11"]);
    });

    it.each<[string, Partial<BootstrapRequestIdentity>, string, string]>([
      [
        "a session of another tenant",
        { tenantId: OTHER_TENANT },
        API_LIST,
        "TENANT_SCOPE_MISMATCH",
      ],
      [
        "a session without billing access",
        { scopes: [] },
        API_LIST,
        "INVOICE_ACCESS_DENIED",
      ],
      [
        "a session that may only read",
        { scopes: ["tenant:billing:read"] },
        API_GENERATE,
        "INVOICE_ACCESS_DENIED",
      ],
    ])(
      "is refused by the product for %s, and says so",
      async (_name, edit, service, code) => {
        await startWithoutInvoice("2026-10-05T09:40:00.000Z");
        await completeTrip("2026-10-05T09:40:00.000Z", OTHER_TENANT);
        identity = { ...TENANT_ADMIN, ...edit };
        await expectStopped(
          `${service} refused this run's identity: HTTP 403 (${code}).`,
        );
        expect(writes()).toHaveLength(service === API_GENERATE ? 1 : 0);
        expect(made()).toEqual([]);
        expect(billing.listTenantInvoices(OTHER_TENANT)).toEqual([]);
      },
    );

    it.each([
      ["b".repeat(40), "b".repeat(40)],
      ["", "(not reported)"],
    ])(
      "writes nothing when the API itself runs version %j",
      async (sha, shown) => {
        await startWithoutInvoice("2026-11-05T09:40:00.000Z");
        respond = (url) =>
          url === API_INVOICES
            ? Response.json(
                { data: { items: [] } },
                { headers: { "x-drts-candidate-sha": sha } },
              )
            : undefined;
        await expectStopped(
          `${API_LIST} runs version ${shown}, not the candidate ${CANDIDATE}.`,
        );
        expect(writes()).toEqual([]);
        expect(made()).toEqual([]);
      },
    );

    it.each([
      [
        "no eligible trips",
        400,
        {
          error: {
            code: "VALIDATION_ERROR",
            message:
              "No eligible trips found for the requested billing period.",
          },
        },
      ],
      ["an invoice", 201, { data: { invoice_id: "invoice-x" } }],
    ])(
      "does not believe %s from another version",
      async (_name, status, body) => {
        await startWithoutInvoice();
        answerGenerate(() =>
          Response.json(body, {
            status,
            headers: { "x-drts-candidate-sha": "b".repeat(40) },
          }),
        );
        await expectStopped(
          `${API_GENERATE} runs version ${"b".repeat(40)}, not the candidate ${CANDIDATE}.`,
        );
        expect(askedMonths()).toEqual(["2026-11"]);
      },
    );

    it.each([
      ["DEV_GCP_PROJECT_ID", "another-project", "DEV_GCP_PROJECT_ID"],
      ["DEV_GCP_PROJECT_ID", "", "DEV_GCP_PROJECT_ID"],
      [
        "SR_LIVE_DOC_LIVE_API_ORIGIN",
        "https://api.production.invalid",
        "SR_LIVE_DOC_LIVE_API_ORIGIN",
      ],
      ["DEV_CONTROL_PLANE_API_ORIGIN", "", "SR_LIVE_DOC_LIVE_API_ORIGIN"],
      [
        "DEV_TENANT_CONSOLE_ORIGIN",
        "https://tenant.other.invalid",
        "SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN",
      ],
    ])(
      "sends nothing to the API when %s is %j",
      async (name, value, reported) => {
        await startWithoutInvoice("2026-11-05T09:40:00.000Z");
        vi.stubEnv(name, value);
        await expectStopped(
          `${NO_INVOICE} (0 listed). None was made, because this is not the registered shared dev environment: ${reported}.`,
        );
        expect(calls.map(({ url }) => url)).toEqual([
          INVOICES,
          PLACARDS,
          REPORTS,
        ]);
      },
    );

    it("still uses a listed invoice outside the registered environment", async () => {
      vi.stubEnv("DEV_GCP_PROJECT_ID", "");
      expect(await run()).toBe(0);
      expect(writes()).toEqual([]);
    });

    it.each<[string, (item: any) => void]>([
      [
        "without a manifest hash",
        (item) => (item.artifact_download_metadata.manifest_hash = ""),
      ],
      ["without a link", (item) => (item.artifact_url = null)],
      ["that is a draft", (item) => (item.status = "draft")],
    ])(
      "does not use an invoice %s, nor bill its month again",
      async (_name, edit) => {
        change = (url, items) => {
          if (url === INVOICES) items.forEach(edit);
        };
        await expectStopped(
          noInvoice(
            1,
            ALL_MONTHS.filter((month) => month !== "2026-03"),
          ),
        );
        expect(made()).toHaveLength(1);
      },
    );

    it("does not bill a month again when a listed invoice covers part of it, or has no readable period", async () => {
      await startWithoutInvoice(
        "2026-11-05T09:40:00.000Z",
        "2026-10-31T09:40:00.000Z",
      );
      await billing.generateTenantInvoice(TENANT, {
        tenantId: TENANT,
        periodStart: "2026-10-31T09:00:00.000Z",
        periodEnd: "2026-11-01T00:00:00.000Z",
      });
      change = (url, items) => {
        if (url === INVOICES) items[0].artifact_url = null;
      };
      await expectStopped(
        noInvoice(
          1,
          ALL_MONTHS.filter((month) => !/2026-1[01]/.test(month)),
        ),
      );

      output = [];
      calls = [];
      respond = (url) =>
        url === API_INVOICES
          ? Response.json(
              { data: { items: [{ tenant_id: TENANT, period_start: "x" }] } },
              { headers: { "x-drts-candidate-sha": CANDIDATE } },
            )
          : undefined;
      await expectStopped(noInvoice(1, []));
      expect(made()).toHaveLength(1);
    });

    it.each([
      ["Tenant console (invoice list)", INVOICES],
      [API_LIST, API_INVOICES],
    ])("refuses another tenant's row in: %s", async (service, list) => {
      await startWithoutInvoice("2026-11-05T09:40:00.000Z");
      respond = (url) =>
        url === list
          ? Response.json(
              { data: { items: [{ tenant_id: OTHER_TENANT }] } },
              { headers: { "x-drts-candidate-sha": CANDIDATE } },
            )
          : undefined;
      await expectStopped(`${service} listed an invoice of another tenant.`);
      expect(writes()).toEqual([]);
    });

    it.each([
      ["tenant", { tenant_id: OTHER_TENANT }],
      ["start", { period_start: "2026-10-01T00:00:00.000Z" }],
      ["end", { period_end: "2026-12-31T23:59:59.999Z" }],
    ])(
      "refuses a new invoice with another %s, and asks for no other month",
      async (_name, edit) => {
        await startWithoutInvoice();
        answerGenerate(() =>
          Response.json(
            {
              data: {
                invoice_id: "invoice-x",
                tenant_id: TENANT,
                period_start: "2026-11-01T00:00:00.000Z",
                period_end: "2026-11-30T23:59:59.999Z",
                ...edit,
              },
            },
            { status: 201, headers: { "x-drts-candidate-sha": CANDIDATE } },
          ),
        );
        await expectStopped(
          `${API_GENERATE} answered 2026-11 with an invoice of another tenant or period.`,
        );
        expect(askedMonths()).toEqual(["2026-11"]);
      },
    );

    it.each<[string, (items: any[]) => void, string]>([
      [
        "does not list the new invoice",
        (items) => void items.splice(0),
        "was made for 2026-11, but the tenant console does not list it.",
      ],
      [
        "lists the new invoice without a link",
        (items) => items.forEach((item) => (item.artifact_url = null)),
        "was made for 2026-11, but it has no manifest hash or download link.",
      ],
    ])(
      "stops when the console %s, and asks for no other month",
      async (_name, edit, message) => {
        await startWithoutInvoice(
          "2026-11-05T09:40:00.000Z",
          "2026-10-05T09:40:00.000Z",
        );
        change = (url, items) => {
          if (url === INVOICES) edit(items);
        };
        expect(await run()).toBe(1);
        expect(made()).toHaveLength(1);
        expect(output.filter((line) => line.startsWith("::error::"))).toEqual([
          `::error::Invoice ${made()[0]!.invoiceId} ${message}`,
        ]);
        expect(askedMonths()).toEqual(["2026-11"]);
        expect(slept).toEqual([]);
        expect(written()).toBe("");
      },
    );

    describe("an answer that does not show whether an invoice was made", () => {
      const unclear: [string, () => Response, string][] = [
        [
          "a timeout",
          () => {
            throw new DOMException("x", "TimeoutError");
          },
          "TimeoutError",
        ],
        [
          "a gateway error",
          () => new Response("<html>", { status: 504 }),
          "HTTP 504",
        ],
        [
          "a product error",
          errorAnswer(500, "INTERNAL_SERVER_ERROR"),
          "HTTP 500 (INTERNAL_SERVER_ERROR)",
        ],
        [
          "a success without a body",
          () =>
            new Response("", {
              status: 201,
              headers: { "x-drts-candidate-sha": CANDIDATE },
            }),
          "HTTP 201",
        ],
      ];

      it.each(unclear)(
        "%s: uses the invoice the list shows, without asking twice",
        async (_name, replacement) => {
          await startWithoutInvoice(
            "2026-11-05T09:40:00.000Z",
            "2026-10-05T09:40:00.000Z",
          );
          loseAnswer(replacement);
          expect(await run()).toBe(0);
          expect(askedMonths()).toEqual(["2026-11"]);
          expect(made()).toHaveLength(1);
          expect(written()).toContain(made()[0]!.invoiceId);
          expect(readFileSync(logFile(), "utf8")).toContain(
            `Invoice ${made()[0]!.invoiceId}: listed for 2026-11 after the unclear answer.`,
          );
        },
      );

      it.each(unclear)(
        "%s: stops when the list shows none, without asking twice or for another month",
        async (_name, replacement, reason) => {
          await startWithoutInvoice("2026-10-05T09:40:00.000Z");
          answerGenerate(replacement);
          await expectStopped(
            `No invoice is listed for 2026-11 after an unclear answer (${reason}). It may still appear, so the request was not sent again.`,
          );
          expect(askedMonths()).toEqual(["2026-11"]);
          expect(made()).toEqual([]);
        },
      );
    });

    it.each([
      ["a clear", false],
      ["an unclear", true],
    ])(
      "hands over the new invoice, not an older unusable one, after %s answer",
      async (_name, lost) => {
        await completeTrip("2026-11-05T09:40:00.000Z");
        const old = made()[0]!.invoiceId;
        change = (url, items) => {
          if (url !== INVOICES) return;
          items.reverse(); // the product lists the newest first
          items[0].artifact_url = null;
        };
        if (lost) loseAnswer(() => new Response("", { status: 504 }));
        expect(await run()).toBe(0);
        const [invoice, ...others] = made();
        expect(others.map(({ invoiceId }) => invoiceId)).toEqual([old]);
        expect(written()).toContain(`/tenant-invoice/${invoice!.invoiceId}?`);
      },
    );

    it("stops asking when the time for it is used up", async () => {
      await startWithoutInvoice("2026-01-05T09:40:00.000Z");
      respond = (url) => {
        if (url === GENERATE) vi.setSystemTime(Date.now() + 50_000);
        return undefined;
      };
      await expectStopped(
        `Asking for a tenant invoice took longer than ${MAX_GENERATE_MS / 1000} s. Closed months without eligible trips so far: 2026-11, 2026-10, 2026-09.`,
      );
      expect(askedMonths()).toHaveLength(3);
      expect(made()).toEqual([]);
    });
  });

  describe.each(SERVICES)("%s", (service, list) => {
    const answer = (status: number, error: unknown, sha = CANDIDATE) => {
      respond = (url) =>
        url === list
          ? Response.json(
              { error },
              { status, headers: { "x-drts-candidate-sha": sha } },
            )
          : undefined;
    };

    it.each([
      [401, "AUTHENTICATION_REQUIRED"],
      [403, { code: "IAP_SUBJECT_FORBIDDEN", message: "x" }],
    ])("is named when it answers %i", async (status, error) => {
      answer(status, error);
      await expectStopped(
        `${service} refused this run's identity: HTTP ${status} (${typeof error === "string" ? error : error.code}).`,
      );
    });

    it("is named when it answers with another status or without a list", async () => {
      answer(503, { code: `leak ${SECRETS[TENANT_SESSION_ENV_KEY]}` });
      await expectStopped(`${service} did not return the list: HTTP 503.`);

      output = [];
      answer(200, null);
      await expectStopped(`${service} returned something that is not a list.`);
    });

    it.each([
      ["b".repeat(40), "b".repeat(40)],
      ["unconfigured", "unconfigured"],
      ["", "(not reported)"],
      [`x ${"c".repeat(40)}`, "(not reported)"],
    ])("is named when it runs version %j", async (sha, shown) => {
      answer(200, null, sha);
      await expectStopped(
        `${service} runs version ${shown}, not the candidate ${CANDIDATE}.`,
      );
    });

    it("is named when it cannot be reached, without the request", async () => {
      respond = (url) => {
        if (url !== list) return undefined;
        throw Object.assign(
          new TypeError(`fetch failed ${Object.values(SECRETS).join()}`),
          { cause: { code: "ECONNREFUSED" } },
        );
      };
      await expectStopped(`${service} could not be reached: ECONNREFUSED.`);
    });
  });

  describe("a link that does not fit its record", () => {
    const edits: [string, string, (link: string, meta: any) => string][] = [
      [
        "another host",
        "path",
        (link) => `https://files.example.invalid/api${link}`,
      ],
      [
        "another document",
        "path",
        (link) =>
          link.replace(/\/downloads\/([^/]+)\/[^?]+/, "/downloads/$1/x"),
      ],
      [
        "another manifest hash",
        "manifest_hash",
        (link) => link.replace(/manifest_hash=\w+/, "manifest_hash=0"),
      ],
      [
        "another expiry",
        "expires_at",
        (link) => link.replace(/expires_at=[^&]+/, "expires_at=2026-12-24"),
      ],
      ["no signature", "sig", (link) => link.replace(/&sig=\w+/, "")],
    ];
    it.each(edits)("is refused: %s", async (_name, field, edit) => {
      change = (url, items) => {
        if (url === INVOICES)
          items[0].artifact_url = edit(items[0].artifact_url, items[0]);
        if (url === PLACARDS)
          items[0].download_metadata.download_url = edit(
            items[0].download_metadata.download_url,
            items[0],
          );
      };
      const invoice = billing.listTenantInvoices(TENANT)[0]!.invoiceId;
      const placard = (await platformAdmin.listPlacardVersions())[0]!
        .placardVersionId;
      await expectStopped(
        ...[`Invoice ${invoice}`, `Placard ${placard}`].map(
          (label) =>
            `${label} has a download link that does not match its record: ${field}.`,
        ),
      );
    });

    it("is refused when it could add a second line to GITHUB_ENV", async () => {
      change = (url, items) => {
        if (url === INVOICES) items[0].artifact_url += "\nPATH=/tmp";
      };
      const { invoiceId } = billing.listTenantInvoices(TENANT)[0]!;
      await expectStopped(`Invoice ${invoiceId} has no usable download link.`);
    });

    it.each(["not a time", "1", "2026-99-99T00:00:00.000Z", ""])(
      "is refused when its expiry is %j",
      async (value) => {
        change = (url, items) => {
          if (url !== INVOICES) return;
          items[0].artifact_download_metadata.expires_at = value;
          items[0].artifact_url = items[0].artifact_url.replace(
            /expires_at=[^&]+/,
            `expires_at=${encodeURIComponent(value)}`,
          );
        };
        const { invoiceId } = billing.listTenantInvoices(TENANT)[0]!;
        await expectStopped(
          `Invoice ${invoiceId} has an expiry time that cannot be read.`,
        );
      },
    );
  });

  it("resolves a link to the API route without changing it", () => {
    const link = invoiceLink();
    expect(link).toMatch(/^\/downloads\//);
    expect(resolveSignedLink(link, API)).toBe(`${API}/api${link}`);
    // The local stack passes a path that already includes /api.
    expect(resolveSignedLink("/api/downloads/x?sig=1", API)).toBe(
      `${API}/api/downloads/x?sig=1`,
    );
  });

  it("prints links only as masks, before anything else could show them", async () => {
    const links = [invoiceLink(), await placardLink()];
    const signatures = links.map(
      (link) => new URL(link, API).searchParams.get("sig")!,
    );
    expect(await run()).toBe(0);

    // The runner turns %25 back into % when it reads the command.
    const mask = (value: string) =>
      `::add-mask::${value.replaceAll("%", "%25")}`;
    expect(links[0]).toContain("%3A");
    expect(output.filter((line) => line.startsWith("::add-mask::"))).toEqual([
      mask(signatures[0]!),
      mask(links[0]!),
      mask(signatures[1]!),
      mask(links[1]!),
      expect.stringContaining("::add-mask::/control-plane-proxy/reports/"),
    ]);
    const visible = [
      ...output.filter((line) => !line.startsWith("::add-mask::")),
      readFileSync(logFile(), "utf8"),
    ].join("\n");
    expect(visible).toContain("product link expires at");
    for (const secret of [...Object.values(SECRETS), ...links, ...signatures])
      expect(visible).not.toContain(secret);
    expect(visible).not.toMatch(/sig=|manifest_hash=/);
  });

  describe("as the workflow runs it", () => {
    /** Starts the script against a loopback server that serves product bodies. */
    async function runScript({ status = 200, invoiced = true } = {}) {
      // Signed long ago, so the script has nothing to wait for.
      vi.setSystemTime(Date.parse("2026-06-01T00:00:00Z"));
      await createProduct({ invoiced });
      const bodies = Object.fromEntries(
        await Promise.all(
          Object.entries(lists).map(async ([url, list]) => [
            new URL(url).pathname,
            JSON.stringify(deepToSnakeCase(toApiSuccessEnvelope(await list()))),
          ]),
        ),
      );
      vi.useRealTimers();
      let generateRequests = 0;
      const server = createServer(async (req, res) => {
        if (req.url!.startsWith("/api/tenant/invoices")) {
          const body = await text(req);
          if (body) generateRequests += 1;
          const answer = await callBillingApi(`${API}${req.url}`, {
            headers: req.headers as Record<string, string>,
            body,
          });
          res.writeHead(answer.status, Object.fromEntries(answer.headers));
          res.end(await answer.text());
          return;
        }
        res.writeHead(status, {
          "content-type": "application/json",
          "x-drts-candidate-sha": CANDIDATE,
        });
        res.end(bodies[req.url!]);
      });
      await new Promise<void>((ready) =>
        server.listen(0, "127.0.0.1", () => ready()),
      );
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const child = spawn(
          join(repoRoot, "node_modules/.bin/tsx"),
          [
            "tests/e2e/system-remediation/sr-live-doc-001/live-document-samples.mjs",
          ],
          {
            cwd: repoRoot,
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              ...SECRETS,
              CANDIDATE_SHA: CANDIDATE,
              GITHUB_ENV: envFile(),
              SR_LIVE_DOC_LIVE_TARGET_ORIGIN: origin,
              SR_LIVE_DOC_ID_TOKEN_TARGET: "google-token-shared-by-loopback",
              SR_LIVE_DOC_LIVE_API_ORIGIN: origin,
              SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN: origin,
              SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN: origin,
              DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
              DEV_CONTROL_PLANE_API_ORIGIN: origin,
              DEV_TENANT_CONSOLE_ORIGIN: origin,
            } as unknown as NodeJS.ProcessEnv,
            timeout: 30_000,
          },
        );
        const [stderr, code] = await Promise.all([
          text(child.stderr),
          new Promise((done) => child.on("close", done)),
          child.stdout.resume(),
        ]);
        return { code, stderr, generateRequests };
      } finally {
        server.closeAllConnections();
        await new Promise((closed) => server.close(closed));
      }
    }

    it("exits 0 and appends the three inputs to GITHUB_ENV", async () => {
      writeFileSync(envFile(), "EARLIER=1\n");
      expect(await runScript()).toEqual({
        code: 0,
        stderr: "",
        generateRequests: 0,
      });
      expect(
        written()
          .trim()
          .split("\n")
          .map((line) => line.split("=")[0]),
      ).toEqual([
        "EARLIER",
        "SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH",
        "SR_LIVE_DOC_LIVE_PLACARD_PATH",
        "SR_LIVE_DOC_LIVE_REPORT_PATH",
      ]);
    });

    it("exits non-zero and names the services that refused it", async () => {
      const { code, stderr } = await runScript({ status: 403 });
      expect(code).toBe(1);
      for (const [service] of SERVICES)
        expect(stderr).toContain(`${service} refused this run's identity`);
      expect(written()).toBe("");
    });

    it("exits non-zero and says so when there is nothing to invoice", async () => {
      const { code, stderr, generateRequests } = await runScript({
        invoiced: false,
      });
      expect(code).toBe(1);
      expect(stderr).toMatch(
        /^::error::Missing: a tenant invoice .* \(0 listed\)\. None was made: no eligible trips in the closed months asked for \((\d{4}-\d\d(, )?){12}\)\.\n$/,
      );
      expect(generateRequests).toBe(12);
      expect(written()).toBe("");
    });
  });
});
