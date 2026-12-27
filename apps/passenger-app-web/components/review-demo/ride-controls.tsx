"use client";
import { usePassengerLocale, usePassengerMessages } from "../../lib/i18n";
import { localizePassengerText } from "../../lib/locale-presentation";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useReviewDemo, useTrialMode } from "./review-context";
import { enUS as rideEn, t as rideZh } from "../ride/translations";
import { passengerPaymentDisplay } from "../../../../packages/passenger-client/src/payment/state";

// Re-read cadence for the same-order payment authority while it can still
// move (failed/authorized/manual_recovery/captured/no charge yet). Async paths
// such as the scheduled retry executor, a PSP callback or a completed refund
// (captured -> refunded) change it without this page, and this control does
// not subscribe to the ride SSE stream.
export const REVIEW_PAYMENT_SYNC_INTERVAL_MS = 10_000;
// Only refunded is terminal: no charge or refund write path leaves it.
const TERMINAL_PAYMENT_STATUSES = new Set(["refunded"]);

type PaymentRead = { status?: string } | null;

// RideDetailPage mounts the controls beside PassengerRidePage. Its completed
// screen links to this order's receipt, even when the receipt isn't ready.
// The rating UI is only a reason to re-read, never a source of payment facts.
// Match either language so a locale switch is not a phase change.
type RatingCopy =
  | "SubmitRating"
  | "RatingUnavailable"
  | "RatingSubmitted"
  | "ThanksForRating";
const ratingCopy = (key: RatingCopy) => [rideZh[key], rideEn[key]];
const isRatingCopy = (text: string | null | undefined, key: RatingCopy) =>
  ratingCopy(key).some((copy) => copy === text);

function ratingPhase(ride: Element, orderId: string) {
  const receipt = `/rides/${encodeURIComponent(orderId)}/receipt`;
  if (!ride.querySelector(`a[href="${receipt}"]`)) return;
  for (const button of ride.querySelectorAll("button")) {
    // Before a star is selected the submit button is disabled even for canRate.
    if (isRatingCopy(button.textContent, "SubmitRating")) return "available";
    if (isRatingCopy(button.textContent, "RatingUnavailable"))
      return "unavailable";
  }
  // RatingCard confirms a local POST. P5-09 can also arrive directly by SSE.
  if (
    isRatingCopy(
      ride.querySelector('[aria-live="polite"]')?.firstElementChild
        ?.textContent,
      "RatingSubmitted",
    ) ||
    (ride.querySelector('a[href="/"]') &&
      ratingCopy("ThanksForRating").some((copy) =>
        ride.textContent?.includes(copy),
      ))
  )
    return "submitted";
}

export function ReviewRideControls({ orderId }: { orderId: string }) {
  const { review: t } = usePassengerMessages();
  const { locale } = usePassengerLocale();

  // The trial shows its own test-driver controls without the rehearsal UUID.
  const trial = useTrialMode();
  const review = useReviewDemo() && !trial;
  const controls = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState("");
  const [paymentStatus, setPaymentStatus] = useState<string | undefined>();
  // Every authority read gets a sequence number; only the newest one may
  // write, so a slow earlier read never overwrites a later captured state.
  const requestSeq = useRef(0);
  const appliedSeq = useRef(0);
  const orderRef = useRef(orderId);
  orderRef.current = orderId;

  const applyPayment = useCallback(
    (seq: number, forOrder: string, payment: PaymentRead) => {
      if (forOrder !== orderRef.current || seq < appliedSeq.current) return;
      appliedSeq.current = seq;
      if (!payment) return;
      setPaymentStatus(payment.status);
      setMessage(passengerPaymentDisplay(payment.status).label);
    },
    [],
  );

  const readAuthority = useCallback(async () => {
    const forOrder = orderRef.current;
    const seq = ++requestSeq.current;
    try {
      const response = await fetch(
        `/api/passenger-app/review-demo/rides/${encodeURIComponent(forOrder)}/record`,
        { cache: "no-store" },
      );
      if (!response.ok) return;
      const body = await response.json().catch(() => null);
      // Same getPassengerRideById authority view the ride page renders.
      applyPayment(
        seq,
        forOrder,
        (body?.data?.ride?.payment ?? null) as PaymentRead,
      );
    } catch {
      // A failed background read keeps the last authoritative message.
    } finally {
      if (forOrder === orderRef.current && seq === requestSeq.current)
        setChecking(false);
    }
  }, [applyPayment]);

  useEffect(() => {
    // Never carry order A's payment message onto order B.
    setMessage("");
    setChecking(false);
    setPaymentStatus(undefined);
    appliedSeq.current = requestSeq.current;
    if (!review) return;
    void readAuthority();
    const onVisible = () => {
      if (document.visibilityState === "visible") void readAuthority();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [orderId, review, readAuthority]);

  const terminal =
    paymentStatus !== undefined && TERMINAL_PAYMENT_STATUSES.has(paymentStatus);
  const watchRating = review && !terminal && paymentStatus !== "captured";
  useEffect(() => {
    if (!watchRating) return;
    const ride = controls.current?.nextElementSibling;
    if (!ride?.matches("main")) return;
    // The mount read covers the initial screen. Only react to a transition
    // committed by this sibling, not star selection or other screen updates.
    let previous = ratingPhase(ride, orderId);
    const observer = new MutationObserver(() => {
      if (orderRef.current !== orderId) return;
      const phase = ratingPhase(ride, orderId);
      if (!phase || phase === previous) return;
      previous = phase;
      if (phase === "unavailable") return;
      setChecking(true);
      void readAuthority();
    });
    observer.observe(ride, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => observer.disconnect();
  }, [orderId, watchRating, readAuthority]);

  useEffect(() => {
    if (!review || terminal) return;
    const timer = setInterval(() => {
      void readAuthority();
    }, REVIEW_PAYMENT_SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [orderId, review, terminal, readAuthority]);

  if (!review) return null;
  return (
    <section ref={controls} aria-label={t.rideLabel} style={{ padding: 12 }}>
      <p>
        {t.realOrderId}
        <output data-testid="review-order-id">{orderId}</output>
      </p>
      <p>{t.rideNotice}</p>
      <button
        disabled={busy}
        onClick={async () => {
          if (busy) return;
          setBusy(true);
          const forOrder = orderId;
          const seq = ++requestSeq.current;
          try {
            const response = await fetch(
              `/api/passenger-app/review-demo/rides/${encodeURIComponent(forOrder)}/retry-payment`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: "{}",
              },
            );
            if (!response.ok) throw new Error("retry_failed");
            const body = await response.json().catch(() => null);
            const payment = (body?.data?.payment ?? null) as PaymentRead;
            // Show the authoritative same-order payment state the retry call
            // just read back, not a stale "queued" message after it resolves.
            if (forOrder !== orderRef.current || seq < appliedSeq.current)
              return;
            appliedSeq.current = seq;
            setPaymentStatus(payment?.status);
            setMessage(passengerPaymentDisplay(payment?.status).label);
          } catch {
            if (forOrder === orderRef.current && seq >= appliedSeq.current) {
              appliedSeq.current = seq;
              setMessage(t.retryFailed);
            }
          } finally {
            if (forOrder === orderRef.current && seq === requestSeq.current)
              setChecking(false);
            setBusy(false);
          }
        }}
      >
        {t.retryPayment}
      </button>
      <p role="status">
        {checking ? t.checkingPayment : localizePassengerText(message, locale)}
      </p>
      <Link href={`/review/records/${encodeURIComponent(orderId)}`}>
        {t.downloadRecord}
      </Link>
    </section>
  );
}
