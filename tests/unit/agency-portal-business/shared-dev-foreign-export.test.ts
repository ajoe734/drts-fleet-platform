import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MultiTaxiTripOperationalExportRow } from "@drts/contracts";
import type { EvidenceAccessIdentity } from "../../../apps/api/src/common/evidence-governance";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ReportingFilingService } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.service";

// Offline controls for the exporter's non-owned export-job probe in
// shared-dev-trip-record.mjs. Only @playwright/test and the HTTP hop are
// stubbed; fixture parsing, probe()/record()/save(), the audit evaluator and
// the backend refusal codes are the real implementations.
const { launchMock } = vi.hoisted(() => ({
  launchMock: vi.fn(async () => ({ close: async () => {} })),
}));
vi.mock("@playwright/test", () => ({
  chromium: { launch: launchMock },
  expect: vi.fn(),
}));

type ExportAction = "export_status" | "export_download";
type ForeignExportJob = { agencyId: string; jobId: string };
type ProbeFacts = Record<string, unknown> & {
  status?: string;
  reason?: string;
  operations?: Array<Record<string, unknown>>;
};
type ProbeReport = {
  status: string;
  pendingChecks?: string[];
  checks: Array<Record<string, unknown>>;
};
type RecordCheck = (
  label: string,
  action: () => Promise<unknown> | unknown,
) => Promise<ProbeFacts | null>;

const tripProbePath =
  "../../e2e/agency-portal-business/shared-dev-trip-record.mjs";
const auditModulePath =
  "../../e2e/agency-portal-business/shared-dev-access-audit.mjs";
const {
  NON_OWNED_EXPORT_CHECKS,
  main,
  parseFixtureInput,
  probe,
  probeNonOwnedExportRefusal,
} = (await import(tripProbePath)) as {
  NON_OWNED_EXPORT_CHECKS: ReadonlyArray<{
    label: string;
    action: ExportAction;
  }>;
  main: () => Promise<void>;
  parseFixtureInput: (raw: string) => Record<string, unknown>;
  probe: (
    name: string,
    operation: (
      browser: unknown,
      cfg: Record<string, unknown>,
      record: RecordCheck,
    ) => Promise<void>,
  ) => Promise<void>;
  probeNonOwnedExportRefusal: (
    page: unknown,
    cfg: Record<string, unknown>,
    action: ExportAction,
  ) => Promise<ProbeFacts>;
};
const { evaluateAgencyAccessAuditEvidence, findSensitiveReceiptLeaks } =
  (await import(auditModulePath)) as {
    evaluateAgencyAccessAuditEvidence: (
      args: Record<string, unknown>,
    ) => Record<string, unknown> & {
      status: string;
      operationResults: Array<Record<string, unknown>>;
    };
    findSensitiveReceiptLeaks: (value: unknown) => unknown[];
  };

