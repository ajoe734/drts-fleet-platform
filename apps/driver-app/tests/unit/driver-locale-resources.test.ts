import { afterEach, describe, expect, it } from "vitest";

import {
  commitDriverLocale,
  commitDriverLocaleRecord,
  getDefaultDriverLocaleSnapshot,
  getDriverLocale,
  getDriverLocaleSnapshot,
  resetDriverLocale,
  resolveDriverLocale,
  setDriverLocaleOwner,
  subscribeDriverLocale,
} from "../../lib/driver-locale";
import {
  driverMessage,
  formatDriverDate,
  getDriverLocaleTag,
  localizeDriverText,
} from "../../lib/locale-presentation";
import {
  buildMoneyAmount,
  formatAmountNumber,
  formatMoney,
  formatSignedAmountNumber,
  sumMoneyAmounts,
} from "../../lib/money";
import {
  formatDriverPayoutStatusLabel,
  formatDriverServiceProductLabel,
  formatDriverTaskStatusLabel,
} from "../../lib/operational-labels";
import {
  driverActivationSteps,
  driverAuthStrings,
  driverEarningsPeriodOptions,
  driverForwardedTaskStatusLabels,
  driverIncidentSituations,
  driverJobFilterOptions,
  driverRouteTitles,
  driverSaveStatusLabels,
  driverStrings,
  driverTaskActionLabels,
  driverTripActionSuccessLabels,
  driverWorkforceStrings,
  getDriverStringResources,
} from "../../lib/strings";
import { DRIVER_UI_MESSAGES } from "../../lib/translations";

type StringLeaf = { path: string[]; value: string };

function leaves(value: unknown, path: string[] = []): StringLeaf[] {
  if (typeof value === "string") return [{ path, value }];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) =>
    leaves(child, [...path, key]),
  );
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{\d+\}/g)].map(([slot]) => slot).sort();
}

afterEach(() => {
  resetDriverLocale();
});

describe("complete Driver language resources", () => {
  it("keeps all twelve original Chinese exports and the default getter stable", () => {
    const original = {
      driverRouteTitles,
      driverWorkforceStrings,
      driverTaskActionLabels,
      driverTripActionSuccessLabels,
      driverForwardedTaskStatusLabels,
      driverJobFilterOptions,
      driverEarningsPeriodOptions,
      driverIncidentSituations,
      driverActivationSteps,
      driverSaveStatusLabels,
      driverStrings,
      driverAuthStrings,
    };
    const zh = getDriverStringResources();
    expect(Object.keys(zh)).toEqual(Object.keys(original));
    for (const key of Object.keys(original) as Array<keyof typeof original>) {
      expect(zh[key]).toBe(original[key]);
    }

    commitDriverLocale("en", "driver-resource-owner");
    expect(getDriverStringResources()).toBe(zh);
    expect(driverRouteTitles.settings).toBe("設定");
    expect(getDriverStringResources("en").driverRouteTitles.settings).toBe(
      "Settings",
    );
    expect(getDriverStringResources("en").driverStrings.common.loading).toBe(
      "Loading…",
    );
  });

  it("provides every nested display resource while preserving all 22 canonical option codes", () => {
    const zh = leaves(getDriverStringResources("zh-TW"));
    const en = leaves(getDriverStringResources("en"));
    expect(zh).toHaveLength(297);
    expect(en.map((leaf) => leaf.path)).toEqual(zh.map((leaf) => leaf.path));
    const canonicalFields = new Set(["id", "value", "state", "variant"]);
    let canonicalCount = 0;
    zh.forEach((leaf, index) => {
      const translated = en[index]!;
      expect(translated.value.trim(), leaf.path.join(".")).not.toBe("");
      if (canonicalFields.has(leaf.path.at(-1)!)) {
        canonicalCount += 1;
        expect(translated.value, leaf.path.join(".")).toBe(leaf.value);
      } else if (/[\u3400-\u9fff]/u.test(leaf.value)) {
        expect(translated.value, leaf.path.join(".")).not.toMatch(
          /[\u3400-\u9fff]/u,
        );
      }
    });
    expect(canonicalCount).toBe(22);
  });

  it("keeps the complete UI catalog ordered with matching placeholders and numeric facts", () => {
    const entries = Object.entries(DRIVER_UI_MESSAGES);
    // Keep every surviving message at its original ID.
    const retiredActivationMessages = new Set([
      "m0393",
      "m1391",
      "m1589",
      "m1590",
      "m1591",
      "m1858",
    ]);
    expect(entries.map(([key]) => key)).toEqual(
      Array.from(
        { length: 2105 },
        (_, index) => `m${String(index + 1).padStart(4, "0")}`,
      ).filter((key) => !retiredActivationMessages.has(key)),
    );
    for (const [key, message] of entries) {
      expect(message.zhTW.trim(), key).not.toBe("");
      expect(message.en.trim(), key).not.toBe("");
      expect(placeholders(message.en), key).toEqual(placeholders(message.zhTW));
      expect(message.en.match(/\d+(?:\.\d+)?/g), key).toEqual(
        message.zhTW.match(/\d+(?:\.\d+)?/g),
      );
      if (key !== "m0233")
        expect(message.en, key).not.toMatch(/[\u3400-\u9fff]/u);
    }
    expect(DRIVER_UI_MESSAGES.m0233.en).toBe("王芳 · ops_manager");
  });
});

