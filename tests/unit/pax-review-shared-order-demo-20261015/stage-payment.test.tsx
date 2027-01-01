// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { StageReviewPaymentMethods } from "../../../apps/passenger-app-web/components/payment/stage-review-payment-methods";
import type { EcpaySdkGlobal } from "../../../apps/passenger-app-web/components/payment/ecpay-hosted-fields";
import {
  apiWireResponse,
  me,
} from "../pax-web-shell-20261009/api-wire-fixtures";

vi.mock("../../../apps/passenger-app-web/node_modules/next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const stage = {
  provider: "ecpay",
  sandbox: true,
  serverType: "Stage",
  sdkScriptUrl: "https://ecpg-stage.ecpay.com.tw/Scripts/sdk-1.0.0.js",
  merchantToken: "synthetic_stage_merchant",
  approvedActionOrigins: ["https://cc-stage.ecpay.com.tw"],
};
const methodsPath = "/api/passenger-app/payment-methods";

async function mount(
  trial: boolean,
  session = stage,
  actionOrigin = "https://cc-stage.ecpay.com.tw",
) {
  const posts: { url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/me")) return apiWireResponse(me);
    if (url === methodsPath + "/binding-session" && init?.method === "POST")
      return apiWireResponse(session, 201);
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return apiWireResponse({
        status: "action_required",
        nextActionUrl: actionOrigin + "/ThreeD/Verify",
      });
    }
    if (url === methodsPath) return apiWireResponse({ methods: [] });
    throw new Error("Unexpected payment request");
  });
  const sdk: EcpaySdkGlobal = {
    initialize: vi.fn<EcpaySdkGlobal["initialize"]>(
      (_server, _loading, ready) => ready(),
    ),
    addBindingCard: (_token, _language, ready) => ready(),
    getBindCardPayToken: (ready) =>
      ready({ BindCardPayToken: "stage_only_opaque_token" }),
  };
  window.ECPay = sdk;
  render(<StageReviewPaymentMethods trial={trial} />);
  expect(screen.getByText(/綠界公開測試卡/)).toBeTruthy();
  expect(screen.queryByLabelText("模擬 PSP 結果")).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "新增信用卡" }));
  const bind = (await screen.findByRole("button", {
    name: "綁定卡片",
  })) as HTMLButtonElement;
  return { bind, sdk, posts };
}

afterEach(() => {
  cleanup();
  delete window.ECPay;
  vi.unstubAllGlobals();
});

it.each(["trial", "success", "retry_once"])(
  "uses Stage hosted fields and preserves the opaque bind command for %s",
  async (scenario) => {
    const { bind, sdk, posts } = await mount(scenario === "trial");
    if (scenario === "trial")
      expect(screen.queryByLabelText("綠界測試情境")).toBeNull();
    else
      fireEvent.change(screen.getByLabelText("綠界測試情境"), {
        target: { value: scenario },
      });
    await waitFor(() => expect(bind.disabled).toBe(false));
    expect(sdk.initialize).toHaveBeenCalledWith(
      "Stage",
      1,
      expect.any(Function),
    );
    fireEvent.click(bind);
    const link = await screen.findByRole("link", {
      name: "前往付款商安全驗證",
    });
    expect(link.getAttribute("href")).toBe(
      "https://cc-stage.ecpay.com.tw/ThreeD/Verify",
    );
    expect(posts).toEqual([
      {
        url:
          methodsPath +
          (scenario === "retry_once" ? "?review_capture=retry_once" : ""),
        body: { providerToken: "stage_only_opaque_token" },
      },
    ]);
  },
);

it.each([
  { ...stage, sandbox: false },
  { ...stage, serverType: "Prod" },
  { ...stage, sdkScriptUrl: "https://ecpg.ecpay.com.tw/Scripts/sdk-1.0.0.js" },
  { ...stage, approvedActionOrigins: ["https://payment.ecpay.com.tw"] },
])(
  "refuses a mismatched session before SDK initialization",
  async (session) => {
    const { bind, sdk, posts } = await mount(false, session);
    await screen.findByText(/無法載入綠界/);
    expect(sdk.initialize).not.toHaveBeenCalled();
    expect(bind.disabled).toBe(true);
    expect(posts).toEqual([]);
  },
);

it("rejects a live 3DS destination even after a Stage session", async () => {
  const { bind } = await mount(false, stage, "https://payment.ecpay.com.tw");
  await waitFor(() => expect(bind.disabled).toBe(false));
  fireEvent.click(bind);
  await screen.findByText("此卡片需要付款商的安全驗證，尚未完成綁定。");
  expect(screen.queryByRole("link", { name: "前往付款商安全驗證" })).toBeNull();
});
