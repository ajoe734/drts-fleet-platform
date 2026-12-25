"use client";

import { usePassengerLocale, usePassengerMessages } from "../lib/i18n";
import { P5 } from "./auth/ui";

export function PassengerLanguageSwitch() {
  const { locale, setLocale } = usePassengerLocale();
  const { ui } = usePassengerMessages();
  return (
    <button
      type="button"
      aria-label={locale === "en-US" ? ui.toChinese : ui.toEnglish}
      onClick={() => setLocale(locale === "en-US" ? "zh-TW" : "en-US")}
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
      {locale === "en-US" ? "繁體中文" : "English"}
    </button>
  );
}
