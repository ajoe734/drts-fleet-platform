import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { runCleanup } from "./cleanup-a03";
import {
  auditInventory,
  probes,
  controller,
  inventoryFile,
  dispositionFile,
  manifestFile,
} from "./cleanup-a03-inventory";
import { auditReferences } from "./cleanup-a03-references";

const examples = {
  classifierPath:
    "apps/voice-media-worker/src/dialogue/intent-routing/index.ts",
  import: 'export { x as y } from "../intent-routing/passenger-input-route";',
  active:
    '/* VoiceLanguageRouter */ const old = "VoiceOperationPolicyService"; // DRTS_REALTIME_TOOLS',
  alias:
    'const compat = require("./intent-router"); import("./voice-operation-policy.service");',
  helper: 'export const old = () => passengerPolicyLookup("private-marker");',
  guard:
    'expect(existsSync(path.join(REPO_ROOT,"apps/voice-media-worker/src/dialogue/intent-routing"))).toBe(false);',
  pattern:
    'const forbiddenPatterns = [{label:"VoiceLanguageRouter", regex:/VoiceLanguageRouter/}];',
  regression:
    'it("does not reintroduce VoiceOperationPolicyService",()=>{new VoiceOperationPolicyService()});',
  removed:
    "class VoiceHandoffOnlyToolPorts {} const old = DRTS_REALTIME_TOOLS;",
  pbx: "sessions/:sessionId/handoffs/:handoffId/pbx-",
  url: 'fetch("https://example.invalid/sessions/a/handoffs?private-marker")',
  template: "fetch(`${session}/handoffs`)",
  wrongId: 'fetch("sessions/:sessionId/handoffs/pbx-dial-origin")',
  generic: '@Post(\n "sessions/:sessionId/handoffs/"\n) async old() {}',
  compat: "requestHandoff = this.executeToolCall;",
  client:
    "export class VoiceApiClient { /* requestHandoff */ executeToolCall() {} }",
  caller: `import { createCallbackFixture } from "../voice-r03-callback-recipient-20261210/callback-fixture";
async function check(client: VoiceApiClient) {
  const h = await createCallbackFixture({});
  await h.requestHandoff();
  await client.requestHandoff();
  { const h: VoiceApiClient = client; await h["requestHandoff"](); }
}`,
  port: `async function requestHandoff(service) { return service.enqueueWaitingHandoff({}); }
export class VoiceHandoffToolPorts {
  executeHandoffTool() { return requestHandoff(this.handoffService); }
}`,
  coordination:
    "export interface VoiceHandoffCoordinationPort { requestHandoff(): void; }",
  callback: `export async function createCallbackFixture() {
  async function requestHandoff() { return execute({name: "request_handoff"}); }
  return { requestHandoff };
}`,
  comparison: 'if (resource === "handoffs") sessionClient.post("handoffs");',
  nestedComparison:
    'if (seg[2] !== "handoffs" || seg[3] !== handoffId) return null;',
  negativeEndpoint:
    'const cases = {"an endpoint that runs no tool": { request: { endpoint: "handoffs" } }};',
  routeRoot:
    "apps/ops-console-web/app/api/callcenter/voice/sessions/[sessionId]/handoffs/",
  managementAssertion:
    'expect(management).toContainEqual(expect.objectContaining({name:"returnHandoffToAi",method:"POST",path:"sessions/:sessionId/handoffs/:handoffId/return-to-ai",}),);',
  returnRoute:
    '@Post("sessions/:sessionId/handoffs/:handoffId/return-to-ai") returnHandoffToAi(){}',
  returnPolicy:
    'const map = {"POST sessions/:sessionId/handoffs/:handoffId/return-to-ai":"management"};',
  returnTest:
    "const requestUrl = `/api/callcenter/voice/sessions/${encodeURIComponent(targetSessionId)}/handoffs/${encodeURIComponent(targetHandoffId)}/return-to-ai`;",
  returnRegex:
    "/^\\/callcenter\\/voice\\/sessions\\/([^/]+)\\/handoffs\\/([^/]+)\\/return-to-ai$/.exec(pathname);",
  negative:
    'const other = { kind: "other", session_id: null }; for (const invalid of [`${session}/handoffs`, `${session}/handoffs/h/pbx-unknown`]) { assert.deepEqual(classifyVoiceApiEndpoint("POST", invalid), other, invalid); }',
  nestedCall: "${fetch('/handoffs')}",
  observerRoute:
    '["POST", `${session}/handoffs/h/pbx-dial-origin`, "handoff"];',
  faultRoute:
    "const replies = {[`${session}/handoffs/h/pbx-media-ack`]: {status: 204}};",
  ackRegex:
    "const MEDIA_ACK = /^\\/api\\/callcenter\\/voice\\/sessions\\/([^/]+)\\/handoffs\\/([^/]+)\\/pbx-media-ack$/u;",
  ackPath:
    'const ACK_PATH = "/api/callcenter/voice/sessions/session/handoffs/handoff/pbx-media-ack";',
  ackUrl:
    "`${api}/api/callcenter/voice/sessions/${encodeURIComponent(session)}/handoffs/${encodeURIComponent(handoff)}/pbx-media-ack`",
  firstClip: 'first("requestHandoff", askForAgent())',
  promptClip:
    'onPrompt("requestHandoff", askForAgent(), ["operation_accepted"])',
  clipAssertion:
    'assert.deepEqual(result.commands.map(({ role }) => role), ["requestHandoff", "withdrawHandoff"].slice(0, clips));',
  oldCall: "client.requestHandoff();",
  env: "LeGaCy_VoiCe_MODE=private-marker",
  flag: 'const cfg = process.env["Voice_Engine_V2"]',
  yaml: "env: {INTENT_ROUTING_ENABLED: true}",
  json: '{"Classifier_Fallback":"private-marker"}',
  dormant:
    '/** DRTS_REALTIME_TOOLS */\nexport const target = "INSERT INTO voice.intent";',
  doc: "歷史版本已移除 VoiceIntentRouter",
  auditRow: "| 舊版 | #3625 VoiceIntentRouter |",
  runbook: "export VOICE_ENGINE_V1=private-marker",
  instructions:
    "## 使用方式\n- `POST /callcenter/voice/sessions/:sessionId/handoffs`",
  settings: "```yaml\nenv:\n  VOICE_ENGINE_V1: true\n```",
  deploy:
    '## 部署\n```yaml\nenv:\n  - name: VOICE_ENGINE_V1\n    value: "true"\n```',
  afterCache:
    "## 使用方式\n先移除快取，再執行 `POST /callcenter/voice/sessions/:sessionId/handoffs`。",
  constructor:
    "## 使用方式\n```ts\nconst result = new VoiceIntentRouter().route(input);\n```",
  directive:
    '/// <reference path="./intent-routing/intent-router.ts" />\nexport {};',
  mixed:
    '{"tool_and_session":"不使用 mockActiveOrders，請改呼叫 VoiceOperationPolicyService.executeCancel。"}',
  repeated:
    '{"tool_obligation":"使用 mockActiveOrders，禁止以記憶體 mockActiveOrders 標記成功。"}',
  guardOnly: '{"tool_and_session":"不使用 mockActiveOrders。"}',
  retired:
    "## 使用方式\n已移除 `POST /callcenter/voice/sessions/:sessionId/handoffs`。\n`POST /callcenter/voice/sessions/:sessionId/handoffs` 已移除。",
  pastExamples:
    "## 歷史\n### 部署\n~~~yaml\nenv:\n  - name: VOICE_ENGINE_V1\n~~~\n### 使用方式\n```ts\nnew VoiceIntentRouter().route(input);\n```",
  sameLine:
    "已移除 `POST /sessions/:sessionId/handoffs`，先移除快取後再執行 `POST /sessions/:sessionId/handoffs`。",
  adjacent:
    "先執行 `POST /sessions/:sessionId/handoffs`，`POST /sessions/:sessionId/handoffs` 入口已移除。",
  decorator: '`@Post("sessions/:sessionId/handoffs")`',
  manifestEntries:
    '["apps/voice-media-worker/src/dialogue/intent-routing/", "VOICE_ENGINE_V1=true"]',
  code: "~~~typescript\nVoiceOperationPolicyService.executeCancel(input); // new VoiceIntentRouter()\n~~~",
  deployComment: '  - name: "VOICE_ENGINE_V2" # VOICE_ENGINE_V1 removed',
  guide:
    "## 使用說明\n- `POST /sessions/:sessionId/handoffs/:handoffId/pbx-dial-origin`",
  history:
    "歷史版本已移除 `POST /callcenter/voice/sessions/:sessionId/handoffs` 和 `VOICE_ENGINE_V1: true`",
  comment: "enabled: true # VOICE_ENGINE_V1 removed",
  quoted: `value: "private-marker # VOICE_ENGINE_V1" # VOICE_ENGINE_V2 removed
other: 'it''s # VOICE_ENGINE_V1'
VOICE_ENGINE_V2: true # VOICE_ENGINE_V1 removed`,
  otp: 'const legacyChallengeRef = "chal_legacy_voice_otp";',
  damage: "function VoiceLanguageRouter( {",
};
const compose = "tests/unit/voice-customer-service/compose.test.ts";
const redesign =
  "tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts";

