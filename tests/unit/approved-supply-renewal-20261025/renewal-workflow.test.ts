import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  FleetPartnerRecord,
  Phase1ServiceBucket,
  SupplyDocumentRecord,
} from "@drts/contracts";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { FleetPartnerService } from "../../../apps/api/src/modules/fleet-partner/fleet-partner.service";
import { SupplyReadinessService } from "../../../apps/api/src/modules/fleet-partner/supply-readiness.service";
import { SupplyReviewService } from "../../../apps/api/src/modules/fleet-partner/supply-review.service";
import { SupplySubmissionRepository } from "../../../apps/api/src/modules/fleet-partner/supply-submission.repository";
import { SupplySubmissionService } from "../../../apps/api/src/modules/fleet-partner/supply-submission.service";
import type { SupplySubmissionDetail } from "../../../apps/api/src/modules/fleet-partner/supply-submission.types";
import { RegulatoryRegistryRepository } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";

const { EventEmitter2 } = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
)("@nestjs/event-emitter");

export function createRenewalTestContext() {
  const audit = new AuditNotificationService();
  const events = new OpsDispatchEventsService(new EventEmitter2());
  const driverProfile = new DriverProfileService(audit);
  const registryRepository = new RegulatoryRegistryRepository(undefined);
  const registry = new RegulatoryRegistryService(
    events,
    audit,
    driverProfile,
    registryRepository,
  );
  const submissionRepository = new SupplySubmissionRepository(undefined);
  const submissionService = new SupplySubmissionService(
    submissionRepository,
    registry,
    audit,
  );
  const fleetPartnerService = new FleetPartnerService(
    {} as never,
    {} as never,
    registry,
  );
  const reviewService = new SupplyReviewService(
    registry,
    submissionRepository,
    undefined,
    fleetPartnerService,
  );
  const vehicleEligibilityServiceStub = {
    resolveRuntimeVehicleCapability: () => ({ trainingRequired: false }),
  };
  const readinessService = new SupplyReadinessService(
    fleetPartnerService,
    registry,
    vehicleEligibilityServiceStub as never,
    submissionRepository,
  );

  return {
    audit,
    registry,
    registryRepository,
    fleetPartnerService,
    submissionRepository,
    submissionService,
    reviewService,
    readinessService,
  };
}

export async function onboardAndApproveFleetSupply(
  ctx: ReturnType<typeof createRenewalTestContext>,
  options?: {
    fleetPartnerId?: string;
    plateNo?: string;
    driverLicenseNo?: string;
    driverRegNo?: string;
    exclusiveOperatorId?: string;
    businessDispatch?: boolean;
    vehicleRegistrationUntil?: string;
  },
) {
  const fleetPartnerId = options?.fleetPartnerId ?? "fleet-ren-001";
  const plateNo = options?.plateNo ?? "TPE-8801";
  const driverLicenseNo = options?.driverLicenseNo ?? "PDL-REN-8801";
  const driverRegNo = options?.driverRegNo ?? "REG-REN-8801";
  const exclusiveOperatorId = options?.exclusiveOperatorId ?? fleetPartnerId;

  if (
    !ctx.fleetPartnerService
      .listCachedFleetPartners()
      .some((partner) => partner.fleetPartnerId === fleetPartnerId)
  ) {
    (
      ctx.fleetPartnerService as unknown as {
        upsertCachedFleetPartner: (record: FleetPartnerRecord) => void;
      }
    ).upsertCachedFleetPartner({
      fleetPartnerId,
      legalName: `Test Fleet ${fleetPartnerId}`,
      displayName: `Test Fleet ${fleetPartnerId}`,
      businessRegistrationNo: "24567890",
      contactName: "Fleet Test Ops",
      contactPhone: "+886-2-5550-0099",
      active: true,
      partnershipType: "fleet_management",
    });
  }

  await ctx.submissionService.onModuleInit();
  await ctx.reviewService.onModuleInit();

  // 1. Onboard driver
  const driverCreated = await ctx.submissionService.createDriverDraft(
    fleetPartnerId,
    "fleet-manager-1",
    {
      name: "陳續期",
      mobile: "0912888001",
      professionalDriverLicenseNo: driverLicenseNo,
      professionalDriverLicenseExpiry: "2028-12-31",
      taxiDriverRegistrationNo: driverRegNo,
      taxiDriverRegistrationArea: "台北市",
      taxiDriverRegistrationExpiry: "2028-12-31",
      supportedServiceProductCodes: options?.businessDispatch
        ? ["enterprise_dispatch"]
        : ["taxi_realtime"],
      preferredVehicleSubmissionId: null,
    },
  );
  const driverSubId = driverCreated.submission.submissionId;

  const addVerifiedDoc = async (
    submissionId: string,
    documentType: SupplyDocumentRecord["documentType"],
    effectiveFrom: string,
    effectiveUntil: string,
  ) => {
    const sub = ctx.submissionService.requireScopedSubmission(
      submissionId,
      fleetPartnerId,
    );
    const doc: SupplyDocumentRecord = {
      documentId: randomUUID(),
      fleetPartnerId,
      submissionId,
      documentType,
      fileObjectKey: `fleet-supply/${fleetPartnerId}/${submissionId}/${documentType}.pdf`,
      originalFileName: `${documentType}.pdf`,
      contentType: "application/pdf",
      fileSize: 1024,
      checksumSha256: "a".repeat(64),
      effectiveFrom,
      effectiveUntil,
      reviewStatus: "pending",
      reviewComment: null,
      uploadedBy: "fleet-manager-1",
      uploadedAt: new Date().toISOString(),
    };
    ctx.submissionService.replaceDocument(doc);
    ctx.submissionService.bumpRevisionForSubmission(sub);
    await ctx.submissionService.persistSubmissionAndDocuments(
      sub,
      ctx.submissionService.listDocumentsForSubmission(submissionId),
      "test_upload_doc",
    );
    return doc;
  };

  await addVerifiedDoc(
    driverSubId,
    "professional_driver_license",
    "2025-01-01",
    "2028-12-31",
  );
  await addVerifiedDoc(
    driverSubId,
    "taxi_driver_registration",
    "2025-01-01",
    "2028-12-31",
  );
  const driverBeforeSubmit =
    await ctx.submissionService.getSupplySubmissionDetail(
      fleetPartnerId,
      driverSubId,
    );
  await ctx.submissionService.submitSupplySubmission(
    fleetPartnerId,
    driverSubId,
    "fleet-manager-1",
    { expectedRevisionNo: driverBeforeSubmit.submission.revisionNo },
  );
  const driverSubmitted = await ctx.submissionService.getSupplySubmissionDetail(
    fleetPartnerId,
    driverSubId,
  );
  const driverInReview = await ctx.reviewService.startSubmissionReview(
    driverSubId,
    {
      expectedRevisionNo: driverSubmitted.submission.revisionNo,
      reasonCode: "manual_screening",
    },
    "platform-reviewer-1",
  );
  const approvedDriverSub = await ctx.reviewService.approveSubmission(
    driverSubId,
    {
      expectedRevisionNo: driverInReview.revisionNo,
      reasonCode: "all_documents_valid",
      comment: "Initial driver onboarding approved",
    },
    "platform-reviewer-1",
  );

  // 2. Onboard vehicle paired with the approved driver
  const vehicleCreated = await ctx.submissionService.createVehicleDraft(
    fleetPartnerId,
    "fleet-manager-1",
    {
      plateNo,
      licenseType: options?.businessDispatch ? "business_vehicle" : "taxi",
      brand: "Toyota",
      model: "RAV4 Hybrid",
      modelYear: 2024,
      seatCount: 4,
      luggageCapacity: 2,
      businessArea: "台北市",
      supportedServiceProductCodes: options?.businessDispatch
        ? ["enterprise_dispatch"]
        : ["taxi_realtime"],
      airportTransferEligible: true,
      fixedFareAllowed: true,
      currentDriverSubmissionId: driverSubId,
      doorCount: 4,
      color: "White",
    },
  );
  const vehicleSubId = vehicleCreated.submission.submissionId;

  await addVerifiedDoc(
    vehicleSubId,
    "vehicle_registration",
    "2025-01-01",
    options?.vehicleRegistrationUntil ?? "2029-12-31",
  );
  await addVerifiedDoc(
    vehicleSubId,
    "insurance_policy",
    "2025-01-01",
    "2028-12-31",
  );
  await addVerifiedDoc(
    vehicleSubId,
    "fleet_participation_contract",
    "2025-01-01",
    "2028-12-31",
  );

  const vehicleBeforeSubmit =
    await ctx.submissionService.getSupplySubmissionDetail(
      fleetPartnerId,
      vehicleSubId,
    );
  await ctx.submissionService.submitSupplySubmission(
    fleetPartnerId,
    vehicleSubId,
    "fleet-manager-1",
    { expectedRevisionNo: vehicleBeforeSubmit.submission.revisionNo },
  );
  const vehicleSubmitted =
    await ctx.submissionService.getSupplySubmissionDetail(
      fleetPartnerId,
      vehicleSubId,
    );
  const vehicleInReview = await ctx.reviewService.startSubmissionReview(
    vehicleSubId,
    {
      expectedRevisionNo: vehicleSubmitted.submission.revisionNo,
      reasonCode: "manual_screening",
    },
    "platform-reviewer-1",
  );
  const approvedVehicleSub = await ctx.reviewService.approveSubmission(
    vehicleSubId,
    {
      expectedRevisionNo: vehicleInReview.revisionNo,
      reasonCode: "all_documents_valid",
      comment: "Initial vehicle onboarding approved",
    },
    "platform-reviewer-1",
  );

  const canonicalDriverId = approvedDriverSub.canonicalDriverId!;
  const canonicalVehicleId = approvedVehicleSub.canonicalVehicleId!;
  const initialContractId = approvedVehicleSub.canonicalContractId!;
  const initialPolicyId = approvedVehicleSub.canonicalPolicyId!;

  // Bind R02 exclusive operator and GPS location so vehicle + driver are dispatchable
  await ctx.registry.submitExclusivityReview(canonicalVehicleId, {
    exclusiveProviderName: "台北續期車隊",
    exclusiveOperatorId,
    effectiveStart: "2025-01-01T00:00:00.000Z",
    effectiveEnd: "2029-12-31T23:59:59.000Z",
  });
  await ctx.registry.approveExclusivity(canonicalVehicleId, {
    reviewerId: "platform-reviewer-1",
    exclusiveOperatorId,
  });
  await ctx.registry.recordDriverLocation({
    driverId: canonicalDriverId,
    lat: 25.033,
    lng: 121.5654,
    accuracyM: 5,
    recordedAt: new Date().toISOString(),
  });

  await ctx.submissionService.syncState();

  return {
    fleetPartnerId,
    plateNo,
    driverSubId,
    vehicleSubId,
    canonicalDriverId,
    canonicalVehicleId,
    initialContractId,
    initialPolicyId,
    addVerifiedDoc,
  };
}

