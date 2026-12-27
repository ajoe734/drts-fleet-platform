"use client";
import { usePassengerAuth, usePassengerMessages } from "../../lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PassengerAccount } from "@drts/passenger-client";
import type { PassengerAuthClient } from "../../lib/auth/client";
import { clearOtpState } from "../../lib/auth/otp-state";

import { AuthScreen, AuthAlert, P5Btn, P5 } from "./ui";
import { P5Title } from "../p5-ui";
import { isDemoMode } from "../../lib/demo/store";

import { useReviewDemo, useTrialMode } from "../review-demo/review-context";

function legalConfig(review: boolean, trial = false) {
  if (isDemoMode())
    return {
      termsUrl: "/demo/terms",
      privacyUrl: "/demo/privacy",
      termsVersion: "demo-terms-v1",
      privacyVersion: "demo-privacy-v1",
      ready: true,
      demo: true,
    };
  if (review)
    return {
      // The trial presents the same review terms version without the
      // rehearsal wording.
      termsUrl: trial ? "/trial/terms" : "/review/terms",
      privacyUrl: trial ? "/trial/terms" : "/review/terms",
      termsVersion: "review-terms-v1",
      privacyVersion: "review-privacy-v1",
      ready: true,
      demo: false,
    };
  const termsUrl = process.env.NEXT_PUBLIC_TERMS_URL ?? "";
  const privacyUrl = process.env.NEXT_PUBLIC_PRIVACY_URL ?? "";
  const termsVersion = process.env.NEXT_PUBLIC_TERMS_VERSION ?? "";
  const privacyVersion = process.env.NEXT_PUBLIC_PRIVACY_VERSION ?? "";
  const safeUrl = (url: string) => {
    try {
      return new URL(url).protocol === "https:";
    } catch {
      return false;
    }
  };
  return {
    demo: false,
    termsUrl,
    privacyUrl,
    termsVersion,
    privacyVersion,
    ready:
      !!termsVersion &&
      !!privacyVersion &&
      safeUrl(termsUrl) &&
      safeUrl(privacyUrl),
  };
}
export function ConsentGate({
  client,
  onAccepted,
  onRefused,
}: {
  client: PassengerAuthClient;
  onAccepted: () => void;
  onRefused: () => void;
}) {
  const {
    demoLocal: DEMO_T,
    trial: trialT,
    review: reviewText,
  } = usePassengerMessages();
  const { t } = usePassengerAuth();

  const review = useReviewDemo();
  const trial = useTrialMode();
  const [account, setAccount] = useState<PassengerAccount | null>(null);
  const [checked, setChecked] = useState(false);
  const [pending, setPending] = useState(false);
  const activeRequest = useRef<symbol | null>(null);
  const beginRequest = useCallback(() => {
    if (activeRequest.current !== null) return null;
    const request = Symbol();
    activeRequest.current = request;
    setPending(true);
    const isCurrent = () => activeRequest.current === request;
    return {
      isCurrent,
      finish() {
        if (!isCurrent()) return;
        activeRequest.current = null;
        setPending(false);
      },
    };
  }, []);
  const acceptedRef = useRef(onAccepted);
  acceptedRef.current = onAccepted;
  const [error, setError] = useState("");
  const config = legalConfig(review, trial);
  const load = useCallback(async () => {
    const request = beginRequest();
    if (!request) return;
    setError("");
    try {
      const result = await client.getAccount();
      if (!request.isCurrent()) return;
      setAccount(result);
      if (
        config.ready &&
        result.termsVersion === config.termsVersion &&
        result.privacyVersion === config.privacyVersion
      )
        acceptedRef.current();
    } catch {
      if (!request.isCurrent()) return;
      setAccount(null);
      setError(t("consentReadFailed"));
    } finally {
      request.finish();
    }
  }, [
    beginRequest,
    client,
    config.ready,
    config.termsVersion,
    config.privacyVersion,
  ]);
  useEffect(() => {
    void load();
    return () => {
      activeRequest.current = null;
    };
  }, [load]);
  const submit = async () => {
    if (!checked || !config.ready || !account) return;
    const request = beginRequest();
    if (!request) return;
    setError("");
    try {
      const current = await client.getAccount();
      if (!request.isCurrent()) return;
      if (current.drtsPassengerId !== account.drtsPassengerId)
        throw new Error("Session changed");
      const response = await client.updateAccount({
        termsVersion: config.termsVersion,
        privacyVersion: config.privacyVersion,
      });
      if (!request.isCurrent()) return;
      if (
        response.account.termsVersion !== config.termsVersion ||
        response.account.privacyVersion !== config.privacyVersion ||
        response.account.drtsPassengerId !== account.drtsPassengerId
      )
        throw new Error("Consent not persisted");
      onAccepted();
    } catch {
      if (request.isCurrent()) setError(t("consentWriteFailed"));
    } finally {
      request.finish();
    }
  };
  const refuse = async () => {
    const request = beginRequest();
    if (!request) return;
    try {
      await client.logout();
      if (!request.isCurrent()) return;
      clearOtpState();
      onRefused();
    } catch {
      if (request.isCurrent()) setError(t("failed"));
    } finally {
      request.finish();
    }
  };
  return (
    <AuthScreen title={<P5Title>{t("firstLogin")}</P5Title>}>
      {config.demo && <AuthAlert kind="warn">{DEMO_T.consentNotice}</AuthAlert>}
      {review && (
        <AuthAlert kind="warn">
          {trial ? trialT.consentNotice : reviewText.ordinaryConsentNotice}
        </AuthAlert>
      )}
      <div style={{ fontSize: 16, fontWeight: 700 }}>{t("consentHeading")}</div>
      <div style={{ flex: 1, fontSize: 14, lineHeight: 1.6 }}>
        {t("consentIntro")}
      </div>
      {!config.ready && (
        <AuthAlert kind="warn">{t("legalUnavailable")}</AuthAlert>
      )}
      {error && <AuthAlert>{error}</AuthAlert>}
      {!account && (
        <P5Btn disabled={pending} onClick={load}>
          {pending ? t("load") : t("retry")}
        </P5Btn>
      )}
      <label
        style={{
          display: "flex",
          gap: 8,
          alignItems: "flex-start",
          fontSize: 14,
        }}
      >
        <input
          type="checkbox"
          checked={checked}
          disabled={pending || !account || !config.ready}
          onChange={(event) => setChecked(event.target.checked)}
          style={{ marginTop: 4 }}
        />
        <span>
          {t("consent")}{" "}
          {config.ready ? (
            <a
              href={config.termsUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: P5.brand, textDecoration: "underline" }}
            >
              {t("terms")}
            </a>
          ) : (
            t("terms")
          )}{" "}
          {t("and")}{" "}
          {config.ready ? (
            <a
              href={config.privacyUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: P5.brand, textDecoration: "underline" }}
            >
              {t("privacy")}
            </a>
          ) : (
            t("privacy")
          )}
        </span>
      </label>
      <P5Btn
        kind="primary"
        icon="check"
        disabled={pending || !checked || !account || !config.ready}
        onClick={submit}
      >
        {t("continue")}
      </P5Btn>
      <P5Btn kind="ghost" disabled={pending} onClick={refuse}>
        {t("refuse")}
      </P5Btn>
    </AuthScreen>
  );
}
