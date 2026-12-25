import {
  AGENCY_ROLE_CODES,
  FLEET_STAFF_ROLE_CODES,
  IAM_ACTOR_POLICY_DEFINITIONS,
  IAM_AGENCY_ROLE_CODES,
  IAM_FLEET_ROLE_POLICY_DEFINITIONS,
  IAM_TENANT_ROLE_POLICY_DEFINITIONS,
  OPS_JOB_ROLES,
} from "@drts/contracts";
import { describe, expect, it } from "vitest";

import {
  SHARED_DEV_SERVICES,
  type CleanupReceipt,
  type JourneyReceipt,
  type JourneyStepReceipt,
  type PortalReceipt,
} from "../../../e2e/agency-portal-business/shared-dev-password-journey";
import { assertNoLeakedSecretsInEvidence } from "../../../e2e/agency-portal-business/totp-authenticator-fixture";
import {
  COVERED_ROLE_CODES,
  computeReceiptSha256,
  EntryReceiptReconciliationError,
  reconcileEntryReceipt,
  reconcileEntryReceiptJson,
  UNCOVERED_ROLES,
} from "../../../e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation";

const VALID_SHA = "1".repeat(40);
const OTHER_SHA = "2".repeat(40);
const VALID_RECEIPT_SHA256 = "a".repeat(64);
const WRONG_RECEIPT_SHA256 = "b".repeat(64);
const SIMULATED_TOTP_LABEL =
  "simulated_totp_authenticator_fixture (real_backend_rfc6238_verification)";

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

function directPortalSteps(prefix: "1" | "3" | "4"): JourneyStepReceipt[] {
  return [
    {
      step: `${prefix}_invite`,
      path: "/invite?token=[REDACTED_TOKEN]",
      status: 201,
      outcome: "invitation_issued_and_new_mail_received",
      screenshot: null,
    },
    {
      step: `${prefix}a`,
      path: "/invite?token=[REDACTED_TOKEN]",
      status: 201,
      outcome: "invitation_accepted_and_password_persisted",
      screenshot: null,
    },
    {
      step: `${prefix}b`,
      path: "/login",
      status: 200,
      outcome: "initial_password_login",
      screenshot: `.artifacts/shared-dev-password-journey/screenshots/${prefix}b.png`,
    },
    {
      step: `${prefix}c`,
      path: "/account/security/totp",
      status: 201,
      outcome: "totp_enrolled_confirmed_and_recovery_codes_issued",
      screenshot: null,
      totpSource: SIMULATED_TOTP_LABEL,
    },
    {
      step: `${prefix}d`,
      path: "/account/security",
      status: 200,
      outcome: "session_inventory_verified_and_signed_out",
      screenshot: `.artifacts/shared-dev-password-journey/screenshots/${prefix}d.png`,
    },
    {
      step: `${prefix}d2`,
      path: "/login",
      status: 401,
      outcome: "enrolled_second_factor_is_required",
      screenshot: `.artifacts/shared-dev-password-journey/screenshots/${prefix}d2.png`,
    },
    {
      step: `${prefix}e`,
      path: "/login",
      status: 200,
      outcome: "password_and_totp_login",
      screenshot: `.artifacts/shared-dev-password-journey/screenshots/${prefix}e.png`,
      totpSource: SIMULATED_TOTP_LABEL,
    },
    {
      step: `${prefix}e2`,
      path: "/account/security",
      status: 200,
      outcome: "session_inventory_verified_and_signed_out",
      screenshot: `.artifacts/shared-dev-password-journey/screenshots/${prefix}e2.png`,
    },
    {
      step: `${prefix}f`,
      path: "/reset-password?token=[REDACTED_TOKEN]",
      status: 201,
      outcome: "password_reset_confirmed",
      screenshot: `.artifacts/shared-dev-password-journey/screenshots/${prefix}f.png`,
    },
    {
      step: `${prefix}f2`,
      path: "/login",
      status: 401,
      outcome: "replaced_password_rejected_with_a_valid_code",
      screenshot: `.artifacts/shared-dev-password-journey/screenshots/${prefix}f2.png`,
      totpSource: SIMULATED_TOTP_LABEL,
    },
    {
      step: `${prefix}g`,
      path: "/login",
      status: 200,
      outcome: "reauthenticated_with_new_password_and_totp",
      screenshot: `.artifacts/shared-dev-password-journey/screenshots/${prefix}g.png`,
      totpSource: SIMULATED_TOTP_LABEL,
    },
  ];
}

function enterprisePortalSteps(): JourneyStepReceipt[] {
  return [
    {
      step: "2a",
      path: "/ -> /login",
      status: 200,
      outcome: "auth_required_gate_navigated_to_login",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2a.png",
    },
    {
      step: "2b",
      path: "/login",
      status: 200,
      outcome: "shared_tenant_member_password_login",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2b.png",
    },
    {
      step: "2c",
      path: "/account/security/totp",
      status: 201,
      outcome: "totp_enrolled_confirmed_and_recovery_codes_issued",
      screenshot: null,
      totpSource: SIMULATED_TOTP_LABEL,
    },
    {
      step: "2d",
      path: "/account/security",
      status: 200,
      outcome: "session_inventory_verified_and_signed_out",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2d.png",
    },
    {
      step: "2d2",
      path: "/login",
      status: 401,
      outcome: "enrolled_second_factor_is_required",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2d2.png",
    },
    {
      step: "2e",
      path: "/login",
      status: 200,
      outcome: "password_and_totp_login",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2e.png",
      totpSource: SIMULATED_TOTP_LABEL,
    },
    {
      step: "2e2",
      path: "/account/security",
      status: 200,
      outcome: "session_inventory_verified_and_signed_out",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2e2.png",
    },
    {
      step: "2f",
      path: "/reset-password?token=[REDACTED_TOKEN]",
      status: 201,
      outcome: "shared_tenant_password_reset_confirmed_on_tenant_portal",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2f.png",
    },
    {
      step: "2f2",
      path: "/login",
      status: 401,
      outcome: "replaced_password_rejected_with_a_valid_code",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2f2.png",
      totpSource: SIMULATED_TOTP_LABEL,
    },
    {
      step: "2g",
      path: "/login",
      status: 200,
      outcome: "reauthenticated_with_new_password_and_totp",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2g.png",
      totpSource: SIMULATED_TOTP_LABEL,
    },
  ];
}

