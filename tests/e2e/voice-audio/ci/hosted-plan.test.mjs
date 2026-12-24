import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
import { EXECUTION_ENVELOPE } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  LIVE,
  VERSION,
  artifactRef,
  digestBytes,
  fixtureSha256,
  manifestBytes,
  manifestSha256,
} from "../evidence/format.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

const { preflightHostedPlan } = await import("./hosted-plan.mjs");
const { preflightProvider, pricingSha256 } =
  await import("../provider/preflight.mjs");
const { loadSmokePlan } = await import("../compose/smoke-plan.mjs");
const { parseRequest } = await import("./run-offline.mjs");

const candidateSha = "ab".repeat(20);
const otherSha = "cd".repeat(20);
const now = "2026-12-15T12:00:00.000Z";
const validFrom = "2026-12-15T11:00:00.000Z";
const validUntil = "2026-12-15T13:00:00.000Z";
const id = (label) => digestBytes("fixture:" + label);
const modules = Buffer.from("synthetic PBX manifest");

function proposal() {
  return {
    cases: ["VA-R03"],
    projectIdHash: id("project"),
    runnerIdHash: id("runner"),
    runtimePrincipalHash: id("principal"),
    dataScope: "isolated_synthetic",
    validFrom,
    validUntil,
    scope: {
      candidateSha,
      candidateIdHash: id("candidate"),
      apiImageDigest: "sha256:" + id("api"),
      workerImageDigest: "sha256:" + id("worker"),
      pbxPackageDigest: "sha256:" + id("pbx"),
      pbxModuleManifest: artifactRef(digestBytes(modules)),
      schemaVersion: "1",
      migrationSha256: id("migration"),
      fixtureSha256,
      dataSha256: id("data"),
      configSha256: id("config"),
      corpusSha256: id("corpus"),
      promptSha256: id("prompt"),
      toolSchemaSha256: id("tools"),
      environment: "isolated_hosted",
      runNamespaceHash: id("namespace"),
      evidenceClass: LIVE,
      provider: "gemini_live",
      model: "gemini-live-2.5-flash-native-audio",
      region: "us-central1",
      protocol: "v1beta1",
      profile: LIVE,
      audioProfile: {
        codec: "PCMU",
        sampleRateHz: 8000,
        channels: 1,
        packetizationMs: 20,
      },
      costCeilingUsdMicros: 1_000_000,
      pricingSha256,
    },
  };
}

// Only simulate the independent controller and its byte store. No hosted
// code may derive approval, timestamps or pricing validity from a proposal.
function fixture(run = proposal()) {
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("approver"),
    run: structuredClone(run),
  };
  const executionAuthorization = artifactRef(manifestSha256(receipt));
  const control = {
    event: "workflow_dispatch",
    candidateSha,
    checkoutSha: candidateSha,
    provider: { now, receipt, executionAuthorization },
    pricing: { sha256: pricingSha256, validFrom, validUntil },
    artifacts: new Map([
      [executionAuthorization.uri, manifestBytes(receipt)],
      [run.scope.pbxModuleManifest.uri, modules],
    ]),
  };
  const request = {
    candidateSha,
    profile: LIVE,
    provider: { run, output: [] },
  };
  return { request, control };
}

function evaluate({ request, control }) {
  return preflightHostedPlan(request, control);
}

function rejected(pair, reason) {
  assert.deepEqual(evaluate(pair), {
    ok: false,
    liveAuthorized: false,
    livePasses: 0,
    reason,
  });
}

function free(event, profile) {
  return {
    request: { candidateSha, profile },
    control: { event, candidateSha, checkoutSha: candidateSha },
  };
}

