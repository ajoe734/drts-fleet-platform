"use client";
import { usePassengerLocale, usePassengerMessages } from "../../lib/i18n";
import { localizePassengerText } from "../../lib/locale-presentation";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { useReviewDemo, useTrialMode } from "./review-context";
import { passengerPaymentDisplay } from "../../../../packages/passenger-client/src/payment/state";

// Re-read cadence for the same-order payment authority while it can still
// move (failed/authorized/manual_recovery/captured/no charge yet). Async paths
// such as the scheduled retry executor, a PSP callback or a completed refund
// (captured -> refunded) change it without this page, and this control does
// not subscribe to the ride SSE stream.
export const REVIEW_PAYMENT_SYNC_INTERVAL_MS = 10_000;
export const REVIEW_RATING_CONFIRM_SYNC_TIMEOUT_MS = 5_000;
// Only refunded is terminal: no charge or refund write path leaves it.
const TERMINAL_PAYMENT_STATUSES = new Set(["refunded"]);

type PaymentRead = { status?: string } | null;

export type ReviewRideSyncHandler = (
  reason: "available" | "confirmation",
) => Promise<void> | undefined;

export type ReviewRideSyncBridge = {
  register: (orderId: string, handler: ReviewRideSyncHandler) => () => void;
};

export const ReviewRideSyncContext = createContext<ReviewRideSyncBridge | null>(
  null,
);

