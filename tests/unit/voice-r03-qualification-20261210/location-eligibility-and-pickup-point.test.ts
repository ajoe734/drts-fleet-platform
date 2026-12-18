import { describe, expect, it, vi } from "vitest";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";

// Supplemental adapter checks. The actual SQL and complete tool path run in
// r03-qualification.integration.test.ts against PostgreSQL on hosted CI.
function harness(overrides: Record<string, unknown> = {}) {
  const row = {
    resolved_location: {
      address: { address: "台北", lat: 25.04, lng: 121.52 },
    },
    pickup_plan: { pickupPointRef: "server-point" },
    operational_status: "eligible",
    expires_at: new Date(Date.now() + 60_000),
    ...overrides,
  };
  const query = vi.fn(async () => ({ rows: [row] }));
  const repository = new VoiceBookingRepository({
    isEnabled: () => true,
    query,
  } as never);
  return { repository, query };
}

describe("R03 resolved-location repository evidence", () => {
  it.each(["needs_input", "ineligible", null, undefined])(
    "does not expose %s as a bookable location",
    async (operational_status) => {
      const { repository } = harness({ operational_status });
      expect(
        await repository.findResolvedLocationByRef("session", "loc"),
      ).toBeNull();
    },
  );
  it.each([null, "invalid", new Date(Date.now() - 1000)])(
    "rejects missing/invalid/expired task expiry %s",
    async (expires_at) => {
      const { repository } = harness({ expires_at });
      expect(
        await repository.findResolvedLocationByRef("session", "loc"),
      ).toBeNull();
    },
  );
  it("returns eligible server evidence and uses the supplied confirmation executor", async () => {
    const { repository, query } = harness();
    const tx = { query };
    const location = await repository.findResolvedLocationByRef(
      "session",
      "loc",
      tx as never,
    );
    expect(location).toMatchObject({
      operationalStatus: "eligible",
      pickupPlan: { pickupPointRef: "server-point" },
    });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("FROM voice.location_task"),
      ["session", "loc"],
    );
  });
});
