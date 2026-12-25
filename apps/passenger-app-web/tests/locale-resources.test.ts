import { describe, expect, it } from "vitest";
import { getPassengerMessages, zhTW, enUS } from "../lib/translations";
import { localizePassengerText } from "../lib/locale-presentation";
import { passengerCardLabel } from "../components/payment/payment-summary";
import { scheduleLabel } from "../components/booking/booking-screen";
import { rideTime, liveRideStatus } from "../components/demo/demo-ride-screen";
import {
  PASSENGER_APP_FEE_POLICY_ROWS,
  PASSENGER_APP_CONFIRMATION_ROWS,
  type PassengerPaymentMethod,
} from "@drts/contracts";
import {
  BUREAU_REVIEW_CASES,
  BUREAU_REVIEW_CASES_EN,
  BUREAU_REVIEW_STAGE_GROUPS,
  BUREAU_REVIEW_STAGE_GROUPS_EN,
} from "../components/bureau-review/content";
import {
  BUREAU_REVIEW_CURRENT_CASES,
  BUREAU_REVIEW_CURRENT_CASES_EN,
} from "../components/bureau-review/shared-run";
import { zhTW as authZh, enUS as authEn } from "../lib/auth/translations";
import {
  BOOK_T as bookingZh,
  enUS as bookingEn,
} from "../lib/booking/translations";
import {
  PAY_T as paymentZh,
  enUS as paymentEn,
} from "../lib/payment/translations";
import {
  DEMO_T as demoLocalZh,
  enUS as demoLocalEn,
} from "../lib/demo/translations";
import {
  RIDE_T as demoRideZh,
  enUS as demoRideEn,
} from "../components/demo/translations";
import {
  t as reviewZh,
  enUS as reviewEn,
} from "../components/review-demo/translations";
import {
  t as rideZh,
  enUS as rideEn,
  maskReceiptNo,
} from "../components/ride/translations";
import {
  trialT as trialZh,
  enUS as trialEn,
} from "../components/trial/translations";
import {
  t as bureauZh,
  enUS as bureauEn,
} from "../components/bureau-review/translations";
import { UI_T as uiZh, enUS as uiEn } from "../lib/ui-translations";
import type { FareVersion } from "@drts/contracts";

function checkCompleteResource(
  chinese: unknown,
  english: unknown,
  path: string,
): void {
  if (typeof chinese === "string") {
    expect(typeof english, path).toBe("string");
    expect(english, path).not.toBe("");
    expect(english, path).not.toMatch(/\p{Script=Han}/u);
    return;
  }
  if (typeof chinese === "function") {
    expect(typeof english, path).toBe("function");
    expect(english, path).not.toBe(chinese);
    return;
  }
  if (Array.isArray(chinese)) {
    expect(Array.isArray(english), path).toBe(true);
    if (!Array.isArray(english))
      throw new Error(`Missing English array: ${path}`);
    expect(english, path).toHaveLength(chinese.length);
    chinese.forEach((entry: unknown, index: number) =>
      checkCompleteResource(entry, english[index], `${path}.${index}`),
    );
    return;
  }
  if (typeof chinese === "object" && chinese !== null) {
    expect(typeof english, path).toBe("object");
    if (typeof english !== "object" || english === null)
      throw new Error(`Missing English group: ${path}`);
    const englishEntries = new Map<string, unknown>(Object.entries(english));
    expect([...englishEntries.keys()].sort(), path).toEqual(
      Object.keys(chinese).sort(),
    );
    for (const [key, value] of Object.entries(chinese))
      checkCompleteResource(value, englishEntries.get(key), `${path}.${key}`);
    return;
  }
  expect(english, path).toEqual(chinese);
}

