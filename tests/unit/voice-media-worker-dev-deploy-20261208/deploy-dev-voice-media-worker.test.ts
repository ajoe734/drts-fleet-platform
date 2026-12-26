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
  return { ...result, gcloudCalls: readCalls() };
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
    for (const arg of [undefined, "", "latest"]) {
      const result = runSecretMountHelper({
        presentSecrets: ["drts-dev-voice-openai-api-key"],
        secretVersionStates: bothVersionsEnabled,
        openaiKeyVersionArg: arg,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split("\n")).toEqual([
        "secret_mounts=OPENAI_API_KEY=drts-dev-voice-openai-api-key:latest,VOICE_NATIVE_REALTIME_API_KEY=drts-dev-voice-openai-api-key:latest",
        "native_route_enabled=true",
      ]);
      expect(result.stderr).toContain("version=latest.");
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

    const deployWorkflow = readFileSync(deployWorkflowPath, "utf8");
    const deployStep = extractStepBlock(
      deployWorkflow,
      "Resolve voice-media-worker secret mounts",
    );
    expect(deployStep).toContain(
      "DEV_VOICE_OPENAI_KEY_VERSION: ${{ vars.DEV_VOICE_OPENAI_KEY_VERSION }}",
    );
    expect(deployStep).toContain('"${DEV_VOICE_OPENAI_KEY_VERSION:-}"');
    const deployScript = extractStepRunScript(deployStep, {
      "needs.prepare.outputs.secret_prefix": "drts-dev",
      "needs.prepare.outputs.project_id": "drts-dev-devcc-20260825",
    });
    const deploySyntax = spawnSync("bash", ["-n", "-c", deployScript], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(deploySyntax.status, deploySyntax.stderr).toBe(0);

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
    expect(probeStep).not.toContain("resolve-voice-media-worker-secret-mounts.sh \"${{ steps.target.outputs.secret_prefix }}\" \"$project_id\" || true");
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
  });

  it("executes the extracted deploy-dev.yml step and fails closed on disabled versions", () => {
    const deployWorkflow = readFileSync(deployWorkflowPath, "utf8");
    const deployStep = extractStepBlock(
      deployWorkflow,
      "Resolve voice-media-worker secret mounts",
    );
    const deployScript = extractStepRunScript(deployStep, {
      "needs.prepare.outputs.secret_prefix": "drts-dev",
      "needs.prepare.outputs.project_id": "drts-dev-devcc-20260825",
    });

    const okCtx = createMockGcloudEnv({
      presentSecrets: ["drts-dev-voice-openai-api-key"],
      secretVersionStates: bothVersionsEnabled,
    });
    const okOutPath = path.join(okCtx.dir, "github-output.txt");
    writeFileSync(okOutPath, "");
    const okRun = spawnSync("bash", ["-c", deployScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...okCtx.env,
        GITHUB_OUTPUT: okOutPath,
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
    const failOutPath = path.join(failCtx.dir, "github-output.txt");
    writeFileSync(failOutPath, "");
    const failRun = spawnSync("bash", ["-c", deployScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...failCtx.env,
        GITHUB_OUTPUT: failOutPath,
        DEV_VOICE_OPENAI_KEY_VERSION: "1",
      },
      timeout: 15_000,
    });
    expect(failRun.status).toBe(1);
    expect(readFileSync(failOutPath, "utf8")).toBe("");
    expect(failRun.stderr).toContain("state=DISABLED");
  });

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
