"use client";

import { usePassengerLocale, usePassengerMessages } from "../lib/i18n";
import { PASSENGER_LOCALE_NAMES } from "../lib/locale-config";
import { P5 } from "./auth/ui";

export function PassengerLanguageSwitch() {
  const { locale, setLocale } = usePassengerLocale();
  const { ui } = usePassengerMessages();
  const other = locale === "en-US" ? "zh-TW" : "en-US";
  return (
    <button
      type="button"
      aria-label={locale === "en-US" ? ui.toChinese : ui.toEnglish}
      onClick={() => setLocale(other)}
      style={{
        minHeight: 44,
        padding: "8px 12px",
        border: `1px solid ${P5.line}`,
        borderRadius: 10,
        background: P5.surface,
        color: P5.ink,
        fontFamily: "inherit",
        fontSize: 13,
        fontWeight: 700,
      }}
    >
      {PASSENGER_LOCALE_NAMES[other]}
    </button>
  );
}
