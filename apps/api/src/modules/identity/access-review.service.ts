import { randomUUID } from "node:crypto";

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";

import type { PoolClient } from "pg";
import {
  IAM_FLEET_ROLE_POLICY_DEFINITIONS,
  IAM_TENANT_ROLE_POLICY_DEFINITIONS,
  type AccessReviewCampaignRecord,
  type AccessReviewDecisionErrorCode,
  type AccessReviewEvidenceRecord,
  type AccessReviewItemRecord,
  type AccessReviewItemRemediation,
  type CanonicalIdentityMembershipRecord,
  type CanonicalIdentityRoleBindingRecord,
  type CreateAccessReviewCampaignCommand,
  type IamAccessReviewDecisionCommand,
  type IdentityContext,
  type TenantUserRoleRecord,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import { DatabaseService } from "../../common/db";
import { DEFAULT_ROLE_SCOPES } from "../auth/iap-subject.adapter";
import { SecurityEventsService } from "../security-events/security-events.service";
import { IdentityRepository } from "./identity.repository";
import {
  ADMIN_ROLES,
  governanceLockKey,
  lastAdminProtectionError,
} from "./privileged-role-governance.service";

/** A review decision about one tenant user. */
export interface TenantRoleReviewChange {
  tenantId: string;
  userId: string;
  /** The role put up for review, or null for a membership without a role. */
  reviewedRoleCode: string | null;
  /** The lower role to give, or null to take the access away. */
  reducedRoleCode: string | null;
  /** The person deciding, or null for the overdue sweep. */
  reviewer: IdentityContext | null;
}

export interface TenantRoleReviewPlan {
  before: Pick<TenantUserRoleRecord, "roleCode" | "status">;
  next: TenantUserRoleRecord;
  apply(): Promise<void>;
  /** Runs once the review's transaction is committed. */
  onCommitted(): void;
}

/**
 * Owner of the tenant users. A tenant login takes its role from their table,
 * not from iam.identity_role_bindings, so a review has to change that table in
 * the same transaction. TenantPartnerModule registers it, because that module
 * already depends on this one.
 */
export interface TenantRoleAuthority {
  /** Locks and checks; nothing is written before `apply`. */
  planAccessReviewChange(
    change: TenantRoleReviewChange,
    client?: PoolClient,
  ): Promise<TenantRoleReviewPlan>;
}

export interface AccessReviewCampaignQuery {
  realm?: string | undefined;
  tenantId?: string | undefined;
  status?: string | undefined;
  limit?: number | undefined;
}

export interface AccessReviewEvidenceQuery {
  campaignId?: string | undefined;
  reviewId?: string | undefined;
  actorPrincipalId?: string | undefined;
  targetPrincipalId?: string | undefined;
  tenantId?: string | undefined;
  decision?: string | undefined;
  limit?: number | undefined;
}

type PersistedCampaignRow = {
  campaign_id: string;
  title: string;
  realm: string;
  tenant_id: string | null;
  target_role_family: string | null;
  reviewer_principal_id: string;
  status: string;
  deadline_at: string;
  overdue_policy: string;
  created_at: string;
  updated_at: string;
  record: unknown;
};

type PersistedItemRow = {
  review_id: string;
  campaign_id: string;
  target_principal_id: string;
  membership_id: string | null;
  role_binding_id: string | null;
  tenant_id: string | null;
  role_code: string;
  status: string;
  decision: string | null;
  reduced_role_code: string | null;
  decision_by_principal_id: string | null;
  decided_at: string | null;
  remediated_at: string | null;
  session_revoked: boolean;
  version: number | string;
  created_at: string;
  updated_at: string;
  record: unknown;
};

type PersistedEvidenceRow = {
  evidence_id: string;
  campaign_id: string;
  review_id: string;
  actor_principal_id: string;
  target_principal_id: string;
  tenant_id: string | null;
  decision: string;
  before_state: unknown;
  after_state: unknown;
  session_revoked: boolean;
  reason_code: string;
  reason_text: string | null;
  created_at: string;
  record: unknown;
};

/**
 * Same window as IdentityRepository's privileged-grant check: validFrom is
 * inclusive, validTo is exclusive, and an unparseable bound is not effective.
 */
function isRoleBindingEffective(
  binding: CanonicalIdentityRoleBindingRecord,
  nowMs: number,
): boolean {
  const validFromMs = new Date(binding.validFrom).getTime();
  if (isNaN(validFromMs) || validFromMs > nowMs) return false;

  if (binding.validTo) {
    const validToMs = new Date(binding.validTo).getTime();
    if (isNaN(validToMs) || validToMs <= nowMs) return false;
  }
  return true;
}

// Campaign/API/DB realm is "operations" (V0073 CHECK); membership rows use "ops".
function membershipRealmForCampaign(realm: string): string {
  return realm === "operations" ? "ops" : realm;
}

/**
 * The roles a review may hand out in each realm, with the permissions a login
 * gives them. `ops_observer` is left out on purpose: the workforce login does
 * not accept it, so "reducing" to it would lock the account out.
 */
function assignableRoles(
  membershipRealm: string,
): ReadonlyArray<{ roleCode: string; scopes: readonly string[] }> {
  const workforce = (roleCodes: readonly string[]) =>
    roleCodes.map((roleCode) => ({
      roleCode,
      scopes: DEFAULT_ROLE_SCOPES[roleCode] ?? [],
    }));
  switch (membershipRealm) {
    case "platform":
      return workforce([
        "superadmin",
        "platform_admin",
        "admin",
        "security_admin",
        "viewer",
      ]);
    case "ops":
      return workforce(["ops_user", "operator"]);
    case "tenant":
      return IAM_TENANT_ROLE_POLICY_DEFINITIONS;
    case "partner":
      return IAM_FLEET_ROLE_POLICY_DEFINITIONS;
    default:
      return [];
  }
}

/** Roles of the same realm whose permissions are a strict subset. */
function reducibleRoleCodes(
  membershipRealm: string,
  roleCode: string,
): string[] {
  const roles = assignableRoles(membershipRealm);
  const current = roles.find((role) => role.roleCode === roleCode);
  if (!current) return [];
  const held = new Set(current.scopes);
  return roles
    .filter(({ scopes }) => {
      const lower = new Set(scopes);
      return (
        lower.size > 0 &&
        lower.size < held.size &&
        [...lower].every((scope) => held.has(scope))
      );
    })
    .map((role) => role.roleCode);
}

/** `admin` is the older name of platform_admin and signs in with its scopes. */
const PROTECTED_ADMIN_ROLE_CODES = [...ADMIN_ROLES, "admin"];

// google-workload-identity.adapter.ts writes this prefix, and re-opens these
// roles from the environment's registry on every authentication.
const ENVIRONMENT_MANAGED_SOURCE_PREFIX = "google_workload_identity:";

function isEnvironmentManaged(
  membership: { sourceRef: string | null },
  binding: { sourceRef: string | null } | undefined,
): boolean {
  return [membership, binding].some((entry) =>
    entry?.sourceRef?.startsWith(ENVIRONMENT_MANAGED_SOURCE_PREFIX),
  );
}

function hasEnded(
  binding: CanonicalIdentityRoleBindingRecord,
  nowMs: number,
): boolean {
  return Boolean(binding.validTo) && Date.parse(binding.validTo!) <= nowMs;
}

function decisionError(
  status: number,
  code: AccessReviewDecisionErrorCode,
  message: string,
  item: AccessReviewItemRecord,
): ApiRequestError {
  return new ApiRequestError(status, code, message, {
    reviewId: item.reviewId,
    roleCode: item.roleCode,
  });
}

const roleChanged = (item: AccessReviewItemRecord) =>
  decisionError(
    409,
    "ACCESS_REVIEW_ROLE_CHANGED",
    "The account's role is no longer the one put up for review. Start a new review for its current role.",
    item,
  );

type ReviewedRoleChange =
  | { kind: "remove" }
  | { kind: "reduce"; roleCode: string };

interface RemediationOutcome {
  changedAt: string;
  /** What the change replaced, for the evidence: ids and codes, never PII. */
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  onCommitted: () => void;
}

@Injectable()
export class AccessReviewService {
  private readonly logger = new Logger(AccessReviewService.name);

  private readonly fallbackCampaigns = new Map<
    string,
    AccessReviewCampaignRecord
  >();
  private readonly fallbackItems = new Map<string, AccessReviewItemRecord>();
  private readonly fallbackEvidence = new Map<
    string,
    AccessReviewEvidenceRecord
  >();

  private tenantRoleAuthority: TenantRoleAuthority | null = null;

  constructor(
    private readonly identityRepository: IdentityRepository,
    @Optional() private readonly databaseService?: DatabaseService,
    @Optional() private readonly securityEventsService?: SecurityEventsService,
  ) {}

  registerTenantRoleAuthority(authority: TenantRoleAuthority): void {
    this.tenantRoleAuthority = authority;
  }

  private isEnabled(): boolean {
    return this.databaseService?.isEnabled() ?? false;
  }

  /**
   * Enforce tenant boundary rules.
   * If targetTenantId is specified, actor cannot mutate/view across tenants unless actor is platform admin.
   */
  private checkTenantBoundary(
    actor: IdentityContext | null,
    targetTenantId?: string | null,
  ): void {
    if (!actor) {
      return;
    }
    if (actor.realm === "platform" || !targetTenantId) {
      return;
    }
    if (actor.tenantId && actor.tenantId !== targetTenantId) {
      throw new ForbiddenException(
        `Cross-tenant access review operation denied. Actor tenant (${actor.tenantId}) does not match target tenant (${targetTenantId}).`,
      );
    }
  }

  private loadScopeFromMemory(realm: string, tenantId: string | null) {
    const scopedMemberships = this.identityRepository
      .listMemberships()
      .filter(
        (m) =>
          m.realm === membershipRealmForCampaign(realm) &&
          (!tenantId || m.tenantId === tenantId) &&
          m.status === "active",
      );
    return {
      scopedMemberships,
      roleBindings: this.identityRepository.listRoleBindings(),
    };
  }

  private async loadScopeFromDatabase(
    realm: string,
    tenantId: string | null,
  ): Promise<{
    scopedMemberships: Array<{
      membershipId: string;
      principalId: string;
      tenantId: string | null;
    }>;
    roleBindings: CanonicalIdentityRoleBindingRecord[];
  }> {
    const membershipResult = await this.databaseService!.query<{
      membership_id: string;
      principal_id: string;
      tenant_id: string | null;
    }>(
      `
        SELECT membership_id, principal_id, tenant_id
        FROM iam.identity_memberships
        WHERE realm = $1
          AND membership_status = 'active'
          AND ($2::text IS NULL OR tenant_id = $2)
        ORDER BY created_at, membership_id
      `,
      [membershipRealmForCampaign(realm), tenantId],
    );
    const scopedMemberships = membershipResult.rows.map((row) => ({
      membershipId: row.membership_id,
      principalId: row.principal_id,
      tenantId: row.tenant_id,
    }));
    if (scopedMemberships.length === 0) {
      return { scopedMemberships, roleBindings: [] };
    }
    const bindingResult = await this.databaseService!.query<{
      role_binding_id: string;
      membership_id: string;
      role_code: string;
      valid_from: Date | string;
      valid_to: Date | string | null;
    }>(
      `
        SELECT role_binding_id, membership_id, role_code, valid_from, valid_to
        FROM iam.identity_role_bindings
        WHERE membership_id = ANY($1::text[])
        ORDER BY created_at, role_binding_id
      `,
      [scopedMemberships.map((m) => m.membershipId)],
    );
    const iso = (v: Date | string) => new Date(v).toISOString();
    const roleBindings = bindingResult.rows.map(
      (row) =>
        ({
          roleBindingId: row.role_binding_id,
          membershipId: row.membership_id,
          roleCode: row.role_code,
          validFrom: iso(row.valid_from),
          validTo: row.valid_to ? iso(row.valid_to) : null,
        }) as unknown as CanonicalIdentityRoleBindingRecord,
    );
    return { scopedMemberships, roleBindings };
  }

  async createCampaign(
    command: CreateAccessReviewCampaignCommand,
    actor: IdentityContext | null,
  ): Promise<{
    campaign: AccessReviewCampaignRecord;
    items: AccessReviewItemRecord[];
  }> {
    const tenantId = command.tenantId || (actor?.tenantId ?? null);
    this.checkTenantBoundary(actor, tenantId);

    if (command.realm === "tenant" && !tenantId) {
      throw new ConflictException(
        "Tenant access review campaigns require a tenant boundary.",
      );
    }

    const now = new Date().toISOString();
    const nowMs = Date.parse(now);
    const campaignId = `arc_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    const campaign: AccessReviewCampaignRecord = {
      campaignId,
      title: command.title,
      realm: command.realm,
      tenantId: tenantId || null,
      targetRoleFamily: command.targetRoleFamily || null,
      reviewerPrincipalId: command.reviewerPrincipalId,
      status: "active",
      deadlineAt: command.deadlineAt,
      overduePolicy: command.overduePolicy || "alert_only",
      createdAt: now,
      updatedAt: now,
    };

    // Auto-populate campaign items from in-scope active memberships and
    // their effective role bindings. With a database the iam.* tables are the
    // source of truth (the repository's in-memory maps are not written then).
    const items: AccessReviewItemRecord[] = [];
    const { scopedMemberships, roleBindings } = this.isEnabled()
      ? await this.loadScopeFromDatabase(command.realm, tenantId)
      : this.loadScopeFromMemory(command.realm, tenantId);

    if (scopedMemberships.length > 0) {
      for (const m of scopedMemberships) {
        const effectiveBindings = roleBindings.filter(
          (b) =>
            b.membershipId === m.membershipId &&
            isRoleBindingEffective(b, nowMs),
        );
        const reviewedRoles =
          effectiveBindings.length > 0
            ? effectiveBindings.map(({ roleBindingId, roleCode }) => ({
                roleBindingId,
                roleCode,
              }))
            : [{ roleBindingId: null, roleCode: "member" }];
        for (const { roleBindingId, roleCode } of reviewedRoles) {
          const reviewId = `ar_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
          items.push({
            reviewId,
            campaignId,
            targetPrincipalId: m.principalId,
            membershipId: m.membershipId,
            roleBindingId,
            tenantId: m.tenantId || tenantId || null,
            roleCode,
            status: "pending",
            sessionRevoked: false,
            version: 1,
            createdAt: now,
            updatedAt: now,
          });
        }
      }
    }
    // No in-scope memberships: zero items. Never fall back to listing every
    // principal (that would reach accounts outside the campaign scope).

    if (!this.isEnabled()) {
      this.fallbackCampaigns.set(campaignId, campaign);
      for (const item of items) {
        this.fallbackItems.set(item.reviewId, item);
      }
    } else {
      const client = await this.databaseService!.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `
            INSERT INTO iam.access_review_campaigns (
              campaign_id, title, realm, tenant_id, target_role_family,
              reviewer_principal_id, status, deadline_at, overdue_policy,
              created_at, updated_at, record
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          `,
          [
            campaign.campaignId,
            campaign.title,
            campaign.realm,
            campaign.tenantId,
            campaign.targetRoleFamily,
            campaign.reviewerPrincipalId,
            campaign.status,
            campaign.deadlineAt,
            campaign.overduePolicy,
            campaign.createdAt,
            campaign.updatedAt,
            JSON.stringify(campaign),
          ],
        );

        for (const item of items) {
          await client.query(
            `
              INSERT INTO iam.access_review_items (
                review_id, campaign_id, target_principal_id, membership_id,
                role_binding_id, tenant_id, role_code, status, session_revoked,
                version, created_at, updated_at, record
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
            `,
            [
              item.reviewId,
              item.campaignId,
              item.targetPrincipalId,
              item.membershipId,
              item.roleBindingId,
              item.tenantId,
              item.roleCode,
              item.status,
              item.sessionRevoked,
              item.version,
              item.createdAt,
              item.updatedAt,
              JSON.stringify(item),
            ],
          );
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    }

    if (this.securityEventsService) {
      this.securityEventsService.recordEvent({
        eventType: "access_review.campaign_created",
        eventFamily: "policy",
        outcome: "success",
        severity: "medium",
        actorId: actor?.actorId || "system",
        actorType: actor?.actorType || "platform_admin",
        realm: actor?.realm || "platform",
        tenantId: actor?.tenantId ?? null,
        partnerId: null,
        targetType: "access_review_campaign",
        targetId: campaignId,
        subjectId: null,
        sessionId: null,
        tokenId: null,
        authMethods: [],
        sourceIp: null,
        userAgent: null,
        requestId: null,
        traceId: null,
        reasonCode: "CAMPAIGN_CREATION",
        approvalId: null,
      });
    }

    return {
      campaign,
      items: await this.withRemediation(items, campaign.realm),
    };
  }

  async getCampaign(
    campaignId: string,
    actor: IdentityContext | null,
  ): Promise<{
    campaign: AccessReviewCampaignRecord;
    items: AccessReviewItemRecord[];
  }> {
    let campaign: AccessReviewCampaignRecord | null = null;
    let items: AccessReviewItemRecord[] = [];

    if (!this.isEnabled()) {
      campaign = this.fallbackCampaigns.get(campaignId) || null;
      if (campaign) {
        items = Array.from(this.fallbackItems.values()).filter(
          (i) => i.campaignId === campaignId,
        );
      }
    } else {
      const client = await this.databaseService!.connect();
      try {
        const campRes = await client.query<PersistedCampaignRow>(
          `SELECT * FROM iam.access_review_campaigns WHERE campaign_id = $1`,
          [campaignId],
        );
        const row = campRes.rows[0];
        if (row) {
          campaign = this.toCampaign(row);
          const itemsRes = await client.query<PersistedItemRow>(
            `SELECT * FROM iam.access_review_items WHERE campaign_id = $1 ORDER BY created_at, review_id`,
            [campaignId],
          );
          items = itemsRes.rows.map((itemRow) => this.toItem(itemRow));
        }
      } finally {
        client.release();
      }
    }

    if (!campaign) {
      throw new NotFoundException(
        `Access review campaign with id ${campaignId} not found.`,
      );
    }

    this.checkTenantBoundary(actor, campaign.tenantId);

    return {
      campaign,
      items: await this.withRemediation(items, campaign.realm),
    };
  }

  private toCampaign(row: PersistedCampaignRow): AccessReviewCampaignRecord {
    const record = (row.record as AccessReviewCampaignRecord) || {
      campaignId: row.campaign_id,
      title: row.title,
      realm: row.realm as any,
      tenantId: row.tenant_id,
      targetRoleFamily: row.target_role_family,
      reviewerPrincipalId: row.reviewer_principal_id,
      status: row.status as any,
      deadlineAt: row.deadline_at,
      overduePolicy: row.overdue_policy as any,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    // The columns decide what the sweep and the lists select. Records written
    // before campaigns kept both in step still say "active".
    return { ...record, status: row.status as any };
  }

  private toItem(row: PersistedItemRow): AccessReviewItemRecord {
    const record = (row.record as AccessReviewItemRecord) || {
      reviewId: row.review_id,
      campaignId: row.campaign_id,
      targetPrincipalId: row.target_principal_id,
      membershipId: row.membership_id,
      roleBindingId: row.role_binding_id,
      tenantId: row.tenant_id,
      roleCode: row.role_code,
      decision: row.decision as any,
      reducedRoleCode: row.reduced_role_code,
      decisionByPrincipalId: row.decision_by_principal_id,
      decidedAt: row.decided_at,
      remediatedAt: row.remediated_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    return {
      ...record,
      status: row.status as any,
      sessionRevoked: row.session_revoked,
      version: Number(row.version),
    };
  }

  /** Adds what a reviewer can do with each item, from the current roles. */
  private async withRemediation(
    items: readonly AccessReviewItemRecord[],
    campaignRealm: string,
  ): Promise<AccessReviewItemRecord[]> {
    const membershipRealm = membershipRealmForCampaign(campaignRealm);
    const membershipIds = items.flatMap((item) => item.membershipId ?? []);
    const bindingIds = items.flatMap((item) => item.roleBindingId ?? []);
    const bindings = new Map<string, CanonicalIdentityRoleBindingRecord>();
    const memberships = new Map<string, { sourceRef: string | null }>();
    if (!this.isEnabled()) {
      for (const binding of this.identityRepository.listRoleBindings())
        bindings.set(binding.roleBindingId, binding);
      for (const membership of this.identityRepository.listMemberships())
        memberships.set(membership.membershipId, membership);
    } else if (items.length > 0) {
      const [bindingRows, membershipRows] = await Promise.all([
        this.databaseService!.query<{
          record: CanonicalIdentityRoleBindingRecord;
        }>(
          `SELECT record FROM iam.identity_role_bindings WHERE role_binding_id = ANY($1::text[])`,
          [bindingIds],
        ),
        this.databaseService!.query<{
          membership_id: string;
          source_ref: string | null;
        }>(
          `SELECT membership_id, source_ref FROM iam.identity_memberships WHERE membership_id = ANY($1::text[])`,
          [membershipIds],
        ),
      ]);
      for (const { record } of bindingRows.rows)
        bindings.set(record.roleBindingId, record);
      for (const row of membershipRows.rows)
        memberships.set(row.membership_id, { sourceRef: row.source_ref });
    }

    return items.map((item) => ({
      ...item,
      remediation: this.describeRemediation(
        item,
        membershipRealm,
        memberships.get(item.membershipId ?? ""),
        bindings.get(item.roleBindingId ?? ""),
      ),
    }));
  }

  private describeRemediation(
    item: AccessReviewItemRecord,
    membershipRealm: string,
    membership: { sourceRef: string | null } | undefined,
    binding: CanonicalIdentityRoleBindingRecord | undefined,
  ): AccessReviewItemRemediation {
    const blocked = (
      reason: NonNullable<AccessReviewItemRemediation["reduceBlockedReason"]>,
      canRemove = false,
    ): AccessReviewItemRemediation => ({
      removeBlockedReason: canRemove ? null : reason,
      reducibleRoleCodes: [],
      reduceBlockedReason: reason,
    });
    if (item.status === "removed" || item.status === "reduced")
      return blocked("already_remediated");
    if (!membership) return blocked("role_changed");
    if (isEnvironmentManaged(membership, binding))
      return blocked("environment_managed");
    if (!item.roleBindingId) return blocked("no_role_binding", true);
    if (!binding || binding.roleCode !== item.roleCode)
      return blocked("role_changed");
    if (hasEnded(binding, Date.now())) return blocked("role_ended", true);
    const roleCodes = reducibleRoleCodes(membershipRealm, binding.roleCode);
    return roleCodes.length > 0
      ? {
          removeBlockedReason: null,
          reducibleRoleCodes: roleCodes,
          reduceBlockedReason: null,
        }
      : blocked("no_lower_role", true);
  }

  async listCampaigns(
    query: AccessReviewCampaignQuery,
    actor: IdentityContext | null,
  ): Promise<AccessReviewCampaignRecord[]> {
    const tenantId = query.tenantId || (actor?.tenantId ?? undefined);
    if (tenantId) {
      this.checkTenantBoundary(actor, tenantId);
    }

    if (!this.isEnabled()) {
      let list = Array.from(this.fallbackCampaigns.values());
      if (tenantId) {
        list = list.filter((c) => c.tenantId === tenantId);
      }
      if (query.realm) {
        list = list.filter((c) => c.realm === query.realm);
      }
      if (query.status) {
        list = list.filter((c) => c.status === query.status);
      }
      if (query.limit) {
        list = list.slice(0, query.limit);
      }
      return list;
    }

    const client = await this.databaseService!.connect();
    try {
      const conditions: string[] = [];
      const values: unknown[] = [];
      let idx = 1;

      if (tenantId) {
        conditions.push(`tenant_id = $${idx++}`);
        values.push(tenantId);
      }
      if (query.realm) {
        conditions.push(`realm = $${idx++}`);
        values.push(query.realm);
      }
      if (query.status) {
        conditions.push(`status = $${idx++}`);
        values.push(query.status);
      }

      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const limitClause = query.limit ? `LIMIT ${Number(query.limit)}` : "";

      const res = await client.query<PersistedCampaignRow>(
        `SELECT * FROM iam.access_review_campaigns ${whereClause} ORDER BY created_at DESC ${limitClause}`,
        values,
      );

      return res.rows.map((row) => this.toCampaign(row));
    } finally {
      client.release();
    }
  }

  /**
   * Decides one item. The role change, the sign-out, the item and its evidence
   * commit together or not at all.
   */
  async decideReviewItem(
    reviewId: string,
    command: IamAccessReviewDecisionCommand,
    actor: IdentityContext | null,
  ): Promise<{
    item: AccessReviewItemRecord;
    evidence: AccessReviewEvidenceRecord;
  }> {
    const { item, evidence, onCommitted } = await this.inTransaction(
      async (client) => {
        const loaded = await this.loadForDecision(reviewId, client);
        if (!loaded) {
          throw new NotFoundException(
            `Access review item with id ${reviewId} not found.`,
          );
        }
        const { item, campaign } = loaded;

        // Tenant Boundary check
        this.checkTenantBoundary(actor, item.tenantId);

        if (actor?.actorId !== campaign?.reviewerPrincipalId) {
          throw new ForbiddenException(
            "Only the campaign's assigned reviewer may certify or remediate an access review item.",
          );
        }

        // Concurrency version check
        if (command.mutation.expectedVersion !== item.version) {
          throw new ConflictException(
            `Concurrency conflict: item version is ${item.version}, expected ${command.mutation.expectedVersion}.`,
          );
        }

        if (item.status === "removed" || item.status === "reduced") {
          throw decisionError(
            409,
            "ACCESS_REVIEW_ALREADY_REMEDIATED",
            `This item was already ${item.status}. Start a new review to change the account again.`,
            item,
          );
        }

        const change = this.parseRoleChange(item, command);
        const actorId = actor?.actorId || "reviewer";
        const outcome = change
          ? await this.applyRoleChange(
              {
                item,
                campaignRealm: campaign!.realm,
                change,
                reviewer: actor,
                sessionRevokeReason: `ACCESS_REVIEW_REVOCATION:${command.mutation.reasonCode}`,
              },
              client,
            )
          : null;
        const now = outcome?.changedAt ?? new Date().toISOString();

        const updatedItem: AccessReviewItemRecord = {
          ...item,
          status: change
            ? change.kind === "reduce"
              ? "reduced"
              : "removed"
            : command.decision === "defer"
              ? "pending"
              : "certified",
          decision: command.decision,
          reducedRoleCode:
            change?.kind === "reduce"
              ? change.roleCode
              : (item.reducedRoleCode ?? null),
          decisionByPrincipalId: actorId,
          decidedAt: now,
          remediatedAt: (change ? now : item.remediatedAt) ?? null,
          sessionRevoked: item.sessionRevoked || change !== null,
          version: item.version + 1,
          updatedAt: now,
        };
        const evidence: AccessReviewEvidenceRecord = {
          evidenceId: `evd_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          campaignId: item.campaignId,
          reviewId: item.reviewId,
          actorPrincipalId: actorId,
          targetPrincipalId: item.targetPrincipalId,
          tenantId: item.tenantId ?? null,
          decision: command.decision,
          beforeState: {
            status: item.status,
            decision: item.decision,
            roleCode: item.roleCode,
            sessionRevoked: item.sessionRevoked,
            ...outcome?.before,
          },
          afterState: {
            status: updatedItem.status,
            decision: updatedItem.decision,
            roleCode: updatedItem.roleCode,
            reducedRoleCode: updatedItem.reducedRoleCode,
            sessionRevoked: updatedItem.sessionRevoked,
            ...outcome?.after,
          },
          sessionRevoked: updatedItem.sessionRevoked,
          reasonCode: command.mutation.reasonCode,
          reasonText: command.mutation.note ?? null,
          createdAt: now,
        };
        await this.saveItem(updatedItem, client);
        await this.saveEvidence(evidence, client);
        await this.completeCampaignIfDecided(item.campaignId, now, client);
        return {
          item: updatedItem,
          evidence,
          onCommitted: outcome?.onCommitted,
        };
      },
    );

    onCommitted?.();
    if (this.securityEventsService) {
      this.securityEventsService.recordEvent({
        eventType: "access_review.decision_made",
        eventFamily: "policy",
        outcome: "success",
        severity: "medium",
        actorId: actor?.actorId || "reviewer",
        actorType: actor?.actorType || "platform_admin",
        realm: actor?.realm || "platform",
        tenantId: actor?.tenantId ?? null,
        partnerId: null,
        targetType: "access_review_item",
        targetId: reviewId,
        subjectId: null,
        sessionId: null,
        tokenId: null,
        authMethods: [],
        sourceIp: null,
        userAgent: null,
        requestId: null,
        traceId: null,
        reasonCode: command.mutation.reasonCode,
        approvalId: null,
      });
    }

    return { item, evidence };
  }

  /** The role change a decision asks for; null when the role stays. */
  private parseRoleChange(
    item: AccessReviewItemRecord,
    command: IamAccessReviewDecisionCommand,
  ): ReviewedRoleChange | null {
    switch (command.decision) {
      case "certify":
      case "defer":
        return null;
      case "remove":
      case "revoke":
        return { kind: "remove" };
      case "reduce": {
        const roleCode = command.reducedRoleCode?.trim();
        if (!roleCode) {
          throw decisionError(
            400,
            "ACCESS_REVIEW_REDUCED_ROLE_REQUIRED",
            "Choose the lower role this account should have.",
            item,
          );
        }
        return { kind: "reduce", roleCode };
      }
      default:
        throw decisionError(
          400,
          "ACCESS_REVIEW_DECISION_INVALID",
          "The decision must be certify, reduce, remove, revoke or defer.",
          item,
        );
    }
  }

  /**
   * Takes the reviewed role away, or replaces it with a lower one, and signs
   * the account out. Shared by reviewer decisions and the overdue sweep.
   *
   * Every refusal is thrown before the first write, so nothing is half done
   * without a database either. With one, `client` is the caller's transaction.
   * Locks: governance lock, tenant users, then the identity rows.
   */
  private async applyRoleChange(
    input: {
      item: AccessReviewItemRecord;
      campaignRealm: string;
      change: ReviewedRoleChange;
      /** null for the overdue sweep. */
      reviewer: IdentityContext | null;
      sessionRevokeReason: string;
    },
    client: PoolClient | undefined,
  ): Promise<RemediationOutcome> {
    const { item, change, reviewer } = input;
    const repository = this.identityRepository;
    const tenantId = item.tenantId ?? null;
    if (client) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        governanceLockKey(tenantId),
      ]);
    }

    const membershipId = item.membershipId;
    const listed = membershipId
      ? await repository.findMembershipById(membershipId, client)
      : null;
    if (!membershipId || !listed) throw roleChanged(item);
    const listedBinding = (
      await repository.findRoleBindingsByMembershipId(membershipId, client)
    ).find((binding) => binding.roleBindingId === item.roleBindingId);

    if (isEnvironmentManaged(listed, listedBinding)) {
      throw decisionError(
        409,
        "ACCESS_REVIEW_ENVIRONMENT_MANAGED",
        "This service account's role is set in the deployment environment and would return at its next sign-in. Change WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS in the environment configuration instead.",
        item,
      );
    }
    if (
      change.kind === "reduce" &&
      !(
        item.roleBindingId &&
        reducibleRoleCodes(
          membershipRealmForCampaign(input.campaignRealm),
          item.roleCode,
        ).includes(change.roleCode)
      )
    ) {
      throw decisionError(
        422,
        "ACCESS_REVIEW_REDUCED_ROLE_NOT_ALLOWED",
        "The new role must belong to the same realm and have strictly fewer permissions than the reviewed role.",
        item,
      );
    }

    const tenantPlan = await this.planTenantChange(
      item,
      change,
      reviewer,
      listed,
      listedBinding,
      client,
    );

    const account = await repository.lockAccountForRoleChange(
      membershipId,
      client,
    );
    if (!account) throw roleChanged(item);
    // Read the clock only after the last wait for a lock. An earlier time would
    // still see a role as valid that another decision ended while we waited.
    const at = new Date().toISOString();
    const nowMs = Date.parse(at);
    const { membership, roleBindings } = account;
    const binding = roleBindings.find(
      (candidate) => candidate.roleBindingId === item.roleBindingId,
    );
    const alreadyEnded = binding ? hasEnded(binding, nowMs) : false;
    if (
      item.roleBindingId
        ? !binding ||
          binding.roleCode !== item.roleCode ||
          (alreadyEnded && change.kind === "reduce")
        : // The account got a role after it was listed without one. Nobody
          // reviewed that role, so the membership may not be disabled over it.
          roleBindings.some((candidate) =>
            isRoleBindingEffective(candidate, nowMs),
          )
    ) {
      throw roleChanged(item);
    }

    // A temporary grant of the same role would keep handing it out. Without a
    // role under review the whole membership goes, and with it every grant.
    const activeGrants =
      await repository.findActivePrivilegedGrantsForMembership(
        membershipId,
        nowMs,
        client,
      );
    const lostGrants = binding
      ? activeGrants.filter((grant) => grant.roleCode === binding.roleCode)
      : activeGrants;
    const losesAdminRole = [
      ...(binding && !alreadyEnded ? [binding.roleCode] : []),
      ...lostGrants.map((grant) => grant.roleCode),
    ].some((roleCode) => PROTECTED_ADMIN_ROLE_CODES.includes(roleCode));
    // The tenant plan already applied the tenant's own last-admin rule.
    if (
      losesAdminRole &&
      !tenantPlan &&
      ["platform", "tenant"].includes(membership.realm) &&
      (await repository.countRemainingAdmins(
        {
          realm: membership.realm,
          tenantId: membership.tenantId ?? null,
          adminRoleCodes: PROTECTED_ADMIN_ROLE_CODES,
          excludedRoleBindingId: binding?.roleBindingId ?? "",
          excludedGrantIds: lostGrants.map((grant) => grant.grantId),
          at,
        },
        client,
      )) === 0
    ) {
      throw lastAdminProtectionError({
        tenantId,
        targetPrincipalId: item.targetPrincipalId,
        roleCode: item.roleCode,
      });
    }

    // --- writes start here ---
    await tenantPlan?.apply();
    if (tenantPlan && change.kind === "remove")
      await repository.syncLegacyTenantUserRole(tenantPlan.next, client);
    // The mirror copies the tenant user's timestamp; see endRoleBinding.
    const notBefore = tenantPlan
      ? { notBefore: tenantPlan.next.updatedAt }
      : {};
    const reviewerPrincipalId = reviewer?.actorId ?? null;

    const roleSummary = (role: CanonicalIdentityRoleBindingRecord) => ({
      roleBindingId: role.roleBindingId,
      roleCode: role.roleCode,
      validFrom: role.validFrom,
      validTo: role.validTo,
    });
    const roleAfter: Record<string, unknown> = {};
    if (!binding) {
      await repository.disableMembership(
        (await repository.findMembershipById(membershipId, client)) ??
          membership,
        { disabledAt: at, ...notBefore },
        client,
      );
    } else if (change.kind === "reduce") {
      const { ended, created } = await repository.replaceRoleBinding(
        binding,
        {
          roleCode: change.roleCode,
          grantedByPrincipalId: reviewerPrincipalId,
          supersededSourceRef: `access_review_superseded:${item.reviewId}`,
          changedAt: at,
          ...notBefore,
        },
        client,
      );
      roleAfter.role = roleSummary(created);
      roleAfter.endedRole = roleSummary(ended);
    } else {
      roleAfter.role = roleSummary(
        alreadyEnded
          ? binding
          : await repository.endRoleBinding(
              binding,
              { endedAt: at, ...notBefore },
              client,
            ),
      );
      if (alreadyEnded) roleAfter.roleHadAlreadyEnded = true;
    }
    const endedGrants = binding ? lostGrants : [];
    for (const grant of endedGrants)
      await repository.savePrivilegedRoleGrant(
        { ...grant, status: "removed", updatedAt: at },
        client,
      );
    await repository.revokePendingInvitations(membershipId, at, client);

    // Tenant sessions can carry either id of the same person.
    const signedInAs = new Set([
      item.targetPrincipalId,
      ...(tenantPlan ? [tenantPlan.next.userId] : []),
    ]);
    let revokedSessions = 0;
    for (const principalId of signedInAs)
      revokedSessions += await repository.revokeSessionsForPrincipal(
        principalId,
        input.sessionRevokeReason,
        // System source goes into the reason, evidence and security event;
        // revoked_by_principal_id stays NULL (FK to principals).
        reviewerPrincipalId,
        client,
      );
    this.logger.log(
      `Access review item ${item.reviewId}: ${change.kind} applied, ${revokedSessions} active session(s) revoked.`,
    );

    const membershipAfter = await repository.findMembershipById(
      membershipId,
      client,
    );
    const tenantUser = (
      user: Pick<TenantUserRoleRecord, "roleCode" | "status">,
    ) => ({ roleCode: user.roleCode, status: user.status });
    return {
      changedAt: at,
      before: {
        role: binding ? roleSummary(binding) : null,
        membership: { membershipId, status: membership.status },
        ...(tenantPlan ? { tenantUser: tenantUser(tenantPlan.before) } : {}),
      },
      after: {
        role: null,
        ...roleAfter,
        membership: { membershipId, status: membershipAfter?.status },
        ...(tenantPlan ? { tenantUser: tenantUser(tenantPlan.next) } : {}),
        ...(endedGrants.length > 0
          ? { endedGrantIds: endedGrants.map((grant) => grant.grantId) }
          : {}),
      },
      onCommitted: () => tenantPlan?.onCommitted(),
    };
  }

  /**
   * A membership mirrored from a tenant user gives its role at sign-in from the
   * tenant's own table. Returns null when the reviewed role is not that one.
   */
  private async planTenantChange(
    item: AccessReviewItemRecord,
    change: ReviewedRoleChange,
    reviewer: IdentityContext | null,
    membership: CanonicalIdentityMembershipRecord,
    binding: CanonicalIdentityRoleBindingRecord | undefined,
    client: PoolClient | undefined,
  ): Promise<TenantRoleReviewPlan | null> {
    const userId = /^tenant_user_role:(.+):membership$/.exec(
      membership.sourceRef ?? "",
    )?.[1];
    if (
      !userId ||
      !membership.tenantId ||
      (item.roleBindingId &&
        binding?.sourceRef !== `tenant_user_role:${userId}:role_binding`)
    )
      return null;
    if (!this.tenantRoleAuthority) {
      throw decisionError(
        503,
        "ACCESS_REVIEW_TENANT_AUTHORITY_UNAVAILABLE",
        "The tenant's user records cannot be changed right now, so the role was left as it is.",
        item,
      );
    }
    return this.tenantRoleAuthority.planAccessReviewChange(
      {
        tenantId: membership.tenantId,
        userId,
        reviewedRoleCode: item.roleBindingId ? item.roleCode : null,
        reducedRoleCode: change.kind === "reduce" ? change.roleCode : null,
        reviewer,
      },
      client,
    );
  }

  private async inTransaction<T>(
    work: (client: PoolClient | undefined) => Promise<T>,
  ): Promise<T> {
    if (!this.isEnabled()) return work(undefined);
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /** Campaign first, then item: the order the overdue sweep locks them in. */
  private async loadForDecision(
    reviewId: string,
    client: PoolClient | undefined,
  ): Promise<{
    item: AccessReviewItemRecord;
    campaign: AccessReviewCampaignRecord | null;
  } | null> {
    if (!client) {
      const item = this.fallbackItems.get(reviewId);
      return item
        ? {
            item,
            campaign: this.fallbackCampaigns.get(item.campaignId) ?? null,
          }
        : null;
    }
    const campaigns = await client.query<PersistedCampaignRow>(
      `SELECT * FROM iam.access_review_campaigns
        WHERE campaign_id = (SELECT campaign_id FROM iam.access_review_items WHERE review_id = $1)
        FOR UPDATE`,
      [reviewId],
    );
    const items = await client.query<PersistedItemRow>(
      `SELECT * FROM iam.access_review_items WHERE review_id = $1 FOR UPDATE`,
      [reviewId],
    );
    if (!items.rows[0]) return null;
    return {
      item: this.toItem(items.rows[0]),
      campaign: campaigns.rows[0] ? this.toCampaign(campaigns.rows[0]) : null,
    };
  }

  private async saveItem(
    item: AccessReviewItemRecord,
    client: PoolClient | undefined,
  ): Promise<void> {
    if (!client) {
      this.fallbackItems.set(item.reviewId, item);
      return;
    }
    await client.query(
      `
        UPDATE iam.access_review_items
        SET status = $2, decision = $3, reduced_role_code = $4,
            decision_by_principal_id = $5, decided_at = $6, remediated_at = $7,
            session_revoked = $8, version = $9, updated_at = $10, record = $11
        WHERE review_id = $1
      `,
      [
        item.reviewId,
        item.status,
        item.decision ?? null,
        item.reducedRoleCode ?? null,
        item.decisionByPrincipalId ?? null,
        item.decidedAt ?? null,
        item.remediatedAt ?? null,
        item.sessionRevoked,
        item.version,
        item.updatedAt,
        JSON.stringify(item),
      ],
    );
  }

  private async saveEvidence(
    evidence: AccessReviewEvidenceRecord,
    client: PoolClient | undefined,
  ): Promise<void> {
    if (!client) {
      this.fallbackEvidence.set(evidence.evidenceId, evidence);
      return;
    }
    await client.query(
      `
        INSERT INTO iam.access_review_evidence (
          evidence_id, campaign_id, review_id, actor_principal_id,
          target_principal_id, tenant_id, decision, before_state,
          after_state, session_revoked, reason_code, reason_text,
          created_at, record
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      `,
      [
        evidence.evidenceId,
        evidence.campaignId,
        evidence.reviewId,
        evidence.actorPrincipalId,
        evidence.targetPrincipalId,
        evidence.tenantId,
        evidence.decision,
        JSON.stringify(evidence.beforeState),
        JSON.stringify(evidence.afterState),
        evidence.sessionRevoked,
        evidence.reasonCode,
        evidence.reasonText,
        evidence.createdAt,
        JSON.stringify(evidence),
      ],
    );
  }

  private async setCampaignStatus(
    campaignId: string,
    status: AccessReviewCampaignRecord["status"],
    at: string,
    client: PoolClient | undefined,
  ): Promise<void> {
    if (!client) {
      const campaign = this.fallbackCampaigns.get(campaignId);
      if (campaign)
        this.fallbackCampaigns.set(campaignId, {
          ...campaign,
          status,
          updatedAt: at,
        });
      return;
    }
    await client.query(
      `UPDATE iam.access_review_campaigns
          SET status = $2::text, updated_at = $3::timestamptz,
              record = COALESCE(record, '{}'::jsonb)
                || jsonb_build_object('status', $2::text, 'updatedAt', $3::text)
        WHERE campaign_id = $1`,
      [campaignId, status, at],
    );
  }

  /** An overdue item still needs a decision, just like a pending one. */
  private async completeCampaignIfDecided(
    campaignId: string,
    at: string,
    client: PoolClient | undefined,
  ): Promise<void> {
    const open = client
      ? (
          await client.query(
            `SELECT 1 FROM iam.access_review_items
              WHERE campaign_id = $1 AND status IN ('pending', 'overdue') LIMIT 1`,
            [campaignId],
          )
        ).rows.length > 0
      : [...this.fallbackItems.values()].some(
          (item) =>
            item.campaignId === campaignId &&
            (item.status === "pending" || item.status === "overdue"),
        );
    if (!open)
      await this.setCampaignStatus(campaignId, "completed", at, client);
  }

  async evaluateOverdueCampaigns(): Promise<{
    overdueCampaignCount: number;
    overdueItemCount: number;
    remediatedItemCount: number;
  }> {
    const summary = {
      overdueCampaignCount: 0,
      overdueItemCount: 0,
      remediatedItemCount: 0,
    };
    // Tenant copies in memory and security events follow the commit.
    const afterCommit: Array<() => void> = [];

    await this.inTransaction(async (client) => {
      const at = new Date().toISOString();
      for (const campaign of await this.lockOverdueCampaigns(at, client)) {
        const { campaignId } = campaign;
        summary.overdueCampaignCount++;
        await this.setCampaignStatus(campaignId, "overdue", at, client);

        for (const item of await this.lockPendingItems(campaignId, client)) {
          summary.overdueItemCount++;
          const markOverdue = () =>
            this.saveItem(
              {
                ...item,
                status: "overdue",
                version: item.version + 1,
                updatedAt: at,
              },
              client,
            );
          if (campaign.overduePolicy !== "auto_revoke") {
            await markOverdue();
            continue;
          }

          const { reviewId, targetPrincipalId } = item;
          try {
            const outcome = await this.withSavepoint(client, () =>
              this.autoRevoke(item, campaign.realm, client),
            );
            summary.remediatedItemCount++;
            afterCommit.push(outcome.onCommitted, () =>
              this.recordOverdueSweepEvent({
                eventType: "access_review.overdue_auto_revoke",
                outcome: "success",
                severity: "high",
                targetType: "access_review_item",
                targetId: reviewId,
                subjectId: targetPrincipalId,
                tenantId: item.tenantId ?? null,
                reasonCode: "ACCESS_REVIEW_OVERDUE_AUTO_REVOKE",
              }),
            );
          } catch (err) {
            this.logger.error(
              `Overdue auto-revoke failed for review item ${reviewId}; item stays overdue: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            await markOverdue();
            afterCommit.push(() =>
              this.recordOverdueSweepEvent({
                eventType: "access_review.overdue_auto_revoke_failed",
                outcome: "failure",
                severity: "critical",
                targetType: "access_review_item",
                targetId: reviewId,
                subjectId: targetPrincipalId,
                tenantId: item.tenantId ?? null,
                // A refusal says what to do next: last administrator, role set
                // in the environment, or a role that changed since the listing.
                reasonCode:
                  err instanceof ApiRequestError
                    ? err.code
                    : "ACCESS_REVIEW_OVERDUE_AUTO_REVOKE_FAILED",
              }),
            );
          }
        }

        afterCommit.push(() =>
          this.recordOverdueSweepEvent({
            eventType: "access_review.overdue_alert",
            outcome: "success",
            severity: "high",
            targetType: "access_review_campaign",
            targetId: campaignId,
            subjectId: null,
            tenantId: null,
            reasonCode: "CAMPAIGN_OVERDUE",
          }),
        );
      }
    });

    for (const run of afterCommit) run();
    return summary;
  }

  /** Same change as a reviewer's "remove", recorded as the system's. */
  private async autoRevoke(
    item: AccessReviewItemRecord,
    campaignRealm: string,
    client: PoolClient | undefined,
  ): Promise<RemediationOutcome> {
    const outcome = await this.applyRoleChange(
      {
        item,
        campaignRealm,
        change: { kind: "remove" },
        reviewer: null,
        sessionRevokeReason: "ACCESS_REVIEW_OVERDUE_AUTO_REVOKE",
      },
      client,
    );
    const at = outcome.changedAt;
    await this.saveItem(
      {
        ...item,
        status: "removed",
        decision: "remove",
        remediatedAt: at,
        sessionRevoked: true,
        version: item.version + 1,
        updatedAt: at,
      },
      client,
    );
    await this.saveEvidence(
      {
        evidenceId: `evd_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        campaignId: item.campaignId,
        reviewId: item.reviewId,
        actorPrincipalId: "system_overdue_sweep",
        targetPrincipalId: item.targetPrincipalId,
        tenantId: item.tenantId ?? null,
        decision: "auto_revoke_overdue",
        beforeState: { status: item.status, ...outcome.before },
        afterState: {
          status: "removed",
          sessionRevoked: true,
          ...outcome.after,
        },
        sessionRevoked: true,
        reasonCode: "ACCESS_REVIEW_OVERDUE_POLICY",
        reasonText: "Campaign overdue auto-revoke policy enforced",
        createdAt: at,
      },
      client,
    );
    return outcome;
  }

  /** Each item succeeds or fails on its own, without undoing the others. */
  private async withSavepoint<T>(
    client: PoolClient | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    if (!client) return work();
    await client.query("SAVEPOINT overdue_item");
    try {
      const result = await work();
      await client.query("RELEASE SAVEPOINT overdue_item");
      return result;
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT overdue_item");
      await client.query("RELEASE SAVEPOINT overdue_item");
      throw err;
    }
  }

  // The locks make a decision taken during the sweep wait for it, and the
  // sweep wait for a decision, so neither can overwrite the other.
  private async lockOverdueCampaigns(
    at: string,
    client: PoolClient | undefined,
  ): Promise<AccessReviewCampaignRecord[]> {
    if (!client) {
      return [...this.fallbackCampaigns.values()].filter(
        (campaign) =>
          campaign.status === "active" &&
          Date.parse(campaign.deadlineAt) < Date.parse(at),
      );
    }
    const result = await client.query<PersistedCampaignRow>(
      `
        SELECT * FROM iam.access_review_campaigns
        WHERE status = 'active' AND deadline_at < $1
        ORDER BY campaign_id
        FOR UPDATE
      `,
      [at],
    );
    return result.rows.map((row) => this.toCampaign(row));
  }

  private async lockPendingItems(
    campaignId: string,
    client: PoolClient | undefined,
  ): Promise<AccessReviewItemRecord[]> {
    if (!client) {
      return [...this.fallbackItems.values()].filter(
        (item) => item.campaignId === campaignId && item.status === "pending",
      );
    }
    const result = await client.query<PersistedItemRow>(
      `
        SELECT * FROM iam.access_review_items
        WHERE campaign_id = $1 AND status = 'pending'
        ORDER BY created_at, review_id
        FOR UPDATE
      `,
      [campaignId],
    );
    return result.rows.map((row) => this.toItem(row));
  }

  private recordOverdueSweepEvent(input: {
    eventType: string;
    outcome: "success" | "failure";
    severity: "high" | "critical";
    targetType: string;
    targetId: string;
    subjectId: string | null;
    tenantId: string | null;
    reasonCode: string;
  }): void {
    if (!this.securityEventsService) {
      return;
    }
    this.securityEventsService.recordEvent({
      eventType: input.eventType,
      eventFamily: "policy",
      outcome: input.outcome,
      severity: input.severity,
      actorId: "system_overdue_sweep",
      actorType: "system",
      realm: "platform",
      tenantId: input.tenantId,
      partnerId: null,
      targetType: input.targetType,
      targetId: input.targetId,
      subjectId: input.subjectId,
      sessionId: null,
      tokenId: null,
      authMethods: [],
      sourceIp: null,
      userAgent: null,
      requestId: null,
      traceId: null,
      reasonCode: input.reasonCode,
      approvalId: null,
    });
  }

  async listEvidence(
    query: AccessReviewEvidenceQuery,
    actor: IdentityContext | null,
  ): Promise<AccessReviewEvidenceRecord[]> {
    const tenantId = query.tenantId || (actor?.tenantId ?? undefined);
    if (tenantId) {
      this.checkTenantBoundary(actor, tenantId);
    }

    if (!this.isEnabled()) {
      let list = Array.from(this.fallbackEvidence.values());
      if (tenantId) {
        list = list.filter((e) => e.tenantId === tenantId);
      }
      if (query.campaignId) {
        list = list.filter((e) => e.campaignId === query.campaignId);
      }
      if (query.reviewId) {
        list = list.filter((e) => e.reviewId === query.reviewId);
      }
      if (query.actorPrincipalId) {
        list = list.filter(
          (e) => e.actorPrincipalId === query.actorPrincipalId,
        );
      }
      if (query.targetPrincipalId) {
        list = list.filter(
          (e) => e.targetPrincipalId === query.targetPrincipalId,
        );
      }
      if (query.decision) {
        list = list.filter((e) => e.decision === query.decision);
      }
      if (query.limit) {
        list = list.slice(0, query.limit);
      }
      return list;
    }

    const client = await this.databaseService!.connect();
    try {
      const conditions: string[] = [];
      const values: unknown[] = [];
      let idx = 1;

      if (tenantId) {
        conditions.push(`tenant_id = $${idx++}`);
        values.push(tenantId);
      }
      if (query.campaignId) {
        conditions.push(`campaign_id = $${idx++}`);
        values.push(query.campaignId);
      }
      if (query.reviewId) {
        conditions.push(`review_id = $${idx++}`);
        values.push(query.reviewId);
      }
      if (query.actorPrincipalId) {
        conditions.push(`actor_principal_id = $${idx++}`);
        values.push(query.actorPrincipalId);
      }
      if (query.targetPrincipalId) {
        conditions.push(`target_principal_id = $${idx++}`);
        values.push(query.targetPrincipalId);
      }
      if (query.decision) {
        conditions.push(`decision = $${idx++}`);
        values.push(query.decision);
      }

      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const limitClause = query.limit ? `LIMIT ${Number(query.limit)}` : "";

      const res = await client.query<PersistedEvidenceRow>(
        `SELECT * FROM iam.access_review_evidence ${whereClause} ORDER BY created_at DESC ${limitClause}`,
        values,
      );

      return res.rows.map(
        (r) =>
          (r.record as AccessReviewEvidenceRecord) || {
            evidenceId: r.evidence_id,
            campaignId: r.campaign_id,
            reviewId: r.review_id,
            actorPrincipalId: r.actor_principal_id,
            targetPrincipalId: r.target_principal_id,
            tenantId: r.tenant_id,
            decision: r.decision,
            beforeState: r.before_state as Record<string, unknown>,
            afterState: r.after_state as Record<string, unknown>,
            sessionRevoked: r.session_revoked,
            reasonCode: r.reason_code,
            reasonText: r.reason_text,
            createdAt: r.created_at,
          },
      );
    } finally {
      client.release();
    }
  }
}
