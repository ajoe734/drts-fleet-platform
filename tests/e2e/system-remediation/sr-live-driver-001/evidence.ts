import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactPii } from "../shared/pii-redactor";

export const ORIGINAL_TASK_ID = "SR-LIVE-DRIVER-001" as const;
export const DEV_TASK_ID = "SR-LIVE-DRIVER-001-DEV" as const;

export const ORIGINAL_REQUIRED_ACCEPTANCE_KEYS = [
  "authorized_android_ios_devices",
  "native_build_candidate",
  "background_offline_sos_evidence",
  "live_candidate_sha",
] as const;

export type OriginalAcceptanceKey =
  (typeof ORIGINAL_REQUIRED_ACCEPTANCE_KEYS)[number];

export const KNOWN_HISTORICAL_ERRORED_BUILD_IDS = Object.freeze([
  "cb4b7f81-90bd-481e-970a-fbb1009582c0",
  "3f4d1b8b-9811-4d03-ab31-e7554de30bff",
] as const);

export const REQUIRED_PLATFORMS = ["ANDROID", "IOS"] as const;
export type NativePlatform = (typeof REQUIRED_PLATFORMS)[number];

export const EXPECTED_DRIVER_APP = Object.freeze({
  projectId: "7f8583f8-a32d-49b8-973d-ddd34ac9b71c",
  slug: "drts-driver-app",
  ownerAccount: "ajoe734",
  appIdentifier: "com.cctechsupport.drts.driver",
  appVersion: "0.1.0",
  androidVersionCode: "1",
  iosBuildNumber: "1",
  scheme: "drts-driver",
});

export const REQUIRED_LIFECYCLE_SCENARIOS = [
  "permissions_denied_and_regranted",
  "auth_and_keyboard_input",
  "order_accept_trip_navigation",
  "proof_photo_capture_and_readback",
  "foreground_background_lockscreen",
  "weak_network_offline_recovery",
  "process_kill_and_reopen",
  "device_reboot_recovery",
  "push_notification_delivery",
  "offline_sos_recovery_and_settlement",
  "post_test_cleanup",
] as const;

export type LifecycleScenarioName =
  (typeof REQUIRED_LIFECYCLE_SCENARIOS)[number];

export const REQUIRED_PERMISSIONS = [
  "location",
  "camera",
  "notifications",
] as const;

export type DriverPermissionName = (typeof REQUIRED_PERMISSIONS)[number];

export const ENV_VARS = Object.freeze({
  EVIDENCE_PATH: "SR_LIVE_DRIVER_001_EVIDENCE_PATH",
  BUILD_RECEIPT_PATH: "SR_LIVE_DRIVER_001_BUILD_RECEIPT_PATH",
  EXPECTED_LIVE_SHA: "SR_LIVE_DRIVER_001_EXPECTED_LIVE_SHA",
  EXPECTED_CHECKER_SHA: "SR_LIVE_DRIVER_001_EXPECTED_CHECKER_SHA",
  EVIDENCE_ROOT_DIR: "SR_LIVE_DRIVER_001_EVIDENCE_ROOT_DIR",
});

export type GateStatus = "pass" | "fail" | "unverified";

export interface ValidationIssue {
  code: string;
  gate: OriginalAcceptanceKey | "bundle";
  path: string;
  message: string;
}

export interface UnverifiedItem {
  code: string;
  gate: OriginalAcceptanceKey | "bundle";
  path: string;
  message: string;
  blocksLiveAcceptance: boolean;
}

export interface SensitiveLeakFinding {
  code: string;
  path: string;
  category: string;
}

export interface BackendVersionReadbackInput {
  source: string;
  observedVersion: string;
  observedSha: string;
  observedAtUtc: string;
  readbackRef: string;
}

export interface VersionBindingInput {
  artifactSourceSha: string;
  checkerSha: string;
  observedRuntimeSha: string;
  observedBackendVersion: string;
  observedAtUtc: string;
  liveCandidateSha: string;
  releaseControlRef: string;
  backendVersionReadback?: BackendVersionReadbackInput | undefined;
}

export interface BuildEntryReceiptInput {
  id: string;
  platform: string;
  readbackStatus: string;
  metadataComparison?:
    | {
        id?: string | null | undefined;
        platform?: string | null | undefined;
        project?:
          | {
              id?: string | null | undefined;
              slug?: string | null | undefined;
              ownerAccount?: string | null | undefined;
              matchesConfiguredProjectId?: boolean | undefined;
              matchesExpectedSlug?: boolean | undefined;
              matchesExpectedOwner?: boolean | undefined;
            }
          | null
          | undefined;
        appIdentity?:
          | {
              expectedAppIdentifier?: string | null | undefined;
              reportedAppIdentifier?: string | null | undefined;
              matchesExpectedIfPresent?: boolean | undefined;
            }
          | null
          | undefined;
        profileAndDistribution?:
          | {
              buildProfile?: string | null | undefined;
              distribution?: string | null | undefined;
              isForIosSimulator?: boolean | undefined;
            }
          | null
          | undefined;
        version?:
          | {
              appVersion?: string | null | undefined;
              appBuildVersion?: string | null | undefined;
              matchesCheckedOutAppVersion?: boolean | undefined;
              matchesCheckedOutBuildVersion?: boolean | undefined;
            }
          | null
          | undefined;
        sourceRevision?:
          | {
              gitCommitHash?: string | null | undefined;
              expectedSourceSha?: string | null | undefined;
              checkedOutHeadSha?: string | null | undefined;
              matchesExpectedSourceSha?: boolean | undefined;
            }
          | null
          | undefined;
        terminalState?:
          | {
              status?: string | null | undefined;
              isTerminal?: boolean | undefined;
              isFinished?: boolean | undefined;
              isErrored?: boolean | undefined;
            }
          | null
          | undefined;
      }
    | null
    | undefined;
  artifactReadback?:
    | {
        status?: string | null | undefined;
        sizeBytes?: number | undefined;
        sha256?: string | null | undefined;
        signedRedirectUrlRecorded?: boolean | undefined;
        rawUrlRecorded?: boolean | undefined;
        packagedIdentity?:
          | {
              appIdentifier?: string | null | undefined;
              appVersion?: string | null | undefined;
              appBuildVersion?: string | null | undefined;
              matchesExpectedDriverIdentifier?: boolean | undefined;
            }
          | null
          | undefined;
        inspection?:
          | {
              platform?: string | null | undefined;
              archive_format?: string | null | undefined;
              size_bytes?: number | undefined;
              sha256?: string | null | undefined;
              app_identifier?: string | null | undefined;
              app_version?: string | null | undefined;
              app_build_version?: string | null | undefined;
              signature_verified?: boolean | undefined;
              device_identifiers_recorded?: boolean | undefined;
              provisioning_profile?:
                | {
                    device_identifiers_recorded?: boolean | undefined;
                  }
                | null
                | undefined;
            }
          | null
          | undefined;
      }
    | null
    | undefined;
}

export interface BuildReceiptInput {
  schemaVersion: number;
  mode: string;
  checkedOutHeadSha: string;
  expectedSourceSha: string;
  status: string;
  project?:
    | {
        projectId?: string | null | undefined;
        expectedProjectId?: string | null | undefined;
        slug?: string | null | undefined;
        ownerAccount?: string | null | undefined;
        appIdentifier?: string | null | undefined;
        checkedOutAppVersion?: string | null | undefined;
        checkedOutAndroidVersionCode?: string | null | undefined;
        checkedOutIosBuildNumber?: string | null | undefined;
      }
    | null
    | undefined;
  guardrails?:
    | {
        readOnlyLookupMode?: boolean | undefined;
        buildTriggered?: boolean | undefined;
        storeSubmissionTriggered?: boolean | undefined;
        privateKeysReadOrExported?: boolean | undefined;
        secretExported?: boolean | undefined;
        signedUrlsRecorded?: boolean | undefined;
        rawUrlsRecorded?: boolean | undefined;
      }
    | null
    | undefined;
  builds?: BuildEntryReceiptInput[] | undefined;
  downstreamCardBindings?:
    | Record<
        string,
        {
          requiredAcceptanceKey?: string | undefined;
          targetBuildIds?: string[] | undefined;
          nativeBuildCandidateVerified?: boolean | undefined;
          physicalDeviceLifecycleGatesIncluded?: boolean | undefined;
        }
      >
    | undefined;
}

export interface InstalledBuildRefInput {
  build_id: string;
  build_receipt_ref: string;
  source_SHA: string;
  app_identifier: string;
  app_version: string;
  app_build_version: string;
  artifact_sha256: string;
}

export interface AuthorizedDeviceInput {
  platform: NativePlatform;
  device_alias: string;
  OS: string;
  model: string;
  is_physical_device: boolean;
  is_emulator: boolean;
  operator_ref: string;
  authorization_window_ref: string;
  authorized_window_start_utc: string;
  authorized_window_end_utc: string;
  installed_build: InstalledBuildRefInput;
}

export interface TestEnvironmentInput {
  dedicatedTestTenantRef: string;
  fleetOperatorApprovalRef: string;
  isolatedSosRecipientRef: string;
  isolatedSosRecipientConsentRef: string;
  stationarySafeEnvironmentConfirmed: boolean;
  productionDispatchUntouched: boolean;
}

export interface AuthKeyboardDetail {
  registration_or_login_observed: boolean;
  task_list_reached_observed: boolean;
  keyboard_input_observed: boolean;
  server_session_readback_observed: boolean;
  credentials_and_registration_code_redacted: boolean;
}

export interface PermissionMatrixEntry {
  denied_observed: boolean;
  regranted_observed: boolean;
}

export interface NavigationDetail {
  map_ui_observed: boolean;
  external_navigation_return_observed: boolean;
  server_order_readback_observed: boolean;
}

export interface ProofDetail {
  camera_capture_observed: boolean;
  non_pii_test_photo: boolean;
  server_attachment_readback_observed: boolean;
}

export interface LifecycleDetail {
  network_state: string;
  os_permission_state: string;
  foreground_observed?: boolean | undefined;
  background_or_lockscreen_observed?: boolean | undefined;
  background_delivery_state?: string | undefined;
  claimed_continuous_tracking_while_killed?: boolean | undefined;
  recovery_same_order_readback_observed?: boolean | undefined;
  duplicate_detected: boolean;
  server_timeline_correlated: boolean;
}

export interface PushDetail {
  push_event_id: string;
  device_receipt_observed: boolean;
  server_event_correlated: boolean;
}

export interface SosDetail {
  sos_event_id: string;
  isolated_recipient_authorized: boolean;
  isolated_recipient_ref: string;
  production_emergency_not_triggered: boolean;
  offline_pending_observed: boolean;
  recipient_unreceived_while_offline_observed: boolean;
  emitted_at_utc: string;
  server_ingested_at_utc: string;
  recipient_acked_at_utc: string;
  recipient_settled_at_utc: string;
  attachment_or_status_readback_observed: boolean;
}

export interface CleanupDetail {
  logged_out: boolean;
  session_revoked: boolean;
  synthetic_order_released: boolean;
  customer_data_untouched: boolean;
  unresolved_items: string[];
}

export interface DriverScenarioRecordInput {
  platform: NativePlatform;
  device_alias: string;
  OS: string;
  build_receipt_ref: string;
  source_SHA: string;
  observed_runtime_SHA: string;
  scenario: LifecycleScenarioName;
  UTC_start: string;
  UTC_end: string;
  synthetic_task_event_ref: string;
  expected: string;
  observed_client: string;
  observed_server_or_recipient: string;
  outcome: "pass" | "fail" | "not_run";
  redacted_evidence_path: string;
  redacted_evidence_sha256: string;
  cleanup: string;
  permissions_detail?:
    | Record<DriverPermissionName, PermissionMatrixEntry>
    | undefined;
  auth_keyboard_detail?: AuthKeyboardDetail | undefined;
  navigation_detail?: NavigationDetail | undefined;
  proof_detail?: ProofDetail | undefined;
  lifecycle_detail?: LifecycleDetail | undefined;
  push_detail?: PushDetail | undefined;
  sos_detail?: SosDetail | undefined;
  cleanup_detail?: CleanupDetail | undefined;
}

export interface UnverifiedDeclarationInput {
  code: string;
  gate: OriginalAcceptanceKey | "bundle";
  path: string;
  message: string;
  blocksLiveAcceptance: boolean;
}

export interface DriverLiveEvidenceBundleInput {
  schemaVersion: 1;
  taskId: typeof ORIGINAL_TASK_ID;
  evidenceOrigin: string;
  isSynthetic?: boolean | undefined;
  offlineSimulation?: boolean | undefined;
  buildReceiptRef: string;
  versionBinding: VersionBindingInput;
  testEnvironment: TestEnvironmentInput;
  buildReceipt?: BuildReceiptInput | undefined;
  devices: AuthorizedDeviceInput[];
  scenarios: DriverScenarioRecordInput[];
  unverifiedDeclarations?: UnverifiedDeclarationInput[] | undefined;
}

export interface EvaluateOptions {
  buildReceiptOverride?: unknown;
  expectedLiveCandidateSha?: string | undefined;
  expectedCheckerSha?: string | undefined;
  evidenceRootDir?: string | undefined;
}

export interface DriverLiveEvidenceEvaluation {
  originalTaskId: typeof ORIGINAL_TASK_ID;
  devTaskId: typeof DEV_TASK_ID;
  structuralValid: boolean;
  passed: boolean;
  liveAcceptanceEligible: boolean;
  canAutoRecordAcceptance: false;
  gates: Record<OriginalAcceptanceKey, GateStatus>;
  versions: {
    artifactSourceSha: string | null;
    checkerSha: string | null;
    observedRuntimeSha: string | null;
    liveCandidateSha: string | null;
    observedBackendVersion: string | null;
  };
  errors: ValidationIssue[];
  unverifiedItems: UnverifiedItem[];
  sensitiveLeaks: SensitiveLeakFinding[];
  offlineVerificationBoundaries: string[];
}

const SHA40_REGEX = /^[0-9a-f]{40}$/;
const SHA64_REGEX = /^[0-9a-f]{64}$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

const PLACEHOLDER_EXACT_VALUES = new Set([
  "",
  "tbd",
  "todo",
  "n/a",
  "na",
  "none",
  "null",
  "undefined",
  "mock",
  "dummy",
  "placeholder",
  "fake",
  "stub",
  "pass",
  "ok",
  "ready",
  "pending",
  "695/695",
  "driver-device-handoff.md",
]);

const PLACEHOLDER_PATH_TOKENS = [
  "driver-device-handoff.md",
  "placeholder",
  "/dev/null",
];

const FORBIDDEN_SENSITIVE_KEY_NAMES = new Set([
  "imei",
  "udid",
  "device_serial",
  "serial_number",
  "iccid",
  "push_token",
  "apns_token",
  "fcm_token",
  "expo_push_token",
  "registration_code",
  "activation_code",
  "otp",
  "password",
  "secret",
  "token",
  "access_token",
  "refresh_token",
  "auth_token",
  "authorization",
  "cookie",
  "private_key",
  "phone",
  "phone_number",
  "mobile",
  "email",
  "national_id",
  "lat",
  "lng",
  "latitude",
  "longitude",
  "gps_track",
  "raw_trajectory",
  "waypoints",
]);

