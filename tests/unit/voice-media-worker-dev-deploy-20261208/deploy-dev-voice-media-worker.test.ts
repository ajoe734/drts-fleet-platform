import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DEFAULT_GEMINI_LIVE_VERTEX_MODEL_ID } from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { createRuntimeHostedNativeVoiceAccess } from "../../../apps/voice-media-worker/src/server";

const repoRoot = path.resolve(__dirname, "../../..");
const helperPath = path.join(
  repoRoot,
  "operations/deployment/resolve-voice-media-worker-secret-mounts.sh",
);
const deployWorkflowPath = path.join(
  repoRoot,
  ".github/workflows/deploy-dev.yml",
);
const probeWorkflowPath = path.join(
  repoRoot,
  ".github/workflows/voice-d2-live-provider-probe.yml",
);
const temporaryDirectories: string[] = [];

const MOCK_GCLOUD_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GCLOUD_CALL_LOG"

case "$1 $2 \${3:-}" in
  "secrets versions access")
    echo "MOCK_FORBIDDEN: secrets versions access must never be called" >&2
    exit 99
    ;;
  "secrets versions disable"|"secrets versions destroy"|"secrets versions add"|"secrets delete")
    echo "MOCK_FORBIDDEN: mutating gcloud command must never be called" >&2
    exit 99
    ;;
  "secrets versions describe")
    version="$4"
    secret=""
    shift 4
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --secret) secret="$2"; shift 2 ;;
        --secret=*) secret="\${1#--secret=}"; shift ;;
        *) shift ;;
      esac
    done
    if [[ -n "\${MOCK_VERSION_ERROR_SECRET:-}" && "$secret" == "$MOCK_VERSION_ERROR_SECRET" && "$version" == "$MOCK_VERSION_ERROR_VERSION" ]]; then
      printf '%s\\n' "$MOCK_VERSION_ERROR_STDERR" >&2
      exit 1
    fi
    key="\${secret}:\${version}"
    entry="$(printf '%s\\n' "\${MOCK_SECRET_VERSION_STATES:-}" | awk -F= -v k="$key" '$1 == k { print $2; exit }')"
    if [[ -n "$entry" ]]; then
      printf '%s\\n' "$entry"
      exit 0
    fi
    echo "ERROR: (gcloud.secrets.versions.describe) NOT_FOUND: Secret Version [\${secret}/\${version}] not found." >&2
    exit 1
    ;;
  "secrets describe "*)
    secret="$3"
    if [[ -n "\${MOCK_ERROR_SECRET:-}" && "$secret" == "$MOCK_ERROR_SECRET" ]]; then
      printf '%s\\n' "$MOCK_ERROR_STDERR" >&2
      exit 1
    fi
    case ",\${MOCK_PRESENT_SECRETS:-}," in
      *,"\${secret}",*) exit 0 ;;
      *)
        echo "ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [$secret] not found." >&2
        exit 1
        ;;
    esac
    ;;
  "run jobs list")
    exit 0
    ;;
  "run services describe")
    echo "https://drts-dev-api.example.invalid"
    exit 0
    ;;
  "services list "*)
    echo "aiplatform.googleapis.com"
    exit 0
    ;;
  *)
    echo "MOCK_UNEXPECTED: $*" >&2
    exit 98
    ;;
esac
`;

function createMockGcloudEnv(options: {
  presentSecrets?: readonly string[];
  secretVersionStates?: Record<string, string>;
  errorSecret?: { name: string; stderr: string };
  versionDescribeError?: { secret: string; version: string; stderr: string };
}) {
  const dir = mkdtempSync(path.join(tmpdir(), "vmw-secret-mounts-"));
  temporaryDirectories.push(dir);
  const binDir = path.join(dir, "bin");
  mkdirSync(binDir);
  const mockGcloud = path.join(binDir, "gcloud");
  writeFileSync(mockGcloud, MOCK_GCLOUD_SCRIPT);
  chmodSync(mockGcloud, 0o755);
  const callLogPath = path.join(dir, "gcloud-calls.log");
  writeFileSync(callLogPath, "");

  const presentSecrets = options.presentSecrets ?? [];
  const versionStates: Record<string, string> = options.secretVersionStates
    ? { ...options.secretVersionStates }
    : presentSecrets.includes("drts-dev-voice-openai-api-key")
      ? { "drts-dev-voice-openai-api-key:latest": "ENABLED" }
      : {};
  const serializedStates = Object.entries(versionStates)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    GCLOUD_CALL_LOG: callLogPath,
    MOCK_PRESENT_SECRETS: presentSecrets.join(","),
    MOCK_SECRET_VERSION_STATES: serializedStates,
    MOCK_ERROR_SECRET: options.errorSecret?.name ?? "",
    MOCK_ERROR_STDERR: options.errorSecret?.stderr ?? "",
    MOCK_VERSION_ERROR_SECRET: options.versionDescribeError?.secret ?? "",
    MOCK_VERSION_ERROR_VERSION: options.versionDescribeError?.version ?? "",
    MOCK_VERSION_ERROR_STDERR: options.versionDescribeError?.stderr ?? "",
  };
  delete env.DEV_VOICE_OPENAI_KEY_VERSION;

  const readCalls = () =>
    existsSync(callLogPath)
      ? readFileSync(callLogPath, "utf8").split(/\r?\n/).filter(Boolean)
      : [];

  return { dir, env, readCalls };
}

function extractStepBlock(workflowText: string, stepName: string): string {
  const stepMarker = `      - name: ${stepName}\n`;
  const stepStart = workflowText.indexOf(stepMarker);
  expect(stepStart, `step "${stepName}" not found`).toBeGreaterThanOrEqual(0);
  const afterStart = workflowText.slice(stepStart + stepMarker.length);
  const nextStepOffset = afterStart.search(/^ {6}- name: /m);
  return nextStepOffset >= 0 ? afterStart.slice(0, nextStepOffset) : afterStart;
}

function extractStepRunScript(
  stepBlock: string,
  replacements: Record<string, string> = {},
): string {
  const runMarker = "        run: |\n";
  const runStart = stepBlock.indexOf(runMarker);
  expect(runStart, "run: | block not found").toBeGreaterThanOrEqual(0);
  let script = stepBlock
    .slice(runStart + runMarker.length)
    .split("\n")
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n");
  for (const [key, value] of Object.entries(replacements)) {
    script = script.replaceAll(`\${{ ${key} }}`, value);
  }
  return script;
}

interface ParsedWorkflowStep {
  name?: string;
  id?: string;
  uses?: string;
  if?: string;
  with?: Record<string, string | number | boolean>;
  env?: Record<string, string>;
  run?: string;
}

interface ParsedWorkflowJob {
  name?: string;
  environment?: string | { name?: string };
  needs?: string | string[];
  if?: string;
  outputs?: Record<string, string>;
  steps?: ParsedWorkflowStep[];
}

interface ParsedWorkflow {
  jobs: Record<string, ParsedWorkflowJob>;
}

const LEGACY_3EABE0FA_RESOLVER_FIXTURE = `#!/usr/bin/env bash
set -euo pipefail

# Resolves optional Secret Manager mounts for drts-dev-voice-media-worker.
# Uses metadata-only checks (\`gcloud secrets describe\`) and never reads or
# prints secret values. Fails closed on non-NOT_FOUND GCP errors.

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <secret_prefix> <project_id>" >&2
  exit 1
fi

SECRET_PREFIX="$1"
PROJECT_ID="$2"

