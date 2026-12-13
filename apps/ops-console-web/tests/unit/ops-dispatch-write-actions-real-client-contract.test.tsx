// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResourceActionDescriptor } from "@drts/contracts";
import { OwnedOrderWriteActions } from "../../app/dispatch/[dispatchId]/owned-order-write-actions";

// This suite exercises the *real* `@drts/api-client` ApiClient against a
// mocked `fetch` (the external network boundary), instead of mocking
// `getOpsClient()` itself. That is the only way to prove the HTTP method,
// URL path, `Idempotency-Key` header, and JSON body actually sent by the
// production write-action submit handlers, per OPS-DISPATCH-BOARD-
// WRITE-ACTIONS-20261209 review finding F5 (reopened PR #3721).

const ORDER_ID = "order-real-client-001";
const BASE_URL = "http://ops-api.test";

const state = vi.hoisted(() => ({
  refreshCalls: 0,
}));

vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({
    push: vi.fn(),
    refresh: () => {
      state.refreshCalls += 1;
    },
  }),
}));

vi.mock("../../lib/api-client", async () => {
  const { ApiClient } = await import("@drts/api-client");
  return {
    getOpsClient: () =>
      new ApiClient({
        baseUrl: BASE_URL,
        defaultHeaders: { "x-actor-type": "ops_user" },
      }),
  };
});

type FakeResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
};

function okResponse(data: unknown): FakeResponse {
  return {
    ok: true,
    status: 200,
    json: async () => ({ data }),
    text: async () => JSON.stringify({ data }),
  };
}

