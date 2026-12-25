/**
 * Minimal runner-local harness page for the ECPay WEB JS SDK and the product
 * payment-method controller endpoints.
 *
 * Runs only inside the GitHub-hosted runner job (never on the development VM).
 * It serves one static page on 127.0.0.1 that loads the same jQuery and Stage
 * SDK URLs the merged passenger component uses (ecpay-csp.js), calls the same
 * SDK sequence as `EcpayHostedFields` / `createEcpayHostedFieldsPort`
 * (`initialize(serverType, 1)` → `addBindingCard(token, Language.zhTW)` →
 * `getBindCardPayToken`), and exposes the passenger UI buttons (`綁定卡片` and
 * `前往付款商安全驗證`) wired to `/api/passenger-app/payment-methods` when
 * `startHarness(serverType, { apiOrigin })` proxies `/api/*` to the mounted
 * NestJS `PaymentMethodController`. Card data is typed only inside ECPay's
 * iframe; this page and the Node process never receive it.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { expect as playwrightExpect, Page } from "@playwright/test";
import {
  ECPAY_JQUERY_URL,
  ECPAY_WEB_SDK_URLS,
} from "../../../apps/passenger-app-web/components/payment/ecpay-csp";
import {
  completeStageThreeD,
  fillStageCard,
  pageShowsFullCardNumber,
} from "./ecpay-browser";
import { EVIDENCE_DIR, STAGE_TEST_CARD, digest12 } from "./evidence";
import { forwardOrderResult, type StageFlow } from "./product-order-harness";

const ORDER_RESULT_PATH =
  /\/api\/passenger-app\/payment-methods\/ecpay\/order-result(?:[?#]|$)/;

export interface HarnessServer {
  origin: string;
  close(): Promise<void>;
}

export interface HarnessPayTokenResult {
  rtnCode: number | null;
  rtnMsg: string | null;
  payToken: string | null;
  merchantTradeNo: string | null;
  errorMessage: string | null;
}

export interface HarnessSessionMountResult {
  httpStatus: number;
  mountResult: string | null;
  provider: string | null;
  serverType: string | null;
  sandbox: boolean | null;
  merchantToken: string | null;
  tokenExpireDate: string | null;
  rawSnakeCaseMerchantTokenPresent: boolean;
  rawCamelCaseMerchantTokenPresent: boolean;
  approvedActionOrigins: string[];
}

export interface HarnessBindFlowResult {
  payTokenResult: HarnessPayTokenResult;
  accepted: boolean;
  bindHttpStatus: number | null;
  bindResponse: {
    status?: string;
    next_action_url?: string;
    nextActionUrl?: string;
    operation_key?: string;
    operationKey?: string;
    method?: Record<string, unknown>;
    error?: { code?: string; message?: string };
  } | null;
}

export function harnessHtml(serverType: "Stage" | "Prod"): string {
  const sdkUrl = ECPAY_WEB_SDK_URLS[serverType];
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DRTS ECPay Stage sandbox harness</title>
<script src="${ECPAY_JQUERY_URL}"></script>
<script src="${sdkUrl}"></script>
<style>body{font-family:sans-serif;margin:16px;max-width:640px}#status{color:#555}.actions{margin-top:12px;display:flex;gap:12px;align-items:center}</style>
</head>
<body>
<h1>DRTS ECPay Stage binding harness</h1>
<p>PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123 · hosted runner only · card data stays in the ECPay iframe.</p>
<p id="status">loading</p>
<div id="ECPayPayment"></div>
<div class="actions">
  <button id="drts-bind-card-btn" type="button">綁定卡片</button>
  <a id="drts-3ds-verify-link" href="#" style="display:none">前往付款商安全驗證</a>
</div>
<script>
(function () {
  function setStatus(text) { document.getElementById("status").textContent = text; }
  var activeAccessToken = null;
  var lastBindFlowValue = null;
  var pendingBindPromise = null;

  var acceptedPayTokenRule = function (result) {
    if (!result || result.errorMessage) return null;
    var rtnCode = result.rtnCode === null || result.rtnCode === undefined ? 1 : result.rtnCode;
    var token = (result.payToken || "").trim();
    if (
      rtnCode !== 1 ||
      token.length < 16 ||
      token.length > 2048 ||
      !/^[A-Za-z0-9_.:-]+$/.test(token) ||
      /^[0-9 -]+$/.test(token)
    ) {
      return null;
    }
    return token;
  };

  window.__drtsHarness = {
    sdkLoaded: function () { return !!(window.ECPay && typeof window.ECPay.initialize === "function"); },
    setAccessToken: function (token) { activeAccessToken = token; },
    mount: function (token, serverType) {
      return new Promise(function (resolve, reject) {
        var sdk = window.ECPay;
        if (!sdk || typeof sdk.initialize !== "function" || typeof sdk.addBindingCard !== "function") {
          reject(new Error("ecpay_sdk_unavailable"));
          return;
        }
        sdk.initialize(serverType, 1, function (errMsg) {
          if (errMsg) { reject(new Error("initialize:" + String(errMsg))); return; }
          var lang = (sdk.Language && sdk.Language.zhTW) || "zh-TW";
          sdk.addBindingCard(token, lang, function (errMsg2) {
            if (errMsg2) { reject(new Error("addBindingCard:" + String(errMsg2))); return; }
            setStatus("ready");
            resolve("ready");
          });
        });
      });
    },
    requestSessionAndMount: async function (accessToken) {
      activeAccessToken = accessToken;
      var resp = await fetch("/api/passenger-app/payment-methods?binding_session=1", {
        method: "GET",
        headers: {
          "authorization": "Bearer " + accessToken,
          "accept": "application/json"
        }
      });
      var body = await resp.json();
      var data = (body && body.data) || {};
      var session = data.binding_session || data.bindingSession || data;
      var merchantToken = session.merchant_token || session.merchantToken || null;
      var resolvedServerType = session.server_type || session.serverType || "${serverType}";
      var mountResult = null;
      if (resp.status === 200 && merchantToken) {
        mountResult = await window.__drtsHarness.mount(merchantToken, resolvedServerType);
      }
      return {
        httpStatus: resp.status,
        mountResult: mountResult,
        provider: session.provider || null,
        serverType: resolvedServerType,
        sandbox: typeof session.sandbox === "boolean" ? session.sandbox : null,
        merchantToken: merchantToken,
        tokenExpireDate: session.token_expire_date || session.tokenExpireDate || null,
        rawSnakeCaseMerchantTokenPresent: typeof session.merchant_token === "string" && session.merchant_token.length > 0,
        rawCamelCaseMerchantTokenPresent: typeof session.merchantToken === "string" && session.merchantToken.length > 0,
        approvedActionOrigins: Array.isArray(session.approved_action_origins)
          ? session.approved_action_origins
          : (Array.isArray(session.approvedActionOrigins) ? session.approvedActionOrigins : [])
      };
    },
    getPayToken: function () {
      return new Promise(function (resolve) {
        try {
          window.ECPay.getBindCardPayToken(function (result, errorMessage) {
            var r = result || {};
            var hasCode = r.RtnCode !== undefined && r.RtnCode !== null && String(r.RtnCode).trim() !== "";
            resolve({
              rtnCode: hasCode ? Number(r.RtnCode) : null,
              rtnMsg: typeof r.RtnMsg === "string" ? r.RtnMsg : null,
              payToken: typeof r.BindCardPayToken === "string" ? r.BindCardPayToken : null,
              merchantTradeNo: typeof r.MerchantTradeNo === "string" ? r.MerchantTradeNo : null,
              errorMessage: errorMessage ? String(errorMessage) : null
            });
          });
        } catch (err) {
          resolve({ rtnCode: null, rtnMsg: null, payToken: null, merchantTradeNo: null,
            errorMessage: "sdk_exception:" + (err && err.message ? err.message : String(err)) });
        }
      });
    },
    runBindFlow: async function () {
      setStatus("binding");
      var payTokenResult = await window.__drtsHarness.getPayToken();
      var accepted = acceptedPayTokenRule(payTokenResult);
      if (!accepted || !activeAccessToken) {
        lastBindFlowValue = {
          payTokenResult: payTokenResult,
          accepted: accepted !== null,
          bindHttpStatus: null,
          bindResponse: null
        };
        setStatus("bind-token-failed");
        return lastBindFlowValue;
      }
      var resp = await fetch("/api/passenger-app/payment-methods", {
        method: "POST",
        headers: {
          "authorization": "Bearer " + activeAccessToken,
          "content-type": "application/json",
          "accept": "application/json"
        },
        body: JSON.stringify({ provider_token: accepted })
      });
      var body = await resp.json();
      var bindData = (body && body.data) || (body && body.error ? { error: body.error } : null);
      var actionUrl = bindData && (bindData.next_action_url || bindData.nextActionUrl);
      if (bindData && bindData.status === "action_required" && actionUrl) {
        var link = document.getElementById("drts-3ds-verify-link");
        link.setAttribute("href", actionUrl);
        link.style.display = "inline-block";
        setStatus("action-required");
      } else if (bindData && bindData.status === "completed") {
        setStatus("bind-completed");
      } else {
        setStatus("bind-failed");
      }
      lastBindFlowValue = {
        payTokenResult: payTokenResult,
        accepted: true,
        bindHttpStatus: resp.status,
        bindResponse: bindData
      };
      return lastBindFlowValue;
    },
    awaitLastBindFlow: async function () {
      if (pendingBindPromise) {
        return await pendingBindPromise;
      }
      return lastBindFlowValue;
    }
  };

  document.getElementById("drts-bind-card-btn").addEventListener("click", function () {
    pendingBindPromise = window.__drtsHarness.runBindFlow();
  });

  setStatus(window.__drtsHarness.sdkLoaded() ? "sdk-loaded" : "sdk-missing");
})();
</script>
</body>
</html>
`;
}

/**
 * Same acceptance rule as the merged `createEcpayHostedFieldsPort` (missing
 * RtnCode counts as 1; 16..2048 chars; opaque charset; never digits-only).
 */
