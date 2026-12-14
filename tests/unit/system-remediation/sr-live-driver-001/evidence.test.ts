import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEV_TASK_ID,
  ENV_VARS,
  EXPECTED_DRIVER_APP,
  KNOWN_HISTORICAL_ERRORED_BUILD_IDS,
  ORIGINAL_REQUIRED_ACCEPTANCE_KEYS,
  ORIGINAL_TASK_ID,
  REQUIRED_LIFECYCLE_SCENARIOS,
  detectSensitiveDataLeaks,
  evaluateLiveDriverEvidence,
  formatEvaluationFailureSummary,
  loadAndEvaluateLiveDriverEvidenceFromEnv,
  redactDriverEvidenceObject,
  redactDriverEvidenceText,
  type BuildEntryReceiptInput,
  type BuildReceiptInput,
  type DriverLiveEvidenceBundleInput,
  type DriverScenarioRecordInput,
  type LifecycleScenarioName,
  type NativePlatform,
  type UnverifiedDeclarationInput,
} from "../../../e2e/system-remediation/sr-live-driver-001/evidence";

const ARTIFACT_SOURCE_SHA = "0e722795dec202e960e504a8fa67526fc567ed0f";
const CHECKER_SHA = "7edcd587e2b824aec37a3ca291ae3bf6be37bf2c";
const LIVE_RUNTIME_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

const ANDROID_BUILD_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c01";
const IOS_BUILD_ID = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d02";

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function makeBuildEntry(
  platform: NativePlatform,
  overrides: Partial<BuildEntryReceiptInput> = {},
): BuildEntryReceiptInput {
  const isAndroid = platform === "ANDROID";
  const id = isAndroid ? ANDROID_BUILD_ID : IOS_BUILD_ID;
  const appBuildVersion = isAndroid
    ? EXPECTED_DRIVER_APP.androidVersionCode
    : EXPECTED_DRIVER_APP.iosBuildNumber;
  const sizeBytes = isAndroid ? 48_120_320 : 52_940_800;
  const artifactSha256 = sha256Hex(`signed-${platform.toLowerCase()}-artifact`);

  return {
    id,
    platform,
    readbackStatus: "observed",
    metadataComparison: {
      id,
      platform,
      project: {
        id: EXPECTED_DRIVER_APP.projectId,
        slug: EXPECTED_DRIVER_APP.slug,
        ownerAccount: EXPECTED_DRIVER_APP.ownerAccount,
        matchesConfiguredProjectId: true,
        matchesExpectedSlug: true,
        matchesExpectedOwner: true,
      },
      appIdentity: {
        expectedAppIdentifier: EXPECTED_DRIVER_APP.appIdentifier,
        reportedAppIdentifier: EXPECTED_DRIVER_APP.appIdentifier,
        matchesExpectedIfPresent: true,
      },
      profileAndDistribution: {
        buildProfile: "preview",
        distribution: "INTERNAL",
        isForIosSimulator: false,
      },
      version: {
        appVersion: EXPECTED_DRIVER_APP.appVersion,
        appBuildVersion,
        matchesCheckedOutAppVersion: true,
        matchesCheckedOutBuildVersion: true,
      },
      sourceRevision: {
        gitCommitHash: ARTIFACT_SOURCE_SHA,
        expectedSourceSha: ARTIFACT_SOURCE_SHA,
        checkedOutHeadSha: CHECKER_SHA,
        matchesExpectedSourceSha: true,
      },
      terminalState: {
        status: "FINISHED",
        isTerminal: true,
        isFinished: true,
        isErrored: false,
      },
    },
    artifactReadback: {
      status: "verified",
      httpStatus: 200,
      sizeBytes,
      sha256: artifactSha256,
      signedRedirectUrlRecorded: false,
      rawUrlRecorded: false,
      packagedIdentity: {
        appIdentifier: EXPECTED_DRIVER_APP.appIdentifier,
        appVersion: EXPECTED_DRIVER_APP.appVersion,
        appBuildVersion,
        matchesExpectedDriverIdentifier: true,
      },
      inspection: {
        platform,
        archive_format: isAndroid ? "apk" : "ipa",
        size_bytes: sizeBytes,
        sha256: artifactSha256,
        app_identifier: EXPECTED_DRIVER_APP.appIdentifier,
        app_version: EXPECTED_DRIVER_APP.appVersion,
        app_build_version: appBuildVersion,
        signature_verified: true,
        device_identifiers_recorded: false,
        ...(isAndroid
          ? {}
          : { provisioning_profile: { device_identifiers_recorded: false } }),
      },
    },
    ...overrides,
  };
}

function makeValidBuildReceipt(
  overrides: Partial<BuildReceiptInput> = {},
): BuildReceiptInput {
  return {
    schemaVersion: 1,
    mode: "lookup-existing",
    checkedOutHeadSha: CHECKER_SHA,
    expectedSourceSha: ARTIFACT_SOURCE_SHA,
    status: "verified_finished_and_signed",
    project: {
      projectId: EXPECTED_DRIVER_APP.projectId,
      slug: EXPECTED_DRIVER_APP.slug,
      ownerAccount: EXPECTED_DRIVER_APP.ownerAccount,
      appIdentifier: EXPECTED_DRIVER_APP.appIdentifier,
      checkedOutAppVersion: EXPECTED_DRIVER_APP.appVersion,
      checkedOutAndroidVersionCode: EXPECTED_DRIVER_APP.androidVersionCode,
      checkedOutIosBuildNumber: EXPECTED_DRIVER_APP.iosBuildNumber,
    },
    guardrails: {
      readOnlyLookupMode: true,
      buildTriggered: false,
      storeSubmissionTriggered: false,
      privateKeysReadOrExported: false,
      secretExported: false,
      signedUrlsRecorded: false,
      rawUrlsRecorded: false,
    },
    builds: [makeBuildEntry("ANDROID"), makeBuildEntry("IOS")],
    downstreamCardBindings: {
      [ORIGINAL_TASK_ID]: {
        requiredAcceptanceKey: "native_build_candidate",
        targetBuildIds: [ANDROID_BUILD_ID, IOS_BUILD_ID],
        nativeBuildCandidateVerified: true,
        physicalDeviceLifecycleGatesIncluded: false,
      },
    },
    ...overrides,
  };
}

function makeScenarioRecord(
  platform: NativePlatform,
  scenario: LifecycleScenarioName,
  index: number,
  buildReceiptRef: string,
): DriverScenarioRecordInput {
  const isAndroid = platform === "ANDROID";
  const alias = isAndroid ? "driver-android-01" : "driver-ios-01";
  const osName = isAndroid ? "Android 14" : "iOS 17.6";
  const orderRef = isAndroid ? "TEST-ORDER-AND-001" : "TEST-ORDER-IOS-001";
  const minute = String(10 + index).padStart(2, "0");
  const basePath = `${platform.toLowerCase()}/${scenario}.json`;
  const sameOrderScenarios = new Set<LifecycleScenarioName>([
    "order_accept_trip_navigation",
    "proof_photo_capture_and_readback",
    "foreground_background_lockscreen",
    "weak_network_offline_recovery",
    "process_kill_and_reopen",
    "device_reboot_recovery",
  ]);
  const syntheticTaskRef = sameOrderScenarios.has(scenario)
    ? orderRef
    : scenario === "push_notification_delivery"
      ? `PUSH-${platform}-001`
      : scenario === "offline_sos_recovery_and_settlement"
        ? `SOS-${platform}-001`
        : `TEST-${platform}-${scenario.toUpperCase()}-001`;

  const defaultObservations: Record<
    LifecycleScenarioName,
    { client: string; server: string }
  > = {
    permissions_denied_and_regranted: {
      client: `Location, camera, and notification permissions denied first, then regranted on ${alias}`,
      server: `Permission capability state confirmed granted for ${alias} (${syntheticTaskRef})`,
    },
    auth_and_keyboard_input: {
      client: `Login and keyboard input completed, task list reached on ${alias}`,
      server: `Driver session binding verified active for ${alias} (${syntheticTaskRef})`,
    },
    order_accept_trip_navigation: {
      client: `Order ${syntheticTaskRef} accepted, trip map UI opened and returned from navigation on ${alias}`,
      server: `Server readback confirmed order ${syntheticTaskRef} driver_accepted for ${alias}`,
    },
    proof_photo_capture_and_readback: {
      client: `Camera captured non-PII completion proof photo for ${syntheticTaskRef} on ${alias}`,
      server: `Server attachment readback confirmed proof photo for ${syntheticTaskRef} (${alias})`,
    },
    foreground_background_lockscreen: {
      client: `Foreground, background, and lockscreen transitions preserved for ${syntheticTaskRef} on ${alias}`,
      server: `Server timeline correlated deferred background replay for same order ${syntheticTaskRef} (${alias})`,
    },
    weak_network_offline_recovery: {
      client: `Weak network and offline recovery reconnected for ${syntheticTaskRef} on ${alias}`,
      server: `Server readback confirmed offline recovery replayed state for same order ${syntheticTaskRef} (${alias})`,
    },
    process_kill_and_reopen: {
      client: `App force-stopped and reopened to same order ${syntheticTaskRef} on ${alias}`,
      server: `Server readback confirmed order ${syntheticTaskRef} recovered after process kill without duplicates (${alias})`,
    },
    device_reboot_recovery: {
      client: `Device rebooted and reopened to same order ${syntheticTaskRef} on ${alias}`,
      server: `Server readback confirmed order ${syntheticTaskRef} restored after reboot (${alias})`,
    },
    push_notification_delivery: {
      client: `Push notification ${syntheticTaskRef} received and displayed on ${alias}`,
      server: `Server push delivery confirmed for ${syntheticTaskRef} on ${alias}`,
    },
    offline_sos_recovery_and_settlement: {
      client: `SOS ${syntheticTaskRef} queued offline then delivered after reconnect on ${alias}`,
      server: `Isolated recipient acked and settled SOS ${syntheticTaskRef} for ${alias}`,
    },
    post_test_cleanup: {
      client: `Driver logged out and synthetic order cleared on ${alias}`,
      server: `Server confirmed session binding revoked and customer data untouched for ${alias}`,
    },
  };

  const record: DriverScenarioRecordInput = {
    platform,
    device_alias: alias,
    OS: osName,
    build_receipt_ref: buildReceiptRef,
    source_SHA: ARTIFACT_SOURCE_SHA,
    observed_runtime_SHA: LIVE_RUNTIME_SHA,
    scenario,
    UTC_start: `2026-12-13T10:${minute}:00Z`,
    UTC_end: `2026-12-13T10:${minute}:45Z`,
    synthetic_task_event_ref: syntheticTaskRef,
    expected: `Verify ${scenario} on ${platform} physical device`,
    observed_client: defaultObservations[scenario].client,
    observed_server_or_recipient: defaultObservations[scenario].server,
    outcome: "pass",
    redacted_evidence_path: basePath,
    redacted_evidence_sha256: sha256Hex(`evidence:${platform}:${scenario}`),
    cleanup: "Temporary synthetic event cleared; customer data untouched",
  };

  switch (scenario) {
    case "permissions_denied_and_regranted":
      record.permissions_detail = {
        location: { denied_observed: true, regranted_observed: true },
        camera: { denied_observed: true, regranted_observed: true },
        notifications: { denied_observed: true, regranted_observed: true },
      };
      break;
    case "auth_and_keyboard_input":
      record.auth_keyboard_detail = {
        registration_or_login_observed: true,
        task_list_reached_observed: true,
        keyboard_input_observed: true,
        server_session_readback_observed: true,
        credentials_and_registration_code_redacted: true,
      };
      break;
    case "order_accept_trip_navigation":
      record.navigation_detail = {
        order_accepted_observed: true,
        accepted_task_status: "accepted",
        accepted_at_utc: `2026-12-13T10:${minute}:10Z`,
        map_ui_observed: true,
        external_navigation_return_observed: true,
        server_order_readback_observed: true,
      };
      break;
    case "proof_photo_capture_and_readback":
      record.proof_detail = {
        camera_capture_observed: true,
        non_pii_test_photo: true,
        server_attachment_readback_observed: true,
      };
      break;
    case "foreground_background_lockscreen":
      record.lifecycle_detail = {
        network_state: "lte-online",
        os_permission_state: "always_location_granted",
        foreground_observed: true,
        background_or_lockscreen_observed: true,
        background_delivery_state: "deferred_offline_then_replayed",
        recovery_same_order_readback_observed: true,
        duplicate_detected: false,
        server_timeline_correlated: true,
      };
      break;
    case "weak_network_offline_recovery":
      record.lifecycle_detail = {
        network_state: "offline_then_4g_recovered",
        os_permission_state: "always_location_granted",
        background_delivery_state: "deferred_offline_then_replayed",
        recovery_same_order_readback_observed: true,
        duplicate_detected: false,
        server_timeline_correlated: true,
      };
      break;
    case "process_kill_and_reopen":
      record.lifecycle_detail = {
        network_state: "online_after_force_stop",
        os_permission_state: "always_location_granted",
        claimed_continuous_tracking_while_killed: false,
        recovery_same_order_readback_observed: true,
        duplicate_detected: false,
        server_timeline_correlated: true,
      };
      break;
    case "device_reboot_recovery":
      record.lifecycle_detail = {
        network_state: "online_after_reboot",
        os_permission_state: "always_location_granted",
        claimed_continuous_tracking_while_killed: false,
        recovery_same_order_readback_observed: true,
        duplicate_detected: false,
        server_timeline_correlated: true,
      };
      break;
    case "push_notification_delivery":
      record.push_detail = {
        push_event_id: `PUSH-${platform}-001`,
        device_receipt_observed: true,
        server_event_correlated: true,
      };
      break;
    case "offline_sos_recovery_and_settlement":
      record.sos_detail = {
        sos_event_id: `SOS-${platform}-001`,
        isolated_recipient_authorized: true,
        isolated_recipient_ref: "ISOLATED-SOS-DISPATCH-TEST-01",
        production_emergency_not_triggered: true,
        offline_pending_observed: true,
        recipient_unreceived_while_offline_observed: true,
        emitted_at_utc: `2026-12-13T10:${minute}:05Z`,
        server_ingested_at_utc: `2026-12-13T10:${minute}:20Z`,
        recipient_acked_at_utc: `2026-12-13T10:${minute}:30Z`,
        recipient_settled_at_utc: `2026-12-13T10:${minute}:40Z`,
        attachment_or_status_readback_observed: true,
      };
      break;
    case "post_test_cleanup":
      record.cleanup_detail = {
        logged_out: true,
        session_revoked: true,
        synthetic_order_released: true,
        customer_data_untouched: true,
        unresolved_items: [],
      };
      break;
    default:
      break;
  }

  return record;
}

function makeAttachmentPayload(
  scenario: DriverScenarioRecordInput,
): Record<string, unknown> {
  return {
    evidenceOrigin: "physical_device_live",
    isSynthetic: false,
    offlineSimulation: false,
    platform: scenario.platform,
    scenario: scenario.scenario,
    outcome: scenario.outcome,
    device_alias: scenario.device_alias,
    OS: scenario.OS,
    build_receipt_ref: scenario.build_receipt_ref,
    source_SHA: scenario.source_SHA,
    observed_runtime_SHA: scenario.observed_runtime_SHA,
    UTC_start: scenario.UTC_start,
    UTC_end: scenario.UTC_end,
    synthetic_task_event_ref: scenario.synthetic_task_event_ref,
    observed_client: scenario.observed_client,
    observed_server_or_recipient: scenario.observed_server_or_recipient,
    cleanup: scenario.cleanup,
    server_readback: {
      source: "cloud_run_api_readback",
      receipt_id: `SR-${scenario.platform}-${scenario.scenario.toUpperCase()}-001`,
      event_ref: scenario.synthetic_task_event_ref,
      status:
        scenario.scenario === "offline_sos_recovery_and_settlement"
          ? "acked_and_settled"
          : scenario.scenario === "order_accept_trip_navigation"
            ? "accepted"
            : "confirmed",
      readback_observed: true,
      observed_at_utc: scenario.UTC_end,
      ...(scenario.navigation_detail
        ? { accepted_at_utc: scenario.navigation_detail.accepted_at_utc }
        : {}),
      ...(scenario.sos_detail
        ? { recipient_ref: scenario.sos_detail.isolated_recipient_ref }
        : {}),
    },
    ...(scenario.permissions_detail
      ? { permissions_detail: scenario.permissions_detail }
      : {}),
    ...(scenario.auth_keyboard_detail
      ? { auth_keyboard_detail: scenario.auth_keyboard_detail }
      : {}),
    ...(scenario.navigation_detail
      ? { navigation_detail: scenario.navigation_detail }
      : {}),
    ...(scenario.proof_detail ? { proof_detail: scenario.proof_detail } : {}),
    ...(scenario.lifecycle_detail
      ? { lifecycle_detail: scenario.lifecycle_detail }
      : {}),
    ...(scenario.push_detail
      ? {
          push_event_id: scenario.push_detail.push_event_id,
          push_detail: scenario.push_detail,
        }
      : {}),
    ...(scenario.sos_detail
      ? {
          sos_event_id: scenario.sos_detail.sos_event_id,
          isolated_recipient_ref: scenario.sos_detail.isolated_recipient_ref,
          sos_detail: scenario.sos_detail,
        }
      : {}),
    ...(scenario.cleanup_detail
      ? { cleanup_detail: scenario.cleanup_detail }
      : {}),
  };
}

function materializeEvidenceBundle(
  bundle: DriverLiveEvidenceBundleInput,
  tmpDir: string,
): {
  evidenceRoot: string;
  bundlePath: string;
  receiptPath: string;
  env: Record<string, string>;
} {
  const evidenceRoot = path.join(tmpDir, "evidence-root");
  for (const scenario of bundle.scenarios) {
    const payload = JSON.stringify(makeAttachmentPayload(scenario));
    const fullPath = path.join(evidenceRoot, scenario.redacted_evidence_path);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, payload, "utf8");
    scenario.redacted_evidence_sha256 = sha256Hex(payload);
  }

  const receiptPath = path.join(tmpDir, "receipt.json");
  fs.writeFileSync(receiptPath, JSON.stringify(bundle.buildReceipt), "utf8");
  delete bundle.buildReceipt;

  const bundlePath = path.join(tmpDir, "bundle.json");
  fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");

  return {
    evidenceRoot,
    bundlePath,
    receiptPath,
    env: {
      [ENV_VARS.EVIDENCE_PATH]: bundlePath,
      [ENV_VARS.BUILD_RECEIPT_PATH]: receiptPath,
      [ENV_VARS.EVIDENCE_ROOT_DIR]: evidenceRoot,
      [ENV_VARS.EXPECTED_LIVE_SHA]: LIVE_RUNTIME_SHA,
      [ENV_VARS.EXPECTED_CHECKER_SHA]: CHECKER_SHA,
    },
  };
}

function makeValidBundle(): DriverLiveEvidenceBundleInput {
  const buildReceiptRef = "eas-readback-run-99001122";
  const buildReceipt = makeValidBuildReceipt();
  const androidBuild = buildReceipt.builds![0]!;
  const iosBuild = buildReceipt.builds![1]!;

  const scenarios: DriverScenarioRecordInput[] = [];
  REQUIRED_LIFECYCLE_SCENARIOS.forEach((scenario, idx) => {
    scenarios.push(
      makeScenarioRecord("ANDROID", scenario, idx, buildReceiptRef),
    );
    scenarios.push(
      makeScenarioRecord("IOS", scenario, idx + 15, buildReceiptRef),
    );
  });

  return {
    schemaVersion: 1,
    taskId: ORIGINAL_TASK_ID,
    evidenceOrigin: "physical_device_live",
    buildReceiptRef,
    versionBinding: {
      artifactSourceSha: ARTIFACT_SOURCE_SHA,
      checkerSha: CHECKER_SHA,
      observedRuntimeSha: LIVE_RUNTIME_SHA,
      observedBackendVersion: "drts-api-2026.12.13-rc1",
      observedAtUtc: "2026-12-13T10:05:00Z",
      liveCandidateSha: LIVE_RUNTIME_SHA,
      releaseControlRef: "REL-CTRL-20261213-01",
      backendVersionReadback: {
        source: "cloud_run_revision_readback",
        observedVersion: "drts-api-2026.12.13-rc1",
        observedSha: LIVE_RUNTIME_SHA,
        observedAtUtc: "2026-12-13T10:05:00Z",
        readbackRef: "CR-READBACK-20261213-01",
      },
    },
    testEnvironment: {
      dedicatedTestTenantRef: "TENANT-UAT-ISOLATED-01",
      fleetOperatorApprovalRef: "FLEET-APPROVAL-20261213-01",
      isolatedSosRecipientRef: "ISOLATED-SOS-DISPATCH-TEST-01",
      isolatedSosRecipientConsentRef: "SOS-CONSENT-20261213-01",
      stationarySafeEnvironmentConfirmed: true,
      productionDispatchUntouched: true,
    },
    buildReceipt,
    devices: [
      {
        platform: "ANDROID",
        device_alias: "driver-android-01",
        OS: "Android 14",
        model: "Pixel 8 Test",
        is_physical_device: true,
        is_emulator: false,
        operator_ref: "OP-TESTER-A",
        authorization_window_ref: "WIN-20261213-AM",
        authorized_window_start_utc: "2026-12-13T09:30:00Z",
        authorized_window_end_utc: "2026-12-13T12:00:00Z",
        installed_build: {
          build_id: androidBuild.id,
          build_receipt_ref: buildReceiptRef,
          source_SHA: ARTIFACT_SOURCE_SHA,
          app_identifier: EXPECTED_DRIVER_APP.appIdentifier,
          app_version: EXPECTED_DRIVER_APP.appVersion,
          app_build_version: EXPECTED_DRIVER_APP.androidVersionCode,
          artifact_sha256: androidBuild.artifactReadback!.sha256!,
        },
      },
      {
        platform: "IOS",
        device_alias: "driver-ios-01",
        OS: "iOS 17.6",
        model: "iPhone 15 Test",
        is_physical_device: true,
        is_emulator: false,
        operator_ref: "OP-TESTER-B",
        authorization_window_ref: "WIN-20261213-AM",
        authorized_window_start_utc: "2026-12-13T09:30:00Z",
        authorized_window_end_utc: "2026-12-13T12:00:00Z",
        installed_build: {
          build_id: iosBuild.id,
          build_receipt_ref: buildReceiptRef,
          source_SHA: ARTIFACT_SOURCE_SHA,
          app_identifier: EXPECTED_DRIVER_APP.appIdentifier,
          app_version: EXPECTED_DRIVER_APP.appVersion,
          app_build_version: EXPECTED_DRIVER_APP.iosBuildNumber,
          artifact_sha256: iosBuild.artifactReadback!.sha256!,
        },
      },
    ],
    scenarios,
  };
}

describe("SR-LIVE-DRIVER-001-DEV redacted evidence checker & offline regressions", () => {
  describe("fail-closed loader & placeholder rejection", () => {
    it("fails closed when SR_LIVE_DRIVER_001_EVIDENCE_PATH is unset", () => {
      const evaluation = loadAndEvaluateLiveDriverEvidenceFromEnv({});

      expect(evaluation.passed).toBe(false);
      expect(evaluation.liveAcceptanceEligible).toBe(false);
      expect(evaluation.canAutoRecordAcceptance).toBe(false);
      expect(evaluation.errors.map((e) => e.code)).toContain(
        "MISSING_EVIDENCE_PATH",
      );
      for (const key of ORIGINAL_REQUIRED_ACCEPTANCE_KEYS) {
        expect(evaluation.gates[key]).toBe("fail");
      }
    });

    it("fails closed when the configured evidence file is missing or invalid JSON", () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-missing-"),
      );
      try {
        const missingEval = loadAndEvaluateLiveDriverEvidenceFromEnv({
          [ENV_VARS.EVIDENCE_PATH]: path.join(tmpDir, "missing.json"),
        });
        expect(missingEval.passed).toBe(false);
        expect(missingEval.errors.map((e) => e.code)).toContain(
          "EVIDENCE_FILE_NOT_FOUND",
        );

        const badJsonPath = path.join(tmpDir, "bad.json");
        fs.writeFileSync(badJsonPath, "{not-valid-json", "utf8");
        const badJsonEval = loadAndEvaluateLiveDriverEvidenceFromEnv({
          [ENV_VARS.EVIDENCE_PATH]: badJsonPath,
        });
        expect(badJsonEval.passed).toBe(false);
        expect(badJsonEval.errors.map((e) => e.code)).toContain(
          "INVALID_EVIDENCE_JSON",
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("rejects non-empty strings, handoff doc paths, and 695/695 placeholders across all 4 gates", () => {
      for (const badInput of [
        "",
        "ready",
        "DRIVER-DEVICE-HANDOFF.md",
        "695/695",
        ["checklist-item"],
      ]) {
        const evaluation = evaluateLiveDriverEvidence(badInput);
        expect(evaluation.passed).toBe(false);
        expect(evaluation.canAutoRecordAcceptance).toBe(false);
        expect(evaluation.errors.map((e) => e.code)).toContain(
          "INVALID_EVIDENCE_BUNDLE",
        );
        for (const key of ORIGINAL_REQUIRED_ACCEPTANCE_KEYS) {
          expect(evaluation.gates[key]).toBe("fail");
        }
      }
    });
  });

  describe("offline synthetic isolation & positive structural evaluation", () => {
    it("rejects synthetic_unit_fixture, isSynthetic, and offlineSimulation flags", () => {
      const bundle1 = makeValidBundle();
      bundle1.evidenceOrigin = "synthetic_unit_fixture";
      const res1 = evaluateLiveDriverEvidence(bundle1);
      expect(res1.passed).toBe(false);
      expect(res1.errors.map((e) => e.code)).toContain(
        "NON_LIVE_EVIDENCE_REJECTED",
      );

      const bundle2 = makeValidBundle();
      bundle2.isSynthetic = true;
      const res2 = evaluateLiveDriverEvidence(bundle2);
      expect(res2.passed).toBe(false);
      expect(res2.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_EVIDENCE_REJECTED",
      );

      const bundle3 = makeValidBundle();
      bundle3.offlineSimulation = true;
      const res3 = evaluateLiveDriverEvidence(bundle3);
      expect(res3.passed).toBe(false);
      expect(res3.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_EVIDENCE_REJECTED",
      );
    });

    it("separates structural validity from live eligibility when evidenceRootDir is omitted and rejects invalid flag/declaration types and historical ERRORED IDs", () => {
      const bundle = makeValidBundle();
      const withoutRoot = evaluateLiveDriverEvidence(bundle, {
        expectedLiveCandidateSha: LIVE_RUNTIME_SHA,
        expectedCheckerSha: CHECKER_SHA,
      });

      expect(withoutRoot.originalTaskId).toBe(ORIGINAL_TASK_ID);
      expect(withoutRoot.devTaskId).toBe(DEV_TASK_ID);
      expect(withoutRoot.structuralValid).toBe(true);
      expect(withoutRoot.passed).toBe(false);
      expect(withoutRoot.liveAcceptanceEligible).toBe(false);
      expect(withoutRoot.canAutoRecordAcceptance).toBe(false);
      expect(withoutRoot.errors).toEqual([]);
      expect(withoutRoot.sensitiveLeaks).toEqual([]);
      expect(withoutRoot.gates).toEqual({
        authorized_android_ios_devices: "pass",
        native_build_candidate: "pass",
        background_offline_sos_evidence: "unverified",
        live_candidate_sha: "pass",
      });
      expect(withoutRoot.unverifiedItems).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "EXTERNAL_ARTIFACT_FILES_NOT_REHASHED",
            blocksLiveAcceptance: true,
          }),
        ]),
      );
      expect(withoutRoot.versions).toEqual({
        artifactSourceSha: ARTIFACT_SOURCE_SHA,
        checkerSha: CHECKER_SHA,
        observedRuntimeSha: LIVE_RUNTIME_SHA,
        liveCandidateSha: LIVE_RUNTIME_SHA,
        observedBackendVersion: "drts-api-2026.12.13-rc1",
      });
      expect(withoutRoot.versions.artifactSourceSha).not.toBe(
        withoutRoot.versions.checkerSha,
      );
      expect(withoutRoot.versions.artifactSourceSha).not.toBe(
        withoutRoot.versions.observedRuntimeSha,
      );
      expect(withoutRoot.offlineVerificationBoundaries.length).toBeGreaterThan(
        0,
      );

      // String "true" for offlineSimulation / isSynthetic and non-array unverifiedDeclarations must fail closed
      const badTypesBundle = makeValidBundle() as unknown as Record<
        string,
        unknown
      >;
      badTypesBundle.offlineSimulation = "true";
      badTypesBundle.isSynthetic = "true";
      badTypesBundle.unverifiedDeclarations = {
        code: "BLOCKED_ITEM",
        gate: "bundle",
        path: "$",
        message: "blocked",
        blocksLiveAcceptance: true,
      };
      const badTypesEval = evaluateLiveDriverEvidence(badTypesBundle);
      const badTypeCodes = badTypesEval.errors.map((e) => e.code);
      expect(badTypesEval.passed).toBe(false);
      expect(badTypesEval.structuralValid).toBe(false);
      expect(badTypeCodes).toContain("INVALID_OFFLINE_SIMULATION_FLAG_TYPE");
      expect(badTypeCodes).toContain("INVALID_SYNTHETIC_FLAG_TYPE");
      expect(badTypeCodes).toContain("INVALID_UNVERIFIED_DECLARATIONS_TYPE");

      // Known historical ERRORED EAS build IDs must be rejected
      const historicalErrored = makeValidBundle();
      historicalErrored.buildReceipt!.builds![0]!.id =
        KNOWN_HISTORICAL_ERRORED_BUILD_IDS[0];
      historicalErrored.buildReceipt!.downstreamCardBindings![
        ORIGINAL_TASK_ID
      ]!.targetBuildIds = [KNOWN_HISTORICAL_ERRORED_BUILD_IDS[0], IOS_BUILD_ID];
      historicalErrored.devices[0]!.installed_build.build_id =
        KNOWN_HISTORICAL_ERRORED_BUILD_IDS[0];
      const histEval = evaluateLiveDriverEvidence(historicalErrored);
      expect(histEval.passed).toBe(false);
      expect(histEval.errors.map((e) => e.code)).toContain(
        "HISTORICAL_ERRORED_BUILD_ID_REJECTED",
      );
    });

    it("verifies referenced artifact files on disk via env loader and rejects tampered bytes, missing root, or path traversal", () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-files-"),
      );
      try {
        const bundle = makeValidBundle();
        const { evidenceRoot, bundlePath, receiptPath, env } =
          materializeEvidenceBundle(bundle, tmpDir);

        const passing = loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        expect(passing.structuralValid).toBe(true);
        expect(passing.passed).toBe(true);
        expect(passing.liveAcceptanceEligible).toBe(true);
        expect(passing.canAutoRecordAcceptance).toBe(false);
        expect(passing.unverifiedItems).toEqual([]);
        expect(passing.gates).toEqual({
          authorized_android_ios_devices: "pass",
          native_build_candidate: "pass",
          background_offline_sos_evidence: "pass",
          live_candidate_sha: "pass",
        });

        // Omitting EVIDENCE_ROOT_DIR in live loader must fail liveAcceptanceEligible
        const noRootEnv = loadAndEvaluateLiveDriverEvidenceFromEnv({
          [ENV_VARS.EVIDENCE_PATH]: bundlePath,
          [ENV_VARS.BUILD_RECEIPT_PATH]: receiptPath,
          [ENV_VARS.EXPECTED_LIVE_SHA]: LIVE_RUNTIME_SHA,
          [ENV_VARS.EXPECTED_CHECKER_SHA]: CHECKER_SHA,
        });
        expect(noRootEnv.passed).toBe(false);
        expect(noRootEnv.liveAcceptanceEligible).toBe(false);
        expect(noRootEnv.gates.background_offline_sos_evidence).toBe(
          "unverified",
        );

        // Tamper one referenced file on disk -> hash mismatch
        const targetFile = path.join(
          evidenceRoot,
          bundle.scenarios[0]!.redacted_evidence_path,
        );
        fs.writeFileSync(targetFile, '{"tampered":true}', "utf8");
        const tampered = loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        expect(tampered.passed).toBe(false);
        expect(tampered.errors.map((e) => e.code)).toContain(
          "REFERENCED_EVIDENCE_HASH_MISMATCH",
        );

        // Path traversal attempt -> INVALID_EVIDENCE_PATH
        bundle.scenarios[0]!.redacted_evidence_path = "../../etc/passwd";
        fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
        const traversal = loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        expect(traversal.passed).toBe(false);
        expect(traversal.errors.map((e) => e.code)).toContain(
          "INVALID_EVIDENCE_PATH",
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("rejects 0-byte, outcome=not_run, swapped Android/iOS attachments, and blocks unverifiable non-JSON attachments even with valid SHA-256", () => {
      const scenarios: Array<{
        name: string;
        mutate: (
          bundle: DriverLiveEvidenceBundleInput,
          evidenceRoot: string,
        ) => void;
        assertFn: (res: ReturnType<typeof evaluateLiveDriverEvidence>) => void;
      }> = [
        {
          name: "empty 0-byte attachment",
          mutate: (bundle, evidenceRoot) => {
            const fullPath = path.join(
              evidenceRoot,
              bundle.scenarios[0]!.redacted_evidence_path,
            );
            fs.writeFileSync(fullPath, "", "utf8");
            bundle.scenarios[0]!.redacted_evidence_sha256 = sha256Hex("");
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.errors.map((e) => e.code)).toContain(
              "EMPTY_REFERENCED_EVIDENCE_FILE",
            );
          },
        },
        {
          name: "attachment with outcome=not_run",
          mutate: (bundle, evidenceRoot) => {
            const s = bundle.scenarios[0]!;
            const fullPath = path.join(evidenceRoot, s.redacted_evidence_path);
            const updated = JSON.stringify({
              ...makeAttachmentPayload(s),
              outcome: "not_run",
            });
            fs.writeFileSync(fullPath, updated, "utf8");
            s.redacted_evidence_sha256 = sha256Hex(updated);
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.errors.map((e) => e.code)).toContain(
              "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
            );
          },
        },
        {
          name: "swapped Android and iOS attachment JSON contents",
          mutate: (bundle, evidenceRoot) => {
            const s0 = bundle.scenarios[0]!;
            const s1 = bundle.scenarios[1]!;
            const p0 = path.join(evidenceRoot, s0.redacted_evidence_path);
            const p1 = path.join(evidenceRoot, s1.redacted_evidence_path);
            const c0 = fs.readFileSync(p0, "utf8");
            const c1 = fs.readFileSync(p1, "utf8");
            fs.writeFileSync(p0, c1, "utf8");
            fs.writeFileSync(p1, c0, "utf8");
            s0.redacted_evidence_sha256 = sha256Hex(c1);
            s1.redacted_evidence_sha256 = sha256Hex(c0);
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.errors.map((e) => e.code)).toContain(
              "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
            );
          },
        },
        {
          name: "non-JSON attachment format blocks acceptance as unverifiable",
          mutate: (bundle, evidenceRoot) => {
            const s = bundle.scenarios[0]!;
            s.redacted_evidence_path = "android/screenshot.png";
            const fullPath = path.join(evidenceRoot, s.redacted_evidence_path);
            const rawBytes = "PNG-PLACEHOLDER-BINARY-CONTENT";
            fs.writeFileSync(fullPath, rawBytes, "utf8");
            s.redacted_evidence_sha256 = sha256Hex(rawBytes);
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.liveAcceptanceEligible).toBe(false);
            expect(res.gates.background_offline_sos_evidence).toBe(
              "unverified",
            );
            expect(res.unverifiedItems).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  code: "REFERENCED_EVIDENCE_FORMAT_UNVERIFIABLE",
                  blocksLiveAcceptance: true,
                }),
              ]),
            );
          },
        },
      ];

      for (const tc of scenarios) {
        const tmpDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "sr-live-driver-attach-"),
        );
        try {
          const bundle = makeValidBundle();
          const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
            bundle,
            tmpDir,
          );
          tc.mutate(bundle, evidenceRoot);
          fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
          const res = loadAndEvaluateLiveDriverEvidenceFromEnv(env);
          tc.assertFn(res);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    });
  });

  describe("authorized_android_ios_devices negative regressions", () => {
    it("rejects missing iOS or missing Android physical device", () => {
      const noIos = makeValidBundle();
      noIos.devices = noIos.devices.filter((d) => d.platform !== "IOS");
      const resNoIos = evaluateLiveDriverEvidence(noIos);
      expect(resNoIos.gates.authorized_android_ios_devices).toBe("fail");
      expect(resNoIos.errors.map((e) => e.code)).toContain(
        "MISSING_PLATFORM_DEVICE",
      );

      const noAndroid = makeValidBundle();
      noAndroid.devices = noAndroid.devices.filter(
        (d) => d.platform !== "ANDROID",
      );
      const resNoAndroid = evaluateLiveDriverEvidence(noAndroid);
      expect(resNoAndroid.gates.authorized_android_ios_devices).toBe("fail");
      expect(resNoAndroid.errors.map((e) => e.code)).toContain(
        "MISSING_PLATFORM_DEVICE",
      );
    });

    it("rejects duplicate device_alias, emulator devices, OS mismatch, and out-of-window timestamps", () => {
      const dupAlias = makeValidBundle();
      dupAlias.devices[1]!.device_alias = dupAlias.devices[0]!.device_alias;
      expect(
        evaluateLiveDriverEvidence(dupAlias).errors.map((e) => e.code),
      ).toContain("DUPLICATE_DEVICE_ALIAS");

      const emulator = makeValidBundle();
      emulator.devices[0]!.is_physical_device = false;
      emulator.devices[0]!.is_emulator = true;
      expect(
        evaluateLiveDriverEvidence(emulator).errors.map((e) => e.code),
      ).toContain("NON_PHYSICAL_DEVICE_REJECTED");

      const osMismatch = makeValidBundle();
      osMismatch.devices[0]!.OS = "iOS 17.6";
      expect(
        evaluateLiveDriverEvidence(osMismatch).errors.map((e) => e.code),
      ).toContain("DEVICE_OS_PLATFORM_MISMATCH");

      const outOfWindow = makeValidBundle();
      outOfWindow.scenarios[0]!.UTC_start = "2026-12-13T13:00:00Z";
      outOfWindow.scenarios[0]!.UTC_end = "2026-12-13T13:01:00Z";
      expect(
        evaluateLiveDriverEvidence(outOfWindow).errors.map((e) => e.code),
      ).toContain("OUTSIDE_AUTHORIZATION_WINDOW");
    });
  });

  describe("native_build_candidate negative regressions", () => {
    it("rejects lookup.cjs incomplete_or_failed, verified_terminal_with_build_error, and blocked_unauthorized_awaiting_operator", () => {
      const blockedCli = makeValidBundle();
      blockedCli.buildReceipt = makeValidBuildReceipt({
        status: "incomplete_or_failed",
        builds: [
          makeBuildEntry("ANDROID", {
            readbackStatus: "blocked_cli_view_failed",
          }),
          makeBuildEntry("IOS", {
            readbackStatus: "blocked_cli_view_failed",
          }),
        ],
      });
      const resCli = evaluateLiveDriverEvidence(blockedCli);
      expect(resCli.gates.native_build_candidate).toBe("fail");
      expect(resCli.errors.map((e) => e.code)).toContain(
        "BUILD_RECEIPT_NOT_VERIFIED",
      );

      const errored = makeValidBundle();
      errored.buildReceipt = makeValidBuildReceipt({
        status: "verified_terminal_with_build_error",
      });
      const resErrored = evaluateLiveDriverEvidence(errored);
      expect(resErrored.gates.native_build_candidate).toBe("fail");
      expect(resErrored.errors.map((e) => e.code)).toContain(
        "BUILD_RECEIPT_ERRORED",
      );

      const unauth = makeValidBundle();
      unauth.buildReceipt = makeValidBuildReceipt({
        status: "blocked_unauthorized_awaiting_operator",
      });
      const resUnauth = evaluateLiveDriverEvidence(unauth);
      expect(resUnauth.gates.native_build_candidate).toBe("fail");
      expect(resUnauth.errors.map((e) => e.code)).toContain(
        "BUILD_RECEIPT_UNAUTHORIZED",
      );
    });

    it("rejects iOS simulator build, unverified signature, wrong appIdentifier/projectId, duplicate build IDs, reused artifact hash, and conflated physical gates", () => {
      const sim = makeValidBundle();
      sim.buildReceipt!.builds![1]!.metadataComparison!.profileAndDistribution!.isForIosSimulator = true;
      expect(
        evaluateLiveDriverEvidence(sim).errors.map((e) => e.code),
      ).toContain("IOS_SIMULATOR_BUILD_REJECTED");

      const badSig = makeValidBundle();
      badSig.buildReceipt!.builds![0]!.artifactReadback!.inspection!.signature_verified = false;
      expect(
        evaluateLiveDriverEvidence(badSig).errors.map((e) => e.code),
      ).toContain("ARTIFACT_SIGNATURE_NOT_VERIFIED");

      const wrongPkg = makeValidBundle();
      wrongPkg.buildReceipt!.project!.appIdentifier = "com.example.wrong";
      wrongPkg.buildReceipt!.project!.projectId =
        "00000000-0000-4000-8000-000000000000";
      const wrongPkgCodes = evaluateLiveDriverEvidence(wrongPkg).errors.map(
        (e) => e.code,
      );
      expect(wrongPkgCodes).toContain("BUILD_APP_IDENTIFIER_MISMATCH");
      expect(wrongPkgCodes).toContain("BUILD_PROJECT_ID_MISMATCH");

      const dupIds = makeValidBundle();
      dupIds.buildReceipt!.builds![1]!.id = dupIds.buildReceipt!.builds![0]!.id;
      expect(
        evaluateLiveDriverEvidence(dupIds).errors.map((e) => e.code),
      ).toContain("DUPLICATE_BUILD_IDS");

      const reusedHash = makeValidBundle();
      reusedHash.buildReceipt!.builds![1]!.artifactReadback!.sha256 =
        reusedHash.buildReceipt!.builds![0]!.artifactReadback!.sha256;
      expect(
        evaluateLiveDriverEvidence(reusedHash).errors.map((e) => e.code),
      ).toContain("REUSED_ARTIFACT_HASH");

      const conflated = makeValidBundle();
      conflated.buildReceipt!.downstreamCardBindings![
        ORIGINAL_TASK_ID
      ]!.physicalDeviceLifecycleGatesIncluded = true;
      expect(
        evaluateLiveDriverEvidence(conflated).errors.map((e) => e.code),
      ).toContain("CONFLATED_PHYSICAL_DEVICE_GATES");
    });

    it("rejects installed_build mismatch and mixed artifactSourceSha across platforms", () => {
      const mismatchInstalled = makeValidBundle();
      mismatchInstalled.devices[1]!.installed_build.app_build_version = "999";
      expect(
        evaluateLiveDriverEvidence(mismatchInstalled).errors.map((e) => e.code),
      ).toContain("INSTALLED_BUILD_MISMATCH");

      const mixedSource = makeValidBundle();
      mixedSource.buildReceipt!.builds![1]!.metadataComparison!.sourceRevision!.gitCommitHash =
        "ffffffffffffffffffffffffffffffffffffffff";
      expect(
        evaluateLiveDriverEvidence(mixedSource).errors.map((e) => e.code),
      ).toContain("MIXED_ARTIFACT_SOURCE_VERSION");
    });

    it("rejects raw iOS/Android appVersion drift even when matches* booleans stay true, inspection.platform mismatch, and sourceRevision.expectedSourceSha drift", () => {
      const iosVersionDrift = makeValidBundle();
      const iosBuild = iosVersionDrift.buildReceipt!.builds![1]!;
      iosBuild.metadataComparison!.version!.appVersion = "9.9.9";
      iosBuild.artifactReadback!.packagedIdentity!.appVersion = "9.9.9";
      iosVersionDrift.devices[1]!.installed_build.app_version = "9.9.9";
      const driftCodes = evaluateLiveDriverEvidence(iosVersionDrift).errors.map(
        (e) => e.code,
      );
      expect(driftCodes).toContain("BUILD_VERSION_MISMATCH");
      expect(driftCodes).toContain("PACKAGED_IDENTITY_MISMATCH");
      expect(driftCodes).toContain("CROSS_PLATFORM_APP_VERSION_MISMATCH");

      const wrongInspPlat = makeValidBundle();
      wrongInspPlat.buildReceipt!.builds![1]!.artifactReadback!.inspection!.platform =
        "ANDROID";
      expect(
        evaluateLiveDriverEvidence(wrongInspPlat).errors.map((e) => e.code),
      ).toContain("ARTIFACT_INSPECTION_PLATFORM_MISMATCH");

      const badExpectedSourceSha = makeValidBundle();
      badExpectedSourceSha.buildReceipt!.builds![1]!.metadataComparison!.sourceRevision!.expectedSourceSha =
        "ffffffffffffffffffffffffffffffffffffffff";
      expect(
        evaluateLiveDriverEvidence(badExpectedSourceSha).errors.map(
          (e) => e.code,
        ),
      ).toContain("BUILD_SOURCE_EXPECTED_SHA_MISMATCH");
    });
  });

  describe("background_offline_sos_evidence negative regressions", () => {
    it("rejects missing required scenario, outcome=fail, and outcome=not_run", () => {
      const missingScenario = makeValidBundle();
      missingScenario.scenarios = missingScenario.scenarios.filter(
        (s) =>
          !(s.platform === "IOS" && s.scenario === "device_reboot_recovery"),
      );
      const resMissing = evaluateLiveDriverEvidence(missingScenario);
      expect(resMissing.gates.background_offline_sos_evidence).toBe("fail");
      expect(resMissing.errors.map((e) => e.code)).toContain(
        "MISSING_REQUIRED_SCENARIO",
      );

      const failedScenario = makeValidBundle();
      failedScenario.scenarios[0]!.outcome = "fail";
      expect(
        evaluateLiveDriverEvidence(failedScenario).errors.map((e) => e.code),
      ).toContain("SCENARIO_FAILED");

      const notRunScenario = makeValidBundle();
      notRunScenario.scenarios[0]!.outcome = "not_run";
      const resNotRun = evaluateLiveDriverEvidence(notRunScenario);
      expect(resNotRun.passed).toBe(false);
      expect(resNotRun.errors.map((e) => e.code)).toContain("SCENARIO_NOT_RUN");
      expect(
        resNotRun.unverifiedItems.some((u) => u.code === "SCENARIO_NOT_RUN"),
      ).toBe(true);
    });

    it("rejects incomplete permission denial/regrant matrix, navigation readback, and uncorrelated proof order", () => {
      const badPerms = makeValidBundle();
      const permRec = badPerms.scenarios.find(
        (s) =>
          s.platform === "ANDROID" &&
          s.scenario === "permissions_denied_and_regranted",
      )!;
      permRec.permissions_detail!.camera.denied_observed = false;
      expect(
        evaluateLiveDriverEvidence(badPerms).errors.map((e) => e.code),
      ).toContain("INCOMPLETE_PERMISSION_MATRIX");

      const badNav = makeValidBundle();
      const navRec = badNav.scenarios.find(
        (s) =>
          s.platform === "IOS" && s.scenario === "order_accept_trip_navigation",
      )!;
      navRec.navigation_detail!.server_order_readback_observed = false;
      expect(
        evaluateLiveDriverEvidence(badNav).errors.map((e) => e.code),
      ).toContain("INCOMPLETE_NAVIGATION_EVIDENCE");

      const badProofOrder = makeValidBundle();
      const proofRec = badProofOrder.scenarios.find(
        (s) =>
          s.platform === "ANDROID" &&
          s.scenario === "proof_photo_capture_and_readback",
      )!;
      proofRec.synthetic_task_event_ref = "DIFFERENT-UNRELATED-ORDER-999";
      expect(
        evaluateLiveDriverEvidence(badProofOrder).errors.map((e) => e.code),
      ).toContain("UNCORRELATED_PROOF_ORDER");
    });

    it("rejects false continuous tracking while killed, offline duplicates, missing server correlation, invalid SOS, and incomplete cleanup", () => {
      const badKill = makeValidBundle();
      const killRec = badKill.scenarios.find(
        (s) => s.platform === "IOS" && s.scenario === "process_kill_and_reopen",
      )!;
      killRec.lifecycle_detail!.claimed_continuous_tracking_while_killed = true;
      expect(
        evaluateLiveDriverEvidence(badKill).errors.map((e) => e.code),
      ).toContain("INVALID_PROCESS_KILL_TRACKING_CLAIM");

      const dupOffline = makeValidBundle();
      const offlineRec = dupOffline.scenarios.find(
        (s) =>
          s.platform === "ANDROID" &&
          s.scenario === "weak_network_offline_recovery",
      )!;
      offlineRec.lifecycle_detail!.duplicate_detected = true;
      offlineRec.lifecycle_detail!.server_timeline_correlated = false;
      expect(
        evaluateLiveDriverEvidence(dupOffline).errors.map((e) => e.code),
      ).toContain("INCOMPLETE_OFFLINE_RECOVERY_EVIDENCE");

      const badSos = makeValidBundle();
      const sosRec = badSos.scenarios.find(
        (s) =>
          s.platform === "ANDROID" &&
          s.scenario === "offline_sos_recovery_and_settlement",
      )!;
      sosRec.sos_detail!.recipient_unreceived_while_offline_observed = false;
      sosRec.sos_detail!.production_emergency_not_triggered = false;
      sosRec.sos_detail!.recipient_settled_at_utc = "2026-12-13T10:00:00Z"; // before emitted_at_utc
      const badSosCodes = evaluateLiveDriverEvidence(badSos).errors.map(
        (e) => e.code,
      );
      expect(badSosCodes).toContain("INCOMPLETE_SOS_OFFLINE_PROOF");
      expect(badSosCodes).toContain("UNAUTHORIZED_SOS_RECIPIENT");
      expect(badSosCodes).toContain("INVALID_SOS_TIMELINE");

      const badCleanup = makeValidBundle();
      const cleanRec = badCleanup.scenarios.find(
        (s) => s.platform === "IOS" && s.scenario === "post_test_cleanup",
      )!;
      cleanRec.cleanup_detail!.unresolved_items = ["stale-test-session"];
      expect(
        evaluateLiveDriverEvidence(badCleanup).errors.map((e) => e.code),
      ).toContain("INCOMPLETE_CLEANUP_EVIDENCE");
    });

    it("rejects duplicate evidence hashes, paths, cross-platform orders, push events, and SOS events", () => {
      const reusedEvidence = makeValidBundle();
      reusedEvidence.scenarios[1]!.redacted_evidence_sha256 =
        reusedEvidence.scenarios[0]!.redacted_evidence_sha256;
      reusedEvidence.scenarios[1]!.redacted_evidence_path =
        reusedEvidence.scenarios[0]!.redacted_evidence_path;
      const reusedCodes = evaluateLiveDriverEvidence(reusedEvidence).errors.map(
        (e) => e.code,
      );
      expect(reusedCodes).toContain("REUSED_EVIDENCE_HASH");
      expect(reusedCodes).toContain("REUSED_EVIDENCE_PATH");

      const reusedCrossPlatform = makeValidBundle();
      const iosNav = reusedCrossPlatform.scenarios.find(
        (s) =>
          s.platform === "IOS" && s.scenario === "order_accept_trip_navigation",
      )!;
      const andNav = reusedCrossPlatform.scenarios.find(
        (s) =>
          s.platform === "ANDROID" &&
          s.scenario === "order_accept_trip_navigation",
      )!;
      iosNav.synthetic_task_event_ref = andNav.synthetic_task_event_ref;

      const iosPush = reusedCrossPlatform.scenarios.find(
        (s) =>
          s.platform === "IOS" && s.scenario === "push_notification_delivery",
      )!;
      const andPush = reusedCrossPlatform.scenarios.find(
        (s) =>
          s.platform === "ANDROID" &&
          s.scenario === "push_notification_delivery",
      )!;
      iosPush.push_detail!.push_event_id = andPush.push_detail!.push_event_id;

      const iosSos = reusedCrossPlatform.scenarios.find(
        (s) =>
          s.platform === "IOS" &&
          s.scenario === "offline_sos_recovery_and_settlement",
      )!;
      const andSos = reusedCrossPlatform.scenarios.find(
        (s) =>
          s.platform === "ANDROID" &&
          s.scenario === "offline_sos_recovery_and_settlement",
      )!;
      iosSos.sos_detail!.sos_event_id = andSos.sos_detail!.sos_event_id;

      const crossCodes = evaluateLiveDriverEvidence(
        reusedCrossPlatform,
      ).errors.map((e) => e.code);
      expect(crossCodes).toContain("CROSS_PLATFORM_ORDER_REUSE");
      expect(crossCodes).toContain("REUSED_PUSH_EVENT_REF");
      expect(crossCodes).toContain("REUSED_SOS_EVENT_REF");
    });

    it("rejects auth_and_keyboard_input stubs/missing detail, weak-network online_only, cross-platform reboot order reuse, and out-of-window SOS timestamps", () => {
      const authStub = makeValidBundle();
      const authRec = authStub.scenarios.find(
        (s) =>
          s.platform === "ANDROID" && s.scenario === "auth_and_keyboard_input",
      )!;
      authRec.expected = "x";
      authRec.observed_client = "x";
      authRec.observed_server_or_recipient = "x";
      authRec.cleanup = "x";
      delete authRec.auth_keyboard_detail;
      const authCodes = evaluateLiveDriverEvidence(authStub).errors.map(
        (e) => e.code,
      );
      expect(authCodes).toContain("PLACEHOLDER_SCENARIO_FIELD");
      expect(authCodes).toContain("INCOMPLETE_AUTH_KEYBOARD_EVIDENCE");

      const weakOnlineOnly = makeValidBundle();
      const weakRec = weakOnlineOnly.scenarios.find(
        (s) =>
          s.platform === "IOS" &&
          s.scenario === "weak_network_offline_recovery",
      )!;
      weakRec.lifecycle_detail!.network_state = "online_only";
      expect(
        evaluateLiveDriverEvidence(weakOnlineOnly).errors.map((e) => e.code),
      ).toContain("INVALID_OFFLINE_NETWORK_STATE");

      const rebootCrossOrder = makeValidBundle();
      const andReboot = rebootCrossOrder.scenarios.find(
        (s) =>
          s.platform === "ANDROID" && s.scenario === "device_reboot_recovery",
      )!;
      andReboot.synthetic_task_event_ref = "TEST-ORDER-IOS-001";
      const rebootCodes = evaluateLiveDriverEvidence(
        rebootCrossOrder,
      ).errors.map((e) => e.code);
      expect(rebootCodes).toContain("UNCORRELATED_RECOVERY_ORDER");
      expect(rebootCodes).toContain("CROSS_PLATFORM_TASK_REF_REUSE");

      const earlySos = makeValidBundle();
      const sosRec = earlySos.scenarios.find(
        (s) =>
          s.platform === "ANDROID" &&
          s.scenario === "offline_sos_recovery_and_settlement",
      )!;
      sosRec.sos_detail!.emitted_at_utc = "2026-12-12T10:00:05Z";
      sosRec.sos_detail!.server_ingested_at_utc = "2026-12-12T10:00:20Z";
      sosRec.sos_detail!.recipient_acked_at_utc = "2026-12-12T10:00:30Z";
      sosRec.sos_detail!.recipient_settled_at_utc = "2026-12-12T10:00:40Z";
      const earlySosCodes = evaluateLiveDriverEvidence(earlySos).errors.map(
        (e) => e.code,
      );
      expect(earlySosCodes).toContain("SOS_TIMELINE_OUTSIDE_SCENARIO_WINDOW");
      expect(earlySosCodes).toContain("SOS_TIMELINE_OUTSIDE_AUTH_WINDOW");
    });
  });

  describe("live_candidate_sha & unverified gap regressions", () => {
    it("rejects mismatched liveCandidateSha, mid-run observed_runtime_SHA drift, and blocking unverified declarations", () => {
      const shaMismatch = makeValidBundle();
      shaMismatch.versionBinding.liveCandidateSha =
        "1111111111111111111111111111111111111111";
      expect(
        evaluateLiveDriverEvidence(shaMismatch).errors.map((e) => e.code),
      ).toContain("LIVE_CANDIDATE_RUNTIME_SHA_MISMATCH");

      const runtimeDrift = makeValidBundle();
      runtimeDrift.scenarios[3]!.observed_runtime_SHA =
        "2222222222222222222222222222222222222222";
      expect(
        evaluateLiveDriverEvidence(runtimeDrift).errors.map((e) => e.code),
      ).toContain("MIXED_RUNTIME_VERSION");

      const expectedMismatch = makeValidBundle();
      const resExpected = evaluateLiveDriverEvidence(expectedMismatch, {
        expectedLiveCandidateSha: "3333333333333333333333333333333333333333",
        expectedCheckerSha: "4444444444444444444444444444444444444444",
      });
      expect(resExpected.errors.map((e) => e.code)).toContain(
        "EXPECTED_LIVE_SHA_MISMATCH",
      );
      expect(resExpected.errors.map((e) => e.code)).toContain(
        "EXPECTED_CHECKER_SHA_MISMATCH",
      );

      const unverifiedDecl = makeValidBundle();
      unverifiedDecl.unverifiedDeclarations = [
        {
          code: "IOS_BACKGROUND_RECEIPT_FORMAT_UNAVAILABLE",
          gate: "background_offline_sos_evidence",
          path: "$.scenarios",
          message: "Missing signed handoff receipt format from field build.",
          blocksLiveAcceptance: true,
        },
      ];
      const resUnverified = evaluateLiveDriverEvidence(unverifiedDecl);
      expect(resUnverified.passed).toBe(false);
      expect(resUnverified.liveAcceptanceEligible).toBe(false);
      expect(resUnverified.gates.background_offline_sos_evidence).toBe("fail");
      expect(resUnverified.unverifiedItems.map((u) => u.code)).toContain(
        "IOS_BACKGROUND_RECEIPT_FORMAT_UNAVAILABLE",
      );

      const stubBackend = makeValidBundle();
      stubBackend.versionBinding.observedBackendVersion = "x";
      stubBackend.versionBinding.backendVersionReadback!.observedVersion = "x";
      expect(
        evaluateLiveDriverEvidence(stubBackend).errors.map((e) => e.code),
      ).toContain("INVALID_OBSERVED_BACKEND_VERSION");

      const missingReadback = makeValidBundle();
      delete missingReadback.versionBinding.backendVersionReadback;
      const resNoReadback = evaluateLiveDriverEvidence(missingReadback);
      expect(resNoReadback.passed).toBe(false);
      expect(resNoReadback.liveAcceptanceEligible).toBe(false);
      expect(resNoReadback.gates.live_candidate_sha).toBe("unverified");
      expect(resNoReadback.unverifiedItems).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "MISSING_BACKEND_VERSION_READBACK",
            blocksLiveAcceptance: true,
          }),
        ]),
      );
    });
  });

  describe("sensitive data leak detection & redaction", () => {
    it("rejects raw URLs, tokens, IMEI/UDID, phones, emails, ROC IDs, registration codes, and GPS coordinates without echoing raw secrets", () => {
      const secrets = [
        "https://storage.googleapis.com/bucket/signed?X-Goog-Signature=secret123",
        "Bearer superSecretTokenValue999",
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
        "ExponentPushToken[abc123XYZsecretPush]",
        "00008120-001A2B3C4D5E6F78",
        "imei:356789012345678",
        "0912-345-678",
        "driver.secret@example.com",
        "A123456789",
        "registration_code=998877",
        "25.0330, 121.5654",
      ];

      for (const secret of secrets) {
        const bundle = makeValidBundle();
        bundle.scenarios[0]!.observed_client = `Observed leak ${secret}`;
        const evaluation = evaluateLiveDriverEvidence(bundle);
        expect(evaluation.passed).toBe(false);
        expect(evaluation.sensitiveLeaks.length).toBeGreaterThan(0);
        expect(evaluation.errors.map((e) => e.code)).toContain(
          "SENSITIVE_DATA_LEAK",
        );

        const summary = formatEvaluationFailureSummary(evaluation);
        expect(summary).not.toContain(secret);
        for (const err of evaluation.errors) {
          expect(err.message).not.toContain(secret);
        }
      }

      const leakedKeysBundle = makeValidBundle() as unknown as Record<
        string,
        unknown
      >;
      leakedKeysBundle.imei = "356789012345678";
      leakedKeysBundle.push_token = "fcm-token-secret-xyz";
      expect(
        detectSensitiveDataLeaks(leakedKeysBundle).map((l) => l.category),
      ).toEqual(
        expect.arrayContaining([
          "forbidden_key:imei",
          "forbidden_key:push_token",
        ]),
      );
    });

    it("redacts sensitive values cleanly via redactDriverEvidenceText and redactDriverEvidenceObject", () => {
      const rawText =
        "url=https://example.com/a?token=abc Bearer tok123 imei=356789012345678 phone=0912345678 email=a@b.com coords=25.0330, 121.5654";
      const redactedText = redactDriverEvidenceText(rawText);
      expect(redactedText).not.toContain("https://example.com");
      expect(redactedText).not.toContain("tok123");
      expect(redactedText).not.toContain("356789012345678");
      expect(redactedText).not.toContain("0912345678");
      expect(redactedText).not.toContain("a@b.com");
      expect(redactedText).not.toContain("25.0330");

      const redactedObj = redactDriverEvidenceObject({
        imei: "356789012345678",
        udid: "00008120-001A2B3C4D5E6F78",
        push_token: "ExponentPushToken[secret]",
        registration_code: "123456",
        nested: {
          note: "driver.real@example.com at 25.0330, 121.5654",
        },
      });
      expect(redactedObj.imei).toBe("[REDACTED]");
      expect(redactedObj.udid).toBe("[REDACTED]");
      expect(redactedObj.push_token).toBe("[REDACTED]");
      expect(redactedObj.registration_code).toBe("[REDACTED]");
      expect(redactedObj.nested.note).not.toContain("driver.real@example.com");
      expect(redactedObj.nested.note).not.toContain("25.0330");
      expect(detectSensitiveDataLeaks(redactedObj)).toEqual([]);
    });

    it("detects forbidden keys inside structured JSON attachments, sanitizes diagnostic paths/codes, and redacts multiple consecutive secrets", () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-leaks-"),
      );
      try {
        const bundle = makeValidBundle();
        const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
          bundle,
          tmpDir,
        );
        const s0 = bundle.scenarios[0]!;
        const fullPath = path.join(evidenceRoot, s0.redacted_evidence_path);
        const leakedJson = JSON.stringify({
          ...makeAttachmentPayload(s0),
          registration_code: "998877",
        });
        fs.writeFileSync(fullPath, leakedJson, "utf8");
        s0.redacted_evidence_sha256 = sha256Hex(leakedJson);
        fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");

        const res = loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        expect(res.passed).toBe(false);
        expect(res.sensitiveLeaks.map((l) => l.category)).toContain(
          "forbidden_key:registration_code",
        );
        const summary = formatEvaluationFailureSummary(res);
        expect(summary).not.toContain("998877");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      // Diagnostic path/code injection via unverifiedDeclarations must never echo raw PII
      const pathLeakBundle = makeValidBundle();
      pathLeakBundle.unverifiedDeclarations = [
        {
          code: "leak.code@example.com",
          gate: "bundle",
          path: "leak.test@example.com",
          message: "Blocked due to leak.msg@example.com",
          blocksLiveAcceptance: true,
        },
      ];
      const pathLeakRes = evaluateLiveDriverEvidence(pathLeakBundle);
      const pathLeakSummary = formatEvaluationFailureSummary(pathLeakRes);
      expect(pathLeakRes.passed).toBe(false);
      expect(pathLeakSummary).not.toContain("leak.test@example.com");
      expect(pathLeakSummary).not.toContain("leak.code@example.com");
      expect(pathLeakSummary).not.toContain("leak.msg@example.com");
      expect(pathLeakSummary).not.toContain("example.com");

      // Multi-value redaction across consecutive occurrences
      const multiInput = [
        "https://a.example/1 https://b.example/2",
        "driver1@example.com driver2@example.com",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abc1234567890 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI4NzY1NDMyMSJ9.xyz0987654321",
        "ExponentPushToken[secret111] ExponentPushToken[secret222]",
        "00008120-001A2B3C4D5E6F78 00008130-001A2B3C4D5E6F79",
        "+886912345678 +886987654321",
        "25.0330, 121.5654 and 24.1477, 120.6736",
        "registration_code=112233 registration_code=445566",
      ].join(" | ");
      const multiRedacted = redactDriverEvidenceText(multiInput);
      expect(multiRedacted).not.toContain("https://");
      expect(multiRedacted).not.toContain("example.com");
      expect(multiRedacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
      expect(multiRedacted).not.toContain("secret111");
      expect(multiRedacted).not.toContain("secret222");
      expect(multiRedacted).not.toContain("00008120");
      expect(multiRedacted).not.toContain("00008130");
      expect(multiRedacted).not.toContain("+8869");
      expect(multiRedacted).not.toContain("25.0330");
      expect(multiRedacted).not.toContain("24.1477");
      expect(multiRedacted).not.toContain("112233");
      expect(multiRedacted).not.toContain("445566");
      expect(detectSensitiveDataLeaks(multiRedacted)).toEqual([]);
    });
  });

  describe("round-2 hardening: attachment synthetic/readback isolation, camelCase redaction, artifact schema, auth windows, and lifecycle chronology", () => {
    it("rejects synthetic flags inside attachments, negative readback phrases, swapped readback across platforms, attachment detail drift, and missing server_readback", () => {
      const attachmentCases: Array<{
        name: string;
        mutatePre?: (bundle: DriverLiveEvidenceBundleInput) => void;
        mutatePost?: (
          bundle: DriverLiveEvidenceBundleInput,
          evidenceRoot: string,
        ) => void;
        assertFn: (res: ReturnType<typeof evaluateLiveDriverEvidence>) => void;
      }> = [
        {
          name: "attachment[0] isSynthetic=true",
          mutatePost: (bundle, evidenceRoot) => {
            const s0 = bundle.scenarios[0]!;
            const p0 = path.join(evidenceRoot, s0.redacted_evidence_path);
            const obj = JSON.parse(fs.readFileSync(p0, "utf8")) as Record<
              string,
              unknown
            >;
            obj.isSynthetic = true;
            const updated = JSON.stringify(obj);
            fs.writeFileSync(p0, updated, "utf8");
            s0.redacted_evidence_sha256 = sha256Hex(updated);
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.liveAcceptanceEligible).toBe(false);
            expect(res.errors.map((e) => e.code)).toContain(
              "SYNTHETIC_EVIDENCE_REJECTED",
            );
            for (const key of ORIGINAL_REQUIRED_ACCEPTANCE_KEYS) {
              expect(res.gates[key]).toBe("fail");
            }
          },
        },
        {
          name: "attachment[0] offlineSimulation=true",
          mutatePost: (bundle, evidenceRoot) => {
            const s0 = bundle.scenarios[0]!;
            const p0 = path.join(evidenceRoot, s0.redacted_evidence_path);
            const obj = JSON.parse(fs.readFileSync(p0, "utf8")) as Record<
              string,
              unknown
            >;
            obj.offlineSimulation = true;
            const updated = JSON.stringify(obj);
            fs.writeFileSync(p0, updated, "utf8");
            s0.redacted_evidence_sha256 = sha256Hex(updated);
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.liveAcceptanceEligible).toBe(false);
            expect(res.errors.map((e) => e.code)).toContain(
              "SYNTHETIC_EVIDENCE_REJECTED",
            );
          },
        },
        {
          name: "attachment[0] evidenceOrigin=synthetic_unit_fixture",
          mutatePost: (bundle, evidenceRoot) => {
            const s0 = bundle.scenarios[0]!;
            const p0 = path.join(evidenceRoot, s0.redacted_evidence_path);
            const obj = JSON.parse(fs.readFileSync(p0, "utf8")) as Record<
              string,
              unknown
            >;
            obj.evidenceOrigin = "synthetic_unit_fixture";
            const updated = JSON.stringify(obj);
            fs.writeFileSync(p0, updated, "utf8");
            s0.redacted_evidence_sha256 = sha256Hex(updated);
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.liveAcceptanceEligible).toBe(false);
            expect(res.errors.map((e) => e.code)).toContain(
              "NON_LIVE_EVIDENCE_REJECTED",
            );
          },
        },
        {
          name: "all 22 observed_server_or_recipient set to No readback available",
          mutatePre: (bundle) => {
            for (const s of bundle.scenarios) {
              s.observed_server_or_recipient = "No readback available";
            }
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.liveAcceptanceEligible).toBe(false);
            expect(res.errors.map((e) => e.code)).toContain(
              "MISSING_OR_NEGATIVE_READBACK_TEXT",
            );
          },
        },
        {
          name: "Android SOS attachment[18] observed_server_or_recipient replaced with iOS[19]",
          mutatePost: (bundle, evidenceRoot) => {
            const s18 = bundle.scenarios[18]!;
            const s19 = bundle.scenarios[19]!;
            const p18 = path.join(evidenceRoot, s18.redacted_evidence_path);
            const p19 = path.join(evidenceRoot, s19.redacted_evidence_path);
            const o18 = JSON.parse(fs.readFileSync(p18, "utf8")) as Record<
              string,
              unknown
            >;
            const o19 = JSON.parse(fs.readFileSync(p19, "utf8")) as Record<
              string,
              unknown
            >;
            o18.observed_server_or_recipient = o19.observed_server_or_recipient;
            const updated = JSON.stringify(o18);
            fs.writeFileSync(p18, updated, "utf8");
            s18.redacted_evidence_sha256 = sha256Hex(updated);
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.liveAcceptanceEligible).toBe(false);
            expect(res.errors.map((e) => e.code)).toContain(
              "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
            );
          },
        },
        {
          name: "attachment[10] lifecycle_detail has recovery_same_order_readback_observed=false",
          mutatePost: (bundle, evidenceRoot) => {
            const s10 = bundle.scenarios[10]!;
            const p10 = path.join(evidenceRoot, s10.redacted_evidence_path);
            const o10 = JSON.parse(fs.readFileSync(p10, "utf8")) as Record<
              string,
              unknown
            >;
            o10.lifecycle_detail = {
              ...s10.lifecycle_detail!,
              recovery_same_order_readback_observed: false,
            };
            const updated = JSON.stringify(o10);
            fs.writeFileSync(p10, updated, "utf8");
            s10.redacted_evidence_sha256 = sha256Hex(updated);
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.liveAcceptanceEligible).toBe(false);
            expect(res.errors.map((e) => e.code)).toContain(
              "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
            );
          },
        },
        {
          name: "attachment missing structured server_readback blocks as unverified",
          mutatePost: (bundle, evidenceRoot) => {
            const s0 = bundle.scenarios[0]!;
            const p0 = path.join(evidenceRoot, s0.redacted_evidence_path);
            const o0 = JSON.parse(fs.readFileSync(p0, "utf8")) as Record<
              string,
              unknown
            >;
            delete o0.server_readback;
            const updated = JSON.stringify(o0);
            fs.writeFileSync(p0, updated, "utf8");
            s0.redacted_evidence_sha256 = sha256Hex(updated);
          },
          assertFn: (res) => {
            expect(res.passed).toBe(false);
            expect(res.liveAcceptanceEligible).toBe(false);
            expect(res.gates.background_offline_sos_evidence).toBe(
              "unverified",
            );
            expect(res.unverifiedItems).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  code: "REFERENCED_EVIDENCE_READBACK_UNVERIFIABLE",
                  blocksLiveAcceptance: true,
                }),
              ]),
            );
          },
        },
      ];

      for (const tc of attachmentCases) {
        const tmpDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "sr-live-driver-r2-f1-"),
        );
        try {
          const bundle = makeValidBundle();
          tc.mutatePre?.(bundle);
          const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
            bundle,
            tmpDir,
          );
          if (tc.mutatePost) {
            tc.mutatePost(bundle, evidenceRoot);
            fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
          }
          const res = loadAndEvaluateLiveDriverEvidenceFromEnv(env);
          tc.assertFn(res);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    });

    it("detects and redacts canonical camelCase & snake_case driver fields in bundle, attachments, objects, and unverified failure summaries while preserving redacted positives", () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r2-f2-"),
      );
      try {
        // 1. Main bundle scenarios[2] with registrationCode="998877"
        const mainLeak = makeValidBundle();
        (mainLeak.scenarios[2] as unknown as Record<string, unknown>)[
          "registrationCode"
        ] = "998877";
        const mainDir = path.join(tmpDir, "main");
        const mainMat = materializeEvidenceBundle(mainLeak, mainDir);
        const mainRes = loadAndEvaluateLiveDriverEvidenceFromEnv(mainMat.env);
        expect(mainRes.passed).toBe(false);
        expect(mainRes.sensitiveLeaks.map((l) => l.category)).toContain(
          "forbidden_key:registration_code",
        );

        // 2. Attachment[0] with registrationCode="998877"
        const attRegBundle = makeValidBundle();
        const attRegDir = path.join(tmpDir, "att-reg");
        const attRegMat = materializeEvidenceBundle(attRegBundle, attRegDir);
        const s0 = attRegBundle.scenarios[0]!;
        const p0 = path.join(attRegMat.evidenceRoot, s0.redacted_evidence_path);
        const o0 = JSON.parse(fs.readFileSync(p0, "utf8")) as Record<
          string,
          unknown
        >;
        o0.registrationCode = "998877";
        const o0Str = JSON.stringify(o0);
        fs.writeFileSync(p0, o0Str, "utf8");
        s0.redacted_evidence_sha256 = sha256Hex(o0Str);
        fs.writeFileSync(
          attRegMat.bundlePath,
          JSON.stringify(attRegBundle),
          "utf8",
        );
        const attRegRes = loadAndEvaluateLiveDriverEvidenceFromEnv(
          attRegMat.env,
        );
        expect(attRegRes.passed).toBe(false);
        expect(attRegRes.sensitiveLeaks.map((l) => l.category)).toContain(
          "forbidden_key:registration_code",
        );

        // 3. Attachment[2] with accessToken="offline-fixture-opaque"
        const attTokBundle = makeValidBundle();
        const attTokDir = path.join(tmpDir, "att-tok");
        const attTokMat = materializeEvidenceBundle(attTokBundle, attTokDir);
        const s2 = attTokBundle.scenarios[2]!;
        const p2 = path.join(attTokMat.evidenceRoot, s2.redacted_evidence_path);
        const o2 = JSON.parse(fs.readFileSync(p2, "utf8")) as Record<
          string,
          unknown
        >;
        o2.accessToken = "offline-fixture-opaque";
        const o2Str = JSON.stringify(o2);
        fs.writeFileSync(p2, o2Str, "utf8");
        s2.redacted_evidence_sha256 = sha256Hex(o2Str);
        fs.writeFileSync(
          attTokMat.bundlePath,
          JSON.stringify(attTokBundle),
          "utf8",
        );
        const attTokRes = loadAndEvaluateLiveDriverEvidenceFromEnv(
          attTokMat.env,
        );
        expect(attTokRes.passed).toBe(false);
        expect(attTokRes.sensitiveLeaks.map((l) => l.category)).toContain(
          "forbidden_key:access_token",
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      // 4. redactDriverEvidenceObject masks camelCase fields & preserves already-redacted positives
      const redactedObj = redactDriverEvidenceObject({
        registrationCode: "998877",
        registrationContact: "0912345678",
        accessToken: "offline-fixture-opaque",
        refreshToken: "refresh-opaque-123",
        activationToken: "act-opaque-456",
        alreadyRedacted: "[REDACTED]",
        tokenAlreadyRedacted: "[REDACTED_TOKEN]",
      });
      expect(redactedObj.registrationCode).toBe("[REDACTED]");
      expect(redactedObj.registrationContact).toBe("[REDACTED]");
      expect(redactedObj.accessToken).toBe("[REDACTED]");
      expect(redactedObj.refreshToken).toBe("[REDACTED]");
      expect(redactedObj.activationToken).toBe("[REDACTED]");
      expect(redactedObj.alreadyRedacted).toBe("[REDACTED]");
      expect(redactedObj.tokenAlreadyRedacted).toBe("[REDACTED_TOKEN]");
      expect(detectSensitiveDataLeaks(redactedObj)).toEqual([]);

      // 5. Already-redacted positive camelCase keys & text must not false-positive
      expect(
        detectSensitiveDataLeaks({
          registrationCode: "[REDACTED]",
          accessToken: "[REDACTED_TOKEN]",
          note: 'registrationCode="[REDACTED]" accessToken=[REDACTED]',
        }),
      ).toEqual([]);

      // 6. unverifiedDeclarations[0] message="registrationCode=998877" must not echo 998877 in summary
      const unvLeak = makeValidBundle();
      unvLeak.unverifiedDeclarations = [
        {
          code: "NO_PROOF",
          gate: "bundle",
          path: "$",
          message: "registrationCode=998877",
          blocksLiveAcceptance: true,
        },
      ];
      const unvRes = evaluateLiveDriverEvidence(unvLeak);
      expect(unvRes.passed).toBe(false);
      expect(unvRes.sensitiveLeaks.map((l) => l.category)).toContain(
        "labeled_device_or_auth_secret",
      );
      const unvSummary = formatEvaluationFailureSummary(unvRes);
      expect(unvSummary).not.toContain("998877");
      expect(unvSummary).toContain("registrationCode=[REDACTED]");
    });

    it("rejects non-boolean or missing isForIosSimulator, incomplete iOS inspection, and conflicting embedded vs external buildReceipt", () => {
      const simStr = makeValidBundle();
      (
        simStr.buildReceipt!.builds![1]!.metadataComparison!
          .profileAndDistribution as unknown as Record<string, unknown>
      ).isForIosSimulator = "true";
      expect(
        evaluateLiveDriverEvidence(simStr).errors.map((e) => e.code),
      ).toContain("INVALID_IOS_SIMULATOR_FLAG");

      const simDel = makeValidBundle();
      delete simDel.buildReceipt!.builds![1]!.metadataComparison!
        .profileAndDistribution!.isForIosSimulator;
      expect(
        evaluateLiveDriverEvidence(simDel).errors.map((e) => e.code),
      ).toContain("INVALID_IOS_SIMULATOR_FLAG");

      const minInsp = makeValidBundle();
      minInsp.buildReceipt!.builds![1]!.artifactReadback!.inspection = {
        platform: "IOS",
        signature_verified: true,
      };
      expect(
        evaluateLiveDriverEvidence(minInsp).errors.map((e) => e.code),
      ).toContain("ARTIFACT_INSPECTION_INCOMPLETE");

      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r2-f3-"),
      );
      try {
        const bundle = makeValidBundle();
        const conflictingReceipt = JSON.parse(
          JSON.stringify(bundle.buildReceipt),
        ) as BuildReceiptInput;
        conflictingReceipt.status = "verified_terminal_with_build_error";
        const { bundlePath, env } = materializeEvidenceBundle(bundle, tmpDir);
        bundle.buildReceipt = conflictingReceipt;
        fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");

        const conflictRes = loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        expect(conflictRes.passed).toBe(false);
        expect(conflictRes.liveAcceptanceEligible).toBe(false);
        expect(conflictRes.errors.map((e) => e.code)).toContain(
          "CONFLICTING_BUILD_RECEIPT",
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("rejects single-character refs, missing expected SHAs, all-zero checkerSha, and observedAtUtc in disjoint window gaps while allowing valid platformObservedAtUtc", () => {
      const badWinRef = makeValidBundle();
      badWinRef.devices[0]!.authorization_window_ref = "x";
      expect(
        evaluateLiveDriverEvidence(badWinRef).errors.map((e) => e.code),
      ).toContain("INVALID_DEVICE_METADATA");

      const badConsentRef = makeValidBundle();
      badConsentRef.testEnvironment.isolatedSosRecipientConsentRef = "x";
      expect(
        evaluateLiveDriverEvidence(badConsentRef).errors.map((e) => e.code),
      ).toContain("INVALID_TEST_ENVIRONMENT_REF");

      const badReleaseRef = makeValidBundle();
      badReleaseRef.versionBinding.releaseControlRef = "x";
      expect(
        evaluateLiveDriverEvidence(badReleaseRef).errors.map((e) => e.code),
      ).toContain("INVALID_RELEASE_CONTROL_REF");

      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r2-f4-"),
      );
      try {
        const zeroBundle = makeValidBundle();
        zeroBundle.versionBinding.checkerSha = "0".repeat(40);
        const { env } = materializeEvidenceBundle(zeroBundle, tmpDir);
        delete env[ENV_VARS.EXPECTED_CHECKER_SHA];
        const zeroRes = loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        expect(zeroRes.passed).toBe(false);
        expect(zeroRes.liveAcceptanceEligible).toBe(false);
        expect(zeroRes.errors.map((e) => e.code)).toContain(
          "INVALID_CHECKER_SHA",
        );
        expect(zeroRes.unverifiedItems.map((u) => u.code)).toContain(
          "EXPECTED_CHECKER_SHA_UNSPECIFIED",
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      // Disjoint windows: Android ends 10:21Z, iOS starts 10:24Z, observedAtUtc=10:22Z (in gap)
      const gapBundle = makeValidBundle();
      gapBundle.devices[0]!.authorized_window_end_utc = "2026-12-13T10:21:00Z";
      gapBundle.devices[1]!.authorized_window_start_utc =
        "2026-12-13T10:24:00Z";
      gapBundle.versionBinding.observedAtUtc = "2026-12-13T10:22:00Z";
      gapBundle.versionBinding.backendVersionReadback!.observedAtUtc =
        "2026-12-13T10:22:00Z";
      expect(
        evaluateLiveDriverEvidence(gapBundle).errors.map((e) => e.code),
      ).toContain("OBSERVED_AT_OUTSIDE_AUTH_WINDOW");

      // Positive case with disjoint windows using explicit per-platform observed timestamps
      const disjointValid = makeValidBundle();
      disjointValid.devices[0]!.authorized_window_end_utc =
        "2026-12-13T10:21:00Z";
      disjointValid.devices[1]!.authorized_window_start_utc =
        "2026-12-13T10:24:00Z";
      disjointValid.versionBinding.observedAtUtc = "2026-12-13T10:05:00Z";
      disjointValid.versionBinding.backendVersionReadback!.observedAtUtc =
        "2026-12-13T10:05:00Z";
      disjointValid.versionBinding.platformObservedAtUtc = {
        ANDROID: "2026-12-13T10:05:00Z",
        IOS: "2026-12-13T10:24:30Z",
      };
      const disjointRes = evaluateLiveDriverEvidence(disjointValid, {
        expectedLiveCandidateSha: LIVE_RUNTIME_SHA,
        expectedCheckerSha: CHECKER_SHA,
      });
      expect(disjointRes.errors).toEqual([]);
      expect(disjointRes.structuralValid).toBe(true);
    });

    it("rejects offline_no_recovery, cleanup preceding platform scenarios, and same-platform SOS/push event ref reuse while preserving same-order sharing", () => {
      const noRecovery = makeValidBundle();
      noRecovery.scenarios[10]!.lifecycle_detail!.network_state =
        "offline_no_recovery";
      expect(
        evaluateLiveDriverEvidence(noRecovery).errors.map((e) => e.code),
      ).toContain("INVALID_OFFLINE_NETWORK_STATE");

      const earlyCleanup = makeValidBundle();
      earlyCleanup.scenarios[20]!.UTC_start = "2026-12-13T09:31:00Z";
      earlyCleanup.scenarios[20]!.UTC_end = "2026-12-13T09:32:00Z";
      expect(
        evaluateLiveDriverEvidence(earlyCleanup).errors.map((e) => e.code),
      ).toContain("INVALID_SCENARIO_CHRONOLOGY");

      const reusePushInSos = makeValidBundle();
      const androidPushId =
        reusePushInSos.scenarios[16]!.push_detail!.push_event_id;
      reusePushInSos.scenarios[18]!.sos_detail!.sos_event_id = androidPushId;
      reusePushInSos.scenarios[18]!.synthetic_task_event_ref = androidPushId;
      expect(
        evaluateLiveDriverEvidence(reusePushInSos).errors.map((e) => e.code),
      ).toContain("SAME_PLATFORM_EVENT_REF_REUSE");

      // Control: same-order sharing across order_accept, proof, and recovery scenarios passes
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r2-f5-"),
      );
      try {
        const valid = makeValidBundle();
        const { env } = materializeEvidenceBundle(valid, tmpDir);
        const validRes = loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        expect(validRes.passed).toBe(true);
        expect(validRes.liveAcceptanceEligible).toBe(true);
        expect(validRes.canAutoRecordAcceptance).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("round-3 hardening: readback sources/refs/SHA, SOS chronology/staged text, coord/auth redaction, early-return gates, and lifecycle types", () => {
    it("rejects synthetic/uncontracted readback sources, literal [REDACTED] or NOT_AUTHORIZED refs, and contradictory explicit backend SHA while preserving valid positives", () => {
      const runWithMaterializedMutations = (
        mutatePre?: (bundle: DriverLiveEvidenceBundleInput) => void,
        mutateAttachment?: (
          index: number,
          payload: Record<string, unknown>,
        ) => boolean,
      ) => {
        const tmpDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "sr-live-driver-r3-f1-"),
        );
        try {
          const bundle = makeValidBundle();
          mutatePre?.(bundle);
          const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
            bundle,
            tmpDir,
          );
          if (mutateAttachment) {
            let changed = false;
            bundle.scenarios.forEach((scenario, idx) => {
              const fullPath = path.join(
                evidenceRoot,
                scenario.redacted_evidence_path,
              );
              const payload = JSON.parse(
                fs.readFileSync(fullPath, "utf8"),
              ) as Record<string, unknown>;
              if (mutateAttachment(idx, payload)) {
                const raw = JSON.stringify(payload);
                fs.writeFileSync(fullPath, raw, "utf8");
                scenario.redacted_evidence_sha256 = sha256Hex(raw);
                changed = true;
              }
            });
            if (changed) {
              fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
            }
          }
          return loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      };

      // 1a. Single-change Android SOS attachment [18].server_readback.source = "synthetic_unit_fixture"
      const attSynRes = runWithMaterializedMutations(undefined, (idx, p) => {
        if (idx === 18) {
          (p.server_readback as Record<string, unknown>).source =
            "synthetic_unit_fixture";
          return true;
        }
        return false;
      });
      expect(attSynRes.passed).toBe(false);
      expect(attSynRes.liveAcceptanceEligible).toBe(false);
      expect(attSynRes.canAutoRecordAcceptance).toBe(false);
      expect(attSynRes.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_READBACK_SOURCE_REJECTED",
      );

      // 1b. Single-change bundle versionBinding.backendVersionReadback.source = "synthetic_unit_fixture"
      const brSynRes = runWithMaterializedMutations((b) => {
        b.versionBinding.backendVersionReadback!.source =
          "synthetic_unit_fixture";
      });
      expect(brSynRes.passed).toBe(false);
      expect(brSynRes.liveAcceptanceEligible).toBe(false);
      expect(brSynRes.canAutoRecordAcceptance).toBe(false);
      expect(brSynRes.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_READBACK_SOURCE_REJECTED",
      );

      // 1c. Both backendVersionReadback and all 22 attachment server_readback sources synthetic
      const allSynRes = runWithMaterializedMutations(
        (b) => {
          b.versionBinding.backendVersionReadback!.source =
            "synthetic_unit_fixture";
        },
        (_idx, p) => {
          (p.server_readback as Record<string, unknown>).source =
            "synthetic_unit_fixture";
          return true;
        },
      );
      expect(allSynRes.passed).toBe(false);
      expect(allSynRes.liveAcceptanceEligible).toBe(false);
      expect(allSynRes.canAutoRecordAcceptance).toBe(false);
      expect(allSynRes.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_READBACK_SOURCE_REJECTED",
      );

      // 1d. Uncontracted / unverifiable readback source blocks live acceptance
      const unvBrSource = runWithMaterializedMutations((b) => {
        b.versionBinding.backendVersionReadback!.source =
          "misc_uncontracted_note";
      });
      expect(unvBrSource.passed).toBe(false);
      expect(unvBrSource.liveAcceptanceEligible).toBe(false);
      expect(
        unvBrSource.unverifiedItems
          .filter((u) => u.blocksLiveAcceptance)
          .map((u) => u.code),
      ).toContain("BACKEND_VERSION_READBACK_SOURCE_UNVERIFIABLE");

      const unvAttSource = runWithMaterializedMutations(undefined, (idx, p) => {
        if (idx === 18) {
          (p.server_readback as Record<string, unknown>).source =
            "misc_uncontracted_note";
          return true;
        }
        return false;
      });
      expect(unvAttSource.passed).toBe(false);
      expect(unvAttSource.liveAcceptanceEligible).toBe(false);
      expect(
        unvAttSource.unverifiedItems
          .filter((u) => u.blocksLiveAcceptance)
          .map((u) => u.code),
      ).toContain("SERVER_READBACK_SOURCE_UNVERIFIABLE");

      // 1e. Literal "[REDACTED]" in non-secret ref fields & NOT_AUTHORIZED consentRef
      const redWinRef = runWithMaterializedMutations((b) => {
        b.devices[0]!.authorization_window_ref = "[REDACTED]";
      });
      expect(redWinRef.passed).toBe(false);
      expect(redWinRef.errors.map((e) => e.code)).toContain(
        "INVALID_DEVICE_METADATA",
      );

      const redConsentRef = runWithMaterializedMutations((b) => {
        b.testEnvironment.isolatedSosRecipientConsentRef = "[REDACTED]";
      });
      expect(redConsentRef.passed).toBe(false);
      expect(redConsentRef.errors.map((e) => e.code)).toContain(
        "INVALID_TEST_ENVIRONMENT_REF",
      );

      const redReleaseRef = runWithMaterializedMutations((b) => {
        b.versionBinding.releaseControlRef = "[REDACTED]";
      });
      expect(redReleaseRef.passed).toBe(false);
      expect(redReleaseRef.errors.map((e) => e.code)).toContain(
        "INVALID_RELEASE_CONTROL_REF",
      );

      const redReceiptId = runWithMaterializedMutations(undefined, (idx, p) => {
        if (idx === 18) {
          (p.server_readback as Record<string, unknown>).receipt_id =
            "[REDACTED]";
          return true;
        }
        return false;
      });
      expect(redReceiptId.passed).toBe(false);
      expect(redReceiptId.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      const deniedConsentRef = runWithMaterializedMutations((b) => {
        b.testEnvironment.isolatedSosRecipientConsentRef = "NOT_AUTHORIZED";
      });
      expect(deniedConsentRef.passed).toBe(false);
      expect(deniedConsentRef.errors.map((e) => e.code)).toContain(
        "INVALID_TEST_ENVIRONMENT_REF",
      );

      // 1f. Contradictory explicit SHA in observedBackendVersion / observedVersion
      const badShaVersion = `sha-${"f".repeat(40)}`;
      const shaMismatchRes = runWithMaterializedMutations((b) => {
        b.versionBinding.observedBackendVersion = badShaVersion;
        b.versionBinding.backendVersionReadback!.observedVersion =
          badShaVersion;
      });
      expect(shaMismatchRes.passed).toBe(false);
      expect(shaMismatchRes.liveAcceptanceEligible).toBe(false);
      expect(shaMismatchRes.errors.map((e) => e.code)).toContain(
        "BACKEND_VERSION_SHA_MISMATCH",
      );

      // 1g. Positive controls: matching explicit SHA & already-masked sensitive fields
      const validShaRes = runWithMaterializedMutations((b) => {
        const matchingShaVersion = `sha-${LIVE_RUNTIME_SHA}`;
        b.versionBinding.observedBackendVersion = matchingShaVersion;
        b.versionBinding.backendVersionReadback!.observedVersion =
          matchingShaVersion;
      });
      expect(validShaRes.passed).toBe(true);
      expect(validShaRes.liveAcceptanceEligible).toBe(true);
      expect(validShaRes.canAutoRecordAcceptance).toBe(false);
      expect(validShaRes.errors).toEqual([]);
      expect(
        detectSensitiveDataLeaks({
          authorization: "[REDACTED]",
          registrationCode: "[REDACTED]",
          accessToken: "[REDACTED_TOKEN]",
        }),
      ).toEqual([]);
    });

    it("enforces SOS settlement readback chronology and staged offline-then-recovered wording while rejecting post-recovery negation", () => {
      const runSosCase = (
        mutatePre?: (bundle: DriverLiveEvidenceBundleInput) => void,
        mutateSosAttachment?: (payload: Record<string, unknown>) => void,
      ) => {
        const tmpDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "sr-live-driver-r3-f2-"),
        );
        try {
          const bundle = makeValidBundle();
          mutatePre?.(bundle);
          const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
            bundle,
            tmpDir,
          );
          if (mutateSosAttachment) {
            const s18 = bundle.scenarios[18]!;
            const fullPath = path.join(
              evidenceRoot,
              s18.redacted_evidence_path,
            );
            const payload = JSON.parse(
              fs.readFileSync(fullPath, "utf8"),
            ) as Record<string, unknown>;
            mutateSosAttachment(payload);
            const raw = JSON.stringify(payload);
            fs.writeFileSync(fullPath, raw, "utf8");
            s18.redacted_evidence_sha256 = sha256Hex(raw);
            fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
          }
          return loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      };

      // 2a. acked_and_settled readback observed_at_utc at UTC_start (10:19:00Z < settled 10:19:40Z) fails
      const earlyReadback = runSosCase(undefined, (payload) => {
        (payload.server_readback as Record<string, unknown>).status =
          "acked_and_settled";
        (payload.server_readback as Record<string, unknown>).observed_at_utc =
          "2026-12-13T10:19:00Z";
      });
      expect(earlyReadback.passed).toBe(false);
      expect(earlyReadback.liveAcceptanceEligible).toBe(false);
      expect(earlyReadback.canAutoRecordAcceptance).toBe(false);
      expect(earlyReadback.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 2b. Positive control: readback observed_at_utc == recipient_settled_at_utc (10:19:40Z) passes
      const settledExact = runSosCase(undefined, (payload) => {
        (payload.server_readback as Record<string, unknown>).status =
          "acked_and_settled";
        (payload.server_readback as Record<string, unknown>).observed_at_utc =
          "2026-12-13T10:19:40Z";
      });
      expect(settledExact.passed).toBe(true);
      expect(settledExact.liveAcceptanceEligible).toBe(true);
      expect(settledExact.canAutoRecordAcceptance).toBe(false);

      // 2c. Positive staged SOS text: offline unreceived followed by post-reconnect ack & settlement
      const stagedPositive = runSosCase((b) => {
        b.scenarios[18]!.observed_server_or_recipient =
          "離線時接收端未收到，恢復網路後同一事件已簽收並結清";
      });
      expect(stagedPositive.passed).toBe(true);
      expect(stagedPositive.liveAcceptanceEligible).toBe(true);
      expect(stagedPositive.canAutoRecordAcceptance).toBe(false);
      expect(stagedPositive.errors).toEqual([]);

      // 2d. Negative post-recovery SOS texts must be rejected
      for (const negativeText of [
        "離線時接收端未收到，恢復網路後仍未收到",
        "離線時接收端未收到，恢復網路後仍未收",
        "離線時接收端未收到",
      ]) {
        const negRes = runSosCase((b) => {
          b.scenarios[18]!.observed_server_or_recipient = negativeText;
        });
        expect(negRes.passed).toBe(false);
        expect(negRes.liveAcceptanceEligible).toBe(false);
        expect(negRes.canAutoRecordAcceptance).toBe(false);
        expect(negRes.errors.map((e) => e.code)).toContain(
          "MISSING_OR_NEGATIVE_READBACK_TEXT",
        );
      }
    });

    it("detects inline and stringified JSON lat/lng coordinates and redacts Authorization Bearer headers across diagnostics without echoing", () => {
      const runWithAttachmentNote = (
        mutatePre?: (bundle: DriverLiveEvidenceBundleInput) => void,
        noteValue?: string,
      ) => {
        const tmpDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "sr-live-driver-r3-f3-"),
        );
        try {
          const bundle = makeValidBundle();
          mutatePre?.(bundle);
          const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
            bundle,
            tmpDir,
          );
          if (noteValue !== undefined) {
            const s18 = bundle.scenarios[18]!;
            const fullPath = path.join(
              evidenceRoot,
              s18.redacted_evidence_path,
            );
            const payload = JSON.parse(
              fs.readFileSync(fullPath, "utf8"),
            ) as Record<string, unknown>;
            payload.note = noteValue;
            const raw = JSON.stringify(payload);
            fs.writeFileSync(fullPath, raw, "utf8");
            s18.redacted_evidence_sha256 = sha256Hex(raw);
            fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
          }
          return loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      };

      // 3a. Main bundle observed_client inline lat=25.0330 lng=121.5654
      const inlineCoordRes = runWithAttachmentNote((b) => {
        b.scenarios[18]!.observed_client += " lat=25.0330 lng=121.5654";
      });
      expect(inlineCoordRes.passed).toBe(false);
      expect(inlineCoordRes.canAutoRecordAcceptance).toBe(false);
      expect(inlineCoordRes.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(inlineCoordRes.sensitiveLeaks.map((l) => l.category)).toContain(
        "raw_gps_coordinates",
      );
      const inlineSummary = formatEvaluationFailureSummary(inlineCoordRes);
      expect(inlineSummary).not.toContain("25.0330");
      expect(inlineSummary).not.toContain("121.5654");

      // 3b. Attachment note inline lat=25.0330 lng=121.5654
      const attInlineCoordRes = runWithAttachmentNote(
        undefined,
        "lat=25.0330 lng=121.5654",
      );
      expect(attInlineCoordRes.passed).toBe(false);
      expect(attInlineCoordRes.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(attInlineCoordRes.sensitiveLeaks.map((l) => l.category)).toContain(
        "raw_gps_coordinates",
      );

      // 3c. Attachment note stringified JSON coordinates
      const attJsonCoordRes = runWithAttachmentNote(
        undefined,
        JSON.stringify({ lat: 25.033, lng: 121.5654 }),
      );
      expect(attJsonCoordRes.passed).toBe(false);
      expect(attJsonCoordRes.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(attJsonCoordRes.sensitiveLeaks.map((l) => l.category)).toContain(
        "raw_gps_coordinates",
      );

      // 3d. Authorization: Bearer offline-fixture-opaque must be fully redacted everywhere
      const opaqueToken = "offline-fixture-opaque";
      const headerInput = `Authorization: Bearer ${opaqueToken}`;
      expect(redactDriverEvidenceText(headerInput)).not.toContain(opaqueToken);

      const authLeakBundle = makeValidBundle();
      authLeakBundle.unverifiedDeclarations = [
        {
          code: "NO_PROOF",
          gate: "bundle",
          path: "$",
          message: headerInput,
          blocksLiveAcceptance: true,
        },
      ];
      const authRes = evaluateLiveDriverEvidence(authLeakBundle);
      expect(authRes.passed).toBe(false);
      expect(authRes.canAutoRecordAcceptance).toBe(false);
      expect(authRes.sensitiveLeaks.length).toBeGreaterThan(0);
      for (const err of authRes.errors) {
        expect(err.message).not.toContain(opaqueToken);
      }
      for (const item of authRes.unverifiedItems) {
        expect(item.message).not.toContain(opaqueToken);
      }
      const authSummary = formatEvaluationFailureSummary(authRes);
      expect(authSummary).not.toContain(opaqueToken);

      // 3e. Positive control: already-masked coordinates & auth headers must not false-positive
      expect(
        detectSensitiveDataLeaks({
          note: "lat=[REDACTED_COORDINATES] lng=[REDACTED_COORDINATES] Authorization: Bearer [REDACTED_TOKEN] Authorization: [REDACTED]",
        }),
      ).toEqual([]);
      expect(
        redactDriverEvidenceText("Authorization: Bearer [REDACTED_TOKEN]"),
      ).toBe("Authorization: Bearer [REDACTED_TOKEN]");
    });

    it("marks unevaluated gates as unverified instead of pass when early receipt loading fails", () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r3-f4-"),
      );
      try {
        const emptyBundlePath = path.join(tmpDir, "empty-bundle.json");
        fs.writeFileSync(emptyBundlePath, "{}", "utf8");
        const badReceiptPath = path.join(tmpDir, "bad-receipt.json");
        fs.writeFileSync(badReceiptPath, "{", "utf8");
        const missingReceiptPath = path.join(tmpDir, "missing-receipt.json");

        for (const receiptPath of [missingReceiptPath, badReceiptPath]) {
          const res = loadAndEvaluateLiveDriverEvidenceFromEnv({
            [ENV_VARS.EVIDENCE_PATH]: emptyBundlePath,
            [ENV_VARS.BUILD_RECEIPT_PATH]: receiptPath,
          });
          expect(res.passed).toBe(false);
          expect(res.liveAcceptanceEligible).toBe(false);
          expect(res.canAutoRecordAcceptance).toBe(false);
          expect(res.gates.native_build_candidate).toBe("fail");
          expect(res.gates.authorized_android_ios_devices).toBe("unverified");
          expect(res.gates.background_offline_sos_evidence).toBe("unverified");
          expect(res.gates.live_candidate_sha).toBe("unverified");
          expect(res.gates.authorized_android_ios_devices).not.toBe("pass");
          expect(res.gates.background_offline_sos_evidence).not.toBe("pass");
          expect(res.gates.live_candidate_sha).not.toBe("pass");
          expect(
            res.unverifiedItems.filter((u) => u.blocksLiveAcceptance).length,
          ).toBeGreaterThanOrEqual(3);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("rejects string boolean tracking claims, offline_recovery_pending, and single-char lifecycle states while keeping valid recovery positives", () => {
      const runLifecycleCase = (
        mutatePre: (bundle: DriverLiveEvidenceBundleInput) => void,
      ) => {
        const tmpDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "sr-live-driver-r3-f5-"),
        );
        try {
          const bundle = makeValidBundle();
          mutatePre(bundle);
          const { env } = materializeEvidenceBundle(bundle, tmpDir);
          return loadAndEvaluateLiveDriverEvidenceFromEnv(env);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      };

      // 5a. String "true" in claimed_continuous_tracking_while_killed on device_reboot_recovery [14]
      const strKillRes = runLifecycleCase((b) => {
        (
          b.scenarios[14]!.lifecycle_detail as unknown as Record<
            string,
            unknown
          >
        ).claimed_continuous_tracking_while_killed = "true";
      });
      expect(strKillRes.passed).toBe(false);
      expect(strKillRes.liveAcceptanceEligible).toBe(false);
      expect(strKillRes.canAutoRecordAcceptance).toBe(false);
      expect(strKillRes.errors.map((e) => e.code)).toContain(
        "INVALID_PROCESS_KILL_TRACKING_CLAIM",
      );

      // 5b. Pending recovery cannot satisfy weak_network_offline_recovery [10]
      const pendingNetRes = runLifecycleCase((b) => {
        b.scenarios[10]!.lifecycle_detail!.network_state =
          "offline_recovery_pending";
      });
      expect(pendingNetRes.passed).toBe(false);
      expect(pendingNetRes.liveAcceptanceEligible).toBe(false);
      expect(pendingNetRes.canAutoRecordAcceptance).toBe(false);
      expect(pendingNetRes.errors.map((e) => e.code)).toContain(
        "INVALID_OFFLINE_NETWORK_STATE",
      );

      // 5c. Single-char os_permission_state="x" on process_kill_and_reopen [12]
      const xPermRes = runLifecycleCase((b) => {
        b.scenarios[12]!.lifecycle_detail!.os_permission_state = "x";
      });
      expect(xPermRes.passed).toBe(false);
      expect(xPermRes.liveAcceptanceEligible).toBe(false);
      expect(xPermRes.canAutoRecordAcceptance).toBe(false);
      expect(xPermRes.errors.map((e) => e.code)).toContain(
        "INCOMPLETE_PROCESS_KILL_EVIDENCE",
      );

      // 5d. Single-char network_state="x" on process_kill_and_reopen [12]
      const xNetRes = runLifecycleCase((b) => {
        b.scenarios[12]!.lifecycle_detail!.network_state = "x";
      });
      expect(xNetRes.passed).toBe(false);
      expect(xNetRes.liveAcceptanceEligible).toBe(false);
      expect(xNetRes.canAutoRecordAcceptance).toBe(false);
      expect(xNetRes.errors.map((e) => e.code)).toContain(
        "INCOMPLETE_PROCESS_KILL_EVIDENCE",
      );
    });
  });

  describe("round-4 hardening (Codex findings on 174b01c8c)", () => {
    const runRound4Case = (
      mutatePre?: (bundle: DriverLiveEvidenceBundleInput) => void,
      mutateAttachment?: (
        index: number,
        payload: Record<string, unknown>,
      ) => boolean,
    ) => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r4-"),
      );
      try {
        const bundle = makeValidBundle();
        mutatePre?.(bundle);
        const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
          bundle,
          tmpDir,
        );
        if (mutateAttachment) {
          let changed = false;
          for (let i = 0; i < bundle.scenarios.length; i += 1) {
            const scenario = bundle.scenarios[i]!;
            const fullPath = path.join(
              evidenceRoot,
              scenario.redacted_evidence_path,
            );
            const payload = JSON.parse(
              fs.readFileSync(fullPath, "utf8"),
            ) as Record<string, unknown>;
            if (mutateAttachment(i, payload)) {
              const raw = JSON.stringify(payload);
              fs.writeFileSync(fullPath, raw, "utf8");
              scenario.redacted_evidence_sha256 = sha256Hex(raw);
              changed = true;
            }
          }
          if (changed) {
            fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
          }
        }
        return loadAndEvaluateLiveDriverEvidenceFromEnv(env);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    it("detects and redacts coordinates delimited by CJK and ASCII punctuation without echoing raw values", () => {
      const cjkCoord = "lat=25.0330，lng=121.5654。";

      // 1a. Main bundle scenarios[18].observed_client with CJK punctuation
      const mainRes = runRound4Case((b) => {
        b.scenarios[18]!.observed_client += ` ${cjkCoord}`;
      });
      expect(mainRes.passed).toBe(false);
      expect(mainRes.liveAcceptanceEligible).toBe(false);
      expect(mainRes.canAutoRecordAcceptance).toBe(false);
      expect(mainRes.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(mainRes.sensitiveLeaks.map((l) => l.category)).toContain(
        "raw_gps_coordinates",
      );
      const mainSummary = formatEvaluationFailureSummary(mainRes);
      expect(mainSummary).not.toContain("25.0330");
      expect(mainSummary).not.toContain("121.5654");

      // 1b. Attachment [18].note with CJK punctuation
      const attRes = runRound4Case(undefined, (idx, p) => {
        if (idx === 18) {
          p.note = cjkCoord;
          return true;
        }
        return false;
      });
      expect(attRes.passed).toBe(false);
      expect(attRes.liveAcceptanceEligible).toBe(false);
      expect(attRes.canAutoRecordAcceptance).toBe(false);
      expect(attRes.errors.map((e) => e.code)).toContain("SENSITIVE_DATA_LEAK");
      expect(attRes.sensitiveLeaks.map((l) => l.category)).toContain(
        "raw_gps_coordinates",
      );

      // 1c. Blocking unverifiedDeclarations[0].message must not echo raw coords anywhere
      expect(redactDriverEvidenceText(cjkCoord)).not.toContain("25.0330");
      expect(redactDriverEvidenceText(cjkCoord)).not.toContain("121.5654");

      const declBundle = makeValidBundle();
      declBundle.unverifiedDeclarations = [
        {
          code: "NO_PROOF",
          gate: "bundle",
          path: "$",
          message: cjkCoord,
          blocksLiveAcceptance: true,
        },
      ];
      const declRes = evaluateLiveDriverEvidence(declBundle);
      expect(declRes.passed).toBe(false);
      expect(declRes.canAutoRecordAcceptance).toBe(false);
      for (const err of declRes.errors) {
        expect(err.message).not.toContain("25.0330");
        expect(err.message).not.toContain("121.5654");
      }
      for (const item of declRes.unverifiedItems) {
        expect(item.message).not.toContain("25.0330");
        expect(item.message).not.toContain("121.5654");
      }
      const declSummary = formatEvaluationFailureSummary(declRes);
      expect(declSummary).not.toContain("25.0330");
      expect(declSummary).not.toContain("121.5654");

      // 1d. ASCII sentence period and bare CJK coordinate pair
      const asciiPeriod = "lat=25.0330. lng=121.5654.";
      expect(redactDriverEvidenceText(asciiPeriod)).not.toContain("25.0330");
      expect(redactDriverEvidenceText(asciiPeriod)).not.toContain("121.5654");
      expect(
        detectSensitiveDataLeaks({ note: asciiPeriod }).length,
      ).toBeGreaterThan(0);

      const bareCjkPair = "座標（25.0330，121.5654）。";
      expect(redactDriverEvidenceText(bareCjkPair)).not.toContain("25.0330");
      expect(redactDriverEvidenceText(bareCjkPair)).not.toContain("121.5654");
      expect(
        detectSensitiveDataLeaks({ note: bareCjkPair }).length,
      ).toBeGreaterThan(0);

      // 1e. Positive control: already-masked CJK-delimited coordinates remain clean
      const maskedCjk =
        "lat=[REDACTED_COORDINATES]，lng=[REDACTED_COORDINATES]。";
      expect(detectSensitiveDataLeaks({ note: maskedCjk })).toEqual([]);
      expect(redactDriverEvidenceText(maskedCjk)).toBe(maskedCjk);
    });

    it("rejects negative readback sources, synthetic ref IDs, NOT_GRANTED consent, and uncontracted bare readback sources while preserving valid test trip refs", () => {
      // 2a. versionBinding.backendVersionReadback.source = "No readback available"
      const noBackSrc = runRound4Case((b) => {
        b.versionBinding.backendVersionReadback!.source =
          "No readback available";
      });
      expect(noBackSrc.passed).toBe(false);
      expect(noBackSrc.liveAcceptanceEligible).toBe(false);
      expect(noBackSrc.canAutoRecordAcceptance).toBe(false);
      expect(noBackSrc.errors.map((e) => e.code)).toContain(
        "INVALID_BACKEND_VERSION_READBACK",
      );

      // 2b. Attachment [18].server_readback.source = "No readback available"
      const noAttSrc = runRound4Case(undefined, (idx, p) => {
        if (idx === 18) {
          (p.server_readback as Record<string, unknown>).source =
            "No readback available";
          return true;
        }
        return false;
      });
      expect(noAttSrc.passed).toBe(false);
      expect(noAttSrc.liveAcceptanceEligible).toBe(false);
      expect(noAttSrc.canAutoRecordAcceptance).toBe(false);
      expect(noAttSrc.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 2c. Both backendVersionReadback and all 22 attachment server_readback sources = "No readback available"
      const noAllSrc = runRound4Case(
        (b) => {
          b.versionBinding.backendVersionReadback!.source =
            "No readback available";
        },
        (_idx, p) => {
          (p.server_readback as Record<string, unknown>).source =
            "No readback available";
          return true;
        },
      );
      expect(noAllSrc.passed).toBe(false);
      expect(noAllSrc.liveAcceptanceEligible).toBe(false);
      expect(noAllSrc.canAutoRecordAcceptance).toBe(false);
      expect(noAllSrc.errors.map((e) => e.code)).toContain(
        "INVALID_BACKEND_VERSION_READBACK",
      );
      expect(noAllSrc.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 2d. Synthetic fixture refs in authorization_window_ref and receipt_id
      const synWin = runRound4Case((b) => {
        b.devices[0]!.authorization_window_ref = "synthetic_unit_fixture";
      });
      expect(synWin.passed).toBe(false);
      expect(synWin.liveAcceptanceEligible).toBe(false);
      expect(synWin.errors.map((e) => e.code)).toContain(
        "INVALID_DEVICE_METADATA",
      );

      const synReceipt = runRound4Case(undefined, (idx, p) => {
        if (idx === 18) {
          (p.server_readback as Record<string, unknown>).receipt_id =
            "synthetic_unit_fixture";
          return true;
        }
        return false;
      });
      expect(synReceipt.passed).toBe(false);
      expect(synReceipt.liveAcceptanceEligible).toBe(false);
      expect(synReceipt.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 2e. isolatedSosRecipientConsentRef = "NOT_GRANTED"
      const notGranted = runRound4Case((b) => {
        b.testEnvironment.isolatedSosRecipientConsentRef = "NOT_GRANTED";
      });
      expect(notGranted.passed).toBe(false);
      expect(notGranted.liveAcceptanceEligible).toBe(false);
      expect(notGranted.errors.map((e) => e.code)).toContain(
        "INVALID_TEST_ENVIRONMENT_REF",
      );

      // 2f. Uncontracted source containing only bare "readback" blocks as unverified
      const bareReadbackBack = runRound4Case((b) => {
        b.versionBinding.backendVersionReadback!.source =
          "custom_readback_note";
      });
      expect(bareReadbackBack.passed).toBe(false);
      expect(bareReadbackBack.liveAcceptanceEligible).toBe(false);
      expect(
        bareReadbackBack.unverifiedItems
          .filter((u) => u.blocksLiveAcceptance)
          .map((u) => u.code),
      ).toContain("BACKEND_VERSION_READBACK_SOURCE_UNVERIFIABLE");

      const bareReadbackAtt = runRound4Case(undefined, (idx, p) => {
        if (idx === 18) {
          (p.server_readback as Record<string, unknown>).source =
            "custom_readback_note";
          return true;
        }
        return false;
      });
      expect(bareReadbackAtt.passed).toBe(false);
      expect(bareReadbackAtt.liveAcceptanceEligible).toBe(false);
      expect(
        bareReadbackAtt.unverifiedItems
          .filter((u) => u.blocksLiveAcceptance)
          .map((u) => u.code),
      ).toContain("SERVER_READBACK_SOURCE_UNVERIFIABLE");

      // 2g. Positive control: valid synthetic test trip refs remain accepted
      const validOrderRef = runRound4Case();
      expect(validOrderRef.passed).toBe(true);
      expect(validOrderRef.liveAcceptanceEligible).toBe(true);
      expect(validOrderRef.canAutoRecordAcceptance).toBe(false);

      const validSynOrderRef = runRound4Case((b) => {
        const sameOrder = new Set<LifecycleScenarioName>([
          "order_accept_trip_navigation",
          "proof_photo_capture_and_readback",
          "foreground_background_lockscreen",
          "weak_network_offline_recovery",
          "process_kill_and_reopen",
          "device_reboot_recovery",
        ]);
        for (const s of b.scenarios) {
          if (s.platform === "ANDROID" && sameOrder.has(s.scenario)) {
            const oldRef = s.synthetic_task_event_ref;
            s.synthetic_task_event_ref = "SYNTHETIC-ORDER-AND-001";
            s.observed_client = s.observed_client.replaceAll(
              oldRef,
              "SYNTHETIC-ORDER-AND-001",
            );
            s.observed_server_or_recipient =
              s.observed_server_or_recipient.replaceAll(
                oldRef,
                "SYNTHETIC-ORDER-AND-001",
              );
          }
        }
      });
      expect(validSynOrderRef.passed).toBe(true);
      expect(validSynOrderRef.liveAcceptanceEligible).toBe(true);
      expect(validSynOrderRef.canAutoRecordAcceptance).toBe(false);
    });

    it("rejects rejected/pending_acceptance order readbacks and contradicting attachment observed_client while keeping accepted order positives", () => {
      // 3a. JSON rejected order in scenarios[4].observed_server_or_recipient
      const rejectedOrder = runRound4Case((b) => {
        b.scenarios[4]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-AND-001",
          status: "rejected",
          acceptedAt: null,
        });
      });
      expect(rejectedOrder.passed).toBe(false);
      expect(rejectedOrder.liveAcceptanceEligible).toBe(false);
      expect(rejectedOrder.canAutoRecordAcceptance).toBe(false);

      // 3b. JSON pending_acceptance order in scenarios[4].observed_server_or_recipient
      const pendingOrder = runRound4Case((b) => {
        b.scenarios[4]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-AND-001",
          status: "pending_acceptance",
          acceptedAt: null,
        });
      });
      expect(pendingOrder.passed).toBe(false);
      expect(pendingOrder.liveAcceptanceEligible).toBe(false);
      expect(pendingOrder.canAutoRecordAcceptance).toBe(false);

      // 3c. Attachment [16].observed_client = "Push not received"
      const pushNegAtt = runRound4Case(undefined, (idx, p) => {
        if (idx === 16) {
          p.observed_client = "Push not received";
          return true;
        }
        return false;
      });
      expect(pushNegAtt.passed).toBe(false);
      expect(pushNegAtt.liveAcceptanceEligible).toBe(false);
      expect(pushNegAtt.canAutoRecordAcceptance).toBe(false);
      expect(pushNegAtt.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 3d. Structured navigation_detail acceptance gate & order_accept attachment status
      const navFlagFalse = runRound4Case((b) => {
        b.scenarios[4]!.navigation_detail!.order_accepted_observed = false;
      });
      expect(navFlagFalse.passed).toBe(false);
      expect(navFlagFalse.errors.map((e) => e.code)).toContain(
        "ORDER_ACCEPTANCE_NOT_PROVEN",
      );

      for (const nonAcceptedStatus of ["rejected", "pending_acceptance"]) {
        const res = runRound4Case((b) => {
          b.scenarios[4]!.navigation_detail!.accepted_task_status =
            nonAcceptedStatus;
        });
        expect(res.passed).toBe(false);
        expect(res.errors.map((e) => e.code)).toContain(
          "ORDER_ACCEPTANCE_NOT_PROVEN",
        );
      }

      const genericConfirmedAtt = runRound4Case(undefined, (idx, p) => {
        if (idx === 4) {
          (p.server_readback as Record<string, unknown>).status = "confirmed";
          return true;
        }
        return false;
      });
      expect(genericConfirmedAtt.passed).toBe(false);
      expect(genericConfirmedAtt.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 3e. Positive control: JSON accepted order with valid acceptedAt passes
      const acceptedOrder = runRound4Case((b) => {
        b.scenarios[4]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-AND-001",
          status: "accepted",
          acceptedAt: "2026-12-13T10:12:10Z",
        });
      });
      expect(acceptedOrder.passed).toBe(true);
      expect(acceptedOrder.liveAcceptanceEligible).toBe(true);
      expect(acceptedOrder.canAutoRecordAcceptance).toBe(false);
      expect(acceptedOrder.errors).toEqual([]);
    });

    it("rejects SOS post-recovery settlement failure, sub-ms early readback, and incomplete weak-network recovery while keeping valid positives", () => {
      // 4a. SOS Chinese settlement failure & English unreceived
      const zhSettleFail = runRound4Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient =
          "離線時接收端未收到，恢復網路後接收端已簽收，結清失敗";
      });
      expect(zhSettleFail.passed).toBe(false);
      expect(zhSettleFail.liveAcceptanceEligible).toBe(false);
      expect(zhSettleFail.errors.map((e) => e.code)).toContain(
        "MISSING_OR_NEGATIVE_READBACK_TEXT",
      );

      const enUnreceived = runRound4Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient =
          "Not received while offline, after recovery still unreceived";
      });
      expect(enUnreceived.passed).toBe(false);
      expect(enUnreceived.liveAcceptanceEligible).toBe(false);
      expect(enUnreceived.errors.map((e) => e.code)).toContain(
        "MISSING_OR_NEGATIVE_READBACK_TEXT",
      );

      // 4b. Sub-ms early SOS readback (.000100Z < settled .000900Z) fails
      const subMsEarly = runRound4Case(
        (b) => {
          b.scenarios[18]!.sos_detail!.recipient_settled_at_utc =
            "2026-12-13T10:19:40.000900Z";
        },
        (idx, p) => {
          if (idx === 18) {
            (p.server_readback as Record<string, unknown>).observed_at_utc =
              "2026-12-13T10:19:40.000100Z";
            return true;
          }
          return false;
        },
      );
      expect(subMsEarly.passed).toBe(false);
      expect(subMsEarly.liveAcceptanceEligible).toBe(false);
      expect(subMsEarly.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 4c. Equal-microsecond SOS readback (.000900Z == settled .000900Z) passes
      const subMsEqual = runRound4Case(
        (b) => {
          b.scenarios[18]!.sos_detail!.recipient_settled_at_utc =
            "2026-12-13T10:19:40.000900Z";
        },
        (idx, p) => {
          if (idx === 18) {
            (p.server_readback as Record<string, unknown>).observed_at_utc =
              "2026-12-13T10:19:40.000900Z";
            return true;
          }
          return false;
        },
      );
      expect(subMsEqual.passed).toBe(true);
      expect(subMsEqual.liveAcceptanceEligible).toBe(true);
      expect(subMsEqual.canAutoRecordAcceptance).toBe(false);

      // 4d. Incomplete weak-network states rejected
      for (const badState of [
        "offline_recovering",
        "weak_network_recovery_not_started",
      ]) {
        const res = runRound4Case((b) => {
          b.scenarios[10]!.lifecycle_detail!.network_state = badState;
        });
        expect(res.passed).toBe(false);
        expect(res.liveAcceptanceEligible).toBe(false);
        expect(res.errors.map((e) => e.code)).toContain(
          "INVALID_OFFLINE_NETWORK_STATE",
        );
      }

      // 4e. Positive controls: staged English SOS & completed recovery states pass
      const enPositive = runRound4Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient =
          "Not received while offline, after recovery received, acked, and settled";
      });
      expect(enPositive.passed).toBe(true);
      expect(enPositive.liveAcceptanceEligible).toBe(true);
      expect(enPositive.canAutoRecordAcceptance).toBe(false);

      const completedRecovery = runRound4Case((b) => {
        b.scenarios[10]!.lifecycle_detail!.network_state =
          "weak_network_recovery_completed";
      });
      expect(completedRecovery.passed).toBe(true);
      expect(completedRecovery.liveAcceptanceEligible).toBe(true);
      expect(completedRecovery.canAutoRecordAcceptance).toBe(false);
    });

    it("rejects internal build receipt inspection contradictions across Android manifest/signature_schemes and iOS info_plist/profile_consistency while keeping consistent receipts valid", () => {
      // 5a. Android manifest.version_code mismatch
      const badManifest = runRound4Case((b) => {
        b.buildReceipt!.builds![0]!.artifactReadback!.inspection!.manifest = {
          package: EXPECTED_DRIVER_APP.appIdentifier,
          version_name: "0.1.0",
          version_code: "2",
        };
      });
      expect(badManifest.passed).toBe(false);
      expect(badManifest.liveAcceptanceEligible).toBe(false);
      expect(badManifest.errors.map((e) => e.code)).toContain(
        "ARTIFACT_INSPECTION_METADATA_MISMATCH",
      );

      // 5b. Android signature_schemes verified=false
      const badSigSchemes = runRound4Case((b) => {
        b.buildReceipt!.builds![0]!.artifactReadback!.inspection!.signature_schemes =
          [{ version: 2, verified: false }];
      });
      expect(badSigSchemes.passed).toBe(false);
      expect(badSigSchemes.liveAcceptanceEligible).toBe(false);
      expect(badSigSchemes.errors.map((e) => e.code)).toContain(
        "ARTIFACT_SIGNATURE_NOT_VERIFIED",
      );

      // 5c. iOS info_plist.CFBundleShortVersionString mismatch
      const badInfoPlist = runRound4Case((b) => {
        b.buildReceipt!.builds![1]!.artifactReadback!.inspection!.info_plist = {
          CFBundleShortVersionString: "9.9.9",
        };
      });
      expect(badInfoPlist.passed).toBe(false);
      expect(badInfoPlist.liveAcceptanceEligible).toBe(false);
      expect(badInfoPlist.errors.map((e) => e.code)).toContain(
        "ARTIFACT_INSPECTION_METADATA_MISMATCH",
      );

      // 5d. iOS profile_consistency.verified_signer_matches_profile=false
      const badProfileCons = runRound4Case((b) => {
        b.buildReceipt!.builds![1]!.artifactReadback!.inspection!.profile_consistency =
          {
            verified_signer_matches_profile: false,
          };
      });
      expect(badProfileCons.passed).toBe(false);
      expect(badProfileCons.liveAcceptanceEligible).toBe(false);
      expect(badProfileCons.errors.map((e) => e.code)).toContain(
        "ARTIFACT_SIGNATURE_NOT_VERIFIED",
      );

      // 5e. Positive control: consistent raw inspection fields pass
      const validInspection = runRound4Case((b) => {
        const andInsp =
          b.buildReceipt!.builds![0]!.artifactReadback!.inspection!;
        andInsp.manifest = {
          package: EXPECTED_DRIVER_APP.appIdentifier,
          version_name: EXPECTED_DRIVER_APP.appVersion,
          version_code: EXPECTED_DRIVER_APP.androidVersionCode,
        };
        andInsp.signature_schemes = [
          {
            version: 2,
            verified: true,
            signers: [
              {
                content_digest_verified: true,
                public_key_matches_certificate: true,
              },
            ],
          },
        ];

        const iosInsp =
          b.buildReceipt!.builds![1]!.artifactReadback!.inspection!;
        iosInsp.info_plist = {
          CFBundleIdentifier: EXPECTED_DRIVER_APP.appIdentifier,
          CFBundleShortVersionString: EXPECTED_DRIVER_APP.appVersion,
          CFBundleVersion: EXPECTED_DRIVER_APP.iosBuildNumber,
        };
        iosInsp.profile_consistency = {
          verified_signer_matches_profile: true,
          verified_cms_signers_matching_profile_sha256: ["a".repeat(64)],
          signed_entitlement_values_match_profile: {
            "aps-environment": true,
          },
          aps_entitlement_present_in_executable: true,
        };
      });
      expect(validInspection.passed).toBe(true);
      expect(validInspection.liveAcceptanceEligible).toBe(true);
      expect(validInspection.canAutoRecordAcceptance).toBe(false);
      expect(validInspection.errors).toEqual([]);
    });
  });

  describe("round-5 hardening (Codex findings on acc2012628)", () => {
    const runRound5Case = (
      mutatePre?: (bundle: DriverLiveEvidenceBundleInput) => void,
      mutateAttachment?: (
        index: number,
        payload: Record<string, unknown>,
      ) => boolean,
    ) => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r5-"),
      );
      try {
        const bundle = makeValidBundle();
        mutatePre?.(bundle);
        const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
          bundle,
          tmpDir,
        );
        if (mutateAttachment) {
          let changed = false;
          for (let i = 0; i < bundle.scenarios.length; i += 1) {
            const scenario = bundle.scenarios[i]!;
            const fullPath = path.join(
              evidenceRoot,
              scenario.redacted_evidence_path,
            );
            const payload = JSON.parse(
              fs.readFileSync(fullPath, "utf8"),
            ) as Record<string, unknown>;
            if (mutateAttachment(i, payload)) {
              const raw = JSON.stringify(payload);
              fs.writeFileSync(fullPath, raw, "utf8");
              scenario.redacted_evidence_sha256 = sha256Hex(raw);
              changed = true;
            }
          }
          if (changed) {
            fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
          }
        }
        return loadAndEvaluateLiveDriverEvidenceFromEnv(env);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    it("enforces formal SOS event status/id/dutyAcknowledgement and per-scenario push server_readback.status while preserving settled positive control", () => {
      // 1a. Submitted SOS event with null dutyAcknowledgement must fail
      const submittedSos = runRound5Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
          event: {
            status: "submitted",
            dutyAcknowledgement: {
              acknowledgedAt: null,
              acknowledgedByActorId: null,
            },
          },
        });
      });
      expect(submittedSos.passed).toBe(false);
      expect(submittedSos.liveAcceptanceEligible).toBe(false);
      expect(submittedSos.canAutoRecordAcceptance).toBe(false);
      expect(submittedSos.gates.background_offline_sos_evidence).toBe("fail");

      // 1b. Closed & acked SOS event with cross-platform sosEventId SOS-IOS-001 on Android [18] must fail
      const crossSosId = runRound5Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
          event: {
            sosEventId: "SOS-IOS-001",
            status: "closed",
            dutyAcknowledgement: {
              acknowledgedAt: "2026-12-13T10:19:30Z",
              acknowledgedByActorId: "DUTY-TEST-01",
            },
          },
        });
      });
      expect(crossSosId.passed).toBe(false);
      expect(crossSosId.liveAcceptanceEligible).toBe(false);
      expect(crossSosId.canAutoRecordAcceptance).toBe(false);
      expect(crossSosId.gates.background_offline_sos_evidence).toBe("fail");

      // 1c. Closed SOS event with null dutyAcknowledgement must fail
      const closedUnacked = runRound5Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
          event: {
            sosEventId: "SOS-ANDROID-001",
            status: "closed",
            dutyAcknowledgement: {
              acknowledgedAt: null,
              acknowledgedByActorId: null,
            },
          },
        });
      });
      expect(closedUnacked.passed).toBe(false);
      expect(closedUnacked.liveAcceptanceEligible).toBe(false);
      expect(closedUnacked.canAutoRecordAcceptance).toBe(false);
      expect(closedUnacked.gates.background_offline_sos_evidence).toBe("fail");

      // 1d. Push attachment [16] with proof_pending status must fail
      const pushProofPending = runRound5Case(undefined, (idx, p) => {
        if (idx === 16) {
          (p.server_readback as Record<string, unknown>).status =
            "proof_pending";
          return true;
        }
        return false;
      });
      expect(pushProofPending.passed).toBe(false);
      expect(pushProofPending.liveAcceptanceEligible).toBe(false);
      expect(pushProofPending.canAutoRecordAcceptance).toBe(false);
      expect(pushProofPending.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 1e. Positive control: matching closed SOS event with dutyAcknowledgement passes
      const settledSos = runRound5Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
          event: {
            sosEventId: "SOS-ANDROID-001",
            status: "closed",
            dutyAcknowledgement: {
              acknowledgedAt: "2026-12-13T10:19:30Z",
              acknowledgedByActorId: "DUTY-TEST-01",
            },
          },
        });
      });
      expect(settledSos.passed).toBe(true);
      expect(settledSos.liveAcceptanceEligible).toBe(true);
      expect(settledSos.canAutoRecordAcceptance).toBe(false);
      expect(settledSos.errors).toEqual([]);
    });

    it("enforces same-order proof photos, recovery order correlation, acceptance chronology, and offline-then-recovered ordering", () => {
      // 2a. Proof [6] with proof: null must fail
      const nullProof = runRound5Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          proof: null,
        });
      });
      expect(nullProof.passed).toBe(false);
      expect(nullProof.liveAcceptanceEligible).toBe(false);
      expect(nullProof.canAutoRecordAcceptance).toBe(false);

      // 2b. Proof [6] with proof: { photos: [] } must fail
      const emptyPhotos = runRound5Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          proof: { photos: [] },
        });
      });
      expect(emptyPhotos.passed).toBe(false);
      expect(emptyPhotos.liveAcceptanceEligible).toBe(false);
      expect(emptyPhotos.canAutoRecordAcceptance).toBe(false);

      // 2c. Proof [6] with non-empty photos but cross-platform orderId TEST-ORDER-IOS-001 must fail
      const wrongProofOrder = runRound5Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-IOS-001",
          status: "completed",
          proof: { photos: ["TEST-PHOTO-01"] },
        });
      });
      expect(wrongProofOrder.passed).toBe(false);
      expect(wrongProofOrder.liveAcceptanceEligible).toBe(false);
      expect(wrongProofOrder.canAutoRecordAcceptance).toBe(false);

      // 2d. Weak-network recovery [10] referencing iOS orderId must fail
      const wrongWeakOrder = runRound5Case((b) => {
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-IOS-001",
          status: "on_trip",
        });
      });
      expect(wrongWeakOrder.passed).toBe(false);
      expect(wrongWeakOrder.liveAcceptanceEligible).toBe(false);
      expect(wrongWeakOrder.canAutoRecordAcceptance).toBe(false);

      // 2e. Device reboot recovery [14] referencing iOS orderId must fail
      const wrongRebootOrder = runRound5Case((b) => {
        b.scenarios[14]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-IOS-001",
          status: "on_trip",
        });
      });
      expect(wrongRebootOrder.passed).toBe(false);
      expect(wrongRebootOrder.liveAcceptanceEligible).toBe(false);
      expect(wrongRebootOrder.canAutoRecordAcceptance).toBe(false);

      // 2f. Proof [6] window 10:12:01-05Z preceding [4] accepted_at_utc 10:12:10Z must fail
      const earlyProof = runRound5Case((b) => {
        b.scenarios[6]!.UTC_start = "2026-12-13T10:12:01Z";
        b.scenarios[6]!.UTC_end = "2026-12-13T10:12:05Z";
      });
      expect(earlyProof.passed).toBe(false);
      expect(earlyProof.liveAcceptanceEligible).toBe(false);
      expect(earlyProof.canAutoRecordAcceptance).toBe(false);
      expect(earlyProof.errors.map((e) => e.code)).toContain(
        "INVALID_SCENARIO_CHRONOLOGY",
      );

      // 2g. Weak-network [10] reversed order "recovered_then_offline" must fail
      const reversedNetwork = runRound5Case((b) => {
        b.scenarios[10]!.lifecycle_detail!.network_state =
          "recovered_then_offline";
      });
      expect(reversedNetwork.passed).toBe(false);
      expect(reversedNetwork.liveAcceptanceEligible).toBe(false);
      expect(reversedNetwork.canAutoRecordAcceptance).toBe(false);
      expect(reversedNetwork.errors.map((e) => e.code)).toContain(
        "INVALID_OFFLINE_NETWORK_STATE",
      );

      // 2h. Positive control: matching same-order/taskId on_trip recovery before completed proof photos passes
      const sameOrderValid = runRound5Case((b) => {
        b.scenarios[10]!.UTC_start = "2026-12-13T10:13:00Z";
        b.scenarios[10]!.UTC_end = "2026-12-13T10:13:45Z";
        b.scenarios[14]!.UTC_start = "2026-12-13T10:14:00Z";
        b.scenarios[14]!.UTC_end = "2026-12-13T10:14:45Z";
        b.scenarios[6]!.UTC_start = "2026-12-13T10:17:00Z";
        b.scenarios[6]!.UTC_end = "2026-12-13T10:17:45Z";
        b.scenarios[4]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "accepted",
        });
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "on_trip",
        });
        b.scenarios[14]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "on_trip",
        });
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          proof: { photos: ["TEST-PHOTO-01"] },
        });
      });
      expect(sameOrderValid.passed).toBe(true);
      expect(sameOrderValid.liveAcceptanceEligible).toBe(true);
      expect(sameOrderValid.canAutoRecordAcceptance).toBe(false);
      expect(sameOrderValid.errors).toEqual([]);
    });

    it("rejects non-performed or doc-only readback sources and prevents unverifiedDeclarations downgrade or missing fields", () => {
      // 3a & 3b. backendVersionReadback.source = server_readback_not_performed / api_documentation_only
      for (const badSource of [
        "server_readback_not_performed",
        "api_documentation_only",
      ]) {
        const backRes = runRound5Case((b) => {
          b.versionBinding.backendVersionReadback!.source = badSource;
        });
        expect(backRes.passed).toBe(false);
        expect(backRes.liveAcceptanceEligible).toBe(false);
        expect(backRes.canAutoRecordAcceptance).toBe(false);

        // 3c & 3d. Attachment [18].server_readback.source
        const attRes = runRound5Case(undefined, (idx, p) => {
          if (idx === 18) {
            (p.server_readback as Record<string, unknown>).source = badSource;
            return true;
          }
          return false;
        });
        expect(attRes.passed).toBe(false);
        expect(attRes.liveAcceptanceEligible).toBe(false);
        expect(attRes.canAutoRecordAcceptance).toBe(false);
      }

      // 3e. unverifiedDeclarations setting blocksLiveAcceptance=false cannot downgrade mandatory gate to pass
      const downgradedDecl = runRound5Case((b) => {
        b.unverifiedDeclarations = [
          {
            code: "IOS_BACKGROUND_RECEIPT_FORMAT_UNAVAILABLE",
            gate: "background_offline_sos_evidence",
            path: "$.scenarios",
            message: "Missing signed handoff receipt format from field build.",
            blocksLiveAcceptance: false,
          },
        ];
      });
      expect(downgradedDecl.passed).toBe(false);
      expect(downgradedDecl.liveAcceptanceEligible).toBe(false);
      expect(downgradedDecl.canAutoRecordAcceptance).toBe(false);
      expect(downgradedDecl.gates.background_offline_sos_evidence).not.toBe(
        "pass",
      );
      expect(downgradedDecl.errors.map((e) => e.code)).toContain(
        "UNVERIFIED_MANDATORY_GATE_DOWNGRADE_REJECTED",
      );

      // 3f. Incomplete unverifiedDeclaration missing code/path/message must fail closed
      const missingFieldsDecl = runRound5Case((b) => {
        b.unverifiedDeclarations = [
          {
            gate: "bundle",
            blocksLiveAcceptance: false,
          } as unknown as UnverifiedDeclarationInput,
        ];
      });
      expect(missingFieldsDecl.passed).toBe(false);
      expect(missingFieldsDecl.liveAcceptanceEligible).toBe(false);
      expect(missingFieldsDecl.canAutoRecordAcceptance).toBe(false);
      expect(missingFieldsDecl.errors.map((e) => e.code)).toContain(
        "INVALID_UNVERIFIED_DECLARATION",
      );
      for (const key of ORIGINAL_REQUIRED_ACCEPTANCE_KEYS) {
        expect(missingFieldsDecl.gates[key]).toBe("fail");
      }
    });

    it("detects and redacts CJK sensitive labels and coordinates without diagnostic echo while allowing [REDACTED] in attachment notes", () => {
      const cjkSecret = "裝置註冊碼：998877";
      const cjkCoord = "緯度：25.0330，經度：121.5654。";

      // 4a. Main scenarios[2].observed_client with CJK registration code
      const mainSecret = runRound5Case((b) => {
        b.scenarios[2]!.observed_client += ` ${cjkSecret}`;
      });
      expect(mainSecret.passed).toBe(false);
      expect(mainSecret.liveAcceptanceEligible).toBe(false);
      expect(mainSecret.canAutoRecordAcceptance).toBe(false);
      expect(mainSecret.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(mainSecret.sensitiveLeaks.map((l) => l.category)).toContain(
        "labeled_device_or_auth_secret",
      );
      expect(formatEvaluationFailureSummary(mainSecret)).not.toContain(
        "998877",
      );

      // 4b. Attachment [2].note with CJK registration code
      const attSecret = runRound5Case(undefined, (idx, p) => {
        if (idx === 2) {
          p.note = cjkSecret;
          return true;
        }
        return false;
      });
      expect(attSecret.passed).toBe(false);
      expect(attSecret.liveAcceptanceEligible).toBe(false);
      expect(attSecret.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(attSecret.sensitiveLeaks.map((l) => l.category)).toContain(
        "labeled_device_or_auth_secret",
      );

      // 4c. Main scenarios[18].observed_client with CJK coordinates
      const mainCoord = runRound5Case((b) => {
        b.scenarios[18]!.observed_client += ` ${cjkCoord}`;
      });
      expect(mainCoord.passed).toBe(false);
      expect(mainCoord.liveAcceptanceEligible).toBe(false);
      expect(mainCoord.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(mainCoord.sensitiveLeaks.map((l) => l.category)).toContain(
        "raw_gps_coordinates",
      );

      // 4d. Attachment [18].note with CJK coordinates
      const attCoord = runRound5Case(undefined, (idx, p) => {
        if (idx === 18) {
          p.note = cjkCoord;
          return true;
        }
        return false;
      });
      expect(attCoord.passed).toBe(false);
      expect(attCoord.liveAcceptanceEligible).toBe(false);
      expect(attCoord.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(attCoord.sensitiveLeaks.map((l) => l.category)).toContain(
        "raw_gps_coordinates",
      );

      // 4e. Blocking unverifiedDeclarations[0].message zero-echo for both CJK strings
      for (const [sample, forbiddenTokens] of [
        [cjkSecret, ["998877"]],
        [cjkCoord, ["25.0330", "121.5654"]],
      ] as const) {
        const redacted = redactDriverEvidenceText(sample);
        for (const token of forbiddenTokens) {
          expect(redacted).not.toContain(token);
        }

        const declRes = runRound5Case((b) => {
          b.unverifiedDeclarations = [
            {
              code: "NO_PROOF",
              gate: "bundle",
              path: "$",
              message: sample,
              blocksLiveAcceptance: true,
            },
          ];
        });
        expect(declRes.passed).toBe(false);
        expect(declRes.canAutoRecordAcceptance).toBe(false);
        const summary = formatEvaluationFailureSummary(declRes);
        for (const token of forbiddenTokens) {
          expect(summary).not.toContain(token);
          for (const err of declRes.errors) {
            expect(err.message).not.toContain(token);
          }
          for (const item of declRes.unverifiedItems) {
            expect(item.message).not.toContain(token);
          }
        }
      }

      // 4f. Positive control: [REDACTED] inside attachment note & structured field must pass cleanly
      const maskedNoteRes = runRound5Case(undefined, (idx, p) => {
        if (idx === 2) {
          p.note = "registrationCode=[REDACTED] 裝置註冊碼：[REDACTED]";
          p.registrationCode = "[REDACTED]";
          return true;
        }
        if (idx === 18) {
          p.note =
            "緯度：[REDACTED_COORDINATES]，經度：[REDACTED_COORDINATES]。";
          return true;
        }
        return false;
      });
      expect(maskedNoteRes.passed).toBe(true);
      expect(maskedNoteRes.liveAcceptanceEligible).toBe(true);
      expect(maskedNoteRes.canAutoRecordAcceptance).toBe(false);
      expect(maskedNoteRes.sensitiveLeaks).toEqual([]);
      expect(maskedNoteRes.errors).toEqual([]);
    });

    it("rejects iOS simulator info_plist contradictions, disjoint CMS signer vs provisioning profile hashes, and extra/errored targetBuildIds", () => {
      // 5a. info_plist indicating iPhoneSimulator when summary isForIosSimulator=false
      const simPlist = runRound5Case((b) => {
        b.buildReceipt!.builds![1]!.artifactReadback!.inspection!.info_plist = {
          CFBundleSupportedPlatforms: ["iPhoneSimulator"],
          DTPlatformName: "iphonesimulator",
        };
      });
      expect(simPlist.passed).toBe(false);
      expect(simPlist.liveAcceptanceEligible).toBe(false);
      expect(simPlist.canAutoRecordAcceptance).toBe(false);
      expect(simPlist.gates.native_build_candidate).toBe("fail");

      // 5b. Disjoint provisioning_profile.developer_certificates_sha256 vs main_executable_cms_signature signer
      const A = "a".repeat(64);
      const B = "b".repeat(64);
      const disjointSigner = runRound5Case((b) => {
        const iosInsp =
          b.buildReceipt!.builds![1]!.artifactReadback!.inspection!;
        iosInsp.provisioning_profile = {
          device_identifiers_recorded: false,
          developer_certificates_sha256: [A],
        };
        iosInsp.main_executable_cms_signature = {
          cms_verified: true,
          exit_code: 0,
          verified_signer_certificates: [{ sha256: B }],
        };
        iosInsp.profile_consistency = {
          verified_cms_signers_matching_profile_sha256: [A],
          verified_signer_matches_profile: true,
        };
      });
      expect(disjointSigner.passed).toBe(false);
      expect(disjointSigner.liveAcceptanceEligible).toBe(false);
      expect(disjointSigner.canAutoRecordAcceptance).toBe(false);
      expect(disjointSigner.errors.map((e) => e.code)).toContain(
        "ARTIFACT_SIGNATURE_NOT_VERIFIED",
      );

      // 5c. Positive control: matching signer hash B === A & iPhoneOS info_plist passes
      const matchingSigner = runRound5Case((b) => {
        const iosInsp =
          b.buildReceipt!.builds![1]!.artifactReadback!.inspection!;
        iosInsp.info_plist = {
          CFBundleSupportedPlatforms: ["iPhoneOS"],
          DTPlatformName: "iphoneos",
        };
        iosInsp.provisioning_profile = {
          device_identifiers_recorded: false,
          developer_certificates_sha256: [A],
        };
        iosInsp.main_executable_cms_signature = {
          cms_verified: true,
          exit_code: 0,
          verified_signer_certificates: [{ sha256: A }],
        };
        iosInsp.profile_consistency = {
          verified_cms_signers_matching_profile_sha256: [A],
          verified_signer_matches_profile: true,
        };
      });
      expect(matchingSigner.passed).toBe(true);
      expect(matchingSigner.liveAcceptanceEligible).toBe(true);
      expect(matchingSigner.canAutoRecordAcceptance).toBe(false);
      expect(matchingSigner.errors).toEqual([]);

      // 5d. Appending historical ERRORED build ID to targetBuildIds must fail
      const erroredTarget = runRound5Case((b) => {
        b.buildReceipt!.downstreamCardBindings![
          ORIGINAL_TASK_ID
        ]!.targetBuildIds!.push(KNOWN_HISTORICAL_ERRORED_BUILD_IDS[0]);
      });
      expect(erroredTarget.passed).toBe(false);
      expect(erroredTarget.liveAcceptanceEligible).toBe(false);
      expect(erroredTarget.gates.native_build_candidate).toBe("fail");
      expect(erroredTarget.errors.map((e) => e.code)).toContain(
        "HISTORICAL_ERRORED_BUILD_ID_REJECTED",
      );

      // 5e. Appending an extra unknown build ID to targetBuildIds must fail
      const extraTarget = runRound5Case((b) => {
        b.buildReceipt!.downstreamCardBindings![
          ORIGINAL_TASK_ID
        ]!.targetBuildIds!.push("c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f");
      });
      expect(extraTarget.passed).toBe(false);
      expect(extraTarget.liveAcceptanceEligible).toBe(false);
      expect(extraTarget.gates.native_build_candidate).toBe("fail");
      expect(extraTarget.errors.map((e) => e.code)).toContain(
        "INVALID_DOWNSTREAM_TARGET_BUILDS",
      );
    });

    it("fails or unverifies native_build_candidate when devices are omitted or Android device is missing", () => {
      // 6a. Deleting devices array must fail native_build_candidate too
      const noDevices = runRound5Case((b) => {
        delete (b as Partial<DriverLiveEvidenceBundleInput>).devices;
      });
      expect(noDevices.passed).toBe(false);
      expect(noDevices.liveAcceptanceEligible).toBe(false);
      expect(noDevices.canAutoRecordAcceptance).toBe(false);
      expect(noDevices.gates.authorized_android_ios_devices).toBe("fail");
      expect(noDevices.gates.native_build_candidate).not.toBe("pass");
      expect(
        noDevices.errors.filter(
          (e) => e.gate === "native_build_candidate" || e.gate === "bundle",
        ).length,
      ).toBeGreaterThan(0);

      // 6b. Removing Android device must fail native_build_candidate too
      const noAndroid = runRound5Case((b) => {
        b.devices = b.devices.filter((d) => d.platform !== "ANDROID");
      });
      expect(noAndroid.passed).toBe(false);
      expect(noAndroid.liveAcceptanceEligible).toBe(false);
      expect(noAndroid.canAutoRecordAcceptance).toBe(false);
      expect(noAndroid.gates.authorized_android_ios_devices).toBe("fail");
      expect(noAndroid.gates.native_build_candidate).not.toBe("pass");
      expect(noAndroid.errors.map((e) => e.code)).toContain(
        "MISSING_INSTALLED_BUILD",
      );
    });
  });

  describe("round-6 hardening (Codex findings on da198c7b1)", () => {
    const camelToSnake = (key: string): string =>
      key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

    const deepToSnake = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map(deepToSnake);
      }
      if (value !== null && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).map(([k, v]) => [
            camelToSnake(k),
            deepToSnake(v),
          ]),
        );
      }
      return value;
    };

    const toSnakeCaseApiEnvelope = (
      data: unknown,
      requestId: string,
      timestamp: string,
    ): Record<string, unknown> => ({
      data: deepToSnake(data),
      meta: {
        request_id: requestId,
        timestamp,
      },
    });

    const runRound6Case = (
      mutatePre?: (bundle: DriverLiveEvidenceBundleInput) => void,
      mutateAttachment?: (
        index: number,
        payload: Record<string, unknown>,
      ) => boolean,
    ) => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r6-"),
      );
      try {
        const bundle = makeValidBundle();
        mutatePre?.(bundle);
        const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
          bundle,
          tmpDir,
        );
        if (mutateAttachment) {
          let changed = false;
          for (let i = 0; i < bundle.scenarios.length; i += 1) {
            const scenario = bundle.scenarios[i]!;
            const fullPath = path.join(
              evidenceRoot,
              scenario.redacted_evidence_path,
            );
            const payload = JSON.parse(
              fs.readFileSync(fullPath, "utf8"),
            ) as Record<string, unknown>;
            if (mutateAttachment(i, payload)) {
              const raw = JSON.stringify(payload);
              fs.writeFileSync(fullPath, raw, "utf8");
              scenario.redacted_evidence_sha256 = sha256Hex(raw);
              changed = true;
            }
          }
          if (changed) {
            fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
          }
        }
        return loadAndEvaluateLiveDriverEvidenceFromEnv(env);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    it("unwraps official snake_case API envelopes uniformly and rejects malformed JSON observations", () => {
      // 1a. Official API envelope on [18] with submitted SOS & null duty_acknowledgement must fail
      const wrappedSubmittedSos = runRound6Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              event: {
                sosEventId: "SOS-ANDROID-001",
                status: "submitted",
                dutyAcknowledgement: {
                  acknowledgedAt: null,
                  acknowledgedByActorId: null,
                },
              },
              timeline: [],
            },
            "REQ-TEST-01",
            "2026-12-13T10:19:45Z",
          ),
        );
      });
      expect(wrappedSubmittedSos.passed).toBe(false);
      expect(wrappedSubmittedSos.liveAcceptanceEligible).toBe(false);
      expect(wrappedSubmittedSos.canAutoRecordAcceptance).toBe(false);
      expect(wrappedSubmittedSos.gates.background_offline_sos_evidence).toBe(
        "fail",
      );

      // 1b. Official API envelope on [10] with cross-platform order_id TEST-ORDER-IOS-001 must fail
      const wrappedCrossOrder = runRound6Case((b) => {
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              orderId: "TEST-ORDER-IOS-001",
              status: "on_trip",
            },
            "REQ-TEST-02",
            "2026-12-13T10:15:30Z",
          ),
        );
      });
      expect(wrappedCrossOrder.passed).toBe(false);
      expect(wrappedCrossOrder.liveAcceptanceEligible).toBe(false);
      expect(wrappedCrossOrder.canAutoRecordAcceptance).toBe(false);
      expect(wrappedCrossOrder.gates.background_offline_sos_evidence).toBe(
        "fail",
      );

      // 1c. Malformed JSON with trailing comma on [6] must fail (never treated as valid prose)
      const malformedProofJson = runRound6Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient =
          '{"orderId":"TEST-ORDER-AND-001","status":"completed","proof":null,}';
      });
      expect(malformedProofJson.passed).toBe(false);
      expect(malformedProofJson.liveAcceptanceEligible).toBe(false);
      expect(malformedProofJson.canAutoRecordAcceptance).toBe(false);
      expect(malformedProofJson.gates.background_offline_sos_evidence).toBe(
        "fail",
      );

      // 1d. Wrapped data with proof: null on [6] must fail
      const wrappedNullProof = runRound6Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          data: {
            order_id: "TEST-ORDER-AND-001",
            status: "completed",
            proof: null,
          },
        });
      });
      expect(wrappedNullProof.passed).toBe(false);
      expect(wrappedNullProof.liveAcceptanceEligible).toBe(false);
      expect(wrappedNullProof.canAutoRecordAcceptance).toBe(false);

      // 1e. Positive control: official snake_case API envelope on [6] with non-empty proof.photos passes
      const wrappedValidProof = runRound6Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              orderId: "TEST-ORDER-AND-001",
              status: "completed",
              proof: { photos: ["TEST-PHOTO-AND-01"] },
            },
            "REQ-TEST-03",
            "2026-12-13T10:13:40Z",
          ),
        );
      });
      expect(wrappedValidProof.passed).toBe(true);
      expect(wrappedValidProof.liveAcceptanceEligible).toBe(true);
      expect(wrappedValidProof.canAutoRecordAcceptance).toBe(false);
      expect(wrappedValidProof.errors).toEqual([]);

      // 1f. Positive control: official snake_case API envelope on [18] with closed SOS + valid timeline passes
      const wrappedValidSos = runRound6Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              event: {
                sosEventId: "SOS-ANDROID-001",
                status: "closed",
                offlineAtTrigger: true,
                originalTriggeredAt: "2026-12-13T10:19:05Z",
                serverReceivedAt: "2026-12-13T10:19:20Z",
                dutyAcknowledgement: {
                  acknowledgedAt: "2026-12-13T10:19:30Z",
                  acknowledgedByActorId: "DUTY-TEST-01",
                },
                updatedAt: "2026-12-13T10:19:40Z",
              },
              timeline: [
                {
                  timelineId: "TL-AND-R6-001",
                  sosEventId: "SOS-ANDROID-001",
                  eventType: "duty_acknowledged",
                  actorType: "ops",
                  actorId: "DUTY-TEST-01",
                  occurredAt: "2026-12-13T10:19:30Z",
                  recordedAt: "2026-12-13T10:19:30Z",
                  payload: {},
                },
                {
                  timelineId: "TL-AND-R6-002",
                  sosEventId: "SOS-ANDROID-001",
                  eventType: "closed",
                  actorType: "system",
                  actorId: "system.incident-sync",
                  occurredAt: "2026-12-13T10:19:40Z",
                  recordedAt: "2026-12-13T10:19:40Z",
                  payload: { incidentStatus: "closed" },
                },
              ],
            },
            "REQ-TEST-04",
            "2026-12-13T10:19:45Z",
          ),
        );
      });
      expect(wrappedValidSos.passed).toBe(true);
      expect(wrappedValidSos.liveAcceptanceEligible).toBe(true);
      expect(wrappedValidSos.canAutoRecordAcceptance).toBe(false);
      expect(wrappedValidSos.errors).toEqual([]);
    });

    it("enforces SOS offline/ingest/ack chronology and post_test_cleanup backend device binding revocation", () => {
      // 2a. SOS event dutyAcknowledgement.acknowledgedAt on previous day (2026-12-12) must fail
      const earlyAckSos = runRound6Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
          event: {
            sosEventId: "SOS-ANDROID-001",
            status: "closed",
            dutyAcknowledgement: {
              acknowledgedAt: "2026-12-12T10:19:30Z",
              acknowledgedByActorId: "DUTY-TEST-01",
            },
          },
        });
      });
      expect(earlyAckSos.passed).toBe(false);
      expect(earlyAckSos.liveAcceptanceEligible).toBe(false);
      expect(earlyAckSos.canAutoRecordAcceptance).toBe(false);

      // 2b. SOS event with offlineAtTrigger = false must fail
      const nonOfflineSos = runRound6Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
          event: {
            sosEventId: "SOS-ANDROID-001",
            status: "closed",
            offlineAtTrigger: false,
            serverReceivedAt: "2026-12-13T10:19:20Z",
            dutyAcknowledgement: {
              acknowledgedAt: "2026-12-13T10:19:30Z",
              acknowledgedByActorId: "DUTY-TEST-01",
            },
          },
        });
      });
      expect(nonOfflineSos.passed).toBe(false);
      expect(nonOfflineSos.liveAcceptanceEligible).toBe(false);
      expect(nonOfflineSos.canAutoRecordAcceptance).toBe(false);

      // 2c. SOS event with serverReceivedAt = null must fail
      const nullServerReceivedSos = runRound6Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
          event: {
            sosEventId: "SOS-ANDROID-001",
            status: "closed",
            offlineAtTrigger: true,
            serverReceivedAt: null,
            dutyAcknowledgement: {
              acknowledgedAt: "2026-12-13T10:19:30Z",
              acknowledgedByActorId: "DUTY-TEST-01",
            },
          },
        });
      });
      expect(nullServerReceivedSos.passed).toBe(false);
      expect(nullServerReceivedSos.liveAcceptanceEligible).toBe(false);
      expect(nullServerReceivedSos.canAutoRecordAcceptance).toBe(false);

      // 2d. SOS event with serverReceivedAt before emitted_at_utc must fail
      const earlyServerReceivedSos = runRound6Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
          event: {
            sosEventId: "SOS-ANDROID-001",
            status: "closed",
            offlineAtTrigger: true,
            serverReceivedAt: "2026-12-13T10:19:01Z",
            dutyAcknowledgement: {
              acknowledgedAt: "2026-12-13T10:19:30Z",
              acknowledgedByActorId: "DUTY-TEST-01",
            },
          },
        });
      });
      expect(earlyServerReceivedSos.passed).toBe(false);
      expect(earlyServerReceivedSos.liveAcceptanceEligible).toBe(false);
      expect(earlyServerReceivedSos.canAutoRecordAcceptance).toBe(false);

      // 2e. post_test_cleanup [20] readback showing active non-revoked binding must fail
      const activeBinding = runRound6Case((b) => {
        b.scenarios[20]!.observed_server_or_recipient = JSON.stringify({
          bindingId: "TEST-BIND-01",
          status: "active",
          revokedAt: null,
        });
      });
      expect(activeBinding.passed).toBe(false);
      expect(activeBinding.liveAcceptanceEligible).toBe(false);
      expect(activeBinding.canAutoRecordAcceptance).toBe(false);
      expect(activeBinding.gates.background_offline_sos_evidence).toBe("fail");

      // 2f. post_test_cleanup [20] wrapped snake_case active binding must also fail
      const wrappedActiveBinding = runRound6Case((b) => {
        b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              bindingId: "TEST-BIND-01",
              status: "active",
              revokedAt: null,
            },
            "REQ-CLEAN-01",
            "2026-12-13T10:20:30Z",
          ),
        );
      });
      expect(wrappedActiveBinding.passed).toBe(false);
      expect(wrappedActiveBinding.liveAcceptanceEligible).toBe(false);
      expect(wrappedActiveBinding.canAutoRecordAcceptance).toBe(false);

      // 2g. post_test_cleanup [20] status="revoked" with null or early revokedAt must fail
      const nullRevokedAt = runRound6Case((b) => {
        b.scenarios[20]!.observed_server_or_recipient = JSON.stringify({
          bindingId: "TEST-BIND-01",
          status: "revoked",
          revokedAt: null,
        });
      });
      expect(nullRevokedAt.passed).toBe(false);
      expect(nullRevokedAt.liveAcceptanceEligible).toBe(false);

      const earlyRevokedAt = runRound6Case((b) => {
        b.scenarios[20]!.observed_server_or_recipient = JSON.stringify({
          bindingId: "TEST-BIND-01",
          status: "revoked",
          revokedAt: "2026-12-12T10:20:30Z",
        });
      });
      expect(earlyRevokedAt.passed).toBe(false);
      expect(earlyRevokedAt.liveAcceptanceEligible).toBe(false);

      // 2h. Positive controls: revoked binding in camelCase and wrapped snake_case both pass
      const revokedBindingCamel = runRound6Case((b) => {
        b.scenarios[20]!.observed_server_or_recipient = JSON.stringify({
          bindingId: "TEST-BIND-AND-01",
          status: "revoked",
          revokedAt: "2026-12-13T10:20:30Z",
        });
      });
      expect(revokedBindingCamel.passed).toBe(true);
      expect(revokedBindingCamel.liveAcceptanceEligible).toBe(true);
      expect(revokedBindingCamel.canAutoRecordAcceptance).toBe(false);
      expect(revokedBindingCamel.errors).toEqual([]);

      const revokedBindingSnake = runRound6Case((b) => {
        b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              bindingId: "TEST-BIND-AND-01",
              status: "revoked",
              revokedAt: "2026-12-13T10:20:30Z",
            },
            "REQ-CLEAN-02",
            "2026-12-13T10:20:30Z",
          ),
        );
      });
      expect(revokedBindingSnake.passed).toBe(true);
      expect(revokedBindingSnake.liveAcceptanceEligible).toBe(true);
      expect(revokedBindingSnake.canAutoRecordAcceptance).toBe(false);
      expect(revokedBindingSnake.errors).toEqual([]);
    });

    it("rejects cross-platform proof photo reuse, client/server photo mismatch, and non-terminal completed->on_trip regression", () => {
      // 3a. Cross-platform proof photo name reuse across Android [6] and iOS [7]
      const sharedPhotoName = runRound6Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          proof: { photos: ["TEST-PHOTO-01"] },
        });
        b.scenarios[7]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-IOS-001",
          status: "completed",
          proof: { photos: ["TEST-PHOTO-01"] },
        });
      });
      expect(sharedPhotoName.passed).toBe(false);
      expect(sharedPhotoName.liveAcceptanceEligible).toBe(false);
      expect(sharedPhotoName.canAutoRecordAcceptance).toBe(false);
      expect(sharedPhotoName.errors.map((e) => e.code)).toContain(
        "CROSS_PLATFORM_PROOF_PHOTO_REUSE",
      );

      // 3b. Cross-platform proof photo SHA256 reuse even with distinct filenames
      const sharedPhotoSha = sha256Hex("shared-proof-photo-bytes");
      const sharedPhotoHashRes = runRound6Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          proof: {
            photos: ["TEST-PHOTO-AND-01"],
            photoSha256: sharedPhotoSha,
          },
        });
        b.scenarios[7]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-IOS-001",
          status: "completed",
          proof: {
            photos: ["TEST-PHOTO-IOS-01"],
            photoSha256: sharedPhotoSha,
          },
        });
      });
      expect(sharedPhotoHashRes.passed).toBe(false);
      expect(sharedPhotoHashRes.liveAcceptanceEligible).toBe(false);
      expect(sharedPhotoHashRes.errors.map((e) => e.code)).toContain(
        "CROSS_PLATFORM_PROOF_PHOTO_REUSE",
      );

      // 3c. Client/server proof photo mismatch on [6]
      const clientServerMismatch = runRound6Case((b) => {
        b.scenarios[6]!.observed_client = JSON.stringify({
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          proof: { photos: ["TEST-PHOTO-02"] },
        });
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          proof: { photos: ["TEST-PHOTO-01"] },
        });
      });
      expect(clientServerMismatch.passed).toBe(false);
      expect(clientServerMismatch.liveAcceptanceEligible).toBe(false);
      expect(clientServerMismatch.errors.map((e) => e.code)).toContain(
        "PROOF_PHOTO_CLIENT_SERVER_MISMATCH",
      );

      // 3d. Terminal completed [6] at 10:13 followed by on_trip [10]/[14] at 10:15/10:17 on same taskId must fail
      const completedToOnTrip = runRound6Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          proof: { photos: ["TEST-PHOTO-AND-01"] },
        });
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "on_trip",
        });
        b.scenarios[14]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "on_trip",
        });
      });
      expect(completedToOnTrip.passed).toBe(false);
      expect(completedToOnTrip.liveAcceptanceEligible).toBe(false);
      expect(completedToOnTrip.errors.map((e) => e.code)).toContain(
        "INVALID_TASK_STATUS_TRANSITION",
      );

      // 3e. Inconsistent taskId across same-platform same-order scenarios must fail
      const inconsistentTaskId = runRound6Case((b) => {
        b.scenarios[4]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "accepted",
        });
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-999",
          orderId: "TEST-ORDER-AND-001",
          status: "on_trip",
        });
      });
      expect(inconsistentTaskId.passed).toBe(false);
      expect(inconsistentTaskId.liveAcceptanceEligible).toBe(false);
      expect(inconsistentTaskId.errors.map((e) => e.code)).toContain(
        "INCONSISTENT_PLATFORM_TASK_ID",
      );

      // 3f. Positive control: distinct platform photos & hashes with matching client/server + legal completed->completed recovery
      const distinctPhotosAndCompletedRecovery = runRound6Case((b) => {
        const androidSha = sha256Hex("android-proof-photo");
        const iosSha = sha256Hex("ios-proof-photo");
        b.scenarios[4]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "accepted",
        });
        b.scenarios[6]!.observed_client = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          updatedAt: "2026-12-13T10:13:35Z",
          proof: { photos: ["TEST-PHOTO-AND-01"], photoSha256: androidSha },
        });
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          updatedAt: "2026-12-13T10:13:40Z",
          proof: { photos: ["TEST-PHOTO-AND-01"], photoSha256: androidSha },
        });
        b.scenarios[7]!.observed_client = JSON.stringify({
          taskId: "TASK-IOS-001",
          orderId: "TEST-ORDER-IOS-001",
          status: "completed",
          updatedAt: "2026-12-13T10:28:35Z",
          proof: { photos: ["TEST-PHOTO-IOS-01"], photoSha256: iosSha },
        });
        b.scenarios[7]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-IOS-001",
          orderId: "TEST-ORDER-IOS-001",
          status: "completed",
          updatedAt: "2026-12-13T10:28:40Z",
          proof: { photos: ["TEST-PHOTO-IOS-01"], photoSha256: iosSha },
        });
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
        });
        b.scenarios[14]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
        });
      });
      expect(distinctPhotosAndCompletedRecovery.passed).toBe(true);
      expect(distinctPhotosAndCompletedRecovery.liveAcceptanceEligible).toBe(
        true,
      );
      expect(distinctPhotosAndCompletedRecovery.canAutoRecordAcceptance).toBe(
        false,
      );
      expect(distinctPhotosAndCompletedRecovery.errors).toEqual([]);

      // 3g. Positive control: chronological on_trip (10:13/10:14) before completed (10:17) passes
      const onTripBeforeCompleted = runRound6Case((b) => {
        b.scenarios[10]!.UTC_start = "2026-12-13T10:13:00Z";
        b.scenarios[10]!.UTC_end = "2026-12-13T10:13:45Z";
        b.scenarios[14]!.UTC_start = "2026-12-13T10:14:00Z";
        b.scenarios[14]!.UTC_end = "2026-12-13T10:14:45Z";
        b.scenarios[6]!.UTC_start = "2026-12-13T10:17:00Z";
        b.scenarios[6]!.UTC_end = "2026-12-13T10:17:45Z";
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "on_trip",
        });
        b.scenarios[14]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "on_trip",
        });
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          proof: { photos: ["TEST-PHOTO-AND-01"] },
        });
      });
      expect(onTripBeforeCompleted.passed).toBe(true);
      expect(onTripBeforeCompleted.liveAcceptanceEligible).toBe(true);
      expect(onTripBeforeCompleted.canAutoRecordAcceptance).toBe(false);
      expect(onTripBeforeCompleted.errors).toEqual([]);
    });

    it("inspects parsed JSON synthetic/origin flags, rejects synthetic observation strings and unstarted sources, and enforces readback source allowlists", () => {
      const validSosEvent = {
        sosEventId: "SOS-ANDROID-001",
        status: "closed",
        dutyAcknowledgement: {
          acknowledgedAt: "2026-12-13T10:19:30Z",
          acknowledgedByActorId: "DUTY-TEST-01",
        },
      };

      // 4a. Sibling synthetic/origin flags inside JSON string on [18].observed_server_or_recipient
      for (const extraFields of [
        { isSynthetic: true },
        { is_synthetic: true },
        { offlineSimulation: true },
        { evidenceOrigin: "synthetic_unit_fixture" },
      ] as const) {
        const res = runRound6Case((b) => {
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
            event: validSosEvent,
            ...extraFields,
          });
        });
        expect(res.passed).toBe(false);
        expect(res.liveAcceptanceEligible).toBe(false);
        expect(res.canAutoRecordAcceptance).toBe(false);
        expect(
          res.errors.some(
            (e) =>
              e.code === "SYNTHETIC_EVIDENCE_REJECTED" ||
              e.code === "NON_LIVE_EVIDENCE_REJECTED",
          ),
        ).toBe(true);
      }

      // 4b. All 22 scenarios[i].observed_server_or_recipient = "synthetic_unit_fixture"
      const allSyntheticObs = runRound6Case((b) => {
        for (const scenario of b.scenarios) {
          scenario.observed_server_or_recipient = "synthetic_unit_fixture";
        }
      });
      expect(allSyntheticObs.passed).toBe(false);
      expect(allSyntheticObs.liveAcceptanceEligible).toBe(false);
      expect(allSyntheticObs.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_EVIDENCE_REJECTED",
      );

      // 4c & 4d. server_readback_not_started on backendVersionReadback.source and attachment [18].server_readback.source
      const notStartedBack = runRound6Case((b) => {
        b.versionBinding.backendVersionReadback!.source =
          "server_readback_not_started";
      });
      expect(notStartedBack.passed).toBe(false);
      expect(notStartedBack.liveAcceptanceEligible).toBe(false);
      expect(notStartedBack.canAutoRecordAcceptance).toBe(false);

      const notStartedAtt = runRound6Case(undefined, (idx, p) => {
        if (idx === 18) {
          (p.server_readback as Record<string, unknown>).source =
            "server_readback_not_started";
          return true;
        }
        return false;
      });
      expect(notStartedAtt.passed).toBe(false);
      expect(notStartedAtt.liveAcceptanceEligible).toBe(false);
      expect(notStartedAtt.canAutoRecordAcceptance).toBe(false);

      // 4e. Unknown source containing server+readback keywords ("server_readback_uncontracted_v2") must block as unverifiable
      const unknownBack = runRound6Case((b) => {
        b.versionBinding.backendVersionReadback!.source =
          "server_readback_uncontracted_v2";
      });
      expect(unknownBack.passed).toBe(false);
      expect(unknownBack.liveAcceptanceEligible).toBe(false);
      expect(
        unknownBack.unverifiedItems
          .filter((u) => u.blocksLiveAcceptance)
          .map((u) => u.code),
      ).toContain("BACKEND_VERSION_READBACK_SOURCE_UNVERIFIABLE");

      const unknownAtt = runRound6Case(undefined, (idx, p) => {
        if (idx === 18) {
          (p.server_readback as Record<string, unknown>).source =
            "server_readback_uncontracted_v2";
          return true;
        }
        return false;
      });
      expect(unknownAtt.passed).toBe(false);
      expect(unknownAtt.liveAcceptanceEligible).toBe(false);
      expect(
        unknownAtt.unverifiedItems
          .filter((u) => u.blocksLiveAcceptance)
          .map((u) => u.code),
      ).toContain("SERVER_READBACK_SOURCE_UNVERIFIABLE");

      // 4f. Positive control: contracted readback sources + default cleanup prose pass
      const contractedValid = runRound6Case(
        (b) => {
          b.versionBinding.backendVersionReadback!.source =
            "cloud_run_revision_readback";
        },
        (idx, p) => {
          if (idx === 18) {
            (p.server_readback as Record<string, unknown>).source =
              "driver_sos_api_readback";
            return true;
          }
          return false;
        },
      );
      expect(contractedValid.passed).toBe(true);
      expect(contractedValid.liveAcceptanceEligible).toBe(true);
      expect(contractedValid.canAutoRecordAcceptance).toBe(false);
      expect(contractedValid.errors).toEqual([]);
    });

    it("unifies structural/text CJK secret keys, redacts full-width colon quoted secrets without diagnostic echo, and preserves [REDACTED]", () => {
      // 5a. Main bundle scenarios[16]["推播權杖"] = "offline-fixture-opaque" must fail and redactDriverEvidenceObject must mask it
      const mainPushKeyLeak = runRound6Case((b) => {
        (b.scenarios[16] as unknown as Record<string, unknown>)["推播權杖"] =
          "offline-fixture-opaque";
      });
      expect(mainPushKeyLeak.passed).toBe(false);
      expect(mainPushKeyLeak.liveAcceptanceEligible).toBe(false);
      expect(mainPushKeyLeak.canAutoRecordAcceptance).toBe(false);
      expect(mainPushKeyLeak.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(mainPushKeyLeak.sensitiveLeaks.map((l) => l.category)).toContain(
        "forbidden_key:推播權杖",
      );
      expect(
        redactDriverEvidenceObject({ 推播權杖: "offline-fixture-opaque" }),
      ).toEqual({ 推播權杖: "[REDACTED]" });

      // 5b. Full-width colon quoted secret registrationCode："998877" on main scenarios[2].note must fail
      const fullWidthQuoted = 'registrationCode："998877"';
      const mainNoteLeak = runRound6Case((b) => {
        (b.scenarios[2] as unknown as Record<string, unknown>).note =
          fullWidthQuoted;
      });
      expect(mainNoteLeak.passed).toBe(false);
      expect(mainNoteLeak.liveAcceptanceEligible).toBe(false);
      expect(mainNoteLeak.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(mainNoteLeak.sensitiveLeaks.map((l) => l.category)).toContain(
        "labeled_device_or_auth_secret",
      );

      // 5c. Blocking unverifiedDeclaration with registrationCode："998877" must never echo 998877
      expect(redactDriverEvidenceText(fullWidthQuoted)).not.toContain("998877");
      const declLeak = runRound6Case((b) => {
        b.unverifiedDeclarations = [
          {
            gate: "bundle",
            path: "$",
            code: "NO_PROOF",
            blocksLiveAcceptance: true,
            message: fullWidthQuoted,
          },
        ];
      });
      expect(declLeak.passed).toBe(false);
      expect(declLeak.canAutoRecordAcceptance).toBe(false);
      expect(formatEvaluationFailureSummary(declLeak)).not.toContain("998877");
      for (const err of declLeak.errors) {
        expect(err.message).not.toContain("998877");
      }
      for (const item of declLeak.unverifiedItems) {
        expect(item.message).not.toContain("998877");
      }

      // 5d. Positive control: [REDACTED] on both CJK structural key and full-width quoted note passes cleanly
      const redactedValid = runRound6Case(
        (b) => {
          (b.scenarios[16] as unknown as Record<string, unknown>)["推播權杖"] =
            "[REDACTED]";
          (b.scenarios[2] as unknown as Record<string, unknown>).note =
            'registrationCode："[REDACTED]"';
        },
        (idx, p) => {
          if (idx === 16) {
            p["推播權杖"] = "[REDACTED]";
            return true;
          }
          if (idx === 2) {
            p.note = 'registrationCode："[REDACTED]"';
            return true;
          }
          return false;
        },
      );
      expect(redactedValid.passed).toBe(true);
      expect(redactedValid.liveAcceptanceEligible).toBe(true);
      expect(redactedValid.canAutoRecordAcceptance).toBe(false);
      expect(redactedValid.sensitiveLeaks).toEqual([]);
      expect(redactedValid.errors).toEqual([]);
      expect(redactDriverEvidenceObject({ 推播權杖: "[REDACTED]" })).toEqual({
        推播權杖: "[REDACTED]",
      });
    });
  });

  describe("round-7 hardening (Codex findings on 448749980)", () => {
    const camelToSnake = (key: string): string =>
      key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

    const deepToSnake = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map(deepToSnake);
      }
      if (value !== null && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).map(([k, v]) => [
            camelToSnake(k),
            deepToSnake(v),
          ]),
        );
      }
      return value;
    };

    const toSnakeCaseApiEnvelope = (
      data: unknown,
      requestId: string,
      timestamp: string,
    ): Record<string, unknown> => ({
      data: deepToSnake(data),
      meta: {
        request_id: requestId,
        timestamp,
      },
    });

    const runRound7Case = (
      mutatePre?: (bundle: DriverLiveEvidenceBundleInput) => void,
      mutateAttachment?: (
        index: number,
        payload: Record<string, unknown>,
      ) => boolean,
    ) => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r7-"),
      );
      try {
        const bundle = makeValidBundle();
        mutatePre?.(bundle);
        const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
          bundle,
          tmpDir,
        );
        if (mutateAttachment) {
          let changed = false;
          for (let i = 0; i < bundle.scenarios.length; i += 1) {
            const scenario = bundle.scenarios[i]!;
            const fullPath = path.join(
              evidenceRoot,
              scenario.redacted_evidence_path,
            );
            const payload = JSON.parse(
              fs.readFileSync(fullPath, "utf8"),
            ) as Record<string, unknown>;
            if (mutateAttachment(i, payload)) {
              const raw = JSON.stringify(payload);
              fs.writeFileSync(fullPath, raw, "utf8");
              scenario.redacted_evidence_sha256 = sha256Hex(raw);
              changed = true;
            }
          }
          if (changed) {
            fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
          }
        }
        return loadAndEvaluateLiveDriverEvidenceFromEnv(env);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    it("rejects conflicting camelCase/snake_case synthetic and origin flags across main bundle, attachments, and observations", () => {
      // 1a. Attachment [18] keeps isSynthetic=false and adds is_synthetic=true -> must fail
      const attSnakeSynthetic = runRound7Case(undefined, (idx, p) => {
        if (idx === 18) {
          p.is_synthetic = true;
          return true;
        }
        return false;
      });
      expect(attSnakeSynthetic.passed).toBe(false);
      expect(attSnakeSynthetic.liveAcceptanceEligible).toBe(false);
      expect(attSnakeSynthetic.canAutoRecordAcceptance).toBe(false);
      expect(attSnakeSynthetic.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_EVIDENCE_REJECTED",
      );

      // 1b. All 22 attachments keep offlineSimulation=false and add offline_simulation=true -> must fail
      const attAllOfflineSim = runRound7Case(undefined, (_idx, p) => {
        p.offline_simulation = true;
        return true;
      });
      expect(attAllOfflineSim.passed).toBe(false);
      expect(attAllOfflineSim.liveAcceptanceEligible).toBe(false);
      expect(attAllOfflineSim.canAutoRecordAcceptance).toBe(false);
      expect(attAllOfflineSim.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_EVIDENCE_REJECTED",
      );

      // 1c. All 22 attachments keep evidenceOrigin="physical_device_live" and add evidence_origin="synthetic_unit_fixture" -> must fail
      const attAllSnakeOrigin = runRound7Case(undefined, (_idx, p) => {
        p.evidence_origin = "synthetic_unit_fixture";
        return true;
      });
      expect(attAllSnakeOrigin.passed).toBe(false);
      expect(attAllSnakeOrigin.liveAcceptanceEligible).toBe(false);
      expect(attAllSnakeOrigin.canAutoRecordAcceptance).toBe(false);
      expect(attAllSnakeOrigin.errors.map((e) => e.code)).toContain(
        "NON_LIVE_EVIDENCE_REJECTED",
      );

      // 1d. Main bundle keeps evidenceOrigin="physical_device_live" and adds evidence_origin="synthetic_unit_fixture" -> must fail
      const mainSnakeOrigin = runRound7Case((b) => {
        (b as unknown as Record<string, unknown>).evidence_origin =
          "synthetic_unit_fixture";
      });
      expect(mainSnakeOrigin.passed).toBe(false);
      expect(mainSnakeOrigin.liveAcceptanceEligible).toBe(false);
      expect(mainSnakeOrigin.canAutoRecordAcceptance).toBe(false);
      expect(mainSnakeOrigin.errors.map((e) => e.code)).toContain(
        "NON_LIVE_EVIDENCE_REJECTED",
      );

      // 1e. Observation JSON string on [18] with camelCase live/false + snake_case synthetic -> must fail
      const obsDualConflict = runRound7Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
          isSynthetic: false,
          is_synthetic: true,
          evidenceOrigin: "physical_device_live",
          evidence_origin: "synthetic_unit_fixture",
          event: {
            sosEventId: "SOS-ANDROID-001",
            status: "closed",
            dutyAcknowledgement: {
              acknowledgedAt: "2026-12-13T10:19:30Z",
              acknowledgedByActorId: "DUTY-TEST-01",
            },
          },
        });
      });
      expect(obsDualConflict.passed).toBe(false);
      expect(obsDualConflict.liveAcceptanceEligible).toBe(false);
      expect(obsDualConflict.canAutoRecordAcceptance).toBe(false);

      // 1f. Positive control: consistent dual camelCase + snake_case flags across main, attachment, and observation JSON pass
      const consistentDual = runRound7Case(
        (b) => {
          (b as unknown as Record<string, unknown>).is_synthetic = false;
          (b as unknown as Record<string, unknown>).offline_simulation = false;
          (b as unknown as Record<string, unknown>).evidence_origin =
            "physical_device_live";
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
            isSynthetic: false,
            is_synthetic: false,
            offlineSimulation: false,
            offline_simulation: false,
            evidenceOrigin: "physical_device_live",
            evidence_origin: "physical_device_live",
            event: {
              sosEventId: "SOS-ANDROID-001",
              status: "closed",
              dutyAcknowledgement: {
                acknowledgedAt: "2026-12-13T10:19:30Z",
                acknowledgedByActorId: "DUTY-TEST-01",
              },
            },
          });
        },
        (idx, p) => {
          if (idx === 18) {
            p.is_synthetic = false;
            p.offline_simulation = false;
            p.evidence_origin = "physical_device_live";
            return true;
          }
          return false;
        },
      );
      expect(consistentDual.passed).toBe(true);
      expect(consistentDual.liveAcceptanceEligible).toBe(true);
      expect(consistentDual.canAutoRecordAcceptance).toBe(false);
      expect(consistentDual.errors).toEqual([]);
    });

    it("merges attachment and observation task status transitions, completedAt bounds, and recovery proof consistency", () => {
      const androidSha = sha256Hex("android-proof-photo-r7");
      const iosSha = sha256Hex("ios-proof-photo-r7");

      // 2a. Attachment [6].server_readback.status="completed" (10:13:45Z) -> attachment [10].server_readback.status="on_trip" (10:15:45Z) must fail
      const attachmentStatusRegression = runRound7Case(undefined, (idx, p) => {
        if (idx === 6) {
          (p.server_readback as Record<string, unknown>).status = "completed";
          return true;
        }
        if (idx === 10) {
          (p.server_readback as Record<string, unknown>).status = "on_trip";
          return true;
        }
        return false;
      });
      expect(attachmentStatusRegression.passed).toBe(false);
      expect(attachmentStatusRegression.liveAcceptanceEligible).toBe(false);
      expect(attachmentStatusRegression.canAutoRecordAcceptance).toBe(false);
      expect(attachmentStatusRegression.errors.map((e) => e.code)).toContain(
        "INVALID_TASK_STATUS_TRANSITION",
      );

      // 2b. [6] completedAt="2026-12-13T10:50:00Z" later than readback (10:13:45Z) and cleanup (10:20:00Z) must fail
      const futureCompletedAt = runRound7Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          completedAt: "2026-12-13T10:50:00Z",
          proof: { photos: ["TEST-PHOTO-AND-01"], photoSha256: androidSha },
        });
      });
      expect(futureCompletedAt.passed).toBe(false);
      expect(futureCompletedAt.liveAcceptanceEligible).toBe(false);
      expect(futureCompletedAt.canAutoRecordAcceptance).toBe(false);

      // 2c. [6] completed with proof -> [10] same order/task completed with explicit proof: null must fail
      const recoveryNullProof = runRound7Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          completedAt: "2026-12-13T10:13:30Z",
          proof: { photos: ["TEST-PHOTO-AND-01"], photoSha256: androidSha },
        });
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          completedAt: "2026-12-13T10:13:30Z",
          proof: null,
        });
      });
      expect(recoveryNullProof.passed).toBe(false);
      expect(recoveryNullProof.liveAcceptanceEligible).toBe(false);
      expect(recoveryNullProof.canAutoRecordAcceptance).toBe(false);

      // 2d. [6] completed with Android photo, [7] completed with iOS photo -> [10] Android completed with [7]'s iOS photo must fail
      const recoveryWrongPhoto = runRound7Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          completedAt: "2026-12-13T10:13:30Z",
          proof: { photos: ["TEST-PHOTO-AND-01"], photoSha256: androidSha },
        });
        b.scenarios[7]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-IOS-001",
          orderId: "TEST-ORDER-IOS-001",
          status: "completed",
          completedAt: "2026-12-13T10:28:30Z",
          proof: { photos: ["TEST-PHOTO-IOS-01"], photoSha256: iosSha },
        });
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify({
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "completed",
          completedAt: "2026-12-13T10:13:30Z",
          proof: { photos: ["TEST-PHOTO-IOS-01"], photoSha256: iosSha },
        });
      });
      expect(recoveryWrongPhoto.passed).toBe(false);
      expect(recoveryWrongPhoto.liveAcceptanceEligible).toBe(false);
      expect(recoveryWrongPhoto.canAutoRecordAcceptance).toBe(false);

      // 2e. Positive control: valid completedAt (10:13:30Z), matching proof photos across [6] & [10], and completed attachments pass
      const validCompletedRecovery = runRound7Case(
        (b) => {
          b.scenarios[6]!.observed_client = JSON.stringify({
            taskId: "TASK-AND-001",
            orderId: "TEST-ORDER-AND-001",
            status: "completed",
            completedAt: "2026-12-13T10:13:30Z",
            updatedAt: "2026-12-13T10:13:35Z",
            proof: { photos: ["TEST-PHOTO-AND-01"], photoSha256: androidSha },
          });
          b.scenarios[6]!.observed_server_or_recipient = JSON.stringify({
            taskId: "TASK-AND-001",
            orderId: "TEST-ORDER-AND-001",
            status: "completed",
            completedAt: "2026-12-13T10:13:30Z",
            updatedAt: "2026-12-13T10:13:40Z",
            proof: { photos: ["TEST-PHOTO-AND-01"], photoSha256: androidSha },
          });
          b.scenarios[7]!.observed_server_or_recipient = JSON.stringify({
            taskId: "TASK-IOS-001",
            orderId: "TEST-ORDER-IOS-001",
            status: "completed",
            completedAt: "2026-12-13T10:28:30Z",
            proof: { photos: ["TEST-PHOTO-IOS-01"], photoSha256: iosSha },
          });
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify({
            taskId: "TASK-AND-001",
            orderId: "TEST-ORDER-AND-001",
            status: "completed",
            completedAt: "2026-12-13T10:13:30Z",
            proof: { photos: ["TEST-PHOTO-AND-01"], photoSha256: androidSha },
          });
        },
        (idx, p) => {
          if (idx === 6 || idx === 10) {
            (p.server_readback as Record<string, unknown>).status = "completed";
            return true;
          }
          return false;
        },
      );
      expect(validCompletedRecovery.passed).toBe(true);
      expect(validCompletedRecovery.liveAcceptanceEligible).toBe(true);
      expect(validCompletedRecovery.canAutoRecordAcceptance).toBe(false);
      expect(validCompletedRecovery.errors).toEqual([]);
    });

    it("accepts official driver device revoke response without status and correlates login/cleanup binding identifiers", () => {
      const loginPayload = {
        bindingId: "TEST-BIND-AND-01",
        deviceId: "driver-android-01",
        driverId: "TEST-DRIVER-01",
        issuedAt: "2026-12-13T10:11:25Z",
      };

      // 3a. Positive control: official POST /auth/driver/device/revoke response (no status) matching [2] login binding passes
      const officialRevoke = runRound7Case((b) => {
        b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            loginPayload,
            "REQ-AUTH-01",
            "2026-12-13T10:11:25Z",
          ),
        );
        b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              bindingId: "TEST-BIND-AND-01",
              deviceId: "driver-android-01",
              driverId: "TEST-DRIVER-01",
              revokedAt: "2026-12-13T10:20:30Z",
            },
            "REQ-REVOKE-01",
            "2026-12-13T10:20:30Z",
          ),
        );
      });
      expect(officialRevoke.passed).toBe(true);
      expect(officialRevoke.liveAcceptanceEligible).toBe(true);
      expect(officialRevoke.canAutoRecordAcceptance).toBe(false);
      expect(officialRevoke.errors).toEqual([]);

      // 3b. [20] mismatched bindingId (TEST-BIND-AND-02) with or without status="revoked" must fail
      for (const extraStatus of [undefined, "revoked"] as const) {
        const mismatchBind = runRound7Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              loginPayload,
              "REQ-AUTH-01",
              "2026-12-13T10:11:25Z",
            ),
          );
          b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                bindingId: "TEST-BIND-AND-02",
                deviceId: "driver-android-01",
                driverId: "TEST-DRIVER-01",
                ...(extraStatus ? { status: extraStatus } : {}),
                revokedAt: "2026-12-13T10:20:30Z",
              },
              "REQ-REVOKE-02",
              "2026-12-13T10:20:30Z",
            ),
          );
        });
        expect(mismatchBind.passed).toBe(false);
        expect(mismatchBind.liveAcceptanceEligible).toBe(false);
        expect(mismatchBind.canAutoRecordAcceptance).toBe(false);
        expect(mismatchBind.errors.map((e) => e.code)).toContain(
          "CLEANUP_BINDING_MISMATCH",
        );
      }

      // 3c. Negative revoke/summary controls: revokedAt=null, out-of-window revokedAt, active summary, summary missing status/revokedAt
      for (const badCleanup of [
        {
          bindingId: "TEST-BIND-AND-01",
          deviceId: "driver-android-01",
          driverId: "TEST-DRIVER-01",
          revokedAt: null,
        },
        {
          bindingId: "TEST-BIND-AND-01",
          deviceId: "driver-android-01",
          driverId: "TEST-DRIVER-01",
          revokedAt: "2026-12-12T10:20:30Z",
        },
        {
          bindingId: "TEST-BIND-AND-01",
          deviceId: "driver-android-01",
          driverId: "TEST-DRIVER-01",
          status: "active",
          issuedAt: "2026-12-13T10:11:25Z",
          revokedAt: null,
        },
        {
          bindingId: "TEST-BIND-AND-01",
          issuedAt: "2026-12-13T10:11:25Z",
        },
      ]) {
        const res = runRound7Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              loginPayload,
              "REQ-AUTH-01",
              "2026-12-13T10:11:25Z",
            ),
          );
          b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              badCleanup,
              "REQ-REVOKE-BAD",
              "2026-12-13T10:20:30Z",
            ),
          );
        });
        expect(res.passed).toBe(false);
        expect(res.liveAcceptanceEligible).toBe(false);
        expect(res.canAutoRecordAcceptance).toBe(false);
      }

      // 3d. [20] mismatched deviceId or driverId vs [2] must fail
      for (const overrideIds of [
        { deviceId: "driver-android-99" },
        { driverId: "TEST-DRIVER-99" },
      ]) {
        const res = runRound7Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              loginPayload,
              "REQ-AUTH-01",
              "2026-12-13T10:11:25Z",
            ),
          );
          b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                bindingId: "TEST-BIND-AND-01",
                deviceId: "driver-android-01",
                driverId: "TEST-DRIVER-01",
                revokedAt: "2026-12-13T10:20:30Z",
                ...overrideIds,
              },
              "REQ-REVOKE-MISMATCH",
              "2026-12-13T10:20:30Z",
            ),
          );
        });
        expect(res.passed).toBe(false);
        expect(res.liveAcceptanceEligible).toBe(false);
        expect(res.errors.map((e) => e.code)).toContain(
          "CLEANUP_BINDING_MISMATCH",
        );
      }
    });

    it("validates SOS timeline entries, API meta.timestamp chronology, and scenario/platform readback source contracts", () => {
      const makeValidSosReadback = () => ({
        event: {
          sosEventId: "SOS-ANDROID-001",
          status: "closed",
          offlineAtTrigger: true,
          originalTriggeredAt: "2026-12-13T10:19:05Z",
          serverReceivedAt: "2026-12-13T10:19:20Z",
          dutyAcknowledgement: {
            acknowledgedAt: "2026-12-13T10:19:30Z",
            acknowledgedByActorId: "DUTY-TEST-01",
          },
          updatedAt: "2026-12-13T10:19:40Z",
        },
        timeline: [
          {
            timelineId: "TL-AND-001",
            sosEventId: "SOS-ANDROID-001",
            eventType: "duty_acknowledged",
            actorType: "ops",
            actorId: "DUTY-TEST-01",
            occurredAt: "2026-12-13T10:19:30Z",
            recordedAt: "2026-12-13T10:19:30Z",
            payload: {},
          },
          {
            timelineId: "TL-AND-CLOSED",
            sosEventId: "SOS-ANDROID-001",
            eventType: "closed",
            actorType: "system",
            actorId: "system.incident-sync",
            occurredAt: "2026-12-13T10:19:40Z",
            recordedAt: "2026-12-13T10:19:40Z",
            payload: { incidentStatus: "closed" },
          },
        ],
      });

      // 4a. Positive control: valid SOS event + timeline + meta.timestamp + matching scenario/platform readback sources pass
      const validSosTimelineAndSources = runRound7Case(
        (b) => {
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeValidSosReadback(),
              "REQ-SOS-01",
              "2026-12-13T10:19:45Z",
            ),
          );
        },
        (idx, p) => {
          const sr = p.server_readback as Record<string, unknown>;
          if (idx === 16) {
            sr.source = "fcm_delivery_receipt";
            return true;
          }
          if (idx === 17) {
            sr.source = "apns_delivery_receipt";
            return true;
          }
          if (idx === 18) {
            sr.source = "driver_sos_api_readback";
            return true;
          }
          return false;
        },
      );
      expect(validSosTimelineAndSources.passed).toBe(true);
      expect(validSosTimelineAndSources.liveAcceptanceEligible).toBe(true);
      expect(validSosTimelineAndSources.canAutoRecordAcceptance).toBe(false);
      expect(validSosTimelineAndSources.errors).toEqual([]);

      // 4b. timeline[0].sosEventId="SOS-IOS-001" must fail
      const timelineIdMismatch = runRound7Case((b) => {
        const data = makeValidSosReadback();
        data.timeline[0]!.sosEventId = "SOS-IOS-001";
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(data, "REQ-SOS-02", "2026-12-13T10:19:45Z"),
        );
      });
      expect(timelineIdMismatch.passed).toBe(false);
      expect(timelineIdMismatch.liveAcceptanceEligible).toBe(false);
      expect(timelineIdMismatch.canAutoRecordAcceptance).toBe(false);

      // 4c. timeline[0].occurredAt & recordedAt on previous day (2026-12-12) must fail
      const timelinePrevDay = runRound7Case((b) => {
        const data = makeValidSosReadback();
        data.timeline[0]!.occurredAt = "2026-12-12T10:19:30Z";
        data.timeline[0]!.recordedAt = "2026-12-12T10:19:30Z";
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(data, "REQ-SOS-03", "2026-12-13T10:19:45Z"),
        );
      });
      expect(timelinePrevDay.passed).toBe(false);
      expect(timelinePrevDay.liveAcceptanceEligible).toBe(false);
      expect(timelinePrevDay.canAutoRecordAcceptance).toBe(false);

      // 4d. API meta.timestamp earlier than originalTriggeredAt (10:19:00Z < 10:19:05Z) must fail
      const earlyMetaTs = runRound7Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            makeValidSosReadback(),
            "REQ-SOS-04",
            "2026-12-13T10:19:00Z",
          ),
        );
      });
      expect(earlyMetaTs.passed).toBe(false);
      expect(earlyMetaTs.liveAcceptanceEligible).toBe(false);
      expect(earlyMetaTs.canAutoRecordAcceptance).toBe(false);

      // 4e. Android SOS attachment [18].server_readback.source="apns_delivery_receipt" must fail
      const sosPushReceipt = runRound7Case(undefined, (idx, p) => {
        if (idx === 18) {
          (p.server_readback as Record<string, unknown>).source =
            "apns_delivery_receipt";
          return true;
        }
        return false;
      });
      expect(sosPushReceipt.passed).toBe(false);
      expect(sosPushReceipt.liveAcceptanceEligible).toBe(false);
      expect(sosPushReceipt.canAutoRecordAcceptance).toBe(false);
      expect(sosPushReceipt.errors.map((e) => e.code)).toContain(
        "INCOMPATIBLE_SERVER_READBACK_SOURCE",
      );

      // 4f. All 22 attachments using "apns_delivery_receipt" must fail
      const allPushReceipt = runRound7Case(undefined, (_idx, p) => {
        (p.server_readback as Record<string, unknown>).source =
          "apns_delivery_receipt";
        return true;
      });
      expect(allPushReceipt.passed).toBe(false);
      expect(allPushReceipt.liveAcceptanceEligible).toBe(false);
      expect(allPushReceipt.errors.map((e) => e.code)).toContain(
        "INCOMPATIBLE_SERVER_READBACK_SOURCE",
      );

      // 4g. Android push attachment [16] using iOS "apns_delivery_receipt" must fail
      const androidApnsPush = runRound7Case(undefined, (idx, p) => {
        if (idx === 16) {
          (p.server_readback as Record<string, unknown>).source =
            "apns_delivery_receipt";
          return true;
        }
        return false;
      });
      expect(androidApnsPush.passed).toBe(false);
      expect(androidApnsPush.liveAcceptanceEligible).toBe(false);
      expect(androidApnsPush.errors.map((e) => e.code)).toContain(
        "INCOMPATIBLE_SERVER_READBACK_SOURCE",
      );
    });

    it("detects and redacts onboarding registration code labels and GeoJSON Point coordinates across diagnostics without echoing", () => {
      const enDeviceReg = "Device registration code: 998877";
      const zhReg = "註冊代碼：998877";
      const enSixDigitReg = "Six-digit registration code: 998877";
      const geoPointObj = {
        type: "Point",
        coordinates: [121.5654, 25.033],
      };
      const geoPointStr = JSON.stringify(geoPointObj);

      // 5a & 5b. Main or attachment [2].note with onboarding registration code labels must fail
      for (const secretText of [enDeviceReg, zhReg]) {
        const mainRes = runRound7Case((b) => {
          (b.scenarios[2] as unknown as Record<string, unknown>).note =
            secretText;
        });
        expect(mainRes.passed).toBe(false);
        expect(mainRes.liveAcceptanceEligible).toBe(false);
        expect(mainRes.canAutoRecordAcceptance).toBe(false);
        expect(mainRes.errors.map((e) => e.code)).toContain(
          "SENSITIVE_DATA_LEAK",
        );

        const attRes = runRound7Case(undefined, (idx, p) => {
          if (idx === 2) {
            p.note = secretText;
            return true;
          }
          return false;
        });
        expect(attRes.passed).toBe(false);
        expect(attRes.liveAcceptanceEligible).toBe(false);
        expect(attRes.errors.map((e) => e.code)).toContain(
          "SENSITIVE_DATA_LEAK",
        );
      }

      // 5c. Main [2].observed_client appending "Six-digit registration code: 998877" must fail
      const sixDigitRes = runRound7Case((b) => {
        b.scenarios[2]!.observed_client = `${b.scenarios[2]!.observed_client}; ${enSixDigitReg}`;
      });
      expect(sixDigitRes.passed).toBe(false);
      expect(sixDigitRes.liveAcceptanceEligible).toBe(false);
      expect(sixDigitRes.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );

      // 5d. Structural [4].navigation_detail.point = GeoJSON Point must fail & redactDriverEvidenceObject masks coordinates
      const structuralGeo = runRound7Case((b) => {
        (
          b.scenarios[4]!.navigation_detail as unknown as Record<
            string,
            unknown
          >
        ).point = geoPointObj;
      });
      expect(structuralGeo.passed).toBe(false);
      expect(structuralGeo.liveAcceptanceEligible).toBe(false);
      expect(structuralGeo.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(structuralGeo.sensitiveLeaks.map((l) => l.category)).toContain(
        "forbidden_key:coordinates",
      );
      expect(redactDriverEvidenceObject(geoPointObj)).toEqual({
        type: "Point",
        coordinates: "[REDACTED]",
      });

      // 5e. Stringified GeoJSON Point in [4].observed_client must fail
      const stringifiedGeo = runRound7Case((b) => {
        b.scenarios[4]!.observed_client = `${b.scenarios[4]!.observed_client} ${geoPointStr}`;
      });
      expect(stringifiedGeo.passed).toBe(false);
      expect(stringifiedGeo.liveAcceptanceEligible).toBe(false);
      expect(stringifiedGeo.errors.map((e) => e.code)).toContain(
        "SENSITIVE_DATA_LEAK",
      );
      expect(stringifiedGeo.sensitiveLeaks.map((l) => l.category)).toContain(
        "raw_gps_coordinates",
      );

      // 5f. Blocking unverifiedDeclaration message must never echo raw 998877, 121.5654, or 25.033
      for (const [msg, rawTokens] of [
        [enDeviceReg, ["998877"]],
        [zhReg, ["998877"]],
        [geoPointStr, ["121.5654", "25.033"]],
      ] as const) {
        const redactedText = redactDriverEvidenceText(msg);
        for (const tok of rawTokens) {
          expect(redactedText).not.toContain(tok);
        }
        const declRes = runRound7Case((b) => {
          b.unverifiedDeclarations = [
            {
              gate: "bundle",
              path: "$",
              code: "NO_PROOF",
              blocksLiveAcceptance: true,
              message: msg,
            },
          ];
        });
        expect(declRes.passed).toBe(false);
        expect(declRes.canAutoRecordAcceptance).toBe(false);
        const summary = formatEvaluationFailureSummary(declRes);
        for (const tok of rawTokens) {
          expect(summary).not.toContain(tok);
          for (const err of declRes.errors) {
            expect(err.message).not.toContain(tok);
          }
          for (const item of declRes.unverifiedItems) {
            expect(item.message).not.toContain(tok);
          }
        }
      }

      // 5g. Positive control: [REDACTED] placeholders pass cleanly
      const redactedControl = runRound7Case(
        (b) => {
          (b.scenarios[2] as unknown as Record<string, unknown>).note =
            "Device registration code: [REDACTED]；註冊代碼：[REDACTED]";
          b.scenarios[2]!.observed_client = `${b.scenarios[2]!.observed_client}; Six-digit registration code: [REDACTED]`;
          (
            b.scenarios[4]!.navigation_detail as unknown as Record<
              string,
              unknown
            >
          ).point = {
            type: "Point",
            coordinates: "[REDACTED]",
          };
          b.scenarios[4]!.observed_client = `${b.scenarios[4]!.observed_client} {"type":"Point","coordinates":"[REDACTED_COORDINATES]"}`;
        },
        (idx, p) => {
          if (idx === 2) {
            p.note =
              "Device registration code: [REDACTED]；註冊代碼：[REDACTED]";
            return true;
          }
          if (idx === 4 && isRecordLike(p.navigation_detail)) {
            p.navigation_detail.point = {
              type: "Point",
              coordinates: "[REDACTED]",
            };
            return true;
          }
          return false;
        },
      );
      expect(redactedControl.passed).toBe(true);
      expect(redactedControl.liveAcceptanceEligible).toBe(true);
      expect(redactedControl.canAutoRecordAcceptance).toBe(false);
      expect(redactedControl.sensitiveLeaks).toEqual([]);
      expect(redactedControl.errors).toEqual([]);
      expect(
        redactDriverEvidenceObject({
          type: "Point",
          coordinates: "[REDACTED]",
        }),
      ).toEqual({
        type: "Point",
        coordinates: "[REDACTED]",
      });
    }, 30_000);
  });

  describe("round-8 hardening (Codex findings on 3f9b239ad)", () => {
    const camelToSnake = (key: string): string =>
      key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

    const deepToSnake = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map(deepToSnake);
      }
      if (value !== null && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).map(([k, v]) => [
            camelToSnake(k),
            deepToSnake(v),
          ]),
        );
      }
      return value;
    };

    const toSnakeCaseApiEnvelope = (
      data: unknown,
      requestId: string,
      timestamp: string,
    ): Record<string, unknown> => ({
      data: deepToSnake(data),
      meta: {
        request_id: requestId,
        timestamp,
      },
    });

    const runRound8Case = (
      mutatePre?: (bundle: DriverLiveEvidenceBundleInput) => void,
      mutateAttachment?: (
        index: number,
        payload: Record<string, unknown>,
      ) => boolean,
    ) => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r8-"),
      );
      try {
        const bundle = makeValidBundle();
        mutatePre?.(bundle);
        const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
          bundle,
          tmpDir,
        );
        if (mutateAttachment) {
          let changed = false;
          for (let i = 0; i < bundle.scenarios.length; i += 1) {
            const scenario = bundle.scenarios[i]!;
            const fullPath = path.join(
              evidenceRoot,
              scenario.redacted_evidence_path,
            );
            const payload = JSON.parse(
              fs.readFileSync(fullPath, "utf8"),
            ) as Record<string, unknown>;
            if (mutateAttachment(i, payload)) {
              const raw = JSON.stringify(payload);
              fs.writeFileSync(fullPath, raw, "utf8");
              scenario.redacted_evidence_sha256 = sha256Hex(raw);
              changed = true;
            }
          }
          if (changed) {
            fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
          }
        }
        return loadAndEvaluateLiveDriverEvidenceFromEnv(env);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    it("rejects emulator/simulator models, synthetic backend versions, CJK non-live claims, and negative outcome/readback JSON while preserving synthetic trips", () => {
      // 1a & 1b. Android Emulator / iPhone 15 Simulator in devices[].model must fail
      const androidEmu = runRound8Case((b) => {
        b.devices[0]!.model = "Android Emulator";
      });
      expect(androidEmu.passed).toBe(false);
      expect(androidEmu.liveAcceptanceEligible).toBe(false);
      expect(androidEmu.canAutoRecordAcceptance).toBe(false);
      expect(androidEmu.errors.map((e) => e.code)).toContain(
        "NON_PHYSICAL_DEVICE_REJECTED",
      );

      const iosSim = runRound8Case((b) => {
        b.devices[1]!.model = "iPhone 15 Simulator";
      });
      expect(iosSim.passed).toBe(false);
      expect(iosSim.liveAcceptanceEligible).toBe(false);
      expect(iosSim.canAutoRecordAcceptance).toBe(false);
      expect(iosSim.errors.map((e) => e.code)).toContain(
        "NON_PHYSICAL_DEVICE_REJECTED",
      );

      // 1c. synthetic_unit_fixture-1.2.3 in observedBackendVersion + backendVersionReadback.observedVersion must fail
      const synVer = runRound8Case((b) => {
        b.versionBinding.observedBackendVersion =
          "synthetic_unit_fixture-1.2.3";
        b.versionBinding.backendVersionReadback!.observedVersion =
          "synthetic_unit_fixture-1.2.3";
      });
      expect(synVer.passed).toBe(false);
      expect(synVer.liveAcceptanceEligible).toBe(false);
      expect(synVer.canAutoRecordAcceptance).toBe(false);
      expect(synVer.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_EVIDENCE_REJECTED",
      );

      // 1d. CJK synthetic/non-physical observation on [18] must fail
      const cjkNonLive = runRound8Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient =
          "僅為合成資料，非實機測試";
      });
      expect(cjkNonLive.passed).toBe(false);
      expect(cjkNonLive.liveAcceptanceEligible).toBe(false);
      expect(cjkNonLive.canAutoRecordAcceptance).toBe(false);
      expect(cjkNonLive.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_EVIDENCE_REJECTED",
      );

      // 1e. API envelope with outcome="not_run" and readback_observed=false on [18] must fail
      const notRunJson = runRound8Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            { outcome: "not_run", readback_observed: false },
            "REQ-R8-1E",
            "2026-12-13T10:19:45Z",
          ),
        );
      });
      expect(notRunJson.passed).toBe(false);
      expect(notRunJson.liveAcceptanceEligible).toBe(false);
      expect(notRunJson.canAutoRecordAcceptance).toBe(false);

      // 1f. All 22 scenarios declaring offline simulation must fail
      const allOfflineSim = runRound8Case((b) => {
        for (const s of b.scenarios) {
          s.observed_client = "僅為離線模擬，未實機執行";
          s.observed_server_or_recipient = "僅為離線模擬，未實機執行";
        }
      });
      expect(allOfflineSim.passed).toBe(false);
      expect(allOfflineSim.liveAcceptanceEligible).toBe(false);
      expect(allOfflineSim.canAutoRecordAcceptance).toBe(false);
      expect(allOfflineSim.errors.map((e) => e.code)).toContain(
        "SYNTHETIC_EVIDENCE_REJECTED",
      );

      // 1g. Positive control: legitimate synthetic trip / synthetic event CJK wording passes
      const syntheticTripPositive = runRound8Case((b) => {
        b.scenarios[4]!.observed_server_or_recipient =
          "專屬測試租戶之合成行程已完成回讀，已清除合成事件且未影響既有客戶資料";
      });
      expect(syntheticTripPositive.passed).toBe(true);
      expect(syntheticTripPositive.liveAcceptanceEligible).toBe(true);
      expect(syntheticTripPositive.canAutoRecordAcceptance).toBe(false);
      expect(syntheticTripPositive.errors).toEqual([]);
    });

    it("rejects attachment server_readback ID mismatches, empty/null proof even without completed status, and non-revoked cleanup flags", () => {
      // 2a. [10] attachment server_readback.order_id="TEST-ORDER-IOS-001" must fail
      const srOrderMismatch = runRound8Case(undefined, (idx, p) => {
        if (idx === 10) {
          (p.server_readback as Record<string, unknown>).order_id =
            "TEST-ORDER-IOS-001";
          return true;
        }
        return false;
      });
      expect(srOrderMismatch.passed).toBe(false);
      expect(srOrderMismatch.liveAcceptanceEligible).toBe(false);
      expect(srOrderMismatch.canAutoRecordAcceptance).toBe(false);
      expect(srOrderMismatch.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 2b. [16] attachment server_readback.push_event_id="PUSH-IOS-001" must fail
      const srPushMismatch = runRound8Case(undefined, (idx, p) => {
        if (idx === 16) {
          (p.server_readback as Record<string, unknown>).push_event_id =
            "PUSH-IOS-001";
          return true;
        }
        return false;
      });
      expect(srPushMismatch.passed).toBe(false);
      expect(srPushMismatch.liveAcceptanceEligible).toBe(false);
      expect(srPushMismatch.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 2c. [18] attachment server_readback.sos_event_id="SOS-IOS-001" must fail
      const srSosMismatch = runRound8Case(undefined, (idx, p) => {
        if (idx === 18) {
          (p.server_readback as Record<string, unknown>).sos_event_id =
            "SOS-IOS-001";
          return true;
        }
        return false;
      });
      expect(srSosMismatch.passed).toBe(false);
      expect(srSosMismatch.liveAcceptanceEligible).toBe(false);
      expect(srSosMismatch.errors.map((e) => e.code)).toContain(
        "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
      );

      // 2d & 2e. [6] attachment server_readback.proof = null or {photos: []} (while status="confirmed") must fail
      for (const badProof of [null, { photos: [] }] as const) {
        const srProofErr = runRound8Case(undefined, (idx, p) => {
          if (idx === 6) {
            (p.server_readback as Record<string, unknown>).proof = badProof;
            return true;
          }
          return false;
        });
        expect(srProofErr.passed).toBe(false);
        expect(srProofErr.liveAcceptanceEligible).toBe(false);
        expect(srProofErr.canAutoRecordAcceptance).toBe(false);
      }

      // 2f & 2g. [20] attachment server_readback.session_revoked=false or active=true must fail
      for (const badField of [
        { session_revoked: false },
        { active: true },
      ] as const) {
        const srCleanupErr = runRound8Case(undefined, (idx, p) => {
          if (idx === 20) {
            Object.assign(
              p.server_readback as Record<string, unknown>,
              badField,
            );
            return true;
          }
          return false;
        });
        expect(srCleanupErr.passed).toBe(false);
        expect(srCleanupErr.liveAcceptanceEligible).toBe(false);
        expect(srCleanupErr.canAutoRecordAcceptance).toBe(false);
      }
    });

    it("rejects same-scenario and overlapping-window terminal completed->on_trip regression based on explicit readback timestamps", () => {
      const makeSameScenarioPayload = () =>
        JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              taskId: "TASK-AND-001",
              orderId: "TEST-ORDER-AND-001",
              status: "completed",
              completedAt: "2026-12-13T10:13:30Z",
              proof: { photos: ["TEST-PHOTO-AND-01"] },
            },
            "REQ-R8-3",
            "2026-12-13T10:15:30Z",
          ),
        );

      // 3a. Positive control: [10] API completed (10:15:30Z) and attachment server_readback completed (10:15:45Z) passes
      const sameScenarioPositive = runRound8Case(
        (b) => {
          b.scenarios[10]!.observed_server_or_recipient =
            makeSameScenarioPayload();
        },
        (idx, p) => {
          if (idx === 10) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.task_id = "TASK-AND-001";
            sr.order_id = "TEST-ORDER-AND-001";
            sr.observed_at_utc = "2026-12-13T10:15:45Z";
            sr.status = "completed";
            return true;
          }
          return false;
        },
      );
      expect(sameScenarioPositive.passed).toBe(true);
      expect(sameScenarioPositive.liveAcceptanceEligible).toBe(true);
      expect(sameScenarioPositive.canAutoRecordAcceptance).toBe(false);
      expect(sameScenarioPositive.errors).toEqual([]);

      // 3b. Same-scenario regression: [10] attachment server_readback.status="on_trip" at 10:15:45Z after completed at 10:15:30Z must fail
      const sameScenarioRegression = runRound8Case(
        (b) => {
          b.scenarios[10]!.observed_server_or_recipient =
            makeSameScenarioPayload();
        },
        (idx, p) => {
          if (idx === 10) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.task_id = "TASK-AND-001";
            sr.order_id = "TEST-ORDER-AND-001";
            sr.observed_at_utc = "2026-12-13T10:15:45Z";
            sr.status = "on_trip";
            return true;
          }
          return false;
        },
      );
      expect(sameScenarioRegression.passed).toBe(false);
      expect(sameScenarioRegression.liveAcceptanceEligible).toBe(false);
      expect(sameScenarioRegression.canAutoRecordAcceptance).toBe(false);
      expect(sameScenarioRegression.errors.map((e) => e.code)).toContain(
        "INVALID_TASK_STATUS_TRANSITION",
      );

      // 3c. Overlapping cross-scenario windows: [8] (10:14:00..10:16:00) completed at 10:15:30Z followed by [10] (10:15:00..10:16:30) on_trip at 10:15:45Z must fail
      const overlapRegression = runRound8Case(
        (b) => {
          b.scenarios[8]!.UTC_start = "2026-12-13T10:14:00Z";
          b.scenarios[8]!.UTC_end = "2026-12-13T10:16:00Z";
          b.scenarios[10]!.UTC_start = "2026-12-13T10:15:00Z";
          b.scenarios[10]!.UTC_end = "2026-12-13T10:16:30Z";
          b.scenarios[8]!.observed_server_or_recipient =
            makeSameScenarioPayload();
        },
        (idx, p) => {
          if (idx === 10) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.task_id = "TASK-AND-001";
            sr.order_id = "TEST-ORDER-AND-001";
            sr.observed_at_utc = "2026-12-13T10:15:45Z";
            sr.status = "on_trip";
            return true;
          }
          return false;
        },
      );
      expect(overlapRegression.passed).toBe(false);
      expect(overlapRegression.liveAcceptanceEligible).toBe(false);
      expect(overlapRegression.errors.map((e) => e.code)).toContain(
        "INVALID_TASK_STATUS_TRANSITION",
      );
    });

    it("correlates GET /driver/profile deviceBindings per-record while preserving historical revoked entries and no-status revokes", () => {
      const loginPayload = {
        bindingId: "TEST-BIND-AND-01",
        deviceId: "driver-android-01",
        driverId: "TEST-DRIVER-01",
        issuedAt: "2026-12-13T10:11:25Z",
      };
      const bindingA = {
        bindingId: "TEST-BIND-AND-01",
        deviceId: "driver-android-01",
        deviceLabel: null,
        status: "revoked",
        issuedAt: "2026-12-13T10:11:25Z",
        refreshedAt: "2026-12-13T10:20:25Z",
        revokedAt: "2026-12-13T10:20:25Z",
      };
      const bindingB = {
        bindingId: "TEST-BIND-AND-02",
        deviceId: "driver-android-02",
        deviceLabel: null,
        status: "revoked",
        issuedAt: "2026-12-13T10:11:25Z",
        refreshedAt: "2026-12-13T10:20:25Z",
        revokedAt: "2026-12-13T10:20:25Z",
      };

      const runProfileCleanup = (profileData: Record<string, unknown>) =>
        runRound8Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              loginPayload,
              "REQ-R8-AUTH",
              "2026-12-13T10:11:25Z",
            ),
          );
          b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              profileData,
              "REQ-R8-PROF",
              "2026-12-13T10:20:30Z",
            ),
          );
        });

      // 4a. Positive control: matching A & B revoked profile passes
      const profilePass = runProfileCleanup({
        driverId: "TEST-DRIVER-01",
        deviceBindings: [bindingA, bindingB],
        updatedAt: "2026-12-13T10:20:25Z",
      });
      expect(profilePass.passed).toBe(true);
      expect(profilePass.liveAcceptanceEligible).toBe(true);
      expect(profilePass.canAutoRecordAcceptance).toBe(false);
      expect(profilePass.errors).toEqual([]);

      // 4b. Swapping deviceId between A and B must fail (per-record correlation, not flat sets)
      const swappedDevices = runProfileCleanup({
        driverId: "TEST-DRIVER-01",
        deviceBindings: [
          { ...bindingA, deviceId: "driver-android-02" },
          { ...bindingB, deviceId: "driver-android-01" },
        ],
        updatedAt: "2026-12-13T10:20:25Z",
      });
      expect(swappedDevices.passed).toBe(false);
      expect(swappedDevices.liveAcceptanceEligible).toBe(false);
      expect(swappedDevices.errors.map((e) => e.code)).toContain(
        "CLEANUP_BINDING_MISMATCH",
      );

      // 4c. Outer driverId="TEST-DRIVER-02" must fail
      const outerDriverMismatch = runProfileCleanup({
        driverId: "TEST-DRIVER-02",
        deviceBindings: [bindingA, bindingB],
        updatedAt: "2026-12-13T10:20:25Z",
      });
      expect(outerDriverMismatch.passed).toBe(false);
      expect(outerDriverMismatch.liveAcceptanceEligible).toBe(false);
      expect(outerDriverMismatch.errors.map((e) => e.code)).toContain(
        "CLEANUP_BINDING_MISMATCH",
      );

      // 4d. deviceBindings=[{}] must fail
      const emptyBindingEntry = runProfileCleanup({
        driverId: "TEST-DRIVER-01",
        deviceBindings: [{}],
        updatedAt: "2026-12-13T10:20:25Z",
      });
      expect(emptyBindingEntry.passed).toBe(false);
      expect(emptyBindingEntry.liveAcceptanceEligible).toBe(false);
      expect(emptyBindingEntry.canAutoRecordAcceptance).toBe(false);

      // 4e. Historical binding B (10:05:15 -> 10:06:15) alongside revoked A in cleanup window must PASS
      const historicalBPass = runProfileCleanup({
        driverId: "TEST-DRIVER-01",
        deviceBindings: [
          bindingA,
          {
            ...bindingB,
            issuedAt: "2026-12-13T10:05:15Z",
            refreshedAt: "2026-12-13T10:06:15Z",
            revokedAt: "2026-12-13T10:06:15Z",
          },
        ],
        updatedAt: "2026-12-13T10:20:25Z",
      });
      expect(historicalBPass.passed).toBe(true);
      expect(historicalBPass.liveAcceptanceEligible).toBe(true);
      expect(historicalBPass.canAutoRecordAcceptance).toBe(false);
      expect(historicalBPass.errors).toEqual([]);
    });

    it("enforces SOS timeline duty_acknowledged uniqueness, mandatory timestamps, and outer dutyAcknowledgement consistency", () => {
      const makeBaseSos = () => ({
        event: {
          sosEventId: "SOS-ANDROID-001",
          status: "closed",
          offlineAtTrigger: true,
          originalTriggeredAt: "2026-12-13T10:19:05Z",
          serverReceivedAt: "2026-12-13T10:19:20Z",
          dutyAcknowledgement: {
            acknowledgedAt: "2026-12-13T10:19:30Z",
            acknowledgedByActorId: "DUTY-TEST-01",
          },
          updatedAt: "2026-12-13T10:19:40Z",
        },
        timeline: [
          {
            timelineId: "TL-AND-001",
            sosEventId: "SOS-ANDROID-001",
            eventType: "duty_acknowledged",
            actorType: "ops",
            actorId: "DUTY-TEST-01",
            occurredAt: "2026-12-13T10:19:30Z",
            recordedAt: "2026-12-13T10:19:30Z",
            payload: {},
          },
          {
            timelineId: "TL-AND-CLOSED",
            sosEventId: "SOS-ANDROID-001",
            eventType: "closed",
            actorType: "system",
            actorId: "system.incident-sync",
            occurredAt: "2026-12-13T10:19:40Z",
            recordedAt: "2026-12-13T10:19:40Z",
            payload: { incidentStatus: "closed" },
          },
        ],
      });

      const runSosCase = (data: Record<string, unknown>) =>
        runRound8Case((b) => {
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(data, "REQ-R8-SOS", "2026-12-13T10:19:45Z"),
          );
        });

      // 5a. Duplicate duty_acknowledged timeline entry with distinct timelineId must fail
      const dupDutyAck = makeBaseSos();
      dupDutyAck.timeline.push({
        ...dupDutyAck.timeline[0]!,
        timelineId: "TL-AND-002",
      });
      const dupRes = runSosCase(dupDutyAck);
      expect(dupRes.passed).toBe(false);
      expect(dupRes.liveAcceptanceEligible).toBe(false);
      expect(dupRes.canAutoRecordAcceptance).toBe(false);

      // 5b. Timeline entry missing occurredAt and recordedAt must fail
      const missingTs = makeBaseSos();
      const entryWithoutTs = { ...missingTs.timeline[0]! } as Record<
        string,
        unknown
      >;
      delete entryWithoutTs.occurredAt;
      delete entryWithoutTs.recordedAt;
      const missingTsRes = runSosCase({
        ...missingTs,
        timeline: [entryWithoutTs],
      });
      expect(missingTsRes.passed).toBe(false);
      expect(missingTsRes.liveAcceptanceEligible).toBe(false);

      // 5c. Timeline occurredAt (10:19:25Z) != event.dutyAcknowledgement.acknowledgedAt (10:19:30Z) must fail
      const occMismatch = makeBaseSos();
      occMismatch.timeline[0]!.occurredAt = "2026-12-13T10:19:25Z";
      const occRes = runSosCase(occMismatch);
      expect(occRes.passed).toBe(false);
      expect(occRes.liveAcceptanceEligible).toBe(false);

      // 5d. Positive control: wonAcknowledgement=true + consistent outer dutyAcknowledgement passes
      const posSosBase = makeBaseSos();
      const posOuterAckRes = runSosCase({
        ...posSosBase,
        wonAcknowledgement: true,
        dutyAcknowledgement: {
          ...posSosBase.event.dutyAcknowledgement,
          sosEventId: posSosBase.event.sosEventId,
          note: null,
        },
      });
      expect(posOuterAckRes.passed).toBe(true);
      expect(posOuterAckRes.liveAcceptanceEligible).toBe(true);
      expect(posOuterAckRes.canAutoRecordAcceptance).toBe(false);
      expect(posOuterAckRes.errors).toEqual([]);

      // 5e. Outer dutyAcknowledgement.sosEventId="SOS-IOS-001" must fail
      const outerSosMismatch = runSosCase({
        ...posSosBase,
        wonAcknowledgement: true,
        dutyAcknowledgement: {
          ...posSosBase.event.dutyAcknowledgement,
          sosEventId: "SOS-IOS-001",
          note: null,
        },
      });
      expect(outerSosMismatch.passed).toBe(false);
      expect(outerSosMismatch.liveAcceptanceEligible).toBe(false);

      // 5f. Outer dutyAcknowledgement.acknowledgedByActorId="DUTY-TEST-02" must fail
      const outerActorMismatch = runSosCase({
        ...posSosBase,
        wonAcknowledgement: true,
        dutyAcknowledgement: {
          ...posSosBase.event.dutyAcknowledgement,
          sosEventId: posSosBase.event.sosEventId,
          acknowledgedByActorId: "DUTY-TEST-02",
          note: null,
        },
      });
      expect(outerActorMismatch.passed).toBe(false);
      expect(outerActorMismatch.liveAcceptanceEligible).toBe(false);
    });

    it("detects and redacts google.navigation: and comgooglemaps:// coordinate URIs at any decimal precision without diagnostic echo", () => {
      const navUrls = [
        "google.navigation:q=25.03,121.565432&mode=d",
        "comgooglemaps://?daddr=25.03,121.565432&directionsmode=driving",
        "google.navigation:q=25,121&mode=d",
        "comgooglemaps://?daddr=25.0,121.5&directionsmode=driving",
        "https://www.google.com/maps/dir/?api=1&destination=25.03%2C121.565432&travelmode=driving",
      ];

      // 6a. Appended to [4]/[5].observed_client -> must fail with SENSITIVE_DATA_LEAK
      for (const [scenarioIdx, url] of [
        [4, navUrls[0]!],
        [5, navUrls[1]!],
        [4, navUrls[2]!],
        [5, navUrls[3]!],
        [4, navUrls[4]!],
      ] as const) {
        const obsRes = runRound8Case((b) => {
          b.scenarios[scenarioIdx]!.observed_client =
            `${b.scenarios[scenarioIdx]!.observed_client} ${url}`;
        });
        expect(obsRes.passed).toBe(false);
        expect(obsRes.liveAcceptanceEligible).toBe(false);
        expect(obsRes.canAutoRecordAcceptance).toBe(false);
        expect(obsRes.errors.map((e) => e.code)).toContain(
          "SENSITIVE_DATA_LEAK",
        );

        const attNoteRes = runRound8Case(undefined, (idx, p) => {
          if (idx === scenarioIdx) {
            p.note = url;
            return true;
          }
          return false;
        });
        expect(attNoteRes.passed).toBe(false);
        expect(attNoteRes.liveAcceptanceEligible).toBe(false);
        expect(attNoteRes.errors.map((e) => e.code)).toContain(
          "SENSITIVE_DATA_LEAK",
        );
      }

      // 6b. Blocking unverifiedDeclaration message must never echo 25.03 or 121.565432 anywhere
      for (const url of [navUrls[0]!, navUrls[1]!]) {
        const redacted = redactDriverEvidenceText(url);
        expect(redacted).not.toContain("25.03");
        expect(redacted).not.toContain("121.565432");

        const declRes = runRound8Case((b) => {
          b.unverifiedDeclarations = [
            {
              gate: "bundle",
              path: "$",
              code: "NAV_URL_LEAK",
              blocksLiveAcceptance: true,
              message: url,
            },
          ];
        });
        expect(declRes.passed).toBe(false);
        expect(declRes.canAutoRecordAcceptance).toBe(false);
        const summary = formatEvaluationFailureSummary(declRes);
        for (const tok of ["25.03", "121.565432"]) {
          expect(summary).not.toContain(tok);
          for (const err of declRes.errors) {
            expect(err.message).not.toContain(tok);
          }
          for (const item of declRes.unverifiedItems) {
            expect(item.message).not.toContain(tok);
          }
        }
      }
    });
  });

  describe("round-9 hardening", () => {
    const camelToSnake = (key: string): string =>
      key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

    const deepToSnake = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map(deepToSnake);
      }
      if (value !== null && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).map(([k, v]) => [
            camelToSnake(k),
            deepToSnake(v),
          ]),
        );
      }
      return value;
    };

    const toSnakeCaseApiEnvelope = (
      data: unknown,
      requestId: string,
      timestamp: string,
    ): Record<string, unknown> => ({
      data: deepToSnake(data),
      meta: {
        request_id: requestId,
        timestamp,
      },
    });

    const runRound9Case = (
      mutatePre?: (bundle: DriverLiveEvidenceBundleInput) => void,
      mutateAttachment?: (
        index: number,
        payload: Record<string, unknown>,
      ) => boolean,
    ) => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-r9-"),
      );
      try {
        const bundle = makeValidBundle();
        mutatePre?.(bundle);
        const { evidenceRoot, bundlePath, env } = materializeEvidenceBundle(
          bundle,
          tmpDir,
        );
        if (mutateAttachment) {
          let changed = false;
          for (let i = 0; i < bundle.scenarios.length; i += 1) {
            const scenario = bundle.scenarios[i]!;
            const fullPath = path.join(
              evidenceRoot,
              scenario.redacted_evidence_path,
            );
            const payload = JSON.parse(
              fs.readFileSync(fullPath, "utf8"),
            ) as Record<string, unknown>;
            if (mutateAttachment(i, payload)) {
              const raw = JSON.stringify(payload);
              fs.writeFileSync(fullPath, raw, "utf8");
              scenario.redacted_evidence_sha256 = sha256Hex(raw);
              changed = true;
            }
          }
          if (changed) {
            fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
          }
        }
        return loadAndEvaluateLiveDriverEvidenceFromEnv(env);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const loginPayload = {
      bindingId: "TEST-BIND-AND-01",
      deviceId: "driver-android-01",
      driverId: "TEST-DRIVER-01",
      issuedAt: "2026-12-13T10:11:25Z",
    };

    const makeBaseSosWithDriver = (driverId?: string) => ({
      event: {
        sosEventId: "SOS-ANDROID-001",
        ...(driverId !== undefined ? { driverId } : {}),
        status: "closed",
        offlineAtTrigger: true,
        originalTriggeredAt: "2026-12-13T10:19:05Z",
        serverReceivedAt: "2026-12-13T10:19:20Z",
        dutyAcknowledgement: {
          acknowledgedAt: "2026-12-13T10:19:30Z",
          acknowledgedByActorId: "DUTY-TEST-01",
        },
        updatedAt: "2026-12-13T10:19:40Z",
      },
      timeline: [
        {
          timelineId: "TL-AND-001",
          sosEventId: "SOS-ANDROID-001",
          eventType: "duty_acknowledged",
          actorType: "ops",
          actorId: "DUTY-TEST-01",
          occurredAt: "2026-12-13T10:19:30Z",
          recordedAt: "2026-12-13T10:19:30Z",
          payload: {},
        },
        {
          timelineId: "TL-AND-002",
          sosEventId: "SOS-ANDROID-001",
          eventType: "closed",
          actorType: "system",
          actorId: "system.incident-sync",
          occurredAt: "2026-12-13T10:19:40Z",
          recordedAt: "2026-12-13T10:19:40Z",
          payload: { incidentStatus: "closed" },
        },
      ],
    });

    it("rejects is_simulator/isEmulator flags, negative backendVersionReadback flags, 'No testing was performed', and unrelated SOS payloads while preserving synthetic trips", () => {
      // 1a. devices[1].is_simulator = true
      const iosSimFlag = runRound9Case((b) => {
        (b.devices[1] as unknown as Record<string, unknown>).is_simulator =
          true;
      });
      expect(iosSimFlag.passed).toBe(false);
      expect(iosSimFlag.liveAcceptanceEligible).toBe(false);
      expect(iosSimFlag.canAutoRecordAcceptance).toBe(false);
      expect(iosSimFlag.errors.map((e) => e.code)).toContain(
        "NON_PHYSICAL_DEVICE_REJECTED",
      );

      // 1b. devices[0].isEmulator = true
      const androidEmuFlag = runRound9Case((b) => {
        (b.devices[0] as unknown as Record<string, unknown>).isEmulator = true;
      });
      expect(androidEmuFlag.passed).toBe(false);
      expect(androidEmuFlag.liveAcceptanceEligible).toBe(false);
      expect(androidEmuFlag.canAutoRecordAcceptance).toBe(false);
      expect(androidEmuFlag.errors.map((e) => e.code)).toContain(
        "NON_PHYSICAL_DEVICE_REJECTED",
      );

      // 1c. versionBinding.backendVersionReadback.readback_observed = false
      const brObservedFalse = runRound9Case((b) => {
        (
          b.versionBinding.backendVersionReadback as unknown as Record<
            string,
            unknown
          >
        ).readback_observed = false;
      });
      expect(brObservedFalse.passed).toBe(false);
      expect(brObservedFalse.liveAcceptanceEligible).toBe(false);
      expect(brObservedFalse.canAutoRecordAcceptance).toBe(false);
      expect(brObservedFalse.errors.map((e) => e.code)).toContain(
        "INVALID_BACKEND_VERSION_READBACK",
      );

      // 1d. versionBinding.backendVersionReadback.outcome = "not_run"
      const brOutcomeNotRun = runRound9Case((b) => {
        (
          b.versionBinding.backendVersionReadback as unknown as Record<
            string,
            unknown
          >
        ).outcome = "not_run";
      });
      expect(brOutcomeNotRun.passed).toBe(false);
      expect(brOutcomeNotRun.liveAcceptanceEligible).toBe(false);
      expect(brOutcomeNotRun.canAutoRecordAcceptance).toBe(false);
      expect(brOutcomeNotRun.errors.map((e) => e.code)).toContain(
        "INVALID_BACKEND_VERSION_READBACK",
      );

      // 1e. All 22 scenarios observed_client & observed_server_or_recipient = "No testing was performed"
      const noTestingAll = runRound9Case((b) => {
        for (const s of b.scenarios) {
          s.observed_client = "No testing was performed";
          s.observed_server_or_recipient = "No testing was performed";
        }
      });
      expect(noTestingAll.passed).toBe(false);
      expect(noTestingAll.liveAcceptanceEligible).toBe(false);
      expect(noTestingAll.canAutoRecordAcceptance).toBe(false);
      expect(noTestingAll.errors.map((e) => e.code)).toContain(
        "MISSING_OR_NEGATIVE_READBACK_TEXT",
      );

      // 1f. [18] SOS observed_server_or_recipient using unrelated loginPayload
      const unrelatedSos = runRound9Case((b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            loginPayload,
            "REQ-R9-SOS-LOGIN",
            "2026-12-13T10:19:45Z",
          ),
        );
      });
      expect(unrelatedSos.passed).toBe(false);
      expect(unrelatedSos.liveAcceptanceEligible).toBe(false);
      expect(unrelatedSos.canAutoRecordAcceptance).toBe(false);

      // 1g. Positive control: valid explicit physical/readback flags and synthetic trip wording pass
      const posCtrl = runRound9Case((b) => {
        (b.devices[0] as unknown as Record<string, unknown>).isEmulator = false;
        (b.devices[1] as unknown as Record<string, unknown>).is_simulator =
          false;
        (
          b.versionBinding.backendVersionReadback as unknown as Record<
            string,
            unknown
          >
        ).readback_observed = true;
        (
          b.versionBinding.backendVersionReadback as unknown as Record<
            string,
            unknown
          >
        ).outcome = "pass";
        b.scenarios[4]!.observed_server_or_recipient =
          "專屬測試租戶之合成行程已完成回讀，無重複事件且未影響既有客戶資料";
      });
      expect(posCtrl.passed).toBe(true);
      expect(posCtrl.liveAcceptanceEligible).toBe(true);
      expect(posCtrl.canAutoRecordAcceptance).toBe(false);
      expect(posCtrl.errors).toEqual([]);
    });

    it("enforces same-platform driver identity across login, task, SOS, and attachment server_readback with auth.extractor normalization", () => {
      const withLoginDriver = (
        driverIdInLogin: string,
        mutateExtra?: (b: DriverLiveEvidenceBundleInput) => void,
        mutateAttachment?: (
          index: number,
          payload: Record<string, unknown>,
        ) => boolean,
      ) =>
        runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              { ...loginPayload, driverId: driverIdInLogin },
              "REQ-R9-AUTH",
              "2026-12-13T10:11:25Z",
            ),
          );
          mutateExtra?.(b);
        }, mutateAttachment);

      // (a) [4] order acceptance payload
      const accPos = withLoginDriver("TEST-DRIVER-01", (b) => {
        b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              taskId: "TASK-AND-001",
              orderId: "TEST-ORDER-AND-001",
              status: "accepted",
              acceptedAt: "2026-12-13T10:12:10Z",
              driverId: "TEST-DRIVER-01",
            },
            "REQ-R9-ACC",
            "2026-12-13T10:12:30Z",
          ),
        );
      });
      expect(accPos.passed).toBe(true);
      expect(accPos.liveAcceptanceEligible).toBe(true);
      expect(accPos.canAutoRecordAcceptance).toBe(false);
      expect(accPos.errors).toEqual([]);

      const accNeg = withLoginDriver("TEST-DRIVER-01", (b) => {
        b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              taskId: "TASK-AND-001",
              orderId: "TEST-ORDER-AND-001",
              status: "accepted",
              acceptedAt: "2026-12-13T10:12:10Z",
              driverId: "TEST-DRIVER-02",
            },
            "REQ-R9-ACC",
            "2026-12-13T10:12:30Z",
          ),
        );
      });
      expect(accNeg.passed).toBe(false);
      expect(accNeg.liveAcceptanceEligible).toBe(false);
      expect(accNeg.canAutoRecordAcceptance).toBe(false);
      expect(accNeg.errors.map((e) => e.code)).toContain(
        "PLATFORM_DRIVER_ID_MISMATCH",
      );

      // (b) [6] completed task payload
      const prfPos = withLoginDriver("TEST-DRIVER-01", (b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              taskId: "TASK-AND-001",
              orderId: "TEST-ORDER-AND-001",
              status: "completed",
              completedAt: "2026-12-13T10:13:30Z",
              proof: { photos: ["TEST-PHOTO-AND-01"] },
              driverId: "TEST-DRIVER-01",
            },
            "REQ-R9-PRF",
            "2026-12-13T10:13:40Z",
          ),
        );
      });
      expect(prfPos.passed).toBe(true);
      expect(prfPos.errors).toEqual([]);

      const prfNeg = withLoginDriver("TEST-DRIVER-01", (b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              taskId: "TASK-AND-001",
              orderId: "TEST-ORDER-AND-001",
              status: "completed",
              completedAt: "2026-12-13T10:13:30Z",
              proof: { photos: ["TEST-PHOTO-AND-01"] },
              driverId: "TEST-DRIVER-02",
            },
            "REQ-R9-PRF",
            "2026-12-13T10:13:40Z",
          ),
        );
      });
      expect(prfNeg.passed).toBe(false);
      expect(prfNeg.liveAcceptanceEligible).toBe(false);
      expect(prfNeg.errors.map((e) => e.code)).toContain(
        "PLATFORM_DRIVER_ID_MISMATCH",
      );

      // (c) [18] SOS event payload
      const sosPos = withLoginDriver("TEST-DRIVER-01", (b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            makeBaseSosWithDriver("TEST-DRIVER-01"),
            "REQ-R9-SOS",
            "2026-12-13T10:19:45Z",
          ),
        );
      });
      expect(sosPos.passed).toBe(true);
      expect(sosPos.errors).toEqual([]);

      const sosNeg = withLoginDriver("TEST-DRIVER-01", (b) => {
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            makeBaseSosWithDriver("TEST-DRIVER-02"),
            "REQ-R9-SOS",
            "2026-12-13T10:19:45Z",
          ),
        );
      });
      expect(sosNeg.passed).toBe(false);
      expect(sosNeg.liveAcceptanceEligible).toBe(false);
      expect(sosNeg.errors.map((e) => e.code)).toContain(
        "PLATFORM_DRIVER_ID_MISMATCH",
      );

      // (d) [10] attachment server_readback order_id + driver_id
      const attPos = withLoginDriver("TEST-DRIVER-01", undefined, (idx, p) => {
        if (idx === 10) {
          const sr = p.server_readback as Record<string, unknown>;
          sr.order_id = "TEST-ORDER-AND-001";
          sr.driver_id = "TEST-DRIVER-01";
          return true;
        }
        return false;
      });
      expect(attPos.passed).toBe(true);
      expect(attPos.errors).toEqual([]);

      const attNeg = withLoginDriver("TEST-DRIVER-01", undefined, (idx, p) => {
        if (idx === 10) {
          const sr = p.server_readback as Record<string, unknown>;
          sr.order_id = "TEST-ORDER-AND-001";
          sr.driver_id = "TEST-DRIVER-02";
          return true;
        }
        return false;
      });
      expect(attNeg.passed).toBe(false);
      expect(attNeg.liveAcceptanceEligible).toBe(false);
      expect(attNeg.errors.map((e) => e.code)).toContain(
        "PLATFORM_DRIVER_ID_MISMATCH",
      );

      // (e) auth.extractor.ts normalization: e2e-driver-TEST-DRIVER-01 matches TEST-DRIVER-01
      const normPos = withLoginDriver("TEST-DRIVER-01", (b) => {
        b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              taskId: "TASK-AND-001",
              orderId: "TEST-ORDER-AND-001",
              status: "accepted",
              acceptedAt: "2026-12-13T10:12:10Z",
              driverId: "e2e-driver-TEST-DRIVER-01",
            },
            "REQ-R9-ACC-NORM",
            "2026-12-13T10:12:30Z",
          ),
        );
      });
      expect(normPos.passed).toBe(true);
      expect(normPos.errors).toEqual([]);
    });

    it("enforces nested sr.task correlation/status transitions and same-order acceptedAt chronology", () => {
      const completedTask = (acceptedAt?: string) => ({
        taskId: "TASK-AND-001",
        orderId: "TEST-ORDER-AND-001",
        status: "completed",
        ...(acceptedAt !== undefined ? { acceptedAt } : {}),
        completedAt: "2026-12-13T10:13:30Z",
        proof: { photos: ["TEST-PHOTO-AND-01"] },
      });

      // 3a. Positive control: [10] API completed + attachment sr.status="confirmed" + sr.task completed
      const nestedPos = runRound9Case(
        (b) => {
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              completedTask(),
              "REQ-R9-3A",
              "2026-12-13T10:15:30Z",
            ),
          );
        },
        (idx, p) => {
          if (idx === 10) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.observed_at_utc = "2026-12-13T10:15:45Z";
            sr.task = {
              order_id: "TEST-ORDER-AND-001",
              task_id: "TASK-AND-001",
              status: "completed",
            };
            return true;
          }
          return false;
        },
      );
      expect(nestedPos.passed).toBe(true);
      expect(nestedPos.liveAcceptanceEligible).toBe(true);
      expect(nestedPos.canAutoRecordAcceptance).toBe(false);
      expect(nestedPos.errors).toEqual([]);

      // 3b. Only sr.task.status="on_trip" -> must fail INVALID_TASK_STATUS_TRANSITION
      const nestedOnTrip = runRound9Case(
        (b) => {
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              completedTask(),
              "REQ-R9-3B",
              "2026-12-13T10:15:30Z",
            ),
          );
        },
        (idx, p) => {
          if (idx === 10) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.observed_at_utc = "2026-12-13T10:15:45Z";
            sr.task = {
              order_id: "TEST-ORDER-AND-001",
              task_id: "TASK-AND-001",
              status: "on_trip",
            };
            return true;
          }
          return false;
        },
      );
      expect(nestedOnTrip.passed).toBe(false);
      expect(nestedOnTrip.liveAcceptanceEligible).toBe(false);
      expect(nestedOnTrip.canAutoRecordAcceptance).toBe(false);
      expect(nestedOnTrip.errors.map((e) => e.code)).toContain(
        "INVALID_TASK_STATUS_TRANSITION",
      );

      // 3c. Only sr.task.task_id="TASK-OTHER-002" -> must fail INCONSISTENT_PLATFORM_TASK_ID
      const nestedTaskMismatch = runRound9Case(
        (b) => {
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              completedTask(),
              "REQ-R9-3C",
              "2026-12-13T10:15:30Z",
            ),
          );
        },
        (idx, p) => {
          if (idx === 10) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.observed_at_utc = "2026-12-13T10:15:45Z";
            sr.task = {
              order_id: "TEST-ORDER-AND-001",
              task_id: "TASK-OTHER-002",
              status: "completed",
            };
            return true;
          }
          return false;
        },
      );
      expect(nestedTaskMismatch.passed).toBe(false);
      expect(nestedTaskMismatch.liveAcceptanceEligible).toBe(false);
      expect(nestedTaskMismatch.canAutoRecordAcceptance).toBe(false);
      expect(nestedTaskMismatch.errors.map((e) => e.code)).toContain(
        "INCONSISTENT_PLATFORM_TASK_ID",
      );

      // 3d. Positive control: [6] & [10] with consistent acceptedAt 10:12:10Z pass
      const accChronoPos = runRound9Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            completedTask("2026-12-13T10:12:10Z"),
            "REQ-R9-3D-6",
            "2026-12-13T10:13:40Z",
          ),
        );
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            completedTask("2026-12-13T10:12:10Z"),
            "REQ-R9-3D-10",
            "2026-12-13T10:15:30Z",
          ),
        );
      });
      expect(accChronoPos.passed).toBe(true);
      expect(accChronoPos.errors).toEqual([]);

      // 3e. [10] acceptedAt changed to 10:15:02Z (after completedAt 10:13:30Z and differing from [6]) must fail
      const accChronoNeg = runRound9Case((b) => {
        b.scenarios[6]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            completedTask("2026-12-13T10:12:10Z"),
            "REQ-R9-3E-6",
            "2026-12-13T10:13:40Z",
          ),
        );
        b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            completedTask("2026-12-13T10:15:02Z"),
            "REQ-R9-3E-10",
            "2026-12-13T10:15:30Z",
          ),
        );
      });
      expect(accChronoNeg.passed).toBe(false);
      expect(accChronoNeg.liveAcceptanceEligible).toBe(false);
      expect(accChronoNeg.canAutoRecordAcceptance).toBe(false);
    });

    it("enforces a single consistent SOS duty acknowledgement actor and timestamp across observation, attachment sr.event, and sos_detail", () => {
      // 4a. Positive control: API [18] + attachment sr.event matching snake_case pass
      const sosAckPos = runRound9Case(
        (b) => {
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeBaseSosWithDriver(),
              "REQ-R9-4A",
              "2026-12-13T10:19:45Z",
            ),
          );
        },
        (idx, p) => {
          if (idx === 18) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.event = deepToSnake(makeBaseSosWithDriver().event);
            return true;
          }
          return false;
        },
      );
      expect(sosAckPos.passed).toBe(true);
      expect(sosAckPos.liveAcceptanceEligible).toBe(true);
      expect(sosAckPos.canAutoRecordAcceptance).toBe(false);
      expect(sosAckPos.errors).toEqual([]);

      // 4b. Attachment sr.event.duty_acknowledgement.acknowledged_by_actor_id = "DUTY-TEST-02" must fail
      const sosAckActorConflict = runRound9Case(
        (b) => {
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeBaseSosWithDriver(),
              "REQ-R9-4B",
              "2026-12-13T10:19:45Z",
            ),
          );
        },
        (idx, p) => {
          if (idx === 18) {
            const sr = p.server_readback as Record<string, unknown>;
            const ev = deepToSnake(makeBaseSosWithDriver().event) as Record<
              string,
              unknown
            >;
            (
              ev.duty_acknowledgement as Record<string, unknown>
            ).acknowledged_by_actor_id = "DUTY-TEST-02";
            sr.event = ev;
            return true;
          }
          return false;
        },
      );
      expect(sosAckActorConflict.passed).toBe(false);
      expect(sosAckActorConflict.liveAcceptanceEligible).toBe(false);
      expect(sosAckActorConflict.canAutoRecordAcceptance).toBe(false);
      expect(sosAckActorConflict.errors.map((e) => e.code)).toContain(
        "SOS_DUTY_ACK_CONFLICT",
      );

      // 4c. API event ack + timeline[0] changed to 10:19:38Z while sos_detail.recipient_acked_at_utc remains 10:19:30Z must fail
      const sosAckTsConflict = runRound9Case((b) => {
        const base = makeBaseSosWithDriver();
        base.event.dutyAcknowledgement.acknowledgedAt = "2026-12-13T10:19:38Z";
        base.timeline[0]!.occurredAt = "2026-12-13T10:19:38Z";
        base.timeline[0]!.recordedAt = "2026-12-13T10:19:38Z";
        b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(base, "REQ-R9-4C", "2026-12-13T10:19:45Z"),
        );
      });
      expect(sosAckTsConflict.passed).toBe(false);
      expect(sosAckTsConflict.liveAcceptanceEligible).toBe(false);
      expect(sosAckTsConflict.canAutoRecordAcceptance).toBe(false);
    });

    it("rejects duplicate bindingId in cleanup deviceBindings and bindings issued after login while preserving historical entries and no-status revokes", () => {
      const bindingA = {
        bindingId: "TEST-BIND-AND-01",
        deviceId: "driver-android-01",
        deviceLabel: null,
        status: "revoked",
        issuedAt: "2026-12-13T10:11:25Z",
        refreshedAt: "2026-12-13T10:20:25Z",
        revokedAt: "2026-12-13T10:20:25Z",
      };
      const bindingB = {
        bindingId: "TEST-BIND-AND-02",
        deviceId: "driver-android-02",
        deviceLabel: null,
        status: "revoked",
        issuedAt: "2026-12-13T10:05:15Z",
        refreshedAt: "2026-12-13T10:06:15Z",
        revokedAt: "2026-12-13T10:06:15Z",
      };

      const runProfile = (profileData: Record<string, unknown>) =>
        runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              loginPayload,
              "REQ-R9-AUTH",
              "2026-12-13T10:11:25Z",
            ),
          );
          b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              profileData,
              "REQ-R9-PROF",
              "2026-12-13T10:20:30Z",
            ),
          );
        });

      // 5a. Duplicate bindingId across A and B (keeping B.deviceId) must fail
      const dupBindingId = runProfile({
        driverId: "TEST-DRIVER-01",
        deviceBindings: [
          bindingA,
          { ...bindingB, bindingId: bindingA.bindingId },
        ],
        updatedAt: "2026-12-13T10:20:25Z",
      });
      expect(dupBindingId.passed).toBe(false);
      expect(dupBindingId.liveAcceptanceEligible).toBe(false);
      expect(dupBindingId.canAutoRecordAcceptance).toBe(false);

      // 5b. Single [A] with issuedAt=10:20:24Z (later than login 10:11:25Z) must fail
      const lateBinding = runProfile({
        driverId: "TEST-DRIVER-01",
        deviceBindings: [{ ...bindingA, issuedAt: "2026-12-13T10:20:24Z" }],
        updatedAt: "2026-12-13T10:20:25Z",
      });
      expect(lateBinding.passed).toBe(false);
      expect(lateBinding.liveAcceptanceEligible).toBe(false);
      expect(lateBinding.canAutoRecordAcceptance).toBe(false);
      expect(lateBinding.errors.map((e) => e.code)).toContain(
        "CLEANUP_BINDING_CHRONOLOGY_INVALID",
      );

      // 5c. Positive controls: historical B + A and official no-status revoke pass
      const histPos = runProfile({
        driverId: "TEST-DRIVER-01",
        deviceBindings: [bindingA, bindingB],
        updatedAt: "2026-12-13T10:20:25Z",
      });
      expect(histPos.passed).toBe(true);
      expect(histPos.errors).toEqual([]);

      const officialNoStatusPos = runProfile({
        bindingId: "TEST-BIND-AND-01",
        deviceId: "driver-android-01",
        driverId: "TEST-DRIVER-01",
        revokedAt: "2026-12-13T10:20:25Z",
      });
      expect(officialNoStatusPos.passed).toBe(true);
      expect(officialNoStatusPos.errors).toEqual([]);
    });

    it("detects and redacts formatted +886/09xx onboarding phone numbers in English and CJK without diagnostic echo while preserving [REDACTED]", () => {
      const phoneSamples = [
        "Registered mobile number: +886 912 345 678",
        "Registered mobile number: (0912) 345-678",
        "登記手機號碼：+886 912 345 678",
        "登記手機號碼：(0912) 345-678",
      ];
      const forbiddenFragments = ["912", "345", "678", "0912", "+886"];

      for (const sample of phoneSamples) {
        const redacted = redactDriverEvidenceText(sample);
        for (const frag of forbiddenFragments) {
          expect(redacted).not.toContain(frag);
        }

        const obsRes = runRound9Case((b) => {
          b.scenarios[2]!.observed_client = `${b.scenarios[2]!.observed_client} ${sample}`;
        });
        expect(obsRes.passed).toBe(false);
        expect(obsRes.liveAcceptanceEligible).toBe(false);
        expect(obsRes.canAutoRecordAcceptance).toBe(false);
        expect(obsRes.errors.map((e) => e.code)).toContain(
          "SENSITIVE_DATA_LEAK",
        );

        const attRes = runRound9Case(undefined, (idx, p) => {
          if (idx === 2) {
            p.note = sample;
            return true;
          }
          return false;
        });
        expect(attRes.passed).toBe(false);
        expect(attRes.liveAcceptanceEligible).toBe(false);
        expect(attRes.errors.map((e) => e.code)).toContain(
          "SENSITIVE_DATA_LEAK",
        );

        const declRes = runRound9Case((b) => {
          b.unverifiedDeclarations = [
            {
              gate: "bundle",
              path: "$",
              code: "PHONE_LEAK",
              blocksLiveAcceptance: true,
              message: sample,
            },
          ];
        });
        expect(declRes.passed).toBe(false);
        expect(declRes.canAutoRecordAcceptance).toBe(false);
        const summary = formatEvaluationFailureSummary(declRes);
        for (const frag of forbiddenFragments) {
          expect(summary).not.toContain(frag);
          for (const err of declRes.errors) {
            expect(err.message).not.toContain(frag);
          }
          for (const item of declRes.unverifiedItems) {
            expect(item.message).not.toContain(frag);
          }
        }
      }

      // Positive control: [REDACTED] / [REDACTED_PHONE] placeholders pass with zero leaks
      for (const safeSample of [
        "Registered mobile number: [REDACTED]",
        "Registered mobile number: [REDACTED_PHONE]",
        "登記手機號碼：[REDACTED]",
      ]) {
        expect(redactDriverEvidenceText(safeSample)).toBe(safeSample);
        const safeObsRes = runRound9Case((b) => {
          b.scenarios[2]!.observed_client = `${b.scenarios[2]!.observed_client} ${safeSample}`;
        });
        expect(safeObsRes.passed).toBe(true);
        expect(safeObsRes.sensitiveLeaks).toEqual([]);
        expect(safeObsRes.errors).toEqual([]);

        const safeAttRes = runRound9Case(undefined, (idx, p) => {
          if (idx === 2) {
            p.note = safeSample;
            return true;
          }
          return false;
        });
        expect(safeAttRes.passed).toBe(true);
        expect(safeAttRes.sensitiveLeaks).toEqual([]);
        expect(safeAttRes.errors).toEqual([]);
      }
    });

    describe("Round-10 Codex review remediations", () => {
      it("1. enforces server_readback platform/device_alias/SHA/scenario correlation and is_simulator across scenarios and attachments", () => {
        // Positive control: [16] Android push attachment sr matching outer + [0] explicit is_simulator=false
        const pos = runRound9Case(
          (b) => {
            (
              b.scenarios[0] as unknown as Record<string, unknown>
            ).is_simulator = false;
          },
          (idx, p) => {
            if (idx === 0) {
              p.is_simulator = false;
              return true;
            }
            if (idx === 16) {
              const sr = p.server_readback as Record<string, unknown>;
              sr.platform = "ANDROID";
              sr.device_alias = "driver-android-01";
              sr.observed_runtime_SHA = LIVE_RUNTIME_SHA;
              sr.source_SHA = ARTIFACT_SOURCE_SHA;
              sr.scenario = "push_notification_delivery";
              return true;
            }
            return false;
          },
        );
        expect(pos.passed).toBe(true);
        expect(pos.liveAcceptanceEligible).toBe(true);
        expect(pos.canAutoRecordAcceptance).toBe(false);
        expect(pos.errors).toEqual([]);

        const negSrMutations: Array<
          [string, (sr: Record<string, unknown>) => void]
        > = [
          [
            "sr.platform",
            (sr) => {
              sr.platform = "IOS";
            },
          ],
          [
            "sr.device_alias",
            (sr) => {
              sr.device_alias = "driver-ios-01";
            },
          ],
          [
            "sr.observed_runtime_SHA",
            (sr) => {
              sr.observed_runtime_SHA = CHECKER_SHA;
            },
          ],
          [
            "sr.source_SHA",
            (sr) => {
              sr.source_SHA = CHECKER_SHA;
            },
          ],
          [
            "sr.scenario",
            (sr) => {
              sr.scenario = "device_reboot_recovery";
            },
          ],
        ];
        for (const [, mutateSr] of negSrMutations) {
          const res = runRound9Case(undefined, (idx, p) => {
            if (idx === 16) {
              mutateSr(p.server_readback as Record<string, unknown>);
              return true;
            }
            return false;
          });
          expect(res.passed).toBe(false);
          expect(res.liveAcceptanceEligible).toBe(false);
          expect(res.canAutoRecordAcceptance).toBe(false);
          expect(res.errors.length).toBeGreaterThan(0);
        }

        // Main bundle scenarios[0].is_simulator = true
        const mainSim = runRound9Case((b) => {
          (b.scenarios[0] as unknown as Record<string, unknown>).is_simulator =
            true;
        });
        expect(mainSim.passed).toBe(false);
        expect(mainSim.liveAcceptanceEligible).toBe(false);
        expect(mainSim.canAutoRecordAcceptance).toBe(false);
        expect(mainSim.errors.length).toBeGreaterThan(0);

        // Attachment [0] top-level is_simulator = true
        const attSim = runRound9Case(undefined, (idx, p) => {
          if (idx === 0) {
            p.is_simulator = true;
            return true;
          }
          return false;
        });
        expect(attSim.passed).toBe(false);
        expect(attSim.liveAcceptanceEligible).toBe(false);
        expect(attSim.canAutoRecordAcceptance).toBe(false);
        expect(attSim.errors.length).toBeGreaterThan(0);
      });

      it("2. enforces auth issueSession identity, rejects sr.session_status=revoked, and rejects non-login task payloads", () => {
        const makeIssueSessionIdentity = (actorId: string) => ({
          actorType: "driver_user",
          actorId,
          realm: "driver",
          authMode: "jwt_bearer",
          roleFamilies: ["driver"],
          roles: ["driver_user"],
          scopes: ["driver:read", "driver:write", "dispatch:read"],
          tenantId: null,
          supportedExecutionModes: [
            "discussion_planning",
            "supervisor_managed_execution",
          ],
        });
        const acceptedTask = {
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "accepted",
          acceptedAt: "2026-12-13T10:12:10Z",
          driverId: "TEST-DRIVER-01",
        };

        // Positive controls: actorId = TEST-DRIVER-01 and e2e-driver-TEST-DRIVER-01
        for (const actorId of ["TEST-DRIVER-01", "e2e-driver-TEST-DRIVER-01"]) {
          const pos = runRound9Case((b) => {
            b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  ...loginPayload,
                  identity: makeIssueSessionIdentity(actorId),
                },
                "REQ-R10-AUTH-POS",
                "2026-12-13T10:11:25Z",
              ),
            );
            b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                acceptedTask,
                "REQ-R10-ACC-POS",
                "2026-12-13T10:12:30Z",
              ),
            );
          });
          expect(pos.passed).toBe(true);
          expect(pos.liveAcceptanceEligible).toBe(true);
          expect(pos.canAutoRecordAcceptance).toBe(false);
          expect(pos.errors).toEqual([]);
        }

        // Negative: identity.actorId = TEST-DRIVER-02 while [4] has TEST-DRIVER-01
        const badActor = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                ...loginPayload,
                identity: makeIssueSessionIdentity("TEST-DRIVER-02"),
              },
              "REQ-R10-AUTH-NEG1",
              "2026-12-13T10:11:25Z",
            ),
          );
          b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              acceptedTask,
              "REQ-R10-ACC-NEG1",
              "2026-12-13T10:12:30Z",
            ),
          );
        });
        expect(badActor.passed).toBe(false);
        expect(badActor.liveAcceptanceEligible).toBe(false);
        expect(badActor.canAutoRecordAcceptance).toBe(false);
        expect(badActor.errors.length).toBeGreaterThan(0);

        // Negative: loginPayload + attachment [2] sr.binding_id="TEST-BIND-AND-01", sr.session_status="revoked"
        const revokedSessionSr = runRound9Case(
          (b) => {
            b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                loginPayload,
                "REQ-R10-AUTH-REV",
                "2026-12-13T10:11:25Z",
              ),
            );
          },
          (idx, p) => {
            if (idx === 2) {
              const sr = p.server_readback as Record<string, unknown>;
              sr.binding_id = "TEST-BIND-AND-01";
              sr.session_status = "revoked";
              return true;
            }
            return false;
          },
        );
        expect(revokedSessionSr.passed).toBe(false);
        expect(revokedSessionSr.liveAcceptanceEligible).toBe(false);
        expect(revokedSessionSr.canAutoRecordAcceptance).toBe(false);
        expect(revokedSessionSr.errors.length).toBeGreaterThan(0);

        // Negative: [2] replaced with completed task payload instead of login response
        const nonLoginTask = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                ...acceptedTask,
                status: "completed",
                completedAt: "2026-12-13T10:13:30Z",
                proof: { photos: ["TEST-PHOTO-AND-01"] },
              },
              "REQ-R10-AUTH-TASK",
              "2026-12-13T10:11:25Z",
            ),
          );
        });
        expect(nonLoginTask.passed).toBe(false);
        expect(nonLoginTask.liveAcceptanceEligible).toBe(false);
        expect(nonLoginTask.canAutoRecordAcceptance).toBe(false);
        expect(nonLoginTask.errors.length).toBeGreaterThan(0);
      });

      it("3. enforces push deliveryStatus, deliveredAt window/meta, and deviceReceiptObserved on both observation and sr", () => {
        const validPush = {
          pushEventId: "PUSH-ANDROID-001",
          deliveryStatus: "delivered",
          deliveredAt: "2026-12-13T10:18:24Z",
          deviceReceiptObserved: true,
        };

        // Positive controls: observation envelope and attachment sr
        const posObs = runRound9Case((b) => {
          b.scenarios[16]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              validPush,
              "REQ-R10-PUSH-OBS",
              "2026-12-13T10:18:30Z",
            ),
          );
        });
        expect(posObs.passed).toBe(true);
        expect(posObs.errors).toEqual([]);

        const posSr = runRound9Case(undefined, (idx, p) => {
          if (idx === 16) {
            const sr = p.server_readback as Record<string, unknown>;
            Object.assign(
              sr,
              deepToSnake(validPush) as Record<string, unknown>,
            );
            return true;
          }
          return false;
        });
        expect(posSr.passed).toBe(true);
        expect(posSr.errors).toEqual([]);

        const negativeVariants: Array<Record<string, unknown>> = [
          { ...validPush, deliveryStatus: "pending", deliveredAt: null },
          { ...validPush, deliveryStatus: "not_delivered", deliveredAt: null },
          { ...validPush, deliveredAt: "2026-12-13T10:35:30Z" },
          { ...validPush, deviceReceiptObserved: false },
        ];

        for (const variant of negativeVariants) {
          const negObs = runRound9Case((b) => {
            b.scenarios[16]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                variant,
                "REQ-R10-PUSH-NEG-OBS",
                "2026-12-13T10:18:30Z",
              ),
            );
          });
          expect(negObs.passed).toBe(false);
          expect(negObs.liveAcceptanceEligible).toBe(false);
          expect(negObs.canAutoRecordAcceptance).toBe(false);
          expect(negObs.errors.length).toBeGreaterThan(0);

          const negSr = runRound9Case(undefined, (idx, p) => {
            if (idx === 16) {
              const sr = p.server_readback as Record<string, unknown>;
              Object.assign(
                sr,
                deepToSnake(variant) as Record<string, unknown>,
              );
              return true;
            }
            return false;
          });
          expect(negSr.passed).toBe(false);
          expect(negSr.liveAcceptanceEligible).toBe(false);
          expect(negSr.canAutoRecordAcceptance).toBe(false);
          expect(negSr.errors.length).toBeGreaterThan(0);
        }
      });

      it("4. correlates SOS clientEventId, originalTriggeredAt, serverReceivedAt across observation/sr/sos_detail and rejects missing sosEventId", () => {
        const makeSosWithClientEvent = () => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          return {
            ...base,
            event: {
              ...base.event,
              clientEventId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
            },
          };
        };

        // Positive control
        const pos = runRound9Case(
          (b) => {
            b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                makeSosWithClientEvent(),
                "REQ-R10-SOS-POS",
                "2026-12-13T10:19:45Z",
              ),
            );
          },
          (idx, p) => {
            if (idx === 18) {
              const sr = p.server_readback as Record<string, unknown>;
              sr.event = deepToSnake(makeSosWithClientEvent().event);
              return true;
            }
            return false;
          },
        );
        expect(pos.passed).toBe(true);
        expect(pos.errors).toEqual([]);

        const srEventMutations: Array<(ev: Record<string, unknown>) => void> = [
          (ev) => {
            ev.client_event_id = "f1e2d3c4-b5a6-4d7c-8e9f-0a1b2c3d4e5f";
          },
          (ev) => {
            ev.original_triggered_at = "2026-12-13T10:19:15Z";
          },
          (ev) => {
            ev.server_received_at = "2026-12-13T10:19:28Z";
          },
        ];

        for (const mutateEv of srEventMutations) {
          const neg = runRound9Case(
            (b) => {
              b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  makeSosWithClientEvent(),
                  "REQ-R10-SOS-NEG",
                  "2026-12-13T10:19:45Z",
                ),
              );
            },
            (idx, p) => {
              if (idx === 18) {
                const sr = p.server_readback as Record<string, unknown>;
                const ev = deepToSnake(
                  makeSosWithClientEvent().event,
                ) as Record<string, unknown>;
                mutateEv(ev);
                sr.event = ev;
                return true;
              }
              return false;
            },
          );
          expect(neg.passed).toBe(false);
          expect(neg.liveAcceptanceEligible).toBe(false);
          expect(neg.canAutoRecordAcceptance).toBe(false);
          expect(neg.errors.length).toBeGreaterThan(0);
        }

        // Negative: missing event.sosEventId and empty timeline
        const missingSosId = runRound9Case((b) => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          const evWithoutId = { ...base.event } as Record<string, unknown>;
          delete evWithoutId.sosEventId;
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              { event: evWithoutId, timeline: [] },
              "REQ-R10-SOS-NOID",
              "2026-12-13T10:19:45Z",
            ),
          );
        });
        expect(missingSosId.passed).toBe(false);
        expect(missingSosId.liveAcceptanceEligible).toBe(false);
        expect(missingSosId.canAutoRecordAcceptance).toBe(false);
        expect(missingSosId.errors.length).toBeGreaterThan(0);
      });

      it("5. allows historical revoked prior-platform bindings in GET profile deviceBindings while still rejecting active or reused bindings", () => {
        const runCrossPlatformProfile = (
          androidDeviceId: string,
          iosDeviceId: string,
          includeAndroidHistoryInIosProfile: boolean,
          androidHistoryActive = false,
          reuseAndroidInIos = false,
        ) => {
          const androidAuth = {
            ...loginPayload,
            bindingId: "TEST-BIND-AND-01",
            deviceId: androidDeviceId,
            driverId: "TEST-DRIVER-01",
            issuedAt: "2026-12-13T10:11:25Z",
          };
          const iosAuth = {
            bindingId: reuseAndroidInIos
              ? "TEST-BIND-AND-01"
              : "TEST-BIND-IOS-01",
            deviceId: reuseAndroidInIos ? androidDeviceId : iosDeviceId,
            driverId: "TEST-DRIVER-01",
            issuedAt: "2026-12-13T10:26:25Z",
          };
          const androidBindingSummary = {
            bindingId: "TEST-BIND-AND-01",
            deviceId: androidDeviceId,
            deviceLabel: null,
            status: androidHistoryActive ? "active" : "revoked",
            issuedAt: "2026-12-13T10:11:25Z",
            refreshedAt: androidHistoryActive
              ? "2026-12-13T10:20:25Z"
              : "2026-12-13T10:20:25Z",
            revokedAt: androidHistoryActive ? null : "2026-12-13T10:20:25Z",
          };
          const androidBindingRevoked = {
            ...androidBindingSummary,
            status: "revoked",
            revokedAt: "2026-12-13T10:20:25Z",
          };
          const iosBindingSummary = {
            bindingId: iosAuth.bindingId,
            deviceId: iosAuth.deviceId,
            deviceLabel: null,
            status: "revoked",
            issuedAt: "2026-12-13T10:26:25Z",
            refreshedAt: "2026-12-13T10:35:25Z",
            revokedAt: "2026-12-13T10:35:25Z",
          };
          return runRound9Case((b) => {
            b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                androidAuth,
                "REQ-R10-AND-AUTH",
                "2026-12-13T10:11:25Z",
              ),
            );
            b.scenarios[3]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                iosAuth,
                "REQ-R10-IOS-AUTH",
                "2026-12-13T10:26:25Z",
              ),
            );
            b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  driverId: "TEST-DRIVER-01",
                  deviceBindings: [androidBindingRevoked],
                  updatedAt: "2026-12-13T10:20:25Z",
                },
                "REQ-R10-AND-PROF",
                "2026-12-13T10:20:30Z",
              ),
            );
            b.scenarios[21]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  driverId: "TEST-DRIVER-01",
                  deviceBindings: includeAndroidHistoryInIosProfile
                    ? [iosBindingSummary, androidBindingSummary]
                    : [iosBindingSummary],
                  updatedAt: "2026-12-13T10:35:25Z",
                },
                "REQ-R10-IOS-PROF",
                "2026-12-13T10:35:30Z",
              ),
            );
          });
        };

        // Positive baseline without cross-platform history (TEST-DEVICE-A / TEST-DEVICE-B)
        const basePos = runCrossPlatformProfile(
          "TEST-DEVICE-A",
          "TEST-DEVICE-B",
          false,
        );
        expect(basePos.passed).toBe(true);
        expect(basePos.errors).toEqual([]);

        // Positive with historical revoked Android binding in iOS profile (TEST-DEVICE-A / TEST-DEVICE-B)
        const histPosCustomIds = runCrossPlatformProfile(
          "TEST-DEVICE-A",
          "TEST-DEVICE-B",
          true,
        );
        expect(histPosCustomIds.passed).toBe(true);
        expect(histPosCustomIds.liveAcceptanceEligible).toBe(true);
        expect(histPosCustomIds.errors).toEqual([]);

        // Positive with historical revoked Android binding using device aliases (driver-android-01 / driver-ios-01)
        const histPosAliases = runCrossPlatformProfile(
          "driver-android-01",
          "driver-ios-01",
          true,
        );
        expect(histPosAliases.passed).toBe(true);
        expect(histPosAliases.liveAcceptanceEligible).toBe(true);
        expect(histPosAliases.errors).toEqual([]);

        // Negative: Android binding still active in iOS profile must fail
        const activeHistoryCustom = runCrossPlatformProfile(
          "TEST-DEVICE-A",
          "TEST-DEVICE-B",
          true,
          true,
        );
        expect(activeHistoryCustom.passed).toBe(false);
        expect(activeHistoryCustom.liveAcceptanceEligible).toBe(false);
        expect(activeHistoryCustom.canAutoRecordAcceptance).toBe(false);

        const activeHistoryAlias = runCrossPlatformProfile(
          "driver-android-01",
          "driver-ios-01",
          true,
          true,
        );
        expect(activeHistoryAlias.passed).toBe(false);
        expect(activeHistoryAlias.liveAcceptanceEligible).toBe(false);
        expect(activeHistoryAlias.canAutoRecordAcceptance).toBe(false);

        // Negative: true cross-platform reuse in iOS auth/profile must still fail
        const trueReuse = runCrossPlatformProfile(
          "TEST-DEVICE-A",
          "TEST-DEVICE-B",
          false,
          false,
          true,
        );
        expect(trueReuse.passed).toBe(false);
        expect(trueReuse.liveAcceptanceEligible).toBe(false);
        expect(trueReuse.errors.map((e) => e.code)).toContain(
          "CROSS_PLATFORM_BINDING_REUSE",
        );
      });

      it("6. detects and redacts unredacted waypoints/address inside JSON observation strings and diagnostics while preserving [REDACTED]", () => {
        const envelopeWithAddress = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              taskId: "TASK-AND-001",
              orderId: "TEST-ORDER-AND-001",
              status: "accepted",
              acceptedAt: "2026-12-13T10:12:10Z",
              driverId: "TEST-DRIVER-01",
              waypoints: [
                {
                  sequence: 1,
                  label: "Pickup",
                  address: "TEST-ADDRESS-123",
                  lat: null,
                  lng: null,
                  arrivedAt: null,
                  departedAt: null,
                },
              ],
            },
            "REQ-R10-WAYPOINTS",
            "2026-12-13T10:12:30Z",
          ),
        );

        // Negative 1: JSON string observation on [4] must fail with SENSITIVE_DATA_LEAK
        const obsLeak = runRound9Case((b) => {
          b.scenarios[4]!.observed_server_or_recipient = envelopeWithAddress;
        });
        expect(obsLeak.passed).toBe(false);
        expect(obsLeak.liveAcceptanceEligible).toBe(false);
        expect(obsLeak.canAutoRecordAcceptance).toBe(false);
        expect(obsLeak.errors.map((e) => e.code)).toContain(
          "SENSITIVE_DATA_LEAK",
        );
        expect(obsLeak.sensitiveLeaks.length).toBeGreaterThan(0);

        // Negative 2: unverifiedDeclarations message containing JSON envelope must not echo address
        expect(redactDriverEvidenceText(envelopeWithAddress)).not.toContain(
          "TEST-ADDRESS-123",
        );
        const declLeak = runRound9Case((b) => {
          b.unverifiedDeclarations = [
            {
              gate: "bundle",
              path: "$",
              code: "ADDRESS_LEAK",
              blocksLiveAcceptance: true,
              message: envelopeWithAddress,
            },
          ];
        });
        expect(declLeak.passed).toBe(false);
        expect(declLeak.canAutoRecordAcceptance).toBe(false);
        const summary = formatEvaluationFailureSummary(declLeak);
        expect(summary).not.toContain("TEST-ADDRESS-123");
        for (const err of declLeak.errors) {
          expect(err.message).not.toContain("TEST-ADDRESS-123");
        }
        for (const item of declLeak.unverifiedItems) {
          expect(item.message).not.toContain("TEST-ADDRESS-123");
        }

        // Positive control: waypoints="[REDACTED]" in JSON envelope passes cleanly
        const redactedEnvelope = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              taskId: "TASK-AND-001",
              orderId: "TEST-ORDER-AND-001",
              status: "accepted",
              acceptedAt: "2026-12-13T10:12:10Z",
              driverId: "TEST-DRIVER-01",
              waypoints: "[REDACTED]",
            },
            "REQ-R10-WAYPOINTS-POS",
            "2026-12-13T10:12:30Z",
          ),
        );
        expect(redactDriverEvidenceText(redactedEnvelope)).toBe(
          redactedEnvelope,
        );
        const pos = runRound9Case((b) => {
          b.scenarios[4]!.observed_server_or_recipient = redactedEnvelope;
        });
        expect(pos.passed).toBe(true);
        expect(pos.liveAcceptanceEligible).toBe(true);
        expect(pos.canAutoRecordAcceptance).toBe(false);
        expect(pos.sensitiveLeaks).toEqual([]);
        expect(pos.errors).toEqual([]);
      });
    });

    describe("Round-11 Codex review remediations", () => {
      it("1. validates SOS receipt correlation across event and receipt while preserving duplicate=true replay", () => {
        const makeSosWithReceipt = (duplicate = true) => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          const fullEvent = {
            ...base.event,
            clientEventId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
            eventNo: "SOS-20261213101920-AND001",
            incidentId: "INC-AND-001",
            createdAt: "2026-12-13T10:19:20Z",
            fleetReportConfirmedAt: "2026-12-13T10:19:20Z",
          };
          return {
            event: fullEvent,
            receipt: {
              sosEventId: fullEvent.sosEventId,
              incidentId: fullEvent.incidentId,
              clientEventId: fullEvent.clientEventId,
              eventNo: fullEvent.eventNo,
              duplicate,
              serverReceivedAt: fullEvent.serverReceivedAt,
              fleetReportConfirmedAt: fullEvent.fleetReportConfirmedAt,
            },
            timeline: [
              {
                timelineId: "TL-AND-000",
                sosEventId: "SOS-ANDROID-001",
                eventType: "incident_created",
                actorType: "system",
                actorId: "system.driver-sos",
                occurredAt: "2026-12-13T10:19:20Z",
                recordedAt: "2026-12-13T10:19:20Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  eventNo: fullEvent.eventNo,
                },
              },
              {
                ...base.timeline[0]!,
                payload: {
                  ...(base.timeline[0]!.payload as Record<string, unknown>),
                  incidentId: fullEvent.incidentId,
                },
              },
              {
                timelineId: "TL-AND-003",
                sosEventId: "SOS-ANDROID-001",
                eventType: "investigation_started",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-004",
                sosEventId: "SOS-ANDROID-001",
                eventType: "resolved",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                ...base.timeline[1]!,
                payload: {
                  ...(base.timeline[1]!.payload as Record<string, unknown>),
                  incidentId: fullEvent.incidentId,
                },
              },
            ],
          };
        };

        // Positive controls: observation envelope with duplicate=true and merged into sr
        const posObs = runRound9Case((b) => {
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeSosWithReceipt(true),
              "REQ-R11-SOS-POS-OBS",
              "2026-12-13T10:19:45Z",
            ),
          );
        });
        expect(posObs.passed).toBe(true);
        expect(posObs.errors).toEqual([]);

        const posSr = runRound9Case(
          (b) => {
            b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                makeSosWithReceipt(true),
                "REQ-R11-SOS-POS-SR",
                "2026-12-13T10:19:45Z",
              ),
            );
          },
          (idx, p) => {
            if (idx === 18) {
              const sr = p.server_readback as Record<string, unknown>;
              const data = makeSosWithReceipt(true);
              sr.event = deepToSnake(data.event);
              sr.receipt = deepToSnake(data.receipt);
              return true;
            }
            return false;
          },
        );
        expect(posSr.passed).toBe(true);
        expect(posSr.errors).toEqual([]);

        const receiptMutations: Array<(r: Record<string, unknown>) => void> = [
          (r) => {
            r.sosEventId = "SOS-IOS-001";
          },
          (r) => {
            r.clientEventId = "f1e2d3c4-b5a6-4d7c-8e9f-0a1b2c3d4e5f";
          },
          (r) => {
            r.incidentId = "INC-OTHER-999";
          },
          (r) => {
            r.eventNo = "SOS-20261213101920-OTH999";
          },
          (r) => {
            r.serverReceivedAt = "2026-12-13T10:19:28Z";
          },
          (r) => {
            r.fleetReportConfirmedAt = "2026-12-13T10:19:04Z";
          },
        ];

        for (const mutateReceipt of receiptMutations) {
          const negObsPayload = makeSosWithReceipt(true);
          mutateReceipt(
            negObsPayload.receipt as unknown as Record<string, unknown>,
          );
          const negObs = runRound9Case((b) => {
            b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                negObsPayload,
                "REQ-R11-SOS-NEG-OBS",
                "2026-12-13T10:19:45Z",
              ),
            );
          });
          expect(negObs.passed).toBe(false);
          expect(negObs.liveAcceptanceEligible).toBe(false);
          expect(negObs.canAutoRecordAcceptance).toBe(false);
          expect(negObs.errors.length).toBeGreaterThan(0);

          const negSr = runRound9Case(
            (b) => {
              b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  makeSosWithReceipt(true),
                  "REQ-R11-SOS-NEG-SR",
                  "2026-12-13T10:19:45Z",
                ),
              );
            },
            (idx, p) => {
              if (idx === 18) {
                const sr = p.server_readback as Record<string, unknown>;
                const data = makeSosWithReceipt(true);
                mutateReceipt(
                  data.receipt as unknown as Record<string, unknown>,
                );
                sr.event = deepToSnake(data.event);
                sr.receipt = deepToSnake(data.receipt);
                return true;
              }
              return false;
            },
          );
          expect(negSr.passed).toBe(false);
          expect(negSr.liveAcceptanceEligible).toBe(false);
          expect(negSr.canAutoRecordAcceptance).toBe(false);
          expect(negSr.errors.length).toBeGreaterThan(0);
        }
      });

      it("2. rejects cross-platform SOS (driver_id, client_event_id) and timeline_id reuse while allowing same clientEventId across distinct drivers", () => {
        const makeAndroidSos = (clientEventId: string) => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          return {
            ...base,
            event: {
              ...base.event,
              clientEventId,
            },
          };
        };
        const makeIosSos = (
          driverId: string,
          clientEventId: string,
          timelineId: string,
        ) => ({
          event: {
            sosEventId: "SOS-IOS-001",
            driverId,
            clientEventId,
            status: "closed",
            offlineAtTrigger: true,
            originalTriggeredAt: "2026-12-13T10:34:05Z",
            serverReceivedAt: "2026-12-13T10:34:20Z",
            dutyAcknowledgement: {
              acknowledgedAt: "2026-12-13T10:34:30Z",
              acknowledgedByActorId: "DUTY-TEST-01",
            },
            updatedAt: "2026-12-13T10:34:40Z",
          },
          timeline: [
            {
              timelineId,
              sosEventId: "SOS-IOS-001",
              eventType: "duty_acknowledged",
              actorType: "ops",
              actorId: "DUTY-TEST-01",
              occurredAt: "2026-12-13T10:34:30Z",
              recordedAt: "2026-12-13T10:34:30Z",
              payload: {},
            },
            {
              timelineId: `${timelineId}-CLOSED`,
              sosEventId: "SOS-IOS-001",
              eventType: "closed",
              actorType: "system",
              actorId: "system.incident-sync",
              occurredAt: "2026-12-13T10:34:40Z",
              recordedAt: "2026-12-13T10:34:40Z",
              payload: { incidentStatus: "closed" },
            },
          ],
        });

        const clientUuidA = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
        const clientUuidB = "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e";

        const runPair = (
          iosDriverId: string,
          iosClientEventId: string,
          iosTimelineId: string,
        ) =>
          runRound9Case((b) => {
            b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                makeAndroidSos(clientUuidA),
                "REQ-R11-SOS-AND",
                "2026-12-13T10:19:45Z",
              ),
            );
            b.scenarios[19]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                makeIosSos(iosDriverId, iosClientEventId, iosTimelineId),
                "REQ-R11-SOS-IOS",
                "2026-12-13T10:34:45Z",
              ),
            );
          });

        // Positive 1: same driver with distinct clientEventId and distinct timelineId
        const posSameDriver = runPair(
          "TEST-DRIVER-01",
          clientUuidB,
          "TL-IOS-001",
        );
        expect(posSameDriver.passed).toBe(true);
        expect(posSameDriver.errors).toEqual([]);

        // Positive 2: different drivers may share clientEventId when timelineId is distinct
        const posDiffDriver = runPair(
          "TEST-DRIVER-02",
          clientUuidA,
          "TL-IOS-001",
        );
        expect(posDiffDriver.passed).toBe(true);
        expect(posDiffDriver.errors).toEqual([]);

        // Negative 1: same driver reusing clientEventId across platforms
        const negSameDriverClientReuse = runPair(
          "TEST-DRIVER-01",
          clientUuidA,
          "TL-IOS-001",
        );
        expect(negSameDriverClientReuse.passed).toBe(false);
        expect(negSameDriverClientReuse.liveAcceptanceEligible).toBe(false);
        expect(negSameDriverClientReuse.canAutoRecordAcceptance).toBe(false);
        expect(negSameDriverClientReuse.errors.length).toBeGreaterThan(0);

        // Negative 2: same driver reusing timelineId across platforms
        const negSameDriverTlReuse = runPair(
          "TEST-DRIVER-01",
          clientUuidB,
          "TL-AND-001",
        );
        expect(negSameDriverTlReuse.passed).toBe(false);
        expect(negSameDriverTlReuse.liveAcceptanceEligible).toBe(false);
        expect(negSameDriverTlReuse.canAutoRecordAcceptance).toBe(false);
        expect(negSameDriverTlReuse.errors.length).toBeGreaterThan(0);

        // Negative 3: different drivers reusing timelineId across platforms
        const negDiffDriverTlReuse = runPair(
          "TEST-DRIVER-02",
          clientUuidB,
          "TL-AND-001",
        );
        expect(negDiffDriverTlReuse.passed).toBe(false);
        expect(negDiffDriverTlReuse.liveAcceptanceEligible).toBe(false);
        expect(negDiffDriverTlReuse.canAutoRecordAcceptance).toBe(false);
        expect(negDiffDriverTlReuse.errors.length).toBeGreaterThan(0);
      });

      it("3. enforces shared observation platform/version/scenario metadata and push delivery vs readback chronology", () => {
        const validPush = {
          pushEventId: "PUSH-ANDROID-001",
          deliveryStatus: "delivered",
          deliveredAt: "2026-12-13T10:18:24Z",
          deviceReceiptObserved: true,
        };

        // Positive controls: matching binding metadata in obs & client, and aligned push delivery/readback timestamps
        const posMeta = runRound9Case((b) => {
          const basePushMeta = {
            ...validPush,
            platform: "ANDROID",
            sourceSha: ARTIFACT_SOURCE_SHA,
            observedRuntimeSha: LIVE_RUNTIME_SHA,
            scenario: "push_notification_delivery",
          };
          b.scenarios[16]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              basePushMeta,
              "REQ-R11-PUSH-META-POS-OBS",
              "2026-12-13T10:18:30Z",
            ),
          );
          b.scenarios[16]!.observed_client = JSON.stringify(
            toSnakeCaseApiEnvelope(
              basePushMeta,
              "REQ-R11-PUSH-META-POS-CLI",
              "2026-12-13T10:18:28Z",
            ),
          );
        });
        expect(posMeta.passed).toBe(true);
        expect(posMeta.errors).toEqual([]);

        const posChrono = runRound9Case(
          (b) => {
            b.scenarios[16]!.push_detail = {
              ...b.scenarios[16]!.push_detail!,
              delivered_at_utc: "2026-12-13T10:18:24Z",
            };
            b.scenarios[16]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                validPush,
                "REQ-R11-PUSH-CHRONO-POS",
                "2026-12-13T10:18:30Z",
              ),
            );
          },
          (idx, p) => {
            if (idx === 16) {
              const sr = p.server_readback as Record<string, unknown>;
              Object.assign(
                sr,
                deepToSnake(validPush) as Record<string, unknown>,
              );
              return true;
            }
            return false;
          },
        );
        expect(posChrono.passed).toBe(true);
        expect(posChrono.errors).toEqual([]);

        const metadataMismatches: Array<Record<string, unknown>> = [
          { platform: "IOS" },
          { sourceSha: CHECKER_SHA },
          { observedRuntimeSha: CHECKER_SHA },
          { scenario: "device_reboot_recovery" },
        ];

        for (const extra of metadataMismatches) {
          const envelope = JSON.stringify(
            toSnakeCaseApiEnvelope(
              { ...validPush, ...extra },
              "REQ-R11-PUSH-META-NEG",
              "2026-12-13T10:18:30Z",
            ),
          );
          const negServer = runRound9Case((b) => {
            b.scenarios[16]!.observed_server_or_recipient = envelope;
          });
          expect(negServer.passed).toBe(false);
          expect(negServer.liveAcceptanceEligible).toBe(false);
          expect(negServer.canAutoRecordAcceptance).toBe(false);
          expect(negServer.errors.length).toBeGreaterThan(0);

          const negClient = runRound9Case((b) => {
            b.scenarios[16]!.observed_client = envelope;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.length).toBeGreaterThan(0);
        }

        // Negative: observation deliveredAt=10:18:24Z vs sr.delivered_at=10:18:38Z
        const negSrDeliveredDivergence = runRound9Case(
          (b) => {
            b.scenarios[16]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                validPush,
                "REQ-R11-PUSH-DIV",
                "2026-12-13T10:18:30Z",
              ),
            );
          },
          (idx, p) => {
            if (idx === 16) {
              const sr = p.server_readback as Record<string, unknown>;
              Object.assign(
                sr,
                deepToSnake({
                  ...validPush,
                  deliveredAt: "2026-12-13T10:18:38Z",
                }) as Record<string, unknown>,
              );
              return true;
            }
            return false;
          },
        );
        expect(negSrDeliveredDivergence.passed).toBe(false);
        expect(negSrDeliveredDivergence.liveAcceptanceEligible).toBe(false);
        expect(negSrDeliveredDivergence.canAutoRecordAcceptance).toBe(false);
        expect(negSrDeliveredDivergence.errors.length).toBeGreaterThan(0);

        // Negative: push_detail.delivered_at_utc=10:18:40Z while sr.observed_at_utc=10:18:15Z
        const negSrBeforeDelivery = runRound9Case(
          (b) => {
            b.scenarios[16]!.push_detail = {
              ...b.scenarios[16]!.push_detail!,
              delivered_at_utc: "2026-12-13T10:18:40Z",
            };
          },
          (idx, p) => {
            if (idx === 16) {
              const sr = p.server_readback as Record<string, unknown>;
              sr.observed_at_utc = "2026-12-13T10:18:15Z";
              return true;
            }
            return false;
          },
        );
        expect(negSrBeforeDelivery.passed).toBe(false);
        expect(negSrBeforeDelivery.liveAcceptanceEligible).toBe(false);
        expect(negSrBeforeDelivery.canAutoRecordAcceptance).toBe(false);
        expect(negSrBeforeDelivery.errors.length).toBeGreaterThan(0);
      });

      it("4. rejects empty nested task/identity payloads, contradictory embedded detail objects, and negative scenario flags", () => {
        const validPermissionsDetail = {
          location: { denied_observed: true, regranted_observed: true },
          camera: { denied_observed: true, regranted_observed: true },
          notifications: { denied_observed: true, regranted_observed: true },
        };

        // Positive control: valid permissions_detail in [0] observations passes
        const posPerms = runRound9Case((b) => {
          b.scenarios[0]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              { permissions_detail: validPermissionsDetail },
              "REQ-R11-PERM-POS-OBS",
              "2026-12-13T10:10:30Z",
            ),
          );
          b.scenarios[0]!.observed_client = JSON.stringify(
            toSnakeCaseApiEnvelope(
              { permissions_detail: validPermissionsDetail },
              "REQ-R11-PERM-POS-CLI",
              "2026-12-13T10:10:25Z",
            ),
          );
        });
        expect(posPerms.passed).toBe(true);
        expect(posPerms.errors).toEqual([]);

        // Negative 1: permissions_detail camera.regranted_observed=false in both ends
        const negPermsEnv = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              permissions_detail: {
                ...validPermissionsDetail,
                camera: { denied_observed: true, regranted_observed: false },
              },
            },
            "REQ-R11-PERM-NEG",
            "2026-12-13T10:10:30Z",
          ),
        );
        for (const field of [
          "observed_server_or_recipient",
          "observed_client",
        ] as const) {
          const res = runRound9Case((b) => {
            b.scenarios[0]![field] = negPermsEnv;
          });
          expect(res.passed).toBe(false);
          expect(res.liveAcceptanceEligible).toBe(false);
          expect(res.canAutoRecordAcceptance).toBe(false);
          expect(res.errors.length).toBeGreaterThan(0);
        }

        // Negative 2: [2] data={identity:{}}
        const negEmptyIdentity = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              { identity: {} },
              "REQ-R11-ID-EMPTY",
              "2026-12-13T10:11:25Z",
            ),
          );
        });
        expect(negEmptyIdentity.passed).toBe(false);
        expect(negEmptyIdentity.liveAcceptanceEligible).toBe(false);
        expect(negEmptyIdentity.canAutoRecordAcceptance).toBe(false);
        expect(negEmptyIdentity.errors.length).toBeGreaterThan(0);

        // Negative 3: [4]/[10]/[12]/[14] data={task:{}}
        const emptyTaskCases: Array<[number, string]> = [
          [4, "2026-12-13T10:12:30Z"],
          [10, "2026-12-13T10:15:30Z"],
          [12, "2026-12-13T10:16:30Z"],
          [14, "2026-12-13T10:17:30Z"],
        ];
        for (const [idx, ts] of emptyTaskCases) {
          const negEmptyTask = runRound9Case((b) => {
            b.scenarios[idx]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope({ task: {} }, `REQ-R11-TASK-${idx}`, ts),
            );
          });
          expect(negEmptyTask.passed).toBe(false);
          expect(negEmptyTask.liveAcceptanceEligible).toBe(false);
          expect(negEmptyTask.canAutoRecordAcceptance).toBe(false);
          expect(negEmptyTask.errors.length).toBeGreaterThan(0);
        }

        // Negative 4: [10] sr.lifecycle_detail duplicate_detected=true and direct sr.duplicate_detected=true
        const negSrLifecycleNested = runRound9Case(undefined, (idx, p) => {
          if (idx === 10) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.lifecycle_detail = {
              ...(p.lifecycle_detail as Record<string, unknown>),
              duplicate_detected: true,
            };
            return true;
          }
          return false;
        });
        expect(negSrLifecycleNested.passed).toBe(false);
        expect(negSrLifecycleNested.liveAcceptanceEligible).toBe(false);
        expect(negSrLifecycleNested.canAutoRecordAcceptance).toBe(false);
        expect(negSrLifecycleNested.errors.length).toBeGreaterThan(0);

        const negSrLifecycleDirect = runRound9Case(undefined, (idx, p) => {
          if (idx === 10) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.duplicate_detected = true;
            return true;
          }
          return false;
        });
        expect(negSrLifecycleDirect.passed).toBe(false);
        expect(negSrLifecycleDirect.liveAcceptanceEligible).toBe(false);
        expect(negSrLifecycleDirect.canAutoRecordAcceptance).toBe(false);
        expect(negSrLifecycleDirect.errors.length).toBeGreaterThan(0);

        // Negative 5: [18] sr.sos_detail production_emergency_not_triggered=false and direct sr flag
        const negSrSosNested = runRound9Case(undefined, (idx, p) => {
          if (idx === 18) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.sos_detail = {
              ...(p.sos_detail as Record<string, unknown>),
              production_emergency_not_triggered: false,
            };
            return true;
          }
          return false;
        });
        expect(negSrSosNested.passed).toBe(false);
        expect(negSrSosNested.liveAcceptanceEligible).toBe(false);
        expect(negSrSosNested.canAutoRecordAcceptance).toBe(false);
        expect(negSrSosNested.errors.length).toBeGreaterThan(0);

        const negSrSosDirect = runRound9Case(undefined, (idx, p) => {
          if (idx === 18) {
            const sr = p.server_readback as Record<string, unknown>;
            sr.production_emergency_not_triggered = false;
            return true;
          }
          return false;
        });
        expect(negSrSosDirect.passed).toBe(false);
        expect(negSrSosDirect.liveAcceptanceEligible).toBe(false);
        expect(negSrSosDirect.canAutoRecordAcceptance).toBe(false);
        expect(negSrSosDirect.errors.length).toBeGreaterThan(0);

        // Negative 6: [0] main scenario record with skipped=true, not_run=true, readback_observed=false
        for (const flagPatch of [
          { skipped: true },
          { not_run: true },
          { readback_observed: false },
        ] as Array<Record<string, unknown>>) {
          const negMainFlag = runRound9Case((b) => {
            Object.assign(
              b.scenarios[0] as unknown as Record<string, unknown>,
              flagPatch,
            );
          });
          expect(negMainFlag.passed).toBe(false);
          expect(negMainFlag.liveAcceptanceEligible).toBe(false);
          expect(negMainFlag.canAutoRecordAcceptance).toBe(false);
          expect(negMainFlag.errors.length).toBeGreaterThan(0);
        }
      });

      it("5. rejects active session_status/binding_status alongside sr.status=confirmed and rejects conflicting deviceId for same historical bindingId", () => {
        const bindingA = {
          bindingId: "TEST-BIND-AND-01",
          deviceId: "driver-android-01",
          deviceLabel: null,
          status: "revoked",
          issuedAt: "2026-12-13T10:11:25Z",
          refreshedAt: "2026-12-13T10:20:25Z",
          revokedAt: "2026-12-13T10:20:25Z",
        };

        const runWithCleanupSr = (srPatch?: Record<string, unknown>) =>
          runRound9Case(
            (b) => {
              b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  loginPayload,
                  "REQ-R11-CLN-AUTH",
                  "2026-12-13T10:11:25Z",
                ),
              );
              b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  {
                    driverId: "TEST-DRIVER-01",
                    deviceBindings: [bindingA],
                    updatedAt: "2026-12-13T10:20:25Z",
                  },
                  "REQ-R11-CLN-PROF",
                  "2026-12-13T10:20:30Z",
                ),
              );
            },
            (idx, p) => {
              if (idx === 20) {
                const sr = p.server_readback as Record<string, unknown>;
                sr.binding_id = "TEST-BIND-AND-01";
                sr.status = "confirmed";
                if (srPatch) {
                  Object.assign(sr, srPatch);
                }
                return true;
              }
              return false;
            },
          );

        // Positive control
        const pos = runWithCleanupSr();
        expect(pos.passed).toBe(true);
        expect(pos.errors).toEqual([]);

        // Negatives: sr.session_status="active" or sr.binding_status="active" alongside sr.status="confirmed"
        for (const activePatch of [
          { session_status: "active" },
          { binding_status: "active" },
        ] as Array<Record<string, unknown>>) {
          const neg = runWithCleanupSr(activePatch);
          expect(neg.passed).toBe(false);
          expect(neg.liveAcceptanceEligible).toBe(false);
          expect(neg.canAutoRecordAcceptance).toBe(false);
          expect(neg.errors.length).toBeGreaterThan(0);
        }

        // Negative: historical Android binding in [21] iOS profile keeps bindingId TEST-BIND-AND-01 but mutates deviceId to TEST-DEVICE-C
        const negHistoryDeviceSwap = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                ...loginPayload,
                deviceId: "TEST-DEVICE-A",
              },
              "REQ-R11-HIST-AND-AUTH",
              "2026-12-13T10:11:25Z",
            ),
          );
          b.scenarios[3]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                bindingId: "TEST-BIND-IOS-01",
                deviceId: "TEST-DEVICE-B",
                driverId: "TEST-DRIVER-01",
                issuedAt: "2026-12-13T10:26:25Z",
              },
              "REQ-R11-HIST-IOS-AUTH",
              "2026-12-13T10:26:25Z",
            ),
          );
          b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                driverId: "TEST-DRIVER-01",
                deviceBindings: [
                  {
                    ...bindingA,
                    deviceId: "TEST-DEVICE-A",
                  },
                ],
                updatedAt: "2026-12-13T10:20:25Z",
              },
              "REQ-R11-HIST-AND-PROF",
              "2026-12-13T10:20:30Z",
            ),
          );
          b.scenarios[21]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                driverId: "TEST-DRIVER-01",
                deviceBindings: [
                  {
                    bindingId: "TEST-BIND-IOS-01",
                    deviceId: "TEST-DEVICE-B",
                    deviceLabel: null,
                    status: "revoked",
                    issuedAt: "2026-12-13T10:26:25Z",
                    refreshedAt: "2026-12-13T10:35:25Z",
                    revokedAt: "2026-12-13T10:35:25Z",
                  },
                  {
                    ...bindingA,
                    deviceId: "TEST-DEVICE-C",
                  },
                ],
                updatedAt: "2026-12-13T10:35:25Z",
              },
              "REQ-R11-HIST-IOS-PROF",
              "2026-12-13T10:35:30Z",
            ),
          );
        });
        expect(negHistoryDeviceSwap.passed).toBe(false);
        expect(negHistoryDeviceSwap.liveAcceptanceEligible).toBe(false);
        expect(negHistoryDeviceSwap.canAutoRecordAcceptance).toBe(false);
        expect(negHistoryDeviceSwap.errors.length).toBeGreaterThan(0);
      });

      it("6. detects and redacts reverseGeocodedAddress, plateNo, and driver profile name fields with zero diagnostic echo while preserving [REDACTED] and build names", () => {
        const leakCases: Array<{
          token: string;
          applyToBundle: (b: DriverLiveEvidenceBundleInput) => string;
        }> = [
          {
            token: "TEST-STREET-789",
            applyToBundle: (b) => {
              const base = makeBaseSosWithDriver("TEST-DRIVER-01");
              const env = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  {
                    ...base,
                    event: {
                      ...base.event,
                      location: {
                        lat: "[REDACTED_COORDINATES]",
                        lng: "[REDACTED_COORDINATES]",
                        accuracyM: 12,
                        recordedAt: "2026-12-13T10:19:05Z",
                        reverseGeocodedAddress: "TEST-STREET-789",
                        geocodeProvider: "test",
                      },
                    },
                  },
                  "REQ-R11-PII-ADDR",
                  "2026-12-13T10:19:45Z",
                ),
              );
              b.scenarios[18]!.observed_server_or_recipient = env;
              return env;
            },
          },
          {
            token: "TEST-PLATE-789",
            applyToBundle: (b) => {
              const base = makeBaseSosWithDriver("TEST-DRIVER-01");
              const env = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  {
                    ...base,
                    event: {
                      ...base.event,
                      plateNo: "TEST-PLATE-789",
                    },
                  },
                  "REQ-R11-PII-PLATE",
                  "2026-12-13T10:19:45Z",
                ),
              );
              b.scenarios[18]!.observed_server_or_recipient = env;
              return env;
            },
          },
          {
            token: "TEST-DRIVER-FULLNAME-01",
            applyToBundle: (b) => {
              const env = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  {
                    driverId: "TEST-DRIVER-01",
                    name: "TEST-DRIVER-FULLNAME-01",
                    phone: "[REDACTED]",
                    email: "[REDACTED]",
                    photoUrl: null,
                    deviceBindings: [
                      {
                        bindingId: "TEST-BIND-IOS-01",
                        deviceId: "driver-ios-01",
                        deviceLabel: null,
                        status: "revoked",
                        issuedAt: "2026-12-13T10:26:25Z",
                        refreshedAt: "2026-12-13T10:35:25Z",
                        revokedAt: "2026-12-13T10:35:25Z",
                      },
                    ],
                    updatedAt: "2026-12-13T10:35:25Z",
                  },
                  "REQ-R11-PII-NAME",
                  "2026-12-13T10:35:30Z",
                ),
              );
              b.scenarios[21]!.observed_server_or_recipient = env;
              return env;
            },
          },
          {
            token: "TEST-SURNAME-01",
            applyToBundle: (b) => {
              const env = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  {
                    driverId: "TEST-DRIVER-01",
                    name: "[REDACTED]",
                    driverSurname: "TEST-SURNAME-01",
                    phone: "[REDACTED]",
                    email: "[REDACTED]",
                    photoUrl: null,
                    deviceBindings: [
                      {
                        bindingId: "TEST-BIND-IOS-01",
                        deviceId: "driver-ios-01",
                        deviceLabel: null,
                        status: "revoked",
                        issuedAt: "2026-12-13T10:26:25Z",
                        refreshedAt: "2026-12-13T10:35:25Z",
                        revokedAt: "2026-12-13T10:35:25Z",
                      },
                    ],
                    updatedAt: "2026-12-13T10:35:25Z",
                  },
                  "REQ-R11-PII-SURNAME",
                  "2026-12-13T10:35:30Z",
                ),
              );
              b.scenarios[21]!.observed_server_or_recipient = env;
              return env;
            },
          },
          {
            token: "TEST-EC-NAME-01",
            applyToBundle: (b) => {
              const env = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  {
                    driverId: "TEST-DRIVER-01",
                    name: "[REDACTED]",
                    phone: "[REDACTED]",
                    email: "[REDACTED]",
                    photoUrl: null,
                    emergencyContact: {
                      name: "TEST-EC-NAME-01",
                      phone: "[REDACTED]",
                      relationship: "family",
                    },
                    deviceBindings: [
                      {
                        bindingId: "TEST-BIND-IOS-01",
                        deviceId: "driver-ios-01",
                        deviceLabel: null,
                        status: "revoked",
                        issuedAt: "2026-12-13T10:26:25Z",
                        refreshedAt: "2026-12-13T10:35:25Z",
                        revokedAt: "2026-12-13T10:35:25Z",
                      },
                    ],
                    updatedAt: "2026-12-13T10:35:25Z",
                  },
                  "REQ-R11-PII-ECNAME",
                  "2026-12-13T10:35:30Z",
                ),
              );
              b.scenarios[21]!.observed_server_or_recipient = env;
              return env;
            },
          },
          {
            token: "TEST-ACCT-HOLDER-01",
            applyToBundle: (b) => {
              const env = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  {
                    driverId: "TEST-DRIVER-01",
                    name: "[REDACTED]",
                    phone: "[REDACTED]",
                    email: "[REDACTED]",
                    photoUrl: null,
                    bankAccount: {
                      bankName: "TEST-BANK-SYNTH-01",
                      accountName: "TEST-ACCT-HOLDER-01",
                      accountNumberMasked: "****0000",
                    },
                    deviceBindings: [
                      {
                        bindingId: "TEST-BIND-IOS-01",
                        deviceId: "driver-ios-01",
                        deviceLabel: null,
                        status: "revoked",
                        issuedAt: "2026-12-13T10:26:25Z",
                        refreshedAt: "2026-12-13T10:35:25Z",
                        revokedAt: "2026-12-13T10:35:25Z",
                      },
                    ],
                    updatedAt: "2026-12-13T10:35:25Z",
                  },
                  "REQ-R11-PII-ACCTNAME",
                  "2026-12-13T10:35:30Z",
                ),
              );
              b.scenarios[21]!.observed_server_or_recipient = env;
              return env;
            },
          },
        ];

        for (const item of leakCases) {
          let capturedEnvelope = "";
          const obsLeak = runRound9Case((b) => {
            capturedEnvelope = item.applyToBundle(b);
          });
          expect(obsLeak.passed).toBe(false);
          expect(obsLeak.liveAcceptanceEligible).toBe(false);
          expect(obsLeak.canAutoRecordAcceptance).toBe(false);
          expect(obsLeak.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(obsLeak.sensitiveLeaks.length).toBeGreaterThan(0);

          expect(redactDriverEvidenceText(capturedEnvelope)).not.toContain(
            item.token,
          );
          expect(
            JSON.stringify(
              redactDriverEvidenceObject(JSON.parse(capturedEnvelope)),
            ),
          ).not.toContain(item.token);

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "PII_LEAK",
                blocksLiveAcceptance: true,
                message: capturedEnvelope,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          const summary = formatEvaluationFailureSummary(declLeak);
          expect(summary).not.toContain(item.token);
          for (const err of declLeak.errors) {
            expect(err.message).not.toContain(item.token);
          }
          for (const uItem of declLeak.unverifiedItems) {
            expect(uItem.message).not.toContain(item.token);
          }
        }

        // Positive control: redacted fields + preserved build/project/profile names
        const redactedSos = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              ...makeBaseSosWithDriver("TEST-DRIVER-01"),
              event: {
                ...makeBaseSosWithDriver("TEST-DRIVER-01").event,
                plateNo: "[REDACTED]",
                location: {
                  lat: "[REDACTED_COORDINATES]",
                  lng: "[REDACTED_COORDINATES]",
                  accuracyM: 12,
                  recordedAt: "2026-12-13T10:19:05Z",
                  reverseGeocodedAddress: "[REDACTED]",
                  geocodeProvider: "test",
                },
              },
            },
            "REQ-R11-PII-POS-SOS",
            "2026-12-13T10:19:45Z",
          ),
        );
        const redactedProfile = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              driverId: "TEST-DRIVER-01",
              name: "[REDACTED]",
              driverSurname: "[REDACTED]",
              phone: "[REDACTED]",
              email: "[REDACTED]",
              photoUrl: null,
              emergencyContact: {
                name: "[REDACTED]",
                phone: "[REDACTED]",
                relationship: "family",
              },
              bankAccount: {
                bankName: "[REDACTED]",
                accountName: "[REDACTED]",
                accountNumberMasked: "****0000",
              },
              deviceBindings: [
                {
                  bindingId: "TEST-BIND-IOS-01",
                  deviceId: "driver-ios-01",
                  deviceLabel: null,
                  status: "revoked",
                  issuedAt: "2026-12-13T10:26:25Z",
                  refreshedAt: "2026-12-13T10:35:25Z",
                  revokedAt: "2026-12-13T10:35:25Z",
                },
              ],
              updatedAt: "2026-12-13T10:35:25Z",
            },
            "REQ-R11-PII-POS-PROF",
            "2026-12-13T10:35:30Z",
          ),
        );
        expect(redactDriverEvidenceText(redactedSos)).toBe(redactedSos);
        expect(redactDriverEvidenceText(redactedProfile)).toBe(redactedProfile);

        const posWithBuildNames = runRound9Case((b) => {
          b.scenarios[18]!.observed_server_or_recipient = redactedSos;
          b.scenarios[21]!.observed_server_or_recipient = redactedProfile;
          const androidBuild = b.buildReceipt!.builds![0]!;
          androidBuild.metadataComparison!.project!.name = "DRTS Driver App";
          androidBuild.artifactReadback!.inspection!.embedded_expo_config = {
            name: "DRTS Driver App",
            slug: EXPECTED_DRIVER_APP.slug,
            eas_project_id: EXPECTED_DRIVER_APP.projectId,
            version: EXPECTED_DRIVER_APP.appVersion,
            android_package: EXPECTED_DRIVER_APP.appIdentifier,
            android_version_code: EXPECTED_DRIVER_APP.androidVersionCode,
          };
          const iosBuild = b.buildReceipt!.builds![1]!;
          iosBuild.artifactReadback!.inspection!.provisioning_profile!.Name =
            "TEST-ADHOC-PROFILE";
          const redactedReceipt = redactDriverEvidenceObject(b.buildReceipt!);
          expect(
            redactedReceipt.builds![0]!.metadataComparison!.project!.name,
          ).toBe("DRTS Driver App");
          expect(
            redactedReceipt.builds![0]!.artifactReadback!.inspection!
              .embedded_expo_config!.name,
          ).toBe("DRTS Driver App");
          expect(
            redactedReceipt.builds![1]!.artifactReadback!.inspection!
              .provisioning_profile!.Name,
          ).toBe("TEST-ADHOC-PROFILE");
        });
        expect(posWithBuildNames.passed).toBe(true);
        expect(posWithBuildNames.liveAcceptanceEligible).toBe(true);
        expect(posWithBuildNames.canAutoRecordAcceptance).toBe(false);
        expect(posWithBuildNames.sensitiveLeaks).toEqual([]);
        expect(posWithBuildNames.errors).toEqual([]);
      });

      it("7. validates build terminalState timestamps against test windows and checks NATIVE-SIGNED-BUILD-READBACK-20261123 binding fields", () => {
        const attachValidReadbackBinding = (
          b: DriverLiveEvidenceBundleInput,
        ) => {
          b.buildReceipt!.builds![0]!.metadataComparison!.terminalState!.createdAt =
            "2026-12-13T09:40:00Z";
          b.buildReceipt!.builds![0]!.metadataComparison!.terminalState!.completedAt =
            "2026-12-13T09:50:00Z";
          b.buildReceipt!.builds![1]!.metadataComparison!.terminalState!.createdAt =
            "2026-12-13T09:40:00Z";
          b.buildReceipt!.builds![1]!.metadataComparison!.terminalState!.completedAt =
            "2026-12-13T09:50:00Z";
          b.buildReceipt!.downstreamCardBindings![
            "NATIVE-SIGNED-BUILD-READBACK-20261123"
          ] = {
            requiredAcceptanceKey:
              "actual_eas_builds_read_back_with_artifact_identity",
            targetBuildIds: [ANDROID_BUILD_ID, IOS_BUILD_ID],
            terminalStateReadBack: true,
            signedArtifactsVerified: true,
            status: "satisfied_by_hosted_eas_readback",
          };
        };

        // Positive control
        const pos = runRound9Case((b) => {
          attachValidReadbackBinding(b);
        });
        expect(pos.passed).toBe(true);
        expect(pos.errors).toEqual([]);

        // Negatives 1 & 2: builds[0] or builds[1] completedAt = 13:00:00Z (after test window / execution)
        for (const buildIdx of [0, 1] as const) {
          const negCompletedAt = runRound9Case((b) => {
            attachValidReadbackBinding(b);
            b.buildReceipt!.builds![
              buildIdx
            ]!.metadataComparison!.terminalState!.completedAt =
              "2026-12-13T13:00:00Z";
          });
          expect(negCompletedAt.passed).toBe(false);
          expect(negCompletedAt.liveAcceptanceEligible).toBe(false);
          expect(negCompletedAt.canAutoRecordAcceptance).toBe(false);
          expect(negCompletedAt.gates.native_build_candidate).toBe("fail");
          expect(negCompletedAt.errors.length).toBeGreaterThan(0);
        }

        // Negatives 3-6: contradictory NATIVE-SIGNED-BUILD-READBACK-20261123 binding fields
        const readbackBindingMutations: Array<Record<string, unknown>> = [
          { signedArtifactsVerified: false },
          { terminalStateReadBack: false },
          { status: "terminal_build_error_observed" },
          { targetBuildIds: [...KNOWN_HISTORICAL_ERRORED_BUILD_IDS] },
        ];
        for (const patch of readbackBindingMutations) {
          const negBinding = runRound9Case((b) => {
            attachValidReadbackBinding(b);
            Object.assign(
              b.buildReceipt!.downstreamCardBindings![
                "NATIVE-SIGNED-BUILD-READBACK-20261123"
              ]!,
              patch,
            );
          });
          expect(negBinding.passed).toBe(false);
          expect(negBinding.liveAcceptanceEligible).toBe(false);
          expect(negBinding.canAutoRecordAcceptance).toBe(false);
          expect(negBinding.gates.native_build_candidate).toBe("fail");
          expect(negBinding.errors.length).toBeGreaterThan(0);
        }
      });
    });

    describe("Round-12 Codex review remediations", () => {
      const toSnakeCaseApiErrorEnvelope = (
        code: string,
        message: string,
        details?: Record<string, unknown>,
        retryable = false,
      ): Record<string, unknown> => ({
        error: deepToSnake({
          code,
          message,
          ...(details !== undefined ? { details } : {}),
          retryable,
          traceId: "TRACE-R12-001",
        }),
      });

      const taskEnvelopePayload = {
        taskId: "TASK-AND-001",
        orderId: "TEST-ORDER-AND-001",
        status: "accepted",
        acceptedAt: "2026-12-13T10:12:10Z",
        driverId: "TEST-DRIVER-01",
      };

      const validPush = {
        pushEventId: "PUSH-ANDROID-001",
        deliveryStatus: "delivered",
        deliveredAt: "2026-12-13T10:18:24Z",
        deviceReceiptObserved: true,
      };

      it("1. parses, binds, and aggregates API envelopes inside attachment server_readback while preserving flat sr", () => {
        const mergeEnvelopeIntoSr = (
          targetIdx: number,
          envelope: Record<string, unknown>,
          mutateBundle?: (b: DriverLiveEvidenceBundleInput) => void,
        ) =>
          runRound9Case(mutateBundle, (idx, payload) => {
            if (idx !== targetIdx) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(sr, envelope);
            return true;
          });

        // Positive controls: flat sr (baseline), [4] merged task envelope, [16] merged push envelope
        const posFlat = runRound9Case();
        expect(posFlat.passed).toBe(true);
        expect(posFlat.liveAcceptanceEligible).toBe(true);
        expect(posFlat.canAutoRecordAcceptance).toBe(false);
        expect(posFlat.errors).toEqual([]);

        const posTaskEnv = mergeEnvelopeIntoSr(
          4,
          toSnakeCaseApiEnvelope(
            taskEnvelopePayload,
            "REQ-R12-TASK-POS",
            "2026-12-13T10:12:30Z",
          ),
        );
        expect(posTaskEnv.passed).toBe(true);
        expect(posTaskEnv.liveAcceptanceEligible).toBe(true);
        expect(posTaskEnv.canAutoRecordAcceptance).toBe(false);
        expect(posTaskEnv.errors).toEqual([]);

        const posPushEnv = mergeEnvelopeIntoSr(
          16,
          toSnakeCaseApiEnvelope(
            validPush,
            "REQ-R12-PUSH-POS",
            "2026-12-13T10:18:30Z",
          ),
        );
        expect(posPushEnv.passed).toBe(true);
        expect(posPushEnv.liveAcceptanceEligible).toBe(true);
        expect(posPushEnv.canAutoRecordAcceptance).toBe(false);
        expect(posPushEnv.errors).toEqual([]);

        // All 13 negative cases in attachment server_readback:
        const negativeEnvelopes: Array<{
          idx: number;
          envelope: Record<string, unknown>;
        }> = [
          // 1. [4] DRIVER_TASK_NOT_FOUND error envelope
          {
            idx: 4,
            envelope: toSnakeCaseApiErrorEnvelope(
              "DRIVER_TASK_NOT_FOUND",
              "Driver task was not found.",
            ),
          },
          // 2. [4] task.status = cancelled
          {
            idx: 4,
            envelope: toSnakeCaseApiEnvelope(
              { ...taskEnvelopePayload, status: "cancelled" },
              "REQ-R12-TASK-CANCEL",
              "2026-12-13T10:12:30Z",
            ),
          },
          // 3. [16] deliveryStatus = not_delivered & deliveredAt = null
          {
            idx: 16,
            envelope: toSnakeCaseApiEnvelope(
              {
                ...validPush,
                deliveryStatus: "not_delivered",
                deliveredAt: null,
              },
              "REQ-R12-PUSH-NOTDEL",
              "2026-12-13T10:18:30Z",
            ),
          },
          // 4. [16] platform = IOS
          {
            idx: 16,
            envelope: toSnakeCaseApiEnvelope(
              { ...validPush, platform: "IOS" },
              "REQ-R12-PUSH-PLAT",
              "2026-12-13T10:18:30Z",
            ),
          },
          // 5. [16] sourceSha = CHECKER_SHA
          {
            idx: 16,
            envelope: toSnakeCaseApiEnvelope(
              { ...validPush, sourceSha: CHECKER_SHA },
              "REQ-R12-PUSH-SRC",
              "2026-12-13T10:18:30Z",
            ),
          },
          // 6. [16] observedRuntimeSha = CHECKER_SHA
          {
            idx: 16,
            envelope: toSnakeCaseApiEnvelope(
              { ...validPush, observedRuntimeSha: CHECKER_SHA },
              "REQ-R12-PUSH-RUN",
              "2026-12-13T10:18:30Z",
            ),
          },
          // 7. [16] scenario = device_reboot_recovery
          {
            idx: 16,
            envelope: toSnakeCaseApiEnvelope(
              { ...validPush, scenario: "device_reboot_recovery" },
              "REQ-R12-PUSH-SCEN",
              "2026-12-13T10:18:30Z",
            ),
          },
          // 8-10. [4] data = null, {}, meta.timestamp = 10:00:00Z
          {
            idx: 4,
            envelope: {
              data: null,
              meta: {
                request_id: "REQ-R12-TASK-NULL",
                timestamp: "2026-12-13T10:12:30Z",
              },
            },
          },
          {
            idx: 4,
            envelope: {
              data: {},
              meta: {
                request_id: "REQ-R12-TASK-EMPTY",
                timestamp: "2026-12-13T10:12:30Z",
              },
            },
          },
          {
            idx: 4,
            envelope: toSnakeCaseApiEnvelope(
              taskEnvelopePayload,
              "REQ-R12-TASK-TS",
              "2026-12-13T10:00:00Z",
            ),
          },
          // 11-13. [16] data = null, {}, meta.timestamp = 10:00:00Z
          {
            idx: 16,
            envelope: {
              data: null,
              meta: {
                request_id: "REQ-R12-PUSH-NULL",
                timestamp: "2026-12-13T10:18:30Z",
              },
            },
          },
          {
            idx: 16,
            envelope: {
              data: {},
              meta: {
                request_id: "REQ-R12-PUSH-EMPTY",
                timestamp: "2026-12-13T10:18:30Z",
              },
            },
          },
          {
            idx: 16,
            envelope: toSnakeCaseApiEnvelope(
              validPush,
              "REQ-R12-PUSH-TS",
              "2026-12-13T10:00:00Z",
            ),
          },
        ];

        for (const item of negativeEnvelopes) {
          const res = mergeEnvelopeIntoSr(item.idx, item.envelope);
          expect(res.passed).toBe(false);
          expect(res.liveAcceptanceEligible).toBe(false);
          expect(res.canAutoRecordAcceptance).toBe(false);
          expect(res.errors.length).toBeGreaterThan(0);
        }

        // Cross-scenario aggregation check: [2] login TEST-DRIVER-01 vs [4] sr.data driverId TEST-DRIVER-02
        const crossDriverMismatch = mergeEnvelopeIntoSr(
          4,
          toSnakeCaseApiEnvelope(
            { ...taskEnvelopePayload, driverId: "TEST-DRIVER-02" },
            "REQ-R12-TASK-DRV",
            "2026-12-13T10:12:30Z",
          ),
          (b) => {
            b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                { ...loginPayload, driverId: "TEST-DRIVER-01" },
                "REQ-R12-AUTH-DRV",
                "2026-12-13T10:11:25Z",
              ),
            );
          },
        );
        expect(crossDriverMismatch.passed).toBe(false);
        expect(crossDriverMismatch.liveAcceptanceEligible).toBe(false);
        expect(crossDriverMismatch.canAutoRecordAcceptance).toBe(false);
        expect(crossDriverMismatch.errors.length).toBeGreaterThan(0);
      });

      it("2. validates receipt status and task_status/order_status separately across same-order scenarios", () => {
        const sameOrderIndices = [4, 6, 8, 10, 12, 14] as const;

        // Positive controls: receipt status (accepted/confirmed) alongside accepted task_status ("accepted") and order_status ("driver_accepted")
        for (const idx of sameOrderIndices) {
          const pos = runRound9Case(undefined, (i, payload) => {
            if (i !== idx) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            sr.task_status = "accepted";
            sr.order_status = "driver_accepted";
            return true;
          });
          expect(pos.passed).toBe(true);
          expect(pos.liveAcceptanceEligible).toBe(true);
          expect(pos.canAutoRecordAcceptance).toBe(false);
          expect(pos.errors).toEqual([]);
        }

        // 12 negative cases: sr.task_status = "cancelled" or sr.order_status = "rejected" alongside sr.status = accepted/confirmed
        for (const idx of sameOrderIndices) {
          for (const patch of [
            { task_status: "cancelled" },
            { order_status: "rejected" },
          ] as const) {
            const neg = runRound9Case(undefined, (i, payload) => {
              if (i !== idx) {
                return false;
              }
              const sr = payload.server_readback as Record<string, unknown>;
              Object.assign(sr, patch);
              return true;
            });
            expect(neg.passed).toBe(false);
            expect(neg.liveAcceptanceEligible).toBe(false);
            expect(neg.canAutoRecordAcceptance).toBe(false);
            expect(neg.errors.length).toBeGreaterThan(0);
          }
        }
      }, 15_000);

      it("3. rejects top-level bundle negative outcome/status and unrelated [0] permissions observations while preserving denied-then-regranted", () => {
        // Positive controls: top-level pass/verified and legitimate denied-then-regranted text
        const posTop = runRound9Case((b) => {
          (b as unknown as Record<string, unknown>).outcome = "pass";
          (b as unknown as Record<string, unknown>).status = "verified";
          b.scenarios[0]!.observed_client =
            "Location, camera, and notifications denied first, then regranted in OS settings";
        });
        expect(posTop.passed).toBe(true);
        expect(posTop.liveAcceptanceEligible).toBe(true);
        expect(posTop.canAutoRecordAcceptance).toBe(false);
        expect(posTop.errors).toEqual([]);

        // 3 negative top-level bundle outcome/status cases
        for (const patch of [
          { outcome: "fail" },
          { outcome: "not_run" },
          { status: "failed" },
        ] as const) {
          const negTop = runRound9Case((b) => {
            Object.assign(b as unknown as Record<string, unknown>, patch);
          });
          expect(negTop.passed).toBe(false);
          expect(negTop.liveAcceptanceEligible).toBe(false);
          expect(negTop.canAutoRecordAcceptance).toBe(false);
          expect(negTop.errors.length).toBeGreaterThan(0);
        }

        // Positive controls for [0] permissions JSON envelope in observed_client, observed_server_or_recipient, and both
        const positions = ["client", "server", "both"] as const;
        for (const posTarget of positions) {
          const posPerm = runRound9Case((b) => {
            if (posTarget === "client" || posTarget === "both") {
              b.scenarios[0]!.observed_client = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  { permissions_detail: b.scenarios[0]!.permissions_detail },
                  "REQ-R12-PERM-POS-CLI",
                  "2026-12-13T10:10:25Z",
                ),
              );
            }
            if (posTarget === "server" || posTarget === "both") {
              b.scenarios[0]!.observed_server_or_recipient = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  { permissions_detail: b.scenarios[0]!.permissions_detail },
                  "REQ-R12-PERM-POS-OBS",
                  "2026-12-13T10:10:30Z",
                ),
              );
            }
          });
          expect(posPerm.passed).toBe(true);
          expect(posPerm.liveAcceptanceEligible).toBe(true);
          expect(posPerm.canAutoRecordAcceptance).toBe(false);
          expect(posPerm.errors).toEqual([]);
        }

        // 6 negative cases for [0]: unrelated object or order-acceptance task in client, server, or both
        for (const posTarget of positions) {
          for (const badData of [
            { unrelated: "other-data" },
            taskEnvelopePayload,
          ]) {
            const negPerm = runRound9Case((b) => {
              const envStr = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  badData,
                  "REQ-R12-PERM-NEG",
                  "2026-12-13T10:10:30Z",
                ),
              );
              if (posTarget === "client" || posTarget === "both") {
                b.scenarios[0]!.observed_client = envStr;
              }
              if (posTarget === "server" || posTarget === "both") {
                b.scenarios[0]!.observed_server_or_recipient = envStr;
              }
            });
            expect(negPerm.passed).toBe(false);
            expect(negPerm.liveAcceptanceEligible).toBe(false);
            expect(negPerm.canAutoRecordAcceptance).toBe(false);
            expect(negPerm.errors.length).toBeGreaterThan(0);
          }
        }
      });

      it("4. enforces 7-field SOS receipt completeness and incident_created/duty_acknowledged timeline payload & chronology", () => {
        const makeFullSosWithTimeline = (duplicate = true) => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          const fullEvent = {
            ...base.event,
            clientEventId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
            eventNo: "SOS-20261213101920-AND001",
            incidentId: "INC-AND-001",
            createdAt: "2026-12-13T10:19:20Z",
            fleetReportConfirmedAt: "2026-12-13T10:19:20Z",
          };
          return {
            event: fullEvent,
            receipt: {
              sosEventId: fullEvent.sosEventId,
              incidentId: fullEvent.incidentId,
              clientEventId: fullEvent.clientEventId,
              eventNo: fullEvent.eventNo,
              duplicate,
              serverReceivedAt: fullEvent.serverReceivedAt,
              fleetReportConfirmedAt: fullEvent.fleetReportConfirmedAt,
            },
            timeline: [
              {
                timelineId: "TL-AND-000",
                sosEventId: "SOS-ANDROID-001",
                eventType: "incident_created",
                actorType: "system",
                actorId: "system.driver-sos",
                occurredAt: "2026-12-13T10:19:20Z",
                recordedAt: "2026-12-13T10:19:20Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  eventNo: fullEvent.eventNo,
                  urgentAlertOutboxId: "OUTBOX-AND-01",
                  urgentAlertStatus: "pending",
                },
              },
              {
                ...base.timeline[0]!,
                payload: {
                  incidentId: fullEvent.incidentId,
                  acknowledgedByActorId: "DUTY-TEST-01",
                  note: null,
                },
              },
              {
                timelineId: "TL-AND-003",
                sosEventId: "SOS-ANDROID-001",
                eventType: "investigation_started",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-004",
                sosEventId: "SOS-ANDROID-001",
                eventType: "resolved",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-002",
                sosEventId: "SOS-ANDROID-001",
                eventType: "closed",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
            ],
          };
        };

        const runSosPlacement = (
          placement: "obs" | "sr",
          buildSos: () => Record<string, unknown>,
        ) => {
          const data = buildSos();
          return runRound9Case(
            (b) => {
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                  toSnakeCaseApiEnvelope(
                    data,
                    "REQ-R12-SOS",
                    "2026-12-13T10:19:45Z",
                  ),
                );
              }
            },
            (idx, payload) => {
              if (placement !== "sr" || idx !== 18) {
                return false;
              }
              const sr = payload.server_readback as Record<string, unknown>;
              Object.assign(sr, deepToSnake(data) as Record<string, unknown>);
              return true;
            },
          );
        };

        // Positive controls: duplicate=true/false in obs and merged into sr
        for (const dup of [true, false] as const) {
          for (const placement of ["obs", "sr"] as const) {
            const pos = runSosPlacement(placement, () =>
              makeFullSosWithTimeline(dup),
            );
            expect(pos.passed).toBe(true);
            expect(pos.liveAcceptanceEligible).toBe(true);
            expect(pos.canAutoRecordAcceptance).toBe(false);
            expect(pos.errors).toEqual([]);
          }
        }

        // 10 negative cases across obs and sr (5 mutations * 2 placements)
        const sosMutators: Array<
          (d: ReturnType<typeof makeFullSosWithTimeline>) => void
        > = [
          (d) => {
            (d as Record<string, unknown>).receipt = { duplicate: true };
          },
          (d) => {
            (d.timeline[0]!.payload as Record<string, unknown>).incidentId =
              "INC-IOS-001";
          },
          (d) => {
            (d.timeline[1]!.payload as Record<string, unknown>).incidentId =
              "INC-IOS-001";
          },
          (d) => {
            (d.timeline[0]!.payload as Record<string, unknown>).eventNo =
              "SOS-20261213103420-IOS001";
          },
          (d) => {
            d.timeline[0]!.occurredAt = "2026-12-13T10:19:07Z";
            d.timeline[0]!.recordedAt = "2026-12-13T10:19:07Z";
          },
        ];
        for (const placement of ["obs", "sr"] as const) {
          for (const mutateSos of sosMutators) {
            const neg = runSosPlacement(placement, () => {
              const d = makeFullSosWithTimeline(true);
              mutateSos(d);
              return d;
            });
            expect(neg.passed).toBe(false);
            expect(neg.liveAcceptanceEligible).toBe(false);
            expect(neg.canAutoRecordAcceptance).toBe(false);
            expect(neg.errors.length).toBeGreaterThan(0);
          }
        }

        // 7 negative cases: delete each of the 7 receipt fields one by one in obs
        const receiptFields = [
          "sosEventId",
          "incidentId",
          "clientEventId",
          "eventNo",
          "duplicate",
          "serverReceivedAt",
          "fleetReportConfirmedAt",
        ] as const;
        for (const fieldToDelete of receiptFields) {
          const negDel = runSosPlacement("obs", () => {
            const d = makeFullSosWithTimeline(true);
            delete (d.receipt as Record<string, unknown>)[fieldToDelete];
            return d;
          });
          expect(negDel.passed).toBe(false);
          expect(negDel.liveAcceptanceEligible).toBe(false);
          expect(negDel.canAutoRecordAcceptance).toBe(false);
          expect(negDel.errors.length).toBeGreaterThan(0);
        }
      });

      it("5. detects and redacts partner UI labels and PartnerBookingDetails camel/snake PII without diagnostic echo", () => {
        const uiLeakStrings = [
          "行程資訊 接車聯絡人姓名：TEST-PERSON-789",
          "行程資訊 旅客名單：TEST-PERSON-789",
          "行程資訊 領隊／導遊聯絡人：TEST-PERSON-789",
          "行程資訊 代步使用人：TEST-PERSON-789",
          "行程資訊 案件聯絡人：TEST-PERSON-789",
          "行程資訊 姓氏（自行提供）：TEST-PERSON-789",
        ] as const;

        const apiLeakPayloads: Array<{
          token: string;
          camel: Record<string, unknown>;
          snake: Record<string, unknown>;
        }> = [
          {
            token: "TEST-PERSON-789",
            camel: {
              orderId: "TEST-ORDER-AND-001",
              partnerBookingDetails: {
                subtype: "travel_agency_transfer",
                guideName: "TEST-PERSON-789",
              },
            },
            snake: {
              order_id: "TEST-ORDER-AND-001",
              partner_booking_details: {
                subtype: "travel_agency_transfer",
                guide_name: "TEST-PERSON-789",
              },
            },
          },
          {
            token: "TEST-PERSON-789",
            camel: {
              orderId: "TEST-ORDER-AND-001",
              partnerBookingDetails: {
                subtype: "travel_agency_transfer",
                rosterPassengers: ["TEST-PERSON-789"],
              },
            },
            snake: {
              order_id: "TEST-ORDER-AND-001",
              partner_booking_details: {
                subtype: "travel_agency_transfer",
                roster_passengers: ["TEST-PERSON-789"],
              },
            },
          },
          {
            token: "TEST-PERSON-789",
            camel: {
              orderId: "TEST-ORDER-AND-001",
              partnerBookingDetails: {
                subtype: "insurance_replacement_vehicle",
                claimantName: "TEST-PERSON-789",
              },
            },
            snake: {
              order_id: "TEST-ORDER-AND-001",
              partner_booking_details: {
                subtype: "insurance_replacement_vehicle",
                claimant_name: "TEST-PERSON-789",
              },
            },
          },
          {
            token: "TEST-PERSON-789",
            camel: {
              orderId: "TEST-ORDER-AND-001",
              partnerBookingDetails: {
                subtype: "insurance_replacement_vehicle",
                caseHandler: "TEST-PERSON-789",
              },
            },
            snake: {
              order_id: "TEST-ORDER-AND-001",
              partner_booking_details: {
                subtype: "insurance_replacement_vehicle",
                case_handler: "TEST-PERSON-789",
              },
            },
          },
          {
            token: "TEST-STREET-789",
            camel: {
              orderId: "TEST-ORDER-AND-001",
              partnerBookingDetails: {
                subtype: "travel_agency_transfer",
                planPickupAddress: "TEST-STREET-789",
              },
            },
            snake: {
              order_id: "TEST-ORDER-AND-001",
              partner_booking_details: {
                subtype: "travel_agency_transfer",
                plan_pickup_address: "TEST-STREET-789",
              },
            },
          },
          {
            token: "TEST-STREET-789",
            camel: {
              orderId: "TEST-ORDER-AND-001",
              partnerBookingDetails: {
                subtype: "travel_agency_transfer",
                planDropoffAddress: "TEST-STREET-789",
              },
            },
            snake: {
              order_id: "TEST-ORDER-AND-001",
              partner_booking_details: {
                subtype: "travel_agency_transfer",
                plan_dropoff_address: "TEST-STREET-789",
              },
            },
          },
        ];

        const assertRedactedAndZeroEcho = (
          rawText: string,
          token: string,
          structuredObj?: Record<string, unknown>,
        ) => {
          expect(redactDriverEvidenceText(rawText)).not.toContain(token);
          if (structuredObj !== undefined) {
            expect(
              JSON.stringify(redactDriverEvidenceObject(structuredObj)),
            ).not.toContain(token);
          }

          const res = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = rawText;
            b.unverifiedDeclarations = [
              {
                gate: "background_offline_sos_evidence",
                path: "$.scenarios[4].observed_client",
                code: "PARTNER_PII_CHECK",
                blocksLiveAcceptance: true,
                message: rawText,
              },
            ];
          });
          expect(res.passed).toBe(false);
          expect(res.liveAcceptanceEligible).toBe(false);
          expect(res.canAutoRecordAcceptance).toBe(false);
          expect(res.sensitiveLeaks.length).toBeGreaterThan(0);
          expect(res.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(JSON.stringify(res.errors)).not.toContain(token);
          expect(JSON.stringify(res.unverifiedItems)).not.toContain(token);
          expect(formatEvaluationFailureSummary(res)).not.toContain(token);
        };

        for (const uiText of uiLeakStrings) {
          assertRedactedAndZeroEcho(uiText, "TEST-PERSON-789");
        }
        for (const item of apiLeakPayloads) {
          const camelEnv = {
            data: item.camel,
            meta: {
              requestId: "REQ-R12-PII-CAMEL",
              timestamp: "2026-12-13T10:12:30Z",
            },
          };
          const snakeEnv = {
            data: item.snake,
            meta: {
              request_id: "REQ-R12-PII-SNAKE",
              timestamp: "2026-12-13T10:12:30Z",
            },
          };
          assertRedactedAndZeroEcho(
            JSON.stringify(camelEnv),
            item.token,
            camelEnv,
          );
          assertRedactedAndZeroEcho(
            JSON.stringify(snakeEnv),
            item.token,
            snakeEnv,
          );
        }

        // Positive controls: [REDACTED] preserved across UI labels and camel/snake PartnerBookingDetails
        const redactedUiStrings = [
          "行程資訊 接車聯絡人姓名：[REDACTED]",
          "行程資訊 旅客名單：[REDACTED]",
          "行程資訊 領隊／導遊聯絡人：[REDACTED]",
          "行程資訊 代步使用人：[REDACTED]",
          "行程資訊 案件聯絡人：[REDACTED]",
          "行程資訊 姓氏（自行提供）：[REDACTED]",
        ];
        for (const okText of redactedUiStrings) {
          const res = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = okText;
          });
          expect(res.passed).toBe(true);
          expect(res.sensitiveLeaks).toEqual([]);
          expect(res.errors).toEqual([]);
        }

        const redactedApiCamel = {
          data: {
            orderId: "TEST-ORDER-AND-001",
            orderDomain: "owned",
            status: "driver_accepted",
            partnerBookingDetails: {
              subtype: "travel_agency_transfer",
              guideName: "[REDACTED]",
              rosterPassengers: ["[REDACTED]"],
              planPickupAddress: "[REDACTED]",
              planDropoffAddress: "[REDACTED]",
            },
          },
          meta: {
            requestId: "REQ-R12-PII-OK-C",
            timestamp: "2026-12-13T10:12:30Z",
          },
        };
        const redactedApiSnake = {
          data: {
            order_id: "TEST-ORDER-AND-001",
            order_domain: "owned",
            status: "driver_accepted",
            partner_booking_details: {
              subtype: "insurance_replacement_vehicle",
              claimant_name: "[REDACTED]",
              case_handler: "[REDACTED]",
            },
          },
          meta: {
            request_id: "REQ-R12-PII-OK-S",
            timestamp: "2026-12-13T10:12:30Z",
          },
        };
        for (const okEnv of [redactedApiCamel, redactedApiSnake]) {
          expect(redactDriverEvidenceObject(okEnv)).toEqual(okEnv);
          const okStr = JSON.stringify(okEnv);
          expect(redactDriverEvidenceText(okStr)).toBe(okStr);
          const res = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = okStr;
          });
          expect(res.passed).toBe(true);
          expect(res.sensitiveLeaks).toEqual([]);
          expect(res.errors).toEqual([]);
        }
      }, 30_000);

      it("6. rejects lookup.cjs compareBuildViewMetadata contradictions and awaitingOperatorAction=true", () => {
        const nodeRequire = createRequire(import.meta.url);
        const lookupCjs = nodeRequire(
          "../../../../operations/verification/native-existing-builds/lookup.cjs",
        ) as {
          compareBuildViewMetadata: (
            rawBuild: Record<string, unknown>,
            expectedPlatform: NativePlatform,
            requestedBuildId: string,
            config: Record<string, unknown>,
            gitRelation: Record<string, unknown>,
          ) => Record<string, unknown>;
          sanitizeArtifactUrl: (
            rawUrl: string | null,
          ) => Record<string, unknown>;
        };

        const buildLookupMetadata = (platform: NativePlatform) => {
          const isAndroid = platform === "ANDROID";
          const buildId = isAndroid ? ANDROID_BUILD_ID : IOS_BUILD_ID;
          const appBuildVersion = isAndroid
            ? EXPECTED_DRIVER_APP.androidVersionCode
            : EXPECTED_DRIVER_APP.iosBuildNumber;
          const archiveUrl = isAndroid
            ? "https://artifacts.expo.dev/test-driver-android.apk"
            : "https://artifacts.expo.dev/test-driver-ios.ipa";
          return lookupCjs.compareBuildViewMetadata(
            {
              id: buildId,
              platform,
              status: "FINISHED",
              project: {
                id: EXPECTED_DRIVER_APP.projectId,
                slug: EXPECTED_DRIVER_APP.slug,
                name: "drts-driver-app",
                ownerAccount: { name: EXPECTED_DRIVER_APP.ownerAccount },
              },
              appIdentifier: EXPECTED_DRIVER_APP.appIdentifier,
              buildProfile: "preview",
              distribution: "INTERNAL",
              isForIosSimulator: false,
              appVersion: EXPECTED_DRIVER_APP.appVersion,
              appBuildVersion,
              gitCommitHash: ARTIFACT_SOURCE_SHA,
              createdAt: "2026-12-13T09:00:00Z",
              updatedAt: "2026-12-13T09:15:00Z",
              completedAt: "2026-12-13T09:15:00Z",
              expirationDate: "2027-01-13T09:15:00Z",
              artifacts: { applicationArchiveUrl: archiveUrl },
            },
            platform,
            buildId,
            {
              projectId: EXPECTED_DRIVER_APP.projectId,
              expectedSourceSha: ARTIFACT_SOURCE_SHA,
              headSha: CHECKER_SHA,
              checkedOutAppVersion: EXPECTED_DRIVER_APP.appVersion,
              checkedOutAndroidVersionCode:
                EXPECTED_DRIVER_APP.androidVersionCode,
              checkedOutIosBuildNumber: EXPECTED_DRIVER_APP.iosBuildNumber,
            },
            {
              commitHashValid: true,
              resolvableInCurrentCheckout: true,
              isAncestorOfCurrentCheckout: true,
              matchesCurrentCheckoutHead: false,
            },
          );
        };

        const attachLookupReceiptFields = (
          b: DriverLiveEvidenceBundleInput,
          mutate?: (receipt: Record<string, unknown>) => void,
        ) => {
          const receipt = b.buildReceipt as unknown as Record<string, unknown>;
          receipt.awaitingOperatorAction = false;
          const builds = receipt.builds as Array<Record<string, unknown>>;
          builds[0]!.cliFailure = null;
          builds[1]!.cliFailure = null;
          builds[0]!.metadataComparison = JSON.parse(
            JSON.stringify(buildLookupMetadata("ANDROID")),
          );
          builds[1]!.metadataComparison = JSON.parse(
            JSON.stringify(buildLookupMetadata("IOS")),
          );
          mutate?.(receipt);
        };

        // Positive control: full lookup.cjs metadataComparison + awaitingOperatorAction=false
        const pos = runRound9Case((b) => {
          attachLookupReceiptFields(b);
        });
        expect(pos.passed).toBe(true);
        expect(pos.liveAcceptanceEligible).toBe(true);
        expect(pos.canAutoRecordAcceptance).toBe(false);
        expect(pos.gates.native_build_candidate).toBe("pass");
        expect(pos.errors).toEqual([]);

        // 12 per-platform negative cases (6 contradictions * 2 builds)
        for (const buildIdx of [0, 1] as const) {
          const mutations: Array<(entry: Record<string, unknown>) => void> = [
            (entry) => {
              (
                entry.metadataComparison as Record<string, unknown>
              ).artifactDescriptor = JSON.parse(
                JSON.stringify(lookupCjs.sanitizeArtifactUrl(null)),
              );
            },
            (entry) => {
              (
                (entry.metadataComparison as Record<string, unknown>)
                  .artifactDescriptor as Record<string, unknown>
              ).rawUrlRecorded = true;
            },
            (entry) => {
              (
                (entry.metadataComparison as Record<string, unknown>)
                  .artifactDescriptor as Record<string, unknown>
              ).signedUrlRecorded = true;
            },
            (entry) => {
              entry.cliFailure = { isAuthorizationDenial: true };
            },
            (entry) => {
              (
                (entry.metadataComparison as Record<string, unknown>)
                  .sourceRevision as Record<string, unknown>
              ).commitHashValid = false;
            },
            (entry) => {
              (
                (entry.metadataComparison as Record<string, unknown>)
                  .sourceRevision as Record<string, unknown>
              ).matchesCurrentCheckoutHead = true;
            },
          ];

          for (const mutateEntry of mutations) {
            const neg = runRound9Case((b) => {
              attachLookupReceiptFields(b, (receipt) => {
                const builds = receipt.builds as Array<Record<string, unknown>>;
                mutateEntry(builds[buildIdx]!);
              });
            });
            expect(neg.passed).toBe(false);
            expect(neg.liveAcceptanceEligible).toBe(false);
            expect(neg.canAutoRecordAcceptance).toBe(false);
            expect(neg.gates.native_build_candidate).toBe("fail");
            expect(neg.errors.length).toBeGreaterThan(0);
          }
        }

        // 13th negative case: receipt.awaitingOperatorAction = true
        const negAwaiting = runRound9Case((b) => {
          attachLookupReceiptFields(b, (receipt) => {
            receipt.awaitingOperatorAction = true;
          });
        });
        expect(negAwaiting.passed).toBe(false);
        expect(negAwaiting.liveAcceptanceEligible).toBe(false);
        expect(negAwaiting.canAutoRecordAcceptance).toBe(false);
        expect(negAwaiting.gates.native_build_candidate).toBe("fail");
        expect(negAwaiting.errors.length).toBeGreaterThan(0);
      });
    });

    describe("Round-13 Codex review remediations", () => {
      const taskEnvelopePayload = {
        taskId: "TASK-AND-001",
        orderId: "TEST-ORDER-AND-001",
        status: "accepted",
        acceptedAt: "2026-12-13T10:12:10Z",
        driverId: "TEST-DRIVER-01",
      };

      const validPush = {
        pushEventId: "PUSH-ANDROID-001",
        deliveryStatus: "delivered",
        deliveredAt: "2026-12-13T10:18:24Z",
        deviceReceiptObserved: true,
      };

      const makeOwnedTaskView = (
        overrides: Record<string, unknown> = {},
      ): Record<string, unknown> => ({
        taskId: "TASK-AND-001",
        orderId: "TEST-ORDER-AND-001",
        orderDomain: "owned",
        sourcePlatform: "drts",
        platformDisplayName: "DRTS",
        externalOrderId: null,
        nativeStatus: null,
        localStatus: "accepted",
        driverActionState: "in_progress",
        allowedActions: ["depart"],
        routeLocked: false,
        fareAuthority: "drts",
        settlementAuthority: "drts",
        driverPayoutAuthority: "drts",
        requiresManualFallback: false,
        requiresReauth: false,
        syncIssueSummary: null,
        blockingReason: null,
        pickupSummary: "[REDACTED]",
        dropoffSummary: "[REDACTED]",
        orderSummary: null,
        deadlineAt: null,
        updatedAt: "2026-12-13T10:12:15Z",
        ...overrides,
      });

      const placeScenarioPayload = (
        targetIdx: number,
        placement: "obs" | "client" | "sr",
        data: unknown,
        requestId: string,
        metaTimestamp: string,
      ) => {
        const env = toSnakeCaseApiEnvelope(data, requestId, metaTimestamp);
        const envStr = JSON.stringify(env);
        return runRound9Case(
          (b) => {
            if (placement === "obs") {
              b.scenarios[targetIdx]!.observed_server_or_recipient = envStr;
            } else if (placement === "client") {
              b.scenarios[targetIdx]!.observed_client = envStr;
            }
          },
          (idx, payload) => {
            if (placement !== "sr" || idx !== targetIdx) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(sr, env);
            return true;
          },
        );
      };

      it("1. validates UnifiedDriverTaskView localStatus, combined {task, order}, and separate task vs owned-order status contracts", () => {
        // Positive controls: accepted task view in [4] obs, client, and sr
        for (const placement of ["obs", "client", "sr"] as const) {
          const posView = placeScenarioPayload(
            4,
            placement,
            makeOwnedTaskView(),
            "REQ-R13-VIEW-POS",
            "2026-12-13T10:12:30Z",
          );
          expect(posView.passed).toBe(true);
          expect(posView.liveAcceptanceEligible).toBe(true);
          expect(posView.canAutoRecordAcceptance).toBe(false);
          expect(posView.errors).toEqual([]);
        }

        // Negative cases: unaccepted localStatus in [4] sr/obs/client
        for (const [badStatus, badActionState] of [
          ["cancelled", "read_only"],
          ["rejected", "read_only"],
          ["pending_acceptance", "action_required"],
        ] as const) {
          for (const placement of ["sr", "obs", "client"] as const) {
            const negView = placeScenarioPayload(
              4,
              placement,
              makeOwnedTaskView({
                localStatus: badStatus,
                driverActionState: badActionState,
              }),
              "REQ-R13-VIEW-NEG",
              "2026-12-13T10:12:30Z",
            );
            expect(negView.passed).toBe(false);
            expect(negView.liveAcceptanceEligible).toBe(false);
            expect(negView.canAutoRecordAcceptance).toBe(false);
            expect(negView.errors.length).toBeGreaterThan(0);
          }
        }

        // Regression from completed ([6] obs) to on_trip ([10] view in obs or sr) must fail; completed passes
        for (const placement of ["obs", "sr"] as const) {
          const completedTaskEnv = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                ...taskEnvelopePayload,
                status: "completed",
                completedAt: "2026-12-13T10:13:30Z",
                proof: { photos: ["TEST-PHOTO-AND-01"] },
              },
              "REQ-R13-COMP",
              "2026-12-13T10:13:40Z",
            ),
          );
          const viewEnv = toSnakeCaseApiEnvelope(
            makeOwnedTaskView({
              localStatus: "on_trip",
              driverActionState: "in_progress",
              updatedAt: "2026-12-13T10:15:15Z",
            }),
            "REQ-R13-REG",
            "2026-12-13T10:15:30Z",
          );
          const negRegression = runRound9Case(
            (b) => {
              b.scenarios[6]!.observed_server_or_recipient = completedTaskEnv;
              if (placement === "obs") {
                b.scenarios[10]!.observed_server_or_recipient =
                  JSON.stringify(viewEnv);
              }
            },
            (idx, payload) => {
              if (placement !== "sr" || idx !== 10) {
                return false;
              }
              Object.assign(
                payload.server_readback as Record<string, unknown>,
                viewEnv,
              );
              return true;
            },
          );
          expect(negRegression.passed).toBe(false);
          expect(negRegression.liveAcceptanceEligible).toBe(false);
          expect(negRegression.canAutoRecordAcceptance).toBe(false);
          expect(negRegression.errors.map((e) => e.code)).toContain(
            "INVALID_TASK_STATUS_TRANSITION",
          );

          const completedViewEnv = toSnakeCaseApiEnvelope(
            makeOwnedTaskView({
              localStatus: "completed",
              driverActionState: "completed",
              updatedAt: "2026-12-13T10:15:15Z",
            }),
            "REQ-R13-REG-POS",
            "2026-12-13T10:15:30Z",
          );
          const posCompleted = runRound9Case(
            (b) => {
              b.scenarios[6]!.observed_server_or_recipient = completedTaskEnv;
              if (placement === "obs") {
                b.scenarios[10]!.observed_server_or_recipient =
                  JSON.stringify(completedViewEnv);
              }
            },
            (idx, payload) => {
              if (placement !== "sr" || idx !== 10) {
                return false;
              }
              Object.assign(
                payload.server_readback as Record<string, unknown>,
                completedViewEnv,
              );
              return true;
            },
          );
          expect(posCompleted.passed).toBe(true);
          expect(posCompleted.liveAcceptanceEligible).toBe(true);
          expect(posCompleted.canAutoRecordAcceptance).toBe(false);
          expect(posCompleted.errors).toEqual([]);
        }

        // Combined { task, order } positive and negative controls
        for (const placement of ["obs", "sr"] as const) {
          const posCombined = placeScenarioPayload(
            4,
            placement,
            {
              task: taskEnvelopePayload,
              order: {
                orderId: "TEST-ORDER-AND-001",
                status: "driver_accepted",
              },
            },
            "REQ-R13-COMB-POS",
            "2026-12-13T10:12:30Z",
          );
          expect(posCombined.passed).toBe(true);
          expect(posCombined.liveAcceptanceEligible).toBe(true);
          expect(posCombined.canAutoRecordAcceptance).toBe(false);
          expect(posCombined.errors).toEqual([]);

          for (const badOrder of [
            { orderId: "TEST-ORDER-IOS-001", status: "driver_accepted" },
            { orderId: "TEST-ORDER-AND-001", status: "cancelled" },
            { orderId: "TEST-ORDER-AND-001", status: "assigned" },
          ]) {
            const negCombined = placeScenarioPayload(
              4,
              placement,
              {
                task: taskEnvelopePayload,
                order: badOrder,
              },
              "REQ-R13-COMB-NEG",
              "2026-12-13T10:12:30Z",
            );
            expect(negCombined.passed).toBe(false);
            expect(negCombined.liveAcceptanceEligible).toBe(false);
            expect(negCombined.canAutoRecordAcceptance).toBe(false);
            expect(negCombined.errors.length).toBeGreaterThan(0);
          }
        }

        // Reverse false-rejections: GET order (driver_accepted) in obs/client/sr & flat sr task_status=accepted + order_status=driver_accepted
        for (const placement of ["obs", "client", "sr"] as const) {
          const posGetOrder = placeScenarioPayload(
            4,
            placement,
            {
              orderId: "TEST-ORDER-AND-001",
              orderDomain: "owned",
              status: "driver_accepted",
              updatedAt: "2026-12-13T10:12:15Z",
            },
            "REQ-R13-GET-ORDER",
            "2026-12-13T10:12:30Z",
          );
          expect(posGetOrder.passed).toBe(true);
          expect(posGetOrder.liveAcceptanceEligible).toBe(true);
          expect(posGetOrder.canAutoRecordAcceptance).toBe(false);
          expect(posGetOrder.errors).toEqual([]);
        }

        const posFlatSeparate = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 4) {
            return false;
          }
          const sr = payload.server_readback as Record<string, unknown>;
          sr.task_status = "accepted";
          sr.order_status = "driver_accepted";
          return true;
        });
        expect(posFlatSeparate.passed).toBe(true);
        expect(posFlatSeparate.liveAcceptanceEligible).toBe(true);
        expect(posFlatSeparate.canAutoRecordAcceptance).toBe(false);
        expect(posFlatSeparate.errors).toEqual([]);

        // Negative canonical status type-mixing & view source/chronology controls
        const negTaskWrongEnum = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 4) {
            return false;
          }
          const sr = payload.server_readback as Record<string, unknown>;
          sr.task_status = "driver_accepted";
          sr.order_status = "driver_accepted";
          return true;
        });
        expect(negTaskWrongEnum.passed).toBe(false);

        const negOrderWrongEnum = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 4) {
            return false;
          }
          const sr = payload.server_readback as Record<string, unknown>;
          sr.task_status = "accepted";
          sr.order_status = "accepted";
          return true;
        });
        expect(negOrderWrongEnum.passed).toBe(false);

        const negViewSource = placeScenarioPayload(
          4,
          "obs",
          makeOwnedTaskView({ sourcePlatform: "synthetic_mock" }),
          "REQ-R13-VIEW-SRC",
          "2026-12-13T10:12:30Z",
        );
        expect(negViewSource.passed).toBe(false);

        const negViewFutureTs = placeScenarioPayload(
          4,
          "obs",
          makeOwnedTaskView({ updatedAt: "2026-12-13T10:12:35Z" }),
          "REQ-R13-VIEW-TS",
          "2026-12-13T10:12:30Z",
        );
        expect(negViewFutureTs.passed).toBe(false);
      }, 20_000);

      it("2. detects pickupSummary/dropoffSummary address leaks and redacts them without diagnostic echo while preserving [REDACTED]", () => {
        const makeViewEnvelopeVariants = (
          field: "pickupSummary" | "dropoffSummary",
          val: string | null,
        ) => {
          const camelData = makeOwnedTaskView({ [field]: val });
          return [
            {
              variant: `camel:${field}`,
              env: {
                data: camelData,
                meta: {
                  requestId: "REQ-R13-ADDR",
                  timestamp: "2026-12-13T10:12:30Z",
                },
              },
            },
            {
              variant: `snake:${field}`,
              env: toSnakeCaseApiEnvelope(
                camelData,
                "REQ-R13-ADDR",
                "2026-12-13T10:12:30Z",
              ),
            },
          ] as const;
        };

        // 12 negative cases: pickupSummary/dropoffSummary (camel & snake) in [4] obs/client/sr
        for (const field of ["pickupSummary", "dropoffSummary"] as const) {
          for (const { env } of makeViewEnvelopeVariants(
            field,
            "TEST-STREET-789",
          )) {
            const envStr = JSON.stringify(env);
            for (const placement of ["obs", "client", "sr"] as const) {
              const negLeak = runRound9Case(
                (b) => {
                  if (placement === "obs") {
                    b.scenarios[4]!.observed_server_or_recipient = envStr;
                  } else if (placement === "client") {
                    b.scenarios[4]!.observed_client = envStr;
                  }
                },
                (idx, payload) => {
                  if (placement !== "sr" || idx !== 4) {
                    return false;
                  }
                  Object.assign(
                    payload.server_readback as Record<string, unknown>,
                    env,
                  );
                  return true;
                },
              );
              expect(negLeak.passed).toBe(false);
              expect(negLeak.liveAcceptanceEligible).toBe(false);
              expect(negLeak.canAutoRecordAcceptance).toBe(false);
              expect(negLeak.errors.map((e) => e.code)).toContain(
                "SENSITIVE_DATA_LEAK",
              );
              expect(negLeak.sensitiveLeaks.length).toBeGreaterThan(0);
            }

            // Zero diagnostic echo across all 5 surfaces when embedded in unverifiedDeclarations.message
            expect(redactDriverEvidenceText(envStr)).not.toContain(
              "TEST-STREET-789",
            );
            expect(
              JSON.stringify(redactDriverEvidenceObject(env)),
            ).not.toContain("TEST-STREET-789");
            const declLeak = runRound9Case((b) => {
              b.unverifiedDeclarations = [
                {
                  gate: "bundle",
                  path: "$",
                  code: "SUMMARY_ADDRESS_LEAK",
                  blocksLiveAcceptance: true,
                  message: envStr,
                },
              ];
            });
            expect(declLeak.passed).toBe(false);
            expect(declLeak.canAutoRecordAcceptance).toBe(false);
            for (const err of declLeak.errors) {
              expect(err.message).not.toContain("TEST-STREET-789");
            }
            for (const item of declLeak.unverifiedItems) {
              expect(item.message).not.toContain("TEST-STREET-789");
            }
            expect(formatEvaluationFailureSummary(declLeak)).not.toContain(
              "TEST-STREET-789",
            );
          }

          // Positive controls: "[REDACTED]" and null pass cleanly
          for (const safeVal of ["[REDACTED]", null] as const) {
            for (const { env } of makeViewEnvelopeVariants(field, safeVal)) {
              expect(redactDriverEvidenceObject(env)).toEqual(env);
              const safeStr = JSON.stringify(env);
              expect(redactDriverEvidenceText(safeStr)).toBe(safeStr);
              const pos = runRound9Case((b) => {
                b.scenarios[4]!.observed_server_or_recipient = safeStr;
              });
              expect(pos.passed).toBe(true);
              expect(pos.sensitiveLeaks).toEqual([]);
              expect(pos.errors).toEqual([]);
            }
          }
        }
      }, 20_000);

      it("3. rejects envelope sibling negative flags, copied cross-scenario observations, and indistinguishable readback text while preserving same-order sharing", () => {
        const negSiblingFlags = [
          { outcome: "not_run" },
          { readback_observed: false },
          { skipped: true },
          { success: false },
        ] as const;

        for (const [targetIdx, basePayload, ts] of [
          [4, taskEnvelopePayload, "2026-12-13T10:12:30Z"],
          [16, validPush, "2026-12-13T10:18:30Z"],
        ] as const) {
          for (const siblingPatch of negSiblingFlags) {
            const env = {
              ...toSnakeCaseApiEnvelope(basePayload, "REQ-R13-SIB", ts),
              ...siblingPatch,
            };
            const negSib = runRound9Case((b) => {
              b.scenarios[targetIdx]!.observed_server_or_recipient =
                JSON.stringify(env);
            });
            expect(negSib.passed).toBe(false);
            expect(negSib.liveAcceptanceEligible).toBe(false);
            expect(negSib.canAutoRecordAcceptance).toBe(false);
            expect(negSib.errors.length).toBeGreaterThan(0);
          }
        }

        // Copying [4]'s observed_client & observed_server_or_recipient to [6] or [18] before attachment generation must fail
        for (const copyTargetIdx of [6, 18] as const) {
          const negCopy = runRound9Case((b) => {
            b.scenarios[copyTargetIdx]!.observed_client =
              b.scenarios[4]!.observed_client;
            b.scenarios[copyTargetIdx]!.observed_server_or_recipient =
              b.scenarios[4]!.observed_server_or_recipient;
          });
          expect(negCopy.passed).toBe(false);
          expect(negCopy.liveAcceptanceEligible).toBe(false);
          expect(negCopy.canAutoRecordAcceptance).toBe(false);
          expect(negCopy.errors.length).toBeGreaterThan(0);
        }

        // Setting all 22 scenarios to generic "Available for review" must fail/block
        const negAllGeneric = runRound9Case((b) => {
          for (const s of b.scenarios) {
            s.observed_client = "Available for review";
            s.observed_server_or_recipient = "Available for review";
          }
        });
        expect(negAllGeneric.passed).toBe(false);
        expect(negAllGeneric.liveAcceptanceEligible).toBe(false);
        expect(negAllGeneric.canAutoRecordAcceptance).toBe(false);
        expect(
          negAllGeneric.errors.length +
            negAllGeneric.unverifiedItems.filter((u) => u.blocksLiveAcceptance)
              .length,
        ).toBeGreaterThan(0);

        // Single scenario with indistinguishable generic readback must block as unverified
        const negSingleGeneric = runRound9Case((b) => {
          b.scenarios[4]!.observed_server_or_recipient = "Available for review";
        });
        expect(negSingleGeneric.passed).toBe(false);
        expect(negSingleGeneric.liveAcceptanceEligible).toBe(false);
        expect(negSingleGeneric.canAutoRecordAcceptance).toBe(false);
        expect(negSingleGeneric.gates.background_offline_sos_evidence).toBe(
          "unverified",
        );
        expect(
          negSingleGeneric.unverifiedItems.some(
            (u) =>
              u.blocksLiveAcceptance &&
              u.code === "OBSERVATION_READBACK_UNDISTINGUISHABLE",
          ),
        ).toBe(true);

        // Positive control: legitimate same-order structured JSON sharing across [10] & [14] passes
        const sharedRecoveryJson = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              ...taskEnvelopePayload,
              status: "on_trip",
            },
            "REQ-R13-SHARE",
            "2026-12-13T10:16:30Z",
          ),
        );
        const posShared = runRound9Case((b) => {
          b.scenarios[10]!.UTC_end = "2026-12-13T10:17:00Z";
          b.scenarios[14]!.UTC_start = "2026-12-13T10:16:00Z";
          b.scenarios[10]!.observed_server_or_recipient = sharedRecoveryJson;
          b.scenarios[14]!.observed_server_or_recipient = sharedRecoveryJson;
        });
        expect(posShared.passed).toBe(true);
        expect(posShared.liveAcceptanceEligible).toBe(true);
        expect(posShared.canAutoRecordAcceptance).toBe(false);
        expect(posShared.errors).toEqual([]);
      }, 15_000);

      it("4. enforces SOS createdAt, ops duty_acknowledged actorType, and closed settlement timeline chronology while keeping resend positives", () => {
        const makeOpsReadbackSos = () => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          const fullEvent = {
            ...base.event,
            clientEventId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
            eventNo: "SOS-20261213101920-AND001",
            incidentId: "INC-AND-001",
            createdAt: "2026-12-13T10:19:20Z",
            fleetReportConfirmedAt: "2026-12-13T10:19:20Z",
          };
          return {
            event: fullEvent,
            timeline: [
              {
                timelineId: "TL-AND-000",
                sosEventId: "SOS-ANDROID-001",
                eventType: "incident_created",
                actorType: "system",
                actorId: "system.driver-sos",
                occurredAt: "2026-12-13T10:19:20Z",
                recordedAt: "2026-12-13T10:19:20Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  eventNo: fullEvent.eventNo,
                  urgentAlertOutboxId: "OUTBOX-AND-01",
                  urgentAlertStatus: "pending",
                },
              },
              {
                ...base.timeline[0]!,
                payload: {
                  incidentId: fullEvent.incidentId,
                  acknowledgedByActorId: "DUTY-TEST-01",
                  note: null,
                },
              },
              {
                timelineId: "TL-AND-003",
                sosEventId: "SOS-ANDROID-001",
                eventType: "investigation_started",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-004",
                sosEventId: "SOS-ANDROID-001",
                eventType: "resolved",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-002",
                sosEventId: "SOS-ANDROID-001",
                eventType: "closed",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
            ],
          };
        };

        const runOpsSosPlacement = (
          placement: "obs" | "sr",
          mutate: (sos: ReturnType<typeof makeOpsReadbackSos>) => void,
        ) => {
          const data = makeOpsReadbackSos();
          mutate(data);
          return runRound9Case(
            (b) => {
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                  toSnakeCaseApiEnvelope(
                    data,
                    "REQ-R13-SOS",
                    "2026-12-13T10:19:45Z",
                  ),
                );
              }
            },
            (idx, payload) => {
              if (placement !== "sr" || idx !== 18) {
                return false;
              }
              Object.assign(
                payload.server_readback as Record<string, unknown>,
                deepToSnake(data) as Record<string, unknown>,
              );
              return true;
            },
          );
        };

        // Positive controls: ops readback (no receipt, with closed timeline) in obs and sr
        for (const placement of ["obs", "sr"] as const) {
          const pos = runOpsSosPlacement(placement, () => {});
          expect(pos.passed).toBe(true);
          expect(pos.liveAcceptanceEligible).toBe(true);
          expect(pos.canAutoRecordAcceptance).toBe(false);
          expect(pos.errors).toEqual([]);
        }

        // Negative cases across both obs and sr
        const negMutations: Array<
          (sos: ReturnType<typeof makeOpsReadbackSos>) => void
        > = [
          // 1. closed before server ingestion (10:19:07 < 10:19:20)
          (s) => {
            const closedEntry = s.timeline.find(
              (e) => e.eventType === "closed",
            )!;
            closedEntry.occurredAt = "2026-12-13T10:19:07Z";
            closedEntry.recordedAt = "2026-12-13T10:19:07Z";
          },
          // 2. closed after event.updatedAt (10:19:44 > 10:19:40)
          (s) => {
            const closedEntry = s.timeline.find(
              (e) => e.eventType === "closed",
            )!;
            closedEntry.occurredAt = "2026-12-13T10:19:44Z";
            closedEntry.recordedAt = "2026-12-13T10:19:44Z";
          },
          // 3. event.createdAt after dutyAcknowledgement.acknowledgedAt (10:19:37 > 10:19:30)
          (s) => {
            s.event.createdAt = "2026-12-13T10:19:37Z";
          },
          // 4. duty_acknowledged.actorType = "system" instead of "ops"
          (s) => {
            s.timeline[1]!.actorType = "system";
          },
          // 5. control: closed before originalTriggeredAt (10:19:04)
          (s) => {
            const closedEntry = s.timeline.find(
              (e) => e.eventType === "closed",
            )!;
            closedEntry.occurredAt = "2026-12-13T10:19:04Z";
            closedEntry.recordedAt = "2026-12-13T10:19:04Z";
          },
          // 6. control: wrong incidentId on closed timeline
          (s) => {
            const closedEntry = s.timeline.find(
              (e) => e.eventType === "closed",
            )!;
            (closedEntry.payload as Record<string, unknown>).incidentId =
              "INC-IOS-001";
          },
        ];

        for (const placement of ["obs", "sr"] as const) {
          for (const mutateSos of negMutations) {
            const neg = runOpsSosPlacement(placement, mutateSos);
            expect(neg.passed).toBe(false);
            expect(neg.liveAcceptanceEligible).toBe(false);
            expect(neg.canAutoRecordAcceptance).toBe(false);
            expect(neg.errors.length).toBeGreaterThan(0);
          }
        }
      }, 15_000);
    });

    describe("Round-14 Codex review remediations", () => {
      const taskEnvelopePayload = {
        taskId: "TASK-AND-001",
        orderId: "TEST-ORDER-AND-001",
        status: "accepted",
        acceptedAt: "2026-12-13T10:12:10Z",
        driverId: "TEST-DRIVER-01",
      };

      const makeOwnedTaskView = (
        overrides: Record<string, unknown> = {},
      ): Record<string, unknown> => ({
        taskId: "TASK-AND-001",
        orderId: "TEST-ORDER-AND-001",
        orderDomain: "owned",
        sourcePlatform: "drts",
        platformDisplayName: "DRTS",
        externalOrderId: null,
        nativeStatus: null,
        localStatus: "accepted",
        driverActionState: "in_progress",
        allowedActions: ["depart"],
        routeLocked: false,
        fareAuthority: "drts",
        settlementAuthority: "drts",
        driverPayoutAuthority: "drts",
        requiresManualFallback: false,
        requiresReauth: false,
        syncIssueSummary: null,
        blockingReason: null,
        pickupSummary: "[REDACTED]",
        dropoffSummary: "[REDACTED]",
        orderSummary: null,
        deadlineAt: null,
        updatedAt: "2026-12-13T10:12:15Z",
        ...overrides,
      });

      const placeScenarioPayload = (
        targetIdx: number,
        placement: "obs" | "client" | "sr",
        data: unknown,
        requestId: string,
        metaTimestamp: string,
        metaOverrides: Record<string, unknown> = {},
      ) => {
        const baseEnv = toSnakeCaseApiEnvelope(data, requestId, metaTimestamp);
        const env = {
          ...baseEnv,
          meta: {
            ...(baseEnv.meta as Record<string, unknown>),
            ...metaOverrides,
          },
        };
        const envStr = JSON.stringify(env);
        return runRound9Case(
          (b) => {
            if (placement === "obs") {
              b.scenarios[targetIdx]!.observed_server_or_recipient = envStr;
            } else if (placement === "client") {
              b.scenarios[targetIdx]!.observed_client = envStr;
            }
          },
          (idx, payload) => {
            if (placement !== "sr" || idx !== targetIdx) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(sr, env);
            return true;
          },
        );
      };

      it("1. enforces proof complianceGates (gateType/gate_type/type) on task & order and proofRequirements while keeping clear positives", () => {
        const completedTask = {
          ...taskEnvelopePayload,
          status: "completed",
          completedAt: "2026-12-13T10:13:30Z",
          proof: { photos: ["TEST-PHOTO-AND-01"] },
        };
        const baseOrder = {
          orderId: "TEST-ORDER-AND-001",
          orderDomain: "owned",
          status: "completed",
          proofRequirements: {
            minPhotoCount: 1,
            signoffRequired: false,
            expenseProofRequired: false,
          },
        };
        const makeProofGate = (
          overrides: Record<string, unknown> = {},
        ): Record<string, unknown> => ({
          gateType: "proof",
          title: "Completion proof bundle",
          state: "clear",
          required: true,
          blocking: false,
          evidenceState: "verified",
          evidenceRefs: ["photos:1"],
          missingItems: [],
          nextAction: "Required completion proof has been captured.",
          reviewerLabel: "ops dispatch / finance review",
          overrideAllowed: false,
          overrideActors: [],
          impacts: [
            {
              stage: "dispatch",
              effect: "clear",
              reason: "Proof requirements do not block dispatch assignment.",
            },
            {
              stage: "completion",
              effect: "clear",
              reason:
                "Completion may proceed because proof requirements are satisfied.",
            },
            {
              stage: "settlement",
              effect: "clear",
              reason:
                "Proof evidence is ready for downstream settlement and audit.",
            },
          ],
          ...overrides,
        });

        const clearGate = makeProofGate();
        const blockedMissingGate = makeProofGate({
          state: "blocked",
          blocking: true,
          evidenceState: "missing",
          evidenceRefs: [],
          missingItems: ["photos>=1"],
          impacts: [
            { stage: "dispatch", effect: "clear", reason: "clear" },
            { stage: "completion", effect: "blocked", reason: "blocked" },
            {
              stage: "settlement",
              effect: "review_required",
              reason: "review_required",
            },
          ],
        });
        const pendingSignoffGate = makeProofGate({
          state: "pending",
          blocking: false,
          evidenceState: "submitted",
          missingItems: ["signature"],
          impacts: [
            { stage: "dispatch", effect: "clear", reason: "clear" },
            { stage: "completion", effect: "blocked", reason: "blocked" },
            {
              stage: "settlement",
              effect: "review_required",
              reason: "review_required",
            },
          ],
        });
        const nonProofRecordingGate = {
          gateType: "recording",
          title: "Call center recording",
          state: "pending",
          required: false,
          blocking: false,
          evidenceState: "missing",
          evidenceRefs: [],
          missingItems: ["recording"],
        };

        // Positive controls: clear proof gate on task & {task, order} + non-proof recording gate
        for (const placement of ["obs", "client", "sr"] as const) {
          for (const posPayload of [
            { ...completedTask, complianceGates: [clearGate] },
            {
              task: completedTask,
              order: {
                ...baseOrder,
                complianceGates: [clearGate, nonProofRecordingGate],
              },
            },
          ]) {
            const pos = placeScenarioPayload(
              6,
              placement,
              posPayload,
              "REQ-R14-PROOF-POS",
              "2026-12-13T10:13:40Z",
            );
            expect(pos.passed).toBe(true);
            expect(pos.liveAcceptanceEligible).toBe(true);
            expect(pos.canAutoRecordAcceptance).toBe(false);
            expect(pos.errors).toEqual([]);
          }
        }

        // 15 negative cases across obs/client/sr
        for (const placement of ["obs", "client", "sr"] as const) {
          const negPayloads = [
            // blocked/missing on task.complianceGates (3)
            { ...completedTask, complianceGates: [blockedMissingGate] },
            // blocked/missing on {task, order}.order.complianceGates (3)
            {
              task: completedTask,
              order: { ...baseOrder, complianceGates: [blockedMissingGate] },
            },
            // pending/submitted missing signature on task.complianceGates (3)
            { ...completedTask, complianceGates: [pendingSignoffGate] },
            // pending/submitted missing signature on {task, order}.order.complianceGates (3)
            {
              task: completedTask,
              order: { ...baseOrder, complianceGates: [pendingSignoffGate] },
            },
            // minPhotoCount=2 with only 1 photo (3)
            {
              task: completedTask,
              order: {
                ...baseOrder,
                proofRequirements: {
                  minPhotoCount: 2,
                  signoffRequired: false,
                  expenseProofRequired: false,
                },
              },
            },
          ];
          for (const negPayload of negPayloads) {
            const neg = placeScenarioPayload(
              6,
              placement,
              negPayload,
              "REQ-R14-PROOF-NEG",
              "2026-12-13T10:13:40Z",
            );
            expect(neg.passed).toBe(false);
            expect(neg.liveAcceptanceEligible).toBe(false);
            expect(neg.canAutoRecordAcceptance).toBe(false);
            expect(neg.errors.length).toBeGreaterThan(0);
          }
        }

        // Additional proofRequirements controls: signoffRequired without signatureId, expenseProofRequired without expenseItems
        for (const reqPatch of [
          { signoffRequired: true },
          { expenseProofRequired: true },
        ]) {
          const negReq = placeScenarioPayload(
            6,
            "obs",
            {
              task: completedTask,
              order: {
                ...baseOrder,
                proofRequirements: {
                  ...baseOrder.proofRequirements,
                  ...reqPatch,
                },
              },
            },
            "REQ-R14-PROOF-REQ-NEG",
            "2026-12-13T10:13:40Z",
          );
          expect(negReq.passed).toBe(false);
          expect(negReq.liveAcceptanceEligible).toBe(false);
          expect(negReq.canAutoRecordAcceptance).toBe(false);
        }
      }, 25_000);

      it("2. allows DriverTaskRecord sourcePlatform=null for owned tasks while still rejecting UnifiedDriverTaskView sourcePlatform=null or non-drts owned view", () => {
        // 3 positive cases: DriverTaskRecord with sourcePlatform=null in [4] obs/client/sr
        for (const placement of ["obs", "client", "sr"] as const) {
          const posTaskNull = placeScenarioPayload(
            4,
            placement,
            { ...taskEnvelopePayload, sourcePlatform: null },
            "REQ-R14-TASK-NULL",
            "2026-12-13T10:12:30Z",
          );
          expect(posTaskNull.passed).toBe(true);
          expect(posTaskNull.liveAcceptanceEligible).toBe(true);
          expect(posTaskNull.canAutoRecordAcceptance).toBe(false);
          expect(posTaskNull.errors).toEqual([]);
        }

        // Combined {task, order} with owned order and task.sourcePlatform=null also passes
        const posCombinedNull = placeScenarioPayload(
          4,
          "obs",
          {
            task: { ...taskEnvelopePayload, sourcePlatform: null },
            order: {
              orderId: "TEST-ORDER-AND-001",
              orderDomain: "owned",
              status: "driver_accepted",
            },
          },
          "REQ-R14-COMB-NULL",
          "2026-12-13T10:12:30Z",
        );
        expect(posCombinedNull.passed).toBe(true);
        expect(posCombinedNull.errors).toEqual([]);

        // Negative controls: UnifiedDriverTaskView with sourcePlatform=null or non-drts must still fail
        for (const placement of ["obs", "client", "sr"] as const) {
          const negViewNull = placeScenarioPayload(
            4,
            placement,
            makeOwnedTaskView({ sourcePlatform: null }),
            "REQ-R14-VIEW-NULL",
            "2026-12-13T10:12:30Z",
          );
          expect(negViewNull.passed).toBe(false);
          expect(negViewNull.liveAcceptanceEligible).toBe(false);
          expect(negViewNull.canAutoRecordAcceptance).toBe(false);
          expect(negViewNull.errors.length).toBeGreaterThan(0);
        }

        const negViewUber = placeScenarioPayload(
          4,
          "obs",
          makeOwnedTaskView({ sourcePlatform: "uber" }),
          "REQ-R14-VIEW-UBER",
          "2026-12-13T10:12:30Z",
        );
        expect(negViewUber.passed).toBe(false);
      }, 15_000);

      it("3. rejects bare scenario labels, opposite-platform order refs, and mismatched envelope meta bindings while preserving same-order recovery", () => {
        // 1. All 22 scenarios with bare scenario name as observed_client & observed_server_or_recipient
        const negBareScenario = runRound9Case((b) => {
          for (const s of b.scenarios) {
            s.observed_client = s.scenario;
            s.observed_server_or_recipient = s.scenario;
          }
        });
        expect(negBareScenario.passed).toBe(false);
        expect(negBareScenario.liveAcceptanceEligible).toBe(false);
        expect(negBareScenario.canAutoRecordAcceptance).toBe(false);
        expect(
          negBareScenario.unverifiedItems.some(
            (u) =>
              u.blocksLiveAcceptance &&
              u.code === "OBSERVATION_READBACK_UNDISTINGUISHABLE",
          ),
        ).toBe(true);

        // 2. Android [4, 6, 8, 10, 12, 14] referencing opposite-platform TEST-ORDER-IOS-001
        for (const idx of [4, 6, 8, 10, 12, 14] as const) {
          const negCrossOrder = runRound9Case((b) => {
            const scen = b.scenarios[idx]!;
            const crossMsg = `Readback ${scen.scenario} order TEST-ORDER-IOS-001`;
            scen.observed_client = crossMsg;
            scen.observed_server_or_recipient = crossMsg;
          });
          expect(negCrossOrder.passed).toBe(false);
          expect(negCrossOrder.liveAcceptanceEligible).toBe(false);
          expect(negCrossOrder.canAutoRecordAcceptance).toBe(false);
          expect(negCrossOrder.errors.map((e) => e.code)).toContain(
            "CROSS_PLATFORM_READBACK_MISMATCH",
          );
        }

        // Positive control: Android same-order readback text with TEST-ORDER-AND-001 passes
        const posSameOrderText = runRound9Case((b) => {
          for (const idx of [4, 6, 8, 10, 12, 14] as const) {
            const scen = b.scenarios[idx]!;
            const actionDesc: Record<number, string> = {
              4: "order accepted and navigation returned",
              6: "proof photo captured and attached",
              8: "foreground and background lockscreen state preserved",
              10: "offline network recovered and replayed",
              12: "process killed and reopened",
              14: "device reboot recovered",
            };
            scen.observed_client = `Client ${actionDesc[idx]} for order TEST-ORDER-AND-001`;
            scen.observed_server_or_recipient = `Server readback confirmed ${actionDesc[idx]} for order TEST-ORDER-AND-001`;
          }
        });
        expect(posSameOrderText.passed).toBe(true);
        expect(posSameOrderText.liveAcceptanceEligible).toBe(true);
        expect(posSameOrderText.canAutoRecordAcceptance).toBe(false);
        expect(posSameOrderText.errors).toEqual([]);

        // 3. Mismatched meta fields (platform, scenario, source_sha) in [4] obs/client/sr (9 negative cases)
        for (const placement of ["obs", "client", "sr"] as const) {
          for (const metaPatch of [
            { platform: "IOS" },
            { scenario: "device_reboot_recovery" },
            { source_sha: CHECKER_SHA },
          ]) {
            const negMeta = placeScenarioPayload(
              4,
              placement,
              taskEnvelopePayload,
              "REQ-R14-META-NEG",
              "2026-12-13T10:12:30Z",
              metaPatch,
            );
            expect(negMeta.passed).toBe(false);
            expect(negMeta.liveAcceptanceEligible).toBe(false);
            expect(negMeta.canAutoRecordAcceptance).toBe(false);
            expect(negMeta.errors.length).toBeGreaterThan(0);
          }

          // Positive control: matching meta fields pass
          const posMeta = placeScenarioPayload(
            4,
            placement,
            taskEnvelopePayload,
            "REQ-R14-META-POS",
            "2026-12-13T10:12:30Z",
            {
              platform: "ANDROID",
              scenario: "order_accept_trip_navigation",
              source_sha: ARTIFACT_SOURCE_SHA,
            },
          );
          expect(posMeta.passed).toBe(true);
          expect(posMeta.liveAcceptanceEligible).toBe(true);
          expect(posMeta.canAutoRecordAcceptance).toBe(false);
          expect(posMeta.errors).toEqual([]);
        }
      }, 25_000);

      it("4. detects and redacts trip UI address/claim labels and partnerBookingDetails fields without diagnostic echo while preserving [REDACTED]", () => {
        // 7 client plain-text trip label cases + positive [REDACTED] controls
        const tripLabelCases = [
          ["上車點", "TEST-STREET-789"],
          ["下車點", "TEST-STREET-789"],
          ["Pickup", "TEST-STREET-789"],
          ["Drop-off", "TEST-STREET-789"],
          ["集合地點", "TEST-STREET-789"],
          ["規劃停靠點（非導航路線）", "TEST-STREET-789"],
          ["理賠案件編號", "TEST-CASE-789"],
        ] as const;

        for (const [label, token] of tripLabelCases) {
          const sample = `行程資訊 ${label}：${token}`;
          const negClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = sample;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          // Zero diagnostic echo across all 5 diagnostic surfaces
          expect(redactDriverEvidenceText(sample)).not.toContain(token);
          expect(
            JSON.stringify(redactDriverEvidenceObject({ detail: sample })),
          ).not.toContain(token);
          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "TRIP_LABEL_LEAK",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          for (const err of declLeak.errors) {
            expect(err.message).not.toContain(token);
          }
          for (const item of declLeak.unverifiedItems) {
            expect(item.message).not.toContain(token);
          }
          expect(formatEvaluationFailureSummary(declLeak)).not.toContain(token);

          const safeSample = `行程資訊 ${label}：[REDACTED]`;
          expect(redactDriverEvidenceText(safeSample)).toBe(safeSample);
          const posClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = safeSample;
          });
          expect(posClient.passed).toBe(true);
          expect(posClient.sensitiveLeaks).toEqual([]);
          expect(posClient.errors).toEqual([]);
        }

        // 10 structured partnerBookingDetails cases (5 fields x camel/snake) + positive [REDACTED] controls
        const partnerFieldCases: Array<{
          token: string;
          camelDetails: Record<string, unknown>;
          snakeDetails: Record<string, unknown>;
          safeCamelDetails: Record<string, unknown>;
        }> = [
          {
            token: "TEST-STREET-789",
            camelDetails: {
              subtype: "travel_agency_transfer",
              meetingPoint: "TEST-STREET-789",
            },
            snakeDetails: {
              subtype: "travel_agency_transfer",
              meeting_point: "TEST-STREET-789",
            },
            safeCamelDetails: {
              subtype: "travel_agency_transfer",
              meetingPoint: "[REDACTED]",
            },
          },
          {
            token: "TEST-STREET-789",
            camelDetails: {
              subtype: "travel_agency_transfer",
              viaStops: ["TEST-STREET-789"],
            },
            snakeDetails: {
              subtype: "travel_agency_transfer",
              via_stops: ["TEST-STREET-789"],
            },
            safeCamelDetails: {
              subtype: "travel_agency_transfer",
              viaStops: ["[REDACTED]"],
            },
          },
          {
            token: "TEST-CASE-789",
            camelDetails: {
              subtype: "insurance_replacement_vehicle",
              claimNumber: "TEST-CASE-789",
            },
            snakeDetails: {
              subtype: "insurance_replacement_vehicle",
              claim_number: "TEST-CASE-789",
            },
            safeCamelDetails: {
              subtype: "insurance_replacement_vehicle",
              claimNumber: "[REDACTED]",
            },
          },
          {
            token: "TEST-CASE-789",
            camelDetails: {
              subtype: "insurance_replacement_vehicle",
              claimReference: "TEST-CASE-789",
            },
            snakeDetails: {
              subtype: "insurance_replacement_vehicle",
              claim_reference: "TEST-CASE-789",
            },
            safeCamelDetails: {
              subtype: "insurance_replacement_vehicle",
              claimReference: "[REDACTED]",
            },
          },
          {
            token: "TEST-CASE-789",
            camelDetails: {
              subtype: "insurance_replacement_vehicle",
              policyNumber: "TEST-CASE-789",
            },
            snakeDetails: {
              subtype: "insurance_replacement_vehicle",
              policy_number: "TEST-CASE-789",
            },
            safeCamelDetails: {
              subtype: "insurance_replacement_vehicle",
              policyNumber: "[REDACTED]",
            },
          },
        ];

        for (const pCase of partnerFieldCases) {
          for (const [isSnake, details] of [
            [false, pCase.camelDetails],
            [true, pCase.snakeDetails],
          ] as const) {
            const orderPayload = {
              orderId: "TEST-ORDER-AND-001",
              orderDomain: "owned",
              status: "driver_accepted",
              partnerBookingDetails: details,
            };
            const env = isSnake
              ? toSnakeCaseApiEnvelope(
                  orderPayload,
                  "REQ-R14-PARTNER",
                  "2026-12-13T10:12:30Z",
                )
              : {
                  data: orderPayload,
                  meta: {
                    requestId: "REQ-R14-PARTNER",
                    timestamp: "2026-12-13T10:12:30Z",
                  },
                };
            const envStr = JSON.stringify(env);

            const negObs = runRound9Case((b) => {
              b.scenarios[4]!.observed_server_or_recipient = envStr;
            });
            expect(negObs.passed).toBe(false);
            expect(negObs.liveAcceptanceEligible).toBe(false);
            expect(negObs.canAutoRecordAcceptance).toBe(false);
            expect(negObs.errors.map((e) => e.code)).toContain(
              "SENSITIVE_DATA_LEAK",
            );
            expect(negObs.sensitiveLeaks.length).toBeGreaterThan(0);

            expect(redactDriverEvidenceText(envStr)).not.toContain(pCase.token);
            expect(
              JSON.stringify(redactDriverEvidenceObject(env)),
            ).not.toContain(pCase.token);
            const declLeak = runRound9Case((b) => {
              b.unverifiedDeclarations = [
                {
                  gate: "bundle",
                  path: "$",
                  code: "PARTNER_BOOKING_LEAK",
                  blocksLiveAcceptance: true,
                  message: envStr,
                },
              ];
            });
            expect(declLeak.passed).toBe(false);
            for (const err of declLeak.errors) {
              expect(err.message).not.toContain(pCase.token);
            }
            for (const item of declLeak.unverifiedItems) {
              expect(item.message).not.toContain(pCase.token);
            }
            expect(formatEvaluationFailureSummary(declLeak)).not.toContain(
              pCase.token,
            );
          }

          // Positive control: [REDACTED] + nested AddressPayload { pickup: { address: "[REDACTED]" } } passes cleanly
          const safeOrder = {
            orderId: "TEST-ORDER-AND-001",
            orderDomain: "owned",
            status: "driver_accepted",
            pickup: { address: "[REDACTED]", lat: null, lng: null },
            dropoff: { address: "[REDACTED]", lat: null, lng: null },
            partnerBookingDetails: pCase.safeCamelDetails,
          };
          const safeEnv = toSnakeCaseApiEnvelope(
            safeOrder,
            "REQ-R14-PARTNER-POS",
            "2026-12-13T10:12:30Z",
          );
          const safeEnvStr = JSON.stringify(safeEnv);
          expect(redactDriverEvidenceObject(safeEnv)).toEqual(safeEnv);
          expect(redactDriverEvidenceText(safeEnvStr)).toBe(safeEnvStr);
          const posPartner = runRound9Case((b) => {
            b.scenarios[4]!.observed_server_or_recipient = safeEnvStr;
          });
          expect(posPartner.passed).toBe(true);
          expect(posPartner.sensitiveLeaks).toEqual([]);
          expect(posPartner.errors).toEqual([]);
        }
      }, 30_000);

      it("5. enforces SOS progression & duplicate lifecycle transitions while separating recordedAt from updatedAt/occurredAt and preserving readback ceiling", () => {
        const makeReconciledOpsSos = () => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          const fullEvent = {
            ...base.event,
            clientEventId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
            eventNo: "SOS-20261213101920-AND001",
            incidentId: "INC-AND-001",
            createdAt: "2026-12-13T10:19:20Z",
            fleetReportConfirmedAt: "2026-12-13T10:19:20Z",
          };
          return {
            event: fullEvent,
            timeline: [
              {
                timelineId: "TL-AND-000",
                sosEventId: "SOS-ANDROID-001",
                eventType: "incident_created",
                actorType: "system",
                actorId: "system.driver-sos",
                occurredAt: "2026-12-13T10:19:20Z",
                recordedAt: "2026-12-13T10:19:20Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  eventNo: fullEvent.eventNo,
                  urgentAlertOutboxId: "OUTBOX-AND-01",
                  urgentAlertStatus: "pending",
                },
              },
              {
                ...base.timeline[0]!,
                payload: {
                  incidentId: fullEvent.incidentId,
                  acknowledgedByActorId: "DUTY-TEST-01",
                  note: null,
                },
              },
              {
                timelineId: "TL-AND-003",
                sosEventId: "SOS-ANDROID-001",
                eventType: "investigation_started",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-004",
                sosEventId: "SOS-ANDROID-001",
                eventType: "resolved",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-002",
                sosEventId: "SOS-ANDROID-001",
                eventType: "closed",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
            ],
          };
        };

        const runReconciledSos = (
          placement: "obs" | "sr",
          mutate: (sos: ReturnType<typeof makeReconciledOpsSos>) => void,
          settledAtUtc = "2026-12-13T10:19:40Z",
        ) => {
          const data = makeReconciledOpsSos();
          mutate(data);
          return runRound9Case(
            (b) => {
              b.scenarios[18]!.sos_detail!.recipient_settled_at_utc =
                settledAtUtc;
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                  toSnakeCaseApiEnvelope(
                    data,
                    "REQ-R14-SOS",
                    "2026-12-13T10:19:45Z",
                  ),
                );
              }
            },
            (idx, payload) => {
              if (placement !== "sr" || idx !== 18) {
                return false;
              }
              Object.assign(
                payload.server_readback as Record<string, unknown>,
                deepToSnake(data) as Record<string, unknown>,
              );
              return true;
            },
          );
        };

        // Positive control: same timestamp 10:19:40Z for investigation_started/resolved/closed passes in obs & sr
        for (const placement of ["obs", "sr"] as const) {
          const posSameTs = runReconciledSos(placement, () => {});
          expect(posSameTs.passed).toBe(true);
          expect(posSameTs.liveAcceptanceEligible).toBe(true);
          expect(posSameTs.canAutoRecordAcceptance).toBe(false);
          expect(posSameTs.errors).toEqual([]);
        }

        // 6 negative cases: out-of-order closed/resolved & duplicate closed in obs & sr
        const negReconciledMutations: Array<
          (sos: ReturnType<typeof makeReconciledOpsSos>) => void
        > = [
          // 1. closed before resolved (10:19:32 < 10:19:40)
          (s) => {
            s.timeline[4]!.occurredAt = "2026-12-13T10:19:32Z";
            s.timeline[4]!.recordedAt = "2026-12-13T10:19:32Z";
          },
          // 2. resolved before investigation_started (10:19:32 < 10:19:40)
          (s) => {
            s.timeline[3]!.occurredAt = "2026-12-13T10:19:32Z";
            s.timeline[3]!.recordedAt = "2026-12-13T10:19:32Z";
          },
          // 3. duplicate closed with new timelineId TL-AND-005
          (s) => {
            s.timeline.push({
              ...s.timeline[4]!,
              timelineId: "TL-AND-005",
            });
          },
        ];

        for (const placement of ["obs", "sr"] as const) {
          for (const mutateSos of negReconciledMutations) {
            const neg = runReconciledSos(placement, mutateSos);
            expect(neg.passed).toBe(false);
            expect(neg.liveAcceptanceEligible).toBe(false);
            expect(neg.canAutoRecordAcceptance).toBe(false);
            expect(neg.errors.length).toBeGreaterThan(0);
          }
        }

        // 4 previously-falsely-rejected positives: recordedAt 10:19:40.001Z (while updatedAt/occurredAt = 10:19:40.000Z), with settled=10:19:40Z and settled=10:19:41Z
        for (const placement of ["obs", "sr"] as const) {
          for (const settledAt of [
            "2026-12-13T10:19:40Z",
            "2026-12-13T10:19:41Z",
          ] as const) {
            const posClockSep = runReconciledSos(
              placement,
              (s) => {
                s.event.updatedAt = "2026-12-13T10:19:40.000Z";
                s.timeline[2]!.occurredAt = "2026-12-13T10:19:40.000Z";
                s.timeline[3]!.occurredAt = "2026-12-13T10:19:40.000Z";
                s.timeline[4]!.occurredAt = "2026-12-13T10:19:40.000Z";
                s.timeline[4]!.recordedAt = "2026-12-13T10:19:40.001Z";
              },
              settledAt,
            );
            expect(posClockSep.passed).toBe(true);
            expect(posClockSep.liveAcceptanceEligible).toBe(true);
            expect(posClockSep.canAutoRecordAcceptance).toBe(false);
            expect(posClockSep.errors).toEqual([]);
          }

          // Readback ceiling negative control: recordedAt > meta.timestamp / sr.observed_at_utc (10:19:45Z) must fail
          const negCeiling = runReconciledSos(placement, (s) => {
            s.timeline[4]!.recordedAt = "2026-12-13T10:19:45.001Z";
          });
          expect(negCeiling.passed).toBe(false);
          expect(negCeiling.liveAcceptanceEligible).toBe(false);
          expect(negCeiling.canAutoRecordAcceptance).toBe(false);
        }
      }, 20_000);
    });

    describe("Round-15 Codex review remediations", () => {
      const taskEnvelopePayload = {
        taskId: "TASK-AND-001",
        orderId: "TEST-ORDER-AND-001",
        status: "accepted",
        acceptedAt: "2026-12-13T10:12:10Z",
        driverId: "TEST-DRIVER-01",
      };

      const placeScenarioPayload = (
        targetIdx: number,
        placement: "obs" | "client" | "sr",
        data: unknown,
        requestId: string,
        metaTimestamp: string,
        metaOverrides: Record<string, unknown> = {},
      ) => {
        const baseEnv = toSnakeCaseApiEnvelope(data, requestId, metaTimestamp);
        const env = {
          ...baseEnv,
          meta: {
            ...(baseEnv.meta as Record<string, unknown>),
            ...metaOverrides,
          },
        };
        const envStr = JSON.stringify(env);
        return runRound9Case(
          (b) => {
            if (placement === "obs") {
              b.scenarios[targetIdx]!.observed_server_or_recipient = envStr;
            } else if (placement === "client") {
              b.scenarios[targetIdx]!.observed_client = envStr;
            }
          },
          (idx, payload) => {
            if (placement !== "sr" || idx !== targetIdx) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(sr, env);
            return true;
          },
        );
      };

      it("1. rejects empty/pending/negative observations on both ends and unrelated client payloads while preserving denied-then-regranted & same-order positives", () => {
        // 1a. All 22 scenarios with scenario + " " + device_alias or + " 尚待測試" must fail/block
        for (const suffix of ["", " 尚待測試"] as const) {
          const negFiller = runRound9Case((b) => {
            for (const s of b.scenarios) {
              const text = `${s.scenario} ${s.device_alias}${suffix}`;
              s.observed_client = text;
              s.observed_server_or_recipient = text;
            }
          });
          expect(negFiller.passed).toBe(false);
          expect(negFiller.liveAcceptanceEligible).toBe(false);
          expect(negFiller.canAutoRecordAcceptance).toBe(false);
          expect(
            negFiller.errors.length +
              negFiller.unverifiedItems.filter((u) => u.blocksLiveAcceptance)
                .length,
          ).toBeGreaterThan(0);
        }

        // 1b. Single observed_server_or_recipient negative texts ([6], [10], [18], [20])
        for (const [idx, text] of [
          [6, "相機沒有開啟，後台照片數為零"],
          [10, "離線後一直沒有恢復網路"],
          [18, "SOS 仍在待送，接收端沒有任何紀錄"],
          [20, "尚未登出，測試工作階段仍然有效"],
        ] as const) {
          const negObs = runRound9Case((b) => {
            b.scenarios[idx]!.observed_server_or_recipient = text;
          });
          expect(negObs.passed).toBe(false);
          expect(negObs.liveAcceptanceEligible).toBe(false);
          expect(negObs.canAutoRecordAcceptance).toBe(false);
          expect(negObs.errors.length).toBeGreaterThan(0);
        }

        // 1c. [0] observed_client negative vs legitimate denied-then-regranted positives
        const negPermClient = runRound9Case((b) => {
          b.scenarios[0]!.observed_client = "定位、相機、通知權限皆未重新授權";
        });
        expect(negPermClient.passed).toBe(false);
        expect(negPermClient.liveAcceptanceEligible).toBe(false);
        expect(negPermClient.canAutoRecordAcceptance).toBe(false);
        expect(negPermClient.errors.map((e) => e.code)).toContain(
          "MISSING_OR_NEGATIVE_READBACK_TEXT",
        );

        for (const validPermText of [
          "權限被拒絕後，定位、相機及通知權限都已重新授權",
          "Location, camera, and notifications denied first, then regranted in OS settings",
        ] as const) {
          const posPerm = runRound9Case((b) => {
            b.scenarios[0]!.observed_client = validPermText;
          });
          expect(posPerm.passed).toBe(true);
          expect(posPerm.liveAcceptanceEligible).toBe(true);
          expect(posPerm.canAutoRecordAcceptance).toBe(false);
          expect(posPerm.errors).toEqual([]);
        }

        // 1d. [4, 6, 8, 10, 12, 14, 16, 20] observed_client replaced with { unrelated: "other-data" } at scenario UTC_end
        for (const idx of [4, 6, 8, 10, 12, 14, 16, 20] as const) {
          const negClientUnrelated = runRound9Case((b) => {
            const scen = b.scenarios[idx]!;
            scen.observed_client = JSON.stringify(
              toSnakeCaseApiEnvelope(
                { unrelated: "other-data" },
                "REQ-R15-UNREL",
                scen.UTC_end,
              ),
            );
          });
          expect(negClientUnrelated.passed).toBe(false);
          expect(negClientUnrelated.liveAcceptanceEligible).toBe(false);
          expect(negClientUnrelated.canAutoRecordAcceptance).toBe(false);
          expect(negClientUnrelated.errors.length).toBeGreaterThan(0);
        }

        // 1e. [16] observed_client replaced with order-acceptance taskEnvelopePayload
        const negPushWithTask = runRound9Case((b) => {
          const scen = b.scenarios[16]!;
          scen.observed_client = JSON.stringify(
            toSnakeCaseApiEnvelope(
              taskEnvelopePayload,
              "REQ-R15-PUSH-TASK",
              scen.UTC_end,
            ),
          );
        });
        expect(negPushWithTask.passed).toBe(false);
        expect(negPushWithTask.liveAcceptanceEligible).toBe(false);
        expect(negPushWithTask.canAutoRecordAcceptance).toBe(false);
        expect(negPushWithTask.errors.length).toBeGreaterThan(0);

        // 1f. Positive control: same-order structured recovery sharing across [10] & [14] passes
        const sharedRecoveryJson = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              ...taskEnvelopePayload,
              status: "on_trip",
            },
            "REQ-R15-SHARE",
            "2026-12-13T10:16:30Z",
          ),
        );
        const posShared = runRound9Case((b) => {
          b.scenarios[10]!.UTC_end = "2026-12-13T10:17:00Z";
          b.scenarios[14]!.UTC_start = "2026-12-13T10:16:00Z";
          b.scenarios[10]!.observed_server_or_recipient = sharedRecoveryJson;
          b.scenarios[14]!.observed_server_or_recipient = sharedRecoveryJson;
        });
        expect(posShared.passed).toBe(true);
        expect(posShared.liveAcceptanceEligible).toBe(true);
        expect(posShared.canAutoRecordAcceptance).toBe(false);
        expect(posShared.errors).toEqual([]);
      }, 30_000);

      it("2. redacts AddressPayload fields & multi-value inline labels without echo while allowing empty waypoints: []", () => {
        // 2a. pickup.normalizedAddress and pickup.addressName across snake (obs/client/sr) and camel (obs)
        for (const addrField of ["normalizedAddress", "addressName"] as const) {
          const orderPayload = {
            orderId: "TEST-ORDER-AND-001",
            orderDomain: "owned",
            status: "driver_accepted",
            pickup: {
              address: "[REDACTED]",
              [addrField]: "TEST-STREET-789",
            },
          };

          const camelEnv = {
            data: orderPayload,
            meta: {
              requestId: "REQ-R15-ADDR-CAMEL",
              timestamp: "2026-12-13T10:12:30Z",
            },
          };
          const camelStr = JSON.stringify(camelEnv);
          const negCamelObs = runRound9Case((b) => {
            b.scenarios[4]!.observed_server_or_recipient = camelStr;
          });
          expect(negCamelObs.passed).toBe(false);
          expect(negCamelObs.liveAcceptanceEligible).toBe(false);
          expect(negCamelObs.canAutoRecordAcceptance).toBe(false);
          expect(negCamelObs.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negCamelObs.sensitiveLeaks.length).toBeGreaterThan(0);

          for (const placement of ["obs", "client", "sr"] as const) {
            const negSnake = placeScenarioPayload(
              4,
              placement,
              orderPayload,
              "REQ-R15-ADDR-SNAKE",
              "2026-12-13T10:12:30Z",
            );
            expect(negSnake.passed).toBe(false);
            expect(negSnake.liveAcceptanceEligible).toBe(false);
            expect(negSnake.canAutoRecordAcceptance).toBe(false);
            expect(negSnake.errors.map((e) => e.code)).toContain(
              "SENSITIVE_DATA_LEAK",
            );
            expect(negSnake.sensitiveLeaks.length).toBeGreaterThan(0);
          }

          for (const [envObj, envStr] of [
            [camelEnv, camelStr],
            [
              toSnakeCaseApiEnvelope(
                orderPayload,
                "REQ-R15-ADDR-SNAKE",
                "2026-12-13T10:12:30Z",
              ),
              JSON.stringify(
                toSnakeCaseApiEnvelope(
                  orderPayload,
                  "REQ-R15-ADDR-SNAKE",
                  "2026-12-13T10:12:30Z",
                ),
              ),
            ],
          ] as const) {
            expect(redactDriverEvidenceText(envStr)).not.toContain(
              "TEST-STREET-789",
            );
            expect(
              JSON.stringify(redactDriverEvidenceObject(envObj)),
            ).not.toContain("TEST-STREET-789");
            const declLeak = runRound9Case((b) => {
              b.unverifiedDeclarations = [
                {
                  gate: "bundle",
                  path: "$",
                  code: "ADDR_FIELD_LEAK",
                  blocksLiveAcceptance: true,
                  message: envStr,
                },
              ];
            });
            expect(declLeak.passed).toBe(false);
            for (const err of declLeak.errors) {
              expect(err.message).not.toContain("TEST-STREET-789");
            }
            for (const item of declLeak.unverifiedItems) {
              expect(item.message).not.toContain("TEST-STREET-789");
            }
            expect(formatEvaluationFailureSummary(declLeak)).not.toContain(
              "TEST-STREET-789",
            );
          }
        }

        // 2b. Multi-value / multi-word inline trip UI labels
        const multiValueCases = [
          {
            raw: "行程資訊 旅客名單：TEST-ONE、TEST-TWO",
            forbiddenTokens: ["TEST-ONE", "TEST-TWO"],
          },
          {
            raw: "行程資訊 規劃停靠點（非導航路線）：TEST-ONE → TEST-TWO",
            forbiddenTokens: ["TEST-ONE", "TEST-TWO"],
          },
          {
            raw: "行程資訊 Pickup: 123 TEST-TWO North",
            forbiddenTokens: ["TEST-TWO", "North"],
          },
        ] as const;

        for (const mv of multiValueCases) {
          for (const tok of mv.forbiddenTokens) {
            expect(redactDriverEvidenceText(mv.raw)).not.toContain(tok);
            expect(
              JSON.stringify(redactDriverEvidenceObject({ msg: mv.raw })),
            ).not.toContain(tok);
          }
          const negClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = mv.raw;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "MULTI_VAL_LEAK",
                blocksLiveAcceptance: true,
                message: mv.raw,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          for (const tok of mv.forbiddenTokens) {
            for (const err of declLeak.errors) {
              expect(err.message).not.toContain(tok);
            }
            for (const item of declLeak.unverifiedItems) {
              expect(item.message).not.toContain(tok);
            }
            expect(formatEvaluationFailureSummary(declLeak)).not.toContain(tok);
          }
        }

        // 2c. Positive controls: [REDACTED] multi-value / AddressPayload & empty waypoints: []
        for (const safeText of [
          "行程資訊 旅客名單：[REDACTED]",
          "行程資訊 旅客名單：[REDACTED]、[REDACTED]",
          "行程資訊 規劃停靠點（非導航路線）：[REDACTED] → [REDACTED]",
          "行程資訊 Pickup: [REDACTED]",
        ] as const) {
          expect(redactDriverEvidenceText(safeText)).toBe(safeText);
          const posText = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = safeText;
          });
          expect(posText.passed).toBe(true);
          expect(posText.sensitiveLeaks).toEqual([]);
          expect(posText.errors).toEqual([]);
        }

        const safeAddressOrder = {
          orderId: "TEST-ORDER-AND-001",
          orderDomain: "owned",
          status: "driver_accepted",
          pickup: {
            address: "[REDACTED]",
            normalizedAddress: "[REDACTED]",
            addressName: "[REDACTED]",
          },
        };
        const safeAddressEnv = toSnakeCaseApiEnvelope(
          safeAddressOrder,
          "REQ-R15-ADDR-POS",
          "2026-12-13T10:12:30Z",
        );
        expect(redactDriverEvidenceObject(safeAddressEnv)).toEqual(
          safeAddressEnv,
        );
        const posAddress = runRound9Case((b) => {
          b.scenarios[4]!.observed_server_or_recipient =
            JSON.stringify(safeAddressEnv);
        });
        expect(posAddress.passed).toBe(true);
        expect(posAddress.sensitiveLeaks).toEqual([]);
        expect(posAddress.errors).toEqual([]);

        const taskWithEmptyWaypoints = {
          ...taskEnvelopePayload,
          sourcePlatform: null,
          proof: null,
          completedAt: null,
          waypoints: [] as unknown[],
        };
        for (const env of [
          {
            data: taskWithEmptyWaypoints,
            meta: {
              requestId: "REQ-R15-WP-CAMEL",
              timestamp: "2026-12-13T10:12:30Z",
            },
          },
          toSnakeCaseApiEnvelope(
            taskWithEmptyWaypoints,
            "REQ-R15-WP-SNAKE",
            "2026-12-13T10:12:30Z",
          ),
        ] as const) {
          expect(redactDriverEvidenceObject(env)).toEqual(env);
          const posWp = runRound9Case((b) => {
            b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(env);
          });
          expect(posWp.passed).toBe(true);
          expect(posWp.liveAcceptanceEligible).toBe(true);
          expect(posWp.canAutoRecordAcceptance).toBe(false);
          expect(posWp.sensitiveLeaks).toEqual([]);
          expect(posWp.errors).toEqual([]);
        }
      }, 30_000);

      it("3. enforces distinct proof photos, complete expenseItems, complianceGates evidenceRefs, and pre-merge client/server/proof_detail consistency", () => {
        const completedTask = {
          ...taskEnvelopePayload,
          status: "completed",
          completedAt: "2026-12-13T10:13:30Z",
          proof: { photos: ["TEST-PHOTO-AND-01"] },
        };
        const baseOrder = {
          orderId: "TEST-ORDER-AND-001",
          orderDomain: "owned",
          status: "completed",
          proofRequirements: {
            minPhotoCount: 1,
            signoffRequired: false,
            expenseProofRequired: false,
          },
        };
        const makeProofGate = (
          overrides: Record<string, unknown> = {},
        ): Record<string, unknown> => ({
          gateType: "proof",
          title: "Completion proof bundle",
          state: "clear",
          required: true,
          blocking: false,
          evidenceState: "verified",
          evidenceRefs: ["photos:1"],
          missingItems: [],
          nextAction: "Required completion proof has been captured.",
          reviewerLabel: "ops dispatch / finance review",
          overrideAllowed: false,
          overrideActors: [],
          impacts: [
            { stage: "dispatch", effect: "clear", reason: "clear" },
            { stage: "completion", effect: "clear", reason: "clear" },
            { stage: "settlement", effect: "clear", reason: "clear" },
          ],
          ...overrides,
        });

        for (const placement of ["obs", "client", "sr"] as const) {
          // 3a. Duplicate photos ("TEST-PHOTO-AND-01" x2) with minPhotoCount=2 must fail
          const negDupPhotos = placeScenarioPayload(
            6,
            placement,
            {
              task: {
                ...completedTask,
                proof: { photos: ["TEST-PHOTO-AND-01", "TEST-PHOTO-AND-01"] },
              },
              order: {
                ...baseOrder,
                proofRequirements: {
                  minPhotoCount: 2,
                  signoffRequired: false,
                  expenseProofRequired: false,
                },
              },
            },
            "REQ-R15-DUP-PHOTO",
            "2026-12-13T10:13:40Z",
          );
          expect(negDupPhotos.passed).toBe(false);
          expect(negDupPhotos.liveAcceptanceEligible).toBe(false);
          expect(negDupPhotos.canAutoRecordAcceptance).toBe(false);
          expect(negDupPhotos.errors.length).toBeGreaterThan(0);

          // Positive control: two distinct photos pass
          const posTwoPhotos = placeScenarioPayload(
            6,
            placement,
            {
              task: {
                ...completedTask,
                proof: { photos: ["TEST-PHOTO-AND-01", "TEST-PHOTO-AND-02"] },
              },
              order: {
                ...baseOrder,
                proofRequirements: {
                  minPhotoCount: 2,
                  signoffRequired: false,
                  expenseProofRequired: false,
                },
              },
            },
            "REQ-R15-TWO-PHOTO",
            "2026-12-13T10:13:40Z",
          );
          expect(posTwoPhotos.passed).toBe(true);
          expect(posTwoPhotos.errors).toEqual([]);

          // 3b. expenseProofRequired=true with [], [null], or missing attachmentId must fail
          for (const badExpenseItems of [
            [],
            [null],
            [{ type: "parking", amountMinor: 1000 }],
          ]) {
            const negExpense = placeScenarioPayload(
              6,
              placement,
              {
                task: {
                  ...completedTask,
                  proof: {
                    photos: ["TEST-PHOTO-AND-01"],
                    expenseItems: badExpenseItems,
                  },
                },
                order: {
                  ...baseOrder,
                  proofRequirements: {
                    minPhotoCount: 1,
                    signoffRequired: false,
                    expenseProofRequired: true,
                  },
                },
              },
              "REQ-R15-EXP-NEG",
              "2026-12-13T10:13:40Z",
            );
            expect(negExpense.passed).toBe(false);
            expect(negExpense.liveAcceptanceEligible).toBe(false);
            expect(negExpense.canAutoRecordAcceptance).toBe(false);
            expect(negExpense.errors.length).toBeGreaterThan(0);
          }

          // Positive control: complete expenseItems item passes
          const posExpense = placeScenarioPayload(
            6,
            placement,
            {
              task: {
                ...completedTask,
                proof: {
                  photos: ["TEST-PHOTO-AND-01"],
                  expenseItems: [
                    {
                      type: "parking",
                      amountMinor: 1000,
                      attachmentId: "TEST-EXPENSE-ATT-01",
                    },
                  ],
                },
              },
              order: {
                ...baseOrder,
                proofRequirements: {
                  minPhotoCount: 1,
                  signoffRequired: false,
                  expenseProofRequired: true,
                },
              },
            },
            "REQ-R15-EXP-POS",
            "2026-12-13T10:13:40Z",
          );
          expect(posExpense.passed).toBe(true);
          expect(posExpense.errors).toEqual([]);

          // 3c. Contradictory complianceGates evidenceRefs (["photos:2"] with 1 photo) must fail
          const negGateCount = placeScenarioPayload(
            6,
            placement,
            {
              ...completedTask,
              complianceGates: [makeProofGate({ evidenceRefs: ["photos:2"] })],
            },
            "REQ-R15-GATE-NEG",
            "2026-12-13T10:13:40Z",
          );
          expect(negGateCount.passed).toBe(false);
          expect(negGateCount.liveAcceptanceEligible).toBe(false);
          expect(negGateCount.canAutoRecordAcceptance).toBe(false);
          expect(negGateCount.errors.length).toBeGreaterThan(0);

          // Positive control: clear gate with matching photos:1 passes
          const posGateCount = placeScenarioPayload(
            6,
            placement,
            {
              ...completedTask,
              complianceGates: [makeProofGate({ evidenceRefs: ["photos:1"] })],
            },
            "REQ-R15-GATE-POS",
            "2026-12-13T10:13:40Z",
          );
          expect(posGateCount.passed).toBe(true);
          expect(posGateCount.errors).toEqual([]);
        }

        // 3d. Matching client & obs envelopes (TEST-PHOTO-AND-01) contradicting proof_detail.photo_ref (TEST-PHOTO-AND-02) must fail
        const completedTaskClientStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            completedTask,
            "REQ-R15-DETAIL-REF-CLI",
            "2026-12-13T10:13:35Z",
          ),
        );
        const completedTaskObsStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            completedTask,
            "REQ-R15-DETAIL-REF-OBS",
            "2026-12-13T10:13:40Z",
          ),
        );
        const negDetailMismatch = runRound9Case((b) => {
          b.scenarios[6]!.observed_client = completedTaskClientStr;
          b.scenarios[6]!.observed_server_or_recipient = completedTaskObsStr;
          (
            b.scenarios[6]!.proof_detail as unknown as Record<string, unknown>
          ).photo_ref = "TEST-PHOTO-AND-02";
        });
        expect(negDetailMismatch.passed).toBe(false);
        expect(negDetailMismatch.liveAcceptanceEligible).toBe(false);
        expect(negDetailMismatch.canAutoRecordAcceptance).toBe(false);
        expect(negDetailMismatch.errors.length).toBeGreaterThan(0);

        const posDetailMatch = runRound9Case((b) => {
          b.scenarios[6]!.observed_client = completedTaskClientStr;
          b.scenarios[6]!.observed_server_or_recipient = completedTaskObsStr;
          (
            b.scenarios[6]!.proof_detail as unknown as Record<string, unknown>
          ).photo_ref = "TEST-PHOTO-AND-01";
        });
        expect(posDetailMatch.passed).toBe(true);
        expect(posDetailMatch.errors).toEqual([]);
      }, 30_000);

      it("4. requires explicit non-empty SOS timeline with duty_acknowledged & valid eventTypes while allowing async attachment_scan_updated past event.updatedAt within readback window", () => {
        const makeReconciledOpsSos = () => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          const fullEvent = {
            ...base.event,
            clientEventId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
            eventNo: "SOS-20261213101920-AND001",
            incidentId: "INC-AND-001",
            createdAt: "2026-12-13T10:19:20Z",
            fleetReportConfirmedAt: "2026-12-13T10:19:20Z",
          };
          return {
            event: fullEvent,
            timeline: [
              {
                timelineId: "TL-AND-000",
                sosEventId: "SOS-ANDROID-001",
                eventType: "incident_created",
                actorType: "system",
                actorId: "system.driver-sos",
                occurredAt: "2026-12-13T10:19:20Z",
                recordedAt: "2026-12-13T10:19:20Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  eventNo: fullEvent.eventNo,
                  urgentAlertOutboxId: "OUTBOX-AND-01",
                  urgentAlertStatus: "pending",
                },
              },
              {
                ...base.timeline[0]!,
                payload: {
                  incidentId: fullEvent.incidentId,
                  acknowledgedByActorId: "DUTY-TEST-01",
                  note: null,
                },
              },
              {
                timelineId: "TL-AND-003",
                sosEventId: "SOS-ANDROID-001",
                eventType: "investigation_started",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-004",
                sosEventId: "SOS-ANDROID-001",
                eventType: "resolved",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-002",
                sosEventId: "SOS-ANDROID-001",
                eventType: "closed",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
            ] as Array<Record<string, unknown>>,
          };
        };

        const runSosCase = (
          placement: "obs" | "sr",
          mutate: (sos: ReturnType<typeof makeReconciledOpsSos>) => void,
        ) => {
          const data = makeReconciledOpsSos();
          mutate(data);
          return runRound9Case(
            (b) => {
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                  toSnakeCaseApiEnvelope(
                    data,
                    "REQ-R15-SOS",
                    "2026-12-13T10:19:45Z",
                  ),
                );
              }
            },
            (idx, payload) => {
              if (placement !== "sr" || idx !== 18) {
                return false;
              }
              Object.assign(
                payload.server_readback as Record<string, unknown>,
                deepToSnake(data) as Record<string, unknown>,
              );
              return true;
            },
          );
        };

        for (const placement of ["obs", "sr"] as const) {
          // 4a. Empty timeline=[], missing duty_acknowledged, or invalid eventType must fail
          const negEmpty = runSosCase(placement, (s) => {
            s.timeline = [];
          });
          expect(negEmpty.passed).toBe(false);
          expect(negEmpty.liveAcceptanceEligible).toBe(false);
          expect(negEmpty.canAutoRecordAcceptance).toBe(false);

          const negMissingAck = runSosCase(placement, (s) => {
            s.timeline = s.timeline.filter(
              (entry) => entry.eventType !== "duty_acknowledged",
            );
          });
          expect(negMissingAck.passed).toBe(false);
          expect(negMissingAck.liveAcceptanceEligible).toBe(false);
          expect(negMissingAck.canAutoRecordAcceptance).toBe(false);

          const negInvalidType = runSosCase(placement, (s) => {
            const ackEntry = s.timeline.find(
              (entry) => entry.eventType === "duty_acknowledged",
            )!;
            ackEntry.eventType = "invalid";
          });
          expect(negInvalidType.passed).toBe(false);
          expect(negInvalidType.liveAcceptanceEligible).toBe(false);
          expect(negInvalidType.canAutoRecordAcceptance).toBe(false);

          // 4b. Legal resend positive control (duplicate: true with explicit duty_acknowledged)
          const posResend = runSosCase(placement, (s) => {
            (s as Record<string, unknown>).receipt = {
              sosEventId: s.event.sosEventId,
              incidentId: s.event.incidentId,
              clientEventId: s.event.clientEventId,
              eventNo: s.event.eventNo,
              duplicate: true,
              serverReceivedAt: s.event.serverReceivedAt,
              fleetReportConfirmedAt: s.event.fleetReportConfirmedAt,
            };
          });
          expect(posResend.passed).toBe(true);
          expect(posResend.errors).toEqual([]);

          // 4c. Attachment upload + async scan updated at 10:19:39Z (<= updatedAt) & 10:19:42Z (> updatedAt, <= meta 10:19:45Z) pass; 10:19:46Z & 10:19:25Z fail
          const addAttachmentScanTimeline = (
            s: ReturnType<typeof makeReconciledOpsSos>,
            scanTs: string,
          ) => {
            s.timeline.push(
              {
                timelineId: "TL-AND-ATT-UP",
                sosEventId: "SOS-ANDROID-001",
                eventType: "attachment_uploaded",
                actorType: "driver",
                actorId: "TEST-DRIVER-01",
                occurredAt: "2026-12-13T10:19:26Z",
                recordedAt: "2026-12-13T10:19:26Z",
                payload: {
                  attachmentId: "ATT-SOS-AND-01",
                  attachmentType: "photo",
                  objectKey: "sos/SOS-ANDROID-001/att-01.jpg",
                  contentType: "image/jpeg",
                  fileSize: 1024,
                },
              },
              {
                timelineId: "TL-AND-ATT-SCAN",
                sosEventId: "SOS-ANDROID-001",
                eventType: "attachment_scan_updated",
                actorType: "system",
                actorId: "clamav-managed-scanner",
                occurredAt: scanTs,
                recordedAt: scanTs,
                payload: {
                  attachmentId: "ATT-SOS-AND-01",
                  scanStatus: "clean",
                  scannerProvider: "clamav-managed-scanner",
                  scanReason: null,
                  scanAttemptCount: 1,
                  failClosed: false,
                },
              },
            );
          };

          for (const okScanTs of [
            "2026-12-13T10:19:39Z",
            "2026-12-13T10:19:42Z",
          ] as const) {
            const posScan = runSosCase(placement, (s) =>
              addAttachmentScanTimeline(s, okScanTs),
            );
            expect(posScan.passed).toBe(true);
            expect(posScan.liveAcceptanceEligible).toBe(true);
            expect(posScan.canAutoRecordAcceptance).toBe(false);
            expect(posScan.errors).toEqual([]);
          }

          for (const badScanTs of [
            "2026-12-13T10:19:46Z",
            "2026-12-13T10:19:25Z",
          ] as const) {
            const negScan = runSosCase(placement, (s) =>
              addAttachmentScanTimeline(s, badScanTs),
            );
            expect(negScan.passed).toBe(false);
            expect(negScan.liveAcceptanceEligible).toBe(false);
            expect(negScan.canAutoRecordAcceptance).toBe(false);
            expect(negScan.errors.length).toBeGreaterThan(0);
          }
        }
      }, 30_000);
    });

    describe("Round-16 Codex review remediations", () => {
      const taskEnvelopePayload = {
        taskId: "TASK-AND-001",
        orderId: "TEST-ORDER-AND-001",
        status: "accepted",
        acceptedAt: "2026-12-13T10:12:10Z",
        driverId: "TEST-DRIVER-01",
      };

      const placeScenarioPayload = (
        targetIdx: number,
        placement: "obs" | "client" | "sr",
        data: unknown,
        requestId: string,
        metaTimestamp: string,
        metaOverrides: Record<string, unknown> = {},
      ) => {
        const baseEnv = toSnakeCaseApiEnvelope(data, requestId, metaTimestamp);
        const env = {
          ...baseEnv,
          meta: {
            ...(baseEnv.meta as Record<string, unknown>),
            ...metaOverrides,
          },
        };
        const envStr = JSON.stringify(env);
        return runRound9Case(
          (b) => {
            if (placement === "obs") {
              b.scenarios[targetIdx]!.observed_server_or_recipient = envStr;
            } else if (placement === "client") {
              b.scenarios[targetIdx]!.observed_client = envStr;
            }
          },
          (idx, payload) => {
            if (placement !== "sr" || idx !== targetIdx) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(sr, env);
            return true;
          },
        );
      };

      it("1. rejects generic readback fillers, waiting/pending phrases, bare confirmed/orderId envelopes, and null/out-of-window push receivedAt while keeping active-login and denied-then-regranted positives", () => {
        // 1a. All 22 scenarios with "<Label> readback" on both ends must fail/block
        const readbackLabels = [
          "Permission",
          "Session",
          "Order",
          "Proof",
          "Background",
          "Network",
          "Process",
          "Reboot",
          "Push",
          "SOS",
          "Cleanup",
        ] as const;
        const negReadbackFiller = runRound9Case((b) => {
          for (let i = 0; i < b.scenarios.length; i += 1) {
            const text = `${readbackLabels[i >> 1]!} readback`;
            b.scenarios[i]!.observed_client = text;
            b.scenarios[i]!.observed_server_or_recipient = text;
          }
        });
        expect(negReadbackFiller.passed).toBe(false);
        expect(negReadbackFiller.liveAcceptanceEligible).toBe(false);
        expect(negReadbackFiller.canAutoRecordAcceptance).toBe(false);
        expect(
          negReadbackFiller.errors.length +
            negReadbackFiller.unverifiedItems.filter(
              (u) => u.blocksLiveAcceptance,
            ).length,
        ).toBeGreaterThan(0);

        // 1b. Single [18] obs and [16] obs waiting/pending texts must fail
        for (const [idx, text] of [
          [18, "SOS 復網後接收端仍在等待簽收與結清"],
          [16, "推播回讀顯示送達狀態為待送"],
        ] as const) {
          const negPending = runRound9Case((b) => {
            b.scenarios[idx]!.observed_server_or_recipient = text;
          });
          expect(negPending.passed).toBe(false);
          expect(negPending.liveAcceptanceEligible).toBe(false);
          expect(negPending.canAutoRecordAcceptance).toBe(false);
          expect(negPending.errors.map((e) => e.code)).toContain(
            "MISSING_OR_NEGATIVE_READBACK_TEXT",
          );
        }

        // 1c. Positive controls: [2] active session after login & [0] denied-then-regranted CJK phrasing
        const posActiveLogin = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient =
            "Driver session is active for driver-android-01 after successful login";
        });
        expect(posActiveLogin.passed).toBe(true);
        expect(posActiveLogin.liveAcceptanceEligible).toBe(true);
        expect(posActiveLogin.canAutoRecordAcceptance).toBe(false);
        expect(posActiveLogin.errors).toEqual([]);

        const posPermRegrant = runRound9Case((b) => {
          b.scenarios[0]!.observed_client =
            "定位、相機及通知權限先遭拒絕再重新授權成功";
        });
        expect(posPermRegrant.passed).toBe(true);
        expect(posPermRegrant.liveAcceptanceEligible).toBe(true);
        expect(posPermRegrant.canAutoRecordAcceptance).toBe(false);
        expect(posPermRegrant.errors).toEqual([]);

        // Negative control: [20] post_test_cleanup session still active after logout must fail
        const negCleanupActive = runRound9Case((b) => {
          b.scenarios[20]!.observed_server_or_recipient =
            "Driver session is active for driver-android-01 after logout";
        });
        expect(negCleanupActive.passed).toBe(false);
        expect(negCleanupActive.liveAcceptanceEligible).toBe(false);
        expect(negCleanupActive.canAutoRecordAcceptance).toBe(false);
        expect(negCleanupActive.errors.map((e) => e.code)).toContain(
          "MISSING_OR_NEGATIVE_READBACK_TEXT",
        );

        // 1d. Structured envelope data={status:"confirmed"} in [6,8,10,12,14,16,20] client/obs must fail
        const baseBundle = makeValidBundle();
        for (const idx of [6, 8, 10, 12, 14, 16, 20] as const) {
          const utcEnd = baseBundle.scenarios[idx]!.UTC_end;
          for (const placement of ["client", "obs"] as const) {
            const negConfirmed = placeScenarioPayload(
              idx,
              placement,
              { status: "confirmed" },
              `REQ-R16-CONF-${idx}-${placement}`,
              utcEnd,
            );
            expect(negConfirmed.passed).toBe(false);
            expect(negConfirmed.liveAcceptanceEligible).toBe(false);
            expect(negConfirmed.canAutoRecordAcceptance).toBe(false);
            expect(negConfirmed.errors.length).toBeGreaterThan(0);
          }
        }

        // 1e. Structured envelope data={orderId:"TEST-ORDER-AND-001"} in [4,6,8,10,12,14] client must fail
        for (const idx of [4, 6, 8, 10, 12, 14] as const) {
          const utcEnd = baseBundle.scenarios[idx]!.UTC_end;
          const negBareOrderId = placeScenarioPayload(
            idx,
            "client",
            { orderId: "TEST-ORDER-AND-001" },
            `REQ-R16-ORD-${idx}`,
            utcEnd,
          );
          expect(negBareOrderId.passed).toBe(false);
          expect(negBareOrderId.liveAcceptanceEligible).toBe(false);
          expect(negBareOrderId.canAutoRecordAcceptance).toBe(false);
          expect(negBareOrderId.errors.length).toBeGreaterThan(0);
        }

        // 1f. [16] Push receivedAt=null or out-of-window across client/obs/sr must fail; in-window deliveredAt & receivedAt pass
        const pushUtcEnd = baseBundle.scenarios[16]!.UTC_end;
        for (const placement of ["client", "obs", "sr"] as const) {
          for (const badPushData of [
            { receivedAt: null },
            {
              pushEventId: "PUSH-ANDROID-001",
              status: "received",
              receivedAt: "2026-12-12T00:00:00Z",
            },
          ]) {
            const negPush = placeScenarioPayload(
              16,
              placement,
              badPushData,
              `REQ-R16-PUSH-NEG-${placement}`,
              pushUtcEnd,
            );
            expect(negPush.passed).toBe(false);
            expect(negPush.liveAcceptanceEligible).toBe(false);
            expect(negPush.canAutoRecordAcceptance).toBe(false);
            expect(negPush.errors.length).toBeGreaterThan(0);
          }

          for (const goodPushData of [
            {
              pushEventId: "PUSH-ANDROID-001",
              status: "delivered",
              deliveredAt: "2026-12-13T10:18:10Z",
              ...(placement === "client"
                ? { deviceReceiptObserved: true }
                : {}),
            },
            {
              pushEventId: "PUSH-ANDROID-001",
              status: "received",
              receivedAt: "2026-12-13T10:18:10Z",
            },
          ]) {
            const posPush = placeScenarioPayload(
              16,
              placement,
              goodPushData,
              `REQ-R16-PUSH-POS-${placement}`,
              pushUtcEnd,
            );
            expect(posPush.passed).toBe(true);
            expect(posPush.liveAcceptanceEligible).toBe(true);
            expect(posPush.canAutoRecordAcceptance).toBe(false);
            expect(posPush.errors).toEqual([]);
          }
        }
      }, 30_000);

      it("2. detects and redacts newline-separated, partial-[REDACTED] comma-separated, and apostrophe-containing multi-value PII without diagnostic echo", () => {
        const leakSamples = [
          "已接單，行程資訊已顯示\n旅客名單\nTEST-ONE、TEST-TWO",
          "行程資訊 旅客名單：[REDACTED]，TEST-TWO",
          "行程資訊 旅客名單：O'NEIL、TEST-TWO",
        ] as const;

        for (const sample of leakSamples) {
          const negClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = sample;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          expect(redactDriverEvidenceText(sample)).not.toContain("TEST-TWO");
          expect(redactDriverEvidenceText(sample)).not.toContain("TEST-ONE");
          expect(redactDriverEvidenceText(sample)).not.toContain("NEIL");
          expect(
            JSON.stringify(redactDriverEvidenceObject({ detail: sample })),
          ).not.toContain("TEST-TWO");

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          for (const err of declLeak.errors) {
            expect(err.message).not.toContain("TEST-TWO");
          }
          for (const item of declLeak.unverifiedItems) {
            expect(item.message).not.toContain("TEST-TWO");
          }
          expect(formatEvaluationFailureSummary(declLeak)).not.toContain(
            "TEST-TWO",
          );
        }

        for (const safeSample of [
          "已接單，行程資訊已顯示\n旅客名單\n[REDACTED]、[REDACTED]",
          "行程資訊 旅客名單：[REDACTED]，[REDACTED]",
        ] as const) {
          expect(redactDriverEvidenceText(safeSample)).toBe(safeSample);
          const posClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = safeSample;
          });
          expect(posClient.passed).toBe(true);
          expect(posClient.liveAcceptanceEligible).toBe(true);
          expect(posClient.canAutoRecordAcceptance).toBe(false);
          expect(posClient.sensitiveLeaks).toEqual([]);
          expect(posClient.errors).toEqual([]);
        }
      }, 30_000);

      it("3. correlates proof signatureId, expenseItems, per-photo ref/sha256 pairing across client/obs, and rejects non-empty gate signature ref when proof.signatureId is null", () => {
        const completedTask = {
          ...taskEnvelopePayload,
          status: "completed",
          completedAt: "2026-12-13T10:13:30Z",
          proof: { photos: ["TEST-PHOTO-AND-01"] as unknown[] },
        };
        const baseOrder = {
          orderId: "TEST-ORDER-AND-001",
          orderDomain: "owned",
          status: "completed",
          proofRequirements: {
            minPhotoCount: 1,
            signoffRequired: false,
            expenseProofRequired: false,
          },
        };
        const makeProofGate = (
          overrides: Record<string, unknown> = {},
        ): Record<string, unknown> => ({
          gateType: "proof",
          title: "Completion proof bundle",
          state: "clear",
          required: true,
          blocking: false,
          evidenceState: "verified",
          evidenceRefs: ["photos:1"],
          missingItems: [],
          nextAction: "Required completion proof has been captured.",
          reviewerLabel: "ops dispatch / finance review",
          overrideAllowed: false,
          overrideActors: [],
          impacts: [
            { stage: "dispatch", effect: "clear", reason: "clear" },
            { stage: "completion", effect: "clear", reason: "clear" },
            { stage: "settlement", effect: "clear", reason: "clear" },
          ],
          ...overrides,
        });

        const makeRichOrderTask = (
          proofOverrides: Record<string, unknown> = {},
        ) => ({
          task: {
            ...completedTask,
            proof: {
              photos: ["TEST-PHOTO-AND-01", "TEST-PHOTO-AND-02"] as unknown[],
              signatureId: "TEST-SIGN-AND-01",
              expenseItems: [
                {
                  type: "parking",
                  amountMinor: 1000,
                  attachmentId: "TEST-EXP-AND-01",
                },
              ],
              ...proofOverrides,
            },
          },
          order: {
            ...baseOrder,
            proofRequirements: {
              minPhotoCount: 2,
              signoffRequired: true,
              expenseProofRequired: true,
            },
          },
        });

        const runClientObsProof = (
          clientData: unknown,
          obsData: unknown,
          reqId = "REQ-R16-PRF",
        ) =>
          runRound9Case((b) => {
            b.scenarios[6]!.observed_client = JSON.stringify(
              toSnakeCaseApiEnvelope(
                clientData,
                `${reqId}-CLI`,
                "2026-12-13T10:13:35Z",
              ),
            );
            b.scenarios[6]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                obsData,
                `${reqId}-OBS`,
                "2026-12-13T10:13:40Z",
              ),
            );
          });

        // 3a. Matching signatureId + expenseItems passes; mutating obs signatureId / attachmentId / amountMinor fails
        const baseRich = makeRichOrderTask();
        const posRich = runClientObsProof(
          baseRich,
          baseRich,
          "REQ-R16-RICH-OK",
        );
        expect(posRich.passed).toBe(true);
        expect(posRich.liveAcceptanceEligible).toBe(true);
        expect(posRich.canAutoRecordAcceptance).toBe(false);
        expect(posRich.errors).toEqual([]);

        for (const mutatedObsProof of [
          { signatureId: "TEST-SIGN-AND-02" },
          {
            expenseItems: [
              {
                type: "parking",
                amountMinor: 1000,
                attachmentId: "TEST-EXP-AND-02",
              },
            ],
          },
          {
            expenseItems: [
              {
                type: "parking",
                amountMinor: 2000,
                attachmentId: "TEST-EXP-AND-01",
              },
            ],
          },
        ]) {
          const negRich = runClientObsProof(
            baseRich,
            makeRichOrderTask(mutatedObsProof),
            "REQ-R16-RICH-NEG",
          );
          expect(negRich.passed).toBe(false);
          expect(negRich.liveAcceptanceEligible).toBe(false);
          expect(negRich.canAutoRecordAcceptance).toBe(false);
          expect(negRich.errors.length).toBeGreaterThan(0);
        }

        // 3b. Photo object {photoRef, sha256} pairing: swapped hashes across refs fails; whole-object reorder passes; third hash fails
        const h1 = sha256Hex("synthetic-file-1");
        const h2 = sha256Hex("synthetic-file-2");
        const h3 = sha256Hex("synthetic-file-3");
        const pairedClient = makeRichOrderTask({
          photos: [
            { photoRef: "TEST-PHOTO-AND-01", sha256: h1 },
            { photoRef: "TEST-PHOTO-AND-02", sha256: h2 },
          ],
        });
        const posPairedSameOrder = runClientObsProof(
          pairedClient,
          pairedClient,
          "REQ-R16-PAIR-SAME",
        );
        expect(posPairedSameOrder.passed).toBe(true);
        expect(posPairedSameOrder.errors).toEqual([]);

        const posPairedReordered = runClientObsProof(
          pairedClient,
          makeRichOrderTask({
            photos: [
              { photoRef: "TEST-PHOTO-AND-02", sha256: h2 },
              { photoRef: "TEST-PHOTO-AND-01", sha256: h1 },
            ],
          }),
          "REQ-R16-PAIR-REORDER",
        );
        expect(posPairedReordered.passed).toBe(true);
        expect(posPairedReordered.errors).toEqual([]);

        for (const badObsPhotos of [
          [
            { photoRef: "TEST-PHOTO-AND-01", sha256: h2 },
            { photoRef: "TEST-PHOTO-AND-02", sha256: h1 },
          ],
          [
            { photoRef: "TEST-PHOTO-AND-01", sha256: h1 },
            { photoRef: "TEST-PHOTO-AND-02", sha256: h3 },
          ],
        ]) {
          const negPaired = runClientObsProof(
            pairedClient,
            makeRichOrderTask({ photos: badObsPhotos }),
            "REQ-R16-PAIR-BAD",
          );
          expect(negPaired.passed).toBe(false);
          expect(negPaired.liveAcceptanceEligible).toBe(false);
          expect(negPaired.canAutoRecordAcceptance).toBe(false);
          expect(negPaired.errors.map((e) => e.code)).toContain(
            "PROOF_PHOTO_CLIENT_SERVER_MISMATCH",
          );
        }

        // 3c. Single-photo completedTask with proof.signatureId=null + non-empty gate signature ref must fail across client/obs/sr
        for (const placement of ["client", "obs", "sr"] as const) {
          const negNullSigGate = placeScenarioPayload(
            6,
            placement,
            {
              ...completedTask,
              proof: { photos: ["TEST-PHOTO-AND-01"], signatureId: null },
              complianceGates: [
                makeProofGate({
                  evidenceRefs: ["photos:1", "TEST-SIGN-AND-01"],
                }),
              ],
            },
            "REQ-R16-GATE-NULLSIG",
            "2026-12-13T10:13:40Z",
          );
          expect(negNullSigGate.passed).toBe(false);
          expect(negNullSigGate.liveAcceptanceEligible).toBe(false);
          expect(negNullSigGate.canAutoRecordAcceptance).toBe(false);
          expect(negNullSigGate.errors.length).toBeGreaterThan(0);

          const posMatchedSigGate = placeScenarioPayload(
            6,
            placement,
            {
              ...completedTask,
              proof: {
                photos: ["TEST-PHOTO-AND-01"],
                signatureId: "TEST-SIGN-AND-01",
              },
              complianceGates: [
                makeProofGate({
                  evidenceRefs: ["photos:1", "TEST-SIGN-AND-01"],
                }),
              ],
            },
            "REQ-R16-GATE-SIGOK",
            "2026-12-13T10:13:40Z",
          );
          expect(posMatchedSigGate.passed).toBe(true);
          expect(posMatchedSigGate.errors).toEqual([]);

          const posNullSigNoRef = placeScenarioPayload(
            6,
            placement,
            {
              ...completedTask,
              proof: { photos: ["TEST-PHOTO-AND-01"], signatureId: null },
              complianceGates: [makeProofGate({ evidenceRefs: ["photos:1"] })],
            },
            "REQ-R16-GATE-NONE",
            "2026-12-13T10:13:40Z",
          );
          expect(posNullSigNoRef.passed).toBe(true);
          expect(posNullSigNoRef.errors).toEqual([]);
        }
      }, 30_000);

      it("4. enforces official SOS {event, timeline} completeness, required timeline entry fields, and terminal status-timeline consistency across obs/sr", () => {
        const makeReconciledOpsSos = () => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          const fullEvent = {
            ...base.event,
            clientEventId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
            eventNo: "SOS-20261213101920-AND001",
            incidentId: "INC-AND-001",
            createdAt: "2026-12-13T10:19:20Z",
            fleetReportConfirmedAt: "2026-12-13T10:19:20Z",
          };
          return {
            event: fullEvent,
            timeline: [
              {
                timelineId: "TL-AND-000",
                sosEventId: "SOS-ANDROID-001",
                eventType: "incident_created",
                actorType: "system",
                actorId: "system.driver-sos",
                occurredAt: "2026-12-13T10:19:20Z",
                recordedAt: "2026-12-13T10:19:20Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  eventNo: fullEvent.eventNo,
                  urgentAlertOutboxId: "OUTBOX-AND-01",
                  urgentAlertStatus: "pending",
                },
              },
              {
                ...base.timeline[0]!,
                payload: {
                  incidentId: fullEvent.incidentId,
                  acknowledgedByActorId: "DUTY-TEST-01",
                  note: null,
                },
              },
              {
                timelineId: "TL-AND-003",
                sosEventId: "SOS-ANDROID-001",
                eventType: "investigation_started",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-004",
                sosEventId: "SOS-ANDROID-001",
                eventType: "resolved",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-002",
                sosEventId: "SOS-ANDROID-001",
                eventType: "closed",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
            ] as Array<Record<string, unknown>>,
          };
        };

        const runSosCase = (
          placement: "obs" | "sr",
          mutate: (sos: ReturnType<typeof makeReconciledOpsSos>) => void,
        ) => {
          const data = makeReconciledOpsSos();
          mutate(data);
          return runRound9Case(
            (b) => {
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                  toSnakeCaseApiEnvelope(
                    data,
                    "REQ-R16-SOS",
                    "2026-12-13T10:19:45Z",
                  ),
                );
              }
            },
            (idx, payload) => {
              if (placement !== "sr" || idx !== 18) {
                return false;
              }
              Object.assign(
                payload.server_readback as Record<string, unknown>,
                deepToSnake(data) as Record<string, unknown>,
              );
              return true;
            },
          );
        };

        for (const placement of ["obs", "sr"] as const) {
          const posFull = runSosCase(placement, () => {});
          expect(posFull.passed).toBe(true);
          expect(posFull.liveAcceptanceEligible).toBe(true);
          expect(posFull.canAutoRecordAcceptance).toBe(false);
          expect(posFull.errors).toEqual([]);

          const negMutations: Array<
            (s: ReturnType<typeof makeReconciledOpsSos>) => void
          > = [
            (s) => {
              delete (s as Record<string, unknown>).timeline;
            },
            (s) => {
              s.timeline = s.timeline.filter((e) => e.eventType !== "closed");
            },
            (s) => {
              s.timeline = s.timeline.filter(
                (e) => e.eventType === "duty_acknowledged",
              );
            },
            (s) => {
              for (const e of s.timeline) {
                delete e.timelineId;
              }
            },
            (s) => {
              const closedEntry = s.timeline.find(
                (e) => e.eventType === "closed",
              )!;
              delete closedEntry.actorType;
            },
            (s) => {
              const closedEntry = s.timeline.find(
                (e) => e.eventType === "closed",
              )!;
              delete closedEntry.payload;
            },
            (s) => {
              s.event.status = "resolved";
            },
            (s) => {
              s.timeline = s.timeline.filter(
                (e) => e.eventType !== "duty_acknowledged",
              );
            },
          ];

          for (const mutateNeg of negMutations) {
            const negRes = runSosCase(placement, mutateNeg);
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }

          // Positive control for resolved terminal status matching resolved timeline without closed row
          const posResolved = runSosCase(placement, (s) => {
            s.event.status = "resolved";
            s.timeline = s.timeline.filter((e) => e.eventType !== "closed");
            for (const e of s.timeline) {
              if (
                e.eventType === "investigation_started" ||
                e.eventType === "resolved"
              ) {
                (e.payload as Record<string, unknown>).incidentStatus =
                  "resolved";
              }
            }
          });
          expect(posResolved.passed).toBe(true);
          expect(posResolved.errors).toEqual([]);

          // Keep independent attachment scan clock controls (10:19:39Z & 10:19:42Z pass, 10:19:46Z fails)
          const addAttachmentScanTimeline = (
            s: ReturnType<typeof makeReconciledOpsSos>,
            scanTs: string,
          ) => {
            s.timeline.push(
              {
                timelineId: "TL-AND-ATT-UP",
                sosEventId: "SOS-ANDROID-001",
                eventType: "attachment_uploaded",
                actorType: "driver",
                actorId: "TEST-DRIVER-01",
                occurredAt: "2026-12-13T10:19:26Z",
                recordedAt: "2026-12-13T10:19:26Z",
                payload: {
                  attachmentId: "ATT-SOS-AND-01",
                  attachmentType: "photo",
                  objectKey: "sos/SOS-ANDROID-001/att-01.jpg",
                  contentType: "image/jpeg",
                  fileSize: 1024,
                },
              },
              {
                timelineId: "TL-AND-ATT-SCAN",
                sosEventId: "SOS-ANDROID-001",
                eventType: "attachment_scan_updated",
                actorType: "system",
                actorId: "clamav-managed-scanner",
                occurredAt: scanTs,
                recordedAt: scanTs,
                payload: {
                  attachmentId: "ATT-SOS-AND-01",
                  scanStatus: "clean",
                  scannerProvider: "clamav-managed-scanner",
                  scanReason: null,
                  scanAttemptCount: 1,
                  failClosed: false,
                },
              },
            );
          };

          for (const okScanTs of [
            "2026-12-13T10:19:39Z",
            "2026-12-13T10:19:42Z",
          ] as const) {
            const posScan = runSosCase(placement, (s) =>
              addAttachmentScanTimeline(s, okScanTs),
            );
            expect(posScan.passed).toBe(true);
            expect(posScan.errors).toEqual([]);
          }

          const negLateScan = runSosCase(placement, (s) =>
            addAttachmentScanTimeline(s, "2026-12-13T10:19:46Z"),
          );
          expect(negLateScan.passed).toBe(false);
          expect(negLateScan.liveAcceptanceEligible).toBe(false);
          expect(negLateScan.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);
    });

    describe("Round-17 Codex review remediations", () => {
      const taskEnvelopePayload = {
        taskId: "TASK-AND-001",
        orderId: "TEST-ORDER-AND-001",
        status: "accepted",
        acceptedAt: "2026-12-13T10:12:10Z",
        driverId: "TEST-DRIVER-01",
      };

      const placeScenarioPayload = (
        targetIdx: number,
        placement: "obs" | "client" | "sr",
        data: unknown,
        requestId: string,
        metaTimestamp: string,
      ) => {
        const env = toSnakeCaseApiEnvelope(data, requestId, metaTimestamp);
        const envStr = JSON.stringify(env);
        return runRound9Case(
          (b) => {
            if (placement === "obs") {
              b.scenarios[targetIdx]!.observed_server_or_recipient = envStr;
            } else if (placement === "client") {
              b.scenarios[targetIdx]!.observed_client = envStr;
            }
          },
          (idx, payload) => {
            if (placement !== "sr" || idx !== targetIdx) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(sr, env);
            return true;
          },
        );
      };

      it("1. detects and redacts English UI fulfillment labels and quoted multi-value PII across all diagnostic surfaces while preserving redacted positives", () => {
        const leakSamples = [
          "Order accepted, trip displayed\nPassenger roster\nTEST-ONE、TEST-TWO",
          "Order accepted, trip displayed\nTour leader / guide contact\nTEST-TWO",
          "Order accepted, trip displayed\nTour leader / guide phone\nTEST-TWO",
          "Order accepted, trip displayed\nReplacement vehicle user\nTEST-TWO",
          "Order accepted, trip displayed\nCase contact\nTEST-TWO",
          "Order accepted, trip displayed\nPlanned stops (not the navigation route)\nTEST-TWO",
          "Order accepted, trip displayed\nPickup contact name\nTEST-TWO",
          "Order accepted, trip displayed\nPickup contact phone\nTEST-TWO",
          "Order accepted, trip displayed\nSurname (self-reported)\nTEST-TWO",
          "Order accepted, trip displayed\n旅客名單：「[REDACTED]」、TEST-ONE、TEST-TWO",
          'Order accepted, trip displayed\nPassenger roster: "[REDACTED]", TEST-ONE, TEST-TWO',
          "Order accepted, trip displayed\n旅客名單：「TEST-ONE」、TEST-TWO",
        ] as const;

        for (const sample of leakSamples) {
          const negClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = sample;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          expect(redactDriverEvidenceText(sample)).not.toContain("TEST-TWO");
          expect(redactDriverEvidenceText(sample)).not.toContain("TEST-ONE");
          expect(
            JSON.stringify(redactDriverEvidenceObject({ detail: sample })),
          ).not.toContain("TEST-TWO");

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          for (const err of declLeak.errors) {
            expect(err.message).not.toContain("TEST-TWO");
          }
          for (const item of declLeak.unverifiedItems) {
            expect(item.message).not.toContain("TEST-TWO");
          }
          expect(formatEvaluationFailureSummary(declLeak)).not.toContain(
            "TEST-TWO",
          );
        }

        for (const safeSample of [
          "Order accepted, trip displayed\nPassenger roster\n[REDACTED]、[REDACTED]",
          "Order accepted, trip displayed\n旅客名單：「[REDACTED]」、「[REDACTED]」",
          "Order accepted, trip displayed\nPlanned stops (not the navigation route)\n[REDACTED] → [REDACTED]",
          "Order accepted, trip displayed\nTour leader / guide contact\n[REDACTED]",
        ] as const) {
          expect(redactDriverEvidenceText(safeSample)).toBe(safeSample);
          const posClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = safeSample;
          });
          expect(posClient.passed).toBe(true);
          expect(posClient.liveAcceptanceEligible).toBe(true);
          expect(posClient.canAutoRecordAcceptance).toBe(false);
          expect(posClient.sensitiveLeaks).toEqual([]);
          expect(posClient.errors).toEqual([]);
        }
      }, 30_000);

      it("2. rejects negated and pending readback phrases across auth, proof, and SOS while preserving denied-then-regranted, active login, post-logout inactive, and offline-then-settled positives", () => {
        const negativeCases: Array<{
          idx: number;
          field: "observed_client" | "observed_server_or_recipient";
          text: string;
        }> = [
          {
            idx: 2,
            field: "observed_server_or_recipient",
            text: "Driver session is not active for driver-android-01 after successful login",
          },
          {
            idx: 2,
            field: "observed_server_or_recipient",
            text: "駕駛登入成功，工作階段無效",
          },
          {
            idx: 6,
            field: "observed_client",
            text: "Proof photo has not been captured",
          },
          {
            idx: 18,
            field: "observed_server_or_recipient",
            text: "SOS 復網後接收端待簽收，待結清",
          },
          {
            idx: 18,
            field: "observed_server_or_recipient",
            text: "SOS was acknowledged but has not been settled",
          },
        ];

        for (const tc of negativeCases) {
          const neg = runRound9Case((b) => {
            b.scenarios[tc.idx]![tc.field] = tc.text;
          });
          expect(neg.passed).toBe(false);
          expect(neg.liveAcceptanceEligible).toBe(false);
          expect(neg.canAutoRecordAcceptance).toBe(false);
          expect(neg.errors.map((e) => e.code)).toContain(
            "MISSING_OR_NEGATIVE_READBACK_TEXT",
          );
        }

        const positiveCases: Array<{
          idx: number;
          field: "observed_client" | "observed_server_or_recipient";
          text: string;
        }> = [
          {
            idx: 0,
            field: "observed_client",
            text: "定位、相機與通知權限先被拒絕，隨後皆已重新授權並完成測試",
          },
          {
            idx: 2,
            field: "observed_server_or_recipient",
            text: "Driver session is active for driver-android-01 after successful login",
          },
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "Driver logged out on driver-android-01; session is inactive and binding revoked",
          },
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "已登出，工作階段無效且綁定已撤銷，未影響既有客戶資料",
          },
          {
            idx: 18,
            field: "observed_server_or_recipient",
            text: "SOS 離線時待送未收到，復網後接收端已簽收並結清",
          },
        ];

        for (const tc of positiveCases) {
          const pos = runRound9Case((b) => {
            b.scenarios[tc.idx]![tc.field] = tc.text;
          });
          expect(pos.passed).toBe(true);
          expect(pos.liveAcceptanceEligible).toBe(true);
          expect(pos.canAutoRecordAcceptance).toBe(false);
          expect(pos.errors).toEqual([]);
        }
      }, 30_000);

      it("3. enforces push receivedAt window in nested push_detail and cross-endpoint/layer consistency while distinguishing delivery vs receipt timestamps", () => {
        const baseBundle = makeValidBundle();
        const pushUtcEnd = baseBundle.scenarios[16]!.UTC_end;
        const basePushDetail = {
          ...(baseBundle.scenarios[16]!.push_detail as unknown as Record<
            string,
            unknown
          >),
        };

        for (const placement of ["client", "obs", "sr"] as const) {
          for (const badReceivedAt of ["2026-12-12T00:00:00Z", null]) {
            const negNested = placeScenarioPayload(
              16,
              placement,
              {
                pushDetail: {
                  ...basePushDetail,
                  receivedAt: badReceivedAt,
                },
              },
              `REQ-R17-PUSH-NEST-${placement}`,
              pushUtcEnd,
            );
            expect(negNested.passed).toBe(false);
            expect(negNested.liveAcceptanceEligible).toBe(false);
            expect(negNested.canAutoRecordAcceptance).toBe(false);
            expect(negNested.errors.length).toBeGreaterThan(0);
          }
        }

        for (const badMainReceivedAt of ["2026-12-12T00:00:00Z", null]) {
          const negMainDetail = runRound9Case((b) => {
            (
              b.scenarios[16]!.push_detail as unknown as Record<string, unknown>
            ).received_at_utc = badMainReceivedAt;
          });
          expect(negMainDetail.passed).toBe(false);
          expect(negMainDetail.liveAcceptanceEligible).toBe(false);
          expect(negMainDetail.canAutoRecordAcceptance).toBe(false);
          expect(negMainDetail.errors.length).toBeGreaterThan(0);
        }

        const negClientObsMismatch = runRound9Case((b) => {
          b.scenarios[16]!.observed_client = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                pushEventId: "PUSH-ANDROID-001",
                status: "received",
                receivedAt: "2026-12-13T10:18:35Z",
              },
              "REQ-R17-PUSH-CLI",
              pushUtcEnd,
            ),
          );
          b.scenarios[16]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                pushEventId: "PUSH-ANDROID-001",
                status: "received",
                receivedAt: "2026-12-13T10:18:05Z",
              },
              "REQ-R17-PUSH-OBS",
              pushUtcEnd,
            ),
          );
        });
        expect(negClientObsMismatch.passed).toBe(false);
        expect(negClientObsMismatch.liveAcceptanceEligible).toBe(false);
        expect(negClientObsMismatch.canAutoRecordAcceptance).toBe(false);
        expect(negClientObsMismatch.errors.map((e) => e.code)).toContain(
          "PUSH_RECEIPT_TIMESTAMP_CONFLICT",
        );

        const negDetailObsMismatch = runRound9Case((b) => {
          (
            b.scenarios[16]!.push_detail as unknown as Record<string, unknown>
          ).received_at_utc = "2026-12-13T10:18:10Z";
          b.scenarios[16]!.observed_client = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                pushEventId: "PUSH-ANDROID-001",
                status: "received",
                receivedAt: "2026-12-13T10:18:20Z",
              },
              "REQ-R17-PUSH-DET-CLI",
              pushUtcEnd,
            ),
          );
        });
        expect(negDetailObsMismatch.passed).toBe(false);
        expect(negDetailObsMismatch.liveAcceptanceEligible).toBe(false);
        expect(negDetailObsMismatch.canAutoRecordAcceptance).toBe(false);
        expect(negDetailObsMismatch.errors.length).toBeGreaterThan(0);

        const posConsistentDistinct = runRound9Case(
          (b) => {
            const detail = b.scenarios[16]!.push_detail as unknown as Record<
              string,
              unknown
            >;
            detail.delivered_at_utc = "2026-12-13T10:18:05Z";
            detail.received_at_utc = "2026-12-13T10:18:10Z";
            b.scenarios[16]!.observed_client = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  pushEventId: "PUSH-ANDROID-001",
                  status: "received",
                  deliveredAt: "2026-12-13T10:18:05Z",
                  receivedAt: "2026-12-13T10:18:10Z",
                },
                "REQ-R17-PUSH-POS-CLI",
                pushUtcEnd,
              ),
            );
            b.scenarios[16]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  pushEventId: "PUSH-ANDROID-001",
                  status: "delivered",
                  deliveredAt: "2026-12-13T10:18:05Z",
                  receivedAt: "2026-12-13T10:18:10Z",
                },
                "REQ-R17-PUSH-POS-OBS",
                pushUtcEnd,
              ),
            );
          },
          (idx, payload) => {
            if (idx !== 16) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(
              sr,
              toSnakeCaseApiEnvelope(
                {
                  pushDetail: {
                    ...basePushDetail,
                    deliveredAt: "2026-12-13T10:18:05Z",
                    receivedAt: "2026-12-13T10:18:10Z",
                  },
                },
                "REQ-R17-PUSH-POS-SR",
                pushUtcEnd,
              ),
            );
            return true;
          },
        );
        expect(posConsistentDistinct.passed).toBe(true);
        expect(posConsistentDistinct.liveAcceptanceEligible).toBe(true);
        expect(posConsistentDistinct.canAutoRecordAcceptance).toBe(false);
        expect(posConsistentDistinct.errors).toEqual([]);
      }, 30_000);

      it("4. validates proof signatureId reference format/type and blocks cross-platform signatureId or expenseItems.attachmentId reuse while keeping same-order readback and reordered photos", () => {
        const completedTask = {
          ...taskEnvelopePayload,
          status: "completed",
          completedAt: "2026-12-13T10:13:30Z",
          proof: {
            photos: ["TEST-PHOTO-AND-01", "TEST-PHOTO-AND-02"] as unknown[],
            signatureId: "TEST-SIGN-AND-01" as unknown,
            expenseItems: [
              {
                type: "parking",
                amountMinor: 1000,
                attachmentId: "TEST-EXP-AND-01",
              },
            ],
          },
        };
        const makeRichOrderTask = (
          proofOverrides: Record<string, unknown> = {},
          signoffRequired = true,
        ) => ({
          task: {
            ...completedTask,
            proof: {
              ...completedTask.proof,
              ...proofOverrides,
            },
          },
          order: {
            orderId: "TEST-ORDER-AND-001",
            orderDomain: "owned",
            status: "completed",
            proofRequirements: {
              minPhotoCount: 2,
              signoffRequired,
              expenseProofRequired: true,
            },
          },
        });

        const runClientObsProof = (
          clientData: unknown,
          obsData: unknown,
          reqId = "REQ-R17-PRF",
        ) =>
          runRound9Case((b) => {
            b.scenarios[6]!.observed_client = JSON.stringify(
              toSnakeCaseApiEnvelope(
                clientData,
                `${reqId}-CLI`,
                "2026-12-13T10:13:35Z",
              ),
            );
            b.scenarios[6]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                obsData,
                `${reqId}-OBS`,
                "2026-12-13T10:13:40Z",
              ),
            );
          });

        const baseRich = makeRichOrderTask();
        for (const badSig of ["[REDACTED]", "x"] as const) {
          const negObsOnly = runClientObsProof(
            baseRich,
            makeRichOrderTask({ signatureId: badSig }),
            "REQ-R17-SIG-OBS",
          );
          expect(negObsOnly.passed).toBe(false);
          expect(negObsOnly.liveAcceptanceEligible).toBe(false);
          expect(negObsOnly.canAutoRecordAcceptance).toBe(false);
          expect(negObsOnly.errors.length).toBeGreaterThan(0);

          const bothBad = makeRichOrderTask({ signatureId: badSig });
          const negBoth = runClientObsProof(
            bothBad,
            bothBad,
            "REQ-R17-SIG-BOTH",
          );
          expect(negBoth.passed).toBe(false);
          expect(negBoth.liveAcceptanceEligible).toBe(false);
          expect(negBoth.canAutoRecordAcceptance).toBe(false);
          expect(negBoth.errors.length).toBeGreaterThan(0);
        }

        const baseNoSignoff = makeRichOrderTask({}, false);
        const negNumericSigObs = runClientObsProof(
          baseNoSignoff,
          makeRichOrderTask({ signatureId: 42 }, false),
          "REQ-R17-SIG-NUM",
        );
        expect(negNumericSigObs.passed).toBe(false);
        expect(negNumericSigObs.liveAcceptanceEligible).toBe(false);
        expect(negNumericSigObs.canAutoRecordAcceptance).toBe(false);
        expect(negNumericSigObs.errors.length).toBeGreaterThan(0);

        const posReordered = runClientObsProof(
          baseRich,
          makeRichOrderTask({
            photos: ["TEST-PHOTO-AND-02", "TEST-PHOTO-AND-01"],
          }),
          "REQ-R17-SIG-REORDER",
        );
        expect(posReordered.passed).toBe(true);
        expect(posReordered.errors).toEqual([]);

        const makePlatformRichProof = (
          platform: "ANDROID" | "IOS",
          sigId: string,
          expAttId: string,
        ) => {
          const isAndroid = platform === "ANDROID";
          return {
            task: {
              taskId: isAndroid ? "TASK-AND-001" : "TASK-IOS-001",
              orderId: isAndroid ? "TEST-ORDER-AND-001" : "TEST-ORDER-IOS-001",
              status: "completed",
              acceptedAt: isAndroid
                ? "2026-12-13T10:12:10Z"
                : "2026-12-13T10:27:10Z",
              completedAt: isAndroid
                ? "2026-12-13T10:13:30Z"
                : "2026-12-13T10:28:30Z",
              driverId: isAndroid ? "TEST-DRIVER-01" : "TEST-DRIVER-02",
              proof: {
                photos: isAndroid
                  ? ["TEST-PHOTO-AND-01", "TEST-PHOTO-AND-02"]
                  : ["TEST-PHOTO-IOS-01", "TEST-PHOTO-IOS-02"],
                signatureId: sigId,
                expenseItems: [
                  {
                    type: "parking",
                    amountMinor: 1000,
                    attachmentId: expAttId,
                  },
                ],
              },
            },
            order: {
              orderId: isAndroid ? "TEST-ORDER-AND-001" : "TEST-ORDER-IOS-001",
              orderDomain: "owned",
              status: "completed",
              proofRequirements: {
                minPhotoCount: 2,
                signoffRequired: true,
                expenseProofRequired: true,
              },
            },
          };
        };

        const runCrossPlatformProof = (
          androidSig: string,
          androidExp: string,
          iosSig: string,
          iosExp: string,
        ) =>
          runRound9Case((b) => {
            b.scenarios[6]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                makePlatformRichProof("ANDROID", androidSig, androidExp),
                "REQ-R17-XP-AND",
                "2026-12-13T10:13:40Z",
              ),
            );
            b.scenarios[7]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                makePlatformRichProof("IOS", iosSig, iosExp),
                "REQ-R17-XP-IOS",
                "2026-12-13T10:28:40Z",
              ),
            );
          });

        const negSharedSig = runCrossPlatformProof(
          "SIGN-PROOF-111",
          "EXP-PROOF-AND-001",
          "SIGN-PROOF-111",
          "EXP-PROOF-IOS-001",
        );
        expect(negSharedSig.passed).toBe(false);
        expect(negSharedSig.liveAcceptanceEligible).toBe(false);
        expect(negSharedSig.canAutoRecordAcceptance).toBe(false);
        expect(negSharedSig.errors.map((e) => e.code)).toContain(
          "CROSS_PLATFORM_PROOF_SIGNATURE_REUSE",
        );

        const negSharedExp = runCrossPlatformProof(
          "SIGN-PROOF-AND-001",
          "EXP-PROOF-222",
          "SIGN-PROOF-IOS-001",
          "EXP-PROOF-222",
        );
        expect(negSharedExp.passed).toBe(false);
        expect(negSharedExp.liveAcceptanceEligible).toBe(false);
        expect(negSharedExp.canAutoRecordAcceptance).toBe(false);
        expect(negSharedExp.errors.map((e) => e.code)).toContain(
          "CROSS_PLATFORM_PROOF_EXPENSE_ATTACHMENT_REUSE",
        );

        const posDistinctProofs = runCrossPlatformProof(
          "SIGN-PROOF-AND-001",
          "EXP-PROOF-AND-001",
          "SIGN-PROOF-IOS-001",
          "EXP-PROOF-IOS-001",
        );
        expect(posDistinctProofs.passed).toBe(true);
        expect(posDistinctProofs.liveAcceptanceEligible).toBe(true);
        expect(posDistinctProofs.canAutoRecordAcceptance).toBe(false);
        expect(posDistinctProofs.errors).toEqual([]);
      }, 30_000);

      it("5. rejects non-canonical official SOS event status, missing driverId/timeline actorId, and incomplete lifecycle progression across obs/sr while keeping compact receipt and resolved/scan positives", () => {
        const makeReconciledOpsSos = () => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          const fullEvent = {
            ...base.event,
            clientEventId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
            eventNo: "SOS-20261213101920-AND001",
            incidentId: "INC-AND-001",
            createdAt: "2026-12-13T10:19:20Z",
            fleetReportConfirmedAt: "2026-12-13T10:19:20Z",
          };
          return {
            event: fullEvent as Record<string, unknown>,
            timeline: [
              {
                timelineId: "TL-AND-000",
                sosEventId: "SOS-ANDROID-001",
                eventType: "incident_created",
                actorType: "system",
                actorId: "system.driver-sos",
                occurredAt: "2026-12-13T10:19:20Z",
                recordedAt: "2026-12-13T10:19:20Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  eventNo: fullEvent.eventNo,
                  urgentAlertOutboxId: "OUTBOX-AND-01",
                  urgentAlertStatus: "pending",
                },
              },
              {
                ...base.timeline[0]!,
                payload: {
                  incidentId: fullEvent.incidentId,
                  acknowledgedByActorId: "DUTY-TEST-01",
                  note: null,
                },
              },
              {
                timelineId: "TL-AND-003",
                sosEventId: "SOS-ANDROID-001",
                eventType: "investigation_started",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-004",
                sosEventId: "SOS-ANDROID-001",
                eventType: "resolved",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-002",
                sosEventId: "SOS-ANDROID-001",
                eventType: "closed",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
            ] as Array<Record<string, unknown>>,
          };
        };

        const runSosCase = (
          placement: "obs" | "sr",
          mutate: (sos: ReturnType<typeof makeReconciledOpsSos>) => void,
        ) => {
          const data = makeReconciledOpsSos();
          mutate(data);
          return runRound9Case(
            (b) => {
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                  toSnakeCaseApiEnvelope(
                    data,
                    "REQ-R17-SOS",
                    "2026-12-13T10:19:45Z",
                  ),
                );
              }
            },
            (idx, payload) => {
              if (placement !== "sr" || idx !== 18) {
                return false;
              }
              Object.assign(
                payload.server_readback as Record<string, unknown>,
                deepToSnake(data) as Record<string, unknown>,
              );
              return true;
            },
          );
        };

        for (const placement of ["obs", "sr"] as const) {
          const posFull = runSosCase(placement, () => {});
          expect(posFull.passed).toBe(true);
          expect(posFull.errors).toEqual([]);

          const negMutations: Array<
            (s: ReturnType<typeof makeReconciledOpsSos>) => void
          > = [
            // 1. Non-canonical outer-only status on event with only first 2 timeline rows
            (s) => {
              s.event.status = "acked_and_settled";
              s.timeline = s.timeline.slice(0, 2);
            },
            // 2. Deleted event.status falling back to outer sr.status with only first 2 timeline rows
            (s) => {
              delete s.event.status;
              s.timeline = s.timeline.slice(0, 2);
            },
            // 3. Closed 5-stage missing resolved
            (s) => {
              s.timeline = s.timeline.filter((e) => e.eventType !== "resolved");
            },
            // 4. Closed 5-stage missing investigation_started
            (s) => {
              s.timeline = s.timeline.filter(
                (e) => e.eventType !== "investigation_started",
              );
            },
            // 5. Missing closed.actorId
            (s) => {
              const closedEntry = s.timeline.find(
                (e) => e.eventType === "closed",
              )!;
              delete closedEntry.actorId;
            },
            // 6. Non-string closed.actorId = 42
            (s) => {
              const closedEntry = s.timeline.find(
                (e) => e.eventType === "closed",
              )!;
              closedEntry.actorId = 42;
            },
            // 7. Missing event.driverId
            (s) => {
              delete s.event.driverId;
            },
            // 8. Resolved status missing investigation_started
            (s) => {
              s.event.status = "resolved";
              s.timeline = s.timeline.filter(
                (e) =>
                  e.eventType !== "closed" &&
                  e.eventType !== "investigation_started",
              );
              for (const e of s.timeline) {
                if (e.eventType === "resolved") {
                  (e.payload as Record<string, unknown>).incidentStatus =
                    "resolved";
                }
              }
            },
          ];

          for (const mutateNeg of negMutations) {
            const negRes = runSosCase(placement, mutateNeg);
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }

          const posResolved = runSosCase(placement, (s) => {
            s.event.status = "resolved";
            s.timeline = s.timeline.filter((e) => e.eventType !== "closed");
            for (const e of s.timeline) {
              if (
                e.eventType === "investigation_started" ||
                e.eventType === "resolved"
              ) {
                (e.payload as Record<string, unknown>).incidentStatus =
                  "resolved";
              }
            }
          });
          expect(posResolved.passed).toBe(true);
          expect(posResolved.errors).toEqual([]);
        }
      }, 30_000);
    });

    describe("Round-18 Codex2 review remediations", () => {
      const taskEnvelopePayload = {
        taskId: "TASK-AND-001",
        orderId: "TEST-ORDER-AND-001",
        status: "accepted",
        acceptedAt: "2026-12-13T10:12:10Z",
        driverId: "TEST-DRIVER-01",
      };

      const placeScenarioPayload = (
        targetIdx: number,
        placement: "obs" | "client" | "sr",
        data: unknown,
        requestId: string,
        metaTimestamp: string,
      ) => {
        const env = toSnakeCaseApiEnvelope(data, requestId, metaTimestamp);
        const envStr = JSON.stringify(env);
        return runRound9Case(
          (b) => {
            if (placement === "obs") {
              b.scenarios[targetIdx]!.observed_server_or_recipient = envStr;
            } else if (placement === "client") {
              b.scenarios[targetIdx]!.observed_client = envStr;
            }
          },
          (idx, payload) => {
            if (placement !== "sr" || idx !== targetIdx) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(sr, env);
            return true;
          },
        );
      };

      it("1. redacts and rejects apostrophe, multiline, bracketed roster, CJK signage, and partnerBookingDetails.signage leaks while preserving redacted positives", () => {
        const leakSamples = [
          "Order accepted, trip displayed\n旅客名單：「O'NEIL、TEST-TWO」",
          "Order accepted, trip displayed\nPassenger roster\nTEST-ONE、\nTEST-TWO",
          "Order accepted, trip displayed\n旅客名單：[TEST-ONE、TEST-TWO]",
          "Order accepted, trip displayed\n舉牌文字\nTEST-TWO",
        ] as const;

        for (const sample of leakSamples) {
          const negClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = sample;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const redactedText = redactDriverEvidenceText(sample);
          expect(redactedText).not.toContain("TEST-TWO");
          expect(redactedText).not.toContain("O'NEIL");
          expect(redactedText).not.toContain("TEST-ONE");
          expect(
            JSON.stringify(redactDriverEvidenceObject({ note: sample })),
          ).not.toContain("TEST-TWO");

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          for (const err of declLeak.errors) {
            expect(err.message).not.toContain("TEST-TWO");
          }
          for (const item of declLeak.unverifiedItems) {
            expect(item.message).not.toContain("TEST-TWO");
          }
          expect(formatEvaluationFailureSummary(declLeak)).not.toContain(
            "TEST-TWO",
          );
        }

        const signageObj = {
          partnerBookingDetails: {
            subtype: "travel_agency_transfer",
            signage: "TEST-TWO",
          },
        };
        expect(detectSensitiveDataLeaks(signageObj).length).toBeGreaterThan(0);
        expect(
          JSON.stringify(redactDriverEvidenceObject(signageObj)),
        ).not.toContain("TEST-TWO");

        const negSignageObj = runRound9Case((b) => {
          b.scenarios[4]!.observed_client = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                orderId: "TEST-ORDER-AND-001",
                status: "accepted",
                ...signageObj,
              },
              "REQ-R18-SIGNAGE",
              b.scenarios[4]!.UTC_end,
            ),
          );
        });
        expect(negSignageObj.passed).toBe(false);
        expect(negSignageObj.liveAcceptanceEligible).toBe(false);
        expect(negSignageObj.canAutoRecordAcceptance).toBe(false);
        expect(negSignageObj.errors.map((e) => e.code)).toContain(
          "SENSITIVE_DATA_LEAK",
        );

        for (const safeSample of [
          "Order accepted, trip displayed\n旅客名單：「[REDACTED]」",
          "Order accepted, trip displayed\nPassenger roster\n[REDACTED]、\n[REDACTED]",
          "Order accepted, trip displayed\n旅客名單：[[REDACTED]、[REDACTED]]",
          "Order accepted, trip displayed\n舉牌文字\n[REDACTED]",
        ] as const) {
          expect(redactDriverEvidenceText(safeSample)).toBe(safeSample);
          const posClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = safeSample;
          });
          expect(posClient.passed).toBe(true);
          expect(posClient.liveAcceptanceEligible).toBe(true);
          expect(posClient.canAutoRecordAcceptance).toBe(false);
          expect(posClient.sensitiveLeaks).toEqual([]);
          expect(posClient.errors).toEqual([]);
        }

        const safeSignageObj = {
          partnerBookingDetails: {
            subtype: "travel_agency_transfer",
            signage: "[REDACTED]",
          },
        };
        expect(detectSensitiveDataLeaks(safeSignageObj)).toEqual([]);
        const posSignageObj = runRound9Case((b) => {
          b.scenarios[4]!.observed_client = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                orderId: "TEST-ORDER-AND-001",
                status: "accepted",
                ...safeSignageObj,
              },
              "REQ-R18-SIGNAGE-POS",
              b.scenarios[4]!.UTC_end,
            ),
          );
        });
        expect(posSignageObj.passed).toBe(true);
        expect(posSignageObj.liveAcceptanceEligible).toBe(true);
        expect(posSignageObj.canAutoRecordAcceptance).toBe(false);
        expect(posSignageObj.sensitiveLeaks).toEqual([]);
        expect(posSignageObj.errors).toEqual([]);
      }, 30_000);

      it("2. rejects same-platform swapped task/event refs in observation text and negative duplicate/deleted/incomplete-settlement readbacks", () => {
        for (const idx of [4, 6, 8, 10, 12, 14, 16, 18] as const) {
          for (const field of [
            "observed_client",
            "observed_server_or_recipient",
          ] as const) {
            const negSwappedRef = runRound9Case((b) => {
              b.scenarios[idx]![field] = b.scenarios[idx]![field].replace(
                /001/g,
                "999",
              );
            });
            expect(negSwappedRef.passed).toBe(false);
            expect(negSwappedRef.liveAcceptanceEligible).toBe(false);
            expect(negSwappedRef.canAutoRecordAcceptance).toBe(false);
            expect(negSwappedRef.errors.length).toBeGreaterThan(0);
          }
        }

        const negWithDuplicates = runRound9Case((b) => {
          b.scenarios[12]!.observed_server_or_recipient =
            b.scenarios[12]!.observed_server_or_recipient.replace(
              "without duplicates",
              "with duplicates",
            );
        });
        expect(negWithDuplicates.passed).toBe(false);
        expect(negWithDuplicates.liveAcceptanceEligible).toBe(false);
        expect(negWithDuplicates.canAutoRecordAcceptance).toBe(false);
        expect(negWithDuplicates.errors.map((e) => e.code)).toContain(
          "MISSING_OR_NEGATIVE_READBACK_TEXT",
        );

        const negDeletedCustomerData = runRound9Case((b) => {
          b.scenarios[20]!.observed_server_or_recipient =
            b.scenarios[20]!.observed_server_or_recipient.replace(
              "untouched",
              "deleted",
            );
        });
        expect(negDeletedCustomerData.passed).toBe(false);
        expect(negDeletedCustomerData.liveAcceptanceEligible).toBe(false);
        expect(negDeletedCustomerData.canAutoRecordAcceptance).toBe(false);
        expect(negDeletedCustomerData.errors.map((e) => e.code)).toContain(
          "MISSING_OR_NEGATIVE_READBACK_TEXT",
        );

        const negIncompleteSettlement = runRound9Case((b) => {
          b.scenarios[18]!.observed_server_or_recipient =
            "SOS recipient acknowledged the event but settlement is not complete";
        });
        expect(negIncompleteSettlement.passed).toBe(false);
        expect(negIncompleteSettlement.liveAcceptanceEligible).toBe(false);
        expect(negIncompleteSettlement.canAutoRecordAcceptance).toBe(false);
        expect(negIncompleteSettlement.errors.map((e) => e.code)).toContain(
          "MISSING_OR_NEGATIVE_READBACK_TEXT",
        );

        const posOfflineSettled = runRound9Case((b) => {
          b.scenarios[18]!.observed_server_or_recipient =
            "SOS 離線時待送未收到，復網後接收端已簽收並結清";
        });
        expect(posOfflineSettled.passed).toBe(true);
        expect(posOfflineSettled.liveAcceptanceEligible).toBe(true);
        expect(posOfflineSettled.canAutoRecordAcceptance).toBe(false);
        expect(posOfflineSettled.errors).toEqual([]);
      }, 30_000);

      it("3. enforces shared metadata, outcome, and status checks across embedded and manifest *_detail objects", () => {
        const baseBundle = makeValidBundle();
        const badSha = "f".repeat(40);
        const pushUtcEnd = baseBundle.scenarios[16]!.UTC_end;
        const basePushDetail = {
          ...(baseBundle.scenarios[16]!.push_detail as unknown as Record<
            string,
            unknown
          >),
        };

        for (const placement of ["client", "obs", "sr"] as const) {
          for (const badOverride of [
            { platform: "IOS" },
            { observed_runtime_sha: badSha },
            { outcome: "fail" },
          ] as const) {
            const negNestedPush = placeScenarioPayload(
              16,
              placement,
              {
                pushDetail: {
                  ...basePushDetail,
                  ...badOverride,
                },
              },
              `REQ-R18-PUSH-${placement}`,
              pushUtcEnd,
            );
            expect(negNestedPush.passed).toBe(false);
            expect(negNestedPush.liveAcceptanceEligible).toBe(false);
            expect(negNestedPush.canAutoRecordAcceptance).toBe(false);
            expect(negNestedPush.errors.length).toBeGreaterThan(0);
          }
        }

        const negPushStatusFailed = placeScenarioPayload(
          16,
          "sr",
          {
            pushDetail: {
              ...basePushDetail,
              status: "failed",
            },
          },
          "REQ-R18-PUSH-STATUS-FAIL",
          pushUtcEnd,
        );
        expect(negPushStatusFailed.passed).toBe(false);
        expect(negPushStatusFailed.liveAcceptanceEligible).toBe(false);
        expect(negPushStatusFailed.canAutoRecordAcceptance).toBe(false);
        expect(negPushStatusFailed.errors.length).toBeGreaterThan(0);

        const detailPairs = [
          [4, "navigation_detail", "navigationDetail"],
          [10, "lifecycle_detail", "lifecycleDetail"],
          [20, "cleanup_detail", "cleanupDetail"],
        ] as const;
        for (const [idx, snakeKey, camelKey] of detailPairs) {
          const scen = baseBundle.scenarios[idx]!;
          const baseDetail = {
            ...((scen as unknown as Record<string, unknown>)[
              snakeKey
            ] as Record<string, unknown>),
          };
          for (const badOverride of [
            { platform: "IOS" },
            { observed_runtime_sha: badSha },
            { outcome: "fail" },
          ] as const) {
            const negSrDetail = placeScenarioPayload(
              idx,
              "sr",
              {
                [camelKey]: {
                  ...baseDetail,
                  ...badOverride,
                },
              },
              `REQ-R18-SR-DET-${idx}`,
              scen.UTC_end,
            );
            expect(negSrDetail.passed).toBe(false);
            expect(negSrDetail.liveAcceptanceEligible).toBe(false);
            expect(negSrDetail.canAutoRecordAcceptance).toBe(false);
            expect(negSrDetail.errors.length).toBeGreaterThan(0);
          }
        }

        const androidDetailEntries: Array<readonly [number, string]> = [
          [0, "permissions_detail"],
          [2, "auth_keyboard_detail"],
          [4, "navigation_detail"],
          [6, "proof_detail"],
          [8, "lifecycle_detail"],
          [10, "lifecycle_detail"],
          [12, "lifecycle_detail"],
          [14, "lifecycle_detail"],
          [16, "push_detail"],
          [18, "sos_detail"],
          [20, "cleanup_detail"],
        ];
        for (const [idx, detailKey] of androidDetailEntries) {
          for (const badField of [
            { observed_runtime_SHA: badSha },
            { outcome: "fail" },
          ] as const) {
            const negMainDetail = runRound9Case((b) => {
              Object.assign(
                (b.scenarios[idx]! as unknown as Record<string, unknown>)[
                  detailKey
                ] as Record<string, unknown>,
                badField,
              );
            });
            expect(negMainDetail.passed).toBe(false);
            expect(negMainDetail.liveAcceptanceEligible).toBe(false);
            expect(negMainDetail.canAutoRecordAcceptance).toBe(false);
            expect(negMainDetail.errors.length).toBeGreaterThan(0);
          }
        }

        const posNestedPush = placeScenarioPayload(
          16,
          "sr",
          {
            pushDetail: {
              ...basePushDetail,
              platform: "ANDROID",
              observed_runtime_sha: LIVE_RUNTIME_SHA,
              outcome: "pass",
            },
          },
          "REQ-R18-PUSH-POS",
          pushUtcEnd,
        );
        expect(posNestedPush.passed).toBe(true);
        expect(posNestedPush.liveAcceptanceEligible).toBe(true);
        expect(posNestedPush.canAutoRecordAcceptance).toBe(false);
        expect(posNestedPush.errors).toEqual([]);
      }, 30_000);

      it("4. rejects same-order proof field omission even when obs loosens or deletes proofRequirements", () => {
        const makeRichOrderTask = () => ({
          task: {
            ...taskEnvelopePayload,
            status: "completed",
            completedAt: "2026-12-13T10:13:30Z",
            proof: {
              photos: ["TEST-PHOTO-AND-01", "TEST-PHOTO-AND-02"],
              signatureId: "TEST-SIGN-AND-01",
              expenseItems: [
                {
                  type: "parking",
                  amountMinor: 1000,
                  attachmentId: "TEST-EXP-AND-01",
                },
              ],
            },
          },
          order: {
            orderId: "TEST-ORDER-AND-001",
            orderDomain: "owned",
            status: "completed",
            proofRequirements: {
              minPhotoCount: 2,
              signoffRequired: true,
              expenseProofRequired: true,
            },
          },
        });

        const runClientObsProof = (
          clientData: unknown,
          obsData: unknown,
          reqId = "REQ-R18-PRF",
        ) =>
          runRound9Case((b) => {
            b.scenarios[6]!.observed_client = JSON.stringify(
              toSnakeCaseApiEnvelope(
                clientData,
                `${reqId}-CLI`,
                "2026-12-13T10:13:35Z",
              ),
            );
            b.scenarios[6]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                obsData,
                `${reqId}-OBS`,
                "2026-12-13T10:13:40Z",
              ),
            );
          });

        const negMutations: Array<
          (obs: ReturnType<typeof makeRichOrderTask>) => void
        > = [
          (obs) => {
            delete (obs.task.proof as Record<string, unknown>).signatureId;
            obs.order.proofRequirements.signoffRequired = false;
          },
          (obs) => {
            delete (obs.task.proof as Record<string, unknown>).signatureId;
            delete (obs.order.proofRequirements as Record<string, unknown>)
              .signoffRequired;
          },
          (obs) => {
            delete (obs.task.proof as Record<string, unknown>).expenseItems;
            obs.order.proofRequirements.expenseProofRequired = false;
          },
          (obs) => {
            delete (obs.task.proof as Record<string, unknown>).expenseItems;
            delete (obs.order.proofRequirements as Record<string, unknown>)
              .expenseProofRequired;
          },
          (obs) => {
            delete (obs.task.proof as Record<string, unknown>).signatureId;
            delete (obs.order as Record<string, unknown>).proofRequirements;
          },
        ];

        for (const mutateObs of negMutations) {
          const clientObj = structuredClone(makeRichOrderTask());
          const obsObj = structuredClone(makeRichOrderTask());
          mutateObs(obsObj);
          const negRes = runClientObsProof(clientObj, obsObj);
          expect(negRes.passed).toBe(false);
          expect(negRes.liveAcceptanceEligible).toBe(false);
          expect(negRes.canAutoRecordAcceptance).toBe(false);
          expect(negRes.errors.length).toBeGreaterThan(0);
        }

        const posSameRich = runClientObsProof(
          structuredClone(makeRichOrderTask()),
          structuredClone(makeRichOrderTask()),
          "REQ-R18-PRF-POS",
        );
        expect(posSameRich.passed).toBe(true);
        expect(posSameRich.errors).toEqual([]);

        const posReorderedPhotos = runClientObsProof(
          structuredClone(makeRichOrderTask()),
          (() => {
            const obs = structuredClone(makeRichOrderTask());
            obs.task.proof.photos = ["TEST-PHOTO-AND-02", "TEST-PHOTO-AND-01"];
            return obs;
          })(),
          "REQ-R18-PRF-REORDER",
        );
        expect(posReorderedPhotos.passed).toBe(true);
        expect(posReorderedPhotos.errors).toEqual([]);
      }, 30_000);

      it("5. rejects null/missing official SOS eventNo, incidentId, and incident_created timeline entries across obs and sr", () => {
        const makeReconciledOpsSos = () => {
          const base = makeBaseSosWithDriver("TEST-DRIVER-01");
          const fullEvent = {
            ...base.event,
            clientEventId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
            eventNo: "SOS-20261213101920-AND001",
            incidentId: "INC-AND-001",
            createdAt: "2026-12-13T10:19:20Z",
            fleetReportConfirmedAt: "2026-12-13T10:19:20Z",
          };
          return {
            event: fullEvent as Record<string, unknown>,
            timeline: [
              {
                timelineId: "TL-AND-000",
                sosEventId: "SOS-ANDROID-001",
                eventType: "incident_created",
                actorType: "system",
                actorId: "system.driver-sos",
                occurredAt: "2026-12-13T10:19:20Z",
                recordedAt: "2026-12-13T10:19:20Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  eventNo: fullEvent.eventNo,
                  urgentAlertOutboxId: "OUTBOX-AND-01",
                  urgentAlertStatus: "pending",
                },
              },
              {
                ...base.timeline[0]!,
                payload: {
                  incidentId: fullEvent.incidentId,
                  acknowledgedByActorId: "DUTY-TEST-01",
                  note: null,
                },
              },
              {
                timelineId: "TL-AND-003",
                sosEventId: "SOS-ANDROID-001",
                eventType: "investigation_started",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-004",
                sosEventId: "SOS-ANDROID-001",
                eventType: "resolved",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
              {
                timelineId: "TL-AND-002",
                sosEventId: "SOS-ANDROID-001",
                eventType: "closed",
                actorType: "system",
                actorId: "system.incident-sync",
                occurredAt: "2026-12-13T10:19:40Z",
                recordedAt: "2026-12-13T10:19:40Z",
                payload: {
                  incidentId: fullEvent.incidentId,
                  incidentStatus: "closed",
                },
              },
            ] as Array<Record<string, unknown>>,
          };
        };

        const runSosCase = (
          placement: "obs" | "sr",
          mutate: (sos: ReturnType<typeof makeReconciledOpsSos>) => void,
        ) => {
          const data = makeReconciledOpsSos();
          mutate(data);
          return runRound9Case(
            (b) => {
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                  toSnakeCaseApiEnvelope(
                    data,
                    "REQ-R18-SOS",
                    "2026-12-13T10:19:45Z",
                  ),
                );
              }
            },
            (idx, payload) => {
              if (placement !== "sr" || idx !== 18) {
                return false;
              }
              Object.assign(
                payload.server_readback as Record<string, unknown>,
                deepToSnake(data) as Record<string, unknown>,
              );
              return true;
            },
          );
        };

        for (const placement of ["obs", "sr"] as const) {
          const posFull = runSosCase(placement, () => {});
          expect(posFull.passed).toBe(true);
          expect(posFull.errors).toEqual([]);

          const negMutations: Array<
            (s: ReturnType<typeof makeReconciledOpsSos>) => void
          > = [
            // 1. event.eventNo = null (backfilled in timeline)
            (s) => {
              s.event.eventNo = null;
            },
            // 2. event.incidentId = null while keeping payload.incidentId on all 5 rows
            (s) => {
              s.event.incidentId = null;
            },
            // 3. delete event.incidentId, all payload.incidentId, and incident_created row
            (s) => {
              delete s.event.incidentId;
              s.timeline = s.timeline.filter(
                (e) => e.eventType !== "incident_created",
              );
              for (const entry of s.timeline) {
                if (isRecordLike(entry.payload)) {
                  delete entry.payload.incidentId;
                }
              }
            },
          ];

          for (const mutateNeg of negMutations) {
            const negRes = runSosCase(placement, mutateNeg);
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }
        }

        const posCompactReceipt = runRound9Case();
        expect(posCompactReceipt.passed).toBe(true);
        expect(posCompactReceipt.errors).toEqual([]);
      }, 30_000);

      it("6. rejects buildReceipt.guardrails alternateIdentityUsed/retryOnUnauthorizedPerformed/temporaryArtifactsDeleted=false and builds[].retryPerformed=true", () => {
        const negGuardrailMutations: Array<
          (b: DriverLiveEvidenceBundleInput) => void
        > = [
          (b) => {
            b.buildReceipt!.guardrails!.alternateIdentityUsed = true;
          },
          (b) => {
            b.buildReceipt!.guardrails!.retryOnUnauthorizedPerformed = true;
          },
          (b) => {
            b.buildReceipt!.guardrails!.temporaryArtifactsDeleted = false;
          },
          (b) => {
            b.buildReceipt!.builds![0]!.retryPerformed = true;
          },
        ];

        for (const mutate of negGuardrailMutations) {
          const negRes = runRound9Case(mutate);
          expect(negRes.passed).toBe(false);
          expect(negRes.liveAcceptanceEligible).toBe(false);
          expect(negRes.canAutoRecordAcceptance).toBe(false);
          expect(negRes.errors.map((e) => e.code)).toContain(
            "BUILD_GUARDRAIL_VIOLATION",
          );
        }

        const posGuardrails = runRound9Case((b) => {
          Object.assign(b.buildReceipt!.guardrails!, {
            accountSwitched: false,
            alternateIdentityUsed: false,
            retryOnUnauthorizedPerformed: false,
            temporaryArtifactsDeleted: true,
          });
          b.buildReceipt!.builds![0]!.retryPerformed = false;
        });
        expect(posGuardrails.passed).toBe(true);
        expect(posGuardrails.liveAcceptanceEligible).toBe(true);
        expect(posGuardrails.canAutoRecordAcceptance).toBe(false);
        expect(posGuardrails.errors).toEqual([]);
      }, 30_000);
    });

    const taskEnvelopePayload = {
      taskId: "TASK-AND-001",
      orderId: "TEST-ORDER-AND-001",
      status: "accepted",
      acceptedAt: "2026-12-13T10:12:10Z",
      driverId: "TEST-DRIVER-01",
    };

    const placeScenarioPayload = (
      targetIdx: number,
      placement: "obs" | "client" | "sr",
      data: unknown,
      requestId: string,
      metaTimestamp: string,
    ) => {
      const env = toSnakeCaseApiEnvelope(data, requestId, metaTimestamp);
      const envStr = JSON.stringify(env);
      return runRound9Case(
        (b) => {
          if (placement === "obs") {
            b.scenarios[targetIdx]!.observed_server_or_recipient = envStr;
          } else if (placement === "client") {
            b.scenarios[targetIdx]!.observed_client = envStr;
          }
        },
        (idx, payload) => {
          if (placement !== "sr" || idx !== targetIdx) {
            return false;
          }
          const sr = payload.server_readback as Record<string, unknown>;
          Object.assign(sr, env);
          return true;
        },
      );
    };

    const makeRichOrderTask = () => ({
      task: {
        ...taskEnvelopePayload,
        status: "completed",
        completedAt: "2026-12-13T10:13:30Z",
        proof: {
          photos: ["TEST-PHOTO-AND-01", "TEST-PHOTO-AND-02"],
          signatureId: "TEST-SIGN-AND-01",
          expenseItems: [
            {
              type: "parking",
              amountMinor: 1000,
              attachmentId: "TEST-EXP-AND-01",
            },
          ],
        },
      },
      order: {
        orderId: "TEST-ORDER-AND-001",
        orderDomain: "owned",
        status: "completed",
        proofRequirements: {
          minPhotoCount: 2,
          signoffRequired: true,
          expenseProofRequired: true,
        },
      },
    });

    const makeReconciledOpsSos = () => {
      const base = makeBaseSosWithDriver("TEST-DRIVER-01");
      const fullEvent = {
        ...base.event,
        clientEventId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
        eventNo: "SOS-20261213101920-AND001",
        incidentId: "INC-AND-001",
        createdAt: "2026-12-13T10:19:20Z",
        fleetReportConfirmedAt: "2026-12-13T10:19:20Z",
      };
      return {
        event: fullEvent as Record<string, unknown>,
        timeline: [
          {
            timelineId: "TL-AND-000",
            sosEventId: "SOS-ANDROID-001",
            eventType: "incident_created",
            actorType: "system",
            actorId: "system.driver-sos",
            occurredAt: "2026-12-13T10:19:20Z",
            recordedAt: "2026-12-13T10:19:20Z",
            payload: {
              incidentId: fullEvent.incidentId,
              eventNo: fullEvent.eventNo,
              urgentAlertOutboxId: "OUTBOX-AND-01",
              urgentAlertStatus: "pending",
            },
          },
          {
            ...base.timeline[0]!,
            payload: {
              incidentId: fullEvent.incidentId,
              acknowledgedByActorId: "DUTY-TEST-01",
              note: null,
            },
          },
          {
            timelineId: "TL-AND-003",
            sosEventId: "SOS-ANDROID-001",
            eventType: "investigation_started",
            actorType: "system",
            actorId: "system.incident-sync",
            occurredAt: "2026-12-13T10:19:40Z",
            recordedAt: "2026-12-13T10:19:40Z",
            payload: {
              incidentId: fullEvent.incidentId,
              incidentStatus: "closed",
            },
          },
          {
            timelineId: "TL-AND-004",
            sosEventId: "SOS-ANDROID-001",
            eventType: "resolved",
            actorType: "system",
            actorId: "system.incident-sync",
            occurredAt: "2026-12-13T10:19:40Z",
            recordedAt: "2026-12-13T10:19:40Z",
            payload: {
              incidentId: fullEvent.incidentId,
              incidentStatus: "closed",
            },
          },
          {
            timelineId: "TL-AND-002",
            sosEventId: "SOS-ANDROID-001",
            eventType: "closed",
            actorType: "system",
            actorId: "system.incident-sync",
            occurredAt: "2026-12-13T10:19:40Z",
            recordedAt: "2026-12-13T10:19:40Z",
            payload: {
              incidentId: fullEvent.incidentId,
              incidentStatus: "closed",
            },
          },
        ] as Array<Record<string, unknown>>,
      };
    };

    const replaceTargetRefWithUuid = (
      b: DriverLiveEvidenceBundleInput,
      targetIdx: number,
      uuid: string,
    ) => {
      const origRef = b.scenarios[targetIdx]!.synthetic_task_event_ref;
      for (const row of b.scenarios) {
        if (row.synthetic_task_event_ref === origRef) {
          row.synthetic_task_event_ref = uuid;
          row.observed_client = row.observed_client.replaceAll(origRef, uuid);
          row.observed_server_or_recipient =
            row.observed_server_or_recipient.replaceAll(origRef, uuid);
          if (row.push_detail?.push_event_id === origRef) {
            row.push_detail.push_event_id = uuid;
          }
          if (row.sos_detail?.sos_event_id === origRef) {
            row.sos_detail.sos_event_id = uuid;
          }
        }
      }
    };

    describe("Round-19 Codex2 review remediations", () => {
      it("1. redacts and rejects multiline quoted passenger rosters across all 5 diagnostic surfaces while preserving redacted and apostrophe positives", () => {
        const leakSamples = [
          'Order accepted, trip displayed\nPassenger roster: "TEST-ONE,\nTEST-TWO"',
          "Order accepted, trip displayed\n旅客名單：「TEST-ONE、\nTEST-TWO」",
          "Order accepted, trip displayed\nPassenger roster: 'O'NEIL,\nTEST-TWO'",
          'Order accepted, trip displayed\nPassenger roster\n"TEST-ONE,\nTEST-TWO"',
        ] as const;

        for (const sample of leakSamples) {
          const negClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = sample;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const redactedText = redactDriverEvidenceText(sample);
          expect(redactedText).not.toContain("TEST-TWO");
          expect(redactedText).not.toContain("TEST-ONE");
          expect(redactedText).not.toContain("O'NEIL");
          expect(
            JSON.stringify(redactDriverEvidenceObject({ note: sample })),
          ).not.toContain("TEST-TWO");

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          for (const err of declLeak.errors) {
            expect(err.message).not.toContain("TEST-TWO");
            expect(err.message).not.toContain("TEST-ONE");
          }
          for (const item of declLeak.unverifiedItems) {
            expect(item.message).not.toContain("TEST-TWO");
            expect(item.message).not.toContain("TEST-ONE");
          }
          const summary = formatEvaluationFailureSummary(declLeak);
          expect(summary).not.toContain("TEST-TWO");
          expect(summary).not.toContain("TEST-ONE");
        }

        const safeSamples = [
          'Order accepted, trip displayed\nPassenger roster: "[REDACTED],\n[REDACTED]"',
          "Order accepted, trip displayed\n旅客名單：「[REDACTED]、\n[REDACTED]」",
          'Order accepted, trip displayed\nPassenger roster: "[REDACTED]\n[REDACTED]"',
          'Order accepted, driver\'s note confirmed, trip displayed\nPassenger roster: "[REDACTED]"',
        ] as const;

        for (const safeSample of safeSamples) {
          expect(redactDriverEvidenceText(safeSample)).toBe(safeSample);
          const posClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = safeSample;
          });
          expect(posClient.passed).toBe(true);
          expect(posClient.liveAcceptanceEligible).toBe(true);
          expect(posClient.canAutoRecordAcceptance).toBe(false);
          expect(posClient.sensitiveLeaks).toEqual([]);
          expect(posClient.errors).toEqual([]);
        }
      }, 30_000);

      it("2. rejects swapped randomUUID task/event refs in client and obs across [4], [16], [18] while preserving consistent UUIDs and other-purpose UUIDs", () => {
        const UUID_A = "1a2b3c4d-5e6f-4abc-8def-0123456789ab";
        const UUID_B = "2b3c4d5e-6f7a-4bcd-9ef0-123456789abc";
        const OTHER_UUID = "3c4d5e6f-7a8b-4cde-8f01-23456789abcd";
        const INCIDENT_UUID = "4d5e6f7a-8b9c-4def-9012-3456789abcde";

        for (const targetIdx of [4, 16, 18] as const) {
          const posConsistent = runRound9Case((b) => {
            replaceTargetRefWithUuid(b, targetIdx, UUID_A);
          });
          expect(posConsistent.passed).toBe(true);
          expect(posConsistent.liveAcceptanceEligible).toBe(true);
          expect(posConsistent.canAutoRecordAcceptance).toBe(false);
          expect(posConsistent.errors).toEqual([]);

          const posWithOtherUuids = runRound9Case((b) => {
            replaceTargetRefWithUuid(b, targetIdx, UUID_A);
            const extraSuffix =
              targetIdx === 18
                ? ` (request_id=${OTHER_UUID}, build_id=${ANDROID_BUILD_ID}, client_event_id=${OTHER_UUID}, incident_id=${INCIDENT_UUID})`
                : targetIdx === 4
                  ? ` (request_id=${OTHER_UUID}, build_id=${ANDROID_BUILD_ID}, task_id=${OTHER_UUID})`
                  : ` (request_id=${OTHER_UUID}, build_id=${ANDROID_BUILD_ID})`;
            b.scenarios[targetIdx]!.observed_client += extraSuffix;
            b.scenarios[targetIdx]!.observed_server_or_recipient += extraSuffix;
          });
          expect(posWithOtherUuids.passed).toBe(true);
          expect(posWithOtherUuids.liveAcceptanceEligible).toBe(true);
          expect(posWithOtherUuids.canAutoRecordAcceptance).toBe(false);
          expect(posWithOtherUuids.errors).toEqual([]);

          for (const field of [
            "observed_client",
            "observed_server_or_recipient",
          ] as const) {
            const negSwapped = runRound9Case((b) => {
              replaceTargetRefWithUuid(b, targetIdx, UUID_A);
              b.scenarios[targetIdx]![field] = b.scenarios[targetIdx]![
                field
              ].replaceAll(UUID_A, UUID_B);
            });
            expect(negSwapped.passed).toBe(false);
            expect(negSwapped.liveAcceptanceEligible).toBe(false);
            expect(negSwapped.canAutoRecordAcceptance).toBe(false);
            expect(negSwapped.errors.map((e) => e.code)).toContain(
              "OBSERVATION_TASK_EVENT_REF_MISMATCH",
            );
          }
        }
      }, 30_000);

      it("3. rejects mismatched metadata and event aliases on main scenario rows and attachment root objects while accepting matching aliases", () => {
        const badFSha = "f".repeat(40);
        const negAliasMutations: Array<Record<string, unknown>> = [
          { observed_runtime_sha: badFSha },
          { source_sha: badFSha },
          { live_candidate_sha: badFSha },
          { deviceAlias: "driver-ios-01" },
          { syntheticTaskEventRef: "PUSH-ANDROID-999" },
          { pushEventId: "PUSH-ANDROID-999" },
        ];

        for (const extraFields of negAliasMutations) {
          const negMain = runRound9Case((b) => {
            Object.assign(
              b.scenarios[16]! as unknown as Record<string, unknown>,
              extraFields,
            );
          });
          expect(negMain.passed).toBe(false);
          expect(negMain.liveAcceptanceEligible).toBe(false);
          expect(negMain.canAutoRecordAcceptance).toBe(false);
          expect(negMain.errors.length).toBeGreaterThan(0);

          const negAttachment = runRound9Case(undefined, (idx, payload) => {
            if (idx !== 16) {
              return false;
            }
            Object.assign(payload, extraFields);
            return true;
          });
          expect(negAttachment.passed).toBe(false);
          expect(negAttachment.liveAcceptanceEligible).toBe(false);
          expect(negAttachment.canAutoRecordAcceptance).toBe(false);
          expect(negAttachment.errors.length).toBeGreaterThan(0);
        }

        const matchingAliases: Record<string, unknown> = {
          observed_runtime_sha: LIVE_RUNTIME_SHA,
          source_sha: ARTIFACT_SOURCE_SHA,
          live_candidate_sha: LIVE_RUNTIME_SHA,
          deviceAlias: "driver-android-01",
          syntheticTaskEventRef: "PUSH-ANDROID-001",
          pushEventId: "PUSH-ANDROID-001",
        };
        const posMainAndAttachment = runRound9Case(
          (b) => {
            Object.assign(
              b.scenarios[16]! as unknown as Record<string, unknown>,
              matchingAliases,
            );
          },
          (idx, payload) => {
            if (idx !== 16) {
              return false;
            }
            Object.assign(payload, matchingAliases);
            return true;
          },
        );
        expect(posMainAndAttachment.passed).toBe(true);
        expect(posMainAndAttachment.liveAcceptanceEligible).toBe(true);
        expect(posMainAndAttachment.canAutoRecordAcceptance).toBe(false);
        expect(posMainAndAttachment.errors).toEqual([]);

        const negOtherRoots: Array<{
          idx: number;
          fields: Record<string, unknown>;
        }> = [
          { idx: 4, fields: { orderId: "TEST-ORDER-AND-999" } },
          { idx: 18, fields: { sosEventId: "SOS-ANDROID-999" } },
          { idx: 18, fields: { isolatedRecipientRef: "OTHER-RECIPIENT-001" } },
        ];
        for (const { idx, fields } of negOtherRoots) {
          const negRoot = runRound9Case(undefined, (i, payload) => {
            if (i !== idx) {
              return false;
            }
            Object.assign(payload, fields);
            return true;
          });
          expect(negRoot.passed).toBe(false);
          expect(negRoot.liveAcceptanceEligible).toBe(false);
          expect(negRoot.canAutoRecordAcceptance).toBe(false);
          expect(negRoot.errors.length).toBeGreaterThan(0);
        }
      }, 30_000);

      it("4. validates embedded navigationDetail and sosDetail correlation fields, event timestamps, and readback ceiling across client, obs, and sr", () => {
        const baseNavDetail = {
          order_accepted_observed: true,
          accepted_task_status: "accepted",
          accepted_at_utc: "2026-12-13T10:12:10Z",
          map_ui_observed: true,
          external_navigation_return_observed: true,
          server_order_readback_observed: true,
        };
        const baseSosDetail = {
          sos_event_id: "SOS-ANDROID-001",
          isolated_recipient_authorized: true,
          isolated_recipient_ref: "ISOLATED-SOS-DISPATCH-TEST-01",
          production_emergency_not_triggered: true,
          offline_pending_observed: true,
          recipient_unreceived_while_offline_observed: true,
          emitted_at_utc: "2026-12-13T10:19:05Z",
          server_ingested_at_utc: "2026-12-13T10:19:20Z",
          recipient_acked_at_utc: "2026-12-13T10:19:30Z",
          recipient_settled_at_utc: "2026-12-13T10:19:40Z",
          attachment_or_status_readback_observed: true,
        };

        for (const placement of ["client", "obs", "sr"] as const) {
          const posNav = placeScenarioPayload(
            4,
            placement,
            {
              ...taskEnvelopePayload,
              navigationDetail: { ...baseNavDetail },
            },
            "REQ-R19-NAV-POS",
            "2026-12-13T10:12:11Z",
          );
          expect(posNav.passed).toBe(true);
          expect(posNav.errors).toEqual([]);

          const negNavMutations: Array<
            (detail: Record<string, unknown>) => void
          > = [
            (d) => {
              d.orderId = "TEST-ORDER-AND-999";
            },
            (d) => {
              d.accepted_at_utc = "2026-12-13T10:12:17Z";
            },
            (d) => {
              d.accepted_at_utc = "2026-12-13T10:12:09Z";
            },
          ];
          for (const mutateNav of negNavMutations) {
            const navDetail: Record<string, unknown> = { ...baseNavDetail };
            mutateNav(navDetail);
            const negNav = placeScenarioPayload(
              4,
              placement,
              {
                ...taskEnvelopePayload,
                navigationDetail: navDetail,
              },
              "REQ-R19-NAV-NEG",
              "2026-12-13T10:12:11Z",
            );
            expect(negNav.passed).toBe(false);
            expect(negNav.liveAcceptanceEligible).toBe(false);
            expect(negNav.canAutoRecordAcceptance).toBe(false);
            expect(negNav.errors.length).toBeGreaterThan(0);
          }

          const posSos = placeScenarioPayload(
            18,
            placement,
            {
              ...makeReconciledOpsSos(),
              sosDetail: { ...baseSosDetail },
            },
            "REQ-R19-SOS-POS",
            "2026-12-13T10:19:41Z",
          );
          expect(posSos.passed).toBe(true);
          expect(posSos.errors).toEqual([]);

          const negSosMutations: Array<
            (detail: Record<string, unknown>) => void
          > = [
            (d) => {
              d.emitted_at_utc = "2026-12-13T10:19:03Z";
            },
            (d) => {
              d.server_ingested_at_utc = "2026-12-13T10:19:21Z";
            },
            (d) => {
              d.recipient_acked_at_utc = "2026-12-13T10:19:34Z";
            },
            (d) => {
              d.recipient_settled_at_utc = "2026-12-13T10:19:44Z";
            },
            (d) => {
              d.event_ref = "SOS-ANDROID-999";
            },
            (d) => {
              d.recipient_ref = "OTHER-RECIPIENT-001";
            },
          ];
          for (const mutateSos of negSosMutations) {
            const sosDetail: Record<string, unknown> = { ...baseSosDetail };
            mutateSos(sosDetail);
            const negSos = placeScenarioPayload(
              18,
              placement,
              {
                ...makeReconciledOpsSos(),
                sosDetail,
              },
              "REQ-R19-SOS-NEG",
              "2026-12-13T10:19:41Z",
            );
            expect(negSos.passed).toBe(false);
            expect(negSos.liveAcceptanceEligible).toBe(false);
            expect(negSos.canAutoRecordAcceptance).toBe(false);
            expect(negSos.errors.length).toBeGreaterThan(0);
          }
        }
      }, 30_000);

      it("5. compares embedded proofDetail.proof and proofRequirements against task.proof before merging across client, obs, and sr while preserving photo/expense reordering", () => {
        const makeWithEmbeddedProof = () => {
          const a = makeRichOrderTask() as ReturnType<
            typeof makeRichOrderTask
          > & {
            proofDetail?: Record<string, unknown>;
          };
          a.proofDetail = {
            camera_capture_observed: true,
            non_pii_test_photo: true,
            server_attachment_readback_observed: true,
            proof: structuredClone(a.task.proof),
          };
          return a;
        };

        for (const placement of ["client", "obs", "sr"] as const) {
          const posExact = placeScenarioPayload(
            6,
            placement,
            makeWithEmbeddedProof(),
            "REQ-R19-PRF-POS",
            "2026-12-13T10:13:40Z",
          );
          expect(posExact.passed).toBe(true);
          expect(posExact.errors).toEqual([]);

          const reordered = makeWithEmbeddedProof();
          (reordered.proofDetail!.proof as { photos: string[] }).photos = [
            "TEST-PHOTO-AND-02",
            "TEST-PHOTO-AND-01",
          ];
          const posReordered = placeScenarioPayload(
            6,
            placement,
            reordered,
            "REQ-R19-PRF-REORDER",
            "2026-12-13T10:13:40Z",
          );
          expect(posReordered.passed).toBe(true);
          expect(posReordered.errors).toEqual([]);

          const negMutations: Array<(p: Record<string, unknown>) => void> = [
            (p) => {
              (p.photos as string[])[0] = "TEST-PHOTO-AND-04";
            },
            (p) => {
              p.signatureId = "TEST-SIGN-AND-999";
            },
            (p) => {
              delete p.signatureId;
            },
            (p) => {
              (
                p.expenseItems as Array<Record<string, unknown>>
              )[0]!.amountMinor = 2000;
            },
          ];

          for (const mutateProof of negMutations) {
            const payload = makeWithEmbeddedProof();
            mutateProof(payload.proofDetail!.proof as Record<string, unknown>);
            const negRes = placeScenarioPayload(
              6,
              placement,
              payload,
              "REQ-R19-PRF-NEG",
              "2026-12-13T10:13:40Z",
            );
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }
        }
      }, 30_000);

      it("6. fixes positive/negative text classification for partial permission denial, negated keyboard/push/sos outcomes, and negated customer-data deletion", () => {
        const negativeTextCases: Array<{
          idx: number;
          field: "observed_client" | "observed_server_or_recipient";
          text: string;
        }> = [
          {
            idx: 0,
            field: "observed_server_or_recipient",
            text: "Camera permission remains denied, location and notifications granted",
          },
          {
            idx: 0,
            field: "observed_server_or_recipient",
            text: "Camera permission denied first, location and notifications granted",
          },
          {
            idx: 2,
            field: "observed_client",
            text: "Keyboard input never worked after login completed",
          },
          {
            idx: 16,
            field: "observed_client",
            text: "Push notification never arrived",
          },
          {
            idx: 18,
            field: "observed_server_or_recipient",
            text: "SOS not closed",
          },
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "Server confirmed session binding revoked but customer data was deleted",
          },
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "已登出，但刪除了既有客戶資料",
          },
        ];

        for (const { idx, field, text } of negativeTextCases) {
          const negRes = runRound9Case((b) => {
            b.scenarios[idx]![field] = text;
          });
          expect(negRes.passed).toBe(false);
          expect(negRes.liveAcceptanceEligible).toBe(false);
          expect(negRes.canAutoRecordAcceptance).toBe(false);
          expect(negRes.errors.map((e) => e.code)).toContain(
            "MISSING_OR_NEGATIVE_READBACK_TEXT",
          );
        }

        const positiveTextCases: Array<{
          idx: number;
          field: "observed_client" | "observed_server_or_recipient";
          text: string;
        }> = [
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "Server confirmed session binding revoked and customer data was not deleted",
          },
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "已登出，未刪除既有客戶資料",
          },
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "已登出，未影響既有客戶資料",
          },
          {
            idx: 0,
            field: "observed_client",
            text: "Location, camera, and notification permissions denied first, then regranted on driver-android-01",
          },
          {
            idx: 0,
            field: "observed_client",
            text: "Camera permission denied first, then camera regranted; location and notifications granted",
          },
        ];

        for (const { idx, field, text } of positiveTextCases) {
          const posRes = runRound9Case((b) => {
            b.scenarios[idx]![field] = text;
          });
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);
    });

    describe("Round-20 Codex2 review remediations", () => {
      it("1. redacts and rejects unclosed quoted rosters, newline-separated quoted/unquoted roster values, and attachment notes across all 5 diagnostic surfaces", () => {
        const leakSamples = [
          'Order accepted, trip displayed\nPassenger roster: "TEST-ONE,\nTEST-TWO',
          "Order accepted, trip displayed\n旅客名單：「TEST-ONE、\nTEST-TWO",
          "Order accepted, trip displayed\nPassenger roster: 'O'NEIL,\nTEST-TWO",
          'Order accepted, trip displayed\nPassenger roster\n"TEST-ONE,\nTEST-TWO',
          "Order accepted, trip displayed\n旅客名單：「[REDACTED]」\n「TEST-TWO」",
          "Order accepted, trip displayed\n旅客名單：「[REDACTED]」\nTEST-TWO",
          "Order accepted, trip displayed\n旅客名單：[REDACTED]\nTEST-TWO",
        ] as const;

        for (const sample of leakSamples) {
          const negClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = sample;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const redactedText = redactDriverEvidenceText(sample);
          expect(redactedText).not.toContain("TEST-TWO");
          expect(redactedText).not.toContain("TEST-ONE");
          expect(redactedText).not.toContain("O'NEIL");
          expect(
            JSON.stringify(redactDriverEvidenceObject({ note: sample })),
          ).not.toContain("TEST-TWO");

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          for (const err of declLeak.errors) {
            expect(err.message).not.toContain("TEST-TWO");
            expect(err.message).not.toContain("TEST-ONE");
          }
          for (const item of declLeak.unverifiedItems) {
            expect(item.message).not.toContain("TEST-TWO");
            expect(item.message).not.toContain("TEST-ONE");
          }
          const summary = formatEvaluationFailureSummary(declLeak);
          expect(summary).not.toContain("TEST-TWO");
          expect(summary).not.toContain("TEST-ONE");
        }

        const noteLeak = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 4) {
            return false;
          }
          payload.note = 'Passenger roster: "TEST-ONE,\nTEST-TWO';
          return true;
        });
        expect(noteLeak.passed).toBe(false);
        expect(noteLeak.liveAcceptanceEligible).toBe(false);
        expect(noteLeak.canAutoRecordAcceptance).toBe(false);
        expect(noteLeak.errors.map((e) => e.code)).toContain(
          "SENSITIVE_DATA_LEAK",
        );

        const safeSamples = [
          'Order accepted, trip displayed\nPassenger roster: "[REDACTED],\n[REDACTED]"',
          "Order accepted, trip displayed\n旅客名單：「[REDACTED]」\n「[REDACTED]」",
          "Order accepted, trip displayed\n旅客名單：[REDACTED]\n[REDACTED]",
          'Order accepted, driver\'s note confirmed, trip displayed\nPassenger roster: "[REDACTED]"',
        ] as const;

        for (const safeSample of safeSamples) {
          expect(redactDriverEvidenceText(safeSample)).toBe(safeSample);
          const posClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = safeSample;
          });
          expect(posClient.passed).toBe(true);
          expect(posClient.liveAcceptanceEligible).toBe(true);
          expect(posClient.canAutoRecordAcceptance).toBe(false);
          expect(posClient.sensitiveLeaks).toEqual([]);
          expect(posClient.errors).toEqual([]);
        }
      }, 30_000);

      it("2. rejects case-insensitive UUID reuse across attachment receipt_id and push/SOS event refs while preserving non-UUID case sensitivity", () => {
        const UUID_A = "1a2b3c4d-5e6f-4abc-8def-0123456789ab";
        const UUID_B = "2b3c4d5e-6f7a-4bcd-9ef0-123456789abc";

        const negReceiptReuse = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 16 && idx !== 17) {
            return false;
          }
          const sr = payload.server_readback as Record<string, unknown>;
          sr.receipt_id = idx === 16 ? UUID_A : UUID_A.toUpperCase();
          return true;
        });
        expect(negReceiptReuse.passed).toBe(false);
        expect(negReceiptReuse.liveAcceptanceEligible).toBe(false);
        expect(negReceiptReuse.canAutoRecordAcceptance).toBe(false);
        expect(negReceiptReuse.errors.length).toBeGreaterThan(0);

        const negPushSosReuse = runRound9Case((b) => {
          replaceTargetRefWithUuid(b, 16, UUID_A);
          replaceTargetRefWithUuid(b, 18, UUID_A.toUpperCase());
        });
        expect(negPushSosReuse.passed).toBe(false);
        expect(negPushSosReuse.liveAcceptanceEligible).toBe(false);
        expect(negPushSosReuse.canAutoRecordAcceptance).toBe(false);
        expect(negPushSosReuse.errors.map((e) => e.code)).toContain(
          "SAME_PLATFORM_EVENT_REF_REUSE",
        );

        const negCrossPlatformPushReuse = runRound9Case((b) => {
          replaceTargetRefWithUuid(b, 16, UUID_A);
          replaceTargetRefWithUuid(b, 17, UUID_A.toUpperCase());
        });
        expect(negCrossPlatformPushReuse.passed).toBe(false);
        expect(negCrossPlatformPushReuse.liveAcceptanceEligible).toBe(false);
        expect(negCrossPlatformPushReuse.canAutoRecordAcceptance).toBe(false);
        expect(negCrossPlatformPushReuse.errors.length).toBeGreaterThan(0);

        const posReceiptDistinct = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 16 && idx !== 17) {
            return false;
          }
          const sr = payload.server_readback as Record<string, unknown>;
          sr.receipt_id = idx === 16 ? UUID_A : UUID_B;
          return true;
        });
        expect(posReceiptDistinct.passed).toBe(true);
        expect(posReceiptDistinct.liveAcceptanceEligible).toBe(true);
        expect(posReceiptDistinct.canAutoRecordAcceptance).toBe(false);
        expect(posReceiptDistinct.errors).toEqual([]);

        const posPushSosDistinct = runRound9Case((b) => {
          replaceTargetRefWithUuid(b, 16, UUID_A);
          replaceTargetRefWithUuid(b, 18, UUID_B);
        });
        expect(posPushSosDistinct.passed).toBe(true);
        expect(posPushSosDistinct.liveAcceptanceEligible).toBe(true);
        expect(posPushSosDistinct.canAutoRecordAcceptance).toBe(false);
        expect(posPushSosDistinct.errors).toEqual([]);

        const posNonUuidCaseDistinct = runRound9Case(
          undefined,
          (idx, payload) => {
            if (idx !== 16 && idx !== 17) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            sr.receipt_id =
              idx === 16 ? "TEST-RCPT-CASE-01" : "test-rcpt-case-01";
            return true;
          },
        );
        expect(posNonUuidCaseDistinct.passed).toBe(true);
        expect(posNonUuidCaseDistinct.liveAcceptanceEligible).toBe(true);
        expect(posNonUuidCaseDistinct.canAutoRecordAcceptance).toBe(false);
        expect(posNonUuidCaseDistinct.errors).toEqual([]);
      }, 30_000);

      it("3. rejects contradictory root detail aliases, installed_build contradictions, and testEnvironment negative flags while accepting consistent copies", () => {
        const negMainPushDetail = runRound9Case((b) => {
          (b.scenarios[16]! as unknown as Record<string, unknown>).pushDetail =
            {
              ...b.scenarios[16]!.push_detail,
              device_receipt_observed: false,
            };
        });
        expect(negMainPushDetail.passed).toBe(false);
        expect(negMainPushDetail.liveAcceptanceEligible).toBe(false);
        expect(negMainPushDetail.canAutoRecordAcceptance).toBe(false);
        expect(negMainPushDetail.errors.length).toBeGreaterThan(0);

        const negAttPushDetail = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 16) {
            return false;
          }
          payload.pushDetail = {
            ...(payload.push_detail as Record<string, unknown>),
            device_receipt_observed: false,
          };
          return true;
        });
        expect(negAttPushDetail.passed).toBe(false);
        expect(negAttPushDetail.liveAcceptanceEligible).toBe(false);
        expect(negAttPushDetail.canAutoRecordAcceptance).toBe(false);
        expect(negAttPushDetail.errors.length).toBeGreaterThan(0);

        const negMainSosDetail = runRound9Case((b) => {
          (b.scenarios[18]! as unknown as Record<string, unknown>).sosDetail = {
            ...b.scenarios[18]!.sos_detail,
            production_emergency_not_triggered: false,
          };
        });
        expect(negMainSosDetail.passed).toBe(false);
        expect(negMainSosDetail.liveAcceptanceEligible).toBe(false);
        expect(negMainSosDetail.canAutoRecordAcceptance).toBe(false);
        expect(negMainSosDetail.errors.length).toBeGreaterThan(0);

        const negAttSosDetail = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 18) {
            return false;
          }
          payload.sosDetail = {
            ...(payload.sos_detail as Record<string, unknown>),
            production_emergency_not_triggered: false,
          };
          return true;
        });
        expect(negAttSosDetail.passed).toBe(false);
        expect(negAttSosDetail.liveAcceptanceEligible).toBe(false);
        expect(negAttSosDetail.canAutoRecordAcceptance).toBe(false);
        expect(negAttSosDetail.errors.length).toBeGreaterThan(0);

        const installedBuildContradictions: Array<Record<string, unknown>> = [
          { platform: "IOS" },
          { device_alias: "driver-ios-01" },
          { source_sha: "f".repeat(40) },
          { outcome: "fail" },
          { readback_observed: false },
        ];
        for (const extra of installedBuildContradictions) {
          const negInstalled = runRound9Case((b) => {
            Object.assign(
              b.devices[0]!.installed_build as unknown as Record<
                string,
                unknown
              >,
              extra,
            );
          });
          expect(negInstalled.passed).toBe(false);
          expect(negInstalled.liveAcceptanceEligible).toBe(false);
          expect(negInstalled.canAutoRecordAcceptance).toBe(false);
          expect(negInstalled.errors.length).toBeGreaterThan(0);
        }

        const negTestEnvFlag = runRound9Case((b) => {
          (
            b.testEnvironment as unknown as Record<string, unknown>
          ).production_emergency_not_triggered = false;
        });
        expect(negTestEnvFlag.passed).toBe(false);
        expect(negTestEnvFlag.liveAcceptanceEligible).toBe(false);
        expect(negTestEnvFlag.canAutoRecordAcceptance).toBe(false);
        expect(negTestEnvFlag.errors.length).toBeGreaterThan(0);

        const posConsistentCopies = runRound9Case(
          (b) => {
            (
              b.scenarios[16]! as unknown as Record<string, unknown>
            ).pushDetail = {
              ...b.scenarios[16]!.push_detail,
            };
            (b.scenarios[18]! as unknown as Record<string, unknown>).sosDetail =
              {
                ...b.scenarios[18]!.sos_detail,
              };
          },
          (idx, payload) => {
            if (idx === 16) {
              payload.pushDetail = {
                ...(payload.push_detail as Record<string, unknown>),
              };
              return true;
            }
            if (idx === 18) {
              payload.sosDetail = {
                ...(payload.sos_detail as Record<string, unknown>),
              };
              return true;
            }
            return false;
          },
        );
        expect(posConsistentCopies.passed).toBe(true);
        expect(posConsistentCopies.liveAcceptanceEligible).toBe(true);
        expect(posConsistentCopies.canAutoRecordAcceptance).toBe(false);
        expect(posConsistentCopies.errors).toEqual([]);
      }, 30_000);

      it("4. accepts multi-step reconciled SOS readback where intermediate resolved precedes closed while rejecting reverse order, terminal mismatch, and late readback", () => {
        const baseSosDetail = {
          sos_event_id: "SOS-ANDROID-001",
          isolated_recipient_authorized: true,
          isolated_recipient_ref: "ISOLATED-SOS-DISPATCH-TEST-01",
          production_emergency_not_triggered: true,
          offline_pending_observed: true,
          recipient_unreceived_while_offline_observed: true,
          emitted_at_utc: "2026-12-13T10:19:05Z",
          server_ingested_at_utc: "2026-12-13T10:19:20Z",
          recipient_acked_at_utc: "2026-12-13T10:19:30Z",
          recipient_settled_at_utc: "2026-12-13T10:19:40Z",
          attachment_or_status_readback_observed: true,
        };

        const makeTwoStepSos = () => {
          const sos = makeReconciledOpsSos();
          const tl = sos.timeline;
          tl[2]!.occurredAt = "2026-12-13T10:19:35Z";
          tl[2]!.recordedAt = "2026-12-13T10:19:35Z";
          (tl[2]!.payload as Record<string, unknown>).incidentStatus =
            "resolved";
          tl[3]!.occurredAt = "2026-12-13T10:19:35Z";
          tl[3]!.recordedAt = "2026-12-13T10:19:35Z";
          (tl[3]!.payload as Record<string, unknown>).incidentStatus =
            "resolved";
          return sos;
        };

        for (const placement of ["client", "obs", "sr"] as const) {
          const posTwoStep = placeScenarioPayload(
            18,
            placement,
            {
              ...makeTwoStepSos(),
              sosDetail: { ...baseSosDetail },
            },
            "REQ-R20-SOS-2STEP",
            "2026-12-13T10:19:41Z",
          );
          expect(posTwoStep.passed).toBe(true);
          expect(posTwoStep.liveAcceptanceEligible).toBe(true);
          expect(posTwoStep.canAutoRecordAcceptance).toBe(false);
          expect(posTwoStep.errors).toEqual([]);

          const reversedOrder = makeTwoStepSos();
          reversedOrder.timeline[3]!.occurredAt = "2026-12-13T10:19:40Z";
          reversedOrder.timeline[3]!.recordedAt = "2026-12-13T10:19:40Z";
          reversedOrder.timeline[4]!.occurredAt = "2026-12-13T10:19:35Z";
          reversedOrder.timeline[4]!.recordedAt = "2026-12-13T10:19:35Z";
          const negReversed = placeScenarioPayload(
            18,
            placement,
            {
              ...reversedOrder,
              sosDetail: { ...baseSosDetail },
            },
            "REQ-R20-SOS-REV",
            "2026-12-13T10:19:41Z",
          );
          expect(negReversed.passed).toBe(false);
          expect(negReversed.liveAcceptanceEligible).toBe(false);
          expect(negReversed.canAutoRecordAcceptance).toBe(false);
          expect(negReversed.errors.length).toBeGreaterThan(0);

          const closedMismatch = makeTwoStepSos();
          closedMismatch.event.updatedAt = "2026-12-13T10:19:39Z";
          closedMismatch.timeline[4]!.occurredAt = "2026-12-13T10:19:39Z";
          closedMismatch.timeline[4]!.recordedAt = "2026-12-13T10:19:39Z";
          const negClosedMismatch = placeScenarioPayload(
            18,
            placement,
            {
              ...closedMismatch,
              sosDetail: { ...baseSosDetail },
            },
            "REQ-R20-SOS-TERM",
            "2026-12-13T10:19:41Z",
          );
          expect(negClosedMismatch.passed).toBe(false);
          expect(negClosedMismatch.liveAcceptanceEligible).toBe(false);
          expect(negClosedMismatch.canAutoRecordAcceptance).toBe(false);
          expect(negClosedMismatch.errors.length).toBeGreaterThan(0);

          const negAfterReadback = placeScenarioPayload(
            18,
            placement,
            {
              ...makeTwoStepSos(),
              sosDetail: { ...baseSosDetail },
            },
            "REQ-R20-SOS-LATE",
            "2026-12-13T10:19:39Z",
          );
          expect(negAfterReadback.passed).toBe(false);
          expect(negAfterReadback.liveAcceptanceEligible).toBe(false);
          expect(negAfterReadback.canAutoRecordAcceptance).toBe(false);
          expect(negAfterReadback.errors.length).toBeGreaterThan(0);

          const resolvedTerminalMismatch = makeTwoStepSos();
          resolvedTerminalMismatch.event.status = "resolved";
          resolvedTerminalMismatch.event.updatedAt = "2026-12-13T10:19:35Z";
          resolvedTerminalMismatch.timeline =
            resolvedTerminalMismatch.timeline.slice(0, 4);
          const negResolvedMismatch = placeScenarioPayload(
            18,
            placement,
            {
              ...resolvedTerminalMismatch,
              sosDetail: { ...baseSosDetail },
            },
            "REQ-R20-SOS-RES-MISMATCH",
            "2026-12-13T10:19:41Z",
          );
          expect(negResolvedMismatch.passed).toBe(false);
          expect(negResolvedMismatch.liveAcceptanceEligible).toBe(false);
          expect(negResolvedMismatch.canAutoRecordAcceptance).toBe(false);
          expect(negResolvedMismatch.errors.length).toBeGreaterThan(0);
        }
      }, 30_000);

      it("5. validates every raw proof copy in proof_detail, embedded proofDetail.proof, and root proof before reconciling while preserving photo reordering", () => {
        for (const badProof of [
          null,
          { photos: [] },
          { photos: "NOT-AN-ARRAY" },
        ] as const) {
          const negProofDetail = runRound9Case((b) => {
            (
              b.scenarios[6]!.proof_detail as unknown as Record<string, unknown>
            ).proof = badProof;
          });
          expect(negProofDetail.passed).toBe(false);
          expect(negProofDetail.liveAcceptanceEligible).toBe(false);
          expect(negProofDetail.canAutoRecordAcceptance).toBe(false);
          expect(negProofDetail.errors.length).toBeGreaterThan(0);
        }

        const makeWithEmbeddedProof = () => {
          const a = makeRichOrderTask() as ReturnType<
            typeof makeRichOrderTask
          > & {
            proofDetail?: Record<string, unknown>;
          };
          a.proofDetail = {
            camera_capture_observed: true,
            non_pii_test_photo: true,
            server_attachment_readback_observed: true,
            proof: structuredClone(a.task.proof),
          };
          return a;
        };

        const embeddedBadMutations: Array<
          (p: Record<string, unknown>) => void
        > = [
          (p) => {
            const photos = p.photos as unknown[];
            photos.push(photos[0]);
          },
          (p) => {
            (p.photos as unknown[]).push("");
          },
          (p) => {
            (p.photos as unknown[]).push(23);
          },
          (p) => {
            (p.expenseItems as unknown[]).push({ amountMinor: 50 });
          },
        ];

        for (const placement of ["client", "obs", "sr"] as const) {
          for (const mutateProof of embeddedBadMutations) {
            const payload = makeWithEmbeddedProof();
            mutateProof(payload.proofDetail!.proof as Record<string, unknown>);
            const negEmbedded = placeScenarioPayload(
              6,
              placement,
              payload,
              "REQ-R20-PRF-EMB-BAD",
              "2026-12-13T10:13:40Z",
            );
            expect(negEmbedded.passed).toBe(false);
            expect(negEmbedded.liveAcceptanceEligible).toBe(false);
            expect(negEmbedded.canAutoRecordAcceptance).toBe(false);
            expect(negEmbedded.errors.length).toBeGreaterThan(0);
          }

          const rootConflict = makeRichOrderTask() as ReturnType<
            typeof makeRichOrderTask
          > & {
            proof?: Record<string, unknown>;
          };
          rootConflict.proof = structuredClone(rootConflict.task.proof);
          (rootConflict.proof.photos as string[])[0] = "TEST-PHOTO-AND-04";
          const negRootConflict = placeScenarioPayload(
            6,
            placement,
            rootConflict,
            "REQ-R20-PRF-ROOT-CONF",
            "2026-12-13T10:13:40Z",
          );
          expect(negRootConflict.passed).toBe(false);
          expect(negRootConflict.liveAcceptanceEligible).toBe(false);
          expect(negRootConflict.canAutoRecordAcceptance).toBe(false);
          expect(negRootConflict.errors.length).toBeGreaterThan(0);

          for (const mutateRootProof of embeddedBadMutations) {
            const rootBad = makeRichOrderTask() as ReturnType<
              typeof makeRichOrderTask
            > & {
              proof?: Record<string, unknown>;
            };
            rootBad.proof = structuredClone(rootBad.task.proof);
            mutateRootProof(rootBad.proof);
            const negRootBad = placeScenarioPayload(
              6,
              placement,
              rootBad,
              "REQ-R20-PRF-ROOT-BAD",
              "2026-12-13T10:13:40Z",
            );
            expect(negRootBad.passed).toBe(false);
            expect(negRootBad.liveAcceptanceEligible).toBe(false);
            expect(negRootBad.canAutoRecordAcceptance).toBe(false);
            expect(negRootBad.errors.length).toBeGreaterThan(0);
          }

          const rootReordered = makeRichOrderTask() as ReturnType<
            typeof makeRichOrderTask
          > & {
            proof?: Record<string, unknown>;
          };
          rootReordered.proof = structuredClone(rootReordered.task.proof);
          rootReordered.proof.photos = [
            "TEST-PHOTO-AND-02",
            "TEST-PHOTO-AND-01",
          ];
          const posRootReordered = placeScenarioPayload(
            6,
            placement,
            rootReordered,
            "REQ-R20-PRF-ROOT-POS",
            "2026-12-13T10:13:40Z",
          );
          expect(posRootReordered.passed).toBe(true);
          expect(posRootReordered.liveAcceptanceEligible).toBe(true);
          expect(posRootReordered.canAutoRecordAcceptance).toBe(false);
          expect(posRootReordered.errors).toEqual([]);
        }
      }, 30_000);

      it("6. rejects partial regrant keeping pendingPerms and CJK customer-data deletion while accepting passive regranted-after-denied and negated deletion", () => {
        const negativeTextCases: Array<{
          idx: number;
          field: "observed_client" | "observed_server_or_recipient";
          text: string;
        }> = [
          {
            idx: 0,
            field: "observed_client",
            text: "Location, camera, and notification permissions denied then only notification permission regranted",
          },
          {
            idx: 0,
            field: "observed_server_or_recipient",
            text: "Location, camera, and notification permissions denied then only notification permission regranted",
          },
          {
            idx: 0,
            field: "observed_client",
            text: "Camera permission was denied after being regranted",
          },
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "已登出，既有客戶資料已被刪除",
          },
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "已登出，既有客戶資料刪除",
          },
        ];

        for (const { idx, field, text } of negativeTextCases) {
          const negRes = runRound9Case((b) => {
            b.scenarios[idx]![field] = text;
          });
          expect(negRes.passed).toBe(false);
          expect(negRes.liveAcceptanceEligible).toBe(false);
          expect(negRes.canAutoRecordAcceptance).toBe(false);
          expect(negRes.errors.map((e) => e.code)).toContain(
            "MISSING_OR_NEGATIVE_READBACK_TEXT",
          );
        }

        const positiveTextCases: Array<{
          idx: number;
          field: "observed_client" | "observed_server_or_recipient";
          text: string;
        }> = [
          {
            idx: 0,
            field: "observed_client",
            text: "Camera permission was regranted after being denied",
          },
          {
            idx: 0,
            field: "observed_server_or_recipient",
            text: "Camera permission was regranted after being denied",
          },
          {
            idx: 0,
            field: "observed_client",
            text: "Location, camera, and notification permissions denied then all regranted",
          },
          {
            idx: 0,
            field: "observed_client",
            text: "Location, camera, and notification permissions denied then location, camera, and notification permissions regranted",
          },
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "已登出，未刪除既有客戶資料",
          },
          {
            idx: 20,
            field: "observed_server_or_recipient",
            text: "已登出，既有客戶資料未被刪除",
          },
        ];

        for (const { idx, field, text } of positiveTextCases) {
          const posRes = runRound9Case((b) => {
            b.scenarios[idx]![field] = text;
          });
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);
    });

    describe("Round-21 Codex2 review remediations", () => {
      it("1. rejects explicit production emergency trigger text and flags across testEnvironment, sos_detail, and server_readback while preserving negated emergency positives", () => {
        for (const text of [
          "SOS 已簽收結清，已觸發正式警報",
          "SOS settled, production emergency triggered",
        ]) {
          const negText = runRound9Case((b) => {
            b.scenarios[18]!.observed_server_or_recipient = text;
          });
          expect(negText.passed).toBe(false);
          expect(negText.liveAcceptanceEligible).toBe(false);
          expect(negText.canAutoRecordAcceptance).toBe(false);
          expect(negText.errors.map((e) => e.code)).toContain(
            "MISSING_OR_NEGATIVE_READBACK_TEXT",
          );
        }

        for (const key of [
          "production_emergency_triggered",
          "productionEmergencyTriggered",
        ] as const) {
          const negEnv = runRound9Case((b) => {
            (b.testEnvironment as unknown as Record<string, unknown>)[key] =
              true;
          });
          expect(negEnv.passed).toBe(false);
          expect(negEnv.liveAcceptanceEligible).toBe(false);
          expect(negEnv.canAutoRecordAcceptance).toBe(false);
          expect(negEnv.errors.length).toBeGreaterThan(0);

          const negDetail = runRound9Case((b) => {
            (b.scenarios[18]!.sos_detail as unknown as Record<string, unknown>)[
              key
            ] = true;
          });
          expect(negDetail.passed).toBe(false);
          expect(negDetail.liveAcceptanceEligible).toBe(false);
          expect(negDetail.canAutoRecordAcceptance).toBe(false);
          expect(negDetail.errors.length).toBeGreaterThan(0);

          const negSr = runRound9Case(undefined, (idx, payload) => {
            if (idx !== 18) {
              return false;
            }
            (payload.server_readback as Record<string, unknown>)[key] = true;
            return true;
          });
          expect(negSr.passed).toBe(false);
          expect(negSr.liveAcceptanceEligible).toBe(false);
          expect(negSr.canAutoRecordAcceptance).toBe(false);
          expect(negSr.errors.length).toBeGreaterThan(0);
        }

        for (const posText of [
          "SOS 已簽收結清，未觸發正式警報",
          "SOS settled, production emergency not triggered",
        ]) {
          const posRes = runRound9Case((b) => {
            b.scenarios[18]!.observed_server_or_recipient = posText;
          });
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }

        const posFalseFlags = runRound9Case(
          (b) => {
            (
              b.testEnvironment as unknown as Record<string, unknown>
            ).production_emergency_triggered = false;
            (
              b.scenarios[18]!.sos_detail as unknown as Record<string, unknown>
            ).production_emergency_triggered = false;
          },
          (idx, payload) => {
            if (idx !== 18) {
              return false;
            }
            (
              payload.server_readback as Record<string, unknown>
            ).production_emergency_triggered = false;
            return true;
          },
        );
        expect(posFalseFlags.passed).toBe(true);
        expect(posFalseFlags.liveAcceptanceEligible).toBe(true);
        expect(posFalseFlags.canAutoRecordAcceptance).toBe(false);
        expect(posFalseFlags.errors).toEqual([]);
      }, 30_000);

      it("2. detects and redacts space-separated CJK codes/coordinates and semicolon-separated roster leaks across all five diagnostic outputs while preserving newline-delimited redacted registration codes", () => {
        const leakCases = [
          {
            idx: 2,
            sample: "六位數註冊碼 998877",
            leakedTokens: ["998877"],
          },
          {
            idx: 18,
            sample: "緯度 25.03300 經度 121.56540",
            leakedTokens: ["25.03300", "121.56540"],
          },
          {
            idx: 4,
            sample: "旅客名單：[REDACTED]；TEST-TWO",
            leakedTokens: ["TEST-TWO"],
          },
          {
            idx: 4,
            sample: "旅客名單：「[REDACTED]」；TEST-TWO",
            leakedTokens: ["TEST-TWO"],
          },
        ] as const;

        for (const { idx, sample, leakedTokens } of leakCases) {
          const negClient = runRound9Case((b) => {
            b.scenarios[idx]!.observed_client =
              `${b.scenarios[idx]!.observed_client}\n${sample}`;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const negNote = runRound9Case(undefined, (attIdx, payload) => {
            if (attIdx !== idx) {
              return false;
            }
            payload.note = sample;
            return true;
          });
          expect(negNote.passed).toBe(false);
          expect(negNote.liveAcceptanceEligible).toBe(false);
          expect(negNote.canAutoRecordAcceptance).toBe(false);
          expect(negNote.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );

          const redactedText = redactDriverEvidenceText(sample);
          const redactedNoteJson = JSON.stringify(
            redactDriverEvidenceObject({ note: sample }),
          );
          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          const summary = formatEvaluationFailureSummary(declLeak);

          for (const tok of leakedTokens) {
            expect(redactedText).not.toContain(tok);
            expect(redactedNoteJson).not.toContain(tok);
            for (const err of declLeak.errors) {
              expect(err.message).not.toContain(tok);
            }
            for (const item of declLeak.unverifiedItems) {
              expect(item.message).not.toContain(tok);
            }
            expect(summary).not.toContain(tok);
          }
        }

        const safeCases = [
          {
            idx: 2,
            replace: true,
            sample:
              "Registration code: [REDACTED]\nLogin and keyboard input completed",
          },
          {
            idx: 2,
            replace: true,
            sample:
              "Login and keyboard input completed\n六位數註冊碼 [REDACTED]",
          },
          {
            idx: 18,
            replace: false,
            sample: "緯度 [REDACTED_COORDINATES] 經度 [REDACTED_COORDINATES]",
          },
          {
            idx: 4,
            replace: false,
            sample: "旅客名單：[REDACTED]；[REDACTED]",
          },
        ] as const;

        for (const { idx, replace, sample } of safeCases) {
          expect(redactDriverEvidenceText(sample)).toBe(sample);
          const posRes = runRound9Case((b) => {
            b.scenarios[idx]!.observed_client = replace
              ? sample
              : `${b.scenarios[idx]!.observed_client}\n${sample}`;
          });
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);

      it("3. reconciles root/detail taskId and validates outer proof copies on manifest rows, attachments, and embedded proofDetail while preserving matching copies and photo reordering", () => {
        const taskOnlyObs = JSON.stringify(
          toSnakeCaseApiEnvelope(
            makeRichOrderTask().task,
            "REQ-R21-TASK-01",
            "2026-12-13T10:13:40Z",
          ),
        );
        const swappedProof = () => {
          const p = structuredClone(makeRichOrderTask().task.proof) as Record<
            string,
            unknown
          >;
          p.photos = ["TEST-PHOTO-AND-04", "TEST-PHOTO-AND-02"];
          return p;
        };
        const reorderedProof = () => {
          const p = structuredClone(makeRichOrderTask().task.proof) as Record<
            string,
            unknown
          >;
          p.photos = ["TEST-PHOTO-AND-02", "TEST-PHOTO-AND-01"];
          return p;
        };

        const rowNegMutations: Array<
          (
            row: Record<string, unknown>,
            detail: Record<string, unknown>,
          ) => void
        > = [
          (row) => {
            row.task_id = "TASK-AND-999";
          },
          (row) => {
            row.proof = null;
          },
          (row) => {
            row.proof = swappedProof();
          },
          (_row, detail) => {
            detail.task_id = "TASK-AND-999";
          },
        ];
        for (const mutateRow of rowNegMutations) {
          const negRow = runRound9Case((b) => {
            b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
            mutateRow(
              b.scenarios[6]! as unknown as Record<string, unknown>,
              b.scenarios[6]!.proof_detail! as unknown as Record<
                string,
                unknown
              >,
            );
          });
          expect(negRow.passed).toBe(false);
          expect(negRow.liveAcceptanceEligible).toBe(false);
          expect(negRow.canAutoRecordAcceptance).toBe(false);
          expect(negRow.errors.length).toBeGreaterThan(0);
        }

        const attNegMutations: Array<
          (payload: Record<string, unknown>) => void
        > = [
          (payload) => {
            payload.task_id = "TASK-AND-999";
          },
          (payload) => {
            payload.proof = null;
          },
          (payload) => {
            payload.proof = swappedProof();
          },
          (payload) => {
            (payload.proof_detail as Record<string, unknown>).task_id =
              "TASK-AND-999";
          },
        ];
        for (const mutateAtt of attNegMutations) {
          const negAtt = runRound9Case(
            (b) => {
              b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
            },
            (idx, payload) => {
              if (idx !== 6) {
                return false;
              }
              mutateAtt(payload);
              return true;
            },
          );
          expect(negAtt.passed).toBe(false);
          expect(negAtt.liveAcceptanceEligible).toBe(false);
          expect(negAtt.canAutoRecordAcceptance).toBe(false);
          expect(negAtt.errors.length).toBeGreaterThan(0);
        }

        const posRow = runRound9Case((b) => {
          b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
          const row = b.scenarios[6]! as unknown as Record<string, unknown>;
          row.task_id = "TASK-AND-001";
          row.proof = reorderedProof();
          (
            b.scenarios[6]!.proof_detail as unknown as Record<string, unknown>
          ).task_id = "TASK-AND-001";
        });
        expect(posRow.passed).toBe(true);
        expect(posRow.liveAcceptanceEligible).toBe(true);
        expect(posRow.canAutoRecordAcceptance).toBe(false);
        expect(posRow.errors).toEqual([]);

        const posAtt = runRound9Case(
          (b) => {
            b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
          },
          (idx, payload) => {
            if (idx !== 6) {
              return false;
            }
            payload.task_id = "TASK-AND-001";
            payload.proof = reorderedProof();
            return true;
          },
        );
        expect(posAtt.errors).toEqual([]);
        expect(posAtt.passed).toBe(true);
        expect(posAtt.liveAcceptanceEligible).toBe(true);
        expect(posAtt.canAutoRecordAcceptance).toBe(false);

        const makeWithEmbeddedProof = () => {
          const a = makeRichOrderTask() as ReturnType<
            typeof makeRichOrderTask
          > & {
            proofDetail?: Record<string, unknown>;
          };
          a.proofDetail = {
            camera_capture_observed: true,
            non_pii_test_photo: true,
            server_attachment_readback_observed: true,
            proof: structuredClone(a.task.proof),
          };
          return a;
        };

        for (const placement of ["client", "obs", "sr"] as const) {
          const negEmbTask = makeWithEmbeddedProof();
          negEmbTask.proofDetail!.taskId = "TASK-AND-999";
          const negRes = placeScenarioPayload(
            6,
            placement,
            negEmbTask,
            "REQ-R21-EMB-TASK-NEG",
            "2026-12-13T10:13:40Z",
          );
          expect(negRes.passed).toBe(false);
          expect(negRes.liveAcceptanceEligible).toBe(false);
          expect(negRes.canAutoRecordAcceptance).toBe(false);
          expect(negRes.errors.map((e) => e.code)).toContain(
            "INCONSISTENT_PLATFORM_TASK_ID",
          );

          const posEmbTask = makeWithEmbeddedProof();
          posEmbTask.proofDetail!.taskId = "TASK-AND-001";
          const posRes = placeScenarioPayload(
            6,
            placement,
            posEmbTask,
            "REQ-R21-EMB-TASK-POS",
            "2026-12-13T10:13:40Z",
          );
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);

      it("4. rejects contradictory authorization flags and camelCase/lowercase aliases on devices[0] while preserving matching copies", () => {
        const negDeviceAliases: Array<[string, unknown]> = [
          ["authorized", false],
          ["authorizationWindowRef", "WIN-20261213-REVOKED"],
          ["authorizedWindowEndUtc", "2026-12-13T09:30:00Z"],
          ["deviceAlias", "driver-ios-01"],
          ["os", "iOS 17.6"],
        ];

        for (const [key, val] of negDeviceAliases) {
          const negDev = runRound9Case((b) => {
            (b.devices[0]! as unknown as Record<string, unknown>)[key] = val;
          });
          expect(negDev.passed).toBe(false);
          expect(negDev.liveAcceptanceEligible).toBe(false);
          expect(negDev.canAutoRecordAcceptance).toBe(false);
          expect(negDev.errors.length).toBeGreaterThan(0);
        }

        const posDev = runRound9Case((b) => {
          const dev0 = b.devices[0]! as unknown as Record<string, unknown>;
          dev0.authorized = true;
          dev0.authorizationWindowRef = b.devices[0]!.authorization_window_ref;
          dev0.authorizedWindowEndUtc = b.devices[0]!.authorized_window_end_utc;
          dev0.deviceAlias = b.devices[0]!.device_alias;
          dev0.os = b.devices[0]!.OS;
        });
        expect(posDev.passed).toBe(true);
        expect(posDev.liveAcceptanceEligible).toBe(true);
        expect(posDev.canAutoRecordAcceptance).toBe(false);
        expect(posDev.errors).toEqual([]);
      }, 30_000);

      it("5. validates backendVersionReadback SHA aliases, enforces pre-run version observation per platform, and marks uncovered disjoint platform observations as unverified", () => {
        const f40 = "f".repeat(40);
        for (const key of ["observed_sha", "observed_runtime_SHA"] as const) {
          const negSha = runRound9Case((b) => {
            (
              b.versionBinding.backendVersionReadback! as unknown as Record<
                string,
                unknown
              >
            )[key] = f40;
          });
          expect(negSha.passed).toBe(false);
          expect(negSha.liveAcceptanceEligible).toBe(false);
          expect(negSha.canAutoRecordAcceptance).toBe(false);
          expect(negSha.errors.length).toBeGreaterThan(0);
        }

        const posShaAliases = runRound9Case((b) => {
          const br = b.versionBinding
            .backendVersionReadback! as unknown as Record<string, unknown>;
          br.observed_sha = LIVE_RUNTIME_SHA;
          br.observed_runtime_SHA = LIVE_RUNTIME_SHA;
        });
        expect(posShaAliases.passed).toBe(true);
        expect(posShaAliases.liveAcceptanceEligible).toBe(true);
        expect(posShaAliases.canAutoRecordAcceptance).toBe(false);
        expect(posShaAliases.errors).toEqual([]);

        const negLateGlobal = runRound9Case((b) => {
          b.versionBinding.observedAtUtc = "2026-12-13T10:45:00Z";
          b.versionBinding.backendVersionReadback!.observedAtUtc =
            "2026-12-13T10:45:00Z";
        });
        expect(negLateGlobal.passed).toBe(false);
        expect(negLateGlobal.liveAcceptanceEligible).toBe(false);
        expect(negLateGlobal.canAutoRecordAcceptance).toBe(false);
        expect(negLateGlobal.errors.map((e) => e.code)).toContain(
          "OBSERVED_AT_AFTER_SCENARIO_START",
        );

        const negLateIosDisjoint = runRound9Case((b) => {
          b.devices[0]!.authorized_window_end_utc = "2026-12-13T10:21:00Z";
          b.devices[1]!.authorized_window_start_utc = "2026-12-13T10:24:00Z";
          b.versionBinding.observedAtUtc = "2026-12-13T10:05:00Z";
          b.versionBinding.backendVersionReadback!.observedAtUtc =
            "2026-12-13T10:05:00Z";
          b.versionBinding.platformObservedAtUtc = {
            ANDROID: "2026-12-13T10:05:00Z",
            IOS: "2026-12-13T10:45:00Z",
          };
        });
        expect(negLateIosDisjoint.passed).toBe(false);
        expect(negLateIosDisjoint.liveAcceptanceEligible).toBe(false);
        expect(negLateIosDisjoint.canAutoRecordAcceptance).toBe(false);
        expect(negLateIosDisjoint.errors.map((e) => e.code)).toContain(
          "OBSERVED_AT_AFTER_SCENARIO_START",
        );

        const unverifiedDisjoint = runRound9Case((b) => {
          b.devices[0]!.authorized_window_end_utc = "2026-12-13T10:21:00Z";
          b.devices[1]!.authorized_window_start_utc = "2026-12-13T10:24:00Z";
          b.versionBinding.observedAtUtc = "2026-12-13T10:05:00Z";
          b.versionBinding.backendVersionReadback!.observedAtUtc =
            "2026-12-13T10:05:00Z";
          b.versionBinding.platformObservedAtUtc = {
            ANDROID: "2026-12-13T10:05:00Z",
            IOS: "2026-12-13T10:24:30Z",
          };
        });
        expect(unverifiedDisjoint.errors).toEqual([]);
        expect(unverifiedDisjoint.passed).toBe(false);
        expect(unverifiedDisjoint.liveAcceptanceEligible).toBe(false);
        expect(unverifiedDisjoint.canAutoRecordAcceptance).toBe(false);
        expect(unverifiedDisjoint.gates.live_candidate_sha).toBe("unverified");
        expect(
          unverifiedDisjoint.unverifiedItems.some(
            (u) =>
              u.blocksLiveAcceptance &&
              u.code === "MISSING_PLATFORM_BACKEND_VERSION_READBACK",
          ),
        ).toBe(true);

        const posDisjointWithIosReadback = runRound9Case((b) => {
          b.devices[0]!.authorized_window_end_utc = "2026-12-13T10:21:00Z";
          b.devices[1]!.authorized_window_start_utc = "2026-12-13T10:24:00Z";
          b.versionBinding.observedAtUtc = "2026-12-13T10:05:00Z";
          b.versionBinding.backendVersionReadback!.observedAtUtc =
            "2026-12-13T10:05:00Z";
          b.versionBinding.platformObservedAtUtc = {
            ANDROID: "2026-12-13T10:05:00Z",
            IOS: "2026-12-13T10:24:30Z",
          };
          (
            b.versionBinding as unknown as Record<string, unknown>
          ).platformBackendVersionReadbacks = {
            IOS: {
              source: "cloud_run_revision_readback",
              observedVersion: b.versionBinding.observedBackendVersion,
              observedSha: LIVE_RUNTIME_SHA,
              observedAtUtc: "2026-12-13T10:24:30Z",
              readbackRef: "CR-READBACK-20261213-IOS-01",
            },
          };
        });
        expect(posDisjointWithIosReadback.passed).toBe(true);
        expect(posDisjointWithIosReadback.liveAcceptanceEligible).toBe(true);
        expect(posDisjointWithIosReadback.canAutoRecordAcceptance).toBe(false);
        expect(posDisjointWithIosReadback.errors).toEqual([]);
        expect(posDisjointWithIosReadback.unverifiedItems).toEqual([]);
      }, 30_000);

      it("6. rejects unenumerated partial permission regrant and missing/lost/wrong-device scenario failures while preserving full regrant and valid scenario positives", () => {
        const negCases: Array<{
          idx: number;
          field: "observed_client" | "observed_server_or_recipient";
          text: string;
        }> = [
          {
            idx: 0,
            field: "observed_client",
            text: "All permissions denied then only camera permission regranted",
          },
          {
            idx: 0,
            field: "observed_server_or_recipient",
            text: "All permissions denied then only camera permission regranted",
          },
          {
            idx: 4,
            field: "observed_client",
            text: "Order accepted, navigation never returned",
          },
          {
            idx: 6,
            field: "observed_server_or_recipient",
            text: "Server confirmed proof photo, attachment missing",
          },
          {
            idx: 12,
            field: "observed_client",
            text: "App reopened after process kill, order was lost",
          },
          {
            idx: 16,
            field: "observed_server_or_recipient",
            text: "Push delivered to the wrong device",
          },
        ];

        for (const { idx, field, text } of negCases) {
          const negRes = runRound9Case((b) => {
            b.scenarios[idx]![field] = text;
          });
          expect(negRes.passed).toBe(false);
          expect(negRes.liveAcceptanceEligible).toBe(false);
          expect(negRes.canAutoRecordAcceptance).toBe(false);
          expect(negRes.errors.map((e) => e.code)).toContain(
            "MISSING_OR_NEGATIVE_READBACK_TEXT",
          );
        }

        const posCases: Array<{
          idx: number;
          field: "observed_client" | "observed_server_or_recipient";
          text: string;
        }> = [
          {
            idx: 0,
            field: "observed_client",
            text: "All permissions denied then all permissions regranted",
          },
          {
            idx: 0,
            field: "observed_client",
            text: "All permissions denied then location, camera, and notification permissions regranted",
          },
          {
            idx: 0,
            field: "observed_client",
            text: "Camera permission was regranted after being denied",
          },
        ];

        for (const { idx, field, text } of posCases) {
          const posRes = runRound9Case((b) => {
            b.scenarios[idx]![field] = text;
          });
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);
    });

    describe("Round-22 Codex2 review remediations", () => {
      it("1. redacts and detects full-width/quoted/grouped registration codes and space-separated passenger roster leaks across all five diagnostic outputs while preserving safe redacted positives", () => {
        const leakCases = [
          {
            idx: 2,
            sample: "六位數註冊碼\u3000998877",
            leakedTokens: ["998877"],
          },
          {
            idx: 2,
            sample: 'Six-digit registration code "998877"',
            leakedTokens: ["998877"],
          },
          {
            idx: 2,
            sample: "六位數註冊碼 998 877",
            leakedTokens: ["998", "877"],
          },
          {
            idx: 2,
            sample: "Six-digit registration code 998 877",
            leakedTokens: ["998", "877"],
          },
          {
            idx: 4,
            sample: "Passenger roster [REDACTED]、TEST-TWO",
            leakedTokens: ["TEST-TWO"],
          },
        ] as const;

        for (const { idx, sample, leakedTokens } of leakCases) {
          const negClient = runRound9Case((b) => {
            b.scenarios[idx]!.observed_client =
              `${b.scenarios[idx]!.observed_client}\n${sample}`;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const negNote = runRound9Case(undefined, (attIdx, payload) => {
            if (attIdx !== idx) {
              return false;
            }
            payload.note = sample;
            return true;
          });
          expect(negNote.passed).toBe(false);
          expect(negNote.liveAcceptanceEligible).toBe(false);
          expect(negNote.canAutoRecordAcceptance).toBe(false);
          expect(negNote.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );

          const redactedText = redactDriverEvidenceText(sample);
          const redactedNoteJson = JSON.stringify(
            redactDriverEvidenceObject({ note: sample }),
          );
          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          const summary = formatEvaluationFailureSummary(declLeak);

          for (const tok of leakedTokens) {
            expect(redactedText).not.toContain(tok);
            expect(redactedNoteJson).not.toContain(tok);
            for (const err of declLeak.errors) {
              expect(err.message).not.toContain(tok);
            }
            for (const item of declLeak.unverifiedItems) {
              expect(item.message).not.toContain(tok);
            }
            expect(summary).not.toContain(tok);
          }
        }

        const safeCases = [
          {
            idx: 2,
            replace: true,
            sample:
              "Registration code: [REDACTED]\nLogin and keyboard input completed",
          },
          {
            idx: 2,
            replace: true,
            sample:
              'Login and keyboard input completed\nSix-digit registration code "[REDACTED]"',
          },
          {
            idx: 2,
            replace: true,
            sample:
              "Login and keyboard input completed\n六位數註冊碼\u3000[REDACTED]",
          },
          {
            idx: 4,
            replace: false,
            sample: "Passenger roster [REDACTED]、[REDACTED]",
          },
        ] as const;

        for (const { idx, replace, sample } of safeCases) {
          expect(redactDriverEvidenceText(sample)).toBe(sample);
          const posRes = runRound9Case((b) => {
            b.scenarios[idx]!.observed_client = replace
              ? sample
              : `${b.scenarios[idx]!.observed_client}\n${sample}`;
          });
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);

      it("2. rejects cross-platform and UUID case-variant backendVersionReadback readbackRef reuse at distinct timestamps while preserving distinct and same-timestamp refs", () => {
        const setupDisjoint = (b: DriverLiveEvidenceBundleInput) => {
          b.devices[0]!.authorized_window_end_utc = "2026-12-13T10:21:00Z";
          b.devices[1]!.authorized_window_start_utc = "2026-12-13T10:24:00Z";
          b.versionBinding.observedAtUtc = "2026-12-13T10:05:00Z";
          b.versionBinding.backendVersionReadback!.observedAtUtc =
            "2026-12-13T10:05:00Z";
        };

        const negTwoPlatSameRef = runRound9Case((b) => {
          setupDisjoint(b);
          b.versionBinding.platformObservedAtUtc = {
            ANDROID: "2026-12-13T10:06:00Z",
            IOS: "2026-12-13T10:24:30Z",
          };
          const vbAny = b.versionBinding as unknown as Record<string, unknown>;
          vbAny.platformBackendVersionReadbacks = {
            ANDROID: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:06:00Z",
              readbackRef: "CR-READBACK-20261213-02",
            },
            IOS: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:24:30Z",
              readbackRef: "CR-READBACK-20261213-02",
            },
          };
        });
        expect(negTwoPlatSameRef.passed).toBe(false);
        expect(negTwoPlatSameRef.liveAcceptanceEligible).toBe(false);
        expect(negTwoPlatSameRef.canAutoRecordAcceptance).toBe(false);
        expect(negTwoPlatSameRef.errors.map((e) => e.code)).toContain(
          "INVALID_BACKEND_VERSION_READBACK",
        );

        const sharedUuid = "11111111-2222-4333-8444-555555555555";
        const negMainAndIosUuidCase = runRound9Case((b) => {
          setupDisjoint(b);
          b.versionBinding.backendVersionReadback!.readbackRef = sharedUuid;
          b.versionBinding.platformObservedAtUtc = {
            ANDROID: "2026-12-13T10:05:00Z",
            IOS: "2026-12-13T10:24:30Z",
          };
          const vbAny = b.versionBinding as unknown as Record<string, unknown>;
          vbAny.platformBackendVersionReadbacks = {
            IOS: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:24:30Z",
              readbackRef: sharedUuid.toUpperCase(),
            },
          };
        });
        expect(negMainAndIosUuidCase.passed).toBe(false);
        expect(negMainAndIosUuidCase.liveAcceptanceEligible).toBe(false);
        expect(negMainAndIosUuidCase.canAutoRecordAcceptance).toBe(false);
        expect(negMainAndIosUuidCase.errors.map((e) => e.code)).toContain(
          "INVALID_BACKEND_VERSION_READBACK",
        );

        const negTwoPlatUuidCase = runRound9Case((b) => {
          setupDisjoint(b);
          b.versionBinding.platformObservedAtUtc = {
            ANDROID: "2026-12-13T10:06:00Z",
            IOS: "2026-12-13T10:24:30Z",
          };
          const vbAny = b.versionBinding as unknown as Record<string, unknown>;
          vbAny.platformBackendVersionReadbacks = {
            ANDROID: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:06:00Z",
              readbackRef: sharedUuid.toLowerCase(),
            },
            IOS: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:24:30Z",
              readbackRef: sharedUuid.toUpperCase(),
            },
          };
        });
        expect(negTwoPlatUuidCase.passed).toBe(false);
        expect(negTwoPlatUuidCase.liveAcceptanceEligible).toBe(false);
        expect(negTwoPlatUuidCase.canAutoRecordAcceptance).toBe(false);
        expect(negTwoPlatUuidCase.errors.map((e) => e.code)).toContain(
          "INVALID_BACKEND_VERSION_READBACK",
        );

        const posDistinctRefs = runRound9Case((b) => {
          setupDisjoint(b);
          b.versionBinding.platformObservedAtUtc = {
            ANDROID: "2026-12-13T10:06:00Z",
            IOS: "2026-12-13T10:24:30Z",
          };
          const vbAny = b.versionBinding as unknown as Record<string, unknown>;
          vbAny.platformBackendVersionReadbacks = {
            ANDROID: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:06:00Z",
              readbackRef: "CR-READBACK-20261213-AND-01",
            },
            IOS: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:24:30Z",
              readbackRef: "CR-READBACK-20261213-IOS-01",
            },
          };
        });
        expect(posDistinctRefs.errors).toEqual([]);
        expect(posDistinctRefs.unverifiedItems).toEqual([]);
        expect(posDistinctRefs.passed).toBe(true);
        expect(posDistinctRefs.liveAcceptanceEligible).toBe(true);
        expect(posDistinctRefs.canAutoRecordAcceptance).toBe(false);

        const posSameTimestampSharedUuid = runRound9Case((b) => {
          setupDisjoint(b);
          b.versionBinding.backendVersionReadback!.readbackRef = sharedUuid;
          b.versionBinding.platformObservedAtUtc = {
            ANDROID: "2026-12-13T10:05:00Z",
            IOS: "2026-12-13T10:24:30Z",
          };
          const vbAny = b.versionBinding as unknown as Record<string, unknown>;
          vbAny.platformBackendVersionReadbacks = {
            ANDROID: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:05:00Z",
              readbackRef: sharedUuid.toUpperCase(),
            },
            IOS: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:24:30Z",
              readbackRef: "CR-READBACK-20261213-IOS-01",
            },
          };
        });
        expect(posSameTimestampSharedUuid.errors).toEqual([]);
        expect(posSameTimestampSharedUuid.unverifiedItems).toEqual([]);
        expect(posSameTimestampSharedUuid.passed).toBe(true);
        expect(posSameTimestampSharedUuid.liveAcceptanceEligible).toBe(true);
        expect(posSameTimestampSharedUuid.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("3. enforces terminal task status, acceptedAt, and completedAt chronology on manifest rows and attachment roots while preserving matching task copies", () => {
        const taskOnlyObs = JSON.stringify(
          toSnakeCaseApiEnvelope(
            makeRichOrderTask().task,
            "REQ-R22-TASK-01",
            "2026-12-13T10:13:40Z",
          ),
        );

        const mutations: Array<{
          targetIdx: number;
          expectedCodes: string[];
          apply: (target: Record<string, unknown>) => void;
        }> = [
          {
            targetIdx: 10,
            expectedCodes: ["INVALID_TASK_STATUS_TRANSITION"],
            apply: (target) => {
              target.task_status = "on_trip";
            },
          },
          {
            targetIdx: 6,
            expectedCodes: ["INCONSISTENT_TASK_ACCEPTED_AT"],
            apply: (target) => {
              target.accepted_at_utc = "2026-12-13T10:12:30Z";
            },
          },
          {
            targetIdx: 6,
            expectedCodes: [
              "INVALID_TASK_COMPLETED_AT",
              "INCONSISTENT_TASK_COMPLETED_AT",
            ],
            apply: (target) => {
              target.task = {
                ...makeRichOrderTask().task,
                completedAt: "2026-12-13T10:58:00Z",
              };
            },
          },
        ];

        for (const { targetIdx, expectedCodes, apply } of mutations) {
          const negRow = runRound9Case((b) => {
            b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
            apply(
              b.scenarios[targetIdx]! as unknown as Record<string, unknown>,
            );
          });
          expect(negRow.passed).toBe(false);
          expect(negRow.liveAcceptanceEligible).toBe(false);
          expect(negRow.canAutoRecordAcceptance).toBe(false);
          expect(
            negRow.errors.some((e) => expectedCodes.includes(e.code)),
          ).toBe(true);

          const negAtt = runRound9Case(
            (b) => {
              b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
            },
            (idx, payload) => {
              if (idx !== targetIdx) {
                return false;
              }
              apply(payload);
              return true;
            },
          );
          expect(negAtt.passed).toBe(false);
          expect(negAtt.liveAcceptanceEligible).toBe(false);
          expect(negAtt.canAutoRecordAcceptance).toBe(false);
          expect(
            negAtt.errors.some((e) => expectedCodes.includes(e.code)),
          ).toBe(true);
        }

        const posRow = runRound9Case((b) => {
          b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
          (b.scenarios[6]! as unknown as Record<string, unknown>).task =
            makeRichOrderTask().task;
        });
        expect(posRow.errors).toEqual([]);
        expect(posRow.unverifiedItems).toEqual([]);
        expect(posRow.passed).toBe(true);
        expect(posRow.liveAcceptanceEligible).toBe(true);
        expect(posRow.canAutoRecordAcceptance).toBe(false);

        const posAtt = runRound9Case(
          (b) => {
            b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
          },
          (idx, payload) => {
            if (idx !== 6) {
              return false;
            }
            payload.task = makeRichOrderTask().task;
            return true;
          },
        );
        expect(posAtt.errors).toEqual([]);
        expect(posAtt.unverifiedItems).toEqual([]);
        expect(posAtt.passed).toBe(true);
        expect(posAtt.liveAcceptanceEligible).toBe(true);
        expect(posAtt.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("4. rejects bundle-root and SOS timeline production_emergency_triggered=true and per-copy offlineAtTrigger!=true while preserving false emergency flags and intermediate pending alert status", () => {
        const negBundleRoot = runRound9Case((b) => {
          (
            b as unknown as Record<string, unknown>
          ).production_emergency_triggered = true;
        });
        expect(negBundleRoot.passed).toBe(false);
        expect(negBundleRoot.liveAcceptanceEligible).toBe(false);
        expect(negBundleRoot.canAutoRecordAcceptance).toBe(false);
        expect(negBundleRoot.errors.map((e) => e.code)).toContain(
          "NEGATIVE_BUNDLE_FLAG",
        );

        for (const placement of ["client", "obs", "sr"] as const) {
          const sosTimelineFlag = makeReconciledOpsSos();
          (
            sosTimelineFlag.timeline[0]!.payload as Record<string, unknown>
          ).productionEmergencyTriggered = true;
          const negTimeline = placeScenarioPayload(
            18,
            placement,
            sosTimelineFlag,
            `REQ-R22-SOS-TL-${placement}`,
            "2026-12-13T10:19:41Z",
          );
          expect(negTimeline.passed).toBe(false);
          expect(negTimeline.liveAcceptanceEligible).toBe(false);
          expect(negTimeline.canAutoRecordAcceptance).toBe(false);
          expect(negTimeline.errors.length).toBeGreaterThan(0);

          const sosOuterOfflineFalse = {
            ...makeReconciledOpsSos(),
            offlineAtTrigger: false,
          };
          const negOffline = placeScenarioPayload(
            18,
            placement,
            sosOuterOfflineFalse,
            `REQ-R22-SOS-OFF-${placement}`,
            "2026-12-13T10:19:41Z",
          );
          expect(negOffline.passed).toBe(false);
          expect(negOffline.liveAcceptanceEligible).toBe(false);
          expect(negOffline.canAutoRecordAcceptance).toBe(false);
          expect(negOffline.errors.length).toBeGreaterThan(0);

          const sosPos = makeReconciledOpsSos();
          (
            sosPos.timeline[0]!.payload as Record<string, unknown>
          ).productionEmergencyTriggered = false;
          const envPos = toSnakeCaseApiEnvelope(
            { ...sosPos, offlineAtTrigger: true },
            `REQ-R22-SOS-POS-${placement}`,
            "2026-12-13T10:19:41Z",
          );
          const posRes = runRound9Case(
            (b) => {
              (
                b as unknown as Record<string, unknown>
              ).production_emergency_triggered = false;
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient =
                  JSON.stringify(envPos);
              } else if (placement === "client") {
                b.scenarios[18]!.observed_client = JSON.stringify(envPos);
              }
            },
            (idx, payload) => {
              if (placement !== "sr" || idx !== 18) {
                return false;
              }
              Object.assign(
                payload.server_readback as Record<string, unknown>,
                envPos,
              );
              return true;
            },
          );
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);

      it("5. validates every permission copy and camelCase/snake_case alias on client, obs, and sr without letting a sibling true copy mask a false entry", () => {
        const makePartialP = (b: DriverLiveEvidenceBundleInput) => {
          const p = structuredClone(
            b.scenarios[0]!.permissions_detail!,
          ) as unknown as Record<string, Record<string, unknown>>;
          p.camera!.regranted_observed = false;
          return p;
        };

        const negSrPerm = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 0) {
            return false;
          }
          const sr = payload.server_readback as Record<string, unknown>;
          sr.permissions = {
            location: { denied_observed: true, regranted_observed: true },
            camera: { denied_observed: true, regranted_observed: false },
            notifications: { denied_observed: true, regranted_observed: true },
          };
          return true;
        });
        expect(negSrPerm.passed).toBe(false);
        expect(negSrPerm.liveAcceptanceEligible).toBe(false);
        expect(negSrPerm.canAutoRecordAcceptance).toBe(false);
        expect(negSrPerm.errors.length).toBeGreaterThan(0);

        for (const field of [
          "observed_client",
          "observed_server_or_recipient",
        ] as const) {
          const negWrappedAlias = runRound9Case((b) => {
            const p = makePartialP(b);
            p.camera!.regrantedObserved = true;
            b.scenarios[0]![field] = JSON.stringify({ permissions: p });
          });
          expect(negWrappedAlias.passed).toBe(false);
          expect(negWrappedAlias.liveAcceptanceEligible).toBe(false);
          expect(negWrappedAlias.canAutoRecordAcceptance).toBe(false);
          expect(negWrappedAlias.errors.length).toBeGreaterThan(0);

          const negDirectAlias = runRound9Case((b) => {
            const p = makePartialP(b);
            p.camera!.regrantedObserved = true;
            b.scenarios[0]![field] = JSON.stringify(p);
          });
          expect(negDirectAlias.passed).toBe(false);
          expect(negDirectAlias.liveAcceptanceEligible).toBe(false);
          expect(negDirectAlias.canAutoRecordAcceptance).toBe(false);
          expect(negDirectAlias.errors.length).toBeGreaterThan(0);

          const negMixedShadow = runRound9Case((b) => {
            const orig = structuredClone(b.scenarios[0]!.permissions_detail!);
            const p = makePartialP(b);
            b.scenarios[0]![field] = JSON.stringify({
              permissions: p,
              permissions_detail: orig,
            });
          });
          expect(negMixedShadow.passed).toBe(false);
          expect(negMixedShadow.liveAcceptanceEligible).toBe(false);
          expect(negMixedShadow.canAutoRecordAcceptance).toBe(false);
          expect(negMixedShadow.errors.length).toBeGreaterThan(0);
        }

        const negSrShadow = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 0) {
            return false;
          }
          const orig = structuredClone(payload.permissions_detail);
          const sr = payload.server_readback as Record<string, unknown>;
          sr.permissions = {
            location: { denied_observed: true, regranted_observed: true },
            camera: { denied_observed: true, regranted_observed: false },
            notifications: { denied_observed: true, regranted_observed: true },
          };
          sr.permissions_detail = orig;
          return true;
        });
        expect(negSrShadow.passed).toBe(false);
        expect(negSrShadow.liveAcceptanceEligible).toBe(false);
        expect(negSrShadow.canAutoRecordAcceptance).toBe(false);
        expect(negSrShadow.errors.length).toBeGreaterThan(0);

        const posFull = runRound9Case(
          (b) => {
            const orig = structuredClone(b.scenarios[0]!.permissions_detail!);
            b.scenarios[0]!.observed_client = JSON.stringify(orig);
            b.scenarios[0]!.observed_server_or_recipient = JSON.stringify({
              permissions: orig,
              permissions_detail: orig,
            });
          },
          (idx, payload) => {
            if (idx !== 0) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            sr.permissions = structuredClone(payload.permissions_detail);
            return true;
          },
        );
        expect(posFull.errors).toEqual([]);
        expect(posFull.unverifiedItems).toEqual([]);
        expect(posFull.passed).toBe(true);
        expect(posFull.liveAcceptanceEligible).toBe(true);
        expect(posFull.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("6. rejects malformed tokenType/expiresIn fields and token-descriptor-only empty auth responses while preserving credential-free loginPayload", () => {
        const negAuthPayloads = [
          { tokenType: null },
          { expiresIn: {} },
          { tokenType: "Bearer", expiresIn: "15m", refreshExpiresIn: "30d" },
        ];

        for (const payloadData of negAuthPayloads) {
          for (const placement of ["client", "obs", "sr"] as const) {
            const negRes = placeScenarioPayload(
              2,
              placement,
              payloadData,
              `REQ-R22-AUTH-NEG-${placement}`,
              "2026-12-13T10:11:40Z",
            );
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }
        }

        for (const placement of ["client", "obs", "sr"] as const) {
          const posLoginOnly = placeScenarioPayload(
            2,
            placement,
            loginPayload,
            `REQ-R22-AUTH-POS1-${placement}`,
            "2026-12-13T10:11:40Z",
          );
          expect(posLoginOnly.errors).toEqual([]);
          expect(posLoginOnly.unverifiedItems).toEqual([]);
          expect(posLoginOnly.passed).toBe(true);
          expect(posLoginOnly.liveAcceptanceEligible).toBe(true);
          expect(posLoginOnly.canAutoRecordAcceptance).toBe(false);

          const posWithTokenMeta = placeScenarioPayload(
            2,
            placement,
            {
              ...loginPayload,
              tokenType: "Bearer",
              expiresIn: "15m",
              refreshExpiresIn: "30d",
            },
            `REQ-R22-AUTH-POS2-${placement}`,
            "2026-12-13T10:11:40Z",
          );
          expect(posWithTokenMeta.errors).toEqual([]);
          expect(posWithTokenMeta.unverifiedItems).toEqual([]);
          expect(posWithTokenMeta.passed).toBe(true);
          expect(posWithTokenMeta.liveAcceptanceEligible).toBe(true);
          expect(posWithTokenMeta.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);
    });

    describe("Round-23 Codex review remediations", () => {
      it("1. detects and redacts connector-word registration codes, punctuation-terminated grouped codes, and multi-word space-separated sensitive labels across all 5 diagnostic surfaces while preserving redacted and multiline positives", () => {
        const leakCases = [
          {
            idx: 2,
            sample: "六位數註冊碼為 998877",
            leakedTokens: ["998877"],
          },
          {
            idx: 2,
            sample: "Six-digit registration code is 998877",
            leakedTokens: ["998877"],
          },
          {
            idx: 2,
            sample: "Six-digit registration code 998 877.",
            leakedTokens: ["998", "877"],
          },
          {
            idx: 4,
            sample: "Pickup contact name TEST FIRST",
            leakedTokens: ["TEST", "FIRST"],
          },
          {
            idx: 4,
            sample: "集合地點 TEST FIRST",
            leakedTokens: ["TEST", "FIRST"],
          },
        ] as const;

        for (const { idx, sample, leakedTokens } of leakCases) {
          const negClient = runRound9Case((b) => {
            b.scenarios[idx]!.observed_client =
              `${b.scenarios[idx]!.observed_client}\n${sample}`;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const negNote = runRound9Case(undefined, (attIdx, payload) => {
            if (attIdx !== idx) {
              return false;
            }
            payload.note = sample;
            return true;
          });
          expect(negNote.passed).toBe(false);
          expect(negNote.liveAcceptanceEligible).toBe(false);
          expect(negNote.canAutoRecordAcceptance).toBe(false);
          expect(negNote.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );

          const redactedText = redactDriverEvidenceText(sample);
          const redactedNoteJson = JSON.stringify(
            redactDriverEvidenceObject({ note: sample }),
          );
          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          const summary = formatEvaluationFailureSummary(declLeak);

          for (const tok of leakedTokens) {
            expect(redactedText).not.toContain(tok);
            expect(redactedNoteJson).not.toContain(tok);
            for (const err of declLeak.errors) {
              expect(err.message).not.toContain(tok);
            }
            for (const item of declLeak.unverifiedItems) {
              expect(item.message).not.toContain(tok);
            }
            expect(summary).not.toContain(tok);
          }
        }

        const safeCases = [
          {
            idx: 2,
            replace: true,
            sample:
              "Login and keyboard input completed\n六位數註冊碼為 [REDACTED]",
          },
          {
            idx: 2,
            replace: true,
            sample:
              "Login and keyboard input completed\nSix-digit registration code is [REDACTED].",
          },
          {
            idx: 4,
            replace: false,
            sample: "Pickup contact name [REDACTED] verified",
          },
          {
            idx: 4,
            replace: false,
            sample: "集合地點 [REDACTED]\nOrder accepted",
          },
        ] as const;

        for (const { idx, replace, sample } of safeCases) {
          expect(redactDriverEvidenceText(sample)).toBe(sample);
          const posRes = runRound9Case((b) => {
            b.scenarios[idx]!.observed_client = replace
              ? sample
              : `${b.scenarios[idx]!.observed_client}\n${sample}`;
          });
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);

      it("2. enforces terminal task statuses, null timestamps, driver ownership, and updatedAt chronology on manifest rows and attachment roots while preserving matching tasks and non-completed null completedAt", () => {
        const taskOnlyObs = JSON.stringify(
          toSnakeCaseApiEnvelope(
            makeRichOrderTask().task,
            "REQ-R23-TASK-01",
            "2026-12-13T10:13:40Z",
          ),
        );

        const mutations: Array<{
          targetIdx: number;
          apply: (target: Record<string, unknown>) => void;
        }> = [
          {
            targetIdx: 10,
            apply: (target) => {
              target.task = {
                taskId: "TASK-AND-001",
                orderId: "TEST-ORDER-AND-001",
                status: "cancelled",
              };
            },
          },
          {
            targetIdx: 10,
            apply: (target) => {
              target.task = {
                taskId: "TASK-AND-001",
                orderId: "TEST-ORDER-AND-001",
                status: "rejected",
              };
            },
          },
          {
            targetIdx: 6,
            apply: (target) => {
              target.task = {
                ...makeRichOrderTask().task,
                acceptedAt: null,
              };
            },
          },
          {
            targetIdx: 6,
            apply: (target) => {
              target.task = {
                ...makeRichOrderTask().task,
                completedAt: null,
              };
            },
          },
          {
            targetIdx: 6,
            apply: (target) => {
              target.task = {
                ...makeRichOrderTask().task,
                driverId: "TEST-DRIVER-02",
              };
            },
          },
          {
            targetIdx: 6,
            apply: (target) => {
              target.task = {
                ...makeRichOrderTask().task,
                updatedAt: "2026-12-13T10:13:29Z",
              };
            },
          },
        ];

        for (const { targetIdx, apply } of mutations) {
          const negRow = runRound9Case((b) => {
            b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
            apply(
              b.scenarios[targetIdx]! as unknown as Record<string, unknown>,
            );
          });
          expect(negRow.passed).toBe(false);
          expect(negRow.liveAcceptanceEligible).toBe(false);
          expect(negRow.canAutoRecordAcceptance).toBe(false);
          expect(negRow.errors.length).toBeGreaterThan(0);

          const negAtt = runRound9Case(
            (b) => {
              b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
            },
            (idx, payload) => {
              if (idx !== targetIdx) {
                return false;
              }
              apply(payload);
              return true;
            },
          );
          expect(negAtt.passed).toBe(false);
          expect(negAtt.liveAcceptanceEligible).toBe(false);
          expect(negAtt.canAutoRecordAcceptance).toBe(false);
          expect(negAtt.errors.length).toBeGreaterThan(0);
        }

        const matchingCompletedTask = {
          ...makeRichOrderTask().task,
          updatedAt: "2026-12-13T10:13:35Z",
        };
        const nonCompletedAcceptedTask = {
          taskId: "TASK-AND-001",
          orderId: "TEST-ORDER-AND-001",
          status: "accepted",
          acceptedAt: "2026-12-13T10:12:10Z",
          completedAt: null,
          driverId: "TEST-DRIVER-01",
        };

        const posRow = runRound9Case((b) => {
          b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
          (b.scenarios[6]! as unknown as Record<string, unknown>).task =
            matchingCompletedTask;
          (b.scenarios[4]! as unknown as Record<string, unknown>).task =
            nonCompletedAcceptedTask;
        });
        expect(posRow.errors).toEqual([]);
        expect(posRow.unverifiedItems).toEqual([]);
        expect(posRow.passed).toBe(true);
        expect(posRow.liveAcceptanceEligible).toBe(true);
        expect(posRow.canAutoRecordAcceptance).toBe(false);

        const posAtt = runRound9Case(
          (b) => {
            b.scenarios[6]!.observed_server_or_recipient = taskOnlyObs;
          },
          (idx, payload) => {
            if (idx === 6) {
              payload.task = matchingCompletedTask;
              return true;
            }
            if (idx === 4) {
              payload.task = nonCompletedAcceptedTask;
              return true;
            }
            return false;
          },
        );
        expect(posAtt.errors).toEqual([]);
        expect(posAtt.unverifiedItems).toEqual([]);
        expect(posAtt.passed).toBe(true);
        expect(posAtt.liveAcceptanceEligible).toBe(true);
        expect(posAtt.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("3. rejects explicit offlineAtTrigger=false and offline_at_trigger=false on SOS detail, manifest row root, and attachment root while preserving true", () => {
        for (const offlineKey of [
          "offlineAtTrigger",
          "offline_at_trigger",
        ] as const) {
          const negDetail = runRound9Case((b) => {
            (b.scenarios[18]!.sos_detail as unknown as Record<string, unknown>)[
              offlineKey
            ] = false;
          });
          expect(negDetail.passed).toBe(false);
          expect(negDetail.liveAcceptanceEligible).toBe(false);
          expect(negDetail.canAutoRecordAcceptance).toBe(false);
          expect(negDetail.errors.length).toBeGreaterThan(0);

          const negRowRoot = runRound9Case((b) => {
            (b.scenarios[18]! as unknown as Record<string, unknown>)[
              offlineKey
            ] = false;
          });
          expect(negRowRoot.passed).toBe(false);
          expect(negRowRoot.liveAcceptanceEligible).toBe(false);
          expect(negRowRoot.canAutoRecordAcceptance).toBe(false);
          expect(negRowRoot.errors.length).toBeGreaterThan(0);

          const negAttRoot = runRound9Case(undefined, (idx, payload) => {
            if (idx !== 18) {
              return false;
            }
            payload[offlineKey] = false;
            return true;
          });
          expect(negAttRoot.passed).toBe(false);
          expect(negAttRoot.liveAcceptanceEligible).toBe(false);
          expect(negAttRoot.canAutoRecordAcceptance).toBe(false);
          expect(negAttRoot.errors.length).toBeGreaterThan(0);

          const posAllTrue = runRound9Case(
            (b) => {
              (
                b.scenarios[18]!.sos_detail as unknown as Record<
                  string,
                  unknown
                >
              )[offlineKey] = true;
              (b.scenarios[18]! as unknown as Record<string, unknown>)[
                offlineKey
              ] = true;
            },
            (idx, payload) => {
              if (idx !== 18) {
                return false;
              }
              payload[offlineKey] = true;
              return true;
            },
          );
          expect(posAllTrue.errors).toEqual([]);
          expect(posAllTrue.unverifiedItems).toEqual([]);
          expect(posAllTrue.passed).toBe(true);
          expect(posAllTrue.liveAcceptanceEligible).toBe(true);
          expect(posAllTrue.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);

      it("4. rejects cross-platform deviceId on auth attachment server_readback and timestamp-only auth payloads across all 3 entries while preserving redacted loginPayload and historical revoked bindings", () => {
        const negSrCrossDevice = placeScenarioPayload(
          2,
          "sr",
          { ...loginPayload, deviceId: "driver-ios-01" },
          "REQ-R23-AUTH-SR-CROSS",
          "2026-12-13T10:11:40Z",
        );
        expect(negSrCrossDevice.passed).toBe(false);
        expect(negSrCrossDevice.liveAcceptanceEligible).toBe(false);
        expect(negSrCrossDevice.canAutoRecordAcceptance).toBe(false);
        expect(negSrCrossDevice.errors.length).toBeGreaterThan(0);

        const androidSwappedSrEnv = toSnakeCaseApiEnvelope(
          { ...loginPayload, deviceId: "driver-ios-01" },
          "REQ-R23-AUTH-SWAP-AND",
          "2026-12-13T10:11:40Z",
        );
        const iosSwappedSrEnv = toSnakeCaseApiEnvelope(
          {
            bindingId: "TEST-BIND-IOS-01",
            deviceId: "driver-android-01",
            driverId: "TEST-DRIVER-01",
            issuedAt: "2026-12-13T10:26:25Z",
          },
          "REQ-R23-AUTH-SWAP-IOS",
          "2026-12-13T10:26:40Z",
        );
        const negSwappedSr = runRound9Case(undefined, (idx, payload) => {
          if (idx === 2) {
            Object.assign(
              payload.server_readback as Record<string, unknown>,
              androidSwappedSrEnv,
            );
            return true;
          }
          if (idx === 3) {
            Object.assign(
              payload.server_readback as Record<string, unknown>,
              iosSwappedSrEnv,
            );
            return true;
          }
          return false;
        });
        expect(negSwappedSr.passed).toBe(false);
        expect(negSwappedSr.liveAcceptanceEligible).toBe(false);
        expect(negSwappedSr.canAutoRecordAcceptance).toBe(false);
        expect(negSwappedSr.errors.length).toBeGreaterThan(0);

        for (const placement of ["client", "obs", "sr"] as const) {
          const negIssuedAtOnly = placeScenarioPayload(
            2,
            placement,
            { issuedAt: loginPayload.issuedAt },
            `REQ-R23-AUTH-TSONLY-${placement}`,
            "2026-12-13T10:11:40Z",
          );
          expect(negIssuedAtOnly.passed).toBe(false);
          expect(negIssuedAtOnly.liveAcceptanceEligible).toBe(false);
          expect(negIssuedAtOnly.canAutoRecordAcceptance).toBe(false);
          expect(
            negIssuedAtOnly.errors.length +
              negIssuedAtOnly.unverifiedItems.filter(
                (u) => u.blocksLiveAcceptance,
              ).length,
          ).toBeGreaterThan(0);
        }

        const posLoginSr = placeScenarioPayload(
          2,
          "sr",
          loginPayload,
          "REQ-R23-AUTH-POS-SR",
          "2026-12-13T10:11:40Z",
        );
        expect(posLoginSr.errors).toEqual([]);
        expect(posLoginSr.unverifiedItems).toEqual([]);
        expect(posLoginSr.passed).toBe(true);
        expect(posLoginSr.liveAcceptanceEligible).toBe(true);
        expect(posLoginSr.canAutoRecordAcceptance).toBe(false);

        const posHistRevokedInSr = runRound9Case(undefined, (idx, payload) => {
          if (idx !== 20) {
            return false;
          }
          const sr = payload.server_readback as Record<string, unknown>;
          Object.assign(
            sr,
            toSnakeCaseApiEnvelope(
              {
                driverId: "TEST-DRIVER-01",
                items: [
                  {
                    bindingId: "TEST-BIND-AND-01",
                    deviceId: "driver-android-01",
                    status: "revoked",
                    issuedAt: "2026-12-13T10:11:25Z",
                    refreshedAt: "2026-12-13T10:20:25Z",
                    revokedAt: "2026-12-13T10:20:25Z",
                  },
                  {
                    bindingId: "TEST-BIND-IOS-HIST",
                    deviceId: "driver-ios-01",
                    status: "revoked",
                    issuedAt: "2026-12-13T09:40:00Z",
                    refreshedAt: "2026-12-13T09:50:00Z",
                    revokedAt: "2026-12-13T09:50:00Z",
                  },
                ],
                updatedAt: "2026-12-13T10:20:25Z",
              },
              "REQ-R23-HIST-CLEANUP-SR",
              "2026-12-13T10:20:30Z",
            ),
          );
          return true;
        });
        expect(posHistRevokedInSr.errors).toEqual([]);
        expect(posHistRevokedInSr.unverifiedItems).toEqual([]);
        expect(posHistRevokedInSr.passed).toBe(true);
        expect(posHistRevokedInSr.liveAcceptanceEligible).toBe(true);
        expect(posHistRevokedInSr.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("5. rejects same-scenario cross-side observation copying while preserving legitimate cross-scenario same-order structured readbacks", () => {
        const negSosCopy = runRound9Case((b) => {
          b.scenarios[18]!.observed_server_or_recipient =
            b.scenarios[18]!.observed_client;
        });
        expect(negSosCopy.passed).toBe(false);
        expect(negSosCopy.liveAcceptanceEligible).toBe(false);
        expect(negSosCopy.canAutoRecordAcceptance).toBe(false);
        expect(
          negSosCopy.errors.length +
            negSosCopy.unverifiedItems.filter((u) => u.blocksLiveAcceptance)
              .length,
        ).toBeGreaterThan(0);

        const negPushCopy = runRound9Case((b) => {
          b.scenarios[16]!.observed_client =
            b.scenarios[16]!.observed_server_or_recipient;
        });
        expect(negPushCopy.passed).toBe(false);
        expect(negPushCopy.liveAcceptanceEligible).toBe(false);
        expect(negPushCopy.canAutoRecordAcceptance).toBe(false);
        expect(
          negPushCopy.errors.length +
            negPushCopy.unverifiedItems.filter((u) => u.blocksLiveAcceptance)
              .length,
        ).toBeGreaterThan(0);

        const negAllObsFromClient = runRound9Case((b) => {
          for (const s of b.scenarios) {
            s.observed_server_or_recipient = s.observed_client;
          }
        });
        expect(negAllObsFromClient.passed).toBe(false);
        expect(negAllObsFromClient.liveAcceptanceEligible).toBe(false);
        expect(negAllObsFromClient.canAutoRecordAcceptance).toBe(false);
        expect(negAllObsFromClient.errors.length).toBeGreaterThan(0);

        const negAllClientFromObs = runRound9Case((b) => {
          for (const s of b.scenarios) {
            s.observed_client = s.observed_server_or_recipient;
          }
        });
        expect(negAllClientFromObs.passed).toBe(false);
        expect(negAllClientFromObs.liveAcceptanceEligible).toBe(false);
        expect(negAllClientFromObs.canAutoRecordAcceptance).toBe(false);
        expect(negAllClientFromObs.errors.length).toBeGreaterThan(0);

        const sharedOrderObs = JSON.stringify(makeRichOrderTask());
        const posSameOrderReread = runRound9Case((b) => {
          b.scenarios[8]!.observed_server_or_recipient = sharedOrderObs;
          b.scenarios[10]!.observed_server_or_recipient = sharedOrderObs;
        });
        expect(posSameOrderReread.errors).toEqual([]);
        expect(posSameOrderReread.unverifiedItems).toEqual([]);
        expect(posSameOrderReread.passed).toBe(true);
        expect(posSameOrderReread.liveAcceptanceEligible).toBe(true);
        expect(posSameOrderReread.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("6. rejects reusing backendVersionReadback readbackRef (exact or UUID case-variant) in attachment server_readback.receipt_id at a distinct timestamp while preserving distinct refs and same-timestamp version readback sharing", () => {
        const versionUuid = "f7b32bee-aafa-443f-aca9-afb462cc32bc";
        const setupVersionUuid = (b: DriverLiveEvidenceBundleInput) => {
          b.versionBinding.backendVersionReadback = {
            ...b.versionBinding.backendVersionReadback!,
            source: "cloud_run_api_readback",
            readbackRef: versionUuid,
          };
        };

        for (const reusedReceiptId of [
          versionUuid,
          versionUuid.toUpperCase(),
        ]) {
          const negReuse = runRound9Case(setupVersionUuid, (idx, payload) => {
            if (idx !== 18) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            sr.receipt_id = reusedReceiptId;
            return true;
          });
          expect(negReuse.passed).toBe(false);
          expect(negReuse.liveAcceptanceEligible).toBe(false);
          expect(negReuse.canAutoRecordAcceptance).toBe(false);
          expect(negReuse.errors.length).toBeGreaterThan(0);
        }

        const posDistinctReceipt = runRound9Case(
          setupVersionUuid,
          (idx, payload) => {
            if (idx !== 18) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            sr.receipt_id = "f7b32bee-aafa-443f-aca9-afb462cc32bd";
            return true;
          },
        );
        expect(posDistinctReceipt.errors).toEqual([]);
        expect(posDistinctReceipt.unverifiedItems).toEqual([]);
        expect(posDistinctReceipt.passed).toBe(true);
        expect(posDistinctReceipt.liveAcceptanceEligible).toBe(true);
        expect(posDistinctReceipt.canAutoRecordAcceptance).toBe(false);

        const posSameTsVersionShared = runRound9Case((b) => {
          setupVersionUuid(b);
          b.versionBinding.platformObservedAtUtc = {
            ANDROID: "2026-12-13T10:05:00Z",
            IOS: "2026-12-13T10:05:00Z",
          };
          const vbAny = b.versionBinding as unknown as Record<string, unknown>;
          vbAny.platformBackendVersionReadbacks = {
            ANDROID: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:05:00Z",
              readbackRef: versionUuid,
            },
            IOS: {
              ...b.versionBinding.backendVersionReadback!,
              observedAtUtc: "2026-12-13T10:05:00Z",
              readbackRef: versionUuid,
            },
          };
        });
        expect(posSameTsVersionShared.errors).toEqual([]);
        expect(posSameTsVersionShared.unverifiedItems).toEqual([]);
        expect(posSameTsVersionShared.passed).toBe(true);
        expect(posSameTsVersionShared.liveAcceptanceEligible).toBe(true);
        expect(posSameTsVersionShared.canAutoRecordAcceptance).toBe(false);
      }, 30_000);
    });

    describe("Round-24 Codex review remediations", () => {
      it("1. detects and redacts colon/newline connectors, grouped codes before CJK prose, and mixed-quote multi-word labels across all 5 diagnostic surfaces while preserving [REDACTED] positives", () => {
        const leakCases = [
          {
            idx: 2,
            sample: "Six-digit registration code is: 998877",
            leakedTokens: ["998877"],
          },
          {
            idx: 2,
            sample: "六位數註冊碼為\n998877",
            leakedTokens: ["998877"],
          },
          {
            idx: 2,
            sample: "Six-digit registration code is:\n998877",
            leakedTokens: ["998877"],
          },
          {
            idx: 4,
            sample: "Pickup contact name is: TEST FIRST",
            leakedTokens: ["TEST", "FIRST"],
          },
          {
            idx: 2,
            sample: "Six-digit registration code 998 877已輸入",
            leakedTokens: ["998", "877"],
          },
          {
            idx: 4,
            sample: "Pickup contact name 'TEST' FIRST",
            leakedTokens: ["TEST", "FIRST"],
          },
          {
            idx: 4,
            sample: "Pickup contact name TEST 'FIRST'",
            leakedTokens: ["TEST", "FIRST"],
          },
        ] as const;

        for (const { idx, sample, leakedTokens } of leakCases) {
          const negClient = runRound9Case((b) => {
            b.scenarios[idx]!.observed_client =
              `${b.scenarios[idx]!.observed_client}\n${sample}`;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const negNote = runRound9Case(undefined, (attIdx, payload) => {
            if (attIdx !== idx) {
              return false;
            }
            payload.note = sample;
            return true;
          });
          expect(negNote.passed).toBe(false);
          expect(negNote.liveAcceptanceEligible).toBe(false);
          expect(negNote.canAutoRecordAcceptance).toBe(false);
          expect(negNote.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );

          const redactedText = redactDriverEvidenceText(sample);
          const redactedNoteJson = JSON.stringify(
            redactDriverEvidenceObject({ note: sample }),
          );
          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          const summary = formatEvaluationFailureSummary(declLeak);

          for (const tok of leakedTokens) {
            expect(redactedText).not.toContain(tok);
            expect(redactedNoteJson).not.toContain(tok);
            for (const err of declLeak.errors) {
              expect(err.message).not.toContain(tok);
            }
            for (const item of declLeak.unverifiedItems) {
              expect(item.message).not.toContain(tok);
            }
            expect(summary).not.toContain(tok);
          }
        }

        const safeCases = [
          {
            idx: 2,
            sample: "Six-digit registration code is: [REDACTED]",
          },
          {
            idx: 2,
            sample: "六位數註冊碼為\n[REDACTED]",
          },
          {
            idx: 4,
            sample: "Pickup contact name is: [REDACTED]",
          },
          {
            idx: 2,
            sample: "Six-digit registration code [REDACTED]已輸入",
          },
          {
            idx: 4,
            sample: "Pickup contact name '[REDACTED]' verified",
          },
        ] as const;

        for (const { idx, sample } of safeCases) {
          const posClient = runRound9Case((b) => {
            b.scenarios[idx]!.observed_client =
              `${b.scenarios[idx]!.observed_client}\n${sample}`;
          });
          expect(posClient.errors).toEqual([]);
          expect(posClient.unverifiedItems).toEqual([]);
          expect(posClient.passed).toBe(true);
          expect(posClient.liveAcceptanceEligible).toBe(true);
          expect(posClient.canAutoRecordAcceptance).toBe(false);

          const posNote = runRound9Case(undefined, (attIdx, payload) => {
            if (attIdx !== idx) {
              return false;
            }
            payload.note = sample;
            return true;
          });
          expect(posNote.errors).toEqual([]);
          expect(posNote.unverifiedItems).toEqual([]);
          expect(posNote.passed).toBe(true);
          expect(posNote.liveAcceptanceEligible).toBe(true);
          expect(posNote.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);

      it("2. rejects same-scenario JSON observation copies between client and server/recipient and server-only push delivery copied as client observation while keeping cross-scenario same-order re-reads", () => {
        const pushObsEnvStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              pushEventId: "PUSH-ANDROID-001",
              status: "delivered",
              deliveredAt: "2026-12-13T10:18:05Z",
            },
            "REQ-R24-PUSH-OBS",
            "2026-12-13T10:18:40Z",
          ),
        );
        const pushCliReceivedEnvStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              pushEventId: "PUSH-ANDROID-001",
              status: "received",
              receivedAt: "2026-12-13T10:18:10Z",
            },
            "REQ-R24-PUSH-CLI",
            "2026-12-13T10:18:15Z",
          ),
        );
        const posPushDistinct = runRound9Case((b) => {
          b.scenarios[16]!.observed_server_or_recipient = pushObsEnvStr;
          b.scenarios[16]!.observed_client = pushCliReceivedEnvStr;
        });
        expect(posPushDistinct.errors).toEqual([]);
        expect(posPushDistinct.unverifiedItems).toEqual([]);
        expect(posPushDistinct.passed).toBe(true);
        expect(posPushDistinct.liveAcceptanceEligible).toBe(true);
        expect(posPushDistinct.canAutoRecordAcceptance).toBe(false);

        const negPushCopy = runRound9Case((b) => {
          b.scenarios[16]!.observed_server_or_recipient = pushObsEnvStr;
          b.scenarios[16]!.observed_client = pushObsEnvStr;
        });
        expect(negPushCopy.passed).toBe(false);
        expect(negPushCopy.liveAcceptanceEligible).toBe(false);
        expect(negPushCopy.canAutoRecordAcceptance).toBe(false);
        expect(negPushCopy.errors.map((e) => e.code)).toContain(
          "REUSED_SCENARIO_OBSERVATION",
        );

        const negPushServerOnlyClient = runRound9Case((b) => {
          b.scenarios[16]!.observed_server_or_recipient = pushObsEnvStr;
          b.scenarios[16]!.observed_client = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                pushEventId: "PUSH-ANDROID-001",
                status: "delivered",
                deliveredAt: "2026-12-13T10:18:05Z",
              },
              "REQ-R24-PUSH-CLI-ONLY",
              "2026-12-13T10:18:15Z",
            ),
          );
        });
        expect(negPushServerOnlyClient.passed).toBe(false);
        expect(negPushServerOnlyClient.liveAcceptanceEligible).toBe(false);
        expect(negPushServerOnlyClient.canAutoRecordAcceptance).toBe(false);
        expect(negPushServerOnlyClient.errors.length).toBeGreaterThan(0);

        const sosObsEnvStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            makeReconciledOpsSos(),
            "REQ-R24-SOS-OBS",
            "2026-12-13T10:19:41Z",
          ),
        );
        const negSosCopy = runRound9Case((b) => {
          b.scenarios[18]!.observed_server_or_recipient = sosObsEnvStr;
          b.scenarios[18]!.observed_client = sosObsEnvStr;
        });
        expect(negSosCopy.passed).toBe(false);
        expect(negSosCopy.liveAcceptanceEligible).toBe(false);
        expect(negSosCopy.canAutoRecordAcceptance).toBe(false);
        expect(negSosCopy.errors.map((e) => e.code)).toContain(
          "REUSED_SCENARIO_OBSERVATION",
        );

        const authObsEnvStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            loginPayload,
            "REQ-R24-AUTH-OBS",
            "2026-12-13T10:11:40Z",
          ),
        );
        const negAuthCopy = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
          b.scenarios[2]!.observed_client = authObsEnvStr;
        });
        expect(negAuthCopy.passed).toBe(false);
        expect(negAuthCopy.liveAcceptanceEligible).toBe(false);
        expect(negAuthCopy.canAutoRecordAcceptance).toBe(false);
        expect(negAuthCopy.errors.map((e) => e.code)).toContain(
          "REUSED_SCENARIO_OBSERVATION",
        );

        const posCrossScenarioOrderReread = runRound9Case((b) => {
          const orderObs8 = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeRichOrderTask(),
              "REQ-R24-ORD-8",
              "2026-12-13T10:14:30Z",
            ),
          );
          const orderObs10 = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeRichOrderTask(),
              "REQ-R24-ORD-10",
              "2026-12-13T10:15:30Z",
            ),
          );
          b.scenarios[8]!.observed_server_or_recipient = orderObs8;
          b.scenarios[10]!.observed_server_or_recipient = orderObs10;
        });
        expect(posCrossScenarioOrderReread.errors).toEqual([]);
        expect(posCrossScenarioOrderReread.unverifiedItems).toEqual([]);
        expect(posCrossScenarioOrderReread.passed).toBe(true);
        expect(posCrossScenarioOrderReread.liveAcceptanceEligible).toBe(true);
        expect(posCrossScenarioOrderReread.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("3. enforces platform/status/correlation across scenario row roots, attachment roots, sibling deviceBinding, and nested sr.session while preserving active/null and historical revoked bindings", () => {
        const authObsEnvStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            loginPayload,
            "REQ-R24-LOGIN-OBS",
            "2026-12-13T10:11:40Z",
          ),
        );

        const negRowSpreadCrossPlat = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
          Object.assign(b.scenarios[2]!, {
            ...loginPayload,
            deviceId: "driver-ios-01",
          });
        });
        expect(negRowSpreadCrossPlat.passed).toBe(false);
        expect(negRowSpreadCrossPlat.liveAcceptanceEligible).toBe(false);
        expect(negRowSpreadCrossPlat.canAutoRecordAcceptance).toBe(false);
        expect(negRowSpreadCrossPlat.errors.length).toBeGreaterThan(0);

        const negAttRootCrossPlat = runRound9Case(
          (b) => {
            b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
          },
          (idx, payload) => {
            if (idx !== 2) {
              return false;
            }
            Object.assign(payload, {
              ...loginPayload,
              deviceId: "driver-ios-01",
            });
            return true;
          },
        );
        expect(negAttRootCrossPlat.passed).toBe(false);
        expect(negAttRootCrossPlat.liveAcceptanceEligible).toBe(false);
        expect(negAttRootCrossPlat.canAutoRecordAcceptance).toBe(false);
        expect(negAttRootCrossPlat.errors.length).toBeGreaterThan(0);

        const posRowSpreadOwn = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
          Object.assign(b.scenarios[2]!, loginPayload);
        });
        expect(posRowSpreadOwn.errors).toEqual([]);
        expect(posRowSpreadOwn.passed).toBe(true);
        expect(posRowSpreadOwn.liveAcceptanceEligible).toBe(true);

        const posAttRootSpreadOwn = runRound9Case(
          (b) => {
            b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
          },
          (idx, payload) => {
            if (idx !== 2) {
              return false;
            }
            Object.assign(payload, loginPayload);
            return true;
          },
        );
        expect(posAttRootSpreadOwn.errors).toEqual([]);
        expect(posAttRootSpreadOwn.passed).toBe(true);
        expect(posAttRootSpreadOwn.liveAcceptanceEligible).toBe(true);

        for (const placement of ["client", "obs", "sr"] as const) {
          const negSiblingRevoked = placeScenarioPayload(
            2,
            placement,
            {
              session: loginPayload,
              deviceBinding: {
                ...loginPayload,
                status: "revoked",
                revokedAt: "2026-12-13T10:11:33Z",
              },
            },
            `REQ-R24-SIB-REV-${placement}`,
            "2026-12-13T10:11:40Z",
          );
          expect(negSiblingRevoked.passed).toBe(false);
          expect(negSiblingRevoked.liveAcceptanceEligible).toBe(false);
          expect(negSiblingRevoked.canAutoRecordAcceptance).toBe(false);
          expect(negSiblingRevoked.errors.length).toBeGreaterThan(0);

          const posSiblingActive = placeScenarioPayload(
            2,
            placement,
            {
              session: loginPayload,
              deviceBinding: {
                ...loginPayload,
                status: "active",
                revokedAt: null,
              },
            },
            `REQ-R24-SIB-ACT-${placement}`,
            "2026-12-13T10:11:40Z",
          );
          expect(posSiblingActive.errors).toEqual([]);
          expect(posSiblingActive.unverifiedItems).toEqual([]);
          expect(posSiblingActive.passed).toBe(true);
          expect(posSiblingActive.liveAcceptanceEligible).toBe(true);
          expect(posSiblingActive.canAutoRecordAcceptance).toBe(false);
        }

        const negSrSessionIssuedOnly = runRound9Case(
          (b) => {
            b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
          },
          (idx, payload) => {
            if (idx !== 2) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            sr.session = { issuedAt: loginPayload.issuedAt };
            return true;
          },
        );
        expect(negSrSessionIssuedOnly.passed).toBe(false);
        expect(negSrSessionIssuedOnly.liveAcceptanceEligible).toBe(false);
        expect(negSrSessionIssuedOnly.canAutoRecordAcceptance).toBe(false);
        expect(
          negSrSessionIssuedOnly.unverifiedItems.map((u) => u.code),
        ).toContain("AUTH_SESSION_CORRELATION_UNVERIFIED");

        const posHistoricalRevoked = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
          b.scenarios[3]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                bindingId: "TEST-BIND-IOS-01",
                deviceId: "driver-ios-01",
                driverId: "TEST-DRIVER-01",
                issuedAt: "2026-12-13T10:26:25Z",
              },
              "REQ-R24-IOS-AUTH",
              "2026-12-13T10:26:40Z",
            ),
          );
          b.scenarios[21]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                driverId: "TEST-DRIVER-01",
                deviceBindings: [
                  {
                    bindingId: "TEST-BIND-IOS-01",
                    deviceId: "driver-ios-01",
                    deviceLabel: null,
                    status: "revoked",
                    issuedAt: "2026-12-13T10:26:25Z",
                    refreshedAt: "2026-12-13T10:35:25Z",
                    revokedAt: "2026-12-13T10:35:25Z",
                  },
                  {
                    bindingId: loginPayload.bindingId,
                    deviceId: loginPayload.deviceId,
                    deviceLabel: null,
                    status: "revoked",
                    issuedAt: loginPayload.issuedAt,
                    refreshedAt: "2026-12-13T10:20:25Z",
                    revokedAt: "2026-12-13T10:20:25Z",
                  },
                ],
                updatedAt: "2026-12-13T10:35:25Z",
              },
              "REQ-R24-IOS-PROF",
              "2026-12-13T10:35:30Z",
            ),
          );
        });
        expect(posHistoricalRevoked.errors).toEqual([]);
        expect(posHistoricalRevoked.passed).toBe(true);
        expect(posHistoricalRevoked.liveAcceptanceEligible).toBe(true);
      }, 30_000);

      it("4. separates binding issuedAt from session issuedAt so bindings issued at or before session issuance pass while later binding issuedAt fails", () => {
        const runBindingTimeCase = (bindingIssuedAt: string) =>
          runRound9Case((b) => {
            b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                loginPayload,
                "REQ-R24-BIND-AUTH",
                "2026-12-13T10:11:40Z",
              ),
            );
            b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  driverId: loginPayload.driverId,
                  deviceBindings: [
                    {
                      bindingId: loginPayload.bindingId,
                      deviceId: loginPayload.deviceId,
                      deviceLabel: null,
                      status: "revoked",
                      issuedAt: bindingIssuedAt,
                      refreshedAt: "2026-12-13T10:20:25Z",
                      revokedAt: "2026-12-13T10:20:25Z",
                    },
                  ],
                  updatedAt: "2026-12-13T10:20:25Z",
                },
                "REQ-R24-BIND-PROF",
                "2026-12-13T10:20:30Z",
              ),
            );
          });

        const posEqualIssuedAt = runBindingTimeCase("2026-12-13T10:11:25Z");
        expect(posEqualIssuedAt.errors).toEqual([]);
        expect(posEqualIssuedAt.unverifiedItems).toEqual([]);
        expect(posEqualIssuedAt.passed).toBe(true);
        expect(posEqualIssuedAt.liveAcceptanceEligible).toBe(true);
        expect(posEqualIssuedAt.canAutoRecordAcceptance).toBe(false);

        const posPriorBindingIssuedAt = runBindingTimeCase(
          "2026-12-13T10:11:24.999Z",
        );
        expect(posPriorBindingIssuedAt.errors).toEqual([]);
        expect(posPriorBindingIssuedAt.unverifiedItems).toEqual([]);
        expect(posPriorBindingIssuedAt.passed).toBe(true);
        expect(posPriorBindingIssuedAt.liveAcceptanceEligible).toBe(true);
        expect(posPriorBindingIssuedAt.canAutoRecordAcceptance).toBe(false);

        const negLaterBindingIssuedAt = runBindingTimeCase(
          "2026-12-13T10:11:25.001Z",
        );
        expect(negLaterBindingIssuedAt.passed).toBe(false);
        expect(negLaterBindingIssuedAt.liveAcceptanceEligible).toBe(false);
        expect(negLaterBindingIssuedAt.canAutoRecordAcceptance).toBe(false);
        expect(negLaterBindingIssuedAt.errors.length).toBeGreaterThan(0);

        const negConflictingBindingIssuedAt = runRound9Case(
          (b) => {
            b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                loginPayload,
                "REQ-R24-BIND-CONF-AUTH",
                "2026-12-13T10:11:40Z",
              ),
            );
            b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  driverId: loginPayload.driverId,
                  deviceBindings: [
                    {
                      bindingId: loginPayload.bindingId,
                      deviceId: loginPayload.deviceId,
                      deviceLabel: null,
                      status: "revoked",
                      issuedAt: "2026-12-13T10:11:24.999Z",
                      refreshedAt: "2026-12-13T10:20:25Z",
                      revokedAt: "2026-12-13T10:20:25Z",
                    },
                  ],
                  updatedAt: "2026-12-13T10:20:25Z",
                },
                "REQ-R24-BIND-CONF-PROF",
                "2026-12-13T10:20:30Z",
              ),
            );
          },
          (idx, payload) => {
            if (idx !== 20) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(
              sr,
              toSnakeCaseApiEnvelope(
                {
                  driverId: loginPayload.driverId,
                  deviceBindings: [
                    {
                      bindingId: loginPayload.bindingId,
                      deviceId: loginPayload.deviceId,
                      deviceLabel: null,
                      status: "revoked",
                      issuedAt: "2026-12-13T10:11:24.500Z",
                      refreshedAt: "2026-12-13T10:20:25Z",
                      revokedAt: "2026-12-13T10:20:25Z",
                    },
                  ],
                  updatedAt: "2026-12-13T10:20:25Z",
                },
                "REQ-R24-BIND-CONF-SR",
                "2026-12-13T10:20:35Z",
              ),
            );
            return true;
          },
        );
        expect(negConflictingBindingIssuedAt.passed).toBe(false);
        expect(negConflictingBindingIssuedAt.liveAcceptanceEligible).toBe(
          false,
        );
        expect(negConflictingBindingIssuedAt.canAutoRecordAcceptance).toBe(
          false,
        );
        expect(
          negConflictingBindingIssuedAt.errors.map((e) => e.code),
        ).toContain("INCONSISTENT_DEVICE_BINDING_OWNERSHIP");
      }, 30_000);

      it("5. evaluates null completedAt against observation timestamp and enforces explicit trip chronology (departedAt, arrivedPickupAt, startedAt)", () => {
        const runNullCompletedCase = (clientMetaTs: string) =>
          runRound9Case((b) => {
            b.scenarios[10]!.observed_client = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  ...taskEnvelopePayload,
                  status: "on_trip",
                  completedAt: null,
                },
                "REQ-R24-ORD-CLI",
                clientMetaTs,
              ),
            );
            b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  ...makeRichOrderTask().task,
                  completedAt: "2026-12-13T10:15:30Z",
                },
                "REQ-R24-ORD-OBS",
                "2026-12-13T10:15:40Z",
              ),
            );
          });

        const posNullBeforeCompletion = runNullCompletedCase(
          "2026-12-13T10:15:10Z",
        );
        expect(posNullBeforeCompletion.errors).toEqual([]);
        expect(posNullBeforeCompletion.unverifiedItems).toEqual([]);
        expect(posNullBeforeCompletion.passed).toBe(true);
        expect(posNullBeforeCompletion.liveAcceptanceEligible).toBe(true);
        expect(posNullBeforeCompletion.canAutoRecordAcceptance).toBe(false);

        const negNullAfterCompletion = runNullCompletedCase(
          "2026-12-13T10:15:35Z",
        );
        expect(negNullAfterCompletion.passed).toBe(false);
        expect(negNullAfterCompletion.liveAcceptanceEligible).toBe(false);
        expect(negNullAfterCompletion.canAutoRecordAcceptance).toBe(false);
        expect(negNullAfterCompletion.errors.map((e) => e.code)).toContain(
          "INVALID_TASK_COMPLETED_AT",
        );

        const validMilestones = {
          departedAt: "2026-12-13T10:12:21Z",
          arrivedPickupAt: "2026-12-13T10:12:36Z",
          startedAt: "2026-12-13T10:12:44Z",
        };
        for (const placement of ["obs", "sr"] as const) {
          const posMilestones = placeScenarioPayload(
            6,
            placement,
            {
              ...makeRichOrderTask().task,
              ...validMilestones,
            },
            `REQ-R24-TRIP-POS-${placement}`,
            "2026-12-13T10:13:40Z",
          );
          expect(posMilestones.errors).toEqual([]);
          expect(posMilestones.unverifiedItems).toEqual([]);
          expect(posMilestones.passed).toBe(true);
          expect(posMilestones.liveAcceptanceEligible).toBe(true);
          expect(posMilestones.canAutoRecordAcceptance).toBe(false);

          for (const badOverride of [
            { startedAt: "2026-12-13T10:13:36Z" },
            { startedAt: "2026-12-13T10:12:31Z" },
            { arrivedPickupAt: "2026-12-13T10:14:03Z" },
            { departedAt: "2026-12-13T10:11:59Z" },
          ]) {
            const negMilestone = placeScenarioPayload(
              6,
              placement,
              {
                ...makeRichOrderTask().task,
                ...validMilestones,
                ...badOverride,
              },
              `REQ-R24-TRIP-NEG-${placement}`,
              "2026-12-13T10:13:40Z",
            );
            expect(negMilestone.passed).toBe(false);
            expect(negMilestone.liveAcceptanceEligible).toBe(false);
            expect(negMilestone.canAutoRecordAcceptance).toBe(false);
            expect(negMilestone.errors.length).toBeGreaterThan(0);
          }
        }
      }, 30_000);

      it("6. rejects rawContainer.event offlineAtTrigger=false and conflicting SOS orderId/taskId/vehicleId while allowing consistent or orderless SOS events", () => {
        const makeSosWithOffline = (offlineAtTrigger: boolean) => {
          const s = makeReconciledOpsSos();
          s.event.offlineAtTrigger = offlineAtTrigger;
          return s;
        };

        const negRowEventOfflineFalse = runRound9Case((b) => {
          Object.assign(b.scenarios[18]!, makeSosWithOffline(false));
        });
        expect(negRowEventOfflineFalse.passed).toBe(false);
        expect(negRowEventOfflineFalse.liveAcceptanceEligible).toBe(false);
        expect(negRowEventOfflineFalse.canAutoRecordAcceptance).toBe(false);
        expect(negRowEventOfflineFalse.errors.length).toBeGreaterThan(0);

        const negAttRootEventOfflineFalse = runRound9Case(
          undefined,
          (idx, payload) => {
            if (idx !== 18) {
              return false;
            }
            Object.assign(payload, makeSosWithOffline(false));
            return true;
          },
        );
        expect(negAttRootEventOfflineFalse.passed).toBe(false);
        expect(negAttRootEventOfflineFalse.liveAcceptanceEligible).toBe(false);
        expect(negAttRootEventOfflineFalse.canAutoRecordAcceptance).toBe(false);
        expect(negAttRootEventOfflineFalse.errors.length).toBeGreaterThan(0);

        const posRowEventOfflineTrue = runRound9Case((b) => {
          Object.assign(b.scenarios[18]!, makeSosWithOffline(true));
        });
        expect(posRowEventOfflineTrue.errors).toEqual([]);
        expect(posRowEventOfflineTrue.passed).toBe(true);
        expect(posRowEventOfflineTrue.liveAcceptanceEligible).toBe(true);

        const posAttRootEventOfflineTrue = runRound9Case(
          undefined,
          (idx, payload) => {
            if (idx !== 18) {
              return false;
            }
            Object.assign(payload, makeSosWithOffline(true));
            return true;
          },
        );
        expect(posAttRootEventOfflineTrue.errors).toEqual([]);
        expect(posAttRootEventOfflineTrue.passed).toBe(true);
        expect(posAttRootEventOfflineTrue.liveAcceptanceEligible).toBe(true);

        const makeLinkedSos = (
          orderId: string | null,
          taskId: string | null,
          vehicleId: string | null,
        ) => {
          const s = makeReconciledOpsSos();
          s.event.orderId = orderId;
          s.event.taskId = taskId;
          s.event.vehicleId = vehicleId;
          return s;
        };

        const linkedSos = makeLinkedSos(
          taskEnvelopePayload.orderId,
          taskEnvelopePayload.taskId,
          "TEST-VEHICLE-01",
        );
        const posLinkedSos = runRound9Case(
          (b) => {
            b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                linkedSos,
                "REQ-R24-SOS-LINK-OBS",
                "2026-12-13T10:19:41Z",
              ),
            );
          },
          (idx, payload) => {
            if (idx !== 18) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(
              sr,
              toSnakeCaseApiEnvelope(
                linkedSos,
                "REQ-R24-SOS-LINK-SR",
                "2026-12-13T10:19:44Z",
              ),
            );
            return true;
          },
        );
        expect(posLinkedSos.errors).toEqual([]);
        expect(posLinkedSos.unverifiedItems).toEqual([]);
        expect(posLinkedSos.passed).toBe(true);
        expect(posLinkedSos.liveAcceptanceEligible).toBe(true);
        expect(posLinkedSos.canAutoRecordAcceptance).toBe(false);

        const orderlessSos = makeLinkedSos(null, null, "TEST-VEHICLE-01");
        const posOrderlessSos = runRound9Case(
          (b) => {
            b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                orderlessSos,
                "REQ-R24-SOS-NOLINK-OBS",
                "2026-12-13T10:19:41Z",
              ),
            );
          },
          (idx, payload) => {
            if (idx !== 18) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(
              sr,
              toSnakeCaseApiEnvelope(
                orderlessSos,
                "REQ-R24-SOS-NOLINK-SR",
                "2026-12-13T10:19:44Z",
              ),
            );
            return true;
          },
        );
        expect(posOrderlessSos.errors).toEqual([]);
        expect(posOrderlessSos.unverifiedItems).toEqual([]);
        expect(posOrderlessSos.passed).toBe(true);
        expect(posOrderlessSos.liveAcceptanceEligible).toBe(true);
        expect(posOrderlessSos.canAutoRecordAcceptance).toBe(false);

        for (const conflictKey of [
          "order_id",
          "task_id",
          "vehicle_id",
        ] as const) {
          const negLinkConflict = runRound9Case(
            (b) => {
              b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  linkedSos,
                  "REQ-R24-SOS-CONF-OBS",
                  "2026-12-13T10:19:41Z",
                ),
              );
            },
            (idx, payload) => {
              if (idx !== 18) {
                return false;
              }
              const sr = payload.server_readback as Record<string, unknown>;
              const srEnv = toSnakeCaseApiEnvelope(
                linkedSos,
                "REQ-R24-SOS-CONF-SR",
                "2026-12-13T10:19:44Z",
              );
              const srData = srEnv.data as Record<string, unknown>;
              const srEvent = srData.event as Record<string, unknown>;
              srEvent[conflictKey] = "TEST-OTHER-002";
              Object.assign(sr, srEnv);
              return true;
            },
          );
          expect(negLinkConflict.passed).toBe(false);
          expect(negLinkConflict.liveAcceptanceEligible).toBe(false);
          expect(negLinkConflict.canAutoRecordAcceptance).toBe(false);
          expect(negLinkConflict.errors.map((e) => e.code)).toContain(
            "SOS_EVENT_CORRELATION_CONFLICT",
          );
        }
      }, 30_000);
    });

    describe("Round-25 Codex review remediations", () => {
      const toCamelApiEnvelope = (
        data: unknown,
        requestId: string,
        timestamp: string,
      ): Record<string, unknown> => ({
        data,
        meta: {
          requestId,
          timestamp,
        },
      });

      it("1. detects and redacts location bookingQualification rawText/raw_text leaks across client/obs/sr/attachment-root while preserving [REDACTED] positives", () => {
        const makeLocationLeakPayload = (
          locKey: "pickup" | "dropoff",
          rawText: string,
        ) => ({
          ...taskEnvelopePayload,
          bookingQualification: {
            [locKey]: {
              rawText,
              address: "[REDACTED]",
            },
          },
        });

        for (const locKey of ["pickup", "dropoff"] as const) {
          const leakObj = makeLocationLeakPayload(
            locKey,
            "TEST-ADDRESS-AND-01",
          );
          for (const placement of ["client", "obs", "sr"] as const) {
            const negEnv = placeScenarioPayload(
              4,
              placement,
              leakObj,
              `REQ-R25-LOC-${locKey}-${placement}`,
              "2026-12-13T10:12:30Z",
            );
            expect(negEnv.passed).toBe(false);
            expect(negEnv.liveAcceptanceEligible).toBe(false);
            expect(negEnv.canAutoRecordAcceptance).toBe(false);
            expect(negEnv.errors.map((e) => e.code)).toContain(
              "SENSITIVE_DATA_LEAK",
            );
            expect(negEnv.sensitiveLeaks.length).toBeGreaterThan(0);
          }

          const negCamelClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = JSON.stringify(
              toCamelApiEnvelope(
                leakObj,
                `REQ-R25-LOC-CAMEL-${locKey}`,
                "2026-12-13T10:12:30Z",
              ),
            );
          });
          expect(negCamelClient.passed).toBe(false);
          expect(negCamelClient.liveAcceptanceEligible).toBe(false);
          expect(negCamelClient.canAutoRecordAcceptance).toBe(false);
          expect(negCamelClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );

          const negAttRoot = runRound9Case(undefined, (idx, payload) => {
            if (idx !== 4) {
              return false;
            }
            Object.assign(payload, leakObj);
            return true;
          });
          expect(negAttRoot.passed).toBe(false);
          expect(negAttRoot.liveAcceptanceEligible).toBe(false);
          expect(negAttRoot.canAutoRecordAcceptance).toBe(false);
          expect(negAttRoot.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negAttRoot.sensitiveLeaks.length).toBeGreaterThan(0);

          const posRedactedObj = makeLocationLeakPayload(locKey, "[REDACTED]");
          for (const placement of ["obs", "sr"] as const) {
            const posEnv = placeScenarioPayload(
              4,
              placement,
              posRedactedObj,
              `REQ-R25-LOC-POS-${locKey}-${placement}`,
              "2026-12-13T10:12:30Z",
            );
            expect(posEnv.errors).toEqual([]);
            expect(posEnv.unverifiedItems).toEqual([]);
            expect(posEnv.passed).toBe(true);
            expect(posEnv.liveAcceptanceEligible).toBe(true);
            expect(posEnv.canAutoRecordAcceptance).toBe(false);
          }
          const posAttRoot = runRound9Case(undefined, (idx, payload) => {
            if (idx !== 4) {
              return false;
            }
            Object.assign(payload, posRedactedObj);
            return true;
          });
          expect(posAttRoot.errors).toEqual([]);
          expect(posAttRoot.unverifiedItems).toEqual([]);
          expect(posAttRoot.passed).toBe(true);
          expect(posAttRoot.liveAcceptanceEligible).toBe(true);
          expect(posAttRoot.canAutoRecordAcceptance).toBe(false);
        }

        const camelEnvelopeStr = JSON.stringify(
          toCamelApiEnvelope(
            makeLocationLeakPayload("pickup", "TEST-ADDRESS-AND-01"),
            "REQ-R25-LOC-MSG-CAMEL",
            "2026-12-13T10:12:30Z",
          ),
        );
        const snakeEnvelopeStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            makeLocationLeakPayload("dropoff", "TEST-ADDRESS-AND-01"),
            "REQ-R25-LOC-MSG-SNAKE",
            "2026-12-13T10:12:30Z",
          ),
        );
        for (const msg of [camelEnvelopeStr, snakeEnvelopeStr]) {
          const redactedText = redactDriverEvidenceText(msg);
          expect(redactedText).not.toContain("TEST-ADDRESS-AND-01");
          expect(redactedText).toContain("[REDACTED]");

          const redactedNoteJson = JSON.stringify(
            redactDriverEvidenceObject({ note: msg }),
          );
          expect(redactedNoteJson).not.toContain("TEST-ADDRESS-AND-01");

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: msg,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          expect(JSON.stringify(declLeak.errors)).not.toContain(
            "TEST-ADDRESS-AND-01",
          );
          expect(JSON.stringify(declLeak.unverifiedItems)).not.toContain(
            "TEST-ADDRESS-AND-01",
          );
          expect(formatEvaluationFailureSummary(declLeak)).not.toContain(
            "TEST-ADDRESS-AND-01",
          );
        }
      }, 30_000);

      it("2. detects and redacts zero-space CJK codes/quotes, newline-split codes, and comma-separated names across all 5 surfaces while preserving [REDACTED] positives", () => {
        const leakCases = [
          {
            idx: 2,
            sample: "輸入六位數註冊碼998877後登入成功",
            leakedTokens: ["998877"],
          },
          {
            idx: 2,
            sample: "六位數註冊碼「998877」",
            leakedTokens: ["998877"],
          },
          {
            idx: 2,
            sample: "Six-digit registration code 998\n877",
            leakedTokens: ["998", "877"],
          },
          {
            idx: 4,
            sample: "接車聯絡人姓名「TEST FIRST」",
            leakedTokens: ["TEST", "FIRST"],
          },
          {
            idx: 4,
            sample: "Pickup contact name TEST, FIRST",
            leakedTokens: ["TEST", "FIRST"],
          },
          {
            idx: 4,
            sample: "上車地點 TEST-ADDR-01，下車地點 TEST-ADDR-02",
            leakedTokens: ["TEST-ADDR-01", "TEST-ADDR-02"],
          },
        ] as const;

        for (const { idx, sample, leakedTokens } of leakCases) {
          const negClient = runRound9Case((b) => {
            b.scenarios[idx]!.observed_client =
              `${b.scenarios[idx]!.observed_client}\n${sample}`;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const negNote = runRound9Case(undefined, (attIdx, payload) => {
            if (attIdx !== idx) {
              return false;
            }
            payload.note = sample;
            return true;
          });
          expect(negNote.passed).toBe(false);
          expect(negNote.liveAcceptanceEligible).toBe(false);
          expect(negNote.canAutoRecordAcceptance).toBe(false);
          expect(negNote.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );

          const redactedText = redactDriverEvidenceText(sample);
          expect(redactedText).toContain("[REDACTED]");
          const redactedNoteJson = JSON.stringify(
            redactDriverEvidenceObject({ note: sample }),
          );
          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          const errorsJson = JSON.stringify(declLeak.errors);
          const unverifiedJson = JSON.stringify(declLeak.unverifiedItems);
          const failureSummary = formatEvaluationFailureSummary(declLeak);

          for (const tok of leakedTokens) {
            expect(redactedText).not.toContain(tok);
            expect(redactedNoteJson).not.toContain(tok);
            expect(errorsJson).not.toContain(tok);
            expect(unverifiedJson).not.toContain(tok);
            expect(failureSummary).not.toContain(tok);
          }
        }

        const positiveRedactedSamples = [
          { idx: 2, sample: "輸入六位數註冊碼[REDACTED]後登入成功" },
          { idx: 2, sample: "六位數註冊碼「[REDACTED]」" },
          { idx: 2, sample: "Six-digit registration code [REDACTED]" },
          { idx: 2, sample: '欄位 "六位數註冊碼" 已隱藏' },
          { idx: 4, sample: "接車聯絡人姓名「[REDACTED]」" },
          {
            idx: 4,
            sample: "Pickup contact name [REDACTED], verified on screen",
          },
          { idx: 4, sample: "上車地點 [REDACTED]，下車地點 [REDACTED]" },
        ] as const;

        for (const { idx, sample } of positiveRedactedSamples) {
          const posRes = runRound9Case((b) => {
            b.scenarios[idx]!.observed_client =
              `${b.scenarios[idx]!.observed_client}\n${sample}`;
          });
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);

      it("3. rejects unwrapped same-scenario client copies (JSON.stringify(JSON.parse(obs).data)) while preserving independent client and cross-scenario rereads", () => {
        const reuseCases = [
          {
            idx: 2,
            obs: JSON.stringify(
              toSnakeCaseApiEnvelope(
                loginPayload,
                "REQ-R25-REUSE-2",
                "2026-12-13T10:11:40Z",
              ),
            ),
          },
          {
            idx: 6,
            obs: JSON.stringify(
              toSnakeCaseApiEnvelope(
                makeRichOrderTask().task,
                "REQ-R25-REUSE-6",
                "2026-12-13T10:13:40Z",
              ),
            ),
          },
          {
            idx: 18,
            obs: JSON.stringify(
              toSnakeCaseApiEnvelope(
                makeReconciledOpsSos(),
                "REQ-R25-REUSE-18",
                "2026-12-13T10:19:41Z",
              ),
            ),
          },
        ] as const;

        for (const { idx, obs } of reuseCases) {
          const unwrappedDataStr = JSON.stringify(
            (JSON.parse(obs) as { data: unknown }).data,
          );
          const negUnwrappedReuse = runRound9Case((b) => {
            b.scenarios[idx]!.observed_server_or_recipient = obs;
            b.scenarios[idx]!.observed_client = unwrappedDataStr;
          });
          expect(negUnwrappedReuse.passed).toBe(false);
          expect(negUnwrappedReuse.liveAcceptanceEligible).toBe(false);
          expect(negUnwrappedReuse.canAutoRecordAcceptance).toBe(false);
          expect(negUnwrappedReuse.errors.map((e) => e.code)).toContain(
            "REUSED_SCENARIO_OBSERVATION",
          );

          const posIndependentClient = runRound9Case((b) => {
            b.scenarios[idx]!.observed_server_or_recipient = obs;
          });
          expect(posIndependentClient.errors).toEqual([]);
          expect(posIndependentClient.unverifiedItems).toEqual([]);
          expect(posIndependentClient.passed).toBe(true);
          expect(posIndependentClient.liveAcceptanceEligible).toBe(true);
          expect(posIndependentClient.canAutoRecordAcceptance).toBe(false);
        }

        const posCrossScenarioReread = runRound9Case((b) => {
          b.scenarios[8]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeRichOrderTask(),
              "REQ-R25-REREAD-8",
              "2026-12-13T10:14:30Z",
            ),
          );
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeRichOrderTask(),
              "REQ-R25-REREAD-10",
              "2026-12-13T10:15:30Z",
            ),
          );
        });
        expect(posCrossScenarioReread.errors).toEqual([]);
        expect(posCrossScenarioReread.unverifiedItems).toEqual([]);
        expect(posCrossScenarioReread.passed).toBe(true);
        expect(posCrossScenarioReread.liveAcceptanceEligible).toBe(true);
        expect(posCrossScenarioReread.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("4. rejects negative push/SOS prose ('displayed no push notification', 'remains open') and unifies JSON status='displayed' with text displayed while still rejecting delivered-only", () => {
        const negPushNoDisplay = runRound9Case((b) => {
          b.scenarios[16]!.observed_client =
            "Android displayed no push notification";
        });
        expect(negPushNoDisplay.passed).toBe(false);
        expect(negPushNoDisplay.liveAcceptanceEligible).toBe(false);
        expect(negPushNoDisplay.canAutoRecordAcceptance).toBe(false);
        expect(negPushNoDisplay.errors.map((e) => e.code)).toContain(
          "MISSING_OR_NEGATIVE_READBACK_TEXT",
        );

        const negSosRemainsOpen = runRound9Case((b) => {
          b.scenarios[18]!.observed_server_or_recipient =
            "SOS was acknowledged but remains open";
        });
        expect(negSosRemainsOpen.passed).toBe(false);
        expect(negSosRemainsOpen.liveAcceptanceEligible).toBe(false);
        expect(negSosRemainsOpen.canAutoRecordAcceptance).toBe(false);
        expect(negSosRemainsOpen.errors.map((e) => e.code)).toContain(
          "MISSING_OR_NEGATIVE_READBACK_TEXT",
        );

        const posPushDisplayedJson = placeScenarioPayload(
          16,
          "client",
          {
            pushEventId: "PUSH-ANDROID-001",
            status: "displayed",
          },
          "REQ-R25-PUSH-DISP-JSON",
          "2026-12-13T10:18:15Z",
        );
        expect(posPushDisplayedJson.errors).toEqual([]);
        expect(posPushDisplayedJson.unverifiedItems).toEqual([]);
        expect(posPushDisplayedJson.passed).toBe(true);
        expect(posPushDisplayedJson.liveAcceptanceEligible).toBe(true);
        expect(posPushDisplayedJson.canAutoRecordAcceptance).toBe(false);

        const posPushDisplayedText = runRound9Case((b) => {
          b.scenarios[16]!.observed_client =
            "Push notification displayed on driver-android-01";
        });
        expect(posPushDisplayedText.errors).toEqual([]);
        expect(posPushDisplayedText.unverifiedItems).toEqual([]);
        expect(posPushDisplayedText.passed).toBe(true);
        expect(posPushDisplayedText.liveAcceptanceEligible).toBe(true);
        expect(posPushDisplayedText.canAutoRecordAcceptance).toBe(false);

        const posPushReceivedJson = placeScenarioPayload(
          16,
          "client",
          {
            pushEventId: "PUSH-ANDROID-001",
            status: "received",
          },
          "REQ-R25-PUSH-RCV-JSON",
          "2026-12-13T10:18:15Z",
        );
        expect(posPushReceivedJson.errors).toEqual([]);
        expect(posPushReceivedJson.unverifiedItems).toEqual([]);
        expect(posPushReceivedJson.passed).toBe(true);
        expect(posPushReceivedJson.liveAcceptanceEligible).toBe(true);
        expect(posPushReceivedJson.canAutoRecordAcceptance).toBe(false);

        const negPushDeliveredOnly = placeScenarioPayload(
          16,
          "client",
          {
            pushEventId: "PUSH-ANDROID-001",
            status: "delivered",
          },
          "REQ-R25-PUSH-DELIV-ONLY",
          "2026-12-13T10:18:15Z",
        );
        expect(negPushDeliveredOnly.passed).toBe(false);
        expect(negPushDeliveredOnly.liveAcceptanceEligible).toBe(false);
        expect(negPushDeliveredOnly.canAutoRecordAcceptance).toBe(false);
        expect(
          negPushDeliveredOnly.errors.some((e) =>
            e.message.includes("push_device_receipt_not_observed"),
          ),
        ).toBe(true);
      }, 30_000);

      it("5. validates envelope data spread on row/attachment roots and nested session.platform/identity/issuedAt across all placements while preserving historical cleanup bindings", () => {
        const authObsEnvStr = JSON.stringify(
          toCamelApiEnvelope(
            loginPayload,
            "REQ-R25-AUTH-OBS",
            "2026-12-13T10:11:40Z",
          ),
        );
        const makeAuthPayloadA = () => ({
          ...loginPayload,
          identity: {
            actorType: "driver_user",
            realm: "driver",
            actorId: loginPayload.driverId,
          },
        });

        const aMutations = [
          (a: ReturnType<typeof makeAuthPayloadA>) => {
            a.deviceId = "driver-ios-01";
          },
          (a: ReturnType<typeof makeAuthPayloadA>) => {
            a.issuedAt = "2026-12-13T10:11:55Z";
          },
          (a: ReturnType<typeof makeAuthPayloadA>) => {
            a.identity.actorId = "TEST-DRIVER-02";
          },
        ] as const;

        for (const mutateA of aMutations) {
          const mutatedA = makeAuthPayloadA();
          mutateA(mutatedA);
          const spreadEnv = toCamelApiEnvelope(
            mutatedA,
            "REQ-R25-AUTH-SPREAD",
            "2026-12-13T10:11:42Z",
          );

          const negRowSpread = runRound9Case((b) => {
            b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
            Object.assign(b.scenarios[2]!, spreadEnv);
          });
          expect(negRowSpread.passed).toBe(false);
          expect(negRowSpread.liveAcceptanceEligible).toBe(false);
          expect(negRowSpread.canAutoRecordAcceptance).toBe(false);
          expect(negRowSpread.errors.length).toBeGreaterThan(0);

          const negAttSpread = runRound9Case(
            (b) => {
              b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
            },
            (idx, payload) => {
              if (idx !== 2) {
                return false;
              }
              Object.assign(payload, spreadEnv);
              return true;
            },
          );
          expect(negAttSpread.passed).toBe(false);
          expect(negAttSpread.liveAcceptanceEligible).toBe(false);
          expect(negAttSpread.canAutoRecordAcceptance).toBe(false);
          expect(negAttSpread.errors.length).toBeGreaterThan(0);
        }

        const validSpreadEnv = toCamelApiEnvelope(
          makeAuthPayloadA(),
          "REQ-R25-AUTH-SPREAD-POS",
          "2026-12-13T10:11:42Z",
        );
        const posRowSpreadA = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
          Object.assign(b.scenarios[2]!, validSpreadEnv);
        });
        expect(posRowSpreadA.errors).toEqual([]);
        expect(posRowSpreadA.unverifiedItems).toEqual([]);
        expect(posRowSpreadA.passed).toBe(true);
        expect(posRowSpreadA.liveAcceptanceEligible).toBe(true);
        expect(posRowSpreadA.canAutoRecordAcceptance).toBe(false);

        const posAttSpreadA = runRound9Case(
          (b) => {
            b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
          },
          (idx, payload) => {
            if (idx !== 2) {
              return false;
            }
            Object.assign(payload, validSpreadEnv);
            return true;
          },
        );
        expect(posAttSpreadA.errors).toEqual([]);
        expect(posAttSpreadA.unverifiedItems).toEqual([]);
        expect(posAttSpreadA.passed).toBe(true);
        expect(posAttSpreadA.liveAcceptanceEligible).toBe(true);
        expect(posAttSpreadA.canAutoRecordAcceptance).toBe(false);

        const runSessionPlacement = (
          placement: "row_root" | "att_root" | "client" | "obs" | "sr",
          platformVal: "IOS" | "ANDROID",
        ) => {
          const sessionObj = {
            session: {
              ...makeAuthPayloadA(),
              platform: platformVal,
            },
          };
          const sessionEnv = toCamelApiEnvelope(
            sessionObj,
            `REQ-R25-SESS-${placement}-${platformVal}`,
            "2026-12-13T10:11:42Z",
          );
          return runRound9Case(
            (b) => {
              b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
              if (placement === "row_root") {
                Object.assign(b.scenarios[2]!, sessionObj);
              } else if (placement === "client") {
                b.scenarios[2]!.observed_client = JSON.stringify(sessionEnv);
              } else if (placement === "obs") {
                b.scenarios[2]!.observed_server_or_recipient =
                  JSON.stringify(sessionEnv);
              }
            },
            (idx, payload) => {
              if (idx !== 2) {
                return false;
              }
              if (placement === "att_root") {
                Object.assign(payload, sessionObj);
                return true;
              }
              if (placement === "sr") {
                const sr = payload.server_readback as Record<string, unknown>;
                Object.assign(sr, sessionEnv);
                return true;
              }
              return false;
            },
          );
        };

        for (const placement of [
          "row_root",
          "att_root",
          "client",
          "obs",
          "sr",
        ] as const) {
          const negIosSession = runSessionPlacement(placement, "IOS");
          expect(negIosSession.passed).toBe(false);
          expect(negIosSession.liveAcceptanceEligible).toBe(false);
          expect(negIosSession.canAutoRecordAcceptance).toBe(false);
          expect(negIosSession.errors.length).toBeGreaterThan(0);

          const posAndroidSession = runSessionPlacement(placement, "ANDROID");
          expect(posAndroidSession.errors).toEqual([]);
          expect(posAndroidSession.unverifiedItems).toEqual([]);
          expect(posAndroidSession.passed).toBe(true);
          expect(posAndroidSession.liveAcceptanceEligible).toBe(true);
          expect(posAndroidSession.canAutoRecordAcceptance).toBe(false);
        }

        const posHistoricalCleanupBinding = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = authObsEnvStr;
          b.scenarios[3]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                bindingId: "TEST-BIND-IOS-01",
                deviceId: "driver-ios-01",
                driverId: "TEST-DRIVER-01",
                issuedAt: "2026-12-13T10:26:25Z",
              },
              "REQ-R25-HIST-IOS",
              "2026-12-13T10:26:40Z",
            ),
          );
          b.scenarios[21]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                driverId: "TEST-DRIVER-01",
                deviceBindings: [
                  {
                    bindingId: "TEST-BIND-IOS-01",
                    deviceId: "driver-ios-01",
                    deviceLabel: null,
                    status: "revoked",
                    issuedAt: "2026-12-13T10:26:25Z",
                    refreshedAt: "2026-12-13T10:35:25Z",
                    revokedAt: "2026-12-13T10:35:25Z",
                  },
                  {
                    bindingId: loginPayload.bindingId,
                    deviceId: loginPayload.deviceId,
                    deviceLabel: null,
                    status: "revoked",
                    issuedAt: loginPayload.issuedAt,
                    refreshedAt: "2026-12-13T10:20:25Z",
                    revokedAt: "2026-12-13T10:20:25Z",
                  },
                ],
              },
              "REQ-R25-HIST-CLEANUP",
              "2026-12-13T10:35:30Z",
            ),
          );
        });
        expect(posHistoricalCleanupBinding.errors).toEqual([]);
        expect(posHistoricalCleanupBinding.unverifiedItems).toEqual([]);
        expect(posHistoricalCleanupBinding.passed).toBe(true);
        expect(posHistoricalCleanupBinding.liveAcceptanceEligible).toBe(true);
        expect(posHistoricalCleanupBinding.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("6. enforces SOS event ID, terminal status, dutyAcknowledgement, and timeline checks across row root, attachment root, and sos_detail while preserving orderless SOS", () => {
        const sosObsEnvStr = JSON.stringify(
          toCamelApiEnvelope(
            makeReconciledOpsSos(),
            "REQ-R25-SOS-OBS",
            "2026-12-13T10:19:41Z",
          ),
        );

        const sosMutations = [
          (s: ReturnType<typeof makeReconciledOpsSos>) => {
            s.event.sosEventId = "SOS-OTHER-002";
          },
          (s: ReturnType<typeof makeReconciledOpsSos>) => {
            s.event.status = "submitted";
          },
          (s: ReturnType<typeof makeReconciledOpsSos>) => {
            s.event.dutyAcknowledgement = {
              acknowledgedByActorId: null,
              acknowledgedAt: null,
            };
          },
          (s: ReturnType<typeof makeReconciledOpsSos>) => {
            (
              s.event.dutyAcknowledgement as Record<string, unknown>
            ).acknowledgedByActorId = "DUTY-TEST-02";
          },
        ] as const;

        for (const mutateSos of sosMutations) {
          for (const target of [
            "row_root",
            "att_root",
            "sos_detail",
          ] as const) {
            const mutated = makeReconciledOpsSos();
            mutateSos(mutated);
            const negRes = runRound9Case(
              (b) => {
                b.scenarios[18]!.observed_server_or_recipient = sosObsEnvStr;
                if (target === "row_root") {
                  Object.assign(b.scenarios[18]!, mutated);
                } else if (target === "sos_detail") {
                  Object.assign(b.scenarios[18]!.sos_detail!, mutated);
                }
              },
              (idx, payload) => {
                if (idx !== 18 || target !== "att_root") {
                  return false;
                }
                Object.assign(payload, mutated);
                return true;
              },
            );
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }
        }

        for (const target of ["row_root", "att_root", "sos_detail"] as const) {
          const validSos = makeReconciledOpsSos();
          validSos.event.orderId = null;
          validSos.event.taskId = null;
          validSos.event.vehicleId = null;
          const validObsStr = JSON.stringify(
            toCamelApiEnvelope(
              validSos,
              `REQ-R25-SOS-POS-OBS-${target}`,
              "2026-12-13T10:19:41Z",
            ),
          );
          const posRes = runRound9Case(
            (b) => {
              b.scenarios[18]!.observed_server_or_recipient = validObsStr;
              if (target === "row_root") {
                Object.assign(b.scenarios[18]!, validSos);
              } else if (target === "sos_detail") {
                Object.assign(b.scenarios[18]!.sos_detail!, validSos);
              }
            },
            (idx, payload) => {
              if (idx !== 18 || target !== "att_root") {
                return false;
              }
              Object.assign(payload, validSos);
              return true;
            },
          );
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }
      }, 30_000);

      it("7. blocks same-order milestone erasure to null and vehicleId/assignmentId/dispatchJobId drift on terminal reread while preserving early nulls and direct arrival", () => {
        const baseRichCompletedTask = {
          ...makeRichOrderTask().task,
          departedAt: "2026-12-13T10:12:21Z",
          arrivedPickupAt: "2026-12-13T10:12:36Z",
          startedAt: "2026-12-13T10:12:44Z",
          vehicleId: "TEST-VEHICLE-01",
          assignmentId: "TEST-ASSIGNMENT-01",
          dispatchJobId: "TEST-JOB-01",
        };
        const obs6EnvStr = JSON.stringify(
          toCamelApiEnvelope(
            baseRichCompletedTask,
            "REQ-R25-TASK-6",
            "2026-12-13T10:13:40Z",
          ),
        );

        const task10Mutations = [
          { departedAt: null },
          { arrivedPickupAt: null },
          { startedAt: null },
          { vehicleId: "TEST-OTHER-002" },
          { assignmentId: "TEST-OTHER-002" },
          { dispatchJobId: "TEST-OTHER-002" },
        ] as const;

        for (const patch of task10Mutations) {
          const mutatedTask10 = {
            ...baseRichCompletedTask,
            ...patch,
          };
          for (const placement of ["obs", "sr"] as const) {
            const env10 = toCamelApiEnvelope(
              mutatedTask10,
              `REQ-R25-TASK-10-${placement}`,
              "2026-12-13T10:15:30Z",
            );
            const negRes = runRound9Case(
              (b) => {
                b.scenarios[6]!.observed_server_or_recipient = obs6EnvStr;
                if (placement === "obs") {
                  b.scenarios[10]!.observed_server_or_recipient =
                    JSON.stringify(env10);
                }
              },
              (idx, payload) => {
                if (idx !== 10 || placement !== "sr") {
                  return false;
                }
                const sr = payload.server_readback as Record<string, unknown>;
                Object.assign(sr, env10);
                return true;
              },
            );
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }
        }

        const posEarlyNullAndConsistentReread = runRound9Case(
          (b) => {
            b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
              toCamelApiEnvelope(
                {
                  ...taskEnvelopePayload,
                  status: "accepted",
                  departedAt: null,
                  arrivedPickupAt: null,
                  startedAt: null,
                  completedAt: null,
                  vehicleId: "TEST-VEHICLE-01",
                  assignmentId: "TEST-ASSIGNMENT-01",
                  dispatchJobId: "TEST-JOB-01",
                },
                "REQ-R25-TASK-4-EARLY",
                "2026-12-13T10:12:15Z",
              ),
            );
            b.scenarios[6]!.observed_server_or_recipient = obs6EnvStr;
            b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
              toCamelApiEnvelope(
                baseRichCompletedTask,
                "REQ-R25-TASK-10-OBS-POS",
                "2026-12-13T10:15:30Z",
              ),
            );
          },
          (idx, payload) => {
            if (idx !== 10) {
              return false;
            }
            const sr = payload.server_readback as Record<string, unknown>;
            Object.assign(
              sr,
              toCamelApiEnvelope(
                baseRichCompletedTask,
                "REQ-R25-TASK-10-SR-POS",
                "2026-12-13T10:15:30Z",
              ),
            );
            return true;
          },
        );
        expect(posEarlyNullAndConsistentReread.errors).toEqual([]);
        expect(posEarlyNullAndConsistentReread.unverifiedItems).toEqual([]);
        expect(posEarlyNullAndConsistentReread.passed).toBe(true);
        expect(posEarlyNullAndConsistentReread.liveAcceptanceEligible).toBe(
          true,
        );
        expect(posEarlyNullAndConsistentReread.canAutoRecordAcceptance).toBe(
          false,
        );

        const directArrivalTask = {
          ...baseRichCompletedTask,
          departedAt: null,
        };
        const posDirectArrival = runRound9Case((b) => {
          b.scenarios[6]!.observed_server_or_recipient = JSON.stringify(
            toCamelApiEnvelope(
              directArrivalTask,
              "REQ-R25-DIRECT-6",
              "2026-12-13T10:13:40Z",
            ),
          );
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
            toCamelApiEnvelope(
              directArrivalTask,
              "REQ-R25-DIRECT-10",
              "2026-12-13T10:15:30Z",
            ),
          );
        });
        expect(posDirectArrival.errors).toEqual([]);
        expect(posDirectArrival.unverifiedItems).toEqual([]);
        expect(posDirectArrival.passed).toBe(true);
        expect(posDirectArrival.liveAcceptanceEligible).toBe(true);
        expect(posDirectArrival.canAutoRecordAcceptance).toBe(false);
      }, 30_000);
    });

    describe("Round-26 Codex review remediations", () => {
      const snakeToCamel = (key: string): string =>
        key.replace(/_([a-z])/g, (_m, letter: string) => letter.toUpperCase());

      const deepToCamelCase = (value: unknown): unknown => {
        if (Array.isArray(value)) {
          return value.map((item) => deepToCamelCase(item));
        }
        if (value && typeof value === "object") {
          return Object.fromEntries(
            Object.entries(value).map(([key, nestedValue]) => [
              snakeToCamel(key),
              deepToCamelCase(nestedValue),
            ]),
          );
        }
        return value;
      };

      const toCamelApiEnvelope = (
        data: unknown,
        requestId: string,
        timestamp: string,
      ): Record<string, unknown> => ({
        data,
        meta: {
          requestId,
          timestamp,
        },
      });

      it("1. rejects camelCase-converted unwrapped client copies and client copies of attachment server_readback envelopes while preserving independent provenance and cross-scenario rereads", () => {
        const reuseFixtures = [
          {
            idx: 2,
            payload: loginPayload,
            reqId: "REQ-R26-REUSE-2",
            ts: "2026-12-13T10:11:40Z",
          },
          {
            idx: 4,
            payload: taskEnvelopePayload,
            reqId: "REQ-R26-REUSE-4",
            ts: "2026-12-13T10:12:40Z",
          },
          {
            idx: 6,
            payload: makeRichOrderTask().task,
            reqId: "REQ-R26-REUSE-6",
            ts: "2026-12-13T10:13:40Z",
          },
          {
            idx: 18,
            payload: makeReconciledOpsSos(),
            reqId: "REQ-R26-REUSE-18",
            ts: "2026-12-13T10:19:41Z",
          },
        ] as const;

        for (const { idx, payload, reqId, ts } of reuseFixtures) {
          const envA = toSnakeCaseApiEnvelope(payload, reqId, ts);
          const envAStr = JSON.stringify(envA);
          const rawDataStr = JSON.stringify(envA.data);
          const camelDataStr = JSON.stringify(deepToCamelCase(envA.data));

          const negCamelObsCopy = runRound9Case((b) => {
            b.scenarios[idx]!.observed_server_or_recipient = envAStr;
            b.scenarios[idx]!.observed_client = camelDataStr;
          });
          expect(negCamelObsCopy.passed).toBe(false);
          expect(negCamelObsCopy.liveAcceptanceEligible).toBe(false);
          expect(negCamelObsCopy.canAutoRecordAcceptance).toBe(false);
          expect(negCamelObsCopy.errors.map((e) => e.code)).toContain(
            "REUSED_SCENARIO_OBSERVATION",
          );

          for (const clientVariant of [envAStr, rawDataStr, camelDataStr]) {
            const negSrCopy = runRound9Case(
              (b) => {
                b.scenarios[idx]!.observed_client = clientVariant;
              },
              (attIdx, attPayload) => {
                if (attIdx !== idx) {
                  return false;
                }
                const sr = attPayload.server_readback as Record<
                  string,
                  unknown
                >;
                Object.assign(sr, envA);
                return true;
              },
            );
            expect(negSrCopy.passed).toBe(false);
            expect(negSrCopy.liveAcceptanceEligible).toBe(false);
            expect(negSrCopy.canAutoRecordAcceptance).toBe(false);
            expect(negSrCopy.errors.map((e) => e.code)).toContain(
              "REUSED_SCENARIO_OBSERVATION",
            );
          }

          const posPlainClientWithSr = runRound9Case(undefined, (attIdx, p) => {
            if (attIdx !== idx) {
              return false;
            }
            const sr = p.server_readback as Record<string, unknown>;
            Object.assign(sr, envA);
            return true;
          });
          expect(posPlainClientWithSr.errors).toEqual([]);
          expect(posPlainClientWithSr.unverifiedItems).toEqual([]);
          expect(posPlainClientWithSr.passed).toBe(true);
          expect(posPlainClientWithSr.liveAcceptanceEligible).toBe(true);
          expect(posPlainClientWithSr.canAutoRecordAcceptance).toBe(false);
        }

        const posIndependentProvenanceSr = runRound9Case(
          (b) => {
            b.scenarios[6]!.observed_client = JSON.stringify(
              toCamelApiEnvelope(
                makeRichOrderTask().task,
                "REQ-R26-INDEP-CLI-6",
                "2026-12-13T10:13:35Z",
              ),
            );
          },
          (attIdx, attPayload) => {
            if (attIdx !== 6) {
              return false;
            }
            const sr = attPayload.server_readback as Record<string, unknown>;
            Object.assign(
              sr,
              toSnakeCaseApiEnvelope(
                makeRichOrderTask().task,
                "REQ-R26-INDEP-SR-6",
                "2026-12-13T10:13:45Z",
              ),
            );
            return true;
          },
        );
        expect(posIndependentProvenanceSr.errors).toEqual([]);
        expect(posIndependentProvenanceSr.unverifiedItems).toEqual([]);
        expect(posIndependentProvenanceSr.passed).toBe(true);
        expect(posIndependentProvenanceSr.liveAcceptanceEligible).toBe(true);
        expect(posIndependentProvenanceSr.canAutoRecordAcceptance).toBe(false);

        const posCrossScenarioReread = runRound9Case((b) => {
          b.scenarios[8]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeRichOrderTask(),
              "REQ-R26-REREAD-8",
              "2026-12-13T10:14:30Z",
            ),
          );
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeRichOrderTask(),
              "REQ-R26-REREAD-10",
              "2026-12-13T10:15:30Z",
            ),
          );
        });
        expect(posCrossScenarioReread.errors).toEqual([]);
        expect(posCrossScenarioReread.unverifiedItems).toEqual([]);
        expect(posCrossScenarioReread.passed).toBe(true);
        expect(posCrossScenarioReread.liveAcceptanceEligible).toBe(true);
        expect(posCrossScenarioReread.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("2. detects and redacts settings page name labels and profile form keys across all 5 surfaces while preserving [REDACTED] and build metadata names", () => {
        const leakSamples = [
          "姓名: TEST-PERSON-001",
          "聯絡人姓名: TEST-PERSON-001",
          "Name: TEST-PERSON-001",
          JSON.stringify({ profileName: "TEST-PERSON-001" }),
          JSON.stringify({ profileSurname: "TEST-PERSON-001" }),
          JSON.stringify({ emergencyName: "TEST-PERSON-001" }),
        ] as const;

        for (const sample of leakSamples) {
          const negClient = runRound9Case((b) => {
            b.scenarios[2]!.observed_client = `${b.scenarios[2]!.observed_client}\n${sample}`;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const negNote = runRound9Case(undefined, (attIdx, attPayload) => {
            if (attIdx !== 2) {
              return false;
            }
            attPayload.note = sample;
            return true;
          });
          expect(negNote.passed).toBe(false);
          expect(negNote.liveAcceptanceEligible).toBe(false);
          expect(negNote.canAutoRecordAcceptance).toBe(false);
          expect(negNote.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );

          const redactedText = redactDriverEvidenceText(sample);
          expect(redactedText).toContain("[REDACTED]");
          expect(redactedText).not.toContain("TEST-PERSON-001");

          const redactedNoteJson = JSON.stringify(
            redactDriverEvidenceObject({ note: sample }),
          );
          expect(redactedNoteJson).toContain("[REDACTED]");
          expect(redactedNoteJson).not.toContain("TEST-PERSON-001");

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          expect(JSON.stringify(declLeak.errors)).not.toContain(
            "TEST-PERSON-001",
          );
          expect(JSON.stringify(declLeak.unverifiedItems)).not.toContain(
            "TEST-PERSON-001",
          );
          expect(formatEvaluationFailureSummary(declLeak)).not.toContain(
            "TEST-PERSON-001",
          );
        }

        for (const formKey of [
          "profileName",
          "profileSurname",
          "emergencyName",
        ] as const) {
          const negProfileValues = runRound9Case(
            undefined,
            (attIdx, attPayload) => {
              if (attIdx !== 2) {
                return false;
              }
              attPayload.profileValues = { [formKey]: "TEST-PERSON-001" };
              return true;
            },
          );
          expect(negProfileValues.passed).toBe(false);
          expect(negProfileValues.liveAcceptanceEligible).toBe(false);
          expect(negProfileValues.canAutoRecordAcceptance).toBe(false);
          expect(negProfileValues.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(
            JSON.stringify(
              redactDriverEvidenceObject({
                profileValues: { [formKey]: "TEST-PERSON-001" },
              }),
            ),
          ).not.toContain("TEST-PERSON-001");
        }

        const redactedPosSamples = [
          "姓名: [REDACTED]",
          "聯絡人姓名: [REDACTED]",
          "Name: [REDACTED]",
          JSON.stringify({
            profileName: "[REDACTED]",
            profileSurname: "[REDACTED]",
            emergencyName: "[REDACTED]",
          }),
        ] as const;

        for (const sample of redactedPosSamples) {
          expect(redactDriverEvidenceText(sample)).toContain("[REDACTED]");
          const posRes = runRound9Case(
            (b) => {
              b.scenarios[2]!.observed_client = `${b.scenarios[2]!.observed_client}\n${sample}`;
            },
            (attIdx, attPayload) => {
              if (attIdx !== 2) {
                return false;
              }
              attPayload.note = sample;
              attPayload.profileValues = {
                profileName: "[REDACTED]",
                profileSurname: "[REDACTED]",
                emergencyName: "[REDACTED]",
              };
              return true;
            },
          );
          expect(posRes.errors).toEqual([]);
          expect(posRes.unverifiedItems).toEqual([]);
          expect(posRes.passed).toBe(true);
          expect(posRes.liveAcceptanceEligible).toBe(true);
          expect(posRes.canAutoRecordAcceptance).toBe(false);
        }

        const posBuildNames = runRound9Case(
          (b) => {
            b.buildReceipt!.builds![0]!.metadataComparison!.project!.name =
              "DRTS Driver App";
            b.buildReceipt!.builds![0]!.artifactReadback!.inspection!.embedded_expo_config =
              {
                name: "DRTS Driver App",
                slug: EXPECTED_DRIVER_APP.slug,
                eas_project_id: EXPECTED_DRIVER_APP.projectId,
                version: EXPECTED_DRIVER_APP.appVersion,
                android_package: EXPECTED_DRIVER_APP.appIdentifier,
                android_version_code: EXPECTED_DRIVER_APP.androidVersionCode,
              };
            b.buildReceipt!.builds![1]!.artifactReadback!.inspection!.provisioning_profile!.Name =
              "TEST-ADHOC-PROFILE";
          },
          (attIdx, attPayload) => {
            if (attIdx !== 2) {
              return false;
            }
            attPayload.note = JSON.stringify({
              name: "DRTS Driver App",
              slug: EXPECTED_DRIVER_APP.slug,
            });
            return true;
          },
        );
        expect(posBuildNames.errors).toEqual([]);
        expect(posBuildNames.unverifiedItems).toEqual([]);
        expect(posBuildNames.passed).toBe(true);
        expect(posBuildNames.liveAcceptanceEligible).toBe(true);
        expect(posBuildNames.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("3. validates embedded API envelopes spread onto row/attachment roots for permissions, push, same-order tasks, and cleanup while preserving historical revocations", () => {
        const applyEnvelopeToTarget = (
          idx: number,
          placement: "row_root" | "att_root",
          env: Record<string, unknown>,
          setupBundle?: (b: DriverLiveEvidenceBundleInput) => void,
        ) =>
          runRound9Case(
            (b) => {
              setupBundle?.(b);
              if (placement === "row_root") {
                Object.assign(b.scenarios[idx]!, env);
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== idx || placement !== "att_root") {
                return false;
              }
              Object.assign(attPayload, env);
              return true;
            },
          );

        for (const placement of ["row_root", "att_root"] as const) {
          // 3a. [0] permissions_denied_and_regranted
          const posPerm = runRound9Case(
            (b) => {
              const perms = structuredClone(b.scenarios[0]!.permissions_detail);
              const env = toSnakeCaseApiEnvelope(
                { permissions: perms },
                `REQ-R26-PERM-POS-${placement}`,
                "2026-12-13T10:10:30Z",
              );
              if (placement === "row_root") {
                Object.assign(b.scenarios[0]!, env);
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 0 || placement !== "att_root") {
                return false;
              }
              const perms = structuredClone(attPayload.permissions_detail);
              Object.assign(
                attPayload,
                toSnakeCaseApiEnvelope(
                  { permissions: perms },
                  `REQ-R26-PERM-POS-${placement}`,
                  "2026-12-13T10:10:30Z",
                ),
              );
              return true;
            },
          );
          expect(posPerm.errors).toEqual([]);
          expect(posPerm.passed).toBe(true);
          expect(posPerm.liveAcceptanceEligible).toBe(true);

          for (const permMutate of ["camera_false", "platform_ios"] as const) {
            const negPerm = runRound9Case(
              (b) => {
                const perms = structuredClone(
                  b.scenarios[0]!.permissions_detail as unknown as Record<
                    string,
                    Record<string, unknown>
                  >,
                );
                if (permMutate === "camera_false") {
                  perms.camera!.regranted_observed = false;
                }
                const payload: Record<string, unknown> = {
                  permissions: perms,
                  ...(permMutate === "platform_ios" ? { platform: "IOS" } : {}),
                };
                if (placement === "row_root") {
                  Object.assign(
                    b.scenarios[0]!,
                    toSnakeCaseApiEnvelope(
                      payload,
                      `REQ-R26-PERM-NEG-${permMutate}-${placement}`,
                      "2026-12-13T10:10:30Z",
                    ),
                  );
                }
              },
              (attIdx, attPayload) => {
                if (attIdx !== 0 || placement !== "att_root") {
                  return false;
                }
                const perms = structuredClone(
                  attPayload.permissions_detail as Record<
                    string,
                    Record<string, unknown>
                  >,
                );
                if (permMutate === "camera_false") {
                  perms.camera!.regranted_observed = false;
                }
                const payload: Record<string, unknown> = {
                  permissions: perms,
                  ...(permMutate === "platform_ios" ? { platform: "IOS" } : {}),
                };
                Object.assign(
                  attPayload,
                  toSnakeCaseApiEnvelope(
                    payload,
                    `REQ-R26-PERM-NEG-${permMutate}-${placement}`,
                    "2026-12-13T10:10:30Z",
                  ),
                );
                return true;
              },
            );
            expect(negPerm.passed).toBe(false);
            expect(negPerm.liveAcceptanceEligible).toBe(false);
            expect(negPerm.canAutoRecordAcceptance).toBe(false);
            expect(negPerm.errors.length).toBeGreaterThan(0);
          }

          // 3b. [16] push_notification_delivery
          const basePushPayload = {
            pushEventId: "PUSH-ANDROID-001",
            deliveryStatus: "delivered",
            deliveredAt: "2026-12-13T10:18:05Z",
            deviceReceiptObserved: true,
          };
          const posPush = applyEnvelopeToTarget(
            16,
            placement,
            toSnakeCaseApiEnvelope(
              basePushPayload,
              `REQ-R26-PUSH-POS-${placement}`,
              "2026-12-13T10:18:25Z",
            ),
          );
          expect(posPush.errors).toEqual([]);
          expect(posPush.passed).toBe(true);
          expect(posPush.liveAcceptanceEligible).toBe(true);

          const pushMutations: Record<string, unknown>[] = [
            { deviceReceiptObserved: false },
            { platform: "IOS" },
            { sourceSha: CHECKER_SHA },
            { pushEventId: "PUSH-IOS-001" },
            { deliveryStatus: "pending", deliveredAt: null },
          ];
          for (const mut of pushMutations) {
            const negPush = applyEnvelopeToTarget(
              16,
              placement,
              toSnakeCaseApiEnvelope(
                { ...basePushPayload, ...mut },
                `REQ-R26-PUSH-NEG-${placement}`,
                "2026-12-13T10:18:25Z",
              ),
            );
            expect(negPush.passed).toBe(false);
            expect(negPush.liveAcceptanceEligible).toBe(false);
            expect(negPush.canAutoRecordAcceptance).toBe(false);
            expect(negPush.errors.length).toBeGreaterThan(0);
          }

          // 3c. [6] & [10] rich same-order task Q
          const richQ = {
            ...makeRichOrderTask().task,
            departedAt: "2026-12-13T10:12:21Z",
            arrivedPickupAt: "2026-12-13T10:12:36Z",
            startedAt: "2026-12-13T10:12:44Z",
            vehicleId: "TEST-VEHICLE-01",
            assignmentId: "TEST-ASSIGNMENT-01",
            dispatchJobId: "TEST-JOB-01",
          };
          const posQ6 = applyEnvelopeToTarget(
            6,
            placement,
            toSnakeCaseApiEnvelope(
              richQ,
              `REQ-R26-Q6-POS-${placement}`,
              "2026-12-13T10:13:40Z",
            ),
          );
          expect(posQ6.errors).toEqual([]);
          expect(posQ6.passed).toBe(true);
          expect(posQ6.liveAcceptanceEligible).toBe(true);

          for (const q6Mut of [
            { proof: null },
            { status: "cancelled" },
            { startedAt: "2026-12-13T10:13:35Z" },
          ]) {
            const negQ6 = applyEnvelopeToTarget(
              6,
              placement,
              toSnakeCaseApiEnvelope(
                { ...richQ, ...q6Mut },
                `REQ-R26-Q6-NEG-${placement}`,
                "2026-12-13T10:13:40Z",
              ),
            );
            expect(negQ6.passed).toBe(false);
            expect(negQ6.liveAcceptanceEligible).toBe(false);
            expect(negQ6.canAutoRecordAcceptance).toBe(false);
            expect(negQ6.errors.length).toBeGreaterThan(0);
          }

          const obs6QStr = JSON.stringify(
            toSnakeCaseApiEnvelope(
              richQ,
              `REQ-R26-Q6-OBS-${placement}`,
              "2026-12-13T10:13:40Z",
            ),
          );
          const posQ10 = applyEnvelopeToTarget(
            10,
            placement,
            toSnakeCaseApiEnvelope(
              richQ,
              `REQ-R26-Q10-POS-${placement}`,
              "2026-12-13T10:15:30Z",
            ),
            (b) => {
              b.scenarios[6]!.observed_server_or_recipient = obs6QStr;
            },
          );
          expect(posQ10.errors).toEqual([]);
          expect(posQ10.passed).toBe(true);
          expect(posQ10.liveAcceptanceEligible).toBe(true);

          for (const q10Mut of [
            { vehicleId: "TEST-OTHER-002" },
            { startedAt: null },
          ]) {
            const negQ10 = applyEnvelopeToTarget(
              10,
              placement,
              toSnakeCaseApiEnvelope(
                { ...richQ, ...q10Mut },
                `REQ-R26-Q10-NEG-${placement}`,
                "2026-12-13T10:15:30Z",
              ),
              (b) => {
                b.scenarios[6]!.observed_server_or_recipient = obs6QStr;
              },
            );
            expect(negQ10.passed).toBe(false);
            expect(negQ10.liveAcceptanceEligible).toBe(false);
            expect(negQ10.canAutoRecordAcceptance).toBe(false);
            expect(negQ10.errors.length).toBeGreaterThan(0);
          }

          // 3d. [2] obs=E(L) + [20] cleanup E({ driverId, deviceBindings: [B], updatedAt })
          const obs2LoginStr = JSON.stringify(
            toSnakeCaseApiEnvelope(
              loginPayload,
              `REQ-R26-CLN-L2-${placement}`,
              "2026-12-13T10:11:40Z",
            ),
          );
          const revokedBindingB = {
            bindingId: loginPayload.bindingId,
            deviceId: loginPayload.deviceId,
            issuedAt: loginPayload.issuedAt,
            deviceLabel: null,
            status: "revoked",
            refreshedAt: "2026-12-13T10:20:25Z",
            revokedAt: "2026-12-13T10:20:25Z",
          };
          const historicalBinding = {
            bindingId: "HIST-BIND-AND-00",
            deviceId: "hist-android-00",
            issuedAt: "2026-12-12T08:00:00Z",
            deviceLabel: null,
            status: "revoked",
            refreshedAt: "2026-12-12T09:00:00Z",
            revokedAt: "2026-12-12T09:00:00Z",
          };

          const posCleanup = applyEnvelopeToTarget(
            20,
            placement,
            toSnakeCaseApiEnvelope(
              {
                driverId: loginPayload.driverId,
                deviceBindings: [revokedBindingB, historicalBinding],
                updatedAt: "2026-12-13T10:20:25Z",
              },
              `REQ-R26-CLN-POS-${placement}`,
              "2026-12-13T10:20:30Z",
            ),
            (b) => {
              b.scenarios[2]!.observed_server_or_recipient = obs2LoginStr;
            },
          );
          expect(posCleanup.errors).toEqual([]);
          expect(posCleanup.unverifiedItems).toEqual([]);
          expect(posCleanup.passed).toBe(true);
          expect(posCleanup.liveAcceptanceEligible).toBe(true);

          const cleanupNegPayloads = [
            {
              driverId: loginPayload.driverId,
              deviceBindings: [
                { ...revokedBindingB, status: "active", revokedAt: null },
              ],
              updatedAt: "2026-12-13T10:20:25Z",
            },
            {
              driverId: loginPayload.driverId,
              deviceBindings: [
                { ...revokedBindingB, deviceId: "TEST-DEVICE-02" },
              ],
              updatedAt: "2026-12-13T10:20:25Z",
            },
            {
              driverId: "TEST-DRIVER-02",
              deviceBindings: [revokedBindingB],
              updatedAt: "2026-12-13T10:20:25Z",
            },
          ];
          for (const negPayload of cleanupNegPayloads) {
            const negCleanup = applyEnvelopeToTarget(
              20,
              placement,
              toSnakeCaseApiEnvelope(
                negPayload,
                `REQ-R26-CLN-NEG-${placement}`,
                "2026-12-13T10:20:30Z",
              ),
              (b) => {
                b.scenarios[2]!.observed_server_or_recipient = obs2LoginStr;
              },
            );
            expect(negCleanup.passed).toBe(false);
            expect(negCleanup.liveAcceptanceEligible).toBe(false);
            expect(negCleanup.canAutoRecordAcceptance).toBe(false);
            expect(negCleanup.errors.length).toBeGreaterThan(0);
          }
        }
      }, 30_000);

      it("4. rejects cross-platform reuse of dispatch assignmentId and dispatchJobId primary keys while allowing shared vehicleId and same-order rereads", () => {
        const sharedUuid = "11111111-2222-4333-8444-555555555555";
        const andAsgUuid = "aaaaaaaa-1111-4222-8333-444444444444";
        const iosAsgUuid = "bbbbbbbb-1111-4222-8333-444444444444";
        const andJobUuid = "cccccccc-1111-4222-8333-444444444444";
        const iosJobUuid = "dddddddd-1111-4222-8333-444444444444";

        const makeIosTask = (extra: Record<string, unknown>) => ({
          ...taskEnvelopePayload,
          taskId: "TASK-IOS-001",
          orderId: "TEST-ORDER-IOS-001",
          acceptedAt: "2026-12-13T10:27:10Z",
          ...extra,
        });

        // 4a. Shared assignmentId across ANDROID [4] and IOS [5]
        for (const iosUuid of [sharedUuid, sharedUuid.toUpperCase()]) {
          const negSharedAssignment = runRound9Case((b) => {
            b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  ...taskEnvelopePayload,
                  assignmentId: sharedUuid,
                  dispatchJobId: andJobUuid,
                  vehicleId: "TEST-VEHICLE-SHARED",
                },
                "REQ-R26-ASG-AND",
                "2026-12-13T10:12:40Z",
              ),
            );
            b.scenarios[5]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                makeIosTask({
                  assignmentId: iosUuid,
                  dispatchJobId: iosJobUuid,
                  vehicleId: "TEST-VEHICLE-SHARED",
                }),
                "REQ-R26-ASG-IOS",
                "2026-12-13T10:27:40Z",
              ),
            );
          });
          expect(negSharedAssignment.passed).toBe(false);
          expect(negSharedAssignment.liveAcceptanceEligible).toBe(false);
          expect(negSharedAssignment.canAutoRecordAcceptance).toBe(false);
          expect(negSharedAssignment.errors.map((e) => e.code)).toContain(
            "CROSS_PLATFORM_TASK_REF_REUSE",
          );
        }

        // 4b. Shared dispatchJobId across ANDROID [4] and IOS [5]
        for (const iosUuid of [sharedUuid, sharedUuid.toUpperCase()]) {
          const negSharedJob = runRound9Case((b) => {
            b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  ...taskEnvelopePayload,
                  assignmentId: andAsgUuid,
                  dispatchJobId: sharedUuid,
                  vehicleId: "TEST-VEHICLE-SHARED",
                },
                "REQ-R26-JOB-AND",
                "2026-12-13T10:12:40Z",
              ),
            );
            b.scenarios[5]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                makeIosTask({
                  assignmentId: iosAsgUuid,
                  dispatchJobId: iosUuid,
                  vehicleId: "TEST-VEHICLE-SHARED",
                }),
                "REQ-R26-JOB-IOS",
                "2026-12-13T10:27:40Z",
              ),
            );
          });
          expect(negSharedJob.passed).toBe(false);
          expect(negSharedJob.liveAcceptanceEligible).toBe(false);
          expect(negSharedJob.canAutoRecordAcceptance).toBe(false);
          expect(negSharedJob.errors.map((e) => e.code)).toContain(
            "CROSS_PLATFORM_TASK_REF_REUSE",
          );
        }

        // 4c. Same taskId across platforms still blocked
        const negSharedTaskId = runRound9Case((b) => {
          b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                ...taskEnvelopePayload,
                assignmentId: andAsgUuid,
                dispatchJobId: andJobUuid,
              },
              "REQ-R26-TID-AND",
              "2026-12-13T10:12:40Z",
            ),
          );
          b.scenarios[5]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeIosTask({
                taskId: taskEnvelopePayload.taskId,
                assignmentId: iosAsgUuid,
                dispatchJobId: iosJobUuid,
              }),
              "REQ-R26-TID-IOS",
              "2026-12-13T10:27:40Z",
            ),
          );
        });
        expect(negSharedTaskId.passed).toBe(false);
        expect(negSharedTaskId.errors.map((e) => e.code)).toContain(
          "CROSS_PLATFORM_TASK_REF_REUSE",
        );

        // 4d. Positive: distinct primary keys across platforms with shared vehicleId + same-order reread on ANDROID [10]
        const posSharedVehicleAndReread = runRound9Case((b) => {
          b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                ...taskEnvelopePayload,
                assignmentId: andAsgUuid,
                dispatchJobId: andJobUuid,
                vehicleId: "TEST-VEHICLE-SHARED",
              },
              "REQ-R26-POS-AND-4",
              "2026-12-13T10:12:40Z",
            ),
          );
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                ...makeRichOrderTask().task,
                assignmentId: andAsgUuid,
                dispatchJobId: andJobUuid,
                vehicleId: "TEST-VEHICLE-SHARED",
              },
              "REQ-R26-POS-AND-10",
              "2026-12-13T10:15:30Z",
            ),
          );
          b.scenarios[5]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeIosTask({
                assignmentId: iosAsgUuid,
                dispatchJobId: iosJobUuid,
                vehicleId: "TEST-VEHICLE-SHARED",
              }),
              "REQ-R26-POS-IOS-5",
              "2026-12-13T10:27:40Z",
            ),
          );
        });
        expect(posSharedVehicleAndReread.errors).toEqual([]);
        expect(posSharedVehicleAndReread.unverifiedItems).toEqual([]);
        expect(posSharedVehicleAndReread.passed).toBe(true);
        expect(posSharedVehicleAndReread.liveAcceptanceEligible).toBe(true);
        expect(posSharedVehicleAndReread.canAutoRecordAcceptance).toBe(false);
      }, 30_000);

      it("5. allows pre-completion proof:null based on observation timestamp while still rejecting post-completion regression and proof clearing", () => {
        const runPrePostProofNullCase = (
          clientMetaTs: string,
          clientProof: unknown = null,
        ) =>
          runRound9Case((b) => {
            b.scenarios[10]!.observed_client = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  ...taskEnvelopePayload,
                  status: "on_trip",
                  completedAt: null,
                  proof: clientProof,
                },
                "REQ-R26-PRF-CLI",
                clientMetaTs,
              ),
            );
            b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                {
                  ...makeRichOrderTask().task,
                  completedAt: "2026-12-13T10:15:30Z",
                },
                "REQ-R26-PRF-OBS",
                "2026-12-13T10:15:40Z",
              ),
            );
          });

        const posPreCompletionProofNull = runPrePostProofNullCase(
          "2026-12-13T10:15:10Z",
          null,
        );
        expect(posPreCompletionProofNull.errors).toEqual([]);
        expect(posPreCompletionProofNull.unverifiedItems).toEqual([]);
        expect(posPreCompletionProofNull.passed).toBe(true);
        expect(posPreCompletionProofNull.liveAcceptanceEligible).toBe(true);
        expect(posPreCompletionProofNull.canAutoRecordAcceptance).toBe(false);

        const negRegression1535 = runPrePostProofNullCase(
          "2026-12-13T10:15:35Z",
          null,
        );
        expect(negRegression1535.passed).toBe(false);
        expect(negRegression1535.liveAcceptanceEligible).toBe(false);
        expect(negRegression1535.canAutoRecordAcceptance).toBe(false);
        expect(negRegression1535.errors.map((e) => e.code)).toContain(
          "SAME_ORDER_PROOF_PHOTO_MISMATCH",
        );
        expect(negRegression1535.errors.map((e) => e.code)).toContain(
          "INVALID_TASK_COMPLETED_AT",
        );

        const negEmptyPhotosPreCompletion = runPrePostProofNullCase(
          "2026-12-13T10:15:10Z",
          { photos: [] },
        );
        expect(negEmptyPhotosPreCompletion.passed).toBe(false);
        expect(negEmptyPhotosPreCompletion.liveAcceptanceEligible).toBe(false);
        expect(negEmptyPhotosPreCompletion.errors.map((e) => e.code)).toContain(
          "SAME_ORDER_PROOF_PHOTO_MISMATCH",
        );

        const negClearedAfterCompletionObs = runRound9Case((b) => {
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                ...taskEnvelopePayload,
                status: "completed",
                completedAt: "2026-12-13T10:15:30Z",
                proof: null,
              },
              "REQ-R26-PRF-CLR-OBS",
              "2026-12-13T10:15:40Z",
            ),
          );
        });
        expect(negClearedAfterCompletionObs.passed).toBe(false);
        expect(negClearedAfterCompletionObs.liveAcceptanceEligible).toBe(false);
        expect(
          negClearedAfterCompletionObs.errors.map((e) => e.code),
        ).toContain("SAME_ORDER_PROOF_PHOTO_MISMATCH");

        const negClearedAfterCompletionSr = runRound9Case(
          undefined,
          (idx, attPayload) => {
            if (idx !== 10) {
              return false;
            }
            const sr = attPayload.server_readback as Record<string, unknown>;
            Object.assign(
              sr,
              toSnakeCaseApiEnvelope(
                {
                  ...taskEnvelopePayload,
                  status: "completed",
                  completedAt: "2026-12-13T10:15:30Z",
                  proof: null,
                },
                "REQ-R26-PRF-CLR-SR",
                "2026-12-13T10:15:40Z",
              ),
            );
            return true;
          },
        );
        expect(negClearedAfterCompletionSr.passed).toBe(false);
        expect(negClearedAfterCompletionSr.liveAcceptanceEligible).toBe(false);
        expect(negClearedAfterCompletionSr.errors.map((e) => e.code)).toContain(
          "SAME_ORDER_PROOF_PHOTO_MISMATCH",
        );
      }, 30_000);

      it("6. unifies push_detail delivery_status/status='displayed' with client JSON displayed and received while still rejecting pending and delivered-only", () => {
        const pushClientDisplayedEnv = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              pushEventId: "PUSH-ANDROID-001",
              status: "displayed",
            },
            "REQ-R26-PUSH-DISP",
            "2026-12-13T10:18:15Z",
          ),
        );

        for (const field of ["delivery_status", "status"] as const) {
          for (const allowedVal of ["displayed", "received"] as const) {
            const posDisplayedDetail = runRound9Case(
              (b) => {
                b.scenarios[16]!.observed_client = pushClientDisplayedEnv;
                (
                  b.scenarios[16]!.push_detail as unknown as Record<
                    string,
                    unknown
                  >
                )[field] = allowedVal;
              },
              (attIdx, attPayload) => {
                if (attIdx !== 16) {
                  return false;
                }
                (attPayload.push_detail as Record<string, unknown>)[field] =
                  allowedVal;
                return true;
              },
            );
            expect(posDisplayedDetail.errors).toEqual([]);
            expect(posDisplayedDetail.unverifiedItems).toEqual([]);
            expect(posDisplayedDetail.passed).toBe(true);
            expect(posDisplayedDetail.liveAcceptanceEligible).toBe(true);
            expect(posDisplayedDetail.canAutoRecordAcceptance).toBe(false);
          }

          const negPendingDetail = runRound9Case(
            (b) => {
              b.scenarios[16]!.observed_client = pushClientDisplayedEnv;
              (
                b.scenarios[16]!.push_detail as unknown as Record<
                  string,
                  unknown
                >
              )[field] = "pending";
            },
            (attIdx, attPayload) => {
              if (attIdx !== 16) {
                return false;
              }
              (attPayload.push_detail as Record<string, unknown>)[field] =
                "pending";
              return true;
            },
          );
          expect(negPendingDetail.passed).toBe(false);
          expect(negPendingDetail.liveAcceptanceEligible).toBe(false);
          expect(negPendingDetail.canAutoRecordAcceptance).toBe(false);
          expect(negPendingDetail.errors.map((e) => e.code)).toContain(
            "INCOMPLETE_PUSH_EVIDENCE",
          );
        }

        const negClientDeliveredOnly = placeScenarioPayload(
          16,
          "client",
          {
            pushEventId: "PUSH-ANDROID-001",
            status: "delivered",
          },
          "REQ-R26-PUSH-DELIV-ONLY",
          "2026-12-13T10:18:15Z",
        );
        expect(negClientDeliveredOnly.passed).toBe(false);
        expect(negClientDeliveredOnly.liveAcceptanceEligible).toBe(false);
        expect(negClientDeliveredOnly.canAutoRecordAcceptance).toBe(false);
        expect(
          negClientDeliveredOnly.errors.some((e) =>
            e.message.includes("push_device_receipt_not_observed"),
          ),
        ).toBe(true);
      }, 30_000);
    });

    describe("Round-27 Codex review remediations", () => {
      const snakeToCamelR27 = (key: string): string =>
        key.replace(/_([a-z])/g, (_m, letter: string) => letter.toUpperCase());
      const deepToCamelCaseR27 = (value: unknown): unknown => {
        if (Array.isArray(value)) {
          return value.map((item) => deepToCamelCaseR27(item));
        }
        if (value && typeof value === "object") {
          return Object.fromEntries(
            Object.entries(value).map(([key, nestedValue]) => [
              snakeToCamelR27(key),
              deepToCamelCaseR27(nestedValue),
            ]),
          );
        }
        return value;
      };
      const toCamelApiEnvelopeR27 = (
        data: unknown,
        requestId: string,
        timestamp: string,
      ): Record<string, unknown> => ({
        data,
        meta: {
          requestId,
          timestamp,
        },
      });
      const placeRowOrAttRootR27 = (
        targetIdx: number,
        placement: "obs" | "sr" | "row_root" | "att_root",
        env: Record<string, unknown>,
        setupBundle?: (b: DriverLiveEvidenceBundleInput) => void,
      ) =>
        runRound9Case(
          (b) => {
            setupBundle?.(b);
            if (placement === "obs") {
              b.scenarios[targetIdx]!.observed_server_or_recipient =
                JSON.stringify(env);
            } else if (placement === "row_root") {
              Object.assign(b.scenarios[targetIdx]!, env);
            }
          },
          (attIdx, attPayload) => {
            if (attIdx !== targetIdx) {
              return false;
            }
            if (placement === "sr") {
              Object.assign(
                attPayload.server_readback as Record<string, unknown>,
                env,
              );
              return true;
            }
            if (placement === "att_root") {
              Object.assign(attPayload, env);
              return true;
            }
            return false;
          },
        );

      it("1. enforces SOS attachment upload driver, scan-to-upload linkage, and cross-event attachmentId uniqueness while preserving same-event rereads, distinct attachments, and late async scans", () => {
        const andAttUuid = "33333333-4444-4555-8666-777777777777";
        const otherAttUuid = "44444444-5555-4666-8777-888888888888";

        const makeSosWithAttachments = (
          entries: Array<Record<string, unknown>>,
        ) => {
          const s = makeReconciledOpsSos();
          s.timeline.push(...entries);
          return s;
        };

        const makeUploadEntry = (
          attId: string | undefined,
          tlId = "TL-AND-ATT-UP",
          actorId = "TEST-DRIVER-01",
          ts = "2026-12-13T10:19:26Z",
          sosEventId = "SOS-ANDROID-001",
        ): Record<string, unknown> => ({
          timelineId: tlId,
          sosEventId,
          eventType: "attachment_uploaded",
          actorType: "driver",
          actorId,
          occurredAt: ts,
          recordedAt: ts,
          payload: {
            ...(attId !== undefined ? { attachmentId: attId } : {}),
            attachmentType: "photo",
            objectKey: `sos/${sosEventId}/${tlId}.jpg`,
            contentType: "image/jpeg",
            fileSize: 1024,
          },
        });

        const makeScanEntry = (
          attId: string | undefined,
          tlId = "TL-AND-ATT-SCAN",
          ts = "2026-12-13T10:19:42Z",
          sosEventId = "SOS-ANDROID-001",
        ): Record<string, unknown> => ({
          timelineId: tlId,
          sosEventId,
          eventType: "attachment_scan_updated",
          actorType: "system",
          actorId: "clamav-managed-scanner",
          occurredAt: ts,
          recordedAt: ts,
          payload: {
            ...(attId !== undefined ? { attachmentId: attId } : {}),
            scanStatus: "clean",
            scannerProvider: "clamav-managed-scanner",
            scanReason: null,
            scanAttemptCount: 1,
            failClosed: false,
          },
        });

        const makeIosSosWithAttachment = (attId: string) => {
          const s = makeReconciledOpsSos();
          const ev = s.event as Record<string, unknown>;
          ev.sosEventId = "SOS-IOS-001";
          ev.clientEventId = "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e";
          ev.eventNo = "SOS-20261213103420-IOS001";
          ev.incidentId = "INC-IOS-001";
          ev.originalTriggeredAt = "2026-12-13T10:34:05Z";
          ev.serverReceivedAt = "2026-12-13T10:34:20Z";
          ev.createdAt = "2026-12-13T10:34:20Z";
          ev.fleetReportConfirmedAt = "2026-12-13T10:34:20Z";
          ev.updatedAt = "2026-12-13T10:34:40Z";
          ev.dutyAcknowledgement = {
            acknowledgedAt: "2026-12-13T10:34:30Z",
            acknowledgedByActorId: "DUTY-TEST-01",
          };
          for (const entry of s.timeline) {
            entry.sosEventId = "SOS-IOS-001";
            entry.timelineId = String(entry.timelineId).replace(
              "TL-AND-",
              "TL-IOS-",
            );
            entry.occurredAt = String(entry.occurredAt).replace(
              "10:19:",
              "10:34:",
            );
            entry.recordedAt = String(entry.recordedAt).replace(
              "10:19:",
              "10:34:",
            );
            const p = entry.payload as Record<string, unknown>;
            if ("incidentId" in p) {
              p.incidentId = "INC-IOS-001";
            }
            if ("eventNo" in p) {
              p.eventNo = "SOS-20261213103420-IOS001";
            }
            if ("urgentAlertOutboxId" in p) {
              p.urgentAlertOutboxId = "OUTBOX-IOS-01";
            }
          }
          s.timeline.push(
            makeUploadEntry(
              attId,
              "TL-IOS-ATT-UP",
              "TEST-DRIVER-01",
              "2026-12-13T10:34:26Z",
              "SOS-IOS-001",
            ),
            makeScanEntry(
              attId,
              "TL-IOS-ATT-SCAN",
              "2026-12-13T10:34:42Z",
              "SOS-IOS-001",
            ),
          );
          return s;
        };

        for (const placement of ["obs", "sr"] as const) {
          const invalidTimelines: Array<Array<Record<string, unknown>>> = [
            [makeUploadEntry(andAttUuid), makeScanEntry(otherAttUuid)],
            [makeUploadEntry(undefined), makeScanEntry(andAttUuid)],
            [makeUploadEntry(andAttUuid), makeScanEntry(undefined)],
            [makeScanEntry(andAttUuid)],
            [
              makeUploadEntry(andAttUuid, "TL-AND-ATT-UP", "TEST-DRIVER-02"),
              makeScanEntry(andAttUuid),
            ],
          ];
          for (const tl of invalidTimelines) {
            const negRes = placeScenarioPayload(
              18,
              placement,
              makeSosWithAttachments(tl),
              `REQ-R27-SOS-NEG-${placement}`,
              "2026-12-13T10:19:45Z",
            );
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
          }

          for (const reusedId of [andAttUuid, andAttUuid.toUpperCase()]) {
            const negCrossEvent = placeRowOrAttRootR27(
              19,
              placement,
              toSnakeCaseApiEnvelope(
                makeIosSosWithAttachment(reusedId),
                `REQ-R27-SOS-IOS-${placement}`,
                "2026-12-13T10:34:45Z",
              ),
              (b) => {
                b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
                  toSnakeCaseApiEnvelope(
                    makeSosWithAttachments([
                      makeUploadEntry(andAttUuid),
                      makeScanEntry(andAttUuid),
                    ]),
                    "REQ-R27-SOS-AND-OBS",
                    "2026-12-13T10:19:45Z",
                  ),
                );
              },
            );
            expect(negCrossEvent.passed).toBe(false);
            expect(negCrossEvent.liveAcceptanceEligible).toBe(false);
            expect(negCrossEvent.canAutoRecordAcceptance).toBe(false);
            expect(negCrossEvent.errors.map((e) => e.code)).toContain(
              "CROSS_PLATFORM_SOS_ATTACHMENT_REUSE",
            );
          }
        }

        // Positive controls: same-event reread (obs + sr), multiple distinct attachments, async late scan
        const posSameEventReread = runRound9Case(
          (b) => {
            b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(
              toSnakeCaseApiEnvelope(
                makeSosWithAttachments([
                  makeUploadEntry(andAttUuid),
                  makeScanEntry(andAttUuid),
                  makeUploadEntry(
                    otherAttUuid,
                    "TL-AND-ATT-UP-2",
                    "TEST-DRIVER-01",
                    "2026-12-13T10:19:27Z",
                  ),
                  makeScanEntry(
                    otherAttUuid,
                    "TL-AND-ATT-SCAN-2",
                    "2026-12-13T10:19:43Z",
                  ),
                ]),
                "REQ-R27-SOS-POS-OBS",
                "2026-12-13T10:19:44Z",
              ),
            );
          },
          (attIdx, attPayload) => {
            if (attIdx !== 18) {
              return false;
            }
            Object.assign(
              attPayload.server_readback as Record<string, unknown>,
              toSnakeCaseApiEnvelope(
                makeSosWithAttachments([
                  makeUploadEntry(andAttUuid),
                  makeScanEntry(andAttUuid),
                ]),
                "REQ-R27-SOS-POS-SR",
                "2026-12-13T10:19:45Z",
              ),
            );
            return true;
          },
        );
        expect(posSameEventReread.errors).toEqual([]);
        expect(posSameEventReread.unverifiedItems).toEqual([]);
        expect(posSameEventReread.passed).toBe(true);
        expect(posSameEventReread.liveAcceptanceEligible).toBe(true);
        expect(posSameEventReread.canAutoRecordAcceptance).toBe(false);

        // Existing scan-before-upload & duplicate timelineId still fail
        const negScanEarly = placeScenarioPayload(
          18,
          "obs",
          makeSosWithAttachments([
            makeUploadEntry(andAttUuid),
            makeScanEntry(
              andAttUuid,
              "TL-AND-ATT-SCAN",
              "2026-12-13T10:19:25Z",
            ),
          ]),
          "REQ-R27-SOS-EARLY",
          "2026-12-13T10:19:45Z",
        );
        expect(negScanEarly.passed).toBe(false);

        const negDupTl = placeScenarioPayload(
          18,
          "obs",
          makeSosWithAttachments([
            makeUploadEntry(andAttUuid, "TL-DUP"),
            makeScanEntry(andAttUuid, "TL-DUP"),
          ]),
          "REQ-R27-SOS-DUP",
          "2026-12-13T10:19:45Z",
        );
        expect(negDupTl.passed).toBe(false);
      }, 30_000);

      it("2. verifies push delivery deviceId and bindingId against auth/cleanup ownership and blocks uncorrelatable IDs as unverified", () => {
        const androidAuthStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            { ...loginPayload, deviceId: "TEST-DEVICE-A" },
            "REQ-R27-AUTH-AND",
            "2026-12-13T10:11:40Z",
          ),
        );
        const iosAuthStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              ...loginPayload,
              driverId: "TEST-DRIVER-02",
              deviceId: "TEST-DEVICE-B",
              bindingId: "TEST-BIND-IOS-01",
              issuedAt: "2026-12-13T10:26:25Z",
            },
            "REQ-R27-AUTH-IOS",
            "2026-12-13T10:26:40Z",
          ),
        );
        const basePush = {
          pushEventId: "PUSH-ANDROID-001",
          deliveryStatus: "delivered",
          deliveredAt: "2026-12-13T10:18:05Z",
          deviceReceiptObserved: true,
          driverId: loginPayload.driverId,
          deviceId: "TEST-DEVICE-A",
          bindingId: loginPayload.bindingId,
        };

        const placePush = (
          placement: "client" | "obs" | "sr" | "row_root" | "att_root",
          payload: Record<string, unknown>,
          setupAuth = true,
        ) => {
          const env = toSnakeCaseApiEnvelope(
            payload,
            `REQ-R27-PUSH-${placement}`,
            "2026-12-13T10:18:25Z",
          );
          return runRound9Case(
            (b) => {
              if (setupAuth) {
                b.scenarios[2]!.observed_server_or_recipient = androidAuthStr;
                b.scenarios[3]!.observed_server_or_recipient = iosAuthStr;
                b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
                  toSnakeCaseApiEnvelope(
                    {
                      driverId: loginPayload.driverId,
                      deviceBindings: [
                        {
                          bindingId: loginPayload.bindingId,
                          deviceId: "TEST-DEVICE-A",
                          deviceLabel: null,
                          status: "revoked",
                          issuedAt: loginPayload.issuedAt,
                          refreshedAt: "2026-12-13T10:20:25Z",
                          revokedAt: "2026-12-13T10:20:25Z",
                        },
                        {
                          bindingId: "HIST-BIND-AND-00",
                          deviceId: "HIST-DEVICE-OLD",
                          deviceLabel: null,
                          status: "revoked",
                          issuedAt: "2026-12-12T08:00:00Z",
                          refreshedAt: "2026-12-12T09:00:00Z",
                          revokedAt: "2026-12-12T09:00:00Z",
                        },
                      ],
                      updatedAt: "2026-12-13T10:20:25Z",
                    },
                    "REQ-R27-CLN-AND",
                    "2026-12-13T10:20:30Z",
                  ),
                );
              }
              if (placement === "client") {
                b.scenarios[16]!.observed_client = JSON.stringify(env);
              } else if (placement === "obs") {
                b.scenarios[16]!.observed_server_or_recipient =
                  JSON.stringify(env);
              } else if (placement === "row_root") {
                Object.assign(b.scenarios[16]!, env);
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 16) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  env,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, env);
                return true;
              }
              return false;
            },
          );
        };

        for (const placement of [
          "client",
          "obs",
          "sr",
          "row_root",
          "att_root",
        ] as const) {
          const posPush = placePush(placement, basePush, true);
          expect(posPush.errors).toEqual([]);
          expect(posPush.unverifiedItems).toEqual([]);
          expect(posPush.passed).toBe(true);
          expect(posPush.liveAcceptanceEligible).toBe(true);
          expect(posPush.canAutoRecordAcceptance).toBe(false);

          for (const negMut of [
            { deviceId: "TEST-DEVICE-B" },
            { bindingId: "TEST-BIND-IOS-01" },
            { driverId: "TEST-DRIVER-02" },
          ]) {
            const negPush = placePush(
              placement,
              { ...basePush, ...negMut },
              true,
            );
            expect(negPush.passed).toBe(false);
            expect(negPush.liveAcceptanceEligible).toBe(false);
            expect(negPush.canAutoRecordAcceptance).toBe(false);
            expect(negPush.errors.length).toBeGreaterThan(0);
          }
        }

        // Uncorrelatable deviceId/bindingId when auth/cleanup has no structured bindings -> blocked unverified
        for (const unownedMut of [
          { deviceId: "TEST-DEVICE-UNOWNED", bindingId: undefined },
          { deviceId: undefined, bindingId: "TEST-BIND-UNOWNED" },
        ]) {
          const unverifiedPush = placePush(
            "obs",
            {
              pushEventId: "PUSH-ANDROID-001",
              deliveryStatus: "delivered",
              deliveredAt: "2026-12-13T10:18:05Z",
              deviceReceiptObserved: true,
              driverId: loginPayload.driverId,
              ...(unownedMut.deviceId ? { deviceId: unownedMut.deviceId } : {}),
              ...(unownedMut.bindingId
                ? { bindingId: unownedMut.bindingId }
                : {}),
            },
            false,
          );
          expect(unverifiedPush.passed).toBe(false);
          expect(unverifiedPush.liveAcceptanceEligible).toBe(false);
          expect(unverifiedPush.canAutoRecordAcceptance).toBe(false);
          expect(
            unverifiedPush.unverifiedItems.some(
              (u) =>
                u.code === "PUSH_DEVICE_BINDING_OWNERSHIP_UNVERIFIED" &&
                u.blocksLiveAcceptance,
            ),
          ).toBe(true);
        }

        // Device alias match without structured auth passes
        const posAliasFallback = placePush(
          "obs",
          {
            pushEventId: "PUSH-ANDROID-001",
            deliveryStatus: "delivered",
            deliveredAt: "2026-12-13T10:18:05Z",
            deviceReceiptObserved: true,
            deviceId: "driver-android-01",
          },
          false,
        );
        expect(posAliasFallback.errors).toEqual([]);
        expect(posAliasFallback.unverifiedItems).toEqual([]);
        expect(posAliasFallback.passed).toBe(true);
      }, 30_000);

      it("3. rejects SOS events linking a taskId to a different orderId and enforces cross-platform ref checks on unwrapped row/att roots while preserving dual-null unbound SOS", () => {
        const orderObsStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            taskEnvelopePayload,
            "REQ-R27-ORD-4",
            "2026-12-13T10:12:40Z",
          ),
        );
        const makeLinkedSos = (
          taskId: string | null | undefined,
          orderId: string | null | undefined,
        ) => {
          const s = makeReconciledOpsSos();
          if (taskId !== undefined) {
            s.event.taskId = taskId;
          }
          if (orderId !== undefined) {
            s.event.orderId = orderId;
          }
          return s;
        };

        for (const placement of [
          "obs",
          "sr",
          "row_root",
          "att_root",
        ] as const) {
          const posLinked = placeRowOrAttRootR27(
            18,
            placement,
            toSnakeCaseApiEnvelope(
              makeLinkedSos(
                taskEnvelopePayload.taskId,
                taskEnvelopePayload.orderId,
              ),
              `REQ-R27-SOS-LNK-POS-${placement}`,
              "2026-12-13T10:19:41Z",
            ),
            (b) => {
              b.scenarios[4]!.observed_server_or_recipient = orderObsStr;
            },
          );
          expect(posLinked.errors).toEqual([]);
          expect(posLinked.unverifiedItems).toEqual([]);
          expect(posLinked.passed).toBe(true);
          expect(posLinked.liveAcceptanceEligible).toBe(true);
          expect(posLinked.canAutoRecordAcceptance).toBe(false);

          const negOtherOrder = placeRowOrAttRootR27(
            18,
            placement,
            toSnakeCaseApiEnvelope(
              makeLinkedSos(taskEnvelopePayload.taskId, "TEST-ORDER-OTHER-004"),
              `REQ-R27-SOS-LNK-OTH-${placement}`,
              "2026-12-13T10:19:41Z",
            ),
            (b) => {
              b.scenarios[4]!.observed_server_or_recipient = orderObsStr;
            },
          );
          expect(negOtherOrder.passed).toBe(false);
          expect(negOtherOrder.liveAcceptanceEligible).toBe(false);
          expect(negOtherOrder.canAutoRecordAcceptance).toBe(false);
          expect(negOtherOrder.errors.length).toBeGreaterThan(0);

          const negIosOrder = placeRowOrAttRootR27(
            18,
            placement,
            toSnakeCaseApiEnvelope(
              makeLinkedSos(taskEnvelopePayload.taskId, "TEST-ORDER-IOS-001"),
              `REQ-R27-SOS-LNK-IOS-${placement}`,
              "2026-12-13T10:19:41Z",
            ),
            (b) => {
              b.scenarios[4]!.observed_server_or_recipient = orderObsStr;
            },
          );
          expect(negIosOrder.passed).toBe(false);
          expect(negIosOrder.liveAcceptanceEligible).toBe(false);
          expect(negIosOrder.canAutoRecordAcceptance).toBe(false);
          expect(negIosOrder.errors.length).toBeGreaterThan(0);

          const negIosOrderWithoutRow4 = placeRowOrAttRootR27(
            18,
            placement,
            toSnakeCaseApiEnvelope(
              makeLinkedSos(taskEnvelopePayload.taskId, "TEST-ORDER-IOS-001"),
              `REQ-R27-SOS-LNK-IOS-NO4-${placement}`,
              "2026-12-13T10:19:41Z",
            ),
          );
          expect(negIosOrderWithoutRow4.passed).toBe(false);
          expect(negIosOrderWithoutRow4.liveAcceptanceEligible).toBe(false);
          expect(negIosOrderWithoutRow4.canAutoRecordAcceptance).toBe(false);
          expect(negIosOrderWithoutRow4.errors.length).toBeGreaterThan(0);
        }

        // Dual null / unbound SOS remains allowed
        const posDualNull = placeRowOrAttRootR27(
          18,
          "obs",
          toSnakeCaseApiEnvelope(
            makeLinkedSos(null, null),
            "REQ-R27-SOS-NULL",
            "2026-12-13T10:19:41Z",
          ),
          (b) => {
            b.scenarios[4]!.observed_server_or_recipient = orderObsStr;
          },
        );
        expect(posDualNull.errors).toEqual([]);
        expect(posDualNull.unverifiedItems).toEqual([]);
        expect(posDualNull.passed).toBe(true);
      }, 30_000);

      it("4. checks both sr.observed_at_utc and meta.timestamp against inner sr timestamps while allowing equal, later, and flat readbacks", () => {
        const negAuthSrBeforeIssued = runRound9Case(undefined, (idx, p) => {
          if (idx !== 2) {
            return false;
          }
          const sr = p.server_readback as Record<string, unknown>;
          Object.assign(
            sr,
            toSnakeCaseApiEnvelope(
              loginPayload,
              "REQ-R27-SR-AUTH-EARLY",
              "2026-12-13T10:11:40Z",
            ),
          );
          sr.observed_at_utc = "2026-12-13T10:11:10Z";
          return true;
        });
        expect(negAuthSrBeforeIssued.passed).toBe(false);
        expect(negAuthSrBeforeIssued.liveAcceptanceEligible).toBe(false);
        expect(negAuthSrBeforeIssued.canAutoRecordAcceptance).toBe(false);
        expect(negAuthSrBeforeIssued.errors.length).toBeGreaterThan(0);

        const sosWithScan = makeReconciledOpsSos();
        sosWithScan.timeline.push(
          {
            timelineId: "TL-AND-ATT-UP",
            sosEventId: "SOS-ANDROID-001",
            eventType: "attachment_uploaded",
            actorType: "driver",
            actorId: "TEST-DRIVER-01",
            occurredAt: "2026-12-13T10:19:26Z",
            recordedAt: "2026-12-13T10:19:26Z",
            payload: {
              attachmentId: "33333333-4444-4555-8666-777777777777",
              attachmentType: "photo",
              objectKey: "sos/SOS-ANDROID-001/att-01.jpg",
              contentType: "image/jpeg",
              fileSize: 1024,
            },
          },
          {
            timelineId: "TL-AND-ATT-SCAN",
            sosEventId: "SOS-ANDROID-001",
            eventType: "attachment_scan_updated",
            actorType: "system",
            actorId: "clamav-managed-scanner",
            occurredAt: "2026-12-13T10:19:42Z",
            recordedAt: "2026-12-13T10:19:42Z",
            payload: {
              attachmentId: "33333333-4444-4555-8666-777777777777",
              scanStatus: "clean",
              scannerProvider: "clamav-managed-scanner",
              scanReason: null,
              scanAttemptCount: 1,
              failClosed: false,
            },
          },
        );
        const negSosSrBeforeScan = runRound9Case(undefined, (idx, p) => {
          if (idx !== 18) {
            return false;
          }
          const sr = p.server_readback as Record<string, unknown>;
          Object.assign(
            sr,
            toSnakeCaseApiEnvelope(
              sosWithScan,
              "REQ-R27-SR-SOS-EARLY",
              "2026-12-13T10:19:45Z",
            ),
          );
          sr.observed_at_utc = "2026-12-13T10:19:40Z";
          return true;
        });
        expect(negSosSrBeforeScan.passed).toBe(false);
        expect(negSosSrBeforeScan.liveAcceptanceEligible).toBe(false);
        expect(negSosSrBeforeScan.canAutoRecordAcceptance).toBe(false);
        expect(negSosSrBeforeScan.errors.length).toBeGreaterThan(0);

        // Positives: equal timestamp, later observed_at_utc, and flat sr
        for (const [obsAt, metaTs] of [
          ["2026-12-13T10:11:40Z", "2026-12-13T10:11:40Z"],
          ["2026-12-13T10:11:45Z", "2026-12-13T10:11:40Z"],
        ] as const) {
          const posAuthSr = runRound9Case(undefined, (idx, p) => {
            if (idx !== 2) {
              return false;
            }
            const sr = p.server_readback as Record<string, unknown>;
            Object.assign(
              sr,
              toSnakeCaseApiEnvelope(loginPayload, "REQ-R27-SR-POS", metaTs),
            );
            sr.observed_at_utc = obsAt;
            return true;
          });
          expect(posAuthSr.errors).toEqual([]);
          expect(posAuthSr.unverifiedItems).toEqual([]);
          expect(posAuthSr.passed).toBe(true);
        }

        const posFlatSr = runRound9Case(undefined, (idx, p) => {
          if (idx !== 2) {
            return false;
          }
          const sr = p.server_readback as Record<string, unknown>;
          Object.assign(sr, deepToSnake(loginPayload));
          return true;
        });
        expect(posFlatSr.errors).toEqual([]);
        expect(posFlatSr.passed).toBe(true);
      }, 30_000);

      it("5. rejects client copies of embedded row/attachment root envelopes (exact or deepToCamelCase(data)) while preserving independent provenance", () => {
        const fixtures = [
          {
            idx: 2,
            payload: loginPayload,
            reqId: "REQ-R27-ROOT-2",
            ts: "2026-12-13T10:11:40Z",
            cliTs: "2026-12-13T10:11:36Z",
          },
          {
            idx: 4,
            payload: taskEnvelopePayload,
            reqId: "REQ-R27-ROOT-4",
            ts: "2026-12-13T10:12:40Z",
            cliTs: "2026-12-13T10:12:35Z",
          },
          {
            idx: 6,
            payload: makeRichOrderTask().task,
            reqId: "REQ-R27-ROOT-6",
            ts: "2026-12-13T10:13:40Z",
            cliTs: "2026-12-13T10:13:35Z",
          },
          {
            idx: 18,
            payload: makeReconciledOpsSos(),
            reqId: "REQ-R27-ROOT-18",
            ts: "2026-12-13T10:19:41Z",
            cliTs: "2026-12-13T10:19:40Z",
          },
        ] as const;

        for (const { idx, payload, reqId, ts, cliTs } of fixtures) {
          const envA = toSnakeCaseApiEnvelope(payload, reqId, ts);
          const envAStr = JSON.stringify(envA);
          const camelDataStr = JSON.stringify(deepToCamelCaseR27(envA.data));

          for (const placement of ["row_root", "att_root"] as const) {
            for (const clientVariant of [envAStr, camelDataStr]) {
              const negCopy = placeRowOrAttRootR27(
                idx,
                placement,
                envA,
                (b) => {
                  b.scenarios[idx]!.observed_client = clientVariant;
                },
              );
              expect(negCopy.passed).toBe(false);
              expect(negCopy.liveAcceptanceEligible).toBe(false);
              expect(negCopy.canAutoRecordAcceptance).toBe(false);
              expect(negCopy.errors.map((e) => e.code)).toContain(
                "REUSED_SCENARIO_OBSERVATION",
              );
            }

            const posPlainClient = placeRowOrAttRootR27(idx, placement, envA);
            expect(posPlainClient.errors).toEqual([]);
            expect(posPlainClient.unverifiedItems).toEqual([]);
            expect(posPlainClient.passed).toBe(true);
            expect(posPlainClient.liveAcceptanceEligible).toBe(true);
            expect(posPlainClient.canAutoRecordAcceptance).toBe(false);

            const posIndependentClient = placeRowOrAttRootR27(
              idx,
              placement,
              envA,
              (b) => {
                b.scenarios[idx]!.observed_client = JSON.stringify(
                  toCamelApiEnvelopeR27(payload, `${reqId}-CLI`, cliTs),
                );
              },
            );
            expect(posIndependentClient.errors).toEqual([]);
            expect(posIndependentClient.unverifiedItems).toEqual([]);
            expect(posIndependentClient.passed).toBe(true);
            expect(posIndependentClient.liveAcceptanceEligible).toBe(true);
            expect(posIndependentClient.canAutoRecordAcceptance).toBe(false);
          }
        }
      }, 30_000);
    });

    describe("Round-28 Codex review remediations", () => {
      const snakeToCamelR28 = (key: string): string =>
        key.replace(/_([a-z])/g, (_m, letter: string) => letter.toUpperCase());

      const deepToCamelCaseR28 = (value: unknown): unknown => {
        if (Array.isArray(value)) {
          return value.map((item) => deepToCamelCaseR28(item));
        }
        if (value && typeof value === "object") {
          return Object.fromEntries(
            Object.entries(value).map(([key, nestedValue]) => [
              snakeToCamelR28(key),
              deepToCamelCaseR28(nestedValue),
            ]),
          );
        }
        return value;
      };

      const toCamelApiEnvelopeR28 = (
        data: unknown,
        requestId: string,
        timestamp: string,
      ): Record<string, unknown> => ({
        data,
        meta: {
          requestId,
          timestamp,
        },
      });

      it("1. rejects same-scenario client copies across detail containers, flat { ...data, meta }, and flat data in row_root/att_root/server_readback while preserving text clients, distinct dual envelopes, and distinct business fields", () => {
        const fixtures = [
          {
            idx: 2,
            detailKey: "auth_keyboard_detail" as const,
            payload: loginPayload as Record<string, unknown>,
            reqId: "REQ-R28-CP-2",
            ts: "2026-12-13T10:11:40Z",
            cliTs: "2026-12-13T10:11:36Z",
            extraServerBusinessField: { sessionVerified: true },
          },
          {
            idx: 4,
            detailKey: null,
            payload: taskEnvelopePayload as Record<string, unknown>,
            reqId: "REQ-R28-CP-4",
            ts: "2026-12-13T10:12:40Z",
            cliTs: "2026-12-13T10:12:35Z",
            extraServerBusinessField: { updatedAt: "2026-12-13T10:12:40Z" },
          },
          {
            idx: 6,
            detailKey: null,
            payload: makeRichOrderTask().task as Record<string, unknown>,
            reqId: "REQ-R28-CP-6",
            ts: "2026-12-13T10:13:40Z",
            cliTs: "2026-12-13T10:13:35Z",
            extraServerBusinessField: { updatedAt: "2026-12-13T10:13:40Z" },
          },
          {
            idx: 18,
            detailKey: "sos_detail" as const,
            payload: makeReconciledOpsSos() as unknown as Record<
              string,
              unknown
            >,
            reqId: "REQ-R28-CP-18",
            ts: "2026-12-13T10:19:41Z",
            cliTs: "2026-12-13T10:19:40Z",
            extraServerBusinessField: {
              wonAcknowledgement: true,
            },
          },
        ] as const;

        const placeServerMerge = (
          idx: number,
          placement:
            | "row_detail"
            | "att_detail"
            | "row_root"
            | "att_root"
            | "sr",
          detailKey: "auth_keyboard_detail" | "sos_detail" | null,
          mergedObj: Record<string, unknown>,
          setupBundle?: (b: DriverLiveEvidenceBundleInput) => void,
        ) =>
          runRound9Case(
            (b) => {
              setupBundle?.(b);
              if (placement === "row_root") {
                Object.assign(b.scenarios[idx]!, mergedObj);
              } else if (placement === "row_detail" && detailKey) {
                Object.assign(
                  b.scenarios[idx]![detailKey] as unknown as Record<
                    string,
                    unknown
                  >,
                  mergedObj,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== idx) {
                return false;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, mergedObj);
                return true;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  mergedObj,
                );
                return true;
              }
              if (placement === "att_detail" && detailKey) {
                Object.assign(
                  attPayload[detailKey] as Record<string, unknown>,
                  mergedObj,
                );
                return true;
              }
              return false;
            },
          );

        for (const {
          idx,
          detailKey,
          payload,
          reqId,
          ts,
          cliTs,
          extraServerBusinessField,
        } of fixtures) {
          const envA = toSnakeCaseApiEnvelope(payload, reqId, ts);
          const envAStr = JSON.stringify(envA);
          const envAData = envA.data as Record<string, unknown>;
          const camelDataStr = JSON.stringify(deepToCamelCaseR28(envAData));
          const flatDataWithMeta: Record<string, unknown> = {
            ...envAData,
            meta: envA.meta,
          };

          // 1a. [2]/[18] A merged into auth_keyboard_detail / sos_detail with client = A or deepToCamelCase(A.data) (4 cases + att_detail)
          if (detailKey !== null) {
            for (const detailPlacement of [
              "row_detail",
              "att_detail",
            ] as const) {
              for (const clientVariant of [envAStr, camelDataStr]) {
                const negDetail = placeServerMerge(
                  idx,
                  detailPlacement,
                  detailKey,
                  envA,
                  (b) => {
                    b.scenarios[idx]!.observed_client = clientVariant;
                  },
                );
                expect(negDetail.passed).toBe(false);
                expect(negDetail.liveAcceptanceEligible).toBe(false);
                expect(negDetail.canAutoRecordAcceptance).toBe(false);
                expect(negDetail.errors.map((e) => e.code)).toContain(
                  "REUSED_SCENARIO_OBSERVATION",
                );
              }

              if (detailPlacement === "row_detail") {
                const posDetailText = placeServerMerge(
                  idx,
                  detailPlacement,
                  detailKey,
                  envA,
                );
                expect(posDetailText.errors).toEqual([]);
                expect(posDetailText.unverifiedItems).toEqual([]);
                expect(posDetailText.passed).toBe(true);

                const posDetailIndep = placeServerMerge(
                  idx,
                  detailPlacement,
                  detailKey,
                  envA,
                  (b) => {
                    b.scenarios[idx]!.observed_client = JSON.stringify(
                      toCamelApiEnvelopeR28(payload, `${reqId}-CLI`, cliTs),
                    );
                  },
                );
                expect(posDetailIndep.errors).toEqual([]);
                expect(posDetailIndep.unverifiedItems).toEqual([]);
                expect(posDetailIndep.passed).toBe(true);
              }
            }
          }

          // 1b. All 4 scenarios: { ...A.data, meta: A.meta } merged into row_root or att_root with client = A (8 cases)
          for (const placement of ["row_root", "att_root"] as const) {
            const negFlatWithMeta = placeServerMerge(
              idx,
              placement,
              detailKey,
              flatDataWithMeta,
              (b) => {
                b.scenarios[idx]!.observed_client = envAStr;
              },
            );
            expect(negFlatWithMeta.passed).toBe(false);
            expect(negFlatWithMeta.liveAcceptanceEligible).toBe(false);
            expect(negFlatWithMeta.canAutoRecordAcceptance).toBe(false);
            expect(negFlatWithMeta.errors.map((e) => e.code)).toContain(
              "REUSED_SCENARIO_OBSERVATION",
            );

            const posFlatMetaText = placeServerMerge(
              idx,
              placement,
              detailKey,
              flatDataWithMeta,
            );
            expect(posFlatMetaText.errors).toEqual([]);
            expect(posFlatMetaText.passed).toBe(true);

            const posFlatMetaIndep = placeServerMerge(
              idx,
              placement,
              detailKey,
              flatDataWithMeta,
              (b) => {
                b.scenarios[idx]!.observed_client = JSON.stringify(
                  toCamelApiEnvelopeR28(payload, `${reqId}-CLI`, cliTs),
                );
              },
            );
            expect(posFlatMetaIndep.errors).toEqual([]);
            expect(posFlatMetaIndep.passed).toBe(true);
          }

          // 1c. All 4 scenarios: A.data merged directly into row_root, att_root, or sr with client = deepToCamelCase(A.data) (12 cases)
          for (const placement of ["row_root", "att_root", "sr"] as const) {
            const negFlatData = placeServerMerge(
              idx,
              placement,
              detailKey,
              envAData,
              (b) => {
                b.scenarios[idx]!.observed_client = camelDataStr;
              },
            );
            expect(negFlatData.passed).toBe(false);
            expect(negFlatData.liveAcceptanceEligible).toBe(false);
            expect(negFlatData.canAutoRecordAcceptance).toBe(false);
            expect(negFlatData.errors.map((e) => e.code)).toContain(
              "REUSED_SCENARIO_OBSERVATION",
            );

            const posFlatDataText = placeServerMerge(
              idx,
              placement,
              detailKey,
              envAData,
            );
            expect(posFlatDataText.errors).toEqual([]);
            expect(posFlatDataText.passed).toBe(true);

            // Extra distinct business data on server container passes (complete business data comparison, not shared-keys-only)
            const extraSnake = deepToSnake(extraServerBusinessField) as Record<
              string,
              unknown
            >;
            const posDistinctBusiness = placeServerMerge(
              idx,
              placement,
              detailKey,
              { ...envAData, ...extraSnake },
              (b) => {
                b.scenarios[idx]!.observed_client = camelDataStr;
              },
            );
            expect(posDistinctBusiness.errors).toEqual([]);
            expect(posDistinctBusiness.unverifiedItems).toEqual([]);
            expect(posDistinctBusiness.passed).toBe(true);
            expect(posDistinctBusiness.canAutoRecordAcceptance).toBe(false);
          }
        }
      }, 60_000);

      it("2. enforces explicit driverId, deviceId, and bindingId ownership and types inside pushDetail/push_detail across all 6 placements while preserving legal omission, aliases, and historical revocations", () => {
        const androidAuthStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            loginPayload,
            "REQ-R28-AUTH-AND",
            "2026-12-13T10:11:40Z",
          ),
        );
        const iosAuthStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              ...loginPayload,
              driverId: "TEST-DRIVER-02",
              deviceId: "TEST-DEVICE-B",
              bindingId: "TEST-BIND-IOS-01",
              issuedAt: "2026-12-13T10:26:25Z",
            },
            "REQ-R28-AUTH-IOS",
            "2026-12-13T10:26:40Z",
          ),
        );

        const baseD: Record<string, unknown> = {
          pushEventId: "PUSH-ANDROID-001",
          serverEventCorrelated: true,
          deviceReceiptObserved: true,
          driverId: loginPayload.driverId,
          deviceId: loginPayload.deviceId,
          bindingId: loginPayload.bindingId,
        };

        const placePushDetail = (
          placement:
            | "client"
            | "obs"
            | "row_root"
            | "att_root"
            | "sr"
            | "push_detail",
          detailObj: Record<string, unknown>,
          customLoginDeviceId?: string,
        ) => {
          const authAnd = customLoginDeviceId
            ? JSON.stringify(
                toSnakeCaseApiEnvelope(
                  { ...loginPayload, deviceId: customLoginDeviceId },
                  "REQ-R28-AUTH-AND-ALIAS",
                  "2026-12-13T10:11:40Z",
                ),
              )
            : androidAuthStr;
          const env = toSnakeCaseApiEnvelope(
            { pushDetail: detailObj },
            `REQ-R28-PUSH-${placement}`,
            "2026-12-13T10:18:25Z",
          );
          return runRound9Case(
            (b) => {
              b.scenarios[2]!.observed_server_or_recipient = authAnd;
              b.scenarios[3]!.observed_server_or_recipient = iosAuthStr;
              if (placement === "client") {
                b.scenarios[16]!.observed_client = JSON.stringify(env);
              } else if (placement === "obs") {
                b.scenarios[16]!.observed_server_or_recipient =
                  JSON.stringify(env);
              } else if (placement === "row_root") {
                Object.assign(b.scenarios[16]!, env);
              } else if (placement === "push_detail") {
                Object.assign(
                  b.scenarios[16]!.push_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  deepToSnake(detailObj) as Record<string, unknown>,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 16) {
                return false;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, env);
                return true;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  env,
                );
                return true;
              }
              return false;
            },
          );
        };

        const placements = [
          "client",
          "obs",
          "row_root",
          "att_root",
          "sr",
          "push_detail",
        ] as const;

        for (const placement of placements) {
          const posPush = placePushDetail(placement, baseD);
          expect(posPush.errors).toEqual([]);
          expect(posPush.unverifiedItems).toEqual([]);
          expect(posPush.passed).toBe(true);
          expect(posPush.liveAcceptanceEligible).toBe(true);
          expect(posPush.canAutoRecordAcceptance).toBe(false);

          for (const negMut of [
            { driverId: "TEST-DRIVER-02" },
            { deviceId: null },
            { bindingId: [] },
          ] as const) {
            const negPush = placePushDetail(placement, {
              ...baseD,
              ...negMut,
            });
            expect(negPush.passed).toBe(false);
            expect(negPush.liveAcceptanceEligible).toBe(false);
            expect(negPush.canAutoRecordAcceptance).toBe(false);
            expect(negPush.errors.length).toBeGreaterThan(0);
          }
        }

        // Legal omission of driverId/deviceId/bindingId in push_detail + alias + historical revocations pass
        const posAliasAndHistorical = runRound9Case((b) => {
          b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              { ...loginPayload, deviceId: "TEST-DEVICE-A" },
              "REQ-R28-AUTH-ALIAS",
              "2026-12-13T10:11:40Z",
            ),
          );
          b.scenarios[3]!.observed_server_or_recipient = iosAuthStr;
          b.scenarios[20]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              {
                driverId: loginPayload.driverId,
                deviceBindings: [
                  {
                    bindingId: loginPayload.bindingId,
                    deviceId: "TEST-DEVICE-A",
                    deviceLabel: null,
                    status: "revoked",
                    issuedAt: loginPayload.issuedAt,
                    refreshedAt: "2026-12-13T10:20:25Z",
                    revokedAt: "2026-12-13T10:20:25Z",
                  },
                  {
                    bindingId: "HIST-BIND-AND-00",
                    deviceId: "HIST-DEVICE-OLD",
                    deviceLabel: null,
                    status: "revoked",
                    issuedAt: "2026-12-12T08:00:00Z",
                    refreshedAt: "2026-12-12T09:00:00Z",
                    revokedAt: "2026-12-12T09:00:00Z",
                  },
                ],
                updatedAt: "2026-12-13T10:20:25Z",
              },
              "REQ-R28-CLN-HIST",
              "2026-12-13T10:20:30Z",
            ),
          );
        });
        expect(posAliasAndHistorical.errors).toEqual([]);
        expect(posAliasAndHistorical.unverifiedItems).toEqual([]);
        expect(posAliasAndHistorical.passed).toBe(true);

        const posCustomAliasPush = placePushDetail(
          "obs",
          { ...baseD, deviceId: "TEST-DEVICE-A" },
          "TEST-DEVICE-A",
        );
        expect(posCustomAliasPush.errors).toEqual([]);
        expect(posCustomAliasPush.passed).toBe(true);
      }, 45_000);

      it("3. merges same-event SOS task/order links across observations to reject split conflicts while avoiding synthetic_task_event_ref self-linking when orderId is omitted", () => {
        const orderObsStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            taskEnvelopePayload,
            "REQ-R28-ORD-4",
            "2026-12-13T10:12:40Z",
          ),
        );
        const makeSosWithEventFields = (fields: Record<string, unknown>) => {
          const s = makeReconciledOpsSos();
          Object.assign(s.event, fields);
          return s;
        };

        const placeSecondSos = (
          placement: "sr" | "row_root" | "att_root" | "sos_detail",
          secondSos: ReturnType<typeof makeReconciledOpsSos>,
        ) => {
          const obsEnvStr = JSON.stringify(
            toSnakeCaseApiEnvelope(
              makeSosWithEventFields({ taskId: taskEnvelopePayload.taskId }),
              "REQ-R28-SOS-SPLIT-1",
              "2026-12-13T10:19:41Z",
            ),
          );
          const secondEnv = toSnakeCaseApiEnvelope(
            secondSos,
            `REQ-R28-SOS-SPLIT-2-${placement}`,
            "2026-12-13T10:19:43Z",
          );
          return runRound9Case(
            (b) => {
              b.scenarios[4]!.observed_server_or_recipient = orderObsStr;
              b.scenarios[18]!.observed_server_or_recipient = obsEnvStr;
              if (placement === "row_root") {
                Object.assign(b.scenarios[18]!, secondEnv);
              } else if (placement === "sos_detail") {
                Object.assign(
                  b.scenarios[18]!.sos_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  secondEnv,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 18) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  secondEnv,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, secondEnv);
                return true;
              }
              return false;
            },
          );
        };

        // 3a. Split taskId (obs) + conflicting/null orderId (sr/row_root/att_root/sos_detail) -> 8 cases fail
        for (const placement of [
          "sr",
          "row_root",
          "att_root",
          "sos_detail",
        ] as const) {
          for (const badOrderId of ["TEST-ORDER-OTHER-004", null] as const) {
            const negSplit = placeSecondSos(
              placement,
              makeSosWithEventFields({ orderId: badOrderId }),
            );
            expect(negSplit.passed).toBe(false);
            expect(negSplit.liveAcceptanceEligible).toBe(false);
            expect(negSplit.canAutoRecordAcceptance).toBe(false);
            expect(negSplit.errors.map((e) => e.code)).toContain(
              "SOS_TASK_ORDER_MISMATCH",
            );
          }

          const posSplitMatch = placeSecondSos(
            placement,
            makeSosWithEventFields({ orderId: taskEnvelopePayload.orderId }),
          );
          expect(posSplitMatch.errors).toEqual([]);
          expect(posSplitMatch.unverifiedItems).toEqual([]);
          expect(posSplitMatch.passed).toBe(true);
        }

        // 3b. UUID taskId in [4].obs with orderId omitted + [18] linking taskId=u -> orderId=T.orderId must PASS (4 cases)
        const u = "fa9d39b3-47de-4303-a484-fd2fccccc501";
        const taskWithoutOrderId: Record<string, unknown> = {
          ...taskEnvelopePayload,
          taskId: u,
        };
        delete taskWithoutOrderId.orderId;
        const row4UuidObsStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            taskWithoutOrderId,
            "REQ-R28-ORD-UUID",
            "2026-12-13T10:12:40Z",
          ),
        );
        const sosLinkedUuidEnv = toSnakeCaseApiEnvelope(
          makeSosWithEventFields({
            taskId: u,
            orderId: taskEnvelopePayload.orderId,
          }),
          "REQ-R28-SOS-UUID",
          "2026-12-13T10:19:41Z",
        );

        for (const placement of [
          "obs",
          "sr",
          "row_root",
          "att_root",
        ] as const) {
          const posUuid = runRound9Case(
            (b) => {
              replaceTargetRefWithUuid(b, 4, u);
              b.scenarios[4]!.observed_server_or_recipient = row4UuidObsStr;
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient =
                  JSON.stringify(sosLinkedUuidEnv);
              } else if (placement === "row_root") {
                Object.assign(b.scenarios[18]!, sosLinkedUuidEnv);
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 18) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  sosLinkedUuidEnv,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, sosLinkedUuidEnv);
                return true;
              }
              return false;
            },
          );
          expect(posUuid.errors).toEqual([]);
          expect(posUuid.unverifiedItems).toEqual([]);
          expect(posUuid.passed).toBe(true);
          expect(posUuid.liveAcceptanceEligible).toBe(true);
          expect(posUuid.canAutoRecordAcceptance).toBe(false);
        }
      }, 45_000);

      it("4. checks meta.timestamp simultaneously with observed_at_utc on flat server_readback while preserving no-meta and later readbacks", () => {
        const androidAuthStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            loginPayload,
            "REQ-R28-SR-AUTH-AND",
            "2026-12-13T10:11:40Z",
          ),
        );
        const iosAuthStr = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              ...loginPayload,
              driverId: "TEST-DRIVER-02",
              deviceId: "TEST-DEVICE-B",
              bindingId: "TEST-BIND-IOS-01",
              issuedAt: "2026-12-13T10:26:25Z",
            },
            "REQ-R28-SR-AUTH-IOS",
            "2026-12-13T10:26:40Z",
          ),
        );
        const sosB = makeReconciledOpsSos();
        sosB.timeline.push(
          {
            timelineId: "TL-AND-ATT-UP",
            sosEventId: "SOS-ANDROID-001",
            eventType: "attachment_uploaded",
            actorType: "driver",
            actorId: "TEST-DRIVER-01",
            occurredAt: "2026-12-13T10:19:26Z",
            recordedAt: "2026-12-13T10:19:26Z",
            payload: {
              attachmentId: "a2b3c4d5-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
              attachmentType: "photo",
              objectKey: "sos/SOS-ANDROID-001/att-01.jpg",
              contentType: "image/jpeg",
              fileSize: 1024,
            },
          },
          {
            timelineId: "TL-AND-ATT-SCAN",
            sosEventId: "SOS-ANDROID-001",
            eventType: "attachment_scan_updated",
            actorType: "system",
            actorId: "clamav-managed-scanner",
            occurredAt: "2026-12-13T10:19:42Z",
            recordedAt: "2026-12-13T10:19:42Z",
            payload: {
              attachmentId: "a2b3c4d5-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
              scanStatus: "clean",
              scannerProvider: "clamav-managed-scanner",
              scanReason: null,
              scanAttemptCount: 1,
              failClosed: false,
            },
          },
        );
        const pushFlatPayload = {
          pushEventId: "PUSH-ANDROID-001",
          deviceReceiptObserved: true,
          driverId: loginPayload.driverId,
          deviceId: loginPayload.deviceId,
          bindingId: loginPayload.bindingId,
          deliveryStatus: "delivered",
          deliveredAt: "2026-12-13T10:18:05Z",
        };

        const runFlatSrMetaCase = (
          idx: 2 | 16 | 18,
          payload: unknown,
          metaTs: string,
          srObsAt: string,
          withMeta = true,
        ) => {
          const env = toSnakeCaseApiEnvelope(
            payload,
            `REQ-R28-FLAT-SR-${idx}-${metaTs}`,
            metaTs,
          );
          const envData = env.data as Record<string, unknown>;
          return runRound9Case(
            (b) => {
              b.scenarios[2]!.observed_server_or_recipient = androidAuthStr;
              b.scenarios[3]!.observed_server_or_recipient = iosAuthStr;
            },
            (attIdx, attPayload) => {
              if (attIdx !== idx) {
                return false;
              }
              const sr = attPayload.server_readback as Record<string, unknown>;
              Object.assign(
                sr,
                withMeta ? { ...envData, meta: env.meta } : envData,
              );
              sr.observed_at_utc = srObsAt;
              return true;
            },
          );
        };

        const negCases = [
          {
            idx: 2 as const,
            payload: loginPayload,
            metaTs: "2026-12-13T10:11:10Z",
            srObsAt: "2026-12-13T10:11:45Z",
          },
          {
            idx: 18 as const,
            payload: sosB,
            metaTs: "2026-12-13T10:19:40Z",
            srObsAt: "2026-12-13T10:19:45Z",
          },
          {
            idx: 16 as const,
            payload: pushFlatPayload,
            metaTs: "2026-12-13T10:18:01Z",
            srObsAt: "2026-12-13T10:18:45Z",
          },
        ] as const;

        for (const c of negCases) {
          const negRes = runFlatSrMetaCase(
            c.idx,
            c.payload,
            c.metaTs,
            c.srObsAt,
          );
          expect(negRes.passed).toBe(false);
          expect(negRes.liveAcceptanceEligible).toBe(false);
          expect(negRes.canAutoRecordAcceptance).toBe(false);
          expect(negRes.errors.length).toBeGreaterThan(0);
        }

        const posCases = [
          {
            idx: 2 as const,
            payload: loginPayload,
            metaTs: "2026-12-13T10:11:40Z",
            srObsAt: "2026-12-13T10:11:45Z",
          },
          {
            idx: 18 as const,
            payload: sosB,
            metaTs: "2026-12-13T10:19:43Z",
            srObsAt: "2026-12-13T10:19:45Z",
          },
          {
            idx: 16 as const,
            payload: pushFlatPayload,
            metaTs: "2026-12-13T10:18:25Z",
            srObsAt: "2026-12-13T10:18:45Z",
          },
        ] as const;

        for (const c of posCases) {
          const posWithMeta = runFlatSrMetaCase(
            c.idx,
            c.payload,
            c.metaTs,
            c.srObsAt,
            true,
          );
          expect(posWithMeta.errors).toEqual([]);
          expect(posWithMeta.unverifiedItems).toEqual([]);
          expect(posWithMeta.passed).toBe(true);

          const posNoMeta = runFlatSrMetaCase(
            c.idx,
            c.payload,
            c.metaTs,
            c.srObsAt,
            false,
          );
          expect(posNoMeta.errors).toEqual([]);
          expect(posNoMeta.unverifiedItems).toEqual([]);
          expect(posNoMeta.passed).toBe(true);
        }
      }, 45_000);

      it("5. enforces immutable SOS timeline facts, single upload per attachment, and clean-scan failClosed consistency across rereads while preserving identical rereads, new attachments, and late scans", () => {
        const attId1 = "a2b3c4d5-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
        const attId2 = "edfee5fd-a1a3-42ae-a472-aacf67ee2b2c";

        const makeUpload = (
          attId: string,
          tlId = "TL-AND-ATT-UP",
          ts = "2026-12-13T10:19:26Z",
        ): Record<string, unknown> => ({
          timelineId: tlId,
          sosEventId: "SOS-ANDROID-001",
          eventType: "attachment_uploaded",
          actorType: "driver",
          actorId: "TEST-DRIVER-01",
          occurredAt: ts,
          recordedAt: ts,
          payload: {
            attachmentId: attId,
            attachmentType: "photo",
            objectKey: `sos/SOS-ANDROID-001/${tlId}.jpg`,
            contentType: "image/jpeg",
            fileSize: 1024,
          },
        });

        const makeScan = (
          attId: string,
          tlId = "TL-AND-ATT-SCAN",
          ts = "2026-12-13T10:19:42Z",
          failClosed = false,
        ): Record<string, unknown> => ({
          timelineId: tlId,
          sosEventId: "SOS-ANDROID-001",
          eventType: "attachment_scan_updated",
          actorType: "system",
          actorId: "clamav-managed-scanner",
          occurredAt: ts,
          recordedAt: ts,
          payload: {
            attachmentId: attId,
            scanStatus: "clean",
            scannerProvider: "clamav-managed-scanner",
            scanReason: null,
            scanAttemptCount: 1,
            failClosed,
          },
        });

        const makeBaseB = () => {
          const s = makeReconciledOpsSos();
          s.timeline.push(makeUpload(attId1), makeScan(attId1));
          return s;
        };

        const runSosRereadCase = (
          placement: "sr" | "row_root" | "att_root" | "sos_detail",
          obsSos: ReturnType<typeof makeReconciledOpsSos>,
          secondSos: ReturnType<typeof makeReconciledOpsSos>,
        ) => {
          const obsEnvStr = JSON.stringify(
            toSnakeCaseApiEnvelope(
              obsSos,
              "REQ-R28-SOS-OBS",
              "2026-12-13T10:19:44Z",
            ),
          );
          const secondEnv = toSnakeCaseApiEnvelope(
            secondSos,
            `REQ-R28-SOS-REREAD-${placement}`,
            "2026-12-13T10:19:45Z",
          );
          return runRound9Case(
            (b) => {
              b.scenarios[18]!.observed_server_or_recipient = obsEnvStr;
              if (placement === "row_root") {
                Object.assign(b.scenarios[18]!, secondEnv);
              } else if (placement === "sos_detail") {
                Object.assign(
                  b.scenarios[18]!.sos_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  secondEnv,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 18) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  secondEnv,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, secondEnv);
                return true;
              }
              return false;
            },
          );
        };

        const mutators: Array<
          (s: ReturnType<typeof makeReconciledOpsSos>) => void
        > = [
          // 1. Change both attachmentId entries to attId2
          (s) => {
            for (const entry of s.timeline) {
              const ev = String(entry.eventType);
              if (
                ev === "attachment_uploaded" ||
                ev === "attachment_scan_updated"
              ) {
                (entry.payload as Record<string, unknown>).attachmentId =
                  attId2;
              }
            }
          },
          // 2. Change upload occurredAt to 10:19:25Z
          (s) => {
            const up = s.timeline.find(
              (e) => e.eventType === "attachment_uploaded",
            )!;
            up.occurredAt = "2026-12-13T10:19:25Z";
          },
          // 3. Change scan occurredAt to 10:19:41Z
          (s) => {
            const sc = s.timeline.find(
              (e) => e.eventType === "attachment_scan_updated",
            )!;
            sc.occurredAt = "2026-12-13T10:19:41Z";
          },
          // 4. Clean scan with failClosed: true
          (s) => {
            const sc = s.timeline.find(
              (e) => e.eventType === "attachment_scan_updated",
            )!;
            (sc.payload as Record<string, unknown>).failClosed = true;
          },
          // 5. Duplicate attachment_uploaded for same attachmentId with only new timelineId
          (s) => {
            s.timeline.push(makeUpload(attId1, "TL-AND-ATT-UP-DUP"));
          },
        ];

        for (const placement of [
          "sr",
          "row_root",
          "att_root",
          "sos_detail",
        ] as const) {
          for (const mutate of mutators) {
            const mutated = makeBaseB();
            mutate(mutated);
            const negRes = runSosRereadCase(placement, makeBaseB(), mutated);
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }

          // Positive 1: identical reread
          const posIdentical = runSosRereadCase(
            placement,
            makeBaseB(),
            makeBaseB(),
          );
          expect(posIdentical.errors).toEqual([]);
          expect(posIdentical.unverifiedItems).toEqual([]);
          expect(posIdentical.passed).toBe(true);

          // Positive 2: newly appended second attachment
          const withNewAtt = makeBaseB();
          withNewAtt.timeline.push(
            makeUpload(attId2, "TL-AND-ATT-UP-2", "2026-12-13T10:19:27Z"),
            makeScan(attId2, "TL-AND-ATT-SCAN-2", "2026-12-13T10:19:43Z"),
          );
          const posNewAtt = runSosRereadCase(
            placement,
            makeBaseB(),
            withNewAtt,
          );
          expect(posNewAtt.errors).toEqual([]);
          expect(posNewAtt.unverifiedItems).toEqual([]);
          expect(posNewAtt.passed).toBe(true);

          // Positive 3: late async scan appended in second readback
          const obsUploadOnly = makeReconciledOpsSos();
          obsUploadOnly.timeline.push(makeUpload(attId1));
          const posLateScan = runSosRereadCase(
            placement,
            obsUploadOnly,
            makeBaseB(),
          );
          expect(posLateScan.errors).toEqual([]);
          expect(posLateScan.unverifiedItems).toEqual([]);
          expect(posLateScan.passed).toBe(true);
        }
      }, 45_000);
    });

    describe("Round-29 Codex review remediations", () => {
      const snakeToCamelR29 = (key: string): string =>
        key.replace(/_([a-z])/g, (_m, letter: string) => letter.toUpperCase());

      const deepToCamelCaseR29 = (value: unknown): unknown => {
        if (Array.isArray(value)) {
          return value.map((item) => deepToCamelCaseR29(item));
        }
        if (value && typeof value === "object") {
          return Object.fromEntries(
            Object.entries(value).map(([key, nestedValue]) => [
              snakeToCamelR29(key),
              deepToCamelCaseR29(nestedValue),
            ]),
          );
        }
        return value;
      };

      const toCamelApiEnvelopeR29 = (
        data: unknown,
        requestId: string,
        timestamp: string,
      ): Record<string, unknown> => ({
        data,
        meta: {
          requestId,
          timestamp,
        },
      });

      const attachLoginBindings = (b: DriverLiveEvidenceBundleInput) => {
        b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            loginPayload,
            "REQ-R29-AUTH-AND",
            "2026-12-13T10:11:40Z",
          ),
        );
        b.scenarios[3]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              ...loginPayload,
              driverId: "TEST-DRIVER-02",
              deviceId: "TEST-DEVICE-B",
              bindingId: "TEST-BIND-IOS-01",
              issuedAt: "2026-12-13T10:26:25Z",
            },
            "REQ-R29-AUTH-IOS",
            "2026-12-13T10:26:40Z",
          ),
        );
      };

      const pushBaseD: Record<string, unknown> = {
        pushEventId: "PUSH-ANDROID-001",
        serverEventCorrelated: true,
        deviceReceiptObserved: true,
        driverId: loginPayload.driverId,
        deviceId: loginPayload.deviceId,
        bindingId: loginPayload.bindingId,
      };

      it("1. symmetrically strips flat meta and rejects wrapper-only detail copies across [2,4,6,16,18,20] while preserving text, dual envelopes, distinct business fields, and cross-scenario rereads", () => {
        const pushU: Record<string, unknown> = {
          ...pushBaseD,
          deliveryStatus: "delivered",
          deliveredAt: "2026-12-13T10:18:05Z",
          receivedAt: "2026-12-13T10:18:15Z",
        };
        const fixtures = [
          {
            idx: 2,
            payload: loginPayload as Record<string, unknown>,
            reqId: "REQ-R29-CP-2",
            ts: "2026-12-13T10:11:40Z",
            cliTs: "2026-12-13T10:11:36Z",
            needsLogin: false,
            extraBusiness: { sessionVerified: true },
          },
          {
            idx: 4,
            payload: taskEnvelopePayload as Record<string, unknown>,
            reqId: "REQ-R29-CP-4",
            ts: "2026-12-13T10:12:40Z",
            cliTs: "2026-12-13T10:12:35Z",
            needsLogin: false,
            extraBusiness: { updatedAt: "2026-12-13T10:12:40Z" },
          },
          {
            idx: 6,
            payload: makeRichOrderTask().task as Record<string, unknown>,
            reqId: "REQ-R29-CP-6",
            ts: "2026-12-13T10:13:40Z",
            cliTs: "2026-12-13T10:13:35Z",
            needsLogin: false,
            extraBusiness: { updatedAt: "2026-12-13T10:13:40Z" },
          },
          {
            idx: 16,
            payload: pushU,
            reqId: "REQ-R29-CP-16",
            ts: "2026-12-13T10:18:25Z",
            cliTs: "2026-12-13T10:18:20Z",
            needsLogin: true,
            extraBusiness: { acknowledgedAt: "2026-12-13T10:18:24Z" },
          },
          {
            idx: 18,
            payload: makeReconciledOpsSos() as unknown as Record<
              string,
              unknown
            >,
            reqId: "REQ-R29-CP-18",
            ts: "2026-12-13T10:19:44Z",
            cliTs: "2026-12-13T10:19:41Z",
            needsLogin: false,
            extraBusiness: { wonAcknowledgement: true },
          },
        ] as const;

        for (const fix of fixtures) {
          const envA = toSnakeCaseApiEnvelope(fix.payload, fix.reqId, fix.ts);
          const envAData = envA.data as Record<string, unknown>;
          const flatF: Record<string, unknown> = {
            ...envAData,
            meta: envA.meta,
          };
          const camelDataStr = JSON.stringify(deepToCamelCaseR29(envAData));
          const camelFlatFStr = JSON.stringify(deepToCamelCaseR29(flatF));

          // Sub-case ① (5 negative cases): client = deepToCamelCase(A.data), obs = F
          const neg1 = runRound9Case((b) => {
            if (fix.needsLogin) {
              attachLoginBindings(b);
            }
            b.scenarios[fix.idx]!.observed_client = camelDataStr;
            b.scenarios[fix.idx]!.observed_server_or_recipient =
              JSON.stringify(flatF);
          });
          expect(neg1.passed).toBe(false);
          expect(neg1.liveAcceptanceEligible).toBe(false);
          expect(neg1.canAutoRecordAcceptance).toBe(false);
          expect(neg1.errors.map((e) => e.code)).toContain(
            "REUSED_SCENARIO_OBSERVATION",
          );

          // Positive guardrail for ①: text client with F in obs passes
          const posText1 = runRound9Case((b) => {
            if (fix.needsLogin) {
              attachLoginBindings(b);
            }
            b.scenarios[fix.idx]!.observed_server_or_recipient =
              JSON.stringify(flatF);
          });
          expect(posText1.errors).toEqual([]);
          expect(posText1.passed).toBe(true);

          // Positive guardrail for ①: distinct dual envelopes { data, meta } pass
          const posDualEnv = runRound9Case((b) => {
            if (fix.needsLogin) {
              attachLoginBindings(b);
            }
            b.scenarios[fix.idx]!.observed_client = JSON.stringify(
              toCamelApiEnvelopeR29(fix.payload, `${fix.reqId}-CLI`, fix.cliTs),
            );
            b.scenarios[fix.idx]!.observed_server_or_recipient =
              JSON.stringify(envA);
          });
          expect(posDualEnv.errors).toEqual([]);
          expect(posDualEnv.passed).toBe(true);

          // Positive guardrail for ①: distinct business field in obs passes
          const extraSnake = deepToSnake(fix.extraBusiness) as Record<
            string,
            unknown
          >;
          const posDiffBiz = runRound9Case((b) => {
            if (fix.needsLogin) {
              attachLoginBindings(b);
            }
            b.scenarios[fix.idx]!.observed_client = camelDataStr;
            b.scenarios[fix.idx]!.observed_server_or_recipient = JSON.stringify(
              { ...envAData, ...extraSnake },
            );
          });
          expect(posDiffBiz.errors).toEqual([]);
          expect(posDiffBiz.passed).toBe(true);

          // Sub-case ② (20 negative cases): client = deepToCamelCase(F), A.data in obs/row_root/att_root/sr
          for (const placement of [
            "obs",
            "row_root",
            "att_root",
            "sr",
          ] as const) {
            const neg2 = runRound9Case(
              (b) => {
                if (fix.needsLogin) {
                  attachLoginBindings(b);
                }
                b.scenarios[fix.idx]!.observed_client = camelFlatFStr;
                if (placement === "obs") {
                  b.scenarios[fix.idx]!.observed_server_or_recipient =
                    JSON.stringify(envAData);
                } else if (placement === "row_root") {
                  Object.assign(b.scenarios[fix.idx]!, envAData);
                }
              },
              (attIdx, attPayload) => {
                if (attIdx !== fix.idx) {
                  return false;
                }
                if (placement === "att_root") {
                  Object.assign(attPayload, envAData);
                  return true;
                }
                if (placement === "sr") {
                  Object.assign(
                    attPayload.server_readback as Record<string, unknown>,
                    envAData,
                  );
                  return true;
                }
                return false;
              },
            );
            expect(neg2.passed).toBe(false);
            expect(neg2.liveAcceptanceEligible).toBe(false);
            expect(neg2.canAutoRecordAcceptance).toBe(false);
            expect(neg2.errors.map((e) => e.code)).toContain(
              "REUSED_SCENARIO_OBSERVATION",
            );
          }

          // Positive guardrail: distinct dual flat envelopes { ...data, meta } pass on row_root
          const posDualFlat = runRound9Case((b) => {
            if (fix.needsLogin) {
              attachLoginBindings(b);
            }
            b.scenarios[fix.idx]!.observed_client = JSON.stringify(
              deepToCamelCaseR29({
                ...envAData,
                meta: {
                  request_id: `${fix.reqId}-CLI2`,
                  timestamp: fix.cliTs,
                },
              }),
            );
            Object.assign(b.scenarios[fix.idx]!, {
              ...envAData,
              meta: {
                request_id: `${fix.reqId}-SRV2`,
                timestamp: fix.ts,
              },
            });
          });
          expect(posDualFlat.errors).toEqual([]);
          expect(posDualFlat.passed).toBe(true);
        }

        // Sub-case ③ (2 negative cases): [16] U in client + snake(U) merged into push_detail; [20] C in client + snake(C) merged into cleanup_detail
        const negPushDetailCopy = runRound9Case((b) => {
          attachLoginBindings(b);
          b.scenarios[16]!.observed_client = JSON.stringify(pushU);
          Object.assign(
            b.scenarios[16]!.push_detail as unknown as Record<string, unknown>,
            deepToSnake(pushU) as Record<string, unknown>,
          );
        });
        expect(negPushDetailCopy.passed).toBe(false);
        expect(negPushDetailCopy.liveAcceptanceEligible).toBe(false);
        expect(negPushDetailCopy.canAutoRecordAcceptance).toBe(false);
        expect(negPushDetailCopy.errors.map((e) => e.code)).toContain(
          "REUSED_SCENARIO_OBSERVATION",
        );

        const cleanupC = {
          bindings: [
            {
              driverId: loginPayload.driverId,
              deviceId: loginPayload.deviceId,
              bindingId: loginPayload.bindingId,
              status: "revoked",
              revokedAt: "2026-12-13T10:20:12Z",
            },
          ],
        };
        const negCleanupDetailCopy = runRound9Case((b) => {
          attachLoginBindings(b);
          b.scenarios[20]!.observed_client = JSON.stringify(cleanupC);
          Object.assign(
            b.scenarios[20]!.cleanup_detail as unknown as Record<
              string,
              unknown
            >,
            deepToSnake(cleanupC) as Record<string, unknown>,
          );
        });
        expect(negCleanupDetailCopy.passed).toBe(false);
        expect(negCleanupDetailCopy.liveAcceptanceEligible).toBe(false);
        expect(negCleanupDetailCopy.canAutoRecordAcceptance).toBe(false);
        expect(negCleanupDetailCopy.errors.map((e) => e.code)).toContain(
          "REUSED_SCENARIO_OBSERVATION",
        );

        // Positive guardrail for ③: text client with snake(U)/snake(C) merged into details, and cross-scenario same-order reread
        const posDetailsAndReread = runRound9Case((b) => {
          attachLoginBindings(b);
          Object.assign(
            b.scenarios[16]!.push_detail as unknown as Record<string, unknown>,
            deepToSnake(pushU) as Record<string, unknown>,
          );
          Object.assign(
            b.scenarios[20]!.cleanup_detail as unknown as Record<
              string,
              unknown
            >,
            deepToSnake(cleanupC) as Record<string, unknown>,
          );
          b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              taskEnvelopePayload,
              "REQ-R29-ACC",
              "2026-12-13T10:12:40Z",
            ),
          );
          b.scenarios[8]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              { ...taskEnvelopePayload, status: "on_trip" },
              "REQ-R29-FG",
              "2026-12-13T10:14:40Z",
            ),
          );
        });
        expect(posDetailsAndReread.errors).toEqual([]);
        expect(posDetailsAndReread.unverifiedItems).toEqual([]);
        expect(posDetailsAndReread.passed).toBe(true);
      }, 90_000);

      it("2. rejects pushStatus/push_status not_delivered, pending, and null across all 6 placements including push_detail while preserving displayed", () => {
        const runPushStatusCase = (
          placement:
            | "client"
            | "obs"
            | "row_root"
            | "att_root"
            | "sr"
            | "push_detail",
          pushStatusVal: unknown,
        ) => {
          const xObj: Record<string, unknown> = {
            ...pushBaseD,
            pushStatus: pushStatusVal,
          };
          const env = toSnakeCaseApiEnvelope(
            { pushDetail: xObj },
            `REQ-R29-PS-${placement}-${String(pushStatusVal)}`,
            "2026-12-13T10:18:25Z",
          );
          return runRound9Case(
            (b) => {
              attachLoginBindings(b);
              if (placement === "client") {
                b.scenarios[16]!.observed_client = JSON.stringify(env);
              } else if (placement === "obs") {
                b.scenarios[16]!.observed_server_or_recipient =
                  JSON.stringify(env);
              } else if (placement === "row_root") {
                Object.assign(b.scenarios[16]!, env);
              } else if (placement === "push_detail") {
                Object.assign(
                  b.scenarios[16]!.push_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  deepToSnake(xObj) as Record<string, unknown>,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 16) {
                return false;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, env);
                return true;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  env,
                );
                return true;
              }
              return false;
            },
          );
        };

        const placements = [
          "client",
          "obs",
          "row_root",
          "att_root",
          "sr",
          "push_detail",
        ] as const;

        for (const badStatus of ["not_delivered", "pending", null] as const) {
          for (const placement of placements) {
            const negRes = runPushStatusCase(placement, badStatus);
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }
        }

        const negConflict = runRound9Case((b) => {
          attachLoginBindings(b);
          Object.assign(
            b.scenarios[16]!.push_detail as unknown as Record<string, unknown>,
            {
              pushStatus: "delivered",
              push_status: "pending",
            },
          );
        });
        expect(negConflict.passed).toBe(false);
        expect(negConflict.errors.map((e) => e.code)).toContain(
          "INCOMPLETE_PUSH_EVIDENCE",
        );

        for (const placement of placements) {
          const posDisplayed = runPushStatusCase(placement, "displayed");
          expect(posDisplayed.errors).toEqual([]);
          expect(posDisplayed.unverifiedItems).toEqual([]);
          expect(posDisplayed.passed).toBe(true);
          expect(posDisplayed.canAutoRecordAcceptance).toBe(false);
        }
      }, 60_000);

      it("3. validates flat driverId, orderDomain/sourcePlatform, complianceGates, and proof on [4]/[6] row_root and att_root while preserving clear gate and [4] proof:null", () => {
        const placeFlatTask = (
          idx: 4 | 6,
          placement: "row_root" | "att_root",
          flatPayload: Record<string, unknown>,
        ) => {
          const snakeFlat = deepToSnake(flatPayload) as Record<string, unknown>;
          return runRound9Case(
            (b) => {
              attachLoginBindings(b);
              if (placement === "row_root") {
                Object.assign(b.scenarios[idx]!, snakeFlat);
              }
            },
            (attIdx, attPayload) => {
              if (attIdx === idx && placement === "att_root") {
                Object.assign(attPayload, snakeFlat);
                return true;
              }
              return false;
            },
          );
        };

        const richProofTask = makeRichOrderTask().task as Record<
          string,
          unknown
        >;
        const clearProofGate = {
          gateType: "proof",
          title: "Completion proof bundle",
          state: "clear",
          required: true,
          blocking: false,
          evidenceState: "verified",
          evidenceRefs: ["photos:2", "TEST-SIGN-AND-01", "expense_items:1"],
          missingItems: [],
          impacts: [
            {
              stage: "dispatch",
              effect: "clear",
              reason: "Dispatch clear",
            },
            {
              stage: "completion",
              effect: "clear",
              reason: "Completion clear",
            },
            {
              stage: "settlement",
              effect: "clear",
              reason: "Settlement clear",
            },
          ],
        };
        const blockedProofGate = {
          gateType: "proof",
          title: "Completion proof bundle",
          state: "blocked",
          required: true,
          blocking: true,
          evidenceState: "missing",
          evidenceRefs: [],
          missingItems: ["photos>=2", "signature", "expense_items"],
          impacts: [
            {
              stage: "dispatch",
              effect: "clear",
              reason: "Dispatch clear",
            },
            {
              stage: "completion",
              effect: "blocked",
              reason: "Blocked until proof submitted",
            },
            {
              stage: "settlement",
              effect: "review_required",
              reason: "Review required",
            },
          ],
        };

        for (const placement of ["row_root", "att_root"] as const) {
          for (const [idx, baseTask] of [
            [4, taskEnvelopePayload as Record<string, unknown>],
            [6, richProofTask],
          ] as const) {
            const negDriverNull = placeFlatTask(idx, placement, {
              ...baseTask,
              driverId: null,
            });
            expect(negDriverNull.passed).toBe(false);
            expect(negDriverNull.liveAcceptanceEligible).toBe(false);
            expect(negDriverNull.canAutoRecordAcceptance).toBe(false);
            expect(negDriverNull.errors.length).toBeGreaterThan(0);

            const negWrongPlatform = placeFlatTask(idx, placement, {
              ...baseTask,
              orderDomain: "owned",
              sourcePlatform: "wrong",
            });
            expect(negWrongPlatform.passed).toBe(false);
            expect(negWrongPlatform.liveAcceptanceEligible).toBe(false);
            expect(negWrongPlatform.canAutoRecordAcceptance).toBe(false);
            expect(negWrongPlatform.errors.length).toBeGreaterThan(0);
          }

          const negBlockedGate = placeFlatTask(6, placement, {
            ...richProofTask,
            complianceGates: [blockedProofGate],
          });
          expect(negBlockedGate.passed).toBe(false);
          expect(negBlockedGate.liveAcceptanceEligible).toBe(false);
          expect(negBlockedGate.canAutoRecordAcceptance).toBe(false);
          expect(negBlockedGate.errors.length).toBeGreaterThan(0);

          const negProofNull = placeFlatTask(6, placement, {
            ...richProofTask,
            proof: null,
          });
          expect(negProofNull.passed).toBe(false);
          expect(negProofNull.liveAcceptanceEligible).toBe(false);
          expect(negProofNull.canAutoRecordAcceptance).toBe(false);
          expect(negProofNull.errors.length).toBeGreaterThan(0);

          const posAcceptNullProof = placeFlatTask(4, placement, {
            ...taskEnvelopePayload,
            proof: null,
          });
          expect(posAcceptNullProof.errors).toEqual([]);
          expect(posAcceptNullProof.unverifiedItems).toEqual([]);
          expect(posAcceptNullProof.passed).toBe(true);
          expect(posAcceptNullProof.canAutoRecordAcceptance).toBe(false);

          const posClearGate = placeFlatTask(6, placement, {
            ...richProofTask,
            complianceGates: [clearProofGate],
          });
          expect(posClearGate.errors).toEqual([]);
          expect(posClearGate.unverifiedItems).toEqual([]);
          expect(posClearGate.passed).toBe(true);
          expect(posClearGate.canAutoRecordAcceptance).toBe(false);
        }
      }, 60_000);

      it("4. accepts legitimate SOS attachment scan retry history (unavailable/error -> clean) across placements while rejecting clean+failClosed:true and API error envelopes", () => {
        const makeRetrySos = (
          firstScanStatus: "unavailable" | "error",
          firstAttempts: number,
          secondAttempts: number,
          firstReason: string,
        ) => {
          const s = makeReconciledOpsSos();
          s.timeline.push(
            {
              timelineId: "TL-AND-ATT-UP",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_uploaded",
              actorType: "driver",
              actorId: "TEST-DRIVER-01",
              occurredAt: "2026-12-13T10:19:26Z",
              recordedAt: "2026-12-13T10:19:26Z",
              payload: {
                attachmentId: "ATT-SOS-AND-01",
                attachmentType: "photo",
                objectKey: "sos/SOS-ANDROID-001/att-01.jpg",
                contentType: "image/jpeg",
                fileSize: 1024,
              },
            },
            {
              timelineId: "TL-AND-ATT-SCAN-1",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_scan_updated",
              actorType: "system",
              actorId: "clamav-managed-scanner",
              occurredAt: "2026-12-13T10:19:28Z",
              recordedAt: "2026-12-13T10:19:28Z",
              payload: {
                attachmentId: "ATT-SOS-AND-01",
                scanStatus: firstScanStatus,
                scannerProvider: "clamav-managed-scanner",
                scanReason: firstReason,
                scanAttemptCount: firstAttempts,
                failClosed: true,
              },
            },
            {
              timelineId: "TL-AND-ATT-SCAN-2",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_scan_updated",
              actorType: "system",
              actorId: "clamav-managed-scanner",
              occurredAt: "2026-12-13T10:19:42Z",
              recordedAt: "2026-12-13T10:19:42Z",
              payload: {
                attachmentId: "ATT-SOS-AND-01",
                scanStatus: "clean",
                scannerProvider: "clamav-managed-scanner",
                scanReason: null,
                scanAttemptCount: secondAttempts,
                failClosed: false,
              },
            },
          );
          return s;
        };

        const placeSosRetry = (
          placement: "obs" | "sr" | "row_root" | "att_root" | "sos_detail",
          sosData: Record<string, unknown>,
        ) => {
          const env = toSnakeCaseApiEnvelope(
            sosData,
            `REQ-R29-SCAN-${placement}`,
            "2026-12-13T10:19:44Z",
          );
          return runRound9Case(
            (b) => {
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient =
                  JSON.stringify(env);
              } else if (placement === "row_root") {
                Object.assign(b.scenarios[18]!, env);
              } else if (placement === "sos_detail") {
                Object.assign(
                  b.scenarios[18]!.sos_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  env,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 18) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  env,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, env);
                return true;
              }
              return false;
            },
          );
        };

        const retryUnavailable = makeRetrySos(
          "unavailable",
          0,
          1,
          "No attachment scanner is configured.",
        );
        for (const placement of [
          "obs",
          "sr",
          "row_root",
          "att_root",
          "sos_detail",
        ] as const) {
          const posUnavailRetry = placeSosRetry(placement, retryUnavailable);
          expect(posUnavailRetry.errors).toEqual([]);
          expect(posUnavailRetry.unverifiedItems).toEqual([]);
          expect(posUnavailRetry.passed).toBe(true);
          expect(posUnavailRetry.liveAcceptanceEligible).toBe(true);
          expect(posUnavailRetry.canAutoRecordAcceptance).toBe(false);
        }

        const retryError = makeRetrySos(
          "error",
          1,
          2,
          "Attachment scanner could not complete the scan.",
        );
        const posErrorRetryObs = placeSosRetry("obs", retryError);
        expect(posErrorRetryObs.errors).toEqual([]);
        expect(posErrorRetryObs.unverifiedItems).toEqual([]);
        expect(posErrorRetryObs.passed).toBe(true);
        expect(posErrorRetryObs.liveAcceptanceEligible).toBe(true);
        expect(posErrorRetryObs.canAutoRecordAcceptance).toBe(false);

        // Negative guardrails
        const badCleanFailClosed = makeRetrySos(
          "unavailable",
          0,
          1,
          "No attachment scanner is configured.",
        );
        (
          badCleanFailClosed.timeline[badCleanFailClosed.timeline.length - 1]!
            .payload as Record<string, unknown>
        ).failClosed = true;
        const negCleanFailClosed = placeSosRetry("obs", badCleanFailClosed);
        expect(negCleanFailClosed.passed).toBe(false);
        expect(negCleanFailClosed.liveAcceptanceEligible).toBe(false);
        expect(negCleanFailClosed.canAutoRecordAcceptance).toBe(false);

        const negApiErrorEnv = runRound9Case((b) => {
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify({
            error: { code: "INTERNAL_ERROR", message: "scanner crashed" },
            meta: {
              request_id: "REQ-R29-ERR",
              timestamp: "2026-12-13T10:19:44Z",
            },
          });
        });
        expect(negApiErrorEnv.passed).toBe(false);
        expect(negApiErrorEnv.liveAcceptanceEligible).toBe(false);
        expect(negApiErrorEnv.canAutoRecordAcceptance).toBe(false);
      }, 45_000);

      it("5. rejects swapped timelineId for unique SOS lifecycle stages across readbacks while preserving identical rereads and new attachments", () => {
        const runSosStageIdReread = (
          placement: "sr" | "row_root" | "att_root" | "sos_detail",
          secondSos: ReturnType<typeof makeReconciledOpsSos>,
        ) => {
          const obsEnv = toSnakeCaseApiEnvelope(
            makeReconciledOpsSos(),
            "REQ-R29-SOS-R1",
            "2026-12-13T10:19:41Z",
          );
          const secondEnv = toSnakeCaseApiEnvelope(
            secondSos,
            "REQ-R29-SOS-R2",
            "2026-12-13T10:19:43Z",
          );
          return runRound9Case(
            (b) => {
              b.scenarios[18]!.observed_server_or_recipient =
                JSON.stringify(obsEnv);
              if (placement === "row_root") {
                Object.assign(b.scenarios[18]!, secondEnv);
              } else if (placement === "sos_detail") {
                Object.assign(
                  b.scenarios[18]!.sos_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  secondEnv,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 18) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  secondEnv,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, secondEnv);
                return true;
              }
              return false;
            },
          );
        };

        const stageSwaps = [
          { eventType: "duty_acknowledged", newId: "TL-AND-NEWACK" },
          { eventType: "closed", newId: "TL-AND-NEWCLOSE" },
        ] as const;

        for (const placement of [
          "sr",
          "row_root",
          "att_root",
          "sos_detail",
        ] as const) {
          for (const { eventType, newId } of stageSwaps) {
            const mutated = makeReconciledOpsSos();
            const entry = mutated.timeline.find(
              (t) => t.eventType === eventType,
            )!;
            entry.timelineId = newId;
            const negRes = runSosStageIdReread(placement, mutated);
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.map((e) => e.code)).toContain(
              "SOS_TIMELINE_REPLAY_CONFLICT",
            );
          }

          const posIdentical = runSosStageIdReread(
            placement,
            makeReconciledOpsSos(),
          );
          expect(posIdentical.errors).toEqual([]);
          expect(posIdentical.unverifiedItems).toEqual([]);
          expect(posIdentical.passed).toBe(true);

          const withNewAtt = makeReconciledOpsSos();
          withNewAtt.timeline.push({
            timelineId: "TL-AND-ATT-UP-R2",
            sosEventId: "SOS-ANDROID-001",
            eventType: "attachment_uploaded",
            actorType: "driver",
            actorId: "TEST-DRIVER-01",
            occurredAt: "2026-12-13T10:19:29Z",
            recordedAt: "2026-12-13T10:19:29Z",
            payload: {
              attachmentId: "ATT-SOS-AND-02",
              attachmentType: "photo",
              objectKey: "sos/SOS-ANDROID-001/att-02.jpg",
              contentType: "image/jpeg",
              fileSize: 2048,
            },
          });
          const posNewAtt = runSosStageIdReread(placement, withNewAtt);
          expect(posNewAtt.errors).toEqual([]);
          expect(posNewAtt.unverifiedItems).toEqual([]);
          expect(posNewAtt.passed).toBe(true);
        }
      }, 45_000);
    });

    describe("Round-30 Codex review remediations", () => {
      const snakeToCamelR30 = (key: string): string =>
        key.replace(/_([a-z])/g, (_m, letter: string) => letter.toUpperCase());

      const deepToCamelCaseR30 = (value: unknown): unknown => {
        if (Array.isArray(value)) {
          return value.map((item) => deepToCamelCaseR30(item));
        }
        if (value && typeof value === "object") {
          return Object.fromEntries(
            Object.entries(value).map(([key, nestedValue]) => [
              snakeToCamelR30(key),
              deepToCamelCaseR30(nestedValue),
            ]),
          );
        }
        return value;
      };

      const attachLoginBindingsR30 = (b: DriverLiveEvidenceBundleInput) => {
        b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            loginPayload,
            "REQ-R30-AUTH-AND",
            "2026-12-13T10:11:40Z",
          ),
        );
        b.scenarios[3]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              ...loginPayload,
              driverId: "TEST-DRIVER-02",
              deviceId: "TEST-DEVICE-B",
              bindingId: "TEST-BIND-IOS-01",
              issuedAt: "2026-12-13T10:26:25Z",
            },
            "REQ-R30-AUTH-IOS",
            "2026-12-13T10:26:40Z",
          ),
        );
      };

      const pushU_R30: Record<string, unknown> = {
        pushEventId: "PUSH-ANDROID-001",
        serverEventCorrelated: true,
        deviceReceiptObserved: true,
        driverId: loginPayload.driverId,
        deviceId: loginPayload.deviceId,
        bindingId: loginPayload.bindingId,
        deliveryStatus: "delivered",
        deliveredAt: "2026-12-13T10:18:05Z",
        receivedAt: "2026-12-13T10:18:15Z",
      };

      it("1. rejects redacted/placeholder/contradictory request_id and injected binding metadata in same-scenario copies while preserving valid distinct rereads", () => {
        const fixtures = [
          {
            idx: 2,
            detailKey: "auth_keyboard_detail" as const,
            payload: loginPayload as Record<string, unknown>,
            origUuid: "11111111-1111-4111-8111-111111111102",
            newUuid: "22222222-2222-4222-8222-222222222202",
            ts: "2026-12-13T10:11:40Z",
            earlierTs: "2026-12-13T10:11:39Z",
            needsLogin: false,
            extraBusiness: { sessionVerified: true },
          },
          {
            idx: 4,
            detailKey: "navigation_detail" as const,
            payload: taskEnvelopePayload as Record<string, unknown>,
            origUuid: "11111111-1111-4111-8111-111111111104",
            newUuid: "22222222-2222-4222-8222-222222222204",
            ts: "2026-12-13T10:12:40Z",
            earlierTs: "2026-12-13T10:12:39Z",
            needsLogin: false,
            extraBusiness: { updatedAt: "2026-12-13T10:12:40Z" },
          },
          {
            idx: 6,
            detailKey: "proof_detail" as const,
            payload: makeRichOrderTask().task as Record<string, unknown>,
            origUuid: "11111111-1111-4111-8111-111111111106",
            newUuid: "22222222-2222-4222-8222-222222222206",
            ts: "2026-12-13T10:13:40Z",
            earlierTs: "2026-12-13T10:13:39Z",
            needsLogin: false,
            extraBusiness: { updatedAt: "2026-12-13T10:13:40Z" },
          },
          {
            idx: 16,
            detailKey: "push_detail" as const,
            payload: pushU_R30,
            origUuid: "11111111-1111-4111-8111-111111111116",
            newUuid: "22222222-2222-4222-8222-222222222216",
            ts: "2026-12-13T10:18:25Z",
            earlierTs: "2026-12-13T10:18:24Z",
            needsLogin: true,
            extraBusiness: { acknowledgedAt: "2026-12-13T10:18:24Z" },
          },
          {
            idx: 18,
            detailKey: "sos_detail" as const,
            payload: makeReconciledOpsSos() as unknown as Record<
              string,
              unknown
            >,
            origUuid: "11111111-1111-4111-8111-111111111118",
            newUuid: "22222222-2222-4222-8222-222222222218",
            ts: "2026-12-13T10:19:44Z",
            earlierTs: "2026-12-13T10:19:43Z",
            needsLogin: false,
            extraBusiness: { wonAcknowledgement: true },
          },
        ] as const;

        const placeSecond = (
          idx: number,
          detailKey: string,
          placement: "obs" | "row_root" | "att_root" | "sr" | "detail",
          clientStr: string,
          secondObj: Record<string, unknown>,
          needsLogin: boolean,
        ) =>
          runRound9Case(
            (b) => {
              if (needsLogin) {
                attachLoginBindingsR30(b);
              }
              b.scenarios[idx]!.observed_client = clientStr;
              if (placement === "obs") {
                b.scenarios[idx]!.observed_server_or_recipient =
                  JSON.stringify(secondObj);
              } else if (placement === "row_root") {
                Object.assign(b.scenarios[idx]!, secondObj);
              } else if (placement === "detail") {
                Object.assign(
                  (b.scenarios[idx] as unknown as Record<string, unknown>)[
                    detailKey
                  ] as Record<string, unknown>,
                  secondObj,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== idx) {
                return false;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, secondObj);
                return true;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  secondObj,
                );
                return true;
              }
              return false;
            },
          );

        for (const fix of fixtures) {
          const envB = toSnakeCaseApiEnvelope(
            fix.payload,
            fix.origUuid,
            fix.ts,
          );
          const clientBStr = JSON.stringify(deepToCamelCaseR30(envB));
          const envBData = envB.data as Record<string, unknown>;
          const clientDataStr = JSON.stringify(deepToCamelCaseR30(envBData));

          // 25 negative cases: request_id: "[REDACTED]" with 1s earlier meta.timestamp across 5 placements
          const redactedCopy = {
            data: envBData,
            meta: {
              request_id: "[REDACTED]",
              timestamp: fix.earlierTs,
            },
          };
          for (const placement of [
            "obs",
            "row_root",
            "att_root",
            "sr",
            "detail",
          ] as const) {
            const negRedacted = placeSecond(
              fix.idx,
              fix.detailKey,
              placement,
              clientBStr,
              redactedCopy,
              fix.needsLogin,
            );
            expect(negRedacted.passed).toBe(false);
            expect(negRedacted.liveAcceptanceEligible).toBe(false);
            expect(negRedacted.canAutoRecordAcceptance).toBe(false);
            expect(negRedacted.errors.map((e) => e.code)).toContain(
              "REUSED_SCENARIO_OBSERVATION",
            );
          }

          // Placeholder request_id: "pending" on obs
          const negPending = placeSecond(
            fix.idx,
            fix.detailKey,
            "obs",
            clientBStr,
            {
              data: envBData,
              meta: { request_id: "pending", timestamp: fix.earlierTs },
            },
            fix.needsLogin,
          );
          expect(negPending.passed).toBe(false);
          expect(negPending.liveAcceptanceEligible).toBe(false);
          expect(negPending.canAutoRecordAcceptance).toBe(false);
          expect(negPending.errors.length).toBeGreaterThan(0);

          // Contradictory request_id (newUuid) + requestId (origUuid) on obs
          const negConflictingIds = placeSecond(
            fix.idx,
            fix.detailKey,
            "obs",
            clientBStr,
            {
              data: envBData,
              meta: {
                request_id: fix.newUuid,
                requestId: fix.origUuid,
                timestamp: fix.earlierTs,
              },
            },
            fix.needsLogin,
          );
          expect(negConflictingIds.passed).toBe(false);
          expect(negConflictingIds.liveAcceptanceEligible).toBe(false);
          expect(negConflictingIds.canAutoRecordAcceptance).toBe(false);
          expect(negConflictingIds.errors.length).toBeGreaterThan(0);

          // Same requestId (origUuid) blocked
          const negSameId = placeSecond(
            fix.idx,
            fix.detailKey,
            "obs",
            clientBStr,
            {
              data: envBData,
              meta: { request_id: fix.origUuid, timestamp: fix.earlierTs },
            },
            fix.needsLogin,
          );
          expect(negSameId.passed).toBe(false);
          expect(negSameId.errors.map((e) => e.code)).toContain(
            "REUSED_SCENARIO_OBSERVATION",
          );

          // Binding-field injection into obs B.data when client = C(B.data)
          for (const bindingOverride of [
            { platform: "ANDROID" },
            { device_alias: "driver-android-01" },
            { source_sha: ARTIFACT_SOURCE_SHA },
          ] as const) {
            const negBinding = placeSecond(
              fix.idx,
              fix.detailKey,
              "obs",
              clientDataStr,
              {
                ...envB,
                data: {
                  ...envBData,
                  ...bindingOverride,
                },
              },
              fix.needsLogin,
            );
            expect(negBinding.passed).toBe(false);
            expect(negBinding.liveAcceptanceEligible).toBe(false);
            expect(negBinding.canAutoRecordAcceptance).toBe(false);
            expect(negBinding.errors.map((e) => e.code)).toContain(
              "REUSED_SCENARIO_OBSERVATION",
            );
          }

          // Positive guardrails: newUuid + earlier timestamp passes
          const posDistinctReq = placeSecond(
            fix.idx,
            fix.detailKey,
            "obs",
            clientBStr,
            {
              data: envBData,
              meta: { request_id: fix.newUuid, timestamp: fix.earlierTs },
            },
            fix.needsLogin,
          );
          expect(posDistinctReq.errors).toEqual([]);
          expect(posDistinctReq.unverifiedItems).toEqual([]);
          expect(posDistinctReq.passed).toBe(true);
          expect(posDistinctReq.canAutoRecordAcceptance).toBe(false);

          // Positive guardrail: real business difference passes
          const extraSnake = deepToSnake(fix.extraBusiness) as Record<
            string,
            unknown
          >;
          const posBizDiff = placeSecond(
            fix.idx,
            fix.detailKey,
            "obs",
            clientDataStr,
            {
              ...envB,
              data: {
                ...envBData,
                ...extraSnake,
              },
            },
            fix.needsLogin,
          );
          expect(posBizDiff.errors).toEqual([]);
          expect(posBizDiff.passed).toBe(true);
        }

        // Positive guardrail: cross-scenario same-order reread ([4] and [10]) passes
        const posCrossScenario = runRound9Case((b) => {
          b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              taskEnvelopePayload,
              "11111111-1111-4111-8111-111111111199",
              "2026-12-13T10:12:40Z",
            ),
          );
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              taskEnvelopePayload,
              "22222222-2222-4222-8222-222222222299",
              "2026-12-13T10:15:40Z",
            ),
          );
        });
        expect(posCrossScenario.errors).toEqual([]);
        expect(posCrossScenario.passed).toBe(true);
      }, 90_000);

      it("2. rejects and redacts passengerName/passengerPhone across TenantBookingSummary, booking payloads, and unverifiedDeclarations while preserving [REDACTED]", () => {
        const tenantBookingSummaryCamel: Record<string, unknown> = {
          bookingId: "BOOK-AND-001",
          orderId: taskEnvelopePayload.orderId,
          serviceProduct: "enterprise_dispatch",
          status: "driver_accepted",
          reservationWindowStart: null,
          reservationWindowEnd: null,
          passengerName: "TEST-PERSON-001",
          pickupAddress: "[REDACTED]",
          dropoffAddress: "[REDACTED]",
          costCenterCode: null,
          tenantServiceProgramId: "PROGRAM-001",
        };
        const tenantBookingSummarySnake = deepToSnake(
          tenantBookingSummaryCamel,
        ) as Record<string, unknown>;

        const placeInOrderAccept = (
          placement: "obs" | "sr" | "row_root" | "att_root",
          payloadObj: Record<string, unknown>,
          useEnvelope: boolean,
        ) => {
          const placed = useEnvelope
            ? toSnakeCaseApiEnvelope(
                payloadObj,
                "REQ-R30-PII",
                "2026-12-13T10:12:35Z",
              )
            : payloadObj;
          return runRound9Case(
            (b) => {
              if (placement === "obs") {
                b.scenarios[4]!.observed_server_or_recipient =
                  JSON.stringify(placed);
              } else if (placement === "row_root") {
                Object.assign(b.scenarios[4]!, placed);
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 4) {
                return false;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, placed);
                return true;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  placed,
                );
                return true;
              }
              return false;
            },
          );
        };

        for (const variant of [
          tenantBookingSummaryCamel,
          tenantBookingSummarySnake,
        ] as const) {
          for (const placement of [
            "obs",
            "sr",
            "row_root",
            "att_root",
          ] as const) {
            for (const useEnvelope of [true, false] as const) {
              const negQ = placeInOrderAccept(placement, variant, useEnvelope);
              expect(negQ.passed).toBe(false);
              expect(negQ.liveAcceptanceEligible).toBe(false);
              expect(negQ.canAutoRecordAcceptance).toBe(false);
              expect(negQ.errors.map((e) => e.code)).toContain(
                "SENSITIVE_DATA_LEAK",
              );
              expect(negQ.sensitiveLeaks.length).toBeGreaterThan(0);
              expect(JSON.stringify(negQ.errors)).not.toContain(
                "TEST-PERSON-001",
              );
            }
          }
        }

        const bookingSamples = [
          {
            obj: { booking: { passengerName: "TEST-PERSON-001" } },
            rawVal: "TEST-PERSON-001",
          },
          {
            obj: { booking: { passenger_name: "TEST-PERSON-001" } },
            rawVal: "TEST-PERSON-001",
          },
          {
            obj: { booking: { passengerPhone: "55501000" } },
            rawVal: "55501000",
          },
          {
            obj: { booking: { passenger_phone: "55501000" } },
            rawVal: "55501000",
          },
        ] as const;

        for (const sample of bookingSamples) {
          const negBookingAtt = runRound9Case(
            undefined,
            (attIdx, attPayload) => {
              if (attIdx !== 4) {
                return false;
              }
              Object.assign(attPayload, sample.obj);
              return true;
            },
          );
          expect(negBookingAtt.passed).toBe(false);
          expect(negBookingAtt.liveAcceptanceEligible).toBe(false);
          expect(negBookingAtt.canAutoRecordAcceptance).toBe(false);
          expect(negBookingAtt.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negBookingAtt.sensitiveLeaks.length).toBeGreaterThan(0);

          const jsonSample = JSON.stringify(sample.obj.booking);
          const redactedText = redactDriverEvidenceText(jsonSample);
          expect(redactedText).toContain("[REDACTED]");
          expect(redactedText).not.toContain(sample.rawVal);

          const redactedObjJson = JSON.stringify(
            redactDriverEvidenceObject({ note: jsonSample }),
          );
          expect(redactedObjJson).toContain("[REDACTED]");
          expect(redactedObjJson).not.toContain(sample.rawVal);

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: jsonSample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          expect(JSON.stringify(declLeak.errors)).not.toContain(sample.rawVal);
          expect(JSON.stringify(declLeak.unverifiedItems)).not.toContain(
            sample.rawVal,
          );
          expect(formatEvaluationFailureSummary(declLeak)).not.toContain(
            sample.rawVal,
          );
        }

        // Positive guardrail: [REDACTED] values pass
        const posRedactedQ = placeInOrderAccept(
          "obs",
          {
            ...tenantBookingSummaryCamel,
            passengerName: "[REDACTED]",
            passengerPhone: "[REDACTED]",
          },
          true,
        );
        expect(posRedactedQ.sensitiveLeaks).toEqual([]);
        expect(posRedactedQ.errors).toEqual([]);
        expect(posRedactedQ.passed).toBe(true);
      }, 60_000);

      it("3. rejects contradictory top-level business fields on API envelopes in client and server observations while preserving valid envelopes and order_accept proof:null", () => {
        const cases = [
          {
            idx: 2,
            payload: loginPayload as Record<string, unknown>,
            ts: "2026-12-13T10:11:40Z",
            reqId: "REQ-R30-ENV-2",
            outerPatch: { driver_id: "TEST-DRIVER-02" },
            forAuthCase: true,
          },
          {
            idx: 4,
            payload: taskEnvelopePayload as Record<string, unknown>,
            ts: "2026-12-13T10:12:40Z",
            reqId: "REQ-R30-ENV-4",
            outerPatch: { driver_id: null },
            forAuthCase: false,
          },
          {
            idx: 6,
            payload: makeRichOrderTask().task as Record<string, unknown>,
            ts: "2026-12-13T10:13:40Z",
            reqId: "REQ-R30-ENV-6",
            outerPatch: { proof: null },
            forAuthCase: false,
          },
          {
            idx: 16,
            payload: pushU_R30,
            ts: "2026-12-13T10:18:25Z",
            reqId: "REQ-R30-ENV-16",
            outerPatch: { push_status: "not_delivered" },
            forAuthCase: false,
          },
        ] as const;

        for (const c of cases) {
          const baseEnv = toSnakeCaseApiEnvelope(c.payload, c.reqId, c.ts);

          for (const fieldName of [
            "observed_client",
            "observed_server_or_recipient",
          ] as const) {
            const negOuter = runRound9Case((b) => {
              if (c.forAuthCase) {
                b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
                  toSnakeCaseApiEnvelope(
                    taskEnvelopePayload,
                    "REQ-R30-ENV-TASK",
                    "2026-12-13T10:12:40Z",
                  ),
                );
              } else {
                attachLoginBindingsR30(b);
              }
              b.scenarios[c.idx]![fieldName] = JSON.stringify({
                ...baseEnv,
                ...c.outerPatch,
              });
            });
            expect(negOuter.passed).toBe(false);
            expect(negOuter.liveAcceptanceEligible).toBe(false);
            expect(negOuter.canAutoRecordAcceptance).toBe(false);
            expect(negOuter.errors.length).toBeGreaterThan(0);
          }

          // Positive: original envelope without top-level contradiction passes
          const posBase = runRound9Case((b) => {
            if (c.forAuthCase) {
              b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  taskEnvelopePayload,
                  "REQ-R30-ENV-TASK",
                  "2026-12-13T10:12:40Z",
                ),
              );
            } else {
              attachLoginBindingsR30(b);
            }
            b.scenarios[c.idx]!.observed_server_or_recipient =
              JSON.stringify(baseEnv);
          });
          expect(posBase.errors).toEqual([]);
          expect(posBase.unverifiedItems).toEqual([]);
          expect(posBase.passed).toBe(true);
        }

        // Positive: order_accept_trip_navigation with proof: null inside data passes
        const posAcceptProofNullInData = runRound9Case((b) => {
          attachLoginBindingsR30(b);
          b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
            toSnakeCaseApiEnvelope(
              { ...taskEnvelopePayload, proof: null },
              "REQ-R30-ENV-4-NULLPROOF",
              "2026-12-13T10:12:40Z",
            ),
          );
        });
        expect(posAcceptProofNullInData.errors).toEqual([]);
        expect(posAcceptProofNullInData.unverifiedItems).toEqual([]);
        expect(posAcceptProofNullInData.passed).toBe(true);
      }, 60_000);

      it("4. enforces SOS ops_alert_rendered actor, latency, timestamp, and singleton uniqueness while allowing legitimate late renders past event.updatedAt", () => {
        const makeOpsRenderedSos = (
          renderedAt: string,
          options?: {
            timelineId?: string;
            actorType?: string;
            recordedAt?: string;
            opsAlertReceiptRecordedAt?: string;
            fleetReportConfirmedAt?: string;
            alertToOpsLatencyMs?: number;
          },
        ) => {
          const s = makeReconciledOpsSos();
          const defaultRec = new Date(
            Date.parse(renderedAt) + 250,
          ).toISOString();
          const fleetConfirmedAt =
            options?.fleetReportConfirmedAt ?? "2026-12-13T10:19:20Z";
          const latencyMs =
            options?.alertToOpsLatencyMs ??
            Date.parse(renderedAt) - Date.parse(fleetConfirmedAt);
          s.timeline.push({
            timelineId: options?.timelineId ?? "TL-AND-OPS-RENDER",
            sosEventId: "SOS-ANDROID-001",
            eventType: "ops_alert_rendered",
            actorType: options?.actorType ?? "ops",
            actorId: "DUTY-TEST-01",
            occurredAt: renderedAt,
            recordedAt: options?.recordedAt ?? defaultRec,
            payload: {
              incidentId: (s.event as Record<string, unknown>).incidentId,
              fleetReportConfirmedAt: fleetConfirmedAt,
              opsAlertRenderedAt: renderedAt,
              opsAlertReceiptRecordedAt:
                options?.opsAlertReceiptRecordedAt ?? defaultRec,
              alertToOpsLatencyMs: latencyMs,
            },
          });
          return s;
        };

        const placeSosOps = (
          placement: "obs" | "sr" | "row_root" | "att_root" | "sos_detail",
          sosData: Record<string, unknown>,
          metaTs = "2026-12-13T10:19:44Z",
        ) => {
          const env = toSnakeCaseApiEnvelope(
            sosData,
            `REQ-R30-OPS-${placement}`,
            metaTs,
          );
          return runRound9Case(
            (b) => {
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient =
                  JSON.stringify(env);
              } else if (placement === "row_root") {
                Object.assign(b.scenarios[18]!, env);
              } else if (placement === "sos_detail") {
                Object.assign(
                  b.scenarios[18]!.sos_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  env,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 18) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  env,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, env);
                return true;
              }
              return false;
            },
          );
        };

        for (const placement of [
          "obs",
          "sr",
          "row_root",
          "att_root",
          "sos_detail",
        ] as const) {
          // Positives: 19:38 and 19:42 (legitimate late render > event.updatedAt 19:40, <= meta 19:44)
          for (const validRenderedAt of [
            "2026-12-13T10:19:38Z",
            "2026-12-13T10:19:42Z",
          ] as const) {
            const posRender = placeSosOps(
              placement,
              makeOpsRenderedSos(validRenderedAt),
            );
            expect(posRender.errors).toEqual([]);
            expect(posRender.unverifiedItems).toEqual([]);
            expect(posRender.passed).toBe(true);
            expect(posRender.liveAcceptanceEligible).toBe(true);
            expect(posRender.canAutoRecordAcceptance).toBe(false);
          }

          // Negative: 19:45 (> meta 19:44)
          const negPastMeta = placeSosOps(
            placement,
            makeOpsRenderedSos("2026-12-13T10:19:45Z"),
          );
          expect(negPastMeta.passed).toBe(false);
          expect(negPastMeta.liveAcceptanceEligible).toBe(false);
          expect(negPastMeta.canAutoRecordAcceptance).toBe(false);

          // Negatives on 19:38: actorType, negative latency, future receipt, mismatched fleetConfirmedAt, duplicate entry, early 19:12
          const dupSos = makeOpsRenderedSos("2026-12-13T10:19:38Z");
          dupSos.timeline.push({
            ...dupSos.timeline[dupSos.timeline.length - 1]!,
            timelineId: "TL-AND-OPS-RENDER-DUP",
          });
          const negMutants = [
            makeOpsRenderedSos("2026-12-13T10:19:38Z", { actorType: "driver" }),
            makeOpsRenderedSos("2026-12-13T10:19:38Z", {
              alertToOpsLatencyMs: -3000,
            }),
            makeOpsRenderedSos("2026-12-13T10:19:38Z", {
              opsAlertReceiptRecordedAt: "2026-12-13T10:19:55Z",
            }),
            makeOpsRenderedSos("2026-12-13T10:19:38Z", {
              fleetReportConfirmedAt: "2026-12-13T10:19:39Z",
            }),
            dupSos,
            makeOpsRenderedSos("2026-12-13T10:19:12Z", {
              recordedAt: "2026-12-13T10:19:13Z",
              opsAlertReceiptRecordedAt: "2026-12-13T10:19:13Z",
              alertToOpsLatencyMs: -8000,
            }),
          ];
          for (const mutant of negMutants) {
            const negRes = placeSosOps(placement, mutant);
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }
        }

        // Cross-readback uniqueness: obs (19:43) vs sr/row_root/att_root/sos_detail (19:44)
        for (const placement of [
          "sr",
          "row_root",
          "att_root",
          "sos_detail",
        ] as const) {
          const obsEnv = toSnakeCaseApiEnvelope(
            makeOpsRenderedSos("2026-12-13T10:19:38Z", {
              timelineId: "TL-AND-OPS-RENDER",
            }),
            "REQ-R30-OPS-OBS",
            "2026-12-13T10:19:43Z",
          );
          const secondSwappedEnv = toSnakeCaseApiEnvelope(
            makeOpsRenderedSos("2026-12-13T10:19:38Z", {
              timelineId: "TL-AND-OPS-RENDER-2",
            }),
            "REQ-R30-OPS-R2",
            "2026-12-13T10:19:44Z",
          );
          const negCrossSwap = runRound9Case(
            (b) => {
              b.scenarios[18]!.observed_server_or_recipient =
                JSON.stringify(obsEnv);
              if (placement === "row_root") {
                Object.assign(b.scenarios[18]!, secondSwappedEnv);
              } else if (placement === "sos_detail") {
                Object.assign(
                  b.scenarios[18]!.sos_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  secondSwappedEnv,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 18) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  secondSwappedEnv,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, secondSwappedEnv);
                return true;
              }
              return false;
            },
          );
          expect(negCrossSwap.passed).toBe(false);
          expect(negCrossSwap.liveAcceptanceEligible).toBe(false);
          expect(negCrossSwap.canAutoRecordAcceptance).toBe(false);
          expect(negCrossSwap.errors.map((e) => e.code)).toContain(
            "SOS_TIMELINE_REPLAY_CONFLICT",
          );

          // Positive cross-readback with identical timelineId
          const secondSameEnv = toSnakeCaseApiEnvelope(
            makeOpsRenderedSos("2026-12-13T10:19:38Z", {
              timelineId: "TL-AND-OPS-RENDER",
            }),
            "REQ-R30-OPS-R2-OK",
            "2026-12-13T10:19:44Z",
          );
          const posCrossSame = runRound9Case(
            (b) => {
              b.scenarios[18]!.observed_server_or_recipient =
                JSON.stringify(obsEnv);
              if (placement === "row_root") {
                Object.assign(b.scenarios[18]!, secondSameEnv);
              } else if (placement === "sos_detail") {
                Object.assign(
                  b.scenarios[18]!.sos_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  secondSameEnv,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 18) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  secondSameEnv,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, secondSameEnv);
                return true;
              }
              return false;
            },
          );
          expect(posCrossSame.errors).toEqual([]);
          expect(posCrossSame.unverifiedItems).toEqual([]);
          expect(posCrossSame.passed).toBe(true);
        }
      }, 60_000);

      it("5. requires explicit SOS scanAttemptCount/scanStatus/failClosed and rejects terminal-to-retry transitions while preserving unavailable/0 and error->clean", () => {
        const makeRetrySosR30 = (
          firstScanStatus: "unavailable" | "error" | "infected",
          firstAttempts: number,
          secondAttempts: number,
        ) => {
          const s = makeReconciledOpsSos();
          s.timeline.push(
            {
              timelineId: "TL-AND-ATT-UP",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_uploaded",
              actorType: "driver",
              actorId: "TEST-DRIVER-01",
              occurredAt: "2026-12-13T10:19:26Z",
              recordedAt: "2026-12-13T10:19:26Z",
              payload: {
                attachmentId: "ATT-SOS-AND-01",
                attachmentType: "photo",
                objectKey: "sos/SOS-ANDROID-001/att-01.jpg",
                contentType: "image/jpeg",
                fileSize: 1024,
              },
            },
            {
              timelineId: "TL-AND-ATT-SCAN-1",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_scan_updated",
              actorType: "system",
              actorId: "clamav-managed-scanner",
              occurredAt: "2026-12-13T10:19:28Z",
              recordedAt: "2026-12-13T10:19:28Z",
              payload: {
                attachmentId: "ATT-SOS-AND-01",
                scanStatus: firstScanStatus,
                scannerProvider: "clamav-managed-scanner",
                scanReason:
                  firstScanStatus === "unavailable"
                    ? "No attachment scanner is configured."
                    : "Scan attempt issue",
                scanAttemptCount: firstAttempts,
                failClosed: true,
              },
            },
            {
              timelineId: "TL-AND-ATT-SCAN-2",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_scan_updated",
              actorType: "system",
              actorId: "clamav-managed-scanner",
              occurredAt: "2026-12-13T10:19:42Z",
              recordedAt: "2026-12-13T10:19:42Z",
              payload: {
                attachmentId: "ATT-SOS-AND-01",
                scanStatus: "clean",
                scannerProvider: "clamav-managed-scanner",
                scanReason: null,
                scanAttemptCount: secondAttempts,
                failClosed: false,
              },
            },
          );
          return s;
        };

        const placeRetrySos = (
          placement: "obs" | "sr" | "row_root" | "att_root" | "sos_detail",
          sosData: Record<string, unknown>,
        ) => {
          const env = toSnakeCaseApiEnvelope(
            sosData,
            `REQ-R30-SCAN-${placement}`,
            "2026-12-13T10:19:44Z",
          );
          return runRound9Case(
            (b) => {
              if (placement === "obs") {
                b.scenarios[18]!.observed_server_or_recipient =
                  JSON.stringify(env);
              } else if (placement === "row_root") {
                Object.assign(b.scenarios[18]!, env);
              } else if (placement === "sos_detail") {
                Object.assign(
                  b.scenarios[18]!.sos_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  env,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 18) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  env,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, env);
                return true;
              }
              return false;
            },
          );
        };

        for (const placement of [
          "obs",
          "sr",
          "row_root",
          "att_root",
          "sos_detail",
        ] as const) {
          // Positives: error/true/1 -> clean/false/2 and unavailable/true/0 -> clean/false/1
          for (const posSos of [
            makeRetrySosR30("error", 1, 2),
            makeRetrySosR30("unavailable", 0, 1),
          ]) {
            const posRes = placeRetrySos(placement, posSos);
            expect(posRes.errors).toEqual([]);
            expect(posRes.unverifiedItems).toEqual([]);
            expect(posRes.passed).toBe(true);
            expect(posRes.liveAcceptanceEligible).toBe(true);
            expect(posRes.canAutoRecordAcceptance).toBe(false);
          }

          // Negatives on error/true/1 -> clean/false/2: -1, "bad", 0, delete scanStatus, delete failClosed, delete scanAttemptCount, infected -> clean
          const mutators: Array<
            (s: ReturnType<typeof makeRetrySosR30>) => void
          > = [
            (s) => {
              (
                s.timeline[s.timeline.length - 1]!.payload as Record<
                  string,
                  unknown
                >
              ).scanAttemptCount = -1;
            },
            (s) => {
              (
                s.timeline[s.timeline.length - 1]!.payload as Record<
                  string,
                  unknown
                >
              ).scanAttemptCount = "bad";
            },
            (s) => {
              (
                s.timeline[s.timeline.length - 1]!.payload as Record<
                  string,
                  unknown
                >
              ).scanAttemptCount = 0;
            },
            (s) => {
              delete (
                s.timeline[s.timeline.length - 1]!.payload as Record<
                  string,
                  unknown
                >
              ).scanStatus;
            },
            (s) => {
              delete (
                s.timeline[s.timeline.length - 1]!.payload as Record<
                  string,
                  unknown
                >
              ).failClosed;
            },
            (s) => {
              delete (
                s.timeline[s.timeline.length - 1]!.payload as Record<
                  string,
                  unknown
                >
              ).scanAttemptCount;
            },
            (s) => {
              (
                s.timeline[s.timeline.length - 2]!.payload as Record<
                  string,
                  unknown
                >
              ).scanStatus = "infected";
            },
          ];

          for (const mutate of mutators) {
            const badSos = makeRetrySosR30("error", 1, 2);
            mutate(badSos);
            const negRes = placeRetrySos(placement, badSos);
            expect(negRes.passed).toBe(false);
            expect(negRes.liveAcceptanceEligible).toBe(false);
            expect(negRes.canAutoRecordAcceptance).toBe(false);
            expect(negRes.errors.length).toBeGreaterThan(0);
          }
        }
      }, 60_000);
    });

    describe("Round-31 Codex review remediations", () => {
      const snakeToCamelR31 = (key: string): string =>
        key.replace(/_([a-z])/g, (_m, letter: string) => letter.toUpperCase());

      const deepToCamelCaseR31 = (value: unknown): unknown => {
        if (Array.isArray(value)) {
          return value.map((item) => deepToCamelCaseR31(item));
        }
        if (value && typeof value === "object") {
          return Object.fromEntries(
            Object.entries(value).map(([key, nestedValue]) => [
              snakeToCamelR31(key),
              deepToCamelCaseR31(nestedValue),
            ]),
          );
        }
        return value;
      };

      const attachLoginBindingsR31 = (b: DriverLiveEvidenceBundleInput) => {
        b.scenarios[2]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            loginPayload,
            "REQ-R31-AUTH-AND",
            "2026-12-13T10:11:40Z",
          ),
        );
        b.scenarios[3]!.observed_server_or_recipient = JSON.stringify(
          toSnakeCaseApiEnvelope(
            {
              ...loginPayload,
              driverId: "TEST-DRIVER-02",
              deviceId: "TEST-DEVICE-B",
              bindingId: "TEST-BIND-IOS-01",
              issuedAt: "2026-12-13T10:26:25Z",
            },
            "REQ-R31-AUTH-IOS",
            "2026-12-13T10:26:40Z",
          ),
        );
      };

      const pushU_R31: Record<string, unknown> = {
        pushEventId: "PUSH-ANDROID-001",
        serverEventCorrelated: true,
        deviceReceiptObserved: true,
        driverId: loginPayload.driverId,
        deviceId: loginPayload.deviceId,
        bindingId: loginPayload.bindingId,
        deliveryStatus: "delivered",
        deliveredAt: "2026-12-13T10:18:05Z",
        receivedAt: "2026-12-13T10:18:15Z",
      };

      it("1. strips scenario window, outcome, and empty note/notes in same-scenario copy checks while preserving business differences and fresh-provenance rereads", () => {
        const fixtures = [
          {
            idx: 2,
            detailKey: "auth_keyboard_detail" as const,
            payload: loginPayload as Record<string, unknown>,
            origUuid: "31111111-1111-4111-8111-111111111102",
            newUuid: "42222222-2222-4222-8222-222222222202",
            ts: "2026-12-13T10:11:40Z",
            earlierTs: "2026-12-13T10:11:39Z",
            needsLogin: false,
            extraBusiness: { notes: ["verified login session"] },
          },
          {
            idx: 4,
            detailKey: "navigation_detail" as const,
            payload: taskEnvelopePayload as Record<string, unknown>,
            origUuid: "31111111-1111-4111-8111-111111111104",
            newUuid: "42222222-2222-4222-8222-222222222204",
            ts: "2026-12-13T10:12:40Z",
            earlierTs: "2026-12-13T10:12:39Z",
            needsLogin: false,
            extraBusiness: { notes: ["verified gate arrival"] },
          },
          {
            idx: 6,
            detailKey: "proof_detail" as const,
            payload: makeRichOrderTask().task as Record<string, unknown>,
            origUuid: "31111111-1111-4111-8111-111111111106",
            newUuid: "42222222-2222-4222-8222-222222222206",
            ts: "2026-12-13T10:13:40Z",
            earlierTs: "2026-12-13T10:13:39Z",
            needsLogin: false,
            extraBusiness: { notes: ["verified proof photo"] },
          },
          {
            idx: 16,
            detailKey: "push_detail" as const,
            payload: pushU_R31,
            origUuid: "31111111-1111-4111-8111-111111111116",
            newUuid: "42222222-2222-4222-8222-222222222216",
            ts: "2026-12-13T10:18:25Z",
            earlierTs: "2026-12-13T10:18:24Z",
            needsLogin: true,
            extraBusiness: { notes: ["verified push banner"] },
          },
          {
            idx: 18,
            detailKey: "sos_detail" as const,
            payload: makeReconciledOpsSos() as unknown as Record<
              string,
              unknown
            >,
            origUuid: "31111111-1111-4111-8111-111111111118",
            newUuid: "42222222-2222-4222-8222-222222222218",
            ts: "2026-12-13T10:19:44Z",
            earlierTs: "2026-12-13T10:19:43Z",
            needsLogin: false,
            extraBusiness: { notes: ["verified ops ack"] },
          },
        ] as const;

        const placeSecond = (
          idx: number,
          detailKey: string,
          placement: "obs" | "row_root" | "att_root" | "sr" | "detail",
          clientStr: string,
          secondObj: Record<string, unknown>,
          needsLogin: boolean,
        ) =>
          runRound9Case(
            (b) => {
              if (needsLogin) {
                attachLoginBindingsR31(b);
              }
              b.scenarios[idx]!.observed_client = clientStr;
              if (placement === "obs") {
                b.scenarios[idx]!.observed_server_or_recipient =
                  JSON.stringify(secondObj);
              } else if (placement === "row_root") {
                Object.assign(b.scenarios[idx]!, secondObj);
              } else if (placement === "detail") {
                Object.assign(
                  (b.scenarios[idx] as unknown as Record<string, unknown>)[
                    detailKey
                  ] as Record<string, unknown>,
                  secondObj,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== idx) {
                return false;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, secondObj);
                return true;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  secondObj,
                );
                return true;
              }
              return false;
            },
          );

        const placements = [
          "obs",
          "row_root",
          "att_root",
          "sr",
          "detail",
        ] as const;

        for (const fix of fixtures) {
          const baseEnv = toSnakeCaseApiEnvelope(
            fix.payload,
            fix.origUuid,
            fix.ts,
          );
          const clientDataStr = JSON.stringify(
            deepToCamelCaseR31(baseEnv.data),
          );
          const baseBundle = makeValidBundle();
          const rowRef = baseBundle.scenarios[fix.idx]!;

          // Negative 1: UTC_start or empty notes=[] inside B.data across all 5 placements (50 cases)
          for (const extraData of [
            { UTC_start: rowRef.UTC_start },
            { notes: [] },
          ] as const) {
            const mutatedEnv = {
              ...baseEnv,
              data: {
                ...(baseEnv.data as Record<string, unknown>),
                ...extraData,
              },
            };
            for (const placement of placements) {
              const negRes = placeSecond(
                fix.idx,
                fix.detailKey,
                placement,
                clientDataStr,
                mutatedEnv,
                fix.needsLogin,
              );
              expect(negRes.passed).toBe(false);
              expect(negRes.liveAcceptanceEligible).toBe(false);
              expect(negRes.canAutoRecordAcceptance).toBe(false);
              expect(negRes.errors.map((e) => e.code)).toContain(
                "REUSED_SCENARIO_OBSERVATION",
              );
            }
          }

          // Negative 2: UTC_end, outcome, or empty note="" in obs
          for (const extraObsData of [
            { UTC_end: rowRef.UTC_end },
            { outcome: rowRef.outcome },
            { note: "" },
          ] as const) {
            const mutatedObsEnv = {
              ...baseEnv,
              data: {
                ...(baseEnv.data as Record<string, unknown>),
                ...extraObsData,
              },
            };
            const negObsRes = placeSecond(
              fix.idx,
              fix.detailKey,
              "obs",
              clientDataStr,
              mutatedObsEnv,
              fix.needsLogin,
            );
            expect(negObsRes.passed).toBe(false);
            expect(negObsRes.liveAcceptanceEligible).toBe(false);
            expect(negObsRes.canAutoRecordAcceptance).toBe(false);
            expect(negObsRes.errors.map((e) => e.code)).toContain(
              "REUSED_SCENARIO_OBSERVATION",
            );
          }

          // Positive 1: non-empty business difference in notes passes
          const posBusinessEnv = {
            ...baseEnv,
            data: {
              ...(baseEnv.data as Record<string, unknown>),
              ...fix.extraBusiness,
            },
          };
          const posBusinessRes = placeSecond(
            fix.idx,
            fix.detailKey,
            "obs",
            clientDataStr,
            posBusinessEnv,
            fix.needsLogin,
          );
          expect(posBusinessRes.errors).toEqual([]);
          expect(posBusinessRes.unverifiedItems).toEqual([]);
          expect(posBusinessRes.passed).toBe(true);

          // Negative 3 & Positive 2: client = C(B), B 1s earlier with redacted request_id (25 fail) vs fresh UUID (25 pass)
          const clientEnvStr = JSON.stringify(deepToCamelCaseR31(baseEnv));
          const redactedReqEnv = {
            ...baseEnv,
            meta: {
              request_id: "[REDACTED]",
              timestamp: fix.earlierTs,
            },
          };
          const freshUuidEnv = {
            ...baseEnv,
            meta: {
              request_id: fix.newUuid,
              timestamp: fix.earlierTs,
            },
          };
          for (const placement of placements) {
            const negRedactedReq = placeSecond(
              fix.idx,
              fix.detailKey,
              placement,
              clientEnvStr,
              redactedReqEnv,
              fix.needsLogin,
            );
            expect(negRedactedReq.passed).toBe(false);
            expect(negRedactedReq.liveAcceptanceEligible).toBe(false);
            expect(negRedactedReq.canAutoRecordAcceptance).toBe(false);
            expect(negRedactedReq.errors.length).toBeGreaterThan(0);

            const posFreshUuid = placeSecond(
              fix.idx,
              fix.detailKey,
              placement,
              clientEnvStr,
              freshUuidEnv,
              fix.needsLogin,
            );
            expect(posFreshUuid.errors).toEqual([]);
            expect(posFreshUuid.unverifiedItems).toEqual([]);
            expect(posFreshUuid.passed).toBe(true);
          }
        }

        // Positive 3: cross-scenario same-order reread ([8] & [10]) preserved
        const posCrossOrder = runRound9Case((b) => {
          const env8 = toSnakeCaseApiEnvelope(
            taskEnvelopePayload,
            "55555555-5555-4555-8555-555555555508",
            "2026-12-13T10:14:40Z",
          );
          const env10 = toSnakeCaseApiEnvelope(
            taskEnvelopePayload,
            "55555555-5555-4555-8555-555555555510",
            "2026-12-13T10:15:40Z",
          );
          b.scenarios[8]!.observed_server_or_recipient = JSON.stringify(env8);
          b.scenarios[10]!.observed_server_or_recipient = JSON.stringify(env10);
        });
        expect(posCrossOrder.errors).toEqual([]);
        expect(posCrossOrder.unverifiedItems).toEqual([]);
        expect(posCrossOrder.passed).toBe(true);
      }, 90_000);

      it("2. detects and redacts enterprise trip receipt passenger lines across observations, notes, and unverified declarations while preserving [REDACTED]", () => {
        const passengerReceiptSamples = [
          "乘客 / Passenger: TEST-PERSON-001",
          "乘客：TEST-PERSON-001",
        ] as const;

        for (const sample of passengerReceiptSamples) {
          const negClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = `${b.scenarios[4]!.observed_client}\n${sample}`;
          });
          expect(negClient.passed).toBe(false);
          expect(negClient.liveAcceptanceEligible).toBe(false);
          expect(negClient.canAutoRecordAcceptance).toBe(false);
          expect(negClient.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negClient.sensitiveLeaks.length).toBeGreaterThan(0);

          const negNote = runRound9Case(undefined, (attIdx, attPayload) => {
            if (attIdx !== 4) {
              return false;
            }
            attPayload.note = sample;
            return true;
          });
          expect(negNote.passed).toBe(false);
          expect(negNote.liveAcceptanceEligible).toBe(false);
          expect(negNote.canAutoRecordAcceptance).toBe(false);
          expect(negNote.errors.map((e) => e.code)).toContain(
            "SENSITIVE_DATA_LEAK",
          );
          expect(negNote.sensitiveLeaks.length).toBeGreaterThan(0);

          const redactedText = redactDriverEvidenceText(sample);
          expect(redactedText).toContain("[REDACTED]");
          expect(redactedText).not.toContain("TEST-PERSON-001");

          const redactedNoteJson = JSON.stringify(
            redactDriverEvidenceObject({ note: sample }),
          );
          expect(redactedNoteJson).toContain("[REDACTED]");
          expect(redactedNoteJson).not.toContain("TEST-PERSON-001");

          const declLeak = runRound9Case((b) => {
            b.unverifiedDeclarations = [
              {
                gate: "bundle",
                path: "$",
                code: "NO_PROOF",
                blocksLiveAcceptance: true,
                message: sample,
              },
            ];
          });
          expect(declLeak.passed).toBe(false);
          expect(declLeak.liveAcceptanceEligible).toBe(false);
          expect(declLeak.canAutoRecordAcceptance).toBe(false);
          expect(JSON.stringify(declLeak.errors)).not.toContain(
            "TEST-PERSON-001",
          );
          expect(JSON.stringify(declLeak.unverifiedItems)).not.toContain(
            "TEST-PERSON-001",
          );
          expect(formatEvaluationFailureSummary(declLeak)).not.toContain(
            "TEST-PERSON-001",
          );
        }

        // Positive guardrails: [REDACTED] passenger lines and structured passenger object pass
        for (const redactedSample of [
          "乘客 / Passenger: [REDACTED]",
          "乘客：[REDACTED]",
        ] as const) {
          const posClient = runRound9Case((b) => {
            b.scenarios[4]!.observed_client = `${b.scenarios[4]!.observed_client}\n${redactedSample}`;
          });
          expect(posClient.sensitiveLeaks).toEqual([]);
          expect(posClient.errors).toEqual([]);
          expect(posClient.passed).toBe(true);

          const posNote = runRound9Case(undefined, (attIdx, attPayload) => {
            if (attIdx !== 4) {
              return false;
            }
            attPayload.note = redactedSample;
            return true;
          });
          expect(posNote.sensitiveLeaks).toEqual([]);
          expect(posNote.errors).toEqual([]);
          expect(posNote.passed).toBe(true);
        }

        const posPassengerObj = runRound9Case(
          undefined,
          (attIdx, attPayload) => {
            if (attIdx !== 4) {
              return false;
            }
            attPayload.passenger = { name: "[REDACTED]" };
            return true;
          },
        );
        expect(posPassengerObj.sensitiveLeaks).toEqual([]);
        expect(posPassengerObj.errors).toEqual([]);
        expect(posPassengerObj.passed).toBe(true);
      }, 60_000);

      it("3. enforces SOS recipient_ref across envelope root, meta, and timeline duty_acknowledged.payload and rejects explicit HTTP error status_code", () => {
        const recipientAliases = [
          "recipient_ref",
          "recipientRef",
          "isolated_recipient_ref",
          "isolatedRecipientRef",
        ] as const;

        const placeSosRecipientCase = (
          obsField: "observed_client" | "observed_server_or_recipient",
          location: "root" | "meta" | "ack_payload" | "data" | "data_event",
          alias: (typeof recipientAliases)[number],
          refValue: string,
        ) => {
          const sosData = makeReconciledOpsSos();
          if (location === "ack_payload") {
            const ackEntry = (
              sosData.timeline as Array<Record<string, unknown>>
            ).find((t) => t.eventType === "duty_acknowledged")!;
            (ackEntry.payload as Record<string, unknown>)[alias] = refValue;
          } else if (location === "data") {
            (sosData as Record<string, unknown>)[alias] = refValue;
          } else if (location === "data_event") {
            (sosData.event as Record<string, unknown>)[alias] = refValue;
          }
          const env = toSnakeCaseApiEnvelope(
            sosData,
            `REQ-R31-RECIP-${obsField}-${location}-${alias}`,
            "2026-12-13T10:19:44Z",
          );
          if (location === "root") {
            env[alias] = refValue;
          } else if (location === "meta") {
            (env.meta as Record<string, unknown>)[alias] = refValue;
          }
          return runRound9Case((b) => {
            b.scenarios[18]![obsField] = JSON.stringify(env);
          });
        };

        // Negatives: wrong recipient in root / meta / duty_acknowledged.payload across client & obs (24 cases)
        for (const obsField of [
          "observed_client",
          "observed_server_or_recipient",
        ] as const) {
          for (const location of ["root", "meta", "ack_payload"] as const) {
            for (const alias of recipientAliases) {
              const negRecip = placeSosRecipientCase(
                obsField,
                location,
                alias,
                "ISOLATED-SOS-DISPATCH-TEST-02",
              );
              expect(negRecip.passed).toBe(false);
              expect(negRecip.liveAcceptanceEligible).toBe(false);
              expect(negRecip.canAutoRecordAcceptance).toBe(false);
              expect(negRecip.errors.length).toBeGreaterThan(0);
            }
          }

          // Positives: authorized recipient ...-01 in all 5 locations (40 cases)
          for (const location of [
            "root",
            "meta",
            "ack_payload",
            "data",
            "data_event",
          ] as const) {
            for (const alias of recipientAliases) {
              const posRecip = placeSosRecipientCase(
                obsField,
                location,
                alias,
                "ISOLATED-SOS-DISPATCH-TEST-01",
              );
              expect(posRecip.errors).toEqual([]);
              expect(posRecip.unverifiedItems).toEqual([]);
              expect(posRecip.passed).toBe(true);
            }
          }
        }

        // HTTP status_code error rejection across [2,4,6,16,18] in client & obs (20 cases)
        const httpFixtures = [
          {
            idx: 2,
            payload: loginPayload as Record<string, unknown>,
            ts: "2026-12-13T10:11:40Z",
            reqId: "REQ-R31-HTTP-2",
            isAuth: true,
          },
          {
            idx: 4,
            payload: taskEnvelopePayload as Record<string, unknown>,
            ts: "2026-12-13T10:12:40Z",
            reqId: "REQ-R31-HTTP-4",
            isAuth: false,
          },
          {
            idx: 6,
            payload: makeRichOrderTask().task as Record<string, unknown>,
            ts: "2026-12-13T10:13:40Z",
            reqId: "REQ-R31-HTTP-6",
            isAuth: false,
          },
          {
            idx: 16,
            payload: pushU_R31,
            ts: "2026-12-13T10:18:25Z",
            reqId: "REQ-R31-HTTP-16",
            isAuth: false,
          },
          {
            idx: 18,
            payload: makeReconciledOpsSos() as unknown as Record<
              string,
              unknown
            >,
            ts: "2026-12-13T10:19:44Z",
            reqId: "REQ-R31-HTTP-18",
            isAuth: false,
          },
        ] as const;

        for (const fix of httpFixtures) {
          const baseEnv = toSnakeCaseApiEnvelope(
            fix.payload,
            fix.reqId,
            fix.ts,
          );
          const setupBindings = (b: DriverLiveEvidenceBundleInput) => {
            if (fix.isAuth) {
              b.scenarios[4]!.observed_server_or_recipient = JSON.stringify(
                toSnakeCaseApiEnvelope(
                  taskEnvelopePayload,
                  "REQ-R31-HTTP-TASK",
                  "2026-12-13T10:12:40Z",
                ),
              );
            } else {
              attachLoginBindingsR31(b);
            }
          };

          for (const obsField of [
            "observed_client",
            "observed_server_or_recipient",
          ] as const) {
            for (const errPatch of [
              { status_code: 500 },
              { statusCode: 404 },
            ] as const) {
              const negHttp = runRound9Case((b) => {
                setupBindings(b);
                b.scenarios[fix.idx]![obsField] = JSON.stringify({
                  ...baseEnv,
                  ...errPatch,
                });
              });
              expect(negHttp.passed).toBe(false);
              expect(negHttp.liveAcceptanceEligible).toBe(false);
              expect(negHttp.canAutoRecordAcceptance).toBe(false);
              expect(negHttp.errors.length).toBeGreaterThan(0);
            }

            // Positive: 200 OK passes
            const posHttp200 = runRound9Case((b) => {
              setupBindings(b);
              b.scenarios[fix.idx]![obsField] = JSON.stringify({
                ...baseEnv,
                status_code: 200,
              });
            });
            expect(posHttp200.errors).toEqual([]);
            expect(posHttp200.unverifiedItems).toEqual([]);
            expect(posHttp200.passed).toBe(true);
          }
        }
      }, 90_000);

      it("4. validates API envelopes and attribution inside *_detail containers across scenarios while preserving order_accept proof:null", () => {
        const detailScenarios = [
          { idx: 0, detailKey: "permissions_detail" },
          { idx: 4, detailKey: "navigation_detail" },
          { idx: 6, detailKey: "proof_detail" },
          { idx: 8, detailKey: "lifecycle_detail" },
          { idx: 10, detailKey: "lifecycle_detail" },
          { idx: 12, detailKey: "lifecycle_detail" },
          { idx: 14, detailKey: "lifecycle_detail" },
          { idx: 16, detailKey: "push_detail" },
          { idx: 20, detailKey: "cleanup_detail" },
        ] as const;

        for (const item of detailScenarios) {
          const negDetailErr = runRound9Case((b) => {
            Object.assign(
              (b.scenarios[item.idx] as unknown as Record<string, unknown>)[
                item.detailKey
              ] as Record<string, unknown>,
              { error: { code: "SERVER_ERROR" } },
            );
          });
          expect(negDetailErr.passed).toBe(false);
          expect(negDetailErr.liveAcceptanceEligible).toBe(false);
          expect(negDetailErr.canAutoRecordAcceptance).toBe(false);
          expect(negDetailErr.errors.length).toBeGreaterThan(0);
        }

        // Mutated B merged into navigation_detail ([4]), proof_detail ([6]), push_detail ([16])
        const detailAttrCases = [
          {
            idx: 4,
            detailKey: "navigation_detail" as const,
            basePayload: taskEnvelopePayload as Record<string, unknown>,
            ts: "2026-12-13T10:12:40Z",
            reqId: "REQ-R31-DET-4",
            mutations: [
              { orderId: "TEST-ORDER-IOS-001" },
              { driverId: "TEST-DRIVER-02" },
              { status: "cancelled" },
            ],
            posDataPatch: { proof: null },
          },
          {
            idx: 6,
            detailKey: "proof_detail" as const,
            basePayload: makeRichOrderTask().task as Record<string, unknown>,
            ts: "2026-12-13T10:13:40Z",
            reqId: "REQ-R31-DET-6",
            mutations: [
              { orderId: "TEST-ORDER-IOS-001" },
              { driverId: "TEST-DRIVER-02" },
              { status: "cancelled" },
            ],
            posDataPatch: {},
          },
          {
            idx: 16,
            detailKey: "push_detail" as const,
            basePayload: pushU_R31,
            ts: "2026-12-13T10:18:25Z",
            reqId: "REQ-R31-DET-16",
            mutations: [
              { pushStatus: "not_delivered" },
              { driverId: "TEST-DRIVER-02" },
            ],
            posDataPatch: {},
          },
        ] as const;

        for (const c of detailAttrCases) {
          for (const patch of c.mutations) {
            const badEnv = toSnakeCaseApiEnvelope(
              { ...c.basePayload, ...patch },
              `${c.reqId}-BAD`,
              c.ts,
            );
            const negDetail = runRound9Case((b) => {
              attachLoginBindingsR31(b);
              Object.assign(
                (b.scenarios[c.idx] as unknown as Record<string, unknown>)[
                  c.detailKey
                ] as Record<string, unknown>,
                badEnv,
              );
            });
            expect(negDetail.passed).toBe(false);
            expect(negDetail.liveAcceptanceEligible).toBe(false);
            expect(negDetail.canAutoRecordAcceptance).toBe(false);
            expect(negDetail.errors.length).toBeGreaterThan(0);
          }

          const goodEnv = toSnakeCaseApiEnvelope(
            { ...c.basePayload, ...c.posDataPatch },
            `${c.reqId}-OK`,
            c.ts,
          );
          const posDetail = runRound9Case((b) => {
            attachLoginBindingsR31(b);
            Object.assign(
              (b.scenarios[c.idx] as unknown as Record<string, unknown>)[
                c.detailKey
              ] as Record<string, unknown>,
              goodEnv,
            );
          });
          expect(posDetail.errors).toEqual([]);
          expect(posDetail.unverifiedItems).toEqual([]);
          expect(posDetail.passed).toBe(true);
        }
      }, 60_000);

      it("5. enforces exact SOS scanAttemptCount increments, rejects pending scan updates, and checks full scan history across readbacks", () => {
        const makeRetrySosR31 = (
          firstScanStatus: "unavailable" | "error" | "pending",
          firstAttempts: number,
          secondAttempts: number,
        ) => {
          const s = makeReconciledOpsSos();
          s.timeline.push(
            {
              timelineId: "TL-AND-ATT-UP-R31",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_uploaded",
              actorType: "driver",
              actorId: "TEST-DRIVER-01",
              occurredAt: "2026-12-13T10:19:26Z",
              recordedAt: "2026-12-13T10:19:26Z",
              payload: {
                attachmentId: "ATT-SOS-AND-01",
                attachmentType: "photo",
                objectKey: "sos/SOS-ANDROID-001/att-01.jpg",
                contentType: "image/jpeg",
                fileSize: 1024,
              },
            },
            {
              timelineId: "TL-AND-ATT-SCAN-1-R31",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_scan_updated",
              actorType: "system",
              actorId: "clamav-managed-scanner",
              occurredAt: "2026-12-13T10:19:28Z",
              recordedAt: "2026-12-13T10:19:28Z",
              payload: {
                attachmentId: "ATT-SOS-AND-01",
                scanStatus: firstScanStatus,
                scannerProvider: "clamav-managed-scanner",
                scanReason:
                  firstScanStatus === "unavailable"
                    ? "No attachment scanner is configured."
                    : "Scan attempt issue",
                scanAttemptCount: firstAttempts,
                failClosed: true,
              },
            },
            {
              timelineId: "TL-AND-ATT-SCAN-2-R31",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_scan_updated",
              actorType: "system",
              actorId: "clamav-managed-scanner",
              occurredAt: "2026-12-13T10:19:42Z",
              recordedAt: "2026-12-13T10:19:42Z",
              payload: {
                attachmentId: "ATT-SOS-AND-01",
                scanStatus: "clean",
                scannerProvider: "clamav-managed-scanner",
                scanReason: null,
                scanAttemptCount: secondAttempts,
                failClosed: false,
              },
            },
          );
          return s;
        };

        const placeCrossRetrySos = (
          placement: "row_root" | "att_root" | "sr" | "sos_detail",
          obsSos: Record<string, unknown>,
          obsTs: string,
          secondSos: Record<string, unknown>,
          secondTs: string,
        ) => {
          const obsEnv = toSnakeCaseApiEnvelope(
            obsSos,
            `REQ-R31-SCAN-OBS-${placement}`,
            obsTs,
          );
          const secondEnv = toSnakeCaseApiEnvelope(
            secondSos,
            `REQ-R31-SCAN-R2-${placement}`,
            secondTs,
          );
          return runRound9Case(
            (b) => {
              b.scenarios[18]!.observed_server_or_recipient =
                JSON.stringify(obsEnv);
              if (placement === "row_root") {
                Object.assign(b.scenarios[18]!, secondEnv);
              } else if (placement === "sos_detail") {
                Object.assign(
                  b.scenarios[18]!.sos_detail as unknown as Record<
                    string,
                    unknown
                  >,
                  secondEnv,
                );
              }
            },
            (attIdx, attPayload) => {
              if (attIdx !== 18) {
                return false;
              }
              if (placement === "sr") {
                Object.assign(
                  attPayload.server_readback as Record<string, unknown>,
                  secondEnv,
                );
                return true;
              }
              if (placement === "att_root") {
                Object.assign(attPayload, secondEnv);
                return true;
              }
              return false;
            },
          );
        };

        // Cross-readback contradictions across row_root/att_root/sr/sos_detail
        for (const placement of [
          "row_root",
          "att_root",
          "sr",
          "sos_detail",
        ] as const) {
          const baseObs = makeRetrySosR31("error", 1, 2);

          // Negative A: second readback swaps last scan to infected/true/2 with new timelineId
          const swappedInfected = makeRetrySosR31("error", 1, 2);
          const lastEntry = swappedInfected.timeline[
            swappedInfected.timeline.length - 1
          ] as Record<string, unknown>;
          lastEntry.timelineId = "TL-AND-ATT-SCAN-2-SWAP";
          (lastEntry.payload as Record<string, unknown>).scanStatus =
            "infected";
          (lastEntry.payload as Record<string, unknown>).failClosed = true;
          const negSwap = placeCrossRetrySos(
            placement,
            baseObs,
            "2026-12-13T10:19:43Z",
            swappedInfected,
            "2026-12-13T10:19:44Z",
          );
          expect(negSwap.passed).toBe(false);
          expect(negSwap.liveAcceptanceEligible).toBe(false);
          expect(negSwap.canAutoRecordAcceptance).toBe(false);
          expect(negSwap.errors.map((e) => e.code)).toContain(
            "SOS_TIMELINE_REPLAY_CONFLICT",
          );

          // Negative B: second readback at 19:44 deletes the 19:42 scan entry
          const deletedLast = makeRetrySosR31("error", 1, 2);
          deletedLast.timeline.pop();
          const negDeleted = placeCrossRetrySos(
            placement,
            baseObs,
            "2026-12-13T10:19:43Z",
            deletedLast,
            "2026-12-13T10:19:44Z",
          );
          expect(negDeleted.passed).toBe(false);
          expect(negDeleted.liveAcceptanceEligible).toBe(false);
          expect(negDeleted.canAutoRecordAcceptance).toBe(false);
          expect(negDeleted.errors.map((e) => e.code)).toContain(
            "SOS_TIMELINE_REPLAY_CONFLICT",
          );

          // Positive A: identical reread at 19:43 and 19:44 passes
          const posReread = placeCrossRetrySos(
            placement,
            baseObs,
            "2026-12-13T10:19:43Z",
            makeRetrySosR31("error", 1, 2),
            "2026-12-13T10:19:44Z",
          );
          expect(posReread.errors).toEqual([]);
          expect(posReread.unverifiedItems).toEqual([]);
          expect(posReread.passed).toBe(true);

          // Positive B: earlier readback at 19:41 before retry at 19:42, followed by full readback at 19:44 passes
          const earlierObs = makeRetrySosR31("error", 1, 2);
          earlierObs.timeline.pop();
          const posNewRetry = placeCrossRetrySos(
            placement,
            earlierObs,
            "2026-12-13T10:19:41Z",
            makeRetrySosR31("error", 1, 2),
            "2026-12-13T10:19:44Z",
          );
          expect(posNewRetry.errors).toEqual([]);
          expect(posNewRetry.unverifiedItems).toEqual([]);
          expect(posNewRetry.passed).toBe(true);
        }

        // Single-observation checks across all 5 placements
        for (const placement of [
          "obs",
          "row_root",
          "att_root",
          "sr",
          "sos_detail",
        ] as const) {
          const placeSingle = (sosData: Record<string, unknown>) => {
            const env = toSnakeCaseApiEnvelope(
              sosData,
              `REQ-R31-SCAN-SINGLE-${placement}`,
              "2026-12-13T10:19:44Z",
            );
            return runRound9Case(
              (b) => {
                if (placement === "obs") {
                  b.scenarios[18]!.observed_server_or_recipient =
                    JSON.stringify(env);
                } else if (placement === "row_root") {
                  Object.assign(b.scenarios[18]!, env);
                } else if (placement === "sos_detail") {
                  Object.assign(
                    b.scenarios[18]!.sos_detail as unknown as Record<
                      string,
                      unknown
                    >,
                    env,
                  );
                }
              },
              (attIdx, attPayload) => {
                if (attIdx !== 18) {
                  return false;
                }
                if (placement === "sr") {
                  Object.assign(
                    attPayload.server_readback as Record<string, unknown>,
                    env,
                  );
                  return true;
                }
                if (placement === "att_root") {
                  Object.assign(attPayload, env);
                  return true;
                }
                return false;
              },
            );
          };

          // Negative: 1 -> 3 count jump, and pending/true/0 -> clean/false/1
          for (const badSos of [
            makeRetrySosR31("error", 1, 3),
            makeRetrySosR31("pending", 0, 1),
          ]) {
            const negSingle = placeSingle(badSos);
            expect(negSingle.passed).toBe(false);
            expect(negSingle.liveAcceptanceEligible).toBe(false);
            expect(negSingle.canAutoRecordAcceptance).toBe(false);
            expect(negSingle.errors.length).toBeGreaterThan(0);
          }

          // Positive: unavailable/true/0 -> clean/false/1
          const posUnavail = placeSingle(makeRetrySosR31("unavailable", 0, 1));
          expect(posUnavail.errors).toEqual([]);
          expect(posUnavail.unverifiedItems).toEqual([]);
          expect(posUnavail.passed).toBe(true);
        }
      }, 90_000);

      it("6. allows legitimate ops_alert_rendered client clock ahead of server clock up to 5 minutes while preserving latency, readback ceiling, and >5m bounds", () => {
        const makeSkewedOpsRenderedSos = (
          renderedAt: string,
          recordedAt: string,
          fleetConfirmedAt = "2026-12-13T10:19:20Z",
          eventType = "ops_alert_rendered",
        ) => {
          const s = makeReconciledOpsSos();
          const latencyMs =
            Date.parse(renderedAt) - Date.parse(fleetConfirmedAt);
          s.timeline.push({
            timelineId: "TL-AND-OPS-RENDER-R31",
            sosEventId: "SOS-ANDROID-001",
            eventType,
            actorType: eventType === "ops_alert_rendered" ? "ops" : "system",
            actorId:
              eventType === "ops_alert_rendered"
                ? "DUTY-TEST-01"
                : "system.incident-sync",
            occurredAt: renderedAt,
            recordedAt,
            payload:
              eventType === "ops_alert_rendered"
                ? {
                    incidentId: (s.event as Record<string, unknown>).incidentId,
                    fleetReportConfirmedAt: fleetConfirmedAt,
                    opsAlertRenderedAt: renderedAt,
                    opsAlertReceiptRecordedAt: recordedAt,
                    alertToOpsLatencyMs: latencyMs,
                  }
                : {
                    attachmentId: "ATT-NON-OPS-01",
                  },
          });
          return s;
        };

        // Positive 1: 200ms client clock ahead (renderedAt=19:38.000Z, server recordedAt=19:37.800Z)
        const pos200ms = runRound9Case((b) => {
          const env = toSnakeCaseApiEnvelope(
            makeSkewedOpsRenderedSos(
              "2026-12-13T10:19:38.000Z",
              "2026-12-13T10:19:37.800Z",
            ),
            "REQ-R31-SKEW-200MS",
            "2026-12-13T10:19:44Z",
          );
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(env);
        });
        expect(pos200ms.errors).toEqual([]);
        expect(pos200ms.unverifiedItems).toEqual([]);
        expect(pos200ms.passed).toBe(true);
        expect(pos200ms.liveAcceptanceEligible).toBe(true);
        expect(pos200ms.canAutoRecordAcceptance).toBe(false);

        // Positive 2: 4m59s client clock ahead inside widened scenario window and <= meta.timestamp
        const pos4m59s = runRound9Case((b) => {
          b.scenarios[18]!.UTC_end = "2026-12-13T10:25:00Z";
          b.scenarios[20]!.UTC_start = "2026-12-13T10:25:10Z";
          b.scenarios[20]!.UTC_end = "2026-12-13T10:25:45Z";
          const env = toSnakeCaseApiEnvelope(
            makeSkewedOpsRenderedSos(
              "2026-12-13T10:24:37.000Z",
              "2026-12-13T10:19:38.000Z",
            ),
            "REQ-R31-SKEW-4M59S",
            "2026-12-13T10:24:50Z",
          );
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(env);
        });
        expect(pos4m59s.errors).toEqual([]);
        expect(pos4m59s.unverifiedItems).toEqual([]);
        expect(pos4m59s.passed).toBe(true);

        // Negative 1: > 5 minutes client clock ahead (5m01s) rejected
        const neg5m01s = runRound9Case((b) => {
          b.scenarios[18]!.UTC_end = "2026-12-13T10:25:00Z";
          b.scenarios[20]!.UTC_start = "2026-12-13T10:25:10Z";
          b.scenarios[20]!.UTC_end = "2026-12-13T10:25:45Z";
          const env = toSnakeCaseApiEnvelope(
            makeSkewedOpsRenderedSos(
              "2026-12-13T10:24:39.001Z",
              "2026-12-13T10:19:38.000Z",
            ),
            "REQ-R31-SKEW-5M01S",
            "2026-12-13T10:24:50Z",
          );
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(env);
        });
        expect(neg5m01s.passed).toBe(false);
        expect(neg5m01s.liveAcceptanceEligible).toBe(false);
        expect(neg5m01s.canAutoRecordAcceptance).toBe(false);
        expect(neg5m01s.errors.map((e) => e.code)).toContain(
          "MISSING_OR_NEGATIVE_READBACK_TEXT",
        );

        // Negative 2: negative latency (renderedAt < fleetReportConfirmedAt) rejected
        const negLatency = runRound9Case((b) => {
          const env = toSnakeCaseApiEnvelope(
            makeSkewedOpsRenderedSos(
              "2026-12-13T10:19:19.000Z",
              "2026-12-13T10:19:19.000Z",
            ),
            "REQ-R31-SKEW-NEGLAT",
            "2026-12-13T10:19:44Z",
          );
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(env);
        });
        expect(negLatency.passed).toBe(false);
        expect(negLatency.liveAcceptanceEligible).toBe(false);
        expect(negLatency.canAutoRecordAcceptance).toBe(false);
        expect(negLatency.errors.length).toBeGreaterThan(0);

        // Negative 3: renderedAt > meta.timestamp (readback ceiling) rejected
        const negPastMeta = runRound9Case((b) => {
          const env = toSnakeCaseApiEnvelope(
            makeSkewedOpsRenderedSos(
              "2026-12-13T10:19:44.500Z",
              "2026-12-13T10:19:43.000Z",
            ),
            "REQ-R31-SKEW-META",
            "2026-12-13T10:19:44Z",
          );
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(env);
        });
        expect(negPastMeta.passed).toBe(false);
        expect(negPastMeta.liveAcceptanceEligible).toBe(false);
        expect(negPastMeta.canAutoRecordAcceptance).toBe(false);
        expect(negPastMeta.errors.length).toBeGreaterThan(0);

        // Negative 4: non-ops_alert_rendered entry with recordedAt < occurredAt still rejected
        const negNonOpsSkew = runRound9Case((b) => {
          const s = makeReconciledOpsSos();
          s.timeline.push(
            {
              timelineId: "TL-AND-ATT-UP-SKEW",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_uploaded",
              actorType: "driver",
              actorId: "TEST-DRIVER-01",
              occurredAt: "2026-12-13T10:19:26.000Z",
              recordedAt: "2026-12-13T10:19:26.000Z",
              payload: {
                attachmentId: "ATT-SKEW-01",
              },
            },
            {
              timelineId: "TL-AND-ATT-SCAN-SKEW",
              sosEventId: "SOS-ANDROID-001",
              eventType: "attachment_scan_updated",
              actorType: "system",
              actorId: "clamav-managed-scanner",
              occurredAt: "2026-12-13T10:19:38.000Z",
              recordedAt: "2026-12-13T10:19:37.800Z",
              payload: {
                attachmentId: "ATT-SKEW-01",
                scanStatus: "clean",
                scanAttemptCount: 1,
                failClosed: false,
              },
            },
          );
          const env = toSnakeCaseApiEnvelope(
            s,
            "REQ-R31-SKEW-NONOPS",
            "2026-12-13T10:19:44Z",
          );
          b.scenarios[18]!.observed_server_or_recipient = JSON.stringify(env);
        });
        expect(negNonOpsSkew.passed).toBe(false);
        expect(negNonOpsSkew.liveAcceptanceEligible).toBe(false);
        expect(negNonOpsSkew.canAutoRecordAcceptance).toBe(false);
        expect(negNonOpsSkew.errors.length).toBeGreaterThan(0);
      }, 60_000);
    });
  });
});

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
