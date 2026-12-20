import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  analyzeFactoryCallers,
  analyzeIndexedFactories,
  readSourceIndex,
} from "./factory-callers";

// R03 §8. Rerun this file on the integration SHA before the parent task
// VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211 decides which factories
// to retain and which test coverage to move to VoiceDomainToolPorts.executeToolCall.
it("reports the current Git index and resolves the real DBQA invocation", () => {
  const index = readSourceIndex();
  const report = analyzeIndexedFactories(index);
  console.log(JSON.stringify(report));
  expect(report.sha).toMatch(/^[0-9a-f]{40}$/);
  expect(new Set(report.factories.map((row) => row.name)).size).toBe(14);
  expect(new Set(report.factories.map((row) => row.definitionFile)).size).toBe(
    9,
  );

  // Check the reported coordinates against the actual declarations. A later
  // deletion must remain visible in the report without breaking this test.
  for (const row of report.factories) {
    const text = index.sources.get(row.definitionFile) ?? "";
    const source = ts.createSourceFile(
      row.definitionFile,
      text,
      ts.ScriptTarget.ES2022,
    );
    const declaration = source.statements.find(
      (statement) =>
        ts.isFunctionDeclaration(statement) &&
        statement.name?.text === row.name &&
        statement.modifiers?.some(
          (m) => m.kind === ts.SyntaxKind.ExportKeyword,
        ),
    );
    if (declaration) {
      const line =
        source.getLineAndCharacterOfPosition(declaration.getStart(source))
          .line + 1;
      expect(row.definitionLine, row.name).toBe(line);
    }
  }

  const dbqa =
    "tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts";
  const state = report.factories.find(
    (row) => row.name === "createVoiceStatePersistencePort",
  );
  expect(state?.definitionLine).toBeGreaterThan(0);
  expect(state?.testCallSites.some(({ file }) => file === dbqa)).toBe(true);

  // Independently check the direct named calls at both real entry points.
  // book.test.ts previously assigned each call to both exports of the module.
  // Read the syntax at this revision so lines and counts can change.
  for (const file of [dbqa, "tests/unit/voice-customer-service/book.test.ts"]) {
    const source = ts.createSourceFile(
      file,
      index.sources.get(file) ?? "",
      ts.ScriptTarget.ES2022,
    );
    const calls = new Map<string, number[]>();
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const name = node.expression.text;
        const line =
          source.getLineAndCharacterOfPosition(node.expression.getStart(source))
            .line + 1;
        if (!calls.has(name)) calls.set(name, []);
        calls.get(name)?.push(line);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    for (const row of report.factories) {
      const direct = calls.get(row.name);
      if (row.definitionLine === null || !direct) continue;
      const reported = row.testCallSites
        .filter((call) => call.file === file)
        .map((call) => call.line);
      expect(reported, row.name).toEqual(direct);
    }
  }
}, 60_000);

it("uses staged definitions and callers, excluding unstaged and untracked sources", () => {
  const root = mkdtempSync(path.join(tmpdir(), "voice-index-"));
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        timeout: 5000,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      });
    function write(file: string, text: string) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    git("init", "-q");
    write("tsconfig.json", '{"compilerOptions":{}}');
    git("add", "tsconfig.json");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "index fixture",
    );
    const name = "createVoiceCallbackToolPort";
    const module = "apps/api/src/modules/voice-booking/voice-callback-tools";
    const call = `import { ${name} as make } from "./${module}";\nmake();`;
    write(module + ".ts", `export function ${name}() {}`);
    write("entry.ts", call);
    git("add", module + ".ts", "entry.ts");
    write("entry.ts", "// unstaged");
    write("outside.ts", call);

    const report = analyzeIndexedFactories(readSourceIndex(root));
    expect(report.sha).toBe(git("rev-parse", "HEAD").trim());
    expect(report.staged).toEqual([module + ".ts", "entry.ts"]);
    expect(
      report.factories.find((row) => row.name === name)?.formalCallSites,
    ).toEqual([{ file: "entry.ts", line: 2 }]);
    expect(report.missingDefinitions).toContain(
      "createVoiceCallbackEffectHandler",
    );
    expect(report.missingDefinitions).toContain("createVoiceRefundToolPort");
    expect(report.missingDefinitions).toHaveLength(13);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("factory symbol identity", () => {
  const definitionFile = "src/factories.ts";
  const target = { name: "createFoo", definitionFile };

  function inspect(files: Record<string, string>) {
    const [row] = analyzeFactoryCallers(new Map(Object.entries(files)), [
      target,
    ]);
    if (!row) throw new Error("missing analysis row");
    return row;
  }

  const definition = "export function createFoo() {}";

  it("distinguishes two factories exported by the same module", () => {
    const result = inspect({
      [definitionFile]: definition + "\nexport function createBar() {}",
      "src/use.ts": `import { createFoo, createBar } from "./factories";
createFoo();
createBar();`,
    });
    expect(result.formalCallSites).toEqual([{ file: "src/use.ts", line: 2 }]);
  });

  it("follows a renamed barrel even when the caller never spells the original name", () => {
    const result = inspect({
      [definitionFile]: definition,
      "src/index.ts": 'export { createFoo as make } from "./factories";',
      "tools/use.ts": `import { make as build } from "../src";
build();`,
    });
    expect(result.formalCallSites).toEqual([{ file: "tools/use.ts", line: 2 }]);
    expect(result.formalIndirectReferences).toEqual([
      { file: "src/index.ts", line: 1 },
    ]);
  });

  it("respects shadowing and ignores comments, strings and unrelated properties", () => {
    const result = inspect({
      [definitionFile]: definition,
      "src/use.ts": `import { createFoo as make } from "./factories";
function local() { function make() {} make(); }
function run(make: () => void) { make(); }
({ make() {} }).make();
// make();
const label = "make()";
make();`,
    });
    expect(result.formalCallSites).toEqual([{ file: "src/use.ts", line: 7 }]);
    expect(result.formalIndirectReferences).toEqual([]);
  });

  it("detects calls in the defining module", () => {
    const result = inspect({ [definitionFile]: definition + "\ncreateFoo();" });
    expect(result.formalCallSites).toEqual([{ file: definitionFile, line: 2 }]);
  });
});

