import { createHash, randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AccessReviewItemRecord,
  IdentityContext,
  PrivilegedRoleGrantRecord,
  TenantUserRoleRecord,
} from "@drts/contracts";

import { JwtAuthService } from "../../src/common/auth/jwt-auth.service";
import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { OidcPkceService } from "../../src/modules/auth/oidc-pkce.service";
import { AccessReviewService } from "../../src/modules/identity/access-review.service";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import { SecurityEventsRepository } from "../../src/modules/security-events/security-events.repository";
import { SecurityEventsService } from "../../src/modules/security-events/security-events.service";
import { TenantInvitationDeliveryService } from "../../src/modules/tenant-partner/tenant-invitation-delivery.service";
import { TenantPartnerModule } from "../../src/modules/tenant-partner/tenant-partner.module";
import { TenantPartnerRepository } from "../../src/modules/tenant-partner/tenant-partner.repository";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

// ACCESS-REVIEW-REMEDIATION-ROLE-CHANGE-20261224: a tenant login takes its role
// from admin.phase1_tenant_user_roles, and every API instance also keeps a copy
// in memory. These cases use real services on the formal schema, one pool per
// instance. Runs in the hosted "Product API unit tests" shards after
// db:migrate; skipped without DATABASE_URL, like the other *.pg.test.ts files.
const ISSUER = "https://issuer.access-review.example";
const FUTURE = "2999-01-01T00:00:00.000Z";
const PAST = "2026-01-01T00:00:00.000Z";
const TIMEOUT_MS = 90_000;

