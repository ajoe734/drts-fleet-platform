/**
 * PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123 — repository unit & hosted-PostgreSQL
 * verification for the product-order ECPay Stage harness, evidence redaction,
 * and service-level bind -> 3DS callback -> capture -> receipt -> refund ->
 * unbind lifecycle.
 */
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  decryptEcpayData,
  deriveEcpayMerchantTradeNo,
  encryptEcpayData,
} from "../../../apps/api/src/modules/passenger-app/payment/ecpay-cipher";
import { EcpayPaymentProvider } from "../../../apps/api/src/modules/passenger-app/payment/ecpay-payment-provider";
import { PaymentChargeRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.repository";
import { PaymentChargeService } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.service";
import { PaymentMethodRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.repository";
import { PaymentMethodService } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import { PaymentRefundRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.repository";
import { PaymentRefundService } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";
import { PaymentTokenCipher } from "../../../apps/api/src/modules/passenger-app/payment/payment-token-cipher";
import { captureDisposition } from "../../../apps/api/src/modules/passenger-app/payment/payment-capture.policy";
import {
  hostedPaymentEnabled,
  syntheticPolicy,
} from "../../unit/pax-qa-20261009/payment-postgres-harness";
import {
  scanDeidentifiedPayloadForLeaks,
  validatePaymentScenarioReceipt,
  type PaymentScenarioReceipt,
} from "../system-remediation/sr-live-finance-001/evidence";
import {
  EVIDENCE_SCHEMA,
  Redactor,
  STAGE_SCENARIOS,
  STAGE_TEST_CARD,
  StageStepRecorder,
  createRecordingFetch,
  createScenarioTransport,
  crossCheckStageReceipts,
  describeCallbackBodyShape,
  diagnoseEnvelopeVerification,
  digest12,
  evaluateStageScenario,
  extractCallbackBindCardIdAndRegister,
  findMissingScenarioFields,
  maskedResponseFields,
  renderScenarioSummaryMarkdown,
  renderSummaryMarkdown,
  writeScenarioReceipt,
  type EcpayCallRecord,
  type SandboxEvidence,
  type Scalar,
  type StageScenario,
  type StageScenarioReceipt,
  type StageTransport,
} from "./evidence";
import type {
  MoneyResult,
  PaymentProviderPort,
} from "../../../apps/api/src/modules/passenger-app/payment/payment-provider.port";
import { acceptedPayToken, harnessHtml } from "./harness";
import {
  PLATFORM_BILLING_HEADERS,
  forwardOrderResult,
  observeProviderCapture,
  openStageFlow,
  runStageScenario,
  stageRunSettingsFromEnv,
  startProductOrderStageContext,
  type StageFlow,
} from "./product-order-harness";

const TEST_MERCHANT_ID = "3002607";
const TEST_HASH_KEY = "pwFHCqoQZGmho4w6";
const TEST_HASH_IV = "EkRm7iFT261dpevs";
const TEST_KEY_RING = JSON.stringify({
  activeKeyId: "k1",
  keys: {
    k1: Buffer.alloc(32, 0x37).toString("base64"),
  },
});

function buildSignedEcpayEnvelope(
  data: Record<string, unknown>,
  timestamp = Math.floor(Date.now() / 1000),
) {
  return {
    MerchantID: TEST_MERCHANT_ID,
    RpHeader: { Timestamp: timestamp },
    TransCode: 1,
    TransMsg: "Success",
    Data: encryptEcpayData(data, TEST_HASH_KEY, TEST_HASH_IV),
  };
}

describe("PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123 harness & evidence invariants", () => {
  it("renders passenger bind button ('綁定卡片') and 3DS verification link ('前往付款商安全驗證') in harnessHtml", () => {
    const html = harnessHtml("Stage");
    expect(html).toContain('id="drts-bind-card-btn"');
    expect(html).toContain("綁定卡片");
    expect(html).toContain('id="drts-3ds-verify-link"');
    expect(html).toContain("前往付款商安全驗證");
    expect(html).toContain("requestSessionAndMount");
    expect(html).toContain("/api/passenger-app/payment-methods");
  });

  it("validates payToken acceptance rules identically to EcpayHostedFields", () => {
    expect(
      acceptedPayToken({
        rtnCode: 1,
        rtnMsg: "OK",
        payToken: "STAGE_PAY_TOKEN_1234567890",
        merchantTradeNo: "MTN123",
        errorMessage: null,
      }),
    ).toBe("STAGE_PAY_TOKEN_1234567890");
    expect(
      acceptedPayToken({
        rtnCode: 1,
        rtnMsg: "OK",
        payToken: STAGE_TEST_CARD.number,
        merchantTradeNo: "MTN123",
        errorMessage: null,
      }),
    ).toBeNull();
  });

  it("registers callback and recording-fetch secrets with Redactor and fails closed on any leak", async () => {
    const redactor = new Redactor([
      TEST_MERCHANT_ID,
      TEST_HASH_KEY,
      TEST_HASH_IV,
    ]);
    const calls: EcpayCallRecord[] = [];
    const secretBindCardId = "BIND_CARD_SECRET_99887766";
    const secretTradeNo = "2611230001112223";
    const secretMerchantTradeNo = "DRTSMTN20261123001";

    const envelope = buildSignedEcpayEnvelope({
      RtnCode: 1,
      RtnMsg: "綁定成功",
      MerchantID: TEST_MERCHANT_ID,
      MerchantMemberID: "DRTSMEM001",
      BindCardID: secretBindCardId,
      CardInfo: {
        Card4No: "2222",
        Card6No: "431195",
        CardValidYY: "28",
        CardValidMM: "12",
      },
      OrderInfo: {
        MerchantTradeNo: secretMerchantTradeNo,
        TradeNo: secretTradeNo,
        TotalAmount: 5,
      },
    });
    const formBody = new URLSearchParams({
      ResultData: JSON.stringify(envelope),
    }).toString();

    const shape = describeCallbackBodyShape(formBody);
    expect(shape.callbackBodyKind).toBe("form");
    expect(shape.callbackResultDataKind).toBe("json_object");

    const diag = diagnoseEnvelopeVerification({
      raw: formBody,
      merchantId: TEST_MERCHANT_ID,
      hashKey: TEST_HASH_KEY,
      hashIv: TEST_HASH_IV,
    });
    expect(diag.diag_decrypt_ok).toBe(true);

    const extracted = extractCallbackBindCardIdAndRegister({
      raw: formBody,
      merchantId: TEST_MERCHANT_ID,
      hashKey: TEST_HASH_KEY,
      hashIv: TEST_HASH_IV,
      redactor,
    });
    expect(extracted.bindCardId).toBe(secretBindCardId);
    expect(extracted.tradeNo).toBe(secretTradeNo);
    expect(extracted.merchantTradeNo).toBe(secretMerchantTradeNo);

    // Raw provider_capture_ref ("MerchantTradeNo:TradeNo") must be detected as a leak if unhashed
    expect(redactor.findLeak(`${secretMerchantTradeNo}:${secretTradeNo}`)).toBe(
      "registered_secret",
    );
    expect(redactor.findLeak(secretBindCardId)).toBe("registered_secret");
    expect(redactor.findLeak(STAGE_TEST_CARD.number)).toBe("full_card_number");

    // Digest-only evidence passes leak scan and renders markdown summary cleanly
    const evidence: SandboxEvidence = {
      schema: EVIDENCE_SCHEMA,
      taskId: "PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123",
      acceptanceKey:
        "hosted_same_product_order_stage_binding_capture_and_ledger",
      candidateSha: "a".repeat(40),
      runUrl: null,
      runId: "1",
      runAttempt: "1",
      startedAt: "2026-11-23T00:00:00.000Z",
      finishedAt: "2026-11-23T00:01:00.000Z",
      environment: {
        provider: "ecpay",
        testCard_last4: STAGE_TEST_CARD.last4,
      },
      callbackDelivery: {
        mode: "runner_intercepted_browser_order_result_forwarded_to_mounted_controller",
        fabricatedCallbackUsed: false,
      },
      productOrder: {
        orderId: "order-123",
        paymentId: "pax-payment:order-123",
        providerCaptureRef_sha12: digest12(
          `${secretMerchantTradeNo}:${secretTradeNo}`,
        ),
        sameOrderAndPaymentLinked: true,
      },
      productFindings: [
        {
          id: "FINDING-1",
          component: "client.ts",
          normalUseCase: "getBindingSession",
          symptom: "snake_case mismatch",
          rootCause: "missing field() helper",
          recommendedFixScope:
            "packages/passenger-client/src/payment/client.ts",
        },
      ],
      steps: [],
      calls,
      screenshots: [],
      refund: {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      },
      acceptance: {
        hosted_same_product_order_stage_binding_capture_and_ledger: true,
        satisfied: true,
      },
    };
    const serialized = JSON.stringify(evidence);
    expect(redactor.findLeak(serialized)).toBeNull();
    const markdown = renderSummaryMarkdown(evidence);
    expect(redactor.findLeak(markdown)).toBeNull();
    expect(markdown).toContain(
      "hosted_same_product_order_stage_binding_capture_and_ledger: **true**",
    );
    expect(markdown).toContain(
      "Same Product Order, Receipt & Dual Payment Ledger",
    );
  });

  it("drives PaymentMethodService, PaymentChargeService, and PaymentRefundService through EcpayPaymentProvider with encrypted envelopes", async () => {
    const redactor = new Redactor([
      TEST_MERCHANT_ID,
      TEST_HASH_KEY,
      TEST_HASH_IV,
    ]);
    const calls: EcpayCallRecord[] = [];
    let currentStep = "unit-flow";

    const secretBindCardId = "STAGE_BIND_CARD_ID_4311_2222";
    const captureTradeNo = "2611239988776655";
    const captureMtn = "DRTSCAP2026112301";

    const scriptedFetch = async (url: string): Promise<Response> => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/Merchant/GetTokenbyBindingCard")) {
        return new Response(
          JSON.stringify(
            buildSignedEcpayEnvelope({
              RtnCode: 1,
              RtnMsg: "OK",
              Token: "STAGE_MERCHANT_TOKEN_ABCDEF123456",
              TokenExpireDate: "2026/11/23 12:00:00",
            }),
          ),
          { status: 200 },
        );
      }
      if (pathname.endsWith("/Merchant/CreateBindCard")) {
        return new Response(
          JSON.stringify(
            buildSignedEcpayEnvelope({
              RtnCode: 1,
              RtnMsg: "Requires 3DS",
              ThreeDInfo: {
                ThreeDURL:
                  "https://cc-stage.ecpay.com.tw/ThreeD/Verify?token=3ds123",
              },
              OrderInfo: {
                MerchantTradeNo: "DRTSBIND20261123",
              },
            }),
          ),
          { status: 200 },
        );
      }
      if (pathname.endsWith("/Credit/DoAction")) {
        return new Response(
          JSON.stringify(
            buildSignedEcpayEnvelope({
              RtnCode: 1,
              RtnMsg: "DoAction OK",
            }),
          ),
          { status: 200 },
        );
      }
      if (pathname.endsWith("/Merchant/CreatePaymentWithCardID")) {
        return new Response(
          JSON.stringify(
            buildSignedEcpayEnvelope({
              RtnCode: 1,
              RtnMsg: "授權成功",
              OrderInfo: {
                MerchantTradeNo: captureMtn,
                TradeNo: captureTradeNo,
                TotalAmount: 85,
              },
            }),
          ),
          { status: 200 },
        );
      }
      if (pathname.endsWith("/CreditDetail/QueryTrade")) {
        return new Response(
          JSON.stringify(
            buildSignedEcpayEnvelope({
              RtnCode: 1,
              RtnMsg: "OK",
              // CreditDetail/QueryTrade's nested lifecycle contract; this is
              // simulated coverage, not a response from the live Stage run.
              RtnValue: {
                status: "Authorized",
                amount: 85,
                close_data: [],
              },
            }),
          ),
          { status: 200 },
        );
      }
      if (pathname.endsWith("/Merchant/DeleteMemberBindCard")) {
        return new Response(
          JSON.stringify(
            buildSignedEcpayEnvelope({
              RtnCode: 1,
              RtnMsg: "Deleted",
              BindCardID: secretBindCardId,
            }),
          ),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = scriptedFetch as typeof fetch;
    try {
      const recordingFetch = createRecordingFetch({
        merchantId: TEST_MERCHANT_ID,
        hashKey: TEST_HASH_KEY,
        hashIv: TEST_HASH_IV,
        redactor,
        records: calls,
        currentStep: () => currentStep,
      });
      const provider = new EcpayPaymentProvider({
        merchantId: TEST_MERCHANT_ID,
        hashKey: TEST_HASH_KEY,
        hashIv: TEST_HASH_IV,
        sandbox: true,
        returnUrl:
          "https://ride-dev.smarttransport.tw/api/passenger-app/payment-methods/ecpay/callback",
        orderResultUrl:
          "https://ride-dev.smarttransport.tw/api/passenger-app/payment-methods/ecpay/order-result",
        fetchFn: recordingFetch,
      });
      const cipher = new PaymentTokenCipher(TEST_KEY_RING);
      const runtime = { provider, cipher };

      const passengerId = "drts_passenger_stage_unit";
      const methodId = "00000000-0000-4000-8000-000000000022";
      const idempotencyKey = "pax:bind:unit-stage-2222";
      let storedEnvelope: ReturnType<typeof cipher.encrypt> | null = null;
      let storedMethod: {
        paymentMethodId: string;
        last4: string;
        cardType: string;
        expiryMonth: string;
        expiryYear: string;
        isDefault: boolean;
      } | null = null;

      const memoryMethodRepo = {
        list: async () => (storedMethod ? [storedMethod] : []),
        claimBinding: async () => ({
          idempotencyKey,
          methodId,
          completed: storedMethod,
        }),
        bindingOutcome: async () => undefined,
        findBindingByMerchantMember: async (
          predicate: (pid: string) => boolean,
        ) =>
          predicate(passengerId)
            ? { passengerId, idempotencyKey, methodId }
            : null,
        findActionRequiredBinding: async () => ({
          idempotencyKey,
          methodId,
        }),
        completeBinding: async (
          _ownerId: string,
          _key: string,
          card: {
            paymentMethodId: string;
            tokenEnvelope: ReturnType<typeof cipher.encrypt>;
            last4: string;
            cardType: string;
            expiryMonth: string;
            expiryYear: string;
          },
        ) => {
          storedEnvelope = card.tokenEnvelope;
          storedMethod = {
            paymentMethodId: card.paymentMethodId,
            last4: card.last4,
            cardType: card.cardType,
            expiryMonth: card.expiryMonth,
            expiryYear: card.expiryYear,
            isDefault: true,
          };
          return storedMethod;
        },
        findReceiptDisplay: async (_ownerId: string, id: string) =>
          storedMethod && storedMethod.paymentMethodId === id
            ? `${storedMethod.cardType} ••••${storedMethod.last4}`
            : null,
        remove: async (
          _ownerId: string,
          _id: string,
          beforeRemove?: (removable: {
            provider: string;
            tokenEnvelope: ReturnType<typeof cipher.encrypt> | null;
          }) => Promise<void>,
        ) => {
          if (beforeRemove) {
            await beforeRemove({
              provider: "ecpay",
              tokenEnvelope: storedEnvelope,
            });
          }
          storedMethod = null;
          storedEnvelope = null;
        },
      } as unknown as PaymentMethodRepository;

      const methodService = new PaymentMethodService(memoryMethodRepo, runtime);

      currentStep = "01_session";
      const session = await methodService.createBindingSession(passengerId, {
        email: "pax-psp-sandbox@example.com",
      });
      expect(session.provider).toBe("ecpay");
      expect(session.serverType).toBe("Stage");

      currentStep = "05_bind";
      const bindOut = await methodService.bind(passengerId, {
        provider_token: "PAY_TOKEN_STAGE_1234567890",
      });
      expect(bindOut.status).toBe("action_required");
      if (bindOut.status === "action_required") {
        expect(bindOut.nextActionUrl).toContain("cc-stage.ecpay.com.tw");
      }

      currentStep = "06_callback";
      const callbackEnvelope = buildSignedEcpayEnvelope({
        RtnCode: 1,
        RtnMsg: "綁定成功",
        MerchantID: TEST_MERCHANT_ID,
        MerchantMemberID: provider.deriveMerchantMemberId(passengerId),
        BindCardID: secretBindCardId,
        CardInfo: {
          Card4No: "2222",
          Card6No: "431195",
          CardValidYY: "28",
          CardValidMM: "12",
        },
        OrderInfo: {
          MerchantTradeNo: "DRTSBIND20261123",
          TradeNo: "2611230000111122",
          TotalAmount: 5,
        },
      });
      const callbackBody = new URLSearchParams({
        ResultData: JSON.stringify(callbackEnvelope),
      }).toString();

      const verified = await methodService.verifyNotification(callbackBody);
      expect(verified.verified).toBe(true);
      expect(verified.status).toBe("completed");
      expect(verified.method?.paymentMethodId).toBe(methodId);

      // Replay callback idempotently
      const replayVerified =
        await methodService.verifyNotification(callbackBody);
      expect(replayVerified.method?.paymentMethodId).toBe(methodId);
      const listed = await methodService.list(passengerId);
      expect(listed.methods).toHaveLength(1);
      expect(await methodService.getReceiptDisplay(passengerId, methodId)).toBe(
        "VISA ••••2222",
      );

      // Charge & Refund services instantiate cleanly with EcpayPaymentProvider runtime
      const chargeService = new PaymentChargeService(
        {} as PaymentChargeRepository,
        runtime,
        syntheticPolicy,
      );
      const refundService = new PaymentRefundService(
        {} as PaymentRefundRepository,
        runtime,
      );
      expect(chargeService).toBeDefined();
      expect(refundService).toBeDefined();

      // Exercise the same synthetic QueryTrade fixture used by the hosted PG
      // preflight. This adapter-only probe is not live Stage acceptance.
      currentStep = "09_refund";
      const refundCommand = {
        idempotencyKey: "pax:refund:unit-stage-order",
        captureRef: `${captureMtn}:${captureTradeNo}`,
        amountMinor: 8_500,
        currency: "TWD" as const,
      };
      const refund = await provider.refund(refundCommand);
      expect(refund.status).toBe("completed");
      expect(calls.filter((call) => call.step === currentStep)).toHaveLength(2);
      const callsBeforeRefundReplay = calls.length;
      expect(await provider.refund(refundCommand)).toEqual(refund);
      expect(calls).toHaveLength(callsBeforeRefundReplay);

      // Unbind decrypts tokenEnvelope, calls DeleteMemberBindCard, and clears method
      currentStep = "10_unbind";
      const removed = await methodService.remove(passengerId, methodId);
      expect(removed).toEqual({ success: true });
      expect((await methodService.list(passengerId)).methods).toHaveLength(0);

      // Every secret in decrypted responses was registered with Redactor
      expect(redactor.findLeak(secretBindCardId)).toBe("registered_secret");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("verifies Stage GetTokenbyBindingCard ConsumerInfo.Email format, CreatePassengerRideCommand camelCase body, and V0056/V0115 SQL schema alignment", async () => {
    const capturedGetTokenData: Record<string, unknown>[] = [];
    const provider = new EcpayPaymentProvider({
      merchantId: TEST_MERCHANT_ID,
      hashKey: TEST_HASH_KEY,
      hashIv: TEST_HASH_IV,
      sandbox: true,
      fetchFn: async (_url, init) => {
        const envelope = JSON.parse(String(init.body)) as { Data: string };
        capturedGetTokenData.push(
          decryptEcpayData(envelope.Data, TEST_HASH_KEY, TEST_HASH_IV),
        );
        return new Response(
          JSON.stringify(
            buildSignedEcpayEnvelope({
              RtnCode: 1,
              RtnMsg: "OK",
              Token: "STAGE_MERCHANT_TOKEN_OK",
              TokenExpireDate: "2026/11/23 12:00:00",
            }),
          ),
          { status: 200 },
        );
      },
    });

    const specSource = readFileSync(
      path.resolve(
        process.cwd(),
        "tests/e2e/pax-psp-sandbox/ecpay-stage-sandbox.spec.ts",
      ),
      "utf8",
    );
    const harnessSource = readFileSync(
      path.resolve(
        process.cwd(),
        "tests/e2e/pax-psp-sandbox/product-order-harness.ts",
      ),
      "utf8",
    );
    const browserSource = readFileSync(
      path.resolve(process.cwd(), "tests/e2e/pax-psp-sandbox/harness.ts"),
      "utf8",
    );
    const scenariosSource = readFileSync(
      path.resolve(
        process.cwd(),
        "tests/e2e/pax-psp-sandbox/ecpay-stage-scenarios.spec.ts",
      ),
      "utf8",
    );
    const v0115Sql = readFileSync(
      path.resolve(
        process.cwd(),
        "infra/migrations/V0115__passenger_payment_core.sql",
      ),
      "utf8",
    );

    // 1. Stage GetTokenbyBindingCard rejects .invalid TLD with 5100011; spec must use @example.com
    expect(specSource).toContain(
      'const SYNTHETIC_EMAIL = "pax-psp-sandbox@example.com";',
    );
    expect(specSource).not.toContain("@example.invalid");
    await provider.createBindingSession("drts_passenger_stage_email_check", {
      email: "pax-psp-sandbox@example.com",
    });
    const consumerInfo = (capturedGetTokenData[0]?.ConsumerInfo ??
      {}) as Record<string, unknown>;
    expect(consumerInfo.Email).toBe("pax-psp-sandbox@example.com");
    expect(consumerInfo.Phone).toBeUndefined();

    // 2. PassengerBookingController.createRide expects CreatePassengerRideCommand camelCase fields
    expect(harnessSource).toContain("scheduledAt: quote.scheduledAt");
    expect(harnessSource).toContain("fareSnapshotId: quote.fareSnapshotId");
    expect(harnessSource).toContain("paymentMethodId: facts.paymentMethodId,");
    expect(harnessSource).toContain("passengerConfirmedAt:");

    // 3. product-order-harness.ts SQL and completion currency align with V0115 and V0056
    expect(v0115Sql).toContain("provider text NOT NULL");
    expect(v0115Sql).toContain("last_error_code text");
    expect(v0115Sql).toContain("error_code text");
    expect(v0115Sql).toContain("readback_count integer");
    expect(v0115Sql).toContain("next_operation text");
    expect(harnessSource).toContain("provider AS psp_name");
    expect(harnessSource).toContain("readback_count,");
    expect(harnessSource).toContain("next_operation,");
    expect(harnessSource).toContain("observeProviderCapture(");
    expect(harnessSource).toContain("last_error_code AS last_error");
    expect(harnessSource).toContain("error_code AS last_error");
    expect(harnessSource).toContain(
      "FROM reporting.multi_taxi_electronic_receipts",
    );
    expect(harnessSource).toContain(
      'fare: { amountMinor: fareMinor, currency: "TWD" }',
    );
    expect(harnessSource).toContain("currency: chargeRow.currency");
    expect(harnessSource).toContain(
      "flow.sections.callbackDelivery.replayCount = bindingCallbackReplayCount;",
    );
    expect(harnessSource).toContain("flow.sections.paymentOutcome = {");
    expect(harnessSource).toContain("ctx.observedCaptures");
    expect(harnessSource).toContain("chargeRowAfterReplay.readback_count");
    expect(harnessSource).toContain("chargeRowAfterReplay.next_operation");
    expect(harnessSource).toContain(
      'row.operation === "refund" && row.entity_id === facts.productOrderId',
    );

    // 4. FINDING-01..04 regression checks on step assertions & passenger-scoped DB inspection
    expect(browserSource).toContain(
      "expect(outcome.merchantToken_present).toBe(true);",
    );
    expect(browserSource).not.toContain("mounted.merchantToken_present");
    expect(harnessSource).not.toContain('expect(listed.status).toBe("active")');
    expect(harnessSource).toContain(
      "expect(tokenRow.payment_method_id).toBe(listed.payment_method_id);",
    );
    expect(harnessSource).toContain('expect(tokenRow.status).toBe("active");');
    expect(harnessSource).toContain(
      "await ctx.pg.chargeService.processOrder(orderId!);",
    );
    expect(harnessSource).not.toContain("replayProcessResult");
    expect(harnessSource).toContain(
      "expect(getRideResp.body?.data?.ride?.payment?.amount?.amount_minor).toBe(",
    );
    expect(harnessSource).toContain(
      "expect(downloads?.html_url).toBe(\n    `/api/passenger-app/rides/${orderId}/receipt/artifacts/html`,\n  );",
    );
    expect(harnessSource).toContain(
      "expect(downloads?.pdf_url).toBe(\n    `/api/passenger-app/rides/${orderId}/receipt/artifacts/pdf`,\n  );",
    );

    // 5. Both Stage specs run the shared steps instead of holding a copy.
    for (const step of [
      "bindStageCardInBrowser(",
      "stageRunSettingsFromEnv()",
      "openStageFlow({",
    ]) {
      expect(specSource).toContain(step);
      expect(scenariosSource).toContain(step);
    }
    expect(scenariosSource).toContain("runStageScenario(flow, scenario,");
    for (const source of [specSource, scenariosSource])
      expect(source).not.toMatch(/requestJson|requestRaw|observedCaptures/);
    expect(harnessSource).toContain(
      "FROM passenger.payment_idempotency_keys\n         WHERE drts_passenger_id = $1",
    );
    expect(harnessSource).toContain(
      "FROM passenger.payment_charge_records\n         WHERE drts_passenger_id = $1",
    );
    expect(harnessSource).toContain(
      "FROM ops.phase1_owned_orders\n         WHERE record->'passenger'->>'passengerId' = $1",
    );
  });

  it("records amount-related response field names only for capture responses without aliasing TradeAmt or Amount into totalAmount", async () => {
    const captureOpts = { includeCaptureAmountFields: true };
    const withTotal = maskedResponseFields(
      {
        OrderInfo: { TotalAmount: 85, TradeNo: "26122400001" },
      },
      undefined,
      captureOpts,
    );
    expect(withTotal.responseAmountFieldNames).toBe("OrderInfo.TotalAmount");
    expect(withTotal.totalAmount).toBe("85");
    expect(withTotal.tradeAmt).toBeUndefined();
    expect(withTotal.amount).toBeUndefined();

    const withOfficial = maskedResponseFields(
      {
        OrderInfo: { TradeAmt: 85, TradeNo: "26122400002" },
        CardInfo: { Amount: 85, Card4No: "2222" },
      },
      undefined,
      captureOpts,
    );
    expect(withOfficial.responseAmountFieldNames).toBe(
      "CardInfo.Amount,OrderInfo.TradeAmt",
    );
    expect(withOfficial.tradeAmt).toBe("85");
    expect(withOfficial.amount).toBe("85");
    expect(withOfficial.totalAmount).toBeUndefined();

    const withTradeAmtOnly = maskedResponseFields(
      {
        OrderInfo: { TradeAmt: 85 },
      },
      undefined,
      captureOpts,
    );
    expect(withTradeAmtOnly.responseAmountFieldNames).toBe(
      "OrderInfo.TradeAmt",
    );
    expect(withTradeAmtOnly.tradeAmt).toBe("85");
    expect(withTradeAmtOnly.totalAmount).toBeUndefined();

    const withCardAmountOnly = maskedResponseFields(
      {
        CardInfo: { Amount: 85 },
      },
      undefined,
      captureOpts,
    );
    expect(withCardAmountOnly.responseAmountFieldNames).toBe("CardInfo.Amount");
    expect(withCardAmountOnly.amount).toBe("85");
    expect(withCardAmountOnly.totalAmount).toBeUndefined();

    const withoutAmount = maskedResponseFields(
      {
        OrderInfo: {
          MerchantTradeNo: "MTN1",
          TradeNo: "TN1",
          TradeStatus: "1",
        },
      },
      undefined,
      captureOpts,
    );
    expect(withoutAmount.responseAmountFieldNames).toBe("none");
    expect(withoutAmount.totalAmount).toBeUndefined();
    expect(withoutAmount.tradeAmt).toBeUndefined();
    expect(withoutAmount.amount).toBeUndefined();

    // Non-capture calls keep the existing masked fields contract intact.
    const defaultNonCapture = maskedResponseFields({
      RtnValue: { status: "Refunded", amount: 85 },
      OrderInfo: { TradeAmt: 85 },
      CardInfo: { Amount: 85 },
    });
    expect(defaultNonCapture).toEqual({});
    expect(defaultNonCapture).not.toHaveProperty("responseAmountFieldNames");
    expect(defaultNonCapture).not.toHaveProperty("tradeAmt");
    expect(defaultNonCapture).not.toHaveProperty("amount");

    // Verify createRecordingFetch enables capture amount field recording only
    // for /Merchant/CreatePaymentWithCardID and leaves /Credit/DoAction clean.
    const records: EcpayCallRecord[] = [];
    const redactor = new Redactor([
      TEST_MERCHANT_ID,
      TEST_HASH_KEY,
      TEST_HASH_IV,
    ]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/Merchant/CreatePaymentWithCardID")) {
        return new Response(
          JSON.stringify(
            buildSignedEcpayEnvelope({
              RtnCode: 1,
              RtnMsg: "Success!",
              OrderInfo: { TradeAmt: 85, TradeStatus: "1" },
            }),
          ),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify(
          buildSignedEcpayEnvelope({
            RtnCode: 1,
            RtnMsg: "DoAction OK",
          }),
        ),
        { status: 200 },
      );
    }) as typeof fetch;
    try {
      const recordingFetch = createRecordingFetch({
        merchantId: TEST_MERCHANT_ID,
        hashKey: TEST_HASH_KEY,
        hashIv: TEST_HASH_IV,
        redactor,
        records,
        currentStep: () => "capture-amount-check",
      });
      await recordingFetch(
        "https://ecpg-stage.ecpay.com.tw/Merchant/CreatePaymentWithCardID",
        { method: "POST", body: "{}" },
      );
      await recordingFetch(
        "https://ecpayment-stage.ecpay.com.tw/1.0.0/Credit/DoAction",
        { method: "POST", body: "{}" },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(records[0]!.fields).toEqual({
      tradeStatus: "1",
      tradeAmt: "85",
      responseAmountFieldNames: "OrderInfo.TradeAmt",
    });
    expect(records[1]!.fields).toEqual({});
  });

  it("observes provider.capture outcomes verbatim without altering return values, errors, or delegation", async () => {
    const returnedResults: MoneyResult[] = [
      { status: "completed", providerRef: "m:t" },
      { status: "pending" },
      { status: "unknown" },
      { status: "failed", error: "card_declined", retryable: false },
    ];
    let idx = 0;
    const thrown = new Error("capture_network_boom");
    let throwNext = false;
    const marker = "provider-this-ok";
    const fakeProvider: PaymentProviderPort & { tag: string } = {
      name: "ecpay",
      available: true,
      tag: marker,
      async bind() {
        return { status: "pending" };
      },
      async capture() {
        if (throwNext) throw thrown;
        return returnedResults[idx++]!;
      },
      async readCapture(key) {
        expect(this.tag).toBe(marker);
        return key === "k-ok"
          ? { status: "completed", providerRef: "r:1" }
          : { status: "unknown" };
      },
      async refund() {
        expect(this.tag).toBe(marker);
        return { status: "completed", providerRef: "ref:1" };
      },
      async readRefund() {
        return { status: "unknown" };
      },
    };

    const observer = observeProviderCapture(fakeProvider);
    for (let i = 0; i < returnedResults.length; i += 1) {
      const expected = returnedResults[i]!;
      const actual = await observer.provider.capture({
        idempotencyKey: `pax:capture:k-${i}`,
        token: "tok",
        amountMinor: 8500,
        currency: "TWD",
      });
      expect(actual).toBe(expected);
      expect(actual).toEqual(expected);
    }

    expect(observer.observedCaptures).toEqual([
      {
        idempotencyKey: "pax:capture:k-0",
        status: "completed",
        errorCode: null,
      },
      {
        idempotencyKey: "pax:capture:k-1",
        status: "pending",
        errorCode: null,
      },
      {
        idempotencyKey: "pax:capture:k-2",
        status: "unknown",
        errorCode: null,
      },
      {
        idempotencyKey: "pax:capture:k-3",
        status: "failed",
        errorCode: "card_declined",
      },
    ]);

    throwNext = true;
    await expect(
      observer.provider.capture({
        idempotencyKey: "pax:capture:k-err",
        token: "tok",
        amountMinor: 8500,
        currency: "TWD",
      }),
    ).rejects.toBe(thrown);
    expect(observer.observedCaptures).toHaveLength(4);

    expect(await observer.provider.readCapture("k-ok")).toEqual({
      status: "completed",
      providerRef: "r:1",
    });
    expect(
      await observer.provider.refund({
        idempotencyKey: "pax:refund:1",
        captureRef: "m:t",
        amountMinor: 8500,
        currency: "TWD",
      }),
    ).toEqual({ status: "completed", providerRef: "ref:1" });
    expect(await observer.provider.bind("c", "k")).toEqual({
      status: "pending",
    });
  });
});

describe.skipIf(!hostedPaymentEnabled)(
  "PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123 hosted PostgreSQL + mounted controllers flow",
  () => {
    it("connects passenger binding session, 3DS OrderResultURL controller, same product order, capture ledger, receipt, refund & unbind on isolated PostgreSQL", async () => {
      const calls: EcpayCallRecord[] = [];
      const redactor = new Redactor([
        TEST_MERCHANT_ID,
        TEST_HASH_KEY,
        TEST_HASH_IV,
      ]);
      const secretBindCardId = "PG_STAGE_BIND_CARD_ID_2222";
      const captureMtn = "DRTSPGCAP20261123";
      const captureTradeNo = "2611238877665544";

      const ecpayFetch = createRecordingFetch({
        merchantId: TEST_MERCHANT_ID,
        hashKey: TEST_HASH_KEY,
        hashIv: TEST_HASH_IV,
        redactor,
        records: calls,
        currentStep: () => "pg-test",
      });

      const provider = new EcpayPaymentProvider({
        merchantId: TEST_MERCHANT_ID,
        hashKey: TEST_HASH_KEY,
        hashIv: TEST_HASH_IV,
        sandbox: true,
        returnUrl:
          "https://ride-dev.smarttransport.tw/api/passenger-app/payment-methods/ecpay/callback",
        orderResultUrl:
          "https://ride-dev.smarttransport.tw/api/passenger-app/payment-methods/ecpay/order-result",
        fetchFn: async (url, init) => {
          const pathname = new URL(url).pathname;
          const originalFetch = globalThis.fetch;
          globalThis.fetch = (async () => {
            if (pathname.endsWith("/Merchant/GetTokenbyBindingCard")) {
              return new Response(
                JSON.stringify(
                  buildSignedEcpayEnvelope({
                    RtnCode: 1,
                    RtnMsg: "OK",
                    Token: "PG_STAGE_MERCHANT_TOKEN_123456",
                    TokenExpireDate: "2026/11/23 12:00:00",
                  }),
                ),
                { status: 200 },
              );
            }
            if (pathname.endsWith("/Merchant/CreateBindCard")) {
              return new Response(
                JSON.stringify(
                  buildSignedEcpayEnvelope({
                    RtnCode: 1,
                    RtnMsg: "Requires 3DS",
                    ThreeDInfo: {
                      ThreeDURL:
                        "https://cc-stage.ecpay.com.tw/ThreeD/Verify?token=pg3ds",
                    },
                    OrderInfo: {
                      MerchantTradeNo: "DRTSPGBIND20261123",
                    },
                  }),
                ),
                { status: 200 },
              );
            }
            if (pathname.endsWith("/Credit/DoAction")) {
              return new Response(
                JSON.stringify(
                  buildSignedEcpayEnvelope({
                    RtnCode: 1,
                    RtnMsg: "DoAction OK",
                  }),
                ),
                { status: 200 },
              );
            }
            if (pathname.endsWith("/Merchant/CreatePaymentWithCardID")) {
              return new Response(
                JSON.stringify(
                  buildSignedEcpayEnvelope({
                    RtnCode: 1,
                    RtnMsg: "授權成功",
                    OrderInfo: {
                      MerchantTradeNo: captureMtn,
                      TradeNo: captureTradeNo,
                      TotalAmount: 85,
                    },
                  }),
                ),
                { status: 200 },
              );
            }
            if (pathname.endsWith("/CreditDetail/QueryTrade")) {
              return new Response(
                JSON.stringify(
                  buildSignedEcpayEnvelope({
                    RtnCode: 1,
                    RtnMsg: "OK",
                    // Keep the hosted fixture on the same CreditDetail
                    // lifecycle contract as the offline refund regression.
                    RtnValue: {
                      status: "Authorized",
                      amount: 85,
                      close_data: [],
                    },
                  }),
                ),
                { status: 200 },
              );
            }
            if (pathname.endsWith("/Merchant/DeleteMemberBindCard")) {
              return new Response(
                JSON.stringify(
                  buildSignedEcpayEnvelope({
                    RtnCode: 1,
                    RtnMsg: "Deleted",
                    BindCardID: secretBindCardId,
                  }),
                ),
                { status: 200 },
              );
            }
            return new Response("not found", { status: 404 });
          }) as typeof fetch;
          try {
            return await ecpayFetch(url, init);
          } finally {
            globalThis.fetch = originalFetch;
          }
        },
      });

      const cipher = new PaymentTokenCipher(TEST_KEY_RING);
      const ctx = await startProductOrderStageContext({
        runtime: { provider, cipher },
        passengerEmail: "pax-psp-sandbox@example.com",
      });

      try {
        const sessionResp = await ctx.requestJson<{
          data?: { merchant_token?: string };
        }>("/api/passenger-app/payment-methods?binding_session=1", {
          headers: { authorization: `Bearer ${ctx.accessToken}` },
        });
        expect(sessionResp.status).toBe(200);
        expect(sessionResp.body?.data?.merchant_token).toBe(
          "PG_STAGE_MERCHANT_TOKEN_123456",
        );

        const bindResp = await ctx.requestJson<{
          data?: { status?: string; next_action_url?: string };
        }>("/api/passenger-app/payment-methods", {
          method: "POST",
          headers: {
            authorization: `Bearer ${ctx.accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            provider_token: "PG_PAY_TOKEN_1234567890",
          }),
        });
        expect(bindResp.status).toBe(201);
        expect(bindResp.body?.data?.status).toBe("action_required");

        const callbackEnvelope = buildSignedEcpayEnvelope({
          RtnCode: 1,
          RtnMsg: "綁定成功",
          MerchantID: TEST_MERCHANT_ID,
          MerchantMemberID: provider.deriveMerchantMemberId(ctx.passengerId),
          BindCardID: secretBindCardId,
          CardInfo: {
            Card4No: "2222",
            Card6No: "431195",
            CardValidYY: "28",
            CardValidMM: "12",
          },
          OrderInfo: {
            MerchantTradeNo: "DRTSPGBIND20261123",
            TradeNo: "2611230000999988",
            TotalAmount: 5,
          },
        });
        const callbackBody = new URLSearchParams({
          ResultData: JSON.stringify(callbackEnvelope),
        }).toString();

        const orderResultResp = await ctx.requestJson<{
          data?: {
            status?: string;
            method?: { payment_method_id?: string; last4?: string };
          };
        }>("/api/passenger-app/payment-methods/ecpay/order-result", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: callbackBody,
        });
        expect(orderResultResp.status).toBe(200);
        expect(orderResultResp.body?.data?.status).toBe("completed");
        const paymentMethodId =
          orderResultResp.body?.data?.method?.payment_method_id ?? "";
        expect(paymentMethodId).toBeTruthy();

        const listResp = await ctx.requestJson<{
          data?: {
            methods?: Array<{
              payment_method_id: string;
              last4: string;
              card_type: string;
              expiry_month: string;
              expiry_year: string;
              is_default: boolean;
            }>;
          };
        }>("/api/passenger-app/payment-methods", {
          headers: { authorization: `Bearer ${ctx.accessToken}` },
        });
        expect(listResp.status).toBe(200);
        const listed = listResp.body?.data?.methods?.[0];
        expect(listed?.payment_method_id).toBe(paymentMethodId);
        expect(listed?.last4).toBe("2222");
        expect(listed?.is_default).toBe(true);
        expect(
          Object.prototype.hasOwnProperty.call(listed ?? {}, "status"),
        ).toBe(false);

        const dbAfterBind = await ctx.inspectDatabaseState(
          null,
          paymentMethodId,
        );
        expect(dbAfterBind.pspTokens).toHaveLength(1);
        expect(dbAfterBind.pspTokens[0]!.payment_method_id).toBe(
          listed?.payment_method_id,
        );
        expect(dbAfterBind.pspTokens[0]!.status).toBe("active");

        const quote = await ctx.createQuote();
        const createRideResp = await ctx.requestJson<{
          data?: { ride?: { order?: { order_id?: string } } };
        }>("/api/passenger-app/rides", {
          method: "POST",
          headers: {
            authorization: `Bearer ${ctx.accessToken}`,
            "content-type": "application/json",
            "x-request-id": "pg-stage-book-1",
          },
          body: JSON.stringify({
            origin: quote.origin,
            destination: quote.destination,
            scheduledAt: quote.scheduledAt,
            fareSnapshotId: quote.fareSnapshotId,
            paymentMethodId: paymentMethodId,
            passengerConfirmedAt: new Date(Date.now() - 1000).toISOString(),
          }),
        });
        expect(createRideResp.status).toBe(201);
        const orderId = createRideResp.body?.data?.ride?.order?.order_id ?? "";
        expect(orderId).toBeTruthy();

        await ctx.completeProductOrder(orderId, 8500);
        const callsAfterCapture = calls.length;
        const processOrderReturn =
          await ctx.pg.chargeService.processOrder(orderId);
        expect(processOrderReturn).toBeUndefined();
        expect(calls.length).toBe(callsAfterCapture);

        const dbAfterCapture = await ctx.inspectDatabaseState(
          orderId,
          paymentMethodId,
        );
        expect(dbAfterCapture.chargeRecords).toHaveLength(1);
        expect(dbAfterCapture.billingPayments).toHaveLength(1);
        expect(dbAfterCapture.chargeRecords[0]!.payment_id).toBe(
          `pax-payment:${orderId}`,
        );
        expect(dbAfterCapture.chargeRecords[0]!.status).toBe("captured");
        expect(dbAfterCapture.chargeRecords[0]!.attempt_count).toBe(1);
        expect(dbAfterCapture.chargeRecords[0]!.readback_count).toBe(0);
        expect(dbAfterCapture.chargeRecords[0]!.next_operation).toBeNull();
        expect(ctx.observedCaptures).toContainEqual({
          idempotencyKey: `pax:capture:${orderId}`,
          status: "completed",
          errorCode: null,
        });
        expect(dbAfterCapture.billingPayments[0]!.status).toBe("captured");

        const getRideResp = await ctx.requestJson<{
          data?: {
            ride?: {
              order?: { order_id?: string; status?: string };
              payment?: {
                status?: string;
                amount?: { amount_minor?: number; currency?: string } | null;
              };
            };
          };
        }>(`/api/passenger-app/rides/${orderId}`, {
          headers: { authorization: `Bearer ${ctx.accessToken}` },
        });
        expect(getRideResp.status).toBe(200);
        expect(getRideResp.body?.data?.ride?.order?.order_id).toBe(orderId);
        expect(getRideResp.body?.data?.ride?.payment?.status).toBe("captured");
        expect(
          getRideResp.body?.data?.ride?.payment?.amount?.amount_minor,
        ).toBe(8500);

        const downloadsResp = await ctx.requestJson<{
          data?: {
            order_id?: string;
            html_url?: string;
            pdf_url?: string;
          };
        }>(`/api/passenger-app/rides/${orderId}/receipt/downloads`, {
          headers: { authorization: `Bearer ${ctx.accessToken}` },
        });
        expect(downloadsResp.status).toBe(200);
        expect(downloadsResp.body?.data?.order_id).toBe(orderId);
        expect(downloadsResp.body?.data?.html_url).toBe(
          `/api/passenger-app/rides/${orderId}/receipt/artifacts/html`,
        );
        expect(downloadsResp.body?.data?.pdf_url).toBe(
          `/api/passenger-app/rides/${orderId}/receipt/artifacts/pdf`,
        );

        const htmlReceipt = await ctx.requestRaw(
          downloadsResp.body!.data!.html_url!,
          {
            headers: { authorization: `Bearer ${ctx.accessToken}` },
          },
        );
        expect(htmlReceipt.status).toBe(200);
        expect(htmlReceipt.text).toContain("VISA ••••2222");

        const pdfReceipt = await ctx.requestRaw(
          downloadsResp.body!.data!.pdf_url!,
          {
            headers: { authorization: `Bearer ${ctx.accessToken}` },
          },
        );
        expect(pdfReceipt.status).toBe(200);
        expect(pdfReceipt.buffer.subarray(0, 8).toString("utf8")).toBe(
          "%PDF-1.7",
        );

        const refundResp = await ctx.requestJson(
          `/api/passenger-app/platform/rides/${orderId}/refund`,
          {
            method: "POST",
            headers: {
              ...PLATFORM_BILLING_HEADERS,
              "content-type": "application/json",
            },
            body: JSON.stringify({ reason: "pg test refund" }),
          },
        );
        expect(refundResp.status).toBe(201);

        const refunded = await ctx.inspectDatabaseState(
          orderId,
          paymentMethodId,
        );
        expect(refunded.chargeRecords).toHaveLength(1);
        expect(refunded.chargeRecords[0]?.status).toBe("refunded");
        expect(refunded.billingPayments).toHaveLength(1);
        expect(refunded.billingPayments[0]?.status).toBe("refunded");
        expect(
          refunded.idempotencyKeys.find(
            (row) => row.idempotency_key === `pax:refund:${orderId}`,
          )?.outcome,
        ).toBe("completed");
        expect(
          refunded.idempotencyKeys.find(
            (row) => row.operation === "refund" && row.entity_id === orderId,
          )?.idempotency_key,
        ).toBe(`pax:refund:${orderId}`);

        const callsBeforeRefundReplay = calls.length;
        const refundReplay = await ctx.requestJson(
          `/api/passenger-app/platform/rides/${orderId}/refund`,
          {
            method: "POST",
            headers: {
              ...PLATFORM_BILLING_HEADERS,
              "content-type": "application/json",
            },
            body: JSON.stringify({ reason: "pg test refund" }),
          },
        );
        expect(refundReplay.status).toBe(201);
        expect(refundReplay.body.data).toEqual(refundResp.body.data);
        expect(calls).toHaveLength(callsBeforeRefundReplay);

        const deleteResp = await ctx.requestJson<{
          data?: { success?: boolean };
        }>(`/api/passenger-app/payment-methods/${paymentMethodId}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${ctx.accessToken}` },
        });
        expect(deleteResp.status).toBe(200);
        expect(deleteResp.body?.data?.success).toBe(true);
      } finally {
        await ctx.close();
      }
    }, 240_000);
  },
);

const SCENARIO_ENV = {
  PAX_PSP_SANDBOX_CANDIDATE_SHA: "a".repeat(40),
  PSP_SANDBOX: "true",
  PSP_MERCHANT_ID: TEST_MERCHANT_ID,
  PSP_HASH_KEY: TEST_HASH_KEY,
  PSP_HASH_IV: TEST_HASH_IV,
  PSP_TOKEN_ENCRYPTION_KEY_NAME: TEST_KEY_RING,
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REPOSITORY: "example/repository",
  GITHUB_RUN_ID: "50000000001",
  GITHUB_RUN_ATTEMPT: "1",
};

/**
 * Stands in for ECPay in the offline checks. It answers in ECPay's documented
 * shapes (amounts as `TradeAmt` / `Amount`) and remembers what it charged.
 */
class SimulatedEcpay {
  readonly requests: string[] = [];
  readonly charged = new Map<string, string>();
  readonly returned = new Set<string>();
  /** Unique as at ECPay: the product cancels each binding trade only once. */
  readonly bindingTrade = {
    MerchantTradeNo: `SIMBIND${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    TradeNo: `2612${String(randomInt(1e11, 1e12))}`,
  };
  readonly bindCardId = `SIM_BIND_CARD_${randomUUID()}`;
  private readonly removedCards = new Set<string>();

  constructor(
    private readonly behaviour: {
      readbackAnswers?: boolean;
      chargesRemovedCards?: boolean;
      returnsMoney?: boolean;
      captureFailure?: { rtnCode: number; rtnMsg: string };
    } = {},
  ) {}

  readonly transport: StageTransport = async (url, init) => {
    const { pathname } = new URL(url);
    this.requests.push(pathname);
    const request = decryptEcpayData(
      (JSON.parse(String(init.body)) as { Data: string }).Data,
      TEST_HASH_KEY,
      TEST_HASH_IV,
    );
    const data = this.answer(pathname, request);
    return data === null
      ? new Response("unavailable", { status: 503 })
      : new Response(JSON.stringify(buildSignedEcpayEnvelope(data)), {
          status: 200,
        });
  };

  private answer(
    pathname: string,
    request: Record<string, unknown>,
  ): Record<string, unknown> | null {
    const order = (request.OrderInfo ?? {}) as Record<string, unknown>;
    const cardId = String(request.BindCardID ?? "");
    const success = { RtnCode: 1, RtnMsg: "Success" };
    if (pathname.endsWith("/Merchant/GetTokenbyBindingCard"))
      return {
        ...success,
        Token: "SIMULATED_MERCHANT_TOKEN_123456",
        TokenExpireDate: "2026/12/25 12:00:00",
      };
    if (pathname.endsWith("/Merchant/CreateBindCard"))
      return {
        ...success,
        OrderInfo: { MerchantTradeNo: this.bindingTrade.MerchantTradeNo },
        ThreeDInfo: {
          ThreeDURL: "https://cc-stage.ecpay.com.tw/ThreeD/Verify?token=sim3ds",
        },
      };
    if (pathname.endsWith("/Merchant/CreatePaymentWithCardID")) {
      const merchantTradeNo = String(order.MerchantTradeNo);
      if (
        this.removedCards.has(cardId) &&
        this.behaviour.chargesRemovedCards !== true
      )
        return { RtnCode: 5100088, RtnMsg: "The BindCard does not exist." };
      if (this.behaviour.captureFailure)
        return {
          RtnCode: this.behaviour.captureFailure.rtnCode,
          RtnMsg: this.behaviour.captureFailure.rtnMsg,
        };
      const tradeNo = `2612${String(randomInt(1e11, 1e12))}`;
      this.charged.set(merchantTradeNo, tradeNo);
      return {
        ...success,
        OrderInfo: {
          MerchantTradeNo: merchantTradeNo,
          TradeNo: tradeNo,
          TradeAmt: order.TotalAmount,
          TradeStatus: "1",
        },
        CardInfo: { Amount: order.TotalAmount, Card4No: "2222" },
      };
    }
    if (pathname.endsWith("/Cashier/QueryTrade")) {
      if (this.behaviour.readbackAnswers === false) return null;
      const merchantTradeNo = String(request.MerchantTradeNo);
      return {
        ...success,
        OrderInfo: {
          MerchantTradeNo: merchantTradeNo,
          TradeNo: this.charged.get(merchantTradeNo),
          TradeAmt: 85,
          TradeStatus: "1",
        },
      };
    }
    if (pathname.endsWith("/CreditDetail/QueryTrade"))
      return {
        ...success,
        RtnValue: { status: "Authorized", amount: 85, close_data: [] },
      };
    if (pathname.endsWith("/Credit/DoAction")) {
      const merchantTradeNo = String(request.MerchantTradeNo);
      if (this.charged.has(merchantTradeNo)) {
        if (this.behaviour.returnsMoney === false)
          return { RtnCode: 10200123, RtnMsg: "取消失敗" };
        this.returned.add(merchantTradeNo);
      }
      return { ...success, MerchantTradeNo: merchantTradeNo };
    }
    if (pathname.endsWith("/Merchant/DeleteMemberBindCard")) {
      this.removedCards.add(cardId);
      return success;
    }
    return null;
  }

  /** The signed form body ECPay's 3DS page posts to OrderResultURL. */
  signedOrderResult(merchantMemberId: string): string {
    return new URLSearchParams({
      ResultData: JSON.stringify(
        buildSignedEcpayEnvelope({
          RtnCode: 1,
          RtnMsg: "綁定成功",
          MerchantID: TEST_MERCHANT_ID,
          MerchantMemberID: merchantMemberId,
          BindCardID: this.bindCardId,
          CardInfo: {
            Card4No: "2222",
            Card6No: "431195",
            CardValidYY: "29",
            CardValidMM: "12",
          },
          OrderInfo: { ...this.bindingTrade, TotalAmount: 5 },
        }),
      ),
    }).toString();
  }
}

/** Steps 01 to 06 without a browser; everything after them is the real flow. */
async function rehearseBinding(flow: StageFlow, ecpay: SimulatedEcpay) {
  const { ctx, facts, recorder } = flow;
  const headers = {
    authorization: `Bearer ${ctx.accessToken}`,
    "content-type": "application/json",
  };
  await recorder.step("01_create_binding_session", async (outcome) => {
    const session = await ctx.requestJson(
      "/api/passenger-app/payment-methods?binding_session=1",
      { headers },
    );
    outcome.httpStatus = session.status;
    expect(session.status).toBe(200);
  });
  await recorder.step("04_get_bind_card_pay_token", async (outcome) => {
    const bound = await ctx.requestJson("/api/passenger-app/payment-methods", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider_token: "SIM_PAY_TOKEN_1234567890" }),
    });
    outcome.accepted = bound.status === 201;
    expect(bound.status).toBe(201);
  });
  await recorder.step("06_three_d_verification", async (outcome) => {
    facts.threeDPerformed = true;
    await forwardOrderResult(flow, outcome, {
      body: ecpay.signedOrderResult(flow.merchantMemberId),
      method: "POST",
      url: "https://ride-dev.smarttransport.tw/api/passenger-app/payment-methods/ecpay/order-result",
    });
  });
}

async function rehearseScenario(
  scenario: StageScenario,
  ecpay: SimulatedEcpay,
) {
  const flow = await openStageFlow({
    taskId: "SR-LIVE-FINANCE-001-DEV-4",
    settings: stageRunSettingsFromEnv(SCENARIO_ENV),
    passengerEmail: `pax-psp-sandbox-${scenario.replaceAll("_", "-")}@example.com`,
    expect,
    runStep: (_name, body) => body(),
    scenario,
    network: ecpay.transport,
  });
  const result = await runStageScenario(flow, scenario, () =>
    rehearseBinding(flow, ecpay),
  );
  return { ...result, flow };
}

const ORDER_ID = "0d9f1c52-6a37-4c1e-9b64-3f2a7d5e8c10";
const CAPTURE_PATH = "/Merchant/CreatePaymentWithCardID";
const READBACK_PATH = "/1.0.0/Cashier/QueryTrade";
const CAPTURE_MTN = digest12(
  deriveEcpayMerchantTradeNo(`pax:capture:${ORDER_ID}`),
);
const TRADE_NO = digest12("simulated-trade");
const CAPTURE_REF = digest12("simulated-capture-reference");

function recordedCall(
  step: string,
  endpoint: string,
  values: Partial<EcpayCallRecord> = {},
): EcpayCallRecord {
  return {
    step,
    host: "ecpg-stage.ecpay.com.tw",
    endpoint,
    startedAt: "2026-12-25T00:00:10.000Z",
    durationMs: 900,
    httpStatus: 200,
    transCode: 1,
    transMsg: "Success",
    responseVerified: true,
    rtnCode: 1,
    rtnMsg: "Success!",
    fields: {},
    error: null,
    ...values,
  };
}

/** A receipt that shows its scenario; the negative cases each break one part. */
function validReceipt(scenario: StageScenario): StageScenarioReceipt {
  const captured = scenario !== "declined";
  const step = "08_capture_with_card_id";
  const answered = {
    merchantTradeNo_sha12: CAPTURE_MTN,
    tradeNo_sha12: TRADE_NO,
    tradeAmt: "85",
    amount: "85",
  };
  const captureAnswered = maskedResponseFields(
    {
      OrderInfo: {
        MerchantTradeNo: deriveEcpayMerchantTradeNo(`pax:capture:${ORDER_ID}`),
        TradeNo: "simulated-trade",
        TradeAmt: 85,
        TradeStatus: "1",
      },
      CardInfo: {
        Amount: 85,
        Card4No: "2222",
      },
    },
    undefined,
    { includeCaptureAmountFields: true },
  );
  const calls: Record<StageScenario, EcpayCallRecord[]> = {
    declined: [
      recordedCall(step, CAPTURE_PATH, {
        rtnCode: 5100088,
        rtnMsg: "The BindCard does not exist.",
      }),
    ],
    timeout: [
      recordedCall(step, CAPTURE_PATH, {
        httpStatus: null,
        transCode: null,
        transMsg: null,
        responseVerified: false,
        rtnCode: null,
        rtnMsg: null,
        error: "injected_test_fault_capture_response_discarded",
      }),
      recordedCall(step, READBACK_PATH, { fields: answered }),
    ],
    duplicate_callback: [
      recordedCall(step, CAPTURE_PATH, { fields: captureAnswered }),
    ],
  };
  const ledger = {
    orderId: ORDER_ID,
    paymentId: `pax-payment:${ORDER_ID}`,
    status: captured ? "refunded" : "manual_recovery",
    amountMinor: 8500,
    rowCount: 1,
  };
  return {
    schema: EVIDENCE_SCHEMA,
    taskId: "SR-LIVE-FINANCE-001-DEV-4",
    scenario,
    timeoutResolution:
      scenario === "timeout" ? "resolved_captured_via_readback" : null,
    candidateSha: SCENARIO_ENV.PAX_PSP_SANDBOX_CANDIDATE_SHA,
    runUrl:
      "https://github.com/example/repository/actions/runs/50000000001/attempts/1",
    runId: "50000000001",
    runAttempt: "1",
    startedAt: "2026-12-25T00:00:00.000Z",
    finishedAt: "2026-12-25T00:00:30.000Z",
    environment: {
      runner: "github-hosted",
      passengerId: `drts_passenger_${scenario}`,
    },
    capturePolicy: syntheticPolicy,
    callbackDelivery: {
      mode: "runner_intercepted_browser_order_result_forwarded_to_mounted_controller",
      fabricatedCallbackUsed: false,
      verifiedByProductController: true,
      forwardedControllerHttpStatus: 200,
      diagDecryptOk: true,
      diagMerchantIdMatches: true,
      merchantMemberIdMatches: true,
      replayCount: 3,
      bindingCallbackReplayIdempotent: true,
      pspTokensRowCountAfterReplay: 1,
      captureReplayZeroExtraPspCalls: true,
    },
    productOrder: {
      orderId: ORDER_ID,
      paymentId: `pax-payment:${ORDER_ID}`,
      paymentMethodId: "3b1f0a86-52c4-4f0b-8f0e-7a6d5c4b3a21",
      cardLast4: "2222",
      currency: "TWD",
      amountMinor: 8500,
      amountTwd: 85,
      captureIdempotencyKey: `pax:capture:${ORDER_ID}`,
    },
    paymentOutcome: {
      status: captured ? "completed" : "failed",
      errorCode: captured ? null : "invalid_method",
      merchantTradeNo_sha12: CAPTURE_MTN,
      tradeNo_sha12: captured ? TRADE_NO : null,
      providerCaptureRef_sha12: captured ? CAPTURE_REF : null,
      attemptCount: 1,
      readbackCount: scenario === "timeout" ? 1 : 0,
      nextOperation: null,
    },
    dualLedger: {
      chargeRecord: {
        ...ledger,
        providerCaptureRef_sha12: captured ? CAPTURE_REF : null,
        idempotencyKey: `pax:capture:${ORDER_ID}`,
        idempotencyOutcome: captured ? "completed" : "failed",
      },
      billingPayment: {
        ...ledger,
        providerPaymentRef_sha12: captured ? CAPTURE_REF : null,
      },
      electronicReceipt: {
        orderId: ORDER_ID,
        verified: captured,
        receiptHtmlContainsMaskedCard: captured ? true : null,
        receiptPdfMagicHeader: captured ? "%PDF-1.7" : null,
      },
    },
    refund: {},
    decline:
      scenario === "declined"
        ? {
            isIssuerDecline: false,
            cardRemovalConfirmed: true,
            ledgerErrorCode: "invalid_method",
          }
        : null,
    faultInjection:
      scenario === "timeout"
        ? {
            injected: true,
            kind: "capture_response_discarded_after_receipt",
            injectedBy: "test_transport",
            endpoint: CAPTURE_PATH,
            host: "ecpg-stage.ecpay.com.tw",
            requestSentAt: "2026-12-25T00:00:10.000Z",
            requestDelivered: true,
            responseReceivedAt: "2026-12-25T00:00:11.000Z",
            upstreamHttpStatus: 200,
            upstreamResponseBytes: 900,
            errorGivenToProduct: "TimeoutError",
          }
        : null,
    duplicateDelivery:
      scenario === "duplicate_callback"
        ? {
            signedBody_sha12: digest12("signed-body"),
            sameSignedBody: true,
            orderResultReplays: 2,
            callbackReplays: 2,
            tripCompletedEventReplays: 2,
            extraEcpayCalls: 0,
            databaseRowsUnchanged: true,
            boundCardRowCount: 1,
          }
        : null,
    captureRequests: [
      {
        sentAt: "2026-12-25T00:00:10.000Z",
        host: "ecpg-stage.ecpay.com.tw",
        endpoint: CAPTURE_PATH,
        merchantTradeNo_sha12: CAPTURE_MTN,
        totalAmount: 85,
        need3D: 0,
      },
    ],
    steps: [
      {
        name: step,
        status: captured ? "passed" : "failed",
        startedAt: "2026-12-25T00:00:09.000Z",
        finishedAt: "2026-12-25T00:00:12.000Z",
        outcome: {},
        error: captured ? null : "capture_failed:invalid_method",
      },
    ],
    calls: calls[scenario],
    testInitiatedCalls: [],
    screenshots: [],
    productFindings: [],
    cleanup: {
      cardBinding: "removed",
      cardRemovedBy: captured ? "product_controller" : "test_direct_call",
      cardRemovedInStep: captured
        ? "10_unbind_stage_card"
        : "07c_remove_card_at_ecpay",
      bindingAuthorizationCancelled: true,
      capturedAmount: captured ? "returned" : "nothing_captured",
      capturedAmountReturnedInStep: captured ? "09_refund_attempt" : null,
      errors: [],
    },
    acceptance: {},
    missingFields: [],
    scenarioFailures: [],
  };
}

describe("SR-LIVE-FINANCE-001-DEV-4 Stage scenarios without ECPay", () => {
  it("refuses to run unless PSP_SANDBOX is exactly true and the candidate is a full SHA", () => {
    expect(stageRunSettingsFromEnv(SCENARIO_ENV)).toMatchObject({
      candidateSha: "a".repeat(40),
      runId: "50000000001",
      runUrl:
        "https://github.com/example/repository/actions/runs/50000000001/attempts/1",
    });
    for (const value of ["false", "TRUE", "1", ""])
      expect(() =>
        stageRunSettingsFromEnv({ ...SCENARIO_ENV, PSP_SANDBOX: value }),
      ).toThrow("refusing_non_sandbox_psp");
    const withoutSandbox: NodeJS.ProcessEnv = { ...SCENARIO_ENV };
    delete withoutSandbox.PSP_SANDBOX;
    expect(() => stageRunSettingsFromEnv(withoutSandbox)).toThrow(
      "refusing_non_sandbox_psp",
    );
    expect(() =>
      stageRunSettingsFromEnv({
        ...SCENARIO_ENV,
        PAX_PSP_SANDBOX_CANDIDATE_SHA: "abc1234",
      }),
    ).toThrow("candidate_sha_must_be_a_full_commit_sha");
    expect(() =>
      stageRunSettingsFromEnv({ ...SCENARIO_ENV, PSP_HASH_KEY: " " }),
    ).toThrow("missing_required_env:PSP_HASH_KEY");
  });

  function providerThrough(
    ecpay: SimulatedEcpay,
    discardFirstCaptureResponse: boolean,
  ) {
    const redactor = new Redactor([TEST_MERCHANT_ID]);
    const calls: EcpayCallRecord[] = [];
    const secrets = {
      merchantId: TEST_MERCHANT_ID,
      hashKey: TEST_HASH_KEY,
      hashIv: TEST_HASH_IV,
      redactor,
    };
    const observed = createScenarioTransport({
      ...secrets,
      discardFirstCaptureResponse,
      transport: ecpay.transport,
    });
    const provider = new EcpayPaymentProvider({
      merchantId: TEST_MERCHANT_ID,
      hashKey: TEST_HASH_KEY,
      hashIv: TEST_HASH_IV,
      sandbox: true,
      fetchFn: createRecordingFetch({
        ...secrets,
        records: calls,
        currentStep: () => "08_capture_with_card_id",
        transport: observed.transport,
      }),
    });
    const capture = (idempotencyKey: string, token: string) =>
      provider.capture({
        idempotencyKey,
        token,
        amountMinor: 8_500,
        currency: "TWD",
        passengerId: "drts_passenger_offline",
      });
    return { provider, calls, observed, redactor, capture };
  }

  it("timeout: delivers the charge, drops the answer, and lets the provider read it back", async () => {
    const ecpay = new SimulatedEcpay();
    const stage = providerThrough(ecpay, true);
    const key = `pax:capture:${ORDER_ID}`;

    expect(await stage.capture(key, "SIM_CARD_TIMEOUT")).toEqual({
      status: "unknown",
    });
    expect(ecpay.charged.size).toBe(1);
    expect(stage.calls[0]).toMatchObject({
      httpStatus: null,
      transCode: null,
      rtnCode: null,
      responseVerified: false,
      fields: {},
      error: expect.stringContaining("injected_test_fault"),
    });
    expect(stage.observed.fault()).toMatchObject({
      injected: true,
      injectedBy: "test_transport",
      requestDelivered: true,
      upstreamHttpStatus: 200,
      errorGivenToProduct: "TimeoutError",
    });

    expect((await stage.provider.readCapture(key)).status).toBe("completed");
    expect(stage.calls[1]).toMatchObject({
      endpoint: READBACK_PATH,
      responseVerified: true,
      rtnCode: 1,
      fields: { merchantTradeNo_sha12: CAPTURE_MTN, tradeAmt: "85" },
    });
    expect(ecpay.requests.filter((p) => p === CAPTURE_PATH)).toHaveLength(1);
    expect(stage.observed.captureRequests).toMatchObject([
      { merchantTradeNo_sha12: CAPTURE_MTN, totalAmount: 85, need3D: 0 },
    ]);

    // The trade number of the dropped answer stays in memory and is masked.
    const trade = stage.observed.authorizedTrade()!;
    expect(stage.redactor.findLeak(trade.tradeNo)).toBe("registered_secret");
    expect(
      stage.redactor.findLeak(
        JSON.stringify([stage.calls, stage.observed.fault()]),
      ),
    ).toBeNull();
  });

  it("timeout: does not claim delivery when the request never reached ECPay", async () => {
    const stage = providerThrough(
      {
        transport: () => Promise.reject(new TypeError("fetch failed")),
      } as unknown as SimulatedEcpay,
      true,
    );
    expect(await stage.capture("pax:capture:lost", "SIM_CARD_LOST")).toEqual({
      status: "unknown",
    });
    expect(stage.observed.fault()).toMatchObject({
      requestDelivered: false,
      upstreamHttpStatus: null,
    });
    expect(stage.observed.authorizedTrade()).toBeNull();
  });

  it("declined: a card removed at ECPay is refused with the provider's own code", async () => {
    const ecpay = new SimulatedEcpay();
    const stage = providerThrough(ecpay, false);
    const key = `pax:capture:${ORDER_ID}`;
    const merchantTradeNo = deriveEcpayMerchantTradeNo(key);
    expect(await stage.provider.unbind("SIM_CARD_REMOVED")).toBe(true);
    const first = await stage.capture(key, "SIM_CARD_REMOVED");
    expect(first).toMatchObject({
      status: "failed",
      error: "invalid_method",
      retryable: false,
    });
    expect(stage.calls.at(-1)).toMatchObject({
      endpoint: CAPTURE_PATH,
      httpStatus: 200,
      responseVerified: true,
      rtnCode: 5100088,
    });
    expect(stage.observed.fault()).toBeNull();
    expect(stage.observed.authorizedTrade()).toBeNull();
    expect(ecpay.charged.size).toBe(0);

    // Same key replay and subsequent order on the same removed card return
    // invalid_method without sending another capture request to ECPay.
    expect(await stage.capture(key, "SIM_CARD_REMOVED")).toEqual({
      status: "failed",
      error: "invalid_method",
      retryable: false,
    });
    expect(
      await stage.capture(
        "pax:capture:removed-card-second-order",
        "SIM_CARD_REMOVED",
      ),
    ).toEqual({
      status: "failed",
      error: "invalid_method",
      retryable: false,
    });
    expect(ecpay.requests.filter((p) => p === CAPTURE_PATH)).toHaveLength(1);
    expect(ecpay.charged.size).toBe(0);

    // Notification, retry/recovery disposition, and finance validator agree.
    expect(
      stage.provider.verifyNotification(
        buildSignedEcpayEnvelope({
          RtnCode: 5100088,
          RtnMsg: "The BindCard does not exist.",
          OrderInfo: { MerchantTradeNo: merchantTradeNo, TradeStatus: 0 },
        }),
      ),
    ).toMatchObject({
      kind: "payment",
      rtnCode: 5100088,
      paymentResult: {
        status: "failed",
        error: "invalid_method",
        retryable: false,
      },
    });
    expect(
      captureDisposition(syntheticPolicy, {
        result: first,
        attemptCount: 1,
        readbackCount: 0,
        now: new Date("2026-12-26T00:00:00.000Z"),
      }),
    ).toMatchObject({
      status: "manual_recovery",
      error: "invalid_method",
      nextOperation: null,
      retryAt: null,
      requestRecoveryNotice: true,
    });

    const consistent = validReceipt("declined");
    expect(
      validatePaymentScenarioReceipt(
        consistent as unknown as PaymentScenarioReceipt,
        SCENARIO_ENV.PAX_PSP_SANDBOX_CANDIDATE_SHA,
      ).rejectionCodes,
    ).not.toContain("pax_source_call_mismatch");

    const contradicted = validReceipt("declined");
    contradicted.paymentOutcome.errorCode = "card_declined";
    contradicted.decline!.ledgerErrorCode = "card_declined";
    expect(
      validatePaymentScenarioReceipt(
        contradicted as unknown as PaymentScenarioReceipt,
        SCENARIO_ENV.PAX_PSP_SANDBOX_CANDIDATE_SHA,
      ).rejectionCodes,
    ).toContain("pax_source_call_mismatch");
  });

  it("declined: 10100252 insufficient funds maps to card_declined consistently across capture, notification, recovery, and finance validator", async () => {
    const ecpay = new SimulatedEcpay({
      captureFailure: { rtnCode: 10100252, rtnMsg: "額度不足" },
    });
    const stage = providerThrough(ecpay, false);
    const bindCardId = "SIM_CARD_INSUFFICIENT_FUNDS_10100252";
    const keyA = "pax:capture:insufficient-funds-10100252-a";
    const keyB = "pax:capture:insufficient-funds-10100252-b";
    const merchantTradeNo = deriveEcpayMerchantTradeNo(keyA);

    const first = await stage.capture(keyA, bindCardId);
    expect(first).toEqual({
      status: "failed",
      error: "card_declined",
      retryable: false,
    });
    expect(stage.calls.at(-1)).toMatchObject({
      endpoint: CAPTURE_PATH,
      httpStatus: 200,
      responseVerified: true,
      rtnCode: 10100252,
    });
    expect(stage.observed.fault()).toBeNull();
    expect(stage.observed.authorizedTrade()).toBeNull();
    expect(ecpay.charged.size).toBe(0);

    // Same key replay and second order on the same declined card do not resend capture.
    expect(await stage.capture(keyA, bindCardId)).toEqual({
      status: "failed",
      error: "card_declined",
      retryable: false,
    });
    expect(await stage.capture(keyB, bindCardId)).toEqual({
      status: "failed",
      error: "card_declined",
      retryable: false,
    });
    expect(ecpay.requests.filter((p) => p === CAPTURE_PATH)).toHaveLength(1);
    expect(ecpay.charged.size).toBe(0);

    expect(
      stage.provider.verifyNotification(
        buildSignedEcpayEnvelope({
          RtnCode: 10100252,
          RtnMsg: "額度不足",
          OrderInfo: { MerchantTradeNo: merchantTradeNo, TradeStatus: 0 },
        }),
      ),
    ).toMatchObject({
      kind: "payment",
      rtnCode: 10100252,
      paymentResult: {
        status: "failed",
        error: "card_declined",
        retryable: false,
      },
    });
    expect(
      captureDisposition(syntheticPolicy, {
        result: first,
        attemptCount: 1,
        readbackCount: 0,
        now: new Date("2026-12-26T00:00:00.000Z"),
      }),
    ).toMatchObject({
      status: "manual_recovery",
      error: "card_declined",
      nextOperation: null,
      retryAt: null,
      requestRecoveryNotice: true,
    });

    const receipt = validReceipt("declined");
    receipt.calls[0]!.rtnCode = 10100252;
    receipt.calls[0]!.rtnMsg = "額度不足";
    receipt.paymentOutcome.errorCode = "card_declined";
    receipt.decline!.ledgerErrorCode = "card_declined";
    receipt.steps[0]!.error = "capture_failed:card_declined";
    expect(evaluateStageScenario(receipt)).toEqual([]);
    expect(
      validatePaymentScenarioReceipt(
        receipt as unknown as PaymentScenarioReceipt,
        SCENARIO_ENV.PAX_PSP_SANDBOX_CANDIDATE_SHA,
      ).rejectionCodes,
    ).not.toContain("pax_source_call_mismatch");

    const contradicted = validReceipt("declined");
    contradicted.calls[0]!.rtnCode = 10100252;
    contradicted.calls[0]!.rtnMsg = "額度不足";
    contradicted.paymentOutcome.errorCode = "invalid_method";
    contradicted.decline!.ledgerErrorCode = "invalid_method";
    contradicted.steps[0]!.error = "capture_failed:invalid_method";
    expect(
      validatePaymentScenarioReceipt(
        contradicted as unknown as PaymentScenarioReceipt,
        SCENARIO_ENV.PAX_PSP_SANDBOX_CANDIDATE_SHA,
      ).rejectionCodes,
    ).toContain("pax_source_call_mismatch");
  });

  it("records an expected refusal as a failed step and still returns its value", async () => {
    const recorder = new StageStepRecorder(new Redactor(), (_name, body) =>
      body(),
    );
    expect(
      await recorder.step(
        "refused",
        async () => "refusal",
        (value) => `expected:${value}`,
      ),
    ).toBe("refusal");
    await recorder.step(
      "completed",
      async () => "ok",
      () => null,
    );
    await expect(
      recorder.step("broken", () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    recorder.skipped("not_run", "nothing to do");
    expect(
      recorder.steps.map(({ name, status, error }) => [name, status, error]),
    ).toEqual([
      ["refused", "failed", "expected:refusal"],
      ["completed", "passed", null],
      ["broken", "failed", "boom"],
      ["not_run", "skipped", null],
    ]);
  });

  it.each(STAGE_SCENARIOS)(
    "%s: a complete receipt passes every check and carries no identifier",
    (scenario) => {
      const receipt = validReceipt(scenario);
      expect(evaluateStageScenario(receipt)).toEqual([]);
      expect(findMissingScenarioFields(receipt)).toEqual([]);
      expect(scanDeidentifiedPayloadForLeaks(receipt)).toEqual([]);
    },
  );

  it.each<[string, (fields: Record<string, Scalar>) => void]>([
    [
      "missing responseAmountFieldNames",
      (fields) => {
        delete fields.responseAmountFieldNames;
      },
    ],
    [
      "TradeAmt source is CardInfo instead of OrderInfo",
      (fields) => {
        fields.responseAmountFieldNames = "CardInfo.Amount,CardInfo.TradeAmt";
      },
    ],
    [
      "TradeAmt source is unqualified top-level TradeAmt",
      (fields) => {
        fields.responseAmountFieldNames = "TradeAmt";
      },
    ],
    [
      "multiple sources with leaf name TradeAmt",
      (fields) => {
        fields.responseAmountFieldNames =
          "CardInfo.Amount,CardInfo.TradeAmt,OrderInfo.TradeAmt";
      },
    ],
    [
      "CardInfo.Amount alone without OrderInfo.TradeAmt",
      (fields) => {
        delete fields.tradeAmt;
        fields.responseAmountFieldNames = "CardInfo.Amount";
      },
    ],
  ])(
    "duplicate_callback: still reports missing totalAmount when %s",
    (_label, mutateFields) => {
      const receipt = validReceipt("duplicate_callback");
      mutateFields(receipt.calls[0]!.fields);
      expect(findMissingScenarioFields(receipt)).toEqual([
        "calls.08_capture_with_card_id.totalAmount",
      ]);
    },
  );

  type Breakage = [
    scenario: StageScenario,
    failure: string,
    mutate: (receipt: StageScenarioReceipt) => void,
  ];
  const BREAKAGES: Breakage[] = [
    [
      "declined",
      "decline_is_not_a_verified_provider_refusal",
      (r) => (r.calls[0]!.responseVerified = false),
    ],
    [
      "declined",
      "decline_is_not_a_verified_provider_refusal",
      (r) => (r.calls[0]!.rtnCode = 10300066),
    ],
    [
      "declined",
      "capture_not_sent_exactly_once",
      (r) => {
        r.calls = [];
        r.captureRequests = [];
      },
    ],
    [
      "declined",
      "decline_error_code_unexpected",
      (r) => (r.paymentOutcome.errorCode = "unavailable"),
    ],
    [
      "declined",
      "uncaptured_payment_has_capture_reference",
      (r) => {
        r.dualLedger!.chargeRecord.providerCaptureRef_sha12 = CAPTURE_REF;
        r.dualLedger!.billingPayment.providerPaymentRef_sha12 = CAPTURE_REF;
      },
    ],
    [
      "declined",
      "decline_ledger_state_unexpected",
      (r) => (r.dualLedger!.chargeRecord.idempotencyOutcome = "unknown"),
    ],
    [
      "declined",
      "decline_cause_not_recorded",
      (r) => (r.decline!.isIssuerDecline = true),
    ],
    [
      "timeout",
      "timeout_request_not_delivered",
      (r) => (r.faultInjection!.requestDelivered = false),
    ],
    [
      "timeout",
      "timeout_capture_recorded_as_answered",
      (r) => {
        r.calls[0]!.httpStatus = 200;
        r.calls[0]!.rtnCode = 1;
        r.calls[0]!.responseVerified = true;
      },
    ],
    [
      "timeout",
      "capture_not_sent_exactly_once",
      (r) => r.captureRequests.push(r.captureRequests[0]!),
    ],
    [
      "timeout",
      "timeout_result_not_from_readback",
      (r) => r.calls.splice(1, 1),
    ],
    [
      "timeout",
      "timeout_not_captured_via_readback:unresolved_readback_pending",
      (r) => (r.timeoutResolution = "unresolved_readback_pending"),
    ],
    [
      "duplicate_callback",
      "duplicate_callback_not_delivered_twice",
      (r) => (r.duplicateDelivery!.callbackReplays = 1),
    ],
    [
      "duplicate_callback",
      "duplicate_callback_not_delivered_twice",
      (r) => (r.duplicateDelivery!.sameSignedBody = false),
    ],
    [
      "duplicate_callback",
      "duplicate_callback_changed_state",
      (r) => (r.duplicateDelivery!.extraEcpayCalls = 1),
    ],
    [
      "duplicate_callback",
      "trip_completion_not_replayed",
      (r) => (r.duplicateDelivery!.tripCompletedEventReplays = 0),
    ],
    [
      "duplicate_callback",
      "ledger_row_count_not_one",
      (r) => (r.dualLedger!.billingPayment.rowCount = 2),
    ],
    [
      "duplicate_callback",
      "ledgers_disagree",
      (r) => (r.dualLedger!.billingPayment.status = "captured"),
    ],
    [
      "duplicate_callback",
      "unexpected_fault_injection",
      (r) => (r.faultInjection = validReceipt("timeout").faultInjection),
    ],
    [
      "duplicate_callback",
      "cleanup_captured_amount_not_returned",
      (r) => (r.cleanup.capturedAmount = "not_returned"),
    ],
    [
      "duplicate_callback",
      "cleanup_card_binding_not_removed",
      (r) => (r.cleanup.cardBinding = "not_removed"),
    ],
    [
      "timeout",
      "cleanup_error:refund:refund_not_confirmed:captured",
      (r) => r.cleanup.errors.push("refund:refund_not_confirmed:captured"),
    ],
    [
      "timeout",
      "capture_request_does_not_match_order",
      (r) => (r.captureRequests[0]!.totalAmount = 5),
    ],
    [
      "duplicate_callback",
      "step_failed:09_refund_attempt",
      (r) =>
        r.steps.push({
          ...r.steps[0]!,
          name: "09_refund_attempt",
          status: "failed",
        }),
    ],
  ];
  it.each(BREAKAGES)("%s: reports %s", (scenario, failure, mutate) => {
    const receipt = validReceipt(scenario);
    mutate(receipt);
    expect(evaluateStageScenario(receipt)).toContain(failure);
  });

  it("lists fields the product did not provide and leaves them empty", () => {
    const receipt = validReceipt("declined");
    delete receipt.paymentOutcome.nextOperation;
    receipt.callbackDelivery.diagDecryptOk = null;
    receipt.calls[0]!.rtnCode = null;
    receipt.dualLedger!.electronicReceipt = {};
    expect(findMissingScenarioFields(receipt)).toEqual([
      "callbackDelivery.diagDecryptOk",
      "dualLedger.electronicReceipt.orderId",
      "dualLedger.electronicReceipt.verified",
      "paymentOutcome.nextOperation",
      "calls.08_capture_with_card_id.rtnCode",
    ]);
    expect(receipt.callbackDelivery.diagDecryptOk).toBeNull();
    expect(receipt.paymentOutcome).not.toHaveProperty("nextOperation");
  });

  it("writes a failing receipt with its reasons and withholds a leaking one", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "stage-scenario-"));
    try {
      const redactor = new Redactor(["SECRET_BIND_CARD_ID"]);
      const failing = validReceipt("timeout");
      failing.cleanup.capturedAmount = "not_returned";
      expect(
        writeScenarioReceipt(
          redactor,
          failing,
          "stopped with SECRET_BIND_CARD_ID",
          directory,
        ),
      ).toEqual([
        "flow_error:stopped with [REDACTED]",
        "cleanup_captured_amount_not_returned",
      ]);
      const read = (file: string) =>
        readFileSync(path.join(directory, file), "utf8");
      const written = JSON.parse(read("evidence-timeout.json"));
      expect(written.scenarioFailures).toHaveLength(2);
      expect(written.acceptance.scenario_checks_passed).toBe(false);
      expect(written.acceptance).not.toHaveProperty("satisfied");
      expect(read("summary-timeout.md")).toContain(
        "scenario checks passed: **false**",
      );

      const leaking = validReceipt("duplicate_callback");
      leaking.productOrder.note = "SECRET_BIND_CARD_ID";
      expect(
        writeScenarioReceipt(redactor, leaking, null, directory),
      ).toContain("receipt_withheld_leak_detected");
      for (const file of readdirSync(directory))
        expect(read(file)).not.toContain("SECRET_BIND_CARD_ID");
      expect(JSON.parse(read("evidence-duplicate-callback.json"))).toEqual({
        error: "artifact_withheld_leak_detected",
        kind: "registered_secret",
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("requires separate payments, one candidate and one run across the receipts", () => {
    const expected = { candidateSha: "a".repeat(40), runId: "50000000001" };
    const separate = (scenario: StageScenario, digit: string) => {
      const receipt = validReceipt(scenario);
      const orderId = `${digit}d9f1c52-6a37-4c1e-9b64-3f2a7d5e8c10`;
      receipt.productOrder.orderId = orderId;
      receipt.productOrder.paymentId = `pax-payment:${orderId}`;
      receipt.productOrder.paymentMethodId = `method-${digit}`;
      return receipt;
    };
    const receipts: Record<string, unknown> = {
      "evidence.json": {
        ...separate("duplicate_callback", "0"),
        environment: { passengerId: "drts_passenger_success" },
      },
      "evidence-timeout.json": separate("timeout", "1"),
      "evidence-duplicate-callback.json": separate("duplicate_callback", "2"),
      "evidence-declined.json": separate("declined", "3"),
    };
    expect(crossCheckStageReceipts(receipts, expected)).toEqual([]);

    const copied = {
      ...separate("declined", "1"),
      candidateSha: "b".repeat(40),
      runId: "50000000002",
    };
    expect(
      crossCheckStageReceipts(
        {
          ...receipts,
          "evidence-duplicate-callback.json": null,
          "evidence-declined.json": copied,
        },
        expected,
      ),
    ).toEqual([
      "receipt_missing_or_withheld:evidence-duplicate-callback.json",
      "candidate_sha_differs:evidence-declined.json",
      "run_id_differs:evidence-declined.json",
      "productOrder.orderId_shared:evidence-timeout.json,evidence-declined.json",
      "productOrder.paymentId_shared:evidence-timeout.json,evidence-declined.json",
      "productOrder.paymentMethodId_shared:evidence-timeout.json,evidence-declined.json",
    ]);
  });
});

describe.skipIf(!hostedPaymentEnabled)(
  "SR-LIVE-FINANCE-001-DEV-4 scenario rehearsal: real product and PostgreSQL, simulated ECPay",
  () => {
    function expectClean(flow: StageFlow, receipt: StageScenarioReceipt): void {
      const summary = renderScenarioSummaryMarkdown(receipt);
      expect(flow.redactor.findLeak(JSON.stringify(receipt))).toBeNull();
      expect(flow.redactor.findLeak(summary)).toBeNull();
      expect(scanDeidentifiedPayloadForLeaks(receipt)).toEqual([]);
    }

    function financeEvaluation(receipt: StageScenarioReceipt) {
      return validatePaymentScenarioReceipt(
        receipt as unknown as PaymentScenarioReceipt,
        receipt.candidateSha,
      );
    }

    it("declined: the product records ECPay's refusal in both ledgers and charges nothing", async () => {
      const ecpay = new SimulatedEcpay();
      const { receipt, flowError, flow } = await rehearseScenario(
        "declined",
        ecpay,
      );
      expect(flowError).toBeNull();
      expect(evaluateStageScenario(receipt)).toEqual([]);
      expect(findMissingScenarioFields(receipt)).toEqual([]);
      expect(receipt.paymentOutcome).toMatchObject({
        status: "failed",
        errorCode: "invalid_method",
        attemptCount: 1,
        readbackCount: 0,
      });
      expect(receipt.decline?.ledgerErrorCode).toBe("invalid_method");
      expect(
        receipt.calls.find((call) => call.endpoint === CAPTURE_PATH)?.rtnCode,
      ).toBe(5100088);
      expect(ecpay.charged.size).toBe(0);
      expect(receipt.testInitiatedCalls.map((call) => call.endpoint)).toEqual([
        "/Merchant/DeleteMemberBindCard",
      ]);
      expect(financeEvaluation(receipt).rejectionCodes).toEqual([]);
      expectClean(flow, receipt);
    }, 240_000);

    it("timeout: the product's own schedule finds the charge and never charges again", async () => {
      const ecpay = new SimulatedEcpay();
      const { receipt, flowError, flow } = await rehearseScenario(
        "timeout",
        ecpay,
      );
      expect(flowError).toBeNull();
      expect(evaluateStageScenario(receipt)).toEqual([]);
      expect(findMissingScenarioFields(receipt)).toEqual([]);
      expect(receipt.timeoutResolution).toBe("resolved_captured_via_readback");
      expect(ecpay.requests.filter((p) => p === CAPTURE_PATH)).toHaveLength(1);
      expect(ecpay.returned.size).toBe(1);
      expect(receipt.cleanup).toMatchObject({
        cardRemovedBy: "product_controller",
        capturedAmountReturnedInStep: "09_refund_attempt",
      });
      expect(financeEvaluation(receipt).rejectionCodes).toEqual([]);
      expectClean(flow, receipt);
    }, 240_000);

    it("duplicate_callback: repeated signed results and trip events change nothing", async () => {
      const ecpay = new SimulatedEcpay();
      const { receipt, flowError, flow } = await rehearseScenario(
        "duplicate_callback",
        ecpay,
      );
      expect(flowError).toBeNull();
      expect(evaluateStageScenario(receipt)).toEqual([]);
      expect(receipt.duplicateDelivery).toMatchObject({
        orderResultReplays: 2,
        callbackReplays: 2,
        extraEcpayCalls: 0,
        databaseRowsUnchanged: true,
      });
      expect(ecpay.returned.size).toBe(1);
      expect(findMissingScenarioFields(receipt)).toEqual([]);
      expect(financeEvaluation(receipt).rejectionCodes).toEqual([]);
      expectClean(flow, receipt);
    }, 240_000);

    it("timeout without a readable result stays unresolved, fails, and the money is returned", async () => {
      const ecpay = new SimulatedEcpay({ readbackAnswers: false });
      const { receipt, flowError, flow } = await rehearseScenario(
        "timeout",
        ecpay,
      );
      expect(flowError).toBeNull();
      expect(receipt.timeoutResolution).toBe("unresolved_readback_pending");
      expect(receipt.paymentOutcome).toMatchObject({
        status: "unknown",
        errorCode: "unknown",
        readbackCount: 2,
        providerCaptureRef_sha12: null,
      });
      expect(evaluateStageScenario(receipt)).toContain(
        "timeout_not_captured_via_readback:unresolved_readback_pending",
      );
      expect(ecpay.charged.size).toBe(1);
      expect(ecpay.returned.size).toBe(1);
      expect(receipt.cleanup).toMatchObject({
        cardBinding: "removed",
        cardRemovedBy: "test_direct_call",
        capturedAmount: "returned",
        capturedAmountReturnedInStep: "09b_void_charge_at_ecpay",
        errors: [],
      });
      expect(financeEvaluation(receipt).rejectionCodes).toEqual([]);
      expectClean(flow, receipt);
    }, 240_000);

    it("a charge that should have been refused, and cannot be refunded, fails with both reasons", async () => {
      const ecpay = new SimulatedEcpay({
        chargesRemovedCards: true,
        returnsMoney: false,
      });
      const { receipt, flowError, flow } = await rehearseScenario(
        "declined",
        ecpay,
      );
      expect(flowError).toBe("capture_completed_although_card_was_removed");
      const failures = evaluateStageScenario(receipt);
      expect(failures).toContain("cleanup_captured_amount_not_returned");
      expect(failures).toContain("decline_is_not_a_verified_provider_refusal");
      expect(receipt.cleanup.errors.join()).toContain("refund_not_confirmed");
      expectClean(flow, receipt);
    }, 240_000);
  },
);