const AGENCY_ID = "agency_1f1710fc6d5041e785f9ed529d2fcdd0";
const ORIGIN = "https://fixture.invalid";
const FIXTURE = {
  agencyId: AGENCY_ID,
  recordId: "mtr_synth_01",
  orderId: "order_synth_01",
  tripId: "trip_synth_01",
  serviceDate: "2026-11-20",
};
const SECOND_FIXTURE = {
  ...FIXTURE,
  recordId: "mtr_synth_02",
  orderId: "order_synth_02",
  tripId: "trip_synth_02",
};
const FOREIGN: ForeignExportJob = {
  agencyId: "agency_synth_other",
  jobId: "JOB-synth-foreign",
};
const STATUS_PATH = `/api/agency/trip-records/export-jobs/${FOREIGN.jobId}`;
const PATHS: Record<ExportAction, string> = {
  export_status: STATUS_PATH,
  export_download: `${STATUS_PATH}/download`,
};
const ACTIONS: ExportAction[] = ["export_status", "export_download"];
const REFUSED = {
  error: { code: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND", trace_id: "trace-synth" },
};

function createPage(
  respond: (path: string) => {
    status: number;
    payload: unknown;
    sentRequestId?: string;
  },
) {
  const requests: Array<{
    path: string;
    options: { headers?: Record<string, string>; maxRedirects?: number };
  }> = [];
  return {
    requests,
    // No other verb or navigation exists on this stub, so any call beyond a
    // direct GET throws.
    page: {
      request: {
        get: async (
          target: string,
          options: (typeof requests)[number]["options"] = {},
        ) => {
          const url = new URL(target);
          expect(url.origin).toBe(ORIGIN);
          expect(url.search).toBe("");
          requests.push({ path: url.pathname, options });
          const { status, payload, sentRequestId } = respond(url.pathname);
          return {
            status: () => status,
            headers: () => ({}),
            json: async () => payload,
            // Playwright's APIResponse has no request(); it is only added to
            // simulate a runtime where the BFF forwards x-request-id.
            ...(sentRequestId
              ? {
                  request: () => ({
                    headers: () => ({ "x-request-id": sentRequestId }),
                  }),
                }
              : {}),
          };
        },
      },
    },
  };
}

const probeCfg = (extra: Record<string, unknown> = {}) => ({
  origin: ORIGIN,
  fixture: FIXTURE,
  foreignExportJob: FOREIGN,
  ...extra,
});

async function withHostedSandbox<T>(
  fixtureInput: unknown,
  run: (readReport: (name: string) => ProbeReport | null) => Promise<T>,
): Promise<T> {
  const originalCwd = process.cwd();
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  const headSha = git("rev-parse", "HEAD");
  const gitDir = resolve(originalCwd, git("rev-parse", "--git-dir"));
  const tmpDir = mkdtempSync(join(tmpdir(), "agency-foreign-export-"));
  const out = join(tmpDir, ".artifacts", "agency-shared");
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, "runtime-before.json"),
    JSON.stringify({
      definitionSha: headSha,
      runtimeSha: headSha,
      services: { agency: { origin: ORIGIN } },
    }),
  );
  for (const [key, value] of Object.entries({
    GITHUB_ACTIONS: "true",
    GITHUB_SHA: headSha,
    EXPECTED_DEFINITION_SHA: headSha,
    EXPECTED_RUNTIME_SHA: headSha,
    DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
    DEV_GCP_REGION: "us-central1",
    AGENCY_SHARED_FIXTURE: JSON.stringify(fixtureInput),
    GIT_DIR: gitDir,
  }))
    vi.stubEnv(key, value);
  try {
    process.chdir(tmpDir);
    return await run((name) => {
      const path = join(out, `${name}.json`);
      return existsSync(path)
        ? (JSON.parse(readFileSync(path, "utf8")) as ProbeReport)
        : null;
    });
  } finally {
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  launchMock.mockClear();
});

