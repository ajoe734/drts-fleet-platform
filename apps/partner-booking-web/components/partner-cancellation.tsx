"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { PartnerOrderReadRecord } from "@drts/contracts";
import { type Locale, t } from "@/lib/translations";

/** Mounted with a new key for each server snapshot. The command checks again on submit. */
export function PartnerCancellation({
  snapshot,
  locale,
  children,
}: {
  snapshot: PartnerOrderReadRecord["cancellationWindow"];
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

  if (!known) return <p>{t("read.cancelUnknown", undefined, locale)}</p>;
  return (
    <>
      {end !== null && until ? (
        <p>
          {t("read.cancelUntil", undefined, locale)}{" "}
          <time dateTime={until}>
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
      ) : null}
      {allowed && !expired ? (
        children
      ) : (
        <p role="status">{t("read.cancelClosed", undefined, locale)}</p>
      )}
    </>
  );
}
