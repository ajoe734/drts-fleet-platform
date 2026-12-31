import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordsToCsv } from "../../../../apps/api/src/common/csv";
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";
import { recordsToPdf } from "../../../../apps/api/src/modules/reporting-filing/report-renderers";
import {
  assertLoopbackDatabaseUrl,
  assertLoopbackOrigin,
  buildLocalAcceptanceEvidence,
  checkWorkspacePrerequisites,
  EXPECTED_LIVE_CASE_TITLES,
  extractLiveCaseResults,
  FORBIDDEN_FORMAL_ACCEPTANCE_KEYS,
  parseCliArgs,
  parseSetCookieValue,
  parseTrackedDirtyFiles,
  redactLocalAcceptanceEvidence,
  redactLocalAcceptanceText,
  resolveCandidateShaBinding,
  resolveDatabaseConfig,
  restoreTrackedFiles,
  snapshotTrackedFiles,
  validateLocalAcceptanceInputs,
  // @ts-expect-error -- TS7016: no declaration file for local-stack-acceptance.mjs
} from "../../../e2e/system-remediation/sr-live-doc-001/local-stack-acceptance.mjs";
import {
  createDecodedReportFetch,
  decodeReportJobDetailWire,
  deepToCamelCase,
  getGoogleIdToken,
  snakeToCamelCase,
} from "../../../e2e/system-remediation/sr-live-doc-001/live-document-runner";
import { fetchAndValidateReport } from "../../../e2e/system-remediation/sr-live-doc-001/report-validator";

const SAMPLE_SHA = "a".repeat(40);
const VALID_LIVE_ENV = {
  CANDIDATE_SHA: SAMPLE_SHA,
  SR_LIVE_DOC_LIVE_TARGET_ORIGIN: "http://127.0.0.1:3008",
  SR_LIVE_DOC_LIVE_API_ORIGIN: "http://127.0.0.1:3001",
  SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN: "http://127.0.0.1:3004",
  SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN: "http://127.0.0.1:3002",
  SR_LIVE_DOC_LIVE_BANK_CODE: "acme",
  SR_LIVE_DOC_LIVE_STATEMENT_PATH: "/artifacts/statements/2026-03.pdf",
  SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH:
    "/api/downloads/tenant-invoice/inv-1?manifest_hash=abc",
  SR_LIVE_DOC_LIVE_PLACARD_PATH: "/downloads/placard/p-1?manifest_hash=def",
  SR_LIVE_DOC_LIVE_REPORT_PATH: "/control-plane-proxy/reports/JOB-1/artifact",
  SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH: "/tmp/local-bank-public-key.pem",
  SR_LIVE_DOC_LIVE_SESSION_COOKIE: "bank_finance:acme.sig1",
  SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER: "bank_ops_viewer:acme.sig2",
  SR_LIVE_DOC_TENANT_SESSION_TOKEN: "header.payload.sig3",
  SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT: "header.payload.sig4",
  SR_LIVE_DOC_ID_TOKEN_API: "header.payload.local-synthetic-api-id-token",
};

function makeVitestReport(statusesByTitle: Record<string, string>) {
  return {
    testResults: [
      {
        name: "/repo/tests/e2e/system-remediation/sr-live-doc-001/live-document-acceptance.test.ts",
        assertionResults: Object.entries(statusesByTitle).map(
          ([title, status]) => ({
            title,
            fullName: `suite ${title}`,
            status,
            duration: 12,
            failureMessages:
              status === "failed"
                ? [
                    "Bearer secret-token-abc failed with eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
                  ]
                : [],
          }),
        ),
      },
    ],
  };
}

