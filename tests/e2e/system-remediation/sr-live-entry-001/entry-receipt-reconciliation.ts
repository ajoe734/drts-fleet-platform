/**
 * SR-LIVE-ENTRY-001-DEV-2: shared-dev password-journey receipt reconciliation.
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

import type {
  CleanupReceipt,
  JourneyReceipt,
  JourneyStepReceipt,
  PortalReceipt,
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
  invitationModelKind: PortalReceipt["invitationModel"]["kind"];
  requiredLoginSteps: readonly StepExpectation[];
  requiredOtherSteps: readonly StepExpectation[];
}

function directPortalExpectation(
  portal: string,
  realm: PortalReceipt["realm"],
  prefix: "1" | "3" | "4",
): PortalExpectation {
  return {
    portal,
    realm,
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
  directPortalExpectation("tenant-console-web", "tenant", "1"),
  {
    portal: "enterprise-dispatch-web",
    realm: "tenant",
    invitationModelKind: "shared_invitation",
    requiredLoginSteps: [
      {
        step: "2a",
        status: 200,
        outcome: "auth_required_gate_navigated_to_login",
      },
      {
        step: "2b",
        status: 200,
        outcome: "shared_tenant_member_password_and_totp_login",
      },
      {
        step: "2d2",
        status: 401,
        outcome: "replaced_password_rejected_with_a_valid_code",
      },
      {
        step: "2e",
        status: 200,
        outcome: "reauthenticated_with_new_password_and_totp",
      },
    ],
    requiredOtherSteps: [
      { step: "2c", status: 200 },
      { step: "2d", status: 201 },
    ],
  },
  directPortalExpectation("agency-portal-web", "agency", "3"),
  directPortalExpectation("fleet-partner-portal-web", "partner", "4"),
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

export const UNCOVERED_ROLES: readonly string[] = [
  "platform_admin",
  "platform_workforce (IAP)",
  "ops_dispatcher",
  "ops_workforce (IAP)",
  "tenant_admin",
  "tenant_ops",
  "agency_admin",
  "fleet_partner_admin",
  "bank_finance",
  "bank_ops_viewer",
  "channel_partner",
  "driver",
  "passenger",
  "unauthorized",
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
  uncoveredRoles: readonly string[];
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
      "Uses shared_invitation via tenant-console-web; no separate enterprise /invite, password setup, or TOTP enrollment step.",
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
  versionAligned: boolean;
  portalsAllPassed: boolean;
  cleanupPassed: boolean;
  physicalAuthenticator: boolean | null;
}): Record<RequiredAcceptanceKey, AcceptanceItemAssessment> {
  const {
    isAuthenticSharedDevReceipt,
    versionAligned,
    portalsAllPassed,
    cleanupPassed,
    physicalAuthenticator,
  } = params;

  const hasLiveVersionEvidence = isAuthenticSharedDevReceipt && versionAligned;
  const hasPartialRoleEvidence =
    isAuthenticSharedDevReceipt && portalsAllPassed && cleanupPassed;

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
        "Read-only DNS CNAME/A and TLS certificate readback for shared-dev console/portal custom domains (run.app URLs excluded).",
        "agency.smarttransport.tw has no DNS record or TLS certificate.",
        "fleets/ops/partners/dispatch/bank/channel/tenant/refer.smarttransport.tw resolve to the separate prod origin (not shared dev).",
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
        "Enterprise portal shares tenant invitation/password/TOTP enrollment instead of running separate steps.",
        "Missing human Google OIDC login, Cloud Run IAP workforce login, and unauthorized negative-account check.",
        "Missing platform_admin, ops_dispatcher, tenant_admin, tenant_ops, agency_admin, fleet_partner_admin, bank_finance, bank_ops_viewer, channel_partner, driver, and passenger accounts.",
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

  if (!apiRecord) {
    apiReasons.push("Receipt api section is missing.");
  } else {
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

  const portalsVersionAligned = portals.every(
    (p) => p.observedSha === expectedSha,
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
        note: "enterprise-dispatch-web shares tenant-console-web's invitation, password setup, and TOTP enrollment; it does not have a separate /invite flow.",
      },
    },
    uncoveredEntries: UNCOVERED_ENTRIES,
    uncoveredRoles: UNCOVERED_ROLES,
    acceptanceItems: buildAcceptanceItems({
      isAuthenticSharedDevReceipt,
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
      `SR-LIVE-ENTRY-001-DEV-2 receipt check: ${report.receiptCheckStatus} (formalAcceptance=${report.formalAcceptance})`,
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
