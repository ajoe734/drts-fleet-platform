"use client";

import { PASSENGER_SUPPORT_PHONE } from "@drts/passenger-client";
import { usePassengerMessages } from "../lib/i18n";
import { PassengerLanguageSwitch } from "./passenger-language-switch";

export function PassengerSupportFooter() {
  const { booking } = usePassengerMessages();
  return (
    <footer
      id="passenger-root-footer"
      aria-label={booking.supportPhone(PASSENGER_SUPPORT_PHONE)}
      style={{ padding: "12px 16px 16px", fontSize: 14, textAlign: "center" }}
    >
      <a
        href={`tel:${PASSENGER_SUPPORT_PHONE}`}
        style={{
          display: "inline-flex",
          alignItems: "center",
          minHeight: 44,
          color: "inherit",
          marginInlineEnd: 12,
        }}
      >
        {booking.supportPhone(PASSENGER_SUPPORT_PHONE)}
      </a>
      <PassengerLanguageSwitch />
    </footer>
  );
}
