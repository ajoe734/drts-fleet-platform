import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import { inspectVaA02 } from "../../../tools/voice-d2-live-provider/static-inspector.mjs";

// Unit checks on repository source and made-up events. Nothing here contacts a
// provider, and no result counts as D2 evidence.
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const FROZEN_CASES = "tests/fixtures/voice-customer-service/cases-86.json";
const SOURCES = {
  contract: "packages/contracts/src/voice-agent-tools.ts",
  gemini:
    "apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts",
  openai:
    "apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts",
  bridge:
    "apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts",
  ports: "apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts",
};
const ACK = [{ case_id: "VA-A02", event_type: "provider_setup_acknowledged" }];

const current = inspectVaA02(ROOT);
const frozenCases = JSON.parse(
  readFileSync(join(ROOT, FROZEN_CASES), "utf8"),
).cases;
const frozenTools = frozenCases.find((row) => row.case_id === "VA-A02")
  .reproducible_inputs.expected_tools;
const requiredTools = [...frozenTools, "contact_driver"];

function evaluate(va_a02, { events = ACK, dryRun = false } = {}) {
  return evaluateAllCases({
    selectedCases: ["VA-A02"],
    dryRun,
    events,
    staticInspection: { va_a02 },
  })["VA-A02"];
}

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "va-a02-"));
  const done = () => rmSync(dir, { recursive: true, force: true });
  let result;
  try {
    result = run(dir);
  } catch (error) {
    done();
    throw error;
  }
  return result instanceof Promise ? result.finally(done) : done();
}

function link(target, path) {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
}

/** Inspects the candidate with one source file edited. */
function inspectEdited(key, edit) {
  let inspection;
  withTempDir((dir) => {
    for (const [name, path] of Object.entries(SOURCES)) {
      if (name !== key) {
        link(join(ROOT, path), join(dir, path));
        continue;
      }
      const before = readFileSync(join(ROOT, path), "utf8");
      const after = edit(before);
      assert.notEqual(after, before, `the edit of ${path} changed nothing`);
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), after);
    }
    inspection = inspectVaA02(dir);
  });
  return inspection;
}

function assertRejected(inspection, reason = "tool_catalog_matrix_mismatch") {
  assert.equal(inspection.ok, false);
  assert.equal(inspection.reason, reason);
  assert.equal(evaluate(inspection).status, "fail");
}

test("the candidate maps the 19 frozen tools and contact_driver, once each", () => {
  assert.equal(frozenCases.length, 86);
  assert.equal(new Set(frozenTools).size, 19);
  assert.equal(frozenTools.includes("contact_driver"), false);
  assert.equal(current.ok, true);
  assert.equal("reason" in current, false);
  assert.equal(current.tool_count, 20);
  assert.deepEqual(
    current.handler_matrix.map((row) => row.tool_name).sort(),
    [...requiredTools].sort(),
  );
});

test("every tool needs its own schema, registry entry and API handler", () => {
  const edits = [
    [
      "in_contract_schema",
      "contract",
      (tool) => [`\n  ${tool}: `, "\n  renamed_tool: "],
    ],
    [
      "in_registry",
      "contract",
      (tool) => [`\n    name: "${tool}",`, '\n    name: "renamed_tool",'],
    ],
    [
      "in_api_domain_ports",
      "ports",
      (tool) => [`\n      case "${tool}":`, `\n      // case "${tool}":`],
    ],
  ];
  for (const tool of requiredTools) {
    for (const [column, key, change] of edits) {
      // replace() edits the first match only. That is the dispatch switch for
      // the tools that also appear in a later switch of the same file.
      const inspection = inspectEdited(key, (s) => s.replace(...change(tool)));
      assertRejected(inspection);
      const row = inspection.handler_matrix.find((r) => r.tool_name === tool);
      assert.equal(row[column], false, `${tool} ${column}`);
    }
  }
});

test("a leftover tool is reported in its own row", () => {
  for (const [column, key, edit] of [
    [
      "in_contract_schema",
      "contract",
      (s) =>
        s.replace(
          "\n  contact_driver: {\n",
          "\n  leftover_tool: {\n    description: DUMMY,\n  },\n  contact_driver: {\n",
        ),
    ],
    [
      "in_registry",
      "contract",
      (s) =>
        s.replace(
          "\n  contact_driver: z\n",
          "\n  leftover_tool: z.object({}).strict(),\n  contact_driver: z\n",
        ),
    ],
    [
      "in_contract_schema",
      "ports",
      (s) =>
        s.replace(
          '\n      case "contact_driver":',
          '\n      case "leftover_tool":\n      case "contact_driver":',
        ),
    ],
  ]) {
    const inspection = inspectEdited(key, edit);
    assertRejected(inspection);
    const row = inspection.handler_matrix.find(
      (r) => r.tool_name === "leftover_tool",
    );
    assert.equal(row?.[column], false);
  }
});

