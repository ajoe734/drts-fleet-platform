/**
 * SR-LIVE-MAIL-001-DEV-2: self-provisioned approval mail acceptance flow.
 *
 * Uses only existing product APIs:
 * 1. Invites (or resets + resends) the task-owned +approve account with the
 *    minimal tenant role that holds `tenant:write` (`tenant_ops_admin`).
 * 2. Accepts the invitation via `accept-with-password` with an ephemeral
 *    in-memory password, enrolls and confirms TOTP, verifies TOTP login
 *    (`amr: ["pwd", "otp"]`), then immediately consumes a one-time recovery
 *    code via password-login so Postgres deletes the TOTP credential while
 *    yielding the `amr: ["pwd", "otp"]` session used for approval step-up.
 * 3. Creates a single task-owned approval rule (`timeoutHoursOverride: 1`)
 *    targeting only the +approve user (`kind: "tenant_user"`), creates one
 *    synthetic booking matching that rule, waits for `new_request` and
 *    `approaching_timeout` audit + sent receipts from the product's own
 *    approval-timeout sweep (creation-time sweep at
 *    `tenant-partner.service.ts:3940`, 60s in-process interval, or external
 *    Cloud Scheduler — without mutating clocks or calling `/internal/*`;
 *    audit timestamps do not prove Cloud Scheduler triggered the sweep), then
 *    approves from +approve's own session and waits for the decision
 *    notification receipt.
 * 4. Always disables the created rule, clears TOTP if left confirmed, and
 *    revokes every issued approver session in `finally` before delegating
 *    three-mail verification to the existing `observeApproval`.
 */
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  mailRequest,
  realPollDeliveryReceipt,
  type MailRunnerConfig,
} from "./mail-acceptance-runner";
import { observeApproval } from "./live-profiles";
import { MailboxObservationError, observeMailbox } from "./mailbox-observer";
import { revokeSessionToken } from "./session-teardown";
import type { UatEvidenceRecorder } from "../shared";

export const APPROVER_DISPLAY_NAME = "SR-LIVE-MAIL-001 live approver";
export const APPROVER_ROLE_CODE = "tenant_ops_admin";

export const APPROVAL_PROFILE_STAGES = [
  "approver_invite",
  "approver_accept",
  "approver_login_password",
  "approver_totp_enroll",
  "approver_totp_confirm",
  "approver_login_totp",
  "approver_totp_reset",
  "approval_rule_create",
  "approval_booking_create",
  "approval_observe_new_request",
  "approval_observe_approaching_timeout",
  "approval_decide",
  "approval_observe_emails",
  "approval_cleanup",
  "approval_profile_failed",
] as const;

export type ApprovalProfileStage = (typeof APPROVAL_PROFILE_STAGES)[number];

const APPROVAL_STAGE_SET = new Set<string>(APPROVAL_PROFILE_STAGES);

export class ApprovalProfileError extends Error {
  readonly stage: ApprovalProfileStage;

  constructor(stage: unknown) {
    const safeStage: ApprovalProfileStage =
      typeof stage === "string" && APPROVAL_STAGE_SET.has(stage)
        ? (stage as ApprovalProfileStage)
        : "approval_profile_failed";
    super(`Self-provisioned approval failed; stage=${safeStage}.`);
    this.stage = safeStage;
  }
}

export interface ApprovalProfileOptions {
  approachingTimeoutWaitMs?: number;
  auditPollIntervalMs?: number;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  observeApprovalFn?: typeof observeApproval;
  observeMailboxFn?: typeof observeMailbox;
  pollDeliveryReceiptFn?: typeof realPollDeliveryReceipt;
  revokeSessionFn?: typeof revokeSessionToken;
  runId?: string;
}

type Wire = Record<string, unknown>;
type User = {
  user_id: string;
  tenant_id: string;
  email: string;
  display_name: string;
  role_code: string;
  status: string;
};

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const TOTP_STEP_SECONDS = 30;
const INVITATION_SUBJECT = "You're invited to join your DRTS tenant workspace";
const INVITATION_REQUIRED_TEXT = [
  "You have been invited to join a DRTS tenant workspace.",
  "This invitation expires at",
];
const SAFE_OBSERVATION_KEYS = [
  "candidate_sha",
  "delivery_id",
  "uid",
  "uid_validity",
  "mailbox",
  "mailbox_sha256",
  "observed_at",
  "rfc_message_id",
  "subject_sha256",
  "body_sha256",
  "matched_content",
  "acceptance",
  "acceptance_status",
  "acceptance_duration_ms",
  "expires_at",
] as const;

