// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TrialEntry } from "../../../apps/passenger-app-web/components/trial/trial-entry";
import { PassengerLocaleProvider } from "../../../apps/passenger-app-web/lib/i18n";

const state = vi.hoisted(() => ({
  push: vi.fn(),
  fetch: vi.fn(),
  getMethods: vi.fn(),
  bindMethod: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: state.push }) }));
vi.mock("../../../apps/passenger-app-web/node_modules/next/navigation", () => ({
  useRouter: () => ({ push: state.push }),
}));
vi.mock(
  "../../../apps/passenger-app-web/components/review-demo/review-context",
  () => ({
    useReviewDemo: () => true,
    useReviewDemoPending: () => false,
    useTrialMode: () => true,
  }),
);
vi.mock("../../../apps/passenger-app-web/lib/runtime-fetch", () => ({
  passengerFetch: state.fetch,
}));
vi.mock("@drts/passenger-client", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  PassengerPaymentClient: class {
    getMethods = state.getMethods;
    bindMethod = state.bindMethod;
  },
}));

// Real consent gate, SMS inbox client and auth client. Only the HTTP and card
// boundaries are simulated. Keep login and contact challenges distinct.
function fixture() {
  const account = {
    drtsPassengerId: "pax-1",
    verifiedPhone: "",
    contactPhone: "",
    contactPhoneVerified: false,
    termsVersion: "review-terms-v1",
    privacyVersion: "review-privacy-v1",
  };
  const contact = vi.fn<(command: unknown) => Response>(() =>
    Response.json(
      { data: { success: true, challenge: "contact", code: "456789" } },
      { status: 201 },
    ),
  );
  const verify = vi.fn<(command: unknown) => { result: string }>(() => {
    account.contactPhone = account.verifiedPhone;
    account.contactPhoneVerified = true;
    return { result: "verified_contact_phone" };
  });
  let phone = "";
  state.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const command = JSON.parse(String(init?.body ?? "{}"));
    const ok = (data: unknown) => Response.json({ data });
    if (url.endsWith("/review-demo/otp")) {
      if (command.purpose) return contact(command);
      phone = command.target;
      account.verifiedPhone = "+886" + phone.slice(1);
      return ok({ success: true, challenge: "login", code: "123456" });
    }
    if (url.endsWith("/auth/otp/verify"))
      return ok(
        command.challenge === "login"
          ? { result: "logged_in" }
          : verify(command),
      );
    if (url.endsWith("/me")) {
      if (init?.method === "PATCH") Object.assign(account, command);
      return ok({ account });
    }
    if (url.endsWith("/trial/readiness")) return ok({ can_book: true });
    throw new Error(url);
  });
  return { account, contact, verify, phone: () => phone };
}
const limited = () =>
  Response.json({ error: { code: "too_many_requests" } }, { status: 429 });
const click = async (name: string) =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
async function start(english = false) {
  const view = render(
    <PassengerLocaleProvider initialLocale={english ? "en-US" : "zh-TW"}>
      <TrialEntry />
    </PassengerLocaleProvider>,
  );
  await click(english ? "Start trial" : "開始試用");
  return view;
}

