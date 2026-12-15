import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  analyzeFactoryCallers,
  discoverFactoryExports,
  isTestPath,
  type FactoryAnalysis,
  type FactoryTarget,
} from "./factory-callers";

// VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211-DEV
//
// This is development-only tooling for the original card
// VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211 (owner Claude2,
// reviewer Claude). It builds and self-validates a TypeScript AST
// analyzer that distinguishes, for each of the 14 voice-booking
// factories named in that card, real production callers from
// test-only references from missing definitions — using actual import
// binding resolution (including aliasing, re-export chains, and
// namespace imports), not a textual/static list match. It does not
// modify the original card, its candidate, any production file, or any
// existing test.

const REPO_ROOT = path.resolve(__dirname, "../../..");

const KNOWN_DEFINITION_FILES = [
  "apps/api/src/modules/voice-booking/voice-booking-create-tools.ts",
  "apps/api/src/modules/voice-booking/voice-booking-change-tools.ts",
  "apps/api/src/modules/voice-booking/voice-booking-query-tools.ts",
  "apps/api/src/modules/voice-booking/voice-callback-tools.ts",
  "apps/api/src/modules/voice-booking/voice-identity-tool-ports.ts",
  "apps/api/src/modules/voice-booking/voice-refund-tools.ts",
  "apps/api/src/modules/voice-booking/voice-handoff-tool-ports.ts",
  "apps/api/src/modules/voice-booking/voice-confirmation.service.ts",
  "apps/api/src/modules/voice-booking/voice-booking.repository.ts",
];

function byName(results: FactoryAnalysis[], name: string): FactoryAnalysis {
  const hit = results.find((r) => r.name === name);
  if (!hit) throw new Error(`no analysis result for ${name}`);
  return hit;
}

describe("real repository index: the 9-file / 14-factory inventory", () => {
  it("discovers exactly the factories currently exported from the 9 known files", () => {
    const targets = discoverFactoryExports(REPO_ROOT, KNOWN_DEFINITION_FILES);
    const byFile = new Map<string, number>();
    for (const t of targets) {
      byFile.set(t.definitionFile, (byFile.get(t.definitionFile) ?? 0) + 1);
    }
    // Snapshot of the current repo state at this SHA. If an upstream
    // task changes which factories exist, this assertion (not the
    // analyzer logic) is what needs updating.
    expect(targets.map((t) => t.name).sort()).toEqual(
      [
        "createVoiceBookingCancellationEffectHandler",
        "createVoiceBookingChangeEffectHandler",
        "createVoiceBookingChangeToolPort",
        "createVoiceBookingCreateEffectHandler",
        "createVoiceBookingCreateToolPort",
        "createVoiceBookingQueryToolPort",
        "createVoiceCallbackEffectHandler",
        "createVoiceCallbackToolPort",
        "createVoiceConfirmationPort",
        "createVoiceHandoffCoordinationPort",
        "createVoiceIdentityToolPort",
        "createVoiceRefundAutoEffectHandler",
        "createVoiceRefundToolPort",
        "createVoiceStatePersistencePort",
      ].sort(),
    );
    expect(byFile.size).toBe(9);
  });

  it("classifies all 14 discovered factories against the real source tree", () => {
    const targets = discoverFactoryExports(REPO_ROOT, KNOWN_DEFINITION_FILES);
    expect(targets.length).toBeGreaterThan(0);
    const results = analyzeFactoryCallers(REPO_ROOT, targets);
    expect(results).toHaveLength(targets.length);

    for (const result of results) {
      expect(result.definitionFound).toBe(true);
      // Matches the original card's finding at this SHA: none of the
      // 14 have a production caller yet, only test references.
      expect(result.status).toBe("test_only");
      expect(result.formalCallSites).toEqual([]);
      expect(result.testCallSites.length).toBeGreaterThan(0);
    }
  }, 30_000);

  it("identifies the DBQA integration test as a genuine (non-textual) caller of createVoiceStatePersistencePort", () => {
    const targets = discoverFactoryExports(REPO_ROOT, KNOWN_DEFINITION_FILES);
    const results = analyzeFactoryCallers(REPO_ROOT, targets);
    const statePort = byName(results, "createVoiceStatePersistencePort");
    const dbqaSite = statePort.testCallSites.find(
      (site) =>
        site.file ===
        "tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts",
    );
    expect(dbqaSite).toBeDefined();
  }, 30_000);
});

