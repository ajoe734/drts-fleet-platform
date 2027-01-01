import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readCurrentCandidate } from "../../../tools/voice-d2-live-provider/prepared-case-requirements.mjs";
import { R05_PG_SERVICE_FILE } from "../../../tools/voice-d2-live-provider/r05-pending-fixture.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const WORKFLOW_PATH = join(
  REPO_ROOT,
  ".github/workflows/voice-d2-live-provider-probe.yml",
);

const FORBIDDEN_SENSITIVE_VARS = new Set([
  "DEV_GCP_RUNTIME_SERVICE_ACCOUNT",
  "VOICE_D2_SYNTHETIC_DNIS",
]);

const SENSITIVE_NAME_RE =
  /(?:SERVICE_ACCOUNT|DNIS|PHONE|EMAIL|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|CALLER_ID|MSISDN|GRANT_BASE64|CREDENTIAL|AUTH_HEADER)/i;

const EXPR_RE = /\$\{\{([\s\S]*?)\}\}/g;
const VARS_REF_RE = /\bvars\.([A-Za-z_][A-Za-z0-9_]*)\b/g;
const ENV_WITH_ASSIGN_RE = /^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/;
const SECRET_OR_VARS_FALLBACK_RE =
  /\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)\s*\|\|\s*vars\.([A-Za-z_][A-Za-z0-9_]*)\b/g;

function isSensitiveName(name) {
  return FORBIDDEN_SENSITIVE_VARS.has(name) || SENSITIVE_NAME_RE.test(name);
}

/**
 * Statically audits a GitHub Actions workflow YAML file so sensitive values
 * (including runtime service accounts, DNIS/phone numbers, emails, tokens, and
 * credentials) never enter any workflow/job/step `env`, `with`, or `run` block
 * through `vars.*` or `secrets.* || vars.*`.
 *
 * Pure YAML comment lines are ignored so documentation notes cannot mask or
 * trigger false positives.
 */
