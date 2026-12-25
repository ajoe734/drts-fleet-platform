import { describe, expect, it } from "vitest";
import { mapPassengerRideAuthorityToFixture } from "../../../apps/passenger-app-web/lib/ride/passenger-live";
import {
  getNativePassengerLocationPresentation,
  mapNativePassengerRideAuthorityToFixture,
} from "../../../packages/passenger-client/src/ride/native-presentation";
import { authority, NOW, tracking } from "./fixture";

for (const [platform, project] of [
  ["Web", mapPassengerRideAuthorityToFixture],
  ["Native", mapNativePassengerRideAuthorityToFixture],
] as const) {
  describe(`${platform} current assigned Driver tracking`, () => {
    it("uses the latest location and pickup ETA while preserving the original assignment", () => {
      const view = Object.assign(authority("assigned"), {
        tracking: tracking(),
      });
      const original = structuredClone(view);
      const fixture = project(view, view.order.orderId);
      expect(fixture.mapState).toBe("fresh");
      expect(fixture.etaMain).toBe("預計 3 分鐘抵達");
      expect(fixture).toHaveProperty("tracking", view.tracking);
      expect(view).toEqual(original);
      expect(view.assignment!.eta.locationFreshness).toBe("missing");
    });

    it("marks an old actual position stale even if the assignment snapshot says fresh", () => {
      const view = Object.assign(authority("assigned"), {
        tracking: {
          ...tracking(),
          locationFreshness: "stale",
          pickupEta: null,
        },
      });
      view.assignment!.eta.locationFreshness = "fresh";
      const fixture = project(view, view.order.orderId);
      expect(fixture.mapState).toBe("stale");
      expect(fixture.etaMain).toBeUndefined();
    });

    it("does not reuse the old pickup promise when current location is missing", () => {
      const view = Object.assign(authority("assigned"), {
        tracking: {
          ...tracking(),
          locationFreshness: "missing",
          location: null,
          pickupEta: null,
        },
      });
      const fixture = project(view, view.order.orderId);
      expect(fixture.mapState).toBe("missing");
      expect(fixture.etaMain).toBeUndefined();
    });

    it("clears tracking and pickup ETA on cancellation", () => {
      const view = Object.assign(authority("cancelled"), {
        tracking: tracking(),
      });
      const fixture = project(view, view.order.orderId);
      expect(fixture.mapState).toBe("missing");
      expect(fixture.etaMain).toBeUndefined();
      expect(fixture).toHaveProperty("tracking", null);
    });
  });
}

it("Native ages actual GPS time rather than assignment time or stream receipt time", () => {
  const view = Object.assign(authority("assigned"), { tracking: tracking() });
  const fixture = mapNativePassengerRideAuthorityToFixture(
    view,
    view.order.orderId,
  );
  expect(
    getNativePassengerLocationPresentation(fixture, NOW, "connected"),
  ).toEqual({
    state: "fresh",
    calculatedAtMs: NOW - 5000,
    elapsedSeconds: 5,
  });
  expect(
    getNativePassengerLocationPresentation(fixture, NOW + 60000, "connected")
      .state,
  ).toBe("stale");
  expect(
    getNativePassengerLocationPresentation(fixture, NOW, "disconnected").state,
  ).toBe("stale");
});

import { vi } from "vitest";
import type {
  MultiTaxiElectronicReceipt,
  PassengerRideAuthorityView,
} from "@drts/contracts";
import type { PassengerLocale } from "../../../apps/passenger-app-web/lib/locale-config";
import {
  mapPassengerCertificate,
  createFareQuoteAnomalyFixture,
  retainFixtureQuoteAnomaly,
  subscribePassengerRideAuthority,
} from "../../../apps/passenger-app-web/lib/ride/passenger-live";
import { bookedQuote } from "../pax-booked-fare-preservation-20261017/fixture";

