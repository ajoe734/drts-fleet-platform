import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EntryRunnerInputError,
  assertEvidenceHasNoSecrets,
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
