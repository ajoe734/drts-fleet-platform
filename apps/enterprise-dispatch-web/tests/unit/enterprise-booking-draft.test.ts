import { describe, expect, it } from "vitest";
import {
  buildEnterpriseBookingCommand,
  createEnterpriseBookingDraft,
  buildEnterpriseBookingPreviewCommand,
  buildEnterpriseBookingUpdateCommand,
  createEnterpriseBookingDraftFromRecord,
  formatDefaultPlacard,
  parseEnterpriseBookingDraft,
  serializeEnterpriseBookingDraft,
} from "@/lib/enterprise-booking-draft";
import { enterpriseDispatchBookingRecord } from "../fixtures/dispatch-booking-fixture";

describe("enterprise booking draft", () => {
  it("starts new bookings in a future editable window", () => {
    const draft = createEnterpriseBookingDraft(
      "zh",
      new Date("2026-08-15T00:00:00.000Z"),
    );

    expect(draft.reservationDate).toBe("2026-08-17");
    expect(draft.reservationTime).toBe("10:00");
  });

  it("round-trips editable draft values through review query params", () => {
    const initial = {
      ...createEnterpriseBookingDraft("zh"),
      passenger: "訪客 · Ito Aki",
      pickup: "台北總部",
      dropoff: "桃園機場 T1",
      reservationDate: "2026-08-12",
      reservationTime: "09:40",
      costCenterCode: "CC-OPS-03",
      costCenterLabel: "CC-OPS-03 · 營運部 · 客戶支援",
      vehicle: "van" as const,
    };

    const parsed = parseEnterpriseBookingDraft(
      Object.fromEntries(serializeEnterpriseBookingDraft(initial)),
      "zh",
    );

    expect(parsed).toEqual(initial);
  });

  it("preserves cleared optional fields through review query params", () => {
    const initial = {
      ...createEnterpriseBookingDraft("zh"),
      notes: "",
      flight: "",
      terminal: "",
      luggageCount: "",
    };

    const parsed = parseEnterpriseBookingDraft(
      Object.fromEntries(serializeEnterpriseBookingDraft(initial)),
      "zh",
    );

    expect(parsed).toEqual(initial);
  });

  it("leaves an authored note containing a non-trailing placard phrase intact", () => {
    const booking = {
      ...enterpriseDispatchBookingRecord,
      notes: "Please ask for 需舉牌「Guest」 at the desk.",
    };
    const draft = createEnterpriseBookingDraftFromRecord(booking, {
      separatePlacard: true,
    });
    expect(draft.notes).toBe(booking.notes);
    expect(draft.placard).toBe(formatDefaultPlacard(booking.passenger.name));
    expect(
      buildEnterpriseBookingUpdateCommand(draft, undefined, {
        originalBooking: booking,
      }),
    ).toEqual({});
  });

  it("retains a recorded placard on a notes-only edit when it matches today's default", () => {
    const placard = formatDefaultPlacard(
      enterpriseDispatchBookingRecord.passenger.name,
    );
    const instruction = `需舉牌「${placard}」`;
    const booking = { ...enterpriseDispatchBookingRecord, notes: instruction };
    const draft = createEnterpriseBookingDraftFromRecord(booking, {
      separatePlacard: true,
    });
    expect(draft.notes).toBe("");
    expect(
      buildEnterpriseBookingUpdateCommand(draft, undefined, {
        originalBooking: booking,
      }),
    ).toEqual({});
    expect(
      buildEnterpriseBookingUpdateCommand(
        { ...draft, notes: "New meeting point" },
        undefined,
        {
          originalBooking: booking,
        },
      ),
    ).toEqual({ notes: `New meeting point · ${instruction}` });
  });

  it("sends tenant master references and the real pickup window for the live quote", () => {
    const draft = {
      ...createEnterpriseBookingDraft("zh"),
      pickup: "桃園機場 T1",
      pickupAddressId: "pickup-master",
      dropoff: "新竹科學園區",
      passengerId: "passenger-master",
      reservationDate: "2099-01-05",
      reservationTime: "10:00",
      vehicle: "van" as const,
      notes: "private rider notes",
    };

    const command = buildEnterpriseBookingPreviewCommand(draft);
    expect(command).toMatchObject({
      pickupAddressId: "pickup-master",
      passengerId: "passenger-master",
      reservationWindowStart: "2099-01-05T02:00:00.000Z",
      reservationWindowEnd: "2099-01-05T02:30:00.000Z",
      vehiclePreference: "van",
    });
    expect(command).not.toHaveProperty("quotedFare");
    expect(command).not.toHaveProperty("signoffRequired");
    expect(command).not.toHaveProperty("notes");
  });

  it("maps the live draft to a tenant booking command without fixture helpers", () => {
    const command = buildEnterpriseBookingCommand(
      {
        ...createEnterpriseBookingDraft("en"),
        passengerMode: "self",
        bookedBy: "Alex Booker",
        passenger: "ignored passenger",
        reservationDate: "2026-08-14",
        reservationTime: "07:15",
        costCenterCode: "CC-PRD-07",
        onsiteContactPhone: "+886900000123",
        notes: "Meet at lobby",
        flight: "",
        terminal: "",
        luggageCount: "",
      },
      new Date("2026-08-08T00:00:00.000Z"),
    );

    expect(command).toEqual(
      expect.objectContaining({
        businessDispatchSubtype: "enterprise_dispatch",
        costCenter: "CC-PRD-07",
        passenger: expect.objectContaining({
          name: "Alex Booker",
          phone: "+886900000123",
        }),
        onsiteContact: expect.objectContaining({
          name: "Alex Booker",
          phone: "+886900000123",
        }),
        notes: "Meet at lobby",
      }),
    );
    expect(command).toHaveProperty("bookedBy", {
      name: "Alex Booker",
      email: "enterprise-dispatch-web@drts.local",
    });
    expect(command).not.toHaveProperty("flightNo");
    expect(command).not.toHaveProperty("terminal");
    expect(command).not.toHaveProperty("luggageCount");
    expect(command.reservationWindowStart).toBe("2026-08-13T23:15:00.000Z");
    expect(command.reservationWindowEnd).toBe("2026-08-13T23:45:00.000Z");
  });
});
