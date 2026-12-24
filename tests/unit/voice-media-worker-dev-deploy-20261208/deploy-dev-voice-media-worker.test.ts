import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runSecretMountHelper(options: {
  presentSecrets?: readonly string[];
  errorSecret?: { name: string; stderr: string };
}) {
  const dir = mkdtempSync(path.join(tmpdir(), "vmw-secret-mounts-"));
  temporaryDirectories.push(dir);
  const binDir = path.join(dir, "bin");
  mkdirSync(binDir);
  const mockGcloud = path.join(binDir, "gcloud");
  writeFileSync(
    mockGcloud,
    `#!/usr/bin/env bash
set -euo pipefail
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
`,
  );
  chmodSync(mockGcloud, 0o755);

  return spawnSync(
    "bash",
    [helperPath, "drts-dev", "drts-dev-devcc-20260825"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        MOCK_PRESENT_SECRETS: (options.presentSecrets ?? []).join(","),
        MOCK_ERROR_SECRET: options.errorSecret?.name ?? "",
        MOCK_ERROR_STDERR: options.errorSecret?.stderr ?? "",
      },
    },
  );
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
