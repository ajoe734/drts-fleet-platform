import { afterEach, describe, expect, it, vi } from "vitest";
import type { TenantPrincipalRef } from "@drts/contracts";
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";
import { toApiSuccessEnvelope } from "../../../../apps/api/src/common/api-envelope";
import { PasswordPolicyService } from "../../../../apps/api/src/common/auth/password-policy.service";
import { TotpCredentialRepository } from "../../../../apps/api/src/modules/auth/totp-credential.repository";
import {
  TotpCodeReplayedError,
  TotpService,
} from "../../../../apps/api/src/modules/auth/totp.service";
import { resolveApprovalApproverUserIds } from "../../../../apps/api/src/modules/tenant-partner/tenant-approval-workflow";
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
const regenRecoveryCode0 = "MNOP-QRST-UVWX-2345";
const regenRecoveryCode1 = "YZ23-4567-89AB-CDEF";
const inviteDeliveryId = "00000000-0000-0000-0000-000000000201";
const newReqDeliveryId = "00000000-0000-0000-0000-000000000202";
const reminderDeliveryId = "00000000-0000-0000-0000-000000000203";
const decisionDeliveryId = "00000000-0000-0000-0000-000000000204";
const pwdToken = "approver-pwd-session-secret-token";
const totpToken = "approver-totp-session-secret-token";
const probeTotpToken = "approver-totp-probe-session-secret-token";
const recoveryToken = "approver-recovery-session-secret-token";
const requestCreatedAt = "2026-12-24T21:00:01.000Z";
const newReqAuditCreatedAt = "2026-12-24T21:00:01.050Z";
const reminderAuditCreatedAt = "2026-12-24T21:00:01.066Z";
const decisionAuditCreatedAt = "2026-12-24T21:00:02.000Z";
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

interface ServerState {
  totpConfirmedInServer: boolean;
  activeRecoveryCodes: string[];
  rules: Array<{
    ruleId: string;
    tenantId: string;
    ruleName: string;
    activeFlag: boolean;
    timeoutHoursOverride: number;
  }>;
}

interface MockHarnessOptions {
  existingApprover?: Record<string, unknown>;
  serverState?: ServerState;
  disableFails?: boolean;
  failAt?:
    | "approver_login_totp"
    | "approval_observe_approaching_timeout"
    | "approval_decide"
    | "rule_create_response_lost"
    | "rule_create_bad_timeout"
    | "rule_disable"
    | "totp_confirm_response_lost"
    | "totp_confirm_uncommitted"
    | "pwd_login_bad_role"
    | "totp_login_missing_otp_amr"
    | "recovery_login_missing_otp_amr";
}

function createServerState(): ServerState {
  return {
    totpConfirmedInServer: false,
    activeRecoveryCodes: [],
    rules: [],
  };
}

