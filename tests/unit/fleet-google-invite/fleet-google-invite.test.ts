import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  liveOrigin,
  type LiveApi,
  type LiveEnv,
  type LiveService,
  type RuntimeRow,
  type RuntimeSnapshot,
} from "../../e2e/agency-portal-business/shared-dev-password-journey-live";
import {
  ALLOWED_FLEET_ENTRY_SLUG,
  ALLOWED_FLEET_PARTNER_ID,
  ALLOWLIST_SECRET_NAME,
  CLOUD_RUN_LOG_LIMIT,
  FLEET_INVITE_ROLE_CODE,
  FleetGoogleInviteError,
  SHARED_DEV_PROJECT,
  SHARED_DEV_REGION,
  buildCloudRunLogFilter,
  checkServingAllowlist,
  findFleetInviteLeaks,
  parseInviteeEmail,
  runDeactivateAction,
  runReadbackAction,
  runSendAction,
  sanitizeCloudRunRequestLogs,
  validateTargetEnv,
  type FleetHumanRoleItem,
  type FleetStaffInvitationItem,
  type SanitizedRequestLog,
  type SecurityEventItem,
  type SessionSummaryItem,
} from "../../e2e/fleet-google-invite/fleet-google-invite";
import { runFleetGoogleInviteLiveCommand } from "../../e2e/fleet-google-invite/fleet-google-invite-live";

const root = path.resolve(__dirname, "../../..");
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const INVITEE = "invitee.synthetic@example.test";
const OTHER_EMAIL = "other.synthetic@example.test";
const API_REV = "drts-dev-api-00050-abc";
const FLEET_REV = "drts-dev-fleet-partner-portal-web-00050-def";
const ADMIN_REV = "drts-dev-platform-admin-web-00050-ghi";
const MEMBERSHIP_ID = "membership_test001";
const PRINCIPAL_ID = "principal_test001";
const INVITATION_ID = "invitation_test001";
const SUB_HASH = `sha256:${"1a2b3c4d".repeat(8)}`;
const INVITE_TOKEN_HASH = `sha256:${"2b3c4d5e".repeat(8)}`;
const ORDINARY_TOKEN_HASH = `sha256:${"3c4d5e6f".repeat(8)}`;

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "fleet-google-invite-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRuntimeRow(service: LiveService, sha = SHA, revision?: string): RuntimeRow {
  const defaultRevs: Record<LiveService, string> = {
    tenant: "drts-dev-tenant-console-web-00050-tnt",
    enterprise: "drts-dev-enterprise-dispatch-web-00050-ent",
    agency: "drts-dev-agency-portal-web-00050-agy",
    fleet: FLEET_REV,
    api: API_REV,
    admin: ADMIN_REV,
  };
  return {
    service: new URL(liveOrigin(service)).hostname.replace(/-r6ykdme3wa-uc\.a\.run\.app$/, ""),
    origin: liveOrigin(service),
    sha,
    revision: revision ?? defaultRevs[service],
  };
}

function makeSnapshot(sha = SHA): RuntimeSnapshot {
  return {
    tenant: makeRuntimeRow("tenant", sha),
    enterprise: makeRuntimeRow("enterprise", sha),
    agency: makeRuntimeRow("agency", sha),
    fleet: makeRuntimeRow("fleet", sha),
    api: makeRuntimeRow("api", sha),
    admin: makeRuntimeRow("admin", sha),
  };
}

function makeServiceMetadata(service: LiveService, sha = SHA, revision?: string) {
  const row = makeRuntimeRow(service, sha, revision);
  return {
    metadata: { annotations: {} },
    spec: {
      template: {
        spec: {
          containers: [{ env: [{ name: "DRTS_CANDIDATE_SHA", value: sha }] }],
        },
      },
    },
    status: {
      url: row.origin,
      latestReadyRevisionName: row.revision,
      latestCreatedRevisionName: row.revision,
      traffic: [{ revisionName: row.revision, percent: 100 }],
    },
  };
}

function makeBaseEnv(overrides: Partial<LiveEnv> = {}): LiveEnv {
  return {
    GITHUB_ACTIONS: "true",
    DEV_GCP_PROJECT_ID: SHARED_DEV_PROJECT,
    DEV_GCP_REGION: SHARED_DEV_REGION,
    EXPECTED_RUNTIME_SHA: SHA,
    PWD_JOURNEY_FLEET_PARTNER_ID: ALLOWED_FLEET_PARTNER_ID,
    PWD_JOURNEY_FLEET_ENTRY_SLUG: ALLOWED_FLEET_ENTRY_SLUG,
    FLEET_GOOGLE_INVITE_ACTION: "send",
    FLEET_GOOGLE_INVITEE_EMAIL: INVITEE,
    PWD_JOURNEY_API_ID_TOKEN: "api-id-token-synthetic-value",
    PWD_JOURNEY_ADMIN_ID_TOKEN: "admin-id-token-synthetic-value",
    ...overrides,
  };
}

function makeAllowlistGcloud(options: {
  allowlist?: string;
  revCreatedAt?: string;
  verCreatedAt?: string;
  state?: string;
  fail?: boolean;
} = {}) {
  return {
    gcloudJson: async (...args: string[]) => {
      if (options.fail) throw new Error(`gcloud error mentioning ${INVITEE}`);
      if (args[0] === "run" && args[1] === "revisions") {
        return {
          metadata: {
            creationTimestamp: options.revCreatedAt ?? "2026-12-26T10:00:00.000000Z",
          },
          spec: {
            containers: [
              {
                env: [
                  {
                    name: "REMOTE_SMTP_RECIPIENT_ALLOWLIST",
                    valueFrom: {
                      secretKeyRef: {
                        name: ALLOWLIST_SECRET_NAME,
                        key: "latest",
                      },
                    },
                  },
                ],
              },
            ],
          },
        };
      }
      if (args[0] === "secrets" && args[1] === "versions") {
        return {
          name: `projects/123/secrets/${ALLOWLIST_SECRET_NAME}/versions/4`,
          state: options.state ?? "ENABLED",
          createTime: options.verCreatedAt ?? "2026-12-25T10:00:00.123456789Z",
        };
      }
      throw new Error(`unexpected gcloud call: ${args[0]}`);
    },
    readSecret: async () => {
      if (options.fail) throw new Error(`secret error mentioning ${INVITEE}`);
      return options.allowlist ?? `${OTHER_EMAIL}, ${INVITEE}`;
    },
  };
}

function makeInvitation(
  overrides: Partial<FleetStaffInvitationItem> = {},
): FleetStaffInvitationItem {
  return {
    invitationId: INVITATION_ID,
    membershipId: MEMBERSHIP_ID,
    fleetPartnerId: ALLOWED_FLEET_PARTNER_ID,
    entrySlug: ALLOWED_FLEET_ENTRY_SLUG,
    email: INVITEE,
    roleCode: FLEET_INVITE_ROLE_CODE,
    deliveryStatus: "delivered",
    expiresAt: "2026-12-27T16:00:00.000Z",
    acceptedAt: null,
    revokedAt: null,
    createdAt: "2026-12-26T16:00:00.000Z",
    ...overrides,
  };
}

