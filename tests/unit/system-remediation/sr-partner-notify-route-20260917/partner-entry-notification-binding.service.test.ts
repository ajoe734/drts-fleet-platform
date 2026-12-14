import { describe, expect, it } from "vitest";
import { PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME } from "@drts/contracts";

import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ApiRequestError } from "../../../../apps/api/src/common/api-envelope";
import { PartnerEntryNotificationBindingController } from "../../../../apps/api/src/modules/tenant-partner/partner-entry-notification-binding.controller";
import {
  computeEndpointFingerprint,
  PartnerEntryNotificationBindingService,
} from "../../../../apps/api/src/modules/tenant-partner/partner-entry-notification-binding.service";
import { PartnerEntryNotificationBindingRepository } from "../../../../apps/api/src/modules/tenant-partner/partner-entry-notification-binding.repository";
import { PartnerNotificationDispatchFacade } from "../../../../apps/api/src/modules/tenant-partner/partner-notification-dispatch.facade";
import { TenantPartnerService } from "../../../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import {
  WebhookDispatchService,
  type WebhookFetchResponse,
} from "../../../../apps/api/src/modules/tenant-partner/webhook-dispatch.service";
import type { BootstrapRequestIdentity } from "../../../../apps/api/src/common/auth";

const ENTRY_SLUG = "route-test-entry";
const WIRE_EVENT = "passenger.assignment_disclosure_ready.v1";
const TEST_WIRE_EVENT = "passenger.notification.test.v1";

const PLATFORM_IDENTITY: BootstrapRequestIdentity = {
  authMode: "bootstrap_headers",
  actorType: "platform_admin",
  actorId: "admin-1",
  realm: "platform",
  tenantId: null,
  roleFamilies: ["platform"],
  roles: ["platform_admin"],
  scopes: ["foundation:read", "foundation:write"],
  requestId: null,
};

function jsonResponse(
  status: number,
  body: Record<string, unknown> | null,
): WebhookFetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === null ? "" : JSON.stringify(body)),
  };
}

function acceptedAckBody(deliveryId: string, notificationId: string) {
  return {
    notification_id: notificationId,
    delivery_id: deliveryId,
    partner_entry_slug: ENTRY_SLUG,
    status: "accepted",
    receipt_id: `receipt_${deliveryId}`,
  };
}

async function createHarness(
  fetchImpl: (
    input: string,
    init?: RequestInit,
  ) => Promise<WebhookFetchResponse>,
) {
  const webhookDispatchService = new WebhookDispatchService((url, init) =>
    (init?.headers as Record<string, string>)["x-drts-event-type"] ===
    "tenant.webhook.test"
      ? Promise.resolve({ ok: true, status: 204 })
      : fetchImpl(url, init),
  );
  const tenantPartnerService = new TenantPartnerService(
    new AuditNotificationService(),
    undefined,
    webhookDispatchService,
  );
  const dispatchFacade = new PartnerNotificationDispatchFacade(
    tenantPartnerService,
  );
  const bindingRepository = new PartnerEntryNotificationBindingRepository();
  const bindingService = new PartnerEntryNotificationBindingService(
    bindingRepository,
    tenantPartnerService,
    dispatchFacade,
  );
  const bindingController = new PartnerEntryNotificationBindingController(
    bindingService,
  );

  const entry = await tenantPartnerService.createPlatformPartnerEntry({
    tenantId: "tenant-demo-001",
    partnerCode: "yuhe",
    partnerType: "bank_partner",
    programId: "program-1",
    entrySlug: ENTRY_SLUG,
    displayName: "Yuhe Residence",
    businessDispatchSubtype: "enterprise_dispatch",
    authMode: "partner_api_key",
    eligibilityMode: "none",
  });

  const createdEndpoint = await tenantPartnerService.createWebhookEndpoint(
    entry.tenantId,
    {
      url: "https://partner.example.test/webhooks/passenger",
      secret: "whsec_partner_route_test",
      events: [WIRE_EVENT, TEST_WIRE_EVENT],
    },
  );
  await tenantPartnerService.sendTestWebhook(entry.tenantId, {
    webhookId: createdEndpoint.webhookId,
  });
  const endpoint = tenantPartnerService.listWebhookEndpoints(
    entry.tenantId,
  )[0]!;

  return {
    tenantPartnerService,
    bindingController,
    bindingService,
    bindingRepository,
    entry,
    endpoint,
  };
}

