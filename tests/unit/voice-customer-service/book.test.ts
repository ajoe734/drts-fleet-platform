import { describe, expect, it } from "vitest";
import { PassengerBookingService } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.service";

// The passenger order-ownership guard is a production service regression.
// Booking tool behavior now runs through formal-domain-regression.test.ts and
// the existing R03 qualification / confirmation transaction integration suites.
describe("VCS-BOOK-001: existing passenger-app booking transaction regression", () => {
  it("never looks up a voice order id as a passenger ride owner (no shared id space)", async () => {
    const service = new PassengerBookingService(
      {
        async getBookingHistoryOwner() {
          throw new Error(
            "must not be called: the UUID-shape guard must reject a voice order id first",
          );
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      {} as never,
    );

    await expect(
      service.assertRideOwner("passenger-1", "voice-cmd_abc123def456"),
    ).rejects.toMatchObject({ code: "PASSENGER_RIDE_NOT_FOUND" });
  });
});