function fixture() {
  const files = new Map<string, string>();
  const inventory = ["## 4. inventory"];
  const evidence = ["## 2. evidence"];
  for (const [id, [classification, file, symbol]] of Object.entries(probes)) {
    const caller = id[0] === "U" ? "" : "caller | ";
    inventory.push(
      "| " +
        id +
        " " +
        classification +
        " | formal | " +
        caller +
        "review this change | scope |",
    );
    evidence.push(
      "| " +
        id +
        " | " +
        classification +
        " | VCS-DEMO-001 | evidence private-marker |",
    );
    if (symbol !== "VoiceBookingController")
      files.set(file, (files.get(file) ?? "") + "const " + symbol + " = 1;\n");
  }
  files.set(inventoryFile, inventory.join("\n"));
  files.set(dispositionFile, evidence.join("\n"));
  files.set(
    manifestFile,
    JSON.stringify({ tasks: [{ inventory_refs: Object.keys(probes) }] }),
  );
  const pbx = [
    "owner/verify",
    "dial-origin",
    "completion-prepare",
    "completion",
    "dial-failure",
    "drop",
    "drop-receipt",
    "callback-offer",
    "callback-consent",
    "takeover",
    "media-ack",
  ];
  files.set(
    controller,
    files.get(controller) +
      '@Controller("callcenter/voice") class VoiceBookingController {\n' +
      pbx
        .map(
          (action, i) =>
            '@Post("' + examples.pbx + action + '") op' + i + "(){}",
        )
        .join("\n") +
      "\n}",
  );
  files.set("apps/ops-console-web/components/a.tsx", "export {};");
  files.set("apps/ops-console-web/lib/a.ts", "export {};");
  files.set("packages/contracts/src/voice-dialogue.ts", "export {};");
  files.set("tsconfig.json", "{}");
  files.set(compose, examples.guard);
  files.set(redesign, examples.pattern);
  files.set("tests/unit/voice-customer-service/auth.test.ts", examples.otp);
  files.set("apps/core.ts", examples.dormant);
  files.set("docs/history.md", examples.doc);
  return files;
}