describe("BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025: approved supply renewal workflow", () => {
  it("routes duplicate canonical plate on vehicle onboarding to renewal and blocks cross-fleet renewal targets", async () => {
    const ctx = createRenewalTestContext();
    const seeded = await onboardAndApproveFleetSupply(ctx);

    // Same fleet attempting vehicle_onboarding with existing plate gets 409 PLATE_ALREADY_EXISTS + renewal routing metadata
    let plateCollisionErr: any;
    try {
      await ctx.submissionService.createVehicleDraft(
        seeded.fleetPartnerId,
        "fleet-manager-1",
        {
          plateNo: seeded.plateNo,
          licenseType: "taxi",
          brand: "Toyota",
          model: "RAV4 Hybrid",
          modelYear: 2024,
          seatCount: 4,
          luggageCapacity: 2,
          businessArea: "台北市",
          supportedServiceProductCodes: ["taxi_realtime"],
          airportTransferEligible: true,
          fixedFareAllowed: true,
          currentDriverSubmissionId: null,
          doorCount: 4,
          color: "White",
        },
      );
    } catch (err) {
      plateCollisionErr = err;
    }
    expect(plateCollisionErr?.code).toBe("PLATE_ALREADY_EXISTS");
    expect(plateCollisionErr?.getResponse()).toMatchObject({
      error: {
        code: "PLATE_ALREADY_EXISTS",
        details: expect.objectContaining({
          plateNo: seeded.plateNo,
          existingCanonicalVehicleId: seeded.canonicalVehicleId,
          fleetPartnerOwned: true,
          suggestedAction: "create_renewal",
          renewalPath: `/supply/renewals/new?targetVehicleId=${encodeURIComponent(seeded.canonicalVehicleId)}`,
        }),
      },
    });

    // Another fleet attempting to create a renewal draft for this fleet's vehicle or driver is denied
    await expect(
      ctx.submissionService.createRenewalDraft(
        "fleet-other-999",
        "other-fleet-actor",
        {
          submissionType: "insurance_update",
          subjectVehicleId: seeded.canonicalVehicleId,
        },
      ),
    ).rejects.toMatchObject({
      code: "FLEET_SCOPE_DENIED",
    });

    await expect(
      ctx.submissionService.createRenewalDraft(
        "fleet-other-999",
        "other-fleet-actor",
        {
          submissionType: "profile_correction",
          subjectDriverId: seeded.canonicalDriverId,
        },
      ),
    ).rejects.toMatchObject({
      code: "FLEET_SCOPE_DENIED",
    });

    // Unknown canonical target is rejected with NOT_FOUND
    await expect(
      ctx.submissionService.createRenewalDraft(
        seeded.fleetPartnerId,
        "fleet-manager-1",
        {
          submissionType: "insurance_update",
          subjectVehicleId: "veh_non_existent",
        },
      ),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("completes insurance_update for an expired canonical vehicle, preserves canonicalVehicleId and policy history, aggregates prior registration/contract documents, and restores readiness and R02-scoped dispatchability", async () => {
    const ctx = createRenewalTestContext();
    const seeded = await onboardAndApproveFleetSupply(ctx);

    // Baseline check: vehicle is initially dispatchable and ready
    expect(
      ctx.registry.getVehicleDispatchability(
        seeded.canonicalVehicleId,
        "standard_taxi",
        { requestingOperatorId: seeded.fleetPartnerId },
      ),
    ).toBe(true);
    expect(
      ctx.registry
        .getEligibleCandidates(
          "standard_taxi",
          { lat: 25.04, lng: 121.56 },
          { requestingOperatorId: seeded.fleetPartnerId },
        )
        .some(
          (c) =>
            c.vehicleId === seeded.canonicalVehicleId &&
            c.driverId === seeded.canonicalDriverId,
        ),
    ).toBe(true);
    const initialReadiness =
      await ctx.readinessService.listFleetPartnerReadiness(
        seeded.fleetPartnerId,
      );
    const initialVehicleReadiness = initialReadiness.find(
      (r) =>
        r.subjectType === "vehicle" &&
        r.subjectId === seeded.canonicalVehicleId,
    );
    expect(initialVehicleReadiness?.state).toBe("ready");

    // Simulate insurance policy expiration on the canonical vehicle
    await ctx.registry.activateInsurancePolicy(seeded.initialPolicyId, {
      startAt: "2019-01-01T00:00:00.000Z",
      endAt: "2020-01-01T23:59:59.000Z",
    } as any);

    expect(
      ctx.registry.getVehicleDispatchability(
        seeded.canonicalVehicleId,
        "standard_taxi",
        { requestingOperatorId: seeded.fleetPartnerId },
      ),
    ).toBe(false);
    expect(
      ctx.registry
        .getEligibleCandidates(
          "standard_taxi",
          { lat: 25.04, lng: 121.56 },
          {
            requestingOperatorId: seeded.fleetPartnerId,
          },
        )
        .some((c) => c.vehicleId === seeded.canonicalVehicleId),
    ).toBe(false);

    const expiredReadiness =
      await ctx.readinessService.listFleetPartnerReadiness(
        seeded.fleetPartnerId,
      );
    const expiredVehicleReadiness = expiredReadiness.find(
      (r) =>
        r.subjectType === "vehicle" &&
        r.subjectId === seeded.canonicalVehicleId,
    )!;
    expect(expiredVehicleReadiness.state).toBe("not_ready");
    expect(expiredVehicleReadiness.reasonCodes).toContain("INSURANCE_EXPIRED");

    // List renewal targets in Fleet Portal
    const targets = await ctx.submissionService.listRenewalTargets(
      seeded.fleetPartnerId,
      expiredReadiness,
    );
    const targetVehicle = targets.vehicles.find(
      (v) => v.vehicleId === seeded.canonicalVehicleId,
    );
    expect(targetVehicle).toBeDefined();
    expect(targetVehicle?.plateNo).toBe(seeded.plateNo);
    expect(targetVehicle?.reasonCodes).toContain("INSURANCE_EXPIRED");

    // Create insurance_update renewal draft with Idempotency-Key
    const renewalDraft = await ctx.submissionService.createRenewalDraft(
      seeded.fleetPartnerId,
      "fleet-manager-1",
      {
        submissionType: "insurance_update",
        subjectVehicleId: seeded.canonicalVehicleId,
      },
      "req-unit-ren-1",
      "idem-unit-ren-ins-1",
    );
    const renewalSubId = renewalDraft.submission.submissionId;
    expect(renewalDraft.submission.submissionType).toBe("insurance_update");
    expect(renewalDraft.submission.subjectVehicleId).toBe(
      seeded.canonicalVehicleId,
    );
    expect(renewalDraft.submission.canonicalVehicleId).toBe(
      seeded.canonicalVehicleId,
    );
    expect(renewalDraft.vehicleDraft?.plateNo).toBe(seeded.plateNo);

    // Replaying with the same Idempotency-Key and identical payload returns the stored draft without re-running
    const replayedRenewalDraft = await ctx.submissionService.createRenewalDraft(
      seeded.fleetPartnerId,
      "fleet-manager-1",
      {
        submissionType: "insurance_update",
        subjectVehicleId: seeded.canonicalVehicleId,
      },
      "req-unit-ren-1-replay",
      "idem-unit-ren-ins-1",
    );
    expect(replayedRenewalDraft.submission.submissionId).toBe(renewalSubId);

    // Reusing the same Idempotency-Key with a different payload rejects with IDEMPOTENCY_KEY_REUSED
    await expect(
      ctx.submissionService.createRenewalDraft(
        seeded.fleetPartnerId,
        "fleet-manager-1",
        {
          submissionType: "contract_update",
          subjectVehicleId: seeded.canonicalVehicleId,
        },
        "req-unit-ren-1-conflict",
        "idem-unit-ren-ins-1",
      ),
    ).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });

    // Duplicate active renewal submission without Idempotency-Key for the same vehicle + type is rejected
    await expect(
      ctx.submissionService.createRenewalDraft(
        seeded.fleetPartnerId,
        "fleet-manager-1",
        {
          submissionType: "insurance_update",
          subjectVehicleId: seeded.canonicalVehicleId,
        },
      ),
    ).rejects.toMatchObject({
      code: "ACTIVE_RENEWAL_SUBMISSION_EXISTS",
    });

    // Attempting to mutate plateNo on renewal draft is rejected
    await expect(
      ctx.submissionService.updateRenewalDraft(
        seeded.fleetPartnerId,
        renewalSubId,
        "fleet-manager-1",
        {
          expectedRevisionNo: renewalDraft.submission.revisionNo,
          vehicleDraft: { plateNo: "CHANGED-999" },
        },
      ),
    ).rejects.toMatchObject({
      code: "PLATE_IMMUTABLE_ON_RENEWAL",
    });

    // Submitting without uploading insurance_policy document is rejected
    await expect(
      ctx.submissionService.submitSupplySubmission(
        seeded.fleetPartnerId,
        renewalSubId,
        "fleet-manager-1",
        { expectedRevisionNo: renewalDraft.submission.revisionNo },
      ),
    ).rejects.toMatchObject({
      code: "DOCUMENT_REQUIRED",
    });

    // Upload only the renewed insurance_policy document (partial update — no new registration or contract uploaded)
    await seeded.addVerifiedDoc(
      renewalSubId,
      "insurance_policy",
      "2026-01-01",
      "2030-12-31",
    );

    const beforeSubmit = await ctx.submissionService.getSupplySubmissionDetail(
      seeded.fleetPartnerId,
      renewalSubId,
    );
    await ctx.submissionService.submitSupplySubmission(
      seeded.fleetPartnerId,
      renewalSubId,
      "fleet-manager-1",
      { expectedRevisionNo: beforeSubmit.submission.revisionNo },
    );

    // Platform Admin starts review, requests revision, Fleet resubmits, then Platform Admin approves
    const submittedDetail =
      await ctx.submissionService.getSupplySubmissionDetail(
        seeded.fleetPartnerId,
        renewalSubId,
      );
    const inReview = await ctx.reviewService.startSubmissionReview(
      renewalSubId,
      {
        expectedRevisionNo: submittedDetail.submission.revisionNo,
        reasonCode: "manual_screening",
      },
      "platform-reviewer-2",
    );
    const needsRevision = await ctx.reviewService.requestRevision(
      renewalSubId,
      {
        expectedRevisionNo: inReview.revisionNo,
        reasonCode: "blurry_scan",
        comment: "Please re-verify effective dates on insurance policy.",
      },
      "platform-reviewer-2",
    );
    expect(needsRevision.status).toBe("needs_revision");

    // While in needs_revision, vehicle remains non-dispatchable
    expect(
      ctx.registry.getVehicleDispatchability(
        seeded.canonicalVehicleId,
        "standard_taxi",
        { requestingOperatorId: seeded.fleetPartnerId },
      ),
    ).toBe(false);

    // Fleet updates draft and resubmits
    await ctx.submissionService.syncState();
    const updatedAfterRevision = await ctx.submissionService.updateRenewalDraft(
      seeded.fleetPartnerId,
      renewalSubId,
      "fleet-manager-1",
      {
        expectedRevisionNo: needsRevision.revisionNo,
        vehicleDraft: { luggageCapacity: 3 },
      },
    );
    const resubmitted = await ctx.submissionService.submitSupplySubmission(
      seeded.fleetPartnerId,
      renewalSubId,
      "fleet-manager-1",
      { expectedRevisionNo: updatedAfterRevision.submission.revisionNo },
    );
    const inReviewAgain = await ctx.reviewService.startSubmissionReview(
      renewalSubId,
      {
        expectedRevisionNo: resubmitted.submission.revisionNo,
        reasonCode: "manual_screening",
      },
      "platform-reviewer-2",
    );
    const approvedRenewal = await ctx.reviewService.approveSubmission(
      renewalSubId,
      {
        expectedRevisionNo: inReviewAgain.revisionNo,
        reasonCode: "all_documents_valid",
        comment: "Renewed insurance policy verified and approved.",
      },
      "platform-reviewer-2",
    );

    expect(approvedRenewal.status).toBe("approved");
    // Same canonicalVehicleId preserved!
    expect(approvedRenewal.canonicalVehicleId).toBe(seeded.canonicalVehicleId);
    // New canonicalPolicyId created and linked!
    expect(approvedRenewal.canonicalPolicyId).toBeTruthy();
    expect(approvedRenewal.canonicalPolicyId).not.toBe(seeded.initialPolicyId);
    // Existing canonicalContractId retained!
    expect(approvedRenewal.canonicalContractId).toBe(seeded.initialContractId);

    // Historical onboarding submission remains immutable and retains its original policyId
    await ctx.submissionService.syncState();
    const originalOnboarding =
      await ctx.submissionService.getSupplySubmissionDetail(
        seeded.fleetPartnerId,
        seeded.vehicleSubId,
      );
    expect(originalOnboarding.submission.status).toBe("approved");
    expect(originalOnboarding.submission.canonicalPolicyId).toBe(
      seeded.initialPolicyId,
    );

    // Policy history in RegulatoryRegistryService retains both old (superseded) and new (active) policies
    const vehiclePolicies = ctx.registry
      .listPolicies()
      .filter((p) => p.vehicleId === seeded.canonicalVehicleId);
    expect(vehiclePolicies).toHaveLength(2);
    const oldPolicy = vehiclePolicies.find(
      (p) => p.policyId === seeded.initialPolicyId,
    )!;
    const newPolicy = vehiclePolicies.find(
      (p) => p.policyId === approvedRenewal.canonicalPolicyId,
    )!;
    expect(oldPolicy.status).toBe("expired");
    expect(oldPolicy.supersededByPolicyId).toBe(newPolicy.policyId);
    expect(oldPolicy.supersededAt).toBeTruthy();
    expect(newPolicy.status).toBe("active");
    expect(newPolicy.lifecycleStatus).toBe("active");
    expect(newPolicy.endAt).toBe("2030-12-31T23:59:59.000Z");
    expect(newPolicy.sourceSubmissionId).toBe(renewalSubId);

    // Readiness aggregates unchanged registration + contract from onboarding with new insurance_policy from renewal
    const restoredReadiness =
      await ctx.readinessService.listFleetPartnerReadiness(
        seeded.fleetPartnerId,
      );
    const restoredVehicleReadiness = restoredReadiness.find(
      (r) =>
        r.subjectType === "vehicle" &&
        r.subjectId === seeded.canonicalVehicleId,
    )!;
    expect(restoredVehicleReadiness.state).toBe("ready");
    expect(restoredVehicleReadiness.reasonCodes).toEqual([]);

    // Dispatchability and eligible candidate selection are restored for the bound R02 operator
    expect(
      ctx.registry.getVehicleDispatchability(
        seeded.canonicalVehicleId,
        "standard_taxi",
        { requestingOperatorId: seeded.fleetPartnerId },
      ),
    ).toBe(true);
    expect(
      ctx.registry
        .getEligibleCandidates(
          "standard_taxi",
          { lat: 25.04, lng: 121.56 },
          {
            requestingOperatorId: seeded.fleetPartnerId,
          },
        )
        .some(
          (c) =>
            c.vehicleId === seeded.canonicalVehicleId &&
            c.driverId === seeded.canonicalDriverId,
        ),
    ).toBe(true);

    // R02 exclusive operator binding is preserved: cross-operator dispatch is still refused
    expect(
      ctx.registry.getVehicleDispatchability(
        seeded.canonicalVehicleId,
        "standard_taxi",
        { requestingOperatorId: "operator-foreign-999" },
      ),
    ).toBe(false);
  });

  it("completes contract_update and profile_correction renewals, preserving canonical IDs, contract history, and driver credential versions", async () => {
    const ctx = createRenewalTestContext();
    const seeded = await onboardAndApproveFleetSupply(ctx);

    // 1. Expire contract and driver license/registration
    await ctx.registry.activateContract(seeded.initialContractId, {
      approvedBy: "platform-reviewer-1",
      startAt: "2019-01-01T00:00:00.000Z",
      endAt: "2020-01-01T23:59:59.000Z",
    } as any);
    const rawDriver = (ctx.registry as any).drivers.find(
      (d: any) => d.driverId === seeded.canonicalDriverId,
    )!;
    rawDriver.professionalDriverLicenseExpiry = "2020-05-01";
    rawDriver.licenseExpiry = "2020-05-01";
    rawDriver.taxiDriverRegistrationExpiry = "2020-05-01";
    rawDriver.licensesValid = false;

    expect(
      ctx.registry.getVehicleDispatchability(
        seeded.canonicalVehicleId,
        "standard_taxi",
      ),
    ).toBe(false);
    expect(
      ctx.registry.getDriverAvailability(
        seeded.canonicalDriverId,
        "standard_taxi",
      ),
    ).toBe(false);

    // 2. Submit and approve contract_update
    const contractDraft = await ctx.submissionService.createRenewalDraft(
      seeded.fleetPartnerId,
      "fleet-manager-1",
      {
        submissionType: "contract_update",
        subjectVehicleId: seeded.canonicalVehicleId,
      },
    );
    const contractSubId = contractDraft.submission.submissionId;
    await seeded.addVerifiedDoc(
      contractSubId,
      "fleet_participation_contract",
      "2026-01-01",
      "2031-12-31",
    );
    const contractDetail =
      await ctx.submissionService.getSupplySubmissionDetail(
        seeded.fleetPartnerId,
        contractSubId,
      );
    await ctx.submissionService.submitSupplySubmission(
      seeded.fleetPartnerId,
      contractSubId,
      "fleet-manager-1",
      { expectedRevisionNo: contractDetail.submission.revisionNo },
    );
    const contractSub = await ctx.submissionService.getSupplySubmissionDetail(
      seeded.fleetPartnerId,
      contractSubId,
    );
    const contractInReview = await ctx.reviewService.startSubmissionReview(
      contractSubId,
      {
        expectedRevisionNo: contractSub.submission.revisionNo,
        reasonCode: "manual_screening",
      },
      "platform-reviewer-3",
    );
    const approvedContractSub = await ctx.reviewService.approveSubmission(
      contractSubId,
      {
        expectedRevisionNo: contractInReview.revisionNo,
        reasonCode: "all_documents_valid",
      },
      "platform-reviewer-3",
    );

    expect(approvedContractSub.canonicalVehicleId).toBe(
      seeded.canonicalVehicleId,
    );
    expect(approvedContractSub.canonicalContractId).toBeTruthy();
    expect(approvedContractSub.canonicalContractId).not.toBe(
      seeded.initialContractId,
    );
    expect(
      ctx.registry.getVehicleDispatchability(
        seeded.canonicalVehicleId,
        "standard_taxi",
      ),
    ).toBe(true);

    // Verify contract history
    const contracts = ctx.registry
      .listContracts()
      .filter((c) => c.vehicleId === seeded.canonicalVehicleId);
    expect(contracts).toHaveLength(2);
    const oldContract = contracts.find(
      (c) => c.contractId === seeded.initialContractId,
    )!;
    expect(oldContract.supersededByContractId).toBe(
      approvedContractSub.canonicalContractId,
    );

    // 3. Submit and approve profile_correction for the expired driver
    const driverRenewalDraft = await ctx.submissionService.createRenewalDraft(
      seeded.fleetPartnerId,
      "fleet-manager-1",
      {
        submissionType: "profile_correction",
        subjectDriverId: seeded.canonicalDriverId,
        driverDraft: {
          professionalDriverLicenseExpiry: "2031-06-30",
          taxiDriverRegistrationExpiry: "2031-06-30",
        },
      },
    );
    const driverRenewalSubId = driverRenewalDraft.submission.submissionId;
    await seeded.addVerifiedDoc(
      driverRenewalSubId,
      "professional_driver_license",
      "2026-01-01",
      "2031-06-30",
    );
    await seeded.addVerifiedDoc(
      driverRenewalSubId,
      "taxi_driver_registration",
      "2026-01-01",
      "2031-06-30",
    );
    const driverRenewalDetail =
      await ctx.submissionService.getSupplySubmissionDetail(
        seeded.fleetPartnerId,
        driverRenewalSubId,
      );
    await ctx.submissionService.submitSupplySubmission(
      seeded.fleetPartnerId,
      driverRenewalSubId,
      "fleet-manager-1",
      { expectedRevisionNo: driverRenewalDetail.submission.revisionNo },
    );
    const driverRenewalSubmitted =
      await ctx.submissionService.getSupplySubmissionDetail(
        seeded.fleetPartnerId,
        driverRenewalSubId,
      );
    const driverRenewalInReview = await ctx.reviewService.startSubmissionReview(
      driverRenewalSubId,
      {
        expectedRevisionNo: driverRenewalSubmitted.submission.revisionNo,
        reasonCode: "manual_screening",
      },
      "platform-reviewer-3",
    );
    const approvedDriverRenewal = await ctx.reviewService.approveSubmission(
      driverRenewalSubId,
      {
        expectedRevisionNo: driverRenewalInReview.revisionNo,
        reasonCode: "all_documents_valid",
      },
      "platform-reviewer-3",
    );

    expect(approvedDriverRenewal.canonicalDriverId).toBe(
      seeded.canonicalDriverId,
    );
    const updatedDriver = ctx.registry
      .listDrivers()
      .find((d) => d.driverId === seeded.canonicalDriverId)!;
    expect(updatedDriver.licensesValid).toBe(true);
    expect(updatedDriver.professionalDriverLicenseExpiry).toBe("2031-06-30");
    expect(updatedDriver.taxiDriverRegistrationExpiry).toBe("2031-06-30");
    expect(
      ctx.registry.getDriverAvailability(
        seeded.canonicalDriverId,
        "standard_taxi",
      ),
    ).toBe(true);

    await ctx.submissionService.syncState();
    const readiness = await ctx.readinessService.listFleetPartnerReadiness(
      seeded.fleetPartnerId,
    );
    const driverReadiness = readiness.find(
      (r) =>
        r.subjectType === "driver" && r.subjectId === seeded.canonicalDriverId,
    )!;
    expect(driverReadiness.state).toBe("ready");
    expect(driverReadiness.reasonCodes).toEqual([]);
  });

  it("does not restore dispatchability on rejected renewal or when an unrelated hold (manual_hold or suspended driver) remains active", async () => {
    const ctx = createRenewalTestContext();
    const seeded = await onboardAndApproveFleetSupply(ctx);

    // Expire insurance AND place an explicit operator manual_hold on the vehicle
    await ctx.registry.activateInsurancePolicy(seeded.initialPolicyId, {
      startAt: "2019-01-01T00:00:00.000Z",
      endAt: "2020-01-01T23:59:59.000Z",
    } as any);
    ctx.registry.updateVehicleCompliance(seeded.canonicalVehicleId, {
      dispatchableFlag: false,
    });

    // 1. Rejected renewal submission never restores insurance or readiness
    const rejectedDraft = await ctx.submissionService.createRenewalDraft(
      seeded.fleetPartnerId,
      "fleet-manager-1",
      {
        submissionType: "insurance_update",
        subjectVehicleId: seeded.canonicalVehicleId,
      },
    );
    await seeded.addVerifiedDoc(
      rejectedDraft.submission.submissionId,
      "insurance_policy",
      "2026-01-01",
      "2030-12-31",
    );
    const beforeRejectSubmit =
      await ctx.submissionService.getSupplySubmissionDetail(
        seeded.fleetPartnerId,
        rejectedDraft.submission.submissionId,
      );
    await ctx.submissionService.submitSupplySubmission(
      seeded.fleetPartnerId,
      rejectedDraft.submission.submissionId,
      "fleet-manager-1",
      { expectedRevisionNo: beforeRejectSubmit.submission.revisionNo },
    );
    const rejectSubmitted =
      await ctx.submissionService.getSupplySubmissionDetail(
        seeded.fleetPartnerId,
        rejectedDraft.submission.submissionId,
      );
    const rejectInReview = await ctx.reviewService.startSubmissionReview(
      rejectedDraft.submission.submissionId,
      {
        expectedRevisionNo: rejectSubmitted.submission.revisionNo,
        reasonCode: "manual_screening",
      },
      "platform-reviewer-4",
    );
    const rejected = await ctx.reviewService.rejectSubmission(
      rejectedDraft.submission.submissionId,
      {
        expectedRevisionNo: rejectInReview.revisionNo,
        reasonCode: "forged_document",
        comment: "Policy number could not be verified with insurer.",
      },
      "platform-reviewer-4",
    );
    expect(rejected.status).toBe("rejected");
    expect(
      ctx.registry
        .listVehicles()
        .find((v) => v.vehicleId === seeded.canonicalVehicleId)!
        .insuranceStatus,
    ).toBe("expired");
    expect(
      ctx.registry.getVehicleDispatchability(
        seeded.canonicalVehicleId,
        "standard_taxi",
      ),
    ).toBe(false);

    // 2. Approved insurance renewal updates insurance to valid, but preserves manual_hold!
    await ctx.submissionService.syncState();
    const validDraft = await ctx.submissionService.createRenewalDraft(
      seeded.fleetPartnerId,
      "fleet-manager-1",
      {
        submissionType: "insurance_update",
        subjectVehicleId: seeded.canonicalVehicleId,
      },
    );
    await seeded.addVerifiedDoc(
      validDraft.submission.submissionId,
      "insurance_policy",
      "2026-01-01",
      "2030-12-31",
    );
    const beforeValidSubmit =
      await ctx.submissionService.getSupplySubmissionDetail(
        seeded.fleetPartnerId,
        validDraft.submission.submissionId,
      );
    await ctx.submissionService.submitSupplySubmission(
      seeded.fleetPartnerId,
      validDraft.submission.submissionId,
      "fleet-manager-1",
      { expectedRevisionNo: beforeValidSubmit.submission.revisionNo },
    );
    const validSubmitted =
      await ctx.submissionService.getSupplySubmissionDetail(
        seeded.fleetPartnerId,
        validDraft.submission.submissionId,
      );
    const validInReview = await ctx.reviewService.startSubmissionReview(
      validDraft.submission.submissionId,
      {
        expectedRevisionNo: validSubmitted.submission.revisionNo,
        reasonCode: "manual_screening",
      },
      "platform-reviewer-4",
    );
    await ctx.reviewService.approveSubmission(
      validDraft.submission.submissionId,
      {
        expectedRevisionNo: validInReview.revisionNo,
        reasonCode: "all_documents_valid",
      },
      "platform-reviewer-4",
    );

    const vehicleAfterInsuranceRenewal = ctx.registry
      .listVehicles()
      .find((v) => v.vehicleId === seeded.canonicalVehicleId)!;
    expect(vehicleAfterInsuranceRenewal.insuranceStatus).toBe("valid");
    expect(
      vehicleAfterInsuranceRenewal.supplyLifecycle.dispatch.blockedReasons,
    ).toContain("manual_hold");
    expect(vehicleAfterInsuranceRenewal.dispatchableFlag).toBe(false);
    expect(
      ctx.registry.getVehicleDispatchability(
        seeded.canonicalVehicleId,
        "standard_taxi",
      ),
    ).toBe(false);
  });

  it("verifies V0134 migration DDL and rolls back canonical renewal + R14 supersession + submission approval atomically on DB transaction or volatile write failure", async () => {
    const v0134Sql = readFileSync(
      resolve(
        process.cwd(),
        "infra/migrations/V0134__approved_supply_renewal.sql",
      ),
      "utf8",
    );
    expect(v0134Sql).toContain(
      "DROP INDEX IF EXISTS fleet.idx_vehicle_draft_partner_plate_active",
    );
    expect(v0134Sql).toContain(
      "CREATE INDEX IF NOT EXISTS idx_vehicle_supply_drafts_plate_no",
    );
    expect(v0134Sql).toContain(
      "CREATE INDEX IF NOT EXISTS idx_supply_submissions_partner_subject_vehicle",
    );
    expect(v0134Sql).toContain(
      "CREATE INDEX IF NOT EXISTS idx_supply_submissions_canonical_vehicle_status",
    );
    expect(v0134Sql).toContain(
      "CHECK (entity_type IN ('driver', 'policy', 'contract'))",
    );

    const ctx = createRenewalTestContext();
    const seeded = await onboardAndApproveFleetSupply(ctx);

    // Expire policy and create an in_review insurance_update submission
    await ctx.registry.activateInsurancePolicy(seeded.initialPolicyId, {
      startAt: "2019-01-01T00:00:00.000Z",
      endAt: "2020-01-01T23:59:59.000Z",
    } as any);
    const draft = await ctx.submissionService.createRenewalDraft(
      seeded.fleetPartnerId,
      "fleet-manager-1",
      {
        submissionType: "insurance_update",
        subjectVehicleId: seeded.canonicalVehicleId,
      },
    );
    const renewalSubId = draft.submission.submissionId;
    await seeded.addVerifiedDoc(
      renewalSubId,
      "insurance_policy",
      "2026-01-01",
      "2030-12-31",
    );
    const detail = await ctx.submissionService.getSupplySubmissionDetail(
      seeded.fleetPartnerId,
      renewalSubId,
    );
    await ctx.submissionService.submitSupplySubmission(
      seeded.fleetPartnerId,
      renewalSubId,
      "fleet-manager-1",
      { expectedRevisionNo: detail.submission.revisionNo },
    );
    const submitted = await ctx.submissionService.getSupplySubmissionDetail(
      seeded.fleetPartnerId,
      renewalSubId,
    );
    const inReview = await ctx.reviewService.startSubmissionReview(
      renewalSubId,
      {
        expectedRevisionNo: submitted.submission.revisionNo,
        reasonCode: "manual_screening",
      },
      "platform-reviewer-tx",
    );

    // 1. Volatile no-DB mode: if submissionRepository.persistChanges throws on writing status=approved,
    // canonical policy history, vehicle lifecycle, and R14 pending events remain untouched!
    await ctx.registryRepository.insertExpiryEvent({
      eventId: randomUUID(),
      scope: "global",
      entityType: "policy",
      entityId: seeded.initialPolicyId,
      credentialType: "preexpiry:insurance_policy:30",
      sourceFingerprint: `volatile-tx-policy-30-${seeded.initialPolicyId}`,
      sourceExpiryAt: "2020-01-01T23:59:59.000Z",
    });
    const origPersistChanges = ctx.submissionRepository.persistChanges.bind(
      ctx.submissionRepository,
    );
    const volatilePersistSpy = vi
      .spyOn(ctx.submissionRepository, "persistChanges")
      .mockImplementation(async (changes) => {
        if (changes.submissions?.some((s) => s.status === "approved")) {
          throw new Error("CONTROLLED_SUBMISSION_APPROVAL_WRITE_FAILURE");
        }
        return origPersistChanges(changes);
      });

    await expect(
      ctx.reviewService.approveSubmission(
        renewalSubId,
        {
          expectedRevisionNo: inReview.revisionNo,
          reasonCode: "all_documents_valid",
        },
        "platform-reviewer-tx",
      ),
    ).rejects.toThrow("CONTROLLED_SUBMISSION_APPROVAL_WRITE_FAILURE");
    volatilePersistSpy.mockRestore();

    const policiesAfterVolatileFail = ctx.registry
      .listPolicies()
      .filter((p) => p.vehicleId === seeded.canonicalVehicleId);
    expect(policiesAfterVolatileFail).toHaveLength(1);
    expect(
      policiesAfterVolatileFail[0]?.supersededByPolicyId ?? null,
    ).toBeNull();
    const activeVolatileEvents =
      await ctx.registryRepository.findActiveExpiryEventsForEntity(
        "policy",
        seeded.initialPolicyId,
        "preexpiry:insurance_policy:30",
      );
    expect(activeVolatileEvents).toHaveLength(1);
    expect(activeVolatileEvents[0]?.status).toBe("pending");

    // 2. Simulate a DB transaction where persistChangesWithExecutor + R14 supersession run on the shared executor,
    // and transitionSubmissionStatusWithExecutor throws before COMMIT:
    const executedSteps: string[] = [];
    const fakeExecutor = { query: vi.fn() } as any;
    vi.spyOn(ctx.submissionRepository, "isEnabled").mockReturnValue(true);
    vi.spyOn(ctx.registryRepository, "isEnabled").mockReturnValue(true);
    vi.spyOn(ctx.submissionRepository, "withTransaction").mockImplementation(
      async (fn) => {
        executedSteps.push("BEGIN");
        try {
          const res = await fn(fakeExecutor);
          executedSteps.push("COMMIT");
          return res;
        } catch (err) {
          executedSteps.push("ROLLBACK");
          throw err;
        }
      },
    );
    vi.spyOn(ctx.submissionRepository, "lockSubmission").mockResolvedValue({
      ...inReview,
    });
    vi.spyOn(
      ctx.submissionRepository,
      "loadApprovalArtifacts",
    ).mockResolvedValue({
      driverDraft: null,
      vehicleDraft: draft.vehicleDraft,
      documents: ctx.submissionService.listDocumentsForSubmission(renewalSubId),
    });
    vi.spyOn(
      ctx.registryRepository,
      "readVehicleCommandState",
    ).mockResolvedValue({
      vehicle: ctx.registry
        .listVehicles()
        .find((v) => v.vehicleId === seeded.canonicalVehicleId)!,
      contracts: ctx.registry
        .listContracts()
        .filter((c) => c.vehicleId === seeded.canonicalVehicleId),
      policies: ctx.registry
        .listPolicies()
        .filter((p) => p.vehicleId === seeded.canonicalVehicleId),
      exclusivities: ctx.registry
        .listExclusivities()
        .filter((e) => e.vehicleId === seeded.canonicalVehicleId),
    });
    vi.spyOn(
      ctx.registryRepository,
      "persistChangesWithExecutor",
    ).mockImplementation(async (exec) => {
      expect(exec).toBe(fakeExecutor);
      executedSteps.push("PERSIST_CANONICAL_RENEWAL");
    });
    vi.spyOn(
      ctx.registryRepository,
      "supersedeActiveExpiryEventsForEntity",
    ).mockImplementation(async (_type, _id, _cred, _reason, exec) => {
      expect(exec).toBe(fakeExecutor);
      executedSteps.push("SUPERSEDE_R14_EXPIRY_EVENTS");
      return 1;
    });
    vi.spyOn(
      ctx.registryRepository,
      "findActiveExpiryEventsForEntity",
    ).mockResolvedValue([]);
    vi.spyOn(
      ctx.submissionRepository,
      "transitionSubmissionStatus",
    ).mockImplementation(async () => {
      executedSteps.push("TRANSITION_SUBMISSION_FAILED");
      throw new Error("SIMULATED_DB_TRANSITION_ERROR");
    });

    await expect(
      ctx.reviewService.approveSubmission(
        renewalSubId,
        {
          expectedRevisionNo: inReview.revisionNo,
          reasonCode: "all_documents_valid",
        },
        "platform-reviewer-tx",
      ),
    ).rejects.toThrow("SIMULATED_DB_TRANSITION_ERROR");

    // Verify all steps ran on the shared executor and rolled back without publishing to in-memory registry
    expect(executedSteps).toEqual([
      "BEGIN",
      "PERSIST_CANONICAL_RENEWAL",
      "SUPERSEDE_R14_EXPIRY_EVENTS",
      "SUPERSEDE_R14_EXPIRY_EVENTS",
      "TRANSITION_SUBMISSION_FAILED",
      "ROLLBACK",
    ]);
    expect(
      ctx.registry
        .listPolicies()
        .filter((p) => p.vehicleId === seeded.canonicalVehicleId),
    ).toHaveLength(1);
    expect(
      ctx.registry
        .listVehicles()
        .find((v) => v.vehicleId === seeded.canonicalVehicleId)!
        .insuranceStatus,
    ).toBe("expired");
  });

  it("reads real approval-provisioned driver affiliation and does not duplicate on any renewal type", async () => {
    const ctx = createRenewalTestContext();
    const seeded = await onboardAndApproveFleetSupply(ctx);

    const initialAffiliations = (
      await ctx.fleetPartnerService.listCanonicalFleetPartnerDrivers(
        seeded.fleetPartnerId,
      )
    ).filter((aff) => aff.driverId === seeded.canonicalDriverId);
    expect(initialAffiliations).toHaveLength(1);
    expect(initialAffiliations[0]).toMatchObject({
      driverId: seeded.canonicalDriverId,
      fleetPartnerId: seeded.fleetPartnerId,
      affiliationType: "contracted_under",
      effectiveUntil: null,
    });
    expect(
      ctx.fleetPartnerService
        .listPortalDrivers(seeded.fleetPartnerId)
        .some((driver) => driver.driverId === seeded.canonicalDriverId),
    ).toBe(true);

    const approveRenewal = async (
      submissionType:
        | "profile_correction"
        | "insurance_update"
        | "contract_update",
      docType: SupplyDocumentRecord["documentType"],
    ) => {
      const created = await ctx.submissionService.createRenewalDraft(
        seeded.fleetPartnerId,
        "fleet-manager-1",
        submissionType === "profile_correction"
          ? {
              submissionType,
              subjectDriverId: seeded.canonicalDriverId,
              driverDraft: {
                professionalDriverLicenseExpiry: "2031-12-31",
                taxiDriverRegistrationExpiry: "2031-12-31",
              },
            }
          : {
              submissionType,
              subjectVehicleId: seeded.canonicalVehicleId,
            },
      );
      const subId = created.submission.submissionId;
      await seeded.addVerifiedDoc(subId, docType, "2026-01-01", "2031-12-31");
      const beforeSubmit =
        await ctx.submissionService.getSupplySubmissionDetail(
          seeded.fleetPartnerId,
          subId,
        );
      await ctx.submissionService.submitSupplySubmission(
        seeded.fleetPartnerId,
        subId,
        "fleet-manager-1",
        { expectedRevisionNo: beforeSubmit.submission.revisionNo },
      );
      const submitted = await ctx.submissionService.getSupplySubmissionDetail(
        seeded.fleetPartnerId,
        subId,
      );
      const inReview = await ctx.reviewService.startSubmissionReview(
        subId,
        {
          expectedRevisionNo: submitted.submission.revisionNo,
          reasonCode: "manual_screening",
        },
        "platform-reviewer-ren",
      );
      return ctx.reviewService.approveSubmission(
        subId,
        {
          expectedRevisionNo: inReview.revisionNo,
          reasonCode: "all_documents_valid",
        },
        "platform-reviewer-ren",
      );
    };

    await approveRenewal("profile_correction", "professional_driver_license");
    await approveRenewal("insurance_update", "insurance_policy");
    await approveRenewal("contract_update", "fleet_participation_contract");

    const afterRenewals = (
      await ctx.fleetPartnerService.listCanonicalFleetPartnerDrivers(
        seeded.fleetPartnerId,
      )
    ).filter((aff) => aff.driverId === seeded.canonicalDriverId);
    expect(afterRenewals).toEqual(initialAffiliations);
  });
});

describe("vehicle service category after an approved renewal", () => {
  type Context = ReturnType<typeof createRenewalTestContext>;
  type Seeded = Awaited<ReturnType<typeof onboardAndApproveFleetSupply>>;
  type VehicleRenewal = "contract_update" | "insurance_update";

  /** Takes a vehicle renewal up to the point where a reviewer can approve it. */
  async function openVehicleRenewal(
    ctx: Context,
    seeded: Seeded,
    submissionType: VehicleRenewal,
    codes?: string[],
    edit?: (created: SupplySubmissionDetail) => Promise<unknown>,
  ) {
    const created = await ctx.submissionService.createRenewalDraft(
      seeded.fleetPartnerId,
      "fleet-manager-1",
      {
        submissionType,
        subjectVehicleId: seeded.canonicalVehicleId,
        ...(codes
          ? { vehicleDraft: { supportedServiceProductCodes: codes } }
          : {}),
      },
    );
    const submissionId = created.submission.submissionId;
    await edit?.(created);
    await seeded.addVerifiedDoc(
      submissionId,
      submissionType === "contract_update"
        ? "fleet_participation_contract"
        : "insurance_policy",
      "2025-01-01",
      "2031-12-31",
    );
    const documented = await ctx.submissionService.getSupplySubmissionDetail(
      seeded.fleetPartnerId,
      submissionId,
    );
    await ctx.submissionService.submitSupplySubmission(
      seeded.fleetPartnerId,
      submissionId,
      "fleet-manager-1",
      { expectedRevisionNo: documented.submission.revisionNo },
    );
    const submitted = await ctx.submissionService.getSupplySubmissionDetail(
      seeded.fleetPartnerId,
      submissionId,
    );
    const inReview = await ctx.reviewService.startSubmissionReview(
      submissionId,
      {
        expectedRevisionNo: submitted.submission.revisionNo,
        reasonCode: "manual_screening",
      },
      "platform-reviewer-ren",
    );
    return () =>
      ctx.reviewService.approveSubmission(
        submissionId,
        {
          expectedRevisionNo: inReview.revisionNo,
          reasonCode: "all_documents_valid",
        },
        "platform-reviewer-ren",
      );
  }

  function recorded(ctx: Context, seeded: Seeded) {
    const contracts = ctx.registry
      .listContracts()
      .filter((row) => row.vehicleId === seeded.canonicalVehicleId);
    return {
      vehicle: ctx.registry
        .listVehicles()
        .find((row) => row.vehicleId === seeded.canonicalVehicleId)!
        .supportedServiceBuckets,
      contract: contracts.find((row) => !row.supersededByContractId)!
        .serviceScope,
      contractCount: contracts.length,
    };
  }

  function candidateFor(ctx: Context, seeded: Seeded) {
    return (["standard_taxi", "business_dispatch"] as const).filter((bucket) =>
      ctx.registry
        .getEligibleCandidates(
          bucket,
          { lat: 25.04, lng: 121.56 },
          { requestingOperatorId: seeded.fleetPartnerId },
        )
        .some((row) => row.vehicleId === seeded.canonicalVehicleId),
    );
  }

  /** The driver accepts both categories, so only the vehicle decides below. */
  async function seedVehicle(businessDispatch: boolean) {
    const ctx = createRenewalTestContext();
    const seeded = await onboardAndApproveFleetSupply(ctx, {
      businessDispatch,
    });
    // This admin command refuses to run without storage; stand in for the
    // database for this one call only.
    const storage = [
      vi.spyOn(ctx.registryRepository, "isEnabled").mockReturnValue(true),
      vi.spyOn(ctx.registryRepository, "persistChanges").mockResolvedValue(),
    ];
    await ctx.registry.updateDriverServiceBuckets(seeded.canonicalDriverId, {
      supportedServiceBuckets: ["standard_taxi", "business_dispatch"],
    });
    storage.forEach((spy) => spy.mockRestore());
    return { ctx, seeded };
  }

  const BOTH: Phase1ServiceBucket[] = ["standard_taxi", "business_dispatch"];
  const CHANGES: Array<
    [from: Phase1ServiceBucket, codes: string[], to: Phase1ServiceBucket[]]
  > = [
    ["standard_taxi", ["enterprise_dispatch"], ["business_dispatch"]],
    ["standard_taxi", ["insurance_replacement"], ["business_dispatch"]],
    ["standard_taxi", ["travel_partner"], ["business_dispatch"]],
    ["business_dispatch", ["taxi_realtime"], ["standard_taxi"]],
    ["standard_taxi", ["taxi_realtime", "enterprise_dispatch"], BOTH],
    ["business_dispatch", ["taxi_realtime", "enterprise_dispatch"], BOTH],
  ];

  it.each(CHANGES)(
    "moves an official %s vehicle renewed with %j to %j in the record and in dispatch",
    async (from, codes, to) => {
      const { ctx, seeded } = await seedVehicle(from === "business_dispatch");
      expect(recorded(ctx, seeded)).toEqual({
        vehicle: [from],
        contract: from,
        contractCount: 1,
      });
      expect(candidateFor(ctx, seeded)).toEqual([from]);

      const approve = await openVehicleRenewal(
        ctx,
        seeded,
        "contract_update",
        codes,
      );
      // Nothing moves until the reviewer approves.
      expect(recorded(ctx, seeded).vehicle).toEqual([from]);
      await approve();

      expect(recorded(ctx, seeded)).toEqual({
        vehicle: to,
        contract: to.join(","),
        contractCount: 2,
      });
      expect(candidateFor(ctx, seeded)).toEqual(to);
    },
  );

  it.each([false, true])(
    "keeps the category when a contract renewal submits no service change (enterprise_dispatch: %s)",
    async (businessDispatch) => {
      const { ctx, seeded } = await seedVehicle(businessDispatch);
      const bucket = businessDispatch ? "business_dispatch" : "standard_taxi";
      const approve = await openVehicleRenewal(ctx, seeded, "contract_update");
      await approve();
      expect(recorded(ctx, seeded)).toEqual({
        vehicle: [bucket],
        contract: bucket,
        contractCount: 2,
      });
      expect(candidateFor(ctx, seeded)).toEqual([bucket]);
    },
  );

  it("keeps the category when the approved submission carries no service codes at all", async () => {
    const { ctx, seeded } = await seedVehicle(true);
    const detail = await ctx.submissionService.getSupplySubmissionDetail(
      seeded.fleetPartnerId,
      seeded.vehicleSubId,
    );
    for (const vehicleDraft of [
      null,
      { ...detail.vehicleDraft!, supportedServiceProductCodes: [] },
    ]) {
      await ctx.registry.provisionFromSubmission(null, {
        submission: {
          ...detail.submission,
          submissionType: "contract_update",
          status: "in_review",
          subjectVehicleId: seeded.canonicalVehicleId,
        },
        driverDraft: null,
        vehicleDraft,
        documents: detail.documents,
        approvedAt: "2026-12-01T00:00:00.000Z",
        reviewerId: "platform-reviewer-ren",
      });
      expect(recorded(ctx, seeded)).toMatchObject({
        vehicle: ["business_dispatch"],
        contract: "business_dispatch",
      });
    }
  });

  it("carries over the contract in force, whatever order storage returns the history in", async () => {
    const { ctx, seeded } = await seedVehicle(false);
    const approve = await openVehicleRenewal(ctx, seeded, "contract_update", [
      "enterprise_dispatch",
    ]);
    await approve();
    const detail = await ctx.submissionService.getSupplySubmissionDetail(
      seeded.fleetPartnerId,
      seeded.vehicleSubId,
    );
    const ofVehicle = (row: { vehicleId: string }) =>
      row.vehicleId === seeded.canonicalVehicleId;
    const history = ctx.registry.listContracts().filter(ofVehicle);
    const [current, superseded] = [
      history.find((row) => !row.supersededByContractId)!,
      history.find((row) => row.supersededByContractId)!,
    ];
    vi.spyOn(ctx.registryRepository, "isEnabled").mockReturnValue(true);
    vi.spyOn(
      ctx.registryRepository,
      "persistChangesWithExecutor",
    ).mockResolvedValue();
    vi.spyOn(
      ctx.registryRepository,
      "supersedeActiveExpiryEventsForEntity",
    ).mockResolvedValue(0);
    vi.spyOn(
      ctx.registryRepository,
      "findActiveExpiryEventsForEntity",
    ).mockResolvedValue([]);
    // PostgreSQL orders contracts by their random id, so either may be first.
    for (const contracts of [
      [current, superseded],
      [superseded, current],
    ]) {
      vi.spyOn(
        ctx.registryRepository,
        "readVehicleCommandState",
      ).mockResolvedValue({
        vehicle: ctx.registry.listVehicles().find(ofVehicle)!,
        contracts,
        policies: ctx.registry.listPolicies().filter(ofVehicle),
        exclusivities: ctx.registry.listExclusivities().filter(ofVehicle),
      });
      const result = await ctx.registry.provisionFromSubmission(
        { query: vi.fn() } as never,
        {
          submission: {
            ...detail.submission,
            submissionType: "contract_update",
            status: "in_review",
            subjectVehicleId: seeded.canonicalVehicleId,
          },
          driverDraft: null,
          vehicleDraft: null,
          documents: detail.documents,
          approvedAt: "2026-12-01T00:00:00.000Z",
          reviewerId: "platform-reviewer-ren",
        },
      );
      expect(
        result.stagedChanges!.contracts!.find(
          (row) => row.contractId === result.canonicalContractId,
        )!.serviceScope,
      ).toBe("business_dispatch");
      expect(
        result.stagedChanges!.vehicles![0]!.supportedServiceBuckets,
      ).toEqual(["business_dispatch"]);
    }
  });

  it("does not change the category on an insurance renewal, even when its draft names other services", async () => {
    const { ctx, seeded } = await seedVehicle(false);
    const approve = await openVehicleRenewal(ctx, seeded, "insurance_update", [
      "enterprise_dispatch",
    ]);
    const approved = await approve();
    expect(approved.canonicalPolicyId).not.toBe(seeded.initialPolicyId);
    expect(recorded(ctx, seeded)).toEqual({
      vehicle: ["standard_taxi"],
      contract: "standard_taxi",
      contractCount: 1,
    });
    expect(candidateFor(ctx, seeded)).toEqual(["standard_taxi"]);
  });

  /** What the fleet form fills in, and sends back unless someone changes it. */
  async function offeredCodes(ctx: Context, seeded: Seeded) {
    const { vehicles } = await ctx.submissionService.listRenewalTargets(
      seeded.fleetPartnerId,
    );
    return vehicles.find((row) => row.vehicleId === seeded.canonicalVehicleId)!
      .supportedServiceProductCodes;
  }

  /** The services, record and dispatch result that no renewal below may move. */
  async function currentServices(ctx: Context, seeded: Seeded) {
    const { vehicle, contract } = recorded(ctx, seeded);
    return {
      vehicle,
      contract,
      candidate: candidateFor(ctx, seeded),
      offered: await offeredCodes(ctx, seeded),
    };
  }

  const TAXI = {
    vehicle: ["standard_taxi"],
    contract: "standard_taxi",
    candidate: ["standard_taxi"],
    offered: ["taxi_realtime"],
  };
  const BUSINESS = {
    vehicle: ["business_dispatch"],
    contract: "business_dispatch",
    candidate: ["business_dispatch"],
    offered: ["enterprise_dispatch"],
  };
  const MIXED = {
    vehicle: BOTH,
    contract: BOTH.join(","),
    candidate: BOTH,
    offered: ["travel_partner", "taxi_reservation"],
  };

  describe.each([
    ["taxi", TAXI, ["enterprise_dispatch"]],
    ["taxi", TAXI, ["taxi_realtime", "insurance_replacement"]],
    ["business", BUSINESS, ["taxi_realtime"]],
    ["business", BUSINESS, ["insurance_replacement"]],
    ["business", BUSINESS, ["enterprise_dispatch", "taxi_realtime"]],
    ["mixed", MIXED, ["taxi_realtime"]],
    ["mixed", MIXED, ["enterprise_dispatch"]],
  ])("%s vehicle", (_name, services, insuranceCodes) => {
    it.each(["omits the services", "returns what the form offered"])(
      `after an insurance renewal naming ${insuranceCodes.join("+")}, keeps its services when a contract renewal %s`,
      async (route) => {
        const { ctx, seeded } = await seedVehicle(services === BUSINESS);
        if (services === MIXED) {
          await (
            await openVehicleRenewal(
              ctx,
              seeded,
              "contract_update",
              services.offered,
            )
          )();
        }
        await (
          await openVehicleRenewal(
            ctx,
            seeded,
            "insurance_update",
            insuranceCodes,
          )
        )();
        const approveContract = await openVehicleRenewal(
          ctx,
          seeded,
          "contract_update",
          route === "omits the services"
            ? undefined
            : await offeredCodes(ctx, seeded),
        );
        await approveContract();
        expect(await currentServices(ctx, seeded)).toEqual(services);

        // Nor does the next insurance renewal start from the old insurance one.
        let started: string[] | undefined;
        await (
          await openVehicleRenewal(
            ctx,
            seeded,
            "insurance_update",
            undefined,
            async (created) => {
              started = created.vehicleDraft!.supportedServiceProductCodes;
            },
          )
        )();
        expect(started).toEqual(services.offered);
        expect(await currentServices(ctx, seeded)).toEqual(services);
      },
    );
  });

  it.each(["renewal", "vehicle"])(
    "keeps the services when an insurance draft is edited through the %s update to name others",
    async (route) => {
      const { ctx, seeded } = await seedVehicle(false);
      await (
        await openVehicleRenewal(
          ctx,
          seeded,
          "insurance_update",
          undefined,
          async ({ submission, vehicleDraft }) => {
            const { submissionId, revisionNo } = submission;
            const supportedServiceProductCodes = ["enterprise_dispatch"];
            const { submissionId: _id, ...fields } = vehicleDraft!;
            const edited =
              route === "renewal"
                ? await ctx.submissionService.updateRenewalDraft(
                    seeded.fleetPartnerId,
                    submissionId,
                    "fleet-manager-1",
                    {
                      expectedRevisionNo: revisionNo,
                      vehicleDraft: { supportedServiceProductCodes },
                    },
                  )
                : await ctx.submissionService.updateVehicleDraft(
                    seeded.fleetPartnerId,
                    submissionId,
                    "fleet-manager-1",
                    {
                      ...fields,
                      supportedServiceProductCodes,
                      expectedRevisionNo: revisionNo,
                    },
                  );
            expect(edited.vehicleDraft!.supportedServiceProductCodes).toEqual(
              supportedServiceProductCodes,
            );
          },
        )
      )();
      await (
        await openVehicleRenewal(ctx, seeded, "contract_update")
      )();
      expect(await currentServices(ctx, seeded)).toEqual(TAXI);
    },
  );

  it("follows an edit to the contract draft only when the edit names services", async () => {
    const { ctx, seeded } = await seedVehicle(false);
    await (
      await openVehicleRenewal(ctx, seeded, "insurance_update", [
        "enterprise_dispatch",
      ])
    )();
    const renewContract = async (edit: {
      luggageCapacity: number;
      supportedServiceProductCodes?: string[];
    }) =>
      (
        await openVehicleRenewal(
          ctx,
          seeded,
          "contract_update",
          undefined,
          ({ submission }) =>
            ctx.submissionService.updateRenewalDraft(
              seeded.fleetPartnerId,
              submission.submissionId,
              "fleet-manager-1",
              {
                expectedRevisionNo: submission.revisionNo,
                vehicleDraft: edit,
              },
            ),
        )
      )();

    await renewContract({ luggageCapacity: 3 });
    expect(await currentServices(ctx, seeded)).toEqual(TAXI);
    await renewContract({
      luggageCapacity: 3,
      supportedServiceProductCodes: ["enterprise_dispatch"],
    });
    expect(await currentServices(ctx, seeded)).toEqual(BUSINESS);
  });

  it("starts from the last approved change of services, not from an insurance renewal after it", async () => {
    const { ctx, seeded } = await seedVehicle(false);
    const renew = async (...args: [VehicleRenewal, string[]?]) => {
      // Approvals are ordered by their time, which has millisecond precision.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await (
        await openVehicleRenewal(ctx, seeded, ...args)
      )();
    };
    await renew("contract_update", ["enterprise_dispatch"]);
    await renew("contract_update", ["insurance_replacement"]);
    await renew("insurance_update", ["taxi_realtime"]);
    await renew("contract_update");
    expect(await currentServices(ctx, seeded)).toEqual({
      ...BUSINESS,
      offered: ["insurance_replacement"],
    });
  });

  /** Stands in for drafts approved before renewals updated the vehicle. */
  async function rewriteApprovedCodes(
    ctx: Context,
    seeded: Seeded,
    submissionType: "vehicle_onboarding" | "contract_update",
    codes: string[],
  ) {
    const state = await ctx.submissionRepository.loadState();
    const rewritten = state.submissions
      .filter((row) => row.submissionType === submissionType)
      .map((row) => ({
        ...state.vehicleDrafts.find(
          (draft) => draft.submissionId === row.submissionId,
        )!,
        supportedServiceProductCodes: codes,
      }));
    expect(rewritten).toHaveLength(1);
    await ctx.submissionRepository.persistChanges({ vehicleDrafts: rewritten });
  }

  it("keeps the official services when an older contract draft on file disagrees with them", async () => {
    const { ctx, seeded } = await seedVehicle(false);
    await (
      await openVehicleRenewal(ctx, seeded, "contract_update")
    )();
    await rewriteApprovedCodes(ctx, seeded, "contract_update", [
      "enterprise_dispatch",
    ]);
    expect(await currentServices(ctx, seeded)).toEqual(TAXI);
    await (
      await openVehicleRenewal(ctx, seeded, "contract_update")
    )();
    expect(await currentServices(ctx, seeded)).toEqual(TAXI);
  });

  it.each([
    [false, ["insurance_replacement"], TAXI],
    [false, [], TAXI],
    [true, ["taxi_realtime"], { ...BUSINESS, offered: ["business_dispatch"] }],
  ] as const)(
    "names the official category itself when no approved draft matches it (enterprise_dispatch: %s, on file: %j)",
    async (businessDispatch, onFile, services) => {
      const { ctx, seeded } = await seedVehicle(businessDispatch);
      await rewriteApprovedCodes(ctx, seeded, "vehicle_onboarding", [
        ...onFile,
      ]);
      expect(await currentServices(ctx, seeded)).toEqual(services);
      await (
        await openVehicleRenewal(ctx, seeded, "contract_update")
      )();
      expect(await currentServices(ctx, seeded)).toEqual(services);
    },
  );

  it("leaves vehicle and contract untouched when the approval cannot be saved", async () => {
    const { ctx, seeded } = await seedVehicle(false);
    const approve = await openVehicleRenewal(ctx, seeded, "contract_update", [
      "enterprise_dispatch",
    ]);
    const before = {
      ...recorded(ctx, seeded),
      contracts: ctx.registry.listContracts(),
    };
    const persistChanges = ctx.submissionRepository.persistChanges.bind(
      ctx.submissionRepository,
    );
    const persistSpy = vi
      .spyOn(ctx.submissionRepository, "persistChanges")
      .mockImplementation(async (changes) => {
        if (changes.submissions?.some((row) => row.status === "approved")) {
          throw new Error("CONTROLLED_SUBMISSION_APPROVAL_WRITE_FAILURE");
        }
        return persistChanges(changes);
      });
    await expect(approve()).rejects.toThrow(
      "CONTROLLED_SUBMISSION_APPROVAL_WRITE_FAILURE",
    );
    persistSpy.mockRestore();
    expect({
      ...recorded(ctx, seeded),
      contracts: ctx.registry.listContracts(),
    }).toEqual(before);
    expect(candidateFor(ctx, seeded)).toEqual(["standard_taxi"]);

    // The same submission can still be approved afterwards.
    await approve();
    expect(recorded(ctx, seeded)).toEqual({
      vehicle: ["business_dispatch"],
      contract: "business_dispatch",
      contractCount: 2,
    });
  });
});
