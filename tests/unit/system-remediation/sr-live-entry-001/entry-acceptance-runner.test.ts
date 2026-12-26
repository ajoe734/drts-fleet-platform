import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  EntryRunnerInputError,
  assertEvidenceHasNoSecrets,
  buildVerifierEnv,
  realCheckRoleBoundary,
  redactEntrySecrets,
  runEntryAcceptance,
  validateEntryRunnerInputs,
  type EntryRunnerConfig,
  type EntryRunnerEnv,
  type EntrySessionExecutor,
  type RoleBoundaryResult,
  type VerifierRunResult,
} from "../../../e2e/system-remediation/sr-live-entry-001/entry-acceptance-runner";
import {
  AUTHORIZED_DEV_GCP_PROJECT_ID,
  AUTHORIZED_ENTRY_ROLE,
  AUTHORIZED_TENANT_ACTOR_ID,
  AUTHORIZED_TEST_TENANT_ID,
  EntrySessionOverlapError,
} from "../../../e2e/system-remediation/sr-live-entry-001/entry-session";
import { UatEvidenceRecorder } from "../../../e2e/system-remediation/shared";

const VALID_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const SYNTHETIC_SESSION_TOKEN = "synthetic-short-lived-session-token-98765";

function baseEnv(overrides: Partial<EntryRunnerEnv> = {}): EntryRunnerEnv {
  return {
    DRTS_CANDIDATE_SHA: VALID_SHA,
    WORKFLOW_SHA: VALID_SHA,
    DRTS_LIVE_ENTRY_ALLOWED_TARGETS:
      "https://api.dev.drts-fleet.example.com,https://tenant.dev.drts-fleet.example.com,https://platform.dev.drts-fleet.example.com,https://ops.dev.drts-fleet.example.com",
    DRTS_LIVE_ENTRY_API_ORIGIN: "https://api.dev.drts-fleet.example.com",
    DRTS_LIVE_ENTRY_TENANT_ORIGIN: "https://tenant.dev.drts-fleet.example.com",
    DRTS_LIVE_ENTRY_PLATFORM_ORIGIN:
      "https://platform.dev.drts-fleet.example.com",
    DRTS_LIVE_ENTRY_OPS_ORIGIN: "https://ops.dev.drts-fleet.example.com",
    DEV_GCP_PROJECT_ID: AUTHORIZED_DEV_GCP_PROJECT_ID,
    DRTS_LIVE_ENTRY_TEST_TENANT_ID: AUTHORIZED_TEST_TENANT_ID,
    DRTS_LIVE_ENTRY_TENANT_ACTOR_ID: AUTHORIZED_TENANT_ACTOR_ID,
    DRTS_LIVE_ENTRY_AUTHORIZED_ROLES: AUTHORIZED_ENTRY_ROLE,
    DRTS_LIVE_ENTRY_AUTHORIZED_ROLE: AUTHORIZED_ENTRY_ROLE,
    DRTS_LIVE_ENTRY_POSITIVE_ROUTE: "/api/tenant/users",
    DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS: "200",
    DRTS_LIVE_ENTRY_NEGATIVE_ROUTE: "/api/tenant/users",
    DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS: "401",
    DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE: "/api/platform-admin/tenants",
    ...overrides,
  };
}

const PASSING_VERIFIER_STDOUT = `
[1/7] Proving Live Cloud API Health & Endpoint Connectivity...
[2/7] Proving Live Strict Unauthenticated Rejection on Protected API Routes (G6)...
[3/7] Proving Live Tenant Console Session Boundary without Demo Credentials (G1, G2)...
[4/7] Proving Live Tenant Console OIDC Authorization Initiation (G1, G7)...
[5/7] Proving Live Tenant Console Mutating CSRF & Same-Origin Enforcement (G3)...
[6/7] Proving Live Platform Admin & Ops Console Workforce Gateways...
[7/7] Proving Live Zero Sensitive Secret & Token Leakage (G2, G8)...
Live Staging Verification Complete: 12 assertions passed, 0 failures.
`;

function passingVerifierResult(): VerifierRunResult {
  return { exitCode: 0, stdout: PASSING_VERIFIER_STDOUT, stderr: "" };
}

function passingBoundaryResult(candidateSha: string): RoleBoundaryResult {
  return {
    positiveStatus: 200,
    negativeStatus: 401,
    forbiddenStatus: 403,
    deployedCandidateSha: candidateSha,
  };
}

function successfulSessionExecutor(
  token: string = SYNTHETIC_SESSION_TOKEN,
): EntrySessionExecutor {
  return async (_cfg, work) => {
    const controller = new AbortController();
    const value = await work(token, controller.signal);
    return {
      value,
      sessionIssued: true,
      revocationConfirmed: true,
      timedOut: false,
      cancelled: false,
      workError: null,
      revocationError: null,
      trackedSecrets: [token],
    };
  };
}