describe("committed Driver locale ownership", () => {
  it("uses Chinese initially and creates immutable snapshots for each owner", () => {
    resetDriverLocale();
    expect(getDriverLocale()).toBe("zh-TW");
    const initial = getDriverLocaleSnapshot();
    expect(getDriverLocaleSnapshot()).toBe(initial);
    setDriverLocaleOwner("driver-a");
    const owned = getDriverLocaleSnapshot();
    expect(owned.driverId).toBe("driver-a");
    expect(owned.revision).toBeGreaterThan(initial.revision);
    expect(
      commitDriverLocaleRecord(
        { driverId: "driver-a", language: "en" },
        "driver-a",
      ),
    ).toBe(true);
    const saved = getDriverLocaleSnapshot();
    expect(saved.locale).toBe("en");
    expect(saved.revision).toBeGreaterThan(owned.revision);
    expect(owned.locale).toBe("zh-TW");

    setDriverLocaleOwner("driver-b");
    expect(getDriverLocaleSnapshot()).toMatchObject({
      driverId: "driver-b",
      locale: "zh-TW",
    });
    expect(saved).toMatchObject({ driverId: "driver-a", locale: "en" });
  });

  it("rejects missing or mismatched preference records without changing the snapshot or input", () => {
    setDriverLocaleOwner("driver-a");
    const before = getDriverLocaleSnapshot();
    const other = { driverId: "driver-b", language: "en" };
    for (const record of [
      undefined,
      null,
      {},
      { driverId: "driver-a" },
      { driverId: "driver-a", language: 1 },
      other,
    ]) {
      expect(commitDriverLocaleRecord(record, "driver-a")).toBe(false);
      expect(getDriverLocaleSnapshot()).toBe(before);
    }
    expect(other).toEqual({ driverId: "driver-b", language: "en" });
  });

  it("recognizes canonical language values and advances the revision for a new same-language ACK", () => {
    expect(resolveDriverLocale("en")).toBe("en");
    expect(resolveDriverLocale("en-US")).toBe("en");
    expect(resolveDriverLocale("zh-TW")).toBe("zh-TW");
    expect(resolveDriverLocale(undefined)).toBe("zh-TW");
    expect(resolveDriverLocale("unknown")).toBe("zh-TW");
    setDriverLocaleOwner("driver-a");
    const notices: number[] = [];
    const unsubscribe = subscribeDriverLocale(() => {
      notices.push(getDriverLocaleSnapshot().revision);
    });
    try {
      const record = { driverId: "driver-a", language: "en" };
      expect(commitDriverLocaleRecord(record, "driver-a")).toBe(true);
      const first = getDriverLocaleSnapshot();
      expect(commitDriverLocaleRecord(record, "driver-a")).toBe(true);
      expect(getDriverLocaleSnapshot().revision).toBeGreaterThan(
        first.revision,
      );
      expect(notices).toHaveLength(2);
      expect(record).toEqual({ driverId: "driver-a", language: "en" });
    } finally {
      unsubscribe();
    }
    commitDriverLocale("zh-TW", "driver-a");
    expect(notices).toHaveLength(2);
  });

  it("clears the current owner while keeping the server default snapshot stable", () => {
    const serverDefault = getDefaultDriverLocaleSnapshot();
    commitDriverLocale("en", "driver-a");
    const before = getDriverLocaleSnapshot();
    resetDriverLocale();
    expect(getDriverLocaleSnapshot()).toMatchObject({
      driverId: null,
      locale: "zh-TW",
    });
    expect(getDriverLocaleSnapshot().revision).toBeGreaterThan(before.revision);
    expect(getDefaultDriverLocaleSnapshot()).toBe(serverDefault);
    expect(serverDefault).toEqual({
      driverId: null,
      locale: "zh-TW",
      revision: 0,
    });
  });
});

