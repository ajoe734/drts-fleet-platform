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
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeSurfaces,
  retiredSurfaces,
} from "../e2e/fixtures/candidate-journey-manifest.json";

const repoRoot = path.resolve(__dirname, "../..");
const cleanupScript = path.join(
  repoRoot,
  "operations/deployment/cleanup-retired-dev-service.sh",
);
const deployWorkflow = path.join(repoRoot, ".github/workflows/deploy-dev.yml");
const temporaryDirectories: string[] = [];

const intendedServices = [
  "drts-dev-api",
  "drts-dev-platform-admin-web",
  "drts-dev-ops-console-web",
  "drts-dev-fleet-partner-portal-web",
  "drts-dev-tenant-console-web",
  "drts-dev-bank-console-web",
  "drts-dev-referral-embed-web",
  "drts-dev-enterprise-dispatch-web",
  "drts-channel-partner-portal-web",
  "drts-dev-passenger-app-web",
  "drts-dev-agency-portal-web",
  "drts-dev-partner-booking-web",
] as const;
const optionalServices = [
  "drts-dev-scanner",
  "drts-dev-voice-media-worker",
] as const;
const retiredService = "drts-passenger-web";

function runCleanup(action: string, inventory: readonly string[] = []) {
  const directory = mkdtempSync(path.join(tmpdir(), "retired-service-test-"));
  temporaryDirectories.push(directory);

  const binDirectory = path.join(directory, "bin");
  mkdirSync(binDirectory);
  const commandLogFile = path.join(directory, "gcloud.log");
  writeFileSync(commandLogFile, "");

  const mockGcloud = path.join(binDirectory, "gcloud");
  writeFileSync(
    mockGcloud,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$MOCK_GCLOUD_LOG_FILE"

if [[ "$*" == *"run services list"* ]]; then
  printf '%s\n' "$MOCK_CLOUD_RUN_INVENTORY"
  exit 0
fi

if [[ "$*" == *"run services delete"* ]]; then
  exit 0
fi

echo "unexpected gcloud command: $*" >&2
exit 99
`,
  );
  chmodSync(mockGcloud, 0o755);

  const result = spawnSync(
    "bash",
    [cleanupScript, action, "nodal-alloy-503700-s3", "us-central1"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDirectory}:${process.env.PATH ?? ""}`,
        MOCK_CLOUD_RUN_INVENTORY: inventory.join("\n"),
        MOCK_GCLOUD_LOG_FILE: commandLogFile,
      },
    },
  );

  const commands = readFileSync(commandLogFile, "utf8")
    .split("\n")
    .filter(Boolean);

  return { ...result, commands };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("retired Cloud Run service cleanup", () => {
  it.each([
    ["passenger-web", "DRTS_OPERATIONAL_PASSENGER_WEB_URL"],
    ["concierge-portal-web", "DRTS_OPERATIONAL_CONCIERGE_PORTAL_URL"],
  ] as const)(
    "keeps the hosted %s probe on the retired host with HTTP 404",
    (id, urlEnv) => {
      expect(
        retiredSurfaces.filter((surface) => surface.id === id),
      ).toMatchObject([
        { urlEnv, path: "/", expectedStatus: 404, state: "retired" },
      ]);
      expect(
        activeSurfaces.some(
          (surface) => surface.id === id || surface.urlEnv === urlEnv,
        ),
      ).toBe(false);
    },
  );

  it("wires the exact workflow_dispatch choices and calls the guarded helper", () => {
    const source = readFileSync(deployWorkflow, "utf8");

    expect(source).toMatch(
      /retired_service_cleanup:\n[\s\S]*?default: "none"[\s\S]*?options:\n\s+- "none"\n\s+- "delete-drts-passenger-web"/,
    );
    expect(source).toContain(
      "./operations/deployment/cleanup-retired-dev-service.sh",
    );
    expect(source).toContain(
      "RETIRED_SERVICE_CLEANUP: ${{ inputs.retired_service_cleanup || 'none' }}",
    );
    const cleanupJob = source.indexOf("\n  retired-service-cleanup:");
    const candidateAcceptanceJob = source.indexOf(
      "\n  operational-candidate-acceptance:",
    );
    expect(source).not.toContain("\n  ui-smoke:");
    expect(cleanupJob).toBeGreaterThan(-1);
    expect(candidateAcceptanceJob).toBeGreaterThan(cleanupJob);
    expect(source.slice(cleanupJob, candidateAcceptanceJob)).toContain(
      "needs: [prepare, health-check]",
    );
    const candidateAcceptance = source.slice(candidateAcceptanceJob);
    expect(candidateAcceptance).toContain(
      "needs: [prepare, build-push, health-check, retired-service-cleanup]",
    );
    expect(candidateAcceptance).toContain(
      "needs.retired-service-cleanup.result == 'success'",
    );
    expect(
      source
        .split("\n")
        .filter((line) => line.includes("passenger-web"))
        .map((line) => line.trim()),
    ).toEqual([
      'description: "Fail-closed cleanup for the retired passenger service. Delete is allowed only when the regional Cloud Run inventory is exactly the intended 12 active services plus drts-passenger-web."',
      '- "delete-drts-passenger-web"',
      'vapid_public_secret="${secret_prefix}-passenger-webpush-vapid-public-key"',
      'vapid_private_secret="${secret_prefix}-passenger-webpush-vapid-private-key"',
      'vapid_subject_secret="${secret_prefix}-passenger-webpush-vapid-subject"',
      'export DRTS_DEV_PASSENGER_BASE_URL="https://drts-dev-passenger-web-${cloud_run_suffix}"',
    ]);
    expect(source).toContain(
      'export DRTS_DEV_CONCIERGE_BASE_URL="https://drts-dev-concierge-portal-web-${cloud_run_suffix}"',
    );
  });

  it("does not query or delete anything for none", () => {
    const result = runCleanup("none");

    expect(result.status).toBe(0);
    expect(result.commands).toEqual([]);
    expect(result.stdout).toContain("cleanup disabled");
  });

  it.each([
    ["with no optional services", intendedServices],
    ["with the scanner", [...intendedServices, ...optionalServices]],
  ])(
    "deletes exactly drts-passenger-web only for the exact allowed inventory %s",
    (_label, inventory) => {
      const result = runCleanup("delete-drts-passenger-web", [
        retiredService,
        ...[...inventory].reverse(),
      ]);

      expect(result.status).toBe(0);
      expect(result.commands).toEqual([
        "run services list --platform=managed --region us-central1 --project nodal-alloy-503700-s3 --format=value(metadata.name)",
        "run services delete drts-passenger-web --platform=managed --region us-central1 --project nodal-alloy-503700-s3 --quiet",
      ]);
    },
  );

  it.each(intendedServices)(
    "fails closed when intended service %s is missing",
    (missingService) => {
      const result = runCleanup("delete-drts-passenger-web", [
        ...intendedServices.filter((service) => service !== missingService),
        retiredService,
      ]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Missing services:");
      expect(result.stderr).toContain(missingService);
      expect(result.commands).toHaveLength(1);
      expect(result.commands[0]).toContain("run services list");
    },
  );

  it("fails closed when Concierge is present", () => {
    const result = runCleanup("delete-drts-passenger-web", [
      ...intendedServices,
      retiredService,
      "drts-concierge-portal-web",
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Unexpected services:");
    expect(result.stderr).toContain("drts-concierge-portal-web");
    expect(result.commands).toHaveLength(1);
  });

  it.each(["drts-dev-unexpected-web", "drts-dev-passenger-app-rogue"])(
    "fails closed when extra service %s is present",
    (unexpectedService) => {
      const result = runCleanup("delete-drts-passenger-web", [
        ...intendedServices,
        retiredService,
        unexpectedService,
      ]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(unexpectedService);
      expect(result.commands).toHaveLength(1);
    },
  );

  it("fails closed when drts-passenger-web is absent", () => {
    const result = runCleanup("delete-drts-passenger-web", intendedServices);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("drts-passenger-web");
    expect(result.commands).toHaveLength(1);
  });

  it("rejects unsupported actions without calling gcloud", () => {
    const result = runCleanup("delete-something-else", [
      ...intendedServices,
      retiredService,
    ]);

    expect(result.status).toBe(2);
    expect(result.commands).toEqual([]);
  });
});
