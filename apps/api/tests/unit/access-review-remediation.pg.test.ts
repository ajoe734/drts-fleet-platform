import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";

import * as jwt from "jsonwebtoken";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AccessReviewItemRecord,
  CanonicalIdentityMembershipRecord,
  CanonicalIdentityPrincipalRecord,
  CanonicalIdentityRoleBindingRecord,
  IdentityContext,
} from "@drts/contracts";
import { signTestIapJwtAssertion } from "@drts/control-plane-auth";

import { JwtAuthService } from "../../src/common/auth/jwt-auth.service";
import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { GoogleWorkloadIdentityAdapter } from "../../src/modules/auth/google-workload-identity.adapter";
import { IAPSubjectAdapter } from "../../src/modules/auth/iap-subject.adapter";
import { OidcPkceService } from "../../src/modules/auth/oidc-pkce.service";
import { AccessReviewService } from "../../src/modules/identity/access-review.service";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import { governanceLockKey } from "../../src/modules/identity/privileged-role-governance.service";
import { PlatformAdminService } from "../../src/modules/platform-admin/platform-admin.service";
import { SecurityEventsService } from "../../src/modules/security-events/security-events.service";
import { PartnerUserIdentityLinkRepository } from "../../src/modules/tenant-partner/partner-user-identity-link.repository";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

// ACCESS-REVIEW-REMEDIATION-ROLE-CHANGE-20261224: platform, operations and
// fleet partner roles on the formal schema. The tenant realm, whose login role
// comes from another table, is in access-review-tenant-remediation.pg.test.ts.
//
// Real AccessReviewService, IdentityRepository and login services. Runs in the
// hosted "Product API unit tests" shards after db:migrate; skipped without
// DATABASE_URL, like the other *.pg.test.ts files.
const IAP_SECRET = "iap_test_secret_key_32chars_long_min!";
const IAP_AUDIENCE = "/projects/9876543210/apps/drts-access-review";
const PAST = "2026-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";
const FLEET_ENTRY = "fleet-demo-001";
const TIMEOUT_MS = 60_000;

type BindingRow = {
  role_binding_id: string;
  source_ref: string | null;
  role_code: string;
  valid_to: Date | null;
  record: CanonicalIdentityRoleBindingRecord;
};

