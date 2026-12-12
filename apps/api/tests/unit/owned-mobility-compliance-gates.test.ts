import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import {
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
} from "../../../../tests/unit/enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";

function createService(options?: {
  tenantPartnerService?: Record<string, unknown>;
}) {
  const tenantPartnerService = options?.tenantPartnerService
    ? {
        previewBookingQuotaImpact: vi.fn(() => ({
          evaluationId: "quota-preview-test",
          periodKey: "2026-04",
          impacts: [],
          combinedTriggered: "none" as const,
        })),
        evaluateApprovalRules: vi.fn(() => ({
          evaluatedAt: "2026-04-29T00:00:00.000Z",
          matchedRules: [],
          outcome: {
            decision: "allow" as const,
            approvalRequired: false,
            blocked: false,
            warnings: [],
            reasonCodes: [],
          },
        })),
        reserveTenantQuota: vi.fn(() => undefined),
        ...options.tenantPartnerService,
      }
    : undefined;
  const regulatoryRegistryService = {
    prepareMatchingSuppressions: vi.fn(() => undefined),
    assertCurrentMatchingSuppressionClear: vi.fn(() => undefined),
    getEligibleCandidates: vi.fn(() => [
      {
        vehicleId: "vehicle-001",
        driverId: "driver-001",
        operatingArea: "taipei",
        serviceBuckets: ["business_dispatch"],
        etaMinutes: 6,
      },
    ]),
    getVehicleDispatchability: vi.fn(() => true),
    getDriverAvailability: vi.fn(() => true),
  };
  const callcenterService = new CallcenterService(
    new AuditNotificationService(),
  );
  const taskEventsService = {
    publishTaskAssigned: vi.fn(),
    publishTaskUpdated: vi.fn(),
    publishTaskCancelled: vi.fn(),
  };

  const __svc = new OwnedMobilityService(
    regulatoryRegistryService as never,
    new AuditNotificationService(),
    callcenterService,
    taskEventsService as never,
    undefined,
    undefined,
    tenantPartnerService as never,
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
  __svc.registerCallRecordingListeners();
  return __svc;
}

describe("OwnedMobilityService compliance gates", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks phone orders without recording linkage as dispatch-blocked", () => {
    const service = createService();

    const order = service.createCallCenterOrder({
      callId: "call-001",
      agentId: "ops-agent-001",
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Songshan Airport" },
      passenger: { name: "Rider", phone: "0912000000" },
    });

    const detail = service.getOrder(order.orderId);
    const recordingGate = detail.complianceGates?.find(
      (gate) => gate.gateType === "recording",
    );

    expect(recordingGate).toMatchObject({
      state: "blocked",
      blocking: true,
      evidenceState: "missing",
    });
    expect(recordingGate?.impacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "dispatch",
          effect: "blocked",
        }),
      ]),
    );
  });

  it("releases phone orders once recording callback binding arrives", () => {
    const regulatoryRegistryService = {
      getEligibleCandidates: vi.fn(() => []),
      getVehicleDispatchability: vi.fn(() => true),
      getDriverAvailability: vi.fn(() => true),
    };
    const auditNotificationService = new AuditNotificationService();
    const callcenterService = new CallcenterService(auditNotificationService);
    const taskEventsService = {
      publishTaskAssigned: vi.fn(),
      publishTaskUpdated: vi.fn(),
      publishTaskCancelled: vi.fn(),
    };
    const service = new OwnedMobilityService(
      regulatoryRegistryService as never,
      auditNotificationService,
      callcenterService,
      taskEventsService as never,
    );
    service.registerCallRecordingListeners();

    const order = service.createCallCenterOrder({
      callId: "call-ops-001",
      agentId: "ops-agent-001",
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Songshan Airport" },
      passenger: { name: "Rider", phone: "0912000000" },
    });

    expect(service.getOrder(order.orderId)).toMatchObject({
      status: "recording_pending",
      recordingId: null,
      complianceFlags: expect.arrayContaining(["recording_pending"]),
    });

    callcenterService.attachRecordingCallback("call-ops-001", {
      recordingId: "recording-demo-002",
      providerRecordingRef: "cti-ref-002",
      recordingUrl: "https://cti.example/recordings/recording-demo-002",
      agentId: "ops-agent-001",
    });

    expect(service.getOrder(order.orderId)).toMatchObject({
      status: "ready_for_dispatch",
      recordingId: "recording-demo-002",
      complianceFlags: expect.arrayContaining(["recording_bound"]),
    });
  });

  it("marks closed linked phone calls as recording-missing in dispatch state", () => {
    const regulatoryRegistryService = {
      getEligibleCandidates: vi.fn(() => []),
      getVehicleDispatchability: vi.fn(() => true),
      getDriverAvailability: vi.fn(() => true),
    };
    const auditNotificationService = new AuditNotificationService();
    const callcenterService = new CallcenterService(auditNotificationService);
    const taskEventsService = {
      publishTaskAssigned: vi.fn(),
      publishTaskUpdated: vi.fn(),
      publishTaskCancelled: vi.fn(),
    };
    const service = new OwnedMobilityService(
      regulatoryRegistryService as never,
      auditNotificationService,
      callcenterService,
      taskEventsService as never,
    );
    service.registerCallRecordingListeners();

    const session = callcenterService.openCallSession({
      callType: "booking",
      callerPhone: "0912333444",
      agentId: "ops-agent-002",
    });
    const order = service.createCallCenterOrder({
      callId: session.callId,
      agentId: "ops-agent-002",
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Songshan Airport" },
      passenger: { name: "Rider", phone: "0912000000" },
    });

    expect(service.getOrder(order.orderId)).toMatchObject({
      status: "recording_pending",
      complianceFlags: ["recording_pending"],
      queueFamily: "recording_gate_queue",
    });

    callcenterService.closeCallSession(session.callId);

    expect(service.getOrder(order.orderId)).toMatchObject({
      status: "recording_pending",
      recordingId: null,
      complianceFlags: ["recording_missing"],
      queueFamily: "recording_gate_queue",
      queueEntryReason: "recording_missing_for_dispatch",
    });
    expect(service.getOrder(order.orderId).complianceGates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gateType: "recording",
          evidenceState: "missing",
          nextAction: expect.stringContaining(
            "Call ended without a linked recording",
          ),
        }),
      ]),
    );
  });

  it("propagates late-linked closed sessions as recording-missing orders", () => {
    const regulatoryRegistryService = {
      getEligibleCandidates: vi.fn(() => []),
      getVehicleDispatchability: vi.fn(() => true),
      getDriverAvailability: vi.fn(() => true),
    };
    const auditNotificationService = new AuditNotificationService();
    const callcenterService = new CallcenterService(auditNotificationService);
    const taskEventsService = {
      publishTaskAssigned: vi.fn(),
      publishTaskUpdated: vi.fn(),
      publishTaskCancelled: vi.fn(),
    };
    const service = new OwnedMobilityService(
      regulatoryRegistryService as never,
      auditNotificationService,
      callcenterService,
      taskEventsService as never,
    );
    service.registerCallRecordingListeners();

    const session = callcenterService.openCallSession({
      callType: "booking",
      callerPhone: "0912444555",
      agentId: "ops-agent-003",
    });
    callcenterService.closeCallSession(session.callId);

    const order = service.createCallCenterOrder({
      callId: session.callId,
      agentId: "ops-agent-003",
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Songshan Airport" },
      passenger: { name: "Late Link Rider", phone: "0912444555" },
    });

    expect(service.getOrder(order.orderId)).toMatchObject({
      status: "recording_pending",
      recordingId: null,
      complianceFlags: ["recording_missing"],
      queueFamily: "recording_gate_queue",
      queueEntryReason: "recording_missing_for_dispatch",
    });
  });

  it("surfaces approved partner eligibility as a clear gate", async () => {
    const tenantPartnerService = {
      getPartnerEntry: vi.fn(() => ({
        tenantId: "tenant-demo-001",
        partnerId: "partner-bank-001",
        programId: "program-airport-001",
        entrySlug: "bank-airport-alpha",
        businessDispatchSubtype: "credit_card_airport_transfer",
        eligibilityMode: "bank_card_inline",
      })),
      getPartnerEligibilityVerification: vi.fn(() => ({
        eligibilityVerificationId: "elig-001",
        tenantId: "tenant-demo-001",
        partnerId: "partner-bank-001",
        partnerProgramId: "program-airport-001",
        partnerProgramCode: "AIRPORT",
        partnerEntrySlug: "bank-airport-alpha",
        bankCode: "812",
        cardProgramCode: "PLAT",
        businessDispatchSubtype: "credit_card_airport_transfer",
        verificationStatus: "eligible",
        decisionSource: "issuer_realtime",
        verificationReasonCode: "APPROVED",
        adapterCode: "issuer-inline",
        adapterVersion: "v1",
        contractSnapshot: null,
        attempts: [],
        manualFallback: {
          required: false,
          reasonCode: null,
          requestedAt: null,
          requestedBy: null,
          notes: null,
        },
        referenceTokenHash: "hash",
        benefitReference: "benefit-001",
        issuerAuthorizationRef: "issuer-auth-001",
        requestMetadata: {
          cardLast4: "1234",
          cardholderName: "Rider",
          flightNo: null,
          requestId: null,
        },
        verifiedAt: "2026-05-29T00:00:00.000Z",
        expiresAt: "2036-05-30T00:00:00.000Z",
        createdAt: "2026-05-29T00:00:00.000Z",
        updatedAt: "2026-05-29T00:00:00.000Z",
        auditMetadata: {
          source: "test",
          requestId: null,
          createdBy: "test",
          updatedBy: "test",
        },
      })),
      publishWebhookEvent: vi.fn(() => Promise.resolve()),
    };
    const service = createService({ tenantPartnerService });

    await service.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        direction: "dropoff",
        partnerEntrySlug: "bank-airport-alpha",
        eligibilityVerificationId: "elig-001",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        reservationWindowStart: "2026-04-29T10:00:00.000Z",
        reservationWindowEnd: "2026-04-29T11:00:00.000Z",
        passenger: { name: "Rider", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    const order = service.listOrders()[0];
    const eligibilityGate = order.complianceGates?.find(
      (gate) => gate.gateType === "eligibility",
    );

    expect(eligibilityGate).toMatchObject({
      state: "clear",
      evidenceState: "verified",
      overrideAllowed: true,
    });
  });

  it("shows proof-required trips as pending until driver submits evidence", async () => {
    const service = createService();

    await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        reservationWindowStart: "2026-04-29T10:00:00.000Z",
        reservationWindowEnd: "2026-04-29T11:00:00.000Z",
        passenger: { name: "Rider", phone: "0912000000" },
        minPhotoCount: 2,
      },
      "tenant-demo-001",
    );

    const order = service.listOrders()[0];
    service.dispatchOrder(order.orderId, { mode: "auto" });
    const dispatchJob = service.listDispatchJobs()[0];
    service.assignDispatch({
      dispatchJobId: dispatchJob.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });

    const task = service.listDriverTasks()[0];
    const proofGate = task.complianceGates?.find(
      (gate) => gate.gateType === "proof",
    );

    expect(proofGate).toMatchObject({
      state: "pending",
      evidenceState: "missing",
    });
    expect(proofGate?.impacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "completion",
          effect: "blocked",
        }),
      ]),
    );
  });

  it("shows partial proof bundles as submitted while remaining proof stays blocked", async () => {
    const service = createService();

    await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        reservationWindowStart: "2026-04-29T10:00:00.000Z",
        reservationWindowEnd: "2026-04-29T11:00:00.000Z",
        passenger: { name: "Rider", phone: "0912000000" },
        minPhotoCount: 1,
        signoffRequired: true,
      },
      "tenant-demo-001",
    );

    const order = service.listOrders()[0];
    service.dispatchOrder(order.orderId, { mode: "auto" });
    const dispatchJob = service.listDispatchJobs()[0];
    const assignment = service.assignDispatch({
      dispatchJobId: dispatchJob.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });

    await service.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T10:01:00.000Z",
    });
    await service.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T10:05:00.000Z",
    });
    await service.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T10:08:00.000Z",
    });
    await service.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T10:10:00.000Z",
    });

    await expect(
      service.completeDriverTask(assignment.taskId, {
        completedAt: "2026-04-29T10:40:00.000Z",
        actualDistanceKm: 12.3,
        actualDurationSec: 1800,
        proof: {
          photos: ["cHJvb2YtcGhvdG8tMDAx"],
        },
      }),
    ).rejects.toThrow();

    const task = service.getDriverTask(assignment.taskId);
    const proofGate = task.complianceGates?.find(
      (gate) => gate.gateType === "proof",
    );

    expect(task).toMatchObject({
      status: "proof_pending",
      proof: {
        photos: ["cHJvb2YtcGhvdG8tMDAx"],
        signatureId: null,
      },
    });
    expect(proofGate).toMatchObject({
      state: "blocked",
      evidenceState: "submitted",
      missingItems: ["signature"],
    });
  });
});
