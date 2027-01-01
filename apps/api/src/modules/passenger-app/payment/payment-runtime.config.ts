import {
  EcpayPaymentProvider,
  type EcpayFetchFn,
} from "./ecpay-payment-provider";
import {
  FakePaymentProvider,
  assertFakePaymentEnvironment,
} from "./fake-payment-provider";
import {
  UnconfiguredPaymentProvider,
  type PaymentProviderPort,
} from "./payment-provider.port";
import reviewProfile from "../review-demo/simulation-profile.json";
import { PaymentTokenCipher } from "./payment-token-cipher";

export interface PaymentRuntime {
  provider: PaymentProviderPort;
  cipher: PaymentTokenCipher | null;
  /** Exact dev browser origins mapped to deployment-owned 3DS endpoints. */
  orderResultUrls?: ReadonlyMap<string, string>;
  /** Dev rollback never consumes attempts for Stage orders. */
  deferEcpay?: boolean;
  /** Only present on the dev review site with ECPay Stage active. */
  stageReview?: {
    /** Only for already-booked fake orders. Never used to bind or select a card. */
    priorCapture: {
      provider: FakePaymentProvider;
      cipher: PaymentTokenCipher;
    };
  };
}

function devOrderResultUrls(env: NodeJS.ProcessEnv) {
  if (
    env.DRTS_ENV !== "development" ||
    env.PSP_ORDER_RESULT_ORIGINS === undefined
  )
    return undefined;
  const [publicSite, service, extra] = env.PSP_ORDER_RESULT_ORIGINS.split(",");
  const base = "/api/passenger-app/payment-methods/ecpay/";
  if (
    publicSite !== "https://ride.smarttransport.tw" ||
    !service ||
    !/^https:\/\/drts-dev-passenger-app-web-[a-z0-9-]+(\.a)?\.run\.app$/.test(
      service,
    ) ||
    extra !== undefined ||
    env.PSP_RETURN_URL !== service + base + "callback" ||
    env.PSP_ORDER_RESULT_URL !== service + base + "order-result"
  )
    throw new Error("Invalid dev payment order result origins.");
  return new Map(
    [publicSite, service].map((origin) => [
      origin,
      origin + base + "order-result",
    ]),
  );
}

export const ECPAY_PAYMENT_REQUIRED_SECRETS = [
  "PSP_MERCHANT_ID",
  "PSP_HASH_KEY",
  "PSP_HASH_IV",
  "PSP_SANDBOX",
  "PSP_TOKEN_ENCRYPTION_KEY_NAME",
] as const;

const LEGACY_FAKE_PAYMENT_REQUIRED_SECRETS = [
  "PSP_MERCHANT_ID",
  "PSP_API_KEY",
  "PSP_SANDBOX",
  "PSP_TOKEN_ENCRYPTION_KEY_NAME",
] as const;

/** PSP_PROVIDER is opt-in. Complete secrets alone never select a fake or make
 * an uncontracted real adapter available. No network/Secret Manager access.
 */
export function paymentRuntimeFromEnv(
  env: NodeJS.ProcessEnv,
  options?: { fetchFn?: EcpayFetchFn; now?: () => Date },
): PaymentRuntime {
  const selection = env.PSP_PROVIDER?.trim();
  // Validate before considering partial settings: production fake must fail
  // startup even when disabled by missing secrets.
  if (selection === "fake") assertFakePaymentEnvironment(env);

  const usesEcpaySecretGroup =
    selection === "ecpay" ||
    Boolean(env.PSP_HASH_KEY?.trim() || env.PSP_HASH_IV?.trim());

  const required = usesEcpaySecretGroup
    ? ECPAY_PAYMENT_REQUIRED_SECRETS
    : LEGACY_FAKE_PAYMENT_REQUIRED_SECRETS;

  if (!required.every((name) => env[name]?.trim()))
    return { provider: new UnconfiguredPaymentProvider(), cipher: null };

  if (env.PSP_SANDBOX !== "true" && env.PSP_SANDBOX !== "false")
    throw new Error("PSP_SANDBOX must be true or false.");

  if (selection === "ecpay") {
    if (env.DRTS_ENV === "development" && env.PSP_SANDBOX !== "true")
      throw new Error("Development ECPay requires Stage.");
    const orderResultUrls = devOrderResultUrls(env);
    const cipher = new PaymentTokenCipher(env.PSP_TOKEN_ENCRYPTION_KEY_NAME!);
    const rawBindingAuthAmount = env.PSP_BINDING_AUTH_AMOUNT_TWD?.trim();
    const bindingAuthAmountTwd =
      rawBindingAuthAmount !== undefined && rawBindingAuthAmount !== ""
        ? Number(rawBindingAuthAmount)
        : undefined;
    const provider = new EcpayPaymentProvider({
      merchantId: env.PSP_MERCHANT_ID!,
      hashKey: env.PSP_HASH_KEY!,
      hashIv: env.PSP_HASH_IV!,
      sandbox: env.PSP_SANDBOX === "true",
      ...(env.PSP_RETURN_URL ? { returnUrl: env.PSP_RETURN_URL } : {}),
      ...(env.PSP_ORDER_RESULT_URL
        ? { orderResultUrl: env.PSP_ORDER_RESULT_URL }
        : {}),
      ...(bindingAuthAmountTwd !== undefined ? { bindingAuthAmountTwd } : {}),
      ...(options?.fetchFn ? { fetchFn: options.fetchFn } : {}),
      ...(options?.now ? { now: options.now } : {}),
    });
    const runtime = {
      provider,
      cipher,
      ...(orderResultUrls ? { orderResultUrls } : {}),
    };
    if (
      env.DRTS_ENV === "development" &&
      env.PAX_REVIEW_DEMO_ENABLED === "true"
    ) {
      // During a rollout, a fake order can complete on the new revision.
      // Keep its public profile separate from the mounted ECPay key ring.
      return {
        ...runtime,
        stageReview: {
          priorCapture: {
            provider: new FakePaymentProvider(env),
            cipher: new PaymentTokenCipher(
              JSON.stringify(
                reviewProfile.payment.PSP_TOKEN_ENCRYPTION_KEY_NAME,
              ),
            ),
          },
        },
      };
    }
    return runtime;
  }

  if (selection !== "fake")
    return { provider: new UnconfiguredPaymentProvider(), cipher: null };
  if (env.PSP_SANDBOX !== "true")
    throw new Error("Fake payment provider requires sandbox mode.");
  return {
    provider: new FakePaymentProvider(env),
    cipher: new PaymentTokenCipher(env.PSP_TOKEN_ENCRYPTION_KEY_NAME!),
    ...(env.DRTS_ENV === "development" && env.PAX_REVIEW_DEMO_ENABLED === "true"
      ? { deferEcpay: true }
      : {}),
  };
}
