/**
 * SR-LIVE-ENTRY-001: shared-dev password-journey receipt reconciliation.
 *
 * Reconciles a `JourneyReceipt` (exported by PWD-LOGIN-012's
 * `shared-dev-password-journey.ts`) against an expected immutable candidate SHA
 * and reports per-portal results, caveats, uncovered entries/roles, and the
 * candidate-evidence vs missing status of SR-LIVE-ENTRY-001's four
 * `required_acceptance` keys.
 *
 * This tool NEVER outputs a formal acceptance decision (`formalAcceptance` is
 * always `"not_decided_here"` and each acceptance key is strictly either
 * `"candidate_evidence"` or `"missing"`). It opens no network connection and
 * reads no secrets; filesystem access occurs only in `main()` when executed
 * directly (`pnpm exec tsx ...`).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  SHARED_DEV_SERVICES,
  type CleanupReceipt,
  type JourneyReceipt,
  type JourneyStepReceipt,
  type PortalReceipt,
} from "../../agency-portal-business/shared-dev-password-journey";
import { assertNoLeakedSecretsInEvidence } from "../../agency-portal-business/totp-authenticator-fixture";

export const EXPECTED_SCHEMA = "shared-dev-password-journey/v1" as const;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const EXPECTED_CLEANUP_ACCOUNTS = ["tenant", "agency", "fleet"] as const;

interface StepExpectation {
  step: string;
  status: number;
  outcome?: string;
}

interface PortalExpectation {
  portal: string;
  realm: JourneyReceipt["portals"][number]["realm"];
  expectedHost: string;
  expectedOrigin: string;
  invitationModelKind: PortalReceipt["invitationModel"]["kind"];
  requiredLoginSteps: readonly StepExpectation[];
  requiredOtherSteps: readonly StepExpectation[];
}

function directPortalExpectation(
  portal: string,
  realm: PortalReceipt["realm"],
  expectedHost: string,
  prefix: "1" | "3" | "4",
): PortalExpectation {
  return {
    portal,
    realm,
    expectedHost,
    expectedOrigin: `https://${expectedHost}`,
    invitationModelKind: "direct_invitation",
    requiredLoginSteps: [
      { step: `${prefix}b`, status: 200, outcome: "initial_password_login" },
      {
        step: `${prefix}d2`,
        status: 401,
        outcome: "enrolled_second_factor_is_required",
      },
      { step: `${prefix}e`, status: 200, outcome: "password_and_totp_login" },
      {
        step: `${prefix}f2`,
        status: 401,
        outcome: "replaced_password_rejected_with_a_valid_code",
      },
      {
        step: `${prefix}g`,
        status: 200,
        outcome: "reauthenticated_with_new_password_and_totp",
      },
    ],
    requiredOtherSteps: [
      { step: `${prefix}_invite`, status: 201 },
      { step: `${prefix}a`, status: 201 },
      { step: `${prefix}c`, status: 201 },
      { step: `${prefix}d`, status: 200 },
      { step: `${prefix}e2`, status: 200 },
      { step: `${prefix}f`, status: 201 },
    ],
  };
}

export const PORTAL_EXPECTATIONS: readonly PortalExpectation[] = [
  directPortalExpectation(
    "tenant-console-web",
    "tenant",
    SHARED_DEV_SERVICES.tenant.host,
    "1",
  ),
  {
    portal: "enterprise-dispatch-web",
    realm: "tenant",
    expectedHost: SHARED_DEV_SERVICES.enterprise.host,
    expectedOrigin: `https://${SHARED_DEV_SERVICES.enterprise.host}`,
    invitationModelKind: "shared_invitation",
    // Exact 10 steps from merged tests/e2e/agency-portal-business/shared-dev-password-journey.ts
    // (2a:1243-1248, 2b:1249-1250, 2c:1217-1223, 2d:1225/1103-1125, 2d2:1226-1232,
    // 2e:1233-1236, 2e2:1237/1103-1125, 2f:1238/1159-1166, 2f2:1170-1178, 2g:1179-1191).
    requiredLoginSteps: [
      {
        step: "2a",
        status: 200,
        outcome: "auth_required_gate_navigated_to_login",
      },
      {
        step: "2b",
        status: 200,
        outcome: "shared_tenant_member_password_login",
      },
      {
        step: "2d2",
        status: 401,
        outcome: "enrolled_second_factor_is_required",
      },
      {
        step: "2e",
        status: 200,
        outcome: "password_and_totp_login",
      },
      {
        step: "2f2",
        status: 401,
        outcome: "replaced_password_rejected_with_a_valid_code",
      },
      {
        step: "2g",
        status: 200,
        outcome: "reauthenticated_with_new_password_and_totp",
      },
    ],
    requiredOtherSteps: [
      {
        step: "2c",
        status: 201,
        outcome: "totp_enrolled_confirmed_and_recovery_codes_issued",
      },
      {
        step: "2d",
        status: 200,
        outcome: "session_inventory_verified_and_signed_out",
      },
      {
        step: "2e2",
        status: 200,
        outcome: "session_inventory_verified_and_signed_out",
      },
      {
        step: "2f",
        status: 201,
        outcome: "shared_tenant_password_reset_confirmed_on_tenant_portal",
      },
    ],
  },
  directPortalExpectation(
    "agency-portal-web",
    "agency",
    SHARED_DEV_SERVICES.agency.host,
    "3",
  ),
  directPortalExpectation(
    "fleet-partner-portal-web",
    "partner",
    SHARED_DEV_SERVICES.fleet.host,
    "4",
  ),
];

export const UNCOVERED_ENTRIES: readonly string[] = [
  "platform-admin-web",
  "ops-console-web",
  "bank-console-web",
  "channel-partner-portal-web",
  "partner-booking-web",
  "referral-embed-web",
  "passenger-app-web",
  "driver-app (native mobile)",
  "passenger-app (native mobile)",
  "custom public domains (*.smarttransport.tw for dev consoles/portals)",
];

export const COVERED_ROLE_CODES = [
  "tenant_viewer",
  "agency_exporter",
  "fleet_partner_ops",
] as const;

export type UncoveredRoleKind =
  | "canonical_role_code"
  | "console_display_role"
  | "descriptive_identity_label";

export interface UncoveredRoleEntry {
  code: string;
  kind: UncoveredRoleKind;
  source: string;
  note?: string;
}

export const UNCOVERED_ROLES: readonly UncoveredRoleEntry[] = [
  // Canonical contract role codes (packages/contracts/src/iam-policy-catalog.ts,
  // packages/contracts/src/index.ts, packages/contracts/src/ops-job-roles.ts),
  // excluding the three codes covered by the password journey receipt:
  // tenant_viewer, agency_exporter, fleet_partner_ops.
  {
    code: "platform_admin",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/iam-policy-catalog.ts (IAM_ACTOR_POLICY_DEFINITIONS)",
    note: "Platform admin actor default role (platform-admin-web).",
  },
  {
    code: "ops_user",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/iam-policy-catalog.ts (IAM_ACTOR_POLICY_DEFINITIONS)",
    note: "Base Ops login role (ops-console-web).",
  },
  {
    code: "ops_observer",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/iam-policy-catalog.ts (IAM_ACTOR_POLICY_DEFINITIONS)",
    note: "Read-only Ops actor default role (cannot hold Ops job roles).",
  },
  {
    code: "ops_dispatcher",
    kind: "canonical_role_code",
    source: "packages/contracts/src/ops-job-roles.ts (OPS_JOB_ROLES)",
    note: "Ops job role held on top of ops_user.",
  },
  {
    code: "ops_manager",
    kind: "canonical_role_code",
    source: "packages/contracts/src/ops-job-roles.ts (OPS_JOB_ROLES)",
    note: "Ops job role held on top of ops_user.",
  },
  {
    code: "ops_approval_triage",
    kind: "canonical_role_code",
    source: "packages/contracts/src/ops-job-roles.ts (OPS_JOB_ROLES)",
    note: "Ops job role held on top of ops_user.",
  },
  {
    code: "ops_compliance",
    kind: "canonical_role_code",
    source: "packages/contracts/src/ops-job-roles.ts (OPS_JOB_ROLES)",
    note: "Ops job role held on top of ops_user.",
  },
  {
    code: "ops_finance_reviewer",
    kind: "canonical_role_code",
    source: "packages/contracts/src/ops-job-roles.ts (OPS_JOB_ROLES)",
    note: "Ops job role held on top of ops_user.",
  },
  {
    code: "tenant_admin",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/iam-policy-catalog.ts (IAM_TENANT_ROLE_POLICY_DEFINITIONS)",
    note: "Tenant administrator role (tenant-console-web / enterprise-dispatch-web).",
  },
  {
    code: "tenant_ops_admin",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/iam-policy-catalog.ts (IAM_TENANT_ROLE_POLICY_DEFINITIONS)",
    note: "Tenant operations administrator role (replaces non-existent tenant_ops label).",
  },
  {
    code: "tenant_finance_admin",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/iam-policy-catalog.ts (IAM_TENANT_ROLE_POLICY_DEFINITIONS)",
    note: "Tenant finance administrator role.",
  },
  {
    code: "agency_viewer",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/index.ts (AGENCY_ROLE_CODES) / packages/contracts/src/iam-policy-catalog.ts (IAM_AGENCY_ROLE_POLICY_DEFINITIONS)",
    note: "Read-only regulatory agency role (agency-portal-web); agency_admin does not exist in the catalog.",
  },
  {
    code: "fleet_partner_admin",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/index.ts (FLEET_STAFF_ROLE_CODES) / packages/contracts/src/iam-policy-catalog.ts (IAM_FLEET_ROLE_POLICY_DEFINITIONS)",
    note: "Fleet partner administrator role (fleet-partner-portal-web).",
  },
  {
    code: "fleet_partner_finance",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/index.ts (FLEET_STAFF_ROLE_CODES) / packages/contracts/src/iam-policy-catalog.ts (IAM_FLEET_ROLE_POLICY_DEFINITIONS)",
    note: "Fleet partner finance role (fleet-partner-portal-web).",
  },
  {
    code: "partner_user",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/iam-policy-catalog.ts (IAM_ACTOR_POLICY_DEFINITIONS)",
    note: "Individual vehicle owner Host (/host/*) on fleet-partner-portal-web.",
  },
  {
    code: "partner_api_key",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/iam-policy-catalog.ts (IAM_ACTOR_POLICY_DEFINITIONS) / apps/channel-partner-portal-web/lib/referral-bootstrap-identity.ts",
    note: "Used by channel-partner-portal-web bootstrap identity (x-roles: partner, x-role-families: partner); no channel_partner role code exists in code.",
  },
  {
    code: "driver_user",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/iam-policy-catalog.ts (IAM_ACTOR_POLICY_DEFINITIONS)",
    note: "Driver app actor default role.",
  },
  {
    code: "referral_passenger",
    kind: "canonical_role_code",
    source:
      "packages/contracts/src/iam-policy-catalog.ts (IAM_ACTOR_POLICY_DEFINITIONS)",
    note: "Referral embed / partner booking actor default role.",
  },
  // Bank console display roles (projected from canonical tenant roles; not separate IAM role codes).
  {
    code: "bank_program_admin",
    kind: "console_display_role",
    source:
      "apps/bank-console-web/lib/bank-dev-read-models.ts (BankConsoleRole) / apps/bank-console-web/lib/users-data.ts (bankUserDisplayRole)",
    note: "Display role projected from canonical tenant role tenant_admin.",
  },
  {
    code: "bank_ops_viewer",
    kind: "console_display_role",
    source:
      "apps/bank-console-web/lib/bank-dev-read-models.ts (BankConsoleRole) / apps/bank-console-web/lib/users-data.ts (bankUserDisplayRole)",
    note: "Display role projected from canonical tenant roles tenant_ops_admin / tenant_viewer.",
  },
  {
    code: "bank_finance",
    kind: "console_display_role",
    source:
      "apps/bank-console-web/lib/bank-dev-read-models.ts (BankConsoleRole) / apps/bank-console-web/lib/users-data.ts (bankUserDisplayRole)",
    note: "Display role projected from canonical tenant role tenant_finance_admin.",
  },
  // Descriptive identity/access labels (not IAM roleCodes).
  {
    code: "platform_workforce_iap",
    kind: "descriptive_identity_label",
    source: "SR-LIVE-ENTRY-001 (Cloud Run IAP workforce access)",
    note: "Descriptive label for Cloud Run IAP workforce principal on platform-admin-web; not an IAM roleCode.",
  },
  {
    code: "ops_workforce_iap",
    kind: "descriptive_identity_label",
    source: "SR-LIVE-ENTRY-001 (Cloud Run IAP workforce access)",
    note: "Descriptive label for Cloud Run IAP workforce principal on ops-console-web; not an IAM roleCode.",
  },
  {
    code: "passenger_app_account",
    kind: "descriptive_identity_label",
    source: "passenger-app-web / passenger-app (native mobile)",
    note: "Descriptive label for passenger login identity outside the IAM role catalog; not an IAM roleCode.",
  },
  {
    code: "unauthorized_negative_account",
    kind: "descriptive_identity_label",
    source: "SR-LIVE-ENTRY-001 (negative authorization check)",
    note: "Descriptive label for negative-test account with no authorized role binding; not an IAM roleCode.",
  },
];

export type AcceptanceEvidenceStatus = "candidate_evidence" | "missing";

export type RequiredAcceptanceKey =
  | "authorized_environment_change"
  | "public_dns_tls_readback"
  | "legitimate_role_accounts"
  | "live_candidate_sha";

export interface AcceptanceItemAssessment {
  key: RequiredAcceptanceKey;
  status: AcceptanceEvidenceStatus;
  partial: boolean;
  summary: string;
  missingGaps: string[];
}

export interface PortalReconciliationResult {
  portal: string;
  realm: string;
  origin: string | null;
  expectedSha: string;
  observedSha: string | null;
  observedRevision: string | null;
  invitationModelKind: string | null;
  status: "passed" | "failed" | "not_run";
  loginStepsVerified: string[];
  missingLoginSteps: string[];
  missingOtherSteps: string[];
  reasons: string[];
  caveats: string[];
}

export interface CleanupAccountStatus {
  account: string;
  member: string | null;
  totp: string | null;
  reusable: boolean | null;
  disabled: boolean;
}

export interface EntryReceiptReconciliationReport {
  tool: "sr-live-entry-001/entry-receipt-reconciliation";
  parentTaskId: "SR-LIVE-ENTRY-001";
  formalAcceptance: "not_decided_here";
  receiptCheckStatus: "passed" | "failed";
  expectedSha: string;
  receiptSha256: string | null;
  generatedAt: string | null;
  api: {
    origin: string | null;
    expectedSha: string;
    observedSha: string | null;
    observedRevision: string | null;
    status: "passed" | "failed";
    reasons: string[];
  };
  runtimeUnchanged: boolean | null;
  portals: PortalReconciliationResult[];
  cleanup: {
    status: "passed" | "failed";
    accounts: CleanupAccountStatus[];
    reasons: string[];
  };
  caveats: {
    totpSource: {
      kind: string | null;
      label: string | null;
      physicalAuthenticator: boolean | null;
      note: string;
    };
    enterpriseSharedInvitation: {
      sharedWithPortal: string | null;
      hasSeparateInvitationUrl: boolean | null;
      note: string;
    };
  };
  uncoveredEntries: readonly string[];
  uncoveredRoles: readonly UncoveredRoleEntry[];
  acceptanceItems: Record<RequiredAcceptanceKey, AcceptanceItemAssessment>;
  reasons: string[];
}

export class EntryReceiptReconciliationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EntryReceiptReconciliationError";
  }
}

export function computeReceiptSha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function isExpectedSharedDevOrigin(
  origin: string | null,
  expectedHost: string,
): boolean {
  if (!origin) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.hostname === expectedHost &&
    parsed.hostname.endsWith(".a.run.app") &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.origin === origin
  );
}

function findMatchingStep(
  steps: readonly JourneyStepReceipt[],
  expectation: StepExpectation,
): JourneyStepReceipt | undefined {
  return steps.find(
    (step) =>
      step.step === expectation.step &&
      step.status === expectation.status &&
      (expectation.outcome === undefined ||
        step.outcome === expectation.outcome),
  );
}

function reconcilePortal(
  expectation: PortalExpectation,
  portalEntry: PortalReceipt | undefined,
  expectedSha: string,
): PortalReconciliationResult {
  const caveats: string[] = [];
  if (expectation.portal === "enterprise-dispatch-web") {
    caveats.push(
      "Uses shared_invitation via tenant-console-web for invitation and initial password setup (no separate enterprise /invite URL); enrolls and verifies its own TOTP on enterprise-dispatch-web (/account/security/totp, step 2c).",
    );
  }

  if (!portalEntry) {
    return {
      portal: expectation.portal,
      realm: expectation.realm,
      origin: null,
      expectedSha,
      observedSha: null,
      observedRevision: null,
      invitationModelKind: null,
      status: "not_run",
      loginStepsVerified: [],
      missingLoginSteps: expectation.requiredLoginSteps.map((s) => s.step),
      missingOtherSteps: expectation.requiredOtherSteps.map((s) => s.step),
      reasons: [`Portal "${expectation.portal}" is missing from receipt.`],
      caveats,
    };
  }

  const reasons: string[] = [];
  const origin = readString(portalEntry.origin);
  const observedSha = readString(portalEntry.observedSha);
  const observedRevision = readString(portalEntry.observedRevision);
  const invitationModelKind = isRecord(portalEntry.invitationModel)
    ? readString(portalEntry.invitationModel.kind)
    : null;
  const steps = Array.isArray(portalEntry.steps) ? portalEntry.steps : [];

  if (portalEntry.status === "not_run") {
    const notRunReason = readString(portalEntry.notRunReason) ?? "unspecified";
    reasons.push(
      `Portal "${expectation.portal}" was not_run (reason: ${notRunReason}).`,
    );
  } else if (portalEntry.status !== "passed") {
    reasons.push(
      `Portal "${expectation.portal}" reported status "${String(portalEntry.status)}", expected "passed".`,
    );
  }

  if (portalEntry.failure !== null && portalEntry.failure !== undefined) {
    reasons.push(
      `Portal "${expectation.portal}" recorded a failure object instead of null.`,
    );
  }
  if (
    portalEntry.notRunReason !== null &&
    portalEntry.notRunReason !== undefined
  ) {
    reasons.push(
      `Portal "${expectation.portal}" recorded notRunReason "${String(portalEntry.notRunReason)}".`,
    );
  }
  if (!isExpectedSharedDevOrigin(origin, expectation.expectedHost)) {
    reasons.push(
      `Portal "${expectation.portal}" origin "${origin ?? "(missing)"}" does not match expected shared-dev Cloud Run origin "${expectation.expectedOrigin}".`,
    );
  }
  if (observedSha !== expectedSha) {
    reasons.push(
      `Portal "${expectation.portal}" observedSha "${observedSha ?? "(missing)"}" does not match expected SHA "${expectedSha}".`,
    );
  }
  if (portalEntry.sha !== expectedSha) {
    reasons.push(
      `Portal "${expectation.portal}" configured sha "${String(portalEntry.sha)}" does not match expected SHA "${expectedSha}".`,
    );
  }
  if (portalEntry.realm !== expectation.realm) {
    reasons.push(
      `Portal "${expectation.portal}" realm "${String(portalEntry.realm)}" does not match expected "${expectation.realm}".`,
    );
  }
  if (invitationModelKind !== expectation.invitationModelKind) {
    reasons.push(
      `Portal "${expectation.portal}" invitationModel.kind "${invitationModelKind ?? "(missing)"}" does not match expected "${expectation.invitationModelKind}".`,
    );
  }

  const loginStepsVerified: string[] = [];
  const missingLoginSteps: string[] = [];
  for (const stepExp of expectation.requiredLoginSteps) {
    if (findMatchingStep(steps, stepExp)) {
      loginStepsVerified.push(stepExp.step);
    } else {
      missingLoginSteps.push(stepExp.step);
    }
  }
  if (missingLoginSteps.length > 0) {
    reasons.push(
      `Portal "${expectation.portal}" is missing required login step(s): ${missingLoginSteps.join(", ")}.`,
    );
  }

  const missingOtherSteps: string[] = [];
  for (const stepExp of expectation.requiredOtherSteps) {
    if (!findMatchingStep(steps, stepExp)) {
      missingOtherSteps.push(stepExp.step);
    }
  }
  if (missingOtherSteps.length > 0) {
    reasons.push(
      `Portal "${expectation.portal}" is missing required lifecycle step(s): ${missingOtherSteps.join(", ")}.`,
    );
  }

  const status: PortalReconciliationResult["status"] =
    portalEntry.status === "not_run"
      ? "not_run"
      : reasons.length === 0
        ? "passed"
        : "failed";

  return {
    portal: expectation.portal,
    realm: expectation.realm,
    origin,
    expectedSha,
    observedSha,
    observedRevision,
    invitationModelKind,
    status,
    loginStepsVerified,
    missingLoginSteps,
    missingOtherSteps,
    reasons,
    caveats,
  };
}

function reconcileCleanup(cleanupRaw: unknown): {
  status: "passed" | "failed";
  accounts: CleanupAccountStatus[];
  reasons: string[];
} {
  const reasons: string[] = [];
  const entries = Array.isArray(cleanupRaw)
    ? (cleanupRaw as CleanupReceipt[])
    : [];
  const accounts: CleanupAccountStatus[] = [];

  for (const accountName of EXPECTED_CLEANUP_ACCOUNTS) {
    const entry = entries.find(
      (item) => isRecord(item) && item.account === accountName,
    );
    if (!entry) {
      reasons.push(
        `Cleanup entry for test account "${accountName}" is missing.`,
      );
      accounts.push({
        account: accountName,
        member: null,
        totp: null,
        reusable: null,
        disabled: false,
      });
      continue;
    }

    const member = readString(entry.member);
    const totp = readString(entry.totp);
    const reusable = readBoolean(entry.reusable);
    const disabled = member === "disabled";

    if (!disabled) {
      reasons.push(
        `Test member "${accountName}" is not disabled (member: "${member ?? "(missing)"}").`,
      );
    }

    accounts.push({
      account: accountName,
      member,
      totp,
      reusable,
      disabled,
    });
  }

  return {
    status: reasons.length === 0 ? "passed" : "failed",
    accounts,
    reasons,
  };
}

function buildAcceptanceItems(params: {
  isAuthenticSharedDevReceipt: boolean;
  apiOriginValid: boolean;
  versionAligned: boolean;
  portalsAllPassed: boolean;
  cleanupPassed: boolean;
  physicalAuthenticator: boolean | null;
}): Record<RequiredAcceptanceKey, AcceptanceItemAssessment> {
  const {
    isAuthenticSharedDevReceipt,
    apiOriginValid,
    versionAligned,
    portalsAllPassed,
    cleanupPassed,
    physicalAuthenticator,
  } = params;

  const hasLiveVersionEvidence = isAuthenticSharedDevReceipt && versionAligned;
  const hasPartialRoleEvidence =
    isAuthenticSharedDevReceipt &&
    apiOriginValid &&
    portalsAllPassed &&
    cleanupPassed;

  const missingCanonicalRoles = UNCOVERED_ROLES.filter(
    (entry) => entry.kind === "canonical_role_code",
  ).map((entry) => entry.code);
  const missingDisplayRoles = UNCOVERED_ROLES.filter(
    (entry) => entry.kind === "console_display_role",
  ).map((entry) => entry.code);
  const missingIdentityLabels = UNCOVERED_ROLES.filter(
    (entry) => entry.kind === "descriptive_identity_label",
  ).map((entry) => entry.code);

  return {
    authorized_environment_change: {
      key: "authorized_environment_change",
      status: "missing",
      partial: false,
      summary:
        "No authorized IAM/OAuth/domain/IAP change record is carried by a password-journey receipt.",
      missingGaps: [
        "Authorized shared-dev custom domain mapping and DNS CNAME cutover evidence.",
        "Authorized Cloud Run IAP enablement with named workforce principals and DEV_IAP_CLIENT_ID.",
        "Google OAuth client authorized redirect URIs evidence for custom domains and agency portal.",
      ],
    },
    public_dns_tls_readback: {
      key: "public_dns_tls_readback",
      status: "missing",
      partial: false,
      summary:
        "Password-journey receipt only covers *.a.run.app origins and cannot substitute for public DNS/TLS readback.",
      missingGaps: [
        "Read-only DNS CNAME/A and TLS certificate readback for shared-dev console/portal custom public domains (Cloud Run *.a.run.app URLs excluded).",
        "Timestamped live DNS/TLS readback observations are recorded outside this offline tool in docs/04-uat/system-remediation-20260906/SR-LIVE-ENTRY-001.md §5 and must be re-verified whenever domain mappings change.",
      ],
    },
    legitimate_role_accounts: {
      key: "legitimate_role_accounts",
      status: hasPartialRoleEvidence ? "candidate_evidence" : "missing",
      partial: hasPartialRoleEvidence,
      summary: hasPartialRoleEvidence
        ? "Partial candidate evidence only: covers password+TOTP lifecycle for tenant_viewer (shared with enterprise-dispatch-web), agency_exporter, and fleet_partner_ops using simulated TOTP."
        : "No qualifying shared_dev_run receipt evidence for role accounts.",
      missingGaps: [
        physicalAuthenticator === true
          ? "Missing non-password-journey role accounts listed in uncoveredRoles."
          : "TOTP codes were produced by a programmatic simulated authenticator (physicalAuthenticator: false), not a physical device.",
        "Enterprise portal shares tenant-console-web invitation and initial password setup (hasSeparateInvitationUrl: false; password reset mail targets tenant-console-web), while TOTP enrollment is verified on enterprise-dispatch-web itself.",
        "Missing human Google OIDC login, Cloud Run IAP workforce login, and unauthorized negative-account check.",
        `Missing canonical role codes (${missingCanonicalRoles.length}): ${missingCanonicalRoles.join(", ")}.`,
        `Missing bank console display roles (${missingDisplayRoles.length}, projected from canonical tenant roles): ${missingDisplayRoles.join(", ")}.`,
        `Missing non-IAM descriptive identity labels (${missingIdentityLabels.length}): ${missingIdentityLabels.join(", ")}.`,
      ],
    },
    live_candidate_sha: {
      key: "live_candidate_sha",
      status: hasLiveVersionEvidence ? "candidate_evidence" : "missing",
      partial: hasLiveVersionEvidence,
      summary: hasLiveVersionEvidence
        ? "Partial candidate evidence only: API and the 4 password-journey portals reported the expected SHA with runtimeUnchanged=true on *.a.run.app."
        : "Candidate SHA alignment could not be verified from this receipt.",
      missingGaps: [
        "Does not cover platform-admin-web, ops-console-web, bank-console-web, channel-partner-portal-web, partner-booking-web, referral-embed-web, or passenger-app-web.",
        "Bound to *.a.run.app services only; does not establish live_candidate_sha on shared-dev custom public domains.",
      ],
    },
  };
}

export interface ReconcileReceiptOptions {
  expectedSha: string;
  receiptSha256?: string | null;
}

export function reconcileEntryReceipt(
  receiptInput: unknown,
  options: ReconcileReceiptOptions,
): EntryReceiptReconciliationReport {
  const expectedSha = options.expectedSha.trim();
  if (!FULL_SHA_PATTERN.test(expectedSha)) {
    throw new EntryReceiptReconciliationError(
      `expectedSha must be a full 40-character lowercase hex commit SHA, got: "${expectedSha}".`,
    );
  }
  const receiptSha256 = options.receiptSha256 ?? null;
  if (receiptSha256 !== null && !SHA256_PATTERN.test(receiptSha256)) {
    throw new EntryReceiptReconciliationError(
      `receiptSha256 must be a 64-character lowercase hex digest, got: "${receiptSha256}".`,
    );
  }

  const reasons: string[] = [];
  if (!isRecord(receiptInput)) {
    reasons.push("Receipt payload must be a JSON object.");
    return {
      tool: "sr-live-entry-001/entry-receipt-reconciliation",
      parentTaskId: "SR-LIVE-ENTRY-001",
      formalAcceptance: "not_decided_here",
      receiptCheckStatus: "failed",
      expectedSha,
      receiptSha256,
      generatedAt: null,
      api: {
        origin: null,
        expectedSha,
        observedSha: null,
        observedRevision: null,
        status: "failed",
        reasons: ["Receipt payload is not an object."],
      },
      runtimeUnchanged: null,
      portals: PORTAL_EXPECTATIONS.map((exp) =>
        reconcilePortal(exp, undefined, expectedSha),
      ),
      cleanup: {
        status: "failed",
        accounts: [],
        reasons: ["Receipt payload is not an object."],
      },
      caveats: {
        totpSource: {
          kind: null,
          label: null,
          physicalAuthenticator: null,
          note: "Receipt payload is invalid; TOTP provenance could not be read.",
        },
        enterpriseSharedInvitation: {
          sharedWithPortal: null,
          hasSeparateInvitationUrl: null,
          note: "Receipt payload is invalid; enterprise invitation model could not be read.",
        },
      },
      uncoveredEntries: UNCOVERED_ENTRIES,
      uncoveredRoles: UNCOVERED_ROLES,
      acceptanceItems: buildAcceptanceItems({
        isAuthenticSharedDevReceipt: false,
        apiOriginValid: false,
        versionAligned: false,
        portalsAllPassed: false,
        cleanupPassed: false,
        physicalAuthenticator: null,
      }),
      reasons,
    };
  }

  const receipt = receiptInput as unknown as JourneyReceipt;

  const schemaOk = receipt.schema === EXPECTED_SCHEMA;
  if (!schemaOk) {
    reasons.push(
      `Receipt schema "${String(receipt.schema)}" does not equal "${EXPECTED_SCHEMA}".`,
    );
  }

  const evidenceClassOk = receipt.evidenceClass === "shared_dev_run";
  if (!evidenceClassOk) {
    reasons.push(
      `Receipt evidenceClass "${String(receipt.evidenceClass)}" does not equal "shared_dev_run".`,
    );
  }

  const phaseOk = receipt.phase === "completed";
  if (!phaseOk) {
    reasons.push(
      `Receipt phase "${String(receipt.phase)}" does not equal "completed".`,
    );
  }

  const outcomeOk = receipt.outcome === "passed";
  if (!outcomeOk) {
    reasons.push(
      `Receipt outcome "${String(receipt.outcome)}" does not equal "passed".`,
    );
  }

  const isAuthenticSharedDevReceipt =
    schemaOk && evidenceClassOk && phaseOk && outcomeOk;

  const apiReasons: string[] = [];
  const apiRecord = isRecord(receipt.api) ? receipt.api : null;
  const apiOrigin = apiRecord ? readString(apiRecord.origin) : null;
  const apiObservedSha = apiRecord ? readString(apiRecord.observedSha) : null;
  const apiObservedRevision = apiRecord
    ? readString(apiRecord.observedRevision)
    : null;
  const apiFailure = apiRecord ? apiRecord.failure : undefined;

  const apiOriginValid = isExpectedSharedDevOrigin(
    apiOrigin,
    SHARED_DEV_SERVICES.api.host,
  );

  if (!apiRecord) {
    apiReasons.push("Receipt api section is missing.");
  } else {
    if (!apiOriginValid) {
      apiReasons.push(
        `API origin "${apiOrigin ?? "(missing)"}" does not match expected shared-dev Cloud Run origin "https://${SHARED_DEV_SERVICES.api.host}".`,
      );
    }
    if (apiObservedSha !== expectedSha) {
      apiReasons.push(
        `API observedSha "${apiObservedSha ?? "(missing)"}" does not match expected SHA "${expectedSha}".`,
      );
    }
    if (apiRecord.sha !== expectedSha) {
      apiReasons.push(
        `API configured sha "${String(apiRecord.sha)}" does not match expected SHA "${expectedSha}".`,
      );
    }
    if (apiFailure !== null && apiFailure !== undefined) {
      apiReasons.push(
        `API recorded failure "${String(apiFailure)}" instead of null.`,
      );
    }
  }
  const apiStatus: "passed" | "failed" =
    apiReasons.length === 0 ? "passed" : "failed";
  reasons.push(...apiReasons);

  const runtimeUnchanged = readBoolean(receipt.runtimeUnchanged);
  if (runtimeUnchanged !== true) {
    reasons.push(
      `Receipt runtimeUnchanged must be true, got ${String(receipt.runtimeUnchanged)}.`,
    );
  }

  const portalsArray = Array.isArray(receipt.portals) ? receipt.portals : [];
  const portals = PORTAL_EXPECTATIONS.map((expectation) => {
    const entry = portalsArray.find(
      (item) => isRecord(item) && item.portal === expectation.portal,
    );
    return reconcilePortal(expectation, entry, expectedSha);
  });
  for (const portalResult of portals) {
    reasons.push(...portalResult.reasons);
  }

  const cleanup = reconcileCleanup(receipt.cleanup);
  reasons.push(...cleanup.reasons);

  const totpRecord = isRecord(receipt.totpSource) ? receipt.totpSource : null;
  const totpKind = totpRecord ? readString(totpRecord.kind) : null;
  const totpLabel = totpRecord ? readString(totpRecord.label) : null;
  const physicalAuthenticator = totpRecord
    ? readBoolean(totpRecord.physicalAuthenticator)
    : null;

  const enterpriseEntry = portalsArray.find(
    (item) => isRecord(item) && item.portal === "enterprise-dispatch-web",
  );
  const enterpriseInv =
    enterpriseEntry && isRecord(enterpriseEntry.invitationModel)
      ? enterpriseEntry.invitationModel
      : null;

  const portalsVersionAligned = PORTAL_EXPECTATIONS.every(
    (expectation, index) => {
      const portalResult = portals[index]!;
      const rawPortalEntry = portalsArray.find(
        (item) => isRecord(item) && item.portal === expectation.portal,
      );
      return (
        portalResult.observedSha === expectedSha &&
        rawPortalEntry?.sha === expectedSha &&
        isExpectedSharedDevOrigin(portalResult.origin, expectation.expectedHost)
      );
    },
  );
  const versionAligned =
    apiStatus === "passed" &&
    runtimeUnchanged === true &&
    portalsVersionAligned;
  const portalsAllPassed = portals.every((p) => p.status === "passed");
  const cleanupPassed = cleanup.status === "passed";

  const report: EntryReceiptReconciliationReport = {
    tool: "sr-live-entry-001/entry-receipt-reconciliation",
    parentTaskId: "SR-LIVE-ENTRY-001",
    formalAcceptance: "not_decided_here",
    receiptCheckStatus: reasons.length === 0 ? "passed" : "failed",
    expectedSha,
    receiptSha256,
    generatedAt: readString(receipt.generatedAt),
    api: {
      origin: apiOrigin,
      expectedSha,
      observedSha: apiObservedSha,
      observedRevision: apiObservedRevision,
      status: apiStatus,
      reasons: apiReasons,
    },
    runtimeUnchanged,
    portals,
    cleanup,
    caveats: {
      totpSource: {
        kind: totpKind,
        label: totpLabel,
        physicalAuthenticator,
        note:
          physicalAuthenticator === true
            ? "Physical authenticator recorded."
            : "Verification codes came from a programmatic simulated authenticator device (real backend RFC 6238 verification), not a physical device.",
      },
      enterpriseSharedInvitation: {
        sharedWithPortal: enterpriseInv
          ? readString(enterpriseInv.sharedWithPortal)
          : null,
        hasSeparateInvitationUrl: enterpriseInv
          ? readBoolean(enterpriseInv.hasSeparateInvitationUrl)
          : null,
        note: "enterprise-dispatch-web shares tenant-console-web's invitation and initial password setup (no separate /invite flow; password reset mail targets tenant-console-web), and enrolls/verifies its own TOTP on enterprise-dispatch-web (/account/security/totp).",
      },
    },
    uncoveredEntries: UNCOVERED_ENTRIES,
    uncoveredRoles: UNCOVERED_ROLES,
    acceptanceItems: buildAcceptanceItems({
      isAuthenticSharedDevReceipt,
      apiOriginValid,
      versionAligned,
      portalsAllPassed,
      cleanupPassed,
      physicalAuthenticator,
    }),
    reasons,
  };

  assertReportContainsNoLeaks(report);
  return report;
}

export function reconcileEntryReceiptJson(
  rawJson: string,
  options: { expectedSha: string; expectedReceiptSha256?: string },
): EntryReceiptReconciliationReport {
  const actualSha256 = computeReceiptSha256(rawJson);
  if (options.expectedReceiptSha256 !== undefined) {
    const expectedDigest = options.expectedReceiptSha256.trim().toLowerCase();
    if (!SHA256_PATTERN.test(expectedDigest)) {
      throw new EntryReceiptReconciliationError(
        `expectedReceiptSha256 must be a 64-character hex digest, got: "${expectedDigest}".`,
      );
    }
    if (actualSha256 !== expectedDigest) {
      throw new EntryReceiptReconciliationError(
        `Receipt sha256 mismatch: expected ${expectedDigest}, got ${actualSha256}.`,
      );
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new EntryReceiptReconciliationError(
      `Receipt JSON could not be parsed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return reconcileEntryReceipt(parsed, {
    expectedSha: options.expectedSha,
    receiptSha256: actualSha256,
  });
}

export function assertReportContainsNoLeaks(
  report: EntryReceiptReconciliationReport,
): void {
  const serialized = JSON.stringify(report);
  assertNoLeakedSecretsInEvidence(serialized, []);
  if (EMAIL_PATTERN.test(serialized)) {
    throw new EntryReceiptReconciliationError(
      "Reconciliation report unexpectedly contains an email-like string.",
    );
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      receipt: { type: "string" },
      "expected-sha": { type: "string" },
      "expected-receipt-sha256": { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  const receiptPath = values.receipt?.trim();
  const expectedSha = values["expected-sha"]?.trim();
  if (!receiptPath || !expectedSha) {
    throw new EntryReceiptReconciliationError(
      "Usage: tsx entry-receipt-reconciliation.ts --receipt <path> --expected-sha <40-hex> [--expected-receipt-sha256 <64-hex>] [--json]",
    );
  }

  const rawBytes = readFileSync(resolve(receiptPath));
  const rawText = rawBytes.toString("utf-8");
  const fileSha256 = computeReceiptSha256(rawBytes);
  const expectedDigest = values["expected-receipt-sha256"]
    ?.trim()
    .toLowerCase();
  if (expectedDigest !== undefined && fileSha256 !== expectedDigest) {
    throw new EntryReceiptReconciliationError(
      `Receipt sha256 mismatch: expected ${expectedDigest}, got ${fileSha256}.`,
    );
  }

  const report = reconcileEntryReceiptJson(rawText, {
    expectedSha,
    ...(expectedDigest !== undefined
      ? { expectedReceiptSha256: expectedDigest }
      : {}),
  });
  report.receiptSha256 = fileSha256;

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `SR-LIVE-ENTRY-001 receipt check: ${report.receiptCheckStatus} (formalAcceptance=${report.formalAcceptance})`,
    );
    console.log(`Receipt SHA-256: ${report.receiptSha256}`);
    console.log(
      `API: ${report.api.status} (${report.api.observedSha ?? "missing"} / ${report.api.observedRevision ?? "missing"})`,
    );
    for (const portal of report.portals) {
      console.log(
        `  - ${portal.portal}: ${portal.status} (${portal.observedSha ?? "missing"} / ${portal.observedRevision ?? "missing"})`,
      );
    }
    console.log(`runtimeUnchanged: ${String(report.runtimeUnchanged)}`);
    console.log(`cleanup: ${report.cleanup.status}`);
    for (const item of Object.values(report.acceptanceItems)) {
      console.log(
        `  * ${item.key}: ${item.status}${item.partial ? " (partial)" : ""}`,
      );
    }
    for (const reason of report.reasons) {
      console.error(`  [FAIL] ${reason}`);
    }
  }

  process.exitCode = report.receiptCheckStatus === "passed" ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    console.error(
      `entry-receipt-reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
  }
}