it("checks original and disposition rows, manifest coverage and non-comment observations independently", () => {
  const files = fixture();
  const { rows, issues } = auditInventory(files);
  expect(issues).toEqual([]);
  expect(rows).toHaveLength(53);
  expect(
    rows.filter((r) => r.disposition?.includes("remove")).map((r) => r.id),
  ).toEqual(["I03", "I04", "N03", "N05", "N18", "D02"]);
  files.set(inventoryFile, files.get(inventoryFile)!.replace("I03 D", "I04 D"));
  files.set(
    dispositionFile,
    files
      .get(dispositionFile)!
      .replace("N18 | A＋C／D", "N18 | A")
      .replace(/D02 .*private-marker/, "D02 | C／D | VCS-DEMO-001 | TODO"),
  );
  files.set(manifestFile, files.get(manifestFile)!.replace('"I01"', '"I02"'));
  const [, file, symbol] = probes.U03!;
  files.set(file, files.get(file)!.replace(symbol, "/* " + symbol + " */ x"));
  expect(auditInventory(files).issues).toEqual(
    expect.arrayContaining([
      "I01:manifest",
      "I03:inventory",
      expect.stringContaining("unexpected_or_duplicate"),
      "N18:disposition",
      "D02:disposition",
      "U03:source",
    ]),
  );
});

it.each([
  "**待確認**：尚未處置",
  "__TBD__ pending review",
  "`TODO` pending review",
])("rejects a disposition marked %s without crediting removal", (text) => {
  const files = fixture();
  files.set(
    dispositionFile,
    files
      .get(dispositionFile)!
      .replace(
        /(I03 \| D \| VCS-DEMO-001 \| )evidence private-marker/,
        "$1" + text,
      ),
  );
  const { issues, rows } = auditInventory(files);
  expect(issues).toEqual(["I03:disposition"]);
  expect(rows.find((row) => row.id === "I03")?.disposition).toBeNull();
  expect(rows.find((row) => row.id === "I04")?.disposition).toEqual(["remove"]);
});

it("reports an empty frontend root and unresolved expression in a route decorator", () => {
  const files = fixture();
  files.delete("apps/ops-console-web/components/a.tsx");
  files.set(
    controller,
    files
      .get(controller)!
      .replace(/\n}$/, '\n@Post(prefix + "/hand" + "offs") old(){}\n}'),
  );
  const result = auditReferences(files);
  expect(result.issues).toEqual([
    "empty_source_root:apps/ops-console-web/components/",
    expect.stringMatching(/^unresolved_registration:/),
  ]);
});

const client = "apps/voice-media-worker/src/server/voice-api-client.ts";
it.each([client, controller])(
  "reports the compat alias on %s alongside a real gateway",
  (file) => {
    const files = fixture();
    files.set(client, examples.client);
    expect(auditReferences(files).unresolved).toEqual([]);
    files.set(file, files.get(file)!.replace(/}$/, examples.compat + "}"));
    const { issues, unresolved } = auditReferences(files);
    expect(issues).toEqual([]);
    expect(unresolved).toMatchObject([
      { file, kind: "source_dependency", rule: "compat" },
    ]);
  },
);

it("separates typed compat callers from true handoff ports and callback helpers by receiver", () => {
  const files = fixture();
  const api = "apps/api/src/modules/voice-booking/";
  files.set(api + "voice-handoff-tool-ports.ts", examples.port);
  files.set(api + "voice-customer-service-ports.ts", examples.coordination);
  files.set(
    "tests/unit/voice-r03-callback-recipient-20261210/callback-fixture.ts",
    examples.callback,
  );
  files.set(client, examples.client);
  const file = "tests/unit/voice-customer-service/check.test.ts";
  files.set(file, examples.caller);
  const { references, unresolved } = auditReferences(files);
  expect(unresolved).toMatchObject([
    { file, line: 5, kind: "test_dependency", rule: "compat" },
    { file, line: 6, kind: "test_dependency", rule: "compat" },
  ]);
  expect(
    references
      .filter((ref) => ref.rule === "compat" && !unresolved.includes(ref))
      .map((ref) => ref.kind),
  ).toEqual([
    "handoff_port",
    "handoff_port",
    "handoff_port",
    "callback_fixture",
    "callback_fixture",
    "comment",
    "callback_fixture",
  ]);
});

it("limits test resource guards to the compared or negative fixture literal", () => {
  const files = fixture();
  const file = "tests/test.mjs";
  files.set(file, examples.comparison);
  files.set(
    "tests/seat.mjs",
    "function seat() {" + examples.nestedComparison + "}",
  );
  files.set(
    "tests/e2e/voice-audio/faults/fault-api-controls.test.mjs",
    examples.negativeEndpoint,
  );
  const { references, unresolved } = auditReferences(files);
  expect(unresolved).toMatchObject([
    {
      file,
      column: examples.comparison.indexOf("post(") + 6,
      kind: "test_dependency",
    },
  ]);
  expect(references.filter((ref) => ref.kind === "test_resource")).toHaveLength(
    3,
  );
});

it("reports a generic file route and preserves the named PBX child", () => {
  const files = fixture();
  const file = examples.routeRoot + "route.ts";
  const child = examples.routeRoot + "[handoffId]/pbx-owner/verify/route.ts";
  const post = "export async function POST(){return new Response()}";
  files.set(child, post);
  files.set(file, post);
  const { references, unresolved } = auditReferences(files);
  expect(unresolved).toEqual([
    { file, line: 0, column: 0, kind: "retired_path", rule: "route" },
  ]);
  expect(references).toContainEqual({
    file: child,
    line: 0,
    column: 0,
    kind: "pbx_child",
    rule: "route",
  });
});