function localeReceipt(): MultiTaxiElectronicReceipt {
  return {
    receiptId: "LOCALE-RECEIPT-ID",
    orderId: "ETA-ORDER",
    receiptNo: "LOCALE-RECEIPT-NO",
    amountMinor: 123456,
    currency: "TWD",
    issuedAt: "2026-07-20T16:11:00Z",
    record: {
      plateNo: "KEEP-PLATE-001",
      pickupAt: "2026-07-20T15:50:00Z",
      dropoffAt: "2026-07-20T16:10:00Z",
      travelDurationSeconds: 1200,
      routeSummary: "保留起點 → 保留終點",
      distanceMeters: 6400,
      tollMinor: 1200,
      consumerServicePhone: "02-2944-0985",
      authorityComplaintPhone: "1999",
      htmlUrl: "/keep-html/LOCALE-RECEIPT-ID",
      pdfUrl: "/keep-pdf/LOCALE-RECEIPT-ID",
      e04Snapshot: {
        fleetOperatorName: "保留業者",
        driverSurname: "陳",
        driverRegistrationMasked: "KEEP-MASK-001",
        paymentMethodDisplay: "保留支付方式",
        fareBreakdown: {
          startMinor: 8500,
          distanceMinor: 110000,
          delayMinor: 456,
          nightMinor: 3300,
        },
      },
    },
  };
}