describe("reference classification", () => {
  const target = { name: "createFoo", definitionFile: "src/def.ts" };
  function analyze(files: Record<string, string>) {
    const [row] = analyzeFactoryCallers(
      new Map(
        Object.entries({
          "src/def.ts": "export const createFoo = () => 42;",
          ...files,
        }),
      ),
      [target],
      { "@api/*": ["src/*"] },
    );
    if (!row) throw new Error("missing analysis row");
    return row;
  }

  it("follows named, namespace, path and star exports across a cycle", () => {
    const row = analyze({
      "src/a.ts": 'export * from "./b"; export * from "./def";',
      "src/b.ts": 'export * from "./a";',
      "src/other.ts": "export function createFoo() {}",
      "src/unrelated.ts": 'import { createFoo } from "./other"; createFoo();',
      "src/wire.ts": `import * as ports from "@api/b";
(ports.createFoo)();
ports["createFoo"]?.();`,
      "tests/helper.ts": 'import {createFoo as make} from "../src/a"; make();',
      "src/tests/client.ts": 'import {createFoo} from "./../def"; createFoo();',
      "src/entry.test.ts": 'import {createFoo} from "./def"; createFoo();',
      "src/entry.spec.ts": 'import {createFoo} from "./def"; createFoo();',
    });
    expect(row.formalCallSites).toEqual([
      { file: "src/wire.ts", line: 2 },
      { file: "src/wire.ts", line: 3 },
    ]);
    expect(row.testCallSites.map((site) => site.file).sort()).toEqual([
      "src/entry.spec.ts",
      "src/entry.test.ts",
      "src/tests/client.ts",
      "tests/helper.ts",
    ]);
  });

  it("keeps callbacks, stored values, shorthand and type queries out of direct calls", () => {
    const row = analyze({
      "src/register.ts": `import { createFoo } from "./def";
register(createFoo);
const stored = createFoo;
stored();
const registry = { createFoo };`,
      "src/unused.ts": 'import { createFoo } from "./def"; // createFoo()',
      "tests/types.ts": `import { createFoo as make } from "../src/def";
type Result = ReturnType<typeof make>;`,
    });
    expect(row.formalCallSites).toEqual([]);
    expect(row.testCallSites).toEqual([]);
    expect(row.formalIndirectReferences).toEqual(
      [2, 3, 5].map((line) => ({ file: "src/register.ts", line })),
    );
    expect(row.testIndirectReferences).toEqual([
      { file: "tests/types.ts", line: 2 },
    ]);
  });

  it("records namespace destructuring at the binding without guessing subsequent calls", () => {
    const row = analyze({
      "src/destructure.ts": `import * as ports from "./def";
const { createFoo } = ports;
const { createFoo: renamed } = ports;
createFoo();
renamed();`,
    });
    expect(row.formalCallSites).toEqual([]);
    expect(row.formalIndirectReferences).toEqual([
      { file: "src/destructure.ts", line: 2 },
      { file: "src/destructure.ts", line: 3 },
    ]);
  });

  it("does not credit calls through erased type-only imports as runtime callers", () => {
    const row = analyze({
      // Deliberately invalid during a migration. The import emits no value.
      "src/type.ts": `import type { createFoo as make } from "./def";
make();`,
    });
    expect(row.formalCallSites).toEqual([]);
    expect(row.formalIndirectReferences).toEqual([
      { file: "src/type.ts", line: 2 },
    ]);
  });

  it.each([
    "function createFoo() {} export const replacement = 42;",
    "export const createFoo = 42;",
  ])("reports a missing factory with a stale import after %s", (source) => {
    const row = analyze({
      "src/def.ts": source,
      "src/stale.ts": 'import { createFoo } from "./def"; createFoo();',
    });
    expect(row.definitionLine).toBeNull();
    expect(row.formalCallSites).toEqual([]);
    expect(row.testCallSites).toEqual([]);
  });
});
