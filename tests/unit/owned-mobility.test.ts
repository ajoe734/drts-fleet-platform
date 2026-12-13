import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { domainFixture } from "./referral-embed-verified-session-canonical-journey-20261015/domain-fixture";

import { ApiRequestError } from "../../apps/api/src/common/api-envelope";
import { AuditNotificationService } from "../../apps/api/src/modules/audit-notification/audit-notification.service";
import type { BootstrapRequestIdentity } from "../../apps/api/src/common/auth";
import type {
  DispatchAssignmentRecord,
  DispatchJobRecord,
  DriverTaskRecord,
  MultiTaxiOperatingAuthorizationRecord,
  OwnedOrderRecord,
} from "@drts/contracts";
import { OpsDispatchEventsService } from "../../apps/api/src/common/ops-dispatch-events.service";
import { CallcenterService } from "../../apps/api/src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../apps/api/src/modules/driver-profile/driver-profile.service";
import { OwnedMobilityController } from "../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import { OwnedMobilityRepository } from "../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityTaskEventsService } from "../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { ServiceProductService } from "../../apps/api/src/modules/service-product/service-product.service";
import { VehicleEligibilityService } from "../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { buildDriverTripNavigationModel } from "../../apps/driver-app/lib/driver-navigation";
import { RegulatoryRegistryService } from "../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import {
  type PersistTenantPartnerChanges,
  type TenantPartnerState,
  type TenantPartnerRepository,
} from "../../apps/api/src/modules/tenant-partner/tenant-partner.repository";
import { TenantPartnerService } from "../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import { WebhookDispatchService } from "../../apps/api/src/modules/tenant-partner/webhook-dispatch.service";
import {
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
} from "./enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";

function defaultReservationWindowStart(offsetHours = 2): string {
  return new Date(Date.now() + offsetHours * 3600_000).toISOString();
}

function defaultReservationWindowEnd(offsetHours = 3): string {
  return new Date(Date.now() + offsetHours * 3600_000).toISOString();
}

function createService(
  repository?: OwnedMobilityRepository,
  tenantPartnerService?: TenantPartnerService,
  partnerNotificationNavigationRepository?: any,
) {
  const auditService = new AuditNotificationService();
  const callcenterService = new CallcenterService(auditService);
  const regulatoryRegistryService = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    auditService,
    new DriverProfileService(auditService),
  );
  const ownedMobilityService = new OwnedMobilityService(
    regulatoryRegistryService,
    auditService,
    callcenterService,
    new OwnedMobilityTaskEventsService(new EventEmitter() as never),
    new OpsDispatchEventsService(new EventEmitter() as never),
    repository,
    tenantPartnerService,
    undefined, // vehicleEligibilityService
    undefined, // serviceProductService
    undefined, // eventEmitter
    undefined, // runtimeEligibilityEvaluator
    undefined, // sandboxFallbackCostPolicyResolver
    undefined, // sandboxDispatchGateService
    undefined, // serviceAreaService
    undefined, // fareAnomalyService
    undefined, // idempotencyService
    undefined, // voiceBookingRepository
    undefined, // autonomousDispatchExecutor
    undefined, // platformPresenceService
    undefined, // partnerUserIdentityLinkRepository
    undefined, // receiptFleetRepository
    undefined, // receiptRegistryRepository
    undefined, // receiptPaymentMethods
    undefined, // tenantMaskedCallPort
    createEnterpriseGeoServiceStub(),
    createEnterpriseFareRepositoryStub(),
  );
  if (partnerNotificationNavigationRepository) {
    (ownedMobilityService as any).partnerNotificationNavigationRepository =
      partnerNotificationNavigationRepository;
  }

  ownedMobilityService.registerCallRecordingListeners();
  return {
    auditService,
    callcenterService,
    regulatoryRegistryService,
    ownedMobilityService,
  };
}

const TENANT_ACME = "tenant-acme-001";
const TENANT_NEWCO = "tenant-newco-001";
const PARTNER_TENANT = "tenant-demo-001";
const SAMPLE_PROOF_PHOTO = "cHJvb2YtcGhvdG8tMDAx";

function clonePartnerState(state: TenantPartnerState): TenantPartnerState {
  return JSON.parse(JSON.stringify(state)) as TenantPartnerState;
}

