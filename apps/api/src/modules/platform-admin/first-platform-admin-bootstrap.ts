import { createHash } from "node:crypto";

import type {
  AuditLogRecord,
  CanonicalIdentityMembershipRecord,
  CanonicalIdentityPrincipalRecord,
  CanonicalIdentityRoleBindingRecord,
} from "@drts/contracts";

import {
  CONTROL_PLANE_SCOPE_REF,
  buildPlatformAdminMembershipRecord,
  buildPlatformAdminPrincipalRecord,
  buildPlatformAdminRoleBindingRecord,
} from "./platform-admin-workforce-records";

/**
 * First platform administrator bootstrap for a fresh strict environment
 * (staging / production). Strict environments reject demo identities and
 * bootstrap headers, and Platform Admin user management itself needs an
 * administrator, so the first workforce account cannot be created there.
 *
 * Guarantees:
 * - First-admin only. If any principal holds an active platform
 *   administrator role that IAP login honours (superadmin, platform_admin,
 *   admin, security_admin), it refuses. Later accounts go through Platform
 *   Admin user management.
 * - The check and the write run under one exclusive lock when the store
 *   provides one (the CLI uses a PostgreSQL advisory lock), so two concurrent
 *   runs cannot both pass the check.
 * - Never reactivates a locked, suspended, disabled or deleted principal or
 *   platform membership for the email.
 * - Idempotent for the same email: if that email already is the active
 *   administrator, nothing is written except this run's audit row.
 * - Every successful run writes one audit row keyed by principal and GitHub
 *   run, so a retry of the same run does not duplicate it and a later run is
 *   recorded separately. Refusals write no row; the GitHub run log records
 *   the refusal code. The email itself is never written to the audit row or
 *   to output; only a masked form is.
 * - Records come from the same builders Platform Admin user management uses,
 *   so IAP login finds them through the normal provisioned-principal lookup.
 */

export const FIRST_ADMIN_ROLE_CODE = "superadmin" as const;
/** Platform-realm roles that IAP login accepts with administrative scopes. */
export const PLATFORM_ADMINISTRATOR_ROLE_CODES: ReadonlySet<string> = new Set([
  "superadmin",
  "platform_admin",
  "admin",
  "security_admin",
]);
const BOOTSTRAP_ACTOR_ID = "system:first-platform-admin-bootstrap";
const EVIDENCE_REF =
  /^https:\/\/github\.com\/ajoe734\/drts-fleet-platform\/actions\/runs\/([0-9]+)(?:\/attempts\/([0-9]+))?$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INELIGIBLE_STATUSES: ReadonlySet<string> = new Set([
  "locked",
  "suspended",
  "disabled",
  "deletion_pending",
  "deleted",
]);

export type BootstrapEnvironment = "staging" | "production";

export interface FirstPlatformAdminIdentityStore {
  listMembershipsByScope(
    scopeRef: string,
    realms?: readonly string[],
  ): Promise<CanonicalIdentityMembershipRecord[]>;
  findPrincipalById(
    principalId: string,
  ): Promise<CanonicalIdentityPrincipalRecord | null>;
  findPrincipalsByEmail(
    email: string,
  ): Promise<CanonicalIdentityPrincipalRecord[]>;
  findMembershipsByPrincipalId(
    principalId: string,
  ): Promise<CanonicalIdentityMembershipRecord[]>;
  findRoleBindingsByMembershipId(
    membershipId: string,
  ): Promise<CanonicalIdentityRoleBindingRecord[]>;
  upsertWorkforceIdentity(
    principal: CanonicalIdentityPrincipalRecord,
    membership: CanonicalIdentityMembershipRecord,
    roleBindings: CanonicalIdentityRoleBindingRecord[],
  ): Promise<{
    principal: CanonicalIdentityPrincipalRecord;
    membership: CanonicalIdentityMembershipRecord;
    roleBindings: CanonicalIdentityRoleBindingRecord[];
  }>;
}

export interface FirstPlatformAdminAuditStore {
  append(record: AuditLogRecord): Promise<void>;
}

export interface FirstPlatformAdminBootstrapStores {
  identity: FirstPlatformAdminIdentityStore;
  audit: FirstPlatformAdminAuditStore;
  /** Runs `work` while holding an exclusive bootstrap lock. */
  withExclusiveLock?: <T>(work: () => Promise<T>) => Promise<T>;
}

export interface FirstPlatformAdminBootstrapInput {
  email: string;
  displayName: string;
  reason: string;
  evidenceRef: string;
  environment: BootstrapEnvironment;
}

export interface FirstPlatformAdminBootstrapResult {
  outcome: "created" | "already_active";
  environment: BootstrapEnvironment;
  maskedEmail: string;
  principalId: string;
  membershipId: string;
  roleBindingId: string;
  roleCode: string;
  auditId: string;
}

