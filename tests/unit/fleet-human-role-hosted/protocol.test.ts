import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertDeactivatedMemberResponse,
  assertInvitationNotPendingInList,
  assertMembershipDisabledInHumanRoles,
  assertNoLeakedSecretsInEvidence,
  assertRevokedInvitationResponse,
  cleanupAllSucceeded,
  combineRunFailures,
  createScopedStaffCleanupHandle,
  describeCleanupFailures,
  isAcceptedPostMutationStatus,
  isDriverAffiliationCurrentlyActive,
  maskLines,
  normalizeApiResponse,
  parseInviteIssuedIds,
  parseInviteIssuedResponse,
  parseSessionResponse,
  requireCandidateShaHeader,
  requireMatchingInvitationExpiry,
  resolveSecondFleetFixtureRefs,
  resolveSiblingScriptPath,
  runBoundedCleanup,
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