export function acceptedPayToken(result: HarnessPayTokenResult): string | null {
  if (result.errorMessage) return null;
  const rtnCode = result.rtnCode ?? 1;
  const token = result.payToken?.trim() ?? "";
  if (
    rtnCode !== 1 ||
    token.length < 16 ||
    token.length > 2048 ||
    !/^[A-Za-z0-9_.:-]+$/.test(token) ||
    /^[0-9 -]+$/.test(token)
  ) {
    return null;
  }
  return token;
}

export async function startHarness(
  serverType: "Stage" | "Prod",
  options?: { apiOrigin?: string },
): Promise<HarnessServer> {
  const html = harnessHtml(serverType);
  const apiOrigin = options?.apiOrigin;
  const server: Server = createServer(async (req, res) => {
    if (
      req.method === "GET" &&
      (req.url === "/" || req.url?.startsWith("/?"))
    ) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }
    if (apiOrigin && req.url?.startsWith("/api/")) {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const bodyBuffer = chunks.length > 0 ? Buffer.concat(chunks) : null;
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (!value || key.toLowerCase() === "host") continue;
          headers[key] = Array.isArray(value) ? value.join(", ") : value;
        }
        const upstream = await fetch(`${apiOrigin}${req.url}`, {
          method: req.method ?? "GET",
          headers,
          body:
            bodyBuffer && req.method !== "GET" && req.method !== "HEAD"
              ? new Uint8Array(bodyBuffer)
              : null,
        });
        const upstreamBytes = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, {
          "Content-Type":
            upstream.headers.get("content-type") ??
            "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(upstreamBytes);
        return;
      } catch (err) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "harness_proxy_failed",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
        return;
      }
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * Steps 01 to 06 in a real browser: opens the binding session, types the Stage
 * test card into ECPay's form, passes the Stage 3DS page and hands the signed
 * result to the product controller.
 */
export async function bindStageCardInBrowser(
  flow: StageFlow,
  params: {
    page: Page;
    expect: typeof playwrightExpect;
    /** Keeps the screenshots of several flows apart. */
    screenshotPrefix?: string;
  },
): Promise<void> {
  const { page, expect } = params;
  const { ctx, facts, productFindings, recorder, redactor, screenshots } = flow;

  async function screenshot(name: string): Promise<void> {
    const file = `screenshots/${params.screenshotPrefix ?? ""}${name}.png`;
    if (await pageShowsFullCardNumber(page)) {
      screenshots.push(
        `${file} (withheld: full card number or unreadable frame)`,
      );
      return;
    }
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, file),
      fullPage: true,
      mask: [
        page.locator("input"),
        page.locator("iframe"),
        page.locator("select"),
      ],
      maskColor: "#000000",
    });
    screenshots.push(file);
  }

  const harness = await startHarness(flow.provider.serverType, {
    apiOrigin: ctx.apiOrigin,
  });
  try {
    // Never let the browser reach a real DRTS origin; the OrderResultURL
    // navigation is captured locally below and forwarded unmodified to the
    // mounted NestJS PaymentMethodController.
    await page.route(/^https:\/\/[^/]*smarttransport\.tw\//, (route) =>
      route.abort("blockedbyclient"),
    );

    const sessionMount: HarnessSessionMountResult = await recorder.step(
      "01_create_binding_session",
      async (outcome) => {
        await page.goto(harness.origin);
        await page.waitForFunction(
          () =>
            (
              window as unknown as {
                __drtsHarness?: { sdkLoaded(): boolean };
              }
            ).__drtsHarness?.sdkLoaded() === true,
          undefined,
          { timeout: 30_000 },
        );
        const mounted = await page.evaluate(
          (token) =>
            (
              window as unknown as {
                __drtsHarness: {
                  requestSessionAndMount(
                    accessToken: string,
                  ): Promise<HarnessSessionMountResult>;
                };
              }
            ).__drtsHarness.requestSessionAndMount(token),
          ctx.accessToken,
        );
        redactor.add(mounted.merchantToken);
        outcome.controllerEndpoint =
          "GET /api/passenger-app/payment-methods?binding_session=1";
        outcome.httpStatus = mounted.httpStatus;
        outcome.provider = mounted.provider;
        outcome.serverType = mounted.serverType;
        outcome.sandbox = mounted.sandbox;
        outcome.merchantToken_present =
          typeof mounted.merchantToken === "string" &&
          mounted.merchantToken.length > 0;
        outcome.tokenExpireDate = mounted.tokenExpireDate
          ? redactor.text(mounted.tokenExpireDate, 40)
          : null;
        outcome.rawSnakeCaseMerchantTokenPresent =
          mounted.rawSnakeCaseMerchantTokenPresent;
        outcome.rawCamelCaseMerchantTokenPresent =
          mounted.rawCamelCaseMerchantTokenPresent;

        if (
          mounted.rawSnakeCaseMerchantTokenPresent &&
          !mounted.rawCamelCaseMerchantTokenPresent
        ) {
          productFindings.push({
            id: "FINDING-PAX-PAYMENT-CLIENT-BINDING-SESSION-SNAKE-CASE",
            component:
              "packages/passenger-client/src/payment/client.ts :: PassengerPaymentClient.getBindingSession",
            normalUseCase:
              "Native passenger app or direct API consumer calling GET /api/passenger-app/payment-methods?binding_session=1 against NestJS SnakeCaseInterceptor",
            symptom:
              "PassengerPaymentClient.getBindingSession reads data.merchantToken / data.serverType directly without snake_case fallback and throws 502 invalid_payment_response when the API returns merchant_token / server_type",
            rootCause:
              "getBindingSession did not use the field(data, 'merchantToken', 'merchant_token') helper used by decodePassengerPaymentMethod and decodeMethodResponse in the same file",
            recommendedFixScope:
              "packages/passenger-client/src/payment/client.ts",
          });
        }

        expect(mounted.httpStatus).toBe(200);
        expect(outcome.merchantToken_present).toBe(true);
        return mounted;
      },
    );

    await recorder.step("02_mount_web_js_sdk", async (outcome) => {
      outcome.mount = sessionMount.mountResult;
      expect(sessionMount.mountResult).toBe("ready");
      await screenshot("01-sdk-mounted-empty");
    });

    await recorder.step(
      "03_enter_stage_card_in_ecpay_iframe",
      async (outcome) => {
        const filled = await fillStageCard(page, redactor);
        outcome.frameHost = filled.frameHost;
        outcome.layout = filled.layout;
        outcome.card_last4 = STAGE_TEST_CARD.last4;
        outcome.holderNameFilled = filled.holderNameFilled;
        await screenshot("02-card-entered-masked");
      },
    );

    const orderResult: {
      captured: { body: string; method: string; url: string } | null;
    } = { captured: null };
    await page.route(ORDER_RESULT_PATH, async (route) => {
      const request = route.request();
      orderResult.captured = {
        method: request.method(),
        url: request.url(),
        body:
          request.postData() ??
          new URL(request.url()).search.replace(/^\?/, ""),
      };
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><title>order result captured</title><p id=done>OrderResultURL captured by the hosted-runner harness and forwarded to PaymentMethodController.</p>",
      });
    });

    const bindFlow: HarnessBindFlowResult = await recorder.step(
      "04_get_bind_card_pay_token",
      async (outcome) => {
        await page.locator("#drts-bind-card-btn").click();
        const flow = await expect
          .poll(
            () =>
              page.evaluate(() =>
                (
                  window as unknown as {
                    __drtsHarness: {
                      awaitLastBindFlow(): Promise<HarnessBindFlowResult | null>;
                    };
                  }
                ).__drtsHarness.awaitLastBindFlow(),
              ),
            { timeout: 60_000, intervals: [500] },
          )
          .toBeTruthy()
          .then(() =>
            page.evaluate(() =>
              (
                window as unknown as {
                  __drtsHarness: {
                    awaitLastBindFlow(): Promise<HarnessBindFlowResult>;
                  };
                }
              ).__drtsHarness.awaitLastBindFlow(),
            ),
          );

        const result = flow.payTokenResult;
        redactor.add(result.payToken);
        redactor.add(result.merchantTradeNo);
        outcome.triggeredByButton = "綁定卡片 (#drts-bind-card-btn)";
        outcome.rtnCode = result.rtnCode;
        outcome.rtnMsg = result.rtnMsg ? redactor.text(result.rtnMsg) : null;
        outcome.sdkError = result.errorMessage
          ? redactor.text(result.errorMessage)
          : null;
        outcome.payToken_length = result.payToken?.length ?? 0;
        if (result.merchantTradeNo)
          outcome.merchantTradeNo_sha12 = digest12(result.merchantTradeNo);
        const accepted = acceptedPayToken(result);
        outcome.accepted = accepted !== null;
        if (!accepted) throw new Error("ecpay_pay_token_not_accepted");
        return flow;
      },
    );

    await recorder.step("05_create_bind_card", async (outcome) => {
      outcome.controllerEndpoint = "POST /api/passenger-app/payment-methods";
      outcome.httpStatus = bindFlow.bindHttpStatus;
      const bindResp = bindFlow.bindResponse;
      const status = bindResp?.status ?? null;
      const actionUrl =
        bindResp?.next_action_url ?? bindResp?.nextActionUrl ?? null;
      const opKey = bindResp?.operation_key ?? bindResp?.operationKey ?? null;
      facts.bindOperationKey = opKey;
      outcome.status = status;
      outcome.operationKey_present =
        typeof opKey === "string" && opKey.length > 0;

      if (actionUrl) {
        redactor.add(actionUrl);
        const threeDHost = new URL(actionUrl).host;
        const threeDOrigin = new URL(actionUrl).origin;
        outcome.threeDUrl_host = threeDHost;
        const originAllowedByDefault =
          sessionMount.approvedActionOrigins.includes(threeDOrigin);
        outcome.threeDOrigin_in_default_approvedActionOrigins =
          originAllowedByDefault;
        if (!originAllowedByDefault) {
          productFindings.push({
            id: "FINDING-ECPAY-3DS-CC-STAGE-ORIGIN-ALLOWLIST",
            component:
              "apps/api/src/modules/passenger-app/payment/ecpay-payment-provider.ts & apps/passenger-app-web/components/payment/ecpay-csp.js",
            normalUseCase:
              "Passenger clicking '綁定卡片' and '前往付款商安全驗證' on Web/Native when ECPay Stage CreateBindCard returns ThreeDURL on https://cc-stage.ecpay.com.tw",
            symptom:
              "approvedPaymentActionUrl rejects https://cc-stage.ecpay.com.tw/... unless NEXT_PUBLIC_PAYMENT_3DS_ORIGINS is explicitly configured to include https://cc-stage.ecpay.com.tw",
            rootCause:
              "approvedActionOrigins in EcpayPaymentProvider and ECPAY_ACTION_ORIGINS in ecpay-csp.js list ecpg-stage.ecpay.com.tw and payment-stage.ecpay.com.tw but omit cc-stage.ecpay.com.tw (and cc.ecpay.com.tw)",
            recommendedFixScope:
              "apps/api/src/modules/passenger-app/payment/ecpay-payment-provider.ts, apps/passenger-app-web/components/payment/ecpay-csp.js",
          });
        }
      }

      const dbAfterCreateBind = await ctx.inspectDatabaseState();
      const bindJournal = dbAfterCreateBind.idempotencyKeys.find(
        (row) => row.operation === "bind",
      );
      outcome.db_bind_journal_outcome = bindJournal?.outcome ?? null;
      outcome.db_psp_tokens_count_before_3ds =
        dbAfterCreateBind.pspTokens.length;

      expect(bindFlow.bindHttpStatus).toBe(201);
      expect(status).toBe("action_required");
      expect(bindJournal?.outcome).toBe("action_required");
      expect(dbAfterCreateBind.pspTokens).toHaveLength(0);
      if (!actionUrl) throw new Error("missing_three_d_action_url");
      return actionUrl;
    });

    await recorder.step("06_three_d_verification", async (outcome) => {
      const verifyLink = page.locator("#drts-3ds-verify-link");
      await expect(verifyLink).toBeVisible();
      outcome.triggeredByLink = "前往付款商安全驗證 (#drts-3ds-verify-link)";
      await verifyLink.click();
      await page.waitForLoadState("domcontentloaded").catch(() => undefined);
      await page.waitForLoadState("load").catch(() => undefined);
      await screenshot("03-three-d-page");

      const entered = await completeStageThreeD(page, redactor);
      outcome.otpFrameHost = entered.frameHost;
      outcome.sentOtpRequest = entered.sentOtpRequest;
      await expect
        .poll(() => orderResult.captured !== null, {
          timeout: 120_000,
          intervals: [1_000],
        })
        .toBe(true);
      await screenshot("04-order-result-captured");
      outcome.orderResultMethod = orderResult.captured!.method;
      facts.threeDPerformed = true;

      await forwardOrderResult(flow, outcome, orderResult.captured!);
    });
  } finally {
    await harness.close();
  }
}