it.each([
  ["route", examples.instructions],
  ["engine", examples.settings],
])(
  "reports operational %s instructions separately from historical references",
  (rule, content) => {
    const files = fixture();
    const file = "docs/operations.md";
    files.set(file, examples.history + "\n" + content);
    const { references, unresolved } = auditReferences(files);
    expect(unresolved).toMatchObject([
      { file, rule, kind: "document_dependency" },
    ]);
    expect(
      references.filter(
        (ref) => ref.file === file && ref.kind === "historical_document",
      ),
    ).toHaveLength(2);
  },
);

it("separates trailing YAML comments from quoted values and keys on each line", () => {
  const files = fixture();
  const file = "deploy/voice.yaml";
  files.set(file, examples.comment + "\n" + examples.quoted);
  const { references, unresolved } = auditReferences(files);
  expect(unresolved.map((ref) => [ref.line, ref.kind])).toEqual([
    [2, "config_or_script"],
    [3, "config_or_script"],
    [4, "config_or_script"],
  ]);
  expect(
    references.filter((ref) => ref.file === file && ref.kind === "comment"),
  ).toHaveLength(3);
});

it("keeps Markdown issue numbers separate from comments inside configuration examples", () => {
  const files = fixture();
  const file = "docs/operations.md";
  files.set(
    file,
    [
      examples.auditRow,
      "## 使用方式",
      "```yaml",
      "# " + examples.env,
      examples.yaml,
      "```",
      "## 歷史",
      examples.settings,
    ].join("\n"),
  );
  const { references } = auditReferences(files);
  expect(
    references.filter((ref) => ref.file === file).map((ref) => ref.kind),
  ).toEqual([
    "historical_document",
    "comment",
    "document_dependency",
    "historical_document",
  ]);
});

it("distinguishes adjacent guards, comments, strings, aliases, hidden config and test dependencies", () => {
  const files = fixture();
  const entries = new Map([
    [compose, examples.guard + examples.regression],
    [redesign, examples.pattern + examples.alias],
    ["apps/ops-console-web/app/x.tsx", examples.import],
    ["apps/ops-console-web/lib/x.ts", examples.active],
    ["apps/ops-console-web/components/x.jsx", examples.helper],
    ["packages/x.cjs", examples.removed],
    [
      "tests/unit/voice-customer-service/auth.test.ts",
      examples.otp + examples.flag,
    ],
    ["tests/check.mjs", examples.url],
    ["tests/other.mts", examples.template],
    ["apps/x.ts", examples.wrongId],
    ["ops/.env.local.example", examples.env],
    [".github/workflows/job.yml", examples.yaml],
    ["deploy/config.json", examples.json],
    ["docs/run.md", examples.runbook],
    [examples.classifierPath, ""],
  ]);
  const { references, unresolved } = auditReferences(
    new Map([...files, ...entries]),
  );
  expect([...new Set(unresolved.map((r) => r.file))].sort()).toEqual(
    [...entries.keys()].sort(),
  );
  expect(unresolved.filter((r) => r.file === compose)).toHaveLength(1);
  expect(unresolved.filter((r) => r.file === redesign)).toHaveLength(2);
  expect(unresolved.filter((r) => r.file.endsWith("/lib/x.ts"))).toHaveLength(
    1,
  );
  expect(
    unresolved.filter(
      (r) => r.rule === "engine" && r.kind !== "document_dependency",
    ),
  ).toHaveLength(4);
  expect(
    unresolved.filter((r) => r.kind === "document_dependency"),
  ).toHaveLength(1);
  expect(references.filter((r) => r.kind === "comment")).toHaveLength(3);
  expect(
    references.filter((r) => r.kind === "historical_document"),
  ).toHaveLength(1);
  expect(JSON.stringify(references)).not.toContain("private-marker");
});

it("checks the decorated methods independently from mentions of the PBX paths", () => {
  const files = fixture();
  const original = files.get(controller)!;
  files.set(
    controller,
    original
      .replace("@Post(", "// @Post(")
      .replace(/\n}$/, "\n" + examples.generic + "\n}"),
  );
  const { issues, pbxRegistrations, unresolved } = auditReferences(files);
  expect(pbxRegistrations).toHaveLength(10);
  expect(issues).toEqual(["pbx_registration:owner/verify"]);
  expect(unresolved).toMatchObject([{ rule: "route", file: controller }]);
});

it("distinguishes the POST return action from PBX and from lookalikes", () => {
  const files = fixture();
  const policy = "tests/security/iam-route-inventory.test.ts";
  const hosted =
    "tests/e2e/voice-audio/full-scenarios/voice-full-scenarios.hosted.test.ts";
  const original = files.get(controller)!;
  const add = (route: string) =>
    files.set(controller, original.replace(/\n}$/, "\n" + route + "\n}"));
  add(examples.returnRoute);
  files.set(policy, examples.returnPolicy);
  files.set(hosted, examples.returnTest + examples.returnRegex);
  const clean = auditReferences(files);
  expect(clean.unresolved).toEqual([]);
  expect(clean.pbxRegistrations).toHaveLength(11);
  expect(
    clean.references.filter((r) => r.kind === "return_to_ai"),
  ).toHaveLength(4);
  for (const wrong of [
    examples.returnTest.replace("callcenter/voice", "other"),
    examples.returnTest.replace("${encodeURIComponent(targetSessionId)}", ""),
    examples.returnTest.replace("return-to-ai`", "return-to-ai` + '/extra'"),
    examples.returnTest + examples.template,
  ]) {
    files.set(hosted, wrong + ";" + examples.returnRegex);
    expect(auditReferences(files).unresolved).toMatchObject([{ file: hosted }]);
  }
  add(examples.returnRoute.replace("Post", "Get"));
  files.set(policy, examples.returnPolicy.replace("management", "other"));
  files.set(
    hosted,
    examples.returnTest.replace("return-to-ai", "return-to-ai/extra") +
      examples.returnRegex.replace("ai$", "ai"),
  );
  expect(auditReferences(files).unresolved).toHaveLength(4);
  add(examples.returnRoute.replace("return-to-ai", "return-to-ai-extra"));
  expect(auditReferences(files).unresolved).toHaveLength(4);
});

