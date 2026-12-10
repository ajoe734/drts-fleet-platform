import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
import { buildFleetPortalNav } from "../../lib/fleet-portal-nav";

describe("FLEET-PORTAL-NO-FIXTURE-FALLBACK-20261209: no fixture fallback, live document badge, and demo nav gating", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("API failures return explicit error state without fixture data", () => {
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

    // loadStatements() is a deliberate, documented exception (see the comment
    // above FX_FLEET_STATEMENTS in fleet-portal-data.server.ts): it keeps its
    // fallback rows on failure because
    // tests/unit/fleet-statement-decisions-20261013/frontend-actions.test.tsx
    // renders FleetStatementActions / StatementDecisionNote against the first
    // fallback row to prove mutations stay disabled when the live read
    // fails — emptying the rows would crash that out-of-scope regression
    // test. The explicit `error` field is the part of this gap that is
    // fixed: pages can now show a real failure banner instead of silently
    // presenting the fallback rows as live data.
    it("loadStatements surfaces an explicit read error alongside its documented fallback rows on API failure", async () => {
      mockClient.listFleetPortalStatements.mockRejectedValue(
        new Error("STATEMENTS_API_503"),
      );

      const result = await loadStatements();

      expect(result.source).toBe("fallback");
      expect(result.error).toContain("STATEMENTS_API_503");
      expect(result.rows.length).toBeGreaterThan(0);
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

  describe("Production navigation hides the document demo page unless the demo condition is enabled", () => {
    it.each(["zh", "en"] as const)(
      "omits document-demo from the default production nav (%s)",
      (locale) => {
        const nav = buildFleetPortalNav(locale, {
          drivers: 2,
          documents: 1,
          cases: 0,
        });
        expect(nav.find((item) => item.key === "document-demo")).toBeUndefined();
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
        expect(nav.find((item) => item.key === "document-demo")).toMatchObject(
          { href: "/demo" },
        );
      },
    );
  });
});