function makeRole(overrides: Partial<FleetHumanRoleItem> = {}): FleetHumanRoleItem {
  return {
    entrySlug: ALLOWED_FLEET_ENTRY_SLUG,
    principalId: PRINCIPAL_ID,
    membershipId: MEMBERSHIP_ID,
    roleCode: FLEET_INVITE_ROLE_CODE,
    status: "invited",
    validTo: null,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummaryItem> = {}): SessionSummaryItem {
  return {
    sessionId: "sess_ordinary_001",
    principalId: PRINCIPAL_ID,
    actorType: "partner_user",
    actorId: PRINCIPAL_ID,
    realm: "partner",
    partnerId: ALLOWED_FLEET_PARTNER_ID,
    status: "active",
    authTime: "2026-12-26T16:10:00.000Z",
    authMethods: [],
    tokenVersion: 1700000000000,
    createdAt: "2026-12-26T16:10:01.000Z",
    updatedAt: "2026-12-26T16:10:01.000Z",
    ...overrides,
  };
}

function makeEvent(overrides: Partial<SecurityEventItem> = {}): SecurityEventItem {
  return {
    eventId: "ev_001",
    occurredAt: "2026-12-26T16:05:00.000Z",
    eventType: "fleet_staff_invitation.accepted",
    eventFamily: "auth",
    outcome: "success",
    reasonCode: null,
    actorId: PRINCIPAL_ID,
    actorType: "partner_user",
    subjectIdHash: SUB_HASH,
    realm: "partner",
    partnerId: ALLOWED_FLEET_ENTRY_SLUG,
    targetId: PRINCIPAL_ID,
    sessionId: null,
    tokenIdHash: null,
    afterSummary: {},
    ...overrides,
  };
}

function makeLog(overrides: Partial<SanitizedRequestLog> = {}): SanitizedRequestLog {
  return {
    insertId: "log_001",
    timestamp: "2026-12-26T16:10:00.500Z",
    service: "drts-dev-api",
    revision: API_REV,
    method: "POST",
    pathname: "/api/auth/partner/callback-session",
    status: 201,
    hasTokenQuery: false,
    ...overrides,
  };
}

function makeDeploymentChecker(snapshot = makeSnapshot()) {
  return {
    readRow: async (service: LiveService) => snapshot[service],
  };
}

function makeFakeApi(
  handler: (req: Parameters<LiveApi["send"]>[0]) => Promise<{
    status: number;
    body: unknown;
    candidateSha: string | null;
  }>,
): { api: LiveApi; requests: Parameters<LiveApi["send"]>[0][] } {
  const requests: Parameters<LiveApi["send"]>[0][] = [];
  return {
    requests,
    api: {
      provenance: "test_double",
      async send(req) {
        requests.push(req);
        return handler(req);
      },
      async close() {
        return true;
      },
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Target & preflight guards
// ---------------------------------------------------------------------------

describe("target env and invitee email validation", () => {
  it("normalizes a single valid email address", () => {
    expect(parseInviteeEmail(`  ${INVITEE.toUpperCase()}  `)).toBe(INVITEE);
  });

  it.each<[string, string | undefined]>([
    ["missing", undefined],
    ["empty", ""],
    ["whitespace", "   "],
    ["comma-separated multiple", `${INVITEE},${OTHER_EMAIL}`],
    ["semicolon-separated", `${INVITEE};${OTHER_EMAIL}`],
    ["angle brackets", `<${INVITEE}>`],
    ["no domain", "invitee"],
    ["double @", "a@b@example.test"],
    ["newline", `${INVITEE}\n${OTHER_EMAIL}`],
  ])("rejects %s invitee email without echoing it", (_name, raw) => {
    let caught: unknown;
    try {
      parseInviteeEmail(raw);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FleetGoogleInviteError);
    expect((caught as Error).message).not.toContain("@");
  });

  it.each<[string, Partial<LiveEnv>, string]>([
    ["non-GitHub runner", { GITHUB_ACTIONS: "false" }, "hosted_runner_required"],
    ["wrong project", { DEV_GCP_PROJECT_ID: "other-project" }, "invalid_target_project"],
    ["wrong region", { DEV_GCP_REGION: "asia-east1" }, "invalid_target_project"],
    ["short sha", { EXPECTED_RUNTIME_SHA: "deadbeef" }, "invalid_expected_sha"],
    ["wrong partner id", { PWD_JOURNEY_FLEET_PARTNER_ID: "fleet-other" }, "invalid_fleet_target"],
    ["wrong entry slug", { PWD_JOURNEY_FLEET_ENTRY_SLUG: "fleet-other" }, "invalid_fleet_target"],
    ["invalid action", { FLEET_GOOGLE_INVITE_ACTION: "resend" }, "invalid_action"],
    ["bad since", { FLEET_GOOGLE_INVITE_SINCE: "2026-12-26" }, "invalid_since"],
    ["bad membership id", { FLEET_GOOGLE_INVITE_MEMBERSHIP_ID: "../evil" }, "invalid_membership_id"],
    ["missing email secret", { FLEET_GOOGLE_INVITEE_EMAIL: "" }, "missing_invitee_email"],
  ])("rejects %s", (_label, overrides, code) => {
    let caught: unknown;
    try {
      validateTargetEnv(makeBaseEnv(overrides));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FleetGoogleInviteError);
    expect((caught as FleetGoogleInviteError).code).toBe(code);
  });

  it("allows readback and deactivate preflight without SMTP allowlist membership", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "runtime-before.json"), JSON.stringify(makeSnapshot()));
    const printed: string[] = [];
    for (const action of ["readback", "deactivate"] as const) {
      const code = await runFleetGoogleInviteLiveCommand(
        "preflight",
        makeBaseEnv({
          FLEET_GOOGLE_INVITE_ACTION: action,
          ...(action === "deactivate"
            ? { FLEET_GOOGLE_INVITE_MEMBERSHIP_ID: MEMBERSHIP_ID }
            : {}),
        }),
        {
          evidenceDir: dir,
          print: (line) => printed.push(line),
          replace: makeAllowlistGcloud({ allowlist: OTHER_EMAIL }),
        },
      );
      expect(code).toBe(0);
    }
    expect(printed.join("\n")).not.toContain("@");
  });
});

describe("serving SMTP allowlist verification", () => {
  it("passes when the exact address is in the serving revision allowlist", async () => {
    const gcloud = makeAllowlistGcloud({ allowlist: `${OTHER_EMAIL}, ${INVITEE}` });
    await expect(
      checkServingAllowlist({
        revision: API_REV,
        email: INVITEE,
        ...gcloud,
      }),
    ).resolves.toEqual({ secretVersion: "4", recipientAllowlisted: true });
  });

  it.each<[string, Parameters<typeof makeAllowlistGcloud>[0], string]>([
    ["missing recipient", { allowlist: OTHER_EMAIL }, "recipient_not_allowlisted"],
    ["whole-domain-only rule", { allowlist: "example.test" }, "recipient_not_allowlisted"],
    [
      "allowlist newer than revision",
      { revCreatedAt: "2026-12-25T09:00:00Z", verCreatedAt: "2026-12-25T10:00:00Z" },
      "allowlist_newer_than_revision",
    ],
    ["disabled secret version", { state: "DISABLED" }, "allowlist_unreadable"],
    ["gcloud error", { fail: true }, "allowlist_unreadable"],
  ])("fails closed on %s without leaking email", async (_label, opts, code) => {
    const gcloud = makeAllowlistGcloud(opts);
    let caught: unknown;
    try {
      await checkServingAllowlist({ revision: API_REV, email: INVITEE, ...gcloud });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FleetGoogleInviteError);
    expect((caught as FleetGoogleInviteError).code).toBe(code);
    expect((caught as Error).message).not.toContain("@");
  });
});

// ---------------------------------------------------------------------------
// 2. Send action
// ---------------------------------------------------------------------------

describe("runSendAction", () => {
  const target = () => validateTargetEnv(makeBaseEnv({ FLEET_GOOGLE_INVITE_ACTION: "send" }));
  const now = () => Date.parse("2026-12-26T16:00:00.000Z");

  it("blocks before any POST when an uninvalidated invitation already exists", async () => {
    const { api, requests } = makeFakeApi(async (req) => {
      if (req.path.includes("/invitations")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [makeInvitation()] } } };
      }
      return { status: 200, candidateSha: SHA, body: { data: { items: [] } } };
    });
    const result = await runSendAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      ...makeAllowlistGcloud(),
      forbiddenSecrets: [INVITEE],
      nowMs: now,
    });
    expect(result.exitCode).toBe(1);
    expect(result.receipt.outcome).toBe("blocked_precondition");
    expect(result.receipt.reason).toBe("existing_live_invitation");
    expect(result.receipt.postAttempts).toBe(0);
    expect(requests.some((r) => r.method === "POST")).toBe(false);
  });

  it("blocks before any POST when an active member already exists", async () => {
    const { api, requests } = makeFakeApi(async (req) => {
      if (req.path.includes("/invitations")) {
        return {
          status: 200,
          candidateSha: SHA,
          body: {
            data: { items: [makeInvitation({ acceptedAt: "2026-12-25T12:00:00.000Z" })] },
          },
        };
      }
      return {
        status: 200,
        candidateSha: SHA,
        body: { data: { items: [makeRole({ status: "active" })] } },
      };
    });
    const result = await runSendAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      ...makeAllowlistGcloud(),
      forbiddenSecrets: [INVITEE],
      nowMs: now,
    });
    expect(result.exitCode).toBe(1);
    expect(result.receipt.outcome).toBe("blocked_precondition");
    expect(result.receipt.reason).toBe("existing_active_member");
    expect(result.receipt.postAttempts).toBe(0);
    expect(requests.some((r) => r.method === "POST")).toBe(false);
  });

  it("sends exactly one invitation with fleet_partner_ops and reads back delivery status", async () => {
    let inviteCalls = 0;
    const forbiddenSecrets = [INVITEE];
    const issued = makeInvitation({ deliveryStatus: "delivered" });
    const { api, requests } = makeFakeApi(async (req) => {
      if (req.method === "GET" && req.path.includes("/invitations")) {
        return {
          status: 200,
          candidateSha: SHA,
          body: { data: { items: inviteCalls > 0 ? [issued] : [] } },
        };
      }
      if (req.method === "GET" && req.path.includes("/human-roles")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [] } } };
      }
      if (req.method === "POST" && req.path === "/api/identity/step-up-proofs") {
        return {
          status: 201,
          candidateSha: SHA,
          body: { data: { step_up_reference: "stepup_syntheticref0001" } },
        };
      }
      if (
        req.method === "POST" &&
        req.path === `/api/admin/fleet-partners/${ALLOWED_FLEET_PARTNER_ID}/invitations`
      ) {
        inviteCalls += 1;
        return {
          status: 201,
          candidateSha: SHA,
          body: {
            data: {
              invitation: {
                invitation_id: issued.invitationId,
                membership_id: issued.membershipId,
                fleet_partner_id: issued.fleetPartnerId,
                entry_slug: issued.entrySlug,
                email: issued.email,
                role_code: issued.roleCode,
                delivery_status: "delivered",
                expires_at: issued.expiresAt,
                accepted_at: null,
                revoked_at: null,
                created_at: issued.createdAt,
              },
              member: {
                membership_id: issued.membershipId,
                principal_id: PRINCIPAL_ID,
              },
              delivery_outcome: "sent",
            },
          },
        };
      }
      throw new Error(`unexpected call: ${req.method} ${req.path}`);
    });

    const result = await runSendAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      ...makeAllowlistGcloud(),
      forbiddenSecrets,
      nowMs: now,
    });
    expect(inviteCalls).toBe(1);
    expect(result.exitCode).toBe(0);
    expect(result.receipt).toMatchObject({
      outcome: "sent",
      postAttempts: 1,
      invitationId: INVITATION_ID,
      membershipId: MEMBERSHIP_ID,
      principalId: PRINCIPAL_ID,
      deliveryStatus: "delivered",
      deliveryOutcome: "sent",
      sentAt: issued.createdAt,
      expiresAt: issued.expiresAt,
    });
    const postInvite = requests.find(
      (r) => r.method === "POST" && r.path.includes("/invitations"),
    );
    expect(postInvite?.body).toEqual({
      entrySlug: ALLOWED_FLEET_ENTRY_SLUG,
      email: INVITEE,
      roleCode: FLEET_INVITE_ROLE_CODE,
    });
    expect(postInvite?.headers["x-drts-step-up-reference"]).toBe("stepup_syntheticref0001");
    expect(findFleetInviteLeaks(JSON.stringify(result.receipt), forbiddenSecrets)).toEqual([]);
  });

  it("reports delivery_failed truthfully without retrying", async () => {
    let inviteCalls = 0;
    const failed = makeInvitation({ deliveryStatus: "delivery_failed" });
    const { api } = makeFakeApi(async (req) => {
      if (req.method === "GET" && req.path.includes("/invitations")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: inviteCalls ? [failed] : [] } } };
      }
      if (req.method === "GET" && req.path.includes("/human-roles")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [] } } };
      }
      if (req.method === "POST" && req.path === "/api/identity/step-up-proofs") {
        return { status: 201, candidateSha: SHA, body: { data: { step_up_reference: "stepup_failref0001" } } };
      }
      inviteCalls += 1;
      return {
        status: 201,
        candidateSha: SHA,
        body: {
          data: {
            invitation: failed,
            member: { membership_id: MEMBERSHIP_ID, principal_id: PRINCIPAL_ID },
            delivery_outcome: "failed",
          },
        },
      };
    });
    const result = await runSendAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      ...makeAllowlistGcloud(),
      forbiddenSecrets: [INVITEE],
      nowMs: now,
    });
    expect(inviteCalls).toBe(1);
    expect(result.exitCode).toBe(1);
    expect(result.receipt.outcome).toBe("delivery_failed");
    expect(result.receipt.deliveryStatus).toBe("delivery_failed");
    expect(result.receipt.sentAt).toBe(failed.createdAt);
    expect(result.receipt.expiresAt).toBe(failed.expiresAt);
  });

  it("reads back once and never retries when POST throws", async () => {
    let inviteCalls = 0;
    let getInviteCalls = 0;
    const created = makeInvitation({ createdAt: "2026-12-26T16:00:01.000Z" });
    const { api } = makeFakeApi(async (req) => {
      if (req.method === "GET" && req.path.includes("/invitations")) {
        getInviteCalls += 1;
        return {
          status: 200,
          candidateSha: SHA,
          body: { data: { items: inviteCalls > 0 ? [created] : [] } },
        };
      }
      if (req.method === "GET" && req.path.includes("/human-roles")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [] } } };
      }
      if (req.method === "POST" && req.path === "/api/identity/step-up-proofs") {
        return { status: 201, candidateSha: SHA, body: { data: { step_up_reference: "stepup_errref0001" } } };
      }
      inviteCalls += 1;
      throw new Error("network timeout");
    });
    const result = await runSendAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      ...makeAllowlistGcloud(),
      forbiddenSecrets: [INVITEE],
      nowMs: now,
    });
    expect(inviteCalls).toBe(1);
    expect(getInviteCalls).toBe(2);
    expect(result.exitCode).toBe(1);
    expect(result.receipt.outcome).toBe("uncertain_after_send");
    expect(result.receipt.postAttempts).toBe(1);
    expect(result.receipt.invitationId).toBe(INVITATION_ID);
  });

  it("handles 409 FLEET_STAFF_ALREADY_ACTIVE without retrying", async () => {
    let inviteCalls = 0;
    const { api } = makeFakeApi(async (req) => {
      if (req.method === "GET") {
        return { status: 200, candidateSha: SHA, body: { data: { items: [] } } };
      }
      if (req.path === "/api/identity/step-up-proofs") {
        return { status: 201, candidateSha: SHA, body: { data: { step_up_reference: "stepup_409ref0001" } } };
      }
      inviteCalls += 1;
      return {
        status: 409,
        candidateSha: SHA,
        body: { error: { code: "FLEET_STAFF_ALREADY_ACTIVE", message: `exists ${INVITEE}` } },
      };
    });
    const result = await runSendAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      ...makeAllowlistGcloud(),
      forbiddenSecrets: [INVITEE],
      nowMs: now,
    });
    expect(inviteCalls).toBe(1);
    expect(result.exitCode).toBe(1);
    expect(result.receipt.outcome).toBe("blocked_precondition");
    expect(result.receipt.errorCode).toBe("FLEET_STAFF_ALREADY_ACTIVE");
    expect(JSON.stringify(result.receipt)).not.toContain(INVITEE);
  });

  it("refuses revision mismatch before sending", async () => {
    const { api, requests } = makeFakeApi(async () => ({
      status: 200,
      candidateSha: SHA,
      body: { data: { items: [] } },
    }));
    const drifted = makeSnapshot();
    drifted.fleet = makeRuntimeRow("fleet", SHA, "drts-dev-fleet-partner-portal-web-00051-new");
    await expect(
      runSendAction({
        target: target(),
        before: makeSnapshot(),
        api,
        deployment: makeDeploymentChecker(drifted),
        ...makeAllowlistGcloud(),
        forbiddenSecrets: [INVITEE],
        nowMs: now,
      }),
    ).rejects.toMatchObject({ code: "runtime_revision_changed" });
    expect(requests).toHaveLength(0);
  });

  it("handles definite 4xx rejection as send_failed without extra readback", async () => {
    let inviteCalls = 0;
    let getInviteCalls = 0;
    const { api } = makeFakeApi(async (req) => {
      if (req.method === "GET" && req.path.includes("/invitations")) {
        getInviteCalls += 1;
        return { status: 200, candidateSha: SHA, body: { data: { items: [] } } };
      }
      if (req.method === "GET") {
        return { status: 200, candidateSha: SHA, body: { data: { items: [] } } };
      }
      if (req.path === "/api/identity/step-up-proofs") {
        return { status: 201, candidateSha: SHA, body: { data: { step_up_reference: "stepup_400ref0001" } } };
      }
      inviteCalls += 1;
      return {
        status: 400,
        candidateSha: SHA,
        body: { error: { code: "INVALID_REQUEST" } },
      };
    });
    const result = await runSendAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      ...makeAllowlistGcloud(),
      forbiddenSecrets: [INVITEE],
      nowMs: now,
    });
    expect(inviteCalls).toBe(1);
    expect(getInviteCalls).toBe(1);
    expect(result.exitCode).toBe(1);
    expect(result.receipt).toMatchObject({
      action: "send",
      outcome: "send_failed",
      reason: "invitation_request_rejected",
      httpStatus: 400,
      errorCode: "INVALID_REQUEST",
      postAttempts: 1,
      invitationId: null,
    });
  });

  it("P2a: reads back once and reports invitation_id when API answers 500 after creating the invitation", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "runtime-before.json"), JSON.stringify(makeSnapshot()));
    let clock = Date.parse("2026-12-26T16:00:00.000Z");
    let invitations: unknown[] = [];
    let roles: unknown[] = [];
    let invitePosts = 0;
    let inviteGets = 0;
    const created = makeInvitation({ createdAt: new Date(clock).toISOString() });
    const replace = {
      ...makeAllowlistGcloud(),
      nowMs: () => clock,
      describe: async (name: string) => {
        const service: LiveService =
          name === "drts-dev-api"
            ? "api"
            : name === "drts-dev-fleet-partner-portal-web"
              ? "fleet"
              : "admin";
        return makeServiceMetadata(service);
      },
      api: {
        nowMs: () => clock,
        fetch: (async (url: URL, init?: RequestInit) => {
          clock += 100;
          if (url.pathname === "/control-plane-proxy/auth/token") {
            return Response.json(
              { token: "admin-tok", session_id: "sid-admin" },
              { status: 201, headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname === "/api/auth/session") {
            return Response.json(
              {
                data: {
                  active: true,
                  identity: {
                    principal_id: "admin-p",
                    realm: "platform",
                    actor_type: "platform_admin",
                    session_id: "sid-admin",
                  },
                },
              },
              { headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname === "/api/auth/logout") {
            return Response.json({ data: { revoked: true } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          if (url.pathname === "/api/identity/step-up-proofs") {
            return Response.json(
              { data: { step_up_reference: "stepup_p2aref0001" } },
              { status: 201, headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname.endsWith("/invitations") && init?.method === "POST") {
            invitePosts += 1;
            invitations = [created];
            roles = [makeRole({ status: "invited" })];
            return Response.json({}, { status: 500, headers: { "x-drts-candidate-sha": SHA } });
          }
          if (url.pathname.endsWith("/invitations")) {
            inviteGets += 1;
            return Response.json({ data: { items: invitations } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          return Response.json({ data: { items: roles } }, { headers: { "x-drts-candidate-sha": SHA } });
        }) as typeof fetch,
      },
    };
    const env = makeBaseEnv({ FLEET_GOOGLE_INVITE_ACTION: "send" });
    expect(await runFleetGoogleInviteLiveCommand("preflight", env, { evidenceDir: dir, replace, print: () => {} })).toBe(0);
    const code = await runFleetGoogleInviteLiveCommand("send", env, { evidenceDir: dir, replace, print: () => {} });
    expect(code).toBe(1);
    expect(invitePosts).toBe(1);
    expect(inviteGets).toBe(2);
    const receipt = JSON.parse(readFileSync(path.join(dir, "receipt.json"), "utf8"));
    expect(receipt).toMatchObject({
      action: "send",
      outcome: "uncertain_after_send",
      postAttempts: 1,
      httpStatus: 500,
      invitationId: INVITATION_ID,
      membershipId: MEMBERSHIP_ID,
      deliveryStatus: "delivered",
    });
    expect(await runFleetGoogleInviteLiveCommand("scan", env, { evidenceDir: dir, print: () => {} })).toBe(0);
  });

  it("P2b: overwrites preflight receipt and reads back when proxy answers 504 without SHA header", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "runtime-before.json"), JSON.stringify(makeSnapshot()));
    let clock = Date.parse("2026-12-26T16:00:00.000Z");
    let invitations: unknown[] = [];
    let invitePosts = 0;
    const created = makeInvitation({ createdAt: new Date(clock).toISOString() });
    const replace = {
      ...makeAllowlistGcloud(),
      nowMs: () => clock,
      describe: async (name: string) => {
        const service: LiveService =
          name === "drts-dev-api"
            ? "api"
            : name === "drts-dev-fleet-partner-portal-web"
              ? "fleet"
              : "admin";
        return makeServiceMetadata(service);
      },
      api: {
        nowMs: () => clock,
        fetch: (async (url: URL, init?: RequestInit) => {
          clock += 100;
          if (url.pathname === "/control-plane-proxy/auth/token") {
            return Response.json(
              { token: "admin-tok", session_id: "sid-admin" },
              { status: 201, headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname === "/api/auth/session") {
            return Response.json(
              {
                data: {
                  active: true,
                  identity: {
                    principal_id: "admin-p",
                    realm: "platform",
                    actor_type: "platform_admin",
                    session_id: "sid-admin",
                  },
                },
              },
              { headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname === "/api/auth/logout") {
            return Response.json({ data: { revoked: true } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          if (url.pathname === "/api/identity/step-up-proofs") {
            return Response.json(
              { data: { step_up_reference: "stepup_p2bref0001" } },
              { status: 201, headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname.endsWith("/invitations") && init?.method === "POST") {
            invitePosts += 1;
            invitations = [created];
            return new Response("{}", { status: 504 });
          }
          if (url.pathname.endsWith("/invitations")) {
            return Response.json({ data: { items: invitations } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          return Response.json({ data: { items: [] } }, { headers: { "x-drts-candidate-sha": SHA } });
        }) as typeof fetch,
      },
    };
    const env = makeBaseEnv({ FLEET_GOOGLE_INVITE_ACTION: "send" });
    expect(await runFleetGoogleInviteLiveCommand("preflight", env, { evidenceDir: dir, replace, print: () => {} })).toBe(0);
    const code = await runFleetGoogleInviteLiveCommand("send", env, { evidenceDir: dir, replace, print: () => {} });
    expect(code).toBe(1);
    expect(invitePosts).toBe(1);
    const receipt = JSON.parse(readFileSync(path.join(dir, "receipt.json"), "utf8"));
    expect(receipt).toMatchObject({
      action: "send",
      outcome: "uncertain_after_send",
      reason: "post_response_sha_mismatch",
      postAttempts: 1,
      httpStatus: 504,
      invitationId: INVITATION_ID,
      membershipId: MEMBERSHIP_ID,
    });
    expect(await runFleetGoogleInviteLiveCommand("scan", env, { evidenceDir: dir, print: () => {} })).toBe(0);
  });

  it("P2c: retains 201 invitation fields and overwrites preflight receipt when post-send list returns 503", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "runtime-before.json"), JSON.stringify(makeSnapshot()));
    let clock = Date.parse("2026-12-26T16:00:00.000Z");
    let posted = false;
    const created = makeInvitation({ createdAt: new Date(clock).toISOString() });
    const replace = {
      ...makeAllowlistGcloud(),
      nowMs: () => clock,
      describe: async (name: string) => {
        const service: LiveService =
          name === "drts-dev-api"
            ? "api"
            : name === "drts-dev-fleet-partner-portal-web"
              ? "fleet"
              : "admin";
        return makeServiceMetadata(service);
      },
      api: {
        nowMs: () => clock,
        fetch: (async (url: URL, init?: RequestInit) => {
          clock += 100;
          if (url.pathname === "/control-plane-proxy/auth/token") {
            return Response.json(
              { token: "admin-tok", session_id: "sid-admin" },
              { status: 201, headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname === "/api/auth/session") {
            return Response.json(
              {
                data: {
                  active: true,
                  identity: {
                    principal_id: "admin-p",
                    realm: "platform",
                    actor_type: "platform_admin",
                    session_id: "sid-admin",
                  },
                },
              },
              { headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname === "/api/auth/logout") {
            return Response.json({ data: { revoked: true } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          if (url.pathname === "/api/identity/step-up-proofs") {
            return Response.json(
              { data: { step_up_reference: "stepup_p2cref0001" } },
              { status: 201, headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname.endsWith("/invitations") && init?.method === "POST") {
            posted = true;
            return Response.json(
              {
                data: {
                  invitation: {
                    invitation_id: created.invitationId,
                    membership_id: created.membershipId,
                    fleet_partner_id: created.fleetPartnerId,
                    entry_slug: created.entrySlug,
                    email: created.email,
                    role_code: created.roleCode,
                    delivery_status: created.deliveryStatus,
                    expires_at: created.expiresAt,
                    accepted_at: null,
                    revoked_at: null,
                    created_at: created.createdAt,
                  },
                  member: { membership_id: MEMBERSHIP_ID, principal_id: PRINCIPAL_ID },
                  delivery_outcome: "sent",
                },
              },
              { status: 201, headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname.endsWith("/invitations")) {
            return posted
              ? Response.json({ error: { code: "UNAVAILABLE" } }, { status: 503, headers: { "x-drts-candidate-sha": SHA } })
              : Response.json({ data: { items: [] } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          return Response.json({ data: { items: [] } }, { headers: { "x-drts-candidate-sha": SHA } });
        }) as typeof fetch,
      },
    };
    const env = makeBaseEnv({ FLEET_GOOGLE_INVITE_ACTION: "send" });
    expect(await runFleetGoogleInviteLiveCommand("preflight", env, { evidenceDir: dir, replace, print: () => {} })).toBe(0);
    const code = await runFleetGoogleInviteLiveCommand("send", env, { evidenceDir: dir, replace, print: () => {} });
    expect(code).toBe(1);
    const receipt = JSON.parse(readFileSync(path.join(dir, "receipt.json"), "utf8"));
    expect(receipt).toMatchObject({
      action: "send",
      outcome: "uncertain_after_send",
      reason: "post_send_readback_failed",
      httpStatus: 201,
      postAttempts: 1,
      invitationId: INVITATION_ID,
      membershipId: MEMBERSHIP_ID,
      principalId: PRINCIPAL_ID,
      deliveryStatus: "delivered",
      sentAt: created.createdAt,
      expiresAt: created.expiresAt,
    });
    expect(await runFleetGoogleInviteLiveCommand("scan", env, { evidenceDir: dir, print: () => {} })).toBe(0);
  });

  it("P3: does not report an older revoked invitation when POST throws before reaching the API", async () => {
    const oldRevoked = makeInvitation({
      invitationId: "invitation_old",
      createdAt: "2026-12-20T10:00:00.000Z",
      expiresAt: "2026-12-23T10:00:00.000Z",
      revokedAt: "2026-12-21T10:00:00.000Z",
    });
    let inviteCalls = 0;
    const { api } = makeFakeApi(async (req) => {
      if (req.method === "GET" && req.path.includes("/invitations")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [oldRevoked] } } };
      }
      if (req.method === "GET" && req.path.includes("/human-roles")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [makeRole({ status: "disabled" })] } } };
      }
      if (req.path === "/api/identity/step-up-proofs") {
        return { status: 201, candidateSha: SHA, body: { data: { step_up_reference: "stepup_p3ref0001" } } };
      }
      inviteCalls += 1;
      throw new TypeError("fetch failed");
    });
    const result = await runSendAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      ...makeAllowlistGcloud(),
      forbiddenSecrets: [INVITEE],
      nowMs: now,
    });
    expect(inviteCalls).toBe(1);
    expect(result.exitCode).toBe(1);
    expect(result.receipt).toMatchObject({
      action: "send",
      outcome: "uncertain_after_send",
      reason: "send_request_error",
      postAttempts: 1,
      invitationId: null,
      membershipId: null,
      deliveryStatus: null,
      sentAt: null,
      expiresAt: null,
    });
  });

  it("clears stale preflight passed receipt when send, readback, or deactivate fails early", async () => {
    for (const action of ["send", "readback", "deactivate"] as const) {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, "runtime-before.json"), JSON.stringify(makeSnapshot()));
      const env = makeBaseEnv({
        FLEET_GOOGLE_INVITE_ACTION: action,
        ...(action === "deactivate"
          ? { FLEET_GOOGLE_INVITE_MEMBERSHIP_ID: MEMBERSHIP_ID }
          : {}),
      });
      const replace = makeAllowlistGcloud();
      expect(
        await runFleetGoogleInviteLiveCommand("preflight", env, {
          evidenceDir: dir,
          replace,
          print: () => {},
        }),
      ).toBe(0);
      expect(existsSync(path.join(dir, "receipt.json"))).toBe(true);
      const failCode = await runFleetGoogleInviteLiveCommand(
        action,
        makeBaseEnv({
          FLEET_GOOGLE_INVITE_ACTION: action,
          PWD_JOURNEY_API_ID_TOKEN: "",
          ...(action === "deactivate"
            ? { FLEET_GOOGLE_INVITE_MEMBERSHIP_ID: MEMBERSHIP_ID }
            : {}),
        }),
        { evidenceDir: dir, replace, print: () => {} },
      );
      expect(failCode).toBe(1);
      expect(existsSync(path.join(dir, "receipt.json"))).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Readback action
// ---------------------------------------------------------------------------

describe("runReadbackAction", () => {
  const target = (extra: Partial<LiveEnv> = {}) =>
    validateTargetEnv(makeBaseEnv({ FLEET_GOOGLE_INVITE_ACTION: "readback", ...extra }));
  const now = () => Date.parse("2026-12-26T16:15:00.000Z");

  function makeReadbackFixtures() {
    const invitation = makeInvitation({
      createdAt: "2026-12-26T16:00:00.000Z",
      acceptedAt: "2026-12-26T16:05:00.000Z",
    });
    const role = makeRole({ status: "active" });
    const events: SecurityEventItem[] = [
      makeEvent({
        eventId: "ev_accept",
        occurredAt: "2026-12-26T16:05:00.000Z",
        eventType: "fleet_staff_invitation.accepted",
        subjectIdHash: SUB_HASH,
      }),
      makeEvent({
        eventId: "ev_accept_issued",
        occurredAt: "2026-12-26T16:05:00.500Z",
        eventType: "partner_oidc_session.issued",
        subjectIdHash: SUB_HASH,
        tokenIdHash: INVITE_TOKEN_HASH,
        afterSummary: { sub: "raw-google-sub-should-never-appear", amr: [] },
      }),
      makeEvent({
        eventId: "ev_ordinary_issued",
        occurredAt: "2026-12-26T16:10:00.000Z",
        eventType: "partner_oidc_session.issued",
        subjectIdHash: SUB_HASH,
        tokenIdHash: ORDINARY_TOKEN_HASH,
        afterSummary: {
          sub: "raw-google-sub-should-never-appear",
          amr: [],
          mfaVerified: false,
          mfaPolicy: "optional_v1",
        },
      }),
    ];
    const sessions: SessionSummaryItem[] = [
      makeSession({
        sessionId: "sess_accept_001",
        createdAt: "2026-12-26T16:05:00.500Z",
      }),
      makeSession({
        sessionId: "sess_ordinary_001",
        createdAt: "2026-12-26T16:10:00.200Z",
      }),
    ];
    const fleetLogs: SanitizedRequestLog[] = [
      makeLog({
        insertId: "f_accept_cb",
        timestamp: "2026-12-26T16:05:00.100Z",
        service: "drts-dev-fleet-partner-portal-web",
        revision: FLEET_REV,
        method: "GET",
        pathname: "/api/auth/callback",
        status: 307,
      }),
      makeLog({
        insertId: "f_login",
        timestamp: "2026-12-26T16:09:40.000Z",
        service: "drts-dev-fleet-partner-portal-web",
        revision: FLEET_REV,
        method: "GET",
        pathname: "/api/auth/login",
        status: 307,
        hasTokenQuery: false,
      }),
      makeLog({
        insertId: "f_ordinary_cb",
        timestamp: "2026-12-26T16:10:00.100Z",
        service: "drts-dev-fleet-partner-portal-web",
        revision: FLEET_REV,
        method: "GET",
        pathname: "/api/auth/callback",
        status: 307,
      }),
      makeLog({
        insertId: "f_home",
        timestamp: "2026-12-26T16:10:01.000Z",
        service: "drts-dev-fleet-partner-portal-web",
        revision: FLEET_REV,
        method: "GET",
        pathname: "/",
        status: 200,
      }),
    ];
    const apiLogs: SanitizedRequestLog[] = [
      makeLog({
        insertId: "a_accept_cb",
        timestamp: "2026-12-26T16:05:00.200Z",
        method: "POST",
        pathname: "/api/auth/partner/callback-session",
        status: 201,
      }),
      makeLog({
        insertId: "a_login",
        timestamp: "2026-12-26T16:09:40.100Z",
        method: "GET",
        pathname: "/api/auth/partner/login",
        status: 200,
      }),
      makeLog({
        insertId: "a_ordinary_cb",
        timestamp: "2026-12-26T16:10:00.200Z",
        method: "POST",
        pathname: "/api/auth/partner/callback-session",
        status: 201,
      }),
      makeLog({
        insertId: "a_session",
        timestamp: "2026-12-26T16:10:01.200Z",
        method: "GET",
        pathname: "/api/auth/session",
        status: 200,
      }),
    ];
    return { invitation, role, events, sessions, fleetLogs, apiLogs };
  }

  function makeReadbackApi(fx: ReturnType<typeof makeReadbackFixtures>) {
    return makeFakeApi(async (req) => {
      if (req.path.includes("/invitations")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [fx.invitation] } } };
      }
      if (req.path.includes("/human-roles")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [fx.role] } } };
      }
      if (req.path.includes("/security-events")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: fx.events } } };
      }
      if (req.path.includes("/identity/sessions")) {
        return { status: 200, candidateSha: SHA, body: { data: fx.sessions } };
      }
      throw new Error(`unexpected ${req.path}`);
    }).api;
  }

  function makeDenial(overrides: Partial<SecurityEventItem> = {}) {
    return {
      ...makeEvent({
        actorId: null,
        actorType: "system",
        eventType: "fleet_staff_invitation.denied",
        outcome: "denied",
      }),
      reasonCode: "FLEET_STAFF_INVITATION_INVALID",
      ...overrides,
    };
  }

  function issuance(realm: "tenant" | "agency", overrides: Partial<SecurityEventItem> = {}) {
    return makeEvent({
      realm,
      eventType: `${realm}_oidc_session.issued`,
      occurredAt: "2026-12-25T08:00:00.000Z",
      partnerId: null,
      actorType: realm === "agency" ? "agency_user" : "tenant_admin",
      actorId: "other-principal",
      ...overrides,
    });
  }

  async function pendingReadback(
    denials: unknown[] | null,
    options: {
      history?: (eventType: string) => Promise<Awaited<ReturnType<LiveApi["send"]>>>;
      noMember?: boolean;
      since?: string;
    } = {},
  ) {
    const fx = makeReadbackFixtures();
    fx.invitation = makeInvitation();
    fx.role = makeRole();
    fx.events = [];
    fx.sessions = [];
    const base = makeReadbackApi(fx);
    const { api, requests } = makeFakeApi(async (req) => {
      const query = new URL(req.path, liveOrigin("api")).searchParams;
      if (options.noMember && req.path.includes("/human-roles")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [] } } };
      }
      if (
        req.path.startsWith("/api/security-events?") &&
        query.get("partnerId") === ALLOWED_FLEET_ENTRY_SLUG &&
        !query.has("actorId") &&
        query.get("outcome") === "denied"
      ) {
        return { status: 200, candidateSha: SHA, body: { data: { items: denials } } };
      }
      if (
        req.path.startsWith("/api/security-events?") &&
        query.get("outcome") === "success" &&
        options.history
      ) {
        return options.history(query.get("eventType") ?? "");
      }
      return base.send(req);
    });
    const result = await runReadbackAction({
      target: target({
        FLEET_GOOGLE_INVITE_MEMBERSHIP_ID: MEMBERSHIP_ID,
        FLEET_GOOGLE_INVITE_SINCE: options.since,
      }),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      readCloudRunLogs: async () => [],
      nowMs: now,
    });
    expect(requests.every((req) => req.method === "GET")).toBe(true);
    expect(result.exitCode).toBe(1);
    return { ...result, requests };
  }

  it("reports actorless invitation refusals without treating them as acceptance", async () => {
    const result = await pendingReadback([makeDenial()]);
    expect(result.receipt).toMatchObject({
      outcome: "not_established",
      established: false,
      unmetReasons: ["invitation_not_accepted", "invitation_accept_event_not_observed"],
      denialReadback: {
        events: [
          {
            occurredAt: "2026-12-26T16:05:00.000Z",
            eventType: "fleet_staff_invitation.denied",
            reasonCode: "FLEET_STAFF_INVITATION_INVALID",
            login: "invitation",
            account: "A",
          },
        ],
      },
    });
  });

  it("distinguishes missing and partial denial evidence from a successful empty query", async () => {
    const empty = await pendingReadback([]);
    expect(empty.receipt.denialReadback).toEqual({ status: "ok", events: [], requests: [] });
    const unavailable = await pendingReadback(null);
    expect(unavailable.receipt.denialReadback?.status).toBe("unavailable");
    const partial = await pendingReadback([null, makeDenial()]);
    expect(partial.receipt.denialReadback?.status).toBe("partial");
    expect(partial.receipt.denialReadback?.events).toHaveLength(1);
  });

  it("scopes both paths to this Fleet and window, with account labels local to the readback", async () => {
    const { receipt, requests } = await pendingReadback(
      [
        makeDenial({ occurredAt: "2026-12-26T16:15:00.001Z" }),
        makeDenial({ occurredAt: "2026-12-26T16:04:59.999Z" }),
        makeDenial({ occurredAt: "invalid" }),
        makeDenial({ partnerId: "other-fleet" }),
        makeDenial({ partnerId: null }),
        makeDenial({ realm: "tenant" }),
        makeDenial({ eventFamily: "other" }),
        makeDenial({ eventType: "tenant_oidc_session.denied" }),
        makeDenial({ outcome: "success" }),
        makeDenial({
          occurredAt: "2026-12-26T16:15:00.000Z",
          reasonCode: "EMAIL_NOT_VERIFIED",
        }),
        makeDenial({
          subjectIdHash: `sha256:${"b".repeat(64)}`,
          occurredAt: "2026-12-26T16:10:00.000Z",
          reasonCode: "PARTNER_ENTRY_NOT_FOUND",
        }),
        makeDenial({
          eventType: "partner_oidc_session.denied",
          reasonCode: "IAM_MEMBERSHIP_NOT_ACTIVE",
        }),
      ],
      { noMember: true, since: "2026-12-26T16:05:00.000Z" },
    );
    expect(receipt.unmetReasons).toEqual(["invitation_not_accepted", "member_not_found"]);
    expect(receipt.denialReadback?.events).toEqual([
      {
        occurredAt: "2026-12-26T16:05:00.000Z",
        eventType: "partner_oidc_session.denied",
        reasonCode: "IAM_MEMBERSHIP_NOT_ACTIVE",
        login: "ordinary",
        account: "A",
      },
      {
        occurredAt: "2026-12-26T16:10:00.000Z",
        eventType: "fleet_staff_invitation.denied",
        reasonCode: "PARTNER_ENTRY_NOT_FOUND",
        login: "invitation",
        account: "B",
      },
      {
        occurredAt: "2026-12-26T16:15:00.000Z",
        eventType: "fleet_staff_invitation.denied",
        reasonCode: "EMAIL_NOT_VERIFIED",
        login: "invitation",
        account: "A",
      },
    ]);
    expect(requests.filter((req) => req.path.includes("security-events"))).toHaveLength(1);
  });

  it("checks earlier OIDC issuance by hash once per realm, even before the invite", async () => {
    const otherHash = `sha256:${"b".repeat(64)}`;
    const { receipt, requests } = await pendingReadback(
      [
        makeDenial(),
        makeDenial({ subjectIdHash: otherHash, occurredAt: "2026-12-26T16:07:00.000Z" }),
      ],
      {
        history: async (type) => {
          const items =
            type === "tenant_oidc_session.issued"
              ? [
                  issuance("tenant"),
                  issuance("tenant", {
                    subjectIdHash: otherHash,
                    occurredAt: "2026-12-26T16:09:00.000Z",
                  }),
                ]
              : [issuance("agency", { subjectIdHash: otherHash })];
          return { status: 200, candidateSha: SHA, body: { data: { items } } };
        },
      },
    );
    expect(receipt.denialReadback?.events.map((e) => e.priorLogin)).toEqual([
      { tenant: "yes", agency: "no" },
      { tenant: "no", agency: "yes" },
    ]);
    const history = requests.filter((req) => req.path.includes("outcome=success"));
    expect(history.map((req) => req.path).sort()).toEqual([
      "/api/security-events?eventType=agency_oidc_session.issued&outcome=success&limit=500",
      "/api/security-events?eventType=tenant_oidc_session.issued&outcome=success&limit=500",
    ]);
    for (const value of [SUB_HASH, otherHash, "other-principal", "sha256:"]) {
      expect(JSON.stringify(receipt)).not.toContain(value);
    }
  });

  it("does not check other portals without a usable hash or a matching invitation refusal", async () => {
    const { receipt, requests } = await pendingReadback([
      makeDenial({ subjectIdHash: null }),
      makeDenial({ subjectIdHash: "raw-google-sub" }),
    ]);
    expect(receipt.denialReadback?.events).toMatchObject([
      { account: "unknown", priorLogin: { tenant: "unknown", agency: "unknown" } },
      { account: "unknown", priorLogin: { tenant: "unknown", agency: "unknown" } },
    ]);
    expect(requests.some((req) => req.path.includes("outcome=success"))).toBe(false);
  });

  it.each([
    ["wrong deployment", OTHER_SHA, [issuance("tenant")]],
    ["unreadable page", SHA, null],
    ["empty history", SHA, []],
    ["missing hash", SHA, [issuance("tenant", { subjectIdHash: null })]],
    ["different realm", SHA, [issuance("agency")]],
    ["different event", SHA, [issuance("tenant", { eventType: "password_login.issued" })]],
    ["not successful", SHA, [issuance("tenant", { outcome: "denied" })]],
    [
      "truncated",
      SHA,
      Array(500).fill(issuance("tenant", { subjectIdHash: `sha256:${"b".repeat(64)}` })),
    ],
  ] as const)(
    "keeps inconclusive history unknown (%s) without losing available evidence",
    async (_, candidateSha, items) => {
      const { receipt } = await pendingReadback([makeDenial()], {
        history: async (type) =>
          type === "agency_oidc_session.issued"
            ? { status: 200, candidateSha: SHA, body: { data: { items: [issuance("agency")] } } }
            : { status: 200, candidateSha, body: { data: { items } } },
      });
      expect(receipt.denialReadback?.events[0]?.priorLogin).toEqual({
        tenant: "unknown",
        agency: "yes",
      });
    },
  );

  it("reports unknown on inaccessible history without returning error details", async () => {
    const { receipt } = await pendingReadback([makeDenial()], {
      history: async (type) => {
        if (type.startsWith("tenant")) throw new Error(OTHER_EMAIL);
        return { status: 403, candidateSha: SHA, body: { error: OTHER_EMAIL } };
      },
    });
    expect(receipt.denialReadback?.events[0]?.priorLogin).toEqual({
      tenant: "unknown",
      agency: "unknown",
    });
    expect(JSON.stringify(receipt)).not.toContain(OTHER_EMAIL);
  });

  it("establishes ordinary Google login distinct from invitation acceptance", async () => {
    const fx = makeReadbackFixtures();
    const result = await runReadbackAction({
      target: target(),
      before: makeSnapshot(),
      api: makeReadbackApi(fx),
      deployment: makeDeploymentChecker(),
      readCloudRunLogs: async (q) =>
        q.serviceName === "drts-dev-api" ? fx.apiLogs : fx.fleetLogs,
      nowMs: now,
    });
    expect(result.exitCode).toBe(0);
    expect(result.receipt.established).toBe(true);
    expect(result.receipt.unmetReasons).toEqual([]);
    expect(result.receipt.invitationAccept?.issuedEventId).toBe("ev_accept_issued");
    expect(result.receipt.ordinaryGoogleLogin?.eventId).toBe("ev_ordinary_issued");
    expect(result.receipt.ordinaryGoogleLogin?.sessionId).toBe("sess_ordinary_001");
    expect(result.receipt.sameRevisionPostLoginSessionReadback.apiSessionReadback?.insertId).toBe(
      "a_session",
    );
    const serialized = JSON.stringify(result.receipt);
    expect(serialized).not.toContain("raw-google-sub-should-never-appear");
    expect(serialized).not.toContain("sha256:");
    expect(result.receipt.denialReadback).toBeNull();
    expect(findFleetInviteLeaks(serialized, [INVITEE])).toEqual([]);
  });

  it("returns not_established when only invitation acceptance happened", async () => {
    const fx = makeReadbackFixtures();
    fx.events = fx.events.filter((e) => e.eventId !== "ev_ordinary_issued");
    const result = await runReadbackAction({
      target: target(),
      before: makeSnapshot(),
      api: makeReadbackApi(fx),
      deployment: makeDeploymentChecker(),
      readCloudRunLogs: async (q) =>
        q.serviceName === "drts-dev-api" ? fx.apiLogs : fx.fleetLogs,
      nowMs: now,
    });
    expect(result.exitCode).toBe(1);
    expect(result.receipt.established).toBe(false);
    expect(result.receipt.unmetReasons).toContain("ordinary_google_login_not_observed");
  });

  it("rejects GET /api/auth/session occurring at or after readbackStartedAt", async () => {
    const fx = makeReadbackFixtures();
    fx.apiLogs = fx.apiLogs.map((l) =>
      l.insertId === "a_session" ? { ...l, timestamp: "2026-12-26T16:15:00.500Z" } : l,
    );
    const result = await runReadbackAction({
      target: target(),
      before: makeSnapshot(),
      api: makeReadbackApi(fx),
      deployment: makeDeploymentChecker(),
      readCloudRunLogs: async (q) =>
        q.serviceName === "drts-dev-api" ? fx.apiLogs : fx.fleetLogs,
      nowMs: now,
    });
    expect(result.exitCode).toBe(1);
    expect(result.receipt.unmetReasons).toContain("post_login_session_readback_not_observed");
  });

  it("rejects mismatched subjectIdHash between accept and ordinary login", async () => {
    const fx = makeReadbackFixtures();
    fx.events = fx.events.map((e) =>
      e.eventId === "ev_ordinary_issued"
        ? { ...e, subjectIdHash: "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" }
        : e,
    );
    const result = await runReadbackAction({
      target: target(),
      before: makeSnapshot(),
      api: makeReadbackApi(fx),
      deployment: makeDeploymentChecker(),
      readCloudRunLogs: async (q) =>
        q.serviceName === "drts-dev-api" ? fx.apiLogs : fx.fleetLogs,
      nowMs: now,
    });
    expect(result.exitCode).toBe(1);
    expect(result.receipt.unmetReasons).toContain("ordinary_google_login_not_observed");
  });

  it("sanitizes Cloud Run request logs by dropping URL queries, headers, and wrong revisions", () => {
    const rows = [
      {
        insertId: "ok1",
        timestamp: "2026-12-26T16:10:00.000Z",
        resource: {
          type: "cloud_run_revision",
          labels: {
            project_id: SHARED_DEV_PROJECT,
            location: SHARED_DEV_REGION,
            service_name: "drts-dev-fleet-partner-portal-web",
            revision_name: FLEET_REV,
          },
        },
        httpRequest: {
          requestMethod: "GET",
          requestUrl: "https://host.example/api/auth/callback?code=secretcode&state=secretstate",
          status: 307,
          userAgent: "Mozilla/5.0",
          remoteIp: "1.2.3.4",
        },
      },
      {
        insertId: "wrong_rev",
        timestamp: "2026-12-26T16:10:00.000Z",
        resource: {
          type: "cloud_run_revision",
          labels: {
            project_id: SHARED_DEV_PROJECT,
            location: SHARED_DEV_REGION,
            service_name: "drts-dev-fleet-partner-portal-web",
            revision_name: "drts-dev-fleet-partner-portal-web-00049-old",
          },
        },
        httpRequest: {
          requestMethod: "GET",
          requestUrl: "https://host.example/api/auth/callback",
          status: 307,
        },
      },
    ];
    const sanitized = sanitizeCloudRunRequestLogs(
      rows,
      "drts-dev-fleet-partner-portal-web",
      FLEET_REV,
    );
    expect(sanitized).toEqual([
      {
        insertId: "ok1",
        timestamp: "2026-12-26T16:10:00.000Z",
        service: "drts-dev-fleet-partner-portal-web",
        revision: FLEET_REV,
        method: "GET",
        pathname: "/api/auth/callback",
        status: 307,
        hasTokenQuery: false,
      },
    ]);
    expect(JSON.stringify(sanitized)).not.toContain("secretcode");
    expect(JSON.stringify(sanitized)).not.toContain("secretstate");
  });

  function liveReadback(fx: ReturnType<typeof makeReadbackFixtures>) {
    let clock = now();
    const apiLogs = [...fx.apiLogs];
    let logSeq = 10;
    const replace = {
      nowMs: () => clock,
      describe: async (name: string) => {
        const service: LiveService =
          name === "drts-dev-api"
            ? "api"
            : name === "drts-dev-fleet-partner-portal-web"
              ? "fleet"
              : "admin";
        return makeServiceMetadata(service);
      },
      readCloudRunLogs: async (q: { serviceName: string }) =>
        q.serviceName === "drts-dev-api" ? apiLogs : fx.fleetLogs,
      api: {
        nowMs: () => clock,
        fetch: (async (url: URL) => {
          clock += 100;
          if (url.pathname === "/control-plane-proxy/auth/token") {
            return Response.json(
              { token: "admin-tok", session_id: "sid-admin" },
              { status: 201, headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname === "/api/auth/session") {
            apiLogs.push(
              makeLog({
                insertId: `admin_sess_${++logSeq}`,
                timestamp: new Date(clock).toISOString(),
                method: "GET",
                pathname: "/api/auth/session",
                status: 200,
              }),
            );
            return Response.json(
              {
                data: {
                  active: true,
                  identity: {
                    principal_id: "admin-p",
                    realm: "platform",
                    actor_type: "platform_admin",
                    session_id: "sid-admin",
                  },
                },
              },
              { headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname === "/api/auth/logout") {
            return Response.json({ data: { revoked: true } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          if (url.pathname.includes("/invitations")) {
            return Response.json({ data: { items: [fx.invitation] } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          if (url.pathname.includes("/human-roles")) {
            return Response.json({ data: { items: [fx.role] } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          if (url.pathname.includes("/security-events")) {
            const type = url.searchParams.get("eventType");
            const items = type ? fx.events.filter((e) => e.eventType === type) : fx.events;
            return Response.json({ data: { items } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          return Response.json({ data: fx.sessions }, { headers: { "x-drts-candidate-sha": SHA } });
        }) as typeof fetch,
      },
    };
    return { replace, advance: () => { clock += 60_000; } };
  }

  it("prints only the two safe timelines and writes the same redacted evidence for pending invites", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "runtime-before.json"), JSON.stringify(makeSnapshot()));
    const fx = makeReadbackFixtures();
    fx.invitation = makeInvitation();
    fx.role = makeRole();
    const refusal = {
      ...makeDenial({ reasonCode: null }),
      reason_code: "FLEET_STAFF_INVITATION_INVALID",
      eventId: "sensitive-event-id",
      tokenIdHash: INVITE_TOKEN_HASH,
      sourceIpPrefix: "192.0.2.0/24",
      afterSummary: { sub: "raw-google-sub", email: OTHER_EMAIL, name: "Private Name" },
    };
    fx.events = [
      refusal,
      issuance("tenant"),
      makeDenial({
        eventType: "partner_oidc_session.denied",
        occurredAt: "2026-12-26T16:10:00.000Z",
        reasonCode: "SECRET_VALUE_SHAPED_LIKE_A_CODE",
      }),
    ];
    const fleet = "drts-dev-fleet-partner-portal-web";
    const fleetRows = [
      {
        insertId: "sensitive-log-id",
        timestamp: "2026-12-26T16:04:31.000Z",
        resource: {
          type: "cloud_run_revision",
          labels: { service_name: fleet, revision_name: FLEET_REV },
        },
        httpRequest: {
          requestMethod: "GET",
          requestUrl: "https://host.example/api/auth/login?token=invite-secret&other=extra-secret",
          status: 307,
          remoteIp: "192.0.2.1",
        },
      },
    ];
    fx.fleetLogs.push(...sanitizeCloudRunRequestLogs(fleetRows, fleet, FLEET_REV));
    fx.apiLogs = [
      makeLog({
        pathname: "/api/auth/partner/invitation-login",
        timestamp: "2026-12-26T16:04:31.100Z",
      }),
      makeLog({ timestamp: "2026-12-26T16:05:00.000Z", status: 403 }),
      ...fx.apiLogs.filter((log) => log.insertId === "a_login"),
      makeLog({ status: 403 }),
      makeLog({ revision: "other", status: 401 }),
      makeLog({ timestamp: "2026-12-26T16:15:01.000Z", status: 401 }),
      makeLog({ timestamp: "2026-12-26T15:59:59.000Z", status: 401 }),
      makeLog({ pathname: "/api/auth/partner/callback-session?code=secret-code", status: 401 }),
      makeLog({ pathname: "/api/auth/partner/login/secret-path", status: 401 }),
    ];
    const env = makeBaseEnv({ FLEET_GOOGLE_INVITE_ACTION: "readback" });
    const lines: string[] = [];
    const options = {
      evidenceDir: dir,
      replace: liveReadback(fx).replace,
      print: (line: string) => lines.push(line),
    };
    expect(await runFleetGoogleInviteLiveCommand("readback", env, options)).toBe(1);
    expect(await runFleetGoogleInviteLiveCommand("scan", env, options)).toBe(0);
    const text = readFileSync(path.join(dir, "receipt.json"), "utf8");
    const { denialReadback, outcome } = JSON.parse(text);
    expect(outcome).toBe("not_established");
    expect(denialReadback.status).toBe("ok");
    expect(denialReadback.events).toMatchObject([
      {
        account: "A",
        login: "invitation",
        reasonCode: "FLEET_STAFF_INVITATION_INVALID",
        priorLogin: { tenant: "yes", agency: "unknown" },
      },
      { account: "A", login: "ordinary", reasonCode: "unknown" },
    ]);
    expect(denialReadback.requests).toMatchObject([
      { method: "GET", pathname: "/api/auth/login", status: 307, login: "invitation" },
      {
        method: "POST",
        pathname: "/api/auth/partner/invitation-login",
        status: 201,
        login: "invitation",
      },
      { method: "POST", pathname: "/api/auth/partner/callback-session", status: 403 },
      { method: "GET", pathname: "/api/auth/callback", status: 307 },
      { method: "GET", pathname: "/api/auth/login", status: 307, login: "ordinary" },
      { method: "GET", pathname: "/api/auth/partner/login", status: 200, login: "ordinary" },
      { method: "GET", pathname: "/api/auth/callback", status: 307 },
      { method: "POST", pathname: "/api/auth/partner/callback-session", status: 403 },
    ]);
    for (const event of denialReadback.events) {
      expect(lines).toContain(`fleet_denial=${JSON.stringify(event)}`);
    }
    for (const request of denialReadback.requests) {
      expect(lines).toContain(`fleet_auth_request=${JSON.stringify(request)}`);
    }
    const output = [text, ...lines].join("\n");
    for (const forbidden of [
      INVITEE,
      OTHER_EMAIL,
      "Private Name",
      "192.0.2.",
      "invite-secret",
      "secret-code",
      "extra-secret",
      "?",
      "secret-path",
      "raw-google-sub",
      "sha256:",
      SUB_HASH,
      "sensitive-log-id",
      "sensitive-event-id",
      "SECRET_VALUE_SHAPED_LIKE_A_CODE",
    ])
      expect(output).not.toContain(forbidden);
  });

  it("P1: remains not_established across repeated readback runs when user never opened the Fleet portal", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "runtime-before.json"), JSON.stringify(makeSnapshot()));
    const fx = makeReadbackFixtures();
    fx.fleetLogs = fx.fleetLogs.filter((l) => l.insertId !== "f_home");
    fx.apiLogs = fx.apiLogs.filter((l) => l.insertId !== "a_session");
    const { replace, advance } = liveReadback(fx);
    const env = makeBaseEnv({ FLEET_GOOGLE_INVITE_ACTION: "readback" });
    expect(await runFleetGoogleInviteLiveCommand("readback", env, { evidenceDir: dir, replace, print: () => {} })).toBe(1);
    const first = JSON.parse(readFileSync(path.join(dir, "receipt.json"), "utf8"));
    expect(first.established).toBe(false);
    expect(first.unmetReasons).toContain("post_login_session_readback_not_observed");

    advance();
    expect(await runFleetGoogleInviteLiveCommand("readback", env, { evidenceDir: dir, replace, print: () => {} })).toBe(1);
    const second = JSON.parse(readFileSync(path.join(dir, "receipt.json"), "utf8"));
    expect(second.established).toBe(false);
    expect(second.unmetReasons).toContain("post_login_session_readback_not_observed");
  });

  it("P1b: rejects standalone API /api/auth/session 200 without corroborating Fleet request", async () => {
    const fx = makeReadbackFixtures();
    fx.fleetLogs = fx.fleetLogs.filter((l) => l.insertId !== "f_home");
    fx.apiLogs = fx.apiLogs.map((l) =>
      l.insertId === "a_session" ? { ...l, timestamp: "2026-12-26T16:14:00.000Z" } : l,
    );
    const result = await runReadbackAction({
      target: target(),
      before: makeSnapshot(),
      api: makeReadbackApi(fx),
      deployment: makeDeploymentChecker(),
      readCloudRunLogs: async (q) =>
        q.serviceName === "drts-dev-api" ? fx.apiLogs : fx.fleetLogs,
      nowMs: now,
    });
    expect(result.exitCode).toBe(1);
    expect(result.receipt.established).toBe(false);
    expect(result.receipt.sameRevisionPostLoginSessionReadback.fleetCorroboration).toBeNull();
    expect(result.receipt.unmetReasons).toContain("post_login_session_readback_not_observed");
  });

  it("requires API /api/auth/session 200 to fall within the Fleet request time span", async () => {
    const fx = makeReadbackFixtures();
    fx.fleetLogs = fx.fleetLogs.map((l) =>
      l.insertId === "f_home" ? { ...l, latencyMs: 300 } : l,
    );
    fx.apiLogs = fx.apiLogs.map((l) =>
      l.insertId === "a_session" ? { ...l, timestamp: "2026-12-26T16:10:03.000Z" } : l,
    );
    const outsideWithLatency = await runReadbackAction({
      target: target(),
      before: makeSnapshot(),
      api: makeReadbackApi(fx),
      deployment: makeDeploymentChecker(),
      readCloudRunLogs: async (q) =>
        q.serviceName === "drts-dev-api" ? fx.apiLogs : fx.fleetLogs,
      nowMs: now,
    });
    expect(outsideWithLatency.exitCode).toBe(1);
    expect(outsideWithLatency.receipt.unmetReasons).toContain(
      "post_login_session_readback_not_observed",
    );

    const fxNoLatency = makeReadbackFixtures();
    fxNoLatency.apiLogs = fxNoLatency.apiLogs.map((l) =>
      l.insertId === "a_session" ? { ...l, timestamp: "2026-12-26T16:10:15.000Z" } : l,
    );
    const outsideDefault = await runReadbackAction({
      target: target(),
      before: makeSnapshot(),
      api: makeReadbackApi(fxNoLatency),
      deployment: makeDeploymentChecker(),
      readCloudRunLogs: async (q) =>
        q.serviceName === "drts-dev-api" ? fxNoLatency.apiLogs : fxNoLatency.fleetLogs,
      nowMs: now,
    });
    expect(outsideDefault.exitCode).toBe(1);
    expect(outsideDefault.receipt.unmetReasons).toContain(
      "post_login_session_readback_not_observed",
    );

    const fxFleetSession = makeReadbackFixtures();
    fxFleetSession.fleetLogs = fxFleetSession.fleetLogs.map((l) =>
      l.insertId === "f_home"
        ? { ...l, pathname: "/api/auth/session", latencyMs: 400 }
        : l,
    );
    const insideFleetSession = await runReadbackAction({
      target: target(),
      before: makeSnapshot(),
      api: makeReadbackApi(fxFleetSession),
      deployment: makeDeploymentChecker(),
      readCloudRunLogs: async (q) =>
        q.serviceName === "drts-dev-api" ? fxFleetSession.apiLogs : fxFleetSession.fleetLogs,
      nowMs: now,
    });
    expect(insideFleetSession.exitCode).toBe(0);
    expect(insideFleetSession.receipt.established).toBe(true);
  });

  it("restricts Cloud Run log queries to needed paths and fails closed at the 1000-entry limit", async () => {
    const fleetFilter = buildCloudRunLogFilter({
      serviceName: "drts-dev-fleet-partner-portal-web",
      revision: FLEET_REV,
      startIso: "2026-12-26T16:00:00.000Z",
      endIso: "2026-12-26T16:15:00.000Z",
    });
    expect(fleetFilter).toContain('resource.labels.service_name="drts-dev-fleet-partner-portal-web"');
    expect(fleetFilter).toContain("(/|/api/auth/(login|callback|session))");

    const apiFilter = buildCloudRunLogFilter({
      serviceName: "drts-dev-api",
      revision: API_REV,
      startIso: "2026-12-26T16:00:00.000Z",
      endIso: "2026-12-26T16:15:00.000Z",
    });
    expect(apiFilter).toContain('resource.labels.service_name="drts-dev-api"');
    expect(apiFilter).toContain("/api/auth/(partner/login|partner/invitation-login|partner/callback-session|session)");

    const rawFull = Array.from({ length: CLOUD_RUN_LOG_LIMIT }, (_, i) => ({
      insertId: `log_${i}`,
      timestamp: "2026-12-26T16:10:00.000Z",
      resource: {
        type: "cloud_run_revision",
        labels: { service_name: "drts-dev-api", revision_name: API_REV },
      },
      httpRequest: {
        requestMethod: "GET",
        requestUrl: "https://host.example/api/auth/session",
        status: 200,
      },
    }));
    expect(() =>
      sanitizeCloudRunRequestLogs(rawFull, "drts-dev-api", API_REV),
    ).toThrowError(expect.objectContaining({ code: "cloud_run_logs_truncated" }));

    const fx = makeReadbackFixtures();
    const sanitizedFull = Array.from({ length: CLOUD_RUN_LOG_LIMIT }, (_, i) =>
      makeLog({ insertId: `s_${i}` }),
    );
    await expect(
      runReadbackAction({
        target: target(),
        before: makeSnapshot(),
        api: makeReadbackApi(fx),
        deployment: makeDeploymentChecker(),
        readCloudRunLogs: async (q) =>
          q.serviceName === "drts-dev-api" ? sanitizedFull : fx.fleetLogs,
        nowMs: now,
      }),
    ).rejects.toMatchObject({ code: "cloud_run_logs_truncated" });
  });
});

// ---------------------------------------------------------------------------
// 4. Deactivate action
// ---------------------------------------------------------------------------

describe("runDeactivateAction", () => {
  const target = (extra: Partial<LiveEnv> = {}) =>
    validateTargetEnv(
      makeBaseEnv({
        FLEET_GOOGLE_INVITE_ACTION: "deactivate",
        FLEET_GOOGLE_INVITE_MEMBERSHIP_ID: MEMBERSHIP_ID,
        ...extra,
      }),
    );
  const now = () => Date.parse("2026-12-26T16:30:00.000Z");

  it("revokes pending invitations, deactivates member, and confirms readback", async () => {
    let memberStatus = "active";
    let revokedAt: string | null = null;
    let sessionStatus = "active";
    const { api, requests } = makeFakeApi(async (req) => {
      if (req.method === "GET" && req.path.includes("/invitations")) {
        return {
          status: 200,
          candidateSha: SHA,
          body: { data: { items: [makeInvitation({ revokedAt })] } },
        };
      }
      if (req.method === "GET" && req.path.includes("/human-roles")) {
        return {
          status: 200,
          candidateSha: SHA,
          body: { data: { items: [makeRole({ status: memberStatus })] } },
        };
      }
      if (req.method === "GET" && req.path.includes("/identity/sessions")) {
        return {
          status: 200,
          candidateSha: SHA,
          body: { data: [makeSession({ status: sessionStatus })] },
        };
      }
      if (req.method === "POST" && req.path === "/api/identity/step-up-proofs") {
        return { status: 201, candidateSha: SHA, body: { data: { step_up_reference: "stepup_deact0001" } } };
      }
      if (req.method === "POST" && req.path.includes("/revoke")) {
        revokedAt = "2026-12-26T16:30:01.000Z";
        return { status: 201, candidateSha: SHA, body: { data: makeInvitation({ revokedAt }) } };
      }
      if (req.method === "POST" && req.path.includes("/deactivate")) {
        memberStatus = "disabled";
        sessionStatus = "revoked";
        return { status: 201, candidateSha: SHA, body: { data: { status: "disabled" } } };
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const result = await runDeactivateAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      forbiddenSecrets: [INVITEE],
      nowMs: now,
    });
    expect(result.exitCode).toBe(0);
    expect(result.receipt).toMatchObject({
      outcome: "deactivated",
      alreadyDisabled: false,
      verifiedDisabled: true,
      membershipId: MEMBERSHIP_ID,
      revokedInvitationIds: [INVITATION_ID],
      remainingPendingInvitations: 0,
      remainingActiveSessions: 0,
    });
    expect(requests.some((r) => r.path.includes("/revoke"))).toBe(true);
    expect(requests.some((r) => r.path.includes("/deactivate"))).toBe(true);
  });

  it("is idempotent on re-run when already disabled with no pending invites or active sessions", async () => {
    const { api, requests } = makeFakeApi(async (req) => {
      if (req.path.includes("/invitations")) {
        return {
          status: 200,
          candidateSha: SHA,
          body: { data: { items: [makeInvitation({ revokedAt: "2026-12-26T16:20:00.000Z" })] } },
        };
      }
      if (req.path.includes("/human-roles")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [makeRole({ status: "disabled" })] } } };
      }
      return { status: 200, candidateSha: SHA, body: { data: [makeSession({ status: "revoked" })] } };
    });
    const result = await runDeactivateAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      forbiddenSecrets: [INVITEE],
      nowMs: now,
    });
    expect(result.exitCode).toBe(0);
    expect(result.receipt.outcome).toBe("already_disabled");
    expect(result.receipt.alreadyDisabled).toBe(true);
    expect(requests.some((r) => r.method === "POST")).toBe(false);
  });

  it("refuses membershipId owned by another member without mutating anything", async () => {
    const { api, requests } = makeFakeApi(async (req) => {
      if (req.path.includes("/invitations")) {
        return {
          status: 200,
          candidateSha: SHA,
          body: { data: { items: [makeInvitation({ email: OTHER_EMAIL, membershipId: "membership_other" })] } },
        };
      }
      return { status: 200, candidateSha: SHA, body: { data: { items: [] } } };
    });
    await expect(
      runDeactivateAction({
        target: target({ FLEET_GOOGLE_INVITE_MEMBERSHIP_ID: "membership_other" }),
        before: makeSnapshot(),
        api,
        deployment: makeDeploymentChecker(),
        forbiddenSecrets: [INVITEE],
        nowMs: now,
      }),
    ).rejects.toMatchObject({ code: "membership_id_not_owned_by_invitee" });
    expect(requests.some((r) => r.method === "POST")).toBe(false);
  });

  it("fails if post-deactivate readback still shows an active session", async () => {
    const { api } = makeFakeApi(async (req) => {
      if (req.method === "GET" && req.path.includes("/invitations")) {
        return {
          status: 200,
          candidateSha: SHA,
          body: { data: { items: [makeInvitation({ acceptedAt: "2026-12-26T16:05:00.000Z" })] } },
        };
      }
      if (req.method === "GET" && req.path.includes("/human-roles")) {
        return { status: 200, candidateSha: SHA, body: { data: { items: [makeRole({ status: "disabled" })] } } };
      }
      if (req.method === "GET" && req.path.includes("/identity/sessions")) {
        return { status: 200, candidateSha: SHA, body: { data: [makeSession({ status: "active" })] } };
      }
      if (req.path === "/api/identity/step-up-proofs") {
        return { status: 201, candidateSha: SHA, body: { data: { step_up_reference: "stepup_sess0001" } } };
      }
      return { status: 201, candidateSha: SHA, body: { data: { status: "disabled" } } };
    });
    const result = await runDeactivateAction({
      target: target(),
      before: makeSnapshot(),
      api,
      deployment: makeDeploymentChecker(),
      forbiddenSecrets: [INVITEE],
      nowMs: now,
    });
    expect(result.exitCode).toBe(1);
    expect(result.receipt.outcome).toBe("verification_failed");
    expect(result.receipt.remainingActiveSessions).toBe(1);
  });

  it("P4: refuses deactivate without membership_id before any write and leaves existing active member untouched", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "runtime-before.json"), JSON.stringify(makeSnapshot()));
    let memberStatus = "active";
    const posts: string[] = [];
    const replace = {
      ...makeAllowlistGcloud(),
      describe: async (name: string) => {
        const service: LiveService =
          name === "drts-dev-api"
            ? "api"
            : name === "drts-dev-fleet-partner-portal-web"
              ? "fleet"
              : "admin";
        return makeServiceMetadata(service);
      },
      api: {
        nowMs: now,
        fetch: (async (url: URL, init?: RequestInit) => {
          if (init?.method === "POST" && !/step-up|logout|auth\/token/.test(url.pathname)) {
            posts.push(url.pathname);
          }
          if (url.pathname === "/control-plane-proxy/auth/token") {
            return Response.json(
              { token: "admin-tok", session_id: "sid-admin" },
              { status: 201, headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname === "/api/auth/session") {
            return Response.json(
              {
                data: {
                  active: true,
                  identity: {
                    principal_id: "admin-p",
                    realm: "platform",
                    actor_type: "platform_admin",
                    session_id: "sid-admin",
                  },
                },
              },
              { headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname === "/api/auth/logout") {
            return Response.json({ data: { revoked: true } }, { headers: { "x-drts-candidate-sha": SHA } });
          }
          if (url.pathname.endsWith("/invitations")) {
            return Response.json(
              { data: { items: [makeInvitation({ acceptedAt: "2026-11-01T11:00:00.000Z" })] } },
              { headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname.endsWith("/human-roles")) {
            return Response.json(
              { data: { items: [makeRole({ status: memberStatus })] } },
              { headers: { "x-drts-candidate-sha": SHA } },
            );
          }
          if (url.pathname.endsWith("/deactivate")) {
            memberStatus = "disabled";
            return Response.json({ data: { status: "disabled" } }, { status: 201, headers: { "x-drts-candidate-sha": SHA } });
          }
          return Response.json({ data: { items: [] } }, { headers: { "x-drts-candidate-sha": SHA } });
        }) as typeof fetch,
      },
    };
    const sendCode = await runFleetGoogleInviteLiveCommand(
      "send",
      makeBaseEnv({ FLEET_GOOGLE_INVITE_ACTION: "send" }),
      { evidenceDir: dir, replace, print: () => {} },
    );
    expect(sendCode).toBe(1);
    const deactivateOut: string[] = [];
    const deactCode = await runFleetGoogleInviteLiveCommand(
      "deactivate",
      makeBaseEnv({ FLEET_GOOGLE_INVITE_ACTION: "deactivate" }),
      { evidenceDir: dir, replace, print: (line) => deactivateOut.push(line) },
    );
    expect(deactCode).toBe(1);
    expect(deactivateOut.join("\n")).toContain("FLEET_GOOGLE_INVITE_MEMBERSHIP_ID is required");
    expect(posts).toEqual([]);
    expect(memberStatus).toBe("active");
  });
});

// ---------------------------------------------------------------------------
// 5. Leak scan & negative tests
// ---------------------------------------------------------------------------

describe("leak scan", () => {
  it.each<[string, string, string[]]>([
    ["email address", INVITEE, [INVITEE]],
    ["url-encoded email", encodeURIComponent(INVITEE), [INVITEE]],
    ["secret literal", "custom-secret-value-1234", ["custom-secret-value-1234"]],
    ["jwt", "eyJhbGciOiJIUzI1NiJ9.payload.sig", []],
    ["opaque token fi_", "fi_abcdefghijklmnop", []],
    ["opaque token stepup_", "stepup_0123456789abcdef", []],
    ["invite link", "https://portal.example/invite?token=abc", []],
    ["oauth code query", "https://portal.example/callback?code=abc123", []],
    ["oauth state query", "https://portal.example/callback?a=1&state=xyz", []],
    ["drts_session cookie", "drts_session=secretvalue", []],
    ["drts_csrf cookie", "drts_csrf=csrfvalue", []],
    ["drts_oidc_state cookie", "drts_oidc_state=stateval", []],
    ["Set-Cookie header", "Set-Cookie: foo=bar", []],
    ["Cookie header", "Cookie: foo=bar", []],
    ["Bearer header", "Bearer some-token", []],
    ["Google access token", "ya29.a0AfH6SMBx12345", []],
    ["recovery code", "ABCD-2345", []],
    ["multi-segment recovery code", "2345-6789-ABCD", []],
    ["recovery code alongside UUID", "00000000-2345-4678-89ab-000000000000 ABCD-2345", []],
  ])("detects %s", (_label, text, secrets) => {
    expect(findFleetInviteLeaks(text, secrets).length).toBeGreaterThan(0);
  });

  it("does not trigger recovery_code false positives on standard or prefixed UUIDs", () => {
    expect(
      findFleetInviteLeaks(
        JSON.stringify([
          "00000000-2345-4678-89ab-000000000000",
          "membership_00000000-2345-4678-89ab-000000000000",
          "principal_11111111-2345-4678-9abc-111111111111",
          "invitation_22222222-3456-4789-abcd-222222222222",
        ]),
        [],
      ),
    ).toEqual([]);

    let hits = 0;
    for (let i = 0; i < 5_000; i += 1) {
      const sample = JSON.stringify(Array.from({ length: 5 }, () => randomUUID()));
      if (findFleetInviteLeaks(sample, []).length > 0) hits += 1;
    }
    expect(hits).toBe(0);
  });

  it("fails scan command without printing leaked values", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "receipt.json"), JSON.stringify({ leak: INVITEE, cookie: "drts_session=xyz" }));
    const printed: string[] = [];
    const code = await runFleetGoogleInviteLiveCommand("scan", makeBaseEnv(), {
      evidenceDir: dir,
      print: (line) => printed.push(line),
    });
    expect(code).toBe(1);
    const joined = printed.join("\n");
    expect(joined).toContain("receipt.json: contains");
    expect(joined).not.toContain(INVITEE);
    expect(joined).not.toContain("xyz");
  });

  it("refuses to write receipt containing a secret literal", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "runtime-before.json"), JSON.stringify(makeSnapshot()));
    const printed: string[] = [];
    let inviteCalls = 0;
    const leakyId = `inv_${INVITEE}`;
    const code = await runFleetGoogleInviteLiveCommand(
      "send",
      makeBaseEnv({ FLEET_GOOGLE_INVITEE_EMAIL: INVITEE }),
      {
        evidenceDir: dir,
        print: (line) => printed.push(line),
        replace: {
          ...makeAllowlistGcloud(),
          describe: async (name) => {
            const service: LiveService =
              name === "drts-dev-api"
                ? "api"
                : name === "drts-dev-fleet-partner-portal-web"
                  ? "fleet"
                  : "admin";
            return makeServiceMetadata(service);
          },
          api: {
            nowMs: () => Date.parse("2026-12-26T16:00:00.000Z"),
            fetch: (async (url: URL, init?: RequestInit) => {
              if (url.pathname === "/control-plane-proxy/auth/token") {
                return Response.json(
                  { token: "admin-tok", session_id: "sid-admin" },
                  { status: 201, headers: { "x-drts-candidate-sha": SHA } },
                );
              }
              if (url.pathname === "/api/auth/session") {
                return Response.json(
                  {
                    data: {
                      active: true,
                      identity: {
                        principal_id: "admin-p",
                        realm: "platform",
                        actor_type: "platform_admin",
                        session_id: "sid-admin",
                      },
                    },
                  },
                  { headers: { "x-drts-candidate-sha": SHA } },
                );
              }
              if (url.pathname === "/api/auth/logout") {
                return Response.json(
                  { data: { revoked: true } },
                  { headers: { "x-drts-candidate-sha": SHA } },
                );
              }
              if (url.pathname === "/api/identity/step-up-proofs") {
                return Response.json(
                  { data: { step_up_reference: "stepup_leaktest0001" } },
                  { status: 201, headers: { "x-drts-candidate-sha": SHA } },
                );
              }
              if (url.pathname.includes("/invitations") && init?.method === "POST") {
                inviteCalls += 1;
                return Response.json(
                  {
                    data: {
                      invitation: makeInvitation({ invitationId: leakyId }),
                      member: { membership_id: MEMBERSHIP_ID, principal_id: PRINCIPAL_ID },
                      delivery_outcome: "sent",
                    },
                  },
                  { status: 201, headers: { "x-drts-candidate-sha": SHA } },
                );
              }
              if (url.pathname.includes("/invitations")) {
                return Response.json(
                  { data: { items: inviteCalls > 0 ? [makeInvitation({ invitationId: leakyId })] : [] } },
                  { headers: { "x-drts-candidate-sha": SHA } },
                );
              }
              return Response.json(
                { data: { items: [] } },
                { headers: { "x-drts-candidate-sha": SHA } },
              );
            }) as typeof fetch,
          },
        },
      },
    );
    expect(code).toBe(1);
    const output = printed.join("\n");
    expect(output).toContain("Refused to write receipt containing sensitive data");
    expect(output).not.toContain(INVITEE);
    expect(existsSync(path.join(dir, "receipt.json"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. Workflow contract tests
// ---------------------------------------------------------------------------

describe("shared-dev-password-journey workflow contract", () => {
  type Step = {
    name?: string;
    id?: string;
    if?: string;
    run?: string;
    uses?: string;
    env?: Record<string, string>;
  };
  let workflow: {
    on: {
      workflow_dispatch: {
        inputs: Record<string, { default?: unknown; required?: boolean; options?: string[] }>;
      };
    };
    jobs: {
      journey: {
        env: Record<string, string>;
        steps: Step[];
      };
    };
  };
  let steps: Step[] = [];

  beforeAll(() => {
    const require = createRequire(import.meta.url);
    const { load } = createRequire(require.resolve("eslint/package.json"))(
      "js-yaml",
    ) as { load: (source: string) => unknown };
    const text = readFileSync(
      path.join(root, ".github/workflows/shared-dev-password-journey.yml"),
      "utf8",
    );
    workflow = load(text) as typeof workflow;
    steps = workflow.jobs.journey.steps;
  });

  it("defaults fleet_google_invite_action to none and exposes no email input", () => {
    const inputs = workflow.on.workflow_dispatch.inputs;
    expect(inputs.fleet_google_invite_action?.default).toBe("none");
    expect(inputs.fleet_google_invite_action?.required).toBe(false);
    expect(inputs.fleet_google_invite_action?.options).toEqual([
      "none",
      "send",
      "readback",
      "deactivate",
    ]);
    for (const key of Object.keys(inputs)) {
      expect(key.toLowerCase()).not.toContain("email");
    }
  });

  it("keeps FLEET_GOOGLE_INVITEE_EMAIL out of job env and run scripts", () => {
    expect(JSON.stringify(workflow.jobs.journey.env)).not.toContain("secrets.");
    expect(JSON.stringify(workflow.jobs.journey.env)).not.toContain("FLEET_GOOGLE_INVITEE_EMAIL");
    for (const step of steps) {
      expect(step.run ?? "").not.toContain("${{");
      if (step.env && "FLEET_GOOGLE_INVITEE_EMAIL" in step.env) {
        expect(step.env.FLEET_GOOGLE_INVITEE_EMAIL).toBe(
          "${{ secrets.FLEET_GOOGLE_INVITEE_EMAIL }}",
        );
      }
    }
  });

  it("validates fleet-demo-001 restriction and optional inputs in step 0", () => {
    const baseEnv = {
      GITHUB_SHA: SHA,
      EXPECTED_DEFINITION_SHA: SHA,
      EXPECTED_RUNTIME_SHA: OTHER_SHA,
      DEV_GCP_PROJECT_ID: SHARED_DEV_PROJECT,
      DEV_GCP_REGION: SHARED_DEV_REGION,
      PWD_JOURNEY_TENANT_ALIAS: "pwd-tenant",
      PWD_JOURNEY_AGENCY_ALIAS: "pwd-agency",
      PWD_JOURNEY_FLEET_ALIAS: "pwd-fleet",
      PWD_JOURNEY_AGENCY_ID: "agency_1",
      PWD_JOURNEY_FLEET_PARTNER_ID: "fleet-demo-001",
      PWD_JOURNEY_FLEET_ENTRY_SLUG: "fleet-demo-001",
    };
    const runStep0 = (extra: Record<string, string>) =>
      spawnSync("bash", ["-c", steps[0]!.run!], {
        encoding: "utf8",
        timeout: 10_000,
        env: { ...baseEnv, ...extra },
      });
    expect(runStep0({ FLEET_GOOGLE_INVITE_ACTION: "send" }).status).toBe(0);
    expect(
      runStep0({
        FLEET_GOOGLE_INVITE_ACTION: "readback",
        FLEET_GOOGLE_INVITE_SINCE: "2026-12-26T16:00:00Z",
        FLEET_GOOGLE_INVITE_MEMBERSHIP_ID: "membership_1",
      }).status,
    ).toBe(0);
    expect(runStep0({ FLEET_GOOGLE_INVITE_ACTION: "invalid" }).status).not.toBe(0);
    expect(
      runStep0({
        FLEET_GOOGLE_INVITE_ACTION: "send",
        PWD_JOURNEY_FLEET_ENTRY_SLUG: "other-fleet",
      }).status,
    ).not.toBe(0);
    expect(
      runStep0({
        FLEET_GOOGLE_INVITE_ACTION: "send",
        PWD_JOURNEY_FLEET_PARTNER_ID: "other-fleet",
      }).status,
    ).not.toBe(0);
    expect(
      runStep0({
        FLEET_GOOGLE_INVITE_ACTION: "readback",
        FLEET_GOOGLE_INVITE_SINCE: "not-a-timestamp",
      }).status,
    ).not.toBe(0);
    expect(
      runStep0({
        FLEET_GOOGLE_INVITE_ACTION: "deactivate",
        FLEET_GOOGLE_INVITE_MEMBERSHIP_ID: "bad/id",
      }).status,
    ).not.toBe(0);
    expect(
      runStep0({
        FLEET_GOOGLE_INVITE_ACTION: "deactivate",
      }).status,
    ).not.toBe(0);
    expect(
      runStep0({
        FLEET_GOOGLE_INVITE_ACTION: "deactivate",
        FLEET_GOOGLE_INVITE_MEMBERSHIP_ID: "membership_1",
      }).status,
    ).toBe(0);
  });

  it("masks original and lowercased invitee email and prints nothing else", () => {
    const maskStep = steps.find((s) => s.name === "Mask the fleet Google invitee email");
    expect(maskStep).toBeDefined();
    const run = spawnSync("bash", ["-c", maskStep!.run!], {
      encoding: "utf8",
      timeout: 10_000,
      env: { FLEET_GOOGLE_INVITEE_EMAIL: `  ${INVITEE.toUpperCase()}  ` },
    });
    expect(run.status).toBe(0);
    const lines = run.stdout.trim().split("\n");
    expect(lines).toEqual([
      `::add-mask::${INVITEE.toUpperCase()}`,
      `::add-mask::${INVITEE}`,
    ]);
  });

  it("gates upload-artifact strictly on leak_scan success", () => {
    const upload = steps.find((s) => s.uses === "actions/upload-artifact@v4");
    expect(upload?.if).toBe("always() && steps.leak_scan.outcome == 'success'");
  });
});
