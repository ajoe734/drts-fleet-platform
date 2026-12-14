// @vitest-environment jsdom
import React from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot, type Root } from "react-dom/client";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { PassengerPaymentMethod } from "@drts/contracts";
import * as bff from "../../../apps/passenger-app-web/app/api/passenger-app/[...path]/route";
import PaymentMethodsPage from "../../../apps/passenger-app-web/app/account/payment-methods/page";
import {
  NATIVE_PASSENGER_PAYMENT_RETURN_URI,
  readWindowEcpay3dsReturnStatus,
} from "../../../apps/passenger-app-web/components/payment/payment-methods-screen";
import {
  apiWireResponse,
  me,
} from "../pax-web-shell-20261009/api-wire-fixtures";

// SIM boundaries only: real BFF OrderResultURL & proxy handlers, real Web
// PaymentMethodsPage/PaymentMethodsScreen, real PassengerClient and
// PassengerPaymentClient execute together in jsdom.
vi.mock(
  "@drts/passenger-client",
  async () => import("../../../packages/passenger-client/src/index"),
);
vi.mock(
  "@drts/ui-web",
  async () => import("../../../packages/ui-web/src/index"),
);

const navigation = {
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
};

const appRequire = createRequire(
  resolve("apps/passenger-app-web/package.json"),
);
const { AppRouterContext } = appRequire(
  "next/dist/shared/lib/app-router-context.shared-runtime",
) as typeof import("next/dist/shared/lib/app-router-context.shared-runtime");

const WEB_ORIGIN = "https://ride.smarttransport.tw";
const API_ORIGIN = "https://api.example.test";
const OWNER_ACCOUNT_ID = "sim-web-owner-passenger-id";
const OTHER_ACCOUNT_ID = "sim-other-passenger-id";

const OWNER_CARD: PassengerPaymentMethod = {
  paymentMethodId: "pm_ecpay_verified_001",
  cardType: "VISA",
  last4: "4242",
  expiryMonth: "12",
  expiryYear: "2031",
  isDefault: true,
};

function makeCard(
  paymentMethodId: string,
  last4: string,
  isDefault: boolean,
): PassengerPaymentMethod {
  return {
    ...OWNER_CARD,
    paymentMethodId,
    last4,
    isDefault,
  };
}

function wireMethod(method: PassengerPaymentMethod) {
  return {
    payment_method_id: method.paymentMethodId,
    card_type: method.cardType,
    last4: method.last4,
    expiry_month: method.expiryMonth,
    expiry_year: method.expiryYear,
    is_default: method.isDefault,
  };
}

function parseJsonBody(body: BodyInit | null | undefined): unknown {
  if (typeof body === "string") return body ? JSON.parse(body) : undefined;
  if (body instanceof ArrayBuffer) {
    const text = new TextDecoder().decode(body);
    return text ? JSON.parse(text) : undefined;
  }
  if (ArrayBuffer.isView(body)) {
    const text = new TextDecoder().decode(body);
    return text ? JSON.parse(text) : undefined;
  }
  return undefined;
}

const activeHydrations: Array<{ root: Root; container: HTMLDivElement }> = [];

function renderServerHtmlWithoutQuery(element: React.ReactElement): string {
  const clientUrl = `${window.location.pathname}${window.location.search}`;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const canShadowWindow = Boolean(descriptor?.configurable);
  if (canShadowWindow) {
    Object.defineProperty(globalThis, "window", {
      value: undefined,
      configurable: true,
      writable: true,
    });
  } else {
    window.history.replaceState({}, "", window.location.pathname);
  }
  try {
    return renderToString(
      <AppRouterContext.Provider value={navigation}>
        {element}
      </AppRouterContext.Provider>,
    );
  } finally {
    if (canShadowWindow && descriptor) {
      Object.defineProperty(globalThis, "window", descriptor);
    } else {
      window.history.replaceState({}, "", clientUrl);
    }
  }
}

function hasHydrationConsoleError(calls: unknown[][]): boolean {
  return calls.some((args) =>
    args.some((arg) => {
      const text = String(arg);
      return (
        /hydration/i.test(text) ||
        text.includes("didn't match") ||
        text.includes("did not match")
      );
    }),
  );
}