export function auditWorkflowLogPrivacy(workflowText) {
  const violations = [];
  const lines = workflowText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (/^\s*#/.test(rawLine)) continue;
    const lineNo = i + 1;

    // 1. Check any explicit `vars.<NAME>` reference in expressions or run text.
    const seenVars = new Set();
    for (const exprMatch of rawLine.matchAll(EXPR_RE)) {
      const expr = exprMatch[1];

      for (const fb of expr.matchAll(SECRET_OR_VARS_FALLBACK_RE)) {
        const [, secretName, varName] = fb;
        if (isSensitiveName(secretName) || isSensitiveName(varName)) {
          violations.push({
            line: lineNo,
            code: "sensitive_secret_vars_fallback",
            name: `${secretName}||${varName}`,
          });
        }
      }

      for (const varMatch of expr.matchAll(VARS_REF_RE)) {
        const varName = varMatch[1];
        seenVars.add(varName);
        if (isSensitiveName(varName)) {
          violations.push({
            line: lineNo,
            code: "sensitive_vars_reference",
            name: varName,
          });
        }
      }
    }

    // Catch raw `vars.<NAME>` occurrences outside `${{ ... }}` on non-comment lines.
    for (const varMatch of rawLine.matchAll(VARS_REF_RE)) {
      const varName = varMatch[1];
      if (!seenVars.has(varName) && isSensitiveName(varName)) {
        violations.push({
          line: lineNo,
          code: "sensitive_vars_reference",
          name: varName,
        });
      }
    }

    // 2. Check `KEY: ${{ ... vars.OTHER ... }}` where LHS key is sensitive.
    const assignMatch = rawLine.match(ENV_WITH_ASSIGN_RE);
    if (assignMatch) {
      const [, keyName, rhs] = assignMatch;
      if (
        isSensitiveName(keyName) &&
        /\bvars\.[A-Za-z_][A-Za-z0-9_]*\b/.test(rhs)
      ) {
        violations.push({
          line: lineNo,
          code: "sensitive_key_from_vars",
          name: keyName,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

function extractStepBlock(workflowText, stepId) {
  const lines = workflowText.split(/\r?\n/);
  const idPattern = new RegExp(`^\\s+id:\\s*${stepId}\\s*$`);
  const idIdx = lines.findIndex((line) => idPattern.test(line));
  assert.ok(idIdx > 0, `step id:${stepId} not found`);
  const stepIndent = lines[idIdx].match(/^(\s*)/)[1].length;
  let startIdx = idIdx;
  while (startIdx > 0 && !/^\s*-\s+name:/.test(lines[startIdx])) {
    startIdx -= 1;
  }
  let endIdx = lines.length;
  for (let i = idIdx + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "") continue;
    const indent = lines[i].match(/^(\s*)/)[1].length;
    if (indent <= stepIndent && /^\s*-\s+name:/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join("\n");
}

function extractStepRunScript(stepBlock, templateValues) {
  const lines = stepBlock.split(/\r?\n/);
  const runIdx = lines.findIndex((line) => /^\s+run:\s*\|\s*$/.test(line));
  assert.ok(runIdx >= 0, "run: | block not found in step");
  const bodyLines = lines.slice(runIdx + 1);
  const nonEmptyIndents = bodyLines
    .filter((line) => line.trim() !== "")
    .map((line) => line.match(/^(\s*)/)[1].length);
  const baseIndent = Math.min(...nonEmptyIndents);
  let script = bodyLines
    .map((line) => (line.trim() === "" ? "" : line.slice(baseIndent)))
    .join("\n");
  script = script.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => {
    const key = expr.trim();
    assert.ok(
      Object.prototype.hasOwnProperty.call(templateValues, key),
      `missing template value for \${{ ${key} }}`,
    );
    return templateValues[key];
  });
  assert.doesNotMatch(script, /\$\{\{/, "unexpanded workflow expression");
  return script;
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "voice-d2-log-privacy-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

test("voice-d2-live-provider-probe.yml does not expose sensitive values via vars.*", () => {
  const workflow = readFileSync(WORKFLOW_PATH, "utf8");
  const audit = auditWorkflowLogPrivacy(workflow);
  assert.deepEqual(
    audit,
    { ok: true, violations: [] },
    `workflow privacy violations: ${JSON.stringify(audit.violations)}`,
  );

  // Neither secret name may ever be read from vars.* anywhere in the file.
  assert.doesNotMatch(workflow, /\bvars\.DEV_GCP_RUNTIME_SERVICE_ACCOUNT\b/);
  assert.doesNotMatch(workflow, /\bvars\.VOICE_D2_SYNTHETIC_DNIS\b/);
  assert.doesNotMatch(
    workflow,
    /\bsecrets\.VOICE_D2_SYNTHETIC_DNIS\s*\|\|\s*vars\./,
  );

  // DNIS must come exclusively from secrets.* and remain optional for dry-run.
  assert.match(
    workflow,
    /VOICE_D2_SYNTHETIC_DNIS_VAL:\s*\$\{\{\s*secrets\.VOICE_D2_SYNTHETIC_DNIS\s*\}\}/,
  );
  assert.match(
    workflow,
    /if \[\[ -n "\$\{VOICE_D2_SYNTHETIC_DNIS_VAL:-\}" \]\]; then/,
  );

  // Runtime SA must be resolved after WIF auth via gcloud, masked before use, and
  // checked against deployer SA with no vars.* in the step header.
  const authIdx = workflow.indexOf("google-github-actions/auth@v2");
  const runtimeIdx = workflow.indexOf("id: runtime_identity");
  assert.ok(authIdx > 0, "auth step missing");
  assert.ok(runtimeIdx > authIdx, "runtime_identity must run after WIF auth");

  const runtimeStep = extractStepBlock(workflow, "runtime_identity");
  const runtimeHeader = runtimeStep.slice(0, runtimeStep.indexOf("run: |"));
  assert.doesNotMatch(runtimeHeader, /\bvars\./);
  assert.match(
    runtimeStep,
    /gcloud run services describe "drts-dev-voice-media-worker"[\s\S]*serviceAccountName/,
  );
  const maskIdx = runtimeStep.indexOf(
    "printf '::add-mask::%s\\n' \"$runtime_sa\"",
  );
  const eqCheckIdx = runtimeStep.indexOf(
    'if [[ "$runtime_sa" == "$deployer_sa" ]]; then',
  );
  const hashIdx = runtimeStep.indexOf("cli.mjs hash-principal");
  const outputIdx = runtimeStep.indexOf('echo "runtime_sa=${runtime_sa}"');
  assert.ok(maskIdx > 0, "runtime_sa add-mask missing");
  assert.ok(
    eqCheckIdx > maskIdx,
    "deployer/runtime check must follow add-mask",
  );
  assert.ok(hashIdx > maskIdx, "hash-principal must follow add-mask");
  assert.ok(
    outputIdx > hashIdx,
    "GITHUB_OUTPUT write must follow check and hash",
  );
});

test("extracted runtime_identity step masks SA before use, preserves deployer separation, and fails closed", () => {
  const workflow = readFileSync(WORKFLOW_PATH, "utf8");
  const runtimeStep = extractStepBlock(workflow, "runtime_identity");
  const script = extractStepRunScript(runtimeStep, {
    "steps.target.outputs.project_id": "synthetic-project",
    "steps.target.outputs.region": "us-central1",
    "steps.target.outputs.api_service": "synthetic-api",
  });

  function runCase({ workerSa, apiSa, deployerSa }) {
    return withTempDir((workDir) => {
      const binDir = join(workDir, "bin");
      const harnessToolsDir = join(
        workDir,
        "_harness/tools/voice-d2-live-provider",
      );
      mkdirSync(binDir, { recursive: true });
      mkdirSync(harnessToolsDir, { recursive: true });
      cpSync(join(REPO_ROOT, "tools/voice-d2-live-provider"), harnessToolsDir, {
        recursive: true,
      });
      const gcloudPath = join(binDir, "gcloud");
      writeFileSync(
        gcloudPath,
        [
          "#!/usr/bin/env bash",
          'if [[ "$1 $2 $3" == "run services describe" ]]; then',
          '  if [[ "$4" == "drts-dev-voice-media-worker" ]]; then',
          `    printf '%s\\n' ${JSON.stringify(workerSa)}`,
          "    exit 0",
          "  fi",
          '  if [[ "$4" == "synthetic-api" ]]; then',
          `    printf '%s\\n' ${JSON.stringify(apiSa)}`,
          "    exit 0",
          "  fi",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(gcloudPath, 0o755);

      const outputPath = join(workDir, "github-output.txt");
      writeFileSync(outputPath, "", "utf8");
      const res = spawnSync("bash", ["-c", script], {
        cwd: workDir,
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          GITHUB_OUTPUT: outputPath,
          DEV_WIF_SERVICE_ACCOUNT: deployerSa,
        },
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.ifError(res.error);
      const outputs = {};
      for (const line of readFileSync(outputPath, "utf8").split(/\r?\n/)) {
        if (!line) continue;
        const eq = line.indexOf("=");
        if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
      }
      return {
        status: res.status,
        stdout: res.stdout,
        stderr: res.stderr,
        outputs,
      };
    });
  }

  // Case A: worker service returns SA -> masked first, hashed, written to outputs.
  const workerRun = runCase({
    workerSa: "worker-rt@example.invalid",
    apiSa: "api-rt@example.invalid",
    deployerSa: "deployer@example.invalid",
  });
  assert.equal(workerRun.status, 0, workerRun.stderr);
  assert.deepEqual(workerRun.stdout.trim().split(/\r?\n/), [
    "::add-mask::deployer@example.invalid",
    "::add-mask::worker-rt@example.invalid",
  ]);
  assert.equal(workerRun.outputs.runtime_sa, "worker-rt@example.invalid");
  assert.equal(
    workerRun.outputs.runtime_principal_sha256,
    sha256("worker-rt@example.invalid"),
  );

  // Case B: worker service empty -> falls back to API service SA.
  const apiFallbackRun = runCase({
    workerSa: "",
    apiSa: "api-rt@example.invalid",
    deployerSa: "deployer@example.invalid",
  });
  assert.equal(apiFallbackRun.status, 0, apiFallbackRun.stderr);
  assert.equal(apiFallbackRun.outputs.runtime_sa, "api-rt@example.invalid");
  assert.equal(
    apiFallbackRun.outputs.runtime_principal_sha256,
    sha256("api-rt@example.invalid"),
  );

  // Case C: runtime SA equals deployer SA -> fails closed with no outputs.
  const samePrincipalRun = runCase({
    workerSa: "same-sa@example.invalid",
    apiSa: "",
    deployerSa: "same-sa@example.invalid",
  });
  assert.notEqual(samePrincipalRun.status, 0);
  assert.match(
    samePrincipalRun.stdout + samePrincipalRun.stderr,
    /Cloud Run runtime SA must not equal GitHub deployer SA\./,
  );
  assert.deepEqual(samePrincipalRun.outputs, {});

  // Case D: both services return empty -> fails closed with no outputs.
  const missingRun = runCase({
    workerSa: "",
    apiSa: "",
    deployerSa: "deployer@example.invalid",
  });
  assert.notEqual(missingRun.status, 0);
  assert.deepEqual(missingRun.outputs, {});
});

test("auditWorkflowLogPrivacy catches legacy vars.* leaks and bypass variants", () => {
  const cases = [
    [
      "workflow env runtime SA var",
      "env:\n  DEV_GCP_RUNTIME_SERVICE_ACCOUNT_VAR: ${{ vars.DEV_GCP_RUNTIME_SERVICE_ACCOUNT }}\n",
      "sensitive_vars_reference",
    ],
    [
      "workflow env synthetic DNIS var",
      "env:\n  VOICE_D2_SYNTHETIC_DNIS: ${{ vars.VOICE_D2_SYNTHETIC_DNIS }}\n",
      "sensitive_vars_reference",
    ],
    [
      "masking step own env header",
      "      - name: Mask\n        env:\n          DNIS: ${{ vars.VOICE_D2_SYNTHETIC_DNIS }}\n        run: echo ok\n",
      "sensitive_vars_reference",
    ],
    [
      "job env email and phone vars",
      "jobs:\n  j:\n    env:\n      OPERATOR_EMAIL: ${{ vars.OPERATOR_EMAIL }}\n",
      "sensitive_vars_reference",
    ],
    [
      "job env caller phone var",
      "jobs:\n  j:\n    env:\n      CALLER_PHONE: ${{ vars.CALLER_PHONE }}\n",
      "sensitive_vars_reference",
    ],
    [
      "step with runtime SA var",
      "        with:\n          service_account: ${{ vars.DEV_GCP_RUNTIME_SERVICE_ACCOUNT }}\n",
      "sensitive_vars_reference",
    ],
    [
      "step run inline DNIS var",
      "        run: |\n          echo '${{ vars.VOICE_D2_SYNTHETIC_DNIS }}'\n",
      "sensitive_vars_reference",
    ],
    [
      "secrets fallback to vars for DNIS",
      "        env:\n          D: ${{ secrets.VOICE_D2_SYNTHETIC_DNIS || vars.VOICE_D2_SYNTHETIC_DNIS }}\n",
      "sensitive_secret_vars_fallback",
    ],
    [
      "sensitive key assigned from generic vars",
      "        env:\n          RUNTIME_SERVICE_ACCOUNT: ${{ vars.SOME_VALUE }}\n",
      "sensitive_key_from_vars",
    ],
    [
      "other sensitive var classes",
      "env:\n  A: ${{ vars.API_TOKEN }}\n  B: ${{ vars.PRIVATE_KEY }}\n  C: ${{ vars.USER_PASSWORD }}\n  D: ${{ vars.VOICE_D2_PREPARED_GRANT_BASE64 }}\n",
      "sensitive_vars_reference",
    ],
  ];

  for (const [label, snippet, expectedCode] of cases) {
    const res = auditWorkflowLogPrivacy(snippet);
    assert.equal(res.ok, false, `expected failure for ${label}`);
    assert.ok(
      res.violations.some((v) => v.code === expectedCode),
      `${label}: expected ${expectedCode}, got ${JSON.stringify(res.violations)}`,
    );
  }
});

const pin = "private-r05-service:17";
const readbackUrl = "https://127.0.0.1:8081/private-speech";
const runtime = "worker@synthetic.invalid";
const dnis = "synthetic-dnis";
const candidate = readCurrentCandidate();
const toolSha = "b".repeat(40);
const target = { project_id: "offline-project", region: "us-central1" };

// Exercise the workflow scripts in sequence. Only checkout identity, Actions
// contexts and Cloud SDK responses are synthetic. In particular the dispatch
// parser, approval, pricing, metadata helper and deploy arguments are real.
function dispatch({
  cases = "VA-R05",
  provider = "openai_realtime",
  dryRun = false,
  version = pin,
  mode = "tts_only",
  url = readbackUrl,
  grant = "",
  versions = {},
  pgState = "ENABLED",
  hasOpenAi = true,
  syntheticDnis = dnis,
  deployFails = false,
} = {}) {
  return withTempDir((dir) => {
    const workflow = readFileSync(WORKFLOW_PATH, "utf8");
    symlinkSync(REPO_ROOT, join(dir, "_harness"), "dir");
    symlinkSync(REPO_ROOT, join(dir, "candidate"), "dir");
    writeFileSync(join(dir, "git"), '#!/bin/bash\necho "$TOOL_SHA"\n', {
      mode: 0o755,
    });
    writeFileSync(
      join(dir, "gcloud"),
      `#!/bin/bash
case "$1 $2 $3" in
  "run jobs list") ;;
  "run services describe") echo https://api.example.invalid ;;
  "services list "*) echo aiplatform.googleapis.com ;;
  "secrets describe offline-voice-openai-api-key")
    if [[ "$HAS_OPENAI" == false ]]; then echo NOT_FOUND >&2; exit 1; fi ;;
  "secrets describe "*) ;;
  "secrets versions describe")
    if [[ "$6" == private-r05-service ]]; then
      [[ "$4" == 17 ]] || exit 99
      if [[ "$PG_STATE" == "unreadable" ]]; then echo "$6" >&2; exit 1; fi
      echo "$PG_STATE"
    else echo ENABLED; fi ;;
  "run jobs deploy")
    if [[ "$DEPLOY_FAILS" == true ]]; then echo "$*" >&2; exit 17; fi
    printf '%s\\n' "$@" > deploy.args ;;
  "run jobs execute") echo offline-execution ;;
  "run jobs executions") echo '{"status":{"succeededCount":1}}' ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o755 },
    );
    const vars = {
      DEV_GCP_PROJECT_ID: target.project_id,
      DEV_GCP_REGION: target.region,
      DEV_VOICE_NATIVE_PROVIDER: provider,
      DEV_VOICE_OPENAI_KEY_VERSION: hasOpenAi ? "3" : "",
      VOICE_D2_PREPARED_GRANT_SECRET_VERSION: "private-grant:4",
      VOICE_D2_C07_PGSERVICE_SECRET_VERSION: "private-c07-service:5",
      VOICE_D2_G08_PGSERVICE_SECRET_VERSION: "private-g08-service:6",
      VOICE_D2_R06_PGSERVICE_SECRET_VERSION: "private-r06-service:7",
      VOICE_D2_R05_PGSERVICE_SECRET_VERSION: version,
      VOICE_CONFIRMATION_READBACK_MODE: mode,
      ...versions,
    };
    const secrets = {
      VOICE_D2_SYNTHETIC_DNIS: syntheticDnis,
      VOICE_CONFIRMATION_TTS_URL: url,
      VOICE_D2_PREPARED_GRANT_BASE64: grant,
    };
    const templates = {
      "steps.target.outputs.project_id": target.project_id,
      "steps.target.outputs.region": target.region,
      "steps.target.outputs.secret_prefix": "offline",
      "steps.target.outputs.api_service": "offline-api",
      "steps.target.outputs.registry": "registry.invalid",
      "steps.target.outputs.cloudsql": "offline-sql",
      "steps.runtime_identity.outputs.runtime_sa": runtime,
      "steps.runtime_identity.outputs.runtime_principal_sha256":
        sha256(runtime),
      "steps.build.outputs.digest": "sha256:" + "c".repeat(64),
      "steps.run_job.outputs.execution": "",
      "github.run_id": "1234",
    };
    // Bind plain vars/secrets and step outputs from the YAML, so removing a
    // binding or substituting another case's reference also fails this test.
    function bindings(block) {
      const env = {};
      for (const [, key, name] of block.matchAll(
        /^\s+(\w+):\s*\$\{\{\s*secrets\.(\w+) != ''\s*\}\}/gm,
      ))
        env[key] = String(Boolean(secrets[name]));
      for (const [, key, name, fallback] of block.matchAll(
        /^\s+(\w+):\s*\$\{\{\s*(?:env|vars)\.(\w+) \|\| '(\w+)'\s*\}\}/gm,
      ))
        env[key] = vars[name] || fallback;
      for (const [, key, source, name] of block.matchAll(
        /^\s+(\w+):\s*\$\{\{\s*(vars|secrets|steps\.\w+\.outputs)\.(\w+)\s*\}\}/gm,
      )) {
        env[key] =
          (source === "vars"
            ? vars[name]
            : source === "secrets"
              ? secrets[name]
              : templates[`${source}.${name}`]) ?? "";
      }
      return env;
    }
    const jobEnv = bindings(workflow.split("\n    steps:")[0]);
    function step(id, extra = {}) {
      const block = extractStepBlock(workflow, id);
      const output = join(dir, id + ".out");
      writeFileSync(output, "");
      const res = spawnSync(
        "bash",
        ["-c", extractStepRunScript(block, templates)],
        {
          cwd: dir,
          encoding: "utf8",
          timeout: 10_000,
          env: {
            PATH: `${dir}:${process.env.PATH}`,
            NODE_OPTIONS: "--preserve-symlinks-main",
            GITHUB_OUTPUT: output,
            GITHUB_RUN_ID: templates["github.run_id"],
            GITHUB_SERVER_URL: "https://example.invalid",
            GITHUB_REPOSITORY: "example/offline",
            TOOL_SHA: toolSha,
            CANDIDATE_SHA: candidate.candidate_sha,
            CASES: cases,
            DRY_RUN: String(dryRun),
            ...(id === "run_job" || id === "iam_check"
              ? {}
              : { D2_PREPARED_GRANT_BASE64: grant }),
            D2_CANDIDATE_ROOT: "candidate",
            D2_PREFLIGHT_OUT: ".artifacts/preflight.json",
            PG_STATE: pgState,
            HAS_OPENAI: String(hasOpenAi),
            DEPLOY_FAILS: String(deployFails),
            ...jobEnv,
            ...bindings(block),
            ...extra,
          },
        },
      );
      assert.ifError(res.error);
      const log =
        res.stdout
          .replace(`::add-mask::${runtime}`, "")
          .replace(`::add-mask::${dnis}`, "") + res.stderr;
      const raw = readFileSync(output, "utf8");
      for (const value of [
        version,
        "private-r05-service",
        url,
        runtime,
        dnis,
        grant,
        "private-sandbox-query",
        "private-probe",
      ]) {
        if (value)
          assert.equal(
            (log + raw).includes(value),
            false,
            `${id} leaked private data`,
          );
      }
      const outputs = {};
      for (const line of raw.trim().split("\n")) {
        const at = line.indexOf("=");
        if (at <= 0) continue;
        const key = line.slice(0, at);
        outputs[key] = line.slice(at + 1);
        templates[`steps.${id}.outputs.${key}`] = outputs[key];
      }
      return { status: res.status, outputs, log };
    }

    const job = extractStepBlock(workflow, "run_job");
    assert.match(
      job,
      /if: steps\.preflight\.outputs\.ok == 'true' && steps\.iam_check\.outputs\.ok == 'true'/,
    );
    assert.match(
      extractStepBlock(workflow, "iam_check"),
      /if: steps\.preflight\.outputs\.ok == 'true'/,
    );
    const inputs = step("inputs");
    if (inputs.status !== 0) return { inputs };
    const preflight = step("preflight");
    assert.equal(preflight.status, 0, preflight.log);
    const result = { inputs, preflight };
    if (preflight.outputs.ok !== "true") {
      assert.equal(preflight.outputs.r05_live, undefined);
      const collect = step("collect", {
        D2_JOB_BUNDLE_PATH: ".artifacts/job-sanitized-bundle.json",
        D2_COLLECT_RESULT_OUT: ".artifacts/collect-result.json",
        D2_BLOCKER_REASON: preflight.outputs.blocker_reason,
      });
      assert.equal(collect.status, 0, collect.log);
      const report = JSON.parse(
        readFileSync(
          join(dir, ".artifacts/voice-d2/case-results.json"),
          "utf8",
        ),
      );
      assert.equal(report.summary.not_run, report.summary.total);
      assert.equal(report.summary.pass, 0);
      const row = report.case_results.find((r) => r.case_id === "VA-R05");
      assert.deepEqual(
        [row.status, row.reason],
        [
          "not_run",
          inputs.outputs.cases.split(",").includes("VA-R05")
            ? preflight.outputs.blocker_reason
            : "not_selected",
        ],
      );
      return result;
    }
    result.iam = step("iam_check");
    assert.equal(result.iam.status, 0, result.iam.log);
    if (result.iam.outputs.ok !== "true") return result;
    const run = step("run_job");
    if (deployFails) {
      assert.equal(run.status, 17);
      assert.equal(run.outputs.status, "deploy_failed");
      assert.equal(run.outputs.execution, "");
      return result;
    }
    assert.equal(run.status, 0, run.log);
    assert.equal(run.outputs.status, "succeeded");
    const args = readFileSync(join(dir, "deploy.args"), "utf8")
      .trim()
      .split("\n");
    const flag = (key) => {
      assert.equal(args.filter((arg) => arg === key).length, 1);
      return args[args.indexOf(key) + 1];
    };
    result.mounts = flag("--set-secrets").split(",");
    result.settings = flag("--set-env-vars").split("@");
    if (grant) assert.equal(args.join("\n").includes(grant), false);
    assert.equal(
      result.settings.some(
        (v) =>
          v.includes("PGSERVICE") ||
          v.includes("pg_service.conf") ||
          (v.includes(version) && version !== ""),
      ),
      false,
    );
    assert.ok(
      result.mounts.includes("OPENAI_API_KEY=offline-voice-openai-api-key:3"),
    );
    assert.ok(
      result.mounts.includes(
        "VOICE_NATIVE_REALTIME_API_KEY=offline-voice-openai-api-key:3",
      ),
    );
    assert.equal(flag("--set-cloudsql-instances"), "offline-sql");
    result.budget = JSON.parse(
      readFileSync(join(dir, ".artifacts/preflight.json"), "utf8"),
    ).budget_reservation;
    return result;
  });
}

test("live VA-R05 gets its own pinned pgservice in the workflow's deployed Job", () => {
  const { mounts, settings, budget } = dispatch();
  assert.deepEqual(
    mounts.filter((m) => m.endsWith(pin) || m.includes("pg_service.conf")),
    [`${R05_PG_SERVICE_FILE}=${pin}`],
  );
  assert.ok(settings.includes("VOICE_NATIVE_PROVIDER=openai_realtime"));
  assert.ok(settings.includes("VOICE_CONFIRMATION_READBACK_MODE=tts_only"));
  assert.ok(settings.includes(`VOICE_CONFIRMATION_TTS_URL=${readbackUrl}`));
  assert.equal(budget.planned_provider_sessions, 7);
  assert.equal(budget.provider, "openai_realtime");
  assert.equal(budget.max_budget_usd, 5);
  assert.equal(budget.max_total_provider_sessions, 8);
});

function expectBlocked(options, reason) {
  const { inputs, preflight, iam, mounts } = dispatch(options);
  assert.equal(inputs.status, 0);
  assert.equal(preflight.outputs.ok, "false");
  assert.equal(preflight.outputs.blocker_reason, reason);
  assert.equal(iam, undefined);
  assert.equal(mounts, undefined);
}

test("R05 refuses missing, floating, malformed and shared fixture references", () => {
  expectBlocked({ syntheticDnis: "" }, "fixture_unavailable");
  for (const version of [
    "",
    "private-r05-service",
    "private-r05-service:latest",
    "private-r05-service:0",
    "private-r05-service:01",
    "private-r05-service:1,OTHER=private:2",
    "private-r05-service:1\nbad=2",
    "private-c07-service:5",
    "private-g08-service:10",
    "private-r06-service:7",
  ])
    expectBlocked({ version }, "fixture_unavailable");
  for (const options of [
    { pgState: "DISABLED" },
    { pgState: "unreadable" },
    { pgState: "" },
    { hasOpenAi: false },
  ]) {
    const { iam, mounts } = dispatch(options);
    assert.equal(iam.outputs.ok, "false");
    assert.equal(
      iam.outputs.missing_permissions,
      options.hasOpenAi === false
        ? "r05_provider_unavailable"
        : "r05_fixture_version_unavailable",
    );
    assert.equal(mounts, undefined);
  }
});

test("a failing SDK cannot echo R05 deployment arguments into the workflow log", () => {
  const result = dispatch({ deployFails: true });
  assert.equal(result.iam.outputs.ok, "true");
  assert.equal(result.mounts, undefined);
});

test("R05 refuses unnamed responses, unreserved speech and over-budget combinations", () => {
  for (const provider of ["gemini_live", "", "unknown"])
    expectBlocked({ provider }, "provider_unavailable");
  for (const options of [
    { mode: "auto" },
    { mode: "native_duplex" },
    { url: "" },
    { url: "https://elsewhere.invalid/private-speech" },
    { url: readbackUrl + "@CASES=VA-R06" },
    { url: readbackUrl + "?secret=private" },
    { cases: "VA-R05,VA-R06" },
    { cases: "VA-R05,VA-R03,VA-A02" },
  ])
    expectBlocked(options, "budget_unverified");
});

function assertNoR05({ mounts, settings }) {
  assert.ok(!mounts.some((m) => m.includes("drts-d2-r05") || m.includes(pin)));
  assert.ok(!settings.some((v) => v.startsWith("VOICE_CONFIRMATION_")));
}

test("dry-run and unselected R05 need no fixture, eligible mixed runs count each case once", () => {
  const dry = dispatch({
    cases: "VA-C07,VA-G08,VA-R05,VA-R06",
    dryRun: true,
    version: "",
    url: "",
  });
  assertNoR05(dry);
  assert.equal(dry.budget.planned_provider_sessions, 0);
  assert.ok(!dry.mounts.some((m) => /pg_service|PREPARED_GRANT/.test(m)));
  const r06 = dispatch({
    cases: "VA-R06",
    version: "private-r05-service:latest",
  });
  assertNoR05(r06);
  assert.ok(
    r06.mounts.includes(
      "/var/run/drts-d2-r06/pg_service.conf=private-r06-service:7",
    ),
  );
  const mixed = dispatch({ cases: "VA-R03, VA-R05,VA-R05" });
  assert.equal(mixed.inputs.outputs.cases, "VA-R03,VA-R05");
  assert.equal(mixed.budget.planned_provider_sessions, 8);
  assert.deepEqual(
    mixed.mounts.filter((m) => m.includes("pg_service.conf")),
    [`${R05_PG_SERVICE_FILE}=${pin}`],
  );
  expectBlocked({ cases: "VA-R05,VA-R03", version: "" }, "fixture_unavailable");
});

// Match the exact prepared-case contract using synthetic values only.
function syntheticGrant(cases, max_micro_usd = 5_000_000) {
  return Buffer.from(
    JSON.stringify({
      ...candidate,
      ...target,
      cases: cases.split(","),
      tool_sha: toolSha,
      runtime_principal_sha256: sha256(runtime),
      approval_sha256: sha256("offline"),
      approver_sha256: sha256("reviewer"),
      provider: "gemini_live",
      model: "gemini-live-2.5-flash-native-audio",
      hosted_pg: true,
      data_scope: "isolated_synthetic",
      valid_from: "2020-01-01",
      valid_until: "2099-01-01",
      max_micro_usd,
      geo_scope: "isolated_synthetic_sandbox",
      geo_quota_micro_usd: 100_000,
      geo_reviewer_sha256: sha256("geo"),
      geo_sandbox_search_description: "private-sandbox-query",
      c07_fixture: {
        probe_channel: "d2-c07-private-probe",
        owner_channel: "d2-c07-private-owner",
        probe_proposal: "private-probe",
        owner_proposal: "private-owner",
      },
    }),
  ).toString("base64");
}

test("Gemini keeps its authorized fixtures and full case budget without giving R05 a mount", () => {
  const provider = "gemini_live";
  // Original seven-case dispatch in run 52924353361, attempt 1.
  const cases = "VA-R01,VA-R03,VA-R05,VA-A01,VA-A02,VA-A04,VA-A05";
  const oldBatch = dispatch({ cases, provider, version: "" });
  assertNoR05(oldBatch);
  assert.match(oldBatch.preflight.log, /provider_responses_not_named/);
  assert.equal(oldBatch.budget.planned_provider_sessions, 7);
  assert.equal(oldBatch.budget.reserved_usd, 0.36633);
  assert.ok(oldBatch.settings.includes("VOICE_NATIVE_PROVIDER=gemini_live"));
  assert.ok(oldBatch.settings.includes(`CASES=${cases}`));

  for (const [selected, sessions] of [
    ["VA-C07,VA-G08,VA-R06", 7],
    ["VA-C07,VA-G08,VA-R05", 4],
    ["VA-R05,VA-R06", 7],
  ]) {
    const prepared = selected.includes("VA-C07");
    const grant = prepared ? syntheticGrant(selected) : "";
    const run = dispatch({ cases: selected, provider, grant });
    assertNoR05(run);
    assert.equal(run.budget.planned_provider_sessions, sessions);
    assert.deepEqual(
      run.mounts.filter((m) => m.includes("pg_service.conf")).sort(),
      [
        ...(prepared
          ? [
              "/var/run/drts-d2-c07/pg_service.conf=private-c07-service:5",
              "/var/run/drts-d2-g08/pg_service.conf=private-g08-service:6",
            ]
          : []),
        ...(selected.includes("VA-R06")
          ? ["/var/run/drts-d2-r06/pg_service.conf=private-r06-service:7"]
          : []),
      ],
    );
    if (prepared) {
      assert.ok(
        run.mounts.includes("D2_PREPARED_GRANT_BASE64=private-grant:4"),
      );
      assert.ok(
        run.settings.includes(`D2_PREPARED_GRANT_SHA256=${sha256(grant)}`),
      );
    }
  }
});

test("adding R05 cannot expand a prepared approval, change providers or bypass limits", () => {
  const cases = "VA-C07,VA-G08,VA-R05";
  const provider = "gemini_live";
  const grant = syntheticGrant(cases);
  for (const options of [
    { provider },
    { provider, grant: syntheticGrant("VA-C07,VA-G08") },
    { provider: "openai_realtime", grant },
  ]) {
    const denied = dispatch({ cases, ...options });
    assert.notEqual(denied.inputs.status, 0);
    assert.match(denied.inputs.log, /separate_case_authorization_required/);
    assert.equal(denied.preflight, undefined);
  }
  expectBlocked(
    { cases, provider, grant: syntheticGrant(cases, 100_001) },
    "budget_unverified",
  );
  for (const id of ["C07", "G08", "R06"]) {
    const selected = "VA-C07,VA-G08,VA-R06";
    expectBlocked(
      {
        cases: selected,
        provider,
        grant: syntheticGrant(selected),
        versions: { [`VOICE_D2_${id}_PGSERVICE_SECRET_VERSION`]: "" },
      },
      "fixture_unavailable",
    );
  }
});