describe("public trial contact phone", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.getMethods.mockResolvedValue({ methods: [] });
    state.bindMethod.mockResolvedValue({ status: "completed" });
  });
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it("waits for consent, verifies the login phone and only then binds once", async () => {
    const { account, contact, verify, phone } = fixture();
    account.termsVersion = "";
    await start();
    expect(contact).not.toHaveBeenCalled();
    expect(state.getMethods).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox"));
    await click("繼續");
    expect(contact).toHaveBeenCalledExactlyOnceWith({
      target: phone(),
      purpose: "verify_contact_phone",
    });
    expect(verify).toHaveBeenCalledExactlyOnceWith({
      target: account.verifiedPhone,
      provider: "phone",
      challenge: "contact",
      code: "456789",
    });
    expect(verify.mock.invocationCallOrder[0]!).toBeLessThan(
      state.getMethods.mock.invocationCallOrder[0]!,
    );
    expect(state.bindMethod).toHaveBeenCalledTimes(1);
    expect(state.push).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("does not resend for a matching verified phone", async () => {
    const { account, contact } = fixture();
    account.contactPhoneVerified = true;
    Object.defineProperty(account, "contactPhone", {
      get: () => account.verifiedPhone,
    });
    await start();
    expect(contact).not.toHaveBeenCalled();
    expect(state.push).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("keeps booking closed during the real minute and retries a 429", async () => {
    const { contact } = fixture();
    const readyAt = Date.now() + 60_000;
    const success = contact.getMockImplementation()!;
    contact.mockImplementation(() =>
      Date.now() < readyAt ? limited() : success(null),
    );
    await start();
    expect(screen.getByRole("status").textContent).toMatch(
      /驗證測試聯絡手機.*60/,
    );
    await advance(59_999);
    expect(state.getMethods).not.toHaveBeenCalled();
    expect(state.push).not.toHaveBeenCalled();
    await advance(6_000);
    expect(state.push).toHaveBeenCalledExactlyOnceWith("/");
    expect(state.bindMethod).toHaveBeenCalledTimes(1);
  });

  it("bounds throttling and lets the visitor retry without signing in again", async () => {
    const { contact, phone } = fixture();
    const success = contact.getMockImplementation()!;
    contact.mockImplementation(limited);
    await start(true);
    const target = phone();
    expect(screen.getByRole("status").textContent).toMatch(/phone.*60/i);
    await advance(90_000);
    expect(state.getMethods).not.toHaveBeenCalled();
    const attempts = contact.mock.calls.length;
    await advance(90_000);
    expect(contact).toHaveBeenCalledTimes(attempts);
    contact.mockImplementation(success);
    await click("Try again");
    expect(phone()).toBe(target);
    expect(state.push).toHaveBeenCalledExactlyOnceWith("/");
    expect(state.bindMethod).toHaveBeenCalledTimes(1);
  });

  it("rejects a login result for a contact challenge and allows retry", async () => {
    const { verify } = fixture();
    verify.mockReturnValueOnce({ result: "logged_in" });
    await start();
    expect(state.push).not.toHaveBeenCalled();
    expect(state.getMethods).not.toHaveBeenCalled();
    await click("重試");
    expect(verify).toHaveBeenCalledTimes(2);
    expect(state.push).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("stops on an account switch during cooldown", async () => {
    const { account, contact, verify } = fixture();
    contact.mockImplementationOnce(limited);
    await start();
    account.drtsPassengerId = "pax-2";
    account.verifiedPhone = "+886912345678";
    await advance(90_000);
    expect(contact).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
    expect(state.push).not.toHaveBeenCalled();
  });

  it("does not resend if the contact becomes verified while waiting", async () => {
    const { account, contact, verify } = fixture();
    contact.mockImplementationOnce(limited);
    await start();
    account.contactPhone = account.verifiedPhone;
    account.contactPhoneVerified = true;
    await advance(60_000);
    expect(contact).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
    expect(state.push).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("requires a matching account readback even after a successful OTP", async () => {
    const { account, verify } = fixture();
    account.contactPhoneVerified = true;
    account.contactPhone = "+886900000100";
    verify.mockReturnValueOnce({ result: "verified_contact_phone" });
    await start();
    expect(verify).toHaveBeenCalledTimes(1);
    expect(state.getMethods).not.toHaveBeenCalled();
    expect(state.push).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "重試" })).toBeTruthy();
  });

  it("does not automatically retry an unavailable SMS service", async () => {
    const { contact, verify } = fixture();
    contact.mockImplementationOnce(() => Response.json({}, { status: 503 }));
    await start(true);
    await advance(90_000);
    expect(screen.getByText(/couldn’t verify your test phone/)).toBeTruthy();
    expect(contact).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
    expect(state.getMethods).not.toHaveBeenCalled();
    await click("Try again");
    expect(state.push).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("cancels pending retries on unmount", async () => {
    const { contact } = fixture();
    contact.mockImplementation(limited);
    const view = await start();
    view.unmount();
    await advance(90_000);
    expect(contact).toHaveBeenCalledTimes(1);
    expect(state.getMethods).not.toHaveBeenCalled();
    expect(state.push).not.toHaveBeenCalled();
  });
});
