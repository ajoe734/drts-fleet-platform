// Offline reviewer diagnostic, executed from tests/unit/approved-supply-renewal-20261025 in the exact-release review worktree.
// Real in-process services and typed R14 consumer. No browser, network, DB, GCS, auth issuance or shared acceptance.
import { expect, it, vi } from "vitest";
import {
  createRenewalTestContext,
  onboardAndApproveFleetSupply,
} from "./renewal-workflow.test";
import { createStageBPorts } from "../owned-referral-business-journey/r14-approved-renewal.test";
import { runR14StageBRenewalLifecycle } from "../../e2e/owned-referral-business-journey/r14-approved-renewal";
it("joined offline released consumer and business services", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const A = "2028-12-31",
      B = "2029-01-01",
      until = "2029-12-31";
    vi.setSystemTime(new Date(`${A}T16:00:00Z`));
    const ctx = createRenewalTestContext(),
      p = createStageBPorts(),
      fleet = p.fleetRole.fleetPartnerId,
      reg = ctx.registry,
      svc = ctx.submissionService,
      review = ctx.reviewService,
      ready = ctx.readinessService;
    const s = await onboardAndApproveFleetSupply(ctx, {
        fleetPartnerId: fleet,
        plateNo: "SIM-8812ABCD",
        businessDispatch: true,
        vehicleRegistrationUntil: A,
      }),
      driver = s.canonicalDriverId,
      vehicle = s.canonicalVehicleId;
    const detail = (id: string) => svc.getSupplySubmissionDetail(fleet, id);
    const [ds, vs] = await Promise.all([
      detail(s.driverSubId),
      detail(s.vehicleSubId),
    ]);
    const initialDocs = [...ds.documents, ...vs.documents];
    const approval = (sub: typeof ds.submission) => ({
      submissionId: sub.submissionId,
      status: sub.status,
      submittedBy: sub.submittedBy,
      reviewedBy: sub.reviewedBy,
      approvedAt: sub.reviewedAt,
      revisionNo: sub.revisionNo,
    });
    const getCandidates = () =>
      reg.getEligibleCandidates(
        "business_dispatch",
        { lat: 25.04, lng: 121.56 },
        { requestingOperatorId: fleet },
      );
    reg.updateVehicleCompliance(vehicle, { dispatchableFlag: true });
    reg.updateDriverWorkState(driver, { workState: "available" });
    expect(
      getCandidates().some(
        (v) => v.vehicleId === vehicle && v.driverId === driver,
      ),
    ).toBe(true);
    Object.assign(p.target, {
      approvedUtcDate: A,
      driverId: driver,
      vehicleId: vehicle,
      plateNo: s.plateNo,
      driverSubmissionId: s.driverSubId,
      vehicleSubmissionId: s.vehicleSubId,
      canonicalContractId: s.initialContractId,
      canonicalPolicyId: s.initialPolicyId,
      professionalDriverLicenseExpiry: A,
      taxiDriverRegistrationExpiry: A,
      contractEndAt: A + "T23:59:59.000Z",
      policyEndAt: A + "T23:59:59.000Z",
      exclusivityEffectiveEnd: until + "T23:59:59.000Z",
      documents: initialDocs.map((d) => ({
        documentId: d.documentId,
        submissionId: d.submissionId,
        documentType: d.documentType,
        effectiveFrom: d.effectiveFrom,
        effectiveUntil: d.effectiveUntil,
        sha256: d.checksumSha256,
        readbackSha256: d.checksumSha256,
        scanState: "clean",
        bytes: d.fileSize,
        reviewStatus: d.reviewStatus,
      })),
      approvals: {
        driver: approval(ds.submission),
        vehicle: {
          ...approval(vs.submission),
          sourceContractSubmissionId: s.vehicleSubId,
          sourcePolicySubmissionId: s.vehicleSubId,
        },
      },
    });
    p.expected = { ...p.expected, currentUtcDate: B };
    p.renewedEffectiveFrom = A;
    p.renewedEffectiveUntil = until;
    vi.setSystemTime(new Date(B + "T12:00:00Z"));
    const docs = new Map<string, any>();
    p.restoreDriverAvailable = async (id) => {
      reg.updateDriverWorkState(id, { workState: "available" });
    };
    p.readFleetSubmission = detail;
    p.readRenewalTargets = async () =>
      svc.listRenewalTargets(
        fleet,
        await ready.listFleetPartnerReadiness(fleet),
      );
    p.readRegistryVehicle = async (id) =>
      reg.listVehicles().find((v) => v.vehicleId === id)!;
    p.readRegistryDriver = async (id) =>
      reg.listDrivers().find((d) => d.driverId === id)!;
    p.readDriverReadiness = (id) => ready.getDriverReadiness(fleet, id);
    p.readVehicleReadiness = async (id) => {
      const r = await ready.getVehicleReadiness(fleet, id);
      console.log(
        "Unit vehicle readiness:",
        r.state,
        JSON.stringify(r.reasonCodes),
        "affiliation windows:",
        JSON.stringify(
          (await ctx.submissionRepository.loadState()).vehicleAffiliations
            .filter((x) => x.vehicleId === id)
            .map((x) => [x.effectiveFrom, x.effectiveUntil]),
        ),
      );
      return r;
    };
    p.readRegistryContracts = async (id) =>
      reg.listContracts().filter((c) => c.vehicleId === id);
    p.readRegistryPolicies = async (id) =>
      reg.listPolicies().filter((c) => c.vehicleId === id);
    p.readPreRenewalCandidates = async () => getCandidates();
    p.probeExpiredDriverAuth = async (id) => {
      try {
        reg.assertDriverAuthEligible(id);
      } catch (e) {
        return {
          status: e.getStatus(),
          data: e.getResponse(),
          headers: new Headers({
            "x-drts-candidate-sha": p.expected.runtimeSha,
          }),
        };
      }
      throw new Error("expired Registry driver not refused");
    };
    const receipt = (body: any, data: any) => ({
      data,
      body,
      status: 200,
      path: "/unit-port",
      requestId: "unit-request",
      idempotencyKey: null,
      runtimeSha: p.expected.runtimeSha,
      meta: {},
    });
    p.openFleetRenewalNew = async () => {};
    p.openAdminSupplyReview = async () => {};
    p.createFleetRenewalDraft = async (type, id) => {
      const body =
        type === "profile_correction"
          ? {
              submissionType: type,
              subjectDriverId: id,
              driverDraft: {
                professionalDriverLicenseExpiry: until,
                taxiDriverRegistrationExpiry: until,
              },
            }
          : { submissionType: type, subjectVehicleId: id };
      return receipt(
        body,
        await svc.createRenewalDraft(fleet, p.fleetRole.actorId, body),
      );
    };
    p.uploadFleetRenewalDocument = async (spec) => {
      const doc = await s.addVerifiedDoc(
        spec.submissionId,
        spec.documentType,
        spec.effectiveFrom,
        spec.effectiveUntil,
      );
      docs.set(doc.documentId, doc);
      return receipt(spec, doc);
    };
    p.readbackFleetDocument = async (id, docId) => {
      const doc = docs.get(docId);
      expect(doc.submissionId).toBe(id);
      return {
        scanState: "clean",
        sha256: doc.checksumSha256,
        readbackSha256: doc.checksumSha256,
        bytes: doc.fileSize,
      };
    };
    p.submitFleetRenewal = async (id, n) =>
      receipt(
        { expectedRevisionNo: n },
        await svc.submitSupplySubmission(fleet, id, p.fleetRole.actorId, {
          expectedRevisionNo: n,
        }),
      );
    p.startAdminSupplyReview = async (id, n) =>
      receipt(
        { expectedRevisionNo: n },
        await review.startSubmissionReview(
          id,
          { expectedRevisionNo: n, reasonCode: "manual_screening" },
          p.adminRole.principalId,
        ),
      );
    p.approveAdminSupplyReview = async (id, n) =>
      receipt(
        { expectedRevisionNo: n },
        await review.approveSubmission(
          id,
          { expectedRevisionNo: n, reasonCode: "all_documents_valid" },
          p.adminRole.principalId,
        ),
      );
    p.readAudit = async (id) =>
      ctx.audit.listAuditLogs().filter((a) => a.resourceId === id);
    p.rebindDriverSession = async (id) => {
      reg.assertDriverAuthEligible(id);
    };
    p.sendInitialDriverHeartbeat = async () => {
      await reg.recordDriverLocation({
        driverId: driver,
        lat: 25.033,
        lng: 121.5654,
        accuracyM: 5,
        recordedAt: new Date().toISOString(),
      });
    };
    p.readPostRenewalCandidates = async () => getCandidates();
    const outcome = await runR14StageBRenewalLifecycle(p);
    expect(outcome.driverId).toBe(driver);
    expect(outcome.vehicleId).toBe(vehicle);
    expect(Object.keys(outcome.renewals)).toHaveLength(3);
    expect(
      outcome.postRenewalVerification.presentInNormalDispatchCandidates,
    ).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
