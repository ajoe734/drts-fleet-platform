import { readFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { channel } from "node:diagnostics_channel";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect as vitestExpect, it, vi } from "vitest";

// Exercise the actual readCompletedByOps/opsRead/opsRequest source from the
// hosted spec without importing the Playwright test file (which registers
// real tests on import). Only the browser Page and, for the mock-only cases,
// the HTTP transport are fixtures; the GET request options, status/body
// assertions and helper call order are the genuine production code.
const specPath = "tests/e2e/pax-review-shared-order-demo.spec.ts";
const source = readFileSync(specPath, "utf8");
const ast = ts.createSourceFile(specPath, source, ts.ScriptTarget.Latest, true);

function findFunctionText(name: string): string {
  const decl = ast.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  if (!decl) throw new Error(`Missing ${name} in ${specPath}`);
  return decl.getText(ast);
}

function findConstText(name: string): string {
  const decl = ast.statements.find(
    (node): node is ts.VariableStatement =>
      ts.isVariableStatement(node) &&
      node.declarationList.declarations[0]?.name.getText(ast) === name,
  );
  if (!decl) throw new Error(`Missing const ${name} in ${specPath}`);
  return decl.getText(ast);
}

// The fix is only load-bearing if *every* Ops control-plane-proxy GET in the
// hosted spec actually goes through opsRequest (so none of them can leave a
// socket pooled for a later, unrelated read to inherit, per the real-socket
// tests below). opsRequest's own `ops.request.get` call is the one exempt
// call site; walk the rest of the file looking for a raw one.
function findRawOpsRequestGetCalls(): ts.CallExpression[] {
  const opsRequestDecl = ast.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === "opsRequest",
  );
  if (!opsRequestDecl) throw new Error(`Missing opsRequest in ${specPath}`);
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (node === opsRequestDecl) return;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "get" &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.name.text === "request" &&
      node.expression.expression.expression.getText(ast) === "ops"
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return found;
}

it("routes every Ops control-plane-proxy GET through opsRequest", () => {
  const calls = findRawOpsRequestGetCalls();
  if (calls.length > 0) {
    const locations = calls
      .map(
        (call) =>
          ast.getLineAndCharacterOfPosition(call.getStart(ast)).line + 1,
      )
      .join(", ");
    throw new Error(
      `Found ${calls.length} ops.request.get call(s) bypassing opsRequest at line(s) ${locations}; ` +
        "each one can leave a socket pooled for a later read to inherit.",
    );
  }
});

const combined = `(() => {
${findConstText("camel")}
${findFunctionText("opsRequest")}
${findFunctionText("opsRead")}
${findFunctionText("readCompletedByOps")}
return { opsRequest, opsRead, readCompletedByOps };
})()`;
const executable = ts.transpileModule(combined, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
  },
}).outputText;

// expect(locator).toHaveText(...) is Playwright's web-first assertion. The
// fixture locators below are not real Locators, so only that one matcher is
// reimplemented; toBe/toMatchObject proxy straight to vitest's real expect.
function expectShim(actual: any) {
  if (actual && actual.__fakeLocator) {
    return {
      toHaveText: async (text: string) => {
        const got = await actual.text();
        vitestExpect(got).toBe(text);
      },
    };
  }
  return vitestExpect(actual);
}

const orderId = "a407507d-ddc1-44fd-9609-05925d9aa70c";
const OPS = "http://127.0.0.1:3202";
const orderUrl = `${OPS}/control-plane-proxy/orders/${orderId}`;

// Shared between the mock `get` fixtures below and realGet (which drives the
// real Playwright keep-alive agent further down) so both sides of every
// `workspace(...)` call agree on the GET options shape opsRequest sends.
type OpsGetOptions = { headers?: Record<string, string>; maxRetries?: number };

function workspace(
  get: (url: string, options?: OpsGetOptions) => Promise<unknown>,
) {
  const fills: unknown[] = [];
  const clicks: string[] = [];
  const ops = {
    getByLabel: (label: string) => {
      vitestExpect(label).toBe("訂單 UUID");
      return { fill: async (value: string) => fills.push(value) };
    },
    getByRole: (_role: string, options: { name: string }) => ({
      click: async () => clicks.push(options.name),
    }),
    getByTestId: (testId: string) => ({
      __fakeLocator: true,
      text: async () =>
        testId === "ops-review-order-id" ? orderId : "completed",
    }),
    request: { get },
  };
  return { ops, fills, clicks };
}

const reset = () =>
  Object.assign(new Error("apiRequestContext.get: read ECONNRESET"), {
    code: "ECONNRESET",
  });

