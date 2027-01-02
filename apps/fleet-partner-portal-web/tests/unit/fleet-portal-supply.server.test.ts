import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers()),
}));

import { headers } from "next/headers";
import {
  loadSupplyDashboard,
  loadSupplyDocuments,
  loadSupplySubmissionDetail,
  loadSupplySubmissions,
} from "../../lib/fleet-portal-supply.server";
import { isEditableStatus } from "../../lib/fleet-portal-supply";

const TEST_FLEET_ID = "fleet-live-001";
const DRIVER_SUBMISSION_ID = "11111111-1111-4111-8111-111111111111";
const VEHICLE_SUBMISSION_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_FLEET_SUBMISSION_ID = "33333333-3333-4333-8333-333333333333";
const MISSING_SUBMISSION_ID = "44444444-4444-4444-8444-444444444444";
const TRUNCATED_SUBMISSION_ID = "11111111-1111-4111-8111";

function makeSessionResponse(partnerId = TEST_FLEET_ID) {
  return Response.json(
    {
      status: "ok",
      data: {
        active: true,
        identity: {
          realm: "partner",
          actorType: "partner_user",
          actorId: "fleet-user-live",
          partnerId,
          scopes: ["fleet:read"],
        },
      },
    },
    { status: 200 },
  );
}

function makeLiveDriverDetail(fleetPartnerId = TEST_FLEET_ID) {
  return {
    submission: {
      submissionId: DRIVER_SUBMISSION_ID,
      fleetPartnerId,
      submissionType: "profile_correction",
      status: "draft",
      revisionNo: 1,
      subjectDriverId: "drv-live-1",
      subjectVehicleId: null,
      submittedBy: null,
      submittedAt: null,
      reviewStartedBy: null,
      reviewStartedAt: null,
      reviewedBy: null,
      reviewedAt: null,
      reviewReasonCode: null,
      reviewComment: null,
      canonicalDriverId: "drv-live-1",
      canonicalVehicleId: null,
      canonicalContractId: null,
      canonicalPolicyId: null,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    },
    driverDraft: {
      submissionId: DRIVER_SUBMISSION_ID,
      name: "陳志明",
      mobile: "0911-222-333",
      professionalDriverLicenseNo: "A1-2026-00991",
      professionalDriverLicenseExpiry: "2028-12-31",
      taxiDriverRegistrationNo: "TXR-2026-00991",
      taxiDriverRegistrationArea: "台北市",
      taxiDriverRegistrationExpiry: "2028-12-31",
      supportedServiceProductCodes: ["taxi_realtime"],
      preferredVehicleSubmissionId: null,
    },
    vehicleDraft: null,
    documents: [
      {
        documentId: "doc-drv-live-1",
        fleetPartnerId,
        submissionId: DRIVER_SUBMISSION_ID,
        documentType: "professional_driver_license",
        fileObjectKey: `fleet-partner/${fleetPartnerId}/supply-submissions/${DRIVER_SUBMISSION_ID}/drv-license.pdf`,
        originalFileName: "drv-license.pdf",
        contentType: "application/pdf",
        fileSize: 2048,
        checksumSha256: "b".repeat(64),
        effectiveFrom: "2026-12-30",
        effectiveUntil: "2028-12-31",
        reviewStatus: "pending",
        reviewComment: null,
        uploadedBy: "fleet-user-live",
        uploadedAt: "2026-12-30T00:00:00.000Z",
      },
    ],
    reviewEvents: [
      {
        eventId: "evt-drv-live-1",
        submissionId: DRIVER_SUBMISSION_ID,
        eventType: "draft_created",
        actorId: "fleet-user-live",
        actorType: "partner_user",
        reasonCode: "RENEWAL_INIT",
        comment: "Driver renewal draft opened.",
        createdAt: "2026-12-30T00:00:00.000Z",
      },
    ],
  };
}