describe("foreign export job fixture input", () => {
  it("adds the foreign job to every object form and leaves the result shape unchanged when it is absent", () => {
    for (const [input, secondFixture] of [
      [FIXTURE, null],
      [{ ...FIXTURE, secondFixture: SECOND_FIXTURE }, SECOND_FIXTURE],
      [{ primary: FIXTURE }, null],
      [{ fixture: FIXTURE, secondary: SECOND_FIXTURE }, SECOND_FIXTURE],
    ] as const) {
      const base = { fixture: FIXTURE, secondFixture };
      expect(parseFixtureInput(JSON.stringify(input))).toStrictEqual(base);
      expect(
        parseFixtureInput(JSON.stringify({ ...input, foreignExportJob: null })),
      ).toStrictEqual(base);
      expect(
        parseFixtureInput(
          JSON.stringify({ ...input, foreignExportJob: FOREIGN }),
        ),
      ).toStrictEqual({ ...base, foreignExportJob: FOREIGN });
    }
    expect(
      parseFixtureInput(JSON.stringify([FIXTURE, SECOND_FIXTURE])),
    ).toStrictEqual({ fixture: FIXTURE, secondFixture: SECOND_FIXTURE });
  });

  const invalid: Array<[string, unknown, string]> = [
    [
      "same agency",
      { ...FOREIGN, agencyId: AGENCY_ID },
      "foreign-export-agency-must-differ",
    ],
    ["path-like job id", { ...FOREIGN, jobId: "../escape" }, "fixture-id"],
    ["empty job id", { ...FOREIGN, jobId: "" }, "fixture-id"],
    ["over-long job id", { ...FOREIGN, jobId: "J".repeat(201) }, "fixture-id"],
    ["non-string job id", { ...FOREIGN, jobId: 7 }, "fixture-id"],
    [
      "agency id with a space",
      { ...FOREIGN, agencyId: "agency other" },
      "fixture-id",
    ],
    ["missing job id", { agencyId: FOREIGN.agencyId }, "foreign-export-fields"],
    ["missing agency id", { jobId: FOREIGN.jobId }, "foreign-export-fields"],
    ["unknown field", { ...FOREIGN, note: "x" }, "foreign-export-fields"],
    ["array", [FOREIGN], "foreign-export-fields"],
    ["bare job id", FOREIGN.jobId, "foreign-export-fields"],
    ["empty string", "", "foreign-export-fields"],
    ["false", false, "foreign-export-fields"],
  ];
  it.each(invalid)(
    "rejects %s before any browser launch or login",
    async (_label, foreignExportJob, reason) => {
      const input = { ...FIXTURE, foreignExportJob };
      expect(() => parseFixtureInput(JSON.stringify(input))).toThrow(reason);
      await withHostedSandbox(input, async (readReport) => {
        await expect(main()).rejects.toThrow(reason);
        expect(readReport("trip-record")).toBeNull();
      });
      expect(launchMock).not.toHaveBeenCalled();
    },
  );

  it("does not accept the foreign job inside a single fixture or an array entry", () => {
    const nested = { ...FIXTURE, foreignExportJob: FOREIGN };
    for (const input of [[nested], { primary: nested }])
      expect(() => parseFixtureInput(JSON.stringify(input))).toThrow(
        "fixture-fields",
      );
  });
});