test("missing, denied, substituted and self-supplied approval cannot authorize D2", () => {
  const pair = fixture();
  delete pair.control.provider;
  rejected(pair, "invalid_authorization");
  for (const key of ["executionAuthorization", "receipt", "now"]) {
    const incomplete = fixture();
    delete incomplete.control.provider[key];
    rejected(incomplete, "invalid_authorization");
  }
  const denied = fixture();
  denied.control.provider.receipt.decision = "denied";
  rejected(denied, "invalid_authorization");
  const substituted = fixture();
  substituted.control.provider.receipt.approverIdHash = id("another");
  rejected(substituted, "authorization_digest_mismatch");
  const injected = fixture();
  injected.request.provider.run.scope.executionAuthorization =
    injected.control.provider.executionAuthorization;
  rejected(injected, "invalid_request");
  pair.request.provider.receipt = fixture().control.provider.receipt;
  rejected(pair, "invalid_request");
});

test("only the exact checkout, candidate, run and independent receipt can agree", () => {
  for (const key of ["candidateSha", "checkoutSha"]) {
    const pair = fixture();
    pair.control[key] = otherSha;
    rejected(pair, "candidate_mismatch");
  }
  const pair = fixture();
  pair.request.candidateSha = otherSha;
  rejected(pair, "candidate_mismatch");

  const run = proposal();
  run.scope.candidateSha = otherSha;
  rejected(fixture(run), "candidate_mismatch"); // even with a matching receipt
  const changed = fixture();
  changed.request.provider.run.scope.candidateSha = otherSha;
  rejected(changed, "authorization_scope_mismatch");
  for (const sha of ["dev", "abcdef0", "A".repeat(40), "0".repeat(40)]) {
    const invalid = free("pull_request", "D1_contract_unit");
    invalid.request.candidateSha =
      invalid.control.candidateSha =
      invalid.control.checkoutSha =
        sha;
    assert.equal(evaluate(invalid).ok, false);
  }
});

test("current schedule digest alone is insufficient for absent, expired or unbound pricing", () => {
  const pair = fixture();
  delete pair.control.pricing;
  rejected(pair, "pricing_unverified");
  for (const change of [
    { validUntil: now },
    { validFrom: validUntil },
    { validFrom: "yesterday" },
    { validUntil: "2026-02-30T12:00:00.000Z" },
    { sha256: id("other") },
    { rate: 0 },
  ]) {
    const stale = fixture();
    Object.assign(stale.control.pricing, change);
    assert.equal(
      preflightProvider(stale.request.provider, stale.control.provider).ok,
      true,
    );
    rejected(stale, "pricing_unverified");
  }
});

test("provider enforces its own model, pricing digest and micro-USD ceiling", () => {
  const { request, control } = fixture();
  const { reservedUsdMicros } = preflightProvider(
    request.provider,
    control.provider,
  );
  const run = proposal();
  run.scope.costCeilingUsdMicros = reservedUsdMicros;
  assert.equal(evaluate(fixture(run)).ok, true);
  run.scope.costCeilingUsdMicros--;
  rejected(fixture(run), "budget_exhausted");
  run.scope.costCeilingUsdMicros = 5_000_001;
  rejected(fixture(run), "invalid_cost_ceiling");
  for (const change of [
    { pricingSha256: id("old") },
    { model: "unknown" },
    { protocol: "ga" },
    { region: "unknown" },
  ]) {
    const changed = proposal();
    Object.assign(changed.scope, change);
    rejected(fixture(changed), "budget_unverified");
  }
  const missing = proposal();
  delete missing.scope.pricingSha256;
  rejected(fixture(missing), "budget_unverified");
  rejected(fixture({ ...proposal(), cases: ["VA-B01"] }), "budget_unverified");
});

test("controlled receipt, PBX and trace bytes must all resolve locally and match", () => {
  const pair = fixture();
  const bytes = Buffer.from("synthetic trace");
  const trace = artifactRef(digestBytes(bytes));
  pair.request.provider.output.push({ caseId: "VA-R03", trace });
  rejected(pair, "artifact_unverified");
  pair.control.artifacts.set(trace.uri, bytes);
  assert.equal(evaluate(pair).verifiedArtifactCount, 3);
  for (const uri of pair.control.artifacts.keys()) {
    const tampered = structuredClone(pair);
    tampered.control.artifacts.set(uri, Buffer.from("wrong bytes"));
    rejected(tampered, "artifact_unverified");
    tampered.control.artifacts.delete(uri);
    rejected(tampered, "artifact_unverified");
  }
  pair.control.artifacts.set(artifactRef(id("extra")).uri, bytes);
  rejected(pair, "artifact_unverified");
  delete pair.control.artifacts;
  rejected(pair, "artifact_unverified");
});