function makeLiveVehicleDetail(fleetPartnerId = TEST_FLEET_ID) {
  return {
    submission: {
      submissionId: VEHICLE_SUBMISSION_ID,
      fleetPartnerId,
      submissionType: "contract_update",
      status: "draft",
      revisionNo: 1,
      subjectDriverId: null,
      subjectVehicleId: "veh-live-1",
      submittedBy: null,
      submittedAt: null,
      reviewStartedBy: null,
      reviewStartedAt: null,
      reviewedBy: null,
      reviewedAt: null,
      reviewReasonCode: null,
      reviewComment: null,
      canonicalDriverId: null,
      canonicalVehicleId: "veh-live-1",
      canonicalContractId: "vc-live-1",
      canonicalPolicyId: "pol-live-1",
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    },
    driverDraft: null,
    vehicleDraft: {
      submissionId: VEHICLE_SUBMISSION_ID,
      plateNo: "TDA-8899",
      licenseType: "taxi",
      brand: "Toyota",
      model: "Corolla Cross",
      modelYear: 2024,
      seatCount: 4,
      luggageCapacity: 2,
      businessArea: "台北市",
      supportedServiceProductCodes: ["taxi_realtime"],
      airportTransferEligible: true,
      fixedFareAllowed: false,
      currentDriverSubmissionId: null,
      doorCount: 4,
      color: "white",
    },
    documents: [
      {
        documentId: "doc-veh-live-1",
        fleetPartnerId,
        submissionId: VEHICLE_SUBMISSION_ID,
        documentType: "insurance_policy",
        fileObjectKey: `fleet-partner/${fleetPartnerId}/supply-submissions/${VEHICLE_SUBMISSION_ID}/veh-policy.pdf`,
        originalFileName: "veh-policy.pdf",
        contentType: "application/pdf",
        fileSize: 4096,
        checksumSha256: "c".repeat(64),
        effectiveFrom: "2026-12-30",
        effectiveUntil: "2028-12-31",
        reviewStatus: "pending",
        reviewComment: null,
        uploadedBy: "fleet-user-live",
        uploadedAt: "2026-12-30T00:00:00.000Z",
      },
    ],
    reviewEvents: [
      {
        eventId: "evt-veh-live-1",
        submissionId: VEHICLE_SUBMISSION_ID,
        eventType: "draft_created",
        actorId: "fleet-user-live",
        actorType: "partner_user",
        reasonCode: "VEHICLE_RENEWAL_INIT",
        comment: "Vehicle renewal draft opened.",
        createdAt: "2026-12-30T00:00:00.000Z",
      },
    ],
  };
}

function errorResponse(status: number, code: string, message: string) {
  return Response.json(
    {
      status: "error",
      error: {
        code,
        message,
        retryable: status >= 500,
        traceId: `trace-${status}`,
      },
    },
    { status },
  );
}

async function expectLoginRedirect(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(
    () => {
      throw new Error("Expected NEXT_REDIRECT to /login");
    },
    (caught: unknown) => caught,
  );
  const digest = (err as { digest?: string }).digest ?? "";
  expect(digest.startsWith("NEXT_REDIRECT;")).toBe(true);
  return digest.split(";")[2]!;
}