export function generateEphemeralPassword(): string {
  // 24 random bytes -> 32 base64url chars (within NIST single-factor 15..128).
  return randomBytes(24).toString("base64url");
}

function decodeBase32(input: string): Buffer {
  const normalized = input.replace(/=+$/g, "").toUpperCase();
  if (!normalized || !/^[A-Z2-7]+$/.test(normalized)) {
    throw new Error("Invalid Base32 TOTP secret");
  }
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error("Invalid Base32 TOTP secret");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** Pure RFC 4648 Base32 + RFC 6238 / RFC 4226 HMAC-SHA1 6-digit TOTP. */
export function generateTotpCode(base32Secret: string, step: number): string {
  if (!Number.isSafeInteger(step) || step < 0) {
    throw new Error("TOTP step must be a non-negative integer");
  }
  const key = decodeBase32(base32Secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step), 0);
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

function deriveApproverEmail(authorizedRecipient: string): string {
  assert(
    authorizedRecipient.includes("+invite@"),
    "Authorized recipient must use the +invite alias",
  );
  const approverEmail = authorizedRecipient.replace("+invite@", "+approve@");
  assert(
    approverEmail !== authorizedRecipient &&
      approverEmail.includes("+approve@") &&
      !approverEmail.includes("+invite@"),
    "Derived approver email must use the +approve alias",
  );
  return approverEmail;
}

async function apiCall(
  config: MailRunnerConfig,
  recorder: UatEvidenceRecorder,
  path: string,
  init: {
    method?: string;
    token?: string;
    body?: unknown;
    extraHeaders?: Record<string, string>;
  },
): Promise<Wire> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    ...(init.token ? { "x-tenant-id": config.tenantId } : {}),
    ...init.extraHeaders,
  };
  const response = await mailRequest(
    config,
    path,
    {
      headers,
      ...(init.method ? { method: init.method } : {}),
      ...(init.body === undefined
        ? {}
        : {
            method: init.method ?? "POST",
            body: JSON.stringify(init.body),
          }),
    },
    recorder,
  );
  const envelope = (await response.json()) as { data?: Wire };
  assert(
    envelope.data && typeof envelope.data === "object",
    "Missing live data envelope",
  );
  return envelope.data;
}

async function mintStepUpProof(
  config: MailRunnerConfig,
  recorder: UatEvidenceRecorder,
  token: string,
  actionId: string,
): Promise<string> {
  const proof = await apiCall(config, recorder, "identity/step-up-proofs", {
    token,
    body: { actionId },
  });
  assert(
    proof.required === true &&
      proof.action_id === actionId &&
      typeof proof.step_up_reference === "string" &&
      proof.step_up_reference.length > 0,
    "Step-up proof missing or mismatched",
  );
  return proof.step_up_reference;
}

function assertOwnedApprover(
  config: MailRunnerConfig,
  user: User,
  approverEmail: string,
): void {
  assert(
    user.tenant_id === config.tenantId &&
      user.email === approverEmail &&
      user.display_name === APPROVER_DISPLAY_NAME &&
      user.role_code === APPROVER_ROLE_CODE &&
      /^tenant_user_[a-f0-9-]{36}$/.test(user.user_id),
    "Existing +approve alias is not a task-owned approver",
  );
}

function redactObservation(
  observation: Record<string, unknown>,
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const key of SAFE_OBSERVATION_KEYS) {
    if (key in observation && observation[key] !== undefined) {
      safe[key] = observation[key];
    }
  }
  return safe;
}

interface AuditDeliveryMatch {
  deliveryId: string;
  auditCreatedAt: string;
}

function findAuditDeliveryMatch(
  items: Wire[],
  params: {
    tenantId: string;
    approvalRequestId: string;
    bookingId: string;
    orderId: string;
    templateKey: "new_request" | "approaching_timeout" | "approved";
    approverUserId: string;
  },
): AuditDeliveryMatch | null {
  const logs = items.filter(
    (log) =>
      log.tenant_id === params.tenantId &&
      log.resource_id === params.approvalRequestId &&
      log.action_name === `approval_notification.${params.templateKey}`,
  );
  if (logs.length === 0) return null;
  assert(logs.length === 1, "Ambiguous approval notification audit entries");
  const auditCreatedAt = logs[0]!.created_at;
  assert(
    typeof auditCreatedAt === "string" && auditCreatedAt.length > 0,
    "Missing approval notification audit timestamp",
  );
  const summary = logs[0]!.new_values_summary as Wire | undefined;
  assert(
    summary &&
      summary.booking_id === params.bookingId &&
      summary.order_id === params.orderId &&
      summary.template_key === params.templateKey,
    "Approval audit business identity mismatch",
  );
  const recipients = (summary.email as Wire | undefined)?.recipients as
    | Wire[]
    | undefined;
  assert(
    Array.isArray(recipients) &&
      recipients.length === 1 &&
      recipients[0]!.user_id === params.approverUserId &&
      typeof recipients[0]!.delivery_id === "string",
    "Approval audit recipient mismatch",
  );
  return {
    deliveryId: recipients[0]!.delivery_id as string,
    auditCreatedAt,
  };
}