function legacySixStepEnterprisePortalSteps(): JourneyStepReceipt[] {
  return [
    {
      step: "2a",
      path: "/ -> /login",
      status: 200,
      outcome: "auth_required_gate_navigated_to_login",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2a.png",
    },
    {
      step: "2b",
      path: "/login",
      status: 200,
      outcome: "shared_tenant_member_password_and_totp_login",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2b.png",
      totpSource: SIMULATED_TOTP_LABEL,
    },
    {
      step: "2c",
      path: "/account/security",
      status: 200,
      outcome: "session_inventory_verified_and_signed_out",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2c.png",
    },
    {
      step: "2d",
      path: "/reset-password?token=[REDACTED_TOKEN]",
      status: 201,
      outcome: "shared_tenant_password_reset_confirmed_on_tenant_portal",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2d.png",
    },
    {
      step: "2d2",
      path: "/login",
      status: 401,
      outcome: "replaced_password_rejected_with_a_valid_code",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2d2.png",
      totpSource: SIMULATED_TOTP_LABEL,
    },
    {
      step: "2e",
      path: "/login",
      status: 200,
      outcome: "reauthenticated_with_new_password_and_totp",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2e.png",
      totpSource: SIMULATED_TOTP_LABEL,
    },
  ];
}

function unmerged51703659526EnterprisePortalSteps(): JourneyStepReceipt[] {
  return [
    ...legacySixStepEnterprisePortalSteps(),
    {
      step: "2f",
      path: "/account/security",
      status: 200,
      outcome: "session_inventory_verified_and_signed_out",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2f.png",
    },
    {
      step: "2g",
      path: "/login",
      status: 200,
      outcome:
        "password_only_login_after_recovery_code_removed_the_tenant_totp",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2g.png",
    },
    {
      step: "2h",
      path: "/account/security/totp",
      status: 201,
      outcome: "totp_enrolled_on_enterprise_page_and_recovery_codes_issued",
      screenshot: null,
      totpSource: SIMULATED_TOTP_LABEL,
    },
    {
      step: "2i",
      path: "/account/security",
      status: 200,
      outcome: "session_inventory_verified_and_signed_out",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2i.png",
    },
    {
      step: "2i2",
      path: "/login",
      status: 401,
      outcome: "enrolled_second_factor_is_required",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2i2.png",
    },
    {
      step: "2j",
      path: "/login",
      status: 200,
      outcome: "password_and_enterprise_enrolled_totp_login",
      screenshot: ".artifacts/shared-dev-password-journey/screenshots/2j.png",
      totpSource: SIMULATED_TOTP_LABEL,
    },
  ];
}

function validCleanup(): CleanupReceipt[] {
  return [
    {
      account: "tenant",
      member: "disabled",
      totp: "removed",
      reusable: true,
    },
    {
      account: "agency",
      member: "disabled",
      totp: "removed",
      reusable: true,
    },
    {
      account: "fleet",
      member: "disabled",
      totp: "removed",
      reusable: true,
    },
  ];
}

function validPortals(sha: string): PortalReceipt[] {
  return [
    {
      portal: "tenant-console-web",
      realm: "tenant",
      invitationModel: {
        kind: "direct_invitation",
        sharedWithPortal: null,
        hasSeparateInvitationUrl: true,
        passwordResetEmailPortal: "tenant-console-web",
      },
      origin: `https://${SHARED_DEV_SERVICES.tenant.host}`,
      sha,
      revision: "drts-dev-tenant-console-web-00001-abc",
      observedSha: sha,
      observedRevision: "drts-dev-tenant-console-web-00001-abc",
      status: "passed",
      failure: null,
      notRunReason: null,
      steps: directPortalSteps("1"),
    },
    {
      portal: "enterprise-dispatch-web",
      realm: "tenant",
      invitationModel: {
        kind: "shared_invitation",
        sharedWithPortal: "tenant-console-web",
        hasSeparateInvitationUrl: false,
        passwordResetEmailPortal: "tenant-console-web",
      },
      origin: `https://${SHARED_DEV_SERVICES.enterprise.host}`,
      sha,
      revision: "drts-dev-enterprise-dispatch-web-00001-abc",
      observedSha: sha,
      observedRevision: "drts-dev-enterprise-dispatch-web-00001-abc",
      status: "passed",
      failure: null,
      notRunReason: null,
      steps: enterprisePortalSteps(),
    },
    {
      portal: "agency-portal-web",
      realm: "agency",
      invitationModel: {
        kind: "direct_invitation",
        sharedWithPortal: null,
        hasSeparateInvitationUrl: true,
        passwordResetEmailPortal: "agency-portal-web",
      },
      origin: `https://${SHARED_DEV_SERVICES.agency.host}`,
      sha,
      revision: "drts-dev-agency-portal-web-00001-abc",
      observedSha: sha,
      observedRevision: "drts-dev-agency-portal-web-00001-abc",
      status: "passed",
      failure: null,
      notRunReason: null,
      steps: directPortalSteps("3"),
    },
    {
      portal: "fleet-partner-portal-web",
      realm: "partner",
      invitationModel: {
        kind: "direct_invitation",
        sharedWithPortal: null,
        hasSeparateInvitationUrl: true,
        passwordResetEmailPortal: "fleet-partner-portal-web",
      },
      origin: `https://${SHARED_DEV_SERVICES.fleet.host}`,
      sha,
      revision: "drts-dev-fleet-partner-portal-web-00001-abc",
      observedSha: sha,
      observedRevision: "drts-dev-fleet-partner-portal-web-00001-abc",
      status: "passed",
      failure: null,
      notRunReason: null,
      steps: directPortalSteps("4"),
    },
  ];
}