it("recognizes only the observer's negative assertion and still reports adjacent old calls", () => {
  const files = fixture();
  const observer =
    "tests/d2/voice-customer-service/loopback-and-scenarios.test.mjs";
  const check = (body: string) => {
    files.set(observer, "function check(){" + body + "}");
    return auditReferences(files).unresolved;
  };
  expect(check(examples.negative)).toHaveLength(0);
  expect(check(examples.negative + examples.template)).toHaveLength(1);
  expect(check(examples.negative.replace('"other"', '"handoff"'))).toHaveLength(
    2,
  );
  expect(
    check(examples.negative.replace("deepEqual", "notDeepEqual")),
  ).toHaveLength(2);
  expect(
    check(examples.negative.replace("invalid);", "invalid); fetch(invalid);")),
  ).toHaveLength(2);
  // A call inside an interpolation is executed before the assertion.
  expect(
    check(examples.negative.replace("${session}", examples.nestedCall)),
  ).toHaveLength(2);
});

it("reports a single changed positive endpoint alongside the rejection table", () => {
  const files = fixture();
  const observer =
    "tests/d2/voice-customer-service/loopback-and-scenarios.test.mjs";
  const fault = "tests/e2e/voice-audio/faults/fault-api-controls.test.mjs";
  files.set(
    observer,
    "function check(){" + examples.negative + "}\n" + examples.observerRoute,
  );
  files.set(fault, examples.faultRoute);
  expect(auditReferences(files).unresolved).toEqual([]);
  for (const file of [observer, fault]) {
    const original = files.get(file)!;
    for (const suffix of ["", "/h/pbx-unknown", "/h/pbx-drop/extra"]) {
      files.set(
        file,
        original.replace(/\/h\/pbx-(?:dial-origin|media-ack)/, suffix),
      );
      expect(auditReferences(files).unresolved).toMatchObject([
        {
          file,
          line: file === observer ? 2 : 1,
          rule: "route",
          kind: "test_dependency",
        },
      ]);
    }
    files.set(file, original);
  }
});

const audio = "tests/e2e/voice-audio/";
const seat = audio + "asterisk/isolated/api-seat.mjs";
const seatTest = audio + "scenario/api-seat.test.mjs";
const triggers = audio + "scenario/audio-triggers.mjs";
const execution = audio + "scenario/trigger-execution.test.mjs";
const ackPost = `export function createSeatProbe({ api, gate }) {
  async function signal(name, { session, handoff, capability, live = true }) {
    const response = await fetch(${examples.ackUrl}, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: gate.workload(),
        "x-drts-voice-capability": \`Bearer \${capability}\`,
      },
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify({ mediaAckVersion: 1 }),
    });
  }
}`;
const clipPlan = `const ROWS = {
  "VA-H06": { turns: [${examples.firstClip}, onPrompt("withdrawHandoff", source)] },
  "VA-H07": { turns: [${examples.firstClip}] },
  "VA-H09": { turns: [...bookThenConfirm(), ${examples.promptClip}] },
  "VA-H11": { turns: [${examples.firstClip}] },
};`;
const clipTest = `test("H06", async (t) => {
  const plan = await published.prepare("VA-H06");
  const result = await h.ends();
  ${examples.clipAssertion}
});`;

it("keeps all eight isolated media and caller clip references visible at exit 0", () => {
  const files = fixture();
  files.set(seat, examples.ackRegex + "\n" + ackPost);
  files.set(seatTest, examples.ackPath);
  files.set(triggers, clipPlan);
  files.set(execution, clipTest);
  const { references, unresolved, issues, retiredFactories } = checkFixture(
    files,
    0,
  );
  expect(issues).toEqual([]);
  expect(unresolved).toEqual([]);
  expect(retiredFactories).toBe(13);
  const hits = references.filter(({ file }) => file.startsWith(audio));
  expect(hits.map(({ file, rule, kind }) => [file, rule, kind])).toEqual([
    [seat, "route", "isolated_media_ack"],
    [seat, "route", "isolated_media_ack"],
    [seatTest, "route", "isolated_media_ack"],
    ...Array(4).fill([triggers, "compat", "caller_clip_role"]),
    [execution, "compat", "caller_clip_role"],
  ]);
});

it("accepts reordered shorthand inputs and distinguishes property keys from bindings", () => {
  const code = ackPost.replace(
    "{ api, gate }) {",
    "{ gate, directory, api }) { const { api: base } = config; log.gate = gate;",
  );
  expect(auditReferences(new Map([[seat, code]])).references).toMatchObject([
    { file: seat, rule: "route", kind: "isolated_media_ack" },
  ]);
});

it.each([
  "{ alternateApi: api, gate }",
  "{ api, otherGate: gate }",
  "{ api: api, gate }",
  "{ gate }",
  "{ api }",
  "{ api, gate, api }",
  "{ api, gate, session }",
  "{ api, gate, fetch }",
  "{ api = send(), gate }",
  "{ api, gate = send() }",
  "{ api, gate, directory = send() }",
  "{ api, gate, options: { directory = send() } }",
  "{ api, gate, [send()]: extra }",
  "{ api, gate, ...rest }",
  "{ api, gate } = send()",
  "...{ api, gate }",
  "{ api, gate }, extra",
  "api, gate",
])(
  "reports only the ACK POST for changed probe parameters %s",
  (parameters) => {
    const files = fixture();
    const code = ackPost.replace("{ api, gate }", parameters);
    files.set(seat, examples.ackRegex + "\n" + code);
    const { references, unresolved } = checkFixture(files, 1);
    const hits = references.filter((r) => r.file === seat);
    expect(hits.map((r) => r.kind)).toEqual([
      "isolated_media_ack",
      "test_dependency",
    ]);
    expect(unresolved).toEqual([hits[1]]);
  },
);

