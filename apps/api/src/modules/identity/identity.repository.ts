import { createHash, randomBytes, randomUUID } from "node:crypto";

import { Injectable, Logger, OnModuleInit, Optional } from "@nestjs/common";
import type { PoolClient, QueryResultRow } from "pg";

import type {
  CanonicalAccountStatus,
  CanonicalIdentityInvitationRecord,
  CanonicalIdentityMembershipRecord,
  CanonicalIdentityPrincipalRecord,
  CanonicalIdentityRoleBindingRecord,
  CanonicalIdentitySessionRecord,
  CanonicalRefreshFamilyRecord,
  CanonicalTenantUserIdentitySnapshot,
  ConsumeAndRotateRefreshTokenCommand,
  ConsumeAndRotateRefreshTokenResult,
  IamSessionInventoryQuery,
  PrivilegedRoleApprovalRequestRecord,
  PrivilegedRoleGrantRecord,
  TenantUserRoleRecord,
} from "@drts/contracts";

import { DatabaseService } from "../../common/db";
import { detectAuthEnvironment } from "../../config/auth-startup-config";

type JsonRecordRow = {
  record: unknown;
};

/**
 * Controls whether an upsert may overwrite an existing role binding's
 * validFrom.
 *
 * Default (false): validFrom is set-once, like createdAt. This protects
 * idempotent authentication provisioning (Google workload identity re-auth,
 * IAP auto-provisioning) where two callers can race to create the same
 * previously-unseen role binding; the second writer must not stomp the
 * first writer's already-persisted validFrom/updatedAt and bump the
 * workforce token version, which would invalidate the first writer's
 * still-valid session (SR-AUTH-SESSION-SUPERSEDE-20261003 R3).
 *
 * true: the caller has read the current binding and is making an
 * intentional grant change (e.g. an administrator changing roleCode), and
 * the new validFrom it supplies must persist, even if validFrom is the
 * only field that changed (SR-AUTH-SESSION-SUPERSEDE-20261003 R4).
 */
export type RoleBindingMutationOptions = {
  allowValidFromMutation?: boolean;
};

type PersistedSessionRow = {
  session_id: string;
  source_ref: string | null;
  principal_id: string;
  membership_id: string | null;
  realm: string;
  status: string;
  auth_time: string;
  auth_methods: string[];
  token_version: number | string;
  idle_expires_at: string | null;
  absolute_expires_at: string;
  revoked_at: string | null;
  revoked_by_principal_id: string | null;
  revoke_reason: string | null;
  device_summary: unknown;
  risk_summary: unknown;
  created_at: string;
  updated_at: string;
  record: unknown;
};

type PersistedRefreshFamilyRow = {
  family_id: string;
  source_ref: string | null;
  session_id: string;
  current_token_hash: string;
  counter: number;
  status: string;
  expires_at: string;
  compromised_at: string | null;
  created_at: string;
  updated_at: string;
  record: unknown;
};

export interface ConsumeWorkloadIdentityAssertionInput {
  assertionHash: string;
  issuer: string;
  subject: string;
  exchangeAudience: string;
  tokenAudience: string;
  exchangeNonceHash?: string | null;
  principalId?: string | null;
  expiresAt: string;
}

const LEGACY_TENANT_USER_ISSUER = "legacy_tenant_email";

export interface TenantOidcProof {
  issuer: string;
  subject: string;
  email: string;
  tenantId?: string | null;
}

export type OidcBoundTenantUser = TenantUserRoleRecord & {
  oidcIssuer?: string;
  subjectId?: string;
};

/**
 * Output of PasswordHashingService.hash(), handed to the invitation-accept
 * password branch. Never contains the plaintext password (SA/SD §2, §4).
 */
export interface PasswordInvitationCredential {
  passwordHash: string;
  passwordAlgo: string;
  pepperVersion: string;
}

export interface StoredPasswordCredential extends PasswordInvitationCredential {
  principalId: string;
  failedAttempts: number;
  lockedUntil: string | null;
  mustChangeAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Progressive account-dimension lockout for `identity_password_credentials`
 * (SA/SD §4, docs/02-architecture/portal-password-login-20261113/01_system_sa_sd.md):
 * 5 failures locks 5 minutes, 10 locks 30 minutes, 15 locks 24 hours. Ordered
 * highest-threshold-first so the first match wins.
 */
export const PASSWORD_LOGIN_LOCKOUT_THRESHOLDS = [
  { attempts: 15, lockMs: 24 * 60 * 60 * 1000 },
  { attempts: 10, lockMs: 30 * 60 * 1000 },
  { attempts: 5, lockMs: 5 * 60 * 1000 },
] as const;

export interface PasswordLoginLockoutState {
  failedAttempts: number;
  lockedUntil: string | null;
}

/** Output of `PasswordHashingService.hash()`, handed to the opportunistic
 * rehash write below. */
export interface RehashedPasswordCredential {
  hash: string;
  algo: string;
  pepperVersion: string;
}

export function hashIdentitySecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** PWD-LOGIN-006 SA/SD §6: shorter than the 24h invitation window because this
 * token acts on an already-active account, a higher-risk operation. */
export const PASSWORD_RESET_TOKEN_TTL_MS = 15 * 60 * 1000;

export type PasswordResetRealm = "tenant" | "agency" | "partner";

/**
 * BUREAU-R13: placeholder issuer of an invited agency principal. The
 * principal is rebound to the verified Google (issuer, sub) when, and only
 * when, the invitation is accepted; nobody can authenticate as this issuer.
 */
export const AGENCY_INVITATION_ISSUER = "agency_invitation";

export interface AgencyOidcProof {
  issuer: string;
  subject: string;
  email: string;
  /** Agency named in the login state; must equal the invitation's agency. */
  agencyId?: string | null;
}

export interface AgencyMembershipSnapshot {
  principal: CanonicalIdentityPrincipalRecord;
  membership: CanonicalIdentityMembershipRecord;
  roleBindings: CanonicalIdentityRoleBindingRecord[];
  agencyId: string;
}

export interface IssueAgencyInvitationInput {
  agencyId: string;
  email: string;
  roleCode: string;
  accessValidTo: string;
  tokenHash: string;
  expiresAt: string;
  issuerPrincipalId: string | null;
}

export function buildAgencyScopeRef(agencyId: string): string {
  return `agency:${agencyId}`;
}

export function parseAgencyScopeRef(scopeRef: string | null | undefined) {
  const match = /^agency:(.+)$/.exec(scopeRef ?? "");
  return match?.[1] ?? null;
}

/**
 * FLEET-ONB-002 SA/SD §2 (docs/02-architecture/fleet-staff-onboarding-20261114/01_system_sa_sd.md):
 * placeholder issuer of an invited Fleet staff principal, mirroring
 * `AGENCY_INVITATION_ISSUER`. The principal is rebound to the verified
 * Google `(issuer, sub)` — or stays at this placeholder for a password-only
 * accept — only when the invitation is accepted; nobody can authenticate as
 * this issuer.
 */
export const FLEET_INVITATION_ISSUER = "fleet_invitation";

/**
 * FLEET-ONB-002 SA/SD §0, §2: the `fleet:<entrySlug>` membership scope and
 * the principal/membership/role-binding `sourceRef` formulas that
 * `manageFleetHumanRole` (below) and `exchangePartnerCallbackSession`
 * (`apps/api/src/modules/auth/oidc-pkce.service.ts`, outside this task's
 * write_scopes) already compare against as inline string literals. These
 * helpers exist so FLEET-ONB-003/004's invitation-issue/accept code builds
 * the exact same strings instead of re-deriving the convention; they must
 * stay byte-identical to those inline literals, or role/session lookups
 * silently stop recognizing records this task's callers create.
 */
export function buildFleetScopeRef(entrySlug: string): string {
  return `fleet:${entrySlug}`;
}

export function buildFleetPartnerPrincipalSourceRef(
  principalId: string,
): string {
  return `jwt_principal:partner:${principalId}`;
}

export function buildFleetMemberSourceRef(
  entrySlug: string,
  principalId: string,
): string {
  return `fleet_member:${entrySlug}:${principalId}`;
}

export function buildFleetRoleBindingSourceRef(
  entrySlug: string,
  principalId: string,
): string {
  return `fleet_role:${entrySlug}:${principalId}`;
}

export function parseFleetScopeRef(scopeRef: string | null | undefined) {
  const match = /^fleet:(.+)$/.exec(scopeRef ?? "");
  return match?.[1] ?? null;
}

/**
 * FLEET-ONB-004 SA/SD §3: the verified Google proof handed to
 * `acceptFleetStaffOidcInvitation`. `entrySlug`, when given, is the entry
 * named by the login state (mirrors `AgencyOidcProof.agencyId`) and must
 * equal the invitation's own entry -- an unrelated valid entry slug must
 * never let an attacker probe or consume a different entry's invitation.
 */
export interface FleetOidcProof {
  issuer: string;
  subject: string;
  email: string;
  entrySlug?: string | null;
}

export interface FleetMembershipSnapshot {
  principal: CanonicalIdentityPrincipalRecord;
  membership: CanonicalIdentityMembershipRecord;
  roleBindings: CanonicalIdentityRoleBindingRecord[];
  entrySlug: string;
  fleetPartnerId: string;
}

/** The minimal surface `acceptFleetStaffOidcInvitation` needs from a
 * `PartnerUserIdentityLinkRepository` to create or re-verify the
 * `(entrySlug, sub)` link for the invited canonical Fleet principal inside
 * its own transaction (SA/SD §3 step 4, updated per 2026-11-22 product
 * decision), without this file importing the whole class as a constructor
 * dependency. A real `PartnerUserIdentityLinkRepository` instance satisfies
 * this structurally. */
export interface FleetStaffIdentityLinkWriter {
  createForInvitedPrincipal(
    entrySlug: string,
    partnerUserRef: string,
    drtsPassengerId: string,
    now?: string,
    executor?: {
      query<T extends QueryResultRow>(
        text: string,
        values?: readonly unknown[],
      ): Promise<{ rows: T[] }>;
    },
  ): Promise<{
    entrySlug?: string;
    partnerUserRef?: string;
    drtsPassengerId: string;
    status?: string;
    consentScope?: string;
  } | null>;
}

/**
 * FLEET-ONB-003 SA/SD §2: unlike `issueAgencyInvitation`, the Fleet
 * principal/membership/role-binding sourceRef formulas above are keyed by
 * `principalId`, which does not exist yet when an invitation is first
 * issued. The principal's `subject` (`fleet:<entrySlug>:email:<email>`) is
 * the only value known in advance of a principalId and is covered by the
 * `(issuer, subject)` unique constraint, so `issueFleetStaffInvitation`
 * locks on it to find a pre-existing (e.g. previously revoked/deactivated)
 * invited principal before deriving the sourceRef-keyed rows.
 */
export interface IssueFleetStaffInvitationInput {
  entrySlug: string;
  fleetPartnerId: string;
  email: string;
  roleCode: string;
  /** Optional explicit expiry; null means no expiry (SA/SD §2). */
  validTo: string | null;
  tokenHash: string;
  expiresAt: string;
  issuerPrincipalId: string | null;
}

@Injectable()
export class IdentityRepository implements OnModuleInit {
  private readonly logger = new Logger(IdentityRepository.name);
  private readonly fallbackTenantUsers = new Map<string, OidcBoundTenantUser>();

  private readonly fallbackPrincipals = new Map<
    string,
    CanonicalIdentityPrincipalRecord
  >();
  private readonly fallbackPrincipalSourceRefs = new Map<string, string>();

  private readonly fallbackMemberships = new Map<
    string,
    CanonicalIdentityMembershipRecord
  >();
  private readonly fallbackMembershipSourceRefs = new Map<string, string>();

  private readonly fallbackRoleBindings = new Map<
    string,
    CanonicalIdentityRoleBindingRecord
  >();
  private readonly fallbackRoleBindingSourceRefs = new Map<string, string>();

  private readonly fallbackInvitations = new Map<
    string,
    CanonicalIdentityInvitationRecord
  >();
  private readonly fallbackInvitationSourceRefs = new Map<string, string>();

  private readonly fallbackPasswordCredentials = new Map<
    string,
    StoredPasswordCredential
  >();

  private readonly fallbackPasswordResetTokens = new Map<
    string,
    {
      tokenHash: string;
      principalId: string;
      expiresAt: string;
      consumedAt: string | null;
      createdAt: string;
    }
  >();

  private readonly fallbackSessions = new Map<
    string,
    CanonicalIdentitySessionRecord
  >();

  private readonly fallbackRefreshFamilies = new Map<
    string,
    CanonicalRefreshFamilyRecord
  >();

  private readonly fallbackPreviousTokenHashes = new Map<string, string>();
  private readonly fallbackConsumedWorkloadAssertions = new Map<
    string,
    ConsumeWorkloadIdentityAssertionInput & { consumedAt: string }
  >();

  private readonly fallbackConsumedStepUpNonces = new Map<
    string,
    { nonce: string; expiresAt: string; consumedAt: string }
  >();

  private readonly fallbackPrivilegedRoleRequests = new Map<
    string,
    PrivilegedRoleApprovalRequestRecord
  >();

  private readonly fallbackPrivilegedRoleGrants = new Map<
    string,
    PrivilegedRoleGrantRecord
  >();

  constructor(@Optional() private readonly databaseService?: DatabaseService) {
    this.ensureDefaultPlatformAccount().catch(() => {});
    this.ensureLiveMapObserverAccount().catch(() => {});
  }

  async onModuleInit() {
    await this.ensureDefaultPlatformAccount();
    await this.ensureLiveMapObserverAccount();
  }

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  /** Lets a caller that only has this repository injected (e.g. AuthController,
   * PlatformAdminService) build its own NotificationDeliveryService against the
   * same durable Postgres outbox, without each caller needing its own
   * DatabaseService wiring. Never exposes credentials, only the connection. */
  getDatabaseService(): DatabaseService | undefined {
    return this.databaseService;
  }

