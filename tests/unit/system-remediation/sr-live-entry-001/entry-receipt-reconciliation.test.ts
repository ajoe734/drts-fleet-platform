import { describe, expect, it } from "vitest";

import type {
  CleanupReceipt,
  JourneyReceipt,
  JourneyStepReceipt,
  PortalReceipt,
} from "../../../e2e/agency-portal-business/shared-dev-password-journey";
import { assertNoLeakedSecretsInEvidence } from "../../../e2e/agency-portal-business/totp-authenticator-fixture";
import {
  computeReceiptSha256,
  EntryReceiptReconciliationError,
  reconcileEntryReceipt,
  reconcileEntryReceiptJson,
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
      origin: "https://drts-dev-tenant-console-web-example.a.run.app",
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
      origin: "https://drts-dev-enterprise-dispatch-web-example.a.run.app",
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
      origin: "https://drts-dev-agency-portal-web-example.a.run.app",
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
      origin: "https://drts-dev-fleet-partner-portal-web-example.a.run.app",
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
      origin: "https://drts-dev-api-example.a.run.app",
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
    expect(report.uncoveredRoles).toEqual(
      expect.arrayContaining([
        "platform_admin",
        "ops_dispatcher",
        "tenant_admin",
        "bank_finance",
        "bank_ops_viewer",
        "channel_partner",
        "unauthorized",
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