async function hydrateServerRendered(
  element: React.ReactElement,
  options: { expectHydrationError?: boolean } = {},
) {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const serverHtml = renderServerHtmlWithoutQuery(element);
  const container = document.createElement("div");
  container.innerHTML = serverHtml;
  document.body.appendChild(container);

  const serverMain = container.querySelector("main");
  const serverHeading = container.querySelector("h1");
  const recoverableErrors: unknown[] = [];
  const originalConsoleError = console.error;
  const consoleErrorCalls: unknown[][] = [];
  const consoleErrorSpy = vi
    .spyOn(console, "error")
    .mockImplementation((...args: unknown[]) => {
      consoleErrorCalls.push(args);
      if (!options.expectHydrationError) {
        originalConsoleError.apply(console, args);
      }
    });

  let root!: Root;
  try {
    await act(async () => {
      root = hydrateRoot(
        container,
        <AppRouterContext.Provider value={navigation}>
          {element}
        </AppRouterContext.Provider>,
        {
          onRecoverableError(error) {
            recoverableErrors.push(error);
          },
        },
      );
    });
  } finally {
    consoleErrorSpy.mockRestore();
  }

  activeHydrations.push({ root, container });
  return {
    serverHtml,
    container,
    serverMain,
    serverHeading,
    recoverableErrors,
    consoleErrorCalls,
    view: within(container),
  };
}

async function postOrderResultAndFollowRedirect(
  expectedQuery: "completed" | "failed" | "unknown",
) {
  const orderResultReq = new NextRequest(
    `${WEB_ORIGIN}/api/passenger-app/payment-methods/ecpay/order-result`,
    {
      method: "POST",
      headers: {
        accept: "text/html,application/xhtml+xml",
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://cc-stage.ecpay.com.tw",
        host: "ride.smarttransport.tw",
      },
      body: new URLSearchParams({
        ResultData: JSON.stringify({
          MerchantID: "SYNTHETIC_MID",
          Data: "SYNTHETIC_3DS_RESULT_CIPHER",
        }),
      }),
    },
  );
  const orderResultRes = await bff.POST(orderResultReq, {
    params: Promise.resolve({
      path: ["payment-methods", "ecpay", "order-result"],
    }),
  });
  expect(orderResultRes.status).toBe(303);
  const redirectLocation = orderResultRes.headers.get("location");
  expect(redirectLocation).toBe(
    `${WEB_ORIGIN}/account/payment-methods?ecpay_3ds=${expectedQuery}`,
  );
  const redirected = new URL(redirectLocation!);
  window.history.replaceState(
    {},
    "",
    `${redirected.pathname}${redirected.search}`,
  );
  return redirectLocation!;
}

function forwardBffRequest(
  url: string,
  init: RequestInit | undefined,
  cookie?: string,
) {
  const verb = (init?.method ?? "GET").toUpperCase() as
    | "GET"
    | "POST"
    | "PUT"
    | "DELETE";
  const headers: Record<string, string> = {
    ...(init?.headers as Record<string, string> | undefined),
    origin: WEB_ORIGIN,
    host: "ride.smarttransport.tw",
  };
  if (cookie) {
    headers.cookie = cookie;
  }
  const path = new URL(url, WEB_ORIGIN).pathname
    .replace("/api/passenger-app/", "")
    .split("/")
    .map(decodeURIComponent);
  return bff[verb](
    new NextRequest(new URL(url, WEB_ORIGIN), {
      ...init,
      method: verb,
      headers,
    }),
    { params: Promise.resolve({ path }) },
  );
}

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DRTS_API_URL", API_ORIGIN);
  vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
  navigation.push.mockReset();
  navigation.replace.mockReset();
  window.history.replaceState({}, "", "/account/payment-methods");
});