async function pollForAuditDelivery(
  config: MailRunnerConfig,
  recorder: UatEvidenceRecorder,
  params: {
    approvalRequestId: string;
    bookingId: string;
    orderId: string;
    templateKey: "new_request" | "approaching_timeout" | "approved";
    approverUserId: string;
  },
  waitMs: number,
  intervalMs: number,
  nowMs: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<AuditDeliveryMatch> {
  const deadline = nowMs() + waitMs;
  for (;;) {
    const audit = await apiCall(config, recorder, "audit", {
      token: config.roleSessionToken,
    });
    assert(Array.isArray(audit.items), "Missing actual approval audit");
    const match = findAuditDeliveryMatch(audit.items as Wire[], {
      tenantId: config.tenantId,
      ...params,
    });
    if (match) return match;
    const remaining = deadline - nowMs();
    if (remaining <= 0) {
      throw new Error(
        `Timed out waiting for approval audit ${params.templateKey}`,
      );
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

async function ensureSentReceipt(
  config: MailRunnerConfig,
  recorder: UatEvidenceRecorder,
  pollDeliveryReceiptFn: typeof realPollDeliveryReceipt,
  deliveryId: string,
): Promise<void> {
  const receipt = await pollDeliveryReceiptFn(config, deliveryId, recorder);
  recorder.recordResourceId("provider_receipt", deliveryId, receipt.readback);
  assert(
    receipt.status === "sent" &&
      receipt.providerMessageId &&
      receipt.attempts > 0 &&
      receipt.lastOutcome === "sent",
    "No successful provider receipt",
  );
}

export async function runSelfProvisionedApproval(
  config: MailRunnerConfig,
  recorder: UatEvidenceRecorder,
  options: ApprovalProfileOptions = {},
): Promise<string> {
  const approachingTimeoutWaitMs = options.approachingTimeoutWaitMs ?? 390_000;
  const auditPollIntervalMs = options.auditPollIntervalMs ?? 5_000;
  const nowMs = options.nowMs ?? (() => Date.now());
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const observeApprovalFn = options.observeApprovalFn ?? observeApproval;
  const observeMailboxFn = options.observeMailboxFn ?? observeMailbox;
  const pollDeliveryReceiptFn =
    options.pollDeliveryReceiptFn ?? realPollDeliveryReceipt;
  const revokeSessionFn = options.revokeSessionFn ?? revokeSessionToken;
  const runId = options.runId ?? randomUUID();

  const approverEmail = deriveApproverEmail(config.authorizedRecipient);
  const runMarker = `sr-live-mail-001-${runId}`;
  const ruleName = `SR-LIVE-MAIL-001 live approval (${runId})`;

  let currentStage: ApprovalProfileStage = "approver_invite";
  let ruleCreateAttempted = false;
  let createdRuleId: string | null = null;
  let approvalRequestId = "";
  let totpConfirmAttempted = false;
  let totpConfirmStep: number | null = null;
  let totpConfirmed = false;
  let totpCleared = false;
  let ephemeralPassword: string | null = null;
  let totpSecret: string | null = null;
  let recoveryCode: string | null = null;
  const activeApproverTokens = new Set<string>();
  const trackApproverToken = (wire: Wire): void => {
    if (typeof wire.access_token === "string" && wire.access_token.length > 0) {
      activeApproverTokens.add(wire.access_token);
    }
  };
  let caughtError: unknown = null;
  let hasCaughtError = false;
  let cleanupFailed = false;

  try {
    // 1. Invite (or reset + resend) the task-owned +approve account.
    currentStage = "approver_invite";
    const directory = await apiCall(config, recorder, "tenant/users", {
      token: config.roleSessionToken,
    });
    assert(Array.isArray(directory.items), "Missing tenant user directory");
    const matches = (directory.items as User[]).filter(
      (user) => user.email === approverEmail,
    );
    assert(matches.length <= 1, "Ambiguous +approve tenant alias");

    let approverUserId: string;
    let invitationId: string;
    let invitationDeliveryId: string;

    if (!matches[0]) {
      const createProof = await mintStepUpProof(
        config,
        recorder,
        config.roleSessionToken,
        "tenant:users:create",
      );
      const created = await apiCall(config, recorder, "tenant/users", {
        token: config.roleSessionToken,
        extraHeaders: { "x-drts-step-up-reference": createProof },
        body: {
          email: approverEmail,
          displayName: APPROVER_DISPLAY_NAME,
          roleCode: APPROVER_ROLE_CODE,
        },
      });
      const invitation = created.invitation as Wire | undefined;
      assert(
        typeof created.user_id === "string" &&
          /^tenant_user_[a-f0-9-]{36}$/.test(created.user_id) &&
          invitation &&
          typeof invitation.invitation_id === "string" &&
          typeof invitation.delivery_id === "string",
        "Invalid +approve invitation response",
      );
      approverUserId = created.user_id;
      invitationId = invitation.invitation_id;
      invitationDeliveryId = invitation.delivery_id;
    } else {
      const existing = matches[0];
      assertOwnedApprover(config, existing, approverEmail);
      approverUserId = existing.user_id;
      if (existing.status === "active") {
        const roleProof = await mintStepUpProof(
          config,
          recorder,
          config.roleSessionToken,
          "tenant:users:role:update",
        );
        const updated = await apiCall(
          config,
          recorder,
          `tenant/users/${encodeURIComponent(approverUserId)}/role`,
          {
            token: config.roleSessionToken,
            extraHeaders: { "x-drts-step-up-reference": roleProof },
            body: { roleCode: APPROVER_ROLE_CODE, status: "invited" },
          },
        );
        assert(
          updated.user_id === approverUserId && updated.status === "invited",
          "Could not reset +approve user to invited status",
        );
      } else {
        assert(
          existing.status === "invited",
          "Task +approve alias is not active or invited",
        );
      }
      const resent = await apiCall(
        config,
        recorder,
        `tenant/users/${encodeURIComponent(approverUserId)}/invitation/resend`,
        {
          token: config.roleSessionToken,
          body: {},
        },
      );
      assert(
        typeof resent.invitation_id === "string" &&
          typeof resent.delivery_id === "string" &&
          typeof resent.expires_at === "string" &&
          !resent.accepted_at &&
          !resent.revoked_at,
        "Invalid replacement +approve invitation",
      );
      invitationId = resent.invitation_id;
      invitationDeliveryId = resent.delivery_id;
    }

    recorder.recordResourceId("approver_user", approverUserId, {
      role_code: APPROVER_ROLE_CODE,
    });
    recorder.recordResourceId("approver_invitation", invitationId, {
      delivery_id: invitationDeliveryId,
      user_id: approverUserId,
    });
    await ensureSentReceipt(
      config,
      recorder,
      pollDeliveryReceiptFn,
      invitationDeliveryId,
    );

    // 2. Accept invitation with an ephemeral in-memory password.
    currentStage = "approver_accept";
    ephemeralPassword = generateEphemeralPassword();
    const acceptance = await observeMailboxFn(config, invitationDeliveryId, {
      flow: "approve",
      subject: INVITATION_SUBJECT,
      required_text: INVITATION_REQUIRED_TEXT,
      acceptance: "accepted",
      user_id: approverUserId,
      acceptance_password: ephemeralPassword,
    });
    assert(
      acceptance.acceptance === "accepted" &&
        typeof acceptance.acceptance_status === "number" &&
        typeof acceptance.acceptance_duration_ms === "number",
      "Missing actual +approve acceptance response",
    );
    recorder.recordHttpCall({
      method: "POST",
      url: `${config.apiOrigin}/api/tenant/invitations/accept-with-password`,
      statusCode: acceptance.acceptance_status,
      durationMs: acceptance.acceptance_duration_ms,
      responseHeaders: { "x-drts-candidate-sha": config.candidateSha },
    });
    recorder.recordResourceId(
      "approver_invitation_accepted",
      invitationDeliveryId,
      redactObservation(acceptance),
    );

    // 3. Password-only login (amr: ["pwd"]).
    currentStage = "approver_login_password";
    const pwdLogin = await apiCall(
      config,
      recorder,
      "auth/tenant/password-login",
      {
        body: {
          email: approverEmail,
          password: ephemeralPassword,
          tenantId: config.tenantId,
        },
      },
    );
    trackApproverToken(pwdLogin);
    const pwdProfile = pwdLogin.profile as Wire | undefined;
    const pwdIdentity = pwdLogin.identity as Wire | undefined;
    assert(
      typeof pwdLogin.access_token === "string" &&
        pwdLogin.access_token.length > 0 &&
        pwdProfile?.id === approverUserId &&
        pwdProfile.tenant_id === config.tenantId &&
        pwdProfile.role_code === APPROVER_ROLE_CODE &&
        pwdIdentity?.actor_id === approverUserId &&
        pwdIdentity.realm === "tenant",
      "Invalid +approve password-login session",
    );
    const passwordSessionToken = pwdLogin.access_token;

    // 4. Enroll TOTP for the +approve principal.
    currentStage = "approver_totp_enroll";
    const enrolled = await apiCall(
      config,
      recorder,
      "auth/tenant/mfa/totp/enroll",
      {
        token: passwordSessionToken,
        body: {},
      },
    );
    assert(
      typeof enrolled.secret === "string" &&
        enrolled.secret.length >= 16 &&
        typeof enrolled.otpauth_uri === "string" &&
        enrolled.otpauth_uri.startsWith("otpauth://totp/"),
      "Invalid TOTP enrollment response",
    );
    totpSecret = enrolled.secret;

    // 5. Confirm TOTP at current step (offset 0).
    currentStage = "approver_totp_confirm";
    const confirmStep = Math.floor(nowMs() / 1000 / TOTP_STEP_SECONDS);
    totpConfirmStep = confirmStep;
    totpConfirmAttempted = true;
    const confirmCode = generateTotpCode(totpSecret, confirmStep);
    const confirmed = await apiCall(
      config,
      recorder,
      "auth/tenant/mfa/totp/confirm",
      {
        token: passwordSessionToken,
        body: { code: confirmCode },
      },
    );
    const codes = confirmed.recovery_codes;
    if (
      Array.isArray(codes) &&
      typeof codes[0] === "string" &&
      codes[0].length > 0
    ) {
      totpConfirmed = true;
      recoveryCode = codes[0];
    }
    assert(
      Array.isArray(codes) &&
        codes.length > 0 &&
        typeof codes[0] === "string" &&
        codes[0].length > 0,
      "Missing TOTP recovery codes",
    );

    // 6. Verify TOTP login at confirmStep + 1 (anti-replay requires strictly newer step).
    currentStage = "approver_login_totp";
    const loginCode = generateTotpCode(totpSecret, confirmStep + 1);
    const totpLogin = await apiCall(
      config,
      recorder,
      "auth/tenant/password-login",
      {
        body: {
          email: approverEmail,
          password: ephemeralPassword,
          tenantId: config.tenantId,
          totpCode: loginCode,
        },
      },
    );
    trackApproverToken(totpLogin);
    const totpIdentity = totpLogin.identity as Wire | undefined;
    assert(
      typeof totpLogin.access_token === "string" &&
        totpLogin.access_token.length > 0 &&
        totpIdentity?.actor_id === approverUserId &&
        Array.isArray(totpIdentity.amr) &&
        totpIdentity.amr.includes("otp"),
      "Invalid +approve TOTP login session",
    );
    const totpSessionToken = totpLogin.access_token;
    totpSecret = null;

    await revokeSessionFn(config.apiOrigin, passwordSessionToken);
    activeApproverTokens.delete(passwordSessionToken);

    // 7. Immediately consume a recovery code via password-login so the DB
    //    deletes the TOTP credential while yielding the working MFA session.
    currentStage = "approver_totp_reset";
    const recoveryLogin = await apiCall(
      config,
      recorder,
      "auth/tenant/password-login",
      {
        body: {
          email: approverEmail,
          password: ephemeralPassword,
          tenantId: config.tenantId,
          recoveryCode,
        },
      },
    );
    trackApproverToken(recoveryLogin);
    const recoveryIdentity = recoveryLogin.identity as Wire | undefined;
    assert(
      typeof recoveryLogin.access_token === "string" &&
        recoveryLogin.access_token.length > 0 &&
        recoveryIdentity?.actor_id === approverUserId &&
        Array.isArray(recoveryIdentity.amr) &&
        recoveryIdentity.amr.includes("otp"),
      "Invalid +approve recovery-code login session",
    );
    totpCleared = true;
    recoveryCode = null;
    const approverSessionToken = recoveryLogin.access_token;

    await revokeSessionFn(config.apiOrigin, totpSessionToken);
    activeApproverTokens.delete(totpSessionToken);

    // 8. Create a single task-owned approval rule with 1h timeout override.
    currentStage = "approval_rule_create";
    ruleCreateAttempted = true;
    const rule = await apiCall(config, recorder, "tenant/approval-rules", {
      token: config.roleSessionToken,
      body: {
        ruleName,
        description:
          "Task-owned single-recipient approval rule for SR-LIVE-MAIL-001; disabled at teardown.",
        priority: 1,
        activeFlag: true,
        conditions: [
          {
            field: "booking.vehicle_preference",
            operator: "eq",
            value: runMarker,
          },
        ],
        action: "require_approval",
        approvalMode: "any_of",
        approvers: [{ kind: "tenant_user", userId: approverUserId }],
        timeoutHoursOverride: 1,
      },
    });
    if (typeof rule.rule_id === "string" && rule.rule_id.length > 0) {
      createdRuleId = rule.rule_id;
    }
    assert(
      typeof rule.rule_id === "string" &&
        rule.tenant_id === config.tenantId &&
        rule.active_flag === true &&
        rule.timeout_hours_override === 1,
      "Invalid created approval rule",
    );
    recorder.recordResourceId("approval_rule", rule.rule_id, {
      run_marker: runMarker,
      timeout_hours_override: 1,
      approver_user_id: approverUserId,
    });

    // 9. Create one synthetic booking matching that rule.
    currentStage = "approval_booking_create";
    const startMs = nowMs() + 24 * 60 * 60 * 1000;
    const endMs = startMs + 60 * 60 * 1000;
    const booking = await apiCall(config, recorder, "tenant/bookings", {
      token: config.roleSessionToken,
      extraHeaders: { "idempotency-key": `sr-live-mail-001-booking-${runId}` },
      body: {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "台北市信義區市府路1號 (SR-LIVE-MAIL-001 synthetic)",
          lat: 25.0375,
          lng: 121.5637,
        },
        dropoff: {
          address: "台北市中正區北平西路3號 (SR-LIVE-MAIL-001 synthetic)",
          lat: 25.0478,
          lng: 121.517,
        },
        passenger: {
          name: "SR-LIVE-MAIL-001 Synthetic Rider",
          phone: "+886900000001",
        },
        reservationWindowStart: new Date(startMs).toISOString(),
        reservationWindowEnd: new Date(endMs).toISOString(),
        vehiclePreference: runMarker,
        notes: `SR-LIVE-MAIL-001 synthetic approval mail acceptance (${runId})`,
      },
    });
    assert(
      typeof booking.booking_id === "string" &&
        typeof booking.order_id === "string",
      "Invalid created booking response",
    );
    const bookingId = booking.booking_id;
    const orderId = booking.order_id;
    recorder.recordResourceId("approval_booking", bookingId, {
      order_id: orderId,
      run_marker: runMarker,
    });

    const listedRequests = await apiCall(
      config,
      recorder,
      `tenant/approval-requests?bookingId=${encodeURIComponent(bookingId)}`,
      { token: config.roleSessionToken },
    );
    const requestItems = listedRequests.items;
    assert(
      Array.isArray(requestItems) &&
        requestItems.length === 1 &&
        typeof (requestItems[0] as Wire | undefined)?.approval_request_id ===
          "string",
      "Booking did not produce exactly one approval request",
    );
    approvalRequestId = (requestItems[0] as Wire).approval_request_id as string;

    const requestRecord = await apiCall(
      config,
      recorder,
      `tenant/approval-requests/${encodeURIComponent(approvalRequestId)}`,
      { token: config.roleSessionToken },
    );
    const requestCreatedAt = requestRecord.created_at;
    const resolvedApprovers = requestRecord.resolved_approver_user_ids;
    assert(
      requestRecord.tenant_id === config.tenantId &&
        requestRecord.booking_id === bookingId &&
        requestRecord.order_id === orderId &&
        requestRecord.status === "pending" &&
        typeof requestCreatedAt === "string" &&
        requestCreatedAt.length > 0 &&
        Array.isArray(resolvedApprovers) &&
        resolvedApprovers.length === 1 &&
        resolvedApprovers[0] === approverUserId,
      "Approval request does not target the single +approve user",
    );
    recorder.recordResourceId("approval_request", approvalRequestId, {
      booking_id: bookingId,
      order_id: orderId,
      approver_user_id: approverUserId,
      created_at: requestCreatedAt,
      ...(typeof requestRecord.timeout_at === "string"
        ? { timeout_at: requestRecord.timeout_at }
        : {}),
    });

    // 10. Observe new_request audit and provider receipt.
    currentStage = "approval_observe_new_request";
    const newRequestMatch = await pollForAuditDelivery(
      config,
      recorder,
      {
        approvalRequestId,
        bookingId,
        orderId,
        templateKey: "new_request",
        approverUserId,
      },
      config.pollTimeoutMs,
      Math.min(config.pollIntervalMs, auditPollIntervalMs),
      nowMs,
      sleep,
    );
    await ensureSentReceipt(
      config,
      recorder,
      pollDeliveryReceiptFn,
      newRequestMatch.deliveryId,
    );

    // 11. Wait for approaching_timeout from the product's own approval-timeout
    //     sweep (creation-time sweep, 60s in-process interval, or external
    //     scheduler; no clock edits, no /internal/*). Audit timing does not
    //     prove Cloud Scheduler triggered this sweep.
    currentStage = "approval_observe_approaching_timeout";
    const reminderMatch = await pollForAuditDelivery(
      config,
      recorder,
      {
        approvalRequestId,
        bookingId,
        orderId,
        templateKey: "approaching_timeout",
        approverUserId,
      },
      approachingTimeoutWaitMs,
      auditPollIntervalMs,
      nowMs,
      sleep,
    );
    recorder.recordResourceId(
      "approval_approaching_timeout_timing",
      reminderMatch.deliveryId,
      {
        approval_request_id: approvalRequestId,
        approval_request_created_at: requestCreatedAt,
        new_request_audit_created_at: newRequestMatch.auditCreatedAt,
        approaching_timeout_audit_created_at: reminderMatch.auditCreatedAt,
        trigger_source_note:
          "Observed from product approval-timeout sweep (creation-time sweep, 60s in-process interval, or external scheduler); audit timestamp alone does not prove Cloud Scheduler triggered this sweep.",
      },
    );
    await ensureSentReceipt(
      config,
      recorder,
      pollDeliveryReceiptFn,
      reminderMatch.deliveryId,
    );

    // 12. Decide from +approve's own session with a step-up proof, then observe decision receipt.
    currentStage = "approval_decide";
    const approveProof = await mintStepUpProof(
      config,
      recorder,
      approverSessionToken,
      "tenant:approval-requests:approve",
    );
    const decided = await apiCall(
      config,
      recorder,
      `tenant/approval-requests/${encodeURIComponent(approvalRequestId)}/approve`,
      {
        token: approverSessionToken,
        extraHeaders: { "x-drts-step-up-reference": approveProof },
        body: {
          reasonNote: `SR-LIVE-MAIL-001 live approval acceptance (${runId})`,
        },
      },
    );
    assert(
      decided.approval_request_id === approvalRequestId &&
        decided.status === "approved",
      "Approval decision did not resolve request to approved",
    );

    const decisionMatch = await pollForAuditDelivery(
      config,
      recorder,
      {
        approvalRequestId,
        bookingId,
        orderId,
        templateKey: "approved",
        approverUserId,
      },
      config.pollTimeoutMs,
      Math.min(config.pollIntervalMs, auditPollIntervalMs),
      nowMs,
      sleep,
    );
    await ensureSentReceipt(
      config,
      recorder,
      pollDeliveryReceiptFn,
      decisionMatch.deliveryId,
    );
  } catch (error) {
    hasCaughtError = true;
    caughtError = error;
  } finally {
    const ruleIdsToDisable = new Set<string>();
    if (createdRuleId) {
      ruleIdsToDisable.add(createdRuleId);
    } else if (ruleCreateAttempted) {
      try {
        const listedRules = await apiCall(
          config,
          recorder,
          "tenant/approval-rules",
          { token: config.roleSessionToken },
        );
        assert(
          Array.isArray(listedRules.items),
          "Missing approval rule list during cleanup",
        );
        for (const item of listedRules.items as Wire[]) {
          if (
            item.tenant_id === config.tenantId &&
            item.rule_name === ruleName &&
            item.active_flag === true &&
            typeof item.rule_id === "string" &&
            item.rule_id.length > 0
          ) {
            ruleIdsToDisable.add(item.rule_id);
          }
        }
      } catch {
        cleanupFailed = true;
        recorder.recordResourceId("approval_cleanup_failed", runId, {
          reason: "rule_lookup_failed",
        });
      }
    }

    for (const ruleId of ruleIdsToDisable) {
      try {
        const disabled = await apiCall(
          config,
          recorder,
          `tenant/approval-rules/${encodeURIComponent(ruleId)}/disable`,
          {
            token: config.roleSessionToken,
            body: {},
          },
        );
        assert(
          disabled.active_flag === false,
          "Approval rule disable did not confirm inactive state",
        );
        recorder.recordResourceId("approval_rule_disabled", ruleId);
      } catch {
        cleanupFailed = true;
        recorder.recordResourceId("approval_cleanup_failed", ruleId, {
          reason: "rule_disable_failed",
        });
      }
    }

    if (
      totpConfirmAttempted &&
      !totpConfirmed &&
      !totpCleared &&
      totpSecret &&
      ephemeralPassword &&
      totpConfirmStep !== null
    ) {
      try {
        const cleanupStep = Math.max(
          totpConfirmStep + 1,
          Math.floor(nowMs() / 1000 / TOTP_STEP_SECONDS),
        );
        const probeLogin = await apiCall(
          config,
          recorder,
          "auth/tenant/password-login",
          {
            body: {
              email: approverEmail,
              password: ephemeralPassword,
              tenantId: config.tenantId,
              totpCode: generateTotpCode(totpSecret, cleanupStep),
            },
          },
        );
        trackApproverToken(probeLogin);
        const probeIdentity = probeLogin.identity as Wire | undefined;
        const probeAmr = Array.isArray(probeIdentity?.amr)
          ? probeIdentity.amr
          : [];
        if (probeAmr.includes("otp")) {
          assert(
            typeof probeLogin.access_token === "string" &&
              probeLogin.access_token.length > 0,
            "Missing TOTP probe session token during cleanup",
          );
          const regenerated = await apiCall(
            config,
            recorder,
            "auth/tenant/mfa/totp/recovery-codes/regenerate",
            {
              token: probeLogin.access_token,
              body: {},
            },
          );
          const regenCodes = regenerated.recovery_codes;
          assert(
            Array.isArray(regenCodes) &&
              regenCodes.length > 0 &&
              typeof regenCodes[0] === "string" &&
              regenCodes[0].length > 0,
            "Missing regenerated TOTP recovery codes during cleanup",
          );
          totpConfirmed = true;
          recoveryCode = regenCodes[0];
        } else {
          // Server returned amr without "otp" (["pwd"]), proving confirm did not take effect.
          totpCleared = true;
        }
      } catch {
        cleanupFailed = true;
        recorder.recordResourceId("approval_cleanup_failed", runId, {
          reason: "totp_confirm_recovery_failed",
        });
      }
    }

    if (totpConfirmed && !totpCleared && recoveryCode && ephemeralPassword) {
      try {
        const cleared = await apiCall(
          config,
          recorder,
          "auth/tenant/password-login",
          {
            body: {
              email: approverEmail,
              password: ephemeralPassword,
              tenantId: config.tenantId,
              recoveryCode,
            },
          },
        );
        trackApproverToken(cleared);
        totpCleared = true;
      } catch {
        cleanupFailed = true;
        recorder.recordResourceId("approval_cleanup_failed", runId, {
          reason: "totp_clear_failed",
        });
      }
    }

    for (const token of [...activeApproverTokens]) {
      try {
        await revokeSessionFn(config.apiOrigin, token);
      } catch {
        cleanupFailed = true;
        recorder.recordResourceId("approval_cleanup_failed", runId, {
          reason: "session_revoke_failed",
        });
      } finally {
        activeApproverTokens.delete(token);
      }
    }

    ephemeralPassword = null;
    totpSecret = null;
    recoveryCode = null;
  }

  if (hasCaughtError) {
    if (
      caughtError instanceof MailboxObservationError ||
      caughtError instanceof ApprovalProfileError
    ) {
      throw caughtError;
    }
    throw new ApprovalProfileError(currentStage);
  }
  if (cleanupFailed) {
    throw new ApprovalProfileError("approval_cleanup");
  }

  // 13. Delegate all three email verifications to the existing observeApproval.
  currentStage = "approval_observe_emails";
  try {
    await observeApprovalFn(config, approvalRequestId, recorder);
  } catch (error) {
    if (error instanceof MailboxObservationError) throw error;
    throw new ApprovalProfileError("approval_observe_emails");
  }

  return approvalRequestId;
}