function validReceipt(sha: string = VALID_SHA): JourneyReceipt {
  return {
    schema: "shared-dev-password-journey/v1",
    sourceTaskId: "PWD-LOGIN-012",
    phase: "completed",
    evidenceClass: "shared_dev_run",
    formalAcceptance: "not_decided_here",
    outcome: "passed",
    generatedAt: "2026-12-24T18:10:21.992Z",
    totpSource: {
      kind: "programmatic",
      label: SIMULATED_TOTP_LABEL,
      physicalAuthenticator: false,
    },
    api: {
      origin: `https://${SHARED_DEV_SERVICES.api.host}`,
      sha,
      revision: "drts-dev-api-00001-abc",
      observedSha: sha,
      observedRevision: "drts-dev-api-00001-abc",
      failure: null,
    },
    portals: validPortals(sha),
    runtimeUnchanged: true,
    cleanup: validCleanup(),
  };
}

describe("reconcileEntryReceipt — required negative rejections", () => {
  it("rejects an offline_test receipt and marks all four acceptance items missing", () => {
    const receipt: JourneyReceipt = {
      ...validReceipt(),
      evidenceClass: "offline_test",
    };

    const report = reconcileEntryReceipt(receipt, {
      expectedSha: VALID_SHA,
      receiptSha256: VALID_RECEIPT_SHA256,
    });

    expect(report.receiptCheckStatus).toBe("failed");
    expect(report.reasons.join(" ")).toMatch(/evidenceClass/);
    expect(report.acceptanceItems.authorized_environment_change.status).toBe(
      "missing",
    );
    expect(report.acceptanceItems.public_dns_tls_readback.status).toBe(
      "missing",
    );
    expect(report.acceptanceItems.legitimate_role_accounts.status).toBe(
      "missing",
    );
    expect(report.acceptanceItems.live_candidate_sha.status).toBe("missing");
  });

  it("rejects version mismatch when API SHA, portal SHA, or runtimeUnchanged fails", () => {
    const apiMismatch: JourneyReceipt = {
      ...validReceipt(),
      api: { ...validReceipt().api, observedSha: OTHER_SHA },
    };
    const apiReport = reconcileEntryReceipt(apiMismatch, {
      expectedSha: VALID_SHA,
    });
    expect(apiReport.receiptCheckStatus).toBe("failed");
    expect(apiReport.api.status).toBe("failed");
    expect(apiReport.acceptanceItems.live_candidate_sha.status).toBe("missing");

    const portalMismatch = validReceipt();
    portalMismatch.portals[2] = {
      ...portalMismatch.portals[2]!,
      observedSha: OTHER_SHA,
    };
    const portalReport = reconcileEntryReceipt(portalMismatch, {
      expectedSha: VALID_SHA,
    });
    expect(portalReport.receiptCheckStatus).toBe("failed");
    expect(
      portalReport.portals.find((p) => p.portal === "agency-portal-web")
        ?.status,
    ).toBe("failed");
    expect(portalReport.acceptanceItems.live_candidate_sha.status).toBe(
      "missing",
    );

    const runtimeChanged: JourneyReceipt = {
      ...validReceipt(),
      runtimeUnchanged: false,
    };
    const runtimeReport = reconcileEntryReceipt(runtimeChanged, {
      expectedSha: VALID_SHA,
    });
    expect(runtimeReport.receiptCheckStatus).toBe("failed");
    expect(runtimeReport.reasons.join(" ")).toMatch(/runtimeUnchanged/);
    expect(runtimeReport.acceptanceItems.live_candidate_sha.status).toBe(
      "missing",
    );

    const runtimeNull: JourneyReceipt = {
      ...validReceipt(),
      runtimeUnchanged: null,
    };
    const runtimeNullReport = reconcileEntryReceipt(runtimeNull, {
      expectedSha: VALID_SHA,
    });
    expect(runtimeNullReport.receiptCheckStatus).toBe("failed");
    expect(runtimeNullReport.acceptanceItems.live_candidate_sha.status).toBe(
      "missing",
    );
  });

  it("rejects a receipt missing a required login step on any portal", () => {
    const cases: { portal: string; omittedStep: string }[] = [
      { portal: "tenant-console-web", omittedStep: "1e" },
      { portal: "enterprise-dispatch-web", omittedStep: "2b" },
      { portal: "agency-portal-web", omittedStep: "3e" },
      { portal: "fleet-partner-portal-web", omittedStep: "4e" },
    ];

    for (const { portal, omittedStep } of cases) {
      const receipt = validReceipt();
      receipt.portals = receipt.portals.map((entry) =>
        entry.portal === portal
          ? {
              ...entry,
              steps: entry.steps.filter((step) => step.step !== omittedStep),
            }
          : entry,
      );

      const report = reconcileEntryReceipt(receipt, {
        expectedSha: VALID_SHA,
      });

      expect(report.receiptCheckStatus).toBe("failed");
      const portalResult = report.portals.find((p) => p.portal === portal);
      expect(portalResult?.status).toBe("failed");
      expect(portalResult?.missingLoginSteps).toContain(omittedStep);
      expect(portalResult?.reasons.join(" ")).toMatch(/login step/i);
    }
  });

  it("rejects a portal that was not_run or omitted from the receipt", () => {
    const notRunReceipt = validReceipt();
    notRunReceipt.portals[1] = {
      ...notRunReceipt.portals[1]!,
      status: "not_run",
      notRunReason: "shared_tenant_account_not_ready",
      steps: [],
    };
    const notRunReport = reconcileEntryReceipt(notRunReceipt, {
      expectedSha: VALID_SHA,
    });
    expect(notRunReport.receiptCheckStatus).toBe("failed");
    expect(
      notRunReport.portals.find((p) => p.portal === "enterprise-dispatch-web")
        ?.status,
    ).toBe("not_run");

    const omittedReceipt = validReceipt();
    omittedReceipt.portals = omittedReceipt.portals.filter(
      (p) => p.portal !== "fleet-partner-portal-web",
    );
    const omittedReport = reconcileEntryReceipt(omittedReceipt, {
      expectedSha: VALID_SHA,
    });
    expect(omittedReport.receiptCheckStatus).toBe("failed");
    expect(
      omittedReport.portals.find((p) => p.portal === "fleet-partner-portal-web")
        ?.status,
    ).toBe("not_run");
  });

  it("rejects a receipt when any test member is not disabled in cleanup", () => {
    for (const badState of [
      "still_active",
      "unknown",
      "not_created",
    ] as const) {
      const receipt = validReceipt();
      receipt.cleanup = receipt.cleanup.map((entry) =>
        entry.account === "agency" ? { ...entry, member: badState } : entry,
      );

      const report = reconcileEntryReceipt(receipt, {
        expectedSha: VALID_SHA,
      });

      expect(report.receiptCheckStatus).toBe("failed");
      expect(report.cleanup.status).toBe("failed");
      expect(report.reasons.join(" ")).toMatch(/not disabled/i);
    }

    const missingCleanup = validReceipt();
    missingCleanup.cleanup = missingCleanup.cleanup.filter(
      (entry) => entry.account !== "fleet",
    );
    const missingCleanupReport = reconcileEntryReceipt(missingCleanup, {
      expectedSha: VALID_SHA,
    });
    expect(missingCleanupReport.receiptCheckStatus).toBe("failed");
    expect(missingCleanupReport.cleanup.status).toBe("failed");
    expect(missingCleanupReport.reasons.join(" ")).toMatch(/fleet/);
  });
});

