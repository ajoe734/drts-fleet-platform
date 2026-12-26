// The service category written on approval and the one shown for comparison on
// the review page must come from the same rule. Approval runs through the real
// Submission, Review and Registry services with their in-memory repositories;
// PostgreSQL, object storage and the browser are outside this file.
import { describe, expect, it } from "vitest";
import {
  PHASE1_SERVICE_BUCKETS,
  SERVICE_PRODUCT_TYPES,
  mapServiceProductCodesToBuckets,
  type Phase1ServiceBucket,
} from "@drts/contracts";
import { buildSideBySideDiff } from "../../../apps/platform-admin-web/app/supply-review/supply-review-shared";
import {
  createRenewalTestContext,
  onboardAndApproveFleetSupply,
} from "./renewal-workflow.test";

// The category each code is approved into when it is the only one chosen.
const APPROVED_BUCKET: Record<string, Phase1ServiceBucket> = {
  // Formal codes (SERVICE_PRODUCT_TYPES)
  taxi_realtime: "standard_taxi",
  taxi_reservation: "standard_taxi",
  enterprise_dispatch: "business_dispatch",
  credit_card_airport_transfer: "business_dispatch",
  insurance_replacement_vehicle: "business_dispatch",
  travel_agency_transfer: "business_dispatch",
  third_party_forwarded_order: "standard_taxi",
  // Codes offered by the fleet portal
  business_dispatch: "business_dispatch",
  airport_transfer: "business_dispatch",
  insurance_replacement: "business_dispatch",
  travel_partner: "business_dispatch",
  // Short codes in existing review seeds
  realtime: "standard_taxi",
  business: "business_dispatch",
  airport: "business_dispatch",
  standard_taxi: "standard_taxi",
};
const BOTH: Phase1ServiceBucket[] = ["standard_taxi", "business_dispatch"];
const CODE_SETS: Array<[codes: string[], buckets: Phase1ServiceBucket[]]> = [
  ...Object.entries(APPROVED_BUCKET).map(
    ([code, bucket]): [string[], Phase1ServiceBucket[]] => [[code], [bucket]],
  ),
  [["taxi_realtime", "enterprise_dispatch"], BOTH],
  [["enterprise_dispatch", "taxi_realtime"], BOTH],
  [["taxi_realtime", "taxi_reservation"], ["standard_taxi"]],
  [["PREMIUM_TAXI"], ["business_dispatch"]],
];

type Context = ReturnType<typeof createRenewalTestContext>;
type Seeded = Awaited<ReturnType<typeof onboardAndApproveFleetSupply>>;

const driverOf = (ctx: Context, seeded: Seeded) =>
  ctx.registry
    .listDrivers()
    .find((row) => row.driverId === seeded.canonicalDriverId)!;
const vehicleOf = (ctx: Context, seeded: Seeded) =>
  ctx.registry
    .listVehicles()
    .find((row) => row.vehicleId === seeded.canonicalVehicleId)!;

/** Creates, documents and submits a renewal, then opens it for review. */
async function openRenewal(
  ctx: Context,
  seeded: Seeded,
  submissionType: "profile_correction" | "contract_update",
  codes?: string[],
) {
  const isDriver = submissionType === "profile_correction";
  const draft = codes ? { supportedServiceProductCodes: codes } : undefined;
  const created = await ctx.submissionService.createRenewalDraft(
    seeded.fleetPartnerId,
    "fleet-manager-1",
    isDriver
      ? {
          submissionType,
          subjectDriverId: seeded.canonicalDriverId,
          ...(draft ? { driverDraft: draft } : {}),
        }
      : {
          submissionType,
          subjectVehicleId: seeded.canonicalVehicleId,
          ...(draft ? { vehicleDraft: draft } : {}),
        },
  );
  const submissionId = created.submission.submissionId;
  for (const documentType of isDriver
    ? (["professional_driver_license", "taxi_driver_registration"] as const)
    : (["fleet_participation_contract"] as const)) {
    await seeded.addVerifiedDoc(
      submissionId,
      documentType,
      "2025-01-01",
      "2028-12-31",
    );
  }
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
  await ctx.reviewService.startSubmissionReview(
    submissionId,
    {
      expectedRevisionNo: submitted.submission.revisionNo,
      reasonCode: "manual_screening",
    },
    "platform-reviewer-1",
  );
  return ctx.reviewService.getSubmission(submissionId);
}

function compare(
  payload: Awaited<ReturnType<Context["reviewService"]["getSubmission"]>>,
) {
  return buildSideBySideDiff(
    payload.submissionId,
    payload.submissionType,
    payload.vehicleDraft,
    payload.driverDraft,
    payload.canonicalVehicle,
    payload.canonicalDriver,
    payload.documents,
  );
}
const changedLabels = (rows: ReturnType<typeof compare>) =>
  rows.filter((row) => row.changed).map((row) => row.label);

