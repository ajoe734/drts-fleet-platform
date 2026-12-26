/**
 * Live CLI entrypoint for the shared-dev Fleet Google login invite mode.
 * Started only by the shared-dev password journey workflow, one command per step:
 *
 *   preflight   validate target/secret (and serving SMTP allowlist for send)
 *   send        send at most one fleet_partner_ops invitation for fleet-demo-001
 *   readback    verify invitation accept + subsequent ordinary Google login
 *   deactivate  revoke pending invitations, deactivate member, confirm readback
 *   scan        scan text evidence files for leaks; fail without printing values
 *
 * Reuses createDeploymentReader and createLiveApi from
 * shared-dev-password-journey-live.ts without modifying it.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  LiveJourneyError,
  createDeploymentReader,
  createLiveApi,
  type DescribeService,
  type LiveEnv,
  type RuntimeSnapshot,
} from "../agency-portal-business/shared-dev-password-journey-live";
import {
  CLOUD_RUN_LOG_LIMIT,
  FleetGoogleInviteError,
  SHARED_DEV_PROJECT,
  buildCloudRunLogFilter,
  checkServingAllowlist,
  findFleetInviteLeaks,
  runDeactivateAction,
  runReadbackAction,
  runSendAction,
  sanitizeCloudRunRequestLogs,
  validateTargetEnv,
  verifyRuntimeSnapshot,
  type CloudRunLogQuery,
  type FleetGoogleInviteReceipt,
  type GcloudDependencies,
  type PreflightReceipt,
  type ReadCloudRunLogs,
} from "./fleet-google-invite";

const execFileAsync = promisify(execFile);

const EVIDENCE_DIR = ".artifacts/shared-dev-password-journey";
const TEXT_EVIDENCE = [
  "runtime-before.json",
  "runtime-after.json",
  "receipt.json",
] as const;

const defaultGcloudJson: GcloudDependencies["gcloudJson"] = async (...args) => {
  const { stdout } = await execFileAsync(
    "gcloud",
    [...args, `--project=${SHARED_DEV_PROJECT}`, "--format=json"],
    { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(stdout);
};

const defaultReadSecret: GcloudDependencies["readSecret"] = async (
  name,
  version,
) => {
  const { stdout } = await execFileAsync(
    "gcloud",
    [
      "secrets",
      "versions",
      "access",
      version,
      `--secret=${name}`,
      `--project=${SHARED_DEV_PROJECT}`,
    ],
    { timeout: 20_000, maxBuffer: 1024 * 1024 },
  );
  const trimmed = stdout.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) {
    throw new FleetGoogleInviteError(
      "allowlist_unreadable",
      "Unable to verify serving API SMTP recipient allowlist.",
    );
  }
  return trimmed;
};

const defaultReadCloudRunLogs: ReadCloudRunLogs = async (
  query: CloudRunLogQuery,
) => {
  const filter = buildCloudRunLogFilter(query);
  let parsed: unknown;
  try {
    const { stdout } = await execFileAsync(
      "gcloud",
      [
        "logging",
        "read",
        filter,
        `--project=${SHARED_DEV_PROJECT}`,
        `--limit=${CLOUD_RUN_LOG_LIMIT}`,
        "--format=json",
      ],
      { timeout: 45_000, maxBuffer: 16 * 1024 * 1024 },
    );
    parsed = JSON.parse(stdout);
  } catch {
    throw new FleetGoogleInviteError(
      "cloud_run_logs_unavailable",
      "Unable to read Cloud Run request logs.",
    );
  }
  return sanitizeCloudRunRequestLogs(parsed, query.serviceName, query.revision);
};

export interface LiveFleetInviteReplacements {
  describe?: DescribeService;
  api?: NonNullable<Parameters<typeof createLiveApi>[0]["replace"]>;
  gcloudJson?: GcloudDependencies["gcloudJson"];
  readSecret?: GcloudDependencies["readSecret"];
  readCloudRunLogs?: ReadCloudRunLogs;
  nowMs?: () => number;
}

function requiredSecret(env: LiveEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new FleetGoogleInviteError(
      "missing_required_env",
      `${name} is required.`,
    );
  }
  return value;
}

async function saveCleanReceipt(
  filePath: string,
  receipt: FleetGoogleInviteReceipt,
  forbiddenSecrets: readonly (string | undefined)[],
): Promise<void> {
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  const leaks = findFleetInviteLeaks(serialized, forbiddenSecrets);
  if (leaks.length > 0) {
    throw new FleetGoogleInviteError(
      "receipt_leak_blocked",
      `Refused to write receipt containing sensitive data (${leaks.join(", ")}).`,
    );
  }
  await writeFile(filePath, serialized, "utf8");
}

/** Returns exit code 0 or 1. `print` only receives fixed redacted strings. */
export async function runFleetGoogleInviteLiveCommand(
  command: string | undefined,
  env: LiveEnv,
  options: {
    evidenceDir?: string;
    replace?: LiveFleetInviteReplacements;
    print?: (line: string) => void;
  } = {},
): Promise<number> {
  const directory = options.evidenceDir ?? EVIDENCE_DIR;
  const replace = options.replace ?? {};
  const print = options.print ?? ((line) => console.log(line));
  const nowMs = replace.nowMs ?? Date.now;
  const file = (name: string) => path.join(directory, name);
  const gcloudJson = replace.gcloudJson ?? defaultGcloudJson;
  const readSecret = replace.readSecret ?? defaultReadSecret;
  const readCloudRunLogs = replace.readCloudRunLogs ?? defaultReadCloudRunLogs;

  try {
    await mkdir(directory, { recursive: true });

    if (command === "scan") {
      const forbidden: (string | undefined)[] = [
        env.FLEET_GOOGLE_INVITEE_EMAIL,
        env.PWD_JOURNEY_API_ID_TOKEN,
        env.PWD_JOURNEY_ADMIN_ID_TOKEN,
      ];
      let clean = true;
      for (const name of TEXT_EVIDENCE) {
        const text = await readFile(file(name), "utf8").catch(() => null);
        const leaks =
          text === null ? [] : findFleetInviteLeaks(text, forbidden);
        if (leaks.length > 0) clean = false;
        print(
          `${name}: ${text === null ? "not written" : leaks.length > 0 ? `contains ${leaks.join(", ")}` : "clean"}`,
        );
      }
      return clean ? 0 : 1;
    }

    if (
      command !== "preflight" &&
      command !== "send" &&
      command !== "readback" &&
      command !== "deactivate"
    ) {
      throw new FleetGoogleInviteError(
        "invalid_command",
        "Use preflight, send, readback, deactivate, or scan.",
      );
    }

    // Clear any prior receipt (e.g. a preflight "passed" receipt) so a failed
    // run can never leave behind a stale passed receipt for upload.
    await rm(file("receipt.json"), { force: true });

    const target = validateTargetEnv(
      env,
      command === "preflight" ? undefined : command,
    );
    const forbiddenSecrets: string[] = [target.inviteeEmail];
    const beforeRaw = await readFile(file("runtime-before.json"), "utf8").catch(
      () => {
        throw new FleetGoogleInviteError(
          "runtime_snapshot_missing",
          "runtime-before.json is missing.",
        );
      },
    );
    let before: RuntimeSnapshot;
    try {
      before = JSON.parse(beforeRaw) as RuntimeSnapshot;
    } catch {
      throw new FleetGoogleInviteError(
        "runtime_snapshot_invalid",
        "runtime-before.json could not be parsed.",
      );
    }
    verifyRuntimeSnapshot(before, target.expectedSha);

    if (command === "preflight") {
      let allowlistSecretVersion: string | null = null;
      if (target.action === "send") {
        const checked = await checkServingAllowlist({
          revision: before.api.revision,
          email: target.inviteeEmail,
          gcloudJson,
          readSecret,
        });
        allowlistSecretVersion = checked.secretVersion;
      }
      const receipt: PreflightReceipt = {
        schema: "fleet-google-invite/v1",
        action: "preflight",
        requestedAction: target.action,
        outcome: "passed",
        target: {
          project: "drts-dev-devcc-20260825",
          region: "us-central1",
          fleetPartnerId: "fleet-demo-001",
          fleetEntrySlug: "fleet-demo-001",
          roleCode: "fleet_partner_ops",
        },
        expectedSha: target.expectedSha,
        apiRevision: before.api.revision,
        fleetRevision: before.fleet.revision,
        generatedAt: new Date(nowMs()).toISOString(),
        allowlistChecked: target.action === "send",
        allowlistSecretVersion,
      };
      await saveCleanReceipt(file("receipt.json"), receipt, forbiddenSecrets);
      print(
        target.action === "send"
          ? `Preflight passed for send (allowlist version ${allowlistSecretVersion}).`
          : `Preflight passed for ${target.action}.`,
      );
      return 0;
    }

    const apiIdToken = requiredSecret(env, "PWD_JOURNEY_API_ID_TOKEN");
    const adminIdToken = requiredSecret(env, "PWD_JOURNEY_ADMIN_ID_TOKEN");
    forbiddenSecrets.push(apiIdToken, adminIdToken);

    const deployment = createDeploymentReader(replace.describe);
    const api = createLiveApi({
      expectedSha: target.expectedSha,
      apiIdToken,
      adminIdToken,
      ...(replace.api ? { replace: replace.api } : {}),
    });

    let sessionsClosed = false;
    let actionExitCode: 0 | 1 = 1;
    let receipt: FleetGoogleInviteReceipt;
    try {
      if (command === "send") {
        const result = await runSendAction({
          target,
          before,
          api,
          deployment,
          gcloudJson,
          readSecret,
          forbiddenSecrets,
          nowMs,
        });
        receipt = result.receipt;
        actionExitCode = result.exitCode;
      } else if (command === "readback") {
        const result = await runReadbackAction({
          target,
          before,
          api,
          deployment,
          readCloudRunLogs,
          nowMs,
        });
        receipt = result.receipt;
        actionExitCode = result.exitCode;
      } else {
        const result = await runDeactivateAction({
          target,
          before,
          api,
          deployment,
          forbiddenSecrets,
          nowMs,
        });
        receipt = result.receipt;
        actionExitCode = result.exitCode;
      }
    } finally {
      sessionsClosed = await api.close();
    }

    await saveCleanReceipt(file("receipt.json"), receipt, forbiddenSecrets);

    if (receipt.action === "send") {
      print(`Send outcome: ${receipt.outcome} (post_attempts=${receipt.postAttempts}).`);
      if (receipt.invitationId) print(`invitation_id=${receipt.invitationId}`);
      if (receipt.membershipId) print(`membership_id=${receipt.membershipId}`);
      if (receipt.deliveryStatus) print(`delivery_status=${receipt.deliveryStatus}`);
      if (receipt.sentAt) print(`sent_at=${receipt.sentAt}`);
      if (receipt.expiresAt) print(`expires_at=${receipt.expiresAt}`);
      if (receipt.reason) print(`reason=${receipt.reason}`);
      if (receipt.errorCode) print(`error_code=${receipt.errorCode}`);
    } else if (receipt.action === "readback") {
      print(
        `Readback outcome: ${receipt.outcome} (established=${receipt.established ? "true" : "false"}).`,
      );
      if (receipt.unmetReasons.length > 0) {
        print(`unmet_reasons=${receipt.unmetReasons.join(",")}`);
      }
      print(
        `invitation_accepted=${receipt.invitationAccept ? "yes" : "no"} ordinary_google_login=${receipt.ordinaryGoogleLogin ? "yes" : "no"}`,
      );
      const diagnostics = receipt.denialReadback;
      if (diagnostics) {
        print(`fleet_window_denials=${diagnostics.status} count=${diagnostics.events.length}`);
        for (const event of diagnostics.events) {
          print(`fleet_denial=${JSON.stringify(event)}`);
        }
        for (const request of diagnostics.requests) {
          print(`fleet_auth_request=${JSON.stringify(request)}`);
        }
      }
    } else if (receipt.action === "deactivate") {
      print(
        `Deactivate outcome: ${receipt.outcome} (already_disabled=${receipt.alreadyDisabled ? "true" : "false"}, verified_disabled=${receipt.verifiedDisabled ? "true" : "false"}).`,
      );
      print(`membership_id=${receipt.membershipId}`);
      print(
        `remaining_pending_invitations=${receipt.remainingPendingInvitations} remaining_active_sessions=${receipt.remainingActiveSessions}`,
      );
    }

    print(`Admin sessions closed: ${sessionsClosed ? "yes" : "no"}.`);
    return actionExitCode === 0 && sessionsClosed ? 0 : 1;
  } catch (error) {
    print(
      error instanceof FleetGoogleInviteError ||
        error instanceof LiveJourneyError
        ? error.message
        : "The command failed; details are withheld.",
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void runFleetGoogleInviteLiveCommand(process.argv[2], process.env).then(
    (code) => {
      process.exitCode = code;
    },
  );
}
