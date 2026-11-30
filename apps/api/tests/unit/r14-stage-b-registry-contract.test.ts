import type {
  SupplyDocumentRecord,
  SupplySubmissionRecord,
} from "@drts/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  R14_ALL_STAGE_A_DOC_TYPES,
  R14_DRIVER_DOC_TYPES,
  R14_REPOSITORY,
  R14_STAGE_A_SCHEMA,
  runR14StageBRenewalLifecycle,
  type R14StageAProjection,
  type R14StageBPorts,
} from "../../../../tests/e2e/owned-referral-business-journey/r14-approved-renewal";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";

const stageADate = "2026-11-29";
const stageBDate = "2026-11-30";
const approvedAt = `${stageADate}T10:00:00.000Z`;
const fleetPartnerId = "fleet-r14-unit";
const driverId = "drv-r14-unit";
const driverSubmissionId = "sub-r14-driver-unit";
const vehicleSubmissionId = "sub-r14-vehicle-unit";
const fleetActorId = "key-r14-unit";
const reviewerId = "admin-r14-unit";
const runtimeSha = "b".repeat(40);
const expiryGuardPassed = new Error("unit:all-pre-renewal-guards-passed");

async function createRegistryFixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(approvedAt));
  // Only external persistence/events are stubbed. No Registry lifecycle,
  // reason-code evaluation, DTO construction, or Stage B logic is mocked.
  const service = new RegulatoryRegistryService(
    { publishSupplyLifecycleUpdated: vi.fn() } as never,
    new AuditNotificationService(),
    {} as never,
    {
      isEnabled: () => false,
      persistChanges: vi.fn().mockResolvedValue(undefined),
      reportPersistenceFailure: vi.fn(),
    } as never,
  );
  const submission: SupplySubmissionRecord = {
    submissionId: vehicleSubmissionId,
    fleetPartnerId,
    submissionType: "vehicle_onboarding",
    status: "in_review",
    revisionNo: 3,
    subjectDriverId: null,
    subjectVehicleId: null,
    submittedBy: fleetActorId,
    submittedAt: approvedAt,
    reviewStartedBy: reviewerId,
    reviewStartedAt: approvedAt,
    reviewedBy: null,
    reviewedAt: null,
    reviewReasonCode: null,
    reviewComment: null,
    canonicalDriverId: null,
    canonicalVehicleId: null,
    canonicalContractId: null,
    canonicalPolicyId: null,
    createdAt: approvedAt,
    updatedAt: approvedAt,
  };
  const documents: SupplyDocumentRecord[] = R14_ALL_STAGE_A_DOC_TYPES.map(
    (documentType, index) => ({
      documentId: `doc-r14-unit-${index}`,
      submissionId: R14_DRIVER_DOC_TYPES.includes(documentType)
        ? driverSubmissionId
        : vehicleSubmissionId,
      fleetPartnerId,
      documentType,
      fileObjectKey: `unit/${documentType}.pdf`,
      originalFileName: `${documentType}.pdf`,
      contentType: "application/pdf",
      fileSize: 248,
      checksumSha256: "c".repeat(64),
      effectiveFrom: stageADate,
      effectiveUntil: stageADate,
      reviewStatus: "approved",
      reviewComment: null,
      uploadedBy: fleetActorId,
      uploadedAt: approvedAt,
    }),
  );
  const provisioned = await service.provisionFromSubmission(null, {
    submission,
    driverDraft: null,
    vehicleDraft: {
      submissionId: vehicleSubmissionId,
      plateNo: "SIM-R14UNIT",
      licenseType: "multi_purpose_taxi",
      brand: "Synthetic",
      model: "Unit",
      modelYear: 2026,
      seatCount: 4,
      luggageCapacity: 2,
      businessArea: "unit-area",
      supportedServiceProductCodes: ["standard_taxi"],
      airportTransferEligible: false,
      fixedFareAllowed: false,
      currentDriverSubmissionId: null,
      doorCount: 4,
      color: "white",
    },
    documents: documents.filter((d) => d.submissionId === vehicleSubmissionId),
    approvedAt,
    reviewerId,
  });
  const vehicleId = provisioned.canonicalVehicleId!;
  await service.submitExclusivityReview(vehicleId, {
    declarationFileId: "file-r14-unit",
    exclusiveOperatorId: fleetPartnerId,
    effectiveStart: `${stageADate}T00:00:00.000Z`,
    effectiveEnd: "2027-11-30T23:59:59.000Z",
  });
  await service.approveExclusivity(vehicleId, {
    reviewerId,
    reviewedAt: approvedAt,
  });
  service.updateVehicleCompliance(vehicleId, { dispatchableFlag: true });
  expect(
    service.listVehicles().find((v) => v.vehicleId === vehicleId)
      ?.supplyLifecycle.dispatch,
  ).toMatchObject({ eligible: true, blockedReasons: [] });
  vi.setSystemTime(new Date(`${stageBDate}T02:00:00.000Z`));

  const approval = (submissionId: string) => ({
    submissionId,
    status: "approved" as const,
    submittedBy: fleetActorId,
    reviewedBy: reviewerId,
    approvedAt,
    revisionNo: 4,
  });
  const target: R14StageAProjection = {
    schema: R14_STAGE_A_SCHEMA,
    stage: "stageA",
    repository: R14_REPOSITORY,
    definitionSha: "a".repeat(40),
    runtimeSha,
    entrySlug: "unit-entry",
    subject: "unit-subject",
    fleetPartnerId,
    tenantId: "tenant-r14-unit",
    nonce: "r14-unit",
    approvedUtcDate: stageADate,
    driverId,
    vehicleId,
    plateNo: "SIM-R14UNIT",
    driverSubmissionId,
    vehicleSubmissionId,
    canonicalContractId: provisioned.canonicalContractId!,
    canonicalPolicyId: provisioned.canonicalPolicyId!,
    contractEndAt: `${stageADate}T23:59:59.000Z`,
    policyEndAt: `${stageADate}T23:59:59.000Z`,
    professionalDriverLicenseExpiry: stageADate,
    taxiDriverRegistrationExpiry: stageADate,
    exclusivityEffectiveEnd: "2027-11-30T23:59:59.000Z",
    documents: documents.map((d) => ({
      documentId: d.documentId,
      submissionId: d.submissionId,
      documentType: d.documentType,
      effectiveFrom: stageADate,
      effectiveUntil: stageADate,
      sha256: d.checksumSha256,
      readbackSha256: d.checksumSha256,
      scanState: "clean",
      bytes: d.fileSize,
      reviewStatus: "approved",
    })),
    approvals: {
      driver: approval(driverSubmissionId),
      vehicle: {
        ...approval(vehicleSubmissionId),
        sourceContractSubmissionId: vehicleSubmissionId,
        sourcePolicySubmissionId: vehicleSubmissionId,
      },
    },
    cleanup: {
      driverWorkStateOffline: true,
      driverBindingRevoked: true,
      fleetSessionCleaned: true,
      mainOrderCompleted: true,
      secondSupplyProvisioned: true,
      cleanupErrors: [],
    },
  };
  // Other surfaces are isolated ports; the actual Registry DTOs below cross
  // the full consumer guard unchanged. Stop before any renewal UI writes.
  const ports: R14StageBPorts = {
    expected: { ...target, currentUtcDate: stageBDate },
    officialArtifact: {} as R14StageBPorts["officialArtifact"],
    target,
    fleetRole: {
      fleetPartnerId,
      tenantId: target.tenantId,
      actorId: fleetActorId,
    },
    adminRole: {
      principalId: reviewerId,
      membershipId: "mem-unit",
      sessionId: "ses-unit",
      scopes: ["supply:review"],
    },
    renewedEffectiveFrom: stageBDate,
    renewedEffectiveUntil: "2027-11-30",
    orderId: "order-unit",
    dispatchJobId: "job-unit",
    readFleetSession: async () => ({
      active: true,
      identity: {
        realm: "partner",
        authMode: "jwt_bearer",
        actorType: "partner_api_key",
        partnerId: fleetPartnerId,
        tenantId: target.tenantId,
        actorId: fleetActorId,
        scopes: ["partner:read", "partner:write"],
      },
    }),
    readAdminBrowserSession: async () => ({
      active: true,
      identity: {
        realm: "platform",
        authMode: "jwt_bearer",
        actorType: "platform_admin",
        principalId: reviewerId,
        membershipId: "mem-unit",
        sessionId: "ses-unit",
      },
    }),
    restoreDriverAvailable: vi.fn(async () => {}),
    readFleetSubmission: async (id) => ({
      documents: documents.filter((d) => d.submissionId === id),
      submission:
        id === driverSubmissionId
          ? {
              submissionId: id,
              fleetPartnerId,
              status: "approved",
              canonicalDriverId: driverId,
            }
          : { ...submission, ...provisioned, status: "approved" },
    }),
    readRenewalTargets: async () => ({
      fleetPartnerId,
      drivers: [{ driverId, fleetPartnerId, ready: false }],
      vehicles: [
        {
          vehicleId,
          fleetPartnerId,
          plateNo: target.plateNo,
          ready: false,
          affiliations: [provisioned.vehicleAffiliation],
        },
      ],
    }),
    readRegistryDriver: async () => ({
      driverId,
      workState: "available",
      lifecycleStatus: "active",
      licensesValid: false,
      dispatchEligible: false,
      eligibilityBlockedReasons: ["licenses_invalid"],
    }),
    readRegistryVehicle: async () => ({
      ...service.listVehicles().find((v) => v.vehicleId === vehicleId)!,
    }),
    readRegistryContracts: async () =>
      service
        .listContracts()
        .filter((c) => c.vehicleId === vehicleId)
        .map((c) => ({ ...c })),
    readRegistryPolicies: async () =>
      service
        .listPolicies()
        .filter((p) => p.vehicleId === vehicleId)
        .map((p) => ({ ...p })),
    readDriverReadiness: async () => ({
      subjectId: driverId,
      state: "not_ready",
      reasonCodes: ["DRIVER_LICENSE_EXPIRED", "DRIVER_REGISTRATION_EXPIRED"],
    }),
    readVehicleReadiness: async () => ({
      subjectId: vehicleId,
      state: "not_ready",
      reasonCodes: ["CONTRACT_INACTIVE", "INSURANCE_EXPIRED"],
    }),
    readPreRenewalCandidates: vi.fn(async () => []),
    probeExpiredDriverAuth: vi.fn(async () => ({
      status: 403,
      headers: new Headers({ "x-drts-candidate-sha": runtimeSha }),
      data: {
        error: {
          code: "DRIVER_CERT_INVALID",
          details: {
            driverId,
            lifecycleStatus: "active",
            eligibilityBlockedReasons: ["licenses_invalid"],
          },
        },
      },
    })),
    openFleetRenewalNew: vi.fn(async () => {
      throw expiryGuardPassed;
    }),
    createFleetRenewalDraft: vi.fn(),
    uploadFleetRenewalDocument: vi.fn(),
    readbackFleetDocument: vi.fn(),
    submitFleetRenewal: vi.fn(),
    openAdminSupplyReview: vi.fn(),
    startAdminSupplyReview: vi.fn(),
    approveAdminSupplyReview: vi.fn(),
    readAudit: vi.fn(),
    readDispatchJobState: vi.fn(),
    readPostRenewalCandidates: vi.fn(),
    rebindDriverSession: vi.fn(),
    sendInitialDriverHeartbeat: vi.fn(),
  };
  return { service, ports };
}

