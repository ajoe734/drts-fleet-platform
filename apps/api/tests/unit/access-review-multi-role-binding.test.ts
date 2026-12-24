import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IAM_TENANT_ROLE_POLICY_DEFINITIONS } from "@drts/contracts";
import type {
  AccessReviewItemRecord,
  CreateAccessReviewCampaignCommand,
  IamAccessReviewDecisionCommand,
  IdentityContext,
} from "@drts/contracts";

import { AccessReviewService } from "../../src/modules/identity/access-review.service";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";

// DEV-FIX-F4F0414422A6EBEC (origin card OPS-JOB-ROLE-ASSIGNMENT-20261222).
// AccessReviewService and IdentityRepository are the production classes; the
// repository runs on its own in-memory store because no database is injected.
const NOW = "2026-12-22T12:00:00.000Z";
const PAST = "2026-12-01T00:00:00.000Z";
const FUTURE = "2027-01-31T00:00:00.000Z";
// A dedicated tenant keeps the repository's built-in default accounts out of scope.
const TENANT_ID = "tenant_fixture_access_review";
const REVIEWER_ID = "principal_fixture_reviewer";

const reviewer = {
  actorType: "platform_admin",
  actorId: REVIEWER_ID,
  realm: "platform",
  tenantId: null,
} as unknown as IdentityContext;

