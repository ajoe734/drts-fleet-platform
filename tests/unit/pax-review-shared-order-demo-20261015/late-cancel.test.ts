import { EventEmitter } from "node:events";
import type { Page, TestInfo } from "@playwright/test";
import { afterEach, expect, it, vi } from "vitest";
import {
  cancelRecoveredOrder,
  cleanupUnfinishedCancel,
  traceSameOrderCancelTraffic,
} from "../../e2e/pax-real-quote-expiry.spec";
import { PAX } from "../../e2e/pax-review-shared-order/additional-journey";
import { trackInterruptedRehearsal } from "../../e2e/pax-review-shared-order/interrupted-rehearsal-finalizer";

// Keep the actual response waiter, authority GET, cleanup and finalizer. Only
// the clock, browser events and external HTTP replies are fixtures.
vi.mock("@playwright/test", async () => ({
  test: vi.fn(),
  expect: (await import("vitest")).expect,
}));
const id = "febc6e69-b81d-4463-b106-215b5ff85750";
const cancel = {
  url: () => PAX + "/api/passenger-app/rides/" + id + "/cancel",
  method: () => "POST",
};
afterEach(() => vi.useRealTimers());

it("53103444823 keeps the 14995 ms failure and observes the late 201 without a second cancel", async () => {
  vi.useFakeTimers();
  const page = new EventEmitter();
  const click = vi.fn(async () => {
    page.emit("request", cancel);
    setTimeout(
      () =>
        page.emit("response", {
          url: cancel.url,
          request: () => cancel,
          status: () => 201,
        }),
      15188,
    );
  });
  const waits: number[] = [];
  const post = vi.fn(async () => ({ status: () => 409 }));
  const get = vi.fn(async () => ({
    status: () => 200,
    json: async () => ({
      data: {
        ride: {
          order: {
            order_id: id,
            status: get.mock.calls.length === 1 ? "reserved" : "cancelled",
          },
        },
      },
    }),
  }));
  const pax = Object.assign(page, {
    url: () => PAX + "/rides/" + id,
    getByRole: () => ({ count: async () => 1, first: () => ({ click }) }),
    getByTestId: () => ({
      textContent: async () => {
        vi.advanceTimersByTime(5);
        return id;
      },
    }),
    waitForEvent: async () => ({
      type: () => "confirm",
      message: () => "確定要取消這趟行程嗎？",
      accept: vi.fn(),
    }),
    waitForResponse: (_: unknown, { timeout }: { timeout: number }) =>
      new Promise((_, reject) => {
        waits.push(timeout);
        setTimeout(
          () => reject(new Error("cancel response deadline")),
          timeout,
        );
      }),
    request: { post, get },
  }) as unknown as Page;
  const info = { attach: vi.fn() };
  const trace = traceSameOrderCancelTraffic(pax, id);
  const attempt = expect(
    cancelRecoveredOrder(pax, id, info, trace),
  ).rejects.toThrow("cancel response deadline");
  await vi.advanceTimersByTimeAsync(15000);
  await attempt;
  expect(waits).toEqual([14995]);
  expect(trace.responseStatus).toBeNull();
  const cleanup = cleanupUnfinishedCancel(pax, id, info, trace);
  await vi.advanceTimersByTimeAsync(1000);
  await expect(cleanup).resolves.toBe("already-cancelled");
  expect(click).toHaveBeenCalledOnce();
  expect(post).not.toHaveBeenCalled();
  expect(trace.responseStatus).toBe(201);
  expect(trace.responseSeenAtMs! - trace.requestSeenAtMs!).toBe(15188);
  expect(get).toHaveBeenCalledTimes(2);
  expect(page.listenerCount("response")).toBe(0);
});

it.each(["wrong order", "reserved", "read failed"])(
  "leaves an attempted cancellation unresolved on %s",
  async (mode) => {
    vi.useFakeTimers();
    const post = vi.fn(async () => ({ status: () => 201 }));
    const get = vi.fn(async () => {
      if (mode === "read failed") throw new Error("transport");
      return {
        status: () => 200,
        json: async () => ({
          data: {
            ride: {
              order: {
                order_id: mode === "wrong order" ? "other" : id,
                status: mode === "reserved" ? "reserved" : "cancelled",
              },
            },
          },
        }),
      };
    });
    const events = Object.assign(new EventEmitter(), {
      request: { post, get },
    });
    const page = events as unknown as Page;
    const trace = traceSameOrderCancelTraffic(page, id);
    events.emit("request", cancel);
    events.emit("requestfailed", cancel);
    const result = cleanupUnfinishedCancel(
      page,
      id,
      { attach: vi.fn() },
      trace,
    ).catch(() => "unresolved");
    await vi.runAllTimersAsync();
    expect(await result).toBe("unresolved");
    expect(post).not.toHaveBeenCalled();
    expect(events.listenerCount("request")).toBe(0);
  },
);

it.each(["closed context", "pending cancel", "already cancelled"])(
  "keeps finalization evidence after %s",
  async (mode) => {
    const events = Object.assign(new EventEmitter(), {
      isClosed: () => mode === "closed context",
      context: () => ({
        setOffline: async () => {
          if (mode === "closed context") throw new Error("disposed");
        },
      }),
    });
    const read = vi.fn(async () => ({
      order: {
        orderId: id,
        status: mode === "already cancelled" ? "cancelled" : "assigned",
      },
    }));
    const ports = { read, cancel: vi.fn() };
    const attach = vi.fn();
    const finish = trackInterruptedRehearsal(
      events as unknown as Page,
      { attach } as unknown as TestInfo,
      PAX,
      ports,
    );
    events.emit("response", {
      url: () => PAX + "/api/passenger-app/rides",
      status: () => 201,
      request: () => ({ method: () => "POST" }),
      json: async () => ({ data: { ride: { order: { order_id: id } } } }),
    });
    if (mode !== "closed context") events.emit("request", cancel);
    await finish();
    expect(ports.cancel).not.toHaveBeenCalled();
    expect(JSON.parse(attach.mock.calls[0]![1].body)).toMatchObject({
      originalJourneyStillFailed: true,
      results: [
        {
          orderId: id,
          outcome:
            mode === "already cancelled" ? "already_terminal" : "unresolved",
        },
      ],
    });
  },
);
