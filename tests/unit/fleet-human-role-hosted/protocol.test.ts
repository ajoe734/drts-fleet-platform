import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  call,
  deactivateMember,
  getSession,
  getSessionExpectRejected,
  mintAdminSession,
  passwordLogin,
  passwordLoginExpectDenied,
  verifyInvitationNotPendingReadback,
  verifyMembershipDisabledReadback,
  type Config,
} from "../../e2e/fleet-human-role-hosted/fleet-human-roles";
import {
  assertDeactivatedMemberResponse,
  assertDisabledPasswordLoginResponse,
  assertInvitationNotPendingInList,
  assertMembershipDisabledInHumanRoles,
  assertNoLeakedSecretsInEvidence,
  assertRevokedInvitationResponse,
  assertRevokedSessionResponse,
  buildFindingsReceipt,
  cleanupAllSucceeded,
  combineRunFailures,
  createScopedStaffCleanupHandle,
  describeCleanupFailures,
  DISABLED_PASSWORD_LOGIN_EXPECTED_CODE,
  DISABLED_PASSWORD_LOGIN_EXPECTED_STATUS,
  formatSafeErrorCode,
  isAcceptedPostMutationStatus,
  isDriverAffiliationCurrentlyActive,
  maskLines,
  normalizeApiResponse,
  parseAdminTokenAck,
  parseInviteIssuedIds,
  parseInviteIssuedResponse,
  parseSessionResponse,
  requireCandidateShaHeader,
  requireMatchingInvitationExpiry,
  resolveSecondFleetFixtureRefs,
  resolveSiblingScriptPath,
  REVOKED_SESSION_EXPECTED_CODE,
  REVOKED_SESSION_EXPECTED_STATUS,
  runBoundedCleanup,
  sanitizeDiagnosticText,
  syntheticEntrySlug,
  syntheticRunId,
  syntheticStaffPassword,
  type CleanupTask,
} from "../../e2e/fleet-human-role-hosted/protocol";

describe("syntheticRunId / syntheticEntrySlug", () => {
  it("embeds the short candidate SHA and stays unique across calls", () => {
    const sha = "a".repeat(40);
    const first = syntheticRunId(sha);
    const second = syntheticRunId(sha);
    expect(first).toContain(sha.slice(0, 12));
    expect(first).not.toEqual(second);
  });

  it("builds a stable entry slug from a run id and label", () => {
    expect(syntheticEntrySlug("fhrh-abc-123", "admin")).toBe("fhrh-abc-123-admin");
  });
});

