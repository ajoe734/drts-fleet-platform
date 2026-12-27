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
  const asOf = Date.parse(snapshot?.asOf ?? "");
  const until = snapshot?.cancelableUntil;
  const end = until === null ? null : Date.parse(until ?? "");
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
              dateStyle: "medium",
              timeStyle: "medium",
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