describe("normal passenger locale resources", () => {
  it("covers the actual UI catalog in both languages with matching keys", () => {
    expect(Object.keys(enUS).sort()).toEqual(Object.keys(zhTW).sort());
    const messages = getPassengerMessages("en-US");
    expect(messages.auth.login).toBe("Sign in to the passenger app");
    expect(messages.booking.pickup).not.toMatch(/\p{Script=Han}/u);
    expect(messages.payment.creditCards).not.toMatch(/\p{Script=Han}/u);
    expect(messages.ui.copy001).not.toMatch(/\p{Script=Han}/u);
  });
  it("keeps the complete authoritative fee policy and confirmation facts while translating display", () => {
    expect(PASSENGER_APP_FEE_POLICY_ROWS).toHaveLength(8);
    for (const [label, detail] of PASSENGER_APP_FEE_POLICY_ROWS) {
      expect(localizePassengerText(label, "en-US")).not.toMatch(
        /\p{Script=Han}/u,
      );
      expect(localizePassengerText(detail, "en-US")).not.toMatch(
        /\p{Script=Han}/u,
      );
      expect(localizePassengerText(label, "zh-TW")).toBe(label);
      expect(localizePassengerText(detail, "zh-TW")).toBe(detail);
    }
    for (const row of PASSENGER_APP_CONFIRMATION_ROWS)
      expect(localizePassengerText(row, "en-US")).not.toMatch(
        /\p{Script=Han}/u,
      );
    expect(PASSENGER_APP_FEE_POLICY_ROWS[2][0]).toBe("取消費");
    expect(PASSENGER_APP_FEE_POLICY_ROWS[2][1]).toMatch(
      /^不收取（.+不收費）$/u,
    );
    expect(uiZh.farePolicyCancellationBasis).toBe(
      PASSENGER_APP_FEE_POLICY_ROWS[2][1],
    );
  });
  it("translates known presentation copy without translating user data or codes", () => {
    expect(localizePassengerText("付款已授權，尚未扣款", "en-US")).toBe(
      "Payment authorized, not charged",
    );
    for (const value of [
      "板橋區中山路 C",
      "王小明",
      "ORDER-UUID",
      "PAYMENT_FAILED",
      "乘客自己寫的備註",
    ])
      expect(localizePassengerText(value, "en-US")).toBe(value);
  });
  it("formats existing card and time values without changing the selected method or instant", () => {
    const method: PassengerPaymentMethod = {
      paymentMethodId: "own-card",
      cardType: "synthetic",
      last4: "1234",
      expiryMonth: "12",
      expiryYear: "2030",
      isDefault: true,
    };
    expect(passengerCardLabel(method)).toContain("測試卡");
    expect(passengerCardLabel(method, "en-US")).not.toMatch(/\p{Script=Han}/u);
    expect(method.paymentMethodId).toBe("own-card");
    expect(
      scheduleLabel("2026-11-14T15:40", new Date(2026, 10, 14), "en-US"),
    ).toBe("Today 15:40");
    expect(
      scheduleLabel("2026-11-15T15:40", new Date(2026, 10, 14), "en-US"),
    ).toBe("Tomorrow 15:40");
    expect(rideTime("2026-07-02T05:20:00Z", "en-US")).toContain("13:20");
    expect(liveRideStatus("on_trip", "en-US")).not.toMatch(/\p{Script=Han}/u);
    expect(liveRideStatus("unknown-code", "en-US")).toBe("unknown-code");
  });
  it("preserves every historical and current bureau case identity and original evidence counts", () => {
    const identity = (cases: typeof BUREAU_REVIEW_CASES) =>
      cases.map((entry) => ({
        id: entry.id,
        scenarios: entry.scenarios,
        steps: entry.steps.length,
      }));
    expect(identity(BUREAU_REVIEW_CASES_EN)).toEqual(
      identity(BUREAU_REVIEW_CASES),
    );
    expect(identity(BUREAU_REVIEW_CURRENT_CASES_EN)).toEqual(
      identity(BUREAU_REVIEW_CURRENT_CASES),
    );
    expect(BUREAU_REVIEW_STAGE_GROUPS_EN.map((group) => group.count)).toEqual(
      BUREAU_REVIEW_STAGE_GROUPS.map((group) => group.count),
    );
  });
});