it.each([
  ["async function signal", "api = alternateApi;"],
  ["async function signal", "var gate = other;"],
  ["async function signal", "if (other) ({ api } = other);"],
  ["async function signal", "const watch = () => (gate = other);"],
  ["async function signal", "const fetch = send;"],
  ["const response", "const api = alternateApi;"],
  ["const response", "const { other: gate } = options;"],
  ["const response", "function gate() {}"],
  ["const response", "session = other;"],
  ["const response", "var handoff;"],
  ["const response", "capability ??= send();"],
  ["const response", "({ id: handoff } = other);"],
  ["const response", "[session, ...capability] = other;"],
  ["const response", "for (api of endpoints) break;"],
  ["const response", "++handoff;"],
  ["const response", "gate.workload = send;"],
  ["const response", "delete gate.workload;"],
  ["const response", "const encodeURIComponent = send;"],
])(
  "keeps the gate regex when a binding changes before %s with %s",
  (before, change) => {
    const code = ackPost.replace(before, change + " " + before);
    const { references, unresolved } = auditReferences(
      new Map([[seat, examples.ackRegex + "\n" + code]]),
    );
    expect(references.map((r) => r.kind)).toEqual([
      "isolated_media_ack",
      "test_dependency",
    ]);
    expect(unresolved).toEqual([references[1]]);
  },
);

it.each([
  [seat, examples.ackRegex, "MEDIA_ACK", "OTHER"],
  [seat, examples.ackRegex, "const", "let"],
  [seat, examples.ackRegex, "const", "await using"],
  [seat, examples.ackRegex, "const", "export const"],
  [seat, examples.ackRegex, "pbx-media-ack$", "pbx-media-ack"],
  [seat, examples.ackRegex, "([^/]+)", "(.*)"],
  [seat, ackPost, "${api}", "${other}"],
  [seat, ackPost, "session)", "other)"],
  [seat, ackPost, "handoff)", "handoffId)"],
  [seat, ackPost, "pbx-media-ack", "pbx-media-ack/extra"],
  [seat, ackPost, "signal(", "other("],
  [seat, ackPost, "createSeatProbe(", "other("],
  [seat, ackPost, "export function", "function"],
  [seat, ackPost, "export function", "export async function"],
  [seat, ackPost, "export function", "export function*"],
  [seat, ackPost, "session, handoff,", "session: handoff, handoff: session,"],
  [seat, ackPost, "const response", "let response"],
  [seat, ackPost, "const response", "await using response"],
  [seat, ackPost, "await fetch", "await other"],
  [seat, ackPost, "fetch(", "fetch?.("],
  [seat, ackPost, "POST", "GET"],
  [seat, ackPost, "POST", "P OST"],
  [seat, ackPost, 'method: "POST"', 'method: "POST", ...rest'],
  [seat, ackPost, 'method: "POST"', 'method: "POST", ["method"]: "GET"'],
  [seat, ackPost, 'method: "POST"', 'method: "POST", m\\u0065thod: "GET"'],
  [seat, ackPost, "mediaAckVersion: 1", "mediaAckVersion: send()"],
  [seat, ackPost, "});", "}, extra);"],
  [seatTest, examples.ackPath, "ACK_PATH", "OTHER"],
  [seatTest, examples.ackPath, "const", "var"],
  [seatTest, examples.ackPath, "const", "await using"],
  [seatTest, examples.ackPath, "handoff/pbx", "h/pbx"],
  [seatTest, examples.ackPath, "pbx-media-ack", "pbx-other"],
  [seatTest, examples.ackPath, "callcenter/voice", "other"],
  [triggers, clipPlan, "VA-H06", "VA-H05"],
  [triggers, clipPlan, "first(", "forward("],
  [triggers, clipPlan, "askForAgent()", "askForAgent(command)"],
  [triggers, clipPlan, "askForAgent()", "askForAgent(), send()"],
  [triggers, clipPlan, "turns: [", "turns: [other(), "],
  [triggers, clipPlan, "turns:", "commands:"],
  [triggers, clipPlan, "...bookThenConfirm()", "send()"],
  [triggers, clipPlan, "operation_accepted", "operation_rejected"],
  [triggers, clipPlan, 'onPrompt("request', 'first("request'],
  [execution, clipTest, "deepEqual", "notDeepEqual"],
  [execution, clipTest, "deepEqual(", "deepEqual?.("],
  [execution, clipTest, "commands", "other"],
  [execution, clipTest, "=> role", "=> invoke(role)"],
  [execution, clipTest, "withdrawHandoff", "other"],
  [execution, clipTest, "0, clips", "1, clips"],
  [execution, clipTest, "clips))", "clips), send())"],
  [execution, clipTest, "test(", "invoke("],
  [execution, clipTest, "test(", "test?.("],
  [execution, clipTest, "VA-H06", "VA-H07"],
  [execution, clipTest, "h.ends()", "send()"],
  [
    execution,
    clipTest,
    examples.clipAssertion,
    `assert.throws(() => { ${examples.clipAssertion} });`,
  ],
] as const)("reports changed reference %# in %s", (file, code, from, to) => {
  const files = fixture();
  const changed = code.replace(from, to);
  expect(changed).not.toBe(code);
  files.set(file, changed);
  expect(auditReferences(files).unresolved).toMatchObject([
    { file, kind: "test_dependency" },
  ]);
});