describe("non-owned export job refusal probe", () => {
  it.each(ACTIONS)(
    "%s: passes one GET that returns 404 MULTI_TAXI_EXPORT_JOB_NOT_FOUND and claims only a non-owned refusal",
    async (action) => {
      vi.stubEnv("AGENCY_ID_TOKEN", "synth-wif-token");
      const { page, requests } = createPage(() => ({
        status: 404,
        payload: REFUSED,
      }));
      const facts = await probeNonOwnedExportRefusal(page, probeCfg(), action);
      expect(requests).toEqual([
        {
          path: PATHS[action],
          options: {
            headers: {
              "X-Serverless-Authorization": "Bearer synth-wif-token",
            },
            maxRedirects: 0,
          },
        },
      ]);
      expect(facts).toEqual({
        claim: "non-owned-export-job-refused",
        jobId: FOREIGN.jobId,
        httpStatus: 404,
        errorCode: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND",
        foreignAgencyOwnership: {
          status: "not-verified",
          reason: "platform-side-readback-required",
          declaredAgencyId: FOREIGN.agencyId,
        },
        operations: [
          {
            operationKey: `exporter:${action}_denied`,
            role: "exporter",
            agencyId: AGENCY_ID,
            action,
            resourceType: "trip_record_export",
            expectedOutcome: "denied",
            expectedReasonCode: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND",
            denialLayer: "service",
            expectedResourceId: FOREIGN.jobId,
            expectedFilter: {},
            httpStatus: 404,
            requestId: null,
            requestIdProvenance: "unavailable-bff-proxy-strips-x-request-id",
            observedAt: expect.any(String),
          },
        ],
      });
      expect(findSensitiveReceiptLeaks(facts)).toEqual([]);
      expect(JSON.stringify(facts)).not.toContain("synth-wif-token");
    },
  );

  const refusals: Array<[string, number, unknown, string]> = [
    [
      "404 REPORT_JOB_NOT_FOUND (no such job)",
      404,
      { error: { code: "REPORT_JOB_NOT_FOUND" } },
      "non-owned-export-job-does-not-exist",
    ],
    [
      "404 with another API code",
      404,
      { error: { code: "AGENCY_TRIP_RECORD_NOT_FOUND" } },
      "non-owned-export-error-code-mismatch",
    ],
    [
      "404 with an empty envelope",
      404,
      {},
      "non-owned-export-api-error-code-required",
    ],
    [
      "404 with an error object lacking a code",
      404,
      { error: { message: "not found" } },
      "non-owned-export-api-error-code-required",
    ],
    [
      "404 with a blank code",
      404,
      { error: { code: " " } },
      "non-owned-export-api-error-code-required",
    ],
    [
      "404 with a flat proxy error string",
      404,
      { error: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND" },
      "non-owned-export-api-error-code-required",
    ],
    [
      "404 that still carries data",
      404,
      { ...REFUSED, data: { job_id: "JOB-leaked" } },
      "api-error-envelope-unexpected-data",
    ],
    ["404 with a non-object body", 404, null, "api-envelope-object-required"],
    [
      "200 with another agency's job",
      200,
      { data: { job_id: "JOB-leaked", agency_id: FOREIGN.agencyId } },
      "http-200-expected-404",
    ],
    ["302 redirect", 302, {}, "http-302-expected-404"],
    [
      "401 unauthenticated",
      401,
      { error: "AUTHENTICATION_REQUIRED" },
      "http-401-expected-404",
    ],
    [
      "403 guard denial",
      403,
      { error: { code: "AUTH_SCOPE_DENIED" } },
      "http-403-expected-404",
    ],
    ["403 carrying the expected code", 403, REFUSED, "http-403-expected-404"],
    ["500 carrying the expected code", 500, REFUSED, "http-500-expected-404"],
    ["502 gateway failure", 502, {}, "http-502-expected-404"],
    [
      "503 REPORT_READ_FAILED",
      503,
      { error: { code: "REPORT_READ_FAILED" } },
      "http-503-expected-404",
    ],
  ];
  it.each(
    ACTIONS.flatMap((action) =>
      refusals.map(
        ([label, status, payload, reason]) =>
          [action, label, status, payload, reason] as const,
      ),
    ),
  )("%s: fails on %s", async (action, _label, status, payload, reason) => {
    const { page, requests } = createPage(() => ({ status, payload }));
    await expect(
      probeNonOwnedExportRefusal(page, probeCfg(), action),
    ).rejects.toThrow(reason);
    expect(requests).toHaveLength(1);
  });

  it.each(ACTIONS)(
    "%s: is pending without any request when no foreign job was provided",
    async (action) => {
      const { page, requests } = createPage(() => ({
        status: 404,
        payload: REFUSED,
      }));
      expect(
        await probeNonOwnedExportRefusal(
          page,
          { origin: ORIGIN, fixture: FIXTURE },
          action,
        ),
      ).toEqual({
        status: "pending",
        reason: "foreign-export-job-not-provided",
      });
      expect(requests).toEqual([]);
    },
  );

  it("lets a missing foreign job hold an otherwise passing report at pending, and one wrong refusal fail it", async () => {
    const run = (
      input: unknown,
      respond: Parameters<typeof createPage>[0],
      name: string,
    ) =>
      withHostedSandbox(input, async (readReport) => {
        let error: Error | null = null;
        const { page } = createPage(respond);
        await probe(name, async (_browser, cfg, record) => {
          await record("prerequisite", () => ({ verified: true }));
          for (const { label, action } of NON_OWNED_EXPORT_CHECKS)
            await record(label, () =>
              probeNonOwnedExportRefusal(page, cfg, action),
            );
        }).catch((caught: Error) => {
          error = caught;
        });
        return { error, report: readReport(name)! };
      });
    const labels = NON_OWNED_EXPORT_CHECKS.map(({ label }) => label);
    expect(labels).toEqual([
      "exporter:R11-non-owned-export-status-refusal",
      "exporter:R11-non-owned-export-download-refusal",
    ]);
    const withForeign = { ...FIXTURE, foreignExportJob: FOREIGN };
    const refused = () => ({ status: 404, payload: REFUSED });

    const absent = await run(FIXTURE, refused, "foreign-absent");
    expect(absent.error).toBeNull();
    expect(absent.report).toMatchObject({
      status: "pending",
      pendingChecks: labels,
    });

    // Control: the same report passes once both refusals are observed.
    const both = await run(withForeign, refused, "foreign-refused");
    expect(both.error).toBeNull();
    expect(both.report.status).toBe("pass");

    for (const action of ACTIONS) {
      const mixed = await run(
        withForeign,
        (path) =>
          path === PATHS[action]
            ? { status: 200, payload: { data: { job_id: "JOB-leaked" } } }
            : refused(),
        `foreign-mixed-${action === "export_status" ? "status" : "download"}`,
      );
      expect(mixed.error).toMatchObject({
        message: "probe-has-failed-checks",
      });
      expect(mixed.report.status).toBe("fail");
      expect(mixed.report.checks.slice(1).map((entry) => entry.status)).toEqual(
        ACTIONS.map((entry) => (entry === action ? "fail" : "pass")),
      );
      expect(JSON.stringify(mixed.report)).not.toContain("JOB-leaked");
    }
  });
});

describe("non-owned export refusal against the real backend codes", () => {
  const identity = (
    actorId: string,
    agencyId: string,
  ): EvidenceAccessIdentity => ({
    actorType: "agency_user",
    actorId,
    realm: "agency",
    scopes: ["agency:trip_records:read", "agency:trip_records:export"],
    tenantId: null,
    agencyId,
  });
  const exporter = identity("principal-exporter-synth", AGENCY_ID);
  const platformAdmin: EvidenceAccessIdentity = {
    actorType: "platform_admin",
    actorId: "platform-admin-synth",
    realm: "platform",
    scopes: ["multi_taxi_records:export"],
    tenantId: null,
  };
  const row: MultiTaxiTripOperationalExportRow = {
    orderNoMasked: "ORD...01",
    plateNoMasked: "AB...34",
    reservedAt: "2026-10-01T01:00:00.000Z",
    pickupAt: null,
    dropoffAt: null,
    payableFareMinor: 320,
    actualFareMinor: 320,
    tollMinor: 0,
    currency: "TWD",
    farePolicyVersion: "fare-v3",
    chargingMode: "meter",
    generatedAt: "2026-10-01T01:30:00.000Z",
    retainUntil: "2028-09-30T01:30:00.000Z",
  };

  async function probeService(
    service: ReportingFilingService,
    jobId: string,
    action: ExportAction,
  ) {
    let response: { status: number; payload: unknown };
    try {
      const data =
        action === "export_status"
          ? await service.getMultiTaxiTripExportJobForRead(jobId, exporter)
          : await service.issueMultiTaxiTripExportDownloadForRead(
              jobId,
              exporter,
            );
      response = { status: 200, payload: deepToSnakeCase({ data }) };
    } catch (error) {
      const refusal = error as {
        getStatus: () => number;
        getResponse: () => unknown;
      };
      response = {
        status: refusal.getStatus(),
        payload: deepToSnakeCase(refusal.getResponse()),
      };
    }
    const { page } = createPage(() => response);
    return probeNonOwnedExportRefusal(
      page,
      probeCfg({ foreignExportJob: { ...FOREIGN, jobId } }),
      action,
    );
  }

  it("gets the same refusal for another agency, a colleague and the platform, so ownership stays unverified; own and absent jobs fail", async () => {
    const service = new ReportingFilingService(new AuditNotificationService());
    const create = (owner: EvidenceAccessIdentity, key: string) =>
      service.createMultiTaxiTripExportJob(
        {
          scope: { month: "2026-10" },
          purpose: "Offline refusal control",
          idempotencyKey: key,
        },
        [row],
        owner,
      ).jobId;
    const nonOwned = [
      create(identity("principal-other", FOREIGN.agencyId), "other-agency"),
      create(identity("principal-colleague", AGENCY_ID), "colleague"),
      create(platformAdmin, "platform"),
    ];
    const own = create(exporter, "own");
    await vi.waitFor(() =>
      expect(service.getMultiTaxiTripExportJob(own, exporter).status).toBe(
        "completed",
      ),
    );
    for (const action of ACTIONS) {
      for (const jobId of nonOwned)
        expect(await probeService(service, jobId, action)).toMatchObject({
          claim: "non-owned-export-job-refused",
          foreignAgencyOwnership: { status: "not-verified" },
        });
      await expect(probeService(service, own, action)).rejects.toThrow(
        "http-200-expected-404",
      );
      await expect(
        probeService(service, "JOB-synth-absent", action),
      ).rejects.toThrow("non-owned-export-job-does-not-exist");
    }
  });
});

describe("non-owned export refusal access-log correlation", () => {
  const RUNTIME_SHA = "a".repeat(40);
  const binding = {
    role: "exporter",
    agencyId: AGENCY_ID,
    principalId: "principal-exporter-synth",
    membershipId: "membership-exporter-synth",
    sessionId: "sess-exporter-synth",
    roles: ["agency_exporter"],
  };

  async function observe(forwarded: boolean) {
    const operations: Array<Record<string, unknown>> = [];
    const startedAt = new Date().toISOString();
    for (const action of ACTIONS) {
      const { page } = createPage(() => ({
        status: 404,
        payload: REFUSED,
        ...(forwarded ? { sentRequestId: `req-${action}` } : {}),
      }));
      const facts = await probeNonOwnedExportRefusal(
        page,
        probeCfg({ apiRequestIdForwarded: forwarded }),
        action,
      );
      operations.push(...facts.operations!);
    }
    const window = { startedAt, finishedAt: new Date().toISOString() };
    const records = operations.map((op, index) => ({
      accessId: `acc-synth-${index}`,
      occurredAt: op.observedAt,
      agencyId: AGENCY_ID,
      principalId: binding.principalId,
      membershipId: binding.membershipId,
      sessionId: binding.sessionId,
      action: op.action,
      resourceType: "trip_record_export",
      routeKey: `agency:trip-records:export:${op.action === "export_status" ? "status" : "download"}`,
      resourceId: FOREIGN.jobId,
      filter: {},
      rowCount: null,
      totalCount: null,
      outcome: "denied",
      reasonCode: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND",
      exportManifestHash: null,
      requestId: `req-${String(op.action)}`,
      sourceIpPrefix: "198.51.100.0/24",
      userAgentHash: `sha256:${"1".repeat(64)}`,
    }));
    const evaluate = (auditRecords: typeof records | null, extra = {}) =>
      evaluateAgencyAccessAuditEvidence({
        expectedRuntimeSha: RUNTIME_SHA,
        expectedAgencyId: AGENCY_ID,
        window,
        roleBindings: { exporter: binding },
        operations,
        auditEvidence: auditRecords && {
          runtimeSha: RUNTIME_SHA,
          agencyId: AGENCY_ID,
          collectedAt: window.finishedAt,
          window,
          records: auditRecords,
          ...extra,
        },
      });
    return { evaluate, records };
  }

  it("maps both refusals to their service-layer access-log rows once a request id is provable", async () => {
    const { evaluate, records } = await observe(true);
    expect(evaluate(records)).toMatchObject({
      status: "pass",
      auditStatus: "verified",
      operationResults: ACTIONS.map((action, index) => ({
        operationKey: `exporter:${action}_denied`,
        status: "verified",
        accessId: `acc-synth-${index}`,
        outcome: "denied",
      })),
    });
    // A row for a different job is a contradiction, not a match.
    expect(
      evaluate([{ ...records[0]!, resourceId: "JOB-else" }, records[1]!]),
    ).toMatchObject({
      status: "fail",
      reason: "audit-resource-id-mismatch",
    });
  });

  it("stays pending when the access-log rows are missing or the BFF-stripped request id cannot be matched", async () => {
    const forwarded = await observe(true);
    for (const result of [
      forwarded.evaluate(null),
      forwarded.evaluate([forwarded.records[0]!], { total: 2 }),
    ]) {
      expect(result.status).toBe("pending");
      expect(result.operationResults[1]).toMatchObject({
        operationKey: "exporter:export_download_denied",
        status: "pending",
      });
    }

    const stripped = await observe(false);
    for (const records of [
      null,
      stripped.records,
      stripped.records.slice(0, 1),
    ]) {
      const result = stripped.evaluate(records);
      expect(result.status).toBe("pending");
      expect(result.operationResults.map((entry) => entry.status)).toEqual([
        "pending",
        "pending",
      ]);
    }
  });
});
