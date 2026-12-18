import { createHash } from "node:crypto";

import { beforeAll, describe, expect, it, vi } from "vitest";

// Partner ingress credentials are now resolved from env at TenantPartnerService
// construction time; seed the demo keys before any service is built.
beforeAll(() => {
  process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
    "pk_demo_alpha_airport_20260428";
  process.env.PARTNER_INGRESS_KEY_BANK_DEMO_BETA_AIRPORT =
    "pk_demo_beta_airport_20260428";
});

import type {
  IdentityContext,
  PartnerChannelEntryRecord,
  PartnerEligibilityVerificationRecord,
} from "@drts/contracts";

import { ApiRequestError } from "../../apps/api/src/common/api-envelope";
import { AuditNotificationService } from "../../apps/api/src/modules/audit-notification/audit-notification.service";
import {
  type PersistTenantPartnerChanges,
  type StoredTenantApiKeyRecord,
  TenantPartnerRepository,
  type TenantPartnerState,
  type StoredWebhookEndpointRecord,
} from "../../apps/api/src/modules/tenant-partner/tenant-partner.repository";
import { TenantPartnerService } from "../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import { WebhookDispatchService } from "../../apps/api/src/modules/tenant-partner/webhook-dispatch.service";

const TENANT_ID = "tenant-demo-001";
const OTHER_TENANT_ID = "tenant-other-001";

function clonePartnerState(state: TenantPartnerState): TenantPartnerState {
  return JSON.parse(JSON.stringify(state)) as TenantPartnerState;
}

function createEmptyPartnerState(): TenantPartnerState {
  return {
    notificationPreferences: [],
    webhookEndpoints: [],
    webhookDeliveries: [],
    slaProfiles: [],
    partnerEntries: [],
    partnerIngressCredentials: [],
    partnerEligibilityVerifications: [],
    approvalRules: [],
    approvalRequests: [],
    approvalDecisions: [],
    passengers: [],
    addresses: [],
    costCenters: [],
    quotaPolicies: [],
    quotaLedger: [],
    quotaMonthlySnapshots: [],
    userRoles: [],
    apiKeys: [],
  };
}

function mergeUniqueByKey<T extends object>(
  items: readonly T[],
  key: keyof T,
  existing: T[],
) {
  const merged = new Map<string, T>();
  for (const item of existing) {
    merged.set(String(item[key]), JSON.parse(JSON.stringify(item)) as T);
  }
  for (const item of items) {
    merged.set(String(item[key]), JSON.parse(JSON.stringify(item)) as T);
  }
  return Array.from(merged.values());
}

function createMemoryTenantPartnerRepository(
  initial?: Partial<TenantPartnerState>,
) {
  const state: TenantPartnerState = {
    ...createEmptyPartnerState(),
    ...initial,
  };

  const repository: Pick<
    TenantPartnerRepository,
    | "loadState"
    | "persistChanges"
    | "persistConfigurationChanges"
    | "isEnabled"
    | "reportPersistenceFailure"
  > = {
    isEnabled: () => true,
    persistConfigurationChanges: (changes) =>
      repository.persistChanges(changes),
    loadState: vi.fn(async () => clonePartnerState(state)),
    persistChanges: vi.fn(async (changes: PersistTenantPartnerChanges) => {
      if (changes.notificationPreferences) {
        state.notificationPreferences = mergeUniqueByKey(
          changes.notificationPreferences,
          "tenantId",
          state.notificationPreferences,
        );
      }
      if (changes.webhookEndpoints) {
        state.webhookEndpoints = mergeUniqueByKey(
          changes.webhookEndpoints,
          "webhookId",
          state.webhookEndpoints,
        );
      }
      if (changes.webhookDeliveries) {
        state.webhookDeliveries = mergeUniqueByKey(
          changes.webhookDeliveries,
          "deliveryId",
          state.webhookDeliveries,
        );
      }
      if (changes.slaProfiles) {
        state.slaProfiles = mergeUniqueByKey(
          changes.slaProfiles,
          "tenantId",
          state.slaProfiles,
        );
      }
      if (changes.partnerEntries) {
        state.partnerEntries = mergeUniqueByKey(
          changes.partnerEntries as readonly PartnerChannelEntryRecord[],
          "entrySlug",
          state.partnerEntries,
        );
      }
      if (changes.partnerEligibilityVerifications) {
        state.partnerEligibilityVerifications = mergeUniqueByKey(
          changes.partnerEligibilityVerifications as readonly PartnerEligibilityVerificationRecord[],
          "eligibilityVerificationId",
          state.partnerEligibilityVerifications,
        );
      }
      if (changes.passengers) {
        state.passengers = mergeUniqueByKey(
          changes.passengers,
          "passengerId",
          state.passengers,
        );
      }
      if (changes.addresses) {
        state.addresses = mergeUniqueByKey(
          changes.addresses,
          "addressId",
          state.addresses,
        );
      }
      if (changes.userRoles) {
        state.userRoles = mergeUniqueByKey(
          changes.userRoles,
          "userId",
          state.userRoles,
        );
      }
      if (changes.apiKeys) {
        state.apiKeys = mergeUniqueByKey(
          changes.apiKeys,
          "apiKeyId",
          state.apiKeys,
        );
      }
    }),
    reportPersistenceFailure: vi.fn(),
  };

  return {
    repository: repository as TenantPartnerRepository,
    snapshot: () => clonePartnerState(state),
  };
}