export function ReviewRideControls({ orderId }: { orderId: string }) {
  const { review: t } = usePassengerMessages();
  const { locale } = usePassengerLocale();
  const syncBridge = useContext(ReviewRideSyncContext);

  // The trial shows its own test-driver controls without the rehearsal UUID.
  const trial = useTrialMode();
  const review = useReviewDemo() && !trial;
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState("");
  const [paymentStatus, setPaymentStatus] = useState<string | undefined>();
  // Every authority read gets a sequence number; only the newest one may
  // write, so a slow earlier read never overwrites a later captured state.
  const requestSeq = useRef(0);
  const appliedSeq = useRef(0);
  const checkingSeq = useRef(0);
  const orderRef = useRef(orderId);
  orderRef.current = orderId;
  const paymentStatusRef = useRef<string | undefined>(undefined);
  const checkingRef = useRef(false);
  const confirmationSyncRef = useRef<{
    orderId: string;
    readPromise: Promise<void>;
    promise: Promise<void>;
  } | null>(null);
  const pendingWaitCleanupsRef = useRef<Set<() => void>>(new Set());

  const updateChecking = useCallback((next: boolean) => {
    checkingRef.current = next;
    setChecking(next);
  }, []);

  const clearPendingWaits = useCallback(() => {
    confirmationSyncRef.current = null;
    const cleanups = [...pendingWaitCleanupsRef.current];
    pendingWaitCleanupsRef.current.clear();
    for (const cleanup of cleanups) cleanup();
  }, []);

  const applyPayment = useCallback(
    (seq: number, forOrder: string, payment: PaymentRead) => {
      if (forOrder !== orderRef.current || seq < appliedSeq.current)
        return false;
      appliedSeq.current = seq;
      if (!payment) return false;
      paymentStatusRef.current = payment.status;
      setPaymentStatus(payment.status);
      setMessage(passengerPaymentDisplay(payment.status).label);
      return true;
    },
    [],
  );

  const readAuthority = useCallback(
    async (options?: {
      showChecking?: boolean;
      invalidateCapturedOnFailure?: boolean;
    }) => {
      const forOrder = orderRef.current;
      const seq = ++requestSeq.current;
      if (options?.showChecking) {
        checkingSeq.current = seq;
        updateChecking(true);
      }
      let applied = false;
      try {
        const response = await fetch(
          `/api/passenger-app/review-demo/rides/${encodeURIComponent(forOrder)}/record`,
          { cache: "no-store" },
        );
        if (!response.ok) return;
        const body = await response.json().catch(() => null);
        const responseOrderId = body?.data?.ride?.order?.orderId;
        if (typeof responseOrderId === "string" && responseOrderId !== forOrder)
          return;
        // Same getPassengerRideById authority view the ride page renders.
        applied = applyPayment(
          seq,
          forOrder,
          (body?.data?.ride?.payment ?? null) as PaymentRead,
        );
      } catch {
        // A failed background read keeps the last authoritative message.
      } finally {
        if (
          !applied &&
          options?.invalidateCapturedOnFailure &&
          forOrder === orderRef.current &&
          seq >= appliedSeq.current &&
          paymentStatusRef.current === "captured"
        ) {
          appliedSeq.current = seq;
          paymentStatusRef.current = undefined;
          setPaymentStatus(undefined);
          setMessage(passengerPaymentDisplay(undefined).label);
        }
        if (
          forOrder === orderRef.current &&
          (seq === checkingSeq.current ||
            (applied && seq >= checkingSeq.current))
        ) {
          updateChecking(false);
        }
      }
    },
    [applyPayment, updateChecking],
  );

  const syncPaymentAuthority = useCallback<ReviewRideSyncHandler>(
    (reason) => {
      if (!review) return undefined;
      const forOrder = orderRef.current;
      const currentStatus = paymentStatusRef.current;
      if (
        currentStatus !== undefined &&
        TERMINAL_PAYMENT_STATUSES.has(currentStatus)
      ) {
        return undefined;
      }
      if (
        reason === "available" &&
        currentStatus === "captured" &&
        !checkingRef.current
      ) {
        return undefined;
      }
      if (reason === "available") {
        void readAuthority({ showChecking: true });
        return undefined;
      }
      if (confirmationSyncRef.current?.orderId === forOrder) {
        return confirmationSyncRef.current.promise;
      }
      const readPromise = readAuthority({
        showChecking: true,
        invalidateCapturedOnFailure: true,
      });
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let resolveWait!: () => void;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        pendingWaitCleanupsRef.current.delete(finish);
        if (confirmationSyncRef.current?.readPromise === readPromise) {
          confirmationSyncRef.current = null;
        }
        resolveWait();
      };
      const bounded = new Promise<void>((resolve) => {
        resolveWait = resolve;
      });
      pendingWaitCleanupsRef.current.add(finish);
      timer = setTimeout(finish, REVIEW_RATING_CONFIRM_SYNC_TIMEOUT_MS);
      confirmationSyncRef.current = {
        orderId: forOrder,
        readPromise,
        promise: bounded,
      };
      void readPromise.finally(finish);
      return bounded;
    },
    [review, readAuthority],
  );

  useEffect(() => {
    if (!syncBridge || !review) return;
    return syncBridge.register(orderId, syncPaymentAuthority);
  }, [syncBridge, orderId, review, syncPaymentAuthority]);

  useEffect(() => {
    // Never carry order A's payment message onto order B.
    setMessage("");
    updateChecking(false);
    paymentStatusRef.current = undefined;
    setPaymentStatus(undefined);
    appliedSeq.current = requestSeq.current;
    checkingSeq.current = requestSeq.current;
    clearPendingWaits();
    if (!review) return;
    void readAuthority();
    const onVisible = () => {
      if (document.visibilityState === "visible") void readAuthority();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      clearPendingWaits();
    };
  }, [orderId, review, readAuthority, updateChecking, clearPendingWaits]);

  const terminal =
    paymentStatus !== undefined && TERMINAL_PAYMENT_STATUSES.has(paymentStatus);

  useEffect(() => {
    if (!review || terminal) return;
    const timer = setInterval(() => {
      void readAuthority();
    }, REVIEW_PAYMENT_SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [orderId, review, terminal, readAuthority]);

  if (!review) return null;
  return (
    <section aria-label={t.rideLabel} style={{ padding: 12 }}>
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
            const responseOrderId =
              body?.data?.order?.orderId ?? body?.data?.ride?.order?.orderId;
            if (
              typeof responseOrderId === "string" &&
              responseOrderId !== forOrder
            ) {
              return;
            }
            const payment = (body?.data?.payment ?? null) as PaymentRead;
            // Show the authoritative same-order payment state the retry call
            // just read back, not a stale "queued" message after it resolves.
            if (forOrder !== orderRef.current || seq < appliedSeq.current)
              return;
            appliedSeq.current = seq;
            paymentStatusRef.current = payment?.status;
            setPaymentStatus(payment?.status);
            setMessage(passengerPaymentDisplay(payment?.status).label);
          } catch {
            if (forOrder === orderRef.current && seq >= appliedSeq.current) {
              appliedSeq.current = seq;
              paymentStatusRef.current = undefined;
              setPaymentStatus(undefined);
              setMessage(t.retryFailed);
            }
          } finally {
            if (forOrder === orderRef.current && seq >= checkingSeq.current) {
              checkingSeq.current = seq;
              updateChecking(false);
            }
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
