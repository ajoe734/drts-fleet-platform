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
      for (const roleCode of ["tenant_ops_admin", "tenant_viewer"]) {
        await identityRepo.ensureRoleBindingRecord({
          roleBindingId: `mem_target_01:${roleCode}`,
          sourceRef: `test_binding:${roleCode}`,
          membershipId: "mem_target_01",
          roleCode,
          grantedByPrincipalId: null,
          approvalId: null,
          validFrom: "2026-01-01T00:00:00.000Z",
          validTo: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
      }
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

      const item = items.find((i) => i.roleCode === "tenant_ops_admin")!;
      const otherItem = items.find((i) => i.roleCode === "tenant_viewer")!;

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
          reducedRoleCode: "tenant_viewer",
          mutation: {
            reasonCode: "EXCESSIVE_PRIVILEGE_REDUCTION",
            expectedVersion: certifyResult.item.version,
          },
        },
        actor as any,
      );
      expect(reduceResult.item.status).toBe("reduced");
      expect(reduceResult.item.reducedRoleCode).toBe("tenant_viewer");

      // Remove decision. A reduced item is final: its role no longer exists.
      const remove = (target: typeof item, expectedVersion: number) =>
        service.decideReviewItem(
          target.reviewId,
          {
            reviewId: target.reviewId,
            decision: "remove",
            mutation: { reasonCode: "ACCESS_REVOCATION", expectedVersion },
          },
          actor as any,
        );
      await expect(
        remove(item, reduceResult.item.version),
      ).rejects.toMatchObject({ code: "ACCESS_REVIEW_ALREADY_REMEDIATED" });
      const removeResult = await remove(otherItem, otherItem.version);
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