describe("tenant partner foundation service", () => {
  it("exposes active partner channel entries for bank-specific airport flows", () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const entries = tenantPartnerService.listPartnerEntries();
    const alphaEntry = tenantPartnerService.getPartnerEntry(
      "bank-demo-alpha-airport",
    );

    // 11 active entries: 2 demo bank flows, the referral demo, the formal
    // Yuhe referral entry, 4 canonical airport-card issuers, the
    // insurance/travel partner routes, and the fleet partner demo entry
    // (FLEET-ONB-001).
    expect(entries).toHaveLength(11);
    expect(entries.map((entry) => entry.entrySlug)).toEqual(
      expect.arrayContaining([
        "bank-demo-alpha-airport",
        "bank-demo-beta-airport",
        "referral-demo-community",
        "yuhe-residence",
        "acme",
        "contoso",
        "fabrikam",
        "northwind",
        "tailspin",
        "adventureworks",
        "fleet-demo-001",
      ]),
    );
    expect(alphaEntry).toMatchObject({
      tenantId: TENANT_ID,
      partnerCode: "bank_demo_alpha",
      businessDispatchSubtype: "credit_card_airport_transfer",
      eligibilityMode: "bank_card_inline",
    });
    expect(
      tenantPartnerService.getPartnerEntry("yuhe-residence"),
    ).toMatchObject({
      partnerId: "partner_ead6bf3d-e858-47cc-bfe1-5a3742524118",
      partnerCode: "yuhe",
      partnerType: "referral_channel",
      tenantId: TENANT_ID,
      programId: "program-referral-community",
      entryHost: "app.fabrikam-living.example",
      entryPath: "/embed/yuhe-residence",
      displayName: "法碧康物業",
      themeAccent: "#0F766E",
      brandingMetadata: {
        displayName: "法碧康物業",
        themeAccent: "#0F766E",
        supportEmail: null,
        supportPhone: "0800-911-200",
      },
      status: "active",
      activeFlag: true,
    });
  });

  it("verifies partner eligibility and stores provenance for eligible partner entries", async () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const verification = await tenantPartnerService.verifyPartnerEligibility(
      {
        entrySlug: "bank-demo-alpha-airport",
        cardLast4: "2468",
      },
      "partner-eligibility-request",
    );

    expect(verification).toMatchObject({
      tenantId: TENANT_ID,
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
      verificationStatus: "eligible",
      verificationReasonCode: "DEMO_CARD_PROGRAM_MATCHED",
      benefitReference: "benefit-bank_demo_alpha-2468",
      issuerAuthorizationRef: "issuer-auth-bank_demo_alpha-2468",
    });
    expect(
      tenantPartnerService.getPartnerEligibilityVerification(
        verification.eligibilityVerificationId,
      ),
    ).toMatchObject({
      eligibilityVerificationId: verification.eligibilityVerificationId,
      verificationStatus: "eligible",
    });
    const verifyAudit = tenantPartnerService
      .listTenantAudit(TENANT_ID)
      .find((entry) => entry.actionName === "verify_partner_eligibility");
    expect(verifyAudit).toBeDefined();
  });

  it("marks odd inline-card programs as ineligible and accepts reference-based entries", async () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const rejected = await tenantPartnerService.verifyPartnerEligibility({
      entrySlug: "bank-demo-alpha-airport",
      cardLast4: "1357",
    });
    const acceptedByReference =
      await tenantPartnerService.verifyPartnerEligibility({
        entrySlug: "bank-demo-beta-airport",
        referenceToken: "BETA0001",
      });

    // Ineligible verifications now retain the derived benefit/issuer refs for
    // audit traceability; ineligibility is communicated via reasonCode/status.
    expect(rejected).toMatchObject({
      verificationStatus: "ineligible",
      verificationReasonCode: "DEMO_CARD_PROGRAM_NOT_ELIGIBLE",
    });
    // Reference-token verifications now derive benefitReference and
    // issuerAuthorizationRef from a hash of the token rather than echoing the
    // raw value back. Assert the eligibility status and the structural prefix.
    expect(acceptedByReference).toMatchObject({
      verificationStatus: "eligible",
      verificationReasonCode: "DEMO_REFERENCE_ACCEPTED",
    });
    expect(acceptedByReference.benefitReference).toMatch(/^benefit-/);
    expect(acceptedByReference.issuerAuthorizationRef).toMatch(/^issuer-/);
    expect(acceptedByReference.referenceTokenHash).toMatch(/^sha256:/);
  });

  it("issues partner ingress identity only for the matching api key", () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const session = tenantPartnerService.authenticatePartnerBootstrap(
      {
        entrySlug: "bank-demo-alpha-airport",
        apiKey: "pk_demo_alpha_airport_20260428",
      },
      "partner-bootstrap-request",
    );

    expect(session.identity).toMatchObject({
      actorType: "partner_api_key",
      actorId: "partner-key-alpha-demo",
      realm: "partner",
      tenantId: TENANT_ID,
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
    });
    expect(auditService.listAuditLogs()[0]).toMatchObject({
      actionName: "partner_ingress_authenticated",
      tenantId: TENANT_ID,
    });
  });

  it("rejects partner ingress when the api key is invalid", () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    expect(() =>
      tenantPartnerService.authenticatePartnerBootstrap(
        {
          entrySlug: "bank-demo-alpha-airport",
          apiKey: "wrong-demo-key",
        },
        "partner-bootstrap-invalid-request",
      ),
    ).toThrowError(ApiRequestError);
    expect(auditService.listAuditLogs()[0]).toMatchObject({
      actionName: "partner_ingress_rejected",
      tenantId: TENANT_ID,
    });
  });

  it("rejects eligibility verification when partner identity targets another entry", async () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);
    const alphaIdentity = tenantPartnerService.authenticatePartnerBootstrap({
      entrySlug: "bank-demo-alpha-airport",
      apiKey: "pk_demo_alpha_airport_20260428",
    }).identity;

    // verifyPartnerEligibility is async; the cross-partner identity check
    // surfaces as a rejected promise rather than a synchronous throw.
    await expect(
      tenantPartnerService.verifyPartnerEligibility(
        {
          entrySlug: "bank-demo-beta-airport",
          referenceToken: "BETA0001",
        },
        "cross-partner-verify-request",
        alphaIdentity,
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("persists partner entries across repository reloads", async () => {
    const store = createMemoryTenantPartnerRepository();
    const firstService = new TenantPartnerService(
      new AuditNotificationService(),
      store.repository,
    );

    await firstService.onModuleInit();
    await Promise.resolve();

    const reloadedService = new TenantPartnerService(
      new AuditNotificationService(),
      store.repository,
    );
    await reloadedService.onModuleInit();

    expect(store.snapshot().partnerEntries).toHaveLength(11);
    expect(reloadedService.listPartnerEntries()).toEqual(
      firstService.listPartnerEntries(),
    );
  });

  it("persists eligibility verifications across repository reloads", async () => {
    const store = createMemoryTenantPartnerRepository();
    const firstService = new TenantPartnerService(
      new AuditNotificationService(),
      store.repository,
    );

    await firstService.onModuleInit();
    const verification = await firstService.verifyPartnerEligibility(
      {
        entrySlug: "bank-demo-alpha-airport",
        cardLast4: "2468",
      },
      "persisted-verification-request",
    );
    await Promise.resolve();

    const reloadedService = new TenantPartnerService(
      new AuditNotificationService(),
      store.repository,
    );
    await reloadedService.onModuleInit();

    expect(store.snapshot().partnerEligibilityVerifications).toHaveLength(1);
    expect(
      reloadedService.getPartnerEligibilityVerification(
        verification.eligibilityVerificationId,
      ),
    ).toMatchObject({
      eligibilityVerificationId: verification.eligibilityVerificationId,
      verificationStatus: "eligible",
      requestMetadata: {
        cardLast4: "2468",
        requestId: "persisted-verification-request",
      },
    });
  });

  it("updates tenant notification preferences and writes tenant audit", () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const result = tenantPartnerService.updateNotificationPreferences(
      TENANT_ID,
      {
        subscriptions: [
          {
            eventType: "tenant.sla.threshold_breached",
            channel: "webhook",
            enabled: true,
          },
        ],
      },
      "tenant-notification-request",
    );

    expect(result.status).toBe("updated");
    expect(
      tenantPartnerService.getNotificationPreferences(TENANT_ID).subscriptions,
    ).toHaveLength(1);
    expect(tenantPartnerService.listTenantAudit(TENANT_ID)[0]?.actionName).toBe(
      "update_notification_subscription",
    );
  });

  it("creates a webhook endpoint and dispatches a test delivery", async () => {
    const auditService = new AuditNotificationService();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 204,
    }));
    const tenantPartnerService = new TenantPartnerService(
      auditService,
      undefined,
      new WebhookDispatchService(fetchMock),
    );

    const webhook = await tenantPartnerService.createWebhookEndpoint(
      TENANT_ID,
      {
        url: "https://tenant.example.com/webhooks/drts",
        secret: "local-test-secret",
        events: ["tenant.sla.threshold_breached"],
      },
      "webhook-create-request",
    );

    const delivery = await tenantPartnerService.sendTestWebhook(
      TENANT_ID,
      {
        webhookId: webhook.webhookId,
      },
      "webhook-test-request",
    );
    const dispatchedDelivery =
      tenantPartnerService.listWebhookDeliveries(TENANT_ID)[0];
    const firstRequestInit = (
      fetchMock.mock.calls[0] as [string, RequestInit | undefined] | undefined
    )?.[1];
    // createWebhookEndpoint now returns the endpoint in "test_pending"; status
    // flips to "active" only after a successful test delivery. Re-read the
    // endpoint snapshot to assert the activated state.
    const activatedWebhook = tenantPartnerService
      .listWebhookEndpoints(TENANT_ID)
      .find((endpoint) => endpoint.webhookId === webhook.webhookId);

    expect(activatedWebhook?.status).toBe("active");
    expect(delivery?.httpStatus).toBe(204);
    expect(delivery?.nextAttemptAt).toBeNull();
    expect(tenantPartnerService.listWebhookDeliveries(TENANT_ID)).toHaveLength(
      1,
    );
    expect(dispatchedDelivery?.status).toBe("delivered");
    expect(dispatchedDelivery?.attempt).toBe(1);
    expect(
      tenantPartnerService.listWebhookEndpoints(TENANT_ID)[0]?.runtimeMetadata
        .retryPolicy.maxAttempts,
    ).toBe(5);
    expect(
      tenantPartnerService.listWebhookEndpoints(TENANT_ID)[0]?.runtimeMetadata
        .secretRotation.currentVersion,
    ).toBe(1);
    expect(
      firstRequestInit?.headers &&
        "x-drts-webhook-signature" in firstRequestInit.headers,
    ).toBe(true);
    expect(String(firstRequestInit?.body)).toContain('"delivery_id"');
    expect(String(firstRequestInit?.body)).not.toContain('"deliveryId"');
    // listWebhookEndpoints / listWebhookDeliveries self-audit, so the most
    // recent log entry isn't necessarily send_test_webhook. Assert presence
    // anywhere in the trail.
    expect(
      tenantPartnerService
        .listTenantAudit(TENANT_ID)
        .some((entry) => entry.actionName === "send_test_webhook"),
    ).toBe(true);
  });

  it("retries a failed webhook delivery with exponential backoff scheduling", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-17T12:00:00.000Z"));

    try {
      const auditService = new AuditNotificationService();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 503,
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 204,
        });
      const tenantPartnerService = new TenantPartnerService(
        auditService,
        undefined,
        new WebhookDispatchService(fetchMock),
      );

      const webhook = await tenantPartnerService.createWebhookEndpoint(
        TENANT_ID,
        {
          url: "https://tenant.example.com/webhooks/retry",
          secret: "retry-secret",
          events: ["tenant.sla.threshold_breached"],
        },
        "webhook-create-request",
      );

      const firstAttempt = await tenantPartnerService.sendTestWebhook(
        TENANT_ID,
        {
          webhookId: webhook.webhookId,
        },
        "webhook-test-request",
      );

      expect(firstAttempt).toEqual(
        expect.objectContaining({
          attempt: 1,
          httpStatus: 503,
          nextAttemptAt: "2026-04-17T12:00:30.000Z",
        }),
      );
      expect(
        tenantPartnerService.listWebhookDeliveries(TENANT_ID)[0]?.status,
      ).toBe("queued");

      await vi.advanceTimersByTimeAsync(30_000);

      const delivery = tenantPartnerService.listWebhookDeliveries(TENANT_ID)[0];
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(delivery?.status).toBe("delivered");
      expect(delivery?.attempt).toBe(2);
      expect(delivery?.httpStatus).toBe(204);
      expect(delivery?.nextAttemptAt).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes subscribed order events only for the matching tenant", async () => {
    const auditService = new AuditNotificationService();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 204,
    }));
    const tenantPartnerService = new TenantPartnerService(
      auditService,
      undefined,
      new WebhookDispatchService(fetchMock),
    );

    const tenantWebhook = await tenantPartnerService.createWebhookEndpoint(
      TENANT_ID,
      {
        url: "https://tenant.example.com/webhooks/completed",
        secret: "tenant-secret",
        events: ["order.completed"],
      },
    );
    const otherWebhook = await tenantPartnerService.createWebhookEndpoint(
      OTHER_TENANT_ID,
      {
        url: "https://other.example.com/webhooks/orders",
        secret: "other-secret",
        events: ["order.created"],
      },
    );
    // Endpoints start in "test_pending"; activate both via a successful test
    // webhook before publishing business events.
    await tenantPartnerService.sendTestWebhook(TENANT_ID, {
      webhookId: tenantWebhook.webhookId,
    });
    await tenantPartnerService.sendTestWebhook(OTHER_TENANT_ID, {
      webhookId: otherWebhook.webhookId,
    });
    fetchMock.mockClear();

    const createdResults = await tenantPartnerService.publishWebhookEvent(
      TENANT_ID,
      {
        eventType: "order.created",
        occurredAt: "2026-04-17T12:30:00.000Z",
        data: {
          orderId: "order-001",
          orderNo: "O-001",
          orderStatus: "created",
        },
      },
    );
    const completedResults = await tenantPartnerService.publishWebhookEvent(
      TENANT_ID,
      {
        eventType: "order.completed",
        occurredAt: "2026-04-17T12:45:00.000Z",
        data: {
          orderId: "order-001",
          orderNo: "O-001",
          orderStatus: "completed",
        },
      },
    );

    expect(createdResults).toEqual([]);
    expect(completedResults).toHaveLength(1);
    const tenantBusinessDeliveries = tenantPartnerService
      .listWebhookDeliveries(TENANT_ID)
      .filter((delivery) => delivery.eventType !== "tenant.webhook.test");
    expect(tenantBusinessDeliveries).toHaveLength(1);
    expect(tenantBusinessDeliveries[0]?.eventType).toBe("order.completed");
    expect(
      tenantPartnerService
        .listWebhookDeliveries(OTHER_TENANT_ID)
        .filter((delivery) => delivery.eventType !== "tenant.webhook.test"),
    ).toEqual([]);
    // fetchMock was cleared after the two test-webhook activations.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstRequestInit = (
      fetchMock.mock.calls[0] as [string, RequestInit | undefined] | undefined
    )?.[1];
    expect(String(firstRequestInit?.body)).toContain('"order_id"');
    expect(String(firstRequestInit?.body)).toContain("order.completed");
  });

  it("rotates webhook secrets and records rotation history", async () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const webhook = await tenantPartnerService.createWebhookEndpoint(
      TENANT_ID,
      {
        url: "https://tenant.example.com/webhooks/drts",
        secret: "local-test-secret",
        events: ["tenant.sla.threshold_breached"],
      },
      "webhook-create-request",
    );

    const rotated = await tenantPartnerService.rotateWebhookSecret(
      TENANT_ID,
      {
        webhookId: webhook.webhookId,
        secret: "rotated-test-secret",
        rotationReason: "quarterly-rotation",
      },
      "webhook-rotate-request",
    );

    const endpoint = tenantPartnerService.listWebhookEndpoints(TENANT_ID)[0];

    expect(rotated?.secretVersion).toBe(2);
    expect(rotated?.rotationCount).toBe(2);
    expect(endpoint?.secretVersion).toBe(2);
    expect(endpoint?.runtimeMetadata.secretRotation.rotationCount).toBe(2);
    expect(
      endpoint?.runtimeMetadata.secretRotation.history[1]?.rotationReason,
    ).toBe("quarterly-rotation");
    expect(auditService.listAuditLogs()[0]?.actionName).toBe(
      "rotate_webhook_secret",
    );
  });

  it("updates webhook metadata through a first-class tenant command path", async () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const webhook = await tenantPartnerService.createWebhookEndpoint(
      TENANT_ID,
      {
        url: "https://tenant.example.com/webhooks/drts",
        secret: "local-test-secret",
        events: ["tenant.sla.threshold_breached"],
      },
      "webhook-create-request",
    );

    const updated = await tenantPartnerService.updateWebhookEndpoint(
      TENANT_ID,
      webhook.webhookId,
      {
        url: "https://tenant.example.com/webhooks/drts-v2",
        events: [
          "tenant.sla.threshold_breached",
          "tenant.billing_profile.updated",
        ],
        status: "test_pending",
      },
      "webhook-update-request",
    );

    expect(updated.url).toBe("https://tenant.example.com/webhooks/drts-v2");
    expect(updated.events).toEqual([
      "tenant.sla.threshold_breached",
      "tenant.billing_profile.updated",
    ]);
    expect(updated.status).toBe("test_pending");
    expect(auditService.listAuditLogs()[0]?.actionName).toBe(
      "update_webhook_endpoint",
    );
  });

  it("manages passengers, addresses, tenant roles, and API keys as tenant source-of-truth records", async () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const passenger = await tenantPartnerService.upsertPassenger(
      TENANT_ID,
      {
        fullName: "測試乘客",
        employeeNo: "E2001",
        departmentName: "客服部",
        mobile: "0912-000-001",
        email: "passenger@example.com",
      },
      "passenger-upsert-request",
    );
    const address = await tenantPartnerService.upsertAddress(
      TENANT_ID,
      {
        ownerPassengerId: passenger.passengerId,
        addressName: "客戶總部",
        addressText: "台北市信義區松高路 1 號",
        tags: ["office", "vip"],
      },
      "address-upsert-request",
    );
    const tenantUser = await tenantPartnerService.createTenantUser(
      TENANT_ID,
      {
        email: "ops-admin@example.com",
        displayName: "Ops Admin",
        roleCode: "tenant_ops_admin",
      },
      "tenant-user-create-request",
    );
    const updatedUser = await tenantPartnerService.updateTenantUserRole(
      TENANT_ID,
      tenantUser.userId,
      {
        roleCode: "tenant_finance_admin",
        status: "active",
      },
      "tenant-user-update-request",
    );
    const issuedApiKey = await tenantPartnerService.issueApiKey(
      TENANT_ID,
      {
        keyName: "Tenant Automation Key",
        scopes: ["tenant:read", "tenant:write"],
      },
      "tenant-api-key-issue-request",
    );
    const rotatedApiKey = await tenantPartnerService.rotateApiKey(
      TENANT_ID,
      issuedApiKey.apiKey.apiKeyId,
      {
        scopes: ["tenant:read"],
      },
      "tenant-api-key-rotate-request",
    );

    expect(passenger.fullName).toBe("測試乘客");
    expect(address.ownerPassengerId).toBe(passenger.passengerId);
    expect(updatedUser.roleCode).toBe("tenant_finance_admin");
    expect(updatedUser.status).toBe("active");
    expect(issuedApiKey.plaintextKey).toMatch(/^tk_/);
    expect(
      tenantPartnerService
        .listApiKeys(TENANT_ID)
        .find((apiKey) => apiKey.apiKeyId === issuedApiKey.apiKey.apiKeyId)
        ?.maskedSuffix,
    ).toMatch(/^\*\*\*\*/);
    expect(rotatedApiKey.revokedApiKeyId).toBe(issuedApiKey.apiKey.apiKeyId);
    expect(rotatedApiKey.plaintextKey).toMatch(/^tk_/);
    expect(auditService.listAuditLogs()[0]?.actionName).toBe("rotate_api_key");
  });

  it("isolates tenant-partner state by tenant id", async () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(
      auditService,
      undefined,
      new WebhookDispatchService(
        vi.fn(async () => ({
          ok: true,
          status: 204,
        })),
      ),
    );

    tenantPartnerService.updateNotificationPreferences(OTHER_TENANT_ID, {
      subscriptions: [
        {
          eventType: "tenant.billing_profile.updated",
          channel: "email",
          enabled: true,
        },
      ],
    });
    const otherPassenger = await tenantPartnerService.upsertPassenger(
      OTHER_TENANT_ID,
      {
        fullName: "Other Tenant Passenger",
      },
    );
    const otherWebhook = await tenantPartnerService.createWebhookEndpoint(
      OTHER_TENANT_ID,
      {
        url: "https://other.example.com/webhooks/drts",
        secret: "other-secret",
        events: ["tenant.sla.threshold_breached"],
      },
    );

    await tenantPartnerService.sendTestWebhook(OTHER_TENANT_ID, {
      webhookId: otherWebhook.webhookId,
    });

    expect(
      tenantPartnerService.getNotificationPreferences(TENANT_ID).subscriptions,
    ).toEqual([
      {
        eventType: "reservation.failed",
        channel: "ops_console",
        enabled: true,
      },
      {
        eventType: "tenant.sla.threshold_breached",
        channel: "webhook",
        enabled: true,
      },
      {
        eventType: "tenant.webhook.delivery_failed",
        channel: "ops_console",
        enabled: true,
      },
    ]);
    expect(tenantPartnerService.listPassengers(TENANT_ID)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tenantId: TENANT_ID }),
      ]),
    );
    expect(tenantPartnerService.listPassengers(OTHER_TENANT_ID)).toEqual([
      expect.objectContaining({
        passengerId: otherPassenger.passengerId,
        tenantId: OTHER_TENANT_ID,
      }),
    ]);
    expect(tenantPartnerService.listWebhookEndpoints(TENANT_ID)).toEqual([]);
    expect(tenantPartnerService.listWebhookDeliveries(TENANT_ID)).toEqual([]);
    expect(tenantPartnerService.listWebhookEndpoints(OTHER_TENANT_ID)).toEqual([
      expect.objectContaining({
        webhookId: otherWebhook.webhookId,
        tenantId: OTHER_TENANT_ID,
      }),
    ]);
    expect(
      tenantPartnerService.listWebhookDeliveries(OTHER_TENANT_ID),
    ).toHaveLength(1);
  });

  it("rejects partner verification lookup across tenant scope", async () => {
    const otherTenantEntry: PartnerChannelEntryRecord = {
      partnerId: "partner-bank-other-001",
      partnerCode: "bank_demo_other",
      partnerType: "bank_partner",
      programId: "program-other-tenant",
      programCode: "OTHER_TENANT",
      tenantId: OTHER_TENANT_ID,
      bankCode: "BANK_OTHER",
      entrySlug: "bank-demo-other-airport",
      displayName: "Other Tenant Airport Transfer",
      businessDispatchSubtype: "credit_card_airport_transfer",
      authMode: "partner_api_key",
      eligibilityMode: "reference_required",
      entryHost: null,
      entryPath: "/partner/bank-demo-other-airport",
      themeAccent: "#1c7ed6",
      brandingMetadata: {
        displayName: "Other Tenant Airport Transfer",
        themeAccent: "#1c7ed6",
        supportEmail: "other@bank-demo.example",
        supportPhone: "0800-000-333",
      },
      eligibilityContract: null,
      status: "active",
      activeFlag: true,
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
      createdAt: "2026-04-28T00:00:00.000Z",
      updatedAt: "2026-04-28T00:00:00.000Z",
      auditMetadata: {
        source: "test",
        requestId: null,
        createdBy: "test",
        updatedBy: "test",
      },
    };
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(
      auditService,
      undefined,
      new WebhookDispatchService(),
      [
        {
          entrySlug: "bank-demo-alpha-airport",
          keyId: "partner-key-alpha-demo",
          apiKeyHash: createHash("sha256")
            .update("pk_demo_alpha_airport_20260428")
            .digest("hex"),
        },
        {
          entrySlug: "bank-demo-beta-airport",
          keyId: "partner-key-beta-demo",
          apiKeyHash: createHash("sha256")
            .update("pk_demo_beta_airport_20260428")
            .digest("hex"),
        },
        {
          entrySlug: "bank-demo-other-airport",
          keyId: "partner-key-other-demo",
          apiKeyHash: createHash("sha256")
            .update("pk_demo_other_airport_20260428")
            .digest("hex"),
        },
      ],
    );
    (
      tenantPartnerService as unknown as {
        partnerEntries: PartnerChannelEntryRecord[];
      }
    ).partnerEntries.push(otherTenantEntry);

    const alphaIdentity = tenantPartnerService.authenticatePartnerBootstrap({
      entrySlug: "bank-demo-alpha-airport",
      apiKey: "pk_demo_alpha_airport_20260428",
    }).identity;
    const otherVerification =
      await tenantPartnerService.verifyPartnerEligibility(
        {
          entrySlug: "bank-demo-other-airport",
          referenceToken: "OTHER0001",
        },
        "other-tenant-verify-request",
      );

    expect(() =>
      tenantPartnerService.getPartnerEligibilityVerification(
        otherVerification.eligibilityVerificationId,
        undefined,
        alphaIdentity,
      ),
    ).toThrowError(ApiRequestError);
  });

  it("rejects partner bootstrap for inactive entries", async () => {
    const inactiveEntry: PartnerChannelEntryRecord = {
      partnerId: "partner-bank-inactive-001",
      partnerCode: "bank_demo_inactive",
      partnerType: "bank_partner",
      programId: "program-inactive",
      programCode: "INACTIVE",
      tenantId: TENANT_ID,
      bankCode: "BANK_INACTIVE",
      entrySlug: "bank-demo-inactive-airport",
      displayName: "Inactive Airport Transfer",
      businessDispatchSubtype: "credit_card_airport_transfer",
      authMode: "partner_api_key",
      eligibilityMode: "none",
      entryHost: null,
      entryPath: "/partner/bank-demo-inactive-airport",
      themeAccent: "#868e96",
      brandingMetadata: null,
      eligibilityContract: null,
      status: "inactive",
      activeFlag: false,
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
      createdAt: "2026-04-28T00:00:00.000Z",
      updatedAt: "2026-04-28T00:00:00.000Z",
      auditMetadata: {
        source: "test",
        requestId: null,
        createdBy: "test",
        updatedBy: "test",
      },
    };
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
      undefined,
      new WebhookDispatchService(),
      [
        {
          entrySlug: "bank-demo-inactive-airport",
          keyId: "partner-key-inactive-demo",
          apiKeyHash: createHash("sha256")
            .update("pk_demo_inactive_airport_20260428")
            .digest("hex"),
        },
      ],
    );
    (
      tenantPartnerService as unknown as {
        partnerEntries: PartnerChannelEntryRecord[];
      }
    ).partnerEntries.push(inactiveEntry);

    expect(() =>
      tenantPartnerService.authenticatePartnerBootstrap({
        entrySlug: "bank-demo-inactive-airport",
        apiKey: "pk_demo_inactive_airport_20260428",
      }),
    ).toThrowError(ApiRequestError);
  });

  it("rejects cross-tenant passenger and address upserts when ids belong to another tenant", async () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const otherPassenger = await tenantPartnerService.upsertPassenger(
      OTHER_TENANT_ID,
      {
        fullName: "Other Tenant Passenger",
      },
    );
    const otherAddress = await tenantPartnerService.upsertAddress(
      OTHER_TENANT_ID,
      {
        ownerPassengerId: otherPassenger.passengerId,
        addressName: "Other Tenant HQ",
        addressText: "台中市西屯區台灣大道 99 號",
      },
    );

    let passengerError: unknown;
    try {
      await tenantPartnerService.upsertPassenger(TENANT_ID, {
        passengerId: otherPassenger.passengerId,
        fullName: "Hijacked Passenger",
      });
    } catch (error) {
      passengerError = error;
    }

    let addressError: unknown;
    try {
      await tenantPartnerService.upsertAddress(TENANT_ID, {
        addressId: otherAddress.addressId,
        addressName: "Hijacked Address",
        addressText: "台北市信義區松仁路 100 號",
      });
    } catch (error) {
      addressError = error;
    }

    expect(
      (
        passengerError as { getResponse?: () => { error?: { code?: string } } }
      ).getResponse?.().error?.code,
    ).toBe("PASSENGER_NOT_FOUND");
    expect(
      (
        addressError as { getResponse?: () => { error?: { code?: string } } }
      ).getResponse?.().error?.code,
    ).toBe("ADDRESS_NOT_FOUND");
    expect(
      tenantPartnerService
        .listPassengers(TENANT_ID)
        .find(
          (passenger) => passenger.passengerId === otherPassenger.passengerId,
        ),
    ).toBeUndefined();
    expect(
      tenantPartnerService
        .listAddresses(TENANT_ID)
        .find((address) => address.addressId === otherAddress.addressId),
    ).toBeUndefined();
    expect(
      tenantPartnerService
        .listPassengers(OTHER_TENANT_ID)
        .find(
          (passenger) => passenger.passengerId === otherPassenger.passengerId,
        )?.fullName,
    ).toBe("Other Tenant Passenger");
    expect(
      tenantPartnerService
        .listAddresses(OTHER_TENANT_ID)
        .find((address) => address.addressId === otherAddress.addressId)
        ?.addressName,
    ).toBe("Other Tenant HQ");
  });

  it("rejects cross-tenant SLA update when identity tenant does not match target tenant", async () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const crossTenantIdentity: IdentityContext = {
      actorType: "tenant_admin",
      actorId: "admin-a",
      realm: "tenant",
      authMode: "jwt_bearer",
      roleFamilies: ["tenant"],
      roles: ["tenant_admin"],
      scopes: ["tenant:sla:write"],
      tenantId: TENANT_ID,
      supportedExecutionModes: ["supervisor_managed_execution"],
    };

    let thrown: unknown;
    try {
      await tenantPartnerService.updateSlaProfile(
        OTHER_TENANT_ID,
        { waitThresholdMin: 15 },
        "admin-a",
        "req-cross-sla",
        crossTenantIdentity,
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeDefined();
    expect(
      (
        thrown as { getResponse?: () => { error?: { code?: string } } }
      ).getResponse?.().error?.code,
    ).toBe("TENANT_SCOPE_MISMATCH");
  });

  it("rejects SLA update when threshold minutes are negative", async () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    const identity: IdentityContext = {
      actorType: "tenant_admin",
      actorId: "admin-a",
      realm: "tenant",
      authMode: "jwt_bearer",
      roleFamilies: ["tenant"],
      roles: ["tenant_admin"],
      scopes: ["tenant:sla:write"],
      tenantId: TENANT_ID,
      supportedExecutionModes: ["supervisor_managed_execution"],
    };

    for (const field of [
      "waitThresholdMin",
      "arrivalThresholdMin",
      "completionThresholdMin",
    ] as const) {
      let thrown: unknown;
      try {
        await tenantPartnerService.updateSlaProfile(
          TENANT_ID,
          { [field]: -1 },
          "admin-a",
          "req-neg-sla",
          identity,
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeDefined();
      expect(
        (
          thrown as { getResponse?: () => { error?: { code?: string } } }
        ).getResponse?.().error?.code,
      ).toBe("INVALID_SLA_THRESHOLD");
    }
  });

  it("publishes a tenant role catalog and rejects unsupported role assignments", () => {
    const auditService = new AuditNotificationService();
    const tenantPartnerService = new TenantPartnerService(auditService);

    expect(
      tenantPartnerService.listTenantRoles().map((role) => role.roleCode),
    ).toEqual([
      "tenant_admin",
      "tenant_ops_admin",
      "tenant_finance_admin",
      "tenant_viewer",
    ]);

    let thrown: unknown;
    try {
      tenantPartnerService.createTenantUser(TENANT_ID, {
        email: "unsupported@example.com",
        displayName: "Unsupported Role User",
        roleCode: "admin",
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeDefined();
    expect(
      (
        thrown as { getResponse?: () => { error?: { code?: string } } }
      ).getResponse?.().error?.code,
    ).toBe("UNSUPPORTED_TENANT_ROLE");
  });

  it("rehydrates persisted tenant settings and writes webhook delivery changes through the repository", async () => {
    const auditService = new AuditNotificationService();
    const persistChanges = vi.fn(async () => undefined);
    const persistedEndpoint: StoredWebhookEndpointRecord = {
      webhookId: "wh_persisted_001",
      tenantId: "tenant-demo-001",
      url: "https://tenant.example.com/webhooks/drts",
      events: ["tenant.sla.threshold_breached"],
      status: "active",
      secretVersion: 1,
      secretPreview: "sha256:deadbeefcafe",
      secretValue: "persisted-secret",
      retryPolicy: {
        maxAttempts: 5,
        initialBackoffSeconds: 30,
        backoffMultiplier: 2,
        maxBackoffSeconds: 900,
        retryableStatusCodes: [408, 429, 500, 502, 503, 504],
      },
      runtimeMetadata: {
        deliveryCount: 0,
        failedDeliveryCount: 0,
        lastAttemptAt: null,
        lastDeliveredAt: null,
        lastValidatedAt: null,
        nextAttemptAt: null,
        lastSignaturePreview: null,
        disabledAt: null,
        disableReason: null,
        retryPolicy: {
          maxAttempts: 5,
          initialBackoffSeconds: 30,
          backoffMultiplier: 2,
          maxBackoffSeconds: 900,
          retryableStatusCodes: [408, 429, 500, 502, 503, 504],
        },
        secretRotation: {
          currentVersion: 1,
          rotatedAt: "2026-04-10T00:00:00Z",
          rotationCount: 1,
          history: [
            {
              secretVersion: 1,
              rotatedAt: "2026-04-10T00:00:00Z",
              rotationReason: "initial_secret",
              secretPreview: "sha256:deadbeefcafe",
            },
          ],
        },
      },
      secretHistory: [
        {
          secretVersion: 1,
          rotatedAt: "2026-04-10T00:00:00Z",
          rotationReason: "initial_secret",
          secretPreview: "sha256:deadbeefcafe",
        },
      ],
      createdAt: "2026-04-10T00:00:00Z",
      updatedAt: "2026-04-10T00:00:00Z",
    };
    const persistedApiKey: StoredTenantApiKeyRecord = {
      apiKeyId: "tenant-api-key-persisted-001",
      tenantId: "tenant-demo-001",
      keyName: "Persisted Tenant Key",
      keyPrefix: "persisted_ke",
      maskedSuffix: "****9876",
      scopes: ["tenant:read"],
      lastUsedAt: null,
      expiresAt: "2027-04-10T00:00:00Z",
      revokedAt: null,
      createdAt: "2026-04-10T00:00:00Z",
      keyHash: "sha256:persisted-key",
    };
    const repository = {
      isEnabled: () => true,
      persistConfigurationChanges: persistChanges,
      loadState: vi.fn(async () => ({
        notificationPreferences: [
          {
            tenantId: "tenant-demo-001",
            subscriptions: [
              {
                eventType: "tenant.sla.threshold_breached",
                channel: "webhook",
                enabled: true,
              },
            ],
            updatedAt: "2026-04-10T00:00:00Z",
          },
        ],
        webhookEndpoints: [persistedEndpoint],
        webhookDeliveries: [],
        slaProfiles: [
          {
            tenantId: "tenant-demo-001",
            waitThresholdMin: 12,
            arrivalThresholdMin: 18,
            completionThresholdMin: 95,
            updatedAt: "2026-04-10T00:00:00Z",
          },
        ],
        passengers: [
          {
            passengerId: "passenger-persisted-001",
            tenantId: "tenant-demo-001",
            fullName: "Persisted Passenger",
            employeeNo: "E3001",
            departmentName: "Admin",
            mobile: "0911-300-001",
            email: "persisted.passenger@example.com",
            activeFlag: true,
            metadata: {},
            createdAt: "2026-04-10T00:00:00Z",
            updatedAt: "2026-04-10T00:00:00Z",
          },
        ],
        addresses: [
          {
            addressId: "address-persisted-001",
            tenantId: "tenant-demo-001",
            ownerPassengerId: "passenger-persisted-001",
            addressName: "Persisted HQ",
            addressText: "台北市中山區 1 號",
            lat: null,
            lng: null,
            tags: ["office"],
            activeFlag: true,
            createdAt: "2026-04-10T00:00:00Z",
            updatedAt: "2026-04-10T00:00:00Z",
          },
        ],
        userRoles: [
          {
            userId: "tenant-user-persisted-001",
            tenantId: "tenant-demo-001",
            email: "persisted.admin@example.com",
            displayName: "Persisted Admin",
            roleCode: "tenant_admin",
            status: "active",
            invitedAt: "2026-04-10T00:00:00Z",
            updatedAt: "2026-04-10T00:00:00Z",
          },
          {
            userId: "tenant-user-persisted-002",
            tenantId: "tenant-demo-001",
            email: "persisted.admin2@example.com",
            displayName: "Persisted Admin 2",
            roleCode: "tenant_admin",
            status: "active",
            invitedAt: "2026-04-10T00:00:00Z",
            updatedAt: "2026-04-10T00:00:00Z",
          },
        ],
        apiKeys: [persistedApiKey],
      })),
      readTenantMasterDirectory: vi.fn(async (tenantId: string) => {
        const state = clonePartnerState(await repository.loadState());
        return {
          passengers: state.passengers.filter(
            (record) => record.tenantId === tenantId,
          ),
          addresses: state.addresses.filter(
            (record) => record.tenantId === tenantId,
          ),
          costCenters: (state.costCenters ?? []).filter(
            (record) => record.tenantId === tenantId,
          ),
        };
      }),
      persistChanges,
      reportPersistenceFailure: vi.fn(),
    } as unknown as TenantPartnerRepository;

    const tenantPartnerService = new TenantPartnerService(
      auditService,
      repository,
      new WebhookDispatchService(
        vi.fn(async () => ({
          ok: true,
          status: 204,
        })),
      ),
    );

    await tenantPartnerService.onModuleInit();

    expect(tenantPartnerService.getSlaProfile(TENANT_ID).waitThresholdMin).toBe(
      12,
    );
    expect(tenantPartnerService.listPassengers(TENANT_ID)[0]?.passengerId).toBe(
      "passenger-persisted-001",
    );
    expect(tenantPartnerService.listApiKeys(TENANT_ID)[0]?.apiKeyId).toBe(
      "tenant-api-key-persisted-001",
    );
    expect(
      tenantPartnerService.listWebhookEndpoints(TENANT_ID)[0]?.webhookId,
    ).toBe("wh_persisted_001");

    await tenantPartnerService.updateSlaProfile(TENANT_ID, {
      waitThresholdMin: 20,
    });
    await tenantPartnerService.upsertPassenger(TENANT_ID, {
      passengerId: "passenger-persisted-001",
      fullName: "Persisted Passenger Updated",
    });
    tenantPartnerService.updateTenantUserRole(
      TENANT_ID,
      "tenant-user-persisted-001",
      {
        roleCode: "tenant_finance_admin",
        status: "active",
      },
    );
    // Tenant API key max lifetime is 90 days; supply an explicit short
    // expiry so the rotation doesn't inherit the persisted key's longer expiry.
    const rotatedExpiry = new Date(
      Date.now() + 30 * 24 * 60 * 60 * 1000,
    ).toISOString();
    tenantPartnerService.rotateApiKey(
      TENANT_ID,
      "tenant-api-key-persisted-001",
      {
        keyName: "Persisted Tenant Key v2",
        scopes: ["tenant:read", "tenant:write"],
        expiresAt: rotatedExpiry,
      },
    );
    await tenantPartnerService.sendTestWebhook(TENANT_ID, {
      webhookId: "wh_persisted_001",
    });

    await Promise.resolve();

    expect(persistChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        slaProfiles: [
          expect.objectContaining({
            waitThresholdMin: 20,
          }),
        ],
      }),
    );
    expect(persistChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        webhookDeliveries: [
          expect.objectContaining({
            webhookId: "wh_persisted_001",
            eventType: "tenant.webhook.test",
          }),
        ],
      }),
    );
    expect(persistChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        passengers: [
          expect.objectContaining({
            passengerId: "passenger-persisted-001",
            fullName: "Persisted Passenger Updated",
          }),
        ],
      }),
    );
    expect(persistChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        userRoles: [
          expect.objectContaining({
            userId: "tenant-user-persisted-001",
            roleCode: "tenant_finance_admin",
          }),
        ],
      }),
    );
    expect(persistChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKeys: expect.arrayContaining([
          // Dual rotation keeps the outgoing key signing through the overlap
          // window instead of revoking it inline; auto-revoke closes it later.
          expect.objectContaining({
            apiKeyId: "tenant-api-key-persisted-001",
            status: "overlap_active",
            revokedAt: null,
            overlapEndsAt: expect.any(String),
          }),
          expect.objectContaining({
            keyName: "Persisted Tenant Key v2",
          }),
        ]),
      }),
    );
  });
});

