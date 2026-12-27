import { PassengerPushDevicesService } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.service";
// @vitest-environment jsdom
import {
  render as renderComponent,
  screen,
  within,
  fireEvent,
  waitFor,
  cleanup,
  act,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { ReactElement } from "react";
import type { CreatePassengerRideCommand } from "../../../packages/contracts/src/passenger-app";
import { PassengerBookingService } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.service";
import type { PassengerBookingRepository } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.repository";
import type { PassengerAccountRepository } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.repository";
import type { PassengerFareRepository } from "../../../apps/api/src/modules/passenger-app/fare/passenger-fare.repository";
import type { MultiTaxiService } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.service";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { BookingScreen } from "../../../apps/passenger-app-web/components/booking/booking-screen";
import { BOOKING_RECOVERY_KEY } from "../../../apps/passenger-app-web/components/booking/booking-draft-recovery";
import Home from "../../../apps/passenger-app-web/app/page";
import FaresPage from "../../../apps/passenger-app-web/app/fares/page";
import FeesPage from "../../../apps/passenger-app-web/app/fees/page";
import { bookingFixture, selection } from "./fixture";
import { apiWireResponse } from "../pax-web-shell-20261009/api-wire-fixtures";

// Next may resolve from the app or the workspace in CI.
const pageCookies = vi.hoisted(() => new Map<string, { value: string }>());
const requestHeaders = vi.hoisted(() => () => ({
  cookies: async () => pageCookies,
}));
vi.mock(
  "../../../apps/passenger-app-web/node_modules/next/headers",
  requestHeaders,
);
vi.mock("next/headers", requestHeaders);

// Actual public source entries, not mocked implementations or a global alias.
// Root has no passenger-client dependency; production resolves the declared app dependency.
vi.mock(
  "@drts/passenger-client",
  async () => import("../../../packages/passenger-client/src/index"),
);
vi.mock(
  "@drts/ui-web",
  async () => import("../../../packages/ui-web/src/index"),
);
const appRequire = createRequire(
  resolve("apps/passenger-app-web/package.json"),
);
const { AppRouterContext } = appRequire(
  "next/dist/shared/lib/app-router-context.shared-runtime",
) as typeof import("next/dist/shared/lib/app-router-context.shared-runtime");
const push = vi.fn();
const router = {
  bfcacheId: "synthetic-booking-test-route",
  push,
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
};
const render = (element: ReactElement) =>
  renderComponent(
    <AppRouterContext.Provider value={router}>
      {element}
    </AppRouterContext.Provider>,
  );
let f: ReturnType<typeof bookingFixture>;
beforeEach(() => {
  push.mockClear();
  router.replace.mockClear();
  pageCookies.clear();
  pageCookies.set("pax_session", { value: "synthetic-passenger-session" });
  f = bookingFixture();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const click = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));
const calls = (suffix: string) =>
  f.calls.filter((call) => call.path.endsWith(suffix));
async function form() {
  await screen.findByLabelText("預約時間");
}
async function selectAddress(index: number, name: string) {
  const input =
    screen.getAllByPlaceholderText("請輸入街道、地點或地標")[index]!;
  const picker = input.closest("[data-address-map-picker]") as HTMLElement;
  fireEvent.change(input, { target: { value: name } });
  fireEvent.click(within(picker).getByRole("button", { name: "搜尋" }));
  fireEvent.click(
    await within(picker).findByRole("button", { name: new RegExp(name) }),
  );
  await waitFor(() =>
    expect(
      within(picker).queryByRole("button", { name: "清除選點" }),
    ).not.toBeNull(),
  );
}
async function quote() {
  await form();
  await selectAddress(0, "上車");
  await selectAddress(1, "下車");
  fireEvent.change(screen.getByLabelText("預約時間"), {
    target: { value: "2099-10-11T12:00" },
  });
  click("試算車資");
  await screen.findByLabelText("我已確認費用與優惠說明");
}
const confirmed = () =>
  fireEvent.click(screen.getByLabelText("我已確認費用與優惠說明"));

describe("real passenger B01-B09/E19 page → portable client → actual BFF (HTTP only stubbed)", () => {
  it.each(["missing", "empty"])(
    "redirects visitors with %s cookies before starting booking requests",
    async (state) => {
      pageCookies.clear();
      if (state === "empty") {
        pageCookies.set("pax_session", { value: "" });
        pageCookies.set("pax_refresh", { value: "" });
      }
      const request = vi.fn(() => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", request);
      render(await Home());
      expect(request).not.toHaveBeenCalled();
      expect(router.replace).toHaveBeenCalledWith("/login");
    },
  );
  it("still starts the account check with only a refresh cookie", async () => {
    pageCookies.clear();
    pageCookies.set("pax_refresh", { value: "synthetic-refresh" });
    const request = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", request);
    render(await Home());
    expect(request).toHaveBeenCalledWith(
      "/api/passenger-app/me",
      expect.objectContaining({ method: "GET" }),
    );
    expect(router.replace).not.toHaveBeenCalled();
  });
  it("still reacts to an expired server session", async () => {
    f.errors.set("GET /api/passenger-app/me", {
      status: 401,
      code: "unauthorized",
    });
    render(await Home());
    await waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
    expect(calls("/me")).toHaveLength(1);
  });
  it("root page really exposes the reservation flow, not a placeholder", async () => {
    render(await Home());
    await form();
    expect(screen.getByText(/本服務僅提供預約叫車/)).toBeTruthy();
    // 附錄 E in-app footer: the only support contact on the booking screen.
    const footers = document.querySelectorAll("[data-pax-footer]");
    expect(footers).toHaveLength(1);
    expect(footers[0]!.textContent).toBe(
      "客服 02-2944-0985 · 主管機關申訴 1999本服務僅提供預約叫車",
    );
    expect(
      screen
        .getAllByRole("link")
        .filter((link) => link.getAttribute("href")?.startsWith("tel:"))
        .map((link) => link.textContent),
    ).toEqual(["客服 02-2944-0985", "主管機關申訴 1999"]);
  });
  it("persists mandatory first-use acknowledgement, reuses it on reload", async () => {
    delete f.account.feeAcknowledgementVersion;
    const first = render(<BookingScreen />);
    await screen.findByRole("button", { name: "我已閱讀並同意" });
    expect(screen.queryByLabelText("預約時間")).toBeNull();
    click("我已閱讀並同意");
    await form();
    expect(calls("/me").find((call) => call.method === "PATCH")?.body).toEqual({
      feeAcknowledgementVersion: f.fare.version,
    });
    first.unmount();
    render(<BookingScreen />);
    await form();
    expect(screen.queryByRole("button", { name: "我已閱讀並同意" })).toBeNull();
  });
  it.each([404, 500])(
    "acknowledgement HTTP %s remains visible and retryable, never bypassed",
    async (status) => {
      delete f.account.feeAcknowledgementVersion;
      f.errors.set("PATCH /api/passenger-app/me", {
        status,
        code: "unavailable",
      });
      render(<BookingScreen />);
      await screen.findByRole("button", { name: "我已閱讀並同意" });
      click("我已閱讀並同意");
      await screen.findByText("無法更新費用確認紀錄，請重試。");
      expect(screen.queryByLabelText("預約時間")).toBeNull();
      f.errors.clear();
      click("我已閱讀並同意");
      await form();
    },
  );
  it("a new fare version requires acknowledgement again", async () => {
    f.fare.version = "synthetic-fare-v2";
    render(<BookingScreen />);
    await screen.findByRole("button", { name: "我已閱讀並同意" });
    expect(screen.queryByLabelText("預約時間")).toBeNull();
  });
  it.each([{}, { minLeadTimeMinutes: -1, requireSmsVerification: false }])(
    "missing/invalid settings block instead of assuming fifteen",
    async (value) => {
      f.settings = value;
      render(<BookingScreen />);
      await screen.findByText("無法取得叫車設定，請重試。");
      expect(screen.queryByLabelText("預約時間")).toBeNull();
      expect(calls("/quotes")).toHaveLength(0);
    },
  );
  it("settings outage exposes an actionable retry", async () => {
    f.errors.set("GET /api/passenger-app/settings", {
      status: 404,
      code: "unavailable",
    });
    render(<BookingScreen />);
    await screen.findByText("無法取得叫車設定，請重試。");
    f.errors.clear();
    click("重試取得設定");
    await form();
  });
  it("E19b opens the canonical bottom sheet with actual five-field summary, focus and full draft return", async () => {
    render(<BookingScreen paymentSelection={selection} />);
    await quote();
    const dialog = screen.getByRole("dialog", { name: "確認叫車" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    expect(dialog.style.borderRadius).toBe("20px 20px 0 0");
    expect(document.querySelector("[data-booking-backdrop]")).not.toBeNull();
    // 附錄 E-19b row labels; the quote expiry is a local clock, not ISO.
    for (const label of ["上車", "下車", "預約時間", "預估車資", "支付方式"])
      expect(within(dialog.querySelector("dl")!).getByText(label)).toBeTruthy();
    expect(within(dialog).getByText("NT$ 320–380")).toBeTruthy();
    expect(within(dialog).getByText("2099/10/11 12:00")).toBeTruthy();
    expect(
      within(dialog).getByText(/^試算有效至 \d+\/\d+ \d{2}:\d{2}$/),
    ).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/T\d{2}:\d{2}|Z\b|synthetic-fare/);
    expect(
      within(dialog)
        .getByRole("button", { name: "確認叫車" })
        .hasAttribute("disabled"),
    ).toBe(true);
    const first = within(dialog).getByRole("link", {
      name: "查看完整費用與優惠說明",
    });
    const last = within(dialog).getByRole("button", { name: "返回修改" });
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    first.focus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(dialog, { key: "Escape" });
    await form();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByLabelText("預約時間") as HTMLInputElement).value).toBe(
      "2099-10-11T12:00",
    );
  });
  it("native checkbox disables the real request; selected opaque method sends formal body", async () => {
    render(<BookingScreen paymentSelection={selection} />);
    await quote();
    expect(
      (screen.getByRole("button", { name: "確認叫車" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    click("確認叫車");
    expect(calls("/rides")).toHaveLength(0);
    confirmed();
    click("確認叫車");
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/ride?rideId=synthetic-owned-order"),
    );
    const request = calls("/rides")[0]!;
    expect(request.body).toMatchObject({
      fareSnapshotId: "synthetic-owned-quote",
      paymentMethodId: selection.paymentMethodId,
      scheduledAt: new Date("2099-10-11T12:00").toISOString(),
    });
    expect(request.body.passengerConfirmedAt).toEqual(expect.any(String));
    expect(request.headers.get("x-request-id")).toBeTruthy();
    expect(request.body).not.toHaveProperty("passengerId");
    expect(request.body).not.toHaveProperty("phone");
  });
  it("does not invent a default payment method or send empty/fake owned credentials", async () => {
    render(<BookingScreen />);
    await quote();
    confirmed();
    expect(
      (screen.getByRole("button", { name: "確認叫車" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(calls("/rides")).toHaveLength(0);
  });
  it("return to modify retains BOTH addresses and datetime-local time", async () => {
    render(<BookingScreen />);
    await quote();
    click("返回修改");
    await form();
    expect((screen.getByLabelText("預約時間") as HTMLInputElement).value).toBe(
      "2099-10-11T12:00",
    );
    expect(screen.getAllByRole("button", { name: "清除選點" })).toHaveLength(2);
  });
  it.each(["quote_expired", "FARE_QUOTE_EXPIRED"])(
    "real server %s retains full draft for requote",
    async (code) => {
      f.errors.set("POST /api/passenger-app/rides", { status: 409, code });
      render(<BookingScreen paymentSelection={selection} />);
      await quote();
      confirmed();
      click("確認叫車");
      await screen.findByText("費率試算已過期，請重新試算。");
      await form();
      expect(
        (screen.getByLabelText("預約時間") as HTMLInputElement).value,
      ).toBe("2099-10-11T12:00");
      expect(screen.getAllByRole("button", { name: "清除選點" })).toHaveLength(
        2,
      );
    },
  );
  it("past/short lead is rejected by real form/portable policy before quote HTTP", async () => {
    render(<BookingScreen />);
    await form();
    await selectAddress(0, "上車");
    await selectAddress(1, "下車");
    fireEvent.change(screen.getByLabelText("預約時間"), {
      target: { value: "2000-01-01T00:00" },
    });
    click("試算車資");
    await screen.findByText("預約時間不符合最短前置時間規定");
    expect(calls("/quotes")).toHaveLength(0);
    expect(calls("/rides")).toHaveLength(0);

    // Clear the old refusal through the real refresh control. The next error
    // must belong to a future draft, rather than reuse the past-time message.
    click("重新載入費用與設定");
    await form();
    await waitFor(() =>
      expect(screen.queryByText("預約時間不符合最短前置時間規定")).toBeNull(),
    );
    const minimum = (f.settings as { minLeadTimeMinutes: number })
      .minLeadTimeMinutes;
    const now = Date.now();
    const future = new Date(now + (minimum * 60_000) / 2);
    future.setSeconds(0, 0);
    expect(future.getTime()).toBeGreaterThan(now);
    expect(future.getTime() - now).toBeLessThan(minimum * 60_000);
    const pad = (value: number) => String(value).padStart(2, "0");
    const local = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T${pad(future.getHours())}:${pad(future.getMinutes())}`;
    fireEvent.change(screen.getByLabelText("預約時間"), {
      target: { value: local },
    });
    click("試算車資");
    await screen.findByText("預約時間不符合最短前置時間規定");
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "試算車資" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(future.getTime()).toBeGreaterThan(Date.now());
    expect(calls("/quotes")).toHaveLength(0);
    expect(calls("/rides")).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("預約時間"), {
      target: { value: "2099-10-11T12:00" },
    });
    click("試算車資");
    await screen.findByLabelText("我已確認費用與優惠說明");
    expect(calls("/quotes")).toHaveLength(1);
    expect(calls("/rides")).toHaveLength(0);
  });
  it("not-serviceable is a refusal, never an E19b successful quote", async () => {
    f.serviceable = false;
    render(<BookingScreen />);
    await form();
    await selectAddress(0, "上車");
    await selectAddress(1, "下車");
    fireEvent.change(screen.getByLabelText("預約時間"), {
      target: { value: "2099-10-11T12:00" },
    });
    click("試算車資");
    await screen.findByText("您選擇的地點超出目前服務範圍");
    expect(calls("/quotes")).toHaveLength(1);
    expect(screen.queryByLabelText("我已確認費用與優惠說明")).toBeNull();
    expect(calls("/rides")).toHaveLength(0);
  });
  it("real search no-match is visible without a mock geo provider", async () => {
    f.emptyCandidates = true;
    render(<BookingScreen />);
    await form();
    fireEvent.change(
      screen.getAllByPlaceholderText("請輸入街道、地點或地標")[0]!,
      { target: { value: "未知地址" } },
    );
    fireEvent.click(screen.getAllByRole("button", { name: "搜尋" })[0]!);
    await screen.findAllByText("找不到相符的地址");
    expect(calls("/geo/health")).toHaveLength(0);
    expect(calls("/geo/evaluate")).toHaveLength(0);
  });
  it("actual map click executes portable reverse/BFF and retains the selected point", async () => {
    render(<BookingScreen />);
    await form();
    await selectAddress(0, "上車");
    const svg = screen.getAllByRole("img", {
      name: "Location preview map",
    })[0]!;
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent(
      svg,
      new MouseEvent("pointerup", { bubbles: true, clientX: 50, clientY: 50 }),
    );
    await waitFor(() => expect(calls("/geo/reverse")).toHaveLength(1));
    await screen.findByText("台北市圖釘測試位置");
    expect(calls("/geo/reverse")[0]!.body).toMatchObject({
      surface: "passenger_entry",
      location: { lat: expect.any(Number), lng: expect.any(Number) },
    });
    vi.restoreAllMocks();
  });
  it("actual picker address401 redirects to login", async () => {
    f.errors.set("GET /api/geo/search", { status: 401, code: "unauthorized" });
    render(<BookingScreen />);
    await form();
    fireEvent.change(
      screen.getAllByPlaceholderText("請輸入街道、地點或地標")[0]!,
      { target: { value: "地址" } },
    );
    fireEvent.click(screen.getAllByRole("button", { name: "搜尋" })[0]!);
    await waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
    expect(calls("/quotes")).toHaveLength(0);
  });
  it("the formal SMS flag blocks unverified contact instead of inventing verification", async () => {
    f.settings = { minLeadTimeMinutes: 30, requireSmsVerification: true };
    render(<BookingScreen />);
    await screen.findByText("請先在帳號管理填寫已驗證手機號碼。");
    expect(screen.queryByLabelText("預約時間")).toBeNull();
  });
  it("permitted unverified contact is explicitly labelled unverified", async () => {
    render(<BookingScreen />);
    await form();
    await screen.findByText(/聯絡手機尚未驗證/);
  });
  it("actual picker surfaces address-service outage", async () => {
    f.errors.set("GET /api/geo/search", { status: 503, code: "unavailable" });
    render(<BookingScreen />);
    await form();
    fireEvent.change(
      screen.getAllByPlaceholderText("請輸入街道、地點或地標")[0]!,
      { target: { value: "地址" } },
    );
    fireEvent.click(screen.getAllByRole("button", { name: "搜尋" })[0]!);
    await screen.findByText("目前無法搜尋地址，請稍後重試。");
    expect(calls("/quotes")).toHaveLength(0);
  });
  it.each(["quotes", "rides"])(
    "%s 401 goes to login through the real client/BFF",
    async (endpoint) => {
      render(<BookingScreen paymentSelection={selection} />);
      if (endpoint === "rides") {
        await quote();
        f.errors.set("POST /api/passenger-app/rides", {
          status: 401,
          code: "unauthorized",
        });
        confirmed();
        click("確認叫車");
      } else {
        await form();
        await selectAddress(0, "上車");
        await selectAddress(1, "下車");
        fireEvent.change(screen.getByLabelText("預約時間"), {
          target: { value: "2099-10-11T12:00" },
        });
        f.errors.set("POST /api/passenger-app/quotes", {
          status: 401,
          code: "unauthorized",
        });
        click("試算車資");
      }
      await waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
    },
  );
  it("quote503 keeps route context, canonical A04/support and functional requote", async () => {
    f.errors.set("POST /api/passenger-app/quotes", {
      status: 503,
      code: "unavailable",
    });
    render(<BookingScreen />);
    await form();
    await selectAddress(0, "上車");
    await selectAddress(1, "下車");
    fireEvent.change(screen.getByLabelText("預約時間"), {
      target: { value: "2099-10-11T12:00" },
    });
    click("試算車資");
    await screen.findByText("目前無法取得正式報價");
    expect(
      screen.getByRole("link", { name: "聯絡客服" }).getAttribute("href"),
    ).toBe("tel:02-2944-0985");
    expect(screen.getByText("台北市上車測試路1號")).toBeTruthy();
    expect(screen.getByText("台北市下車測試路1號")).toBeTruthy();
    f.errors.clear();
    click("重新取得報價");
    await screen.findByLabelText("我已確認費用與優惠說明");
    expect(calls("/quotes")).toHaveLength(2);
  });
  it("unknown create acknowledgement retries exactly the SAME request key/body", async () => {
    render(<BookingScreen paymentSelection={selection} />);
    await quote();
    f.errors.set("POST /api/passenger-app/rides", {
      status: 503,
      code: "unavailable",
    });
    confirmed();
    click("確認叫車");
    await screen.findByRole("button", { name: "重試同一筆叫車請求" });
    const first = calls("/rides")[0]!;
    f.errors.clear();
    click("重試同一筆叫車請求");
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/ride?rideId=synthetic-owned-order"),
    );
    const second = calls("/rides")[1]!;
    expect(second.body).toEqual(first.body);
    expect(second.headers.get("x-request-id")).toBe(
      first.headers.get("x-request-id"),
    );
    expect(calls("/quotes")).toHaveLength(1);
  });
  it("account switching clears the previous subject draft before any quote", async () => {
    render(<BookingScreen />);
    await form();
    await selectAddress(0, "上車");
    await selectAddress(1, "下車");
    f.account.drtsPassengerId = "synthetic-account-2";
    click("試算車資");
    await screen.findByRole("button", { name: "重試取得設定" });
    expect(calls("/quotes")).toHaveLength(0);
  });
  it("full fee link is genuinely reachable without discarding the parent draft", async () => {
    render(<BookingScreen />);
    await quote();
    const link = screen.getByRole("link", { name: "查看完整費用與優惠說明" });
    expect(link.getAttribute("href")).toBe("/fees");
    expect(link.getAttribute("target")).toBe("_blank");
    click("返回修改");
    await form();
    expect((screen.getByLabelText("預約時間") as HTMLInputElement).value).toBe(
      "2099-10-11T12:00",
    );
  });
  it.each(["503", "network", "invalid_ack"])(
    "pending expiry followed by %s recovers the identical immutable request",
    async (outcome) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      f.quoteExpires = new Date(Date.now() + 60_000).toISOString();
      let release!: (response: Response) => void;
      let fail!: (reason: Error) => void;
      f.createResponder = () =>
        new Promise<Response>((resolve, reject) => {
          release = resolve;
          fail = reject;
        });
      render(<BookingScreen paymentSelection={selection} />);
      await quote();
      confirmed();
      click("確認叫車");
      await waitFor(() => expect(calls("/rides")).toHaveLength(1));
      const first = calls("/rides")[0]!;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_001);
      });
      f.createResponder = undefined;
      await act(async () => {
        if (outcome === "network")
          fail(new Error("synthetic lost acknowledgement"));
        else if (outcome === "invalid_ack")
          release(Response.json({ unexpected: "opaque_invalid_ack" }));
        else
          release(
            Response.json({ error: { code: "unavailable" } }, { status: 503 }),
          );
      });
      await screen.findByRole("button", { name: "重試同一筆叫車請求" });
      click("重試同一筆叫車請求");
      await waitFor(() => expect(calls("/rides")).toHaveLength(2));
      expect(calls("/rides")[1]!.body).toEqual(first.body);
      expect(calls("/rides")[1]!.headers.get("x-request-id")).toBe(
        first.headers.get("x-request-id"),
      );
      expect(push).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["503", "network", "invalid_ack"])(
    "S2b unknown %s then REAL producer expiry retains the original command until authoritative success",
    async (outcome) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.stubEnv("REQUIRE_SMS_VERIFICATION", "false");
      f.quoteExpires = new Date(Date.now() + 60_000).toISOString();
      f.createResponder = async () => {
        if (outcome === "network")
          throw new Error("synthetic lost acknowledgement");
        return outcome === "invalid_ack"
          ? Response.json({ unexpected: "opaque_invalid_ack" })
          : Response.json({ error: { code: "unavailable" } }, { status: 503 });
      };
      render(<BookingScreen paymentSelection={selection} />);
      await quote();
      confirmed();
      click("確認叫車");
      await screen.findByRole("button", { name: "重試同一筆叫車請求" });
      const first = calls("/rides")[0]!;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_001);
      });

      // Invoke the REAL pre-idempotency API producer. Only repositories and
      // the downstream trusted-order boundary are synthetic; expiry is not mocked.
      const trustedCreate = vi.fn();
      const lockAccount = vi.fn().mockResolvedValue(f.account);
      const transaction = vi.fn(
        async (
          work: (tx: { lockAccount: typeof lockAccount }) => Promise<unknown>,
        ) => work({ lockAccount }),
      );
      const findOwnedSnapshot = vi
        .fn()
        .mockResolvedValue({ expiresAt: f.quoteExpires });
      const producer = new PassengerBookingService(
        {
          findCompletedBooking: vi.fn().mockResolvedValue(null),
        } as unknown as PassengerBookingRepository,
        {
          createTrustedPassengerRide: trustedCreate,
        } as unknown as MultiTaxiService,
        { findOwnedSnapshot } as unknown as PassengerFareRepository,
        { transaction } as unknown as PassengerAccountRepository,
        undefined,
        {
          resolveActiveDevices: async () => [],
        } as unknown as PassengerPushDevicesService,
      );
      const producerErrors: { status: number; response: unknown }[] = [];
      f.createResponder = async () => {
        const request = calls("/rides").at(-1)!;
        try {
          await producer.createRide(
            f.account.drtsPassengerId,
            request.body as unknown as CreatePassengerRideCommand,
            request.headers.get("x-request-id")!,
          );
          throw new Error("expected formal expired refusal");
        } catch (error) {
          if (!(error instanceof ApiRequestError)) throw error;
          producerErrors.push({
            status: error.getStatus(),
            response: error.getResponse(),
          });
          return Response.json(error.getResponse(), {
            status: error.getStatus(),
          });
        }
      };
      click("重試同一筆叫車請求");
      await waitFor(() => expect(calls("/rides")).toHaveLength(2));
      await screen.findByText(
        "尚未確認叫車結果；重試會使用同一筆請求，請勿另建行程。",
      );
      expect(producerErrors).toEqual([
        {
          status: 400,
          response: expect.objectContaining({
            error: expect.objectContaining({ code: "FARE_QUOTE_EXPIRED" }),
          }),
        },
      ]);
      expect(trustedCreate).not.toHaveBeenCalled();
      expect(lockAccount).toHaveBeenCalledWith(f.account.drtsPassengerId);
      expect(findOwnedSnapshot).toHaveBeenCalledWith(
        first.body.fareSnapshotId,
        f.account.drtsPassengerId,
      );
      expect(screen.queryByLabelText("預約時間")).toBeNull();
      expect(screen.queryByRole("button", { name: "重新取得報價" })).toBeNull();
      expect(
        screen
          .getByRole("button", { name: "返回修改" })
          .hasAttribute("disabled"),
      ).toBe(true);
      expect(calls("/quotes")).toHaveLength(1);
      expect(calls("/rides")[1]!.body).toEqual(first.body);
      expect(calls("/rides")[1]!.headers.get("x-request-id")).toBe(
        first.headers.get("x-request-id"),
      );
      expect(push).not.toHaveBeenCalled();
      f.createResponder = undefined;
      click("重試同一筆叫車請求");
      await waitFor(() =>
        expect(push).toHaveBeenCalledWith("/ride?rideId=synthetic-owned-order"),
      );
      expect(calls("/rides")[2]!.body).toEqual(first.body);
      expect(calls("/rides")[2]!.headers.get("x-request-id")).toBe(
        first.headers.get("x-request-id"),
      );
      expect(push).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    [404, "FARE_QUOTE_NOT_FOUND"],
    [400, "booking_lead_invalid"],
    [400, "invalid_booking_time"],
    [400, "PASSENGER_PHONE_REQUIRED"],
    [409, "pending_payment_block"],
  ])(
    "S2b unknown outcome remains unresolved after subsequent HTTP %s %s",
    async (status, code) => {
      f.errors.set("POST /api/passenger-app/rides", {
        status: 503,
        code: "unavailable",
      });
      render(<BookingScreen paymentSelection={selection} />);
      await quote();
      confirmed();
      click("確認叫車");
      await screen.findByRole("button", { name: "重試同一筆叫車請求" });
      const first = calls("/rides")[0]!;
      f.errors.set("POST /api/passenger-app/rides", { status, code });
      click("重試同一筆叫車請求");
      await waitFor(() => expect(calls("/rides")).toHaveLength(2));
      await screen.findByText(
        "尚未確認叫車結果；重試會使用同一筆請求，請勿另建行程。",
      );
      expect(screen.queryByLabelText("預約時間")).toBeNull();
      expect(
        screen
          .getByRole("button", { name: "返回修改" })
          .hasAttribute("disabled"),
      ).toBe(true);
      expect(calls("/quotes")).toHaveLength(1);
      f.errors.clear();
      click("重試同一筆叫車請求");
      await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
      expect(calls("/rides")).toHaveLength(3);
      for (const retry of calls("/rides").slice(1)) {
        expect(retry.body).toEqual(first.body);
        expect(retry.headers.get("x-request-id")).toBe(
          first.headers.get("x-request-id"),
        );
      }
    },
  );
  it.each([
    [409, "pending_payment_block"],
    [400, "FARE_QUOTE_MISMATCH"],
    [400, "PASSENGER_PHONE_REQUIRED"],
  ])(
    "S3b first explicit HTTP %s %s reports INSIDE the active confirmation dialog",
    async (status, code) => {
      f.errors.set("POST /api/passenger-app/rides", { status, code });
      render(<BookingScreen paymentSelection={selection} />);
      await quote();
      confirmed();
      click("確認叫車");
      const dialog = screen.getByRole("dialog", { name: "確認叫車" });
      await waitFor(() =>
        expect(within(dialog).getByRole("alert").textContent).toBe(
          "無法送出叫車，請確認帳號與付款方式後重試。",
        ),
      );
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(
        within(dialog)
          .getByRole("button", { name: "返回修改" })
          .hasAttribute("disabled"),
      ).toBe(false);
      expect(
        within(dialog)
          .getByRole("button", { name: "確認叫車" })
          .hasAttribute("disabled"),
      ).toBe(false);
      expect(calls("/rides")).toHaveLength(1);
      f.errors.clear();
      click("返回修改");
      await form();
      expect(
        (screen.getByLabelText("預約時間") as HTMLInputElement).value,
      ).toBe("2099-10-11T12:00");
      expect(screen.getAllByRole("button", { name: "清除選點" })).toHaveLength(
        2,
      );
      click("試算車資");
      await screen.findByLabelText("我已確認費用與優惠說明");
      confirmed();
      click("確認叫車");
      await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    },
  );
  it("pending recovery is not blocked by a later fee/contact prerequisite for NEW bookings", async () => {
    f.errors.set("POST /api/passenger-app/rides", {
      status: 503,
      code: "unavailable",
    });
    render(<BookingScreen paymentSelection={selection} />);
    await quote();
    confirmed();
    click("確認叫車");
    await screen.findByRole("button", { name: "重試同一筆叫車請求" });
    const first = calls("/rides")[0]!;
    f.account = {
      ...f.account,
      feeAcknowledgementVersion: "synthetic-new-ack",
      contactPhone: "",
    };
    f.errors.delete("POST /api/passenger-app/rides");
    click("重試同一筆叫車請求");
    await waitFor(() => expect(calls("/rides")).toHaveLength(2));
    expect(calls("/rides")[1]!.body).toEqual(first.body);
    expect(calls("/rides")[1]!.headers.get("x-request-id")).toBe(
      first.headers.get("x-request-id"),
    );
  });
  it.each(["account_switch", "401"])(
    "pending recovery after %s discards stale request and never replays another account",
    async (boundary) => {
      f.errors.set("POST /api/passenger-app/rides", {
        status: 503,
        code: "unavailable",
      });
      render(<BookingScreen paymentSelection={selection} />);
      await quote();
      confirmed();
      click("確認叫車");
      await screen.findByRole("button", { name: "重試同一筆叫車請求" });
      if (boundary === "account_switch")
        f.account = {
          ...f.account,
          drtsPassengerId: "synthetic-another-account",
        };
      else
        f.errors.set("GET /api/passenger-app/me", {
          status: 401,
          code: "unauthorized",
        });
      click("重試同一筆叫車請求");
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "重試同一筆叫車請求" }),
        ).toBeNull(),
      );
      expect(calls("/rides")).toHaveLength(1);
      if (boundary === "401") expect(push).toHaveBeenCalledWith("/login");
    },
  );
  it("a successful acknowledgement seals the request even before router navigation unmounts", async () => {
    render(<BookingScreen paymentSelection={selection} />);
    await quote();
    confirmed();
    click("確認叫車");
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    click("確認叫車");
    expect(calls("/rides")).toHaveLength(1);
  });
  it("slow successful create across expiry navigates once and never re-creates during navigation", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    f.quoteExpires = new Date(Date.now() + 60_000).toISOString();
    let release!: (response: Response) => void;
    f.createResponder = () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      });
    render(<BookingScreen paymentSelection={selection} />);
    await quote();
    confirmed();
    click("確認叫車");
    await waitFor(() => expect(calls("/rides")).toHaveLength(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_001);
    });
    await act(async () => {
      release(
        apiWireResponse({ ride: { order: { orderId: "opaque_owned_A_B" } } }),
      );
    });
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/ride?rideId=opaque_owned_A_B"),
    );
    const submit = screen.queryByRole("button", { name: "確認叫車" });
    if (submit) fireEvent.click(submit);
    expect(calls("/rides")).toHaveLength(1);
    expect(push).toHaveBeenCalledTimes(1);
  });
  it("current quote expiry timer preserves the draft and disables stale submission", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    f.quoteExpires = new Date(Date.now() + 60_000).toISOString();
    render(<BookingScreen paymentSelection={selection} />);
    await quote();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_001);
    });
    await screen.findByText("費率試算已過期，請重新試算。");
    expect((screen.getByLabelText("預約時間") as HTMLInputElement).value).toBe(
      "2099-10-11T12:00",
    );
    expect(calls("/rides")).toHaveLength(0);
  });
});

describe("the time the app proposes stays bookable until the passenger picks one", () => {
  const SHORT_LEAD = "預約時間不符合最短前置時間規定";
  const REFRESHED = "原預約時間已過，已為您更新時間，請重新試算車資。";
  const timeField = () => screen.getByLabelText("預約時間") as HTMLInputElement;
  const fieldMs = () => new Date(timeField().value).getTime();
  const minutes = (count: number) => count * 60_000;
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  async function start() {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The value ride.smarttransport.tw reports on shared dev.
    f.settings = { minLeadTimeMinutes: 1, requireSmsVerification: false };
    render(<BookingScreen paymentSelection={selection} />);
    await form();
    await selectAddress(0, "上車");
    await selectAddress(1, "下車");
  }

  it("minutes spent on the addresses never trip the lead refusal", async () => {
    await start();
    await advance(minutes(10));
    expect(fieldMs()).toBeGreaterThanOrEqual(Date.now() + minutes(1));
    click("試算車資");
    await screen.findByLabelText("我已確認費用與優惠說明");
    expect(screen.queryByText(SHORT_LEAD)).toBeNull();
    expect(calls("/quotes")).toHaveLength(1);
    expect(
      Date.parse(String(calls("/quotes")[0]!.body.scheduledAt)),
    ).toBeGreaterThanOrEqual(Date.now() + minutes(1));
  });
  it("the quoted time survives confirming the sheet and is the time booked", async () => {
    await start();
    click("試算車資");
    await screen.findByLabelText("我已確認費用與優惠說明");
    await advance(minutes(3));
    confirmed();
    click("確認叫車");
    await waitFor(() => expect(calls("/rides")).toHaveLength(1));
    expect(screen.queryByText(SHORT_LEAD)).toBeNull();
    expect(calls("/rides")[0]!.body.scheduledAt).toBe(
      calls("/quotes")[0]!.body.scheduledAt,
    );
  });
  it("the proposal stays fixed on the sheet, whose quote is bound to it", async () => {
    await start();
    click("試算車資");
    const dialog = await screen.findByRole("dialog", { name: "確認叫車" });
    const shown = within(dialog).getByText(
      /^(今日|明日) \d{2}:\d{2}$/,
    ).textContent;
    await advance(minutes(2));
    expect(
      within(dialog).getByText(/^(今日|明日) \d{2}:\d{2}$/).textContent,
    ).toBe(shown);
  });
  it("a proposal that outlives the sheet comes back refreshed, without booking", async () => {
    await start();
    click("試算車資");
    await screen.findByLabelText("我已確認費用與優惠說明");
    await advance(minutes(10));
    confirmed();
    click("確認叫車");
    await screen.findByText(REFRESHED);
    expect(calls("/rides")).toHaveLength(0);
    await form();
    expect(fieldMs()).toBeGreaterThanOrEqual(Date.now() + minutes(1));
    click("試算車資");
    await screen.findByLabelText("我已確認費用與優惠說明");
    expect(calls("/quotes")).toHaveLength(2);
  });
  it("a server too-soon refusal returns to the form instead of blaming the account or card", async () => {
    await start();
    f.errors.set("POST /api/passenger-app/rides", {
      status: 400,
      code: "TOO_SOON_TO_BOOK",
    });
    click("試算車資");
    await screen.findByLabelText("我已確認費用與優惠說明");
    confirmed();
    click("確認叫車");
    await screen.findByText(REFRESHED);
    await form();
    expect(
      screen.queryByText("無法送出叫車，請確認帳號與付款方式後重試。"),
    ).toBeNull();
  });
  it("a time the passenger picked is never moved, and is still refused once too short", async () => {
    await start();
    const picked = new Date(Date.now() + minutes(3));
    const pad = (value: number) => String(value).padStart(2, "0");
    const local = `${picked.getFullYear()}-${pad(picked.getMonth() + 1)}-${pad(picked.getDate())}T${pad(picked.getHours())}:${pad(picked.getMinutes())}`;
    fireEvent.change(timeField(), { target: { value: local } });
    await advance(minutes(10));
    expect(timeField().value).toBe(local);
    click("試算車資");
    await screen.findByText(SHORT_LEAD);
    expect(timeField().value).toBe(local);
    expect(calls("/quotes")).toHaveLength(0);
  });
  it("a server too-soon refusal of a picked time keeps it and says so", async () => {
    await start();
    f.errors.set("POST /api/passenger-app/rides", {
      status: 400,
      code: "TOO_SOON_TO_BOOK",
    });
    fireEvent.change(timeField(), { target: { value: "2099-10-11T12:00" } });
    click("試算車資");
    await screen.findByLabelText("我已確認費用與優惠說明");
    confirmed();
    click("確認叫車");
    await screen.findByText(SHORT_LEAD);
    await form();
    expect(timeField().value).toBe("2099-10-11T12:00");
  });
  it("a recovered draft whose time has passed gets a new proposal and keeps its addresses", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    f.settings = { minLeadTimeMinutes: 1, requireSmsVerification: false };
    const stop = (address: string) => ({
      address,
      lat: 25,
      lng: 121,
      coordinateSource: "provider_candidate",
      geocodeConfidence: "exact",
      geocodeProvider: "synthetic-http",
      surface: "passenger_entry",
    });
    sessionStorage.setItem(
      BOOKING_RECOVERY_KEY,
      JSON.stringify({
        version: 1,
        accountId: f.account.drtsPassengerId,
        draft: {
          origin: stop("台北市上車測試路1號"),
          destination: stop("台北市下車測試路1號"),
          localTime: "2000-01-01T00:00",
        },
        pending: null,
      }),
    );
    render(<BookingScreen paymentSelection={selection} />);
    await form();
    expect(fieldMs()).toBeGreaterThanOrEqual(Date.now() + minutes(1));
    expect(screen.getAllByRole("button", { name: "清除選點" })).toHaveLength(2);
    click("試算車資");
    await screen.findByLabelText("我已確認費用與優惠說明");
    expect(screen.queryByText(SHORT_LEAD)).toBeNull();
  });
  it("a recovered draft whose picked time is still bookable keeps it", async () => {
    sessionStorage.setItem(
      BOOKING_RECOVERY_KEY,
      JSON.stringify({
        version: 1,
        accountId: f.account.drtsPassengerId,
        draft: {
          origin: null,
          destination: null,
          localTime: "2099-10-11T12:00",
        },
        pending: null,
      }),
    );
    render(<BookingScreen paymentSelection={selection} />);
    await form();
    expect(timeField().value).toBe("2099-10-11T12:00");
  });
});

describe("real public fare component", () => {
  const tariffRow = (label: string) =>
    screen.getByText(label).parentElement!.textContent;
  it("shows active API tariff values, authoritative free cancellation and no invented document number", async () => {
    render(<FaresPage />);
    await screen.findByText("起程運價（1.25 公里）");
    expect(tariffRow("起程運價（1.25 公里）")).toBe(
      "起程運價（1.25 公里）NT$ 85",
    );
    expect(tariffRow("續程運價（每 200 公尺）")).toBe(
      "續程運價（每 200 公尺）NT$ 5",
    );
    expect(tariffRow("延滯計時（每 60 秒）")).toBe("延滯計時（每 60 秒）NT$ 5");
    expect(tariffRow("夜間加成（23:00–06:00）")).toBe(
      "夜間加成（23:00–06:00）每趟 +NT$ 20",
    );
    expect(screen.getByText("已生效")).toBeTruthy();
    // E-05 keeps the tariff only; the always-free cancellation lives on the
    // linked public 費用與優惠說明 page.
    expect(
      screen
        .getByRole("link", { name: "查看完整費用與優惠說明" })
        .getAttribute("href"),
    ).toBe("/fees");
    expect(screen.queryByText(/1130042|F-2026/)).toBeNull();
    expect(calls("/fares")).toHaveLength(1);
    expect(calls("/me")).toHaveLength(0);
  });
  it("public 費用與優惠說明 shows the supplement's final clauses without an account", async () => {
    render(<FeesPage />);
    const card = await screen.findByRole("region", { name: "費用與優惠說明" });
    expect(within(card).getByText("取消費").parentElement?.textContent).toBe(
      "取消費不收取（指派前取消不收費）",
    );
    // G201011 補件 §3.3: no fee text beyond the eight final clauses.
    expect(
      within(card).queryByText(/任何允許取消的時間均不收取消費/),
    ).toBeNull();
    expect(
      screen.getByText(
        "版本 synthetic-fare-v1 · 生效日 2023/04/01 · 依主管機關核定運價及備查優惠辦理",
      ),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "查看現行計費表" }).getAttribute("href"),
    ).toBe("/fares");
    expect(screen.queryByRole("button", { name: "我已閱讀並同意" })).toBeNull();
    expect(calls("/fares")).toHaveLength(1);
    expect(calls("/me")).toHaveLength(0);
  });
  it("public fare failure has a working retry", async () => {
    f.errors.set("GET /api/passenger-app/fares", {
      status: 503,
      code: "unavailable",
    });
    render(<FaresPage />);
    await screen.findByText("目前無法取得公開費率，請稍後重試。");
    f.errors.clear();
    click("重試公開費率");
    await screen.findByText("起程運價（1.25 公里）");
  });
});

describe("USER copy through the original mounted booking and public fare flows", () => {
  it("USER copy: first-use E19a displays the supplement's eight final clauses verbatim before durable acknowledgement", async () => {
    delete f.account.feeAcknowledgementVersion;
    render(<BookingScreen />);
    await screen.findByRole("button", { name: "我已閱讀並同意" });
    const card = screen.getByRole("region", { name: "費用與優惠說明" });
    expect(
      within(card)
        .getAllByText(/.+/, { selector: "strong" })
        .map((label) => label.parentElement?.textContent),
    ).toEqual([
      "車資依主管機關核定運價計費（含延滯計時）",
      "預約費不另收取",
      "取消費不收取（指派前取消不收費）",
      "等待費不另收取（車資依核定運價含延滯計時計收）",
      "遺失物返還補償金不收取；如要求專程送還，所生車資由乘客負擔並於送還前確認",
      "車內汙損清潔費由可歸責之乘客負擔實際清潔費用，實支實付、憑單據計收",
      "國道通行費經乘客同意行駛後實收",
      // 優惠活動 carries the 目前無 chip before its clause.
      "優惠活動目前無目前無；如有，依規定備查後於本頁公告",
    ]);
    expect(screen.queryByLabelText("預約時間")).toBeNull();
    expect(calls("/quotes")).toHaveLength(0);
    click("我已閱讀並同意");
    await form();
    expect(calls("/me").find((call) => call.method === "PATCH")?.body).toEqual({
      feeAcknowledgementVersion: f.fare.version,
    });
  });

  it("USER copy: E19b shows the supplement's four rules verbatim and stays natively unchecked", async () => {
    render(<BookingScreen paymentSelection={selection} />);
    await quote();
    const dialog = screen.getByRole("dialog");
    const rules = within(dialog).getByText("費用規則").closest("section")!;
    expect(
      within(rules)
        .getAllByText(/.+/, { selector: "p" })
        .slice(0, 4)
        .map((row) => row.textContent),
    ).toEqual([
      "車資依核定運價計費（含延滯計時）",
      "預約費、取消費（指派前）、等待費：不另收",
      "國道通行費經您同意行駛後實收",
      "車內汙損清潔費實支實付",
    ]);
    expect(
      within(rules).queryByText(/任何允許取消的時間均不收取消費/),
    ).toBeNull();
    const checkbox = within(dialog).getByLabelText(
      "我已確認費用與優惠說明",
    ) as HTMLInputElement;
    const submit = within(dialog).getByRole("button", {
      name: "確認叫車",
    }) as HTMLButtonElement;
    expect(checkbox.checked).toBe(false);
    expect(submit.disabled).toBe(true);
    // E-19c: the disabled confirm explains what is missing.
    expect(
      within(dialog).getByText("請先勾選「我已確認費用與優惠說明」"),
    ).toBeTruthy();
    fireEvent.click(submit);
    expect(calls("/rides")).toHaveLength(0);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(submit.disabled).toBe(false);
    expect(
      within(dialog).queryByText("請先勾選「我已確認費用與優惠說明」"),
    ).toBeNull();
  });

  it("USER copy: standalone fares show the exact footer and the actual API announcement date", async () => {
    render(<FaresPage />);
    await screen.findByText("本頁依主管機關公告之現行運價揭露");
    const stamp = screen.getByText(/版本 synthetic-fare-v1/);
    // E-05 order: version, then the announcement day derived from the API
    // value; the raw ISO wire value is not printed.
    expect(stamp.textContent).toBe(
      "版本 synthetic-fare-v1 · 依臺北市政府公告計程車運價（112/04/01起實施）",
    );
    expect(calls("/fares")).toHaveLength(1);
    expect(calls("/me")).toHaveLength(0);
  });

  it.each([
    ["2023-04-01", "112/04/01"],
    ["2024-02-29", "113/02/29"],
  ])(
    "USER copy: valid date-only API value %s retains its real calendar day",
    async (effectiveAt, expectedDay) => {
      f.fare.effectiveAt = effectiveAt;
      render(<FaresPage />);
      const stamp = await screen.findByText(/版本 synthetic-fare-v1/);
      expect(stamp.textContent).toContain(
        `依臺北市政府公告計程車運價（${expectedDay}起實施）`,
      );
      expect(calls("/fares")).toHaveLength(1);
    },
  );

  it("USER copy: a serialized UTC effective date remains the Taipei announcement day", async () => {
    f.fare.effectiveAt = "2023-03-31T16:00:00.000Z";
    render(<FaresPage />);
    const stamp = await screen.findByText(/版本 synthetic-fare-v1/);
    expect(stamp.textContent).toContain(
      "依臺北市政府公告計程車運價（112/04/01起實施）",
    );
    expect(stamp.textContent).not.toContain("2023-03-31T16:00:00.000Z");
    expect(screen.queryByText(/112\/03\/31/)).toBeNull();
  });

  it("USER copy: a future API version is never labelled with the old 112 effective date", async () => {
    f.fare.version = "synthetic-future-20300401";
    f.fare.effectiveAt = "2030-04-01T00:00:00+08:00";
    render(<FaresPage />);
    const stamp = await screen.findByText(/版本 synthetic-future-20300401/);
    expect(stamp.textContent).toContain(
      "依臺北市政府公告計程車運價（119/04/01起實施）",
    );
    // A not-yet-reached API date is never badged as already effective.
    expect(screen.queryByText("已生效")).toBeNull();
    expect(screen.queryByText(/112\/04\/01/)).toBeNull();
  });

  it.each([null, 0, "0", "2023-02-29", "2024-02-30T00:00:00+08:00"])(
    "USER copy: invalid or non-ISO API effective date (%j) cannot acquire an invented announcement day",
    async (effectiveAt) => {
      Object.assign(f.fare, { effectiveAt });
      render(<FaresPage />);
      const stamp = await screen.findByText(/版本 synthetic-fare-v1/);
      expect(stamp.textContent).not.toContain("依臺北市政府公告計程車運價（");
      expect(screen.getByText("本頁依主管機關公告之現行運價揭露")).toBeTruthy();
      expect(calls("/fares")).toHaveLength(1);
    },
  );

  it("USER copy: malformed API date cannot invent a valid announcement day or crash the existing display", async () => {
    f.fare.effectiveAt = "synthetic-invalid-date";
    render(<FaresPage />);
    const stamp = await screen.findByText(/版本 synthetic-fare-v1/);
    expect(stamp.textContent).toContain("synthetic-invalid-date");
    expect(stamp.textContent).not.toContain("依臺北市政府公告計程車運價（");
    expect(screen.queryByText(/112\/04\/01/)).toBeNull();
    expect(calls("/fares")).toHaveLength(1);
  });
});

// UC16: Actual BookingForm/Screen, original portable client and actual BFF.
// Only the upstream quote/create HTTP replies are SIM; no service/body mapper
// or form consumer is mocked, and no monetary/equipment acceptance is claimed.
describe("normal Passenger wheelchair requirement follows the owned quote", () => {
  async function selectRequirement() {
    await form();
    const checkbox = screen.getByRole("checkbox", { name: "輪椅需求" });
    expect(checkbox).toHaveProperty("checked", false);
    fireEvent.click(checkbox);
    expect(checkbox).toHaveProperty("checked", true);
  }
  async function requoteCurrentDraft() {
    click("試算車資");
    await screen.findByLabelText("我已確認費用與優惠說明");
  }

  it("sends the chosen requirement through the real quote/BFF and creates with only its owned fareSnapshotId", async () => {
    f.quoteSnapshotId = "synthetic-wheelchair-quote-1";
    render(<BookingScreen paymentSelection={selection} />);
    await selectRequirement();
    await quote();
    expect(calls("/quotes")[0]!.body).toMatchObject({
      serviceSelection: { accessible: true },
    });
    const dialog = screen.getByRole("dialog", { name: "確認叫車" });
    expect(within(dialog).getByText("輪椅需求")).toBeTruthy();
    expect(within(dialog).getByText("NT$ 320–380")).toBeTruthy();
    confirmed();
    click("確認叫車");
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/ride?rideId=synthetic-owned-order"),
    );
    expect(calls("/rides")[0]!.body).toMatchObject({
      fareSnapshotId: "synthetic-wheelchair-quote-1",
      paymentMethodId: selection.paymentMethodId,
    });
    expect(calls("/rides")[0]!.body).not.toHaveProperty("serviceSelection");
    expect(calls("/rides")[0]!.body).not.toHaveProperty("accessible");
  });

  it("keeps the requirement on modify and invalidates the old confirmation when it is changed", async () => {
    f.quoteSnapshotId = "synthetic-wheelchair-quote-2";
    render(<BookingScreen paymentSelection={selection} />);
    await selectRequirement();
    await quote();
    confirmed();
    click("返回修改");
    await form();
    const checkbox = screen.getByRole("checkbox", { name: "輪椅需求" });
    expect(checkbox).toHaveProperty("checked", true);
    fireEvent.click(checkbox);
    expect(checkbox).toHaveProperty("checked", false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls("/rides")).toHaveLength(0);
    f.quoteSnapshotId = "synthetic-standard-requote-2";
    await requoteCurrentDraft();
    expect(calls("/quotes")).toHaveLength(2);
    expect(calls("/quotes")[1]!.body).not.toHaveProperty("serviceSelection");
    const dialog = screen.getByRole("dialog", { name: "確認叫車" });
    expect(within(dialog).queryByText("輪椅需求")).toBeNull();
    expect(within(dialog).getByRole("checkbox")).toHaveProperty(
      "checked",
      false,
    );
    confirmed();
    click("確認叫車");
    await waitFor(() => expect(calls("/rides")).toHaveLength(1));
    expect(calls("/rides")[0]!.body.fareSnapshotId).toBe(
      "synthetic-standard-requote-2",
    );
  });

  it("restores an unsent wheelchair draft on remount and requests a fresh echoed quote", async () => {
    const mounted = render(<BookingScreen paymentSelection={selection} />);
    await selectRequirement();
    await quote();
    mounted.unmount();
    f.quoteSnapshotId = "synthetic-wheelchair-after-remount";
    render(<BookingScreen paymentSelection={selection} />);
    await form();
    expect(screen.getByRole("checkbox", { name: "輪椅需求" })).toHaveProperty(
      "checked",
      true,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getAllByRole("button", { name: "清除選點" })).toHaveLength(2);
    await requoteCurrentDraft();
    expect(calls("/quotes")).toHaveLength(2);
    expect(calls("/quotes")[1]!.body).toMatchObject({
      serviceSelection: { accessible: true },
    });
    expect(
      within(screen.getByRole("dialog", { name: "確認叫車" })).getByText(
        "輪椅需求",
      ),
    ).toBeTruthy();
  });

  it("recovers an unknown create acknowledgement with the same selected quote/body/request key", async () => {
    f.quoteSnapshotId = "synthetic-wheelchair-recovery";
    f.createResponder = async () =>
      Response.json({ error: { code: "unavailable" } }, { status: 503 });
    const mounted = render(<BookingScreen paymentSelection={selection} />);
    await selectRequirement();
    await quote();
    confirmed();
    click("確認叫車");
    await screen.findByRole("button", { name: "重試同一筆叫車請求" });
    const first = calls("/rides")[0]!;
    mounted.unmount();
    let release!: (reply: Response) => void;
    f.createResponder = () =>
      new Promise<Response>((done) => {
        release = done;
      });
    render(<BookingScreen paymentSelection={selection} />);
    await screen.findByRole("button", { name: "重試同一筆叫車請求" });
    click("重試同一筆叫車請求");
    await waitFor(() => expect(calls("/rides")).toHaveLength(2));
    try {
      const dialog = screen.getByRole("dialog", { name: "確認叫車" });
      expect(within(dialog).getByText("輪椅需求")).toBeTruthy();
      expect(calls("/rides")[1]!.body).toEqual(first.body);
      expect(calls("/rides")[1]!.headers.get("x-request-id")).toBe(
        first.headers.get("x-request-id"),
      );
      expect(calls("/rides")[1]!.body.fareSnapshotId).toBe(
        "synthetic-wheelchair-recovery",
      );
      expect(calls("/rides")[1]!.body).not.toHaveProperty("serviceSelection");
    } finally {
      await act(async () => {
        release(
          apiWireResponse({
            ride: { order: { orderId: "synthetic-owned-order" } },
          }),
        );
      });
    }
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/ride?rideId=synthetic-owned-order"),
    );
  });

  it("keeps the request unconfirmed when the server does not echo the wheelchair requirement", async () => {
    f.echoServiceSelection = false;
    render(<BookingScreen paymentSelection={selection} />);
    await selectRequirement();
    await selectAddress(0, "上車");
    await selectAddress(1, "下車");
    fireEvent.change(screen.getByLabelText("預約時間"), {
      target: { value: "2099-10-11T12:00" },
    });
    click("試算車資");
    await screen.findByText("無法確認輪椅需求，請重新試算。");
    expect(calls("/quotes")[0]!.body).toMatchObject({
      serviceSelection: { accessible: true },
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "輪椅需求" })).toHaveProperty(
      "checked",
      true,
    );
    expect(calls("/rides")).toHaveLength(0);
  });

  it("keeps ordinary bookings unselected and does not advertise a wheelchair vehicle or alter their command", async () => {
    render(<BookingScreen paymentSelection={selection} />);
    await form();
    expect(screen.getByRole("checkbox", { name: "輪椅需求" })).toHaveProperty(
      "checked",
      false,
    );
    await quote();
    expect(calls("/quotes")[0]!.body).not.toHaveProperty("serviceSelection");
    expect(
      within(screen.getByRole("dialog", { name: "確認叫車" })).queryByText(
        "輪椅需求",
      ),
    ).toBeNull();
    confirmed();
    click("確認叫車");
    await waitFor(() => expect(calls("/rides")).toHaveLength(1));
    expect(calls("/rides")[0]!.body.fareSnapshotId).toBe(
      "synthetic-owned-quote",
    );
    expect(calls("/rides")[0]!.body).not.toHaveProperty("serviceSelection");
  });
});
