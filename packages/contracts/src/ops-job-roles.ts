/**
 * Ops job roles from system-design-answers-all-apps-20260524.md Q-X14. They
 * are held on top of an account's `operator` / `ops_user` base role and never
 * replace it: the account still signs in as `ops_user`.
 */
export const OPS_JOB_ROLES = [
  "ops_dispatcher",
  "ops_manager",
  "ops_approval_triage",
  "ops_compliance",
  "ops_finance_reviewer",
] as const;

export type OpsJobRole = (typeof OPS_JOB_ROLES)[number];

export interface OpsJobRoleAssignment {
  roleCode: OpsJobRole;
  validFrom: string;
  validTo: string | null;
}

/** Changes only the listed roles; every other held job role is kept. */
export interface OpsJobRoleChange {
  assign?: OpsJobRole[];
  remove?: OpsJobRole[];
  /** End of validity for the assigned roles. Omitted or null: no end date. */
  validTo?: string | null;
}

export function isOpsJobRole(value: unknown): value is OpsJobRole {
  return (OPS_JOB_ROLES as readonly unknown[]).includes(value);
}

/**
 * Drops job roles from an active role set that may not hold them: one without
 * the Ops base role, or one that carries the read-only `ops_observer` role.
 * All other role codes are returned unchanged.
 */
export function dropIneligibleOpsJobRoles(roles: readonly string[]): string[] {
  const eligible =
    (roles.includes("ops_user") || roles.includes("operator")) &&
    !roles.includes("ops_observer");
  return eligible ? [...roles] : roles.filter((role) => !isOpsJobRole(role));
}
