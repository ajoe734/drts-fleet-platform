import { readFileSync } from "fs";
import { resolve } from "path";
import { describe, expect, it } from "vitest";
import type {
  DriverSupplyDraft,
  SupplyDocumentRecord,
  VehicleSupplyDraft,
} from "@drts/contracts";
import {
  PSR_SUB_STATUS,
  REASON_CODES,
  buildDocumentRows,
  buildSideBySideDiff,
  classifySupplyReviewError,
  filterDiffRows,
  getDiffRowState,
  mapSubmissionToTypeZh,
} from "../../app/supply-review/supply-review-shared";
import { t, translations } from "../../lib/translations";

describe("S1F-ADM-001 Platform Admin Supply Review UI & Behavior", () => {
  it("includes canonical screen IDs for queue and detail surfaces", () => {
    const queuePageSource = readFileSync(
      resolve(__dirname, "../../app/supply-review/page.tsx"),
      "utf-8",
    );
    const detailPageSource = readFileSync(
      resolve(__dirname, "../../app/supply-review/[submissionId]/page.tsx"),
      "utf-8",
    );
    const sharedSource = readFileSync(
      resolve(__dirname, "../../app/supply-review/supply-review-shared.ts"),
      "utf-8",
    );

    expect(queuePageSource).toContain('data-screen-id="PSR-QUEUE-01"');
    expect(detailPageSource).toContain('data-screen-id="PSR-DETAIL-01"');
    expect(sharedSource).toContain("PSR_SUB_STATUS");
  });

  it("implements all six supply submission states from SA §4.7", () => {
    const statuses = [
      "submitted",
      "in_review",
      "needs_revision",
      "approved",
      "rejected",
      "withdrawn",
    ] as const;

    statuses.forEach((st) => {
      expect(PSR_SUB_STATUS[st]).toBeDefined();
      expect(PSR_SUB_STATUS[st].key).toBeTruthy();
      expect(PSR_SUB_STATUS[st].tone).toBeTruthy();
    });
  });

  it("correctly classifies revision conflicts and self-approval denial errors", () => {
    const conflictErr = classifySupplyReviewError({
      response: {
        error: {
          code: "SUBMISSION_REVISION_CONFLICT",
          message: "Conflict revision",
        },
      },
    });
    expect(conflictErr.isConflict).toBe(true);
    expect(conflictErr.isSelfApprovalDenied).toBe(false);

    const selfApproveErr = classifySupplyReviewError({
      message: "REVIEWER_SELF_APPROVAL_DENIED: reviewer cannot approve own",
    });
    expect(selfApproveErr.isSelfApprovalDenied).toBe(true);
  });

  it("maps submission types to Chinese labels correctly", () => {
    expect(mapSubmissionToTypeZh("driver_onboarding")).toBe("司機");
    expect(mapSubmissionToTypeZh("vehicle_onboarding")).toBe("車輛");
    expect(mapSubmissionToTypeZh("insurance_update")).toBe("保險");
    expect(mapSubmissionToTypeZh("contract_update")).toBe("合約");
    expect(mapSubmissionToTypeZh("custom_type")).toBe("custom_type");
  });

  it("invokes admin supply review client mutation APIs in detail actions", () => {
    const detailSource = readFileSync(
      resolve(__dirname, "../../app/supply-review/[submissionId]/page.tsx"),
      "utf-8",
    );

    expect(detailSource).toContain("startAdminSupplyReview");
    expect(detailSource).toContain("approveAdminSupplySubmission");
    expect(detailSource).toContain("requestAdminSupplyRevision");
    expect(detailSource).toContain("rejectAdminSupplySubmission");
  });

  it("presents VQ-1 through VQ-6 design canvas artifacts in detail view without operational fixture fallbacks", () => {
    expect(REASON_CODES.length).toBeGreaterThan(0);

    // Verify buildSideBySideDiff returns [] when no payload draft is provided
    const emptyDiff = buildSideBySideDiff(
      "sub_test",
      "vehicle_onboarding",
      null,
      null,
      null,
      null,
      [],
    );
    expect(emptyDiff).toEqual([]);

    // Verify buildDocumentRows returns [] when no document payload is provided
    const emptyDocs = buildDocumentRows([]);
    expect(emptyDocs).toEqual([]);

    const sharedSource = readFileSync(
      resolve(__dirname, "../../app/supply-review/supply-review-shared.ts"),
      "utf-8",
    );
    expect(sharedSource).not.toContain("FX_PSR_QUEUE");
    expect(sharedSource).not.toContain("DEFAULT_DIFF_ROWS");
    expect(sharedSource).not.toContain("DEFAULT_DOCUMENT_ROWS");

    const detailSource = readFileSync(
      resolve(__dirname, "../../app/supply-review/[submissionId]/page.tsx"),
      "utf-8",
    );
    expect(detailSource).toContain("VQ-1");
    expect(detailSource).toContain("VQ-2");
    expect(detailSource).toContain("VQ-3");
    expect(detailSource).toContain("VQ-4");
    expect(detailSource).toContain("VQ-6");
  });

  it("implements all seven required queue filters in queue page (SA §4.11)", () => {
    const queuePageSource = readFileSync(
      resolve(__dirname, "../../app/supply-review/page.tsx"),
      "utf-8",
    );

    // 1. Fleet partner filter
    expect(queuePageSource).toContain("fleetFilter");
    expect(queuePageSource).toContain("supplyReview.filter.fleetAll");

    // 2. Submission type filter
    expect(queuePageSource).toContain("typeFilter");
    expect(queuePageSource).toContain("supplyReview.filter.typeAll");

    // 3. Submitted date filter
    expect(queuePageSource).toContain("dateFilter");
    expect(queuePageSource).toContain("supplyReview.filter.dateAll");

    // 4. Status filter
    expect(queuePageSource).toContain("statusFilter");
    expect(queuePageSource).toContain("supplyReview.filter.statusAll");

    // 5. Missing items filter
    expect(queuePageSource).toContain("missingFilter");
    expect(queuePageSource).toContain("supplyReview.filter.missingAll");

    // 6. Service product filter
    expect(queuePageSource).toContain("serviceFilter");
    expect(queuePageSource).toContain("supplyReview.filter.serviceAll");

    // 7. Business area filter
    expect(queuePageSource).toContain("areaFilter");
    expect(queuePageSource).toContain("supplyReview.filter.areaAll");
  });

  it("enforces strict API error handling without FX fixture fallback or fake success navigation", () => {
    const queuePageSource = readFileSync(
      resolve(__dirname, "../../app/supply-review/page.tsx"),
      "utf-8",
    );
    const detailPageSource = readFileSync(
      resolve(__dirname, "../../app/supply-review/[submissionId]/page.tsx"),
      "utf-8",
    );

    // Queue page must not set FX_PSR_QUEUE in fetchSubmissions catch block
    expect(queuePageSource).not.toMatch(
      /catch\s*\(e[^)]*\)\s*\{[^}]*setSubmissions\(\s*FX_PSR_QUEUE\s*\)/,
    );
    // Queue page must reset submissions to empty list on error
    expect(queuePageSource).toContain("setSubmissions([])");

    // Detail page must reset record to null on error
    expect(detailPageSource).toContain("setRecord(null)");

    // Queue start review catch block must not navigate to detail page
    expect(queuePageSource).not.toMatch(
      /catch\s*\(e[^)]*\)\s*\{[^}]*router\.push/,
    );

    // Detail page must set error message and not use raw rgba(11, 18, 32, 0.5)
    expect(detailPageSource).toContain("setErrorMsg");
    expect(detailPageSource).not.toContain("rgba(11, 18, 32, 0.5)");

    // Detail page must require comment for revision request and rejection via i18n keys
    expect(detailPageSource).toContain(
      'setErrorMsg(t("supplyReview.err.commentRequired"))',
    );
    expect(detailPageSource).toContain(
      'setErrorMsg(t("supplyReview.err.rejectCommentRequired"))',
    );
  });

  it("handles server 403 scope denial and custom HTTP error envelopes correctly", () => {
    const forbiddenErr = classifySupplyReviewError({
      response: {
        error: {
          code: "FORBIDDEN",
          message: "Access denied: platform_supply_reviewer role required",
        },
      },
    });
    expect(forbiddenErr.code).toBe("FORBIDDEN");
    expect(forbiddenErr.message).toBe(
      "Access denied: platform_supply_reviewer role required",
    );
    expect(forbiddenErr.isConflict).toBe(false);
    expect(forbiddenErr.isSelfApprovalDenied).toBe(false);

    const genericErr = classifySupplyReviewError(new Error("Network timeout"));
    expect(genericErr.message).toBe("Network timeout");
  });
});

