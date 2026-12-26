/** @vitest-environment jsdom */
import React, { useState } from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PassengerLocaleProvider, usePassengerLocale } from "../lib/i18n";
import { PASSENGER_LOCALE_COOKIE } from "../lib/locale-config";
import { PassengerLanguageSwitch } from "../components/passenger-language-switch";
import { AuthAlert } from "../components/auth/ui";
import {
  EcpayHostedFields,
  type EcpaySdkGlobal,
} from "../components/payment/ecpay-hosted-fields";
import {
  passengerCardLabel,
  PassengerPaymentStatus,
} from "../components/payment/payment-summary";
import { PaymentMethodsScreen } from "../components/payment/payment-methods-screen";
import { PlanScreen } from "../components/booking/plan-screen";
import type { PassengerPaymentMethod } from "@drts/contracts";
import type {
  PassengerClient,
  PassengerPaymentClient,
} from "@drts/passenger-client";
const server = vi.hoisted(() => ({ locale: "en", headers: new Headers() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: server.locale }) }),
  headers: async () => server.headers,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
import RootLayout, { generateMetadata } from "../app/layout";
import AccountDeletionPage from "../app/account-deletion/page";

beforeEach(() => {
  localStorage.clear();
  document.documentElement.lang = "zh-TW";
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
function Switch() {
  const { locale, setLocale } = usePassengerLocale();
  return React.createElement(
    "button",
    { onClick: () => setLocale(locale === "en-US" ? "zh-TW" : "en-US") },
    "toggle-locale",
  );
}
it("uses the same per-request locale for SSR html, metadata and provider with no global cross-request state", async () => {
  server.locale = "en";
  const en = renderToString(
    await RootLayout({
      children: React.createElement(PassengerLanguageSwitch),
    }),
  );
  expect(en).toContain('lang="en-US"');
  expect(en).toContain("Switch to Traditional Chinese");
  expect((await generateMetadata()).title).not.toMatch(/\p{Script=Han}/u);
  server.locale = "zh";
  const zh = renderToString(
    await RootLayout({
      children: React.createElement(PassengerLanguageSwitch),
    }),
  );
  expect(zh).toContain('lang="zh-TW"');
  expect(zh).toContain("切換為英文");
});
it("switches known already-stored error text in place while preserving unknown user content", () => {
  function Error() {
    const [error] = useState("驗證碼錯誤");
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(Switch),
      React.createElement(AuthAlert, null, error),
      React.createElement("input", { defaultValue: "王小明" }),
    );
  }
  render(
    React.createElement(PassengerLocaleProvider, {
      initialLocale: "zh-TW",
      children: React.createElement(Error),
    }),
  );
  const field = screen.getByRole("textbox");
  fireEvent.click(screen.getByText("toggle-locale"));
  expect(screen.getByRole("alert").textContent).not.toMatch(/\p{Script=Han}/u);
  expect(screen.getByRole("textbox")).toBe(field);
  expect(field.getAttribute("value")).toBe("王小明");
  expect(document.documentElement.lang).toBe("en-US");
  expect(document.title).not.toMatch(/\p{Script=Han}/u);
  expect(document.cookie).toContain(`${PASSENGER_LOCALE_COOKIE}=en`);
});
it("changes app-owned PSP status while preserving the initialized English provider fields", async () => {
  const initialize = vi.fn<EcpaySdkGlobal["initialize"]>(
    (_server, _loading, callback) => callback(),
  );
  const addBindingCard = vi.fn<EcpaySdkGlobal["addBindingCard"]>(
    (_token, _language, callback) => callback(),
  );
  const sdk: EcpaySdkGlobal = {
    initialize,
    addBindingCard,
    getBindCardPayToken: vi.fn(),
    Language: { zhTW: "provider-zh", enUS: "provider-en" },
  };
  render(
    React.createElement(PassengerLocaleProvider, {
      initialLocale: "en-US",
      children: React.createElement(
        React.Fragment,
        null,
        React.createElement(Switch),
        React.createElement(EcpayHostedFields, {
          merchantToken: "test-owned-token",
          sdk,
        }),
      ),
    }),
  );
  await screen.findByText(
    "ECPay onsite payment 2.0 secure card component is ready",
  );
  expect(addBindingCard).toHaveBeenCalledWith(
    "test-owned-token",
    "provider-en",
    expect.any(Function),
  );
  const fields = screen.getByTestId("ecpay-hosted-fields-container");
  await act(async () => fireEvent.click(screen.getByText("toggle-locale")));
  expect(
    screen.getByText("綠界 ECPay 站內付 2.0 安全刷卡元件已就緒"),
  ).toBeTruthy();
  expect(screen.getByTestId("ecpay-hosted-fields-container")).toBe(fields);
  expect(initialize).toHaveBeenCalledTimes(1);
  expect(addBindingCard).toHaveBeenCalledTimes(1);
});
it("offers the language switch on the plan screens, whose own footer replaces the shared one", () => {
  render(
    React.createElement(PassengerLocaleProvider, {
      initialLocale: "zh-TW",
      children: React.createElement(PlanScreen, {
        title: "test-title",
        children: React.createElement("input", { defaultValue: "draft" }),
      }),
    }),
  );
  const field = screen.getByRole("textbox");
  const footer = document.querySelector("[data-pax-footer]")!;
  expect(footer.textContent).toBe(
    "客服 02-2944-0985 · 主管機關申訴 1999本服務僅提供預約叫車",
  );
  fireEvent.click(screen.getByRole("button", { name: "切換為英文" }));
  expect(
    screen.getByRole("button", { name: "Switch to Traditional Chinese" }),
  ).toBeTruthy();
  expect(footer.textContent).not.toMatch(/\p{Script=Han}/u);
  expect(document.documentElement.lang).toBe("en-US");
  expect(screen.getByRole("textbox")).toBe(field);
});
it("renders the public account deletion page in the chosen language", () => {
  render(
    React.createElement(PassengerLocaleProvider, {
      initialLocale: "en-US",
      children: React.createElement(AccountDeletionPage),
    }),
  );
  const main = screen.getByRole("main");
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
    "How to delete your account",
  );
  expect(main.textContent!.replace("繁體中文", "")).not.toMatch(
    /\p{Script=Han}/u,
  );
  fireEvent.click(screen.getByRole("button", { name: /Chinese/ }));
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
    "刪除帳號說明與申請入口",
  );
});
it("names the demo card in the chosen language and leaves real card brands as issued", async () => {
  const card = (cardType: string, last4: string): PassengerPaymentMethod => ({
    paymentMethodId: `card-${last4}`,
    cardType,
    last4,
    expiryMonth: "12",
    expiryYear: "2099",
    isDefault: false,
  });
  const methods = [card("示意卡", "0000"), card("VISA", "4242")];
  expect(methods.map((method) => passengerCardLabel(method, "en-US"))).toEqual([
    "Demo card •••• 0000",
    "VISA •••• 4242",
  ]);
  expect(passengerCardLabel(methods[0]!, "zh-TW")).toBe("示意卡 •••• 0000");
  const client = {
    getMethods: vi.fn(async () => ({ methods })),
  };
  const accountClient = {
    getAccount: vi.fn(async () => ({
      status: "active",
      drtsPassengerId: "passenger-test",
    })),
  };
  render(
    React.createElement(PassengerLocaleProvider, {
      initialLocale: "en-US",
      children: React.createElement(
        React.Fragment,
        null,
        React.createElement(Switch),
        React.createElement(PaymentMethodsScreen, {
          client: client as unknown as PassengerPaymentClient,
          accountClient: accountClient as unknown as PassengerClient,
        }),
      ),
    }),
  );
  await screen.findByText("Demo card •••• 0000");
  expect(screen.getByText("VISA •••• 4242")).toBeTruthy();
  fireEvent.click(screen.getByText("toggle-locale"));
  expect(screen.getByText("示意卡 •••• 0000")).toBeTruthy();
  expect(screen.getByText("VISA •••• 4242")).toBeTruthy();
});
it("keeps canonical payment status while rendering its English meaning", () => {
  render(
    React.createElement(PassengerLocaleProvider, {
      initialLocale: "en-US",
      children: React.createElement(PassengerPaymentStatus, {
        status: "authorized",
      }),
    }),
  );
  expect(screen.getByRole("status").textContent).toBe(
    "Payment authorized, not charged",
  );
});

it("hydrates the requested English locale without a stored Chinese preference replacing the server markup", async () => {
  localStorage.setItem(PASSENGER_LOCALE_COOKIE, "zh");
  const tree = React.createElement(PassengerLocaleProvider, {
    initialLocale: "en-US",
    children: React.createElement(PassengerLanguageSwitch),
  });
  const element = document.createElement("div");
  element.innerHTML = renderToString(tree);
  document.body.appendChild(element);
  const failures: unknown[] = [];
  const error = vi
    .spyOn(console, "error")
    .mockImplementation((...args: unknown[]) => {
      failures.push(args);
    });
  const root = hydrateRoot(element, tree);
  try {
    await act(async () => {
      await Promise.resolve();
    });
    expect(element.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Switch to Traditional Chinese",
    );
    expect(document.documentElement.lang).toBe("en-US");
    expect(failures).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    error.mockRestore();
  }
});