describe("isTestPath", () => {
  it("treats any tests/ directory segment as a test path", () => {
    expect(isTestPath("tests/unit/foo/bar.ts")).toBe(true);
    expect(isTestPath("apps/bank-console-web/tests/unit/x.ts")).toBe(true);
  });

  it("treats *.test.ts and *.spec.ts filenames as test paths outside tests/", () => {
    expect(isTestPath("apps/api/src/modules/foo.test.ts")).toBe(true);
    expect(isTestPath("apps/api/src/modules/foo.spec.tsx")).toBe(true);
  });

  it("treats ordinary production paths as non-test", () => {
    expect(isTestPath("apps/api/src/modules/voice-booking/foo.ts")).toBe(false);
  });
});

describe("analyzer counter-example fixtures (symbol resolution, not text match)", () => {
  let fixtureDir: string;

  afterEach(() => {
    if (fixtureDir) {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  function writeFixture(relPath: string, contents: string): void {
    const absPath = path.join(fixtureDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, contents, "utf8");
  }

  function makeFixtureDir(): string {
    fixtureDir = mkdtempSync(
      path.join(tmpdir(), "voice-factory-caller-fixture-"),
    );
    return fixtureDir;
  }

  it("recognizes a call through an aliased named import", () => {
    makeFixtureDir();
    writeFixture(
      "src/def.ts",
      `export function createFoo(x: number) { return x; }\n`,
    );
    writeFixture(
      "src/caller.ts",
      [
        `import { createFoo as makeFoo } from "./def";`,
        `export function run() { return makeFoo(1); }`,
        "",
      ].join("\n"),
    );

    const targets: FactoryTarget[] = [
      { name: "createFoo", definitionFile: "src/def.ts" },
    ];
    const results = analyzeFactoryCallers(fixtureDir, targets, [
      path.join(fixtureDir, "src/def.ts"),
      path.join(fixtureDir, "src/caller.ts"),
    ]);
    const result = byName(results, "createFoo");
    expect(result.definitionFound).toBe(true);
    expect(result.formalCallSites).toEqual([
      { file: "src/caller.ts", line: 2 },
    ]);
    expect(result.status).toBe("formal_caller");
  });

  it("follows a re-export barrel chain to find the real caller", () => {
    makeFixtureDir();
    writeFixture(
      "src/def.ts",
      `export function createFoo(x: number) { return x; }\n`,
    );
    writeFixture("src/barrel.ts", `export { createFoo } from "./def";\n`);
    writeFixture(
      "tests/caller.test.ts",
      [
        `import { createFoo } from "../src/barrel";`,
        `it("calls through the barrel", () => { createFoo(2); });`,
        "",
      ].join("\n"),
    );

    const targets: FactoryTarget[] = [
      { name: "createFoo", definitionFile: "src/def.ts" },
    ];
    const results = analyzeFactoryCallers(fixtureDir, targets, [
      path.join(fixtureDir, "src/def.ts"),
      path.join(fixtureDir, "src/barrel.ts"),
      path.join(fixtureDir, "tests/caller.test.ts"),
    ]);
    const result = byName(results, "createFoo");
    expect(result.testCallSites).toEqual([
      { file: "tests/caller.test.ts", line: 2 },
    ]);
    expect(result.formalCallSites).toEqual([]);
    expect(result.status).toBe("test_only");
  });

  it("recognizes a call through a namespace import", () => {
    makeFixtureDir();
    writeFixture(
      "src/def.ts",
      `export function createFoo(x: number) { return x; }\n`,
    );
    writeFixture(
      "src/caller.ts",
      [
        `import * as def from "./def";`,
        `export function run() { return def.createFoo(3); }`,
        "",
      ].join("\n"),
    );

    const targets: FactoryTarget[] = [
      { name: "createFoo", definitionFile: "src/def.ts" },
    ];
    const results = analyzeFactoryCallers(fixtureDir, targets, [
      path.join(fixtureDir, "src/def.ts"),
      path.join(fixtureDir, "src/caller.ts"),
    ]);
    const result = byName(results, "createFoo");
    expect(result.formalCallSites).toEqual([
      { file: "src/caller.ts", line: 2 },
    ]);
  });

  it("does NOT count a same-named local function that shadows the real factory (no import present)", () => {
    makeFixtureDir();
    writeFixture(
      "src/def.ts",
      `export function createFoo(x: number) { return x; }\n`,
    );
    writeFixture(
      "tests/shadow.test.ts",
      [
        // Deliberately does not import createFoo from def.ts at all.
        `function createFoo(x: number) { return x + 1; }`,
        `it("calls its own local helper, not the real factory", () => { createFoo(4); });`,
        "",
      ].join("\n"),
    );

    const targets: FactoryTarget[] = [
      { name: "createFoo", definitionFile: "src/def.ts" },
    ];
    const results = analyzeFactoryCallers(fixtureDir, targets, [
      path.join(fixtureDir, "src/def.ts"),
      path.join(fixtureDir, "tests/shadow.test.ts"),
    ]);
    const result = byName(results, "createFoo");
    expect(result.testCallSites).toEqual([]);
    expect(result.formalCallSites).toEqual([]);
    expect(result.indirectReferences).toEqual([]);
    expect(result.status).toBe("unreferenced");
  });

  it("does NOT count a comment or string literal mention as a reference", () => {
    makeFixtureDir();
    writeFixture(
      "src/def.ts",
      `export function createFoo(x: number) { return x; }\n`,
    );
    writeFixture(
      "tests/comment.test.ts",
      [
        `// TODO: wire this up to call createFoo() directly someday.`,
        `const label = "createFoo";`,
        `it("does nothing real", () => { expect(label).toBe("createFoo"); });`,
        "",
      ].join("\n"),
    );

    const targets: FactoryTarget[] = [
      { name: "createFoo", definitionFile: "src/def.ts" },
    ];
    const results = analyzeFactoryCallers(fixtureDir, targets, [
      path.join(fixtureDir, "src/def.ts"),
      path.join(fixtureDir, "tests/comment.test.ts"),
    ]);
    const result = byName(results, "createFoo");
    expect(result.testCallSites).toEqual([]);
    expect(result.formalCallSites).toEqual([]);
    expect(result.indirectReferences).toEqual([]);
    expect(result.status).toBe("unreferenced");
  });

  it("reports a genuine but non-call reference as indirect, not as a caller", () => {
    makeFixtureDir();
    writeFixture(
      "src/def.ts",
      `export function createFoo(x: number) { return x; }\n`,
    );
    writeFixture(
      "src/registry.ts",
      [
        `import { createFoo } from "./def";`,
        `export const registry = [createFoo];`,
        "",
      ].join("\n"),
    );

    const targets: FactoryTarget[] = [
      { name: "createFoo", definitionFile: "src/def.ts" },
    ];
    const results = analyzeFactoryCallers(fixtureDir, targets, [
      path.join(fixtureDir, "src/def.ts"),
      path.join(fixtureDir, "src/registry.ts"),
    ]);
    const result = byName(results, "createFoo");
    expect(result.formalCallSites).toEqual([]);
    expect(result.testCallSites).toEqual([]);
    expect(result.indirectReferences).toEqual([
      { file: "src/registry.ts", line: 2 },
    ]);
    expect(result.status).toBe("unreferenced");
  });

  it("reports missing_definition instead of throwing when the factory no longer exists", () => {
    makeFixtureDir();
    writeFixture(
      "src/def.ts",
      `export function createBar(x: number) { return x; }\n`,
    );

    const targets: FactoryTarget[] = [
      { name: "createFoo", definitionFile: "src/def.ts" },
    ];
    const results = analyzeFactoryCallers(fixtureDir, targets, [
      path.join(fixtureDir, "src/def.ts"),
    ]);
    const result = byName(results, "createFoo");
    expect(result.definitionFound).toBe(false);
    expect(result.status).toBe("missing_definition");
    expect(result.formalCallSites).toEqual([]);
    expect(result.testCallSites).toEqual([]);
  });

  it("buckets a production caller and a test caller separately for the same factory", () => {
    makeFixtureDir();
    writeFixture(
      "src/def.ts",
      `export function createFoo(x: number) { return x; }\n`,
    );
    writeFixture(
      "src/prod-caller.ts",
      [
        `import { createFoo } from "./def";`,
        `export function wire() { return createFoo(5); }`,
        "",
      ].join("\n"),
    );
    writeFixture(
      "tests/unit/caller.test.ts",
      [
        `import { createFoo } from "../../src/def";`,
        `it("also calls it in a test", () => { createFoo(6); });`,
        "",
      ].join("\n"),
    );

    const targets: FactoryTarget[] = [
      { name: "createFoo", definitionFile: "src/def.ts" },
    ];
    const results = analyzeFactoryCallers(fixtureDir, targets, [
      path.join(fixtureDir, "src/def.ts"),
      path.join(fixtureDir, "src/prod-caller.ts"),
      path.join(fixtureDir, "tests/unit/caller.test.ts"),
    ]);
    const result = byName(results, "createFoo");
    expect(result.formalCallSites).toEqual([
      { file: "src/prod-caller.ts", line: 2 },
    ]);
    expect(result.testCallSites).toEqual([
      { file: "tests/unit/caller.test.ts", line: 2 },
    ]);
    expect(result.status).toBe("formal_caller");
  });

  it("does not mistake an unrelated same-named export from a different module for the target", () => {
    makeFixtureDir();
    writeFixture(
      "src/def.ts",
      `export function createFoo(x: number) { return x; }\n`,
    );
    writeFixture(
      "src/unrelated.ts",
      `export function createFoo(x: string) { return x; }\n`,
    );
    writeFixture(
      "tests/wrong-module.test.ts",
      [
        `import { createFoo } from "../src/unrelated";`,
        `it("calls a different createFoo", () => { createFoo("x"); });`,
        "",
      ].join("\n"),
    );

    const targets: FactoryTarget[] = [
      { name: "createFoo", definitionFile: "src/def.ts" },
    ];
    const results = analyzeFactoryCallers(fixtureDir, targets, [
      path.join(fixtureDir, "src/def.ts"),
      path.join(fixtureDir, "src/unrelated.ts"),
      path.join(fixtureDir, "tests/wrong-module.test.ts"),
    ]);
    const result = byName(results, "createFoo");
    expect(result.testCallSites).toEqual([]);
    expect(result.formalCallSites).toEqual([]);
    expect(result.status).toBe("unreferenced");
  });
});

describe("factory symbol identity", () => {
  const definitionFile = "src/factories.ts";
  const target = { name: "createFoo", definitionFile };

  function inspect(files: Record<string, string>) {
    const root = mkdtempSync(path.join(tmpdir(), "voice-factory-"));
    try {
      const paths = Object.entries(files).map(([file, source]) => {
        const absolute = path.join(root, file);
        mkdirSync(path.dirname(absolute), { recursive: true });
        writeFileSync(absolute, source);
        return absolute;
      });
      return byName(analyzeFactoryCallers(root, [target], paths), target.name);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
    expect(result.indirectReferences).toEqual([]);
  });

  it("detects calls in the defining module", () => {
    const result = inspect({ [definitionFile]: definition + "\ncreateFoo();" });
    expect(result.formalCallSites).toEqual([{ file: definitionFile, line: 2 }]);
  });
});