export class FirstPlatformAdminBootstrapError extends Error {
  constructor(
    readonly code:
      | "INVALID_INPUT"
      | "FIRST_ADMIN_ALREADY_EXISTS"
      | "PRINCIPAL_NOT_ELIGIBLE"
      | "PERSISTENCE_NOT_ACTIVE",
    message: string,
  ) {
    super(message);
    this.name = "FirstPlatformAdminBootstrapError";
  }
}

function invalid(message: string): never {
  throw new FirstPlatformAdminBootstrapError("INVALID_INPUT", message);
}

export function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local.slice(0, 1)}…@${domain}`;
}

/** Reads and validates the CLI environment. Never echoes the email. */
export function readFirstPlatformAdminBootstrapInput(
  env: Record<string, string | undefined>,
): FirstPlatformAdminBootstrapInput {
  const environment = (env.DRTS_ENV ?? "").trim().toLowerCase();
  if (environment !== "staging" && environment !== "production") {
    invalid("DRTS_ENV must be staging or production");
  }
  const email = (env.BOOTSTRAP_ADMIN_EMAIL ?? "").trim().toLowerCase();
  if (!email || email.length > 320 || !EMAIL.test(email)) {
    invalid("BOOTSTRAP_ADMIN_EMAIL must be one email address");
  }
  const reason = (env.BOOTSTRAP_REASON ?? "").trim();
  if (reason.length < 10 || reason.length > 500 || /[@\r\n]/.test(reason)) {
    invalid(
      "BOOTSTRAP_REASON must be 10-500 characters on one line and must not contain an email address",
    );
  }
  const evidenceRef = (env.BOOTSTRAP_EVIDENCE_REF ?? "").trim();
  if (!EVIDENCE_REF.test(evidenceRef)) {
    invalid(
      "BOOTSTRAP_EVIDENCE_REF must be the GitHub Actions run URL that executes the bootstrap",
    );
  }
  const displayName =
    (env.BOOTSTRAP_ADMIN_DISPLAY_NAME ?? "").trim() || email.split("@")[0]!;
  if (displayName.length > 100 || /[\r\n]/.test(displayName)) {
    invalid(
      "BOOTSTRAP_ADMIN_DISPLAY_NAME must be one line of at most 100 characters",
    );
  }
  return { email, displayName, reason, evidenceRef, environment };
}

function runKey(evidenceRef: string): string {
  const match = EVIDENCE_REF.exec(evidenceRef);
  if (!match) {
    invalid("BOOTSTRAP_EVIDENCE_REF must be a GitHub Actions run URL");
  }
  return match[2] ? `${match[1]}-${match[2]}` : match[1]!;
}

/**
 * Deterministic RFC 4122-shaped id per (principal, GitHub run): a retry of
 * the same run writes the same row, a later run writes its own.
 */
export function bootstrapAuditId(principalId: string, runId: string): string {
  const hex = createHash("sha256")
    .update(`first-platform-admin-bootstrap:${principalId}:${runId}`)
    .digest("hex");
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function isBindingActive(
  binding: CanonicalIdentityRoleBindingRecord,
  now: Date,
): boolean {
  const from = Date.parse(binding.validFrom);
  const to = binding.validTo ? Date.parse(binding.validTo) : null;
  return (
    Number.isFinite(from) &&
    from <= now.getTime() &&
    (to === null || to > now.getTime())
  );
}

async function findActivePlatformAdministrators(
  store: FirstPlatformAdminIdentityStore,
  now: Date,
) {
  const administrators: Array<{
    principal: CanonicalIdentityPrincipalRecord;
    membership: CanonicalIdentityMembershipRecord;
    roleBinding: CanonicalIdentityRoleBindingRecord;
  }> = [];
  const memberships = await store.listMembershipsByScope(
    CONTROL_PLANE_SCOPE_REF,
    ["platform"],
  );
  for (const membership of memberships) {
    if (membership.status !== "active" || membership.realm !== "platform") {
      continue;
    }
    const principal = await store.findPrincipalById(membership.principalId);
    if (!principal || principal.status !== "active") {
      continue;
    }
    const bindings = await store.findRoleBindingsByMembershipId(
      membership.membershipId,
    );
    const roleBinding = bindings.find(
      (binding) =>
        PLATFORM_ADMINISTRATOR_ROLE_CODES.has(binding.roleCode) &&
        isBindingActive(binding, now),
    );
    if (roleBinding) {
      administrators.push({ principal, membership, roleBinding });
    }
  }
  return administrators;
}

async function assertEmailEligible(
  store: FirstPlatformAdminIdentityStore,
  email: string,
) {
  for (const principal of await store.findPrincipalsByEmail(email)) {
    if (INELIGIBLE_STATUSES.has(principal.status)) {
      throw new FirstPlatformAdminBootstrapError(
        "PRINCIPAL_NOT_ELIGIBLE",
        "This email belongs to a locked, suspended, disabled or deleted principal; bootstrap does not reactivate it.",
      );
    }
    const memberships = await store.findMembershipsByPrincipalId(
      principal.principalId,
    );
    if (
      memberships.some(
        (membership) =>
          membership.scopeRef === CONTROL_PLANE_SCOPE_REF &&
          membership.realm === "platform" &&
          INELIGIBLE_STATUSES.has(membership.status),
      )
    ) {
      throw new FirstPlatformAdminBootstrapError(
        "PRINCIPAL_NOT_ELIGIBLE",
        "This email's platform membership is locked, suspended, disabled or deleted; bootstrap does not reactivate it.",
      );
    }
  }
}

function auditRecord(
  input: FirstPlatformAdminBootstrapInput,
  outcome: FirstPlatformAdminBootstrapResult["outcome"],
  ids: {
    principalId: string;
    membershipId: string;
    roleBindingId: string;
    roleCode: string;
  },
  createdAt: string,
): AuditLogRecord {
  const run = runKey(input.evidenceRef);
  return {
    auditId: bootstrapAuditId(ids.principalId, run),
    actorId: BOOTSTRAP_ACTOR_ID,
    actorType: "system",
    tenantId: null,
    moduleName: "platform-admin",
    actionName: "bootstrap_first_platform_admin",
    resourceType: "platform_admin_user",
    resourceId: ids.principalId,
    newValuesSummary: {
      ...ids,
      outcome,
      realm: "platform",
      maskedEmail: maskEmail(input.email),
      environment: input.environment,
      reason: input.reason,
      evidenceRef: input.evidenceRef,
    },
    requestId: `github-run-${run}`,
    createdAt,
  };
}

async function bootstrapUnderLock(
  input: FirstPlatformAdminBootstrapInput,
  stores: FirstPlatformAdminBootstrapStores,
  now: Date,
): Promise<FirstPlatformAdminBootstrapResult> {
  const nowIso = now.toISOString();
  const administrators = await findActivePlatformAdministrators(
    stores.identity,
    now,
  );

  const same = administrators.find(
    (administrator) => administrator.principal.email === input.email,
  );
  if (same) {
    const ids = {
      principalId: same.principal.principalId,
      membershipId: same.membership.membershipId,
      roleBindingId: same.roleBinding.roleBindingId,
      roleCode: same.roleBinding.roleCode,
    };
    const audit = auditRecord(input, "already_active", ids, nowIso);
    await stores.audit.append(audit);
    return {
      outcome: "already_active",
      environment: input.environment,
      maskedEmail: maskEmail(input.email),
      ...ids,
      auditId: audit.auditId,
    };
  }
  if (administrators.length > 0) {
    throw new FirstPlatformAdminBootstrapError(
      "FIRST_ADMIN_ALREADY_EXISTS",
      "An active platform administrator already exists; add further accounts through Platform Admin user management.",
    );
  }

  await assertEmailEligible(stores.identity, input.email);

  const principal = buildPlatformAdminPrincipalRecord({
    email: input.email,
    displayName: input.displayName,
    status: "active",
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const membership = buildPlatformAdminMembershipRecord({
    principalId: principal.principalId,
    email: input.email,
    realm: "platform",
    status: "active",
    invitedByPrincipalId: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const roleBinding = buildPlatformAdminRoleBindingRecord({
    email: input.email,
    realm: "platform",
    membershipId: membership.membershipId,
    roleCode: FIRST_ADMIN_ROLE_CODE,
    actorPrincipalId: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    validFrom: nowIso,
  });
  const persisted = await stores.identity.upsertWorkforceIdentity(
    principal,
    membership,
    [roleBinding],
  );
  const persistedBinding = persisted.roleBindings[0];
  if (
    persisted.principal.status !== "active" ||
    persisted.membership.status !== "active" ||
    !persistedBinding ||
    persistedBinding.roleCode !== FIRST_ADMIN_ROLE_CODE
  ) {
    throw new FirstPlatformAdminBootstrapError(
      "PERSISTENCE_NOT_ACTIVE",
      "The identity store did not persist an active principal, membership and superadmin binding.",
    );
  }
  const ids = {
    principalId: persisted.principal.principalId,
    membershipId: persisted.membership.membershipId,
    roleBindingId: persistedBinding.roleBindingId,
    roleCode: persistedBinding.roleCode,
  };
  const audit = auditRecord(input, "created", ids, nowIso);
  await stores.audit.append(audit);
  return {
    outcome: "created",
    environment: input.environment,
    maskedEmail: maskEmail(input.email),
    ...ids,
    auditId: audit.auditId,
  };
}

export async function bootstrapFirstPlatformAdmin(
  input: FirstPlatformAdminBootstrapInput,
  stores: FirstPlatformAdminBootstrapStores,
  clock: () => Date = () => new Date(),
): Promise<FirstPlatformAdminBootstrapResult> {
  const work = () => bootstrapUnderLock(input, stores, clock());
  return stores.withExclusiveLock ? stores.withExclusiveLock(work) : work();
}