describe("validateEntryRunnerInputs", () => {
  it("accepts a fully valid configuration without any static session secret", () => {
    const config = validateEntryRunnerInputs(baseEnv());
    expect(config.candidateSha).toBe(VALID_SHA);
    expect(config.apiOrigin).toBe("https://api.dev.drts-fleet.example.com");
    expect(config.authorizedRole).toBe("tenant_admin");
    expect(config.tenantId).toBe(AUTHORIZED_TEST_TENANT_ID);
    expect(config.actorId).toBe(AUTHORIZED_TENANT_ACTOR_ID);
    expect(config.gcpProjectId).toBe(AUTHORIZED_DEV_GCP_PROJECT_ID);
    expect(config.forbiddenRoute).toBe("/api/platform-admin/tenants");
    expect(config.forbiddenExpectedStatus).toBe(403);
    expect("roleSessionToken" in config).toBe(false);
  });

  it("accepts valid 2xx positive, 401/403 negative, and explicit 403 forbidden expected status codes", () => {
    expect(
      validateEntryRunnerInputs(
        baseEnv({ DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS: "201" }),
      ).positiveExpectedStatus,
    ).toBe(201);
    expect(
      validateEntryRunnerInputs(
        baseEnv({ DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS: "204" }),
      ).positiveExpectedStatus,
    ).toBe(204);
    expect(
      validateEntryRunnerInputs(
        baseEnv({ DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS: "403" }),
      ).negativeExpectedStatus,
    ).toBe(403);
    expect(
      validateEntryRunnerInputs(
        baseEnv({ DRTS_LIVE_ENTRY_FORBIDDEN_EXPECTED_STATUS: "403" }),
      ).forbiddenExpectedStatus,
    ).toBe(403);
  });

  it("fails closed when DRTS_CANDIDATE_SHA is missing", () => {
    const env = baseEnv({ DRTS_CANDIDATE_SHA: undefined });
    expect(() => validateEntryRunnerInputs(env)).toThrow(EntryRunnerInputError);
  });

  it("rejects a malformed / non-40-hex candidate SHA (wrong SHA)", () => {
    const env = baseEnv({ DRTS_CANDIDATE_SHA: "not-a-real-sha" });
    expect(() => validateEntryRunnerInputs(env)).toThrow(/40-character/);
  });

  it("rejects a target origin outside the explicit allowlist (wrong target)", () => {
    const env = baseEnv({
      DRTS_LIVE_ENTRY_API_ORIGIN: "https://attacker.example.com",
    });
    expect(() => validateEntryRunnerInputs(env)).toThrow(
      /DRTS_LIVE_ENTRY_ALLOWED_TARGETS/,
    );
  });

  it("rejects a historical-default-shaped origin that is not in the allowlist", () => {
    const env = baseEnv({
      DRTS_LIVE_ENTRY_API_ORIGIN:
        "https://api.staging.drts-fleet.cctech-support.com",
    });
    expect(() => validateEntryRunnerInputs(env)).toThrow(EntryRunnerInputError);
  });

  it.each([
    ["missing project", { DEV_GCP_PROJECT_ID: undefined }],
    ["wrong project", { DEV_GCP_PROJECT_ID: "other-project" }],
    ["missing tenant", { DRTS_LIVE_ENTRY_TEST_TENANT_ID: undefined }],
    ["wrong tenant", { DRTS_LIVE_ENTRY_TEST_TENANT_ID: "other-tenant" }],
    ["missing actor", { DRTS_LIVE_ENTRY_TENANT_ACTOR_ID: undefined }],
    ["wrong actor", { DRTS_LIVE_ENTRY_TENANT_ACTOR_ID: "other-actor" }],
    [
      "non-tenant_admin role",
      {
        DRTS_LIVE_ENTRY_AUTHORIZED_ROLES: "ops_user",
        DRTS_LIVE_ENTRY_AUTHORIZED_ROLE: "ops_user",
      },
    ],
  ])("fails closed on unauthorized grant input: %s", (_label, overrides) => {
    expect(() => validateEntryRunnerInputs(baseEnv(overrides))).toThrow(
      EntryRunnerInputError,
    );
  });

  it("rejects a role not present in the explicit authorized-role allowlist (wrong role)", () => {
    const env = baseEnv({
      DRTS_LIVE_ENTRY_AUTHORIZED_ROLES: "tenant_viewer",
      DRTS_LIVE_ENTRY_AUTHORIZED_ROLE: "tenant_admin",
    });
    expect(() => validateEntryRunnerInputs(env)).toThrow(/allowlist/);
  });

  it("rejects a fixture/demo persona role even if it were placed in the allowlist (wrong role)", () => {
    const env = baseEnv({
      DRTS_LIVE_ENTRY_AUTHORIZED_ROLES: "tenant_admin,demo_admin",
      DRTS_LIVE_ENTRY_AUTHORIZED_ROLE: "demo_admin",
    });
    expect(() => validateEntryRunnerInputs(env)).toThrow(
      /fixture\/demo persona/,
    );
  });

  it("rejects a baseline UAT fixture persona role name (wrong role)", () => {
    const env = baseEnv({
      DRTS_LIVE_ENTRY_AUTHORIZED_ROLES: "platform_admin",
      DRTS_LIVE_ENTRY_AUTHORIZED_ROLE: "platform_admin",
    });
    expect(() => validateEntryRunnerInputs(env)).toThrow(EntryRunnerInputError);
  });

  it("rejects a non-numeric expected status code", () => {
    const env = baseEnv({ DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS: "ok" });
    expect(() => validateEntryRunnerInputs(env)).toThrow(/HTTP status code/);
  });

  it("fails closed when DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE is missing or blank", () => {
    expect(() =>
      validateEntryRunnerInputs(
        baseEnv({ DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE: undefined }),
      ),
    ).toThrow(EntryRunnerInputError);
    expect(() =>
      validateEntryRunnerInputs(
        baseEnv({ DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE: "   " }),
      ),
    ).toThrow(EntryRunnerInputError);
  });

  it.each([
    "DRTS_LIVE_ENTRY_POSITIVE_ROUTE",
    "DRTS_LIVE_ENTRY_NEGATIVE_ROUTE",
    "DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE",
  ] as const)(
    "rejects absolute URL, double-slash, backslash, control-char, and non-slash %s",
    (envKey) => {
      for (const badRoute of [
        "https://attacker.example.com/steal",
        "http://attacker.example.com/steal",
        "//attacker.example.com/steal",
        "\\\\attacker.example.com/steal",
        "/\\attacker.example.com/steal",
        "/ops\\dispatch",
        "ops/dispatch/board",
        "/\t/attacker.example.com/steal",
      ]) {
        expect(() =>
          validateEntryRunnerInputs(baseEnv({ [envKey]: badRoute })),
        ).toThrow(EntryRunnerInputError);
      }
    },
  );

  it("rejects non-2xx positive expected status codes", () => {
    for (const status of ["199", "300", "302", "401", "403", "404", "500"]) {
      expect(() =>
        validateEntryRunnerInputs(
          baseEnv({ DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS: status }),
        ),
      ).toThrow(/2xx HTTP status code/);
    }
  });

  it("rejects non-401/403 negative expected status codes", () => {
    for (const status of ["200", "204", "302", "400", "404", "500"]) {
      expect(() =>
        validateEntryRunnerInputs(
          baseEnv({ DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS: status }),
        ),
      ).toThrow(/401 or 403/);
    }
  });

  it("rejects non-403 forbidden expected status codes", () => {
    for (const status of ["200", "401", "404", "500"]) {
      expect(() =>
        validateEntryRunnerInputs(
          baseEnv({ DRTS_LIVE_ENTRY_FORBIDDEN_EXPECTED_STATUS: status }),
        ),
      ).toThrow(/403/);
    }
  });
});