it("sends a fresh, non-pooled connection request for the completed readback", async () => {
  const get = vi.fn(async (url: string, options?: any) => {
    vitestExpect(url).toBe(orderUrl);
    vitestExpect(options).toEqual({
      headers: { connection: "close" },
      maxRetries: 0,
    });
    return {
      status: () => 200,
      json: async () => ({
        data: { order_id: orderId, status: "completed" },
      }),
    };
  });
  const { ops, fills, clicks } = workspace(get);
  const { readCompletedByOps } = runInNewContext(executable, {
    expect: expectShim,
    OPS,
    console,
  });
  await readCompletedByOps(ops, orderId);
  vitestExpect(fills).toEqual([orderId]);
  vitestExpect(clicks).toEqual(["讀回同單"]);
  vitestExpect(get).toHaveBeenCalledTimes(1);
});

it("does not retry or replace the real failure when the socket still resets", async () => {
  const get = vi.fn(async () => {
    throw reset();
  });
  const { ops } = workspace(get);
  const { readCompletedByOps } = runInNewContext(executable, {
    expect: expectShim,
    OPS,
    console,
  });
  await vitestExpect(readCompletedByOps(ops, orderId)).rejects.toThrow(
    "ECONNRESET",
  );
  vitestExpect(get).toHaveBeenCalledTimes(1);
});

it("rejects a readback that comes back for a different status than completed", async () => {
  const get = vi.fn(async () => ({
    status: () => 200,
    json: async () => ({
      data: { order_id: orderId, status: "assigned" },
    }),
  }));
  const { ops } = workspace(get);
  const { readCompletedByOps } = runInNewContext(executable, {
    expect: expectShim,
    OPS,
    console,
  });
  await vitestExpect(readCompletedByOps(ops, orderId)).rejects.toThrow();
});

it("rejects a readback whose HTTP status is not 200 even with a completed body", async () => {
  const get = vi.fn(async () => ({
    status: () => 503,
    json: async () => ({
      data: { order_id: orderId, status: "completed" },
    }),
  }));
  const { ops } = workspace(get);
  const { readCompletedByOps } = runInNewContext(executable, {
    expect: expectShim,
    OPS,
    console,
  });
  await vitestExpect(readCompletedByOps(ops, orderId)).rejects.toThrow();
});

it("rejects a readback whose completed body names a different order than the one read back", async () => {
  const otherOrderId = "b7a1c9f0-2e3d-4a5b-8c6d-1f2e3a4b5c6d";
  const get = vi.fn(async () => ({
    status: () => 200,
    json: async () => ({
      // Status matches "completed" -- only the mismatched order_id should
      // make this reject, so a reviewer removing the orderId comparison in
      // readCompletedByOps turns this red instead of it passing for an
      // unrelated reason.
      data: { order_id: otherOrderId, status: "completed" },
    }),
  }));
  const { ops } = workspace(get);
  const { readCompletedByOps } = runInNewContext(executable, {
    expect: expectShim,
    OPS,
    console,
  });
  await vitestExpect(readCompletedByOps(ops, orderId)).rejects.toThrow();
});

// Everything below drives the real Node keep-alive agent that Playwright's
// APIRequestContext uses internally (same singleton, resolved the same way
// `playwright` itself resolves it -- no deep pnpm-store path is hardcoded),
// against a real throwaway local HTTP server. This reproduces a socket-pool
// reuse mechanism that explains the readCompletedByOps GET ECONNRESET
// failures (runs 50886658585, 50914340974): the shared agent's free-socket
// pool is keyed by host:port, and a `connection: close` header on a request
// only stops *that* request's own socket from being pooled afterward -- it
// does nothing to stop the *same* request from being handed an
// already-pooled socket left behind by an earlier, unrelated same-origin
// GET. The historical job logs captured the GET's own read ECONNRESET but
// not the failing request's reusedSocket flag, so this demonstrates a
// mechanism consistent with those failures rather than a confirmed replay
// of them. Only ensuring every same-origin GET closes its own connection
// (never leaving one behind) removes the hazard.
const testPkgDir = dirname(require.resolve("@playwright/test/package.json"));
const pwPkg = require.resolve("playwright/package.json", {
  paths: [testPkgDir],
});
const pwDir = dirname(pwPkg);
const happyEyeballsPath = join(
  pwDir,
  "..",
  "playwright-core",
  "lib",
  "server",
  "utils",
  "happyEyeballs.js",
);
const { httpHappyEyeballsAgent: sharedAgent } = createRequire(__filename)(
  happyEyeballsPath,
) as {
  httpHappyEyeballsAgent: http.Agent;
};

function realGet(
  url: string,
  options?: OpsGetOptions,
): Promise<{ status: () => number; json: () => Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { agent: sharedAgent, headers: options?.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: () => res.statusCode ?? 0,
            json: async () =>
              JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        });
      },
    );
    req.on("error", (error: NodeJS.ErrnoException) => {
      reject(
        Object.assign(
          new Error(
            `apiRequestContext.get: read ${error.code ?? error.message}`,
          ),
          { code: error.code },
        ),
      );
    });
    req.end();
  });
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    key: `127.0.0.1:${port}:`,
  };
}

