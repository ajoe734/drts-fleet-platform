import { describe, expect, it, vi } from "vitest";

import type { IdentityContext } from "@drts/contracts";

import { AccessReviewService } from "../../src/modules/identity/access-review.service";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import { SecurityEventsService } from "../../src/modules/security-events/security-events.service";

// ACCESS-REVIEW-REMEDIATION-ROLE-CHANGE-20261224-DEV-2. The Postgres cases
// (23503, savepoints, record/version) live in
// tests/integration/access-review.integration.test.ts.
const PAST = "2026-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";
const actor = {
  actorType: "platform_admin",
  actorId: "reviewer_1",
  realm: "platform",
  tenantId: null,
} as unknown as IdentityContext;

describe("overdue sweep (in-memory repository)", () => {
  it("revokes a signed-in target with a NULL revoker and keeps the system source in reason/evidence", async () => {
    const repo = new IdentityRepository();
    const events = new SecurityEventsService();
    const service = new AccessReviewService(repo, undefined, events);
    await repo.ensurePrincipalRecord({
      principalId: "p_t",
      sourceRef: "s_p_t",
      issuer: "i",
      subject: "sub",
      principalType: "human",
      emailVerified: true,
      displayName: "t",
      status: "active",
      createdAt: PAST,
      updatedAt: PAST,
    } as never);
    await repo.ensureMembershipRecord({
      membershipId: "m_t",
      sourceRef: "s_m_t",
      principalId: "p_t",
      realm: "tenant",
      scopeRef: "tenant:t1",
      tenantId: "t1",
      partnerId: null,
      status: "active",
      invitedByPrincipalId: null,
      invitationId: null,
      createdAt: PAST,
      updatedAt: PAST,
    } as never);
    await repo.ensureRoleBindingRecord({
      roleBindingId: "m_t:tenant_viewer",
      sourceRef: "s_b_t",
      membershipId: "m_t",
      // The tenant's only administrator would be kept; see
      // access-review-remediation.pg.test.ts.
      roleCode: "tenant_viewer",
      grantedByPrincipalId: null,
      approvalId: null,
      validFrom: PAST,
      validTo: null,
      createdAt: PAST,
      updatedAt: PAST,
    } as never);
    await repo.createSession({
      sessionId: "sess_t",
      sourceRef: null,
      principalId: "p_t",
      membershipId: null,
      realm: "tenant",
      status: "active",
      authTime: PAST,
      authMethods: [],
      tokenVersion: 1,
      idleExpiresAt: null,
      absoluteExpiresAt: FUTURE,
      revokedAt: null,
      revokedByPrincipalId: null,
      revokeReason: null,
      deviceSummary: {},
      riskSummary: {},
      createdAt: PAST,
      updatedAt: PAST,
    } as never);
    const { campaign, items } = await service.createCampaign(
      {
        title: "c",
        realm: "tenant",
        tenantId: "t1",
        reviewerPrincipalId: "reviewer_1",
        deadlineAt: new Date(Date.now() - 1000).toISOString(),
        overduePolicy: "auto_revoke",
      } as never,
      actor,
    );
    const revoke = vi.spyOn(repo, "revokeSessionsForPrincipal");

    const summary = await service.evaluateOverdueCampaigns();

    expect(summary.remediatedItemCount).toBeGreaterThanOrEqual(items.length);
    for (const call of revoke.mock.calls) {
      expect(call[1]).toBe("ACCESS_REVIEW_OVERDUE_AUTO_REVOKE");
      expect(call[2] ?? null).toBeNull();
    }
    const sessions = await repo.listSessionsByPrincipal("p_t");
    expect(sessions[0]?.status).toBe("revoked");
    expect(sessions[0]?.revokedByPrincipalId).toBeNull();
    expect(sessions[0]?.revokeReason).toBe("ACCESS_REVIEW_OVERDUE_AUTO_REVOKE");
    const detail = await service.getCampaign(campaign.campaignId, actor);
    expect(detail.campaign.status).toBe("overdue");
  }, 15_000);
});

describe("revokeAllSessionsForPrincipal transaction ownership", () => {
  // The constructor fires background bootstrap queries; attach the fake
  // database only after construction so they do not pollute the recording.
  async function repoWith(db: unknown) {
    const repo = new IdentityRepository();
    await new Promise((resolve) => setTimeout(resolve, 25));
    (repo as unknown as { databaseService: unknown }).databaseService = db;
    return repo;
  }

  function fakeDb() {
    const queries: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql.trim().split(/\s+/)[0]!.toUpperCase());
        return { rows: [{ session_id: "s1" }] };
      }),
      release: vi.fn(),
    };
    const db = { isEnabled: () => true, connect: vi.fn(async () => client) };
    return { db, client, queries };
  }

  it("uses the caller's client without BEGIN/COMMIT/ROLLBACK/release or a new connection", async () => {
    const { db, client, queries } = fakeDb();
    const repo = await repoWith(db);
    const n = await repo.revokeAllSessionsForPrincipal(
      "p1",
      "R",
      null,
      client as never,
    );
    expect(n).toBe(1);
    expect(db.connect).not.toHaveBeenCalled();
    expect(client.release).not.toHaveBeenCalled();
    expect(queries).toEqual(["UPDATE", "UPDATE"]);
  }, 15_000);

  it("leaves rollback to the caller when a statement fails", async () => {
    const { db, client, queries } = fakeDb();
    client.query.mockRejectedValueOnce(new Error("boom"));
    const repo = await repoWith(db);
    await expect(
      repo.revokeAllSessionsForPrincipal("p1", "R", null, client as never),
    ).rejects.toThrow("boom");
    expect(queries).not.toContain("ROLLBACK");
    expect(client.release).not.toHaveBeenCalled();
  }, 15_000);

  it("keeps the self-managed transaction when no client is passed", async () => {
    const { db, client, queries } = fakeDb();
    const repo = await repoWith(db);
    await repo.revokeAllSessionsForPrincipal("p1", "R");
    expect(queries).toEqual(["BEGIN", "UPDATE", "UPDATE", "COMMIT"]);
    expect(client.release).toHaveBeenCalledTimes(1);
  }, 15_000);
});
