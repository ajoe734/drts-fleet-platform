import type { Page, Response } from "@playwright/test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { observeSharedOrderDriverTasks } from "../e2e/passenger-shared-order-observation";

const base = "https://driver.example/review-driver";
const assigned = {
  taskId: "c-task",
  orderId: "c-order",
  driverId: "pax-review-driver-a",
  status: "cancelled" as const,
};

it("retains a full bounded cancellation and history budget at the hosted late C entry", async () => {
  // Execute the real spec's initialization, stopping at the first browser I/O.
  // Strip imports only; no product code, test clock, or journey is simulated.
  // An optional git-show source lets the identical probe test the old SHA.
  const source = readFileSync(
    process.env.SHARED_ORDER_OBSERVATION_SOURCE ??
      new URL("../e2e/pax-review-shared-order-demo.spec.ts", import.meta.url),
    "utf8",
  );
  const parsed = ts.createSourceFile(
    "journey.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const script = ts.createPrinter().printFile(
    ts.factory.updateSourceFile(
      parsed,
      parsed.statements.filter(
        (statement) => !ts.isImportDeclaration(statement),
      ),
    ),
  );
  const compiled = ts.transpileModule(script, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  let timeout = 720_000; // Unchanged shared-order Playwright configuration.
  const cases: Array<{
    name: string;
    execute: (...args: unknown[]) => Promise<unknown>;
  }> = [];
  const hooks: Array<(...args: unknown[]) => Promise<unknown>> = [];
  const register = Object.assign(
    (name: string, execute: (...args: unknown[]) => Promise<unknown>) =>
      cases.push({ name, execute }),
    {
      beforeEach: (hook: (...args: unknown[]) => Promise<unknown>) =>
        hooks.push(hook),
    },
  );
  runInNewContext(
    compiled,
    {
      exports: {},
      process: { env: {} },
      test: register,
      createJourneyProgress: () => ({
        step: async (_name: string, operation: () => Promise<unknown>) =>
          operation(),
      }),
    },
    { timeout: 1000 },
  );
  const boundary = new Error("Stop before browser I/O");
  const info = {
    title: cases[0]!.name,
    outputPath: () => "unused-no-file-written",
    setTimeout: (value: number) => {
      timeout = value;
    },
  };
  for (const hook of hooks) await hook({}, info);
  await expect(
    cases[0]!.execute(
      {
        browser: {
          newContext: async () => {
            throw boundary;
          },
        },
      },
      info,
    ),
  ).rejects.toBe(boundary);
  // Run 46258465484: 12:03:24.920Z -> C at 12:14:39.776Z.
  // Replay only elapsed-budget arithmetic, without advancing any runtime clock.
  const cEntryElapsed =
    Date.parse("2026-11-29T12:14:39.776Z") -
    Date.parse("2026-11-29T12:03:24.920Z");
  expect(timeout - cEntryElapsed).toBeGreaterThanOrEqual(150_000 + 30_000);
  timeout = 720_000;
  for (const hook of hooks) await hook({}, { ...info, title: cases[1]!.name });
  expect(timeout).toBe(720_000); // Wheelchair remains under its original limit.
});

it("the real C phase wrapper retains a finite deadline and propagates a missing-task failure", async () => {
  const source = readFileSync(
    new URL("../e2e/pax-review-shared-order-demo.spec.ts", import.meta.url),
    "utf8",
  );
  const parsed = ts.createSourceFile(
    "journey.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  let wrapper: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(parsed) === "cancellationStep"
    )
      wrapper = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  if (!wrapper) throw new Error("Missing real bounded C phase wrapper");
  const executable = ts.transpileModule(`(${wrapper.getText(parsed)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let phaseTimeout: number | undefined;
  const run = runInNewContext(
    executable,
    {
      step: async (_name: string, action: () => Promise<unknown>) => action(),
      test: {
        step: async (
          _name: string,
          action: () => Promise<unknown>,
          options: { timeout: number },
        ) => {
          phaseTimeout = options.timeout;
          return action();
        },
      },
    },
    { timeout: 1000 },
  ) as (name: string, action: () => Promise<unknown>) => Promise<unknown>;
  const failure = new Error("Same cancelled task is not visible");
  const history = vi.fn();
  await expect(
    run("C", async () => {
      throw failure;
    }).then(history),
  ).rejects.toBe(failure);
  expect(phaseTimeout).toBeGreaterThan(0);
  expect(phaseTimeout).toBeLessThanOrEqual(150_000);
  expect(history).not.toHaveBeenCalled();
});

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
      response({}, 200, "/unrelated/api/driver/tasks"),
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
