import { createHash } from "node:crypto";

import type {
  CanonicalAccountStatus,
  CanonicalIdentityMembershipRecord,
  CanonicalIdentityPrincipalRecord,
  CanonicalIdentityRoleBindingRecord,
  OpsJobRole,
  PlatformAdminUserRole,
} from "@drts/contracts";

/**
 * Canonical record builders for control-plane (platform / ops) workforce
 * identities. Platform Admin user management and the first-admin bootstrap
 * CLI both use these, so the stable IDs, source refs and placeholder issuer
 * that IAP login looks up (`findProvisionedControlPlanePrincipalByEmail`) are
 * produced by one implementation only.
 */
export const CONTROL_PLANE_SCOPE_REF = "platform:control_plane";
export const CONTROL_PLANE_REALMS = ["platform", "ops"] as const;
export const PLATFORM_ADMIN_PLACEHOLDER_ISSUER = "platform_admin_email";

export type ControlPlaneRealm = (typeof CONTROL_PLANE_REALMS)[number];
export type InternalPlatformUserRoleCode =
  | PlatformAdminUserRole
  | "platform_admin"
  | "ops_user";

export function createPlatformAdminStableId(prefix: string, seed: string) {
  return `${prefix}_${createHash("sha256").update(seed).digest("hex").slice(0, 24)}`;
}

export function buildPlatformAdminPrincipalSourceRef(email: string) {
  return `platform_admin_user:${email}:principal`;
}

export function buildPlatformAdminMembershipSourceRef(
  email: string,
  realm: ControlPlaneRealm,
) {
  return `platform_admin_user:${email}:${realm}:membership`;
}

export function buildPlatformAdminRoleBindingSourceRef(
  email: string,
  realm: ControlPlaneRealm,
) {
  return `platform_admin_user:${email}:${realm}:role_binding`;
}

export function buildPlatformAdminPlaceholderSubject(email: string) {
  return `platform_user_email:${email}`;
}

export function buildPlatformAdminPrincipalRecord(input: {
  email: string;
  displayName: string;
  status: CanonicalAccountStatus;
  createdAt: string;
  updatedAt: string;
}): CanonicalIdentityPrincipalRecord {
  return {
    principalId: createPlatformAdminStableId(
      "principal_platform_user",
      input.email,
    ),
    sourceRef: buildPlatformAdminPrincipalSourceRef(input.email),
    issuer: PLATFORM_ADMIN_PLACEHOLDER_ISSUER,
    subject: buildPlatformAdminPlaceholderSubject(input.email),
    principalType: "human",
    email: input.email,
    emailVerified: false,
    displayName: input.displayName,
    status: input.status,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

export function buildPlatformAdminMembershipRecord(input: {
  principalId: string;
  email: string;
  realm: ControlPlaneRealm;
  status: CanonicalAccountStatus;
  invitedByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
}): CanonicalIdentityMembershipRecord {
  return {
    membershipId: createPlatformAdminStableId(
      "membership_platform_user",
      `${input.email}:${input.realm}`,
    ),
    sourceRef: buildPlatformAdminMembershipSourceRef(input.email, input.realm),
    principalId: input.principalId,
    realm: input.realm,
    scopeRef: CONTROL_PLANE_SCOPE_REF,
    tenantId: null,
    partnerId: null,
    status: input.status,
    invitedByPrincipalId: input.invitedByPrincipalId,
    invitationId: null,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

export function buildPlatformAdminRoleBindingRecord(input: {
  email: string;
  realm: ControlPlaneRealm;
  membershipId: string;
  roleCode: InternalPlatformUserRoleCode;
  actorPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
  validFrom: string;
}): CanonicalIdentityRoleBindingRecord {
  return {
    roleBindingId: createPlatformAdminStableId(
      "role_binding_platform_user",
      `${input.email}:${input.realm}`,
    ),
    sourceRef: buildPlatformAdminRoleBindingSourceRef(input.email, input.realm),
    membershipId: input.membershipId,
    roleCode: input.roleCode,
    grantedByPrincipalId: input.actorPrincipalId,
    approvalId: null,
    validFrom: input.validFrom,
    validTo: null,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

/** One stable row per membership and job role; reassigning reuses the row. */
export function buildOpsJobRoleBindingRecord(input: {
  membershipId: string;
  roleCode: OpsJobRole;
  actorPrincipalId: string;
  now: string;
  validTo: string | null;
}): CanonicalIdentityRoleBindingRecord {
  return {
    roleBindingId: createPlatformAdminStableId(
      "role_binding_ops_job",
      `${input.membershipId}:${input.roleCode}`,
    ),
    sourceRef: `platform_admin_user:${input.membershipId}:ops_job_role:${input.roleCode}`,
    membershipId: input.membershipId,
    roleCode: input.roleCode,
    grantedByPrincipalId: input.actorPrincipalId,
    approvalId: null,
    validFrom: input.now,
    validTo: input.validTo,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

export function isControlPlaneMembership(
  membership: Pick<CanonicalIdentityMembershipRecord, "scopeRef" | "realm">,
) {
  return (
    membership.scopeRef === CONTROL_PLANE_SCOPE_REF &&
    (CONTROL_PLANE_REALMS as readonly string[]).includes(membership.realm)
  );
}
