import { createHash } from "node:crypto";
import {
  fleetStorageFixture,
  byteStream,
  fleetIdentity,
} from "../../../../tests/unit/helpers/fleet-document-fixture";
import type { IncomingMessage } from "node:http";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../src/common/api-envelope";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { BillingSettlementService } from "../../src/modules/billing-settlement/billing-settlement.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { FleetPartnerController } from "../../src/modules/fleet-partner/fleet-partner.controller";
import { FleetPartnerService } from "../../src/modules/fleet-partner/fleet-partner.service";
import { SupplyDocumentService } from "../../src/modules/fleet-partner/supply-document.service";
import { SupplyReadinessService } from "../../src/modules/fleet-partner/supply-readiness.service";
import { SupplyReviewService } from "../../src/modules/fleet-partner/supply-review.service";
import { SupplySubmissionRepository } from "../../src/modules/fleet-partner/supply-submission.repository";
import { SupplySubmissionService } from "../../src/modules/fleet-partner/supply-submission.service";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { VehicleEligibilityService } from "../../src/modules/vehicle-eligibility/vehicle-eligibility.service";

const VALID_CHECKSUM_A = createHash("sha256")
  .update(Buffer.alloc(1024, 0))
  .digest("hex");
const VALID_CHECKSUM_B = createHash("sha256")
  .update(Buffer.alloc(1024, 1))
  .digest("hex");
const VALID_CHECKSUM_C = createHash("sha256")
  .update(Buffer.alloc(1024, 2))
  .digest("hex");
const VALID_CHECKSUM_D = createHash("sha256")
  .update(Buffer.alloc(1024, 3))
  .digest("hex");
const VALID_CHECKSUM_E = createHash("sha256")
  .update(Buffer.alloc(1024, 4))
  .digest("hex");

type FixtureOptions = {
  useSeededReviewService?: boolean;
};

function buildSharedServices() {
  const auditNotificationService = new AuditNotificationService();
  const driverProfileService = new DriverProfileService(
    auditNotificationService,
  );
  const opsDispatchEventsService = new OpsDispatchEventsService(
    new EventEmitter2(),
  );
  const regulatoryRegistryService = new RegulatoryRegistryService(
    opsDispatchEventsService,
    auditNotificationService,
    driverProfileService,
  );
  const billingSettlementService = new BillingSettlementService(
    auditNotificationService,
  );
  billingSettlementService.publishDriverFeePlan({
    planName: "Demo Driver Fee Plan",
    version: "2026.04",
    serviceFeeBps: 1200,
    reimbursementMode: "platform_funded",
  });
  const callcenterService = new CallcenterService(auditNotificationService);
  const ownedMobilityTaskEventsService = new OwnedMobilityTaskEventsService(
    new EventEmitter2(),
  );
  const ownedMobilityService = new OwnedMobilityService(
    regulatoryRegistryService,
    auditNotificationService,
    callcenterService,
    ownedMobilityTaskEventsService,
    opsDispatchEventsService,
  );
  const fleetPartnerService = new FleetPartnerService(
    billingSettlementService,
    ownedMobilityService,
    regulatoryRegistryService,
  );
  const supplySubmissionRepository = new SupplySubmissionRepository();
  const supplySubmissionService = new SupplySubmissionService(
    supplySubmissionRepository,
    regulatoryRegistryService,
    auditNotificationService,
  );
  const { storage, store } = fleetStorageFixture();
  const supplyDocumentService = new SupplyDocumentService(
    supplySubmissionService,
    supplySubmissionRepository,
    storage,
  );
  const vehicleEligibilityService = new VehicleEligibilityService(
    regulatoryRegistryService,
  );
  const supplyReadinessService = new SupplyReadinessService(
    fleetPartnerService,
    regulatoryRegistryService,
    vehicleEligibilityService,
    supplySubmissionRepository,
  );

  return {
    store,
    auditNotificationService,
    fleetPartnerService,
    regulatoryRegistryService,
    supplySubmissionRepository,
    supplySubmissionService,
    supplyDocumentService,
    supplyReadinessService,
  };
}

function createFixture(options: FixtureOptions = {}) {
  const services = buildSharedServices();
  const supplyReviewService = options.useSeededReviewService
    ? new SupplyReviewService()
    : new SupplyReviewService(
        services.regulatoryRegistryService,
        services.supplySubmissionRepository,
      );

  return {
    ...services,
    controller: new FleetPartnerController(
      services.fleetPartnerService,
      services.supplySubmissionService,
      services.supplyDocumentService,
      supplyReviewService,
      services.supplyReadinessService,
    ),
    supplyReviewService,
  };
}

async function uploadDocument(
  controller: FleetPartnerController,
  submissionId: string,
  expectedRevisionNo: number,
  documentType:
    | "professional_driver_license"
    | "taxi_driver_registration"
    | "vehicle_registration"
    | "insurance_policy"
    | "fleet_participation_contract"
    | "other",
  originalFileName: string,
  checksumSha256: string,
) {
  const uploadUrl = await controller.createSupplyDocumentUploadUrl(
    "fleet-demo-001",
    "fleet-user-1",
    submissionId,
    {
      expectedRevisionNo,
      documentType,
      originalFileName,
      contentType: "application/pdf",
    },
    `req-upload-${documentType}`,
    { ...fleetIdentity, actorId: "fleet-user-1" },
  );

  const fill = [
    VALID_CHECKSUM_A,
    VALID_CHECKSUM_B,
    VALID_CHECKSUM_C,
    VALID_CHECKSUM_D,
    VALID_CHECKSUM_E,
  ].indexOf(checksumSha256);
  const request = Object.assign(byteStream(Buffer.alloc(1024, fill)), {
    headers: { "content-type": "application/octet-stream" },
  });
  await controller.uploadSupplyDocumentContent(
    "fleet-demo-001",
    submissionId,
    uploadUrl.data.objectKey,
    request as IncomingMessage,
    { ...fleetIdentity, actorId: "fleet-user-1" },
  );

  return controller.confirmSupplyDocumentUpload(
    "fleet-demo-001",
    "fleet-user-1",
    submissionId,
    {
      expectedRevisionNo,
      documentType,
      objectKey: uploadUrl.data.objectKey,
      originalFileName,
      contentType: "application/pdf",
      fileSize: 1024,
      checksumSha256,
      effectiveFrom: "2026-01-01",
      effectiveUntil: "2027-12-31",
    },
    `req-confirm-${documentType}`,
    { ...fleetIdentity, actorId: "fleet-user-1" },
  );
}

