import { spawnSync } from "node:child_process";
import {
  chmodSync,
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

const repoRoot = path.resolve(__dirname, "../..");
const workflowPath = path.join(repoRoot, ".github/workflows/deploy-dev.yml");
const helperPath = path.join(
  repoRoot,
  "operations/deployment/resolve-voice-dialogue-snapshot-secret-mounts.sh",
);
const workflow = readFileSync(workflowPath, "utf8");

const temporaryDirectories: string[] = [];

const KEY_VERSION_SUFFIX = "voice-dialogue-snapshot-key-version";
const ENCRYPTION_KEY_SUFFIX = "voice-dialogue-snapshot-encryption-key";
const KEY_VERSION_ENV = "VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION";
const ENCRYPTION_KEY_ENV = "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY";
const CANARY_SECRET_VALUE = "CANARY_SECRET_VALUE_MUST_NEVER_APPEAR";

const REQUIRED_BASE_SECRETS = [
  "drts-dev-controlled-download-signing-secret",
  "drts-dev-workload-identity-google-service-principals",
  "drts-dev-referral-embed-partner-ingress-key",
] as const;

const EXISTING_OPTIONAL_SECRETS = [
  "drts-dev-password-pepper",
  "drts-dev-totp-encryption-key",
] as const;

const ARTIFACT_PROVIDER_SECRET_SUFFIX =
  ",REMITTANCE_PROOF_S3_ACCESS_KEY_ID=drts-dev-remittance-proof-s3-access-key-id:latest";

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function extractStepBlock(source: string, stepName: string): string {
  const marker = `      - name: ${stepName}\n`;
  const start = source.indexOf(marker);
  if (start < 0) {
    throw new Error(`Missing workflow step: ${stepName}`);
  }
  const end = source.indexOf("\n      - name:", start + marker.length);
  return source.slice(start, end < 0 ? undefined : end);
}

function extractRunScalar(stepBlock: string): string {
  const marker = "        run: |\n";
  const index = stepBlock.indexOf(marker);
  if (index < 0) {
    throw new Error("Missing run scalar in step block");
  }
  return stepBlock
    .slice(index + marker.length)
    .split("\n")
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n");
}

function parseKeyValueOutput(raw: string): Record<string, string> {
  return Object.fromEntries(
    raw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

function createMockGcloudEnv(options: {
  presentSecrets?: readonly string[];
  errorSecrets?: Record<string, string>;
  deployLogPath?: string;
}) {
  const dir = mkdtempSync(path.join(tmpdir(), "drts-voice-snap-secrets-"));
  temporaryDirectories.push(dir);
  const binDir = path.join(dir, "bin");
  mkdirSync(binDir);
  const callsLog = path.join(dir, "gcloud-calls.log");
  const outputPath = path.join(dir, "github-output");
  writeFileSync(callsLog, "");
  writeFileSync(outputPath, "");

  const gcloudPath = path.join(binDir, "gcloud");
  const errorCases = Object.entries(options.errorSecrets ?? {})
    .map(([secretName, errMsg]) => {
      const escapedName = secretName.replaceAll("'", "'\\''");
      if (errMsg === "__EMPTY__") {
        return `    '${escapedName}') exit 1 ;;`;
      }
      const escapedErr = errMsg.replaceAll("'", "'\\''");
      return `    '${escapedName}') printf '%s\\n' '${escapedErr}' >&2; exit 1 ;;`;
    })
    .join("\n");
  writeFileSync(
    gcloudPath,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GCLOUD_CALLS_LOG"
if [[ "\${1:-}" == "secrets" && "\${2:-}" == "versions" && "\${3:-}" == "access" ]]; then
  echo "${CANARY_SECRET_VALUE}"
  exit 0
fi
if [[ "\${1:-}" == "secrets" && "\${2:-}" == "describe" ]]; then
  secret_name="\${3:-}"
${
  errorCases
    ? `  case "$secret_name" in\n${errorCases}\n  esac\n`
    : ""
}  case ",\${MOCK_PRESENT_SECRETS:-}," in
    *,"\${secret_name}",*)
      printf 'name: projects/test/secrets/%s\\n' "$secret_name"
      exit 0
      ;;
    *)
      echo "ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [$secret_name] not found." >&2
      exit 1
      ;;
  esac
fi
if [[ "\${1:-}" == "run" && "\${2:-}" == "services" && "\${3:-}" == "describe" ]]; then
  exit 1
fi
if [[ "\${1:-}" == "run" && "\${2:-}" == "deploy" ]]; then
  if [[ -n "\${DEPLOY_LOG:-}" ]]; then
    python3 -c '
import json, os, sys
with open(os.environ["DEPLOY_LOG"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps(sys.argv[1:]) + "\\n")
' "$@"
  fi
  exit 0
fi
echo "UNEXPECTED_GCLOUD_INVOCATION: $*" >&2
exit 99
`,
  );
  chmodSync(gcloudPath, 0o755);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    GCLOUD_CALLS_LOG: callsLog,
    GITHUB_OUTPUT: outputPath,
    MOCK_PRESENT_SECRETS: (options.presentSecrets ?? []).join(","),
    ...(options.deployLogPath ? { DEPLOY_LOG: options.deployLogPath } : {}),
  };

  return {
    dir,
    callsLog,
    outputPath,
    env,
    readCalls: () =>
      readFileSync(callsLog, "utf8").trim().split("\n").filter(Boolean),
    readOutputs: () => parseKeyValueOutput(readFileSync(outputPath, "utf8")),
  };
}

function runHelper(options: {
  secretPrefix?: string;
  projectId?: string;
  presentSecrets?: readonly string[];
  errorSecrets?: Record<string, string>;
}) {
  const mock = createMockGcloudEnv({
    ...(options.presentSecrets ? { presentSecrets: options.presentSecrets } : {}),
    ...(options.errorSecrets ? { errorSecrets: options.errorSecrets } : {}),
  });
  const result = spawnSync(
    "bash",
    [
      helperPath,
      options.secretPrefix ?? "drts-dev",
      options.projectId ?? "drts-dev-devcc-20260825",
    ],
    {
      cwd: repoRoot,
      env: mock.env,
      encoding: "utf8",
      timeout: 10000,
    },
  );
  return {
    result,
    gcloudCalls: mock.readCalls(),
  };
}

function runResolveApiSecretMountsStep(options: {
  availableSecrets?: readonly string[];
  errorSecrets?: Record<string, string>;
  secretPrefix?: string;
  projectId?: string;
}) {
  const mock = createMockGcloudEnv({
    presentSecrets: options.availableSecrets ?? REQUIRED_BASE_SECRETS,
    ...(options.errorSecrets ? { errorSecrets: options.errorSecrets } : {}),
  });
  const env: NodeJS.ProcessEnv = {
    ...mock.env,
    SECRET_PREFIX: options.secretPrefix ?? "drts-dev",
    PROJECT_ID: options.projectId ?? "drts-dev-devcc-20260825",
    ARTIFACT_PROVIDER_SECRET_SUFFIX,
  };
  delete env.DEV_DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED;
  delete env.DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED;
  delete env.DEV_OIDC_CLIENT_ID;

  const stepRun = extractRunScalar(
    extractStepBlock(workflow, "Resolve API secret mounts"),
  );
  const result = spawnSync("bash", ["-euo", "pipefail", "-c", stepRun], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: 10000,
  });
  return {
    result,
    outputs: mock.readOutputs(),
    gcloudCalls: mock.readCalls(),
  };
}

function runDeployApiStep(apiSecretsOutput: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "drts-voice-snap-deploy-api-"));
  temporaryDirectories.push(dir);
  const deployLog = path.join(dir, "deploys.jsonl");
  const mock = createMockGcloudEnv({ deployLogPath: deployLog });

  const deployStep = extractStepBlock(workflow, "Deploy — api");
  const outputs: Record<string, string> = {
    "needs.prepare.outputs.registry": "example.invalid/synthetic",
    "needs.build-push.outputs.image_tag": "synthetic-tag",
    "steps.api_secrets.outputs.api": apiSecretsOutput,
    "steps.passenger_secrets.outputs.api": "",
    "needs.prepare.outputs.api_service": "drts-dev-api",
    "needs.prepare.outputs.region": "us-central1",
    "needs.prepare.outputs.project_id": "drts-dev-devcc-20260825",
    "needs.prepare.outputs.cloudsql":
      "drts-dev-devcc-20260825:us-central1:synthetic-db",
    "needs.prepare.outputs.runtime_service_account": "runtime@example.invalid",
    "needs.prepare.outputs.api_exposure_flag": "--allow-unauthenticated",
  };
  const rendered = extractRunScalar(deployStep).replace(
    /\$\{\{\s*(.*?)\s*\}\}/g,
    (_, key: string) => {
      const value = outputs[key];
      if (value === undefined) {
        throw new Error(`Missing expression fixture: ${key}`);
      }
      return value;
    },
  );
  const result = spawnSync("bash", ["-euo", "pipefail", "-c", rendered], {
    cwd: repoRoot,
    env: {
      ...mock.env,
      API_ENV_VARS: "^@^NODE_ENV=production@DRTS_ENV=development",
    },
    encoding: "utf8",
    timeout: 10000,
  });
  const deploys = existsSync(deployLog)
    ? readFileSync(deployLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
    : [];
  return { result, deploys };
}

describe("DEV-FIX-58F96BF8F0588CAC: resolve-voice-dialogue-snapshot-secret-mounts.sh", () => {
  it("documents the standard base64 32-byte key format and uses metadata-only gcloud secrets describe", () => {
    const source = readFileSync(helperPath, "utf8");
    expect(source).toContain("gcloud secrets describe");
    expect(source).not.toContain("versions access");
    expect(source).not.toContain("secrets create");
    expect(source).toMatch(/base64/i);
    expect(source).toMatch(/32/);
  });

  it("mounts both secrets when both exist and emits no warning or error", () => {
    const { result, gcloudCalls } = runHelper({
      presentSecrets: [
        `drts-dev-${KEY_VERSION_SUFFIX}`,
        `drts-dev-${ENCRYPTION_KEY_SUFFIX}`,
      ],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(
      `${KEY_VERSION_ENV}=drts-dev-${KEY_VERSION_SUFFIX}:latest,${ENCRYPTION_KEY_ENV}=drts-dev-${ENCRYPTION_KEY_SUFFIX}:latest`,
    );
    expect(result.stderr).not.toContain("::error::");
    expect(result.stderr).not.toContain("::warning::");
    expect(gcloudCalls).toEqual([
      `secrets describe drts-dev-${KEY_VERSION_SUFFIX} --project drts-dev-devcc-20260825`,
      `secrets describe drts-dev-${ENCRYPTION_KEY_SUFFIX} --project drts-dev-devcc-20260825`,
    ]);
  });

  it("uses the provided secret_prefix and project_id", () => {
    const { result, gcloudCalls } = runHelper({
      secretPrefix: "custom-env",
      projectId: "custom-project-123",
      presentSecrets: [
        `custom-env-${KEY_VERSION_SUFFIX}`,
        `custom-env-${ENCRYPTION_KEY_SUFFIX}`,
      ],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(
      `${KEY_VERSION_ENV}=custom-env-${KEY_VERSION_SUFFIX}:latest,${ENCRYPTION_KEY_ENV}=custom-env-${ENCRYPTION_KEY_SUFFIX}:latest`,
    );
    expect(gcloudCalls).toEqual([
      `secrets describe custom-env-${KEY_VERSION_SUFFIX} --project custom-project-123`,
      `secrets describe custom-env-${ENCRYPTION_KEY_SUFFIX} --project custom-project-123`,
    ]);
  });

  it("fails with an explicit error naming the missing encryption key secret when only key-version exists", () => {
    const { result } = runHelper({
      presentSecrets: [`drts-dev-${KEY_VERSION_SUFFIX}`],
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("::error::");
    expect(result.stderr).toContain(`drts-dev-${ENCRYPTION_KEY_SUFFIX}`);
  });

  it("fails with an explicit error naming the missing key-version secret when only encryption-key exists", () => {
    const { result } = runHelper({
      presentSecrets: [`drts-dev-${ENCRYPTION_KEY_SUFFIX}`],
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("::error::");
    expect(result.stderr).toContain(`drts-dev-${KEY_VERSION_SUFFIX}`);
  });

  it("allows deploy with a warning explaining 503 rejection when neither secret exists", () => {
    const { result } = runHelper({ presentSecrets: [] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("");
    expect(result.stderr).toContain("::warning::");
    expect(result.stderr).toContain("503");
    expect(result.stderr).toContain(
      "VOICE_CONTACT_REVISION_ENCRYPTION_UNCONFIGURED",
    );
    expect(result.stderr).toContain(`drts-dev-${KEY_VERSION_SUFFIX}`);
    expect(result.stderr).toContain(`drts-dev-${ENCRYPTION_KEY_SUFFIX}`);
  });

  it.each([
    {
      name: "PERMISSION_DENIED on key-version secret",
      presentSecrets: [`drts-dev-${ENCRYPTION_KEY_SUFFIX}`],
      errorSecrets: {
        [`drts-dev-${KEY_VERSION_SUFFIX}`]:
          "ERROR: (gcloud.secrets.describe) PERMISSION_DENIED: permission denied",
      },
      expectedSecret: `drts-dev-${KEY_VERSION_SUFFIX}`,
      expectedReason: "PERMISSION_DENIED",
    },
    {
      name: "UNAUTHENTICATED on encryption-key secret when key-version is NOT_FOUND",
      presentSecrets: [],
      errorSecrets: {
        [`drts-dev-${ENCRYPTION_KEY_SUFFIX}`]:
          "ERROR: (gcloud.secrets.describe) UNAUTHENTICATED: credentials expired",
      },
      expectedSecret: `drts-dev-${ENCRYPTION_KEY_SUFFIX}`,
      expectedReason: "UNAUTHENTICATED",
    },
    {
      name: "empty stderr failure on encryption-key secret when key-version exists",
      presentSecrets: [`drts-dev-${KEY_VERSION_SUFFIX}`],
      errorSecrets: {
        [`drts-dev-${ENCRYPTION_KEY_SUFFIX}`]: "__EMPTY__",
      },
      expectedSecret: `drts-dev-${ENCRYPTION_KEY_SUFFIX}`,
      expectedReason: "Failed to describe secret",
    },
  ])(
    "fails closed on non-NOT_FOUND error: $name",
    ({ presentSecrets, errorSecrets, expectedSecret, expectedReason }) => {
      const { result } = runHelper({ presentSecrets, errorSecrets });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("::error::");
      expect(result.stderr).toContain(expectedSecret);
      expect(result.stderr).toContain(expectedReason);
    },
  );

  it("queries metadata only and never reads or prints secret content", () => {
    const { result, gcloudCalls } = runHelper({
      presentSecrets: [
        `drts-dev-${KEY_VERSION_SUFFIX}`,
        `drts-dev-${ENCRYPTION_KEY_SUFFIX}`,
      ],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(gcloudCalls.length).toBe(2);
    expect(
      gcloudCalls.every((call) => call.startsWith("secrets describe ")),
    ).toBe(true);
    expect(
      gcloudCalls.some(
        (call) => call.includes("versions access") || call.includes("create"),
      ),
    ).toBe(false);
    expect(result.stdout).not.toContain(CANARY_SECRET_VALUE);
    expect(result.stderr).not.toContain(CANARY_SECRET_VALUE);
  });
});

describe("DEV-FIX-58F96BF8F0588CAC: deploy-dev.yml Resolve API secret mounts & Deploy — api integration", () => {
  it("parses deploy-dev.yml as valid YAML and passes bash -n on both the helper and Resolve API secret mounts step", () => {
    const yamlCheck = spawnSync(
      "python3",
      [
        "-c",
        `
import sys, yaml
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = yaml.safe_load(fh)
assert isinstance(doc, dict) and "jobs" in doc and "deploy" in doc["jobs"]
steps = doc["jobs"]["deploy"]["steps"]
assert any(s.get("id") == "api_secrets" for s in steps)
`,
        workflowPath,
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(yamlCheck.status, yamlCheck.stderr).toBe(0);

    const helperSyntax = spawnSync("bash", ["-n", helperPath], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(helperSyntax.status, helperSyntax.stderr).toBe(0);

    const stepRun = extractRunScalar(
      extractStepBlock(workflow, "Resolve API secret mounts"),
    );
    const stepSyntax = spawnSync("bash", ["-n", "-c", stepRun], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(stepSyntax.status, stepSyntax.stderr).toBe(0);
  });

  it("mounts both voice dialogue snapshot secrets while preserving all existing API mounts and forwarding them to Deploy — api", () => {
    const { result, outputs, gcloudCalls } = runResolveApiSecretMountsStep({
      availableSecrets: [
        ...REQUIRED_BASE_SECRETS,
        ...EXISTING_OPTIONAL_SECRETS,
        `drts-dev-${KEY_VERSION_SUFFIX}`,
        `drts-dev-${ENCRYPTION_KEY_SUFFIX}`,
      ],
    });
    expect(result.status, result.stderr).toBe(0);
    const apiMounts = outputs.api ?? "";
    const entries = apiMounts.split(",");

    for (const expected of [
      "DATABASE_URL=drts-dev-db-url:latest",
      "API_KEY_SALT=drts-dev-api-key-salt:latest",
      "JWT_SECRET=drts-dev-jwt-secret:latest",
      "CONTROLLED_DOWNLOAD_SIGNING_SECRET=drts-dev-controlled-download-signing-secret:latest",
      "WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS=drts-dev-workload-identity-google-service-principals:latest",
      "DRTS_INTERNAL_KEY=drts-dev-jwt-secret:latest",
      "PARTNER_INGRESS_KEY_YUHE_RESIDENCE=drts-dev-referral-embed-partner-ingress-key:latest",
      "PASSWORD_PEPPER_SECRETS_JSON=drts-dev-password-pepper:latest",
      "TOTP_ENCRYPTION_KEYS_JSON=drts-dev-totp-encryption-key:latest",
      "REMITTANCE_PROOF_S3_ACCESS_KEY_ID=drts-dev-remittance-proof-s3-access-key-id:latest",
      `${KEY_VERSION_ENV}=drts-dev-${KEY_VERSION_SUFFIX}:latest`,
      `${ENCRYPTION_KEY_ENV}=drts-dev-${ENCRYPTION_KEY_SUFFIX}:latest`,
    ]) {
      expect(entries).toContain(expected);
    }

    expect(
      gcloudCalls.every((call) => call.startsWith("secrets describe ")),
    ).toBe(true);
    expect(result.stdout).not.toContain(CANARY_SECRET_VALUE);
    expect(result.stderr).not.toContain(CANARY_SECRET_VALUE);

    const deploy = runDeployApiStep(apiMounts);
    expect(deploy.result.status, deploy.result.stderr).toBe(0);
    expect(deploy.deploys).toHaveLength(1);
    const args = deploy.deploys[0]!;
    const setSecrets = args[args.indexOf("--set-secrets") + 1] ?? "";
    expect(setSecrets).toContain(
      `${KEY_VERSION_ENV}=drts-dev-${KEY_VERSION_SUFFIX}:latest`,
    );
    expect(setSecrets).toContain(
      `${ENCRYPTION_KEY_ENV}=drts-dev-${ENCRYPTION_KEY_SUFFIX}:latest`,
    );
    expect(setSecrets).toContain("DATABASE_URL=drts-dev-db-url:latest");
    expect(setSecrets).toContain(
      "PASSWORD_PEPPER_SECRETS_JSON=drts-dev-password-pepper:latest",
    );
  });

  it("stops the workflow step when only key-version exists and names the missing encryption-key secret", () => {
    const { result } = runResolveApiSecretMountsStep({
      availableSecrets: [
        ...REQUIRED_BASE_SECRETS,
        `drts-dev-${KEY_VERSION_SUFFIX}`,
      ],
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("::error::");
    expect(result.stderr).toContain(`drts-dev-${ENCRYPTION_KEY_SUFFIX}`);
  });

  it("stops the workflow step when only encryption-key exists and names the missing key-version secret", () => {
    const { result } = runResolveApiSecretMountsStep({
      availableSecrets: [
        ...REQUIRED_BASE_SECRETS,
        `drts-dev-${ENCRYPTION_KEY_SUFFIX}`,
      ],
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("::error::");
    expect(result.stderr).toContain(`drts-dev-${KEY_VERSION_SUFFIX}`);
  });

  it("proceeds with a warning mentioning 503 when neither secret exists and preserves existing mounts", () => {
    const { result, outputs } = runResolveApiSecretMountsStep({
      availableSecrets: [
        ...REQUIRED_BASE_SECRETS,
        ...EXISTING_OPTIONAL_SECRETS,
      ],
    });
    expect(result.status, result.stderr).toBe(0);
    const apiMounts = outputs.api ?? "";
    expect(apiMounts).not.toContain(KEY_VERSION_ENV);
    expect(apiMounts).not.toContain(ENCRYPTION_KEY_ENV);
    expect(apiMounts).toContain("DATABASE_URL=drts-dev-db-url:latest");
    expect(apiMounts).toContain(
      "PASSWORD_PEPPER_SECRETS_JSON=drts-dev-password-pepper:latest",
    );
    expect(result.stderr).toContain("::warning::");
    expect(result.stderr).toContain("503");
  });

  it("stops the workflow step on PERMISSION_DENIED instead of treating the secret as absent", () => {
    const { result } = runResolveApiSecretMountsStep({
      availableSecrets: [...REQUIRED_BASE_SECRETS],
      errorSecrets: {
        [`drts-dev-${ENCRYPTION_KEY_SUFFIX}`]:
          "ERROR: (gcloud.secrets.describe) PERMISSION_DENIED: denied",
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("::error::");
    expect(result.stderr).toContain("PERMISSION_DENIED");
    expect(result.stderr).toContain(`drts-dev-${ENCRYPTION_KEY_SUFFIX}`);
  });
});
