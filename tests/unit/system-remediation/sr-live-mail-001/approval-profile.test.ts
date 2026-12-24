import { afterEach, describe, expect, it, vi } from "vitest";
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";
import { toApiSuccessEnvelope } from "../../../../apps/api/src/common/api-envelope";
import { PasswordPolicyService } from "../../../../apps/api/src/common/auth/password-policy.service";
import { TotpCredentialRepository } from "../../../../apps/api/src/modules/auth/totp-credential.repository";
import {
  TotpCodeReplayedError,
  TotpService,
} from "../../../../apps/api/src/modules/auth/totp.service";
import {
  APPROVER_DISPLAY_NAME,
  APPROVER_ROLE_CODE,
  ApprovalProfileError,
  generateEphemeralPassword,
  generateTotpCode,
  runSelfProvisionedApproval,
} from "../../../e2e/system-remediation/sr-live-mail-001/approval-profile";
import {
  validateMailRunnerInputs,
  type DeliveryReceipt,
} from "../../../e2e/system-remediation/sr-live-mail-001/mail-acceptance-runner";
import { MailboxObservationError } from "../../../e2e/system-remediation/sr-live-mail-001/mailbox-observer";
import {
  redactObject,
  UatEvidenceRecorder,
} from "../../../e2e/system-remediation/shared";

const sha = "a".repeat(40);
const tenantId = "10000000-0000-0000-0000-000000000201";
const adminActorId = "10000000-0000-0000-0000-000000000901";
const origin = "https://drts-dev-api-r6ykdme3wa-uc.a.run.app";
const approverEmail = "unit+approve@gmail.com";
const approverUserId = "tenant_user_00000000-0000-0000-0000-000000000077";
const ruleId = "rule-00000000-0000-0000-0000-000000000088";
const bookingId = "booking-00000000-0000-0000-0000-000000000099";
const orderId = "00000000-0000-0000-0000-000000000100";
const approvalRequestId =
  "approval-request-00000000-0000-0000-0000-000000000101";
const totpSecret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const recoveryCode0 = "ABCD-EFGH-JKLM-NPQR";
const inviteDeliveryId = "00000000-0000-0000-0000-000000000201";
const newReqDeliveryId = "00000000-0000-0000-0000-000000000202";
const reminderDeliveryId = "00000000-0000-0000-0000-000000000203";
const decisionDeliveryId = "00000000-0000-0000-0000-000000000204";
const pwdToken = "approver-pwd-session-secret-token";
const totpToken = "approver-totp-session-secret-token";
const recoveryToken = "approver-recovery-session-secret-token";
const adminCreateProof = "stepup_admin_create_secret";
const adminRoleProof = "stepup_admin_role_secret";
const approverApproveProof = "stepup_approver_approve_secret";

const config = validateMailRunnerInputs({
  BASE_SHA: sha,
  WORKFLOW_SHA: sha,
  DRTS_CANDIDATE_SHA: sha,
  DRTS_LIVE_MAIL_API_ORIGIN: origin,
  DRTS_LIVE_MAIL_ALLOWED_TARGETS: origin,
  DRTS_LIVE_MAIL_TEST_AUTHORIZED: "true",
  DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
  DRTS_LIVE_MAIL_TEST_TENANT_ID: tenantId,
  DRTS_LIVE_MAIL_TENANT_ACTOR_ID: adminActorId,
  DRTS_LIVE_MAIL_ROLE_SESSION_TOKEN: "admin-session-token",
  DRTS_LIVE_MAIL_STEP_UP_REFERENCE: "admin-stepup-ref",
  DRTS_LIVE_MAIL_AUTHORIZED_RECIPIENT: "unit+invite@gmail.com",
  DRTS_LIVE_MAIL_NON_ALLOWLISTED_RECIPIENT:
    "sr-live-mail-001-negative@reserved.invalid",
  DRTS_LIVE_MAIL_INVITATION_ROLE_CODE: "tenant_viewer",
});

const recorder = () =>
  new UatEvidenceRecorder({ taskId: "sr-live-mail-001", baseSha: sha });