test("a tool listed twice is not mapped", () => {
  const twice = (text) => (s) => s.replace(text, `${text}${text}`);
  for (const [column, key, edit] of [
    [
      "in_contract_schema",
      "contract",
      twice("\n  resolve_location: resolveLocationArgsSchema,"),
    ],
    [
      "in_registry",
      "contract",
      (s) =>
        s.replace(/\n {2}get_booking: \{\n[\s\S]*?\n {2}\},/, (entry) =>
          entry.repeat(2),
        ),
    ],
    ["in_api_domain_ports", "ports", twice('\n      case "get_booking":')],
  ]) {
    const inspection = inspectEdited(key, edit);
    assertRejected(inspection);
    assert.deepEqual(
      [
        ...new Set(
          inspection.handler_matrix
            .filter((row) => row[column] === false)
            .map((row) => row.tool_name),
        ),
      ],
      [column === "in_contract_schema" ? "resolve_location" : "get_booking"],
    );
  }
});

test("a borrowed schema, a spread, a commented-out entry or a private list is rejected", () => {
  for (const [key, edit] of [
    [
      "contract",
      (s) =>
        s.replace(
          "argSchema: voiceAgentToolArgsSchemas.contact_driver,",
          "argSchema: voiceAgentToolArgsSchemas.get_booking,",
        ),
    ],
    [
      "contract",
      (s) =>
        s.replace(
          "\n  contact_driver: z\n",
          "\n  ...olderSchemas,\n  contact_driver: z\n",
        ),
    ],
    [
      "contract",
      (s) =>
        s.replace(
          /\n( {2}contact_driver: \{\n[\s\S]*?\n {2}\},)\n/,
          "\n/*\n$1\n*/\n",
        ),
    ],
    [
      "gemini",
      (s) =>
        s.replace(
          "[{ functionDeclarations }]",
          "[{ functionDeclarations: privateTools }]",
        ),
    ],
    [
      "gemini",
      (s) =>
        s.replace(
          "functionDeclarations = buildProviderToolCatalog(",
          "functionDeclarations = privateCatalog(",
        ),
    ],
    [
      "openai",
      (s) =>
        s.replace("tools: getRealtimeVoiceTools(", "tools: privateCatalog("),
    ],
    [
      "bridge",
      (s) =>
        s.replace(
          "return buildProviderToolCatalog(",
          "// return buildProviderToolCatalog(\n  return privateCatalog(",
        ),
    ],
  ])
    assertRejected(inspectEdited(key, edit));
});

test("a complete matrix passes only with this case's own setup ACK", () => {
  const passed = evaluate(current);
  assert.equal(passed.status, "pass");
  assert.equal(
    passed.reason,
    "verified_tool_catalog_matrix_and_live_provider_setup_ack",
  );
  assert.deepEqual(passed.subchecks, [
    { name: "tool_schema_and_catalog_matrix", passed: true },
    { name: "live_provider_setup_acknowledged", passed: true },
  ]);
  // The count and digest are read from the matrix file, not from a label.
  assert.ok(passed.evidence_refs.includes("caller-matrix.json#va_a02"));

  for (const events of [[], [{ ...ACK[0], case_id: "VA-A01" }]]) {
    const row = evaluate(current, { events });
    assert.equal(row.status, "not_run");
    assert.deepEqual(row.subchecks.slice(0, 2), [
      { name: "tool_schema_and_catalog_matrix", passed: true },
      { name: "live_provider_setup_acknowledged", passed: false },
    ]);
  }
  assert.equal(evaluate(current, { dryRun: true }).status, "not_run");
});

test("neither an ok flag nor a setup ACK stands in for the matrix", () => {
  for (const inspection of [
    undefined,
    null,
    {},
    { ok: true },
    { ...current, handler_matrix: undefined },
    { ...current, handler_matrix: {} },
  ]) {
    const row = evaluate(inspection);
    assert.equal(row.status, "fail");
    assert.equal(row.reason, "tool_catalog_matrix_missing");
    assert.equal(row.subchecks[0].passed, false);
  }
});

