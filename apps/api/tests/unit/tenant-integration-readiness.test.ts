import { describe, expect, it } from "vitest";

import { JwtAuthService } from "../../src/common/auth/jwt-auth.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import type { BillingSettlementService } from "../../src/modules/billing-settlement/billing-settlement.service";
import type { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { TenantsService } from "../../src/modules/platform-admin/tenants.service";
import { ReportingFilingService } from "../../src/modules/reporting-filing/reporting-filing.service";
import type {
  IdentityContext,
  TenantIntegrationReadinessItem,
} from "@drts/contracts";
import { ApiRequestError } from "../../src/common/api-envelope";
import { TenantPartnerController } from "../../src/modules/tenant-partner/tenant-partner.controller";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

function flushBackgroundWork() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Q-TEN10: `/api/tenant/integration-governance/readiness` previously had no
 * controller route (only `/api/tenant/integration-governance` existed), so
 * the tenant-console integration-governance page and webhooks readiness
 * tile always rendered an error state. These tests call the real controller
 * method against a real TenantPartnerService instance (no mocked business
 * logic) and assert the computed status reflects genuine stored state.
 */
function createController() {
  const tenantPartnerService = new TenantPartnerService(
    new AuditNotificationService(),
  );
  return {
    tenantPartnerService,
    controller: new TenantPartnerController(
      tenantPartnerService,
      {} as BillingSettlementService,
      {} as OwnedMobilityService,
      new JwtAuthService(),
      {} as never,
    ),
  };
}

function findItem(
  items: TenantIntegrationReadinessItem[],
  subSystem: TenantIntegrationReadinessItem["subSystem"],
) {
  return items.find((item) => item.subSystem === subSystem);
}

describe("GET /api/tenant/integration-governance/readiness", () => {
  it("reports not_provisioned for a brand-new tenant across api_keys, webhooks, sla, and partner_entries", async () => {
    const { controller } = createController();

    const response = await controller.getTenantIntegrationReadiness(
      null,
      "tenant-readiness-new-001",
      "req-readiness-new-001",
    );

    expect(response.data.tenantId).toBe("tenant-readiness-new-001");
    const items = response.data.items;

    expect(findItem(items, "api_keys")).toMatchObject({
      status: "not_provisioned",
      nextAction: expect.objectContaining({ action: "issue_api_key" }),
    });
    expect(findItem(items, "webhooks")).toMatchObject({
      status: "not_provisioned",
      nextAction: expect.objectContaining({ action: "create_webhook_endpoint" }),
    });
    expect(findItem(items, "sla")).toMatchObject({
      status: "not_provisioned",
      nextAction: expect.objectContaining({ action: "update_sla_profile" }),
    });
    expect(findItem(items, "partner_entries")).toMatchObject({
      status: "not_provisioned",
    });

    // Notification preferences are auto-provisioned with enabled defaults on
    // first read (tenant-partner.service.ts createDefaultNotificationPreferences),
    // so an untouched tenant is genuinely "ready" here, not "not_provisioned".
    expect(findItem(items, "notifications")).toMatchObject({ status: "ready" });
  });

  it("reflects real state transitions after issuing an API key, creating a webhook, and setting an SLA profile", async () => {
    const { controller } = createController();
    const tenantId = "tenant-readiness-provisioned-001";

    await controller.issueApiKey(
      { keyName: "Readiness probe key", scopes: ["tenant:read"] },
      null,
      tenantId,
      "req-readiness-issue-key",
    );

    await controller.createWebhookEndpoint(
      {
        url: "https://tenant.example/webhooks/readiness-probe",
        secret: "whsec_readiness_probe",
        events: ["booking.created"],
      },
      tenantId,
      "req-readiness-create-webhook",
      null,
    );

    await controller.updateSlaProfile(
      { waitThresholdMin: 12 },
      null,
      tenantId,
      undefined,
      "req-readiness-update-sla",
    );

    const response = await controller.getTenantIntegrationReadiness(
      null,
      tenantId,
      "req-readiness-provisioned-001",
    );
    const items = response.data.items;

    expect(findItem(items, "api_keys")).toMatchObject({ status: "ready" });
    expect(findItem(items, "sla")).toMatchObject({ status: "ready" });

    // A freshly created webhook endpoint starts in "test_pending" (it has not
    // yet been verified via sendTestWebhook), so readiness must report
    // "partial" rather than falsely claiming "ready".
    expect(findItem(items, "webhooks")).toMatchObject({ status: "partial" });

    // No partner channel entry was ever created for this tenant.
    expect(findItem(items, "partner_entries")).toMatchObject({
      status: "not_provisioned",
    });
  });

  it("reports blocked for api_keys, webhooks, notifications, and partner_entries once the only records are revoked, disabled, or inactive", async () => {
    const { controller, tenantPartnerService } = createController();
    const tenantId = "tenant-readiness-blocked-001";

    const issued = await controller.issueApiKey(
      { keyName: "Readiness blocked key", scopes: ["tenant:read"] },
      null,
      tenantId,
      "req-readiness-blocked-issue-key",
    );
    await controller.revokeApiKey(
      issued.data.apiKey.apiKeyId,
      null,
      tenantId,
      "req-readiness-blocked-revoke-key",
    );

    const webhook = await controller.createWebhookEndpoint(
      {
        url: "https://tenant.example/webhooks/readiness-blocked",
        secret: "whsec_readiness_blocked",
        events: ["booking.created"],
      },
      tenantId,
      "req-readiness-blocked-create-webhook",
      null,
    );
    await controller.updateWebhookEndpoint(
      webhook.data.webhookId,
      { status: "disabled", disableReason: "readiness regression test" },
      tenantId,
      "req-readiness-blocked-disable-webhook",
      null,
    );

    const subscriptions =
      tenantPartnerService.getNotificationPreferences(tenantId).subscriptions;
    controller.updateTenantNotifications(
      {
        subscriptions: subscriptions.map((subscription) => ({
          ...subscription,
          enabled: false,
        })),
      },
      tenantId,
      "req-readiness-blocked-disable-notifications",
      null,
    );

    await tenantPartnerService.createPlatformPartnerEntry(
      {
        tenantId,
        partnerCode: "bank_readiness_blocked",
        partnerType: "bank_partner",
        programId: "program-readiness-blocked",
        programCode: "READINESS_BLOCKED",
        bankCode: "BANK_READINESS_BLOCKED",
        entrySlug: "bank-readiness-blocked",
        displayName: "Bank Readiness Blocked",
        businessDispatchSubtype: "credit_card_airport_transfer",
        authMode: "partner_api_key",
        eligibilityMode: "reference_required",
        activeFlag: false,
      },
      "req-readiness-blocked-create-partner-entry",
    );

    const response = await controller.getTenantIntegrationReadiness(
      null,
      tenantId,
      "req-readiness-blocked-001",
    );
    const items = response.data.items;

    expect(findItem(items, "api_keys")).toMatchObject({ status: "blocked" });
    expect(findItem(items, "webhooks")).toMatchObject({ status: "blocked" });
    expect(findItem(items, "notifications")).toMatchObject({
      status: "blocked",
    });
    expect(findItem(items, "partner_entries")).toMatchObject({
      status: "blocked",
    });
  });

  it("rejects a cross-tenant read with TENANT_SCOPE_MISMATCH when the identity's tenantId does not match the requested tenant", async () => {
    const { controller } = createController();
    const identity: IdentityContext = {
      actorType: "tenant_admin",
      actorId: "user-cross-tenant-001",
      realm: "tenant",
      authMode: "jwt_bearer",
      roleFamilies: ["tenant"],
      roles: ["tenant_admin"],
      scopes: [],
      tenantId: "tenant-readiness-owner-001",
    };

    await expect(
      controller.getTenantIntegrationReadiness(
        identity,
        "tenant-readiness-other-002",
        "req-readiness-scope-mismatch",
      ),
    ).rejects.toMatchObject({ code: "TENANT_SCOPE_MISMATCH" });

    try {
      await controller.getTenantIntegrationReadiness(
        identity,
        "tenant-readiness-other-002",
        "req-readiness-scope-mismatch-2",
      );
      throw new Error("expected ApiRequestError to be thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiRequestError);
    }
  });

  it("wires the real ReportingFilingModule.onModuleInit report-jobs registration so 'reports' reflects genuine report-job state instead of always being omitted", async () => {
    const { controller, tenantPartnerService } = createController();
    const tenantId = "tenant-readiness-reports-001";

    const reportingFilingService = new ReportingFilingService(
      new AuditNotificationService(),
    );
    // Mirrors reporting-filing.module.ts's onModuleInit registration
    // verbatim (same provider call, same system identity shape) without
    // importing the `.module.ts` file itself: importing it pulls in the
    // full Nest `@Module({ imports: [...] })` graph, which transitively
    // reaches notification-delivery's `nodemailer` import -- a package not
    // installed in this sandboxed VM (pre-existing, unrelated to this fix;
    // apps/api/tests/unit/reporting-filing.service.test.ts avoids the same
    // trap by also only importing the service, not the module).
    const reportJobsReadinessIdentity: IdentityContext = {
      actorType: "system",
      actorId: "tenant-integration-readiness",
      realm: "system",
      authMode: "bootstrap_headers",
      roleFamilies: [],
      roles: ["system_observability"],
      scopes: ["reports:read"],
      tenantId: null,
      partnerId: null,
      partnerProgramId: null,
      partnerEntrySlug: null,
      supportedExecutionModes: [
        "discussion_planning",
        "supervisor_managed_execution",
      ],
    };
    tenantPartnerService.registerReportJobsProvider((readinessTenantId) =>
      reportingFilingService.listReportJobs(
        undefined,
        reportJobsReadinessIdentity,
        readinessTenantId,
      ),
    );

    const before = await controller.getTenantIntegrationReadiness(
      null,
      tenantId,
      "req-readiness-reports-before",
    );
    expect(findItem(before.data.items, "reports")).toMatchObject({
      status: "not_provisioned",
      nextAction: expect.objectContaining({ action: "create_report_job" }),
    });

    reportingFilingService.createReportJob(
      { jobType: "revenue_summary", format: "csv" },
      "req-readiness-reports-create",
      tenantId,
    );

    // Immediately after creation (before the microtask that runs the job
    // completes), the job is "queued" -- in progress, not failed. This must
    // report "partial", not "blocked": nothing has actually gone wrong yet.
    const pending = await controller.getTenantIntegrationReadiness(
      null,
      tenantId,
      "req-readiness-reports-pending",
    );
    expect(findItem(pending.data.items, "reports")).toMatchObject({
      status: "partial",
    });

    await flushBackgroundWork();

    const after = await controller.getTenantIntegrationReadiness(
      null,
      tenantId,
      "req-readiness-reports-after",
    );
    expect(findItem(after.data.items, "reports")).toMatchObject({
      status: "ready",
    });

    // A different tenant with no report jobs of its own must stay
    // not_provisioned: the provider is tenant-scoped, not global.
    const otherTenant = await controller.getTenantIntegrationReadiness(
      null,
      "tenant-readiness-reports-002",
      "req-readiness-reports-other-tenant",
    );
    expect(findItem(otherTenant.data.items, "reports")).toMatchObject({
      status: "not_provisioned",
    });
  });

  it("wires the real PlatformAdminModule.onModuleInit tenant-modules registration so 'modules' reflects the real tenant's enabledModules instead of always being omitted", async () => {
    const { controller, tenantPartnerService } = createController();

    const tenantsService = new TenantsService(new AuditNotificationService());
    // Mirrors platform-admin.module.ts's onModuleInit registration verbatim
    // without importing the `.module.ts` file itself, for the same
    // nodemailer-import-chain reason documented in the "reports" test above.
    tenantPartnerService.registerTenantModulesProvider(
      (readinessTenantId) =>
        tenantsService.list().find((tenant) => tenant.id === readinessTenantId)
          ?.enabledModules ?? [],
    );

    const created = await tenantsService.create({
      name: "Readiness Modules Tenant",
      code: "readiness-modules-001",
      enabledModules: ["billing", "reporting"],
    });

    const response = await controller.getTenantIntegrationReadiness(
      null,
      created.id,
      "req-readiness-modules-001",
    );
    expect(findItem(response.data.items, "modules")).toMatchObject({
      status: "ready",
    });

    // A tenant platform-admin never registered (unknown to TenantsService)
    // must report not_provisioned, not throw and not silently report ready.
    const unknownTenant = await controller.getTenantIntegrationReadiness(
      null,
      "tenant-readiness-modules-unknown-001",
      "req-readiness-modules-unknown",
    );
    expect(findItem(unknownTenant.data.items, "modules")).toMatchObject({
      status: "not_provisioned",
    });
  });
});
