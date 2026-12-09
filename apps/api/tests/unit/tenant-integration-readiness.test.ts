import { describe, expect, it } from "vitest";

import { JwtAuthService } from "../../src/common/auth/jwt-auth.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import type { BillingSettlementService } from "../../src/modules/billing-settlement/billing-settlement.service";
import type { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import type { TenantIntegrationReadinessItem } from "@drts/contracts";
import { TenantPartnerController } from "../../src/modules/tenant-partner/tenant-partner.controller";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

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
});