describe("reconcileEntryReceipt — schema, phase, outcome, and input guards", () => {
  it("rejects invalid schema, phase != completed, or outcome != passed", () => {
    const wrongSchema = { ...validReceipt(), schema: "other-schema/v1" };
    expect(
      reconcileEntryReceipt(wrongSchema, { expectedSha: VALID_SHA })
        .receiptCheckStatus,
    ).toBe("failed");

    const stillRunning: JourneyReceipt = {
      ...validReceipt(),
      phase: "running",
    };
    expect(
      reconcileEntryReceipt(stillRunning, { expectedSha: VALID_SHA })
        .receiptCheckStatus,
    ).toBe("failed");

    const failedOutcome: JourneyReceipt = {
      ...validReceipt(),
      outcome: "failed",
    };
    expect(
      reconcileEntryReceipt(failedOutcome, { expectedSha: VALID_SHA })
        .receiptCheckStatus,
    ).toBe("failed");

    const runningOutcome: JourneyReceipt = {
      ...validReceipt(),
      outcome: "running",
    };
    expect(
      reconcileEntryReceipt(runningOutcome, { expectedSha: VALID_SHA })
        .receiptCheckStatus,
    ).toBe("failed");
  });

  it("throws EntryReceiptReconciliationError on malformed expectedSha, malformed JSON, or sha256 mismatch", () => {
    expect(() =>
      reconcileEntryReceipt(validReceipt(), { expectedSha: "short-sha" }),
    ).toThrow(EntryReceiptReconciliationError);

    expect(() =>
      reconcileEntryReceiptJson("{not-json", { expectedSha: VALID_SHA }),
    ).toThrow(EntryReceiptReconciliationError);

    const raw = JSON.stringify(validReceipt());
    expect(computeReceiptSha256(raw)).toMatch(/^[0-9a-f]{64}$/);
    expect(() =>
      reconcileEntryReceiptJson(raw, {
        expectedSha: VALID_SHA,
        expectedReceiptSha256: WRONG_RECEIPT_SHA256,
      }),
    ).toThrow(/sha256/i);
  });

  it("accepts a valid synthetic receipt without declaring formal acceptance", () => {
    const raw = JSON.stringify(validReceipt());
    const sha256 = computeReceiptSha256(raw);
    const report = reconcileEntryReceiptJson(raw, {
      expectedSha: VALID_SHA,
      expectedReceiptSha256: sha256,
    });

    expect(report.receiptCheckStatus).toBe("passed");
    expect(report.formalAcceptance).toBe("not_decided_here");
    expect(report.receiptSha256).toBe(sha256);
    expect(report.api.status).toBe("passed");
    expect(report.runtimeUnchanged).toBe(true);
    expect(report.cleanup.status).toBe("passed");
    expect(report.portals).toHaveLength(4);
    for (const portal of report.portals) {
      expect(portal.status).toBe("passed");
      expect(portal.observedSha).toBe(VALID_SHA);
      expect(portal.missingLoginSteps).toEqual([]);
    }

    expect(report.acceptanceItems.authorized_environment_change.status).toBe(
      "missing",
    );
    expect(report.acceptanceItems.public_dns_tls_readback.status).toBe(
      "missing",
    );
    expect(report.acceptanceItems.legitimate_role_accounts.status).toBe(
      "candidate_evidence",
    );
    expect(report.acceptanceItems.legitimate_role_accounts.partial).toBe(true);
    expect(report.acceptanceItems.live_candidate_sha.status).toBe(
      "candidate_evidence",
    );
    expect(report.acceptanceItems.live_candidate_sha.partial).toBe(true);

    expect(report.caveats.totpSource.physicalAuthenticator).toBe(false);
    expect(report.caveats.enterpriseSharedInvitation.sharedWithPortal).toBe(
      "tenant-console-web",
    );
    expect(
      report.caveats.enterpriseSharedInvitation.hasSeparateInvitationUrl,
    ).toBe(false);

    expect(report.uncoveredEntries).toEqual(
      expect.arrayContaining([
        "platform-admin-web",
        "ops-console-web",
        "bank-console-web",
        "channel-partner-portal-web",
        "partner-booking-web",
        "referral-embed-web",
        "passenger-app-web",
      ]),
    );
    expect(report.uncoveredRoles.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        "platform_admin",
        "ops_user",
        "ops_observer",
        "ops_dispatcher",
        "ops_manager",
        "ops_approval_triage",
        "ops_compliance",
        "ops_finance_reviewer",
        "tenant_admin",
        "tenant_ops_admin",
        "tenant_finance_admin",
        "agency_viewer",
        "fleet_partner_admin",
        "fleet_partner_finance",
        "partner_user",
        "partner_api_key",
        "driver_user",
        "referral_passenger",
        "bank_program_admin",
        "bank_finance",
        "bank_ops_viewer",
        "platform_workforce_iap",
        "ops_workforce_iap",
        "passenger_app_account",
        "unauthorized_negative_account",
      ]),
    );

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("驗收通過");
    expect(serialized).not.toContain("acceptance_passed");
    expect(serialized).not.toContain('"approved"');
    expect(() => assertNoLeakedSecretsInEvidence(serialized, [])).not.toThrow();
    expect(EMAIL_PATTERN.test(serialized)).toBe(false);
  });
});