function errorResponse(
  status: number,
  code: string,
  message: string,
): FakeResponse {
  const body = {
    error: { code, message, retryable: false, traceId: "trace-1" },
  };
  return {
    ok: false,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function actionList(
  overrides: Partial<Record<string, Partial<ResourceActionDescriptor>>> = {},
): ResourceActionDescriptor[] {
  const base: ResourceActionDescriptor[] = [
    { action: "cancel", enabled: true, riskLevel: "high" },
    { action: "redispatch", enabled: true, riskLevel: "medium" },
    {
      action: "fare_override",
      enabled: true,
      requiresReason: true,
      riskLevel: "high",
    },
    { action: "resolve_no_supply", enabled: true, riskLevel: "medium" },
    {
      action: "resolve_hold",
      enabled: true,
      requiresReason: true,
      riskLevel: "high",
    },
    {
      action: "request_exception_override",
      enabled: true,
      requiresReason: true,
      riskLevel: "high",
    },
    {
      action: "approve_exception_override",
      enabled: true,
      requiresReason: true,
      riskLevel: "high",
    },
    {
      action: "reject_exception_override",
      enabled: true,
      requiresReason: true,
      riskLevel: "high",
    },
  ];
  return base.map((entry) => ({ ...entry, ...(overrides[entry.action] ?? {}) }));
}

function getContainer(action: string) {
  return document.querySelector(`[data-drt-write-action="${action}"]`)!;
}
function toggleFor(action: string) {
  return document.querySelector(
    `[data-drt-operation="ops-dispatch-${action}"]`,
  ) as HTMLElement;
}
function submitFor(action: string) {
  return document.querySelector(
    `[data-drt-operation="ops-dispatch-${action}-submit"]`,
  ) as HTMLElement;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  state.refreshCalls = 0;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("OPS-DISPATCH-BOARD-WRITE-ACTIONS-20261209 real ApiClient HTTP contract", () => {
  it("sends redispatch as POST /api/orders/{id}/redispatch with an Idempotency-Key header", async () => {
    fetchMock.mockResolvedValue(okResponse({ orderId: ORDER_ID }));
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("redispatch"));
    fireEvent.change(
      getContainer("redispatch").querySelector(
        "[data-drt-write-action-reason]",
      )!,
      { target: { value: "Driver cancelled" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("redispatch"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${BASE_URL}/api/orders/${ORDER_ID}/redispatch`);
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(typeof headers["Idempotency-Key"]).toBe("string");
    expect(headers["Idempotency-Key"]!.length).toBeGreaterThan(0);
    const body = JSON.parse(init.body as string);
    expect(body.reasonNote).toBe("Driver cancelled");
  });

  it("reuses the same Idempotency-Key across a retry of the same redispatch intent, and mints a new one once the intent changes", async () => {
    fetchMock.mockResolvedValueOnce(
      errorResponse(409, "STALE_REDISPATCH_EVENT", "stale"),
    );
    fetchMock.mockResolvedValueOnce(okResponse({ orderId: ORDER_ID }));
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("redispatch"));
    const reasonInput = getContainer("redispatch").querySelector(
      "[data-drt-write-action-reason]",
    ) as HTMLInputElement;
    fireEvent.change(reasonInput, { target: { value: "Driver cancelled" } });
    await act(async () => {
      fireEvent.click(submitFor("redispatch"));
    });
    await act(async () => {
      fireEvent.click(submitFor("redispatch"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstHeaders = fetchMock.mock.calls[0]![1].headers as Record<
      string,
      string
    >;
    const secondHeaders = fetchMock.mock.calls[1]![1].headers as Record<
      string,
      string
    >;
    expect(secondHeaders["Idempotency-Key"]).toBe(
      firstHeaders["Idempotency-Key"],
    );

    fetchMock.mockResolvedValueOnce(okResponse({ orderId: ORDER_ID }));
    fireEvent.change(reasonInput, {
      target: { value: "New intent: driver reported no-show" },
    });
    await act(async () => {
      fireEvent.click(submitFor("redispatch"));
    });
    const thirdHeaders = fetchMock.mock.calls[2]![1].headers as Record<
      string,
      string
    >;
    expect(thirdHeaders["Idempotency-Key"]).not.toBe(
      firstHeaders["Idempotency-Key"],
    );
  });

  it("sends cancel as POST /api/orders/{id}/cancel with the typed reason payload", async () => {
    fetchMock.mockResolvedValue(
      okResponse({ orderId: ORDER_ID, status: "cancelled" }),
    );
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("cancel"));
    fireEvent.change(
      getContainer("cancel").querySelector("[data-drt-write-action-reason]")!,
      { target: { value: "No-show" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("cancel"));
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${BASE_URL}/api/orders/${ORDER_ID}/cancel`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ reason: "No-show" });
  });

  it("sends fare_override to manual-fare-override defaulting currency to ISO 4217 TWD", async () => {
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("fare_override"));
    const container = getContainer("fare_override");
    fireEvent.change(
      container.querySelector("[data-drt-write-action-reason]")!,
      { target: { value: "Surge adjustment" } },
    );
    // A blank amount must be rejected client-side rather than submitting 0.
    await act(async () => {
      fireEvent.click(submitFor("fare_override"));
    });
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(okResponse({ orderId: ORDER_ID }));
    fireEvent.change(
      container.querySelector("[data-drt-write-action-amount]")!,
      { target: { value: "18800" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("fare_override"));
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${BASE_URL}/api/orders/${ORDER_ID}/manual-fare-override`);
    const body = JSON.parse(init.body as string);
    expect(body.fare).toEqual({ currency: "TWD", amountMinor: 18800 });
  });

  it("rejects zero, negative, and non-integer fare override amounts before calling the API", async () => {
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("fare_override"));
    const container = getContainer("fare_override");
    fireEvent.change(
      container.querySelector("[data-drt-write-action-reason]")!,
      { target: { value: "x" } },
    );
    for (const invalid of ["0", "-5", "12.5"]) {
      fireEvent.change(
        container.querySelector("[data-drt-write-action-amount]")!,
        { target: { value: invalid } },
      );
      await act(async () => {
        fireEvent.click(submitFor("fare_override"));
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("submits resolve_hold to resolve-exception-hold with the chosen resolution and reason", async () => {
    fetchMock.mockResolvedValue(okResponse({ orderId: ORDER_ID }));
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("resolve_hold"));
    const container = getContainer("resolve_hold");
    fireEvent.change(
      container.querySelector("[data-drt-write-action-resolution]")!,
      { target: { value: "cancel_order" } },
    );
    fireEvent.change(
      container.querySelector("[data-drt-write-action-reason]")!,
      { target: { value: "Legal basis confirmed" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("resolve_hold"));
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      `${BASE_URL}/api/orders/${ORDER_ID}/resolve-exception-hold`,
    );
    const body = JSON.parse(init.body as string);
    expect(body.resolution).toBe("cancel_order");
    expect(body.reason).toBe("Legal basis confirmed");
    expect(typeof body.traceId).toBe("string");
  });

  it("submits request_exception_override to request-override", async () => {
    fetchMock.mockResolvedValue(okResponse({ orderId: ORDER_ID }));
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("request_exception_override"));
    fireEvent.change(
      getContainer("request_exception_override").querySelector(
        "[data-drt-write-action-reason]",
      )!,
      { target: { value: "Needs supervisor review" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("request_exception_override"));
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${BASE_URL}/api/orders/${ORDER_ID}/request-override`);
    expect(JSON.parse(init.body as string).reason).toBe(
      "Needs supervisor review",
    );
  });

  it("submits approve_exception_override to approve-override", async () => {
    fetchMock.mockResolvedValue(okResponse({ orderId: ORDER_ID }));
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("approve_exception_override"));
    fireEvent.change(
      getContainer("approve_exception_override").querySelector(
        "[data-drt-write-action-reason]",
      )!,
      { target: { value: "Approved by supervisor" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("approve_exception_override"));
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${BASE_URL}/api/orders/${ORDER_ID}/approve-override`);
    expect(JSON.parse(init.body as string).approvalNote).toBe(
      "Approved by supervisor",
    );
  });

  it("submits reject_exception_override to reject-override", async () => {
    fetchMock.mockResolvedValue(okResponse({ orderId: ORDER_ID }));
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("reject_exception_override"));
    fireEvent.change(
      getContainer("reject_exception_override").querySelector(
        "[data-drt-write-action-reason]",
      )!,
      { target: { value: "Insufficient evidence" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("reject_exception_override"));
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${BASE_URL}/api/orders/${ORDER_ID}/reject-override`);
    expect(JSON.parse(init.body as string).rejectionReason).toBe(
      "Insufficient evidence",
    );
  });

  it("submits resolve_no_supply to resolve-no-supply with the selected resolution", async () => {
    fetchMock.mockResolvedValue(okResponse({ orderId: ORDER_ID }));
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("resolve_no_supply"));
    fireEvent.change(
      getContainer("resolve_no_supply").querySelector(
        "[data-drt-write-action-resolution]",
      )!,
      { target: { value: "cancel_with_notification" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("resolve_no_supply"));
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${BASE_URL}/api/orders/${ORDER_ID}/resolve-no-supply`);
    expect(JSON.parse(init.body as string).resolution).toBe(
      "cancel_with_notification",
    );
  });

  it("surfaces a real HTTP 403 error from the ApiClient layer as a visible alert, not a silent success", async () => {
    fetchMock.mockResolvedValue(
      errorResponse(
        403,
        "FORBIDDEN",
        "Operator lacks the ops_dispatch_write scope.",
      ),
    );
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("cancel"));
    await act(async () => {
      fireEvent.click(submitFor("cancel"));
    });
    expect(getContainer("cancel").textContent).toContain(
      "Operator lacks the ops_dispatch_write scope.",
    );
    expect(state.refreshCalls).toBe(0);
  });

  it("never auto-expands or submits an action the server has reported as not enabled, even via a deep link naming it", async () => {
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList({
          redispatch: {
            enabled: false,
            disabledReasonCode: "exception_hold_active",
          },
        })}
        locale="en"
        focusAction="redispatch"
      />,
    );
    expect(
      getContainer("redispatch").querySelector(
        "[data-drt-write-action-reason]",
      ),
    ).toBeNull();
    expect((toggleFor("redispatch") as HTMLButtonElement).disabled).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
