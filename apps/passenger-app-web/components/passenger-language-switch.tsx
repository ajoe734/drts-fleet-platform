"use client";

import { usePassengerLocale, usePassengerMessages } from "../lib/i18n";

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
        borderRadius: 8,
        marginInlineStart: 12,
      }}
    >
      {locale === "en-US" ? "繁體中文" : "English"}
    </button>
  );
}