const vehicleDraft: VehicleSupplyDraft = {
  submissionId: "sub-1",
  plateNo: "TPE-8801",
  licenseType: "business_vehicle",
  brand: "Toyota",
  model: "Camry",
  modelYear: 2024,
  seatCount: 4,
  luggageCapacity: 2,
  businessArea: "台北市",
  supportedServiceProductCodes: ["enterprise_dispatch"],
  airportTransferEligible: true,
  fixedFareAllowed: true,
  currentDriverSubmissionId: null,
  doorCount: 4,
  color: "White",
};
const driverDraft: DriverSupplyDraft = {
  submissionId: "sub-1",
  name: "陳續期",
  mobile: "0912888001",
  professionalDriverLicenseNo: "PDL-1",
  professionalDriverLicenseExpiry: "2028-12-31",
  taxiDriverRegistrationNo: "REG-1",
  taxiDriverRegistrationArea: "台北市",
  taxiDriverRegistrationExpiry: "2028-12-31",
  supportedServiceProductCodes: ["enterprise_dispatch"],
  preferredVehicleSubmissionId: null,
};
// Only the fields SupplyReviewService#getSubmission returns today.
const canonicalVehicle = {
  vehicleId: "veh-1",
  plateNo: "TPE-8801",
  licenseType: "business_vehicle",
  operatingArea: "台北市",
  supportedServiceBuckets: ["business_dispatch"],
  dispatchableFlag: true,
  insuranceStatus: "valid",
  supplyLifecycle: {
    insurance: { endAt: "2027-06-30T23:59:59.000Z" },
    contract: { endAt: "2027-07-31T23:59:59.000Z" },
  },
};
const canonicalDriver = {
  driverId: "drv-1",
  name: "陳續期",
  supportedServiceBuckets: ["business_dispatch"],
  workState: "available",
  licensesValid: true,
  lifecycleStatus: "active",
  licenseExpiry: "2028-12-31T23:59:59.000Z",
  professionalDriverLicenseExpiry: "2028-12-31T23:59:59.000Z",
  taxiDriverRegistrationExpiry: "2028-12-31",
};
const document = (
  documentType: SupplyDocumentRecord["documentType"],
  effectiveUntil: string | null,
) => ({ documentType, effectiveUntil }) as SupplyDocumentRecord;