  async ensureDefaultPlatformAccount(): Promise<{
    principal: CanonicalIdentityPrincipalRecord;
    membership: CanonicalIdentityMembershipRecord;
  }> {
    const existingPrincipal = await this.findPrincipalById(
      "principal_platform_admin_default",
    );
    const existingMemberships = existingPrincipal
      ? await this.findMembershipsByPrincipalId(
          "principal_platform_admin_default",
        )
      : [];
    const existingMembership = existingMemberships.find(
      (m) => m.membershipId === "membership_platform_admin_default",
    );
    const existingBindings = existingMembership
      ? await this.findRoleBindingsByMembershipId(
          "membership_platform_admin_default",
        )
      : [];
    const existingRoleBinding = existingBindings.find(
      (b) => b.sourceRef === "platform_admin_default:role_binding",
    );

    const now = new Date().toISOString();
    const principalDraft: CanonicalIdentityPrincipalRecord = {
      principalId: "principal_platform_admin_default",
      sourceRef: "platform_admin_default:principal",
      issuer: "iap_workforce",
      subject: "platform-admins@platform.drts",
      principalType: "human",
      email: "platform-admin@platform.drts",
      emailVerified: true,
      displayName: "Platform Admin",
      // Only a new account starts active with its default role. An existing one
      // keeps its status, role and end date: this runs on every start and must
      // not give back access that was taken away.
      status: existingPrincipal?.status ?? "active",
      createdAt: existingPrincipal?.createdAt ?? now,
      updatedAt: existingPrincipal?.updatedAt ?? now,
    };

    const membershipDraft: CanonicalIdentityMembershipRecord = {
      membershipId: "membership_platform_admin_default",
      sourceRef: "platform_admin_default:membership",
      principalId: principalDraft.principalId,
      realm: "platform",
      scopeRef: "platform:root",
      tenantId: null,
      partnerId: null,
      status: existingMembership?.status ?? "active",
      invitedByPrincipalId: null,
      invitationId: null,
      createdAt: existingMembership?.createdAt ?? now,
      updatedAt: existingMembership?.updatedAt ?? now,
    };

    const roleBindingDraft: CanonicalIdentityRoleBindingRecord = {
      roleBindingId: "role_binding_platform_admin_default",
      sourceRef: "platform_admin_default:role_binding",
      membershipId: membershipDraft.membershipId,
      roleCode: existingRoleBinding?.roleCode ?? "platform_admin",
      grantedByPrincipalId: existingRoleBinding?.grantedByPrincipalId ?? null,
      approvalId: null,
      validFrom: existingRoleBinding?.validFrom ?? now,
      validTo: existingRoleBinding?.validTo ?? null,
      createdAt: existingRoleBinding?.createdAt ?? now,
      updatedAt: existingRoleBinding?.updatedAt ?? now,
    };

    if (!this.isEnabled()) {
      const principal = this.upsertFallbackPrincipal(principalDraft);
      const membership = this.upsertFallbackMembership(membershipDraft);
      this.upsertFallbackRoleBinding(roleBindingDraft);
      return { principal, membership };
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const principal = await this.upsertPrincipal(
        client,
        principalDraft,
        true,
      );
      const membership = await this.upsertMembership(
        client,
        {
          ...membershipDraft,
          principalId: principal.principalId,
        },
        true,
      );
      await this.upsertRoleBinding(
        client,
        {
          ...roleBindingDraft,
          membershipId: membership.membershipId,
        },
        true,
      );
      await client.query("COMMIT");
      return { principal, membership };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async ensureLiveMapObserverAccount(): Promise<{
    principal: CanonicalIdentityPrincipalRecord;
    membership: CanonicalIdentityMembershipRecord;
  } | null> {
    const environment = detectAuthEnvironment(process.env);
    if (
      process.env.DRTS_E2E_PROVISIONING !== "true" ||
      environment === "production" ||
      environment === "staging"
    ) {
      return null;
    }
    const existingPrincipal = await this.findPrincipalById("live-map-observer");
    const existingMemberships = existingPrincipal
      ? await this.findMembershipsByPrincipalId("live-map-observer")
      : [];
    const existingMembership = existingMemberships.find(
      (m) => m.realm === "ops" && m.scopeRef === "ops",
    );

    const existingRoleBinding = existingMembership
      ? (
          await this.findRoleBindingsByMembershipId(
            existingMembership.membershipId,
          )
        ).find(
          (b) => b.sourceRef === "live_map_observer:role_binding:ops_observer",
        )
      : undefined;

    const now = new Date().toISOString();
    const principalDraft: CanonicalIdentityPrincipalRecord = {
      principalId: "live-map-observer",
      sourceRef: "live_map_observer:principal",
      issuer: "system",
      subject: "live-map-observer",
      principalType: "human",
      email: null,
      emailVerified: false,
      displayName: "Live Map Observer (E2E)",
      // Existing access is kept as it is; see ensureDefaultPlatformAccount.
      status: existingPrincipal?.status ?? "active",
      createdAt: existingPrincipal?.createdAt ?? now,
      updatedAt: existingPrincipal?.updatedAt ?? now,
    };

    const membershipDraft: CanonicalIdentityMembershipRecord = {
      membershipId:
        existingMembership?.membershipId ?? `membership_ops_${randomUUID()}`,
      sourceRef: "live_map_observer:membership:ops",
      principalId: principalDraft.principalId,
      realm: "ops",
      scopeRef: "ops",
      tenantId: null,
      partnerId: null,
      status: existingMembership?.status ?? "active",
      invitedByPrincipalId: null,
      invitationId: null,
      createdAt: existingMembership?.createdAt ?? now,
      updatedAt: existingMembership?.updatedAt ?? now,
    };

    const roleBindingDraft: CanonicalIdentityRoleBindingRecord = {
      ...(existingRoleBinding ?? {
        roleBindingId: `role_binding_ops_${randomUUID()}`,
        sourceRef: "live_map_observer:role_binding:ops_observer",
        roleCode: "ops_observer",
        grantedByPrincipalId: null,
        approvalId: null,
        validFrom: now,
        validTo: null,
        createdAt: now,
        updatedAt: now,
      }),
      membershipId: membershipDraft.membershipId,
    };

    if (!this.isEnabled()) {
      const principal = this.upsertFallbackPrincipal(principalDraft);
      const membership = this.upsertFallbackMembership(membershipDraft);
      this.upsertFallbackRoleBinding(roleBindingDraft);
      return { principal, membership };
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const principal = await this.upsertPrincipal(
        client,
        principalDraft,
        true,
      );
      const membership = await this.upsertMembership(
        client,
        {
          ...membershipDraft,
          principalId: principal.principalId,
        },
        true,
      );
      await this.upsertRoleBinding(
        client,
        {
          ...roleBindingDraft,
          membershipId: membership.membershipId,
        },
        true,
      );
      await client.query("COMMIT");
      return { principal, membership };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** With `callerClient` the writes join the caller's transaction. */
  async syncLegacyTenantUserRole(
    userRole: TenantUserRoleRecord,
    callerClient?: PoolClient,
  ): Promise<CanonicalTenantUserIdentitySnapshot> {
    const oidcUser = userRole as OidcBoundTenantUser;
    const normalizedEmail = userRole.email.trim().toLowerCase();
    const principalStatus = this.mapLegacyTenantStatus(userRole.status);
    const membershipStatus = this.mapLegacyTenantStatus(userRole.status);
    const scopeRef = this.buildTenantScopeRef(userRole.tenantId);
    const sourcePrefix = `tenant_user_role:${userRole.userId}`;
    const now = userRole.updatedAt;
    const invitationExpiresAt = this.buildLegacyInvitationExpiry(
      userRole.invitedAt,
    );

    const principalDraft: CanonicalIdentityPrincipalRecord = {
      principalId: `principal_${randomUUID()}`,
      sourceRef: `${sourcePrefix}:principal`,
      issuer: oidcUser.oidcIssuer || LEGACY_TENANT_USER_ISSUER,
      subject:
        oidcUser.oidcIssuer && oidcUser.subjectId
          ? oidcUser.subjectId
          : this.buildLegacyTenantSubject(userRole.tenantId, normalizedEmail),
      principalType: "human",
      email: normalizedEmail,
      emailVerified: Boolean(oidcUser.oidcIssuer && oidcUser.subjectId),
      displayName: userRole.displayName,
      status: principalStatus,
      createdAt: userRole.invitedAt,
      updatedAt: now,
    };

    const membershipDraft: CanonicalIdentityMembershipRecord = {
      membershipId: `membership_${randomUUID()}`,
      sourceRef: `${sourcePrefix}:membership`,
      principalId: principalDraft.principalId,
      realm: "tenant",
      scopeRef,
      tenantId: userRole.tenantId,
      partnerId: null,
      status: membershipStatus,
      invitedByPrincipalId: null,
      invitationId: null,
      createdAt: userRole.invitedAt,
      updatedAt: now,
    };

    const roleBindingDraft: CanonicalIdentityRoleBindingRecord = {
      roleBindingId: `role_binding_${randomUUID()}`,
      sourceRef: `${sourcePrefix}:role_binding`,
      membershipId: membershipDraft.membershipId,
      roleCode: userRole.roleCode,
      grantedByPrincipalId: null,
      approvalId: null,
      validFrom: userRole.invitedAt,
      validTo: null,
      createdAt: userRole.invitedAt,
      updatedAt: now,
    };

    const invitationDraft: CanonicalIdentityInvitationRecord | null = {
      invitationId: `invitation_${randomUUID()}`,
      sourceRef: `${sourcePrefix}:invitation`,
      membershipId: membershipDraft.membershipId,
      issuerPrincipalId: null,
      realm: "tenant",
      scopeRef,
      tenantId: userRole.tenantId,
      partnerId: null,
      email: normalizedEmail,
      roleCode: userRole.roleCode,
      tokenHash: this.hashLegacyInvitationSource(userRole.userId),
      deliveryStatus: "legacy_backfill",
      deliveryId: null,
      expiresAt: invitationExpiresAt,
      acceptedAt: null,
      revokedAt: userRole.status === "invited" ? null : userRole.updatedAt,
      createdAt: userRole.invitedAt,
      updatedAt: now,
    };

    if (!this.isEnabled()) {
      this.fallbackTenantUsers.set(userRole.userId, { ...userRole });
      const principal = this.upsertFallbackPrincipal(principalDraft);
      const membership = this.upsertFallbackMembership({
        ...membershipDraft,
        principalId: principal.principalId,
      });
      const roleBinding = this.upsertFallbackRoleBinding({
        ...roleBindingDraft,
        membershipId: membership.membershipId,
      });
      const existingInvitation = Array.from(
        this.fallbackInvitations.values(),
      ).find((candidate) => candidate.membershipId === membership.membershipId);
      const invitation =
        existingInvitation &&
        existingInvitation.deliveryStatus !== "legacy_backfill"
          ? { ...existingInvitation }
          : userRole.invitedAt.trim().length > 0
            ? this.upsertFallbackInvitation({
                ...invitationDraft,
                membershipId: membership.membershipId,
              })
            : null;
      const persistedMembership = invitation
        ? this.upsertFallbackMembership({
            ...membership,
            invitationId: invitation.invitationId,
          })
        : membership;
      return {
        principal,
        membership: persistedMembership,
        roleBinding,
        invitation,
      };
    }

    const client = callerClient ?? (await this.databaseService!.connect());
    const ownsTransaction = !callerClient;
    try {
      if (ownsTransaction) await client.query("BEGIN");
      const principal = await this.upsertPrincipal(
        client,
        principalDraft,
        true,
      );
      const membership = await this.upsertMembership(
        client,
        {
          ...membershipDraft,
          principalId: principal.principalId,
          invitationId: null,
        },
        true,
      );
      const roleBinding = await this.upsertRoleBinding(
        client,
        {
          ...roleBindingDraft,
          membershipId: membership.membershipId,
        },
        true,
      );
      const existingInvitationResult = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_invitations WHERE membership_id = $1 ORDER BY updated_at DESC LIMIT 1`,
        [membership.membershipId],
      );
      const existingInvitation = existingInvitationResult.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityInvitationRecord>(
            existingInvitationResult.rows[0].record,
            "iam.identity_invitations",
          )
        : null;
      const persistedInvitation =
        existingInvitation &&
        existingInvitation.deliveryStatus !== "legacy_backfill"
          ? existingInvitation
          : userRole.invitedAt.trim().length
            ? await this.upsertInvitation(client, {
                ...invitationDraft,
                membershipId: membership.membershipId,
              })
            : null;
      const persistedMembership = persistedInvitation
        ? await this.upsertMembership(
            client,
            {
              ...membership,
              invitationId: persistedInvitation.invitationId,
            },
            true,
          )
        : membership;
      if (ownsTransaction) await client.query("COMMIT");
      return {
        principal,
        membership: persistedMembership,
        roleBinding,
        invitation: persistedInvitation,
      };
    } catch (error) {
      if (ownsTransaction) await client.query("ROLLBACK");
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  }

  listPrincipals() {
    return Array.from(this.fallbackPrincipals.values(), (principal) => ({
      ...principal,
    }));
  }

  listMemberships() {
    return Array.from(this.fallbackMemberships.values(), (membership) => ({
      ...membership,
    }));
  }

  listRoleBindings() {
    return Array.from(this.fallbackRoleBindings.values(), (binding) => ({
      ...binding,
    }));
  }

  listInvitations() {
    return Array.from(this.fallbackInvitations.values(), (invitation) => ({
      ...invitation,
    }));
  }

  async findInvitationByTokenHash(
    tokenHash: string,
  ): Promise<CanonicalIdentityInvitationRecord | null> {
    if (!this.isEnabled()) {
      for (const invitation of this.fallbackInvitations.values()) {
        if (invitation.tokenHash === tokenHash) return { ...invitation };
      }
      return null;
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM iam.identity_invitations WHERE token_hash = $1 LIMIT 1`,
      [tokenHash],
    );
    return result.rows[0]?.record
      ? this.parseRecord<CanonicalIdentityInvitationRecord>(
          result.rows[0].record,
          "iam.identity_invitations",
        )
      : null;
  }

  async findInvitationByMembershipId(
    membershipId: string,
  ): Promise<CanonicalIdentityInvitationRecord | null> {
    if (!this.isEnabled()) {
      const invitation = Array.from(this.fallbackInvitations.values())
        .filter((candidate) => candidate.membershipId === membershipId)
        .sort((left, right) =>
          right.updatedAt.localeCompare(left.updatedAt),
        )[0];
      return invitation ? { ...invitation } : null;
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM iam.identity_invitations WHERE membership_id = $1 ORDER BY updated_at DESC LIMIT 1`,
      [membershipId],
    );
    return result.rows[0]?.record
      ? this.parseRecord<CanonicalIdentityInvitationRecord>(
          result.rows[0].record,
          "iam.identity_invitations",
        )
      : null;
  }

  /**
   * Returns the pending proof for a membership without ever selecting a
   * superseded, accepted, or revoked invitation.  A membership can retain an
   * invitation history after resend, so callers that mutate the current proof
   * must not rely on a timestamp tie-break alone.
   */
  async findPendingInvitationByMembershipId(
    membershipId: string,
  ): Promise<CanonicalIdentityInvitationRecord | null> {
    if (!this.isEnabled()) {
      const invitation = Array.from(this.fallbackInvitations.values())
        .filter(
          (candidate) =>
            candidate.membershipId === membershipId &&
            !candidate.acceptedAt &&
            !candidate.revokedAt,
        )
        .sort((left, right) =>
          right.updatedAt.localeCompare(left.updatedAt),
        )[0];
      return invitation ? { ...invitation } : null;
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record
         FROM iam.identity_invitations
        WHERE membership_id = $1
          AND (record->>'acceptedAt') IS NULL
          AND (record->>'revokedAt') IS NULL
        ORDER BY updated_at DESC
        LIMIT 1`,
      [membershipId],
    );
    return result.rows[0]?.record
      ? this.parseRecord<CanonicalIdentityInvitationRecord>(
          result.rows[0].record,
          "iam.identity_invitations",
        )
      : null;
  }

  async upsertInvitationRecord(
    invitation: CanonicalIdentityInvitationRecord,
  ): Promise<CanonicalIdentityInvitationRecord> {
    if (!this.isEnabled()) return this.upsertFallbackInvitation(invitation);
    const client = await this.databaseService!.connect();
    try {
      return await this.upsertInvitation(client, invitation);
    } finally {
      client.release();
    }
  }

  async findTenantUserForAuthentication(
    tenantId: string,
    userId: string,
  ): Promise<OidcBoundTenantUser | null> {
    if (!this.isEnabled()) {
      const user = this.fallbackTenantUsers.get(userId);
      return user?.tenantId === tenantId ? { ...user } : null;
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_tenant_user_roles WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, userId],
    );
    return result.rows[0]
      ? this.parseRecord<OidcBoundTenantUser>(
          result.rows[0].record,
          "admin.phase1_tenant_user_roles",
        )
      : null;
  }

  /** Read-only lookup of the canonical membership mirror that
   * `syncLegacyTenantUserRole` maintains for a legacy tenant user, keyed by
   * the same `tenant_user_role:${userId}:membership` sourceRef it upserts.
   * Callers use the returned membershipId to consult the authoritative
   * active-grant projection (`findActivePrivilegedGrantsForMembership`)
   * without writing a fresh mirror on every read. */
  async findMembershipIdForLegacyTenantUser(
    userId: string,
    client?: PoolClient,
  ): Promise<string | null> {
    const sourceRef = `tenant_user_role:${userId}:membership`;
    if (!this.isEnabled()) {
      return this.fallbackMembershipSourceRefs.get(sourceRef) ?? null;
    }
    const result = await this.executeSql<JsonRecordRow>(
      `SELECT record FROM iam.identity_memberships WHERE source_ref = $1 LIMIT 1`,
      [sourceRef],
      client,
    );
    return result.rows[0]?.record
      ? this.parseRecord<CanonicalIdentityMembershipRecord>(
          result.rows[0].record,
          "iam.identity_memberships",
        ).membershipId
      : null;
  }

  async findTenantUserByOidcSubject(
    proof: Pick<TenantOidcProof, "issuer" | "subject" | "tenantId">,
  ): Promise<OidcBoundTenantUser | null> {
    if (!this.isEnabled()) {
      const matches = [...this.fallbackTenantUsers.values()].filter(
        (user) =>
          user.oidcIssuer === proof.issuer &&
          user.subjectId === proof.subject &&
          (!proof.tenantId || user.tenantId === proof.tenantId),
      );
      return matches.length === 1 ? { ...matches[0]! } : null;
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM admin.phase1_tenant_user_roles
        WHERE record->>'oidcIssuer' = $1 AND record->>'subjectId' = $2
          AND ($3::text IS NULL OR tenant_id = $3) LIMIT 2`,
      [proof.issuer, proof.subject, proof.tenantId || null],
    );
    return result.rows.length === 1
      ? this.parseRecord<OidcBoundTenantUser>(
          result.rows[0]!.record,
          "admin.phase1_tenant_user_roles",
        )
      : null;
  }

  /** One transaction owns invitation consumption, identity binding and activation.
   * A failed check never burns the proof. V0153 still prevents a second
   * tenant binding even if this Google account also has a Fleet invitation. */
  async acceptTenantOidcInvitation(
    tokenHash: string,
    proof: TenantOidcProof,
  ): Promise<{
    user: OidcBoundTenantUser;
    invitation: CanonicalIdentityInvitationRecord;
  } | null> {
    const now = new Date().toISOString();
    const validInvitation = (
      invitation: CanonicalIdentityInvitationRecord | undefined,
    ) =>
      invitation &&
      invitation.realm === "tenant" &&
      !invitation.acceptedAt &&
      !invitation.revokedAt &&
      Date.parse(invitation.expiresAt) > Date.parse(now) &&
      invitation.email.toLowerCase() === proof.email.toLowerCase() &&
      (!proof.tenantId || proof.tenantId === invitation.tenantId);
    const validUser = (
      user: OidcBoundTenantUser | undefined,
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      user &&
      user.status === "invited" &&
      !user.oidcIssuer &&
      !user.subjectId &&
      user.tenantId === invitation.tenantId &&
      user.email.toLowerCase() === proof.email.toLowerCase() &&
      user.roleCode === invitation.roleCode;
    const activateUser = (user: OidcBoundTenantUser): OidcBoundTenantUser => ({
      ...user,
      status: "active",
      oidcIssuer: proof.issuer,
      subjectId: proof.subject,
      updatedAt: now,
    });
    if (!proof.issuer || !proof.subject || !proof.email) return null;
    if (!this.isEnabled()) {
      // No await before all checks and writes: the offline repository preserves
      // the same one-shot semantics for concurrent unit-test consumers.
      const invitation = [...this.fallbackInvitations.values()].find(
        (entry) => entry.tokenHash === tokenHash,
      );
      if (!invitation || !validInvitation(invitation)) return null;
      const membership = this.fallbackMemberships.get(invitation.membershipId);
      const principal =
        membership && this.fallbackPrincipals.get(membership.principalId);
      const user = [...this.fallbackTenantUsers.values()].find(
        (entry) =>
          membership?.sourceRef ===
          `tenant_user_role:${entry.userId}:membership`,
      );
      if (
        !membership ||
        membership.status !== "invited" ||
        membership.realm !== "tenant" ||
        membership.scopeRef !== invitation.scopeRef ||
        membership.tenantId !== invitation.tenantId ||
        !principal ||
        principal.status !== "invited" ||
        principal.issuer !== LEGACY_TENANT_USER_ISSUER ||
        !user ||
        principal.sourceRef !== `tenant_user_role:${user.userId}:principal` ||
        !validUser(user, invitation) ||
        [...this.fallbackPrincipals.values()].some(
          (entry) =>
            entry.issuer === proof.issuer && entry.subject === proof.subject,
        )
      )
        return null;
      const activated = activateUser(user);
      this.upsertFallbackPrincipal({
        ...principal,
        issuer: proof.issuer,
        subject: proof.subject,
        status: "active",
        emailVerified: true,
        updatedAt: now,
      });
      this.upsertFallbackMembership({
        ...membership,
        status: "active",
        updatedAt: now,
      });
      const accepted = this.upsertFallbackInvitation({
        ...invitation,
        acceptedAt: now,
        updatedAt: now,
      });
      this.fallbackTenantUsers.set(user.userId, activated);
      return { user: { ...activated }, invitation: accepted };
    }
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const invitationRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_invitations WHERE token_hash = $1
          AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > $2::timestamptz FOR UPDATE`,
        [tokenHash, now],
      );
      const invitation =
        invitationRows.rows[0] &&
        this.parseRecord<CanonicalIdentityInvitationRecord>(
          invitationRows.rows[0].record,
          "iam.identity_invitations",
        );
      if (!invitation || !validInvitation(invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const membershipRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships WHERE membership_id = $1 FOR UPDATE`,
        [invitation.membershipId],
      );
      const membership =
        membershipRows.rows[0] &&
        this.parseRecord<CanonicalIdentityMembershipRecord>(
          membershipRows.rows[0].record,
          "iam.identity_memberships",
        );
      if (
        !membership ||
        membership.status !== "invited" ||
        membership.realm !== "tenant" ||
        membership.scopeRef !== invitation.scopeRef ||
        membership.tenantId !== invitation.tenantId
      ) {
        await client.query("ROLLBACK");
        return null;
      }
      const principalRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_principals WHERE principal_id = $1 FOR UPDATE`,
        [membership.principalId],
      );
      const principal =
        principalRows.rows[0] &&
        this.parseRecord<CanonicalIdentityPrincipalRecord>(
          principalRows.rows[0].record,
          "iam.identity_principals",
        );
      const userId = /^tenant_user_role:(.+):membership$/.exec(
        membership.sourceRef ?? "",
      )?.[1];
      if (
        !principal ||
        principal.status !== "invited" ||
        principal.issuer !== LEGACY_TENANT_USER_ISSUER ||
        !userId
      ) {
        await client.query("ROLLBACK");
        return null;
      }
      const userRows = await client.query<JsonRecordRow>(
        `SELECT record FROM admin.phase1_tenant_user_roles WHERE user_id = $1 FOR UPDATE`,
        [userId],
      );
      const user =
        userRows.rows[0] &&
        this.parseRecord<OidcBoundTenantUser>(
          userRows.rows[0].record,
          "admin.phase1_tenant_user_roles",
        );
      if (
        !user ||
        principal.sourceRef !== `tenant_user_role:${user.userId}:principal` ||
        !validUser(user, invitation)
      ) {
        await client.query("ROLLBACK");
        return null;
      }
      const activated = activateUser(user);
      await this.upsertPrincipal(
        client,
        {
          ...principal,
          issuer: proof.issuer,
          subject: proof.subject,
          status: "active",
          emailVerified: true,
          updatedAt: now,
        },
        true,
      );
      await this.upsertMembership(
        client,
        { ...membership, status: "active", updatedAt: now },
        true,
      );
      const accepted = await this.upsertInvitation(client, {
        ...invitation,
        acceptedAt: now,
        updatedAt: now,
      });
      await client.query(
        `UPDATE admin.phase1_tenant_user_roles SET status = 'active', updated_at = $2::timestamptz, record = $3::jsonb WHERE user_id = $1`,
        [user.userId, now, JSON.stringify(activated)],
      );
      await client.query("COMMIT");
      return { user: activated, invitation: accepted };
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return null;
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * One transaction owns invitation consumption, membership activation and
   * password credential creation, locking the same invitation row (`FOR
   * UPDATE ... WHERE accepted_at IS NULL`) that `acceptTenantOidcInvitation`
   * locks. A password acceptance and a Google acceptance racing the same
   * token therefore serialize on that row: whichever transaction commits
   * `accepted_at` first wins, and the loser's own `validInvitation` check
   * (or its `expires_at > $2` / `accepted_at IS NULL` WHERE clause) sees the
   * already-accepted invitation and returns null (SA/SD §1, §5).
   *
   * Unlike the Google branch, `issuer`/`subject` are left at their
   * invitation-time placeholder (`LEGACY_TENANT_USER_ISSUER`): a password is
   * not an external IdP identity and must not occupy the (issuer, subject)
   * unique constraint, so a principal activated here can still bind Google
   * afterwards without conflict (SA/SD §1).
   */
  async acceptTenantInvitationWithPassword(
    tokenHash: string,
    credential: PasswordInvitationCredential,
  ): Promise<{
    user: OidcBoundTenantUser;
    invitation: CanonicalIdentityInvitationRecord;
  } | null> {
    const now = new Date().toISOString();
    const validInvitation = (
      invitation: CanonicalIdentityInvitationRecord | undefined,
    ) =>
      invitation &&
      invitation.realm === "tenant" &&
      !invitation.acceptedAt &&
      !invitation.revokedAt &&
      Date.parse(invitation.expiresAt) > Date.parse(now);
    const validUser = (
      user: OidcBoundTenantUser | undefined,
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      user &&
      user.status === "invited" &&
      !user.oidcIssuer &&
      !user.subjectId &&
      user.tenantId === invitation.tenantId &&
      user.email.toLowerCase() === invitation.email.toLowerCase() &&
      user.roleCode === invitation.roleCode;
    if (!this.isEnabled()) {
      // No await before all checks and writes: the offline repository
      // preserves the same one-shot semantics for concurrent unit-test
      // consumers as acceptTenantOidcInvitation.
      const invitation = [...this.fallbackInvitations.values()].find(
        (entry) => entry.tokenHash === tokenHash,
      );
      if (!invitation || !validInvitation(invitation)) return null;
      const membership = this.fallbackMemberships.get(invitation.membershipId);
      const principal =
        membership && this.fallbackPrincipals.get(membership.principalId);
      const user = [...this.fallbackTenantUsers.values()].find(
        (entry) =>
          membership?.sourceRef ===
          `tenant_user_role:${entry.userId}:membership`,
      );
      if (
        !membership ||
        membership.status !== "invited" ||
        membership.realm !== "tenant" ||
        membership.scopeRef !== invitation.scopeRef ||
        membership.tenantId !== invitation.tenantId ||
        !principal ||
        principal.status !== "invited" ||
        principal.issuer !== LEGACY_TENANT_USER_ISSUER ||
        !user ||
        principal.sourceRef !== `tenant_user_role:${user.userId}:principal` ||
        !validUser(user, invitation)
      )
        return null;
      const activated: OidcBoundTenantUser = {
        ...user,
        status: "active",
        updatedAt: now,
      };
      this.upsertFallbackPrincipal({
        ...principal,
        status: "active",
        emailVerified: true,
        updatedAt: now,
      });
      this.upsertFallbackMembership({
        ...membership,
        status: "active",
        updatedAt: now,
      });
      const accepted = this.upsertFallbackInvitation({
        ...invitation,
        acceptedAt: now,
        updatedAt: now,
      });
      this.fallbackTenantUsers.set(user.userId, activated);
      this.fallbackPasswordCredentials.set(principal.principalId, {
        principalId: principal.principalId,
        passwordHash: credential.passwordHash,
        passwordAlgo: credential.passwordAlgo,
        pepperVersion: credential.pepperVersion,
        failedAttempts: 0,
        lockedUntil: null,
        mustChangeAt: null,
        createdAt: now,
        updatedAt: now,
      });
      return { user: { ...activated }, invitation: accepted };
    }
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const invitationRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_invitations WHERE token_hash = $1
          AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > $2::timestamptz FOR UPDATE`,
        [tokenHash, now],
      );
      const invitation =
        invitationRows.rows[0] &&
        this.parseRecord<CanonicalIdentityInvitationRecord>(
          invitationRows.rows[0].record,
          "iam.identity_invitations",
        );
      if (!invitation || !validInvitation(invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const membershipRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships WHERE membership_id = $1 FOR UPDATE`,
        [invitation.membershipId],
      );
      const membership =
        membershipRows.rows[0] &&
        this.parseRecord<CanonicalIdentityMembershipRecord>(
          membershipRows.rows[0].record,
          "iam.identity_memberships",
        );
      if (
        !membership ||
        membership.status !== "invited" ||
        membership.realm !== "tenant" ||
        membership.scopeRef !== invitation.scopeRef ||
        membership.tenantId !== invitation.tenantId
      ) {
        await client.query("ROLLBACK");
        return null;
      }
      const principalRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_principals WHERE principal_id = $1 FOR UPDATE`,
        [membership.principalId],
      );
      const principal =
        principalRows.rows[0] &&
        this.parseRecord<CanonicalIdentityPrincipalRecord>(
          principalRows.rows[0].record,
          "iam.identity_principals",
        );
      const userId = /^tenant_user_role:(.+):membership$/.exec(
        membership.sourceRef ?? "",
      )?.[1];
      if (
        !principal ||
        principal.status !== "invited" ||
        principal.issuer !== LEGACY_TENANT_USER_ISSUER ||
        !userId
      ) {
        await client.query("ROLLBACK");
        return null;
      }
      const userRows = await client.query<JsonRecordRow>(
        `SELECT record FROM admin.phase1_tenant_user_roles WHERE user_id = $1 FOR UPDATE`,
        [userId],
      );
      const user =
        userRows.rows[0] &&
        this.parseRecord<OidcBoundTenantUser>(
          userRows.rows[0].record,
          "admin.phase1_tenant_user_roles",
        );
      if (
        !user ||
        principal.sourceRef !== `tenant_user_role:${user.userId}:principal` ||
        !validUser(user, invitation)
      ) {
        await client.query("ROLLBACK");
        return null;
      }
      const activated: OidcBoundTenantUser = {
        ...user,
        status: "active",
        updatedAt: now,
      };
      await this.upsertPrincipal(
        client,
        {
          ...principal,
          status: "active",
          emailVerified: true,
          updatedAt: now,
        },
        true,
      );
      await this.upsertMembership(
        client,
        { ...membership, status: "active", updatedAt: now },
        true,
      );
      const accepted = await this.upsertInvitation(client, {
        ...invitation,
        acceptedAt: now,
        updatedAt: now,
      });
      await client.query(
        `UPDATE admin.phase1_tenant_user_roles SET status = 'active', updated_at = $2::timestamptz, record = $3::jsonb WHERE user_id = $1`,
        [user.userId, now, JSON.stringify(activated)],
      );
      await client.query(
        `INSERT INTO iam.identity_password_credentials (
           principal_id, password_hash, password_algo, pepper_version, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (principal_id) DO UPDATE SET
           password_hash = EXCLUDED.password_hash,
           password_algo = EXCLUDED.password_algo,
           pepper_version = EXCLUDED.pepper_version,
           updated_at = EXCLUDED.updated_at`,
        [
          principal.principalId,
          credential.passwordHash,
          credential.passwordAlgo,
          credential.pepperVersion,
          now,
        ],
      );
      await client.query("COMMIT");
      return { user: activated, invitation: accepted };
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return null;
      throw error;
    } finally {
      client.release();
    }
  }

  /** Atomically consumes a valid proof so concurrent acceptance cannot activate twice. */
  async consumeInvitationToken(
    tokenHash: string,
    acceptedAt = new Date().toISOString(),
  ): Promise<CanonicalIdentityInvitationRecord | null> {
    if (!this.isEnabled()) {
      const invitation = await this.findInvitationByTokenHash(tokenHash);
      if (
        !invitation ||
        invitation.acceptedAt ||
        invitation.revokedAt ||
        Date.parse(invitation.expiresAt) <= Date.parse(acceptedAt)
      )
        return null;
      return this.upsertFallbackInvitation({
        ...invitation,
        acceptedAt,
        updatedAt: acceptedAt,
      });
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `UPDATE iam.identity_invitations SET accepted_at = $2::timestamptz, updated_at = $2::timestamptz, record = jsonb_set(jsonb_set(COALESCE(record, '{}'::jsonb), '{acceptedAt}', to_jsonb($2::text)), '{updatedAt}', to_jsonb($2::text)) WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > $2::timestamptz RETURNING record`,
      [tokenHash, acceptedAt],
    );
    return result.rows[0]?.record
      ? this.parseRecord<CanonicalIdentityInvitationRecord>(
          result.rows[0].record,
          "iam.identity_invitations",
        )
      : null;
  }

  /** Promotes the canonical principal and membership only after proof consumption. */
  async activateTenantInvitation(
    invitationId: string,
    activatedAt = new Date().toISOString(),
  ): Promise<CanonicalTenantUserIdentitySnapshot | null> {
    if (!this.isEnabled()) {
      const invitation = Array.from(this.fallbackInvitations.values()).find(
        (candidate) => candidate.invitationId === invitationId,
      );
      if (!invitation?.acceptedAt) return null;
      const membership = await this.findMembershipById(invitation.membershipId);
      if (!membership) return null;
      const principal = await this.findPrincipalById(membership.principalId);
      const roleBinding = (
        await this.findRoleBindingsByMembershipId(membership.membershipId)
      )[0];
      if (!principal || !roleBinding) return null;
      return {
        principal: this.upsertFallbackPrincipal({
          ...principal,
          status: "active",
          emailVerified: true,
          updatedAt: activatedAt,
        }),
        membership: this.upsertFallbackMembership({
          ...membership,
          status: "active",
          updatedAt: activatedAt,
        }),
        roleBinding,
        invitation,
      };
    }
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const invitationRow = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_invitations WHERE invitation_id = $1 FOR UPDATE`,
        [invitationId],
      );
      if (!invitationRow.rows[0]?.record) {
        await client.query("ROLLBACK");
        return null;
      }
      const invitation = this.parseRecord<CanonicalIdentityInvitationRecord>(
        invitationRow.rows[0].record,
        "iam.identity_invitations",
      );
      if (!invitation.acceptedAt) {
        await client.query("ROLLBACK");
        return null;
      }
      const membershipRow = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships WHERE membership_id = $1 FOR UPDATE`,
        [invitation.membershipId],
      );
      if (!membershipRow.rows[0]?.record) {
        await client.query("ROLLBACK");
        return null;
      }
      const membership = this.parseRecord<CanonicalIdentityMembershipRecord>(
        membershipRow.rows[0].record,
        "iam.identity_memberships",
      );
      const principalRow = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_principals WHERE principal_id = $1 FOR UPDATE`,
        [membership.principalId],
      );
      if (!principalRow.rows[0]?.record) {
        await client.query("ROLLBACK");
        return null;
      }
      const principal = this.parseRecord<CanonicalIdentityPrincipalRecord>(
        principalRow.rows[0].record,
        "iam.identity_principals",
      );
      const roleBindingRow = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_role_bindings WHERE membership_id = $1 LIMIT 1`,
        [membership.membershipId],
      );
      if (!roleBindingRow.rows[0]?.record) {
        await client.query("ROLLBACK");
        return null;
      }
      const activatedPrincipal = await this.upsertPrincipal(
        client,
        {
          ...principal,
          status: "active",
          emailVerified: true,
          updatedAt: activatedAt,
        },
        true,
      );
      const activatedMembership = await this.upsertMembership(
        client,
        {
          ...membership,
          status: "active",
          updatedAt: activatedAt,
        },
        true,
      );
      await client.query("COMMIT");
      return {
        principal: activatedPrincipal,
        membership: activatedMembership,
        roleBinding: this.parseRecord<CanonicalIdentityRoleBindingRecord>(
          roleBindingRow.rows[0].record,
          "iam.identity_role_bindings",
        ),
        invitation,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async findPrincipalsByEmail(
    email: string,
  ): Promise<CanonicalIdentityPrincipalRecord[]> {
    const normalized = email.trim().toLowerCase();
    if (!this.isEnabled()) {
      return Array.from(this.fallbackPrincipals.values())
        .filter((principal) => principal.email?.toLowerCase() === normalized)
        .map((principal) => ({ ...principal }));
    }

    const client = await this.databaseService!.connect();
    try {
      const result = await client.query<JsonRecordRow>(
        `
          SELECT record
          FROM iam.identity_principals
          WHERE email_normalized = $1
          ORDER BY updated_at DESC, created_at DESC
        `,
        [normalized],
      );
      return result.rows.map((row) =>
        this.parseRecord<CanonicalIdentityPrincipalRecord>(
          row.record,
          "iam.identity_principals",
        ),
      );
    } finally {
      client.release();
    }
  }

  /** Fleet human authority: one membership and one binding per verified entry/link.
   * The existing principal is created by the normal partner OIDC login, not by
   * this manager action. Audit and session revocation share the write transaction.
   */
  async manageFleetHumanRole(input: {
    entrySlug: string;
    fleetPartnerId: string;
    principalId: string;
    roleCode: string;
    enabled: boolean;
    validTo: string | null;
    managerPrincipalId: string;
    audit: (client: PoolClient) => Promise<void>;
  }): Promise<{
    membership: CanonicalIdentityMembershipRecord;
    binding: CanonicalIdentityRoleBindingRecord;
  }> {
    if (!this.isEnabled())
      throw new Error("Canonical Fleet human role storage is unavailable.");
    const client = await this.databaseService!.connect();
    const now = new Date().toISOString();
    const sourceRef = `fleet_member:${input.entrySlug}:${input.principalId}`;
    try {
      await client.query("BEGIN");
      const principalRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_principals WHERE principal_id = $1 FOR UPDATE`,
        [input.principalId],
      );
      const principal = principalRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityPrincipalRecord>(
            principalRows.rows[0].record,
            "iam.identity_principals",
          )
        : null;
      if (
        !principal ||
        principal.status !== "active" ||
        principal.principalType !== "human" ||
        principal.sourceRef !== `jwt_principal:partner:${input.principalId}`
      ) {
        throw new Error(
          "Target must have an existing active linked partner-human principal.",
        );
      }
      const rows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships WHERE source_ref = $1 FOR UPDATE`,
        [sourceRef],
      );
      const previous = rows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityMembershipRecord>(
            rows.rows[0].record,
            "iam.identity_memberships",
          )
        : null;
      if (!input.enabled && !previous)
        throw new Error("Fleet membership does not exist.");
      if (
        previous &&
        (previous.principalId !== input.principalId ||
          previous.realm !== "partner" ||
          previous.scopeRef !== `fleet:${input.entrySlug}` ||
          previous.partnerId !== input.fleetPartnerId)
      ) {
        throw new Error("Fleet membership binding mismatch.");
      }
      const membership = await this.upsertMembership(
        client,
        {
          membershipId:
            previous?.membershipId ??
            `membership_${randomUUID().replace(/-/g, "")}`,
          sourceRef,
          principalId: input.principalId,
          realm: "partner",
          scopeRef: `fleet:${input.entrySlug}`,
          tenantId: null,
          partnerId: input.fleetPartnerId,
          status: input.enabled ? "active" : "disabled",
          invitedByPrincipalId:
            previous?.invitedByPrincipalId ?? input.managerPrincipalId,
          invitationId: null,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
        },
        true,
      );
      const bindingSource = `fleet_role:${input.entrySlug}:${input.principalId}`;
      const bindingRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_role_bindings WHERE source_ref = $1 FOR UPDATE`,
        [bindingSource],
      );
      const priorBinding = bindingRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityRoleBindingRecord>(
            bindingRows.rows[0].record,
            "iam.identity_role_bindings",
          )
        : null;
      if (priorBinding && priorBinding.membershipId !== membership.membershipId)
        throw new Error("Fleet role binding mismatch.");
      const binding = await this.upsertRoleBinding(
        client,
        {
          roleBindingId:
            priorBinding?.roleBindingId ??
            `role_binding_${randomUUID().replace(/-/g, "")}`,
          sourceRef: bindingSource,
          membershipId: membership.membershipId,
          roleCode: input.roleCode,
          grantedByPrincipalId: input.managerPrincipalId,
          approvalId: null,
          validFrom: now,
          validTo: input.validTo,
          createdAt: priorBinding?.createdAt ?? now,
          updatedAt: now,
        },
        true,
        { allowValidFromMutation: true },
      );
      await this.revokePrincipalSessionsInTransaction(
        client,
        input.principalId,
        now,
        "fleet_human_role_changed",
        input.managerPrincipalId,
      );
      await input.audit(client);
      await client.query("COMMIT");
      return { membership, binding };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listFleetHumanRoles(
    entrySlug: string,
    fleetPartnerId: string,
  ): Promise<
    Array<{
      membership: CanonicalIdentityMembershipRecord;
      binding: CanonicalIdentityRoleBindingRecord;
    }>
  > {
    if (!this.isEnabled())
      throw new Error("Canonical Fleet human role storage is unavailable.");
    const result = await this.databaseService!.query<{
      membership_record: unknown;
      binding_record: unknown;
    }>(
      `SELECT m.record AS membership_record, b.record AS binding_record
         FROM iam.identity_memberships m
         JOIN iam.identity_role_bindings b ON b.membership_id = m.membership_id
        WHERE m.realm = 'partner' AND m.scope_ref = $1 AND m.partner_id = $3
          AND m.source_ref = 'fleet_member:' || $2 || ':' || m.principal_id
          AND b.source_ref = 'fleet_role:' || $2 || ':' || m.principal_id
        ORDER BY m.created_at`,
      [`fleet:${entrySlug}`, entrySlug, fleetPartnerId],
    );
    return result.rows.map((row) => ({
      membership: this.parseRecord<CanonicalIdentityMembershipRecord>(
        row.membership_record,
        "iam.identity_memberships",
      ),
      binding: this.parseRecord<CanonicalIdentityRoleBindingRecord>(
        row.binding_record,
        "iam.identity_role_bindings",
      ),
    }));
  }

  /**
   * Creates (or re-invites) the Fleet-invited principal, membership, role
   * binding and a pending invitation in one transaction (FLEET-ONB-003
   * SA/SD §2, mirroring `issueAgencyInvitation`). An already active member
   * is never silently re-invited (returns null; caller maps to 409).
   *
   * Unlike `issueAgencyInvitation`, the sourceRef formulas here are keyed by
   * `principalId` (`buildFleetMemberSourceRef`/`buildFleetRoleBindingSourceRef`),
   * which `manageFleetHumanRole`/`exchangePartnerCallbackSession` already
   * compare against as inline literals and which does not exist until a
   * principal does. The lock-and-reuse step therefore keys on the
   * `(issuer, subject)` unique constraint — the one value deterministic
   * from `entrySlug`+`email` alone — to find a pre-existing invited/revoked
   * principal before deriving the principalId-keyed rows.
   */
  async issueFleetStaffInvitation(
    input: IssueFleetStaffInvitationInput,
  ): Promise<{
    principal: CanonicalIdentityPrincipalRecord;
    membership: CanonicalIdentityMembershipRecord;
    roleBinding: CanonicalIdentityRoleBindingRecord;
    invitation: CanonicalIdentityInvitationRecord;
  } | null> {
    if (!this.isEnabled())
      throw new Error("Canonical Fleet invitation storage is unavailable.");
    const now = new Date().toISOString();
    const email = input.email.trim().toLowerCase();
    const scopeRef = buildFleetScopeRef(input.entrySlug);
    const subject = `${scopeRef}:email:${email}`;
    const invitationId = `invitation_${randomUUID().replace(/-/g, "")}`;
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      // A Google-bound (or manager-created) Fleet principal is no longer
      // identified by the invitation placeholder issuer. Discover the same
      // canonical member by bounded email first, then retain the original
      // principal -> membership -> binding lock order and active-member guard.
      const matches = await client.query<{ principal_id: string }>(
        `SELECT p.principal_id
           FROM iam.identity_principals p
           JOIN iam.identity_memberships m ON m.principal_id = p.principal_id
          WHERE m.realm = 'partner' AND m.scope_ref = $1 AND m.partner_id = $2
            AND p.email_normalized = $3 AND p.principal_type = 'human'
            AND p.source_ref = 'jwt_principal:partner:' || p.principal_id
            AND m.source_ref = 'fleet_member:' || $4::text || ':' || p.principal_id`,
        [scopeRef, input.fleetPartnerId, email, input.entrySlug],
      );
      if (matches.rows.length > 1) {
        await client.query("ROLLBACK");
        return null;
      }
      const discoveredPrincipalId = matches.rows[0]?.principal_id;
      const principalRows = discoveredPrincipalId
        ? await client.query<JsonRecordRow>(
            `SELECT record FROM iam.identity_principals WHERE principal_id = $1 FOR UPDATE`,
            [discoveredPrincipalId],
          )
        : await client.query<JsonRecordRow>(
            `SELECT record FROM iam.identity_principals WHERE issuer = $1 AND subject = $2 FOR UPDATE`,
            [FLEET_INVITATION_ISSUER, subject],
          );
      const existingPrincipal = principalRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityPrincipalRecord>(
            principalRows.rows[0].record,
            "iam.identity_principals",
          )
        : null;
      if (
        discoveredPrincipalId &&
        (!existingPrincipal ||
          existingPrincipal.principalId !== discoveredPrincipalId ||
          existingPrincipal.principalType !== "human" ||
          existingPrincipal.email?.toLowerCase() !== email ||
          existingPrincipal.sourceRef !==
            buildFleetPartnerPrincipalSourceRef(discoveredPrincipalId))
      ) {
        await client.query("ROLLBACK");
        return null;
      }
      const principalId =
        existingPrincipal?.principalId ??
        `principal_${randomUUID().replace(/-/g, "")}`;
      const membershipSourceRef = buildFleetMemberSourceRef(
        input.entrySlug,
        principalId,
      );
      const membershipRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships WHERE source_ref = $1 FOR UPDATE`,
        [membershipSourceRef],
      );
      const existingMembership = membershipRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityMembershipRecord>(
            membershipRows.rows[0].record,
            "iam.identity_memberships",
          )
        : null;
      if (existingMembership?.status === "active") {
        await client.query("ROLLBACK");
        return null;
      }
      const bindingSourceRef = buildFleetRoleBindingSourceRef(
        input.entrySlug,
        principalId,
      );
      const bindingRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_role_bindings WHERE source_ref = $1 FOR UPDATE`,
        [bindingSourceRef],
      );
      const existingBinding = bindingRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityRoleBindingRecord>(
            bindingRows.rows[0].record,
            "iam.identity_role_bindings",
          )
        : null;
      const issuerPrincipalId = await this.principalExists(
        client,
        input.issuerPrincipalId,
      );
      // A re-invited principal (e.g. previously deactivated) is reset to the
      // unbound invitation placeholder: the new proof must be accepted
      // again, with a freshly verified (issuer, sub), before any session is
      // issued.
      const principal: CanonicalIdentityPrincipalRecord = existingPrincipal
        ? {
            ...existingPrincipal,
            issuer: FLEET_INVITATION_ISSUER,
            subject,
            email,
            emailVerified: false,
            status: "invited",
            updatedAt: now,
          }
        : {
            principalId,
            sourceRef: buildFleetPartnerPrincipalSourceRef(principalId),
            issuer: FLEET_INVITATION_ISSUER,
            subject,
            principalType: "human",
            email,
            emailVerified: false,
            displayName: null,
            status: "invited",
            createdAt: now,
            updatedAt: now,
          };
      const membership: CanonicalIdentityMembershipRecord = {
        membershipId:
          existingMembership?.membershipId ??
          `membership_${randomUUID().replace(/-/g, "")}`,
        sourceRef: membershipSourceRef,
        principalId,
        realm: "partner",
        scopeRef,
        tenantId: null,
        partnerId: input.fleetPartnerId,
        status: "invited",
        invitedByPrincipalId: issuerPrincipalId,
        invitationId: null,
        createdAt: existingMembership?.createdAt ?? now,
        updatedAt: now,
      };
      const roleBinding: CanonicalIdentityRoleBindingRecord = {
        roleBindingId:
          existingBinding?.roleBindingId ??
          `role_binding_${randomUUID().replace(/-/g, "")}`,
        sourceRef: bindingSourceRef,
        membershipId: membership.membershipId,
        roleCode: input.roleCode,
        grantedByPrincipalId: issuerPrincipalId,
        approvalId: null,
        validFrom: now,
        validTo: input.validTo,
        createdAt: existingBinding?.createdAt ?? now,
        updatedAt: now,
      };
      const invitation: CanonicalIdentityInvitationRecord = {
        invitationId,
        sourceRef: `fleet_invitation:${invitationId}`,
        membershipId: membership.membershipId,
        issuerPrincipalId,
        realm: "partner",
        scopeRef,
        tenantId: null,
        partnerId: input.fleetPartnerId,
        email,
        roleCode: input.roleCode,
        tokenHash: input.tokenHash,
        deliveryStatus: "pending_delivery",
        deliveryId: null,
        expiresAt: input.expiresAt,
        acceptedAt: null,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      if (existingMembership) {
        await client.query(
          `UPDATE iam.identity_invitations
              SET revoked_at = $2::timestamptz,
                  updated_at = $2::timestamptz,
                  record = jsonb_set(jsonb_set(record, '{revokedAt}', to_jsonb($2::text)), '{updatedAt}', to_jsonb($2::text))
            WHERE membership_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
          [existingMembership.membershipId, now],
        );
      }
      const persistedPrincipal = await this.upsertPrincipal(
        client,
        principal,
        true,
      );
      await this.upsertMembership(
        client,
        { ...membership, principalId: persistedPrincipal.principalId },
        true,
      );
      const persistedBinding = await this.upsertRoleBinding(
        client,
        roleBinding,
        true,
        { allowValidFromMutation: true },
      );
      const persistedInvitation = await this.upsertInvitation(
        client,
        invitation,
      );
      const persistedMembership = await this.upsertMembership(
        client,
        {
          ...membership,
          principalId: persistedPrincipal.principalId,
          invitationId: persistedInvitation.invitationId,
        },
        true,
      );
      await client.query("COMMIT");
      return {
        principal: persistedPrincipal,
        membership: persistedMembership,
        roleBinding: persistedBinding,
        invitation: persistedInvitation,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** Revokes a not-yet-accepted Fleet staff invitation of the given entry. */
  async revokeFleetStaffInvitation(
    entrySlug: string,
    fleetPartnerId: string,
    invitationId: string,
  ): Promise<CanonicalIdentityInvitationRecord | null> {
    if (!this.isEnabled())
      throw new Error("Canonical Fleet invitation storage is unavailable.");
    const now = new Date().toISOString();
    const scopeRef = buildFleetScopeRef(entrySlug);
    const result = await this.databaseService!.query<JsonRecordRow>(
      `UPDATE iam.identity_invitations
          SET revoked_at = $4::timestamptz,
              updated_at = $4::timestamptz,
              record = jsonb_set(jsonb_set(record, '{revokedAt}', to_jsonb($4::text)), '{updatedAt}', to_jsonb($4::text))
        WHERE invitation_id = $1 AND realm = 'partner' AND scope_ref = $2 AND partner_id = $3
          AND accepted_at IS NULL AND revoked_at IS NULL
        RETURNING record`,
      [invitationId, scopeRef, fleetPartnerId, now],
    );
    return result.rows[0]?.record
      ? this.parseRecord<CanonicalIdentityInvitationRecord>(
          result.rows[0].record,
          "iam.identity_invitations",
        )
      : null;
  }

  /**
   * Disables a Fleet staff membership, revokes its pending invitations and
   * every active session of the principal in the same transaction (mirrors
   * `deactivateAgencyMembership`; reuses `revokePrincipalSessionsInTransaction`
   * per SA/SD §8).
   */
  async deactivateFleetStaffMembership(
    entrySlug: string,
    fleetPartnerId: string,
    membershipId: string,
    revokedByPrincipalId: string | null,
  ): Promise<CanonicalIdentityMembershipRecord | null> {
    if (!this.isEnabled())
      throw new Error("Canonical Fleet invitation storage is unavailable.");
    const now = new Date().toISOString();
    const scopeRef = buildFleetScopeRef(entrySlug);
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const rows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships
          WHERE membership_id = $1 AND realm = 'partner' AND scope_ref = $2 AND partner_id = $3
          FOR UPDATE`,
        [membershipId, scopeRef, fleetPartnerId],
      );
      const membership = rows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityMembershipRecord>(
            rows.rows[0].record,
            "iam.identity_memberships",
          )
        : null;
      if (!membership) {
        await client.query("ROLLBACK");
        return null;
      }
      const disabled = await this.upsertMembership(
        client,
        { ...membership, status: "disabled", updatedAt: now },
        true,
      );
      await client.query(
        `UPDATE iam.identity_invitations
            SET revoked_at = $2::timestamptz,
                updated_at = $2::timestamptz,
                record = jsonb_set(jsonb_set(record, '{revokedAt}', to_jsonb($2::text)), '{updatedAt}', to_jsonb($2::text))
          WHERE membership_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
        [membershipId, now],
      );
      await this.revokePrincipalSessionsInTransaction(
        client,
        membership.principalId,
        now,
        "fleet_staff_membership_deactivated",
        revokedByPrincipalId,
      );
      await client.query("COMMIT");
      return disabled;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** Lists Fleet staff invitations for the given entry (newest first). */
  async listFleetStaffInvitations(
    entrySlug: string,
    fleetPartnerId: string,
  ): Promise<CanonicalIdentityInvitationRecord[]> {
    if (!this.isEnabled())
      throw new Error("Canonical Fleet invitation storage is unavailable.");
    const scopeRef = buildFleetScopeRef(entrySlug);
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM iam.identity_invitations
        WHERE realm = 'partner' AND scope_ref = $1 AND partner_id = $2
        ORDER BY created_at DESC`,
      [scopeRef, fleetPartnerId],
    );
    return result.rows.map((row) =>
      this.parseRecord<CanonicalIdentityInvitationRecord>(
        row.record,
        "iam.identity_invitations",
      ),
    );
  }

  /** Only an acknowledged mail send is ever recorded as delivered (SA/SD §7). */
  async setFleetStaffInvitationDeliveryStatus(
    invitationId: string,
    deliveryStatus: "delivered" | "delivery_failed",
  ): Promise<CanonicalIdentityInvitationRecord | null> {
    if (!this.isEnabled())
      throw new Error("Canonical Fleet invitation storage is unavailable.");
    const now = new Date().toISOString();
    const result = await this.databaseService!.query<JsonRecordRow>(
      `UPDATE iam.identity_invitations
          SET delivery_status = $2::text,
              updated_at = $3::timestamptz,
              record = jsonb_set(jsonb_set(record, '{deliveryStatus}', to_jsonb($2::text)), '{updatedAt}', to_jsonb($3::text))
        WHERE invitation_id = $1 AND realm = 'partner'
        RETURNING record`,
      [invitationId, deliveryStatus, now],
    );
    return result.rows[0]?.record
      ? this.parseRecord<CanonicalIdentityInvitationRecord>(
          result.rows[0].record,
          "iam.identity_invitations",
        )
      : null;
  }

  async ensurePrincipalRecord(
    principal: CanonicalIdentityPrincipalRecord,
  ): Promise<CanonicalIdentityPrincipalRecord> {
    if (!this.isEnabled()) {
      return this.upsertFallbackPrincipal(principal);
    }

    const client = await this.databaseService!.connect();
    try {
      return await this.upsertPrincipal(client, principal, false);
    } finally {
      client.release();
    }
  }

  async ensureMembershipRecord(
    membership: CanonicalIdentityMembershipRecord,
  ): Promise<CanonicalIdentityMembershipRecord> {
    if (!this.isEnabled()) {
      return this.upsertFallbackMembership(membership);
    }

    const client = await this.databaseService!.connect();
    try {
      return await this.upsertMembership(client, membership, false);
    } finally {
      client.release();
    }
  }

  async ensureRoleBindingRecord(
    roleBinding: CanonicalIdentityRoleBindingRecord,
    options: RoleBindingMutationOptions = {},
  ): Promise<CanonicalIdentityRoleBindingRecord> {
    if (!this.isEnabled()) {
      return this.upsertFallbackRoleBinding(roleBinding, options);
    }

    const client = await this.databaseService!.connect();
    try {
      return await this.upsertRoleBinding(client, roleBinding, false, options);
    } finally {
      client.release();
    }
  }

  // Tenant and Fleet logins each have their own scoped lookup. Callers
  // without a scope must never pick one of two Google principals by row order.
  async findPrincipalBySubject(
    issuer: string,
    subject: string,
  ): Promise<CanonicalIdentityPrincipalRecord | null> {
    if (!this.isEnabled()) {
      const matches = [...this.fallbackPrincipals.values()].filter(
        (principal) =>
          principal.issuer === issuer && principal.subject === subject,
      );
      return matches.length === 1 ? { ...matches[0]! } : null;
    }

    const client = await this.databaseService!.connect();
    try {
      const result = await client.query<JsonRecordRow>(
        `
          SELECT record FROM iam.identity_principals
          WHERE issuer = $1 AND subject = $2
          LIMIT 2
        `,
        [issuer, subject],
      );
      if (result.rows.length !== 1 || !result.rows[0]?.record) {
        return null;
      }
      return this.parseRecord<CanonicalIdentityPrincipalRecord>(
        result.rows[0].record,
        "iam.identity_principals",
      );
    } finally {
      client.release();
    }
  }

  async findPrincipalById(
    principalId: string,
  ): Promise<CanonicalIdentityPrincipalRecord | null> {
    if (!this.isEnabled()) {
      for (const principal of this.fallbackPrincipals.values()) {
        if (
          principal.principalId === principalId ||
          principal.sourceRef === principalId
        ) {
          return { ...principal };
        }
      }
      return null;
    }

    const client = await this.databaseService!.connect();
    try {
      const result = await client.query<JsonRecordRow>(
        `
          SELECT record FROM iam.identity_principals
          WHERE principal_id = $1
          LIMIT 1
        `,
        [principalId],
      );
      if (!result.rows[0]?.record) {
        return null;
      }
      return this.parseRecord<CanonicalIdentityPrincipalRecord>(
        result.rows[0].record,
        "iam.identity_principals",
      );
    } finally {
      client.release();
    }
  }

  async findPrincipalByEmail(
    email: string,
  ): Promise<CanonicalIdentityPrincipalRecord | null> {
    const [principal] = await this.findPrincipalsByEmail(email);
    return principal ?? null;
  }

  /** Never returns password_hash to a caller outside this repository's own
   * verify/rehash flows in spirit; current callers are tests and the future
   * password-login task, none of which may log or echo the hash back. */
  async findPasswordCredentialByPrincipalId(
    principalId: string,
  ): Promise<StoredPasswordCredential | null> {
    if (!this.isEnabled()) {
      const credential = this.fallbackPasswordCredentials.get(principalId);
      return credential ? { ...credential } : null;
    }
    const result = await this.databaseService!.query<{
      principal_id: string;
      password_hash: string;
      password_algo: string;
      pepper_version: string;
      failed_attempts: number;
      locked_until: string | null;
      must_change_at: string | null;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT principal_id, password_hash, password_algo, pepper_version,
              failed_attempts, locked_until, must_change_at, created_at, updated_at
         FROM iam.identity_password_credentials
        WHERE principal_id = $1`,
      [principalId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      principalId: row.principal_id,
      passwordHash: row.password_hash,
      passwordAlgo: row.password_algo,
      pepperVersion: row.pepper_version,
      failedAttempts: row.failed_attempts,
      lockedUntil: row.locked_until,
      mustChangeAt: row.must_change_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** Writes a new password hash for an existing principal outside the
   * invitation-accept flow (PWD-LOGIN-006 "forgot password" confirm). Clears
   * any lockout, since proving control of the reset token is itself a form
   * of re-authentication. */
  async setPasswordCredentialForPrincipal(
    principalId: string,
    credential: PasswordInvitationCredential,
  ): Promise<void> {
    const now = new Date().toISOString();
    if (!this.isEnabled()) {
      const existing = this.fallbackPasswordCredentials.get(principalId);
      this.fallbackPasswordCredentials.set(principalId, {
        principalId,
        passwordHash: credential.passwordHash,
        passwordAlgo: credential.passwordAlgo,
        pepperVersion: credential.pepperVersion,
        failedAttempts: 0,
        lockedUntil: null,
        mustChangeAt: null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      return;
    }

    await this.databaseService!.query(
      `INSERT INTO iam.identity_password_credentials (
         principal_id, password_hash, password_algo, pepper_version,
         failed_attempts, locked_until, must_change_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, 0, NULL, NULL, $5, $5)
       ON CONFLICT (principal_id) DO UPDATE SET
         password_hash = EXCLUDED.password_hash,
         password_algo = EXCLUDED.password_algo,
         pepper_version = EXCLUDED.pepper_version,
         failed_attempts = 0,
         locked_until = NULL,
         must_change_at = NULL,
         updated_at = EXCLUDED.updated_at`,
      [
        principalId,
        credential.passwordHash,
        credential.passwordAlgo,
        credential.pepperVersion,
        now,
      ],
    );
  }

  /** Read-only view of the lockout columns `verifyPasswordAndLockout` checks
   * before comparing a submitted password (PWD-LOGIN-005 SA/SD §4). Shares
   * the same fallback store as `findPasswordCredentialByPrincipalId` rather
   * than a second in-memory map, so there is exactly one place lockout state
   * can drift out of sync with the credential it locks. */
  async getPasswordLoginLockoutState(
    principalId: string,
  ): Promise<PasswordLoginLockoutState> {
    if (!this.isEnabled()) {
      const credential = this.fallbackPasswordCredentials.get(principalId);
      return credential
        ? {
            failedAttempts: credential.failedAttempts,
            lockedUntil: credential.lockedUntil,
          }
        : { failedAttempts: 0, lockedUntil: null };
    }
    const result = await this.databaseService!.query<{
      failed_attempts: number;
      locked_until: string | null;
    }>(
      `SELECT failed_attempts, locked_until
         FROM iam.identity_password_credentials
        WHERE principal_id = $1`,
      [principalId],
    );
    const row = result.rows[0];
    return row
      ? { failedAttempts: row.failed_attempts, lockedUntil: row.locked_until }
      : { failedAttempts: 0, lockedUntil: null };
  }

  /** Atomic per-row increment; the threshold check reads the post-increment
   * count so concurrent failures from the same account can never under-lock. */
  async recordPasswordLoginFailure(
    principalId: string,
    now: Date = new Date(),
  ): Promise<PasswordLoginLockoutState> {
    if (!this.isEnabled()) {
      const existing = this.fallbackPasswordCredentials.get(principalId);
      if (!existing) return { failedAttempts: 0, lockedUntil: null };
      const failedAttempts = existing.failedAttempts + 1;
      const threshold = PASSWORD_LOGIN_LOCKOUT_THRESHOLDS.find(
        (candidate) => failedAttempts >= candidate.attempts,
      );
      const lockedUntil = threshold
        ? new Date(now.getTime() + threshold.lockMs).toISOString()
        : existing.lockedUntil;
      this.fallbackPasswordCredentials.set(principalId, {
        ...existing,
        failedAttempts,
        lockedUntil,
        updatedAt: now.toISOString(),
      });
      return { failedAttempts, lockedUntil };
    }

    const result = await this.databaseService!.query<{
      failed_attempts: number;
      locked_until: string | null;
    }>(
      `UPDATE iam.identity_password_credentials
          SET failed_attempts = failed_attempts + 1,
              locked_until = CASE
                WHEN failed_attempts + 1 >= 15 THEN $2::timestamptz + interval '24 hours'
                WHEN failed_attempts + 1 >= 10 THEN $2::timestamptz + interval '30 minutes'
                WHEN failed_attempts + 1 >= 5 THEN $2::timestamptz + interval '5 minutes'
                ELSE locked_until
              END,
              updated_at = $2::timestamptz
        WHERE principal_id = $1
        RETURNING failed_attempts, locked_until`,
      [principalId, now.toISOString()],
    );
    const row = result.rows[0];
    return row
      ? { failedAttempts: row.failed_attempts, lockedUntil: row.locked_until }
      : { failedAttempts: 0, lockedUntil: null };
  }

  async recordPasswordLoginSuccess(
    principalId: string,
    now: Date = new Date(),
  ): Promise<void> {
    if (!this.isEnabled()) {
      const existing = this.fallbackPasswordCredentials.get(principalId);
      if (existing) {
        this.fallbackPasswordCredentials.set(principalId, {
          ...existing,
          failedAttempts: 0,
          lockedUntil: null,
          updatedAt: now.toISOString(),
        });
      }
      return;
    }
    await this.databaseService!.query(
      `UPDATE iam.identity_password_credentials
          SET failed_attempts = 0, locked_until = NULL, updated_at = $2::timestamptz
        WHERE principal_id = $1`,
      [principalId, now.toISOString()],
    );
  }

  /** Opportunistic rehash (SA/SD §2): writes a freshly computed hash/pepper
   * version for a credential that `PasswordHashingService.verify` already
   * flagged `needsRehash`. Never touches the lockout columns above. */
  async updatePasswordCredentialHash(
    principalId: string,
    credential: RehashedPasswordCredential,
    now: Date = new Date(),
  ): Promise<void> {
    if (!this.isEnabled()) {
      const existing = this.fallbackPasswordCredentials.get(principalId);
      if (existing) {
        this.fallbackPasswordCredentials.set(principalId, {
          ...existing,
          passwordHash: credential.hash,
          passwordAlgo: credential.algo,
          pepperVersion: credential.pepperVersion,
          updatedAt: now.toISOString(),
        });
      }
      return;
    }
    await this.databaseService!.query(
      `UPDATE iam.identity_password_credentials
          SET password_hash = $2, password_algo = $3, pepper_version = $4, updated_at = $5::timestamptz
        WHERE principal_id = $1`,
      [
        principalId,
        credential.hash,
        credential.algo,
        credential.pepperVersion,
        now.toISOString(),
      ],
    );
  }

  /** Issues a 128-bit, sha256-hash-only, single-use, 15-minute reset token
   * (SA/SD §6) and supersedes any still-valid token this principal already
   * holds, mirroring the invitation resend's "old token dies" semantics. */
  async createPasswordResetToken(
    principalId: string,
  ): Promise<{ rawToken: string; expiresAt: string }> {
    const now = new Date().toISOString();
    const rawToken = `pwr_${randomBytes(16).toString("base64url")}`;
    const tokenHash = hashIdentitySecret(rawToken);
    const expiresAt = new Date(
      Date.now() + PASSWORD_RESET_TOKEN_TTL_MS,
    ).toISOString();

    if (!this.isEnabled()) {
      for (const [hash, entry] of this.fallbackPasswordResetTokens) {
        if (entry.principalId === principalId && !entry.consumedAt) {
          this.fallbackPasswordResetTokens.set(hash, {
            ...entry,
            consumedAt: now,
          });
        }
      }
      this.fallbackPasswordResetTokens.set(tokenHash, {
        tokenHash,
        principalId,
        expiresAt,
        consumedAt: null,
        createdAt: now,
      });
      return { rawToken, expiresAt };
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE iam.identity_password_reset_tokens
            SET consumed_at = $2::timestamptz
          WHERE principal_id = $1 AND consumed_at IS NULL`,
        [principalId, now],
      );
      await client.query(
        `INSERT INTO iam.identity_password_reset_tokens (
           token_hash, principal_id, expires_at, consumed_at, created_at
         ) VALUES ($1, $2, $3::timestamptz, NULL, $4::timestamptz)`,
        [tokenHash, principalId, expiresAt, now],
      );
      await client.query("COMMIT");
      return { rawToken, expiresAt };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** Atomically consumes a valid, unexpired reset token. Never reveals
   * whether a token merely doesn't exist vs. is expired/already consumed --
   * all three return null, matching the existing invitation-token pattern. */
  async consumePasswordResetToken(
    rawToken: string,
  ): Promise<{ principalId: string } | null> {
    const tokenHash = hashIdentitySecret(rawToken);
    const now = new Date().toISOString();

    if (!this.isEnabled()) {
      const entry = this.fallbackPasswordResetTokens.get(tokenHash);
      if (
        !entry ||
        entry.consumedAt ||
        Date.parse(entry.expiresAt) <= Date.parse(now)
      ) {
        return null;
      }
      this.fallbackPasswordResetTokens.set(tokenHash, {
        ...entry,
        consumedAt: now,
      });
      return { principalId: entry.principalId };
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const rows = await client.query<{ principal_id: string }>(
        `SELECT principal_id FROM iam.identity_password_reset_tokens
          WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > $2::timestamptz
          FOR UPDATE`,
        [tokenHash, now],
      );
      const principalId = rows.rows[0]?.principal_id;
      if (!principalId) {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query(
        `UPDATE iam.identity_password_reset_tokens
            SET consumed_at = $2::timestamptz
          WHERE token_hash = $1`,
        [tokenHash, now],
      );
      await client.query("COMMIT");
      return { principalId };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** Scopes an email lookup to the one realm a password-reset/login request
   * names, so a tenant principal and an agency principal that happen to share
   * an email can never be confused for one another (SA/SD §1, §6). */
  async findActivePrincipalAndMembershipForRealmByEmail(
    email: string,
    realm: PasswordResetRealm,
  ): Promise<{
    principal: CanonicalIdentityPrincipalRecord;
    membership: CanonicalIdentityMembershipRecord;
  } | null> {
    const principals = await this.findPrincipalsByEmail(email);
    for (const principal of principals) {
      if (principal.status !== "active") continue;
      const memberships = await this.findMembershipsByPrincipalId(
        principal.principalId,
      );
      const membership = memberships.find(
        (candidate) =>
          candidate.realm === realm && candidate.status === "active",
      );
      if (membership) return { principal, membership };
    }
    return null;
  }

  async findMembershipsByPrincipalId(
    principalId: string,
  ): Promise<CanonicalIdentityMembershipRecord[]> {
    if (!this.isEnabled()) {
      const results: CanonicalIdentityMembershipRecord[] = [];
      for (const membership of this.fallbackMemberships.values()) {
        if (membership.principalId === principalId) {
          results.push({ ...membership });
        }
      }
      return results;
    }

    const client = await this.databaseService!.connect();
    try {
      const result = await client.query<JsonRecordRow>(
        `
          SELECT record FROM iam.identity_memberships
          WHERE principal_id = $1
        `,
        [principalId],
      );
      return result.rows.map((row) =>
        this.parseRecord<CanonicalIdentityMembershipRecord>(
          row.record,
          "iam.identity_memberships",
        ),
      );
    } finally {
      client.release();
    }
  }

  async findMembershipById(
    membershipId: string,
    client?: PoolClient,
  ): Promise<CanonicalIdentityMembershipRecord | null> {
    if (!this.isEnabled()) {
      const membership = this.fallbackMemberships.get(membershipId);
      return membership ? { ...membership } : null;
    }

    const runner = client ?? (await this.databaseService!.connect());
    try {
      const result = await runner.query<JsonRecordRow>(
        `
          SELECT record FROM iam.identity_memberships
          WHERE membership_id = $1
          LIMIT 1
        `,
        [membershipId],
      );
      if (!result.rows[0]?.record) {
        return null;
      }
      return this.parseRecord<CanonicalIdentityMembershipRecord>(
        result.rows[0].record,
        "iam.identity_memberships",
      );
    } finally {
      if (!client) runner.release();
    }
  }

  async listMembershipsByScope(
    scopeRef: string,
    realms?: readonly string[],
  ): Promise<CanonicalIdentityMembershipRecord[]> {
    if (!this.isEnabled()) {
      return Array.from(this.fallbackMemberships.values())
        .filter(
          (membership) =>
            membership.scopeRef === scopeRef &&
            (realms === undefined || realms.includes(membership.realm)),
        )
        .map((membership) => ({ ...membership }));
    }

    const client = await this.databaseService!.connect();
    try {
      const result =
        realms && realms.length > 0
          ? await client.query<JsonRecordRow>(
              `
                SELECT record
                FROM iam.identity_memberships
                WHERE scope_ref = $1
                  AND realm = ANY($2::text[])
                ORDER BY updated_at DESC, created_at DESC
              `,
              [scopeRef, realms],
            )
          : await client.query<JsonRecordRow>(
              `
                SELECT record
                FROM iam.identity_memberships
                WHERE scope_ref = $1
                ORDER BY updated_at DESC, created_at DESC
              `,
              [scopeRef],
            );

      return result.rows.map((row) =>
        this.parseRecord<CanonicalIdentityMembershipRecord>(
          row.record,
          "iam.identity_memberships",
        ),
      );
    } finally {
      client.release();
    }
  }

  async findRoleBindingsByMembershipId(
    membershipId: string,
    client?: PoolClient,
  ): Promise<CanonicalIdentityRoleBindingRecord[]> {
    let directBindings: CanonicalIdentityRoleBindingRecord[] = [];
    if (!this.isEnabled()) {
      for (const binding of this.fallbackRoleBindings.values()) {
        if (binding.membershipId === membershipId) {
          directBindings.push({ ...binding });
        }
      }
    } else {
      const dbClient = client ?? (await this.databaseService!.connect());
      try {
        const result = await dbClient.query<JsonRecordRow>(
          `
            SELECT record FROM iam.identity_role_bindings
            WHERE membership_id = $1
          `,
          [membershipId],
        );
        directBindings = result.rows.map((row) =>
          this.parseRecord<CanonicalIdentityRoleBindingRecord>(
            row.record,
            "iam.identity_role_bindings",
          ),
        );
      } finally {
        if (!client) {
          dbClient.release();
        }
      }
    }

    const activeGrants = await this.findActivePrivilegedGrantsForMembership(
      membershipId,
      Date.now(),
      client,
    );

    const projectedBindings: CanonicalIdentityRoleBindingRecord[] =
      activeGrants.map((grant) => ({
        roleBindingId: `grant_binding_${grant.grantId}`,
        sourceRef: grant.requestId
          ? `privileged_request:${grant.requestId}`
          : `privileged_grant:${grant.grantId}`,
        membershipId: grant.targetMembershipId || membershipId,
        roleCode: grant.roleCode,
        grantedByPrincipalId: grant.grantedByPrincipalId,
        approvalId: grant.approvalId,
        validFrom: grant.validFrom,
        validTo: grant.validTo ?? null,
        createdAt: grant.createdAt,
        updatedAt: grant.updatedAt,
      }));

    const existingRoles = new Set(directBindings.map((b) => b.roleCode));
    const merged = [...directBindings];
    for (const pb of projectedBindings) {
      if (!existingRoles.has(pb.roleCode)) {
        merged.push(pb);
        existingRoles.add(pb.roleCode);
      }
    }

    return merged;
  }

  async findActivePrivilegedGrantsForMembership(
    membershipId: string,
    currentTimeMs = Date.now(),
    client?: PoolClient,
  ): Promise<PrivilegedRoleGrantRecord[]> {
    let membership: CanonicalIdentityMembershipRecord | undefined;
    if (!this.isEnabled()) {
      membership = this.fallbackMemberships.get(membershipId);
    } else {
      const dbClient = client ?? (await this.databaseService!.connect());
      try {
        const result = await dbClient.query<JsonRecordRow>(
          `SELECT record FROM iam.identity_memberships WHERE membership_id = $1`,
          [membershipId],
        );
        if (result.rows[0]?.record) {
          membership = this.parseRecord<CanonicalIdentityMembershipRecord>(
            result.rows[0].record,
            "iam.identity_memberships",
          );
        }
      } finally {
        if (!client) {
          dbClient.release();
        }
      }
    }

    let allGrants: PrivilegedRoleGrantRecord[] = [];
    if (!this.isEnabled()) {
      allGrants = Array.from(this.fallbackPrivilegedRoleGrants.values());
    } else {
      allGrants = await this.listPrivilegedRoleGrants(
        membership?.tenantId ?? null,
        client,
      );
    }

    return allGrants.filter((grant) => {
      if (grant.status !== "active") return false;

      const validFromMs = new Date(grant.validFrom).getTime();
      if (isNaN(validFromMs) || validFromMs > currentTimeMs) return false;

      if (grant.validTo) {
        const validToMs = new Date(grant.validTo).getTime();
        if (isNaN(validToMs) || validToMs <= currentTimeMs) return false;
      }

      // An explicit targetMembershipId scopes the grant to that membership
      // only; it must never also leak into a different membership of the
      // same principal via the targetUserId fallback below.
      const matchesTarget = grant.targetMembershipId
        ? grant.targetMembershipId === membershipId
        : Boolean(membership && grant.targetUserId === membership.principalId);

      if (!matchesTarget) return false;

      if (
        grant.tenantId &&
        membership?.tenantId &&
        grant.tenantId !== membership.tenantId
      ) {
        return false;
      }

      return true;
    });
  }

  // Role changes decided by an access review (AccessReviewService). `client` is
  // the review's open transaction; only without a database is it left out, and
  // then the in-memory records change.

  /**
   * The reviewed account, locked until the caller's transaction ends. Locks in
   * the order the other identity writers use: principal, membership, roles.
   */
  async lockAccountForRoleChange(
    membershipId: string,
    client?: PoolClient,
  ): Promise<{
    principal: CanonicalIdentityPrincipalRecord;
    membership: CanonicalIdentityMembershipRecord;
    roleBindings: CanonicalIdentityRoleBindingRecord[];
  } | null> {
    if (!client) {
      if (this.isEnabled())
        throw new Error("A role change needs the caller's transaction.");
      const membership = this.fallbackMemberships.get(membershipId);
      const principal = membership
        ? this.fallbackPrincipals.get(membership.principalId)
        : undefined;
      if (!membership || !principal) return null;
      return {
        principal: { ...principal },
        membership: { ...membership },
        roleBindings: [...this.fallbackRoleBindings.values()]
          .filter((binding) => binding.membershipId === membershipId)
          .map((binding) => ({ ...binding })),
      };
    }

    const read = async <T>(text: string, value: string, source: string) =>
      (await client.query<JsonRecordRow>(text, [value])).rows.map((row) =>
        this.parseRecord<T>(row.record, source),
      );
    const [principal] = await read<CanonicalIdentityPrincipalRecord>(
      `SELECT record FROM iam.identity_principals
        WHERE principal_id = (
          SELECT principal_id FROM iam.identity_memberships WHERE membership_id = $1
        )
        FOR UPDATE`,
      membershipId,
      "iam.identity_principals",
    );
    const [membership] = await read<CanonicalIdentityMembershipRecord>(
      "SELECT record FROM iam.identity_memberships WHERE membership_id = $1 FOR UPDATE",
      membershipId,
      "iam.identity_memberships",
    );
    if (!principal || !membership) return null;
    return {
      principal,
      membership,
      roleBindings: await read<CanonicalIdentityRoleBindingRecord>(
        `SELECT record FROM iam.identity_role_bindings
          WHERE membership_id = $1 ORDER BY role_binding_id FOR UPDATE`,
        membershipId,
        "iam.identity_role_bindings",
      ),
    };
  }

  /**
   * Ends a role but keeps its row. `updatedAt` always moves forward: every
   * mirror and "ensure" write is ignored when its timestamp is older, which is
   * what stops them from opening the role again. Pass `notBefore` when another
   * table's row is the source those writes copy their timestamp from.
   */
  async endRoleBinding(
    binding: CanonicalIdentityRoleBindingRecord,
    change: { endedAt: string; notBefore?: string; sourceRef?: string },
    client?: PoolClient,
  ): Promise<CanonicalIdentityRoleBindingRecord> {
    const ended: CanonicalIdentityRoleBindingRecord = {
      ...binding,
      sourceRef: change.sourceRef ?? binding.sourceRef,
      validTo: change.endedAt,
      updatedAt: this.laterThan(
        change.endedAt,
        binding.updatedAt,
        change.notBefore,
      ),
    };
    if (!client) {
      if (binding.sourceRef && ended.sourceRef !== binding.sourceRef)
        this.fallbackRoleBindingSourceRefs.delete(binding.sourceRef);
      if (ended.sourceRef)
        this.fallbackRoleBindingSourceRefs.set(
          ended.sourceRef,
          ended.roleBindingId,
        );
      this.fallbackRoleBindings.set(ended.roleBindingId, { ...ended });
      return ended;
    }
    await client.query(
      `UPDATE iam.identity_role_bindings
          SET source_ref = $2, valid_to = $3, updated_at = $4, record = $5::jsonb
        WHERE role_binding_id = $1`,
      [
        ended.roleBindingId,
        ended.sourceRef,
        ended.validTo,
        ended.updatedAt,
        JSON.stringify(ended),
      ],
    );
    return ended;
  }

  /**
   * Replaces a role with a lower one: the old row ends and the new row takes
   * over its sourceRef, because the fleet login, the tenant mirror and the
   * built-in accounts all look the role up by that reference. A time limit on
   * the old role still applies to the new one.
   */
  async replaceRoleBinding(
    binding: CanonicalIdentityRoleBindingRecord,
    change: {
      roleCode: string;
      grantedByPrincipalId: string | null;
      supersededSourceRef: string;
      changedAt: string;
      notBefore?: string;
    },
    client?: PoolClient,
  ): Promise<{
    ended: CanonicalIdentityRoleBindingRecord;
    created: CanonicalIdentityRoleBindingRecord;
  }> {
    const ended = await this.endRoleBinding(
      binding,
      {
        endedAt: change.changedAt,
        sourceRef: change.supersededSourceRef,
        ...(change.notBefore ? { notBefore: change.notBefore } : {}),
      },
      client,
    );
    const draft: CanonicalIdentityRoleBindingRecord = {
      roleBindingId: `role_binding_${randomUUID()}`,
      sourceRef: binding.sourceRef,
      membershipId: binding.membershipId,
      roleCode: change.roleCode,
      grantedByPrincipalId: change.grantedByPrincipalId,
      approvalId: null,
      validFrom: change.changedAt,
      validTo: binding.validTo,
      createdAt: change.changedAt,
      updatedAt: ended.updatedAt,
    };
    return {
      ended,
      created: client
        ? await this.upsertRoleBinding(client, draft, true)
        : this.upsertFallbackRoleBinding(draft),
    };
  }

  async disableMembership(
    membership: CanonicalIdentityMembershipRecord,
    change: { disabledAt: string; notBefore?: string },
    client?: PoolClient,
  ): Promise<CanonicalIdentityMembershipRecord> {
    const disabled: CanonicalIdentityMembershipRecord = {
      ...membership,
      status: "disabled",
      updatedAt: this.laterThan(
        change.disabledAt,
        membership.updatedAt,
        change.notBefore,
      ),
    };
    if (!client) {
      this.fallbackMemberships.set(disabled.membershipId, { ...disabled });
      return disabled;
    }
    await client.query(
      `UPDATE iam.identity_memberships
          SET membership_status = $2, updated_at = $3, record = $4::jsonb
        WHERE membership_id = $1`,
      [
        disabled.membershipId,
        disabled.status,
        disabled.updatedAt,
        JSON.stringify(disabled),
      ],
    );
    return disabled;
  }

  /** An invitation nobody accepted yet would hand the old role out again. */
  async revokePendingInvitations(
    membershipId: string,
    revokedAt: string,
    client?: PoolClient,
  ): Promise<void> {
    if (!client) {
      for (const [id, invitation] of this.fallbackInvitations)
        if (
          invitation.membershipId === membershipId &&
          !invitation.acceptedAt &&
          !invitation.revokedAt
        )
          this.fallbackInvitations.set(id, {
            ...invitation,
            revokedAt,
            updatedAt: revokedAt,
          });
      return;
    }
    await client.query(
      `UPDATE iam.identity_invitations
          SET revoked_at = $2::timestamptz, updated_at = $2::timestamptz,
              record = record || jsonb_build_object('revokedAt', $2::text, 'updatedAt', $2::text)
        WHERE membership_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [membershipId, revokedAt],
    );
  }

  /**
   * How many people could still administer the platform (`tenantId` null) or the
   * tenant once the excluded role and grants are gone. The built-in account does
   * not count, as in first-platform-admin-bootstrap.ts: it exists in every
   * environment and belongs to nobody.
   */
  async countRemainingAdmins(
    query: {
      realm: string;
      tenantId: string | null;
      adminRoleCodes: readonly string[];
      /** Role about to end; the same person may hold another admin role. */
      excludedRoleBindingId: string;
      excludedGrantIds: readonly string[];
      /** Read after the locks; NOW() is the time the transaction began. */
      at: string;
    },
    client?: PoolClient,
  ): Promise<number> {
    // Tenant memberships written by the startup mirror are migration_pending
    // and can sign in; a workforce login accepts only active ones.
    const statuses =
      query.realm === "tenant" ? ["active", "migration_pending"] : ["active"];
    const builtIn = "principal_platform_admin_default";
    if (!client) {
      const now = Date.parse(query.at);
      const effective = (entry: {
        validFrom: string;
        validTo?: string | null;
      }) =>
        Date.parse(entry.validFrom) <= now &&
        (!entry.validTo || now < Date.parse(entry.validTo));
      const people = new Set<string>();
      for (const membership of this.fallbackMemberships.values()) {
        const principal = this.fallbackPrincipals.get(membership.principalId);
        if (
          membership.realm !== query.realm ||
          (membership.tenantId ?? null) !== query.tenantId ||
          !statuses.includes(membership.status) ||
          !principal ||
          !statuses.includes(principal.status) ||
          principal.principalType !== "human" ||
          principal.principalId === builtIn
        )
          continue;
        const byRole = [...this.fallbackRoleBindings.values()].some(
          (binding) =>
            binding.membershipId === membership.membershipId &&
            binding.roleBindingId !== query.excludedRoleBindingId &&
            query.adminRoleCodes.includes(binding.roleCode) &&
            effective(binding),
        );
        const byGrant = [...this.fallbackPrivilegedRoleGrants.values()].some(
          (grant) =>
            grant.status === "active" &&
            !query.excludedGrantIds.includes(grant.grantId) &&
            query.adminRoleCodes.includes(grant.roleCode) &&
            (grant.targetMembershipId
              ? grant.targetMembershipId === membership.membershipId
              : grant.targetUserId === membership.principalId) &&
            effective(grant),
        );
        if (byRole || byGrant) people.add(membership.principalId);
      }
      return people.size;
    }

    const result = await client.query<{ remaining: number }>(
      `
        SELECT count(DISTINCT p.principal_id)::int AS remaining
        FROM iam.identity_memberships m
        JOIN iam.identity_principals p ON p.principal_id = m.principal_id
        WHERE m.realm = $1
          AND m.tenant_id IS NOT DISTINCT FROM $2::text
          AND m.membership_status = ANY($3::text[])
          AND p.account_status = ANY($3::text[])
          AND p.principal_type = 'human'
          AND p.principal_id <> $4
          AND (
            EXISTS (
              SELECT 1 FROM iam.identity_role_bindings b
              WHERE b.membership_id = m.membership_id
                AND b.role_binding_id <> $5
                AND b.role_code = ANY($6::text[])
                AND b.valid_from <= $8::timestamptz
                AND (b.valid_to IS NULL OR b.valid_to > $8::timestamptz)
            )
            OR EXISTS (
              SELECT 1 FROM iam.privileged_role_grants g
              WHERE COALESCE(g.target_membership_id, m.membership_id) = m.membership_id
                AND (g.target_membership_id IS NOT NULL OR g.target_user_id = m.principal_id)
                AND g.tenant_id IS NOT DISTINCT FROM m.tenant_id
                AND g.status = 'active'
                AND NOT (g.grant_id = ANY($7::text[]))
                AND g.role_code = ANY($6::text[])
                AND g.valid_from <= $8::timestamptz
                AND (g.valid_to IS NULL OR g.valid_to > $8::timestamptz)
            )
          )
      `,
      [
        query.realm,
        query.tenantId,
        statuses,
        builtIn,
        query.excludedRoleBindingId,
        query.adminRoleCodes,
        query.excludedGrantIds,
        query.at,
      ],
    );
    return result.rows[0]?.remaining ?? 0;
  }

  /** `at`, or just after the newest of `versions` when a clock runs ahead. */
  private laterThan(at: string, ...versions: Array<string | undefined>) {
    const later = versions
      .map((version) => (version ? Date.parse(version) + 1 : NaN))
      .filter((time) => !Number.isNaN(time));
    return new Date(Math.max(Date.parse(at), ...later)).toISOString();
  }

  async upsertWorkforceIdentity(
    principal: CanonicalIdentityPrincipalRecord,
    membership: CanonicalIdentityMembershipRecord,
    roleBindings: CanonicalIdentityRoleBindingRecord[],
    options: RoleBindingMutationOptions = {},
  ): Promise<{
    principal: CanonicalIdentityPrincipalRecord;
    membership: CanonicalIdentityMembershipRecord;
    roleBindings: CanonicalIdentityRoleBindingRecord[];
  }> {
    if (!this.isEnabled()) {
      const p = this.upsertFallbackPrincipal(principal);
      const m = this.upsertFallbackMembership({
        ...membership,
        principalId: p.principalId,
      });
      const rbs = roleBindings.map((b) =>
        this.upsertFallbackRoleBinding(
          {
            ...b,
            membershipId: m.membershipId,
          },
          options,
        ),
      );
      return { principal: p, membership: m, roleBindings: rbs };
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const p = await this.upsertPrincipal(client, principal, true);
      const m = await this.upsertMembership(
        client,
        {
          ...membership,
          principalId: p.principalId,
        },
        true,
      );
      const rbs: CanonicalIdentityRoleBindingRecord[] = [];
      for (const binding of roleBindings) {
        const rb = await this.upsertRoleBinding(
          client,
          {
            ...binding,
            membershipId: m.membershipId,
          },
          true,
          options,
        );
        rbs.push(rb);
      }
      await client.query("COMMIT");
      return { principal: p, membership: m, roleBindings: rbs };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createSession(
    session: CanonicalIdentitySessionRecord,
  ): Promise<CanonicalIdentitySessionRecord> {
    if (!this.isEnabled()) {
      const record: CanonicalIdentitySessionRecord = {
        ...session,
        status: session.status ?? "active",
        tokenVersion: session.tokenVersion ?? 1,
        createdAt: session.createdAt ?? new Date().toISOString(),
        updatedAt: session.updatedAt ?? new Date().toISOString(),
      };
      this.fallbackSessions.set(session.sessionId, record);
      return { ...record };
    }

    const client = await this.databaseService!.connect();
    try {
      const result = await client.query<PersistedSessionRow>(
        `
          INSERT INTO iam.identity_sessions (
            session_id,
            source_ref,
            principal_id,
            membership_id,
            realm,
            status,
            auth_time,
            auth_methods,
            token_version,
            idle_expires_at,
            absolute_expires_at,
            revoked_at,
            revoked_by_principal_id,
            revoke_reason,
            device_summary,
            risk_summary,
            created_at,
            updated_at,
            record
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16::jsonb, $17, $18, $19::jsonb
          )
          ON CONFLICT (session_id) DO UPDATE SET
            status = EXCLUDED.status,
            auth_methods = EXCLUDED.auth_methods,
            token_version = EXCLUDED.token_version,
            idle_expires_at = EXCLUDED.idle_expires_at,
            absolute_expires_at = EXCLUDED.absolute_expires_at,
            revoked_at = EXCLUDED.revoked_at,
            revoked_by_principal_id = EXCLUDED.revoked_by_principal_id,
            revoke_reason = EXCLUDED.revoke_reason,
            device_summary = EXCLUDED.device_summary,
            risk_summary = EXCLUDED.risk_summary,
            updated_at = EXCLUDED.updated_at,
            record = EXCLUDED.record
          RETURNING *
        `,
        [
          session.sessionId,
          session.sourceRef,
          session.principalId,
          session.membershipId,
          session.realm,
          session.status,
          session.authTime,
          session.authMethods,
          session.tokenVersion,
          session.idleExpiresAt,
          session.absoluteExpiresAt,
          session.revokedAt,
          session.revokedByPrincipalId,
          session.revokeReason,
          JSON.stringify(session.deviceSummary || {}),
          JSON.stringify(session.riskSummary || {}),
          session.createdAt,
          session.updatedAt,
          JSON.stringify(session),
        ],
      );

      return this.hydrateSessionRecord(result.rows[0], "iam.identity_sessions");
    } finally {
      client.release();
    }
  }

  async getSession(
    sessionId: string,
  ): Promise<CanonicalIdentitySessionRecord | null> {
    if (!this.isEnabled()) {
      const found = this.fallbackSessions.get(sessionId);
      return found ? { ...found } : null;
    }

    const result = await this.databaseService!.query<PersistedSessionRow>(
      `SELECT * FROM iam.identity_sessions WHERE session_id = $1`,
      [sessionId],
    );

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return this.hydrateSessionRecord(row, "iam.identity_sessions");
  }

  async revokeSession(
    sessionId: string,
    reason: string,
    revokedByPrincipalId?: string,
  ): Promise<CanonicalIdentitySessionRecord | null> {
    const revokedAt = new Date().toISOString();

    if (!this.isEnabled()) {
      const session = this.fallbackSessions.get(sessionId);
      if (!session) {
        return null;
      }
      const updated: CanonicalIdentitySessionRecord = {
        ...session,
        status: "revoked",
        revokedAt,
        revokedByPrincipalId: revokedByPrincipalId || null,
        revokeReason: reason,
        updatedAt: revokedAt,
      };
      this.fallbackSessions.set(sessionId, updated);

      for (const [familyId, family] of this.fallbackRefreshFamilies.entries()) {
        if (family.sessionId === sessionId && family.status === "active") {
          this.fallbackRefreshFamilies.set(familyId, {
            ...family,
            status: "revoked",
            updatedAt: revokedAt,
          });
        }
      }
      return updated;
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const sessionResult = await client.query<PersistedSessionRow>(
        `
          UPDATE iam.identity_sessions
          SET status = 'revoked',
              revoked_at = $2::timestamptz,
              revoked_by_principal_id = $3::text,
              revoke_reason = $4::text,
              updated_at = $2::timestamptz,
              record = jsonb_set(
                jsonb_set(
                  jsonb_set(
                    jsonb_set(
                      jsonb_set(
                        jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"revoked"'::jsonb),
                        '{revokedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
                      ),
                      '{revokedByPrincipalId}', COALESCE(to_jsonb($3::text), 'null'::jsonb)
                    ),
                    '{revokeReason}', COALESCE(to_jsonb($4::text), 'null'::jsonb)
                  ),
                  '{updatedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
                ),
                '{status}', '"revoked"'::jsonb
              )
          WHERE session_id = $1::text
          RETURNING *
        `,
        [sessionId, revokedAt, revokedByPrincipalId || null, reason],
      );

      if (sessionResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return null;
      }

      await client.query(
        `
          UPDATE iam.identity_refresh_families
          SET status = 'revoked',
              updated_at = $2::timestamptz,
              record = jsonb_set(
                jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"revoked"'::jsonb),
                '{updatedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
              )
          WHERE session_id = $1::text AND status = 'active'
        `,
        [sessionId, revokedAt],
      );

      await client.query("COMMIT");
      const row = sessionResult.rows[0];
      if (!row) {
        return null;
      }
      return this.hydrateSessionRecord(row, "iam.identity_sessions");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Revokes every active session (and refresh family) of a principal.
   * When `callerClient` is given the statements run on the caller's
   * transaction: no BEGIN/COMMIT/ROLLBACK and no release happen here, so the
   * caller's rollback also restores the sessions. Without it the method opens
   * and commits its own transaction.
   * `revokedByPrincipalId` must be a real iam.identity_principals id or
   * omitted (stored as NULL); system sources belong in `reason`.
   */
  async revokeAllSessionsForPrincipal(
    principalId: string,
    reason: string,
    revokedByPrincipalId?: string | null,
    callerClient?: PoolClient,
  ): Promise<number> {
    const revokedAt = new Date().toISOString();

    if (!this.isEnabled()) {
      let count = 0;
      for (const [sessionId, session] of this.fallbackSessions.entries()) {
        if (
          session.principalId === principalId &&
          session.status === "active"
        ) {
          this.fallbackSessions.set(sessionId, {
            ...session,
            status: "revoked",
            revokedAt,
            revokedByPrincipalId: revokedByPrincipalId || null,
            revokeReason: reason,
            updatedAt: revokedAt,
          });
          count++;
          for (const [
            familyId,
            family,
          ] of this.fallbackRefreshFamilies.entries()) {
            if (family.sessionId === sessionId && family.status === "active") {
              this.fallbackRefreshFamilies.set(familyId, {
                ...family,
                status: "revoked",
                updatedAt: revokedAt,
              });
            }
          }
        }
      }
      return count;
    }

    const client = callerClient ?? (await this.databaseService!.connect());
    const ownsTransaction = !callerClient;
    try {
      if (ownsTransaction) {
        await client.query("BEGIN");
      }
      const result = await client.query<{ session_id: string }>(
        `
          UPDATE iam.identity_sessions
          SET status = 'revoked',
              revoked_at = $2::timestamptz,
              revoked_by_principal_id = $3::text,
              revoke_reason = $4::text,
              updated_at = $2::timestamptz,
              record = jsonb_set(
                jsonb_set(
                  jsonb_set(
                    jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"revoked"'::jsonb),
                    '{revokedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
                  ),
                  '{revokedByPrincipalId}', COALESCE(to_jsonb($3::text), 'null'::jsonb)
                ),
                '{revokeReason}', COALESCE(to_jsonb($4::text), 'null'::jsonb)
              )
          WHERE principal_id = $1::text AND status = 'active'
          RETURNING session_id
        `,
        [principalId, revokedAt, revokedByPrincipalId || null, reason],
      );

      const revokedSessionIds = result.rows.map((row) => row.session_id);
      if (revokedSessionIds.length > 0) {
        await client.query(
          `
            UPDATE iam.identity_refresh_families
            SET status = 'revoked',
                updated_at = $2::timestamptz,
                record = jsonb_set(
                  jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"revoked"'::jsonb),
                  '{updatedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
                )
            WHERE session_id = ANY($1::text[]) AND status = 'active'
          `,
          [revokedSessionIds, revokedAt],
        );
      }

      if (ownsTransaction) {
        await client.query("COMMIT");
      }
      return revokedSessionIds.length;
    } catch (error) {
      if (ownsTransaction) {
        await client.query("ROLLBACK");
      }
      throw error;
    } finally {
      if (ownsTransaction) {
        client.release();
      }
    }
  }

  async revokeSessionsForPrincipal(
    principalId: string,
    reason: string,
    revokedByPrincipalId?: string | null,
    callerClient?: PoolClient,
  ): Promise<number> {
    return this.revokeAllSessionsForPrincipal(
      principalId,
      reason,
      revokedByPrincipalId,
      callerClient,
    );
  }

  async listSessionsByPrincipal(
    principalId: string,
  ): Promise<CanonicalIdentitySessionRecord[]> {
    if (!this.isEnabled()) {
      return Array.from(this.fallbackSessions.values())
        .filter((session) => session.principalId === principalId)
        .map((session) => ({ ...session }));
    }

    const result = await this.databaseService!.query<PersistedSessionRow>(
      `SELECT * FROM iam.identity_sessions WHERE principal_id = $1 ORDER BY updated_at DESC`,
      [principalId],
    );

    return result.rows.map((row) =>
      this.hydrateSessionRecord(row, "iam.identity_sessions"),
    );
  }

  async listSessionsByTenant(
    tenantId: string,
  ): Promise<CanonicalIdentitySessionRecord[]> {
    if (!this.isEnabled()) {
      return Array.from(this.fallbackSessions.values())
        .filter(
          (session) =>
            session.tenantId === tenantId && session.realm === "tenant",
        )
        .map((session) => ({ ...session }));
    }

    const result = await this.databaseService!.query<PersistedSessionRow>(
      `SELECT * FROM iam.identity_sessions
       WHERE record->>'tenantId' = $1 AND realm = 'tenant'
       ORDER BY updated_at DESC`,
      [tenantId],
    );

    return result.rows.map((row) =>
      this.hydrateSessionRecord(row, "iam.identity_sessions"),
    );
  }

  async listSessions(
    query?: IamSessionInventoryQuery,
  ): Promise<CanonicalIdentitySessionRecord[]> {
    const actorId = query?.actorId?.trim() || null;
    const principalId = query?.principalId?.trim() || null;
    const realm = query?.realm?.trim() || null;
    const tenantId = query?.tenantId?.trim() || null;
    const status = query?.status?.trim() || null;
    const includeRevoked = query?.includeRevoked === true;
    const limit =
      typeof query?.limit === "number" && query.limit > 0 ? query.limit : null;

    if (!this.isEnabled()) {
      let sessions = Array.from(this.fallbackSessions.values());
      if (principalId) {
        sessions = sessions.filter((s) => s.principalId === principalId);
      }
      if (actorId) {
        sessions = sessions.filter((s) => s.actorId === actorId);
      }
      if (realm) {
        sessions = sessions.filter((s) => s.realm === realm);
      }
      if (tenantId) {
        sessions = sessions.filter((s) => s.tenantId === tenantId);
      }
      if (status) {
        sessions = sessions.filter((s) => s.status === status);
      } else if (!includeRevoked) {
        sessions = sessions.filter((s) => s.status === "active");
      }
      sessions.sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      );
      if (limit) {
        sessions = sessions.slice(0, limit);
      }
      return sessions.map((session) => ({ ...session }));
    }

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (principalId) {
      params.push(principalId);
      conditions.push(`principal_id = $${params.length}`);
    }

    if (realm) {
      params.push(realm);
      conditions.push(`realm = $${params.length}`);
    }

    if (status) {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    } else if (!includeRevoked) {
      conditions.push(`status = 'active'`);
    }

    if (actorId) {
      params.push(actorId);
      conditions.push(`record->>'actorId' = $${params.length}`);
    }

    if (tenantId) {
      params.push(tenantId);
      conditions.push(`record->>'tenantId' = $${params.length}`);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    let sql = `SELECT * FROM iam.identity_sessions ${whereClause} ORDER BY updated_at DESC`;
    if (limit) {
      params.push(limit);
      sql += ` LIMIT $${params.length}`;
    }

    const result = await this.databaseService!.query<PersistedSessionRow>(
      sql,
      params,
    );
    return result.rows.map((row) =>
      this.hydrateSessionRecord(row, "iam.identity_sessions"),
    );
  }

  async revokeSessionsByPrincipal(
    principalId: string,
    reason: string,
    revokedByPrincipalId?: string,
    client?: PoolClient,
  ): Promise<number> {
    const revokedAt = new Date().toISOString();
    let count = 0;
    if (!this.isEnabled()) {
      for (const [id, session] of this.fallbackSessions.entries()) {
        if (
          (session.principalId === principalId ||
            session.actorId === principalId) &&
          session.status === "active"
        ) {
          const updated: CanonicalIdentitySessionRecord = {
            ...session,
            status: "revoked",
            revokedAt,
            revokedByPrincipalId: revokedByPrincipalId || null,
            revokeReason: reason,
            updatedAt: revokedAt,
          };
          this.fallbackSessions.set(id, updated);
          count++;

          for (const [
            familyId,
            family,
          ] of this.fallbackRefreshFamilies.entries()) {
            if (family.sessionId === id && family.status === "active") {
              this.fallbackRefreshFamilies.set(familyId, {
                ...family,
                status: "revoked",
                updatedAt: revokedAt,
              });
            }
          }
        }
      }
      return count;
    }

    const runner = client || (await this.databaseService!.connect());
    const isOwnClient = !client;
    try {
      if (isOwnClient) await runner.query("BEGIN");
      const result = await runner.query<{ session_id: string }>(
        `
          UPDATE iam.identity_sessions
          SET status = 'revoked',
              revoked_at = $2::timestamptz,
              revoked_by_principal_id = $3::text,
              revoke_reason = $4::text,
              updated_at = $2::timestamptz,
              record = jsonb_set(
                jsonb_set(
                  jsonb_set(
                    jsonb_set(
                      jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"revoked"'::jsonb),
                      '{revokedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
                    ),
                    '{revokedByPrincipalId}', COALESCE(to_jsonb($3::text), 'null'::jsonb)
                  ),
                  '{revokeReason}', COALESCE(to_jsonb($4::text), 'null'::jsonb)
                ),
                '{updatedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
              )
          WHERE (principal_id = $1::text OR record->>'actorId' = $1::text)
            AND status = 'active'
          RETURNING session_id
        `,
        [principalId, revokedAt, revokedByPrincipalId || null, reason],
      );

      const sessionIds = result.rows.map((r) => r.session_id);
      if (sessionIds.length > 0) {
        await runner.query(
          `
            UPDATE iam.identity_refresh_families
            SET status = 'revoked',
                updated_at = $2::timestamptz,
                record = jsonb_set(
                  jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"revoked"'::jsonb),
                  '{updatedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
                )
            WHERE session_id = ANY($1::text[]) AND status = 'active'
          `,
          [sessionIds, revokedAt],
        );
      }
      if (isOwnClient) await runner.query("COMMIT");
      return sessionIds.length;
    } catch (err) {
      if (isOwnClient) await runner.query("ROLLBACK");
      throw err;
    } finally {
      if (isOwnClient) runner.release();
    }
  }

  async findActiveSessionByDevice(
    deviceId: string,
  ): Promise<CanonicalIdentitySessionRecord | null> {
    if (!deviceId.trim()) {
      return null;
    }

    if (!this.isEnabled()) {
      for (const session of this.fallbackSessions.values()) {
        const sessionDeviceId =
          (session.deviceSummary as { deviceId?: string | null } | undefined)
            ?.deviceId ?? null;
        if (session.status === "active" && sessionDeviceId === deviceId) {
          return { ...session };
        }
      }
      return null;
    }

    const result = await this.databaseService!.query<PersistedSessionRow>(
      `
        SELECT *
        FROM iam.identity_sessions
        WHERE status = 'active'
          AND device_summary->>'deviceId' = $1
        ORDER BY updated_at DESC
        LIMIT 1
      `,
      [deviceId],
    );

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return this.hydrateSessionRecord(row, "iam.identity_sessions");
  }

  async createRefreshFamily(
    family: CanonicalRefreshFamilyRecord,
  ): Promise<CanonicalRefreshFamilyRecord> {
    if (!this.isEnabled()) {
      this.fallbackRefreshFamilies.set(family.familyId, { ...family });
      return { ...family };
    }

    const client = await this.databaseService!.connect();
    try {
      const result = await client.query<PersistedRefreshFamilyRow>(
        `
          INSERT INTO iam.identity_refresh_families (
            family_id,
            source_ref,
            session_id,
            current_token_hash,
            counter,
            status,
            expires_at,
            compromised_at,
            created_at,
            updated_at,
            record
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb
          )
          ON CONFLICT (family_id) DO UPDATE SET
            current_token_hash = EXCLUDED.current_token_hash,
            counter = EXCLUDED.counter,
            status = EXCLUDED.status,
            expires_at = EXCLUDED.expires_at,
            compromised_at = EXCLUDED.compromised_at,
            updated_at = EXCLUDED.updated_at,
            record = EXCLUDED.record
          RETURNING *
        `,
        [
          family.familyId,
          family.sourceRef,
          family.sessionId,
          family.currentTokenHash,
          family.counter,
          family.status,
          family.expiresAt,
          family.compromisedAt,
          family.createdAt,
          family.updatedAt,
          JSON.stringify(family),
        ],
      );

      return this.hydrateRefreshFamilyRecord(
        result.rows[0],
        "iam.identity_refresh_families",
      );
    } finally {
      client.release();
    }
  }

  async getRefreshFamily(
    familyId: string,
  ): Promise<CanonicalRefreshFamilyRecord | null> {
    if (!this.isEnabled()) {
      const found = this.fallbackRefreshFamilies.get(familyId);
      return found ? { ...found } : null;
    }

    const result = await this.databaseService!.query<PersistedRefreshFamilyRow>(
      `SELECT * FROM iam.identity_refresh_families WHERE family_id = $1`,
      [familyId],
    );

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return this.hydrateRefreshFamilyRecord(
      row,
      "iam.identity_refresh_families",
    );
  }

  async getRefreshFamilyByTokenHash(
    tokenHash: string,
  ): Promise<CanonicalRefreshFamilyRecord | null> {
    if (!this.isEnabled()) {
      for (const family of this.fallbackRefreshFamilies.values()) {
        if (family.currentTokenHash === tokenHash) {
          return { ...family };
        }
      }
      return null;
    }

    const result = await this.databaseService!.query<PersistedRefreshFamilyRow>(
      `SELECT * FROM iam.identity_refresh_families WHERE current_token_hash = $1`,
      [tokenHash],
    );

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return this.hydrateRefreshFamilyRecord(
      row,
      "iam.identity_refresh_families",
    );
  }

  async consumeWorkloadIdentityAssertion(
    input: ConsumeWorkloadIdentityAssertionInput,
  ): Promise<boolean> {
    const consumedAt = new Date().toISOString();

    if (!this.isEnabled()) {
      const now = Date.now();
      for (const [hash, record] of this.fallbackConsumedWorkloadAssertions) {
        if (Date.parse(record.expiresAt) < now) {
          this.fallbackConsumedWorkloadAssertions.delete(hash);
        }
      }

      if (this.fallbackConsumedWorkloadAssertions.has(input.assertionHash)) {
        return false;
      }

      this.fallbackConsumedWorkloadAssertions.set(input.assertionHash, {
        ...input,
        consumedAt,
      });
      return true;
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query(
        `
          DELETE FROM iam.workload_identity_assertions
          WHERE expires_at < NOW()
        `,
      );

      const result = await client.query<{ assertion_hash: string }>(
        `
          INSERT INTO iam.workload_identity_assertions (
            assertion_hash,
            issuer,
            subject,
            exchange_audience,
            token_audience,
            principal_id,
            expires_at,
            consumed_at,
            record
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb
          )
          ON CONFLICT (assertion_hash) DO NOTHING
          RETURNING assertion_hash
        `,
        [
          input.assertionHash,
          input.issuer,
          input.subject,
          input.exchangeAudience,
          input.tokenAudience,
          input.principalId ?? null,
          input.expiresAt,
          consumedAt,
          JSON.stringify({
            ...input,
            principalId: input.principalId ?? null,
            consumedAt,
          }),
        ],
      );

      return result.rows.length > 0;
    } finally {
      client.release();
    }
  }

  async consumeStepUpNonce(input: {
    nonce: string;
    expiresAt: string;
    actorId?: string;
    action?: string;
    targetId?: string;
  }): Promise<boolean> {
    const consumedAt = new Date().toISOString();

    if (!this.isEnabled()) {
      const now = Date.now();
      for (const [nonce, record] of this.fallbackConsumedStepUpNonces) {
        if (Date.parse(record.expiresAt) < now) {
          this.fallbackConsumedStepUpNonces.delete(nonce);
        }
      }

      if (this.fallbackConsumedStepUpNonces.has(input.nonce)) {
        return false;
      }

      this.fallbackConsumedStepUpNonces.set(input.nonce, {
        nonce: input.nonce,
        expiresAt: input.expiresAt,
        consumedAt,
      });
      return true;
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query(
        `
          DELETE FROM iam.step_up_nonces
          WHERE expires_at < NOW()
        `,
      );

      const result = await client.query<{ nonce: string }>(
        `
          INSERT INTO iam.step_up_nonces (
            nonce,
            expires_at,
            consumed_at,
            actor_id,
            action,
            target_id
          ) VALUES (
            $1, $2, $3, $4, $5, $6
          )
          ON CONFLICT (nonce) DO NOTHING
          RETURNING nonce
        `,
        [
          input.nonce,
          input.expiresAt,
          consumedAt,
          input.actorId ?? null,
          input.action ?? null,
          input.targetId ?? null,
        ],
      );

      return (result.rows?.length ?? 0) > 0;
    } finally {
      client.release();
    }
  }

  async consumeAndRotateRefreshToken(
    command: ConsumeAndRotateRefreshTokenCommand,
  ): Promise<ConsumeAndRotateRefreshTokenResult> {
    const oldHash =
      command.oldTokenHash ||
      (command.oldTokenRaw ? hashIdentitySecret(command.oldTokenRaw) : "");
    const newHash =
      command.newTokenHash ||
      (command.newTokenRaw ? hashIdentitySecret(command.newTokenRaw) : "");

    if (!oldHash || !newHash) {
      return {
        success: false,
        session: null,
        family: null,
        reason: "INVALID_TOKEN",
      };
    }

    if (!this.isEnabled()) {
      let targetFamily: CanonicalRefreshFamilyRecord | null = null;
      for (const family of this.fallbackRefreshFamilies.values()) {
        if (
          family.currentTokenHash === oldHash ||
          (command.familyId &&
            family.familyId === command.familyId &&
            family.currentTokenHash === oldHash)
        ) {
          targetFamily = family;
          break;
        }
      }

      if (!targetFamily) {
        const compromisedFamilyId =
          this.fallbackPreviousTokenHashes.get(oldHash);
        if (compromisedFamilyId) {
          const family =
            this.fallbackRefreshFamilies.get(compromisedFamilyId) || null;
          const session = family
            ? this.fallbackSessions.get(family.sessionId) || null
            : null;
          const now = new Date().toISOString();

          if (family) {
            family.status = "compromised";
            family.compromisedAt = now;
            family.updatedAt = now;
          }
          if (session) {
            session.status = "compromised";
            session.revokedAt = now;
            session.revokeReason = "REFRESH_TOKEN_REUSE_DETECTED";
            session.updatedAt = now;
          }

          return {
            success: false,
            session,
            family,
            reason: "REUSE_DETECTED",
          };
        }

        return {
          success: false,
          session: null,
          family: null,
          reason: "INVALID_TOKEN",
        };
      }

      const session = this.fallbackSessions.get(targetFamily.sessionId) || null;

      if (
        targetFamily.status === "compromised" ||
        session?.status === "compromised"
      ) {
        return {
          success: false,
          session,
          family: targetFamily,
          reason: "COMPROMISED",
        };
      }
      if (targetFamily.status === "revoked" || session?.status === "revoked") {
        return {
          success: false,
          session,
          family: targetFamily,
          reason: "REVOKED",
        };
      }

      const nowTime = Date.now();
      if (
        new Date(targetFamily.expiresAt).getTime() <= nowTime ||
        (session && new Date(session.absoluteExpiresAt).getTime() <= nowTime)
      ) {
        const now = new Date().toISOString();
        targetFamily.status = "expired";
        targetFamily.updatedAt = now;
        if (session) {
          session.status = "expired";
          session.updatedAt = now;
        }

        return {
          success: false,
          session,
          family: targetFamily,
          reason: "EXPIRED",
        };
      }

      this.fallbackPreviousTokenHashes.set(oldHash, targetFamily.familyId);
      const now = command.updatedAt || new Date().toISOString();
      targetFamily.currentTokenHash = newHash;
      targetFamily.counter += 1;
      targetFamily.expiresAt = command.newExpiresAt;
      targetFamily.updatedAt = now;
      if (session) {
        session.currentTokenId = command.newSessionTokenId;
        session.tokenVersion = command.newSessionTokenVersion;
        session.updatedAt = now;
      }

      return {
        success: true,
        session,
        family: { ...targetFamily },
      };
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");

      const familyResult = await client.query<{
        family_id: string;
        session_id: string;
        current_token_hash: string;
        counter: number;
        family_status: string;
        expires_at: string;
        compromised_at: string | null;
        family_record: unknown;
        session_status: string;
        absolute_expires_at: string;
        session_record: unknown;
      }>(
        `
          SELECT
            f.family_id,
            f.session_id,
            f.current_token_hash,
            f.counter,
            f.status AS family_status,
            f.expires_at,
            f.compromised_at,
            f.record AS family_record,
            s.status AS session_status,
            s.absolute_expires_at,
            s.record AS session_record
          FROM iam.identity_refresh_families f
          JOIN iam.identity_sessions s ON s.session_id = f.session_id
          WHERE f.current_token_hash = $1
          FOR UPDATE OF f, s
        `,
        [oldHash],
      );

      if (familyResult.rows.length === 0) {
        const historicalResult = await client.query<{
          family_id: string;
          session_id: string;
          family_record: unknown;
          session_record: unknown;
        }>(
          `
            SELECT f.family_id, f.session_id, f.record AS family_record, s.record AS session_record
            FROM iam.identity_refresh_families f
            JOIN iam.identity_sessions s ON s.session_id = f.session_id
            WHERE f.record->'previousHashes' ? $1::text
            FOR UPDATE OF f, s
          `,
          [oldHash],
        );

        if (historicalResult.rows.length > 0) {
          const row = historicalResult.rows[0];
          if (!row) {
            await client.query("ROLLBACK");
            return {
              success: false,
              session: null,
              family: null,
              reason: "INVALID_TOKEN",
            };
          }
          const now = new Date().toISOString();

          await client.query(
            `
              UPDATE iam.identity_refresh_families
              SET status = 'compromised',
                  compromised_at = $1::timestamptz,
                  updated_at = $1::timestamptz,
                  record = jsonb_set(
                    jsonb_set(
                      jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"compromised"'::jsonb),
                      '{compromisedAt}', COALESCE(to_jsonb($1::text), 'null'::jsonb)
                    ),
                    '{updatedAt}', COALESCE(to_jsonb($1::text), 'null'::jsonb)
                  )
              WHERE family_id = $2::text
            `,
            [now, row.family_id],
          );

          await client.query(
            `
              UPDATE iam.identity_sessions
              SET status = 'compromised',
                  revoked_at = $1::timestamptz,
                  revoke_reason = 'REFRESH_TOKEN_REUSE_DETECTED',
                  updated_at = $1::timestamptz,
                  record = jsonb_set(
                    jsonb_set(
                      jsonb_set(
                        jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"compromised"'::jsonb),
                        '{revokedAt}', COALESCE(to_jsonb($1::text), 'null'::jsonb)
                      ),
                      '{revokeReason}', '"REFRESH_TOKEN_REUSE_DETECTED"'::jsonb
                    ),
                    '{updatedAt}', COALESCE(to_jsonb($1::text), 'null'::jsonb)
                  )
              WHERE session_id = $2::text
            `,
            [now, row.session_id],
          );

          await client.query("COMMIT");
          const updatedFamily = await this.getRefreshFamily(row.family_id);
          const updatedSession = await this.getSession(row.session_id);

          return {
            success: false,
            session: updatedSession,
            family: updatedFamily,
            reason: "REUSE_DETECTED",
          };
        }

        await client.query("ROLLBACK");
        return {
          success: false,
          session: null,
          family: null,
          reason: "INVALID_TOKEN",
        };
      }

      const row = familyResult.rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        return {
          success: false,
          session: null,
          family: null,
          reason: "INVALID_TOKEN",
        };
      }
      const family = this.parseRecord<CanonicalRefreshFamilyRecord>(
        row.family_record,
        "iam.identity_refresh_families",
      );
      const session = this.parseRecord<CanonicalIdentitySessionRecord>(
        row.session_record,
        "iam.identity_sessions",
      );

      if (
        row.family_status === "compromised" ||
        row.session_status === "compromised"
      ) {
        await client.query("ROLLBACK");
        return { success: false, session, family, reason: "COMPROMISED" };
      }

      if (row.family_status === "revoked" || row.session_status === "revoked") {
        await client.query("ROLLBACK");
        return { success: false, session, family, reason: "REVOKED" };
      }

      const nowTime = Date.now();
      if (
        new Date(row.expires_at).getTime() <= nowTime ||
        new Date(row.absolute_expires_at).getTime() <= nowTime
      ) {
        const now = new Date().toISOString();
        await client.query(
          `
            UPDATE iam.identity_refresh_families
            SET status = 'expired',
                updated_at = $1::timestamptz,
                record = jsonb_set(
                  jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"expired"'::jsonb),
                  '{updatedAt}', COALESCE(to_jsonb($1::text), 'null'::jsonb)
                )
            WHERE family_id = $2::text
          `,
          [now, row.family_id],
        );
        await client.query(
          `
            UPDATE iam.identity_sessions
            SET status = 'expired',
                updated_at = $1::timestamptz,
                record = jsonb_set(
                  jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"expired"'::jsonb),
                  '{updatedAt}', COALESCE(to_jsonb($1::text), 'null'::jsonb)
                )
            WHERE session_id = $2::text
          `,
          [now, row.session_id],
        );
        await client.query("COMMIT");
        const expiredFamily = await this.getRefreshFamily(row.family_id);
        const expiredSession = await this.getSession(row.session_id);

        return {
          success: false,
          session: expiredSession,
          family: expiredFamily,
          reason: "EXPIRED",
        };
      }

      const now = command.updatedAt || new Date().toISOString();
      const updateFamilyResult = await client.query<PersistedRefreshFamilyRow>(
        `
          UPDATE iam.identity_refresh_families
          SET current_token_hash = $1::text,
              counter = counter + 1,
              expires_at = $2::timestamptz,
              updated_at = $3::timestamptz,
              record = jsonb_set(
                jsonb_set(
                  jsonb_set(
                    jsonb_set(
                      jsonb_set(COALESCE(record, '{}'::jsonb), '{currentTokenHash}', COALESCE(to_jsonb($1::text), 'null'::jsonb)),
                      '{counter}', COALESCE(to_jsonb(counter + 1), '0'::jsonb)
                    ),
                    '{previousHashes}',
                    coalesce(record->'previousHashes', '[]'::jsonb) || COALESCE(to_jsonb($4::text), 'null'::jsonb)
                  ),
                  '{expiresAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
                ),
                '{updatedAt}', COALESCE(to_jsonb($3::text), 'null'::jsonb)
              )
          WHERE family_id = $5::text AND current_token_hash = $4::text AND status = 'active'
          RETURNING *
        `,
        [newHash, command.newExpiresAt, now, oldHash, row.family_id],
      );

      if (updateFamilyResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return {
          success: false,
          session: null,
          family: null,
          reason: "CONCURRENCY_CONFLICT",
        };
      }

      const updateSessionResult = await client.query<PersistedSessionRow>(
        `
          UPDATE iam.identity_sessions
          SET token_version = $1::bigint,
              updated_at = $2::timestamptz,
              record = jsonb_set(
                jsonb_set(
                  jsonb_set(COALESCE(record, '{}'::jsonb), '{currentTokenId}', COALESCE(to_jsonb($3::text), 'null'::jsonb)),
                  '{tokenVersion}', COALESCE(to_jsonb($1::bigint), '1'::jsonb)
                ),
                '{updatedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
              )
          WHERE session_id = $4::text
          RETURNING *
        `,
        [
          command.newSessionTokenVersion,
          now,
          command.newSessionTokenId,
          row.session_id,
        ],
      );

      await client.query("COMMIT");
      const updatedFamilyRow = updateFamilyResult.rows[0];
      const updatedSessionRow = updateSessionResult.rows[0];
      if (!updatedFamilyRow || !updatedSessionRow) {
        return {
          success: false,
          session: null,
          family: null,
          reason: "CONCURRENCY_CONFLICT",
        };
      }
      const updatedFamily = this.hydrateRefreshFamilyRecord(
        updatedFamilyRow,
        "iam.identity_refresh_families",
      );
      const updatedSession = this.hydrateSessionRecord(
        updatedSessionRow,
        "iam.identity_sessions",
      );

      return {
        success: true,
        session: updatedSession,
        family: updatedFamily,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  reportPersistenceFailure(error: unknown, context: string) {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Identity persistence skipped during ${context}: ${detail}`,
    );
  }

  // identity_principals/identity_memberships each carry more than one
  // UNIQUE constraint (the primary key plus source_ref, plus a composite
  // context key for memberships) on top of the ON CONFLICT arbiter
  // (source_ref). Postgres's speculative-insertion retry only covers the
  // named arbiter: two genuinely concurrent first-time inserts for the
  // SAME not-yet-existing row (identical principal_id/source_ref -- two
  // parallel automation runs authenticating for the first time) can both
  // pass the arbiter's conflict check and then have the LOSING insert
  // raise a hard, unhandled 23505 on the non-arbiter constraint instead of
  // being absorbed by DO UPDATE.
  private isUniqueViolation(error: unknown): boolean {
    return (
      typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "23505"
    );
  }

  // Shared recovery for the 23505 race described above, used by
  // upsertPrincipal/upsertMembership/upsertRoleBinding
  // (SR-AUTH-SESSION-SUPERSEDE-20261003 R9-TX/R10).
  //
  // R9-TX: every caller of these three helpers that already issued BEGIN
  // (ensureDefaultPlatformAccount, ensureLiveMapObserverAccount,
  // syncLegacyTenantUserRole, the invitation-activation path and
  // upsertWorkforceIdentity) leaves its *entire* transaction aborted
  // (25P02) once a statement raises 23505 -- a plain follow-up SELECT on
  // the same client fails too, so the bundle is lost instead of recovered.
  // A SAVEPOINT taken immediately before the attempt, rolled back on
  // catch, clears that aborted state before anything else runs on this
  // connection. The three standalone ensure*Record callers never issue
  // BEGIN (each statement is its own implicit autocommit transaction), so
  // SAVEPOINT would itself fail there with "no transaction is in
  // progress" -- insideTransaction lets each call site say which regime
  // it is in.
  //
  // R10: retrying the *exact same* statement, rather than falling back to
  // a bare `SELECT ... WHERE source_ref = $1`, is what tells a compatible
  // race apart from a genuine conflict. If the 23505 came from a
  // concurrent first-time insert for this same source_ref, the row now
  // exists after the retry's ON CONFLICT DO UPDATE runs, and the existing
  // changed/stale WHERE guard decides -- atomically -- whether this
  // caller's content should still apply. If the 23505 instead came from
  // this write's new values colliding with a *different*, already-
  // persisted row (e.g. reassigning a principal's subject to one another
  // principal already owns), the retry hits the identical conflict again
  // and throws uncaught here: that is a real, non-transient error and
  // must propagate so the caller's write is rejected, not silently
  // discarded in favor of stale data.
  private async runUpsertWithConflictRecovery<R>(
    client: PoolClient,
    savepointName: string,
    insideTransaction: boolean,
    attempt: () => Promise<{ rows: R[] }>,
  ): Promise<{ rows: R[] }> {
    if (insideTransaction) {
      await client.query(`SAVEPOINT ${savepointName}`);
    }
    try {
      return await attempt();
    } catch (error) {
      if (!this.isUniqueViolation(error)) {
        throw error;
      }
      if (insideTransaction) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
      }
      return await attempt();
    }
  }

  // The three upserts below decide "did a tracked field actually change"
  // via the ON CONFLICT ... WHERE clause instead of a separate SELECT +
  // JS comparison. A no-op "ensure" (session re-issuance) must leave
  // updated_at untouched -- it feeds JwtAuthService.validateDurableState's
  // workforce version fingerprint, and bumping it on every re-issuance
  // would silently revoke every other still-valid session for the same
  // principal. Doing the comparison in application code from a prior
  // SELECT is racy: a concurrent genuine mutation (e.g. principal
  // suspension) landing between that read and this write can be
  // overwritten by a stale "unchanged" decision, resurrecting a token that
  // should have been invalidated. The WHERE clause instead compares
  // EXCLUDED against the row Postgres has already locked for this same
  // INSERT ... ON CONFLICT statement, so the decision and the write happen
  // atomically with no gap for another transaction to land in between.
  // When nothing tracked changed, Postgres skips the DO UPDATE entirely
  // (RETURNING yields no row), so the row -- and its embedded JSON -- is
  // left byte-for-byte as it was; the caller falls back to a plain SELECT
  // purely to obtain a return value, not to decide anything.

  private async upsertPrincipal(
    client: PoolClient,
    record: CanonicalIdentityPrincipalRecord,
    insideTransaction: boolean,
  ) {
    const result = await this.runUpsertWithConflictRecovery<JsonRecordRow>(
      client,
      "upsert_principal_sp",
      insideTransaction,
      () =>
        client.query<JsonRecordRow>(
          `
        INSERT INTO iam.identity_principals (
          principal_id,
          source_ref,
          issuer,
          subject,
          principal_type,
          email_normalized,
          email_verified,
          display_name,
          account_status,
          created_at,
          updated_at,
          record
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb
        )
        ON CONFLICT (source_ref) DO UPDATE SET
          issuer = EXCLUDED.issuer,
          subject = EXCLUDED.subject,
          principal_type = EXCLUDED.principal_type,
          email_normalized = EXCLUDED.email_normalized,
          email_verified = EXCLUDED.email_verified,
          display_name = EXCLUDED.display_name,
          account_status = EXCLUDED.account_status,
          updated_at = EXCLUDED.updated_at,
          record = jsonb_set(
            jsonb_set(
              EXCLUDED.record,
              '{principalId}',
              to_jsonb(iam.identity_principals.principal_id)
            ),
            '{createdAt}',
            to_jsonb(iam.identity_principals.created_at)
          )
        WHERE
          (
            iam.identity_principals.issuer IS DISTINCT FROM EXCLUDED.issuer
            OR iam.identity_principals.subject IS DISTINCT FROM EXCLUDED.subject
            OR iam.identity_principals.principal_type IS DISTINCT FROM EXCLUDED.principal_type
            OR iam.identity_principals.email_normalized IS DISTINCT FROM EXCLUDED.email_normalized
            OR iam.identity_principals.email_verified IS DISTINCT FROM EXCLUDED.email_verified
            OR iam.identity_principals.display_name IS DISTINCT FROM EXCLUDED.display_name
            OR iam.identity_principals.account_status IS DISTINCT FROM EXCLUDED.account_status
          )
          -- A content-differing but stale-timestamped ensure (e.g. a
          -- delayed reauth whose updated_at is derived from an assertion's
          -- iat, not arrival time) must never overwrite a state that a
          -- genuinely newer write already committed: that would both revert
          -- the newer change and roll the durable version backward,
          -- reviving tokens the newer change was meant to invalidate. See
          -- SR-AUTH-SESSION-SUPERSEDE-20261003 R2/R6.
          AND EXCLUDED.updated_at >= iam.identity_principals.updated_at
        RETURNING record
      `,
          [
            record.principalId,
            record.sourceRef,
            record.issuer,
            record.subject,
            record.principalType,
            record.email,
            record.emailVerified,
            record.displayName,
            record.status,
            record.createdAt,
            record.updatedAt,
            JSON.stringify(record),
          ],
        ),
    );
    if (result.rows[0]?.record) {
      return this.parseRecord<CanonicalIdentityPrincipalRecord>(
        result.rows[0].record,
        "iam.identity_principals",
      );
    }
    const current = await client.query<JsonRecordRow>(
      `SELECT record FROM iam.identity_principals WHERE source_ref = $1 LIMIT 1`,
      [record.sourceRef],
    );
    return this.parseRecord<CanonicalIdentityPrincipalRecord>(
      current.rows[0]?.record,
      "iam.identity_principals",
    );
  }

  private async upsertMembership(
    client: PoolClient,
    record: CanonicalIdentityMembershipRecord,
    insideTransaction: boolean,
  ) {
    const result = await this.runUpsertWithConflictRecovery<JsonRecordRow>(
      client,
      "upsert_membership_sp",
      insideTransaction,
      () =>
        client.query<JsonRecordRow>(
          `
        INSERT INTO iam.identity_memberships (
          membership_id,
          source_ref,
          principal_id,
          realm,
          scope_ref,
          tenant_id,
          partner_id,
          membership_status,
          invited_by_principal_id,
          invitation_id,
          created_at,
          updated_at,
          record
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb
        )
        ON CONFLICT (source_ref) DO UPDATE SET
          principal_id = EXCLUDED.principal_id,
          realm = EXCLUDED.realm,
          scope_ref = EXCLUDED.scope_ref,
          tenant_id = EXCLUDED.tenant_id,
          partner_id = EXCLUDED.partner_id,
          membership_status = EXCLUDED.membership_status,
          invited_by_principal_id = EXCLUDED.invited_by_principal_id,
          invitation_id = EXCLUDED.invitation_id,
          updated_at = EXCLUDED.updated_at,
          record = jsonb_set(
            jsonb_set(
              EXCLUDED.record,
              '{membershipId}',
              to_jsonb(iam.identity_memberships.membership_id)
            ),
            '{createdAt}',
            to_jsonb(iam.identity_memberships.created_at)
          )
        WHERE
          (
            iam.identity_memberships.principal_id IS DISTINCT FROM EXCLUDED.principal_id
            OR iam.identity_memberships.realm IS DISTINCT FROM EXCLUDED.realm
            OR iam.identity_memberships.scope_ref IS DISTINCT FROM EXCLUDED.scope_ref
            OR iam.identity_memberships.tenant_id IS DISTINCT FROM EXCLUDED.tenant_id
            OR iam.identity_memberships.partner_id IS DISTINCT FROM EXCLUDED.partner_id
            OR iam.identity_memberships.membership_status IS DISTINCT FROM EXCLUDED.membership_status
            OR iam.identity_memberships.invited_by_principal_id IS DISTINCT FROM EXCLUDED.invited_by_principal_id
            OR iam.identity_memberships.invitation_id IS DISTINCT FROM EXCLUDED.invitation_id
          )
          -- See upsertPrincipal: a stale-timestamped content-differing
          -- ensure must never regress a genuinely newer committed state or
          -- its updated_at. SR-AUTH-SESSION-SUPERSEDE-20261003 R2/R6.
          AND EXCLUDED.updated_at >= iam.identity_memberships.updated_at
        RETURNING record
      `,
          [
            record.membershipId,
            record.sourceRef,
            record.principalId,
            record.realm,
            record.scopeRef,
            record.tenantId,
            record.partnerId,
            record.status,
            record.invitedByPrincipalId,
            record.invitationId,
            record.createdAt,
            record.updatedAt,
            JSON.stringify(record),
          ],
        ),
    );
    if (result.rows[0]?.record) {
      return this.parseRecord<CanonicalIdentityMembershipRecord>(
        result.rows[0].record,
        "iam.identity_memberships",
      );
    }
    const current = await client.query<JsonRecordRow>(
      `SELECT record FROM iam.identity_memberships WHERE source_ref = $1 LIMIT 1`,
      [record.sourceRef],
    );
    return this.parseRecord<CanonicalIdentityMembershipRecord>(
      current.rows[0]?.record,
      "iam.identity_memberships",
    );
  }

  private async upsertRoleBinding(
    client: PoolClient,
    record: CanonicalIdentityRoleBindingRecord,
    insideTransaction: boolean,
    options: RoleBindingMutationOptions = {},
  ) {
    const allowValidFromMutation = options.allowValidFromMutation ?? false;
    // valid_from is set-once, like created_at, unless allowValidFromMutation
    // is set: see the RoleBindingMutationOptions doc comment and
    // SR-AUTH-SESSION-SUPERSEDE-20261003 R3/R4.
    const recordExpr = allowValidFromMutation
      ? "EXCLUDED.record"
      : `jsonb_set(
                EXCLUDED.record,
                '{validFrom}',
                to_jsonb(iam.identity_role_bindings.valid_from)
              )`;
    const result = await this.runUpsertWithConflictRecovery<JsonRecordRow>(
      client,
      "upsert_role_binding_sp",
      insideTransaction,
      () =>
        client.query<JsonRecordRow>(
          `
        INSERT INTO iam.identity_role_bindings (
          role_binding_id,
          source_ref,
          membership_id,
          role_code,
          granted_by_principal_id,
          approval_id,
          valid_from,
          valid_to,
          created_at,
          updated_at,
          record
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb
        )
        ON CONFLICT (source_ref) DO UPDATE SET
          membership_id = EXCLUDED.membership_id,
          role_code = EXCLUDED.role_code,
          granted_by_principal_id = EXCLUDED.granted_by_principal_id,
          approval_id = EXCLUDED.approval_id,
          valid_to = EXCLUDED.valid_to,
          ${allowValidFromMutation ? "valid_from = EXCLUDED.valid_from," : ""}
          updated_at = EXCLUDED.updated_at,
          record = jsonb_set(
            jsonb_set(
              ${recordExpr},
              '{roleBindingId}',
              to_jsonb(iam.identity_role_bindings.role_binding_id)
            ),
            '{createdAt}',
            to_jsonb(iam.identity_role_bindings.created_at)
          )
        WHERE
          (
            iam.identity_role_bindings.membership_id IS DISTINCT FROM EXCLUDED.membership_id
            OR iam.identity_role_bindings.role_code IS DISTINCT FROM EXCLUDED.role_code
            OR iam.identity_role_bindings.granted_by_principal_id IS DISTINCT FROM EXCLUDED.granted_by_principal_id
            OR iam.identity_role_bindings.approval_id IS DISTINCT FROM EXCLUDED.approval_id
            OR iam.identity_role_bindings.valid_to IS DISTINCT FROM EXCLUDED.valid_to
            ${allowValidFromMutation ? "OR iam.identity_role_bindings.valid_from IS DISTINCT FROM EXCLUDED.valid_from" : ""}
          )
          -- See upsertPrincipal: a stale-timestamped content-differing
          -- ensure must never regress a genuinely newer committed state or
          -- its updated_at. SR-AUTH-SESSION-SUPERSEDE-20261003 R2/R6.
          AND EXCLUDED.updated_at >= iam.identity_role_bindings.updated_at
        RETURNING record
      `,
          [
            record.roleBindingId,
            record.sourceRef,
            record.membershipId,
            record.roleCode,
            record.grantedByPrincipalId,
            record.approvalId,
            record.validFrom,
            record.validTo,
            record.createdAt,
            record.updatedAt,
            JSON.stringify(record),
          ],
        ),
    );
    if (result.rows[0]?.record) {
      return this.parseRecord<CanonicalIdentityRoleBindingRecord>(
        result.rows[0].record,
        "iam.identity_role_bindings",
      );
    }
    const current = await client.query<JsonRecordRow>(
      `SELECT record FROM iam.identity_role_bindings WHERE source_ref = $1 LIMIT 1`,
      [record.sourceRef],
    );
    return this.parseRecord<CanonicalIdentityRoleBindingRecord>(
      current.rows[0]?.record,
      "iam.identity_role_bindings",
    );
  }

  private async upsertInvitation(
    client: PoolClient,
    record: CanonicalIdentityInvitationRecord,
  ) {
    const result = await client.query<JsonRecordRow>(
      `
        INSERT INTO iam.identity_invitations (
          invitation_id,
          source_ref,
          membership_id,
          issuer_principal_id,
          realm,
          scope_ref,
          tenant_id,
          partner_id,
          target_email,
          role_code,
          token_hash,
          delivery_status,
          expires_at,
          accepted_at,
          revoked_at,
          created_at,
          updated_at,
          record
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb
        )
        ON CONFLICT (source_ref) DO UPDATE SET
          membership_id = EXCLUDED.membership_id,
          issuer_principal_id = EXCLUDED.issuer_principal_id,
          realm = EXCLUDED.realm,
          scope_ref = EXCLUDED.scope_ref,
          tenant_id = EXCLUDED.tenant_id,
          partner_id = EXCLUDED.partner_id,
          target_email = EXCLUDED.target_email,
          role_code = EXCLUDED.role_code,
          token_hash = EXCLUDED.token_hash,
          delivery_status = EXCLUDED.delivery_status,
          expires_at = EXCLUDED.expires_at,
          accepted_at = EXCLUDED.accepted_at,
          revoked_at = EXCLUDED.revoked_at,
          updated_at = EXCLUDED.updated_at,
          record = jsonb_set(
            EXCLUDED.record,
            '{invitationId}',
            to_jsonb(iam.identity_invitations.invitation_id)
          )
        RETURNING record
      `,
      [
        record.invitationId,
        record.sourceRef,
        record.membershipId,
        record.issuerPrincipalId,
        record.realm,
        record.scopeRef,
        record.tenantId,
        record.partnerId,
        record.email,
        record.roleCode,
        record.tokenHash,
        record.deliveryStatus,
        record.expiresAt,
        record.acceptedAt,
        record.revokedAt,
        record.createdAt,
        record.updatedAt,
        JSON.stringify(record),
      ],
    );
    return this.parseRecord<CanonicalIdentityInvitationRecord>(
      result.rows[0]?.record,
      "iam.identity_invitations",
    );
  }

  private upsertFallbackPrincipal(record: CanonicalIdentityPrincipalRecord) {
    const existingPrincipalId = record.sourceRef
      ? (this.fallbackPrincipalSourceRefs.get(record.sourceRef) ??
        record.principalId)
      : record.principalId;
    const existing = this.fallbackPrincipals.get(existingPrincipalId) ?? null;
    // Mirrors upsertPrincipal: a no-op "ensure" (e.g. re-issuing a session
    // for an already-known principal) must not advance updatedAt, or it
    // silently invalidates every other active session via
    // computeWorkforceTokenVersion.
    const unchanged =
      existing !== null &&
      existing.issuer === record.issuer &&
      existing.subject === record.subject &&
      existing.principalType === record.principalType &&
      existing.email === record.email &&
      existing.emailVerified === record.emailVerified &&
      existing.displayName === record.displayName &&
      existing.status === record.status;
    // A content-differing but stale-timestamped ensure (e.g. a delayed
    // reauth whose updatedAt is derived from an assertion's iat, not
    // arrival time) must never overwrite a state a genuinely newer write
    // already committed: mirrors upsertPrincipal's monotonic WHERE guard.
    // See SR-AUTH-SESSION-SUPERSEDE-20261003 R2/R6.
    const stale = existing !== null && record.updatedAt < existing.updatedAt;
    const applyIncoming = existing === null || (!unchanged && !stale);
    const persisted =
      existing === null
        ? { ...record }
        : applyIncoming
          ? {
              ...existing,
              sourceRef: record.sourceRef,
              issuer: record.issuer,
              subject: record.subject,
              principalType: record.principalType,
              email: record.email,
              emailVerified: record.emailVerified,
              displayName: record.displayName,
              status: record.status,
              updatedAt: record.updatedAt,
            }
          : { ...existing };
    this.fallbackPrincipals.set(persisted.principalId, persisted);
    if (record.sourceRef) {
      this.fallbackPrincipalSourceRefs.set(
        record.sourceRef,
        persisted.principalId,
      );
    }
    return { ...persisted };
  }

  private upsertFallbackMembership(record: CanonicalIdentityMembershipRecord) {
    const existingMembershipId = record.sourceRef
      ? (this.fallbackMembershipSourceRefs.get(record.sourceRef) ??
        record.membershipId)
      : record.membershipId;
    const existing = this.fallbackMemberships.get(existingMembershipId) ?? null;
    // Mirrors upsertFallbackPrincipal: see upsertPrincipal for why a no-op
    // "ensure" must not advance updatedAt.
    const unchanged =
      existing !== null &&
      existing.principalId === record.principalId &&
      existing.realm === record.realm &&
      existing.scopeRef === record.scopeRef &&
      existing.tenantId === record.tenantId &&
      existing.partnerId === record.partnerId &&
      existing.status === record.status &&
      existing.invitedByPrincipalId === record.invitedByPrincipalId &&
      existing.invitationId === record.invitationId;
    // See upsertFallbackPrincipal: a stale-timestamped content-differing
    // ensure must never regress a genuinely newer committed state.
    const stale = existing !== null && record.updatedAt < existing.updatedAt;
    const applyIncoming = existing === null || (!unchanged && !stale);
    const persisted =
      existing === null
        ? { ...record }
        : applyIncoming
          ? {
              ...existing,
              sourceRef: record.sourceRef,
              principalId: record.principalId,
              realm: record.realm,
              scopeRef: record.scopeRef,
              tenantId: record.tenantId,
              partnerId: record.partnerId,
              status: record.status,
              invitedByPrincipalId: record.invitedByPrincipalId,
              invitationId: record.invitationId,
              updatedAt: record.updatedAt,
            }
          : { ...existing };
    this.fallbackMemberships.set(persisted.membershipId, persisted);
    if (record.sourceRef) {
      this.fallbackMembershipSourceRefs.set(
        record.sourceRef,
        persisted.membershipId,
      );
    }
    return { ...persisted };
  }

  private upsertFallbackRoleBinding(
    record: CanonicalIdentityRoleBindingRecord,
    options: RoleBindingMutationOptions = {},
  ) {
    const allowValidFromMutation = options.allowValidFromMutation ?? false;
    const existingRoleBindingId = record.sourceRef
      ? (this.fallbackRoleBindingSourceRefs.get(record.sourceRef) ??
        record.roleBindingId)
      : record.roleBindingId;
    const existing =
      this.fallbackRoleBindings.get(existingRoleBindingId) ?? null;
    // Mirrors upsertFallbackPrincipal: see upsertPrincipal for why a no-op
    // "ensure" must not advance updatedAt.
    //
    // validFrom is set-once, like createdAt, unless allowValidFromMutation
    // is set: see the RoleBindingMutationOptions doc comment and
    // SR-AUTH-SESSION-SUPERSEDE-20261003 R3/R4.
    const unchanged =
      existing !== null &&
      existing.membershipId === record.membershipId &&
      existing.roleCode === record.roleCode &&
      existing.grantedByPrincipalId === record.grantedByPrincipalId &&
      existing.approvalId === record.approvalId &&
      existing.validTo === record.validTo &&
      (!allowValidFromMutation || existing.validFrom === record.validFrom);
    // See upsertFallbackPrincipal: a stale-timestamped content-differing
    // ensure must never regress a genuinely newer committed state.
    const stale = existing !== null && record.updatedAt < existing.updatedAt;
    const applyIncoming = existing === null || (!unchanged && !stale);
    const persisted =
      existing === null
        ? { ...record }
        : applyIncoming
          ? {
              ...existing,
              sourceRef: record.sourceRef,
              membershipId: record.membershipId,
              roleCode: record.roleCode,
              grantedByPrincipalId: record.grantedByPrincipalId,
              approvalId: record.approvalId,
              validTo: record.validTo,
              validFrom: allowValidFromMutation
                ? record.validFrom
                : existing.validFrom,
              updatedAt: record.updatedAt,
            }
          : { ...existing };
    this.fallbackRoleBindings.set(persisted.roleBindingId, persisted);
    if (record.sourceRef) {
      this.fallbackRoleBindingSourceRefs.set(
        record.sourceRef,
        persisted.roleBindingId,
      );
    }
    return { ...persisted };
  }

  private upsertFallbackInvitation(record: CanonicalIdentityInvitationRecord) {
    const existingInvitationId = record.sourceRef
      ? (this.fallbackInvitationSourceRefs.get(record.sourceRef) ??
        record.invitationId)
      : record.invitationId;
    const existing = this.fallbackInvitations.get(existingInvitationId) ?? null;
    const persisted = existing
      ? {
          ...existing,
          sourceRef: record.sourceRef,
          membershipId: record.membershipId,
          issuerPrincipalId: record.issuerPrincipalId,
          realm: record.realm,
          scopeRef: record.scopeRef,
          tenantId: record.tenantId,
          partnerId: record.partnerId,
          email: record.email,
          roleCode: record.roleCode,
          tokenHash: record.tokenHash,
          deliveryStatus: record.deliveryStatus,
          deliveryId: record.deliveryId,
          expiresAt: record.expiresAt,
          acceptedAt: record.acceptedAt,
          revokedAt: record.revokedAt,
          updatedAt: record.updatedAt,
        }
      : { ...record };
    this.fallbackInvitations.set(persisted.invitationId, persisted);
    if (record.sourceRef) {
      this.fallbackInvitationSourceRefs.set(
        record.sourceRef,
        persisted.invitationId,
      );
    }
    return { ...persisted };
  }

  private buildLegacyTenantSubject(tenantId: string, email: string) {
    return `tenant:${tenantId}:email:${email}`;
  }

  private buildTenantScopeRef(tenantId: string) {
    return `tenant:${tenantId}`;
  }

  private mapLegacyTenantStatus(
    status: TenantUserRoleRecord["status"],
  ): CanonicalAccountStatus {
    switch (status) {
      case "invited":
        return "invited";
      case "suspended":
        return "suspended";
      case "active":
      default:
        return "migration_pending";
    }
  }

  private buildLegacyInvitationExpiry(invitedAt: string) {
    const invitedAtDate = new Date(invitedAt);
    invitedAtDate.setUTCDate(invitedAtDate.getUTCDate() + 1);
    return invitedAtDate.toISOString();
  }

  private hashLegacyInvitationSource(userId: string) {
    return createHash("sha256")
      .update(`legacy-tenant-invitation:${userId}`)
      .digest("hex");
  }

  private parseRecord<T>(record: unknown, source: string): T {
    if (!record || typeof record !== "object") {
      throw new Error(`Invalid persisted record loaded from ${source}`);
    }

    return record as T;
  }

  private hydrateSessionRecord(
    row: PersistedSessionRow | undefined,
    source: string,
  ): CanonicalIdentitySessionRecord {
    if (!row) {
      throw new Error(`Missing persisted session row from ${source}`);
    }

    const record = this.parseRecord<Partial<CanonicalIdentitySessionRecord>>(
      row.record,
      source,
    );

    return {
      ...record,
      sessionId: row.session_id,
      sourceRef: row.source_ref,
      principalId: row.principal_id,
      membershipId: row.membership_id,
      realm: row.realm,
      status: row.status as CanonicalIdentitySessionRecord["status"],
      authTime: row.auth_time,
      authMethods: [...row.auth_methods],
      tokenVersion: this.parseTokenVersion(row.token_version, source),
      idleExpiresAt: row.idle_expires_at,
      absoluteExpiresAt: row.absolute_expires_at,
      revokedAt: row.revoked_at,
      revokedByPrincipalId: row.revoked_by_principal_id,
      revokeReason: row.revoke_reason,
      deviceSummary: this.parseJsonObject(row.device_summary, source),
      riskSummary: this.parseJsonObject(row.risk_summary, source),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private hydrateRefreshFamilyRecord(
    row: PersistedRefreshFamilyRow | undefined,
    source: string,
  ): CanonicalRefreshFamilyRecord {
    if (!row) {
      throw new Error(`Missing persisted refresh family row from ${source}`);
    }

    const record = this.parseRecord<Partial<CanonicalRefreshFamilyRecord>>(
      row.record,
      source,
    );

    return {
      ...record,
      familyId: row.family_id,
      sourceRef: row.source_ref,
      sessionId: row.session_id,
      currentTokenHash: row.current_token_hash,
      counter: row.counter,
      status: row.status as CanonicalRefreshFamilyRecord["status"],
      expiresAt: row.expires_at,
      compromisedAt: row.compromised_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private parseJsonObject(
    value: unknown,
    source: string,
  ): Record<string, unknown> {
    if (!value) {
      return {};
    }

    if (typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`Invalid JSON object loaded from ${source}`);
    }

    return value as Record<string, unknown>;
  }

  private parseTokenVersion(value: number | string, source: string): number {
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid token_version loaded from ${source}`);
    }

    return parsed;
  }

  private async executeSql<R extends QueryResultRow = JsonRecordRow>(
    sql: string,
    params: unknown[],
    client?: PoolClient,
  ) {
    if (client) {
      return client.query<R>(sql, params as unknown[]);
    }
    return this.databaseService!.query<R>(sql, params);
  }

  deleteFallbackPrivilegedRoleRequest(requestId: string): void {
    this.fallbackPrivilegedRoleRequests.delete(requestId);
  }

  deleteFallbackPrivilegedRoleGrant(grantId: string): void {
    this.fallbackPrivilegedRoleGrants.delete(grantId);
  }

  async savePrivilegedRoleRequest(
    request: PrivilegedRoleApprovalRequestRecord,
    client?: PoolClient,
  ): Promise<PrivilegedRoleApprovalRequestRecord> {
    if (!this.isEnabled()) {
      this.fallbackPrivilegedRoleRequests.set(request.requestId, {
        ...request,
      });
      return { ...request };
    }

    const result = await this.executeSql(
      `
        INSERT INTO iam.privileged_role_approval_requests (
          request_id, tenant_id, realm, target_user_id, target_membership_id,
          target_email, requested_role_code, requester_principal_id, requester_actor_type,
          reason, status, approver_principal_id, approval_decision, decided_at,
          valid_from, valid_to, version, created_at, updated_at, record
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20::jsonb
        )
        ON CONFLICT (request_id) DO UPDATE SET
          status = EXCLUDED.status,
          approver_principal_id = EXCLUDED.approver_principal_id,
          approval_decision = EXCLUDED.approval_decision,
          decided_at = EXCLUDED.decided_at,
          version = EXCLUDED.version,
          updated_at = EXCLUDED.updated_at,
          record = EXCLUDED.record
        RETURNING record
      `,
      [
        request.requestId,
        request.tenantId,
        request.realm,
        request.targetUserId,
        request.targetMembershipId || null,
        request.targetEmail || null,
        request.requestedRoleCode,
        request.requesterPrincipalId,
        request.requesterActorType,
        request.reason,
        request.status,
        request.approverPrincipalId || null,
        request.approvalDecision || null,
        request.decidedAt || null,
        request.validFrom,
        request.validTo || null,
        request.version,
        request.createdAt,
        request.updatedAt,
        JSON.stringify(request),
      ],
      client,
    );

    if (!result.rows[0]?.record) {
      throw new Error(
        "Failed to persist privileged role request: no row returned",
      );
    }

    return this.parseRecord<PrivilegedRoleApprovalRequestRecord>(
      result.rows[0].record,
      "iam.privileged_role_approval_requests",
    );
  }

  async getPrivilegedRoleRequest(
    requestId: string,
    client?: PoolClient,
  ): Promise<PrivilegedRoleApprovalRequestRecord | null> {
    if (!this.isEnabled()) {
      const found = this.fallbackPrivilegedRoleRequests.get(requestId);
      return found ? { ...found } : null;
    }

    const result = await this.executeSql(
      `SELECT record FROM iam.privileged_role_approval_requests WHERE request_id = $1 LIMIT 1`,
      [requestId],
      client,
    );

    if (!result.rows[0]?.record) {
      return null;
    }

    return this.parseRecord<PrivilegedRoleApprovalRequestRecord>(
      result.rows[0].record,
      "iam.privileged_role_approval_requests",
    );
  }

  async listPrivilegedRoleRequests(
    tenantId?: string | null,
    client?: PoolClient,
  ): Promise<PrivilegedRoleApprovalRequestRecord[]> {
    if (!this.isEnabled()) {
      return Array.from(this.fallbackPrivilegedRoleRequests.values())
        .filter((r) => !tenantId || r.tenantId === tenantId)
        .map((r) => ({ ...r }));
    }

    const result = await this.executeSql(
      `
        SELECT record FROM iam.privileged_role_approval_requests
        WHERE ($1::text IS NULL OR tenant_id = $1::text)
        ORDER BY updated_at DESC
      `,
      [tenantId || null],
      client,
    );

    return result.rows.map((row) =>
      this.parseRecord<PrivilegedRoleApprovalRequestRecord>(
        row.record,
        "iam.privileged_role_approval_requests",
      ),
    );
  }

  async savePrivilegedRoleGrant(
    grant: PrivilegedRoleGrantRecord,
    client?: PoolClient,
  ): Promise<PrivilegedRoleGrantRecord> {
    if (!this.isEnabled()) {
      this.fallbackPrivilegedRoleGrants.set(grant.grantId, { ...grant });
      return { ...grant };
    }

    const result = await this.executeSql(
      `
        INSERT INTO iam.privileged_role_grants (
          grant_id, request_id, tenant_id, realm, target_user_id, target_membership_id,
          role_code, granted_by_principal_id, approval_id, valid_from, valid_to, status,
          created_at, updated_at, record
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb
        )
        ON CONFLICT (grant_id) DO UPDATE SET
          status = EXCLUDED.status,
          updated_at = EXCLUDED.updated_at,
          record = EXCLUDED.record
        RETURNING record
      `,
      [
        grant.grantId,
        grant.requestId || null,
        grant.tenantId || null,
        grant.realm,
        grant.targetUserId,
        grant.targetMembershipId || null,
        grant.roleCode,
        grant.grantedByPrincipalId || null,
        grant.approvalId || null,
        grant.validFrom,
        grant.validTo || null,
        grant.status,
        grant.createdAt,
        grant.updatedAt,
        JSON.stringify(grant),
      ],
      client,
    );

    if (!result.rows[0]?.record) {
      throw new Error(
        "Failed to persist privileged role grant: no row returned",
      );
    }

    return this.parseRecord<PrivilegedRoleGrantRecord>(
      result.rows[0].record,
      "iam.privileged_role_grants",
    );
  }

  async listPrivilegedRoleGrants(
    tenantId?: string | null,
    client?: PoolClient,
  ): Promise<PrivilegedRoleGrantRecord[]> {
    if (!this.isEnabled()) {
      return Array.from(this.fallbackPrivilegedRoleGrants.values())
        .filter((g) => !tenantId || g.tenantId === tenantId)
        .map((g) => ({ ...g }));
    }

    const result = await this.executeSql(
      `
        SELECT record FROM iam.privileged_role_grants
        WHERE ($1::text IS NULL OR tenant_id = $1::text)
        ORDER BY updated_at DESC
      `,
      [tenantId || null],
      client,
    );

    return result.rows.map((row) =>
      this.parseRecord<PrivilegedRoleGrantRecord>(
        row.record,
        "iam.privileged_role_grants",
      ),
    );
  }

  // -------------------------------------------------------------------------
  // BUREAU-R13 agency memberships (realm = 'agency', scope_ref = 'agency:<id>')
  // -------------------------------------------------------------------------

  private agencyMemberSourceRef(agencyId: string, email: string) {
    return `agency_member:${agencyId}:${email.trim().toLowerCase()}`;
  }

  private async principalExists(
    client: PoolClient,
    principalId: string | null,
  ): Promise<string | null> {
    if (!principalId) return null;
    const result = await client.query<{ principal_id: string }>(
      `SELECT principal_id FROM iam.identity_principals WHERE principal_id = $1`,
      [principalId],
    );
    return result.rows[0]?.principal_id ?? null;
  }

  /**
   * Creates (or re-invites) the invited principal, membership, role binding
   * with a required `valid_to`, and a pending invitation in one transaction.
   * An already active member is never silently re-invited.
   */
  async issueAgencyInvitation(input: IssueAgencyInvitationInput): Promise<{
    principal: CanonicalIdentityPrincipalRecord;
    membership: CanonicalIdentityMembershipRecord;
    roleBinding: CanonicalIdentityRoleBindingRecord;
    invitation: CanonicalIdentityInvitationRecord;
  } | null> {
    const now = new Date().toISOString();
    const email = input.email.trim().toLowerCase();
    const sourceRef = this.agencyMemberSourceRef(input.agencyId, email);
    const scopeRef = buildAgencyScopeRef(input.agencyId);
    const invitationId = `invitation_${randomUUID().replace(/-/g, "")}`;
    const buildRecords = (
      existingPrincipal: CanonicalIdentityPrincipalRecord | null,
      existingMembership: CanonicalIdentityMembershipRecord | null,
      existingBinding: CanonicalIdentityRoleBindingRecord | null,
      issuerPrincipalId: string | null,
    ) => {
      // A re-invited principal (e.g. previously deactivated) is reset to the
      // unbound invitation placeholder: the new proof must be accepted again,
      // with a freshly verified (issuer, sub), before any session is issued.
      const principal: CanonicalIdentityPrincipalRecord = existingPrincipal
        ? {
            ...existingPrincipal,
            issuer: AGENCY_INVITATION_ISSUER,
            subject: `${scopeRef}:email:${email}`,
            email,
            emailVerified: false,
            status: "invited",
            updatedAt: now,
          }
        : {
            principalId: `principal_${randomUUID().replace(/-/g, "")}`,
            sourceRef: `${sourceRef}:principal`,
            issuer: AGENCY_INVITATION_ISSUER,
            subject: `${scopeRef}:email:${email}`,
            principalType: "human",
            email,
            emailVerified: false,
            displayName: null,
            status: "invited",
            createdAt: now,
            updatedAt: now,
          };
      const membership: CanonicalIdentityMembershipRecord = {
        membershipId:
          existingMembership?.membershipId ??
          `membership_${randomUUID().replace(/-/g, "")}`,
        sourceRef: `${sourceRef}:membership`,
        principalId: principal.principalId,
        realm: "agency",
        scopeRef,
        tenantId: null,
        partnerId: null,
        status: "invited",
        invitedByPrincipalId: issuerPrincipalId,
        invitationId: null,
        createdAt: existingMembership?.createdAt ?? now,
        updatedAt: now,
      };
      const roleBinding: CanonicalIdentityRoleBindingRecord = {
        roleBindingId:
          existingBinding?.roleBindingId ??
          `role_binding_${randomUUID().replace(/-/g, "")}`,
        sourceRef: `${sourceRef}:role_binding`,
        membershipId: membership.membershipId,
        roleCode: input.roleCode,
        grantedByPrincipalId: issuerPrincipalId,
        approvalId: null,
        validFrom: now,
        validTo: input.accessValidTo,
        createdAt: existingBinding?.createdAt ?? now,
        updatedAt: now,
      };
      const invitation: CanonicalIdentityInvitationRecord = {
        invitationId,
        sourceRef: `agency_invitation:${invitationId}`,
        membershipId: membership.membershipId,
        issuerPrincipalId,
        realm: "agency",
        scopeRef,
        tenantId: null,
        partnerId: null,
        email,
        roleCode: input.roleCode,
        tokenHash: input.tokenHash,
        deliveryStatus: "pending_delivery",
        deliveryId: null,
        expiresAt: input.expiresAt,
        acceptedAt: null,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      return { principal, membership, roleBinding, invitation };
    };

    if (!this.isEnabled()) {
      const membershipId = this.fallbackMembershipSourceRefs.get(
        `${sourceRef}:membership`,
      );
      const existingMembership = membershipId
        ? (this.fallbackMemberships.get(membershipId) ?? null)
        : null;
      if (existingMembership?.status === "active") return null;
      const existingPrincipal = existingMembership
        ? (this.fallbackPrincipals.get(existingMembership.principalId) ?? null)
        : null;
      const bindingId = this.fallbackRoleBindingSourceRefs.get(
        `${sourceRef}:role_binding`,
      );
      const existingBinding = bindingId
        ? (this.fallbackRoleBindings.get(bindingId) ?? null)
        : null;
      const issuer =
        input.issuerPrincipalId &&
        this.fallbackPrincipals.has(input.issuerPrincipalId)
          ? input.issuerPrincipalId
          : null;
      const records = buildRecords(
        existingPrincipal,
        existingMembership,
        existingBinding,
        issuer,
      );
      for (const pending of this.fallbackInvitations.values()) {
        if (
          pending.membershipId === records.membership.membershipId &&
          !pending.acceptedAt &&
          !pending.revokedAt
        ) {
          this.upsertFallbackInvitation({
            ...pending,
            revokedAt: now,
            updatedAt: now,
          });
        }
      }
      const principal = this.upsertFallbackPrincipal(records.principal);
      this.upsertFallbackMembership(records.membership);
      const roleBinding = this.upsertFallbackRoleBinding(records.roleBinding, {
        allowValidFromMutation: true,
      });
      const invitation = this.upsertFallbackInvitation(records.invitation);
      const membership = this.upsertFallbackMembership({
        ...records.membership,
        invitationId: invitation.invitationId,
      });
      return { principal, membership, roleBinding, invitation };
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const membershipRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships WHERE source_ref = $1 FOR UPDATE`,
        [`${sourceRef}:membership`],
      );
      const existingMembership = membershipRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityMembershipRecord>(
            membershipRows.rows[0].record,
            "iam.identity_memberships",
          )
        : null;
      if (existingMembership?.status === "active") {
        await client.query("ROLLBACK");
        return null;
      }
      const principalRows = existingMembership
        ? await client.query<JsonRecordRow>(
            `SELECT record FROM iam.identity_principals WHERE principal_id = $1 FOR UPDATE`,
            [existingMembership.principalId],
          )
        : { rows: [] as JsonRecordRow[] };
      const existingPrincipal = principalRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityPrincipalRecord>(
            principalRows.rows[0].record,
            "iam.identity_principals",
          )
        : null;
      const bindingRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_role_bindings WHERE source_ref = $1 FOR UPDATE`,
        [`${sourceRef}:role_binding`],
      );
      const existingBinding = bindingRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityRoleBindingRecord>(
            bindingRows.rows[0].record,
            "iam.identity_role_bindings",
          )
        : null;
      const issuer = await this.principalExists(
        client,
        input.issuerPrincipalId,
      );
      const records = buildRecords(
        existingPrincipal,
        existingMembership,
        existingBinding,
        issuer,
      );
      if (existingMembership) {
        await client.query(
          `UPDATE iam.identity_invitations
              SET revoked_at = $2::timestamptz,
                  updated_at = $2::timestamptz,
                  record = jsonb_set(jsonb_set(record, '{revokedAt}', to_jsonb($2::text)), '{updatedAt}', to_jsonb($2::text))
            WHERE membership_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
          [existingMembership.membershipId, now],
        );
      }
      const principal = await this.upsertPrincipal(
        client,
        records.principal,
        true,
      );
      await this.upsertMembership(
        client,
        { ...records.membership, principalId: principal.principalId },
        true,
      );
      const roleBinding = await this.upsertRoleBinding(
        client,
        records.roleBinding,
        true,
        { allowValidFromMutation: true },
      );
      const invitation = await this.upsertInvitation(
        client,
        records.invitation,
      );
      const membership = await this.upsertMembership(
        client,
        {
          ...records.membership,
          principalId: principal.principalId,
          invitationId: invitation.invitationId,
        },
        true,
      );
      await client.query("COMMIT");
      return { principal, membership, roleBinding, invitation };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * One transaction owns agency invitation consumption, (issuer, sub)
   * binding and activation. Any failed check (wrong email, wrong agency,
   * revoked/expired/used proof, expired access period, inactive agency or an
   * (issuer, sub) already bound elsewhere) rolls back without consuming it.
   */
  async acceptAgencyOidcInvitation(
    tokenHash: string,
    proof: AgencyOidcProof,
  ): Promise<AgencyMembershipSnapshot | null> {
    const now = new Date().toISOString();
    const nowMs = Date.parse(now);
    if (!proof.issuer || !proof.subject || !proof.email) return null;
    const email = proof.email.trim().toLowerCase();
    const validInvitation = (
      invitation: CanonicalIdentityInvitationRecord | undefined | null,
    ) => {
      const agencyId = parseAgencyScopeRef(invitation?.scopeRef);
      return Boolean(
        invitation &&
        agencyId &&
        invitation.realm === "agency" &&
        !invitation.acceptedAt &&
        !invitation.revokedAt &&
        Date.parse(invitation.expiresAt) > nowMs &&
        invitation.email.toLowerCase() === email &&
        (!proof.agencyId || proof.agencyId === agencyId),
      );
    };
    const validMembership = (
      membership: CanonicalIdentityMembershipRecord | undefined | null,
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      Boolean(
        membership &&
        membership.realm === "agency" &&
        membership.status === "invited" &&
        membership.scopeRef === invitation.scopeRef &&
        membership.membershipId === invitation.membershipId,
      );
    const validPrincipal = (
      principal: CanonicalIdentityPrincipalRecord | undefined | null,
    ) =>
      Boolean(
        principal &&
        principal.status === "invited" &&
        principal.issuer === AGENCY_INVITATION_ISSUER &&
        principal.email?.toLowerCase() === email,
      );
    const hasActiveAccess = (
      bindings: CanonicalIdentityRoleBindingRecord[],
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      bindings.some(
        (binding) =>
          binding.roleCode === invitation.roleCode &&
          Boolean(binding.validTo) &&
          Date.parse(binding.validTo!) > nowMs,
      );

    if (!this.isEnabled()) {
      // No await between the checks and the writes: the offline repository
      // keeps the same one-shot semantics for concurrent consumers.
      const invitation = [...this.fallbackInvitations.values()].find(
        (entry) => entry.tokenHash === tokenHash,
      );
      if (!invitation || !validInvitation(invitation)) return null;
      const membership = this.fallbackMemberships.get(invitation.membershipId);
      const principal =
        membership && this.fallbackPrincipals.get(membership.principalId);
      const bindings = [...this.fallbackRoleBindings.values()].filter(
        (binding) => binding.membershipId === invitation.membershipId,
      );
      if (
        !membership ||
        !validMembership(membership, invitation) ||
        !principal ||
        !validPrincipal(principal) ||
        !hasActiveAccess(bindings, invitation) ||
        [...this.fallbackPrincipals.values()].some(
          (entry) =>
            entry.issuer === proof.issuer && entry.subject === proof.subject,
        )
      )
        return null;
      const activatedPrincipal = this.upsertFallbackPrincipal({
        ...principal,
        issuer: proof.issuer,
        subject: proof.subject,
        status: "active",
        emailVerified: true,
        updatedAt: now,
      });
      const activatedMembership = this.upsertFallbackMembership({
        ...membership,
        status: "active",
        updatedAt: now,
      });
      this.upsertFallbackInvitation({
        ...invitation,
        acceptedAt: now,
        updatedAt: now,
      });
      return {
        principal: activatedPrincipal,
        membership: activatedMembership,
        roleBindings: bindings.map((binding) => ({ ...binding })),
        agencyId: parseAgencyScopeRef(invitation.scopeRef)!,
      };
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const invitationRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_invitations
          WHERE token_hash = $1 AND realm = 'agency'
            AND accepted_at IS NULL AND revoked_at IS NULL
            AND expires_at > $2::timestamptz
          FOR UPDATE`,
        [tokenHash, now],
      );
      const invitation = invitationRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityInvitationRecord>(
            invitationRows.rows[0].record,
            "iam.identity_invitations",
          )
        : null;
      if (!invitation || !validInvitation(invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const agencyId = parseAgencyScopeRef(invitation.scopeRef)!;
      const agencyRows = await client.query<{ status: string }>(
        `SELECT status FROM core.regulatory_agencies WHERE agency_id = $1 FOR SHARE`,
        [agencyId],
      );
      if (agencyRows.rows[0]?.status !== "active") {
        await client.query("ROLLBACK");
        return null;
      }
      const membershipRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships WHERE membership_id = $1 FOR UPDATE`,
        [invitation.membershipId],
      );
      const membership = membershipRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityMembershipRecord>(
            membershipRows.rows[0].record,
            "iam.identity_memberships",
          )
        : null;
      if (!membership || !validMembership(membership, invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const principalRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_principals WHERE principal_id = $1 FOR UPDATE`,
        [membership.principalId],
      );
      const principal = principalRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityPrincipalRecord>(
            principalRows.rows[0].record,
            "iam.identity_principals",
          )
        : null;
      if (!principal || !validPrincipal(principal)) {
        await client.query("ROLLBACK");
        return null;
      }
      const bindingRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_role_bindings WHERE membership_id = $1 FOR UPDATE`,
        [membership.membershipId],
      );
      const bindings = bindingRows.rows.map((row) =>
        this.parseRecord<CanonicalIdentityRoleBindingRecord>(
          row.record,
          "iam.identity_role_bindings",
        ),
      );
      if (!hasActiveAccess(bindings, invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const activatedPrincipal = await this.upsertPrincipal(
        client,
        {
          ...principal,
          issuer: proof.issuer,
          subject: proof.subject,
          status: "active",
          emailVerified: true,
          updatedAt: now,
        },
        true,
      );
      const activatedMembership = await this.upsertMembership(
        client,
        { ...membership, status: "active", updatedAt: now },
        true,
      );
      await this.upsertInvitation(client, {
        ...invitation,
        acceptedAt: now,
        updatedAt: now,
      });
      await client.query("COMMIT");
      return {
        principal: activatedPrincipal,
        membership: activatedMembership,
        roleBindings: bindings,
        agencyId,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      // (issuer, sub) already bound to another principal: full rollback.
      if ((error as { code?: string }).code === "23505") return null;
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Password-branch counterpart of `acceptAgencyOidcInvitation`, locking the
   * same invitation row so a password acceptance and a Google acceptance
   * racing the same agency invitation token can only have one winner
   * (SA/SD §1, §5). `issuer`/`subject` stay at `AGENCY_INVITATION_ISSUER`
   * rather than being rebound, matching the tenant password branch.
   */
  async acceptAgencyInvitationWithPassword(
    tokenHash: string,
    credential: PasswordInvitationCredential,
  ): Promise<AgencyMembershipSnapshot | null> {
    const now = new Date().toISOString();
    const nowMs = Date.parse(now);
    const validInvitation = (
      invitation: CanonicalIdentityInvitationRecord | undefined | null,
    ) => {
      const agencyId = parseAgencyScopeRef(invitation?.scopeRef);
      return Boolean(
        invitation &&
        agencyId &&
        invitation.realm === "agency" &&
        !invitation.acceptedAt &&
        !invitation.revokedAt &&
        Date.parse(invitation.expiresAt) > nowMs,
      );
    };
    const validMembership = (
      membership: CanonicalIdentityMembershipRecord | undefined | null,
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      Boolean(
        membership &&
        membership.realm === "agency" &&
        membership.status === "invited" &&
        membership.scopeRef === invitation.scopeRef &&
        membership.membershipId === invitation.membershipId,
      );
    const validPrincipal = (
      principal: CanonicalIdentityPrincipalRecord | undefined | null,
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      Boolean(
        principal &&
        principal.status === "invited" &&
        principal.issuer === AGENCY_INVITATION_ISSUER &&
        principal.email?.toLowerCase() === invitation.email.toLowerCase(),
      );
    const hasActiveAccess = (
      bindings: CanonicalIdentityRoleBindingRecord[],
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      bindings.some(
        (binding) =>
          binding.roleCode === invitation.roleCode &&
          Boolean(binding.validTo) &&
          Date.parse(binding.validTo!) > nowMs,
      );

    if (!this.isEnabled()) {
      const invitation = [...this.fallbackInvitations.values()].find(
        (entry) => entry.tokenHash === tokenHash,
      );
      if (!invitation || !validInvitation(invitation)) return null;
      const agencyId = parseAgencyScopeRef(invitation.scopeRef)!;
      const membership = this.fallbackMemberships.get(invitation.membershipId);
      const principal =
        membership && this.fallbackPrincipals.get(membership.principalId);
      const bindings = [...this.fallbackRoleBindings.values()].filter(
        (binding) => binding.membershipId === invitation.membershipId,
      );
      if (
        !membership ||
        !validMembership(membership, invitation) ||
        !principal ||
        !validPrincipal(principal, invitation) ||
        !hasActiveAccess(bindings, invitation)
      )
        return null;
      const activatedPrincipal = this.upsertFallbackPrincipal({
        ...principal,
        status: "active",
        emailVerified: true,
        updatedAt: now,
      });
      const activatedMembership = this.upsertFallbackMembership({
        ...membership,
        status: "active",
        updatedAt: now,
      });
      this.upsertFallbackInvitation({
        ...invitation,
        acceptedAt: now,
        updatedAt: now,
      });
      this.fallbackPasswordCredentials.set(principal.principalId, {
        principalId: principal.principalId,
        passwordHash: credential.passwordHash,
        passwordAlgo: credential.passwordAlgo,
        pepperVersion: credential.pepperVersion,
        failedAttempts: 0,
        lockedUntil: null,
        mustChangeAt: null,
        createdAt: now,
        updatedAt: now,
      });
      return {
        principal: activatedPrincipal,
        membership: activatedMembership,
        roleBindings: bindings.map((binding) => ({ ...binding })),
        agencyId,
      };
    }

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const invitationRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_invitations
          WHERE token_hash = $1 AND realm = 'agency'
            AND accepted_at IS NULL AND revoked_at IS NULL
            AND expires_at > $2::timestamptz
          FOR UPDATE`,
        [tokenHash, now],
      );
      const invitation = invitationRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityInvitationRecord>(
            invitationRows.rows[0].record,
            "iam.identity_invitations",
          )
        : null;
      if (!invitation || !validInvitation(invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const agencyId = parseAgencyScopeRef(invitation.scopeRef)!;
      const agencyRows = await client.query<{ status: string }>(
        `SELECT status FROM core.regulatory_agencies WHERE agency_id = $1 FOR SHARE`,
        [agencyId],
      );
      if (agencyRows.rows[0]?.status !== "active") {
        await client.query("ROLLBACK");
        return null;
      }
      const membershipRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships WHERE membership_id = $1 FOR UPDATE`,
        [invitation.membershipId],
      );
      const membership = membershipRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityMembershipRecord>(
            membershipRows.rows[0].record,
            "iam.identity_memberships",
          )
        : null;
      if (!membership || !validMembership(membership, invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const principalRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_principals WHERE principal_id = $1 FOR UPDATE`,
        [membership.principalId],
      );
      const principal = principalRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityPrincipalRecord>(
            principalRows.rows[0].record,
            "iam.identity_principals",
          )
        : null;
      if (!principal || !validPrincipal(principal, invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const bindingRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_role_bindings WHERE membership_id = $1 FOR UPDATE`,
        [membership.membershipId],
      );
      const bindings = bindingRows.rows.map((row) =>
        this.parseRecord<CanonicalIdentityRoleBindingRecord>(
          row.record,
          "iam.identity_role_bindings",
        ),
      );
      if (!hasActiveAccess(bindings, invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const activatedPrincipal = await this.upsertPrincipal(
        client,
        {
          ...principal,
          status: "active",
          emailVerified: true,
          updatedAt: now,
        },
        true,
      );
      const activatedMembership = await this.upsertMembership(
        client,
        { ...membership, status: "active", updatedAt: now },
        true,
      );
      await this.upsertInvitation(client, {
        ...invitation,
        acceptedAt: now,
        updatedAt: now,
      });
      await client.query(
        `INSERT INTO iam.identity_password_credentials (
           principal_id, password_hash, password_algo, pepper_version, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (principal_id) DO UPDATE SET
           password_hash = EXCLUDED.password_hash,
           password_algo = EXCLUDED.password_algo,
           pepper_version = EXCLUDED.pepper_version,
           updated_at = EXCLUDED.updated_at`,
        [
          principal.principalId,
          credential.passwordHash,
          credential.passwordAlgo,
          credential.pepperVersion,
          now,
        ],
      );
      await client.query("COMMIT");
      return {
        principal: activatedPrincipal,
        membership: activatedMembership,
        roleBindings: bindings,
        agencyId,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return null;
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * FLEET-ONB-004 SA/SD §3 (updated per 2026-11-22 product decision,
   * FLEET-REINVITE-SAME-GOOGLE-ACCOUNT-20261122): one transaction owns Fleet
   * invitation consumption, the (issuer, sub) Google binding, the
   * `admin.phase1_partner_user_identity_links` row this (entrySlug, sub)
   * pair creates on first acceptance or re-verifies for the same canonical
   * Fleet member on re-invitation (step 4 -- never through `resolveOrCreate`,
   * see the decision record §3), and activation. Any failed check -- wrong
   * email, wrong entry, revoked/expired/already-used invitation, an
   * inactive fleet partner, an (entrySlug, sub) linked to another principal
   * or non-invitation consent scope, a different Google sub presented for a
   * principal that already holds an original Google link in this entry, or an
   * (issuer, sub) conflict -- rolls back without consuming the invitation
   * or creating a link. V0153 permits one separate verified Google tenant
   * principal. No membership, role or link is inherited from that account.
   *
   * Unlike `acceptAgencyOidcInvitation`'s `hasActiveAccess`, a Fleet role
   * binding's `validTo` may be `null` ("does not expire", SA/SD §2); the
   * check below mirrors `exchangePartnerCallbackSession`/
   * `manageFleetHumanRole`'s existing "validFrom <= now <= validTo-or-unset"
   * rule instead of requiring an explicit future `validTo`.
   */
  async acceptFleetStaffOidcInvitation(
    tokenHash: string,
    proof: FleetOidcProof,
    partnerUserIdentityLinkRepo: FleetStaffIdentityLinkWriter,
  ): Promise<FleetMembershipSnapshot | null> {
    if (!this.isEnabled())
      throw new Error("Canonical Fleet invitation storage is unavailable.");
    const now = new Date().toISOString();
    const nowMs = Date.parse(now);
    if (!proof.issuer || !proof.subject || !proof.email) return null;
    const email = proof.email.trim().toLowerCase();

    const validInvitation = (
      invitation: CanonicalIdentityInvitationRecord | undefined | null,
    ) => {
      const entrySlug = parseFleetScopeRef(invitation?.scopeRef);
      return Boolean(
        invitation &&
        entrySlug &&
        invitation.realm === "partner" &&
        !invitation.acceptedAt &&
        !invitation.revokedAt &&
        Date.parse(invitation.expiresAt) > nowMs &&
        invitation.email.toLowerCase() === email &&
        (!proof.entrySlug || proof.entrySlug === entrySlug),
      );
    };
    const validMembership = (
      membership: CanonicalIdentityMembershipRecord | undefined | null,
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      Boolean(
        membership &&
        membership.realm === "partner" &&
        membership.status === "invited" &&
        membership.scopeRef === invitation.scopeRef &&
        membership.membershipId === invitation.membershipId,
      );
    const validPrincipal = (
      principal: CanonicalIdentityPrincipalRecord | undefined | null,
    ) =>
      Boolean(
        principal &&
        principal.status === "invited" &&
        principal.issuer === FLEET_INVITATION_ISSUER &&
        principal.email?.toLowerCase() === email,
      );
    const hasActiveAccess = (
      entrySlug: string,
      principalId: string,
      bindings: CanonicalIdentityRoleBindingRecord[],
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      bindings.some(
        (binding) =>
          binding.roleCode === invitation.roleCode &&
          binding.sourceRef ===
            buildFleetRoleBindingSourceRef(entrySlug, principalId) &&
          Number.isFinite(Date.parse(binding.validFrom)) &&
          Date.parse(binding.validFrom) <= nowMs &&
          (!binding.validTo ||
            (Number.isFinite(Date.parse(binding.validTo)) &&
              nowMs < Date.parse(binding.validTo))),
      );

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const invitationRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_invitations
          WHERE token_hash = $1 AND realm = 'partner'
            AND accepted_at IS NULL AND revoked_at IS NULL
            AND expires_at > $2::timestamptz
          FOR UPDATE`,
        [tokenHash, now],
      );
      const invitation = invitationRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityInvitationRecord>(
            invitationRows.rows[0].record,
            "iam.identity_invitations",
          )
        : null;
      if (!invitation || !validInvitation(invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const entrySlug = parseFleetScopeRef(invitation.scopeRef)!;
      const fleetPartnerId = invitation.partnerId;
      if (!fleetPartnerId) {
        await client.query("ROLLBACK");
        return null;
      }
      const fleetPartnerRows = await client.query<{ active: boolean }>(
        `SELECT active FROM admin.phase1_fleet_partners WHERE fleet_partner_id = $1 FOR SHARE`,
        [fleetPartnerId],
      );
      if (fleetPartnerRows.rows[0]?.active !== true) {
        await client.query("ROLLBACK");
        return null;
      }
      const membershipRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships WHERE membership_id = $1 FOR UPDATE`,
        [invitation.membershipId],
      );
      const membership = membershipRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityMembershipRecord>(
            membershipRows.rows[0].record,
            "iam.identity_memberships",
          )
        : null;
      if (!membership || !validMembership(membership, invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const principalRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_principals WHERE principal_id = $1 FOR UPDATE`,
        [membership.principalId],
      );
      const principal = principalRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityPrincipalRecord>(
            principalRows.rows[0].record,
            "iam.identity_principals",
          )
        : null;
      if (!principal || !validPrincipal(principal)) {
        await client.query("ROLLBACK");
        return null;
      }
      const bindingRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_role_bindings WHERE membership_id = $1 FOR UPDATE`,
        [membership.membershipId],
      );
      const bindings = bindingRows.rows.map((row) =>
        this.parseRecord<CanonicalIdentityRoleBindingRecord>(
          row.record,
          "iam.identity_role_bindings",
        ),
      );
      if (
        !hasActiveAccess(entrySlug, principal.principalId, bindings, invitation)
      ) {
        await client.query("ROLLBACK");
        return null;
      }
      // SA/SD §3 step 4 (updated per 2026-11-22 product decision): a fresh
      // invitation for the same canonical Fleet member in the same entry may
      // re-verify and reuse that member's own active fleet_staff_invitation
      // link for (entrySlug, sub). Any link belonging to another principal,
      // created for another consentScope (such as a referral handoff), not
      // active, or any attempt to bind a different Google sub when this
      // member already holds an original Google link in this entry, must fail
      // and roll back the whole transaction.
      const link = await partnerUserIdentityLinkRepo.createForInvitedPrincipal(
        entrySlug,
        proof.subject,
        principal.principalId,
        now,
        client,
      );
      if (
        !link ||
        link.drtsPassengerId !== principal.principalId ||
        (link.entrySlug !== undefined && link.entrySlug !== entrySlug) ||
        (link.partnerUserRef !== undefined &&
          link.partnerUserRef !== proof.subject) ||
        (link.status !== undefined && link.status !== "active") ||
        (link.consentScope !== undefined &&
          link.consentScope !== "fleet_staff_invitation")
      ) {
        await client.query("ROLLBACK");
        return null;
      }
      const activatedPrincipal = await this.upsertPrincipal(
        client,
        {
          ...principal,
          issuer: proof.issuer,
          subject: proof.subject,
          status: "active",
          emailVerified: true,
          updatedAt: now,
        },
        true,
      );
      const activatedMembership = await this.upsertMembership(
        client,
        { ...membership, status: "active", updatedAt: now },
        true,
      );
      await this.upsertInvitation(client, {
        ...invitation,
        acceptedAt: now,
        updatedAt: now,
      });
      await client.query("COMMIT");
      return {
        principal: activatedPrincipal,
        membership: activatedMembership,
        roleBindings: bindings,
        entrySlug,
        fleetPartnerId,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      // A second Fleet binding or any other disallowed pairing rolls back.
      if ((error as { code?: string }).code === "23505") return null;
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Password-branch counterpart of `acceptFleetStaffOidcInvitation`,
   * locking the same invitation row so a password acceptance and a Google
   * acceptance racing the same Fleet invitation token can only have one
   * winner (SA/SD §3). `issuer`/`subject` stay at the
   * `FLEET_INVITATION_ISSUER` placeholder -- never rebound, since there is
   * no verified Google `sub` -- and no `partner_user_identity_links` row is
   * created, since that table's semantics are a Google `sub` ->
   * `drtsPassengerId` mapping the password branch has nothing to populate
   * it with (SA/SD §3 password branch).
   */
  async acceptFleetStaffInvitationWithPassword(
    tokenHash: string,
    credential: PasswordInvitationCredential,
  ): Promise<FleetMembershipSnapshot | null> {
    if (!this.isEnabled())
      throw new Error("Canonical Fleet invitation storage is unavailable.");
    const now = new Date().toISOString();
    const nowMs = Date.parse(now);

    const validInvitation = (
      invitation: CanonicalIdentityInvitationRecord | undefined | null,
    ) => {
      const entrySlug = parseFleetScopeRef(invitation?.scopeRef);
      return Boolean(
        invitation &&
        entrySlug &&
        invitation.realm === "partner" &&
        !invitation.acceptedAt &&
        !invitation.revokedAt &&
        Date.parse(invitation.expiresAt) > nowMs,
      );
    };
    const validMembership = (
      membership: CanonicalIdentityMembershipRecord | undefined | null,
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      Boolean(
        membership &&
        membership.realm === "partner" &&
        membership.status === "invited" &&
        membership.scopeRef === invitation.scopeRef &&
        membership.membershipId === invitation.membershipId,
      );
    const validPrincipal = (
      principal: CanonicalIdentityPrincipalRecord | undefined | null,
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      Boolean(
        principal &&
        principal.status === "invited" &&
        principal.issuer === FLEET_INVITATION_ISSUER &&
        principal.email?.toLowerCase() === invitation.email.toLowerCase(),
      );
    const hasActiveAccess = (
      entrySlug: string,
      principalId: string,
      bindings: CanonicalIdentityRoleBindingRecord[],
      invitation: CanonicalIdentityInvitationRecord,
    ) =>
      bindings.some(
        (binding) =>
          binding.roleCode === invitation.roleCode &&
          binding.sourceRef ===
            buildFleetRoleBindingSourceRef(entrySlug, principalId) &&
          Number.isFinite(Date.parse(binding.validFrom)) &&
          Date.parse(binding.validFrom) <= nowMs &&
          (!binding.validTo ||
            (Number.isFinite(Date.parse(binding.validTo)) &&
              nowMs < Date.parse(binding.validTo))),
      );

    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const invitationRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_invitations
          WHERE token_hash = $1 AND realm = 'partner'
            AND accepted_at IS NULL AND revoked_at IS NULL
            AND expires_at > $2::timestamptz
          FOR UPDATE`,
        [tokenHash, now],
      );
      const invitation = invitationRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityInvitationRecord>(
            invitationRows.rows[0].record,
            "iam.identity_invitations",
          )
        : null;
      if (!invitation || !validInvitation(invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const entrySlug = parseFleetScopeRef(invitation.scopeRef)!;
      const fleetPartnerId = invitation.partnerId;
      if (!fleetPartnerId) {
        await client.query("ROLLBACK");
        return null;
      }
      const fleetPartnerRows = await client.query<{ active: boolean }>(
        `SELECT active FROM admin.phase1_fleet_partners WHERE fleet_partner_id = $1 FOR SHARE`,
        [fleetPartnerId],
      );
      if (fleetPartnerRows.rows[0]?.active !== true) {
        await client.query("ROLLBACK");
        return null;
      }
      const membershipRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships WHERE membership_id = $1 FOR UPDATE`,
        [invitation.membershipId],
      );
      const membership = membershipRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityMembershipRecord>(
            membershipRows.rows[0].record,
            "iam.identity_memberships",
          )
        : null;
      if (!membership || !validMembership(membership, invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const principalRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_principals WHERE principal_id = $1 FOR UPDATE`,
        [membership.principalId],
      );
      const principal = principalRows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityPrincipalRecord>(
            principalRows.rows[0].record,
            "iam.identity_principals",
          )
        : null;
      if (!principal || !validPrincipal(principal, invitation)) {
        await client.query("ROLLBACK");
        return null;
      }
      const bindingRows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_role_bindings WHERE membership_id = $1 FOR UPDATE`,
        [membership.membershipId],
      );
      const bindings = bindingRows.rows.map((row) =>
        this.parseRecord<CanonicalIdentityRoleBindingRecord>(
          row.record,
          "iam.identity_role_bindings",
        ),
      );
      if (
        !hasActiveAccess(entrySlug, principal.principalId, bindings, invitation)
      ) {
        await client.query("ROLLBACK");
        return null;
      }
      const activatedPrincipal = await this.upsertPrincipal(
        client,
        {
          ...principal,
          status: "active",
          emailVerified: true,
          updatedAt: now,
        },
        true,
      );
      const activatedMembership = await this.upsertMembership(
        client,
        { ...membership, status: "active", updatedAt: now },
        true,
      );
      await this.upsertInvitation(client, {
        ...invitation,
        acceptedAt: now,
        updatedAt: now,
      });
      await client.query(
        `INSERT INTO iam.identity_password_credentials (
           principal_id, password_hash, password_algo, pepper_version, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (principal_id) DO UPDATE SET
           password_hash = EXCLUDED.password_hash,
           password_algo = EXCLUDED.password_algo,
           pepper_version = EXCLUDED.pepper_version,
           updated_at = EXCLUDED.updated_at`,
        [
          principal.principalId,
          credential.passwordHash,
          credential.passwordAlgo,
          credential.pepperVersion,
          now,
        ],
      );
      await client.query("COMMIT");
      return {
        principal: activatedPrincipal,
        membership: activatedMembership,
        roleBindings: bindings,
        entrySlug,
        fleetPartnerId,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return null;
      throw error;
    } finally {
      client.release();
    }
  }

  /** Active agency membership of a principal plus its role bindings. */
  async findAgencyMembershipForPrincipal(
    principalId: string,
  ): Promise<AgencyMembershipSnapshot | null> {
    const principal = await this.findPrincipalById(principalId);
    if (!principal) return null;
    const memberships = (
      await this.findMembershipsByPrincipalId(principal.principalId)
    ).filter(
      (membership) =>
        membership.realm === "agency" &&
        membership.status === "active" &&
        parseAgencyScopeRef(membership.scopeRef),
    );
    // One verified identity is bound to exactly one agency.
    if (memberships.length !== 1) return null;
    const membership = memberships[0]!;
    return {
      principal,
      membership,
      roleBindings: await this.findRoleBindingsByMembershipId(
        membership.membershipId,
      ),
      agencyId: parseAgencyScopeRef(membership.scopeRef)!,
    };
  }

  async listAgencyMembers(agencyId: string): Promise<
    Array<{
      principal: CanonicalIdentityPrincipalRecord | null;
      membership: CanonicalIdentityMembershipRecord;
      roleBindings: CanonicalIdentityRoleBindingRecord[];
    }>
  > {
    const memberships = await this.listMembershipsByScope(
      buildAgencyScopeRef(agencyId),
      ["agency"],
    );
    return Promise.all(
      memberships.map(async (membership) => ({
        principal: await this.findPrincipalById(membership.principalId),
        membership,
        roleBindings: await this.findRoleBindingsByMembershipId(
          membership.membershipId,
        ),
      })),
    );
  }

  async listAgencyInvitations(
    agencyId: string,
  ): Promise<CanonicalIdentityInvitationRecord[]> {
    const scopeRef = buildAgencyScopeRef(agencyId);
    if (!this.isEnabled()) {
      return [...this.fallbackInvitations.values()]
        .filter(
          (invitation) =>
            invitation.realm === "agency" && invitation.scopeRef === scopeRef,
        )
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .map((invitation) => ({ ...invitation }));
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `SELECT record FROM iam.identity_invitations
        WHERE realm = 'agency' AND scope_ref = $1
        ORDER BY created_at DESC`,
      [scopeRef],
    );
    return result.rows.map((row) =>
      this.parseRecord<CanonicalIdentityInvitationRecord>(
        row.record,
        "iam.identity_invitations",
      ),
    );
  }

  async setAgencyInvitationDeliveryStatus(
    invitationId: string,
    deliveryStatus: "delivered" | "delivery_failed",
  ): Promise<CanonicalIdentityInvitationRecord | null> {
    const now = new Date().toISOString();
    if (!this.isEnabled()) {
      const invitation = this.fallbackInvitations.get(invitationId);
      if (!invitation || invitation.realm !== "agency") return null;
      return this.upsertFallbackInvitation({
        ...invitation,
        deliveryStatus,
        updatedAt: now,
      });
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `UPDATE iam.identity_invitations
          SET delivery_status = $2::text,
              updated_at = $3::timestamptz,
              record = jsonb_set(jsonb_set(record, '{deliveryStatus}', to_jsonb($2::text)), '{updatedAt}', to_jsonb($3::text))
        WHERE invitation_id = $1 AND realm = 'agency'
        RETURNING record`,
      [invitationId, deliveryStatus, now],
    );
    return result.rows[0]?.record
      ? this.parseRecord<CanonicalIdentityInvitationRecord>(
          result.rows[0].record,
          "iam.identity_invitations",
        )
      : null;
  }

  /** Revokes a not-yet-accepted agency invitation of the given agency. */
  async revokeAgencyInvitation(
    agencyId: string,
    invitationId: string,
  ): Promise<CanonicalIdentityInvitationRecord | null> {
    const now = new Date().toISOString();
    const scopeRef = buildAgencyScopeRef(agencyId);
    if (!this.isEnabled()) {
      const invitation = this.fallbackInvitations.get(invitationId);
      if (
        !invitation ||
        invitation.realm !== "agency" ||
        invitation.scopeRef !== scopeRef ||
        invitation.acceptedAt ||
        invitation.revokedAt
      )
        return null;
      return this.upsertFallbackInvitation({
        ...invitation,
        revokedAt: now,
        updatedAt: now,
      });
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `UPDATE iam.identity_invitations
          SET revoked_at = $3::timestamptz,
              updated_at = $3::timestamptz,
              record = jsonb_set(jsonb_set(record, '{revokedAt}', to_jsonb($3::text)), '{updatedAt}', to_jsonb($3::text))
        WHERE invitation_id = $1 AND realm = 'agency' AND scope_ref = $2
          AND accepted_at IS NULL AND revoked_at IS NULL
        RETURNING record`,
      [invitationId, scopeRef, now],
    );
    return result.rows[0]?.record
      ? this.parseRecord<CanonicalIdentityInvitationRecord>(
          result.rows[0].record,
          "iam.identity_invitations",
        )
      : null;
  }

  /**
   * Disables an agency membership, revokes its pending invitations and every
   * active session of the principal in the same transaction.
   */
  async deactivateAgencyMembership(
    agencyId: string,
    membershipId: string,
    revokedByPrincipalId: string | null,
  ): Promise<CanonicalIdentityMembershipRecord | null> {
    const now = new Date().toISOString();
    const scopeRef = buildAgencyScopeRef(agencyId);
    if (!this.isEnabled()) {
      const membership = this.fallbackMemberships.get(membershipId);
      if (
        !membership ||
        membership.realm !== "agency" ||
        membership.scopeRef !== scopeRef
      )
        return null;
      const disabled = this.upsertFallbackMembership({
        ...membership,
        status: "disabled",
        updatedAt: now,
      });
      for (const invitation of this.fallbackInvitations.values()) {
        if (
          invitation.membershipId === membershipId &&
          !invitation.acceptedAt &&
          !invitation.revokedAt
        ) {
          this.upsertFallbackInvitation({
            ...invitation,
            revokedAt: now,
            updatedAt: now,
          });
        }
      }
      await this.revokeAllSessionsForPrincipal(
        membership.principalId,
        "agency_membership_deactivated",
        revokedByPrincipalId ?? undefined,
      );
      return disabled;
    }
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const rows = await client.query<JsonRecordRow>(
        `SELECT record FROM iam.identity_memberships
          WHERE membership_id = $1 AND realm = 'agency' AND scope_ref = $2
          FOR UPDATE`,
        [membershipId, scopeRef],
      );
      const membership = rows.rows[0]?.record
        ? this.parseRecord<CanonicalIdentityMembershipRecord>(
            rows.rows[0].record,
            "iam.identity_memberships",
          )
        : null;
      if (!membership) {
        await client.query("ROLLBACK");
        return null;
      }
      const disabled = await this.upsertMembership(
        client,
        { ...membership, status: "disabled", updatedAt: now },
        true,
      );
      await client.query(
        `UPDATE iam.identity_invitations
            SET revoked_at = $2::timestamptz,
                updated_at = $2::timestamptz,
                record = jsonb_set(jsonb_set(record, '{revokedAt}', to_jsonb($2::text)), '{updatedAt}', to_jsonb($2::text))
          WHERE membership_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
        [membershipId, now],
      );
      await this.revokePrincipalSessionsInTransaction(
        client,
        membership.principalId,
        now,
        "agency_membership_deactivated",
        revokedByPrincipalId,
      );
      await client.query("COMMIT");
      return disabled;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** Only the role binding `valid_to` changes; validity must stay explicit. */
  async updateAgencyAccessPeriod(
    agencyId: string,
    membershipId: string,
    accessValidTo: string,
  ): Promise<CanonicalIdentityRoleBindingRecord[] | null> {
    const membership = await this.findMembershipById(membershipId);
    if (
      !membership ||
      membership.realm !== "agency" ||
      membership.scopeRef !== buildAgencyScopeRef(agencyId)
    )
      return null;
    const now = new Date().toISOString();
    const sourceBindings = (
      await this.findRoleBindingsByMembershipId(membershipId)
    ).filter((binding) => !binding.roleBindingId.startsWith("grant_binding_"));
    if (sourceBindings.length === 0) return null;
    const updated: CanonicalIdentityRoleBindingRecord[] = [];
    for (const binding of sourceBindings) {
      updated.push(
        await this.ensureRoleBindingRecord({
          ...binding,
          validTo: accessValidTo,
          updatedAt: now,
        }),
      );
    }
    return updated;
  }

  /** Revokes every active session of every member of one agency. */
  async revokeAgencySessions(
    agencyId: string,
    reason: string,
    revokedByPrincipalId: string | null,
  ): Promise<number> {
    const memberships = await this.listMembershipsByScope(
      buildAgencyScopeRef(agencyId),
      ["agency"],
    );
    let revoked = 0;
    for (const principalId of new Set(
      memberships.map((membership) => membership.principalId),
    )) {
      revoked += await this.revokeAllSessionsForPrincipal(
        principalId,
        reason,
        revokedByPrincipalId ?? undefined,
      );
    }
    return revoked;
  }

  private async revokePrincipalSessionsInTransaction(
    client: PoolClient,
    principalId: string,
    revokedAt: string,
    reason: string,
    revokedByPrincipalId: string | null,
  ) {
    const result = await client.query<{ session_id: string }>(
      `
        UPDATE iam.identity_sessions
        SET status = 'revoked',
            revoked_at = $2::timestamptz,
            revoked_by_principal_id = $3::text,
            revoke_reason = $4::text,
            updated_at = $2::timestamptz,
            record = jsonb_set(
              jsonb_set(
                jsonb_set(
                  jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"revoked"'::jsonb),
                  '{revokedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
                ),
                '{revokedByPrincipalId}', COALESCE(to_jsonb($3::text), 'null'::jsonb)
              ),
              '{revokeReason}', COALESCE(to_jsonb($4::text), 'null'::jsonb)
            )
        WHERE principal_id = $1::text AND status = 'active'
        RETURNING session_id
      `,
      [principalId, revokedAt, revokedByPrincipalId, reason],
    );
    const sessionIds = result.rows.map((row) => row.session_id);
    if (sessionIds.length > 0) {
      await client.query(
        `
          UPDATE iam.identity_refresh_families
          SET status = 'revoked',
              updated_at = $2::timestamptz,
              record = jsonb_set(
                jsonb_set(COALESCE(record, '{}'::jsonb), '{status}', '"revoked"'::jsonb),
                '{updatedAt}', COALESCE(to_jsonb($2::text), 'null'::jsonb)
              )
          WHERE session_id = ANY($1::text[]) AND status = 'active'
        `,
        [sessionIds, revokedAt],
      );
    }
    return sessionIds.length;
  }
}
