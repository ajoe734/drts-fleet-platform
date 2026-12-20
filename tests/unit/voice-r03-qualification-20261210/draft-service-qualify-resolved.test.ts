import { describe, expect, it, vi } from "vitest";
import {
  VoiceBookingDraftService,
  type QualifyResolvedVoiceBookingCommand,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";

const SID = "33333333-3333-4333-8333-333333333333";
const SCOPE_ID = "44444444-4444-4444-8444-444444444444";

function makeResolvedLocation(
  overrides: Partial<Record<string, unknown>> = {},
) {
  return {
    rawText: "台北車站",
    selectedCandidateId: "cand_1",
    entranceId: null,
    address: {
      address: "台北車站",
      lat: 25.0478,
      lng: 121.5171,
      normalizedAddress: "台北車站",
      resolvedAt: new Date().toISOString(),
      coordinateSource: "provider_candidate" as const,
      geocodeConfidence: "exact" as const,
    },
    resolutionVersion: "provider:now",
    validUntil: new Date(Date.now() + 110_000).toISOString(),
    ...overrides,
  };
}

/** VOICE-R03-QUALIFICATION-REQUALIFY-20261210: verifies the extracted
 * `qualifyResolved` core (shared by `qualify()` and, per the task, any
 * confirmation-effect caller that already holds resolved location
 * evidence) actually enforces live scope version / runtime mapping /
 * product listing / product preference / session+scope freshness instead
 * of the hardcoded `scopeVersion: 1`/`runtimeProfileCode: "ordinary_taxi"`
 * the R03 finding describes. */
describe("VoiceBookingDraftService.qualify/qualifyResolved (VOICE-R03-QUALIFICATION-REQUALIFY-20261210)", () => {
  function makeDeps(options?: {
    scopeVersion?: number;
    operatingAuthorizationId?: string | null;
    secondScopeVersion?: number;
  }) {
    let scopeCallCount = 0;
    const session = {
      voiceSessionId: SID,
      resourceScopeId: SCOPE_ID,
      controlOwner: "ai",
      dialogState: "active",
      sessionVersion: 1,
      inputEpoch: 1,
    };
    const repository = {
      findSessionById: vi.fn(async () => ({ ...session })),
      findResourceScopeById: vi.fn(async () => {
        scopeCallCount += 1;
        const isSecondCall = scopeCallCount === 2;
        return {
          scopeId: SCOPE_ID,
          status: "active",
          version:
            isSecondCall && options?.secondScopeVersion !== undefined
              ? options.secondScopeVersion
              : (options?.scopeVersion ?? 5),
          runtimeMapping: {
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
            ...(options?.operatingAuthorizationId !== undefined
              ? { operatingAuthorizationId: options.operatingAuthorizationId }
              : {}),
          },
        };
      }),
    };
    const locations = {
      resolve: vi.fn(async () => makeResolvedLocation()),
    };
    const areas = {
      evaluate: vi.fn(() => ({
        decision: "serviceable" as const,
        serviceProductType: "taxi_realtime" as const,
        evaluatedAt: new Date().toISOString(),
        stops: [
          {
            kind: "pickup" as const,
            location: { lat: 25.04, lng: 121.51 },
            serviceAreaCodes: [],
            policyCodes: [],
            geometryVersionRefs: [],
            decision: "serviceable" as const,
            reasonCodes: [],
            reasonMessages: [],
          },
          {
            kind: "dropoff" as const,
            location: { lat: 25.03, lng: 121.52 },
            serviceAreaCodes: [],
            policyCodes: [],
            geometryVersionRefs: [],
            decision: "serviceable" as const,
            reasonCodes: [],
            reasonMessages: [],
          },
        ],
        serviceAreaCodes: [],
        geometryVersionRefs: [],
        reasonCodes: [],
        reasonMessages: [],
      })),
    };
    const products = {
      prepareRuntimeProfileServiceProduct: vi.fn(async () => undefined),
      getRuntimeServiceProductByType: vi.fn((type: string) => ({
        active: true,
        timing: type === "taxi_reservation" ? "reservation" : "realtime",
        updatedAt: "2026-01-01T00:00:00.000Z",
      })),
      assertRuntimeProfileServiceProductActive: vi.fn(() => ({
        updatedAt: "2026-01-01T00:00:00.000Z",
      })),
    };
    return {
      repository,
      locations,
      areas,
      products,
      service: new VoiceBookingDraftService(
        repository as never,
        locations as never,
        areas as never,
        products as never,
      ),
    };
  }

  const baseRequirements = {
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard" as const,
    requiredCapabilities: [],
    bookerContact: { name: "Voice Caller", phone: "0912345678" },
    passengerContact: { name: "Voice Caller", phone: "0912345678" },
    driverContactRole: "passenger" as const,
  };

  it("qualify() reflects the live scope version instead of a hardcoded scopeVersion/runtimeProfileCode", async () => {
    const { service } = makeDeps({ scopeVersion: 7 });
    const result = await service.qualify(SID, {
      pickup: { rawText: "台北車站", candidateId: "cand_1" },
      dropoff: { rawText: "信義區", candidateId: "cand_2" },
      timingMode: "on_demand",
      requestedAt: new Date().toISOString(),
      timeZone: "Asia/Taipei",
      requirements: baseRequirements,
    });
    expect(result.bookingQualification.scopeVersion).toBe(7);
    expect(result.bookingQualification.runtimeProfileCode).toBe(
      "ordinary_taxi",
    );
    expect(result.bookingQualification.serviceProductCode).toBe(
      "taxi_realtime",
    );
  });

  it("qualifyResolved() is the same core qualify() delegates to, given already-resolved locations", async () => {
    const { service } = makeDeps({ scopeVersion: 3 });
    const command: QualifyResolvedVoiceBookingCommand = {
      pickup: makeResolvedLocation(),
      dropoff: makeResolvedLocation({ rawText: "信義區" }),
      timingMode: "on_demand",
      requestedAt: new Date().toISOString(),
      timeZone: "Asia/Taipei",
      requirements: baseRequirements,
    };
    const result = await service.qualifyResolved(SID, command);
    expect(result.bookingQualification.scopeVersion).toBe(3);
  });

  it("rejects a multi-fleet scope (operatingAuthorizationId set) with VOICE_PRODUCT_HANDOFF_REQUIRED instead of booking ordinary_taxi", async () => {
    const { service } = makeDeps({ operatingAuthorizationId: "auth_multi_1" });
    await expect(
      service.qualify(SID, {
        pickup: { rawText: "台北車站", candidateId: "cand_1" },
        dropoff: { rawText: "信義區", candidateId: "cand_2" },
        timingMode: "on_demand",
        requestedAt: new Date().toISOString(),
        timeZone: "Asia/Taipei",
        requirements: baseRequirements,
      }),
    ).rejects.toMatchObject({ code: "VOICE_PRODUCT_HANDOFF_REQUIRED" });
  });

  it("rejects when the scope version changes between the initial check and the freshness recheck (VOICE_QUALIFICATION_STALE)", async () => {
    const { service } = makeDeps({
      scopeVersion: 1,
      secondScopeVersion: 2,
    });
    await expect(
      service.qualify(SID, {
        pickup: { rawText: "台北車站", candidateId: "cand_1" },
        dropoff: { rawText: "信義區", candidateId: "cand_2" },
        timingMode: "on_demand",
        requestedAt: new Date().toISOString(),
        timeZone: "Asia/Taipei",
        requirements: baseRequirements,
      }),
    ).rejects.toMatchObject({ code: "VOICE_QUALIFICATION_STALE" });
  });

  it("ignores product_preference matching the ordinary_taxi family", async () => {
    const { service } = makeDeps({ scopeVersion: 4 });
    const result = await service.qualify(SID, {
      pickup: { rawText: "台北車站", candidateId: "cand_1" },
      dropoff: { rawText: "信義區", candidateId: "cand_2" },
      timingMode: "on_demand",
      requestedAt: new Date().toISOString(),
      timeZone: "Asia/Taipei",
      requirements: baseRequirements,
      productPreference: "taxi_realtime",
    });
    expect(result.bookingQualification.scopeVersion).toBe(4);
  });

  it("rejects a product_preference this runtime does not serve instead of silently booking ordinary_taxi (product_preference no longer ignored)", async () => {
    const { service } = makeDeps({ scopeVersion: 4 });
    await expect(
      service.qualify(SID, {
        pickup: { rawText: "台北車站", candidateId: "cand_1" },
        dropoff: { rawText: "信義區", candidateId: "cand_2" },
        timingMode: "on_demand",
        requestedAt: new Date().toISOString(),
        timeZone: "Asia/Taipei",
        requirements: baseRequirements,
        productPreference: "enterprise_dispatch",
      }),
    ).rejects.toMatchObject({ code: "VOICE_PRODUCT_HANDOFF_REQUIRED" });
  });

  it("rejects incomplete resolved location evidence before issuing a qualification", async () => {
    const { service } = makeDeps();
    const pickup = makeResolvedLocation();
    pickup.address.lat = NaN;
    await expect(
      service.qualifyResolved(SID, {
        pickup,
        dropoff: makeResolvedLocation(),
        timingMode: "on_demand",
        requestedAt: new Date().toISOString(),
        timeZone: "Asia/Taipei",
        requirements: baseRequirements,
      }),
    ).rejects.toMatchObject({ code: "LOCATION_AMBIGUOUS" });
  });

  it("rejects expired resolved evidence instead of issuing a stale snapshot", async () => {
    const { service } = makeDeps();
    await expect(
      service.qualifyResolved(SID, {
        pickup: makeResolvedLocation({
          validUntil: new Date(Date.now() - 1000).toISOString(),
        }),
        dropoff: makeResolvedLocation(),
        timingMode: "on_demand",
        requestedAt: new Date().toISOString(),
        timeZone: "Asia/Taipei",
        requirements: baseRequirements,
      }),
    ).rejects.toMatchObject({ code: "VOICE_QUALIFICATION_STALE" });
  });

  it.each(["sessionVersion", "inputEpoch"] as const)(
    "rejects a concurrent session %s change during qualification",
    async (field) => {
      const { service, repository } = makeDeps();
      const session = await repository.findSessionById();
      repository.findSessionById
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce({ ...session, [field]: session[field] + 1 });
      await expect(
        service.qualifyResolved(SID, {
          pickup: makeResolvedLocation(),
          dropoff: makeResolvedLocation(),
          timingMode: "on_demand",
          requestedAt: new Date().toISOString(),
          timeZone: "Asia/Taipei",
          requirements: baseRequirements,
        }),
      ).rejects.toMatchObject({ code: "VOICE_QUALIFICATION_STALE" });
    },
  );
});
