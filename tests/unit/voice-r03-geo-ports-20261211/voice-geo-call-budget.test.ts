import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  GeoCallScope,
  withGeoCallScope,
} from "../../../apps/api/src/modules/geo/geo.provider";
import { GoogleGeoProvider } from "../../../apps/api/src/modules/geo/google-geo.provider";
import { VoiceGeoCallBudget } from "../../../apps/api/src/modules/voice-booking/voice-geo-call-budget";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";

function gatewayContext(): ConstructorParameters<typeof VoiceGeoCallBudget>[1] {
  return {
    claims: {
      iss: "test",
      aud: "voice-tool-gateway",
      servicePrincipalId: "test",
      exp: Math.floor(Date.now() / 1000) + 60,
      voiceSessionId: randomUUID(),
      resourceScopeId: randomUUID(),
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["address_resolve"],
    },
    verifiedCallScope: {
      lineBindingId: randomUUID(),
      resourceScope: { brandId: "test", runtimeMapping: {} },
    },
  };
}

describe("R03 voice geo reservation boundary", () => {
  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "does not start a transaction for an invalid amount or limit (%s)",
    async (value) => {
      const sessions = new VoiceSessionRepository();
      const transactions = vi.spyOn(sessions, "withTransaction");
      const budget = new VoiceGeoCallBudget(sessions, gatewayContext());
      expect(await budget.reserveGoogleDestinations(value, 3)).toBe(0);
      expect(await budget.reserveGoogleDestinations(1, value)).toBe(0);
      expect(transactions).not.toHaveBeenCalled();
    },
  );

  it("rejects missing gateway scope, unrelated capability and expired identity before storage", async () => {
    const sessions = new VoiceSessionRepository();
    const transactions = vi.spyOn(sessions, "withTransaction");
    const context = gatewayContext();
    const { claims } = context;
    for (const invalid of [
      { ...context, verifiedCallScope: null },
      { ...context, claims: { ...claims, scopes: [] } },
      { ...context, claims: { ...claims, exp: 1 } },
    ]) {
      const budget = new VoiceGeoCallBudget(sessions, invalid);
      expect(await budget.reserveGoogleDestinations(1, 3)).toBe(0);
    }
    expect(transactions).not.toHaveBeenCalled();
  });

  it("keeps search and resolve geocodes without falling back to local credit when storage is unavailable", async () => {
    // A real disabled repository rejects withTransaction. Only HTTP is replaced.
    const sessions = new VoiceSessionRepository();
    const transactions = vi.spyOn(sessions, "withTransaction");
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        status: "OK",
        results: [
          {
            place_id: "test",
            formatted_address: "測試大樓",
            types: ["premise"],
            geometry: { location: { lat: 25, lng: 121 } },
          },
        ],
      }),
    );
    const provider = new GoogleGeoProvider(fetcher, {
      GOOGLE_MAPS_GEOCODING_API_KEY: "synthetic",
      GOOGLE_MAPS_DESTINATIONS_ENABLED: "true",
    });
    const context = gatewayContext();
    const found = await withGeoCallScope(
      new GeoCallScope(new VoiceGeoCallBudget(sessions, context)),
      () => provider.search({ q: "測試大樓" }),
    );
    const resolved = await withGeoCallScope(
      new GeoCallScope(new VoiceGeoCallBudget(undefined, context)),
      () =>
        provider.resolve({ addressText: "測試大樓", surface: "callcenter" }),
    );
    expect(transactions).toHaveBeenCalledTimes(1);
    expect(found.candidates[0]).toMatchObject({
      placeId: "test",
      location: { lat: 25, lng: 121 },
    });
    expect(resolved.candidate).toEqual(found.candidates[0]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [url] of fetcher.mock.calls)
      expect(String(url)).toContain("/maps/api/geocode/json?");
  });
});
