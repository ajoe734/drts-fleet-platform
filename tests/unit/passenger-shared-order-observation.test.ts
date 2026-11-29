import type { Page, Response } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import { observeSharedOrderDriverTasks } from "../e2e/passenger-shared-order-observation";

const base = "https://driver.example/review-driver";
const assigned = {
  taskId: "c-task",
  orderId: "c-order",
  driverId: "pax-review-driver-a",
  status: "cancelled" as const,
};

function response(body: unknown, status = 200, path = "/api/driver/tasks") {
  return {
    status: () => status,
    url: () => `https://driver.example${path}`,
    request: () => ({ method: () => "GET" }),
    json: vi.fn(async () => body),
  } as unknown as Response;
}

/** Mock only browser/network I/O. The real observer selects and validates the
 * response, including same-task/order/driver custody after cancellation.
 */
function browserRead(result: Response, preceding: Response[] = []) {
  let deliver: () => void;
  const waitForResponse = vi.fn(
    (predicate: (candidate: Response) => boolean) =>
      new Promise<Response>((resolve, reject) => {
        deliver = () => {
          const matched = [...preceding, result].find(predicate);
          if (matched) resolve(matched);
          else reject(new Error("No matching browser response"));
        };
      }),
  );
  const navigate = vi.fn(async () => deliver());
  return {
    page: { waitForResponse } as unknown as Pick<Page, "waitForResponse">,
    navigate,
  };
}

describe("shared-order Driver navigation/reload observation", () => {
  it.each(["pending_acceptance", "cancelled"] as const)(
    "reads the assigned task in %s, alongside unrelated historical tasks",
    async (status) => {
      const expected = { ...assigned, status };
      const io = browserRead(
        response({ data: { items: [{ taskId: "old-task" }, expected] } }),
      );
      await observeSharedOrderDriverTasks(io.page, base, expected, io.navigate);
      expect(io.navigate).toHaveBeenCalledOnce();
    },
  );

  it("reads the actual mounted BFF snake-case response", async () => {
    const io = browserRead(
      response(
        {
          data: {
            items: [
              {
                task_id: assigned.taskId,
                order_id: assigned.orderId,
                driver_id: assigned.driverId,
                status: assigned.status,
              },
            ],
          },
        },
        200,
        "/api/review-driver-api/api/driver/tasks",
      ),
    );
    await observeSharedOrderDriverTasks(io.page, base, assigned, io.navigate);
  });

  it("ignores another service, task-order reads, and non-GET traffic", async () => {
    const foreign = response({});
    foreign.url = () => "https://other.example/api/driver/tasks";
    const post = response({});
    post.request = () =>
      ({ method: () => "POST" }) as ReturnType<Response["request"]>;
    const io = browserRead(response({ data: { items: [assigned] } }), [
      foreign,
      response({}, 200, "/api/driver/tasks/c-task/order"),
      post,
    ]);
    await observeSharedOrderDriverTasks(io.page, base, assigned, io.navigate);
  });

  it.each([
    ["missing cancelled task", [], "assigned task once"],
    ["wrong task", [{ ...assigned, taskId: "other" }], "assigned task once"],
    ["duplicate task", [assigned, assigned], "assigned task once"],
    ["wrong order", [{ ...assigned, orderId: "other" }], "orderId mismatch"],
    ["wrong driver", [{ ...assigned, driverId: "other" }], "driverId mismatch"],
    [
      "stale state",
      [{ ...assigned, status: "pending_acceptance" }],
      "status mismatch",
    ],
  ])(
    "fails closed for %s without retrying or running later assertions",
    async (_name, items, message) => {
      const io = browserRead(response({ data: { items } }));
      const laterAssertions = vi.fn();
      await expect(
        observeSharedOrderDriverTasks(
          io.page,
          base,
          assigned,
          io.navigate,
        ).then(laterAssertions),
      ).rejects.toThrow(message as string);
      expect(io.navigate).toHaveBeenCalledOnce();
      expect(laterAssertions).not.toHaveBeenCalled();
    },
  );

  it.each([403, 500])(
    "propagates HTTP %s without parsing its body",
    async (status) => {
      const result = response(
        { private: "must not appear in diagnostics" },
        status,
      );
      const io = browserRead(result);
      await expect(
        observeSharedOrderDriverTasks(io.page, base, assigned, io.navigate),
      ).rejects.toThrow(`Driver task readback HTTP ${status}`);
      expect(result.json).not.toHaveBeenCalled();
    },
  );

  it.each([null, {}, { data: {} }, { data: { items: {} } }])(
    "rejects a malformed response %j",
    async (body) => {
      const io = browserRead(response(body));
      await expect(
        observeSharedOrderDriverTasks(io.page, base, assigned, io.navigate),
      ).rejects.toThrow("no items array");
    },
  );

  it("reports invalid JSON without including the parser's private text", async () => {
    const result = response(null);
    result.json = vi.fn().mockRejectedValue(new Error("private response text"));
    const io = browserRead(result);
    await expect(
      observeSharedOrderDriverTasks(io.page, base, assigned, io.navigate),
    ).rejects.toThrow(/^Driver task readback is not JSON$/);
  });

  it("preserves navigation failure even when the response also fails", async () => {
    const failure = new Error("navigation failed");
    const page = {
      waitForResponse: vi.fn().mockRejectedValue(failure),
    } as unknown as Pick<Page, "waitForResponse">;
    await expect(
      observeSharedOrderDriverTasks(page, base, assigned, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });

  it("preserves the finite response timeout failure without retrying navigation", async () => {
    const failure = new Error("Driver readback timed out");
    const page = {
      waitForResponse: vi.fn().mockRejectedValue(failure),
    } as unknown as Pick<Page, "waitForResponse">;
    const navigate = vi.fn(async () => undefined);
    await expect(
      observeSharedOrderDriverTasks(page, base, assigned, navigate),
    ).rejects.toBe(failure);
    expect(navigate).toHaveBeenCalledOnce();
    expect(page.waitForResponse).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 30_000,
    });
  });
});
