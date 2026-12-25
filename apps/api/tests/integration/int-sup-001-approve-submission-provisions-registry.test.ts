import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SupplyDocumentRecord } from "@drts/contracts";

import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { FleetPartnerService } from "../../src/modules/fleet-partner/fleet-partner.service";
import { SupplyReadinessService } from "../../src/modules/fleet-partner/supply-readiness.service";
import { SupplyReviewService } from "../../src/modules/fleet-partner/supply-review.service";
import { SupplySubmissionRepository } from "../../src/modules/fleet-partner/supply-submission.repository";
import { SupplySubmissionService } from "../../src/modules/fleet-partner/supply-submission.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { VehicleEligibilityService } from "../../src/modules/vehicle-eligibility/vehicle-eligibility.service";

describe("INT-SUP-001 approve submission provisions registry", () => {
  it("creates canonical driver, vehicle, contract, policy, and vehicle affiliation during approval", async () => {
    const auditNotificationService = new AuditNotificationService();
    const registry = new RegulatoryRegistryService(
      {
        publishDriverLocationUpdated: () => undefined,
        publishSupplyLifecycleUpdated: () => undefined,
      } as never,
      auditNotificationService,
      new DriverProfileService(new AuditNotificationService()),
      undefined,
    );
    const service = new SupplyReviewService(registry);

    const approved = await service.approveSubmission(
      "sup-sub-demo-002",
      {
        expectedRevisionNo: 2,
        reasonCode: "all_documents_valid",
        comment: "Approval completed.",
      },
      "platform-reviewer-003",
    );

    expect(approved.status).toBe("approved");
    expect(approved.canonicalDriverId).toBeTruthy();
    expect(approved.canonicalVehicleId).toBeTruthy();
    expect(approved.canonicalContractId).toBeTruthy();
    expect(approved.canonicalPolicyId).toBeTruthy();

    expect(
      registry
        .listDrivers()
        .some((driver) => driver.driverId === approved.canonicalDriverId),
    ).toBe(true);
    expect(
      registry
        .listVehicles()
        .some((vehicle) => vehicle.vehicleId === approved.canonicalVehicleId),
    ).toBe(true);
    expect(
      registry
        .listContracts()
        .some(
          (contract) => contract.contractId === approved.canonicalContractId,
        ),
    ).toBe(true);
    expect(
      registry
        .listPolicies()
        .some((policy) => policy.policyId === approved.canonicalPolicyId),
    ).toBe(true);

    await expect(service.listVehicleAffiliations()).resolves.toEqual([
      expect.objectContaining({
        vehicleId: approved.canonicalVehicleId,
        fleetPartnerId: "fleet-demo-001",
        affiliationType: "contracted_under",
        effectiveFrom: "2026-06-20T00:00:00.000Z",
        effectiveUntil: "2027-06-19T23:59:59.000Z",
        sourceSubmissionId: "sup-sub-demo-002",
        status: "active",
      }),
    ]);
    expect(
      auditNotificationService
        .getAuditLogsSnapshot()
        .some(
          (entry) => entry.actionName === "create_vehicle_fleet_affiliation",
        ),
    ).toBe(true);
    expect(
      auditNotificationService
        .getAuditLogsSnapshot()
        .some(
          (entry) => entry.actionName === "create_driver_fleet_affiliation",
        ),
    ).toBe(false);
  });

  it("provisions an active driver fleet affiliation on driver_onboarding approval without manual backfill", async () => {
    const auditNotificationService = new AuditNotificationService();
    const registry = new RegulatoryRegistryService(
      {
        publishDriverLocationUpdated: () => undefined,
        publishSupplyLifecycleUpdated: () => undefined,
      } as never,
      auditNotificationService,
      new DriverProfileService(new AuditNotificationService()),
      undefined,
    );
    const fleetPartnerService = new FleetPartnerService(
      {} as never,
      {} as never,
      registry,
    );
    const submissionRepo = new SupplySubmissionRepository(undefined);
    const submissionService = new SupplySubmissionService(
      submissionRepo,
      registry,
      auditNotificationService,
    );
    const readinessService = new SupplyReadinessService(
      fleetPartnerService,
      registry,
      new VehicleEligibilityService(registry),
      submissionRepo,
    );
    const reviewService = new SupplyReviewService(
      registry,
      submissionRepo,
      undefined,
      fleetPartnerService,
    );

    const fleetPartnerId = "fleet-demo-001";
    const approveDriver = async (
      name: string,
      mobile: string,
      licenseNo: string,
      regNo: string,
      extraDocTypes: readonly SupplyDocumentRecord["documentType"][] = [],
    ) => {
      const created = await submissionService.createDriverDraft(
        fleetPartnerId,
        "fleet-user-1",
        {
          name,
          mobile,
          professionalDriverLicenseNo: licenseNo,
          professionalDriverLicenseExpiry: "2029-12-31",
          taxiDriverRegistrationNo: regNo,
          taxiDriverRegistrationArea: "台北市",
          taxiDriverRegistrationExpiry: "2029-12-31",
          supportedServiceProductCodes: ["taxi_realtime"],
          preferredVehicleSubmissionId: null,
        },
      );
      const submissionId = created.submission.submissionId;
      const subRecord = submissionService.requireScopedSubmission(
        submissionId,
        fleetPartnerId,
      );
      for (const docType of [
        "professional_driver_license",
        "taxi_driver_registration",
        ...extraDocTypes,
      ] as const) {
        submissionService.replaceDocument({
          documentId: randomUUID(),
          fleetPartnerId,
          submissionId,
          documentType: docType,
          fileObjectKey: `fleet-supply/${fleetPartnerId}/${submissionId}/${docType}.pdf`,
          originalFileName: `${docType}.pdf`,
          contentType: "application/pdf",
          fileSize: 1024,
          checksumSha256: "a".repeat(64),
          effectiveFrom: "2026-01-01",
          effectiveUntil: "2029-12-31",
          reviewStatus: "pending",
          reviewComment: null,
          uploadedBy: "fleet-user-1",
          uploadedAt: new Date().toISOString(),
        });
      }
      submissionService.bumpRevisionForSubmission(subRecord);
      await submissionService.persistSubmissionAndDocuments(
        subRecord,
        submissionService.listDocumentsForSubmission(submissionId),
        "attach_driver_docs",
      );

      const beforeSubmit = await submissionService.getSupplySubmissionDetail(
        fleetPartnerId,
        submissionId,
      );
      await submissionService.submitSupplySubmission(
        fleetPartnerId,
        submissionId,
        "fleet-user-1",
        { expectedRevisionNo: beforeSubmit.submission.revisionNo },
      );
      const submitted = await submissionService.getSupplySubmissionDetail(
        fleetPartnerId,
        submissionId,
      );
      const inReview = await reviewService.startSubmissionReview(
        submissionId,
        {
          expectedRevisionNo: submitted.submission.revisionNo,
          reasonCode: "manual_screening",
        },
        "platform-reviewer-003",
      );
      return reviewService.approveSubmission(
        submissionId,
        {
          expectedRevisionNo: inReview.revisionNo,
          reasonCode: "all_documents_valid",
          comment: "Driver approved without manual affiliation call.",
        },
        "platform-reviewer-003",
      );
    };

    // Case 1: default contracted_under (no driver_management_contract)
    const approved = await approveDriver(
      "測試隸屬司機",
      "0912345678",
      "PDL-INT-SUP-001",
      "TAXI-INT-SUP-001",
    );

    expect(approved.status).toBe("approved");
    const canonicalDriverId = approved.canonicalDriverId!;
    expect(canonicalDriverId).toBeTruthy();

    const affiliations = (
      await fleetPartnerService.listCanonicalFleetPartnerDrivers(fleetPartnerId)
    ).filter((aff) => aff.driverId === canonicalDriverId);
    const portalDrivers = fleetPartnerService
      .listPortalDrivers(fleetPartnerId)
      .filter((driver) => driver.driverId === canonicalDriverId);
    const readiness = await readinessService.getDriverReadiness(
      fleetPartnerId,
      canonicalDriverId,
    );

    expect({
      affiliationCount: affiliations.length,
      portalDriverCount: portalDrivers.length,
      readinessState: readiness.state,
      readinessReasonCodes: readiness.reasonCodes,
    }).toEqual({
      affiliationCount: 1,
      portalDriverCount: 1,
      readinessState: "ready",
      readinessReasonCodes: [],
    });

    expect(affiliations[0]).toMatchObject({
      driverId: canonicalDriverId,
      fleetPartnerId,
      affiliationType: "contracted_under",
      effectiveUntil: null,
    });
    expect(Number.isFinite(Date.parse(affiliations[0]!.effectiveFrom))).toBe(
      true,
    );
    expect(
      Math.abs(
        Date.parse(affiliations[0]!.effectiveFrom) -
          Date.parse(approved.reviewedAt!),
      ),
    ).toBeLessThan(5_000);

    const auditEntry = auditNotificationService
      .getAuditLogsSnapshot()
      .find(
        (entry) =>
          entry.actionName === "create_driver_fleet_affiliation" &&
          entry.resourceId === affiliations[0]!.affiliationId,
      );
    expect(auditEntry).toBeDefined();
    expect(auditEntry?.newValuesSummary).toMatchObject({
      driverId: canonicalDriverId,
      fleetPartnerId,
      sourceSubmissionId: approved.submissionId,
      affiliationType: "contracted_under",
      effectiveUntil: null,
    });
    const serializedAudit = JSON.stringify(auditEntry);
    expect(serializedAudit).not.toContain("PDL-INT-SUP-001");
    expect(serializedAudit).not.toContain("TAXI-INT-SUP-001");
    expect(serializedAudit).not.toContain("0912345678");

    // Case 2: managed_by when driver_management_contract document is attached
    const managedApproved = await approveDriver(
      "測試代管司機",
      "0912345679",
      "PDL-INT-SUP-002",
      "TAXI-INT-SUP-002",
      ["driver_management_contract"],
    );
    const managedAffiliations = (
      await fleetPartnerService.listCanonicalFleetPartnerDrivers(fleetPartnerId)
    ).filter((aff) => aff.driverId === managedApproved.canonicalDriverId);
    expect(managedAffiliations).toHaveLength(1);
    expect(managedAffiliations[0]).toMatchObject({
      driverId: managedApproved.canonicalDriverId,
      fleetPartnerId,
      affiliationType: "managed_by",
      effectiveUntil: null,
    });
  });
});
