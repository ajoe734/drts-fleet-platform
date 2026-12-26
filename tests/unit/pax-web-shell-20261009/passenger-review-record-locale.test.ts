import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  renderPassengerReviewRecord,
  type PassengerReviewRecord,
} from "../../../packages/passenger-client/src/review-demo.js";

function recordFixture(): PassengerReviewRecord {
  return {
    notice: "SIM record from the account-owned API",
    ride: {
      order: {
        orderId: "11111111-1111-4111-8111-111111111111",
        orderNo: "REHEARSAL-001",
        status: "completed",
        timingMode: "scheduled",
        requestedPickupAt: "2026-11-14T01:00:00Z",
        pickup: { address: "新北市測試起點" },
        dropoff: { address: "新北市測試終點" },
        cancelableUntil: null,
        cancelledAt: null,
        completedAt: "2026-11-14T01:21:00Z",
      },
      assignment: null,
      bookingQuote: {
        fareSnapshotId: "original-quote-001",
        fareVersion: "synthetic-test-version",
        estimatedMin: 85,
        estimatedMax: 100,
        route: {
          provider: "mock",
          distanceMeters: 2500,
          durationSeconds: 600,
          encodedPolyline: null,
          generatedAt: "2026-11-14T00:55:00Z",
        },
        tariffSnapshot: { testOnly: true },
        breakdown: { testOnly: true },
        passengerConfirmedAt: "2026-11-14T00:59:00Z",
        createdAt: "2026-11-14T00:55:00Z",
      },
      rating: null,
      payment: {
        status: "captured",
        amount: { currency: "TWD", amountMinor: 1995 },
      },
      receipt: null,
      actions: {
        canCancel: false,
        canRate: true,
        canContact: false,
        canReadReceipt: false,
      },
    },
    trip: {
      taskId: "original-task-001",
      actualDistanceKm: 2.5,
      actualDurationSec: 1200,
      startedAt: "2026-11-14T01:01:00Z",
      completedAt: "2026-11-14T01:21:00Z",
    },
    charge: {
      paymentId: "original-payment-001",
      status: "succeeded",
      attemptCount: 2,
      retryAt: null,
      lastErrorCode: null,
    },
  };
}

function field(document: Document, label: string): string | null {
  const term = Array.from(document.querySelectorAll("dt")).find(
    (element) => element.textContent === label,
  );
  return term?.nextElementSibling?.textContent ?? null;
}

describe("account-owned rehearsal record locale", () => {
  it("keeps the original one-argument Chinese document and raw API facts", () => {
    const record = recordFixture();
    const implicit = renderPassengerReviewRecord(record);
    expect(implicit).toBe(renderPassengerReviewRecord(record, "zh-TW"));
    const document = new JSDOM(implicit).window.document;
    expect(document.documentElement.lang).toBe("zh-TW");
    expect(document.querySelector("h1")?.textContent).toBe(
      "演練紀錄・非正式憑證",
    );
    expect(field(document, "訂單 UUID")).toBe(record.ride.order.orderId);
    expect(field(document, "預約時間")).toBe("2026-11-14T01:00:00Z");
    expect(field(document, "付款金額 TWD")).toBe("19.95");
    expect(implicit).toContain("演練採 1 分鐘預約前置設定");
  });

  it("downloads English presentation with the same order, quote, amounts and SIM limits", () => {
    const record = recordFixture();
    const before = structuredClone(record);
    const document = new JSDOM(renderPassengerReviewRecord(record, "en-US"))
      .window.document;
    expect(document.documentElement.lang).toBe("en-US");
    expect(document.title).toBe(
      `Rehearsal record ${record.ride.order.orderId}`,
    );
    expect(document.querySelector("h1")?.textContent).toBe(
      "Rehearsal record — not an official receipt",
    );
    expect(field(document, "Order UUID")).toBe(record.ride.order.orderId);
    expect(field(document, "Order status")).toBe("completed");
    expect(field(document, "Pickup")).toBe("新北市測試起點");
    expect(field(document, "Destination")).toBe("新北市測試終點");
    expect(field(document, "Scheduled pickup time")).toBe(
      "2026-11-14T01:00:00Z",
    );
    expect(field(document, "Original quote minimum TWD")).toBe("85");
    expect(field(document, "Original quote maximum TWD")).toBe("100");
    expect(field(document, "Original quote ID")).toBe("original-quote-001");
    expect(field(document, "Fare version")).toBe("synthetic-test-version");
    expect(field(document, "Distance in km (SIM location)")).toBe("2.5");
    expect(field(document, "Payment status (SIM PSP)")).toBe("captured");
    expect(field(document, "Payment amount TWD")).toBe("19.95");
    expect(field(document, "Payment ID")).toBe("original-payment-001");
    expect(field(document, "Charge attempts")).toBe("2");
    expect(document.body.textContent).toContain("No vehicle was dispatched");
    expect(document.body.textContent).toContain("no payment was charged");
    expect(document.body.textContent).toContain("1-minute advance-booking");
    expect(document.body.textContent).toContain(record.notice);
    expect(record).toEqual(before);
  });

  it("shows localized missing and unpaid values without inventing trip or payment facts", () => {
    const record = recordFixture();
    record.trip = null;
    record.charge = null;
    record.ride.payment = null;
    record.ride.order.completedAt = null;
    const document = new JSDOM(renderPassengerReviewRecord(record, "en-US"))
      .window.document;
    expect(field(document, "Trip start time")).toBe("Not provided");
    expect(field(document, "Trip completion time")).toBe("Not provided");
    expect(field(document, "Vehicle plate (SIM)")).toBe("Not provided");
    expect(field(document, "Payment status (SIM PSP)")).toBe("Not charged");
    expect(field(document, "Payment amount TWD")).toBe("Not provided");
    expect(field(document, "Charge attempts")).toBe("0");
  });

  it.each(["zh-TW", "en-US"] as const)(
    "retains existing HTML escaping and original data in %s",
    (locale) => {
      const record = recordFixture();
      record.notice = "<script>\"notice\" & 'value'</script>";
      record.ride.order.pickup.address = '<img src=x onerror="oops()"> 中文';
      record.ride.order.orderId = '<b>order & "quote"</b>';
      const before = structuredClone(record);
      const html = renderPassengerReviewRecord(record, locale);
      const document = new JSDOM(html).window.document;
      expect(document.querySelectorAll("script, img, b")).toHaveLength(0);
      expect(document.querySelector("p")?.textContent).toBe(record.notice);
      expect(field(document, locale === "en-US" ? "Pickup" : "起點")).toBe(
        record.ride.order.pickup.address,
      );
      expect(
        field(document, locale === "en-US" ? "Order UUID" : "訂單 UUID"),
      ).toBe(record.ride.order.orderId);
      expect(html).toContain("&amp;");
      expect(html).toContain("&quot;");
      expect(html).toContain("&#39;");
      expect(record).toEqual(before);
    },
  );

  it("keeps independently rendered documents from sharing locale state", () => {
    const record = recordFixture();
    const chinese = renderPassengerReviewRecord(record);
    const english = renderPassengerReviewRecord(record, "en-US");
    expect(english).not.toBe(chinese);
    expect(renderPassengerReviewRecord(record, "zh-TW")).toBe(chinese);
    expect(renderPassengerReviewRecord(record)).toBe(chinese);
    expect(renderPassengerReviewRecord(record, "en-US")).toBe(english);
  });
});