describe("SR-LIVE-DOC-001-DEV-3: local-stack-acceptance helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("input validation & loopback guard", () => {
    it("accepts a complete loopback input set with a full 40-char SHA", () => {
      expect(validateLocalAcceptanceInputs(VALID_LIVE_ENV)).toEqual({
        valid: true,
        candidateSha: SAMPLE_SHA,
      });
    });

    it("rejects missing or non-40-hex CANDIDATE_SHA", () => {
      expect(() =>
        validateLocalAcceptanceInputs({ ...VALID_LIVE_ENV, CANDIDATE_SHA: "" }),
      ).toThrow(/CANDIDATE_SHA is required/);
      expect(() =>
        validateLocalAcceptanceInputs({
          ...VALID_LIVE_ENV,
          CANDIDATE_SHA: "deadbeef",
        }),
      ).toThrow(/40-character lowercase hex/);
    });

    it("rejects missing session cookies, unsigned cookies, and missing paths", () => {
      expect(() =>
        validateLocalAcceptanceInputs({
          ...VALID_LIVE_ENV,
          SR_LIVE_DOC_LIVE_SESSION_COOKIE: "",
          SR_LIVE_DOC_TENANT_SESSION_TOKEN: "nodotvalue",
          SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH: "",
          SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH: "",
        }),
      ).toThrow(/SR_LIVE_DOC_LIVE_SESSION_COOKIE is required/);
      expect(() =>
        validateLocalAcceptanceInputs({
          ...VALID_LIVE_ENV,
          SR_LIVE_DOC_TENANT_SESSION_TOKEN: "nodotvalue",
        }),
      ).toThrow(/must be a signed\/JWT session cookie/);
      expect(() =>
        validateLocalAcceptanceInputs({
          ...VALID_LIVE_ENV,
          SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH: "",
        }),
      ).toThrow(/SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH is required/);
      expect(() =>
        validateLocalAcceptanceInputs({
          ...VALID_LIVE_ENV,
          SR_LIVE_DOC_ID_TOKEN_API: "",
        }),
      ).toThrow(/SR_LIVE_DOC_ID_TOKEN_API is required/);
    });

    it("rejects shared-dev and non-loopback origins", () => {
      expect(() =>
        assertLoopbackOrigin(
          "https://drts-dev-api-12345.us-central1.run.app",
          "SR_LIVE_DOC_LIVE_API_ORIGIN",
        ),
      ).toThrow(/http:\/\/ on loopback/);
      expect(() =>
        assertLoopbackOrigin(
          "http://example.com:3001",
          "SR_LIVE_DOC_LIVE_API_ORIGIN",
        ),
      ).toThrow(/loopback host/);
      expect(assertLoopbackOrigin("http://127.0.0.1:3001")).toBe(
        "http://127.0.0.1:3001",
      );
      expect(assertLoopbackOrigin("http://localhost:3001")).toBe(
        "http://localhost:3001",
      );
    });
  });

  describe("evidence environment labeling & formal-key exclusion", () => {
    it("labels evidence as local_dev_vm, marks official acceptance false, and omits all 4 formal keys", () => {
      const allPassed = Object.fromEntries(
        EXPECTED_LIVE_CASE_TITLES.map((t: string) => [t, "passed"]),
      );
      const evidence = buildLocalAcceptanceEvidence({
        candidateSha: SAMPLE_SHA,
        workflowSha: SAMPLE_SHA,
        runLabel: "unit-check",
        vitestReport: makeVitestReport(allPassed),
        exitCode: 0,
      });

      expect(evidence.environment).toBe("local_dev_vm");
      expect(evidence.official_acceptance_satisfied).toBe(false);
      expect(evidence.parent_task_id).toBe("SR-LIVE-DOC-001");
      expect(evidence.task_id).toBe("SR-LIVE-DOC-001-DEV-3");
      expect(evidence.candidate_sha).toBe(SAMPLE_SHA);
      expect(evidence.overall_passed).toBe(true);
      expect(evidence.live_cases.allFivePassed).toBe(true);

      for (const forbidden of FORBIDDEN_FORMAL_ACCEPTANCE_KEYS) {
        expect(Object.hasOwn(evidence, forbidden)).toBe(false);
      }
    });

    it("never treats skipped or missing live cases as passed", () => {
      const partial = Object.fromEntries(
        EXPECTED_LIVE_CASE_TITLES.slice(0, 3).map((t: string) => [t, "passed"]),
      );
      partial[EXPECTED_LIVE_CASE_TITLES[3]!] = "skipped";

      const result = extractLiveCaseResults(makeVitestReport(partial));
      expect(result.allFivePassed).toBe(false);
      expect(result.passedCount).toBe(3);
      expect(result.skippedCount).toBe(1);
      expect(result.missingCount).toBe(1);

      const evidence = buildLocalAcceptanceEvidence({
        candidateSha: SAMPLE_SHA,
        workflowSha: SAMPLE_SHA,
        vitestReport: makeVitestReport(partial),
        exitCode: 0,
      });
      expect(evidence.overall_passed).toBe(false);
    });
  });

  describe("de-identification & redaction", () => {
    it("redacts secrets, JWTs, Bearer tokens, cookies, invitation tokens, and private keys", () => {
      const secret = "super-sensitive-random-hex-secret-123456";
      const pem =
        "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----";
      const sample = [
        `secret=${secret}`,
        `Authorization: Bearer abc.def.ghi`,
        `jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.signature123`,
        `Set-Cookie: drts_tenant_session=tok123.sig; HttpOnly`,
        `invite=ti_abcdefghijklmnopqrstuvwxyz012345`,
        `key=${pem}`,
        `{"password":"my-ephemeral-password","invitation_token":"ti_xyz"}`,
      ].join("\n");

      const redacted = redactLocalAcceptanceText(sample, [secret]);
      expect(redacted).not.toContain(secret);
      expect(redacted).not.toContain("abc.def.ghi");
      expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
      expect(redacted).not.toContain("tok123.sig");
      expect(redacted).not.toContain("ti_abcdefghijklmnopqrstuvwxyz012345");
      expect(redacted).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw");
      expect(redacted).not.toContain("my-ephemeral-password");
      expect(redacted).toContain("[REDACTED_PRIVATE_KEY]");
      expect(redacted).toContain("[REDACTED_JWT]");
    });

    it("recursively redacts sensitive keys and nested strings in evidence JSON", () => {
      const redacted = redactLocalAcceptanceEvidence(
        {
          cookie: "drts_tenant_session=secret.val",
          "x-serverless-authorization": "Bearer cloud-run-id-token",
          nested: {
            password: "plain-password",
            privateKeyPem:
              "-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY-----",
            note: "failed with Bearer raw-token-999",
          },
        },
        ["raw-token-999"],
      );

      expect(redacted.cookie).toBe("[REDACTED]");
      expect(redacted["x-serverless-authorization"]).toBe("[REDACTED]");
      expect(redacted.nested.password).toBe("[REDACTED]");
      expect(redacted.nested.privateKeyPem).toBe("[REDACTED]");
      expect(redacted.nested.note).not.toContain("raw-token-999");
      expect(redacted.nested.note).toContain("[REDACTED]");
    });
  });

  describe("parseSetCookieValue", () => {
    it("extracts the requested cookie from multiple Set-Cookie headers", () => {
      const headers = [
        "drts_bank_console_role=role.sig1; Path=/; HttpOnly",
        "drts_bank_console_session=bank_finance:acme.sig2; Path=/; HttpOnly; SameSite=Lax",
      ];
      expect(parseSetCookieValue(headers, "drts_bank_console_session")).toBe(
        "bank_finance:acme.sig2",
      );
      expect(parseSetCookieValue(headers, "missing_cookie")).toBeNull();
    });
  });

  describe("getGoogleIdToken loopback guard", () => {
    it("returns null only when local loopback opt-in is true on loopback without WIF creds", async () => {
      vi.stubEnv("SR_LIVE_DOC_ALLOW_LOCAL_LOOPBACK_NO_WIF", "true");
      vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
      vi.stubEnv("GOOGLE_GHA_CREDS_PATH", "");

      await expect(
        getGoogleIdToken("http://127.0.0.1:41234"),
      ).resolves.toBeNull();
      await expect(
        getGoogleIdToken("http://localhost:3001"),
      ).resolves.toBeNull();
    });

    it("still throws for non-loopback origins, missing opt-in, or present WIF creds", async () => {
      vi.stubEnv("SR_LIVE_DOC_ALLOW_LOCAL_LOOPBACK_NO_WIF", "true");
      await expect(
        getGoogleIdToken("https://drts-dev-api-12345.us-central1.run.app"),
      ).rejects.toThrow("Missing injected WIF ID token");

      vi.stubEnv("SR_LIVE_DOC_ALLOW_LOCAL_LOOPBACK_NO_WIF", "false");
      await expect(getGoogleIdToken("http://127.0.0.1:41234")).rejects.toThrow(
        "Missing injected WIF ID token",
      );

      vi.stubEnv("SR_LIVE_DOC_ALLOW_LOCAL_LOOPBACK_NO_WIF", "true");
      vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/tmp/wif.json");
      await expect(getGoogleIdToken("http://127.0.0.1:41234")).rejects.toThrow(
        "Missing injected WIF ID token",
      );
    });
  });

  describe("F1: incident_register snake_case wire decoding & non-empty report enforcement", () => {
    const EXPECTED_18_CAMEL_HEADERS = [
      "title",
      "status",
      "category",
      "location",
      "severity",
      "createdAt",
      "updatedAt",
      "assignedTo",
      "exportedAt",
      "incidentId",
      "occurredAt",
      "reportedBy",
      "relatedOrderId",
      "resolutionNote",
      "relatedDriverId",
      "relatedVehicleId",
      "relatedComplaintCaseNo",
      "serviceRecoveryActionCount",
    ];

    const WIRE_ROW_1 = {
      title: "synthetic probe",
      status: "open",
      category: "other",
      location: null,
      severity: "low",
      created_at: "2026-12-23T18:47:28.261Z",
      updated_at: "2026-12-23T18:47:28.261Z",
      assigned_to: null,
      exported_at: "2026-12-23T18:47:28.383Z",
      incident_id: "INC-000001",
      occurred_at: null,
      reported_by: "pa-admin-001",
      related_order_id: null,
      resolution_note: null,
      related_driver_id: null,
      related_vehicle_id: null,
      related_complaint_case_no: null,
      service_recovery_action_count: 0,
    };

    const WIRE_ROW_2 = {
      ...WIRE_ROW_1,
      title: "synthetic probe 2",
      incident_id: "INC-000002",
      severity: "medium",
    };

    function makeReportMockFetch(
      wireRows: Array<Record<string, unknown>>,
      csvBody: string,
      jobId = "JOB-INC-1",
    ): typeof fetch {
      return (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/artifact")) {
          return new Response(csvBody, {
            status: 200,
            headers: {
              "content-type": "text/csv; charset=utf-8",
              "x-drts-candidate-sha": SAMPLE_SHA,
            },
          });
        }
        return new Response(
          JSON.stringify({
            data: {
              job_id: jobId,
              job_type: "incident_register",
              format: "csv",
              status: "completed",
              rows: wireRows,
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-drts-candidate-sha": SAMPLE_SHA,
            },
          },
        );
      }) as typeof fetch;
    }

    it("decodes snake_case keys matching api-client deepToCamelCase rule and preserves order & values", () => {
      expect(snakeToCamelCase("service_recovery_action_count")).toBe(
        "serviceRecoveryActionCount",
      );
      expect(
        deepToCamelCase({
          outer_key: [{ nested_key: "keep_snake_value" }],
        }),
      ).toEqual({
        outerKey: [{ nestedKey: "keep_snake_value" }],
      });

      const decoded = decodeReportJobDetailWire({
        job_id: "JOB-INC-1",
        job_type: "incident_register",
        format: "csv",
        status: "completed",
        rows: [WIRE_ROW_1],
      });
      const decodedRows = decoded.rows as Array<Record<string, unknown>>;
      expect(decodedRows).toHaveLength(1);
      expect(Object.keys(decodedRows[0]!)).toEqual(EXPECTED_18_CAMEL_HEADERS);
      expect(decodedRows[0]!.incidentId).toBe("INC-000001");
      expect(decodedRows[0]!.reportedBy).toBe("pa-admin-001");
      expect(decodedRows[0]!.serviceRecoveryActionCount).toBe(0);
    });

    it("passes full 18-column CSV comparison after decoding snake_case wire rows", async () => {
      const camelRow = deepToCamelCase(WIRE_ROW_1) as Record<string, unknown>;
      const expectedCsv = recordsToCsv([camelRow]);
      await expect(
        fetchAndValidateReport(
          "/control-plane-proxy/reports/JOB-INC-1/artifact",
          "http://127.0.0.1:3002",
          {},
          SAMPLE_SHA,
          createDecodedReportFetch(makeReportMockFetch([WIRE_ROW_1], expectedCsv)),
        ),
      ).resolves.toBeUndefined();
    });

    it("rejects empty rows even when artifact is 0 bytes", async () => {
      await expect(
        fetchAndValidateReport(
          "/control-plane-proxy/reports/JOB-INC-1/artifact",
          "http://127.0.0.1:3002",
          {},
          SAMPLE_SHA,
          createDecodedReportFetch(makeReportMockFetch([], "")),
        ),
      ).rejects.toThrow(/empty rows/i);
    });

    it("rejects non-empty rows when artifact is 0 bytes", async () => {
      await expect(
        fetchAndValidateReport(
          "/control-plane-proxy/reports/JOB-INC-1/artifact",
          "http://127.0.0.1:3002",
          {},
          SAMPLE_SHA,
          createDecodedReportFetch(makeReportMockFetch([WIRE_ROW_1], "")),
        ),
      ).rejects.toThrow(/0 bytes/i);
    });

    it("rejects renamed CSV header column", async () => {
      const camelRow = deepToCamelCase(WIRE_ROW_1) as Record<string, unknown>;
      const badHeaderCsv = recordsToCsv([camelRow]).replace(
        '"incidentId"',
        '"incidentCode"',
      );
      await expect(
        fetchAndValidateReport(
          "/control-plane-proxy/reports/JOB-INC-1/artifact",
          "http://127.0.0.1:3002",
          {},
          SAMPLE_SHA,
          createDecodedReportFetch(makeReportMockFetch([WIRE_ROW_1], badHeaderCsv)),
        ),
      ).rejects.toThrow();
    });

    it("rejects swapped CSV column order", async () => {
      const camelRow = deepToCamelCase(WIRE_ROW_1) as Record<string, unknown>;
      const lines = recordsToCsv([camelRow]).split("\r\n");
      const swapFirstTwo = (line: string) => {
        const cols = line.split(",");
        return [cols[1], cols[0], ...cols.slice(2)].join(",");
      };
      const reorderedCsv = [swapFirstTwo(lines[0]!), swapFirstTwo(lines[1]!)].join(
        "\r\n",
      );
      await expect(
        fetchAndValidateReport(
          "/control-plane-proxy/reports/JOB-INC-1/artifact",
          "http://127.0.0.1:3002",
          {},
          SAMPLE_SHA,
          createDecodedReportFetch(makeReportMockFetch([WIRE_ROW_1], reorderedCsv)),
        ),
      ).rejects.toThrow();
    });

    it("rejects modified cell value", async () => {
      const camelRow = deepToCamelCase(WIRE_ROW_1) as Record<string, unknown>;
      const badValueCsv = recordsToCsv([camelRow]).replace('"low"', '"high"');
      await expect(
        fetchAndValidateReport(
          "/control-plane-proxy/reports/JOB-INC-1/artifact",
          "http://127.0.0.1:3002",
          {},
          SAMPLE_SHA,
          createDecodedReportFetch(makeReportMockFetch([WIRE_ROW_1], badValueCsv)),
        ),
      ).rejects.toThrow();
    });

    it("rejects extra row in CSV", async () => {
      const camel1 = deepToCamelCase(WIRE_ROW_1) as Record<string, unknown>;
      const camel2 = deepToCamelCase(WIRE_ROW_2) as Record<string, unknown>;
      const extraRowCsv = recordsToCsv([camel1, camel2]);
      await expect(
        fetchAndValidateReport(
          "/control-plane-proxy/reports/JOB-INC-1/artifact",
          "http://127.0.0.1:3002",
          {},
          SAMPLE_SHA,
          createDecodedReportFetch(makeReportMockFetch([WIRE_ROW_1], extraRowCsv)),
        ),
      ).rejects.toThrow();
    });

    it("rejects missing row in CSV", async () => {
      const camel1 = deepToCamelCase(WIRE_ROW_1) as Record<string, unknown>;
      const fewerRowCsv = recordsToCsv([camel1]);
      await expect(
        fetchAndValidateReport(
          "/control-plane-proxy/reports/JOB-INC-1/artifact",
          "http://127.0.0.1:3002",
          {},
          SAMPLE_SHA,
          createDecodedReportFetch(
            makeReportMockFetch([WIRE_ROW_1, WIRE_ROW_2], fewerRowCsv),
          ),
        ),
      ).rejects.toThrow();
    });
  });

  describe("F2: DATABASE_URL loopback guard & --no-manage-db validation", () => {
    it("accepts loopback postgres/postgresql URLs", () => {
      expect(
        assertLoopbackDatabaseUrl(
          "postgresql://postgres:postgres@127.0.0.1:5432/drts",
        ),
      ).toBe("postgresql://postgres:postgres@127.0.0.1:5432/drts");
      expect(
        assertLoopbackDatabaseUrl(
          "postgres://postgres:postgres@localhost:5432/drts",
        ),
      ).toBe("postgres://postgres:postgres@localhost:5432/drts");
      expect(
        assertLoopbackDatabaseUrl(
          "postgresql://postgres:postgres@[::1]:5432/drts",
        ),
      ).toBe("postgresql://postgres:postgres@[::1]:5432/drts");
      expect(resolveDatabaseConfig({ databaseUrl: "", noManageDb: false })).toEqual(
        { manageDb: true, externalDbUrl: "" },
      );
      expect(
        resolveDatabaseConfig({
          databaseUrl: "postgresql://postgres:postgres@127.0.0.1:5432/drts",
          noManageDb: true,
        }),
      ).toEqual({
        manageDb: false,
        externalDbUrl: "postgresql://postgres:postgres@127.0.0.1:5432/drts",
      });
    });

    it("rejects non-loopback hosts, non-postgres protocols, and multi-host/query overrides", () => {
      expect(() =>
        assertLoopbackDatabaseUrl(
          "postgresql://u:p@192.0.2.1:5432/shared_dev",
        ),
      ).toThrow(/loopback host/);
      expect(() =>
        assertLoopbackDatabaseUrl(
          "postgresql://u:p@db.shared-dev.internal:5432/drts",
        ),
      ).toThrow(/loopback host/);
      expect(() =>
        assertLoopbackDatabaseUrl("http://127.0.0.1:5432/drts"),
      ).toThrow(/postgres:\/\/ or postgresql:\/\//);
      expect(() =>
        assertLoopbackDatabaseUrl(
          "postgresql://u:p@127.0.0.1:5432,192.0.2.1:5432/drts",
        ),
      ).toThrow(/multi-host/);
      expect(() =>
        assertLoopbackDatabaseUrl(
          "postgresql://u:p@127.0.0.1:5432/drts?host=192.0.2.1",
        ),
      ).toThrow(/query parameter "host"/);
      expect(() =>
        assertLoopbackDatabaseUrl(
          "postgresql://u:p@127.0.0.1:5432/drts?hostaddr=192.0.2.1",
        ),
      ).toThrow(/query parameter "hostaddr"/);
    });

    it("rejects --no-manage-db when DATABASE_URL is missing", () => {
      expect(() =>
        resolveDatabaseConfig({ databaseUrl: "", noManageDb: true }),
      ).toThrow(/--no-manage-db requires DATABASE_URL/);
    });
  });

  describe("F3: CANDIDATE_SHA HEAD binding & tracked dirty state", () => {
    it("accepts empty or matching CANDIDATE_SHA and rejects mismatched or invalid SHA", () => {
      expect(
        resolveCandidateShaBinding({ envCandidateSha: "", headSha: SAMPLE_SHA }),
      ).toBe(SAMPLE_SHA);
      expect(
        resolveCandidateShaBinding({
          envCandidateSha: SAMPLE_SHA,
          headSha: SAMPLE_SHA,
        }),
      ).toBe(SAMPLE_SHA);
      expect(() =>
        resolveCandidateShaBinding({
          envCandidateSha: "f".repeat(40),
          headSha: SAMPLE_SHA,
        }),
      ).toThrow(/CANDIDATE_SHA mismatch/);
      expect(() =>
        resolveCandidateShaBinding({
          envCandidateSha: "not-a-sha",
          headSha: SAMPLE_SHA,
        }),
      ).toThrow(/Invalid CANDIDATE_SHA/);
    });

    it("parses tracked dirty files while ignoring untracked files", () => {
      expect(parseTrackedDirtyFiles("")).toEqual({
        tracked_dirty: false,
        tracked_dirty_files: [],
      });
      expect(parseTrackedDirtyFiles("?? .local/tmp.txt\n")).toEqual({
        tracked_dirty: false,
        tracked_dirty_files: [],
      });
      expect(
        parseTrackedDirtyFiles(
          " M apps/bank-console-web/next-env.d.ts\nM  docs/foo.md\n?? ignored.txt\n",
        ),
      ).toEqual({
        tracked_dirty: true,
        tracked_dirty_files: [
          "apps/bank-console-web/next-env.d.ts",
          "docs/foo.md",
        ],
      });
    });

    it("records git dirty state and marks interrupted runs as not passed", () => {
      const allPassed = Object.fromEntries(
        EXPECTED_LIVE_CASE_TITLES.map((t: string) => [t, "passed"]),
      );
      const evidence = buildLocalAcceptanceEvidence({
        candidateSha: SAMPLE_SHA,
        workflowSha: SAMPLE_SHA,
        vitestReport: makeVitestReport(allPassed),
        exitCode: 0,
        gitState: {
          tracked_dirty: true,
          tracked_dirty_files: ["apps/bank-console-web/next-env.d.ts"],
        },
        interruptedBySignal: "SIGTERM",
      });
      expect(evidence.git_tracked_dirty).toBe(true);
      expect(evidence.git_tracked_dirty_files).toEqual([
        "apps/bank-console-web/next-env.d.ts",
      ]);
      expect(evidence.interrupted_by_signal).toBe("SIGTERM");
      expect(evidence.overall_passed).toBe(false);
    });
  });

  describe("F4: workspace preflight check & tracked next-env snapshot/restore", () => {
    it("reports missing compiled artifacts and dangling @drts symlinks before starting services", () => {
      const tempRoot = mkdtempSync(join(tmpdir(), "sr-live-doc-preflight-"));
      try {
        const bankAppDir = join(tempRoot, "apps/bank-console-web");
        mkdirSync(join(bankAppDir, "node_modules/@drts"), { recursive: true });
        writeFileSync(
          join(bankAppDir, "package.json"),
          JSON.stringify({
            name: "@drts/bank-console-web",
            dependencies: { "@drts/tenant-auth": "workspace:*", next: "16" },
          }),
        );
        symlinkSync(
          "/nonexistent/old-worktree/packages/tenant-auth",
          join(bankAppDir, "node_modules/@drts/tenant-auth"),
        );

        let errorMessage = "";
        try {
          checkWorkspacePrerequisites(tempRoot);
        } catch (err) {
          errorMessage = err instanceof Error ? err.message : String(err);
        }
        expect(errorMessage).toContain("apps/api/dist/main.js");
        expect(errorMessage).toContain("@drts/tenant-auth");
        expect(errorMessage).toContain("dangling symlink");
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it("passes preflight when compiled artifacts and app dependencies resolve", () => {
      const tempRoot = mkdtempSync(join(tmpdir(), "sr-live-doc-preflight-ok-"));
      try {
        for (const rel of [
          "apps/api/dist/main.js",
          "packages/contracts/dist/index.js",
          "packages/control-plane-auth/dist/index.js",
        ]) {
          const full = join(tempRoot, rel);
          mkdirSync(join(full, ".."), { recursive: true });
          writeFileSync(full, "export {};\n");
        }
        for (const app of [
          "apps/api",
          "apps/bank-console-web",
          "apps/tenant-console-web",
          "apps/platform-admin-web",
        ]) {
          const appDir = join(tempRoot, app);
          mkdirSync(join(appDir, "node_modules/@drts/contracts"), {
            recursive: true,
          });
          writeFileSync(
            join(appDir, "package.json"),
            JSON.stringify({
              name: app,
              dependencies: { "@drts/contracts": "workspace:*" },
            }),
          );
          writeFileSync(
            join(appDir, "node_modules/@drts/contracts/package.json"),
            JSON.stringify({
              name: "@drts/contracts",
              main: "./dist/index.js",
            }),
          );
          mkdirSync(join(appDir, "node_modules/@drts/contracts/dist"), {
            recursive: true,
          });
          writeFileSync(
            join(appDir, "node_modules/@drts/contracts/dist/index.js"),
            "",
          );
          if (app.endsWith("-web")) {
            mkdirSync(join(appDir, "node_modules/next"), { recursive: true });
            writeFileSync(
              join(appDir, "node_modules/next/package.json"),
              JSON.stringify({ name: "next" }),
            );
          }
        }
        expect(checkWorkspacePrerequisites(tempRoot)).toEqual({ ok: true });
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it("restores modified tracked files to their exact original snapshot bytes", () => {
      const tempRoot = mkdtempSync(join(tmpdir(), "sr-live-doc-restore-"));
      try {
        const rel = "apps/bank-console-web/next-env.d.ts";
        const full = join(tempRoot, rel);
        mkdirSync(join(full, ".."), { recursive: true });
        const original = '/// <reference types="next" />\nimport "./.next/types/routes.d.ts";\n';
        writeFileSync(full, original);

        const snap = snapshotTrackedFiles(tempRoot, [rel]);
        writeFileSync(full, '/// <reference types="next" />\nimport "./.next/dev/types/routes.d.ts";\n');

        const restored = restoreTrackedFiles(snap);
        expect(restored).toEqual([rel]);
        expect(readFileSync(full, "utf8")).toBe(original);
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });
  });

  describe("CLI argument parsing", () => {
    it("rejects removed --no-ephemeral-db flag and parses supported options", () => {
      expect(() => parseCliArgs(["--no-ephemeral-db"])).toThrow(
        /Unknown CLI argument: --no-ephemeral-db/,
      );
      const parsed = parseCliArgs([
        "--no-manage-db",
        "--run-label",
        "check-1",
        "--evidence-out",
        "/tmp/ev.json",
        "--log-out",
        "/tmp/run.log",
      ]);
      expect(parsed).toEqual({
        noManageDb: true,
        runLabel: "check-1",
        evidenceOut: "/tmp/ev.json",
        logOut: "/tmp/run.log",
      });
    });

    it("does not override vitest per-case timeout with --testTimeout in local-stack-acceptance.mjs", () => {
      const scriptSource = readFileSync(
        join(
          process.cwd(),
          "tests/e2e/system-remediation/sr-live-doc-001/local-stack-acceptance.mjs",
        ),
        "utf8",
      );
      expect(scriptSource).not.toContain("--testTimeout=");
      expect(scriptSource).not.toContain('"--testTimeout"');
    });
  });

  describe("SR-LIVE-DOC-001-DEV-10: six_month_operations_summary PDF preserves complaintsByCategory raw keys", () => {
    const serverRow = {
      from: "2026-07-01",
      to: "2026-12-31",
      businessArea: "taipei",
      serviceProductCode: "enterprise_dispatch",
      demandRequestCount: 12,
      actualDispatchCount: 10,
      completedTripCount: 9,
      cancelledOrderCount: 1,
      averageDispatchableVehicleCount: null,
      validSnapshotCount: 0,
      expectedSnapshotCount: 180,
      snapshotCoverageRate: 0,
      complaintCount: 239,
      complaintsByCategory: {
        fare_dispute: 6,
        driver_service: 203,
        lost_and_found: 30,
      },
    };

    it("keeps deepToCamelCase unchanged while decodeReportJobDetailWire preserves raw complaintsByCategory keys and key order", () => {
      // Shared helper contract must remain untouched.
      expect(
        deepToCamelCase({
          complaints_by_category: {
            fare_dispute: 6,
            driver_service: 203,
            lost_and_found: 30,
          },
        }),
      ).toEqual({
        complaintsByCategory: {
          fareDispute: 6,
          driverService: 203,
          lostAndFound: 30,
        },
      });

      const wireDetail = deepToSnakeCase({
        jobId: "JOB-SUM-1",
        jobType: "six_month_operations_summary",
        format: "pdf",
        status: "completed",
        rows: [serverRow],
      });
      const decoded = decodeReportJobDetailWire(wireDetail);
      const decodedRows = decoded.rows as Array<Record<string, unknown>>;
      expect(decodedRows).toHaveLength(1);
      expect(Object.keys(decodedRows[0]!)).toEqual(Object.keys(serverRow));
      expect(decodedRows[0]!.serviceProductCode).toBe("enterprise_dispatch");
      expect(decodedRows[0]!.complaintsByCategory).toEqual({
        fare_dispute: 6,
        driver_service: 203,
        lost_and_found: 30,
      });
      expect(
        Object.keys(
          decodedRows[0]!.complaintsByCategory as Record<string, unknown>,
        ),
      ).toEqual(["fare_dispute", "driver_service", "lost_and_found"]);
    });

    it(
      "passes six_month_operations_summary PDF comparison and rejects altered category keys or counts",
      async () => {
        const jobId = "JOB-SUM-PDF-1";
        const pdfBytes = await recordsToPdf(
          [serverRow],
          `six_month_operations_summary — ${jobId}`,
        );
        const wireBody = {
          data: deepToSnakeCase({
            jobId,
            jobType: "six_month_operations_summary",
            format: "pdf",
            status: "completed",
            rows: [serverRow],
          }),
        };

        const makePdfFetch = (bytes: Buffer): typeof fetch =>
          (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes("/artifact")) {
              return new Response(new Uint8Array(bytes), {
                status: 200,
                headers: {
                  "content-type": "application/pdf",
                  "x-drts-candidate-sha": SAMPLE_SHA,
                },
              });
            }
            return new Response(JSON.stringify(wireBody), {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-drts-candidate-sha": SAMPLE_SHA,
              },
            });
          }) as typeof fetch;

        await expect(
          fetchAndValidateReport(
            `/control-plane-proxy/reports/${jobId}/artifact`,
            "http://127.0.0.1:3002",
            {},
            SAMPLE_SHA,
            createDecodedReportFetch(makePdfFetch(pdfBytes)),
          ),
        ).resolves.toBeUndefined();

        const tamperedPdf = await recordsToPdf(
          [
            {
              ...serverRow,
              complaintsByCategory: {
                fare_dispute: 7,
                driver_service: 203,
                lost_and_found: 30,
              },
            },
          ],
          `six_month_operations_summary — ${jobId}`,
        );
        await expect(
          fetchAndValidateReport(
            `/control-plane-proxy/reports/${jobId}/artifact`,
            "http://127.0.0.1:3002",
            {},
            SAMPLE_SHA,
            createDecodedReportFetch(makePdfFetch(tamperedPdf)),
          ),
        ).rejects.toThrow();
      },
      30_000,
    );
  });
});
