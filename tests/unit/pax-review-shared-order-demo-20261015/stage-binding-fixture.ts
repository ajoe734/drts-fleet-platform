import {
  buildEcpayEnvelope,
  decryptEcpayData,
} from "../../../apps/api/src/modules/passenger-app/payment/ecpay-cipher";
import { PaymentMethodController } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.controller";
import { PaymentMethodService } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import { paymentRuntimeFromEnv } from "../../../apps/api/src/modules/passenger-app/payment/payment-runtime.config";

// Real controller, service, runtime and adapter. Stub only the account,
// storage and PSP transport. Record callback URLs, never the credentials.
export function stageBindingFixture(env: NodeJS.ProcessEnv) {
  const merchantId = "test-merchant";
  const hashKey = "K".repeat(16);
  const hashIv = "V".repeat(16);
  const settings = {
    ...env,
    PSP_SANDBOX: "true",
    PSP_MERCHANT_ID: merchantId,
    PSP_HASH_KEY: hashKey,
    PSP_HASH_IV: hashIv,
    PSP_TOKEN_ENCRYPTION_KEY_NAME: JSON.stringify({
      activeKeyId: "test",
      keys: { test: Buffer.alloc(32, 1).toString("base64") },
    }),
  };
  const sent: [string, unknown, unknown][] = [];
  const runtime = paymentRuntimeFromEnv(settings, {
    fetchFn: async (url, init) => {
      const request = decryptEcpayData(
        JSON.parse(String(init.body)).Data,
        hashKey,
        hashIv,
      );
      const operation = new URL(url).pathname.split("/").pop()!;
      const order = request.OrderInfo as Record<string, unknown> | undefined;
      sent.push([
        operation,
        order?.ReturnURL ?? request.ReturnURL,
        request.OrderResultURL,
      ]);
      const response = buildEcpayEnvelope({
        merchantId,
        hashKey,
        hashIv,
        data:
          operation === "GetTokenbyBindingCard"
            ? { RtnCode: 1, Token: "fixture_merchant_token" }
            : {
                RtnCode: 1,
                ThreeDInfo: {
                  ThreeDURL: "https://cc-stage.ecpay.com.tw/ThreeD/Verify",
                },
              },
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          MerchantID: merchantId,
          RpHeader: response.RqHeader,
          TransCode: 1,
          Data: response.Data,
        }),
      };
    },
  });
  let claims = 0;
  const service = new PaymentMethodService(
    {
      list: async () => [],
      claimBinding: async () => ({
        idempotencyKey: "bind-" + ++claims,
        methodId: "unused",
      }),
      bindingOutcome: async () => undefined,
    } as unknown as ConstructorParameters<typeof PaymentMethodService>[0],
    runtime,
  );
  const controller = new PaymentMethodController(service, {
    getMe: async () => ({
      account: {
        drtsPassengerId: "test-passenger",
        verifiedEmail: "pax@example.invalid",
      },
    }),
  } as unknown as ConstructorParameters<typeof PaymentMethodController>[1]);
  return { controller, sent, settings, claimCount: () => claims };
}