function createMemoryTenantPartnerRepository(): TenantPartnerRepository {
  const state: TenantPartnerState = {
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

  const mergeUniqueByKey = <T extends object>(
    items: readonly T[],
    key: keyof T,
    existing: T[],
  ) => {
    const merged = new Map<string, T>();
    for (const item of existing) {
      merged.set(String(item[key]), JSON.parse(JSON.stringify(item)) as T);
    }
    for (const item of items) {
      merged.set(String(item[key]), JSON.parse(JSON.stringify(item)) as T);
    }
    return Array.from(merged.values());
  };

  return {
    isEnabled: () => true,
    loadState: vi.fn(async () => clonePartnerState(state)),
    withTransaction: vi.fn(async <T>(work: (executor: unknown) => Promise<T>) =>
      work({}),
    ),
    loadQuotaPoliciesForUpdate: vi.fn(async () => []),
    loadQuotaMonthlySnapshotsForUpdate: vi.fn(async () => []),
    ensureQuotaMonthlySnapshots: vi.fn(async () => {}),
    persistQuotaReservation: vi.fn(async () => {}),
    persistApprovalWorkflow: vi.fn(async () => {}),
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
          changes.partnerEntries,
          "entrySlug",
          state.partnerEntries,
        );
      }
      if (changes.partnerEligibilityVerifications) {
        state.partnerEligibilityVerifications = mergeUniqueByKey(
          changes.partnerEligibilityVerifications,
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
  } as unknown as TenantPartnerRepository;
}

function getErrorCode(error: unknown) {
  const response = (
    error as {
      getResponse?: () => {
        error?: {
          code?: string;
        };
      };
    }
  ).getResponse?.();

  return response?.error?.code ?? null;
}

async function completeOrderForRating(
  service: OwnedMobilityService,
  orderId: string,
) {
  const dispatchJob = await service.dispatchOrder(orderId, { mode: "auto" });
  const assignment = await service.assignDispatch({
    dispatchJobId: (dispatchJob as { dispatchJobId: string }).dispatchJobId,
    vehicleId: "vehicle-referral-001",
    driverId: "driver-referral-001",
  });
  await service.acceptDriverTask(assignment.taskId, {
    acceptedAt: new Date().toISOString(),
  });
  await service.departDriverTask(assignment.taskId, {
    departedAt: new Date().toISOString(),
  });
  await service.arrivedPickup(assignment.taskId, {
    arrivedAt: new Date().toISOString(),
  });
  await service.startDriverTask(assignment.taskId, {
    startedAt: new Date().toISOString(),
  });
  await service.completeDriverTask(assignment.taskId, {
    completedAt: new Date().toISOString(),
    actualDistanceKm: 8.4,
    actualDurationSec: 900,
    proof: { photos: ["cmVmZXJyYWwtcHJvb2Y="] },
  });
}

async function flushWebhookDispatch() {
  // Drain the async dispatch chain without assuming a fixed microtask count.
  // Zero elapsed time keeps this from firing any backoff retry.
  await vi.advanceTimersByTimeAsync(0);
}

describe("owned mobility service", () => {
  it("runs the standard taxi dispatch and driver-task loop to completion", async () => {
    const { auditService, ownedMobilityService } = createService();
    const order = ownedMobilityService.createPassengerOrder({
      pickup: {
        address: "台中市梧棲區中二路一段9號",
      },
      dropoff: {
        address: "台中市大安區興安路378號",
      },
      passenger: {
        name: "李先生",
        phone: "0911222333",
      },
    });

    const dispatchJob = ownedMobilityService.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    const candidate = (
      await ownedMobilityService.listDispatchCandidates(
        dispatchJob.dispatchJobId,
      )
    )[0];

    expect(dispatchJob.status).toBe("matching");
    expect(candidate).toBeDefined();

    const assignment = await ownedMobilityService.assignDispatch({
      dispatchJobId: dispatchJob.dispatchJobId,
      vehicleId: candidate!.vehicleId,
      driverId: candidate!.driverId,
    });

    ownedMobilityService.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-10T09:02:00Z",
    });
    ownedMobilityService.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-10T09:03:00Z",
      currentLocation: {
        lat: 24.266,
        lng: 120.522,
      },
    });
    ownedMobilityService.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-10T09:08:00Z",
    });
    await ownedMobilityService.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-10T09:10:00Z",
    });
    const completedTask = await ownedMobilityService.completeDriverTask(
      assignment.taskId,
      {
        completedAt: "2026-04-10T09:45:00Z",
        actualDistanceKm: 22.4,
        actualDurationSec: 2100,
        fare: {
          currency: "NTD",
          amountMinor: 150000,
        },
        proof: {
          photos: [],
        },
      },
    );

    expect(completedTask.status).toBe("completed");
    expect(ownedMobilityService.getOrder(order.orderId).status).toBe(
      "completed",
    );
    expect(
      auditService
        .listNotifications()
        .some((notification) => notification.channel === "driver_task"),
    ).toBe(true);
  });

  it("creates a phone order without recording_id and binds it later", async () => {
    const { callcenterService, ownedMobilityService } = createService();
    const order = await ownedMobilityService.createCallCenterOrder({
      callId: "CALL-20260410-000120",
      agentId: "AGENT-0088",
      pickup: {
        address: "台中市梧棲區中二路一段9號",
      },
      dropoff: {
        address: "台中市大安區興安路378號",
      },
      passenger: {
        name: "李先生",
        phone: "0911222333",
      },
    });

    expect(order.orderSource).toBe("phone");
    expect(order.callId).toBe("CALL-20260410-000120");
    expect(order.recordingId).toBeNull();
    expect(order.status).toBe("recording_pending");
    expect(order.complianceFlags).toContain("recording_pending");

    const session = callcenterService.getCallSession("CALL-20260410-000120");
    expect(session.linkedOrderId).toBe(order.orderId);
    expect(session.recordingId).toBeNull();
    expect(session.flags).toContain("recording_pending");

    const attachedSession = callcenterService.attachRecordingCallback(
      "CALL-20260410-000120",
      {
        recordingId: "REC-20260410-000120",
        providerRecordingRef: "cti-ref-001",
        recordingUrl: "https://recordings.example.com/REC-20260410-000120",
        agentId: "AGENT-0088",
      },
    );

    expect(attachedSession.recordingId).toBe("REC-20260410-000120");
    expect(attachedSession.flags).toContain("recording_bound");
    expect(attachedSession.flags).not.toContain("recording_pending");
    expect(ownedMobilityService.getOrder(order.orderId).recordingId).toBe(
      "REC-20260410-000120",
    );
    expect(ownedMobilityService.getOrder(order.orderId).status).toBe(
      "ready_for_dispatch",
    );
    expect(
      ownedMobilityService.getOrder(order.orderId).complianceFlags,
    ).toEqual(["recording_bound"]);
  });

  it.each(["recording_pending", "on_trip"] as const)(
    "UV-EXEC-010 unversioned callbacks preserve voice evidence in %s, including DB loss",
    async (status) => {
      const { ownedMobilityService } = createService();
      const created = await ownedMobilityService.createCallCenterOrder({
        callId: "voice-call",
        agentId: "agent",
        pickup: { address: "台中市梧棲區中二路一段9號" },
        dropoff: { address: "台中市大安區興安路378號" },
        passenger: { name: "李先生", phone: "0911222333" },
      });
      const pinned = {
        ...created,
        status,
        voiceIntentId: "voice-intent",
        recordingId: "verified-recording",
        complianceFlags: ["recording_bound"],
      };
      // Seed the persisted voice aggregate without using a legacy creation DTO.
      Object.assign(ownedMobilityService, { orders: [pinned] });
      const original = ownedMobilityService.getOrder(created.orderId);
      const common = {
        callId: "voice-call",
        linkedOrderId: created.orderId,
        providerRecordingRef: null,
        recordingUrl: null,
        startedAt: null,
        endedAt: null,
        agentId: null,
      };
      ownedMobilityService.handleCallRecordingAttached({
        ...common,
        recordingId: "unverified-old",
      });
      for (const recordingState of ["pending", "missing", "ready"] as const) {
        await ownedMobilityService.handleCallRecordingStateChanged({
          ...common,
          recordingState,
          recordingId: null,
        });
      }
      expect(ownedMobilityService.getOrder(created.orderId)).toEqual(original);
    },
  );

  it("prevents trip start before arrived_pickup", async () => {
    const { ownedMobilityService } = createService();
    const order = ownedMobilityService.createPassengerOrder({
      pickup: {
        address: "台中市梧棲區中二路一段9號",
      },
      dropoff: {
        address: "台中市大安區興安路378號",
      },
      passenger: {
        name: "李先生",
        phone: "0911222333",
      },
    });
    const dispatchJob = ownedMobilityService.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    const candidate = (
      await ownedMobilityService.listDispatchCandidates(
        dispatchJob.dispatchJobId,
      )
    )[0]!;
    const assignment = await ownedMobilityService.assignDispatch({
      dispatchJobId: dispatchJob.dispatchJobId,
      vehicleId: candidate.vehicleId,
      driverId: candidate.driverId,
    });
    ownedMobilityService.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-10T09:02:00Z",
    });
    ownedMobilityService.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-10T09:03:00Z",
    });

    try {
      await ownedMobilityService.startDriverTask(assignment.taskId, {
        startedAt: "2026-04-10T09:10:00Z",
      });
      expect.unreachable("startDriverTask should fail before arrived_pickup");
    } catch (error) {
      expect(getErrorCode(error)).toBe("PICKUP_NOT_ARRIVED");
    }
  });

  it("enforces airport flight number and business proof rules", async () => {
    const { ownedMobilityService } = createService();

    try {
      ownedMobilityService.createTenantBooking(
        {
          businessDispatchSubtype: "credit_card_airport_transfer",
          direction: "pickup",
          pickup: {
            address: "桃園機場第二航廈",
          },
          dropoff: {
            address: "台中市梧棲區中二路一段9號",
          },
          reservationWindowStart: defaultReservationWindowStart(),
          reservationWindowEnd: defaultReservationWindowEnd(),
          passenger: {
            name: "陳小姐",
            phone: "0900123456",
          },
        },
        TENANT_ACME,
      );
      expect.unreachable("airport pickup should require flight_no");
    } catch (error) {
      expect(getErrorCode(error)).toBe("FLIGHT_NO_REQUIRED");
    }

    // Tenant booking channels no longer accept quotedFare directly — pricing
    // is now resolved through the platform pricing rule pipeline.
    const booking = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "台北市信義區松仁路100號",
        },
        dropoff: {
          address: "桃園機場第二航廈",
        },
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        passenger: {
          name: "王小明",
          phone: "0912000111",
        },
        signoffRequired: true,
        minPhotoCount: 1,
      },
      TENANT_ACME,
    );
    const dispatchJob = ownedMobilityService.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const candidate = (
      await ownedMobilityService.listDispatchCandidates(
        dispatchJob.dispatchJobId,
      )
    )[0]!;
    const assignment = await ownedMobilityService.assignDispatch({
      dispatchJobId: dispatchJob.dispatchJobId,
      vehicleId: candidate.vehicleId,
      driverId: candidate.driverId,
    });

    ownedMobilityService.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-10T09:02:00Z",
    });
    ownedMobilityService.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-10T09:03:00Z",
    });
    ownedMobilityService.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-10T09:08:00Z",
    });
    await ownedMobilityService.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-10T09:10:00Z",
    });

    try {
      await ownedMobilityService.completeDriverTask(assignment.taskId, {
        completedAt: "2026-04-10T09:45:00Z",
        actualDistanceKm: 22.4,
        actualDurationSec: 2100,
        fare: {
          currency: "NTD",
          amountMinor: 140000,
        },
        proof: {
          photos: [SAMPLE_PROOF_PHOTO],
          signatureId: "FILE-2001",
        },
      });
      expect.unreachable(
        "fixed-price business booking should reject fare change",
      );
    } catch (error) {
      expect(getErrorCode(error)).toBe("FIXED_PRICE_IMMUTABLE");
    }

    try {
      // The immutability check only compares amountMinor, not currency; use
      // the booking's own tariff-computed quotedFare so this proves "the
      // contracted fare passes, proof still blocks completion" regardless of
      // what the published tariff/route stub happens to price this trip at.
      const quotedAmountMinor = ownedMobilityService.getOrder(booking.orderId)
        .quotedFare!.amountMinor;
      await ownedMobilityService.completeDriverTask(assignment.taskId, {
        completedAt: "2026-04-10T09:45:00Z",
        actualDistanceKm: 22.4,
        actualDurationSec: 2100,
        fare: {
          currency: "NTD",
          amountMinor: quotedAmountMinor,
        },
        proof: {
          photos: [SAMPLE_PROOF_PHOTO],
        },
      });
      expect.unreachable("enterprise booking should require signoff proof");
    } catch (error) {
      expect(getErrorCode(error)).toBe("PROOF_REQUIRED");
    }
  });

  it("persists partner provenance on eligible airport-transfer bookings", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const verification = await tenantPartnerService.verifyPartnerEligibility({
      entrySlug: "bank-demo-alpha-airport",
      cardLast4: "2468",
    });
    const { auditService, ownedMobilityService } = createService(
      undefined,
      tenantPartnerService,
    );
    const handoffIdentity = {
      authMode: "jwt_bearer",
      actorType: "referral_passenger",
      actorId: "passenger-partner-001",
      realm: "partner",
      tenantId: PARTNER_TENANT,
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
      roleFamilies: ["partner"],
      roles: ["referral_passenger"],
      scopes: [
        "partner:handoff",
        "partner:eligibility:read",
        "partner:eligibility:write",
        "partner:book",
      ],
      requestId: "req-partner-booking-001",
    } satisfies BootstrapRequestIdentity;

    const created = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        partnerEntrySlug: "bank-demo-alpha-airport",
        eligibilityVerificationId: verification.eligibilityVerificationId,
        direction: "pickup",
        pickup: {
          address: "桃園機場第二航廈",
        },
        dropoff: {
          address: "台北市信義區松高路11號",
        },
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        passenger: {
          name: "陳小姐",
          phone: "0900123456",
        },
        flightNo: "CI-001",
      },
      PARTNER_TENANT,
      handoffIdentity,
    );

    const booking = await ownedMobilityService.getTenantBooking(
      PARTNER_TENANT,
      created.bookingId,
      handoffIdentity,
    );
    const order = ownedMobilityService.getOrder(
      created.orderId,
      handoffIdentity,
    );

    expect(order).toMatchObject({
      tenantId: PARTNER_TENANT,
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
      eligibilityVerificationId: verification.eligibilityVerificationId,
      issuerAuthorizationRef: "issuer-auth-bank_demo_alpha-2468",
      benefitReference: "benefit-bank_demo_alpha-2468",
    });
    expect(booking).toMatchObject({
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
      eligibilityVerificationId: verification.eligibilityVerificationId,
      issuerAuthorizationRef: "issuer-auth-bank_demo_alpha-2468",
      benefitReference: "benefit-bank_demo_alpha-2468",
    });
    expect(auditService.listAuditLogs()[0]).toMatchObject({
      actionName: "create_tenant_booking",
      newValuesSummary: {
        partnerId: "partner-bank-demo-001",
        partnerProgramId: "program-airport-alpha",
        partnerEntrySlug: "bank-demo-alpha-airport",
        eligibilityVerificationId: verification.eligibilityVerificationId,
        issuerAuthorizationRef: "issuer-auth-bank_demo_alpha-2468",
        benefitReference: "benefit-bank_demo_alpha-2468",
      },
    });

    const otherEntry = tenantPartnerService.getPartnerEntry(
      "bank-demo-beta-airport",
    );
    const wrongEntryIdentity = {
      ...handoffIdentity,
      partnerId: otherEntry.partnerId,
      partnerProgramId: otherEntry.programId,
      partnerEntrySlug: otherEntry.entrySlug,
    };

    try {
      ownedMobilityService.getOrder(created.orderId, wrongEntryIdentity);
      expect.unreachable("another partner entry must not read the order");
    } catch (error) {
      expect(getErrorCode(error)).toBe("PARTNER_SCOPE_MISMATCH");
    }
  });

  it("reuses persisted eligibility verification after tenant-partner reload", async () => {
    const repository = createMemoryTenantPartnerRepository();
    const firstTenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
      repository,
    );
    await firstTenantPartnerService.onModuleInit();

    const verification =
      await firstTenantPartnerService.verifyPartnerEligibility(
        {
          entrySlug: "bank-demo-alpha-airport",
          cardLast4: "2468",
        },
        "owned-mobility-reuse-request",
      );
    await Promise.resolve();

    const reloadedTenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
      repository,
    );
    await reloadedTenantPartnerService.onModuleInit();

    const { ownedMobilityService } = createService(
      undefined,
      reloadedTenantPartnerService,
    );

    const created = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        partnerEntrySlug: "bank-demo-alpha-airport",
        eligibilityVerificationId: verification.eligibilityVerificationId,
        direction: "pickup",
        pickup: {
          address: "桃園機場第二航廈",
        },
        dropoff: {
          address: "台北市信義區松高路11號",
        },
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        passenger: {
          name: "陳小姐",
          phone: "0900123456",
        },
        flightNo: "CI-001",
      },
      PARTNER_TENANT,
    );

    expect(ownedMobilityService.getOrder(created.orderId)).toMatchObject({
      partnerEntrySlug: "bank-demo-alpha-airport",
      eligibilityVerificationId: verification.eligibilityVerificationId,
      issuerAuthorizationRef: "issuer-auth-bank_demo_alpha-2468",
    });
  });

  it("requires eligibility verification for partner airport-transfer entries", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const { ownedMobilityService } = createService(
      undefined,
      tenantPartnerService,
    );

    try {
      ownedMobilityService.createTenantBooking(
        {
          businessDispatchSubtype: "credit_card_airport_transfer",
          partnerEntrySlug: "bank-demo-alpha-airport",
          direction: "pickup",
          pickup: {
            address: "桃園機場第二航廈",
          },
          dropoff: {
            address: "台北市信義區松高路11號",
          },
          reservationWindowStart: defaultReservationWindowStart(),
          reservationWindowEnd: defaultReservationWindowEnd(),
          passenger: {
            name: "陳小姐",
            phone: "0900123456",
          },
          flightNo: "CI-001",
        },
        PARTNER_TENANT,
      );
      expect.unreachable(
        "partner airport-transfer booking should require eligibility verification",
      );
    } catch (error) {
      expect(getErrorCode(error)).toBe("ELIGIBILITY_VERIFICATION_REQUIRED");
    }
  });

  it("rejects completion proof payloads that exceed photo count or size limits", async () => {
    const { ownedMobilityService } = createService();
    const booking = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "台北市信義區松仁路100號",
        },
        dropoff: {
          address: "桃園機場第二航廈",
        },
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        passenger: {
          name: "王小明",
          phone: "0912000111",
        },
        signoffRequired: false,
        minPhotoCount: 1,
      },
      TENANT_ACME,
    );
    const dispatchJob = ownedMobilityService.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const candidate = (
      await ownedMobilityService.listDispatchCandidates(
        dispatchJob.dispatchJobId,
      )
    )[0]!;
    const assignment = await ownedMobilityService.assignDispatch({
      dispatchJobId: dispatchJob.dispatchJobId,
      vehicleId: candidate.vehicleId,
      driverId: candidate.driverId,
    });

    ownedMobilityService.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-10T09:02:00Z",
    });
    ownedMobilityService.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-10T09:03:00Z",
    });
    ownedMobilityService.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-10T09:08:00Z",
    });
    await ownedMobilityService.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-10T09:10:00Z",
    });

    try {
      await ownedMobilityService.completeDriverTask(assignment.taskId, {
        completedAt: "2026-04-10T09:45:00Z",
        actualDistanceKm: 22.4,
        actualDurationSec: 2100,
        proof: {
          photos: Array.from({ length: 6 }, () => SAMPLE_PROOF_PHOTO),
        },
      });
      expect.unreachable(
        "completion should reject more than five proof photos",
      );
    } catch (error) {
      expect(getErrorCode(error)).toBe("PHOTO_LIMIT_EXCEEDED");
    }

    try {
      await ownedMobilityService.completeDriverTask(assignment.taskId, {
        completedAt: "2026-04-10T09:45:00Z",
        actualDistanceKm: 22.4,
        actualDurationSec: 2100,
        proof: {
          photos: [Buffer.alloc(600 * 1024 + 1, 1).toString("base64")],
        },
      });
      expect.unreachable(
        "completion should reject base64 proof photos above the size limit",
      );
    } catch (error) {
      expect(getErrorCode(error)).toBe("PROOF_PHOTO_TOO_LARGE");
    }
  });

  it("lists, updates, and cancels tenant bookings within the SLA windows", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-14T08:00:00Z"));

    const { ownedMobilityService } = createService();
    const created = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "台北市信義區松仁路100號",
        },
        dropoff: {
          address: "桃園機場第二航廈",
        },
        reservationWindowStart: "2026-04-14T10:00:00Z",
        reservationWindowEnd: "2026-04-14T10:20:00Z",
        passenger: {
          name: "王小明",
          phone: "0912000111",
        },
        costCenter: "OPS-01",
        notes: "原始預約",
      },
      TENANT_ACME,
    );

    const listed = ownedMobilityService.listTenantBookings(TENANT_ACME);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]?.bookingId).toBe(created.bookingId);
    expect(listed.items[0]?.tenantId).toBe(TENANT_ACME);
    expect(listed.items[0]?.modifiableUntil).toBe("2026-04-14T09:30:00.000Z");
    expect(ownedMobilityService.getOrder(created.orderId).tenantId).toBe(
      TENANT_ACME,
    );

    const updated = await ownedMobilityService.updateTenantBooking(
      TENANT_ACME,
      created.bookingId,
      {
        reservationWindowStart: "2026-04-14T11:00:00Z",
        reservationWindowEnd: "2026-04-14T11:15:00Z",
        costCenter: "OPS-02",
        notes: "改到十一點出發",
      },
    );
    expect(updated.reservationWindowStart).toBe("2026-04-14T11:00:00Z");
    expect(updated.modifiableUntil).toBe("2026-04-14T10:30:00.000Z");
    expect(updated.costCenter).toBe("OPS-02");
    expect(updated.notes).toBe("改到十一點出發");

    const cancelled = await ownedMobilityService.cancelTenantBooking(
      TENANT_ACME,
      created.bookingId,
      {
        reason: "passenger_rescheduled",
      },
    );
    expect(cancelled.status).toBe("cancelled");
    expect(ownedMobilityService.getOrder(created.orderId).status).toBe(
      "cancelled",
    );

    vi.useRealTimers();
  });

  it("enforces tenant isolation for booking list, detail, update, and cancel", async () => {
    const { ownedMobilityService } = createService();
    const acmeBooking = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "台北市信義區松仁路100號",
        },
        dropoff: {
          address: "桃園機場第二航廈",
        },
        reservationWindowStart: defaultReservationWindowStart(2),
        reservationWindowEnd: defaultReservationWindowEnd(3),
        passenger: {
          name: "ACME Admin",
          phone: "0912000001",
        },
      },
      TENANT_ACME,
    );
    const newcoBooking = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "新竹高鐵站",
        },
        dropoff: {
          address: "台北南港展覽館",
        },
        reservationWindowStart: defaultReservationWindowStart(3),
        reservationWindowEnd: defaultReservationWindowEnd(4),
        passenger: {
          name: "NEWCO Admin",
          phone: "0912000002",
        },
      },
      TENANT_NEWCO,
    );

    const acmeList = ownedMobilityService.listTenantBookings(TENANT_ACME);
    expect(acmeList.items).toHaveLength(1);
    expect(acmeList.items[0]?.bookingId).toBe(acmeBooking.bookingId);
    expect(acmeList.items[0]?.tenantId).toBe(TENANT_ACME);

    expect(
      ownedMobilityService.getTenantBooking(
        TENANT_NEWCO,
        newcoBooking.bookingId,
      ).tenantId,
    ).toBe(TENANT_NEWCO);

    try {
      ownedMobilityService.getTenantBooking(
        TENANT_ACME,
        newcoBooking.bookingId,
      );
      expect.unreachable("cross-tenant booking read should fail");
    } catch (error) {
      expect(getErrorCode(error)).toBe("BOOKING_NOT_FOUND");
    }

    try {
      ownedMobilityService.updateTenantBooking(
        TENANT_ACME,
        newcoBooking.bookingId,
        {
          notes: "malicious edit",
        },
      );
      expect.unreachable("cross-tenant booking update should fail");
    } catch (error) {
      expect(getErrorCode(error)).toBe("BOOKING_NOT_FOUND");
    }

    try {
      await ownedMobilityService.cancelTenantBooking(
        TENANT_ACME,
        newcoBooking.bookingId,
        {
          reason: "malicious cancel",
        },
      );
      expect.unreachable("cross-tenant booking cancel should fail");
    } catch (error) {
      expect(getErrorCode(error)).toBe("BOOKING_NOT_FOUND");
    }

    expect(ownedMobilityService.getOrder(newcoBooking.orderId).status).toBe(
      "created",
    );
  });

  it("projects completed tenant bookings as completed after the driver lifecycle closes", async () => {
    const { ownedMobilityService } = createService();
    const booking = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "台中高鐵站",
        },
        dropoff: {
          address: "台中市梧棲區中二路一段9號",
        },
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        passenger: {
          name: "企業旅客",
          phone: "0912000003",
        },
      },
      TENANT_ACME,
    );
    const dispatchJob = ownedMobilityService.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const candidate = (
      await ownedMobilityService.listDispatchCandidates(
        dispatchJob.dispatchJobId,
      )
    )[0];
    const assignment = await ownedMobilityService.assignDispatch({
      dispatchJobId: dispatchJob.dispatchJobId,
      vehicleId: candidate!.vehicleId,
      driverId: candidate!.driverId,
    });

    ownedMobilityService.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-16T10:02:00Z",
    });
    ownedMobilityService.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-16T10:03:00Z",
      currentLocation: {
        lat: 24.266,
        lng: 120.522,
      },
    });
    ownedMobilityService.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-16T10:08:00Z",
    });
    await ownedMobilityService.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-16T10:10:00Z",
    });
    await ownedMobilityService.completeDriverTask(assignment.taskId, {
      completedAt: "2026-04-16T10:45:00Z",
      actualDistanceKm: 18.2,
      actualDurationSec: 2100,
      proof: {
        photos: [SAMPLE_PROOF_PHOTO],
      },
    });

    const completedBooking = await ownedMobilityService.getTenantBooking(
      TENANT_ACME,
      booking.bookingId,
    );

    expect(completedBooking.status).toBe("completed");
    expect(completedBooking.orderStatus).toBe("completed");
  });

  it("publishes tenant webhook deliveries for created, cancelled, and completed order events", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-16T08:00:00Z"));

    try {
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

      const acmeEndpoint = await tenantPartnerService.createWebhookEndpoint(
        TENANT_ACME,
        {
          url: "https://acme.example.com/webhooks/orders",
          secret: "acme-secret",
          events: ["order.created", "order.cancelled"],
        },
      );
      const newcoEndpoint = await tenantPartnerService.createWebhookEndpoint(
        TENANT_NEWCO,
        {
          url: "https://newco.example.com/webhooks/orders",
          secret: "newco-secret",
          events: ["order.completed"],
        },
      );

      // Endpoints are created in "test_pending"; a successful test webhook
      // flips them to "active" so subsequent business events get dispatched.
      await tenantPartnerService.sendTestWebhook(TENANT_ACME, {
        webhookId: acmeEndpoint.webhookId,
      });
      await tenantPartnerService.sendTestWebhook(TENANT_NEWCO, {
        webhookId: newcoEndpoint.webhookId,
      });
      fetchMock.mockClear();

      const { ownedMobilityService } = createService(
        undefined,
        tenantPartnerService,
      );

      const acmeBooking = await ownedMobilityService.createTenantBooking(
        {
          businessDispatchSubtype: "enterprise_dispatch",
          pickup: {
            address: "台北市信義區松仁路100號",
          },
          dropoff: {
            address: "桃園機場第二航廈",
          },
          reservationWindowStart: "2026-04-16T10:00:00Z",
          reservationWindowEnd: "2026-04-16T10:20:00Z",
          passenger: {
            name: "ACME Admin",
            phone: "0912000001",
          },
        },
        TENANT_ACME,
      );
      await flushWebhookDispatch();

      expect(
        tenantPartnerService
          .listWebhookDeliveries(TENANT_ACME)
          .filter((delivery) => delivery.eventType !== "tenant.webhook.test")
          .map((delivery) => ({
            eventType: delivery.eventType,
            status: delivery.status,
          })),
      ).toEqual([
        {
          eventType: "order.created",
          status: "delivered",
        },
      ]);
      expect(
        tenantPartnerService
          .listWebhookDeliveries(TENANT_NEWCO)
          .filter((delivery) => delivery.eventType !== "tenant.webhook.test"),
      ).toEqual([]);

      await ownedMobilityService.cancelTenantBooking(
        TENANT_ACME,
        acmeBooking.bookingId,
        {
          reason: "passenger_cancelled",
        },
      );
      await flushWebhookDispatch();

      expect(
        tenantPartnerService
          .listWebhookDeliveries(TENANT_ACME)
          .filter((delivery) => delivery.eventType !== "tenant.webhook.test")
          .map((delivery) => delivery.eventType),
      ).toEqual(["order.cancelled", "order.created"]);

      const newcoBooking = await ownedMobilityService.createTenantBooking(
        {
          businessDispatchSubtype: "enterprise_dispatch",
          pickup: {
            address: "新竹高鐵站",
          },
          dropoff: {
            address: "台北南港展覽館",
          },
          reservationWindowStart: "2026-04-16T11:00:00Z",
          reservationWindowEnd: "2026-04-16T11:20:00Z",
          passenger: {
            name: "NEWCO Admin",
            phone: "0912000002",
          },
        },
        TENANT_NEWCO,
      );
      const dispatchJob = ownedMobilityService.dispatchOrder(
        newcoBooking.orderId,
        {
          mode: "auto",
        },
      );
      const candidate = (
        await ownedMobilityService.listDispatchCandidates(
          dispatchJob.dispatchJobId,
        )
      )[0]!;
      const assignment = await ownedMobilityService.assignDispatch({
        dispatchJobId: dispatchJob.dispatchJobId,
        vehicleId: candidate.vehicleId,
        driverId: candidate.driverId,
      });

      ownedMobilityService.acceptDriverTask(assignment.taskId, {
        acceptedAt: "2026-04-16T11:02:00Z",
      });
      ownedMobilityService.departDriverTask(assignment.taskId, {
        departedAt: "2026-04-16T11:03:00Z",
      });
      ownedMobilityService.arrivedPickup(assignment.taskId, {
        arrivedAt: "2026-04-16T11:08:00Z",
      });
      await ownedMobilityService.startDriverTask(assignment.taskId, {
        startedAt: "2026-04-16T11:10:00Z",
      });
      await ownedMobilityService.completeDriverTask(assignment.taskId, {
        completedAt: "2026-04-16T11:45:00Z",
        actualDistanceKm: 22.4,
        actualDurationSec: 2100,
        proof: {
          photos: [SAMPLE_PROOF_PHOTO],
        },
      });
      await flushWebhookDispatch();

      expect(
        tenantPartnerService
          .listWebhookDeliveries(TENANT_NEWCO)
          .filter((delivery) => delivery.eventType !== "tenant.webhook.test")
          .map((delivery) => delivery.eventType),
      ).toEqual(["order.completed"]);
      // fetchMock was cleared after the two test-webhook activations, so this
      // count covers only the three business event deliveries that follow.
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires an explicit dispatch step before reservation bookings appear in the dispatch queue", async () => {
    const { ownedMobilityService } = createService();
    const booking = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "台北市信義區松仁路100號",
        },
        dropoff: {
          address: "桃園機場第二航廈",
        },
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        passenger: {
          name: "王小明",
          phone: "0912000111",
        },
      },
      TENANT_ACME,
    );

    expect(booking.status).toBe("created");
    expect(ownedMobilityService.listDispatchJobs()).toHaveLength(0);

    const dispatchJob = ownedMobilityService.dispatchOrder(booking.orderId, {
      mode: "auto",
    });

    expect(dispatchJob.status).toBe("reserved");
    expect(ownedMobilityService.listDispatchJobs()).toHaveLength(1);
    expect(ownedMobilityService.listDispatchJobs()[0]?.orderId).toBe(
      booking.orderId,
    );
    expect(ownedMobilityService.getOrder(booking.orderId).status).toBe(
      "preassigned",
    );
  });

  it("rejects tenant booking changes after modifiable_until", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-15T08:00:00Z"));

    const { ownedMobilityService } = createService();
    const created = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "台中高鐵站",
        },
        dropoff: {
          address: "台中市梧棲區中二路一段9號",
        },
        reservationWindowStart: "2026-04-15T10:00:00Z",
        reservationWindowEnd: "2026-04-15T10:20:00Z",
        passenger: {
          name: "李秘書",
          phone: "0933555777",
        },
      },
      TENANT_ACME,
    );

    vi.setSystemTime(new Date("2026-04-15T09:31:00Z"));

    try {
      ownedMobilityService.updateTenantBooking(TENANT_ACME, created.bookingId, {
        notes: "延後十分鐘",
      });
      expect.unreachable("booking update should fail after modifiable_until");
    } catch (error) {
      expect(getErrorCode(error)).toBe("ORDER_NOT_MODIFIABLE");
    }

    vi.useRealTimers();
  });

  it("routes reservation failures into redispatch queue or exception_hold", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-15T06:00:00Z"));

    const { auditService, regulatoryRegistryService, ownedMobilityService } =
      createService();
    regulatoryRegistryService.updateDriverWorkState("drv-demo-001", {
      workState: "offline",
    });
    // drv-demo-004 (business_vehicle, business_dispatch) is also dispatchable
    // supply; take it offline too so this scenario has no eligible candidate and
    // exercises the redispatch-queue / exception_hold path.
    regulatoryRegistryService.updateDriverWorkState("drv-demo-004", {
      workState: "offline",
    });
    regulatoryRegistryService.updateDriverWorkState("safety-op-001", {
      workState: "offline",
    });
    const initialEscalationNotifications = auditService
      .listNotifications()
      .filter((notification) =>
        ["ops_notice", "tenant_sla"].includes(notification.channel),
      ).length;

    const queuedBooking = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "台中高鐵站",
        },
        dropoff: {
          address: "台中市梧棲區中二路一段9號",
        },
        reservationWindowStart: "2026-04-15T08:00:00Z",
        reservationWindowEnd: "2026-04-15T08:20:00Z",
        passenger: {
          name: "企業旅客 A",
          phone: "0911000001",
        },
      },
      TENANT_ACME,
    );
    const queuedDispatch = ownedMobilityService.dispatchOrder(
      queuedBooking.orderId,
      {
        mode: "auto",
      },
    );

    expect(queuedDispatch.status).toBe("queued");
    expect(ownedMobilityService.getOrder(queuedBooking.orderId).status).toBe(
      "redispatch_required",
    );

    const holdBooking = await ownedMobilityService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: {
          address: "台中高鐵站",
        },
        dropoff: {
          address: "台中市梧棲區中二路一段9號",
        },
        reservationWindowStart: "2026-04-15T06:20:00Z",
        reservationWindowEnd: "2026-04-15T06:35:00Z",
        passenger: {
          name: "企業旅客 B",
          phone: "0911000002",
        },
      },
      TENANT_ACME,
    );
    const holdDispatch = ownedMobilityService.dispatchOrder(
      holdBooking.orderId,
      {
        mode: "auto",
      },
    );

    expect(holdDispatch.status).toBe("failed");
    expect(ownedMobilityService.getOrder(holdBooking.orderId).status).toBe(
      "exception_hold",
    );
    expect(
      auditService
        .listNotifications()
        .filter((notification) =>
          ["ops_notice", "tenant_sla"].includes(notification.channel),
        ),
    ).toHaveLength(initialEscalationNotifications + 4);

    vi.useRealTimers();
  });

  it("cancels assigned standard taxi orders and closes active dispatch state", async () => {
    const { ownedMobilityService } = createService();
    const order = ownedMobilityService.createPassengerOrder({
      pickup: {
        address: "台中市梧棲區中二路一段9號",
      },
      dropoff: {
        address: "台中市大安區興安路378號",
      },
      passenger: {
        name: "李先生",
        phone: "0911222333",
      },
    });
    const dispatchJob = ownedMobilityService.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    const candidate = (
      await ownedMobilityService.listDispatchCandidates(
        dispatchJob.dispatchJobId,
      )
    )[0]!;
    const assignment = await ownedMobilityService.assignDispatch({
      dispatchJobId: dispatchJob.dispatchJobId,
      vehicleId: candidate.vehicleId,
      driverId: candidate.driverId,
    });

    const cancelledOrder = await ownedMobilityService.cancelOwnedOrder(
      order.orderId,
      {
        reason: "passenger_cancelled",
      },
    );

    expect(cancelledOrder.status).toBe("cancelled");
    expect(
      ownedMobilityService
        .listDispatchJobs()
        .find((job) => job.dispatchJobId === dispatchJob.dispatchJobId)?.status,
    ).toBe("closed");
    expect(ownedMobilityService.getDriverTask(assignment.taskId).status).toBe(
      "cancelled",
    );
  });

  it("persists queue check-in and check-out traces through the repository", async () => {
    const persistChanges = vi.fn(async () => undefined);
    const repository = {
      isEnabled: vi.fn(() => false),
      loadState: vi.fn(async () => ({
        orders: [],
        dispatchJobs: [],
        dispatchAttempts: [],
        dispatchAssignments: [],
        driverTasks: [],
        dispatchTraceLogs: [],
      })),
      persistChanges,
      reportPersistenceFailure: vi.fn(),
    } as unknown as OwnedMobilityRepository;

    const { ownedMobilityService } = createService(repository);
    await ownedMobilityService.onModuleInit();

    const checkedIn = await ownedMobilityService.queueCheckIn({
      vehicleId: "veh-demo-001",
      siteId: "site-demo-001",
    });
    const checkedOut = await ownedMobilityService.queueCheckOut({
      vehicleId: "veh-demo-001",
      siteId: "site-demo-001",
    });

    expect(checkedIn.status).toBe("checked_in");
    expect(checkedOut.status).toBe("checked_out");
    expect(persistChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        dispatchTraceLogs: [
          expect.objectContaining({
            eventType: "queue.entry.created",
          }),
        ],
      }),
    );
    expect(persistChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        dispatchTraceLogs: [
          expect.objectContaining({
            eventType: "queue.entry.closed",
          }),
        ],
      }),
    );
  });

  it("rehydrates persisted orders and writes dispatch snapshots through the repository", async () => {
    const auditService = new AuditNotificationService();
    const callcenterService = new CallcenterService(auditService);
    const regulatoryRegistryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      auditService,
      new DriverProfileService(auditService),
    );
    const persistChanges = vi.fn(async () => undefined);
    const repository = {
      loadState: vi.fn(async () => ({
        orders: [
          {
            orderId: "order-persisted-001",
            orderNo: "O-20260410-000099",
            orderSource: "app",
            orderDomain: "owned",
            tenantId: null,
            partnerId: null,
            partnerProgramId: null,
            partnerEntrySlug: null,
            eligibilityVerificationId: null,
            issuerAuthorizationRef: null,
            serviceBucket: "standard_taxi",
            dispatchSemantics: "realtime",
            businessDispatchSubtype: null,
            status: "ready_for_dispatch",
            pickup: {
              address: "台中市梧棲區中二路一段9號",
            },
            dropoff: {
              address: "台中市大安區興安路378號",
            },
            passenger: {
              name: "李先生",
              phone: "0911222333",
            },
            bookingId: null,
            bookingType: null,
            etaSnapshot: {
              etaMinutes: 8,
              calculatedAt: "2026-04-10T09:00:00Z",
            },
            callId: null,
            recordingId: null,
            reservationWindowStart: null,
            reservationWindowEnd: null,
            recurrenceRule: null,
            modifiableUntil: null,
            cancelableUntil: null,
            bookedBy: null,
            onsiteContact: null,
            costCenter: null,
            vehiclePreference: null,
            benefitReference: null,
            direction: null,
            flightNo: null,
            terminal: null,
            luggageCount: null,
            notes: null,
            fixedPrice: false,
            quotedFare: null,
            quotedFareSource: null,
            quotedFareRuleVersion: null,
            manualFareOverride: null,
            exceptionHold: null,
            proofRequirements: {
              minPhotoCount: 0,
              signoffRequired: false,
              expenseProofRequired: false,
            },
            approvalState: "not_required",
            approvalRequestIds: [],
            complianceFlags: [],
            cancelledAt: null,
            cancelReason: null,
            reservationHoldStatus: "none",
            reservationHoldId: null,
            reservationHoldExpiresAt: null,
            dispatchAttemptCount: 0,
            lastDispatchFailureReason: null,
            noSupplyEscalation: null,
            dispatchTimeout: null,
            createdAt: "2026-04-10T09:00:00Z",
            updatedAt: "2026-04-10T09:00:00Z",
          },
        ],
        dispatchJobs: [],
        dispatchAttempts: [],
        dispatchAssignments: [],
        driverTasks: [],
        dispatchTraceLogs: [],
      })),
      persistChanges,
      reportPersistenceFailure: vi.fn(),
    } as unknown as OwnedMobilityRepository;

    const ownedMobilityService = new OwnedMobilityService(
      regulatoryRegistryService,
      auditService,
      callcenterService,
      new OwnedMobilityTaskEventsService(new EventEmitter() as never),
      new OpsDispatchEventsService(new EventEmitter() as never),
      repository,
    );

    await ownedMobilityService.onModuleInit();

    expect(ownedMobilityService.getOrder("order-persisted-001").orderNo).toBe(
      "O-20260410-000099",
    );

    const dispatchJob = ownedMobilityService.dispatchOrder(
      "order-persisted-001",
      {
        mode: "auto",
      },
    );

    await Promise.resolve();

    expect(dispatchJob.status).toBe("matching");
    expect(persistChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        dispatchJobs: [
          expect.objectContaining({
            dispatchJobId: dispatchJob.dispatchJobId,
            orderId: "order-persisted-001",
          }),
        ],
        dispatchAttempts: [
          expect.objectContaining({
            dispatchJobId: dispatchJob.dispatchJobId,
            outcome: "candidate_found",
          }),
        ],
        dispatchTraceLogs: [
          expect.objectContaining({
            orderId: "order-persisted-001",
            eventType: "dispatch.matching",
          }),
        ],
      }),
    );
  });

  it("rejects public runtime-profile overrides on every generic intake route", async () => {
    const { ownedMobilityService } = createService();

    const immediateCommand = {
      pickup: { address: "Pickup St" },
      dropoff: { address: "Dropoff St" },
      passenger: { name: "Test" },
    } as any;

    await expect(async () => {
      ownedMobilityService.createPassengerOrder(
        immediateCommand,
        null,
        "req-123",
        "multi_taxi_direct",
      );
    }).rejects.toThrowError(
      expect.objectContaining({
        status: 403,
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "PUBLIC_RUNTIME_PROFILE_OVERRIDE_FORBIDDEN",
          }),
        }),
      }),
    );

    const callCenterCommand = {
      callId: "call-123",
      pickup: { address: "Pickup St" },
      dropoff: { address: "Dropoff St" },
      passenger: { name: "Test" },
    } as any;

    await expect(async () => {
      ownedMobilityService.createCallCenterOrder(
        callCenterCommand,
        "req-123",
        "multi_taxi_direct",
      );
    }).rejects.toThrowError(
      expect.objectContaining({
        status: 403,
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "PUBLIC_RUNTIME_PROFILE_OVERRIDE_FORBIDDEN",
          }),
        }),
      }),
    );

    const wrongProductBookingCommand = {
      businessDispatchSubtype: "enterprise_dispatch",
      pickup: { address: "Pickup St" },
      dropoff: { address: "Dropoff St" },
      reservationWindowStart: "2026-07-20T10:00:00Z",
    } as any;

    await expect(async () => {
      await ownedMobilityService.createTenantBooking(
        wrongProductBookingCommand,
        "tenant-123",
        null,
        "req-123",
        "multi_taxi_direct",
      );
    }).rejects.toThrowError(
      expect.objectContaining({
        status: 403,
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "PUBLIC_RUNTIME_PROFILE_OVERRIDE_FORBIDDEN",
          }),
        }),
      }),
    );
  });

  describe("referral passenger authority and lifecycle endpoints", () => {
    it("idempotent create replay returns TenantBookingResult shape without PII leak", async () => {
      const f = await domainFixture(),
        identity = await f.identity();
      const bookingCommand = await f.command(identity, {
        idempotencyKey: "idemp-test-key-100",
      });
      const result1 = await f.service.createReferralPassengerBooking(
        bookingCommand,
        identity,
      );
      expect(result1.orderId).toBeDefined();
      expect(result1.bookingId).toBeDefined();
      expect(result1.serviceBucket).toBe("business_dispatch");
      expect(result1.replayed).toBe(false);
      const result2 = await f.service.createReferralPassengerBooking(
        bookingCommand,
        identity,
      );
      expect(result2.orderId).toBe(result1.orderId);
      expect(result2.replayed).toBe(true);
      expect(result2).not.toHaveProperty("passenger");
      expect(result2).not.toHaveProperty("passengerName");
      expect(result2).not.toHaveProperty("passengerPhone");
    });

    it("allows partner_api_key identities to create bookings within the same partner entry scope", async () => {
      const tenantPartnerService = new TenantPartnerService(
        new AuditNotificationService(),
      );
      const verification = await tenantPartnerService.verifyPartnerEligibility({
        entrySlug: "bank-demo-alpha-airport",
        cardLast4: "2468",
      });
      const { ownedMobilityService } = createService(
        undefined,
        tenantPartnerService,
      );
      const identity: BootstrapRequestIdentity = {
        authMode: "partner_api_key",
        actorType: "partner_api_key",
        actorId: "partner-key-001",
        realm: "partner",
        tenantId: PARTNER_TENANT,
        partnerId: "partner-bank-demo-001",
        partnerProgramId: "program-airport-alpha",
        partnerEntrySlug: "bank-demo-alpha-airport",
        roleFamilies: ["partner"],
        roles: ["partner_api_key"],
        scopes: ["partner:book"],
        requestId: "req-partner-api-booking-001",
      };

      const created = await ownedMobilityService.createTenantBooking(
        {
          businessDispatchSubtype: "credit_card_airport_transfer",
          partnerEntrySlug: "bank-demo-alpha-airport",
          eligibilityVerificationId: verification.eligibilityVerificationId,
          direction: "pickup",
          pickup: {
            address: "桃園機場第二航廈",
          },
          dropoff: {
            address: "台北市信義區松高路11號",
          },
          reservationWindowStart: defaultReservationWindowStart(),
          reservationWindowEnd: defaultReservationWindowEnd(),
          passenger: {
            name: "陳小姐",
            phone: "0900123456",
          },
          flightNo: "CI-001",
        },
        PARTNER_TENANT,
        identity,
      );

      expect(created).toMatchObject({
        orderId: expect.any(String),
        bookingId: expect.any(String),
        replayed: false,
      });
      expect(
        ownedMobilityService.getOrder(created.orderId, identity),
      ).toMatchObject({
        partnerId: "partner-bank-demo-001",
        partnerProgramId: "program-airport-alpha",
        partnerEntrySlug: "bank-demo-alpha-airport",
        eligibilityVerificationId: verification.eligibilityVerificationId,
      });
    });

    it("prevents cross-passenger and cross-partner access", async () => {
      const f = await domainFixture(),
        identity1 = await f.identity("first"),
        identity2 = await f.identity("second");
      const booking = await f.service.createReferralPassengerBooking(
        await f.command(identity1),
        identity1,
      );
      await expect(
        f.service.getReferralPassengerReceipt(booking.orderId, identity2),
      ).rejects.toMatchObject({ status: 403, code: "PARTNER_SCOPE_MISMATCH" });
      await expect(
        f.service.getReferralPassengerReceipt(booking.orderId, {
          ...identity1,
          partnerId: "another-partner",
        }),
      ).rejects.toMatchObject({ status: 403, code: "PARTNER_SCOPE_MISMATCH" });
    });

    it("returns dynamic trip details and downloadUrl in receipt", async () => {
      const f = await domainFixture(),
        identity = await f.identity();
      const booking = await f.service.createReferralPassengerBooking(
        await f.command(identity),
        identity,
      );
      const activeTrip =
        await f.service.getReferralPassengerActiveTrip(identity);
      expect(activeTrip.active).toBe(true);
      expect(activeTrip.trip?.orderId).toBe(booking.orderId);
      const history = await f.service.listReferralPassengerHistory(identity);
      expect(history.items.length).toBeGreaterThan(0);
      expect(history.items[0]?.orderId).toBe(booking.orderId);
      await expect(
        f.service.getReferralPassengerReceipt(booking.orderId, identity),
      ).rejects.toMatchObject({
        status: 409,
        code: "PASSENGER_RECEIPT_TRIP_NOT_COMPLETED",
      });
      await completeOrderForRating(f.service, booking.orderId);
      const receipt = await f.service.getReferralPassengerReceipt(
        booking.orderId,
        identity,
      );
      expect(receipt.orderId).toBe(booking.orderId);
      expect(receipt.downloadUrl).toBe(
        `/api/referral/receipt/${booking.orderId}/download`,
      );
    });

    it("denies access to historical null-tenant trips when the entry tenant is reassigned", async () => {
      const f = await domainFixture(),
        originalIdentity = await f.identity("historical");
      const booking = await f.service.createReferralPassengerBooking(
        await f.command(originalIdentity),
        originalIdentity,
      );
      // Explicit historical record precondition, not a PAX creation/identity bypass.
      f.db.table("ops.phase1_owned_orders").get(booking.orderId).tenantId =
        null;
      const mockNavRepo = {
        findByOrderId: vi.fn().mockResolvedValue({
          tenantId: originalIdentity.tenantId,
          partnerId: originalIdentity.partnerId,
        }),
      };
      Reflect.set(
        f.service,
        "partnerNotificationNavigationRepository",
        mockNavRepo,
      );
      const originalActive =
        await f.service.getReferralPassengerActiveTrip(originalIdentity);
      expect(originalActive.active).toBe(true);
      expect(
        (await f.service.listReferralPassengerHistory(originalIdentity)).items
          .length,
      ).toBeGreaterThan(0);
      const reassignedIdentity = {
        ...originalIdentity,
        tenantId: "tenant-demo-002",
      };
      const wrongPartnerIdentity = {
        ...originalIdentity,
        partnerId: "partner_wrong",
      };
      // R5 Step1 rejects changed current authority instead of returning empty success.
      for (const who of [reassignedIdentity, wrongPartnerIdentity]) {
        await expect(
          f.service.getReferralPassengerActiveTrip(who),
        ).rejects.toMatchObject({
          status: 403,
          code: "PARTNER_SCOPE_MISMATCH",
        });
        await expect(
          f.service.listReferralPassengerHistory(who),
        ).rejects.toMatchObject({
          status: 403,
          code: "PARTNER_SCOPE_MISMATCH",
        });
      }
      mockNavRepo.findByOrderId.mockResolvedValue(null);
      expect(
        (await f.service.getReferralPassengerActiveTrip(originalIdentity))
          .active,
      ).toBe(false);
      expect(
        (await f.service.listReferralPassengerHistory(originalIdentity)).items,
      ).toHaveLength(0);
      for (const operation of [
        () =>
          f.service.getReferralPassengerReceipt(
            booking.orderId,
            reassignedIdentity,
          ),
        () =>
          f.service.cancelReferralPassengerTrip(
            booking.orderId,
            { orderId: booking.orderId, reason: "test" },
            reassignedIdentity,
          ),
        () =>
          f.service.submitReferralPassengerRating(
            booking.orderId,
            { orderId: booking.orderId, score: 5, contactRequested: false },
            reassignedIdentity,
          ),
      ])
        await expect(operation()).rejects.toMatchObject({
          status: 403,
          code: "PARTNER_SCOPE_MISMATCH",
        });
    });

    it("only allows referral ratings after completion and keeps duplicates idempotent", async () => {
      const f = await domainFixture(),
        identity = await f.identity();
      const booking = await f.service.createReferralPassengerBooking(
        await f.command(identity),
        identity,
      );
      const command = {
        orderId: booking.orderId,
        score: 5 as const,
        contactRequested: false,
        comment: " Great ride ",
        tags: [" polite ", "fast", "fast"],
        idempotencyKey: "rating-idemp-001",
      };
      await expect(
        f.service.submitReferralPassengerRating(
          booking.orderId,
          command,
          identity,
        ),
      ).rejects.toMatchObject({ code: "PASSENGER_RATING_TRIP_NOT_COMPLETED" });
      await completeOrderForRating(f.service, booking.orderId);
      const firstRating = await f.service.submitReferralPassengerRating(
        booking.orderId,
        command,
        identity,
      );
      expect(firstRating).toMatchObject({
        orderId: booking.orderId,
        score: 5,
        comment: "Great ride",
        tags: ["fast", "polite"],
        complaintCaseNo: null,
      });
      const replay = await f.service.submitReferralPassengerRating(
        booking.orderId,
        {
          ...command,
          comment: "Great ride",
          tags: ["fast", "polite"],
          idempotencyKey: "rating-idemp-002",
        },
        identity,
      );
      expect(replay).toEqual(firstRating);
      await expect(
        f.service.submitReferralPassengerRating(
          booking.orderId,
          {
            ...command,
            score: 4,
            comment: "Different payload",
            tags: ["slow"],
          },
          identity,
        ),
      ).rejects.toMatchObject({ code: "PASSENGER_RATING_ALREADY_SUBMITTED" });
    });

    it("replays referral booking and rating after repository reload", async () => {
      const f = await domainFixture(),
        identity = await f.identity();
      const command = await f.command(identity, {
        idempotencyKey: "referral-create-reload-001",
      });
      const created = await f.service.createReferralPassengerBooking(
        command,
        identity,
      );
      await completeOrderForRating(f.service, created.orderId);
      const ratingCommand = {
        orderId: created.orderId,
        score: 5 as const,
        contactRequested: false,
        comment: "Smooth ride",
        tags: ["clean", "on-time"],
        idempotencyKey: "referral-rating-reload-001",
      };
      const firstRating = await f.service.submitReferralPassengerRating(
        created.orderId,
        ratingCommand,
        identity,
      );
      const reloadedService = f.newService();
      const replayed = await reloadedService.createReferralPassengerBooking(
        command,
        identity,
      );
      expect(replayed.orderId).toBe(created.orderId);
      expect(replayed.replayed).toBe(true);
      expect(
        await reloadedService.submitReferralPassengerRating(
          created.orderId,
          { ...ratingCommand, idempotencyKey: "referral-rating-reload-002" },
          identity,
        ),
      ).toEqual(firstRating);
    });
  });

  describe("GAP-CONF-06 minimum lead time validation and configuration", () => {
    const dummyAuth: MultiTaxiOperatingAuthorizationRecord = {
      authorizationId: "auth-leadtime-001",
      operatorId: "operator-001",
      authorityCode: "TPE-MTX-001",
      businessPlanVersion: "1.0",
      status: "approved",
      serviceAreaCodes: ["TPE"],
      activeFareVersionId: "fare-ver-001",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: "2027-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    it("rejects scheduled booking inside default 15-minute lead time with TOO_SOON_TO_BOOK", () => {
      const { ownedMobilityService } = createService();
      const fiveMinutesFromNow = new Date(
        Date.now() + 5 * 60 * 1000,
      ).toISOString();

      try {
        ownedMobilityService.createMultiTaxiRide(
          {
            pickup: { address: "台北車站" },
            dropoff: { address: "松山機場" },
            passenger: { name: "測試乘客", phone: "0911222333" },
            requestedPickupAt: fiveMinutesFromNow,
            timingMode: "scheduled",
            paymentMethodTokenRef: null,
          },
          dummyAuth,
        );
        expect.unreachable("should have thrown ApiRequestError");
      } catch (error) {
        expect(error).toBeInstanceOf(ApiRequestError);
        const apiError = error as ApiRequestError;
        expect(apiError.code).toBe("TOO_SOON_TO_BOOK");
        expect(apiError.getStatus()).toBe(400);
        const response = apiError.getResponse() as {
          error: { details?: Record<string, unknown> };
        };
        expect(response.error.details).toMatchObject({
          requestedPickupAt: fiveMinutesFromNow,
          minLeadTimeMinutes: 15,
        });
      }
    });

    it("rejects scheduled booking with pickup in the past with TOO_SOON_TO_BOOK", () => {
      const { ownedMobilityService } = createService();
      const pastTime = new Date(Date.now() - 5 * 60 * 1000).toISOString();

      try {
        ownedMobilityService.createMultiTaxiRide(
          {
            pickup: { address: "台北車站" },
            dropoff: { address: "松山機場" },
            passenger: { name: "測試乘客", phone: "0911222333" },
            requestedPickupAt: pastTime,
            timingMode: "scheduled",
            paymentMethodTokenRef: null,
          },
          dummyAuth,
        );
        expect.unreachable("should have thrown ApiRequestError");
      } catch (error) {
        expect(error).toBeInstanceOf(ApiRequestError);
        const apiError = error as ApiRequestError;
        expect(apiError.code).toBe("TOO_SOON_TO_BOOK");
        expect(apiError.getStatus()).toBe(400);
      }
    });

    it("accepts scheduled booking with pickup beyond minimum lead time", async () => {
      const { ownedMobilityService } = createService();
      const thirtyMinutesFromNow = new Date(
        Date.now() + 30 * 60 * 1000,
      ).toISOString();

      const order = await ownedMobilityService.createMultiTaxiRide(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          requestedPickupAt: thirtyMinutesFromNow,
          timingMode: "scheduled",
          paymentMethodTokenRef: null,
        },
        dummyAuth,
      );

      expect(order).toBeDefined();
      expect(order.timingMode).toBe("scheduled");
      expect(order.dispatchSemantics).toBe("reservation");
      expect(order.reservationWindowStart).toBe(thirtyMinutesFromNow);
    });

    it("allows dynamically reconfiguring lead time via setMinLeadTimeMinutes", async () => {
      const { ownedMobilityService } = createService();
      ownedMobilityService.setMinLeadTimeMinutes(60); // 60 minutes minimum

      const fortyMinutesFromNow = new Date(
        Date.now() + 40 * 60 * 1000,
      ).toISOString();

      // 40 minutes is now inside 60-minute lead time -> rejected
      expect(() =>
        ownedMobilityService.createMultiTaxiRide(
          {
            pickup: { address: "台北車站" },
            dropoff: { address: "松山機場" },
            passenger: { name: "測試乘客", phone: "0911222333" },
            requestedPickupAt: fortyMinutesFromNow,
            timingMode: "scheduled",
            paymentMethodTokenRef: null,
          },
          dummyAuth,
        ),
      ).toThrowError();

      // 70 minutes is beyond 60-minute lead time -> accepted
      const seventyMinutesFromNow = new Date(
        Date.now() + 70 * 60 * 1000,
      ).toISOString();
      const order = await ownedMobilityService.createMultiTaxiRide(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          requestedPickupAt: seventyMinutesFromNow,
          timingMode: "scheduled",
          paymentMethodTokenRef: null,
        },
        dummyAuth,
      );
      expect(order.timingMode).toBe("scheduled");
    });

    it("allows immediate future scheduled booking when minLeadTimeMinutes is 0", async () => {
      const { ownedMobilityService } = createService();
      ownedMobilityService.setMinLeadTimeMinutes(0);

      const oneMinuteFromNow = new Date(Date.now() + 60 * 1000).toISOString();
      const order = await ownedMobilityService.createMultiTaxiRide(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          requestedPickupAt: oneMinuteFromNow,
          timingMode: "scheduled",
          paymentMethodTokenRef: null,
        },
        dummyAuth,
      );
      expect(order.timingMode).toBe("scheduled");
    });

    it("allows on-demand rides with immediate pickup time without lead time restriction", async () => {
      const { ownedMobilityService } = createService();
      const nowIso = new Date().toISOString();

      const order = await ownedMobilityService.createMultiTaxiRide(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          requestedPickupAt: nowIso,
          timingMode: "on_demand",
          paymentMethodTokenRef: null,
        },
        dummyAuth,
      );
      expect(order.timingMode).toBe("on_demand");
      expect(order.dispatchSemantics).toBe("realtime");
    });

    it("respects SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES environment variable", () => {
      const originalEnv = process.env.SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES;
      try {
        process.env.SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES = "45";
        const { ownedMobilityService } = createService();
        expect(ownedMobilityService.getMinLeadTimeMinutes()).toBe(45);

        const thirtyMinutesFromNow = new Date(
          Date.now() + 30 * 60 * 1000,
        ).toISOString();
        expect(() =>
          ownedMobilityService.createMultiTaxiRide(
            {
              pickup: { address: "台北車站" },
              dropoff: { address: "松山機場" },
              passenger: { name: "測試乘客", phone: "0911222333" },
              requestedPickupAt: thirtyMinutesFromNow,
              timingMode: "scheduled",
              paymentMethodTokenRef: null,
            },
            dummyAuth,
          ),
        ).toThrowError();
      } finally {
        if (originalEnv === undefined) {
          delete process.env.SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES;
        } else {
          process.env.SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES = originalEnv;
        }
      }
    });
  });
});