it.each([
  [seat, `function local() { ${examples.ackRegex} }`],
  [seatTest, examples.ackRegex],
  [seat, examples.ackPath],
  [triggers, `const ROWS = { "VA-H06": { turns: [${examples.promptClip}] } };`],
  [triggers, examples.firstClip],
  [triggers, clipTest],
  [execution, "run(() => " + examples.clipAssertion.slice(0, -1) + ");"],
  [audio + "scenario/other.mjs", clipTest],
] as const)("rejects lookalike %# in %s", (file, text) => {
  const files = fixture();
  files.set(file, text);
  expect(auditReferences(files).unresolved).toMatchObject([{ file }]);
});

it("never masks a neighbouring old call or changes a mutable table into role data", () => {
  const files = fixture();
  files.set(seat, examples.ackRegex + examples.oldCall);
  files.set(seatTest, examples.ackPath + examples.template);
  files.set(triggers, clipPlan + examples.template + ";" + examples.oldCall);
  files.set(execution, clipTest + examples.oldCall);
  const { unresolved } = checkFixture(files, 1);
  expect(unresolved.map(({ file, rule }) => [file, rule])).toEqual([
    [seat, "compat"],
    [seatTest, "route"],
    [triggers, "route"],
    [triggers, "compat"],
    [execution, "compat"],
  ]);
  for (const prefix of ["let", "export const", "await using"]) {
    files.set(triggers, clipPlan.replace("const", prefix));
    expect(
      auditReferences(files).unresolved.filter((r) => r.file === triggers),
    ).toHaveLength(4);
  }
});

