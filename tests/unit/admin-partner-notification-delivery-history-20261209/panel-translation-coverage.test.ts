// ADMIN-PARTNER-NOTIFICATION-DELIVERY-HISTORY-20261209
//
// Gap-inventory evidence (origin/dev f0cc6fb1115e) described the delivery
// history panel as having "大量寫死中文" (lots of hardcoded Chinese). On
// inspection the GET/POST notification-deliveries routes the task brief
// named were already implemented (apps/api/src/modules/multi-taxi/
// multi-taxi.{controller,service,repository}.ts, from SR-PARTNER-NOTIFY-UI-
// 20260917) and the panel already called them
// (partner-notification-panel.tsx: listPartnerNotificationDeliveries /
// retryPartnerNotificationDelivery), so there was nothing to wire. The real,
// reproducible gap was in the hardcoded-Chinese text itself: several labels
// in partner-notification-panel.tsx called the real `t()` helper with a key
// that did not exist in *either* locale dictionary (e.g.
// "partnerNotification.historical_unknown"), and `t()`'s fallback chain
// (`dict[key] ?? en[key] ?? key`) returns the literal key string when both
// lookups miss. Because that return value is a non-empty string, the
// component's own `t(key) ?? "zh fallback"` pattern never engages its
// fallback either — so the UI rendered the raw dot-path key verbatim, in
// *both* en and zh locales. This test calls the production `t()` function
// (never mocked) against the real dictionaries to reproduce that failure
// mode for an undefined key, then asserts every `t("partnerNotification...")`
// call actually present in the shipped panel component resolves to real,
// distinct en/zh text — not the dead-fallback echo.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME } from "@drts/contracts";

import {
  t,
  translations,
} from "../../../apps/platform-admin-web/lib/translations";

const PANEL_PATH = resolve(
  __dirname,
  "../../../apps/platform-admin-web/components/partner-notification-panel.tsx",
);

function extractTranslationKeys(source: string): string[] {
  const keys = new Set<string>();
  const literalCallRe = /\bt\(\s*"([a-zA-Z0-9_.]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = literalCallRe.exec(source))) {
    keys.add(match[1]!);
  }
  // Dynamic lookups of the form t(`partnerNotification.reason.${code}`) are
  // backed by the fixed `partnerNotification.reason.*` enum keys already
  // defined for both locales; verified separately below via a concrete code.
  return [...keys].sort();
}

describe("partner notification delivery panel — translation coverage", () => {
  it("t() echoes the raw key when a translation is missing from both locales (reproduces the original defect mechanism)", () => {
    const missingKey = "partnerNotification.__this_key_was_never_defined__";
    expect(t(missingKey, "zh")).toBe(missingKey);
    expect(t(missingKey, "en")).toBe(missingKey);
    // The component's own `t(key) ?? "zh fallback"` guard never saves us
    // here because the echoed key is a non-empty string, not null/undefined.
    expect(t(missingKey, "zh") ?? "zh fallback").toBe(missingKey);
  });

  it("every partnerNotification.* key referenced by the shipped panel resolves to real text in both locales", () => {
    const source = readFileSync(PANEL_PATH, "utf-8");
    const keys = extractTranslationKeys(source).filter((k) =>
      k.startsWith("partnerNotification."),
    );
    expect(keys.length).toBeGreaterThan(50);

    const unresolved: string[] = [];
    for (const key of keys) {
      const zh = t(key, "zh");
      const en = t(key, "en");
      if (zh === key || en === key) {
        unresolved.push(key);
      }
    }
    expect(unresolved).toEqual([]);
  });

  it("previously-missing keys now resolve to distinct, non-key text in zh vs en", () => {
    const previouslyMissing = [
      "partnerNotification.deliverySummary",
      "partnerNotification.event.assignment_disclosure_ready",
      "partnerNotification.event.assignment_replaced",
      "partnerNotification.event.eta_changed",
      "partnerNotification.event.driver_arrived",
      "partnerNotification.event.receipt_ready",
      "partnerNotification.event.trip_cancelled",
      "partnerNotification.historical_unknown",
      "partnerNotification.scopeDeniedTitle",
      "partnerNotification.secretHidden",
      "partnerNotification.webhookHelp",
    ];

    for (const key of previouslyMissing) {
      const zh = t(key, "zh");
      const en = t(key, "en");
      expect(zh).not.toBe(key);
      expect(en).not.toBe(key);
      expect(zh).not.toBe(en);
    }
  });

  it("the delivery-status and retry-deny enum maps resolve through real translation keys, not inline Chinese literals", () => {
    const source = readFileSync(PANEL_PATH, "utf-8");

    // The enum maps (PN_DLV status labels, RETRY_DENY reasons, TEST_STATUS)
    // must be built from t("partnerNotification....") calls; a regression
    // back to inline Chinese string literals (e.g. `"已是終止狀態"`) would
    // make the English locale show Chinese text again.
    const suspiciousInlineChinese =
      /:\s*\[?\s*"[^"]*[一-鿿][^"]*"\s*,\s*"(?:success|warn|danger|neutral|info)"/g;
    const matches = source.match(suspiciousInlineChinese) ?? [];
    expect(matches).toEqual([]);
  });

  it("translations.ts keeps en/zh partnerNotification.* key sets identical", () => {
    const en = Object.keys(translations.en).filter((k) =>
      k.startsWith("partnerNotification."),
    );
    const zh = Object.keys(translations.zh).filter((k) =>
      k.startsWith("partnerNotification."),
    );
    expect(new Set(en)).toEqual(new Set(zh));
  });

  it("the enum-coded delivery failure reason render path reuses the existing partnerNotification.reason.* catalog", () => {
    // apps/api's StoredPartnerNotificationContext failureReason enum
    // (infra/migrations/V0105__sr_partner_notification_delivery_context.sql)
    // includes "route_missing"; the panel's explanation column must localize
    // it via the already-defined partnerNotification.reason.route_missing
    // key rather than printing the raw backend enum code.
    const zh = t("partnerNotification.reason.route_missing", "zh");
    const en = t("partnerNotification.reason.route_missing", "en");
    expect(zh).not.toBe("partnerNotification.reason.route_missing");
    expect(en).not.toBe("partnerNotification.reason.route_missing");
    expect(zh).not.toBe(en);
  });

  it("every PartnerPassengerEventType in PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME has distinct zh/en translations and is referenced by the panel", () => {
    const source = readFileSync(PANEL_PATH, "utf-8");
    const referencedKeys = new Set(extractTranslationKeys(source));
    for (const eventType of Object.keys(
      PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME,
    )) {
      const key = `partnerNotification.event.${eventType}`;
      expect(referencedKeys.has(key)).toBe(true);
      const zh = t(key, "zh");
      const en = t(key, "en");
      expect(zh).not.toBe(key);
      expect(en).not.toBe(key);
      expect(zh).not.toBe(en);
    }
  });
});
