// Joined regression: production consumer, Registry, Submission, Review, Readiness
// and their in-memory repositories. Date, document blobs/scanner, Fleet authority,
// capability/training, UI transport and dispatch job are isolated test boundaries.
// No browser, network, PG, GCS, auth issuance or shared acceptance is exercised.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupplyDocumentRecord } from "@drts/contracts";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import {
  records,
  type ObjectData,
} from "../../e2e/owned-referral-business-journey/protocol";
import type { R14UiPostReceipt } from "../../e2e/owned-referral-business-journey/r14-approved-renewal";

import {
  createRenewalTestContext,
  onboardAndApproveFleetSupply,
} from "./renewal-workflow.test";
import { createStageBPorts } from "../owned-referral-business-journey/r14-approved-renewal.test";
import { runR14StageBRenewalLifecycle } from "../../e2e/owned-referral-business-journey/r14-approved-renewal";

const A = "2028-12-31",
  B = "2029-01-01",
  until = "2029-12-31";
const wire = (value: unknown): ObjectData =>
  JSON.parse(JSON.stringify(value)) as ObjectData;

async function createJoinedContext() {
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
  const docs = new Map<string, SupplyDocumentRecord>();
  p.restoreDriverAvailable = async (id) => {
    reg.updateDriverWorkState(id, { workState: "available" });
  };
  p.readFleetSubmission = async (id) => wire(await detail(id));
  p.readRenewalTargets = async () =>
    wire(
      await svc.listRenewalTargets(
        fleet,
        await ready.listFleetPartnerReadiness(fleet),
      ),
    );
  p.readRegistryVehicle = async (id) =>
    wire(reg.listVehicles().find((v) => v.vehicleId === id)!);
  p.readRegistryDriver = async (id) =>
    wire(reg.listDrivers().find((d) => d.driverId === id)!);
  p.readDriverReadiness = async (id) =>
    wire(await ready.getDriverReadiness(fleet, id));
  p.readVehicleReadiness = async (id) =>
    wire(await ready.getVehicleReadiness(fleet, id));
  p.readRegistryContracts = async (id) =>
    reg
      .listContracts()
      .filter((c) => c.vehicleId === id)
      .map(wire);
  p.readRegistryPolicies = async (id) =>
    reg
      .listPolicies()
      .filter((c) => c.vehicleId === id)
      .map(wire);
  p.readPreRenewalCandidates = async () => getCandidates().map(wire);
  p.probeExpiredDriverAuth = async (id) => {
    try {
      reg.assertDriverAuthEligible(id);
    } catch (e) {
      if (!(e instanceof ApiRequestError)) throw e;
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
  const receipt = (body: unknown, data: unknown): R14UiPostReceipt => ({
    data: wire(data),
    body: wire(body),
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
    const doc = docs.get(docId)!;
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
    ctx.audit
      .listAuditLogs()
      .filter((a) => a.resourceId === id)
      .map(wire);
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
  p.readPostRenewalCandidates = async () => getCandidates().map(wire);
  return { ctx, p, s, fleet, driver, vehicle };
}

describe("R14 joined affiliation expiry and three renewals", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("joined offline released consumer and business services", async () => {
    const { ctx, p, s, fleet, driver, vehicle } = await createJoinedContext();
    const before = await ctx.submissionRepository.loadState();
    const original = before.vehicleAffiliations.find(
      (a) => a.vehicleId === vehicle,
    )!;
    expect(original).toMatchObject({
      fleetPartnerId: fleet,
      status: "active",
      sourceSubmissionId: s.vehicleSubId,
      effectiveUntil: A + "T23:59:59.000Z",
    });
    expect(
      await ctx.readinessService.getVehicleReadiness(fleet, vehicle),
    ).toMatchObject({
      state: "not_ready",
      reasonCodes: [
        "VEHICLE_DOCUMENT_MISSING",
        "CONTRACT_INACTIVE",
        "INSURANCE_EXPIRED",
        "VEHICLE_AFFILIATION_MISSING",
      ],
    });
    const refusal = vi.fn(p.probeExpiredDriverAuth);
    p.probeExpiredDriverAuth = refusal;
    const outcome = await runR14StageBRenewalLifecycle(p);
    expect(refusal).toHaveBeenCalledExactlyOnceWith(driver);
    expect(outcome.driverId).toBe(driver);
    expect(outcome.vehicleId).toBe(vehicle);
    expect(outcome.preRenewalSetup.expiredAffiliationId).toBe(
      original.affiliationId,
    );
    expect(outcome.preRenewalSetup.affiliationSourceSubmissionId).toBe(
      s.vehicleSubId,
    );
    expect(
      outcome.postRenewalVerification.presentInNormalDispatchCandidates,
    ).toBe(true);
    const after = await ctx.submissionRepository.loadState();
    const affiliations = after.vehicleAffiliations.filter(
      (a) => a.vehicleId === vehicle,
    );
    expect(affiliations).toHaveLength(2);
    expect(
      affiliations.find((a) => a.affiliationId === original.affiliationId),
    ).toEqual(original);
    expect(
      affiliations.find(
        (a) =>
          a.affiliationId ===
          outcome.postRenewalVerification.renewedAffiliationId,
      ),
    ).toMatchObject({
      vehicleId: vehicle,
      fleetPartnerId: fleet,
      status: "active",
      sourceSubmissionId: outcome.renewals.contractUpdate.submissionId,
      effectiveFrom: A + "T00:00:00.000Z",
      effectiveUntil: until + "T23:59:59.000Z",
    });
    for (const [renewal, type, subject] of [
      [outcome.renewals.profileCorrection, "profile_correction", driver],
      [outcome.renewals.contractUpdate, "contract_update", vehicle],
      [outcome.renewals.insuranceUpdate, "insurance_update", vehicle],
    ] as const) {
      const sub = after.submissions.find(
        (s) => s.submissionId === renewal.submissionId,
      )!;
      expect(sub).toMatchObject({
        submissionType: type,
        status: "approved",
        fleetPartnerId: fleet,
        submittedBy: p.fleetRole.actorId,
        reviewedBy: p.adminRole.principalId,
      });
      expect(sub.subjectDriverId ?? sub.subjectVehicleId).toBe(subject);
      expect(
        after.documents.filter((d) => d.submissionId === sub.submissionId),
      ).toHaveLength(renewal.documents.length);
      expect(renewal.documents.every((d) => d.effectiveUntil === until)).toBe(
        true,
      );
    }
    expect(
      ctx.registry
        .listContracts()
        .find((c) => c.contractId === s.initialContractId),
    ).toMatchObject({
      sourceSubmissionId: s.vehicleSubId,
      supersededByContractId: outcome.renewedContractId,
    });
    expect(
      ctx.registry.listPolicies().find((c) => c.policyId === s.initialPolicyId),
    ).toMatchObject({
      sourceSubmissionId: s.vehicleSubId,
      supersededByPolicyId: outcome.renewedPolicyId,
    });
    expect(
      await ctx.readinessService.getVehicleReadiness(fleet, vehicle),
    ).toMatchObject({ state: "ready", reasonCodes: [] });
  });

  it.each([
    "missing",
    "foreign-fleet",
    "wrong-vehicle",
    "revoked",
    "unrelated-source",
    "ambiguous",
    "wrong-end",
    "wrong-start",
    "wrong-type",
    "missing-basis",
    "rejected-basis",
    "foreign-basis",
    "wrong-digest",
    "wrong-size",
    "management-basis",
  ])(
    "rejects %s current persisted provenance before any renewal",
    async (failure) => {
      const { ctx, p, s, vehicle } = await createJoinedContext();
      const state = await ctx.submissionRepository.loadState();
      const row = state.vehicleAffiliations.find(
        (a) => a.vehicleId === vehicle,
      )!;
      if (failure === "missing")
        state.vehicleAffiliations = state.vehicleAffiliations.filter(
          (a) => a.affiliationId !== row.affiliationId,
        );
      if (failure === "foreign-fleet") row.fleetPartnerId = "fleet-foreign";
      if (failure === "wrong-vehicle") row.vehicleId = "vehicle-foreign";
      if (failure === "revoked") row.status = "inactive";
      if (failure === "unrelated-source")
        row.sourceSubmissionId = s.driverSubId;
      if (failure === "ambiguous")
        state.vehicleAffiliations.push({
          ...row,
          affiliationId: "aff-duplicate",
        });
      if (failure === "wrong-end")
        row.effectiveUntil = "2028-12-30T23:59:59.000Z";
      if (failure === "wrong-start")
        row.effectiveFrom = "2028-12-31T00:00:00.000Z";
      if (failure === "wrong-type") row.affiliationType = "owned_by";
      const basis = state.documents.find(
        (d) =>
          d.submissionId === s.vehicleSubId &&
          d.documentType === "fleet_participation_contract",
      )!;
      if (failure === "missing-basis")
        state.documents = state.documents.filter(
          (d) => d.documentId !== basis.documentId,
        );
      if (failure === "rejected-basis") basis.reviewStatus = "rejected";
      if (failure === "foreign-basis") basis.fleetPartnerId = "fleet-foreign";
      if (failure === "wrong-digest") basis.checksumSha256 = "f".repeat(64);
      if (failure === "wrong-size") basis.fileSize += 1;
      if (failure === "management-basis")
        state.documents.push({
          ...basis,
          documentId: "doc-management",
          documentType: "vehicle_management_contract",
        });
      // Persistence boundary fixture: return this current snapshot on both full
      // and scoped reads. Consumer/Readiness/Submission logic remains real.
      vi.spyOn(ctx.submissionRepository, "loadState").mockResolvedValue(state);
      vi.spyOn(
        ctx.submissionRepository,
        "loadSubmissionState",
      ).mockImplementation(async (id) => ({
        submissions: state.submissions.filter((s) => s.submissionId === id),
        driverDrafts: state.driverDrafts.filter((d) => d.submissionId === id),
        vehicleDrafts: state.vehicleDrafts.filter((d) => d.submissionId === id),
        documents: state.documents.filter((d) => d.submissionId === id),
        reviewEvents: state.reviewEvents.filter((e) => e.submissionId === id),
      }));
      const create = vi.spyOn(ctx.submissionService, "createRenewalDraft");
      const submissionIdsBefore = state.submissions.map((s) => s.submissionId);
      await expect(runR14StageBRenewalLifecycle(p)).rejects.toThrow(
        /vehicle-affiliation-expiry-provenance-invalid/,
      );
      expect(create).not.toHaveBeenCalled();
      expect(
        (await ctx.submissionRepository.loadState()).submissions.map(
          (s) => s.submissionId,
        ),
      ).toEqual(submissionIdsBefore);
    },
  );

  it.each(["manual-hold", "suspended-driver", "wrong-driver", "wrong-date"])(
    "rejects %s with authentic expired affiliation",
    async (failure) => {
      const { ctx, p, vehicle } = await createJoinedContext();
      if (failure === "manual-hold")
        ctx.registry.updateVehicleCompliance(vehicle, {
          dispatchableFlag: false,
        });
      if (failure === "suspended-driver") {
        const restore = p.restoreDriverAvailable;
        p.restoreDriverAvailable = async (id) => {
          await restore(id);
          ctx.registry.updateDriverWorkState(id, { workState: "suspended" });
        };
      }
      if (failure === "wrong-driver") {
        const read = p.readRegistryDriver;
        p.readRegistryDriver = async (id) => ({
          ...(await read(id)),
          driverId: "driver-foreign",
        });
      }
      if (failure === "wrong-date")
        p.expected = { ...p.expected, currentUtcDate: A };
      const create = vi.spyOn(ctx.submissionService, "createRenewalDraft");
      await expect(runR14StageBRenewalLifecycle(p)).rejects.toThrow(
        failure === "wrong-date"
          ? /utc-rollover-not-reached/
          : /pre-renewal-registry-state-invalid/,
      );
      expect(create).not.toHaveBeenCalled();
    },
  );

  it("scopes current affiliation DTOs and reloads revocation without trusting old creation audit", async () => {
    const { ctx, p, fleet, vehicle } = await createJoinedContext();
    const read = async () =>
      records((await p.readRenewalTargets()).vehicles).find(
        (v) => v.vehicleId === vehicle,
      )!;
    const initial = records((await read()).affiliations);
    expect(initial).toHaveLength(1);
    const row = (
      await ctx.submissionRepository.loadState()
    ).vehicleAffiliations.find((a) => a.vehicleId === vehicle)!;
    await ctx.submissionRepository.persistChanges({
      vehicleAffiliations: [
        {
          ...row,
          affiliationId: "foreign-fleet",
          fleetPartnerId: "fleet-other",
        },
        {
          ...row,
          affiliationId: "foreign-vehicle",
          vehicleId: "vehicle-other",
        },
      ],
    });
    expect(records((await read()).affiliations)).toEqual(initial);
    expect(
      (await ctx.submissionService.listRenewalTargets("fleet-unrelated"))
        .vehicles,
    ).toEqual([]);
    await ctx.submissionRepository.persistChanges({
      vehicleAffiliations: [{ ...row, status: "inactive" }],
    });
    expect(records((await read()).affiliations)[0]).toMatchObject({
      status: "inactive",
      fleetPartnerId: fleet,
    });
    await expect(runR14StageBRenewalLifecycle(p)).rejects.toThrow(
      /vehicle-affiliation-expiry-provenance-invalid/,
    );
  });
});