describe("AccessReviewService multi-role bindings", () => {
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

  async function seedMember(key: string) {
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
      realm: "tenant",
      scopeRef: TENANT_ID,
      tenantId: TENANT_ID,
      partnerId: null,
      status: "active",
      invitedByPrincipalId: null,
      invitationId: null,
      createdAt: PAST,
      updatedAt: PAST,
    });
    return { principalId, membershipId };
  }

  async function seedBinding(
    membershipId: string,
    roleCode: string,
    validFrom = PAST,
    validTo: string | null = null,
  ) {
    const roleBindingId = `${membershipId}:${roleCode}`;
    await repository.ensureRoleBindingRecord({
      roleBindingId,
      sourceRef: `fixture_binding:${roleBindingId}`,
      membershipId,
      roleCode,
      grantedByPrincipalId: null,
      approvalId: null,
      validFrom,
      validTo,
      createdAt: PAST,
      updatedAt: PAST,
    });
    return roleBindingId;
  }

  function createCampaign(
    overrides: Partial<CreateAccessReviewCampaignCommand> = {},
  ) {
    return service.createCampaign(
      {
        title: "Multi-role access review",
        realm: "tenant",
        tenantId: TENANT_ID,
        reviewerPrincipalId: REVIEWER_ID,
        deadlineAt: FUTURE,
        ...overrides,
      },
      reviewer,
    );
  }

  function decide(
    item: AccessReviewItemRecord,
    decision: IamAccessReviewDecisionCommand["decision"],
    reducedRoleCode?: string,
  ) {
    return service.decideReviewItem(
      item.reviewId,
      {
        reviewId: item.reviewId,
        decision,
        ...(reducedRoleCode ? { reducedRoleCode } : {}),
        mutation: {
          reasonCode: "FIXTURE_REVIEW",
          expectedVersion: item.version,
        },
      } as IamAccessReviewDecisionCommand,
      reviewer,
    );
  }

  const bindingPairs = (items: AccessReviewItemRecord[]) =>
    items.map((item) => [item.membershipId, item.roleBindingId, item.roleCode]);

  it("lists every effective binding of each membership as its own item", async () => {
    const multi = await seedMember("multi");
    const other = await seedMember("other");
    const dispatcher = await seedBinding(multi.membershipId, "ops_dispatcher");
    // Interleaved so that a membership's bindings are not contiguous.
    const otherRole = await seedBinding(other.membershipId, "ops_viewer");
    const supervisor = await seedBinding(multi.membershipId, "ops_supervisor");
    const auditor = await seedBinding(
      multi.membershipId,
      "ops_auditor",
      PAST,
      FUTURE,
    );

    const { campaign, items } = await createCampaign();

    expect(bindingPairs(items)).toEqual([
      [multi.membershipId, dispatcher, "ops_dispatcher"],
      [multi.membershipId, supervisor, "ops_supervisor"],
      [multi.membershipId, auditor, "ops_auditor"],
      [other.membershipId, otherRole, "ops_viewer"],
    ]);
    expect(new Set(items.map((item) => item.reviewId)).size).toBe(4);
    expect(items.slice(0, 3).map((item) => item.targetPrincipalId)).toEqual(
      Array(3).fill(multi.principalId),
    );

    const stored = await service.getCampaign(campaign.campaignId, reviewer);
    expect(stored.items).toEqual(items);
  });

  it("excludes expired, not-yet-effective and unparseable bindings", async () => {
    const { membershipId } = await seedMember("windowed");
    await seedBinding(
      membershipId,
      "expired",
      PAST,
      "2026-12-21T00:00:00.000Z",
    );
    await seedBinding(membershipId, "expires_now", PAST, NOW);
    await seedBinding(membershipId, "future", "2026-12-23T00:00:00.000Z");
    await seedBinding(membershipId, "bad_from", "not-a-date");
    await seedBinding(membershipId, "bad_to", PAST, "not-a-date");
    const startsNow = await seedBinding(membershipId, "starts_now", NOW);

    const { items } = await createCampaign();

    expect(bindingPairs(items)).toEqual([
      [membershipId, startsNow, "starts_now"],
    ]);
  });

  it("keeps one member item when a membership has no effective binding", async () => {
    const unbound = await seedMember("unbound");
    const lapsed = await seedMember("lapsed");
    await seedBinding(lapsed.membershipId, "expired", PAST, NOW);
    await seedBinding(lapsed.membershipId, "future", FUTURE);

    const { items } = await createCampaign();

    expect(bindingPairs(items)).toEqual([
      [unbound.membershipId, null, "member"],
      [lapsed.membershipId, null, "member"],
    ]);
  });

  it("produces the same item as before for a single-role account", async () => {
    const { principalId, membershipId } = await seedMember("single");
    const roleBindingId = await seedBinding(membershipId, "ops_dispatcher");

    const { campaign, items } = await createCampaign();

    expect(items).toEqual([
      {
        reviewId: expect.stringMatching(/^ar_[0-9a-f]{16}$/),
        campaignId: campaign.campaignId,
        targetPrincipalId: principalId,
        membershipId,
        roleBindingId,
        tenantId: TENANT_ID,
        roleCode: "ops_dispatcher",
        status: "pending",
        sessionRevoked: false,
        version: 1,
        createdAt: NOW,
        updatedAt: NOW,
        // Not a tenant role, so there is nothing to reduce it to.
        remediation: {
          removeBlockedReason: null,
          reducibleRoleCodes: [],
          reduceBlockedReason: "no_lower_role",
        },
      },
    ]);
  });

  it("decides each role separately and completes only after the last one", async () => {
    const { membershipId } = await seedMember("decided");
    await seedBinding(membershipId, "role_a");
    await seedBinding(membershipId, "tenant_ops_admin");
    await seedBinding(membershipId, "role_c");
    const { campaign, items } = await createCampaign();
    expect(items).toHaveLength(3);
    const [a, b, c] = items as [
      AccessReviewItemRecord,
      AccessReviewItemRecord,
      AccessReviewItemRecord,
    ];

    await decide(a, "certify");
    await decide(b, "reduce", "tenant_viewer");
    const partial = await service.getCampaign(campaign.campaignId, reviewer);
    expect(partial.campaign.status).toBe("active");
    expect(partial.items.map((item) => item.status)).toEqual([
      "certified",
      "reduced",
      "pending",
    ]);

    await decide(c, "remove");
    const done = await service.getCampaign(campaign.campaignId, reviewer);
    expect(done.campaign.status).toBe("completed");
    expect(
      done.items.map((item) => [
        item.roleCode,
        item.status,
        item.reducedRoleCode,
        item.sessionRevoked,
      ]),
    ).toEqual([
      ["role_a", "certified", null, false],
      ["tenant_ops_admin", "reduced", "tenant_viewer", true],
      ["role_c", "removed", null, true],
    ]);
  });

  it("applies the overdue auto-revoke policy to every listed role", async () => {
    const { membershipId } = await seedMember("overdue");
    await seedBinding(membershipId, "role_a");
    await seedBinding(membershipId, "role_b");
    const { campaign } = await createCampaign({
      deadlineAt: PAST,
      overduePolicy: "auto_revoke",
    });

    await expect(service.evaluateOverdueCampaigns()).resolves.toEqual({
      overdueCampaignCount: 1,
      overdueItemCount: 2,
      remediatedItemCount: 2,
    });
    const { items } = await service.getCampaign(campaign.campaignId, reviewer);
    expect(items.map((item) => [item.roleCode, item.status])).toEqual([
      ["role_a", "removed"],
      ["role_b", "removed"],
    ]);
  });

  // tenant_finance_admin has fewer permissions than tenant_ops_admin, but some
  // that tenant_ops_admin does not have.
  it.each([
    ["tenant_admin", ["tenant_finance_admin", "tenant_viewer"]],
    ["tenant_ops_admin", ["tenant_viewer"]],
    ["tenant_finance_admin", ["tenant_viewer"]],
    ["tenant_viewer", []],
  ])("reduces %s only to roles inside its permissions", async (from, to) => {
    const { membershipId } = await seedMember("reduced");
    await seedBinding(membershipId, from);
    const { items } = await createCampaign();
    const item = items[0]!;
    expect(item.remediation?.reducibleRoleCodes).toEqual(to);

    const others = IAM_TENANT_ROLE_POLICY_DEFINITIONS.map(
      ({ roleCode }) => roleCode,
    ).filter((roleCode) => !to.includes(roleCode));
    for (const roleCode of others)
      await expect(decide(item, "reduce", roleCode)).rejects.toMatchObject({
        code: "ACCESS_REVIEW_REDUCED_ROLE_NOT_ALLOWED",
      });
    expect(
      (await repository.findRoleBindingsByMembershipId(membershipId)).map(
        ({ roleCode, validTo }) => [roleCode, validTo],
      ),
    ).toEqual([[from, null]]);
  });
});