const wire = (data: unknown, status = 200) =>
  new Response(JSON.stringify(deepToSnakeCase(toApiSuccessEnvelope(data))), {
    status,
    headers: { "x-drts-candidate-sha": sha },
  });

const sentReceipt = (id: string): DeliveryReceipt => ({
  status: "sent",
  providerMessageId: `msg-${id}`,
  attempts: 1,
  lastOutcome: "sent",
  errorCode: null,
  readback: { delivery_id: id, status: "sent" },
});

interface MockHarnessOptions {
  existingApprover?: Record<string, unknown>;
  failAt?:
    | "approver_login_totp"
    | "approval_observe_approaching_timeout"
    | "approval_decide";
}

function createHarness(options: MockHarnessOptions = {}) {
  let mockNowMs = Date.UTC(2026, 11, 24, 21, 0, 0);
  const confirmStep = Math.floor(mockNowMs / 1000 / 30);
  const calls: Array<{
    method: string;
    path: string;
    auth: string;
    stepUp: string;
    body: Record<string, unknown> | null;
    idempotencyKey: string;
  }> = [];
  const events: string[] = [];
  let auditCalls = 0;
  let capturedPassword = "";
  let createdRuleBody: Record<string, unknown> | null = null;
  let ruleDisabled = false;
  let totpCleared = false;
  let decidedByAuth = "";

  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname.replace(/^\/api\//, "");
      const method = (init?.method ?? "GET").toUpperCase();
      const hdrs = new Headers(init?.headers);
      const auth = hdrs.get("authorization") ?? "";
      const stepUp = hdrs.get("x-drts-step-up-reference") ?? "";
      const idempotencyKey = hdrs.get("idempotency-key") ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      calls.push({ method, path, auth, stepUp, body, idempotencyKey });

      if (path.startsWith("internal/")) {
        throw new Error(
          "Self-provisioned approval must never call /internal/*",
        );
      }

      if (method === "GET" && path === "tenant/users") {
        events.push("list_users");
        return wire({
          items: options.existingApprover ? [options.existingApprover] : [],
        });
      }
      if (method === "POST" && path === "identity/step-up-proofs") {
        const actionId = String(body?.actionId);
        if (actionId === "tenant:users:create") {
          events.push("stepup_users_create");
          return wire({
            required: true,
            actionId,
            stepUpReference: adminCreateProof,
          });
        }
        if (actionId === "tenant:users:role:update") {
          events.push("stepup_users_role");
          return wire({
            required: true,
            actionId,
            stepUpReference: adminRoleProof,
          });
        }
        if (actionId === "tenant:approval-requests:approve") {
          expect(auth).toBe(`Bearer ${recoveryToken}`);
          events.push("stepup_approve");
          return wire({
            required: true,
            actionId,
            stepUpReference: approverApproveProof,
          });
        }
        throw new Error(`Unexpected step-up action: ${actionId}`);
      }
      if (method === "POST" && path === "tenant/users") {
        expect(stepUp).toBe(adminCreateProof);
        expect(body?.email).toBe(approverEmail);
        expect(body?.roleCode).toBe(APPROVER_ROLE_CODE);
        expect(body?.displayName).toBe(APPROVER_DISPLAY_NAME);
        events.push("invite_create");
        return wire(
          {
            userId: approverUserId,
            tenantId,
            email: approverEmail,
            displayName: APPROVER_DISPLAY_NAME,
            roleCode: APPROVER_ROLE_CODE,
            status: "invited",
            invitation: {
              invitationId: "invitation_approver_1",
              deliveryId: inviteDeliveryId,
              expiresAt: "2026-12-25T21:00:00Z",
            },
          },
          201,
        );
      }
      if (method === "POST" && path === `tenant/users/${approverUserId}/role`) {
        expect(stepUp).toBe(adminRoleProof);
        expect(body).toEqual({
          roleCode: APPROVER_ROLE_CODE,
          status: "invited",
        });
        events.push("invite_reset_role");
        return wire({
          userId: approverUserId,
          tenantId,
          roleCode: APPROVER_ROLE_CODE,
          status: "invited",
        });
      }
      if (
        method === "POST" &&
        path === `tenant/users/${approverUserId}/invitation/resend`
      ) {
        events.push("invite_resend");
        return wire({
          invitationId: "invitation_approver_2",
          deliveryId: inviteDeliveryId,
          expiresAt: "2026-12-25T21:00:00Z",
          acceptedAt: null,
          revokedAt: null,
        });
      }
      if (method === "POST" && path === "auth/tenant/password-login") {
        if (body?.recoveryCode) {
          expect(body.recoveryCode).toBe(recoveryCode0);
          totpCleared = true;
          events.push("login_recovery");
          return wire({
            accessToken: recoveryToken,
            profile: {
              id: approverUserId,
              tenantId,
              roleCode: APPROVER_ROLE_CODE,
            },
            identity: {
              actorId: approverUserId,
              realm: "tenant",
              tenantId,
              amr: ["pwd", "otp"],
            },
          });
        }
        if (body?.totpCode) {
          if (options.failAt === "approver_login_totp") {
            events.push("login_totp_failed");
            return new Response('{"error":{"code":"AUTH_FAILED"}}', {
              status: 401,
              headers: { "x-drts-candidate-sha": sha },
            });
          }
          expect(body.totpCode).toBe(
            generateTotpCode(totpSecret, confirmStep + 1),
          );
          events.push("login_totp");
          return wire({
            accessToken: totpToken,
            profile: {
              id: approverUserId,
              tenantId,
              roleCode: APPROVER_ROLE_CODE,
            },
            identity: {
              actorId: approverUserId,
              realm: "tenant",
              tenantId,
              amr: ["pwd", "otp"],
            },
          });
        }
        capturedPassword = String(body?.password ?? "");
        events.push("login_password");
        return wire({
          accessToken: pwdToken,
          profile: {
            id: approverUserId,
            tenantId,
            roleCode: APPROVER_ROLE_CODE,
          },
          identity: {
            actorId: approverUserId,
            realm: "tenant",
            tenantId,
            amr: ["pwd"],
          },
        });
      }
      if (method === "POST" && path === "auth/tenant/mfa/totp/enroll") {
        expect(auth).toBe(`Bearer ${pwdToken}`);
        events.push("totp_enroll");
        return wire({
          secret: totpSecret,
          otpauthUri: `otpauth://totp/DRTS:tenant%3Ap1?secret=${totpSecret}&issuer=DRTS`,
        });
      }
      if (method === "POST" && path === "auth/tenant/mfa/totp/confirm") {
        expect(auth).toBe(`Bearer ${pwdToken}`);
        expect(body?.code).toBe(generateTotpCode(totpSecret, confirmStep));
        events.push("totp_confirm");
        return wire({
          recoveryCodes: [recoveryCode0, "WXYZ-2345-6789-ABCD"],
        });
      }
      if (method === "POST" && path === "tenant/approval-rules") {
        createdRuleBody = body;
        events.push("rule_create");
        return wire(
          {
            ruleId,
            tenantId,
            activeFlag: true,
            timeoutHoursOverride: 1,
          },
          201,
        );
      }
      if (
        method === "POST" &&
        path === `tenant/approval-rules/${ruleId}/disable`
      ) {
        ruleDisabled = true;
        events.push("rule_disable");
        return wire({ ruleId, tenantId, activeFlag: false });
      }
      if (method === "POST" && path === "tenant/bookings") {
        expect(idempotencyKey).toBe("sr-live-mail-001-booking-run-1");
        events.push("booking_create");
        return wire({ bookingId, orderId, status: "created" }, 201);
      }
      if (method === "GET" && path === `tenant/bookings/${bookingId}`) {
        return wire({
          bookingId,
          orderId,
          tenantId,
          approvalRequestIds: [approvalRequestId],
        });
      }
      if (
        method === "GET" &&
        path === `tenant/approval-requests/${approvalRequestId}`
      ) {
        return wire({
          approvalRequestId,
          tenantId,
          bookingId,
          orderId,
          status: "pending",
          resolvedApproverUserIds: [approverUserId],
        });
      }
      if (method === "GET" && path === "audit") {
        auditCalls++;
        const items: Array<Record<string, unknown>> = [
          {
            tenantId,
            resourceId: approvalRequestId,
            actionName: "approval_notification.new_request",
            newValuesSummary: {
              bookingId,
              orderId,
              templateKey: "new_request",
              email: {
                recipients: [
                  { userId: approverUserId, deliveryId: newReqDeliveryId },
                ],
              },
            },
          },
        ];
        if (
          auditCalls >= 2 &&
          options.failAt !== "approval_observe_approaching_timeout"
        ) {
          items.push({
            tenantId,
            resourceId: approvalRequestId,
            actionName: "approval_notification.approaching_timeout",
            newValuesSummary: {
              bookingId,
              orderId,
              templateKey: "approaching_timeout",
              email: {
                recipients: [
                  { userId: approverUserId, deliveryId: reminderDeliveryId },
                ],
              },
            },
          });
        }
        if (decidedByAuth) {
          items.push({
            tenantId,
            resourceId: approvalRequestId,
            actionName: "approval_notification.approved",
            newValuesSummary: {
              bookingId,
              orderId,
              templateKey: "approved",
              email: {
                recipients: [
                  { userId: approverUserId, deliveryId: decisionDeliveryId },
                ],
              },
            },
          });
        }
        return wire({ items });
      }
      if (
        method === "POST" &&
        path === `tenant/approval-requests/${approvalRequestId}/approve`
      ) {
        decidedByAuth = auth;
        expect(stepUp).toBe(approverApproveProof);
        if (options.failAt === "approval_decide") {
          events.push("decide_failed");
          return new Response('{"error":{"code":"APPROVAL_FAILED"}}', {
            status: 500,
            headers: { "x-drts-candidate-sha": sha },
          });
        }
        events.push("decide");
        return wire({ approvalRequestId, status: "approved" });
      }
      throw new Error(`Unexpected call: ${method} ${path}`);
    });

  const observeMailboxFn = vi.fn(async (_cfg, _deliveryId, probe) => {
    capturedPassword = probe.acceptance_password ?? "";
    events.push("accept_invitation");
    return {
      acceptance: "accepted",
      acceptance_status: 201,
      acceptance_duration_ms: 12,
      // Intentionally simulate a buggy response field to ensure redaction drops it.
      acceptance_password: probe.acceptance_password,
    };
  });
  const pollDeliveryReceiptFn = vi.fn(async (_cfg, deliveryId: string) =>
    sentReceipt(deliveryId),
  );
  const revokeSessionFn = vi.fn(async (_origin: string, token: string) => {
    events.push(`revoke:${token}`);
  });
  const observeApprovalFn = vi.fn(async () => {
    events.push("observe_approval_emails");
  });

  return {
    fetchSpy,
    calls,
    events,
    observeMailboxFn,
    pollDeliveryReceiptFn,
    revokeSessionFn,
    observeApprovalFn,
    getState: () => ({
      capturedPassword,
      createdRuleBody,
      ruleDisabled,
      totpCleared,
      decidedByAuth,
    }),
    options: {
      runId: "run-1",
      nowMs: () => mockNowMs,
      sleep: async (ms: number) => {
        mockNowMs += ms;
      },
      approachingTimeoutWaitMs: 10_000,
      auditPollIntervalMs: 1_000,
      observeMailboxFn,
      pollDeliveryReceiptFn,
      revokeSessionFn,
      observeApprovalFn,
    },
  };
}