const firstRow = (change) => (x) => Object.assign(x.handler_matrix[0], change);
for (const [label, change] of [
  ["a failed static check", (x) => (x.ok = false)],
  ["the old count", (x) => (x.tool_count = 19)],
  ["no count", (x) => delete x.tool_count],
  ["a missing row", (x) => x.handler_matrix.pop()],
  [
    "only 19 rows and the same count",
    (x) => {
      x.handler_matrix.pop();
      x.tool_count = 19;
    },
  ],
  [
    "a repeated row",
    (x) => (x.handler_matrix[0] = structuredClone(x.handler_matrix[1])),
  ],
  ["an additional row", (x) => x.handler_matrix.push(x.handler_matrix[0])],
  ["an empty row", (x) => (x.handler_matrix[0] = null)],
  ["a replaced tool", firstRow({ tool_name: "renamed_tool" })],
  ["a tool without a schema", firstRow({ in_contract_schema: false })],
  ["a tool without a registry entry", firstRow({ in_registry: false })],
  ["a tool without a handler", firstRow({ in_api_domain_ports: false })],
  ["Gemini on another catalog", (x) => (x.gemini_uses_shared_catalog = false)],
  ["OpenAI on another catalog", (x) => (x.openai_uses_shared_catalog = false)],
  ["no digest", (x) => delete x.tool_registry_sha256],
  ["a zero digest", (x) => (x.tool_registry_sha256 = "0".repeat(64))],
  ["a short digest", (x) => (x.tool_registry_sha256 = "a".repeat(63))],
  ["a non-hex digest", (x) => (x.tool_registry_sha256 = "g".repeat(64))],
  ["an unknown contract version", (x) => (x.tool_contract_version = "unknown")],
]) {
  test(`a recorded matrix with ${label} fails despite the setup ACK`, () => {
    const inspection = structuredClone(current);
    change(inspection);
    const row = evaluate(inspection);
    assert.equal(row.status, "fail");
    assert.equal(row.reason, "tool_catalog_matrix_mismatch");
    assert.equal(row.subchecks[0].passed, false);
  });
}

/** Lays files out as the runtime stage of probe.Containerfile copies them. */
function layOutProbeImage(dir) {
  const contexts = {
    undefined: "",
    prepared: "tests/fixtures",
    fixtures: "tests/fixtures/voice-customer-service",
    harness: "tools/voice-d2-live-provider",
  };
  const runtime = readFileSync(
    join(ROOT, "tools/voice-d2-live-provider/probe.Containerfile"),
    "utf8",
  ).split(" AS runtime\n")[1];
  assert.match(runtime, /^WORKDIR \/app$/m);
  for (const [, context, from, to] of runtime.matchAll(
    /^COPY (?:--from=(\w+) )?(\S+) (\S+)$/gm,
  )) {
    if (context === "build") continue;
    assert.ok(context in contexts, `unknown build context ${context}`);
    const source = join(ROOT, contexts[context], from);
    const target = join(dir, to.startsWith("/") ? to : join("/app", to));
    // The harness needs real files: Node resolves imports from the real path.
    if (context === "harness") cpSync(source, target, { recursive: true });
    else link(source.replace(/\/$/, ""), target.replace(/\/$/, ""));
  }
  return (name) => import(pathToFileURL(join(dir, "app/harness", name)).href);
}

test("the probe image has every file the VA-A02 check reads", () =>
  withTempDir(async (dir) => {
    const load = layOutProbeImage(dir);
    const { inspectVaA02: inspectInImage } = await load("static-inspector.mjs");
    const evaluator = await load("scenario-evaluator.mjs");
    const candidate = join(dir, "app/candidate");
    const evaluateInImage = (va_a02) =>
      evaluator.evaluateAllCases({
        selectedCases: ["VA-A02"],
        dryRun: false,
        events: ACK,
        staticInspection: { va_a02 },
      })["VA-A02"];

    const complete = inspectInImage(candidate);
    assert.deepEqual(complete, current);
    assert.equal(evaluateInImage(complete).status, "pass");

    // Without the frozen case there is nothing to compare with.
    const baseline = join(dir, FROZEN_CASES);
    const withTools = (tools) =>
      JSON.stringify({
        cases: [
          { case_id: "VA-A02", reproducible_inputs: { expected_tools: tools } },
        ],
      });
    for (const content of [
      null,
      "{",
      JSON.stringify({ cases: [] }),
      withTools(frozenTools.slice(1)),
      withTools([...frozenTools, frozenTools[0]]),
      withTools([...frozenTools.slice(1), "contact_driver"]),
    ]) {
      rmSync(baseline, { force: true });
      if (content !== null) writeFileSync(baseline, content);
      const inspection = inspectInImage(candidate);
      assert.equal(inspection.ok, false);
      assert.equal(inspection.reason, "frozen_tool_baseline_unavailable");
      const row = evaluateInImage(complete);
      assert.equal(row.status, "fail");
      assert.equal(row.reason, "frozen_tool_baseline_unavailable");
    }
  }));

test("a missing candidate source file fails with a reason", () => {
  for (const missing of Object.keys(SOURCES))
    withTempDir((dir) => {
      for (const [name, path] of Object.entries(SOURCES))
        if (name !== missing) link(join(ROOT, path), join(dir, path));
      const inspection = inspectVaA02(dir);
      assert.equal(inspection.ok, false);
      assert.equal(
        inspection.reason,
        "missing_tool_contract_or_provider_sources",
      );
      assert.equal(evaluate(inspection).status, "fail");
    });
});