it("releases the real connection after an Ops GET instead of leaving it pooled", async () => {
  const { server, origin, key } = await startServer((_req, res) => {
    res.end(JSON.stringify({ data: { location_freshness: "fresh" } }));
  });
  try {
    const { ops } = workspace(realGet);
    const { opsRequest } = runInNewContext(executable, {
      expect: expectShim,
      OPS: origin,
      console,
    });
    await opsRequest(
      ops,
      "/control-plane-proxy/driver/tracking-status?driverId=pax-review-driver-a",
    );
    await new Promise((resolve) => setImmediate(resolve));
    vitestExpect(sharedAgent.freeSockets[key]?.length ?? 0).toBe(0);
  } finally {
    server.close();
  }
});

it("reads the completed order over a fresh connection after an earlier real same-origin read", async () => {
  const { server, origin } = await startServer((req, res) => {
    if (req.url?.startsWith("/control-plane-proxy/driver/tracking-status")) {
      res.end(JSON.stringify({ data: { location_freshness: "fresh" } }));
      return;
    }
    res.end(
      JSON.stringify({ data: { order_id: orderId, status: "completed" } }),
    );
  });
  try {
    const { ops } = workspace(realGet);
    const { opsRequest, readCompletedByOps } = runInNewContext(executable, {
      expect: expectShim,
      OPS: origin,
      console,
    });
    // Stand in for the payment/rating polls and tracking-status reads that
    // precede the real readCompletedByOps call in the hosted journey.
    await opsRequest(
      ops,
      "/control-plane-proxy/driver/tracking-status?driverId=pax-review-driver-a",
    );
    await readCompletedByOps(ops, orderId);
  } finally {
    server.close();
  }
});

it("still fails fast, without retrying, if a prior read skipped opsRequest and left a now-stale socket pooled", async () => {
  const serverSockets: Socket[] = [];
  const { server, origin, key } = await startServer((_req, res) => {
    res.end(
      JSON.stringify({ data: { order_id: orderId, status: "completed" } }),
    );
  });
  server.on("connection", (socket) => serverSockets.push(socket));
  try {
    // Stand in for a same-origin GET that -- unlike every real
    // pax-review-shared-order-demo.spec.ts call site -- does not go through
    // opsRequest and so does not close its own connection. This models a
    // precondition consistent with the ECONNRESET runs (50886658585,
    // 50914340974); those historical job logs record the GET's own read
    // ECONNRESET but not the failing request's reusedSocket flag, so this is
    // a reproduction of a mechanism that explains them, not a replay of the
    // historical sockets themselves.
    await realGet(`${origin}/control-plane-proxy/driver/tracking-status`, {});
    await new Promise((resolve) => setImmediate(resolve));
    const pooled = sharedAgent.freeSockets[key];
    vitestExpect(pooled?.length).toBe(1);
    const staleSocket = pooled?.[0];
    if (!staleSocket) throw new Error("expected a pooled stale socket");
    vitestExpect(serverSockets.length).toBe(1);

    const starts = channel("http.client.request.start");
    let reusedTheStaleSocket = false;
    const observe = (event: unknown) => {
      const { request } = event as { request: http.ClientRequest };
      reusedTheStaleSocket =
        request.reusedSocket === true &&
        (request.socket as unknown) === staleSocket;
    };
    starts.subscribe(observe);
    const get = vi.fn(realGet);
    try {
      // Kill the server's side of that pooled connection with a TCP RST,
      // then immediately (no awaited macrotask in between) run the readback
      // through the same stale socket. The Playwright Agent only evicts a
      // dead free socket once the event loop actually polls for the
      // incoming RST notification; every step between here and the real
      // `http.request()` call inside readCompletedByOps is a plain resolved
      // -promise microtask (the fake UI fixture), so none of them give that
      // notification a chance to arrive first. That keeps the reuse -- the
      // actual bug precondition -- deterministic instead of racing an
      // unbounded `server.close()` teardown against it, which could let the
      // Agent notice and open a fresh connection instead (observed on CI as
      // a spurious ECONNREFUSED rather than the real ECONNRESET).
      serverSockets[0]!.resetAndDestroy();
      const { ops } = workspace(get);
      const { readCompletedByOps } = runInNewContext(executable, {
        expect: expectShim,
        OPS: origin,
        console,
      });
      await vitestExpect(readCompletedByOps(ops, orderId)).rejects.toThrow(
        "ECONNRESET",
      );
    } finally {
      starts.unsubscribe(observe);
    }
    vitestExpect(reusedTheStaleSocket).toBe(true);
    vitestExpect(get).toHaveBeenCalledTimes(1);
  } finally {
    server.close();
  }
});
