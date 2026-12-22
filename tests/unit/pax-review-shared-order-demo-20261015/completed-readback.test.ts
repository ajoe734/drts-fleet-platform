import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect as vitestExpect, it, vi } from "vitest";

// Exercise the actual readCompletedByOps/opsRead source from the hosted spec
// without importing the Playwright test file (which registers real tests on
// import). Only the browser Page and HTTP transport are fixtures; the GET
// request options, status/body assertions and helper call order are the
// genuine production code.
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

const combined = `(() => {
${findConstText("camel")}
${findFunctionText("opsRead")}
${findFunctionText("readCompletedByOps")}
return { opsRead, readCompletedByOps };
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

function workspace(get: (url: string, options?: unknown) => Promise<unknown>) {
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

it("reads the completed order with a fresh, non-pooled connection", async () => {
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

it("still rejects a non-completed or mismatched readback body", async () => {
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
