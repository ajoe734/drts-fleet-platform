import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OPS_JOB_ROLES, type IdentityContext } from "@drts/contracts";

import { AccessReviewService } from "../../src/modules/identity/access-review.service";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";

// ACCESS-REVIEW-OPS-REALM-LISTING-20261224: campaign realm "operations" maps to
// membership realm "ops"; empty scope yields zero items (no principal fallback).
const NOW = "2026-12-24T12:00:00.000Z";
const PAST = "2026-12-01T00:00:00.000Z";
const FUTURE = "2027-01-31T00:00:00.000Z";
const REVIEWER_ID = "principal_fixture_reviewer";
const reviewer = {
  actorType: "platform_admin",
  actorId: REVIEWER_ID,
  realm: "platform",
  tenantId: null,
} as unknown as IdentityContext;

describe("AccessReviewService operations realm listing", () => {
  let repository: IdentityRepository;
  let service: AccessReviewService;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    repository = new IdentityRepository();
    service = new AccessReviewService(repository);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function seed(
    key: string,
    realm: string,
    roles: Array<[string] | [string, string] | [string, string, string | null]>,
  ) {
    const principalId = `principal_fixture_${key}`;
    const membershipId = `membership_fixture_${key}`;
    await repository.ensurePrincipalRecord({
      principalId,
      sourceRef: `fixture_principal:${key}`,
      issuer: "fixture_idp",
      subject: `subject_${key}`,
      principalType: "human",
      email: `${key}@example.com`,
      emailVerified: true,
      displayName: key,
      status: "active",
      createdAt: PAST,
      updatedAt: PAST,
    });
    await repository.ensureMembershipRecord({
      membershipId,
      sourceRef: `fixture_membership:${key}`,
      principalId,
      realm,
      scopeRef: realm,
      tenantId: null,
      partnerId: null,
      status: "active",
      invitedByPrincipalId: null,
      invitationId: null,
      createdAt: PAST,
      updatedAt: PAST,
    } as never);
    for (const role of roles) {
      const roleCode = role[0];
      const validFrom = role[1] ?? PAST;
      const validTo = role[2] ?? null;
      await repository.ensureRoleBindingRecord({
        roleBindingId: `${membershipId}:${roleCode}`,
        sourceRef: `fixture_binding:${membershipId}:${roleCode}`,
        membershipId,
        roleCode,
        grantedByPrincipalId: null,
        approvalId: null,
        validFrom,
        validTo,
        createdAt: PAST,
        updatedAt: PAST,
      });
    }
    return { principalId, membershipId };
  }

  const create = (realm: string, overduePolicy?: "auto_revoke") =>
    service.createCampaign(
      {
        title: "Ops review",
        realm,
        reviewerPrincipalId: REVIEWER_ID,
        deadlineAt: FUTURE,
        ...(overduePolicy ? { overduePolicy } : {}),
      } as never,
      reviewer,
    );

  it("lists every effective role of an Ops account, keeps realm operations, excludes other realms", async () => {
    const ops = await seed("ops", "ops", [
      ["ops_user"],
      ...OPS_JOB_ROLES.map((role): [string] => [role]),
    ]);
    await seed("tenant", "tenant", [["tenant_admin"]]);
    await seed("platform", "platform", [["platform_admin"]]);
    await seed("expired", "ops", [
      ["old_role", PAST, "2026-12-10T00:00:00.000Z"],
    ]);
    await seed("future", "ops", [["new_role", "2026-12-30T00:00:00.000Z"]]);

    const { campaign, items } = await create("operations");
    expect(campaign.realm).toBe("operations");
    // Assert the whole listing: exactly one item per role of the Ops
    // account and nobody else (no other realm, no expired/future roles).
    // Expired / not-yet-effective roles are never listed; their (otherwise
    // role-less) active membership shows only as a "member" placeholder.
    expect(
      items.map((i) => [i.targetPrincipalId, i.roleCode, i.roleBindingId]),
    ).toEqual([
      ...["ops_user", ...OPS_JOB_ROLES].map((role) => [
        ops.principalId,
        role,
        `${ops.membershipId}:${role}`,
      ]),
      ["principal_fixture_expired", "member", null],
      ["principal_fixture_future", "member", null],
    ]);
  });

  it("creates zero items and revokes nobody when the scope is empty", async () => {
    await seed("tenant", "tenant", [["tenant_admin"]]);
    const revoke = vi.spyOn(repository, "revokeSessionsForPrincipal");
    const { campaign, items } = await create("operations", "auto_revoke");
    expect(items).toEqual([]);

    vi.setSystemTime(new Date("2027-03-01T00:00:00.000Z"));
    await expect(service.evaluateOverdueCampaigns()).resolves.toEqual({
      overdueCampaignCount: 1,
      overdueItemCount: 0,
      remediatedItemCount: 0,
    });
    expect(revoke).not.toHaveBeenCalled();
    expect(campaign.realm).toBe("operations");
  });
});
