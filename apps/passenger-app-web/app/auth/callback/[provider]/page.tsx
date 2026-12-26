"use client";
import { usePassengerAuth } from "../../../../lib/i18n";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useParams, useSearchParams } from "next/navigation";
import { createAuthClient } from "../../../../lib/auth/client";
import {
  clearAuthReturnTarget,
  consumeAuthReturnPath,
  loginPath,
} from "../../../../lib/auth/return-path";
import {
  AuthScreen,
  AuthAlert,
  P5Btn,
  P5,
} from "../../../../components/auth/ui";
import { ConsentGate } from "../../../../components/auth/consent-gate";
import { PassengerApiError } from "@drts/passenger-client";
import {
  buildNativePassengerOAuthReturnUrl,
  redirectToNativePassengerApp,
} from "../../native-oauth-return";

function OAuthCallbackContent() {
  const { t } = usePassengerAuth();

  const router = useRouter();
  const params = useParams();
  const search = useSearchParams();
  const [client] = useState(createAuthClient);
  const processed = useRef(false);
  const acceptedReturnPath = useRef<string | null>(null);
  const [consent, setConsent] = useState(false);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const nativeReturnUrl = buildNativePassengerOAuthReturnUrl(
    params.provider,
    search,
  );
  const accepted = useCallback(() => {
    if (acceptedReturnPath.current === null) {
      acceptedReturnPath.current = consumeAuthReturnPath();
    }
    router.push(acceptedReturnPath.current);
  }, [router]);
  useEffect(() => {
    if (processed.current) return;
    processed.current = true;
    if (nativeReturnUrl) {
      redirectToNativePassengerApp(nativeReturnUrl);
      setPending(false);
      return;
    }
    const provider = params.provider;
    const state = search.get("state");
    if (
      (provider !== "google" &&
        provider !== "facebook" &&
        provider !== "line") ||
      !state
    ) {
      clearAuthReturnTarget();
      setError(t("oauthFailed"));
      setPending(false);
      return;
    }
    const code = search.get("code");
    const refusal = search.get("error");
    // Always consume/clear BFF binding, including provider refusal. Query transactionId is ignored.
    void client
      .oauthCallback(provider, {
        state,
        ...(code ? { code } : {}),
        ...(refusal ? { error: refusal } : {}),
      })
      .then((result) => {
        if (result.result === "linked") {
          clearAuthReturnTarget();
          router.push("/account");
        } else if (result.result === "logged_in") setConsent(true);
        else throw new Error("Invalid callback result");
      })
      .catch((err) => {
        clearAuthReturnTarget();
        const isConflict =
          err instanceof PassengerApiError && err.code === "conflict";
        setConflict(isConflict);
        setError(
          isConflict
            ? t("conflict")
            : refusal === "access_denied"
              ? t("denied")
              : t("oauthFailed"),
        );
      })
      .finally(() => setPending(false));
  }, [client, nativeReturnUrl, params.provider, router, search]);
  if (nativeReturnUrl)
    return (
      <AuthScreen title={t("oauth")}>
        <div
          role="status"
          data-testid="native-oauth-return-status"
          style={{ color: P5.mut, margin: "auto 0", textAlign: "center" }}
        >
          {search.get("error") === "access_denied"
            ? t("denied")
            : t("oauthProcessing")}
        </div>
        <a
          href={nativeReturnUrl}
          data-testid="native-oauth-return-link"
          style={{
            display: "block",
            textAlign: "center",
            padding: "12px 16px",
            borderRadius: 12,
            background: P5.brand,
            color: "#fff",
            fontWeight: 700,
            textDecoration: "none",
          }}
        >
          {t("returnToPassengerApp")}
        </a>
      </AuthScreen>
    );
  if (consent)
    return (
      <ConsentGate
        client={client}
        onAccepted={accepted}
        onRefused={() => {
          clearAuthReturnTarget();
          router.push(loginPath());
        }}
      />
    );
  return (
    <AuthScreen title={conflict ? t("linkFailed") : t("oauth")}>
      {pending ? (
        <div
          role="status"
          style={{ color: P5.mut, margin: "auto 0", textAlign: "center" }}
        >
          {t("oauthProcessing")}
        </div>
      ) : error ? (
        <>
          <AuthAlert
            kind={search.get("error") === "access_denied" ? "warn" : "danger"}
          >
            {error}
          </AuthAlert>
          <P5Btn
            kind="primary"
            onClick={() => router.push(conflict ? "/account" : loginPath())}
          >
            {t("back")}
          </P5Btn>
        </>
      ) : (
        <div role="status">{t("oauthSuccess")}</div>
      )}
    </AuthScreen>
  );
}

export default function OAuthCallbackPage() {
  const { t } = usePassengerAuth();

  return (
    <Suspense
      fallback={
        <AuthScreen title={t("oauth")}>
          <div role="status">{t("oauthProcessing")}</div>
        </AuthScreen>
      }
    >
      <OAuthCallbackContent />
    </Suspense>
  );
}
