import type { Page, Response } from "@playwright/test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDriverBearerClient } from "@drts/api-client";
import {
  observeSharedOrderDriverTasks as currentObserver,
  sharedOrderDriverSession,
} from "../e2e/passenger-shared-order-observation";

// Run identical behavioral cases against the published helper via git-show,
// without resetting the worktree or mocking the observer under test.
const observeSharedOrderDriverTasks: typeof currentObserver = process.env
  .SHARED_ORDER_OBSERVER_SOURCE
  ? runInNewContext(
      ts.transpileModule(
        readFileSync(process.env.SHARED_ORDER_OBSERVER_SOURCE, "utf8"),
        {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
          },
        },
      ).outputText + "\nexports;",
      { exports: {}, URL },
    ).observeSharedOrderDriverTasks
  : currentObserver;
afterEach(() => vi.unstubAllGlobals());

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

type Read = Parameters<typeof currentObserver>[4];
const session = {
  driverId: assigned.driverId,
  accessToken: "synthetic-driver-session",
};
const modes = ["ci", "shared"] as const;
const screens = ["jobs", "trip"] as const;
const readFor = (runtime: Read["runtime"], screen: Read["screen"]): Read => ({
  runtime,
  screen,
  session,
});
function target(read: Read) {
  const route = read.screen === "jobs" ? "task-views" : "tasks";
  return read.runtime === "shared"
    ? `https://driver.example/api/review-driver-api/api/driver/${route}`
    : `http://127.0.0.1:3001/api/driver/${route}`;
}
function taskFor(read: Read, status = assigned.status as string) {
  return read.screen === "jobs"
    ? {
        taskId: assigned.taskId,
        orderId: assigned.orderId,
        localStatus: status,
      }
    : { ...assigned, status };
}
function response(body: unknown, read: Read, status = 200, url = target(read)) {
  return {
    status: () => status,
    url: () => url,
    request: () => ({
      method: () => "GET",
      allHeaders: async () => ({
        authorization: `Bearer ${session.accessToken}`,
      }),
    }),
    json: vi.fn(async () => body),
  } as unknown as Response;
}