function repository() {
  const cwd = mkdtempSync(join(tmpdir(), "a03-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  function git(...args: string[]) {
    return execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      {
        cwd,
        timeout: 5000,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    ).trim();
  }
  function write(file: string, text: string | Buffer) {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  function commit() {
    git("add", "-f", ".");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  }
  function check(args: string[], status: number) {
    const result = runCleanup(args, cwd);
    expect(result.status, result.stderr).toBe(status);
    expect(result.stdout + result.stderr).not.toContain("private-marker");
    if (status === 2) expect(result.stdout).toBe("");
    else expect(result.stderr).toBe("");
    return result.stdout;
  }
  git("init", "-q");
  return { git, write, commit, check, cwd };
}

const operations = "docs/operations.md";
const compatFile = "apps/voice-media-worker/src/dialogue/compat.ts";
const casesFile = "tests/fixtures/voice-customer-service/cases-86.json";
const indexFile =
  "tests/integration/voice-customer-service/w7-journey-geo/case-index.json";

// Compare the in-memory classifiers with the complete report from a real,
// isolated Git object. Each case must change the exit status on its own.
function checkFixture(files: Map<string, string>, status: number) {
  const { write, commit, cwd } = repository();
  for (const [file, text] of files) write(file, text);
  const sha = commit();
  const result = runCleanup([sha, "--expect", sha], cwd);
  const { rows, issues } = auditInventory(files);
  const audit = auditReferences(files);
  const report = JSON.parse(result.stdout);
  expect(rows).toHaveLength(53);
  expect(report.sha).toBe(sha);
  expect(report.inventory).toEqual(rows);
  expect(report.issues).toEqual(issues);
  expect(report.unresolved).toEqual(audit.unresolved);
  expect(report.pbxRegistrations).toHaveLength(11);
  expect(result.stdout).not.toContain("private-marker");
  expect(result.stderr).toBe("");
  expect.soft(result.status).toBe(status);
  return { rows, ...audit, inventoryIssues: issues };
}

it.each([
  ["I03", "**直接確認**：尚未處置"],
  ["I03", "**直接確認**：待確認"],
  ["I04", "**直接確認**：`TODO` pending review"],
  ["I14", "核對結果：**[待確認](https://example.invalid)**，需要核對"],
  ["N05", "__直接確認__ : TBD before release"],
  ["N18", "直接確認：尚未取得來源證據"],
  ["D02", "**直接確認**：未處置，等待確認"],
])("rejects labelled evidence %s %s with exit 1", (id, value) => {
  const files = fixture();
  files.set(
    dispositionFile,
    files
      .get(dispositionFile)!
      .replace(new RegExp("^\\| " + id + " .*?$", "m"), (row) =>
        row
          .replace("VCS-DEMO-001", "VCS-COMPOSE-001")
          .replace("evidence private-marker", value),
      ),
  );
  const { inventoryIssues, rows, unresolved } = checkFixture(files, 1);
  expect(inventoryIssues).toEqual([id + ":disposition"]);
  expect(
    rows.filter((row) => row.disposition === null).map((row) => row.id),
  ).toEqual([id]);
  expect(unresolved).toEqual([]);
});

it.each([
  [operations, examples.deploy, "engine", ["document_dependency"]],
  [operations, examples.afterCache, "route", ["document_dependency"]],
  [operations, examples.constructor, "classifier", ["document_dependency"]],
  [
    compatFile,
    examples.directive,
    "classifier",
    ["source_dependency", "source_dependency"],
  ],
  [
    casesFile,
    examples.mixed,
    "policy",
    ["regression_guard", "test_dependency"],
  ],
  [
    indexFile,
    examples.repeated,
    "policy",
    ["test_dependency", "regression_guard"],
  ],
] as const)(
  "reports each %s %s dependency with exit 1",
  (file, content, rule, kinds) => {
    const files = fixture();
    files.set(file, content);
    const { inventoryIssues, references, unresolved } = checkFixture(files, 1);
    expect(inventoryIssues).toEqual([]);
    const hits = references.filter((ref) => ref.file === file);
    expect(hits.map((ref) => ref.kind)).toEqual(kinds);
    expect(hits.every((ref) => ref.rule === rule)).toBe(true);
    expect(unresolved).toEqual(
      hits.filter((ref) => ref.kind.endsWith("_dependency")),
    );
    if (file === casesFile)
      expect(hits.map((ref) => ref.column)).toEqual([26, 48]);
  },
);

it("keeps an adjacent command separate from a later removal and an inventory path", () => {
  const files = fixture();
  files.set(operations, examples.decorator + "\n" + examples.adjacent);
  files.set(
    manifestFile,
    JSON.stringify({ tasks: [], paths: JSON.parse(examples.manifestEntries) }),
  );
  const { references, unresolved } = auditReferences(files);
  expect(
    references
      .filter((ref) => ref.file === operations || ref.file === manifestFile)
      .map((ref) => ref.kind),
  ).toEqual([
    "task_metadata",
    "config_or_script",
    "document_dependency",
    "document_dependency",
    "historical_document",
  ]);
  expect(unresolved.map((ref) => ref.rule)).toEqual([
    "engine",
    "route",
    "route",
  ]);
});

it("checks each command in the active section separately from nearby history and comments", () => {
  const files = fixture();
  files.set(
    operations,
    [
      examples.pastExamples,
      examples.guide,
      examples.sameLine,
      examples.code,
      "```yaml",
      "env:",
      examples.deployComment,
      "```",
    ].join("\n"),
  );
  const { references, unresolved } = auditReferences(files);
  expect(
    references.filter((hit) => hit.file === operations).map((hit) => hit.kind),
  ).toEqual([
    "historical_document",
    "historical_document",
    "pbx_child",
    "historical_document",
    "document_dependency",
    "document_dependency",
    "comment",
    "document_dependency",
    "comment",
  ]);
  expect(unresolved.map((hit) => hit.rule)).toEqual([
    "route",
    "policy",
    "engine",
  ]);
});

it("preserves historical examples, targeted removals, inactive references and guards with exit 0", () => {
  const files = fixture();
  files.set(operations, examples.pastExamples + "\n" + examples.retired);
  files.set(compatFile, "// " + examples.directive + "\n" + examples.directive);
  files.set(casesFile, examples.guardOnly);
  const { inventoryIssues, references, unresolved } = checkFixture(files, 0);
  expect(inventoryIssues).toEqual([]);
  expect(unresolved).toEqual([]);
  for (const [file, kind, count] of [
    [operations, "historical_document", 4],
    [compatFile, "comment", 4],
    [casesFile, "regression_guard", 1],
  ] as const)
    expect(
      references.filter((ref) => ref.file === file && ref.kind === kind),
    ).toHaveLength(count);
});

it("reads the exact commit, refuses missing evidence and never substitutes HEAD, replacements, the index or local files", () => {
  const { git, write, commit, check, cwd } = repository();
  const files = fixture();
  for (const [file, text] of files) write(file, text);
  const clean = commit();
  const report = JSON.parse(check([clean, "--expect", clean], 0));
  expect(report).toMatchObject({
    sha: clean,
    independent_review_required: true,
    full_acceptance_pass_credit: false,
    issues: [],
    unresolved: [],
  });
  expect(report.inventory).toHaveLength(53);
  expect(report.pbxRegistrations).toHaveLength(11);
  write(".gitattributes", "tests/*.mjs export-ignore\n");
  write("tests/bad.mjs", examples.template);
  write(".env.example", examples.env);
  write(dispositionFile, files.get(dispositionFile)!.replace(/^.*I03.*$/m, ""));
  const dirty = commit();
  git("replace", clean, dirty);
  write("tests/bad.mjs", "// clean");
  git("add", "tests/bad.mjs");
  write(".env.example", "");
  write("untracked.ts", examples.import);
  expect(JSON.parse(check([clean], 0))).toEqual(report);
  const findings = JSON.parse(check([dirty], 1));
  expect(findings.issues).toContain("I03:disposition");
  expect(findings.unresolved.map((r: { file: string }) => r.file)).toEqual([
    ".env.example",
    "tests/bad.mjs",
  ]);
  for (const args of [
    [],
    ["HEAD"],
    [clean.slice(0, 10)],
    ["private-marker"],
    ["0".repeat(40)],
    [git("rev-parse", "HEAD^{tree}")],
    [clean, "--expect", dirty],
  ])
    check(args, 2);
  write("broken.ts", examples.damage);
  check([commit()], 2);
  write("broken.ts", Buffer.from([255]));
  check([commit()], 2);
  // Remove only a synthetic loose object. The clean commit and the
  // working tree still exist, so any fallback would give a false result.
  const blob = git("rev-parse", "HEAD:apps/core.ts");
  rmSync(join(cwd, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  check([clean], 2);
}, 60_000);

it("binds the return management test to its exact method and assertion", () => {
  const files = fixture();
  const auth = "apps/api/tests/unit/voice-worker-route-auth.test.ts";
  for (const invalid of [
    examples.managementAssertion.replace("POST", "GET"),
    examples.managementAssertion.replace("POST", "P OST"),
    examples.managementAssertion.replace(
      "toContainEqual",
      "not.toContainEqual",
    ),
    examples.managementAssertion.replace("returnHandoffToAi", "other"),
    examples.managementAssertion.replace("return-to-ai", "return-to-ai/extra"),
    examples.managementAssertion + examples.template,
  ]) {
    files.set(auth, invalid);
    expect(auditReferences(files).unresolved).toHaveLength(1);
  }
  files.set(auth, examples.managementAssertion);
  expect(auditReferences(files).unresolved).toEqual([]);
});
