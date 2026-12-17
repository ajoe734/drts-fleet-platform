// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { ResourceActionDescriptor } from "@drts/contracts";
import { ApiClientError } from "@drts/api-client";
import { OwnedOrderWriteActions } from "../../app/dispatch/[dispatchId]/owned-order-write-actions";
import { GET as dispatchOrderDeepLink } from "../../app/dispatch/orders/[orderId]/route";

const state = vi.hoisted(() => ({
  client: {
    cancelOrder: vi.fn(),
    redispatchOrder: vi.fn(),
    applyManualFareOverride: vi.fn(),
    resolveNoSupply: vi.fn(),
    resolveExceptionHold: vi.fn(),
    requestExceptionOverride: vi.fn(),
    approveExceptionOverride: vi.fn(),
    rejectExceptionOverride: vi.fn(),
  },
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

vi.mock("../../lib/api-client", () => ({
  getOpsClient: () => state.client,
}));

vi.mock("@/lib/api-client", () => ({
  getOpsClient: () => state.client,
}));

const ORDER_ID = "order-write-actions-001";

function actionList(
  overrides: Partial<Record<string, Partial<ResourceActionDescriptor>>> = {},
): ResourceActionDescriptor[] {
  const base: ResourceActionDescriptor[] = [
    { action: "contact_passenger", enabled: true, riskLevel: "low" },
    { action: "cancel", enabled: true, riskLevel: "high" },
    { action: "redispatch", enabled: true, riskLevel: "medium" },
    {
      action: "resolve_no_supply",
      enabled: true,
      riskLevel: "medium",
    },
    {
      action: "fare_override",
      enabled: true,
      requiresReason: true,
      riskLevel: "high",
    },
  ];
  return base.map((entry) => ({
    ...entry,
    ...(overrides[entry.action] ?? {}),
  }));
}

function getContainer(action: string) {
  return document.querySelector(`[data-drt-write-action="${action}"]`)!;
}

beforeEach(() => {
  state.refreshCalls = 0;
  for (const fn of Object.values(state.client)) {
    (fn as ReturnType<typeof vi.fn>).mockReset();
  }
});

afterEach(() => {
  cleanup();
});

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

describe("OPS-DISPATCH-BOARD-WRITE-ACTIONS-20261209 OwnedOrderWriteActions", () => {
  it("renders only the write-action subset of availableActions, hiding navigational/contact actions", () => {
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    expect(getContainer("cancel")).toBeTruthy();
    expect(getContainer("redispatch")).toBeTruthy();
    expect(getContainer("fare_override")).toBeTruthy();
    expect(getContainer("resolve_no_supply")).toBeTruthy();
    expect(
      document.querySelector('[data-drt-write-action="contact_passenger"]'),
    ).toBeNull();
  });

  it("submits a real cancelOrder call with the entered reason and shows a success receipt", async () => {
    state.client.cancelOrder.mockResolvedValue({
      orderId: ORDER_ID,
      status: "cancelled",
    });
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("cancel"));
    const reasonInput = getContainer("cancel").querySelector(
      "[data-drt-write-action-reason]",
    ) as HTMLInputElement;
    fireEvent.change(reasonInput, { target: { value: "Passenger no-show" } });
    await act(async () => {
      fireEvent.click(submitFor("cancel"));
    });
    expect(state.client.cancelOrder).toHaveBeenCalledTimes(1);
    expect(state.client.cancelOrder).toHaveBeenCalledWith(ORDER_ID, {
      reason: "Passenger no-show",
    });
    expect(getContainer("cancel").textContent).toContain("Action completed");
    expect(state.refreshCalls).toBe(1);
  });

  it("submits redispatchOrder with the operator reason note", async () => {
    state.client.redispatchOrder.mockResolvedValue({ orderId: ORDER_ID });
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
    expect(state.client.redispatchOrder).toHaveBeenCalledTimes(1);
    const [calledOrderId, reasonCode, options] =
      state.client.redispatchOrder.mock.calls[0]!;
    expect(calledOrderId).toBe(ORDER_ID);
    expect(reasonCode).toBe("operator_redispatch");
    expect(options.reasonNote).toBe("Driver cancelled");
    expect(typeof options.idempotencyKey).toBe("string");
    expect(options.idempotencyKey.length).toBeGreaterThan(0);
  });

  it("submits applyManualFareOverride with fare, reason, and a generated traceId", async () => {
    state.client.applyManualFareOverride.mockResolvedValue({
      orderId: ORDER_ID,
    });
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
      container.querySelector("[data-drt-write-action-amount]")!,
      { target: { value: "18800" } },
    );
    fireEvent.change(
      container.querySelector("[data-drt-write-action-reason]")!,
      { target: { value: "Airport surge approval" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("fare_override"));
    });
    expect(state.client.applyManualFareOverride).toHaveBeenCalledTimes(1);
    const call = state.client.applyManualFareOverride.mock.calls[0]!;
    const [calledOrderId, command] = call;
    expect(calledOrderId).toBe(ORDER_ID);
    expect(command.fare).toEqual({ currency: "TWD", amountMinor: 18800 });
    expect(command.reason).toBe("Airport surge approval");
    expect(typeof command.traceId).toBe("string");
    expect(command.traceId.length).toBeGreaterThan(0);
  });

  it("rejects a fare override submission with no reason before calling the API", async () => {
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
      container.querySelector("[data-drt-write-action-amount]")!,
      { target: { value: "18800" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("fare_override"));
    });
    expect(state.client.applyManualFareOverride).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      "Fill in the required fields first",
    );
  });

  it("submits resolveNoSupply with the selected resolution", async () => {
    state.client.resolveNoSupply.mockResolvedValue({ orderId: ORDER_ID });
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("resolve_no_supply"));
    const container = getContainer("resolve_no_supply");
    fireEvent.change(
      container.querySelector("[data-drt-write-action-resolution]")!,
      { target: { value: "cancel_with_notification" } },
    );
    await act(async () => {
      fireEvent.click(submitFor("resolve_no_supply"));
    });
    expect(state.client.resolveNoSupply).toHaveBeenCalledWith(
      ORDER_ID,
      "cancel_with_notification",
    );
  });

  it("surfaces a permission-denied API failure instead of a silent success", async () => {
    state.client.cancelOrder.mockRejectedValue(
      new ApiClientError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "Operator lacks the ops_dispatch_write scope.",
        retryable: false,
        rawBody: "{}",
      }),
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
    expect(screen.getByRole("alert").textContent).toContain(
      "Operator lacks the ops_dispatch_write scope.",
    );
    expect(state.refreshCalls).toBe(0);
  });

  it("surfaces a state-conflict API failure (order already terminal)", async () => {
    state.client.redispatchOrder.mockRejectedValue(
      new ApiClientError({
        statusCode: 409,
        code: "STALE_REDISPATCH_EVENT",
        message: "Order has already advanced past this assignment.",
        retryable: false,
        rawBody: "{}",
      }),
    );
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
      />,
    );
    fireEvent.click(toggleFor("redispatch"));
    await act(async () => {
      fireEvent.click(submitFor("redispatch"));
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "Order has already advanced past this assignment.",
    );
  });

  it("disables a write action the server reports as not currently allowed", () => {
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
      />,
    );
    expect((toggleFor("redispatch") as HTMLButtonElement).disabled).toBe(true);
  });

  it("auto-expands the action named by the deep-link action query param", () => {
    render(
      <OwnedOrderWriteActions
        orderId={ORDER_ID}
        actions={actionList()}
        locale="en"
        focusAction="fare_override"
      />,
    );
    expect(
      getContainer("fare_override").querySelector(
        "[data-drt-write-action-amount]",
      ),
    ).toBeTruthy();
    expect(
      getContainer("cancel").querySelector("[data-drt-write-action-reason]"),
    ).toBeNull();
  });
});

describe("OPS-DISPATCH-BOARD-WRITE-ACTIONS-20261209 /dispatch/orders/{id} deep link", () => {
  it("resolves the packages/contracts ui-runtime deep link shape to the real detail route, preserving the query string", async () => {
    const response = await dispatchOrderDeepLink(
      new NextRequest(
        "https://ops.example.test/dispatch/orders/order-deep-link-001?action=cancel",
      ),
      { params: Promise.resolve({ orderId: "order-deep-link-001" }) },
    );
    expect(response.status).toBe(307);
    expect(new URL(response.headers.get("location")!).pathname).toBe(
      "/dispatch/order-deep-link-001",
    );
    expect(new URL(response.headers.get("location")!).search).toBe(
      "?action=cancel",
    );
  });

  it("redirects to the bare detail route when no query string is present", async () => {
    const response = await dispatchOrderDeepLink(
      new NextRequest(
        "https://ops.example.test/dispatch/orders/order-deep-link-002",
      ),
      { params: Promise.resolve({ orderId: "order-deep-link-002" }) },
    );
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/dispatch/order-deep-link-002");
    expect(location.search).toBe("");
  });
});
