import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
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
  env: "LeGaCy_VoiCe_MODE=private-marker",
  flag: 'const cfg = process.env["Voice_Engine_V2"]',
  yaml: "env: {INTENT_ROUTING_ENABLED: true}",
  json: '{"Classifier_Fallback":"private-marker"}',
  dormant:
    '/** DRTS_REALTIME_TOOLS */\nexport const target = "INSERT INTO voice.intent";',
  doc: "歷史版本已移除 VoiceIntentRouter",
  runbook: "export VOICE_ENGINE_V1=private-marker",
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

it("reads the exact commit, refuses missing evidence and never substitutes HEAD, replacements, the index or local files", () => {
  const cwd = mkdtempSync(join(tmpdir(), "a03-"));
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
  try {
    git("init", "-q");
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
    write(
      dispositionFile,
      files.get(dispositionFile)!.replace(/^.*I03.*$/m, ""),
    );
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
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60_000);
