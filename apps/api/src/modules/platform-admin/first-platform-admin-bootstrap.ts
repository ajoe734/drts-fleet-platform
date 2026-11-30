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
 * bootstrap headers, so the first workforce account cannot be created through
 * Platform Admin user management, which itself needs an administrator.
 *
 * Guarantees:
 * - First-admin only. If any active platform administrator exists, it
 *   refuses; later accounts go through Platform Admin user management.
 * - Idempotent for the same email. A re-run reports `already_active` and
 *   writes the same deterministic audit row only if it is missing, so an
 *   interrupted run can be completed without a second identity or audit row.
 * - Records come from the same builders Platform Admin user management uses,
 *   so IAP login finds them through the normal provisioned-principal lookup.
 * - Every run is audited with the reason and the GitHub run that executed it.
 *   The email itself is never written to the audit row or to output; only a
 *   masked form is.
 */

export const FIRST_ADMIN_ROLE_CODE = "superadmin" as const;
const ADMIN_ROLE_CODES = new Set(["superadmin", "platform_admin"]);
const BOOTSTRAP_ACTOR_ID = "system:first-platform-admin-bootstrap";
const EVIDENCE_REF =
  /^https:\/\/github\.com\/ajoe734\/drts-fleet-platform\/actions\/runs\/[0-9]+(?:\/attempts\/[0-9]+)?$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INELIGIBLE_STATUSES = new Set([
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
  roleCode: typeof FIRST_ADMIN_ROLE_CODE;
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

/** Deterministic RFC 4122-shaped id so a re-run writes the same audit row. */
export function bootstrapAuditId(principalId: string): string {
  const hex = createHash("sha256")
    .update(`first-platform-admin-bootstrap:${principalId}`)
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

async function findActivePlatformAdmins(
  store: FirstPlatformAdminIdentityStore,
  now: Date,
) {
  const admins: Array<{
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
        ADMIN_ROLE_CODES.has(binding.roleCode) && isBindingActive(binding, now),
    );
    if (roleBinding) {
      admins.push({ principal, membership, roleBinding });
    }
  }
  return admins;
}

function auditRecord(
  input: FirstPlatformAdminBootstrapInput,
  ids: { principalId: string; membershipId: string; roleBindingId: string },
  createdAt: string,
): AuditLogRecord {
  const runId = /\/runs\/([0-9]+)/.exec(input.evidenceRef)![1]!;
  return {
    auditId: bootstrapAuditId(ids.principalId),
    actorId: BOOTSTRAP_ACTOR_ID,
    actorType: "system",
    tenantId: null,
    moduleName: "platform-admin",
    actionName: "bootstrap_first_platform_admin",
    resourceType: "platform_admin_user",
    resourceId: ids.principalId,
    newValuesSummary: {
      ...ids,
      realm: "platform",
      roleCode: FIRST_ADMIN_ROLE_CODE,
      maskedEmail: maskEmail(input.email),
      environment: input.environment,
      reason: input.reason,
      evidenceRef: input.evidenceRef,
    },
    requestId: `github-run-${runId}`,
    createdAt,
  };
}

export async function bootstrapFirstPlatformAdmin(
  input: FirstPlatformAdminBootstrapInput,
  stores: {
    identity: FirstPlatformAdminIdentityStore;
    audit: FirstPlatformAdminAuditStore;
  },
  clock: () => Date = () => new Date(),
): Promise<FirstPlatformAdminBootstrapResult> {
  const now = clock();
  const nowIso = now.toISOString();
  const admins = await findActivePlatformAdmins(stores.identity, now);

  const same = admins.find((admin) => admin.principal.email === input.email);
  if (same) {
    const ids = {
      principalId: same.principal.principalId,
      membershipId: same.membership.membershipId,
      roleBindingId: same.roleBinding.roleBindingId,
    };
    const audit = auditRecord(input, ids, nowIso);
    await stores.audit.append(audit);
    return {
      outcome: "already_active",
      environment: input.environment,
      maskedEmail: maskEmail(input.email),
      ...ids,
      roleCode: FIRST_ADMIN_ROLE_CODE,
      auditId: audit.auditId,
    };
  }
  if (admins.length > 0) {
    throw new FirstPlatformAdminBootstrapError(
      "FIRST_ADMIN_ALREADY_EXISTS",
      "An active platform administrator already exists; add further accounts through Platform Admin user management.",
    );
  }

  const existing = await stores.identity.findPrincipalsByEmail(input.email);
  if (existing.some((principal) => INELIGIBLE_STATUSES.has(principal.status))) {
    throw new FirstPlatformAdminBootstrapError(
      "PRINCIPAL_NOT_ELIGIBLE",
      "This email belongs to a locked, suspended, disabled or deleted principal; it is not reactivated by bootstrap.",
    );
  }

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
  };
  const audit = auditRecord(input, ids, nowIso);
  await stores.audit.append(audit);
  return {
    outcome: "created",
    environment: input.environment,
    maskedEmail: maskEmail(input.email),
    ...ids,
    roleCode: FIRST_ADMIN_ROLE_CODE,
    auditId: audit.auditId,
  };
}