describe("runEntryAcceptance", () => {
  let recorder: UatEvidenceRecorder;
  let config: EntryRunnerConfig;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    config = validateEntryRunnerInputs(baseEnv());
    recorder = new UatEvidenceRecorder({
      taskId: "sr-live-entry-001",
      candidateSha: config.candidateSha,
    });
    // Guardrail: the pure orchestration function must never itself reach the
    // network. If it does, this spy throws and the test fails loudly.
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error(
        "runEntryAcceptance must not contact the network directly; use injected deps.",
      );
    });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("passes when SHA, verifier, role boundary, and session revocation all succeed, and records human login caveat", async () => {
    const invokeVerifier = vi.fn().mockResolvedValue(passingVerifierResult());
    const checkRoleBoundary = vi
      .fn()
      .mockResolvedValue(passingBoundaryResult(config.candidateSha));

    const result = await runEntryAcceptance(config, {
      invokeVerifier,
      checkRoleBoundary,
      withSession: successfulSessionExecutor(),
      recorder,
    });

    expect(result.status).toBe("passed");
    expect(result.reasons).toEqual([]);
    expect(invokeVerifier).toHaveBeenCalledWith(config);
    expect(checkRoleBoundary).toHaveBeenCalledWith(
      config,
      SYNTHETIC_SESSION_TOKEN,
      expect.any(AbortSignal),
    );
    expect(
      result.evidence.unimplementedLiveSurfaces.some(
        (s) =>
          s.surface === "human_browser_login" &&
          /API authorization boundaries/i.test(s.reason) &&
          /Google OIDC/i.test(s.reason) &&
          /IAP/i.test(s.reason),
      ),
    ).toBe(true);
    expect(
      result.evidence.consoleLogs.some(
        (entry) =>
          entry.message.includes("issued=true, revocation_confirmed=true") &&
          !entry.message.includes(SYNTHETIC_SESSION_TOKEN),
      ),
    ).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails when the checked-out workflow SHA does not match the candidate SHA (wrong SHA)", async () => {
    const drifted: EntryRunnerConfig = { ...config, workflowSha: OTHER_SHA };
    const result = await runEntryAcceptance(drifted, {
      invokeVerifier: vi.fn().mockResolvedValue(passingVerifierResult()),
      checkRoleBoundary: vi
        .fn()
        .mockResolvedValue(passingBoundaryResult(drifted.candidateSha)),
      withSession: successfulSessionExecutor(),
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(
      /does not match the requested candidate SHA/,
    );
  });

  it("fails when verify-iam-staging-live.mjs exits non-zero", async () => {
    const result = await runEntryAcceptance(config, {
      invokeVerifier: vi.fn().mockResolvedValue({
        exitCode: 1,
        stdout: PASSING_VERIFIER_STDOUT,
        stderr: "boom",
      }),
      checkRoleBoundary: vi
        .fn()
        .mockResolvedValue(passingBoundaryResult(config.candidateSha)),
      withSession: successfulSessionExecutor(),
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/exited with code 1/);
  });

  it("fails on a partial verifier result missing required check sections (partial/skip)", async () => {
    const partialStdout = PASSING_VERIFIER_STDOUT.split("[5/7]")[0] as string;
    const result = await runEntryAcceptance(config, {
      invokeVerifier: vi
        .fn()
        .mockResolvedValue({ exitCode: 0, stdout: partialStdout, stderr: "" }),
      checkRoleBoundary: vi
        .fn()
        .mockResolvedValue(passingBoundaryResult(config.candidateSha)),
      withSession: successfulSessionExecutor(),
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/partial\/skipped result/);
  });

  it("fails when the verifier's own summary reports failing assertions", async () => {
    const failingStdout = PASSING_VERIFIER_STDOUT.replace(
      "Live Staging Verification Complete: 12 assertions passed, 0 failures.",
      "Live Staging Verification Complete: 10 assertions passed, 2 failures.",
    );
    const result = await runEntryAcceptance(config, {
      invokeVerifier: vi
        .fn()
        .mockResolvedValue({ exitCode: 1, stdout: failingStdout, stderr: "" }),
      checkRoleBoundary: vi
        .fn()
        .mockResolvedValue(passingBoundaryResult(config.candidateSha)),
      withSession: successfulSessionExecutor(),
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/2 failing assertion/);
  });

  it("fails when the authorized role does not receive the expected positive status", async () => {
    const result = await runEntryAcceptance(config, {
      invokeVerifier: vi.fn().mockResolvedValue(passingVerifierResult()),
      checkRoleBoundary: vi.fn().mockResolvedValue({
        positiveStatus: 403,
        negativeStatus: 401,
        forbiddenStatus: 403,
        deployedCandidateSha: config.candidateSha,
      }),
      withSession: successfulSessionExecutor(),
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/received HTTP 403/);
  });

  it("fails when the unauthenticated negative boundary is not rejected as expected", async () => {
    const result = await runEntryAcceptance(config, {
      invokeVerifier: vi.fn().mockResolvedValue(passingVerifierResult()),
      checkRoleBoundary: vi.fn().mockResolvedValue({
        positiveStatus: 200,
        negativeStatus: 200,
        forbiddenStatus: 403,
        deployedCandidateSha: config.candidateSha,
      }),
      withSession: successfulSessionExecutor(),
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/negative-boundary request/);
  });

  it("fails when the deployed candidate SHA header does not match", async () => {
    const result = await runEntryAcceptance(config, {
      invokeVerifier: vi.fn().mockResolvedValue(passingVerifierResult()),
      checkRoleBoundary: vi
        .fn()
        .mockResolvedValue(passingBoundaryResult(OTHER_SHA)),
      withSession: successfulSessionExecutor(),
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(
      /Deployed candidate SHA header reported/,
    );
  });

  it("fails closed when session revocation is not confirmed even if all HTTP checks passed", async () => {
    const result = await runEntryAcceptance(config, {
      invokeVerifier: vi.fn().mockResolvedValue(passingVerifierResult()),
      checkRoleBoundary: vi
        .fn()
        .mockResolvedValue(passingBoundaryResult(config.candidateSha)),
      withSession: async () => ({
        value: passingBoundaryResult(config.candidateSha),
        sessionIssued: true,
        revocationConfirmed: false,
        timedOut: false,
        cancelled: false,
        workError: null,
        revocationError: new Error("revocation failed"),
        trackedSecrets: [SYNTHETIC_SESSION_TOKEN],
      }),
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/revocation was not confirmed/i);
  });

  it("fails closed on role-boundary timeout and overlap refusal", async () => {
    const timeoutResult = await runEntryAcceptance(config, {
      invokeVerifier: vi.fn().mockResolvedValue(passingVerifierResult()),
      checkRoleBoundary: vi.fn(),
      withSession: async () => ({
        value: undefined,
        sessionIssued: true,
        revocationConfirmed: true,
        timedOut: true,
        cancelled: false,
        workError: new Error("timed out"),
        revocationError: null,
        trackedSecrets: [SYNTHETIC_SESSION_TOKEN],
      }),
      recorder,
    });
    expect(timeoutResult.status).toBe("failed");
    expect(timeoutResult.reasons.join(" ")).toMatch(/timed out/i);

    const overlapRecorder = new UatEvidenceRecorder({
      taskId: "sr-live-entry-001",
      candidateSha: config.candidateSha,
    });
    const overlapResult = await runEntryAcceptance(config, {
      invokeVerifier: vi.fn().mockResolvedValue(passingVerifierResult()),
      checkRoleBoundary: vi.fn(),
      withSession: async () => ({
        value: undefined,
        sessionIssued: false,
        revocationConfirmed: false,
        timedOut: false,
        cancelled: false,
        workError: new EntrySessionOverlapError(
          'Conflicting workflow "deploy-dev.yml" has active run(s).',
        ),
        revocationError: null,
        trackedSecrets: [],
      }),
      recorder: overlapRecorder,
    });
    expect(overlapResult.status).toBe("failed");
    expect(overlapResult.reasons.join(" ")).toMatch(/deploy-dev\.yml/);
  });

  it("redacts fake tokens, fake JWTs, fake emails, and fake passwords from evidence and logs", async () => {
    const fakeJwtToken = [
      "eyJhbGciOiJSUzI1NiJ9",
      "eyJzdWIiOiJmYWtlLXVzZXIifQ",
      "fake_signature_value_12345",
    ].join(".");
    const fakeEmail = ["fake", "person"].join(".") + "@" + "example.invalid";
    const fakePassword = "FakePassword!2026Secret";
    const invokeVerifier = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: `${PASSING_VERIFIER_STDOUT}\nBearer ${SYNTHETIC_SESSION_TOKEN}\njwt=${fakeJwtToken}\nemail=${fakeEmail}\npassword=${fakePassword}\n::add-mask::${SYNTHETIC_SESSION_TOKEN}`,
      stderr: `stderr leak ${SYNTHETIC_SESSION_TOKEN} ${fakeEmail} password=${fakePassword}`,
    });

    const result = await runEntryAcceptance(config, {
      invokeVerifier,
      checkRoleBoundary: vi
        .fn()
        .mockResolvedValue(passingBoundaryResult(config.candidateSha)),
      withSession: successfulSessionExecutor(SYNTHETIC_SESSION_TOKEN),
      recorder,
    });

    const serialized = JSON.stringify(result.evidence);
    expect(serialized).not.toContain(SYNTHETIC_SESSION_TOKEN);
    expect(serialized).not.toContain(fakeJwtToken);
    expect(serialized).not.toContain(fakeEmail);
    expect(serialized).not.toContain("example.invalid");
    expect(serialized).not.toContain(fakePassword);
    expect(serialized).not.toContain("::add-mask::");
    expect(() =>
      assertEvidenceHasNoSecrets(serialized, [SYNTHETIC_SESSION_TOKEN]),
    ).not.toThrow();

    expect(result.evidence.httpCalls).toHaveLength(3);
    expect(result.evidence.httpCalls[0]?.actorRole).toBe(config.authorizedRole);
    expect(result.evidence.httpCalls[1]?.actorRole).toBe("unauthenticated");
    expect(result.evidence.httpCalls[1]?.statusCode).toBe(401);
    expect(result.evidence.httpCalls[2]?.actorRole).toBe(
      `${config.authorizedRole}:forbidden`,
    );
    expect(result.evidence.httpCalls[2]?.statusCode).toBe(403);
    const consoleMessages = result.evidence.consoleLogs
      .map((entry) => entry.message)
      .join("\n");
    expect(consoleMessages).toMatch(/Unauthenticated rejection check:/);
    expect(consoleMessages).toMatch(/Authenticated forbidden check/);

    expect(
      redactEntrySecrets(`token=${SYNTHETIC_SESSION_TOKEN}`, [
        SYNTHETIC_SESSION_TOKEN,
      ]),
    ).not.toContain(SYNTHETIC_SESSION_TOKEN);
    expect(() =>
      assertEvidenceHasNoSecrets(`{"x":"${fakeEmail}"}`, []),
    ).toThrow(/email address/);
    expect(() =>
      assertEvidenceHasNoSecrets(`{"x":"${fakeJwtToken}"}`, []),
    ).toThrow(/JWT/);
  });

  it("fails when verifier summary reports 0 assertions passed, 0 failures", async () => {
    const zeroPassStdout = PASSING_VERIFIER_STDOUT.replace(
      "Live Staging Verification Complete: 12 assertions passed, 0 failures.",
      "Live Staging Verification Complete: 0 assertions passed, 0 failures.",
    );
    const result = await runEntryAcceptance(config, {
      invokeVerifier: vi
        .fn()
        .mockResolvedValue({ exitCode: 0, stdout: zeroPassStdout, stderr: "" }),
      checkRoleBoundary: vi
        .fn()
        .mockResolvedValue(passingBoundaryResult(config.candidateSha)),
      withSession: successfulSessionExecutor(),
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/0 passed assertion/);
  });

  it("fails when authenticated forbidden route returns 200, 204, or 401 (privilege escalation)", async () => {
    for (const forbiddenStatus of [200, 204, 401]) {
      const localRecorder = new UatEvidenceRecorder({
        taskId: "sr-live-entry-001",
        candidateSha: config.candidateSha,
      });
      const result = await runEntryAcceptance(config, {
        invokeVerifier: vi.fn().mockResolvedValue(passingVerifierResult()),
        checkRoleBoundary: vi.fn().mockResolvedValue({
          positiveStatus: 200,
          negativeStatus: 401,
          forbiddenStatus,
          deployedCandidateSha: config.candidateSha,
        }),
        withSession: successfulSessionExecutor(),
        recorder: localRecorder,
      });

      expect(result.status).toBe("failed");
      expect(result.reasons.join(" ")).toMatch(
        new RegExp(
          `forbidden-boundary request.*received HTTP ${forbiddenStatus}, expected 403`,
        ),
      );
    }
  });

  it("rejects forged configs with unsafe routes or disallowed statuses before invoking deps", async () => {
    const invokeVerifier = vi.fn().mockResolvedValue(passingVerifierResult());
    const checkRoleBoundary = vi
      .fn()
      .mockResolvedValue(passingBoundaryResult(config.candidateSha));
    const withSession = vi.fn();

    const forgedConfigs: EntryRunnerConfig[] = [
      { ...config, positiveRoute: "https://attacker.example.com/steal" },
      { ...config, negativeRoute: "//attacker.example.com/steal" },
      { ...config, forbiddenRoute: "/\\attacker.example.com/steal" },
      { ...config, positiveExpectedStatus: 500 },
      { ...config, negativeExpectedStatus: 200 },
      { ...config, forbiddenExpectedStatus: 401 },
    ];

    for (const forged of forgedConfigs) {
      await expect(
        runEntryAcceptance(forged, {
          invokeVerifier,
          checkRoleBoundary,
          withSession,
          recorder,
        }),
      ).rejects.toThrow(EntryRunnerInputError);
    }

    expect(invokeVerifier).not.toHaveBeenCalled();
    expect(checkRoleBoundary).not.toHaveBeenCalled();
    expect(withSession).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("realCheckRoleBoundary", () => {
  it("sends positive and forbidden requests with Bearer token and negative request unauthenticated", async () => {
    const config = validateEntryRunnerInputs(baseEnv());
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 200,
          headers: { "x-drts-candidate-sha": config.candidateSha },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));

    const result = await realCheckRoleBoundary(
      config,
      SYNTHETIC_SESSION_TOKEN,
      fetchMock,
    );

    expect(result).toEqual({
      positiveStatus: 200,
      negativeStatus: 401,
      forbiddenStatus: 403,
      deployedCandidateSha: config.candidateSha,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const [positiveUrl, positiveInit] = fetchMock.mock.calls[0]!;
    expect(String(positiveUrl)).toBe(
      "https://api.dev.drts-fleet.example.com/api/tenant/users",
    );
    expect(positiveInit?.redirect).toBe("manual");
    expect(positiveInit?.headers).toEqual({
      authorization: `Bearer ${SYNTHETIC_SESSION_TOKEN}`,
    });

    const [negativeUrl, negativeInit] = fetchMock.mock.calls[1]!;
    expect(String(negativeUrl)).toBe(
      "https://api.dev.drts-fleet.example.com/api/tenant/users",
    );
    expect(negativeInit?.redirect).toBe("manual");
    expect(negativeInit?.headers).toBeUndefined();

    const [forbiddenUrl, forbiddenInit] = fetchMock.mock.calls[2]!;
    expect(String(forbiddenUrl)).toBe(
      "https://api.dev.drts-fleet.example.com/api/platform-admin/tenants",
    );
    expect(forbiddenInit?.redirect).toBe("manual");
    expect(forbiddenInit?.headers).toEqual({
      authorization: `Bearer ${SYNTHETIC_SESSION_TOKEN}`,
    });
  });

  it("rejects absolute URL, double-slash, and backslash routes before sending any request", async () => {
    const config = validateEntryRunnerInputs(baseEnv());
    const fetchMock = vi.fn<typeof fetch>();

    const badConfigs: EntryRunnerConfig[] = [
      { ...config, positiveRoute: "https://attacker.example.com/steal" },
      { ...config, negativeRoute: "//attacker.example.com/steal" },
      { ...config, forbiddenRoute: "\\\\attacker.example.com/steal" },
      { ...config, forbiddenRoute: "/\\attacker.example.com/steal" },
    ];

    for (const badConfig of badConfigs) {
      await expect(
        realCheckRoleBoundary(badConfig, SYNTHETIC_SESSION_TOKEN, fetchMock),
      ).rejects.toThrow(EntryRunnerInputError);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("buildVerifierEnv and runEntryAcceptance secret guard (F3 & suggestion)", () => {
  it("strips GitHub and WIF tokens from verifier subprocess env while keeping runtime vars", () => {
    const childEnv = buildVerifierEnv({
      PATH: "/usr/bin",
      NODE_OPTIONS: "--import file:///stub.mjs",
      GH_TOKEN: "gh-secret",
      GITHUB_TOKEN: "github-secret",
      DRTS_LIVE_ENTRY_WIF_FEDERATED_TOKEN: "wif-secret",
      DRTS_LIVE_ENTRY_WIF_SERVICE_ACCOUNT: "sa@example.iam.gserviceaccount.com",
    });

    expect(childEnv.PATH).toBe("/usr/bin");
    expect(childEnv.NODE_OPTIONS).toBe("--import file:///stub.mjs");
    expect("GH_TOKEN" in childEnv).toBe(false);
    expect("GITHUB_TOKEN" in childEnv).toBe(false);
    expect("DRTS_LIVE_ENTRY_WIF_FEDERATED_TOKEN" in childEnv).toBe(false);
    expect("DRTS_LIVE_ENTRY_WIF_SERVICE_ACCOUNT" in childEnv).toBe(false);
  });

  it("rejects serialized evidence inside runEntryAcceptance if assertEvidenceHasNoSecrets trips", async () => {
    const config = validateEntryRunnerInputs(baseEnv());
    const recorder = new UatEvidenceRecorder({
      taskId: "sr-live-entry-001",
      candidateSha: config.candidateSha,
    });
    // Replacing "REDACTED_SECRET" produces "[REDACTED_SECRET]", which still
    // contains the substring "REDACTED_SECRET", so the in-runner fail-closed
    // assertEvidenceHasNoSecrets check must throw.
    const selfMatchingSecret = "REDACTED_SECRET";
    await expect(
      runEntryAcceptance(config, {
        invokeVerifier: vi.fn().mockResolvedValue({
          exitCode: 0,
          stdout: `${PASSING_VERIFIER_STDOUT}\n${selfMatchingSecret}`,
          stderr: "",
        }),
        checkRoleBoundary: vi
          .fn()
          .mockResolvedValue(passingBoundaryResult(config.candidateSha)),
        withSession: successfulSessionExecutor(selfMatchingSecret),
        recorder,
      }),
    ).rejects.toThrow(/unredacted tracked secret/);
  });

  it("fails closed with failed evidence when abortSignal fires during session teardown", async () => {
    const config = validateEntryRunnerInputs(baseEnv());
    const recorder = new UatEvidenceRecorder({
      taskId: "sr-live-entry-001",
      candidateSha: config.candidateSha,
    });
    const controller = new AbortController();

    const result = await runEntryAcceptance(config, {
      invokeVerifier: vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: PASSING_VERIFIER_STDOUT,
        stderr: "",
      }),
      checkRoleBoundary: vi
        .fn()
        .mockResolvedValue(passingBoundaryResult(config.candidateSha)),
      abortSignal: controller.signal,
      withSession: async () => {
        controller.abort(new Error("late SIGTERM during logout"));
        return {
          value: passingBoundaryResult(config.candidateSha),
          sessionIssued: true,
          revocationConfirmed: true,
          timedOut: false,
          cancelled: false,
          workError: null,
          revocationError: null,
          trackedSecrets: [],
        };
      },
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.evidence.status).toBe("failed");
    expect(
      result.reasons.some((r) =>
        r.includes("interrupted by termination signal"),
      ),
    ).toBe(true);
  });
});

describe("entry-acceptance-runner CLI subprocess regressions (F1, F2, F3)", () => {
  const repoRoot = resolve(import.meta.dirname, "../../../..");
  const runnerScript = resolve(
    repoRoot,
    "tests/e2e/system-remediation/sr-live-entry-001/entry-acceptance-runner.ts",
  );
  const tsxBin = resolve(repoRoot, "apps/api/node_modules/.bin/tsx");
  let tempDir = "";
  let stubPath = "";

  const STUB_SOURCE = `
import { appendFileSync } from "node:fs";
const S = process.env.SCN ?? "ok";
const LOG = process.env.STUB_LOG;
const SHA = process.env.DRTS_CANDIDATE_SHA;
const API = process.env.DRTS_LIVE_ENTRY_API_ORIGIN;
const TEN = process.env.DRTS_LIVE_ENTRY_TENANT_ORIGIN;
const PLAT = process.env.DRTS_LIVE_ENTRY_PLATFORM_ORIGIN;
const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const SESSION = b({ alg: "HS256" }) + "." + b({ sub: "sess" }) + ".FAKESESSIONSIG123";
const idt = (n) => b({ alg: "RS256" }) + "." + b({ iat: 1000 + n, aud: API }) + ".FAKEIDTOKENSIG" + n;
let n = 0;
const j = (body, status = 200, sha = SHA) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...(sha !== null ? { "x-drts-candidate-sha": sha } : {}),
    },
  });
const hang = (init) =>
  new Promise((_, rej) => {
    const k = setInterval(() => {}, 1000);
    init?.signal?.addEventListener("abort", () => {
      clearInterval(k);
      rej(init.signal.reason);
    });
  });

if (process.argv[1]?.endsWith("verify-iam-staging-live.mjs")) {
  appendFileSync(
    LOG,
    JSON.stringify({
      event: "verifier-env",
      hasGhToken: "GH_TOKEN" in process.env,
      hasGithubToken: "GITHUB_TOKEN" in process.env,
      hasWifToken: "DRTS_LIVE_ENTRY_WIF_FEDERATED_TOKEN" in process.env,
      hasWifSa: "DRTS_LIVE_ENTRY_WIF_SERVICE_ACCOUNT" in process.env,
    }) + "\\n",
  );
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const auth = new Headers(init.headers).get("authorization") ?? "";
  const who = auth.includes("FAKESESSIONSIG") ? "session" : auth ? "other" : "anon";
  appendFileSync(LOG, JSON.stringify({ m: init.method ?? "GET", url, who }) + "\\n");
  if (url.startsWith("https://api.github.com/")) return j({ workflow_runs: [] });
  if (url.startsWith("https://iamcredentials.googleapis.com/")) return j({ token: idt(++n) });
  if (url.startsWith(API)) {
    const p = url.slice(API.length);
    if (p === "/health") return j({ status: "ok" }, 200, SHA);
    if (p === "/api/auth/token") {
      return j(
        { token: SESSION, expiresIn: "8h" },
        200,
        S === "token-sha-mismatch" ? "b".repeat(40) : S === "token-sha-missing" ? null : SHA,
      );
    }
    if (p === "/api/auth/session") {
      return j({
        data: {
          active: true,
          identity: {
            realm: "tenant",
            actor_type: "tenant_admin",
            actor_id: "10000000-0000-0000-0000-000000000901",
            tenant_id: "10000000-0000-0000-0000-000000000201",
            roles: ["tenant_admin"],
          },
        },
      });
    }
    if (p === "/api/auth/logout") {
      return S === "logout500"
        ? j({}, 500)
        : j({ data: { revoked: true, logged_out: true } });
    }
    if (p === "/api/tenant/users") {
      if (!auth) return j({}, 401);
      if (S === "hang") return hang(init);
      return j({}, 200, SHA);
    }
    if (p === "/api/platform-admin/tenants") return j({}, 403);
    return j({}, 401);
  }
  if (url.startsWith(TEN)) {
    if (url.includes("/api/auth/session")) return j({ active: false }, 401);
    if (url.includes("/api/auth/login")) {
      return new Response(null, {
        status: 307,
        headers: { location: "https://accounts.google.com/o/oauth2/v2/auth?state=x" },
      });
    }
    if (url.includes("control-plane-proxy")) return j({}, 403);
    return new Response("<html>", { status: 200 });
  }
  if (url.startsWith(PLAT)) return j({}, 403);
  throw new Error("UNEXPECTED " + url);
};
`;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "sr-live-entry-cli-"));
    stubPath = join(tempDir, "stub.mjs");
    writeFileSync(stubPath, STUB_SOURCE, "utf-8");
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function runCliScenario(options: {
    scenario: string;
    signal?: "SIGTERM" | "SIGINT";
    viaBashExec?: boolean;
    envOverrides?: Record<string, string>;
  }) {
    const outDir = mkdtempSync(join(tempDir, `${options.scenario}-`));
    const logPath = join(outDir, "calls.jsonl");
    const evidencePath = join(outDir, "evidence-entry.json");
    const execLogPath = join(outDir, "execution-log.txt");
    const ghEnvPath = join(outDir, "github_env");
    const ghOutputPath = join(outDir, "github_output");
    writeFileSync(logPath, "", "utf-8");
    writeFileSync(ghEnvPath, "", "utf-8");
    writeFileSync(ghOutputPath, "", "utf-8");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SCN: options.scenario,
      STUB_LOG: logPath,
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "ajoe734/drts-fleet-platform",
      GH_TOKEN: "FAKEGHTOKEN777",
      GITHUB_TOKEN: "FAKEGITHUBTOKEN666",
      GITHUB_ENV: ghEnvPath,
      GITHUB_OUTPUT: ghOutputPath,
      DRTS_CANDIDATE_SHA: VALID_SHA,
      WORKFLOW_SHA: VALID_SHA,
      DEV_GCP_PROJECT_ID: AUTHORIZED_DEV_GCP_PROJECT_ID,
      DRTS_LIVE_ENTRY_API_ORIGIN: "https://api.stub.example",
      DRTS_LIVE_ENTRY_TENANT_ORIGIN: "https://tenant.stub.example",
      DRTS_LIVE_ENTRY_PLATFORM_ORIGIN: "https://platform.stub.example",
      DRTS_LIVE_ENTRY_OPS_ORIGIN: "https://ops.stub.example",
      DRTS_LIVE_ENTRY_ALLOWED_TARGETS:
        "https://api.stub.example,https://tenant.stub.example,https://platform.stub.example,https://ops.stub.example",
      DRTS_LIVE_ENTRY_AUTHORIZED_ROLES: AUTHORIZED_ENTRY_ROLE,
      DRTS_LIVE_ENTRY_AUTHORIZED_ROLE: AUTHORIZED_ENTRY_ROLE,
      DRTS_LIVE_ENTRY_POSITIVE_ROUTE: "/api/tenant/users",
      DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS: "200",
      DRTS_LIVE_ENTRY_NEGATIVE_ROUTE: "/api/tenant/users",
      DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS: "401",
      DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE: "/api/platform-admin/tenants",
      DRTS_LIVE_ENTRY_TEST_TENANT_ID: AUTHORIZED_TEST_TENANT_ID,
      DRTS_LIVE_ENTRY_TENANT_ACTOR_ID: AUTHORIZED_TENANT_ACTOR_ID,
      DRTS_LIVE_ENTRY_WIF_SERVICE_ACCOUNT:
        "drts-dev-deployer@drts-dev-devcc-20260825.iam.gserviceaccount.com",
      DRTS_LIVE_ENTRY_WIF_FEDERATED_TOKEN: "FAKEFEDERATED888",
      DRTS_LIVE_ENTRY_EVIDENCE_PATH: evidencePath,
      DRTS_LIVE_ENTRY_EXECUTION_LOG_PATH: execLogPath,
      NODE_OPTIONS: `--import file://${stubPath}`,
      ...options.envOverrides,
    };

    const cmd = options.viaBashExec ? "bash" : tsxBin;
    const args = options.viaBashExec
      ? ["-c", `set -euo pipefail; exec "${tsxBin}" "${runnerScript}"`]
      : [runnerScript];

    const child = spawn(cmd, args, {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    let signalInterval: ReturnType<typeof setInterval> | undefined;
    if (options.signal) {
      signalInterval = setInterval(() => {
        const logText = readFileSync(logPath, "utf-8");
        if (
          logText.includes(
            '"url":"https://api.stub.example/api/tenant/users","who":"session"',
          )
        ) {
          if (signalInterval) clearInterval(signalInterval);
          signalInterval = undefined;
          child.kill(options.signal);
        }
      }, 50);
    }

    const exitCode = await new Promise<number | null>(
      (resolveExit, rejectExit) => {
        child.on("error", rejectExit);
        child.on("close", (code) => {
          if (signalInterval) clearInterval(signalInterval);
          resolveExit(code);
        });
      },
    );

    const lines = readFileSync(logPath, "utf-8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const issuedCount = lines.filter(
      (entry) =>
        entry.m === "POST" &&
        entry.url === "https://api.stub.example/api/auth/token",
    ).length;
    const logoutCount = lines.filter(
      (entry) =>
        entry.m === "POST" &&
        entry.url === "https://api.stub.example/api/auth/logout",
    ).length;
    const verifierEnv = lines.find((entry) => entry.event === "verifier-env");
    const evidenceText = existsSync(evidencePath)
      ? readFileSync(evidencePath, "utf-8")
      : "";
    const evidence = evidenceText
      ? (JSON.parse(evidenceText) as {
          status: string;
          consoleLogs: Array<{ message: string }>;
          errors: Array<{ message: string }>;
        })
      : null;
    const execLogText = existsSync(execLogPath)
      ? readFileSync(execLogPath, "utf-8")
      : "";
    const nonMaskStdout = stdout
      .split("\n")
      .filter((line) => !line.startsWith("::add-mask::"))
      .join("\n");
    const combinedVisible = `${evidenceText}\n${execLogText}\n${nonMaskStdout}\n${stderr}`;

    return {
      exitCode,
      issuedCount,
      logoutCount,
      verifierEnv,
      evidence,
      combinedVisible,
      ghEnvBytes: readFileSync(ghEnvPath).length,
      ghOutputBytes: readFileSync(ghOutputPath).length,
    };
  }

  it("exits 0 on valid run, logs revocation confirmation, strips verifier env, and leaks no secrets", async () => {
    const res = await runCliScenario({ scenario: "ok" });
    expect(res.exitCode).toBe(0);
    expect(res.issuedCount).toBe(1);
    expect(res.logoutCount).toBe(1);
    expect(res.evidence).not.toBeNull();
    expect(res.evidence!.status).toBe("passed");
    expect(
      res.evidence!.consoleLogs.some((c) =>
        c.message.includes("issued=true, revocation_confirmed=true"),
      ),
    ).toBe(true);
    expect(res.verifierEnv).toEqual({
      event: "verifier-env",
      hasGhToken: false,
      hasGithubToken: false,
      hasWifToken: false,
      hasWifSa: false,
    });
    expect(res.ghEnvBytes).toBe(0);
    expect(res.ghOutputBytes).toBe(0);
    expect(res.combinedVisible).not.toContain("FAKESESSIONSIG123");
    expect(res.combinedVisible).not.toContain("FAKEGHTOKEN777");
    expect(res.combinedVisible).not.toContain("FAKEGITHUBTOKEN666");
    expect(res.combinedVisible).not.toContain("FAKEFEDERATED888");
  }, 20_000);

  it("exits 1 when logout returns HTTP 500 even if all checks pass (F3 r-exit)", async () => {
    const res = await runCliScenario({ scenario: "logout500" });
    expect(res.exitCode).toBe(1);
    expect(res.issuedCount).toBe(1);
    expect(res.logoutCount).toBe(1);
    expect(res.evidence).not.toBeNull();
    expect(res.evidence!.status).toBe("failed");
    expect(
      res.evidence!.consoleLogs.some((c) =>
        c.message.includes("issued=true, revocation_confirmed=false"),
      ),
    ).toBe(true);
  }, 20_000);

  it("refuses to run when GITHUB_ACTIONS is not true before invoking verifier or issuing a session", async () => {
    const res = await runCliScenario({
      scenario: "ok",
      envOverrides: { GITHUB_ACTIONS: "false" },
    });
    expect(res.exitCode).toBe(1);
    expect(res.issuedCount).toBe(0);
    expect(res.logoutCount).toBe(0);
    expect(res.verifierEnv).toBeUndefined();
    expect(res.evidence).toBeNull();
    expect(res.combinedVisible).toContain("GITHUB_ACTIONS=true");
  }, 20_000);

  it.each(["token-sha-mismatch", "token-sha-missing"])(
    "revokes minted token and exits 1 on auth/token %s (F1)",
    async (scenario) => {
      const res = await runCliScenario({ scenario });
      expect(res.exitCode).toBe(1);
      expect(res.issuedCount).toBe(1);
      expect(res.logoutCount).toBe(1);
      expect(res.evidence).not.toBeNull();
      expect(res.evidence!.status).toBe("failed");
      expect(res.combinedVisible).not.toContain("FAKESESSIONSIG123");
    },
    20_000,
  );

  it.each([
    ["SIGTERM via bash exec", "SIGTERM", true],
    ["SIGINT direct", "SIGINT", false],
  ] as const)(
    "revokes minted session, writes failed evidence, and exits 1 on %s (F2)",
    async (_label, signal, viaBashExec) => {
      const res = await runCliScenario({
        scenario: "hang",
        signal,
        viaBashExec,
      });
      expect(res.exitCode).toBe(1);
      expect(res.issuedCount).toBe(1);
      expect(res.logoutCount).toBe(1);
      expect(res.evidence).not.toBeNull();
      expect(res.evidence!.status).toBe("failed");
      expect(
        res.evidence!.errors.some((e) =>
          e.message.includes("interrupted by termination signal"),
        ),
      ).toBe(true);
      expect(
        res.evidence!.errors.some((e) => e.message.includes("timed out")),
      ).toBe(false);
      expect(
        res.evidence!.consoleLogs.some((c) =>
          c.message.includes("issued=true, revocation_confirmed=true"),
        ),
      ).toBe(true);
      expect(res.combinedVisible).not.toContain("FAKESESSIONSIG123");
    },
    20_000,
  );
});
