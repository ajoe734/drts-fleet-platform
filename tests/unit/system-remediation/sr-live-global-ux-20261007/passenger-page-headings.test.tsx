// @vitest-environment jsdom
import {
  render as renderComponent,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { ReactElement } from "react";
import LoginPage from "../../../../apps/passenger-app-web/app/login/page";
import RidesPage from "../../../../apps/passenger-app-web/app/rides/page";
import Home from "../../../../apps/passenger-app-web/app/page";
import FaresPage from "../../../../apps/passenger-app-web/app/fares/page";
import FeesPage from "../../../../apps/passenger-app-web/app/fees/page";
import PaymentMethodsPage from "../../../../apps/passenger-app-web/app/account/payment-methods/page";
import AccountDeletionPage from "../../../../apps/passenger-app-web/app/account-deletion/page";
import { createFixture } from "../../pax-web-auth-ui-20261009/fixture";
import { bookingFixture } from "../../pax-web-booking-ui-20261009/fixture";
import { passengerClient } from "../../../../apps/passenger-app-web/lib/client";

const requestHeaders = vi.hoisted(() => () => ({
  cookies: async () =>
    new Map([["pax_session", { value: "synthetic-passenger-session" }]]),
}));
vi.mock(
  "../../../../apps/passenger-app-web/node_modules/next/headers",
  requestHeaders,
);
vi.mock("next/headers", requestHeaders);
vi.mock(
  "@drts/passenger-client",
  async () => import("../../../../packages/passenger-client/src/index"),
);
vi.mock(
  "@drts/ui-web",
  async () => import("../../../../packages/ui-web/src/index"),
);
const navigation = vi.hoisted(() => ({ external: vi.fn() }));
vi.mock("../../../../apps/passenger-app-web/lib/auth/navigation", () => ({
  redirectToProvider: navigation.external,
}));

const appRequire = createRequire(
  resolve("apps/passenger-app-web/package.json"),
);
const { AppRouterContext } = appRequire(
  "next/dist/shared/lib/app-router-context.shared-runtime",
) as typeof import("next/dist/shared/lib/app-router-context.shared-runtime");
const { SearchParamsContext } = appRequire(
  "next/dist/shared/lib/hooks-client-context.shared-runtime",
) as typeof import("next/dist/shared/lib/hooks-client-context.shared-runtime");
const router = {
  bfcacheId: "sr-live-global-ux-headings",
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
};
const render = (element: ReactElement) =>
  renderComponent(
    <AppRouterContext.Provider value={router}>
      <SearchParamsContext.Provider value={new URLSearchParams()}>
        {element}
      </SearchParamsContext.Provider>
    </AppRouterContext.Provider>,
  );
const h1 = () => screen.getAllByRole("heading", { level: 1 });
function expectOnly(text: string) {
  const found = h1();
  expect(found.map((node) => node.textContent)).toEqual([text]);
}
const never = () => new Promise<Response>(() => {});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  sessionStorage.clear();
  localStorage.clear();
});