describe("service category rule", () => {
  it("has an expectation for every formal code", () => {
    expect(Object.keys(APPROVED_BUCKET)).toEqual(
      expect.arrayContaining([...SERVICE_PRODUCT_TYPES]),
    );
  });

  it.each(CODE_SETS)("maps %j to %j", (codes, buckets) => {
    expect(mapServiceProductCodesToBuckets(codes)).toEqual(buckets);
    expect(PHASE1_SERVICE_BUCKETS).toEqual(expect.arrayContaining(buckets));
  });

  it("maps an empty list to the standard category", () => {
    expect(mapServiceProductCodesToBuckets([])).toEqual(["standard_taxi"]);
  });

  it("writes the mapped categories to every official record on approval, for every code", async () => {
    const written: unknown[] = [];
    for (const [codes] of CODE_SETS) {
      const ctx = createRenewalTestContext();
      const seeded = await onboardAndApproveFleetSupply(ctx);
      const command = {
        approvedAt: "2026-12-01T00:00:00.000Z",
        reviewerId: "platform-reviewer-1",
      };
      const [driverDetail, vehicleDetail] = await Promise.all(
        [seeded.driverSubId, seeded.vehicleSubId].map((id) =>
          ctx.submissionService.getSupplySubmissionDetail(
            seeded.fleetPartnerId,
            id,
          ),
        ),
      );
      const fresh = {
        status: "in_review" as const,
        canonicalDriverId: null,
        canonicalVehicleId: null,
        canonicalContractId: null,
        canonicalPolicyId: null,
      };
      // First approval: driver, vehicle and the vehicle's contract scope.
      const driver = await ctx.registry.provisionFromSubmission(null, {
        ...command,
        submission: { ...driverDetail!.submission, ...fresh },
        driverDraft: {
          ...driverDetail!.driverDraft!,
          supportedServiceProductCodes: codes,
        },
        vehicleDraft: null,
        documents: driverDetail!.documents,
      });
      const vehicle = await ctx.registry.provisionFromSubmission(null, {
        ...command,
        submission: { ...vehicleDetail!.submission, ...fresh },
        driverDraft: null,
        vehicleDraft: {
          ...vehicleDetail!.vehicleDraft!,
          currentDriverSubmissionId: null,
          supportedServiceProductCodes: codes,
        },
        documents: vehicleDetail!.documents,
      });
      // Renewal approvals of the already official driver and vehicle contract.
      for (const type of ["profile_correction", "contract_update"] as const) {
        const review = await openRenewal(ctx, seeded, type, codes);
        await ctx.reviewService.approveSubmission(
          review.submissionId,
          {
            expectedRevisionNo: review.revisionNo,
            reasonCode: "all_documents_valid",
          },
          "platform-reviewer-1",
        );
      }
      const renewedContract = ctx.registry
        .listContracts()
        .find(
          (row) =>
            row.vehicleId === seeded.canonicalVehicleId &&
            !row.supersededByContractId,
        )!;
      written.push([
        codes,
        ctx.registry
          .listDrivers()
          .find((row) => row.driverId === driver.canonicalDriverId)!
          .supportedServiceBuckets,
        ctx.registry
          .listVehicles()
          .find((row) => row.vehicleId === vehicle.canonicalVehicleId)!
          .supportedServiceBuckets,
        ctx.registry
          .listContracts()
          .find((row) => row.contractId === vehicle.canonicalContractId)!
          .serviceScope,
        driverOf(ctx, seeded).supportedServiceBuckets,
        vehicleOf(ctx, seeded).supportedServiceBuckets,
        renewedContract.serviceScope,
      ]);
    }
    expect(written).toEqual(
      CODE_SETS.map(([codes, buckets]) => [
        codes,
        buckets,
        buckets,
        buckets.join(","),
        buckets,
        buckets,
        buckets.join(","),
      ]),
    );
  }, 60_000);
});

describe("review comparison of a real renewal", () => {
  it.each([false, true])(
    "marks nothing when the renewal repeats the approved record (enterprise_dispatch: %s)",
    async (businessDispatch) => {
      const ctx = createRenewalTestContext();
      const seeded = await onboardAndApproveFleetSupply(ctx, {
        businessDispatch,
      });
      const bucket = businessDispatch ? "business_dispatch" : "standard_taxi";
      expect(driverOf(ctx, seeded).supportedServiceBuckets).toEqual([bucket]);
      expect(vehicleOf(ctx, seeded).supportedServiceBuckets).toEqual([bucket]);

      const driverReview = await openRenewal(ctx, seeded, "profile_correction");
      const vehicleReview = await openRenewal(ctx, seeded, "contract_update");
      expect(driverReview.driverDraft!.supportedServiceProductCodes).toEqual([
        businessDispatch ? "enterprise_dispatch" : "taxi_realtime",
      ]);
      expect(changedLabels(compare(driverReview))).toEqual([]);
      expect(changedLabels(compare(vehicleReview))).toEqual([]);

      // The comparison must not have widened what the API exposes.
      expect(Object.keys(driverReview.canonicalDriver!).sort()).toEqual([
        "driverId",
        "licenseExpiry",
        "licensesValid",
        "lifecycleStatus",
        "name",
        "professionalDriverLicenseExpiry",
        "supportedServiceBuckets",
        "taxiDriverRegistrationExpiry",
        "workState",
      ]);
      expect(Object.keys(vehicleReview.canonicalVehicle!).sort()).toEqual([
        "dispatchableFlag",
        "insuranceStatus",
        "licenseType",
        "operatingArea",
        "plateNo",
        "supplyLifecycle",
        "supportedServiceBuckets",
        "vehicleId",
      ]);
    },
  );

  it("still marks a renewal whose services approve into another category", async () => {
    const ctx = createRenewalTestContext();
    const seeded = await onboardAndApproveFleetSupply(ctx, {
      businessDispatch: true,
    });
    const review = await openRenewal(ctx, seeded, "profile_correction", [
      "taxi_realtime",
    ]);
    expect(changedLabels(compare(review))).toEqual(["支援產品 · products"]);
    await ctx.reviewService.approveSubmission(
      review.submissionId,
      {
        expectedRevisionNo: review.revisionNo,
        reasonCode: "all_documents_valid",
      },
      "platform-reviewer-1",
    );
    // The marked row is what approval really changed.
    expect(driverOf(ctx, seeded).supportedServiceBuckets).toEqual([
      "standard_taxi",
    ]);
  });
});