describe("driver task lifecycle is enforced everywhere, not in some places", () => {
  async function assignedTask() {
    const { ownedMobilityService } = createService();
    const order = ownedMobilityService.createPassengerOrder({
      pickup: { address: "台中市梧棲區中二路一段9號" },
      dropoff: { address: "台中市大安區興安路378號" },
      passenger: { name: "李先生", phone: "0911222333" },
    });
    const dispatchJob = ownedMobilityService.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    const candidate = (
      await ownedMobilityService.listDispatchCandidates(
        dispatchJob.dispatchJobId,
      )
    )[0]!;
    const assignment = await ownedMobilityService.assignDispatch({
      dispatchJobId: dispatchJob.dispatchJobId,
      vehicleId: candidate.vehicleId,
      driverId: candidate.driverId,
    });
    return { ownedMobilityService, order, taskId: assignment.taskId };
  }

  async function codeOf(call: () => unknown): Promise<string> {
    try {
      await call();
    } catch (error) {
      return (error as ApiRequestError).code;
    }
    throw new Error("expected the call to throw");
  }

  it("refuses to accept a task the driver already rejected", async () => {
    const { ownedMobilityService, taskId } = await assignedTask();
    await ownedMobilityService.rejectDriverTask(taskId, {
      reasonCode: "driver_unavailable",
    });

    expect(
      await codeOf(() =>
        ownedMobilityService.acceptDriverTask(taskId, {
          acceptedAt: "2026-04-10T09:02:00Z",
        }),
      ),
    ).toBe("DRIVER_TASK_TRANSITION_INVALID");
  });

  it("refuses to depart before accepting", async () => {
    // The lifecycle says pending_acceptance -> accepted -> enroute_pickup.
    // `departDriverTask` never checked, so a phone that skipped a step was
    // taken at its word.
    const { ownedMobilityService, taskId } = await assignedTask();

    expect(
      await codeOf(() =>
        ownedMobilityService.departDriverTask(taskId, {
          departedAt: "2026-04-10T09:03:00Z",
          currentLocation: { lat: 24.266, lng: 120.522 },
        }),
      ),
    ).toBe("DRIVER_TASK_TRANSITION_INVALID");
  });

  it("refuses a late acceptance after the order was cancelled", async () => {
    // This is the case that needs no concurrency at all: a driver's phone
    // comes back online after the passenger cancelled, and the old code
    // accepted the task and set the order to driver_accepted -- reviving it.
    const { ownedMobilityService, order, taskId } = await assignedTask();
    await ownedMobilityService.cancelOwnedOrder(order.orderId, {
      reasonCode: "passenger_cancelled",
      cancelledBy: "passenger",
    } as never);

    expect(
      await codeOf(() =>
        ownedMobilityService.acceptDriverTask(taskId, {
          acceptedAt: "2026-04-10T09:02:00Z",
        }),
      ),
    ).toBe("DRIVER_TASK_TRANSITION_INVALID");
  });

  it("still allows the whole legal path", async () => {
    const { ownedMobilityService, taskId } = await assignedTask();

    await ownedMobilityService.acceptDriverTask(taskId, {
      acceptedAt: "2026-04-10T09:02:00Z",
    });
    await ownedMobilityService.departDriverTask(taskId, {
      departedAt: "2026-04-10T09:03:00Z",
      currentLocation: { lat: 24.266, lng: 120.522 },
    });
    const task = await ownedMobilityService.arrivedPickup(taskId, {
      arrivedAt: "2026-04-10T09:10:00Z",
      currentLocation: { lat: 24.266, lng: 120.522 },
    } as never);

    expect(task.status).toBe("arrived_pickup");
  });

  it("treats a repeated call as the state it already reached", async () => {
    // A retry that lands twice should not be a conflict; the task is already
    // where the caller wanted it.
    const { ownedMobilityService, taskId } = await assignedTask();
    await ownedMobilityService.acceptDriverTask(taskId, {
      acceptedAt: "2026-04-10T09:02:00Z",
    });

    await expect(
      ownedMobilityService.acceptDriverTask(taskId, {
        acceptedAt: "2026-04-10T09:02:00Z",
      }),
    ).resolves.toMatchObject({ status: "accepted" });
  });
});