describe("UNCOVERED_ROLES — canonical contract catalog alignment (F1)", () => {
  it("covers every tenant, agency, fleet, and ops contract role minus the receipt-covered roles", () => {
    const tenantRoleCodes = IAM_TENANT_ROLE_POLICY_DEFINITIONS.map(
      (definition) => definition.roleCode,
    );
    const fleetRoleCodes = IAM_FLEET_ROLE_POLICY_DEFINITIONS.map(
      (definition) => definition.roleCode,
    );

    expect([...AGENCY_ROLE_CODES].sort()).toEqual(
      [...IAM_AGENCY_ROLE_CODES].sort(),
    );
    expect([...FLEET_STAFF_ROLE_CODES].sort()).toEqual(
      [...fleetRoleCodes].sort(),
    );

    const coveredSet = new Set<string>(COVERED_ROLE_CODES);
    const expectedUncovered = [
      ...tenantRoleCodes,
      ...AGENCY_ROLE_CODES,
      ...FLEET_STAFF_ROLE_CODES,
      ...OPS_JOB_ROLES,
    ].filter((roleCode) => !coveredSet.has(roleCode));

    const canonicalEntries = UNCOVERED_ROLES.filter(
      (entry) => entry.kind === "canonical_role_code",
    );
    const canonicalEntryCodes = canonicalEntries.map((entry) => entry.code);

    for (const roleCode of expectedUncovered) {
      expect(canonicalEntryCodes).toContain(roleCode);
    }

    const allCanonicalRoles = new Set<string>([
      ...tenantRoleCodes,
      ...AGENCY_ROLE_CODES,
      ...FLEET_STAFF_ROLE_CODES,
      ...OPS_JOB_ROLES,
      ...IAM_ACTOR_POLICY_DEFINITIONS.flatMap(
        (definition) => definition.defaultRoles,
      ),
    ]);

    for (const entry of canonicalEntries) {
      expect(allCanonicalRoles.has(entry.code)).toBe(true);
      expect(coveredSet.has(entry.code)).toBe(false);
    }

    const allCodes = UNCOVERED_ROLES.map((entry) => entry.code);
    expect(new Set(allCodes).size).toBe(allCodes.length);

    const report = reconcileEntryReceipt(validReceipt(), {
      expectedSha: VALID_SHA,
    });
    const missingGapsText =
      report.acceptanceItems.legitimate_role_accounts.missingGaps.join(" ");

    for (const nonexistent of [
      "agency_admin",
      "tenant_ops",
      "channel_partner",
    ]) {
      expect(allCodes).not.toContain(nonexistent);
      expect(missingGapsText).not.toMatch(new RegExp(`\\b${nonexistent}\\b`));
    }
  });

  it("separates bank console display roles and descriptive identity labels from canonical IAM role codes", () => {
    const displayRoles = UNCOVERED_ROLES.filter(
      (entry) => entry.kind === "console_display_role",
    ).map((entry) => entry.code);
    expect(displayRoles).toEqual([
      "bank_program_admin",
      "bank_ops_viewer",
      "bank_finance",
    ]);

    const descriptiveLabels = UNCOVERED_ROLES.filter(
      (entry) => entry.kind === "descriptive_identity_label",
    ).map((entry) => entry.code);
    expect(descriptiveLabels).toEqual([
      "platform_workforce_iap",
      "ops_workforce_iap",
      "passenger_app_account",
      "unauthorized_negative_account",
    ]);
  });
});

describe("public DNS caveats and shared-dev origin validation (F2)", () => {
  it("keeps offline public_dns_tls_readback gaps generic and points to SR-LIVE-ENTRY-001.md §5", () => {
    const report = reconcileEntryReceipt(validReceipt(), {
      expectedSha: VALID_SHA,
    });
    const gapsText =
      report.acceptanceItems.public_dns_tls_readback.missingGaps.join(" ");

    expect(gapsText).toContain("SR-LIVE-ENTRY-001.md §5");
    expect(gapsText).not.toContain("agency.smarttransport.tw has no DNS");
    expect(gapsText).not.toContain("resolve to the separate prod origin");
  });

  it.each([
    ["custom prod domain", "https://api.smarttransport.tw"],
    ["non-TLS scheme", `http://${SHARED_DEV_SERVICES.api.host}`],
    ["prod run.app host", "https://drts-prod-api-r6ykdme3wa-uc.a.run.app"],
    ["swapped portal host", `https://${SHARED_DEV_SERVICES.tenant.host}`],
    ["trailing path", `https://${SHARED_DEV_SERVICES.api.host}/extra`],
    ["empty string", ""],
  ])("rejects non-shared-dev API origin (%s: %s)", (_label, invalidOrigin) => {
    const receipt = validReceipt();
    receipt.api = { ...receipt.api, origin: invalidOrigin };

    const report = reconcileEntryReceipt(receipt, {
      expectedSha: VALID_SHA,
    });

    expect(report.receiptCheckStatus).toBe("failed");
    expect(report.api.status).toBe("failed");
    expect(report.api.reasons.join(" ")).toMatch(
      /API origin.*does not match expected shared-dev Cloud Run origin/,
    );
    expect(report.acceptanceItems.live_candidate_sha.status).toBe("missing");
    expect(report.acceptanceItems.live_candidate_sha.summary).not.toContain(
      "*.a.run.app",
    );
    expect(report.acceptanceItems.legitimate_role_accounts.status).toBe(
      "missing",
    );
  });

  it.each([
    ["tenant-console-web", "https://tenant.smarttransport.tw"],
    ["enterprise-dispatch-web", "https://dispatch.smarttransport.tw"],
    ["agency-portal-web", "https://agency.smarttransport.tw"],
    ["fleet-partner-portal-web", "https://partners.smarttransport.tw"],
    ["agency-portal-web", `https://${SHARED_DEV_SERVICES.tenant.host}`],
  ])(
    "rejects non-shared-dev origin on %s (%s)",
    (portalName, invalidOrigin) => {
      const receipt = validReceipt();
      receipt.portals = receipt.portals.map((entry) =>
        entry.portal === portalName
          ? { ...entry, origin: invalidOrigin }
          : entry,
      );

      const report = reconcileEntryReceipt(receipt, {
        expectedSha: VALID_SHA,
      });

      const portalResult = report.portals.find((p) => p.portal === portalName);
      expect(report.receiptCheckStatus).toBe("failed");
      expect(portalResult?.status).toBe("failed");
      expect(portalResult?.reasons.join(" ")).toMatch(
        new RegExp(
          `Portal "${portalName}" origin.*does not match expected shared-dev Cloud Run origin`,
        ),
      );
      expect(report.acceptanceItems.live_candidate_sha.status).toBe("missing");
      expect(report.acceptanceItems.live_candidate_sha.summary).not.toContain(
        "*.a.run.app",
      );
      expect(report.acceptanceItems.legitimate_role_accounts.status).toBe(
        "missing",
      );
    },
  );
});