// ACCESS-REVIEW-REMEDIATION-ROLE-CHANGE-20261224-DEV-2: overdue sweep against
// the real iam schema (V0070 FK on revoked_by_principal_id, V0073 items).
// Real service + real repository; fails (does not skip) without DATABASE_URL.
describe("Access review overdue sweep against real Postgres (session revocation)", () => {
  const DATABASE_URL = process.env.DATABASE_URL;
  const runId = randomUUID().replace(/-/g, "").slice(0, 12);
  const PAST = "2026-01-01T00:00:00.000Z";
  const FUTURE = "2999-01-01T00:00:00.000Z";
  const actor = {
    actorType: "platform_admin",
    actorId: "x",
    realm: "platform",
    tenantId: null,
  } as unknown as IdentityContext;
  const databases: DatabaseService[] = [];
  const principalIds: string[] = [];
  const campaignIds: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    const cleanup = new DatabaseService();
    try {
      if (campaignIds.length) {
        // iam.access_review_evidence is append-only (trigger); rows are keyed by
        // this run's random ids and are intentionally left in the test database.
        await cleanup.query(
          `DELETE FROM iam.access_review_campaigns WHERE campaign_id = ANY($1::text[])`,
          [campaignIds],
        );
      }
      if (principalIds.length) {
        await cleanup.query(
          `DELETE FROM iam.identity_refresh_families WHERE session_id IN (SELECT session_id FROM iam.identity_sessions WHERE principal_id = ANY($1::text[]))`,
          [principalIds],
        );
        await cleanup.query(
          `DELETE FROM iam.identity_sessions WHERE principal_id = ANY($1::text[])`,
          [principalIds],
        );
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
    const events = new SecurityEventsService();
    const service = new AccessReviewService(repo, db, events);
    return { db, repo, events, service };
  }

  async function seed(
    repo: IdentityRepository,
    key: string,
    realm: string,
    roleCode: string,
    tenantId: string | null = null,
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
      scopeRef: tenantId ? `tenant:${tenantId}` : `${realm}:${runId}`,
      tenantId,
      partnerId: null,
      status: "active",
      invitedByPrincipalId: null,
      invitationId: null,
      createdAt: PAST,
      updatedAt: PAST,
    } as never);
    await repo.ensureRoleBindingRecord({
      roleBindingId: `${membershipId}:${roleCode}`,
      sourceRef: `src_b_${membershipId}:${roleCode}`,
      membershipId,
      roleCode,
      grantedByPrincipalId: null,
      approvalId: null,
      validFrom: PAST,
      validTo: null,
      createdAt: PAST,
      updatedAt: PAST,
    } as never);
    return { principalId, membershipId };
  }

  async function login(repo: IdentityRepository, principalId: string) {
    const sessionId = `s_${principalId}`;
    const now = new Date().toISOString();
    await repo.createSession({
      sessionId,
      sourceRef: `src_${sessionId}`,
      principalId,
      membershipId: null,
      realm: "tenant",
      status: "active",
      authTime: now,
      authMethods: ["password"],
      tokenVersion: 1,
      idleExpiresAt: null,
      absoluteExpiresAt: FUTURE,
      revokedAt: null,
      revokedByPrincipalId: null,
      revokeReason: null,
      deviceSummary: {},
      riskSummary: {},
      createdAt: now,
      updatedAt: now,
    } as never);
    await repo.createRefreshFamily({
      familyId: `f_${principalId}`,
      sourceRef: `src_f_${principalId}`,
      sessionId,
      currentTokenHash: `hash_${runId}_${principalId}`,
      counter: 0,
      status: "active",
      expiresAt: FUTURE,
      compromisedAt: null,
      createdAt: now,
      updatedAt: now,
    } as never);
    return { sessionId, familyId: `f_${principalId}` };
  }

  async function overdueCampaign(
    db: DatabaseService,
    repo: IdentityRepository,
    service: AccessReviewService,
    tenantId: string,
    policy: "auto_revoke" | "alert_only" = "auto_revoke",
  ) {
    const reviewer = await seed(
      repo,
      `reviewer_${tenantId}`,
      "platform",
      "platform_admin",
    );
    const { campaign, items } = await service.createCampaign(
      {
        title: "Overdue sweep",
        realm: "tenant",
        tenantId,
        reviewerPrincipalId: reviewer.principalId,
        deadlineAt: FUTURE,
        overduePolicy: policy,
      } as never,
      actor,
    );
    campaignIds.push(campaign.campaignId);
    await db.query(
      `UPDATE iam.access_review_campaigns SET deadline_at = NOW() - interval '1 day' WHERE campaign_id = $1`,
      [campaign.campaignId],
    );
    return { campaign, items };
  }

  async function readSession(db: DatabaseService, sessionId: string) {
    const r = await db.query<{
      status: string;
      revoked_by_principal_id: string | null;
      revoke_reason: string | null;
      rec_status: string;
      fam_status: string;
    }>(
      `SELECT s.status, s.revoked_by_principal_id, s.revoke_reason,
              s.record->>'status' AS rec_status, f.status AS fam_status
         FROM iam.identity_sessions s
         JOIN iam.identity_refresh_families f ON f.session_id = s.session_id
        WHERE s.session_id = $1`,
      [sessionId],
    );
    return r.rows[0]!;
  }

  async function readItem(db: DatabaseService, reviewId: string) {
    const r = await db.query<{
      status: string;
      version: string;
      session_revoked: boolean;
      record: Record<string, unknown>;
    }>(
      `SELECT status, version, session_revoked, record FROM iam.access_review_items WHERE review_id = $1`,
      [reviewId],
    );
    return r.rows[0]!;
  }

  const evidenceFor = async (db: DatabaseService, reviewId: string) =>
    (
      await db.query<{
        actor_principal_id: string;
        decision: string;
        session_revoked: boolean;
      }>(
        `SELECT actor_principal_id, decision, session_revoked FROM iam.access_review_evidence WHERE review_id = $1`,
        [reviewId],
      )
    ).rows;

  it("requires DATABASE_URL for Postgres integration tests", () => {
    expect(DATABASE_URL).toBeTruthy();
  });

  it("revokes a still-logged-in target with NULL revoker, source kept in reason, evidence and security event", async () => {
    expect(DATABASE_URL).toBeTruthy();
    const { db, repo, events, service } = setup();
    const tenantId = `tenant_${runId}_a`;
    const target = await seed(repo, "a", "tenant", "tenant_viewer", tenantId);
    const { sessionId } = await login(repo, target.principalId);
    const { campaign } = await overdueCampaign(db, repo, service, tenantId);

    const summary = await service.evaluateOverdueCampaigns();
    expect(summary.remediatedItemCount).toBeGreaterThanOrEqual(1);

    const session = await readSession(db, sessionId);
    expect(session.status).toBe("revoked");
    expect(session.rec_status).toBe("revoked");
    expect(session.fam_status).toBe("revoked");
    expect(session.revoked_by_principal_id).toBeNull();
    expect(session.revoke_reason).toBe("ACCESS_REVIEW_OVERDUE_AUTO_REVOKE");

    const detail = await service.getCampaign(campaign.campaignId, actor);
    const item = detail.items.find(
      (i) => i.targetPrincipalId === target.principalId,
    )!;
    expect(item.status).toBe("removed");
    expect(item.sessionRevoked).toBe(true);
    const evidence = await evidenceFor(db, item.reviewId);
    expect(evidence).toEqual([
      {
        actor_principal_id: "system_overdue_sweep",
        decision: "auto_revoke_overdue",
        session_revoked: true,
      },
    ]);
    const emitted = await events.listEvents(null, {});
    expect(
      emitted.some(
        (e) =>
          e.eventType === "access_review.overdue_auto_revoke" &&
          e.actorId === "system_overdue_sweep" &&
          e.targetId === item.reviewId,
      ),
    ).toBe(true);
    // No fake account is created for the system source.
    const fake = await db.query(
      `SELECT 1 FROM iam.identity_principals WHERE principal_id = 'system_overdue_sweep'`,
    );
    expect(fake.rows).toHaveLength(0);
  }, 30_000);

  it("keeps item columns, record, and version consistent after the sweep (and decideReviewItem reads the swept state)", async () => {
    expect(DATABASE_URL).toBeTruthy();
    const { db, repo, service } = setup();
    const tenantId = `tenant_${runId}_c`;
    const removed = await seed(repo, "c1", "tenant", "tenant_viewer", tenantId);
    const { campaign, items } = await overdueCampaign(
      db,
      repo,
      service,
      tenantId,
    );
    const reviewId = items.find(
      (i) => i.targetPrincipalId === removed.principalId,
    )!.reviewId;
    const before = await readItem(db, reviewId);

    await service.evaluateOverdueCampaigns();

    const after = await readItem(db, reviewId);
    expect(after.status).toBe("removed");
    expect(Number(after.version)).toBe(Number(before.version) + 1);
    expect(after.record).toMatchObject({
      status: "removed",
      decision: "remove",
      sessionRevoked: true,
      version: Number(after.version),
    });
    const reread = (
      await service.getCampaign(campaign.campaignId, actor)
    ).items.find((i) => i.reviewId === reviewId)!;
    expect(reread.status).toBe("removed");
    expect(reread.version).toBe(Number(after.version));
  }, 30_000);

  it("removes a target without any session and completes without error", async () => {
    expect(DATABASE_URL).toBeTruthy();
    const { db, repo, service } = setup();
    const tenantId = `tenant_${runId}_n`;
    const target = await seed(repo, "n", "tenant", "tenant_viewer", tenantId);
    const { items } = await overdueCampaign(db, repo, service, tenantId);
    await service.evaluateOverdueCampaigns();
    const reviewId = items.find(
      (i) => i.targetPrincipalId === target.principalId,
    )!.reviewId;
    expect((await readItem(db, reviewId)).status).toBe("removed");
    expect(await evidenceFor(db, reviewId)).toHaveLength(1);
  }, 30_000);

  it("isolates a failing item: others complete, the failed item stays overdue with no evidence and a still-active session", async () => {
    expect(DATABASE_URL).toBeTruthy();
    const { db, repo, events, service } = setup();
    const tenantId = `tenant_${runId}_f`;
    const good = await seed(repo, "fgood", "tenant", "tenant_viewer", tenantId);
    const bad = await seed(repo, "fbad", "tenant", "tenant_viewer", tenantId);
    const goodLogin = await login(repo, good.principalId);
    const badLogin = await login(repo, bad.principalId);
    const { items } = await overdueCampaign(db, repo, service, tenantId);

    // Run the real revocation, then fail: proves the savepoint also undoes
    // the session/refresh-family writes of the failed item.
    const real = repo.revokeSessionsForPrincipal.bind(repo);
    vi.spyOn(repo, "revokeSessionsForPrincipal").mockImplementation(
      async (principalId, reason, by, client) => {
        const n = await real(principalId, reason, by, client);
        if (principalId === bad.principalId) {
          throw new Error("simulated failure after revoke");
        }
        return n;
      },
    );

    const summary = await service.evaluateOverdueCampaigns();
    expect(summary.remediatedItemCount).toBeGreaterThanOrEqual(1);

    const goodItem = items.find(
      (i) => i.targetPrincipalId === good.principalId,
    )!;
    const badItem = items.find((i) => i.targetPrincipalId === bad.principalId)!;
    expect((await readItem(db, goodItem.reviewId)).status).toBe("removed");
    expect((await readSession(db, goodLogin.sessionId)).status).toBe("revoked");
    expect(await evidenceFor(db, goodItem.reviewId)).toHaveLength(1);

    const badRow = await readItem(db, badItem.reviewId);
    expect(badRow.status).toBe("overdue");
    expect(badRow.session_revoked).toBe(false);
    expect(badRow.record).toMatchObject({ status: "overdue" });
    expect(await evidenceFor(db, badItem.reviewId)).toHaveLength(0);
    const badSession = await readSession(db, badLogin.sessionId);
    expect(badSession.status).toBe("active");
    expect(badSession.fam_status).toBe("active");
    expect(badSession.revoked_by_principal_id).toBeNull();

    const emitted = await events.listEvents(null, {});
    expect(
      emitted.some(
        (e) =>
          e.eventType === "access_review.overdue_auto_revoke_failed" &&
          e.targetId === badItem.reviewId &&
          e.outcome === "failure" &&
          e.reasonCode === "ACCESS_REVIEW_OVERDUE_AUTO_REVOKE_FAILED",
      ),
    ).toBe(true);
  }, 30_000);

  it("is idempotent on a repeated sweep", async () => {
    expect(DATABASE_URL).toBeTruthy();
    const { db, repo, service } = setup();
    const tenantId = `tenant_${runId}_r`;
    const target = await seed(repo, "r", "tenant", "tenant_viewer", tenantId);
    await login(repo, target.principalId);
    const { items } = await overdueCampaign(db, repo, service, tenantId);
    const reviewId = items.find(
      (i) => i.targetPrincipalId === target.principalId,
    )!.reviewId;

    await service.evaluateOverdueCampaigns();
    const first = await readItem(db, reviewId);
    await service.evaluateOverdueCampaigns();
    const second = await readItem(db, reviewId);
    expect(second.version).toBe(first.version);
    expect(await evidenceFor(db, reviewId)).toHaveLength(1);
  }, 30_000);

  it("joins the caller's transaction: rollback leaves session and refresh family active; commit applies", async () => {
    expect(DATABASE_URL).toBeTruthy();
    const { db, repo } = setup();
    const target = await seed(
      repo,
      "t",
      "tenant",
      "tenant_admin",
      `tenant_${runId}_t`,
    );
    const { sessionId } = await login(repo, target.principalId);

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const n = await repo.revokeSessionsForPrincipal(
        target.principalId,
        "TEST_ROLLBACK",
        null,
        client,
      );
      expect(n).toBe(1);
      // Visible inside the caller's transaction, not yet outside.
      expect(
        (
          await client.query(
            `SELECT status FROM iam.identity_sessions WHERE session_id = $1`,
            [sessionId],
          )
        ).rows[0].status,
      ).toBe("revoked");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    const afterRollback = await readSession(db, sessionId);
    expect(afterRollback.status).toBe("active");
    expect(afterRollback.fam_status).toBe("active");

    // Without a caller client the legacy behaviour is unchanged (own
    // transaction, real principal as revoker is accepted).
    const reviewer = await seed(repo, "t_rev", "platform", "platform_admin");
    expect(
      await repo.revokeSessionsForPrincipal(
        target.principalId,
        "TEST_STANDALONE",
        reviewer.principalId,
      ),
    ).toBe(1);
    const standalone = await readSession(db, sessionId);
    expect(standalone.status).toBe("revoked");
    expect(standalone.revoked_by_principal_id).toBe(reviewer.principalId);
  }, 30_000);

  it("reproduces FK 23503 when a non-principal id is written as revoker (the pre-fix sweep input)", async () => {
    expect(DATABASE_URL).toBeTruthy();
    const { db, repo } = setup();
    const target = await seed(
      repo,
      "fk",
      "tenant",
      "tenant_admin",
      `tenant_${runId}_fk`,
    );
    const { sessionId } = await login(repo, target.principalId);
    await expect(
      repo.revokeSessionsForPrincipal(
        target.principalId,
        "ACCESS_REVIEW_OVERDUE_AUTO_REVOKE",
        "system_overdue_sweep",
      ),
    ).rejects.toMatchObject({ code: "23503" });
    expect((await readSession(db, sessionId)).status).toBe("active");
  }, 30_000);
});
