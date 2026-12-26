import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SupplyDocumentRecord } from "@drts/contracts";
import { DatabaseService } from "../../src/common/db";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../src/common/idempotency";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { FleetPartnerController } from "../../src/modules/fleet-partner/fleet-partner.controller";
import { FleetPartnerRepository } from "../../src/modules/fleet-partner/fleet-partner.repository";
import { FleetPartnerService } from "../../src/modules/fleet-partner/fleet-partner.service";
import { SupplyReadinessService } from "../../src/modules/fleet-partner/supply-readiness.service";
import { SupplyReviewService } from "../../src/modules/fleet-partner/supply-review.service";
import { SupplySubmissionRepository } from "../../src/modules/fleet-partner/supply-submission.repository";
import { SupplySubmissionService } from "../../src/modules/fleet-partner/supply-submission.service";
import type { SupplySubmissionDetail } from "../../src/modules/fleet-partner/supply-submission.types";
import { ContractOperationalViewService } from "../../src/modules/regulatory-registry/contract-operational-view.service";
import { RegulatoryRegistryRepository } from "../../src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";

const DATABASE_URL = process.env.DATABASE_URL;

function buildServices(db?: DatabaseService) {
  const audit = new AuditNotificationService();
  const events = {
    publishDriverLocationUpdated: vi.fn(),
    publishSupplyLifecycleUpdated: vi.fn(),
  } as unknown as OpsDispatchEventsService;
  const driverProfile = new DriverProfileService(audit);
  const registryRepo = new RegulatoryRegistryRepository(db);
  const registry = new RegulatoryRegistryService(
    events,
    audit,
    driverProfile,
    registryRepo,
  );
  const submissionRepo = new SupplySubmissionRepository(db);
  const idempotencyRepo = new IdempotencyRepository(db);
  const idempotencyService = new IdempotencyService(idempotencyRepo);
  const submissionService = new SupplySubmissionService(
    submissionRepo,
    registry,
    audit,
    idempotencyService,
  );
  const fleetPartnerRepo = new FleetPartnerRepository(db);
  const fleetPartnerService = new FleetPartnerService(
    {} as never,
    {} as never,
    registry,
    fleetPartnerRepo,
  );
  const reviewService = new SupplyReviewService(
    registry,
    submissionRepo,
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
    submissionRepo,
  );
  const controller = new FleetPartnerController(
    fleetPartnerService,
    submissionService,
    undefined as never,
    reviewService,
    readinessService,
    undefined,
    idempotencyService,
  );

  return {
    audit,
    events,
    registryRepo,
    registry,
    fleetPartnerRepo,
    fleetPartnerService,
    submissionRepo,
    idempotencyRepo,
    idempotencyService,
    submissionService,
    reviewService,
    readinessService,
    controller,
  };
}

