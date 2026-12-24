import {
  ForbiddenException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";

import { afterEach, describe, beforeEach, it, expect, vi } from "vitest";

import { OPS_JOB_ROLES, type IdentityContext } from "@drts/contracts";

import { DatabaseService } from "../../src/common/db";

import { AccessReviewService } from "../../src/modules/identity/access-review.service";
import { AccessReviewController } from "../../src/modules/identity/access-review.controller";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import { SecurityEventsService } from "../../src/modules/security-events/security-events.service";

describe("Privileged Access Review Campaigns Integration Tests (IAM-GOV-001)", () => {
  let service: AccessReviewService;
  let controller: AccessReviewController;
  let identityRepo: IdentityRepository;
  let securityEventsService: SecurityEventsService;

  beforeEach(() => {
    identityRepo = new IdentityRepository();
    securityEventsService = new SecurityEventsService();
    service = new AccessReviewService(
      identityRepo,
      undefined,
      securityEventsService,
    );
    controller = new AccessReviewController(service);

    // Seed test principal and membership into fallback repository
    identityRepo.ensurePrincipalRecord({
      principalId: "usr_target_01",
      sourceRef: "test_target_01",
      issuer: "test_idp",
      subject: "sub_target_01",
      principalType: "human",
      emailNormalized: "target01@example.com",
      emailVerified: true,
      displayName: "Target User 01",
      status: "active",
      accountStatus: "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      record: {},
    });

    identityRepo.ensureMembershipRecord({
      membershipId: "mem_target_01",
      sourceRef: "test_mem_target_01",
      principalId: "usr_target_01",
      realm: "tenant",
      scopeRef: "tenant_alpha",
      tenantId: "tenant_alpha",
      status: "active",
      membershipStatus: "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      record: {},
    });

    identityRepo.ensureMembershipRecord({
      membershipId: "mem_target_01_platform",
      sourceRef: "test_mem_target_01_platform",
      principalId: "usr_target_01",
      realm: "platform",
      scopeRef: "platform:root",
      tenantId: null,
      status: "active",
      membershipStatus: "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      record: {},
    });
  });

  describe("1. Durable Campaign Scope and Reviewer Ownership", () => {
    it("creates a campaign with durable scope, assigned reviewer, and auto-populated review items", async () => {
      const actor = {
        actorType: "user",
        actorId: "usr_reviewer_01",
        realm: "platform",
        roles: ["platform_admin"],
        scopes: ["identity:access-reviews:manage"],
      };

      const result = await service.createCampaign(
        {
          title: "Q3 Privileged Access Review",
          realm: "tenant",
          tenantId: "tenant_alpha",
          reviewerPrincipalId: "usr_reviewer_01",
          deadlineAt: new Date(Date.now() + 86400000).toISOString(),
          overduePolicy: "alert_only",
        },
        actor as any,
      );

      expect(result.campaign).toBeDefined();
      expect(result.campaign.campaignId).toMatch(/^arc_/);
      expect(result.campaign.title).toBe("Q3 Privileged Access Review");
      expect(result.campaign.reviewerPrincipalId).toBe("usr_reviewer_01");
      expect(result.campaign.tenantId).toBe("tenant_alpha");
      expect(result.campaign.status).toBe("active");

      expect(result.items.length).toBeGreaterThan(0);
      const targetItem = result.items.find(
        (i) => i.targetPrincipalId === "usr_target_01",
      );
      expect(targetItem).toBeDefined();
      expect(targetItem?.status).toBe("pending");
      expect(targetItem?.sessionRevoked).toBe(false);

      // Verify campaign is queryable via controller
      const fetched = await controller.getPlatformCampaignDetail(
        result.campaign.campaignId,
        actor as any,
      );
      expect(fetched.data.campaign.campaignId).toBe(result.campaign.campaignId);
      expect(fetched.data.items.length).toBe(result.items.length);
    });
  });

  describe("2. Tenant Bounded Certify, Reduce, and Remove Decisions", () => {
    it("allows valid certify, reduce, and remove decisions within tenant boundary", async () => {
      const actor = {
        actorType: "user",
        actorId: "usr_reviewer_01",
        realm: "tenant",
        tenantId: "tenant_alpha",
        roles: ["tenant_admin"],
        scopes: ["identity:access-reviews:certify"],
      };

      const { campaign, items } = await service.createCampaign(
        {
          title: "Tenant Alpha Security Review",
          realm: "tenant",
          tenantId: "tenant_alpha",
          reviewerPrincipalId: "usr_reviewer_01",
          deadlineAt: new Date(Date.now() + 86400000).toISOString(),
        },
        actor as any,
      );

      const item = items[0];

      // Certify decision
      const certifyResult = await service.decideReviewItem(
        item.reviewId,
        {
          reviewId: item.reviewId,
          decision: "certify",
          mutation: {
            reasonCode: "ANNUAL_CERTIFICATION",
            expectedVersion: item.version,
          },
        },
        actor as any,
      );
      expect(certifyResult.item.status).toBe("certified");
      expect(certifyResult.item.decision).toBe("certify");

      // Reduce decision
      const reduceResult = await service.decideReviewItem(
        item.reviewId,
        {
          reviewId: item.reviewId,
          decision: "reduce",
          reducedRoleCode: "operator_viewer",
          mutation: {
            reasonCode: "EXCESSIVE_PRIVILEGE_REDUCTION",
            expectedVersion: certifyResult.item.version,
          },
        },
        actor as any,
      );
      expect(reduceResult.item.status).toBe("reduced");
      expect(reduceResult.item.reducedRoleCode).toBe("operator_viewer");

      // Remove decision
      const removeResult = await service.decideReviewItem(
        item.reviewId,
        {
          reviewId: item.reviewId,
          decision: "remove",
          mutation: {
            reasonCode: "ACCESS_REVOCATION",
            expectedVersion: reduceResult.item.version,
          },
        },
        actor as any,
      );
      expect(removeResult.item.status).toBe("removed");
      expect(removeResult.item.sessionRevoked).toBe(true);
    });

    it("rejects cross-tenant review decision attempts", async () => {
      const actorTenantA = {
        actorType: "user",
        actorId: "usr_admin_a",
        realm: "tenant",
        tenantId: "tenant_alpha",
      };

      const actorTenantB = {
        actorType: "user",
        actorId: "usr_admin_b",
        realm: "tenant",
        tenantId: "tenant_beta",
      };

      const { items } = await service.createCampaign(
        {
          title: "Tenant Alpha Campaign",
          realm: "tenant",
          tenantId: "tenant_alpha",
          reviewerPrincipalId: "usr_admin_a",
          deadlineAt: new Date(Date.now() + 86400000).toISOString(),
        },
        actorTenantA as any,
      );

      const targetReviewId = items[0].reviewId;

      await expect(
        service.decideReviewItem(
          targetReviewId,
          {
            reviewId: targetReviewId,
            decision: "certify",
            mutation: {
              reasonCode: "ILLEGAL_CROSS_TENANT_ATTEMPT",
              expectedVersion: items[0].version,
            },
          },
          actorTenantB as any,
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe("3. Overdue State Alerts & Declared Policy Execution", () => {
    it("transitions past-deadline active campaigns to overdue and executes auto-revoke policy", async () => {
      const actor = {
        actorType: "user",
        actorId: "usr_reviewer_01",
        realm: "platform",
      };

      const pastDeadline = new Date(Date.now() - 3600000).toISOString(); // 1 hour ago
      const { campaign, items } = await service.createCampaign(
        {
          title: "Urgent Expired Campaign",
          realm: "platform",
          reviewerPrincipalId: "usr_reviewer_01",
          deadlineAt: pastDeadline,
          overduePolicy: "auto_revoke",
        },
        actor as any,
      );

      const summary = await service.evaluateOverdueCampaigns();
      expect(summary.overdueCampaignCount).toBeGreaterThanOrEqual(1);
      expect(summary.overdueItemCount).toBeGreaterThanOrEqual(1);
      expect(summary.remediatedItemCount).toBeGreaterThanOrEqual(1);

      const detail = await service.getCampaign(
        campaign.campaignId,
        actor as any,
      );
      expect(detail.campaign.status).toBe("overdue");
      expect(detail.items[0].status).toBe("removed");
      expect(detail.items[0].sessionRevoked).toBe(true);

      // Verify security event was recorded
      const events = await securityEventsService.listEvents(null, {});
      const overdueEvent = events.find(
        (e) => e.eventType === "access_review.overdue_alert",
      );
      expect(overdueEvent).toBeDefined();
    });
  });

  describe("4. Removal Revokes Active Sessions", () => {
    it("immediately invalidates active sessions for target principal on removal", async () => {
      const targetPrincipalId = "usr_target_01";
      const now = new Date().toISOString();
      const session = await identityRepo.createSession({
        sessionId: "ses_target_01",
        sourceRef: "test_ses_01",
        principalId: targetPrincipalId,
        membershipId: "mem_target_01",
        realm: "tenant",
        status: "active",
        authTime: now,
        authMethods: ["oidc"],
        tokenVersion: 1,
        idleExpiresAt: new Date(Date.now() + 3600000).toISOString(),
        absoluteExpiresAt: new Date(Date.now() + 86400000).toISOString(),
        revokedAt: null,
        revokedByPrincipalId: null,
        revokeReason: null,
        deviceSummary: null,
        riskSummary: null,
        createdAt: now,
        updatedAt: now,
      });

      expect(session.status).toBe("active");

      const actor = {
        actorType: "user",
        actorId: "usr_admin",
        realm: "platform",
      };

      const { items } = await service.createCampaign(
        {
          title: "Revocation Drill Campaign",
          realm: "platform",
          reviewerPrincipalId: "usr_admin",
          deadlineAt: new Date(Date.now() + 86400000).toISOString(),
        },
        actor as any,
      );

      const item = items.find(
        (i) => i.targetPrincipalId === targetPrincipalId,
      )!;

      await service.decideReviewItem(
        item.reviewId,
        {
          reviewId: item.reviewId,
          decision: "remove",
          mutation: {
            reasonCode: "SECURITY_OFFBOARDING",
            expectedVersion: item.version,
          },
        },
        actor as any,
      );

      // Verify session was revoked in identity repository
      const targetSessions =
        await identityRepo.listSessionsByPrincipal(targetPrincipalId);
      const revokedSession = targetSessions.find(
        (s) => s.sessionId === session.sessionId,
      );
      expect(revokedSession).toBeDefined();
      expect(revokedSession?.status).toBe("revoked");
      expect(revokedSession?.revokeReason).toContain(
        "ACCESS_REVIEW_REVOCATION",
      );
    });
  });

  describe("5. Evidence is Immutable and Queryable", () => {
    it("produces immutable evidence records queryable by campaign, tenant, and decision", async () => {
      const actor = {
        actorType: "user",
        actorId: "usr_auditor",
        realm: "platform",
      };

      const { items } = await service.createCampaign(
        {
          title: "Audit Evidence Verification Campaign",
          realm: "platform",
          reviewerPrincipalId: "usr_auditor",
          deadlineAt: new Date(Date.now() + 86400000).toISOString(),
        },
        actor as any,
      );

      const item = items[0];

      await service.decideReviewItem(
        item.reviewId,
        {
          reviewId: item.reviewId,
          decision: "certify",
          mutation: {
            reasonCode: "AUDIT_TEST_CERTIFY",
            expectedVersion: item.version,
            note: "Verified compliance requirements",
          },
        },
        actor as any,
      );

      const evidenceList = await service.listEvidence(
        { campaignId: item.campaignId },
        actor as any,
      );

      expect(evidenceList.length).toBeGreaterThanOrEqual(1);
      const record = evidenceList[0];
      expect(record.campaignId).toBe(item.campaignId);
      expect(record.reviewId).toBe(item.reviewId);
      expect(record.decision).toBe("certify");
      expect(record.reasonCode).toBe("AUDIT_TEST_CERTIFY");
      expect(record.beforeState).toBeDefined();
      expect(record.afterState).toBeDefined();
      expect(record.createdAt).toBeDefined();
    });
  });
});

// ACCESS-REVIEW-OPS-REALM-LISTING-20261224: with DATABASE_URL the service must
// read iam.identity_memberships / iam.identity_role_bindings (the repository's
// in-memory maps stay empty in that mode). Runs against real Postgres; it
// fails (does not skip) when DATABASE_URL is missing.
describe("Access review campaign listing against real Postgres (operations realm)", () => {
  const DATABASE_URL = process.env.DATABASE_URL;
  const runId = randomUUID().replace(/-/g, "").slice(0, 12);
  const PAST = "2026-01-01T00:00:00.000Z";
  const actor = {
    actorType: "platform_admin",
    actorId: "x",
    realm: "platform",
    tenantId: null,
  } as unknown as IdentityContext;
  const databases: DatabaseService[] = [];
  const principalIds: string[] = [];
  const campaignIds: string[] = [];
  const tenantsToClean: string[] = [];

  afterEach(async () => {
    const cleanup = new DatabaseService();
    try {
      if (campaignIds.length) {
        await cleanup.query(
          `DELETE FROM iam.access_review_campaigns WHERE campaign_id = ANY($1::text[])`,
          [campaignIds],
        );
      }
      if (principalIds.length) {
        await cleanup.query(
          `DELETE FROM iam.identity_role_bindings WHERE membership_id IN (SELECT membership_id FROM iam.identity_memberships WHERE principal_id = ANY($1::text[]))`,
          [principalIds],
        );
        await cleanup.query(
          `DELETE FROM iam.identity_memberships WHERE principal_id = ANY($1::text[])`,
          [principalIds],
        );
        await cleanup.query(
          `DELETE FROM iam.identity_principals WHERE principal_id = ANY($1::text[])`,
          [principalIds],
        );
      }
    } finally {
      campaignIds.length = 0;
      principalIds.length = 0;
      tenantsToClean.length = 0;
      await cleanup.onModuleDestroy();
      for (const db of databases.splice(0)) {
        await db.onModuleDestroy();
      }
    }
  });

  function setup() {
    const db = new DatabaseService();
    databases.push(db);
    const repo = new IdentityRepository(db);
    const service = new AccessReviewService(repo, db);
    return { db, repo, service };
  }

  async function seed(
    repo: IdentityRepository,
    key: string,
    realm: string,
    roles: Array<[string, string?, (string | null)?]>,
    opts: { status?: string; tenantId?: string | null } = {},
  ) {
    const principalId = `p_${runId}_${key}`;
    const membershipId = `m_${runId}_${key}`;
    principalIds.push(principalId);
    await repo.ensurePrincipalRecord({
      principalId,
      sourceRef: `src_p_${runId}_${key}`,
      issuer: "test_issuer",
      subject: `sub_${principalId}`,
      principalType: "human",
      email: `${principalId}@example.com`,
      emailVerified: true,
      displayName: key,
      status: "active",
      createdAt: PAST,
      updatedAt: PAST,
    } as never);
    await repo.ensureMembershipRecord({
      membershipId,
      sourceRef: `src_m_${runId}_${key}`,
      principalId,
      realm,
      scopeRef: realm === "ops" ? `ops:${runId}` : `${realm}:${runId}`,
      tenantId: opts.tenantId ?? null,
      partnerId: null,
      status: opts.status ?? "active",
      invitedByPrincipalId: null,
      invitationId: null,
      createdAt: PAST,
      updatedAt: PAST,
    } as never);
    for (const [roleCode, validFrom, validTo] of roles) {
      await repo.ensureRoleBindingRecord({
        roleBindingId: `${membershipId}:${roleCode}`,
        sourceRef: `src_b_${membershipId}:${roleCode}`,
        membershipId,
        roleCode,
        grantedByPrincipalId: null,
        approvalId: null,
        validFrom: validFrom ?? PAST,
        validTo: validTo ?? null,
        createdAt: PAST,
        updatedAt: PAST,
      } as never);
    }
    return { principalId, membershipId };
  }

  const reviewerOf = async (repo: IdentityRepository) =>
    (await seed(repo, "reviewer", "platform", [["platform_admin"]]))
      .principalId;

  it("requires DATABASE_URL for Postgres integration tests", () => {
    expect(DATABASE_URL).toBeTruthy();
  });

  it("lists one persisted item per effective Ops role, excluding other realms, expired, future and inactive", async () => {
    expect(DATABASE_URL).toBeTruthy();
    const { db, repo, service } = setup();
    const reviewerId = await reviewerOf(repo);
    const ops = await seed(repo, "ops", "ops", [
      ["ops_user"],
      ...OPS_JOB_ROLES.map((r): [string] => [r]),
      ["expired_role", PAST, "2026-01-02T00:00:00.000Z"],
      ["future_role", "2999-01-01T00:00:00.000Z"],
    ]);
    await seed(repo, "tenant", "tenant", [["tenant_admin"]]);
    await seed(repo, "platform", "platform", [["platform_admin"]]);
    await seed(repo, "suspended", "ops", [["ops_user"]], {
      status: "suspended",
    });

    const { campaign, items } = await service.createCampaign(
      {
        title: "Ops review",
        realm: "operations",
        reviewerPrincipalId: reviewerId,
        deadlineAt: "2999-01-01T00:00:00.000Z",
      } as never,
      actor,
    );
    campaignIds.push(campaign.campaignId);
    expect(campaign.realm).toBe("operations");

    const expectedRoles = ["ops_user", ...OPS_JOB_ROLES].sort();
    const mine = items.filter((i) => i.targetPrincipalId === ops.principalId);
    expect(mine.map((i) => i.roleCode).sort()).toEqual(expectedRoles);
    expect(mine.map((i) => i.roleBindingId).sort()).toEqual(
      expectedRoles.map((r) => `${ops.membershipId}:${r}`).sort(),
    );
    const fixtureItems = items.filter((i) =>
      i.targetPrincipalId.startsWith(`p_${runId}_`),
    );
    expect(fixtureItems).toHaveLength(expectedRoles.length);

    const persisted = await db.query<{
      target_principal_id: string;
      role_code: string;
      role_binding_id: string | null;
    }>(
      `SELECT target_principal_id, role_code, role_binding_id FROM iam.access_review_items WHERE campaign_id = $1`,
      [campaign.campaignId],
    );
    expect(persisted.rows).toHaveLength(items.length);
    expect(
      persisted.rows
        .filter((r) => r.target_principal_id === ops.principalId)
        .map((r) => r.role_code)
        .sort(),
    ).toEqual(expectedRoles);
    const row = await db.query<{ realm: string }>(
      `SELECT realm FROM iam.access_review_campaigns WHERE campaign_id = $1`,
      [campaign.campaignId],
    );
    expect(row.rows[0]?.realm).toBe("operations");

    // Readable back through the service.
    const read = await service.getCampaign(campaign.campaignId, actor);
    expect(
      read.items.filter((i) => i.targetPrincipalId === ops.principalId),
    ).toHaveLength(expectedRoles.length);
  });

  it("creates zero items and auto_revoke revokes nobody when nobody is in scope", async () => {
    expect(DATABASE_URL).toBeTruthy();
    const { db, repo, service } = setup();
    const reviewerId = await reviewerOf(repo);
    const other = await seed(repo, "other", "tenant", [["tenant_admin"]], {
      tenantId: `tenant_${runId}`,
    });
    const revoke = vi.spyOn(repo, "revokeSessionsForPrincipal");

    // A tenant with no members yields exactly zero items (no principal fallback).
    const { campaign, items } = await service.createCampaign(
      {
        title: "Empty scope",
        realm: "tenant",
        tenantId: `tenant_empty_${runId}`,
        reviewerPrincipalId: reviewerId,
        deadlineAt: "2999-01-01T00:00:00.000Z",
        overduePolicy: "auto_revoke",
      } as never,
      actor,
    );
    campaignIds.push(campaign.campaignId);
    expect(items).toEqual([]);

    // Operations scope with only out-of-scope fixtures: none of them is listed.
    const ops = await service.createCampaign(
      {
        title: "Ops no fixtures",
        realm: "operations",
        reviewerPrincipalId: reviewerId,
        deadlineAt: "2999-01-01T00:00:00.000Z",
        overduePolicy: "auto_revoke",
      } as never,
      actor,
    );
    campaignIds.push(ops.campaign.campaignId);
    expect(
      ops.items.some((i) => i.targetPrincipalId.startsWith(`p_${runId}_`)),
    ).toBe(false);

    // Force both campaigns overdue and sweep.
    await db.query(
      `UPDATE iam.access_review_campaigns SET deadline_at = NOW() - interval '1 day' WHERE campaign_id = ANY($1::text[])`,
      [[campaign.campaignId, ops.campaign.campaignId]],
    );
    await service.evaluateOverdueCampaigns();
    expect(revoke).not.toHaveBeenCalledWith(
      other.principalId,
      expect.anything(),
      expect.anything(),
    );
    const count = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM iam.access_review_items WHERE campaign_id = $1`,
      [campaign.campaignId],
    );
    expect(count.rows[0]?.n).toBe("0");
  });
});