/** Mock only browser/network I/O. Reject immediately when the supplied traffic
 * contains no matching response; never wait 30 seconds or open a socket.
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

function sourceExpression(
  predicate: (node: ts.Node, source: ts.SourceFile) => boolean,
) {
  const source = ts.createSourceFile(
    "journey.ts",
    readFileSync(
      new URL("../e2e/pax-review-shared-order-demo.spec.ts", import.meta.url),
      "utf8",
    ),
    ts.ScriptTarget.Latest,
    true,
  );
  let found: ts.Node | undefined;
  function visit(node: ts.Node) {
    if (predicate(node, source)) found = node;
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!found) throw new Error("Missing actual journey caller");
  return ts.transpileModule(`(${found.getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

describe.each(modes)("%s Driver navigation/reload observation", (runtime) => {
  describe.each(screens)("%s contract", (screen) => {
    const read = readFor(runtime, screen);
    it.each(["pending_acceptance", "cancelled"])(
      "reads the uniquely assigned task in %s",
      async (status) => {
        const io = browserRead(
          response(
            {
              data: { items: [{ taskId: "old-task" }, taskFor(read, status)] },
            },
            read,
          ),
        );
        await observeSharedOrderDriverTasks(
          io.page,
          base,
          { ...assigned, status: status as typeof assigned.status },
          io.navigate,
          read,
        );
        expect(io.navigate).toHaveBeenCalledOnce();
      },
    );

    it("decodes the actual snake-case wire fields", async () => {
      const item = Object.fromEntries(
        Object.entries(taskFor(read)).map(([key, value]) => [
          key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
          value,
        ]),
      );
      const io = browserRead(response({ data: { items: [item] } }, read));
      await observeSharedOrderDriverTasks(
        io.page,
        base,
        assigned,
        io.navigate,
        read,
      );
    });

    it.each([
      ["missing task", [], "assigned task once"],
      [
        "wrong task",
        [{ ...taskFor(read), taskId: "other" }],
        "assigned task once",
      ],
      ["duplicate task", [taskFor(read), taskFor(read)], "assigned task once"],
      [
        "wrong order",
        [{ ...taskFor(read), orderId: "other" }],
        "orderId mismatch",
      ],
      [
        "missing order",
        [{ ...taskFor(read), orderId: undefined }],
        "orderId mismatch",
      ],
      [
        "foreign driver",
        [{ ...taskFor(read), driverId: "other" }],
        "driverId mismatch",
      ],
      [
        "stale status",
        [taskFor(read, "pending_acceptance")],
        "status mismatch",
      ],
      [
        "missing status",
        [
          {
            taskId: assigned.taskId,
            orderId: assigned.orderId,
            driverId: assigned.driverId,
          },
        ],
        "status mismatch",
      ],
    ])(
      "rejects %s and prevents later assertions",
      async (_name, items, message) => {
        const io = browserRead(response({ data: { items } }, read));
        const later = vi.fn();
        await expect(
          observeSharedOrderDriverTasks(
            io.page,
            base,
            assigned,
            io.navigate,
            read,
          ).then(later),
        ).rejects.toThrow(message as string);
        expect(io.navigate).toHaveBeenCalledOnce();
        expect(later).not.toHaveBeenCalled();
      },
    );

    it.each([
      "https://other.example/api/driver/tasks",
      "http://127.0.0.1:3101/api/driver/tasks",
      "http://127.0.0.1:3002/api/driver/tasks",
      "https://driver.example/api/driver/tasks",
      `${target(read)}/c-task/order`,
      `${target(read)}?driverId=other`,
      target({ ...read, screen: screen === "jobs" ? "trip" : "jobs" }),
      target({ ...read, runtime: runtime === "ci" ? "shared" : "ci" }),
    ])("rejects wrong origin/route/query %s", async (url) => {
      const io = browserRead(
        response({ data: { items: [taskFor(read)] } }, read, 200, url),
      );
      await expect(
        observeSharedOrderDriverTasks(
          io.page,
          base,
          assigned,
          io.navigate,
          read,
        ),
      ).rejects.toThrow("No matching browser response");
    });

    it("ignores unrelated and non-GET traffic before the real read", async () => {
      const post = response({}, read);
      post.request = () =>
        ({ method: () => "POST" }) as ReturnType<Response["request"]>;
      const io = browserRead(
        response({ data: { items: [taskFor(read)] } }, read),
        [response({}, read, 200, "https://other.example/unrelated"), post],
      );
      await observeSharedOrderDriverTasks(
        io.page,
        base,
        assigned,
        io.navigate,
        read,
      );
    });

    it.each([
      {},
      { authorization: "Bearer foreign-session" },
      { authorization: `Bearer ${session.accessToken}`, "x-actor-id": "other" },
    ])(
      "rejects a foreign/missing request actor without exposing credentials",
      async (headers) => {
        const result = response({}, read);
        result.request = () =>
          ({
            method: () => "GET",
            allHeaders: async () => headers,
          }) as ReturnType<Response["request"]>;
        const io = browserRead(result);
        await expect(
          observeSharedOrderDriverTasks(
            io.page,
            base,
            assigned,
            io.navigate,
            read,
          ),
        ).rejects.toThrow(/^Driver task readback request identity mismatch$/);
        expect(result.json).not.toHaveBeenCalled();
      },
    );

    it("rejects a registration session for another driver before navigation", async () => {
      const io = browserRead(response({}, read));
      await expect(
        observeSharedOrderDriverTasks(io.page, base, assigned, io.navigate, {
          ...read,
          session: { ...session, driverId: "other" },
        }),
      ).rejects.toThrow("session identity mismatch");
      expect(io.navigate).not.toHaveBeenCalled();
    });

    it.each([403, 500])(
      "propagates HTTP %s without parsing the body",
      async (status) => {
        const result = response(
          { private: "must not be diagnosed" },
          read,
          status,
        );
        const io = browserRead(result);
        await expect(
          observeSharedOrderDriverTasks(
            io.page,
            base,
            assigned,
            io.navigate,
            read,
          ),
        ).rejects.toThrow(`Driver task readback HTTP ${status}`);
        expect(result.json).not.toHaveBeenCalled();
      },
    );

    it.each([null, {}, { data: {} }, { data: { items: {} } }])(
      "rejects malformed envelope %j",
      async (body) => {
        const io = browserRead(response(body, read));
        await expect(
          observeSharedOrderDriverTasks(
            io.page,
            base,
            assigned,
            io.navigate,
            read,
          ),
        ).rejects.toThrow("no items array");
      },
    );

    it("executes the real C observer call with the real SDK and configured API target", async () => {
      // Actual spec expressions choose screen/runtime/session and perform their
      // actual goto/reload. Only the page and fetch boundary are fixtures.
      const executable = sourceExpression(
        (node, source) =>
          ts.isCallExpression(node) &&
          node.expression.getText(source) === "observeSharedOrderDriverTasks" &&
          node.getText(source).includes(`screen: "${screen}"`),
      );
      const status = screen === "jobs" ? "pending_acceptance" : "cancelled";
      let deliver: (result: Response) => void;
      let match: (result: Response) => boolean;
      const waitForResponse = vi.fn(
        (predicate) =>
          new Promise<Response>((resolve, reject) => {
            match = predicate;
            deliver = (result) =>
              predicate(result)
                ? resolve(result)
                : reject(new Error("SDK request did not match observer"));
          }),
      );
      const sdkBase =
        runtime === "ci"
          ? "http://127.0.0.1:3001"
          : "https://driver.example/api/review-driver-api";
      const client = createDriverBearerClient(sdkBase, session.accessToken);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          const body = { data: { items: [taskFor(read, status)] } };
          const observed = response(body, read, 200, String(url));
          observed.request = () =>
            ({
              method: () => init.method ?? "GET",
              allHeaders: async () =>
                Object.fromEntries(new Headers(init.headers).entries()),
            }) as ReturnType<Response["request"]>;
          expect(match(observed)).toBe(true);
          deliver(observed);
          return new globalThis.Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }),
      );
      const load = () =>
        screen === "jobs"
          ? client.listUnifiedDriverTasks()
          : client.listDriverTasks();
      const driver = {
        waitForResponse,
        goto: vi.fn(load),
        reload: vi.fn(load),
      };
      await runInNewContext(
        executable,
        {
          observeSharedOrderDriverTasks,
          driver,
          DRIVER: runtime === "ci" ? "http://127.0.0.1:3101" : base,
          sharedDev: runtime === "shared",
          cancelledAssignment: { taskId: assigned.taskId },
          cancelled: assigned.orderId,
          cancellationSession: session,
        },
        { timeout: 1000 },
      );
      expect(
        screen === "jobs" ? driver.goto : driver.reload,
      ).toHaveBeenCalledWith(
        ...(screen === "jobs"
          ? [
              runtime === "ci" ? "http://127.0.0.1:3101/jobs" : `${base}/jobs`,
              { timeout: 30_000 },
            ]
          : [{ timeout: 30_000 }]),
      );
      expect(waitForResponse).toHaveBeenCalledWith(expect.any(Function), {
        timeout: 30_000,
      });
    });
  });
});

it("Trip still requires the explicit legacy driver proof", async () => {
  const read = readFor("shared", "trip");
  const io = browserRead(
    response(
      {
        data: {
          items: [
            {
              taskId: assigned.taskId,
              orderId: assigned.orderId,
              status: assigned.status,
            },
          ],
        },
      },
      read,
    ),
  );
  await expect(
    observeSharedOrderDriverTasks(io.page, base, assigned, io.navigate, read),
  ).rejects.toThrow("driverId mismatch");
});

it("reports invalid JSON without exposing the parser's private text", async () => {
  const read = readFor("shared", "jobs");
  const result = response(null, read);
  result.json = vi.fn().mockRejectedValue(new Error("private response text"));
  const io = browserRead(result);
  await expect(
    observeSharedOrderDriverTasks(io.page, base, assigned, io.navigate, read),
  ).rejects.toThrow(/^Driver task readback is not JSON$/);
});

it("propagates navigation failures", async () => {
  const read = readFor("shared", "jobs");
  const io = browserRead(response({}, read));
  const failure = new Error("navigation failed");
  await expect(
    observeSharedOrderDriverTasks(
      io.page,
      base,
      assigned,
      async () => {
        throw failure;
      },
      read,
    ),
  ).rejects.toBe(failure);
});

it("preserves the finite response timeout without retrying navigation", async () => {
  const failure = new Error("Driver readback timed out");
  const page = {
    waitForResponse: vi.fn().mockRejectedValue(failure),
  } as unknown as Pick<Page, "waitForResponse">;
  const navigate = vi.fn(async () => undefined);
  await expect(
    observeSharedOrderDriverTasks(
      page,
      base,
      assigned,
      navigate,
      readFor("shared", "jobs"),
    ),
  ).rejects.toBe(failure);
  expect(navigate).toHaveBeenCalledOnce();
});

it.each(["camel", "snake"])(
  "validates the actual %s registration envelope without inferring an absent identity",
  (style) => {
    const data =
      style === "camel"
        ? { ...session, tokenType: "Bearer" }
        : {
            driver_id: session.driverId,
            access_token: session.accessToken,
            token_type: "Bearer",
          };
    expect(sharedOrderDriverSession({ data }, session.driverId)).toEqual(
      session,
    );
  },
);
it.each([
  null,
  {},
  { data: {} },
  { data: { ...session, driverId: "other", tokenType: "Bearer" } },
  { data: { ...session, accessToken: "", tokenType: "Bearer" } },
  { data: { ...session, tokenType: "Basic" } },
])(
  "rejects missing/foreign registration identity without printing its body",
  (body) => {
    expect(() => sharedOrderDriverSession(body, session.driverId)).toThrow(
      /^Driver registration session identity mismatch$/,
    );
  },
);

it.each([false, true])(
  "the actual UI registration caller binds its returned session, foreign=%s",
  async (foreign) => {
    const executable = sourceExpression(
      (node) =>
        ts.isFunctionDeclaration(node) && node.name?.text === "registerDriver",
    );
    const locator = {
      selectOption: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined),
      fill: vi.fn(async () => undefined),
      count: async () => 0,
      first: () => locator,
    };
    const registrationData = {
      ...session,
      driverId: foreign ? "other" : session.driverId,
      tokenType: "Bearer",
    };
    const invite = {
      status: () => 201,
      json: async () => ({ data: { registrationCode: "synthetic-code" } }),
    };
    const registered = {
      status: () => 201,
      json: async () => ({ data: registrationData }),
    };
    const ops = {
      getByLabel: () => locator,
      getByRole: () => locator,
      waitForResponse: async () => invite,
    };
    const driver = {
      goto: vi.fn(async () => undefined),
      getByLabel: () => locator,
      getByRole: () => locator,
      getByText: () => locator,
      waitForResponse: async () => registered,
    };
    const steps: string[] = [];
    const step = async (name: string, action: () => Promise<unknown>) => {
      steps.push(name);
      return action();
    };
    // Rendering assertions are the external boundary; numeric HTTP checks and
    // the actual registration parser/caller execute normally.
    const uiExpect = (value: unknown) =>
      value !== locator && value !== driver
        ? expect(value)
        : {
            toBeVisible: async () => undefined,
            toHaveCount: async () => undefined,
            toHaveValue: async () => undefined,
            toHaveURL: async () => undefined,
          };
    const camel = sourceExpression(
      (node, source) =>
        ts.isArrowFunction(node) &&
        ts.isVariableDeclaration(node.parent) &&
        node.parent.name.getText(source) === "camel",
    );
    const register = runInNewContext(
      `const camel = ${camel}\n${executable}`,
      { expect: uiExpect, sharedOrderDriverSession },
      { timeout: 1000 },
    ) as (...args: unknown[]) => Promise<unknown>;
    const result = register(ops, driver, base, step, session.driverId);
    if (foreign) {
      await expect(result).rejects.toThrow(
        /^Driver registration session identity mismatch$/,
      );
      expect(steps).not.toContain("Driver open jobs after registration");
    } else {
      await expect(result).resolves.toEqual(session);
      expect(steps).toContain("Driver open jobs after registration");
    }
  },
);