describe.skipIf(!process.env.DATABASE_URL)(
  "access review remediation of tenant users (formal schema)",
  () => {
    type Instance = {
      db: DatabaseService;
      identity: IdentityRepository;
      repository: TenantPartnerRepository;
      events: SecurityEventsService;
      tenant: TenantPartnerService;
      reviews: AccessReviewService;
      jwt: JwtAuthService;
      settle: () => Promise<void>;
    };
    const instances: Instance[] = [];
    const tenants = new Set<string>();
    const reviewerIds = new Set<string>();
    const campaignIds = new Set<string>();
    const seededKeys = new Map<string, string[]>();
    // Tables that module init may fill with demo rows when they are empty.
    const BOOTSTRAP_TABLES = [
      ["admin.phase1_partner_channel_entries", "entry_slug"],
      ["admin.phase1_partner_ingress_credentials", "key_id"],
      ["core.phase1_tenant_cost_centers", "tenant_id || '/' || code"],
      ["admin.phase1_tenant_user_roles", "user_id"],
    ] as const;

    beforeEach(() => {
      vi.stubEnv("APP_ENV", "local");
      vi.stubEnv("AUTH_MODE", "local");
      vi.stubEnv("OIDC_MOCK_MODE", "true");
      vi.stubEnv("OIDC_ISSUER", ISSUER);
      vi.stubEnv("JWT_SECRET", "test_jwt_secret_key_32_characters_long_min!");
    });

    afterEach(async () => {
      const cleanup = new DatabaseService();
      try {
        for (const instance of instances) {
          instance.tenant.onModuleDestroy();
          await instance.settle();
        }
        await cleanup.query(
          "DELETE FROM iam.access_review_campaigns WHERE campaign_id = ANY($1::text[])",
          [[...campaignIds]],
        );
        const principals = await cleanup.query<{ principal_id: string }>(
          "SELECT DISTINCT principal_id FROM iam.identity_memberships WHERE tenant_id = ANY($1::text[])",
          [[...tenants]],
        );
        const people = [
          [...principals.rows.map((row) => row.principal_id), ...reviewerIds],
        ];
        const memberships =
          "SELECT membership_id FROM iam.identity_memberships WHERE principal_id = ANY($1::text[])";
        for (const statement of [
          "DELETE FROM iam.identity_refresh_families WHERE session_id IN (SELECT session_id FROM iam.identity_sessions WHERE principal_id = ANY($1::text[]))",
          "DELETE FROM iam.identity_sessions WHERE principal_id = ANY($1::text[])",
          "UPDATE iam.identity_memberships SET invitation_id = NULL WHERE principal_id = ANY($1::text[])",
          `DELETE FROM iam.identity_invitations WHERE membership_id IN (${memberships})`,
          `DELETE FROM iam.privileged_role_grants WHERE target_membership_id IN (${memberships})`,
          `DELETE FROM iam.identity_role_bindings WHERE membership_id IN (${memberships})`,
          "DELETE FROM iam.identity_memberships WHERE principal_id = ANY($1::text[])",
          "DELETE FROM iam.identity_principals WHERE principal_id = ANY($1::text[])",
        ])
          await cleanup.query(statement, people);
        await cleanup.query(
          "DELETE FROM admin.phase1_tenant_user_roles WHERE tenant_id = ANY($1::text[])",
          [[...tenants]],
        );
        for (const [table, key] of BOOTSTRAP_TABLES)
          if (seededKeys.has(table))
            await cleanup.query(
              `DELETE FROM ${table} WHERE NOT (${key} = ANY($1::text[]))`,
              [seededKeys.get(table)],
            );
        // Evidence and admin.security_events are append-only by trigger. Their
        // rows stay under random ids that no other suite reads.
      } finally {
        tenants.clear();
        reviewerIds.clear();
        campaignIds.clear();
        seededKeys.clear();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await cleanup.onModuleDestroy();
        await Promise.all(
          instances.splice(0).map((instance) => instance.db.onModuleDestroy()),
        );
      }
    });

    /** One API instance with its own pool and its own copy of the users. */
    async function startInstance(): Promise<Instance> {
      const db = new DatabaseService();
      const identity = new IdentityRepository(db);
      const repository = new TenantPartnerRepository(db);
      const events = new SecurityEventsService(
        new SecurityEventsRepository(db),
      );
      const background = new Set<Promise<unknown>>();
      const track = <T>(work: Promise<T>) => {
        background.add(work);
        void work.catch(() => undefined).then(() => background.delete(work));
        return work;
      };
      // Both spies call the real method; they only let the test wait for writes
      // that the service starts in the background. Startup mirrors every tenant
      // user, so other suites' fixtures are left out.
      const persistChanges = repository.persistChanges.bind(repository);
      vi.spyOn(repository, "persistChanges").mockImplementation(
        (changes, executor) => track(persistChanges(changes, executor)),
      );
      const syncUser = identity.syncLegacyTenantUserRole.bind(identity);
      vi.spyOn(identity, "syncLegacyTenantUserRole").mockImplementation(
        async (...args) =>
          tenants.has(args[0].tenantId)
            ? track(syncUser(...args))
            : (null as unknown as Awaited<ReturnType<typeof syncUser>>),
      );
      if (seededKeys.size === 0)
        for (const [table, key] of BOOTSTRAP_TABLES) {
          const rows = await db.query<{ key: string }>(
            `SELECT ${key} AS key FROM ${table}`,
          );
          seededKeys.set(
            table,
            rows.rows.map((row) => row.key),
          );
        }

      const tenant = new TenantPartnerService(
        new AuditNotificationService(),
        repository,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        events,
        identity,
        new TenantInvitationDeliveryService(),
      );
      const reviews = new AccessReviewService(identity, db, events);
      // The production module is what connects the two services.
      new TenantPartnerModule(reviews, tenant);
      const instance: Instance = {
        db,
        identity,
        repository,
        events,
        tenant,
        reviews,
        jwt: new JwtAuthService(identity, tenant),
        settle: async () => {
          while (background.size > 0) await Promise.allSettled([...background]);
        },
      };
      instances.push(instance);
      await identity.onModuleInit();
      await tenant.onModuleInit();
      await instance.settle();
      return instance;
    }

    /** An account that accepted its invitation, so it can really sign in. */
    async function addUser(
      instance: Instance,
      tenantId: string,
      key: string,
      roleCode: string,
    ) {
      const { identity, repository, tenant } = instance;
      const userId = `${key}-${randomUUID()}`;
      const code = `partner_${tenantId}_${key}`;
      const subject = `sub_oidc_${createHash("sha256").update(code).digest("hex").slice(0, 12)}`;
      const at = new Date().toISOString();
      const invited: TenantUserRoleRecord = {
        userId,
        tenantId,
        email: `${key}@${tenantId}.example.org`,
        displayName: `Access review ${key}`,
        roleCode,
        status: "invited",
        approvalNotificationOptOut: false,
        invitedAt: at,
        updatedAt: at,
      };
      await repository.persistChanges({ userRoles: [invited] });
      const mirror = await identity.syncLegacyTenantUserRole(invited);
      const tokenHash = createHash("sha256").update(randomUUID()).digest("hex");
      await identity.upsertInvitationRecord({
        ...mirror.invitation!,
        tokenHash,
        deliveryStatus: "delivered",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
      await tenant.acceptTenantOidcInvitation(tokenHash, {
        issuer: ISSUER,
        subject,
        email: invited.email,
        tenantId,
      });
      return {
        userId,
        tenantId,
        code,
        subject,
        principalId: mirror.principal.principalId,
        membershipId: mirror.membership.membershipId,
      };
    }
    type User = Awaited<ReturnType<typeof addUser>>;

    async function setup(
      users: readonly (readonly [key: string, roleCode: string])[],
    ) {
      const tenantId = `arr-${randomUUID()}`;
      tenants.add(tenantId);
      const a = await startInstance();
      const accounts: Record<string, User> = {};
      for (const [key, roleCode] of users)
        accounts[key] = await addUser(a, tenantId, key, roleCode);
      const reviewerId = `p_reviewer_${randomUUID().slice(0, 12)}`;
      reviewerIds.add(reviewerId);
      await a.identity.ensurePrincipalRecord({
        principalId: reviewerId,
        sourceRef: `src_${reviewerId}`,
        issuer: "test_issuer",
        subject: reviewerId,
        principalType: "human",
        email: null,
        emailVerified: false,
        displayName: "Reviewer",
        status: "active",
        createdAt: PAST,
        updatedAt: PAST,
      });
      return { a, tenantId, accounts, reviewerId };
    }

    const reviewer = (actorId: string) =>
      ({
        actorType: "platform_admin",
        actorId,
        realm: "platform",
        tenantId: null,
      }) as unknown as IdentityContext;

    async function openCampaign(
      instance: Instance,
      tenantId: string,
      reviewerId: string,
      overduePolicy: "auto_revoke" | "alert_only" = "alert_only",
    ) {
      const { campaign, items } = await instance.reviews.createCampaign(
        {
          title: "Tenant review",
          realm: "tenant",
          tenantId,
          reviewerPrincipalId: reviewerId,
          deadlineAt: FUTURE,
          overduePolicy,
        },
        reviewer(reviewerId),
      );
      campaignIds.add(campaign.campaignId);
      const itemFor = (user: User) => {
        const item = items.find(
          (candidate) => candidate.targetPrincipalId === user.principalId,
        );
        if (!item) throw new Error(`No review item for ${user.userId}`);
        return item;
      };
      return { campaign, itemFor };
    }

    function decide(
      { reviews }: Instance,
      reviewerId: string,
      item: AccessReviewItemRecord,
      decision: "reduce" | "remove",
      extra: { reducedRoleCode?: string; reasonCode?: string } = {},
    ) {
      return reviews.decideReviewItem(
        item.reviewId,
        {
          reviewId: item.reviewId,
          decision,
          ...(extra.reducedRoleCode
            ? { reducedRoleCode: extra.reducedRoleCode }
            : {}),
          mutation: {
            reasonCode: extra.reasonCode ?? "ACCESS_REVIEW_TEST",
            expectedVersion: item.version,
          },
        },
        reviewer(reviewerId),
      );
    }

    async function refusal(work: Promise<unknown>) {
      try {
        await work;
        return { refused: false as const };
      } catch (error) {
        const failure = error as { code?: string; getStatus?: () => number };
        return {
          refused: true as const,
          status: failure.getStatus?.(),
          code: failure.code,
        };
      }
    }

    /** The real tenant sign-in: what role it hands out, or why it refuses. */
    async function login(instance: Instance, user: User) {
      const { identity, tenant, jwt, events } = instance;
      const oidc = new OidcPkceService(
        jwt,
        tenant,
        events,
        undefined,
        undefined,
        identity,
      );
      const state = oidc.generateLoginParameters("tenant", {
        tenantId: user.tenantId,
      });
      try {
        const session = await oidc.exchangeTenantCallbackSession(
          {
            provider: "oidc",
            code: user.code,
            state: state.state,
            tenantId: user.tenantId,
            callbackUrl: "http://localhost:3000/api/auth/callback",
          },
          { stateToken: state.stateToken },
        );
        return {
          roles: session.identity.roles,
          scopes: session.identity.scopes,
          token: session.accessToken,
        };
      } catch (error) {
        return { denied: (error as { code?: string }).code };
      }
    }

    async function storedUser({ db }: Instance, userId: string) {
      const result = await db.query<{
        role_code: string;
        status: string;
        updated_at: Date;
        record: TenantUserRoleRecord;
      }>(
        "SELECT role_code, status, updated_at, record FROM admin.phase1_tenant_user_roles WHERE user_id = $1",
        [userId],
      );
      return result.rows[0];
    }

    async function effectiveRoles({ db }: Instance, membershipId: string) {
      const result = await db.query<{ role_code: string }>(
        "SELECT role_code FROM iam.identity_role_bindings WHERE membership_id = $1 AND (valid_to IS NULL OR valid_to > NOW()) ORDER BY role_code",
        [membershipId],
      );
      return result.rows.map((row) => row.role_code);
    }

    const inMemory = ({ tenant }: Instance, user: User) =>
      tenant
        .listTenantUsers(user.tenantId)
        .find((candidate) => candidate.userId === user.userId);

    /** Every row a decision may touch, to prove a refusal changed nothing. */
    async function snapshot(
      { db }: Instance,
      user: User,
      item: AccessReviewItemRecord,
    ) {
      const read = async (text: string, value: string) =>
        (await db.query(text, [value])).rows;
      return {
        tenantUsers: await read(
          "SELECT * FROM admin.phase1_tenant_user_roles WHERE tenant_id = $1 ORDER BY user_id",
          user.tenantId,
        ),
        principal: await read(
          "SELECT * FROM iam.identity_principals WHERE principal_id = $1",
          user.principalId,
        ),
        membership: await read(
          "SELECT * FROM iam.identity_memberships WHERE membership_id = $1",
          user.membershipId,
        ),
        bindings: await read(
          "SELECT * FROM iam.identity_role_bindings WHERE membership_id = $1 ORDER BY role_binding_id",
          user.membershipId,
        ),
        sessions: await read(
          "SELECT * FROM iam.identity_sessions WHERE principal_id = $1 ORDER BY session_id",
          user.principalId,
        ),
        item: await read(
          "SELECT * FROM iam.access_review_items WHERE review_id = $1",
          item.reviewId,
        ),
        evidence: await read(
          "SELECT * FROM iam.access_review_evidence WHERE review_id = $1",
          item.reviewId,
        ),
      };
    }

    it(
      "remove stops the tenant login, closes the open session and survives re-sync and restart",
      async () => {
        const { a, tenantId, accounts, reviewerId } = await setup([
          ["admin", "tenant_admin"],
          ["member", "tenant_finance_admin"],
        ]);
        const member = accounts.member!;
        const before = await login(a, member);
        expect(before).toMatchObject({ roles: ["tenant_finance_admin"] });
        expect(await a.jwt.verifyAccessToken(before.token!)).not.toBeNull();
        const active = (await storedUser(a, member.userId))!.record;
        const { itemFor } = await openCampaign(a, tenantId, reviewerId);
        const item = itemFor(member);
        expect(item.roleCode).toBe("tenant_finance_admin");

        const { evidence } = await decide(a, reviewerId, item, "remove");

        // Checked first: a sign-in attempt would refresh this copy by itself.
        expect(inMemory(a, member)).toMatchObject({ status: "suspended" });
        expect(await storedUser(a, member.userId)).toMatchObject({
          status: "suspended",
          record: { status: "suspended" },
        });
        expect(await effectiveRoles(a, member.membershipId)).toEqual([]);
        expect(await login(a, member)).toEqual({
          denied: "IAM_MEMBERSHIP_NOT_ACTIVE",
        });
        expect(await a.jwt.verifyAccessToken(before.token!)).toBeNull();
        expect(evidence.beforeState).toMatchObject({
          role: {
            roleBindingId: item.roleBindingId,
            roleCode: "tenant_finance_admin",
            validTo: null,
          },
          tenantUser: { roleCode: "tenant_finance_admin", status: "active" },
        });
        expect(evidence.afterState).toMatchObject({
          role: {
            roleBindingId: item.roleBindingId,
            validTo: expect.any(String),
          },
          tenantUser: { status: "suspended" },
        });
        // Evidence is kept forever; it names the account by id, not by email.
        expect(JSON.stringify(evidence)).not.toContain("example.org");

        // The mirror replays both the pre-removal row and the current one.
        await a.identity.syncLegacyTenantUserRole(active);
        await a.identity.syncLegacyTenantUserRole(
          (await storedUser(a, member.userId))!.record,
        );
        expect(await effectiveRoles(a, member.membershipId)).toEqual([]);
        const restarted = await startInstance();
        expect(await effectiveRoles(restarted, member.membershipId)).toEqual(
          [],
        );
        expect(await login(restarted, member)).toEqual({
          denied: "IAM_MEMBERSHIP_NOT_ACTIVE",
        });
        // The other person in the tenant is untouched.
        expect(await login(restarted, accounts.admin!)).toMatchObject({
          roles: ["tenant_admin"],
        });
      },
      TIMEOUT_MS,
    );

    it(
      "reduce hands out exactly the lower role, even when the old role was also granted temporarily",
      async () => {
        const { a, tenantId, accounts, reviewerId } = await setup([
          ["admin", "tenant_admin"],
          ["second", "tenant_admin"],
        ]);
        const second = accounts.second!;
        const grant: PrivilegedRoleGrantRecord = {
          grantId: `grant_${randomUUID()}`,
          requestId: null,
          tenantId,
          realm: "tenant",
          targetUserId: second.principalId,
          targetMembershipId: second.membershipId,
          roleCode: "tenant_admin",
          grantedByPrincipalId: reviewerId,
          approvalId: null,
          validFrom: PAST,
          validTo: null,
          status: "active",
          createdAt: PAST,
          updatedAt: PAST,
        };
        await a.identity.savePrivilegedRoleGrant(grant);
        const { itemFor } = await openCampaign(a, tenantId, reviewerId);

        const { evidence } = await decide(
          a,
          reviewerId,
          itemFor(second),
          "reduce",
          { reducedRoleCode: "tenant_viewer" },
        );

        const current = await login(a, second);
        expect(current).toMatchObject({ roles: ["tenant_viewer"] });
        expect(current.scopes).not.toContain("tenant:write");
        expect(await storedUser(a, second.userId)).toMatchObject({
          role_code: "tenant_viewer",
          status: "active",
        });
        expect(inMemory(a, second)).toMatchObject({
          roleCode: "tenant_viewer",
          status: "active",
        });
        expect(evidence.afterState).toMatchObject({
          role: { roleCode: "tenant_viewer" },
          endedRole: { roleCode: "tenant_admin" },
          endedGrantIds: [grant.grantId],
          tenantUser: { roleCode: "tenant_viewer", status: "active" },
        });
        const restarted = await startInstance();
        expect(await effectiveRoles(restarted, second.membershipId)).toEqual([
          "tenant_viewer",
        ]);
        expect(await login(restarted, second)).toMatchObject({
          roles: ["tenant_viewer"],
        });
      },
      TIMEOUT_MS,
    );

    it.each([
      ["remove", {}],
      ["reduce", { reducedRoleCode: "tenant_viewer" }],
    ] as const)(
      "refuses to %s the tenant's last administrator and changes nothing",
      async (decision, extra) => {
        const { a, tenantId, accounts, reviewerId } = await setup([
          ["admin", "tenant_admin"],
          ["member", "tenant_viewer"],
        ]);
        const admin = accounts.admin!;
        await login(a, admin);
        const { itemFor } = await openCampaign(a, tenantId, reviewerId);
        const item = itemFor(admin);
        const before = await snapshot(a, admin, item);
        const memory = inMemory(a, admin);

        const result = await refusal(
          decide(a, reviewerId, item, decision, extra),
        );

        expect(await snapshot(a, admin, item)).toEqual(before);
        expect(inMemory(a, admin)).toEqual(memory);
        expect(result).toEqual({
          refused: true,
          status: 409,
          code: "IAM_LAST_ADMIN_PROTECTION",
        });
      },
      TIMEOUT_MS,
    );

    it(
      "an instance with an older copy cannot write a removed role back",
      async () => {
        const { a, tenantId, accounts, reviewerId } = await setup([
          ["admin", "tenant_admin"],
          ["member", "tenant_finance_admin"],
        ]);
        const member = accounts.member!;
        const { itemFor } = await openCampaign(a, tenantId, reviewerId);
        const b = await startInstance();
        const stale = inMemory(b, member)!;
        expect(stale.status).toBe("active");

        await decide(a, reviewerId, itemFor(member), "remove");
        const removed = await storedUser(a, member.userId);
        expect(removed).toMatchObject({ status: "suspended" });

        // Binding the sign-in subject saves the whole cached user, and any
        // other write from this instance's memory takes the same route.
        b.tenant.bindTenantUserSubject(tenantId, member.userId, member.subject);
        await b.settle();
        expect(await storedUser(a, member.userId)).toEqual(removed);
        await b.repository.persistChanges({ userRoles: [stale] });
        expect(await storedUser(a, member.userId)).toEqual(removed);
        expect(await effectiveRoles(a, member.membershipId)).toEqual([]);

        for (const instance of [a, b])
          expect(await login(instance, member)).toEqual({
            denied: "IAM_MEMBERSHIP_NOT_ACTIVE",
          });
        // Reading the account for that login brought the older copy up to date.
        expect(inMemory(b, member)).toMatchObject({ status: "suspended" });
      },
      TIMEOUT_MS,
    );

    it(
      "also ends a session stored under the tenant user's own id",
      async () => {
        const { a, tenantId, accounts, reviewerId } = await setup([
          ["admin", "tenant_admin"],
          ["member", "tenant_viewer"],
        ]);
        const member = accounts.member!;
        const { itemFor } = await openCampaign(a, tenantId, reviewerId);
        const item = itemFor(member);
        // A sign-in before the account was mirrored has no membership yet, so
        // the session carries this id instead of the principal's.
        expect(member.userId).not.toBe(item.targetPrincipalId);
        reviewerIds.add(member.userId);
        const issued = await a.jwt.issueSessionToken({
          authMode: "jwt_bearer",
          actorType: "tenant_admin",
          actorId: member.userId,
          realm: "tenant",
          tenantId,
          roleFamilies: ["tenant"],
          roles: ["tenant_viewer"],
          scopes: [],
        });

        await decide(a, reviewerId, item, "remove");

        const session = await a.db.query<{
          principal_id: string;
          status: string;
        }>(
          "SELECT principal_id, status FROM iam.identity_sessions WHERE session_id = $1",
          [issued.sessionId],
        );
        expect(session.rows).toEqual([
          { principal_id: member.userId, status: "revoked" },
        ]);
      },
      TIMEOUT_MS,
    );

    it(
      "leaves the tenant user, the memory copy and the session alone when the decision cannot be stored",
      async () => {
        const { a, tenantId, accounts, reviewerId } = await setup([
          ["admin", "tenant_admin"],
          ["member", "tenant_finance_admin"],
        ]);
        const member = accounts.member!;
        const session = await login(a, member);
        const { itemFor } = await openCampaign(a, tenantId, reviewerId);
        const item = itemFor(member);
        const before = await snapshot(a, member, item);
        const memory = inMemory(a, member);

        // Evidence is written last, and its reason_code takes 100 characters.
        const result = await refusal(
          decide(a, reviewerId, item, "remove", {
            reasonCode: "R".repeat(120),
          }),
        );

        expect(result).toMatchObject({ refused: true });
        expect(await snapshot(a, member, item)).toEqual(before);
        expect(inMemory(a, member)).toEqual(memory);
        expect(await a.jwt.verifyAccessToken(session.token!)).not.toBeNull();
      },
      TIMEOUT_MS,
    );

    it(
      "refuses a decision about a role the user no longer has",
      async () => {
        const { a, tenantId, accounts, reviewerId } = await setup([
          ["admin", "tenant_admin"],
          ["member", "tenant_finance_admin"],
        ]);
        const member = accounts.member!;
        const { itemFor } = await openCampaign(a, tenantId, reviewerId);
        const item = itemFor(member);
        await a.tenant.updateTenantUserRole(
          tenantId,
          member.userId,
          { roleCode: "tenant_viewer" },
          undefined,
          {
            authMode: "jwt_bearer",
            actorType: "tenant_admin",
            actorId: accounts.admin!.userId,
            realm: "tenant",
            tenantId,
            roleFamilies: ["tenant"],
            roles: ["tenant_admin"],
            scopes: ["tenant:read", "tenant:write"],
            supportedExecutionModes: [],
          },
        );
        const before = await snapshot(a, member, item);

        expect(
          await refusal(decide(a, reviewerId, item, "remove")),
        ).toMatchObject({ refused: true, status: 409 });

        expect(await snapshot(a, member, item)).toEqual(before);
        expect(await login(a, member)).toMatchObject({
          roles: ["tenant_viewer"],
        });
      },
      TIMEOUT_MS,
    );

    it(
      "refuses when the tenant role already changed but its mirror has not caught up",
      async () => {
        const { a, tenantId, accounts, reviewerId } = await setup([
          ["admin", "tenant_admin"],
          ["member", "tenant_finance_admin"],
        ]);
        const member = accounts.member!;
        const { itemFor } = await openCampaign(a, tenantId, reviewerId);
        const item = itemFor(member);
        await a.repository.persistChanges({
          userRoles: [
            {
              ...(await storedUser(a, member.userId))!.record,
              roleCode: "tenant_viewer",
              updatedAt: new Date().toISOString(),
            },
          ],
        });
        expect(await effectiveRoles(a, member.membershipId)).toEqual([
          "tenant_finance_admin",
        ]);
        const before = await snapshot(a, member, item);

        const result = await refusal(decide(a, reviewerId, item, "remove"));

        expect(await snapshot(a, member, item)).toEqual(before);
        expect(result).toEqual({
          refused: true,
          status: 409,
          code: "ACCESS_REVIEW_ROLE_CHANGED",
        });
      },
      TIMEOUT_MS,
    );

    it(
      "the overdue sweep signs out and suspends a user who is online but keeps the last administrator",
      async () => {
        const { a, tenantId, accounts, reviewerId } = await setup([
          ["admin", "tenant_admin"],
          ["member", "tenant_finance_admin"],
        ]);
        const member = accounts.member!;
        const admin = accounts.admin!;
        const memberSession = await login(a, member);
        const adminSession = await login(a, admin);
        const { campaign, itemFor } = await openCampaign(
          a,
          tenantId,
          reviewerId,
          "auto_revoke",
        );
        await a.db.query(
          "UPDATE iam.access_review_campaigns SET deadline_at = NOW() - interval '1 day' WHERE campaign_id = $1",
          [campaign.campaignId],
        );

        await a.reviews.evaluateOverdueCampaigns();

        const statuses = await a.db.query<{
          review_id: string;
          status: string;
        }>(
          "SELECT review_id, status FROM iam.access_review_items WHERE campaign_id = $1",
          [campaign.campaignId],
        );
        expect(
          Object.fromEntries(
            statuses.rows.map((row) => [row.review_id, row.status]),
          ),
        ).toEqual({
          [itemFor(member).reviewId]: "removed",
          [itemFor(admin).reviewId]: "overdue",
        });
        expect(await a.jwt.verifyAccessToken(memberSession.token!)).toBeNull();
        expect(await login(a, member)).toEqual({
          denied: "IAM_MEMBERSHIP_NOT_ACTIVE",
        });
        expect(inMemory(a, member)).toMatchObject({ status: "suspended" });
        expect(
          await a.jwt.verifyAccessToken(adminSession.token!),
        ).not.toBeNull();
        expect(await login(a, admin)).toMatchObject({
          roles: ["tenant_admin"],
        });
        const alerts = await a.db.query<{ reason_code: string }>(
          "SELECT reason_code FROM admin.security_events WHERE target_id = $1 AND event_type = 'access_review.overdue_auto_revoke_failed'",
          [itemFor(admin).reviewId],
        );
        expect(alerts.rows).toEqual([
          { reason_code: "IAM_LAST_ADMIN_PROTECTION" },
        ]);
      },
      TIMEOUT_MS,
    );

    it(
      "refuses to change a tenant user's role while the tenant service is not connected",
      async () => {
        const { a, tenantId, accounts, reviewerId } = await setup([
          ["admin", "tenant_admin"],
          ["member", "tenant_finance_admin"],
        ]);
        const member = accounts.member!;
        const { itemFor } = await openCampaign(a, tenantId, reviewerId);
        const item = itemFor(member);
        const before = await snapshot(a, member, item);
        // Ending only the iam.* role would report "removed" while the tenant
        // login still hands the role out.
        const unconnected: Instance = {
          ...a,
          reviews: new AccessReviewService(a.identity, a.db, a.events),
        };

        expect(
          await refusal(decide(unconnected, reviewerId, item, "remove")),
        ).toMatchObject({ refused: true, status: 503 });

        expect(await snapshot(a, member, item)).toEqual(before);
      },
      TIMEOUT_MS,
    );
  },
);
