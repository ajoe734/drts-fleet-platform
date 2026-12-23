import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertLoopbackOrigin,
  buildLocalAcceptanceEvidence,
  EXPECTED_LIVE_CASE_TITLES,
  extractLiveCaseResults,
  FORBIDDEN_FORMAL_ACCEPTANCE_KEYS,
  parseSetCookieValue,
  redactLocalAcceptanceEvidence,
  redactLocalAcceptanceText,
  validateLocalAcceptanceInputs,
  // @ts-expect-error -- TS7016: no declaration file for local-stack-acceptance.mjs
} from "../../../e2e/system-remediation/sr-live-doc-001/local-stack-acceptance.mjs";
import { getGoogleIdToken } from "../../../e2e/system-remediation/sr-live-doc-001/live-document-runner";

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
  SR_LIVE_DOC_LIVE_SESSION_COOKIE_TENANT: "header.payload.sig3",
  SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT: "header.payload.sig4",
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
          SR_LIVE_DOC_LIVE_SESSION_COOKIE_TENANT: "nodotvalue",
          SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH: "",
          SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH: "",
        }),
      ).toThrow(/SR_LIVE_DOC_LIVE_SESSION_COOKIE is required/);
      expect(() =>
        validateLocalAcceptanceInputs({
          ...VALID_LIVE_ENV,
          SR_LIVE_DOC_LIVE_SESSION_COOKIE_TENANT: "nodotvalue",
        }),
      ).toThrow(/must be a signed\/JWT session cookie/);
      expect(() =>
        validateLocalAcceptanceInputs({
          ...VALID_LIVE_ENV,
          SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH: "",
        }),
      ).toThrow(/SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH is required/);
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
});
