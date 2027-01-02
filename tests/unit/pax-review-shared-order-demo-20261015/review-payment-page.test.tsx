// @vitest-environment jsdom
import { randomBytes } from "node:crypto";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { PaymentChargeService } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.service";
import { paymentRuntimeFromEnv } from "../../../apps/api/src/modules/passenger-app/payment/payment-runtime.config";
import { ReviewDemoController } from "../../../apps/api/src/modules/passenger-app/review-demo/review-demo.controller";
import PaymentMethodsPage from "../../../apps/passenger-app-web/app/account/payment-methods/page";
import { ReviewDemoProvider } from "../../../apps/passenger-app-web/components/review-demo/review-context";
import { PassengerLocaleProvider } from "../../../apps/passenger-app-web/lib/i18n";
import {
  apiWireResponse,
  me,
} from "../pax-web-shell-20261009/api-wire-fixtures";

vi.mock("../../../apps/passenger-app-web/node_modules/next/navigation", () => ({
  usePathname: () => "/account/payment-methods",
  useRouter: () => ({ push: vi.fn() }),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function reviewConfig(provider: string) {
  vi.stubEnv("DRTS_ENV", "development");
  vi.stubEnv("PAX_REVIEW_DEMO_ENABLED", "true");
  const runtime = paymentRuntimeFromEnv({
    DRTS_ENV: "development",
    PAX_REVIEW_DEMO_ENABLED: "true",
    PSP_PROVIDER: provider,
    PSP_SANDBOX: "true",
    PSP_MERCHANT_ID: "qa-only",
    PSP_API_KEY: "qa-only",
    ...(provider === "ecpay"
      ? {
          PSP_HASH_KEY: randomBytes(8).toString("hex"),
          PSP_HASH_IV: randomBytes(8).toString("hex"),
        }
      : {}),
    PSP_TOKEN_ENCRYPTION_KEY_NAME: JSON.stringify({
      activeKeyId: "test",
      keys: { test: randomBytes(32).toString("base64") },
    }),
  });
  const charges = new PaymentChargeService(null!, runtime);
  const controller = new ReviewDemoController(
    null!,
    null!,
    null!,
    null!,
    charges,
    null!,
  );
  return deepToSnakeCase(controller.config());
}

it.each(["fake", "ecpay", "unavailable"])(
  "renders only the payment mode from the API runtime (%s)",
  async (provider) => {
    const config = reviewConfig(provider);
    expect(config).toMatchObject({
      data: { payment_provider: provider, enabled: true },
    });
    let ready!: (value: Response) => void;
    const deferred = new Promise<Response>((resolve) => {
      ready = resolve;
    });
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/review-demo/config")) return deferred;
      if (url.endsWith("/me")) return apiWireResponse(me);
      if (url.endsWith("/payment-methods"))
        return apiWireResponse({ methods: [] });
      throw new Error("Unexpected payment request");
    });
    vi.stubGlobal("fetch", fetch);
    render(
      <PassengerLocaleProvider initialLocale="en-US">
        <ReviewDemoProvider>
          <PaymentMethodsPage />
        </ReviewDemoProvider>
      </PassengerLocaleProvider>,
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(screen.queryByRole("combobox")).toBeNull();
    ready(Response.json(config));
    if (provider === "unavailable") {
      await screen.findByRole("alert");
      expect(screen.queryByRole("combobox")).toBeNull();
      expect(fetch).toHaveBeenCalledOnce();
    } else {
      const name =
        provider === "fake" ? "Simulated PSP result" : "ECPay Stage scenario";
      await screen.findByLabelText(name);
      expect(screen.getAllByRole("combobox")).toHaveLength(1);
      await waitFor(() =>
        expect(
          fetch.mock.calls.some(([url]) => url.endsWith("/payment-methods")),
        ).toBe(true),
      );
      expect(document.body.textContent?.includes("simulated PSP")).toBe(
        provider === "fake",
      );
    }
  },
);