describe("INT-SUP-REN-001 approved supply renewal integration", () => {
  it("executes FleetPartnerController + SupplySubmissionService + SupplyReviewService + SupplyReadinessService end-to-end renewal recovery", async () => {
    const s = buildServices();
    await s.submissionService.onModuleInit();
    await s.reviewService.onModuleInit();

    const fleetPartnerId = "fleet-demo-001";
    const partnerIdentity = {
      authMode: "jwt_bearer" as const,
      actorType: "partner_user" as const,
      actorId: "fleet-operator-001",
      realm: "partner" as const,
      tenantId: null,
      partnerId: fleetPartnerId,
      roles: ["partner"],
      roleFamilies: ["partner" as const],
      scopes: ["partner:read", "partner:write"],
      requestId: "req-ren-001",
    };

    // 1.Onboard and approve initial vehicle submission via SupplySubmissionService + SupplyReviewService
    const initialCreated = await s.submissionService.createVehicleDraft(
      fleetPartnerId,
      partnerIdentity.actorId,
      {
        plateNo: "TPE-INT-8801",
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
    const initialSubId = initialCreated.submission.submissionId;
    const initialSubRec = s.submissionService.requireScopedSubmission(
      initialSubId,
      fleetPartnerId,
    );
    for (const [docType, until] of [
      ["vehicle_registration", "2030-12-31"],
      ["insurance_policy", "2028-12-31"],
      ["fleet_participation_contract", "2029-12-31"],
    ] as const) {
      s.submissionService.replaceDocument({
        documentId: randomUUID(),
        fleetPartnerId,
        submissionId: initialSubId,
        documentType: docType,
        fileObjectKey: `fleet-supply/${fleetPartnerId}/${initialSubId}/${docType}.pdf`,
        originalFileName: `${docType}.pdf`,
        contentType: "application/pdf",
        fileSize: 1024,
        checksumSha256: "e".repeat(64),
        effectiveFrom: "2025-01-01",
        effectiveUntil: until,
        reviewStatus: "pending",
        reviewComment: null,
        uploadedBy: partnerIdentity.actorId,
        uploadedAt: new Date().toISOString(),
      });
    }
    s.submissionService.bumpRevisionForSubmission(initialSubRec);
    await s.submissionService.persistSubmissionAndDocuments(
      initialSubRec,
      s.submissionService.listDocumentsForSubmission(initialSubId),
      "attach_initial_docs",
    );
    const initialDetail = await s.submissionService.getSupplySubmissionDetail(
      fleetPartnerId,
      initialSubId,
    );
    await s.submissionService.submitSupplySubmission(
      fleetPartnerId,
      initialSubId,
      partnerIdentity.actorId,
      { expectedRevisionNo: initialDetail.submission.revisionNo },
    );
    const initialSubmitted =
      await s.submissionService.getSupplySubmissionDetail(
        fleetPartnerId,
        initialSubId,
      );
    const initialInReview = await s.reviewService.startSubmissionReview(
      initialSubId,
      {
        expectedRevisionNo: initialSubmitted.submission.revisionNo,
        reasonCode: "manual_screening",
      },
      "platform-reviewer-001",
    );
    const initialApproved = await s.reviewService.approveSubmission(
      initialSubId,
      {
        expectedRevisionNo: initialInReview.revisionNo,
        reasonCode: "all_documents_valid",
        comment: "Initial vehicle onboarding approved.",
      },
      "platform-reviewer-001",
    );
    const canonicalVehicleId = initialApproved.canonicalVehicleId!;
    const initialPolicyId = initialApproved.canonicalPolicyId!;
    const initialContractId = initialApproved.canonicalContractId!;
    expect(canonicalVehicleId).toBeTruthy();

    await s.submissionService.syncState();

    // 2. Expire the vehicle's insurance policy and verify readiness becomes not_ready
    await s.registry.activateInsurancePolicy(initialPolicyId, {
      startAt: "2019-01-01T00:00:00.000Z",
      endAt: "2020-01-01T23:59:59.000Z",
    } as any);
    const targetsEnvelope = await s.controller.listSupplyRenewalTargets(
      fleetPartnerId,
      "req-targets-1",
    );
    const targetVehicle = targetsEnvelope.data.vehicles.find(
      (v) => v.vehicleId === canonicalVehicleId,
    )!;
    expect(targetVehicle).toBeDefined();
    expect(targetVehicle.ready).toBe(false);
    expect(targetVehicle.reasonCodes).toContain("INSURANCE_EXPIRED");

    // 3. Create insurance_update draft through FleetPartnerController with Idempotency-Key and verify replay + conflict
    const firstHeaders: Record<string, string> = {};
    const firstRes = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
      },
      setHeader(name: string, value: string) {
        firstHeaders[name.toLowerCase()] = value;
      },
    };
    const createdEnvelope = await s.controller.createSupplyRenewalSubmission(
      fleetPartnerId,
      undefined,
      {
        submissionType: "insurance_update",
        subjectVehicleId: canonicalVehicleId,
      },
      "req-create-ren-1",
      partnerIdentity,
      "idem-ren-int-001",
      firstRes,
    );
    const renewalSubId = createdEnvelope.data.submission.submissionId;
    expect(firstRes.statusCode).toBe(201);
    expect(firstHeaders["x-idempotent-replay"]).toBeUndefined();
    expect(createdEnvelope.data.submission.submissionType).toBe(
      "insurance_update",
    );
    expect(createdEnvelope.data.submission.canonicalVehicleId).toBe(
      canonicalVehicleId,
    );

    // Replay with identical Idempotency-Key and payload returns stored submission without creating a duplicate or throwing 409
    const replayHeaders: Record<string, string> = {};
    const replayRes = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
      },
      setHeader(name: string, value: string) {
        replayHeaders[name.toLowerCase()] = value;
      },
    };
    const replayedEnvelope = await s.controller.createSupplyRenewalSubmission(
      fleetPartnerId,
      undefined,
      {
        submissionType: "insurance_update",
        subjectVehicleId: canonicalVehicleId,
      },
      "req-create-ren-1-replay",
      partnerIdentity,
      "idem-ren-int-001",
      replayRes,
    );
    expect(replayRes.statusCode).toBe(201);
    expect(replayHeaders["x-idempotent-replay"]).toBe("true");
    expect(replayedEnvelope.data.submission.submissionId).toBe(renewalSubId);

    // Reusing the same Idempotency-Key with a different payload rejects with 409 IDEMPOTENCY_KEY_REUSED
    await expect(
      s.controller.createSupplyRenewalSubmission(
        fleetPartnerId,
        undefined,
        {
          submissionType: "contract_update",
          subjectVehicleId: canonicalVehicleId,
        },
        "req-create-ren-1-conflict",
        partnerIdentity,
        "idem-ren-int-001",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "IDEMPOTENCY_KEY_REUSED",
    });

    // Omitting Idempotency-Key on a duplicate active target/type still rejects with 409 ACTIVE_RENEWAL_SUBMISSION_EXISTS
    await expect(
      s.controller.createSupplyRenewalSubmission(
        fleetPartnerId,
        undefined,
        {
          submissionType: "insurance_update",
          subjectVehicleId: canonicalVehicleId,
        },
        "req-create-ren-1-nokey-dup",
        partnerIdentity,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "ACTIVE_RENEWAL_SUBMISSION_EXISTS",
    });

    // 4. Attach renewed insurance_policy document and submit
    const subRecord = s.submissionService.requireScopedSubmission(
      renewalSubId,
      fleetPartnerId,
    );
    const renewedPolicyDoc: SupplyDocumentRecord = {
      documentId: randomUUID(),
      fleetPartnerId,
      submissionId: renewalSubId,
      documentType: "insurance_policy",
      fileObjectKey: `fleet-supply/${fleetPartnerId}/${renewalSubId}/policy-renewed.pdf`,
      originalFileName: "policy-renewed.pdf",
      contentType: "application/pdf",
      fileSize: 2048,
      checksumSha256: "f".repeat(64),
      effectiveFrom: "2026-01-01",
      effectiveUntil: "2031-12-31",
      reviewStatus: "pending",
      reviewComment: null,
      uploadedBy: partnerIdentity.actorId,
      uploadedAt: new Date().toISOString(),
    };
    s.submissionService.replaceDocument(renewedPolicyDoc);
    s.submissionService.bumpRevisionForSubmission(subRecord);
    await s.submissionService.persistSubmissionAndDocuments(
      subRecord,
      s.submissionService.listDocumentsForSubmission(renewalSubId),
      "attach_renewed_policy",
    );

    const detailBeforeSubmit =
      await s.submissionService.getSupplySubmissionDetail(
        fleetPartnerId,
        renewalSubId,
      );
    await s.submissionService.submitSupplySubmission(
      fleetPartnerId,
      renewalSubId,
      partnerIdentity.actorId,
      { expectedRevisionNo: detailBeforeSubmit.submission.revisionNo },
    );

    // 5. Platform Reviewer starts review and approves
    const detailSubmitted = await s.submissionService.getSupplySubmissionDetail(
      fleetPartnerId,
      renewalSubId,
    );
    const inReview = await s.reviewService.startSubmissionReview(
      renewalSubId,
      {
        expectedRevisionNo: detailSubmitted.submission.revisionNo,
        reasonCode: "manual_screening",
      },
      "platform-reviewer-002",
    );
    const approvedRenewal = await s.reviewService.approveSubmission(
      renewalSubId,
      {
        expectedRevisionNo: inReview.revisionNo,
        reasonCode: "all_documents_valid",
        comment: "Renewed policy verified.",
      },
      "platform-reviewer-002",
    );

    expect(approvedRenewal.status).toBe("approved");
    expect(approvedRenewal.canonicalVehicleId).toBe(canonicalVehicleId);
    expect(approvedRenewal.canonicalPolicyId).toBeTruthy();
    expect(approvedRenewal.canonicalPolicyId).not.toBe(initialPolicyId);
    expect(approvedRenewal.canonicalContractId).toBe(initialContractId);

    // 6. Verify readiness aggregates prior registration + contract with renewed insurance
    await s.submissionService.syncState();
    const readinessAfter =
      await s.readinessService.listFleetPartnerReadiness(fleetPartnerId);
    const vehicleReadinessAfter = readinessAfter.find(
      (r) => r.subjectType === "vehicle" && r.subjectId === canonicalVehicleId,
    )!;
    expect(vehicleReadinessAfter.state).toBe("ready");
    expect(vehicleReadinessAfter.reasonCodes).toEqual([]);
  });

  describe.runIf(Boolean(DATABASE_URL))(
    "against migrated PostgreSQL (V0134 + production repositories)",
    () => {
      const databases: DatabaseService[] = [];
      const createdSubmissionIds = new Set<string>();
      const createdVehicleIds = new Set<string>();
      const createdDriverIds = new Set<string>();
      const createdFleetPartnerIds = new Set<string>();

      function createDb() {
        const instance = new DatabaseService();
        databases.push(instance);
        return instance;
      }

      afterEach(async () => {
        try {
          if (DATABASE_URL) {
            const cleanup = createDb();
            if (createdFleetPartnerIds.size > 0) {
              const fpIds = [...createdFleetPartnerIds];
              await cleanup.query(
                "DELETE FROM ops.idempotency_records WHERE scope = ANY($1::text[])",
                [
                  fpIds.map(
                    (fp) => `fleet-partner:${fp}:supply_renewal_create`,
                  ),
                ],
              );
              await cleanup.query(
                "DELETE FROM fleet.vehicle_fleet_affiliations WHERE fleet_partner_id = ANY($1::text[])",
                [fpIds],
              );
              await cleanup.query(
                "DELETE FROM admin.phase1_driver_fleet_affiliations WHERE fleet_partner_id = ANY($1::text[])",
                [fpIds],
              );
              await cleanup.query(
                "DELETE FROM admin.phase1_fleet_partners WHERE fleet_partner_id = ANY($1::text[])",
                [fpIds],
              );
            }
            if (createdSubmissionIds.size > 0) {
              const subIds = [...createdSubmissionIds];
              await cleanup.query(
                "DELETE FROM fleet.vehicle_fleet_affiliations WHERE source_submission_id = ANY($1::uuid[])",
                [subIds],
              );
              await cleanup.query(
                "DELETE FROM fleet.supply_review_events WHERE submission_id = ANY($1::uuid[])",
                [subIds],
              );
              await cleanup.query(
                "DELETE FROM fleet.supply_documents WHERE submission_id = ANY($1::uuid[])",
                [subIds],
              );
              await cleanup.query(
                "DELETE FROM fleet.vehicle_supply_drafts WHERE submission_id = ANY($1::uuid[])",
                [subIds],
              );
              await cleanup.query(
                "DELETE FROM fleet.driver_supply_drafts WHERE submission_id = ANY($1::uuid[])",
                [subIds],
              );
              await cleanup.query(
                "DELETE FROM fleet.supply_submissions WHERE submission_id = ANY($1::uuid[])",
                [subIds],
              );
            }
            if (createdVehicleIds.size > 0) {
              const vehIds = [...createdVehicleIds];
              await cleanup.query(
                `DELETE FROM reg.phase1_registry_expiry_events
                 WHERE entity_id IN (
                   SELECT policy_id FROM reg.phase1_registry_policies WHERE vehicle_id = ANY($1::text[])
                   UNION
                   SELECT contract_id FROM reg.phase1_registry_contracts WHERE vehicle_id = ANY($1::text[])
                 )`,
                [vehIds],
              );
              await cleanup.query(
                "DELETE FROM reg.phase1_registry_supply_pairs WHERE vehicle_id = ANY($1::text[])",
                [vehIds],
              );
              await cleanup.query(
                "DELETE FROM reg.phase1_registry_policies WHERE vehicle_id = ANY($1::text[])",
                [vehIds],
              );
              await cleanup.query(
                "DELETE FROM reg.phase1_registry_contracts WHERE vehicle_id = ANY($1::text[])",
                [vehIds],
              );
              await cleanup.query(
                "DELETE FROM reg.phase1_registry_exclusivities WHERE vehicle_id = ANY($1::text[])",
                [vehIds],
              );
              await cleanup.query(
                "DELETE FROM reg.vehicle_passenger_disclosure_profiles WHERE vehicle_id = ANY($1::text[])",
                [vehIds],
              );
              await cleanup.query(
                "DELETE FROM reg.phase1_registry_vehicles WHERE vehicle_id = ANY($1::text[])",
                [vehIds],
              );
            }
            if (createdDriverIds.size > 0) {
              const drvIds = [...createdDriverIds];
              await cleanup.query(
                "DELETE FROM reg.phase1_registry_expiry_events WHERE entity_id = ANY($1::text[])",
                [drvIds],
              );
              await cleanup.query(
                "DELETE FROM reg.driver_public_registration_credentials WHERE driver_id = ANY($1::text[])",
                [drvIds],
              );
              await cleanup.query(
                "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
                [drvIds],
              );
            }
          }
        } finally {
          createdSubmissionIds.clear();
          createdVehicleIds.clear();
          createdDriverIds.clear();
          createdFleetPartnerIds.clear();
          await Promise.all(
            databases.splice(0).map((db) => db.onModuleDestroy()),
          );
          vi.restoreAllMocks();
        }
      });

      it("applies V0134 indexes and constraint, commits same-plate renewal + policy/contract history + R14 event supersession atomically, and rolls back on failure", async () => {
        const db = createDb();
        const s = buildServices(db);

        // Verify V0134 indexes exist in PostgreSQL
        const indexCheck = await db.query<{ indexname: string }>(
          `SELECT indexname
           FROM pg_indexes
           WHERE schemaname = 'fleet'
             AND indexname IN (
               'idx_vehicle_supply_drafts_plate_no',
               'idx_supply_submissions_partner_subject_vehicle',
               'idx_supply_submissions_canonical_vehicle_status'
             )
           ORDER BY indexname`,
        );
        expect(indexCheck.rows.map((r) => r.indexname)).toEqual([
          "idx_supply_submissions_canonical_vehicle_status",
          "idx_supply_submissions_partner_subject_vehicle",
          "idx_vehicle_supply_drafts_plate_no",
        ]);

        const fleetPartnerId = `fleet-pg-ren-${randomUUID().slice(0, 8)}`;
        createdFleetPartnerIds.add(fleetPartnerId);
        const plateNo = `PG-${randomUUID().slice(0, 6).toUpperCase()}`;

        await s.submissionService.onModuleInit();
        await s.reviewService.onModuleInit();

        // 1. Create and approve initial vehicle_onboarding in PostgreSQL
        const onboardingCreated = await s.submissionService.createVehicleDraft(
          fleetPartnerId,
          "fleet-actor-pg",
          {
            plateNo,
            licenseType: "taxi",
            brand: "Toyota",
            model: "Corolla Cross",
            modelYear: 2025,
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
        const onboardingSubId = onboardingCreated.submission.submissionId;
        createdSubmissionIds.add(onboardingSubId);

        const attachDocs = async (
          submissionId: string,
          docs: Array<{
            documentType: SupplyDocumentRecord["documentType"];
            effectiveFrom: string;
            effectiveUntil: string;
          }>,
        ) => {
          const sub = s.submissionService.requireScopedSubmission(
            submissionId,
            fleetPartnerId,
          );
          for (const d of docs) {
            s.submissionService.replaceDocument({
              documentId: randomUUID(),
              fleetPartnerId,
              submissionId,
              documentType: d.documentType,
              fileObjectKey: `fleet-supply/${fleetPartnerId}/${submissionId}/${d.documentType}.pdf`,
              originalFileName: `${d.documentType}.pdf`,
              contentType: "application/pdf",
              fileSize: 1024,
              checksumSha256: "d".repeat(64),
              effectiveFrom: d.effectiveFrom,
              effectiveUntil: d.effectiveUntil,
              reviewStatus: "pending",
              reviewComment: null,
              uploadedBy: "fleet-actor-pg",
              uploadedAt: new Date().toISOString(),
            });
          }
          s.submissionService.bumpRevisionForSubmission(sub);
          await s.submissionService.persistSubmissionAndDocuments(
            sub,
            s.submissionService.listDocumentsForSubmission(submissionId),
            "pg_attach_docs",
          );
        };

        await attachDocs(onboardingSubId, [
          {
            documentType: "vehicle_registration",
            effectiveFrom: "2025-01-01",
            effectiveUntil: "2030-12-31",
          },
          {
            documentType: "insurance_policy",
            effectiveFrom: "2025-01-01",
            effectiveUntil: "2027-12-31",
          },
          {
            documentType: "fleet_participation_contract",
            effectiveFrom: "2025-01-01",
            effectiveUntil: "2029-12-31",
          },
        ]);

        const onbDetail = await s.submissionService.getSupplySubmissionDetail(
          fleetPartnerId,
          onboardingSubId,
        );
        await s.submissionService.submitSupplySubmission(
          fleetPartnerId,
          onboardingSubId,
          "fleet-actor-pg",
          { expectedRevisionNo: onbDetail.submission.revisionNo },
        );
        const onbSubmitted =
          await s.submissionService.getSupplySubmissionDetail(
            fleetPartnerId,
            onboardingSubId,
          );
        const onbInReview = await s.reviewService.startSubmissionReview(
          onboardingSubId,
          {
            expectedRevisionNo: onbSubmitted.submission.revisionNo,
            reasonCode: "manual_screening",
          },
          "reviewer-pg-1",
        );
        const onbApproved = await s.reviewService.approveSubmission(
          onboardingSubId,
          {
            expectedRevisionNo: onbInReview.revisionNo,
            reasonCode: "all_documents_valid",
          },
          "reviewer-pg-1",
        );

        const canonicalVehicleId = onbApproved.canonicalVehicleId!;
        const initialPolicyId = onbApproved.canonicalPolicyId!;
        createdVehicleIds.add(canonicalVehicleId);

        // Seed an active R14 pre-expiry event for the initial policy in PostgreSQL
        const preexpiryEventId = randomUUID();
        const fingerprint = createHash("sha256")
          .update(
            JSON.stringify([
              "credential-preexpiry/v1",
              "regulatory-registry",
              "policy",
              initialPolicyId,
              preexpiryEventId,
            ]),
          )
          .digest("hex");
        await db.query(
          `INSERT INTO reg.phase1_registry_expiry_events (
             event_id, scope, entity_type, entity_id, credential_type,
             source_fingerprint, source_expiry_at, status
           ) VALUES ($1, 'regulatory-registry', 'policy', $2, 'preexpiry:insurance_policy:30', $3, '2027-12-31T23:59:59.000Z', 'pending')`,
          [preexpiryEventId, initialPolicyId, fingerprint],
        );

        // 2. Create a second vehicle_supply_drafts row with the SAME plate via createRenewalDraft (permitted by V0134!)
        await s.submissionService.syncState();
        const renewalCreated = await s.submissionService.createRenewalDraft(
          fleetPartnerId,
          "fleet-actor-pg",
          {
            submissionType: "insurance_update",
            subjectVehicleId: canonicalVehicleId,
          },
        );
        const renewalSubId = renewalCreated.submission.submissionId;
        createdSubmissionIds.add(renewalSubId);

        await attachDocs(renewalSubId, [
          {
            documentType: "insurance_policy",
            effectiveFrom: "2026-01-01",
            effectiveUntil: "2031-12-31",
          },
        ]);
        const renDetail = await s.submissionService.getSupplySubmissionDetail(
          fleetPartnerId,
          renewalSubId,
        );
        await s.submissionService.submitSupplySubmission(
          fleetPartnerId,
          renewalSubId,
          "fleet-actor-pg",
          { expectedRevisionNo: renDetail.submission.revisionNo },
        );
        const renSubmitted =
          await s.submissionService.getSupplySubmissionDetail(
            fleetPartnerId,
            renewalSubId,
          );
        const renInReview = await s.reviewService.startSubmissionReview(
          renewalSubId,
          {
            expectedRevisionNo: renSubmitted.submission.revisionNo,
            reasonCode: "manual_screening",
          },
          "reviewer-pg-2",
        );

        // 3. Inject a downstream failure on INSERT INTO fleet.supply_review_events during approveSubmission to prove atomic rollback
        const origConnect = db.connect.bind(db);
        let failOnce = true;
        const connectSpy = vi
          .spyOn(db, "connect")
          .mockImplementation(async () => {
            const client = await origConnect();
            const origQuery = client.query.bind(client);
            client.query = (async (...args: unknown[]) => {
              if (
                failOnce &&
                String(args[0]).includes(
                  "INSERT INTO fleet.supply_review_events",
                )
              ) {
                failOnce = false;
                throw new Error("INJECTED_REVIEW_EVENT_WRITE_FAILURE");
              }
              return (origQuery as (...a: unknown[]) => unknown)(...args);
            }) as typeof client.query;
            return client;
          });

        await expect(
          s.reviewService.approveSubmission(
            renewalSubId,
            {
              expectedRevisionNo: renInReview.revisionNo,
              reasonCode: "all_documents_valid",
            },
            "reviewer-pg-2",
          ),
        ).rejects.toThrow("INJECTED_REVIEW_EVENT_WRITE_FAILURE");
        connectSpy.mockRestore();

        // Verify PostgreSQL rolled back the submission status, policy creation, and R14 event supersession!
        const afterRollback = await db.query<{
          sub_status: string;
          policy_count: number;
          event_status: string;
        }>(
          `SELECT
             (SELECT status FROM fleet.supply_submissions WHERE submission_id = $1) AS sub_status,
             (SELECT count(*)::int FROM reg.phase1_registry_policies WHERE vehicle_id = $2) AS policy_count,
             (SELECT status FROM reg.phase1_registry_expiry_events WHERE event_id = $3) AS event_status`,
          [renewalSubId, canonicalVehicleId, preexpiryEventId],
        );
        expect(afterRollback.rows[0]).toEqual({
          sub_status: "in_review",
          policy_count: 1,
          event_status: "pending",
        });

        // 4. Now approve normally and verify atomic commit of submission, new policy, superseded old policy, and superseded R14 event
        const approvedRenewal = await s.reviewService.approveSubmission(
          renewalSubId,
          {
            expectedRevisionNo: renInReview.revisionNo,
            reasonCode: "all_documents_valid",
          },
          "reviewer-pg-2",
        );
        expect(approvedRenewal.status).toBe("approved");
        expect(approvedRenewal.canonicalVehicleId).toBe(canonicalVehicleId);
        expect(approvedRenewal.canonicalPolicyId).not.toBe(initialPolicyId);

        const afterCommit = await db.query<{
          sub_status: string;
          policy_count: number;
          event_status: string;
        }>(
          `SELECT
             (SELECT status FROM fleet.supply_submissions WHERE submission_id = $1) AS sub_status,
             (SELECT count(*)::int FROM reg.phase1_registry_policies WHERE vehicle_id = $2) AS policy_count,
             (SELECT status FROM reg.phase1_registry_expiry_events WHERE event_id = $3) AS event_status`,
          [renewalSubId, canonicalVehicleId, preexpiryEventId],
        );
        expect(afterCommit.rows[0]).toEqual({
          sub_status: "approved",
          policy_count: 2,
          event_status: "superseded",
        });

        await db.query(
          "DELETE FROM reg.phase1_registry_expiry_events WHERE event_id = $1",
          [preexpiryEventId],
        );
      });

      /**
       * An approved, exclusively bound vehicle. Its approved driver accepts both
       * categories, so only the vehicle decides which dispatch lists it is on.
       */
      async function provisionDispatchableVehicle(db: DatabaseService) {
        const s = buildServices(db);
        const fleetPartnerId = `fleet-pg-svc-${randomUUID().slice(0, 8)}`;
        createdFleetPartnerIds.add(fleetPartnerId);
        await s.fleetPartnerRepo.persistChanges({
          fleetPartners: [
            {
              fleetPartnerId,
              legalName: `PG Service Fleet ${fleetPartnerId}`,
              displayName: "PG Service Fleet",
              businessRegistrationNo: "24567890",
              contactName: "PG Ops",
              contactPhone: "+886-2-5550-0099",
              active: true,
              partnershipType: "fleet_management",
            },
          ],
        });
        await s.fleetPartnerService.onModuleInit();
        await s.submissionService.onModuleInit();
        await s.reviewService.onModuleInit();

        /** Documents, submits and opens a draft; returns its approval. */
        const openForReview = async (
          submissionId: string,
          documentTypes: SupplyDocumentRecord["documentType"][],
        ) => {
          createdSubmissionIds.add(submissionId);
          const submission = s.submissionService.requireScopedSubmission(
            submissionId,
            fleetPartnerId,
          );
          for (const documentType of documentTypes) {
            s.submissionService.replaceDocument({
              documentId: randomUUID(),
              fleetPartnerId,
              submissionId,
              documentType,
              fileObjectKey: `fleet-supply/${fleetPartnerId}/${submissionId}/${documentType}.pdf`,
              originalFileName: `${documentType}.pdf`,
              contentType: "application/pdf",
              fileSize: 1024,
              checksumSha256: "c".repeat(64),
              effectiveFrom: "2025-01-01",
              effectiveUntil: "2031-12-31",
              reviewStatus: "pending",
              reviewComment: null,
              uploadedBy: "fleet-actor-pg",
              uploadedAt: new Date().toISOString(),
            });
          }
          s.submissionService.bumpRevisionForSubmission(submission);
          await s.submissionService.persistSubmissionAndDocuments(
            submission,
            s.submissionService.listDocumentsForSubmission(submissionId),
            "pg_attach_docs",
          );
          await s.submissionService.submitSupplySubmission(
            fleetPartnerId,
            submissionId,
            "fleet-actor-pg",
            { expectedRevisionNo: submission.revisionNo },
          );
          const submitted = await s.submissionService.getSupplySubmissionDetail(
            fleetPartnerId,
            submissionId,
          );
          const inReview = await s.reviewService.startSubmissionReview(
            submissionId,
            {
              expectedRevisionNo: submitted.submission.revisionNo,
              reasonCode: "manual_screening",
            },
            "reviewer-pg-svc",
          );
          return async () => {
            const approved = await s.reviewService.approveSubmission(
              submissionId,
              {
                expectedRevisionNo: inReview.revisionNo,
                reasonCode: "all_documents_valid",
              },
              "reviewer-pg-svc",
            );
            await s.submissionService.syncState();
            return approved;
          };
        };

        const identity = randomUUID().slice(0, 8);
        const driver = await s.submissionService.createDriverDraft(
          fleetPartnerId,
          "fleet-actor-pg",
          {
            name: `PG 服務類別司機 ${identity}`,
            mobile: "0912000777",
            professionalDriverLicenseNo: `PDL-SVC-${identity}`,
            professionalDriverLicenseExpiry: "2031-12-31",
            taxiDriverRegistrationNo: `REG-SVC-${identity}`,
            taxiDriverRegistrationArea: "台北市",
            taxiDriverRegistrationExpiry: "2031-12-31",
            supportedServiceProductCodes: [
              "taxi_realtime",
              "enterprise_dispatch",
            ],
            preferredVehicleSubmissionId: null,
          },
        );
        const approveDriver = await openForReview(
          driver.submission.submissionId,
          ["professional_driver_license", "taxi_driver_registration"],
        );
        const driverId = (await approveDriver()).canonicalDriverId!;
        createdDriverIds.add(driverId);

        const onboarding = await s.submissionService.createVehicleDraft(
          fleetPartnerId,
          "fleet-actor-pg",
          {
            plateNo: `PG-${randomUUID().slice(0, 6).toUpperCase()}`,
            licenseType: "multi_purpose_taxi",
            brand: "Toyota",
            model: "Corolla Cross",
            modelYear: 2025,
            seatCount: 4,
            luggageCapacity: 2,
            businessArea: "台北市",
            supportedServiceProductCodes: ["taxi_realtime"],
            airportTransferEligible: true,
            fixedFareAllowed: true,
            currentDriverSubmissionId: driver.submission.submissionId,
            doorCount: 4,
            color: "White",
          },
        );
        const approveOnboarding = await openForReview(
          onboarding.submission.submissionId,
          [
            "vehicle_registration",
            "insurance_policy",
            "fleet_participation_contract",
          ],
        );
        const vehicleId = (await approveOnboarding()).canonicalVehicleId!;
        createdVehicleIds.add(vehicleId);
        await s.registry.submitExclusivityReview(vehicleId, {
          exclusiveProviderName: "PG Service Fleet",
          exclusiveOperatorId: fleetPartnerId,
          effectiveStart: "2025-01-01T00:00:00.000Z",
          effectiveEnd: "2031-12-31T23:59:59.000Z",
        });
        await s.registry.approveExclusivity(vehicleId, {
          reviewerId: "reviewer-pg-svc",
          exclusiveOperatorId: fleetPartnerId,
        });
        await s.registry.recordDriverLocation({
          driverId,
          lat: 25.033,
          lng: 121.5654,
          accuracyM: 5,
          recordedAt: new Date().toISOString(),
        });

        const openRenewal = async (
          submissionType: "contract_update" | "insurance_update",
          codes?: string[],
          edit?: (created: SupplySubmissionDetail) => Promise<unknown>,
        ) => {
          const created = await s.submissionService.createRenewalDraft(
            fleetPartnerId,
            "fleet-actor-pg",
            {
              submissionType,
              subjectVehicleId: vehicleId,
              ...(codes
                ? { vehicleDraft: { supportedServiceProductCodes: codes } }
                : {}),
            },
          );
          await edit?.(created);
          return openForReview(created.submission.submissionId, [
            submissionType === "contract_update"
              ? "fleet_participation_contract"
              : "insurance_policy",
          ]);
        };

        /** The saved rows, read back directly, and what this process serves. */
        const readBack = async () => {
          const rows = await db.query<{
            buckets: string[];
            in_force: string[];
            contract_count: number;
          }>(
            `SELECT v.record->'supportedServiceBuckets' AS buckets,
                    (SELECT array_agg(c.record->>'serviceScope')
                       FROM reg.phase1_registry_contracts c
                      WHERE c.vehicle_id = v.vehicle_id
                        AND c.record->>'supersededByContractId' IS NULL) AS in_force,
                    (SELECT count(*)::int
                       FROM reg.phase1_registry_contracts c
                      WHERE c.vehicle_id = v.vehicle_id) AS contract_count
               FROM reg.phase1_registry_vehicles v
              WHERE v.vehicle_id = $1`,
            [vehicleId],
          );
          const contracts = s.registry
            .listContracts()
            .filter((row) => row.vehicleId === vehicleId);
          const saved = {
            vehicle: rows.rows[0]!.buckets,
            contracts: rows.rows[0]!.in_force,
            contractCount: rows.rows[0]!.contract_count,
          };
          expect({
            vehicle: s.registry
              .listVehicles()
              .find((row) => row.vehicleId === vehicleId)!
              .supportedServiceBuckets,
            contracts: contracts
              .filter((row) => !row.supersededByContractId)
              .map((row) => row.serviceScope),
            contractCount: contracts.length,
          }).toEqual(saved);
          return {
            ...saved,
            candidateFor: (
              ["standard_taxi", "business_dispatch"] as const
            ).filter((bucket) =>
              s.registry
                .getEligibleCandidates(
                  bucket,
                  { lat: 25.04, lng: 121.56 },
                  { requestingOperatorId: fleetPartnerId },
                )
                .some((row) => row.vehicleId === vehicleId),
            ),
          };
        };

        return { s, fleetPartnerId, vehicleId, openRenewal, readBack };
      }

      it("saves the renewed service category on the vehicle and the contract in one transaction, and neither when it fails", async () => {
        const db = createDb();
        const { s, openRenewal, readBack } =
          await provisionDispatchableVehicle(db);
        const taxi = {
          vehicle: ["standard_taxi"],
          contracts: ["standard_taxi"],
          contractCount: 1,
          candidateFor: ["standard_taxi"],
        };
        expect(await readBack()).toEqual(taxi);

        // The review event is written after the vehicle and the contract.
        const approveBusiness = await openRenewal("contract_update", [
          "enterprise_dispatch",
        ]);
        const connect = db.connect.bind(db);
        const statements: string[] = [];
        // Pooled connections outlive the spy, so the failure has its own switch.
        let failing = true;
        const connectSpy = vi
          .spyOn(db, "connect")
          .mockImplementation(async () => {
            const client = await connect();
            const query = client.query.bind(client);
            client.query = (async (...args: unknown[]) => {
              statements.push(String(args[0]));
              if (
                failing &&
                String(args[0]).includes(
                  "INSERT INTO fleet.supply_review_events",
                )
              ) {
                throw new Error("INJECTED_REVIEW_EVENT_WRITE_FAILURE");
              }
              return (query as (...a: unknown[]) => unknown)(...args);
            }) as typeof client.query;
            return client;
          });
        await expect(approveBusiness()).rejects.toThrow(
          "INJECTED_REVIEW_EVENT_WRITE_FAILURE",
        );
        failing = false;
        connectSpy.mockRestore();
        for (const table of ["vehicles", "contracts"]) {
          expect(
            statements.some((sql) =>
              sql.includes(`INSERT INTO reg.phase1_registry_${table}`),
            ),
          ).toBe(true);
        }
        expect(await readBack()).toEqual(taxi);

        await approveBusiness();
        const business = {
          vehicle: ["business_dispatch"],
          contracts: ["business_dispatch"],
          contractCount: 2,
          candidateFor: ["business_dispatch"],
        };
        expect(await readBack()).toEqual(business);

        // An insurance renewal leaves it alone, whatever its draft names.
        await (
          await openRenewal("insurance_update", ["taxi_realtime"])
        )();
        expect(await readBack()).toEqual(business);

        await (
          await openRenewal("contract_update", ["taxi_realtime"])
        )();
        expect(await readBack()).toEqual({ ...taxi, contractCount: 3 });

        // Submitting no change repeats what the last approval recorded.
        await (
          await openRenewal("contract_update")
        )();
        expect(await readBack()).toEqual({ ...taxi, contractCount: 4 });

        // Choosing both keeps both, and either service can read the contract.
        const { canonicalContractId } = await (
          await openRenewal("contract_update", [
            "taxi_realtime",
            "travel_partner",
          ])
        )();
        expect(await readBack()).toEqual({
          vehicle: ["standard_taxi", "business_dispatch"],
          contracts: ["standard_taxi,business_dispatch"],
          contractCount: 5,
          candidateFor: ["standard_taxi", "business_dispatch"],
        });
        const views = new ContractOperationalViewService(s.registry);
        for (const serviceScope of ["standard_taxi", "business_dispatch"]) {
          expect(
            await views.getOperationalViewFromPersistence(
              canonicalContractId!,
              { serviceScope },
            ),
          ).toMatchObject({
            contractId: canonicalContractId,
            modifiableWindow: { cutoffMinutes: 30 },
            waitingRule: { gracePeriodMinutes: 15 },
          });
        }
        await expect(
          views.getOperationalViewFromPersistence(canonicalContractId!, {
            serviceScope: "credit_card_airport_transfer",
          }),
        ).rejects.toMatchObject({ status: 403 });
      });

      it("does not let the services on an insurance renewal reach a later contract renewal", async () => {
        const db = createDb();
        const { s, fleetPartnerId, vehicleId, openRenewal, readBack } =
          await provisionDispatchableVehicle(db);
        const offeredBy = async (services: ReturnType<typeof buildServices>) =>
          (
            await services.submissionService.listRenewalTargets(fleetPartnerId)
          ).vehicles.find((row) => row.vehicleId === vehicleId)!
            .supportedServiceProductCodes;
        const renew = async (...args: Parameters<typeof openRenewal>) =>
          (await openRenewal(...args))();

        const taxi = {
          vehicle: ["standard_taxi"],
          contracts: ["standard_taxi"],
          candidateFor: ["standard_taxi"],
        };
        await renew("insurance_update", ["enterprise_dispatch"]);
        expect(await readBack()).toEqual({ ...taxi, contractCount: 1 });
        await renew("contract_update");
        expect(await readBack()).toEqual({ ...taxi, contractCount: 2 });
        expect(await offeredBy(s)).toEqual(["taxi_realtime"]);

        // Both categories, sent back the way the fleet form offers them.
        const mixedCodes = ["travel_partner", "taxi_reservation"];
        const mixed = {
          vehicle: ["standard_taxi", "business_dispatch"],
          contracts: ["standard_taxi,business_dispatch"],
          candidateFor: ["standard_taxi", "business_dispatch"],
        };
        await renew("contract_update", mixedCodes);
        expect(await readBack()).toEqual({ ...mixed, contractCount: 3 });
        await renew("insurance_update", ["taxi_realtime"]);
        await renew("contract_update", await offeredBy(s));
        expect(await readBack()).toEqual({ ...mixed, contractCount: 4 });
        expect(await offeredBy(s)).toEqual(mixedCodes);

        // The insurance draft names other services only once it is edited.
        const business = {
          vehicle: ["business_dispatch"],
          contracts: ["business_dispatch"],
          candidateFor: ["business_dispatch"],
        };
        await renew("contract_update", ["enterprise_dispatch"]);
        await renew("insurance_update", undefined, ({ submission }) =>
          s.submissionService.updateRenewalDraft(
            fleetPartnerId,
            submission.submissionId,
            "fleet-actor-pg",
            {
              expectedRevisionNo: submission.revisionNo,
              vehicleDraft: { supportedServiceProductCodes: ["taxi_realtime"] },
            },
          ),
        );
        await renew("contract_update");
        expect(await readBack()).toEqual({ ...business, contractCount: 6 });

        // A restarted API reads the same answer from the saved rows.
        const restarted = buildServices(db);
        await restarted.registry.onModuleInit();
        try {
          expect(
            restarted.registry
              .listVehicles()
              .find((row) => row.vehicleId === vehicleId)!
              .supportedServiceBuckets,
          ).toEqual(["business_dispatch"]);
          expect(await offeredBy(restarted)).toEqual(["enterprise_dispatch"]);
        } finally {
          await restarted.registry.onModuleDestroy();
        }
      });

      it("provisions driver fleet affiliation atomically with driver_onboarding approval in PostgreSQL and rolls back on write failure", async () => {
        const db = createDb();
        const s = buildServices(db);
        const fleetPartnerId = `fleet-pg-drv-aff-${randomUUID().slice(0, 8)}`;
        createdFleetPartnerIds.add(fleetPartnerId);

        await s.fleetPartnerRepo.persistChanges({
          fleetPartners: [
            {
              fleetPartnerId,
              legalName: `PG Driver Aff Fleet ${fleetPartnerId}`,
              displayName: `PG Driver Aff Fleet`,
              businessRegistrationNo: "24567890",
              contactName: "PG Ops",
              contactPhone: "+886-2-5550-0099",
              active: true,
              partnershipType: "fleet_management",
            },
          ],
        });
        await s.fleetPartnerService.onModuleInit();
        await s.submissionService.onModuleInit();
        await s.reviewService.onModuleInit();

        const attachDriverDocs = async (
          submissionId: string,
          docTypes: readonly SupplyDocumentRecord["documentType"][],
        ) => {
          const sub = s.submissionService.requireScopedSubmission(
            submissionId,
            fleetPartnerId,
          );
          for (const docType of docTypes) {
            s.submissionService.replaceDocument({
              documentId: randomUUID(),
              fleetPartnerId,
              submissionId,
              documentType: docType,
              fileObjectKey: `fleet-supply/${fleetPartnerId}/${submissionId}/${docType}.pdf`,
              originalFileName: `${docType}.pdf`,
              contentType: "application/pdf",
              fileSize: 1024,
              checksumSha256: "c".repeat(64),
              effectiveFrom: "2026-01-01",
              effectiveUntil: "2030-12-31",
              reviewStatus: "pending",
              reviewComment: null,
              uploadedBy: "fleet-actor-pg",
              uploadedAt: new Date().toISOString(),
            });
          }
          s.submissionService.bumpRevisionForSubmission(sub);
          await s.submissionService.persistSubmissionAndDocuments(
            sub,
            s.submissionService.listDocumentsForSubmission(submissionId),
            "pg_attach_driver_docs",
          );
        };

        const uniqueSuffix = randomUUID().slice(0, 8);
        const driverName = `PG 隸屬測試司機 ${uniqueSuffix}`;
        const licenseNo = `PDL-PG-${uniqueSuffix}`;
        const regNo = `REG-PG-${uniqueSuffix}`;
        const mobile = "0912000999";
        const driverCreated = await s.submissionService.createDriverDraft(
          fleetPartnerId,
          "fleet-actor-pg",
          {
            name: driverName,
            mobile,
            professionalDriverLicenseNo: licenseNo,
            professionalDriverLicenseExpiry: "2030-12-31",
            taxiDriverRegistrationNo: regNo,
            taxiDriverRegistrationArea: "台北市",
            taxiDriverRegistrationExpiry: "2030-12-31",
            supportedServiceProductCodes: ["taxi_realtime"],
            preferredVehicleSubmissionId: null,
          },
        );
        const driverSubId = driverCreated.submission.submissionId;
        createdSubmissionIds.add(driverSubId);

        await attachDriverDocs(driverSubId, [
          "professional_driver_license",
          "taxi_driver_registration",
        ]);
        const detailBeforeSubmit =
          await s.submissionService.getSupplySubmissionDetail(
            fleetPartnerId,
            driverSubId,
          );
        await s.submissionService.submitSupplySubmission(
          fleetPartnerId,
          driverSubId,
          "fleet-actor-pg",
          { expectedRevisionNo: detailBeforeSubmit.submission.revisionNo },
        );
        const submitted = await s.submissionService.getSupplySubmissionDetail(
          fleetPartnerId,
          driverSubId,
        );
        const inReview = await s.reviewService.startSubmissionReview(
          driverSubId,
          {
            expectedRevisionNo: submitted.submission.revisionNo,
            reasonCode: "manual_screening",
          },
          "reviewer-pg-drv-1",
        );

        const origConnect = db.connect.bind(db);

        // Test A: failing to write admin.phase1_driver_fleet_affiliations must fail approval (never skip)
        const failAffSpy = vi
          .spyOn(db, "connect")
          .mockImplementation(async () => {
            const client = await origConnect();
            const origQuery = client.query.bind(client);
            const hooked = Object.create(client) as typeof client;
            hooked.query = (async (...args: unknown[]) => {
              if (
                String(args[0]).includes(
                  "INSERT INTO admin.phase1_driver_fleet_affiliations",
                )
              ) {
                throw new Error("INJECTED_DRIVER_AFFILIATION_WRITE_FAILURE");
              }
              return (origQuery as (...a: unknown[]) => unknown)(...args);
            }) as typeof client.query;
            return hooked;
          });

        await expect(
          s.reviewService.approveSubmission(
            driverSubId,
            {
              expectedRevisionNo: inReview.revisionNo,
              reasonCode: "all_documents_valid",
            },
            "reviewer-pg-drv-1",
          ),
        ).rejects.toThrow("INJECTED_DRIVER_AFFILIATION_WRITE_FAILURE");
        failAffSpy.mockRestore();

        const checkRollbackState = async () => {
          const rows = await db.query<{
            sub_status: string;
            canonical_driver_id: string | null;
            driver_count: number;
            credential_count: number;
            affiliation_count: number;
          }>(
            `SELECT
               (SELECT status FROM fleet.supply_submissions WHERE submission_id = $1) AS sub_status,
               (SELECT canonical_driver_id FROM fleet.supply_submissions WHERE submission_id = $1) AS canonical_driver_id,
               (SELECT count(*)::int FROM reg.phase1_registry_drivers WHERE record->>'name' = $2) AS driver_count,
               (SELECT count(*)::int FROM reg.driver_public_registration_credentials WHERE source_submission_id = $1) AS credential_count,
               (SELECT count(*)::int FROM admin.phase1_driver_fleet_affiliations WHERE fleet_partner_id = $3) AS affiliation_count`,
            [driverSubId, driverName, fleetPartnerId],
          );
          expect(rows.rows[0]).toEqual({
            sub_status: "in_review",
            canonical_driver_id: null,
            driver_count: 0,
            credential_count: 0,
            affiliation_count: 0,
          });
          expect(
            s.audit
              .getAuditLogsSnapshot()
              .some(
                (entry) =>
                  entry.actionName === "create_driver_fleet_affiliation",
              ),
          ).toBe(false);
          expect(
            s.fleetPartnerService.listFleetPartnerDrivers(fleetPartnerId),
          ).toHaveLength(0);
        };
        await checkRollbackState();

        // Test B: subsequent write failure (supply_review_events) rolls back submission, driver master, AND driver affiliation
        let sawAffiliationInsert = false;
        const failEventSpy = vi
          .spyOn(db, "connect")
          .mockImplementation(async () => {
            const client = await origConnect();
            const origQuery = client.query.bind(client);
            const hooked = Object.create(client) as typeof client;
            hooked.query = (async (...args: unknown[]) => {
              const sql = String(args[0]);
              if (
                sql.includes(
                  "INSERT INTO admin.phase1_driver_fleet_affiliations",
                )
              ) {
                const res = await (
                  origQuery as (...a: unknown[]) => Promise<unknown>
                )(...args);
                sawAffiliationInsert = true;
                return res;
              }
              if (sql.includes("INSERT INTO fleet.supply_review_events")) {
                throw new Error("INJECTED_REVIEW_EVENT_WRITE_FAILURE");
              }
              return (origQuery as (...a: unknown[]) => unknown)(...args);
            }) as typeof client.query;
            return hooked;
          });

        await expect(
          s.reviewService.approveSubmission(
            driverSubId,
            {
              expectedRevisionNo: inReview.revisionNo,
              reasonCode: "all_documents_valid",
            },
            "reviewer-pg-drv-1",
          ),
        ).rejects.toThrow("INJECTED_REVIEW_EVENT_WRITE_FAILURE");
        failEventSpy.mockRestore();
        expect(sawAffiliationInsert).toBe(true);
        await checkRollbackState();

        // Test C: normal approval commits all three atomically
        const approvedDriver = await s.reviewService.approveSubmission(
          driverSubId,
          {
            expectedRevisionNo: inReview.revisionNo,
            reasonCode: "all_documents_valid",
          },
          "reviewer-pg-drv-1",
        );
        expect(approvedDriver.status).toBe("approved");
        const canonicalDriverId = approvedDriver.canonicalDriverId!;
        expect(canonicalDriverId).toBeTruthy();
        createdDriverIds.add(canonicalDriverId);

        const pgAff = await db.query<{
          fleet_partner_id: string;
          driver_id: string;
          affiliation_type: string;
          effective_from: Date | string;
          effective_until: Date | string | null;
        }>(
          `SELECT fleet_partner_id, driver_id, affiliation_type, effective_from, effective_until
           FROM admin.phase1_driver_fleet_affiliations
           WHERE fleet_partner_id = $1 AND driver_id = $2`,
          [fleetPartnerId, canonicalDriverId],
        );
        expect(pgAff.rows).toHaveLength(1);
        expect(pgAff.rows[0]).toMatchObject({
          fleet_partner_id: fleetPartnerId,
          driver_id: canonicalDriverId,
          affiliation_type: "contracted_under",
          effective_until: null,
        });
        expect(pgAff.rows[0]!.effective_from).toBeTruthy();

        const canonicalDrivers =
          await s.fleetPartnerService.listCanonicalFleetPartnerDrivers(
            fleetPartnerId,
          );
        expect(
          canonicalDrivers.filter((d) => d.driverId === canonicalDriverId),
        ).toHaveLength(1);
        const portalDrivers =
          await s.fleetPartnerService.listCanonicalPortalDrivers(
            fleetPartnerId,
          );
        expect(
          portalDrivers.filter((d) => d.driverId === canonicalDriverId),
        ).toHaveLength(1);

        const readiness = await s.readinessService.getDriverReadiness(
          fleetPartnerId,
          canonicalDriverId,
        );
        expect(readiness.state).toBe("ready");
        expect(readiness.reasonCodes).toEqual([]);

        const auditEntry = s.audit
          .getAuditLogsSnapshot()
          .find(
            (entry) => entry.actionName === "create_driver_fleet_affiliation",
          );
        expect(auditEntry?.newValuesSummary).toMatchObject({
          driverId: canonicalDriverId,
          fleetPartnerId,
          sourceSubmissionId: driverSubId,
          affiliationType: "contracted_under",
          effectiveUntil: null,
        });
        const auditJson = JSON.stringify(auditEntry);
        expect(auditJson).not.toContain(licenseNo);
        expect(auditJson).not.toContain(regNo);
        expect(auditJson).not.toContain(mobile);

        // Renewal (profile_correction) must NOT add a second driver affiliation
        await s.submissionService.syncState();
        const renewalCreated = await s.submissionService.createRenewalDraft(
          fleetPartnerId,
          "fleet-actor-pg",
          {
            submissionType: "profile_correction",
            subjectDriverId: canonicalDriverId,
            driverDraft: {
              professionalDriverLicenseExpiry: "2031-12-31",
              taxiDriverRegistrationExpiry: "2031-12-31",
            },
          },
        );
        const renewalSubId = renewalCreated.submission.submissionId;
        createdSubmissionIds.add(renewalSubId);
        await attachDriverDocs(renewalSubId, ["professional_driver_license"]);
        const renBeforeSubmit =
          await s.submissionService.getSupplySubmissionDetail(
            fleetPartnerId,
            renewalSubId,
          );
        await s.submissionService.submitSupplySubmission(
          fleetPartnerId,
          renewalSubId,
          "fleet-actor-pg",
          { expectedRevisionNo: renBeforeSubmit.submission.revisionNo },
        );
        const renSubmitted =
          await s.submissionService.getSupplySubmissionDetail(
            fleetPartnerId,
            renewalSubId,
          );
        const renInReview = await s.reviewService.startSubmissionReview(
          renewalSubId,
          {
            expectedRevisionNo: renSubmitted.submission.revisionNo,
            reasonCode: "manual_screening",
          },
          "reviewer-pg-drv-2",
        );
        await s.reviewService.approveSubmission(
          renewalSubId,
          {
            expectedRevisionNo: renInReview.revisionNo,
            reasonCode: "all_documents_valid",
          },
          "reviewer-pg-drv-2",
        );
        const pgAffAfterRenewal = await db.query<{ count: number }>(
          `SELECT count(*)::int AS count
           FROM admin.phase1_driver_fleet_affiliations
           WHERE fleet_partner_id = $1 AND driver_id = $2`,
          [fleetPartnerId, canonicalDriverId],
        );
        expect(pgAffAfterRenewal.rows[0]?.count).toBe(1);

        // Second driver_onboarding with driver_management_contract writes affiliation_type = 'managed_by'
        const managedCreated = await s.submissionService.createDriverDraft(
          fleetPartnerId,
          "fleet-actor-pg",
          {
            name: "PG 代管司機",
            mobile: "0912000888",
            professionalDriverLicenseNo: `PDL-PG-M-${randomUUID().slice(0, 8)}`,
            professionalDriverLicenseExpiry: "2030-12-31",
            taxiDriverRegistrationNo: `REG-PG-M-${randomUUID().slice(0, 8)}`,
            taxiDriverRegistrationArea: "台北市",
            taxiDriverRegistrationExpiry: "2030-12-31",
            supportedServiceProductCodes: ["taxi_realtime"],
            preferredVehicleSubmissionId: null,
          },
        );
        const managedSubId = managedCreated.submission.submissionId;
        createdSubmissionIds.add(managedSubId);
        await attachDriverDocs(managedSubId, [
          "professional_driver_license",
          "taxi_driver_registration",
          "driver_management_contract",
        ]);
        const managedBeforeSubmit =
          await s.submissionService.getSupplySubmissionDetail(
            fleetPartnerId,
            managedSubId,
          );
        await s.submissionService.submitSupplySubmission(
          fleetPartnerId,
          managedSubId,
          "fleet-actor-pg",
          { expectedRevisionNo: managedBeforeSubmit.submission.revisionNo },
        );
        const managedSubmitted =
          await s.submissionService.getSupplySubmissionDetail(
            fleetPartnerId,
            managedSubId,
          );
        const managedInReview = await s.reviewService.startSubmissionReview(
          managedSubId,
          {
            expectedRevisionNo: managedSubmitted.submission.revisionNo,
            reasonCode: "manual_screening",
          },
          "reviewer-pg-drv-3",
        );
        const managedApproved = await s.reviewService.approveSubmission(
          managedSubId,
          {
            expectedRevisionNo: managedInReview.revisionNo,
            reasonCode: "all_documents_valid",
          },
          "reviewer-pg-drv-3",
        );
        createdDriverIds.add(managedApproved.canonicalDriverId!);
        const managedPgAff = await db.query<{
          affiliation_type: string;
          effective_until: string | null;
        }>(
          `SELECT affiliation_type, effective_until
           FROM admin.phase1_driver_fleet_affiliations
           WHERE fleet_partner_id = $1 AND driver_id = $2`,
          [fleetPartnerId, managedApproved.canonicalDriverId],
        );
        expect(managedPgAff.rows).toEqual([
          { affiliation_type: "managed_by", effective_until: null },
        ]);
      });
    },
  );
});
