import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEV_TASK_ID,
  ENV_VARS,
  EXPECTED_DRIVER_APP,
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
} from "../../../e2e/system-remediation/sr-live-driver-001/evidence";

const ARTIFACT_SOURCE_SHA = "0e722795dec202e960e504a8fa67526fc567ed0f";
const CHECKER_SHA = "7edcd587e2b824aec37a3ca291ae3bf6be37bf2c";
const LIVE_RUNTIME_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

const ANDROID_BUILD_ID = "cb4b7f81-90bd-481e-970a-fbb1009582c0";
const IOS_BUILD_ID = "3f4d1b8b-9811-4d03-ab31-e7554de30bff";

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

  return {
    id,
    platform,
    readbackStatus: "observed",
    metadataComparison: {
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
      sizeBytes: isAndroid ? 48_120_320 : 52_940_800,
      sha256: sha256Hex(`signed-${platform.toLowerCase()}-artifact`),
      signedRedirectUrlRecorded: false,
      rawUrlRecorded: false,
      packagedIdentity: {
        appIdentifier: EXPECTED_DRIVER_APP.appIdentifier,
        appVersion: EXPECTED_DRIVER_APP.appVersion,
        appBuildVersion,
        matchesExpectedDriverIdentifier: true,
      },
      inspection: {
        signature_verified: true,
        device_identifiers_recorded: false,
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
  const syntheticTaskRef =
    scenario === "order_accept_trip_navigation" ||
    scenario === "proof_photo_capture_and_readback"
      ? orderRef
      : `TEST-${platform}-${scenario.toUpperCase()}-001`;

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
    observed_client: `Observed ${scenario} state on ${alias}`,
    observed_server_or_recipient: `Server readback confirmed ${scenario} for ${alias}`,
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
    case "order_accept_trip_navigation":
      record.navigation_detail = {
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
        duplicate_detected: false,
        server_timeline_correlated: true,
      };
      break;
    case "weak_network_offline_recovery":
      record.lifecycle_detail = {
        network_state: "offline_then_4g_recovered",
        os_permission_state: "always_location_granted",
        duplicate_detected: false,
        server_timeline_correlated: true,
      };
      break;
    case "process_kill_and_reopen":
      record.lifecycle_detail = {
        network_state: "online_after_force_stop",
        os_permission_state: "always_location_granted",
        claimed_continuous_tracking_while_killed: false,
        duplicate_detected: false,
        server_timeline_correlated: true,
      };
      break;
    case "device_reboot_recovery":
      record.lifecycle_detail = {
        network_state: "online_after_reboot",
        os_permission_state: "always_location_granted",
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

    it("passes complete Android + iOS bundle with separated SHAs while keeping canAutoRecordAcceptance=false", () => {
      const bundle = makeValidBundle();
      const evaluation = evaluateLiveDriverEvidence(bundle, {
        expectedLiveCandidateSha: LIVE_RUNTIME_SHA,
        expectedCheckerSha: CHECKER_SHA,
      });

      expect(evaluation.originalTaskId).toBe(ORIGINAL_TASK_ID);
      expect(evaluation.devTaskId).toBe(DEV_TASK_ID);
      expect(evaluation.passed).toBe(true);
      expect(evaluation.liveAcceptanceEligible).toBe(true);
      expect(evaluation.canAutoRecordAcceptance).toBe(false);
      expect(evaluation.errors).toEqual([]);
      expect(evaluation.sensitiveLeaks).toEqual([]);
      expect(evaluation.gates).toEqual({
        authorized_android_ios_devices: "pass",
        native_build_candidate: "pass",
        background_offline_sos_evidence: "pass",
        live_candidate_sha: "pass",
      });
      expect(evaluation.versions).toEqual({
        artifactSourceSha: ARTIFACT_SOURCE_SHA,
        checkerSha: CHECKER_SHA,
        observedRuntimeSha: LIVE_RUNTIME_SHA,
        liveCandidateSha: LIVE_RUNTIME_SHA,
        observedBackendVersion: "drts-api-2026.12.13-rc1",
      });
      expect(evaluation.versions.artifactSourceSha).not.toBe(
        evaluation.versions.checkerSha,
      );
      expect(evaluation.versions.artifactSourceSha).not.toBe(
        evaluation.versions.observedRuntimeSha,
      );
      expect(evaluation.offlineVerificationBoundaries.length).toBeGreaterThan(
        0,
      );
    });

    it("verifies referenced artifact files on disk via env loader and rejects tampered bytes or path traversal", () => {
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sr-live-driver-files-"),
      );
      try {
        const bundle = makeValidBundle();
        const evidenceRoot = path.join(tmpDir, "evidence-root");
        for (const scenario of bundle.scenarios) {
          const payload = JSON.stringify({
            platform: scenario.platform,
            scenario: scenario.scenario,
            outcome: scenario.outcome,
          });
          const fullPath = path.join(
            evidenceRoot,
            scenario.redacted_evidence_path,
          );
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, payload, "utf8");
          scenario.redacted_evidence_sha256 = sha256Hex(payload);
        }

        const receiptPath = path.join(tmpDir, "receipt.json");
        fs.writeFileSync(
          receiptPath,
          JSON.stringify(bundle.buildReceipt),
          "utf8",
        );
        delete bundle.buildReceipt;

        const bundlePath = path.join(tmpDir, "bundle.json");
        fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");

        const passing = loadAndEvaluateLiveDriverEvidenceFromEnv({
          [ENV_VARS.EVIDENCE_PATH]: bundlePath,
          [ENV_VARS.BUILD_RECEIPT_PATH]: receiptPath,
          [ENV_VARS.EVIDENCE_ROOT_DIR]: evidenceRoot,
          [ENV_VARS.EXPECTED_LIVE_SHA]: LIVE_RUNTIME_SHA,
          [ENV_VARS.EXPECTED_CHECKER_SHA]: CHECKER_SHA,
        });
        expect(passing.passed).toBe(true);
        expect(passing.unverifiedItems).toEqual([]);

        // Tamper one referenced file on disk -> hash mismatch
        const targetFile = path.join(
          evidenceRoot,
          bundle.scenarios[0]!.redacted_evidence_path,
        );
        fs.writeFileSync(targetFile, '{"tampered":true}', "utf8");
        const tampered = loadAndEvaluateLiveDriverEvidenceFromEnv({
          [ENV_VARS.EVIDENCE_PATH]: bundlePath,
          [ENV_VARS.BUILD_RECEIPT_PATH]: receiptPath,
          [ENV_VARS.EVIDENCE_ROOT_DIR]: evidenceRoot,
        });
        expect(tampered.passed).toBe(false);
        expect(tampered.errors.map((e) => e.code)).toContain(
          "REFERENCED_EVIDENCE_HASH_MISMATCH",
        );

        // Path traversal attempt -> INVALID_EVIDENCE_PATH
        bundle.scenarios[0]!.redacted_evidence_path = "../../etc/passwd";
        fs.writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
        const traversal = loadAndEvaluateLiveDriverEvidenceFromEnv({
          [ENV_VARS.EVIDENCE_PATH]: bundlePath,
          [ENV_VARS.BUILD_RECEIPT_PATH]: receiptPath,
          [ENV_VARS.EVIDENCE_ROOT_DIR]: evidenceRoot,
        });
        expect(traversal.passed).toBe(false);
        expect(traversal.errors.map((e) => e.code)).toContain(
          "INVALID_EVIDENCE_PATH",
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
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
  });
});