describe("PartnerEntryNotificationBindingService", () => {
  it("putBinding creates a test_pending binding scoped to the entry's own tenant/partner", async () => {
    const { bindingService, entry, endpoint } = await createHarness(async () =>
      jsonResponse(200, null),
    );
    const binding = await bindingService.putBinding(
      ENTRY_SLUG,
      {
        webhookId: endpoint.webhookId,
        eventTypes: ["assignment_disclosure_ready"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
    );
    expect(binding.tenantId).toBe(entry.tenantId);
    expect(binding.partnerId).toBe(entry.partnerId);
    expect(binding.state).toBe("test_pending");
    expect(binding.version).toBe(1);
  });

  it("putBinding rejects an event type the endpoint isn't subscribed to", async () => {
    const { bindingService, endpoint } = await createHarness(async () =>
      jsonResponse(200, null),
    );
    await expect(
      bindingService.putBinding(
        ENTRY_SLUG,
        {
          webhookId: endpoint.webhookId,
          // endpoint only subscribes to assignment_disclosure_ready + test
          eventTypes: ["driver_arrived"],
          expectedVersion: 0,
        },
        PLATFORM_IDENTITY,
      ),
    ).rejects.toThrow(ApiRequestError);
  });

  it("putBinding 404s a webhookId that doesn't belong to the entry's tenant", async () => {
    const { bindingService } = await createHarness(async () =>
      jsonResponse(200, null),
    );
    await expect(
      bindingService.putBinding(
        ENTRY_SLUG,
        {
          webhookId: "not-a-real-webhook",
          eventTypes: ["assignment_disclosure_ready"],
          expectedVersion: 0,
        },
        PLATFORM_IDENTITY,
      ),
    ).rejects.toThrow(ApiRequestError);
  });

  it("putBinding 403s a tenant-scoped identity outside the entry's tenant (resource scope check)", async () => {
    const { bindingService, endpoint } = await createHarness(async () =>
      jsonResponse(200, null),
    );
    const foreignTenantIdentity: BootstrapRequestIdentity = {
      ...PLATFORM_IDENTITY,
      tenantId: "some-other-tenant",
    };
    await expect(
      bindingService.putBinding(
        ENTRY_SLUG,
        {
          webhookId: endpoint.webhookId,
          eventTypes: ["assignment_disclosure_ready"],
          expectedVersion: 0,
        },
        foreignTenantIdentity,
      ),
    ).rejects.toThrow(ApiRequestError);
  });

  it("testBinding runs a passenger.notification.test.v1 dispatch and records the current endpoint fingerprint on success", async () => {
    const { bindingService, endpoint } = await createHarness(
      async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse(
          200,
          acceptedAckBody(body.delivery_id, body.data.notification_id),
        );
      },
    );
    await bindingService.putBinding(
      ENTRY_SLUG,
      {
        webhookId: endpoint.webhookId,
        eventTypes: ["assignment_disclosure_ready"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
    );

    const result = await bindingService.testBinding(
      ENTRY_SLUG,
      PLATFORM_IDENTITY,
    );
    expect(result.kind).toBe("accepted");

    const binding = await bindingService.getBinding(
      ENTRY_SLUG,
      PLATFORM_IDENTITY,
    );
    expect(binding.validatedAt).not.toBeNull();
    expect(binding.validatedEndpointFingerprint).toBe(
      computeEndpointFingerprint(endpoint),
    );
    // test does not itself flip state to ready
    expect(binding.state).toBe("test_pending");
  });

  it("enableBinding rejects when there is no successful test yet", async () => {
    const { bindingService, endpoint } = await createHarness(async () =>
      jsonResponse(200, null),
    );
    const binding = await bindingService.putBinding(
      ENTRY_SLUG,
      {
        webhookId: endpoint.webhookId,
        eventTypes: ["assignment_disclosure_ready"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
    );
    await expect(
      bindingService.enableBinding(
        ENTRY_SLUG,
        binding.version,
        PLATFORM_IDENTITY,
      ),
    ).rejects.toThrow(ApiRequestError);
  });

  it("enableBinding rejects a stale validation after the endpoint URL rotates (fingerprint mismatch)", async () => {
    const { bindingService, tenantPartnerService, entry, endpoint } =
      await createHarness(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse(
          200,
          acceptedAckBody(body.delivery_id, body.data.notification_id),
        );
      });
    const binding = await bindingService.putBinding(
      ENTRY_SLUG,
      {
        webhookId: endpoint.webhookId,
        eventTypes: ["assignment_disclosure_ready"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
    );
    await bindingService.testBinding(ENTRY_SLUG, PLATFORM_IDENTITY);

    // Endpoint URL rotates after the successful test.
    await tenantPartnerService.updateWebhookEndpoint(
      entry.tenantId,
      endpoint.webhookId,
      {
        url: "https://partner.example.test/webhooks/passenger-v2",
      },
    );

    await expect(
      bindingService.enableBinding(
        ENTRY_SLUG,
        binding.version,
        PLATFORM_IDENTITY,
      ),
    ).rejects.toThrow(ApiRequestError);
  });

  it("enableBinding succeeds once validated against the current endpoint, and disableBinding reverts it", async () => {
    const { bindingService, endpoint } = await createHarness(
      async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse(
          200,
          acceptedAckBody(body.delivery_id, body.data.notification_id),
        );
      },
    );
    const binding = await bindingService.putBinding(
      ENTRY_SLUG,
      {
        webhookId: endpoint.webhookId,
        eventTypes: ["assignment_disclosure_ready"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
    );
    await bindingService.testBinding(ENTRY_SLUG, PLATFORM_IDENTITY);

    const enabled = await bindingService.enableBinding(
      ENTRY_SLUG,
      binding.version,
      PLATFORM_IDENTITY,
    );
    expect(enabled.state).toBe("ready");

    const disabled = await bindingService.disableBinding(
      ENTRY_SLUG,
      enabled.version,
      PLATFORM_IDENTITY,
    );
    expect(disabled.state).toBe("disabled");
  });

  it("testBinding surfaces a typed failure (not an accepted ack) on an invalid partner response, without touching validation state", async () => {
    const { bindingService, endpoint } = await createHarness(async () =>
      jsonResponse(204, null),
    );
    await bindingService.putBinding(
      ENTRY_SLUG,
      {
        webhookId: endpoint.webhookId,
        eventTypes: ["assignment_disclosure_ready"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
    );

    const result = await bindingService.testBinding(
      ENTRY_SLUG,
      PLATFORM_IDENTITY,
    );
    expect(result.kind).toBe("failed");

    const binding = await bindingService.getBinding(
      ENTRY_SLUG,
      PLATFORM_IDENTITY,
    );
    expect(binding.validatedAt).toBeNull();
    expect(binding.validatedEndpointFingerprint).toBeNull();
  });

  it("formal PUT path accepts explicitly subscribed trip_cancelled alongside all five existing events without auto-subscribing", async () => {
    const { bindingController, tenantPartnerService, entry } =
      await createHarness(async () => jsonResponse(200, null));
    const allExternalEvents = Object.values(
      PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME,
    );
    expect(PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.trip_cancelled).toBe(
      "passenger.trip_cancelled.v1",
    );

    const subscribedEndpoint = await tenantPartnerService.createWebhookEndpoint(
      entry.tenantId,
      {
        url: "https://partner.example.test/webhooks/passenger-all",
        secret: "whsec_partner_route_test_all",
        events: [...allExternalEvents, TEST_WIRE_EVENT],
      },
    );

    const created = await bindingController.putBinding(
      ENTRY_SLUG,
      {
        webhookId: subscribedEndpoint.webhookId,
        eventTypes: ["assignment_disclosure_ready"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
      "req-create-v1",
    );
    expect(created.data.version).toBe(1);
    expect(created.data.eventTypes).toEqual(["assignment_disclosure_ready"]);

    const updated = await bindingController.putBinding(
      ENTRY_SLUG,
      {
        webhookId: subscribedEndpoint.webhookId,
        eventTypes: [
          "assignment_disclosure_ready",
          "assignment_replaced",
          "eta_changed",
          "driver_arrived",
          "receipt_ready",
          "trip_cancelled",
        ],
        expectedVersion: 1,
      },
      PLATFORM_IDENTITY,
      "req-put-trip-cancelled",
    );
    expect(updated.data.version).toBe(2);
    expect(updated.data.state).toBe("test_pending");
    expect(updated.data.eventTypes).toEqual([
      "assignment_disclosure_ready",
      "assignment_replaced",
      "eta_changed",
      "driver_arrived",
      "receipt_ready",
      "trip_cancelled",
    ]);
  });

  it("formal PUT path rejects trip_cancelled when endpoint is not subscribed to passenger.trip_cancelled.v1 and preserves existing binding and endpoint", async () => {
    const { bindingController, tenantPartnerService, entry, endpoint } =
      await createHarness(async () => jsonResponse(200, null));
    await bindingController.putBinding(
      ENTRY_SLUG,
      {
        webhookId: endpoint.webhookId,
        eventTypes: ["assignment_disclosure_ready"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
      "req-seed-existing",
    );

    let caught: unknown;
    try {
      await bindingController.putBinding(
        ENTRY_SLUG,
        {
          webhookId: endpoint.webhookId,
          eventTypes: ["assignment_disclosure_ready", "trip_cancelled"],
          expectedVersion: 1,
        },
        PLATFORM_IDENTITY,
        "req-unsubscribed-cancel",
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ApiRequestError);
    const err = caught as ApiRequestError;
    expect(err.getStatus()).toBe(409);
    expect(err.code).toBe(
      "PARTNER_NOTIFICATION_BINDING_ENDPOINT_EVENTS_MISSING",
    );
    expect(
      (err.getResponse() as { error: { details: unknown } }).error.details,
    ).toEqual({
      webhookId: endpoint.webhookId,
      missing: ["trip_cancelled"],
    });

    const existing = await bindingController.getBinding(
      ENTRY_SLUG,
      PLATFORM_IDENTITY,
    );
    expect(existing.data.version).toBe(1);
    expect(existing.data.eventTypes).toEqual(["assignment_disclosure_ready"]);
    const latestEndpoint = tenantPartnerService
      .listWebhookEndpoints(entry.tenantId)
      .find((item) => item.webhookId === endpoint.webhookId);
    expect(latestEndpoint?.events).not.toContain("passenger.trip_cancelled.v1");
  });

  it("formal PUT path rejects unknown/disallowed event types without outdated five-event wording and preserves existing binding", async () => {
    const { bindingController, endpoint } = await createHarness(async () =>
      jsonResponse(200, null),
    );
    await bindingController.putBinding(
      ENTRY_SLUG,
      {
        webhookId: endpoint.webhookId,
        eventTypes: ["assignment_disclosure_ready"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
      "req-seed-existing-2",
    );

    let caught: unknown;
    try {
      await bindingController.putBinding(
        ENTRY_SLUG,
        {
          webhookId: endpoint.webhookId,
          eventTypes: [
            "payment_recovery_required" as any,
            "unknown_event" as any,
            "toString" as any,
          ],
          expectedVersion: 1,
        },
        PLATFORM_IDENTITY,
        "req-invalid-events",
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ApiRequestError);
    const err = caught as ApiRequestError;
    expect(err.getStatus()).toBe(400);
    expect(err.code).toBe("PARTNER_NOTIFICATION_BINDING_EVENT_TYPES_INVALID");
    const responseBody = err.getResponse() as {
      error: { message: string; details: unknown };
    };
    expect(responseBody.error.message).not.toMatch(/\bfive\b/i);
    expect(responseBody.error.details).toEqual({
      invalid: ["payment_recovery_required", "unknown_event", "toString"],
    });

    const existing = await bindingController.getBinding(
      ENTRY_SLUG,
      PLATFORM_IDENTITY,
    );
    expect(existing.data.version).toBe(1);
    expect(existing.data.eventTypes).toEqual(["assignment_disclosure_ready"]);
  });

  it("formal PUT path rejects expectedVersion conflict even when endpoint subscribes to passenger.trip_cancelled.v1 and preserves existing binding", async () => {
    const { bindingController, tenantPartnerService, entry } =
      await createHarness(async () => jsonResponse(200, null));
    const subscribedEndpoint = await tenantPartnerService.createWebhookEndpoint(
      entry.tenantId,
      {
        url: "https://partner.example.test/webhooks/passenger-version-check",
        secret: "whsec_partner_route_version",
        events: [
          ...Object.values(PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME),
          TEST_WIRE_EVENT,
        ],
      },
    );

    await bindingController.putBinding(
      ENTRY_SLUG,
      {
        webhookId: subscribedEndpoint.webhookId,
        eventTypes: ["assignment_disclosure_ready"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
      "req-seed-v1",
    );

    let caught: unknown;
    try {
      await bindingController.putBinding(
        ENTRY_SLUG,
        {
          webhookId: subscribedEndpoint.webhookId,
          eventTypes: ["assignment_disclosure_ready", "trip_cancelled"],
          expectedVersion: 0,
        },
        PLATFORM_IDENTITY,
        "req-stale-version",
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ApiRequestError);
    const err = caught as ApiRequestError;
    expect(err.getStatus()).toBe(409);
    expect(err.code).toBe("PARTNER_NOTIFICATION_BINDING_VERSION_CONFLICT");

    const existing = await bindingController.getBinding(
      ENTRY_SLUG,
      PLATFORM_IDENTITY,
    );
    expect(existing.data.version).toBe(1);
    expect(existing.data.eventTypes).toEqual(["assignment_disclosure_ready"]);
  });

  it("formal PUT path enforces tenant scope authorization (403) when requesting trip_cancelled", async () => {
    const { bindingController, tenantPartnerService, entry } =
      await createHarness(async () => jsonResponse(200, null));
    const subscribedEndpoint = await tenantPartnerService.createWebhookEndpoint(
      entry.tenantId,
      {
        url: "https://partner.example.test/webhooks/passenger-auth-check",
        secret: "whsec_partner_route_auth",
        events: [
          ...Object.values(PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME),
          TEST_WIRE_EVENT,
        ],
      },
    );

    let caught: unknown;
    try {
      await bindingController.putBinding(
        ENTRY_SLUG,
        {
          webhookId: subscribedEndpoint.webhookId,
          eventTypes: ["trip_cancelled"],
          expectedVersion: 0,
        },
        {
          ...PLATFORM_IDENTITY,
          tenantId: "some-other-tenant",
        },
        "req-cross-tenant",
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ApiRequestError);
    const err = caught as ApiRequestError;
    expect(err.getStatus()).toBe(403);
    expect(err.code).toBe("PARTNER_NOTIFICATION_BINDING_TENANT_SCOPE_DENIED");

    let notFoundCaught: unknown;
    try {
      await bindingController.getBinding(ENTRY_SLUG, PLATFORM_IDENTITY);
    } catch (error) {
      notFoundCaught = error;
    }
    expect(notFoundCaught).toBeInstanceOf(ApiRequestError);
    const notFoundErr = notFoundCaught as ApiRequestError;
    expect(notFoundErr.getStatus()).toBe(404);
    expect(notFoundErr.code).toBe("PARTNER_NOTIFICATION_BINDING_NOT_FOUND");
  });

  it("formal PUT path maps trip_cancelled strictly to passenger.trip_cancelled.v1 on an endpoint subscribed only to cancellation", async () => {
    const { bindingController, tenantPartnerService, entry } =
      await createHarness(async () => jsonResponse(200, null));
    const cancelOnlyEndpoint = await tenantPartnerService.createWebhookEndpoint(
      entry.tenantId,
      {
        url: "https://partner.example.test/webhooks/passenger-cancel-only",
        secret: "whsec_partner_route_cancel_only",
        events: ["passenger.trip_cancelled.v1", TEST_WIRE_EVENT],
      },
    );

    const created = await bindingController.putBinding(
      ENTRY_SLUG,
      {
        webhookId: cancelOnlyEndpoint.webhookId,
        eventTypes: ["trip_cancelled"],
        expectedVersion: 0,
      },
      PLATFORM_IDENTITY,
      "req-cancel-only",
    );
    expect(created.data.version).toBe(1);
    expect(created.data.state).toBe("test_pending");
    expect(created.data.eventTypes).toEqual(["trip_cancelled"]);

    let missingEtaCaught: unknown;
    try {
      await bindingController.putBinding(
        ENTRY_SLUG,
        {
          webhookId: cancelOnlyEndpoint.webhookId,
          eventTypes: ["eta_changed"],
          expectedVersion: 1,
        },
        PLATFORM_IDENTITY,
        "req-missing-eta",
      );
    } catch (error) {
      missingEtaCaught = error;
    }

    expect(missingEtaCaught).toBeInstanceOf(ApiRequestError);
    const missingEtaErr = missingEtaCaught as ApiRequestError;
    expect(missingEtaErr.getStatus()).toBe(409);
    expect(missingEtaErr.code).toBe(
      "PARTNER_NOTIFICATION_BINDING_ENDPOINT_EVENTS_MISSING",
    );
    expect(
      (missingEtaErr.getResponse() as { error: { details: unknown } }).error
        .details,
    ).toEqual({
      webhookId: cancelOnlyEndpoint.webhookId,
      missing: ["eta_changed"],
    });

    const existing = await bindingController.getBinding(
      ENTRY_SLUG,
      PLATFORM_IDENTITY,
    );
    expect(existing.data.version).toBe(1);
    expect(existing.data.eventTypes).toEqual(["trip_cancelled"]);
  });
});

describe("computeEndpointFingerprint", () => {
  const base = {
    url: "https://partner.example.test/webhooks/passenger",
    events: ["passenger.assignment_disclosure_ready.v1"],
    secretVersion: 1,
    ownerRef: "owner-1",
    status: "active" as const,
  };

  it("is deterministic for identical inputs", () => {
    expect(computeEndpointFingerprint(base)).toBe(
      computeEndpointFingerprint({ ...base }),
    );
  });

  it("changes when url, events, secretVersion, or ownerRef change", () => {
    const fp = computeEndpointFingerprint(base);
    expect(
      computeEndpointFingerprint({ ...base, url: base.url + "/v2" }),
    ).not.toBe(fp);
    expect(
      computeEndpointFingerprint({
        ...base,
        events: [...base.events, "passenger.eta_changed.v1"],
      }),
    ).not.toBe(fp);
    expect(computeEndpointFingerprint({ ...base, secretVersion: 2 })).not.toBe(
      fp,
    );
    expect(
      computeEndpointFingerprint({ ...base, ownerRef: "owner-2" }),
    ).not.toBe(fp);
  });

  it("is insensitive to event array order", () => {
    const a = computeEndpointFingerprint({
      ...base,
      events: ["passenger.eta_changed.v1", "passenger.driver_arrived.v1"],
    });
    const b = computeEndpointFingerprint({
      ...base,
      events: ["passenger.driver_arrived.v1", "passenger.eta_changed.v1"],
    });
    expect(a).toBe(b);
  });
});
