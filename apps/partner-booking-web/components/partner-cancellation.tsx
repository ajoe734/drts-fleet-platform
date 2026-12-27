"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { PartnerOrderReadRecord } from "@drts/contracts";
import { type Locale, t } from "@/lib/translations";

function Deadline({
  value,
  locale,
  label,
}: {
  value: string | null | undefined;
  locale: Locale;
  label: string;
}) {
  const end = typeof value === "string" ? Date.parse(value) : NaN;
  if (!value || !Number.isFinite(end)) return null;
  return (
    <p>
      {label}{" "}
      <time dateTime={value}>
        {new Intl.DateTimeFormat(locale === "zh" ? "zh-TW" : "en-GB", {
          timeZone: "Asia/Taipei",
          year: "numeric",
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          ...(end % 1000 ? { fractionalSecondDigits: 3 } : {}),
          hourCycle: "h23",
        }).format(end)}
      </time>
    </p>
  );
}

/** Mounted with a new key for each server snapshot. The command checks again on submit. */
export function PartnerCancellation({
  snapshot,
  modifiableUntil,
  locale,
  children,
}: {
  snapshot: PartnerOrderReadRecord["cancellationWindow"];
  modifiableUntil: PartnerOrderReadRecord["modifiableUntil"];
  locale: Locale;
  children: ReactNode;
}) {
  const [expired, setExpired] = useState(false);
  const asOf =
    typeof snapshot?.asOf === "string" ? Date.parse(snapshot.asOf) : NaN;
  const until = snapshot?.cancelableUntil;
  const end =
    until === null ? null : typeof until === "string" ? Date.parse(until) : NaN;
  const known =
    typeof snapshot?.canCancel === "boolean" &&
    Number.isFinite(asOf) &&
    (end === null || Number.isFinite(end));
  const allowed = known && snapshot?.canCancel && (end === null || asOf <= end);

  useEffect(() => {
    if (!allowed || end === null) return;
    // Anchor the elapsed time to the server decision. The device's clock may
    // be ahead or behind. A suspended tab must also catch up on return.
    const start = performance.now();
    const wall = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      clearTimeout(timer);
      const elapsed = Math.max(performance.now() - start, Date.now() - wall);
      const remaining = end - asOf - Math.floor(elapsed);
      // The command accepts the exact cutoff. Cap long waits at the browser
      // timer limit, then recompute from the same anchor.
      if (remaining < 0) setExpired(true);
      else timer = setTimeout(check, Math.min(remaining + 1, 2_147_483_647));
    };
    check();
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pageshow", check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pageshow", check);
    };
  }, [allowed, asOf, end]);

  const label = (key: string) => t(key, undefined, locale);
  return (
    <>
      {known && (
        <Deadline
          value={until}
          locale={locale}
          label={label("read.cancelUntil")}
        />
      )}
      {!known ? (
        <p>{label("read.cancelUnknown")}</p>
      ) : allowed && !expired ? (
        children
      ) : (
        <p role="status">{label("read.cancelClosed")}</p>
      )}
      <Deadline
        value={modifiableUntil}
        locale={locale}
        label={label("read.modifyUntil")}
      />
      <p>{label("read.flightChanges")}</p>
    </>
  );
}