internal_key_secret="\${SECRET_PREFIX}-voice-media-internal-key"
openai_key_secret="\${SECRET_PREFIX}-voice-openai-api-key"
gemini_key_secret="\${SECRET_PREFIX}-voice-gemini-api-key"

describe_optional_secret() {
  local secret="$1"
  set +e
  local err_out
  err_out=$(gcloud secrets describe "$secret" --project "$PROJECT_ID" 2>&1 >/dev/null)
  local exit_code=$?
  set -e
  if [[ $exit_code -eq 0 ]]; then
    return 0
  elif echo "$err_out" | grep -q "NOT_FOUND"; then
    return 1
  else
    echo "::error::Failed to describe secret \${secret}. Reason: \${err_out}" >&2
    exit 1
  fi
}

mounts=()
native_route_enabled="false"

if describe_optional_secret "$internal_key_secret"; then
  mounts+=("VOICE_MEDIA_INTERNAL_KEY=\${internal_key_secret}:latest")
else
  echo "::notice::Optional secret \${internal_key_secret} is absent; internal worker endpoints remain locked until configured." >&2
fi

if describe_optional_secret "$openai_key_secret"; then
  mounts+=("OPENAI_API_KEY=\${openai_key_secret}:latest")
  mounts+=("VOICE_NATIVE_REALTIME_API_KEY=\${openai_key_secret}:latest")
  native_route_enabled="true"
else
  echo "::notice::Optional secret \${openai_key_secret} is absent; native OpenAI Realtime voice route stays disabled until populated in GCP Secret Manager." >&2
fi

if describe_optional_secret "$gemini_key_secret"; then
  mounts+=("GEMINI_API_KEY=\${gemini_key_secret}:latest")
else
  echo "::notice::Optional secret \${gemini_key_secret} is absent; create \${gemini_key_secret} in GCP Secret Manager to supply GEMINI_API_KEY." >&2
fi