test("authorization and rate validity must both cover the entire bounded task", () => {
  for (const time of ["2026-12-15T10:59:59.999Z", validUntil]) {
    const pair = fixture();
    pair.control.provider.now = time;
    rejected(pair, "outside_authorization_window");
  }
  const duration = EXECUTION_ENVELOPE.taskTimeoutSeconds * 1000;
  const boundary = new Date(Date.parse(now) + duration).toISOString();
  const short = new Date(Date.parse(boundary) - 1).toISOString();
  const pair = fixture({ ...proposal(), validFrom: now, validUntil: boundary });
  Object.assign(pair.control.pricing, { validFrom: now, validUntil: boundary });
  assert.equal(evaluate(pair).ok, true);
  pair.control.pricing.validUntil = short;
  rejected(pair, "insufficient_window");
  rejected(
    fixture({ ...proposal(), validUntil: short }),
    "insufficient_window",
  );
});

test("PR and manual profiles stay separate and cannot smuggle provider inputs", () => {
  const pr = "pull_request";
  const manual = "workflow_dispatch";
  for (const [event, profile] of [
    [pr, "D1_contract_unit"],
    [manual, "D1_contract_unit"],
    [pr, "D1_real_db"],
    [manual, "media_only_deterministic"],
  ]) {
    const pair = free(event, profile);
    assert.deepEqual(evaluate(pair), {
      ok: true,
      reason: null,
      profile,
      candidateSha,
      evidenceVersion: VERSION,
      smokePlanSha256: manifestSha256(loadSmokePlan()),
      livePasses: 0,
      liveAuthorized: false,
    });
    pair.request.provider = fixture().request.provider;
    rejected(pair, "invalid_request");
    delete pair.request.provider;
    pair.control.provider = fixture().control.provider;
    rejected(pair, "invalid_request");
  }
  rejected(free(pr, "media_only_deterministic"), "invalid_trigger");
  rejected(free(manual, "D1_real_db"), "invalid_trigger");
  for (const event of [pr, "push", "pull_request_target", "schedule"]) {
    const pair = fixture();
    pair.control.event = event;
    rejected(pair, event === pr ? "invalid_trigger" : "invalid_request");
  }
});

test("D3, D4, deterministic aliases and non-D2 obligations cannot select live work", () => {
  for (const profile of [
    "D3_human_audio_stratified",
    "D3_live_telephony_pstn",
    "D4_pilot_cutover",
    "D2_sip_audio_deterministic_provider",
    "D2_deterministic_media_only",
  ]) {
    rejected(free("workflow_dispatch", profile), "invalid_request");
    const run = proposal();
    run.scope.profile = profile;
    rejected(fixture(run), "invalid_profile");
    run.scope.evidenceClass = profile;
    rejected(fixture(run), "invalid_request");
  }
  for (const caseId of ["VA-R04", "VA-M05", "VA-A07", "VA-A08"]) {
    assert.equal(
      evaluate(fixture({ ...proposal(), cases: [caseId] })).ok,
      false,
    );
  }
  rejected(
    fixture({ ...proposal(), dataScope: "human_consented" }),
    "invalid_request",
  );
});