describe("complete consumed catalog and disclosure resources", () => {
  it("exposes all nine original resources and UI through the actual consumed catalog", () => {
    const original = {
      auth: authZh,
      booking: bookingZh,
      payment: paymentZh,
      demoLocal: demoLocalZh,
      demoRide: demoRideZh,
      review: reviewZh,
      ride: rideZh,
      trial: trialZh,
      bureau: bureauZh,
      ui: uiZh,
    };
    const english = {
      auth: authEn,
      booking: bookingEn,
      payment: paymentEn,
      demoLocal: demoLocalEn,
      demoRide: demoRideEn,
      review: reviewEn,
      ride: rideEn,
      trial: trialEn,
      bureau: bureauEn,
      ui: uiEn,
    };
    expect(getPassengerMessages("zh-TW")).toEqual(original);
    expect(getPassengerMessages("en-US")).toEqual(english);
    const completeKeys = Object.entries(original)
      .flatMap(([group, values]) =>
        Object.keys(values).map((key) => `${group}.${key}`),
      )
      .sort();
    expect(Object.keys(zhTW).sort()).toEqual(completeKeys);
    expect(Object.keys(enUS).sort()).toEqual(completeKeys);
    checkCompleteResource(original, english, "passenger");
  });

  it("retains dynamic booking and demo values in English instead of selecting Chinese function fallbacks", () => {
    const messages = getPassengerMessages("en-US");
    const marker = "RAW-UUID-1234/15:40";
    for (const value of [
      messages.booking.changePayment(marker),
      messages.booking.quoteValidUntil(marker),
      messages.booking.timeValue(marker),
      messages.booking.supportPhone(marker),
    ]) {
      expect(value).toContain(marker);
      expect(value).not.toMatch(/\p{Script=Han}/u);
    }
    expect(messages.booking.lead(37)).toContain("37");
    expect(messages.booking.phone(true)).toContain("verified");
    expect(messages.booking.phone(false)).toContain("contact");
    const demoFunctions = [
      "message025",
      "message045",
      "message053",
      "message054",
      "message055",
      "message056",
      "message057",
      "message058",
      "message059",
      "message060",
      "message061",
      "message083",
    ] as const;
    for (const key of demoFunctions) {
      expect(messages.demoRide[key](marker)).toContain(marker);
      expect(messages.demoRide[key](marker)).not.toMatch(/\p{Script=Han}/u);
    }
    expect(messages.bureau.currentHostedSummary(17, 23, 29)).toMatch(
      /17.*23.*29/,
    );
    expect(messages.bureau.currentSharedSummary(31, 41, 43)).toMatch(
      /31.*41.*43/,
    );
    expect(messages.bureau.sharedRunSummary(47, 53, 59, 61, 67)).toMatch(
      /47.*53.*59.*112.*61.*67/,
    );
  });

  it("uses the same tariff values, arbitrary fee names and Taipei effective day in English", () => {
    const fare: FareVersion = {
      version: "RAW-VERSION-001",
      effectiveAt: "2026-07-02T16:00:00Z",
      baseFare: 85,
      baseDistanceMeters: 1500,
      distanceRate: 5,
      distanceIncrementMeters: 200,
      delayRate: 5,
      delayIncrementSeconds: 60,
      nightSurcharge: 20,
      nightSurchargeWindowStart: "23:00",
      nightSurchargeWindowEnd: "06:00",
      additionalFees: { 原始附加費: 17 },
    };
    const before = structuredClone(fare);
    const messages = getPassengerMessages("en-US");
    expect(messages.booking.tariffRows(fare)).toEqual([
      ["Base fare (1.5 km)", "NT$ 85"],
      ["Distance fare (per 200 m)", "NT$ 5"],
      ["Waiting time (per 60 seconds)", "NT$ 5"],
      ["Night surcharge (23:00–06:00)", "+NT$ 20 per trip"],
      ["原始附加費", "NT$ 17"],
    ]);
    for (const value of [
      messages.booking.tariffStamp(fare.version, fare.effectiveAt),
      messages.booking.feeStamp(fare.version, fare.effectiveAt),
    ]) {
      expect(value).toContain(fare.version);
      expect(value).toContain("07/03/2026");
      expect(value).not.toMatch(/\p{Script=Han}/u);
    }
    const publicVersion = messages.ride.VersionInfo(
      fare.version,
      fare.effectiveAt,
    );
    expect(publicVersion).toContain(fare.version);
    expect(publicVersion).toContain("Jul 3, 2026");
    expect(publicVersion).not.toMatch(/\p{Script=Han}/u);
    for (const value of [
      messages.booking.tariffStamp(fare.version, "RAW-INVALID-DATE"),
      messages.booking.feeStamp(fare.version, "RAW-INVALID-DATE"),
      messages.ride.VersionInfo(fare.version, "RAW-INVALID-DATE"),
    ]) {
      expect(value).toContain(fare.version);
      expect(value).toContain("RAW-INVALID-DATE");
    }
    expect(
      messages.ride.CertificateFootnote("RAW-RECEIPT-123456789"),
    ).toContain(maskReceiptNo("RAW-RECEIPT-123456789"));
    expect(fare).toEqual(before);
  });

  it("keeps all historical and current Bureau scenarios, steps and evidence totals separate", () => {
    expect(BUREAU_REVIEW_CASES).toHaveLength(16);
    expect(BUREAU_REVIEW_CASES_EN).toHaveLength(16);
    expect(BUREAU_REVIEW_CURRENT_CASES).toHaveLength(16);
    expect(BUREAU_REVIEW_CURRENT_CASES_EN).toHaveLength(16);
    expect(
      BUREAU_REVIEW_CASES.reduce(
        (count, entry) => count + entry.steps.length,
        0,
      ),
    ).toBe(75);
    expect(
      BUREAU_REVIEW_CURRENT_CASES.reduce(
        (count, entry) => count + entry.steps.length,
        0,
      ),
    ).toBe(83);
    expect(BUREAU_REVIEW_STAGE_GROUPS).toHaveLength(5);
    expect(
      BUREAU_REVIEW_STAGE_GROUPS.reduce(
        (count, group) => count + group.count,
        0,
      ),
    ).toBe(163);
    for (const entry of [
      ...BUREAU_REVIEW_CASES_EN,
      ...BUREAU_REVIEW_CURRENT_CASES_EN,
    ]) {
      expect(entry.title).not.toMatch(/\p{Script=Han}/u);
      expect(entry.status).not.toMatch(/\p{Script=Han}/u);
      for (const step of entry.steps)
        expect(step).not.toMatch(/\p{Script=Han}/u);
    }
  });
});