function assertNoSecrets(serialized: string, password: string) {
  for (const secret of [
    password,
    totpSecret,
    "otpauth://",
    recoveryCode0,
    "WXYZ-2345-6789-ABCD",
    pwdToken,
    totpToken,
    recoveryToken,
    adminCreateProof,
    adminRoleProof,
    approverApproveProof,
  ]) {
    if (secret) expect(serialized).not.toContain(secret);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("ephemeral credential helpers", () => {
  it("generates passwords accepted by the production PasswordPolicyService without TOTP", () => {
    const policy = new PasswordPolicyService();
    const pwd1 = generateEphemeralPassword();
    const pwd2 = generateEphemeralPassword();
    expect(pwd1).not.toBe(pwd2);
    expect(policy.evaluate(pwd1, { totpEnabled: false })).toEqual({
      valid: true,
    });
    expect(policy.evaluate(pwd2, { totpEnabled: false })).toEqual({
      valid: true,
    });
  });

  it("interoperates with production TotpService including anti-replay and recovery-code deletion", async () => {
    vi.stubEnv(
      "TOTP_ENCRYPTION_KEYS_JSON",
      JSON.stringify({
        activeKeyId: "k1",
        keys: { k1: Buffer.alloc(32, 7).toString("base64") },
      }),
    );
    const repo = new TotpCredentialRepository();
    const service = new TotpService(repo);
    const principalId = "principal_probe_1";
    const enrollment = await service.enroll(principalId, "tenant:probe");
    const step = Math.floor(Date.now() / 1000 / 30);
    const confirmCode = generateTotpCode(enrollment.secret, step);
    const { recoveryCodes } = await service.confirm(principalId, confirmCode);
    expect(await service.hasConfirmedCredential(principalId)).toBe(true);
    await expect(
      service.verifyLoginCode(principalId, confirmCode),
    ).rejects.toBeInstanceOf(TotpCodeReplayedError);
    await expect(
      service.verifyLoginCode(
        principalId,
        generateTotpCode(enrollment.secret, step + 1),
      ),
    ).resolves.toBeUndefined();
    await service.verifyRecoveryCode(principalId, recoveryCodes[0]!);
    expect(await service.hasConfirmedCredential(principalId)).toBe(false);
  });
});

describe("runSelfProvisionedApproval", () => {
  it("executes the full self-provisioned approval sequence on first run, cleans up, delegates to observeApproval, and leaks no secrets", async () => {
    const harness = createHarness();
    const rec = recorder();
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const consoleErrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const id = await runSelfProvisionedApproval(config, rec, harness.options);

    expect(id).toBe(approvalRequestId);
    expect(harness.events).toEqual([
      "list_users",
      "stepup_users_create",
      "invite_create",
      "accept_invitation",
      "login_password",
      "totp_enroll",
      "totp_confirm",
      "login_totp",
      `revoke:${pwdToken}`,
      "login_recovery",
      `revoke:${totpToken}`,
      "rule_create",
      "booking_create",
      "stepup_approve",
      "decide",
      "rule_disable",
      `revoke:${recoveryToken}`,
      "observe_approval_emails",
    ]);
    expect(harness.observeApprovalFn).toHaveBeenCalledWith(
      config,
      approvalRequestId,
      rec,
    );
    expect(harness.observeMailboxFn).toHaveBeenCalledWith(
      config,
      inviteDeliveryId,
      expect.objectContaining({
        flow: "approve",
        acceptance: "accepted",
        user_id: approverUserId,
      }),
    );

    const state = harness.getState();
    expect(state.createdRuleBody).toMatchObject({
      action: "require_approval",
      approvalMode: "any_of",
      approvers: [{ kind: "user", userId: approverUserId }],
      timeoutHoursOverride: 1,
      conditions: [
        {
          field: "booking.vehicle_preference",
          operator: "eq",
          value: "sr-live-mail-001-run-1",
        },
      ],
    });
    expect(state.decidedByAuth).toBe(`Bearer ${recoveryToken}`);
    expect(state.ruleDisabled).toBe(true);
    expect(state.totpCleared).toBe(true);

    // +invite alias must never be touched.
    expect(
      harness.calls.some((call) =>
        JSON.stringify(call.body).includes("+invite@"),
      ),
    ).toBe(false);

    const serialized = JSON.stringify(redactObject(rec.finalize("passed")));
    assertNoSecrets(serialized, state.capturedPassword);
    assertNoSecrets(
      JSON.stringify(consoleSpy.mock.calls) +
        JSON.stringify(consoleErrSpy.mock.calls),
      state.capturedPassword,
    );
  });

  it("is repeatable on the same active task-owned +approve account with a fresh ephemeral password", async () => {
    const existingApprover = {
      userId: approverUserId,
      tenantId,
      email: approverEmail,
      displayName: APPROVER_DISPLAY_NAME,
      roleCode: APPROVER_ROLE_CODE,
      status: "active",
    };
    const run1 = createHarness({ existingApprover });
    await runSelfProvisionedApproval(config, recorder(), run1.options);
    const pwd1 = run1.getState().capturedPassword;
    vi.restoreAllMocks();

    const run2 = createHarness({ existingApprover });
    await runSelfProvisionedApproval(config, recorder(), run2.options);
    const pwd2 = run2.getState().capturedPassword;

    expect(pwd1).not.toBe(pwd2);
    expect(run2.events.slice(0, 5)).toEqual([
      "list_users",
      "stepup_users_role",
      "invite_reset_role",
      "invite_resend",
      "accept_invitation",
    ]);
    expect(run2.getState().ruleDisabled).toBe(true);
    expect(run2.getState().totpCleared).toBe(true);
  });

  it.each([
    { displayName: "Other owner" },
    { roleCode: "tenant_admin" },
    { tenantId: "other-tenant" },
  ])(
    "refuses to repurpose an existing +approve user outside this task: %j",
    async (override) => {
      const harness = createHarness({
        existingApprover: {
          userId: approverUserId,
          tenantId,
          email: approverEmail,
          displayName: APPROVER_DISPLAY_NAME,
          roleCode: APPROVER_ROLE_CODE,
          status: "active",
          ...override,
        },
      });
      await expect(
        runSelfProvisionedApproval(config, recorder(), harness.options),
      ).rejects.toMatchObject({
        stage: "approver_invite",
      });
      expect(harness.events).toEqual(["list_users"]);
    },
  );

  it("clears confirmed TOTP and revokes password session when TOTP login fails", async () => {
    const harness = createHarness({ failAt: "approver_login_totp" });
    const rec = recorder();
    let thrown: unknown;
    try {
      await runSelfProvisionedApproval(config, rec, harness.options);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ApprovalProfileError);
    expect((thrown as ApprovalProfileError).stage).toBe("approver_login_totp");
    expect(harness.getState().totpCleared).toBe(true);
    expect(harness.revokeSessionFn).toHaveBeenCalledWith(origin, pwdToken);
    expect(harness.revokeSessionFn).toHaveBeenCalledWith(origin, recoveryToken);
    expect(harness.observeApprovalFn).not.toHaveBeenCalled();
    assertNoSecrets(
      JSON.stringify(redactObject(rec.finalize("failed"))) +
        String((thrown as Error).message),
      harness.getState().capturedPassword,
    );
  });

  it("disables the created rule and revokes approver session on approaching_timeout or decide failure", async () => {
    for (const failAt of [
      "approval_observe_approaching_timeout",
      "approval_decide",
    ] as const) {
      const harness = createHarness({ failAt });
      const rec = recorder();
      await expect(
        runSelfProvisionedApproval(config, rec, harness.options),
      ).rejects.toMatchObject({ stage: failAt });
      expect(harness.getState().ruleDisabled).toBe(true);
      expect(harness.revokeSessionFn).toHaveBeenCalledWith(
        origin,
        recoveryToken,
      );
      expect(harness.observeApprovalFn).not.toHaveBeenCalled();
      assertNoSecrets(
        JSON.stringify(redactObject(rec.finalize("failed"))),
        harness.getState().capturedPassword,
      );
      vi.restoreAllMocks();
    }
  });

  it("propagates missing-mail failure after cleanup has already completed", async () => {
    const harness = createHarness();
    harness.observeApprovalFn.mockRejectedValueOnce(
      new MailboxObservationError("message_not_found_before_deadline"),
    );
    await expect(
      runSelfProvisionedApproval(config, recorder(), harness.options),
    ).rejects.toBeInstanceOf(MailboxObservationError);
    expect(harness.getState().ruleDisabled).toBe(true);
    expect(harness.revokeSessionFn).toHaveBeenCalledWith(origin, recoveryToken);
  });
});