afterEach(() => {
  while (activeHydrations.length > 0) {
    const entry = activeHydrations.pop()!;
    act(() => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-3: same-DOM SSR hydration takeover and same-account payment-methods readback", () => {
  it("calibrates the hydration harness by reproducing the pre-fix synchronous window.location.search mismatch", async () => {
    function LegacySyncQueryReader() {
      const status = readWindowEcpay3dsReturnStatus();
      return (
        <main>
          <h1>付款方式</h1>
          {status !== null && (
            <>
              <div role="alert">{`legacy:${status}`}</div>
              <a
                href={`${NATIVE_PASSENGER_PAYMENT_RETURN_URI}?ecpay_3ds=${status}`}
                data-testid="payment-native-app-return"
              >
                返回 App 付款方式
              </a>
            </>
          )}
        </main>
      );
    }

    window.history.replaceState(
      {},
      "",
      "/account/payment-methods?ecpay_3ds=failed",
    );
    const hydrated = await hydrateServerRendered(<LegacySyncQueryReader />, {
      expectHydrationError: true,
    });

    expect(hydrated.serverHtml).toContain("<h1");
    expect(hydrated.serverHtml).not.toContain("payment-native-app-return");
    expect(hydrated.recoverableErrors.length).toBeGreaterThan(0);
  });

  it.each([
    {
      upstreamStatus: "completed" as const,
      expectedQuery: "completed" as const,
      expectedNotice: /此瀏覽器無網頁登入狀態.+重新查詢同帳號的綁卡結果/,
    },
    {
      upstreamStatus: "failed" as const,
      expectedQuery: "failed" as const,
      expectedNotice: /綁定失敗或發卡行拒絕.+回到 App 確認或重試/,
    },
    {
      upstreamStatus: "pending" as const,
      expectedQuery: "unknown" as const,
      expectedNotice: /卡片綁定尚待確認.+回到 App 重新查詢付款方式/,
    },
  ])(
    "hydrates the exact server HTML with zero recoverable errors and preserves fixed App return without /login redirect when no Web session exists ($upstreamStatus -> $expectedQuery)",
    async ({ upstreamStatus, expectedQuery, expectedNotice }) => {
      let resolveMe!: (response: Response) => void;
      const meResponsePending = new Promise<Response>((resolveResponse) => {
        resolveMe = resolveResponse;
      });

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (
            url ===
            `${API_ORIGIN}/api/passenger-app/payment-methods/ecpay/order-result`
          ) {
            expect(init?.method).toBe("POST");
            return apiWireResponse({ status: upstreamStatus });
          }
          if (url === `${API_ORIGIN}/api/passenger-app/me`) {
            expect(new Headers(init?.headers).get("authorization")).toBeNull();
            return meResponsePending;
          }
          if (url.startsWith("/api/passenger-app/")) {
            return forwardBffRequest(url, init);
          }
          throw new Error(`Unexpected fetch: ${url}`);
        }),
      );

      await postOrderResultAndFollowRedirect(expectedQuery);

      const hydrated = await hydrateServerRendered(<PaymentMethodsPage />);

      // Stage 1: Server HTML excludes query-derived return notice/link.
      expect(hydrated.serverHtml).toContain("<h1");
      expect(hydrated.serverHtml).toContain("付款方式");
      expect(hydrated.serverHtml).toContain("正在查詢付款方式");
      expect(hydrated.serverHtml).not.toContain("payment-native-app-return");
      expect(hydrated.serverHtml).not.toContain("綁定失敗或發卡行拒絕");
      expect(hydrated.serverHtml).not.toContain("卡片綁定尚待確認");
      expect(hydrated.serverHtml).not.toContain("已收到綠界安全驗證回傳");

      // Stage 2: Same DOM is adopted with zero hydration errors; useEffect applies query notice.
      expect(hydrated.recoverableErrors).toEqual([]);
      expect(hasHydrationConsoleError(hydrated.consoleErrorCalls)).toBe(false);
      expect(hydrated.container.querySelector("main")).toBe(
        hydrated.serverMain,
      );
      expect(hydrated.container.querySelector("h1")).toBe(
        hydrated.serverHeading,
      );

      const preFenceLink = hydrated.view.getByTestId(
        "payment-native-app-return",
      );
      expect(preFenceLink.getAttribute("href")).toBe(
        `${NATIVE_PASSENGER_PAYMENT_RETURN_URI}?ecpay_3ds=${expectedQuery}`,
      );

      // Stage 3: Unauthenticated 401 from /me triggers identityFence without /login redirect.
      await act(async () => {
        resolveMe(
          Response.json(
            {
              error: {
                code: "unauthorized",
                message: "An active passenger session is required.",
              },
            },
            { status: 401 },
          ),
        );
      });

      const returnLink = await hydrated.view.findByRole("link", {
        name: "返回 App 付款方式",
      });
      expect(returnLink.getAttribute("href")).toBe(
        `${NATIVE_PASSENGER_PAYMENT_RETURN_URI}?ecpay_3ds=${expectedQuery}`,
      );
      await hydrated.view.findByText(expectedNotice);
      expect(
        hydrated.view.getByRole("link", { name: "重新登入" }),
      ).toBeTruthy();
      expect(navigation.push).not.toHaveBeenCalledWith("/login");
      expect(hydrated.view.queryByText("VISA •••• 4242")).toBeNull();
    },
  );

  it("suppresses /login redirect and keeps the fixed App return link on non-401 inactive account fence during initial 3DS return mount", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${API_ORIGIN}/api/passenger-app/me`) {
          return apiWireResponse({
            ...me,
            account: {
              ...me.account,
              status: "suspended",
              drtsPassengerId: "",
            },
          });
        }
        if (url.startsWith("/api/passenger-app/")) {
          return forwardBffRequest(url, init);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    window.history.replaceState(
      {},
      "",
      "/account/payment-methods?ecpay_3ds=completed",
    );
    const hydrated = await hydrateServerRendered(<PaymentMethodsPage />);
    expect(hydrated.recoverableErrors).toEqual([]);
    expect(hasHydrationConsoleError(hydrated.consoleErrorCalls)).toBe(false);

    const returnLink = await hydrated.view.findByTestId(
      "payment-native-app-return",
    );
    expect(returnLink.getAttribute("href")).toBe(
      `${NATIVE_PASSENGER_PAYMENT_RETURN_URI}?ecpay_3ds=completed`,
    );
    await hydrated.view.findByText(
      /此瀏覽器無網頁登入狀態.+重新查詢同帳號的綁卡結果/,
    );
    expect(navigation.push).not.toHaveBeenCalledWith("/login");
    expect(hydrated.view.queryByText("VISA •••• 4242")).toBeNull();
  });

  it("reads the same-account method list after SSR hydration with active Web session and never trusts callback query alone", async () => {
    const EXPECTED_COMPLETED_WEB_NOTICE =
      "已收到綠界安全驗證回傳，請由下方信用卡清單確認此帳號的實際綁卡結果。";
    const FORBIDDEN_BIND_SUCCESS_TEXT =
      /綁卡成功|綁定成功|新增成功|完成綁卡|完成綁定|成功/;
    let serverMethods: PassengerPaymentMethod[] = [];
    let nextOrderResultStatus: "completed" | "failed" | "pending" = "completed";
    let upstreamTrace: string[] = [];
    let pendingMethodsResponse: Promise<Response> | null = null;
    let resolveMethodsResponse: ((response: Response) => void) | null = null;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (
          url ===
          `${API_ORIGIN}/api/passenger-app/payment-methods/ecpay/order-result`
        ) {
          return apiWireResponse({
            status: nextOrderResultStatus,
            ...(nextOrderResultStatus === "completed"
              ? { method: wireMethod(OWNER_CARD) }
              : {}),
          });
        }
        if (url === `${API_ORIGIN}/api/passenger-app/me`) {
          upstreamTrace.push("GET /me");
          return apiWireResponse({
            ...me,
            account: { ...me.account, drtsPassengerId: OWNER_ACCOUNT_ID },
          });
        }
        if (url === `${API_ORIGIN}/api/passenger-app/payment-methods`) {
          upstreamTrace.push("GET /payment-methods");
          if (pendingMethodsResponse) {
            const deferred = pendingMethodsResponse;
            pendingMethodsResponse = null;
            return deferred;
          }
          return apiWireResponse({
            methods: serverMethods.map(wireMethod),
          });
        }
        if (url.startsWith("/api/passenger-app/")) {
          return forwardBffRequest(
            url,
            init,
            "pax_session=web_authenticated_session",
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    // 1. completed callback when server method list is still empty -> never shows card or fake success before or after readback
    nextOrderResultStatus = "completed";
    await postOrderResultAndFollowRedirect("completed");
    pendingMethodsResponse = new Promise<Response>((resolveResponse) => {
      resolveMethodsResponse = resolveResponse;
    });
    const emptyCompleted = await hydrateServerRendered(<PaymentMethodsPage />);
    expect(emptyCompleted.recoverableErrors).toEqual([]);
    expect(hasHydrationConsoleError(emptyCompleted.consoleErrorCalls)).toBe(
      false,
    );
    expect(emptyCompleted.container.querySelector("h1")).toBe(
      emptyCompleted.serverHeading,
    );

    await waitFor(() => {
      expect(upstreamTrace).toEqual(["GET /me", "GET /payment-methods"]);
    });
    expect(emptyCompleted.view.getByText("正在查詢付款方式…")).toBeTruthy();
    expect(
      emptyCompleted.view.getAllByRole("alert").map((node) => node.textContent),
    ).toEqual([EXPECTED_COMPLETED_WEB_NOTICE]);
    expect(emptyCompleted.container.textContent).not.toMatch(
      FORBIDDEN_BIND_SUCCESS_TEXT,
    );
    expect(emptyCompleted.view.queryByText("VISA •••• 4242")).toBeNull();
    expect(emptyCompleted.view.queryByText("尚未設定付款卡片")).toBeNull();
    expect(
      emptyCompleted.view
        .getByTestId("payment-native-app-return")
        .getAttribute("href"),
    ).toBe(`${NATIVE_PASSENGER_PAYMENT_RETURN_URI}?ecpay_3ds=completed`);

    await act(async () => {
      resolveMethodsResponse!(apiWireResponse({ methods: [] }));
    });
    await emptyCompleted.view.findByText("尚未設定付款卡片");
    expect(upstreamTrace).toEqual([
      "GET /me",
      "GET /payment-methods",
      "GET /me",
    ]);
    expect(
      emptyCompleted.view.getAllByRole("alert").map((node) => node.textContent),
    ).toEqual([EXPECTED_COMPLETED_WEB_NOTICE]);
    expect(emptyCompleted.container.textContent).not.toMatch(
      FORBIDDEN_BIND_SUCCESS_TEXT,
    );
    expect(
      emptyCompleted.view
        .getByTestId("payment-native-app-return")
        .getAttribute("href"),
    ).toBe(`${NATIVE_PASSENGER_PAYMENT_RETURN_URI}?ecpay_3ds=completed`);
    expect(emptyCompleted.view.queryByText("VISA •••• 4242")).toBeNull();

    // 2. completed callback when server materialized the owner's card -> shows card after /me -> /payment-methods -> /me
    upstreamTrace = [];
    serverMethods = [OWNER_CARD];
    const materializedCompleted = await hydrateServerRendered(
      <PaymentMethodsPage />,
    );
    expect(materializedCompleted.recoverableErrors).toEqual([]);
    expect(
      hasHydrationConsoleError(materializedCompleted.consoleErrorCalls),
    ).toBe(false);
    expect(materializedCompleted.container.querySelector("h1")).toBe(
      materializedCompleted.serverHeading,
    );
    await materializedCompleted.view.findByText("VISA •••• 4242");
    expect(materializedCompleted.view.getByText("預設付款卡片")).toBeTruthy();
    expect(
      materializedCompleted.view
        .getAllByRole("alert")
        .map((node) => node.textContent),
    ).toEqual([EXPECTED_COMPLETED_WEB_NOTICE]);
    expect(materializedCompleted.container.textContent).not.toMatch(
      FORBIDDEN_BIND_SUCCESS_TEXT,
    );
    expect(upstreamTrace).toEqual([
      "GET /me",
      "GET /payment-methods",
      "GET /me",
    ]);

    // 3. failed callback via BFF OrderResultURL with existing owner card -> shows failure notice and actual card list
    nextOrderResultStatus = "failed";
    await postOrderResultAndFollowRedirect("failed");
    const failedView = await hydrateServerRendered(<PaymentMethodsPage />);
    expect(failedView.recoverableErrors).toEqual([]);
    await failedView.view.findByText("綁定失敗或發卡行拒絕，請改用其他卡片。");
    await failedView.view.findByText("VISA •••• 4242");

    // 4. pending -> unknown callback via BFF OrderResultURL with existing owner card -> shows pending notice and actual card list
    nextOrderResultStatus = "pending";
    await postOrderResultAndFollowRedirect("unknown");
    const unknownView = await hydrateServerRendered(<PaymentMethodsPage />);
    expect(unknownView.recoverableErrors).toEqual([]);
    await unknownView.view.findByText(
      "卡片綁定尚待確認，未收到完成結果；請勿重複綁定。",
    );
    await unknownView.view.findByText("VISA •••• 4242");
  });

  it("enforces identityFence with /login redirect when an established actor switches mid-readback or hits 401 on a subsequent action", async () => {
    let meCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${API_ORIGIN}/api/passenger-app/me`) {
          meCalls += 1;
          return apiWireResponse({
            ...me,
            account: {
              ...me.account,
              drtsPassengerId:
                meCalls === 1 ? OWNER_ACCOUNT_ID : OTHER_ACCOUNT_ID,
            },
          });
        }
        if (url === `${API_ORIGIN}/api/passenger-app/payment-methods`) {
          return apiWireResponse({ methods: [wireMethod(OWNER_CARD)] });
        }
        if (url.startsWith("/api/passenger-app/")) {
          return forwardBffRequest(
            url,
            init,
            "pax_session=web_authenticated_session",
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    window.history.replaceState(
      {},
      "",
      "/account/payment-methods?ecpay_3ds=completed",
    );
    const switched = await hydrateServerRendered(<PaymentMethodsPage />);
    expect(switched.recoverableErrors).toEqual([]);
    await waitFor(() => {
      expect(navigation.push).toHaveBeenCalledWith("/login");
    });
    expect(switched.view.queryByText("VISA •••• 4242")).toBeNull();

    // Post-load 401 after actor was already established must still redirect to /login
    navigation.push.mockReset();
    let failAuth = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${API_ORIGIN}/api/passenger-app/me`) {
          if (failAuth) {
            return Response.json(
              { error: { code: "unauthorized", message: "Expired" } },
              { status: 401 },
            );
          }
          return apiWireResponse({
            ...me,
            account: { ...me.account, drtsPassengerId: OWNER_ACCOUNT_ID },
          });
        }
        if (url === `${API_ORIGIN}/api/passenger-app/payment-methods`) {
          return apiWireResponse({
            methods: [
              wireMethod(makeCard("pm_first", "1111", true)),
              wireMethod(makeCard("pm_second", "2222", false)),
            ],
          });
        }
        if (url.startsWith("/api/passenger-app/")) {
          return forwardBffRequest(
            url,
            init,
            "pax_session=web_authenticated_session",
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    window.history.replaceState(
      {},
      "",
      "/account/payment-methods?ecpay_3ds=failed",
    );
    const expiredLater = await hydrateServerRendered(<PaymentMethodsPage />);
    expect(expiredLater.recoverableErrors).toEqual([]);
    await expiredLater.view.findByText("VISA •••• 2222");

    failAuth = true;
    await act(async () => {
      fireEvent.click(
        expiredLater.view.getByRole("button", { name: "設為預設" }),
      );
    });
    await waitFor(() => {
      expect(navigation.push).toHaveBeenCalledWith("/login");
    });
    expect(expiredLater.view.queryByText("VISA •••• 2222")).toBeNull();
    expect(
      expiredLater.view.queryByTestId("payment-native-app-return"),
    ).toBeNull();
    await expiredLater.view.findByText("目前無法確認付款方式，請重新查詢。");
  });

  it("drops the hydrated 3DS return notice and App return link when the passenger starts subsequent setDefault, delete, or bind operations", async () => {
    // 1. setDefault clears earlier ?ecpay_3ds=failed notice & return link
    let defaultId = "pm_first";
    const putCalls: Array<{ url: string; body: unknown }> = [];
    let setDefaultTrace: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (
          url ===
          `${API_ORIGIN}/api/passenger-app/payment-methods/ecpay/order-result`
        ) {
          return apiWireResponse({ status: "failed" });
        }
        if (url === `${API_ORIGIN}/api/passenger-app/me`) {
          setDefaultTrace.push("GET /me");
          return apiWireResponse({
            ...me,
            account: { ...me.account, drtsPassengerId: OWNER_ACCOUNT_ID },
          });
        }
        if (url === `${API_ORIGIN}/api/passenger-app/payment-methods`) {
          setDefaultTrace.push("GET /payment-methods");
          return apiWireResponse({
            methods: [
              wireMethod(
                makeCard("pm_first", "1111", defaultId === "pm_first"),
              ),
              wireMethod(
                makeCard("pm_second", "2222", defaultId === "pm_second"),
              ),
            ],
          });
        }
        if (
          url ===
            `${API_ORIGIN}/api/passenger-app/payment-methods/pm_second/default` &&
          init?.method === "PUT"
        ) {
          putCalls.push({ url, body: parseJsonBody(init?.body) });
          setDefaultTrace.push("PUT /payment-methods/pm_second/default");
          defaultId = "pm_second";
          return apiWireResponse({
            status: "completed",
            method: wireMethod(makeCard("pm_second", "2222", true)),
          });
        }
        if (url.startsWith("/api/passenger-app/")) {
          return forwardBffRequest(
            url,
            init,
            "pax_session=web_authenticated_session",
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    await postOrderResultAndFollowRedirect("failed");
    const defaultView = await hydrateServerRendered(<PaymentMethodsPage />);
    expect(defaultView.recoverableErrors).toEqual([]);
    await defaultView.view.findByText("VISA •••• 2222");
    expect(
      within(
        defaultView.view.getByText("VISA •••• 1111").parentElement!,
      ).getByText("預設付款卡片"),
    ).toBeTruthy();
    expect(
      within(
        defaultView.view.getByText("VISA •••• 2222").parentElement!,
      ).queryByText("預設付款卡片"),
    ).toBeNull();
    expect(
      defaultView.view.getByText("綁定失敗或發卡行拒絕，請改用其他卡片。"),
    ).toBeTruthy();
    expect(
      defaultView.view.getByTestId("payment-native-app-return"),
    ).toBeTruthy();

    setDefaultTrace = [];
    await act(async () => {
      fireEvent.click(
        defaultView.view.getByRole("button", { name: "設為預設" }),
      );
    });
    expect(putCalls).toEqual([
      {
        url: `${API_ORIGIN}/api/passenger-app/payment-methods/pm_second/default`,
        body: { paymentMethodId: "pm_second" },
      },
    ]);
    await waitFor(() => {
      expect(setDefaultTrace).toEqual([
        "GET /me",
        "PUT /payment-methods/pm_second/default",
        "GET /me",
        "GET /me",
        "GET /payment-methods",
        "GET /me",
      ]);
    });
    await waitFor(() => {
      expect(
        within(
          defaultView.view.getByText("VISA •••• 2222").parentElement!,
        ).getByText("預設付款卡片"),
      ).toBeTruthy();
    });
    expect(
      within(
        defaultView.view.getByText("VISA •••• 1111").parentElement!,
      ).queryByText("預設付款卡片"),
    ).toBeNull();
    expect(
      defaultView.view.queryByText(
        "付款方式尚未完成更新，請重新查詢或聯絡客服。",
      ),
    ).toBeNull();
    expect(defaultView.view.queryByRole("alert")).toBeNull();
    expect(
      defaultView.view.queryByText("綁定失敗或發卡行拒絕，請改用其他卡片。"),
    ).toBeNull();
    expect(
      defaultView.view.queryByTestId("payment-native-app-return"),
    ).toBeNull();

    // 2. delete clears earlier ?ecpay_3ds=failed notice & return link
    let cardsForDelete: PassengerPaymentMethod[] = [OWNER_CARD];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${API_ORIGIN}/api/passenger-app/me`) {
          return apiWireResponse({
            ...me,
            account: { ...me.account, drtsPassengerId: OWNER_ACCOUNT_ID },
          });
        }
        if (url === `${API_ORIGIN}/api/passenger-app/payment-methods`) {
          return apiWireResponse({
            methods: cardsForDelete.map(wireMethod),
          });
        }
        if (
          url ===
            `${API_ORIGIN}/api/passenger-app/payment-methods/${OWNER_CARD.paymentMethodId}` &&
          init?.method === "DELETE"
        ) {
          cardsForDelete = [];
          return apiWireResponse({ success: true });
        }
        if (url.startsWith("/api/passenger-app/")) {
          return forwardBffRequest(
            url,
            init,
            "pax_session=web_authenticated_session",
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    window.history.replaceState(
      {},
      "",
      "/account/payment-methods?ecpay_3ds=failed",
    );
    const deleteView = await hydrateServerRendered(<PaymentMethodsPage />);
    expect(deleteView.recoverableErrors).toEqual([]);
    await deleteView.view.findByText("VISA •••• 4242");
    expect(
      deleteView.view.getByTestId("payment-native-app-return"),
    ).toBeTruthy();

    fireEvent.click(deleteView.view.getByRole("button", { name: "刪除" }));
    await act(async () => {
      fireEvent.click(
        deleteView.view.getByRole("button", { name: "確定刪除" }),
      );
    });
    await deleteView.view.findByText("尚未設定付款卡片");
    expect(
      deleteView.view.queryByText(
        "付款方式尚未完成更新，請重新查詢或聯絡客服。",
      ),
    ).toBeNull();
    expect(deleteView.view.queryByRole("alert")).toBeNull();
    expect(
      deleteView.view.queryByText("綁定失敗或發卡行拒絕，請改用其他卡片。"),
    ).toBeNull();
    expect(
      deleteView.view.queryByTestId("payment-native-app-return"),
    ).toBeNull();

    // 3. bind clears earlier ?ecpay_3ds=failed notice & return link
    vi.stubEnv("NEXT_PUBLIC_PAYMENT_FIELDS_PROVIDER", "synthetic");
    let cardsForBind: PassengerPaymentMethod[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${API_ORIGIN}/api/passenger-app/me`) {
          return apiWireResponse({
            ...me,
            account: { ...me.account, drtsPassengerId: OWNER_ACCOUNT_ID },
          });
        }
        if (
          url === `${API_ORIGIN}/api/passenger-app/payment-methods` &&
          (init?.method ?? "GET") === "GET"
        ) {
          return apiWireResponse({
            methods: cardsForBind.map(wireMethod),
          });
        }
        if (
          url === `${API_ORIGIN}/api/passenger-app/payment-methods` &&
          init?.method === "POST"
        ) {
          cardsForBind = [OWNER_CARD];
          return apiWireResponse({
            status: "completed",
            method: wireMethod(OWNER_CARD),
          });
        }
        if (url.startsWith("/api/passenger-app/")) {
          return forwardBffRequest(
            url,
            init,
            "pax_session=web_authenticated_session",
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    window.history.replaceState(
      {},
      "",
      "/account/payment-methods?ecpay_3ds=failed",
    );
    const bindView = await hydrateServerRendered(<PaymentMethodsPage />);
    expect(bindView.recoverableErrors).toEqual([]);
    expect(bindView.container.querySelector("h1")).toBe(bindView.serverHeading);
    await bindView.view.findByText("尚未設定付款卡片");
    expect(
      bindView.view.getByText("綁定失敗或發卡行拒絕，請改用其他卡片。"),
    ).toBeTruthy();
    expect(bindView.view.getByTestId("payment-native-app-return")).toBeTruthy();

    fireEvent.click(bindView.view.getByRole("button", { name: "新增信用卡" }));
    const bindButton = (await bindView.view.findByRole("button", {
      name: "綁定卡片",
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(bindButton.disabled).toBe(false);
    });
    await act(async () => {
      fireEvent.click(bindButton);
    });

    await bindView.view.findByText("VISA •••• 4242");
    expect(
      bindView.view.queryByText("付款方式尚未完成更新，請重新查詢或聯絡客服。"),
    ).toBeNull();
    expect(bindView.view.queryByRole("alert")).toBeNull();
    expect(
      bindView.view.queryByText("綁定失敗或發卡行拒絕，請改用其他卡片。"),
    ).toBeNull();
    expect(bindView.view.queryByTestId("payment-native-app-return")).toBeNull();
  });
});