describe("fleet portal supply loaders", () => {
  const originalEnv = process.env.DRTS_FLEET_PARTNER_ID;

  beforeEach(() => {
    process.env.DRTS_FLEET_PARTNER_ID = "fleet-demo-001";
    vi.mocked(headers).mockResolvedValue(new Headers());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (originalEnv !== undefined) {
      process.env.DRTS_FLEET_PARTNER_ID = originalEnv;
    } else {
      delete process.env.DRTS_FLEET_PARTNER_ID;
    }
  });

  it("builds fallback dashboard groups with expiring and not-ready lanes", async () => {
    // The fixture documents expire on August 18 and 30, independent of today.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-01T12:00:00Z"));
    const result = await loadSupplyDashboard();

    expect(result.source).toBe("fallback");
    expect(result.groups.draft.length).toBeGreaterThan(0);
    expect(result.groups.review.length).toBeGreaterThan(0);
    expect(result.groups.revision.length).toBeGreaterThan(0);
    expect(result.groups.approved.length).toBeGreaterThan(0);
    expect(result.groups.expiring.map((item) => item.id)).toEqual([
      "doc_02",
      "doc_05",
    ]);
    expect(result.groups.not_ready[0]?.reasons?.length).toBeGreaterThan(0);
  });

  it("keeps pre-approval submissions out of canonical ids in detail", async () => {
    const result = await loadSupplySubmissionDetail("sub_s38");

    expect(result?.source).toBe("fallback");
    expect(result?.detail.submission.status).toBe("submitted");
    expect(result?.detail.submission.canonicalDriverId).toBeNull();
    expect(result?.detail.driverDraft?.name).toBe("蔡明憲");
  });

  it("returns null for unknown submission ids in demo mode", async () => {
    await expect(
      loadSupplySubmissionDetail("sub_does_not_exist"),
    ).resolves.toBeNull();
  });

  it("aggregates documents with submission metadata", async () => {
    const result = await loadSupplyDocuments();

    expect(result.source).toBe("fallback");
    expect(result.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          submissionId: "sub_s39",
          submissionType: "vehicle_onboarding",
          subject: expect.objectContaining({ title: "KAB-7720" }),
        }),
      ]),
    );
  });

  it("lists fallback submission rows", async () => {
    const result = await loadSupplySubmissions();

    expect(result.source).toBe("fallback");
    expect(
      result.rows.some((row) => row.submission.submissionId === "sub_r33"),
    ).toBe(true);
  });

  it("considers draft, needs_revision, and withdrawn as editable statuses", () => {
    expect(isEditableStatus("draft")).toBe(true);
    expect(isEditableStatus("needs_revision")).toBe(true);
    expect(isEditableStatus("withdrawn")).toBe(true);
    expect(isEditableStatus("submitted")).toBe(false);
    expect(isEditableStatus("approved")).toBe(false);
  });

  describe("loadSupplySubmissionDetail single-item live path", () => {
    beforeEach(() => {
      vi.stubEnv("DRTS_API_URL", "https://api.test");
      vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
      vi.stubEnv("DRTS_FLEET_PARTNER_ID", TEST_FLEET_ID);
      vi.stubEnv("DRTS_FLEET_PORTAL_AUTH_REQUIRED", "true");
      vi.mocked(headers).mockResolvedValue(
        new Headers({
          cookie: "drts_session=valid-token",
          "x-drts-fleet-pathname": `/supply/submissions/${DRIVER_SUBMISSION_ID}`,
        }),
      );
    });

    function installFetch(
      handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
    ) {
      const requestedPaths: string[] = [];
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        requestedPaths.push(url.pathname);
        if (
          url.pathname === "/api/fleet-partner/supply-submissions" ||
          url.pathname === "/api/fleet-partner/readiness"
        ) {
          throw new Error(`Forbidden list/readiness request: ${url.pathname}`);
        }
        return handler(url, init);
      });
      vi.stubGlobal("fetch", fetchMock);
      return { requestedPaths, fetchMock };
    }

    it("loads driver renewal detail via single-item endpoint with zero list or readiness calls", async () => {
      const detail = makeLiveDriverDetail();
      const { requestedPaths } = installFetch((url, init) => {
        if (url.pathname === "/api/auth/session") {
          return makeSessionResponse();
        }
        if (
          url.pathname ===
          `/api/fleet-partner/supply-submissions/${DRIVER_SUBMISSION_ID}`
        ) {
          expect(new Headers(init?.headers).get("x-fleet-partner-id")).toBe(
            TEST_FLEET_ID,
          );
          return Response.json({ status: "ok", data: detail }, { status: 200 });
        }
        throw new Error(`Unexpected path: ${url.pathname}`);
      });

      const result = await loadSupplySubmissionDetail(DRIVER_SUBMISSION_ID);

      expect(result).toEqual({ detail, source: "live" });
      expect(requestedPaths).toEqual([
        "/api/auth/session",
        `/api/fleet-partner/supply-submissions/${DRIVER_SUBMISSION_ID}`,
      ]);
    });

    it("loads vehicle renewal detail via single-item endpoint with zero list or readiness calls", async () => {
      const detail = makeLiveVehicleDetail();
      const { requestedPaths } = installFetch((url, init) => {
        if (url.pathname === "/api/auth/session") {
          return makeSessionResponse();
        }
        if (
          url.pathname ===
          `/api/fleet-partner/supply-submissions/${VEHICLE_SUBMISSION_ID}`
        ) {
          expect(new Headers(init?.headers).get("x-fleet-partner-id")).toBe(
            TEST_FLEET_ID,
          );
          return Response.json({ status: "ok", data: detail }, { status: 200 });
        }
        throw new Error(`Unexpected path: ${url.pathname}`);
      });

      const result = await loadSupplySubmissionDetail(VEHICLE_SUBMISSION_ID);

      expect(result).toEqual({ detail, source: "live" });
      expect(requestedPaths).toEqual([
        "/api/auth/session",
        `/api/fleet-partner/supply-submissions/${VEHICLE_SUBMISSION_ID}`,
      ]);
    });

    it.each([
      "sub_s38",
      TRUNCATED_SUBMISSION_ID,
      "not-a-uuid",
      `${DRIVER_SUBMISSION_ID} `,
    ])(
      "returns null for non-UUID submission id %j with zero single-item API calls",
      async (badId) => {
        const { requestedPaths } = installFetch((url) => {
          if (url.pathname === "/api/auth/session") return makeSessionResponse();
          throw new Error(`Unexpected path for non-UUID id: ${url.pathname}`);
        });

        await expect(loadSupplySubmissionDetail(badId)).resolves.toBeNull();
        expect(requestedPaths).toEqual(["/api/auth/session"]);
      },
    );

    it("returns null on 404 NOT_FOUND for a valid UUID", async () => {
      const { requestedPaths } = installFetch((url) => {
        if (url.pathname === "/api/auth/session") return makeSessionResponse();
        if (
          url.pathname ===
          `/api/fleet-partner/supply-submissions/${MISSING_SUBMISSION_ID}`
        ) {
          return errorResponse(
            404,
            "NOT_FOUND",
            "The supply submission could not be found.",
          );
        }
        throw new Error(`Unexpected path: ${url.pathname}`);
      });

      await expect(
        loadSupplySubmissionDetail(MISSING_SUBMISSION_ID),
      ).resolves.toBeNull();
      expect(requestedPaths).toEqual([
        "/api/auth/session",
        `/api/fleet-partner/supply-submissions/${MISSING_SUBMISSION_ID}`,
      ]);
    });

    it("returns null on cross-fleet 403 FLEET_SCOPE_DENIED without leaking demo data", async () => {
      const { requestedPaths } = installFetch((url) => {
        if (url.pathname === "/api/auth/session") return makeSessionResponse();
        return errorResponse(
          403,
          "FLEET_SCOPE_DENIED",
          "The supply submission is outside the fleet partner scope.",
        );
      });

      await expect(
        loadSupplySubmissionDetail(OTHER_FLEET_SUBMISSION_ID),
      ).resolves.toBeNull();
      expect(requestedPaths).toEqual([
        "/api/auth/session",
        `/api/fleet-partner/supply-submissions/${OTHER_FLEET_SUBMISSION_ID}`,
      ]);
    });

    it("returns null when response payload fleetPartnerId mismatches caller scope", async () => {
      const mismatched = makeLiveDriverDetail("fleet-other-999");
      installFetch((url) => {
        if (url.pathname === "/api/auth/session") return makeSessionResponse();
        return Response.json(
          { status: "ok", data: mismatched },
          { status: 200 },
        );
      });

      await expect(
        loadSupplySubmissionDetail(DRIVER_SUBMISSION_ID),
      ).resolves.toBeNull();
    });

    it("rethrows non-scope 403 from session authority even without auth-required flag", async () => {
      vi.stubEnv("DRTS_FLEET_PORTAL_AUTH_REQUIRED", "");
      installFetch(() =>
        Response.json(
          {
            status: "ok",
            data: {
              active: true,
              identity: {
                realm: "tenant",
                actorType: "tenant_user",
                actorId: "tenant-1",
                scopes: [],
              },
            },
          },
          { status: 200 },
        ),
      );

      await expect(
        loadSupplySubmissionDetail(DRIVER_SUBMISSION_ID),
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "FLEET_PARTNER_AUTHORITY_REQUIRED",
      });
    });

    it("rethrows non-scope 403 from detail endpoint", async () => {
      const { requestedPaths } = installFetch((url) => {
        if (url.pathname === "/api/auth/session") return makeSessionResponse();
        return errorResponse(403, "AUTH_SCOPE_DENIED", "Missing fleet scope.");
      });

      await expect(
        loadSupplySubmissionDetail(DRIVER_SUBMISSION_ID),
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AUTH_SCOPE_DENIED",
      });
      expect(requestedPaths).toEqual([
        "/api/auth/session",
        `/api/fleet-partner/supply-submissions/${DRIVER_SUBMISSION_ID}`,
      ]);
    });

    it.each([500, 503])(
      "rethrows live %i detail errors instead of returning fallback or 404",
      async (status) => {
        const { requestedPaths } = installFetch((url) => {
          if (url.pathname === "/api/auth/session") return makeSessionResponse();
          return errorResponse(
            status,
            "INTERNAL_ERROR",
            `Upstream failure ${status}`,
          );
        });

        await expect(
          loadSupplySubmissionDetail(DRIVER_SUBMISSION_ID),
        ).rejects.toMatchObject({
          statusCode: status,
          code: "INTERNAL_ERROR",
        });
        expect(requestedPaths).toEqual([
          "/api/auth/session",
          `/api/fleet-partner/supply-submissions/${DRIVER_SUBMISSION_ID}`,
        ]);
      },
    );

    it("redirects to /login when session authority returns 401", async () => {
      installFetch(() =>
        errorResponse(401, "JWT_INVALID", "Bearer token is invalid."),
      );

      expect(
        await expectLoginRedirect(
          loadSupplySubmissionDetail(DRIVER_SUBMISSION_ID),
        ),
      ).toBe(
        `/login?redirect_uri=%2Fsupply%2Fsubmissions%2F${DRIVER_SUBMISSION_ID}&session=expired`,
      );
    });

    it.each(["sub_s38", TRUNCATED_SUBMISSION_ID])(
      "redirects to /login on expired session even for non-UUID submission id %s",
      async (badId) => {
        vi.mocked(headers).mockResolvedValue(
          new Headers({
            cookie: "drts_session=expired-token",
            "x-drts-fleet-pathname": `/supply/submissions/${badId}`,
          }),
        );
        const { requestedPaths } = installFetch(() =>
          errorResponse(401, "JWT_INVALID", "Bearer token is invalid."),
        );

        expect(
          await expectLoginRedirect(loadSupplySubmissionDetail(badId)),
        ).toBe(
          `/login?redirect_uri=${encodeURIComponent(`/supply/submissions/${badId}`)}&session=expired`,
        );
        expect(requestedPaths).toEqual(["/api/auth/session"]);
      },
    );

    it("redirects to /login when detail endpoint returns 401 mid-request", async () => {
      installFetch((url) => {
        if (url.pathname === "/api/auth/session") return makeSessionResponse();
        return errorResponse(401, "JWT_INVALID", "Session revoked.");
      });

      expect(
        await expectLoginRedirect(
          loadSupplySubmissionDetail(DRIVER_SUBMISSION_ID),
        ),
      ).toBe(
        `/login?redirect_uri=%2Fsupply%2Fsubmissions%2F${DRIVER_SUBMISSION_ID}&session=expired`,
      );
    });

    it("rethrows missing fleet scope configuration", async () => {
      vi.stubEnv("DRTS_FLEET_PARTNER_ID", "");
      installFetch(() => makeSessionResponse());

      await expect(
        loadSupplySubmissionDetail(DRIVER_SUBMISSION_ID),
      ).rejects.toThrow("Missing fleet scope configuration");
    });

    it("redirects to /login when DRTS_FLEET_PORTAL_AUTH_REQUIRED is true and session is missing even for demo ID", async () => {
      vi.mocked(headers).mockResolvedValue(new Headers());
      installFetch(() => {
        throw new Error("Should not call fetch without session");
      });

      expect(
        await expectLoginRedirect(loadSupplySubmissionDetail("sub_s38")),
      ).toBe("/login?redirect_uri=%2F&session=expired");
    });
  });
});