describe("driver owned travel trip route revision, history, lock order, and readback", () => {
  const ROUTE_TENANT = "tenant-demo-001";
  const DRIVER_IDENTITY: BootstrapRequestIdentity = {
    realm: "driver",
    actorType: "driver_user",
    actorId: "drv-demo-004",
    tenantId: null,
    scopes: ["driver:read", "driver:write"],
  } as unknown as BootstrapRequestIdentity;

  const routeTime = (minute: number) =>
    `2026-12-03T12:${String(minute).padStart(2, "0")}:00.000Z`;

  function createFakePostgresDb() {
    type StoredState = {
      orders: Map<
        string,
        { record: OwnedOrderRecord; aggregateVersion: number }
      >;
      dispatchJobs: Map<string, DispatchJobRecord>;
      dispatchAssignments: Map<string, DispatchAssignmentRecord>;
      driverTasks: Map<string, DriverTaskRecord>;
      traceLogs: Array<{
        traceId: string;
        orderId: string;
        eventType: string;
        record: unknown;
      }>;
      reservations: Map<
        string,
        {
          resourceType: string;
          resourceId: string;
          orderId: string;
          assignmentId: string;
          status: string;
          version: number;
        }
      >;
      outbox: Array<unknown>;
    };

    let committed: StoredState = {
      orders: new Map(),
      dispatchJobs: new Map(),
      dispatchAssignments: new Map(),
      driverTasks: new Map(),
      traceLogs: [],
      reservations: new Map(),
      outbox: [],
    };
    const sqlLog: string[] = [];
    let failNextCommit = false;
    let forceCasConflictOnce = false;
    let onOrderUpdateBeforeCas: (() => Promise<void>) | null = null;
    let onDriverBundleLoad: (() => Promise<void>) | null = null;

    const cloneState = (state: StoredState): StoredState => ({
      orders: new Map(
        [...state.orders.entries()].map(([k, v]) => [k, structuredClone(v)]),
      ),
      dispatchJobs: new Map(
        [...state.dispatchJobs.entries()].map(([k, v]) => [
          k,
          structuredClone(v),
        ]),
      ),
      dispatchAssignments: new Map(
        [...state.dispatchAssignments.entries()].map(([k, v]) => [
          k,
          structuredClone(v),
        ]),
      ),
      driverTasks: new Map(
        [...state.driverTasks.entries()].map(([k, v]) => [
          k,
          structuredClone(v),
        ]),
      ),
      traceLogs: structuredClone(state.traceLogs),
      reservations: new Map(
        [...state.reservations.entries()].map(([k, v]) => [
          k,
          structuredClone(v),
        ]),
      ),
      outbox: structuredClone(state.outbox),
    });

    const executeSql = async (
      state: StoredState,
      sql: string,
      params: unknown[] = [],
    ) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      sqlLog.push(normalized);

      if (normalized.includes("FROM ops.phase1_owned_orders")) {
        if (normalized.includes("WHERE order_id = $1")) {
          const entry = state.orders.get(String(params[0]));
          return {
            rows: entry
              ? [
                  {
                    record: structuredClone(entry.record),
                    aggregate_version: entry.aggregateVersion,
                  },
                ]
              : [],
          };
        }
        if (normalized.includes("booking_id = $1")) {
          const bookingId = String(params[0]);
          const tenantId = params[1] != null ? String(params[1]) : null;
          const entry = [...state.orders.values()].find(
            (row) =>
              row.record.bookingId === bookingId &&
              (tenantId === null || row.record.tenantId === tenantId),
          );
          return {
            rows: entry
              ? [
                  {
                    record: structuredClone(entry.record),
                    aggregate_version: entry.aggregateVersion,
                  },
                ]
              : [],
          };
        }
        if (normalized.includes("WHERE order_id = ANY($1")) {
          const ids = new Set((params[0] as string[]) ?? []);
          return {
            rows: [...state.orders.values()]
              .filter((row) => ids.has(row.record.orderId))
              .map((row) => ({
                record: structuredClone(row.record),
                aggregate_version: row.aggregateVersion,
              })),
          };
        }
        return {
          rows: [...state.orders.values()].map((row) => ({
            record: structuredClone(row.record),
            aggregate_version: row.aggregateVersion,
          })),
        };
      }

      if (normalized.startsWith("UPDATE ops.phase1_owned_orders SET")) {
        if (onOrderUpdateBeforeCas) {
          const hook = onOrderUpdateBeforeCas;
          onOrderUpdateBeforeCas = null;
          await hook();
        }
        const orderId = String(params[0]);
        const record = JSON.parse(String(params[13])) as OwnedOrderRecord;
        const expectedVersion = Number(params[14]);
        const existing = state.orders.get(orderId);
        if (
          forceCasConflictOnce ||
          !existing ||
          existing.aggregateVersion !== expectedVersion
        ) {
          forceCasConflictOnce = false;
          return { rows: [] };
        }
        const nextVersion = expectedVersion + 1;
        state.orders.set(orderId, {
          record: { ...structuredClone(record), aggregateVersion: nextVersion },
          aggregateVersion: nextVersion,
        });
        return { rows: [{ aggregate_version: nextVersion }] };
      }

      if (normalized.startsWith("INSERT INTO ops.phase1_owned_orders")) {
        const orderId = String(params[0]);
        const record = JSON.parse(String(params[14])) as OwnedOrderRecord;
        const nextVersion =
          record.aggregateVersion ??
          state.orders.get(orderId)?.aggregateVersion ??
          1;
        state.orders.set(orderId, {
          record: { ...structuredClone(record), aggregateVersion: nextVersion },
          aggregateVersion: nextVersion,
        });
        return { rows: [{ aggregate_version: nextVersion }] };
      }

      if (normalized.includes("FROM ops.phase1_dispatch_assignments")) {
        if (normalized.includes("SELECT count(*)")) {
          const orderId = String(params[0]);
          const count = [...state.dispatchAssignments.values()].filter(
            (row) => row.orderId === orderId,
          ).length;
          return { rows: [{ count: String(count) }] };
        }
        if (
          normalized.includes(
            "WHERE assignment_id = ( SELECT assignment_id FROM ops.phase1_driver_tasks WHERE task_id = $1 )",
          )
        ) {
          const task = state.driverTasks.get(String(params[0]));
          const assignment = task
            ? state.dispatchAssignments.get(task.assignmentId)
            : undefined;
          return {
            rows: assignment ? [{ record: structuredClone(assignment) }] : [],
          };
        }
        if (normalized.includes("WHERE assignment_id = $1")) {
          const assignment = state.dispatchAssignments.get(String(params[0]));
          return {
            rows: assignment ? [{ record: structuredClone(assignment) }] : [],
          };
        }
        if (
          normalized.includes(
            "WHERE order_id = $1 AND status IN ('assigned', 'accepted')",
          )
        ) {
          const orderId = String(params[0]);
          const rows = [...state.dispatchAssignments.values()]
            .filter(
              (row) =>
                row.orderId === orderId &&
                (row.status === "assigned" || row.status === "accepted"),
            )
            .sort((a, b) => a.assignmentId.localeCompare(b.assignmentId));
          return {
            rows: rows.map((row) => ({
              assignment_id: row.assignmentId,
              record: structuredClone(row),
            })),
          };
        }
        return {
          rows: [...state.dispatchAssignments.values()].map((row) => ({
            record: structuredClone(row),
          })),
        };
      }

      if (
        normalized.startsWith("INSERT INTO ops.phase1_dispatch_assignments")
      ) {
        const assignment = JSON.parse(
          String(params[7]),
        ) as DispatchAssignmentRecord;
        state.dispatchAssignments.set(
          assignment.assignmentId,
          structuredClone(assignment),
        );
        return { rows: [] };
      }

      if (normalized.includes("FROM ops.phase1_driver_tasks")) {
        if (normalized.includes("WHERE assignment_id = $1")) {
          const assignmentId = String(params[0]);
          const rows = [...state.driverTasks.values()]
            .filter((row) => row.assignmentId === assignmentId)
            .sort((a, b) => a.taskId.localeCompare(b.taskId));
          return {
            rows: rows.map((row) => ({ record: structuredClone(row) })),
          };
        }
        if (normalized.includes("WHERE task_id = $1")) {
          const task = state.driverTasks.get(String(params[0]));
          return { rows: task ? [{ record: structuredClone(task) }] : [] };
        }
        if (normalized.includes("WHERE order_id = $1")) {
          const orderId = String(params[0]);
          return {
            rows: [...state.driverTasks.values()]
              .filter((row) => row.orderId === orderId)
              .map((row) => ({ record: structuredClone(row) })),
          };
        }
        return {
          rows: [...state.driverTasks.values()].map((row) => ({
            record: structuredClone(row),
          })),
        };
      }

      if (normalized.startsWith("INSERT INTO ops.phase1_driver_tasks")) {
        const task = JSON.parse(String(params[7])) as DriverTaskRecord;
        state.driverTasks.set(task.taskId, structuredClone(task));
        return { rows: [] };
      }

      if (normalized.includes("FROM ops.phase1_dispatch_jobs")) {
        if (normalized.includes("WHERE dispatch_job_id = $1")) {
          const job = state.dispatchJobs.get(String(params[0]));
          return { rows: job ? [{ record: structuredClone(job) }] : [] };
        }
        if (normalized.includes("WHERE order_id = $1 AND status <> 'closed'")) {
          const orderId = String(params[0]);
          const rows = [...state.dispatchJobs.values()]
            .filter((row) => row.orderId === orderId && row.status !== "closed")
            .sort((a, b) => a.dispatchJobId.localeCompare(b.dispatchJobId));
          return {
            rows: rows.map((row) => ({
              dispatch_job_id: row.dispatchJobId,
              record: structuredClone(row),
            })),
          };
        }
        return {
          rows: [...state.dispatchJobs.values()].map((row) => ({
            record: structuredClone(row),
          })),
        };
      }

      if (normalized.startsWith("INSERT INTO ops.phase1_dispatch_jobs")) {
        const job = JSON.parse(String(params[5])) as DispatchJobRecord;
        state.dispatchJobs.set(job.dispatchJobId, structuredClone(job));
        return { rows: [] };
      }

      if (normalized.startsWith("INSERT INTO ops.phase1_dispatch_trace_logs")) {
        state.traceLogs.push({
          traceId: String(params[0]),
          orderId: String(params[1]),
          eventType: String(params[2]),
          record: JSON.parse(String(params[4])),
        });
        return { rows: [] };
      }

      if (
        normalized.startsWith("INSERT INTO ops.dispatch_resource_reservations")
      ) {
        const resourceType = String(params[0]);
        const resourceId = String(params[1]);
        const orderId = String(params[2]);
        const assignmentId = String(params[3]);
        const key = `${resourceType}:${resourceId}:${assignmentId}`;
        const row = {
          resourceType,
          resourceId,
          orderId,
          assignmentId,
          status: "held",
          version: 1,
        };
        state.reservations.set(key, row);
        return {
          rows: [
            {
              reservation_id: key,
              resource_type: resourceType,
              resource_id: resourceId,
              order_id: orderId,
              assignment_id: assignmentId,
              reservation_group_id: String(params[4]),
              status: "held",
              expires_at: params[5] ?? null,
              version: 1,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
        };
      }

      if (normalized.startsWith("UPDATE ops.dispatch_resource_reservations")) {
        const assignmentId = String(params[0]);
        let count = 0;
        for (const row of state.reservations.values()) {
          if (row.assignmentId === assignmentId) {
            row.status = normalized.includes("'occupied'")
              ? "occupied"
              : "released";
            row.version += 1;
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }

      if (
        normalized.includes(
          "FROM mobility.phase1_order_partner_notification_routes",
        ) ||
        normalized.includes("FROM ops.phase1_dispatch_trace_logs") ||
        normalized.includes("FROM ops.phase1_dispatch_attempts") ||
        normalized.includes(
          "FROM ops.passenger_dispatch_disclosure_snapshots",
        ) ||
        normalized.includes("FROM ops.consumer_notification_outbox")
      ) {
        return { rows: [] };
      }

      if (
        normalized.startsWith("INSERT INTO ops.consumer_notification_outbox")
      ) {
        state.outbox.push(params);
        return { rows: [] };
      }

      return { rows: [] };
    };

    const db = {
      isEnabled: () => true,
      query: async (sql: string, params?: unknown[]) =>
        executeSql(committed, sql, params),
      connect: async () => {
        if (onDriverBundleLoad) {
          const hook = onDriverBundleLoad;
          onDriverBundleLoad = null;
          await hook();
        }
        let txState: StoredState | null = null;
        return {
          query: async (sql: string, params?: unknown[]) => {
            const normalized = sql.replace(/\s+/g, " ").trim();
            if (normalized === "BEGIN") {
              txState = cloneState(committed);
              sqlLog.push("BEGIN");
              return { rows: [] };
            }
            if (normalized === "COMMIT") {
              if (failNextCommit) {
                failNextCommit = false;
                throw new Error("SIM route commit rejected");
              }
              if (txState) committed = txState;
              txState = null;
              sqlLog.push("COMMIT");
              return { rows: [] };
            }
            if (normalized === "ROLLBACK") {
              txState = null;
              sqlLog.push("ROLLBACK");
              return { rows: [] };
            }
            return executeSql(txState ?? committed, sql, params);
          },
          release: () => undefined,
        };
      },
    };

    return {
      db,
      sqlLog,
      snapshot: () => cloneState(committed),
      mutateCommittedTask: (
        taskId: string,
        mutate: (task: DriverTaskRecord) => void,
      ) => {
        const task = committed.driverTasks.get(taskId);
        if (!task) throw new Error(`Missing committed task ${taskId}`);
        mutate(task);
      },
      mutateCommittedOrder: (
        orderId: string,
        mutate: (order: OwnedOrderRecord) => void,
      ) => {
        const entry = committed.orders.get(orderId);
        if (!entry) throw new Error(`Missing committed order ${orderId}`);
        mutate(entry.record);
      },
      failNextCommit: () => {
        failNextCommit = true;
      },
      forceCasConflictOnce: () => {
        forceCasConflictOnce = true;
      },
      setOnDriverBundleLoad: (hook: (() => Promise<void>) | null) => {
        onDriverBundleLoad = hook;
      },
    };
  }

  async function createAssignedTravelFixture(useRepository: boolean) {
    const fakeDb = useRepository ? createFakePostgresDb() : null;
    const repository = fakeDb
      ? new OwnedMobilityRepository(fakeDb.db as never)
      : undefined;
    const auditService = new AuditNotificationService();
    const callcenterService = new CallcenterService(auditService);
    const serviceProductService = new ServiceProductService(
      auditService,
      undefined,
    );
    serviceProductService.createServiceProduct({
      serviceProductType: "travel_agency_transfer",
      displayName: "Travel Agency Transfer",
      timing: "reservation",
      active: true,
      allowedLicenseTypes: ["business_vehicle"],
      defaultBillingMode: "partner_settlement",
      defaultProofRequirements: ["photo"],
    } as never);
    const regulatoryRegistryService = new RegulatoryRegistryService(
      new OpsDispatchEventsService(new EventEmitter() as never),
      auditService,
      new DriverProfileService(auditService),
    );
    const vehicleEligibilityService = new VehicleEligibilityService(
      regulatoryRegistryService,
      undefined,
      undefined,
      serviceProductService,
    );
    const taskEventsService = new OwnedMobilityTaskEventsService(
      new EventEmitter() as never,
    );
    const service = new OwnedMobilityService(
      regulatoryRegistryService,
      auditService,
      callcenterService,
      taskEventsService,
      new OpsDispatchEventsService(new EventEmitter() as never),
      repository,
      undefined,
      vehicleEligibilityService,
      serviceProductService,
      undefined, // eventEmitter
      undefined, // runtimeEligibilityEvaluator
      undefined, // sandboxFallbackCostPolicyResolver
      undefined, // sandboxDispatchGateService
      undefined, // serviceAreaService
      undefined, // fareAnomalyService
      undefined, // idempotencyService
      undefined, // voiceBookingRepository
      undefined, // autonomousDispatchExecutor
      undefined, // platformPresenceService
      undefined, // partnerUserIdentityLinkRepository
      undefined, // receiptFleetRepository
      undefined, // receiptRegistryRepository
      undefined, // receiptPaymentMethods
      undefined, // tenantMaskedCallPort
      createEnterpriseGeoServiceStub(),
      createEnterpriseFareRepositoryStub(),
    );
    const controller = new OwnedMobilityController(service, {} as never);

    const stop = { address: "SIM repeated stop", lat: 25.04, lng: 121.51 };
    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "travel_agency_transfer",
        pickup: { address: "SIM pickup", lat: 25.01, lng: 121.5 },
        dropoff: { address: "SIM dropoff", lat: 25.06, lng: 121.55 },
        passenger: { name: "SIM Rider", phone: "0900000000" },
        reservationWindowStart: defaultReservationWindowStart(4),
        reservationWindowEnd: defaultReservationWindowEnd(5),
        partnerBookingDetails: {
          subtype: "travel_agency_transfer",
          groupCode: "SIM-ROUTE-REV",
          groupSize: 1,
          itineraryLink: "https://travel.example.test/route-rev",
          rosterPassengers: ["SIM Rider"],
          meetingPoint: "SIM pickup",
          routeStops: [stop, { ...stop }],
        },
      },
      ROUTE_TENANT,
    );
    const dispatchJob = await service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = await service.assignDispatch({
      dispatchJobId: dispatchJob.dispatchJobId,
      vehicleId: "veh-demo-004",
      driverId: "drv-demo-004",
    });
    const driverIdentity: BootstrapRequestIdentity = {
      ...DRIVER_IDENTITY,
      actorId: "drv-demo-004",
    };

    return {
      service,
      controller,
      repository,
      fakeDb,
      taskEventsService,
      booking,
      dispatchJob,
      assignment,
      driverId: "drv-demo-004",
      vehicleId: "veh-demo-004",
      driverIdentity,
      taskId: assignment.taskId,
    };
  }

  async function beginOnTrip(
    f: Awaited<ReturnType<typeof createAssignedTravelFixture>>,
  ) {
    await f.service.acceptDriverTask(f.taskId, { acceptedAt: routeTime(0) });
    await f.service.departDriverTask(f.taskId, { departedAt: routeTime(1) });
    await f.service.arrivedPickup(f.taskId, { arrivedAt: routeTime(2) });
    await f.service.startDriverTask(f.taskId, { startedAt: routeTime(3) });
  }

  async function completeRemainingStops(
    f: Awaited<ReturnType<typeof createAssignedTravelFixture>>,
  ) {
    for (const sequence of [1, 2]) {
      await f.service.arrivedPickup(f.taskId, {
        waypointSequence: sequence,
        arrivedAt: routeTime(4 + (sequence - 1) * 2),
      });
      await f.service.departDriverTask(f.taskId, {
        waypointSequence: sequence,
        departedAt: routeTime(5 + (sequence - 1) * 2),
      });
    }
    await f.service.arrivedPickup(f.taskId, {
      waypointSequence: 3,
      arrivedAt: routeTime(8),
    });
    return f.service.completeDriverTask(f.taskId, {
      completedAt: routeTime(10),
      actualDistanceKm: 5.5,
      actualDurationSec: 420,
      proof: { photos: [SAMPLE_PROOF_PHOTO] },
    });
  }

  for (const mode of ["memory", "repository"] as const) {
    it(`reads back matching routeRevision and full routeHistory from Driver list/get task and order readback after normal edit (${mode})`, async () => {
      const f = await createAssignedTravelFixture(mode === "repository");
      await beginOnTrip(f);
      const beforeTask = await f.service.getDriverTaskForRead(f.taskId);
      const beforeOrder = await f.service.getOrderForRead(f.booking.orderId);
      // Unedited assigned travel trips must preserve the exact legacy waypoint shape
      // (no per-waypoint `routeRevision`, and no revision/history fields) until an
      // ordinary booking route edit changes the route.
      expect(beforeTask.routeProvided).toBe(true);
      expect(beforeTask.routeRevision).toBeUndefined();
      expect(beforeTask.routeHistory).toBeUndefined();
      expect(beforeOrder.routeRevision).toBeUndefined();
      expect(beforeOrder.routeHistory).toBeUndefined();
      expect(
        beforeTask.waypoints.every(
          (point) =>
            !Object.prototype.hasOwnProperty.call(point, "routeRevision"),
        ),
      ).toBe(true);
      const beforePickup = structuredClone(beforeTask.waypoints[0]!);

      const newPickup = {
        address: "SIM revised pickup after visit",
        lat: 25.025,
        lng: 121.525,
      };
      const newDropoff = {
        address: "SIM revised final dropoff",
        lat: 25.085,
        lng: 121.585,
      };
      await f.service.updateTenantBooking(ROUTE_TENANT, f.booking.bookingId, {
        pickup: newPickup,
        dropoff: newDropoff,
      });

      const listResponse = await f.controller.listDriverTasks(
        f.driverIdentity,
        undefined,
        f.booking.orderId,
      );
      const listedTask = listResponse.data.items.find(
        (item) => item.taskId === f.taskId,
      );
      const taskResponse = await f.controller.getDriverTask(
        f.taskId,
        f.driverIdentity,
      );
      const orderResponse = await f.controller.getDriverTaskOrder(
        f.taskId,
        f.driverIdentity,
      );

      expect(listedTask).toBeDefined();
      expect(listedTask?.routeRevision).toBe(2);
      expect(taskResponse.data.routeRevision).toBe(2);
      expect(orderResponse.data.routeRevision).toBe(2);
      expect(listedTask?.routeHistory).toEqual(taskResponse.data.routeHistory);
      expect(orderResponse.data.routeHistory).toEqual(
        taskResponse.data.routeHistory,
      );
      expect(taskResponse.data.routeHistory).toHaveLength(2);
      expect(taskResponse.data.routeHistory?.[0]?.revision).toBe(1);
      expect(taskResponse.data.routeHistory?.[1]?.revision).toBe(2);
      expect(taskResponse.data.routeHistory?.[1]?.waypoints[0]).toMatchObject(
        newPickup,
      );
      expect(taskResponse.data.routeHistory?.[1]?.waypoints[3]).toMatchObject(
        newDropoff,
      );
      expect(orderResponse.data.pickup).toMatchObject(newPickup);
      expect(orderResponse.data.dropoff).toMatchObject(newDropoff);

      // Visited pickup keeps its immutable rev-1 geometry & timestamps; future stops are at rev 2.
      expect(taskResponse.data.waypoints[0]).toEqual({
        ...beforePickup,
        routeRevision: 1,
      });
      expect(taskResponse.data.waypoints.map((p) => p.routeRevision)).toEqual([
        1, 2, 2, 2,
      ]);
      expect(taskResponse.data.waypoints[3]).toMatchObject(newDropoff);

      // Actual Driver navigation reader reconciles the live API task + order readback cleanly.
      const navModel = buildDriverTripNavigationModel({
        task: taskResponse.data,
        order: orderResponse.data,
      });
      expect(navModel.waypointProgress).toMatchObject({
        required: true,
        complete: false,
        unavailable: false,
        next: { sequence: 1, action: "arrived" },
      });
      expect(navModel.stops.pickup.address).toBe("SIM pickup");
      expect(navModel.stops.dropoff.address).toBe(newDropoff.address);

      // Caller mutation of returned JSON cannot corrupt stored history.
      taskResponse.data.routeHistory![0]!.waypoints[0]!.address =
        "SIM caller mutation";
      orderResponse.data.routeHistory![0]!.waypoints[0]!.address =
        "SIM caller mutation";
      expect(
        (await f.service.getDriverTaskForRead(f.taskId)).routeHistory?.[0]
          ?.waypoints[0]?.address,
      ).toBe("SIM pickup");
      expect(
        (await f.service.getOrderForRead(f.booking.orderId)).routeHistory?.[0]
          ?.waypoints[0]?.address,
      ).toBe("SIM pickup");

      // Normal no-op / repeated identical edit or notes-only edit must not bump revision or duplicate history.
      await f.service.updateTenantBooking(ROUTE_TENANT, f.booking.bookingId, {
        pickup: newPickup,
        dropoff: newDropoff,
      });
      await f.service.updateTenantBooking(ROUTE_TENANT, f.booking.bookingId, {
        notes: "SIM notes-only follow-up",
      });
      const afterNoopTask = await f.service.getDriverTaskForRead(f.taskId);
      const afterNoopOrder = await f.service.getOrderForRead(f.booking.orderId);
      expect(afterNoopTask.routeRevision).toBe(2);
      expect(afterNoopTask.routeHistory).toHaveLength(2);
      expect(afterNoopOrder.routeRevision).toBe(2);
      expect(afterNoopOrder.routeHistory).toHaveLength(2);

      // Same trip completes cleanly through the updated destination.
      const completed = await completeRemainingStops(f);
      expect(completed.status).toBe("completed");
      expect(completed.waypoints[0]).toEqual({
        ...beforePickup,
        routeRevision: 1,
      });
      expect(completed.waypoints[3]).toMatchObject({
        ...newDropoff,
        routeRevision: 2,
      });
    });
  }

  it("enforces assignment->task->job->order lock order, order CAS, atomic rollback, and clean retry", async () => {
    const f = await createAssignedTravelFixture(true);
    const fakeDb = f.fakeDb!;
    await beginOnTrip(f);

    const beforeTask = await f.service.getDriverTaskForRead(f.taskId);
    const beforeOrder = await f.service.getOrderForRead(f.booking.orderId);
    const beforeDurable = fakeDb.snapshot();
    const publishSpy = vi.spyOn(f.taskEventsService, "publishTaskUpdated");

    // 1. Failed commit rolls back both order CAS and task update atomically with zero notifications.
    fakeDb.failNextCommit();
    await expect(
      f.service.updateTenantBooking(ROUTE_TENANT, f.booking.bookingId, {
        dropoff: {
          address: "SIM rolled-back destination",
          lat: 25.09,
          lng: 121.59,
        },
      }),
    ).rejects.toThrow("SIM route commit rejected");
    expect(publishSpy).not.toHaveBeenCalled();
    expect(fakeDb.snapshot().orders.get(f.booking.orderId)).toEqual(
      beforeDurable.orders.get(f.booking.orderId),
    );
    expect(fakeDb.snapshot().driverTasks.get(f.taskId)).toEqual(
      beforeDurable.driverTasks.get(f.taskId),
    );
    expect(await f.service.getDriverTaskForRead(f.taskId)).toEqual(beforeTask);
    expect(await f.service.getOrderForRead(f.booking.orderId)).toEqual(
      beforeOrder,
    );

    // 2. CAS version conflict rolls back atomically without writing the driver task.
    fakeDb.forceCasConflictOnce();
    await expect(
      f.service.updateTenantBooking(ROUTE_TENANT, f.booking.bookingId, {
        dropoff: {
          address: "SIM cas-conflict destination",
          lat: 25.091,
          lng: 121.591,
        },
      }),
    ).rejects.toThrow(/version/i);
    expect(publishSpy).not.toHaveBeenCalled();
    expect(
      fakeDb.snapshot().driverTasks.get(f.taskId)?.routeRevision,
    ).toBeUndefined();
    expect(
      fakeDb.snapshot().orders.get(f.booking.orderId)?.record.routeRevision,
    ).toBeUndefined();

    // 3. Clean retry succeeds in one transaction with exact assignment -> task -> job -> order lock order.
    fakeDb.sqlLog.length = 0;
    const retryDropoff = {
      address: "SIM committed retry destination",
      lat: 25.092,
      lng: 121.592,
    };
    await f.service.updateTenantBooking(ROUTE_TENANT, f.booking.bookingId, {
      dropoff: retryDropoff,
    });

    const txStart = fakeDb.sqlLog.indexOf("BEGIN");
    const txEnd = fakeDb.sqlLog.indexOf("COMMIT", txStart);
    expect(txStart).toBeGreaterThanOrEqual(0);
    expect(txEnd).toBeGreaterThan(txStart);
    const txSql = fakeDb.sqlLog.slice(txStart + 1, txEnd);
    const assignmentLockIdx = txSql.findIndex(
      (s) =>
        s.includes("FROM ops.phase1_dispatch_assignments") &&
        s.includes("FOR UPDATE"),
    );
    const taskLockIdx = txSql.findIndex(
      (s) =>
        s.includes("FROM ops.phase1_driver_tasks") && s.includes("FOR UPDATE"),
    );
    const jobLockIdx = txSql.findIndex(
      (s) =>
        s.includes("FROM ops.phase1_dispatch_jobs") && s.includes("FOR UPDATE"),
    );
    const orderLockIdx = txSql.findIndex(
      (s) =>
        s.includes("FROM ops.phase1_owned_orders") && s.includes("FOR UPDATE"),
    );
    const casUpdateIdx = txSql.findIndex(
      (s) =>
        s.startsWith("UPDATE ops.phase1_owned_orders SET") &&
        s.includes("AND aggregate_version = $15"),
    );
    const taskUpsertIdx = txSql.findIndex((s) =>
      s.startsWith("INSERT INTO ops.phase1_driver_tasks"),
    );

    expect(assignmentLockIdx).toBeGreaterThanOrEqual(0);
    expect(taskLockIdx).toBeGreaterThan(assignmentLockIdx);
    expect(jobLockIdx).toBeGreaterThan(taskLockIdx);
    expect(orderLockIdx).toBeGreaterThan(jobLockIdx);
    expect(casUpdateIdx).toBeGreaterThan(orderLockIdx);
    expect(taskUpsertIdx).toBeGreaterThan(casUpdateIdx);

    expect(publishSpy).toHaveBeenCalledTimes(1);
    const afterTask = await f.service.getDriverTaskForRead(f.taskId);
    const afterOrder = await f.service.getOrderForRead(f.booking.orderId);
    expect(afterTask.routeRevision).toBe(2);
    expect(afterOrder.routeRevision).toBe(2);
    expect(afterTask.routeHistory).toEqual(afterOrder.routeHistory);
    expect(afterTask.routeHistory).toHaveLength(2);
    publishSpy.mockRestore();
  });

  it("bootstraps legacy unversioned records, handles text-only unlocated recovery, rejects malformed history, and preserves reassign/cancellation/window limits", async () => {
    // A. Legacy persisted task & order without routeRevision/routeHistory
    const legacy = await createAssignedTravelFixture(true);
    legacy.fakeDb!.mutateCommittedTask(legacy.taskId, (task) => {
      delete task.routeRevision;
      delete task.routeHistory;
      for (const point of task.waypoints) delete point.routeRevision;
    });
    legacy.fakeDb!.mutateCommittedOrder(legacy.booking.orderId, (order) => {
      delete order.routeRevision;
      delete order.routeHistory;
    });
    await legacy.service.updateTenantBooking(
      ROUTE_TENANT,
      legacy.booking.bookingId,
      {
        pickup: {
          address: "SIM legacy upgraded pickup",
          lat: 25.02,
          lng: 121.52,
        },
      },
    );
    const upgradedTask = await legacy.service.getDriverTaskForRead(
      legacy.taskId,
    );
    const upgradedOrder = await legacy.service.getOrderForRead(
      legacy.booking.orderId,
    );
    expect(upgradedTask.routeRevision).toBe(2);
    expect(upgradedOrder.routeRevision).toBe(2);
    expect(upgradedTask.routeHistory).toEqual(upgradedOrder.routeHistory);
    expect(upgradedTask.routeHistory).toHaveLength(2);
    await beginOnTrip(legacy);
    expect((await completeRemainingStops(legacy)).status).toBe("completed");
    // Completed booking remains non-modifiable.
    await expect(
      legacy.service.updateTenantBooking(
        ROUTE_TENANT,
        legacy.booking.bookingId,
        { dropoff: { address: "SIM too late", lat: 25.1, lng: 121.6 } },
      ),
    ).rejects.toMatchObject({ code: "ORDER_NOT_MODIFIABLE" });

    // B. Text-only edit (missing coordinates) does not invent geometry, then recovers cleanly
    const textEdit = await createAssignedTravelFixture(true);
    await beginOnTrip(textEdit);
    const beforeTextEdit = await textEdit.service.getDriverTaskForRead(
      textEdit.taskId,
    );
    await textEdit.service.updateTenantBooking(
      ROUTE_TENANT,
      textEdit.booking.bookingId,
      { dropoff: { address: "SIM unresolved destination" } },
    );
    const unlocatedTask = await textEdit.service.getDriverTaskForRead(
      textEdit.taskId,
    );
    const unlocatedOrder = await textEdit.service.getOrderForRead(
      textEdit.booking.orderId,
    );
    expect(unlocatedTask.routeProvided).toBe(false);
    expect(unlocatedTask.routeRevision).toBe(1);
    expect(unlocatedTask.routeHistory).toEqual([
      {
        revision: 1,
        waypoints: beforeTextEdit.waypoints.map(
          ({ sequence, label, address, lat, lng }) => ({
            sequence,
            label,
            address,
            lat,
            lng,
          }),
        ),
      },
    ]);
    expect(unlocatedOrder.routeRevision).toBe(1);
    expect(unlocatedOrder.routeHistory).toEqual(unlocatedTask.routeHistory);
    await textEdit.service.updateTenantBooking(
      ROUTE_TENANT,
      textEdit.booking.bookingId,
      {
        dropoff: {
          address: "SIM located destination",
          lat: 25.075,
          lng: 121.575,
        },
      },
    );
    const recoveredTask = await textEdit.service.getDriverTaskForRead(
      textEdit.taskId,
    );
    expect(recoveredTask.routeProvided).toBe(true);
    expect(recoveredTask.routeRevision).toBe(2);
    expect(recoveredTask.waypoints[0]).toEqual({
      ...beforeTextEdit.waypoints[0]!,
      routeRevision: 1,
    });
    expect(recoveredTask.waypoints[3]).toMatchObject({
      address: "SIM located destination",
      lat: 25.075,
      lng: 121.575,
      routeRevision: 2,
    });
    expect((await completeRemainingStops(textEdit)).status).toBe("completed");

    // C. Malformed history fails closed without overwriting stored rows
    const corrupt = await createAssignedTravelFixture(true);
    corrupt.fakeDb!.mutateCommittedTask(corrupt.taskId, (task) => {
      task.routeRevision = 2;
      delete task.routeHistory;
    });
    const corruptBefore = corrupt.fakeDb!.snapshot();
    await expect(
      corrupt.service.updateTenantBooking(
        ROUTE_TENANT,
        corrupt.booking.bookingId,
        { pickup: { address: "SIM should reject", lat: 25.03, lng: 121.53 } },
      ),
    ).rejects.toMatchObject({
      code: "TRAVEL_WAYPOINTS_RECONCILIATION_REQUIRED",
    });
    expect(corrupt.fakeDb!.snapshot().driverTasks.get(corrupt.taskId)).toEqual(
      corruptBefore.driverTasks.get(corrupt.taskId),
    );

    // C2. Order-side stale/partial history on an unversioned task also fails closed
    const orderMismatch = await createAssignedTravelFixture(true);
    orderMismatch.fakeDb!.mutateCommittedOrder(
      orderMismatch.booking.orderId,
      (order) => {
        order.routeRevision = 2;
      },
    );
    await expect(
      orderMismatch.service.updateTenantBooking(
        ROUTE_TENANT,
        orderMismatch.booking.bookingId,
        {
          pickup: { address: "SIM order mismatch", lat: 25.031, lng: 121.531 },
        },
      ),
    ).rejects.toMatchObject({
      code: "TRAVEL_WAYPOINTS_RECONCILIATION_REQUIRED",
    });

    // D. Reassign keeps superseded task history untouched while new task & order start clean and unversioned with current route
    const reassign = await createAssignedTravelFixture(true);
    const editedPickup = {
      address: "SIM reassigned current pickup",
      lat: 25.022,
      lng: 121.522,
    };
    await reassign.service.updateTenantBooking(
      ROUTE_TENANT,
      reassign.booking.bookingId,
      { pickup: editedPickup },
    );
    const oldTask = await reassign.service.getDriverTaskForRead(
      reassign.taskId,
    );
    const replacement = await reassign.service.reassignDispatch({
      dispatchJobId: oldTask.dispatchJobId,
      driverId: reassign.driverId,
      vehicleId: reassign.vehicleId,
      reasonCode: "SIM route reassign",
    });
    const newTask = await reassign.service.getDriverTaskForRead(
      replacement.taskId,
    );
    const supersededTask = await reassign.service.getDriverTaskForRead(
      reassign.taskId,
    );
    const reassignedOrder = await reassign.service.getOrderForRead(
      reassign.booking.orderId,
    );
    expect(newTask.routeProvided).toBe(true);
    expect(newTask.routeRevision).toBeUndefined();
    expect(newTask.routeHistory).toBeUndefined();
    expect(newTask.waypoints[0]).toMatchObject(editedPickup);
    expect(
      Object.prototype.hasOwnProperty.call(
        newTask.waypoints[0],
        "routeRevision",
      ),
    ).toBe(false);
    expect(reassignedOrder.routeRevision).toBeUndefined();
    expect(reassignedOrder.routeHistory).toBeUndefined();
    expect(
      buildDriverTripNavigationModel({
        task: newTask,
        order: reassignedOrder,
      }).waypointProgress.unavailable,
    ).toBe(false);
    expect(supersededTask.status).toBe("cancelled");
    expect(supersededTask.routeRevision).toBe(2);
    expect(supersededTask.routeHistory).toEqual(oldTask.routeHistory);
    // Editing after reassignment cleanly versions the new task + order pair from its own rev 1 -> rev 2.
    await reassign.service.updateTenantBooking(
      ROUTE_TENANT,
      reassign.booking.bookingId,
      {
        dropoff: {
          address: "SIM post-reassign dropoff",
          lat: 25.084,
          lng: 121.584,
        },
      },
    );
    const postReassignTask = await reassign.service.getDriverTaskForRead(
      replacement.taskId,
    );
    const postReassignOrder = await reassign.service.getOrderForRead(
      reassign.booking.orderId,
    );
    expect(postReassignTask.routeRevision).toBe(2);
    expect(postReassignOrder.routeRevision).toBe(2);
    expect(postReassignTask.routeHistory).toEqual(
      postReassignOrder.routeHistory,
    );
    expect(postReassignTask.routeHistory?.[0]?.waypoints[0]).toMatchObject(
      editedPickup,
    );

    // E. Legacy unlocated unvisited task initializes cleanly at rev 1 without fabricating past visits
    const legacyUnlocated = await createAssignedTravelFixture(true);
    legacyUnlocated.fakeDb!.mutateCommittedTask(
      legacyUnlocated.taskId,
      (task) => {
        task.routeProvided = false;
        delete task.routeRevision;
        delete task.routeHistory;
        for (const point of task.waypoints) {
          delete point.routeRevision;
          point.lat = null;
          point.lng = null;
        }
      },
    );
    legacyUnlocated.fakeDb!.mutateCommittedOrder(
      legacyUnlocated.booking.orderId,
      (order) => {
        delete order.routeRevision;
        delete order.routeHistory;
      },
    );
    await legacyUnlocated.service.updateTenantBooking(
      ROUTE_TENANT,
      legacyUnlocated.booking.bookingId,
      {
        pickup: {
          address: "SIM initialized legacy pickup",
          lat: 25.024,
          lng: 121.524,
        },
      },
    );
    const initializedTask = await legacyUnlocated.service.getDriverTaskForRead(
      legacyUnlocated.taskId,
    );
    const initializedOrder = await legacyUnlocated.service.getOrderForRead(
      legacyUnlocated.booking.orderId,
    );
    expect(initializedTask).toMatchObject({
      routeProvided: true,
      routeRevision: 1,
    });
    expect(initializedOrder.routeRevision).toBe(1);
    expect(initializedOrder.routeHistory).toEqual(initializedTask.routeHistory);
    expect(
      initializedTask.waypoints.every(
        (point) =>
          point.arrivedAt === null &&
          point.departedAt === null &&
          point.routeRevision === 1,
      ),
    ).toBe(true);
    await beginOnTrip(legacyUnlocated);
    expect((await completeRemainingStops(legacyUnlocated)).status).toBe(
      "completed",
    );

    // F. Visited destination stays bound to its rev-1 geometry when edited before completion
    const visitedDrop = await createAssignedTravelFixture(true);
    await beginOnTrip(visitedDrop);
    for (const sequence of [1, 2]) {
      await visitedDrop.service.arrivedPickup(visitedDrop.taskId, {
        waypointSequence: sequence,
        arrivedAt: routeTime(4 + (sequence - 1) * 2),
      });
      await visitedDrop.service.departDriverTask(visitedDrop.taskId, {
        waypointSequence: sequence,
        departedAt: routeTime(5 + (sequence - 1) * 2),
      });
    }
    await visitedDrop.service.arrivedPickup(visitedDrop.taskId, {
      waypointSequence: 3,
      arrivedAt: routeTime(8),
    });
    const beforeDropEdit = await visitedDrop.service.getDriverTaskForRead(
      visitedDrop.taskId,
    );
    const lateDropoff = {
      address: "SIM late corrected dropoff",
      lat: 25.095,
      lng: 121.595,
    };
    await visitedDrop.service.updateTenantBooking(
      ROUTE_TENANT,
      visitedDrop.booking.bookingId,
      { dropoff: lateDropoff },
    );
    const afterDropEdit = await visitedDrop.service.getDriverTaskForRead(
      visitedDrop.taskId,
    );
    const afterDropOrder = await visitedDrop.service.getOrderForRead(
      visitedDrop.booking.orderId,
    );
    const expectedVisitedWaypoints = beforeDropEdit.waypoints.map((point) => ({
      ...point,
      routeRevision: 1,
    }));
    expect(afterDropEdit.waypoints).toEqual(expectedVisitedWaypoints);
    expect(afterDropEdit.routeRevision).toBe(2);
    expect(afterDropOrder.routeRevision).toBe(2);
    expect(afterDropEdit.routeHistory?.[1]?.waypoints[3]).toMatchObject(
      lateDropoff,
    );
    expect(afterDropOrder.routeHistory).toEqual(afterDropEdit.routeHistory);
    const completedLate = await visitedDrop.service.completeDriverTask(
      visitedDrop.taskId,
      {
        completedAt: routeTime(10),
        actualDistanceKm: 5.5,
        actualDurationSec: 420,
        proof: { photos: [SAMPLE_PROOF_PHOTO] },
      },
    );
    expect(completedLate.status).toBe("completed");
    expect(completedLate.waypoints).toEqual(expectedVisitedWaypoints);

    // G. Forwarded task is not locally rewritten on booking update
    const forwarded = await createAssignedTravelFixture(true);
    forwarded.fakeDb!.mutateCommittedTask(forwarded.taskId, (task) => {
      task.sourcePlatform = "SIM-external-platform";
    });
    const beforeForwarded = await forwarded.service.getDriverTaskForRead(
      forwarded.taskId,
    );
    await forwarded.service.updateTenantBooking(
      ROUTE_TENANT,
      forwarded.booking.bookingId,
      {
        dropoff: {
          address: "SIM ignored for forwarded",
          lat: 25.09,
          lng: 121.59,
        },
      },
    );
    const afterForwarded = await forwarded.service.getDriverTaskForRead(
      forwarded.taskId,
    );
    expect(afterForwarded.waypoints).toEqual(beforeForwarded.waypoints);
    expect(afterForwarded.routeRevision).toBe(beforeForwarded.routeRevision);
  });

  it("preserves a committed route edit when concurrent accept/depart/eta resumes after capturing a stale warm order", async () => {
    for (const phase of ["accept", "depart", "eta"] as const) {
      const f = await createAssignedTravelFixture(true);
      if (phase === "depart" || phase === "eta") {
        await f.service.acceptDriverTask(f.taskId, {
          acceptedAt: routeTime(0),
        });
      }
      const concurrentPickup = {
        address: `SIM concurrent ${phase} pickup`,
        lat: 25.028,
        lng: 121.528,
      };
      f.fakeDb!.setOnDriverBundleLoad(async () => {
        await f.service.updateTenantBooking(ROUTE_TENANT, f.booking.bookingId, {
          pickup: concurrentPickup,
        });
      });

      const sqlCountBeforePhase = f.fakeDb!.sqlLog.length;
      if (phase === "accept") {
        await f.service.acceptDriverTask(f.taskId, {
          acceptedAt: routeTime(0),
        });
      } else if (phase === "depart") {
        await f.service.departDriverTask(f.taskId, {
          departedAt: routeTime(1),
        });
      } else {
        await f.service.updateDriverTaskEta(f.taskId, 12);
      }
      const phaseSql = f.fakeDb!.sqlLog.slice(sqlCountBeforePhase);

      const persistedOrder = await f.service.getOrderForRead(f.booking.orderId);
      const persistedTask = await f.service.getDriverTaskForRead(f.taskId);
      expect(persistedOrder.pickup).toMatchObject(concurrentPickup);
      expect(persistedOrder.routeRevision).toBe(2);
      expect(persistedTask.routeRevision).toBe(2);
      expect(persistedTask.waypoints[0]).toMatchObject({
        ...concurrentPickup,
        routeRevision: 2,
      });
      expect(persistedTask.status).toBe(
        phase === "depart" ? "enroute_pickup" : "accepted",
      );
      if (phase === "eta") {
        expect(persistedOrder.etaSnapshot?.etaMinutes).toBe(12);
        const versionAfterEta = persistedOrder.aggregateVersion ?? 0;
        expect(versionAfterEta).toBeGreaterThanOrEqual(3);
        const casOrderUpdates = phaseSql.filter(
          (s) =>
            s.startsWith("UPDATE ops.phase1_owned_orders SET") &&
            s.includes("AND aggregate_version = $15"),
        );
        const unconditionalOrderUpserts = phaseSql.filter((s) =>
          s.startsWith("INSERT INTO ops.phase1_owned_orders"),
        );
        // Both concurrent booking edit and updateDriverTaskEta must persist via CAS UPDATE.
        expect(casOrderUpdates).toHaveLength(2);
        expect(unconditionalOrderUpserts).toHaveLength(0);
        // Verify subsequent CAS booking edit still succeeds after updateOrderWithCas ETA bump.
        await f.service.updateTenantBooking(ROUTE_TENANT, f.booking.bookingId, {
          dropoff: {
            address: "SIM post-eta CAS dropoff",
            lat: 25.051,
            lng: 121.551,
          },
        });
        const postEtaOrder = await f.service.getOrderForRead(f.booking.orderId);
        const postEtaTask = await f.service.getDriverTaskForRead(f.taskId);
        expect(postEtaOrder.routeRevision).toBe(3);
        expect(postEtaTask.routeRevision).toBe(3);
        expect(postEtaOrder.aggregateVersion).toBe(versionAfterEta + 1);
      }
    }
  });

  it("serializes concurrent in-memory waypoint visit and booking edit without losing the reported visit", async () => {
    const f = await createAssignedTravelFixture(false);
    await beginOnTrip(f);
    const [visitResult] = await Promise.all([
      f.service.arrivedPickup(f.taskId, {
        waypointSequence: 1,
        arrivedAt: routeTime(4),
      }),
      f.service.updateTenantBooking(ROUTE_TENANT, f.booking.bookingId, {
        dropoff: {
          address: "SIM concurrent in-memory dropoff",
          lat: 25.088,
          lng: 121.588,
        },
      }),
    ]);
    expect(visitResult.waypoints[1]?.arrivedAt).toBe(routeTime(4));
    const latestTask = await f.service.getDriverTaskForRead(f.taskId);
    const latestOrder = await f.service.getOrderForRead(f.booking.orderId);
    expect(latestTask.waypoints[1]?.arrivedAt).toBe(routeTime(4));
    expect(latestTask.waypoints[1]?.routeRevision).toBe(1);
    expect(latestTask.waypoints[3]).toMatchObject({
      address: "SIM concurrent in-memory dropoff",
      routeRevision: 2,
    });
    expect(latestTask.routeRevision).toBe(2);
    expect(latestOrder.routeRevision).toBe(2);
    expect(latestOrder.routeHistory).toEqual(latestTask.routeHistory);
  });
});
