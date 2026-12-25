import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SupplyDocumentRecord } from "@drts/contracts";

import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { FleetPartnerService } from "../../src/modules/fleet-partner/fleet-partner.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { SupplyReviewService } from "../../src/modules/fleet-partner/supply-review.service";
import { SupplySubmissionRepository } from "../../src/modules/fleet-partner/supply-submission.repository";

describe("SupplyReviewService", () => {
  it("starts review with optimistic revision advancement", async () => {
    const service = new SupplyReviewService();

    const updated = await service.startSubmissionReview(
      "sup-sub-demo-001",
      {
        expectedRevisionNo: 1,
        reasonCode: "manual_screening",
        comment: "Start queue handling.",
      },
      "platform-reviewer-001",
    );

    expect(updated).toMatchObject({
      submissionId: "sup-sub-demo-001",
      status: "in_review",
      revisionNo: 2,
      reviewStartedBy: "platform-reviewer-001",
      reviewReasonCode: "manual_screening",
      reviewComment: "Start queue handling.",
    });
  });

  it("returns the supply-specific revision conflict code", async () => {
    const service = new SupplyReviewService();

    await expect(
      service.requestRevision(
        "sup-sub-demo-002",
        {
          expectedRevisionNo: 1,
          reasonCode: "document_expired",
          comment: "Please re-upload the expired file.",
        },
        "platform-reviewer-002",
      ),
    ).rejects.toMatchObject({
      response: {
        error: {
          code: "SUBMISSION_REVISION_CONFLICT",
        },
      },
    });
  });

  it("blocks self approval by the original submitter", async () => {
    const service = new SupplyReviewService();

    await expect(
      service.approveSubmission(
        "sup-sub-demo-002",
        {
          expectedRevisionNo: 2,
          reasonCode: "all_documents_valid",
          comment: "Approve own submission.",
        },
        "fleet-user-2",
      ),
    ).rejects.toMatchObject({
      response: {
        error: {
          code: "REVIEWER_SELF_APPROVAL_DENIED",
        },
      },
    });
  });

  it("approves an in-review submission for a different reviewer", async () => {
    const auditNotificationService = new AuditNotificationService();
    const registryService = new RegulatoryRegistryService(
      {
        publishDriverLocationUpdated: () => undefined,
        publishSupplyLifecycleUpdated: () => undefined,
      } as never,
      auditNotificationService,
      new DriverProfileService(new AuditNotificationService()),
      undefined,
    );
    const service = new SupplyReviewService(registryService);

    const updated = await service.approveSubmission(
      "sup-sub-demo-002",
      {
        expectedRevisionNo: 2,
        reasonCode: "all_documents_valid",
        comment: "Approval completed.",
      },
      "platform-reviewer-003",
    );

    expect(updated).toMatchObject({
      submissionId: "sup-sub-demo-002",
      status: "approved",
      revisionNo: 3,
      reviewedBy: "platform-reviewer-003",
      reviewReasonCode: "all_documents_valid",
      reviewComment: "Approval completed.",
      canonicalDriverId: expect.stringMatching(/^drv_/),
      canonicalVehicleId: expect.stringMatching(/^veh_/),
      canonicalContractId: expect.stringMatching(/^contract_/),
      canonicalPolicyId: expect.stringMatching(/^policy_/),
    });

    await expect(service.listVehicleAffiliations()).resolves.toEqual([
      expect.objectContaining({
        vehicleId: updated.canonicalVehicleId,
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

  it("provisions driver affiliation only on first-time driver_onboarding approval and maps affiliationType", async () => {
    const buildHarness = () => {
      const auditNotificationService = new AuditNotificationService();
      const registryService = new RegulatoryRegistryService(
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
        registryService,
      );
      const submissionRepo = new SupplySubmissionRepository(undefined);
      const reviewService = new SupplyReviewService(
        registryService,
        submissionRepo,
        undefined,
        fleetPartnerService,
      );
      return {
        auditNotificationService,
        registryService,
        fleetPartnerService,
        submissionRepo,
        reviewService,
      };
    };

    const seedDriverInReview = async (
      submissionRepo: SupplySubmissionRepository,
      reviewService: SupplyReviewService,
      options?: {
        withManagementContract?: boolean;
        licenseNo?: string;
        regNo?: string;
        mobile?: string;
      },
    ) => {
      const submissionId = randomUUID();
      const now = new Date().toISOString();
      const docs: SupplyDocumentRecord[] = options?.withManagementContract
        ? [
            {
              documentId: randomUUID(),
              fleetPartnerId: "fleet-demo-001",
              submissionId,
              documentType: "driver_management_contract",
              fileObjectKey: `fleet-supply/fleet-demo-001/${submissionId}/dmc.pdf`,
              originalFileName: "dmc.pdf",
              contentType: "application/pdf",
              fileSize: 1024,
              checksumSha256: "b".repeat(64),
              effectiveFrom: "2026-01-01",
              effectiveUntil: "2027-06-30",
              reviewStatus: "pending",
              reviewComment: null,
              uploadedBy: "fleet-user-1",
              uploadedAt: now,
            },
          ]
        : [];
      await submissionRepo.persistChanges({
        submissions: [
          {
            submissionId,
            fleetPartnerId: "fleet-demo-001",
            submissionType: "driver_onboarding",
            status: "submitted",
            revisionNo: 1,
            subjectDriverId: null,
            subjectVehicleId: null,
            submittedBy: "fleet-user-1",
            submittedAt: now,
            reviewStartedBy: null,
            reviewStartedAt: null,
            reviewedBy: null,
            reviewedAt: null,
            reviewReasonCode: null,
            reviewComment: null,
            canonicalDriverId: null,
            canonicalVehicleId: null,
            canonicalContractId: null,
            canonicalPolicyId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        driverDrafts: [
          {
            submissionId,
            name: "單元司機",
            mobile: options?.mobile ?? "0988777666",
            professionalDriverLicenseNo: options?.licenseNo ?? "PDL-UNIT-001",
            professionalDriverLicenseExpiry: "2029-12-31",
            taxiDriverRegistrationNo: options?.regNo ?? "TAXI-UNIT-001",
            taxiDriverRegistrationArea: "台北市",
            taxiDriverRegistrationExpiry: "2029-12-31",
            supportedServiceProductCodes: ["taxi_realtime"],
            preferredVehicleSubmissionId: null,
          },
        ],
        documents: docs,
      });
      const inReview = await reviewService.startSubmissionReview(
        submissionId,
        { expectedRevisionNo: 1, reasonCode: "manual_screening" },
        "platform-reviewer-010",
      );
      return { submissionId, revisionNo: inReview.revisionNo };
    };

    // 1. Default contracted_under + audit without PII
    const h1 = buildHarness();
    const s1 = await seedDriverInReview(h1.submissionRepo, h1.reviewService);
    const beforeDriverIds = new Set(
      h1.fleetPartnerService
        .listFleetPartnerDrivers("fleet-demo-001")
        .map((a) => a.driverId),
    );
    const approved1 = await h1.reviewService.approveSubmission(
      s1.submissionId,
      { expectedRevisionNo: s1.revisionNo, reasonCode: "all_documents_valid" },
      "platform-reviewer-010",
    );
    const created1 = h1.fleetPartnerService
      .listFleetPartnerDrivers("fleet-demo-001")
      .filter((a) => !beforeDriverIds.has(a.driverId));
    expect(created1).toHaveLength(1);
    expect(created1[0]).toMatchObject({
      driverId: approved1.canonicalDriverId,
      fleetPartnerId: "fleet-demo-001",
      affiliationType: "contracted_under",
      effectiveUntil: null,
    });
    expect(
      h1.fleetPartnerService
        .listPortalDrivers("fleet-demo-001")
        .some((d) => d.driverId === approved1.canonicalDriverId),
    ).toBe(true);
    const audit1 = h1.auditNotificationService
      .getAuditLogsSnapshot()
      .find((entry) => entry.actionName === "create_driver_fleet_affiliation");
    expect(audit1?.newValuesSummary).toMatchObject({
      driverId: approved1.canonicalDriverId,
      fleetPartnerId: "fleet-demo-001",
      sourceSubmissionId: s1.submissionId,
    });
    const audit1Json = JSON.stringify(audit1);
    expect(audit1Json).not.toContain("PDL-UNIT-001");
    expect(audit1Json).not.toContain("TAXI-UNIT-001");
    expect(audit1Json).not.toContain("0988777666");

    // 2. Re-provisioning an already-provisioned driver_onboarding returns driverAffiliation: null
    const reprovisioned = await h1.registryService.provisionFromSubmission(
      null,
      {
        submission: approved1,
        driverDraft: null,
        vehicleDraft: null,
        documents: [],
        approvedAt: new Date().toISOString(),
        reviewerId: "platform-reviewer-010",
      },
    );
    expect(reprovisioned.driverAffiliation).toBeNull();

    // 3. driver_management_contract maps to managed_by and keeps effectiveUntil: null
    const h2 = buildHarness();
    const s2 = await seedDriverInReview(h2.submissionRepo, h2.reviewService, {
      withManagementContract: true,
      licenseNo: "PDL-UNIT-002",
      regNo: "TAXI-UNIT-002",
      mobile: "0988777667",
    });
    const approved2 = await h2.reviewService.approveSubmission(
      s2.submissionId,
      { expectedRevisionNo: s2.revisionNo, reasonCode: "all_documents_valid" },
      "platform-reviewer-010",
    );
    const created2 = h2.fleetPartnerService
      .listFleetPartnerDrivers("fleet-demo-001")
      .filter((a) => a.driverId === approved2.canonicalDriverId);
    expect(created2).toHaveLength(1);
    expect(created2[0]).toMatchObject({
      affiliationType: "managed_by",
      effectiveUntil: null,
    });

    // 4. requestRevision and rejectSubmission create no driver affiliation or audit event
    const h3 = buildHarness();
    const s3 = await seedDriverInReview(h3.submissionRepo, h3.reviewService);
    const beforeCount3 =
      h3.fleetPartnerService.listFleetPartnerDrivers("fleet-demo-001").length;
    await h3.reviewService.requestRevision(
      s3.submissionId,
      { expectedRevisionNo: s3.revisionNo, reasonCode: "missing_info" },
      "platform-reviewer-010",
    );
    const s4 = await seedDriverInReview(h3.submissionRepo, h3.reviewService);
    await h3.reviewService.rejectSubmission(
      s4.submissionId,
      { expectedRevisionNo: s4.revisionNo, reasonCode: "invalid_document" },
      "platform-reviewer-010",
    );
    expect(
      h3.fleetPartnerService.listFleetPartnerDrivers("fleet-demo-001"),
    ).toHaveLength(beforeCount3);
    expect(
      h3.auditNotificationService
        .getAuditLogsSnapshot()
        .some(
          (entry) => entry.actionName === "create_driver_fleet_affiliation",
        ),
    ).toBe(false);
  });
});