describe("passenger public and auth pages expose exactly one h1", () => {
  describe("login", () => {
    let f: ReturnType<typeof createFixture>;
    beforeEach(() => {
      f = createFixture();
    });
    it("loading then method list", async () => {
      render(<LoginPage />);
      expectOnly("登入智行叫車");
      await screen.findByText("歡迎使用智行叫車");
      expectOnly("登入智行叫車");
    });
    it("provider load failure", async () => {
      vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
      render(<LoginPage />);
      expectOnly("登入智行叫車");
      await screen.findByRole("button", { name: /重試|再試/ });
      expectOnly("登入智行叫車");
    });
    it("OTP entry and code steps", async () => {
      render(<LoginPage />);
      fireEvent.click(
        await screen.findByRole("button", { name: "手機號碼登入" }),
      );
      expectOnly("手機號碼登入");
      fireEvent.change(screen.getByLabelText("請輸入您的手機號碼"), {
        target: { value: "0912345678" },
      });
      fireEvent.click(screen.getByRole("button", { name: "取得驗證碼" }));
      await screen.findByRole("group", { name: "6 位數驗證碼" });
      expectOnly("輸入驗證碼");
      const code = f.codes.at(-1)!;
      fireEvent.change(
        screen.getByRole("textbox", { name: "6 位數驗證碼 1" }),
        { target: { value: code } },
      );
      fireEvent.click(screen.getByRole("button", { name: "驗證" }));
      await screen.findByText("歡迎加入，請同意服務條款");
      expectOnly("首次登入");
    });
    it("third-party redirect screen", async () => {
      render(<LoginPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Google" }));
      await waitFor(() => expect(navigation.external).toHaveBeenCalled());
      expectOnly("授權登入");
    });
  });

  describe("booking home and public fare pages", () => {
    let f: ReturnType<typeof bookingFixture>;
    beforeEach(() => {
      f = bookingFixture();
    });
    it("home: loading, failure and ready", async () => {
      const original = globalThis.fetch;
      let hold = true;
      vi.stubGlobal(
        "fetch",
        (url: string | URL | Request, init?: RequestInit) =>
          hold && String(url).endsWith("/me") ? never() : original(url, init),
      );
      const view = render(await Home());
      expectOnly("建立乘車需求");
      view.unmount();
      hold = false;
      f.errors.set("GET /api/passenger-app/settings", {
        status: 503,
        code: "unavailable",
      });
      const failed = render(await Home());
      await screen.findByText("叫車設定尚未就緒");
      expectOnly("建立乘車需求");
      failed.unmount();
      f.errors.clear();
      render(await Home());
      await screen.findByLabelText("預約時間");
      expectOnly("建立乘車需求");
    });
    it.each([
      ["fares", FaresPage, "計費說明", "起程運價（1.25 公里）"],
      ["fees", FeesPage, "費用與優惠說明", "synthetic-fare-v1"],
    ] as const)(
      "%s: loading, failure, ready",
      async (_name, Page, title, ready) => {
        f.errors.set("GET /api/passenger-app/fares", {
          status: 503,
          code: "unavailable",
        });
        const failed = render(<Page />);
        expectOnly(title);
        await screen.findByText("目前無法取得公開費率，請稍後重試。");
        expectOnly(title);
        failed.unmount();
        f.errors.clear();
        render(<Page />);
        await screen.findByText(new RegExp(ready));
        expectOnly(title);
      },
    );
  });

  describe("rides", () => {
    const ride = (orderId: string, status: string) =>
      ({
        order: {
          orderId,
          orderNo: `NO-${orderId}`,
          status,
          requestedPickupAt: "2026-12-24T04:00:00.000Z",
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
        },
      }) as never;
    it("loading, failure and ready each have one h1", async () => {
      let resolveActive: (v: never) => void = () => {};
      vi.spyOn(passengerClient, "getActiveRides").mockImplementation(
        () => new Promise((r) => (resolveActive = r as never)),
      );
      vi.spyOn(passengerClient, "getRides").mockRejectedValue(new Error("x"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      render(<RidesPage />);
      expectOnly("行程紀錄");
      resolveActive({ rides: [] } as never);
      await screen.findByText("無法載入行程紀錄，請稍後再試。");
      expectOnly("行程紀錄");
      cleanup();
      vi.mocked(passengerClient.getActiveRides).mockResolvedValue({
        rides: [],
      } as never);
      vi.mocked(passengerClient.getRides).mockResolvedValue({
        rides: [],
      } as never);
      render(<RidesPage />);
      await screen.findByText("目前沒有行程紀錄");
      expectOnly("行程紀錄");
    });
    it("ride list state has one h1", async () => {
      vi.spyOn(passengerClient, "getActiveRides").mockResolvedValue({
        rides: [ride("a1", "in_progress")],
      } as never);
      vi.spyOn(passengerClient, "getRides").mockResolvedValue({
        rides: [ride("h1", "completed"), ride("h2", "cancelled")],
      } as never);
      render(<RidesPage />);
      await screen.findByText("NO-h1");
      expectOnly("行程紀錄");
    });
  });

  it("payment methods keeps its single h1", async () => {
    bookingFixture();
    render(<PaymentMethodsPage />);
    await waitFor(() => expectOnly("付款方式"));
  });

  it("account deletion keeps its single h1", () => {
    render(<AccountDeletionPage />);
    expect(h1()).toHaveLength(1);
  });
});
