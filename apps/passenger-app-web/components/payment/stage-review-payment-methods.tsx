"use client";

import { useRef, useState } from "react";
import {
  PassengerPaymentClient,
  type PassengerPaymentFieldsAvailability,
} from "@drts/passenger-client";
import { usePassengerLocale } from "../../lib/i18n";
import { passengerFetch } from "../../lib/runtime-fetch";
import { ECPAY_ACTION_ORIGINS, ECPAY_WEB_SDK_URLS } from "./ecpay-csp";
import {
  EcpayHostedFields,
  fetchEcpayBindingSession,
} from "./ecpay-hosted-fields";
import { PaymentMethodsScreen } from "./payment-methods-screen";

const stageOrigins = ECPAY_ACTION_ORIGINS.filter((origin) =>
  origin.endsWith("-stage.ecpay.com.tw"),
);

async function fetchStageSession() {
  // Same-origin GET omits Origin. The BFF verifies it on POST before the
  // server chooses the browser's 3DS return URL for GetTokenbyBindingCard.
  const session = await fetchEcpayBindingSession(passengerFetch, "POST");
  if (
    session.provider !== "ecpay" ||
    session.sandbox !== true ||
    session.serverType !== "Stage" ||
    !session.sdkScriptUrl ||
    new URL(session.sdkScriptUrl).origin !==
      new URL(ECPAY_WEB_SDK_URLS.Stage).origin ||
    !session.approvedActionOrigins?.length ||
    !session.approvedActionOrigins.every((origin) =>
      stageOrigins.includes(origin),
    )
  )
    throw new Error("review_requires_ecpay_stage");
  return session;
}

/** Use the existing PM-02 screen and its account recheck for both review and trial. */
export function StageReviewPaymentMethods({ trial }: { trial: boolean }) {
  const { locale } = usePassengerLocale();
  const english = locale === "en-US";
  const retry = useRef(false);
  const [fields, setFields] = useState<PassengerPaymentFieldsAvailability>({
    status: "unavailable",
  });
  const [origins, setOrigins] = useState<readonly string[]>([]);
  const [client] = useState(
    () =>
      new PassengerPaymentClient({
        baseUrl: "",
        fetchFn: (url, init) =>
          passengerFetch(
            retry.current &&
              init?.method === "POST" &&
              url === "/api/passenger-app/payment-methods"
              ? url + "?review_capture=retry_once"
              : url,
            init,
          ),
      }),
  );

  return (
    <>
      <p>
        {english
          ? "ECPay Stage. Use only a public test card. No real charge will be made."
          : "綠界測試環境。請只使用綠界公開測試卡，不會實際扣款。"}
      </p>
      {!trial && (
        <label>
          {english ? "ECPay Stage scenario" : "綠界測試情境"}
          <select
            aria-label={english ? "ECPay Stage scenario" : "綠界測試情境"}
            defaultValue="success"
            onChange={(event) => {
              retry.current = event.target.value === "retry_once";
            }}
          >
            <option value="success">
              {english ? "Submit to Stage" : "送至綠界測試環境"}
            </option>
            <option value="retry_once">
              {english
                ? "Interrupt before sending, then retry on schedule"
                : "首次送出前中斷，依原排程重試"}
            </option>
          </select>
        </label>
      )}
      <PaymentMethodsScreen
        client={client}
        fields={fields}
        hostedFieldsView={
          <EcpayHostedFields
            fetchSession={fetchStageSession}
            onReady={setFields}
            onSessionLoaded={(session) =>
              setOrigins(session.approvedActionOrigins ?? [])
            }
          />
        }
        approvedActionOrigins={origins}
      />
    </>
  );
}