test("rejects sensitive output, untrusted URI, out-of-scope case and arbitrary overrides without echo", () => {
  for (const change of [
    { transcript: "synthetic" },
    { raw_payload: "synthetic" },
    { trace: { sha256: id("trace"), uri: "https://example.invalid/trace" } },
    { caseId: "VA-R06" },
  ]) {
    const pair = fixture();
    pair.request.provider.output.push({
      caseId: "VA-R03",
      trace: artifactRef(id("trace")),
      ...change,
    });
    rejected(pair, "unsafe_output");
  }
  for (const change of [
    { event: "workflow_dispatch" },
    { pricing: {} },
    { concurrency: 2 },
    { liveAuthorized: true },
  ]) {
    const pair = fixture();
    Object.assign(pair.request, change);
    rejected(pair, "invalid_request");
  }
});

test("a matching synthetic run returns only the original estimate and plan metadata", () => {
  const openai = proposal();
  openai.cases.push("VA-R06");
  Object.assign(openai.scope, {
    provider: "openai_realtime",
    model: "gpt-realtime",
    protocol: "ga",
  });
  for (const pair of [fixture(), fixture(openai)]) {
    const { request, control } = pair;
    const estimate = preflightProvider(request.provider, control.provider);
    const before = structuredClone(pair);
    assert.deepEqual(evaluate(pair), {
      ...estimate,
      ok: true,
      reason: null,
      candidateSha,
      profile: LIVE,
      evidenceVersion: VERSION,
      smokePlanSha256: manifestSha256(loadSmokePlan()),
      liveAuthorized: false,
      livePasses: 0,
      envelope: EXECUTION_ENVELOPE,
      verifiedArtifactCount: 2,
    });
    assert.deepEqual(structuredClone(pair), before);
  }
});

const workflow = readFileSync(
  new URL("./hosted-workflow.yml.example", import.meta.url),
  "utf8",
);
const jobs = Object.fromEntries(
  workflow
    .split("\njobs:\n")[1]
    .split(/^ {2}(?=[a-z\d]+:\n)/mu)
    .filter((text) => text.trim() !== "")
    .map((text) => [text.slice(0, text.indexOf(":")), text]),
);

// The dedented body of every `run: |` block, in order.
function scripts(job) {
  return [...job.matchAll(/^( +)run: \|\n((?:\1 {2}.*\n|\n)+)/gmu)].map(
    ([, indent, body]) => body.replaceAll(`${indent}  `, ""),
  );
}

// `bash -e` is what Actions uses. `prelude` can stand in for a command.
function shell(script, env = {}, prelude = "") {
  return spawnSync("bash", ["-e", "-c", prelude + script], {
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
    timeout: 10_000,
  });
}

test("the offline job runs the single entry for the selected candidate and keeps its exit code", () => {
  const { offline } = jobs;
  const script = scripts(offline).at(-1);
  const [, missingModules] = offline.match(/^ +MISSING_MODULES: (.+)$/mu);
  const env = {
    CANDIDATE_SHA: candidateSha,
    MISSING_MODULES: missingModules,
    RUNNER_TEMP: "/runner",
  };
  const ran = shell(script, env, 'node() { printf "%s\\0" "$@"; return 7; }\n');
  assert.equal(ran.status, 7, ran.stderr);
  const [entry, ...argv] = ran.stdout.split("\0").slice(0, -1);
  assert.equal(entry, "tests/e2e/voice-audio/ci/run-offline.mjs");
  const root = new URL("../../../../", import.meta.url);
  assert.ok(existsSync(new URL(entry, root)));

  // The entry's own parser accepts the command the job would run.
  const request = parseRequest(argv, "/repo");
  assert.equal(request.candidateSha, candidateSha);
  assert.deepEqual(
    request.missingModules,
    missingModules === "none" ? [] : missingModules.split(","),
  );
  assert.deepEqual(request.sources, {
    workerSha: "/repo/apps/voice-media-worker",
    apiSha: "/repo/apps/api",
    schemaSha: "/repo/infra/migrations",
  });
  for (const directory of Object.values(request.sources))
    assert.ok(existsSync(new URL(directory.slice("/repo/".length), root)));
  assert.equal(request.out, "/runner/voice-audio-offline");
  // Both phases have to end before the job limit does.
  const [, minutes] = offline.match(/^ {4}timeout-minutes: (\d+)$/mu);
  assert.ok(
    request.collectTimeoutMs + request.runTimeoutMs < Number(minutes) * 60_000,
  );
  // An unset list must stop the job, not read as "nothing is missing".
  const unset = shell(
    script,
    { ...env, MISSING_MODULES: "" },
    'node() { printf "%s\\0" "$@"; }\n',
  );
  assert.throws(
    () => parseRequest(unset.stdout.split("\0").slice(1, -1), "/repo"),
    { path: "--missing-modules", code: "missing_input" },
  );

  assert.match(offline, /^ {4}permissions:\n {6}contents: read\n {4}env:/mu);
  assert.match(offline, /ref: \$\{\{ needs\.select\.outputs\.sha \}\}/u);
  assert.match(offline, /persist-credentials: false/u);
  assert.doesNotMatch(
    offline,
    /continue-on-error|\|\| |secrets\.|services:|upload-artifact/u,
  );
});