afterEach(() => vi.useRealTimers());

describe("R14 Stage B actual Registry DTO contract", () => {
  it("accepts the actual expired listVehicles DTO through every pre-renewal guard", async () => {
    const { ports } = await createRegistryFixture();
    const vehicle = await ports.readRegistryVehicle(ports.target.vehicleId);
    expect(vehicle).toMatchObject({
      dispatchableFlag: false,
      exclusivityApproved: true,
      insuranceStatus: "expired",
      supplyLifecycle: {
        contract: { lifecycleStatus: "expired" },
        insurance: { lifecycleStatus: "expired" },
        offboarding: { status: "none" },
        dispatch: {
          eligible: false,
          blockedReasons: ["contract_expired", "insurance_expired"],
        },
      },
    });
    await expect(runR14StageBRenewalLifecycle(ports)).rejects.toBe(
      expiryGuardPassed,
    );
    expect(ports.readPreRenewalCandidates).toHaveBeenCalledOnce();
    expect(ports.probeExpiredDriverAuth).toHaveBeenCalledWith(driverId);
    expect(ports.openFleetRenewalNew).toHaveBeenCalledWith(
      "profile_correction",
      driverId,
      ports.target.plateNo,
    );
    expect(ports.createFleetRenewalDraft).not.toHaveBeenCalled();
  });

  it.each([
    "manual-hold",
    "offboarding",
    "missing-contract-expiry",
    "missing-insurance-expiry",
    "wrong-vehicle",
    "wrong-plate",
  ])("rejects %s before any renewal write", async (failure) => {
    const { service, ports } = await createRegistryFixture();
    const vehicleId = ports.target.vehicleId;
    if (failure === "manual-hold")
      service.updateVehicleCompliance(vehicleId, { dispatchableFlag: false });
    if (failure === "offboarding")
      await service.initiateVehicleOffboarding(vehicleId, {
        reason: "unit exit",
        requestedBy: reviewerId,
        debrandingRequired: true,
      });
    if (failure === "manual-hold" || failure === "offboarding") {
      expect(
        service.listVehicles().find((v) => v.vehicleId === vehicleId)!
          .supplyLifecycle.dispatch.blockedReasons,
      ).toContain(
        failure === "manual-hold"
          ? "manual_hold"
          : "offboarding_pending_debranding",
      );
    }
    if (failure.startsWith("missing-")) {
      const vehicle = service
        .listVehicles()
        .find((v) => v.vehicleId === vehicleId)!;
      vehicle.supplyLifecycle.dispatch.blockedReasons =
        vehicle.supplyLifecycle.dispatch.blockedReasons.filter(
          (reason) =>
            reason !==
            (failure === "missing-contract-expiry"
              ? "contract_expired"
              : "insurance_expired"),
        );
      // Malformed boundary response: keep lifecycle expiry while omitting one
      // reason so the consumer must require both real reasons independently.
      ports.readRegistryVehicle = async () => ({ ...vehicle });
    }
    const read = ports.readRegistryVehicle;
    if (failure === "wrong-vehicle" || failure === "wrong-plate")
      ports.readRegistryVehicle = async (id) => ({
        ...(await read(id)),
        ...(failure === "wrong-vehicle"
          ? { vehicleId: "veh-foreign" }
          : { plateNo: "SIM-FOREIGN" }),
      });
    await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
      "r14-stage-b:vehicle-pre-renewal-registry-state-invalid",
    );
    expect(ports.readPreRenewalCandidates).not.toHaveBeenCalled();
    expect(ports.probeExpiredDriverAuth).not.toHaveBeenCalled();
    expect(ports.openFleetRenewalNew).not.toHaveBeenCalled();
    expect(ports.createFleetRenewalDraft).not.toHaveBeenCalled();
    expect(ports.approveAdminSupplyReview).not.toHaveBeenCalled();
    expect(ports.rebindDriverSession).not.toHaveBeenCalled();
  });

  it.each([
    "prior-fleet-owner",
    "prior-contract-source",
    "prior-policy-source",
  ])(
    "preserves %s provenance rejection with an otherwise valid Registry DTO",
    async (failure) => {
      const { ports } = await createRegistryFixture();
      if (failure === "prior-fleet-owner") {
        const read = ports.readFleetSubmission;
        ports.readFleetSubmission = async (id) => {
          const detail = await read(id);
          return {
            ...detail,
            submission: {
              ...(detail.submission as Record<string, unknown>),
              fleetPartnerId: "fleet-foreign",
            },
          };
        };
      } else if (failure === "prior-contract-source") {
        const read = ports.readRegistryContracts;
        ports.readRegistryContracts = async (id) =>
          (await read(id)).map((c) => ({
            ...c,
            sourceSubmissionId: "sub-foreign",
          }));
      } else {
        const read = ports.readRegistryPolicies;
        ports.readRegistryPolicies = async (id) =>
          (await read(id)).map((p) => ({
            ...p,
            sourceSubmissionId: "sub-foreign",
          }));
      }
      await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
        failure === "prior-fleet-owner"
          ? "r14-stage-b:prior-approved-submissions-mismatch"
          : "r14-stage-b:prior-contract-or-policy-provenance-mismatch",
      );
      expect(ports.readPreRenewalCandidates).not.toHaveBeenCalled();
      expect(ports.probeExpiredDriverAuth).not.toHaveBeenCalled();
      expect(ports.openFleetRenewalNew).not.toHaveBeenCalled();
      expect(ports.createFleetRenewalDraft).not.toHaveBeenCalled();
      expect(ports.approveAdminSupplyReview).not.toHaveBeenCalled();
    },
  );
});
