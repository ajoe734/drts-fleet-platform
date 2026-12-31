import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FleetPartnerPortalQualityMetricsRecord } from "@drts/contracts";

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers()),
}));

const mockClient = {
  get: vi.fn(),
  getList: vi.fn(),
  listFleetPortalDrivers: vi.fn(),
  listFleetPortalQualityMetrics: vi.fn(),
  getFleetPortalQualityMetrics: vi.fn(),
  listFleetPortalStatements: vi.fn(),
  listFleetPortalSupplySubmissions: vi.fn(),
  getFleetPortalSupplySubmission: vi.fn(),
  listFleetPortalReadiness: vi.fn(),
};

vi.mock("../../lib/api-client.server", () => ({
  getServerFleetPartnerClient: vi.fn(async () => ({
    client: mockClient,
    fleetPartnerId: "fleet-unit-test",
  })),
}));

import {
  loadCaseDetail,
  loadCases,
  loadDocuments,
  loadNavBadges,
  loadQuality,
  loadStatementDetail,
  loadStatements,
} from "../../lib/fleet-portal-data.server";
import { loadSupplySubmissionDetail } from "../../lib/fleet-portal-supply.server";
import { buildFleetPortalNav } from "../../lib/fleet-portal-nav";

describe("FLEET-PORTAL-NO-FIXTURE-FALLBACK-20261209: no fixture fallback, live document badge, and demo nav gating", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("API failures return explicit error state without fixture data", () => {
    it.each([
      ["quality", () => loadQuality("2026-12")],
      ["statements", () => loadStatements()],
      ["statement detail", () => loadStatementDetail("fst_2026_04")],
      ["cases", () => loadCases()],
      ["case detail", () => loadCaseDetail("case-real-missing-999")],
      ["documents", () => loadDocuments()],
    ] as const)(
      "%s keeps empty-message failures explicit",
      async (_name, load) => {
        for (const method of Object.values(mockClient)) {
          method.mockRejectedValue(new Error(""));
        }
        expect(await load()).toMatchObject({
          source: "fallback",
          error: "READ_FAILED",
        });
      },
    );

    it("loadCaseDetail returns null caseDetail and error on API failure instead of the cmp_0908 fixture, for any requested caseId", async () => {
      mockClient.get.mockRejectedValue(new Error("CASE_SERVICE_DOWN"));
      mockClient.getList.mockRejectedValue(new Error("CASE_SERVICE_DOWN"));

      const result = await loadCaseDetail("case-real-missing-999");

      expect(result.source).toBe("fallback");
      expect(result.error).toContain("CASE_SERVICE_DOWN");
      expect(result.caseDetail).toBeNull();
      expect(result.timeline).toEqual([]);
      expect(result.attachments).toEqual([]);
    });

    it("loadCases returns empty rows and an explicit error on API failure", async () => {
      mockClient.getList.mockRejectedValue(new Error("CASES_READ_FAILED"));

      const result = await loadCases();

      expect(result.source).toBe("fallback");
      expect(result.connected).toBe(false);
      expect(result.rows).toEqual([]);
      expect(result.error).toContain("CASES_READ_FAILED");
    });

    it("loadQuality returns empty metrics and an explicit error on API failure instead of the design-fixture metrics", async () => {
      mockClient.getFleetPortalQualityMetrics.mockRejectedValue(
        new Error("QUALITY_API_503"),
      );

      const result = await loadQuality("2026-12");

      expect(result.source).toBe("fallback");
      expect(result.metrics).toEqual([]);
      expect(result.error).toContain("QUALITY_API_503");
    });

    it("returns the read error and no statements when the API fails", async () => {
      mockClient.listFleetPortalStatements.mockRejectedValue(
        new Error("STATEMENTS_API_503"),
      );

      const result = await loadStatements();

      expect(result.source).toBe("fallback");
      expect(result.error).toContain("STATEMENTS_API_503");
      expect(result.rows).toEqual([]);
    });

    it("loadStatementDetail returns null statement and an explicit error on API failure even for historical fixture IDs", async () => {
      mockClient.listFleetPortalStatements.mockRejectedValue(
        new Error("STATEMENTS_API_503"),
      );

      const result = await loadStatementDetail("fst_2026_04");

      expect(result.source).toBe("fallback");
      expect(result.statement).toBeNull();
      expect(result.error).toContain("STATEMENTS_API_503");
    });
  });

  it("maps live quality KPIs from the requested period without an error", async () => {
    mockClient.getFleetPortalQualityMetrics.mockResolvedValue({
      fleetPartnerId: "fleet-unit-test",
      periodMonth: "2026-12",
      totalCompletedTrips: 1080,
      proofPendingTripCount: 8,
      cancelledTripCount: 120,
      activeDriverCount: 20,
      offlineDriverCount: 6,
      licenseInvalidDriverCount: 2,
      nonDispatchableVehicleCount: 3,
      expiredInsuranceVehicleCount: 1,
      pendingStatementCount: 1,
      shareAmount: { currency: "TWD", amountMinor: 1234500 },
    } satisfies FleetPartnerPortalQualityMetricsRecord);

    expect(await loadQuality("2026-12")).toEqual({
      source: "live",
      error: null,
      metrics: [
        { key: "completed_trips", v: "1,080", tone: "success", delta: "—" },
        { key: "cancel_rate", v: "10.0%", tone: "warn", delta: "—" },
        { key: "proof_pending", v: "8", tone: "warn", delta: "—" },
        { key: "online_drivers", v: "14", tone: "neutral", delta: "—" },
        { key: "license_invalid_drivers", v: "2", tone: "warn", delta: "—" },
        { key: "share_amount", v: "NT$ 12,345", tone: "neutral", delta: "—" },
      ],
    });
    expect(mockClient.getFleetPortalQualityMetrics).toHaveBeenCalledWith(
      "2026-12",
    );
  });

  describe("Document nav badge comes from real pending supply documents, not hardcoded 4", () => {
    it("derives documents badge from live supply submissions instead of the 4-row fixture", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));

      mockClient.listFleetPortalDrivers.mockResolvedValue([
        {
          driverId: "d_1",
          name: "Driver One",
          currentVehiclePlateNo: "ABC-1001",
          workState: "available",
          licensesValid: true,
          supportedServiceBuckets: ["standard_taxi"],
          dispatchEligible: true,
        },
      ]);
      mockClient.getList.mockResolvedValue([]);
      mockClient.listFleetPortalSupplySubmissions.mockResolvedValue([
        {
          submission: {
            submissionId: "sub_1",
            fleetPartnerId: "fleet-unit-test",
            submissionType: "vehicle_onboarding",
            status: "in_review",
          },
          driverDraft: null,
          vehicleDraft: { plateNo: "ABC-1001" },
          documents: [
            {
              documentId: "doc_pending",
              submissionId: "sub_1",
              documentType: "insurance_policy",
              originalFileName: "policy.pdf",
              reviewStatus: "pending",
              effectiveFrom: "2026-12-01",
              effectiveUntil: "2027-12-01",
            },
            {
              documentId: "doc_approved_valid",
              submissionId: "sub_1",
              documentType: "vehicle_registration",
              originalFileName: "reg.pdf",
              reviewStatus: "approved",
              effectiveFrom: "2026-01-01",
              effectiveUntil: "2029-01-01",
            },
          ],
          reviewEvents: [],
        },
      ]);

      const docsView = await loadDocuments();
      expect(docsView.source).toBe("live");
      expect(docsView.rows).toHaveLength(1);

      const badges = await loadNavBadges();
      expect(badges.drivers).toBe(1);
      expect(badges.documents).toBe(1);
      expect(badges.cases).toBe(0);
    });

    it("returns a 0 documents badge on supply API failure instead of 4", async () => {
      mockClient.listFleetPortalDrivers.mockRejectedValue(new Error("DOWN"));
      mockClient.getList.mockRejectedValue(new Error("DOWN"));
      mockClient.listFleetPortalSupplySubmissions.mockRejectedValue(
        new Error("SUPPLY_DOWN"),
      );

      const badges = await loadNavBadges();
      expect(badges).toEqual({ drivers: 0, documents: 0, cases: 0 });
    });
  });

  describe("loadSupplySubmissionDetail uses single-item endpoint with no fixture fallback", () => {
    const SINGLE_SUBMISSION_ID = "11111111-1111-4111-8111-111111111111";
    const MISSING_SUBMISSION_ID = "44444444-4444-4444-8444-444444444444";
    const TRUNCATED_SUBMISSION_ID = "11111111-1111-4111-8111";

    it("reads only getFleetPortalSupplySubmission without calling list or readiness", async () => {
      const detail = {
        submission: {
          submissionId: SINGLE_SUBMISSION_ID,
          fleetPartnerId: "fleet-unit-test",
          submissionType: "profile_correction",
          status: "draft",
        },
        driverDraft: { name: "單筆司機" },
        vehicleDraft: null,
        documents: [{ documentId: "doc_1" }],
        reviewEvents: [{ eventId: "evt_1" }],
      };
      mockClient.getFleetPortalSupplySubmission.mockResolvedValue(detail);

      const result = await loadSupplySubmissionDetail(SINGLE_SUBMISSION_ID);

      expect(result).toEqual({ detail, source: "live" });
      expect(mockClient.getFleetPortalSupplySubmission).toHaveBeenCalledTimes(
        1,
      );
      expect(mockClient.getFleetPortalSupplySubmission).toHaveBeenCalledWith(
        SINGLE_SUBMISSION_ID,
      );
      expect(
        mockClient.listFleetPortalSupplySubmissions,
      ).not.toHaveBeenCalled();
      expect(mockClient.listFleetPortalReadiness).not.toHaveBeenCalled();
    });

    it.each(["sub_s38", TRUNCATED_SUBMISSION_ID])(
      "returns null for non-UUID submission id %s without calling single-item, list, or readiness",
      async (badId) => {
        await expect(loadSupplySubmissionDetail(badId)).resolves.toBeNull();
        expect(
          mockClient.getFleetPortalSupplySubmission,
        ).not.toHaveBeenCalled();
        expect(
          mockClient.listFleetPortalSupplySubmissions,
        ).not.toHaveBeenCalled();
        expect(mockClient.listFleetPortalReadiness).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["empty-message error", new Error("")],
      ["503 service failure", Object.assign(new Error("API_503"), { statusCode: 503, code: "INTERNAL_ERROR" })],
    ])(
      "rejects %s instead of returning fallback fixture or null",
      async (_label, error) => {
        mockClient.getFleetPortalSupplySubmission.mockRejectedValue(error);

        await expect(
          loadSupplySubmissionDetail(SINGLE_SUBMISSION_ID),
        ).rejects.toBe(error);
        expect(mockClient.getFleetPortalSupplySubmission).toHaveBeenCalledWith(
          SINGLE_SUBMISSION_ID,
        );
        expect(
          mockClient.listFleetPortalSupplySubmissions,
        ).not.toHaveBeenCalled();
        expect(mockClient.listFleetPortalReadiness).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["404 NOT_FOUND", Object.assign(new Error("missing"), { statusCode: 404, code: "NOT_FOUND" })],
      ["403 FLEET_SCOPE_DENIED", Object.assign(new Error("denied"), { statusCode: 403, code: "FLEET_SCOPE_DENIED" })],
    ])("returns null for %s without fixture fallback", async (_label, error) => {
      mockClient.getFleetPortalSupplySubmission.mockRejectedValue(error);

      await expect(
        loadSupplySubmissionDetail(MISSING_SUBMISSION_ID),
      ).resolves.toBeNull();
      expect(mockClient.getFleetPortalSupplySubmission).toHaveBeenCalledWith(
        MISSING_SUBMISSION_ID,
      );
      expect(
        mockClient.listFleetPortalSupplySubmissions,
      ).not.toHaveBeenCalled();
      expect(mockClient.listFleetPortalReadiness).not.toHaveBeenCalled();
    });
  });

  describe("Production navigation hides the document demo page unless the demo condition is enabled", () => {
    it.each(["zh", "en"] as const)(
      "omits document-demo from the default production nav (%s)",
      (locale) => {
        const nav = buildFleetPortalNav(locale, {
          drivers: 2,
          documents: 1,
          cases: 0,
        });
        expect(
          nav.find((item) => item.key === "document-demo"),
        ).toBeUndefined();
        expect(nav.find((item) => item.href === "/demo")).toBeUndefined();
        expect(nav.find((item) => item.key === "documents")).toMatchObject({
          href: "/documents",
          badge: "1",
        });
      },
    );

    it.each(["zh", "en"] as const)(
      "shows document-demo only when the caller explicitly opts in via demoEnabled (%s)",
      (locale) => {
        const nav = buildFleetPortalNav(
          locale,
          { drivers: 2, documents: 1, cases: 0 },
          { demoEnabled: true },
        );
        expect(nav.find((item) => item.key === "document-demo")).toMatchObject({
          href: "/demo",
        });
      },
    );
  });
});