describe("Web live ride optional presentation locale", () => {
  it("keeps the default Chinese projection identical to explicit Chinese across original lifecycle states", () => {
    const states: PassengerRideAuthorityView["order"]["status"][] = [
      "created",
      "preassigned",
      "assigned",
      "driver_accepted",
      "enroute_pickup",
      "arrived_pickup",
      "on_trip",
      "completed",
      "cancelled",
      "redispatch_required",
      "dispatch_timeout",
      "exception_hold",
    ];
    for (const status of states) {
      const view = authority(status);
      const before = structuredClone(view);
      expect(mapPassengerRideAuthorityToFixture(view, "KEEP-TOKEN")).toEqual(
        mapPassengerRideAuthorityToFixture(
          view,
          "KEEP-TOKEN",
          "ride",
          undefined,
          "zh-TW",
        ),
      );
      expect(view).toEqual(before);
    }
  });

  it("translates current pickup ETA, route and money without changing authority, identity or decisions", () => {
    const view = Object.assign(authority("assigned"), { tracking: tracking() });
    const before = structuredClone(view);
    const zh = mapPassengerRideAuthorityToFixture(view, "KEEP-TOKEN");
    const en = mapPassengerRideAuthorityToFixture(
      view,
      "KEEP-TOKEN",
      "ride",
      undefined,
      "en-US",
    );
    expect(en.etaMain).toBe("Arriving in 3 min");
    expect(en.etaSub).toContain("Arriving around");
    expect(en.requestedPickupText).toContain("Reservation time");
    expect(en.routeFareText).toBe("Payable NT$ 300");
    expect(en.routeDistanceKm).toBe("About 4.0 km");
    expect(en.routeDurationMinutes).toBe("About 15 min");
    for (const key of [
      "token",
      "orderNo",
      "screenId",
      "status",
      "mapState",
      "actionMode",
      "canCancel",
      "canRate",
      "canContact",
      "canReadReceipt",
      "assignment",
      "tracking",
      "driver",
    ] as const)
      expect(en[key]).toEqual(zh[key]);
    expect(view).toEqual(before);
  });

  it("keeps the booked quote amounts and missing/stale location rules in English", () => {
    const view = authority("dispatch_timeout");
    view.bookingQuote = structuredClone(bookedQuote);
    const before = structuredClone(view);
    const en = mapPassengerRideAuthorityToFixture(
      view,
      "KEEP-TOKEN",
      "ride",
      undefined,
      "en-US",
    );
    expect(en.routeFareText).toBe("Estimated NT$ 85–NT$ 125");
    expect(en.routeDistanceKm).toBe("About 4.2 km");
    expect(en.routeDurationMinutes).toBe("About 14 min");
    expect(en.assignment).toBeNull();
    expect(en.etaMain).toBeUndefined();
    expect(en.statusSubline).toContain("No driver has accepted");
    expect(view).toEqual(before);
    const stale = Object.assign(authority("assigned"), {
      tracking: { ...tracking(), locationFreshness: "stale", pickupEta: null },
    });
    expect(
      mapPassengerRideAuthorityToFixture(
        stale,
        "KEEP-TOKEN",
        "ride",
        undefined,
        "en-US",
      ).etaMain,
    ).toBeUndefined();
  });

  it("uses the same fresh assigned Driver route and refuses a stale on-trip arrival promise", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const view = authority("on_trip");
      view.order.dropoff = { ...view.order.dropoff, lat: 25.1, lng: 121.1 };
      view.tracking = {
        ...tracking(),
        pickupEta: null,
        dropoffRoute: {
          leg: "dropoff",
          source: "geo_route",
          provider: "TEST-PROVIDER",
          assignmentId: "ETA-ASSIGNMENT",
          assignmentVersion: 1,
          taskId: "KEEP-TASK-ID",
          origin: { lat: 25.013, lng: 121.464 },
          destination: { lat: 25.1, lng: 121.1 },
          locationRecordedAt: new Date(NOW - 5000).toISOString(),
          generatedAt: new Date(NOW).toISOString(),
          remainingDistanceMeters: 1750,
          remainingDurationSeconds: 300,
        },
      };
      const before = structuredClone(view);
      const en = mapPassengerRideAuthorityToFixture(
        view,
        "KEEP-TOKEN",
        "ride",
        undefined,
        "en-US",
      );
      expect(en.etaMain).toContain("Arriving at destination around");
      expect(en.etaSub).toContain("1.8 km remaining");
      expect(en.tracking).toEqual(view.tracking);
      expect(view).toEqual(before);
      vi.advanceTimersByTime(60001);
      expect(
        mapPassengerRideAuthorityToFixture(
          view,
          "KEEP-TOKEN",
          "ride",
          undefined,
          "en-US",
        ).etaMain,
      ).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("translates payment and rating prose while preserving canonical statuses and chips", () => {
    const view = authority("completed");
    view.payment = {
      status: "failed",
      amount: { amountMinor: 123456, currency: "TWD" },
    };
    const before = structuredClone(view);
    const zh = mapPassengerRideAuthorityToFixture(view, "KEEP-TOKEN");
    const en = mapPassengerRideAuthorityToFixture(
      view,
      "KEEP-TOKEN",
      "ride",
      undefined,
      "en-US",
    );
    expect(en.payment).toMatchObject({
      status: "failed",
      label: "Payment failed",
      amountText: "NT$ 1,235",
      tone: "danger",
    });
    expect(en.payment?.detail).toContain("will not retry");
    expect(en.ratingSummary?.chips).toEqual(zh.ratingSummary?.chips);
    expect(en.ratingSummary?.countText).toBe(
      "Thank you for riding. Please rate this service.",
    );
    expect(en.status).toBe(zh.status);
    expect(view).toEqual(before);
  });

  it("translates certificate rows and Taiwan midnight dates without changing source details or links", () => {
    const receipt = localeReceipt();
    const before = structuredClone(receipt);
    const zh = mapPassengerCertificate(receipt, true);
    const en = mapPassengerCertificate(receipt, true, "en-US");
    const rows = en.rows ?? [];
    const row = (label: string) => rows.find((item) => item.label === label);
    expect(en.state).toBe("available");
    expect(en.receiptNo).toBe(receipt.receiptNo);
    expect(en.htmlUrl).toBe(zh.htmlUrl);
    expect(en.pdfUrl).toBe(zh.pdfUrl);
    expect(row("Fleet / dispatch operator")?.value).toBe("保留業者");
    expect(row("Driver")).toMatchObject({
      value: "陳○○",
      secondary: "Driver registration KEEP-MASK-001",
    });
    expect(row("Pickup / drop-off time")?.value).toBe(
      "07/20/2026 23:50 / 07/21/2026 00:10",
    );
    expect(row("Pickup / drop-off locations")?.value).toBe(
      "保留起點 → 保留終點",
    );
    expect(row("Distance traveled")?.value).toBe("6.4 km");
    expect(row("Travel time")?.value).toBe("20 min");
    expect(row("Fare breakdown")?.items).toEqual([
      { label: "Base fare", value: "NT$ 85", mono: true },
      { label: "Distance fare", value: "NT$ 1,100", mono: true },
      { label: "Waiting time", value: "NT$ 5", mono: true },
      { label: "Night surcharge", value: "NT$ 33", mono: true },
    ]);
    expect(row("Total fare")?.value).toBe("NT$ 1,235");
    expect(row("Payment method")?.value).toBe("保留支付方式");
    expect(en.trip).toEqual({
      timeRangeText: "07/20/2026 23:50 – 07/21/2026 00:10",
      plateNo: "KEEP-PLATE-001",
      driverName: "陳○○",
      fareTotalText: "NT$ 1,235",
    });
    expect(receipt).toEqual(before);
  });

  it("keeps receipt pending and error states identical instead of inventing translated evidence", () => {
    const incomplete = localeReceipt();
    delete incomplete.record.e04Snapshot;
    for (const [receipt, canRead] of [
      [null, true],
      [localeReceipt(), false],
      [incomplete, true],
    ] as const)
      expect(mapPassengerCertificate(receipt, canRead, "en-US")).toEqual(
        mapPassengerCertificate(receipt, canRead),
      );
  });

  it("translates known fare-rule prose but preserves unknown API display text and anomaly codes", () => {
    const view = authority("assigned");
    if (!view.assignment) throw new Error("fixture requires assignment");
    view.assignment.routeFare.fareChangeRuleId =
      "multi_taxi_passenger_confirmation";
    expect(
      mapPassengerRideAuthorityToFixture(
        view,
        "KEEP-TOKEN",
        "ride",
        undefined,
        "en-US",
      ).routeFareHint,
    ).toBe("Any fare change will be explained and confirmed with you first.");
    view.assignment.routeFare.fareChangeRuleId = "UNKNOWN-RULE-ID";
    view.assignment.routeFare.fareChangeRuleDisplayText = "保留後端原文";
    const fixture = mapPassengerRideAuthorityToFixture(
      view,
      "KEEP-TOKEN",
      "ride",
      undefined,
      "en-US",
    );
    expect(fixture.routeFareHint).toBe("保留後端原文");
    const anomaly = retainFixtureQuoteAnomaly(
      fixture,
      "P5_QUOTE_OUT_OF_RANGE",
      "en-US",
    );
    expect(anomaly.screenId).toBe("A04");
    expect(anomaly.quoteAnomalyCode).toBe("P5_QUOTE_OUT_OF_RANGE");
    expect(anomaly.banner?.detail).toBe("p5_quote_out_of_range");
    expect(anomaly.routeFareText).toBe(
      "An official quote is currently unavailable",
    );
    expect(anomaly.assignment).toEqual(fixture.assignment);
    expect(
      createFareQuoteAnomalyFixture(
        "KEEP-TOKEN",
        "P5_QUOTE_OUT_OF_RANGE",
        "en-US",
      ).token,
    ).toBe("KEEP-TOKEN");
  });

  it("changes presentation locale without changing stream ownership, sequence fences or authority data", () => {
    class LocalEventSource {
      static current: LocalEventSource | undefined;
      static created = 0;
      listeners = new Map<string, (message: { data: string }) => void>();
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      closed = false;
      constructor(readonly url: string) {
        LocalEventSource.current = this;
        LocalEventSource.created++;
      }
      addEventListener(
        name: string,
        listener: (message: { data: string }) => void,
      ) {
        this.listeners.set(name, listener);
      }
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal("EventSource", LocalEventSource);
    let locale: PassengerLocale = "zh-TW";
    const versions: number[] = [];
    const eta: Array<string | undefined> = [];
    const view = Object.assign(authority("assigned"), { tracking: tracking() });
    const before = structuredClone(view);
    const close = subscribePassengerRideAuthority("KEEP-TOKEN", (event) => {
      versions.push(event.eventVersion);
      eta.push(
        mapPassengerRideAuthorityToFixture(
          event.data,
          "KEEP-TOKEN",
          "ride",
          undefined,
          locale,
        ).etaMain,
      );
    });
    const es = LocalEventSource.current;
    if (!es) throw new Error("expected original EventSource");
    const listener = es.listeners.get("driver_location_updated");
    if (!listener) throw new Error("expected original named event listener");
    const deliver = (eventVersion: number) =>
      listener({
        data: JSON.stringify({
          eventVersion,
          eventType: "driver_location_updated",
          data: view,
        }),
      });
    try {
      es.onopen?.();
      deliver(41);
      locale = "en-US";
      deliver(42);
      deliver(41);
      deliver(42);
      es.onopen?.();
      deliver(1);
      expect(versions).toEqual([41, 42, 1]);
      expect(eta).toEqual([
        "預計 3 分鐘抵達",
        "Arriving in 3 min",
        "Arriving in 3 min",
      ]);
      expect(LocalEventSource.created).toBe(1);
      expect(es.url).toBe("/api/passenger-app/rides/KEEP-TOKEN/events");
      expect(view).toEqual(before);
    } finally {
      close();
      vi.unstubAllGlobals();
    }
    expect(es.closed).toBe(true);
  });
});