describe("FleetPartnerController portal routes", () => {
  it("returns partner-scoped dashboard, drivers, vehicles, trips, and quality metrics", async () => {
    const { controller } = createFixture();

    const dashboard = await controller.getPortalDashboard(
      "fleet-demo-001",
      "2026-03",
      "req-fleet-dashboard",
    );
    const drivers = controller.listPortalDrivers(
      "fleet-demo-001",
      "req-fleet-drivers",
    );
    const vehicles = controller.listPortalVehicles(
      "fleet-demo-001",
      "req-fleet-vehicles",
    );
    const trips = await controller.listPortalTrips(
      "fleet-demo-001",
      "2026-03",
      "req-fleet-trips",
    );
    const statements = await controller.listPortalFleetPartnerStatements(
      "fleet-demo-001",
      "2026-03",
      "req-fleet-statements",
    );
    const qualityMetrics = await controller.getPortalQualityMetrics(
      "fleet-demo-001",
      "2026-03",
      "req-fleet-quality",
    );

    expect(dashboard.data).toMatchObject({
      fleetPartnerId: "fleet-demo-001",
      periodMonth: "2026-03",
      activeDriverCount: 2,
      totalVehicleCount: 2,
      dispatchableVehicleCount: 1,
      completedTripCount: 3,
      inFlightTripCount: 0,
    });
    expect(drivers.data.items.map((item) => item.driverId)).toEqual([
      "drv-demo-001",
      "drv-demo-002",
    ]);
    expect(vehicles.data.items.map((item) => item.vehicleId)).toEqual([
      "veh-demo-001",
      "veh-demo-002",
    ]);
    expect(
      trips.data.items.every((item) =>
        ["drv-demo-001", "drv-demo-002"].includes(item.driverId),
      ),
    ).toBe(true);
    expect(statements.data.items[0]).toMatchObject({
      periodMonth: "2026-03",
      sponsorFundedTripCount: 1,
    });
    expect(qualityMetrics.data).toMatchObject({
      fleetPartnerId: "fleet-demo-001",
      periodMonth: "2026-03",
      totalCompletedTrips: 3,
      activeDriverCount: 2,
      nonDispatchableVehicleCount: 1,
    });
  });

  it("requires x-fleet-partner-id for portal routes", async () => {
    const { controller } = createFixture();

    await expect(
      controller.getPortalDashboard(undefined, "2026-03"),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("supports supply review action routes and admin listing", async () => {
    const { controller } = createFixture({ useSeededReviewService: true });
    const identity = {
      actorType: "platform_admin",
      actorId: "platform-reviewer-001",
      realm: "platform",
      authMode: "bootstrap_headers",
      roleFamilies: ["platform"],
      roles: [],
      scopes: [],
      tenantId: null,
      requestId: "req-bootstrap-review-001",
    } as const;

    const listEnvelope = await controller.listSupplyReviewSubmissions(
      "req-supply-review-list",
    );
    expect(listEnvelope.data.items.map((item) => item.submissionId)).toContain(
      "sup-sub-demo-001",
    );

    const startEnvelope = await controller.startSupplyReview(
      "sup-sub-demo-001",
      {
        expectedRevisionNo: 1,
        reasonCode: "manual_screening",
        comment: "Begin document review.",
      },
      identity,
      "req-supply-review-start",
    );

    expect(startEnvelope.data).toMatchObject({
      submissionId: "sup-sub-demo-001",
      status: "in_review",
      reviewStartedBy: "platform-reviewer-001",
    });
  });

  it("requires x-actor-id for supply review action routes", async () => {
    const { controller } = createFixture({ useSeededReviewService: true });

    await expect(
      controller.approveSupplySubmission(
        "sup-sub-demo-002",
        {
          expectedRevisionNo: 2,
          reasonCode: "all_documents_valid",
          comment: "Ready to approve.",
        },
        null,
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("supports the fleet-partner write flow through approval and readiness", async () => {
    const { controller, regulatoryRegistryService } = createFixture();

    const driverCreated = await controller.createDriverSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      {
        name: "Driver Supply Demo",
        mobile: "+886900999888",
        professionalDriverLicenseNo: "PDL-9988",
        professionalDriverLicenseExpiry: "2027-12-31",
        taxiDriverRegistrationNo: "TX-9988",
        taxiDriverRegistrationArea: "TPE",
        taxiDriverRegistrationExpiry: "2027-12-31",
        supportedServiceProductCodes: ["taxi_realtime"],
        preferredVehicleSubmissionId: null,
      },
      "req-supply-create-driver",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    const driverSubmissionId = driverCreated.data.submission.submissionId;

    const driverUpdated = await controller.updateDriverSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      driverSubmissionId,
      {
        expectedRevisionNo: 1,
        name: "Driver Supply Demo Updated",
        mobile: "+886900999889",
        professionalDriverLicenseNo: "PDL-9988",
        professionalDriverLicenseExpiry: "2027-12-31",
        taxiDriverRegistrationNo: "TX-9988",
        taxiDriverRegistrationArea: "TPE",
        taxiDriverRegistrationExpiry: "2027-12-31",
        supportedServiceProductCodes: ["taxi_realtime"],
        preferredVehicleSubmissionId: null,
      },
      "req-supply-update-driver",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    expect(driverUpdated.data.submission.revisionNo).toBe(2);

    await uploadDocument(
      controller,
      driverSubmissionId,
      2,
      "professional_driver_license",
      "driver-license.pdf",
      VALID_CHECKSUM_A,
    );
    await uploadDocument(
      controller,
      driverSubmissionId,
      3,
      "taxi_driver_registration",
      "taxi-registration.pdf",
      VALID_CHECKSUM_B,
    );

    const submittedDriver = await controller.submitSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      driverSubmissionId,
      { expectedRevisionNo: 4 },
      "req-supply-submit-driver",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    expect(submittedDriver.data.submission.status).toBe("submitted");

    const driverReviewIdentity = {
      actorType: "platform_admin",
      actorId: "platform-reviewer-010",
      realm: "platform",
      authMode: "bootstrap_headers",
      roleFamilies: ["platform"],
      roles: [],
      scopes: [],
      tenantId: null,
      requestId: "req-driver-reviewer",
    } as const;

    const startedDriverReview = await controller.startSupplyReview(
      driverSubmissionId,
      {
        expectedRevisionNo: 5,
        reasonCode: "manual_screening",
        comment: "Driver documents look complete.",
      },
      driverReviewIdentity,
      "req-start-driver-review",
    );
    expect(startedDriverReview.data.status).toBe("in_review");

    const revisionRequested = await controller.requestSupplyRevision(
      driverSubmissionId,
      {
        expectedRevisionNo: 6,
        reasonCode: "mobile_needs_confirmation",
        comment: "Please confirm the revised mobile number.",
      },
      driverReviewIdentity,
      "req-driver-revision-request",
    );
    expect(revisionRequested.data.status).toBe("needs_revision");

    const driverNeedsRevision = await controller.getSupplySubmissionDetail(
      "fleet-demo-001",
      driverSubmissionId,
      "req-driver-needs-revision-detail",
    );
    expect(driverNeedsRevision.data.submission).toMatchObject({
      status: "needs_revision",
      revisionNo: 7,
    });

    const revisionUploadUrl = await controller.createSupplyDocumentUploadUrl(
      "fleet-demo-001",
      "fleet-user-1",
      driverSubmissionId,
      {
        expectedRevisionNo: 7,
        documentType: "other",
        originalFileName: "driver-revision-note.pdf",
        contentType: "application/pdf",
      },
      "req-driver-revision-upload-url",
      fleetIdentity,
    );
    expect(revisionUploadUrl.data.objectKey).toContain(driverSubmissionId);

    const revisedDriver = await controller.updateDriverSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      driverSubmissionId,
      {
        expectedRevisionNo: 7,
        name: "Driver Supply Demo Final",
        mobile: "+886900999890",
        professionalDriverLicenseNo: "PDL-9988",
        professionalDriverLicenseExpiry: "2027-12-31",
        taxiDriverRegistrationNo: "TX-9988",
        taxiDriverRegistrationArea: "TPE",
        taxiDriverRegistrationExpiry: "2027-12-31",
        supportedServiceProductCodes: ["taxi_realtime"],
        preferredVehicleSubmissionId: null,
      },
      "req-supply-update-driver-after-revision",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    expect(revisedDriver.data.submission).toMatchObject({
      status: "needs_revision",
      revisionNo: 8,
    });

    const resubmittedDriver = await controller.submitSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      driverSubmissionId,
      { expectedRevisionNo: 8 },
      "req-supply-resubmit-driver",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    expect(resubmittedDriver.data.submission.status).toBe("submitted");

    const restartedDriverReview = await controller.startSupplyReview(
      driverSubmissionId,
      {
        expectedRevisionNo: 9,
        reasonCode: "manual_screening",
        comment: "Driver revision reviewed.",
      },
      driverReviewIdentity,
      "req-restart-driver-review",
    );
    expect(restartedDriverReview.data.status).toBe("in_review");

    const approvedDriver = await controller.approveSupplySubmission(
      driverSubmissionId,
      {
        expectedRevisionNo: 10,
        reasonCode: "all_documents_valid",
        comment: "Driver approved.",
      },
      driverReviewIdentity,
      "req-approve-driver",
    );
    expect(approvedDriver.data.status).toBe("approved");
    expect(approvedDriver.data.canonicalDriverId).toBeTruthy();

    const canonicalDriverId = approvedDriver.data.canonicalDriverId!;
    const driverAffiliation = await controller.createDriverFleetAffiliation(
      canonicalDriverId,
      {
        fleetPartnerId: "fleet-demo-001",
        affiliationType: "contracted_under",
        effectiveFrom: "2026-06-21T00:00:00.000Z",
        effectiveUntil: null,
        driverGroupId: null,
      },
      "req-driver-affiliation",
    );
    expect(driverAffiliation.data.driverId).toBe(canonicalDriverId);

    const vehicleCreated = await controller.createVehicleSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      {
        plateNo: "SUP-7788",
        licenseType: "taxi",
        brand: "Toyota",
        model: "Sienta",
        modelYear: 2024,
        seatCount: 5,
        luggageCapacity: 3,
        businessArea: "TPE",
        supportedServiceProductCodes: ["taxi_realtime"],
        airportTransferEligible: false,
        fixedFareAllowed: false,
        currentDriverSubmissionId: driverSubmissionId,
        doorCount: 4,
        color: "yellow",
      },
      "req-supply-create-vehicle",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    const vehicleSubmissionId = vehicleCreated.data.submission.submissionId;

    const vehicleUpdated = await controller.updateVehicleSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      vehicleSubmissionId,
      {
        expectedRevisionNo: 1,
        plateNo: "SUP-7788",
        licenseType: "taxi",
        brand: "Toyota",
        model: "Sienta Hybrid",
        modelYear: 2024,
        seatCount: 5,
        luggageCapacity: 4,
        businessArea: "TPE",
        supportedServiceProductCodes: ["taxi_realtime"],
        airportTransferEligible: false,
        fixedFareAllowed: false,
        currentDriverSubmissionId: driverSubmissionId,
        doorCount: 4,
        color: "yellow",
      },
      "req-supply-update-vehicle",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    expect(vehicleUpdated.data.submission.revisionNo).toBe(2);

    await uploadDocument(
      controller,
      vehicleSubmissionId,
      2,
      "vehicle_registration",
      "vehicle-registration.pdf",
      VALID_CHECKSUM_C,
    );
    await uploadDocument(
      controller,
      vehicleSubmissionId,
      3,
      "insurance_policy",
      "insurance-policy.pdf",
      VALID_CHECKSUM_D,
    );
    await uploadDocument(
      controller,
      vehicleSubmissionId,
      4,
      "fleet_participation_contract",
      "fleet-contract.pdf",
      VALID_CHECKSUM_E,
    );

    const submissions = await controller.listSupplySubmissions(
      "fleet-demo-001",
      {},
      "req-list-submissions",
    );
    expect(
      submissions.data.items.map((item) => item.submission.submissionId),
    ).toEqual(
      expect.arrayContaining([driverSubmissionId, vehicleSubmissionId]),
    );

    const submittedVehicle = await controller.submitSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      vehicleSubmissionId,
      { expectedRevisionNo: 5 },
      "req-supply-submit-vehicle",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    expect(submittedVehicle.data.submission.status).toBe("submitted");

    const vehicleReviewIdentity = {
      actorType: "platform_admin",
      actorId: "platform-reviewer-011",
      realm: "platform",
      authMode: "bootstrap_headers",
      roleFamilies: ["platform"],
      roles: [],
      scopes: [],
      tenantId: null,
      requestId: "req-vehicle-reviewer",
    } as const;

    const startedVehicleReview = await controller.startSupplyReview(
      vehicleSubmissionId,
      {
        expectedRevisionNo: 6,
        reasonCode: "manual_screening",
        comment: "Vehicle documents ready for approval.",
      },
      vehicleReviewIdentity,
      "req-start-vehicle-review",
    );
    expect(startedVehicleReview.data.status).toBe("in_review");

    const approvedVehicle = await controller.approveSupplySubmission(
      vehicleSubmissionId,
      {
        expectedRevisionNo: 7,
        reasonCode: "all_documents_valid",
        comment: "Vehicle approved.",
      },
      vehicleReviewIdentity,
      "req-approve-vehicle",
    );

    expect(approvedVehicle.data).toMatchObject({
      status: "approved",
      canonicalVehicleId: expect.any(String),
      canonicalContractId: expect.any(String),
      canonicalPolicyId: expect.any(String),
    });

    const canonicalVehicleId = approvedVehicle.data.canonicalVehicleId!;
    expect(
      regulatoryRegistryService.getVehiclePassengerDisclosureProfile(
        canonicalVehicleId,
      ),
    ).toMatchObject({
      vehicleId: canonicalVehicleId,
      make: "Toyota",
      model: "Sienta Hybrid",
      modelYear: 2024,
      doorCount: 4,
      color: "yellow",
      status: "complete",
      verifiedByActorId: "platform-reviewer-011",
      sourceSubmissionId: vehicleSubmissionId,
    });
    expect(
      regulatoryRegistryService.getDriverPublicRegistrationCredential(
        canonicalDriverId,
      ),
    ).toMatchObject({
      driverId: canonicalDriverId,
      registrationNo: "TX-9988",
      registrationArea: "TPE",
      effectiveUntil: "2027-12-31",
      status: "unverified",
      maskedDisplay: "TX***88",
      verifiedByActorId: null,
      verifiedAt: null,
      sourceSubmissionId: driverSubmissionId,
    });
    const driverReadiness = await controller.getPortalDriverReadiness(
      "fleet-demo-001",
      canonicalDriverId,
      "req-driver-readiness",
    );
    expect(driverReadiness.data).toMatchObject({
      subjectType: "driver",
      subjectId: canonicalDriverId,
      state: "ready",
      reasonCodes: [],
    });

    const vehicleReadiness = await controller.getPortalVehicleReadiness(
      "fleet-demo-001",
      canonicalVehicleId,
      "req-vehicle-readiness",
    );
    expect(vehicleReadiness.data).toMatchObject({
      subjectType: "vehicle",
      subjectId: canonicalVehicleId,
      state: "ready",
      reasonCodes: [],
    });

    const readinessList = await controller.listPortalReadiness(
      "fleet-demo-001",
      "req-readiness-list",
    );
    expect(readinessList.data.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subjectType: "driver",
          subjectId: canonicalDriverId,
          state: "ready",
        }),
        expect.objectContaining({
          subjectType: "vehicle",
          subjectId: canonicalVehicleId,
          state: "ready",
        }),
      ]),
    );

    // A structural match must come from these actual approval receipts, not
    // from the unrelated default seed vehicle/driver supply pairs.
    expect(
      regulatoryRegistryService
        .listSupplyPairs()
        .filter(
          (pair) =>
            pair.vehicleId === canonicalVehicleId &&
            pair.driverId === canonicalDriverId,
        ),
    ).toEqual([
      expect.objectContaining({
        vehicleId: canonicalVehicleId,
        driverId: canonicalDriverId,
        etaMinutes: null,
      }),
    ]);

    // This original fixture has no actual GPS/destination observation and is
    // not a completed enterprise qualification flow. A structural null-ETA
    // pair must not become a dispatch candidate through a fabricated default.
    expect(
      regulatoryRegistryService
        .getEligibleCandidates("standard_taxi")
        .filter(
          (candidate) =>
            candidate.vehicleId === canonicalVehicleId &&
            candidate.driverId === canonicalDriverId,
        ),
    ).toEqual([]);
  });

  it("supports document delete and submission withdraw endpoints", async () => {
    const { controller } = createFixture();

    const created = await controller.createDriverSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      {
        name: "Withdraw Demo",
        mobile: "+886900999777",
        professionalDriverLicenseNo: "PDL-7777",
        professionalDriverLicenseExpiry: "2027-12-31",
        taxiDriverRegistrationNo: "TX-7777",
        taxiDriverRegistrationArea: "TPE",
        taxiDriverRegistrationExpiry: "2027-12-31",
        supportedServiceProductCodes: ["taxi_realtime"],
        preferredVehicleSubmissionId: null,
      },
      "req-supply-create-withdraw",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    const submissionId = created.data.submission.submissionId;

    await uploadDocument(
      controller,
      submissionId,
      1,
      "professional_driver_license",
      "driver-license.pdf",
      VALID_CHECKSUM_A,
    );
    await uploadDocument(
      controller,
      submissionId,
      2,
      "taxi_driver_registration",
      "taxi-registration.pdf",
      VALID_CHECKSUM_B,
    );

    const extraUploadUrl = await controller.createSupplyDocumentUploadUrl(
      "fleet-demo-001",
      "fleet-user-1",
      submissionId,
      {
        expectedRevisionNo: 3,
        documentType: "other",
        originalFileName: "extra-note.pdf",
        contentType: "application/pdf",
      },
      "req-upload-extra-document",
      fleetIdentity,
    );
    await controller.uploadSupplyDocumentContent(
      "fleet-demo-001",
      submissionId,
      extraUploadUrl.data.objectKey,
      Object.assign(byteStream(Buffer.alloc(1024, 2)), {
        headers: { "content-type": "application/octet-stream" },
      }) as IncomingMessage,
      fleetIdentity,
    );
    const extraDocument = await controller.confirmSupplyDocumentUpload(
      "fleet-demo-001",
      "fleet-user-1",
      submissionId,
      {
        expectedRevisionNo: 3,
        documentType: "other",
        objectKey: extraUploadUrl.data.objectKey,
        originalFileName: "extra-note.pdf",
        contentType: "application/pdf",
        fileSize: 1024,
        checksumSha256: VALID_CHECKSUM_C,
        effectiveFrom: "2026-01-01",
        effectiveUntil: "2027-12-31",
      },
      "req-confirm-extra-document",
      fleetIdentity,
    );

    const deleted = await controller.deleteSupplyDocument(
      "fleet-demo-001",
      "fleet-user-1",
      submissionId,
      extraDocument.data.documentId,
      { expectedRevisionNo: 4 },
      "req-delete-extra-document",
      fleetIdentity,
    );
    expect(deleted.data).toEqual({ deleted: true });

    const submitted = await controller.submitSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      submissionId,
      { expectedRevisionNo: 5 },
      "req-submit-withdraw",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    expect(submitted.data.submission.status).toBe("submitted");

    const withdrawn = await controller.withdrawSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      submissionId,
      { expectedRevisionNo: 6 },
      "req-withdraw-submission",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    expect(withdrawn.data.submission.status).toBe("withdrawn");

    const detail = await controller.getSupplySubmissionDetail(
      "fleet-demo-001",
      submissionId,
      "req-withdraw-detail",
    );
    expect(detail.data.reviewEvents.map((event) => event.eventType)).toContain(
      "withdrawn",
    );
    expect(detail.data.documents).toHaveLength(2);
  });

  it("rejects confirming a pre-signed upload after the intent expires", async () => {
    const { controller, store } = createFixture();

    const created = await controller.createDriverSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      {
        name: "Driver Supply Demo",
        mobile: "+886900999888",
        professionalDriverLicenseNo: "PDL-9988",
        professionalDriverLicenseExpiry: "2027-12-31",
        taxiDriverRegistrationNo: "TX-9988",
        taxiDriverRegistrationArea: "TPE",
        taxiDriverRegistrationExpiry: "2027-12-31",
        supportedServiceProductCodes: ["taxi_realtime"],
        preferredVehicleSubmissionId: null,
      },
      "req-supply-create-driver-expired",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    const submissionId = created.data.submission.submissionId;

    const uploadUrl = await controller.createSupplyDocumentUploadUrl(
      "fleet-demo-001",
      "fleet-user-1",
      submissionId,
      {
        expectedRevisionNo: 1,
        documentType: "professional_driver_license",
        originalFileName: "license.pdf",
        contentType: "application/pdf",
      },
      "req-supply-upload-expired",
      fleetIdentity,
    );

    const intent = (await store.get(
      "fleet-upload-intent",
      uploadUrl.data.objectKey,
    ))!;
    await store.put({
      kind: "fleet-upload-intent",
      subjectId: uploadUrl.data.objectKey,
      mimeType: "application/json",
      bytes: Buffer.from(
        JSON.stringify({
          ...JSON.parse(intent.bytes.toString()),
          expiresAt: "2020-01-01T00:00:00.000Z",
        }),
      ),
    });

    const expiredError = await controller
      .confirmSupplyDocumentUpload(
        "fleet-demo-001",
        "fleet-user-1",
        submissionId,
        {
          expectedRevisionNo: 1,
          documentType: "professional_driver_license",
          objectKey: uploadUrl.data.objectKey,
          originalFileName: "license.pdf",
          contentType: "application/pdf",
          fileSize: 1024,
          checksumSha256: VALID_CHECKSUM_A,
          effectiveFrom: "2026-01-01",
          effectiveUntil: "2027-12-31",
        },
        "req-supply-confirm-expired",
        fleetIdentity,
      )
      .catch((error: unknown) => error);

    expect(expiredError).toBeInstanceOf(ApiRequestError);
    expect((expiredError as ApiRequestError).getResponse()).toMatchObject({
      error: {
        code: "UPLOAD_URL_INVALID",
      },
    });
  });

  it("rejects confirming a pre-signed upload with mismatched metadata", async () => {
    const { controller } = createFixture();

    const created = await controller.createDriverSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      {
        name: "Driver Supply Demo",
        mobile: "+886900999888",
        professionalDriverLicenseNo: "PDL-9988",
        professionalDriverLicenseExpiry: "2027-12-31",
        taxiDriverRegistrationNo: "TX-9988",
        taxiDriverRegistrationArea: "TPE",
        taxiDriverRegistrationExpiry: "2027-12-31",
        supportedServiceProductCodes: ["taxi_realtime"],
        preferredVehicleSubmissionId: null,
      },
      "req-supply-create-driver-mismatch",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    const submissionId = created.data.submission.submissionId;

    const uploadUrl = await controller.createSupplyDocumentUploadUrl(
      "fleet-demo-001",
      "fleet-user-1",
      submissionId,
      {
        expectedRevisionNo: 1,
        documentType: "professional_driver_license",
        originalFileName: "license.pdf",
        contentType: "application/pdf",
      },
      "req-supply-upload-mismatch",
      fleetIdentity,
    );

    const mismatchError = await controller
      .confirmSupplyDocumentUpload(
        "fleet-demo-001",
        "fleet-user-1",
        submissionId,
        {
          expectedRevisionNo: 1,
          documentType: "taxi_driver_registration",
          objectKey: uploadUrl.data.objectKey,
          originalFileName: "license-v2.pdf",
          contentType: "image/png",
          fileSize: 1024,
          checksumSha256: VALID_CHECKSUM_A,
          effectiveFrom: "2026-01-01",
          effectiveUntil: "2027-12-31",
        },
        "req-supply-confirm-mismatch",
        fleetIdentity,
      )
      .catch((error: unknown) => error);

    expect(mismatchError).toBeInstanceOf(ApiRequestError);
    expect((mismatchError as ApiRequestError).getResponse()).toMatchObject({
      error: {
        code: "UPLOAD_URL_INVALID",
        details: {
          submissionId,
          objectKey: uploadUrl.data.objectKey,
          mismatchedFields: ["documentType", "originalFileName", "contentType"],
        },
      },
    });
  });

  it("accepts confirming a pre-signed upload when objectKey has surrounding whitespace", async () => {
    const { controller } = createFixture();

    const created = await controller.createDriverSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      {
        name: "Driver Supply Demo",
        mobile: "+886900999888",
        professionalDriverLicenseNo: "PDL-9988",
        professionalDriverLicenseExpiry: "2027-12-31",
        taxiDriverRegistrationNo: "TX-9988",
        taxiDriverRegistrationArea: "TPE",
        taxiDriverRegistrationExpiry: "2027-12-31",
        supportedServiceProductCodes: ["taxi_realtime"],
        preferredVehicleSubmissionId: null,
      },
      "req-supply-create-driver-trimmed-key",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    const submissionId = created.data.submission.submissionId;

    const uploadUrl = await controller.createSupplyDocumentUploadUrl(
      "fleet-demo-001",
      "fleet-user-1",
      submissionId,
      {
        expectedRevisionNo: 1,
        documentType: "professional_driver_license",
        originalFileName: "license.pdf",
        contentType: "application/pdf",
      },
      "req-supply-upload-trimmed-key",
      fleetIdentity,
    );

    await controller.uploadSupplyDocumentContent(
      "fleet-demo-001",
      submissionId,
      uploadUrl.data.objectKey,
      Object.assign(byteStream(Buffer.alloc(1024, 0)), {
        headers: { "content-type": "application/octet-stream" },
      }) as IncomingMessage,
      fleetIdentity,
    );
    const confirmed = await controller.confirmSupplyDocumentUpload(
      "fleet-demo-001",
      "fleet-user-1",
      submissionId,
      {
        expectedRevisionNo: 1,
        documentType: "professional_driver_license",
        objectKey: `  ${uploadUrl.data.objectKey}  `,
        originalFileName: "license.pdf",
        contentType: "application/pdf",
        fileSize: 1024,
        checksumSha256: VALID_CHECKSUM_A,
        effectiveFrom: "2026-01-01",
        effectiveUntil: "2027-12-31",
      },
      "req-supply-confirm-trimmed-key",
      fleetIdentity,
    );

    expect(confirmed.data.fileObjectKey).toBe(uploadUrl.data.objectKey);
  });

  it("rejects confirming a pre-signed upload with invalid checksum or effective range", async () => {
    const { controller } = createFixture();

    const created = await controller.createDriverSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      {
        name: "Driver Supply Demo",
        mobile: "+886900999888",
        professionalDriverLicenseNo: "PDL-9988",
        professionalDriverLicenseExpiry: "2027-12-31",
        taxiDriverRegistrationNo: "TX-9988",
        taxiDriverRegistrationArea: "TPE",
        taxiDriverRegistrationExpiry: "2027-12-31",
        supportedServiceProductCodes: ["taxi_realtime"],
        preferredVehicleSubmissionId: null,
      },
      "req-supply-create-driver-invalid-metadata",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    const submissionId = created.data.submission.submissionId;

    const invalidChecksumUploadUrl =
      await controller.createSupplyDocumentUploadUrl(
        "fleet-demo-001",
        "fleet-user-1",
        submissionId,
        {
          expectedRevisionNo: 1,
          documentType: "professional_driver_license",
          originalFileName: "license.pdf",
          contentType: "application/pdf",
        },
        "req-supply-upload-invalid-checksum",
        fleetIdentity,
      );

    const invalidChecksumError = await controller
      .confirmSupplyDocumentUpload(
        "fleet-demo-001",
        "fleet-user-1",
        submissionId,
        {
          expectedRevisionNo: 1,
          documentType: "professional_driver_license",
          objectKey: invalidChecksumUploadUrl.data.objectKey,
          originalFileName: "license.pdf",
          contentType: "application/pdf",
          fileSize: 1024,
          checksumSha256: "abc123",
          effectiveFrom: "2026-01-01",
          effectiveUntil: "2027-12-31",
        },
        "req-supply-confirm-invalid-checksum",
        fleetIdentity,
      )
      .catch((error: unknown) => error);
    expect(invalidChecksumError).toBeInstanceOf(ApiRequestError);
    expect(
      (invalidChecksumError as ApiRequestError).getResponse(),
    ).toMatchObject({
      error: {
        code: "VALIDATION_ERROR",
        details: {
          fieldName: "checksumSha256",
        },
      },
    });

    const invalidRangeUploadUrl =
      await controller.createSupplyDocumentUploadUrl(
        "fleet-demo-001",
        "fleet-user-1",
        submissionId,
        {
          expectedRevisionNo: 1,
          documentType: "professional_driver_license",
          originalFileName: "license.pdf",
          contentType: "application/pdf",
        },
        "req-supply-upload-invalid-range",
        fleetIdentity,
      );

    const invalidRangeError = await controller
      .confirmSupplyDocumentUpload(
        "fleet-demo-001",
        "fleet-user-1",
        submissionId,
        {
          expectedRevisionNo: 1,
          documentType: "professional_driver_license",
          objectKey: invalidRangeUploadUrl.data.objectKey,
          originalFileName: "license.pdf",
          contentType: "application/pdf",
          fileSize: 1024,
          checksumSha256: VALID_CHECKSUM_A,
          effectiveFrom: "2027-12-31",
          effectiveUntil: "2026-01-01",
        },
        "req-supply-confirm-invalid-range",
        fleetIdentity,
      )
      .catch((error: unknown) => error);
    expect(invalidRangeError).toBeInstanceOf(ApiRequestError);
    expect((invalidRangeError as ApiRequestError).getResponse()).toMatchObject({
      error: {
        code: "VALIDATION_ERROR",
        message: "effectiveUntil must be on or after effectiveFrom.",
        details: {
          effectiveFrom: "2027-12-31",
          effectiveUntil: "2026-01-01",
        },
      },
    });
  });
});

describe("Fleet supply mutation responses during another request's refresh", () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((yes) => {
      resolve = yes;
    });
    return { promise, resolve };
  }

  function driverDraft(
    controller: FleetPartnerController,
    suffix: string,
    fleetPartnerId = "fleet-demo-001",
  ) {
    return controller.createDriverSupplySubmission(
      fleetPartnerId,
      "fleet-user-1",
      {
        name: `SIM concurrent driver ${suffix}`,
        mobile: "+886900999888",
        professionalDriverLicenseNo: `PDL-CONCURRENT-${suffix}`,
        professionalDriverLicenseExpiry: "2099-12-31",
        taxiDriverRegistrationNo: `REG-CONCURRENT-${suffix}`,
        taxiDriverRegistrationArea: "TPE",
        taxiDriverRegistrationExpiry: "2099-12-31",
        supportedServiceProductCodes: [
          "enterprise_dispatch",
          "travel_agency_transfer",
        ],
        preferredVehicleSubmissionId: null,
      },
      `req-concurrent-driver-${suffix}`,
      { ...fleetIdentity, partnerId: fleetPartnerId, actorId: "fleet-user-1" },
    );
  }

  async function onboardApprovedDriverAndVehicle(
    controller: FleetPartnerController,
    suffix: string,
  ) {
    const actorIdentity = { ...fleetIdentity, actorId: "fleet-user-1" };
    const reviewIdentity = {
      actorType: "platform_admin",
      actorId: `platform-reviewer-renewal-${suffix}`,
      realm: "platform",
      authMode: "bootstrap_headers",
      roleFamilies: ["platform"],
      roles: [],
      scopes: [],
      tenantId: null,
      requestId: `req-renewal-reviewer-${suffix}`,
    } as const;

    const driverCreated = await controller.createDriverSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      {
        name: `Renewal Driver ${suffix}`,
        mobile: "+886900999888",
        professionalDriverLicenseNo: `PDL-RENEWAL-${suffix}`,
        professionalDriverLicenseExpiry: "2027-12-31",
        taxiDriverRegistrationNo: `TX-RENEWAL-${suffix}`,
        taxiDriverRegistrationArea: "TPE",
        taxiDriverRegistrationExpiry: "2027-12-31",
        supportedServiceProductCodes: ["taxi_realtime"],
        preferredVehicleSubmissionId: null,
      },
      `req-renewal-setup-driver-${suffix}`,
      actorIdentity,
    );
    const driverSubmissionId = driverCreated.data.submission.submissionId;
    await uploadDocument(
      controller,
      driverSubmissionId,
      1,
      "professional_driver_license",
      `renewal-license-${suffix}.pdf`,
      VALID_CHECKSUM_A,
    );
    await uploadDocument(
      controller,
      driverSubmissionId,
      2,
      "taxi_driver_registration",
      `renewal-registration-${suffix}.pdf`,
      VALID_CHECKSUM_B,
    );
    await controller.submitSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      driverSubmissionId,
      { expectedRevisionNo: 3 },
      `req-renewal-submit-driver-${suffix}`,
      actorIdentity,
    );
    await controller.startSupplyReview(
      driverSubmissionId,
      {
        expectedRevisionNo: 4,
        reasonCode: "manual_screening",
        comment: "Renewal fixture driver review.",
      },
      reviewIdentity,
      `req-renewal-start-driver-review-${suffix}`,
    );
    const approvedDriver = await controller.approveSupplySubmission(
      driverSubmissionId,
      {
        expectedRevisionNo: 5,
        reasonCode: "all_documents_valid",
        comment: "Renewal fixture driver approved.",
      },
      reviewIdentity,
      `req-renewal-approve-driver-${suffix}`,
    );
    const canonicalDriverId = approvedDriver.data.canonicalDriverId!;

    const vehicleCreated = await controller.createVehicleSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      {
        plateNo: `REN-${suffix}`,
        licenseType: "taxi",
        brand: "Toyota",
        model: "Sienta",
        modelYear: 2024,
        seatCount: 5,
        luggageCapacity: 3,
        businessArea: "TPE",
        supportedServiceProductCodes: ["taxi_realtime"],
        airportTransferEligible: false,
        fixedFareAllowed: false,
        currentDriverSubmissionId: driverSubmissionId,
        doorCount: 4,
        color: "yellow",
      },
      `req-renewal-setup-vehicle-${suffix}`,
      actorIdentity,
    );
    const vehicleSubmissionId = vehicleCreated.data.submission.submissionId;
    await uploadDocument(
      controller,
      vehicleSubmissionId,
      1,
      "vehicle_registration",
      `renewal-vehicle-reg-${suffix}.pdf`,
      VALID_CHECKSUM_C,
    );
    await uploadDocument(
      controller,
      vehicleSubmissionId,
      2,
      "insurance_policy",
      `renewal-insurance-${suffix}.pdf`,
      VALID_CHECKSUM_D,
    );
    await uploadDocument(
      controller,
      vehicleSubmissionId,
      3,
      "fleet_participation_contract",
      `renewal-contract-${suffix}.pdf`,
      VALID_CHECKSUM_E,
    );
    await controller.submitSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      vehicleSubmissionId,
      { expectedRevisionNo: 4 },
      `req-renewal-submit-vehicle-${suffix}`,
      actorIdentity,
    );
    await controller.startSupplyReview(
      vehicleSubmissionId,
      {
        expectedRevisionNo: 5,
        reasonCode: "manual_screening",
        comment: "Renewal fixture vehicle review.",
      },
      reviewIdentity,
      `req-renewal-start-vehicle-review-${suffix}`,
    );
    const approvedVehicle = await controller.approveSupplySubmission(
      vehicleSubmissionId,
      {
        expectedRevisionNo: 6,
        reasonCode: "all_documents_valid",
        comment: "Renewal fixture vehicle approved.",
      },
      reviewIdentity,
      `req-renewal-approve-vehicle-${suffix}`,
    );
    const canonicalVehicleId = approvedVehicle.data.canonicalVehicleId!;

    return { canonicalDriverId, canonicalVehicleId };
  }

  it.each(["driver", "vehicle"] as const)(
    "returns the committed own %s draft after a different request reloads older state",
    async (kind) => {
      const { controller, supplySubmissionRepository: repository } =
        createFixture();
      const other = await driverDraft(
        controller,
        `other-${kind}`,
        "fleet-demo-002",
      );
      const entered = deferred();
      const release = deferred();
      const persist = repository.persistChanges.bind(repository);
      let submissionId: string | undefined;
      const spy = vi
        .spyOn(repository, "persistChanges")
        .mockImplementationOnce(async (changes) => {
          submissionId = changes.submissions?.[0]?.submissionId;
          entered.resolve();
          await release.promise;
          await persist(changes);
        });
      const pending =
        kind === "driver"
          ? driverDraft(controller, "own")
          : controller.createVehicleSupplySubmission(
              "fleet-demo-001",
              "fleet-user-1",
              {
                plateNo: "SIM-CONCURRENT",
                licenseType: "business_vehicle",
                brand: "SIM",
                model: "SIM concurrent vehicle",
                modelYear: 2026,
                seatCount: 5,
                luggageCapacity: 4,
                businessArea: "TPE",
                supportedServiceProductCodes: [
                  "enterprise_dispatch",
                  "travel_agency_transfer",
                ],
                airportTransferEligible: true,
                fixedFareAllowed: true,
                currentDriverSubmissionId: null,
                doorCount: 4,
                color: "white",
              },
              "req-concurrent-vehicle",
              { ...fleetIdentity, actorId: "fleet-user-1" },
            );
      void pending.catch(() => undefined);
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      try {
        await Promise.race([entered.promise, pending]);
        if (!submissionId)
          throw new Error("The normal draft did not reach persistence");
        const ownId = submissionId;
        const refreshed = await controller.listSupplySubmissions(
          "fleet-demo-002",
          {},
          "req-other-refresh",
        );
        expect(
          refreshed.data.items.map((item) => item.submission.submissionId),
        ).toEqual([other.data.submission.submissionId]);
        expect(settled).toBe(false);
        release.resolve();
        const created = await pending;
        expect(created.data.submission).toMatchObject({
          submissionId: ownId,
          fleetPartnerId: "fleet-demo-001",
          status: "draft",
          revisionNo: 1,
        });
        expect(
          kind === "driver"
            ? created.data.driverDraft?.submissionId
            : created.data.vehicleDraft?.submissionId,
        ).toBe(ownId);
        const fresh = await controller.getSupplySubmissionDetail(
          "fleet-demo-001",
          ownId,
          "req-own-after-commit",
        );
        expect(fresh.data).toEqual(created.data);
        const durable = await repository.loadState();
        expect(
          durable.submissions.map((item) => item.submissionId).sort(),
        ).toEqual([ownId, other.data.submission.submissionId].sort());
        expect(
          (kind === "driver"
            ? durable.driverDrafts
            : durable.vehicleDrafts
          ).some((draft) => draft.submissionId === ownId),
        ).toBe(true);
        const otherFresh = await controller.getSupplySubmissionDetail(
          "fleet-demo-002",
          other.data.submission.submissionId,
          "req-other-after-commit",
        );
        expect(otherFresh.data).toEqual(other.data);
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
        spy.mockRestore();
      }
    },
  );

  it.each([
    {
      kind: "driver" as const,
      submissionType: "profile_correction" as const,
    },
    {
      kind: "vehicle" as const,
      submissionType: "insurance_update" as const,
    },
  ])(
    "returns the committed $kind renewal draft after a different request reloads older state during createRenewalDraft",
    async ({ kind, submissionType }) => {
      const { controller, supplySubmissionRepository: repository } =
        createFixture();
      const other = await driverDraft(
        controller,
        `renewal-other-${kind}`,
        "fleet-demo-002",
      );
      const { canonicalDriverId, canonicalVehicleId } =
        await onboardApprovedDriverAndVehicle(controller, kind);

      const entered = deferred();
      const release = deferred();
      const persist = repository.persistChanges.bind(repository);
      let submissionId: string | undefined;
      const spy = vi
        .spyOn(repository, "persistChanges")
        .mockImplementationOnce(async (changes) => {
          submissionId = changes.submissions?.[0]?.submissionId;
          entered.resolve();
          await release.promise;
          await persist(changes);
        });
      const pending = controller.createSupplyRenewalSubmission(
        "fleet-demo-001",
        "fleet-user-1",
        kind === "driver"
          ? { submissionType, subjectDriverId: canonicalDriverId }
          : { submissionType, subjectVehicleId: canonicalVehicleId },
        `req-renewal-concurrent-${kind}`,
        { ...fleetIdentity, actorId: "fleet-user-1" },
      );
      void pending.catch(() => undefined);
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      try {
        await Promise.race([entered.promise, pending]);
        if (!submissionId)
          throw new Error("The renewal draft did not reach persistence");
        const ownId = submissionId;
        const refreshed = await controller.listSupplySubmissions(
          "fleet-demo-002",
          {},
          "req-renewal-other-refresh",
        );
        expect(
          refreshed.data.items.map((item) => item.submission.submissionId),
        ).toEqual([other.data.submission.submissionId]);
        expect(settled).toBe(false);
        release.resolve();
        const created = await pending;
        expect(created.data.submission).toMatchObject({
          submissionId: ownId,
          fleetPartnerId: "fleet-demo-001",
          submissionType,
          status: "draft",
          revisionNo: 1,
        });
        const fresh = await controller.getSupplySubmissionDetail(
          "fleet-demo-001",
          ownId,
          "req-renewal-own-after-commit",
        );
        expect(fresh.data).toEqual(created.data);
        const durable = await repository.loadState();
        expect(
          durable.submissions.some((item) => item.submissionId === ownId),
        ).toBe(true);
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
        spy.mockRestore();
      }
    },
  );

  it("returns the persisted submitted revision and event after a concurrent draft read", async () => {
    const { controller, supplySubmissionRepository: repository } =
      createFixture();
    const created = await driverDraft(controller, "submit");
    const id = created.data.submission.submissionId;
    await uploadDocument(
      controller,
      id,
      1,
      "professional_driver_license",
      "concurrent-license.pdf",
      VALID_CHECKSUM_A,
    );
    await uploadDocument(
      controller,
      id,
      2,
      "taxi_driver_registration",
      "concurrent-registration.pdf",
      VALID_CHECKSUM_B,
    );
    const before = await controller.getSupplySubmissionDetail(
      "fleet-demo-001",
      id,
      "req-before-submit",
    );
    expect(before.data.submission).toMatchObject({
      status: "draft",
      revisionNo: 3,
    });
    expect(before.data.documents).toHaveLength(2);
    const entered = deferred();
    const release = deferred();
    const persist = repository.persistChanges.bind(repository);
    const spy = vi
      .spyOn(repository, "persistChanges")
      .mockImplementationOnce(async (changes) => {
        entered.resolve();
        await release.promise;
        await persist(changes);
      });
    const pending = controller.submitSupplySubmission(
      "fleet-demo-001",
      "fleet-user-1",
      id,
      { expectedRevisionNo: 3 },
      "req-concurrent-submit",
      { ...fleetIdentity, actorId: "fleet-user-1" },
    );
    void pending.catch(() => undefined);
    try {
      await Promise.race([entered.promise, pending]);
      const concurrentRead = await controller.getSupplySubmissionDetail(
        "fleet-demo-001",
        id,
        "req-concurrent-draft-read",
      );
      expect(concurrentRead.data.submission).toMatchObject({
        status: "draft",
        revisionNo: 3,
      });
      release.resolve();
      const submitted = await pending;
      expect(submitted.data.submission).toMatchObject({
        submissionId: id,
        status: "submitted",
        revisionNo: 4,
        submittedBy: "fleet-user-1",
      });
      expect(submitted.data.reviewEvents).toEqual([
        expect.objectContaining({
          submissionId: id,
          eventType: "submitted",
          revisionNo: 4,
        }),
      ]);
      expect(submitted.data.documents).toHaveLength(2);
      const fresh = await controller.getSupplySubmissionDetail(
        "fleet-demo-001",
        id,
        "req-submitted-after-commit",
      );
      expect(fresh.data).toEqual(submitted.data);
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
      spy.mockRestore();
    }
  });

  it("does not return a captured draft when persistence rejects", async () => {
    const { controller, supplySubmissionRepository: repository } =
      createFixture();
    const failure = new Error("SIM persistence failure");
    const spy = vi
      .spyOn(repository, "persistChanges")
      .mockRejectedValueOnce(failure);
    try {
      await expect(driverDraft(controller, "failed-write")).rejects.toBe(
        failure,
      );
      expect((await repository.loadState()).submissions).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

// FLEET-ONB-003: Fleet staff invitation issue/revoke/deactivate route wiring
// (docs/02-architecture/fleet-staff-onboarding-20261114/01_system_sa_sd.md §1-2, §8).
// The service-level validation/transaction logic is covered by
// tests/unit/fleet-partner.service.test.ts; this file only verifies the
// controller forwards path/query/body params and the actor correctly.
describe("FleetPartnerController Fleet staff invitation routes", () => {
  const ENTRY = "fleet-staff-entry";
  const FLEET_PARTNER_ID = "fleet-test-001";

  type Row = Record<string, unknown>;

  function createFleetIamPort() {
    let principals = new Map<string, Row>();
    let memberships = new Map<string, Row>();
    let bindings = new Map<string, Row>();
    let invitations = new Map<string, Row>();
    let snapshot: {
      principals: Map<string, Row>;
      memberships: Map<string, Row>;
      bindings: Map<string, Row>;
      invitations: Map<string, Row>;
    } | null = null;

    const query = async (sql: string, params: unknown[] = []) => {
      if (sql === "BEGIN") {
        snapshot = {
          principals: new Map(principals),
          memberships: new Map(memberships),
          bindings: new Map(bindings),
          invitations: new Map(invitations),
        };
        return { rows: [] };
      }
      if (sql === "ROLLBACK") {
        if (snapshot) {
          principals = snapshot.principals;
          memberships = snapshot.memberships;
          bindings = snapshot.bindings;
          invitations = snapshot.invitations;
        }
        snapshot = null;
        return { rows: [] };
      }
      if (sql === "COMMIT") {
        snapshot = null;
        return { rows: [] };
      }
      if (
        sql.startsWith("SAVEPOINT") ||
        sql.startsWith("ROLLBACK TO SAVEPOINT")
      )
        return { rows: [] };

      if (sql.includes("iam.identity_principals")) {
        if (sql.includes("INSERT INTO")) {
          const record = JSON.parse(String(params.at(-1))) as Row;
          principals.set(String(record.principalId), record);
          return { rows: [{ record }] };
        }
        if (sql.includes("issuer = $1 AND subject = $2")) {
          const hit = [...principals.values()].find(
            (p) => p.issuer === params[0] && p.subject === params[1],
          );
          return { rows: hit ? [{ record: hit }] : [] };
        }
        if (sql.startsWith("SELECT principal_id FROM")) {
          return {
            rows: principals.has(String(params[0]))
              ? [{ principal_id: params[0] }]
              : [],
          };
        }
        return {
          rows: principals.has(String(params[0]))
            ? [{ record: principals.get(String(params[0])) }]
            : [],
        };
      }

      if (sql.includes("iam.identity_memberships")) {
        if (sql.includes("INSERT INTO")) {
          const record = JSON.parse(String(params.at(-1))) as Row;
          memberships.set(String(record.membershipId), record);
          return { rows: [{ record }] };
        }
        if (sql.includes("source_ref = $1")) {
          const hit = [...memberships.values()].find(
            (m) => m.sourceRef === params[0],
          );
          return { rows: hit ? [{ record: hit }] : [] };
        }
        if (
          sql.includes(
            "realm = 'partner' AND scope_ref = $2 AND partner_id = $3",
          )
        ) {
          const m = memberships.get(String(params[0]));
          const hit =
            m &&
            m.realm === "partner" &&
            m.scopeRef === params[1] &&
            m.partnerId === params[2]
              ? m
              : null;
          return { rows: hit ? [{ record: hit }] : [] };
        }
        return {
          rows: memberships.has(String(params[0]))
            ? [{ record: memberships.get(String(params[0])) }]
            : [],
        };
      }

      if (sql.includes("iam.identity_role_bindings")) {
        if (sql.includes("INSERT INTO")) {
          const record = JSON.parse(String(params.at(-1))) as Row;
          bindings.set(String(record.roleBindingId), record);
          return { rows: [{ record }] };
        }
        if (sql.includes("source_ref = $1")) {
          const hit = [...bindings.values()].find(
            (b) => b.sourceRef === params[0],
          );
          return { rows: hit ? [{ record: hit }] : [] };
        }
        const matches = [...bindings.values()].filter(
          (b) => b.membershipId === params[0],
        );
        return { rows: matches.map((record) => ({ record })) };
      }

      if (sql.includes("iam.privileged_role_grants")) return { rows: [] };

      if (sql.includes("iam.identity_invitations")) {
        if (sql.includes("INSERT INTO")) {
          const record = JSON.parse(String(params.at(-1))) as Row;
          invitations.set(String(record.invitationId), record);
          return { rows: [{ record }] };
        }
        if (sql.includes("SET delivery_status")) {
          const inv = invitations.get(String(params[0]));
          if (!inv || inv.realm !== "partner") return { rows: [] };
          const updated = {
            ...inv,
            deliveryStatus: params[1],
            updatedAt: params[2],
          };
          invitations.set(String(params[0]), updated);
          return { rows: [{ record: updated }] };
        }
        if (sql.includes("SET revoked_at")) {
          if (sql.includes("WHERE invitation_id = $1")) {
            const inv = invitations.get(String(params[0]));
            const hit =
              inv &&
              inv.realm === "partner" &&
              inv.scopeRef === params[1] &&
              inv.partnerId === params[2] &&
              !inv.acceptedAt &&
              !inv.revokedAt
                ? inv
                : null;
            if (!hit) return { rows: [] };
            const updated = {
              ...hit,
              revokedAt: params[3],
              updatedAt: params[3],
            };
            invitations.set(String(params[0]), updated);
            return { rows: [{ record: updated }] };
          }
          for (const [id, inv] of invitations) {
            if (
              inv.membershipId === params[0] &&
              !inv.acceptedAt &&
              !inv.revokedAt
            ) {
              invitations.set(id, {
                ...inv,
                revokedAt: params[1],
                updatedAt: params[1],
              });
            }
          }
          return { rows: [] };
        }
        const matches = [...invitations.values()]
          .filter(
            (inv) =>
              inv.realm === "partner" &&
              inv.scopeRef === params[0] &&
              inv.partnerId === params[1],
          )
          .sort((a, b) =>
            String(b.createdAt).localeCompare(String(a.createdAt)),
          );
        return { rows: matches.map((record) => ({ record })) };
      }

      if (sql.includes("iam.identity_sessions")) return { rows: [] };

      throw new Error(`Unexpected PG port query: ${sql.slice(0, 120)}`);
    };

    return {
      isEnabled: () => true,
      connect: async () => ({ query, release: () => undefined }),
      query,
    };
  }

  function createInvitationFixture() {
    const port = createFleetIamPort();
    const repo = new IdentityRepository(port as never);
    const entries = {
      resolvePartnerEntries: async () => [
        {
          entrySlug: ENTRY,
          partnerType: "fleet_partner",
          partnerId: FLEET_PARTNER_ID,
        },
      ],
    };
    const links = { isEnabled: () => true, find: async () => null };
    const audit = {
      isEnabled: () => true,
      recordEventRequired: async () => undefined,
    };
    const invitationDelivery = {
      send: async () => ({
        status: "sent" as const,
        attemptedAt: new Date().toISOString(),
      }),
    };
    const fleetPartnerService = new FleetPartnerService(
      undefined as never,
      undefined as never,
      undefined as never,
      {
        isEnabled: () => true,
        findActiveFleetPartnerById: async () => ({
          fleetPartnerId: FLEET_PARTNER_ID,
          active: true,
        }),
      } as never,
      undefined,
      repo,
      entries as never,
      links as never,
      audit as never,
      invitationDelivery as never,
    );
    const controller = new FleetPartnerController(
      fleetPartnerService,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
    );
    return { controller, fleetPartnerService };
  }

  const manager = {
    realm: "platform",
    actorType: "platform_admin",
    actorId: "manager",
    principalId: "manager",
    scopes: ["foundation:write"],
    amr: [],
  } as never;

  it("issues, lists, revokes and deactivates via the HTTP route wiring", async () => {
    const { controller } = createInvitationFixture();

    const issuedResponse = await controller.inviteFleetStaff(
      FLEET_PARTNER_ID,
      {
        entrySlug: ENTRY,
        email: "route-staff@fleet.example.org",
        roleCode: "fleet_partner_ops",
      },
      manager,
      "req-invite-1",
    );
    expect(issuedResponse.data.invitation).toMatchObject({
      fleetPartnerId: FLEET_PARTNER_ID,
      entrySlug: ENTRY,
      email: "route-staff@fleet.example.org",
      deliveryStatus: "delivered",
    });
    const invitationId = issuedResponse.data.invitation.invitationId;
    const membershipId = issuedResponse.data.member.membershipId;

    const listResponse = await controller.listFleetStaffInvitations(
      FLEET_PARTNER_ID,
      ENTRY,
      "req-list-1",
    );
    expect(
      listResponse.data.items.some(
        (invitation: { invitationId: string }) =>
          invitation.invitationId === invitationId,
      ),
    ).toBe(true);

    const revokeResponse = await controller.revokeFleetStaffInvitation(
      FLEET_PARTNER_ID,
      invitationId,
      ENTRY,
      manager,
      "req-revoke-1",
    );
    expect(revokeResponse.data.revokedAt).not.toBeNull();

    const deactivateResponse = await controller.deactivateFleetStaffMember(
      FLEET_PARTNER_ID,
      membershipId,
      ENTRY,
      manager,
      "req-deactivate-1",
    );
    expect(deactivateResponse.data.status).toBe("disabled");
  });

  it("denies the invitation route to a non-platform/ops identity", async () => {
    const { controller } = createInvitationFixture();
    await expect(
      controller.inviteFleetStaff(
        FLEET_PARTNER_ID,
        {
          entrySlug: ENTRY,
          email: "denied@fleet.example.org",
          roleCode: "fleet_partner_ops",
        },
        {
          ...(manager as object),
          realm: "partner",
          actorType: "partner_user",
        } as never,
        "req-invite-denied",
      ),
    ).rejects.toMatchObject({ code: "FLEET_ROLE_MANAGER_DENIED" });
  });
});