test("every adapter that is not connected still fails closed", () => {
  assert.deepEqual(Object.keys(jobs), [
    "select",
    "offline",
    "postgis",
    "media",
    "d2",
  ]);
  assert.match(workflow, /^permissions: \{\}$/mu);
  for (const name of ["postgis", "media", "d2"]) {
    const job = jobs[name];
    const steps = scripts(job);
    assert.equal(steps.length, job.match(/^ {6}- /gmu).length, name);
    assert.doesNotMatch(job, /uses:|permissions:|continue-on-error|secrets\./u);
    for (const script of steps) {
      const commands = script
        .split("\n")
        .filter((line) => line.trim() && !line.startsWith("#"));
      assert.deepEqual(commands, ["exit 1"], name);
      assert.equal(shell(script).status, 1, name);
    }
  }
});

// Missing-module consistency (VOICE-E2E-CI-001-DEV-23).
const repoRoot = new URL("../../../../", import.meta.url).pathname;
const voiceDir = join(repoRoot, "tests/e2e/voice-audio");
const readRepo = (path) => readFileSync(join(repoRoot, path), "utf8");

function listSourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name === "node_modules" ? [] : listSourceFiles(path);
    return /\.(mjs|ts|js)$/u.test(entry.name) && !/\.test\./u.test(entry.name)
      ? [path]
      : [];
  });
}

// Whether each module's required runtime exists, read from the actual tree.
// Each module name found in either document must have a probe here; a name
// with no probe fails the check, so a new module cannot pass unexamined.
const { FAULT_KINDS } = await import("../faults/fault-policy.mjs");
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|\s)\/\/.*$/gmu, "$1");
// A real boundary adapter imports executeFault or maps several fault kinds
// to functions. Comments never count.
function wiresFault(text) {
  const code = stripComments(text);
  if (
    /import\s*\{[^}]*\b(executeFault|createFaultBoundaries)\b[^}]*\}/u.test(
      code,
    )
  )
    return true;
  const mapped = FAULT_KINDS.filter((kind) =>
    new RegExp(
      `\\b${kind}\\s*(:\\s*(async\\s*)?(\\(|function|\\w+\\s*=>)|\\()`,
      "u",
    ).test(code),
  );
  return mapped.length > 1;
}

function delivered(exists, sources) {
  return {
    ASTERISK: () =>
      exists("tests/e2e/voice-audio/asterisk/isolated/run.mjs") &&
      exists("tests/e2e/voice-audio/asterisk/isolated/run-isolated.sh"),
    COMPOSE: () =>
      exists(".github/workflows/voice-audio-e2e.yml") &&
      !/stageFactories:\s*\{\s*\}/u.test(sources.run),
    FAULT: () => sources.faultCallers.some(wiresFault),
    RTP: () => exists("tests/e2e/voice-audio/rtp/run-isolated.sh"),
    SCENARIO: () => exists("tests/e2e/voice-audio/scenario/call-source.mjs"),
  };
}