secret_mounts=""
if [[ \${#mounts[@]} -gt 0 ]]; then
  secret_mounts="$(IFS=,; echo "\${mounts[*]}")"
fi

echo "secret_mounts=\${secret_mounts}"
echo "native_route_enabled=\${native_route_enabled}"
`;

const parsedWorkflowCache = new Map<string, ParsedWorkflow>();

function parseWorkflowYaml(filePath: string): ParsedWorkflow {
  const cached = parsedWorkflowCache.get(filePath);
  if (cached) return cached;
  const result = spawnSync(
    "python3",
    [
      "-c",
      "import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1], encoding='utf-8'))))",
      filePath,
    ],
    { cwd: repoRoot, encoding: "utf8", timeout: 15_000 },
  );
  expect(result.status, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout) as ParsedWorkflow;
  parsedWorkflowCache.set(filePath, parsed);
  return parsed;
}

function loadLegacy3eabe0faResolver(): string {
  const gitRes = spawnSync(
    "git",
    [
      "show",
      "3eabe0fa74784848a0f612a056d323b8adaafe42:operations/deployment/resolve-voice-media-worker-secret-mounts.sh",
    ],
    { cwd: repoRoot, encoding: "utf8", timeout: 15_000 },
  );
  if (gitRes.status === 0 && gitRes.stdout.trim()) {
    return gitRes.stdout;
  }
  return LEGACY_3EABE0FA_RESOLVER_FIXTURE;
}

function normalizeNeeds(needs: string | string[] | undefined): string[] {
  if (!needs) return [];
  return Array.isArray(needs) ? needs : [needs];
}

function evaluateJobIfExpression(
  ifExpr: string | undefined,
  needsResults: Record<string, string>,
  inputs: Record<string, string>,
): boolean {
  const allNeedsSucceeded = Object.values(needsResults).every(
    (result) => result === "success",
  );
  if (!ifExpr) {
    return allNeedsSucceeded;
  }
  const inner = ifExpr
    .trim()
    .replace(/^\$\{\{\s*/, "")
    .replace(/\s*\}\}$/, "");
  const hasStatusFn = /\b(?:always|success|failure|cancelled)\s*\(\s*\)/.test(
    inner,
  );
  if (!hasStatusFn && !allNeedsSucceeded) {
    return false;
  }

  const tokens =
    inner.match(/&&|\|\||==|!=|\(|\)|'[^']*'|[A-Za-z_][\w.-]*(?:\(\))?/g) ?? [];
  let pos = 0;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function resolveValue(token: string): string | boolean {
    if (token.startsWith("'") && token.endsWith("'")) {
      return token.slice(1, -1);
    }
    if (token === "always()") return true;
    if (token === "success()") return allNeedsSucceeded;
    if (token === "true") return true;
    if (token === "false") return false;
    const needsMatch = token.match(/^needs\.([A-Za-z0-9_-]+)\.result$/);
    if (needsMatch) {
      return needsResults[needsMatch[1]!] ?? "";
    }
    const inputMatch = token.match(/^inputs\.([A-Za-z0-9_-]+)$/);
    if (inputMatch) {
      return inputs[inputMatch[1]!] ?? "";
    }
    throw new Error(`Unsupported token in workflow if expression: ${token}`);
  }

  function parsePrimary(): boolean {
    const tok = peek();
    if (!tok) {
      throw new Error(`Unexpected end of workflow if expression: ${inner}`);
    }
    if (tok === "(") {
      consume();
      const val = parseOr();
      if (consume() !== ")") {
        throw new Error(`Missing closing parenthesis in expression: ${inner}`);
      }
      return val;
    }
    const left = resolveValue(consume()!);
    const op = peek();
    if (op === "==" || op === "!=") {
      consume();
      const right = resolveValue(consume()!);
      return op === "==" ? left === right : left !== right;
    }
    return Boolean(left);
  }

  function parseAnd(): boolean {
    let val = parsePrimary();
    while (peek() === "&&") {
      consume();
      const right = parsePrimary();
      val = val && right;
    }
    return val;
  }

  function parseOr(): boolean {
    let val = parseAnd();
    while (peek() === "||") {
      consume();
      const right = parseAnd();
      val = val || right;
    }
    return val;
  }

  const result = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`Unexpected trailing tokens in expression: ${inner}`);
  }
  return result;
}

function stageWorkflowHarnessResolver(
  dir: string,
  contentOrSourcePath: { sourcePath: string } | { content: string },
  relativeDir = "_workflow_harness/operations/deployment",
) {
  const stagedDir = path.join(dir, relativeDir);
  mkdirSync(stagedDir, { recursive: true });
  const stagedPath = path.join(
    stagedDir,
    "resolve-voice-media-worker-secret-mounts.sh",
  );
  if ("sourcePath" in contentOrSourcePath) {
    copyFileSync(contentOrSourcePath.sourcePath, stagedPath);
  } else {
    writeFileSync(stagedPath, contentOrSourcePath.content);
  }
  chmodSync(stagedPath, 0o755);
  return stagedPath;
}

function parseKeyValueFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runSecretMountHelper(options: {
  presentSecrets?: readonly string[];
  secretVersionStates?: Record<string, string>;
  errorSecret?: { name: string; stderr: string };
  versionDescribeError?: { secret: string; version: string; stderr: string };
  openaiKeyVersionArg?: string;
  openaiKeyVersionEnv?: string;
}) {
  const { env, readCalls } = createMockGcloudEnv(options);
  if (options.openaiKeyVersionEnv !== undefined) {
    env.DEV_VOICE_OPENAI_KEY_VERSION = options.openaiKeyVersionEnv;
  }
  const args = [helperPath, "drts-dev", "drts-dev-devcc-20260825"];
  if (options.openaiKeyVersionArg !== undefined) {
    args.push(options.openaiKeyVersionArg);
  }

  const result = spawnSync("bash", args, {
    cwd: repoRoot,
    encoding: "utf8",
    env,
    timeout: 15_000,
  });
  return { ...result, args, gcloudCalls: readCalls() };
}

describe("VOICE-LLM-REDESIGN-20261207: deploy-dev voice-media-worker D2 wiring", () => {
  it("resolves empty mounts and native_route_enabled=false when optional voice secrets are absent", () => {
    const result = runSecretMountHelper({});
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "secret_mounts=",
      "native_route_enabled=false",
    ]);
    expect(result.stderr).toContain("drts-dev-voice-openai-api-key");
    expect(result.stderr).toContain("drts-dev-voice-gemini-api-key");
  });

  it("mounts OPENAI_API_KEY and VOICE_NATIVE_REALTIME_API_KEY and enables native route when OpenAI secret exists", () => {
    const result = runSecretMountHelper({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "secret_mounts=OPENAI_API_KEY=drts-dev-voice-openai-api-key:latest,VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:latest",
      "native_route_enabled=true",
    ]);
  });

  it("mounts all optional voice secrets when internal key, OpenAI key, and Gemini key exist", () => {
    const result = runSecretMountHelper({
      presentSecrets: [
        "drts-dev-voice-media-internal-key",
        "drts-dev-voice-openai-api-key",
        "drts-dev-voice-gemini-api-key",
      ],
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "secret_mounts=VOICE_MEDIA_INTERNAL_KEY=drts-dev-voice-media-internal-key:latest,OPENAI_API_KEY=drts-dev-voice-openai-api-key:latest,VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:latest,GEMINI_API_KEY=drts-dev-voice-gemini-api-key:latest",
      "native_route_enabled=true",
    ]);
  });

  it("fails closed on non-NOT_FOUND Secret Manager errors", () => {
    const result = runSecretMountHelper({
      errorSecret: {
        name: "drts-dev-voice-openai-api-key",
        stderr: "ERROR: (gcloud.secrets.describe) PERMISSION_DENIED",
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("PERMISSION_DENIED");
  });

  it("wires voice-media-worker into deploy-dev.yml build, private Cloud Run deploy, and health check", () => {
    const workflow = readFileSync(deployWorkflowPath, "utf8");
    expect(workflow).toContain("Build & push — voice-media-worker");
    expect(workflow).toContain("file: apps/voice-media-worker/Dockerfile");
    expect(workflow).toContain("Resolve voice-media-worker secret mounts");
    expect(workflow).toContain("Deploy — voice-media-worker");
    expect(workflow).toContain("Enforce no public access — voice-media-worker");
    expect(workflow).toContain("Mint identity token — voice media worker");
    expect(workflow).toContain("Verify voice media worker health");
    expect(workflow).toContain("gemini-live-2.5-flash-native-audio");
    expect(workflow).toContain("VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN");
    expect(workflow).toContain("VOICE_NATIVE_PROVIDER");
    expect(workflow).toContain(
      'if [[ "$voice_media_worker_service" != "drts-dev-voice-media-worker" ]]; then',
    );
  });

  it("pins VOICE_API_BASE_URL with /api and keeps VOICE_API_WORKLOAD_AUDIENCE at the API service origin in deploy-dev.yml", () => {
    const workflow = readFileSync(deployWorkflowPath, "utf8");
    const stepMarker = "      - name: Deploy — voice-media-worker\n";
    const stepStart = workflow.indexOf(stepMarker);
    expect(stepStart).toBeGreaterThanOrEqual(0);
    const afterStart = workflow.slice(stepStart + stepMarker.length);
    const nextStepOffset = afterStart.search(/^ {6}- name: /m);
    const stepBlock =
      nextStepOffset >= 0 ? afterStart.slice(0, nextStepOffset) : afterStart;

    const envVarLines = stepBlock.match(/^\s*env_vars="\^@\^.*"$/gm);
    expect(envVarLines).toHaveLength(1);
    const voiceApiEntries = envVarLines![0]!
      .trim()
      .slice('env_vars="^@^'.length, -1)
      .split("@")
      .filter((entry) => entry.startsWith("VOICE_API_"));
    expect(voiceApiEntries).toEqual([
      "VOICE_API_BASE_URL=${{ steps.api_url.outputs.url }}/api",
      "VOICE_API_WORKLOAD_AUDIENCE=${{ steps.api_url.outputs.url }}",
    ]);

    expect(workflow.match(/VOICE_API_BASE_URL=/g)).toHaveLength(1);
    expect(workflow.match(/VOICE_API_WORKLOAD_AUDIENCE=/g)).toHaveLength(1);

    const runMarker = "        run: |\n";
    const runStart = stepBlock.indexOf(runMarker);
    expect(runStart).toBeGreaterThanOrEqual(0);
    const script = stepBlock
      .slice(runStart + runMarker.length)
      .split("\n")
      .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
      .join("\n")
      .replaceAll(/\$\{\{[^}]+\}\}/g, "placeholder");
    const syntax = spawnSync("bash", ["-n", "-c", script], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(syntax.status, syntax.stderr).toBe(0);
  });

  it("keeps runtime hosted native voice access fail-closed unless both route flags and credentials are set, and supports dual providers", () => {
    const controller = new AbortController();
    expect(
      createRuntimeHostedNativeVoiceAccess(
        {
          VOICE_NATIVE_ROUTE_ENABLED: "true",
          OPENAI_API_KEY: "sk-test",
        },
        controller.signal,
      ),
    ).toBeUndefined();

    expect(
      createRuntimeHostedNativeVoiceAccess(
        {
          VOICE_NATIVE_ROUTE_ENABLED: "true",
          VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
        },
        controller.signal,
      ),
    ).toBeUndefined();

    const access = createRuntimeHostedNativeVoiceAccess(
      {
        VOICE_NATIVE_ROUTE_ENABLED: "true",
        VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
        VOICE_NATIVE_PROVIDER: "auto",
        OPENAI_API_KEY: "sk-test",
        VOICE_NATIVE_GEMINI_PROJECT: "drts-dev-devcc-20260825",
        VOICE_NATIVE_GEMINI_LOCATION: "us-central1",
        VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
      },
      controller.signal,
    );
    expect(access).toBeDefined();
    expect(access!.expiresAt).toBeGreaterThan(Date.now());
    expect(
      access!.allowsTarget({
        provider: "openai",
        modelId: DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.modelId,
      }),
    ).toBe(true);
    expect(
      access!.allowsTarget({
        provider: "gemini_vertex",
        project: "drts-dev-devcc-20260825",
        location: "us-central1",
        modelId: DEFAULT_GEMINI_LIVE_VERTEX_MODEL_ID,
        apiVersion: "v1beta1",
      }),
    ).toBe(true);
    expect(
      access!.allowsTarget({
        provider: "openai",
        modelId: "unexpected-model",
      }),
    ).toBe(false);
    expect(access!.signal.aborted).toBe(false);
    controller.abort();
    expect(access!.signal.aborted).toBe(true);
  });
});

describe("VOICE-OPENAI-KEY-SWITCH-20261226: selectable OpenAI secret version", () => {
  const bothVersionsEnabled = {
    "drts-dev-voice-openai-api-key:1": "ENABLED",
    "drts-dev-voice-openai-api-key:2": "ENABLED",
    "drts-dev-voice-openai-api-key:latest": "ENABLED",
  };

  function assertReadOnlyMetadataCalls(calls: readonly string[]) {
    for (const call of calls) {
      expect(call).not.toContain("versions access");
      expect(call).not.toMatch(
        /\bsecrets (?:versions (?:disable|destroy|add)|delete)\b/,
      );
      expect(call).toMatch(/^secrets (?:describe|versions describe) /);
    }
  }

  it("mounts version latest by default when DEV_VOICE_OPENAI_KEY_VERSION is unset or explicitly latest", () => {
    const defaultVersionCases: readonly {
      label: string;
      versionOptions: Pick<
        Parameters<typeof runSecretMountHelper>[0],
        "openaiKeyVersionArg"
      >;
      expectedArgs: readonly string[];
    }[] = [
      {
        label: "omitted",
        versionOptions: {},
        expectedArgs: [helperPath, "drts-dev", "drts-dev-devcc-20260825"],
      },
      {
        label: "empty string",
        versionOptions: { openaiKeyVersionArg: "" },
        expectedArgs: [helperPath, "drts-dev", "drts-dev-devcc-20260825", ""],
      },
      {
        label: "explicit latest",
        versionOptions: { openaiKeyVersionArg: "latest" },
        expectedArgs: [
          helperPath,
          "drts-dev",
          "drts-dev-devcc-20260825",
          "latest",
        ],
      },
    ];

    for (const { label, versionOptions, expectedArgs } of defaultVersionCases) {
      const result = runSecretMountHelper({
        presentSecrets: ["drts-dev-voice-openai-api-key"],
        secretVersionStates: bothVersionsEnabled,
        ...versionOptions,
      });
      expect(result.args, label).toEqual(expectedArgs);
      expect(result.status, `${label}: ${result.stderr}`).toBe(0);
      expect(result.stdout.trim().split("\n"), label).toEqual([
        "secret_mounts=OPENAI_API_KEY=drts-dev-voice-openai-api-key:latest,VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:latest",
        "native_route_enabled=true",
      ]);
      expect(result.stderr, label).toContain("version=latest.");
      assertReadOnlyMetadataCalls(result.gcloudCalls);
    }
  });

  it("mounts version 1 or version 2 consistently for both OPENAI_API_KEY and VOICE_NATIVE_REALTIME_API_KEY while keeping other secrets on latest", () => {
    for (const version of ["1", "2"]) {
      const result = runSecretMountHelper({
        presentSecrets: [
          "drts-dev-voice-media-internal-key",
          "drts-dev-voice-openai-api-key",
          "drts-dev-voice-gemini-api-key",
        ],
        secretVersionStates: bothVersionsEnabled,
        openaiKeyVersionArg: version,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split("\n")).toEqual([
        `secret_mounts=VOICE_MEDIA_INTERNAL_KEY=drts-dev-voice-media-internal-key:latest,OPENAI_API_KEY=drts-dev-voice-openai-api-key:${version},VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:${version},GEMINI_API_KEY=drts-dev-voice-gemini-api-key:latest`,
        "native_route_enabled=true",
      ]);
      expect(result.stderr).toContain(`version=${version}.`);
      expect(result.gcloudCalls).toContain(
        `secrets versions describe ${version} --secret drts-dev-voice-openai-api-key --project drts-dev-devcc-20260825 --format=value(state)`,
      );
      assertReadOnlyMetadataCalls(result.gcloudCalls);
    }
  });

  it("reads DEV_VOICE_OPENAI_KEY_VERSION from environment when invoked with 2 arguments", () => {
    const result = runSecretMountHelper({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
      secretVersionStates: bothVersionsEnabled,
      openaiKeyVersionEnv: "2",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "secret_mounts=OPENAI_API_KEY=drts-dev-voice-openai-api-key:2,VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:2",
      "native_route_enabled=true",
    ]);
    assertReadOnlyMetadataCalls(result.gcloudCalls);
  });

  it("rejects invalid version formats before calling gcloud and never echoes raw input", () => {
    const fakeKey = "sk-proj-fake-key-material-98765";
    const invalidInputs = [
      "0",
      "-1",
      "01",
      "v2",
      "LATEST",
      " 1 ",
      "1,EXTRA=x:latest",
      "1\n2",
      fakeKey,
    ];
    for (const invalid of invalidInputs) {
      const result = runSecretMountHelper({
        presentSecrets: ["drts-dev-voice-openai-api-key"],
        secretVersionStates: bothVersionsEnabled,
        openaiKeyVersionArg: invalid,
      });
      expect(result.status, `input=${JSON.stringify(invalid)}`).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.gcloudCalls).toEqual([]);
      expect(result.stderr).toContain("Invalid DEV_VOICE_OPENAI_KEY_VERSION");
      expect(result.stderr).not.toContain(fakeKey);
      expect(result.stdout).not.toContain(fakeKey);
    }
  });

  it("fails closed without fallback when the requested version does not exist", () => {
    const result = runSecretMountHelper({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
      secretVersionStates: bothVersionsEnabled,
      openaiKeyVersionArg: "99",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("version 99 was not found");
    assertReadOnlyMetadataCalls(result.gcloudCalls);
  });

  it("fails closed without fallback when version 1 is DISABLED even though version 2 and latest are ENABLED", () => {
    const result = runSecretMountHelper({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
      secretVersionStates: {
        "drts-dev-voice-openai-api-key:1": "DISABLED",
        "drts-dev-voice-openai-api-key:2": "ENABLED",
        "drts-dev-voice-openai-api-key:latest": "ENABLED",
      },
      openaiKeyVersionArg: "1",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("state=DISABLED");
    expect(result.stderr).toContain("refusing to mount or fall back");
    assertReadOnlyMetadataCalls(result.gcloudCalls);
  });

  it("fails closed without fallback when version 2 is DESTROYED even though version 1 is ENABLED", () => {
    const result = runSecretMountHelper({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
      secretVersionStates: {
        "drts-dev-voice-openai-api-key:1": "ENABLED",
        "drts-dev-voice-openai-api-key:2": "DESTROYED",
      },
      openaiKeyVersionArg: "2",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("state=DESTROYED");
    assertReadOnlyMetadataCalls(result.gcloudCalls);
  });

  it("fails closed when default latest version is DISABLED", () => {
    const result = runSecretMountHelper({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
      secretVersionStates: {
        "drts-dev-voice-openai-api-key:1": "ENABLED",
        "drts-dev-voice-openai-api-key:latest": "DISABLED",
      },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("state=DISABLED");
    assertReadOnlyMetadataCalls(result.gcloudCalls);
  });

  it("fails closed when an explicit numeric version is requested and the OpenAI secret itself is absent", () => {
    const result = runSecretMountHelper({
      presentSecrets: [],
      openaiKeyVersionArg: "2",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("version 2 does not exist");
    assertReadOnlyMetadataCalls(result.gcloudCalls);
  });

  it("fails closed on non-NOT_FOUND errors from gcloud secrets versions describe", () => {
    const result = runSecretMountHelper({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
      secretVersionStates: bothVersionsEnabled,
      openaiKeyVersionArg: "2",
      versionDescribeError: {
        secret: "drts-dev-voice-openai-api-key",
        version: "2",
        stderr: "ERROR: (gcloud.secrets.versions.describe) PERMISSION_DENIED",
      },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("PERMISSION_DENIED");
    assertReadOnlyMetadataCalls(result.gcloudCalls);
  });

  it("passes syntax checks and wires DEV_VOICE_OPENAI_KEY_VERSION into both deploy-dev.yml and voice-d2-live-provider-probe.yml", () => {
    const helperSyntax = spawnSync("bash", ["-n", helperPath], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(helperSyntax.status, helperSyntax.stderr).toBe(0);

    const parsedDeploy = parseWorkflowYaml(deployWorkflowPath);
    const prepareJob = parsedDeploy.jobs.prepare!;
    const deployJob = parsedDeploy.jobs.deploy!;
    const prepareSteps = prepareJob.steps ?? [];
    const deploySteps = deployJob.steps ?? [];

    expect(prepareJob.environment).toBe("dev");

    const checkoutIdx = prepareSteps.findIndex(
      (s) => s.name === "Checkout workflow resolver ref",
    );
    const verifyIdx = prepareSteps.findIndex(
      (s) => s.name === "Verify workflow resolver checkout SHA",
    );
    const authIdx = prepareSteps.findIndex(
      (s) => s.name === "Authenticate to GCP",
    );
    const gcloudIdx = prepareSteps.findIndex(
      (s) => s.name === "Set up Cloud SDK",
    );
    const resolveIdx = prepareSteps.findIndex(
      (s) => s.name === "Resolve voice-media-worker secret mounts",
    );
    expect(checkoutIdx).toBeGreaterThanOrEqual(0);
    expect(verifyIdx).toBeGreaterThan(checkoutIdx);
    expect(authIdx).toBeGreaterThan(verifyIdx);
    expect(gcloudIdx).toBeGreaterThan(authIdx);
    expect(resolveIdx).toBeGreaterThan(gcloudIdx);

    const checkoutStep = prepareSteps[checkoutIdx]!;
    expect(checkoutStep.uses).toBe("actions/checkout@v4");
    expect(checkoutStep.with?.ref).toBe("${{ github.sha }}");
    expect(checkoutStep.with?.path).toBe("_workflow_harness");

    const verifyStep = prepareSteps[verifyIdx]!;
    expect(verifyStep.env?.WORKFLOW_SHA).toBe("${{ github.sha }}");
    const verifySyntax = spawnSync("bash", ["-n", "-c", verifyStep.run ?? ""], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(verifySyntax.status, verifySyntax.stderr).toBe(0);

    const resolveStep = prepareSteps[resolveIdx]!;
    expect(resolveStep.id).toBe("voice_media_worker_secrets");
    expect(resolveStep.env?.DEV_VOICE_OPENAI_KEY_VERSION).toBe(
      "${{ vars.DEV_VOICE_OPENAI_KEY_VERSION }}",
    );
    expect(resolveStep.env?.SECRET_PREFIX).toBe(
      "${{ steps.resolve.outputs.secret_prefix }}",
    );
    expect(resolveStep.env?.PROJECT_ID).toBe(
      "${{ steps.resolve.outputs.project_id }}",
    );
    expect(resolveStep.run).toContain(
      "_workflow_harness/operations/deployment/resolve-voice-media-worker-secret-mounts.sh",
    );
    expect(resolveStep.run).not.toContain(
      "./operations/deployment/resolve-voice-media-worker-secret-mounts.sh",
    );
    expect(resolveStep.run).toContain('"${DEV_VOICE_OPENAI_KEY_VERSION:-}"');
    const deployResolveSyntax = spawnSync(
      "bash",
      ["-n", "-c", resolveStep.run ?? ""],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );
    expect(deployResolveSyntax.status, deployResolveSyntax.stderr).toBe(0);

    expect(prepareJob.outputs?.voice_media_worker_secret_mounts).toBe(
      "${{ steps.voice_media_worker_secrets.outputs.secret_mounts }}",
    );
    expect(prepareJob.outputs?.voice_media_worker_native_route_enabled).toBe(
      "${{ steps.voice_media_worker_secrets.outputs.native_route_enabled }}",
    );

    expect(
      deploySteps.some(
        (s) => s.name === "Resolve voice-media-worker secret mounts",
      ),
    ).toBe(false);
    const deployWorkerStep = deploySteps.find(
      (s) => s.name === "Deploy — voice-media-worker",
    );
    expect(deployWorkerStep?.run).toContain(
      "${{ needs.prepare.outputs.voice_media_worker_secret_mounts }}",
    );
    expect(deployWorkerStep?.run).toContain(
      "${{ needs.prepare.outputs.voice_media_worker_native_route_enabled }}",
    );
    expect(deployWorkerStep?.run).not.toContain(
      "steps.voice_media_worker_secrets.outputs.",
    );

    const probeWorkflow = readFileSync(probeWorkflowPath, "utf8");
    const probeStep = extractStepBlock(
      probeWorkflow,
      "Check GCP IAM and service prerequisites (read-only; never grants IAM)",
    );
    expect(probeStep).toContain(
      "DEV_VOICE_OPENAI_KEY_VERSION: ${{ vars.DEV_VOICE_OPENAI_KEY_VERSION }}",
    );
    expect(probeStep).toContain(
      "_harness/operations/deployment/resolve-voice-media-worker-secret-mounts.sh",
    );
    expect(probeStep).toContain('"${DEV_VOICE_OPENAI_KEY_VERSION:-}"');
    expect(probeStep).not.toContain(
      'resolve-voice-media-worker-secret-mounts.sh "${{ steps.target.outputs.secret_prefix }}" "$project_id" || true',
    );
    const probeScript = extractStepRunScript(probeStep, {
      "steps.target.outputs.project_id": "drts-dev-devcc-20260825",
      "steps.target.outputs.region": "us-central1",
      "steps.target.outputs.api_service": "drts-dev-api",
      "steps.target.outputs.secret_prefix": "drts-dev",
      "steps.inputs.outputs.dry_run": "true",
    });
    const probeSyntax = spawnSync("bash", ["-n", "-c", probeScript], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(probeSyntax.status, probeSyntax.stderr).toBe(0);
  }, 20_000);

  it("executes the extracted deploy-dev.yml step and fails closed on disabled versions", () => {
    const parsedDeploy = parseWorkflowYaml(deployWorkflowPath);
    const resolveStep = parsedDeploy.jobs.prepare!.steps!.find(
      (s) => s.name === "Resolve voice-media-worker secret mounts",
    )!;
    const deployScript = resolveStep.run!;

    const okCtx = createMockGcloudEnv({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
      secretVersionStates: bothVersionsEnabled,
    });
    stageWorkflowHarnessResolver(okCtx.dir, { sourcePath: helperPath });
    const okOutPath = path.join(okCtx.dir, "github-output.txt");
    writeFileSync(okOutPath, "");
    const okRun = spawnSync("bash", ["-c", deployScript], {
      cwd: okCtx.dir,
      encoding: "utf8",
      env: {
        ...okCtx.env,
        GITHUB_OUTPUT: okOutPath,
        SECRET_PREFIX: "drts-dev",
        PROJECT_ID: "drts-dev-devcc-20260825",
        DEV_VOICE_OPENAI_KEY_VERSION: "2",
      },
      timeout: 15_000,
    });
    expect(okRun.status, okRun.stderr).toBe(0);
    expect(parseKeyValueFile(okOutPath)).toEqual({
      secret_mounts:
        "OPENAI_API_KEY=drts-dev-voice-openai-api-key:2,VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:2",
      native_route_enabled: "true",
    });
    assertReadOnlyMetadataCalls(okCtx.readCalls());

    const failCtx = createMockGcloudEnv({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
      secretVersionStates: {
        "drts-dev-voice-openai-api-key:1": "DISABLED",
        "drts-dev-voice-openai-api-key:2": "ENABLED",
      },
    });
    stageWorkflowHarnessResolver(failCtx.dir, { sourcePath: helperPath });
    const failOutPath = path.join(failCtx.dir, "github-output.txt");
    writeFileSync(failOutPath, "");
    const failRun = spawnSync("bash", ["-c", deployScript], {
      cwd: failCtx.dir,
      encoding: "utf8",
      env: {
        ...failCtx.env,
        GITHUB_OUTPUT: failOutPath,
        SECRET_PREFIX: "drts-dev",
        PROJECT_ID: "drts-dev-devcc-20260825",
        DEV_VOICE_OPENAI_KEY_VERSION: "1",
      },
      timeout: 15_000,
    });
    expect(failRun.status).toBe(1);
    expect(readFileSync(failOutPath, "utf8")).toBe("");
    expect(failRun.stderr).toContain("state=DISABLED");
  });

  it("binds deploy-dev.yml version resolution to _workflow_harness (github.sha) and never silently falls back to a legacy source_ref resolver", () => {
    const parsedDeploy = parseWorkflowYaml(deployWorkflowPath);
    const prepareSteps = parsedDeploy.jobs.prepare!.steps!;
    const resolveStep = prepareSteps.find(
      (s) => s.name === "Resolve voice-media-worker secret mounts",
    )!;
    const verifyStep = prepareSteps.find(
      (s) => s.name === "Verify workflow resolver checkout SHA",
    )!;
    const legacyResolverContent = loadLegacy3eabe0faResolver();
    const versionStates = {
      "drts-dev-voice-openai-api-key:1": "ENABLED",
      "drts-dev-voice-openai-api-key:2": "ENABLED",
      "drts-dev-voice-openai-api-key:3": "DISABLED",
      "drts-dev-voice-openai-api-key:latest": "ENABLED",
    };

    function runInDualCheckout(
      versionEnv: string,
      includeWorkflowHarness: boolean,
    ) {
      const ctx = createMockGcloudEnv({
        presentSecrets: ["drts-dev-voice-openai-api-key"],
        secretVersionStates: versionStates,
      });
      const legacyPath = stageWorkflowHarnessResolver(
        ctx.dir,
        { content: legacyResolverContent },
        "operations/deployment",
      );
      if (includeWorkflowHarness) {
        stageWorkflowHarnessResolver(ctx.dir, { sourcePath: helperPath });
      }
      const outPath = path.join(ctx.dir, "github-output.txt");
      writeFileSync(outPath, "");
      const res = spawnSync("bash", ["-c", resolveStep.run!], {
        cwd: ctx.dir,
        encoding: "utf8",
        env: {
          ...ctx.env,
          GITHUB_OUTPUT: outPath,
          SECRET_PREFIX: "drts-dev",
          PROJECT_ID: "drts-dev-devcc-20260825",
          DEV_VOICE_OPENAI_KEY_VERSION: versionEnv,
        },
        timeout: 15_000,
      });
      return {
        ...res,
        legacyPath,
        outputs: parseKeyValueFile(outPath),
        rawOutput: readFileSync(outPath, "utf8"),
        gcloudCalls: ctx.readCalls(),
      };
    }

    // Reproduce the pre-fix Finding 1 defect using the legacy 3eabe0fa74 script directly:
    // it ignores the 3rd arg and returns :latest with exit 0 for every input.
    for (const versionEnv of ["1", "3", "99", "invalid"]) {
      const legacyCtx = createMockGcloudEnv({
        presentSecrets: ["drts-dev-voice-openai-api-key"],
        secretVersionStates: versionStates,
      });
      const legacyPath = stageWorkflowHarnessResolver(
        legacyCtx.dir,
        { content: legacyResolverContent },
        "operations/deployment",
      );
      const legacyRun = spawnSync(
        "bash",
        [legacyPath, "drts-dev", "drts-dev-devcc-20260825", versionEnv],
        {
          cwd: legacyCtx.dir,
          encoding: "utf8",
          env: legacyCtx.env,
          timeout: 15_000,
        },
      );
      expect(legacyRun.status, `legacy input=${versionEnv}`).toBe(0);
      expect(legacyRun.stdout).toContain(
        "OPENAI_API_KEY=drts-dev-voice-openai-api-key:latest,VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:latest",
      );
    }

    // With the workflow step bound to _workflow_harness, valid versions mount
    // the exact requested version (never :latest) even when legacy source_ref sits in cwd.
    for (const versionEnv of ["1", "2"]) {
      const okRun = runInDualCheckout(versionEnv, true);
      expect(okRun.status, okRun.stderr).toBe(0);
      expect(okRun.outputs).toEqual({
        secret_mounts: `OPENAI_API_KEY=drts-dev-voice-openai-api-key:${versionEnv},VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:${versionEnv}`,
        native_route_enabled: "true",
      });
      assertReadOnlyMetadataCalls(okRun.gcloudCalls);
    }

    // Disabled, missing, and invalid inputs fail closed with empty outputs.
    const disabledRun = runInDualCheckout("3", true);
    expect(disabledRun.status).toBe(1);
    expect(disabledRun.rawOutput).toBe("");
    expect(disabledRun.stderr).toContain("state=DISABLED");
    assertReadOnlyMetadataCalls(disabledRun.gcloudCalls);

    const missingRun = runInDualCheckout("99", true);
    expect(missingRun.status).toBe(1);
    expect(missingRun.rawOutput).toBe("");
    expect(missingRun.stderr).toContain("version 99 was not found");
    assertReadOnlyMetadataCalls(missingRun.gcloudCalls);

    const invalidRun = runInDualCheckout("invalid", true);
    expect(invalidRun.status).toBe(1);
    expect(invalidRun.rawOutput).toBe("");
    expect(invalidRun.gcloudCalls).toEqual([]);
    expect(invalidRun.stderr).toContain("Invalid DEV_VOICE_OPENAI_KEY_VERSION");

    // Missing _workflow_harness resolver fails closed rather than falling back to legacy cwd script.
    const absentHarnessRun = runInDualCheckout("1", false);
    expect(absentHarnessRun.status).toBe(1);
    expect(absentHarnessRun.rawOutput).toBe("");
    expect(absentHarnessRun.gcloudCalls).toEqual([]);
    expect(absentHarnessRun.stderr).toContain(
      "Missing executable _workflow_harness/operations/deployment/resolve-voice-media-worker-secret-mounts.sh",
    );

    // Exercise the extracted SHA verification step against a real temporary git repo.
    const gitDir = mkdtempSync(path.join(tmpdir(), "vmw-harness-sha-"));
    temporaryDirectories.push(gitDir);
    const harnessDir = path.join(gitDir, "_workflow_harness");
    mkdirSync(harnessDir, { recursive: true });
    expect(
      spawnSync("git", ["init", "-q"], { cwd: harnessDir, encoding: "utf8" })
        .status,
    ).toBe(0);
    expect(
      spawnSync("git", ["config", "user.email", "test@example.invalid"], {
        cwd: harnessDir,
        encoding: "utf8",
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["config", "user.name", "Test"], {
        cwd: harnessDir,
        encoding: "utf8",
      }).status,
    ).toBe(0);
    writeFileSync(path.join(harnessDir, "marker.txt"), "ok\n");
    expect(
      spawnSync("git", ["add", "marker.txt"], {
        cwd: harnessDir,
        encoding: "utf8",
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["commit", "-q", "-m", "fixture"], {
        cwd: harnessDir,
        encoding: "utf8",
      }).status,
    ).toBe(0);
    const headSha = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: harnessDir,
      encoding: "utf8",
    }).stdout.trim();

    const shaOk = spawnSync("bash", ["-c", verifyStep.run!], {
      cwd: gitDir,
      encoding: "utf8",
      env: { ...process.env, WORKFLOW_SHA: headSha },
      timeout: 15_000,
    });
    expect(shaOk.status, shaOk.stderr).toBe(0);

    const shaMismatch = spawnSync("bash", ["-c", verifyStep.run!], {
      cwd: gitDir,
      encoding: "utf8",
      env: { ...process.env, WORKFLOW_SHA: "0".repeat(40) },
      timeout: 15_000,
    });
    expect(shaMismatch.status).toBe(1);
    expect(shaMismatch.stderr).toContain("SHA mismatch");
  }, 20_000);

  it("preflights OpenAI secret version in prepare before build-push, migrate, and all 13 deploys (including skip_migration and always()) and reuses outputs in Deploy — voice-media-worker", () => {
    const parsedDeploy = parseWorkflowYaml(deployWorkflowPath);
    const prepareJob = parsedDeploy.jobs.prepare!;
    const buildPushJob = parsedDeploy.jobs["build-push"]!;
    const migrateJob = parsedDeploy.jobs.migrate!;
    const deployJob = parsedDeploy.jobs.deploy!;
    const healthCheckJob = parsedDeploy.jobs["health-check"]!;

    // prepare performs no mutations/deploys.
    const prepareRunBlob = (prepareJob.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(prepareRunBlob).not.toContain("gcloud run deploy");
    expect(prepareRunBlob).not.toContain("deploy-cloud-run-service.sh");
    expect(prepareRunBlob).not.toContain("gcloud run jobs execute");

    // Job graph ordering and explicit prepare success guard on deploy's always().
    expect(normalizeNeeds(buildPushJob.needs)).toEqual(["prepare"]);
    expect(normalizeNeeds(migrateJob.needs)).toEqual(["prepare", "build-push"]);
    expect(normalizeNeeds(deployJob.needs)).toEqual([
      "prepare",
      "build-push",
      "migrate",
    ]);
    expect(deployJob.if).toContain("needs.prepare.result == 'success'");

    // Confirm all 13 Deploy — * steps live inside deploy.
    const deployServiceSteps = (deployJob.steps ?? [])
      .map((s) => s.name ?? "")
      .filter((name) => name.startsWith("Deploy — "));
    expect(deployServiceSteps).toEqual([
      "Deploy — api",
      "Deploy — platform-admin-web",
      "Deploy — ops-console-web",
      "Deploy — fleet-partner-portal-web",
      "Deploy — tenant-console-web",
      "Deploy — bank-console-web",
      "Deploy — referral-embed-web",
      "Deploy — enterprise-dispatch-web",
      "Deploy — channel-partner-portal-web",
      "Deploy — passenger-app-web",
      "Deploy — agency-portal-web",
      "Deploy — partner-booking-web",
      "Deploy — voice-media-worker",
    ]);

    const resolveStep = prepareJob.steps!.find(
      (s) => s.name === "Resolve voice-media-worker secret mounts",
    )!;
    const versionStates = {
      "drts-dev-voice-openai-api-key:1": "ENABLED",
      "drts-dev-voice-openai-api-key:2": "ENABLED",
      "drts-dev-voice-openai-api-key:3": "DISABLED",
    };

    function simulateWorkflow(
      prepareResult: "success" | "failure",
      skipMigration: "true" | "false",
    ) {
      const inputs = { skip_migration: skipMigration };
      const results: Record<string, string> = { prepare: prepareResult };
      const buildShouldRun = evaluateJobIfExpression(
        buildPushJob.if,
        { prepare: results.prepare! },
        inputs,
      );
      results["build-push"] = buildShouldRun ? "success" : "skipped";

      const migrateShouldRun = evaluateJobIfExpression(
        migrateJob.if,
        {
          prepare: results.prepare!,
          "build-push": results["build-push"]!,
        },
        inputs,
      );
      results.migrate = migrateShouldRun ? "success" : "skipped";

      const deployShouldRun = evaluateJobIfExpression(
        deployJob.if,
        {
          prepare: results.prepare!,
          "build-push": results["build-push"]!,
          migrate: results.migrate!,
        },
        inputs,
      );
      results.deploy = deployShouldRun ? "success" : "skipped";

      const healthShouldRun = evaluateJobIfExpression(
        healthCheckJob.if,
        {
          prepare: results.prepare!,
          deploy: results.deploy!,
        },
        inputs,
      );
      results["health-check"] = healthShouldRun ? "success" : "skipped";
      return {
        results,
        deployedServices: deployShouldRun ? deployServiceSteps : [],
      };
    }

    // Drive prepareResult from actual execution of the extracted resolver step.
    for (const badVersion of ["3", "99", "invalid"]) {
      const ctx = createMockGcloudEnv({
        presentSecrets: ["drts-dev-voice-openai-api-key"],
        secretVersionStates: versionStates,
      });
      stageWorkflowHarnessResolver(ctx.dir, { sourcePath: helperPath });
      const outPath = path.join(ctx.dir, "github-output.txt");
      writeFileSync(outPath, "");
      const res = spawnSync("bash", ["-c", resolveStep.run!], {
        cwd: ctx.dir,
        encoding: "utf8",
        env: {
          ...ctx.env,
          GITHUB_OUTPUT: outPath,
          SECRET_PREFIX: "drts-dev",
          PROJECT_ID: "drts-dev-devcc-20260825",
          DEV_VOICE_OPENAI_KEY_VERSION: badVersion,
        },
        timeout: 15_000,
      });
      expect(res.status, `version=${badVersion}`).toBe(1);
      expect(readFileSync(outPath, "utf8")).toBe("");
      const prepareResult = res.status === 0 ? "success" : "failure";

      for (const skipMigration of ["false", "true"] as const) {
        const sim = simulateWorkflow(prepareResult, skipMigration);
        expect(sim.results["build-push"]).toBe("skipped");
        expect(sim.results.migrate).toBe("skipped");
        expect(sim.results.deploy).toBe("skipped");
        expect(sim.results["health-check"]).toBe("skipped");
        expect(sim.deployedServices).toEqual([]);
      }
    }

    // Even if build-push were hypothetically success and migrate skipped/success,
    // deploy's always() condition itself must still reject prepare=failure.
    expect(
      evaluateJobIfExpression(
        deployJob.if,
        {
          prepare: "failure",
          "build-push": "success",
          migrate: "skipped",
        },
        { skip_migration: "true" },
      ),
    ).toBe(false);
    expect(
      evaluateJobIfExpression(
        deployJob.if,
        {
          prepare: "failure",
          "build-push": "success",
          migrate: "success",
        },
        { skip_migration: "false" },
      ),
    ).toBe(false);

    // Valid prepare execution allows both normal and skip_migration paths.
    const okCtx = createMockGcloudEnv({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
      secretVersionStates: versionStates,
    });
    stageWorkflowHarnessResolver(okCtx.dir, { sourcePath: helperPath });
    const okOutPath = path.join(okCtx.dir, "github-output.txt");
    writeFileSync(okOutPath, "");
    const okRes = spawnSync("bash", ["-c", resolveStep.run!], {
      cwd: okCtx.dir,
      encoding: "utf8",
      env: {
        ...okCtx.env,
        GITHUB_OUTPUT: okOutPath,
        SECRET_PREFIX: "drts-dev",
        PROJECT_ID: "drts-dev-devcc-20260825",
        DEV_VOICE_OPENAI_KEY_VERSION: "1",
      },
      timeout: 15_000,
    });
    expect(okRes.status, okRes.stderr).toBe(0);
    const prepareOutputs = parseKeyValueFile(okOutPath);
    expect(prepareOutputs).toEqual({
      secret_mounts:
        "OPENAI_API_KEY=drts-dev-voice-openai-api-key:1,VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:1",
      native_route_enabled: "true",
    });

    const normalSim = simulateWorkflow("success", "false");
    expect(normalSim.results.migrate).toBe("success");
    expect(normalSim.results.deploy).toBe("success");
    expect(normalSim.deployedServices).toHaveLength(13);

    const skipSim = simulateWorkflow("success", "true");
    expect(skipSim.results.migrate).toBe("skipped");
    expect(skipSim.results.deploy).toBe("success");
    expect(skipSim.deployedServices).toHaveLength(13);

    // Verify Deploy — voice-media-worker reuses pre-validated prepare outputs
    // and never calls resolve-voice-media-worker-secret-mounts.sh.
    const deployWorkerStep = extractStepBlock(
      readFileSync(deployWorkflowPath, "utf8"),
      "Deploy — voice-media-worker",
    );
    const runDeployWorker = (
      secretMountsOut: string,
      nativeRouteEnabledOut: string,
    ) => {
      const ctx = createMockGcloudEnv({
        presentSecrets: ["drts-dev-voice-openai-api-key"],
        secretVersionStates: versionStates,
      });
      const deployCallLog = path.join(ctx.dir, "deploy-calls.log");
      writeFileSync(deployCallLog, "");
      const opsDir = path.join(ctx.dir, "operations/deployment");
      mkdirSync(opsDir, { recursive: true });
      const mockDeployScript = path.join(opsDir, "deploy-cloud-run-service.sh");
      writeFileSync(
        mockDeployScript,
        `#!/usr/bin/env bash\nset -euo pipefail\nprintf '%s\\n' "$*" >> "$DEPLOY_CALL_LOG"\n`,
      );
      chmodSync(mockDeployScript, 0o755);
      const spyResolver = path.join(
        opsDir,
        "resolve-voice-media-worker-secret-mounts.sh",
      );
      writeFileSync(
        spyResolver,
        `#!/usr/bin/env bash\necho "FORBIDDEN: resolver must not run in deploy" >&2\nexit 97\n`,
      );
      chmodSync(spyResolver, 0o755);

      const script = extractStepRunScript(deployWorkerStep, {
        "needs.prepare.outputs.registry":
          "us-central1-docker.pkg.dev/proj/drts",
        "needs.build-push.outputs.image_tag": "abcdef123456",
        "needs.prepare.outputs.voice_media_worker_secret_mounts":
          secretMountsOut,
        "needs.prepare.outputs.voice_media_worker_native_route_enabled":
          nativeRouteEnabledOut,
        "needs.prepare.outputs.project_id": "drts-dev-devcc-20260825",
        "needs.prepare.outputs.region": "us-central1",
        "needs.prepare.outputs.voice_media_worker_service":
          "drts-dev-voice-media-worker",
        "needs.prepare.outputs.runtime_service_account":
          "runtime@drts-dev-devcc-20260825.iam.gserviceaccount.com",
        "needs.build-push.outputs.candidate_sha": "a".repeat(40),
        "steps.api_url.outputs.url": "https://drts-dev-api.example.invalid",
      });
      const res = spawnSync("bash", ["-c", script], {
        cwd: ctx.dir,
        encoding: "utf8",
        env: { ...ctx.env, DEPLOY_CALL_LOG: deployCallLog },
        timeout: 15_000,
      });
      return {
        ...res,
        deployCalls: readFileSync(deployCallLog, "utf8")
          .split(/\r?\n/)
          .filter(Boolean),
      };
    };

    const workerOk = runDeployWorker(
      prepareOutputs.secret_mounts!,
      prepareOutputs.native_route_enabled!,
    );
    expect(workerOk.status, workerOk.stderr).toBe(0);
    expect(workerOk.deployCalls).toHaveLength(1);
    expect(workerOk.deployCalls[0]).toContain(
      "--set-secrets OPENAI_API_KEY=drts-dev-voice-openai-api-key:1,VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:1",
    );

    const workerMissingOutput = runDeployWorker("", "");
    expect(workerMissingOutput.status).toBe(1);
    expect(workerMissingOutput.deployCalls).toEqual([]);
    expect(workerMissingOutput.stderr).toContain(
      "Missing pre-validated voice-media-worker secret resolution outputs from prepare",
    );
  }, 20_000);

  it("executes the extracted voice-d2-live-provider-probe.yml iam_check step and fails closed on disabled or invalid versions", () => {
    const probeWorkflow = readFileSync(probeWorkflowPath, "utf8");
    const probeStep = extractStepBlock(
      probeWorkflow,
      "Check GCP IAM and service prerequisites (read-only; never grants IAM)",
    );
    const probeScript = extractStepRunScript(probeStep, {
      "steps.target.outputs.project_id": "drts-dev-devcc-20260825",
      "steps.target.outputs.region": "us-central1",
      "steps.target.outputs.api_service": "drts-dev-api",
      "steps.target.outputs.secret_prefix": "drts-dev",
      "steps.inputs.outputs.dry_run": "true",
    });

    function runProbeIamStep(
      versionEnv: string,
      secretVersionStates: Record<string, string>,
    ) {
      const ctx = createMockGcloudEnv({
        presentSecrets: ["drts-dev-voice-openai-api-key"],
        secretVersionStates,
      });
      const stagedHelperDir = path.join(
        ctx.dir,
        "_harness/operations/deployment",
      );
      mkdirSync(stagedHelperDir, { recursive: true });
      const stagedHelper = path.join(
        stagedHelperDir,
        "resolve-voice-media-worker-secret-mounts.sh",
      );
      copyFileSync(helperPath, stagedHelper);
      chmodSync(stagedHelper, 0o755);

      const outputPath = path.join(ctx.dir, "github-output.txt");
      writeFileSync(outputPath, "");
      const res = spawnSync("bash", ["-c", probeScript], {
        cwd: ctx.dir,
        encoding: "utf8",
        env: {
          ...ctx.env,
          GITHUB_OUTPUT: outputPath,
          DEV_VOICE_OPENAI_KEY_VERSION: versionEnv,
        },
        timeout: 15_000,
      });
      return {
        ...res,
        outputs: parseKeyValueFile(outputPath),
        gcloudCalls: ctx.readCalls(),
      };
    }

    const okRun = runProbeIamStep("2", bothVersionsEnabled);
    expect(okRun.status, okRun.stderr).toBe(0);
    expect(okRun.outputs.ok).toBe("true");
    expect(okRun.outputs.secret_mounts).toBe(
      "OPENAI_API_KEY=drts-dev-voice-openai-api-key:2,VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:2",
    );

    const disabledRun = runProbeIamStep("1", {
      "drts-dev-voice-openai-api-key:1": "DISABLED",
      "drts-dev-voice-openai-api-key:2": "ENABLED",
    });
    expect(disabledRun.status).toBe(1);
    expect(disabledRun.outputs.ok).not.toBe("true");
    expect(disabledRun.outputs.secret_mounts).toBeUndefined();

    const invalidRun = runProbeIamStep("bad-version", bothVersionsEnabled);
    expect(invalidRun.status).toBe(1);
    expect(invalidRun.outputs.ok).not.toBe("true");
    expect(invalidRun.outputs.secret_mounts).toBeUndefined();
    expect(invalidRun.stderr).toContain("Invalid DEV_VOICE_OPENAI_KEY_VERSION");
    expect(invalidRun.stderr).not.toContain("bad-version");
  });
});