describe.skipIf(!process.env.DATABASE_URL)(
  "access review remediation changes the role a login gets (formal schema)",
  () => {
    const databases: DatabaseService[] = [];
    const principalIds = new Set<string>();
    const campaignIds = new Set<string>();
    const restores: Array<() => Promise<void>> = [];
    let runId = "";

    beforeEach(() => {
      runId = randomUUID().replace(/-/g, "").slice(0, 12);
      vi.stubEnv("APP_ENV", "local");
      vi.stubEnv("AUTH_MODE", "local");
      vi.stubEnv("OIDC_MOCK_MODE", "true");
      vi.stubEnv("JWT_SECRET", "test_jwt_secret_key_32_characters_long_min!");
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      const cleanup = new DatabaseService();
      try {
        // Rows are found by campaign and principal, never by a broad filter:
        // other suites share this database.
        await cleanup.query(
          "DELETE FROM iam.access_review_campaigns WHERE campaign_id = ANY($1::text[])",
          [[...campaignIds]],
        );
        // Accounts that existed before this suite go back exactly as they were.
        for (const restore of restores.splice(0).reverse()) await restore();
        const scope = [[...principalIds]];
        const memberships =
          "SELECT membership_id FROM iam.identity_memberships WHERE principal_id = ANY($1::text[])";
        for (const statement of [
          "DELETE FROM iam.identity_refresh_families WHERE session_id IN (SELECT session_id FROM iam.identity_sessions WHERE principal_id = ANY($1::text[]))",
          "DELETE FROM iam.identity_sessions WHERE principal_id = ANY($1::text[])",
          "UPDATE iam.identity_sessions SET revoked_by_principal_id = NULL WHERE revoked_by_principal_id = ANY($1::text[])",
          "DELETE FROM iam.privileged_role_grants WHERE target_user_id = ANY($1::text[])",
          `DELETE FROM iam.identity_role_bindings WHERE membership_id IN (${memberships})`,
          "DELETE FROM iam.identity_memberships WHERE principal_id = ANY($1::text[])",
          "DELETE FROM iam.identity_principals WHERE principal_id = ANY($1::text[])",
        ])
          await cleanup.query(statement, scope);
        // iam.access_review_evidence is append-only by trigger; its rows stay,
        // keyed by random ids that no other suite reads.
      } finally {
        principalIds.clear();
        campaignIds.clear();
        vi.unstubAllEnvs();
        await cleanup.onModuleDestroy();
        await Promise.all(
          databases.splice(0).map((database) => database.onModuleDestroy()),
        );
      }
    });

    /** One API instance: its own pool, repository and review service. */
    async function startInstance() {
      const db = new DatabaseService();
      databases.push(db);
      const repo = new IdentityRepository(db);
      await repo.onModuleInit();
      const events = new SecurityEventsService();
      const service = new AccessReviewService(repo, db, events);
      return { db, repo, events, service };
    }
    type Instance = Awaited<ReturnType<typeof startInstance>>;

    async function seedAccount(
      { repo }: Instance,
      key: string,
      realm: "platform" | "ops" | "partner",
      roles: readonly string[],
      overrides: {
        principal?: Partial<CanonicalIdentityPrincipalRecord>;
        membership?: Partial<CanonicalIdentityMembershipRecord>;
        bindingSourceRef?: string;
        validTo?: string;
      } = {},
    ) {
      const principalId = `p_${runId}_${key}`;
      const membershipId = `m_${runId}_${key}`;
      const email = `${principalId}@example.org`;
      principalIds.add(principalId);
      await repo.ensurePrincipalRecord({
        principalId,
        sourceRef: `src_p_${runId}_${key}`,
        issuer: "workforce_directory",
        subject: email,
        principalType: "human",
        email,
        emailVerified: true,
        displayName: key,
        status: "active",
        createdAt: PAST,
        updatedAt: PAST,
        ...overrides.principal,
      } as CanonicalIdentityPrincipalRecord);
      await repo.ensureMembershipRecord({
        membershipId,
        sourceRef: `src_m_${runId}_${key}`,
        principalId,
        realm,
        // Workforce accounts of both realms are provisioned in this scope.
        scopeRef: "platform:control_plane",
        tenantId: null,
        partnerId: null,
        status: "active",
        invitedByPrincipalId: null,
        invitationId: null,
        createdAt: PAST,
        updatedAt: PAST,
        ...overrides.membership,
      } as CanonicalIdentityMembershipRecord);
      for (const roleCode of roles) {
        await repo.ensureRoleBindingRecord({
          roleBindingId: `${membershipId}:${roleCode}`,
          sourceRef:
            overrides.bindingSourceRef ?? `src_b_${membershipId}:${roleCode}`,
          membershipId,
          roleCode,
          grantedByPrincipalId: null,
          approvalId: null,
          validFrom: PAST,
          validTo: overrides.validTo ?? null,
          createdAt: PAST,
          updatedAt: PAST,
        });
      }
      return { principalId, membershipId, email };
    }

    async function signIn({ repo }: Instance, principalId: string) {
      const sessionId = `sess_${runId}_${randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      await repo.createSession({
        sessionId,
        sourceRef: null,
        principalId,
        membershipId: null,
        realm: "platform",
        status: "active",
        authTime: now,
        authMethods: [],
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
      return sessionId;
    }

    async function sessionRow({ db }: Instance, sessionId: string) {
      const result = await db.query<{
        status: string;
        revoked_by_principal_id: string | null;
        revoke_reason: string | null;
      }>(
        "SELECT status, revoked_by_principal_id, revoke_reason FROM iam.identity_sessions WHERE session_id = $1",
        [sessionId],
      );
      return result.rows[0];
    }

    /** What the workforce login hands out right now, or the refusal code. */
    async function workforceLogin(
      instance: Instance,
      account: { principalId: string; email: string },
      realm: "platform" | "ops",
    ) {
      const adapter = new IAPSubjectAdapter(
        instance.repo,
        new SecurityEventsService(),
      );
      const assertion = signTestIapJwtAssertion(
        {
          iss: "https://cloud.google.com/iap",
          exp: Math.floor(Date.now() / 1000) + 3600,
          aud: IAP_AUDIENCE,
          sub: `accounts.google.com:${account.principalId}`,
          email: account.email,
        },
        IAP_SECRET,
      );
      try {
        const resolved = await adapter.resolveSubject(
          { "x-goog-iap-jwt-assertion": assertion },
          {
            expectedAudience: IAP_AUDIENCE,
            jwtSecretOrPublicKey: IAP_SECRET,
            requestedRealm: realm,
          },
        );
        return {
          roles: [...resolved.effectiveRoles].sort(),
          scopes: resolved.effectiveScopes,
        };
      } catch (error) {
        return { denied: (error as { code?: string }).code };
      }
    }

    function reviewerContext(actorId: string): IdentityContext {
      return {
        actorType: "platform_admin",
        actorId,
        realm: "platform",
        tenantId: null,
      } as unknown as IdentityContext;
    }

    /** A second platform administrator, who is also the assigned reviewer. */
    const seedReviewer = (instance: Instance) =>
      seedAccount(instance, "reviewer", "platform", ["platform_admin"]);

    async function openCampaign(
      instance: Instance,
      reviewerId: string,
      realm: "platform" | "operations" | "partner",
      options: { overduePolicy?: "auto_revoke" | "alert_only" } = {},
    ) {
      const { campaign, items } = await instance.service.createCampaign(
        {
          title: `Review ${runId}`,
          realm,
          reviewerPrincipalId: reviewerId,
          deadlineAt: FUTURE,
          overduePolicy: options.overduePolicy ?? "alert_only",
        },
        reviewerContext(reviewerId),
      );
      campaignIds.add(campaign.campaignId);
      const itemFor = (principalId: string, roleCode?: string) => {
        const item = items.find(
          (candidate) =>
            candidate.targetPrincipalId === principalId &&
            (roleCode === undefined || candidate.roleCode === roleCode),
        );
        if (!item) throw new Error(`No item for ${principalId} ${roleCode}`);
        return item;
      };
      return { campaign, items, itemFor };
    }

    /** Leaves only the named items for the sweep, then passes the deadline. */
    async function expire(
      { db }: Instance,
      campaignId: string,
      items: readonly AccessReviewItemRecord[],
    ) {
      await db.query(
        "DELETE FROM iam.access_review_items WHERE campaign_id = $1 AND NOT (review_id = ANY($2::text[]))",
        [campaignId, items.map((item) => item.reviewId)],
      );
      await db.query(
        "UPDATE iam.access_review_campaigns SET deadline_at = NOW() - interval '1 day' WHERE campaign_id = $1",
        [campaignId],
      );
    }

    function decide(
      { service }: Instance,
      reviewerId: string,
      item: Pick<AccessReviewItemRecord, "reviewId" | "version">,
      decision: "certify" | "reduce" | "remove" | "revoke" | "defer",
      extra: { reducedRoleCode?: string; reasonCode?: string } = {},
    ) {
      return service.decideReviewItem(
        item.reviewId,
        {
          reviewId: item.reviewId,
          decision,
          ...(extra.reducedRoleCode === undefined
            ? {}
            : { reducedRoleCode: extra.reducedRoleCode }),
          mutation: {
            reasonCode: extra.reasonCode ?? "ACCESS_REVIEW_TEST",
            expectedVersion: item.version,
          },
        },
        reviewerContext(reviewerId),
      );
    }

    async function refusal(work: Promise<unknown>) {
      try {
        await work;
        return { refused: false as const };
      } catch (error) {
        const failure = error as {
          code?: string;
          message: string;
          getStatus?: () => number;
          getResponse?: () => { error?: { message?: string } };
        };
        return {
          refused: true as const,
          status: failure.getStatus?.(),
          code: failure.code,
          message: failure.getResponse?.().error?.message ?? failure.message,
        };
      }
    }

    /**
     * Starts decisions while another transaction holds the governance lock,
     * lets it do `meanwhile` once they all wait (for it, or for a decision that
     * waits for it), and then releases them.
     */
    async function whileLocked<T>(
      { db }: Instance,
      waiting: number,
      start: () => Promise<T>,
      meanwhile: (client: PoolClient) => Promise<unknown> = async () => {},
    ): Promise<T> {
      const holder = await db.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          governanceLockKey(null),
        ]);
        const { rows } = await holder.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid",
        );
        const work = start();
        await vi.waitFor(
          async () => {
            const blocked = await db.query<{ n: number }>(
              `WITH RECURSIVE waiting(pid) AS (
                 SELECT $1::int
                 UNION
                 SELECT a.pid FROM pg_stat_activity a
                   JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
               ) SELECT count(*)::int - 1 AS n FROM waiting`,
              [rows[0]!.pid],
            );
            expect(blocked.rows[0]?.n).toBeGreaterThanOrEqual(waiting);
          },
          { timeout: 10_000, interval: 25 },
        );
        await meanwhile(holder);
        await holder.query("COMMIT");
        return await work;
      } finally {
        holder.release(true);
      }
    }

    async function bindings({ db }: Instance, membershipId: string) {
      const result = await db.query<BindingRow>(
        `SELECT role_binding_id, source_ref, role_code, valid_to, record
           FROM iam.identity_role_bindings
          WHERE membership_id = $1 ORDER BY created_at, role_binding_id`,
        [membershipId],
      );
      return result.rows;
    }
    const effective = (rows: readonly BindingRow[]) =>
      rows
        .filter((row) => !row.valid_to || row.valid_to.getTime() > Date.now())
        .map((row) => row.role_code)
        .sort();

    /** Every row a decision may touch, to prove a refusal changed nothing. */
    async function snapshot(
      { db }: Instance,
      principalId: string,
      reviewId: string,
    ) {
      const read = async (text: string, value: string) =>
        (await db.query(text, [value])).rows;
      return {
        principals: await read(
          "SELECT * FROM iam.identity_principals WHERE principal_id = $1",
          principalId,
        ),
        memberships: await read(
          "SELECT * FROM iam.identity_memberships WHERE principal_id = $1 ORDER BY membership_id",
          principalId,
        ),
        bindings: await read(
          "SELECT b.* FROM iam.identity_role_bindings b JOIN iam.identity_memberships m USING (membership_id) WHERE m.principal_id = $1 ORDER BY role_binding_id",
          principalId,
        ),
        grants: await read(
          "SELECT * FROM iam.privileged_role_grants WHERE target_user_id = $1 ORDER BY grant_id",
          principalId,
        ),
        sessions: await read(
          "SELECT * FROM iam.identity_sessions WHERE principal_id = $1 ORDER BY session_id",
          principalId,
        ),
        item: await read(
          "SELECT * FROM iam.access_review_items WHERE review_id = $1",
          reviewId,
        ),
        evidence: await read(
          "SELECT * FROM iam.access_review_evidence WHERE review_id = $1",
          reviewId,
        ),
      };
    }

    async function storedItem({ db }: Instance, reviewId: string) {
      const result = await db.query<{
        status: string;
        decision: string | null;
        session_revoked: boolean;
        record: AccessReviewItemRecord;
      }>(
        "SELECT status, decision, session_revoked, record FROM iam.access_review_items WHERE review_id = $1",
        [reviewId],
      );
      return result.rows[0];
    }

    describe("remove", () => {
      it(
        "ends only the reviewed platform role, signs the account out and keeps the role ended after a restart",
        async () => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          const target = await seedAccount(instance, "target", "platform", [
            "platform_admin",
            "viewer",
          ]);
          expect(
            await workforceLogin(instance, target, "platform"),
          ).toMatchObject({ roles: ["platform_admin", "viewer"] });
          const sessionId = await signIn(instance, target.principalId);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "platform",
          );
          const item = itemFor(target.principalId, "platform_admin");

          const { item: decided, evidence } = await decide(
            instance,
            reviewer.principalId,
            item,
            "remove",
          );

          const rows = await bindings(instance, target.membershipId);
          expect(rows).toHaveLength(2);
          expect(effective(rows)).toEqual(["viewer"]);
          const ended = rows.find(
            (row) => row.role_binding_id === item.roleBindingId,
          )!;
          expect(ended.valid_to).toBeInstanceOf(Date);
          expect(Date.parse(ended.record.validTo!)).toBe(
            ended.valid_to!.getTime(),
          );

          const relogin = await workforceLogin(instance, target, "platform");
          expect(relogin).toMatchObject({ roles: ["viewer"] });
          expect(relogin.scopes).not.toContain("foundation:write");
          expect(await sessionRow(instance, sessionId)).toMatchObject({
            status: "revoked",
            revoked_by_principal_id: reviewer.principalId,
          });

          expect(decided).toMatchObject({
            status: "removed",
            decision: "remove",
            sessionRevoked: true,
          });
          expect(evidence.beforeState).toMatchObject({
            role: {
              roleBindingId: item.roleBindingId,
              roleCode: "platform_admin",
              validTo: null,
            },
          });
          expect(evidence.afterState).toMatchObject({
            role: {
              roleBindingId: item.roleBindingId,
              roleCode: "platform_admin",
              validTo: ended.record.validTo,
            },
          });

          const restarted = await startInstance();
          expect(
            await workforceLogin(restarted, target, "platform"),
          ).toMatchObject({ roles: ["viewer"] });
        },
        TIMEOUT_MS,
      );

      it(
        "stops an operations login whose only role was removed",
        async () => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          const target = await seedAccount(instance, "ops", "ops", [
            "ops_user",
          ]);
          expect(await workforceLogin(instance, target, "ops")).toMatchObject({
            roles: ["ops_user"],
          });
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "operations",
          );

          await decide(
            instance,
            reviewer.principalId,
            itemFor(target.principalId, "ops_user"),
            "revoke",
          );

          expect(await workforceLogin(instance, target, "ops")).toEqual({
            denied: "IAP_WORKFORCE_USER_INACTIVE",
          });
          expect(
            await workforceLogin(await startInstance(), target, "ops"),
          ).toEqual({ denied: "IAP_WORKFORCE_USER_INACTIVE" });
        },
        TIMEOUT_MS,
      );

      it(
        "disables the membership when the item has no role binding",
        async () => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          const target = await seedAccount(instance, "member", "ops", []);
          const sessionId = await signIn(instance, target.principalId);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "operations",
          );
          const item = itemFor(target.principalId, "member");
          expect(item.roleBindingId).toBeNull();

          const { evidence } = await decide(
            instance,
            reviewer.principalId,
            item,
            "remove",
          );

          const membership = await instance.repo.findMembershipById(
            target.membershipId,
          );
          expect(membership?.status).toBe("disabled");
          expect(evidence.beforeState).toMatchObject({
            membership: {
              membershipId: target.membershipId,
              status: "active",
            },
          });
          expect(evidence.afterState).toMatchObject({
            membership: {
              membershipId: target.membershipId,
              status: "disabled",
            },
          });
          expect(await sessionRow(instance, sessionId)).toMatchObject({
            status: "revoked",
          });
        },
        TIMEOUT_MS,
      );
    });

    describe("fleet partner login", () => {
      async function fleetFixture(instance: Instance) {
        const code = `partner_access_review_${runId}`;
        const subject = `sub_oidc_${createHash("sha256").update(code).digest("hex").slice(0, 12)}`;
        const principalId = `p_${runId}_fleet`;
        const staff = await seedAccount(
          instance,
          "fleet",
          "partner",
          ["fleet_partner_admin"],
          {
            principal: { sourceRef: `jwt_principal:partner:${principalId}` },
            membership: {
              sourceRef: `fleet_member:${FLEET_ENTRY}:${principalId}`,
              scopeRef: `fleet:${FLEET_ENTRY}`,
              partnerId: FLEET_ENTRY,
            },
            bindingSourceRef: `fleet_role:${FLEET_ENTRY}:${principalId}`,
          },
        );
        // The partner entry itself is the built-in demo entry; the identity
        // data under review is what comes from the database.
        const link = new PartnerUserIdentityLinkRepository();
        await link.createForInvitedPrincipal(
          FLEET_ENTRY,
          subject,
          principalId,
          PAST,
        );
        const login = async ({ repo }: Instance) => {
          const tenant = new TenantPartnerService(
            new AuditNotificationService(),
          );
          const oidc = new OidcPkceService(
            new JwtAuthService(repo, tenant, undefined, undefined, link),
            tenant,
            undefined,
            link,
            undefined,
            repo,
          );
          const state = oidc.generateLoginParameters("partner", {
            partnerId: FLEET_ENTRY,
          });
          const session = await oidc.exchangePartnerCallbackSession(
            {
              provider: "oidc",
              code,
              state: state.state,
              partnerId: FLEET_ENTRY,
              callbackUrl: "http://localhost:3000/api/auth/callback",
            },
            { stateToken: state.stateToken },
          );
          return {
            roles: session.identity.roles,
            scopes: session.identity.scopes,
          };
        };
        return { staff, login };
      }

      it(
        "no longer grants the fleet role after remove, also after a restart",
        async () => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          const { staff, login } = await fleetFixture(instance);
          expect(await login(instance)).toMatchObject({
            roles: ["fleet_partner_admin"],
          });
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "partner",
          );
          // An invitation that is still open would hand the role out again.
          const at = new Date().toISOString();
          await instance.repo.upsertInvitationRecord({
            invitationId: `inv_${runId}_fleet`,
            sourceRef: `fleet_invitation:inv_${runId}_fleet`,
            membershipId: staff.membershipId,
            issuerPrincipalId: null,
            realm: "partner",
            scopeRef: `fleet:${FLEET_ENTRY}`,
            tenantId: null,
            partnerId: FLEET_ENTRY,
            email: staff.email,
            roleCode: "fleet_partner_admin",
            tokenHash: createHash("sha256").update(randomUUID()).digest("hex"),
            deliveryStatus: "delivered",
            deliveryId: null,
            expiresAt: FUTURE,
            acceptedAt: null,
            revokedAt: null,
            createdAt: at,
            updatedAt: at,
          });

          await decide(
            instance,
            reviewer.principalId,
            itemFor(staff.principalId, "fleet_partner_admin"),
            "remove",
          );

          expect(
            await instance.repo.findInvitationByMembershipId(
              staff.membershipId,
            ),
          ).toMatchObject({ acceptedAt: null, revokedAt: expect.any(String) });
          for (const target of [instance, await startInstance()]) {
            const session = await login(target);
            expect(session.roles).not.toContain("fleet_partner_admin");
            expect(
              session.scopes.filter((scope) => scope.startsWith("fleet:")),
            ).toEqual([]);
          }
        },
        TIMEOUT_MS,
      );

      it(
        "grants exactly the lower fleet role after reduce",
        async () => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          const { staff, login } = await fleetFixture(instance);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "partner",
          );

          await decide(
            instance,
            reviewer.principalId,
            itemFor(staff.principalId, "fleet_partner_admin"),
            "reduce",
            { reducedRoleCode: "fleet_partner_finance" },
          );

          expect(
            effective(await bindings(instance, staff.membershipId)),
          ).toEqual(["fleet_partner_finance"]);
          for (const target of [instance, await startInstance()]) {
            expect(await login(target)).toEqual({
              roles: ["fleet_partner_finance"],
              scopes: ["fleet:finance:read", "fleet:finance:write"],
            });
          }
        },
        TIMEOUT_MS,
      );
    });

    describe("reduce", () => {
      it(
        "ends the old role, creates the lower one and applies it at the next login",
        async () => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          const target = await seedAccount(
            instance,
            "target",
            "platform",
            ["superadmin"],
            { validTo: "2998-01-01T00:00:00.000Z" },
          );
          const sessionId = await signIn(instance, target.principalId);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "platform",
          );
          const item = itemFor(target.principalId, "superadmin");

          const { item: decided, evidence } = await decide(
            instance,
            reviewer.principalId,
            item,
            "reduce",
            { reducedRoleCode: "viewer" },
          );

          const rows = await bindings(instance, target.membershipId);
          expect(rows).toHaveLength(2);
          expect(effective(rows)).toEqual(["viewer"]);
          const created = rows.find((row) => row.role_code === "viewer")!;
          expect(created.role_binding_id).not.toBe(item.roleBindingId);
          expect(created.record).toMatchObject({
            roleBindingId: created.role_binding_id,
            grantedByPrincipalId: reviewer.principalId,
            // A time-limited role stays time-limited when it is lowered.
            validTo: "2998-01-01T00:00:00.000Z",
          });
          expect(
            await workforceLogin(instance, target, "platform"),
          ).toMatchObject({ roles: ["viewer"] });
          expect(
            await workforceLogin(await startInstance(), target, "platform"),
          ).toMatchObject({ roles: ["viewer"] });
          expect(await sessionRow(instance, sessionId)).toMatchObject({
            status: "revoked",
          });
          expect(decided).toMatchObject({
            status: "reduced",
            reducedRoleCode: "viewer",
            sessionRevoked: true,
          });
          expect(evidence.beforeState).toMatchObject({
            role: {
              roleBindingId: item.roleBindingId,
              roleCode: "superadmin",
            },
          });
          expect(evidence.afterState).toMatchObject({
            role: {
              roleBindingId: created.role_binding_id,
              roleCode: "viewer",
            },
            endedRole: {
              roleBindingId: item.roleBindingId,
              roleCode: "superadmin",
            },
          });
        },
        TIMEOUT_MS,
      );

      it.each([
        ["no role code", "platform", "superadmin", undefined, 400],
        ["the same role", "platform", "platform_admin", "platform_admin", 422],
        ["an equal role", "platform", "platform_admin", "superadmin", 422],
        ["a higher role", "platform", "viewer", "platform_admin", 422],
        ["an operations role", "platform", "platform_admin", "ops_user", 422],
        ["a tenant role", "platform", "platform_admin", "tenant_viewer", 422],
        ["an unknown role", "platform", "platform_admin", "no_such_role", 422],
        ["a role with other permissions", "ops", "ops_user", "viewer", 422],
        ["ops_observer", "ops", "ops_user", "ops_observer", 422],
      ] as const)(
        "refuses %s and changes nothing",
        async (_label, realm, roleCode, reducedRoleCode, status) => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          const target = await seedAccount(instance, "target", realm, [
            roleCode,
          ]);
          await signIn(instance, target.principalId);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            realm === "ops" ? "operations" : "platform",
          );
          const item = itemFor(target.principalId, roleCode);
          const before = await snapshot(
            instance,
            target.principalId,
            item.reviewId,
          );

          const result = await refusal(
            decide(
              instance,
              reviewer.principalId,
              item,
              "reduce",
              reducedRoleCode === undefined ? {} : { reducedRoleCode },
            ),
          );

          expect(
            await snapshot(instance, target.principalId, item.reviewId),
          ).toEqual(before);
          expect(result).toMatchObject({ refused: true, status });
        },
        TIMEOUT_MS,
      );
    });

    describe("one transaction", () => {
      it.each([["remove"], ["reduce"]] as const)(
        "leaves no trace of a %s whose evidence cannot be stored",
        async (decision) => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          const target = await seedAccount(instance, "target", "platform", [
            "platform_admin",
          ]);
          await signIn(instance, target.principalId);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "platform",
          );
          const item = itemFor(target.principalId, "platform_admin");
          const before = await snapshot(
            instance,
            target.principalId,
            item.reviewId,
          );

          // Evidence is written last. Its reason_code column takes 100
          // characters, so Postgres itself refuses this row.
          const result = await refusal(
            decide(instance, reviewer.principalId, item, decision, {
              reasonCode: "R".repeat(120),
              ...(decision === "reduce" ? { reducedRoleCode: "viewer" } : {}),
            }),
          );

          expect(result).toMatchObject({ refused: true });
          expect(
            await snapshot(instance, target.principalId, item.reviewId),
          ).toEqual(before);
        },
        TIMEOUT_MS,
      );

      it(
        "accepts one of two simultaneous decisions and refuses a repeated or outdated one",
        async () => {
          const instance = await startInstance();
          const other = await startInstance();
          const reviewer = await seedReviewer(instance);
          const target = await seedAccount(instance, "target", "platform", [
            "platform_admin",
          ]);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "platform",
          );
          const item = itemFor(target.principalId, "platform_admin");

          expect(
            await refusal(
              decide(
                instance,
                reviewer.principalId,
                { ...item, version: item.version + 1 },
                "remove",
              ),
            ),
          ).toMatchObject({ refused: true, status: 409 });
          expect(
            effective(await bindings(instance, target.membershipId)),
          ).toEqual(["platform_admin"]);

          const results = await whileLocked(instance, 2, () =>
            Promise.all([
              refusal(decide(instance, reviewer.principalId, item, "remove")),
              refusal(decide(other, reviewer.principalId, item, "remove")),
            ]),
          );
          expect(results.filter((result) => !result.refused)).toHaveLength(1);
          expect(results.find((result) => result.refused)).toMatchObject({
            status: 409,
          });
          const evidence = await instance.db.query(
            "SELECT 1 FROM iam.access_review_evidence WHERE review_id = $1",
            [item.reviewId],
          );
          expect(evidence.rows).toHaveLength(1);

          // A finished remediation cannot be decided again, even with the
          // current version: "certify" would claim a role that is gone.
          const current = (await storedItem(instance, item.reviewId))!.record;
          const settled = await snapshot(
            instance,
            target.principalId,
            item.reviewId,
          );
          for (const decision of ["certify", "remove"] as const)
            expect(
              await refusal(
                decide(instance, reviewer.principalId, current, decision),
              ),
            ).toMatchObject({ refused: true, status: 409 });
          expect(
            await snapshot(instance, target.principalId, item.reviewId),
          ).toEqual(settled);
        },
        TIMEOUT_MS,
      );
    });

    it.each([
      ["was replaced by another role", ["viewer"]],
      ["was given to an account listed without one", []],
    ] as const)(
      "changes nothing when the role %s after the review opened",
      async (_, listed) => {
        const instance = await startInstance();
        const reviewer = await seedReviewer(instance);
        const target = await seedAccount(instance, "target", "ops", listed);
        const { itemFor } = await openCampaign(
          instance,
          reviewer.principalId,
          "operations",
        );
        const item = itemFor(target.principalId);
        // The same row, as the tenant mirror and the fleet screens write it.
        const at = new Date().toISOString();
        await instance.repo.ensureRoleBindingRecord({
          roleBindingId: `${target.membershipId}:viewer`,
          sourceRef: `src_b_${target.membershipId}:viewer`,
          membershipId: target.membershipId,
          roleCode: "ops_user",
          grantedByPrincipalId: null,
          approvalId: null,
          validFrom: PAST,
          validTo: null,
          createdAt: at,
          updatedAt: at,
        });
        const before = await snapshot(
          instance,
          target.principalId,
          item.reviewId,
        );

        const result = await refusal(
          decide(instance, reviewer.principalId, item, "remove"),
        );

        expect(
          await snapshot(instance, target.principalId, item.reviewId),
        ).toEqual(before);
        expect(result).toMatchObject({
          status: 409,
          code: "ACCESS_REVIEW_ROLE_CHANGED",
        });
        expect(await workforceLogin(instance, target, "ops")).toMatchObject({
          roles: ["ops_user"],
        });
      },
      TIMEOUT_MS,
    );

    it(
      "does not hand out a lower role when the old one ended while the decision waited",
      async () => {
        const instance = await startInstance();
        const reviewer = await seedReviewer(instance);
        const target = await seedAccount(instance, "target", "platform", [
          "superadmin",
        ]);
        const { itemFor } = await openCampaign(
          instance,
          reviewer.principalId,
          "platform",
        );
        const [role] = await bindings(instance, target.membershipId);

        const result = await whileLocked(
          instance,
          1,
          () =>
            refusal(
              decide(
                instance,
                reviewer.principalId,
                itemFor(target.principalId, "superadmin"),
                "reduce",
                { reducedRoleCode: "viewer" },
              ),
            ),
          (client) =>
            instance.repo.endRoleBinding(
              role!.record,
              { endedAt: new Date().toISOString() },
              client,
            ),
        );

        expect(
          effective(await bindings(instance, target.membershipId)),
        ).toEqual([]);
        expect(result).toMatchObject({
          status: 409,
          code: "ACCESS_REVIEW_ROLE_CHANGED",
        });
      },
      TIMEOUT_MS,
    );

    it(
      "keeps the role ended when it was written by an instance whose clock runs ahead",
      async () => {
        const instance = await startInstance();
        const reviewer = await seedReviewer(instance);
        const target = await seedAccount(instance, "target", "platform", [
          "viewer",
        ]);
        const [role] = await bindings(instance, target.membershipId);
        // A write with the same content is skipped, so this one also sets an
        // end date.
        const ahead = {
          ...role!.record,
          validTo: new Date(Date.now() + 86_400_000).toISOString(),
          updatedAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
        await instance.repo.ensureRoleBindingRecord(ahead);
        expect(
          (await bindings(instance, target.membershipId))[0]!.record.updatedAt,
        ).toBe(ahead.updatedAt);
        const { itemFor } = await openCampaign(
          instance,
          reviewer.principalId,
          "platform",
        );

        await decide(
          instance,
          reviewer.principalId,
          itemFor(target.principalId, "viewer"),
          "remove",
        );
        // The other instance writes its copy again.
        await instance.repo.ensureRoleBindingRecord(ahead);

        expect(
          effective(await bindings(instance, target.membershipId)),
        ).toEqual([]);
      },
      TIMEOUT_MS,
    );

    describe("last administrator", () => {
      /** Suspends every other platform account until this test ends. */
      async function isolatePlatformAdmins(
        { db }: Instance,
        keep: readonly string[],
      ) {
        const others = await db.query<{ membership_id: string }>(
          `UPDATE iam.identity_memberships
              SET membership_status = 'suspended',
                  record = jsonb_set(record, '{status}', '"suspended"')
            WHERE realm = 'platform' AND membership_status = 'active'
              AND NOT (principal_id = ANY($1::text[]))
              AND principal_id <> 'principal_platform_admin_default'
          RETURNING membership_id`,
          [keep],
        );
        restores.push(async () => {
          const cleanup = new DatabaseService();
          try {
            await cleanup.query(
              `UPDATE iam.identity_memberships
                  SET membership_status = 'active',
                      record = jsonb_set(record, '{status}', '"active"')
                WHERE membership_id = ANY($1::text[])`,
              [others.rows.map((row) => row.membership_id)],
            );
          } finally {
            await cleanup.onModuleDestroy();
          }
        });
      }

      it.each([
        ["remove", undefined],
        ["reduce", "viewer"],
      ] as const)(
        "refuses to %s the last platform administrator",
        async (decision, reducedRoleCode) => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          // The built-in account exists in every database and must not count
          // as somebody who could still administer the platform.
          await isolatePlatformAdmins(instance, [reviewer.principalId]);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "platform",
          );
          const item = itemFor(reviewer.principalId, "platform_admin");
          const before = await snapshot(
            instance,
            reviewer.principalId,
            item.reviewId,
          );

          const result = await refusal(
            decide(
              instance,
              reviewer.principalId,
              item,
              decision,
              reducedRoleCode ? { reducedRoleCode } : {},
            ),
          );

          expect(
            await snapshot(instance, reviewer.principalId, item.reviewId),
          ).toEqual(before);
          expect(result).toMatchObject({
            refused: true,
            status: 409,
            code: "IAM_LAST_ADMIN_PROTECTION",
          });
        },
        TIMEOUT_MS,
      );

      it(
        "keeps one administrator when two reviews remove the last two at the same time",
        async () => {
          const instance = await startInstance();
          const other = await startInstance();
          const reviewer = await seedReviewer(instance);
          const first = await seedAccount(instance, "first", "platform", [
            "superadmin",
          ]);
          const second = await seedAccount(instance, "second", "platform", [
            "platform_admin",
          ]);
          // Two campaigns, so that their own rows do not keep the decisions
          // apart.
          const campaigns = [
            await openCampaign(instance, reviewer.principalId, "platform"),
            await openCampaign(other, reviewer.principalId, "platform"),
          ] as const;
          await isolatePlatformAdmins(instance, [
            first.principalId,
            second.principalId,
          ]);

          // Whichever goes second started before the first one ended its role.
          const results = await whileLocked(instance, 2, () =>
            Promise.all([
              refusal(
                decide(
                  instance,
                  reviewer.principalId,
                  campaigns[0].itemFor(first.principalId, "superadmin"),
                  "remove",
                ),
              ),
              refusal(
                decide(
                  other,
                  reviewer.principalId,
                  campaigns[1].itemFor(second.principalId, "platform_admin"),
                  "remove",
                ),
              ),
            ]),
          );

          expect([
            ...effective(await bindings(instance, first.membershipId)),
            ...effective(await bindings(instance, second.membershipId)),
          ]).toHaveLength(1);
          expect(results.filter((result) => result.refused)).toMatchObject([
            { code: "IAM_LAST_ADMIN_PROTECTION" },
          ]);
        },
        TIMEOUT_MS,
      );

      it(
        "leaves the last administrator overdue with an alert and still handles the rest of the batch",
        async () => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          const viewer = await seedAccount(instance, "viewer", "platform", [
            "viewer",
          ]);
          const reviewerSession = await signIn(instance, reviewer.principalId);
          const viewerSession = await signIn(instance, viewer.principalId);
          await isolatePlatformAdmins(instance, [
            reviewer.principalId,
            viewer.principalId,
          ]);
          const { campaign, itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "platform",
            { overduePolicy: "auto_revoke" },
          );
          const adminItem = itemFor(reviewer.principalId, "platform_admin");
          const viewerItem = itemFor(viewer.principalId, "viewer");
          await expire(instance, campaign.campaignId, [adminItem, viewerItem]);

          await instance.service.evaluateOverdueCampaigns();

          expect(await storedItem(instance, adminItem.reviewId)).toMatchObject({
            status: "overdue",
            session_revoked: false,
            record: { status: "overdue" },
          });
          expect(
            effective(await bindings(instance, reviewer.membershipId)),
          ).toEqual(["platform_admin"]);
          expect(await sessionRow(instance, reviewerSession)).toMatchObject({
            status: "active",
          });
          const alerts = await instance.events.listEvents(null, {
            eventType: "access_review.overdue_auto_revoke_failed",
          });
          expect(
            alerts.filter((event) => event.targetId === adminItem.reviewId),
          ).toEqual([
            expect.objectContaining({
              severity: "critical",
              reasonCode: "IAM_LAST_ADMIN_PROTECTION",
            }),
          ]);

          expect(await storedItem(instance, viewerItem.reviewId)).toMatchObject(
            { status: "removed", session_revoked: true },
          );
          expect(await workforceLogin(instance, viewer, "platform")).toEqual({
            denied: "IAP_WORKFORCE_USER_INACTIVE",
          });
          // The swept account was signed in: that session is closed and the
          // system leaves the revoker column empty (DEV-2).
          expect(await sessionRow(instance, viewerSession)).toMatchObject({
            status: "revoked",
            revoked_by_principal_id: null,
            revoke_reason: "ACCESS_REVIEW_OVERDUE_AUTO_REVOKE",
          });
          const evidence = await instance.db.query<{
            before_state: unknown;
            after_state: unknown;
          }>(
            "SELECT before_state, after_state FROM iam.access_review_evidence WHERE review_id = $1",
            [viewerItem.reviewId],
          );
          expect(evidence.rows).toEqual([
            {
              before_state: expect.objectContaining({
                role: expect.objectContaining({
                  roleBindingId: viewerItem.roleBindingId,
                  roleCode: "viewer",
                  validTo: null,
                }),
              }),
              after_state: expect.objectContaining({
                role: expect.objectContaining({
                  roleBindingId: viewerItem.roleBindingId,
                  validTo: expect.any(String),
                }),
              }),
            },
          ]);
        },
        TIMEOUT_MS,
      );
    });

    describe("accounts that would come back on their own", () => {
      const { publicKey, privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
      });

      it(
        "refuses a service account whose role is set in the environment and keeps it overdue",
        async () => {
          const instance = await startInstance();
          const reviewer = await seedReviewer(instance);
          const principalId = `svc-access-review-${runId}`;
          const email = `${principalId}@example.iam.gserviceaccount.com`;
          principalIds.add(principalId);
          vi.stubEnv(
            "WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS",
            JSON.stringify([
              {
                serviceAccountEmail: email,
                principalId,
                actorId: principalId,
                displayName: "Access review fixture",
                roles: ["ops_user"],
                scopes: [],
                allowedTokenAudiences: ["https://api.example.org"],
                routeScopes: ["* *"],
                ciTenantActorGrants: [],
              },
            ]),
          );
          vi.stubGlobal(
            "fetch",
            vi.fn(
              async () =>
                new Response(
                  JSON.stringify({
                    keys: [
                      { ...publicKey.export({ format: "jwk" }), kid: "k" },
                    ],
                  }),
                  { status: 200 },
                ),
            ),
          );
          // The real adapter writes these rows; its source_ref is what the
          // review has to recognise.
          const authenticate = async () => {
            const now = Math.floor(Date.now() / 1000);
            await new GoogleWorkloadIdentityAdapter(
              instance.repo,
            ).verifyServicePrincipal(
              {
                "x-drts-google-id-token": jwt.sign(
                  {
                    iss: "https://accounts.google.com",
                    sub: principalId,
                    email,
                    email_verified: true,
                    aud: "https://api.example.org",
                    iat: now,
                    exp: now + 300,
                    jti: randomUUID(),
                  },
                  privateKey,
                  { algorithm: "RS256", keyid: "k" },
                ),
              },
              { requestMethod: "GET", requestPath: "/" },
            );
          };
          await authenticate();
          const ops = await seedAccount(instance, "ops", "ops", ["ops_user"]);
          const { campaign, itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "operations",
            { overduePolicy: "auto_revoke" },
          );
          const item = itemFor(principalId, "ops_user");
          const before = await snapshot(instance, principalId, item.reviewId);

          for (const [decision, extra] of [
            ["remove", {}],
            ["reduce", { reducedRoleCode: "ops_observer" }],
          ] as const) {
            const result = await refusal(
              decide(instance, reviewer.principalId, item, decision, extra),
            );
            expect(result).toMatchObject({
              refused: true,
              status: 409,
              code: "ACCESS_REVIEW_ENVIRONMENT_MANAGED",
            });
            expect(result.refused && result.message).toMatch(/environment/i);
          }
          expect(await snapshot(instance, principalId, item.reviewId)).toEqual(
            before,
          );

          const opsItem = itemFor(ops.principalId, "ops_user");
          await expire(instance, campaign.campaignId, [item, opsItem]);
          await instance.service.evaluateOverdueCampaigns();

          expect(await storedItem(instance, item.reviewId)).toMatchObject({
            status: "overdue",
            session_revoked: false,
          });
          const alerts = await instance.events.listEvents(null, {
            eventType: "access_review.overdue_auto_revoke_failed",
          });
          expect(
            alerts.filter((event) => event.targetId === item.reviewId),
          ).toEqual([
            expect.objectContaining({
              reasonCode: "ACCESS_REVIEW_ENVIRONMENT_MANAGED",
            }),
          ]);
          expect(await storedItem(instance, opsItem.reviewId)).toMatchObject({
            status: "removed",
          });
        },
        TIMEOUT_MS,
      );

      /** Puts pre-existing identity rows back exactly as they were. */
      async function preserve({ db }: Instance, principalId: string) {
        const read = async <T>(text: string) =>
          (await db.query<{ row: T }>(text, [principalId])).rows.map(
            (entry) => entry.row,
          );
        const memberships = await read<Record<string, unknown>>(
          "SELECT to_jsonb(m) AS row FROM iam.identity_memberships m WHERE principal_id = $1",
        );
        const roles = await read<Record<string, unknown>>(
          "SELECT to_jsonb(b) AS row FROM iam.identity_role_bindings b JOIN iam.identity_memberships m USING (membership_id) WHERE m.principal_id = $1",
        );
        restores.push(async () => {
          const cleanup = new DatabaseService();
          try {
            await cleanup.query(
              "DELETE FROM iam.identity_role_bindings WHERE membership_id IN (SELECT membership_id FROM iam.identity_memberships WHERE principal_id = $1)",
              [principalId],
            );
            await cleanup.query(
              "DELETE FROM iam.identity_memberships WHERE principal_id = $1",
              [principalId],
            );
            for (const [table, rows] of [
              ["iam.identity_memberships", memberships],
              ["iam.identity_role_bindings", roles],
            ] as const)
              for (const row of rows)
                await cleanup.query(
                  `INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`,
                  [JSON.stringify(row)],
                );
          } finally {
            await cleanup.onModuleDestroy();
          }
        });
      }

      it(
        "does not bring back the built-in platform account's role on the next start",
        async () => {
          const instance = await startInstance();
          const builtIn = "principal_platform_admin_default";
          await preserve(instance, builtIn);
          const reviewer = await seedReviewer(instance);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "platform",
          );
          const item = itemFor(builtIn, "platform_admin");

          await decide(instance, reviewer.principalId, item, "remove");

          const ended = await bindings(instance, item.membershipId!);
          expect(effective(ended)).toEqual([]);
          const restarted = await startInstance();
          expect(await bindings(restarted, item.membershipId!)).toEqual(ended);
          expect(
            await restarted.repo.findMembershipById(item.membershipId!),
          ).toMatchObject({ status: "active" });
        },
        TIMEOUT_MS,
      );

      it(
        "keeps a reduced built-in account reduced on the next start",
        async () => {
          const instance = await startInstance();
          const builtIn = "principal_platform_admin_default";
          await preserve(instance, builtIn);
          const reviewer = await seedReviewer(instance);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "platform",
          );
          const item = itemFor(builtIn, "platform_admin");

          await decide(instance, reviewer.principalId, item, "reduce", {
            reducedRoleCode: "viewer",
          });

          const reduced = await bindings(instance, item.membershipId!);
          expect(effective(reduced)).toEqual(["viewer"]);
          const restarted = await startInstance();
          expect(await bindings(restarted, item.membershipId!)).toEqual(
            reduced,
          );
        },
        TIMEOUT_MS,
      );

      it(
        "keeps the membership of a seeded platform user, so the seed does not add the role again",
        async () => {
          const instance = await startInstance();
          const bootstrap = async (target: Instance) =>
            // Only the account bootstrap runs; the rest of module init prepares
            // documents this test has no use for.
            (
              new PlatformAdminService(
                new AuditNotificationService(),
                undefined,
                target.repo,
              ) as unknown as {
                bootstrapSeedPlatformAdminUsers(): Promise<void>;
              }
            ).bootstrapSeedPlatformAdminUsers();
          const seeded = async () =>
            (
              await instance.db.query<{
                principal_id: string;
                membership_id: string;
              }>(
                `SELECT principal_id, membership_id FROM iam.identity_memberships
                  WHERE membership_id LIKE 'membership_platform_user%' AND realm = 'ops'
                    AND principal_id IN (SELECT principal_id FROM iam.identity_principals WHERE lower(email_normalized) = 'ops@platform.drts')`,
              )
            ).rows[0];
          const existedBefore = await seeded();
          await bootstrap(instance);
          const account = (await seeded())!;
          if (existedBefore) await preserve(instance, account.principal_id);
          else
            for (const row of (
              await instance.db.query<{ principal_id: string }>(
                "SELECT principal_id FROM iam.identity_principals WHERE lower(email_normalized) IN ('ops@platform.drts', 'admin@platform.drts')",
              )
            ).rows)
              principalIds.add(row.principal_id);
          // The seed starts as migration_pending; an administrator activates it.
          await instance.db.query(
            `UPDATE iam.identity_memberships SET membership_status = 'active',
                    record = jsonb_set(record, '{status}', '"active"')
              WHERE membership_id = $1`,
            [account.membership_id],
          );
          const reviewer = await seedReviewer(instance);
          const { itemFor } = await openCampaign(
            instance,
            reviewer.principalId,
            "operations",
          );

          await decide(
            instance,
            reviewer.principalId,
            itemFor(account.principal_id),
            "remove",
          );
          const ended = await bindings(instance, account.membership_id);
          expect(effective(ended)).toEqual([]);

          const restarted = await startInstance();
          await bootstrap(restarted);
          expect(await bindings(restarted, account.membership_id)).toEqual(
            ended,
          );
        },
        TIMEOUT_MS,
      );
    });
  },
);