describe("reconcileEntryReceipt — guard-by-guard negative matrix (F3)", () => {
  it.each([
    {
      label: "login step 1e present with wrong HTTP status (401)",
      portal: "tenant-console-web",
      step: "1e",
      patch: { status: 401 },
      field: "missingLoginSteps" as const,
      expectedReason: /missing required login step\(s\): 1e/i,
    },
    {
      label: "login step 1e present with wrong outcome",
      portal: "tenant-console-web",
      step: "1e",
      patch: { outcome: "unexpected_outcome" },
      field: "missingLoginSteps" as const,
      expectedReason: /missing required login step\(s\): 1e/i,
    },
    {
      label:
        "enterprise login step 2b present with wrong outcome (old combined login)",
      portal: "enterprise-dispatch-web",
      step: "2b",
      patch: { outcome: "shared_tenant_member_password_and_totp_login" },
      field: "missingLoginSteps" as const,
      expectedReason: /missing required login step\(s\): 2b/i,
    },
    {
      label: "enterprise login step 2d2 present with wrong HTTP status (200)",
      portal: "enterprise-dispatch-web",
      step: "2d2",
      patch: { status: 200 },
      field: "missingLoginSteps" as const,
      expectedReason: /missing required login step\(s\): 2d2/i,
    },
    {
      label: "enterprise login step 2f2 present with wrong outcome",
      portal: "enterprise-dispatch-web",
      step: "2f2",
      patch: { outcome: "unexpected_outcome" },
      field: "missingLoginSteps" as const,
      expectedReason: /missing required login step\(s\): 2f2/i,
    },
    {
      label:
        "enterprise TOTP enrollment step 2c present with wrong HTTP status (200)",
      portal: "enterprise-dispatch-web",
      step: "2c",
      patch: { status: 200 },
      field: "missingOtherSteps" as const,
      expectedReason: /missing required lifecycle step\(s\): 2c/i,
    },
    {
      label: "enterprise TOTP enrollment step 2c present with wrong outcome",
      portal: "enterprise-dispatch-web",
      step: "2c",
      patch: { outcome: "session_inventory_verified_and_signed_out" },
      field: "missingOtherSteps" as const,
      expectedReason: /missing required lifecycle step\(s\): 2c/i,
    },
    {
      label: "enterprise reset step 2f present with wrong outcome",
      portal: "enterprise-dispatch-web",
      step: "2f",
      patch: { outcome: "password_reset_confirmed" },
      field: "missingOtherSteps" as const,
      expectedReason: /missing required lifecycle step\(s\): 2f/i,
    },
    {
      label: "agency login step 3d2 present with wrong HTTP status (200)",
      portal: "agency-portal-web",
      step: "3d2",
      patch: { status: 200 },
      field: "missingLoginSteps" as const,
      expectedReason: /missing required login step\(s\): 3d2/i,
    },
    {
      label: "non-login lifecycle step 1c present with wrong HTTP status (500)",
      portal: "tenant-console-web",
      step: "1c",
      patch: { status: 500 },
      field: "missingOtherSteps" as const,
      expectedReason: /missing required lifecycle step\(s\): 1c/i,
    },
  ])(
    "rejects mismatched step assertion: $label",
    ({ portal, step, patch, field, expectedReason }) => {
      const receipt = validReceipt();
      receipt.portals = receipt.portals.map((entry) =>
        entry.portal === portal
          ? {
              ...entry,
              steps: entry.steps.map((s) =>
                s.step === step ? { ...s, ...patch } : s,
              ),
            }
          : entry,
      );

      const report = reconcileEntryReceipt(receipt, {
        expectedSha: VALID_SHA,
      });

      const portalResult = report.portals.find((p) => p.portal === portal);
      expect(report.receiptCheckStatus).toBe("failed");
      expect(portalResult?.status).toBe("failed");
      expect(portalResult?.[field]).toContain(step);
      expect(portalResult?.reasons.join(" ")).toMatch(expectedReason);
      expect(report.acceptanceItems.legitimate_role_accounts.status).toBe(
        "missing",
      );
    },
  );

  it.each([
    {
      label: "portal status is failed even when all steps are intact",
      portal: "tenant-console-web",
      mutate: (entry: PortalReceipt): PortalReceipt => ({
        ...entry,
        status: "failed",
      }),
      expectedReason: /reported status "failed", expected "passed"/,
    },
    {
      label: "portal failure object is non-null",
      portal: "agency-portal-web",
      mutate: (entry: PortalReceipt): PortalReceipt => ({
        ...entry,
        failure: { after: "3e", code: "unexpected_error", status: 500 },
      }),
      expectedReason: /recorded a failure object instead of null/,
    },
    {
      label: "portal notRunReason is non-null while status is passed",
      portal: "fleet-partner-portal-web",
      mutate: (entry: PortalReceipt): PortalReceipt => ({
        ...entry,
        notRunReason: "deployment_check_failed",
      }),
      expectedReason: /recorded notRunReason "deployment_check_failed"/,
    },
    {
      label: "portal configured sha does not match expectedSha",
      portal: "tenant-console-web",
      mutate: (entry: PortalReceipt): PortalReceipt => ({
        ...entry,
        sha: OTHER_SHA,
      }),
      expectedReason: /configured sha/,
    },
    {
      label: "portal realm does not match expectation",
      portal: "fleet-partner-portal-web",
      mutate: (entry: PortalReceipt): PortalReceipt => ({
        ...entry,
        realm: "tenant",
      }),
      expectedReason: /realm "tenant" does not match expected "partner"/,
    },
    {
      label: "enterprise invitationModel.kind is direct_invitation",
      portal: "enterprise-dispatch-web",
      mutate: (entry: PortalReceipt): PortalReceipt => ({
        ...entry,
        invitationModel: {
          kind: "direct_invitation",
          sharedWithPortal: null,
          hasSeparateInvitationUrl: true,
          passwordResetEmailPortal: "enterprise-dispatch-web",
        },
      }),
      expectedReason: /invitationModel\.kind/,
    },
    {
      label: "tenant invitationModel.kind is shared_invitation",
      portal: "tenant-console-web",
      mutate: (entry: PortalReceipt): PortalReceipt => ({
        ...entry,
        invitationModel: {
          kind: "shared_invitation",
          sharedWithPortal: "tenant-console-web",
          hasSeparateInvitationUrl: false,
          passwordResetEmailPortal: "tenant-console-web",
        },
      }),
      expectedReason: /invitationModel\.kind/,
    },
  ])(
    "rejects portal guard violation: $label",
    ({ portal, mutate, expectedReason }) => {
      const receipt = validReceipt();
      receipt.portals = receipt.portals.map((entry) =>
        entry.portal === portal ? mutate(entry) : entry,
      );

      const report = reconcileEntryReceipt(receipt, { expectedSha: VALID_SHA });
      const portalResult = report.portals.find((p) => p.portal === portal);

      expect(report.receiptCheckStatus).toBe("failed");
      expect(portalResult?.status).toBe("failed");
      expect(portalResult?.reasons.join(" ")).toMatch(expectedReason);
      expect(report.acceptanceItems.legitimate_role_accounts.status).toBe(
        "missing",
      );
    },
  );

  it.each([
    ["tenant-console-web", "1_invite"],
    ["tenant-console-web", "1c"],
    ["tenant-console-web", "1f"],
    ["enterprise-dispatch-web", "2c"],
    ["enterprise-dispatch-web", "2d"],
    ["enterprise-dispatch-web", "2e2"],
    ["enterprise-dispatch-web", "2f"],
  ])(
    "rejects missing required non-login lifecycle step on %s (%s)",
    (portal, omittedStep) => {
      const receipt = validReceipt();
      receipt.portals = receipt.portals.map((entry) =>
        entry.portal === portal
          ? {
              ...entry,
              steps: entry.steps.filter((s) => s.step !== omittedStep),
            }
          : entry,
      );

      const report = reconcileEntryReceipt(receipt, { expectedSha: VALID_SHA });
      const portalResult = report.portals.find((p) => p.portal === portal);

      expect(report.receiptCheckStatus).toBe("failed");
      expect(portalResult?.status).toBe("failed");
      expect(portalResult?.missingOtherSteps).toContain(omittedStep);
      expect(portalResult?.reasons.join(" ")).toMatch(
        new RegExp(`missing required lifecycle step\\(s\\): ${omittedStep}`),
      );
      expect(report.acceptanceItems.legitimate_role_accounts.status).toBe(
        "missing",
      );
    },
  );

  it.each([
    {
      label: "API configured sha mismatches while observedSha matches",
      mutate: (r: JourneyReceipt): void => {
        r.api = { ...r.api, sha: OTHER_SHA };
      },
      expectedReason: /API configured sha/,
    },
    {
      label: "API failure field is non-null",
      mutate: (r: JourneyReceipt): void => {
        r.api = { ...r.api, failure: "unexpected_error" };
      },
      expectedReason: /API recorded failure/,
    },
  ])("rejects API guard violation: $label", ({ mutate, expectedReason }) => {
    const receipt = validReceipt();
    mutate(receipt);

    const report = reconcileEntryReceipt(receipt, { expectedSha: VALID_SHA });

    expect(report.receiptCheckStatus).toBe("failed");
    expect(report.api.status).toBe("failed");
    expect(report.api.reasons.join(" ")).toMatch(expectedReason);
    expect(report.acceptanceItems.live_candidate_sha.status).toBe("missing");
  });

  it("marks legitimate_role_accounts missing when portal fails or cleanup fails (isolating hasPartialRoleEvidence)", () => {
    const portalFailed = validReceipt();
    portalFailed.portals = portalFailed.portals.map((entry) =>
      entry.portal === "agency-portal-web"
        ? { ...entry, status: "failed" }
        : entry,
    );
    const portalFailedReport = reconcileEntryReceipt(portalFailed, {
      expectedSha: VALID_SHA,
    });
    expect(portalFailedReport.receiptCheckStatus).toBe("failed");
    expect(
      portalFailedReport.acceptanceItems.legitimate_role_accounts.status,
    ).toBe("missing");
    expect(
      portalFailedReport.acceptanceItems.legitimate_role_accounts.partial,
    ).toBe(false);
    expect(portalFailedReport.acceptanceItems.live_candidate_sha.status).toBe(
      "candidate_evidence",
    );

    const cleanupFailed = validReceipt();
    cleanupFailed.cleanup = cleanupFailed.cleanup.map((entry) =>
      entry.account === "tenant" ? { ...entry, member: "still_active" } : entry,
    );
    const cleanupFailedReport = reconcileEntryReceipt(cleanupFailed, {
      expectedSha: VALID_SHA,
    });
    expect(cleanupFailedReport.receiptCheckStatus).toBe("failed");
    expect(cleanupFailedReport.cleanup.status).toBe("failed");
    expect(
      cleanupFailedReport.acceptanceItems.legitimate_role_accounts.status,
    ).toBe("missing");
    expect(
      cleanupFailedReport.acceptanceItems.legitimate_role_accounts.partial,
    ).toBe(false);
    expect(cleanupFailedReport.acceptanceItems.live_candidate_sha.status).toBe(
      "candidate_evidence",
    );
  });

  it("throws when assertReportContainsNoLeaks detects an email or JWT inside the generated report", () => {
    const syntheticEmail =
      ["synthetic", "user"].join(".") +
      String.fromCharCode(64) +
      ["example", "invalid"].join(".");
    const emailReceipt = validReceipt();
    emailReceipt.totpSource = {
      ...emailReceipt.totpSource,
      label: syntheticEmail,
    };
    expect(() =>
      reconcileEntryReceipt(emailReceipt, { expectedSha: VALID_SHA }),
    ).toThrow(/email-like string/);

    const syntheticJwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiJ0ZXN0In0",
      "synthetic_signature_01",
    ].join(".");
    const jwtReceipt = validReceipt();
    jwtReceipt.api = {
      ...jwtReceipt.api,
      observedRevision: syntheticJwt,
    };
    expect(() =>
      reconcileEntryReceipt(jwtReceipt, { expectedSha: VALID_SHA }),
    ).toThrow(/JWT bearer token/);
  });
});

