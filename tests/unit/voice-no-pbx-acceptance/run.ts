import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeVoiceToolRegistryHash,
  VOICE_TOOL_CONTRACT_VERSION,
} from "@drts/contracts";
import canonical from "../../fixtures/voice-customer-service/cases-86.json";
import { buildReports, type VitestResult } from "./report";

// Repo checks only: never starts servers, DBs, browsers, or provider sessions.
const root = fileURLToPath(new URL("../../../", import.meta.url));
process.chdir(root);
const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();
const candidateSha = git("rev-parse", "HEAD");
if (process.env.CANDIDATE_SHA && process.env.CANDIDATE_SHA !== candidateSha) {
  throw new Error("candidate_sha_does_not_match_checkout");
}
// Refuse a report attributing uncommitted test/fixture/product logic to HEAD.
if (git("status", "--porcelain", "--untracked-files=all").length) {
  throw new Error("clean_checkout_required_for_candidate_evidence");
}
const executedAt = new Date().toISOString();
const relative = path.join(
  ".local",
  "voice-no-pbx-acceptance",
  `${candidateSha}-${Date.now()}`,
);
const output = path.resolve(relative);
mkdirSync(output, { recursive: true });
const jsonPath = path.join(output, "vitest.json");
const observations = path.join(output, "observations");
const command = [
  "exec",
  "vitest",
  "run",
  "--config",
  "tests/unit/voice-no-pbx-acceptance/vitest.config.ts",
  "--reporter=json",
  `--outputFile=${jsonPath}`,
];
const run = spawnSync("pnpm", command, {
  encoding: "utf8",
  timeout: 120000,
  killSignal: "SIGKILL",
  env: { ...process.env, VOICE_NO_PBX_EVIDENCE_DIR: observations },
  maxBuffer: 4 * 1024 * 1024,
});
writeFileSync(
  path.join(output, "vitest.log"),
  (run.stdout ?? "") + (run.stderr ?? ""),
);
let vitest: VitestResult | null = null;
try {
  vitest = JSON.parse(readFileSync(jsonPath, "utf8")) as VitestResult;
} catch {
  /* timeout/crash: no pass */
}
const artifact = (filename: string) => {
  const bytes = readFileSync(filename);
  return {
    path: path.relative(root, filename),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size_bytes: bytes.length,
  };
};
const observationFiles = readdirSync(output).includes("observations")
  ? readdirSync(observations).map((name) => path.join(observations, name))
  : [];
const sources = [
  "tests/fixtures/voice-customer-service/cases-86.json",
  "tests/fixtures/voice-no-pbx-acceptance/scenario-inputs.json",
  "tests/unit/voice-no-pbx-acceptance/scenarios.test.ts",
  path.join(output, "vitest.log"),
  ...observationFiles,
];
if (vitest) sources.push(jsonPath);
const reports = buildReports({
  candidateSha,
  executedAt,
  registryHash: computeVoiceToolRegistryHash(),
  toolContractVersion: VOICE_TOOL_CONTRACT_VERSION,
  exitCode: run.status,
  vitest,
  canonicalCases: canonical.cases,
  sources: sources.map(artifact),
});
for (const [name, data] of [
  ["case-results.json", reports.cases],
  ["cohort-report.json", reports.cohort],
] as const) {
  writeFileSync(path.join(output, name), JSON.stringify(data, null, 2) + "\n");
}
// Use the existing strict schema unchanged, including date-time validation.
const validation = spawnSync(
  "python3",
  [
    "-c",
    [
      "import json, sys, jsonschema",
      "schema=json.load(open('tests/fixtures/voice-customer-service/cohort-report.schema.json'))",
      "jsonschema.Draft202012Validator(schema, format_checker=jsonschema.FormatChecker()).validate(json.load(open(sys.argv[1])))",
    ].join("\n"),
    path.join(output, "cohort-report.json"),
  ],
  { encoding: "utf8", timeout: 15000 },
);
writeFileSync(
  path.join(output, "schema-validation.log"),
  (validation.stdout ?? "") + (validation.stderr ?? ""),
);
writeFileSync(
  path.join(output, "manifest.json"),
  JSON.stringify(
    {
      candidate_sha: candidateSha,
      candidate_branch: git("branch", "--show-current"),
      executed_at: executedAt,
      synthetic: true,
      evidence_class: "contract_unit",
      timeout_ms: 120000,
      command: ["pnpm", ...command],
      test_exit_code: run.status,
      test_signal: run.signal,
      test_error: run.error?.code ?? null,
      schema_validation_exit_code: validation.status,
      sources: sources.map(artifact),
      artifacts: ["case-results.json", "cohort-report.json"].map((name) =>
        artifact(path.join(output, name)),
      ),
      hosted_run: null,
      hosted_job: null,
      hosted_artifact: null,
      full_case_pass_count: 0,
    },
    null,
    2,
  ) + "\n",
);
console.log(
  JSON.stringify({
    candidate_sha: candidateSha,
    evidence: relative,
    cases: reports.cases.map((c) => ({
      case_id: c.case_id,
      contract_status: c.contract_status,
      full_case_status: c.full_case_status,
    })),
    test_exit_code: run.status,
    schema_validation_exit_code: validation.status,
  }),
);
process.exitCode =
  run.status === 0 &&
  validation.status === 0 &&
  reports.cases.every((c) => c.contract_status === "passed")
    ? 0
    : 1;