const FORBIDDEN_RAW_URL_REGEX = /https?:\/\/[^\s"'<>]+/i;
const FORBIDDEN_RAW_URL_GLOBAL_REGEX = /https?:\/\/[^\s"'<>]+/gi;
const FORBIDDEN_SIGNED_PARAM_REGEX =
  /(?:X-Goog-Signature|X-Goog-Credential|AWSAccessKeyId|X-Amz-Signature|X-Amz-Credential)/i;
const FORBIDDEN_SIGNED_PARAM_GLOBAL_REGEX =
  /(?:X-Goog-Signature|X-Goog-Credential|AWSAccessKeyId|X-Amz-Signature|X-Amz-Credential)(?:\s*[=:]\s*[^\s&"'<>]+)?/gi;
const FORBIDDEN_PRIVATE_KEY_REGEX =
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/i;
const FORBIDDEN_PRIVATE_KEY_BLOCK_GLOBAL_REGEX =
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/gi;
const FORBIDDEN_PRIVATE_KEY_GLOBAL_REGEX =
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/gi;
const FORBIDDEN_JWT_REGEX =
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;
const FORBIDDEN_JWT_GLOBAL_REGEX =
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const FORBIDDEN_EXPO_PUSH_REGEX = /\b(?:Exponent|Expo)PushToken\[[^\]]+\]/i;
const FORBIDDEN_EXPO_PUSH_GLOBAL_REGEX =
  /\b(?:Exponent|Expo)PushToken\[[^\]]+\]/gi;
const FORBIDDEN_FCM_TOKEN_REGEX = /[A-Za-z0-9_-]{12,}:APA91b[A-Za-z0-9_-]{10,}/;
const FORBIDDEN_FCM_TOKEN_GLOBAL_REGEX =
  /[A-Za-z0-9_-]{12,}:APA91b[A-Za-z0-9_-]{10,}/g;
const FORBIDDEN_APPLE_UDID_REGEX = /\b00008\d{3}-[0-9A-Fa-f]{16}\b/;
const FORBIDDEN_APPLE_UDID_GLOBAL_REGEX = /\b00008\d{3}-[0-9A-Fa-f]{16}\b/gi;
const FORBIDDEN_LABELED_DEVICE_SECRET_REGEX =
  /(?:["']?\b(?:imei|udid|registration_code|activation_code|otp|push_token|apns_token|fcm_token)\b["']?)\s*[:=]\s*(?:["']\s*)?(?!\[REDACTED(?:_[A-Z0-9_]+)?\])[A-Za-z0-9_+.-]{4,}/i;
const FORBIDDEN_LABELED_DEVICE_SECRET_GLOBAL_REGEX =
  /(["']?\b(?:imei|udid|registration_code|activation_code|otp|push_token|apns_token|fcm_token)\b["']?\s*[:=]\s*["']?)(?!\[REDACTED(?:_[A-Z0-9_]+)?\])([^\s"',;}]+)(["']?)/gi;
const FORBIDDEN_E164_PHONE_REGEX = /(?<![A-Za-z0-9])\+\d{8,15}\b/;
const FORBIDDEN_E164_PHONE_GLOBAL_REGEX = /(?<![A-Za-z0-9])\+\d{8,15}\b/g;
const FORBIDDEN_TAIWAN_MOBILE_INLINE_REGEX = /\b09\d{2}[- ]?\d{3}[- ]?\d{3}\b/;
const FORBIDDEN_TAIWAN_LANDLINE_INLINE_REGEX =
  /\b0[2-8][- ]?\d{3,4}[- ]?\d{4}\b/;
const FORBIDDEN_EMAIL_INLINE_REGEX =
  /\b[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+\b/;
const FORBIDDEN_EMAIL_INLINE_GLOBAL_REGEX =
  /\b[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+\b/gi;
const FORBIDDEN_ROC_ID_INLINE_REGEX = /\b[A-Z][1289]\d{8}\b/;
const FORBIDDEN_CARD_INLINE_REGEX = /\b(?:\d{4}[- ]?){3}\d{4}\b/;
const FORBIDDEN_GPS_COORDS_REGEX =
  /(?:^|[\s([{"':=,])(-?(?:[1-8]?\d(?:\.\d{3,})|90(?:\.0{3,})))\s*,\s*(-?(?:1[0-7]\d(?:\.\d{3,})|[1-9]?\d(?:\.\d{3,})|180(?:\.0{3,})))(?=$|[\s)\]}"',;])/g;

const SAFE_DIAGNOSTIC_PATH_REGEX =
  /^\$(?:\.[A-Za-z0-9_-]+|\[\d+\]|\["[A-Za-z0-9_.-]+"\])*$/;
const SAFE_DIAGNOSTIC_CODE_REGEX = /^[A-Z][A-Z0-9_]{1,63}$/;
const SAFE_OBJECT_KEY_REGEX = /^[A-Za-z0-9_-]+$/;

const DUMMY_REFERENCE_TOKENS = new Set([
  "x",
  "xx",
  "xxx",
  "test",
  "sample",
  "abc",
  "xyz",
  "foo",
  "bar",
  "123",
  "1234",
]);

const RESERVED_NON_VERSIONS = new Set([
  "x",
  "latest",
  "unknown",
  "dev",
  "prod",
  "staging",
  "local",
  "test",
  "version",
]);

const VALID_BACKGROUND_DELIVERY_STATES = new Set([
  "deferred_offline_then_replayed",
  "cannot_send_in_background",
  "queued_pending_recovery",
  "delivered_with_receipt",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlaceholderValue(value: unknown): boolean {
  if (!isNonEmptyString(value)) {
    return true;
  }
  const normalized = value.trim().toLowerCase();
  if (PLACEHOLDER_EXACT_VALUES.has(normalized)) {
    return true;
  }
  return PLACEHOLDER_PATH_TOKENS.some((token) => normalized.includes(token));
}

function isSubstantiveText(value: unknown, minLen = 8): boolean {
  if (isPlaceholderValue(value)) {
    return false;
  }
  const trimmed = (value as string).trim();
  if (trimmed.length < minLen) {
    return false;
  }
  const compact = trimmed.replace(/\s+/g, "");
  if (/^(.)\1+$/.test(compact)) {
    return false;
  }
  const wordTokens = trimmed
    .split(/[\s,;:./_-]+/)
    .filter((token) => token.length >= 2);
  const cjkChars = trimmed.match(/[\u4e00-\u9fff]/g) ?? [];
  return wordTokens.length >= 2 || cjkChars.length >= 4;
}

function isValidReferenceId(value: unknown): value is string {
  if (isPlaceholderValue(value)) {
    return false;
  }
  const trimmed = (value as string).trim();
  if (trimmed.length < 3 || DUMMY_REFERENCE_TOKENS.has(trimmed.toLowerCase())) {
    return false;
  }
  return !/^(.)\1+$/.test(trimmed);
}

function isValidBackendVersion(value: unknown): value is string {
  if (isPlaceholderValue(value)) {
    return false;
  }
  const trimmed = (value as string).trim();
  if (
    trimmed.length < 5 ||
    /\s/.test(trimmed) ||
    RESERVED_NON_VERSIONS.has(trimmed.toLowerCase())
  ) {
    return false;
  }
  const hasSemverOrCalver = /\d+\.\d+(?:\.\d+)?/.test(trimmed);
  const hasRevisionTag =
    /^(?:[a-z][a-z0-9-]{2,}-\d{3,}-[a-z0-9]{3,}|(?:sha-)?[0-9a-f]{7,40})$/i.test(
      trimmed,
    );
  return hasSemverOrCalver || hasRevisionTag;
}

function isValidWeakNetworkRecoveryState(value: unknown): boolean {
  if (isPlaceholderValue(value)) {
    return false;
  }
  const normalized = (value as string).trim().toLowerCase();
  if (/\b(?:online_only|always_online|normal_online)\b/.test(normalized)) {
    return false;
  }
  const hasDegradedOrOffline =
    /(?:offline|weak|degraded|loss|airplane|disconnected|2g|3g|throttl|no_network)/.test(
      normalized,
    );
  const hasRecoveryOrReconnect =
    /(?:recover|restor|reconnect|4g|5g|lte|wifi|online)/.test(normalized);
  return hasDegradedOrOffline && hasRecoveryOrReconnect;
}

function isKnownHistoricalErroredBuildId(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (KNOWN_HISTORICAL_ERRORED_BUILD_IDS as readonly string[]).includes(value)
  );
}

function isValidSha40(value: unknown): value is string {
  return typeof value === "string" && SHA40_REGEX.test(value);
}

function isValidSha64(value: unknown): value is string {
  return typeof value === "string" && SHA64_REGEX.test(value);
}

function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value);
}

function parseUtcTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || !ISO_UTC_REGEX.test(value)) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isAllowedRedactedValue(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^\[REDACTED(?:_[A-Z0-9_]+)?\]$/.test(value.trim())
  );
}

/**
 * Redacts PII, credentials, URLs, device identifiers, push tokens, and GPS coordinates.
 */
export function redactDriverEvidenceText(input: string): string {
  if (typeof input !== "string" || !input) {
    return input;
  }
  let result = input;
  result = result.replace(FORBIDDEN_RAW_URL_GLOBAL_REGEX, "[REDACTED_URL]");
  result = result.replace(
    FORBIDDEN_EMAIL_INLINE_GLOBAL_REGEX,
    "[REDACTED_EMAIL]",
  );
  result = result.replace(
    FORBIDDEN_SIGNED_PARAM_GLOBAL_REGEX,
    "[REDACTED_CREDENTIAL]",
  );
  result = result.replace(
    FORBIDDEN_PRIVATE_KEY_BLOCK_GLOBAL_REGEX,
    "[REDACTED_PRIVATE_KEY]",
  );
  result = result.replace(
    FORBIDDEN_PRIVATE_KEY_GLOBAL_REGEX,
    "[REDACTED_PRIVATE_KEY]",
  );
  result = result.replace(FORBIDDEN_JWT_GLOBAL_REGEX, "[REDACTED_JWT]");
  result = result.replace(
    FORBIDDEN_EXPO_PUSH_GLOBAL_REGEX,
    "[REDACTED_PUSH_TOKEN]",
  );
  result = result.replace(
    FORBIDDEN_FCM_TOKEN_GLOBAL_REGEX,
    "[REDACTED_PUSH_TOKEN]",
  );
  result = result.replace(FORBIDDEN_APPLE_UDID_GLOBAL_REGEX, "[REDACTED_UDID]");
  result = result.replace(
    FORBIDDEN_LABELED_DEVICE_SECRET_GLOBAL_REGEX,
    (_m, prefix: string, _val: string, suffix: string) =>
      `${prefix}[REDACTED]${suffix}`,
  );
  result = result.replace(
    FORBIDDEN_E164_PHONE_GLOBAL_REGEX,
    "[REDACTED_PHONE]",
  );
  result = result.replace(FORBIDDEN_GPS_COORDS_REGEX, (full) => {
    const leading = /^[\s([{"':=,]/.test(full) ? full[0] : "";
    return `${leading}[REDACTED_COORDINATES]`;
  });
  result = redactPii(result);
  return result;
}

/**
 * Deep-clones and redacts sensitive fields/values across structured evidence objects.
 */
export function redactDriverEvidenceObject<T>(value: T): T {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return redactDriverEvidenceText(value) as unknown as T;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactDriverEvidenceObject(item),
    ) as unknown as T;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      if (FORBIDDEN_SENSITIVE_KEY_NAMES.has(key.toLowerCase())) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactDriverEvidenceObject(val);
      }
    }
    return out as T;
  }
  return value;
}

function scanStringForLeaks(
  text: string,
  fieldPath: string,
  findings: SensitiveLeakFinding[],
): void {
  const checks: Array<[RegExp, string]> = [
    [FORBIDDEN_RAW_URL_REGEX, "raw_url"],
    [FORBIDDEN_SIGNED_PARAM_REGEX, "signed_url_credential"],
    [FORBIDDEN_PRIVATE_KEY_REGEX, "private_key"],
    [FORBIDDEN_JWT_REGEX, "jwt_token"],
    [FORBIDDEN_EXPO_PUSH_REGEX, "expo_push_token"],
    [FORBIDDEN_FCM_TOKEN_REGEX, "fcm_push_token"],
    [FORBIDDEN_APPLE_UDID_REGEX, "apple_udid"],
    [FORBIDDEN_LABELED_DEVICE_SECRET_REGEX, "labeled_device_or_auth_secret"],
    [FORBIDDEN_E164_PHONE_REGEX, "e164_phone"],
    [FORBIDDEN_TAIWAN_MOBILE_INLINE_REGEX, "taiwan_mobile_phone"],
    [FORBIDDEN_TAIWAN_LANDLINE_INLINE_REGEX, "taiwan_landline_phone"],
    [FORBIDDEN_EMAIL_INLINE_REGEX, "email_address"],
    [FORBIDDEN_ROC_ID_INLINE_REGEX, "roc_national_id"],
    [FORBIDDEN_CARD_INLINE_REGEX, "card_number"],
    [/\bBearer\s+(?!\[REDACTED)[A-Za-z0-9\-._~+/]+=*/i, "bearer_token"],
  ];

  for (const [regex, category] of checks) {
    if (regex.test(text)) {
      findings.push({
        code: "SENSITIVE_DATA_LEAK",
        path: fieldPath,
        category,
      });
    }
  }

  FORBIDDEN_GPS_COORDS_REGEX.lastIndex = 0;
  if (FORBIDDEN_GPS_COORDS_REGEX.test(text)) {
    findings.push({
      code: "SENSITIVE_DATA_LEAK",
      path: fieldPath,
      category: "raw_gps_coordinates",
    });
  }
}

function sanitizeDiagnosticPath(
  rawPath: unknown,
  fallbackPath: string,
): string {
  if (!isNonEmptyString(rawPath)) {
    return fallbackPath;
  }
  const trimmed = rawPath.trim();
  if (!SAFE_DIAGNOSTIC_PATH_REGEX.test(trimmed)) {
    return fallbackPath;
  }
  const leakFindings: SensitiveLeakFinding[] = [];
  scanStringForLeaks(trimmed, "$", leakFindings);
  return leakFindings.length === 0 ? trimmed : fallbackPath;
}

function sanitizeDiagnosticCode(
  rawCode: unknown,
  fallbackCode: string,
): string {
  if (!isNonEmptyString(rawCode)) {
    return fallbackCode;
  }
  const trimmed = rawCode.trim();
  if (!SAFE_DIAGNOSTIC_CODE_REGEX.test(trimmed)) {
    return fallbackCode;
  }
  const leakFindings: SensitiveLeakFinding[] = [];
  scanStringForLeaks(trimmed, "$", leakFindings);
  return leakFindings.length === 0 ? trimmed : fallbackCode;
}

/**
 * Scans an object or primitive recursively for forbidden keys and unredacted sensitive data.
 * Never includes raw secret/PII values in its output.
 */
export function detectSensitiveDataLeaks(
  value: unknown,
  currentPath = "$",
): SensitiveLeakFinding[] {
  const findings: SensitiveLeakFinding[] = [];
  const safeRootPath = sanitizeDiagnosticPath(currentPath, "$");

  const visit = (node: unknown, nodePath: string): void => {
    if (node === null || node === undefined) {
      return;
    }
    if (typeof node === "string") {
      scanStringForLeaks(node, nodePath, findings);
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visit(node[i], `${nodePath}[${i}]`);
      }
      return;
    }
    if (isRecord(node)) {
      for (const [key, val] of Object.entries(node)) {
        const keyLeaks: SensitiveLeakFinding[] = [];
        scanStringForLeaks(key, `${nodePath}.[REDACTED_KEY]`, keyLeaks);
        findings.push(...keyLeaks);

        const childPath =
          SAFE_OBJECT_KEY_REGEX.test(key) && keyLeaks.length === 0
            ? `${nodePath}.${key}`
            : `${nodePath}.[REDACTED_KEY]`;

        if (FORBIDDEN_SENSITIVE_KEY_NAMES.has(key.toLowerCase())) {
          if (
            val !== null &&
            val !== undefined &&
            !isAllowedRedactedValue(val)
          ) {
            findings.push({
              code: "SENSITIVE_DATA_LEAK",
              path: childPath,
              category: `forbidden_key:${key.toLowerCase()}`,
            });
          }
          continue;
        }
        visit(val, childPath);
      }
    }
  };

  visit(value, safeRootPath);
  return findings;
}

function osMatchesPlatform(osValue: string, platform: NativePlatform): boolean {
  const trimmed = osValue.trim().toLowerCase();
  if (platform === "ANDROID") {
    return trimmed.startsWith("android") && !trimmed.includes("ios");
  }
  return (
    (trimmed.startsWith("ios") || trimmed.startsWith("ipados")) &&
    !trimmed.includes("android")
  );
}

function resolveContainedEvidencePath(
  evidenceRootDir: string,
  relativePath: string,
): string | null {
  if (!isNonEmptyString(relativePath) || path.isAbsolute(relativePath)) {
    return null;
  }
  const normalizedPosix = relativePath.replace(/\\/g, "/");
  if (
    normalizedPosix.startsWith("../") ||
    normalizedPosix.includes("/../") ||
    normalizedPosix === ".."
  ) {
    return null;
  }
  const rootResolved = path.resolve(evidenceRootDir);
  const candidate = path.resolve(rootResolved, relativePath);
  const rel = path.relative(rootResolved, candidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return candidate;
}

function computeGateStatuses(
  errors: ValidationIssue[],
  unverifiedItems: UnverifiedItem[],
): Record<OriginalAcceptanceKey, GateStatus> {
  const gates: Record<OriginalAcceptanceKey, GateStatus> = {
    authorized_android_ios_devices: "pass",
    native_build_candidate: "pass",
    background_offline_sos_evidence: "pass",
    live_candidate_sha: "pass",
  };

  const blockingBundleFailure = errors.some((e) => e.gate === "bundle");
  const blockingBundleUnverified = unverifiedItems.some(
    (u) => u.blocksLiveAcceptance && u.gate === "bundle",
  );

  for (const key of ORIGINAL_REQUIRED_ACCEPTANCE_KEYS) {
    if (blockingBundleFailure || errors.some((e) => e.gate === key)) {
      gates[key] = "fail";
    } else if (
      blockingBundleUnverified ||
      unverifiedItems.some((u) => u.blocksLiveAcceptance && u.gate === key)
    ) {
      gates[key] = "unverified";
    }
  }

  return gates;
}

function buildOfflineBoundaries(): string[] {
  return [
    "Offline structural validation only: checks redacted JSON evidence, build receipt linkage, cross-platform correlation, and leak redaction.",
    "Does not connect to EAS, Cloud Run, FCM/APNs, or physical Android/iOS hardware.",
    "Does not set ai-status.json acceptance gates automatically; live 4-key acceptance on SR-LIVE-DRIVER-001 remains independently verified by Claude from real physical-device execution.",
  ];
}

function failBundleEvaluation(
  errors: ValidationIssue[],
  sensitiveLeaks: SensitiveLeakFinding[] = [],
  unverifiedItems: UnverifiedItem[] = [],
): DriverLiveEvidenceEvaluation {
  return {
    originalTaskId: ORIGINAL_TASK_ID,
    devTaskId: DEV_TASK_ID,
    structuralValid: false,
    passed: false,
    liveAcceptanceEligible: false,
    canAutoRecordAcceptance: false,
    gates: computeGateStatuses(errors, unverifiedItems),
    versions: {
      artifactSourceSha: null,
      checkerSha: null,
      observedRuntimeSha: null,
      liveCandidateSha: null,
      observedBackendVersion: null,
    },
    errors,
    unverifiedItems,
    sensitiveLeaks,
    offlineVerificationBoundaries: buildOfflineBoundaries(),
  };
}

/**
 * Evaluates a redacted SR-LIVE-DRIVER-001 evidence bundle strictly fail-closed.
 * Never mutates machine-truth files, never performs network I/O, and always keeps
 * `canAutoRecordAcceptance === false`.
 */
export function evaluateLiveDriverEvidence(
  input: unknown,
  options: EvaluateOptions = {},
): DriverLiveEvidenceEvaluation {
  const errors: ValidationIssue[] = [];
  const unverifiedItems: UnverifiedItem[] = [];

  const pushError = (
    code: string,
    gate: OriginalAcceptanceKey | "bundle",
    fieldPath: string,
    message: string,
  ): void => {
    errors.push({
      code: sanitizeDiagnosticCode(code, "VALIDATION_ERROR"),
      gate,
      path: sanitizeDiagnosticPath(fieldPath, "$"),
      message: redactDriverEvidenceText(message),
    });
  };

  if (!isRecord(input)) {
    pushError(
      "INVALID_EVIDENCE_BUNDLE",
      "bundle",
      "$",
      "Live driver evidence must be a structured JSON object; empty values, non-empty strings, or handoff docs are rejected.",
    );
    return failBundleEvaluation(errors);
  }

  const sensitiveLeaks = detectSensitiveDataLeaks(input, "$");
  if (options.buildReceiptOverride !== undefined) {
    sensitiveLeaks.push(
      ...detectSensitiveDataLeaks(
        options.buildReceiptOverride,
        "$.buildReceiptOverride",
      ),
    );
  }
  for (const leak of sensitiveLeaks) {
    pushError(
      "SENSITIVE_DATA_LEAK",
      "bundle",
      leak.path,
      `Detected unredacted sensitive data (${leak.category}) at ${leak.path}; raw value withheld.`,
    );
  }

  if (input.schemaVersion !== 1) {
    pushError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "bundle",
      "$.schemaVersion",
      "Evidence schemaVersion must equal 1.",
    );
  }
  if (input.taskId !== ORIGINAL_TASK_ID) {
    pushError(
      "TASK_ID_MISMATCH",
      "bundle",
      "$.taskId",
      `Evidence taskId must equal ${ORIGINAL_TASK_ID}.`,
    );
  }
  if (
    input.isSynthetic !== undefined &&
    typeof input.isSynthetic !== "boolean"
  ) {
    pushError(
      "INVALID_SYNTHETIC_FLAG_TYPE",
      "bundle",
      "$.isSynthetic",
      "isSynthetic must be a boolean when provided.",
    );
  }
  if (
    input.offlineSimulation !== undefined &&
    typeof input.offlineSimulation !== "boolean"
  ) {
    pushError(
      "INVALID_OFFLINE_SIMULATION_FLAG_TYPE",
      "bundle",
      "$.offlineSimulation",
      "offlineSimulation must be a boolean when provided.",
    );
  }
  if (input.isSynthetic === true || input.offlineSimulation === true) {
    pushError(
      "SYNTHETIC_EVIDENCE_REJECTED",
      "bundle",
      "$",
      "Synthetic or offline-simulated fixtures cannot satisfy live physical-device verification.",
    );
  }
  if (input.evidenceOrigin !== "physical_device_live") {
    pushError(
      "NON_LIVE_EVIDENCE_REJECTED",
      "bundle",
      "$.evidenceOrigin",
      'evidenceOrigin must equal "physical_device_live".',
    );
  }

  if (isPlaceholderValue(input.buildReceiptRef)) {
    pushError(
      "INVALID_BUILD_RECEIPT_REF",
      "native_build_candidate",
      "$.buildReceiptRef",
      "buildReceiptRef must be a non-placeholder reference.",
    );
  }
  const bundleBuildReceiptRef = isNonEmptyString(input.buildReceiptRef)
    ? input.buildReceiptRef
    : "";

  // 1. Validate versionBinding (separating artifactSourceSha, checkerSha, observedRuntimeSha, liveCandidateSha)
  const vb = isRecord(input.versionBinding) ? input.versionBinding : null;
  const artifactSourceSha =
    vb && isValidSha40(vb.artifactSourceSha) ? vb.artifactSourceSha : null;
  const checkerSha = vb && isValidSha40(vb.checkerSha) ? vb.checkerSha : null;
  const observedRuntimeSha =
    vb && isValidSha40(vb.observedRuntimeSha) ? vb.observedRuntimeSha : null;
  const liveCandidateSha =
    vb && isValidSha40(vb.liveCandidateSha) ? vb.liveCandidateSha : null;
  const observedBackendVersion =
    vb && isValidBackendVersion(vb.observedBackendVersion)
      ? vb.observedBackendVersion.trim()
      : null;
  const observedAtMs = vb ? parseUtcTimestampMs(vb.observedAtUtc) : null;

  if (!vb) {
    pushError(
      "MISSING_VERSION_BINDING",
      "live_candidate_sha",
      "$.versionBinding",
      "versionBinding object is required.",
    );
  } else {
    if (!artifactSourceSha) {
      pushError(
        "INVALID_ARTIFACT_SOURCE_SHA",
        "native_build_candidate",
        "$.versionBinding.artifactSourceSha",
        "artifactSourceSha must be a 40-char lowercase hex SHA.",
      );
    }
    if (!checkerSha) {
      pushError(
        "INVALID_CHECKER_SHA",
        "live_candidate_sha",
        "$.versionBinding.checkerSha",
        "checkerSha must be a 40-char lowercase hex SHA.",
      );
    }
    if (!observedRuntimeSha) {
      pushError(
        "INVALID_OBSERVED_RUNTIME_SHA",
        "live_candidate_sha",
        "$.versionBinding.observedRuntimeSha",
        "observedRuntimeSha must be a 40-char lowercase hex SHA.",
      );
    }
    if (!liveCandidateSha) {
      pushError(
        "INVALID_LIVE_CANDIDATE_SHA",
        "live_candidate_sha",
        "$.versionBinding.liveCandidateSha",
        "liveCandidateSha must be a 40-char lowercase hex SHA.",
      );
    }
    if (!observedBackendVersion) {
      pushError(
        isNonEmptyString(vb.observedBackendVersion)
          ? "INVALID_OBSERVED_BACKEND_VERSION"
          : "MISSING_OBSERVED_BACKEND_VERSION",
        "live_candidate_sha",
        "$.versionBinding.observedBackendVersion",
        "observedBackendVersion must be a structured semantic/calendar version or revision tag (no arbitrary stubs).",
      );
    }
    if (vb.backendVersionReadback === undefined) {
      unverifiedItems.push({
        code: "MISSING_BACKEND_VERSION_READBACK",
        gate: "live_candidate_sha",
        path: "$.versionBinding.backendVersionReadback",
        message:
          "Live backend version readback receipt is missing; cannot verify observedBackendVersion without readback.",
        blocksLiveAcceptance: true,
      });
    } else {
      const br = isRecord(vb.backendVersionReadback)
        ? vb.backendVersionReadback
        : null;
      const brAtMs = br ? parseUtcTimestampMs(br.observedAtUtc) : null;
      if (
        !br ||
        !isNonEmptyString(br.source) ||
        isPlaceholderValue(br.source) ||
        br.source.trim().length < 3 ||
        !isValidReferenceId(br.readbackRef) ||
        !isValidBackendVersion(br.observedVersion) ||
        (observedBackendVersion &&
          br.observedVersion.trim() !== observedBackendVersion) ||
        !isValidSha40(br.observedSha) ||
        (observedRuntimeSha && br.observedSha !== observedRuntimeSha) ||
        brAtMs === null ||
        (observedAtMs !== null && brAtMs !== observedAtMs)
      ) {
        pushError(
          "INVALID_BACKEND_VERSION_READBACK",
          "live_candidate_sha",
          "$.versionBinding.backendVersionReadback",
          "backendVersionReadback must record concrete source, readbackRef, matching observedVersion, observedSha, and observedAtUtc.",
        );
      }
    }
    if (observedAtMs === null) {
      pushError(
        "INVALID_OBSERVED_AT_UTC",
        "live_candidate_sha",
        "$.versionBinding.observedAtUtc",
        "observedAtUtc must be a strict UTC ISO-8601 timestamp.",
      );
    }
    if (isPlaceholderValue(vb.releaseControlRef)) {
      pushError(
        "INVALID_RELEASE_CONTROL_REF",
        "live_candidate_sha",
        "$.versionBinding.releaseControlRef",
        "releaseControlRef must be a non-placeholder immutable release reference.",
      );
    }
    if (
      liveCandidateSha &&
      observedRuntimeSha &&
      liveCandidateSha !== observedRuntimeSha
    ) {
      pushError(
        "LIVE_CANDIDATE_RUNTIME_SHA_MISMATCH",
        "live_candidate_sha",
        "$.versionBinding",
        "liveCandidateSha must match observedRuntimeSha.",
      );
    }
    if (
      options.expectedLiveCandidateSha !== undefined &&
      (!isValidSha40(options.expectedLiveCandidateSha) ||
        liveCandidateSha !== options.expectedLiveCandidateSha)
    ) {
      pushError(
        "EXPECTED_LIVE_SHA_MISMATCH",
        "live_candidate_sha",
        "$.versionBinding.liveCandidateSha",
        "liveCandidateSha does not match expected live candidate SHA.",
      );
    }
    if (
      options.expectedCheckerSha !== undefined &&
      (!isValidSha40(options.expectedCheckerSha) ||
        checkerSha !== options.expectedCheckerSha)
    ) {
      pushError(
        "EXPECTED_CHECKER_SHA_MISMATCH",
        "live_candidate_sha",
        "$.versionBinding.checkerSha",
        "checkerSha does not match expected checker SHA.",
      );
    }
  }

  // 2. Validate testEnvironment
  const envInput = isRecord(input.testEnvironment)
    ? input.testEnvironment
    : null;
  let isolatedSosRecipientRef = "";
  if (!envInput) {
    pushError(
      "MISSING_TEST_ENVIRONMENT",
      "background_offline_sos_evidence",
      "$.testEnvironment",
      "testEnvironment is required.",
    );
  } else {
    for (const field of [
      "dedicatedTestTenantRef",
      "fleetOperatorApprovalRef",
      "isolatedSosRecipientRef",
      "isolatedSosRecipientConsentRef",
    ] as const) {
      if (isPlaceholderValue(envInput[field])) {
        pushError(
          "INVALID_TEST_ENVIRONMENT_REF",
          "background_offline_sos_evidence",
          `$.testEnvironment.${field}`,
          `testEnvironment.${field} must be non-placeholder.`,
        );
      }
    }
    isolatedSosRecipientRef = isNonEmptyString(envInput.isolatedSosRecipientRef)
      ? envInput.isolatedSosRecipientRef
      : "";
    if (envInput.stationarySafeEnvironmentConfirmed !== true) {
      pushError(
        "UNSAFE_TEST_ENVIRONMENT",
        "background_offline_sos_evidence",
        "$.testEnvironment.stationarySafeEnvironmentConfirmed",
        "stationarySafeEnvironmentConfirmed must be true.",
      );
    }
    if (envInput.productionDispatchUntouched !== true) {
      pushError(
        "PRODUCTION_ISOLATION_UNCONFIRMED",
        "background_offline_sos_evidence",
        "$.testEnvironment.productionDispatchUntouched",
        "productionDispatchUntouched must be true.",
      );
    }
  }

  // 3. Validate buildReceipt (operations/verification/native-existing-builds/lookup.cjs schema)
  const receiptRaw =
    options.buildReceiptOverride !== undefined
      ? options.buildReceiptOverride
      : input.buildReceipt;
  const verifiedBuildsByPlatform = new Map<
    NativePlatform,
    {
      id: string;
      sourceSha: string;
      appIdentifier: string;
      appVersion: string;
      appBuildVersion: string;
      artifactSha256: string;
    }
  >();

  if (!isRecord(receiptRaw)) {
    pushError(
      "MISSING_BUILD_RECEIPT",
      "native_build_candidate",
      "$.buildReceipt",
      "Redacted buildReceipt matching lookup.cjs schema is required.",
    );
  } else {
    if (receiptRaw.schemaVersion !== 1) {
      pushError(
        "INVALID_BUILD_RECEIPT_SCHEMA",
        "native_build_candidate",
        "$.buildReceipt.schemaVersion",
        "buildReceipt.schemaVersion must equal 1.",
      );
    }
    if (
      receiptRaw.mode !== "lookup-existing" &&
      receiptRaw.mode !== "controlled-distribution-readback"
    ) {
      pushError(
        "INVALID_BUILD_RECEIPT_MODE",
        "native_build_candidate",
        "$.buildReceipt.mode",
        'buildReceipt.mode must be "lookup-existing" or "controlled-distribution-readback".',
      );
    }
    if (!isValidSha40(receiptRaw.checkedOutHeadSha)) {
      pushError(
        "INVALID_BUILD_RECEIPT_HEAD_SHA",
        "native_build_candidate",
        "$.buildReceipt.checkedOutHeadSha",
        "buildReceipt.checkedOutHeadSha must be a 40-char lowercase hex SHA.",
      );
    }
    if (!isValidSha40(receiptRaw.expectedSourceSha)) {
      pushError(
        "INVALID_BUILD_RECEIPT_SOURCE_SHA",
        "native_build_candidate",
        "$.buildReceipt.expectedSourceSha",
        "buildReceipt.expectedSourceSha must be a 40-char lowercase hex SHA.",
      );
    } else if (
      artifactSourceSha &&
      receiptRaw.expectedSourceSha !== artifactSourceSha
    ) {
      pushError(
        "BUILD_RECEIPT_SOURCE_SHA_MISMATCH",
        "native_build_candidate",
        "$.buildReceipt.expectedSourceSha",
        "buildReceipt.expectedSourceSha does not match versionBinding.artifactSourceSha.",
      );
    }

    if (receiptRaw.status === "verified_terminal_with_build_error") {
      pushError(
        "BUILD_RECEIPT_ERRORED",
        "native_build_candidate",
        "$.buildReceipt.status",
        "buildReceipt indicates ERRORED build(s); errored builds cannot verify native_build_candidate.",
      );
    } else if (receiptRaw.status === "blocked_unauthorized_awaiting_operator") {
      pushError(
        "BUILD_RECEIPT_UNAUTHORIZED",
        "native_build_candidate",
        "$.buildReceipt.status",
        "buildReceipt is blocked awaiting operator EAS authorization.",
      );
    } else if (receiptRaw.status !== "verified_finished_and_signed") {
      pushError(
        "BUILD_RECEIPT_NOT_VERIFIED",
        "native_build_candidate",
        "$.buildReceipt.status",
        'buildReceipt.status must equal "verified_finished_and_signed".',
      );
    }

    const project = isRecord(receiptRaw.project) ? receiptRaw.project : null;
    let checkedOutAppVersion: string | null = null;
    let checkedOutAndroidVersionCode: string | null = null;
    let checkedOutIosBuildNumber: string | null = null;
    if (!project) {
      pushError(
        "MISSING_BUILD_PROJECT",
        "native_build_candidate",
        "$.buildReceipt.project",
        "buildReceipt.project is required.",
      );
    } else {
      if (project.projectId !== EXPECTED_DRIVER_APP.projectId) {
        pushError(
          "BUILD_PROJECT_ID_MISMATCH",
          "native_build_candidate",
          "$.buildReceipt.project.projectId",
          "buildReceipt.project.projectId mismatch.",
        );
      }
      if (
        project.expectedProjectId !== undefined &&
        project.expectedProjectId !== EXPECTED_DRIVER_APP.projectId
      ) {
        pushError(
          "BUILD_PROJECT_ID_MISMATCH",
          "native_build_candidate",
          "$.buildReceipt.project.expectedProjectId",
          "buildReceipt.project.expectedProjectId mismatch.",
        );
      }
      if (project.slug !== EXPECTED_DRIVER_APP.slug) {
        pushError(
          "BUILD_PROJECT_SLUG_MISMATCH",
          "native_build_candidate",
          "$.buildReceipt.project.slug",
          "buildReceipt.project.slug mismatch.",
        );
      }
      if (project.ownerAccount !== EXPECTED_DRIVER_APP.ownerAccount) {
        pushError(
          "BUILD_PROJECT_OWNER_MISMATCH",
          "native_build_candidate",
          "$.buildReceipt.project.ownerAccount",
          "buildReceipt.project.ownerAccount mismatch.",
        );
      }
      if (project.appIdentifier !== EXPECTED_DRIVER_APP.appIdentifier) {
        pushError(
          "BUILD_APP_IDENTIFIER_MISMATCH",
          "native_build_candidate",
          "$.buildReceipt.project.appIdentifier",
          "buildReceipt.project.appIdentifier mismatch.",
        );
      }
      checkedOutAppVersion =
        isNonEmptyString(project.checkedOutAppVersion) &&
        /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(
          project.checkedOutAppVersion.trim(),
        )
          ? project.checkedOutAppVersion.trim()
          : null;
      checkedOutAndroidVersionCode =
        isNonEmptyString(project.checkedOutAndroidVersionCode) &&
        /^\d+$/.test(project.checkedOutAndroidVersionCode.trim())
          ? project.checkedOutAndroidVersionCode.trim()
          : null;
      checkedOutIosBuildNumber =
        isNonEmptyString(project.checkedOutIosBuildNumber) &&
        /^\d+(?:\.\d+)*$/.test(project.checkedOutIosBuildNumber.trim())
          ? project.checkedOutIosBuildNumber.trim()
          : null;
      if (
        !checkedOutAppVersion ||
        !checkedOutAndroidVersionCode ||
        !checkedOutIosBuildNumber
      ) {
        pushError(
          "MISSING_BUILD_PROJECT_VERSIONS",
          "native_build_candidate",
          "$.buildReceipt.project",
          "buildReceipt.project must declare valid checkedOutAppVersion, checkedOutAndroidVersionCode, and checkedOutIosBuildNumber.",
        );
      }
    }

    const guardrails = isRecord(receiptRaw.guardrails)
      ? receiptRaw.guardrails
      : null;
    if (!guardrails) {
      pushError(
        "MISSING_BUILD_GUARDRAILS",
        "native_build_candidate",
        "$.buildReceipt.guardrails",
        "buildReceipt.guardrails is required.",
      );
    } else {
      const expectedFlags: Array<[string, boolean]> = [
        ["readOnlyLookupMode", true],
        ["buildTriggered", false],
        ["storeSubmissionTriggered", false],
        ["privateKeysReadOrExported", false],
        ["secretExported", false],
        ["signedUrlsRecorded", false],
        ["rawUrlsRecorded", false],
      ];
      for (const [flag, expectedVal] of expectedFlags) {
        if (guardrails[flag] !== expectedVal) {
          pushError(
            "BUILD_GUARDRAIL_VIOLATION",
            "native_build_candidate",
            `$.buildReceipt.guardrails.${flag}`,
            `buildReceipt.guardrails.${flag} must equal ${String(expectedVal)}.`,
          );
        }
      }
    }

    const builds = Array.isArray(receiptRaw.builds) ? receiptRaw.builds : [];
    if (!Array.isArray(receiptRaw.builds)) {
      pushError(
        "MISSING_BUILDS_ARRAY",
        "native_build_candidate",
        "$.buildReceipt.builds",
        "buildReceipt.builds must be an array.",
      );
    }

    const seenBuildIds = new Set<string>();
    const seenArtifactHashes = new Set<string>();
    const seenBuildPlatforms = new Set<NativePlatform>();

    for (let i = 0; i < builds.length; i += 1) {
      const entry = builds[i];
      const bPath = `$.buildReceipt.builds[${i}]`;
      if (!isRecord(entry)) {
        pushError(
          "INVALID_BUILD_ENTRY",
          "native_build_candidate",
          bPath,
          "Build entry must be an object.",
        );
        continue;
      }

      const plat = entry.platform;
      if (plat !== "ANDROID" && plat !== "IOS") {
        pushError(
          "INVALID_BUILD_PLATFORM",
          "native_build_candidate",
          `${bPath}.platform`,
          "Build platform must be ANDROID or IOS.",
        );
        continue;
      }
      if (seenBuildPlatforms.has(plat)) {
        pushError(
          "DUPLICATE_BUILD_PLATFORM",
          "native_build_candidate",
          `${bPath}.platform`,
          `Duplicate build entry for ${plat}.`,
        );
        continue;
      }
      seenBuildPlatforms.add(plat);

      const buildId = entry.id;
      if (!isValidUuid(buildId)) {
        pushError(
          "INVALID_BUILD_ID",
          "native_build_candidate",
          `${bPath}.id`,
          "Build id must be a lowercase UUID.",
        );
      } else if (isKnownHistoricalErroredBuildId(buildId)) {
        pushError(
          "HISTORICAL_ERRORED_BUILD_ID_REJECTED",
          "native_build_candidate",
          `${bPath}.id`,
          `Build id ${buildId} belongs to a known historical ERRORED build and cannot satisfy native_build_candidate.`,
        );
      } else if (seenBuildIds.has(buildId)) {
        pushError(
          "DUPLICATE_BUILD_IDS",
          "native_build_candidate",
          `${bPath}.id`,
          `Duplicate build id across platforms: ${buildId}.`,
        );
      } else {
        seenBuildIds.add(buildId);
      }

      if (entry.readbackStatus !== "observed") {
        pushError(
          "BUILD_READBACK_NOT_OBSERVED",
          "native_build_candidate",
          `${bPath}.readbackStatus`,
          `Build ${plat} readbackStatus must be "observed".`,
        );
      }

      const meta = isRecord(entry.metadataComparison)
        ? entry.metadataComparison
        : null;
      const art = isRecord(entry.artifactReadback)
        ? entry.artifactReadback
        : null;
      if (!meta) {
        pushError(
          "MISSING_BUILD_METADATA",
          "native_build_candidate",
          `${bPath}.metadataComparison`,
          `Build ${plat} missing metadataComparison.`,
        );
      }
      if (!art) {
        pushError(
          "MISSING_ARTIFACT_READBACK",
          "native_build_candidate",
          `${bPath}.artifactReadback`,
          `Build ${plat} missing artifactReadback.`,
        );
      }

      if (meta && meta.platform !== undefined && meta.platform !== plat) {
        pushError(
          "BUILD_ENTRY_PLATFORM_MISMATCH",
          "native_build_candidate",
          `${bPath}.metadataComparison.platform`,
          `Build ${plat} metadataComparison.platform does not match ${plat}.`,
        );
      }
      if (
        meta &&
        meta.id !== undefined &&
        typeof buildId === "string" &&
        meta.id !== buildId
      ) {
        pushError(
          "INVALID_BUILD_ID",
          "native_build_candidate",
          `${bPath}.metadataComparison.id`,
          `Build ${plat} metadataComparison.id does not match build id.`,
        );
      }

      const terminal =
        meta && isRecord(meta.terminalState) ? meta.terminalState : null;
      if (
        !terminal ||
        terminal.status !== "FINISHED" ||
        terminal.isTerminal !== true ||
        terminal.isFinished !== true ||
        terminal.isErrored !== false
      ) {
        pushError(
          "BUILD_NOT_FINISHED",
          "native_build_candidate",
          `${bPath}.metadataComparison.terminalState`,
          `Build ${plat} must be in FINISHED terminal state.`,
        );
      }

      const metaProj = meta && isRecord(meta.project) ? meta.project : null;
      if (
        !metaProj ||
        metaProj.id !== EXPECTED_DRIVER_APP.projectId ||
        metaProj.slug !== EXPECTED_DRIVER_APP.slug ||
        metaProj.ownerAccount !== EXPECTED_DRIVER_APP.ownerAccount ||
        metaProj.matchesConfiguredProjectId !== true ||
        metaProj.matchesExpectedSlug !== true ||
        metaProj.matchesExpectedOwner !== true
      ) {
        pushError(
          "BUILD_ENTRY_PROJECT_MISMATCH",
          "native_build_candidate",
          `${bPath}.metadataComparison.project`,
          `Build ${plat} project metadata mismatch.`,
        );
      }

      const appIdentity =
        meta && isRecord(meta.appIdentity) ? meta.appIdentity : null;
      if (
        !appIdentity ||
        appIdentity.expectedAppIdentifier !==
          EXPECTED_DRIVER_APP.appIdentifier ||
        appIdentity.matchesExpectedIfPresent !== true ||
        (appIdentity.reportedAppIdentifier !== null &&
          appIdentity.reportedAppIdentifier !== undefined &&
          appIdentity.reportedAppIdentifier !==
            EXPECTED_DRIVER_APP.appIdentifier)
      ) {
        pushError(
          "BUILD_ENTRY_IDENTITY_MISMATCH",
          "native_build_candidate",
          `${bPath}.metadataComparison.appIdentity`,
          `Build ${plat} appIdentity mismatch.`,
        );
      }

      const profileDist =
        meta && isRecord(meta.profileAndDistribution)
          ? meta.profileAndDistribution
          : null;
      if (!profileDist || profileDist.isForIosSimulator === true) {
        pushError(
          "IOS_SIMULATOR_BUILD_REJECTED",
          "native_build_candidate",
          `${bPath}.metadataComparison.profileAndDistribution`,
          `Build ${plat} cannot be a simulator build.`,
        );
      }

      const srcRev =
        meta && isRecord(meta.sourceRevision) ? meta.sourceRevision : null;
      const buildSourceSha =
        srcRev && isValidSha40(srcRev.gitCommitHash)
          ? srcRev.gitCommitHash
          : null;
      if (!buildSourceSha) {
        pushError(
          "MISSING_BUILD_SOURCE_SHA",
          "native_build_candidate",
          `${bPath}.metadataComparison.sourceRevision.gitCommitHash`,
          `Build ${plat} missing 40-char gitCommitHash.`,
        );
      } else if (artifactSourceSha && buildSourceSha !== artifactSourceSha) {
        pushError(
          "MIXED_ARTIFACT_SOURCE_VERSION",
          "native_build_candidate",
          `${bPath}.metadataComparison.sourceRevision.gitCommitHash`,
          `Build ${plat} gitCommitHash does not match versionBinding.artifactSourceSha.`,
        );
      }
      if (
        !srcRev ||
        !isValidSha40(srcRev.expectedSourceSha) ||
        (isValidSha40(receiptRaw.expectedSourceSha) &&
          srcRev.expectedSourceSha !== receiptRaw.expectedSourceSha)
      ) {
        pushError(
          "BUILD_SOURCE_EXPECTED_SHA_MISMATCH",
          "native_build_candidate",
          `${bPath}.metadataComparison.sourceRevision.expectedSourceSha`,
          `Build ${plat} sourceRevision.expectedSourceSha must match buildReceipt.expectedSourceSha.`,
        );
      }
      if (
        srcRev &&
        srcRev.matchesExpectedSourceSha !== undefined &&
        srcRev.matchesExpectedSourceSha !== true
      ) {
        pushError(
          "MIXED_ARTIFACT_SOURCE_VERSION",
          "native_build_candidate",
          `${bPath}.metadataComparison.sourceRevision.matchesExpectedSourceSha`,
          `Build ${plat} sourceRevision.matchesExpectedSourceSha must be true.`,
        );
      }
      if (
        srcRev &&
        srcRev.checkedOutHeadSha !== undefined &&
        isValidSha40(receiptRaw.checkedOutHeadSha) &&
        srcRev.checkedOutHeadSha !== receiptRaw.checkedOutHeadSha
      ) {
        pushError(
          "BUILD_RECEIPT_HEAD_SHA_MISMATCH",
          "native_build_candidate",
          `${bPath}.metadataComparison.sourceRevision.checkedOutHeadSha`,
          `Build ${plat} sourceRevision.checkedOutHeadSha does not match buildReceipt.checkedOutHeadSha.`,
        );
      }

      const expectedPlatformBuildVersion =
        plat === "ANDROID"
          ? checkedOutAndroidVersionCode
          : checkedOutIosBuildNumber;
      const metaVer = meta && isRecord(meta.version) ? meta.version : null;
      const metaAppVersion =
        metaVer && isNonEmptyString(metaVer.appVersion)
          ? metaVer.appVersion.trim()
          : null;
      const metaAppBuildVersion =
        metaVer && isNonEmptyString(metaVer.appBuildVersion)
          ? metaVer.appBuildVersion.trim()
          : null;
      if (
        !metaVer ||
        !metaAppVersion ||
        !metaAppBuildVersion ||
        metaVer.matchesCheckedOutAppVersion !== true ||
        metaVer.matchesCheckedOutBuildVersion !== true ||
        (checkedOutAppVersion && metaAppVersion !== checkedOutAppVersion) ||
        (expectedPlatformBuildVersion &&
          metaAppBuildVersion !== expectedPlatformBuildVersion)
      ) {
        pushError(
          "BUILD_VERSION_MISMATCH",
          "native_build_candidate",
          `${bPath}.metadataComparison.version`,
          `Build ${plat} version metadata must match checked-out app and build version.`,
        );
      }

      const artSha256 = art && isValidSha64(art.sha256) ? art.sha256 : null;
      if (!artSha256) {
        pushError(
          "INVALID_ARTIFACT_SHA256",
          "native_build_candidate",
          `${bPath}.artifactReadback.sha256`,
          `Build ${plat} artifactReadback.sha256 must be a 64-char hex digest.`,
        );
      } else if (seenArtifactHashes.has(artSha256)) {
        pushError(
          "REUSED_ARTIFACT_HASH",
          "native_build_candidate",
          `${bPath}.artifactReadback.sha256`,
          `Build ${plat} reused an artifact SHA-256 already assigned to another platform.`,
        );
      } else {
        seenArtifactHashes.add(artSha256);
      }

      const packaged =
        art && isRecord(art.packagedIdentity) ? art.packagedIdentity : null;
      const inspection =
        art && isRecord(art.inspection) ? art.inspection : null;
      if (
        !art ||
        art.status !== "verified" ||
        typeof art.sizeBytes !== "number" ||
        art.sizeBytes <= 0 ||
        art.signedRedirectUrlRecorded !== false ||
        art.rawUrlRecorded !== false
      ) {
        pushError(
          "ARTIFACT_READBACK_UNVERIFIED",
          "native_build_candidate",
          `${bPath}.artifactReadback`,
          `Build ${plat} artifactReadback must be verified with positive size and zero recorded URLs.`,
        );
      }
      if (
        !packaged ||
        packaged.appIdentifier !== EXPECTED_DRIVER_APP.appIdentifier ||
        packaged.matchesExpectedDriverIdentifier !== true ||
        !isNonEmptyString(packaged.appVersion) ||
        !isNonEmptyString(packaged.appBuildVersion) ||
        (metaAppVersion && packaged.appVersion.trim() !== metaAppVersion) ||
        (metaAppBuildVersion &&
          packaged.appBuildVersion.trim() !== metaAppBuildVersion) ||
        (checkedOutAppVersion &&
          packaged.appVersion.trim() !== checkedOutAppVersion) ||
        (expectedPlatformBuildVersion &&
          packaged.appBuildVersion.trim() !== expectedPlatformBuildVersion)
      ) {
        pushError(
          "PACKAGED_IDENTITY_MISMATCH",
          "native_build_candidate",
          `${bPath}.artifactReadback.packagedIdentity`,
          `Build ${plat} packagedIdentity must match driver appIdentifier and version.`,
        );
      }
      if (!inspection || inspection.signature_verified !== true) {
        pushError(
          "ARTIFACT_SIGNATURE_NOT_VERIFIED",
          "native_build_candidate",
          `${bPath}.artifactReadback.inspection.signature_verified`,
          `Build ${plat} cryptographic signature_verified must be true.`,
        );
      }
      if (!inspection || inspection.platform !== plat) {
        pushError(
          "ARTIFACT_INSPECTION_PLATFORM_MISMATCH",
          "native_build_candidate",
          `${bPath}.artifactReadback.inspection.platform`,
          `Build ${plat} artifact inspection platform must equal ${plat}.`,
        );
      }
      const expectedArchiveFormat = plat === "ANDROID" ? "apk" : "ipa";
      if (
        inspection &&
        ((inspection.archive_format !== undefined &&
          inspection.archive_format !== expectedArchiveFormat) ||
          (inspection.sha256 !== undefined &&
            artSha256 &&
            inspection.sha256 !== artSha256) ||
          (inspection.size_bytes !== undefined &&
            typeof art?.sizeBytes === "number" &&
            inspection.size_bytes !== art.sizeBytes) ||
          (inspection.app_identifier !== undefined &&
            inspection.app_identifier !== EXPECTED_DRIVER_APP.appIdentifier) ||
          (inspection.app_version !== undefined &&
            ((metaAppVersion && inspection.app_version !== metaAppVersion) ||
              (checkedOutAppVersion &&
                inspection.app_version !== checkedOutAppVersion))) ||
          (inspection.app_build_version !== undefined &&
            ((metaAppBuildVersion &&
              inspection.app_build_version !== metaAppBuildVersion) ||
              (expectedPlatformBuildVersion &&
                inspection.app_build_version !==
                  expectedPlatformBuildVersion))))
      ) {
        pushError(
          "ARTIFACT_INSPECTION_METADATA_MISMATCH",
          "native_build_candidate",
          `${bPath}.artifactReadback.inspection`,
          `Build ${plat} artifact inspection metadata disagrees with build receipt.`,
        );
      }
      const inspectionProfile =
        inspection && isRecord(inspection.provisioning_profile)
          ? inspection.provisioning_profile
          : null;
      if (
        plat === "IOS" &&
        (inspection?.device_identifiers_recorded === true ||
          inspectionProfile?.device_identifiers_recorded === true)
      ) {
        pushError(
          "IOS_UDID_RECORDED",
          "native_build_candidate",
          `${bPath}.artifactReadback.inspection.device_identifiers_recorded`,
          "iOS inspection must not record device UDIDs.",
        );
      }

      if (
        isValidUuid(buildId) &&
        buildSourceSha &&
        metaAppVersion &&
        metaAppBuildVersion &&
        artSha256
      ) {
        verifiedBuildsByPlatform.set(plat, {
          id: buildId,
          sourceSha: buildSourceSha,
          appIdentifier: EXPECTED_DRIVER_APP.appIdentifier,
          appVersion: metaAppVersion,
          appBuildVersion: metaAppBuildVersion,
          artifactSha256: artSha256,
        });
      }
    }

    for (const requiredPlat of REQUIRED_PLATFORMS) {
      if (!seenBuildPlatforms.has(requiredPlat)) {
        pushError(
          "MISSING_PLATFORM_BUILD",
          "native_build_candidate",
          "$.buildReceipt.builds",
          `buildReceipt.builds is missing required platform ${requiredPlat}.`,
        );
      }
    }

    const verifiedAndroidBuild = verifiedBuildsByPlatform.get("ANDROID");
    const verifiedIosBuild = verifiedBuildsByPlatform.get("IOS");
    if (
      verifiedAndroidBuild &&
      verifiedIosBuild &&
      verifiedAndroidBuild.appVersion !== verifiedIosBuild.appVersion
    ) {
      pushError(
        "CROSS_PLATFORM_APP_VERSION_MISMATCH",
        "native_build_candidate",
        "$.buildReceipt.builds",
        "ANDROID and IOS builds must share the same checked-out appVersion.",
      );
    }

    const bindings = isRecord(receiptRaw.downstreamCardBindings)
      ? receiptRaw.downstreamCardBindings
      : null;
    const origBinding =
      bindings && isRecord(bindings[ORIGINAL_TASK_ID])
        ? bindings[ORIGINAL_TASK_ID]
        : null;
    if (!origBinding) {
      pushError(
        "MISSING_DOWNSTREAM_BINDING",
        "native_build_candidate",
        `$.buildReceipt.downstreamCardBindings["${ORIGINAL_TASK_ID}"]`,
        `buildReceipt must include downstreamCardBindings["${ORIGINAL_TASK_ID}"].`,
      );
    } else {
      if (origBinding.requiredAcceptanceKey !== "native_build_candidate") {
        pushError(
          "INVALID_DOWNSTREAM_ACCEPTANCE_KEY",
          "native_build_candidate",
          `$.buildReceipt.downstreamCardBindings["${ORIGINAL_TASK_ID}"].requiredAcceptanceKey`,
          'requiredAcceptanceKey must equal "native_build_candidate".',
        );
      }
      if (origBinding.nativeBuildCandidateVerified !== true) {
        pushError(
          "NATIVE_BUILD_CANDIDATE_NOT_VERIFIED",
          "native_build_candidate",
          `$.buildReceipt.downstreamCardBindings["${ORIGINAL_TASK_ID}"].nativeBuildCandidateVerified`,
          "nativeBuildCandidateVerified must be true.",
        );
      }
      if (origBinding.physicalDeviceLifecycleGatesIncluded !== false) {
        pushError(
          "CONFLATED_PHYSICAL_DEVICE_GATES",
          "native_build_candidate",
          `$.buildReceipt.downstreamCardBindings["${ORIGINAL_TASK_ID}"].physicalDeviceLifecycleGatesIncluded`,
          "Build receipt must keep physicalDeviceLifecycleGatesIncluded === false.",
        );
      }
      const targetIds = Array.isArray(origBinding.targetBuildIds)
        ? origBinding.targetBuildIds
        : [];
      for (const plat of REQUIRED_PLATFORMS) {
        const verifiedBuild = verifiedBuildsByPlatform.get(plat);
        if (verifiedBuild && !targetIds.includes(verifiedBuild.id)) {
          pushError(
            "DOWNSTREAM_TARGET_BUILD_MISSING",
            "native_build_candidate",
            `$.buildReceipt.downstreamCardBindings["${ORIGINAL_TASK_ID}"].targetBuildIds`,
            `targetBuildIds must include ${plat} build ${verifiedBuild.id}.`,
          );
        }
      }
    }
  }

  // 4. Validate authorized physical devices (ANDROID + IOS)
  const devicesRaw = Array.isArray(input.devices) ? input.devices : null;
  const devicesByPlatform = new Map<
    NativePlatform,
    {
      alias: string;
      os: string;
      windowStartMs: number;
      windowEndMs: number;
    }
  >();
  const seenAliases = new Set<string>();

  if (!devicesRaw) {
    pushError(
      "MISSING_DEVICES_LIST",
      "authorized_android_ios_devices",
      "$.devices",
      "devices must be an array containing both ANDROID and IOS physical devices.",
    );
  } else {
    for (let i = 0; i < devicesRaw.length; i += 1) {
      const dev = devicesRaw[i];
      const dPath = `$.devices[${i}]`;
      if (!isRecord(dev)) {
        pushError(
          "INVALID_DEVICE_ENTRY",
          "authorized_android_ios_devices",
          dPath,
          "Device entry must be an object.",
        );
        continue;
      }

      const plat = dev.platform;
      if (plat !== "ANDROID" && plat !== "IOS") {
        pushError(
          "INVALID_DEVICE_PLATFORM",
          "authorized_android_ios_devices",
          `${dPath}.platform`,
          "Device platform must be ANDROID or IOS.",
        );
        continue;
      }
      if (devicesByPlatform.has(plat)) {
        pushError(
          "DUPLICATE_DEVICE_PLATFORM",
          "authorized_android_ios_devices",
          `${dPath}.platform`,
          `Duplicate device entry for ${plat}.`,
        );
        continue;
      }

      const alias = isNonEmptyString(dev.device_alias)
        ? dev.device_alias.trim()
        : "";
      if (isPlaceholderValue(alias)) {
        pushError(
          "INVALID_DEVICE_ALIAS",
          "authorized_android_ios_devices",
          `${dPath}.device_alias`,
          "device_alias must be a non-placeholder redacted alias.",
        );
      } else if (seenAliases.has(alias)) {
        pushError(
          "DUPLICATE_DEVICE_ALIAS",
          "authorized_android_ios_devices",
          `${dPath}.device_alias`,
          `Duplicate device_alias "${alias}" across platforms.`,
        );
      } else {
        seenAliases.add(alias);
      }

      const osVal = isNonEmptyString(dev.OS) ? dev.OS.trim() : "";
      if (isPlaceholderValue(osVal)) {
        pushError(
          "INVALID_DEVICE_OS",
          "authorized_android_ios_devices",
          `${dPath}.OS`,
          "Device OS must be a non-placeholder version string.",
        );
      } else if (!osMatchesPlatform(osVal, plat)) {
        pushError(
          "DEVICE_OS_PLATFORM_MISMATCH",
          "authorized_android_ios_devices",
          `${dPath}.OS`,
          `Device OS "${osVal}" does not match platform ${plat}.`,
        );
      }

      if (dev.is_physical_device !== true || dev.is_emulator !== false) {
        pushError(
          "NON_PHYSICAL_DEVICE_REJECTED",
          "authorized_android_ios_devices",
          dPath,
          `Device ${plat} must be an authorized physical device (is_physical_device=true, is_emulator=false).`,
        );
      }

      for (const reqField of [
        "model",
        "operator_ref",
        "authorization_window_ref",
      ] as const) {
        if (isPlaceholderValue(dev[reqField])) {
          pushError(
            "INVALID_DEVICE_METADATA",
            "authorized_android_ios_devices",
            `${dPath}.${reqField}`,
            `Device ${reqField} must be non-placeholder.`,
          );
        }
      }

      const startMs = parseUtcTimestampMs(dev.authorized_window_start_utc);
      const endMs = parseUtcTimestampMs(dev.authorized_window_end_utc);
      if (startMs === null || endMs === null || startMs >= endMs) {
        pushError(
          "INVALID_AUTHORIZATION_WINDOW",
          "authorized_android_ios_devices",
          dPath,
          "Device authorized window UTC timestamps must be valid and start < end.",
        );
      }

      const installed = isRecord(dev.installed_build)
        ? dev.installed_build
        : null;
      const verifiedBuild = verifiedBuildsByPlatform.get(plat);
      if (!installed) {
        pushError(
          "MISSING_INSTALLED_BUILD",
          "native_build_candidate",
          `${dPath}.installed_build`,
          `Device ${plat} missing installed_build metadata.`,
        );
      } else {
        if (isKnownHistoricalErroredBuildId(installed.build_id)) {
          pushError(
            "HISTORICAL_ERRORED_BUILD_ID_REJECTED",
            "native_build_candidate",
            `${dPath}.installed_build.build_id`,
            `Device ${plat} installed_build.build_id references a known historical ERRORED build.`,
          );
        }
        if (
          !isValidUuid(installed.build_id) ||
          installed.build_receipt_ref !== bundleBuildReceiptRef ||
          !isValidSha40(installed.source_SHA) ||
          (artifactSourceSha && installed.source_SHA !== artifactSourceSha) ||
          installed.app_identifier !== EXPECTED_DRIVER_APP.appIdentifier ||
          !isNonEmptyString(installed.app_version) ||
          !isNonEmptyString(installed.app_build_version) ||
          !isValidSha64(installed.artifact_sha256) ||
          (verifiedBuild &&
            (installed.build_id !== verifiedBuild.id ||
              installed.source_SHA !== verifiedBuild.sourceSha ||
              installed.app_identifier !== verifiedBuild.appIdentifier ||
              installed.app_version !== verifiedBuild.appVersion ||
              installed.app_build_version !== verifiedBuild.appBuildVersion ||
              installed.artifact_sha256 !== verifiedBuild.artifactSha256))
        ) {
          pushError(
            "INSTALLED_BUILD_MISMATCH",
            "native_build_candidate",
            `${dPath}.installed_build`,
            `Installed build on ${plat} device does not match verified build receipt.`,
          );
        }
      }

      devicesByPlatform.set(plat, {
        alias,
        os: osVal,
        windowStartMs: startMs ?? Number.NaN,
        windowEndMs: endMs ?? Number.NaN,
      });
    }

    for (const requiredPlat of REQUIRED_PLATFORMS) {
      if (!devicesByPlatform.has(requiredPlat)) {
        pushError(
          "MISSING_PLATFORM_DEVICE",
          "authorized_android_ios_devices",
          "$.devices",
          `Authorized physical device missing for ${requiredPlat}.`,
        );
      }
    }
  }

  if (observedAtMs !== null && devicesByPlatform.size > 0) {
    const windowStarts = Array.from(devicesByPlatform.values())
      .map((d) => d.windowStartMs)
      .filter((v) => Number.isFinite(v));
    const windowEnds = Array.from(devicesByPlatform.values())
      .map((d) => d.windowEndMs)
      .filter((v) => Number.isFinite(v));
    if (windowStarts.length > 0 && windowEnds.length > 0) {
      const minStart = Math.min(...windowStarts);
      const maxEnd = Math.max(...windowEnds);
      if (observedAtMs < minStart || observedAtMs > maxEnd) {
        pushError(
          "OBSERVED_AT_OUTSIDE_AUTH_WINDOW",
          "live_candidate_sha",
          "$.versionBinding.observedAtUtc",
          "versionBinding.observedAtUtc falls outside authorized device test windows.",
        );
      }
    }
  }

  // 5. Validate scenario records across both platforms
  const scenariosRaw = Array.isArray(input.scenarios) ? input.scenarios : null;
  const seenPlatformScenarios = new Set<string>();
  const seenEvidenceHashes = new Set<string>();
  const seenEvidencePaths = new Set<string>();
  const orderRefsByPlatform = new Map<NativePlatform, string>();
  const proofRefsByPlatform = new Map<NativePlatform, string>();
  const scenarioRefsByPlatform = new Map<
    NativePlatform,
    Map<LifecycleScenarioName, string>
  >();
  const allRefsByPlatform = new Map<NativePlatform, Set<string>>();
  const pushEventIds = new Set<string>();
  const sosEventIds = new Set<string>();
  const referencedFilesToCheck: Array<{
    path: string;
    expectedSha256: string;
    fieldPath: string;
    platform: NativePlatform;
    scenario: LifecycleScenarioName;
    deviceAlias: string;
    os: string;
    buildReceiptRef: string;
    sourceSha: string | null;
    observedRuntimeSha: string | null;
    outcome: string;
    syntheticTaskEventRef: string;
    pushEventId: string | null;
    sosEventId: string | null;
    isolatedSosRecipientRef: string | null;
  }> = [];

  if (!scenariosRaw) {
    pushError(
      "MISSING_SCENARIOS_LIST",
      "background_offline_sos_evidence",
      "$.scenarios",
      "scenarios must be an array covering all required Android and iOS lifecycle scenarios.",
    );
  } else {
    for (let i = 0; i < scenariosRaw.length; i += 1) {
      const rec = scenariosRaw[i];
      const sPath = `$.scenarios[${i}]`;
      if (!isRecord(rec)) {
        pushError(
          "INVALID_SCENARIO_RECORD",
          "background_offline_sos_evidence",
          sPath,
          "Scenario record must be an object.",
        );
        continue;
      }

      const plat = rec.platform;
      if (plat !== "ANDROID" && plat !== "IOS") {
        pushError(
          "INVALID_SCENARIO_PLATFORM",
          "background_offline_sos_evidence",
          `${sPath}.platform`,
          "Scenario platform must be ANDROID or IOS.",
        );
        continue;
      }

      const scenarioName = rec.scenario;
      if (
        typeof scenarioName !== "string" ||
        !(REQUIRED_LIFECYCLE_SCENARIOS as readonly string[]).includes(
          scenarioName,
        )
      ) {
        pushError(
          "UNKNOWN_SCENARIO_NAME",
          "background_offline_sos_evidence",
          `${sPath}.scenario`,
          "Scenario name is not part of the canonical lifecycle set.",
        );
        continue;
      }

      const compositeKey = `${plat}:${scenarioName}`;
      if (seenPlatformScenarios.has(compositeKey)) {
        pushError(
          "DUPLICATE_SCENARIO_RECORD",
          "background_offline_sos_evidence",
          sPath,
          `Duplicate scenario record for ${compositeKey}.`,
        );
        continue;
      }
      seenPlatformScenarios.add(compositeKey);

      const devInfo = devicesByPlatform.get(plat);
      if (devInfo) {
        if (rec.device_alias !== devInfo.alias) {
          pushError(
            "SCENARIO_DEVICE_ALIAS_MISMATCH",
            "authorized_android_ios_devices",
            `${sPath}.device_alias`,
            `Scenario ${compositeKey} device_alias does not match authorized ${plat} device.`,
          );
        }
        if (rec.OS !== devInfo.os) {
          pushError(
            "SCENARIO_DEVICE_OS_MISMATCH",
            "authorized_android_ios_devices",
            `${sPath}.OS`,
            `Scenario ${compositeKey} OS does not match authorized ${plat} device.`,
          );
        }
      }

      if (rec.build_receipt_ref !== bundleBuildReceiptRef) {
        pushError(
          "SCENARIO_BUILD_RECEIPT_MISMATCH",
          "native_build_candidate",
          `${sPath}.build_receipt_ref`,
          `Scenario ${compositeKey} build_receipt_ref does not match bundle buildReceiptRef.`,
        );
      }

      if (
        !isValidSha40(rec.source_SHA) ||
        (artifactSourceSha && rec.source_SHA !== artifactSourceSha)
      ) {
        pushError(
          "MIXED_ARTIFACT_SOURCE_VERSION",
          "native_build_candidate",
          `${sPath}.source_SHA`,
          `Scenario ${compositeKey} source_SHA must match versionBinding.artifactSourceSha.`,
        );
      }

      if (
        !isValidSha40(rec.observed_runtime_SHA) ||
        (observedRuntimeSha && rec.observed_runtime_SHA !== observedRuntimeSha)
      ) {
        pushError(
          "MIXED_RUNTIME_VERSION",
          "live_candidate_sha",
          `${sPath}.observed_runtime_SHA`,
          `Scenario ${compositeKey} observed_runtime_SHA must match versionBinding.observedRuntimeSha.`,
        );
      }

      const utcStart = parseUtcTimestampMs(rec.UTC_start);
      const utcEnd = parseUtcTimestampMs(rec.UTC_end);
      if (utcStart === null || utcEnd === null || utcStart > utcEnd) {
        pushError(
          "INVALID_SCENARIO_TIMESTAMPS",
          "background_offline_sos_evidence",
          sPath,
          `Scenario ${compositeKey} requires valid UTC_start <= UTC_end.`,
        );
      } else if (
        devInfo &&
        Number.isFinite(devInfo.windowStartMs) &&
        Number.isFinite(devInfo.windowEndMs) &&
        (utcStart < devInfo.windowStartMs || utcEnd > devInfo.windowEndMs)
      ) {
        pushError(
          "OUTSIDE_AUTHORIZATION_WINDOW",
          "authorized_android_ios_devices",
          sPath,
          `Scenario ${compositeKey} timestamps fall outside authorized device window.`,
        );
      }

      if (!isValidReferenceId(rec.synthetic_task_event_ref)) {
        pushError(
          "PLACEHOLDER_SCENARIO_FIELD",
          "background_offline_sos_evidence",
          `${sPath}.synthetic_task_event_ref`,
          `Scenario ${compositeKey} field synthetic_task_event_ref must be a concrete non-placeholder reference.`,
        );
      }
      for (const textField of [
        "expected",
        "observed_client",
        "observed_server_or_recipient",
        "cleanup",
      ] as const) {
        if (!isSubstantiveText(rec[textField])) {
          pushError(
            "PLACEHOLDER_SCENARIO_FIELD",
            "background_offline_sos_evidence",
            `${sPath}.${textField}`,
            `Scenario ${compositeKey} field ${textField} must be substantive and non-placeholder.`,
          );
        }
      }
      if (isPlaceholderValue(rec.redacted_evidence_path)) {
        pushError(
          "PLACEHOLDER_SCENARIO_FIELD",
          "background_offline_sos_evidence",
          `${sPath}.redacted_evidence_path`,
          `Scenario ${compositeKey} field redacted_evidence_path must be concrete and non-placeholder.`,
        );
      }

      const evPath = isNonEmptyString(rec.redacted_evidence_path)
        ? rec.redacted_evidence_path.trim()
        : "";
      const evSha = isValidSha64(rec.redacted_evidence_sha256)
        ? rec.redacted_evidence_sha256
        : null;

      if (!evSha) {
        pushError(
          "INVALID_EVIDENCE_HASH",
          "background_offline_sos_evidence",
          `${sPath}.redacted_evidence_sha256`,
          `Scenario ${compositeKey} redacted_evidence_sha256 must be a 64-char lowercase hex digest.`,
        );
      } else if (seenEvidenceHashes.has(evSha)) {
        pushError(
          "REUSED_EVIDENCE_HASH",
          "background_offline_sos_evidence",
          `${sPath}.redacted_evidence_sha256`,
          `Scenario ${compositeKey} reused a redacted_evidence_sha256 from another scenario.`,
        );
      } else {
        seenEvidenceHashes.add(evSha);
      }

      if (evPath) {
        if (seenEvidencePaths.has(evPath)) {
          pushError(
            "REUSED_EVIDENCE_PATH",
            "background_offline_sos_evidence",
            `${sPath}.redacted_evidence_path`,
            `Scenario ${compositeKey} reused a redacted_evidence_path from another scenario.`,
          );
        } else {
          seenEvidencePaths.add(evPath);
        }
      }

      const taskRef = isNonEmptyString(rec.synthetic_task_event_ref)
        ? rec.synthetic_task_event_ref.trim()
        : "";
      if (taskRef) {
        let platMap = scenarioRefsByPlatform.get(plat);
        if (!platMap) {
          platMap = new Map<LifecycleScenarioName, string>();
          scenarioRefsByPlatform.set(plat, platMap);
        }
        platMap.set(scenarioName as LifecycleScenarioName, taskRef);

        let platRefs = allRefsByPlatform.get(plat);
        if (!platRefs) {
          platRefs = new Set<string>();
          allRefsByPlatform.set(plat, platRefs);
        }
        platRefs.add(taskRef);
      }

      const pushDetailRec = isRecord(rec.push_detail) ? rec.push_detail : null;
      const sosDetailRec = isRecord(rec.sos_detail) ? rec.sos_detail : null;

      if (evPath && evSha) {
        referencedFilesToCheck.push({
          path: evPath,
          expectedSha256: evSha,
          fieldPath: `${sPath}.redacted_evidence_path`,
          platform: plat,
          scenario: scenarioName as LifecycleScenarioName,
          deviceAlias: isNonEmptyString(rec.device_alias)
            ? rec.device_alias.trim()
            : "",
          os: isNonEmptyString(rec.OS) ? rec.OS.trim() : "",
          buildReceiptRef: isNonEmptyString(rec.build_receipt_ref)
            ? rec.build_receipt_ref.trim()
            : "",
          sourceSha: isValidSha40(rec.source_SHA) ? rec.source_SHA : null,
          observedRuntimeSha: isValidSha40(rec.observed_runtime_SHA)
            ? rec.observed_runtime_SHA
            : null,
          outcome: typeof rec.outcome === "string" ? rec.outcome : "",
          syntheticTaskEventRef: taskRef,
          pushEventId:
            pushDetailRec && isNonEmptyString(pushDetailRec.push_event_id)
              ? pushDetailRec.push_event_id.trim()
              : null,
          sosEventId:
            sosDetailRec && isNonEmptyString(sosDetailRec.sos_event_id)
              ? sosDetailRec.sos_event_id.trim()
              : null,
          isolatedSosRecipientRef:
            sosDetailRec &&
            isNonEmptyString(sosDetailRec.isolated_recipient_ref)
              ? sosDetailRec.isolated_recipient_ref.trim()
              : null,
        });
      }

      if (rec.outcome === "fail") {
        pushError(
          "SCENARIO_FAILED",
          "background_offline_sos_evidence",
          `${sPath}.outcome`,
          `Scenario ${compositeKey} recorded outcome="fail".`,
        );
      } else if (rec.outcome === "not_run") {
        pushError(
          "SCENARIO_NOT_RUN",
          "background_offline_sos_evidence",
          `${sPath}.outcome`,
          `Scenario ${compositeKey} has not run (outcome="not_run").`,
        );
        unverifiedItems.push({
          code: "SCENARIO_NOT_RUN",
          gate: "background_offline_sos_evidence",
          path: `${sPath}.outcome`,
          message: `Scenario ${compositeKey} is marked not_run.`,
          blocksLiveAcceptance: true,
        });
      } else if (rec.outcome !== "pass") {
        pushError(
          "INVALID_SCENARIO_OUTCOME",
          "background_offline_sos_evidence",
          `${sPath}.outcome`,
          `Scenario ${compositeKey} outcome must be pass, fail, or not_run.`,
        );
      }

      // Scenario-specific checks
      switch (scenarioName) {
        case "permissions_denied_and_regranted": {
          const detail = isRecord(rec.permissions_detail)
            ? rec.permissions_detail
            : null;
          if (!detail) {
            pushError(
              "MISSING_PERMISSIONS_DETAIL",
              "background_offline_sos_evidence",
              `${sPath}.permissions_detail`,
              `Scenario ${compositeKey} requires permissions_detail for location, camera, and notifications.`,
            );
            break;
          }
          for (const perm of REQUIRED_PERMISSIONS) {
            const entry = isRecord(detail[perm]) ? detail[perm] : null;
            if (
              !entry ||
              entry.denied_observed !== true ||
              entry.regranted_observed !== true
            ) {
              pushError(
                "INCOMPLETE_PERMISSION_MATRIX",
                "background_offline_sos_evidence",
                `${sPath}.permissions_detail.${perm}`,
                `Scenario ${compositeKey} must prove both denied_observed and regranted_observed for ${perm}.`,
              );
            }
          }
          break;
        }
        case "auth_and_keyboard_input": {
          const detail = isRecord(rec.auth_keyboard_detail)
            ? rec.auth_keyboard_detail
            : null;
          if (
            !detail ||
            detail.registration_or_login_observed !== true ||
            detail.task_list_reached_observed !== true ||
            detail.keyboard_input_observed !== true ||
            detail.server_session_readback_observed !== true ||
            detail.credentials_and_registration_code_redacted !== true
          ) {
            pushError(
              "INCOMPLETE_AUTH_KEYBOARD_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.auth_keyboard_detail`,
              `Scenario ${compositeKey} must prove login/registration, task list navigation, keyboard input, server session readback, and credential redaction.`,
            );
          }
          break;
        }
        case "order_accept_trip_navigation": {
          if (taskRef) {
            orderRefsByPlatform.set(plat, taskRef);
          }
          const detail = isRecord(rec.navigation_detail)
            ? rec.navigation_detail
            : null;
          if (
            !detail ||
            detail.map_ui_observed !== true ||
            detail.external_navigation_return_observed !== true ||
            detail.server_order_readback_observed !== true
          ) {
            pushError(
              "INCOMPLETE_NAVIGATION_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.navigation_detail`,
              `Scenario ${compositeKey} must separately prove map UI, external navigation return, and server order readback.`,
            );
          }
          break;
        }
        case "proof_photo_capture_and_readback": {
          if (taskRef) {
            proofRefsByPlatform.set(plat, taskRef);
          }
          const detail = isRecord(rec.proof_detail) ? rec.proof_detail : null;
          if (
            !detail ||
            detail.camera_capture_observed !== true ||
            detail.non_pii_test_photo !== true ||
            detail.server_attachment_readback_observed !== true
          ) {
            pushError(
              "INCOMPLETE_PROOF_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.proof_detail`,
              `Scenario ${compositeKey} must prove physical camera capture, non-PII test photo, and server attachment readback.`,
            );
          }
          break;
        }
        case "foreground_background_lockscreen": {
          const detail = isRecord(rec.lifecycle_detail)
            ? rec.lifecycle_detail
            : null;
          if (
            !detail ||
            detail.foreground_observed !== true ||
            detail.background_or_lockscreen_observed !== true ||
            isPlaceholderValue(detail.network_state) ||
            isPlaceholderValue(detail.os_permission_state) ||
            !isNonEmptyString(detail.background_delivery_state) ||
            !VALID_BACKGROUND_DELIVERY_STATES.has(
              detail.background_delivery_state,
            ) ||
            detail.recovery_same_order_readback_observed !== true ||
            detail.duplicate_detected !== false ||
            detail.server_timeline_correlated !== true
          ) {
            pushError(
              "INCOMPLETE_BACKGROUND_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.lifecycle_detail`,
              `Scenario ${compositeKey} must record foreground/background observation, OS/network state, valid delivery classification, same-order readback, duplicate_detected=false, and server timeline correlation.`,
            );
          }
          break;
        }
        case "weak_network_offline_recovery": {
          const detail = isRecord(rec.lifecycle_detail)
            ? rec.lifecycle_detail
            : null;
          if (
            !detail ||
            !isValidWeakNetworkRecoveryState(detail.network_state)
          ) {
            pushError(
              "INVALID_OFFLINE_NETWORK_STATE",
              "background_offline_sos_evidence",
              `${sPath}.lifecycle_detail.network_state`,
              `Scenario ${compositeKey} network_state must show weak-network/offline transition followed by recovery (cannot be online_only).`,
            );
          }
          if (
            !detail ||
            isPlaceholderValue(detail.os_permission_state) ||
            !isNonEmptyString(detail.background_delivery_state) ||
            !VALID_BACKGROUND_DELIVERY_STATES.has(
              detail.background_delivery_state,
            ) ||
            detail.recovery_same_order_readback_observed !== true ||
            detail.duplicate_detected !== false ||
            detail.server_timeline_correlated !== true
          ) {
            pushError(
              "INCOMPLETE_OFFLINE_RECOVERY_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.lifecycle_detail`,
              `Scenario ${compositeKey} must record weak-network/offline state, OS permissions, delivery classification, same-order readback, duplicate_detected=false, and server timeline correlation.`,
            );
          }
          break;
        }
        case "process_kill_and_reopen": {
          const detail = isRecord(rec.lifecycle_detail)
            ? rec.lifecycle_detail
            : null;
          if (
            !detail ||
            detail.claimed_continuous_tracking_while_killed !== false
          ) {
            pushError(
              "INVALID_PROCESS_KILL_TRACKING_CLAIM",
              "background_offline_sos_evidence",
              `${sPath}.lifecycle_detail.claimed_continuous_tracking_while_killed`,
              `Scenario ${compositeKey} must explicitly set claimed_continuous_tracking_while_killed=false.`,
            );
          }
          if (
            !detail ||
            isPlaceholderValue(detail.network_state) ||
            isPlaceholderValue(detail.os_permission_state) ||
            detail.recovery_same_order_readback_observed !== true ||
            detail.duplicate_detected !== false ||
            detail.server_timeline_correlated !== true
          ) {
            pushError(
              "INCOMPLETE_PROCESS_KILL_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.lifecycle_detail`,
              `Scenario ${compositeKey} must verify post-kill reopen recovery with same-order readback, server timeline correlation, and no duplicates.`,
            );
          }
          break;
        }
        case "device_reboot_recovery": {
          const detail = isRecord(rec.lifecycle_detail)
            ? rec.lifecycle_detail
            : null;
          if (detail?.claimed_continuous_tracking_while_killed === true) {
            pushError(
              "INVALID_PROCESS_KILL_TRACKING_CLAIM",
              "background_offline_sos_evidence",
              `${sPath}.lifecycle_detail.claimed_continuous_tracking_while_killed`,
              `Scenario ${compositeKey} cannot claim continuous tracking across a device reboot.`,
            );
          }
          if (
            !detail ||
            isPlaceholderValue(detail.network_state) ||
            isPlaceholderValue(detail.os_permission_state) ||
            detail.recovery_same_order_readback_observed !== true ||
            detail.duplicate_detected !== false ||
            detail.server_timeline_correlated !== true
          ) {
            pushError(
              "INCOMPLETE_REBOOT_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.lifecycle_detail`,
              `Scenario ${compositeKey} must verify post-reboot recovery with same-order readback, server timeline correlation, and no duplicates.`,
            );
          }
          break;
        }
        case "push_notification_delivery": {
          const detail = isRecord(rec.push_detail) ? rec.push_detail : null;
          const pushId =
            detail && isNonEmptyString(detail.push_event_id)
              ? detail.push_event_id.trim()
              : "";
          if (
            !detail ||
            !isValidReferenceId(pushId) ||
            detail.device_receipt_observed !== true ||
            detail.server_event_correlated !== true
          ) {
            pushError(
              "INCOMPLETE_PUSH_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.push_detail`,
              `Scenario ${compositeKey} must correlate push_event_id across server event and physical device receipt.`,
            );
          } else {
            if (taskRef && pushId !== taskRef) {
              pushError(
                "UNCORRELATED_PUSH_EVENT_REF",
                "background_offline_sos_evidence",
                `${sPath}.push_detail.push_event_id`,
                `Scenario ${compositeKey} push_event_id must match synthetic_task_event_ref.`,
              );
            }
            if (pushEventIds.has(pushId)) {
              pushError(
                "REUSED_PUSH_EVENT_REF",
                "background_offline_sos_evidence",
                `${sPath}.push_detail.push_event_id`,
                `push_event_id "${pushId}" reused across platforms.`,
              );
            } else {
              pushEventIds.add(pushId);
            }
          }
          break;
        }
        case "offline_sos_recovery_and_settlement": {
          const detail = isRecord(rec.sos_detail) ? rec.sos_detail : null;
          if (!detail) {
            pushError(
              "MISSING_SOS_DETAIL",
              "background_offline_sos_evidence",
              `${sPath}.sos_detail`,
              `Scenario ${compositeKey} requires structured sos_detail.`,
            );
            break;
          }
          const sosId = isNonEmptyString(detail.sos_event_id)
            ? detail.sos_event_id.trim()
            : "";
          if (!isValidReferenceId(sosId)) {
            pushError(
              "INVALID_SOS_EVENT_ID",
              "background_offline_sos_evidence",
              `${sPath}.sos_detail.sos_event_id`,
              "sos_event_id must be non-placeholder.",
            );
          } else {
            if (taskRef && sosId !== taskRef) {
              pushError(
                "UNCORRELATED_SOS_EVENT_REF",
                "background_offline_sos_evidence",
                `${sPath}.sos_detail.sos_event_id`,
                `Scenario ${compositeKey} sos_event_id must match synthetic_task_event_ref.`,
              );
            }
            if (sosEventIds.has(sosId)) {
              pushError(
                "REUSED_SOS_EVENT_REF",
                "background_offline_sos_evidence",
                `${sPath}.sos_detail.sos_event_id`,
                `sos_event_id "${sosId}" reused across platforms.`,
              );
            } else {
              sosEventIds.add(sosId);
            }
          }

          if (
            detail.isolated_recipient_authorized !== true ||
            isPlaceholderValue(detail.isolated_recipient_ref) ||
            (isolatedSosRecipientRef &&
              detail.isolated_recipient_ref !== isolatedSosRecipientRef) ||
            detail.production_emergency_not_triggered !== true
          ) {
            pushError(
              "UNAUTHORIZED_SOS_RECIPIENT",
              "background_offline_sos_evidence",
              `${sPath}.sos_detail`,
              `Scenario ${compositeKey} must prove isolated authorized SOS recipient and production_emergency_not_triggered=true.`,
            );
          }

          if (
            detail.offline_pending_observed !== true ||
            detail.recipient_unreceived_while_offline_observed !== true ||
            detail.attachment_or_status_readback_observed !== true
          ) {
            pushError(
              "INCOMPLETE_SOS_OFFLINE_PROOF",
              "background_offline_sos_evidence",
              `${sPath}.sos_detail`,
              `Scenario ${compositeKey} must prove offline pending, recipient unreceived while offline, and post-reconnect status/attachment readback.`,
            );
          }

          const emittedMs = parseUtcTimestampMs(detail.emitted_at_utc);
          const ingestedMs = parseUtcTimestampMs(detail.server_ingested_at_utc);
          const ackedMs = parseUtcTimestampMs(detail.recipient_acked_at_utc);
          const settledMs = parseUtcTimestampMs(
            detail.recipient_settled_at_utc,
          );
          if (
            emittedMs === null ||
            ingestedMs === null ||
            ackedMs === null ||
            settledMs === null ||
            !(
              emittedMs <= ingestedMs &&
              ingestedMs <= ackedMs &&
              ackedMs <= settledMs
            )
          ) {
            pushError(
              "INVALID_SOS_TIMELINE",
              "background_offline_sos_evidence",
              `${sPath}.sos_detail`,
              `Scenario ${compositeKey} requires ordered UTC timestamps: emitted <= server_ingested <= recipient_acked <= recipient_settled.`,
            );
          } else {
            if (
              utcStart !== null &&
              utcEnd !== null &&
              (emittedMs < utcStart || settledMs > utcEnd)
            ) {
              pushError(
                "SOS_TIMELINE_OUTSIDE_SCENARIO_WINDOW",
                "background_offline_sos_evidence",
                `${sPath}.sos_detail`,
                `Scenario ${compositeKey} SOS timestamps must fall within scenario [UTC_start, UTC_end].`,
              );
            }
            if (
              devInfo &&
              Number.isFinite(devInfo.windowStartMs) &&
              Number.isFinite(devInfo.windowEndMs) &&
              (emittedMs < devInfo.windowStartMs ||
                settledMs > devInfo.windowEndMs)
            ) {
              pushError(
                "SOS_TIMELINE_OUTSIDE_AUTH_WINDOW",
                "authorized_android_ios_devices",
                `${sPath}.sos_detail`,
                `Scenario ${compositeKey} SOS timestamps fall outside authorized device window.`,
              );
            }
          }
          break;
        }
        case "post_test_cleanup": {
          const detail = isRecord(rec.cleanup_detail)
            ? rec.cleanup_detail
            : null;
          if (
            !detail ||
            detail.logged_out !== true ||
            detail.session_revoked !== true ||
            detail.synthetic_order_released !== true ||
            detail.customer_data_untouched !== true ||
            !Array.isArray(detail.unresolved_items) ||
            detail.unresolved_items.length > 0
          ) {
            pushError(
              "INCOMPLETE_CLEANUP_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.cleanup_detail`,
              `Scenario ${compositeKey} must verify logout, session revocation, synthetic order release, customer_data_untouched=true, and zero unresolved cleanup items.`,
            );
          }
          break;
        }
        default:
          break;
      }
    }

    const recoveryScenarios: LifecycleScenarioName[] = [
      "foreground_background_lockscreen",
      "weak_network_offline_recovery",
      "process_kill_and_reopen",
      "device_reboot_recovery",
    ];

    for (const plat of REQUIRED_PLATFORMS) {
      for (const scenario of REQUIRED_LIFECYCLE_SCENARIOS) {
        if (!seenPlatformScenarios.has(`${plat}:${scenario}`)) {
          pushError(
            "MISSING_REQUIRED_SCENARIO",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Missing required scenario "${scenario}" for platform ${plat}.`,
          );
        }
      }

      const orderRef = orderRefsByPlatform.get(plat);
      const proofRef = proofRefsByPlatform.get(plat);
      if (orderRef && proofRef && orderRef !== proofRef) {
        pushError(
          "UNCORRELATED_PROOF_ORDER",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} proof_photo_capture_and_readback synthetic_task_event_ref must match order_accept_trip_navigation.`,
        );
      }

      const platScenarioRefs = scenarioRefsByPlatform.get(plat);
      if (orderRef && platScenarioRefs) {
        for (const recScenario of recoveryScenarios) {
          const recRef = platScenarioRefs.get(recScenario);
          if (recRef && recRef !== orderRef) {
            pushError(
              "UNCORRELATED_RECOVERY_ORDER",
              "background_offline_sos_evidence",
              "$.scenarios",
              `Platform ${plat} ${recScenario} synthetic_task_event_ref must match order_accept_trip_navigation for same-order readback.`,
            );
          }
        }
      }
    }

    const androidOrderRef = orderRefsByPlatform.get("ANDROID");
    const iosOrderRef = orderRefsByPlatform.get("IOS");
    if (androidOrderRef && iosOrderRef && androidOrderRef === iosOrderRef) {
      pushError(
        "CROSS_PLATFORM_ORDER_REUSE",
        "background_offline_sos_evidence",
        "$.scenarios",
        "ANDROID and IOS order_accept_trip_navigation scenarios cannot reuse the same synthetic_task_event_ref.",
      );
    }

    const androidAllRefs = allRefsByPlatform.get("ANDROID");
    const iosAllRefs = allRefsByPlatform.get("IOS");
    if (androidAllRefs && iosAllRefs) {
      for (const ref of androidAllRefs) {
        if (iosAllRefs.has(ref)) {
          pushError(
            "CROSS_PLATFORM_TASK_REF_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS scenarios cannot reuse synthetic_task_event_ref "${ref}" across platforms.`,
          );
        }
      }
    }
  }

  // 6. Explicit unverified declarations (never invent passing proof for missing formats)
  if (input.unverifiedDeclarations !== undefined) {
    if (!Array.isArray(input.unverifiedDeclarations)) {
      pushError(
        "INVALID_UNVERIFIED_DECLARATIONS_TYPE",
        "bundle",
        "$.unverifiedDeclarations",
        "unverifiedDeclarations must be an array when provided.",
      );
    } else {
      for (let i = 0; i < input.unverifiedDeclarations.length; i += 1) {
        const decl = input.unverifiedDeclarations[i];
        const uPath = `$.unverifiedDeclarations[${i}]`;
        if (!isRecord(decl)) {
          pushError(
            "INVALID_UNVERIFIED_DECLARATION",
            "bundle",
            uPath,
            "Unverified declaration must be an object.",
          );
          continue;
        }
        const rawGate = decl.gate;
        const gateValid =
          rawGate === "bundle" ||
          (typeof rawGate === "string" &&
            (ORIGINAL_REQUIRED_ACCEPTANCE_KEYS as readonly string[]).includes(
              rawGate,
            ));
        if (!gateValid) {
          pushError(
            "INVALID_UNVERIFIED_DECLARATION",
            "bundle",
            `${uPath}.gate`,
            "Unverified declaration gate must be bundle or an original acceptance key.",
          );
        }
        const gate: OriginalAcceptanceKey | "bundle" = gateValid
          ? (rawGate as OriginalAcceptanceKey | "bundle")
          : "bundle";

        const blocksValid = typeof decl.blocksLiveAcceptance === "boolean";
        if (!blocksValid) {
          pushError(
            "INVALID_UNVERIFIED_DECLARATION",
            "bundle",
            `${uPath}.blocksLiveAcceptance`,
            "Unverified declaration blocksLiveAcceptance must be a boolean.",
          );
        }
        const blocksLiveAcceptance = blocksValid
          ? (decl.blocksLiveAcceptance as boolean)
          : true;

        const safePath = sanitizeDiagnosticPath(decl.path, uPath);
        const safeCode = sanitizeDiagnosticCode(
          decl.code,
          "UNVERIFIED_EVIDENCE_ITEM",
        );
        if (
          (decl.path !== undefined && safePath !== String(decl.path).trim()) ||
          (decl.code !== undefined && safeCode !== String(decl.code).trim())
        ) {
          pushError(
            "INVALID_UNVERIFIED_DECLARATION",
            "bundle",
            uPath,
            "Unverified declaration path/code must use safe diagnostic format without sensitive values.",
          );
        }

        const item: UnverifiedItem = {
          code: safeCode,
          gate,
          path: safePath,
          message: isNonEmptyString(decl.message)
            ? redactDriverEvidenceText(decl.message)
            : "Evidence item marked unverified.",
          blocksLiveAcceptance,
        };
        unverifiedItems.push(item);
        if (item.blocksLiveAcceptance) {
          pushError(
            item.code,
            gate,
            item.path,
            `Blocking unverified evidence item: ${item.message}`,
          );
        }
      }
    }
  }

  // 7. Referenced artifact file existence, hash, content correlation & leak checks
  if (options.evidenceRootDir !== undefined) {
    if (!isNonEmptyString(options.evidenceRootDir)) {
      pushError(
        "INVALID_EVIDENCE_ROOT_DIR",
        "bundle",
        "$",
        "evidenceRootDir must be a non-empty directory path when provided.",
      );
    } else {
      const rootResolved = path.resolve(options.evidenceRootDir);
      if (
        !fs.existsSync(rootResolved) ||
        !fs.statSync(rootResolved).isDirectory()
      ) {
        pushError(
          "INVALID_EVIDENCE_ROOT_DIR",
          "bundle",
          "$",
          "evidenceRootDir must point to an existing directory.",
        );
      } else {
        for (const ref of referencedFilesToCheck) {
          const resolved = resolveContainedEvidencePath(
            options.evidenceRootDir,
            ref.path,
          );
          if (!resolved) {
            pushError(
              "INVALID_EVIDENCE_PATH",
              "background_offline_sos_evidence",
              ref.fieldPath,
              `Referenced evidence path must be relative and contained within evidenceRootDir.`,
            );
            continue;
          }
          if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
            pushError(
              "REFERENCED_EVIDENCE_FILE_MISSING",
              "background_offline_sos_evidence",
              ref.fieldPath,
              `Referenced redacted evidence file is missing: ${ref.path}.`,
            );
            continue;
          }
          const bytes = fs.readFileSync(resolved);
          if (bytes.length === 0) {
            pushError(
              "EMPTY_REFERENCED_EVIDENCE_FILE",
              "background_offline_sos_evidence",
              ref.fieldPath,
              `Referenced redacted evidence file is empty (0 bytes): ${ref.path}.`,
            );
            continue;
          }
          const actualSha256 = createHash("sha256").update(bytes).digest("hex");
          if (actualSha256 !== ref.expectedSha256) {
            pushError(
              "REFERENCED_EVIDENCE_HASH_MISMATCH",
              "background_offline_sos_evidence",
              ref.fieldPath,
              `Referenced evidence file SHA-256 mismatch for ${ref.path}.`,
            );
          }

          const utf8Text = bytes.toString("utf8");
          const rawTextLeaks = detectSensitiveDataLeaks(
            utf8Text,
            ref.fieldPath,
          );
          const ext = path.extname(ref.path).toLowerCase();

          if (ext === ".json") {
            let parsedArtifact: unknown = null;
            let jsonValid = false;
            try {
              parsedArtifact = JSON.parse(utf8Text);
              jsonValid =
                isRecord(parsedArtifact) &&
                Object.keys(parsedArtifact).length > 0;
            } catch {
              jsonValid = false;
            }

            if (!jsonValid || !isRecord(parsedArtifact)) {
              for (const leak of rawTextLeaks) {
                sensitiveLeaks.push(leak);
                pushError(
                  "SENSITIVE_DATA_LEAK",
                  "bundle",
                  leak.path,
                  `Referenced evidence file ${ref.path} contains unredacted sensitive data (${leak.category}).`,
                );
              }
              pushError(
                "INVALID_REFERENCED_EVIDENCE_JSON",
                "background_offline_sos_evidence",
                ref.fieldPath,
                `Referenced JSON evidence file must be a non-empty structured object: ${ref.path}.`,
              );
              continue;
            }

            const structuredLeaks = detectSensitiveDataLeaks(
              parsedArtifact,
              ref.fieldPath,
            );
            const seenLeakKeys = new Set<string>();
            for (const leak of [...structuredLeaks, ...rawTextLeaks]) {
              const dedupKey = `${leak.path}|${leak.category}`;
              if (!seenLeakKeys.has(dedupKey)) {
                seenLeakKeys.add(dedupKey);
                sensitiveLeaks.push(leak);
                pushError(
                  "SENSITIVE_DATA_LEAK",
                  "bundle",
                  leak.path,
                  `Referenced evidence file ${ref.path} contains unredacted sensitive data (${leak.category}).`,
                );
              }
            }

            const mismatches: string[] = [];
            if (parsedArtifact.platform !== ref.platform) {
              mismatches.push("platform");
            }
            if (parsedArtifact.scenario !== ref.scenario) {
              mismatches.push("scenario");
            }
            if (
              parsedArtifact.outcome !== "pass" ||
              parsedArtifact.outcome !== ref.outcome
            ) {
              mismatches.push("outcome");
            }
            if (parsedArtifact.device_alias !== ref.deviceAlias) {
              mismatches.push("device_alias");
            }
            if (
              parsedArtifact.synthetic_task_event_ref !==
              ref.syntheticTaskEventRef
            ) {
              mismatches.push("synthetic_task_event_ref");
            }
            if (!ref.sourceSha || parsedArtifact.source_SHA !== ref.sourceSha) {
              mismatches.push("source_SHA");
            }
            if (
              !ref.observedRuntimeSha ||
              parsedArtifact.observed_runtime_SHA !== ref.observedRuntimeSha
            ) {
              mismatches.push("observed_runtime_SHA");
            }
            if (
              !isSubstantiveText(parsedArtifact.observed_server_or_recipient)
            ) {
              mismatches.push("observed_server_or_recipient");
            }
            if (
              parsedArtifact.OS !== undefined &&
              parsedArtifact.OS !== ref.os
            ) {
              mismatches.push("OS");
            }
            if (
              parsedArtifact.build_receipt_ref !== undefined &&
              parsedArtifact.build_receipt_ref !== ref.buildReceiptRef
            ) {
              mismatches.push("build_receipt_ref");
            }
            if (
              ref.scenario === "push_notification_delivery" &&
              (!ref.pushEventId ||
                parsedArtifact.push_event_id !== ref.pushEventId)
            ) {
              mismatches.push("push_event_id");
            }
            if (
              ref.scenario === "offline_sos_recovery_and_settlement" &&
              (!ref.sosEventId ||
                parsedArtifact.sos_event_id !== ref.sosEventId ||
                !ref.isolatedSosRecipientRef ||
                parsedArtifact.isolated_recipient_ref !==
                  ref.isolatedSosRecipientRef)
            ) {
              mismatches.push("sos_detail_binding");
            }

            if (mismatches.length > 0) {
              pushError(
                "REFERENCED_EVIDENCE_CORRELATION_MISMATCH",
                "background_offline_sos_evidence",
                ref.fieldPath,
                `Referenced JSON evidence file ${ref.path} failed correlation checks (${mismatches.join(", ")}).`,
              );
            }
          } else {
            for (const leak of rawTextLeaks) {
              sensitiveLeaks.push(leak);
              pushError(
                "SENSITIVE_DATA_LEAK",
                "bundle",
                leak.path,
                `Referenced evidence file ${ref.path} contains unredacted sensitive data (${leak.category}).`,
              );
            }
            unverifiedItems.push({
              code: "REFERENCED_EVIDENCE_FORMAT_UNVERIFIABLE",
              gate: "background_offline_sos_evidence",
              path: ref.fieldPath,
              message: `Referenced evidence artifact (${ext || "no-extension"}) has no verifiable structured JSON contract for platform, scenario, outcome, and server readback.`,
              blocksLiveAcceptance: true,
            });
          }
        }
      }
    }
  } else {
    unverifiedItems.push({
      code: "EXTERNAL_ARTIFACT_FILES_NOT_REHASHED",
      gate: "background_offline_sos_evidence",
      path: "$.scenarios",
      message:
        "Referenced artifact files cannot be verified because evidenceRootDir was not supplied.",
      blocksLiveAcceptance: true,
    });
  }

  const gates = computeGateStatuses(errors, unverifiedItems);
  const hasBlockingUnverified = unverifiedItems.some(
    (u) => u.blocksLiveAcceptance,
  );
  const structuralValid = errors.length === 0 && sensitiveLeaks.length === 0;
  const passed =
    structuralValid &&
    !hasBlockingUnverified &&
    ORIGINAL_REQUIRED_ACCEPTANCE_KEYS.every((k) => gates[k] === "pass");

  return {
    originalTaskId: ORIGINAL_TASK_ID,
    devTaskId: DEV_TASK_ID,
    structuralValid,
    passed,
    liveAcceptanceEligible: passed,
    canAutoRecordAcceptance: false,
    gates,
    versions: {
      artifactSourceSha,
      checkerSha,
      observedRuntimeSha,
      liveCandidateSha,
      observedBackendVersion,
    },
    errors,
    unverifiedItems,
    sensitiveLeaks,
    offlineVerificationBoundaries: buildOfflineBoundaries(),
  };
}

/**
 * Loads explicitly configured JSON evidence and optional build receipt paths from env
 * and evaluates them fail-closed. Never falls back to `.local/` or synthetic fixtures.
 */
export function loadAndEvaluateLiveDriverEvidenceFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): DriverLiveEvidenceEvaluation {
  const evidencePath = env[ENV_VARS.EVIDENCE_PATH]?.trim() || "";
  if (!evidencePath) {
    return failBundleEvaluation([
      {
        code: "MISSING_EVIDENCE_PATH",
        gate: "bundle",
        path: "$",
        message: `${ENV_VARS.EVIDENCE_PATH} must point to an explicit redacted live driver evidence JSON file.`,
      },
    ]);
  }

  const resolvedEvidencePath = path.resolve(evidencePath);
  if (!fs.existsSync(resolvedEvidencePath)) {
    return failBundleEvaluation([
      {
        code: "EVIDENCE_FILE_NOT_FOUND",
        gate: "bundle",
        path: "$",
        message: "Configured live driver evidence file does not exist.",
      },
    ]);
  }

  let parsedBundle: unknown;
  try {
    parsedBundle = JSON.parse(fs.readFileSync(resolvedEvidencePath, "utf8"));
  } catch {
    return failBundleEvaluation([
      {
        code: "INVALID_EVIDENCE_JSON",
        gate: "bundle",
        path: "$",
        message: "Live driver evidence file is not valid JSON.",
      },
    ]);
  }

  let buildReceiptOverride: unknown = undefined;
  const receiptPath = env[ENV_VARS.BUILD_RECEIPT_PATH]?.trim() || "";
  if (receiptPath) {
    const resolvedReceiptPath = path.resolve(receiptPath);
    if (!fs.existsSync(resolvedReceiptPath)) {
      return failBundleEvaluation([
        {
          code: "BUILD_RECEIPT_FILE_NOT_FOUND",
          gate: "native_build_candidate",
          path: "$.buildReceipt",
          message: "Configured build receipt file does not exist.",
        },
      ]);
    }
    try {
      buildReceiptOverride = JSON.parse(
        fs.readFileSync(resolvedReceiptPath, "utf8"),
      );
    } catch {
      return failBundleEvaluation([
        {
          code: "INVALID_BUILD_RECEIPT_JSON",
          gate: "native_build_candidate",
          path: "$.buildReceipt",
          message: "Configured build receipt file is not valid JSON.",
        },
      ]);
    }
  }

  const expectedLiveSha = env[ENV_VARS.EXPECTED_LIVE_SHA]?.trim() || undefined;
  const expectedCheckerSha =
    env[ENV_VARS.EXPECTED_CHECKER_SHA]?.trim() || undefined;
  const evidenceRootDir = env[ENV_VARS.EVIDENCE_ROOT_DIR]?.trim() || undefined;

  return evaluateLiveDriverEvidence(parsedBundle, {
    buildReceiptOverride,
    expectedLiveCandidateSha: expectedLiveSha,
    expectedCheckerSha,
    evidenceRootDir,
  });
}

/**
 * Formats a compact, redacted failure summary suitable for Playwright/CI assertion diagnostics.
 */
export function formatEvaluationFailureSummary(
  evaluation: DriverLiveEvidenceEvaluation,
): string {
  const gateSummary = ORIGINAL_REQUIRED_ACCEPTANCE_KEYS.map(
    (key) => `${key}=${evaluation.gates[key]}`,
  ).join(", ");
  const errorLines = evaluation.errors
    .slice(0, 12)
    .map(
      (err) =>
        `[${sanitizeDiagnosticCode(err.code, "VALIDATION_ERROR")}] (${err.gate} @ ${sanitizeDiagnosticPath(err.path, "$")}): ${redactDriverEvidenceText(err.message)}`,
    );
  const unverifiedBlocking = evaluation.unverifiedItems
    .filter((u) => u.blocksLiveAcceptance)
    .slice(0, 6)
    .map(
      (u) =>
        `[UNVERIFIED:${sanitizeDiagnosticCode(u.code, "UNVERIFIED_EVIDENCE_ITEM")}] (${u.gate} @ ${sanitizeDiagnosticPath(u.path, "$")}): ${redactDriverEvidenceText(u.message)}`,
    );
  return [
    `${evaluation.originalTaskId} evidence evaluation (passed=${String(evaluation.passed)}, gates: ${gateSummary})`,
    ...errorLines,
    ...unverifiedBlocking,
  ].join("\n");
}
