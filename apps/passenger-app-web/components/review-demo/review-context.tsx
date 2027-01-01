"use client";
import { usePassengerLocale, usePassengerMessages } from "../../lib/i18n";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { isDemoMode, subscribeDemo } from "../../lib/demo/store";
import { isTrialMode, subscribeTrial } from "../../lib/trial/store";
import { passengerChrome } from "../../lib/passenger-presentation";

import {
  ReviewPaymentContext,
  type ReviewPaymentProvider,
} from "../payment/review-payment-context";
import { paymentNotice } from "./translations";

const ReviewContext = createContext(false);
const ReviewPendingContext = createContext(false);
const OpsUrlContext = createContext("");
const TrialContext = createContext(false);
export const useReviewDemo = () => useContext(ReviewContext);
export const useReviewDemoPending = () => useContext(ReviewPendingContext);
export const useReviewOpsUrl = () => useContext(OpsUrlContext);
/** The review backend presented as the self-serve trial (see lib/trial). */
export const useTrialMode = () => useContext(TrialContext);

const stripLink = {
  color: passengerChrome.shell,
  textDecoration: "none",
  fontWeight: 600,
} as const;

/** One quiet line above the app: the trial is a test environment, and where
 * to go next. The app's own screens stay as the plan draws them. */
function TrialStrip() {
  const { trial: trialT } = usePassengerMessages();
  const { locale } = usePassengerLocale();

  return (
    <aside
      aria-label={trialT.bannerLabel}
      style={{
        maxWidth: 430,
        margin: "0 auto",
        padding: "6px 14px",
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        columnGap: 10,
        rowGap: 2,
        fontSize: 12,
        lineHeight: 1.5,
        color: passengerChrome.muted,
        fontFamily: passengerChrome.fontFamily,
      }}
    >
      <span>
        <strong style={{ color: passengerChrome.text }}>
          {trialT.bannerTitle}
        </strong>
        {locale === "en-US" ? ": " : "："}
        {trialT.bannerBody}
      </span>
      <nav style={{ display: "flex", gap: 10, marginLeft: "auto" }}>
        <Link href="/" style={stripLink}>
          {trialT.bookingNav}
        </Link>
        <Link href="/rides" style={stripLink}>
          {trialT.historyNav}
        </Link>
        <Link href="/account/payment-methods" style={stripLink}>
          {trialT.paymentNav}
        </Link>
        <Link href="/trial" style={stripLink}>
          {trialT.restart}
        </Link>
      </nav>
    </aside>
  );
}

export function ReviewDemoProvider({ children }: { children: ReactNode }) {
  const { review: t } = usePassengerMessages();

  const { locale } = usePassengerLocale();
  const pathname = usePathname();
  const [documentPath] = useState(pathname);
  const demoEntry =
    pathname === "/demo" || pathname?.startsWith("/demo/") === true;
  const trialEntry =
    pathname === "/trial" || pathname?.startsWith("/trial/") === true;
  const [enabled, setEnabled] = useState(false);
  const [pending, setPending] = useState(true);
  const [localDemo, setLocalDemo] = useState(false);
  const [trialFlag, setTrialFlag] = useState(false);
  const [provider, setProvider] = useState<ReviewPaymentProvider>(null);
  const [opsUrl, setOpsUrl] = useState("");
  useEffect(() => {
    const update = () => setLocalDemo(isDemoMode());
    update();
    return subscribeDemo(update);
  }, []);
  useEffect(() => {
    const update = () => setTrialFlag(isTrialMode());
    update();
    return subscribeTrial(update);
  }, []);
  useEffect(() => {
    // The existing local demo never needs a backend, including its initial
    // entry before startDemo and reloads of a persisted local journey.
    if (demoEntry || isDemoMode()) return;
    let active = true;
    let settled = false;
    const controller = new AbortController();
    setPending(true);
    const timeout = setTimeout(() => {
      settle(null);
      controller.abort();
    }, 30_000);
    function settle(
      body: {
        data?: {
          enabled?: boolean;
          payment_provider?: unknown;
          ops_url?: string;
          opsUrl?: string;
        };
      } | null,
    ) {
      if (!active || settled) return;
      settled = true;
      clearTimeout(timeout);
      setEnabled(body?.data?.enabled === true);
      const payment = body?.data?.payment_provider;
      setProvider(payment === "fake" || payment === "ecpay" ? payment : null);
      const url = body?.data?.ops_url ?? body?.data?.opsUrl;
      if (typeof url === "string" && /^https?:\/\//.test(url)) setOpsUrl(url);
      setPending(false);
    }
    void fetch("/api/passenger-app/review-demo/config", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => (response.ok ? response.json() : null))
      .then(settle)
      .catch(() => settle(null));
    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [demoEntry, localDemo]);
  const review = enabled && !localDemo && !demoEntry;
  const trial = review && (trialFlag || trialEntry);
  // Next links and history navigation keep the document CSP. Only PM-02
  // allows the Stage SDK, and only ordinary pages allow the map scripts.
  const paymentPath = "/account/payment-methods";
  const needsNewDocument =
    documentPath === paymentPath
      ? pathname !== paymentPath
      : pathname === paymentPath && review && provider === "ecpay";
  useEffect(() => {
    if (needsNewDocument) window.location.reload();
  }, [needsNewDocument]);
  // Do not mount the destination or run its effects under the old policy.
  if (needsNewDocument) return null;
  return (
    <ReviewContext.Provider value={review}>
      <ReviewPendingContext.Provider
        value={pending && !localDemo && !demoEntry}
      >
        <OpsUrlContext.Provider value={opsUrl}>
          <TrialContext.Provider value={trial}>
            {trial && !trialEntry && <TrialStrip />}
            {review && !trial && (
              <aside
                aria-label={t.bannerLabel}
                style={{ background: "#fff3cd", padding: 12, fontSize: 13 }}
              >
                <strong>{t.bannerTitle}</strong>
                <p>
                  {t.bannerSimulation}{" "}
                  {provider && paymentNotice[locale][provider]}
                </p>
                <p>{t.leadTimeNotice}</p>
                <nav
                  style={{ display: "flex", flexWrap: "wrap", gap: "6px 12px" }}
                >
                  <Link href="/review">{t.reviewNav}</Link>
                  <Link href="/">{t.bookingNav}</Link>
                  <Link href="/rides">{t.historyNav}</Link>
                  <Link href="/account/payment-methods">{t.paymentNav}</Link>
                </nav>
              </aside>
            )}
            <ReviewPaymentContext.Provider
              value={review && !pending ? provider : null}
            >
              {children}
            </ReviewPaymentContext.Provider>
          </TrialContext.Provider>
        </OpsUrlContext.Provider>
      </ReviewPendingContext.Provider>
    </ReviewContext.Provider>
  );
}
