import { channel } from "node:diagnostics_channel";
import type { Page, TestInfo } from "@playwright/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDispatchInOrdinaryWorkspace } from "../../e2e/pax-review-shared-order/ordinary-ops-dispatch";

const origin = "https://private-ops.example";
const orderId = "private-order";
const order = { order_id: orderId, order_no: "private-number" };
const job = {
  order_id: orderId,
  dispatch_job_id: "2edce3c7-15e6-4382-a682-d9782e03a25c",
};
const reply = (data: unknown, status = 200) => ({
  status: (): number => status,
  json: async () => ({ data }),
});
const tasks = reply({ items: [job] });
const reset = () =>
  new Error(
    "apiRequestContext.get: read ECONNRESET\nCall log:\nGET private-url\nAuthorization: private-token",
  );

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function events() {
  return vi.mocked(console.log).mock.calls.map(([tag, body]) => {
    expect(tag).toBe("[ordinary-ops-readback]");
    expect(body).not.toContain("private");
    return JSON.parse(body);
  });
}

// Substitute the browser and HTTP boundary only. The real helper, response
// predicate, Playwright matchers and order/job assertions run in Vitest.
function workspace(...reads: (ReturnType<typeof reply> | Error)[]) {
  const get = vi.fn<
    (
      ...args: Parameters<Page["request"]["get"]>
    ) => Promise<ReturnType<typeof reply>>
  >(async (url) => {
    const read = reads.shift();
    if (!read) throw new Error("Unexpected GET " + url);
    if (read instanceof Error) throw read;
    return read;
  });
  const post = {
    url: () => `${origin}/control-plane-proxy/orders/${orderId}/dispatch`,
    status: () => 201,
    request: () => ({
      method: () => "POST",
      postDataJSON: () => ({ mode: "auto" }),
      allHeaders: async () => ({
        "idempotency-key": "private-key",
        "x-idempotency-key": "private-key",
      }),
    }),
  };
  let match: (response: typeof post) => boolean;
  const click = vi.fn(async () => {
    expect(match(post)).toBe(true);
  });
  class Locator {
    first() {
      return this;
    }
    click = click;
    async _expect() {
      return { matches: true };
    }
  }
  const ops = {
    request: { get },
    goto: async () => reply(null),
    locator: () => new Locator(),
    getByText: () => new Locator(),
    screenshot: async () => Buffer.alloc(0),
    waitForResponse: async (predicate: typeof match) => {
      match = predicate;
      return post;
    },
  } as unknown as Page;
  const info = { attach: vi.fn() } as unknown as TestInfo;
  return {
    run: () => createDispatchInOrdinaryWorkspace(ops, origin, orderId, info),
    click,
    get,
  };
}

it("records each GET and the same-order result after one create click", async () => {
  const list = reply({ items: [{ ...job, order_id: "other-order" }, job] });
  const w = workspace(reply(order), list, reply(order));
  await expect(w.run()).resolves.toMatchObject({
    orderId,
    dispatchJobId: job.dispatch_job_id,
    actualCreatedJobsForThisOrder: 1,
  });
  expect(w.click).toHaveBeenCalledTimes(1);
  const orderURL = `${origin}/control-plane-proxy/orders/${orderId}`;
  expect(w.get.mock.calls.map(([url]) => url)).toEqual([
    orderURL,
    `${origin}/control-plane-proxy/dispatch/tasks`,
    orderURL,
  ]);
  const ids = w.get.mock.calls.map(([, options]) => {
    expect(options).toEqual({
      maxRetries: 0,
      headers: { connection: "close", "x-request-id": expect.any(String) },
    });
    return options?.headers?.["x-request-id"];
  });
  expect(new Set(ids).size).toBe(3);
  const reads = events();
  expect(reads).toEqual(
    ["order-before", "dispatch-tasks", "order-after"].map((stage) => ({
      stage,
      dispatch: expect.any(Number),
      attempt: 1,
      elapsedMs: expect.any(Number),
      sincePreviousReadMs: stage === "order-before" ? null : expect.any(Number),
      reusedSocket: null,
      status: 200,
      code: null,
    })),
  );
  expect(new Set(reads.map((event) => event.dispatch)).size).toBe(1);
});