describe("syntheticStaffPassword", () => {
  it("meets the single-factor minimum: long, mixed case, digit and symbol", () => {
    for (let i = 0; i < 20; i += 1) {
      const password = syntheticStaffPassword();
      expect(password.length).toBeGreaterThanOrEqual(16);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[0-9]/);
      expect(password).toMatch(/[!@#$%^&*\-_=+]/);
    }
  });

  it("never repeats the same password twice in a row", () => {
    expect(syntheticStaffPassword()).not.toEqual(syntheticStaffPassword());
  });
});

describe("maskLines", () => {
  it("emits one ::add-mask:: line per unique non-empty secret", () => {
    expect(maskLines(["a", "a", "", "  ", "b"])).toEqual([
      "::add-mask::a",
      "::add-mask::b",
    ]);
  });

  it("escapes a literal percent so Actions does not treat it as an escape", () => {
    expect(maskLines(["50%off"])).toEqual(["::add-mask::50%25off"]);
  });
});

describe("assertNoLeakedSecretsInEvidence", () => {
  it("passes for evidence containing only ids and status codes", () => {
    expect(() =>
      assertNoLeakedSecretsInEvidence(
        { findings: { invited: "3/3" }, httpCalls: [{ status: 200 }] },
        ["super-secret-token"],
      ),
    ).not.toThrow();
  });

  it("throws when a masked secret value is present verbatim", () => {
    expect(() =>
      assertNoLeakedSecretsInEvidence({ note: "token=super-secret-token" }, ["super-secret-token"]),
    ).toThrow(/leak/);
  });

  it("throws on an '@' character, since this repo is public", () => {
    expect(() => assertNoLeakedSecretsInEvidence({ note: "a@b" }, [])).toThrow(/@/);
  });

  it("throws on a JWT-shaped token even if not in the masked list", () => {
    expect(() =>
      assertNoLeakedSecretsInEvidence({ note: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0" }, []),
    ).toThrow(/JWT/);
  });
});

describe("normalizeApiResponse", () => {
  it("converts a real mintAdminSession-shaped snake_case envelope to the camelCase this module reads", () => {
    // Exactly what apps/api/src/common/snake-case.interceptor.ts's
    // deepToSnakeCase produces for the control-plane-proxy token exchange.
    const wire = {
      data: {
        token: "stub-token",
        session_id: "sess_1",
        principal_id: "prin_1",
        realm: "platform",
        actor_type: "platform_admin",
      },
    };
    expect(normalizeApiResponse(wire)).toEqual({
      data: {
        token: "stub-token",
        sessionId: "sess_1",
        principalId: "prin_1",
        realm: "platform",
        actorType: "platform_admin",
      },
    });
  });

  it("converts a real inviteFleetStaff-shaped snake_case envelope, including nested arrays", () => {
    const wire = {
      data: {
        invitation: { invitation_id: "inv_1", role_code: "fleet_partner_admin", expires_at: "2026-12-03T12:00:00.000Z" },
        member: { membership_id: "mem_1", principal_id: "prin_1" },
        delivery_outcome: "sent",
      },
    };
    expect(normalizeApiResponse(wire)).toEqual({
      data: {
        invitation: { invitationId: "inv_1", roleCode: "fleet_partner_admin", expiresAt: "2026-12-03T12:00:00.000Z" },
        member: { membershipId: "mem_1", principalId: "prin_1" },
        deliveryOutcome: "sent",
      },
    });
  });

  it("converts a real admin driver-affiliation list, including the snake_case keys this check compares", () => {
    const wire = {
      data: {
        items: [
          { driver_id: "drv_1", fleet_partner_id: "fleet_b", effective_from: "2026-01-01T00:00:00.000Z", effective_until: null },
        ],
      },
    };
    expect(normalizeApiResponse(wire)).toEqual({
      data: {
        items: [
          { driverId: "drv_1", fleetPartnerId: "fleet_b", effectiveFrom: "2026-01-01T00:00:00.000Z", effectiveUntil: null },
        ],
      },
    });
  });

  it("leaves an already-camelCase body and plain string values unchanged", () => {
    expect(normalizeApiResponse({ data: { fleetPartnerId: "fleet_a" } })).toEqual({
      data: { fleetPartnerId: "fleet_a" },
    });
    expect(normalizeApiResponse("fleet_partner_admin")).toBe("fleet_partner_admin");
    expect(normalizeApiResponse(null)).toBeNull();
  });
});

describe("isDriverAffiliationCurrentlyActive", () => {
  const base = { driverId: "drv_1", fleetPartnerId: "fleet_b" };

  it("is active when now is inside an open-ended window", () => {
    expect(
      isDriverAffiliationCurrentlyActive(
        { ...base, effectiveFrom: "2026-01-01T00:00:00.000Z", effectiveUntil: null },
        "2026-12-03T12:00:00.000Z",
      ),
    ).toBe(true);
  });

  it("is active when now is inside a closed window", () => {
    expect(
      isDriverAffiliationCurrentlyActive(
        { ...base, effectiveFrom: "2026-01-01T00:00:00.000Z", effectiveUntil: "2026-12-31T00:00:00.000Z" },
        "2026-12-03T12:00:00.000Z",
      ),
    ).toBe(true);
  });

  it("is not active before effectiveFrom", () => {
    expect(
      isDriverAffiliationCurrentlyActive(
        { ...base, effectiveFrom: "2027-01-01T00:00:00.000Z", effectiveUntil: null },
        "2026-12-03T12:00:00.000Z",
      ),
    ).toBe(false);
  });

  it("is not active after effectiveUntil -- the admin list includes already-expired rows", () => {
    expect(
      isDriverAffiliationCurrentlyActive(
        { ...base, effectiveFrom: "2026-01-01T00:00:00.000Z", effectiveUntil: "2026-06-01T00:00:00.000Z" },
        "2026-12-03T12:00:00.000Z",
      ),
    ).toBe(false);
  });
});

describe("parseInviteIssuedResponse", () => {
  const valid = {
    data: {
      invitation: {
        invitationId: "inv_1",
        roleCode: "fleet_partner_admin",
        expiresAt: "2026-12-03T12:00:00.000Z",
      },
      member: { membershipId: "mem_1", principalId: "prin_1" },
      deliveryOutcome: "sent",
    },
  };

  it("extracts the real contract fields from a valid envelope", () => {
    expect(parseInviteIssuedResponse(valid)).toEqual({
      invitationId: "inv_1",
      membershipId: "mem_1",
      principalId: "prin_1",
      roleCode: "fleet_partner_admin",
      expiresAt: "2026-12-03T12:00:00.000Z",
      deliveryOutcome: "sent",
    });
  });

  it("rejects an envelope missing the member object", () => {
    expect(() =>
      parseInviteIssuedResponse({ data: { invitation: valid.data.invitation, deliveryOutcome: "sent" } }),
    ).toThrow(/contract shape/);
  });

  it("rejects an invalid deliveryOutcome value", () => {
    expect(() =>
      parseInviteIssuedResponse({ ...valid, data: { ...valid.data, deliveryOutcome: "queued" } }),
    ).toThrow(/contract shape/);
  });

  it("rejects an envelope missing expiresAt -- the mailbox binding needs it", () => {
    expect(() =>
      parseInviteIssuedResponse({
        data: {
          invitation: { invitationId: "inv_1", roleCode: "fleet_partner_admin" },
          member: valid.data.member,
          deliveryOutcome: "sent",
        },
      }),
    ).toThrow(/contract shape/);
  });
});

describe("parseInviteIssuedIds", () => {
  it("extracts ids even when the envelope is otherwise missing expiresAt -- cleanup must still register", () => {
    expect(
      parseInviteIssuedIds({
        data: {
          invitation: { invitationId: "inv_1" },
          member: { membershipId: "mem_1" },
        },
      }),
    ).toEqual({ invitationId: "inv_1", membershipId: "mem_1" });
  });

  it("returns null, not a throw, when there is genuinely no id to register", () => {
    expect(parseInviteIssuedIds({ data: {} })).toBeNull();
    expect(parseInviteIssuedIds(null)).toBeNull();
    expect(parseInviteIssuedIds({})).toBeNull();
  });
});

describe("resolveSecondFleetFixtureRefs", () => {
  it("resolves ok when both refs are present", () => {
    expect(resolveSecondFleetFixtureRefs("fleet-b", "driver-b")).toEqual({
      ok: true,
      fleetPartnerId: "fleet-b",
      readinessDriverId: "driver-b",
    });
  });

  it("trims whitespace from both refs", () => {
    expect(resolveSecondFleetFixtureRefs("  fleet-b  ", "  driver-b  ")).toEqual({
      ok: true,
      fleetPartnerId: "fleet-b",
      readinessDriverId: "driver-b",
    });
  });

  it("names exactly which env var is missing, not just that something is", () => {
    expect(resolveSecondFleetFixtureRefs(undefined, "driver-b")).toEqual({
      ok: false,
      missing: ["FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID"],
    });
    expect(resolveSecondFleetFixtureRefs("fleet-b", undefined)).toEqual({
      ok: false,
      missing: ["FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID"],
    });
  });

  it("lists both when both are missing or blank", () => {
    expect(resolveSecondFleetFixtureRefs(undefined, "  ")).toEqual({
      ok: false,
      missing: [
        "FLEET_HUMAN_ROLE_SECOND_FLEET_PARTNER_ID",
        "FLEET_HUMAN_ROLE_SECOND_FLEET_READINESS_DRIVER_ID",
      ],
    });
  });
});

describe("requireMatchingInvitationExpiry", () => {
  it("accepts an exact match between the mailbox observation and the issued invitation", () => {
    expect(() =>
      requireMatchingInvitationExpiry("2026-12-03T12:00:00.000Z", "2026-12-03T12:00:00.000Z"),
    ).not.toThrow();
  });

  it("rejects a mismatch -- e.g. a stale mail left over from an earlier aborted run", () => {
    expect(() =>
      requireMatchingInvitationExpiry("2026-12-03T11:00:00.000Z", "2026-12-03T12:00:00.000Z"),
    ).toThrow(/stale/);
  });
});

describe("parseSessionResponse", () => {
  it("extracts the real identity fields from an active session", () => {
    const result = parseSessionResponse({
      data: {
        active: true,
        identity: {
          principalId: "prin_1",
          realm: "partner",
          actorType: "partner_user",
          partnerId: "fleet-123",
          partnerEntrySlug: "entry-1",
        },
      },
    });
    expect(result).toEqual({
      principalId: "prin_1",
      realm: "partner",
      actorType: "partner_user",
      partnerId: "fleet-123",
      partnerEntrySlug: "entry-1",
    });
  });

  it("rejects a response where active is not literally true", () => {
    expect(() =>
      parseSessionResponse({ data: { active: false, identity: { principalId: "p", realm: "partner", actorType: "partner_user" } } }),
    ).toThrow(/contract shape/);
  });

  it("extracts sessionId from identity when present, for binding back to the issuance ack", () => {
    const result = parseSessionResponse({
      data: {
        active: true,
        identity: {
          principalId: "prin_1",
          realm: "platform",
          actorType: "platform_admin",
          sessionId: "sess_1",
        },
      },
    });
    expect(result.sessionId).toBe("sess_1");
  });

  it("omits sessionId when the identity does not carry one", () => {
    const result = parseSessionResponse({
      data: {
        active: true,
        identity: { principalId: "prin_1", realm: "partner", actorType: "partner_user" },
      },
    });
    expect(result.sessionId).toBeUndefined();
  });
});

describe("parseAdminTokenAck", () => {
  it("reads the real top-level ack shape -- no data envelope, no realm/actorType (HTTP 2304557b `issueToken`)", () => {
    expect(
      parseAdminTokenAck({
        token: "admin-token-1",
        expiresIn: "8h",
        sessionId: "sess_admin_1",
        principalId: "prin_admin_1",
      }),
    ).toEqual({ token: "admin-token-1", sessionId: "sess_admin_1", principalId: "prin_admin_1" });
  });

  it("still tolerates a data envelope, in case the ack shape ever changes", () => {
    expect(
      parseAdminTokenAck({ data: { token: "admin-token-2", sessionId: "sess_admin_2" } }),
    ).toEqual({ token: "admin-token-2", sessionId: "sess_admin_2" });
  });

  it("rejects a missing or empty token either way", () => {
    expect(() => parseAdminTokenAck({ sessionId: "sess_1" })).toThrow(/did not return a token/);
    expect(() => parseAdminTokenAck({ token: "" })).toThrow(/did not return a token/);
    expect(() => parseAdminTokenAck({ data: {} })).toThrow(/did not return a token/);
    expect(() => parseAdminTokenAck(null)).toThrow(/did not return a token/);
  });
});

describe("resolveSiblingScriptPath", () => {
  it("resolves a sibling file relative to the calling module's own URL", () => {
    const moduleUrl = "file:///repo/tests/e2e/fleet-human-role-hosted/fleet-human-roles.ts";
    expect(resolveSiblingScriptPath(moduleUrl, "./mailbox-invite.py")).toBe(
      "/repo/tests/e2e/fleet-human-role-hosted/mailbox-invite.py",
    );
  });

  it("matches fileURLToPath(import.meta.url) for this very test file, proving it needs no dirname global", () => {
    const thisFile = fileURLToPath(import.meta.url);
    expect(resolveSiblingScriptPath(import.meta.url, "./protocol.test.ts")).toBe(thisFile);
  });
});

describe("requireCandidateShaHeader", () => {
  it("accepts an exact match", () => {
    expect(() => requireCandidateShaHeader("a".repeat(40), "a".repeat(40))).not.toThrow();
  });

  it("rejects a missing or drifted header", () => {
    expect(() => requireCandidateShaHeader(null, "a".repeat(40))).toThrow(/candidate SHA/);
    expect(() => requireCandidateShaHeader("b".repeat(40), "a".repeat(40))).toThrow(/candidate SHA/);
  });
});

describe("runBoundedCleanup", () => {
  function recordingTask(order: string[], label: string): CleanupTask {
    return {
      label,
      run: async () => {
        order.push(label);
      },
    };
  }

  it("runs tasks in reverse-of-registration (LIFO) order", async () => {
    const order: string[] = [];
    const tasks: CleanupTask[] = [
      recordingTask(order, "fleet-partner"),
      recordingTask(order, "entry"),
      recordingTask(order, "membership"),
    ];
    const results = await runBoundedCleanup(tasks);
    expect(order).toEqual(["membership", "entry", "fleet-partner"]);
    expect(results.map((result) => result.label)).toEqual([
      "membership",
      "entry",
      "fleet-partner",
    ]);
    expect(results.every((result) => result.outcome === "cleaned")).toBe(true);
  });

  it("records a failing task without skipping the rest, in either order", async () => {
    const order: string[] = [];
    const tasks: CleanupTask[] = [
      recordingTask(order, "first-created"),
      {
        label: "second-created (broken)",
        run: async () => {
          order.push("second-created (broken)");
          throw new Error("membership deactivate returned HTTP 500");
        },
      },
      recordingTask(order, "third-created"),
    ];
    const results = await runBoundedCleanup(tasks);
    // Every task still ran, in LIFO order, despite the middle one throwing.
    expect(order).toEqual([
      "third-created",
      "second-created (broken)",
      "first-created",
    ]);
    expect(results).toEqual([
      { label: "third-created", outcome: "cleaned" },
      {
        label: "second-created (broken)",
        outcome: "failed",
        error: "membership deactivate returned HTTP 500",
      },
      { label: "first-created", outcome: "cleaned" },
    ]);
  });

  it("stringifies a non-Error throw instead of losing it", async () => {
    const results = await runBoundedCleanup([
      { label: "broken", run: async () => { throw "not an Error instance"; } },
    ]);
    expect(results).toEqual([
      { label: "broken", outcome: "failed", error: "not an Error instance" },
    ]);
  });

  it("returns an empty result for no registered tasks", async () => {
    expect(await runBoundedCleanup([])).toEqual([]);
  });
});

describe("cleanupAllSucceeded / describeCleanupFailures", () => {
  it("is true only when every task cleaned", () => {
    expect(cleanupAllSucceeded([{ label: "a", outcome: "cleaned" }])).toBe(true);
    expect(
      cleanupAllSucceeded([
        { label: "a", outcome: "cleaned" },
        { label: "b", outcome: "failed", error: "boom" },
      ]),
    ).toBe(false);
    expect(cleanupAllSucceeded([])).toBe(true);
  });

  it("describes only the failed tasks, each with its own error", () => {
    expect(
      describeCleanupFailures([
        { label: "a", outcome: "cleaned" },
        { label: "b", outcome: "failed", error: "HTTP 500" },
        { label: "c", outcome: "failed" },
      ]),
    ).toBe("b: HTTP 500; c: unknown error");
  });

  it("is empty when nothing failed", () => {
    expect(describeCleanupFailures([{ label: "a", outcome: "cleaned" }])).toBe("");
  });
});

describe("combineRunFailures", () => {
  it("returns null when the journey succeeded and cleanup fully succeeded", () => {
    expect(combineRunFailures(null, [{ label: "a", outcome: "cleaned" }])).toBeNull();
  });

  it("surfaces a cleanup failure even when the primary journey succeeded", () => {
    const message = combineRunFailures(null, [
      { label: "a", outcome: "failed", error: "HTTP 500" },
    ]);
    expect(message).toBe("cleanup failure: a: HTTP 500");
  });

  it("preserves the primary failure's own message", () => {
    const message = combineRunFailures(new Error("invite denied"), [
      { label: "a", outcome: "cleaned" },
    ]);
    expect(message).toBe("primary failure: invite denied");
  });

  it("never lets a cleanup failure hide the primary failure, or vice versa", () => {
    const message = combineRunFailures(new Error("invite denied"), [
      { label: "a", outcome: "failed", error: "HTTP 500" },
    ]);
    expect(message).toBe(
      "primary failure: invite denied; cleanup failure: a: HTTP 500",
    );
  });
});

describe("isAcceptedPostMutationStatus", () => {
  it("accepts both HTTP 200 and NestJS bare @Post HTTP 201", () => {
    expect(isAcceptedPostMutationStatus(200)).toBe(true);
    expect(isAcceptedPostMutationStatus(201)).toBe(true);
  });

  it("rejects non-200/201 statuses", () => {
    for (const status of [202, 204, 400, 401, 403, 404, 409, 500]) {
      expect(isAcceptedPostMutationStatus(status)).toBe(false);
    }
  });
});

describe("assertRevokedInvitationResponse", () => {
  const wireRevoked = normalizeApiResponse({
    data: {
      invitation_id: "inv_1",
      membership_id: "mem_1",
      email: "staff+invite@example.com",
      revoked_at: "2026-12-03T14:00:00.000Z",
      accepted_at: null,
    },
  });

  it("accepts HTTP 201 (NestJS bare @Post) and HTTP 200 with a revokedAt timestamp", () => {
    expect(() => assertRevokedInvitationResponse(201, wireRevoked, "inv_1")).not.toThrow();
    expect(() => assertRevokedInvitationResponse(200, wireRevoked, "inv_1")).not.toThrow();
  });

  it("rejects non-200/201 status, missing revokedAt, or wrong invitationId without leaking email", () => {
    expect(() => assertRevokedInvitationResponse(404, wireRevoked, "inv_1")).toThrow(/HTTP 404/);
    expect(() =>
      assertRevokedInvitationResponse(
        201,
        normalizeApiResponse({
          data: { invitation_id: "inv_1", email: "staff+invite@example.com", revoked_at: null },
        }),
        "inv_1",
      ),
    ).toThrow(/revoked timestamp/);
    expect(() => assertRevokedInvitationResponse(201, wireRevoked, "inv_other")).toThrow(
      /revoked timestamp/,
    );
    try {
      assertRevokedInvitationResponse(
        201,
        normalizeApiResponse({
          data: { invitation_id: "inv_1", email: "staff+invite@example.com", revoked_at: null },
        }),
        "inv_1",
      );
    } catch (error) {
      assertNoLeakedSecretsInEvidence({ error: (error as Error).message }, [
        "staff+invite@example.com",
      ]);
    }
  });
});

describe("assertDeactivatedMemberResponse", () => {
  const wireDisabled = normalizeApiResponse({
    data: {
      membership_id: "mem_1",
      principal_id: "prin_1",
      email: "staff+invite@example.com",
      status: "disabled",
    },
  });

  it("accepts HTTP 201 (NestJS bare @Post) and HTTP 200 when status is disabled", () => {
    expect(() => assertDeactivatedMemberResponse(201, wireDisabled, "mem_1")).not.toThrow();
    expect(() => assertDeactivatedMemberResponse(200, wireDisabled, "mem_1")).not.toThrow();
  });

  it("rejects non-200/201 status, non-disabled status, or wrong membershipId without leaking email", () => {
    expect(() => assertDeactivatedMemberResponse(500, wireDisabled, "mem_1")).toThrow(/HTTP 500/);
    expect(() =>
      assertDeactivatedMemberResponse(
        201,
        normalizeApiResponse({
          data: { membership_id: "mem_1", email: "staff+invite@example.com", status: "active" },
        }),
        "mem_1",
      ),
    ).toThrow(/status=disabled/);
    expect(() => assertDeactivatedMemberResponse(201, wireDisabled, "mem_other")).toThrow(
      /status=disabled/,
    );
    try {
      assertDeactivatedMemberResponse(
        201,
        normalizeApiResponse({
          data: { membership_id: "mem_1", email: "staff+invite@example.com", status: "active" },
        }),
        "mem_1",
      );
    } catch (error) {
      assertNoLeakedSecretsInEvidence({ error: (error as Error).message }, [
        "staff+invite@example.com",
      ]);
    }
  });
});

describe("assertInvitationNotPendingInList", () => {
  it("accepts a revoked invitation (abort after invite before accept)", () => {
    const wire = normalizeApiResponse({
      data: {
        items: [
          {
            invitation_id: "inv_1",
            email: "staff+invite@example.com",
            accepted_at: null,
            revoked_at: "2026-12-03T14:00:00.000Z",
          },
        ],
      },
    });
    expect(() => assertInvitationNotPendingInList(200, wire, "inv_1")).not.toThrow();
  });

  it("accepts an accepted invitation (abort after accept before login, or after login)", () => {
    const wire = normalizeApiResponse({
      data: {
        items: [
          {
            invitation_id: "inv_1",
            email: "staff+invite@example.com",
            accepted_at: "2026-12-03T13:59:00.000Z",
            revoked_at: null,
          },
        ],
      },
    });
    expect(() => assertInvitationNotPendingInList(200, wire, "inv_1")).not.toThrow();
  });

  it("rejects a still-pending invitation, missing invitation, or non-200 status without leaking email", () => {
    const pendingWire = normalizeApiResponse({
      data: {
        items: [
          {
            invitation_id: "inv_1",
            email: "staff+invite@example.com",
            accepted_at: null,
            revoked_at: null,
          },
        ],
      },
    });
    expect(() => assertInvitationNotPendingInList(200, pendingWire, "inv_1")).toThrow(
      /still pending or missing/,
    );
    expect(() => assertInvitationNotPendingInList(200, pendingWire, "inv_missing")).toThrow(
      /still pending or missing/,
    );
    expect(() => assertInvitationNotPendingInList(500, pendingWire, "inv_1")).toThrow(/HTTP 500/);
    try {
      assertInvitationNotPendingInList(200, pendingWire, "inv_1");
    } catch (error) {
      assertNoLeakedSecretsInEvidence({ error: (error as Error).message }, [
        "staff+invite@example.com",
      ]);
    }
  });
});

describe("assertMembershipDisabledInHumanRoles", () => {
  it("accepts a matching membership whose status reads back as disabled", () => {
    const wire = normalizeApiResponse({
      data: {
        items: [
          {
            membership_id: "mem_1",
            principal_id: "prin_1",
            role_code: "fleet_partner_admin",
            status: "disabled",
          },
        ],
      },
    });
    expect(() => assertMembershipDisabledInHumanRoles(200, wire, "mem_1")).not.toThrow();
  });

  it("rejects active/invited status, missing membership, or non-200 status", () => {
    const activeWire = normalizeApiResponse({
      data: { items: [{ membership_id: "mem_1", status: "active" }] },
    });
    expect(() => assertMembershipDisabledInHumanRoles(200, activeWire, "mem_1")).toThrow(
      /status=disabled/,
    );
    expect(() => assertMembershipDisabledInHumanRoles(200, activeWire, "mem_missing")).toThrow(
      /status=disabled/,
    );
    expect(() => assertMembershipDisabledInHumanRoles(502, activeWire, "mem_1")).toThrow(
      /HTTP 502/,
    );
  });
});

describe("createScopedStaffCleanupHandle", () => {
  function makeRecorder(steps: string[]) {
    return {
      deactivateMember: async (membershipId: string) => {
        steps.push(`deactivate:${membershipId}`);
      },
      verifyInvitationNotPending: async (invitationId: string) => {
        steps.push(`readback-invitation:${invitationId}`);
      },
      verifyMembershipDisabled: async (membershipId: string) => {
        steps.push(`readback-membership:${membershipId}`);
      },
      verifySessionRejected: async (token: string) => {
        steps.push(`verify-session-rejected:${token}`);
      },
    };
  }

  it("abort right after invite (before accept): deactivates and reads back invitation+membership without checking a session", async () => {
    const steps: string[] = [];
    const handle = createScopedStaffCleanupHandle({
      invitationId: "inv_after_invite",
      membershipId: "mem_after_invite",
    });
    expect(handle.getIssuedToken()).toBeUndefined();

    const results = await runBoundedCleanup([
      handle.toCleanupTask("deactivate member (fleet_partner_admin in entry-a)", makeRecorder(steps)),
    ]);

    expect(results).toEqual([
      { label: "deactivate member (fleet_partner_admin in entry-a)", outcome: "cleaned" },
    ]);
    expect(steps).toEqual([
      "deactivate:mem_after_invite",
      "readback-invitation:inv_after_invite",
      "readback-membership:mem_after_invite",
    ]);
  });

  it("abort after accept before login: deactivates and reads back invitation+membership without checking a session", async () => {
    const steps: string[] = [];
    const handle = createScopedStaffCleanupHandle({
      invitationId: "inv_after_accept",
      membershipId: "mem_after_accept",
    });
    // Blank tokens are ignored; login never yielded a real session token.
    handle.setIssuedToken("   ");
    expect(handle.getIssuedToken()).toBeUndefined();

    const results = await runBoundedCleanup([
      handle.toCleanupTask("deactivate member (fleet_partner_ops in entry-b)", makeRecorder(steps)),
    ]);

    expect(results).toEqual([
      { label: "deactivate member (fleet_partner_ops in entry-b)", outcome: "cleaned" },
    ]);
    expect(steps).toEqual([
      "deactivate:mem_after_accept",
      "readback-invitation:inv_after_accept",
      "readback-membership:mem_after_accept",
    ]);
  });

  it("abort after login: deactivates, reads back invitation+membership, then verifies the issued session token is rejected", async () => {
    const steps: string[] = [];
    const handle = createScopedStaffCleanupHandle({
      invitationId: "inv_after_login",
      membershipId: "mem_after_login",
    });
    handle.setIssuedToken("session-token-1");
    expect(handle.getIssuedToken()).toBe("session-token-1");

    const results = await runBoundedCleanup([
      handle.toCleanupTask(
        "deactivate member (fleet_partner_finance in entry-c)",
        makeRecorder(steps),
      ),
    ]);

    expect(results).toEqual([
      { label: "deactivate member (fleet_partner_finance in entry-c)", outcome: "cleaned" },
    ]);
    expect(steps).toEqual([
      "deactivate:mem_after_login",
      "readback-invitation:inv_after_login",
      "readback-membership:mem_after_login",
      "verify-session-rejected:session-token-1",
    ]);
  });

  it("runs LIFO across multiple personas, entries, and fleet partner even when one readback fails, without leaking secrets", async () => {
    const steps: string[] = [];
    const secretToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig";

    const persona1 = createScopedStaffCleanupHandle({
      invitationId: "inv_p1",
      membershipId: "mem_p1",
    });
    persona1.setIssuedToken(secretToken);

    const persona2 = createScopedStaffCleanupHandle({
      invitationId: "inv_p2",
      membershipId: "mem_p2",
    });

    const tasks: CleanupTask[] = [
      {
        label: "deactivate fleet partner (fp_1)",
        run: async () => {
          steps.push("deactivate-fleet-partner:fp_1");
        },
      },
      {
        label: "deactivate+revoke entry entry-1",
        run: async () => {
          steps.push("deactivate+revoke-entry:entry-1");
        },
      },
      persona1.toCleanupTask("deactivate member (fleet_partner_admin in entry-1)", {
        ...makeRecorder(steps),
        verifySessionRejected: async () => {
          steps.push("verify-session-rejected:persona1");
        },
      }),
      persona2.toCleanupTask("deactivate member (fleet_partner_ops in entry-2)", {
        ...makeRecorder(steps),
        verifyInvitationNotPending: async (invitationId) => {
          steps.push(`readback-invitation:${invitationId}`);
          throw new Error(
            `Invitation ${invitationId} cleanup readback failed: invitation is still pending or missing`,
          );
        },
      }),
    ];

    const results = await runBoundedCleanup(tasks);

    // LIFO: persona2 (fails at invitation readback) -> persona1 (full 4 steps) -> entry -> fleet partner
    expect(steps).toEqual([
      "deactivate:mem_p2",
      "readback-invitation:inv_p2",
      "deactivate:mem_p1",
      "readback-invitation:inv_p1",
      "readback-membership:mem_p1",
      "verify-session-rejected:persona1",
      "deactivate+revoke-entry:entry-1",
      "deactivate-fleet-partner:fp_1",
    ]);
    expect(results).toEqual([
      {
        label: "deactivate member (fleet_partner_ops in entry-2)",
        outcome: "failed",
        error:
          "Invitation inv_p2 cleanup readback failed: invitation is still pending or missing",
      },
      { label: "deactivate member (fleet_partner_admin in entry-1)", outcome: "cleaned" },
      { label: "deactivate+revoke entry entry-1", outcome: "cleaned" },
      { label: "deactivate fleet partner (fp_1)", outcome: "cleaned" },
    ]);
    expect(() => assertNoLeakedSecretsInEvidence(results, [secretToken])).not.toThrow();
    expect(combineRunFailures(new Error("mailbox timeout"), results)).toBe(
      "primary failure: mailbox timeout; cleanup failure: deactivate member (fleet_partner_ops in entry-2): Invitation inv_p2 cleanup readback failed: invitation is still pending or missing",
    );
  });
});

describe("assertRevokedSessionResponse / assertDisabledPasswordLoginResponse", () => {
  const revokedSessionWire = normalizeApiResponse({
    error: {
      code: "JWT_INVALID",
      message: "Bearer token is invalid or expired.",
      details: { route: "/api/auth/session" },
      retryable: false,
      trace_id: "00000000-0000-4000-8000-000000000001",
    },
  });

  const disabledPasswordLoginWire = normalizeApiResponse({
    error: {
      code: "AUTHENTICATION_FAILED",
      message: "The email or password is incorrect, or the account is not available.",
      retryable: false,
      trace_id: "00000000-0000-4000-8000-000000000002",
    },
  });

  it("matches the live 1b9f3364 constants and accepts exact product 401 envelopes", () => {
    expect(REVOKED_SESSION_EXPECTED_STATUS).toBe(401);
    expect(REVOKED_SESSION_EXPECTED_CODE).toBe("JWT_INVALID");
    expect(DISABLED_PASSWORD_LOGIN_EXPECTED_STATUS).toBe(401);
    expect(DISABLED_PASSWORD_LOGIN_EXPECTED_CODE).toBe("AUTHENTICATION_FAILED");
    expect(() => assertRevokedSessionResponse(401, revokedSessionWire)).not.toThrow();
    expect(() =>
      assertDisabledPasswordLoginResponse(401, disabledPasswordLoginWire),
    ).not.toThrow();
  });

  it("rejects 429, 500, 503, 403, and 200 on both denial checks instead of faking revocation", () => {
    const cases: Array<{ status: number; body: unknown; expectedCode: string }> = [
      {
        status: 429,
        body: normalizeApiResponse({
          status_code: 429,
          message: "ThrottlerException: Too Many Requests",
        }),
        expectedCode: "<missing-error-envelope>",
      },
      {
        status: 429,
        body: normalizeApiResponse({
          error: { code: "TOO_MANY_REQUESTS", message: "Too many requests", retryable: true },
        }),
        expectedCode: "TOO_MANY_REQUESTS",
      },
      {
        status: 500,
        body: normalizeApiResponse({
          error: { code: "INTERNAL_SERVER_ERROR", message: "An unexpected error occurred.", retryable: false },
        }),
        expectedCode: "INTERNAL_SERVER_ERROR",
      },
      {
        status: 503,
        body: normalizeApiResponse({
          error: { code: "SERVICE_UNAVAILABLE", message: "Unavailable", retryable: true },
        }),
        expectedCode: "SERVICE_UNAVAILABLE",
      },
      {
        status: 403,
        body: normalizeApiResponse({
          error: { code: "AUTH_REALM_DENIED", message: "Forbidden", retryable: false },
        }),
        expectedCode: "AUTH_REALM_DENIED",
      },
      {
        status: 403,
        body: revokedSessionWire,
        expectedCode: "JWT_INVALID",
      },
      {
        status: 403,
        body: disabledPasswordLoginWire,
        expectedCode: "AUTHENTICATION_FAILED",
      },
      {
        status: 200,
        body: normalizeApiResponse({ data: { active: true } }),
        expectedCode: "<missing-error-envelope>",
      },
    ];

    for (const c of cases) {
      expect(() => assertRevokedSessionResponse(c.status, c.body)).toThrow(
        new RegExp(`got HTTP ${c.status} code=${c.expectedCode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
      );
      expect(() => assertDisabledPasswordLoginResponse(c.status, c.body)).toThrow(
        new RegExp(`got HTTP ${c.status} code=${c.expectedCode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
      );
    }
  });

  it("rejects wrong 401 codes, missing fields, retryable errors, and mixed data+error envelopes", () => {
    // Swapped or wrong 401 codes
    expect(() =>
      assertRevokedSessionResponse(401, disabledPasswordLoginWire),
    ).toThrow(/got HTTP 401 code=AUTHENTICATION_FAILED/);
    expect(() =>
      assertRevokedSessionResponse(401, { error: { code: "AUTH_REQUIRED" } }),
    ).toThrow(/got HTTP 401 code=AUTH_REQUIRED/);
    expect(() =>
      assertDisabledPasswordLoginResponse(401, revokedSessionWire),
    ).toThrow(/got HTTP 401 code=JWT_INVALID/);
    expect(() =>
      assertDisabledPasswordLoginResponse(401, { error: { code: "AUTHENTICATION_REQUIRED" } }),
    ).toThrow(/got HTTP 401 code=AUTHENTICATION_REQUIRED/);

    // Missing envelope / missing code
    for (const malformed of [null, {}, [], { error: null }, { error: [] }]) {
      expect(() => assertRevokedSessionResponse(401, malformed)).toThrow(/missing_error_envelope/);
      expect(() => assertDisabledPasswordLoginResponse(401, malformed)).toThrow(
        /missing_error_envelope/,
      );
    }
    for (const missingCode of [{ error: {} }, { error: { message: "denied" } }, { error: { code: "" } }]) {
      expect(() => assertRevokedSessionResponse(401, missingCode)).toThrow(/code=<missing-error-code>/);
      expect(() => assertDisabledPasswordLoginResponse(401, missingCode)).toThrow(
        /code=<missing-error-code>/,
      );
    }

    // Retryable, missing required envelope fields, or mixed data envelope
    expect(() =>
      assertRevokedSessionResponse(401, {
        error: { code: "JWT_INVALID", message: "Bearer token is invalid or expired.", retryable: true, traceId: "t-1" },
      }),
    ).toThrow(/retryable_error/);
    expect(() =>
      assertRevokedSessionResponse(401, {
        error: { code: "JWT_INVALID", message: "Bearer token is invalid or expired.", traceId: "t-1" },
      }),
    ).toThrow(/missing_or_invalid_retryable/);
    expect(() =>
      assertRevokedSessionResponse(401, {
        error: { code: "JWT_INVALID", retryable: false, traceId: "t-1" },
      }),
    ).toThrow(/invalid_error_message/);
    expect(() =>
      assertRevokedSessionResponse(401, {
        error: { code: "JWT_INVALID", message: "Bearer token is invalid or expired.", retryable: false },
      }),
    ).toThrow(/missing_trace_id/);
    expect(() =>
      assertDisabledPasswordLoginResponse(401, {
        error: { code: "AUTHENTICATION_FAILED", message: "Denied", traceId: "t-2" },
      }),
    ).toThrow(/missing_or_invalid_retryable/);
    expect(() =>
      assertDisabledPasswordLoginResponse(401, {
        error: { code: "AUTHENTICATION_FAILED", retryable: false, traceId: "t-2" },
      }),
    ).toThrow(/invalid_error_message/);
    expect(() =>
      assertDisabledPasswordLoginResponse(401, {
        error: { code: "AUTHENTICATION_FAILED", message: "Denied", retryable: false },
      }),
    ).toThrow(/missing_trace_id/);
    expect(() =>
      assertDisabledPasswordLoginResponse(401, {
        data: { accessToken: "unexpected" },
        error: { code: "AUTHENTICATION_FAILED", message: "Denied", retryable: false, traceId: "t-3" },
      }),
    ).toThrow(/unexpected_data_envelope/);
  });

  it("redacts unsafe error codes carrying '@' or 'eyJ' in diagnostics", () => {
    expect(formatSafeErrorCode({ error: { code: "user@example.com" } })).toBe(
      "<redacted-error-code>",
    );
    expect(formatSafeErrorCode({ error: { code: "eyJhbGciOiJIUzI1NiJ9" } })).toBe(
      "<redacted-error-code>",
    );
    try {
      assertRevokedSessionResponse(401, {
        error: { code: "leak@example.com", message: "eyJhbGciOiJIUzI1NiJ9.secret" },
      });
      expect.unreachable("should have thrown");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("code=<redacted-error-code>");
      expect(message).not.toMatch(/@|eyJ/);
      assertNoLeakedSecretsInEvidence({ error: message }, ["leak@example.com"]);
    }
  });
});

describe("buildFindingsReceipt / sanitizeDiagnosticText", () => {
  it("preserves safe failure status and reason while scrubbing secrets, emails, and JWTs", () => {
    const secretPassword = "Synthetic!Password99";
    const secretJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sig";
    const receipt = buildFindingsReceipt({
      candidateSha: "1b9f3364d854b9523b3ab5d68980bee58161f2cd",
      runId: "fhrh-1b9f3364d854-test",
      primaryError: new Error(
        `Disabled-account password-login check must return HTTP 401 AUTHENTICATION_FAILED; got HTTP 429 code=TOO_MANY_REQUESTS (ref ${secretPassword} staff+invite@example.com ${secretJwt})`,
      ),
      cleanupResults: [
        {
          label: "deactivate member (fleet_partner_finance in entry-1)",
          outcome: "failed",
          error: "Revoked session check must return HTTP 401 JWT_INVALID; got HTTP 503 code=SERVICE_UNAVAILABLE",
        },
        {
          label: "deactivate fleet partner (fp_1)",
          outcome: "cleaned",
        },
      ],
      httpCalls: [
        { stage: "partner password login (expect denial after disable)", status: 429, path: "/api/auth/partner/password-login" },
        { stage: "get session (expect denial after deactivate)", status: 503, path: "/api/auth/session" },
      ],
      forbiddenSecrets: [secretPassword, secretJwt, "staff+invite@example.com"],
    });

    expect(receipt.status).toBe("failed");
    expect(receipt.primaryFailure).toContain("got HTTP 429 code=TOO_MANY_REQUESTS");
    expect(receipt.cleanupFailure).toContain("got HTTP 503 code=SERVICE_UNAVAILABLE");
    expect(receipt.cleanupResults).toHaveLength(2);
    expect(receipt.httpCalls).toHaveLength(2);
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toMatch(/@|eyJ/);
    expect(() =>
      assertNoLeakedSecretsInEvidence(receipt, [secretPassword, secretJwt, "staff+invite@example.com"]),
    ).not.toThrow();
  });

  it("reports passed status when primaryError is null and all cleanup tasks succeeded", () => {
    expect(sanitizeDiagnosticText("ok", [])).toBe("ok");
    const receipt = buildFindingsReceipt({
      candidateSha: "1b9f3364d854b9523b3ab5d68980bee58161f2cd",
      runId: "fhrh-1b9f3364d854-pass",
      primaryError: null,
      cleanupResults: [{ label: "deactivate fleet partner (fp_1)", outcome: "cleaned" }],
      httpCalls: [{ stage: "get session (expect denial after deactivate)", status: 401, path: "/api/auth/session" }],
      forbiddenSecrets: [],
    });
    expect(receipt.status).toBe("passed");
    expect(receipt.primaryFailure).toBeNull();
    expect(receipt.cleanupFailure).toBeNull();
  });
});

describe("real runner helper synthetic in-process replay (socket-free)", () => {
  const liveSha = "1b9f3364d854b9523b3ab5d68980bee58161f2cd";
  const synthConfig: Config = {
    candidateSha: liveSha,
    apiOrigin: "https://api.synthetic.invalid",
    apiIdToken: "synthetic-api-invoker-id-token",
    adminOrigin: "https://admin.synthetic.invalid",
    adminIdToken: "synthetic-admin-invoker-id-token",
  };
  const synthEmail = "synthetic+invite@example.invalid";
  const synthPassword = "SynthPass!2026#Strong";
  const synthEntrySlug = "fhrh-1b9f3364d854-change-role";
  const synthFleetPartnerId = "fp_synth_1b9f3364";
  const synthAdminToken = "synthetic-platform-admin-token";
  const synthPersonaToken = "synthetic-partner-session-token";
  const forbidden = [synthEmail, synthPassword, synthAdminToken, synthPersonaToken];

  function jsonResponse(
    status: number,
    payload: unknown,
    candidateSha: string | null = liveSha,
  ): Response {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (candidateSha !== null) headers["x-drts-candidate-sha"] = candidateSha;
    return new Response(payload === undefined ? "" : JSON.stringify(payload), {
      status,
      headers,
    });
  }

  function rawResponse(
    status: number,
    text: string,
    candidateSha: string | null = liveSha,
  ): Response {
    const headers: Record<string, string> = { "content-type": "text/html" };
    if (candidateSha !== null) headers["x-drts-candidate-sha"] = candidateSha;
    return new Response(text, { status, headers });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("call() invoker header placement", () => {
    // FLEET-HOSTED-OPEN-ROUTE-INVOKER-HEADER-20261208: hosted run
    // ci-integ 47945891921 got HTTP 401 JWT_INVALID from
    // accept-with-password. BootstrapAuthGuard.populateOpenRouteIdentity's
    // extractBearerToken falls back from x-drts-authorization to
    // authorization (apps/api/src/common/auth/bootstrap-auth.guard.ts); on
    // an OpenRoute call with no appToken, whatever call() puts in
    // `authorization` gets verified as an app JWT. The prior implementation
    // put the Cloud Run invoker id_token there unconditionally.
    function oldCallHeaders(invokerToken: string, appToken?: string): Record<string, string> {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        authorization: `Bearer ${invokerToken}`,
      };
      if (appToken) headers["x-drts-authorization"] = `Bearer ${appToken}`;
      return headers;
    }

    it("old red: the prior header construction puts the invoker id_token in `authorization` even with no appToken", () => {
      const headers = oldCallHeaders("invoker-id-token");
      // This is exactly what a real OpenRoute guard's extractBearerToken
      // would read and try to verify as an app JWT, producing the hosted
      // run's 401 JWT_INVALID.
      expect(headers.authorization).toBe("Bearer invoker-id-token");
      expect(headers["x-drts-authorization"]).toBeUndefined();
    });

    it("new green: call() sends the invoker id_token only in x-serverless-authorization, never in authorization, with or without an appToken", async () => {
      const seenHeaders: Array<Record<string, string>> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
          seenHeaders.push({ ...(init?.headers as Record<string, string>) });
          return jsonResponse(200, { data: {} });
        }),
      );

      await call(synthConfig, synthConfig.apiOrigin, synthConfig.apiIdToken, "open route probe", "/api/auth/partner/password-login", {
        method: "POST",
        body: { probe: true },
      });
      await call(synthConfig, synthConfig.apiOrigin, synthConfig.apiIdToken, "app-token route probe", "/api/fleet-partner/drivers", {
        appToken: synthAdminToken,
      });

      expect(seenHeaders).toHaveLength(2);
      for (const headers of seenHeaders) {
        expect(headers.authorization).toBeUndefined();
        expect(headers["x-serverless-authorization"]).toBe(`Bearer ${synthConfig.apiIdToken}`);
      }
      expect(seenHeaders[0]!["x-drts-authorization"]).toBeUndefined();
      expect(seenHeaders[1]!["x-drts-authorization"]).toBe(`Bearer ${synthAdminToken}`);
    });
  });

  it("preserves positive passwordLogin + getSession prior evidence with version header and snake_case normalization", async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = input instanceof URL ? input.toString() : String(input);
        const method = init?.method ?? "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;
        requests.push({ url, method, headers });
        if (url.endsWith("/api/auth/partner/password-login")) {
          return jsonResponse(201, {
            data: {
              access_token: synthPersonaToken,
              token_type: "Bearer",
              expires_in: "8h",
            },
          });
        }
        if (url.endsWith("/api/auth/session")) {
          return jsonResponse(200, {
            data: {
              active: true,
              identity: {
                principal_id: "prin_synth_1",
                realm: "partner",
                actor_type: "partner_user",
                partner_id: synthFleetPartnerId,
                partner_entry_slug: synthEntrySlug,
              },
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const token = await passwordLogin(synthConfig, {
      email: synthEmail,
      password: synthPassword,
      partnerId: synthEntrySlug,
    });
    expect(token).toBe(synthPersonaToken);

    const session = await getSession(synthConfig, token);
    expect(session).toEqual({
      status: 200,
      identity: {
        principalId: "prin_synth_1",
        realm: "partner",
        actorType: "partner_user",
        partnerId: synthFleetPartnerId,
        partnerEntrySlug: synthEntrySlug,
      },
    });
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "POST /api/auth/partner/password-login",
      "GET /api/auth/session",
    ]);
    expect(requests[1]?.headers["x-drts-authorization"]).toBe(`Bearer ${synthPersonaToken}`);
  });

  describe("mintAdminSession", () => {
    it("old red: the prior parser (requiring a {data:{token,realm,actorType}} envelope) rejects the real ack -- reproducing hosted run ci-integ 47579837958's primaryFailure", () => {
      // FLEET-HOSTED-ADMIN-TOKEN-ACK-SHAPE-20261205: the real wire shape
      // issueToken() returns for /control-plane-proxy/auth/token (see
      // apps/api/src/modules/auth/auth.controller.ts).
      const realAck = {
        token: "admin-token-live",
        expiresIn: "8h",
        sessionId: "sess_admin_live",
        principalId: "prin_admin_live",
      };
      const oldParse = (body: unknown) => {
        const data = (body as { data?: Record<string, unknown> })?.data as
          | { token?: string; realm?: string; actorType?: string }
          | undefined;
        if (!data) throw new Error("Admin token exchange returned no data envelope");
        return data;
      };
      expect(() => oldParse(realAck)).toThrow(/no data envelope/);
    });

    it("new green: reads the real top-level ack and verifies platform_admin authority by session readback", async () => {
      const requests: Array<{ url: string; method: string }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
          const url = input instanceof URL ? input.toString() : String(input);
          const method = init?.method ?? "GET";
          requests.push({ url, method });
          if (url.endsWith("/control-plane-proxy/auth/token")) {
            return jsonResponse(201, {
              token: synthAdminToken,
              expires_in: "8h",
              session_id: "sess_admin_1",
              principal_id: "prin_admin_1",
            });
          }
          if (url.endsWith("/api/auth/session")) {
            return jsonResponse(200, {
              data: {
                active: true,
                identity: {
                  principal_id: "prin_admin_1",
                  realm: "platform",
                  actor_type: "platform_admin",
                  session_id: "sess_admin_1",
                },
              },
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        }),
      );

      const token = await mintAdminSession(synthConfig);
      expect(token).toBe(synthAdminToken);
      expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
        "POST /control-plane-proxy/auth/token",
        "GET /api/auth/session",
      ]);
    });

    it("fails closed when the session readback is not platform_admin, even with a well-formed ack", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: URL | RequestInfo) => {
          const url = input instanceof URL ? input.toString() : String(input);
          if (url.endsWith("/control-plane-proxy/auth/token")) {
            return jsonResponse(201, { token: synthAdminToken, session_id: "sess_admin_1" });
          }
          if (url.endsWith("/api/auth/session")) {
            return jsonResponse(200, {
              data: {
                active: true,
                identity: { principal_id: "prin_1", realm: "ops", actor_type: "ops_user" },
              },
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        }),
      );
      await expect(mintAdminSession(synthConfig)).rejects.toThrow(
        /did not return a verified platform_admin session/,
      );
    });

    it("fails closed when the readback session's sessionId does not match the ack's own sessionId", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: URL | RequestInfo) => {
          const url = input instanceof URL ? input.toString() : String(input);
          if (url.endsWith("/control-plane-proxy/auth/token")) {
            return jsonResponse(201, { token: synthAdminToken, session_id: "sess_admin_1" });
          }
          if (url.endsWith("/api/auth/session")) {
            return jsonResponse(200, {
              data: {
                active: true,
                identity: {
                  principal_id: "prin_1",
                  realm: "platform",
                  actor_type: "platform_admin",
                  session_id: "sess_admin_DIFFERENT",
                },
              },
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        }),
      );
      await expect(mintAdminSession(synthConfig)).rejects.toThrow(
        /did not return a verified platform_admin session/,
      );
    });
  });

  it("getSessionExpectRejected accepts exact 1b9f3364 401 JWT_INVALID and rejects 429, 500, 503, wrong 401/403, missing fields, drifted SHA, and non-JSON", async () => {
    // 1. Exact product contract passes
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = input instanceof URL ? input.toString() : String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(url).toBe("https://api.synthetic.invalid/api/auth/session");
        expect(init?.method).toBe("GET");
        expect(headers.authorization).toBeUndefined();
        expect(headers["x-serverless-authorization"]).toBe(`Bearer ${synthConfig.apiIdToken}`);
        expect(headers["x-drts-authorization"]).toBe(`Bearer ${synthPersonaToken}`);
        return jsonResponse(401, {
          error: {
            code: "JWT_INVALID",
            message: "Bearer token is invalid or expired.",
            details: { route: "/api/auth/session" },
            retryable: false,
            trace_id: "00000000-0000-4000-8000-000000000101",
          },
        });
      }),
    );
    await expect(getSessionExpectRejected(synthConfig, synthPersonaToken)).resolves.toBeUndefined();

    // 2. Non-contract responses MUST all fail with safe diagnostics
    const rejections: Array<{ label: string; makeResponse: () => Response; pattern: RegExp }> = [
      {
        label: "429 throttler",
        makeResponse: () =>
          jsonResponse(429, { status_code: 429, message: "ThrottlerException: Too Many Requests" }),
        pattern: /got HTTP 429 code=<missing-error-envelope>/,
      },
      {
        label: "500 internal error",
        makeResponse: () =>
          jsonResponse(500, {
            error: { code: "INTERNAL_SERVER_ERROR", message: "An unexpected error occurred.", retryable: false, trace_id: "t-500" },
          }),
        pattern: /got HTTP 500 code=INTERNAL_SERVER_ERROR/,
      },
      {
        label: "503 unavailable",
        makeResponse: () =>
          jsonResponse(503, {
            error: { code: "SERVICE_UNAVAILABLE", message: "Upstream down", retryable: true, trace_id: "t-503" },
          }),
        pattern: /got HTTP 503 code=SERVICE_UNAVAILABLE/,
      },
      {
        label: "401 wrong code (AUTHENTICATION_FAILED)",
        makeResponse: () =>
          jsonResponse(401, {
            error: { code: "AUTHENTICATION_FAILED", message: "Wrong endpoint code", retryable: false, trace_id: "t-401a" },
          }),
        pattern: /got HTTP 401 code=AUTHENTICATION_FAILED/,
      },
      {
        label: "401 wrong code (AUTH_REQUIRED)",
        makeResponse: () =>
          jsonResponse(401, {
            error: { code: "AUTH_REQUIRED", message: "Bearer token required", retryable: false, trace_id: "t-401b" },
          }),
        pattern: /got HTTP 401 code=AUTH_REQUIRED/,
      },
      {
        label: "401 missing error.code",
        makeResponse: () => jsonResponse(401, { error: { message: "Unauthorized" } }),
        pattern: /got HTTP 401 code=<missing-error-code>/,
      },
      {
        label: "401 missing error.message",
        makeResponse: () =>
          jsonResponse(401, { error: { code: "JWT_INVALID", retryable: false, trace_id: "t-nomsg" } }),
        pattern: /got HTTP 401 code=JWT_INVALID reason=invalid_error_message/,
      },
      {
        label: "401 missing error.retryable",
        makeResponse: () =>
          jsonResponse(401, { error: { code: "JWT_INVALID", message: "Invalid", trace_id: "t-noretry" } }),
        pattern: /got HTTP 401 code=JWT_INVALID reason=missing_or_invalid_retryable/,
      },
      {
        label: "401 missing error.trace_id",
        makeResponse: () =>
          jsonResponse(401, { error: { code: "JWT_INVALID", message: "Invalid", retryable: false } }),
        pattern: /got HTTP 401 code=JWT_INVALID reason=missing_trace_id/,
      },
      {
        label: "401 empty body",
        makeResponse: () => jsonResponse(401, undefined),
        pattern: /got HTTP 401 reason=missing_error_envelope/,
      },
      {
        label: "403 forbidden",
        makeResponse: () =>
          jsonResponse(403, {
            error: { code: "AUTH_REALM_DENIED", message: "Realm denied", retryable: false, trace_id: "t-403" },
          }),
        pattern: /got HTTP 403 code=AUTH_REALM_DENIED/,
      },
      {
        label: "403 carrying JWT_INVALID",
        makeResponse: () =>
          jsonResponse(403, {
            error: { code: "JWT_INVALID", message: "Status mismatch", retryable: false, trace_id: "t-403b" },
          }),
        pattern: /got HTTP 403 code=JWT_INVALID/,
      },
      {
        label: "non-JSON 503 HTML page with sensitive markers",
        makeResponse: () =>
          rawResponse(503, `<html>503 ops@example.com eyJhbGciOiJIUzI1NiJ9.payload</html>`),
        pattern: /Non-JSON response body \(status 503, length \d+\)/,
      },
      {
        label: "non-JSON 401 text",
        makeResponse: () => rawResponse(401, "Unauthorized"),
        pattern: /Non-JSON response body \(status 401, length 12\)/,
      },
      {
        label: "drifted candidate SHA even on 401 JWT_INVALID",
        makeResponse: () =>
          jsonResponse(
            401,
            { error: { code: "JWT_INVALID", message: "Bearer token is invalid or expired.", retryable: false, trace_id: "t-sha" } },
            "0".repeat(40),
          ),
        pattern: /candidate SHA changed mid-run/,
      },
    ];

    for (const r of rejections) {
      vi.stubGlobal("fetch", vi.fn(async () => r.makeResponse()));
      let caught: Error | undefined;
      try {
        await getSessionExpectRejected(synthConfig, synthPersonaToken);
      } catch (error) {
        caught = error as Error;
      }
      expect(caught, `${r.label} must reject`).toBeInstanceOf(Error);
      expect(caught!.message, r.label).toMatch(r.pattern);
      expect(caught!.message, `${r.label} must not leak @/eyJ`).not.toMatch(/@|eyJ/);
      assertNoLeakedSecretsInEvidence({ error: caught!.message }, forbidden);
    }
  });

  it("passwordLoginExpectDenied accepts exact 1b9f3364 401 AUTHENTICATION_FAILED and rejects 429, 500, 503, wrong 401/403, missing fields, drifted SHA, and non-JSON", async () => {
    const loginInput = {
      email: synthEmail,
      password: synthPassword,
      partnerId: synthEntrySlug,
    };

    // 1. Exact product contract passes
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = input instanceof URL ? input.toString() : String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(url).toBe("https://api.synthetic.invalid/api/auth/partner/password-login");
        expect(init?.method).toBe("POST");
        // This is an OpenRoute with no appToken: the invoker id_token must
        // travel only in x-serverless-authorization, never in `authorization`
        // -- FLEET-HOSTED-OPEN-ROUTE-INVOKER-HEADER-20261208, reproducing
        // hosted run ci-integ 47945891921's 401 JWT_INVALID on this exact call.
        expect(headers.authorization).toBeUndefined();
        expect(headers["x-serverless-authorization"]).toBe(`Bearer ${synthConfig.apiIdToken}`);
        expect(headers["x-drts-authorization"]).toBeUndefined();
        expect(JSON.parse(String(init?.body))).toEqual(loginInput);
        return jsonResponse(401, {
          error: {
            code: "AUTHENTICATION_FAILED",
            message: "The email or password is incorrect, or the account is not available.",
            retryable: false,
            trace_id: "00000000-0000-4000-8000-000000000201",
          },
        });
      }),
    );
    await expect(passwordLoginExpectDenied(synthConfig, loginInput)).resolves.toBeUndefined();

    // 2. Non-contract responses MUST all fail with safe diagnostics
    const rejections: Array<{ label: string; makeResponse: () => Response; pattern: RegExp }> = [
      {
        label: "429 throttler",
        makeResponse: () =>
          jsonResponse(429, { status_code: 429, message: "ThrottlerException: Too Many Requests" }),
        pattern: /got HTTP 429 code=<missing-error-envelope>/,
      },
      {
        label: "500 internal error",
        makeResponse: () =>
          jsonResponse(500, {
            error: { code: "INTERNAL_SERVER_ERROR", message: "An unexpected error occurred.", retryable: false, trace_id: "t-500" },
          }),
        pattern: /got HTTP 500 code=INTERNAL_SERVER_ERROR/,
      },
      {
        label: "503 password login unavailable",
        makeResponse: () =>
          jsonResponse(503, {
            error: { code: "PASSWORD_LOGIN_UNAVAILABLE", message: "Unavailable", retryable: false, trace_id: "t-503" },
          }),
        pattern: /got HTTP 503 code=PASSWORD_LOGIN_UNAVAILABLE/,
      },
      {
        label: "401 wrong code (JWT_INVALID)",
        makeResponse: () =>
          jsonResponse(401, {
            error: { code: "JWT_INVALID", message: "Wrong code for password login", retryable: false, trace_id: "t-401a" },
          }),
        pattern: /got HTTP 401 code=JWT_INVALID/,
      },
      {
        label: "401 missing error.code",
        makeResponse: () => jsonResponse(401, { error: { message: "Denied" } }),
        pattern: /got HTTP 401 code=<missing-error-code>/,
      },
      {
        label: "401 missing error.message",
        makeResponse: () =>
          jsonResponse(401, { error: { code: "AUTHENTICATION_FAILED", retryable: false, trace_id: "t-nomsg" } }),
        pattern: /got HTTP 401 code=AUTHENTICATION_FAILED reason=invalid_error_message/,
      },
      {
        label: "401 missing error.retryable",
        makeResponse: () =>
          jsonResponse(401, { error: { code: "AUTHENTICATION_FAILED", message: "Denied", trace_id: "t-noretry" } }),
        pattern: /got HTTP 401 code=AUTHENTICATION_FAILED reason=missing_or_invalid_retryable/,
      },
      {
        label: "401 missing error.trace_id",
        makeResponse: () =>
          jsonResponse(401, { error: { code: "AUTHENTICATION_FAILED", message: "Denied", retryable: false } }),
        pattern: /got HTTP 401 code=AUTHENTICATION_FAILED reason=missing_trace_id/,
      },
      {
        label: "401 empty body",
        makeResponse: () => jsonResponse(401, undefined),
        pattern: /got HTTP 401 reason=missing_error_envelope/,
      },
      {
        label: "403 forbidden",
        makeResponse: () =>
          jsonResponse(403, {
            error: { code: "FORBIDDEN", message: "Forbidden", retryable: false, trace_id: "t-403" },
          }),
        pattern: /got HTTP 403 code=FORBIDDEN/,
      },
      {
        label: "403 carrying AUTHENTICATION_FAILED",
        makeResponse: () =>
          jsonResponse(403, {
            error: { code: "AUTHENTICATION_FAILED", message: "Status mismatch", retryable: false, trace_id: "t-403b" },
          }),
        pattern: /got HTTP 403 code=AUTHENTICATION_FAILED/,
      },
      {
        label: "201 unexpected login success",
        makeResponse: () =>
          jsonResponse(201, { data: { access_token: synthPersonaToken, token_type: "Bearer" } }),
        pattern: /got HTTP 201 code=<missing-error-envelope>/,
      },
      {
        label: "non-JSON 502 HTML page with sensitive markers",
        makeResponse: () =>
          rawResponse(502, `<html>502 ${synthEmail} ${synthPassword} eyJhbGciOiJIUzI1NiJ9</html>`),
        pattern: /Non-JSON response body \(status 502, length \d+\)/,
      },
      {
        label: "drifted candidate SHA even on 401 AUTHENTICATION_FAILED",
        makeResponse: () =>
          jsonResponse(
            401,
            { error: { code: "AUTHENTICATION_FAILED", message: "Denied", retryable: false, trace_id: "t-sha" } },
            null,
          ),
        pattern: /candidate SHA changed mid-run/,
      },
    ];

    for (const r of rejections) {
      vi.stubGlobal("fetch", vi.fn(async () => r.makeResponse()));
      let caught: Error | undefined;
      try {
        await passwordLoginExpectDenied(synthConfig, loginInput);
      } catch (error) {
        caught = error as Error;
      }
      expect(caught, `${r.label} must reject`).toBeInstanceOf(Error);
      expect(caught!.message, r.label).toMatch(r.pattern);
      expect(caught!.message, `${r.label} must not leak @/eyJ`).not.toMatch(/@|eyJ/);
      assertNoLeakedSecretsInEvidence({ error: caught!.message }, forbidden);
    }
  });

  it("preserves LIFO cleanup order and membership/invitation readbacks when a session denial check gets 503", async () => {
    const trace: string[] = [];
    const tokenP1 = "synth-token-p1";
    const tokenP2 = "synth-token-p2";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = new URL(input instanceof URL ? input.toString() : String(input));
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (url.pathname === "/api/identity/step-up-proofs") {
          return jsonResponse(201, {
            data: { required: true, step_up_reference: "stepup_synth_1" },
          });
        }
        if (url.pathname.endsWith("/deactivate")) {
          const membershipId = url.pathname.split("/").slice(-2, -1)[0]!;
          trace.push(`deactivate:${membershipId}`);
          return jsonResponse(201, {
            data: { membership_id: membershipId, status: "disabled" },
          });
        }
        if (url.pathname.endsWith("/invitations")) {
          const slug = url.searchParams.get("entrySlug");
          const invId = slug === "entry-p1" ? "inv_p1" : "inv_p2";
          trace.push(`readback-invitation:${invId}`);
          return jsonResponse(200, {
            data: {
              items: [
                {
                  invitation_id: invId,
                  accepted_at: "2026-12-03T15:00:00.000Z",
                  revoked_at: null,
                },
              ],
            },
          });
        }
        if (url.pathname.endsWith("/human-roles")) {
          const slug = url.searchParams.get("entrySlug");
          const memId = slug === "entry-p1" ? "mem_p1" : "mem_p2";
          trace.push(`readback-membership:${memId}`);
          return jsonResponse(200, {
            data: { items: [{ membership_id: memId, status: "disabled" }] },
          });
        }
        if (url.pathname === "/api/auth/session") {
          const bearer = headers["x-drts-authorization"];
          if (bearer === `Bearer ${tokenP2}`) {
            trace.push("verify-session:p2:503");
            return jsonResponse(503, {
              error: { code: "SERVICE_UNAVAILABLE", message: "Transient 503", retryable: true, trace_id: "t-503" },
            });
          }
          trace.push("verify-session:p1:401");
          return jsonResponse(401, {
            error: {
              code: "JWT_INVALID",
              message: "Bearer token is invalid or expired.",
              details: { route: "/api/auth/session" },
              retryable: false,
              trace_id: "t-401",
            },
          });
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );

    const handleP1 = createScopedStaffCleanupHandle({ invitationId: "inv_p1", membershipId: "mem_p1" });
    handleP1.setIssuedToken(tokenP1);
    const handleP2 = createScopedStaffCleanupHandle({ invitationId: "inv_p2", membershipId: "mem_p2" });
    handleP2.setIssuedToken(tokenP2);

    const makeRealOps = (entrySlug: string) => ({
      deactivateMember: (membershipId: string) =>
        deactivateMember(synthConfig, synthAdminToken, {
          fleetPartnerId: synthFleetPartnerId,
          entrySlug,
          membershipId,
        }),
      verifyInvitationNotPending: (invitationId: string) =>
        verifyInvitationNotPendingReadback(synthConfig, synthAdminToken, {
          fleetPartnerId: synthFleetPartnerId,
          entrySlug,
          invitationId,
        }),
      verifyMembershipDisabled: (membershipId: string) =>
        verifyMembershipDisabledReadback(synthConfig, synthAdminToken, {
          fleetPartnerId: synthFleetPartnerId,
          entrySlug,
          membershipId,
        }),
      verifySessionRejected: (token: string) => getSessionExpectRejected(synthConfig, token),
    });

    const tasks: CleanupTask[] = [
      {
        label: `deactivate fleet partner (${synthFleetPartnerId})`,
        run: async () => {
          trace.push(`deactivate-fleet-partner:${synthFleetPartnerId}`);
        },
      },
      {
        label: "deactivate+revoke entry entry-p1",
        run: async () => {
          trace.push("deactivate+revoke-entry:entry-p1");
        },
      },
      handleP1.toCleanupTask("deactivate member (admin in entry-p1)", makeRealOps("entry-p1")),
      handleP2.toCleanupTask("deactivate member (ops in entry-p2)", makeRealOps("entry-p2")),
    ];

    const cleanupResults = await runBoundedCleanup(tasks);

    // Persona 2 fails on 503 session denial, yet exact LIFO cleanup continues for Persona 1, entry, and fleet partner
    expect(trace).toEqual([
      "deactivate:mem_p2",
      "readback-invitation:inv_p2",
      "readback-membership:mem_p2",
      "verify-session:p2:503",
      "deactivate:mem_p1",
      "readback-invitation:inv_p1",
      "readback-membership:mem_p1",
      "verify-session:p1:401",
      "deactivate+revoke-entry:entry-p1",
      `deactivate-fleet-partner:${synthFleetPartnerId}`,
    ]);
    expect(cleanupResults).toEqual([
      {
        label: "deactivate member (ops in entry-p2)",
        outcome: "failed",
        error: "Revoked session check must return HTTP 401 JWT_INVALID; got HTTP 503 code=SERVICE_UNAVAILABLE",
      },
      { label: "deactivate member (admin in entry-p1)", outcome: "cleaned" },
      { label: "deactivate+revoke entry entry-p1", outcome: "cleaned" },
      { label: `deactivate fleet partner (${synthFleetPartnerId})`, outcome: "cleaned" },
    ]);

    const receipt = buildFindingsReceipt({
      candidateSha: liveSha,
      runId: "fhrh-1b9f3364d854-replay",
      primaryError: null,
      cleanupResults,
      httpCalls: [],
      forbiddenSecrets: [...forbidden, tokenP1, tokenP2],
    });
    expect(receipt.status).toBe("failed");
    expect(receipt.cleanupFailure).toContain("got HTTP 503 code=SERVICE_UNAVAILABLE");
    expect(JSON.stringify(receipt)).not.toMatch(/@|eyJ/);
    expect(() =>
      assertNoLeakedSecretsInEvidence(receipt, [...forbidden, tokenP1, tokenP2]),
    ).not.toThrow();
    expect(combineRunFailures(null, cleanupResults)).toContain("got HTTP 503 code=SERVICE_UNAVAILABLE");
  });
});