function createHarness(options: MockHarnessOptions = {}) {
  let mockNowMs = Date.UTC(2026, 11, 24, 21, 0, 0);
  const confirmStep = Math.floor(mockNowMs / 1000 / 30);
  const server = options.serverState ?? createServerState();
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
  let regenerateCalled = false;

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
          const presented = String(body.recoveryCode);
          if (!server.activeRecoveryCodes.includes(presented)) {
            return new Response('{"error":{"code":"AUTH_FAILED"}}', {
              status: 401,
              headers: { "x-drts-candidate-sha": sha },
            });
          }
          server.totpConfirmedInServer = false;
          server.activeRecoveryCodes = [];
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
              amr:
                options.failAt === "recovery_login_missing_otp_amr"
                  ? ["pwd"]
                  : ["pwd", "otp"],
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
          if (!server.totpConfirmedInServer) {
            events.push("login_totp_unconfirmed_pwd");
            return wire({
              accessToken: probeTotpToken,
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
          expect(body.totpCode).toBe(
            generateTotpCode(totpSecret, confirmStep + 1),
          );
          const isProbe = options.failAt === "totp_confirm_response_lost";
          events.push(isProbe ? "login_totp_probe" : "login_totp");
          return wire({
            accessToken: isProbe ? probeTotpToken : totpToken,
            profile: {
              id: approverUserId,
              tenantId,
              roleCode: APPROVER_ROLE_CODE,
            },
            identity: {
              actorId: approverUserId,
              realm: "tenant",
              tenantId,
              amr:
                options.failAt === "totp_login_missing_otp_amr"
                  ? ["pwd"]
                  : ["pwd", "otp"],
            },
          });
        }
        if (server.totpConfirmedInServer) {
          events.push("login_password_rejected_mfa");
          return new Response('{"error":{"code":"AUTH_FAILED"}}', {
            status: 401,
            headers: { "x-drts-candidate-sha": sha },
          });
        }
        capturedPassword = String(body?.password ?? "");
        events.push("login_password");
        return wire({
          accessToken: pwdToken,
          profile: {
            id: approverUserId,
            tenantId,
            roleCode:
              options.failAt === "pwd_login_bad_role"
                ? "tenant_viewer"
                : APPROVER_ROLE_CODE,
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
        if (options.failAt === "totp_confirm_uncommitted") {
          throw new Error("network reset before confirm commit");
        }
        server.totpConfirmedInServer = true;
        server.activeRecoveryCodes = [recoveryCode0, "WXYZ-2345-6789-ABCD"];
        if (options.failAt === "totp_confirm_response_lost") {
          throw new Error("response lost after confirm commit");
        }
        return wire({
          recoveryCodes: [...server.activeRecoveryCodes],
        });
      }
      if (
        method === "POST" &&
        path === "auth/tenant/mfa/totp/recovery-codes/regenerate"
      ) {
        expect(auth).toBe(`Bearer ${probeTotpToken}`);
        expect(server.totpConfirmedInServer).toBe(true);
        regenerateCalled = true;
        server.activeRecoveryCodes = [regenRecoveryCode0, regenRecoveryCode1];
        events.push("totp_recovery_regenerate");
        return wire({
          recoveryCodes: [...server.activeRecoveryCodes],
        });
      }
      if (method === "GET" && path === "tenant/approval-rules") {
        events.push("rule_list");
        return wire({
          items: server.rules.map((rule) => ({ ...rule })),
        });
      }
      if (method === "POST" && path === "tenant/approval-rules") {
        createdRuleBody = body;
        events.push("rule_create");
        server.rules.push({
          ruleId,
          tenantId,
          ruleName: String(body?.ruleName ?? ""),
          activeFlag: true,
          timeoutHoursOverride: 1,
        });
        if (options.failAt === "rule_create_response_lost") {
          throw new Error("response lost after rule create");
        }
        return wire(
          {
            ruleId,
            tenantId,
            activeFlag: true,
            timeoutHoursOverride:
              options.failAt === "rule_create_bad_timeout" ? 24 : 1,
          },
          201,
        );
      }
      if (
        method === "POST" &&
        path === `tenant/approval-rules/${ruleId}/disable`
      ) {
        if (options.failAt === "rule_disable" || options.disableFails) {
          events.push("rule_disable_failed");
          return new Response('{"error":{"code":"DISABLE_FAILED"}}', {
            status: 500,
            headers: { "x-drts-candidate-sha": sha },
          });
        }
        const target = server.rules.find((rule) => rule.ruleId === ruleId);
        if (target) target.activeFlag = false;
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
        // Real DB-backed booking detail returns [] for approvalRequestIds.
        return wire({
          bookingId,
          orderId,
          tenantId,
          approvalRequestIds: [],
        });
      }
      if (method === "GET" && path === "tenant/approval-requests") {
        expect(url.searchParams.get("bookingId")).toBe(bookingId);
        return wire({
          items: [
            {
              approvalRequestId,
              tenantId,
              bookingId,
              orderId,
              status: "pending",
              resolvedApproverUserIds: [approverUserId],
              createdAt: requestCreatedAt,
            },
          ],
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
          createdAt: requestCreatedAt,
          timeoutAt: "2026-12-24T22:00:01.000Z",
        });
      }
      if (method === "GET" && path === "audit") {
        auditCalls++;
        const items: Array<Record<string, unknown>> = [
          {
            tenantId,
            resourceId: approvalRequestId,
            actionName: "approval_notification.new_request",
            createdAt: newReqAuditCreatedAt,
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
            createdAt: reminderAuditCreatedAt,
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
            createdAt: decisionAuditCreatedAt,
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
      regenerateCalled,
      server,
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
    regenRecoveryCode0,
    regenRecoveryCode1,
    pwdToken,
    totpToken,
    probeTotpToken,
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
      approvers: [{ kind: "tenant_user", userId: approverUserId }],
      timeoutHoursOverride: 1,
      conditions: [
        {
          field: "booking.vehicle_preference",
          operator: "eq",
          value: "sr-live-mail-001-run-1",
        },
      ],
    });
    const directory = {
      hasUser: (userId: string) => userId === approverUserId,
      listUserIdsByRole: () => [],
      getCostCenterOwnerUserId: () => null,
    };
    expect(
      resolveApprovalApproverUserIds(
        {
          approvers: state.createdRuleBody!.approvers as TenantPrincipalRef[],
          escalationTarget: null,
          bookingCostCenterCode: null,
        },
        directory,
      ),
    ).toEqual({
      resolvedApproverUserIds: [approverUserId],
      fallbackRecords: [],
      unresolvedDescriptors: [],
    });
    expect(
      resolveApprovalApproverUserIds(
        {
          approvers: [{ kind: "user", userId: approverUserId }],
          escalationTarget: null,
          bookingCostCenterCode: null,
        },
        directory,
      ),
    ).toEqual({
      resolvedApproverUserIds: [],
      fallbackRecords: [],
      unresolvedDescriptors: [{ kind: "user", userId: approverUserId }],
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

    const bundle = rec.finalize("passed");
    expect(bundle.trackedResources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "approval_request",
          id: approvalRequestId,
          metadata: expect.objectContaining({
            created_at: requestCreatedAt,
          }),
        }),
        expect.objectContaining({
          type: "approval_approaching_timeout_timing",
          id: reminderDeliveryId,
          metadata: expect.objectContaining({
            approval_request_created_at: requestCreatedAt,
            new_request_audit_created_at: newReqAuditCreatedAt,
            approaching_timeout_audit_created_at: reminderAuditCreatedAt,
          }),
        }),
      ]),
    );
    const serialized = JSON.stringify(redactObject(bundle));
    expect(serialized).toContain(
      "does not prove Cloud Scheduler triggered this sweep",
    );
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

  it("looks up and disables an active rule by runId name when POST tenant/approval-rules loses its response", async () => {
    const harness = createHarness({ failAt: "rule_create_response_lost" });
    const rec = recorder();
    await expect(
      runSelfProvisionedApproval(config, rec, harness.options),
    ).rejects.toMatchObject({ stage: "approval_rule_create" });
    expect(harness.events).toContain("rule_list");
    expect(harness.getState().ruleDisabled).toBe(true);
    expect(harness.getState().server.rules[0]?.activeFlag).toBe(false);
    const serialized = JSON.stringify(redactObject(rec.finalize("failed")));
    expect(serialized).toContain("approval_rule_disabled");
  });

  it("disables the created rule immediately when rule_id is returned but response validation fails", async () => {
    const harness = createHarness({ failAt: "rule_create_bad_timeout" });
    const rec = recorder();
    await expect(
      runSelfProvisionedApproval(config, rec, harness.options),
    ).rejects.toMatchObject({ stage: "approval_rule_create" });
    expect(harness.events).not.toContain("rule_list");
    expect(harness.getState().ruleDisabled).toBe(true);
  });

  it.each([
    ["pwd_login_bad_role", "approver_login_password", [pwdToken]],
    [
      "totp_login_missing_otp_amr",
      "approver_login_totp",
      [pwdToken, totpToken],
    ],
    [
      "recovery_login_missing_otp_amr",
      "approver_totp_reset",
      [totpToken, recoveryToken],
    ],
  ] as const)(
    "revokes issued session token even when response assertion fails (%s)",
    async (failAt, expectedStage, expectedTokens) => {
      const harness = createHarness({ failAt });
      await expect(
        runSelfProvisionedApproval(config, recorder(), harness.options),
      ).rejects.toMatchObject({ stage: expectedStage });
      for (const token of expectedTokens) {
        expect(harness.revokeSessionFn).toHaveBeenCalledWith(origin, token);
      }
    },
  );

  it("recovers from a lost TOTP confirm response via regenerate + recovery code so the next run succeeds", async () => {
    const serverState = createServerState();
    const run1 = createHarness({
      serverState,
      failAt: "totp_confirm_response_lost",
    });
    const rec1 = recorder();
    await expect(
      runSelfProvisionedApproval(config, rec1, run1.options),
    ).rejects.toMatchObject({ stage: "approver_totp_confirm" });

    expect(run1.getState().regenerateCalled).toBe(true);
    expect(run1.getState().totpCleared).toBe(true);
    expect(serverState.totpConfirmedInServer).toBe(false);
    expect(run1.revokeSessionFn).toHaveBeenCalledWith(origin, pwdToken);
    expect(run1.revokeSessionFn).toHaveBeenCalledWith(origin, probeTotpToken);
    expect(run1.revokeSessionFn).toHaveBeenCalledWith(origin, recoveryToken);
    assertNoSecrets(
      JSON.stringify(redactObject(rec1.finalize("failed"))),
      run1.getState().capturedPassword,
    );
    vi.restoreAllMocks();

    const run2 = createHarness({
      serverState,
      existingApprover: {
        userId: approverUserId,
        tenantId,
        email: approverEmail,
        displayName: APPROVER_DISPLAY_NAME,
        roleCode: APPROVER_ROLE_CODE,
        status: "active",
      },
    });
    const id = await runSelfProvisionedApproval(
      config,
      recorder(),
      run2.options,
    );
    expect(id).toBe(approvalRequestId);
    expect(run2.getState().totpCleared).toBe(true);
    expect(run2.getState().ruleDisabled).toBe(true);
  });

  it("does not regenerate recovery codes when TOTP confirm failed before committing on the server", async () => {
    const serverState = createServerState();
    const run1 = createHarness({
      serverState,
      failAt: "totp_confirm_uncommitted",
    });
    await expect(
      runSelfProvisionedApproval(config, recorder(), run1.options),
    ).rejects.toMatchObject({ stage: "approver_totp_confirm" });

    expect(run1.getState().regenerateCalled).toBe(false);
    expect(serverState.totpConfirmedInServer).toBe(false);
    expect(run1.revokeSessionFn).toHaveBeenCalledWith(origin, pwdToken);
    expect(run1.revokeSessionFn).toHaveBeenCalledWith(origin, probeTotpToken);
    vi.restoreAllMocks();

    const run2 = createHarness({
      serverState,
      existingApprover: {
        userId: approverUserId,
        tenantId,
        email: approverEmail,
        displayName: APPROVER_DISPLAY_NAME,
        roleCode: APPROVER_ROLE_CODE,
        status: "active",
      },
    });
    await expect(
      runSelfProvisionedApproval(config, recorder(), run2.options),
    ).resolves.toBe(approvalRequestId);
  });

  it("records cleanup failure metadata when disabling the rule fails without primary error", async () => {
    const harness = createHarness({ failAt: "rule_disable" });
    const rec = recorder();
    await expect(
      runSelfProvisionedApproval(config, rec, harness.options),
    ).rejects.toMatchObject({ stage: "approval_cleanup" });
    const serialized = JSON.stringify(redactObject(rec.finalize("failed")));
    expect(serialized).toContain("approval_cleanup_failed");
    expect(serialized).toContain("rule_disable_failed");
  });

  it("records cleanup failure metadata while preserving primary approval_decide stage", async () => {
    const harness = createHarness({
      failAt: "approval_decide",
      disableFails: true,
    });
    const rec = recorder();
    await expect(
      runSelfProvisionedApproval(config, rec, harness.options),
    ).rejects.toMatchObject({ stage: "approval_decide" });
    const serialized = JSON.stringify(redactObject(rec.finalize("failed")));
    expect(serialized).toContain("approval_cleanup_failed");
    expect(serialized).toContain("rule_disable_failed");
  });
});