describe("reconcileEntryReceipt — merged 10-step enterprise journey rules (SR-LIVE-ENTRY-001-DEV-3)", () => {
  it("rejects a legacy 6-step enterprise receipt and lists all missing merged steps", () => {
    const receipt = validReceipt();
    receipt.portals = receipt.portals.map((entry) =>
      entry.portal === "enterprise-dispatch-web"
        ? { ...entry, steps: legacySixStepEnterprisePortalSteps() }
        : entry,
    );

    const report = reconcileEntryReceipt(receipt, { expectedSha: VALID_SHA });
    const enterprise = report.portals.find(
      (p) => p.portal === "enterprise-dispatch-web",
    );

    expect(report.receiptCheckStatus).toBe("failed");
    expect(enterprise?.status).toBe("failed");
    expect(enterprise?.missingLoginSteps).toEqual([
      "2b",
      "2d2",
      "2e",
      "2f2",
      "2g",
    ]);
    expect(enterprise?.missingOtherSteps).toEqual(["2c", "2d", "2e2", "2f"]);
    expect(enterprise?.reasons.join(" ")).toContain("2b, 2d2, 2e, 2f2, 2g");
    expect(enterprise?.reasons.join(" ")).toContain("2c, 2d, 2e2, 2f");
    expect(report.acceptanceItems.legitimate_role_accounts.status).toBe(
      "missing",
    );
  });

  it("rejects a merged-format enterprise receipt missing enterprise own TOTP enrollment step 2c", () => {
    const receipt = validReceipt();
    receipt.portals = receipt.portals.map((entry) =>
      entry.portal === "enterprise-dispatch-web"
        ? {
            ...entry,
            steps: entry.steps.filter((s) => s.step !== "2c"),
          }
        : entry,
    );

    const report = reconcileEntryReceipt(receipt, { expectedSha: VALID_SHA });
    const enterprise = report.portals.find(
      (p) => p.portal === "enterprise-dispatch-web",
    );

    expect(report.receiptCheckStatus).toBe("failed");
    expect(enterprise?.status).toBe("failed");
    expect(enterprise?.missingOtherSteps).toEqual(["2c"]);
    expect(enterprise?.reasons.join(" ")).toMatch(
      /missing required lifecycle step\(s\): 2c/,
    );
  });

  it("rejects an unmerged run 51703659526 shaped enterprise receipt (12 steps 2a..2j) with no compatibility fallback", () => {
    const receipt = validReceipt();
    receipt.portals = receipt.portals.map((entry) =>
      entry.portal === "enterprise-dispatch-web"
        ? { ...entry, steps: unmerged51703659526EnterprisePortalSteps() }
        : entry,
    );

    const report = reconcileEntryReceipt(receipt, { expectedSha: VALID_SHA });
    const enterprise = report.portals.find(
      (p) => p.portal === "enterprise-dispatch-web",
    );

    expect(report.receiptCheckStatus).toBe("failed");
    expect(enterprise?.status).toBe("failed");
    expect(enterprise?.missingLoginSteps).toEqual([
      "2b",
      "2d2",
      "2e",
      "2f2",
      "2g",
    ]);
    expect(enterprise?.missingOtherSteps).toEqual(["2c", "2d", "2e2", "2f"]);
    expect(report.portals.filter((p) => p.status === "passed")).toHaveLength(3);
  });

  it("updates enterprise caveats so invitation/password setup remain shared while TOTP enrollment is enterprise-owned", () => {
    const report = reconcileEntryReceipt(validReceipt(), {
      expectedSha: VALID_SHA,
    });
    const enterprise = report.portals.find(
      (p) => p.portal === "enterprise-dispatch-web",
    );
    const portalCaveat = enterprise?.caveats.join(" ") ?? "";
    const topCaveat = report.caveats.enterpriseSharedInvitation.note;
    const roleGapText =
      report.acceptanceItems.legitimate_role_accounts.missingGaps.join(" ");

    for (const text of [portalCaveat, topCaveat, roleGapText]) {
      expect(text).not.toMatch(/no separate.*TOTP enrollment/i);
      expect(text).not.toMatch(/password setup,\s*and TOTP enrollment/i);
      expect(text).not.toMatch(/invitation\/password\/TOTP enrollment/i);
      expect(text).toMatch(/invitation/i);
      expect(text).toMatch(/password/i);
      expect(text).toMatch(
        /(?:enrolls.*TOTP|TOTP enrollment).*enterprise-dispatch-web/i,
      );
    }
  });
});