function vehicleRows(
  options: {
    draft?: Partial<VehicleSupplyDraft>;
    canonical?: Record<string, unknown> | null;
    documents?: SupplyDocumentRecord[];
    type?: string;
  } = {},
) {
  return buildSideBySideDiff(
    "sub-1",
    options.type ?? "insurance_update",
    { ...vehicleDraft, ...options.draft },
    null,
    options.canonical === null
      ? null
      : { ...canonicalVehicle, ...options.canonical },
    null,
    options.documents ?? [],
  );
}
function driverRows(
  draft: Partial<DriverSupplyDraft> = {},
  canonical: Record<string, unknown> | null = {},
  type = "profile_correction",
) {
  return buildSideBySideDiff(
    "sub-1",
    type,
    null,
    { ...driverDraft, ...draft },
    null,
    canonical === null ? null : { ...canonicalDriver, ...canonical },
    [],
  );
}
const states = (rows: ReturnType<typeof buildSideBySideDiff>) =>
  Object.fromEntries(
    rows.map((row) => [row.label.split(" · ")[1], getDiffRowState(row)]),
  );

describe("supply review comparison states", () => {
  it("reports same, or not provided, when a renewal repeats the record", () => {
    expect(
      states(
        vehicleRows({
          documents: [document("insurance_policy", "2027-06-30")],
        }),
      ),
    ).toEqual({
      "plate no": "same",
      "license type": "same",
      "brand/model": "not_provided",
      "seat count": "not_provided",
      luggage: "not_provided",
      "business area": "same",
      products: "same",
      "insurance until": "same",
      "contract until": "same",
    });
    expect(states(driverRows())).toEqual({
      name: "same",
      mobile: "not_provided",
      "license no": "not_provided",
      "license expiry": "same",
      "registration no": "not_provided",
      "registration area": "not_provided",
      "registration expiry": "same",
      products: "same",
    });
  });

  it("names the missing original and never counts it as a change", () => {
    const missing = [...vehicleRows(), ...driverRows()].filter(
      (row) => getDiffRowState(row) === "not_provided",
    );
    expect(missing).toHaveLength(7);
    for (const row of missing) {
      expect(row.canonical).toBe("原值未提供");
      expect(row.changed).toBe(false);
    }
  });

  it.each<[string, Partial<VehicleSupplyDraft>]>([
    ["plate no", { plateNo: "TPE-9999" }],
    ["license type", { licenseType: "taxi" }],
    ["business area", { businessArea: "新北市" }],
    ["products", { supportedServiceProductCodes: ["taxi_realtime"] }],
  ])("marks only %s when only that vehicle field differs", (label, draft) => {
    const result = states(vehicleRows({ draft }));
    expect(
      Object.keys(result).filter((key) => result[key] === "different"),
    ).toEqual([label]);
  });

  it.each<[string, Partial<DriverSupplyDraft>]>([
    ["name", { name: "陳更名" }],
    ["license expiry", { professionalDriverLicenseExpiry: "2031-06-30" }],
    ["registration expiry", { taxiDriverRegistrationExpiry: "2031-06-30" }],
    ["products", { supportedServiceProductCodes: ["taxi_realtime"] }],
  ])("marks only %s when only that driver field differs", (label, draft) => {
    const result = states(driverRows(draft));
    expect(
      Object.keys(result).filter((key) => result[key] === "different"),
    ).toEqual([label]);
  });

  it("compares brand, seats, luggage and identity fields once originals exist", () => {
    const original = {
      brand: "Toyota",
      model: "Camry",
      modelYear: 2024,
      seatCount: 4,
      luggageCapacity: 2,
    };
    expect(states(vehicleRows({ canonical: original }))).toMatchObject({
      "brand/model": "same",
      "seat count": "same",
      luggage: "same",
    });
    expect(
      states(
        vehicleRows({
          canonical: {
            ...original,
            modelYear: 2023,
            seatCount: 7,
            luggageCapacity: 0,
          },
        }),
      ),
    ).toMatchObject({
      "brand/model": "different",
      "seat count": "different",
      luggage: "different",
    });
    expect(
      states(
        driverRows(
          {},
          {
            mobile: "0912888001",
            professionalDriverLicenseNo: "PDL-1",
            taxiDriverRegistrationNo: "REG-2",
            taxiDriverRegistrationArea: "新北市",
          },
        ),
      ),
    ).toMatchObject({
      mobile: "same",
      "license no": "same",
      "registration no": "different",
      "registration area": "different",
    });
  });

  it("treats a returned empty original as a value that is being filled in", () => {
    const row = driverRows({}, { professionalDriverLicenseExpiry: null }).find(
      ({ label }) => label.includes("license expiry"),
    )!;
    expect(row).toMatchObject({ canonical: "—", changed: true });
    expect(getDiffRowState(row)).toBe("different");
  });

  it("compares the uploaded insurance and contract periods with the current ones", () => {
    const renewed = vehicleRows({
      type: "contract_update",
      documents: [
        document("insurance_policy", "2030-06-30"),
        document("fleet_participation_contract", "2030-07-31"),
      ],
    });
    expect(states(renewed)).toMatchObject({
      "insurance until": "different",
      "contract until": "different",
    });
    // Documents that are not part of the submission leave the period alone.
    expect(states(vehicleRows())).toMatchObject({
      "insurance until": "same",
      "contract until": "same",
    });
    const firstPolicy = vehicleRows({
      canonical: {
        insuranceStatus: "expired",
        supplyLifecycle: { insurance: { endAt: null } },
      },
      documents: [document("insurance_policy", "2030-06-30")],
    }).find(({ label }) => label.includes("insurance until"))!;
    expect(firstPolicy).toMatchObject({ canonical: "已過期", changed: true });
  });

  it("separates a record that does not exist yet from one that was not provided", () => {
    for (const [type, text] of [
      ["vehicle_onboarding", "— (未建立)"],
      ["insurance_update", "原值未提供"],
    ] as const) {
      const rows = vehicleRows({
        type,
        canonical: null,
        documents: [document("insurance_policy", "2030-06-30")],
      });
      expect(new Set(rows.map(getDiffRowState))).toEqual(
        new Set(["not_provided"]),
      );
      expect(new Set(rows.map((row) => row.canonical))).toEqual(
        new Set([text]),
      );
    }
  });

  it("keeps differences and unknown originals in the differences-only view", () => {
    const rows = driverRows({ taxiDriverRegistrationExpiry: "2031-06-30" });
    expect(filterDiffRows(rows).map((row) => row.label)).toEqual([
      "行動電話 · mobile",
      "職業駕照號碼 · license no",
      "執照號碼 · registration no",
      "執照區域 · registration area",
      "執照到期日 · registration expiry",
    ]);
  });

  it("has the new wording in both languages", () => {
    const key = "supplyReview.diff.notProvided";
    expect(translations.zh[key]).toBe("原值未提供");
    expect(translations.en[key]).toBe("Original value not provided");
    for (const locale of ["zh", "en"] as const) {
      const rows = buildSideBySideDiff(
        "sub-1",
        "profile_correction",
        null,
        driverDraft,
        null,
        canonicalDriver,
        [],
        (name, params) => t(name, locale, params),
      );
      expect(rows[1]!.canonical).toBe(translations[locale][key]);
    }
  });
});