function checkMissingModules({ workflow, readme, exists, sources }) {
  const errors = [];
  const proposal = workflow.match(/^ +MISSING_MODULES: (.+)$/mu)?.[1];
  if (!proposal) return ["workflow: MISSING_MODULES not found"];
  const listed = proposal === "none" ? [] : proposal.split(",");
  const section = readme.split("### 缺件模組")[1]?.split("\n### ")[0] ?? "";
  const rows = [...section.matchAll(/^\| ([A-Z]+) +\| (是|否) +\|(.*)\|$/gmu)];
  const table = Object.fromEntries(
    rows.map(([, name, flag, rest]) => [name, { flag, rest }]),
  );
  const tableMissing = rows.filter((r) => r[2] === "是").map((r) => r[1]);
  const sample = readme.match(/^ *--missing-modules (\S+) \\$/mu)?.[1];
  if ([...listed].sort().join() !== [...tableMissing].sort().join())
    errors.push(`workflow ${listed} differs from README table ${tableMissing}`);
  if (sample !== proposal)
    errors.push(
      `README sample ${sample ?? "(missing)"} differs from workflow ${proposal}`,
    );

  const probes = delivered(exists, sources);
  for (const name of Object.keys(probes)) {
    if (!table[name]) errors.push(`${name}: no README row`);
  }
  for (const name of new Set([...Object.keys(table), ...listed])) {
    if (name !== "none" && !probes[name])
      errors.push(`${name}: no delivery probe for this module`);
  }
  for (const [name, probe] of Object.entries(probes)) {
    const done = probe();
    if (done && listed.includes(name))
      errors.push(`${name}: required files exist but still listed missing`);
    if (!done && !listed.includes(name))
      errors.push(`${name}: required files absent but not listed missing`);
    const row = table[name];
    const absent = row?.rest.split("|").at(-1).trim() ?? "";
    if (row?.flag === "是" && (absent === "" || absent === "無"))
      errors.push(`${name}: missing row does not name what is absent`);
  }
  return errors;
}

const actualInputs = () => ({
  workflow: readRepo("tests/e2e/voice-audio/ci/hosted-workflow.yml.example"),
  readme: readRepo("tests/e2e/voice-audio/ci/README.md"),
  exists: (path) => existsSync(join(repoRoot, path)),
  sources: {
    run: readRepo("tests/e2e/voice-audio/run.mjs"),
    faultCallers: listSourceFiles(voiceDir)
      .filter((path) => !path.endsWith("faults/fault-boundaries.mjs"))
      .map((path) => readFileSync(path, "utf8")),
  },
});

test("the workflow proposal, the README table and the tree agree on missing modules", () => {
  assert.deepEqual(checkMissingModules(actualInputs()), []);
});

// Fixed documents and tree for the cases below, so a correct delivery of a real
// module does not change what they test.
const ADAPTER = 'import { executeFault } from "./fault-execution.mjs";';
function moduleInputs(missing = ["COMPOSE", "FAULT"]) {
  const value = missing.join(",") || "none";
  const names = Object.keys(delivered(() => false, {}));
  return {
    workflow: `          MISSING_MODULES: ${value}\n`,
    readme: [
      `  --missing-modules ${value} \\`,
      "### 缺件模組",
      ...names.map((name) =>
        missing.includes(name)
          ? `| ${name} | 是 | x | y |`
          : `| ${name} | 否 | x | 無 |`,
      ),
    ].join("\n"),
    exists: (path) =>
      !(missing.includes("COMPOSE") && path.endsWith("voice-audio-e2e.yml")),
    sources: {
      run: `stageFactories: {${missing.includes("COMPOSE") ? "" : " a: 1 "}},`,
      faultCallers: missing.includes("FAULT") ? [] : [ADAPTER],
    },
  };
}

test("documents updated after a correct delivery pass", () => {
  for (const missing of [["COMPOSE", "FAULT"], ["COMPOSE"], ["FAULT"], []])
    assert.deepEqual(checkMissingModules(moduleInputs(missing)), []);
});

