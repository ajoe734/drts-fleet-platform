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
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementService } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { ControlledDownloadController } from "../../../../apps/api/src/modules/controlled-download/controlled-download.controller";
import { IncidentService } from "../../../../apps/api/src/modules/incident/incident.service";
import { PlatformAdminService } from "../../../../apps/api/src/modules/platform-admin/platform-admin.service";
import { ReportingFilingService } from "../../../../apps/api/src/modules/reporting-filing/reporting-filing.service";
import {
  sha256Hex,
  TENANT_SESSION_ENV_KEY,
  type FetchLike,
} from "../../../e2e/system-remediation/sr-live-doc-001/live-document-runner";
import {
  EXPIRY_MARGIN_MS,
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
const TENANT = "tenant-demo-001";

const API = "https://api.example.invalid";
const TENANT_CONSOLE = "https://tenant.example.invalid";
const PLATFORM_ADMIN = "https://platform.example.invalid";
const INVOICES = `${TENANT_CONSOLE}/control-plane-proxy/tenant/invoices`;
const PLACARDS = `${PLATFORM_ADMIN}/control-plane-proxy/platform-admin/placards`;
const REPORTS = `${PLATFORM_ADMIN}/control-plane-proxy/reports/jobs`;
const SERVICES: [string, string][] = [
  ["Tenant console (invoice list)", INVOICES],
  ["Platform admin console (placard list)", PLACARDS],
  ["Platform admin console (report list)", REPORTS],
];

const SECRETS = {
  [TENANT_SESSION_ENV_KEY]: "tenant-session.payload.signature",
  SR_LIVE_DOC_ID_TOKEN_TENANT: "google-token-for-tenant-console",
  SR_LIVE_DOC_ID_TOKEN_PLATFORM: "google-token-for-platform-admin",
};

describe("DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-4: document samples", () => {
  let root: string;
  let billing: BillingSettlementService;
  let platformAdmin: PlatformAdminService;
  let controller: ControlledDownloadController;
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
    const body = deepToSnakeCase(
      toApiSuccessEnvelope(await lists[url]!()),
    ) as any;
    change(url, body.data.items);
    return Response.json(body, {
      headers: { "x-drts-candidate-sha": CANDIDATE },
    });
  }) as unknown as FetchLike;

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

  async function createProduct() {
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
    await billing.generateTenantInvoice(TENANT, {
      tenantId: TENANT,
      periodStart: "2026-03-01T00:00:00Z",
      periodEnd: "2026-03-31T23:59:59Z",
    });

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
    }))
      vi.stubEnv(name, value);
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

  it("reads each list once, with the identities the live cases use, and sends nothing else", async () => {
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
    const NO_INVOICE =
      "Missing: a tenant invoice with a manifest hash and a download link";
    const NO_PLACARD = "Missing: a placard with a download link";
    const NO_REPORT =
      "Missing: a completed report that has rows and is not limited to one tenant";

    it("lists every kind that is missing", async () => {
      change = (_url, items) => void items.splice(0);
      await expectStopped(
        `${NO_INVOICE} (0 listed).`,
        `${NO_PLACARD} (0 listed).`,
        `${NO_REPORT} (0 listed).`,
      );
    });

    it.each<[string, string, string, (item: any) => void]>([
      [
        "an invoice without a manifest hash",
        INVOICES,
        NO_INVOICE,
        (item) => (item.artifact_download_metadata.manifest_hash = ""),
      ],
      [
        "an invoice without a link",
        INVOICES,
        NO_INVOICE,
        (item) => (item.artifact_url = null),
      ],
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
    async function runScript(status = 200) {
      // Signed long ago, so the script has nothing to wait for.
      vi.setSystemTime(Date.parse("2026-06-01T00:00:00Z"));
      await createProduct();
      const bodies = Object.fromEntries(
        await Promise.all(
          Object.entries(lists).map(async ([url, list]) => [
            new URL(url).pathname,
            JSON.stringify(deepToSnakeCase(toApiSuccessEnvelope(await list()))),
          ]),
        ),
      );
      vi.useRealTimers();
      const server = createServer((req, res) => {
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
            } as unknown as NodeJS.ProcessEnv,
            timeout: 30_000,
          },
        );
        const [stderr, code] = await Promise.all([
          text(child.stderr),
          new Promise((done) => child.on("close", done)),
          child.stdout.resume(),
        ]);
        return { code, stderr };
      } finally {
        server.closeAllConnections();
        await new Promise((closed) => server.close(closed));
      }
    }

    it("exits 0 and appends the three inputs to GITHUB_ENV", async () => {
      writeFileSync(envFile(), "EARLIER=1\n");
      expect(await runScript()).toEqual({ code: 0, stderr: "" });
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
      const { code, stderr } = await runScript(403);
      expect(code).toBe(1);
      for (const [service] of SERVICES)
        expect(stderr).toContain(`${service} refused this run's identity`);
      expect(written()).toBe("");
    });
  });
});