describe("tenant partner referral revenue-share rates (CRC-BE-006)", () => {
  it("lists seeded referral rates and filters by entrySlug", async () => {
    const service = new TenantPartnerService(new AuditNotificationService());
    const all = await service.listReferralRevenueShareRules();
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(
      await service.listReferralRevenueShareRules("yuhe-residence"),
    ).toEqual([
      expect.objectContaining({
        partnerId: "partner_ead6bf3d-e858-47cc-bfe1-5a3742524118",
        partnerEntrySlug: "yuhe-residence",
        rateType: "percent",
        value: 15,
        currency: "TWD",
        effectiveFrom: "2026-06-01T00:00:00.000Z",
        effectiveUntil: null,
        settlementDirection: "drts_pays_partner",
        channelKey: "partner_referral",
      }),
    ]);
    const filtered = await service.listReferralRevenueShareRules(
      "referral-demo-community",
    );
    expect(
      filtered.every((r) => r.partnerEntrySlug === "referral-demo-community"),
    ).toBe(true);
  });

  it("does not expose seeded referral rates in production", async () => {
    const originalAppEnv = process.env.APP_ENV;

    process.env.APP_ENV = "production";
    try {
      const service = new TenantPartnerService(new AuditNotificationService());

      expect(await service.listReferralRevenueShareRules()).toEqual([]);
      expect(
        await service.listReferralRevenueShareRules("referral-demo-community"),
      ).toEqual([]);
    } finally {
      if (originalAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = originalAppEnv;
      }
    }
  });

  it("upserts a referral rate and writes an audit log", async () => {
    const audit = new AuditNotificationService();
    const service = new TenantPartnerService(audit);
    const rule = await service.upsertReferralRevenueShareRule({
      partnerEntrySlug: "referral-demo-community",
      rateType: "per_trip",
      value: 5000,
      currency: "NTD",
    });
    expect(rule.rateType).toBe("per_trip");
    expect(rule.value).toBe(5000);
    expect(rule.channelKey).toBe("partner_referral");
    expect(rule.settlementDirection).toBe("drts_pays_partner");
    const audits = audit
      .listAuditLogs()
      .filter((a) => a.resourceType === "referral_revenue_share_rule");
    expect(audits.length).toBeGreaterThanOrEqual(1);
  });

  it("rejects an invalid rateType or negative value", async () => {
    const service = new TenantPartnerService(new AuditNotificationService());
    await expect(
      service.upsertReferralRevenueShareRule({
        partnerEntrySlug: "x",
        rateType: "bogus" as any,
        value: 1,
      }),
    ).rejects.toThrow();
    await expect(
      service.upsertReferralRevenueShareRule({
        partnerEntrySlug: "x",
        rateType: "percent",
        value: -5,
      }),
    ).rejects.toThrow();
  });
});