test("a proposal that differs from the README table fails", () => {
  const input = moduleInputs();
  input.workflow = input.workflow.replace(
    /MISSING_MODULES: .+/u,
    "MISSING_MODULES: ASTERISK,COMPOSE,FAULT,RTP,SCENARIO",
  );
  assert.ok(
    checkMissingModules(input).some((e) => /differs from README/u.test(e)),
  );
});

test("a module whose files exist but is still listed missing fails", () => {
  const input = moduleInputs();
  const exists = input.exists;
  input.exists = (path) => path.endsWith("voice-audio-e2e.yml") || exists(path);
  input.sources = { ...input.sources, run: "stageFactories: { a: 1 }" };
  assert.ok(
    checkMissingModules(input).some((e) =>
      /COMPOSE: required files exist/u.test(e),
    ),
  );
});

test("a module whose files are absent but is not listed fails", () => {
  const input = moduleInputs();
  input.exists = () => false;
  assert.ok(
    checkMissingModules(input).some((e) =>
      /ASTERISK: required files absent/u.test(e),
    ),
  );
});

test("clearing the list without a delivered module fails", () => {
  const input = moduleInputs();
  input.workflow = input.workflow.replace(
    /MISSING_MODULES: .+/u,
    "MISSING_MODULES: none",
  );
  assert.ok(checkMissingModules(input).length > 0);
});

const fault = (extra) => {
  const input = moduleInputs();
  input.sources = {
    ...input.sources,
    faultCallers: [...input.sources.faultCallers, extra],
  };
  return checkMissingModules(input);
};

test("an adapter in faults/ that imports executeFault counts as delivered", () => {
  const errors = fault('import { executeFault } from "./fault-execution.mjs";');
  assert.ok(errors.some((e) => /FAULT: required files exist/u.test(e)));
});

test("an adapter that maps fault kinds to boundary functions counts as delivered", () => {
  const errors = fault(
    "export const b = () => ({ hangup: (t) => ari.hangup(t), worker_restart: async () => w.restart() });",
  );
  assert.ok(errors.some((e) => /FAULT: required files exist/u.test(e)));
});

test("a comment that only mentions executeFault is not delivery", () => {
  assert.deepEqual(fault("// executeFault is not called here yet"), []);
});

test("a blank missing column fails", () => {
  const input = moduleInputs();
  input.readme = input.readme.replace(
    /^(\| FAULT +\| 是 +\|.*\|)[^|]*\|$/mu,
    "$1  |",
  );
  assert.ok(
    checkMissingModules(input).some((e) => /FAULT: missing row/u.test(e)),
  );
});

test("a module in both documents without a probe fails", () => {
  const input = moduleInputs();
  input.workflow = input.workflow.replace(
    /MISSING_MODULES: .+/u,
    (m) => `${m},NEWMOD`,
  );
  input.readme = input.readme.replace(
    /^(\| FAULT .*)$/mu,
    "$1\n| NEWMOD   | 是   | x | y |",
  );
  assert.ok(
    checkMissingModules(input).some((e) =>
      /NEWMOD: no delivery probe/u.test(e),
    ),
  );
});

test("an adapter that imports createFaultBoundaries counts as delivered", () => {
  const errors = fault(
    'import { createFaultBoundaries } from "../faults/fault-boundaries.mjs";',
  );
  assert.ok(errors.some((e) => /FAULT: required files exist/u.test(e)));
});

test("a README table that differs from the proposal fails", () => {
  const input = moduleInputs();
  input.readme = input.readme.replace(
    /^\| FAULT \| 是 \|/mu,
    "| FAULT | 否 |",
  );
  assert.ok(
    checkMissingModules(input).some((e) => /differs from README/u.test(e)),
  );
});

test("a README sample that differs from the proposal, or is absent, fails", () => {
  for (const value of ["  --missing-modules ASTERISK \\", ""]) {
    const input = moduleInputs();
    input.readme = input.readme.replace(/^ *--missing-modules .*$/mu, value);
    const errors = checkMissingModules(input);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^README sample/u);
  }
});