it("attributes socket reuse to the matching GET even when parallel reads reset", async () => {
  const starts = channel("http.client.request.start");
  const subscribedBefore = starts.hasSubscribers;
  const a = workspace();
  const b = workspace();
  const ids: string[] = [];
  for (const [w, reusedSocket] of [
    [a, true],
    [b, false],
  ] as const) {
    w.get
      .mockResolvedValueOnce(reply(order))
      .mockImplementationOnce(async (_, options) => {
        const id = options?.headers?.["x-request-id"];
        if (id) ids.push(id);
        // Both GETs are in flight when the transport reports their sockets.
        await Promise.resolve();
        starts.publish({
          request: {
            getHeader: (name: string) =>
              name === "x-request-id" ? id : undefined,
            reusedSocket,
          },
        });
        throw reset();
      });
  }
  await Promise.all(
    [a, b].map(async (w) => {
      const failure = await w.run().catch((error: Error) => error);
      if (!(failure instanceof Error))
        throw new Error("expected readback failure");
      expect(JSON.parse(failure.message)).toMatchObject({
        stage: "dispatch-tasks",
        status: null,
        code: "ECONNRESET",
        reusedSocket: w === a,
        sincePreviousReadMs: expect.any(Number),
      });
      expect(w.click).toHaveBeenCalledTimes(1);
      expect(w.get).toHaveBeenCalledTimes(2);
    }),
  );
  expect(new Set(ids).size).toBe(2);
  expect(starts.hasSubscribers).toBe(subscribedBefore);
  const output = JSON.stringify(events());
  for (const id of ids) expect(output).not.toContain(id);
});

it.each([
  ["order-before", [], 0],
  ["dispatch-tasks", [reply(order)], 1],
  ["order-after", [reply(order), tasks], 1],
] as const)(
  "stops at the first reset on %s without replaying the command",
  async (stage, prior, clicks) => {
    const w = workspace(...prior, reset(), reset());
    const failure = await w.run().catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain("ECONNRESET");
    expect(String(failure)).not.toContain("private");
    expect(w.click).toHaveBeenCalledTimes(clicks);
    expect(w.get).toHaveBeenCalledTimes(prior.length + 1);
    expect(events().at(-1)).toMatchObject({
      stage,
      code: "ECONNRESET",
      attempt: 1,
      status: null,
    });
  },
);

it("keeps both failures distinct if another parallel dispatch also resets", async () => {
  const a = workspace(reply(order), reset());
  const b = workspace(
    reply(order),
    tasks,
    Object.assign(new Error("private"), { code: "ECONNRESET" }),
  );
  await Promise.all(
    [a, b].map(async (w) => {
      await expect(w.run()).rejects.toThrow("ECONNRESET");
      expect(w.click).toHaveBeenCalledTimes(1);
    }),
  );
  const failures = events().filter((event) => event.code === "ECONNRESET");
  expect(failures.map((event) => event.stage).sort()).toEqual([
    "dispatch-tasks",
    "order-after",
  ]);
  expect(failures[0].dispatch).not.toBe(failures[1].dispatch);
});

it.each([
  [
    Object.assign(new Error("private"), { code: "ECONNREFUSED" }),
    "ECONNREFUSED",
  ],
  [
    Object.assign(new Error("private\nCall log: ECONNRESET"), {
      code: "private",
    }),
    "TRANSPORT_ERROR",
  ],
  [reply(null, 503), "HTTP_503"],
  [
    new Error("apiRequestContext.get: connect ECONNREFUSED private-address"),
    "ECONNREFUSED",
  ],
  [new Error("private", { cause: { code: "ETIMEDOUT" } }), "ETIMEDOUT"],
  [
    new Error("apiRequestContext.get: Request context disposed."),
    "CONTEXT_CLOSED",
  ],
  [
    new Error(
      "apiRequestContext.get: Target page, context or browser has been closed",
    ),
    "CONTEXT_CLOSED",
  ],
  [
    {
      status: (): number => 200,
      json: async () => {
        throw new SyntaxError("private-body");
      },
    },
    "INVALID_JSON",
  ],
] as const)(
  "fails immediately on a non-reset read error (%#)",
  async (error, code) => {
    const w = workspace(reply(order), error, tasks);
    const failure = await w.run().catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).not.toContain("private");
    expect(w.click).toHaveBeenCalledTimes(1);
    expect(w.get).toHaveBeenCalledTimes(2);
    expect(events().at(-1)).toMatchObject({
      stage: "dispatch-tasks",
      code,
      attempt: 1,
    });
  },
);

it("does not replay a failed create click or read any post-dispatch data", async () => {
  const w = workspace(reply(order), tasks);
  w.click.mockRejectedValueOnce(reset());
  await expect(w.run()).rejects.toThrow("ECONNRESET");
  expect(w.click).toHaveBeenCalledTimes(1);
  expect(w.get).toHaveBeenCalledTimes(1);
});

it.each([
  [reply({ items: [] }), reply(order)],
  [reply({ items: [{ ...job, order_id: "other-order" }] }), reply(order)],
  [reply({ items: [job, job] }), reply(order)],
  [tasks, reply({ ...order, order_id: "different" })],
  [tasks, reply({ ...order, order_no: "changed" })],
])(
  "rejects missing or duplicate jobs and changed order identity (%#)",
  async (list, after) => {
    const w = workspace(reply(order), list, after);
    await expect(w.run()).rejects.toThrow();
    expect(w.click).toHaveBeenCalledTimes(1);
  },
);