describe("Driver presentation retains authoritative values", () => {
  it("renders template arguments literally without recursively interpreting their contents", () => {
    const orderId = "order-7e32-$&-{1}";
    expect(driverMessage("m1012", [orderId], "en")).toBe(`Order ${orderId}`);
    expect(driverMessage("m1012", [orderId], "zh-TW")).toBe(`訂單 ${orderId}`);
    expect(driverMessage("m1061", [orderId, "rev-002"], "en")).toBe(
      `Original ${orderId} -> Submitted rev-002`,
    );
  });

  it("reprojects recognized stored notices in both directions without changing captured IDs", () => {
    const oldId = "order-7e32-$&";
    const newId = "revision-002";
    const zh = driverMessage("m1061", [oldId, newId], "zh-TW");
    commitDriverLocale("en", "driver-a");
    const en = localizeDriverText(zh);
    expect(en).toBe(`Original ${oldId} -> Submitted ${newId}`);
    expect(localizeDriverText(en, "zh-TW")).toBe(zh);
    expect(zh).toBe(`原始 ${oldId} -> 送出 ${newId}`);
  });

  it("leaves unknown names, addresses, server messages and empty optional values untouched", () => {
    const rawValues = [
      "林乘客 #7e32",
      "新北市板橋區測試路 88 號（本人地址）",
      "VENDOR_E721: 原始回覆 / device-7e32",
      "王芳 · ops_manager",
      "A personal note: 今天 10:30 在門口集合",
    ];
    for (const value of rawValues) {
      expect(localizeDriverText(value, "en")).toBe(value);
      expect(localizeDriverText(value, "zh-TW")).toBe(value);
    }
    expect(localizeDriverText(null, "en")).toBeNull();
    expect(localizeDriverText(undefined, "en")).toBeUndefined();
    expect(localizeDriverText("", "en")).toBe("");
  });

  it("honors explicit operational-label locale even when the current interface uses the other language", () => {
    commitDriverLocale("en", "driver-a");
    expect(formatDriverTaskStatusLabel("pending_acceptance")).toBe(
      "Pending Acceptance",
    );
    expect(formatDriverTaskStatusLabel("pending_acceptance", "zh")).toBe(
      "待接受",
    );
    expect(formatDriverPayoutStatusLabel("paid")).toBe("Paid");
    const unknownProduct = {
      serviceProductCode: null,
      serviceBucket: null,
      businessDispatchSubtype: null,
      dispatchSemantics: null,
    };
    expect(formatDriverServiceProductLabel(unknownProduct, "zh")).toBe(
      "產品待同步",
    );
    expect(formatDriverServiceProductLabel(unknownProduct, "en")).toBe(
      "Service Product Pending",
    );
  });

  it("formats the same monetary amounts for each locale without changing minor units or currency", () => {
    const amount = buildMoneyAmount(123456, "TWD");
    for (const [locale, tag] of [
      ["zh-TW", "zh-TW"],
      ["en", "en-US"],
    ] as const) {
      commitDriverLocale(locale, "driver-a");
      expect(formatMoney(amount)).toBe(
        new Intl.NumberFormat(tag, {
          style: "currency",
          currency: "TWD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(1234.56),
      );
      expect(formatSignedAmountNumber(amount, { fractionDigits: 2 })).toBe(
        "+1,234.56",
      );
      expect(
        formatAmountNumber(buildMoneyAmount(-125, "TWD"), {
          fractionDigits: 2,
        }),
      ).toBe("−1.25");
      expect(amount).toEqual({ currency: "TWD", amountMinor: 123456 });
    }
    expect(sumMoneyAmounts([amount, buildMoneyAmount(-125, "TWD")])).toEqual({
      currency: "TWD",
      amountMinor: 123331,
    });
    expect(formatMoney(null)).toBe("Amount pending confirmation");
  });

  it("localizes the same timestamp and keeps an explicit locale independent of committed preference", () => {
    const timestamp = "2026-11-14T00:30:00.000Z";
    const options: Intl.DateTimeFormatOptions = {
      timeZone: "Asia/Taipei",
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    };
    commitDriverLocale("en", "driver-a");
    expect(getDriverLocaleTag()).toBe("en-US");
    expect(formatDriverDate(timestamp, options)).toBe(
      new Date(timestamp).toLocaleString("en-US", options),
    );
    expect(formatDriverDate(timestamp, options, "zh-TW")).toBe(
      new Date(timestamp).toLocaleString("zh-TW", options),
    );
    expect(timestamp).toBe("2026-11-14T00:30:00.000Z");
  });
});
