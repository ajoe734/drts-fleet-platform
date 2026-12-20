import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactPii } from "../shared/pii-redactor";
import {
  captureAliases,
  checkOpsDetail,
  checkOpsReadback,
  conflictsWithOpsCapture,
  getSingleExplicitRequestId,
  hasApiEnvelopeError,
  hasBodylessSuccessHttpStatus,
  hasErrorHttpStatusCode,
  HTTP_RESPONSE_CONTAINER_KEYS,
  isPlatformPresenceResult,
  isRetryableApiEnvelopeError,
  matchesOpsRequest,
  type OpsDetail,
  type OpsReadback,
  type OpsResponseLayer,
} from "./ops-instruction-reconciliation";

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

export const ACCEPTED_DRIVER_TASK_STATUSES = [
  "accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
  "completed",
] as const;

export type AcceptedDriverTaskStatus =
  (typeof ACCEPTED_DRIVER_TASK_STATUSES)[number];

const ACCEPTED_DRIVER_TASK_STATUS_SET = new Set<string>(
  ACCEPTED_DRIVER_TASK_STATUSES,
);

const NON_ACCEPTED_DRIVER_TASK_STATUS_SET = new Set<string>([
  "pending_acceptance",
  "rejected",
  "cancelled",
  "canceled",
  "declined",
  "expired",
  "failed",
  "error",
  "unassigned",
  "pending",
  "dispatched",
  "driver_rejected",
  "not_run",
]);

export const ACCEPTED_OWNED_ORDER_STATUSES = [
  "driver_accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
  "completed",
] as const;

const ACCEPTED_OWNED_ORDER_STATUS_SET = new Set<string>(
  ACCEPTED_OWNED_ORDER_STATUSES,
);

const NON_ACCEPTED_OWNED_ORDER_STATUS_SET = new Set<string>([
  "created",
  "recording_pending",
  "ready_for_dispatch",
  "preassigned",
  "assigned",
  "cancelled",
  "canceled",
  "redispatch_required",
  "dispatch_failed",
  "dispatch_timeout",
  "no_supply",
  "delayed_queue",
  "exception_hold",
]);

const VALID_DRIVER_ACTION_STATES = new Set<string>([
  "action_required",
  "in_progress",
  "blocked",
  "completed",
  "read_only",
]);

function normalizeAcceptedOrderStatusToTaskProgress(
  status: string,
): AcceptedDriverTaskStatus | null {
  if (!ACCEPTED_OWNED_ORDER_STATUS_SET.has(status)) {
    return null;
  }
  return status === "driver_accepted"
    ? "accepted"
    : (status as AcceptedDriverTaskStatus);
}

function isOwnedOrderRecordLike(
  obj: Record<string, unknown>,
  normalizedTopStatus: string,
): boolean {
  if (
    "taskId" in obj ||
    "task_id" in obj ||
    "acceptedAt" in obj ||
    "accepted_at" in obj ||
    "accepted_at_utc" in obj ||
    "localStatus" in obj ||
    "local_status" in obj
  ) {
    return false;
  }
  if (!("orderId" in obj || "order_id" in obj)) {
    return false;
  }
  return (
    "orderDomain" in obj ||
    "order_domain" in obj ||
    "serviceBucket" in obj ||
    "service_bucket" in obj ||
    "dispatchSemantics" in obj ||
    "dispatch_semantics" in obj ||
    "quotedFare" in obj ||
    "quoted_fare" in obj ||
    "pickup" in obj ||
    "dropoff" in obj ||
    normalizedTopStatus === "driver_accepted" ||
    NON_ACCEPTED_OWNED_ORDER_STATUS_SET.has(normalizedTopStatus)
  );
}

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

export interface ScenarioServerReadbackInput {
  ops_action?: OpsReadback;
  source: string;
  receipt_id: string;
  event_ref: string;
  status: string;
  readback_observed: boolean;
  observed_at_utc: string;
  accepted_at_utc?: string | undefined;
  recipient_ref?: string | undefined;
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
  platformObservedAtUtc?: Partial<Record<NativePlatform, string>> | undefined;
  liveCandidateSha: string;
  releaseControlRef: string;
  backendVersionReadback?: BackendVersionReadbackInput | undefined;
  platformBackendVersionReadbacks?:
    | Partial<Record<NativePlatform, BackendVersionReadbackInput>>
    | undefined;
}

export interface BuildEntryReceiptInput {
  id: string;
  platform: string;
  readbackStatus: string;
  cliFailure?: unknown | undefined;
  alternateIdentityUsed?: boolean | undefined;
  retryPerformed?: boolean | undefined;
  metadataComparison?:
    | {
        id?: string | null | undefined;
        platform?: string | null | undefined;
        project?:
          | {
              id?: string | null | undefined;
              slug?: string | null | undefined;
              name?: string | null | undefined;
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
              commitHashValid?: boolean | undefined;
              resolvableInCurrentCheckout?: boolean | undefined;
              isAncestorOfCurrentCheckout?: boolean | undefined;
              matchesCurrentCheckoutHead?: boolean | undefined;
            }
          | null
          | undefined;
        terminalState?:
          | {
              status?: string | null | undefined;
              isTerminal?: boolean | undefined;
              isFinished?: boolean | undefined;
              isErrored?: boolean | undefined;
              createdAt?: string | null | undefined;
              updatedAt?: string | null | undefined;
              completedAt?: string | null | undefined;
              expirationDate?: string | null | undefined;
              error?: unknown | undefined;
              logFileUrlsRecorded?: boolean | undefined;
            }
          | null
          | undefined;
        artifactDescriptor?:
          | {
              present?: boolean | undefined;
              host?: string | null | undefined;
              extension?: string | null | undefined;
              canonicalUrlSha256?: string | null | undefined;
              hadQueryParameters?: boolean | undefined;
              signedUrlRecorded?: boolean | undefined;
              rawUrlRecorded?: boolean | undefined;
            }
          | null
          | undefined;
      }
    | null
    | undefined;
  artifactReadback?:
    | {
        status?: string | null | undefined;
        httpStatus?: number | undefined;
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
                    Name?: string | null | undefined;
                    device_identifiers_recorded?: boolean | undefined;
                    Platform?: string[] | null | undefined;
                    developer_certificates_sha256?: string[] | undefined;
                  }
                | null
                | undefined;
              manifest?:
                | {
                    package?: string | null | undefined;
                    version_name?: string | null | undefined;
                    version_code?: string | number | null | undefined;
                  }
                | null
                | undefined;
              signature_schemes?:
                | Array<{
                    version?: number | undefined;
                    verified?: boolean | undefined;
                    signers?:
                      | Array<{
                          content_digest_verified?: boolean | undefined;
                          public_key_matches_certificate?: boolean | undefined;
                        }>
                      | undefined;
                  }>
                | null
                | undefined;
              embedded_expo_config?: Record<string, unknown> | null | undefined;
              info_plist?:
                | {
                    CFBundleIdentifier?: string | null | undefined;
                    CFBundleShortVersionString?: string | null | undefined;
                    CFBundleVersion?: string | null | undefined;
                    CFBundleSupportedPlatforms?: string[] | null | undefined;
                    DTPlatformName?: string | null | undefined;
                  }
                | null
                | undefined;
              profile_consistency?:
                | {
                    verified_signer_matches_profile?: boolean | undefined;
                    verified_cms_signers_matching_profile_sha256?:
                      | string[]
                      | undefined;
                    signed_entitlement_values_match_profile?:
                      | Record<string, boolean>
                      | undefined;
                    aps_entitlement_present_in_executable?: boolean | undefined;
                  }
                | null
                | undefined;
              provisioning_cms_signature?:
                | {
                    cms_verified?: boolean | undefined;
                    exit_code?: number | undefined;
                    verified_signer_certificates?:
                      | Array<{ sha256?: string | null | undefined }>
                      | undefined;
                  }
                | null
                | undefined;
              main_executable_cms_signature?:
                | {
                    cms_verified?: boolean | undefined;
                    exit_code?: number | undefined;
                    verified_signer_certificates?:
                      | Array<{ sha256?: string | null | undefined }>
                      | undefined;
                  }
                | null
                | undefined;
              code_directories?:
                | Array<{
                    all_executable_pages_match?: boolean | undefined;
                    special_slot_hash_matches?:
                      | Record<string, boolean>
                      | undefined;
                  }>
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
  awaitingOperatorAction?: boolean | undefined;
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
        accountSwitched?: boolean | undefined;
        alternateIdentityUsed?: boolean | undefined;
        retryOnUnauthorizedPerformed?: boolean | undefined;
        temporaryArtifactsDeleted?: boolean | undefined;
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
          terminalStateReadBack?: boolean | undefined;
          signedArtifactsVerified?: boolean | undefined;
          status?: string | undefined;
          remainingOriginalCardGates?: string[] | undefined;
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
  order_accepted_observed: boolean;
  accepted_task_status: string;
  accepted_at_utc: string;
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
  delivery_status?: string | undefined;
  delivered_at_utc?: string | undefined;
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
  // Per platform, capture the jobs → presence write after login or the
  // owned trip completion in the proof scenario, with a hashed readback.
  ops_detail?: OpsDetail;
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
const ISO_UTC_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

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

const CANONICAL_LATIN_SECRET_KEYS = [
  "imei",
  "udid",
  "device_serial",
  "serial_number",
  "iccid",
  "push_token",
  "apns_token",
  "fcm_token",
  "expo_push_token",
  "device_registration_code",
  "six_digit_registration_code",
  "registration_code",
  "registered_mobile_number",
  "mobile_number",
  "contact_number",
  "contact_phone",
  "registration_contact",
  "onboarding_contact",
  "activation_code",
  "activation_token",
  "otp",
  "password",
  "secret",
  "client_secret",
  "api_key",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "auth_token",
  "device_token",
  "authorization",
  "proxy_authorization",
  "cookie",
  "private_key",
  "phone",
  "phone_number",
  "mobile",
  "national_id",
  "address",
  "address_name",
  "address_text",
  "normalized_address",
  "normalized_address_text",
  "pickup_address",
  "dropoff_address",
  "street_address",
  "formatted_address",
  "origin_address",
  "destination_address",
  "reverse_geocoded_address",
  "plate_no",
  "plate_number",
  "license_plate",
  "vehicle_plate_no",
  "driver_surname",
  "surname",
  "driver_name",
  "full_name",
  "contact_name",
  "emergency_contact_name",
  "profile_name",
  "profile_surname",
  "emergency_name",
  "profile_phone",
  "profile_email",
  "emergency_phone",
  "account_name",
  "account_holder_name",
  "guide_name",
  "guide_phone",
  "roster_passengers",
  "claimant_name",
  "case_handler",
  "plan_pickup_address",
  "plan_dropoff_address",
  "pickup_summary",
  "dropoff_summary",
  "meeting_point",
  "via_stops",
  "signage",
  "itinerary_link",
  "claim_number",
  "claim_reference",
  "policy_number",
  "passenger_name",
  "passenger_phone",
  "passenger_mobile",
  "passenger_email",
  "passenger_address",
  "caller_name",
  "caller_phone",
  "booker_name",
  "booker_phone",
  "customer_name",
  "customer_phone",
  "rider_name",
  "rider_phone",
  "route_summary",
  "encoded_polyline",
  "route_polyline",
  "overview_polyline",
  "active_driver_names",
  "active_driver_name",
  "driver_names",
  "driver_display_name",
] as const;

const CANONICAL_LATIN_INLINE_ADDRESS_LABELS = [
  "pickup",
  "drop_off",
  "dropoff",
  "planned_stops",
  "claim_case_number",
  "passenger_roster",
  "passenger",
] as const;

const CANONICAL_LATIN_INLINE_UI_LABEL_PATTERNS = [
  "乘客[\\s]*(?:\\/|／)[\\s]*passenger",
  "上車[\\s]*(?:\\/|／)[\\s]*pickup",
  "下車[\\s]*(?:\\/|／)[\\s]*drop[\\s-]*off",
  "pickup[\\s-]+contact[\\s-]+name",
  "pickup[\\s-]+contact[\\s-]+phone",
  "itinerary[\\s-]+link",
  "passenger[\\s-]+roster",
  "tour[\\s-]+leader[\\s]*(?:\\/|／)[\\s]*guide[\\s-]+contact",
  "tour[\\s-]+leader[\\s-]+guide[\\s-]+contact",
  "tour[\\s-]+leader[\\s]*(?:\\/|／)[\\s]*guide[\\s-]+phone",
  "tour[\\s-]+leader[\\s-]+guide[\\s-]+phone",
  "planned[\\s-]+stops[\\s]*\\([\\s]*not[\\s]+the[\\s]+navigation[\\s]+route[\\s]*\\)",
  "greeting[\\s-]+sign[\\s-]+text",
  "replacement[\\s-]+vehicle[\\s-]+user",
  "case[\\s-]+contact",
  "surname[\\s]*\\([\\s]*self[\\s-]+reported[\\s]*\\)",
  "six[\\s-]+digit[\\s-]+registration[\\s-]+code",
] as const;

const CANONICAL_LATIN_EXTRA_STRUCTURAL_KEYS = [
  "email",
  "lat",
  "lng",
  "lon",
  "latitude",
  "longitude",
  "coordinate",
  "coordinates",
  "gps_track",
  "raw_trajectory",
  "waypoints",
  "route_history",
  "vehicle_plate_number",
  "vehicle_license_plate",
  "current_vehicle_plate_no",
  "final_plate_no",
  "requested_plate_no",
  "canonical_plate_no",
  "normalized_plate_no",
  "raw_plate",
] as const;

const CANONICAL_CJK_SENSITIVE_SECRET_LABELS = [
  "六位數註冊代碼",
  "六位数注册代码",
  "六位數註冊碼",
  "六位数注册码",
  "裝置註冊代碼",
  "装置注册代码",
  "裝置註冊碼",
  "装置注册码",
  "註冊代碼",
  "注册代码",
  "註冊碼",
  "注册码",
  "啟用碼",
  "启用码",
  "驗證碼",
  "验证码",
  "一次性密碼",
  "登入密碼",
  "密碼",
  "密码",
  "存取權杖",
  "重新整理權杖",
  "推播權杖",
  "推送權杖",
  "推送令牌",
  "裝置權杖",
  "設備權杖",
  "權杖",
  "权杖",
  "令牌",
  "裝置識別碼",
  "装置识别码",
  "裝置序號",
  "設備序號",
  "设备序号",
  "序號",
  "序号",
  "手機號碼",
  "手机号码",
  "登記手機號碼",
  "登记手机号码",
  "登記手機號",
  "登记手机号",
  "行動電話號碼",
  "手機號",
  "手机号",
  "行動電話",
  "聯絡電話",
  "联系电话",
  "電話號碼",
  "电话号码",
  "身分證字號",
  "身分證號",
  "身份证号",
  "電子郵件",
  "电子邮件",
  "電子信箱",
  "电子信箱",
  "信箱",
  "邮箱",
  "私鑰",
  "私钥",
  "密鑰",
  "密钥",
  "金鑰",
  "金钥",
  "授權標頭",
  "授权标头",
  "地址",
  "上車地址",
  "下車地址",
  "接客地址",
  "目的地地址",
  "反查地址",
  "反向地理編碼地址",
  "車牌號碼",
  "車牌號",
  "車牌",
  "车牌号",
  "车牌",
  "司機姓名",
  "司机姓名",
  "緊急聯絡人姓名",
  "紧急联系人姓名",
  "接車聯絡人姓名",
  "接车联络人姓名",
  "接車聯絡電話",
  "接车联络电话",
  "旅客名單",
  "旅客名单",
  "領隊／導遊聯絡人",
  "領隊/導遊聯絡人",
  "領隊導遊聯絡人",
  "领队／导游联络人",
  "领队/导游联络人",
  "領隊／導遊電話",
  "領隊/導遊電話",
  "领队／导游电话",
  "领队/导游电话",
  "舉牌文字",
  "举牌文字",
  "行程連結",
  "行程链接",
  "代步使用人",
  "案件聯絡人",
  "案件联络人",
  "帳戶戶名",
  "戶名",
  "户名",
  "姓氏（自行提供）",
  "姓氏(自行提供)",
  "姓氏",
  "上車地點",
  "上车地点",
  "下車地點",
  "下车地点",
  "上車點",
  "上车点",
  "下車點",
  "下车点",
  "集合地點",
  "集合地点",
  "規劃停靠點（非導航路線）",
  "規劃停靠點(非導航路線)",
  "規劃停靠點",
  "规划停靠点（非导航路线）",
  "规划停靠点(非导航路线)",
  "规划停靠点",
  "理賠案件編號",
  "理赔案件编号",
  "理賠編號",
  "理赔编号",
  "理賠參考號",
  "理赔参考号",
  "保單號碼",
  "保单号码",
  "保單編號",
  "保单编号",
  "聯絡人姓名",
  "联络人姓名",
  "聯絡人電話",
  "联络人电话",
  "姓名",
  "乘客姓名",
  "乘客電話",
  "乘客电话",
  "乘客手機",
  "乘客手机",
  "旅客姓名",
  "旅客電話",
  "旅客电话",
  "訂車人姓名",
  "订车人姓名",
  "訂車人電話",
  "订车人电话",
  "來電號碼",
  "来电号码",
] as const;

const CANONICAL_CJK_SENSITIVE_LOCATION_LABELS = [
  "緯度",
  "經度",
  "纬度",
  "经度",
  "座標",
  "坐标",
  "定位座標",
  "定位坐标",
  "軌跡",
  "轨迹",
] as const;

const FORBIDDEN_SENSITIVE_KEY_NAMES = new Set<string>([
  ...CANONICAL_LATIN_SECRET_KEYS,
  ...CANONICAL_LATIN_EXTRA_STRUCTURAL_KEYS,
  ...CANONICAL_CJK_SENSITIVE_SECRET_LABELS,
  ...CANONICAL_CJK_SENSITIVE_LOCATION_LABELS,
]);

const BUILD_METADATA_NAME_PARENT_KEYS = new Set<string>([
  "project",
  "embedded_expo_config",
  "provisioning_profile",
  "application",
  "manifest",
]);

function isBuildMetadataNameContext(
  parentNormalizedKey: string | null,
  containerObj: Record<string, unknown>,
): boolean {
  for (const personHint of [
    "driverId",
    "driver_id",
    "driverSurname",
    "driver_surname",
    "emergencyContact",
    "emergency_contact",
    "bankAccount",
    "bank_account",
    "deviceBindings",
    "device_bindings",
    "phone",
    "email",
    "relationship",
  ] as const) {
    if (personHint in containerObj) {
      return false;
    }
  }
  if (
    parentNormalizedKey !== null &&
    BUILD_METADATA_NAME_PARENT_KEYS.has(parentNormalizedKey)
  ) {
    return true;
  }
  return (
    parentNormalizedKey === null &&
    ("slug" in containerObj ||
      "ownerAccount" in containerObj ||
      "eas_project_id" in containerObj ||
      "device_identifiers_recorded" in containerObj)
  );
}

const NON_PERSON_DISPLAY_NAME_PARENT_KEYS = new Set<string>([
  ...BUILD_METADATA_NAME_PARENT_KEYS,
  "platform",
  "platforms",
  "source_platform",
  "platform_code",
  "platform_presence",
  "connected_platforms",
  "platform_registry",
  "channel",
  "channels",
  "provider",
  "service",
  "fleet",
  "partner",
  "agency",
  "tenant",
  "organization",
  "company",
  "app",
  "build",
  "vehicle",
  "service_bucket",
  "runtime_profile",
  "capability",
]);

const PERSON_DISPLAY_NAME_SIBLING_KEYS = [
  "driverId",
  "driver_id",
  "driverSurname",
  "driver_surname",
  "passengerId",
  "passenger_id",
  "userId",
  "user_id",
  "registrationMaskedDisplay",
  "registration_masked_display",
  "credentialVersion",
  "credential_version",
  "registrationStatus",
  "registration_status",
  "emergencyContact",
  "emergency_contact",
  "bankAccount",
  "bank_account",
  "deviceBindings",
  "device_bindings",
  "phone",
  "email",
  "relationship",
  "nationalId",
  "national_id",
  "licenseNumber",
  "license_number",
] as const;

const NON_PERSON_DISPLAY_NAME_SIBLING_KEYS = [
  "platformCode",
  "platform_code",
  "sourcePlatform",
  "source_platform",
  "platformId",
  "platform_id",
  "channelCode",
  "channel_code",
  "providerCode",
  "provider_code",
  "agencyId",
  "agency_id",
  "fleetId",
  "fleet_id",
  "partnerId",
  "partner_id",
  "tenantId",
  "tenant_id",
  "runtimeProfileCode",
  "runtime_profile_code",
  "slug",
  "ownerAccount",
  "eas_project_id",
  "device_identifiers_recorded",
  "bundleIdentifier",
  "bundle_identifier",
  "packageName",
  "package_name",
  "appId",
  "app_id",
] as const;

function isNonPersonDisplayNameContext(
  parentNormalizedKey: string | null,
  containerObj: Record<string, unknown>,
): boolean {
  if (PERSON_DISPLAY_NAME_SIBLING_KEYS.some((hint) => hint in containerObj)) {
    return false;
  }
  if (
    parentNormalizedKey !== null &&
    NON_PERSON_DISPLAY_NAME_PARENT_KEYS.has(parentNormalizedKey)
  ) {
    return true;
  }
  return NON_PERSON_DISPLAY_NAME_SIBLING_KEYS.some(
    (hint) => hint in containerObj,
  );
}

const INLINE_STRING_ONLY_ADDRESS_KEYS = new Set<string>([
  "pickup",
  "dropoff",
  "drop_off",
  "passenger",
  "乘客",
]);

const LOCATION_RAW_TEXT_PARENT_KEYS = new Set<string>([
  "pickup",
  "dropoff",
  "drop_off",
  "origin",
  "destination",
  "location",
  "pickup_location",
  "dropoff_location",
  "drop_off_location",
  "place",
  "address",
  "stop",
  "stops",
  "waypoint",
  "waypoints",
  "route_stops",
  "selected_stops",
]);

const LOCATION_RAW_TEXT_SIBLING_KEYS = [
  "address",
  "selectedCandidateId",
  "selected_candidate_id",
  "entranceId",
  "entrance_id",
  "resolutionVersion",
  "resolution_version",
  "formattedAddress",
  "formatted_address",
  "normalizedAddress",
  "normalized_address",
  "placeId",
  "place_id",
  "lat",
  "lng",
  "lon",
  "latitude",
  "longitude",
] as const;

function isLocationRawTextContext(
  parentNormalizedKey: string | null,
  containerObj: Record<string, unknown>,
): boolean {
  if (
    parentNormalizedKey !== null &&
    LOCATION_RAW_TEXT_PARENT_KEYS.has(parentNormalizedKey)
  ) {
    return true;
  }
  return LOCATION_RAW_TEXT_SIBLING_KEYS.some((hint) => hint in containerObj);
}

const EMPTY_OR_DASH_LABEL_REGEX = /^(?:|—|–|-|--|−)$/;

function isEmptyOrDashLabel(value: unknown): boolean {
  if (value === null || value === undefined || isAllowedRedactedValue(value)) {
    return true;
  }
  return (
    typeof value === "string" && EMPTY_OR_DASH_LABEL_REGEX.test(value.trim())
  );
}

const DRIVER_ID_FALLBACK_TOKEN_REGEX =
  /^(?:(?:TEST|E2E|SYNTH)[-_])?(?:DRIVER|DRV)[-_][A-Za-z0-9_-]+$/i;
const VEHICLE_ID_FALLBACK_TOKEN_REGEX =
  /^(?:(?:TEST|E2E|SYNTH)[-_])?(?:VEH|VEHICLE)[-_][A-Za-z0-9_-]+$/i;

function readStringFieldsFromObjectAndIncident(
  containerObj: Record<string, unknown>,
  keys: readonly string[],
): string[] {
  const out = new Set<string>();
  const targets: Record<string, unknown>[] = [containerObj];
  if (isRecord(containerObj.incident)) {
    targets.push(containerObj.incident);
  }
  if (isRecord(containerObj.event)) {
    targets.push(containerObj.event);
  }
  for (const target of targets) {
    for (const key of keys) {
      const val = target[key];
      if (typeof val === "string" && val.trim() !== "") {
        out.add(val.trim());
      }
    }
  }
  return Array.from(out);
}

function isAllowedSosDriverLabelValue(
  value: unknown,
  containerObj: Record<string, unknown>,
): boolean {
  if (isEmptyOrDashLabel(value)) {
    return true;
  }
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  const explicitIds = readStringFieldsFromObjectAndIncident(containerObj, [
    "relatedDriverId",
    "related_driver_id",
    "driverId",
    "driver_id",
  ]);
  // reportedBy is rendered as a display label by the SOS recipient. It is
  // not an independent driver identifier and cannot authorize its own value.
  if (explicitIds.length > 0) {
    return explicitIds.includes(trimmed);
  }
  return (
    UUID_EXACT_REGEX.test(trimmed) ||
    DRIVER_ID_FALLBACK_TOKEN_REGEX.test(trimmed)
  );
}

function isAllowedSosPlateLabelValue(
  value: unknown,
  containerObj: Record<string, unknown>,
): boolean {
  if (isEmptyOrDashLabel(value)) {
    return true;
  }
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  const explicitIds = readStringFieldsFromObjectAndIncident(containerObj, [
    "relatedVehicleId",
    "related_vehicle_id",
    "vehicleId",
    "vehicle_id",
  ]);
  if (explicitIds.length > 0) {
    return explicitIds.includes(trimmed);
  }
  return (
    UUID_EXACT_REGEX.test(trimmed) ||
    VEHICLE_ID_FALLBACK_TOKEN_REGEX.test(trimmed)
  );
}

const PERMISSION_LOCATION_PARENT_KEYS = new Set<string>([
  "permissions",
  "permissions_detail",
  "permission",
  "permission_state",
  "os_permission_state",
]);

const PERMISSION_LOCATION_SIBLING_KEYS = [
  "camera",
  "notifications",
  "denied_observed",
  "regranted_observed",
  "deniedObserved",
  "regrantedObserved",
] as const;

const INCIDENT_LOCATION_PARENT_KEYS = new Set<string>([
  "incident",
  "incidents",
]);

const INCIDENT_LOCATION_SIBLING_KEYS = [
  "incidentId",
  "incident_id",
  "relatedDriverId",
  "related_driver_id",
  "relatedVehicleId",
  "related_vehicle_id",
  "relatedOrderId",
  "related_order_id",
  "reportedBy",
  "reported_by",
  "assignedTo",
  "assigned_to",
  "matchingSuppression",
  "matching_suppression",
  "resolutionNote",
  "resolution_note",
  "serviceRecoveryActions",
  "service_recovery_actions",
  "eventNo",
  "event_no",
  "sosEventId",
  "sos_event_id",
  "driverLabel",
  "driver_label",
  "plateLabel",
  "plate_label",
  "locationLabel",
  "location_label",
] as const;

function isSosRecipientIncidentLocationContext(
  parentNormalizedKey: string | null,
  containerObj: Record<string, unknown>,
  value: unknown,
): boolean {
  if (typeof value !== "string") {
    return false;
  }
  if (
    parentNormalizedKey !== null &&
    PERMISSION_LOCATION_PARENT_KEYS.has(parentNormalizedKey)
  ) {
    return false;
  }
  if (PERMISSION_LOCATION_SIBLING_KEYS.some((hint) => hint in containerObj)) {
    return false;
  }
  if (
    parentNormalizedKey !== null &&
    INCIDENT_LOCATION_PARENT_KEYS.has(parentNormalizedKey)
  ) {
    return true;
  }
  return INCIDENT_LOCATION_SIBLING_KEYS.some((hint) => hint in containerObj);
}

const PERMISSION_LOCATION_STATE_VALUES = new Set<string>([
  "granted",
  "denied",
  "always",
  "when_in_use",
  "while_using",
  "while_in_use",
  "always_allow",
  "allow_once",
  "allow_while_using_app",
  "allow_all_the_time",
  "never",
  "foreground",
  "background",
  "authorized",
  "restricted",
  "prompt",
  "undetermined",
  "not_determined",
  "regranted",
  "denied_then_granted",
  "denied_then_regranted",
  "always_location_granted",
  "location_granted",
  "location_denied",
  "permission_granted",
  "permission_denied",
  "allowed",
  "blocked",
  "limited",
  "precise",
  "approximate",
  "ask_every_time",
  "only_this_time",
  "ok",
  "confirmed",
  "enabled",
  "disabled",
  "已授權",
  "已授权",
  "已允許",
  "已允许",
  "允許",
  "允许",
  "授權",
  "授权",
  "拒絕",
  "拒绝",
  "未授權",
  "未授权",
  "僅使用期間",
  "仅使用期间",
  "永遠允許",
  "永远允许",
  "始終允許",
  "始终允许",
  "拒絕後重新允許",
  "拒绝后重新允许",
  "已重新授權",
  "已重新授权",
]);

function isPermissionLocationStateValue(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return PERMISSION_LOCATION_STATE_VALUES.has(normalized);
}

const KV_PAIR_SOS_DRIVER_KEYS = new Set<string>([
  "driver",
  "driver_label",
  "駕駛",
  "駕駛人",
  "驾驶",
  "驾驶人",
  "司機",
  "司机",
  "駕駛姓名",
  "司機姓名",
  "司机姓名",
  "reported_by",
  "回報來源",
  "回报来源",
]);

const KV_PAIR_SOS_PLATE_KEYS = new Set<string>([
  "plate",
  "plate_label",
  "車牌",
  "车牌",
  "車牌號碼",
  "車牌號",
  "车牌号",
  "license_plate",
  "plate_number",
  "plate_no",
]);

const KV_PAIR_SOS_LOCATION_KEYS = new Set<string>(["location", "位置"]);

function classifyKvPairSensitiveValues(
  node: Record<string, unknown>,
  parentContext: Record<string, unknown> | null,
): Map<string, string> {
  const hits = new Map<string, string>();
  const rawLabel =
    node.k !== null && node.k !== undefined ? node.k : node.label;
  if (typeof rawLabel !== "string") {
    return hits;
  }
  const kNorm = normalizeSensitiveKeyName(rawLabel);
  const ctxObj = parentContext ?? node;
  for (const valueKey of ["v", "value"] as const) {
    if (!(valueKey in node)) {
      continue;
    }
    const val = node[valueKey];
    if (val === null || val === undefined || isAllowedRedactedValue(val)) {
      continue;
    }
    if (KV_PAIR_SOS_DRIVER_KEYS.has(kNorm)) {
      if (!isAllowedSosDriverLabelValue(val, ctxObj)) {
        hits.set(valueKey, "forbidden_key:sos_driver_label");
      }
      continue;
    }
    if (KV_PAIR_SOS_PLATE_KEYS.has(kNorm)) {
      if (!isAllowedSosPlateLabelValue(val, ctxObj)) {
        hits.set(valueKey, "forbidden_key:sos_plate_label");
      }
      continue;
    }
    if (kNorm === "location_label") {
      if (!isEmptyOrDashLabel(val)) {
        hits.set(valueKey, "forbidden_key:sos_location_label");
      }
      continue;
    }
    if (KV_PAIR_SOS_LOCATION_KEYS.has(kNorm)) {
      if (!isEmptyOrDashLabel(val) && !isPermissionLocationStateValue(val)) {
        hits.set(valueKey, "forbidden_key:sos_location_label");
      }
      continue;
    }
    if (isForbiddenSensitiveKeyInContext(kNorm, null, node, val)) {
      hits.set(valueKey, `forbidden_key:${kNorm}`);
    }
  }
  return hits;
}

function isForbiddenSensitiveKeyInContext(
  normalizedKey: string,
  parentNormalizedKey: string | null,
  containerObj: Record<string, unknown>,
  value?: unknown,
): boolean {
  if (FORBIDDEN_SENSITIVE_KEY_NAMES.has(normalizedKey)) {
    return true;
  }
  if (INLINE_STRING_ONLY_ADDRESS_KEYS.has(normalizedKey)) {
    return typeof value === "string";
  }
  if (normalizedKey === "raw_text") {
    return isLocationRawTextContext(parentNormalizedKey, containerObj);
  }
  if (normalizedKey === "name") {
    return !isBuildMetadataNameContext(parentNormalizedKey, containerObj);
  }
  if (normalizedKey === "display_name") {
    return !isNonPersonDisplayNameContext(parentNormalizedKey, containerObj);
  }
  if (
    normalizedKey === "driver_label" ||
    normalizedKey === "reported_by" ||
    normalizedKey === "回報來源" ||
    normalizedKey === "回报来源"
  ) {
    return !isAllowedSosDriverLabelValue(value, containerObj);
  }
  if (normalizedKey === "plate_label") {
    return !isAllowedSosPlateLabelValue(value, containerObj);
  }
  if (normalizedKey === "location_label") {
    return !isEmptyOrDashLabel(value);
  }
  if (normalizedKey === "location") {
    return (
      isSosRecipientIncidentLocationContext(
        parentNormalizedKey,
        containerObj,
        value,
      ) && !isEmptyOrDashLabel(value)
    );
  }
  return false;
}

function snakeToCamelKey(snake: string): string {
  return snake.replace(/_([a-z0-9])/g, (_m, ch: string) => ch.toUpperCase());
}

const SENSITIVE_INLINE_KEY_PATTERN = Array.from(
  new Set([
    ...[
      ...CANONICAL_LATIN_SECRET_KEYS,
      ...CANONICAL_LATIN_INLINE_ADDRESS_LABELS,
      "name",
    ].flatMap((key) =>
      key.includes("_")
        ? [key, snakeToCamelKey(key), key.replace(/_/g, "[\\s-]+")]
        : [key, snakeToCamelKey(key)],
    ),
    ...CANONICAL_LATIN_INLINE_UI_LABEL_PATTERNS,
  ]),
)
  .sort((a, b) => b.length - a.length)
  .join("|");

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CJK_SENSITIVE_LABEL_PATTERN = Array.from(
  new Set(CANONICAL_CJK_SENSITIVE_SECRET_LABELS),
)
  .sort((a, b) => b.length - a.length)
  .map(escapeRegexLiteral)
  .join("|");

const CANONICAL_CJK_DELIMITER_ONLY_SENSITIVE_LABELS = [
  "乘客",
  "乘車人",
  "乘车人",
  "旅客",
  "訂車人",
  "订车人",
  "上車",
  "上车",
  "下車",
  "下车",
] as const;

const CJK_DELIMITER_ONLY_LABEL_PATTERN = Array.from(
  new Set(CANONICAL_CJK_DELIMITER_ONLY_SENSITIVE_LABELS),
)
  .sort((a, b) => b.length - a.length)
  .map(escapeRegexLiteral)
  .join("|");

const FORBIDDEN_RAW_URL_REGEX =
  /https?:\/\/[^\s"'<>，。；：、！？）】」』》〉]+/i;
const FORBIDDEN_RAW_URL_GLOBAL_REGEX =
  /https?:\/\/[^\s"'<>，。；：、！？）】」』》〉]+/gi;
const FORBIDDEN_NAVIGATION_URI_REGEX =
  /(?:google\.navigation:|(?:comgooglemaps|comgooglemaps-x-callback|maps|applemaps|waze):\/\/|geo:-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?)[^\s"'<>()[\]{}，。；：、！？）】」』》〉]*/i;
const FORBIDDEN_NAVIGATION_URI_GLOBAL_REGEX =
  /(?:google\.navigation:|(?:comgooglemaps|comgooglemaps-x-callback|maps|applemaps|waze):\/\/|geo:-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?)[^\s"'<>()[\]{}，。；：、！？）】」』》〉]*/gi;
const FORBIDDEN_NAV_QUERY_COORD_REGEX =
  /(\b(?:daddr|saddr|destination|origin|ll|center|q)\s*=\s*)(-?(?:[1-8]?\d(?:\.\d+)?|90(?:\.0+)?)\s*(?:,|%2[cC])\s*-?(?:1[0-7]\d(?:\.\d+)?|[1-9]?\d(?:\.\d+)?|180(?:\.0+)?))(?=$|[^\w.]|\.(?!\d))/i;
const FORBIDDEN_NAV_QUERY_COORD_GLOBAL_REGEX =
  /(\b(?:daddr|saddr|destination|origin|ll|center|q)\s*=\s*)(-?(?:[1-8]?\d(?:\.\d+)?|90(?:\.0+)?)\s*(?:,|%2[cC])\s*-?(?:1[0-7]\d(?:\.\d+)?|[1-9]?\d(?:\.\d+)?|180(?:\.0+)?))(?=$|[^\w.]|\.(?!\d))/gi;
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
const SECRET_QUOTED_OPEN = "\\\\?[\"'“‘「『]";
const SECRET_QUOTED_CLOSE = "\\\\?[\"'”’」』]";
const SECRET_REDACTED_LITERAL = "\\[REDACTED(?:_[A-Z0-9_]+)?\\]";
const INLINE_HSPACE_CLASS = "[ \\t\\u00a0\\u3000]";
const MULTI_VALUE_LIST_LABEL_REGEX =
  /(?:旅客名單|旅客名单|規劃停靠點|规划停靠点|\b(?:passenger[\s_-]*roster|roster[\s_-]*passengers|passengers|planned[\s_-]*stops|via[\s_-]*stops|active[\s_-]*driver[\s_-]*names|driver[\s_-]*names)\b)/i;
const LABELED_SECRET_KEY_BRANCH = `(?:(?:${SECRET_QUOTED_OPEN})?(?<![A-Za-z0-9_])(?:${SENSITIVE_INLINE_KEY_PATTERN})(?![A-Za-z0-9_])(?:${SECRET_QUOTED_CLOSE})?|(?:${SECRET_QUOTED_OPEN})?(?:${CJK_SENSITIVE_LABEL_PATTERN}|${CJK_DELIMITER_ONLY_LABEL_PATTERN})(?:${SECRET_QUOTED_CLOSE})?)`;
const NUMERIC_CODE_DIGIT_SEQ_PATTERN =
  "\\d(?:(?:[ \\t\\u00a0\\u3000-]|(?:\\r?\\n|\\\\r\\\\n|\\\\r|\\\\n)[ \\t\\u00a0\\u3000]*)?\\d){3,11}(?!\\d)";
const CJK_NEGATIVE_VALUE_GUARD =
  "(?!已(?:遮罩|隱藏|移除|清除|去識別|脫敏|保護|加密)|未(?:記錄|紀錄|保存|留存|顯示|輸出|暴露|包含)|不(?:記錄|紀錄|保存|留存|顯示|包含)|無(?:記錄|紀錄|外洩|洩漏)|(?:redacted|masked|omitted|hidden|not\\s+(?:recorded|logged|stored|saved|exposed))\\b)";
const SPACE_SEP_CJK_SECRET_PREFIX_BRANCH = `(?:(?:${SECRET_QUOTED_OPEN})?(?:${CJK_SENSITIVE_LABEL_PATTERN})(?:${SECRET_QUOTED_CLOSE})?(?:${INLINE_HSPACE_CLASS}*(?:為|为|是(?!否))(?:${INLINE_HSPACE_CLASS}*[:=：＝])?${INLINE_HSPACE_CLASS}*(?:\\r?\\n${INLINE_HSPACE_CLASS}*)?|${INLINE_HSPACE_CLASS}+)${CJK_NEGATIVE_VALUE_GUARD}|(?:${SECRET_QUOTED_OPEN})?(?:${CJK_DELIMITER_ONLY_LABEL_PATTERN})(?:${SECRET_QUOTED_CLOSE})?${INLINE_HSPACE_CLASS}*(?:為|为|是(?!否))(?:${INLINE_HSPACE_CLASS}*[:=：＝])?${INLINE_HSPACE_CLASS}*(?:\\r?\\n${INLINE_HSPACE_CLASS}*)?${CJK_NEGATIVE_VALUE_GUARD}|(?:${SECRET_QUOTED_OPEN})?(?:${CJK_SENSITIVE_LABEL_PATTERN}|${CJK_DELIMITER_ONLY_LABEL_PATTERN})(?:${SECRET_QUOTED_CLOSE})?(?=[“‘「『])|(?:${CJK_SENSITIVE_LABEL_PATTERN}|${CJK_DELIMITER_ONLY_LABEL_PATTERN})(?=\\\\?"[^\\s"\\r\\n][^"\\r\\n]{0,64}\\\\?"|\\\\?'[^\\s'\\r\\n][^'\\r\\n]{0,64}\\\\?')|(?:${SECRET_QUOTED_OPEN})?(?:${CJK_SENSITIVE_LABEL_PATTERN})(?:${SECRET_QUOTED_CLOSE})?(?=${NUMERIC_CODE_DIGIT_SEQ_PATTERN}))`;
const SPACE_SEP_LATIN_CODE_PREFIX_BRANCH = `(?<![A-Za-z0-9_])(?:(?:six[\\s-]+digit[\\s-]+)?registration[\\s-]+code|verification[\\s-]+code|activation[\\s-]+code|otp[\\s-]+code|passcode|pin[\\s-]+code)(?:${INLINE_HSPACE_CLASS}+(?:is|was|equals)(?:${INLINE_HSPACE_CLASS}*[:=：＝]${INLINE_HSPACE_CLASS}*(?:\\r?\\n${INLINE_HSPACE_CLASS}*)?|${INLINE_HSPACE_CLASS}*\\r?\\n${INLINE_HSPACE_CLASS}*|${INLINE_HSPACE_CLASS}+)|${INLINE_HSPACE_CLASS}+)(?=(?:${SECRET_QUOTED_OPEN})?(?:${NUMERIC_CODE_DIGIT_SEQ_PATTERN}|${SECRET_REDACTED_LITERAL})|${SECRET_QUOTED_OPEN}[^\\r\\n"'”’」』]{1,32})`;
const SPACE_SEP_LATIN_UI_LABELS = [
  "passenger[\\s-]+roster",
  "roster[\\s-]+passengers",
  "planned[\\s-]+stops(?:[\\s]*\\([\\s]*not[\\s]+the[\\s]+navigation[\\s]+route[\\s]*\\))?",
  "via[\\s-]+stops",
  "pickup[\\s-]+contact[\\s-]+name",
  "pickup[\\s-]+contact[\\s-]+phone",
  "itinerary[\\s-]+link",
  "tour[\\s-]+leader[\\s]*(?:\\/|／)[\\s]*guide[\\s-]+contact",
  "tour[\\s-]+leader[\\s-]+guide[\\s-]+contact",
  "tour[\\s-]+leader[\\s]*(?:\\/|／)[\\s]*guide[\\s-]+phone",
  "tour[\\s-]+leader[\\s-]+guide[\\s-]+phone",
  "greeting[\\s-]+sign[\\s-]+text",
  "replacement[\\s-]+vehicle[\\s-]+user",
  "case[\\s-]+contact",
  "surname[\\s]*\\([\\s]*self[\\s-]+reported[\\s]*\\)",
  "claim[\\s-]+case[\\s-]+number",
  "registered[\\s-]+mobile[\\s-]+number",
  "driver[\\s-]+surname",
  "driver[\\s-]+name",
  "contact[\\s-]+name",
  "contact[\\s-]+phone",
  "meeting[\\s-]+point",
  "pickup[\\s-]+address",
  "dropoff[\\s-]+address",
  "plate[\\s-]+number",
  "license[\\s-]+plate",
  "vehicle[\\s-]+plate[\\s-]+no",
  "national[\\s-]+id",
  "route[\\s-]+summary",
  "encoded[\\s-]+polyline",
  "active[\\s-]+driver[\\s-]+names",
  "driver[\\s-]+names",
  "driver[\\s-]+display[\\s-]+name",
].join("|");
const SPACE_SEP_LATIN_UI_LABEL_PREFIX_BRANCH = `(?<![A-Za-z0-9_])(?:${SECRET_QUOTED_OPEN})?(?:${SPACE_SEP_LATIN_UI_LABELS})(?:${SECRET_QUOTED_CLOSE})?(?![A-Za-z0-9_])(?:${INLINE_HSPACE_CLASS}+(?:is|was|are|were)(?:${INLINE_HSPACE_CLASS}*[:=：＝]${INLINE_HSPACE_CLASS}*(?:\\r?\\n${INLINE_HSPACE_CLASS}*)?|${INLINE_HSPACE_CLASS}*\\r?\\n${INLINE_HSPACE_CLASS}*|${INLINE_HSPACE_CLASS}+)|${INLINE_HSPACE_CLASS}+)(?!(?:is|are|was|were|has|have|had|not|no|none|empty|redacted|masked|omitted|hidden|verified|confirmed|displayed|shown|checked|cleared|removed|untouched|protected|encrypted|and|or|to|from|in|on|at|for|with|only|observed|input|completed|recorded|logged|stored|saved|exposed)\\b|已(?:遮罩|隱藏|移除|清除|去識別|脫敏|保護|加密)|未(?:記錄|紀錄|保存|留存|顯示|輸出|暴露|包含)|不(?:記錄|紀錄|保存|留存|顯示|包含)|無(?:記錄|紀錄|外洩|洩漏))`;
const QUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX = new RegExp(
  `${LABELED_SECRET_KEY_BRANCH}${INLINE_HSPACE_CLASS}*[:=：＝]${INLINE_HSPACE_CLASS}*(?:\\r?\\n${INLINE_HSPACE_CLASS}*)?|${SPACE_SEP_CJK_SECRET_PREFIX_BRANCH}|${SPACE_SEP_LATIN_CODE_PREFIX_BRANCH}|${SPACE_SEP_LATIN_UI_LABEL_PREFIX_BRANCH}`,
  "gi",
);
const UNQUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX = new RegExp(
  `${LABELED_SECRET_KEY_BRANCH}${INLINE_HSPACE_CLASS}*[:=：＝]${INLINE_HSPACE_CLASS}*(?:\\r?\\n${INLINE_HSPACE_CLASS}*)?|(?:^|(?<=\\r?\\n))${INLINE_HSPACE_CLASS}*${LABELED_SECRET_KEY_BRANCH}${INLINE_HSPACE_CLASS}*\\r?\\n${INLINE_HSPACE_CLASS}*|${SPACE_SEP_CJK_SECRET_PREFIX_BRANCH}|${SPACE_SEP_LATIN_CODE_PREFIX_BRANCH}|${SPACE_SEP_LATIN_UI_LABEL_PREFIX_BRANCH}`,
  "gi",
);
const NEXT_LABELED_FIELD_AFTER_WS_REGEX = new RegExp(
  `^\\s+(?:${SECRET_QUOTED_OPEN})?(?:(?:${SENSITIVE_INLINE_KEY_PATTERN})|(?:${CJK_SENSITIVE_LABEL_PATTERN}|${CJK_DELIMITER_ONLY_LABEL_PATTERN})|[A-Za-z_][A-Za-z0-9_.-]{1,30}|[\\u4e00-\\u9fff]{2,12})(?:${SECRET_QUOTED_CLOSE})?\\s*[:=：＝]`,
  "i",
);
const NUMERIC_CODE_PREFIX_REGEX =
  /(?:registration[\s-]+code|verification[\s-]+code|activation[\s-]+code|otp[\s-]+code|passcode|pin[\s-]+code|註冊碼|注册码|註冊代碼|注册代码|驗證碼|验证码)/i;
const NEXT_SPACE_SEP_SENSITIVE_LABEL_AFTER_WS_REGEX = new RegExp(
  `^${INLINE_HSPACE_CLASS}+(?:${SPACE_SEP_CJK_SECRET_PREFIX_BRANCH}|${SPACE_SEP_LATIN_CODE_PREFIX_BRANCH}|${SPACE_SEP_LATIN_UI_LABEL_PREFIX_BRANCH})`,
  "i",
);
const SAFE_TRAILING_PROSE_AFTER_REDACTED_REGEX =
  /^[ \t\u00a0\u3000]+(?:(?:is|are|was|were|and|or|with|verified|confirmed|displayed|shown|checked|cleared|removed|untouched|protected|encrypted|redacted|masked|omitted|hidden|completed|recorded|logged|stored|saved|observed)\b|已(?:遮罩|隱藏|移除|清除|去識別|脫敏|保護|加密|確認|驗證)|未(?:記錄|紀錄|保存|留存|顯示|輸出|暴露|包含)|不(?:記錄|紀錄|保存|留存|顯示|包含)|無(?:記錄|紀錄|外洩|洩漏))/i;
const ALREADY_REDACTED_MULTI_VALUE_REGEX =
  /^(?:(?:Bearer|Basic|Token|ApiKey|Api-Key|OAuth)(?:[ \t\u00a0\u3000]|\\t)+)?\[REDACTED(?:_[A-Z0-9_]+)?\](?:(?:(?:[ \t\u00a0\u3000]|\\t)*(?:、|→|->|,|，|;|；)(?:[ \t\u00a0\u3000]|\\t)*(?:(?:\r?\n|\\r\\n|\\r|\\n)(?:[ \t\u00a0\u3000]|\\t)*)?|(?:(?:[ \t\u00a0\u3000]|\\t)*(?:\r?\n|\\r\\n|\\r|\\n)(?:[ \t\u00a0\u3000]|\\t)*)+)\[REDACTED(?:_[A-Z0-9_]+)?\])*$/i;
const ARRAY_ONLY_REDACTED_INNER_REGEX = new RegExp(
  `^\\s*(?:(?:${SECRET_QUOTED_OPEN}${SECRET_REDACTED_LITERAL}${SECRET_QUOTED_CLOSE}|${SECRET_REDACTED_LITERAL}|null|undefined)(?:\\s*(?:,|，|、|;|；)\\s*(?:${SECRET_QUOTED_OPEN}${SECRET_REDACTED_LITERAL}${SECRET_QUOTED_CLOSE}|${SECRET_REDACTED_LITERAL}|null|undefined))*)?\\s*$`,
  "i",
);
const REDACTED_TOKEN_AT_START_REGEX = /^\[REDACTED(?:_[A-Z0-9_]+)?\]/;
const QUOTED_OPEN_TO_CLOSE: ReadonlyArray<readonly [string, string]> = [
  ['\\"', '\\"'],
  ["\\'", "\\'"],
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
];

function matchQuotedOpenToken(
  slice: string,
): { open: string; close: string } | null {
  for (const [open, close] of QUOTED_OPEN_TO_CLOSE) {
    if (slice.startsWith(open)) {
      return { open, close };
    }
  }
  return null;
}

function findClosingQuoteIndex(
  text: string,
  innerStart: number,
  closeToken: string,
  scanLimit: number,
): number {
  const maxStart = scanLimit - closeToken.length;
  for (let idx = innerStart; idx <= maxStart; idx += 1) {
    if (!text.startsWith(closeToken, idx)) {
      continue;
    }
    if (closeToken === '"' || closeToken === "'") {
      let slashCount = 0;
      let j = idx - 1;
      while (j >= innerStart && text[j] === "\\") {
        slashCount += 1;
        j -= 1;
      }
      if (slashCount % 2 === 1) {
        continue;
      }
    }
    const isInnerApostrophe =
      (closeToken === "'" || closeToken === "’") &&
      idx > innerStart &&
      /[A-Za-z0-9]/.test(text[idx - 1]!) &&
      idx + 1 < text.length &&
      /[A-Za-z0-9]/.test(text[idx + 1]!);
    if (isInnerApostrophe) {
      continue;
    }
    return idx;
  }
  return -1;
}

function findBalancedBracketEnd(text: string, openIdx: number): number {
  if (text[openIdx] !== "[") {
    return -1;
  }
  let depth = 0;
  for (let idx = openIdx; idx < text.length; idx += 1) {
    const ch = text[idx]!;
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return idx;
      }
    }
  }
  return -1;
}

function isIndexInsideValidJsonSpan(text: string, index: number): boolean {
  const trimmed = text.trim();
  if (looksLikeStructuredJson(trimmed)) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed) || Array.isArray(parsed)) {
        return true;
      }
    } catch {
      // Fall through to inline JSON span search.
    }
  }
  if (text.includes("{") || text.includes("[")) {
    for (const span of findTopLevelJsonSpans(text)) {
      if (index >= span.start && index < span.end) {
        return true;
      }
    }
  }
  return false;
}

const SYMMETRIC_LABEL_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['\\"', '\\"'],
  ["\\'", "\\'"],
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
];

function shouldSkipSymmetricQuoteClosedLabelMatch(
  text: string,
  matchIndex: number,
  matchText: string,
): boolean {
  if (
    /[:=：＝]$/.test(matchText) ||
    /[ \t\u00a0\u3000\r\n]$/.test(matchText) ||
    /(?:為|为|是)$/.test(matchText)
  ) {
    return false;
  }
  const before = text.slice(0, matchIndex);
  const after = text.slice(matchIndex + matchText.length);
  for (const [openQuote, closeQuote] of SYMMETRIC_LABEL_QUOTE_PAIRS) {
    if (before.endsWith(openQuote) && after.startsWith(closeQuote)) {
      return true;
    }
  }
  return false;
}

const BARE_CJK_PLATE_LABEL_PREFIX_REGEX =
  /^[ \t\u00a0\u3000]*(?:\\?["'“‘「『])?(?:車牌|车牌)(?:\\?["'”’」』])?(?:[ \t\u00a0\u3000]*[:=：＝]|[ \t\u00a0\u3000]*\r?\n|[ \t\u00a0\u3000]+|[ \t\u00a0\u3000]*(?:為|为|是))/;

function shouldSkipBareNameInlineMatch(
  text: string,
  matchIndex: number,
  matchText: string,
): boolean {
  if (
    !/^(?:\\?["'“‘「『])?name(?:\\?["'”’」』])?(?:[ \t\u00a0\u3000]*[:=：＝]|\s*[\r\n])/i.test(
      matchText.trim(),
    )
  ) {
    return false;
  }
  const before = text.slice(0, matchIndex);
  if (
    before.endsWith(".") ||
    /\b(?:app|project|build|provisioning[\s_-]+profile|package|bundle|file|scenario|branch|model|product|service|host|domain|table|field|event|job|task|test|platform|os|manifest|application|scheme|target|module|repo|repository|driver[\s_-]+app|expo[\s_-]+config)[\s_-]+$/i.test(
      before,
    )
  ) {
    return true;
  }
  const trimmedMatch = matchText.trimStart();
  if (
    (trimmedMatch.startsWith('"') || trimmedMatch.startsWith('\\"')) &&
    isIndexInsideValidJsonSpan(text, matchIndex)
  ) {
    return true;
  }
  return false;
}

function findArrayLabeledSecretSpans(
  text: string,
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  UNQUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while (
    (match = UNQUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX.exec(text)) !== null
  ) {
    if (
      shouldSkipBareNameInlineMatch(text, match.index, match[0]) ||
      shouldSkipSymmetricQuoteClosedLabelMatch(text, match.index, match[0])
    ) {
      continue;
    }
    const valStart = match.index + match[0].length;
    if (valStart >= text.length) {
      continue;
    }
    const rest = text.slice(valStart);
    if (!rest.startsWith("[") || REDACTED_TOKEN_AT_START_REGEX.test(rest)) {
      continue;
    }
    const closeBracketIdx = findBalancedBracketEnd(text, valStart);
    const endIdx = closeBracketIdx === -1 ? text.length : closeBracketIdx;
    if (closeBracketIdx === -1) {
      UNQUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX.lastIndex = Math.max(
        UNQUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX.lastIndex,
        text.length,
      );
    }
    const inner = text.slice(valStart + 1, endIdx);
    if (ARRAY_ONLY_REDACTED_INNER_REGEX.test(inner)) {
      continue;
    }
    const spanStart = valStart + 1;
    const prev = spans[spans.length - 1];
    if (!prev || spanStart >= prev.end) {
      spans.push({ start: spanStart, end: endIdx });
    }
  }
  return spans;
}

function findQuotedLabeledSecretSpans(
  text: string,
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  QUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while (
    (match = QUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX.exec(text)) !== null
  ) {
    if (
      shouldSkipBareNameInlineMatch(text, match.index, match[0]) ||
      shouldSkipSymmetricQuoteClosedLabelMatch(text, match.index, match[0])
    ) {
      continue;
    }
    const quotePos = match.index + match[0].length;
    if (quotePos >= text.length) {
      continue;
    }
    const quotePair = matchQuotedOpenToken(text.slice(quotePos));
    if (!quotePair) {
      continue;
    }
    const innerStart = quotePos + quotePair.open.length;
    const closeIdx = findClosingQuoteIndex(
      text,
      innerStart,
      quotePair.close,
      text.length,
    );
    const endIdx = closeIdx === -1 ? text.length : closeIdx;
    QUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX.lastIndex = Math.max(
      QUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX.lastIndex,
      closeIdx === -1 ? text.length : closeIdx + quotePair.close.length,
    );
    const trimmedInner = text.slice(innerStart, endIdx).trim();
    const isRedacted =
      trimmedInner === "" ||
      /^(?:null|undefined)$/i.test(trimmedInner) ||
      ALREADY_REDACTED_MULTI_VALUE_REGEX.test(trimmedInner);
    if (isRedacted) {
      continue;
    }
    if (
      BARE_CJK_PLATE_LABEL_PREFIX_REGEX.test(match[0]) &&
      isAllowedSosPlateLabelValue(trimmedInner, {})
    ) {
      continue;
    }
    const prev = spans[spans.length - 1];
    if (!prev || innerStart >= prev.end) {
      spans.push({ start: innerStart, end: endIdx });
    }
  }
  return spans;
}

function collectQuotedOrMixedListSpans(
  text: string,
  valStart: number,
  hasDelimiter: boolean,
  isMultiValueListLabel = false,
  isNumericCodePrefix = false,
): Array<{ start: number; end: number }> {
  const items: Array<{
    start: number;
    end: number;
    isRedacted: boolean;
    unclosed: boolean;
  }> = [];
  let pos = valStart;
  while (pos < text.length) {
    const quotePair = matchQuotedOpenToken(text.slice(pos));
    if (quotePair) {
      const innerStart = pos + quotePair.open.length;
      const closeIdx = findClosingQuoteIndex(
        text,
        innerStart,
        quotePair.close,
        text.length,
      );
      const endIdx = closeIdx === -1 ? text.length : closeIdx;
      const rawInner = text.slice(innerStart, endIdx);
      const trimmedInner = rawInner.trim();
      items.push({
        start: innerStart,
        end: endIdx,
        isRedacted:
          trimmedInner === "" ||
          /^(?:null|undefined)$/i.test(trimmedInner) ||
          ALREADY_REDACTED_MULTI_VALUE_REGEX.test(trimmedInner),
        unclosed: closeIdx === -1,
      });
      if (closeIdx === -1) {
        pos = text.length;
        break;
      }
      pos = closeIdx + quotePair.close.length;
    } else {
      let idx = pos;
      while (idx < text.length) {
        const sliceFromIdx = text.slice(idx);
        const redMatch = REDACTED_TOKEN_AT_START_REGEX.exec(sliceFromIdx);
        if (redMatch) {
          idx += redMatch[0].length;
          continue;
        }
        if (/^[ \t\u00a0\u3000]*(?:、|→|->|,|，)/.test(sliceFromIdx)) {
          break;
        }
        if (
          isMultiValueListLabel &&
          /^[ \t\u00a0\u3000]*(?:;|；)/.test(sliceFromIdx)
        ) {
          break;
        }
        const ch = text[idx]!;
        const isInnerApostrophe =
          (ch === "'" || ch === "’") &&
          idx > pos &&
          /[A-Za-z0-9]/.test(text[idx - 1]!) &&
          idx + 1 < text.length &&
          /[A-Za-z0-9]/.test(text[idx + 1]!);
        if (
          isNumericCodePrefix &&
          idx > pos &&
          (/^\d(?:[ \t\u00a0\u3000-]*\d)*$/.test(text.slice(pos, idx)) ||
            ALREADY_REDACTED_MULTI_VALUE_REGEX.test(
              text.slice(pos, idx).trim(),
            )) &&
          /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch)
        ) {
          break;
        }
        if (
          (ch === "." || ch === "!" || ch === "?") &&
          (idx + 1 >= text.length ||
            /[\r\n"'”’」』)\]}，。；、！？]/.test(text[idx + 1]!) ||
            (isNumericCodePrefix && /\s/.test(text[idx + 1]!)))
        ) {
          break;
        }
        if (
          ch === "\r" ||
          ch === "\n" ||
          ch === '"' ||
          ((ch === "'" || ch === "’") && !isInnerApostrophe) ||
          ch === "”" ||
          ch === "」" ||
          ch === "』" ||
          ((ch === "“" || ch === "‘" || ch === "「" || ch === "『") &&
            idx > pos &&
            /[ \t\u00a0\u3000]/.test(text[idx - 1]!)) ||
          ch === ";" ||
          ch === "}" ||
          ch === "]" ||
          ch === "。" ||
          ch === "；" ||
          ch === "！" ||
          ch === "？" ||
          ch === "】" ||
          ch === "》" ||
          ch === "〉" ||
          (ch === "\\" &&
            (text[idx + 1] === '"' ||
              text[idx + 1] === "'" ||
              text[idx + 1] === "r" ||
              text[idx + 1] === "n"))
        ) {
          break;
        }
        if (
          /[ \t\u00a0\u3000]/.test(ch) &&
          (NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(sliceFromIdx) ||
            NEXT_SPACE_SEP_SENSITIVE_LABEL_AFTER_WS_REGEX.test(sliceFromIdx))
        ) {
          break;
        }
        if (
          /\s/.test(ch) &&
          NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(sliceFromIdx)
        ) {
          break;
        }
        idx += 1;
      }
      let itemEnd = idx;
      while (itemEnd > pos && /[ \t\u00a0\u3000]/.test(text[itemEnd - 1]!)) {
        itemEnd -= 1;
      }
      if (itemEnd <= pos) {
        break;
      }
      const rawItem = text.slice(pos, itemEnd);
      items.push({
        start: pos,
        end: itemEnd,
        isRedacted:
          /^(?:null|undefined)$/i.test(rawItem) ||
          ALREADY_REDACTED_MULTI_VALUE_REGEX.test(rawItem),
        unclosed: false,
      });
      pos = idx;
    }

    const sepRegex = isMultiValueListLabel
      ? /^[ \t\u00a0\u3000]*(?:(?:、|→|->|,|，|;|；)[ \t\u00a0\u3000]*(?:(?:\r?\n|\\r\\n|\\r|\\n)[ \t\u00a0\u3000]*)?|(?:\r?\n|\\r\\n|\\r|\\n)[ \t\u00a0\u3000]*)/
      : /^[ \t\u00a0\u3000]*(?:、|→|->|,|，)[ \t\u00a0\u3000]*(?:(?:\r?\n|\\r\\n|\\r|\\n)[ \t\u00a0\u3000]*)?/;
    const restFromPos = text.slice(pos);
    const sepMatch = sepRegex.exec(restFromPos);
    if (!sepMatch) {
      const spaceMatch = /^[ \t\u00a0\u3000]+/.exec(restFromPos);
      if (!spaceMatch) {
        break;
      }
      const nextStart = pos + spaceMatch[0].length;
      const afterSpace = text.slice(nextStart);
      if (
        afterSpace.length === 0 ||
        /^(?:\r|\n|\\r|\\n|[)\]}.,;!?，。；、！？"”’」』])/.test(afterSpace) ||
        /^["'](?:[ \t\u00a0\u3000]*[,\]}:]|$)/.test(afterSpace) ||
        NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(restFromPos) ||
        NEXT_SPACE_SEP_SENSITIVE_LABEL_AFTER_WS_REGEX.test(restFromPos) ||
        (items.every((it) => it.isRedacted) &&
          SAFE_TRAILING_PROSE_AFTER_REDACTED_REGEX.test(restFromPos)) ||
        (isNumericCodePrefix &&
          !/^(?:\\?["'“‘「『])?\d{1,6}(?=$|[^\dA-Za-z_])/.test(afterSpace))
      ) {
        break;
      }
      pos = nextStart;
      continue;
    }
    const nextStart = pos + sepMatch[0].length;
    const afterSep = text.slice(nextStart);
    if (
      afterSep.length === 0 ||
      /^(?:\r|\n|\\r|\\n|\s*(?:[\]}]|$))/.test(afterSep) ||
      /^["'](?:[ \t\u00a0\u3000]*[,\]}]|$)/.test(afterSep) ||
      NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(` ${afterSep}`)
    ) {
      break;
    }
    pos = nextStart;
  }

  if (
    items.length === 0 ||
    (hasDelimiter && items.length < 2 && !items.some((item) => item.unclosed))
  ) {
    return [];
  }
  return items
    .filter((item) => !item.isRedacted)
    .map((item) => ({ start: item.start, end: item.end }));
}

function findUnquotedLabeledSecretSpans(
  text: string,
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  UNQUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while (
    (match = UNQUOTED_LABELED_SECRET_PREFIX_GLOBAL_REGEX.exec(text)) !== null
  ) {
    if (
      shouldSkipBareNameInlineMatch(text, match.index, match[0]) ||
      shouldSkipSymmetricQuoteClosedLabelMatch(text, match.index, match[0])
    ) {
      continue;
    }
    const valStart = match.index + match[0].length;
    if (valStart >= text.length) {
      continue;
    }
    const rest = text.slice(valStart);
    const hasDelimiter = /[:=：＝]/.test(match[0]);
    const isSpaceSeparatedPrefix = !hasDelimiter && !/[\r\n]/.test(match[0]);
    const isMultiValueListLabel = MULTI_VALUE_LIST_LABEL_REGEX.test(match[0]);
    const isNumericCodePrefix = NUMERIC_CODE_PREFIX_REGEX.test(match[0]);
    if (
      (hasDelimiter && /^\\?\{/.test(rest)) ||
      (rest.startsWith("[") &&
        !REDACTED_TOKEN_AT_START_REGEX.test(rest) &&
        findBalancedBracketEnd(text, valStart) !== -1)
    ) {
      continue;
    }
    if (matchQuotedOpenToken(rest) !== null) {
      const quotedListSpans = collectQuotedOrMixedListSpans(
        text,
        valStart,
        hasDelimiter,
        isMultiValueListLabel,
        isNumericCodePrefix,
      );
      for (const qSpan of quotedListSpans) {
        if (
          BARE_CJK_PLATE_LABEL_PREFIX_REGEX.test(match[0]) &&
          isAllowedSosPlateLabelValue(
            text.slice(qSpan.start, qSpan.end).trim(),
            {},
          )
        ) {
          continue;
        }
        const prev = spans[spans.length - 1];
        if (!prev || qSpan.start >= prev.end) {
          spans.push(qSpan);
        }
      }
      continue;
    }
    let idx = valStart;
    while (idx < text.length) {
      const sliceFromIdx = text.slice(idx);
      const redMatch = REDACTED_TOKEN_AT_START_REGEX.exec(sliceFromIdx);
      if (redMatch) {
        idx += redMatch[0].length;
        continue;
      }
      const ch = text[idx]!;
      const isInnerApostrophe =
        (ch === "'" || ch === "’") &&
        idx > valStart &&
        /[A-Za-z0-9]/.test(text[idx - 1]!) &&
        idx + 1 < text.length &&
        /[A-Za-z0-9]/.test(text[idx + 1]!);
      const isEscapedNl =
        ch === "\\" && (text[idx + 1] === "r" || text[idx + 1] === "n");
      if (ch === "\r" || ch === "\n" || isEscapedNl) {
        const nlMatch = /^(?:\r?\n|\\r\\n|\\r|\\n)[ \t]*/.exec(text.slice(idx));
        const scannedTrimmed = text.slice(valStart, idx).trimEnd();
        const hasTrailingListSep = /(?:、|→|->|,|，|;|；)$/.test(
          scannedTrimmed,
        );
        if (nlMatch && isNumericCodePrefix) {
          const digitRunSoFar =
            /^\d(?:(?:[ \t\u00a0\u3000-]|(?:\r?\n|\\r\\n|\\r|\\n)[ \t\u00a0\u3000]*)*\d)*$/.test(
              scannedTrimmed,
            );
          const afterNl = text.slice(idx + nlMatch[0].length);
          const nextDigitsMatch = /^\d{1,6}(?=$|[^\dA-Za-z_])/.exec(afterNl);
          const digitsSoFarCount = scannedTrimmed.replace(/\D/g, "").length;
          if (
            digitRunSoFar &&
            nextDigitsMatch &&
            !/^\d{4}-\d{2}-\d{2}/.test(afterNl) &&
            digitsSoFarCount + nextDigitsMatch[0].length <= 12
          ) {
            idx += nlMatch[0].length;
            continue;
          }
        }
        if (nlMatch && (isMultiValueListLabel || hasTrailingListSep)) {
          const afterNl = text.slice(idx + nlMatch[0].length);
          if (
            afterNl.length > 0 &&
            !/^(?:\r|\n|\\r|\\n|\]|\})/.test(afterNl) &&
            !/^["'](?:[ \t]*[,\]}]|$)/.test(afterNl) &&
            !NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(` ${afterNl}`)
          ) {
            idx += nlMatch[0].length;
            const quotePair = matchQuotedOpenToken(afterNl);
            if (quotePair) {
              const innerStart = idx + quotePair.open.length;
              const closeIdx = findClosingQuoteIndex(
                text,
                innerStart,
                quotePair.close,
                text.length,
              );
              idx =
                closeIdx === -1
                  ? text.length
                  : closeIdx + quotePair.close.length;
            }
            continue;
          }
        }
        break;
      }
      if (
        (ch === " " || ch === "\t" || ch === "\u00a0" || ch === "\u3000") &&
        isSpaceSeparatedPrefix &&
        !isMultiValueListLabel &&
        idx > valStart
      ) {
        if (
          NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(sliceFromIdx) ||
          NEXT_SPACE_SEP_SENSITIVE_LABEL_AFTER_WS_REGEX.test(sliceFromIdx)
        ) {
          break;
        }
        const scannedSoFar = text.slice(valStart, idx);
        if (isNumericCodePrefix) {
          const isGroupedNumericContinuation =
            /^\d(?:(?:[ \t\u00a0\u3000-]|(?:\r?\n|\\r\\n|\\r|\\n)[ \t\u00a0\u3000]*)*\d)*$/.test(
              scannedSoFar,
            ) &&
            /^[ \t\u00a0\u3000]+\d{1,6}(?=$|[^\dA-Za-z_])/.test(sliceFromIdx);
          if (!isGroupedNumericContinuation) {
            break;
          }
        } else if (
          ALREADY_REDACTED_MULTI_VALUE_REGEX.test(scannedSoFar.trim()) &&
          SAFE_TRAILING_PROSE_AFTER_REDACTED_REGEX.test(sliceFromIdx)
        ) {
          break;
        }
      }
      if (
        isNumericCodePrefix &&
        isSpaceSeparatedPrefix &&
        idx > valStart &&
        (/^\d(?:(?:[ \t\u00a0\u3000-]|(?:\r?\n|\\r\\n|\\r|\\n)[ \t\u00a0\u3000]*)*\d)*$/.test(
          text.slice(valStart, idx),
        ) ||
          ALREADY_REDACTED_MULTI_VALUE_REGEX.test(
            text.slice(valStart, idx).trim(),
          )) &&
        /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch)
      ) {
        break;
      }
      if (
        idx > valStart &&
        /[ \t\u00a0\u3000]/.test(text[idx - 1]!) &&
        !isMultiValueListLabel
      ) {
        const inlineQuote = matchQuotedOpenToken(sliceFromIdx);
        if (
          inlineQuote !== null &&
          !/^["'](?:[ \t\u00a0\u3000]*[,\]}:]|$)/.test(sliceFromIdx)
        ) {
          const nlPos = text.slice(idx).search(/[\r\n]/);
          const lineEnd = nlPos === -1 ? text.length : idx + nlPos;
          const closeIdx = findClosingQuoteIndex(
            text,
            idx + inlineQuote.open.length,
            inlineQuote.close,
            lineEnd,
          );
          if (closeIdx !== -1) {
            idx = closeIdx + inlineQuote.close.length;
            continue;
          }
        }
      }
      if (
        (ch === "." || ch === "!" || ch === "?") &&
        (idx + 1 >= text.length ||
          /[\r\n"'”’」』)\]}，。；、！？]/.test(text[idx + 1]!) ||
          (isNumericCodePrefix && /\s/.test(text[idx + 1]!)))
      ) {
        break;
      }
      if (
        ch === '"' ||
        ((ch === "'" || ch === "’") && !isInnerApostrophe) ||
        ch === "”" ||
        ch === "」" ||
        ch === "』" ||
        ch === "}" ||
        ch === "]" ||
        ch === "。" ||
        ch === "！" ||
        ch === "？" ||
        ch === "】" ||
        ch === "》" ||
        ch === "〉"
      ) {
        break;
      }
      if (ch === "\\" && (text[idx + 1] === '"' || text[idx + 1] === "'")) {
        break;
      }
      if (ch === ";" || ch === "；") {
        if (!isMultiValueListLabel) {
          break;
        }
        const afterSemi = text.slice(idx + 1);
        if (
          /^\s*(?:[\]}]|$)/.test(afterSemi) ||
          NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(` ${afterSemi}`)
        ) {
          break;
        }
      }
      if (ch === "," || ch === "，") {
        const afterComma = text.slice(idx + 1);
        const scannedBeforeComma = text.slice(valStart, idx).trim();
        if (
          /^\s*(?:[\]}]|$)/.test(afterComma) ||
          /^["'](?:[ \t\u00a0\u3000]*[,\]}:]|$)/.test(afterComma) ||
          NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(` ${afterComma}`) ||
          NEXT_SPACE_SEP_SENSITIVE_LABEL_AFTER_WS_REGEX.test(` ${afterComma}`)
        ) {
          break;
        }
        if (isSpaceSeparatedPrefix && !isMultiValueListLabel) {
          if (
            ALREADY_REDACTED_MULTI_VALUE_REGEX.test(scannedBeforeComma) ||
            SAFE_TRAILING_PROSE_AFTER_REDACTED_REGEX.test(
              ` ${afterComma.trimStart()}`,
            ) ||
            (isNumericCodePrefix &&
              !/^[ \t\u00a0\u3000]*\d{1,6}(?=$|[^\dA-Za-z_])/.test(afterComma))
          ) {
            break;
          }
        }
      }
      if (
        /\s/.test(ch) &&
        NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(sliceFromIdx)
      ) {
        break;
      }
      idx += 1;
    }
    let valEnd = idx;
    while (valEnd > valStart && /\s/.test(text[valEnd - 1]!)) {
      valEnd -= 1;
    }
    if (valEnd <= valStart) {
      continue;
    }
    const rawVal = text.slice(valStart, valEnd);
    if (
      /^(?:null|undefined)$/i.test(rawVal) ||
      ALREADY_REDACTED_MULTI_VALUE_REGEX.test(rawVal) ||
      (BARE_CJK_PLATE_LABEL_PREFIX_REGEX.test(match[0]) &&
        isAllowedSosPlateLabelValue(rawVal, {}))
    ) {
      continue;
    }
    const prev = spans[spans.length - 1];
    if (!prev || valStart >= prev.end) {
      spans.push({ start: valStart, end: valEnd });
    }
  }
  return spans;
}

const SOS_INLINE_DRIVER_LABEL_PATTERN =
  "(?:driver[\\s_-]*label|driver|reported[\\s_-]*by|回報來源|回报来源|駕駛人|駕駛|驾驶人|驾驶|司機|司机)";
const SOS_INLINE_PLATE_LABEL_PATTERN = "(?:plate[\\s_-]*label|plate|車牌|车牌)";
const SOS_INLINE_LOCATION_LABEL_ONLY_PATTERN = "(?:location[\\s_-]*label)";
const SOS_INLINE_LOCATION_PATTERN = "(?:location|位置)";
const SOS_INLINE_LABEL_CORE_PATTERN = `(?:(?<![A-Za-z0-9_])(?:${SOS_INLINE_DRIVER_LABEL_PATTERN}|${SOS_INLINE_PLATE_LABEL_PATTERN}|${SOS_INLINE_LOCATION_LABEL_ONLY_PATTERN}|${SOS_INLINE_LOCATION_PATTERN})(?![A-Za-z0-9_]))`;
const SOS_INLINE_LABEL_PREFIX_GLOBAL_REGEX = new RegExp(
  `(?:${SECRET_QUOTED_OPEN})?${SOS_INLINE_LABEL_CORE_PATTERN}(?:${SECRET_QUOTED_CLOSE})?${INLINE_HSPACE_CLASS}*[:=：＝]\\s*|(?:^|(?<=\\r?\\n))${INLINE_HSPACE_CLASS}*(?:${SECRET_QUOTED_OPEN})?${SOS_INLINE_LABEL_CORE_PATTERN}(?:${SECRET_QUOTED_CLOSE})?${INLINE_HSPACE_CLASS}*(?:\\r?\\n|\\t)\\s*`,
  "gi",
);

const SOS_SCOPE_ACTION_VALUE_REGEX =
  /^(?:read|write|admin|manage|delete|list|create|update|view|all|execute|sync|\*)$/i;

// Ops SOS detail subtitle: typeLabel · driverLabel · plateLabel · orderLabel.
// Preserve the event type, order ID, already-masked labels, and ID fallbacks.
const SOS_SUBTITLE_REGEX =
  /(?:Traffic accident|Passenger medical emergency|Driver injury|Safety incident|Vehicle damage|Other|交通事故|乘客急病|駕駛受傷|治安事件|車損事件|其他)\s*·\s*([^\r\n]+)/gi;

function findSosSubtitleSpans(
  text: string,
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(SOS_SUBTITLE_REGEX)) {
    const tail = match[1];
    if (match.index === undefined || !tail) continue;
    // The UI renders type · driverLabel · plateLabel · orderLabel. Driver
    // display names may themselves contain any number of middle dots (with
    // or without surrounding spaces). Locate the last two fields from the
    // right, not by enumerating sample name prefixes or splitting from left.
    // JSON-quoted observations may contain escaped quotes inside a displayed
    // name. The final closing quote is a transport delimiter, not part of
    // the final order label; inner quotes belong to the name.
    const subtitleTail = tail.replace(/(?:\\?"\s*)$/, "");
    const segments = Array.from(subtitleTail.matchAll(/[^·]+/g));
    if (segments.length < 3) continue;
    const startOfTail = match.index + match[0].indexOf(tail);
    const driverFirst = segments[0]!;
    const driverLast = segments[segments.length - 3]!;
    const plate = segments[segments.length - 2]!;
    const driverStart =
      startOfTail + driverFirst.index! + driverFirst[0]!.search(/\S/);
    const driverEnd =
      startOfTail + driverLast.index! + driverLast[0]!.trimEnd().length;
    const driver = text.slice(driverStart, driverEnd);
    if (
      !isAllowedSosDriverLabelValue(driver, {}) &&
      !isAllowedRedactedValue(driver)
    ) {
      spans.push({ start: driverStart, end: driverEnd });
    }
    const plateStart = startOfTail + plate.index! + plate[0]!.search(/\S/);
    const plateValue = plate[0]!.trim();
    if (
      !isAllowedSosPlateLabelValue(plateValue, {}) &&
      !isAllowedRedactedValue(plateValue)
    ) {
      spans.push({ start: plateStart, end: plateStart + plateValue.length });
    }
  }
  return spans;
}

// Table renders headers and cells in separate rows. Pair columns by position,
// not the nearest adjacent label; never redact a header instead of its cell.
function findSosQueueTableSpans(
  text: string,
  headersOnly = false,
): Array<{ start: number; end: number }> {
  const cells = Array.from(text.matchAll(/[^\t\r\n]+/g)).map((match) => ({
    value: match[0]!.trim(),
    start: match.index! + match[0]!.indexOf(match[0]!.trim()),
    end: match.index! + match[0]!.trimEnd().length,
  }));
  const spans: Array<{ start: number; end: number }> = [];
  for (let i = 0; i + 19 < cells.length; i += 1) {
    const headers = cells
      .slice(i, i + 10)
      .map((c) => normalizeSensitiveKeyName(c.value));
    if (
      !KV_PAIR_SOS_DRIVER_KEYS.has(headers[3]!) ||
      !KV_PAIR_SOS_PLATE_KEYS.has(headers[4]!) ||
      !KV_PAIR_SOS_LOCATION_KEYS.has(headers[6]!)
    )
      continue;
    if (headersOnly) {
      spans.push({ start: cells[i]!.start, end: cells[i + 9]!.end });
      continue;
    }
    for (let row = i + 10; row + 9 < cells.length; row += 10) {
      // Additional rows must continue the rendered SOS table; do not treat
      // arbitrary trailing prose as another ten-column recipient record.
      if (row > i + 10 && !/^SOS-[A-Z0-9-]+$/i.test(cells[row]!.value)) break;
      for (const col of [3, 4, 6] as const) {
        const cell = cells[row + col]!;
        const allowed =
          col === 3
            ? isAllowedSosDriverLabelValue(cell.value, {})
            : col === 4
              ? isAllowedSosPlateLabelValue(cell.value, {})
              : isEmptyOrDashLabel(cell.value);
        if (!allowed) spans.push({ start: cell.start, end: cell.end });
      }
    }
  }
  return spans;
}

function findSosRecipientInlineLabelSpans(
  text: string,
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const tableHeaders = findSosQueueTableSpans(text, true);
  SOS_INLINE_LABEL_PREFIX_GLOBAL_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SOS_INLINE_LABEL_PREFIX_GLOBAL_REGEX.exec(text)) !== null) {
    if (
      tableHeaders.some(
        (header) => match!.index >= header.start && match!.index < header.end,
      )
    ) {
      continue;
    }
    if (isIndexInsideValidJsonSpan(text, match.index)) {
      continue;
    }
    const valStart = match.index + match[0].length;
    if (valStart >= text.length) {
      continue;
    }
    const rest = text.slice(valStart);
    if (
      rest.startsWith("[") &&
      !REDACTED_TOKEN_AT_START_REGEX.test(rest) &&
      findBalancedBracketEnd(text, valStart) !== -1
    ) {
      continue;
    }
    const spanStart = valStart;
    let spanEnd = valStart;
    {
      // DL displays an entire line, not a quoted token. A quote at the
      // beginning can enclose only a prefix of a displayed name or address.
      let idx = valStart;
      while (idx < text.length) {
        const sliceFromIdx = text.slice(idx);
        const redMatch = REDACTED_TOKEN_AT_START_REGEX.exec(sliceFromIdx);
        if (redMatch) {
          idx += redMatch[0].length;
          continue;
        }
        const ch = text[idx]!;
        if (
          ch === "\r" ||
          ch === "\n" ||
          (ch === "\\" && (text[idx + 1] === "r" || text[idx + 1] === "n")) ||
          ch === ";" ||
          ch === "；" ||
          ch === "]" ||
          ch === "。" ||
          ch === "！" ||
          ch === "？" ||
          (ch === "'" &&
            !(
              /[A-Za-z0-9]/.test(text[idx - 1] ?? "") &&
              /^(?:\s*)[A-Za-z0-9]/.test(text.slice(idx + 1))
            ))
        ) {
          break;
        }
        if (ch === "," || ch === "，") {
          const afterComma = text.slice(idx + 1);
          if (
            /^\s*(?:[\]}]|$)/.test(afterComma) ||
            NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(` ${afterComma}`)
          ) {
            break;
          }
        }
        if (
          /[ \t\u00a0\u3000]/.test(ch) &&
          NEXT_LABELED_FIELD_AFTER_WS_REGEX.test(sliceFromIdx)
        ) {
          break;
        }
        idx += 1;
      }
      spanEnd = idx;
      while (spanEnd > spanStart && /\s/.test(text[spanEnd - 1]!)) {
        spanEnd -= 1;
      }
    }
    if (spanEnd <= spanStart) {
      continue;
    }
    const rawVal = text.slice(spanStart, spanEnd).trim();
    if (
      /^(?:null|undefined)$/i.test(rawVal) ||
      ALREADY_REDACTED_MULTI_VALUE_REGEX.test(rawVal) ||
      isEmptyOrDashLabel(rawVal) ||
      (text[spanStart - 1] === ":" && SOS_SCOPE_ACTION_VALUE_REGEX.test(rawVal))
    ) {
      continue;
    }
    const labelCore = match[0]
      .replace(/\\?["'“‘「『”’」』:=：＝\s]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toLowerCase();
    if (
      new RegExp(`^(?:${SOS_INLINE_DRIVER_LABEL_PATTERN})$`, "i").test(
        labelCore,
      ) &&
      isAllowedSosDriverLabelValue(rawVal, {})
    ) {
      continue;
    }
    if (
      new RegExp(`^(?:${SOS_INLINE_PLATE_LABEL_PATTERN})$`, "i").test(
        labelCore,
      ) &&
      isAllowedSosPlateLabelValue(rawVal, {})
    ) {
      continue;
    }
    if (
      new RegExp(`^(?:${SOS_INLINE_LOCATION_PATTERN})$`, "i").test(labelCore) &&
      isPermissionLocationStateValue(rawVal)
    ) {
      continue;
    }
    const prev = spans[spans.length - 1];
    if (!prev || spanStart >= prev.end) {
      spans.push({ start: spanStart, end: spanEnd });
    }
  }
  return spans;
}
const FORBIDDEN_AUTH_HEADER_REGEX =
  /(["']?\b(?:proxy-)?authorization\b["']?\s*[:=：＝]\s*["']?)(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:$|[\s,"';}\]，。；：、！？）】」』》〉]))(?:(?:Bearer|Basic|Token|ApiKey|Api-Key|OAuth)\s+(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:$|[\s,"';}\]，。；：、！？）】」』》〉]))[^\s"',;}\]，。；：、！？）】」』》〉]+|(?:Digest|MAC|AWS4-HMAC-SHA256)\s+(?!\[REDACTED(?:_[A-Z0-9_]+)?\])[^\r\n"';}\]，。；：、！？）】」』》〉]+)/i;
const FORBIDDEN_AUTH_HEADER_GLOBAL_REGEX =
  /(["']?\b(?:proxy-)?authorization\b["']?\s*[:=：＝]\s*["']?)(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:$|[\s,"';}\]，。；：、！？）】」』》〉]))(?:(?:Bearer|Basic|Token|ApiKey|Api-Key|OAuth)\s+(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:$|[\s,"';}\]，。；：、！？）】」』》〉]))[^\s"',;}\]，。；：、！？）】」』》〉]+|(?:Digest|MAC|AWS4-HMAC-SHA256)\s+(?!\[REDACTED(?:_[A-Z0-9_]+)?\])[^\r\n"';}\]，。；：、！？）】」』》〉]+)/gi;
const FORBIDDEN_BEARER_TOKEN_REGEX =
  /\bBearer\s+(?!\[REDACTED(?:_[A-Z0-9_]+)?\])[A-Za-z0-9\-._~+/]+=*/i;
const FORBIDDEN_BEARER_TOKEN_GLOBAL_REGEX =
  /\bBearer\s+(?!\[REDACTED(?:_[A-Z0-9_]+)?\])[A-Za-z0-9\-._~+/]+=*/gi;
const FORBIDDEN_E164_PHONE_REGEX =
  /(?<![A-Za-z0-9])\+\(?\d(?:[ \t()-]*\d){7,14}(?=$|[^0-9A-Za-z])/;
const FORBIDDEN_E164_PHONE_GLOBAL_REGEX =
  /(?<![A-Za-z0-9])\+\(?\d(?:[ \t()-]*\d){7,14}(?=$|[^0-9A-Za-z])/g;
const FORBIDDEN_TAIWAN_MOBILE_INLINE_REGEX =
  /(?<![0-9A-Za-z])(?:\(0[ \t-]*9\)(?:[ \t-]*\d){8}|\(0[ \t-]*9[ \t-]*\d\)(?:[ \t-]*\d){7}|\(0[ \t-]*9(?:[ \t-]*\d){2}\)(?:[ \t-]*\d){6}|0[ \t()-]*9(?:[ \t()-]*\d){8})(?=$|[^0-9A-Za-z])/;
const FORBIDDEN_TAIWAN_MOBILE_INLINE_GLOBAL_REGEX =
  /(?<![0-9A-Za-z])(?:\(0[ \t-]*9\)(?:[ \t-]*\d){8}|\(0[ \t-]*9[ \t-]*\d\)(?:[ \t-]*\d){7}|\(0[ \t-]*9(?:[ \t-]*\d){2}\)(?:[ \t-]*\d){6}|0[ \t()-]*9(?:[ \t()-]*\d){8})(?=$|[^0-9A-Za-z])/g;
const FORBIDDEN_TAIWAN_LANDLINE_INLINE_REGEX =
  /(?<![0-9A-Za-z])(?:\(0[2-8]\)[ \t-]*\d{3,4}[ \t-]*\d{4}|0[2-8][ \t-]*\d{3,4}[ \t-]*\d{4})(?=$|[^0-9A-Za-z])/;
const FORBIDDEN_TAIWAN_LANDLINE_INLINE_GLOBAL_REGEX =
  /(?<![0-9A-Za-z])(?:\(0[2-8]\)[ \t-]*\d{3,4}[ \t-]*\d{4}|0[2-8][ \t-]*\d{3,4}[ \t-]*\d{4})(?=$|[^0-9A-Za-z])/g;
const FORBIDDEN_EMAIL_INLINE_REGEX =
  /\b[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+\b/;
const FORBIDDEN_EMAIL_INLINE_GLOBAL_REGEX =
  /\b[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+\b/gi;
const FORBIDDEN_ROC_ID_INLINE_REGEX = /\b[A-Z][1289]\d{8}\b/;
const FORBIDDEN_CARD_INLINE_REGEX = /\b(?:\d{4}[- ]?){3}\d{4}\b/;
const FORBIDDEN_GPS_COORDS_REGEX =
  /(^|[\s([{"':=,（【「『《〈，、；：])(?:(-?(?:[1-8]?\d(?:\.\d{3,})|90(?:\.0{3,})))\s*[,，]\s*(-?(?:1[0-7]\d(?:\.\d{3,})|[1-9]?\d(?:\.\d{3,})|180(?:\.0{3,})))|(-?(?:1[0-7]\d(?:\.\d{3,})|[1-9]?\d(?:\.\d{3,})|180(?:\.0{3,})))\s*[,，]\s*(-?(?:[1-8]?\d(?:\.\d{3,})|90(?:\.0{3,})))|(-?(?:[1-8]?\d\.\d{2,}|90\.0{2,}))\s*[,，]\s*(-?(?:1[0-7]\d\.\d{3,}|[1-9]?\d\.\d{3,}|180\.0{3,}))|(-?(?:1[0-7]\d\.\d{3,}|[1-9]?\d\.\d{3,}|180\.0{3,}))\s*[,，]\s*(-?(?:[1-8]?\d\.\d{2,}|90\.0{2,})))(?=$|[^\w.]|\.(?!\d))/g;
const FORBIDDEN_LABELED_GPS_COORD_REGEX =
  /(["']?\b(?:lat|lng|lon|latitude|longitude)\b["']?(?:\s*[:=：＝]\s*|[ \t]+)["']?)(-?(?:1[0-7]\d(?:\.\d+)?|180(?:\.0+)?|[1-9]?\d(?:\.\d+)?))(["']?)(?=$|[^\w.]|\.(?!\d))/i;
const FORBIDDEN_LABELED_GPS_COORD_GLOBAL_REGEX =
  /(["']?\b(?:lat|lng|lon|latitude|longitude)\b["']?(?:\s*[:=：＝]\s*|[ \t]+)["']?)(-?(?:1[0-7]\d(?:\.\d+)?|180(?:\.0+)?|[1-9]?\d(?:\.\d+)?))(["']?)(?=$|[^\w.]|\.(?!\d))/gi;
const FORBIDDEN_LABELED_COORDINATES_ARRAY_REGEX =
  /(["']?\bcoordinates?\b["']?\s*[:=：＝]\s*)(?:\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?)?\s*\]|\[\s*\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?)?\s*\](?:\s*,\s*\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?)?\s*\])*\s*\])/i;
const FORBIDDEN_LABELED_COORDINATES_ARRAY_GLOBAL_REGEX =
  /(["']?\bcoordinates?\b["']?\s*[:=：＝]\s*)(?:\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?)?\s*\]|\[\s*\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?)?\s*\](?:\s*,\s*\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?)?\s*\])*\s*\])/gi;
const FORBIDDEN_CJK_LABELED_GPS_COORD_REGEX =
  /(["']?(?:緯度|經度|纬度|经度)["']?(?:\s*[:=：＝]\s*|[ \t]*)["']?)(-?(?:1[0-7]\d(?:\.\d+)?|180(?:\.0+)?|[1-9]?\d(?:\.\d+)?))(["']?)(?=$|[^\w.]|\.(?!\d))/;
const FORBIDDEN_CJK_LABELED_GPS_COORD_GLOBAL_REGEX =
  /(["']?(?:緯度|經度|纬度|经度)["']?(?:\s*[:=：＝]\s*|[ \t]*)["']?)(-?(?:1[0-7]\d(?:\.\d+)?|180(?:\.0+)?|[1-9]?\d(?:\.\d+)?))(["']?)(?=$|[^\w.]|\.(?!\d))/g;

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
  "ref",
  "id",
  "temp",
  "tmp",
  "asdf",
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

const SAME_ORDER_SCENARIOS = new Set<LifecycleScenarioName>([
  "order_accept_trip_navigation",
  "proof_photo_capture_and_readback",
  "foreground_background_lockscreen",
  "weak_network_offline_recovery",
  "process_kill_and_reopen",
  "device_reboot_recovery",
]);

const SAME_ORDER_RECOVERY_OR_PROOF_SCENARIOS = new Set<LifecycleScenarioName>([
  "proof_photo_capture_and_readback",
  "foreground_background_lockscreen",
  "weak_network_offline_recovery",
  "process_kill_and_reopen",
  "device_reboot_recovery",
]);

const SCENARIO_POSITIVE_OBSERVATION_SPECS: Record<
  LifecycleScenarioName,
  { subject: RegExp; outcome: RegExp }
> = {
  permissions_denied_and_regranted: {
    subject:
      /\b(?:permission|permissions|location|camera|notification|notifications)\b|(?:權限|定位|相機|通知)/i,
    outcome:
      /\b(?:regrant(?:ed)?|granted|authorized|allowed|enabled|restored)\b|(?:重新授權|已授權|恢復授權)/i,
  },
  auth_and_keyboard_input: {
    subject:
      /\b(?:auth|login|logged[\s_-]*in|register|registration|keyboard|session|binding|task[\s_-]*list)\b|(?:登入|註冊|鍵盤|工作階段|會話|綁定|任務列表)/i,
    outcome:
      /(?<!\bnot\s+)\bactive\b|\b(?:authenticated|logged[\s_-]*in|completed|entered|reached|input|typed|submitted|bound|issued|successful)\b|(?:完成|成功|進入|顯示|已輸入|(?<!未|無|非)有效)/i,
  },
  order_accept_trip_navigation: {
    subject:
      /\b(?:order|task|trip|navigation|nav|map|route|pickup|drop[\s-]*off|planned[\s_-]*stops|meeting[\s_-]*point|greeting[\s-]+sign|claim)\b|(?:接單|訂單|行程|導航|地圖|上車|下車|集合地點|停靠點|舉牌文字|舉牌|旅客名單|理賠|聯絡人|領隊|導遊|代步使用人|姓氏)/i,
    outcome:
      /\b(?:accept(?:ed)?|driver_accepted|opened|launched|returned|displayed|shown|rendered|loaded)\b|\[REDACTED|(?:已接單|接單成功|開啟|打開|返回|回跳|顯示|完成|清除)/i,
  },
  proof_photo_capture_and_readback: {
    subject:
      /\b(?:proof|photo|photos|camera|attachment)\b|(?:完成證明|照片|拍照|相機|附件)/i,
    outcome:
      /\b(?:captured|attached|uploaded|saved|submitted|completed|matched)\b|\bconfirmed\s+(?:proof\s+photo|photo|attachment|proof\s+bundle|completion\s+proof)\b|(?:已拍|拍攝|上傳|附加|完成|比對一致|已存|已確認(?:完成證明|照片|附件))/i,
  },
  foreground_background_lockscreen: {
    subject:
      /\b(?:foreground|background|lock[\s_-]*screen|lockscreen)\b|(?:前景|背景|鎖屏|鎖定畫面)/i,
    outcome:
      /\b(?:replayed|resumed|recovered|restored|correlated|preserved|deferred)\b|(?:恢復|回放|同單|一致|對照|正常)/i,
  },
  weak_network_offline_recovery: {
    subject:
      /\b(?:weak[\s_-]*network|offline|network|reconnect(?:ed)?|4g|lte)\b|(?:弱網|離線|斷網|網路|連線)/i,
    outcome:
      /\b(?:recovered|reconnected|restored|replayed|synced|correlated)\b|(?:恢復|復網|重連|回放|同步|同單)/i,
  },
  process_kill_and_reopen: {
    subject:
      /\b(?:process|kill(?:ed)?|force[\s_-]*stop|reopen(?:ed)?|relaunch(?:ed)?)\b|(?:終止|殺程序|重開|重新開啟)/i,
    outcome:
      /\b(?:reopen(?:ed)?|relaunch(?:ed)?|recovered|restored|correlated)\b|(?:重開|重新開啟|恢復|同單)/i,
  },
  device_reboot_recovery: {
    subject:
      /\b(?:reboot(?:ed)?|cold[\s_-]*boot|device[\s_-]*restart)\b|(?:重啟|重新開機|全機重啟)/i,
    outcome:
      /\b(?:recovered|restored|reopen(?:ed)?|relaunch(?:ed)?|correlated)\b|(?:恢復|同單|重開)/i,
  },
  push_notification_delivery: {
    subject: /\b(?:push|fcm|apns|notification)\b|(?:推播|推送|通知)/i,
    outcome:
      /(?<!\b(?:not|never)\s+)\b(?:delivered|received|displayed|arrived|correlated|delivery\s+confirmed)\b|(?:實收|收到|已送達|送達確認|顯示|對照)/i,
  },
  offline_sos_recovery_and_settlement: {
    subject:
      /\b(?:sos|incident|emergency|duty|recipient|acked|acknowledged|settled|settlement)\b|(?:緊急|警報|接收端|值班|事件|簽收|結清)/i,
    outcome:
      /(?<!\b(?:not|never)\s+)\b(?:acked|acknowledged|settled|closed|received|delivered)\b|(?<!待|未|尚未|沒有|無)(?:簽收|結清|實收|已收|回執)/i,
  },
  post_test_cleanup: {
    subject:
      /\b(?:cleanup|logout|logged[\s_-]*out|session|binding|order|customer)\b|(?:清理|登出|工作階段|會話|綁定|專用訂單|測試訂單|客戶資料)/i,
    outcome:
      /\b(?:logged[\s_-]*out|revoked|released|cleared|cleaned|untouched)\b|(?:已登出|撤銷|解除|清除|清理完成|未影響)/i,
  },
};

const GENERIC_NON_DISTINGUISHABLE_OBSERVATION_REGEX =
  /^(?:available\s+for\s+review|ready\s+for\s+review|see\s+attached(?:\s+evidence)?|attached\s+(?:for\s+review|evidence)|checked|verified|confirmed|tested|observed|recorded|evidence\s+(?:recorded|captured|attached|verified)|same\s+as\s+(?:above|previous))\.?$/i;

function findForeignScenarioMention(
  text: string,
  currentScenario: LifecycleScenarioName,
): LifecycleScenarioName | null {
  const lower = text.toLowerCase();
  if (lower.includes(currentScenario)) {
    return null;
  }
  for (const candidate of REQUIRED_LIFECYCLE_SCENARIOS) {
    if (candidate !== currentScenario && lower.includes(candidate)) {
      return candidate;
    }
  }
  return null;
}

const BARE_SCENARIO_LABEL_FILLER_REGEX =
  /^(?:[\s:：=,.;\-_/()[\]「」『』【】]|scenario|case|test|step|check|pass|passed|ok|done|ready|available|verified|confirmed|observed|recorded|readback|server|client|recipient|state|status|result|evidence|for|on|of|in|at|to|the|a|an|review|only|僅供檢視|詳見附件|同上|已完成檢查)*$/i;

function stripMatchedReferenceTokens(
  text: string,
  tokens: ReadonlyArray<string | null | undefined>,
): string {
  let out = text;
  for (const token of tokens) {
    if (!token || token.length < 4) {
      continue;
    }
    out = out.replace(new RegExp(escapeRegexLiteral(token), "gi"), " ");
  }
  return out.replace(/\s+/g, " ").trim();
}

const NON_TASK_GENERIC_STEMS = new Set([
  "test-",
  "test_",
  "ref-",
  "ref_",
  "id-",
  "id_",
]);
const NON_TASK_REF_PREFIX_REGEX =
  /^(?:TEST-)?(?:DRIVER|PHOTO|SIGN|EXP|BIND|TL|OUTBOX|DUTY|INC|REQ|SR)-/i;
const UUID_EXACT_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function normalizeUuidRefForComparison(value: string): string {
  const trimmed = value.trim();
  return UUID_EXACT_REGEX.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}
const UUID_INLINE_GLOBAL_REGEX =
  /(?<![0-9a-fA-F-])([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?![0-9a-fA-F-])/g;
const UUID_OTHER_PURPOSE_PREFIX_REGEX =
  /(?:(?<![A-Za-z0-9_-])(?:request|req|correlation|trace|x-request|build|project|receipt|client[\s_-]?event|incident|timeline|outbox|urgent[\s_-]?alert[\s_-]?outbox|driver|device|binding|session|vehicle|actor|recipient|photo|attachment|signature|expense|assignment|dispatch[\s_-]?job|booking|reservation[\s_-]?hold|client|user|account|tenant|partner|fleet|company|org)(?:[\s_-]?(?:id|ref|uuid|no|number|key))?|(?:請求|追蹤|建置|回執|事故|司機|裝置|設備|綁定|工作階段|會話|照片|附件|簽名|費用|時間線|派工|車輛|接收端)(?:編號|代號|ID|UUID)?)[\s:=：#(]*$/i;
const UUID_TASK_LABEL_PREFIX_REGEX =
  /(?:(?<![A-Za-z0-9_-])task(?:[\s_-]?(?:id|ref|uuid))?|任務(?:編號|ID)?)[\s:=：#(]*$/i;
const UUID_ORDER_LABEL_PREFIX_REGEX =
  /(?:(?<![A-Za-z0-9_-])(?:same\s+)?order(?:[\s_-]?(?:id|ref|uuid))?|訂單(?:編號|ID)?)[\s:=：#(]*$/i;
const UUID_PUSH_LABEL_PREFIX_REGEX =
  /(?:(?<![A-Za-z0-9_-])(?:push(?:[\s_-]?(?:notification|event|message|delivery))?|notification|event)(?:[\s_-]?(?:id|ref|uuid))?|推播(?:事件|通知)?(?:編號|ID)?|通知(?:編號|ID)?)[\s:=：#(]*$/i;
const UUID_SOS_LABEL_PREFIX_REGEX =
  /(?:(?<![A-Za-z0-9_-])(?:sos(?:[\s_-]?(?:event|alert|record))?|event)(?:[\s_-]?(?:id|ref|uuid))?|緊急(?:警報|事件)?(?:編號|ID)?)[\s:=：#(]*$/i;

function findForeignTaskEventRefInText(
  text: string,
  ctx: {
    scenario: LifecycleScenarioName;
    expectedTaskRef: string;
    deviceAlias: string;
    isolatedSosRecipientRef: string | null;
    buildReceiptRef: string;
  },
): string | null {
  const trimmed = text.trim();
  if (!trimmed || looksLikeStructuredJson(trimmed) || !ctx.expectedTaskRef) {
    return null;
  }
  const allowedRefs = new Set<string>();
  for (const allowed of [
    ctx.expectedTaskRef,
    ctx.deviceAlias,
    ctx.isolatedSosRecipientRef,
    ctx.buildReceiptRef,
  ]) {
    if (allowed && allowed.trim() !== "") {
      allowedRefs.add(allowed.trim().toLowerCase());
    }
  }
  const stemMatch = /^([A-Za-z][A-Za-z0-9_-]*?[-_])([A-Za-z0-9]+)$/.exec(
    ctx.expectedTaskRef.trim(),
  );
  if (stemMatch) {
    const stem = stemMatch[1]!;
    const lowerStem = stem.toLowerCase();
    if (
      stem.length >= 3 &&
      !NON_TASK_GENERIC_STEMS.has(lowerStem) &&
      !UUID_EXACT_REGEX.test(ctx.expectedTaskRef.trim())
    ) {
      const stemPattern = new RegExp(
        `(?<![A-Za-z0-9_-])${escapeRegexLiteral(stem)}[A-Za-z0-9_-]+(?![A-Za-z0-9_-])`,
        "gi",
      );
      for (const m of trimmed.matchAll(stemPattern)) {
        const candidate = m[0];
        if (
          !allowedRefs.has(candidate.toLowerCase()) &&
          !NON_TASK_REF_PREFIX_REGEX.test(candidate)
        ) {
          return candidate;
        }
      }
    }
  }
  let domainPattern: RegExp | null = null;
  if (SAME_ORDER_SCENARIOS.has(ctx.scenario)) {
    domainPattern =
      /(?<![A-Za-z0-9_-])(?:TEST-)?(?:ORDER|ORD)-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?![A-Za-z0-9_-])/gi;
  } else if (ctx.scenario === "push_notification_delivery") {
    domainPattern =
      /(?<![A-Za-z0-9_-])(?:TEST-)?PUSH-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?![A-Za-z0-9_-])/gi;
  } else if (ctx.scenario === "offline_sos_recovery_and_settlement") {
    domainPattern =
      /(?<![A-Za-z0-9_-])(?:TEST-)?SOS-(?!\d{14}-)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?![A-Za-z0-9_-])/gi;
  }
  if (domainPattern) {
    for (const m of trimmed.matchAll(domainPattern)) {
      const candidate = m[0];
      if (
        /\d/.test(candidate) &&
        !allowedRefs.has(candidate.toLowerCase()) &&
        !NON_TASK_REF_PREFIX_REGEX.test(candidate)
      ) {
        return candidate;
      }
    }
  }
  const expectedLower = ctx.expectedTaskRef.trim().toLowerCase();
  const hasExpectedRefInText = trimmed.toLowerCase().includes(expectedLower);
  const expectsUuidRef = UUID_EXACT_REGEX.test(ctx.expectedTaskRef.trim());
  UUID_INLINE_GLOBAL_REGEX.lastIndex = 0;
  for (const m of trimmed.matchAll(UUID_INLINE_GLOBAL_REGEX)) {
    const candidate = m[1]!;
    if (allowedRefs.has(candidate.toLowerCase())) {
      continue;
    }
    const matchIdx = m.index ?? 0;
    const rawPrefix = trimmed.slice(Math.max(0, matchIdx - 64), matchIdx);
    const clausePrefix = rawPrefix.replace(/^.*[.;。；,\n]/s, "");
    if (UUID_OTHER_PURPOSE_PREFIX_REGEX.test(clausePrefix)) {
      continue;
    }
    if (UUID_TASK_LABEL_PREFIX_REGEX.test(clausePrefix)) {
      if (SAME_ORDER_SCENARIOS.has(ctx.scenario) && hasExpectedRefInText) {
        continue;
      }
      return candidate;
    }
    if (
      SAME_ORDER_SCENARIOS.has(ctx.scenario) &&
      UUID_ORDER_LABEL_PREFIX_REGEX.test(clausePrefix)
    ) {
      return candidate;
    }
    if (
      ctx.scenario === "push_notification_delivery" &&
      UUID_PUSH_LABEL_PREFIX_REGEX.test(clausePrefix)
    ) {
      return candidate;
    }
    if (
      ctx.scenario === "offline_sos_recovery_and_settlement" &&
      UUID_SOS_LABEL_PREFIX_REGEX.test(clausePrefix)
    ) {
      return candidate;
    }
    if (expectsUuidRef) {
      return candidate;
    }
  }
  return null;
}

function hasDistinguishableScenarioObservation(
  text: string,
  ctx: {
    scenario: LifecycleScenarioName;
    field?: "observed_client" | "observed_server_or_recipient";
    deviceAlias: string;
    expectedTaskRef: string;
    isolatedSosRecipientRef: string | null;
  },
): boolean {
  const trimmed = text.trim();
  if (looksLikeStructuredJson(trimmed)) {
    return true;
  }
  if (GENERIC_NON_DISTINGUISHABLE_OBSERVATION_REGEX.test(trimmed)) {
    return false;
  }
  const substantiveRemainder = stripMatchedReferenceTokens(trimmed, [
    ctx.scenario,
    ctx.scenario.replace(/_/g, " "),
    ctx.deviceAlias,
    ctx.expectedTaskRef,
    ctx.isolatedSosRecipientRef,
  ]);
  if (
    substantiveRemainder.length === 0 ||
    BARE_SCENARIO_LABEL_FILLER_REGEX.test(substantiveRemainder)
  ) {
    return false;
  }
  const spec = SCENARIO_POSITIVE_OBSERVATION_SPECS[ctx.scenario];
  if (
    !spec.subject.test(substantiveRemainder) ||
    !spec.outcome.test(substantiveRemainder)
  ) {
    return false;
  }
  if (
    ctx.scenario === "offline_sos_recovery_and_settlement" &&
    ctx.field === "observed_server_or_recipient"
  ) {
    return /(?<!\b(?:not|never)\s+)\b(?:acked|acknowledged|settled|closed|settlement)\b|(?<!待|未|尚未|沒有|無)(?:簽收|結清|回執)/i.test(
      substantiveRemainder,
    );
  }
  if (
    ctx.scenario === "push_notification_delivery" &&
    ctx.field === "observed_client"
  ) {
    return /(?<!\b(?:not|never)\s+)\b(?:received|displayed|arrived|shown|opened|tapped)\b|(?<!未|尚未|沒有|無)(?:實收|收到|顯示|開啟)/i.test(
      substantiveRemainder,
    );
  }
  return true;
}

const SCENARIO_DETAIL_KEY_MAP: Record<LifecycleScenarioName, string> = {
  permissions_denied_and_regranted: "permissions_detail",
  auth_and_keyboard_input: "auth_keyboard_detail",
  order_accept_trip_navigation: "navigation_detail",
  proof_photo_capture_and_readback: "proof_detail",
  foreground_background_lockscreen: "lifecycle_detail",
  weak_network_offline_recovery: "lifecycle_detail",
  process_kill_and_reopen: "lifecycle_detail",
  device_reboot_recovery: "lifecycle_detail",
  push_notification_delivery: "push_detail",
  offline_sos_recovery_and_settlement: "sos_detail",
  post_test_cleanup: "cleanup_detail",
};
const SCENARIO_DETAIL_KEY_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["permissions_detail", "permissionsDetail"],
  ["auth_keyboard_detail", "authKeyboardDetail"],
  ["navigation_detail", "navigationDetail"],
  ["proof_detail", "proofDetail"],
  ["lifecycle_detail", "lifecycleDetail"],
  ["push_detail", "pushDetail"],
  ["sos_detail", "sosDetail"],
  ["cleanup_detail", "cleanupDetail"],
];

const SETTLED_DRIVER_SOS_STATUS_SET = new Set<string>([
  "closed",
  "resolved",
  "acked_and_settled",
]);

const CANONICAL_SETTLED_DRIVER_SOS_EVENT_STATUS_SET = new Set<string>([
  "resolved",
  "closed",
]);

const VALID_PUSH_DOMAIN_STATUSES = new Set<string>([
  "delivered_and_correlated",
  "delivered",
  "received",
  "displayed",
  "acked",
  "acknowledged",
]);

const CLIENT_PUSH_RECEIPT_OBSERVED_STATUSES = new Set<string>([
  "received",
  "displayed",
]);

const VALID_PUSH_READBACK_STATUSES = new Set<string>([
  "confirmed",
  "verified",
  "delivered_and_correlated",
  "delivered",
]);

const DRIVER_TASK_STATUS_ORDER: Record<AcceptedDriverTaskStatus, number> = {
  accepted: 1,
  enroute_pickup: 2,
  arrived_pickup: 3,
  on_trip: 4,
  proof_pending: 5,
  completed: 6,
};

const VALID_SERVER_READBACK_STATUSES_BY_SCENARIO: Record<
  LifecycleScenarioName,
  ReadonlySet<string>
> = {
  permissions_denied_and_regranted: new Set(["confirmed", "verified"]),
  auth_and_keyboard_input: new Set(["confirmed", "verified"]),
  order_accept_trip_navigation: ACCEPTED_DRIVER_TASK_STATUS_SET,
  proof_photo_capture_and_readback: new Set([
    "confirmed",
    "verified",
    "completed",
  ]),
  foreground_background_lockscreen: new Set([
    "confirmed",
    "verified",
    "accepted",
    "enroute_pickup",
    "arrived_pickup",
    "on_trip",
    "completed",
  ]),
  weak_network_offline_recovery: new Set([
    "confirmed",
    "verified",
    "accepted",
    "enroute_pickup",
    "arrived_pickup",
    "on_trip",
    "completed",
  ]),
  process_kill_and_reopen: new Set([
    "confirmed",
    "verified",
    "accepted",
    "enroute_pickup",
    "arrived_pickup",
    "on_trip",
    "completed",
  ]),
  device_reboot_recovery: new Set([
    "confirmed",
    "verified",
    "accepted",
    "enroute_pickup",
    "arrived_pickup",
    "on_trip",
    "completed",
  ]),
  push_notification_delivery: VALID_PUSH_READBACK_STATUSES,
  offline_sos_recovery_and_settlement: new Set(["acked_and_settled"]),
  post_test_cleanup: new Set([
    "confirmed",
    "verified",
    "cleaned_up",
    "revoked",
  ]),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const SYNTHETIC_SOURCE_TOKENS = [
  "synthetic",
  "fixture",
  "mock",
  "dummy",
  "stub",
  "fake",
  "simulated",
  "simulation",
  "offline_sim",
  "offline_simulation",
  "unit_test",
  "unit_fixture",
  "dry_run",
  "local_only",
  "handoff_doc",
  "placeholder",
  "not_live",
  "non_live",
  "client_only",
  "device_only",
  "ui_only",
  "screenshot_only",
  "local_cache",
  "emulator",
  "simulator",
  "virtual_device",
  "genymotion",
  "core_simulator",
  "coresimulator",
  "sdk_gphone",
  "goldfish",
  "ranchu",
] as const;

export const VERIFIABLE_BACKEND_VERSION_READBACK_SOURCES: ReadonlySet<string> =
  new Set([
    "cloud_run_revision_readback",
    "cloud_run_service_readback",
    "cloud_run_api_readback",
    "cloud_run_health_readback",
    "backend_api_version_readback",
    "backend_health_version_readback",
    "api_health_readback",
    "api_version_readback",
    "server_version_readback",
    "release_control_revision_readback",
  ]);

export const VERIFIABLE_SERVER_READBACK_SOURCES: ReadonlySet<string> = new Set([
  "cloud_run_api_readback",
  "cloud_run_revision_readback",
  "cloud_run_audit_log",
  "backend_api_readback",
  "server_api_readback",
  "server_audit_log",
  "dispatch_api_readback",
  "dispatch_audit_log",
  "driver_task_api_readback",
  "driver_sos_api_readback",
  "driver_binding_api_readback",
  "push_delivery_receipt",
  "fcm_delivery_receipt",
  "apns_delivery_receipt",
  "isolated_sos_recipient_readback",
  "ops_console_readback",
  "postgres_audit_readback",
  "firestore_audit_readback",
]);

const GENERAL_BACKEND_READBACK_SOURCES = [
  "cloud_run_api_readback",
  "cloud_run_revision_readback",
  "cloud_run_audit_log",
  "backend_api_readback",
  "server_api_readback",
  "server_audit_log",
  "postgres_audit_readback",
  "firestore_audit_readback",
] as const;

const SAME_ORDER_READBACK_SOURCES = new Set<string>([
  ...GENERAL_BACKEND_READBACK_SOURCES,
  "dispatch_api_readback",
  "dispatch_audit_log",
  "driver_task_api_readback",
  "ops_console_readback",
]);

const AUTH_OR_CLEANUP_READBACK_SOURCES = new Set<string>([
  ...GENERAL_BACKEND_READBACK_SOURCES,
  "driver_binding_api_readback",
  "dispatch_api_readback",
  "dispatch_audit_log",
  "ops_console_readback",
]);

const VERIFIABLE_SERVER_READBACK_SOURCES_BY_SCENARIO: Record<
  LifecycleScenarioName,
  ReadonlySet<string>
> = {
  permissions_denied_and_regranted: AUTH_OR_CLEANUP_READBACK_SOURCES,
  auth_and_keyboard_input: AUTH_OR_CLEANUP_READBACK_SOURCES,
  order_accept_trip_navigation: SAME_ORDER_READBACK_SOURCES,
  proof_photo_capture_and_readback: SAME_ORDER_READBACK_SOURCES,
  foreground_background_lockscreen: SAME_ORDER_READBACK_SOURCES,
  weak_network_offline_recovery: SAME_ORDER_READBACK_SOURCES,
  process_kill_and_reopen: SAME_ORDER_READBACK_SOURCES,
  device_reboot_recovery: SAME_ORDER_READBACK_SOURCES,
  push_notification_delivery: new Set<string>([
    ...GENERAL_BACKEND_READBACK_SOURCES,
    "dispatch_api_readback",
    "dispatch_audit_log",
    "ops_console_readback",
    "push_delivery_receipt",
    "fcm_delivery_receipt",
    "apns_delivery_receipt",
  ]),
  offline_sos_recovery_and_settlement: new Set<string>([
    ...GENERAL_BACKEND_READBACK_SOURCES,
    "dispatch_api_readback",
    "dispatch_audit_log",
    "driver_sos_api_readback",
    "isolated_sos_recipient_readback",
    "ops_console_readback",
  ]),
  post_test_cleanup: AUTH_OR_CLEANUP_READBACK_SOURCES,
};

const NON_LIVE_DOC_OR_STATIC_SOURCE_REGEX =
  /(?:^|_)(?:doc|docs|documentation|spec|specification|openapi|swagger|schema|contract|readme|runbook|handoff|checklist|template|example|sample|manual|verbal|chat|comment|comments|claim|claimed|estimate|estimated|guess|guessed|infer|inferred|assume|assumed|assumption|hardcoded|static|plan|planned|draft|proposal|screenshot)(?:_only)?(?:$|_)/;

const EXPLICIT_NEGATIVE_REFERENCE_VALUES = new Set([
  "not_authorized",
  "unauthorized",
  "unauthorised",
  "denied",
  "no_consent",
  "without_consent",
  "consent_denied",
  "consent_revoked",
  "revoked",
  "expired",
  "missing",
  "unavailable",
  "unverified",
  "unknown",
  "pending",
  "none",
  "nil",
  "null",
  "n/a",
  "na",
  "false",
  "no",
  "ungranted",
  "not_granted",
  "not_consented",
  "not_permitted",
  "consent_missing",
  "auth_missing",
  "no_readback",
  "no_readback_available",
  "readback_unavailable",
  "missing_readback",
  "not_available",
  "rejected",
  "blocked",
  "invalid",
  "unapproved",
  "not_approved",
  "disallowed",
  "forbidden",
]);

function isErasedOrRedactedLiteral(value: unknown): boolean {
  if (!isNonEmptyString(value)) {
    return false;
  }
  const trimmed = value.trim();
  if (/^\[\s*REDACTED(?:_[A-Z0-9_]+)?\s*\]$/i.test(trimmed)) {
    return true;
  }
  const normalized = trimmed.toLowerCase();
  return (
    normalized === "redacted" ||
    normalized === "masked" ||
    normalized === "omitted" ||
    normalized === "withheld" ||
    normalized === "censored" ||
    normalized === "hidden" ||
    normalized === "scrubbed" ||
    /^\*+$/.test(normalized)
  );
}

function isSyntheticOrNonLiveSource(
  value: unknown,
  options?: { allowSyntheticTaskPrefix?: boolean },
): boolean {
  if (!isNonEmptyString(value)) {
    return false;
  }
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
  const segments = normalized.split(/[^a-z0-9_]+/).filter(Boolean);
  const subTokens = new Set<string>(segments);
  for (const seg of segments) {
    for (const part of seg.split("_")) {
      if (part) {
        subTokens.add(part);
      }
    }
  }
  return SYNTHETIC_SOURCE_TOKENS.some((token) => {
    if (
      options?.allowSyntheticTaskPrefix &&
      token === "synthetic" &&
      normalized !== "synthetic"
    ) {
      return false;
    }
    return (
      normalized === token ||
      normalized.includes(`_${token}`) ||
      normalized.includes(`${token}_`) ||
      subTokens.has(token)
    );
  });
}

function isExplicitNegativeOrDeniedReference(value: string): boolean {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
  if (normalized.includes("permissions_denied_and_regranted")) {
    return false;
  }
  if (EXPLICIT_NEGATIVE_REFERENCE_VALUES.has(normalized)) {
    return true;
  }
  return (
    /(?:^|_)(?:not|no|without|missing|lacking|absent|never|non)_(?:granted|authorized|authorised|approved|consented|consent|permitted|allowed|confirmed|verified|available|valid|issued|assigned|active|present|observed|recorded|provided|supplied|given|obtained|readback|receipt|window|approval|ref|id|performed|executed|run|done|completed|collected|captured|queried|fetched|checked|tested|inspected|read|probed|polled|sent|received|delivered|acked|acknowledged|settled|started|begun|initiated|attempted|triggered|invoked|called|dispatched|submitted|uploaded|synced|retrieved)(?:$|_)/.test(
      normalized,
    ) ||
    /(?:^|_)(?:unauthorized|unauthorised|ungranted|unapproved|unconfirmed|unverified|unpermitted|disallowed|forbidden|denied|revoked|refused|rejected|withdrawn|declined|expired|invalid|missing|unavailable|absent|omitted|skipped|blocked|cancelled|canceled|failed|pending|tbd|todo|unperformed|unexecuted|uncollected|unqueried|untested|unchecked|unstarted|uninitiated|untriggered|unattempted)(?:$|_)/.test(
      normalized,
    ) ||
    /(?:^|_)(?:consent|auth|authorization|approval|permission|window|receipt|readback)_(?:denied|revoked|refused|rejected|missing|unavailable|expired|pending|none|not_granted|not_approved|not_authorized|withdrawn|failed|absent)(?:$|_)/.test(
      normalized,
    ) ||
    /(?:未授權|未核准|未同意|未簽核|未取得|未提供|無授權|無同意|無讀回|缺讀回|已撤銷|已過期|不同意|不授權|無效)/.test(
      value,
    )
  );
}

function isEmulatorOrVirtualDeviceText(value: unknown): boolean {
  if (!isNonEmptyString(value)) {
    return false;
  }
  const trimmed = value.trim();
  return (
    /\b(?:emulator|simulator|virtual[\s_-]*device|genymotion|core[\s_-]*simulator|sdk_gphone\w*|goldfish|ranchu)\b/i.test(
      trimmed,
    ) ||
    /(?:模擬器|模拟器|虛擬裝置|虚拟设备|虛擬機|虚拟机|非實機|非真機|非实机|非真机)/.test(
      trimmed,
    )
  );
}

function hasCjkSyntheticOrNonLiveClaim(value: string): boolean {
  return (
    /(?:僅為|僅屬|只是|只為|純為|純屬|仅为|仅属|纯为|纯属)?(?:合成|模擬|模拟|離線模擬|离线模拟|假|虛擬|虚拟|虛構|虚构)(?:資料|數據|数据|證據|证据|結果|结果|報告|报告|讀回|读回|回讀|回读|回執|回执|測試|测试|執行|执行|紀錄|記錄|记录|檔案|档案|樣本|样本|夾具|夹具)/.test(
      value,
    ) ||
    /(?:離線模擬|离线模拟|離線假資料|离线假数据|僅限離線|仅限离线|僅離線|仅离线|單元測試夾具|单元测试夹具)/.test(
      value,
    ) ||
    /(?:非實機|非真機|非实机|非真机|不是實機|不是真機|不是实机|不是真机|未實機|未真機|未实机|未真机|未在實機|未於實機|未在真機|未於真機|未在实机|未于实机|未在真机|未于真机|沒有實機|沒有真機|無實機|無真機|没有实机|没有真机|无实机|无真机|未實際執行|未實際測試|未实际执行|未实际测试|未執行實機|未執行真機|未执行实机|未执行真机)/.test(
      value,
    ) ||
    /(?:模擬器|模拟器|虛擬裝置|虚拟设备|虛擬機|虚拟机)/.test(value)
  );
}

function hasSyntheticJsonNode(node: unknown): boolean {
  if (typeof node === "string") {
    return isSyntheticOrNonLiveObservationText(node);
  }
  if (Array.isArray(node)) {
    return node.some(hasSyntheticJsonNode);
  }
  if (!isRecord(node)) {
    return false;
  }
  for (const synKey of [
    "isSynthetic",
    "is_synthetic",
    "offlineSimulation",
    "offline_simulation",
  ] as const) {
    if (synKey in node && node[synKey] !== undefined) {
      const val = node[synKey];
      if (
        val === true ||
        (typeof val === "string" && val.trim().toLowerCase() === "true")
      ) {
        return true;
      }
    }
  }
  if (findNonPhysicalDeviceFlagKey(node) !== null) {
    return true;
  }
  for (const originKey of ["evidenceOrigin", "evidence_origin"] as const) {
    if (originKey in node && node[originKey] !== undefined) {
      const originVal = node[originKey];
      if (
        typeof originVal === "string" &&
        originVal.trim() !== "physical_device_live" &&
        isSyntheticOrNonLiveSource(originVal)
      ) {
        return true;
      }
    }
  }
  return Object.values(node).some(hasSyntheticJsonNode);
}

function isSyntheticOrNonLiveObservationText(value: string): boolean {
  const trimmed = value.trim();
  if (looksLikeStructuredJson(trimmed)) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return hasSyntheticJsonNode(parsed);
    } catch {
      // Fall through to raw string inspection for malformed JSON.
    }
  } else if (trimmed.includes("{") || trimmed.includes("[")) {
    for (const span of findTopLevelJsonSpans(trimmed)) {
      if (hasSyntheticJsonNode(span.parsed)) {
        return true;
      }
    }
  }
  if (isSyntheticOrNonLiveSource(value, { allowSyntheticTaskPrefix: true })) {
    return true;
  }
  if (
    hasCjkSyntheticOrNonLiveClaim(value) ||
    isEmulatorOrVirtualDeviceText(value)
  ) {
    return true;
  }
  if (
    /\b(?:offline[\s_-]+simulat(?:ed|ion)|not[\s_-]+(?:executed|tested|run)[\s_-]+on[\s_-]+(?:real|physical)?[\s_-]*device|non[\s_-]+physical|not[\s_-]+a[\s_-]+real[\s_-]+device)\b/i.test(
      value,
    )
  ) {
    return true;
  }
  if (/^\s*synthetic\s*$/i.test(value)) {
    return true;
  }
  return /(?:^|[\s_-])synthetic[\s_-]*(?:fixture|evidence|readback|bundle|record|payload|response|output|log|result|report|source|origin|only|run|execution|data)(?:$|[\s_-])/i.test(
    value,
  );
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
  if (isPlaceholderValue(value) || isErasedOrRedactedLiteral(value)) {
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

export function isValidReferenceId(
  value: unknown,
  options?: { allowSyntheticTaskPrefix?: boolean },
): value is string {
  if (isPlaceholderValue(value) || isErasedOrRedactedLiteral(value)) {
    return false;
  }
  const trimmed = (value as string).trim();
  if (
    /\[\s*REDACTED(?:_[A-Z0-9_]+)?\s*\]/i.test(trimmed) ||
    isExplicitNegativeOrDeniedReference(trimmed) ||
    isSyntheticOrNonLiveSource(trimmed, options)
  ) {
    return false;
  }
  if (trimmed.length < 3 || DUMMY_REFERENCE_TOKENS.has(trimmed.toLowerCase())) {
    return false;
  }
  if (/^(.)\1+$/.test(trimmed)) {
    return false;
  }
  const distinctAlphaNum = new Set(
    trimmed.toLowerCase().replace(/[^a-z0-9]/g, ""),
  );
  return distinctAlphaNum.size >= 2;
}

function classifyReadbackSource(
  value: unknown,
  kind: "backend_version" | "scenario_server",
  context?: {
    scenario?: LifecycleScenarioName;
    platform?: NativePlatform;
  },
): "valid" | "synthetic" | "invalid" | "incompatible" | "unverifiable" {
  if (!isNonEmptyString(value)) {
    return "invalid";
  }
  if (isSyntheticOrNonLiveSource(value)) {
    return "synthetic";
  }
  const spaced = value.trim().replace(/[_-]+/g, " ");
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
  if (
    isNegativeOrMissingReadbackText(value) ||
    isNegativeOrMissingReadbackText(spaced) ||
    !isValidReferenceId(value) ||
    NON_LIVE_DOC_OR_STATIC_SOURCE_REGEX.test(normalized) ||
    /(?:^|_)not_[a-z]+(?:$|_)/.test(normalized)
  ) {
    return "invalid";
  }
  if (kind === "backend_version") {
    return VERIFIABLE_BACKEND_VERSION_READBACK_SOURCES.has(normalized)
      ? "valid"
      : "unverifiable";
  }
  if (!VERIFIABLE_SERVER_READBACK_SOURCES.has(normalized)) {
    return "unverifiable";
  }
  if (
    context?.scenario &&
    !VERIFIABLE_SERVER_READBACK_SOURCES_BY_SCENARIO[context.scenario].has(
      normalized,
    )
  ) {
    return "incompatible";
  }
  if (
    context?.platform === "ANDROID" &&
    normalized === "apns_delivery_receipt"
  ) {
    return "incompatible";
  }
  if (context?.platform === "IOS" && normalized === "fcm_delivery_receipt") {
    return "incompatible";
  }
  return "valid";
}

function extractExplicitShaFromVersion(version: string): string | null {
  const trimmed = version.trim().toLowerCase();
  const directMatch = /^(?:sha[-:]?)?([0-9a-f]{7,40})$/i.exec(trimmed);
  if (directMatch?.[1]) {
    return directMatch[1];
  }
  const prefixedMatch =
    /(?:^|[^a-z0-9])sha[-:]?([0-9a-f]{7,40})(?:$|[^a-z0-9])/i.exec(trimmed);
  if (prefixedMatch?.[1]) {
    return prefixedMatch[1];
  }
  const fullShaMatch = /(?:^|[^a-z0-9])([0-9a-f]{40})(?:$|[^a-z0-9])/i.exec(
    trimmed,
  );
  if (fullShaMatch?.[1]) {
    return fullShaMatch[1];
  }
  return null;
}

function explicitShaMatches(explicitSha: string, targetSha40: string): boolean {
  const normalizedExplicit = explicitSha.toLowerCase();
  const normalizedTarget = targetSha40.toLowerCase();
  if (/^0+$/.test(normalizedExplicit)) {
    return false;
  }
  if (normalizedExplicit.length === 40) {
    return normalizedExplicit === normalizedTarget;
  }
  return normalizedTarget.startsWith(normalizedExplicit);
}

const CORE_NEGATIVE_READBACK_PATTERNS: readonly RegExp[] = [
  /\b(?:no|without|missing|unavailable|none|not|unobserved|unverified|never|absent|pending|skipped|omitted|failed)\b(?:\s+\w+){0,3}\s+\b(?:readback|receipt|ack(?:nowledg(?:e|ed|ement))?|confirm(?:ed|ation)?|server|recipient|correlat(?:ed|ion)|deliver(?:ed|y)|evidence|proof|timeline|log)\b/i,
  /\b(?:readback|receipt|ack(?:nowledg(?:e|ed|ement))?|confirm(?:ed|ation)?|server|recipient|correlat(?:ed|ion)|deliver(?:ed|y)|evidence|proof|timeline|log)\b(?:\s+\w+){0,3}\s+\b(?:unavailable|missing|not\s+(?:available|observed|verified|received|confirmed|recorded|present|found|performed|run)|absent|none|pending|failed|skipped)\b/i,
  /\bno\s+(?:readback|receipt|server|recipient|confirmation|delivery|ack|evidence|proof|data|record|log)\b/i,
  /\bnot\s+(?:yet\s+)?(?:been\s+|be\s+)?(?:available|observed|verified|received|confirmed|recorded|captured|settled|acked|acknowledged|delivered|uploaded|attached|complete(?:d)?|accepted|tested|executed|run|applicable|performed|conducted|recovered|restored|reconnected|regranted|granted|authorized)\b/i,
  /\b(?:no|zero)\s+(?:live\s+|real\s+|physical\s+|device\s+|actual\s+|field\s+)?(?:test(?:ing|s)?|execution|verification|validation|check(?:s|ing)?|run(?:s|ning)?|scenario(?:s)?|operation(?:s)?)\s+(?:was|were|has\s+been|have\s+been|is|are)?\s*(?:performed|conducted|executed|run|completed|carried\s+out|done|recorded|collected|captured|obtained)\b/i,
  /\b(?:no|without)\s+(?:live\s+|real\s+|physical\s+|device\s+|actual\s+|field\s+)?(?:testing|test\s+execution|live\s+test(?:ing|s)?|device\s+test(?:ing|s)?|execution|verification)\b/i,
  /\b(?:not|never)\s+(?:performed|conducted|carried\s+out)\b/i,
  /\bnothing\s+(?:was\s+)?(?:tested|executed|performed|conducted|run|verified|observed)\b/i,
  /\b(?:test(?:ing|s)?|scenario|execution|verification)\s+(?:was|were|has\s+been|have\s+been)?\s*(?:not|never)\s+(?:performed|conducted|executed|run|completed|started|done|carried\s+out)\b/i,
  /\bunable\s+to\s+(?:verify|confirm|observe|read|correlate)\b/i,
  /\b(?:unreceived|undelivered|unacked|unacknowledged|unsettled|unconfirmed|uncorrelated|unverified|unobserved|incomplete|failed|failure|rejected|cancelled|canceled|declined|timed[\s_-]?out|timeout|error(?:ed)?)\b/i,
  /\b(?:not|never|still\s+not|did\s+not|didn't|was\s+not|wasn't|were\s+not|weren't|is\s+not|isn't|are\s+not|aren't|has\s+not|hasn't|have\s+not|haven't|cannot|can't|can\s+not|could\s+not|couldn't|will\s+not|won't|failed\s+to|unable\s+to)\s+(?:yet\s+)?(?:been\s+|be\s+)?(?:received|delivered|acked|acknowledged|settled|confirmed|correlated|completed|accepted|verified|observed|recovered|restored|captured|uploaded|attached|regranted|granted|authorized|synced|replayed|reopened|relaunched|logged\s+in|authenticated|bound|issued)\b/i,
  /\b(?:settlement|delivery|ack(?:nowledg(?:e|ement))?|receipt|readback|recovery|acceptance|correlation|sync|ingestion)\s+(?:failed|failure|pending|incomplete|(?:is\s+|was\s+|remains?\s+)?not\s+(?:yet\s+)?(?:complete(?:d)?|settled|acked|acknowledged|delivered|received|confirmed|verified|closed)|missing|timed\s+out|error)\b/i,
  /(?:無|缺|未|沒有|無法)(?:法)?(?:讀回|回讀|回執|簽收|驗證|核對|確認|收到|觀測|紀錄|記錄|執行|證據|收據)/,
  /(?:仍)?(?:未|沒有|無法)收(?=$|[\s，,；;。.\n])/,
  /(?:未|沒有|無法)(?:送達|結清)/,
  /(?:失敗|未完成|尚未完成|逾時|超時|無法完成|異常終止|遭拒|被拒|拒收|拒單|未接單|尚未接單|未結清|尚未結清|未簽收|尚未簽收|未入庫|尚未入庫|未送達|尚未送達|仍未收(?:到)?|仍無(?:讀回|回執|收到))/,
  /(?:結清|簽收|送達|讀回|回讀|回執|入庫|推播|接單|驗證|核對|恢復|復網|重連)(?:失敗|異常|逾時|超時|中斷|未完成|無效|缺失|缺少)/,
  /(?:未|沒有|無法|尚未)(?:在|於|經|以)?(?:實機|真機|實際|实际|实机|真机)?(?:執行|測試|驗證|觀測|回讀|讀回|执行|测试|验证|观测)/,
];

const NATURAL_LANGUAGE_NEGATIVE_PATTERNS: readonly RegExp[] = [
  /(?:尚待|待測(?:試)?|待執行|待驗證|待驗收|待觀測|待確認|待補|待簽收|待結清|待處理|待送達|待回執|待讀回|待回讀|待入庫|待推播|待恢復|待復網|待重連|待上傳|待拍攝|待拍照|待接單|待重新授權|待授權|待登出|待撤銷|待清理|待同步|待回放|尚未進行|未進行|仍在待送|仍處於待送|持續待送|待送中|仍待送)/,
  /(?:仍在|仍處於|持續|依然|依舊)?(?:等待|等候)(?:簽收|結清|送達|推播|回執|回讀|讀回|恢復|復網|重連|重新授權|授權|接單|完成|處理|確認)/,
  /(?:狀態|結果|進度)(?:為|是|:|：|=)?\s*(?:待送|待發|待傳|待推播|待簽收|待結清|待處理|等待中|排隊中|暫存中|佇列中|pending|queued|waiting)/i,
  /(?:為|是)\s*(?:待送|待簽收|待結清|未送達|未簽收|未結清)(?=$|[\s，,；;。.\n])/,
  /\b(?:pending\s+(?:test(?:ing)?|execution|verification|recovery|delivery|ack(?:nowledgement)?|settlement|logout|cleanup)|(?:awaiting|pending)\s+(?:ack(?:nowledg(?:e|ement))?|settlement|delivery|receipt|readback|recovery|reconnect(?:ion)?|capture|upload|regrant|authorization|cleanup|logout|verification|confirmation|sync|replay)|(?:ack(?:nowledg(?:e|ement))?|settlement|delivery|receipt|readback|proof|photo|sos|push|cleanup|logout)\s+(?:is\s+|was\s+|remains?\s+)?(?:pending|awaiting|incomplete|unsettled|unacked|unacknowledged|unreceived|undelivered|not\s+(?:yet\s+)?complete(?:d)?)|to\s+be\s+tested|not\s+yet\s+(?:tested|executed|verified|observed|recovered|reconnected|regranted|captured|uploaded|logged\s+out|revoked|cleaned|delivered|received|acked|settled|complete(?:d)?)|still\s+(?:pending|queued|offline|open|unrevoked|unsettled|unreceived|undelivered|waiting)|waiting\s+(?:for\s+)?(?:ack(?:nowledgement)?|settlement|delivery|receipt|readback|recovery|reconnect(?:ion)?)|status\s*(?:is|=|:)\s*(?:pending|queued|waiting|undelivered|unreceived|unacked|unsettled))\b/i,
  /(?:皆|均|都|仍|一直|完全|從|始終)?(?:尚未|還未|還沒(?:有)?|未曾|並未|沒有|沒|未|無法|未能)(?:任何)?(?:開啟|打開|啟動|拍照|拍攝|上傳|附上|附加|收到|接收|送達|回傳|回讀|讀回|回執|簽收|結清|確認|驗證|核對|觀測|紀錄|記錄|恢復|復網|重連|重新連線|重新授權|授權|登入|註冊|輸入|接單|導航|返回|回跳|重開|重新開啟|重啟|推播|登出|撤銷|解除|清理|清除|完成)/,
  /(?:沒有|無)(?:任何)?(?:紀錄|記錄|資料|照片|附件|回讀|讀回|回執|簽收|推播|通知|證據|權限|恢復|連線|網路)/,
  /(?:照片|附件|回執|紀錄|記錄|推播)(?:數|量|筆數)?(?:為|是|=|：|:)?\s*(?:零|0)(?=$|[\s，,；;。.\n張筆份個])/,
  /\b(?:never|not|did\s+not|didn't|was\s+not|wasn't|were\s+not|weren't|is\s+not|isn't|are\s+not|aren't|has\s+not|hasn't|have\s+not|haven't|cannot|can't|can\s+not|could\s+not|couldn't|failed\s+to|unable\s+to)\s+(?:yet\s+)?(?:been\s+|be\s+)?(?:open(?:ed)?|launch(?:ed)?|capture(?:d)?|upload(?:ed)?|attach(?:ed)?|regrant(?:ed)?|grant(?:ed)?|authoriz(?:e|ed)|recover(?:ed)?|reconnect(?:ed)?|restor(?:e|ed)|receiv(?:e|ed)|deliver(?:ed)?|ack(?:ed|nowledged)?|settle(?:d)?|log\s*out|logged\s*out|revok(?:e|ed)|clear(?:ed)?|releas(?:e|ed)|clean(?:ed)?|reopen(?:ed)?|reboot(?:ed)?|accept(?:ed)?|return(?:ed|ing|s)?|navigat(?:e|ed|ing)|redirect(?:ed|ing)?|work(?:ed|ing|s)?|function(?:ed|ing|s)?|respond(?:ed|ing|s)?|arriv(?:e|ed|ing)|clos(?:e|ed)|resolv(?:e|ed)|display(?:ed)?|show(?:n|ed)?|render(?:ed)?|load(?:ed)?|appear(?:ed)?|type(?:d)?|enter(?:ed)?|submit(?:ted)?|reach(?:ed)?|succeed(?:ed)?|pass(?:ed)?|trigger(?:ed)?|emit(?:ted)?|ingest(?:ed)?|persist(?:ed)?|sav(?:e|ed)|match(?:ed)?|sync(?:ed)?|replay(?:ed)?|resume(?:d)?|preserv(?:e|ed))\b/i,
  /(?:皆|均|都|仍|一直|完全|從|始終)?(?:尚未|還未|還沒(?:有)?|未曾|並未|沒有|沒|未|無法|未能)(?:運作|正常|響應|回應|顯示|出現|到達|結案|關閉|解決|鍵入|進入|載入|觸發|保存|儲存|相符|一致)/,
  /\b(?:remains?|still|stays?|kept|permanently|continues?\s+to\s+be)\s+(?:denied|refused|blocked|revoked|disabled)\b/i,
  /\b(?:permission|permissions|location|camera|notification|notifications)\b(?:\s+(?!then\b|after\b|first\b|initially\b)\w+){0,3}\s+\b(?:is|was|are|were|remains?|still)\s+(?:denied|refused|blocked|disabled)\b/i,
  /(?:權限|定位|相機|通知)(?:仍(?:然|舊|持續)?|依然|依舊|一直|持續)+(?:被拒(?:絕)?|遭拒(?:絕)?|拒絕|未授權|未啟用|停用)/,
  /\b(?:zero|0)\s+(?:photos?|attachments?|records?|receipts?|deliveries|notifications?)\b/i,
  /\b(?:with\s+duplicates?|duplicates?\s+(?:detected|found|observed|created|present|occurred|recorded)|duplicated\s+(?:order|task|event|record|entry|submission|replay|state)|(?:has|have|contains?)\s+duplicates?)\b/i,
  /(?:出現|有|偵測到|產生|發現|存在|發生)重複(?:資料|紀錄|記錄|訂單|任務|事件|回放|入庫)?|重複(?:入庫|建立|寫入|回放)/,
  /\b(?:customer|production|existing|real)\s+(?:data|records?|orders?|dispatch|customers?)\b(?:\s+(?!not\b|never\b|no\b|neither\b|without\b)\w+){0,3}\s+(?<!\bnot\s+|\bnever\s+)(?:deleted|removed|wiped|cleared|purged|corrupted|modified|altered|changed|affected|impacted|overwritten|lost|touched|damaged)\b/i,
  /(?<!\bnot\s+|\bnever\s+|\bwithout\s+|\bno\s+)\b(?:deleted|removed|wiped|corrupted|modified|altered|affected|impacted|damaged)\s+(?:existing\s+)?(?:customer|production|real)\s+(?:data|records?|orders?|dispatch)\b/i,
  /(?:既有|現有|正式|真實)?(?:客戶資料|正式資料|正式派單|正式訂單|生產資料)(?:(?:皆|均|都|全部)?(?:已經|已)?(?:被|遭)|(?:已經|已|皆|均|都|全部|受到|遭受到|發生|出現|有))?(?:刪除|清除|移除|修改|變更|影響|異動|覆寫|遺失|毀損)/,
  /(?<!未|沒有|沒|無|未曾|並未|不曾)(?:刪除|清除|移除|修改|變更|影響|異動|覆寫|毀損)(?:了)?(?:既有|現有|正式|真實)?(?:客戶資料|正式資料|正式派單)/,
  /(?:已(?:經)?|確實|真的|意外|誤|實際)?(?:觸發|啟動|發出|發送|通知)(?:了)?(?:真(?:實|正)?|正式|生產|線上)(?:緊急)?(?:警報|告警|緊急服務|緊急通報|值班人員)|(?:已(?:經)?|確實|意外|誤)?撥打(?:了)?(?:真實|正式)?緊急(?:號碼|電話|服務)/,
  /\b(?:production|real|live|actual)\s+(?:emergency|alarm|alert|sos\s+alert|emergency\s+services?)\s+(?:(?:was|were|is|are|has\s+been|have\s+been)\s+)?(?:triggered|activated|fired|sent|notified|dispatched|called|dialed)\b|\b(?:triggered|activated|fired|sent|notified|called|dialed)\s+(?:a\s+|the\s+)?(?:production|real|live|actual)\s+(?:emergency|alarm|alert|emergency\s+services?|duty\s+staff|duty\s+personnel)\b/i,
  /(?<!\b(?:no|without|not|never|zero)\s+)\b(?:missing|absent|unavailable|omitted|dropped|lost)\s+(?:proof|photo(?:s)?|attachment(?:s)?|image(?:s)?|file(?:s)?|order|task|trip|session|binding|notification(?:s)?|push|sos|readback|receipt|evidence|record(?:s)?|timeline|navigation)\b/i,
  /\b(?:proof|photo(?:s)?|attachment(?:s)?|image(?:s)?|file(?:s)?|order|task|trip|session|binding|notification(?:s)?|push|sos|readback|receipt|evidence|record(?:s)?|timeline|navigation)\b(?:\s+(?!not\b|never\b|no\b)\w+){0,3}\s+\b(?:(?:is|was|were|are|remains?)\s+)?(?:missing|absent|unavailable|lost|gone|dropped|disappeared|vanished|corrupted|empty|not\s+found)\b/i,
  /(?:附件|照片|完成證明|訂單|任務|行程|工作階段|綁定|推播|通知|導航|狀態)(?:缺失|缺少|遺失|不見|消失|不存在|找不到|未找到|為空|丟失)/,
  /\b(?:wrong|incorrect|mismatched|unrelated|unauthorized|unintended)\s+(?:device|platform|recipient|driver|account|order|task|trip|event|tenant|user|endpoint|destination)\b/i,
  /\b(?:delivered|sent|routed|dispatched|bound|restored|recovered|reopened|logged\s+in|switched)\s+(?:to|on|for|with)\s+(?:the\s+|a\s+|an\s+)?(?:wrong|incorrect|different|other|another|unrelated|unauthorized|unintended)\s+(?:device|platform|recipient|driver|account|order|task|trip|event|tenant|user|endpoint)\b/i,
  /(?:送達|推送|推播|發送|派送|恢復|重開|綁定|登入|對照)(?:到|至|為|成)?(?:錯誤|不符|其他|別台|不同|未授權)(?:的)?(?:裝置|設備|平台|接收端|接收人|司機|帳號|訂單|任務|行程|事件|租戶)/,
  /\b(?:displayed|showed|shown|received|observed|got|saw)\s+no\s+(?:push(?:\s+notifications?)?|notifications?|alerts?|messages?)\b/i,
  /\bno\s+(?:push\s+notifications?|notifications?(?!\s+(?:permissions?|errors?|failures?|issues?|duplicates?)\b)|push\s+(?:alerts?|messages?|receipts?|deliveries|events?))\b/i,
  /\b(?:remains?|remained|still|stays?|stayed|kept|continues?\s+to\s+be)\s+(?:open|unresolved|unclosed|unsettled|unacked|unacknowledged|pending|queued|incomplete|unreceived|undelivered|unrevoked)\b/i,
  /(?:仍(?:然|舊|持續)?|依然|依舊|一直|持續)+(?:未結案|未關閉|未解決|開啟中|未結清|未簽收)/,
];

const CLEANUP_STILL_ACTIVE_NEGATIVE_PATTERNS: readonly RegExp[] = [
  /(?:工作階段|會話|連線|綁定|session|token|binding)(?:仍(?:然)?|還(?:是)?|依舊)?(?:有效|啟用|存在|保持登入|未撤銷|\bactive\b|\bvalid\b)/i,
  /\b(?:session|binding|token)\s+(?:is\s+)?(?:still\s+|remains?\s+)?(?:active|valid|logged\s+in)\b/i,
  /\bstill\s+(?:active|valid|logged\s+in)\b/i,
];

const NON_CLEANUP_INACTIVE_SESSION_NEGATIVE_PATTERNS: readonly RegExp[] = [
  /\b(?:session|binding|token|auth(?:entication)?|login|account|credential(?:s)?)\b(?:\s+\w+){0,3}\s+(?:is\s+|was\s+|remains?\s+)?(?:not\s+(?:active|valid|authenticated|logged\s+in|bound|authorized|established)|inactive|invalid|expired|revoked|unauthenticated|terminated|ended|logged\s+out)\b/i,
  /\b(?:not\s+(?:active|valid|authenticated)|inactive|invalid|expired|revoked)\s+(?:driver\s+)?(?:session|binding|token|auth(?:entication)?|login|credential(?:s)?)\b/i,
  /(?:工作階段|會話|登入狀態|綁定|憑證|權限|授權|連線)(?:仍|已|目前|為|是)?(?:無效|失效|過期|未啟用|未生效|非有效|不是有效|未建立|已撤銷|撤銷|未登入)/,
  /(?:無效|失效|過期|未啟用)(?:的)?(?:工作階段|會話|綁定|憑證|權限|授權)/,
];

function stripSafeDomainNonNegativePhrases(text: string): string {
  return text
    .replace(
      /無重複(?:資料)?|未重複|沒有重複|\bno\s+duplicates?\b|\bwithout\s+duplicates?\b|\b(?:zero|0)\s+duplicates?\b|零重複/gi,
      " ",
    )
    .replace(
      /(?:皆|均|都|並|完全)?(?:未|沒有|沒|無|不曾|未曾|並未|不會|不)(?:被|遭|受)?(?:刪除|清除|移除|修改|變更|影響|異動|覆寫|遺失|毀損|觸及|動到)(?:任何)?(?:既有|現有|正式|真實)?(?:客戶資料|正式資料|正式派單|正式訂單|生產資料)|(?:既有|現有|正式|真實)?(?:客戶資料|正式資料|正式派單|正式訂單|生產資料)(?:皆|均|都|並|完全)?(?:未|沒有|沒|無|不曾|未曾|並未|不會|不)(?:被|遭|受)?(?:刪除|清除|移除|修改|變更|影響|異動|覆寫|遺失|毀損|觸及|動到)|(?:既有|現有|正式|真實)?(?:客戶資料|正式資料|正式派單|正式訂單|生產資料)(?:保持)?(?:完好|未受影響|無受影響|不受影響|無異動|未異動|未變動|未被動到)|\b(?:existing\s+)?(?:customer|production|real)\s+(?:data|records?|orders?|dispatch|customers?)\s+(?:(?:was|were|is|are|has\s+been|have\s+been|remained|remains)\s+)?(?:(?:not|never)\s+(?:deleted|removed|wiped|cleared|purged|corrupted|modified|altered|changed|affected|impacted|overwritten|lost|touched|damaged)|untouched|intact|unaffected|unmodified|unchanged|preserved|safe)\b|\b(?:did\s+not|didn't|never|not|without)\s+(?:delete|deleting|remove|removing|wipe|wiping|clear|clearing|purge|purging|corrupt|corrupting|modify|modifying|alter|altering|change|changing|affect|affecting|impact|impacting|overwrite|overwriting|touch|touching|damage|damaging)\s+(?:any\s+)?(?:existing\s+)?(?:customer|production|real)\s+(?:data|records?|orders?|dispatch|customers?)\b|\bno\s+(?:existing\s+)?(?:customer|production|real)\s+(?:data|records?|orders?|dispatch|customers?)\s+(?:(?:was|were)\s+)?(?:deleted|removed|wiped|cleared|purged|corrupted|modified|altered|changed|affected|impacted|overwritten|lost|touched|damaged)\b/gi,
      " ",
    )
    .replace(/非個資|\bnon[- ]pii\b|非導航路線/gi, " ")
    .replace(
      /(?:並|皆|均|都|完全)?(?:未|未曾|並未|沒有|沒|無|不曾|不會|不)(?:觸發|啟動|發出|發送|通知)(?:任何)?(?:真(?:實|正)?|正式|生產|線上)?(?:緊急)?(?:警報|告警|緊急服務|正式值班人員|緊急通報)|(?:並|皆|均|都|完全)?(?:未|未曾|並未|沒有|沒|無|不曾|不會|不)撥打(?:任何)?(?:真實|正式)?緊急(?:號碼|電話)|\b(?:no\s+(?:real|production|live|actual)\s+(?:emergency|sos|alarm|alert)(?:\s+(?:was\s+)?(?:triggered|activated|fired|sent|notified|called|dialed))?|(?:real|production|live|actual)\s+(?:emergency|sos|alarm|alert)\s+(?:(?:was|were|is|are|has\s+been)\s+)?(?:not|never)\s+(?:triggered|activated|fired|sent|notified|dispatched|called|dialed)|(?:did\s+not|didn't|never|not|without)\s+(?:trigger(?:ed|ing)?|activat(?:e|ed|ing)|fir(?:e|ed|ing)|send(?:ing)?|sent|notif(?:y|ied|ying)|call(?:ed|ing)?|dial(?:ed|ing)?)\s+(?:any\s+)?(?:real|production|live|actual)\s+(?:emergency|sos|alarm|alert|services?|duty))\b/gi,
      " ",
    )
    .replace(
      /不偽稱持續追蹤|未偽稱持續追蹤|\bno\s+continuous\s+tracking\s+claimed\b/gi,
      " ",
    )
    .replace(/無未清項|\bno\s+unresolved\s+items?\b/gi, " ");
}

function matchesGeneralNegativeClause(
  clause: string,
  checkNaturalLanguage: boolean,
  scenario?: LifecycleScenarioName,
  field?: string,
): boolean {
  const textToCheck = checkNaturalLanguage
    ? stripSafeDomainNonNegativePhrases(clause)
    : clause;
  if (CORE_NEGATIVE_READBACK_PATTERNS.some((re) => re.test(textToCheck))) {
    return true;
  }
  if (!checkNaturalLanguage) {
    return false;
  }
  if (NATURAL_LANGUAGE_NEGATIVE_PATTERNS.some((re) => re.test(textToCheck))) {
    return true;
  }
  if (
    scenario === "post_test_cleanup" &&
    CLEANUP_STILL_ACTIVE_NEGATIVE_PATTERNS.some((re) => re.test(textToCheck))
  ) {
    return true;
  }
  if (
    scenario !== "post_test_cleanup" &&
    field !== "cleanup" &&
    NON_CLEANUP_INACTIVE_SESSION_NEGATIVE_PATTERNS.some((re) =>
      re.test(textToCheck),
    )
  ) {
    return true;
  }
  return false;
}

type PermissionScopeKey = "location" | "camera" | "notifications";

function extractMentionedPermissions(text: string): Set<PermissionScopeKey> {
  const perms = new Set<PermissionScopeKey>();
  if (/\b(?:location|gps)\b|定位/i.test(text)) {
    perms.add("location");
  }
  if (/\bcamera\b|相機/i.test(text)) {
    perms.add("camera");
  }
  if (/\bnotifications?\b|通知/i.test(text)) {
    perms.add("notifications");
  }
  return perms;
}

const PERM_PERSISTENT_DENIAL_REGEX =
  /\b(?:remains?|still|stays?|kept|permanently|continues?\s+to\s+be)\s+(?:denied|refused|blocked|revoked|disabled)\b|(?:仍(?:然|舊|持續)?|依然|依舊|一直|持續)+(?:被拒(?:絕)?|遭拒(?:絕)?|拒絕|未授權|未啟用|停用|關閉)/i;
const PERM_DENIAL_META_FAILURE_REGEX =
  /(?:(?:未|皆未|均未|都未|沒有|無法|未能|仍未|尚未)(?:重新)?授權|\b(?:not|never)\s+(?:re)?granted\b|\bfailed\s+to\s+(?:re)?grant\b|未測試|未觀測|未驗證|尚待測試|\bnot\s+(?:tested|observed|verified)\b)/i;
const PERM_DENIED_VERB_REGEX =
  /\b(?:denied|refused|blocked|disabled)\b|被拒(?:絕)?|遭拒(?:絕)?|拒絕/i;
const PERM_REGRANT_VERB_REGEX =
  /(?:已重新授權|都已重新授權|重新授權(?:完成|成功)?|已授權|恢復授權|\b(?:regranted|granted|authorized|allowed|enabled|restored)\b)/i;
const PERM_FORWARD_TRANSITION_SPLIT_REGEX =
  /\b(?:and\s+then|then|subsequently|before\s+being|prior\s+to\s+being|later)\b|(?:之後|以後|後|后|再|隨後|接著|轉為)/i;
const PERM_REVERSE_TRANSITION_SPLIT_REGEX = /\b(?:after|following)\b/i;

function isOfflineUnreceivedPhaseClause(clause: string): boolean {
  const hasOfflineMarker =
    /(?:離線時|離線期間|離線中|斷網時|斷網期間|恢復網路前|連網前|while\s+offline|during\s+offline|before\s+reconnect)/i.test(
      clause,
    );
  const hasPostRecoveryMarker =
    /(?:恢復網路後|恢復連線後|回復網路後|重連後|復網後|連線恢復後|after\s+(?:reconnect|recovery|network\s+restor))/i.test(
      clause,
    );
  const hasMetaFailure =
    /(?:未觀測|未核對|未驗證|未記錄|未紀錄|無證據|缺證據|缺讀回|無法驗證|not\s+(?:observed|verified|recorded)|missing\s+(?:evidence|readback))/i.test(
      clause,
    );
  const describesOfflinePending =
    /(?:未收(?:到)?|尚未送達|未送達|暫存|待送|queued|pending|unreceived|not\s+(?:yet\s+)?(?:received|delivered))/i.test(
      clause,
    );
  return (
    hasOfflineMarker &&
    !hasPostRecoveryMarker &&
    !hasMetaFailure &&
    describesOfflinePending
  );
}

function isPostRecoveryPositiveSosClause(
  clause: string,
  requireSettlement = false,
): boolean {
  if (matchesGeneralNegativeClause(clause, true)) {
    return false;
  }
  const hasPositiveReceiptOrAck =
    /(?:已簽收|實收|已收(?:到)?|已回執|已確認|已送達|\b(?:confirmed|acked|acknowledged|received|delivered|correlat(?:ed|ion))\b)/i.test(
      clause,
    );
  const hasPositiveSettlement =
    /(?:已結清|並結清|簽收並結清|結清完成|已完成結清|\bsettled\b)/i.test(
      clause,
    );
  return requireSettlement
    ? hasPositiveReceiptOrAck || hasPositiveSettlement
    : hasPositiveReceiptOrAck || hasPositiveSettlement;
}

function scrubValidSosAttachmentScanHistoryForTextCheck(
  trimmed: string,
): string {
  const parsed = tryParseStructuredJsonObservation(trimmed);
  if (
    !parsed.isJsonLike ||
    !parsed.valid ||
    parsed.envelopeError !== null ||
    !isRecord(parsed.payload) ||
    !Array.isArray(parsed.payload.timeline)
  ) {
    return trimmed;
  }
  const VALID_SCRUB_SCAN_STATUSES = new Set<string>([
    "pending",
    "clean",
    "infected",
    "error",
    "unavailable",
  ]);
  let changed = false;
  const scrubbedTimeline = parsed.payload.timeline.map((entry) => {
    if (!isRecord(entry)) {
      return entry;
    }
    const rawEvType = entry.eventType ?? entry.event_type;
    const evType =
      typeof rawEvType === "string" ? rawEvType.trim().toLowerCase() : "";
    if (evType !== "attachment_scan_updated" || !isRecord(entry.payload)) {
      return entry;
    }
    const rawScanStatus = entry.payload.scanStatus ?? entry.payload.scan_status;
    const normScanStatus =
      typeof rawScanStatus === "string"
        ? rawScanStatus.trim().toLowerCase()
        : "";
    if (!VALID_SCRUB_SCAN_STATUSES.has(normScanStatus)) {
      return entry;
    }
    changed = true;
    const scrubbedPayload: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entry.payload)) {
      if (k === "scanStatus" || k === "scan_status") {
        continue;
      }
      if (
        (k === "scanReason" || k === "scan_reason") &&
        (typeof v === "string" || v === null)
      ) {
        continue;
      }
      scrubbedPayload[k] = v;
    }
    return {
      ...entry,
      payload: scrubbedPayload,
    };
  });
  if (!changed) {
    return trimmed;
  }
  if (parsed.root !== parsed.payload && isRecord(parsed.root)) {
    return JSON.stringify({
      ...parsed.root,
      data: {
        ...parsed.payload,
        timeline: scrubbedTimeline,
      },
    });
  }
  return JSON.stringify({
    ...parsed.payload,
    timeline: scrubbedTimeline,
  });
}

function isNegativeOrMissingReadbackText(
  value: unknown,
  options?: { scenario?: LifecycleScenarioName; field?: string },
): boolean {
  if (!isNonEmptyString(value)) {
    return true;
  }
  const trimmed = value.trim();
  const isJsonLike = looksLikeStructuredJson(trimmed);
  if (
    !isJsonLike &&
    options?.scenario === "permissions_denied_and_regranted" &&
    (options.field === "observed_client" ||
      options.field === "observed_server_or_recipient")
  ) {
    const clauses = trimmed
      .split(/[，,；;。.\n]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    const ALL_PERMISSION_SCOPES: readonly PermissionScopeKey[] = [
      "location",
      "camera",
      "notifications",
    ];
    const pendingPerms = new Set<PermissionScopeKey>();
    const unregrantedPerms = new Set<PermissionScopeKey>();
    let sawAnyDenied = false;

    for (const clause of clauses) {
      if (
        PERM_PERSISTENT_DENIAL_REGEX.test(clause) ||
        PERM_DENIAL_META_FAILURE_REGEX.test(clause)
      ) {
        return true;
      }
      const mentioned = extractMentionedPermissions(clause);
      const hasDenied = PERM_DENIED_VERB_REGEX.test(clause);
      const hasRegrant = PERM_REGRANT_VERB_REGEX.test(clause);

      if (!hasDenied && !hasRegrant) {
        if (
          matchesGeneralNegativeClause(
            clause,
            true,
            options?.scenario,
            options?.field,
          )
        ) {
          return true;
        }
        if (mentioned.size > 0) {
          for (const p of mentioned) {
            pendingPerms.add(p);
          }
        }
        continue;
      }

      const carriedPendingPerms = new Set<PermissionScopeKey>(pendingPerms);
      const effectivePerms = new Set<PermissionScopeKey>([
        ...carriedPendingPerms,
        ...mentioned,
      ]);
      pendingPerms.clear();

      if (hasDenied) {
        sawAnyDenied = true;
        const fwdMatch = PERM_FORWARD_TRANSITION_SPLIT_REGEX.exec(clause);
        const revMatch = PERM_REVERSE_TRANSITION_SPLIT_REGEX.exec(clause);
        if (hasRegrant && fwdMatch) {
          const before = clause.slice(0, fwdMatch.index);
          const after = clause.slice(fwdMatch.index + fwdMatch[0].length);
          if (
            PERM_DENIED_VERB_REGEX.test(before) &&
            PERM_REGRANT_VERB_REGEX.test(after) &&
            !PERM_DENIED_VERB_REGEX.test(after) &&
            !matchesGeneralNegativeClause(
              after,
              true,
              options?.scenario,
              options?.field,
            )
          ) {
            const beforeWithPending = new Set<PermissionScopeKey>([
              ...carriedPendingPerms,
              ...extractMentionedPermissions(before),
            ]);
            const afterPerms = extractMentionedPermissions(after);
            const deniedSet =
              beforeWithPending.size > 0
                ? beforeWithPending
                : new Set<PermissionScopeKey>(ALL_PERMISSION_SCOPES);
            for (const p of deniedSet) {
              unregrantedPerms.add(p);
            }
            if (afterPerms.size > 0) {
              for (const p of afterPerms) {
                unregrantedPerms.delete(p);
              }
            } else if (
              !/\b(?:only|partially|partial|incomplete)\b|僅|只|部分/i.test(
                after,
              )
            ) {
              for (const p of deniedSet) {
                unregrantedPerms.delete(p);
              }
            }
            continue;
          }
        }
        if (hasRegrant && revMatch) {
          const before = clause.slice(0, revMatch.index);
          const after = clause.slice(revMatch.index + revMatch[0].length);
          if (
            PERM_REGRANT_VERB_REGEX.test(before) &&
            !PERM_DENIED_VERB_REGEX.test(before) &&
            PERM_DENIED_VERB_REGEX.test(after) &&
            !PERM_REGRANT_VERB_REGEX.test(after) &&
            !matchesGeneralNegativeClause(
              before,
              true,
              options?.scenario,
              options?.field,
            )
          ) {
            const regrantPerms = new Set<PermissionScopeKey>([
              ...carriedPendingPerms,
              ...extractMentionedPermissions(before),
            ]);
            const deniedAfterPerms = extractMentionedPermissions(after);
            const afterDeniesAll =
              /\b(?:all\b|permissions\b)/i.test(after) ||
              /(?:全部|所有|各項|三項)權限/.test(after);
            const beforeRestrictive = /\b(?:only|just|solely)\b|僅|只/i.test(
              before,
            );
            const deniedSet =
              deniedAfterPerms.size > 0
                ? deniedAfterPerms
                : afterDeniesAll || beforeRestrictive
                  ? new Set<PermissionScopeKey>(ALL_PERMISSION_SCOPES)
                  : regrantPerms.size > 0
                    ? regrantPerms
                    : new Set<PermissionScopeKey>(ALL_PERMISSION_SCOPES);
            for (const p of deniedSet) {
              unregrantedPerms.add(p);
            }
            if (regrantPerms.size > 0) {
              for (const p of regrantPerms) {
                unregrantedPerms.delete(p);
              }
            } else {
              for (const p of deniedSet) {
                unregrantedPerms.delete(p);
              }
            }
            continue;
          }
        }
        if (!hasRegrant && fwdMatch) {
          const before = clause.slice(0, fwdMatch.index);
          const after = clause.slice(fwdMatch.index + fwdMatch[0].length);
          if (
            PERM_DENIED_VERB_REGEX.test(before) &&
            !PERM_DENIED_VERB_REGEX.test(after)
          ) {
            const beforeWithPending = new Set<PermissionScopeKey>([
              ...carriedPendingPerms,
              ...extractMentionedPermissions(before),
            ]);
            const deniedTargets =
              beforeWithPending.size > 0
                ? beforeWithPending
                : ALL_PERMISSION_SCOPES;
            for (const p of deniedTargets) {
              unregrantedPerms.add(p);
            }
            for (const p of extractMentionedPermissions(after)) {
              pendingPerms.add(p);
            }
            continue;
          }
        }
        const deniedTargets =
          effectivePerms.size > 0 ? effectivePerms : ALL_PERMISSION_SCOPES;
        for (const p of deniedTargets) {
          unregrantedPerms.add(p);
        }
        continue;
      }

      if (hasRegrant) {
        if (
          matchesGeneralNegativeClause(
            clause,
            true,
            options?.scenario,
            options?.field,
          )
        ) {
          return true;
        }
        if (effectivePerms.size > 0) {
          for (const p of effectivePerms) {
            unregrantedPerms.delete(p);
          }
        } else {
          unregrantedPerms.clear();
        }
      }
    }

    if (sawAnyDenied) {
      return unregrantedPerms.size > 0;
    }
  }
  if (
    !isJsonLike &&
    options?.scenario === "offline_sos_recovery_and_settlement" &&
    (options.field === "observed_server_or_recipient" ||
      options.field === "observed_client")
  ) {
    const clauses = trimmed
      .split(/[，,；;。.\n]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    const offlinePhaseFlags = clauses.map((clause) =>
      isOfflineUnreceivedPhaseClause(clause),
    );
    const lastOfflineIdx = offlinePhaseFlags.lastIndexOf(true);
    if (lastOfflineIdx >= 0) {
      for (let i = 0; i < clauses.length; i += 1) {
        if (
          !offlinePhaseFlags[i] &&
          matchesGeneralNegativeClause(
            clauses[i]!,
            true,
            options?.scenario,
            options?.field,
          )
        ) {
          return true;
        }
      }
      const postClauses = clauses.slice(lastOfflineIdx + 1);
      if (options.field === "observed_server_or_recipient") {
        const hasReceiptOrAck = postClauses.some((clause) =>
          /(?:已簽收|實收|已收(?:到)?|已回執|已確認|已送達|\b(?:acked|acknowledged|received|confirmed|delivered)\b)/i.test(
            clause,
          ),
        );
        const hasSettled = postClauses.some((clause) =>
          /(?:已結清|並結清|簽收並結清|結清完成|已完成結清|\bsettled\b)/i.test(
            clause,
          ),
        );
        return !(hasReceiptOrAck && hasSettled);
      }
      const hasPostRecoveryPositive = postClauses.some((clause) =>
        isPostRecoveryPositiveSosClause(clause),
      );
      return !hasPostRecoveryPositive;
    }
  }
  const textForGeneralCheck =
    isJsonLike &&
    options?.scenario === "offline_sos_recovery_and_settlement" &&
    (options.field === "observed_server_or_recipient" ||
      options.field === "observed_client")
      ? scrubValidSosAttachmentScanHistoryForTextCheck(trimmed)
      : trimmed;
  return matchesGeneralNegativeClause(
    textForGeneralCheck,
    !isJsonLike,
    options?.scenario,
    options?.field,
  );
}

function looksLikeStructuredJson(trimmed: string): boolean {
  return (
    trimmed.startsWith("{") ||
    /^\[\s*(?:\{|\[|"|-?\d|true\b|false\b|null\b|\])/.test(trimmed)
  );
}

interface ParsedStructuredObservation {
  isJsonLike: boolean;
  valid: boolean;
  root: unknown;
  payload: unknown;
  envelopeError: string | null;
  hasMetaTimestamp: boolean;
  metaTimestampRaw: unknown;
}

function unwrapStructuredApiEnvelope(
  root: unknown,
): ParsedStructuredObservation {
  if (!isRecord(root) && !Array.isArray(root)) {
    return {
      isJsonLike: true,
      valid: false,
      root: null,
      payload: null,
      envelopeError: "malformed_structured_json",
      hasMetaTimestamp: false,
      metaTimestampRaw: undefined,
    };
  }
  if (isRecord(root)) {
    const metaRec = isRecord(root.meta) ? root.meta : null;
    if ("meta" in root && root.meta !== undefined && metaRec === null) {
      return {
        isJsonLike: true,
        valid: false,
        root,
        payload: null,
        envelopeError: "invalid_api_meta",
        hasMetaTimestamp: false,
        metaTimestampRaw: undefined,
      };
    }
    const hasMetaTimestamp = Boolean(metaRec && "timestamp" in metaRec);
    const metaTimestampRaw = hasMetaTimestamp ? metaRec?.timestamp : undefined;
    if (metaRec !== null) {
      const seenMetaReqNorm = new Set<string>();
      for (const [mk, mv] of Object.entries(metaRec)) {
        if (
          mv !== undefined &&
          canonicalizeKeyForComparison(mk) === "request_id"
        ) {
          if (typeof mv !== "string" || mv.trim() === "") {
            return {
              isJsonLike: true,
              valid: false,
              root,
              payload: null,
              envelopeError: "invalid_api_meta_request_id",
              hasMetaTimestamp,
              metaTimestampRaw,
            };
          }
          seenMetaReqNorm.add(
            typeof mv === "string"
              ? `str:${mv.trim().toLowerCase()}`
              : `other:${typeof mv}:${String(mv)}`,
          );
        }
      }
      if (seenMetaReqNorm.size > 1) {
        return {
          isJsonLike: true,
          valid: false,
          root,
          payload: null,
          envelopeError: "conflicting_api_meta_request_id",
          hasMetaTimestamp,
          metaTimestampRaw,
        };
      }
    }
    if (
      "error" in root &&
      root.error !== null &&
      root.error !== undefined &&
      root.error !== false
    ) {
      return {
        isJsonLike: true,
        valid: false,
        root,
        payload: null,
        envelopeError: "api_error_envelope",
        hasMetaTimestamp,
        metaTimestampRaw,
      };
    }
    if (
      hasErrorHttpStatusCode(root) ||
      (metaRec !== null && hasErrorHttpStatusCode(metaRec))
    ) {
      return {
        isJsonLike: true,
        valid: false,
        root,
        payload: null,
        envelopeError: "api_error_status_code",
        hasMetaTimestamp,
        metaTimestampRaw,
      };
    }
    if ("data" in root) {
      if (isRecord(root.data)) {
        if (Object.keys(root.data).length === 0) {
          return {
            isJsonLike: true,
            valid: false,
            root,
            payload: null,
            envelopeError: "empty_api_envelope_data",
            hasMetaTimestamp,
            metaTimestampRaw,
          };
        }
        return {
          isJsonLike: true,
          valid: true,
          root,
          payload: root.data,
          envelopeError: null,
          hasMetaTimestamp,
          metaTimestampRaw,
        };
      }
      if (Array.isArray(root.data)) {
        if (root.data.length === 0) {
          return {
            isJsonLike: true,
            valid: false,
            root,
            payload: null,
            envelopeError: "empty_api_envelope_data",
            hasMetaTimestamp,
            metaTimestampRaw,
          };
        }
        return {
          isJsonLike: true,
          valid: true,
          root,
          payload: root.data,
          envelopeError: null,
          hasMetaTimestamp,
          metaTimestampRaw,
        };
      }
      return {
        isJsonLike: true,
        valid: false,
        root,
        payload: null,
        envelopeError: "invalid_api_envelope_data",
        hasMetaTimestamp,
        metaTimestampRaw,
      };
    }
    return {
      isJsonLike: true,
      valid: true,
      root,
      payload: root,
      envelopeError: null,
      hasMetaTimestamp,
      metaTimestampRaw,
    };
  }
  if (root.length === 0) {
    return {
      isJsonLike: true,
      valid: false,
      root,
      payload: null,
      envelopeError: "empty_structured_payload",
      hasMetaTimestamp: false,
      metaTimestampRaw: undefined,
    };
  }
  return {
    isJsonLike: true,
    valid: true,
    root,
    payload: root,
    envelopeError: null,
    hasMetaTimestamp: false,
    metaTimestampRaw: undefined,
  };
}

function tryParseStructuredJsonObservation(
  value: string,
): ParsedStructuredObservation {
  const trimmed = value.trim();
  if (!looksLikeStructuredJson(trimmed)) {
    return {
      isJsonLike: false,
      valid: true,
      root: null,
      payload: null,
      envelopeError: null,
      hasMetaTimestamp: false,
      metaTimestampRaw: undefined,
    };
  }
  let root: unknown;
  try {
    root = JSON.parse(trimmed);
  } catch {
    return {
      isJsonLike: true,
      valid: false,
      root: null,
      payload: null,
      envelopeError: "malformed_structured_json",
      hasMetaTimestamp: false,
      metaTimestampRaw: undefined,
    };
  }
  return unwrapStructuredApiEnvelope(root);
}

const EMBEDDED_UNPARSEABLE_JSON_FRAGMENT_REGEX =
  /(?:^|[\s:;=(\n\r])(?:\{\s*(?:"|[A-Za-z0-9_$]+\s*:|\})|\[\s*(?:\{|\[|"))/;

function hasUnparseableEmbeddedJsonFragment(
  text: string,
  spans: ReadonlyArray<{ start: number; end: number; parsed: unknown }>,
  maxSpans = 32,
): boolean {
  let remainder = "";
  let cursor = 0;
  for (const span of spans) {
    remainder += `${text.slice(cursor, span.start)} `;
    cursor = span.end;
  }
  remainder += text.slice(cursor);
  if (
    spans.length >= maxSpans &&
    (remainder.includes("{") || remainder.includes("["))
  ) {
    return true;
  }
  return EMBEDDED_UNPARSEABLE_JSON_FRAGMENT_REGEX.test(remainder);
}

function isApiEnvelopeObservation(obs: ParsedStructuredObservation): boolean {
  return (
    isRecord(obs.root) &&
    (obs.root !== obs.payload ||
      "data" in obs.root ||
      "meta" in obs.root ||
      "error" in obs.root)
  );
}

function extractStructuredObservationsFromText(value: string): {
  mode: "none" | "whole" | "embedded";
  observations: ParsedStructuredObservation[];
  hasUnparseableFragment: boolean;
} {
  const trimmed = value.trim();
  if (looksLikeStructuredJson(trimmed)) {
    return {
      mode: "whole",
      observations: [tryParseStructuredJsonObservation(trimmed)],
      hasUnparseableFragment: false,
    };
  }
  if (trimmed.includes("{") || trimmed.includes("[")) {
    const spans = findTopLevelJsonSpans(trimmed, 32);
    const hasUnparseableFragment = hasUnparseableEmbeddedJsonFragment(
      trimmed,
      spans,
      32,
    );
    if (spans.length === 0 && !hasUnparseableFragment) {
      return {
        mode: "none",
        observations: [],
        hasUnparseableFragment: false,
      };
    }
    return {
      mode: "embedded",
      observations: spans.map((span) =>
        unwrapStructuredApiEnvelope(span.parsed),
      ),
      hasUnparseableFragment,
    };
  }
  return {
    mode: "none",
    observations: [],
    hasUnparseableFragment: false,
  };
}

function extractValidStructuredObservationsFromString(
  value: string,
): ParsedStructuredObservation[] {
  const extracted = extractStructuredObservationsFromText(value);
  if (extracted.mode === "none") {
    return [];
  }
  return extracted.observations.filter(
    (obs) => obs.isJsonLike && obs.valid && obs.payload !== null,
  );
}

function isTimestampInWindows(
  tsUs: bigint,
  utcStartUs: bigint | null,
  utcEndUs: bigint | null,
  devWindowStartUs: bigint | null,
  devWindowEndUs: bigint | null,
): boolean {
  if (utcStartUs !== null && tsUs < utcStartUs) {
    return false;
  }
  if (utcEndUs !== null && tsUs > utcEndUs) {
    return false;
  }
  if (devWindowStartUs !== null && tsUs < devWindowStartUs) {
    return false;
  }
  if (devWindowEndUs !== null && tsUs > devWindowEndUs) {
    return false;
  }
  return true;
}

interface SosTimelineContext {
  emittedUs: bigint | null;
  ingestedUs: bigint | null;
  ackedUs: bigint | null;
  settledUs: bigint | null;
}

interface StructuredObservationContext {
  opsDetail?: OpsDetail | null | undefined;
  platform: NativePlatform;
  deviceAlias: string;
  os: string;
  buildReceiptRef: string;
  sourceSha: string | null;
  observedRuntimeSha: string | null;
  liveCandidateSha: string | null;
  isolatedSosRecipientRef: string;
  scenario: LifecycleScenarioName;
  expectedTaskRef: string;
  utcStartUs: bigint | null;
  utcEndUs: bigint | null;
  devWindowStartUs: bigint | null;
  devWindowEndUs: bigint | null;
  field: "observed_client" | "observed_server_or_recipient";
  navAcceptedAtUs?: bigint | null | undefined;
  sosTimeline?: SosTimelineContext | undefined;
  pushDeliveredAtUs?: bigint | null | undefined;
  pushReceivedAtUs?: bigint | null | undefined;
}

function findScenarioBindingMetadataMismatch(
  obj: Record<string, unknown>,
  expected: {
    platform: NativePlatform;
    deviceAlias: string;
    scenario: LifecycleScenarioName;
    sourceSha: string | null;
    observedRuntimeSha: string | null;
    os: string;
    buildReceiptRef: string;
    syntheticTaskEventRef: string;
    liveCandidateSha: string | null;
    isolatedSosRecipientRef?: string | null | undefined;
  },
): string | null {
  const checkOptionalStringMatch = (
    keys: readonly string[],
    expectedVal: string | null,
    transform?: (s: string) => string,
  ): boolean => {
    for (const key of keys) {
      if (key in obj && obj[key] !== undefined) {
        if (expectedVal === null || typeof obj[key] !== "string") {
          return false;
        }
        const actual = transform ? transform(obj[key].trim()) : obj[key].trim();
        if (actual !== expectedVal) {
          return false;
        }
      }
    }
    return true;
  };
  if (
    !checkOptionalStringMatch(["platform"], expected.platform, (s) =>
      s.toUpperCase(),
    )
  ) {
    return "platform";
  }
  if (
    !checkOptionalStringMatch(captureAliases.device_alias, expected.deviceAlias)
  ) {
    return "device_alias";
  }
  if (!checkOptionalStringMatch(["scenario"], expected.scenario)) {
    return "scenario";
  }
  if (
    !checkOptionalStringMatch(captureAliases.source_SHA, expected.sourceSha)
  ) {
    return "source_SHA";
  }
  if (
    !checkOptionalStringMatch(
      captureAliases.observed_runtime_SHA,
      expected.observedRuntimeSha,
    )
  ) {
    return "observed_runtime_SHA";
  }
  if (!checkOptionalStringMatch(["OS", "os"], expected.os)) {
    return "OS";
  }
  if (
    !checkOptionalStringMatch(
      captureAliases.build_receipt_ref,
      expected.buildReceiptRef,
    )
  ) {
    return "build_receipt_ref";
  }
  if (
    !checkOptionalStringMatch(
      captureAliases.synthetic_task_event_ref,
      expected.syntheticTaskEventRef,
    )
  ) {
    return "synthetic_task_event_ref";
  }
  if (
    !checkOptionalStringMatch(
      ["live_candidate_sha", "liveCandidateSha", "live_candidate_SHA"],
      expected.liveCandidateSha,
    )
  ) {
    return "live_candidate_sha";
  }
  if (
    !checkOptionalStringMatch(
      ["event_ref", "eventRef"],
      expected.syntheticTaskEventRef,
    )
  ) {
    return "event_ref";
  }
  if (expected.scenario === "push_notification_delivery") {
    if (
      !checkOptionalStringMatch(
        ["push_event_id", "pushEventId", "event_id", "eventId"],
        expected.syntheticTaskEventRef,
      )
    ) {
      return "push_event_id";
    }
  } else if (expected.scenario === "offline_sos_recovery_and_settlement") {
    if (
      !checkOptionalStringMatch(
        ["sos_event_id", "sosEventId", "event_id", "eventId"],
        expected.syntheticTaskEventRef,
      )
    ) {
      return "sos_event_id";
    }
    if (
      expected.isolatedSosRecipientRef &&
      !checkOptionalStringMatch(
        [
          "isolated_recipient_ref",
          "isolatedRecipientRef",
          "recipient_ref",
          "recipientRef",
        ],
        expected.isolatedSosRecipientRef,
      )
    ) {
      return "isolated_recipient_ref";
    }
  } else if (SAME_ORDER_SCENARIOS.has(expected.scenario)) {
    const taskIdCandidates = [obj.taskId, obj.task_id].filter(
      (v) => v !== undefined,
    );
    if (taskIdCandidates.length > 0) {
      const normalizedTaskIds: string[] = [];
      for (const candidate of taskIdCandidates) {
        if (
          typeof candidate !== "string" ||
          !isValidReferenceId(candidate, { allowSyntheticTaskPrefix: true })
        ) {
          return "task_id";
        }
        normalizedTaskIds.push(candidate.trim());
      }
      if (new Set(normalizedTaskIds).size > 1) {
        return "task_id";
      }
    }
    const matchesTaskId =
      obj.taskId === expected.syntheticTaskEventRef ||
      obj.task_id === expected.syntheticTaskEventRef;
    if (
      !matchesTaskId &&
      !checkOptionalStringMatch(
        ["order_id", "orderId"],
        expected.syntheticTaskEventRef,
      )
    ) {
      return "order_id";
    }
  }
  return null;
}

const NON_NATIVE_PURE_ENTITY_WRAPPER_KEYS = new Set<string>([
  "payload",
  "push",
  "push_event",
  "notification",
  "sos",
  "sos_event",
  "trip",
  "result",
  "record",
  "item",
]);

const PURE_ENTITY_WRAPPER_KEYS = new Set<string>([
  "session",
  "binding",
  "device_binding",
  "task",
  "order",
  "trip",
  "push",
  "push_event",
  "notification",
  "sos",
  "sos_event",
  "event",
  "receipt",
  "payload",
  "result",
  "record",
  "item",
]);

function hasNonNativePureEntityWrapperRecord(
  obj: Record<string, unknown>,
): boolean {
  return Object.entries(obj).some(
    ([k, v]) =>
      isRecord(v) &&
      NON_NATIVE_PURE_ENTITY_WRAPPER_KEYS.has(canonicalizeKeyForComparison(k)),
  );
}

function collectStructuredPayloadContainers(
  root: Record<string, unknown>,
  extraNestedKeys: readonly string[] = [],
  maxDepth = 6,
): Record<string, unknown>[] {
  const containers: Record<string, unknown>[] = [];
  const visited = new Set<Record<string, unknown>>();
  const extraSet = new Set<string>(extraNestedKeys);
  const queue: Array<{ obj: Record<string, unknown>; depth: number }> = [
    { obj: root, depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.obj)) {
      continue;
    }
    visited.add(current.obj);
    containers.push(current.obj);
    if (current.depth >= maxDepth) {
      continue;
    }
    for (const [k, v] of Object.entries(current.obj)) {
      if (!isRecord(v) || visited.has(v)) {
        continue;
      }
      if (
        k === "data" ||
        extraSet.has(k) ||
        PURE_ENTITY_WRAPPER_KEYS.has(canonicalizeKeyForComparison(k))
      ) {
        queue.push({ obj: v, depth: current.depth + 1 });
      }
    }
  }
  return containers;
}

// Unlike scenario-specific payload validation, a receipt can appear anywhere
// in a retained response, including a list or an earlier event's history.
// Keep each nested envelope's metadata with its own data. A bare projection
// has no envelope (null), while data without metadata cannot borrow a request.
const SAME_HTTP_RESPONSE_CHILD_KEYS = new Set<string>([
  ...HTTP_RESPONSE_CONTAINER_KEYS,
  "data",
]);

function collectOpsLayers(
  layers: OpsResponseLayer[],
  source: Record<string, unknown>,
  {
    root = source,
    attachmentReadback,
  }: { root?: unknown; attachmentReadback?: unknown } = {},
): void {
  const visited = new Set<object>();
  const pending: Array<{
    value: unknown;
    parent: OpsResponseLayer["meta"];
    container: NonNullable<OpsResponseLayer["container"]>;
    opsDetail?: Record<string, unknown>;
    presenceSummary?: Record<string, unknown>;
    taskSummary?: Record<string, unknown>;
    enclosingCaptureConflict?: boolean;
    envelopeError?: boolean;
    envelopeErrorRequestId?: string | null;
    envelopeErrorRetryable?: boolean;
    fromEnvelopeData?: boolean;
    sameHttpResponse?: boolean;
    enclosingRequestIds: unknown[];
    enclosingResponseTimestamps: unknown[];
    enclosingBodylessHttpStatus?: boolean;
    observedAtUs: bigint | null;
  }> = [
    {
      value: root,
      parent: null,
      container: "other",
      enclosingRequestIds: [],
      enclosingResponseTimestamps: [],
      observedAtUs: null,
    },
  ];
  while (pending.length) {
    const current = pending.pop()!;
    const { value, parent, container } = current;
    if (typeof value === "string") {
      // Retained JSON can contradict a capture, never supply its required
      // instruction, banner or readback. Keep the full envelope (including
      // conflicting metadata) and the enclosing observation just as for objects.
      for (const { root } of extractStructuredObservationsFromText(value)
        .observations) {
        if (root) {
          pending.push({ ...current, value: root, fromEnvelopeData: false });
        }
      }
      continue;
    }
    if (!value || typeof value !== "object" || visited.has(value)) continue;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        pending.push({ ...current, value: item, fromEnvelopeData: false });
      }
      continue;
    }
    const obj = value as Record<string, unknown>;
    const isOpsDetailGroup =
      container === "ops_detail" || ("screen" in obj && "instruction" in obj);
    const ownMeta = isRecord(obj.meta) ? obj.meta : null;
    const meta = ownMeta ?? ("data" in obj ? {} : parent);
    const ownRequestId = getSingleExplicitRequestId(obj, ownMeta);
    const ownRequestValues: unknown[] = [
      ...("requestId" in obj ? [obj.requestId] : []),
      ...("request_id" in obj ? [obj.request_id] : []),
      ...(ownMeta
        ? [
            ...("requestId" in ownMeta ? [ownMeta.requestId] : []),
            ...("request_id" in ownMeta ? [ownMeta.request_id] : []),
          ]
        : []),
    ];
    if (ownMeta !== null && ownRequestValues.length === 0) {
      ownRequestValues.push(undefined);
    }
    const ownResponseTimestamps: unknown[] = [
      ...("timestamp" in obj && obj.timestamp !== undefined
        ? [obj.timestamp]
        : []),
      ...(ownMeta && "timestamp" in ownMeta && ownMeta.timestamp !== undefined
        ? [ownMeta.timestamp]
        : []),
    ];
    const nextEnclosingRequestIds = [
      ...current.enclosingRequestIds,
      ...ownRequestValues,
    ];
    const nextEnclosingResponseTimestamps = [
      ...current.enclosingResponseTimestamps,
      ...ownResponseTimestamps,
    ];
    const bodylessHttpStatus =
      current.enclosingBodylessHttpStatus === true ||
      hasBodylessSuccessHttpStatus(obj, ownMeta);
    const inheritedEnvelopeError =
      current.envelopeError === true &&
      (current.sameHttpResponse === true ||
        !(
          current.envelopeErrorRequestId != null &&
          ownRequestId !== null &&
          ownRequestId !== current.envelopeErrorRequestId
        ));
    const ownEnvelopeError = hasApiEnvelopeError(obj, ownMeta);
    const envelopeError = inheritedEnvelopeError || ownEnvelopeError;
    let envelopeErrorRequestId: string | null = null;
    if (envelopeError) {
      if (inheritedEnvelopeError) {
        envelopeErrorRequestId = current.envelopeErrorRequestId ?? null;
      } else {
        envelopeErrorRequestId = ownRequestId;
      }
    }
    const ownEnvelopeErrorRetryable =
      ownEnvelopeError && isRetryableApiEnvelopeError(obj, ownMeta);
    const inheritedEnvelopeErrorRetryable =
      inheritedEnvelopeError && current.envelopeErrorRetryable === true;
    const envelopeErrorRetryable = envelopeError
      ? (!inheritedEnvelopeError || inheritedEnvelopeErrorRetryable) &&
        (!ownEnvelopeError || ownEnvelopeErrorRetryable)
      : false;
    // Keep conflicting wrapper fields on this path only. A sibling may be
    // a different request, while a nested receipt cannot shed its provenance.
    const enclosingCaptureConflict =
      current.enclosingCaptureConflict || conflictsWithOpsCapture(obj, source);
    // A nested history cannot contain a write newer than its enclosing
    // observation, even when the history entry has no API metadata.
    let { observedAtUs } = current;
    for (const key of ["observed_at_utc", "observedAtUtc"]) {
      const time = parseUtcTimestampUs(obj[key]);
      if (time !== null && (observedAtUs === null || time < observedAtUs)) {
        observedAtUs = time;
      }
    }
    if (
      "actionReceipt" in obj ||
      "action_receipt" in obj ||
      "actionId" in obj ||
      "action_id" in obj ||
      "auditId" in obj ||
      "audit_id" in obj ||
      "banner" in obj ||
      isOpsDetailGroup ||
      container === "screen" ||
      container === "banner" ||
      "instructionId" in obj ||
      "instruction_id" in obj ||
      "taskId" in obj ||
      "task_id" in obj ||
      "orderId" in obj ||
      "order_id" in obj ||
      "orderDomain" in obj ||
      "order_domain" in obj ||
      "sourcePlatform" in obj ||
      "source_platform" in obj ||
      "platformCode" in obj ||
      "platform_code" in obj ||
      "bindingState" in obj ||
      "binding_state" in obj ||
      "canReceiveOrders" in obj ||
      "can_receive_orders" in obj ||
      "opsInstructions" in obj ||
      "ops_instructions" in obj ||
      (envelopeError &&
        ("requestId" in obj ||
          "request_id" in obj ||
          current.enclosingRequestIds.length > 0 ||
          (!envelopeErrorRetryable && envelopeErrorRequestId != null))) ||
      (meta &&
        ("requestId" in meta ||
          "request_id" in meta ||
          "actionReceipt" in meta ||
          "action_receipt" in meta))
    ) {
      layers.push({
        obj,
        meta,
        source,
        enclosingCaptureConflict,
        ...(envelopeError && { envelopeError }),
        ...(envelopeError &&
          envelopeErrorRequestId != null && { envelopeErrorRequestId }),
        ...(envelopeError &&
          envelopeErrorRetryable && { envelopeErrorRetryable }),
        ...(current.fromEnvelopeData && { fromEnvelopeData: true }),
        ...(current.enclosingRequestIds.length > 0 && {
          enclosingRequestIds: current.enclosingRequestIds,
        }),
        ...(current.enclosingResponseTimestamps.length > 0 && {
          enclosingResponseTimestamps: current.enclosingResponseTimestamps,
        }),
        ...(bodylessHttpStatus && { enclosingBodylessHttpStatus: true }),
        ...(current.opsDetail && { opsDetail: current.opsDetail }),
        ...(current.presenceSummary && {
          presenceSummary: current.presenceSummary,
        }),
        ...(current.taskSummary && { taskSummary: current.taskSummary }),
        container:
          obj === attachmentReadback
            ? "readback"
            : isOpsDetailGroup
              ? "ops_detail"
              : container,
        observedAtUs,
      });
    }
    for (const [key, child] of Object.entries(obj)) {
      // The canonical readback is validated directly and belongs to the
      // capture, independently of any query envelope beside it.
      if (
        (key === "ops_action" && obj === attachmentReadback) ||
        (key === "ops_detail" && obj === source) ||
        key === "meta" ||
        key === "actionReceipt" ||
        key === "action_receipt"
      ) {
        continue;
      }
      if (
        (child && typeof child === "object") ||
        (typeof child === "string" &&
          (child.includes("{") || child.includes("[")))
      ) {
        const isSameHttpResponseChild = SAME_HTTP_RESPONSE_CHILD_KEYS.has(key);
        pending.push({
          value: child,
          parent: key === "server_readback" ? null : meta,
          container:
            key === "data" || key === "task" || key === "order"
              ? "resource"
              : key === "ops_detail" || key === "opsDetail"
                ? "ops_detail"
                : key === "screen" || key === "banner"
                  ? key
                  : "other",
          ...((key === "screen" || key === "banner") &&
            (isOpsDetailGroup || "instruction" in obj || current.opsDetail) && {
              opsDetail:
                isOpsDetailGroup || "instruction" in obj
                  ? obj
                  : current.opsDetail,
            }),
          // The driver app merges both sets of presence records. Adapter
          // health belongs to the summary, never to an independent query.
          ...((key === "presences" ||
            key === "bindablePlatforms" ||
            key === "bindable_platforms") && { presenceSummary: obj }),
          // Only direct task views can explain an instruction on this list.
          ...((key === "items" || key === "tasks") && { taskSummary: obj }),
          enclosingCaptureConflict,
          envelopeError: key === "server_readback" ? false : envelopeError,
          envelopeErrorRequestId:
            key === "server_readback" ? null : envelopeErrorRequestId,
          envelopeErrorRetryable:
            key === "server_readback" ? false : envelopeErrorRetryable,
          fromEnvelopeData:
            key === "data" &&
            ownMeta !== null &&
            isRecord(child) &&
            !bodylessHttpStatus,
          sameHttpResponse: isSameHttpResponseChild,
          enclosingRequestIds: isSameHttpResponseChild
            ? nextEnclosingRequestIds
            : [],
          enclosingResponseTimestamps: isSameHttpResponseChild
            ? nextEnclosingResponseTimestamps
            : [],
          enclosingBodylessHttpStatus: isSameHttpResponseChild
            ? bodylessHttpStatus
            : false,
          observedAtUs,
        });
      }
    }
  }
}

function extractPushTimestampValues(
  value: unknown,
  keys: readonly string[],
): bigint[] {
  if (typeof value === "string") {
    const timestamps = new Set<bigint>();
    for (const obs of extractValidStructuredObservationsFromString(value)) {
      for (const ts of extractPushTimestampValues(obs.payload, keys)) {
        timestamps.add(ts);
      }
    }
    return Array.from(timestamps);
  }
  const target: unknown = value;
  if (!isRecord(target)) {
    return [];
  }
  const timestamps = new Set<bigint>();
  const containers = collectStructuredPayloadContainers(
    target,
    ["push_detail", "pushDetail"],
    6,
  );
  for (const container of containers) {
    for (const key of keys) {
      const ts = parseUtcTimestampUs(container[key]);
      if (ts !== null) {
        timestamps.add(ts);
      }
    }
  }
  return Array.from(timestamps);
}

const PUSH_DELIVERED_AT_KEYS = [
  "deliveredAt",
  "delivered_at",
  "delivered_at_utc",
  "deliveredAtUtc",
] as const;

const PUSH_RECEIVED_AT_KEYS = [
  "receivedAt",
  "received_at",
  "received_at_utc",
  "receivedAtUtc",
] as const;

function extractPushDeliveredAtUs(value: unknown): bigint[] {
  return extractPushTimestampValues(value, PUSH_DELIVERED_AT_KEYS);
}

function extractPushReceivedAtUs(value: unknown): bigint[] {
  return extractPushTimestampValues(value, PUSH_RECEIVED_AT_KEYS);
}

function isValidPhotoEntry(entry: unknown): boolean {
  if (typeof entry === "string") {
    return (
      isValidSha64(entry.trim().toLowerCase()) ||
      isValidReferenceId(entry, { allowSyntheticTaskPrefix: true })
    );
  }
  if (!isRecord(entry)) {
    return false;
  }
  const refVal =
    entry.id ??
    entry.photoId ??
    entry.photo_id ??
    entry.ref ??
    entry.photoRef ??
    entry.photo_ref ??
    entry.url;
  const hashVal =
    entry.sha256 ?? entry.photoSha256 ?? entry.photo_sha256 ?? entry.hash;
  const hasRef = refVal !== undefined;
  const hasHash = hashVal !== undefined;
  if (!hasRef && !hasHash) {
    return false;
  }
  if (
    hasRef &&
    !isValidReferenceId(refVal, { allowSyntheticTaskPrefix: true })
  ) {
    return false;
  }
  if (
    hasHash &&
    (typeof hashVal !== "string" || !isValidSha64(hashVal.trim().toLowerCase()))
  ) {
    return false;
  }
  return true;
}

interface ExtractedProofRequirementsSummary {
  present: boolean;
  minPhotoCount: number | null;
  signoffRequired: boolean | null;
  expenseProofRequired: boolean | null;
}

function emptyProofRequirements(): ExtractedProofRequirementsSummary {
  return {
    present: false,
    minPhotoCount: null,
    signoffRequired: null,
    expenseProofRequired: null,
  };
}

function mergeProofRequirements(
  reqs: ReadonlyArray<ExtractedProofRequirementsSummary>,
): ExtractedProofRequirementsSummary {
  const out = emptyProofRequirements();
  for (const r of reqs) {
    if (!r.present) {
      continue;
    }
    out.present = true;
    if (out.minPhotoCount === null && r.minPhotoCount !== null) {
      out.minPhotoCount = r.minPhotoCount;
    }
    if (out.signoffRequired === null && r.signoffRequired !== null) {
      out.signoffRequired = r.signoffRequired;
    }
    if (out.expenseProofRequired === null && r.expenseProofRequired !== null) {
      out.expenseProofRequired = r.expenseProofRequired;
    }
  }
  return out;
}

interface ExtractedProofPhotoArtifacts {
  photoRefs: Set<string>;
  photoHashes: Set<string>;
  photoRefHashPairs: Map<string, Set<string>>;
  signatureIds: Set<string>;
  hasExplicitNullSignature: boolean;
  expenseItems: Map<string, number>;
  expenseAttachmentIds: Set<string>;
  hasExpenseItemsField: boolean;
  hasProofObject: boolean;
  hasOrderObject: boolean;
  proofRequirements: ExtractedProofRequirementsSummary;
  hasInternalConflict: boolean;
}

function addPhotoRefHashPair(
  pairs: Map<string, Set<string>>,
  ref: string,
  hash: string,
): void {
  let set = pairs.get(ref);
  if (!set) {
    set = new Set<string>();
    pairs.set(ref, set);
  }
  set.add(hash);
}

function addProofPhotoItem(
  item: unknown,
  out: ExtractedProofPhotoArtifacts,
): void {
  if (typeof item === "string") {
    const trimmed = item.trim();
    if (!trimmed) {
      return;
    }
    const lower = trimmed.toLowerCase();
    if (isValidSha64(lower)) {
      out.photoHashes.add(lower);
    } else if (
      isValidReferenceId(trimmed, { allowSyntheticTaskPrefix: true })
    ) {
      out.photoRefs.add(trimmed.toLowerCase());
    }
    return;
  }
  if (!isRecord(item)) {
    return;
  }
  const itemRefs: string[] = [];
  const itemHashes: string[] = [];
  for (const refKey of [
    "id",
    "photoId",
    "photo_id",
    "ref",
    "photoRef",
    "photo_ref",
  ] as const) {
    const v = item[refKey];
    if (
      typeof v === "string" &&
      isValidReferenceId(v, { allowSyntheticTaskPrefix: true })
    ) {
      const normRef = v.trim().toLowerCase();
      out.photoRefs.add(normRef);
      itemRefs.push(normRef);
    }
  }
  for (const hashKey of [
    "sha256",
    "photoSha256",
    "photo_sha256",
    "hash",
  ] as const) {
    const h = item[hashKey];
    if (typeof h === "string" && isValidSha64(h.trim().toLowerCase())) {
      const normHash = h.trim().toLowerCase();
      out.photoHashes.add(normHash);
      itemHashes.push(normHash);
    }
  }
  for (const ref of itemRefs) {
    for (const hash of itemHashes) {
      addPhotoRefHashPair(out.photoRefHashPairs, ref, hash);
    }
  }
}

function extractDirectProofFieldsFromSource(
  src: Record<string, unknown>,
  out: ExtractedProofPhotoArtifacts,
): void {
  for (const arrKey of [
    "photos",
    "photoRefs",
    "photo_refs",
    "attachments",
  ] as const) {
    const arr = src[arrKey];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        addProofPhotoItem(item, out);
      }
    }
  }
  const singleRefs: string[] = [];
  const singleHashes: string[] = [];
  for (const singleKey of [
    "photoId",
    "photo_id",
    "photoRef",
    "photo_ref",
  ] as const) {
    const v = src[singleKey];
    if (
      typeof v === "string" &&
      isValidReferenceId(v, { allowSyntheticTaskPrefix: true })
    ) {
      const normRef = v.trim().toLowerCase();
      out.photoRefs.add(normRef);
      singleRefs.push(normRef);
    }
  }
  for (const hashKey of [
    "sha256",
    "photoSha256",
    "photo_sha256",
    "attachmentSha256",
    "attachment_sha256",
  ] as const) {
    const h = src[hashKey];
    if (typeof h === "string" && isValidSha64(h.trim().toLowerCase())) {
      const normHash = h.trim().toLowerCase();
      out.photoHashes.add(normHash);
      singleHashes.push(normHash);
    }
  }
  if (singleRefs.length === 1 && singleHashes.length === 1) {
    addPhotoRefHashPair(
      out.photoRefHashPairs,
      singleRefs[0]!,
      singleHashes[0]!,
    );
  }
  for (const hashArrKey of ["photoHashes", "photo_hashes"] as const) {
    const arr = src[hashArrKey];
    if (Array.isArray(arr)) {
      for (const h of arr) {
        if (typeof h === "string" && isValidSha64(h.trim().toLowerCase())) {
          out.photoHashes.add(h.trim().toLowerCase());
        }
      }
    }
  }
  if ("signatureId" in src || "signature_id" in src) {
    const rawSig = "signatureId" in src ? src.signatureId : src.signature_id;
    if (rawSig === null) {
      out.hasExplicitNullSignature = true;
    } else if (
      typeof rawSig === "string" &&
      isValidReferenceId(rawSig, { allowSyntheticTaskPrefix: true })
    ) {
      out.signatureIds.add(rawSig.trim().toLowerCase());
    }
  }
  if ("expenseItems" in src || "expense_items" in src) {
    const rawExp = "expenseItems" in src ? src.expenseItems : src.expense_items;
    if (Array.isArray(rawExp)) {
      out.hasExpenseItemsField = true;
      if (out.expenseItems.size === 0) {
        for (const exp of rawExp) {
          if (!isRecord(exp)) {
            continue;
          }
          const expType =
            typeof exp.type === "string" ? exp.type.trim().toLowerCase() : "";
          const rawAmt =
            "amountMinor" in exp ? exp.amountMinor : exp.amount_minor;
          const rawAtt =
            "attachmentId" in exp ? exp.attachmentId : exp.attachment_id;
          if (
            expType &&
            typeof rawAmt === "number" &&
            Number.isInteger(rawAmt) &&
            typeof rawAtt === "string" &&
            rawAtt.trim() !== ""
          ) {
            const normAtt = rawAtt.trim().toLowerCase();
            const key = `${expType}|${rawAmt}|${normAtt}`;
            out.expenseItems.set(key, (out.expenseItems.get(key) ?? 0) + 1);
            if (
              isValidReferenceId(rawAtt, { allowSyntheticTaskPrefix: true })
            ) {
              out.expenseAttachmentIds.add(normAtt);
            }
          }
        }
      }
    }
  }
}

function createEmptyProofArtifacts(): ExtractedProofPhotoArtifacts {
  return {
    photoRefs: new Set<string>(),
    photoHashes: new Set<string>(),
    photoRefHashPairs: new Map<string, Set<string>>(),
    signatureIds: new Set<string>(),
    hasExplicitNullSignature: false,
    expenseItems: new Map<string, number>(),
    expenseAttachmentIds: new Set<string>(),
    hasExpenseItemsField: false,
    hasProofObject: false,
    hasOrderObject: false,
    proofRequirements: emptyProofRequirements(),
    hasInternalConflict: false,
  };
}

function hasAnyDirectNullOrEmptyProof(
  container: Record<string, unknown>,
): boolean {
  if ("proof" in container) {
    const p = container.proof;
    if (!isRecord(p) || !Array.isArray(p.photos) || p.photos.length === 0) {
      return true;
    }
  }
  if ("photos" in container) {
    if (!Array.isArray(container.photos) || container.photos.length === 0) {
      return true;
    }
  }
  return false;
}

function extractSingleContainerProofArtifacts(
  container: Record<string, unknown>,
): ExtractedProofPhotoArtifacts {
  const out = createEmptyProofArtifacts();
  const rawReq = container.proofRequirements ?? container.proof_requirements;
  if (isRecord(rawReq)) {
    out.proofRequirements.present = true;
    const rawMinPhoto = rawReq.minPhotoCount ?? rawReq.min_photo_count;
    if (
      typeof rawMinPhoto === "number" &&
      Number.isInteger(rawMinPhoto) &&
      rawMinPhoto >= 0
    ) {
      out.proofRequirements.minPhotoCount = rawMinPhoto;
    }
    const rawSignoff = rawReq.signoffRequired ?? rawReq.signoff_required;
    if (typeof rawSignoff === "boolean") {
      out.proofRequirements.signoffRequired = rawSignoff;
    }
    const rawExpenseReq =
      rawReq.expenseProofRequired ?? rawReq.expense_proof_required;
    if (typeof rawExpenseReq === "boolean") {
      out.proofRequirements.expenseProofRequired = rawExpenseReq;
    }
  }
  const proofObj = isRecord(container.proof) ? container.proof : null;
  if (
    proofObj ||
    Array.isArray(container.photos) ||
    Array.isArray(container.expenseItems) ||
    Array.isArray(container.expense_items) ||
    typeof container.signatureId === "string" ||
    typeof container.signature_id === "string"
  ) {
    out.hasProofObject = true;
  }
  if (proofObj) {
    const proofPart = createEmptyProofArtifacts();
    proofPart.hasProofObject = true;
    extractDirectProofFieldsFromSource(proofObj, proofPart);
    const directPart = createEmptyProofArtifacts();
    extractDirectProofFieldsFromSource(container, directPart);
    if (
      Array.isArray(container.photos) ||
      Array.isArray(container.expenseItems) ||
      Array.isArray(container.expense_items) ||
      typeof container.signatureId === "string" ||
      typeof container.signature_id === "string"
    ) {
      directPart.hasProofObject = true;
    }
    if (
      (directPart.hasProofObject ||
        directPart.photoRefs.size > 0 ||
        directPart.photoHashes.size > 0 ||
        directPart.signatureIds.size > 0 ||
        directPart.hasExplicitNullSignature ||
        directPart.hasExpenseItemsField) &&
      proofArtifactsConflict(proofPart, directPart)
    ) {
      out.hasInternalConflict = true;
    }
  }
  const sources = proofObj ? [proofObj, container] : [container];
  for (const src of sources) {
    extractDirectProofFieldsFromSource(src, out);
  }
  return out;
}

function mergeProofArtifactsInto(
  target: ExtractedProofPhotoArtifacts,
  src: ExtractedProofPhotoArtifacts,
): void {
  for (const ref of src.photoRefs) {
    target.photoRefs.add(ref);
  }
  for (const hash of src.photoHashes) {
    target.photoHashes.add(hash);
  }
  for (const [ref, hashes] of src.photoRefHashPairs) {
    for (const hash of hashes) {
      addPhotoRefHashPair(target.photoRefHashPairs, ref, hash);
    }
  }
  for (const sig of src.signatureIds) {
    target.signatureIds.add(sig);
  }
  if (src.hasExplicitNullSignature) {
    target.hasExplicitNullSignature = true;
  }
  if (!target.hasExpenseItemsField && src.hasExpenseItemsField) {
    target.hasExpenseItemsField = true;
    for (const [k, count] of src.expenseItems) {
      target.expenseItems.set(k, count);
    }
    for (const att of src.expenseAttachmentIds) {
      target.expenseAttachmentIds.add(att);
    }
  }
  if (src.hasProofObject) {
    target.hasProofObject = true;
  }
  if (src.hasOrderObject) {
    target.hasOrderObject = true;
  }
  target.proofRequirements = mergeProofRequirements([
    target.proofRequirements,
    src.proofRequirements,
  ]);
}

function extractProofPhotoArtifacts(
  value: unknown,
  includeEmbeddedProofDetail = true,
): ExtractedProofPhotoArtifacts {
  const out = createEmptyProofArtifacts();
  let target: unknown = value;
  if (typeof value === "string") {
    const extracted = extractStructuredObservationsFromText(value);
    if (extracted.mode === "none") {
      const hashMatches = value.match(/\b[0-9a-f]{64}\b/gi) ?? [];
      for (const h of hashMatches) {
        const lower = h.toLowerCase();
        if (isValidSha64(lower)) {
          out.photoHashes.add(lower);
        }
      }
      return out;
    }
    if (extracted.mode === "whole") {
      const parsedObs = extracted.observations[0];
      if (!parsedObs || !parsedObs.isJsonLike || !parsedObs.valid) {
        return out;
      }
      target = parsedObs.payload;
    } else {
      const segResults: Array<{
        artifacts: ExtractedProofPhotoArtifacts;
        hasProofCarrier: boolean;
        nullProofKind: "none" | "null_only" | "empty_or_invalid";
        observedAtUs: bigint | null;
        completedAtUs: bigint | null;
        isCompletedLocal: boolean;
      }> = [];
      for (const obs of extracted.observations) {
        if (!obs.isJsonLike || !obs.valid || !isRecord(obs.payload)) {
          continue;
        }
        const segArtifacts = extractProofPhotoArtifacts(
          obs.payload,
          includeEmbeddedProofDetail,
        );
        const nullProofKind = inspectNullOrEmptyProof(obs.payload);
        if (
          segArtifacts.hasInternalConflict ||
          hasInternalPhotoPairConflict(segArtifacts) ||
          nullProofKind === "empty_or_invalid"
        ) {
          out.hasInternalConflict = true;
        }
        const segTsUs = obs.hasMetaTimestamp
          ? parseUtcTimestampUs(obs.metaTimestampRaw)
          : null;
        const segMeta = extractSameOrderTaskMetadata(obs.payload, segTsUs);
        const hasProofCarrier =
          segArtifacts.hasProofObject ||
          segArtifacts.photoRefs.size > 0 ||
          segArtifacts.photoHashes.size > 0 ||
          segArtifacts.signatureIds.size > 0 ||
          segArtifacts.hasExplicitNullSignature ||
          segArtifacts.hasExpenseItemsField;
        segResults.push({
          artifacts: segArtifacts,
          hasProofCarrier,
          nullProofKind,
          observedAtUs: segMeta.observedAtUs,
          completedAtUs: segMeta.completedAtUs,
          isCompletedLocal:
            segMeta.statuses.includes("completed") ||
            segMeta.completedAtUs !== null,
        });
      }
      const isNullProofConflictWithCarrier = (
        nullSeg: (typeof segResults)[number],
        carrierSeg: (typeof segResults)[number],
      ): boolean => {
        if (nullSeg.nullProofKind === "none") {
          return false;
        }
        if (nullSeg.nullProofKind === "empty_or_invalid") {
          return true;
        }
        if (nullSeg.isCompletedLocal || nullSeg.observedAtUs === null) {
          return true;
        }
        if (
          carrierSeg.completedAtUs === null &&
          carrierSeg.observedAtUs === null
        ) {
          return true;
        }
        if (
          carrierSeg.completedAtUs !== null &&
          nullSeg.observedAtUs >= carrierSeg.completedAtUs
        ) {
          return true;
        }
        if (
          carrierSeg.observedAtUs !== null &&
          nullSeg.observedAtUs >= carrierSeg.observedAtUs
        ) {
          return true;
        }
        return false;
      };
      for (let i = 0; i < segResults.length; i += 1) {
        for (let j = i + 1; j < segResults.length; j += 1) {
          const a = segResults[i]!;
          const b = segResults[j]!;
          if (
            (b.hasProofCarrier && isNullProofConflictWithCarrier(a, b)) ||
            (a.hasProofCarrier && isNullProofConflictWithCarrier(b, a))
          ) {
            out.hasInternalConflict = true;
          }
          if (a.hasProofCarrier && b.hasProofCarrier) {
            const aProofOnly: ComparableProofArtifacts = {
              ...a.artifacts,
              hasOrderObject: false,
              proofRequirements: emptyProofRequirements(),
            };
            const bProofOnly: ComparableProofArtifacts = {
              ...b.artifacts,
              hasOrderObject: false,
              proofRequirements: emptyProofRequirements(),
            };
            if (proofArtifactsConflict(aProofOnly, bProofOnly)) {
              out.hasInternalConflict = true;
            }
          }
          if (
            a.artifacts.proofRequirements.present &&
            b.artifacts.proofRequirements.present &&
            (a.artifacts.proofRequirements.minPhotoCount !==
              b.artifacts.proofRequirements.minPhotoCount ||
              a.artifacts.proofRequirements.signoffRequired !==
                b.artifacts.proofRequirements.signoffRequired ||
              a.artifacts.proofRequirements.expenseProofRequired !==
                b.artifacts.proofRequirements.expenseProofRequired)
          ) {
            out.hasInternalConflict = true;
          }
        }
      }
      const trimmedVal = value.trim();
      const jsonSpans = findTopLevelJsonSpans(trimmedVal, 32);
      let outsideText = "";
      let cursor = 0;
      for (const span of jsonSpans) {
        if (span.start > cursor) {
          outsideText += trimmedVal.slice(cursor, span.start);
        }
        outsideText += " ";
        cursor = Math.max(cursor, span.end);
      }
      if (cursor < trimmedVal.length) {
        outsideText += trimmedVal.slice(cursor);
      }
      const outsideHashes = new Set<string>();
      const outsideHashMatches = outsideText.match(/\b[0-9a-f]{64}\b/gi) ?? [];
      for (const h of outsideHashMatches) {
        const lower = h.toLowerCase();
        if (isValidSha64(lower)) {
          outsideHashes.add(lower);
        }
      }
      if (outsideHashes.size > 0) {
        const outsideProbe = createEmptyProofArtifacts();
        outsideProbe.photoHashes = outsideHashes;
        for (const res of segResults) {
          if (res.artifacts.photoHashes.size > 0) {
            const segProofOnly: ComparableProofArtifacts = {
              ...res.artifacts,
              hasOrderObject: false,
              proofRequirements: emptyProofRequirements(),
            };
            if (proofArtifactsConflict(outsideProbe, segProofOnly)) {
              out.hasInternalConflict = true;
            }
          }
        }
        for (const h of outsideHashes) {
          out.photoHashes.add(h);
        }
      }
      for (const res of segResults) {
        mergeProofArtifactsInto(out, res.artifacts);
      }
      return out;
    }
  }
  if (!isRecord(target)) {
    return out;
  }
  const containers = collectStructuredPayloadContainers(target, [], 6);
  out.hasOrderObject = containers.some(
    (c) =>
      isRecord(c.order) ||
      "orderDomain" in c ||
      "order_domain" in c ||
      "proofRequirements" in c ||
      "proof_requirements" in c,
  );
  const containerResults: Array<{
    container: Record<string, unknown>;
    artifacts: ExtractedProofPhotoArtifacts;
    hasProofCarrier: boolean;
    hasNullOrEmptyProof: boolean;
  }> = [];
  for (const container of containers) {
    const artifacts = extractSingleContainerProofArtifacts(container);
    if (
      artifacts.hasInternalConflict ||
      hasInternalPhotoPairConflict(artifacts)
    ) {
      out.hasInternalConflict = true;
    }
    const hasProofCarrier =
      artifacts.hasProofObject ||
      artifacts.photoRefs.size > 0 ||
      artifacts.photoHashes.size > 0 ||
      artifacts.signatureIds.size > 0 ||
      artifacts.hasExplicitNullSignature ||
      artifacts.hasExpenseItemsField;
    containerResults.push({
      container,
      artifacts,
      hasProofCarrier,
      hasNullOrEmptyProof: hasAnyDirectNullOrEmptyProof(container),
    });
  }
  for (let i = 0; i < containerResults.length; i += 1) {
    for (let j = i + 1; j < containerResults.length; j += 1) {
      const a = containerResults[i]!;
      const b = containerResults[j]!;
      if (
        (a.hasNullOrEmptyProof && b.hasProofCarrier) ||
        (b.hasNullOrEmptyProof && a.hasProofCarrier)
      ) {
        out.hasInternalConflict = true;
      }
      if (a.hasProofCarrier && b.hasProofCarrier) {
        const aProofOnly: ComparableProofArtifacts = {
          ...a.artifacts,
          hasOrderObject: false,
          proofRequirements: emptyProofRequirements(),
        };
        const bProofOnly: ComparableProofArtifacts = {
          ...b.artifacts,
          hasOrderObject: false,
          proofRequirements: emptyProofRequirements(),
        };
        if (proofArtifactsConflict(aProofOnly, bProofOnly)) {
          out.hasInternalConflict = true;
        }
      }
      if (
        a.artifacts.proofRequirements.present &&
        b.artifacts.proofRequirements.present &&
        (a.artifacts.proofRequirements.minPhotoCount !==
          b.artifacts.proofRequirements.minPhotoCount ||
          a.artifacts.proofRequirements.signoffRequired !==
            b.artifacts.proofRequirements.signoffRequired ||
          a.artifacts.proofRequirements.expenseProofRequired !==
            b.artifacts.proofRequirements.expenseProofRequired)
      ) {
        out.hasInternalConflict = true;
      }
    }
  }
  for (const res of containerResults) {
    mergeProofArtifactsInto(out, res.artifacts);
  }
  if (includeEmbeddedProofDetail) {
    const detailRec = isRecord(target.proof_detail)
      ? target.proof_detail
      : isRecord(target.proofDetail)
        ? target.proofDetail
        : null;
    if (detailRec !== null) {
      const detailOut = extractProofPhotoArtifacts(detailRec, false);
      const baseHasAnyProof =
        out.photoRefs.size > 0 ||
        out.photoHashes.size > 0 ||
        out.signatureIds.size > 0 ||
        out.expenseItems.size > 0 ||
        out.hasProofObject;
      const detailHasAnyProof =
        detailOut.photoRefs.size > 0 ||
        detailOut.photoHashes.size > 0 ||
        detailOut.signatureIds.size > 0 ||
        detailOut.expenseItems.size > 0 ||
        detailOut.hasProofObject;
      if (
        hasInternalPhotoPairConflict(out) ||
        hasInternalPhotoPairConflict(detailOut) ||
        detailOut.hasInternalConflict ||
        proofArtifactsConflict(out, detailOut) ||
        (hasExplicitNullOrEmptyProof(detailRec) && baseHasAnyProof) ||
        (hasExplicitNullOrEmptyProof(target) && detailHasAnyProof)
      ) {
        out.hasInternalConflict = true;
      }
      mergeProofArtifactsInto(out, detailOut);
    }
  }
  return out;
}

function setsHaveSameValues(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const item of a) {
    if (!b.has(item)) {
      return false;
    }
  }
  return true;
}

function numberMapsEqual(
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>,
): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const [key, val] of a) {
    if (b.get(key) !== val) {
      return false;
    }
  }
  return true;
}

function buildHashToRefsMap(
  refHashPairs: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [ref, hashes] of refHashPairs) {
    for (const hash of hashes) {
      addPhotoRefHashPair(out, hash, ref);
    }
  }
  return out;
}

function hasInternalPhotoPairConflict(
  artifacts: Pick<ExtractedProofPhotoArtifacts, "photoRefHashPairs">,
): boolean {
  const hashToRefs = buildHashToRefsMap(artifacts.photoRefHashPairs);
  for (const hashes of artifacts.photoRefHashPairs.values()) {
    if (hashes.size > 1) {
      return true;
    }
  }
  for (const refs of hashToRefs.values()) {
    if (refs.size > 1) {
      return true;
    }
  }
  return false;
}

type ComparableProofArtifacts = Pick<
  ExtractedProofPhotoArtifacts,
  | "photoRefs"
  | "photoHashes"
  | "photoRefHashPairs"
  | "signatureIds"
  | "hasExplicitNullSignature"
  | "expenseItems"
  | "hasExpenseItemsField"
  | "hasProofObject"
  | "hasOrderObject"
  | "proofRequirements"
>;

function proofArtifactsConflict(
  a: ComparableProofArtifacts,
  b: ComparableProofArtifacts,
): boolean {
  if (
    a.photoRefs.size > 0 &&
    b.photoRefs.size > 0 &&
    !setsHaveSameValues(a.photoRefs, b.photoRefs)
  ) {
    return true;
  }
  if (
    a.photoHashes.size > 0 &&
    b.photoHashes.size > 0 &&
    !setsHaveSameValues(a.photoHashes, b.photoHashes)
  ) {
    return true;
  }
  if (hasInternalPhotoPairConflict(a) || hasInternalPhotoPairConflict(b)) {
    return true;
  }
  for (const [ref, aHashes] of a.photoRefHashPairs) {
    const bHashes = b.photoRefHashPairs.get(ref);
    if (bHashes && !setsHaveSameValues(aHashes, bHashes)) {
      return true;
    }
  }
  const aHashToRefs = buildHashToRefsMap(a.photoRefHashPairs);
  const bHashToRefs = buildHashToRefsMap(b.photoRefHashPairs);
  for (const [hash, aRefs] of aHashToRefs) {
    const bRefs = bHashToRefs.get(hash);
    if (bRefs && !setsHaveSameValues(aRefs, bRefs)) {
      return true;
    }
  }
  if (
    a.signatureIds.size > 0 &&
    b.signatureIds.size > 0 &&
    !setsHaveSameValues(a.signatureIds, b.signatureIds)
  ) {
    return true;
  }
  if (
    (a.signatureIds.size > 0 && b.hasExplicitNullSignature) ||
    (b.signatureIds.size > 0 && a.hasExplicitNullSignature)
  ) {
    return true;
  }
  if (
    a.hasExpenseItemsField &&
    b.hasExpenseItemsField &&
    !numberMapsEqual(a.expenseItems, b.expenseItems)
  ) {
    return true;
  }
  if (a.hasProofObject && b.hasProofObject) {
    if (
      (a.photoRefs.size === 0 && a.photoHashes.size === 0) !==
      (b.photoRefs.size === 0 && b.photoHashes.size === 0)
    ) {
      return true;
    }
    if (a.signatureIds.size > 0 !== b.signatureIds.size > 0) {
      return true;
    }
    if (a.expenseItems.size > 0 !== b.expenseItems.size > 0) {
      return true;
    }
  }
  if (
    a.hasOrderObject &&
    b.hasOrderObject &&
    a.proofRequirements.present !== b.proofRequirements.present
  ) {
    return true;
  }
  if (
    (a.hasOrderObject &&
      !a.proofRequirements.present &&
      b.proofRequirements.present) ||
    (b.hasOrderObject &&
      !b.proofRequirements.present &&
      a.proofRequirements.present)
  ) {
    return true;
  }
  if (a.proofRequirements.present && b.proofRequirements.present) {
    if (
      a.proofRequirements.minPhotoCount !== b.proofRequirements.minPhotoCount ||
      a.proofRequirements.signoffRequired !==
        b.proofRequirements.signoffRequired ||
      a.proofRequirements.expenseProofRequired !==
        b.proofRequirements.expenseProofRequired
    ) {
      return true;
    }
  }
  for (const [reqSrc, proofSrc] of [
    [a, b],
    [b, a],
  ] as const) {
    if (reqSrc.proofRequirements.present && proofSrc.hasProofObject) {
      const photoCount = Math.max(
        proofSrc.photoRefs.size,
        proofSrc.photoHashes.size,
      );
      if (
        reqSrc.proofRequirements.minPhotoCount !== null &&
        reqSrc.proofRequirements.minPhotoCount > 0 &&
        photoCount < reqSrc.proofRequirements.minPhotoCount
      ) {
        return true;
      }
      if (
        reqSrc.proofRequirements.signoffRequired === true &&
        proofSrc.signatureIds.size === 0
      ) {
        return true;
      }
      if (
        reqSrc.proofRequirements.expenseProofRequired === true &&
        proofSrc.expenseItems.size === 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function normalizeDriverIdentity(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("e2e-driver-")
    ? trimmed.slice("e2e-driver-".length)
    : trimmed;
}

function isDriverIdentityMatching(a: string, b: string): boolean {
  const normA = normalizeDriverIdentity(a);
  const normB = normalizeDriverIdentity(b);
  return normA !== "" && normB !== "" && normA === normB;
}

function extractStructuredDriverIds(value: unknown): string[] {
  if (typeof value === "string") {
    const ids = new Set<string>();
    for (const obs of extractValidStructuredObservationsFromString(value)) {
      const segTarget = isRecord(obs.root) ? obs.root : obs.payload;
      for (const id of extractStructuredDriverIds(segTarget)) {
        ids.add(id);
      }
    }
    return Array.from(ids);
  }
  const target: unknown = value;
  if (!isRecord(target)) {
    return [];
  }
  const containers = collectStructuredPayloadContainers(
    target,
    ["deviceBinding", "device_binding", "push_detail", "pushDetail"],
    6,
  );
  const ids = new Set<string>();
  for (const container of containers) {
    for (const key of ["driverId", "driver_id"] as const) {
      const raw = container[key];
      if (typeof raw === "string" && raw.trim() !== "") {
        ids.add(raw.trim());
      }
    }
  }
  const timelineCandidates: unknown[] = [];
  const seenTimelines = new Set<unknown[]>();
  for (const container of containers) {
    if (
      Array.isArray(container.timeline) &&
      !seenTimelines.has(container.timeline)
    ) {
      seenTimelines.add(container.timeline);
      timelineCandidates.push(container.timeline);
    }
  }
  for (const timeline of timelineCandidates) {
    if (!Array.isArray(timeline)) {
      continue;
    }
    for (const entry of timeline) {
      if (!isRecord(entry)) {
        continue;
      }
      const rawEvType = entry.eventType ?? entry.event_type;
      const evType =
        typeof rawEvType === "string" ? rawEvType.trim().toLowerCase() : "";
      if (evType !== "attachment_uploaded") {
        continue;
      }
      const rawActorType = entry.actorType ?? entry.actor_type;
      const actorType =
        typeof rawActorType === "string"
          ? rawActorType.trim().toLowerCase()
          : "";
      if (actorType !== "" && actorType !== "driver") {
        continue;
      }
      const rawActorId = entry.actorId ?? entry.actor_id;
      if (typeof rawActorId === "string" && rawActorId.trim() !== "") {
        ids.add(rawActorId.trim());
      }
    }
  }
  return Array.from(ids);
}

function extractStructuredPushDeviceBindings(value: unknown): {
  deviceIds: string[];
  bindingIds: string[];
} {
  if (typeof value === "string") {
    const deviceIds = new Set<string>();
    const bindingIds = new Set<string>();
    for (const obs of extractValidStructuredObservationsFromString(value)) {
      const seg = extractStructuredPushDeviceBindings(obs.payload);
      for (const id of seg.deviceIds) {
        deviceIds.add(id);
      }
      for (const id of seg.bindingIds) {
        bindingIds.add(id);
      }
    }
    return {
      deviceIds: Array.from(deviceIds),
      bindingIds: Array.from(bindingIds),
    };
  }
  const target: unknown = value;
  if (!isRecord(target)) {
    return { deviceIds: [], bindingIds: [] };
  }
  const containers = collectStructuredPayloadContainers(
    target,
    ["push_detail", "pushDetail"],
    6,
  );
  const deviceIds = new Set<string>();
  const bindingIds = new Set<string>();
  for (const container of containers) {
    for (const key of ["deviceId", "device_id"] as const) {
      const raw = container[key];
      if (typeof raw === "string" && raw.trim() !== "") {
        deviceIds.add(raw.trim());
      }
    }
    for (const key of ["bindingId", "binding_id"] as const) {
      const raw = container[key];
      if (typeof raw === "string" && raw.trim() !== "") {
        bindingIds.add(raw.trim());
      }
    }
  }
  return {
    deviceIds: Array.from(deviceIds),
    bindingIds: Array.from(bindingIds),
  };
}

function extractSosAckMetadata(value: unknown): {
  ackByRefs: string[];
  ackAtUsList: bigint[];
} {
  if (typeof value === "string") {
    const ackByRefs = new Set<string>();
    const ackAtUsSet = new Set<bigint>();
    for (const obs of extractValidStructuredObservationsFromString(value)) {
      const seg = extractSosAckMetadata(obs.payload);
      for (const r of seg.ackByRefs) {
        ackByRefs.add(r);
      }
      for (const ts of seg.ackAtUsList) {
        ackAtUsSet.add(ts);
      }
    }
    return {
      ackByRefs: Array.from(ackByRefs),
      ackAtUsList: Array.from(ackAtUsSet),
    };
  }
  const target: unknown = value;
  if (!isRecord(target)) {
    return { ackByRefs: [], ackAtUsList: [] };
  }
  const ackByRefs = new Set<string>();
  const ackAtUsSet = new Set<bigint>();
  const collectAckObj = (rawAck: unknown): void => {
    if (!isRecord(rawAck)) {
      return;
    }
    const rawBy =
      rawAck.acknowledgedByActorId ??
      rawAck.acknowledged_by_actor_id ??
      rawAck.acknowledgedBy ??
      rawAck.acknowledged_by;
    if (isValidReferenceId(rawBy)) {
      ackByRefs.add(String(rawBy).trim());
    }
    const rawAt =
      rawAck.acknowledgedAt ??
      rawAck.acknowledged_at ??
      rawAck.acknowledged_at_utc;
    const atUs = parseUtcTimestampUs(rawAt);
    if (atUs !== null) {
      ackAtUsSet.add(atUs);
    }
  };
  const ackSources = collectStructuredPayloadContainers(target, [], 6);
  const seenAckTimelines = new Set<unknown[]>();
  for (const src of ackSources) {
    if (isRecord(src.event)) {
      collectAckObj(
        src.event.dutyAcknowledgement ?? src.event.duty_acknowledgement,
      );
    }
    collectAckObj(src.dutyAcknowledgement ?? src.duty_acknowledgement);
    collectAckObj(src);
    if (Array.isArray(src.timeline) && !seenAckTimelines.has(src.timeline)) {
      seenAckTimelines.add(src.timeline);
      for (const entry of src.timeline) {
        if (!isRecord(entry)) {
          continue;
        }
        const rawEvType = entry.eventType ?? entry.event_type;
        const evType =
          typeof rawEvType === "string" ? rawEvType.trim().toLowerCase() : "";
        if (evType !== "duty_acknowledged") {
          continue;
        }
        const rawActor = entry.actorId ?? entry.actor_id;
        if (isValidReferenceId(rawActor)) {
          ackByRefs.add(String(rawActor).trim());
        }
        if (isRecord(entry.payload)) {
          const nestedActor =
            entry.payload.acknowledgedByActorId ??
            entry.payload.acknowledged_by_actor_id;
          if (isValidReferenceId(nestedActor)) {
            ackByRefs.add(String(nestedActor).trim());
          }
        }
        const occUs = parseUtcTimestampUs(
          entry.occurredAt ?? entry.occurred_at,
        );
        if (occUs !== null) {
          ackAtUsSet.add(occUs);
        }
      }
    }
  }
  return {
    ackByRefs: Array.from(ackByRefs),
    ackAtUsList: Array.from(ackAtUsSet),
  };
}

const SOS_LIFECYCLE_STAGES = [
  "incident_created",
  "duty_acknowledged",
  "investigation_started",
  "resolved",
  "closed",
] as const;
type SosLifecycleStage = (typeof SOS_LIFECYCLE_STAGES)[number];
const SOS_UNIQUE_LIFECYCLE_STAGE_SET = new Set<string>(SOS_LIFECYCLE_STAGES);
const SOS_UNIQUE_SINGLETON_TIMELINE_EVENT_SET = new Set<string>([
  ...SOS_LIFECYCLE_STAGES,
  "ops_alert_rendered",
  "duty_alert_dispatched",
]);

interface SosTimelineImmutableFact {
  normalizedTimelineId: string;
  normalizedSosEventId: string | null;
  eventType: string;
  factFingerprint: string;
  attachmentUploadId: string | null;
  attachmentId: string | null;
  occurredAtUs: bigint | null;
  recordedAtUs: bigint | null;
  orderIndex: number;
  scanStatus: string | null;
  scanAttemptCount: number | null;
}

function canonicalizeSosTimelineValue(
  value: unknown,
  parentKey?: string,
): unknown {
  if (typeof value === "string") {
    const normKey = parentKey ? canonicalizeKeyForComparison(parentKey) : "";
    if (normKey === "attachment_id" || normKey === "sos_event_id") {
      return normalizeUuidRefForComparison(value.trim());
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeSosTimelineValue(item));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, canonicalizeSosTimelineValue(v, k)]),
    );
  }
  return value;
}

function extractSosEventCorrelationMetadataList(
  value: unknown,
  fallbackReadbackTsUs: bigint | null = null,
): Array<ReturnType<typeof extractSosEventCorrelationMetadata>> {
  if (typeof value === "string") {
    const out: Array<ReturnType<typeof extractSosEventCorrelationMetadata>> =
      [];
    for (const obs of extractValidStructuredObservationsFromString(value)) {
      if (!isRecord(obs.payload)) {
        continue;
      }
      let segReadbackTsUs = fallbackReadbackTsUs;
      if (obs.hasMetaTimestamp) {
        const parsedMetaTs = parseUtcTimestampUs(obs.metaTimestampRaw);
        if (parsedMetaTs !== null) {
          segReadbackTsUs = parsedMetaTs;
        }
      }
      out.push(
        extractSosEventCorrelationMetadata(obs.payload, segReadbackTsUs),
      );
    }
    return out;
  }
  if (isRecord(value)) {
    return [extractSosEventCorrelationMetadata(value, fallbackReadbackTsUs)];
  }
  return [];
}

function extractSosEventCorrelationMetadata(
  value: unknown,
  fallbackReadbackTsUs: bigint | null = null,
): {
  clientEventIds: string[];
  origTrigUsList: bigint[];
  srvRecvUsList: bigint[];
  incidentIds: string[];
  eventNos: string[];
  fleetReportConfirmedUsList: bigint[];
  timelineIds: string[];
  attachmentIds: string[];
  timelineFacts: SosTimelineImmutableFact[];
  hasTimelineArray: boolean;
  readbackTsUs: bigint | null;
  maxTimelineRecUs: bigint | null;
  primarySosEventId: string | null;
  driverIds: string[];
  orderIds: string[];
  hasNullOrderId: boolean;
  taskIds: string[];
  hasNullTaskId: boolean;
  vehicleIds: string[];
  hasNullVehicleId: boolean;
} {
  const empty = {
    clientEventIds: [],
    origTrigUsList: [],
    srvRecvUsList: [],
    incidentIds: [],
    eventNos: [],
    fleetReportConfirmedUsList: [],
    timelineIds: [],
    attachmentIds: [],
    timelineFacts: [],
    hasTimelineArray: false,
    readbackTsUs: fallbackReadbackTsUs,
    maxTimelineRecUs: null,
    primarySosEventId: null,
    driverIds: [],
    orderIds: [],
    hasNullOrderId: false,
    taskIds: [],
    hasNullTaskId: false,
    vehicleIds: [],
    hasNullVehicleId: false,
  };
  if (typeof value === "string") {
    return (
      extractSosEventCorrelationMetadataList(value, fallbackReadbackTsUs)[0] ??
      empty
    );
  }
  const target: unknown = value;
  let readbackTsUs: bigint | null = fallbackReadbackTsUs;
  if (!isRecord(target)) {
    return empty;
  }
  if (
    readbackTsUs === null &&
    isRecord(target.meta) &&
    "timestamp" in target.meta
  ) {
    readbackTsUs = parseUtcTimestampUs(target.meta.timestamp);
  }
  const clientEventIds = new Set<string>();
  const origTrigUsSet = new Set<bigint>();
  const srvRecvUsSet = new Set<bigint>();
  const incidentIds = new Set<string>();
  const eventNos = new Set<string>();
  const fleetReportConfirmedUsSet = new Set<bigint>();
  const timelineIds = new Set<string>();
  const attachmentIds = new Set<string>();
  const timelineFacts: SosTimelineImmutableFact[] = [];
  let hasTimelineArray = false;
  let maxTimelineRecUs: bigint | null = null;
  const driverIds = new Set<string>();
  const orderIds = new Set<string>();
  let hasNullOrderId = false;
  const taskIds = new Set<string>();
  let hasNullTaskId = false;
  const vehicleIds = new Set<string>();
  let hasNullVehicleId = false;
  const containers = collectStructuredPayloadContainers(target, [], 6);
  if (readbackTsUs === null) {
    for (const container of containers) {
      if (isRecord(container.meta) && "timestamp" in container.meta) {
        const parsed = parseUtcTimestampUs(container.meta.timestamp);
        if (parsed !== null) {
          readbackTsUs = parsed;
          break;
        }
      }
    }
  }
  const collectNullableLinkRef = (
    container: Record<string, unknown>,
    camelKey: string,
    snakeKey: string,
    targetSet: Set<string>,
    onNull: () => void,
  ): void => {
    for (const key of [camelKey, snakeKey] as const) {
      if (!(key in container) || container[key] === undefined) {
        continue;
      }
      const raw = container[key];
      if (raw === null) {
        onNull();
      } else if (typeof raw === "string" && raw.trim() !== "") {
        targetSet.add(raw.trim());
      }
    }
  };
  for (const container of containers) {
    collectNullableLinkRef(container, "orderId", "order_id", orderIds, () => {
      hasNullOrderId = true;
    });
    collectNullableLinkRef(container, "taskId", "task_id", taskIds, () => {
      hasNullTaskId = true;
    });
    collectNullableLinkRef(
      container,
      "vehicleId",
      "vehicle_id",
      vehicleIds,
      () => {
        hasNullVehicleId = true;
      },
    );
    for (const key of ["clientEventId", "client_event_id"] as const) {
      const raw = container[key];
      if (isValidReferenceId(raw, { allowSyntheticTaskPrefix: true })) {
        clientEventIds.add(raw.trim());
      }
    }
    for (const key of ["incidentId", "incident_id"] as const) {
      const raw = container[key];
      if (isValidReferenceId(raw, { allowSyntheticTaskPrefix: true })) {
        incidentIds.add(raw.trim());
      }
    }
    for (const key of ["eventNo", "event_no"] as const) {
      const raw = container[key];
      if (isValidReferenceId(raw, { allowSyntheticTaskPrefix: true })) {
        eventNos.add(raw.trim());
      }
    }
    for (const key of ["attachmentId", "attachment_id"] as const) {
      const raw = container[key];
      if (isValidReferenceId(raw, { allowSyntheticTaskPrefix: true })) {
        attachmentIds.add(raw.trim());
      }
    }
    if (Array.isArray(container.attachments)) {
      for (const att of container.attachments) {
        if (!isRecord(att)) {
          continue;
        }
        for (const key of ["attachmentId", "attachment_id"] as const) {
          const raw = att[key];
          if (isValidReferenceId(raw, { allowSyntheticTaskPrefix: true })) {
            attachmentIds.add(raw.trim());
          }
        }
      }
    }
    for (const key of ["driverId", "driver_id"] as const) {
      const raw = container[key];
      if (typeof raw === "string" && raw.trim() !== "") {
        driverIds.add(normalizeDriverIdentity(raw));
      }
    }
    for (const key of [
      "originalTriggeredAt",
      "original_triggered_at",
      "emitted_at_utc",
    ] as const) {
      const ts = parseUtcTimestampUs(container[key]);
      if (ts !== null) {
        origTrigUsSet.add(ts);
      }
    }
    for (const key of [
      "serverReceivedAt",
      "server_received_at",
      "server_ingested_at_utc",
    ] as const) {
      const ts = parseUtcTimestampUs(container[key]);
      if (ts !== null) {
        srvRecvUsSet.add(ts);
      }
    }
    for (const key of [
      "fleetReportConfirmedAt",
      "fleet_report_confirmed_at",
    ] as const) {
      const ts = parseUtcTimestampUs(container[key]);
      if (ts !== null) {
        fleetReportConfirmedUsSet.add(ts);
      }
    }
  }
  let rawFallbackSosId: unknown = undefined;
  for (const container of containers) {
    if (isRecord(container.event)) {
      rawFallbackSosId =
        container.event.sosEventId ?? container.event.sos_event_id;
      if (rawFallbackSosId !== undefined) {
        break;
      }
    }
  }
  if (rawFallbackSosId === undefined) {
    for (const container of containers) {
      rawFallbackSosId = container.sosEventId ?? container.sos_event_id;
      if (rawFallbackSosId !== undefined) {
        break;
      }
    }
  }
  const fallbackContainerSosId = isValidReferenceId(rawFallbackSosId, {
    allowSyntheticTaskPrefix: true,
  })
    ? normalizeUuidRefForComparison(rawFallbackSosId.trim())
    : null;
  const timelineSources: unknown[][] = [];
  const seenSosTimelines = new Set<unknown[]>();
  for (const container of containers) {
    if (
      Array.isArray(container.timeline) &&
      !seenSosTimelines.has(container.timeline)
    ) {
      seenSosTimelines.add(container.timeline);
      timelineSources.push(container.timeline);
    }
  }
  let timelineOrderIdx = 0;
  for (const timelineList of timelineSources) {
    if (!Array.isArray(timelineList)) {
      continue;
    }
    hasTimelineArray = true;
    for (const entry of timelineList) {
      if (!isRecord(entry)) {
        continue;
      }
      const rawTlId = entry.timelineId ?? entry.timeline_id;
      const entryRecUs = parseUtcTimestampUs(
        entry.recordedAt ?? entry.recorded_at,
      );
      if (
        entryRecUs !== null &&
        (maxTimelineRecUs === null || entryRecUs > maxTimelineRecUs)
      ) {
        maxTimelineRecUs = entryRecUs;
      }
      if (isValidReferenceId(rawTlId, { allowSyntheticTaskPrefix: true })) {
        const trimmedTlId = rawTlId.trim();
        timelineIds.add(trimmedTlId);
        const rawEntrySosId =
          entry.sosEventId ??
          entry.sos_event_id ??
          entry.eventId ??
          entry.event_id ??
          (isRecord(entry.payload)
            ? (entry.payload.sosEventId ?? entry.payload.sos_event_id)
            : undefined);
        const normalizedSosEventId = isValidReferenceId(rawEntrySosId, {
          allowSyntheticTaskPrefix: true,
        })
          ? normalizeUuidRefForComparison(rawEntrySosId.trim())
          : fallbackContainerSosId;
        const rawEvType = entry.eventType ?? entry.event_type;
        const normEvType =
          typeof rawEvType === "string" ? rawEvType.trim().toLowerCase() : "";
        const rawActorType = entry.actorType ?? entry.actor_type;
        const normActorType =
          typeof rawActorType === "string"
            ? rawActorType.trim().toLowerCase()
            : "";
        const rawActorId = entry.actorId ?? entry.actor_id;
        const normActorId =
          typeof rawActorId === "string" && rawActorId.trim() !== ""
            ? normActorType === "driver"
              ? normalizeDriverIdentity(rawActorId)
              : rawActorId.trim()
            : null;
        const occUs = parseUtcTimestampUs(
          entry.occurredAt ?? entry.occurred_at,
        );
        const recUs = entryRecUs;
        const canonicalPayloadStr = isRecord(entry.payload)
          ? stableStringifyCanonicalKeys(
              canonicalizeSosTimelineValue(entry.payload),
            )
          : null;
        const rawAttId = isRecord(entry.payload)
          ? (entry.payload.attachmentId ?? entry.payload.attachment_id)
          : undefined;
        const normalizedAttId = isValidReferenceId(rawAttId, {
          allowSyntheticTaskPrefix: true,
        })
          ? normalizeUuidRefForComparison(rawAttId.trim())
          : null;
        const attachmentUploadId =
          normEvType === "attachment_uploaded" ? normalizedAttId : null;
        const rawScanStatus =
          normEvType === "attachment_scan_updated" && isRecord(entry.payload)
            ? (entry.payload.scanStatus ?? entry.payload.scan_status)
            : undefined;
        const normScanStatus =
          typeof rawScanStatus === "string" && rawScanStatus.trim() !== ""
            ? rawScanStatus.trim().toLowerCase()
            : null;
        const rawScanAttemptCount =
          normEvType === "attachment_scan_updated" && isRecord(entry.payload)
            ? (entry.payload.scanAttemptCount ??
              entry.payload.scan_attempt_count)
            : undefined;
        const scanAttemptCount =
          typeof rawScanAttemptCount === "number" &&
          Number.isFinite(rawScanAttemptCount) &&
          Number.isInteger(rawScanAttemptCount)
            ? rawScanAttemptCount
            : null;
        timelineFacts.push({
          normalizedTimelineId: normalizeUuidRefForComparison(trimmedTlId),
          normalizedSosEventId,
          eventType: normEvType,
          factFingerprint: JSON.stringify({
            eventType: normEvType,
            actorType: normActorType,
            actorId: normActorId,
            occurredAtUs: occUs !== null ? occUs.toString() : null,
            recordedAtUs: recUs !== null ? recUs.toString() : null,
            payload: canonicalPayloadStr,
          }),
          attachmentUploadId,
          attachmentId: normalizedAttId,
          occurredAtUs: occUs,
          recordedAtUs: recUs,
          orderIndex: timelineOrderIdx,
          scanStatus: normScanStatus,
          scanAttemptCount,
        });
        timelineOrderIdx += 1;
      }
      const tlContainers: Record<string, unknown>[] = isRecord(entry.payload)
        ? [entry, entry.payload]
        : [entry];
      for (const tc of tlContainers) {
        for (const key of ["incidentId", "incident_id"] as const) {
          const raw = tc[key];
          if (isValidReferenceId(raw, { allowSyntheticTaskPrefix: true })) {
            incidentIds.add(raw.trim());
          }
        }
        for (const key of ["eventNo", "event_no"] as const) {
          const raw = tc[key];
          if (isValidReferenceId(raw, { allowSyntheticTaskPrefix: true })) {
            eventNos.add(raw.trim());
          }
        }
        for (const key of ["attachmentId", "attachment_id"] as const) {
          const raw = tc[key];
          if (isValidReferenceId(raw, { allowSyntheticTaskPrefix: true })) {
            attachmentIds.add(raw.trim());
          }
        }
        collectNullableLinkRef(tc, "orderId", "order_id", orderIds, () => {
          hasNullOrderId = true;
        });
        collectNullableLinkRef(tc, "taskId", "task_id", taskIds, () => {
          hasNullTaskId = true;
        });
        collectNullableLinkRef(
          tc,
          "vehicleId",
          "vehicle_id",
          vehicleIds,
          () => {
            hasNullVehicleId = true;
          },
        );
      }
    }
  }
  return {
    clientEventIds: Array.from(clientEventIds),
    origTrigUsList: Array.from(origTrigUsSet),
    srvRecvUsList: Array.from(srvRecvUsSet),
    incidentIds: Array.from(incidentIds),
    eventNos: Array.from(eventNos),
    fleetReportConfirmedUsList: Array.from(fleetReportConfirmedUsSet),
    timelineIds: Array.from(timelineIds),
    attachmentIds: Array.from(attachmentIds),
    timelineFacts,
    hasTimelineArray,
    readbackTsUs,
    maxTimelineRecUs,
    primarySosEventId: fallbackContainerSosId,
    driverIds: Array.from(driverIds),
    orderIds: Array.from(orderIds),
    hasNullOrderId,
    taskIds: Array.from(taskIds),
    hasNullTaskId,
    vehicleIds: Array.from(vehicleIds),
    hasNullVehicleId,
  };
}

interface SameOrderTaskMetadata {
  orderIds: string[];
  taskIds: string[];
  vehicleIds: string[];
  hasInvalidVehicleId: boolean;
  hasNullVehicleId: boolean;
  assignmentIds: string[];
  hasInvalidAssignmentId: boolean;
  hasNullAssignmentId: boolean;
  dispatchJobIds: string[];
  hasInvalidDispatchJobId: boolean;
  hasNullDispatchJobId: boolean;
  status: AcceptedDriverTaskStatus | null;
  statuses: AcceptedDriverTaskStatus[];
  hasInvalidOrRejectedStatus: boolean;
  completedAtUs: bigint | null;
  completedAtValues: bigint[];
  hasInvalidCompletedAt: boolean;
  hasNullCompletedAt: boolean;
  acceptedAtUs: bigint | null;
  acceptedAtValues: bigint[];
  hasInvalidAcceptedAt: boolean;
  hasNullAcceptedAt: boolean;
  departedAtValues: bigint[];
  hasInvalidDepartedAt: boolean;
  hasNullDepartedAt: boolean;
  arrivedPickupAtValues: bigint[];
  hasInvalidArrivedPickupAt: boolean;
  hasNullArrivedPickupAt: boolean;
  startedAtValues: bigint[];
  hasInvalidStartedAt: boolean;
  hasNullStartedAt: boolean;
  updatedAtValues: bigint[];
  hasInvalidUpdatedAt: boolean;
  observedAtUs: bigint | null;
}

function hasSameOrderTaskData(meta: SameOrderTaskMetadata): boolean {
  return (
    meta.orderIds.length > 0 ||
    meta.taskIds.length > 0 ||
    meta.vehicleIds.length > 0 ||
    meta.hasInvalidVehicleId ||
    meta.hasNullVehicleId ||
    meta.assignmentIds.length > 0 ||
    meta.hasInvalidAssignmentId ||
    meta.hasNullAssignmentId ||
    meta.dispatchJobIds.length > 0 ||
    meta.hasInvalidDispatchJobId ||
    meta.hasNullDispatchJobId ||
    meta.statuses.length > 0 ||
    meta.hasInvalidOrRejectedStatus ||
    meta.completedAtValues.length > 0 ||
    meta.hasInvalidCompletedAt ||
    meta.hasNullCompletedAt ||
    meta.acceptedAtValues.length > 0 ||
    meta.hasInvalidAcceptedAt ||
    meta.hasNullAcceptedAt ||
    meta.departedAtValues.length > 0 ||
    meta.hasInvalidDepartedAt ||
    meta.hasNullDepartedAt ||
    meta.arrivedPickupAtValues.length > 0 ||
    meta.hasInvalidArrivedPickupAt ||
    meta.hasNullArrivedPickupAt ||
    meta.startedAtValues.length > 0 ||
    meta.hasInvalidStartedAt ||
    meta.hasNullStartedAt ||
    meta.updatedAtValues.length > 0 ||
    meta.hasInvalidUpdatedAt
  );
}

function extractSameOrderTaskMetadataList(
  value: unknown,
  envelopeObservedAtUs?: bigint | null,
  visited: Set<Record<string, unknown>> = new Set(),
  depth = 0,
): SameOrderTaskMetadata[] {
  if (typeof value === "string") {
    const out: SameOrderTaskMetadata[] = [];
    for (const obs of extractValidStructuredObservationsFromString(value)) {
      if (!isRecord(obs.payload)) {
        continue;
      }
      const segMetaTsUs = obs.hasMetaTimestamp
        ? parseUtcTimestampUs(obs.metaTimestampRaw)
        : (envelopeObservedAtUs ?? null);
      out.push(...extractSameOrderTaskMetadataList(obs.payload, segMetaTsUs));
    }
    return out;
  }
  if (!isRecord(value) || visited.has(value) || depth > 6) {
    return [];
  }
  visited.add(value);
  let localMetaTsUs: bigint | null = envelopeObservedAtUs ?? null;
  if (isRecord(value.meta) && "timestamp" in value.meta) {
    const embeddedMetaTsUs = parseUtcTimestampUs(value.meta.timestamp);
    if (embeddedMetaTsUs !== null) {
      localMetaTsUs = embeddedMetaTsUs;
    }
  }
  const directMeta = extractDirectSameOrderTaskMetadata(value, localMetaTsUs);
  const wrappedMetas: SameOrderTaskMetadata[] = [];
  const wrapperContainers = isRecord(value.data)
    ? [value, value.data]
    : [value];
  for (const container of wrapperContainers) {
    for (const [k, v] of Object.entries(container)) {
      if (
        isRecord(v) &&
        !visited.has(v) &&
        NON_NATIVE_PURE_ENTITY_WRAPPER_KEYS.has(canonicalizeKeyForComparison(k))
      ) {
        wrappedMetas.push(
          ...extractSameOrderTaskMetadataList(
            v,
            localMetaTsUs,
            visited,
            depth + 1,
          ),
        );
      }
    }
  }
  if (wrappedMetas.length === 0) {
    return [directMeta];
  }
  return hasSameOrderTaskData(directMeta)
    ? [directMeta, ...wrappedMetas]
    : wrappedMetas;
}

function extractSameOrderTaskMetadata(
  value: unknown,
  envelopeObservedAtUs?: bigint | null,
): SameOrderTaskMetadata {
  return (
    extractSameOrderTaskMetadataList(value, envelopeObservedAtUs)[0] ?? {
      orderIds: [],
      taskIds: [],
      vehicleIds: [],
      hasInvalidVehicleId: false,
      hasNullVehicleId: false,
      assignmentIds: [],
      hasInvalidAssignmentId: false,
      hasNullAssignmentId: false,
      dispatchJobIds: [],
      hasInvalidDispatchJobId: false,
      hasNullDispatchJobId: false,
      status: null,
      statuses: [],
      hasInvalidOrRejectedStatus: false,
      completedAtUs: null,
      completedAtValues: [],
      hasInvalidCompletedAt: false,
      hasNullCompletedAt: false,
      acceptedAtUs: null,
      acceptedAtValues: [],
      hasInvalidAcceptedAt: false,
      hasNullAcceptedAt: false,
      departedAtValues: [],
      hasInvalidDepartedAt: false,
      hasNullDepartedAt: false,
      arrivedPickupAtValues: [],
      hasInvalidArrivedPickupAt: false,
      hasNullArrivedPickupAt: false,
      startedAtValues: [],
      hasInvalidStartedAt: false,
      hasNullStartedAt: false,
      updatedAtValues: [],
      hasInvalidUpdatedAt: false,
      observedAtUs: null,
    }
  );
}

function extractDirectSameOrderTaskMetadata(
  payload: Record<string, unknown>,
  envelopeObservedAtUs?: bigint | null,
): SameOrderTaskMetadata {
  let metaObservedAtUs: bigint | null = envelopeObservedAtUs ?? null;
  if (isRecord(payload.meta) && "timestamp" in payload.meta) {
    const embeddedMetaTsUs = parseUtcTimestampUs(payload.meta.timestamp);
    if (embeddedMetaTsUs !== null) {
      metaObservedAtUs = embeddedMetaTsUs;
    }
  }
  const dataObj = isRecord(payload.data) ? payload.data : null;
  const taskObj = isRecord(payload.task)
    ? payload.task
    : dataObj && isRecord(dataObj.task)
      ? dataObj.task
      : null;
  const orderRec = isRecord(payload.order)
    ? payload.order
    : dataObj && isRecord(dataObj.order)
      ? dataObj.order
      : null;
  const orderSummaryRec = isRecord(payload.orderSummary)
    ? payload.orderSummary
    : isRecord(payload.order_summary)
      ? payload.order_summary
      : dataObj && isRecord(dataObj.orderSummary)
        ? dataObj.orderSummary
        : dataObj && isRecord(dataObj.order_summary)
          ? dataObj.order_summary
          : null;
  const containers: Record<string, unknown>[] = [payload];
  if (dataObj) {
    containers.push(dataObj);
  }
  if (taskObj) {
    containers.push(taskObj);
  }
  if (orderRec) {
    containers.push(orderRec);
  }
  if (orderSummaryRec) {
    containers.push(orderSummaryRec);
  }
  for (const detailKey of [
    "proof_detail",
    "proofDetail",
    "navigation_detail",
    "navigationDetail",
    "lifecycle_detail",
    "lifecycleDetail",
  ] as const) {
    const detailRec = payload[detailKey];
    if (isRecord(detailRec)) {
      containers.push(detailRec);
    }
    if (dataObj && isRecord(dataObj[detailKey])) {
      containers.push(dataObj[detailKey]);
    }
  }
  const orderIds = Array.from(
    new Set(
      containers
        .flatMap((c) => [c.orderId, c.order_id])
        .filter((v): v is string => typeof v === "string" && v.trim() !== "")
        .map((v) => v.trim()),
    ),
  );
  const taskIds = Array.from(
    new Set(
      containers
        .flatMap((c) => [c.taskId, c.task_id])
        .filter((v): v is string => typeof v === "string" && v.trim() !== "")
        .map((v) => v.trim()),
    ),
  );
  const taskTypedCandidates: unknown[] = [
    taskObj?.status,
    payload.taskStatus,
    payload.task_status,
    taskObj?.taskStatus,
    taskObj?.task_status,
    payload.localStatus,
    payload.local_status,
    taskObj?.localStatus,
    taskObj?.local_status,
  ];
  const orderTypedCandidates: unknown[] = [
    orderRec?.status,
    payload.orderStatus,
    payload.order_status,
    taskObj?.orderStatus,
    taskObj?.order_status,
    orderRec?.orderStatus,
    orderRec?.order_status,
  ];
  const statuses: AcceptedDriverTaskStatus[] = [];
  let hasInvalidOrRejectedStatus = false;
  const addStatus = (candidate: AcceptedDriverTaskStatus | null) => {
    if (candidate !== null && !statuses.includes(candidate)) {
      statuses.push(candidate);
    }
  };
  for (const candidate of taskTypedCandidates) {
    if (candidate === undefined) {
      continue;
    }
    if (typeof candidate === "string") {
      const normalized = candidate.trim().toLowerCase();
      if (ACCEPTED_DRIVER_TASK_STATUS_SET.has(normalized)) {
        addStatus(normalized as AcceptedDriverTaskStatus);
      } else {
        hasInvalidOrRejectedStatus = true;
      }
    } else {
      hasInvalidOrRejectedStatus = true;
    }
  }
  for (const candidate of orderTypedCandidates) {
    if (candidate === undefined) {
      continue;
    }
    if (typeof candidate === "string") {
      const mapped = normalizeAcceptedOrderStatusToTaskProgress(
        candidate.trim().toLowerCase(),
      );
      if (mapped !== null) {
        addStatus(mapped);
      } else {
        hasInvalidOrRejectedStatus = true;
      }
    } else {
      hasInvalidOrRejectedStatus = true;
    }
  }
  for (const statusContainer of [payload, ...(dataObj ? [dataObj] : [])]) {
    if ("status" in statusContainer && statusContainer.status !== undefined) {
      if (typeof statusContainer.status === "string") {
        const normalizedTop = statusContainer.status.trim().toLowerCase();
        if (isOwnedOrderRecordLike(statusContainer, normalizedTop)) {
          const mappedTop =
            normalizeAcceptedOrderStatusToTaskProgress(normalizedTop);
          if (mappedTop !== null) {
            addStatus(mappedTop);
          } else {
            hasInvalidOrRejectedStatus = true;
          }
        } else if (ACCEPTED_DRIVER_TASK_STATUS_SET.has(normalizedTop)) {
          addStatus(normalizedTop as AcceptedDriverTaskStatus);
        } else if (NON_ACCEPTED_DRIVER_TASK_STATUS_SET.has(normalizedTop)) {
          hasInvalidOrRejectedStatus = true;
        }
      } else if (
        taskObj !== null ||
        orderRec !== null ||
        "orderId" in statusContainer ||
        "order_id" in statusContainer ||
        "taskId" in statusContainer ||
        "task_id" in statusContainer
      ) {
        hasInvalidOrRejectedStatus = true;
      }
    }
  }
  const status: AcceptedDriverTaskStatus | null = statuses[0] ?? null;
  const timeContainers: Record<string, unknown>[] = [
    ...(taskObj ? [taskObj] : []),
    ...(orderRec ? [orderRec] : []),
    ...(dataObj ? [dataObj] : []),
    payload,
  ];
  const firstPresentField = (keys: readonly string[]): unknown => {
    for (const c of timeContainers) {
      for (const k of keys) {
        if (c[k] !== undefined) {
          return c[k];
        }
      }
    }
    return undefined;
  };
  const collectTimestamps = (
    keys: readonly string[],
  ): { values: bigint[]; hasInvalid: boolean; hasNull: boolean } => {
    const values: bigint[] = [];
    let hasInvalid = false;
    let hasNull = false;
    for (const c of timeContainers) {
      for (const k of keys) {
        if (c[k] !== undefined) {
          if (c[k] === null) {
            hasNull = true;
          } else {
            const parsed = parseUtcTimestampUs(c[k]);
            if (parsed === null) {
              hasInvalid = true;
            } else if (!values.includes(parsed)) {
              values.push(parsed);
            }
          }
        }
      }
    }
    return { values, hasInvalid, hasNull };
  };
  const completedInfo = collectTimestamps([
    "completedAt",
    "completed_at",
    "completed_at_utc",
  ]);
  const acceptedInfo = collectTimestamps([
    "acceptedAt",
    "accepted_at",
    "accepted_at_utc",
  ]);
  const departedInfo = collectTimestamps([
    "departedAt",
    "departed_at",
    "departed_at_utc",
  ]);
  const arrivedPickupInfo = collectTimestamps([
    "arrivedPickupAt",
    "arrived_pickup_at",
    "arrived_pickup_at_utc",
  ]);
  const startedInfo = collectTimestamps([
    "startedAt",
    "started_at",
    "started_at_utc",
  ]);
  const updatedInfo = collectTimestamps(["updatedAt", "updated_at"]);
  const fallbackObservedAtUs = parseUtcTimestampUs(
    firstPresentField([
      "updatedAt",
      "updated_at",
      "observedAtUtc",
      "observed_at_utc",
    ]),
  );
  const collectTaskLinkIds = (
    camelKey: string,
    snakeKey: string,
  ): { values: string[]; hasInvalid: boolean; hasNull: boolean } => {
    const values = new Set<string>();
    let hasInvalid = false;
    let hasNull = false;
    for (const c of containers) {
      const hasCamel = camelKey in c && c[camelKey] !== undefined;
      const hasSnake = snakeKey in c && c[snakeKey] !== undefined;
      if (hasCamel && hasSnake && c[camelKey] !== c[snakeKey]) {
        hasInvalid = true;
      }
      for (const k of [camelKey, snakeKey] as const) {
        if (!(k in c) || c[k] === undefined) {
          continue;
        }
        const raw = c[k];
        if (raw === null) {
          hasNull = true;
        } else if (
          !isValidReferenceId(raw, { allowSyntheticTaskPrefix: true })
        ) {
          hasInvalid = true;
        } else {
          values.add(raw.trim());
        }
      }
    }
    return { values: Array.from(values), hasInvalid, hasNull };
  };
  const vehicleIdInfo = collectTaskLinkIds("vehicleId", "vehicle_id");
  const assignmentIdInfo = collectTaskLinkIds("assignmentId", "assignment_id");
  const dispatchJobIdInfo = collectTaskLinkIds(
    "dispatchJobId",
    "dispatch_job_id",
  );
  return {
    orderIds,
    taskIds,
    vehicleIds: vehicleIdInfo.values,
    hasInvalidVehicleId: vehicleIdInfo.hasInvalid,
    hasNullVehicleId: vehicleIdInfo.hasNull,
    assignmentIds: assignmentIdInfo.values,
    hasInvalidAssignmentId: assignmentIdInfo.hasInvalid,
    hasNullAssignmentId: assignmentIdInfo.hasNull,
    dispatchJobIds: dispatchJobIdInfo.values,
    hasInvalidDispatchJobId: dispatchJobIdInfo.hasInvalid,
    hasNullDispatchJobId: dispatchJobIdInfo.hasNull,
    status,
    statuses,
    hasInvalidOrRejectedStatus,
    completedAtUs: completedInfo.values[0] ?? null,
    completedAtValues: completedInfo.values,
    hasInvalidCompletedAt: completedInfo.hasInvalid,
    hasNullCompletedAt: completedInfo.hasNull,
    acceptedAtUs: acceptedInfo.values[0] ?? null,
    acceptedAtValues: acceptedInfo.values,
    hasInvalidAcceptedAt: acceptedInfo.hasInvalid,
    hasNullAcceptedAt: acceptedInfo.hasNull,
    departedAtValues: departedInfo.values,
    hasInvalidDepartedAt: departedInfo.hasInvalid,
    hasNullDepartedAt: departedInfo.hasNull,
    arrivedPickupAtValues: arrivedPickupInfo.values,
    hasInvalidArrivedPickupAt: arrivedPickupInfo.hasInvalid,
    hasNullArrivedPickupAt: arrivedPickupInfo.hasNull,
    startedAtValues: startedInfo.values,
    hasInvalidStartedAt: startedInfo.hasInvalid,
    hasNullStartedAt: startedInfo.hasNull,
    updatedAtValues: updatedInfo.values,
    hasInvalidUpdatedAt: updatedInfo.hasInvalid || updatedInfo.hasNull,
    observedAtUs: metaObservedAtUs ?? fallbackObservedAtUs,
  };
}

interface ExtractedDeviceBindingRecord {
  kind: "binding" | "session";
  bindingId: string | null;
  deviceId: string | null;
  driverId: string | null;
  identityDriverId: string | null;
  issuedAtUs: bigint | null;
  revokedAtUs: bigint | null;
  isExplicitlyRevoked: boolean;
  isExplicitlyActive: boolean;
  inCleanupWindow: boolean;
}

interface ExtractedDeviceBindingMetadata {
  outerDriverId: string | null;
  records: ExtractedDeviceBindingRecord[];
  bindingIds: string[];
  deviceIds: string[];
  driverIds: string[];
  issuedAtUs: bigint | null;
  sessionIssuedAtUsList: bigint[];
  bindingIssuedAtUsList: bigint[];
  revokedAtUs: bigint | null;
  isMultiBindingList: boolean;
}

function inspectNullOrEmptyProof(
  value: unknown,
): "none" | "null_only" | "empty_or_invalid" {
  if (typeof value === "string") {
    let sawNullOnly = false;
    for (const obs of extractValidStructuredObservationsFromString(value)) {
      const segKind = inspectNullOrEmptyProof(obs.payload);
      if (segKind === "empty_or_invalid") {
        return "empty_or_invalid";
      }
      if (segKind === "null_only") {
        sawNullOnly = true;
      }
    }
    return sawNullOnly ? "null_only" : "none";
  }
  const target: unknown = value;
  if (!isRecord(target)) {
    return "none";
  }
  const containers = collectStructuredPayloadContainers(target, [], 6);
  let sawNullOnly = false;
  for (const container of containers) {
    if ("proof" in container) {
      const p = container.proof;
      if (p === null) {
        sawNullOnly = true;
      } else if (
        !isRecord(p) ||
        !Array.isArray(p.photos) ||
        p.photos.length === 0
      ) {
        return "empty_or_invalid";
      }
    }
    if ("photos" in container) {
      if (!Array.isArray(container.photos) || container.photos.length === 0) {
        return "empty_or_invalid";
      }
    }
  }
  return sawNullOnly ? "null_only" : "none";
}

function hasExplicitNullOrEmptyProof(value: unknown): boolean {
  return inspectNullOrEmptyProof(value) !== "none";
}

const CLEANUP_NON_REVOKED_STATUSES = new Set([
  "active",
  "valid",
  "bound",
  "open",
  "live",
  "enabled",
  "in_use",
  "not_revoked",
  "pending",
]);

const CLEANUP_DOMAIN_REVOKED_STATUSES = new Set([
  "revoked",
  "logged_out",
  "terminated",
  "invalidated",
  "inactive",
  "cleaned_up",
  "closed",
  "completed",
]);

const CLEANUP_REVOKED_STATUSES = new Set([
  ...CLEANUP_DOMAIN_REVOKED_STATUSES,
  "confirmed",
  "verified",
]);

function extractDeviceBindingMetadataList(
  value: unknown,
  windowCtx?: {
    utcStartUs: bigint | null;
    utcEndUs: bigint | null;
    devWindowStartUs: bigint | null;
    devWindowEndUs: bigint | null;
  },
): ExtractedDeviceBindingMetadata[] {
  if (typeof value === "string") {
    return extractValidStructuredObservationsFromString(value).map((obs) =>
      extractDeviceBindingMetadata(obs.payload, windowCtx),
    );
  }
  return [extractDeviceBindingMetadata(value, windowCtx)];
}

function extractDeviceBindingMetadata(
  value: unknown,
  windowCtx?: {
    utcStartUs: bigint | null;
    utcEndUs: bigint | null;
    devWindowStartUs: bigint | null;
    devWindowEndUs: bigint | null;
  },
): ExtractedDeviceBindingMetadata {
  const empty: ExtractedDeviceBindingMetadata = {
    outerDriverId: null,
    records: [],
    bindingIds: [],
    deviceIds: [],
    driverIds: [],
    issuedAtUs: null,
    sessionIssuedAtUsList: [],
    bindingIssuedAtUsList: [],
    revokedAtUs: null,
    isMultiBindingList: false,
  };
  const target: unknown = value;
  if (typeof value === "string") {
    const list = extractDeviceBindingMetadataList(value, windowCtx);
    if (list.length === 0) {
      return empty;
    }
    if (list.length === 1) {
      return list[0]!;
    }
    const bindingIds = new Set<string>();
    const deviceIds = new Set<string>();
    const driverIds = new Set<string>();
    const sessionIssuedAtUsSet = new Set<bigint>();
    const bindingIssuedAtUsSet = new Set<bigint>();
    const records: ExtractedDeviceBindingRecord[] = [];
    let outerDriverId: string | null = null;
    let revokedAtUs: bigint | null = null;
    let isMultiBindingList = false;
    for (const seg of list) {
      if (seg.outerDriverId && outerDriverId === null) {
        outerDriverId = seg.outerDriverId;
      }
      if (seg.isMultiBindingList) {
        isMultiBindingList = true;
      }
      if (seg.revokedAtUs !== null && revokedAtUs === null) {
        revokedAtUs = seg.revokedAtUs;
      }
      records.push(...seg.records);
      for (const bid of seg.bindingIds) {
        bindingIds.add(bid);
      }
      for (const did of seg.deviceIds) {
        deviceIds.add(did);
      }
      for (const drid of seg.driverIds) {
        driverIds.add(drid);
      }
      for (const sTs of seg.sessionIssuedAtUsList) {
        sessionIssuedAtUsSet.add(sTs);
      }
      for (const bTs of seg.bindingIssuedAtUsList) {
        bindingIssuedAtUsSet.add(bTs);
      }
    }
    const sessionIssuedAtUsList = Array.from(sessionIssuedAtUsSet);
    const bindingIssuedAtUsList = Array.from(bindingIssuedAtUsSet);
    return {
      outerDriverId,
      records,
      bindingIds: Array.from(bindingIds),
      deviceIds: Array.from(deviceIds),
      driverIds: Array.from(driverIds),
      issuedAtUs: sessionIssuedAtUsList[0] ?? bindingIssuedAtUsList[0] ?? null,
      sessionIssuedAtUsList,
      bindingIssuedAtUsList,
      revokedAtUs,
      isMultiBindingList,
    };
  }

  const readId = (
    obj: Record<string, unknown>,
    camel: string,
    snake: string,
  ): string | null => {
    const raw = obj[camel] ?? obj[snake];
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
  };

  const extractIdentityDriverId = (
    obj: Record<string, unknown>,
  ): string | null => {
    if (!isRecord(obj.identity)) {
      return null;
    }
    const idObj = obj.identity;
    const rawActorType = idObj.actorType ?? idObj.actor_type;
    if (
      rawActorType !== undefined &&
      (typeof rawActorType !== "string" ||
        rawActorType.trim().toLowerCase() !== "driver_user")
    ) {
      return null;
    }
    const rawRealm = idObj.realm;
    if (
      rawRealm !== undefined &&
      (typeof rawRealm !== "string" ||
        rawRealm.trim().toLowerCase() !== "driver")
    ) {
      return null;
    }
    return readId(idObj, "actorId", "actor_id");
  };

  const toRecordEntry = (
    obj: Record<string, unknown>,
    fallbackDriverId: string | null,
    kind: "binding" | "session",
  ): ExtractedDeviceBindingRecord => {
    const bindingId = readId(obj, "bindingId", "binding_id");
    const deviceId = readId(obj, "deviceId", "device_id");
    const identityDriverId = extractIdentityDriverId(obj);
    const driverId =
      readId(obj, "driverId", "driver_id") ??
      identityDriverId ??
      fallbackDriverId;
    const issuedAtUs = parseUtcTimestampUs(obj.issuedAt ?? obj.issued_at);
    const revokedAtUs = parseUtcTimestampUs(
      obj.revokedAt ?? obj.revoked_at ?? obj.revoked_at_utc,
    );
    let hasAnyStatusKey = false;
    let hasNonRevokedStatus = false;
    let hasRevokedStatus = false;
    for (const statusKey of [
      "status",
      "bindingStatus",
      "binding_status",
      "sessionStatus",
      "session_status",
    ] as const) {
      if (statusKey in obj && obj[statusKey] !== undefined) {
        hasAnyStatusKey = true;
        const rawStatus = obj[statusKey];
        const normalizedStatus =
          typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
        if (
          normalizedStatus !== "" &&
          CLEANUP_NON_REVOKED_STATUSES.has(normalizedStatus)
        ) {
          hasNonRevokedStatus = true;
        }
        if (
          normalizedStatus !== "" &&
          CLEANUP_REVOKED_STATUSES.has(normalizedStatus)
        ) {
          hasRevokedStatus = true;
        }
      }
    }
    const hasNegBool =
      obj.sessionRevoked === false ||
      obj.session_revoked === false ||
      obj.revoked === false ||
      obj.loggedOut === false ||
      obj.logged_out === false ||
      obj.active === true ||
      obj.isActive === true ||
      obj.is_active === true;
    const isExplicitlyActive = hasNegBool || hasNonRevokedStatus;
    const isExplicitlyRevoked =
      !isExplicitlyActive &&
      (hasRevokedStatus ||
        (!hasAnyStatusKey && revokedAtUs !== null) ||
        obj.sessionRevoked === true ||
        obj.session_revoked === true ||
        obj.revoked === true);
    const inCleanupWindow =
      revokedAtUs !== null &&
      (windowCtx
        ? isTimestampInWindows(
            revokedAtUs,
            windowCtx.utcStartUs,
            windowCtx.utcEndUs,
            windowCtx.devWindowStartUs,
            windowCtx.devWindowEndUs,
          )
        : true);
    return {
      kind,
      bindingId,
      deviceId,
      driverId,
      identityDriverId,
      issuedAtUs,
      revokedAtUs,
      isExplicitlyRevoked,
      isExplicitlyActive,
      inCleanupWindow,
    };
  };

  const inferObjectBindingKind = (
    obj: Record<string, unknown>,
  ): "binding" | "session" => {
    const hasSessionOnlyKey =
      "identity" in obj ||
      "tokenType" in obj ||
      "token_type" in obj ||
      "expiresIn" in obj ||
      "expires_in" in obj ||
      "refreshExpiresIn" in obj ||
      "refresh_expires_in" in obj;
    const hasBindingSummaryKey =
      "refreshedAt" in obj ||
      "refreshed_at" in obj ||
      "revokedAt" in obj ||
      "revoked_at" in obj ||
      "revoked_at_utc" in obj ||
      "deviceLabel" in obj ||
      "device_label" in obj ||
      "bindingStatus" in obj ||
      "binding_status" in obj;
    return hasBindingSummaryKey && !hasSessionOnlyKey ? "binding" : "session";
  };

  let outerDriverId: string | null = null;
  let isMultiBindingList = false;
  const records: ExtractedDeviceBindingRecord[] = [];

  const inspectObjectNode = (
    obj: Record<string, unknown>,
    visited: Set<Record<string, unknown>> = new Set(),
    depth = 0,
  ): void => {
    if (visited.has(obj) || depth > 6) {
      return;
    }
    visited.add(obj);
    const nodeDriverId =
      readId(obj, "driverId", "driver_id") ?? extractIdentityDriverId(obj);
    if (nodeDriverId && outerDriverId === null) {
      outerDriverId = nodeDriverId;
    }
    const listCandidate =
      obj.bindings ?? obj.deviceBindings ?? obj.device_bindings ?? obj.items;
    if (Array.isArray(listCandidate)) {
      isMultiBindingList = true;
      for (const item of listCandidate) {
        if (isRecord(item)) {
          records.push(toRecordEntry(item, nodeDriverId, "binding"));
        }
      }
      return;
    }
    const wrappedChildren = Object.entries(obj).filter(
      ([k, v]) =>
        NON_NATIVE_PURE_ENTITY_WRAPPER_KEYS.has(
          canonicalizeKeyForComparison(k),
        ) &&
        (isRecord(v) || Array.isArray(v)),
    );
    const nestedEntries: Array<{
      obj: Record<string, unknown>;
      kind: "binding" | "session";
    }> = [];
    for (const nestedKey of [
      "binding",
      "deviceBinding",
      "device_binding",
      "session",
    ] as const) {
      const candidate = obj[nestedKey];
      if (isRecord(candidate)) {
        nestedEntries.push({
          obj: candidate,
          kind: nestedKey === "session" ? "session" : "binding",
        });
      }
    }
    if (nestedEntries.length > 0) {
      const directTargetEntry = toRecordEntry(
        obj,
        nodeDriverId,
        inferObjectBindingKind(obj),
      );
      if (
        directTargetEntry.bindingId !== null ||
        directTargetEntry.deviceId !== null ||
        directTargetEntry.issuedAtUs !== null ||
        directTargetEntry.revokedAtUs !== null ||
        directTargetEntry.isExplicitlyRevoked ||
        directTargetEntry.isExplicitlyActive
      ) {
        records.push(directTargetEntry);
      }
      for (const nestedEntry of nestedEntries) {
        records.push(
          toRecordEntry(nestedEntry.obj, nodeDriverId, nestedEntry.kind),
        );
      }
    } else {
      const directTargetEntry = toRecordEntry(
        obj,
        nodeDriverId,
        inferObjectBindingKind(obj),
      );
      const hasEnvelopeOrWrapperChild =
        (obj === target &&
          "data" in obj &&
          (isRecord(obj.data) || Array.isArray(obj.data))) ||
        wrappedChildren.length > 0;
      if (
        !hasEnvelopeOrWrapperChild ||
        directTargetEntry.bindingId !== null ||
        directTargetEntry.deviceId !== null ||
        directTargetEntry.driverId !== null ||
        directTargetEntry.issuedAtUs !== null ||
        directTargetEntry.revokedAtUs !== null ||
        directTargetEntry.isExplicitlyRevoked ||
        directTargetEntry.isExplicitlyActive
      ) {
        records.push(directTargetEntry);
      }
    }
    for (const [, child] of wrappedChildren) {
      if (Array.isArray(child)) {
        isMultiBindingList = true;
        for (const item of child) {
          if (isRecord(item)) {
            records.push(
              toRecordEntry(item, outerDriverId ?? nodeDriverId, "binding"),
            );
          }
        }
      } else if (isRecord(child)) {
        inspectObjectNode(child, visited, depth + 1);
        if ("data" in child) {
          if (Array.isArray(child.data)) {
            isMultiBindingList = true;
            for (const item of child.data) {
              if (isRecord(item)) {
                records.push(
                  toRecordEntry(item, outerDriverId ?? nodeDriverId, "binding"),
                );
              }
            }
          } else if (isRecord(child.data)) {
            inspectObjectNode(child.data, visited, depth + 2);
          }
        }
      }
    }
  };

  const rootVisited = new Set<Record<string, unknown>>();
  if (Array.isArray(target)) {
    isMultiBindingList = true;
    for (const item of target) {
      if (isRecord(item)) {
        records.push(toRecordEntry(item, null, "binding"));
      }
    }
  } else if (isRecord(target)) {
    inspectObjectNode(target, rootVisited, 0);
    if ("data" in target) {
      if (Array.isArray(target.data)) {
        isMultiBindingList = true;
        for (const item of target.data) {
          if (isRecord(item)) {
            records.push(toRecordEntry(item, outerDriverId, "binding"));
          }
        }
      } else if (isRecord(target.data)) {
        inspectObjectNode(target.data, rootVisited, 1);
      }
    }
  } else {
    return empty;
  }

  const bindingIds = new Set<string>();
  const deviceIds = new Set<string>();
  const driverIds = new Set<string>();
  if (outerDriverId) {
    driverIds.add(outerDriverId);
  }
  const sessionIssuedAtUsSet = new Set<bigint>();
  const bindingIssuedAtUsSet = new Set<bigint>();
  let revokedAtUs: bigint | null = null;
  for (const rec of records) {
    if (rec.bindingId) {
      bindingIds.add(rec.bindingId);
    }
    if (rec.deviceId) {
      deviceIds.add(rec.deviceId);
    }
    if (rec.driverId) {
      driverIds.add(rec.driverId);
    }
    if (rec.identityDriverId) {
      driverIds.add(rec.identityDriverId);
    }
    if (rec.issuedAtUs !== null) {
      if (rec.kind === "binding") {
        bindingIssuedAtUsSet.add(rec.issuedAtUs);
      } else {
        sessionIssuedAtUsSet.add(rec.issuedAtUs);
      }
    }
    if (rec.revokedAtUs !== null && revokedAtUs === null) {
      revokedAtUs = rec.revokedAtUs;
    }
  }
  const sessionIssuedAtUsList = Array.from(sessionIssuedAtUsSet);
  const bindingIssuedAtUsList = Array.from(bindingIssuedAtUsSet);
  const issuedAtUs =
    sessionIssuedAtUsList[0] ?? bindingIssuedAtUsList[0] ?? null;
  return {
    outerDriverId,
    records,
    bindingIds: Array.from(bindingIds),
    deviceIds: Array.from(deviceIds),
    driverIds: Array.from(driverIds),
    issuedAtUs,
    sessionIssuedAtUsList,
    bindingIssuedAtUsList,
    revokedAtUs,
    isMultiBindingList,
  };
}

function getNormalizedPhotoDedupKeys(entry: unknown): {
  canonical: string;
  ref: string | null;
  hash: string | null;
} {
  if (typeof entry === "string") {
    const trimmed = entry.trim().toLowerCase();
    return isValidSha64(trimmed)
      ? { canonical: trimmed, ref: null, hash: trimmed }
      : { canonical: trimmed, ref: trimmed, hash: null };
  }
  const rec = isRecord(entry) ? entry : {};
  const rawRef =
    rec.id ??
    rec.photoId ??
    rec.photo_id ??
    rec.ref ??
    rec.photoRef ??
    rec.photo_ref ??
    rec.url;
  const rawHash = rec.sha256 ?? rec.photoSha256 ?? rec.photo_sha256 ?? rec.hash;
  const ref =
    typeof rawRef === "string" && rawRef.trim() !== ""
      ? rawRef.trim().toLowerCase()
      : null;
  const hash =
    typeof rawHash === "string" && rawHash.trim() !== ""
      ? rawHash.trim().toLowerCase()
      : null;
  return {
    canonical: `${ref ?? ""}#${hash ?? ""}`,
    ref,
    hash,
  };
}

function summarizeContainersProof(
  containers: readonly Record<string, unknown>[],
): {
  hasActualProof: boolean;
  distinctPhotoCount: number;
  expenseItemCount: number;
  signatureId: string | null;
  minPhotoCount: number | null;
} {
  const proofHolder = containers.find((c) => "proof" in c && isRecord(c.proof));
  const photosHolder = containers.find(
    (c) => "photos" in c && Array.isArray(c.photos),
  );
  let hasActualProof = false;
  let distinctPhotoCount = 0;
  let expenseItemCount = 0;
  let signatureId: string | null = null;
  const countDistinctPhotos = (arr: readonly unknown[]): number => {
    const seenCanonical = new Set<string>();
    for (const item of arr) {
      if (isValidPhotoEntry(item)) {
        seenCanonical.add(getNormalizedPhotoDedupKeys(item).canonical);
      }
    }
    return seenCanonical.size;
  };
  if (proofHolder && isRecord(proofHolder.proof)) {
    const rp = proofHolder.proof;
    hasActualProof = true;
    if (Array.isArray(rp.photos)) {
      distinctPhotoCount = countDistinctPhotos(rp.photos);
    }
    const rawExp = rp.expenseItems ?? rp.expense_items;
    if (Array.isArray(rawExp)) {
      expenseItemCount = rawExp.length;
    }
    const rawSig = rp.signatureId ?? rp.signature_id;
    if (typeof rawSig === "string" && rawSig.trim() !== "") {
      signatureId = rawSig.trim();
    }
  } else if (photosHolder && Array.isArray(photosHolder.photos)) {
    hasActualProof = true;
    distinctPhotoCount = countDistinctPhotos(photosHolder.photos);
  }
  let minPhotoCount: number | null = null;
  for (const c of containers) {
    const rawReq =
      "proofRequirements" in c
        ? c.proofRequirements
        : "proof_requirements" in c
          ? c.proof_requirements
          : undefined;
    if (isRecord(rawReq)) {
      const mp = rawReq.minPhotoCount ?? rawReq.min_photo_count;
      if (typeof mp === "number" && Number.isInteger(mp) && mp >= 0) {
        minPhotoCount = mp;
      }
    }
  }
  return {
    hasActualProof,
    distinctPhotoCount,
    expenseItemCount,
    signatureId,
    minPhotoCount,
  };
}

function validateProofComplianceGates(
  containers: readonly Record<string, unknown>[],
): string | null {
  const actualProof = summarizeContainersProof(containers);
  for (const c of containers) {
    const hasCamel = "complianceGates" in c;
    const hasSnake = "compliance_gates" in c;
    if (!hasCamel && !hasSnake) {
      continue;
    }
    if (
      hasCamel &&
      hasSnake &&
      c.complianceGates !== undefined &&
      c.compliance_gates !== undefined &&
      stableStringify(c.complianceGates) !== stableStringify(c.compliance_gates)
    ) {
      return "proof_compliance_gate_not_clear";
    }
    const rawGates = hasCamel ? c.complianceGates : c.compliance_gates;
    if (rawGates === undefined) {
      continue;
    }
    if (!Array.isArray(rawGates)) {
      return "proof_compliance_gate_not_clear";
    }
    for (const gate of rawGates) {
      if (!isRecord(gate)) {
        return "proof_compliance_gate_not_clear";
      }
      const gateTypeVals = [gate.gateType, gate.gate_type, gate.type].filter(
        (v) => v !== undefined,
      );
      if (new Set(gateTypeVals.map((v) => String(v))).size > 1) {
        return "proof_compliance_gate_not_clear";
      }
      const rawGateType = gate.gateType ?? gate.gate_type ?? gate.type;
      const normGateType =
        typeof rawGateType === "string" ? rawGateType.trim().toLowerCase() : "";
      if (normGateType !== "proof") {
        continue;
      }
      const normState =
        typeof gate.state === "string" ? gate.state.trim().toLowerCase() : "";
      if (normState !== "clear" || gate.blocking === true) {
        return "proof_compliance_gate_not_clear";
      }
      const hasCamelEv = "evidenceState" in gate;
      const hasSnakeEv = "evidence_state" in gate;
      if (
        hasCamelEv &&
        hasSnakeEv &&
        gate.evidenceState !== undefined &&
        gate.evidence_state !== undefined &&
        gate.evidenceState !== gate.evidence_state
      ) {
        return "proof_compliance_gate_not_clear";
      }
      const rawEvState = hasCamelEv ? gate.evidenceState : gate.evidence_state;
      if (rawEvState !== undefined) {
        const normEvState =
          typeof rawEvState === "string" ? rawEvState.trim().toLowerCase() : "";
        if (normEvState !== "verified") {
          return "proof_compliance_gate_not_clear";
        }
      }
      const hasCamelMiss = "missingItems" in gate;
      const hasSnakeMiss = "missing_items" in gate;
      if (
        hasCamelMiss &&
        hasSnakeMiss &&
        gate.missingItems !== undefined &&
        gate.missing_items !== undefined &&
        stableStringify(gate.missingItems) !==
          stableStringify(gate.missing_items)
      ) {
        return "proof_compliance_gate_not_clear";
      }
      const rawMissing = hasCamelMiss ? gate.missingItems : gate.missing_items;
      if (
        rawMissing !== undefined &&
        (!Array.isArray(rawMissing) || rawMissing.length > 0)
      ) {
        return "proof_compliance_gate_not_clear";
      }
      if (Array.isArray(gate.impacts)) {
        for (const impact of gate.impacts) {
          if (
            isRecord(impact) &&
            impact.stage === "completion" &&
            impact.effect !== "clear"
          ) {
            return "proof_compliance_gate_not_clear";
          }
        }
      }
      const hasCamelRefs = "evidenceRefs" in gate;
      const hasSnakeRefs = "evidence_refs" in gate;
      if (
        hasCamelRefs &&
        hasSnakeRefs &&
        gate.evidenceRefs !== undefined &&
        gate.evidence_refs !== undefined &&
        stableStringify(gate.evidenceRefs) !==
          stableStringify(gate.evidence_refs)
      ) {
        return "proof_compliance_gate_evidence_mismatch";
      }
      const rawEvRefs = hasCamelRefs ? gate.evidenceRefs : gate.evidence_refs;
      if (rawEvRefs !== undefined) {
        if (
          !Array.isArray(rawEvRefs) ||
          rawEvRefs.some((r) => !isNonEmptyString(r))
        ) {
          return "proof_compliance_gate_evidence_mismatch";
        }
        const photoRefCounts: number[] = [];
        const expenseRefCounts: number[] = [];
        const otherRefs: string[] = [];
        for (const rawRef of rawEvRefs) {
          const ref = String(rawRef).trim();
          const photoMatch = /^photos:(\d+)$/i.exec(ref);
          if (photoMatch) {
            photoRefCounts.push(Number.parseInt(photoMatch[1]!, 10));
            continue;
          }
          const expenseMatch = /^expense_items:(\d+)$/i.exec(ref);
          if (expenseMatch) {
            expenseRefCounts.push(Number.parseInt(expenseMatch[1]!, 10));
            continue;
          }
          otherRefs.push(ref);
        }
        if (
          photoRefCounts.length > 1 ||
          new Set(photoRefCounts).size > 1 ||
          photoRefCounts.some((count) => count <= 0)
        ) {
          return "proof_compliance_gate_evidence_mismatch";
        }
        if (photoRefCounts.length > 0) {
          const refPhotoCount = photoRefCounts[0]!;
          if (
            actualProof.hasActualProof &&
            refPhotoCount !== actualProof.distinctPhotoCount
          ) {
            return "proof_compliance_gate_evidence_mismatch";
          }
          if (
            actualProof.minPhotoCount !== null &&
            refPhotoCount < actualProof.minPhotoCount
          ) {
            return "proof_compliance_gate_evidence_mismatch";
          }
        } else if (
          actualProof.hasActualProof &&
          actualProof.distinctPhotoCount > 0
        ) {
          return "proof_compliance_gate_evidence_mismatch";
        }
        if (
          expenseRefCounts.length > 1 ||
          new Set(expenseRefCounts).size > 1 ||
          expenseRefCounts.some((count) => count <= 0)
        ) {
          return "proof_compliance_gate_evidence_mismatch";
        }
        if (expenseRefCounts.length > 0) {
          const refExpenseCount = expenseRefCounts[0]!;
          if (
            actualProof.hasActualProof &&
            refExpenseCount !== actualProof.expenseItemCount
          ) {
            return "proof_compliance_gate_evidence_mismatch";
          }
        } else if (
          actualProof.hasActualProof &&
          actualProof.expenseItemCount > 0
        ) {
          return "proof_compliance_gate_evidence_mismatch";
        }
        if (actualProof.hasActualProof) {
          if (actualProof.signatureId === null) {
            if (otherRefs.length > 0) {
              return "proof_compliance_gate_evidence_mismatch";
            }
          } else if (
            otherRefs.length !== 1 ||
            otherRefs[0] !== actualProof.signatureId
          ) {
            return "proof_compliance_gate_evidence_mismatch";
          }
        }
      }
    }
  }
  return null;
}

function hasActiveProofRequirement(
  containers: readonly Record<string, unknown>[],
): boolean {
  for (const c of containers) {
    const rawReq =
      "proofRequirements" in c
        ? c.proofRequirements
        : "proof_requirements" in c
          ? c.proof_requirements
          : undefined;
    if (rawReq !== undefined && rawReq !== null) {
      if (!isRecord(rawReq)) {
        return true;
      }
      const minP = rawReq.minPhotoCount ?? rawReq.min_photo_count;
      const signoff = rawReq.signoffRequired ?? rawReq.signoff_required;
      const expense =
        rawReq.expenseProofRequired ?? rawReq.expense_proof_required;
      if (
        (typeof minP === "number" && minP > 0) ||
        (minP !== undefined && typeof minP !== "number") ||
        signoff === true ||
        (signoff !== undefined && typeof signoff !== "boolean") ||
        expense === true ||
        (expense !== undefined && typeof expense !== "boolean")
      ) {
        return true;
      }
    }
  }
  return false;
}

function validateStructuredProofPayload(
  orderObj: Record<string, unknown>,
  payload: Record<string, unknown>,
  primaryOrderContainers: readonly Record<string, unknown>[] = [
    orderObj,
    payload,
  ],
  requireProofBundle = true,
): string | null {
  const proofContainers: Record<string, unknown>[] = [orderObj, payload];
  for (const c of primaryOrderContainers) {
    if (!proofContainers.includes(c)) {
      proofContainers.push(c);
    }
  }
  const proofHolders = proofContainers.filter(
    (c) => "proof" in c && c.proof !== undefined,
  );
  const photosHolders = proofContainers.filter(
    (c) => "photos" in c && c.photos !== undefined,
  );

  let photoCount = 0;
  let signatureId: unknown = undefined;
  let expenseItems: unknown = undefined;
  let hasProofBundle = false;

  const validateDistinctPhotos = (
    photos: readonly unknown[],
  ): string | null => {
    if (photos.length === 0 || photos.some((p) => !isValidPhotoEntry(p))) {
      return "missing_proof_photos";
    }
    const seenCanonical = new Set<string>();
    const seenRefs = new Set<string>();
    const seenHashes = new Set<string>();
    for (const p of photos) {
      const keys = getNormalizedPhotoDedupKeys(p);
      if (
        seenCanonical.has(keys.canonical) ||
        (keys.ref !== null && seenRefs.has(keys.ref)) ||
        (keys.hash !== null && seenHashes.has(keys.hash))
      ) {
        return "duplicate_proof_photos";
      }
      seenCanonical.add(keys.canonical);
      if (keys.ref !== null) {
        seenRefs.add(keys.ref);
      }
      if (keys.hash !== null) {
        seenHashes.add(keys.hash);
      }
    }
    return null;
  };

  interface ValidatedProofCopy {
    photoCount: number;
    signatureId: unknown;
    expenseItems: unknown;
    comparable: ComparableProofArtifacts;
  }

  const buildComparableFromCopy = (
    copyObj: Record<string, unknown>,
  ): ComparableProofArtifacts => {
    const art = extractSingleContainerProofArtifacts(copyObj);
    return {
      ...art,
      hasOrderObject: false,
      proofRequirements: emptyProofRequirements(),
    };
  };

  const validatedCopies: ValidatedProofCopy[] = [];

  for (const holder of proofHolders) {
    const rawProof = holder.proof;
    if (rawProof === null && !requireProofBundle) {
      continue;
    }
    if (!isRecord(rawProof) || !Array.isArray(rawProof.photos)) {
      return "missing_proof_bundle";
    }
    const photoErr = validateDistinctPhotos(rawProof.photos);
    if (photoErr !== null) {
      return photoErr;
    }
    for (const hashKey of ["photoSha256", "photo_sha256", "sha256"] as const) {
      const hv = rawProof[hashKey];
      if (
        hv !== undefined &&
        (typeof hv !== "string" || !isValidSha64(hv.trim().toLowerCase()))
      ) {
        return "invalid_proof_photo_hash";
      }
    }
    const hasCamelSig =
      "signatureId" in rawProof && rawProof.signatureId !== undefined;
    const hasSnakeSig =
      "signature_id" in rawProof && rawProof.signature_id !== undefined;
    if (
      hasCamelSig &&
      hasSnakeSig &&
      rawProof.signatureId !== rawProof.signature_id
    ) {
      return "invalid_proof_signature";
    }
    const hasCamelExp = "expenseItems" in rawProof;
    const hasSnakeExp = "expense_items" in rawProof;
    if (
      hasCamelExp &&
      hasSnakeExp &&
      rawProof.expenseItems !== undefined &&
      rawProof.expense_items !== undefined &&
      stableStringify(rawProof.expenseItems) !==
        stableStringify(rawProof.expense_items)
    ) {
      return "invalid_proof_expense_items";
    }
    const copySigId = hasCamelSig
      ? rawProof.signatureId
      : hasSnakeSig
        ? rawProof.signature_id
        : undefined;
    if (
      copySigId !== undefined &&
      copySigId !== null &&
      (typeof copySigId !== "string" ||
        !isValidReferenceId(copySigId, { allowSyntheticTaskPrefix: true }))
    ) {
      return "invalid_proof_signature";
    }
    const copyExpenseItems = hasCamelExp
      ? rawProof.expenseItems
      : rawProof.expense_items;
    if (copyExpenseItems !== undefined) {
      if (!Array.isArray(copyExpenseItems)) {
        return "invalid_proof_expense_items";
      }
      for (const item of copyExpenseItems) {
        if (
          !isRecord(item) ||
          !isNonEmptyString(item.type) ||
          isPlaceholderValue(item.type)
        ) {
          return "invalid_proof_expense_items";
        }
        const hasCamelAmt =
          "amountMinor" in item && item.amountMinor !== undefined;
        const hasSnakeAmt =
          "amount_minor" in item && item.amount_minor !== undefined;
        if (
          (!hasCamelAmt && !hasSnakeAmt) ||
          (hasCamelAmt && hasSnakeAmt && item.amountMinor !== item.amount_minor)
        ) {
          return "invalid_proof_expense_items";
        }
        const rawAmt = hasCamelAmt ? item.amountMinor : item.amount_minor;
        if (
          typeof rawAmt !== "number" ||
          !Number.isInteger(rawAmt) ||
          rawAmt < 0
        ) {
          return "invalid_proof_expense_items";
        }
        const hasCamelAtt =
          "attachmentId" in item && item.attachmentId !== undefined;
        const hasSnakeAtt =
          "attachment_id" in item && item.attachment_id !== undefined;
        if (
          (!hasCamelAtt && !hasSnakeAtt) ||
          (hasCamelAtt &&
            hasSnakeAtt &&
            item.attachmentId !== item.attachment_id)
        ) {
          return "invalid_proof_expense_items";
        }
        const rawAtt = hasCamelAtt ? item.attachmentId : item.attachment_id;
        if (!isValidReferenceId(rawAtt, { allowSyntheticTaskPrefix: true })) {
          return "invalid_proof_expense_items";
        }
      }
    }
    validatedCopies.push({
      photoCount: rawProof.photos.length,
      signatureId: copySigId,
      expenseItems: copyExpenseItems,
      comparable: buildComparableFromCopy(rawProof),
    });
  }

  for (const holder of photosHolders) {
    const rawPhotos = holder.photos;
    if (!Array.isArray(rawPhotos)) {
      return "missing_proof_photos";
    }
    const photoErr = validateDistinctPhotos(rawPhotos);
    if (photoErr !== null) {
      return photoErr;
    }
    validatedCopies.push({
      photoCount: rawPhotos.length,
      signatureId: undefined,
      expenseItems: undefined,
      comparable: buildComparableFromCopy({ photos: rawPhotos }),
    });
  }

  for (let i = 0; i < validatedCopies.length; i += 1) {
    for (let j = i + 1; j < validatedCopies.length; j += 1) {
      const a = validatedCopies[i]!;
      const b = validatedCopies[j]!;
      if (
        a.photoCount !== b.photoCount ||
        proofArtifactsConflict(a.comparable, b.comparable)
      ) {
        return "conflicting_proof_copies";
      }
    }
  }

  if (validatedCopies.length > 0) {
    hasProofBundle = true;
    photoCount = validatedCopies[0]!.photoCount;
    signatureId = validatedCopies.find(
      (c) => c.signatureId !== undefined,
    )?.signatureId;
    expenseItems = validatedCopies.find(
      (c) => c.expenseItems !== undefined,
    )?.expenseItems;
  } else if (requireProofBundle) {
    return "missing_proof_bundle";
  }

  for (const c of primaryOrderContainers) {
    const hasCamelReq = "proofRequirements" in c;
    const hasSnakeReq = "proof_requirements" in c;
    if (!hasCamelReq && !hasSnakeReq) {
      continue;
    }
    if (
      hasCamelReq &&
      hasSnakeReq &&
      c.proofRequirements !== undefined &&
      c.proof_requirements !== undefined &&
      stableStringify(c.proofRequirements) !==
        stableStringify(c.proof_requirements)
    ) {
      return "invalid_proof_requirements";
    }
    const rawReq = hasCamelReq ? c.proofRequirements : c.proof_requirements;
    if (rawReq === undefined || rawReq === null) {
      continue;
    }
    if (!isRecord(rawReq)) {
      return "invalid_proof_requirements";
    }
    if (
      "minPhotoCount" in rawReq &&
      "min_photo_count" in rawReq &&
      rawReq.minPhotoCount !== rawReq.min_photo_count
    ) {
      return "invalid_proof_requirements";
    }
    const rawMinPhoto = rawReq.minPhotoCount ?? rawReq.min_photo_count;
    if (rawMinPhoto !== undefined) {
      if (
        typeof rawMinPhoto !== "number" ||
        !Number.isInteger(rawMinPhoto) ||
        rawMinPhoto < 0
      ) {
        return "invalid_proof_requirements";
      }
      if (rawMinPhoto > 0 && (!hasProofBundle || photoCount < rawMinPhoto)) {
        return "proof_min_photo_count_not_met";
      }
    }
    if (
      "signoffRequired" in rawReq &&
      "signoff_required" in rawReq &&
      rawReq.signoffRequired !== rawReq.signoff_required
    ) {
      return "invalid_proof_requirements";
    }
    const rawSignoff = rawReq.signoffRequired ?? rawReq.signoff_required;
    if (rawSignoff !== undefined) {
      if (typeof rawSignoff !== "boolean") {
        return "invalid_proof_requirements";
      }
      if (
        rawSignoff &&
        (!hasProofBundle ||
          typeof signatureId !== "string" ||
          !isValidReferenceId(signatureId, { allowSyntheticTaskPrefix: true }))
      ) {
        return "proof_signoff_required";
      }
    }
    if (
      "expenseProofRequired" in rawReq &&
      "expense_proof_required" in rawReq &&
      rawReq.expenseProofRequired !== rawReq.expense_proof_required
    ) {
      return "invalid_proof_requirements";
    }
    const rawExpense =
      rawReq.expenseProofRequired ?? rawReq.expense_proof_required;
    if (rawExpense !== undefined) {
      if (typeof rawExpense !== "boolean") {
        return "invalid_proof_requirements";
      }
      if (
        rawExpense &&
        (!hasProofBundle ||
          !Array.isArray(expenseItems) ||
          expenseItems.length === 0)
      ) {
        return "proof_expense_required";
      }
    }
  }

  return null;
}

function isUnifiedDriverTaskViewLike(obj: Record<string, unknown>): boolean {
  const viewKeys = [
    "orderDomain",
    "order_domain",
    "localStatus",
    "local_status",
    "driverActionState",
    "driver_action_state",
    "allowedActions",
    "allowed_actions",
    "platformDisplayName",
    "platform_display_name",
    "fareAuthority",
    "fare_authority",
    "settlementAuthority",
    "settlement_authority",
    "driverPayoutAuthority",
    "driver_payout_authority",
    "routeLocked",
    "route_locked",
    "requiresManualFallback",
    "requires_manual_fallback",
    "requiresReauth",
    "requires_reauth",
    "nativeStatus",
    "native_status",
    "syncIssueSummary",
    "sync_issue_summary",
    "blockingReason",
    "blocking_reason",
    "pickupSummary",
    "pickup_summary",
    "dropoffSummary",
    "dropoff_summary",
    "orderSummary",
    "order_summary",
  ] as const;
  return viewKeys.some((key) => key in obj);
}

function validateCleanupNegativeBooleans(
  obj: Record<string, unknown>,
): string | null {
  if (
    obj.sessionRevoked === false ||
    obj.session_revoked === false ||
    obj.revoked === false
  ) {
    return "cleanup_session_not_revoked";
  }
  if (obj.loggedOut === false || obj.logged_out === false) {
    return "cleanup_not_logged_out";
  }
  if (obj.active === true || obj.isActive === true || obj.is_active === true) {
    return "cleanup_binding_still_active";
  }
  if (
    obj.syntheticOrderReleased === false ||
    obj.synthetic_order_released === false
  ) {
    return "cleanup_order_not_released";
  }
  if (
    obj.customerDataUntouched === false ||
    obj.customer_data_untouched === false
  ) {
    return "cleanup_customer_data_modified";
  }
  return null;
}

function validateCleanupCandidate(
  obj: Record<string, unknown>,
  ctx: StructuredObservationContext,
  metaTsUs: bigint | null,
  options?: {
    isListItem?: boolean;
    outerDriverId?: string | null;
    isAttachmentServerReadback?: boolean;
  },
): { error: string | null; revokedInWindow: boolean } {
  const negBoolErr = validateCleanupNegativeBooleans(obj);
  if (negBoolErr !== null) {
    return { error: negBoolErr, revokedInWindow: false };
  }

  const isListItem = options?.isListItem === true;
  const bindingIdKeyPresent = "bindingId" in obj || "binding_id" in obj;
  let hasValidBindingId = false;
  if (bindingIdKeyPresent) {
    const bindingId = obj.bindingId ?? obj.binding_id;
    if (
      "bindingId" in obj &&
      "binding_id" in obj &&
      obj.bindingId !== obj.binding_id
    ) {
      return { error: "invalid_cleanup_binding_id", revokedInWindow: false };
    }
    if (!isValidReferenceId(bindingId, { allowSyntheticTaskPrefix: true })) {
      return { error: "invalid_cleanup_binding_id", revokedInWindow: false };
    }
    hasValidBindingId = true;
  } else if (isListItem) {
    return { error: "invalid_cleanup_payload", revokedInWindow: false };
  }

  const deviceIdKeyPresent = "deviceId" in obj || "device_id" in obj;
  let hasValidDeviceId = false;
  if (deviceIdKeyPresent) {
    const deviceId = obj.deviceId ?? obj.device_id;
    if (
      "deviceId" in obj &&
      "device_id" in obj &&
      obj.deviceId !== obj.device_id
    ) {
      return { error: "invalid_cleanup_device_id", revokedInWindow: false };
    }
    if (!isValidReferenceId(deviceId, { allowSyntheticTaskPrefix: true })) {
      return { error: "invalid_cleanup_device_id", revokedInWindow: false };
    }
    hasValidDeviceId = true;
  }

  const driverIdKeyPresent = "driverId" in obj || "driver_id" in obj;
  let hasValidDriverId = false;
  if (driverIdKeyPresent) {
    const driverId = obj.driverId ?? obj.driver_id;
    if (
      "driverId" in obj &&
      "driver_id" in obj &&
      obj.driverId !== obj.driver_id
    ) {
      return { error: "invalid_cleanup_driver_id", revokedInWindow: false };
    }
    if (!isValidReferenceId(driverId, { allowSyntheticTaskPrefix: true })) {
      return { error: "invalid_cleanup_driver_id", revokedInWindow: false };
    }
    if (
      options?.outerDriverId &&
      String(driverId).trim() !== options.outerDriverId
    ) {
      return { error: "invalid_cleanup_driver_id", revokedInWindow: false };
    }
    hasValidDriverId = true;
  }

  let issuedAtUs: bigint | null = null;
  const rawIssuedAt = obj.issuedAt ?? obj.issued_at;
  if (rawIssuedAt !== undefined && rawIssuedAt !== null) {
    issuedAtUs = parseUtcTimestampUs(rawIssuedAt);
    if (
      issuedAtUs === null ||
      (metaTsUs !== null && issuedAtUs > metaTsUs) ||
      (ctx.devWindowEndUs !== null && issuedAtUs > ctx.devWindowEndUs) ||
      (ctx.utcEndUs !== null && issuedAtUs > ctx.utcEndUs)
    ) {
      return { error: "invalid_cleanup_issued_at", revokedInWindow: false };
    }
  }

  const rawRefreshedAt = obj.refreshedAt ?? obj.refreshed_at;
  if (rawRefreshedAt !== undefined && rawRefreshedAt !== null) {
    const refreshedAtUs = parseUtcTimestampUs(rawRefreshedAt);
    if (
      refreshedAtUs === null ||
      (issuedAtUs !== null && refreshedAtUs < issuedAtUs) ||
      (metaTsUs !== null && refreshedAtUs > metaTsUs)
    ) {
      return { error: "invalid_cleanup_refreshed_at", revokedInWindow: false };
    }
  }

  const hasRevokedAtKey =
    "revokedAt" in obj || "revoked_at" in obj || "revoked_at_utc" in obj;
  let revokedAtUs: bigint | null = null;
  let revokedInCurrentWindow = false;
  if (hasRevokedAtKey) {
    const rawRevokedAt = obj.revokedAt ?? obj.revoked_at ?? obj.revoked_at_utc;
    if (rawRevokedAt !== undefined && rawRevokedAt !== null) {
      revokedAtUs = parseUtcTimestampUs(rawRevokedAt);
      if (revokedAtUs === null) {
        return { error: "invalid_cleanup_revoked_at", revokedInWindow: false };
      }
      if (issuedAtUs !== null && revokedAtUs < issuedAtUs) {
        return { error: "invalid_cleanup_revoked_at", revokedInWindow: false };
      }
      if (metaTsUs !== null && metaTsUs < revokedAtUs) {
        return { error: "invalid_api_meta_timestamp", revokedInWindow: false };
      }
      revokedInCurrentWindow = isTimestampInWindows(
        revokedAtUs,
        ctx.utcStartUs,
        ctx.utcEndUs,
        ctx.devWindowStartUs,
        ctx.devWindowEndUs,
      );
      if (!isListItem && !revokedInCurrentWindow) {
        return { error: "invalid_cleanup_revoked_at", revokedInWindow: false };
      }
    } else if (!isListItem) {
      return { error: "invalid_cleanup_revoked_at", revokedInWindow: false };
    }
  }

  const isBindingSummaryShape =
    "refreshedAt" in obj ||
    "refreshed_at" in obj ||
    "deviceLabel" in obj ||
    "device_label" in obj ||
    "issuedAt" in obj ||
    "issued_at" in obj;

  const statusKeys = [
    "status",
    "bindingStatus",
    "binding_status",
    "sessionStatus",
    "session_status",
  ] as const;
  let presentStatusCount = 0;
  let hasNonRevoked = false;
  let hasRevoked = false;
  let hasUnknown = false;
  for (const sk of statusKeys) {
    if (sk in obj && obj[sk] !== undefined) {
      presentStatusCount += 1;
      const rawVal = obj[sk];
      const norm =
        typeof rawVal === "string" ? rawVal.trim().toLowerCase() : "";
      const allowedCleanupStatuses =
        options?.isAttachmentServerReadback === true && sk === "status"
          ? CLEANUP_REVOKED_STATUSES
          : CLEANUP_DOMAIN_REVOKED_STATUSES;
      if (!norm) {
        hasUnknown = true;
      } else if (CLEANUP_NON_REVOKED_STATUSES.has(norm)) {
        hasNonRevoked = true;
      } else if (allowedCleanupStatuses.has(norm)) {
        hasRevoked = true;
      } else {
        hasUnknown = true;
      }
    }
  }

  if (!isListItem && hasNonRevoked) {
    return { error: "cleanup_binding_still_active", revokedInWindow: false };
  }

  let isRevokedStatusOrOfficial = false;
  if (presentStatusCount > 0) {
    if (isListItem) {
      if (hasUnknown) {
        return { error: "cleanup_session_not_revoked", revokedInWindow: false };
      }
      if (hasNonRevoked && hasRevoked) {
        return {
          error: "cleanup_binding_still_active",
          revokedInWindow: false,
        };
      }
      if (hasRevoked) {
        if (isBindingSummaryShape && revokedAtUs === null) {
          return {
            error: "invalid_cleanup_revoked_at",
            revokedInWindow: false,
          };
        }
        isRevokedStatusOrOfficial = true;
      }
    } else {
      if (hasUnknown || !hasRevoked) {
        return { error: "cleanup_session_not_revoked", revokedInWindow: false };
      }
      if (isBindingSummaryShape && revokedAtUs === null) {
        return { error: "invalid_cleanup_revoked_at", revokedInWindow: false };
      }
      isRevokedStatusOrOfficial = hasRevoked && !hasUnknown;
    }
  } else if (
    ctx.field === "observed_server_or_recipient" &&
    (bindingIdKeyPresent || isBindingSummaryShape)
  ) {
    const isOfficialRevokeResponse =
      !isBindingSummaryShape &&
      hasValidBindingId &&
      hasValidDeviceId &&
      (hasValidDriverId || Boolean(options?.outerDriverId)) &&
      hasRevokedAtKey &&
      revokedAtUs !== null;
    if (!isOfficialRevokeResponse) {
      return { error: "cleanup_session_not_revoked", revokedInWindow: false };
    }
    isRevokedStatusOrOfficial = true;
  }

  return {
    error: null,
    revokedInWindow: isRevokedStatusOrOfficial && revokedInCurrentWindow,
  };
}

const VALID_STRUCTURED_PASS_OUTCOMES = new Set([
  "pass",
  "passed",
  "success",
  "succeeded",
]);

const NEGATIVE_STRUCTURED_STATUSES = new Set([
  ...NON_ACCEPTED_DRIVER_TASK_STATUS_SET,
  "not_run",
  "skipped",
  "fail",
  "failed",
  "failure",
  "error",
  "errored",
  "unverified",
  "unobserved",
  "blocked",
  "aborted",
]);

interface ValidatedSosAckInfo {
  ackAtUs: bigint;
  ackByRef: string;
  sosEventId: string | null;
}

function findNonPhysicalDeviceFlagKey(
  obj: Record<string, unknown>,
): string | null {
  for (const key of ["isPhysicalDevice", "is_physical_device"] as const) {
    if (key in obj && obj[key] !== undefined) {
      const v = obj[key];
      const isValidTrue =
        v === true ||
        (typeof v === "string" && v.trim().toLowerCase() === "true");
      if (!isValidTrue) {
        return key;
      }
    }
  }
  for (const key of [
    "isEmulator",
    "is_emulator",
    "isSimulator",
    "is_simulator",
  ] as const) {
    if (key in obj && obj[key] !== undefined) {
      const v = obj[key];
      const isValidFalse =
        v === false ||
        (typeof v === "string" && v.trim().toLowerCase() === "false");
      if (!isValidFalse) {
        return key;
      }
    }
  }
  return null;
}

function inspectNegativeOrNonPhysicalObjectFlags(
  obj: Record<string, unknown>,
  options?: { checkStatus?: boolean; checkOutcome?: boolean },
): string | null {
  const isTruthyBoolOrString = (v: unknown): boolean =>
    v === true || (typeof v === "string" && v.trim().toLowerCase() === "true");
  const isFalsyBoolOrString = (v: unknown): boolean =>
    v === false ||
    (typeof v === "string" && v.trim().toLowerCase() === "false");

  if (findNonPhysicalDeviceFlagKey(obj) !== null) {
    return "non_physical_device_observation";
  }
  if (
    options?.checkOutcome !== false &&
    "outcome" in obj &&
    obj.outcome !== undefined
  ) {
    const rawOutcome = obj.outcome;
    const normOutcome =
      typeof rawOutcome === "string" ? rawOutcome.trim().toLowerCase() : "";
    if (!VALID_STRUCTURED_PASS_OUTCOMES.has(normOutcome)) {
      return "negative_structured_outcome";
    }
  }
  if (hasErrorHttpStatusCode(obj)) {
    return "negative_http_status_code";
  }
  if (
    isTruthyBoolOrString(obj.notRun) ||
    isTruthyBoolOrString(obj.not_run) ||
    isTruthyBoolOrString(obj.skipped)
  ) {
    return "negative_structured_outcome";
  }
  if (
    isFalsyBoolOrString(obj.readbackObserved) ||
    isFalsyBoolOrString(obj.readback_observed) ||
    isFalsyBoolOrString(obj.serverReadbackObserved) ||
    isFalsyBoolOrString(obj.server_readback_observed)
  ) {
    return "readback_not_observed";
  }
  if (
    isFalsyBoolOrString(obj.passed) ||
    isFalsyBoolOrString(obj.success) ||
    isFalsyBoolOrString(obj.ok) ||
    isFalsyBoolOrString(obj.verified) ||
    isFalsyBoolOrString(obj.confirmed) ||
    isFalsyBoolOrString(obj.executed) ||
    isFalsyBoolOrString(obj.live) ||
    isFalsyBoolOrString(obj.authorized) ||
    isFalsyBoolOrString(obj.is_authorized) ||
    isFalsyBoolOrString(obj.isAuthorized) ||
    isFalsyBoolOrString(obj.device_authorized) ||
    isFalsyBoolOrString(obj.deviceAuthorized) ||
    isTruthyBoolOrString(obj.unauthorized)
  ) {
    return "negative_structured_result";
  }
  if (options?.checkStatus !== false) {
    for (const statusKey of [
      "status",
      "taskStatus",
      "task_status",
      "orderStatus",
      "order_status",
      "localStatus",
      "local_status",
    ] as const) {
      const rawStatus = obj[statusKey];
      const normalizedStatus =
        typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
      if (
        normalizedStatus &&
        NEGATIVE_STRUCTURED_STATUSES.has(normalizedStatus)
      ) {
        return "negative_structured_status";
      }
    }
  }
  return null;
}

const SCENARIO_DETAIL_FALSE_IF_NEGATIVE_KEYS = [
  "production_emergency_not_triggered",
  "productionEmergencyNotTriggered",
  "isolated_recipient_authorized",
  "isolatedRecipientAuthorized",
  "offline_pending_observed",
  "offlinePendingObserved",
  "offline_at_trigger",
  "offlineAtTrigger",
  "recipient_unreceived_while_offline_observed",
  "recipientUnreceivedWhileOfflineObserved",
  "attachment_or_status_readback_observed",
  "attachmentOrStatusReadbackObserved",
  "denied_observed",
  "deniedObserved",
  "regranted_observed",
  "regrantedObserved",
  "registration_or_login_observed",
  "registrationOrLoginObserved",
  "task_list_reached_observed",
  "taskListReachedObserved",
  "keyboard_input_observed",
  "keyboardInputObserved",
  "server_session_readback_observed",
  "serverSessionReadbackObserved",
  "credentials_and_registration_code_redacted",
  "credentialsAndRegistrationCodeRedacted",
  "order_accepted_observed",
  "orderAcceptedObserved",
  "map_ui_observed",
  "mapUiObserved",
  "external_navigation_return_observed",
  "externalNavigationReturnObserved",
  "server_order_readback_observed",
  "serverOrderReadbackObserved",
  "camera_capture_observed",
  "cameraCaptureObserved",
  "non_pii_test_photo",
  "nonPiiTestPhoto",
  "server_attachment_readback_observed",
  "serverAttachmentReadbackObserved",
  "foreground_observed",
  "foregroundObserved",
  "background_or_lockscreen_observed",
  "backgroundOrLockscreenObserved",
  "recovery_same_order_readback_observed",
  "recoverySameOrderReadbackObserved",
  "server_timeline_correlated",
  "serverTimelineCorrelated",
  "device_receipt_observed",
  "deviceReceiptObserved",
  "server_event_correlated",
  "serverEventCorrelated",
  "logged_out",
  "loggedOut",
  "session_revoked",
  "sessionRevoked",
  "synthetic_order_released",
  "syntheticOrderReleased",
  "customer_data_untouched",
  "customerDataUntouched",
] as const;

function inspectNegativeScenarioDetailFlags(
  obj: Record<string, unknown>,
): string | null {
  for (const trueIsBadKey of [
    "duplicate_detected",
    "duplicateDetected",
    "claimed_continuous_tracking_while_killed",
    "claimedContinuousTrackingWhileKilled",
    "production_emergency_triggered",
    "productionEmergencyTriggered",
    "real_emergency_triggered",
    "realEmergencyTriggered",
    "production_dispatch_touched",
    "productionDispatchTouched",
    "customer_data_deleted",
    "customerDataDeleted",
    "customer_data_touched",
    "customerDataTouched",
  ] as const) {
    if (trueIsBadKey in obj && obj[trueIsBadKey] !== undefined) {
      const v = obj[trueIsBadKey];
      if (
        v === true ||
        (typeof v === "string" && v.trim().toLowerCase() === "true")
      ) {
        return `contradictory_${trueIsBadKey}`;
      }
    }
  }
  for (const falseIsBadKey of SCENARIO_DETAIL_FALSE_IF_NEGATIVE_KEYS) {
    if (falseIsBadKey in obj && obj[falseIsBadKey] !== undefined) {
      const v = obj[falseIsBadKey];
      if (
        v === false ||
        (typeof v === "string" && v.trim().toLowerCase() === "false")
      ) {
        return `contradictory_${falseIsBadKey}`;
      }
    }
  }
  for (const unresolvedKey of [
    "unresolved_items",
    "unresolvedItems",
  ] as const) {
    if (unresolvedKey in obj && obj[unresolvedKey] !== undefined) {
      const v = obj[unresolvedKey];
      if (!Array.isArray(v) || v.length > 0) {
        return "contradictory_unresolved_items";
      }
    }
  }
  return null;
}

function validateSosDutyAckObject(
  rawAck: unknown,
  params: {
    expectedTaskRef: string;
    utcStartUs: bigint | null;
    utcEndUs: bigint | null;
    devWindowStartUs: bigint | null;
    devWindowEndUs: bigint | null;
    origTrigUs: bigint | null;
    srvRecvUs: bigint | null;
    metaTsUs: bigint | null;
    sosTimeline: SosTimelineContext | undefined;
  },
): { ack: ValidatedSosAckInfo | null; error: string | null } {
  if (!isRecord(rawAck)) {
    return { ack: null, error: "sos_missing_duty_acknowledgement" };
  }
  let sosEventId: string | null = null;
  if ("sosEventId" in rawAck || "sos_event_id" in rawAck) {
    if (
      "sosEventId" in rawAck &&
      "sos_event_id" in rawAck &&
      rawAck.sosEventId !== rawAck.sos_event_id
    ) {
      return { ack: null, error: "sos_event_id_mismatch" };
    }
    const rawSosId = rawAck.sosEventId ?? rawAck.sos_event_id;
    if (
      typeof rawSosId !== "string" ||
      rawSosId.trim() !== params.expectedTaskRef
    ) {
      return { ack: null, error: "sos_event_id_mismatch" };
    }
    sosEventId = rawSosId.trim();
  }

  const ackAt =
    rawAck.acknowledgedAt ??
    rawAck.acknowledged_at ??
    rawAck.acknowledged_at_utc;
  if (
    "acknowledgedByActorId" in rawAck &&
    "acknowledged_by_actor_id" in rawAck &&
    rawAck.acknowledgedByActorId !== rawAck.acknowledged_by_actor_id
  ) {
    return { ack: null, error: "sos_missing_duty_acknowledgement" };
  }
  const ackBy =
    rawAck.acknowledgedByActorId ??
    rawAck.acknowledged_by_actor_id ??
    rawAck.acknowledgedBy ??
    rawAck.acknowledged_by;
  const ackAtUs = parseUtcTimestampUs(ackAt);
  if (ackAtUs === null || !isValidReferenceId(ackBy)) {
    return { ack: null, error: "sos_missing_duty_acknowledgement" };
  }
  const ackByRef = String(ackBy).trim();
  if (
    !isTimestampInWindows(
      ackAtUs,
      params.utcStartUs,
      params.utcEndUs,
      params.devWindowStartUs,
      params.devWindowEndUs,
    ) ||
    (params.origTrigUs !== null && ackAtUs < params.origTrigUs) ||
    (params.sosTimeline?.emittedUs != null &&
      ackAtUs < params.sosTimeline.emittedUs) ||
    (params.srvRecvUs !== null && ackAtUs < params.srvRecvUs) ||
    (params.sosTimeline?.ingestedUs != null &&
      ackAtUs < params.sosTimeline.ingestedUs) ||
    (params.sosTimeline?.ackedUs != null &&
      ackAtUs !== params.sosTimeline.ackedUs) ||
    (params.sosTimeline?.settledUs != null &&
      ackAtUs > params.sosTimeline.settledUs)
  ) {
    return { ack: null, error: "sos_ack_chronology_or_window_invalid" };
  }
  if (
    params.metaTsUs !== null &&
    (params.metaTsUs < ackAtUs ||
      (params.sosTimeline?.ackedUs != null &&
        params.metaTsUs < params.sosTimeline.ackedUs) ||
      (params.sosTimeline?.settledUs != null &&
        params.metaTsUs < params.sosTimeline.settledUs))
  ) {
    return { ack: null, error: "invalid_api_meta_timestamp" };
  }
  return {
    ack: { ackAtUs, ackByRef, sosEventId },
    error: null,
  };
}

function inspectStructuredPayloadObject(
  payload: unknown,
  ctx: StructuredObservationContext,
  metaTsUs: bigint | null,
  options?: {
    responseMeta?: unknown;
    isAttachmentServerReadback?: boolean;
    isScenarioDetailContainer?: boolean;
    wrapperDepth?: number;
  },
): string | null {
  const {
    scenario,
    expectedTaskRef,
    utcStartUs,
    utcEndUs,
    devWindowStartUs,
    devWindowEndUs,
    field,
    sosTimeline,
  } = ctx;

  if (Array.isArray(payload)) {
    if (scenario !== "post_test_cleanup") {
      return "unexpected_array_payload";
    }
    if (payload.length === 0) {
      return "invalid_cleanup_payload";
    }
    let hasRevokedInWindow = false;
    const seenBindingIds = new Set<string>();
    for (const item of payload) {
      if (!isRecord(item)) {
        return "invalid_cleanup_payload";
      }
      const itemRes = validateCleanupCandidate(item, ctx, metaTsUs, {
        isListItem: true,
        isAttachmentServerReadback:
          options?.isAttachmentServerReadback === true,
      });
      if (itemRes.error !== null) {
        return itemRes.error;
      }
      const rawBid = item.bindingId ?? item.binding_id;
      if (typeof rawBid === "string" && rawBid.trim() !== "") {
        const trimmedBid = rawBid.trim();
        if (seenBindingIds.has(trimmedBid)) {
          return "duplicate_cleanup_binding_id";
        }
        seenBindingIds.add(trimmedBid);
      }
      if (itemRes.revokedInWindow) {
        hasRevokedInWindow = true;
      }
    }
    if (field === "observed_server_or_recipient" && !hasRevokedInWindow) {
      return "cleanup_session_not_revoked";
    }
    return null;
  }

  if (!isRecord(payload)) {
    return "malformed_structured_json";
  }
  if (findConflictingCanonicalAliasKey(payload) !== null) {
    return "conflicting_alias_key";
  }

  const targetsToInspect = collectStructuredPayloadContainers(
    payload,
    [
      "orderSummary",
      "order_summary",
      "meta",
      "deviceBinding",
      "device_binding",
    ],
    6,
  );
  const expectedBindingMeta = {
    platform: ctx.platform,
    deviceAlias: ctx.deviceAlias,
    scenario,
    sourceSha: ctx.sourceSha,
    observedRuntimeSha: ctx.observedRuntimeSha,
    os: ctx.os,
    buildReceiptRef: ctx.buildReceiptRef,
    syntheticTaskEventRef: expectedTaskRef,
    liveCandidateSha: ctx.liveCandidateSha,
    isolatedSosRecipientRef: ctx.isolatedSosRecipientRef,
  };
  for (const targetObj of targetsToInspect) {
    const metaMismatch = findScenarioBindingMetadataMismatch(
      targetObj,
      expectedBindingMeta,
    );
    if (metaMismatch !== null) {
      return `mismatched_metadata_${metaMismatch}`;
    }
    const flagIssue = inspectNegativeOrNonPhysicalObjectFlags(targetObj);
    if (flagIssue !== null) {
      return flagIssue;
    }
    const detailFlagIssue = inspectNegativeScenarioDetailFlags(targetObj);
    if (detailFlagIssue !== null) {
      return detailFlagIssue;
    }
    if (
      targetObj.rejectedAt !== undefined &&
      targetObj.rejectedAt !== null &&
      targetObj.rejectedAt !== false
    ) {
      return "order_rejected";
    }
    if (
      targetObj.rejected_at !== undefined &&
      targetObj.rejected_at !== null &&
      targetObj.rejected_at !== false
    ) {
      return "order_rejected";
    }
    if (
      targetObj.cancelledAt !== undefined &&
      targetObj.cancelledAt !== null &&
      targetObj.cancelledAt !== false
    ) {
      return "order_cancelled";
    }
    if (
      targetObj.cancelled_at !== undefined &&
      targetObj.cancelled_at !== null &&
      targetObj.cancelled_at !== false
    ) {
      return "order_cancelled";
    }
    if (
      targetObj.reasonCode === "driver_rejected" ||
      targetObj.reason_code === "driver_rejected"
    ) {
      return "order_rejected";
    }
  }

  const definedPayloadEntries = Object.entries(payload).filter(
    ([, v]) => v !== undefined,
  );
  const nonBindingEntries = definedPayloadEntries.filter(
    ([k, v]) =>
      !isExcludedBusinessComparisonEntry(canonicalizeKeyForComparison(k), v),
  );
  if (
    nonBindingEntries.length > 0 &&
    nonBindingEntries.every(([k]) =>
      PURE_ENTITY_WRAPPER_KEYS.has(canonicalizeKeyForComparison(k)),
    )
  ) {
    for (const [, v] of nonBindingEntries) {
      if (!isRecord(v) || Object.keys(v).length === 0) {
        return "invalid_wrapped_payload";
      }
    }
    const wrapperCanonicalKeys = new Set(
      nonBindingEntries.map(([k]) => canonicalizeKeyForComparison(k)),
    );
    const wrapperDepth = options?.wrapperDepth ?? 0;
    if (wrapperCanonicalKeys.size === 1) {
      const onlyWrapperKey = Array.from(wrapperCanonicalKeys)[0]!;
      if (
        (NON_NATIVE_PURE_ENTITY_WRAPPER_KEYS.has(onlyWrapperKey) ||
          (PURE_ENTITY_WRAPPER_KEYS.has(onlyWrapperKey) &&
            isRecord(nonBindingEntries[0]![1]) &&
            "data" in nonBindingEntries[0]![1])) &&
        wrapperDepth < 3
      ) {
        const nested = nonBindingEntries[0]![1];
        const envelope =
          isRecord(nested) && "data" in nested
            ? unwrapStructuredApiEnvelope(nested)
            : null;
        if (envelope && (!envelope.valid || envelope.envelopeError !== null)) {
          return envelope.envelopeError ?? "invalid_api_envelope";
        }
        const nestedTimestamp =
          isRecord(nested) && isRecord(nested.meta)
            ? parseUtcTimestampUs(nested.meta.timestamp)
            : null;
        return inspectStructuredPayloadObject(
          envelope ? envelope.payload : nested,
          ctx,
          nestedTimestamp ?? metaTsUs,
          { ...options, wrapperDepth: wrapperDepth + 1 },
        );
      }
    }
  }

  const canonicalDetailKey = SCENARIO_DETAIL_KEY_MAP[scenario];
  let embeddedDetailVal: Record<string, unknown> | null = null;
  for (const [snakeDetailKey, camelDetailKey] of SCENARIO_DETAIL_KEY_PAIRS) {
    const hasSnake =
      snakeDetailKey in payload && payload[snakeDetailKey] !== undefined;
    const hasCamel =
      camelDetailKey in payload && payload[camelDetailKey] !== undefined;
    if (!hasSnake && !hasCamel) {
      continue;
    }
    if (snakeDetailKey !== canonicalDetailKey) {
      return "unexpected_scenario_detail_key";
    }
    const snakeVal = hasSnake ? payload[snakeDetailKey] : undefined;
    const camelVal = hasCamel ? payload[camelDetailKey] : undefined;
    if (
      hasSnake &&
      hasCamel &&
      stableStringify(snakeVal) !== stableStringify(camelVal)
    ) {
      return "conflicting_embedded_scenario_detail";
    }
    const detailVal = snakeVal ?? camelVal;
    if (!isRecord(detailVal) || Object.keys(detailVal).length === 0) {
      return `invalid_embedded_${canonicalDetailKey}`;
    }
    embeddedDetailVal = detailVal;
    const embeddedDetailErrors: ValidationIssue[] = [];
    validateScenarioDetail(
      scenario,
      { [canonicalDetailKey]: detailVal },
      {
        compositeKey: `${ctx.platform}:${scenario}`,
        scenarioPath: "$",
        taskRef: expectedTaskRef,
        utcStartUs,
        utcEndUs,
        devWindowStartUs,
        devWindowEndUs,
        isolatedSosRecipientRef: ctx.isolatedSosRecipientRef,
        metaTsUs,
        expectedNavAcceptedAtUs: ctx.navAcceptedAtUs,
        expectedSosTimeline: ctx.sosTimeline,
        expectedPushDeliveredAtUs: ctx.pushDeliveredAtUs,
        expectedPushReceivedAtUs: ctx.pushReceivedAtUs,
        expectedBindingMeta,
        pushError: (code, gate, fieldPath, message) => {
          embeddedDetailErrors.push({ code, gate, path: fieldPath, message });
        },
      },
    );
    if (embeddedDetailErrors.length > 0) {
      return `invalid_embedded_${canonicalDetailKey}`;
    }
  }

  const TASK_STATUS_KEYS = [
    "taskStatus",
    "task_status",
    "localStatus",
    "local_status",
  ] as const;
  const ORDER_STATUS_KEYS = ["orderStatus", "order_status"] as const;
  const rawTopStatus = payload.status;
  const normalizedTopStatus =
    typeof rawTopStatus === "string" ? rawTopStatus.trim().toLowerCase() : "";

  if (SAME_ORDER_SCENARIOS.has(scenario)) {
    if (
      "task" in payload &&
      payload.task !== undefined &&
      (!isRecord(payload.task) || Object.keys(payload.task).length === 0)
    ) {
      return "unrelated_or_incomplete_order_payload";
    }
    if (
      "order" in payload &&
      payload.order !== undefined &&
      (!isRecord(payload.order) || Object.keys(payload.order).length === 0)
    ) {
      return "unrelated_or_incomplete_order_payload";
    }
    for (const summaryKey of ["orderSummary", "order_summary"] as const) {
      if (
        summaryKey in payload &&
        payload[summaryKey] !== undefined &&
        payload[summaryKey] !== null &&
        (!isRecord(payload[summaryKey]) ||
          Object.keys(payload[summaryKey]).length === 0)
      ) {
        return "unrelated_or_incomplete_order_payload";
      }
    }
    const taskObj = isRecord(payload.task) ? payload.task : null;
    const orderRec = isRecord(payload.order) ? payload.order : null;
    const orderSummaryRec = isRecord(payload.orderSummary)
      ? payload.orderSummary
      : isRecord(payload.order_summary)
        ? payload.order_summary
        : null;
    const orderObj = taskObj ?? orderRec ?? payload;
    const primaryOrderContainers: Record<string, unknown>[] = [payload];
    if (taskObj) {
      primaryOrderContainers.push(taskObj);
    }
    if (orderRec) {
      primaryOrderContainers.push(orderRec);
    }
    const allOrderRefContainers: Record<string, unknown>[] = [
      ...primaryOrderContainers,
      ...(orderSummaryRec ? [orderSummaryRec] : []),
      ...(embeddedDetailVal ? [embeddedDetailVal] : []),
    ];
    const rawOrderRefKeys = [
      "orderId",
      "order_id",
      "taskId",
      "task_id",
    ] as const;
    const hasOrderRefKey = allOrderRefContainers.some((c) =>
      rawOrderRefKeys.some((k) => k in c),
    );
    const orderIdValues = Array.from(
      new Set(
        allOrderRefContainers
          .flatMap((c) => [c.orderId, c.order_id])
          .filter((v): v is string => typeof v === "string" && v.trim() !== "")
          .map((v) => v.trim()),
      ),
    );
    const taskIdValues = Array.from(
      new Set(
        primaryOrderContainers
          .flatMap((c) => [c.taskId, c.task_id])
          .filter((v): v is string => typeof v === "string" && v.trim() !== "")
          .map((v) => v.trim()),
      ),
    );
    const refCandidates = [...orderIdValues, ...taskIdValues];
    if (orderIdValues.length > 1 || taskIdValues.length > 1) {
      return "order_ref_mismatch";
    }
    const hasContainerSyntheticRefMatch =
      options?.isAttachmentServerReadback === true &&
      (options?.isScenarioDetailContainer === true ||
        (typeof payload.synthetic_task_event_ref === "string" &&
          payload.synthetic_task_event_ref.trim() === expectedTaskRef));
    if (
      hasOrderRefKey &&
      !refCandidates.some((v) => v === expectedTaskRef) &&
      !(
        hasContainerSyntheticRefMatch &&
        orderIdValues.length === 0 &&
        taskIdValues.length > 0
      )
    ) {
      return "order_ref_mismatch";
    }
    if (
      refCandidates.some(
        (v) => !isValidReferenceId(v, { allowSyntheticTaskPrefix: true }),
      )
    ) {
      return "invalid_order_or_task_ref";
    }

    const orderDriverIds: string[] = [];
    for (const driverTarget of primaryOrderContainers) {
      if ("driverId" in driverTarget || "driver_id" in driverTarget) {
        if (
          "driverId" in driverTarget &&
          "driver_id" in driverTarget &&
          driverTarget.driverId !== driverTarget.driver_id
        ) {
          return "driver_id_mismatch";
        }
        const rawDrv = driverTarget.driverId ?? driverTarget.driver_id;
        if (!isValidReferenceId(rawDrv, { allowSyntheticTaskPrefix: true })) {
          return "invalid_driver_id";
        }
        orderDriverIds.push(normalizeDriverIdentity(rawDrv));
      }
    }
    if (new Set(orderDriverIds).size > 1) {
      return "driver_id_mismatch";
    }

    const orderDomains = new Set<string>();
    for (const c of primaryOrderContainers) {
      if ("orderDomain" in c || "order_domain" in c) {
        if (
          "orderDomain" in c &&
          "order_domain" in c &&
          c.orderDomain !== c.order_domain
        ) {
          return "invalid_order_domain";
        }
        const rawDom = c.orderDomain ?? c.order_domain;
        const normDom =
          typeof rawDom === "string" ? rawDom.trim().toLowerCase() : "";
        if (normDom !== "owned" && normDom !== "forwarded") {
          return "invalid_order_domain";
        }
        orderDomains.add(normDom);
      }
    }
    if (orderDomains.size > 1) {
      return "invalid_order_domain";
    }
    const resolvedOrderDomain =
      orderDomains.size === 1 ? Array.from(orderDomains)[0]! : null;
    for (const c of primaryOrderContainers) {
      if ("sourcePlatform" in c || "source_platform" in c) {
        if (
          "sourcePlatform" in c &&
          "source_platform" in c &&
          c.sourcePlatform !== c.source_platform
        ) {
          return "invalid_task_view_source";
        }
        const rawSp =
          "sourcePlatform" in c ? c.sourcePlatform : c.source_platform;
        if (rawSp === undefined) {
          continue;
        }
        if (rawSp === null) {
          if (
            isUnifiedDriverTaskViewLike(c) ||
            resolvedOrderDomain === "forwarded"
          ) {
            return "invalid_task_view_source";
          }
          continue;
        }
        if (
          !isNonEmptyString(rawSp) ||
          isPlaceholderValue(rawSp) ||
          isSyntheticOrNonLiveSource(rawSp)
        ) {
          return "invalid_task_view_source";
        }
        if (
          resolvedOrderDomain === "owned" &&
          rawSp.trim().toLowerCase() !== "drts"
        ) {
          return "invalid_task_view_source";
        }
      }
      if (
        c.requiresReauth === true ||
        c.requires_reauth === true ||
        c.requiresManualFallback === true ||
        c.requires_manual_fallback === true
      ) {
        return "invalid_task_view_state";
      }
    }

    const taskStatusEntries: Array<{ raw: unknown; norm: string }> = [];
    const orderStatusEntries: Array<{ raw: unknown; norm: string }> = [];
    const localViewStatusEntries: Array<{ raw: unknown; norm: string }> = [];
    for (const key of TASK_STATUS_KEYS) {
      for (const c of [payload, ...(taskObj ? [taskObj] : [])]) {
        if (key in c && c[key] !== undefined) {
          const raw = c[key];
          const entry = {
            raw,
            norm: typeof raw === "string" ? raw.trim().toLowerCase() : "",
          };
          taskStatusEntries.push(entry);
          if (key === "localStatus" || key === "local_status") {
            localViewStatusEntries.push(entry);
          }
        }
      }
    }
    if (taskObj && "status" in taskObj && taskObj.status !== undefined) {
      const raw = taskObj.status;
      taskStatusEntries.push({
        raw,
        norm: typeof raw === "string" ? raw.trim().toLowerCase() : "",
      });
    }
    for (const key of ORDER_STATUS_KEYS) {
      for (const c of primaryOrderContainers) {
        if (key in c && c[key] !== undefined) {
          const raw = c[key];
          orderStatusEntries.push({
            raw,
            norm: typeof raw === "string" ? raw.trim().toLowerCase() : "",
          });
        }
      }
    }
    if (orderRec && "status" in orderRec && orderRec.status !== undefined) {
      const raw = orderRec.status;
      orderStatusEntries.push({
        raw,
        norm: typeof raw === "string" ? raw.trim().toLowerCase() : "",
      });
    }

    const topIsOwnedOrderRecord =
      !options?.isAttachmentServerReadback &&
      isOwnedOrderRecordLike(payload, normalizedTopStatus);
    const acceptedProgressStatusSet = new Set<AcceptedDriverTaskStatus>();
    for (const entry of taskStatusEntries) {
      if (ACCEPTED_DRIVER_TASK_STATUS_SET.has(entry.norm)) {
        acceptedProgressStatusSet.add(entry.norm as AcceptedDriverTaskStatus);
      }
    }
    for (const entry of orderStatusEntries) {
      const mapped = normalizeAcceptedOrderStatusToTaskProgress(entry.norm);
      if (mapped !== null) {
        acceptedProgressStatusSet.add(mapped);
      }
    }
    if (topIsOwnedOrderRecord) {
      const mappedTop =
        normalizeAcceptedOrderStatusToTaskProgress(normalizedTopStatus);
      if (mappedTop !== null) {
        acceptedProgressStatusSet.add(mappedTop);
      }
    } else if (ACCEPTED_DRIVER_TASK_STATUS_SET.has(normalizedTopStatus)) {
      acceptedProgressStatusSet.add(
        normalizedTopStatus as AcceptedDriverTaskStatus,
      );
    }
    if (acceptedProgressStatusSet.size > 1) {
      return "conflicting_nested_task_status";
    }

    const hasExplicitStatus =
      taskStatusEntries.length > 0 || orderStatusEntries.length > 0;
    const hasReceiptStatus = "status" in payload && rawTopStatus !== undefined;
    const resolvedProgressStatus: string =
      acceptedProgressStatusSet.size === 1
        ? Array.from(acceptedProgressStatusSet)[0]!
        : normalizedTopStatus;

    for (const c of [payload, ...(taskObj ? [taskObj] : [])]) {
      if ("driverActionState" in c || "driver_action_state" in c) {
        if (
          "driverActionState" in c &&
          "driver_action_state" in c &&
          c.driverActionState !== c.driver_action_state
        ) {
          return "invalid_task_view_state";
        }
        const rawDas = c.driverActionState ?? c.driver_action_state;
        const normDas =
          typeof rawDas === "string" ? rawDas.trim().toLowerCase() : "";
        if (
          !VALID_DRIVER_ACTION_STATES.has(normDas) ||
          normDas === "action_required" ||
          normDas === "read_only" ||
          (scenario !== "order_accept_trip_navigation" && normDas === "blocked")
        ) {
          return "invalid_task_view_state";
        }
        if (resolvedOrderDomain !== "forwarded") {
          for (const ls of localViewStatusEntries) {
            if (
              (ls.norm === "completed" && normDas !== "completed") ||
              (ls.norm === "proof_pending" && normDas !== "blocked") ||
              ((ls.norm === "accepted" ||
                ls.norm === "enroute_pickup" ||
                ls.norm === "arrived_pickup" ||
                ls.norm === "on_trip") &&
                normDas !== "in_progress")
            ) {
              return "invalid_task_view_state";
            }
          }
        }
      }
    }

    const collectFieldValues = (keys: readonly string[]): unknown[] => {
      const vals: unknown[] = [];
      for (const c of primaryOrderContainers) {
        for (const k of keys) {
          if (k in c && c[k] !== undefined) {
            vals.push(c[k]);
          }
        }
      }
      return vals;
    };

    const acceptedCandidates = collectFieldValues([
      "acceptedAt",
      "accepted_at",
      "accepted_at_utc",
    ]);

    const isOuterAttachmentReceipt =
      options?.isAttachmentServerReadback === true;
    const hasEmbeddedOrderDetail =
      canonicalDetailKey in payload ||
      snakeToCamelKey(canonicalDetailKey) in payload;
    const hasAnyProofKey = primaryOrderContainers.some(
      (c) => "proof" in c || "photos" in c,
    );
    if (!isOuterAttachmentReceipt && !hasEmbeddedOrderDetail) {
      if (!hasOrderRefKey) {
        return "unrelated_or_incomplete_order_payload";
      }
      if (
        scenario === "order_accept_trip_navigation" &&
        !hasExplicitStatus &&
        !hasReceiptStatus &&
        acceptedCandidates.length === 0
      ) {
        return "unrelated_or_incomplete_order_payload";
      }
      if (scenario === "proof_photo_capture_and_readback" && !hasAnyProofKey) {
        return "unrelated_or_incomplete_order_payload";
      }
      if (
        scenario !== "order_accept_trip_navigation" &&
        scenario !== "proof_photo_capture_and_readback" &&
        !hasExplicitStatus &&
        !hasReceiptStatus &&
        !hasAnyProofKey
      ) {
        return "unrelated_or_incomplete_order_payload";
      }
    }

    let parsedAcceptedUs: bigint | null = null;
    if (acceptedCandidates.length > 0) {
      if (
        acceptedCandidates.some((v) => typeof v !== "string") ||
        new Set(acceptedCandidates.map((v) => String(v).trim())).size > 1
      ) {
        return "invalid_accepted_at";
      }
      parsedAcceptedUs = parseUtcTimestampUs(acceptedCandidates[0]);
      if (
        parsedAcceptedUs === null ||
        !isTimestampInWindows(
          parsedAcceptedUs,
          scenario === "order_accept_trip_navigation" ? utcStartUs : null,
          utcEndUs,
          devWindowStartUs,
          devWindowEndUs,
        )
      ) {
        return "invalid_accepted_at";
      }
      if (metaTsUs !== null && metaTsUs < parsedAcceptedUs) {
        return "invalid_api_meta_timestamp";
      }
      if (scenario === "order_accept_trip_navigation" && embeddedDetailVal) {
        const embAcceptedUs = parseUtcTimestampUs(
          embeddedDetailVal.accepted_at_utc ??
            embeddedDetailVal.acceptedAtUtc ??
            embeddedDetailVal.acceptedAt ??
            embeddedDetailVal.accepted_at,
        );
        if (embAcceptedUs !== null && embAcceptedUs !== parsedAcceptedUs) {
          return "conflicting_embedded_navigation_detail";
        }
      }
    }
    const embeddedProofArtifacts = extractProofPhotoArtifacts(payload);
    if (
      embeddedProofArtifacts.hasInternalConflict ||
      hasInternalPhotoPairConflict(embeddedProofArtifacts)
    ) {
      return "conflicting_embedded_proof_detail";
    }

    if (scenario === "order_accept_trip_navigation") {
      const badTopStatus =
        hasReceiptStatus &&
        (topIsOwnedOrderRecord
          ? !normalizedTopStatus ||
            !ACCEPTED_OWNED_ORDER_STATUS_SET.has(normalizedTopStatus)
          : !normalizedTopStatus ||
            !ACCEPTED_DRIVER_TASK_STATUS_SET.has(normalizedTopStatus));
      if (
        taskStatusEntries.some(
          (e) => !e.norm || !ACCEPTED_DRIVER_TASK_STATUS_SET.has(e.norm),
        ) ||
        orderStatusEntries.some(
          (e) => !e.norm || !ACCEPTED_OWNED_ORDER_STATUS_SET.has(e.norm),
        ) ||
        badTopStatus
      ) {
        return "order_not_accepted";
      }
    } else if (scenario === "proof_photo_capture_and_readback") {
      const allowOuterConfirmedStatus =
        options?.isAttachmentServerReadback === true;
      const badTopStatus =
        hasReceiptStatus &&
        (normalizedTopStatus === "proof_pending" ||
          (topIsOwnedOrderRecord
            ? !ACCEPTED_OWNED_ORDER_STATUS_SET.has(normalizedTopStatus)
            : !ACCEPTED_DRIVER_TASK_STATUS_SET.has(normalizedTopStatus) &&
              !(
                allowOuterConfirmedStatus &&
                (normalizedTopStatus === "confirmed" ||
                  normalizedTopStatus === "verified")
              )));
      if (
        taskStatusEntries.some(
          (e) =>
            !e.norm ||
            e.norm === "proof_pending" ||
            !ACCEPTED_DRIVER_TASK_STATUS_SET.has(e.norm),
        ) ||
        orderStatusEntries.some(
          (e) =>
            !e.norm ||
            e.norm === "proof_pending" ||
            !ACCEPTED_OWNED_ORDER_STATUS_SET.has(e.norm),
        ) ||
        badTopStatus
      ) {
        return "proof_not_completed";
      }
      const proofGateIssue = validateProofComplianceGates(
        primaryOrderContainers,
      );
      if (proofGateIssue !== null) {
        return proofGateIssue;
      }
      const hasProofKey = primaryOrderContainers.some(
        (c) => "proof" in c || "photos" in c,
      );
      const hasProofReqKey = primaryOrderContainers.some(
        (c) => "proofRequirements" in c || "proof_requirements" in c,
      );
      const requireProofBundle =
        hasProofKey ||
        hasActiveProofRequirement(primaryOrderContainers) ||
        (!options?.isAttachmentServerReadback && !hasEmbeddedOrderDetail) ||
        (!options?.isAttachmentServerReadback &&
          field === "observed_server_or_recipient");
      if (hasProofKey || hasProofReqKey || requireProofBundle) {
        const proofIssue = validateStructuredProofPayload(
          orderObj,
          payload,
          primaryOrderContainers,
          requireProofBundle,
        );
        if (proofIssue !== null) {
          return proofIssue;
        }
      }
    } else {
      const allowOuterConfirmedStatus =
        options?.isAttachmentServerReadback === true;
      const badTopStatus =
        hasReceiptStatus &&
        (normalizedTopStatus === "proof_pending" ||
          (topIsOwnedOrderRecord
            ? !ACCEPTED_OWNED_ORDER_STATUS_SET.has(normalizedTopStatus)
            : !ACCEPTED_DRIVER_TASK_STATUS_SET.has(normalizedTopStatus) &&
              !(
                allowOuterConfirmedStatus &&
                (normalizedTopStatus === "confirmed" ||
                  normalizedTopStatus === "verified")
              )));
      if (
        taskStatusEntries.some(
          (e) =>
            !e.norm ||
            e.norm === "proof_pending" ||
            !ACCEPTED_DRIVER_TASK_STATUS_SET.has(e.norm),
        ) ||
        orderStatusEntries.some(
          (e) =>
            !e.norm ||
            e.norm === "proof_pending" ||
            !ACCEPTED_OWNED_ORDER_STATUS_SET.has(e.norm),
        ) ||
        badTopStatus
      ) {
        return "invalid_recovery_task_status";
      }
      if (resolvedProgressStatus === "completed") {
        const proofGateIssue = validateProofComplianceGates(
          primaryOrderContainers,
        );
        if (proofGateIssue !== null) {
          return proofGateIssue;
        }
        const hasProofKey = primaryOrderContainers.some(
          (c) => "proof" in c || "photos" in c,
        );
        const hasProofReqKey = primaryOrderContainers.some(
          (c) => "proofRequirements" in c || "proof_requirements" in c,
        );
        const activeReq = hasActiveProofRequirement(primaryOrderContainers);
        if (hasProofKey || hasProofReqKey || activeReq) {
          const proofIssue = validateStructuredProofPayload(
            orderObj,
            payload,
            primaryOrderContainers,
            hasProofKey || activeReq,
          );
          if (proofIssue !== null) {
            return proofIssue;
          }
        }
      }
    }

    const completedCandidates = collectFieldValues([
      "completedAt",
      "completed_at",
      "completed_at_utc",
    ]);
    let parsedCompletedAtUs: bigint | null = null;
    if (completedCandidates.length > 0) {
      const nonNullCompleted = completedCandidates.filter((v) => v !== null);
      if (resolvedProgressStatus === "completed") {
        if (
          nonNullCompleted.length === 0 ||
          nonNullCompleted.length !== completedCandidates.length ||
          new Set(nonNullCompleted.map((v) => String(v).trim())).size > 1
        ) {
          return "invalid_completed_at";
        }
        const completedAtUs = parseUtcTimestampUs(nonNullCompleted[0]);
        if (
          completedAtUs === null ||
          !isTimestampInWindows(
            completedAtUs,
            null,
            utcEndUs,
            devWindowStartUs,
            devWindowEndUs,
          )
        ) {
          return "invalid_completed_at";
        }
        if (metaTsUs !== null && metaTsUs < completedAtUs) {
          return "invalid_api_meta_timestamp";
        }
        if (parsedAcceptedUs !== null && parsedAcceptedUs > completedAtUs) {
          return "invalid_accepted_at";
        }
        parsedCompletedAtUs = completedAtUs;
      } else if (resolvedProgressStatus !== "" && nonNullCompleted.length > 0) {
        return "invalid_completed_at";
      }
    }

    const updatedCandidates = collectFieldValues(["updatedAt", "updated_at"]);
    for (const rawUpdatedAt of updatedCandidates) {
      const updatedAtUs = parseUtcTimestampUs(rawUpdatedAt);
      if (
        updatedAtUs === null ||
        !isTimestampInWindows(
          updatedAtUs,
          scenario === "order_accept_trip_navigation" ? utcStartUs : null,
          utcEndUs,
          devWindowStartUs,
          devWindowEndUs,
        )
      ) {
        return "invalid_order_updated_at";
      }
      if (parsedAcceptedUs !== null && updatedAtUs < parsedAcceptedUs) {
        return "invalid_order_updated_at";
      }
      if (parsedCompletedAtUs !== null && updatedAtUs < parsedCompletedAtUs) {
        return "invalid_order_updated_at";
      }
      if (metaTsUs !== null && metaTsUs < updatedAtUs) {
        return "invalid_api_meta_timestamp";
      }
    }
  } else if (scenario === "auth_and_keyboard_input") {
    const nestedAuthEntries: Array<{
      key: string;
      obj: Record<string, unknown>;
      kind: "binding" | "session";
    }> = [];
    for (const nestedAuthKey of [
      "session",
      "binding",
      "deviceBinding",
      "device_binding",
    ] as const) {
      if (nestedAuthKey in payload && payload[nestedAuthKey] !== undefined) {
        if (
          !isRecord(payload[nestedAuthKey]) ||
          Object.keys(payload[nestedAuthKey]).length === 0
        ) {
          return "unrelated_or_incomplete_auth_payload";
        }
        nestedAuthEntries.push({
          key: nestedAuthKey,
          obj: payload[nestedAuthKey],
          kind: nestedAuthKey === "session" ? "session" : "binding",
        });
      }
    }
    const authContainers = [payload, ...nestedAuthEntries.map((e) => e.obj)];
    const unrelatedAuthKeys = [
      "taskId",
      "task_id",
      "orderId",
      "order_id",
      "task",
      "order",
      "proof",
      "photos",
      "completedAt",
      "completed_at",
      "acceptedAt",
      "accepted_at",
      "sosEventId",
      "sos_event_id",
      "pushEventId",
      "push_event_id",
      "waypoints",
    ] as const;
    for (const container of authContainers) {
      if (
        unrelatedAuthKeys.some(
          (k) => k in container && container[k] !== undefined,
        )
      ) {
        return "unrelated_or_incomplete_auth_payload";
      }
    }
    for (const container of authContainers) {
      if ("tokenType" in container || "token_type" in container) {
        const hasCamel =
          "tokenType" in container && container.tokenType !== undefined;
        const hasSnake =
          "token_type" in container && container.token_type !== undefined;
        if (
          hasCamel &&
          hasSnake &&
          container.tokenType !== container.token_type
        ) {
          return "invalid_auth_token_metadata";
        }
        const rawTokenType = hasCamel
          ? container.tokenType
          : container.token_type;
        if (
          typeof rawTokenType !== "string" ||
          rawTokenType.trim().toLowerCase() !== "bearer"
        ) {
          return "invalid_auth_token_metadata";
        }
      }
      for (const [camelK, snakeK] of [
        ["expiresIn", "expires_in"],
        ["refreshExpiresIn", "refresh_expires_in"],
      ] as const) {
        if (camelK in container || snakeK in container) {
          const hasCamel =
            camelK in container && container[camelK] !== undefined;
          const hasSnake =
            snakeK in container && container[snakeK] !== undefined;
          if (hasCamel && hasSnake && container[camelK] !== container[snakeK]) {
            return "invalid_auth_token_metadata";
          }
          const rawDur = hasCamel ? container[camelK] : container[snakeK];
          const validDuration =
            (typeof rawDur === "string" &&
              /^(?:[1-9]\d*[smhd]|[1-9]\d*)$/i.test(rawDur.trim())) ||
            (typeof rawDur === "number" &&
              Number.isFinite(rawDur) &&
              rawDur > 0);
          if (!validDuration) {
            return "invalid_auth_token_metadata";
          }
        }
      }
    }
    const hasValidSessionRef = authContainers.some((container) =>
      [
        "bindingId",
        "binding_id",
        "deviceId",
        "device_id",
        "driverId",
        "driver_id",
      ].some(
        (k) =>
          k in container &&
          isValidReferenceId(container[k], {
            allowSyntheticTaskPrefix: true,
          }),
      ),
    );
    const hasIdentityActor = authContainers.some((container) => {
      const idCand = container.identity;
      return (
        isRecord(idCand) &&
        ((idCand.actorId !== undefined &&
          isValidReferenceId(idCand.actorId, {
            allowSyntheticTaskPrefix: true,
          })) ||
          (idCand.actor_id !== undefined &&
            isValidReferenceId(idCand.actor_id, {
              allowSyntheticTaskPrefix: true,
            })))
      );
    });
    const hasAuthSessionOrTokenMetadata =
      nestedAuthEntries.length > 0 ||
      authContainers.some(
        (container) =>
          "issuedAt" in container ||
          "issued_at" in container ||
          "tokenType" in container ||
          "token_type" in container ||
          "expiresIn" in container ||
          "expires_in" in container ||
          "refreshExpiresIn" in container ||
          "refresh_expires_in" in container,
      );
    if (!options?.isAttachmentServerReadback) {
      if (!hasValidSessionRef && !hasIdentityActor) {
        return "unrelated_or_incomplete_auth_payload";
      }
    } else if (
      hasAuthSessionOrTokenMetadata &&
      !hasValidSessionRef &&
      !hasIdentityActor
    ) {
      return "unrelated_or_incomplete_auth_payload";
    }
    const seenAuthBindingIds = new Set<string>();
    const seenAuthDeviceIds = new Set<string>();
    const seenAuthDriverIds = new Set<string>();
    const explicitAuthDriverIds: string[] = [];
    for (const container of authContainers) {
      for (const keyPair of [
        ["bindingId", "binding_id", "invalid_auth_binding_id"],
        ["deviceId", "device_id", "invalid_auth_device_id"],
        ["driverId", "driver_id", "invalid_auth_driver_id"],
      ] as const) {
        const [camelK, snakeK, errCode] = keyPair;
        if (camelK in container || snakeK in container) {
          const val = container[camelK] ?? container[snakeK];
          if (
            (camelK in container &&
              snakeK in container &&
              container[camelK] !== container[snakeK]) ||
            !isValidReferenceId(val, { allowSyntheticTaskPrefix: true })
          ) {
            return errCode;
          }
          const trimmedVal = String(val).trim();
          if (camelK === "bindingId") {
            seenAuthBindingIds.add(trimmedVal.toLowerCase());
          } else if (camelK === "deviceId") {
            seenAuthDeviceIds.add(trimmedVal.toLowerCase());
          } else {
            seenAuthDriverIds.add(normalizeDriverIdentity(trimmedVal));
            explicitAuthDriverIds.push(trimmedVal);
          }
        }
      }
    }
    if (seenAuthBindingIds.size > 1) {
      return "invalid_auth_binding_id";
    }
    if (seenAuthDeviceIds.size > 1) {
      return "invalid_auth_device_id";
    }
    if (seenAuthDriverIds.size > 1) {
      return "invalid_auth_driver_id";
    }
    const seenIdentityActors = new Set<string>();
    for (const container of authContainers) {
      if (!("identity" in container)) {
        continue;
      }
      const rawIdentity = container.identity;
      if (!isRecord(rawIdentity) || Object.keys(rawIdentity).length === 0) {
        return "invalid_auth_identity";
      }
      if (
        "actorType" in rawIdentity &&
        "actor_type" in rawIdentity &&
        rawIdentity.actorType !== rawIdentity.actor_type
      ) {
        return "invalid_auth_identity";
      }
      if ("actorType" in rawIdentity || "actor_type" in rawIdentity) {
        const rawActorType = rawIdentity.actorType ?? rawIdentity.actor_type;
        if (
          typeof rawActorType !== "string" ||
          rawActorType.trim().toLowerCase() !== "driver_user"
        ) {
          return "invalid_auth_identity";
        }
      }
      if ("realm" in rawIdentity) {
        if (
          typeof rawIdentity.realm !== "string" ||
          rawIdentity.realm.trim().toLowerCase() !== "driver"
        ) {
          return "invalid_auth_identity";
        }
      }
      if (
        !("actorId" in rawIdentity || "actor_id" in rawIdentity) ||
        rawIdentity.actorId === null ||
        rawIdentity.actor_id === null
      ) {
        return "invalid_auth_identity";
      }
      if ("actorId" in rawIdentity || "actor_id" in rawIdentity) {
        if (
          "actorId" in rawIdentity &&
          "actor_id" in rawIdentity &&
          rawIdentity.actorId !== rawIdentity.actor_id
        ) {
          return "invalid_auth_identity";
        }
        const rawActorId = rawIdentity.actorId ?? rawIdentity.actor_id;
        if (
          !isValidReferenceId(rawActorId, { allowSyntheticTaskPrefix: true })
        ) {
          return "invalid_auth_identity";
        }
        seenIdentityActors.add(normalizeDriverIdentity(String(rawActorId)));
        for (const explicitDriverId of explicitAuthDriverIds) {
          if (!isDriverIdentityMatching(rawActorId, explicitDriverId)) {
            return "auth_identity_driver_mismatch";
          }
        }
      }
    }
    if (seenIdentityActors.size > 1) {
      return "invalid_auth_identity";
    }
    const allowedAuthStatuses = new Set([
      "active",
      "valid",
      "bound",
      "authenticated",
      "issued",
      "confirmed",
      "verified",
    ]);
    for (const container of authContainers) {
      const isOuterServerReadbackContainer =
        container === payload && options?.isAttachmentServerReadback === true;
      for (const statusKey of [
        "status",
        "bindingStatus",
        "binding_status",
        "sessionStatus",
        "session_status",
      ] as const) {
        if (statusKey in container && container[statusKey] !== undefined) {
          const rawStatus = container[statusKey];
          const normStatus =
            typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
          if (!normStatus) {
            return "auth_session_not_active";
          }
          if (statusKey === "status" && isOuterServerReadbackContainer) {
            if (
              !VALID_SERVER_READBACK_STATUSES_BY_SCENARIO.auth_and_keyboard_input.has(
                normStatus,
              )
            ) {
              return "auth_session_not_active";
            }
          } else if (
            statusKey === "status" &&
            container === payload &&
            isPlatformPresenceResult(
              container,
              options?.responseMeta,
              ctx.opsDetail,
              hasAuthSessionOrTokenMetadata ||
                seenAuthBindingIds.size > 0 ||
                seenAuthDeviceIds.size > 0 ||
                hasIdentityActor,
            )
          ) {
            continue;
          } else if (!allowedAuthStatuses.has(normStatus)) {
            return "auth_session_not_active";
          }
        }
      }
      if (
        container.sessionRevoked === true ||
        container.session_revoked === true ||
        container.revoked === true ||
        container.loggedOut === true ||
        container.logged_out === true ||
        container.active === false ||
        container.isActive === false ||
        container.is_active === false
      ) {
        return "auth_session_not_active";
      }
      const rawRevoked =
        container.revokedAt ?? container.revoked_at ?? container.revoked_at_utc;
      if (rawRevoked !== undefined && rawRevoked !== null) {
        return "auth_session_already_revoked";
      }
    }
    const containerIssuedAtEntries: Array<{
      kind: "binding" | "session";
      issuedAtUs: bigint;
    }> = [];
    for (const containerEntry of [
      { obj: payload, kind: "session" as const },
      ...nestedAuthEntries.map((e) => ({ obj: e.obj, kind: e.kind })),
    ]) {
      const container = containerEntry.obj;
      if ("issuedAt" in container || "issued_at" in container) {
        if (
          "issuedAt" in container &&
          "issued_at" in container &&
          container.issuedAt !== container.issued_at
        ) {
          return "invalid_auth_issued_at";
        }
        const rawIssuedAt = container.issuedAt ?? container.issued_at;
        const issuedAtUs = parseUtcTimestampUs(rawIssuedAt);
        if (
          issuedAtUs === null ||
          !isTimestampInWindows(
            issuedAtUs,
            utcStartUs,
            utcEndUs,
            devWindowStartUs,
            devWindowEndUs,
          )
        ) {
          return "invalid_auth_issued_at";
        }
        if (metaTsUs !== null && metaTsUs < issuedAtUs) {
          return "invalid_api_meta_timestamp";
        }
        containerIssuedAtEntries.push({
          kind: containerEntry.kind,
          issuedAtUs,
        });
      }
    }
    for (const bEntry of containerIssuedAtEntries) {
      if (bEntry.kind !== "binding") {
        continue;
      }
      for (const sEntry of containerIssuedAtEntries) {
        if (
          sEntry.kind === "session" &&
          bEntry.issuedAtUs > sEntry.issuedAtUs
        ) {
          return "invalid_auth_issued_at";
        }
      }
    }
  } else if (scenario === "offline_sos_recovery_and_settlement") {
    if (
      payload.event !== undefined &&
      (!isRecord(payload.event) || Object.keys(payload.event).length === 0)
    ) {
      return "invalid_sos_event_payload";
    }
    let receiptObj: Record<string, unknown> | null = null;
    if ("receipt" in payload && payload.receipt !== undefined) {
      if (
        !isRecord(payload.receipt) ||
        Object.keys(payload.receipt).length === 0
      ) {
        return "invalid_sos_receipt";
      }
      receiptObj = payload.receipt;
      const readUniqueReceiptPair = (
        camelKey: string,
        snakeKey: string,
      ): { present: boolean; conflict: boolean; value: unknown } => {
        const hasCamel =
          camelKey in receiptObj! && receiptObj![camelKey] !== undefined;
        const hasSnake =
          snakeKey in receiptObj! && receiptObj![snakeKey] !== undefined;
        if (!hasCamel && !hasSnake) {
          return { present: false, conflict: false, value: undefined };
        }
        if (
          hasCamel &&
          hasSnake &&
          receiptObj![camelKey] !== receiptObj![snakeKey]
        ) {
          return { present: true, conflict: true, value: undefined };
        }
        return {
          present: true,
          conflict: false,
          value: hasCamel ? receiptObj![camelKey] : receiptObj![snakeKey],
        };
      };
      if (typeof receiptObj.duplicate !== "boolean") {
        return "invalid_sos_receipt";
      }
      const rSosId = readUniqueReceiptPair("sosEventId", "sos_event_id");
      const rIncId = readUniqueReceiptPair("incidentId", "incident_id");
      const rClientId = readUniqueReceiptPair(
        "clientEventId",
        "client_event_id",
      );
      const rEventNo = readUniqueReceiptPair("eventNo", "event_no");
      const rSrvRecv = readUniqueReceiptPair(
        "serverReceivedAt",
        "server_received_at",
      );
      const rFleetConf = readUniqueReceiptPair(
        "fleetReportConfirmedAt",
        "fleet_report_confirmed_at",
      );
      if (
        !rSosId.present ||
        rSosId.conflict ||
        typeof rSosId.value !== "string" ||
        rSosId.value.trim() !== expectedTaskRef ||
        !rIncId.present ||
        rIncId.conflict ||
        !isValidReferenceId(rIncId.value, { allowSyntheticTaskPrefix: true }) ||
        !rClientId.present ||
        rClientId.conflict ||
        !isValidReferenceId(rClientId.value, {
          allowSyntheticTaskPrefix: true,
        }) ||
        !rEventNo.present ||
        rEventNo.conflict ||
        !isValidReferenceId(rEventNo.value, {
          allowSyntheticTaskPrefix: true,
        }) ||
        !rSrvRecv.present ||
        rSrvRecv.conflict ||
        parseUtcTimestampUs(rSrvRecv.value) === null ||
        !rFleetConf.present ||
        rFleetConf.conflict ||
        parseUtcTimestampUs(rFleetConf.value) === null
      ) {
        return "invalid_sos_receipt";
      }
    }
    if (
      "wonAcknowledgement" in payload &&
      typeof payload.wonAcknowledgement !== "boolean"
    ) {
      return "invalid_sos_event_payload";
    }
    if (
      "won_acknowledgement" in payload &&
      typeof payload.won_acknowledgement !== "boolean"
    ) {
      return "invalid_sos_event_payload";
    }
    if (
      "wonAcknowledgement" in payload &&
      "won_acknowledgement" in payload &&
      payload.wonAcknowledgement !== payload.won_acknowledgement
    ) {
      return "invalid_sos_event_payload";
    }
    const sosObj = isRecord(payload.event) ? payload.event : payload;
    const sosContainers: Record<string, unknown>[] = [payload];
    if (sosObj !== payload) {
      sosContainers.push(sosObj);
    }
    if (receiptObj !== null) {
      sosContainers.push(receiptObj);
    }
    const sosIdKeys = [
      "sosEventId",
      "sos_event_id",
      "eventId",
      "event_id",
    ] as const;
    const hasSosIdKey = sosIdKeys.some((k) =>
      sosContainers.some((c) => k in c),
    );
    const sosIdCandidates = sosContainers
      .flatMap((c) => [c.sosEventId, c.sos_event_id, c.eventId, c.event_id])
      .filter((v): v is string => typeof v === "string" && v.trim() !== "");
    if (
      receiptObj !== null &&
      sosIdKeys.some((k) => k in receiptObj && receiptObj[k] !== undefined)
    ) {
      const receiptIdVals = sosIdKeys
        .filter((k) => k in receiptObj && receiptObj[k] !== undefined)
        .map((k) => receiptObj[k]);
      if (
        receiptIdVals.some(
          (v) => typeof v !== "string" || v.trim() !== expectedTaskRef,
        )
      ) {
        return "sos_event_id_mismatch";
      }
    }
    if (
      hasSosIdKey &&
      (sosIdCandidates.length === 0 ||
        sosIdCandidates.some((v) => v.trim() !== expectedTaskRef))
    ) {
      return "sos_event_id_mismatch";
    }
    if (
      !hasSosIdKey &&
      ((field === "observed_server_or_recipient" &&
        !options?.isAttachmentServerReadback) ||
        (options?.isAttachmentServerReadback && isRecord(payload.event)))
    ) {
      return "sos_missing_event_id";
    }
    const clientEventIdValues: unknown[] = [];
    for (const container of sosContainers) {
      for (const k of ["clientEventId", "client_event_id"] as const) {
        if (k in container && container[k] !== undefined) {
          clientEventIdValues.push(container[k]);
        }
      }
    }
    if (clientEventIdValues.length > 0) {
      const validClientIds = clientEventIdValues.filter((v): v is string =>
        isValidReferenceId(v, { allowSyntheticTaskPrefix: true }),
      );
      if (
        validClientIds.length !== clientEventIdValues.length ||
        new Set(validClientIds.map((v) => v.trim())).size !== 1
      ) {
        return "sos_client_event_id_mismatch";
      }
    }
    const validateOptionalSosCorrelationRef = (
      camelKey: string,
      snakeKey: string,
      errCode: string,
      allowNullNonReceipt: boolean,
    ): { value: string | null; hasNull: boolean; error: string | null } => {
      const nonNullRefs: string[] = [];
      let hasNullNonReceipt = false;
      for (const container of sosContainers) {
        const hasCamel =
          camelKey in container && container[camelKey] !== undefined;
        const hasSnake =
          snakeKey in container && container[snakeKey] !== undefined;
        if (!hasCamel && !hasSnake) {
          continue;
        }
        if (
          hasCamel &&
          hasSnake &&
          container[camelKey] !== container[snakeKey]
        ) {
          return { value: null, hasNull: false, error: errCode };
        }
        const rawVal = hasCamel ? container[camelKey] : container[snakeKey];
        if (rawVal === null) {
          if (container === receiptObj || !allowNullNonReceipt) {
            return { value: null, hasNull: true, error: errCode };
          }
          hasNullNonReceipt = true;
          continue;
        }
        if (!isValidReferenceId(rawVal, { allowSyntheticTaskPrefix: true })) {
          return { value: null, hasNull: hasNullNonReceipt, error: errCode };
        }
        nonNullRefs.push(rawVal.trim());
      }
      if (hasNullNonReceipt && nonNullRefs.length > 0) {
        return { value: null, hasNull: true, error: errCode };
      }
      const distinct = new Set(nonNullRefs);
      if (distinct.size > 1) {
        return { value: null, hasNull: hasNullNonReceipt, error: errCode };
      }
      return {
        value: distinct.size === 1 ? Array.from(distinct)[0]! : null,
        hasNull: hasNullNonReceipt,
        error: null,
      };
    };
    const incidentRes = validateOptionalSosCorrelationRef(
      "incidentId",
      "incident_id",
      "sos_incident_id_mismatch",
      true,
    );
    if (incidentRes.error !== null) {
      return incidentRes.error;
    }
    let canonicalIncidentId = incidentRes.value;
    const hasNullIncidentId = incidentRes.hasNull;
    const eventNoRes = validateOptionalSosCorrelationRef(
      "eventNo",
      "event_no",
      "sos_event_no_mismatch",
      false,
    );
    if (eventNoRes.error !== null) {
      return eventNoRes.error;
    }
    let canonicalEventNo = eventNoRes.value;
    const orderIdRes = validateOptionalSosCorrelationRef(
      "orderId",
      "order_id",
      "sos_correlation_field_mismatch",
      true,
    );
    if (orderIdRes.error !== null) {
      return orderIdRes.error;
    }
    const taskIdRes = validateOptionalSosCorrelationRef(
      "taskId",
      "task_id",
      "sos_correlation_field_mismatch",
      true,
    );
    if (taskIdRes.error !== null) {
      return taskIdRes.error;
    }
    const vehicleIdRes = validateOptionalSosCorrelationRef(
      "vehicleId",
      "vehicle_id",
      "sos_correlation_field_mismatch",
      true,
    );
    if (vehicleIdRes.error !== null) {
      return vehicleIdRes.error;
    }
    const sosDriverIds: string[] = [];
    for (const driverTarget of sosObj !== payload
      ? [payload, sosObj]
      : [payload]) {
      if ("driverId" in driverTarget || "driver_id" in driverTarget) {
        if (
          "driverId" in driverTarget &&
          "driver_id" in driverTarget &&
          driverTarget.driverId !== driverTarget.driver_id
        ) {
          return "driver_id_mismatch";
        }
        const rawDrv = driverTarget.driverId ?? driverTarget.driver_id;
        if (!isValidReferenceId(rawDrv, { allowSyntheticTaskPrefix: true })) {
          return "invalid_driver_id";
        }
        sosDriverIds.push(normalizeDriverIdentity(rawDrv));
      }
    }
    if (new Set(sosDriverIds).size > 1) {
      return "driver_id_mismatch";
    }
    for (const container of sosContainers) {
      for (const falseAlarmKey of ["falseAlarm", "false_alarm"] as const) {
        const rawFa = container[falseAlarmKey];
        if (isRecord(rawFa) && rawFa.dismissed === true) {
          return "sos_false_alarm_dismissed";
        }
      }
      for (const offlineKey of [
        "offlineAtTrigger",
        "offline_at_trigger",
      ] as const) {
        if (offlineKey in container && container[offlineKey] !== undefined) {
          if (container[offlineKey] !== true) {
            return "sos_not_offline_at_trigger";
          }
        }
      }
    }

    let origTrigUs: bigint | null = null;
    if (
      "originalTriggeredAt" in sosObj ||
      "original_triggered_at" in sosObj ||
      "originalTriggeredAt" in payload ||
      "original_triggered_at" in payload
    ) {
      const rawOrigTrig =
        sosObj.originalTriggeredAt ??
        sosObj.original_triggered_at ??
        payload.originalTriggeredAt ??
        payload.original_triggered_at;
      origTrigUs = parseUtcTimestampUs(rawOrigTrig);
      if (
        origTrigUs === null ||
        !isTimestampInWindows(
          origTrigUs,
          utcStartUs,
          utcEndUs,
          devWindowStartUs,
          devWindowEndUs,
        ) ||
        (sosTimeline?.emittedUs != null &&
          origTrigUs !== sosTimeline.emittedUs) ||
        (sosTimeline?.ingestedUs != null &&
          origTrigUs > sosTimeline.ingestedUs) ||
        (sosTimeline?.ackedUs != null && origTrigUs > sosTimeline.ackedUs) ||
        (sosTimeline?.settledUs != null && origTrigUs > sosTimeline.settledUs)
      ) {
        return "sos_invalid_original_triggered_at";
      }
    }

    let srvRecvUs: bigint | null = null;
    const rawSrvRecvValues: unknown[] = [];
    let hasExplicitNullReceiptSrvRecv = false;
    for (const container of sosContainers) {
      for (const key of ["serverReceivedAt", "server_received_at"] as const) {
        if (key in container && container[key] !== undefined) {
          if (container === receiptObj && container[key] === null) {
            hasExplicitNullReceiptSrvRecv = true;
          }
          rawSrvRecvValues.push(container[key]);
        }
      }
    }
    if (hasExplicitNullReceiptSrvRecv) {
      return "sos_missing_or_invalid_server_received_at";
    }
    if (rawSrvRecvValues.length > 0) {
      const parsedSrvRecvList: bigint[] = [];
      for (const rawSrvRecv of rawSrvRecvValues) {
        const parsed = parseUtcTimestampUs(rawSrvRecv);
        if (
          parsed === null ||
          !isTimestampInWindows(
            parsed,
            utcStartUs,
            utcEndUs,
            devWindowStartUs,
            devWindowEndUs,
          ) ||
          (origTrigUs !== null && parsed < origTrigUs) ||
          (sosTimeline?.emittedUs != null && parsed < sosTimeline.emittedUs) ||
          (sosTimeline?.ingestedUs != null &&
            parsed !== sosTimeline.ingestedUs) ||
          (sosTimeline?.ackedUs != null && parsed > sosTimeline.ackedUs) ||
          (sosTimeline?.settledUs != null && parsed > sosTimeline.settledUs)
        ) {
          return "sos_missing_or_invalid_server_received_at";
        }
        parsedSrvRecvList.push(parsed);
      }
      if (new Set(parsedSrvRecvList).size !== 1) {
        return "sos_missing_or_invalid_server_received_at";
      }
      srvRecvUs = parsedSrvRecvList[0]!;
    }

    let fleetConfirmedUs: bigint | null = null;
    const rawFleetConfirmedValues: unknown[] = [];
    let hasNullReceiptFleetConfirmed = false;
    let hasNullNonReceiptFleetConfirmed = false;
    let hasNonNullFleetConfirmed = false;
    for (const container of sosContainers) {
      for (const key of [
        "fleetReportConfirmedAt",
        "fleet_report_confirmed_at",
      ] as const) {
        if (key in container && container[key] !== undefined) {
          if (container[key] === null) {
            if (container === receiptObj) {
              hasNullReceiptFleetConfirmed = true;
            } else {
              hasNullNonReceiptFleetConfirmed = true;
            }
          } else {
            hasNonNullFleetConfirmed = true;
            rawFleetConfirmedValues.push(container[key]);
          }
        }
      }
    }
    if (
      hasNullReceiptFleetConfirmed ||
      (hasNullNonReceiptFleetConfirmed && hasNonNullFleetConfirmed)
    ) {
      return "sos_invalid_fleet_report_confirmed_at";
    }
    if (rawFleetConfirmedValues.length > 0) {
      const parsedFleetConfirmedList: bigint[] = [];
      for (const rawFc of rawFleetConfirmedValues) {
        const parsed = parseUtcTimestampUs(rawFc);
        if (
          parsed === null ||
          !isTimestampInWindows(
            parsed,
            utcStartUs,
            utcEndUs,
            devWindowStartUs,
            devWindowEndUs,
          ) ||
          (origTrigUs !== null && parsed < origTrigUs) ||
          (sosTimeline?.emittedUs != null && parsed < sosTimeline.emittedUs) ||
          (srvRecvUs !== null && parsed < srvRecvUs) ||
          (sosTimeline?.ingestedUs != null &&
            parsed < sosTimeline.ingestedUs) ||
          (sosTimeline?.settledUs != null && parsed > sosTimeline.settledUs)
        ) {
          return "sos_invalid_fleet_report_confirmed_at";
        }
        parsedFleetConfirmedList.push(parsed);
      }
      if (new Set(parsedFleetConfirmedList).size !== 1) {
        return "sos_invalid_fleet_report_confirmed_at";
      }
      fleetConfirmedUs = parsedFleetConfirmedList[0]!;
    }

    let createdAtUs: bigint | null = null;
    for (const container of sosObj !== payload
      ? [payload, sosObj]
      : [payload]) {
      if ("createdAt" in container || "created_at" in container) {
        const rawCreatedAt = container.createdAt ?? container.created_at;
        if (rawCreatedAt !== undefined) {
          const parsedCreatedAt = parseUtcTimestampUs(rawCreatedAt);
          if (
            parsedCreatedAt === null ||
            !isTimestampInWindows(
              parsedCreatedAt,
              utcStartUs,
              utcEndUs,
              devWindowStartUs,
              devWindowEndUs,
            ) ||
            (origTrigUs !== null && parsedCreatedAt < origTrigUs) ||
            (sosTimeline?.emittedUs != null &&
              parsedCreatedAt < sosTimeline.emittedUs) ||
            (srvRecvUs !== null && parsedCreatedAt < srvRecvUs) ||
            (sosTimeline?.ingestedUs != null &&
              parsedCreatedAt < sosTimeline.ingestedUs) ||
            (fleetConfirmedUs !== null && parsedCreatedAt > fleetConfirmedUs) ||
            (sosTimeline?.ackedUs != null &&
              parsedCreatedAt > sosTimeline.ackedUs) ||
            (sosTimeline?.settledUs != null &&
              parsedCreatedAt > sosTimeline.settledUs)
          ) {
            return "sos_invalid_created_at";
          }
          if (createdAtUs !== null && createdAtUs !== parsedCreatedAt) {
            return "sos_invalid_created_at";
          }
          createdAtUs = parsedCreatedAt;
        }
      }
    }

    if (
      metaTsUs !== null &&
      ((origTrigUs !== null && metaTsUs < origTrigUs) ||
        (srvRecvUs !== null && metaTsUs < srvRecvUs) ||
        (fleetConfirmedUs !== null && metaTsUs < fleetConfirmedUs) ||
        (createdAtUs !== null && metaTsUs < createdAtUs) ||
        (field === "observed_server_or_recipient" &&
          sosTimeline?.emittedUs != null &&
          metaTsUs < sosTimeline.emittedUs) ||
        (field === "observed_server_or_recipient" &&
          sosTimeline?.ingestedUs != null &&
          metaTsUs < sosTimeline.ingestedUs))
    ) {
      return "invalid_api_meta_timestamp";
    }

    let ackByRef: string | null = null;
    let ackAtUs: bigint | null = null;
    let eventUpdatedAtUs: bigint | null = null;
    let resolvedSosStatus = "";
    const hasOfficialSosEventMetadata =
      isRecord(payload.event) &&
      ("incidentId" in payload.event ||
        "incident_id" in payload.event ||
        "eventNo" in payload.event ||
        "event_no" in payload.event ||
        "createdAt" in payload.event ||
        "created_at" in payload.event ||
        "fleetReportConfirmedAt" in payload.event ||
        "fleet_report_confirmed_at" in payload.event);
    const isOfficialOpsReadbackWithoutReceipt =
      field === "observed_server_or_recipient" &&
      isRecord(payload.event) &&
      hasOfficialSosEventMetadata &&
      receiptObj === null;
    if (hasOfficialSosEventMetadata) {
      const ev = payload.event as Record<string, unknown>;
      if (!("driverId" in ev || "driver_id" in ev)) {
        return "sos_missing_or_invalid_driver_id";
      }
      if (!("clientEventId" in ev || "client_event_id" in ev)) {
        return "sos_client_event_id_mismatch";
      }
      if (
        !(
          ("eventNo" in ev && ev.eventNo !== undefined) ||
          ("event_no" in ev && ev.event_no !== undefined)
        ) ||
        canonicalEventNo === null
      ) {
        return "sos_event_no_mismatch";
      }
      if (field === "observed_server_or_recipient") {
        const hasEvInc =
          ("incidentId" in ev && ev.incidentId !== undefined) ||
          ("incident_id" in ev && ev.incident_id !== undefined);
        const rawEvInc =
          "incidentId" in ev && ev.incidentId !== undefined
            ? ev.incidentId
            : ev.incident_id;
        if (
          !hasEvInc ||
          !isValidReferenceId(rawEvInc, { allowSyntheticTaskPrefix: true })
        ) {
          return "sos_incident_id_mismatch";
        }
      }
      if (!("offlineAtTrigger" in ev || "offline_at_trigger" in ev)) {
        return "sos_not_offline_at_trigger";
      }
      if (origTrigUs === null) {
        return "sos_invalid_original_triggered_at";
      }
      if (field === "observed_server_or_recipient" && srvRecvUs === null) {
        return "sos_missing_or_invalid_server_received_at";
      }
    }
    if (
      !options?.isAttachmentServerReadback &&
      field === "observed_client" &&
      !isRecord(payload.event) &&
      !hasSosIdKey &&
      !("dutyAcknowledgement" in payload) &&
      !("duty_acknowledgement" in payload) &&
      !("timeline" in payload) &&
      !("offlineAtTrigger" in payload) &&
      !("offline_at_trigger" in payload) &&
      !("originalTriggeredAt" in payload) &&
      !("original_triggered_at" in payload)
    ) {
      return "unrelated_or_incomplete_sos_payload";
    }
    if (field === "observed_server_or_recipient") {
      const hasEventObj = isRecord(payload.event);
      const sosStatusRaw = hasEventObj ? sosObj.status : payload.status;
      const sosStatus =
        typeof sosStatusRaw === "string"
          ? sosStatusRaw.trim().toLowerCase()
          : "";
      resolvedSosStatus = sosStatus;
      const hasEventAckKey =
        hasEventObj &&
        ("dutyAcknowledgement" in sosObj || "duty_acknowledgement" in sosObj);
      const hasOuterAckKey =
        "dutyAcknowledgement" in payload || "duty_acknowledgement" in payload;
      if (
        !options?.isAttachmentServerReadback &&
        !hasEventObj &&
        !(hasSosIdKey && sosStatusRaw !== undefined && hasOuterAckKey)
      ) {
        return "unrelated_or_incomplete_sos_payload";
      }
      if (hasEventObj) {
        if (
          !sosStatus ||
          !CANONICAL_SETTLED_DRIVER_SOS_EVENT_STATUS_SET.has(sosStatus)
        ) {
          return "sos_not_settled";
        }
        if ("status" in payload && payload.status !== undefined) {
          const outerStatus =
            typeof payload.status === "string"
              ? payload.status.trim().toLowerCase()
              : "";
          if (!outerStatus || !SETTLED_DRIVER_SOS_STATUS_SET.has(outerStatus)) {
            return "sos_not_settled";
          }
        }
      } else if (sosStatusRaw !== undefined) {
        if (!sosStatus || !SETTLED_DRIVER_SOS_STATUS_SET.has(sosStatus)) {
          return "sos_not_settled";
        }
      }
      const ackValidationParams = {
        expectedTaskRef,
        utcStartUs,
        utcEndUs,
        devWindowStartUs,
        devWindowEndUs,
        origTrigUs,
        srvRecvUs,
        metaTsUs,
        sosTimeline,
      };
      let eventAckInfo: ValidatedSosAckInfo | null = null;
      if (isRecord(payload.event) || hasEventAckKey) {
        const rawEventAck =
          sosObj.dutyAcknowledgement ?? sosObj.duty_acknowledgement;
        const evAckRes = validateSosDutyAckObject(
          rawEventAck,
          ackValidationParams,
        );
        if (evAckRes.error !== null) {
          return evAckRes.error;
        }
        eventAckInfo = evAckRes.ack;
      }
      let outerAckInfo: ValidatedSosAckInfo | null = null;
      if (hasOuterAckKey) {
        const rawOuterAck =
          payload.dutyAcknowledgement ?? payload.duty_acknowledgement;
        const outerAckRes = validateSosDutyAckObject(
          rawOuterAck,
          ackValidationParams,
        );
        if (outerAckRes.error !== null) {
          return outerAckRes.error;
        }
        outerAckInfo = outerAckRes.ack;
      }
      if (eventAckInfo !== null && outerAckInfo !== null) {
        if (
          outerAckInfo.ackAtUs !== eventAckInfo.ackAtUs ||
          outerAckInfo.ackByRef !== eventAckInfo.ackByRef
        ) {
          return "sos_duty_ack_mismatch";
        }
      }
      const resolvedAck = eventAckInfo ?? outerAckInfo;
      if (resolvedAck !== null) {
        ackAtUs = resolvedAck.ackAtUs;
        ackByRef = resolvedAck.ackByRef;
      }

      for (const settleKey of [
        "settledAt",
        "settled_at",
        "closedAt",
        "closed_at",
      ] as const) {
        if (settleKey in sosObj || settleKey in payload) {
          const rawSettle = sosObj[settleKey] ?? payload[settleKey];
          const settleTsUs = parseUtcTimestampUs(rawSettle);
          if (
            settleTsUs === null ||
            !isTimestampInWindows(
              settleTsUs,
              utcStartUs,
              utcEndUs,
              devWindowStartUs,
              devWindowEndUs,
            ) ||
            (origTrigUs !== null && settleTsUs < origTrigUs) ||
            (sosTimeline?.emittedUs != null &&
              settleTsUs < sosTimeline.emittedUs) ||
            (srvRecvUs !== null && settleTsUs < srvRecvUs) ||
            (sosTimeline?.ingestedUs != null &&
              settleTsUs < sosTimeline.ingestedUs) ||
            (ackAtUs !== null && settleTsUs < ackAtUs)
          ) {
            return "sos_invalid_settlement_chronology";
          }
          if (metaTsUs !== null && metaTsUs < settleTsUs) {
            return "invalid_api_meta_timestamp";
          }
        }
      }
    }

    for (const container of sosObj !== payload
      ? [payload, sosObj]
      : [payload]) {
      if ("updatedAt" in container || "updated_at" in container) {
        if (
          "updatedAt" in container &&
          "updated_at" in container &&
          container.updatedAt !== container.updated_at
        ) {
          return "sos_invalid_updated_at";
        }
        const rawUpdatedAt = container.updatedAt ?? container.updated_at;
        if (rawUpdatedAt !== undefined) {
          const updatedAtUs = parseUtcTimestampUs(rawUpdatedAt);
          if (
            updatedAtUs === null ||
            !isTimestampInWindows(
              updatedAtUs,
              utcStartUs,
              utcEndUs,
              devWindowStartUs,
              devWindowEndUs,
            ) ||
            (origTrigUs !== null && updatedAtUs < origTrigUs) ||
            (sosTimeline?.emittedUs != null &&
              updatedAtUs < sosTimeline.emittedUs) ||
            (srvRecvUs !== null && updatedAtUs < srvRecvUs) ||
            (sosTimeline?.ingestedUs != null &&
              updatedAtUs < sosTimeline.ingestedUs) ||
            (fleetConfirmedUs !== null && updatedAtUs < fleetConfirmedUs) ||
            (createdAtUs !== null && updatedAtUs < createdAtUs) ||
            (ackAtUs !== null && updatedAtUs < ackAtUs) ||
            (sosTimeline?.ackedUs != null && updatedAtUs < sosTimeline.ackedUs)
          ) {
            return "sos_invalid_updated_at";
          }
          if (metaTsUs !== null && metaTsUs < updatedAtUs) {
            return "invalid_api_meta_timestamp";
          }
          if (eventUpdatedAtUs !== null && eventUpdatedAtUs !== updatedAtUs) {
            return "sos_invalid_updated_at";
          }
          eventUpdatedAtUs = updatedAtUs;
        }
      }
    }

    if (
      createdAtUs !== null &&
      ((ackAtUs !== null && createdAtUs > ackAtUs) ||
        (sosTimeline?.ackedUs != null && createdAtUs > sosTimeline.ackedUs) ||
        (eventUpdatedAtUs !== null && createdAtUs > eventUpdatedAtUs))
    ) {
      return "sos_invalid_created_at";
    }
    if (hasOfficialSosEventMetadata) {
      if (createdAtUs === null) {
        return "sos_invalid_created_at";
      }
      if (eventUpdatedAtUs === null) {
        return "sos_invalid_updated_at";
      }
    }

    const VALID_DRIVER_SOS_TIMELINE_EVENTS = new Set<string>([
      "sos_local_triggered",
      "fleet_report_confirmed",
      "server_received",
      "incident_created",
      "duty_alert_dispatched",
      "duty_acknowledged",
      "supplement_added",
      "attachment_uploaded",
      "attachment_scan_updated",
      "ops_alert_rendered",
      "false_alarm_dismissed",
      "investigation_started",
      "resolved",
      "closed",
    ]);
    const VALID_DRIVER_SOS_TIMELINE_ACTOR_TYPES = new Set<string>([
      "system",
      "driver",
      "ops",
    ]);
    const SOS_INDEPENDENT_ATTACHMENT_TIMELINE_EVENTS = new Set<string>([
      "attachment_uploaded",
      "attachment_scan_updated",
    ]);

    if (
      isOfficialOpsReadbackWithoutReceipt &&
      (!("timeline" in payload) || payload.timeline === undefined)
    ) {
      return "sos_timeline_missing";
    }

    if ("timeline" in payload && payload.timeline !== undefined) {
      if (!Array.isArray(payload.timeline)) {
        return "invalid_sos_timeline";
      }
      if (
        field === "observed_server_or_recipient" &&
        payload.timeline.length === 0
      ) {
        return "sos_timeline_incomplete";
      }
      const isSosLifecycleStage = (val: string): val is SosLifecycleStage =>
        SOS_UNIQUE_LIFECYCLE_STAGE_SET.has(val);
      const seenLifecycleStages = new Map<
        SosLifecycleStage,
        { occUs: bigint; recUs: bigint }
      >();
      const seenTimelineIds = new Set<string>();
      const attachmentUploadedAtById = new Map<string, bigint>();
      const attachmentScanEvents: Array<{
        attachmentId: string;
        occUs: bigint;
        recUs: bigint;
        scanStatus: string;
        scanAttemptCount: number;
        orderIndex: number;
      }> = [];
      let dutyAckTimelineCount = 0;
      let opsAlertRenderedCount = 0;
      let dutyAlertDispatchedCount = 0;
      let timelineHasIncidentCreated = false;
      const opsAlertRenderedAnchors: Array<{
        sosEventId: string;
        occUs: bigint;
        recUs: bigint;
        receiptRecUs: bigint | null;
        incidentId: string;
      }> = [];
      for (const preEntry of payload.timeline) {
        if (!isRecord(preEntry)) {
          continue;
        }
        const preEvRaw = preEntry.eventType ?? preEntry.event_type;
        const preEvType =
          typeof preEvRaw === "string" ? preEvRaw.trim().toLowerCase() : "";
        if (preEvType === "incident_created") {
          timelineHasIncidentCreated = true;
          continue;
        }
        if (preEvType !== "ops_alert_rendered") {
          continue;
        }
        const preActorRaw = preEntry.actorType ?? preEntry.actor_type;
        if (
          preActorRaw !== undefined &&
          (typeof preActorRaw !== "string" ||
            preActorRaw.trim().toLowerCase() !== "ops")
        ) {
          continue;
        }
        const preOccUs = parseUtcTimestampUs(
          preEntry.occurredAt ?? preEntry.occurred_at,
        );
        const preRecUs = parseUtcTimestampUs(
          preEntry.recordedAt ?? preEntry.recorded_at,
        );
        if (preOccUs === null || preRecUs === null) {
          continue;
        }
        const prePayload = isRecord(preEntry.payload) ? preEntry.payload : null;
        if (prePayload === null) {
          continue;
        }
        if (
          "incidentId" in prePayload &&
          "incident_id" in prePayload &&
          prePayload.incidentId !== prePayload.incident_id
        ) {
          continue;
        }
        if (
          "opsAlertRenderedAt" in prePayload &&
          "ops_alert_rendered_at" in prePayload &&
          prePayload.opsAlertRenderedAt !== prePayload.ops_alert_rendered_at
        ) {
          continue;
        }
        const rawPreRenderedAt =
          prePayload.opsAlertRenderedAt ?? prePayload.ops_alert_rendered_at;
        if (rawPreRenderedAt !== undefined) {
          const prePayloadRenderedUs = parseUtcTimestampUs(rawPreRenderedAt);
          if (prePayloadRenderedUs !== preOccUs) {
            continue;
          }
        }
        const rawPreSosId =
          preEntry.sosEventId ??
          preEntry.sos_event_id ??
          preEntry.eventId ??
          preEntry.event_id ??
          prePayload.sosEventId ??
          prePayload.sos_event_id ??
          expectedTaskRef;
        const preSosId =
          typeof rawPreSosId === "string" && rawPreSosId.trim() !== ""
            ? normalizeUuidRefForComparison(rawPreSosId.trim())
            : "";
        const rawPreIncId = prePayload.incidentId ?? prePayload.incident_id;
        if (
          !isValidReferenceId(rawPreIncId, { allowSyntheticTaskPrefix: true })
        ) {
          continue;
        }
        if (
          "opsAlertReceiptRecordedAt" in prePayload &&
          "ops_alert_receipt_recorded_at" in prePayload &&
          prePayload.opsAlertReceiptRecordedAt !==
            prePayload.ops_alert_receipt_recorded_at
        ) {
          continue;
        }
        const rawPreReceiptRecAt =
          prePayload.opsAlertReceiptRecordedAt ??
          prePayload.ops_alert_receipt_recorded_at;
        let preReceiptRecUs: bigint | null = null;
        if (rawPreReceiptRecAt !== undefined) {
          preReceiptRecUs = parseUtcTimestampUs(rawPreReceiptRecAt);
          if (preReceiptRecUs === null) {
            continue;
          }
        }
        opsAlertRenderedAnchors.push({
          sosEventId: preSosId,
          occUs: preOccUs,
          recUs: preRecUs,
          receiptRecUs: preReceiptRecUs,
          incidentId: rawPreIncId.trim(),
        });
      }
      for (const entry of payload.timeline) {
        if (!isRecord(entry)) {
          return "invalid_sos_timeline";
        }
        const hasTimelineIdField =
          "timelineId" in entry || "timeline_id" in entry;
        if (field === "observed_server_or_recipient" && !hasTimelineIdField) {
          return "invalid_sos_timeline";
        }
        if (hasTimelineIdField) {
          if (
            "timelineId" in entry &&
            "timeline_id" in entry &&
            entry.timelineId !== entry.timeline_id
          ) {
            return "invalid_sos_timeline";
          }
          const rawTlId = entry.timelineId ?? entry.timeline_id;
          if (
            !isValidReferenceId(rawTlId, { allowSyntheticTaskPrefix: true })
          ) {
            return "invalid_sos_timeline";
          }
          const trimmedTlId = rawTlId.trim();
          if (seenTimelineIds.has(trimmedTlId)) {
            return "sos_duplicate_timeline_id";
          }
          seenTimelineIds.add(trimmedTlId);
        }
        if (
          "eventType" in entry &&
          "event_type" in entry &&
          entry.eventType !== entry.event_type
        ) {
          return "invalid_sos_timeline";
        }
        const rawEvType = entry.eventType ?? entry.event_type;
        const evType =
          typeof rawEvType === "string" ? rawEvType.trim().toLowerCase() : "";
        if (!evType || !VALID_DRIVER_SOS_TIMELINE_EVENTS.has(evType)) {
          return "invalid_sos_timeline";
        }
        if (evType === "false_alarm_dismissed") {
          return "sos_false_alarm_dismissed";
        }
        const hasActorTypeField = "actorType" in entry || "actor_type" in entry;
        if (field === "observed_server_or_recipient" && !hasActorTypeField) {
          return "invalid_sos_timeline";
        }
        let normActorTypeVal = "";
        if (hasActorTypeField) {
          if (
            "actorType" in entry &&
            "actor_type" in entry &&
            entry.actorType !== entry.actor_type
          ) {
            return "invalid_sos_timeline";
          }
          const rawActorTypeVal = entry.actorType ?? entry.actor_type;
          normActorTypeVal =
            typeof rawActorTypeVal === "string"
              ? rawActorTypeVal.trim().toLowerCase()
              : "";
          if (
            !normActorTypeVal ||
            !VALID_DRIVER_SOS_TIMELINE_ACTOR_TYPES.has(normActorTypeVal)
          ) {
            return "invalid_sos_timeline";
          }
        }
        const hasActorIdField = "actorId" in entry || "actor_id" in entry;
        if (field === "observed_server_or_recipient" && !hasActorIdField) {
          return "invalid_sos_timeline";
        }
        if (hasActorIdField) {
          if (
            "actorId" in entry &&
            "actor_id" in entry &&
            entry.actorId !== entry.actor_id
          ) {
            return "invalid_sos_timeline";
          }
          const rawActorIdVal =
            "actorId" in entry ? entry.actorId : entry.actor_id;
          if (rawActorIdVal === undefined) {
            return "invalid_sos_timeline";
          }
          if (rawActorIdVal === null) {
            if (
              isSosLifecycleStage(evType) ||
              normActorTypeVal === "ops" ||
              normActorTypeVal === "driver"
            ) {
              return "invalid_sos_timeline";
            }
          } else if (
            typeof rawActorIdVal !== "string" ||
            !isValidReferenceId(rawActorIdVal, {
              allowSyntheticTaskPrefix: true,
            })
          ) {
            return "invalid_sos_timeline";
          }
        }
        if (
          field === "observed_server_or_recipient" &&
          (!("payload" in entry) || !isRecord(entry.payload))
        ) {
          return "invalid_sos_timeline";
        }
        const nestedPayload = isRecord(entry.payload) ? entry.payload : null;
        const hasTimelineSosIdKey =
          "sosEventId" in entry ||
          "sos_event_id" in entry ||
          "eventId" in entry ||
          "event_id" in entry ||
          (nestedPayload !== null &&
            ("sosEventId" in nestedPayload || "sos_event_id" in nestedPayload));
        const looksLikeTimelineEntry =
          "eventType" in entry ||
          "event_type" in entry ||
          "timelineId" in entry ||
          "timeline_id" in entry;
        if (
          hasTimelineSosIdKey ||
          (field === "observed_server_or_recipient" && looksLikeTimelineEntry)
        ) {
          const tlIds = [
            entry.sosEventId,
            entry.sos_event_id,
            entry.eventId,
            entry.event_id,
            nestedPayload?.sosEventId,
            nestedPayload?.sos_event_id,
          ].filter(
            (v): v is string => typeof v === "string" && v.trim() !== "",
          );
          if (
            tlIds.length === 0 ||
            tlIds.some((v) => v.trim() !== expectedTaskRef)
          ) {
            return "sos_timeline_event_id_mismatch";
          }
        }
        const isIndependentAttachmentEvent =
          SOS_INDEPENDENT_ATTACHMENT_TIMELINE_EVENTS.has(evType);
        const isOpsAlertRenderedEvent = evType === "ops_alert_rendered";
        const rawOcc = entry.occurredAt ?? entry.occurred_at;
        const occUs = parseUtcTimestampUs(rawOcc);
        let matchedDutyAlertAnchor: {
          sosEventId: string;
          occUs: bigint;
          recUs: bigint;
          receiptRecUs: bigint | null;
          incidentId: string;
        } | null = null;
        if (
          evType === "duty_alert_dispatched" &&
          occUs !== null &&
          nestedPayload !== null &&
          (!hasActorTypeField || normActorTypeVal === "system")
        ) {
          const hasConflictingRendered =
            "opsAlertRenderedAt" in nestedPayload &&
            "ops_alert_rendered_at" in nestedPayload &&
            nestedPayload.opsAlertRenderedAt !==
              nestedPayload.ops_alert_rendered_at;
          const hasConflictingIncident =
            "incidentId" in nestedPayload &&
            "incident_id" in nestedPayload &&
            nestedPayload.incidentId !== nestedPayload.incident_id;
          const rawDutyRenderedAt =
            nestedPayload.opsAlertRenderedAt ??
            nestedPayload.ops_alert_rendered_at;
          const dutyRenderedUs = parseUtcTimestampUs(rawDutyRenderedAt);
          const rawDutyInc =
            nestedPayload.incidentId ?? nestedPayload.incident_id;
          const dutyIncId = isValidReferenceId(rawDutyInc, {
            allowSyntheticTaskPrefix: true,
          })
            ? rawDutyInc.trim()
            : null;
          const rawDutySosId =
            entry.sosEventId ??
            entry.sos_event_id ??
            entry.eventId ??
            entry.event_id ??
            nestedPayload.sosEventId ??
            nestedPayload.sos_event_id ??
            expectedTaskRef;
          const dutySosId =
            typeof rawDutySosId === "string" && rawDutySosId.trim() !== ""
              ? normalizeUuidRefForComparison(rawDutySosId.trim())
              : "";
          if (
            !hasConflictingRendered &&
            !hasConflictingIncident &&
            dutyRenderedUs !== null &&
            dutyRenderedUs === occUs &&
            dutyIncId !== null
          ) {
            matchedDutyAlertAnchor =
              opsAlertRenderedAnchors.find(
                (anchor) =>
                  anchor.sosEventId === dutySosId &&
                  anchor.occUs === occUs &&
                  anchor.incidentId === dutyIncId,
              ) ?? null;
          }
        }
        const isPairedDutyAlertDispatched = matchedDutyAlertAnchor !== null;
        if (
          evType === "duty_alert_dispatched" &&
          timelineHasIncidentCreated &&
          !isPairedDutyAlertDispatched
        ) {
          return "sos_duty_alert_dispatched_unpaired";
        }
        if (
          occUs === null ||
          !isTimestampInWindows(
            occUs,
            utcStartUs,
            utcEndUs,
            devWindowStartUs,
            devWindowEndUs,
          ) ||
          (origTrigUs !== null && occUs < origTrigUs) ||
          (sosTimeline?.emittedUs != null && occUs < sosTimeline.emittedUs) ||
          (isIndependentAttachmentEvent &&
            ((srvRecvUs !== null && occUs < srvRecvUs) ||
              (sosTimeline?.ingestedUs != null &&
                occUs < sosTimeline.ingestedUs))) ||
          (!isIndependentAttachmentEvent &&
            !isOpsAlertRenderedEvent &&
            !isPairedDutyAlertDispatched &&
            eventUpdatedAtUs !== null &&
            occUs > eventUpdatedAtUs)
        ) {
          return "sos_timeline_timestamp_invalid";
        }
        if (metaTsUs !== null && metaTsUs < occUs) {
          return "invalid_api_meta_timestamp";
        }

        const rawRec = entry.recordedAt ?? entry.recorded_at;
        const recUs = parseUtcTimestampUs(rawRec);
        const OPS_RENDER_RECEIPT_FUTURE_TOLERANCE_US = 5n * 60n * 1_000_000n;
        if (
          recUs === null ||
          !isTimestampInWindows(
            recUs,
            utcStartUs,
            utcEndUs,
            devWindowStartUs,
            devWindowEndUs,
          ) ||
          (origTrigUs !== null && recUs < origTrigUs) ||
          (sosTimeline?.emittedUs != null && recUs < sosTimeline.emittedUs) ||
          (isOpsAlertRenderedEvent || isPairedDutyAlertDispatched
            ? occUs > recUs + OPS_RENDER_RECEIPT_FUTURE_TOLERANCE_US
            : recUs < occUs) ||
          (matchedDutyAlertAnchor !== null &&
            (recUs < matchedDutyAlertAnchor.recUs ||
              (matchedDutyAlertAnchor.receiptRecUs !== null &&
                recUs < matchedDutyAlertAnchor.receiptRecUs) ||
              (srvRecvUs !== null &&
                (occUs < srvRecvUs || recUs < srvRecvUs)) ||
              (sosTimeline?.ingestedUs != null &&
                (occUs < sosTimeline.ingestedUs ||
                  recUs < sosTimeline.ingestedUs)) ||
              (fleetConfirmedUs !== null &&
                (occUs < fleetConfirmedUs || recUs < fleetConfirmedUs)) ||
              (eventUpdatedAtUs !== null && recUs > eventUpdatedAtUs) ||
              (sosTimeline?.settledUs != null &&
                recUs > sosTimeline.settledUs) ||
              (ackAtUs !== null && recUs > ackAtUs) ||
              (sosTimeline?.ackedUs != null && recUs > sosTimeline.ackedUs)))
        ) {
          return "sos_timeline_timestamp_invalid";
        }
        if (metaTsUs !== null && metaTsUs < recUs) {
          return "invalid_api_meta_timestamp";
        }
        if (evType === "duty_alert_dispatched") {
          dutyAlertDispatchedCount += 1;
          if (dutyAlertDispatchedCount > 1) {
            return "sos_duplicate_duty_alert_dispatched";
          }
        }
        if (isOpsAlertRenderedEvent) {
          opsAlertRenderedCount += 1;
          if (opsAlertRenderedCount > 1) {
            return "sos_duplicate_ops_alert_rendered";
          }
          if (hasActorTypeField && normActorTypeVal !== "ops") {
            return "sos_ops_alert_rendered_invalid";
          }
          if (
            (srvRecvUs !== null && (occUs < srvRecvUs || recUs < srvRecvUs)) ||
            (sosTimeline?.ingestedUs != null &&
              (occUs < sosTimeline.ingestedUs ||
                recUs < sosTimeline.ingestedUs)) ||
            (fleetConfirmedUs !== null &&
              (occUs < fleetConfirmedUs || recUs < fleetConfirmedUs))
          ) {
            return "sos_timeline_timestamp_invalid";
          }
          if (nestedPayload !== null) {
            const hasCamelFleet =
              "fleetReportConfirmedAt" in nestedPayload &&
              nestedPayload.fleetReportConfirmedAt !== undefined;
            const hasSnakeFleet =
              "fleet_report_confirmed_at" in nestedPayload &&
              nestedPayload.fleet_report_confirmed_at !== undefined;
            let plFleetUs: bigint | null = null;
            if (hasCamelFleet || hasSnakeFleet) {
              if (
                hasCamelFleet &&
                hasSnakeFleet &&
                nestedPayload.fleetReportConfirmedAt !==
                  nestedPayload.fleet_report_confirmed_at
              ) {
                return "sos_ops_alert_rendered_invalid";
              }
              plFleetUs = parseUtcTimestampUs(
                nestedPayload.fleetReportConfirmedAt ??
                  nestedPayload.fleet_report_confirmed_at,
              );
              if (
                plFleetUs === null ||
                !isTimestampInWindows(
                  plFleetUs,
                  utcStartUs,
                  utcEndUs,
                  devWindowStartUs,
                  devWindowEndUs,
                ) ||
                (origTrigUs !== null && plFleetUs < origTrigUs) ||
                (srvRecvUs !== null && plFleetUs < srvRecvUs) ||
                (sosTimeline?.ingestedUs != null &&
                  plFleetUs < sosTimeline.ingestedUs) ||
                plFleetUs > occUs ||
                plFleetUs > recUs ||
                (metaTsUs !== null && plFleetUs > metaTsUs) ||
                (fleetConfirmedUs !== null && plFleetUs !== fleetConfirmedUs)
              ) {
                return "sos_ops_alert_rendered_invalid";
              }
            }

            const hasCamelRendered =
              "opsAlertRenderedAt" in nestedPayload &&
              nestedPayload.opsAlertRenderedAt !== undefined;
            const hasSnakeRendered =
              "ops_alert_rendered_at" in nestedPayload &&
              nestedPayload.ops_alert_rendered_at !== undefined;
            let plRenderedUs: bigint | null = null;
            if (hasCamelRendered || hasSnakeRendered) {
              if (
                hasCamelRendered &&
                hasSnakeRendered &&
                nestedPayload.opsAlertRenderedAt !==
                  nestedPayload.ops_alert_rendered_at
              ) {
                return "sos_ops_alert_rendered_invalid";
              }
              plRenderedUs = parseUtcTimestampUs(
                nestedPayload.opsAlertRenderedAt ??
                  nestedPayload.ops_alert_rendered_at,
              );
              if (
                plRenderedUs === null ||
                !isTimestampInWindows(
                  plRenderedUs,
                  utcStartUs,
                  utcEndUs,
                  devWindowStartUs,
                  devWindowEndUs,
                ) ||
                plRenderedUs !== occUs ||
                (metaTsUs !== null && plRenderedUs > metaTsUs)
              ) {
                return "sos_ops_alert_rendered_invalid";
              }
            }

            const hasCamelReceiptRec =
              "opsAlertReceiptRecordedAt" in nestedPayload &&
              nestedPayload.opsAlertReceiptRecordedAt !== undefined;
            const hasSnakeReceiptRec =
              "ops_alert_receipt_recorded_at" in nestedPayload &&
              nestedPayload.ops_alert_receipt_recorded_at !== undefined;
            let plReceiptRecUs: bigint | null = null;
            if (hasCamelReceiptRec || hasSnakeReceiptRec) {
              if (
                hasCamelReceiptRec &&
                hasSnakeReceiptRec &&
                nestedPayload.opsAlertReceiptRecordedAt !==
                  nestedPayload.ops_alert_receipt_recorded_at
              ) {
                return "sos_ops_alert_rendered_invalid";
              }
              plReceiptRecUs = parseUtcTimestampUs(
                nestedPayload.opsAlertReceiptRecordedAt ??
                  nestedPayload.ops_alert_receipt_recorded_at,
              );
              const effFleetUs = plFleetUs ?? fleetConfirmedUs;
              if (
                plReceiptRecUs === null ||
                !isTimestampInWindows(
                  plReceiptRecUs,
                  utcStartUs,
                  utcEndUs,
                  devWindowStartUs,
                  devWindowEndUs,
                ) ||
                (origTrigUs !== null && plReceiptRecUs < origTrigUs) ||
                (srvRecvUs !== null && plReceiptRecUs < srvRecvUs) ||
                (sosTimeline?.ingestedUs != null &&
                  plReceiptRecUs < sosTimeline.ingestedUs) ||
                (effFleetUs !== null && plReceiptRecUs < effFleetUs) ||
                plReceiptRecUs > recUs ||
                (plRenderedUs !== null &&
                  plRenderedUs >
                    plReceiptRecUs + OPS_RENDER_RECEIPT_FUTURE_TOLERANCE_US) ||
                (metaTsUs !== null && plReceiptRecUs > metaTsUs)
              ) {
                return "sos_ops_alert_rendered_invalid";
              }
            }

            const hasCamelLatency =
              "alertToOpsLatencyMs" in nestedPayload &&
              nestedPayload.alertToOpsLatencyMs !== undefined;
            const hasSnakeLatency =
              "alert_to_ops_latency_ms" in nestedPayload &&
              nestedPayload.alert_to_ops_latency_ms !== undefined;
            let hasValidLatency = false;
            if (hasCamelLatency || hasSnakeLatency) {
              if (
                hasCamelLatency &&
                hasSnakeLatency &&
                nestedPayload.alertToOpsLatencyMs !==
                  nestedPayload.alert_to_ops_latency_ms
              ) {
                return "sos_ops_alert_rendered_invalid";
              }
              const rawLatency = hasCamelLatency
                ? nestedPayload.alertToOpsLatencyMs
                : nestedPayload.alert_to_ops_latency_ms;
              if (
                typeof rawLatency !== "number" ||
                !Number.isFinite(rawLatency) ||
                !Number.isInteger(rawLatency) ||
                rawLatency < 0
              ) {
                return "sos_ops_alert_rendered_invalid";
              }
              const effFleetUs = plFleetUs ?? fleetConfirmedUs;
              if (
                effFleetUs !== null &&
                BigInt(rawLatency) !== occUs / 1000n - effFleetUs / 1000n
              ) {
                return "sos_ops_alert_rendered_invalid";
              }
              hasValidLatency = true;
            }

            if (
              hasOfficialSosEventMetadata &&
              field === "observed_server_or_recipient" &&
              (plFleetUs === null ||
                plRenderedUs === null ||
                plReceiptRecUs === null ||
                !hasValidLatency)
            ) {
              return "sos_ops_alert_rendered_invalid";
            }
          }
        }
        if (isIndependentAttachmentEvent) {
          if (nestedPayload === null) {
            return "sos_timeline_attachment_id_missing";
          }
          if (
            "attachmentId" in nestedPayload &&
            "attachment_id" in nestedPayload &&
            nestedPayload.attachmentId !== nestedPayload.attachment_id
          ) {
            return "invalid_sos_timeline";
          }
          const rawAttId =
            nestedPayload.attachmentId ?? nestedPayload.attachment_id;
          if (
            !isValidReferenceId(rawAttId, { allowSyntheticTaskPrefix: true })
          ) {
            return "sos_timeline_attachment_id_missing";
          }
          const normAttId = normalizeUuidRefForComparison(rawAttId.trim());
          if (evType === "attachment_uploaded") {
            if (hasActorTypeField && normActorTypeVal !== "driver") {
              return "sos_timeline_attachment_driver_mismatch";
            }
            const rawUploadActorId = entry.actorId ?? entry.actor_id;
            if (
              !isValidReferenceId(rawUploadActorId, {
                allowSyntheticTaskPrefix: true,
              })
            ) {
              return "sos_timeline_attachment_driver_mismatch";
            }
            if (
              sosDriverIds.length > 0 &&
              !isDriverIdentityMatching(rawUploadActorId, sosDriverIds[0]!)
            ) {
              return "sos_timeline_attachment_driver_mismatch";
            }
            if (attachmentUploadedAtById.has(normAttId)) {
              return "sos_timeline_duplicate_attachment_upload";
            }
            attachmentUploadedAtById.set(normAttId, occUs);
          } else {
            if (hasActorTypeField && normActorTypeVal !== "system") {
              return "invalid_sos_timeline";
            }
            if (
              "scanStatus" in nestedPayload &&
              "scan_status" in nestedPayload &&
              nestedPayload.scanStatus !== nestedPayload.scan_status
            ) {
              return "sos_timeline_attachment_scan_invalid";
            }
            const hasScanStatus =
              ("scanStatus" in nestedPayload &&
                nestedPayload.scanStatus !== undefined) ||
              ("scan_status" in nestedPayload &&
                nestedPayload.scan_status !== undefined);
            if (!hasScanStatus) {
              return "sos_timeline_attachment_scan_invalid";
            }
            const rawScanStatus =
              nestedPayload.scanStatus ?? nestedPayload.scan_status;
            if (typeof rawScanStatus !== "string") {
              return "sos_timeline_attachment_scan_invalid";
            }
            const normScanStatus = rawScanStatus.trim().toLowerCase();
            if (
              normScanStatus !== "clean" &&
              normScanStatus !== "infected" &&
              normScanStatus !== "error" &&
              normScanStatus !== "unavailable"
            ) {
              return "sos_timeline_attachment_scan_invalid";
            }
            if (
              "failClosed" in nestedPayload &&
              "fail_closed" in nestedPayload &&
              nestedPayload.failClosed !== nestedPayload.fail_closed
            ) {
              return "sos_timeline_attachment_scan_invalid";
            }
            const hasFailClosed =
              ("failClosed" in nestedPayload &&
                nestedPayload.failClosed !== undefined) ||
              ("fail_closed" in nestedPayload &&
                nestedPayload.fail_closed !== undefined);
            if (!hasFailClosed) {
              return "sos_timeline_attachment_scan_invalid";
            }
            const rawFailClosed =
              "failClosed" in nestedPayload &&
              nestedPayload.failClosed !== undefined
                ? nestedPayload.failClosed
                : nestedPayload.fail_closed;
            if (
              typeof rawFailClosed !== "boolean" ||
              rawFailClosed !== (normScanStatus !== "clean")
            ) {
              return "sos_timeline_attachment_scan_invalid";
            }
            if (
              "scanAttemptCount" in nestedPayload &&
              "scan_attempt_count" in nestedPayload &&
              nestedPayload.scanAttemptCount !==
                nestedPayload.scan_attempt_count
            ) {
              return "sos_timeline_attachment_scan_invalid";
            }
            const hasScanAttemptCount =
              ("scanAttemptCount" in nestedPayload &&
                nestedPayload.scanAttemptCount !== undefined) ||
              ("scan_attempt_count" in nestedPayload &&
                nestedPayload.scan_attempt_count !== undefined);
            if (!hasScanAttemptCount) {
              return "sos_timeline_attachment_scan_invalid";
            }
            const rawAttemptCount =
              "scanAttemptCount" in nestedPayload &&
              nestedPayload.scanAttemptCount !== undefined
                ? nestedPayload.scanAttemptCount
                : nestedPayload.scan_attempt_count;
            if (
              typeof rawAttemptCount !== "number" ||
              !Number.isFinite(rawAttemptCount) ||
              !Number.isInteger(rawAttemptCount) ||
              rawAttemptCount < 0
            ) {
              return "sos_timeline_attachment_scan_invalid";
            }
            if (
              (normScanStatus === "clean" ||
                normScanStatus === "infected" ||
                normScanStatus === "error") &&
              rawAttemptCount < 1
            ) {
              return "sos_timeline_attachment_scan_invalid";
            }
            attachmentScanEvents.push({
              attachmentId: normAttId,
              occUs,
              recUs,
              scanStatus: normScanStatus,
              scanAttemptCount: rawAttemptCount,
              orderIndex: attachmentScanEvents.length,
            });
          }
        }
        const tlContainers: Record<string, unknown>[] = nestedPayload
          ? [entry, nestedPayload]
          : [entry];
        for (const tc of tlContainers) {
          const tlMetaMismatch = findScenarioBindingMetadataMismatch(
            tc,
            expectedBindingMeta,
          );
          if (tlMetaMismatch !== null) {
            return `mismatched_metadata_${tlMetaMismatch}`;
          }
          const tlFlagIssue =
            inspectNegativeOrNonPhysicalObjectFlags(tc, {
              checkStatus: false,
              checkOutcome: false,
            }) ?? inspectNegativeScenarioDetailFlags(tc);
          if (tlFlagIssue !== null) {
            return tlFlagIssue;
          }
          for (const offlineKey of [
            "offlineAtTrigger",
            "offline_at_trigger",
          ] as const) {
            if (offlineKey in tc && tc[offlineKey] !== undefined) {
              if (tc[offlineKey] !== true) {
                return "sos_not_offline_at_trigger";
              }
            }
          }
          const hasCamelInc = "incidentId" in tc && tc.incidentId !== undefined;
          const hasSnakeInc =
            "incident_id" in tc && tc.incident_id !== undefined;
          if (hasCamelInc || hasSnakeInc) {
            if (
              hasCamelInc &&
              hasSnakeInc &&
              tc.incidentId !== tc.incident_id
            ) {
              return "sos_incident_id_mismatch";
            }
            const rawInc = hasCamelInc ? tc.incidentId : tc.incident_id;
            if (
              !isValidReferenceId(rawInc, { allowSyntheticTaskPrefix: true })
            ) {
              return "sos_incident_id_mismatch";
            }
            const trimmedInc = rawInc.trim();
            if (
              hasNullIncidentId ||
              (canonicalIncidentId !== null &&
                trimmedInc !== canonicalIncidentId)
            ) {
              return "sos_incident_id_mismatch";
            }
            canonicalIncidentId = trimmedInc;
          }
          const hasCamelEvNo = "eventNo" in tc && tc.eventNo !== undefined;
          const hasSnakeEvNo = "event_no" in tc && tc.event_no !== undefined;
          if (hasCamelEvNo || hasSnakeEvNo) {
            if (hasCamelEvNo && hasSnakeEvNo && tc.eventNo !== tc.event_no) {
              return "sos_event_no_mismatch";
            }
            const rawEvNo = hasCamelEvNo ? tc.eventNo : tc.event_no;
            if (
              !isValidReferenceId(rawEvNo, { allowSyntheticTaskPrefix: true })
            ) {
              return "sos_event_no_mismatch";
            }
            const trimmedEvNo = rawEvNo.trim();
            if (canonicalEventNo !== null && trimmedEvNo !== canonicalEventNo) {
              return "sos_event_no_mismatch";
            }
            canonicalEventNo = trimmedEvNo;
          }
        }
        if (evType === "incident_created") {
          if (
            hasOfficialSosEventMetadata &&
            field === "observed_server_or_recipient"
          ) {
            const icInc =
              nestedPayload?.incidentId ?? nestedPayload?.incident_id;
            const icEvNo = nestedPayload?.eventNo ?? nestedPayload?.event_no;
            if (
              !isValidReferenceId(icInc, { allowSyntheticTaskPrefix: true }) ||
              (canonicalIncidentId !== null &&
                icInc.trim() !== canonicalIncidentId)
            ) {
              return "sos_incident_id_mismatch";
            }
            if (
              !isValidReferenceId(icEvNo, { allowSyntheticTaskPrefix: true }) ||
              (canonicalEventNo !== null && icEvNo.trim() !== canonicalEventNo)
            ) {
              return "sos_event_no_mismatch";
            }
          }
          if (
            (srvRecvUs !== null && occUs < srvRecvUs) ||
            (sosTimeline?.ingestedUs != null &&
              occUs < sosTimeline.ingestedUs) ||
            (srvRecvUs !== null && recUs < srvRecvUs) ||
            (sosTimeline?.ingestedUs != null &&
              recUs < sosTimeline.ingestedUs) ||
            (sosTimeline?.settledUs != null && occUs > sosTimeline.settledUs) ||
            (ackAtUs !== null && occUs > ackAtUs) ||
            (sosTimeline?.ackedUs != null && occUs > sosTimeline.ackedUs)
          ) {
            return "sos_timeline_timestamp_invalid";
          }
          if ("actorType" in entry || "actor_type" in entry) {
            const rawActorType = entry.actorType ?? entry.actor_type;
            const normActorType =
              typeof rawActorType === "string"
                ? rawActorType.trim().toLowerCase()
                : "";
            if (normActorType !== "system") {
              return "sos_timeline_incident_created_mismatch";
            }
          }
        }
        if (evType === "duty_acknowledged") {
          dutyAckTimelineCount += 1;
          if (dutyAckTimelineCount > 1) {
            return "sos_duplicate_duty_acknowledgement_timeline";
          }
          if (
            (srvRecvUs !== null && occUs < srvRecvUs) ||
            (sosTimeline?.ingestedUs != null &&
              occUs < sosTimeline.ingestedUs) ||
            (sosTimeline?.settledUs != null && occUs > sosTimeline.settledUs)
          ) {
            return "sos_timeline_timestamp_invalid";
          }
          if (ackAtUs !== null && occUs !== ackAtUs) {
            return "sos_timeline_ack_mismatch";
          }
          if (sosTimeline?.ackedUs != null && occUs !== sosTimeline.ackedUs) {
            return "sos_timeline_ack_mismatch";
          }
          if (
            "actorType" in entry &&
            "actor_type" in entry &&
            entry.actorType !== entry.actor_type
          ) {
            return "sos_timeline_ack_mismatch";
          }
          const rawActorType = entry.actorType ?? entry.actor_type;
          const normActorType =
            typeof rawActorType === "string"
              ? rawActorType.trim().toLowerCase()
              : "";
          if (
            rawActorType !== undefined ||
            (field === "observed_server_or_recipient" && looksLikeTimelineEntry)
          ) {
            if (normActorType !== "ops") {
              return "sos_timeline_ack_mismatch";
            }
          }
          const rawActorId = entry.actorId ?? entry.actor_id;
          if (!isValidReferenceId(rawActorId)) {
            return "sos_timeline_ack_mismatch";
          }
          if (ackByRef !== null && rawActorId.trim() !== ackByRef) {
            return "sos_timeline_ack_mismatch";
          }
          const payloadAckBy =
            nestedPayload?.acknowledgedByActorId ??
            nestedPayload?.acknowledged_by_actor_id;
          if (
            ackByRef !== null &&
            typeof payloadAckBy === "string" &&
            payloadAckBy.trim() !== "" &&
            payloadAckBy.trim() !== ackByRef
          ) {
            return "sos_timeline_ack_mismatch";
          }
        }
        if (
          evType === "closed" ||
          evType === "resolved" ||
          evType === "investigation_started"
        ) {
          if (
            (srvRecvUs !== null && (occUs < srvRecvUs || recUs < srvRecvUs)) ||
            (sosTimeline?.ingestedUs != null &&
              (occUs < sosTimeline.ingestedUs ||
                recUs < sosTimeline.ingestedUs)) ||
            (createdAtUs !== null &&
              (occUs < createdAtUs || recUs < createdAtUs)) ||
            (fleetConfirmedUs !== null &&
              (occUs < fleetConfirmedUs || recUs < fleetConfirmedUs)) ||
            (sosTimeline?.settledUs != null && occUs > sosTimeline.settledUs)
          ) {
            return "sos_timeline_timestamp_invalid";
          }
          if (evType === "closed" || evType === "resolved") {
            if (
              (ackAtUs !== null && (occUs < ackAtUs || recUs < ackAtUs)) ||
              (sosTimeline?.ackedUs != null &&
                (occUs < sosTimeline.ackedUs || recUs < sosTimeline.ackedUs))
            ) {
              return "sos_timeline_timestamp_invalid";
            }
            if (
              nestedPayload &&
              ("incidentStatus" in nestedPayload ||
                "incident_status" in nestedPayload)
            ) {
              if (
                "incidentStatus" in nestedPayload &&
                "incident_status" in nestedPayload &&
                nestedPayload.incidentStatus !== nestedPayload.incident_status
              ) {
                return "sos_timeline_settlement_mismatch";
              }
              const rawIncStatus =
                nestedPayload.incidentStatus ?? nestedPayload.incident_status;
              const normIncStatus =
                typeof rawIncStatus === "string"
                  ? rawIncStatus.trim().toLowerCase()
                  : "";
              if (
                (evType === "closed" && normIncStatus !== "closed") ||
                (evType === "resolved" &&
                  normIncStatus !== "resolved" &&
                  normIncStatus !== "closed")
              ) {
                return "sos_timeline_settlement_mismatch";
              }
            }
          }
          if ("actorType" in entry || "actor_type" in entry) {
            if (
              "actorType" in entry &&
              "actor_type" in entry &&
              entry.actorType !== entry.actor_type
            ) {
              return "sos_timeline_settlement_mismatch";
            }
            const rawActorType = entry.actorType ?? entry.actor_type;
            const normActorType =
              typeof rawActorType === "string"
                ? rawActorType.trim().toLowerCase()
                : "";
            if (normActorType !== "system" && normActorType !== "ops") {
              return "sos_timeline_settlement_mismatch";
            }
          }
        }
        if (isSosLifecycleStage(evType)) {
          if (seenLifecycleStages.has(evType)) {
            return "sos_duplicate_lifecycle_timeline_event";
          }
          seenLifecycleStages.set(evType, { occUs, recUs });
        }
      }
      if (
        field === "observed_server_or_recipient" &&
        dutyAckTimelineCount === 0
      ) {
        return "sos_timeline_missing_duty_acknowledged";
      }
      if (
        field === "observed_server_or_recipient" &&
        hasOfficialSosEventMetadata &&
        !seenLifecycleStages.has("incident_created")
      ) {
        return "sos_timeline_incomplete";
      }
      if (
        field === "observed_server_or_recipient" &&
        isRecord(payload.event) &&
        resolvedSosStatus === "closed" &&
        (!seenLifecycleStages.has("closed") ||
          (hasOfficialSosEventMetadata &&
            (!seenLifecycleStages.has("investigation_started") ||
              !seenLifecycleStages.has("resolved"))))
      ) {
        return "sos_timeline_terminal_status_mismatch";
      }
      if (
        field === "observed_server_or_recipient" &&
        isRecord(payload.event) &&
        resolvedSosStatus === "resolved" &&
        (!seenLifecycleStages.has("resolved") ||
          seenLifecycleStages.has("closed") ||
          (hasOfficialSosEventMetadata &&
            !seenLifecycleStages.has("investigation_started")))
      ) {
        return "sos_timeline_terminal_status_mismatch";
      }
      const scanEventsByAttId = new Map<string, typeof attachmentScanEvents>();
      for (const scanEv of attachmentScanEvents) {
        const uploadedAtUs = attachmentUploadedAtById.get(scanEv.attachmentId);
        if (uploadedAtUs === undefined) {
          return "sos_timeline_attachment_scan_without_upload";
        }
        if (scanEv.occUs < uploadedAtUs) {
          return "sos_timeline_timestamp_invalid";
        }
        let group = scanEventsByAttId.get(scanEv.attachmentId);
        if (!group) {
          group = [];
          scanEventsByAttId.set(scanEv.attachmentId, group);
        }
        group.push(scanEv);
      }
      for (const group of scanEventsByAttId.values()) {
        group.sort((a, b) => {
          if (a.occUs !== b.occUs) {
            return a.occUs < b.occUs ? -1 : 1;
          }
          if (a.recUs !== b.recUs) {
            return a.recUs < b.recUs ? -1 : 1;
          }
          return a.orderIndex - b.orderIndex;
        });
        const firstScan = group[0]!;
        if (firstScan.scanStatus === "unavailable") {
          if (firstScan.scanAttemptCount !== 0) {
            return "sos_timeline_attachment_scan_invalid";
          }
        } else if (firstScan.scanAttemptCount !== 1) {
          return "sos_timeline_attachment_scan_invalid";
        }
        for (let i = 1; i < group.length; i += 1) {
          const prev = group[i - 1]!;
          const curr = group[i]!;
          if (prev.scanStatus === "clean" || prev.scanStatus === "infected") {
            return "sos_timeline_attachment_scan_invalid";
          }
          if (curr.scanStatus === "unavailable") {
            if (curr.scanAttemptCount !== prev.scanAttemptCount) {
              return "sos_timeline_attachment_scan_invalid";
            }
          } else if (curr.scanAttemptCount !== prev.scanAttemptCount + 1) {
            return "sos_timeline_attachment_scan_invalid";
          }
        }
      }
      let prevOccUs: bigint | null = null;
      let prevRecUs: bigint | null = null;
      for (const stage of SOS_LIFECYCLE_STAGES) {
        const stageTimes = seenLifecycleStages.get(stage);
        if (!stageTimes) {
          continue;
        }
        if (
          (prevOccUs !== null && stageTimes.occUs < prevOccUs) ||
          (prevRecUs !== null && stageTimes.recUs < prevRecUs)
        ) {
          return "sos_timeline_progression_invalid";
        }
        prevOccUs = stageTimes.occUs;
        prevRecUs = stageTimes.recUs;
      }
    }
    if (embeddedDetailVal) {
      const embEmittedUs = parseUtcTimestampUs(
        embeddedDetailVal.emitted_at_utc,
      );
      const embIngestedUs = parseUtcTimestampUs(
        embeddedDetailVal.server_ingested_at_utc,
      );
      const embAckedUs = parseUtcTimestampUs(
        embeddedDetailVal.recipient_acked_at_utc,
      );
      const embSettledUs = parseUtcTimestampUs(
        embeddedDetailVal.recipient_settled_at_utc,
      );
      if (
        origTrigUs !== null &&
        embEmittedUs !== null &&
        embEmittedUs !== origTrigUs
      ) {
        return "conflicting_embedded_sos_detail";
      }
      if (
        srvRecvUs !== null &&
        embIngestedUs !== null &&
        embIngestedUs !== srvRecvUs
      ) {
        return "conflicting_embedded_sos_detail";
      }
      const outerAckTimes: bigint[] = [];
      if (ackAtUs !== null) {
        outerAckTimes.push(ackAtUs);
      }
      for (const ackHolder of [
        ...(isRecord(payload.event) ? [payload.event] : []),
        payload,
      ]) {
        const rawAck =
          ackHolder.dutyAcknowledgement ?? ackHolder.duty_acknowledgement;
        if (isRecord(rawAck)) {
          const parsedAck = parseUtcTimestampUs(
            rawAck.acknowledgedAt ??
              rawAck.acknowledged_at ??
              rawAck.acknowledged_at_utc,
          );
          if (parsedAck !== null) {
            outerAckTimes.push(parsedAck);
          }
        }
      }
      const outerStatusRaw = isRecord(payload.event)
        ? payload.event.status
        : payload.status;
      const outerStatusNorm =
        typeof outerStatusRaw === "string"
          ? outerStatusRaw.trim().toLowerCase()
          : "";
      const investigationOccUsList: bigint[] = [];
      const resolvedOccUsList: bigint[] = [];
      const closedOccUsList: bigint[] = [];
      if (Array.isArray(payload.timeline)) {
        for (const entry of payload.timeline) {
          if (!isRecord(entry)) {
            continue;
          }
          const rawEvType = entry.eventType ?? entry.event_type;
          const evType =
            typeof rawEvType === "string" ? rawEvType.trim().toLowerCase() : "";
          const occUs = parseUtcTimestampUs(
            entry.occurredAt ?? entry.occurred_at,
          );
          if (occUs === null) {
            continue;
          }
          if (evType === "duty_acknowledged") {
            outerAckTimes.push(occUs);
          } else if (evType === "investigation_started") {
            investigationOccUsList.push(occUs);
          } else if (evType === "resolved") {
            resolvedOccUsList.push(occUs);
          } else if (evType === "closed") {
            closedOccUsList.push(occUs);
          }
        }
      }
      const isClosedTerminal =
        outerStatusNorm === "closed" || closedOccUsList.length > 0;
      if (embSettledUs !== null) {
        for (const invUs of investigationOccUsList) {
          if (invUs > embSettledUs) {
            return "conflicting_embedded_sos_detail";
          }
        }
        if (isClosedTerminal) {
          for (const closedUs of closedOccUsList) {
            if (closedUs !== embSettledUs) {
              return "conflicting_embedded_sos_detail";
            }
          }
          for (const resUs of resolvedOccUsList) {
            if (
              resUs > embSettledUs ||
              closedOccUsList.some((closedUs) => resUs > closedUs)
            ) {
              return "conflicting_embedded_sos_detail";
            }
          }
        } else {
          for (const resUs of resolvedOccUsList) {
            if (resUs !== embSettledUs) {
              return "conflicting_embedded_sos_detail";
            }
          }
        }
      }
      if (
        embAckedUs !== null &&
        outerAckTimes.some((ts) => ts !== embAckedUs)
      ) {
        return "conflicting_embedded_sos_detail";
      }
      if (
        (outerStatusNorm === "closed" || outerStatusNorm === "resolved") &&
        eventUpdatedAtUs !== null &&
        embSettledUs !== null &&
        eventUpdatedAtUs !== embSettledUs
      ) {
        return "conflicting_embedded_sos_detail";
      }
      for (const settleKey of [
        "settledAt",
        "settled_at",
        "closedAt",
        "closed_at",
      ] as const) {
        const rawSettle = sosObj[settleKey] ?? payload[settleKey];
        const parsedSettle = parseUtcTimestampUs(rawSettle);
        if (
          parsedSettle !== null &&
          embSettledUs !== null &&
          parsedSettle !== embSettledUs
        ) {
          return "conflicting_embedded_sos_detail";
        }
      }
    }
  } else if (scenario === "push_notification_delivery") {
    const pushIdKeys = [
      "pushEventId",
      "push_event_id",
      "eventId",
      "event_id",
    ] as const;
    if (pushIdKeys.some((k) => k in payload)) {
      const pushCandidates = [
        payload.pushEventId,
        payload.push_event_id,
        payload.eventId,
        payload.event_id,
      ].filter((v): v is string => typeof v === "string" && v.trim() !== "");
      if (
        pushCandidates.length === 0 ||
        pushCandidates.some((v) => v.trim() !== expectedTaskRef)
      ) {
        return "push_event_id_mismatch";
      }
    }
    if (
      ("driverId" in payload && payload.driverId !== undefined) ||
      ("driver_id" in payload && payload.driver_id !== undefined)
    ) {
      if (
        "driverId" in payload &&
        "driver_id" in payload &&
        payload.driverId !== payload.driver_id
      ) {
        return "driver_id_mismatch";
      }
      const rawDrv = payload.driverId ?? payload.driver_id;
      if (!isValidReferenceId(rawDrv, { allowSyntheticTaskPrefix: true })) {
        return "invalid_driver_id";
      }
    }
    if (
      ("deviceId" in payload && payload.deviceId !== undefined) ||
      ("device_id" in payload && payload.device_id !== undefined)
    ) {
      if (
        "deviceId" in payload &&
        "device_id" in payload &&
        payload.deviceId !== payload.device_id
      ) {
        return "invalid_push_device_id";
      }
      const rawDev = payload.deviceId ?? payload.device_id;
      if (!isValidReferenceId(rawDev, { allowSyntheticTaskPrefix: true })) {
        return "invalid_push_device_id";
      }
    }
    const hasPushIdKeyPresent = pushIdKeys.some((k) => k in payload);
    if (
      hasPushIdKeyPresent &&
      (("bindingId" in payload && payload.bindingId !== undefined) ||
        ("binding_id" in payload && payload.binding_id !== undefined))
    ) {
      if (
        "bindingId" in payload &&
        "binding_id" in payload &&
        payload.bindingId !== payload.binding_id
      ) {
        return "invalid_push_binding_id";
      }
      const rawBind = payload.bindingId ?? payload.binding_id;
      if (!isValidReferenceId(rawBind, { allowSyntheticTaskPrefix: true })) {
        return "invalid_push_binding_id";
      }
    }
    const foreignPushKeys = [
      "task",
      "order",
      "taskId",
      "task_id",
      "orderId",
      "order_id",
      "acceptedAt",
      "accepted_at",
      "accepted_at_utc",
      "sosEventId",
      "sos_event_id",
      "bindingId",
      "binding_id",
      "revokedAt",
      "revoked_at",
      "permissions_detail",
      "permissionsDetail",
    ] as const;
    if (
      !hasPushIdKeyPresent &&
      foreignPushKeys.some((k) => k in payload && payload[k] !== undefined)
    ) {
      return "unrelated_or_incomplete_push_payload";
    }
    const isOuterPushReceipt = options?.isAttachmentServerReadback === true;
    const allowedPushStatusSet = isOuterPushReceipt
      ? new Set<string>([
          ...VALID_PUSH_READBACK_STATUSES,
          ...CLIENT_PUSH_RECEIPT_OBSERVED_STATUSES,
        ])
      : VALID_PUSH_DOMAIN_STATUSES;
    const hasPushId = pushIdKeys.some(
      (k) => typeof payload[k] === "string" && payload[k]!.trim() !== "",
    );
    const hasPushDetail = "push_detail" in payload || "pushDetail" in payload;
    const deliveredKeys = PUSH_DELIVERED_AT_KEYS;
    const presentDelivered = deliveredKeys.filter(
      (k) => k in payload && payload[k] !== undefined,
    );
    const receivedKeys = PUSH_RECEIVED_AT_KEYS;
    const presentReceived = receivedKeys.filter(
      (k) => k in payload && payload[k] !== undefined,
    );
    if (
      rawTopStatus !== undefined &&
      !allowedPushStatusSet.has(normalizedTopStatus)
    ) {
      return "invalid_push_status";
    }
    if (
      "deliveryStatus" in payload &&
      "delivery_status" in payload &&
      payload.deliveryStatus !== payload.delivery_status
    ) {
      return "invalid_push_status";
    }
    if (
      "pushStatus" in payload &&
      "push_status" in payload &&
      payload.pushStatus !== payload.push_status
    ) {
      return "invalid_push_status";
    }
    let hasValidDomainPushStatus = false;
    for (const dsKey of [
      "deliveryStatus",
      "delivery_status",
      "pushStatus",
      "push_status",
    ] as const) {
      if (dsKey in payload && payload[dsKey] !== undefined) {
        const rawDs = payload[dsKey];
        const normDs =
          typeof rawDs === "string" ? rawDs.trim().toLowerCase() : "";
        if (!normDs || !VALID_PUSH_DOMAIN_STATUSES.has(normDs)) {
          return "invalid_push_status";
        }
        hasValidDomainPushStatus = true;
      }
    }
    if (
      rawTopStatus !== undefined &&
      VALID_PUSH_DOMAIN_STATUSES.has(normalizedTopStatus)
    ) {
      hasValidDomainPushStatus = true;
    }
    if (presentDelivered.length > 0) {
      const rawDeliveredVals = presentDelivered.map((k) => payload[k]);
      if (new Set(rawDeliveredVals).size > 1) {
        return "invalid_push_delivered_at";
      }
      const deliveredAtUs = parseUtcTimestampUs(rawDeliveredVals[0]);
      if (
        deliveredAtUs === null ||
        !isTimestampInWindows(
          deliveredAtUs,
          utcStartUs,
          utcEndUs,
          devWindowStartUs,
          devWindowEndUs,
        ) ||
        (metaTsUs !== null && deliveredAtUs > metaTsUs) ||
        (ctx.pushDeliveredAtUs != null &&
          deliveredAtUs !== ctx.pushDeliveredAtUs)
      ) {
        return "invalid_push_delivered_at";
      }
    }
    if (presentReceived.length > 0) {
      const rawReceivedVals = presentReceived.map((k) => payload[k]);
      if (new Set(rawReceivedVals).size > 1) {
        return "invalid_push_received_at";
      }
      const receivedAtUs = parseUtcTimestampUs(rawReceivedVals[0]);
      if (
        receivedAtUs === null ||
        !isTimestampInWindows(
          receivedAtUs,
          utcStartUs,
          utcEndUs,
          devWindowStartUs,
          devWindowEndUs,
        ) ||
        (metaTsUs !== null && receivedAtUs > metaTsUs) ||
        (ctx.pushReceivedAtUs != null && receivedAtUs !== ctx.pushReceivedAtUs)
      ) {
        return "invalid_push_received_at";
      }
    }
    if (!isOuterPushReceipt && field === "observed_client" && !hasPushDetail) {
      const hasClientPushReceiptEvidence =
        CLIENT_PUSH_RECEIPT_OBSERVED_STATUSES.has(normalizedTopStatus) ||
        (typeof payload.deliveryStatus === "string" &&
          CLIENT_PUSH_RECEIPT_OBSERVED_STATUSES.has(
            payload.deliveryStatus.trim().toLowerCase(),
          )) ||
        (typeof payload.delivery_status === "string" &&
          CLIENT_PUSH_RECEIPT_OBSERVED_STATUSES.has(
            payload.delivery_status.trim().toLowerCase(),
          )) ||
        (typeof payload.pushStatus === "string" &&
          CLIENT_PUSH_RECEIPT_OBSERVED_STATUSES.has(
            payload.pushStatus.trim().toLowerCase(),
          )) ||
        (typeof payload.push_status === "string" &&
          CLIENT_PUSH_RECEIPT_OBSERVED_STATUSES.has(
            payload.push_status.trim().toLowerCase(),
          )) ||
        presentReceived.length > 0 ||
        payload.deviceReceiptObserved === true ||
        payload.device_receipt_observed === true;
      if (!hasClientPushReceiptEvidence) {
        return "push_device_receipt_not_observed";
      }
    }
    if (
      !isOuterPushReceipt &&
      !hasPushDetail &&
      !(
        hasPushId &&
        (hasValidDomainPushStatus ||
          presentDelivered.length > 0 ||
          presentReceived.length > 0 ||
          payload.deviceReceiptObserved === true ||
          payload.device_receipt_observed === true ||
          payload.serverEventCorrelated === true ||
          payload.server_event_correlated === true)
      )
    ) {
      return "unrelated_or_incomplete_push_payload";
    }
    if (
      field === "observed_server_or_recipient" &&
      ((ctx.pushDeliveredAtUs != null &&
        metaTsUs !== null &&
        metaTsUs < ctx.pushDeliveredAtUs) ||
        (ctx.pushReceivedAtUs != null &&
          metaTsUs !== null &&
          metaTsUs < ctx.pushReceivedAtUs))
    ) {
      return "invalid_api_meta_timestamp";
    }
    if (
      "deviceReceiptObserved" in payload &&
      "device_receipt_observed" in payload &&
      payload.deviceReceiptObserved !== payload.device_receipt_observed
    ) {
      return "push_device_receipt_not_observed";
    }
    if (
      ("deviceReceiptObserved" in payload &&
        payload.deviceReceiptObserved !== undefined &&
        payload.deviceReceiptObserved !== true) ||
      ("device_receipt_observed" in payload &&
        payload.device_receipt_observed !== undefined &&
        payload.device_receipt_observed !== true)
    ) {
      return "push_device_receipt_not_observed";
    }
    if (
      "serverEventCorrelated" in payload &&
      "server_event_correlated" in payload &&
      payload.serverEventCorrelated !== payload.server_event_correlated
    ) {
      return "push_server_event_not_correlated";
    }
    if (
      ("serverEventCorrelated" in payload &&
        payload.serverEventCorrelated !== undefined &&
        payload.serverEventCorrelated !== true) ||
      ("server_event_correlated" in payload &&
        payload.server_event_correlated !== undefined &&
        payload.server_event_correlated !== true)
    ) {
      return "push_server_event_not_correlated";
    }
  } else if (scenario === "post_test_cleanup") {
    const listCandidate =
      payload.bindings ??
      payload.deviceBindings ??
      payload.device_bindings ??
      payload.items;
    if (listCandidate !== undefined) {
      const outerNegErr = validateCleanupNegativeBooleans(payload);
      if (outerNegErr !== null) {
        return outerNegErr;
      }
      if (
        "driverId" in payload &&
        "driver_id" in payload &&
        payload.driverId !== payload.driver_id
      ) {
        return "invalid_cleanup_driver_id";
      }
      let outerDriverId: string | null = null;
      if ("driverId" in payload || "driver_id" in payload) {
        const rawDriverId = payload.driverId ?? payload.driver_id;
        if (
          !isValidReferenceId(rawDriverId, { allowSyntheticTaskPrefix: true })
        ) {
          return "invalid_cleanup_driver_id";
        }
        outerDriverId = String(rawDriverId).trim();
      }
      if ("updatedAt" in payload || "updated_at" in payload) {
        const rawUpdatedAt = payload.updatedAt ?? payload.updated_at;
        const updatedAtUs = parseUtcTimestampUs(rawUpdatedAt);
        if (
          updatedAtUs === null ||
          (metaTsUs !== null && updatedAtUs > metaTsUs) ||
          (devWindowStartUs !== null && updatedAtUs < devWindowStartUs) ||
          (devWindowEndUs !== null && updatedAtUs > devWindowEndUs) ||
          (utcEndUs !== null && updatedAtUs > utcEndUs)
        ) {
          return "invalid_cleanup_updated_at";
        }
      }
      for (const outerStatusKey of [
        "status",
        "bindingStatus",
        "binding_status",
        "sessionStatus",
        "session_status",
      ] as const) {
        const outerStatusRaw = payload[outerStatusKey];
        if (outerStatusRaw !== undefined) {
          const normOuter =
            typeof outerStatusRaw === "string"
              ? outerStatusRaw.trim().toLowerCase()
              : "";
          const allowedOuterCleanupStatuses =
            options?.isAttachmentServerReadback === true &&
            outerStatusKey === "status"
              ? CLEANUP_REVOKED_STATUSES
              : CLEANUP_DOMAIN_REVOKED_STATUSES;
          if (normOuter && CLEANUP_NON_REVOKED_STATUSES.has(normOuter)) {
            return "cleanup_binding_still_active";
          }
          if (
            field === "observed_server_or_recipient" &&
            (!normOuter || !allowedOuterCleanupStatuses.has(normOuter))
          ) {
            return "cleanup_session_not_revoked";
          }
        }
      }
      if (!Array.isArray(listCandidate) || listCandidate.length === 0) {
        return "invalid_cleanup_payload";
      }
      let hasRevokedInWindow = false;
      const seenBindingIds = new Set<string>();
      for (const item of listCandidate) {
        if (!isRecord(item)) {
          return "invalid_cleanup_payload";
        }
        const itemRes = validateCleanupCandidate(item, ctx, metaTsUs, {
          isListItem: true,
          outerDriverId,
          isAttachmentServerReadback:
            options?.isAttachmentServerReadback === true,
        });
        if (itemRes.error !== null) {
          return itemRes.error;
        }
        const rawBid = item.bindingId ?? item.binding_id;
        if (typeof rawBid === "string" && rawBid.trim() !== "") {
          const trimmedBid = rawBid.trim();
          if (seenBindingIds.has(trimmedBid)) {
            return "duplicate_cleanup_binding_id";
          }
          seenBindingIds.add(trimmedBid);
        }
        if (itemRes.revokedInWindow) {
          hasRevokedInWindow = true;
        }
      }
      if (field === "observed_server_or_recipient" && !hasRevokedInWindow) {
        return "cleanup_session_not_revoked";
      }
    } else {
      const singleNested =
        payload.binding ??
        payload.deviceBinding ??
        payload.device_binding ??
        payload.session;
      if (
        !options?.isAttachmentServerReadback &&
        singleNested === undefined &&
        !(
          "bindingId" in payload ||
          "binding_id" in payload ||
          "revokedAt" in payload ||
          "revoked_at" in payload ||
          "revoked_at_utc" in payload ||
          "sessionRevoked" in payload ||
          "session_revoked" in payload ||
          "loggedOut" in payload ||
          "logged_out" in payload ||
          "status" in payload ||
          "bindingStatus" in payload ||
          "binding_status" in payload ||
          "sessionStatus" in payload ||
          "session_status" in payload ||
          "cleanup_detail" in payload ||
          "cleanupDetail" in payload
        )
      ) {
        return "unrelated_or_incomplete_cleanup_payload";
      }
      const targets: Record<string, unknown>[] = [payload];
      if (singleNested !== undefined) {
        if (!isRecord(singleNested)) {
          return "invalid_cleanup_payload";
        }
        targets.push(singleNested);
      }
      for (const target of targets) {
        const res = validateCleanupCandidate(target, ctx, metaTsUs, {
          isListItem: false,
          isAttachmentServerReadback:
            options?.isAttachmentServerReadback === true,
        });
        if (res.error !== null) {
          return res.error;
        }
      }
    }
  } else if (scenario === "permissions_denied_and_regranted") {
    const foreignKeys = [
      "task",
      "order",
      "taskId",
      "task_id",
      "orderId",
      "order_id",
      "acceptedAt",
      "accepted_at",
      "accepted_at_utc",
      "sosEventId",
      "sos_event_id",
      "pushEventId",
      "push_event_id",
      "bindingId",
      "binding_id",
    ] as const;
    if (foreignKeys.some((k) => k in payload && payload[k] !== undefined)) {
      return "unrelated_or_incomplete_permissions_payload";
    }
    const explicitPermDetail =
      "permissions_detail" in payload &&
      payload.permissions_detail !== undefined
        ? payload.permissions_detail
        : undefined;
    const explicitPermDetailCamel =
      "permissionsDetail" in payload && payload.permissionsDetail !== undefined
        ? payload.permissionsDetail
        : undefined;
    const explicitPermissions =
      "permissions" in payload && payload.permissions !== undefined
        ? payload.permissions
        : undefined;
    const hasAnyTopLevelPerm = REQUIRED_PERMISSIONS.some(
      (perm) => perm in payload && payload[perm] !== undefined,
    );
    if (
      (explicitPermDetail !== undefined &&
        !isStrictPermissionMatrixValid(explicitPermDetail)) ||
      (explicitPermDetailCamel !== undefined &&
        !isStrictPermissionMatrixValid(explicitPermDetailCamel)) ||
      (explicitPermissions !== undefined &&
        !isStrictPermissionMatrixValid(explicitPermissions)) ||
      (hasAnyTopLevelPerm &&
        !REQUIRED_PERMISSIONS.every((perm) =>
          isStrictPermissionEntryValid(payload[perm]),
        ))
    ) {
      return "unrelated_or_incomplete_permissions_payload";
    }
    if (!options?.isAttachmentServerReadback) {
      if (
        explicitPermDetail === undefined &&
        explicitPermDetailCamel === undefined &&
        explicitPermissions === undefined &&
        !hasAnyTopLevelPerm
      ) {
        return "unrelated_or_incomplete_permissions_payload";
      }
    }
  }

  return null;
}

function isStrictPermissionEntryValid(entry: unknown): boolean {
  if (!isRecord(entry)) {
    return false;
  }
  if (
    inspectNegativeOrNonPhysicalObjectFlags(entry) !== null ||
    inspectNegativeScenarioDetailFlags(entry) !== null
  ) {
    return false;
  }
  const deniedVals = [entry.denied_observed, entry.deniedObserved].filter(
    (v) => v !== undefined,
  );
  const regrantedVals = [
    entry.regranted_observed,
    entry.regrantedObserved,
  ].filter((v) => v !== undefined);
  return (
    deniedVals.length > 0 &&
    deniedVals.every((v) => v === true) &&
    regrantedVals.length > 0 &&
    regrantedVals.every((v) => v === true)
  );
}

function isStrictPermissionMatrixValid(matrix: unknown): boolean {
  if (!isRecord(matrix)) {
    return false;
  }
  if (
    inspectNegativeOrNonPhysicalObjectFlags(matrix) !== null ||
    inspectNegativeScenarioDetailFlags(matrix) !== null
  ) {
    return false;
  }
  return REQUIRED_PERMISSIONS.every((perm) =>
    isStrictPermissionEntryValid(matrix[perm]),
  );
}

const AUTH_EMBEDDED_PAYLOAD_KEYS = [
  "session",
  "binding",
  "deviceBinding",
  "device_binding",
  "bindingId",
  "binding_id",
  "deviceId",
  "device_id",
  "driverId",
  "driver_id",
  "identity",
  "issuedAt",
  "issued_at",
  "tokenType",
  "token_type",
  "expiresIn",
  "expires_in",
  "refreshExpiresIn",
  "refresh_expires_in",
] as const;

const SOS_EMBEDDED_PAYLOAD_KEYS = [
  "event",
  "receipt",
  "timeline",
  "dutyAcknowledgement",
  "duty_acknowledgement",
  "wonAcknowledgement",
  "won_acknowledgement",
] as const;

const SAME_ORDER_EMBEDDED_PAYLOAD_KEYS = [
  "task",
  "order",
  "orderSummary",
  "order_summary",
  "taskId",
  "task_id",
  "orderId",
  "order_id",
  "driverId",
  "driver_id",
  "orderDomain",
  "order_domain",
  "sourcePlatform",
  "source_platform",
  "complianceGates",
  "compliance_gates",
  "taskStatus",
  "task_status",
  "orderStatus",
  "order_status",
  "localStatus",
  "local_status",
  "acceptedAt",
  "accepted_at",
  "completedAt",
  "completed_at",
  "proof",
  "photos",
  "proofRequirements",
  "proof_requirements",
  "driverActionState",
  "driver_action_state",
  "requiresReauth",
  "requires_reauth",
  "requiresManualFallback",
  "requires_manual_fallback",
  "forwardedStatus",
  "forwarded_status",
  "dispatchJobId",
  "dispatch_job_id",
  "assignmentId",
  "assignment_id",
  "vehicleId",
  "vehicle_id",
] as const;

const EMBEDDED_PAYLOAD_KEYS_BY_SCENARIO: Record<
  LifecycleScenarioName,
  readonly string[]
> = {
  permissions_denied_and_regranted: ["permissions"],
  auth_and_keyboard_input: AUTH_EMBEDDED_PAYLOAD_KEYS,
  order_accept_trip_navigation: SAME_ORDER_EMBEDDED_PAYLOAD_KEYS,
  proof_photo_capture_and_readback: SAME_ORDER_EMBEDDED_PAYLOAD_KEYS,
  foreground_background_lockscreen: SAME_ORDER_EMBEDDED_PAYLOAD_KEYS,
  weak_network_offline_recovery: SAME_ORDER_EMBEDDED_PAYLOAD_KEYS,
  process_kill_and_reopen: SAME_ORDER_EMBEDDED_PAYLOAD_KEYS,
  device_reboot_recovery: SAME_ORDER_EMBEDDED_PAYLOAD_KEYS,
  push_notification_delivery: [
    "pushDetail",
    "push_detail",
    "deliveryStatus",
    "delivery_status",
    "pushStatus",
    "push_status",
    ...PUSH_DELIVERED_AT_KEYS,
    ...PUSH_RECEIVED_AT_KEYS,
    "deviceReceiptObserved",
    "device_receipt_observed",
  ],
  offline_sos_recovery_and_settlement: SOS_EMBEDDED_PAYLOAD_KEYS,
  post_test_cleanup: [
    "bindings",
    "deviceBindings",
    "device_bindings",
    "binding",
    "deviceBinding",
    "device_binding",
    "session",
  ],
};

// Inspect every transport layer before dropping its metadata or unwrapping its entity.
// A readback nested under `sos`, `payload`, etc. is still a server response.
function validateStructuredEnvelopeLayers(
  root: Record<string, unknown>,
  ctx: StructuredObservationContext,
  maxDepth = 6,
  readbackAtUs: bigint | null = null,
): string | null {
  const expected = {
    platform: ctx.platform,
    deviceAlias: ctx.deviceAlias,
    scenario: ctx.scenario,
    sourceSha: ctx.sourceSha,
    observedRuntimeSha: ctx.observedRuntimeSha,
    os: ctx.os,
    buildReceiptRef: ctx.buildReceiptRef,
    syntheticTaskEventRef: ctx.expectedTaskRef,
    liveCandidateSha: ctx.liveCandidateSha,
    isolatedSosRecipientRef: ctx.isolatedSosRecipientRef,
  };
  const queue: Array<{
    obj: Record<string, unknown>;
    depth: number;
    ceilingUs: bigint | null;
    entityPayload: boolean;
  }> = [{ obj: root, depth: 0, ceilingUs: readbackAtUs, entityPayload: false }];
  const seen = new Set<Record<string, unknown>>();
  while (queue.length > 0) {
    const { obj, depth, ceilingUs, entityPayload } = queue.shift()!;
    if (seen.has(obj)) continue;
    seen.add(obj);
    if (findConflictingCanonicalAliasKey(obj) !== null)
      return "conflicting_alias_key";
    const mismatch = findScenarioBindingMetadataMismatch(obj, expected);
    if (mismatch !== null) return `mismatched_metadata_${mismatch}`;
    const flag =
      inspectNegativeOrNonPhysicalObjectFlags(obj) ??
      inspectNegativeScenarioDetailFlags(obj);
    if (flag !== null) return flag;
    if ("error" in obj && obj.error != null && obj.error !== false)
      return "api_error_envelope";
    if (hasErrorHttpStatusCode(obj)) return "api_error_status_code";
    if ("meta" in obj && obj.meta !== undefined && !isRecord(obj.meta))
      return "invalid_api_meta";
    let effectiveCeilingUs = ceilingUs;
    if (isRecord(obj.meta)) {
      const meta = obj.meta;
      if (
        ("request_id" in meta &&
          (typeof meta.request_id !== "string" ||
            meta.request_id.trim() === "")) ||
        ("requestId" in meta &&
          (typeof meta.requestId !== "string" || meta.requestId.trim() === ""))
      )
        return "invalid_api_meta_request_id";
      const metaMismatch = findScenarioBindingMetadataMismatch(meta, expected);
      if (metaMismatch !== null) return `mismatched_metadata_${metaMismatch}`;
      const metaFlag =
        inspectNegativeOrNonPhysicalObjectFlags(meta) ??
        inspectNegativeScenarioDetailFlags(meta);
      if (metaFlag !== null) return metaFlag;
      if ("timestamp" in meta) {
        const ts = parseUtcTimestampUs(meta.timestamp);
        if (
          ts === null ||
          !isTimestampInWindows(
            ts,
            ctx.utcStartUs,
            ctx.utcEndUs,
            ctx.devWindowStartUs,
            ctx.devWindowEndUs,
          )
        )
          return "invalid_api_meta_timestamp";
        if (ceilingUs !== null && ts > ceilingUs)
          return "readback_before_meta_timestamp";
        effectiveCeilingUs = ts;
      }
    }
    if (
      readbackAtUs !== null &&
      ctx.scenario === "offline_sos_recovery_and_settlement" &&
      ("receipt" in obj ||
        ("data" in obj && ("event" in obj || "timeline" in obj)))
    ) {
      // Submission receipts are valid without an event/timeline, but every
      // required field belongs to the receipt itself, not to its wrapper.
      const receiptIssue = inspectStructuredPayloadObject(
        Object.fromEntries(
          ["receipt", "event", "timeline"]
            .filter((key) => key in obj)
            .map((key) => [key, obj[key]]),
        ),
        ctx,
        effectiveCeilingUs,
        { isAttachmentServerReadback: true },
      );
      if (receiptIssue !== null) return receiptIssue;
    }
    if (entityPayload && !("data" in obj)) {
      // A complete SOS readback must satisfy settlement and timeline checks
      // even when wrapped more than once. An event alone is only a fragment.
      if (Object.keys(obj).length === 0) return "invalid_wrapped_payload";
      const bareIssue = inspectStructuredPayloadObject(
        obj,
        ctx,
        effectiveCeilingUs,
        { isAttachmentServerReadback: false },
      );
      if (bareIssue !== null) return bareIssue;
    }
    if (
      ctx.scenario === "offline_sos_recovery_and_settlement" &&
      entityPayload &&
      !("data" in obj) &&
      !("event" in obj) &&
      !("timeline" in obj) &&
      ("sosEventId" in obj || "sos_event_id" in obj)
    ) {
      // An isolated event does not need a second copy of the timeline, but
      // cannot claim an unacknowledged/submitted or future readback.
      const status = obj.status;
      if (
        status !== undefined &&
        (typeof status !== "string" ||
          !CANONICAL_SETTLED_DRIVER_SOS_EVENT_STATUS_SET.has(
            status.trim().toLowerCase(),
          ))
      )
        return "sos_not_settled";
      const ack = obj.dutyAcknowledgement ?? obj.duty_acknowledgement;
      if (
        isRecord(ack) &&
        (ack.acknowledged_at === null ||
          ack.acknowledgedAt === null ||
          ack.acknowledged_by_actor_id === null ||
          ack.acknowledgedByActorId === null)
      )
        return "sos_duty_ack_missing";
      for (const key of [
        "updatedAt",
        "updated_at",
        "createdAt",
        "created_at",
      ]) {
        if (key in obj && obj[key] != null) {
          const at = parseUtcTimestampUs(obj[key]);
          if (
            at === null ||
            (effectiveCeilingUs !== null && at > effectiveCeilingUs) ||
            !isTimestampInWindows(
              at,
              ctx.utcStartUs,
              ctx.utcEndUs,
              ctx.devWindowStartUs,
              ctx.devWindowEndUs,
            )
          )
            return "sos_event_invalid_timestamp";
        }
      }
    }
    if ("data" in obj) {
      const envelope = unwrapStructuredApiEnvelope(obj);
      if (!envelope.valid || envelope.envelopeError !== null)
        return envelope.envelopeError ?? "invalid_api_envelope";
      const payloadIssue = inspectStructuredPayloadObject(
        envelope.payload,
        ctx,
        effectiveCeilingUs,
        {
          responseMeta: obj.meta,
          isAttachmentServerReadback: false,
        },
      );
      if (payloadIssue !== null) return payloadIssue;
    }
    if (depth >= maxDepth) {
      if (
        Object.entries(obj).some(
          ([k, v]) =>
            isRecord(v) &&
            (k === "data" ||
              PURE_ENTITY_WRAPPER_KEYS.has(canonicalizeKeyForComparison(k))),
        )
      )
        return "nested_api_envelope_depth_exceeded";
      continue;
    }
    // Proof belongs to task; evaluate a paired task/order together, rather
    // than demanding that the order's requirement summary contain photos.
    if (
      ctx.scenario === "proof_photo_capture_and_readback" &&
      readbackAtUs !== null &&
      isRecord(obj.task) &&
      isRecord(obj.order) &&
      !("data" in obj)
    ) {
      const pairIssue = inspectStructuredPayloadObject(
        { task: obj.task, order: obj.order },
        ctx,
        effectiveCeilingUs,
        { isAttachmentServerReadback: false },
      );
      if (pairIssue !== null) return pairIssue;
    }
    for (const [k, v] of Object.entries(obj)) {
      const canonicalKey = canonicalizeKeyForComparison(k);
      const isEntityWrapper =
        canonicalKey !== "event" && PURE_ENTITY_WRAPPER_KEYS.has(canonicalKey);
      if (readbackAtUs !== null && isEntityWrapper && !isRecord(v))
        return "invalid_wrapped_payload";
      if (
        readbackAtUs !== null &&
        isEntityWrapper &&
        isRecord(v) &&
        Object.keys(v).length === 0
      )
        return "invalid_wrapped_payload";
      if (isRecord(v) && (k === "data" || isEntityWrapper)) {
        queue.push({
          obj: v,
          depth: depth + 1,
          ceilingUs: effectiveCeilingUs,
          // A nested SOS `event` fragment is not an entire SOS readback.
          // Other known aliases carry a complete bare entity when present
          // directly on the server receipt; envelope data is checked above.
          entityPayload:
            readbackAtUs !== null &&
            isEntityWrapper &&
            !(
              ctx.scenario === "proof_photo_capture_and_readback" &&
              canonicalKey === "order" &&
              isRecord(obj.task)
            ) &&
            (ctx.scenario !== "offline_sos_recovery_and_settlement" ||
              "event" in v ||
              "timeline" in v ||
              (("sosEventId" in v || "sos_event_id" in v) &&
                ("status" in v ||
                  "dutyAcknowledgement" in v ||
                  "duty_acknowledgement" in v ||
                  "updatedAt" in v ||
                  "updated_at" in v))),
        });
      }
    }
  }
  return null;
}

function validateEmbeddedScenarioContainer(
  container: Record<string, unknown>,
  ctx: StructuredObservationContext,
  embeddedKeys: readonly string[],
  options?: { isScenarioDetailContainer?: boolean; wrapperDepth?: number },
): string | null {
  const layerIssue = validateStructuredEnvelopeLayers(container, ctx);
  if (layerIssue !== null) return layerIssue;
  if (
    "error" in container &&
    container.error !== null &&
    container.error !== undefined &&
    container.error !== false
  ) {
    return "api_error_envelope";
  }
  if (hasErrorHttpStatusCode(container)) {
    return "api_error_status_code";
  }
  if (findConflictingCanonicalAliasKey(container) !== null) {
    return "conflicting_alias_key";
  }
  let metaTsUs: bigint | null = null;
  if (isRecord(container.meta)) {
    const metaFlagIssue = inspectNegativeOrNonPhysicalObjectFlags(
      container.meta,
    );
    if (metaFlagIssue !== null) {
      return metaFlagIssue;
    }
    const metaDetailFlagIssue = inspectNegativeScenarioDetailFlags(
      container.meta,
    );
    if (metaDetailFlagIssue !== null) {
      return metaDetailFlagIssue;
    }
    const metaMismatch = findScenarioBindingMetadataMismatch(container.meta, {
      platform: ctx.platform,
      deviceAlias: ctx.deviceAlias,
      scenario: ctx.scenario,
      sourceSha: ctx.sourceSha,
      observedRuntimeSha: ctx.observedRuntimeSha,
      os: ctx.os,
      buildReceiptRef: ctx.buildReceiptRef,
      syntheticTaskEventRef: ctx.expectedTaskRef,
      liveCandidateSha: ctx.liveCandidateSha,
      isolatedSosRecipientRef: ctx.isolatedSosRecipientRef,
    });
    if (metaMismatch !== null) {
      return `mismatched_metadata_${metaMismatch}`;
    }
    if ("timestamp" in container.meta) {
      metaTsUs = parseUtcTimestampUs(container.meta.timestamp);
      if (
        metaTsUs === null ||
        !isTimestampInWindows(
          metaTsUs,
          ctx.utcStartUs,
          ctx.utcEndUs,
          ctx.devWindowStartUs,
          ctx.devWindowEndUs,
        )
      ) {
        return "invalid_api_meta_timestamp";
      }
    }
  }
  if ("data" in container && container.data !== undefined) {
    const env = unwrapStructuredApiEnvelope(container);
    if (!env.valid || env.envelopeError !== null) {
      return env.envelopeError ?? "invalid_api_envelope";
    }
    const dataIssue = inspectStructuredPayloadObject(
      env.payload,
      ctx,
      metaTsUs,
      { isAttachmentServerReadback: false, responseMeta: container.meta },
    );
    if (dataIssue !== null) {
      return dataIssue;
    }
  }
  if (embeddedKeys.some((k) => k in container && container[k] !== undefined)) {
    const directIssue = inspectStructuredPayloadObject(
      container,
      ctx,
      metaTsUs,
      {
        isAttachmentServerReadback: true,
        isScenarioDetailContainer: options?.isScenarioDetailContainer === true,
      },
    );
    if (directIssue !== null) {
      return directIssue;
    }
  }
  const wrapperDepth = options?.wrapperDepth ?? 0;
  for (const [k, v] of Object.entries(container)) {
    if (
      v === undefined ||
      !NON_NATIVE_PURE_ENTITY_WRAPPER_KEYS.has(canonicalizeKeyForComparison(k))
    ) {
      continue;
    }
    if (!isRecord(v) || Object.keys(v).length === 0) {
      return "invalid_wrapped_payload";
    }
    if (wrapperDepth < 3) {
      const wrappedIssue = validateEmbeddedScenarioContainer(
        v,
        ctx,
        embeddedKeys,
        {
          ...options,
          isScenarioDetailContainer: false,
          wrapperDepth: wrapperDepth + 1,
        },
      );
      if (wrappedIssue !== null) {
        return wrappedIssue;
      }
    }
  }
  return null;
}

const ALLOWED_API_ENVELOPE_OUTER_KEYS = new Set<string>([
  "data",
  "meta",
  "error",
  "ok",
  "success",
  "status_code",
  "request_id",
  "timestamp",
  "platform",
  "device_alias",
  "scenario",
  "source_sha",
  "artifact_source_sha",
  "observed_runtime_sha",
  "os",
  "build_receipt_ref",
  "synthetic_task_event_ref",
  "live_candidate_sha",
  "event_ref",
  "isolated_recipient_ref",
  "recipient_ref",
  "evidence_origin",
  "is_synthetic",
  "offline_simulation",
  "note",
  "notes",
]);

function inspectSingleStructuredObservation(
  parsedObs: ParsedStructuredObservation,
  ctx: StructuredObservationContext,
  options?: { isEmbeddedNonEnvelopeFragment?: boolean },
): string | null {
  const { scenario, utcStartUs, utcEndUs, devWindowStartUs, devWindowEndUs } =
    ctx;
  if (isRecord(parsedObs.root)) {
    const layerIssue = validateStructuredEnvelopeLayers(parsedObs.root, ctx);
    if (layerIssue !== null) return layerIssue;
  }
  if (!parsedObs.valid || parsedObs.envelopeError !== null) {
    return parsedObs.envelopeError ?? "malformed_structured_json";
  }
  if (findConflictingCanonicalAliasKey(parsedObs.root) !== null) {
    return "conflicting_alias_key";
  }

  let metaTsUs: bigint | null = null;
  if (parsedObs.hasMetaTimestamp) {
    metaTsUs = parseUtcTimestampUs(parsedObs.metaTimestampRaw);
    if (
      metaTsUs === null ||
      !isTimestampInWindows(
        metaTsUs,
        utcStartUs,
        utcEndUs,
        devWindowStartUs,
        devWindowEndUs,
      )
    ) {
      return "invalid_api_meta_timestamp";
    }
  }

  if (isRecord(parsedObs.root) && parsedObs.root !== parsedObs.payload) {
    for (const [outerKey, outerVal] of Object.entries(parsedObs.root)) {
      if (
        outerVal !== undefined &&
        !ALLOWED_API_ENVELOPE_OUTER_KEYS.has(
          canonicalizeKeyForComparison(outerKey),
        )
      ) {
        return "ambiguous_dual_layer_api_envelope";
      }
    }
    const rootFlagIssue = inspectNegativeOrNonPhysicalObjectFlags(
      parsedObs.root,
    );
    if (rootFlagIssue !== null) {
      return rootFlagIssue;
    }
    const rootDetailFlagIssue = inspectNegativeScenarioDetailFlags(
      parsedObs.root,
    );
    if (rootDetailFlagIssue !== null) {
      return rootDetailFlagIssue;
    }
    if (isRecord(parsedObs.root.meta)) {
      const metaFlagIssue = inspectNegativeOrNonPhysicalObjectFlags(
        parsedObs.root.meta,
      );
      if (metaFlagIssue !== null) {
        return metaFlagIssue;
      }
      const metaDetailFlagIssue = inspectNegativeScenarioDetailFlags(
        parsedObs.root.meta,
      );
      if (metaDetailFlagIssue !== null) {
        return metaDetailFlagIssue;
      }
      const nestedMetaMismatch = findScenarioBindingMetadataMismatch(
        parsedObs.root.meta,
        {
          platform: ctx.platform,
          deviceAlias: ctx.deviceAlias,
          scenario,
          sourceSha: ctx.sourceSha,
          observedRuntimeSha: ctx.observedRuntimeSha,
          os: ctx.os,
          buildReceiptRef: ctx.buildReceiptRef,
          syntheticTaskEventRef: ctx.expectedTaskRef,
          liveCandidateSha: ctx.liveCandidateSha,
          isolatedSosRecipientRef: ctx.isolatedSosRecipientRef,
        },
      );
      if (nestedMetaMismatch !== null) {
        return `mismatched_metadata_${nestedMetaMismatch}`;
      }
    }
    const rootMetaMismatch = findScenarioBindingMetadataMismatch(
      parsedObs.root,
      {
        platform: ctx.platform,
        deviceAlias: ctx.deviceAlias,
        scenario,
        sourceSha: ctx.sourceSha,
        observedRuntimeSha: ctx.observedRuntimeSha,
        os: ctx.os,
        buildReceiptRef: ctx.buildReceiptRef,
        syntheticTaskEventRef: ctx.expectedTaskRef,
        liveCandidateSha: ctx.liveCandidateSha,
        isolatedSosRecipientRef: ctx.isolatedSosRecipientRef,
      },
    );
    if (rootMetaMismatch !== null) {
      return `mismatched_metadata_${rootMetaMismatch}`;
    }
  }

  if (
    options?.isEmbeddedNonEnvelopeFragment &&
    isRecord(parsedObs.payload) &&
    Object.keys(parsedObs.payload).length === 0
  ) {
    return "empty_structured_payload";
  }

  return inspectStructuredPayloadObject(parsedObs.payload, ctx, metaTsUs, {
    responseMeta: isRecord(parsedObs.root) ? parsedObs.root.meta : undefined,
    isAttachmentServerReadback: options?.isEmbeddedNonEnvelopeFragment === true,
  });
}

function inspectStructuredObservation(
  value: string,
  ctx: StructuredObservationContext,
): string | null {
  const { scenario } = ctx;
  const trimmed = value.trim();
  if (scenario === "order_accept_trip_navigation") {
    if (
      /\b(?:pending_acceptance|driver_rejected|not\s+accepted|order\s+(?:rejected|cancelled|canceled|declined|pending))\b/i.test(
        trimmed,
      ) ||
      /(?:拒單|未接單|尚未接單|待接單|接單失敗|訂單已取消)/.test(trimmed) ||
      /"(?:acceptedAt|accepted_at)"\s*:\s*null\b/i.test(trimmed)
    ) {
      return "order_not_accepted";
    }
  }

  const extracted = extractStructuredObservationsFromText(trimmed);
  if (extracted.mode === "none") {
    return null;
  }
  if (extracted.hasUnparseableFragment) {
    return "malformed_embedded_structured_json";
  }
  for (const obs of extracted.observations) {
    const isEmbeddedNonEnvelopeFragment =
      extracted.mode === "embedded" && !isApiEnvelopeObservation(obs);
    const issue = inspectSingleStructuredObservation(obs, ctx, {
      isEmbeddedNonEnvelopeFragment,
    });
    if (issue !== null) {
      return issue;
    }
  }
  return null;
}

function normalizeSensitiveKeyName(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

function canonicalizeKeyForComparison(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();
}

const COMPARISON_SYNONYM_KEY_MAP: Readonly<Record<string, string>> = {
  received_at_utc: "received_at",
  delivered_at_utc: "delivered_at",
};

function canonicalizeComparisonAliasKey(key: string): string {
  const base = canonicalizeKeyForComparison(key);
  return COMPARISON_SYNONYM_KEY_MAP[base] ?? base;
}

const ISO_CANONICAL_COMPARISON_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

function parseCanonicalIsoTimestampNs(value: string): bigint | null {
  const match = ISO_CANONICAL_COMPARISON_REGEX.exec(value);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? "";
  const offSign = match[8];
  const offHour = match[9] !== undefined ? Number(match[9]) : 0;
  const offMin = match[10] !== undefined ? Number(match[10]) : 0;
  if (offHour > 23 || offMin > 59) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  if (!Number.isFinite(ms)) {
    return null;
  }
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  let utcNs = BigInt(ms) * 1_000_000n + BigInt(fracRaw.padEnd(9, "0"));
  if (offSign) {
    const offsetNs = BigInt((offHour * 60 + offMin) * 60) * 1_000_000_000n;
    utcNs = offSign === "+" ? utcNs - offsetNs : utcNs + offsetNs;
  }
  return utcNs;
}

const ORDER_INSENSITIVE_PHOTO_ARRAY_KEYS = new Set<string>([
  "photos",
  "photo_refs",
  "photo_hashes",
]);

function stableStringifyCanonicalKeys(
  value: unknown,
  options?: { normalizePhotoSet?: boolean; parentCanonicalKey?: string },
): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "string") {
      const canonicalNs = parseCanonicalIsoTimestampNs(value);
      if (canonicalNs !== null) {
        return JSON.stringify(`__iso_ts__:${canonicalNs.toString()}`);
      }
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const serializedItems = value.map((item) =>
      stableStringifyCanonicalKeys(
        item,
        options?.normalizePhotoSet ? { normalizePhotoSet: true } : undefined,
      ),
    );
    if (
      options?.normalizePhotoSet &&
      options.parentCanonicalKey !== undefined &&
      ORDER_INSENSITIVE_PHOTO_ARRAY_KEYS.has(options.parentCanonicalKey)
    ) {
      const uniqueSorted = Array.from(new Set(serializedItems)).sort((a, b) =>
        a.localeCompare(b),
      );
      return `[${uniqueSorted.join(",")}]`;
    }
    return `[${serializedItems.join(",")}]`;
  }
  const grouped = new Map<string, string[]>();
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) {
      continue;
    }
    const ck = canonicalizeComparisonAliasKey(k);
    const sv = stableStringifyCanonicalKeys(
      v,
      options?.normalizePhotoSet
        ? { normalizePhotoSet: true, parentCanonicalKey: ck }
        : undefined,
    );
    let list = grouped.get(ck);
    if (!list) {
      list = [];
      grouped.set(ck, list);
    }
    if (!list.includes(sv)) {
      list.push(sv);
    }
  }
  const sortedKeys = Array.from(grouped.keys()).sort((a, b) =>
    a.localeCompare(b),
  );
  return `{${sortedKeys
    .map((ck) => {
      const vals = grouped.get(ck)!;
      if (vals.length === 1) {
        return `${JSON.stringify(ck)}:${vals[0]!}`;
      }
      const sortedVals = [...vals].sort((a, b) => a.localeCompare(b));
      return `${JSON.stringify(ck)}:${JSON.stringify(`__alias_conflict__:${sortedVals.join("|")}`)}`;
    })
    .join(",")}}`;
}

function findConflictingCanonicalAliasKey(value: unknown): string | null {
  const visited = new Set<object>();
  const walk = (node: unknown): string | null => {
    if (node === null || typeof node !== "object") {
      return null;
    }
    if (visited.has(node)) {
      return null;
    }
    visited.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = walk(item);
        if (hit !== null) {
          return hit;
        }
      }
      return null;
    }
    const seenByCanonical = new Map<string, string>();
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (v === undefined) {
        continue;
      }
      const ck = canonicalizeComparisonAliasKey(k);
      const sv = stableStringifyCanonicalKeys(v);
      const prev = seenByCanonical.get(ck);
      if (prev !== undefined && prev !== sv) {
        return ck;
      }
      seenByCanonical.set(ck, sv);
      const childHit = walk(v);
      if (childHit !== null) {
        return childHit;
      }
    }
    return null;
  };
  return walk(value);
}

const BUSINESS_COMPARISON_EXCLUDED_BINDING_KEYS = new Set<string>([
  "platform",
  "device_alias",
  "scenario",
  "source_sha",
  "artifact_source_sha",
  "observed_runtime_sha",
  "os",
  "build_receipt_ref",
  "synthetic_task_event_ref",
  "live_candidate_sha",
  "event_ref",
  "isolated_recipient_ref",
  "recipient_ref",
  "evidence_origin",
  "is_synthetic",
  "offline_simulation",
  "meta",
  "utc_start",
  "utc_end",
  "outcome",
  "expected",
  "redacted_evidence_path",
  "redacted_evidence_sha256",
  "status_code",
  "http_status",
  "http_status_code",
  "request_id",
  "timestamp",
  "trace_id",
  "correlation_id",
  "x_request_id",
]);

function isRedactedOrMaskedBusinessValue(value: unknown): boolean {
  if (isErasedOrRedactedLiteral(value) || isAllowedRedactedValue(value)) {
    return true;
  }
  if (Array.isArray(value)) {
    return (
      value.length > 0 &&
      value.every((item) => isRedactedOrMaskedBusinessValue(item))
    );
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return (
      entries.length > 0 &&
      entries.every(([, v]) => isRedactedOrMaskedBusinessValue(v))
    );
  }
  return false;
}

function isEmptyBusinessComparisonNoteValue(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  if (typeof value === "string") {
    return value.trim() === "" || isRedactedOrMaskedBusinessValue(value);
  }
  if (Array.isArray(value)) {
    return value.every((item) => isEmptyBusinessComparisonNoteValue(item));
  }
  return isRedactedOrMaskedBusinessValue(value);
}

function isExcludedBusinessComparisonEntry(
  canonicalKey: string,
  value: unknown,
): boolean {
  if (BUSINESS_COMPARISON_EXCLUDED_BINDING_KEYS.has(canonicalKey)) {
    return true;
  }
  if ((canonicalKey === "ok" || canonicalKey === "success") && value === true) {
    return true;
  }
  if (
    (canonicalKey === "note" || canonicalKey === "notes") &&
    isEmptyBusinessComparisonNoteValue(value)
  ) {
    return true;
  }
  if (isRedactedOrMaskedBusinessValue(value)) {
    return true;
  }
  return false;
}

const NESTED_TRANSPORT_META_KEYS = new Set<string>([
  "request_id",
  "trace_id",
  "correlation_id",
  "x_request_id",
]);

const NESTED_META_WRAPPER_KEYS = new Set<string>([
  "meta",
  "request",
  "request_meta",
  "response_meta",
  "envelope_meta",
  "transport_meta",
]);

const NESTED_META_WRAPPER_INNER_KEYS = new Set<string>([
  "request_id",
  "timestamp",
  "trace_id",
  "correlation_id",
  "x_request_id",
  "status_code",
  "http_status",
  "http_status_code",
]);

function stripNestedRedactedValuesForBusinessComparison(
  value: unknown,
  metaValueSets?: ReadonlyMap<string, ReadonlySet<string>>,
  insideMetaWrapper = false,
  insideEntityWrapper = false,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) =>
      isRecord(item) || Array.isArray(item)
        ? stripNestedRedactedValuesForBusinessComparison(
            item,
            metaValueSets,
            insideMetaWrapper,
            insideEntityWrapper,
          )
        : item,
    );
  }
  if (!isRecord(value)) {
    return value;
  }
  const rawKeys = Object.keys(value);
  if (rawKeys.length === 0) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) {
      continue;
    }
    const ck = canonicalizeKeyForComparison(k);
    if (
      ((ck === "note" || ck === "notes") &&
        isEmptyBusinessComparisonNoteValue(v)) ||
      isRedactedOrMaskedBusinessValue(v) ||
      NESTED_TRANSPORT_META_KEYS.has(ck) ||
      (insideMetaWrapper &&
        (NESTED_META_WRAPPER_INNER_KEYS.has(ck) ||
          ((ck === "ok" || ck === "success") && v === true))) ||
      (insideEntityWrapper && isExcludedBusinessComparisonEntry(ck, v)) ||
      metaValueSets?.get(ck)?.has(stableStringifyCanonicalKeys(v)) === true
    ) {
      continue;
    }
    const cleaned = stripNestedRedactedValuesForBusinessComparison(
      v,
      metaValueSets,
      insideMetaWrapper || NESTED_META_WRAPPER_KEYS.has(ck),
      PURE_ENTITY_WRAPPER_KEYS.has(ck),
    );
    if (
      isRecord(v) &&
      Object.keys(v).length > 0 &&
      isRecord(cleaned) &&
      Object.keys(cleaned).length === 0
    ) {
      continue;
    }
    out[k] = cleaned;
  }
  return out;
}

function buildCanonicalMetaValueSets(
  ...metaObjs: Array<Record<string, unknown> | null | undefined>
): Map<string, Set<string>> {
  const metaCanonicalValues = new Map<string, Set<string>>();
  for (const metaObj of metaObjs) {
    if (!metaObj) {
      continue;
    }
    for (const [mk, mv] of Object.entries(metaObj)) {
      if (mv === undefined) {
        continue;
      }
      const ck = canonicalizeKeyForComparison(mk);
      let vals = metaCanonicalValues.get(ck);
      if (!vals) {
        vals = new Set<string>();
        metaCanonicalValues.set(ck, vals);
      }
      vals.add(stableStringifyCanonicalKeys(mv));
    }
  }
  return metaCanonicalValues;
}

function stripBindingKeysForBusinessComparison(
  value: unknown,
  metaOrValueSets?:
    | ReadonlyMap<string, ReadonlySet<string>>
    | Record<string, unknown>
    | null,
): unknown {
  if (!isRecord(value)) {
    return value;
  }
  const metaValueSets: ReadonlyMap<
    string,
    ReadonlySet<string>
  > = metaOrValueSets instanceof Map
    ? metaOrValueSets
    : buildCanonicalMetaValueSets(
        isRecord(metaOrValueSets) ? metaOrValueSets : null,
      );
  const stripped: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) {
      continue;
    }
    const ck = canonicalizeKeyForComparison(k);
    if (
      isExcludedBusinessComparisonEntry(ck, v) ||
      metaValueSets.get(ck)?.has(stableStringifyCanonicalKeys(v)) === true
    ) {
      continue;
    }
    const cleaned = stripNestedRedactedValuesForBusinessComparison(
      v,
      metaValueSets,
      NESTED_META_WRAPPER_KEYS.has(ck),
      PURE_ENTITY_WRAPPER_KEYS.has(ck),
    );
    if (
      isRecord(v) &&
      Object.keys(v).length > 0 &&
      isRecord(cleaned) &&
      Object.keys(cleaned).length === 0
    ) {
      continue;
    }
    stripped[k] = cleaned;
  }
  return Object.keys(stripped).length > 0 ? stripped : null;
}

function extractMetaRequestIds(metaObj: Record<string, unknown> | null): {
  validIds: Set<string>;
  validSingleId: string | null;
} {
  const validIds = new Set<string>();
  const allRawNormalized = new Set<string>();
  let hasInvalid = false;
  if (metaObj !== null) {
    for (const [k, v] of Object.entries(metaObj)) {
      if (v === undefined || canonicalizeKeyForComparison(k) !== "request_id") {
        continue;
      }
      if (typeof v === "string") {
        allRawNormalized.add(`str:${v.trim().toLowerCase()}`);
      } else {
        allRawNormalized.add(`other:${typeof v}:${String(v)}`);
      }
      if (isValidReferenceId(v, { allowSyntheticTaskPrefix: true })) {
        validIds.add(v.trim().toLowerCase());
      } else {
        hasInvalid = true;
      }
    }
  }
  const hasConflict = hasInvalid || allRawNormalized.size > 1;
  const validSingleId =
    !hasConflict && validIds.size === 1 ? Array.from(validIds)[0]! : null;
  return { validIds, validSingleId };
}

function extractComparableObservationPayloadAndMeta(
  obs: ParsedStructuredObservation,
  sharedMetaValueSets?: ReadonlyMap<string, ReadonlySet<string>>,
): {
  valid: boolean;
  metaObj: Record<string, unknown> | null;
  businessPayload: unknown;
} {
  if (!obs.valid || obs.root === null || obs.payload === null) {
    return { valid: false, metaObj: null, businessPayload: null };
  }
  const rootObj = isRecord(obs.root) ? obs.root : null;
  const metaObj = rootObj && isRecord(rootObj.meta) ? rootObj.meta : null;
  const businessPayload = stripBindingKeysForBusinessComparison(
    obs.payload,
    sharedMetaValueSets ?? metaObj,
  );
  if (businessPayload === null) {
    return { valid: false, metaObj, businessPayload: null };
  }
  return { valid: true, metaObj, businessPayload };
}

function unwrapPureEntityWrappers(value: unknown, maxDepth = 3): unknown[] {
  const candidates: unknown[] = [value];
  let current: unknown = value;
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (!isRecord(current)) {
      break;
    }
    const grouped = new Map<string, Record<string, unknown>[]>();
    let nonEmpty = false;
    let validSingleWrapper = true;
    for (const [k, v] of Object.entries(current)) {
      if (v === undefined) {
        continue;
      }
      nonEmpty = true;
      const ck = canonicalizeKeyForComparison(k);
      if (!PURE_ENTITY_WRAPPER_KEYS.has(ck) || !isRecord(v)) {
        validSingleWrapper = false;
        break;
      }
      const list = grouped.get(ck) ?? [];
      list.push(v);
      grouped.set(ck, list);
      if (grouped.size > 1) {
        validSingleWrapper = false;
        break;
      }
    }
    if (!nonEmpty || !validSingleWrapper || grouped.size !== 1) {
      break;
    }
    const entries = Array.from(grouped.values())[0]!;
    if (entries.length === 0 || Object.keys(entries[0]!).length === 0) {
      break;
    }
    const firstSerialized = stableStringifyCanonicalKeys(entries[0]!, {
      normalizePhotoSet: true,
    });
    if (
      entries.some(
        (item) =>
          stableStringifyCanonicalKeys(item, { normalizePhotoSet: true }) !==
          firstSerialized,
      )
    ) {
      break;
    }
    current = entries[0]!;
    candidates.push(current);
  }
  return candidates;
}

function areComparableBusinessPayloadsEquivalent(
  a: unknown,
  b: unknown,
): boolean {
  const aCandidates = unwrapPureEntityWrappers(a);
  const bCandidates = unwrapPureEntityWrappers(b);
  const bSerialized = new Set(
    bCandidates.map((cand) =>
      stableStringifyCanonicalKeys(cand, { normalizePhotoSet: true }),
    ),
  );
  return aCandidates.some((cand) =>
    bSerialized.has(
      stableStringifyCanonicalKeys(cand, { normalizePhotoSet: true }),
    ),
  );
}

function structuredCopyCandidates(
  obs: ParsedStructuredObservation,
): ParsedStructuredObservation[] {
  if (!isRecord(obs.root)) return [obs];
  const candidates = [obs];
  const visited = new Set<Record<string, unknown>>();
  const independentBareSiblings = new Set<Record<string, unknown>>();
  const queue: Array<{
    obj: Record<string, unknown>;
    depth: number;
    comparable: boolean;
    inheritedMeta: Record<string, unknown> | null;
  }> = [{ obj: obs.root, depth: 0, comparable: true, inheritedMeta: null }];
  while (queue.length > 0) {
    const { obj, depth, comparable, inheritedMeta } = queue.shift()!;
    if (visited.has(obj)) continue;
    visited.add(obj);
    if (
      obj !== obs.root &&
      (comparable || isRecord(obj.meta) || inheritedMeta !== null)
    ) {
      // A bare sibling of an independent reread cannot borrow its sibling's
      // provenance. Carry only its own enclosing envelope's meta; if that
      // meta is missing/redacted, it cannot establish independent delivery.
      candidates.push(
        unwrapStructuredApiEnvelope(
          isRecord(obj.meta) || inheritedMeta === null
            ? obj
            : { data: obj, meta: inheritedMeta },
        ),
      );
    }
    if (depth >= 6) continue;
    const entityBranches = Object.entries(obj).filter(
      ([k, v]) =>
        isRecord(v) &&
        k !== "event" && // an SOS event fragment is not a full readback
        PURE_ENTITY_WRAPPER_KEYS.has(canonicalizeKeyForComparison(k)),
    );
    for (const [k, v] of Object.entries(obj)) {
      if (
        isRecord(v) &&
        (k === "data" ||
          (k !== "event" &&
            PURE_ENTITY_WRAPPER_KEYS.has(canonicalizeKeyForComparison(k))))
      ) {
        if (entityBranches.length > 1 && k !== "data") {
          independentBareSiblings.add(v);
        }
        queue.push({
          obj: v,
          depth: depth + 1,
          comparable: comparable && !(k === "data" && isRecord(obj.meta)),
          inheritedMeta: isRecord(obj.meta) ? obj.meta : inheritedMeta,
        });
      }
    }
  }
  // Do not discard an independent bare sibling when another branch contains
  // an envelope. A single wrapped envelope, by contrast, may only be
  // compared with its own provenance; flattening it would false-match rereads.
  const hasNestedEnvelope = candidates.some(
    (nested) =>
      nested !== obs && isRecord(nested.root) && isRecord(nested.root.meta),
  );
  if (!hasNestedEnvelope) return candidates;
  return candidates.filter(
    (candidate) =>
      (isRecord(candidate.root) && isRecord(candidate.root.meta)) ||
      (isRecord(candidate.root) && independentBareSiblings.has(candidate.root)),
  );
}

function isSameStructuredClientServerCopyFlat(
  clientObs: ParsedStructuredObservation,
  serverObs: ParsedStructuredObservation,
): boolean {
  if (clientObs.root === null || serverObs.root === null) {
    return false;
  }
  const cliRootObj = isRecord(clientObs.root) ? clientObs.root : null;
  const srvRootObj = isRecord(serverObs.root) ? serverObs.root : null;
  const cliMetaObj =
    cliRootObj && isRecord(cliRootObj.meta) ? cliRootObj.meta : null;
  const srvMetaObj =
    srvRootObj && isRecord(srvRootObj.meta) ? srvRootObj.meta : null;
  const sharedMetaValueSets = buildCanonicalMetaValueSets(
    cliMetaObj,
    srvMetaObj,
  );
  const cliInfo = extractComparableObservationPayloadAndMeta(
    clientObs,
    sharedMetaValueSets,
  );
  const srvInfo = extractComparableObservationPayloadAndMeta(
    serverObs,
    sharedMetaValueSets,
  );
  const cliReqInfo = extractMetaRequestIds(cliMetaObj);
  const srvReqInfo = extractMetaRequestIds(srvMetaObj);
  const hasDistinctReqId =
    cliReqInfo.validSingleId !== null &&
    srvReqInfo.validSingleId !== null &&
    cliReqInfo.validSingleId !== srvReqInfo.validSingleId;
  let hasSameReqId = false;
  for (const id of cliReqInfo.validIds) {
    if (srvReqInfo.validIds.has(id)) {
      hasSameReqId = true;
      break;
    }
  }
  const cliMetaTsUs = cliMetaObj
    ? parseUtcTimestampUs(cliMetaObj.timestamp)
    : null;
  const srvMetaTsUs = srvMetaObj
    ? parseUtcTimestampUs(srvMetaObj.timestamp)
    : null;
  const hasIndependentEnvelopeProvenance =
    cliMetaObj !== null &&
    srvMetaObj !== null &&
    hasDistinctReqId &&
    cliMetaTsUs !== null &&
    srvMetaTsUs !== null &&
    cliMetaTsUs !== srvMetaTsUs;

  return (
    hasSameReqId ||
    stableStringifyCanonicalKeys(clientObs.root) ===
      stableStringifyCanonicalKeys(serverObs.root) ||
    (cliInfo.valid &&
      srvInfo.valid &&
      cliInfo.businessPayload !== null &&
      srvInfo.businessPayload !== null &&
      areComparableBusinessPayloadsEquivalent(
        cliInfo.businessPayload,
        srvInfo.businessPayload,
      ) &&
      !hasIndependentEnvelopeProvenance)
  );
}

function isSameStructuredClientServerCopy(
  clientObs: ParsedStructuredObservation,
  serverObs: ParsedStructuredObservation,
): boolean {
  return structuredCopyCandidates(clientObs).some((client) =>
    structuredCopyCandidates(serverObs).some((server) =>
      isSameStructuredClientServerCopyFlat(client, server),
    ),
  );
}

const ROW_ROOT_WRAPPER_KEYS = new Set<string>([
  "ops_detail",
  "platform",
  "device_alias",
  "os",
  "build_receipt_ref",
  "source_sha",
  "observed_runtime_sha",
  "scenario",
  "utc_start",
  "utc_end",
  "synthetic_task_event_ref",
  "expected",
  "observed_client",
  "observed_server_or_recipient",
  "outcome",
  "redacted_evidence_path",
  "redacted_evidence_sha256",
  "cleanup",
  "note",
  "notes",
  "evidence_origin",
  "is_synthetic",
  "offline_simulation",
  "permissions_detail",
  "auth_keyboard_detail",
  "navigation_detail",
  "proof_detail",
  "lifecycle_detail",
  "push_detail",
  "sos_detail",
  "cleanup_detail",
  "meta",
  "data",
  "error",
]);

const ATT_ROOT_WRAPPER_KEYS = new Set<string>([
  ...ROW_ROOT_WRAPPER_KEYS,
  "server_readback",
  "push_event_id",
  "sos_event_id",
  "isolated_recipient_ref",
]);

const SERVER_READBACK_WRAPPER_KEYS = new Set<string>([
  "ops_action",
  "source",
  "receipt_id",
  "event_ref",
  "status",
  "readback_observed",
  "observed_at_utc",
  "accepted_at_utc",
  "recipient_ref",
  "meta",
  "data",
  "error",
]);

const EMPTY_WRAPPER_KEYS = new Set<string>();

const DETAIL_WRAPPER_KEYS_BY_KEY: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  permissions_detail: new Set([
    "location",
    "camera",
    "notifications",
    "meta",
    "data",
    "error",
  ]),
  auth_keyboard_detail: new Set([
    "registration_or_login_observed",
    "task_list_reached_observed",
    "keyboard_input_observed",
    "server_session_readback_observed",
    "credentials_and_registration_code_redacted",
    "meta",
    "data",
    "error",
  ]),
  navigation_detail: new Set([
    "order_accepted_observed",
    "accepted_task_status",
    "accepted_at_utc",
    "map_ui_observed",
    "external_navigation_return_observed",
    "server_order_readback_observed",
    "meta",
    "data",
    "error",
  ]),
  proof_detail: new Set([
    "camera_capture_observed",
    "non_pii_test_photo",
    "server_attachment_readback_observed",
    "meta",
    "data",
    "error",
  ]),
  lifecycle_detail: new Set([
    "network_state",
    "os_permission_state",
    "foreground_observed",
    "background_or_lockscreen_observed",
    "background_delivery_state",
    "recovery_same_order_readback_observed",
    "duplicate_detected",
    "server_timeline_correlated",
    "claimed_continuous_tracking_while_killed",
    "meta",
    "data",
    "error",
  ]),
  push_detail: new Set([
    "push_event_id",
    "device_receipt_observed",
    "server_event_correlated",
    "status",
    "meta",
    "data",
    "error",
  ]),
  sos_detail: new Set([
    "sos_event_id",
    "isolated_recipient_authorized",
    "isolated_recipient_ref",
    "production_emergency_not_triggered",
    "offline_pending_observed",
    "recipient_unreceived_while_offline_observed",
    "emitted_at_utc",
    "server_ingested_at_utc",
    "recipient_acked_at_utc",
    "recipient_settled_at_utc",
    "attachment_or_status_readback_observed",
    "meta",
    "data",
    "error",
  ]),
  cleanup_detail: new Set([
    "logged_out",
    "session_revoked",
    "synthetic_order_released",
    "customer_data_untouched",
    "unresolved_items",
    "meta",
    "data",
    "error",
  ]),
};

function isSameStructuredClientServerContainerCopy(
  clientObs: ParsedStructuredObservation,
  container: Record<string, unknown>,
  wrapperKeys: ReadonlySet<string>,
  depth = 0,
): boolean {
  // Compare the same bounded branch walk on both sides before using the
  // receipt-wrapper fallback below. Neither `data.record.task` nor a server
  // `task` nested under its own meta may lose its enclosing provenance.
  if (
    depth === 0 &&
    isRecord(clientObs.root) &&
    (isRecord(clientObs.root.meta) || "data" in clientObs.root) &&
    isSameStructuredClientServerCopy(
      clientObs,
      unwrapStructuredApiEnvelope(container),
    )
  )
    return true;
  if (
    depth === 0 &&
    isRecord(clientObs.root) &&
    !isRecord(clientObs.root.meta) &&
    !("data" in clientObs.root)
  ) {
    // A controller may return {task, order} without an API meta envelope.
    // Compare its complete task branch with each readback entry, including
    // flattened row and attachment roots, without conflating the order proof.
    if (
      structuredCopyCandidates(clientObs).some(
        (candidate) =>
          candidate !== clientObs &&
          candidate.valid &&
          isSameStructuredClientServerContainerCopy(
            candidate,
            container,
            wrapperKeys,
            1,
          ),
      )
    )
      return true;
  }
  if (depth === 0 && isRecord(clientObs.root)) {
    const nestedClientEnvelopes = structuredCopyCandidates(clientObs).filter(
      (candidate) =>
        candidate !== clientObs &&
        isRecord(candidate.root) &&
        isRecord(candidate.root.meta),
    );
    if (nestedClientEnvelopes.length > 0) {
      // Compare each branch on its own. Falling back to the parent wrapper
      // after an independent envelope would erase its request/time identity.
      const bareSiblings = structuredCopyCandidates(clientObs).filter(
        (candidate) =>
          candidate !== clientObs &&
          !(isRecord(candidate.root) && isRecord(candidate.root.meta)),
      );
      return [...nestedClientEnvelopes, ...bareSiblings].some((candidate) =>
        isSameStructuredClientServerContainerCopy(
          candidate,
          container,
          wrapperKeys,
          depth + 1,
        ),
      );
    }
  }
  if (depth < 6) {
    for (const [k, v] of Object.entries(container)) {
      if (
        isRecord(v) &&
        k !== "event" &&
        PURE_ENTITY_WRAPPER_KEYS.has(canonicalizeKeyForComparison(k)) &&
        (isRecord(container.meta)
          ? isSameStructuredClientServerCopy(
              clientObs,
              unwrapStructuredApiEnvelope({ data: v, meta: container.meta }),
            )
          : isSameStructuredClientServerContainerCopy(
              clientObs,
              v,
              wrapperKeys,
              depth + 1,
            ))
      ) {
        return true;
      }
    }
  }
  if ("data" in container && container.data !== undefined) {
    const containerEnvelope = unwrapStructuredApiEnvelope(container);
    if (isSameStructuredClientServerCopy(clientObs, containerEnvelope)) {
      return true;
    }
  }
  if (
    depth < 6 &&
    !isRecord(container.meta) &&
    isRecord(container.data) &&
    isSameStructuredClientServerContainerCopy(
      clientObs,
      container.data,
      wrapperKeys,
      depth + 1,
    )
  ) {
    return true;
  }
  const cliRootObj = isRecord(clientObs.root) ? clientObs.root : null;
  const cliMetaObj =
    cliRootObj && isRecord(cliRootObj.meta) ? cliRootObj.meta : null;
  const srvMetaObj = isRecord(container.meta) ? container.meta : null;
  const sharedMetaValueSets = buildCanonicalMetaValueSets(
    cliMetaObj,
    srvMetaObj,
  );
  const cliInfo = extractComparableObservationPayloadAndMeta(
    clientObs,
    sharedMetaValueSets,
  );
  const cliReqInfo = extractMetaRequestIds(cliMetaObj);
  const srvReqInfo = extractMetaRequestIds(srvMetaObj);
  const hasDistinctReqId =
    cliReqInfo.validSingleId !== null &&
    srvReqInfo.validSingleId !== null &&
    cliReqInfo.validSingleId !== srvReqInfo.validSingleId;
  for (const id of cliReqInfo.validIds) {
    if (srvReqInfo.validIds.has(id)) {
      return true;
    }
  }
  if (!cliInfo.valid || !isRecord(cliInfo.businessPayload)) {
    return false;
  }
  const cliMetaTsUs = cliMetaObj
    ? parseUtcTimestampUs(cliMetaObj.timestamp)
    : null;
  const srvMetaTsUs = srvMetaObj
    ? parseUtcTimestampUs(srvMetaObj.timestamp)
    : null;
  const hasIndependentFlatEnvelopeProvenance =
    cliMetaObj !== null &&
    srvMetaObj !== null &&
    hasDistinctReqId &&
    cliMetaTsUs !== null &&
    srvMetaTsUs !== null &&
    cliMetaTsUs !== srvMetaTsUs;
  if (hasIndependentFlatEnvelopeProvenance) {
    return false;
  }
  for (const cliCand of unwrapPureEntityWrappers(cliInfo.businessPayload)) {
    if (!isRecord(cliCand)) {
      continue;
    }
    const clientCanonicalKeys = new Set<string>();
    for (const [k, v] of Object.entries(cliCand)) {
      if (v !== undefined) {
        clientCanonicalKeys.add(canonicalizeComparisonAliasKey(k));
      }
    }
    if (clientCanonicalKeys.size === 0) {
      continue;
    }
    const extractedBusiness: Record<string, unknown> = {};
    let hasNonWrapperBusinessKey = false;
    for (const [k, v] of Object.entries(container)) {
      if (v === undefined) {
        continue;
      }
      const ck = canonicalizeComparisonAliasKey(k);
      if (
        ck === "meta" ||
        ck === "data" ||
        ck === "error" ||
        isExcludedBusinessComparisonEntry(ck, v) ||
        sharedMetaValueSets.get(ck)?.has(stableStringifyCanonicalKeys(v)) ===
          true
      ) {
        continue;
      }
      if (!wrapperKeys.has(ck)) {
        const cleaned = stripNestedRedactedValuesForBusinessComparison(
          v,
          sharedMetaValueSets,
          NESTED_META_WRAPPER_KEYS.has(ck),
          PURE_ENTITY_WRAPPER_KEYS.has(ck),
        );
        if (
          !(
            isRecord(v) &&
            Object.keys(v).length > 0 &&
            isRecord(cleaned) &&
            Object.keys(cleaned).length === 0
          )
        ) {
          hasNonWrapperBusinessKey = true;
          extractedBusiness[k] = cleaned;
        }
      } else if (clientCanonicalKeys.has(ck)) {
        extractedBusiness[k] = stripNestedRedactedValuesForBusinessComparison(
          v,
          sharedMetaValueSets,
          NESTED_META_WRAPPER_KEYS.has(ck),
          PURE_ENTITY_WRAPPER_KEYS.has(ck),
        );
      }
    }
    if (
      hasNonWrapperBusinessKey &&
      areComparableBusinessPayloadsEquivalent(cliCand, extractedBusiness)
    ) {
      return true;
    }
  }
  return false;
}

function isQualifyingEmbeddedDedupObservation(
  obs: ParsedStructuredObservation,
  scenario: LifecycleScenarioName,
): boolean {
  if (!obs.valid || obs.root === null || obs.payload === null) {
    return false;
  }
  if (isApiEnvelopeObservation(obs)) {
    return true;
  }
  const candidates = structuredCopyCandidates(obs)
    .flatMap((candidate) => {
      const stripped = stripBindingKeysForBusinessComparison(candidate.payload);
      return [
        ...unwrapPureEntityWrappers(candidate.payload),
        ...(stripped !== null ? unwrapPureEntityWrappers(stripped) : []),
      ];
    })
    .filter(isRecord);
  if (candidates.length === 0) {
    return false;
  }
  const anyMatches = (keys: readonly string[]) =>
    candidates.some((p) => keys.some((k) => k in p && p[k] !== undefined));
  if (anyMatches(["requestId", "request_id"])) {
    return true;
  }
  if (SAME_ORDER_SCENARIOS.has(scenario)) {
    return anyMatches([
      "orderId",
      "order_id",
      "taskId",
      "task_id",
      "task",
      "order",
      "proof",
      "photos",
    ]);
  }
  if (scenario === "auth_and_keyboard_input") {
    return anyMatches([
      "bindingId",
      "binding_id",
      "sessionId",
      "session_id",
      "issuedAt",
      "issued_at",
      "session",
      "binding",
      "deviceBinding",
      "device_binding",
    ]);
  }
  if (scenario === "push_notification_delivery") {
    return anyMatches([
      "pushEventId",
      "push_event_id",
      "deliveryStatus",
      "delivery_status",
      "deliveredAt",
      "delivered_at",
      "deliveredAtUtc",
      "delivered_at_utc",
      "receivedAt",
      "received_at",
      "receivedAtUtc",
      "received_at_utc",
    ]);
  }
  if (scenario === "offline_sos_recovery_and_settlement") {
    return anyMatches([
      "sosEventId",
      "sos_event_id",
      "event",
      "timeline",
      "receipt",
      "incidentId",
      "incident_id",
    ]);
  }
  if (scenario === "post_test_cleanup") {
    return anyMatches([
      "deviceBindings",
      "device_bindings",
      "bindings",
      "revokedAt",
      "revoked_at",
    ]);
  }
  if (scenario === "permissions_denied_and_regranted") {
    return anyMatches(["permissions", "location", "camera", "notifications"]);
  }
  return false;
}

function extractStructuredObservationsForDedup(
  raw: string,
  scenario: LifecycleScenarioName,
): ParsedStructuredObservation[] {
  const extracted = extractStructuredObservationsFromText(raw);
  if (extracted.mode === "whole") {
    return extracted.observations;
  }
  if (extracted.mode === "embedded") {
    return extracted.observations.filter((obs) =>
      isQualifyingEmbeddedDedupObservation(obs, scenario),
    );
  }
  return [];
}

function isValidBackendVersion(value: unknown): value is string {
  if (isPlaceholderValue(value) || isErasedOrRedactedLiteral(value)) {
    return false;
  }
  const trimmed = (value as string).trim();
  if (
    trimmed.length < 5 ||
    /\s/.test(trimmed) ||
    RESERVED_NON_VERSIONS.has(trimmed.toLowerCase()) ||
    isSyntheticOrNonLiveSource(trimmed) ||
    isExplicitNegativeOrDeniedReference(trimmed) ||
    hasCjkSyntheticOrNonLiveClaim(trimmed) ||
    isEmulatorOrVirtualDeviceText(trimmed)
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
  if (isPlaceholderValue(value) || isErasedOrRedactedLiteral(value)) {
    return false;
  }
  const raw = (value as string).trim();
  const normalized = raw.toLowerCase();
  if (
    /(?:^|[\s_-])(?:online_only|always_online|normal_online)(?:$|[\s_-])/.test(
      normalized,
    ) ||
    /(?:^|[\s_-])(?:recovering|restoring|reconnecting|retrying|attempting|connecting|initializing|starting|pending|waiting|awaiting|queued|incomplete|unresolved|stalled|blocked|deferred|unrecovered|unrestored|unreconnected)(?:$|[\s_-])/.test(
      normalized,
    ) ||
    /(?:^|[\s_-])(?:not|never|without|fail(?:ed|ure)?|unable|cannot|stayed|remained|permanently|abort(?:ed)?|cancel(?:led|ed)?|timeout|timed[\s_-]*out|in[\s_-]*progress|ongoing|partial(?:ly)?)(?:$|[\s_-])/.test(
      normalized,
    ) ||
    /(?:^|[\s_-])no[\s_-]*(?:recover\w*|restor\w*|reconnect\w*|online|sync\w*|replay\w*|readback)/.test(
      normalized,
    ) ||
    /(?:recover\w*|restor\w*|reconnect\w*)[\s_-]*(?:none|absent|missing|pending|waiting|awaiting|queued|incomplete|unresolved|stalled|blocked|deferred|fail\w*|not[\s_-]*\w+|never[\s_-]*\w+|attempt\w*|needed|required|requested|planned|scheduled)/.test(
      normalized,
    ) ||
    /(?:^|[\s_-])still[\s_-]*(?:offline|weak|degraded|disconnected|recovering|restoring|reconnecting|pending|waiting|down)/.test(
      normalized,
    ) ||
    /(?:^|[\s_-])(?:offline_only|always_offline|stayed_offline|remained_offline|still_offline)(?:$|[\s_-])/.test(
      normalized,
    ) ||
    /(?:未|無|沒有|無法|尚未)(?:恢復|還原|重連|復原|復網|開始|完成)|(?:恢復|還原|重連|復原|復網)(?:中|失敗|未開始|未完成|逾時|中斷)|(?:正在|等待|尚待|待)(?:恢復|還原|重連|復原|復網)/.test(
      raw,
    ) ||
    /(?:recovered|restored|reconnected|online)[\s_-]*(?:then|to|->|into|back[\s_-]*to)[\s_-]*(?:offline|weak|degraded|loss|airplane|disconnected|2g|3g|throttl\w*|no_network)/i.test(
      normalized,
    ) ||
    /(?:已恢復|已還原|已重連|已復網|恢復完成|復網完成|已連網).{0,6}(?:後|再|又|轉|回|變).{0,4}(?:離線|弱網|斷網|無網路)/.test(
      raw,
    )
  ) {
    return false;
  }
  const degradedMatches = Array.from(
    normalized.matchAll(
      /(?:^|[\s_-])(?:offline|weak|degraded|loss|airplane|disconnected|2g|3g|throttl\w*|no_network)(?=$|[\s_-])|(?:離線|弱網|斷網|無網路)/gi,
    ),
  );
  const recoveryMatches = Array.from(
    normalized.matchAll(
      /(?:^|[\s_-])(?:recovered|restored|reconnected|back[\s_-]*online|online[\s_-]*restored|recovery[\s_-]*(?:complete|completed|succeeded|confirmed|verified|done)|(?:then|to|->)[\s_-]*(?:4g|5g|lte|wifi|wi-fi|online))(?=$|[\s_-])|(?:已恢復|已還原|已重連|已復網|恢復完成|復網完成|已連網)/gi,
    ),
  );
  if (degradedMatches.length === 0 || recoveryMatches.length === 0) {
    return false;
  }
  const lastDegradedIdx =
    degradedMatches[degradedMatches.length - 1]?.index ?? -1;
  const lastRecoveryIdx =
    recoveryMatches[recoveryMatches.length - 1]?.index ?? -1;
  return lastRecoveryIdx > lastDegradedIdx;
}

function isValidLifecycleNetworkState(value: unknown): boolean {
  if (isPlaceholderValue(value) || isErasedOrRedactedLiteral(value)) {
    return false;
  }
  const trimmed = (value as string).trim();
  const normalized = trimmed.toLowerCase();
  if (
    trimmed.length < 3 ||
    DUMMY_REFERENCE_TOKENS.has(normalized) ||
    /^(.)\1+$/.test(trimmed)
  ) {
    return false;
  }
  if (
    /(?:^|[\s_-])(?:recovering|restoring|reconnecting|not_started|in_progress|incomplete|unresolved|stalled|pending|waiting|awaiting|blocked|deferred)(?:$|[\s_-])|(?:no|not|never|without|un|failed|still|stayed|remained)[\s_-]*(?:recover\w*|restor\w*|reconnect\w*)|(?:recover\w*|restor\w*|reconnect\w*)[\s_-]*(?:failed|pending|waiting|awaiting|incomplete|blocked|deferred|not[\s_-]*\w+)|(?:^|[\s_-])(?:offline_only|always_offline|stayed_offline|remained_offline|still_offline)(?:$|[\s_-])|(?:未|無|沒有|無法|尚未)(?:恢復|還原|重連|復原|復網|開始|完成)|(?:恢復|還原|重連|復原|復網)(?:中|失敗|未開始|未完成)|(?:等待|尚待|待)(?:恢復|還原|重連|復原|復網)/.test(
      normalized,
    )
  ) {
    return false;
  }
  return /(?:online|offline|lte|4g|5g|3g|2g|wifi|wi-fi|cellular|mobile_data|ethernet|airplane|weak|degraded|disconnected|reconnected|recovered|restored|network|連網|線上|離線|弱網|網路)/.test(
    normalized,
  );
}

function isValidOsPermissionState(value: unknown): boolean {
  if (isPlaceholderValue(value) || isErasedOrRedactedLiteral(value)) {
    return false;
  }
  const trimmed = (value as string).trim();
  const normalized = trimmed.toLowerCase();
  if (
    trimmed.length < 4 ||
    DUMMY_REFERENCE_TOKENS.has(normalized) ||
    /^(.)\1+$/.test(trimmed)
  ) {
    return false;
  }
  const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const distinctAlphaNum = new Set(normalized.replace(/[^a-z0-9]/g, "")).size;
  if (distinctAlphaNum < 2 && cjkCount < 2) {
    return false;
  }
  const hasPermissionStatus =
    /(?:grant(?:ed)?|allow(?:ed|s)?|always|while_using|when_in_use|authorized|regranted|enabled|denied|revoked|restricted|prompt(?:ed)?|授權|允許|開啟|啟用|拒絕|撤銷)/.test(
      normalized,
    );
  const hasPermissionDomainOrContext =
    /(?:location|gps|camera|notification|push|permission|perm|always|while_using|when_in_use|foreground|background|定位|相機|通知|權限)/.test(
      normalized,
    );
  return hasPermissionStatus && hasPermissionDomainOrContext;
}

function isKnownHistoricalErroredBuildId(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (KNOWN_HISTORICAL_ERRORED_BUILD_IDS as readonly string[]).includes(value)
  );
}

function isValidSha40(value: unknown): value is string {
  return (
    typeof value === "string" &&
    SHA40_REGEX.test(value) &&
    !/^0{40}$/.test(value)
  );
}

function isValidSha64(value: unknown): value is string {
  return (
    typeof value === "string" &&
    SHA64_REGEX.test(value) &&
    !/^0{64}$/.test(value)
  );
}

function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value);
}

export function parseUtcTimestampUs(value: unknown): bigint | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = ISO_UTC_REGEX.exec(value);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? "";
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  if (!Number.isFinite(ms)) {
    return null;
  }
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  const micros = BigInt(fracRaw.padEnd(6, "0"));
  return BigInt(ms) * 1000n + micros;
}

function isAllowedRedactedValue(value: unknown): boolean {
  if (typeof value === "string") {
    return /^\[REDACTED(?:_[A-Z0-9_]+)?\]$/.test(value.trim());
  }
  if (Array.isArray(value)) {
    return value.every(
      (item) =>
        typeof item === "string" &&
        /^\[REDACTED(?:_[A-Z0-9_]+)?\]$/.test(item.trim()),
    );
  }
  return false;
}

/**
 * Redacts PII, credentials, URLs, device identifiers, push tokens, and GPS coordinates.
 */
function findTopLevelJsonSpans(
  text: string,
  maxSpans = 32,
): Array<{ start: number; end: number; parsed: unknown }> {
  const spans: Array<{ start: number; end: number; parsed: unknown }> = [];
  let i = 0;
  while (i < text.length && spans.length < maxSpans) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") {
      i += 1;
      continue;
    }
    const stack: string[] = [ch === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i + 1; j < text.length; j += 1) {
      const c = text[j]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === "\\") {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === "{") {
        stack.push("}");
      } else if (c === "[") {
        stack.push("]");
      } else if (c === "}" || c === "]") {
        if (stack[stack.length - 1] !== c) {
          break;
        }
        stack.pop();
        if (stack.length === 0) {
          end = j + 1;
          break;
        }
      }
    }
    if (end !== -1) {
      const candidate = text.slice(i, end);
      if (
        ch === "[" &&
        !/^\[\s*(?:\{|\[|"|-?\d|true\b|false\b|null\b|\])/.test(candidate)
      ) {
        i += 1;
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (isRecord(parsed) || Array.isArray(parsed)) {
          spans.push({ start: i, end, parsed });
          i = end;
          continue;
        }
      } catch {
        // Not valid JSON; advance past opening bracket.
      }
    }
    i += 1;
  }
  return spans;
}

function redactDriverEvidenceTextInternal(
  input: string,
  jsonDepth: number,
): string {
  if (typeof input !== "string" || !input) {
    return input;
  }
  let result = input;
  if (jsonDepth < 4) {
    const trimmed = result.trim();
    if (looksLikeStructuredJson(trimmed)) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed) || Array.isArray(parsed)) {
          const redactedObj = redactDriverEvidenceObjectInternal(
            parsed,
            jsonDepth + 1,
          );
          const redactedJson = JSON.stringify(redactedObj);
          if (redactedJson !== JSON.stringify(parsed)) {
            result = redactedJson;
          }
        }
      } catch {
        // Fall through to inline span and regex redaction.
      }
    } else if (result.includes("{") || result.includes("[")) {
      const spans = findTopLevelJsonSpans(result);
      if (spans.length > 0) {
        let updated = result;
        for (let idx = spans.length - 1; idx >= 0; idx -= 1) {
          const span = spans[idx]!;
          const redactedObj = redactDriverEvidenceObjectInternal(
            span.parsed,
            jsonDepth + 1,
          );
          const redactedJson = JSON.stringify(redactedObj);
          if (redactedJson !== JSON.stringify(span.parsed)) {
            updated =
              updated.slice(0, span.start) +
              redactedJson +
              updated.slice(span.end);
          }
        }
        result = updated;
      }
    }
  }
  result = result.replace(FORBIDDEN_RAW_URL_GLOBAL_REGEX, "[REDACTED_URL]");
  result = result.replace(
    FORBIDDEN_NAVIGATION_URI_GLOBAL_REGEX,
    "[REDACTED_URL]",
  );
  result = result.replace(
    FORBIDDEN_NAV_QUERY_COORD_GLOBAL_REGEX,
    (_m, prefix: string) => `${prefix}[REDACTED_COORDINATES]`,
  );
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
    FORBIDDEN_AUTH_HEADER_GLOBAL_REGEX,
    (_m, prefix: string) => `${prefix}[REDACTED]`,
  );
  result = result.replace(
    FORBIDDEN_BEARER_TOKEN_GLOBAL_REGEX,
    "Bearer [REDACTED_TOKEN]",
  );
  result = result.replace(
    FORBIDDEN_E164_PHONE_GLOBAL_REGEX,
    "[REDACTED_PHONE]",
  );
  result = result.replace(
    FORBIDDEN_TAIWAN_MOBILE_INLINE_GLOBAL_REGEX,
    "[REDACTED_PHONE]",
  );
  result = result.replace(
    FORBIDDEN_TAIWAN_LANDLINE_INLINE_GLOBAL_REGEX,
    "[REDACTED_PHONE]",
  );
  const arraySecretSpans = findArrayLabeledSecretSpans(result);
  for (let i = arraySecretSpans.length - 1; i >= 0; i -= 1) {
    const span = arraySecretSpans[i]!;
    result = `${result.slice(0, span.start)}"[REDACTED]"${result.slice(span.end)}`;
  }
  const outsideTableHeader = (span: { start: number; end: number }) =>
    !findSosQueueTableSpans(result, true).some(
      (header) => span.start < header.end && span.end > header.start,
    );
  const sosInlineSpans = [
    ...findSosRecipientInlineLabelSpans(result),
    ...findSosSubtitleSpans(result),
    ...findSosQueueTableSpans(result),
  ]
    .filter(outsideTableHeader)
    .sort((a, b) => a.start - b.start);
  for (let i = sosInlineSpans.length - 1; i >= 0; i -= 1) {
    const span = sosInlineSpans[i]!;
    result = `${result.slice(0, span.start)}[REDACTED]${result.slice(span.end)}`;
  }
  const quotedSecretSpans =
    findQuotedLabeledSecretSpans(result).filter(outsideTableHeader);
  for (let i = quotedSecretSpans.length - 1; i >= 0; i -= 1) {
    const span = quotedSecretSpans[i]!;
    result = `${result.slice(0, span.start)}[REDACTED]${result.slice(span.end)}`;
  }
  const unquotedSecretSpans =
    findUnquotedLabeledSecretSpans(result).filter(outsideTableHeader);
  for (let i = unquotedSecretSpans.length - 1; i >= 0; i -= 1) {
    const span = unquotedSecretSpans[i]!;
    result = `${result.slice(0, span.start)}[REDACTED]${result.slice(span.end)}`;
  }
  result = result.replace(
    FORBIDDEN_LABELED_GPS_COORD_GLOBAL_REGEX,
    (_m, prefix: string, _val: string, suffix: string) =>
      `${prefix}[REDACTED_COORDINATES]${suffix}`,
  );
  result = result.replace(
    FORBIDDEN_CJK_LABELED_GPS_COORD_GLOBAL_REGEX,
    (_m, prefix: string, _val: string, suffix: string) =>
      `${prefix}[REDACTED_COORDINATES]${suffix}`,
  );
  result = result.replace(
    FORBIDDEN_LABELED_COORDINATES_ARRAY_GLOBAL_REGEX,
    (_m, prefix: string) => `${prefix}[REDACTED_COORDINATES]`,
  );
  result = result.replace(
    FORBIDDEN_GPS_COORDS_REGEX,
    (_full, leading: string) => `${leading}[REDACTED_COORDINATES]`,
  );
  result = redactPii(result);
  return result;
}

/**
 * Redacts PII, credentials, URLs, device identifiers, push tokens, and GPS coordinates.
 */
export function redactDriverEvidenceText(input: string): string {
  return redactDriverEvidenceTextInternal(input, 0);
}

function redactDriverEvidenceObjectInternal<T>(
  value: T,
  jsonDepth: number,
  parentNormalizedKey: string | null = null,
  parentRecord: Record<string, unknown> | null = null,
): T {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return redactDriverEvidenceTextInternal(value, jsonDepth) as unknown as T;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactDriverEvidenceObjectInternal(
        item,
        jsonDepth,
        parentNormalizedKey,
        parentRecord,
      ),
    ) as unknown as T;
  }
  if (isRecord(value)) {
    const kvHits = classifyKvPairSensitiveValues(value, parentRecord);
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      if (kvHits.has(key)) {
        out[key] = "[REDACTED]";
        continue;
      }
      const normalizedKey = normalizeSensitiveKeyName(key);
      if (
        isForbiddenSensitiveKeyInContext(
          normalizedKey,
          parentNormalizedKey,
          value,
          val,
        )
      ) {
        out[key] =
          val === null || val === undefined || isAllowedRedactedValue(val)
            ? val
            : "[REDACTED]";
      } else {
        out[key] = redactDriverEvidenceObjectInternal(
          val,
          jsonDepth,
          normalizedKey,
          value,
        );
      }
    }
    return out as T;
  }
  return value;
}

/**
 * Deep-clones and redacts sensitive fields/values across structured evidence objects.
 */
export function redactDriverEvidenceObject<T>(value: T): T {
  return redactDriverEvidenceObjectInternal(value, 0);
}

function scanStringForLeaks(
  text: string,
  fieldPath: string,
  findings: SensitiveLeakFinding[],
): void {
  UUID_INLINE_GLOBAL_REGEX.lastIndex = 0;
  const textWithoutUuids = text.replace(UUID_INLINE_GLOBAL_REGEX, " ");
  const checks: Array<[RegExp, string, string]> = [
    [FORBIDDEN_RAW_URL_REGEX, "raw_url", text],
    [FORBIDDEN_NAVIGATION_URI_REGEX, "raw_navigation_url", text],
    [FORBIDDEN_NAV_QUERY_COORD_REGEX, "raw_gps_coordinates", text],
    [FORBIDDEN_SIGNED_PARAM_REGEX, "signed_url_credential", text],
    [FORBIDDEN_PRIVATE_KEY_REGEX, "private_key", text],
    [FORBIDDEN_JWT_REGEX, "jwt_token", text],
    [FORBIDDEN_EXPO_PUSH_REGEX, "expo_push_token", text],
    [FORBIDDEN_FCM_TOKEN_REGEX, "fcm_push_token", text],
    [FORBIDDEN_APPLE_UDID_REGEX, "apple_udid", text],
    [FORBIDDEN_E164_PHONE_REGEX, "e164_phone", text],
    [
      FORBIDDEN_TAIWAN_MOBILE_INLINE_REGEX,
      "taiwan_mobile_phone",
      textWithoutUuids,
    ],
    [
      FORBIDDEN_TAIWAN_LANDLINE_INLINE_REGEX,
      "taiwan_landline_phone",
      textWithoutUuids,
    ],
    [FORBIDDEN_EMAIL_INLINE_REGEX, "email_address", text],
    [FORBIDDEN_ROC_ID_INLINE_REGEX, "roc_national_id", textWithoutUuids],
    [FORBIDDEN_CARD_INLINE_REGEX, "card_number", textWithoutUuids],
    [FORBIDDEN_AUTH_HEADER_REGEX, "authorization_header", text],
    [FORBIDDEN_BEARER_TOKEN_REGEX, "bearer_token", text],
    [FORBIDDEN_LABELED_GPS_COORD_REGEX, "raw_gps_coordinates", text],
    [FORBIDDEN_CJK_LABELED_GPS_COORD_REGEX, "raw_gps_coordinates", text],
    [FORBIDDEN_LABELED_COORDINATES_ARRAY_REGEX, "raw_gps_coordinates", text],
  ];

  for (const [regex, category, targetText] of checks) {
    if (regex.test(targetText)) {
      findings.push({
        code: "SENSITIVE_DATA_LEAK",
        path: fieldPath,
        category,
      });
    }
  }
  const outsideHeader = (span: { start: number; end: number }) =>
    !findSosQueueTableSpans(text, true).some(
      (header) => span.start < header.end && span.end > header.start,
    );
  if (
    findArrayLabeledSecretSpans(text).some(outsideHeader) ||
    findQuotedLabeledSecretSpans(text).some(outsideHeader) ||
    findUnquotedLabeledSecretSpans(text).some(outsideHeader) ||
    findSosRecipientInlineLabelSpans(text).some(outsideHeader) ||
    findSosSubtitleSpans(text).some(outsideHeader) ||
    findSosQueueTableSpans(text).length > 0
  ) {
    findings.push({
      code: "SENSITIVE_DATA_LEAK",
      path: fieldPath,
      category: "labeled_device_or_auth_secret",
    });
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

  const visit = (
    node: unknown,
    nodePath: string,
    jsonDepth: number,
    parentNormalizedKey: string | null = null,
    parentRecord: Record<string, unknown> | null = null,
  ): void => {
    if (node === null || node === undefined) {
      return;
    }
    if (typeof node === "string") {
      scanStringForLeaks(node, nodePath, findings);
      if (jsonDepth < 4) {
        const trimmed = node.trim();
        if (looksLikeStructuredJson(trimmed)) {
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (isRecord(parsed) || Array.isArray(parsed)) {
              visit(parsed, nodePath, jsonDepth + 1, null, null);
            }
          } catch {
            // Malformed JSON strings are rejected by structured observation checks.
          }
        } else if (node.includes("{") || node.includes("[")) {
          for (const span of findTopLevelJsonSpans(node)) {
            visit(span.parsed, nodePath, jsonDepth + 1, null, null);
          }
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visit(
          node[i],
          `${nodePath}[${i}]`,
          jsonDepth,
          parentNormalizedKey,
          parentRecord,
        );
      }
      return;
    }
    if (isRecord(node)) {
      const kvHits = classifyKvPairSensitiveValues(node, parentRecord);
      for (const [key, val] of Object.entries(node)) {
        const keyLeaks: SensitiveLeakFinding[] = [];
        scanStringForLeaks(key, `${nodePath}.[REDACTED_KEY]`, keyLeaks);
        findings.push(...keyLeaks);

        const childPath =
          SAFE_OBJECT_KEY_REGEX.test(key) && keyLeaks.length === 0
            ? `${nodePath}.${key}`
            : `${nodePath}.[REDACTED_KEY]`;

        const kvCategory = kvHits.get(key);
        if (kvCategory !== undefined) {
          findings.push({
            code: "SENSITIVE_DATA_LEAK",
            path: childPath,
            category: kvCategory,
          });
          continue;
        }

        const normalizedKey = normalizeSensitiveKeyName(key);
        if (
          isForbiddenSensitiveKeyInContext(
            normalizedKey,
            parentNormalizedKey,
            node,
            val,
          )
        ) {
          if (
            val !== null &&
            val !== undefined &&
            !isAllowedRedactedValue(val)
          ) {
            findings.push({
              code: "SENSITIVE_DATA_LEAK",
              path: childPath,
              category: `forbidden_key:${normalizedKey}`,
            });
          }
          continue;
        }
        visit(val, childPath, jsonDepth, normalizedKey, node);
      }
    }
  };

  visit(value, safeRootPath, 0);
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
  const initialGates = computeGateStatuses(errors, unverifiedItems);
  const effectiveUnverified: UnverifiedItem[] = [...unverifiedItems];
  for (const key of ORIGINAL_REQUIRED_ACCEPTANCE_KEYS) {
    if (initialGates[key] === "pass") {
      effectiveUnverified.push({
        code: "EVALUATION_ABORTED_BEFORE_GATE_CHECK",
        gate: key,
        path: "$",
        message: `Gate ${key} was not evaluated because bundle or receipt loading failed early.`,
        blocksLiveAcceptance: true,
      });
    }
  }
  const gates = computeGateStatuses(errors, effectiveUnverified);
  return {
    originalTaskId: ORIGINAL_TASK_ID,
    devTaskId: DEV_TASK_ID,
    structuralValid: false,
    passed: false,
    liveAcceptanceEligible: false,
    canAutoRecordAcceptance: false,
    gates,
    versions: {
      artifactSourceSha: null,
      checkerSha: null,
      observedRuntimeSha: null,
      liveCandidateSha: null,
      observedBackendVersion: null,
    },
    errors,
    unverifiedItems: effectiveUnverified,
    sensitiveLeaks,
    offlineVerificationBoundaries: buildOfflineBoundaries(),
  };
}

function inspectEvidenceProvenance(
  node: unknown,
  rootPath: string,
  requireLiveOriginAtRoot: boolean,
  pushError: (
    code: string,
    gate: OriginalAcceptanceKey | "bundle",
    fieldPath: string,
    message: string,
  ) => void,
  attachmentReadback?: unknown,
): void {
  const visit = (cur: unknown, curPath: string, isRoot: boolean): void => {
    if (typeof cur === "string") {
      const trimmed = cur.trim();
      if (looksLikeStructuredJson(trimmed)) {
        try {
          const parsedJson: unknown = JSON.parse(trimmed);
          visit(parsedJson, curPath, false);
        } catch {
          // Malformed JSON strings are rejected by structured observation/artifact checks.
        }
      } else if (trimmed.includes("{") || trimmed.includes("[")) {
        for (const span of findTopLevelJsonSpans(trimmed)) {
          visit(span.parsed, curPath, false);
        }
      }
      return;
    }
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) {
        visit(cur[i], `${curPath}[${i}]`, false);
      }
      return;
    }
    if (!isRecord(cur)) {
      return;
    }
    // Only the hashed artifact's server_readback is checked against the
    // screen and instruction. A scenario or history cannot supply another.
    if (
      cur !== attachmentReadback &&
      ("ops_action" in cur || "opsAction" in cur)
    ) {
      pushError(
        "UNEXPECTED_OPS_READBACK",
        "background_offline_sos_evidence",
        curPath,
        "An operations readback must be inside the referenced attachment's server_readback.",
      );
    }
    for (const synKey of ["isSynthetic", "is_synthetic"] as const) {
      if (synKey in cur && cur[synKey] !== undefined) {
        const val = cur[synKey];
        if (typeof val !== "boolean") {
          pushError(
            "INVALID_SYNTHETIC_FLAG_TYPE",
            "bundle",
            `${curPath}.${synKey}`,
            `${synKey} must be a boolean when provided.`,
          );
        } else if (val === true) {
          pushError(
            "SYNTHETIC_EVIDENCE_REJECTED",
            "bundle",
            `${curPath}.${synKey}`,
            "Synthetic or offline-simulated fixtures cannot satisfy live physical-device verification.",
          );
        }
      }
    }
    for (const offKey of ["offlineSimulation", "offline_simulation"] as const) {
      if (offKey in cur && cur[offKey] !== undefined) {
        const val = cur[offKey];
        if (typeof val !== "boolean") {
          pushError(
            "INVALID_OFFLINE_SIMULATION_FLAG_TYPE",
            "bundle",
            `${curPath}.${offKey}`,
            `${offKey} must be a boolean when provided.`,
          );
        } else if (val === true) {
          pushError(
            "SYNTHETIC_EVIDENCE_REJECTED",
            "bundle",
            `${curPath}.${offKey}`,
            "Synthetic or offline-simulated fixtures cannot satisfy live physical-device verification.",
          );
        }
      }
    }
    const nonPhysKey = findNonPhysicalDeviceFlagKey(cur);
    if (nonPhysKey !== null) {
      pushError(
        "NON_PHYSICAL_DEVICE_REJECTED",
        "authorized_android_ios_devices",
        `${curPath}.${nonPhysKey}`,
        "Simulator/emulator or non-physical device flags cannot satisfy physical-device verification.",
      );
    }
    let hasAnyOrigin = false;
    for (const originKey of ["evidenceOrigin", "evidence_origin"] as const) {
      if (originKey in cur && cur[originKey] !== undefined) {
        hasAnyOrigin = true;
        if (cur[originKey] !== "physical_device_live") {
          pushError(
            "NON_LIVE_EVIDENCE_REJECTED",
            "bundle",
            `${curPath}.${originKey}`,
            'evidenceOrigin must equal "physical_device_live".',
          );
        }
      }
    }
    if (isRoot && requireLiveOriginAtRoot && !hasAnyOrigin) {
      pushError(
        "NON_LIVE_EVIDENCE_REJECTED",
        "bundle",
        `${curPath}.evidenceOrigin`,
        'evidenceOrigin must equal "physical_device_live".',
      );
    }
    for (const [key, val] of Object.entries(cur)) {
      const childPath = SAFE_OBJECT_KEY_REGEX.test(key)
        ? `${curPath}.${key}`
        : `${curPath}.[REDACTED_KEY]`;
      visit(val, childPath, false);
    }
  };

  visit(node, rootPath, true);
}

interface ScenarioDetailValidationContext {
  compositeKey: string;
  scenarioPath: string;
  taskRef: string;
  utcStartUs: bigint | null;
  utcEndUs: bigint | null;
  devWindowStartUs: bigint | null;
  devWindowEndUs: bigint | null;
  isolatedSosRecipientRef: string;
  metaTsUs?: bigint | null | undefined;
  expectedNavAcceptedAtUs?: bigint | null | undefined;
  expectedSosTimeline?: SosTimelineContext | undefined;
  expectedPushDeliveredAtUs?: bigint | null | undefined;
  expectedPushReceivedAtUs?: bigint | null | undefined;
  expectedBindingMeta?:
    | {
        platform: NativePlatform;
        deviceAlias: string;
        scenario: LifecycleScenarioName;
        sourceSha: string | null;
        observedRuntimeSha: string | null;
        os: string;
        buildReceiptRef: string;
        syntheticTaskEventRef: string;
        liveCandidateSha: string | null;
        isolatedSosRecipientRef?: string | null | undefined;
      }
    | undefined;
  pushError: (
    code: string,
    gate: OriginalAcceptanceKey | "bundle",
    fieldPath: string,
    message: string,
  ) => void;
}

function validateScenarioDetail(
  scenarioName: LifecycleScenarioName,
  rawContainer: Record<string, unknown>,
  ctx: ScenarioDetailValidationContext,
): { pushEventId: string | null; sosEventId: string | null } {
  const {
    compositeKey,
    scenarioPath: sPath,
    taskRef,
    utcStartUs,
    utcEndUs,
    devWindowStartUs,
    devWindowEndUs,
    isolatedSosRecipientRef,
    metaTsUs = null,
    expectedBindingMeta,
    pushError,
  } = ctx;
  let pushEventId: string | null = null;
  let sosEventId: string | null = null;

  const sharedDetailKey = SCENARIO_DETAIL_KEY_MAP[scenarioName];
  for (const [snakeDetailKey, camelDetailKey] of SCENARIO_DETAIL_KEY_PAIRS) {
    const hasSnake =
      snakeDetailKey in rawContainer &&
      rawContainer[snakeDetailKey] !== undefined;
    const hasCamel =
      camelDetailKey in rawContainer &&
      rawContainer[camelDetailKey] !== undefined;
    if (!hasSnake && !hasCamel) {
      continue;
    }
    if (snakeDetailKey !== sharedDetailKey) {
      pushError(
        "UNEXPECTED_SCENARIO_DETAIL_KEY",
        "background_offline_sos_evidence",
        `${sPath}.${hasSnake ? snakeDetailKey : camelDetailKey}`,
        `Scenario ${compositeKey} contains unexpected detail key "${hasSnake ? snakeDetailKey : camelDetailKey}".`,
      );
      continue;
    }
    if (
      hasSnake &&
      hasCamel &&
      stableStringify(rawContainer[snakeDetailKey]) !==
        stableStringify(rawContainer[camelDetailKey])
    ) {
      pushError(
        "CONFLICTING_SCENARIO_DETAIL_ALIAS",
        "background_offline_sos_evidence",
        `${sPath}.${camelDetailKey}`,
        `Scenario ${compositeKey} ${camelDetailKey} contradicts ${snakeDetailKey}.`,
      );
    }
    if (hasCamel && !isRecord(rawContainer[camelDetailKey])) {
      pushError(
        "CONFLICTING_SCENARIO_DETAIL_ALIAS",
        "background_offline_sos_evidence",
        `${sPath}.${camelDetailKey}`,
        `Scenario ${compositeKey} ${camelDetailKey} must be a structured object.`,
      );
    }
  }
  const sharedDetailObj = isRecord(rawContainer[sharedDetailKey])
    ? rawContainer[sharedDetailKey]
    : null;
  if (sharedDetailObj) {
    if (
      ("error" in sharedDetailObj &&
        sharedDetailObj.error !== null &&
        sharedDetailObj.error !== undefined &&
        sharedDetailObj.error !== false) ||
      hasErrorHttpStatusCode(sharedDetailObj)
    ) {
      pushError(
        "SCENARIO_DETAIL_NEGATIVE_FLAG",
        "background_offline_sos_evidence",
        `${sPath}.${sharedDetailKey}`,
        `Scenario ${compositeKey} ${sharedDetailKey} reports API error envelope or error status code.`,
      );
    }
    const detailTargets: Record<string, unknown>[] = [sharedDetailObj];
    if (scenarioName === "permissions_denied_and_regranted") {
      for (const perm of REQUIRED_PERMISSIONS) {
        if (isRecord(sharedDetailObj[perm])) {
          detailTargets.push(sharedDetailObj[perm]);
        }
      }
    }
    for (const dTarget of detailTargets) {
      if (expectedBindingMeta) {
        const metaMismatch = findScenarioBindingMetadataMismatch(
          dTarget,
          expectedBindingMeta,
        );
        if (metaMismatch !== null) {
          pushError(
            "SCENARIO_DETAIL_METADATA_MISMATCH",
            "background_offline_sos_evidence",
            `${sPath}.${sharedDetailKey}`,
            `Scenario ${compositeKey} ${sharedDetailKey} has mismatched metadata (${metaMismatch}).`,
          );
        }
      }
      const objFlagIssue = inspectNegativeOrNonPhysicalObjectFlags(dTarget, {
        checkStatus: true,
        checkOutcome: true,
      });
      if (objFlagIssue !== null) {
        pushError(
          "SCENARIO_DETAIL_NEGATIVE_FLAG",
          "background_offline_sos_evidence",
          `${sPath}.${sharedDetailKey}`,
          `Scenario ${compositeKey} ${sharedDetailKey} reports negative or non-physical flag (${objFlagIssue}).`,
        );
      }
      const detailFlagIssue = inspectNegativeScenarioDetailFlags(dTarget);
      if (detailFlagIssue !== null) {
        pushError(
          "SCENARIO_DETAIL_NEGATIVE_FLAG",
          "background_offline_sos_evidence",
          `${sPath}.${sharedDetailKey}`,
          `Scenario ${compositeKey} ${sharedDetailKey} reports contradictory detail flag (${detailFlagIssue}).`,
        );
      }
    }
  }

  switch (scenarioName) {
    case "permissions_denied_and_regranted": {
      const detail = isRecord(rawContainer.permissions_detail)
        ? rawContainer.permissions_detail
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
        if (!isStrictPermissionEntryValid(detail[perm])) {
          pushError(
            "INCOMPLETE_PERMISSION_MATRIX",
            "background_offline_sos_evidence",
            `${sPath}.permissions_detail.${perm}`,
            `Scenario ${compositeKey} must prove both denied_observed and regranted_observed for ${perm}.`,
          );
        }
      }
      if (
        "permissions" in rawContainer &&
        rawContainer.permissions !== undefined &&
        !isStrictPermissionMatrixValid(rawContainer.permissions)
      ) {
        pushError(
          "INCOMPLETE_PERMISSION_MATRIX",
          "background_offline_sos_evidence",
          `${sPath}.permissions`,
          `Scenario ${compositeKey} permissions copy is incomplete or contradictory.`,
        );
      }
      if (
        REQUIRED_PERMISSIONS.some(
          (perm) => perm in rawContainer && rawContainer[perm] !== undefined,
        ) &&
        !REQUIRED_PERMISSIONS.every((perm) =>
          isStrictPermissionEntryValid(rawContainer[perm]),
        )
      ) {
        pushError(
          "INCOMPLETE_PERMISSION_MATRIX",
          "background_offline_sos_evidence",
          sPath,
          `Scenario ${compositeKey} top-level permission entries are incomplete or contradictory.`,
        );
      }
      break;
    }
    case "auth_and_keyboard_input": {
      const detail = isRecord(rawContainer.auth_keyboard_detail)
        ? rawContainer.auth_keyboard_detail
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
      const detail = isRecord(rawContainer.navigation_detail)
        ? rawContainer.navigation_detail
        : null;
      const acceptedStatus =
        detail && typeof detail.accepted_task_status === "string"
          ? detail.accepted_task_status.trim().toLowerCase()
          : "";
      const acceptedAtUs = detail
        ? parseUtcTimestampUs(detail.accepted_at_utc)
        : null;
      const aliasAcceptedInvalid =
        detail !== null &&
        (["acceptedAt", "accepted_at", "acceptedAtUtc"] as const).some((k) => {
          if (!(k in detail) || detail[k] === undefined) {
            return false;
          }
          const parsedAlias = parseUtcTimestampUs(detail[k]);
          return parsedAlias === null || parsedAlias !== acceptedAtUs;
        });
      if (
        !detail ||
        detail.order_accepted_observed !== true ||
        !ACCEPTED_DRIVER_TASK_STATUS_SET.has(acceptedStatus) ||
        acceptedAtUs === null ||
        aliasAcceptedInvalid ||
        (utcStartUs !== null && acceptedAtUs < utcStartUs) ||
        (utcEndUs !== null && acceptedAtUs > utcEndUs) ||
        (devWindowStartUs !== null && acceptedAtUs < devWindowStartUs) ||
        (devWindowEndUs !== null && acceptedAtUs > devWindowEndUs) ||
        (metaTsUs !== null && acceptedAtUs > metaTsUs) ||
        (ctx.expectedNavAcceptedAtUs != null &&
          acceptedAtUs !== ctx.expectedNavAcceptedAtUs)
      ) {
        pushError(
          "ORDER_ACCEPTANCE_NOT_PROVEN",
          "background_offline_sos_evidence",
          `${sPath}.navigation_detail`,
          `Scenario ${compositeKey} must prove actual order acceptance with accepted_task_status in [${ACCEPTED_DRIVER_TASK_STATUSES.join(", ")}] and accepted_at_utc inside the scenario/device window.`,
        );
      }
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
      const detail = isRecord(rawContainer.proof_detail)
        ? rawContainer.proof_detail
        : null;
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
      if (
        detail &&
        (("proof" in detail && detail.proof !== undefined) ||
          ("photos" in detail && detail.photos !== undefined) ||
          ("proofRequirements" in detail &&
            detail.proofRequirements !== undefined) ||
          ("proof_requirements" in detail &&
            detail.proof_requirements !== undefined))
      ) {
        const requireDetailProof =
          ("proof" in detail && detail.proof !== undefined) ||
          ("photos" in detail && detail.photos !== undefined);
        const detailProofIssue = validateStructuredProofPayload(
          detail,
          detail,
          [detail],
          requireDetailProof,
        );
        if (detailProofIssue !== null) {
          pushError(
            "INVALID_PROOF_DETAIL_PAYLOAD",
            "background_offline_sos_evidence",
            `${sPath}.proof_detail`,
            `Scenario ${compositeKey} proof_detail contains invalid proof payload (${detailProofIssue}).`,
          );
        }
      }
      break;
    }
    case "foreground_background_lockscreen": {
      const detail = isRecord(rawContainer.lifecycle_detail)
        ? rawContainer.lifecycle_detail
        : null;
      if (
        detail &&
        detail.claimed_continuous_tracking_while_killed !== undefined &&
        detail.claimed_continuous_tracking_while_killed !== false
      ) {
        pushError(
          "INVALID_PROCESS_KILL_TRACKING_CLAIM",
          "background_offline_sos_evidence",
          `${sPath}.lifecycle_detail.claimed_continuous_tracking_while_killed`,
          `Scenario ${compositeKey} claimed_continuous_tracking_while_killed must be false when provided.`,
        );
      }
      if (
        !detail ||
        detail.foreground_observed !== true ||
        detail.background_or_lockscreen_observed !== true ||
        !isValidLifecycleNetworkState(detail.network_state) ||
        !isValidOsPermissionState(detail.os_permission_state) ||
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
      const detail = isRecord(rawContainer.lifecycle_detail)
        ? rawContainer.lifecycle_detail
        : null;
      if (
        detail &&
        detail.claimed_continuous_tracking_while_killed !== undefined &&
        detail.claimed_continuous_tracking_while_killed !== false
      ) {
        pushError(
          "INVALID_PROCESS_KILL_TRACKING_CLAIM",
          "background_offline_sos_evidence",
          `${sPath}.lifecycle_detail.claimed_continuous_tracking_while_killed`,
          `Scenario ${compositeKey} claimed_continuous_tracking_while_killed must be false when provided.`,
        );
      }
      if (!detail || !isValidWeakNetworkRecoveryState(detail.network_state)) {
        pushError(
          "INVALID_OFFLINE_NETWORK_STATE",
          "background_offline_sos_evidence",
          `${sPath}.lifecycle_detail.network_state`,
          `Scenario ${compositeKey} network_state must show weak-network/offline transition followed by recovery (cannot be online_only or unrecovered/pending).`,
        );
      }
      if (
        !detail ||
        !isValidOsPermissionState(detail.os_permission_state) ||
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
      const detail = isRecord(rawContainer.lifecycle_detail)
        ? rawContainer.lifecycle_detail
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
        !isValidLifecycleNetworkState(detail.network_state) ||
        !isValidOsPermissionState(detail.os_permission_state) ||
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
      const detail = isRecord(rawContainer.lifecycle_detail)
        ? rawContainer.lifecycle_detail
        : null;
      if (
        detail &&
        detail.claimed_continuous_tracking_while_killed !== undefined &&
        detail.claimed_continuous_tracking_while_killed !== false
      ) {
        pushError(
          "INVALID_PROCESS_KILL_TRACKING_CLAIM",
          "background_offline_sos_evidence",
          `${sPath}.lifecycle_detail.claimed_continuous_tracking_while_killed`,
          `Scenario ${compositeKey} cannot claim continuous tracking across a device reboot.`,
        );
      }
      if (
        !detail ||
        !isValidLifecycleNetworkState(detail.network_state) ||
        !isValidOsPermissionState(detail.os_permission_state) ||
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
      const detail = isRecord(rawContainer.push_detail)
        ? rawContainer.push_detail
        : null;
      if (detail) {
        for (const [camelKey, snakeKey, errCode] of [
          ["driverId", "driver_id", "INVALID_PUSH_DRIVER_ID"],
          ["deviceId", "device_id", "INVALID_PUSH_DEVICE_ID"],
          ["bindingId", "binding_id", "INVALID_PUSH_BINDING_ID"],
        ] as const) {
          const hasCamel = camelKey in detail && detail[camelKey] !== undefined;
          const hasSnake = snakeKey in detail && detail[snakeKey] !== undefined;
          if (!hasCamel && !hasSnake) {
            continue;
          }
          if (hasCamel && hasSnake && detail[camelKey] !== detail[snakeKey]) {
            pushError(
              errCode,
              "background_offline_sos_evidence",
              `${sPath}.push_detail.${snakeKey}`,
              `Scenario ${compositeKey} push_detail.${snakeKey} and ${camelKey} disagree.`,
            );
            continue;
          }
          const rawFieldVal = hasCamel ? detail[camelKey] : detail[snakeKey];
          if (
            !isValidReferenceId(rawFieldVal, { allowSyntheticTaskPrefix: true })
          ) {
            pushError(
              errCode,
              "background_offline_sos_evidence",
              `${sPath}.push_detail.${hasCamel ? camelKey : snakeKey}`,
              `Scenario ${compositeKey} push_detail.${hasCamel ? camelKey : snakeKey} must be a non-empty valid reference ID.`,
            );
          }
        }
      }
      const pushId =
        detail && isNonEmptyString(detail.push_event_id)
          ? detail.push_event_id.trim()
          : "";
      if (
        !detail ||
        !isValidReferenceId(pushId, { allowSyntheticTaskPrefix: true }) ||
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
        for (const [camelKey, snakeKey] of [
          ["deliveryStatus", "delivery_status"],
          ["pushStatus", "push_status"],
        ] as const) {
          if (
            camelKey in detail &&
            snakeKey in detail &&
            detail[camelKey] !== undefined &&
            detail[snakeKey] !== undefined &&
            detail[camelKey] !== detail[snakeKey]
          ) {
            pushError(
              "INCOMPLETE_PUSH_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.push_detail.${snakeKey}`,
              `Scenario ${compositeKey} push_detail.${snakeKey} and ${camelKey} disagree.`,
            );
          }
        }
        for (const dsKey of [
          "delivery_status",
          "deliveryStatus",
          "push_status",
          "pushStatus",
        ] as const) {
          if (dsKey in detail && detail[dsKey] !== undefined) {
            const normDs =
              typeof detail[dsKey] === "string"
                ? detail[dsKey].trim().toLowerCase()
                : "";
            if (
              !normDs ||
              (!VALID_PUSH_READBACK_STATUSES.has(normDs) &&
                !CLIENT_PUSH_RECEIPT_OBSERVED_STATUSES.has(normDs) &&
                !VALID_PUSH_DOMAIN_STATUSES.has(normDs))
            ) {
              pushError(
                "INCOMPLETE_PUSH_EVIDENCE",
                "background_offline_sos_evidence",
                `${sPath}.push_detail.${dsKey}`,
                `Scenario ${compositeKey} push_detail.${dsKey} indicates push was not delivered.`,
              );
            }
          }
        }
        if ("status" in detail && detail.status !== undefined) {
          const normStatus =
            typeof detail.status === "string"
              ? detail.status.trim().toLowerCase()
              : "";
          if (
            !normStatus ||
            (!VALID_PUSH_READBACK_STATUSES.has(normStatus) &&
              !CLIENT_PUSH_RECEIPT_OBSERVED_STATUSES.has(normStatus) &&
              !VALID_STRUCTURED_PASS_OUTCOMES.has(normStatus))
          ) {
            pushError(
              "INCOMPLETE_PUSH_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.push_detail.status`,
              `Scenario ${compositeKey} push_detail.status indicates push was not delivered.`,
            );
          }
        }
        const validatePushDetailTimestamps = (
          keys: readonly string[],
          label: string,
          expectedTsUs: bigint | null | undefined,
        ) => {
          const presentKeys = keys.filter(
            (k) => k in detail && detail[k] !== undefined,
          );
          if (presentKeys.length === 0) {
            return;
          }
          const rawVals = presentKeys.map((k) => detail[k]);
          const parsedVals = rawVals.map((v) => parseUtcTimestampUs(v));
          const hasInvalid =
            new Set(rawVals).size > 1 ||
            parsedVals.some(
              (ts) =>
                ts === null ||
                !isTimestampInWindows(
                  ts,
                  utcStartUs,
                  utcEndUs,
                  devWindowStartUs,
                  devWindowEndUs,
                ) ||
                (metaTsUs !== null && ts > metaTsUs) ||
                (expectedTsUs != null && ts !== expectedTsUs),
            );
          if (hasInvalid) {
            pushError(
              "INCOMPLETE_PUSH_EVIDENCE",
              "background_offline_sos_evidence",
              `${sPath}.push_detail.${presentKeys[0]}`,
              `Scenario ${compositeKey} push_detail.${label} must be valid, consistent, and within scenario and authorized device windows.`,
            );
          }
        };
        validatePushDetailTimestamps(
          PUSH_DELIVERED_AT_KEYS,
          "delivered_at",
          ctx.expectedPushDeliveredAtUs,
        );
        validatePushDetailTimestamps(
          PUSH_RECEIVED_AT_KEYS,
          "received_at",
          ctx.expectedPushReceivedAtUs,
        );
        pushEventId = pushId;
        if (taskRef && pushId !== taskRef) {
          pushError(
            "UNCORRELATED_PUSH_EVENT_REF",
            "background_offline_sos_evidence",
            `${sPath}.push_detail.push_event_id`,
            `Scenario ${compositeKey} push_event_id must match synthetic_task_event_ref.`,
          );
        }
      }
      break;
    }
    case "offline_sos_recovery_and_settlement": {
      const detail = isRecord(rawContainer.sos_detail)
        ? rawContainer.sos_detail
        : null;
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
      if (!isValidReferenceId(sosId, { allowSyntheticTaskPrefix: true })) {
        pushError(
          "INVALID_SOS_EVENT_ID",
          "background_offline_sos_evidence",
          `${sPath}.sos_detail.sos_event_id`,
          "sos_event_id must be a concrete non-placeholder reference.",
        );
      } else {
        sosEventId = sosId;
        if (taskRef && sosId !== taskRef) {
          pushError(
            "UNCORRELATED_SOS_EVENT_REF",
            "background_offline_sos_evidence",
            `${sPath}.sos_detail.sos_event_id`,
            `Scenario ${compositeKey} sos_event_id must match synthetic_task_event_ref.`,
          );
        }
      }

      if (
        detail.isolated_recipient_authorized !== true ||
        !isValidReferenceId(detail.isolated_recipient_ref) ||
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

      const sosOfflineTargets: Record<string, unknown>[] = [
        rawContainer,
        detail,
        ...(isRecord(rawContainer.event) ? [rawContainer.event] : []),
        ...(isRecord(rawContainer.data) ? [rawContainer.data] : []),
        ...(isRecord(rawContainer.data) && isRecord(rawContainer.data.event)
          ? [rawContainer.data.event]
          : []),
        ...(isRecord(detail.event) ? [detail.event] : []),
        ...(isRecord(detail.data) ? [detail.data] : []),
        ...(isRecord(detail.data) && isRecord(detail.data.event)
          ? [detail.data.event]
          : []),
      ];
      const hasNonOfflineTrigger = sosOfflineTargets.some((target) =>
        (["offlineAtTrigger", "offline_at_trigger"] as const).some(
          (k) => k in target && target[k] !== undefined && target[k] !== true,
        ),
      );
      if (
        hasNonOfflineTrigger ||
        detail.offline_pending_observed !== true ||
        detail.recipient_unreceived_while_offline_observed !== true ||
        detail.attachment_or_status_readback_observed !== true
      ) {
        pushError(
          "INCOMPLETE_SOS_OFFLINE_PROOF",
          "background_offline_sos_evidence",
          `${sPath}.sos_detail`,
          `Scenario ${compositeKey} must prove offline pending, offline trigger, recipient unreceived while offline, and post-reconnect status/attachment readback.`,
        );
      }

      const emittedUs = parseUtcTimestampUs(detail.emitted_at_utc);
      const ingestedUs = parseUtcTimestampUs(detail.server_ingested_at_utc);
      const ackedUs = parseUtcTimestampUs(detail.recipient_acked_at_utc);
      const settledUs = parseUtcTimestampUs(detail.recipient_settled_at_utc);
      if (
        emittedUs === null ||
        ingestedUs === null ||
        ackedUs === null ||
        settledUs === null ||
        !(
          emittedUs <= ingestedUs &&
          ingestedUs <= ackedUs &&
          ackedUs <= settledUs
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
          utcStartUs !== null &&
          utcEndUs !== null &&
          (emittedUs < utcStartUs || settledUs > utcEndUs)
        ) {
          pushError(
            "SOS_TIMELINE_OUTSIDE_SCENARIO_WINDOW",
            "background_offline_sos_evidence",
            `${sPath}.sos_detail`,
            `Scenario ${compositeKey} SOS timestamps must fall within scenario [UTC_start, UTC_end].`,
          );
        }
        if (
          devWindowStartUs !== null &&
          devWindowEndUs !== null &&
          (emittedUs < devWindowStartUs || settledUs > devWindowEndUs)
        ) {
          pushError(
            "SOS_TIMELINE_OUTSIDE_AUTH_WINDOW",
            "authorized_android_ios_devices",
            `${sPath}.sos_detail`,
            `Scenario ${compositeKey} SOS timestamps fall outside authorized device window.`,
          );
        }
        if (metaTsUs !== null && settledUs > metaTsUs) {
          pushError(
            "INVALID_SOS_TIMELINE",
            "background_offline_sos_evidence",
            `${sPath}.sos_detail.recipient_settled_at_utc`,
            `Scenario ${compositeKey} SOS settled timestamp cannot exceed envelope meta timestamp.`,
          );
        }
        if (
          ctx.expectedSosTimeline &&
          ((ctx.expectedSosTimeline.emittedUs != null &&
            emittedUs !== ctx.expectedSosTimeline.emittedUs) ||
            (ctx.expectedSosTimeline.ingestedUs != null &&
              ingestedUs !== ctx.expectedSosTimeline.ingestedUs) ||
            (ctx.expectedSosTimeline.ackedUs != null &&
              ackedUs !== ctx.expectedSosTimeline.ackedUs) ||
            (ctx.expectedSosTimeline.settledUs != null &&
              settledUs !== ctx.expectedSosTimeline.settledUs))
        ) {
          pushError(
            "INVALID_SOS_TIMELINE",
            "background_offline_sos_evidence",
            `${sPath}.sos_detail`,
            `Scenario ${compositeKey} embedded sos_detail timestamps do not match canonical SOS timeline.`,
          );
        }
      }
      break;
    }
    case "post_test_cleanup": {
      const detail = isRecord(rawContainer.cleanup_detail)
        ? rawContainer.cleanup_detail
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

  return { pushEventId, sosEventId };
}

function containsOtherPlatformAliasLeak(
  rawText: string,
  scenario: LifecycleScenarioName,
  otherAlias: string,
  windowCtx?: {
    utcStartUs: bigint | null;
    utcEndUs: bigint | null;
    devWindowStartUs: bigint | null;
    devWindowEndUs: bigint | null;
  },
): boolean {
  const lowerAlias = otherAlias.toLowerCase();
  if (!rawText.toLowerCase().includes(lowerAlias)) {
    return false;
  }
  if (scenario !== "post_test_cleanup") {
    return true;
  }
  const parsedObs = tryParseStructuredJsonObservation(rawText);
  if (!parsedObs.isJsonLike || !parsedObs.valid || parsedObs.root === null) {
    return true;
  }
  const meta = extractDeviceBindingMetadata(rawText, windowCtx);
  if (!meta.isMultiBindingList) {
    return true;
  }
  const hasRevokedInCurrentWindow = meta.records.some(
    (r) => r.inCleanupWindow && r.isExplicitlyRevoked && !r.isExplicitlyActive,
  );
  if (!hasRevokedInCurrentWindow) {
    return true;
  }

  const sanitizeList = (arr: unknown[]): unknown[] =>
    arr.map((item) => {
      if (!isRecord(item)) {
        return item;
      }
      const itemMeta = extractDeviceBindingMetadata([item], windowCtx);
      const rec = itemMeta.records[0];
      if (
        rec &&
        rec.isExplicitlyRevoked &&
        !rec.isExplicitlyActive &&
        !rec.inCleanupWindow
      ) {
        const cloned = { ...item };
        delete cloned.deviceId;
        delete cloned.device_id;
        return cloned;
      }
      return item;
    });

  const payload = parsedObs.payload;
  let sanitizedRoot: unknown = parsedObs.root;
  if (Array.isArray(payload)) {
    const cleanedArr = sanitizeList(payload);
    if (isRecord(parsedObs.root) && "data" in parsedObs.root) {
      sanitizedRoot = { ...parsedObs.root, data: cleanedArr };
    } else {
      sanitizedRoot = cleanedArr;
    }
  } else if (isRecord(payload)) {
    const cleanedPayload: Record<string, unknown> = { ...payload };
    for (const key of [
      "bindings",
      "deviceBindings",
      "device_bindings",
      "items",
    ] as const) {
      const val = cleanedPayload[key];
      if (Array.isArray(val)) {
        cleanedPayload[key] = sanitizeList(val);
      }
    }
    if (isRecord(parsedObs.root) && "data" in parsedObs.root) {
      sanitizedRoot = { ...parsedObs.root, data: cleanedPayload };
    } else {
      sanitizedRoot = cleanedPayload;
    }
  }
  return JSON.stringify(sanitizedRoot).toLowerCase().includes(lowerAlias);
}

function containsCrossPlatformRefLeak(
  text: string,
  otherRefs: ReadonlySet<string>,
  ownRefs?: ReadonlySet<string>,
): string | null {
  for (const otherRef of otherRefs) {
    if (otherRef.length < 4 || ownRefs?.has(otherRef)) {
      continue;
    }
    const pattern = new RegExp(
      `(?<![A-Za-z0-9_-])${escapeRegexLiteral(otherRef)}(?![A-Za-z0-9_-])`,
      "i",
    );
    if (pattern.test(text)) {
      return otherRef;
    }
  }
  return null;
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
  inspectEvidenceProvenance(input, "$", true, pushError);
  const rootFlagIssue =
    inspectNegativeOrNonPhysicalObjectFlags(input) ??
    inspectNegativeScenarioDetailFlags(input);
  if (rootFlagIssue !== null) {
    pushError(
      "NEGATIVE_BUNDLE_FLAG",
      "bundle",
      "$",
      `Evidence bundle reports negative/non-passing flag (${rootFlagIssue}).`,
    );
  }
  if (options.buildReceiptOverride !== undefined) {
    inspectEvidenceProvenance(
      options.buildReceiptOverride,
      "$.buildReceiptOverride",
      false,
      pushError,
    );
  }

  if (!isValidReferenceId(input.buildReceiptRef)) {
    pushError(
      "INVALID_BUILD_RECEIPT_REF",
      "native_build_candidate",
      "$.buildReceiptRef",
      "buildReceiptRef must be a concrete non-placeholder reference.",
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
  const observedAtUs = vb ? parseUtcTimestampUs(vb.observedAtUtc) : null;

  let mainBrAtUs: bigint | null = null;
  let mainBrRef = "";
  const validateBackendVersionReadbackEntry = (
    rawEntry: unknown,
    entryPath: string,
    expectedAtUs: bigint | null,
  ): { atUs: bigint | null; ref: string } => {
    const br = isRecord(rawEntry) ? rawEntry : null;
    const brAtUs = br ? parseUtcTimestampUs(br.observedAtUtc) : null;
    const brRef =
      br && isValidReferenceId(br.readbackRef) ? br.readbackRef.trim() : "";
    const brSourceStatus = br
      ? classifyReadbackSource(br.source, "backend_version")
      : "invalid";
    if (brSourceStatus === "synthetic") {
      pushError(
        "SYNTHETIC_READBACK_SOURCE_REJECTED",
        "bundle",
        `${entryPath}.source`,
        "backendVersionReadback.source cannot originate from synthetic/fixture/mock readbacks.",
      );
    } else if (brSourceStatus === "unverifiable") {
      unverifiedItems.push({
        code: "BACKEND_VERSION_READBACK_SOURCE_UNVERIFIABLE",
        gate: "live_candidate_sha",
        path: `${entryPath}.source`,
        message:
          "backendVersionReadback.source is not in the verifiable live backend version readback source contract.",
        blocksLiveAcceptance: true,
      });
    }
    if (
      br &&
      isValidBackendVersion(br.observedVersion) &&
      isValidSha40(br.observedSha)
    ) {
      const explicitBrSha = extractExplicitShaFromVersion(br.observedVersion);
      if (explicitBrSha && !explicitShaMatches(explicitBrSha, br.observedSha)) {
        pushError(
          "BACKEND_VERSION_SHA_MISMATCH",
          "live_candidate_sha",
          `${entryPath}.observedVersion`,
          "backendVersionReadback.observedVersion embeds an explicit SHA that contradicts observedSha.",
        );
      }
    }
    if (
      br &&
      isNonEmptyString(br.observedVersion) &&
      (isSyntheticOrNonLiveSource(br.observedVersion) ||
        hasCjkSyntheticOrNonLiveClaim(br.observedVersion) ||
        isEmulatorOrVirtualDeviceText(br.observedVersion))
    ) {
      pushError(
        "SYNTHETIC_EVIDENCE_REJECTED",
        "bundle",
        `${entryPath}.observedVersion`,
        "backendVersionReadback.observedVersion cannot reference synthetic or fixture versions.",
      );
    }
    const brFlagIssue = br
      ? (inspectNegativeOrNonPhysicalObjectFlags(br) ??
        inspectNegativeScenarioDetailFlags(br))
      : null;
    const brReadbackNotTrue =
      br !== null &&
      (("readback_observed" in br && br.readback_observed !== true) ||
        ("readbackObserved" in br && br.readbackObserved !== true));
    const expectedBrSha =
      observedRuntimeSha ??
      (br && isValidSha40(br.observedSha) ? br.observedSha : null);
    const expectedBrVersion =
      observedBackendVersion ??
      (br && isValidBackendVersion(br.observedVersion)
        ? br.observedVersion.trim()
        : null);
    const hasBrAliasMismatch =
      br !== null &&
      ((
        [
          [
            [
              "observed_sha",
              "observed_SHA",
              "observed_runtime_sha",
              "observed_runtime_SHA",
              "observedRuntimeSha",
              "sha",
              "commit_sha",
              "commitSha",
            ],
            expectedBrSha,
          ],
          [
            ["live_candidate_sha", "live_candidate_SHA", "liveCandidateSha"],
            liveCandidateSha,
          ],
          [
            [
              "observed_version",
              "observedBackendVersion",
              "observed_backend_version",
              "backend_version",
              "backendVersion",
              "version",
            ],
            expectedBrVersion,
          ],
          [["readback_ref", "receipt_id", "receiptId"], brRef || null],
        ] as Array<readonly [readonly string[], string | null]>
      ).some(([keys, expectedVal]) => {
        for (const key of keys) {
          if (key in br && br[key] !== undefined) {
            if (expectedVal === null || typeof br[key] !== "string") {
              return true;
            }
            if (br[key].trim() !== expectedVal) {
              return true;
            }
          }
        }
        return false;
      }) ||
        (["observed_at_utc", "observedAt", "observed_at"] as const).some(
          (tsKey) => {
            if (tsKey in br && br[tsKey] !== undefined) {
              const parsedAliasTs = parseUtcTimestampUs(br[tsKey]);
              if (
                parsedAliasTs === null ||
                brAtUs === null ||
                parsedAliasTs !== brAtUs
              ) {
                return true;
              }
            }
            return false;
          },
        ));
    if (
      !br ||
      brFlagIssue !== null ||
      brReadbackNotTrue ||
      brSourceStatus === "invalid" ||
      !brRef ||
      !isValidBackendVersion(br.observedVersion) ||
      (observedBackendVersion &&
        br.observedVersion.trim() !== observedBackendVersion) ||
      !isValidSha40(br.observedSha) ||
      (observedRuntimeSha && br.observedSha !== observedRuntimeSha) ||
      brAtUs === null ||
      (expectedAtUs !== null && brAtUs !== expectedAtUs) ||
      hasBrAliasMismatch
    ) {
      pushError(
        "INVALID_BACKEND_VERSION_READBACK",
        "live_candidate_sha",
        entryPath,
        "backendVersionReadback must record concrete source, readbackRef, matching observedVersion, observedSha, and observedAtUtc.",
      );
    }
    return { atUs: brAtUs, ref: brRef };
  };

  if (!vb) {
    pushError(
      "MISSING_VERSION_BINDING",
      "live_candidate_sha",
      "$.versionBinding",
      "versionBinding object is required.",
    );
  } else {
    const vbFlagIssue = inspectNegativeOrNonPhysicalObjectFlags(vb);
    if (vbFlagIssue === "non_physical_device_observation") {
      pushError(
        "NON_PHYSICAL_DEVICE_REJECTED",
        "live_candidate_sha",
        "$.versionBinding",
        "versionBinding cannot declare an emulator/simulator or non-physical device.",
      );
    } else if (vbFlagIssue !== null) {
      pushError(
        "INVALID_BACKEND_VERSION_READBACK",
        "live_candidate_sha",
        "$.versionBinding",
        `versionBinding indicates non-observed/negative state (${vbFlagIssue}).`,
      );
    }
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
        isNonEmptyString(vb.observedBackendVersion) &&
          (isSyntheticOrNonLiveSource(vb.observedBackendVersion) ||
            hasCjkSyntheticOrNonLiveClaim(vb.observedBackendVersion) ||
            isEmulatorOrVirtualDeviceText(vb.observedBackendVersion))
          ? "SYNTHETIC_EVIDENCE_REJECTED"
          : isNonEmptyString(vb.observedBackendVersion)
            ? "INVALID_OBSERVED_BACKEND_VERSION"
            : "MISSING_OBSERVED_BACKEND_VERSION",
        isNonEmptyString(vb.observedBackendVersion) &&
          (isSyntheticOrNonLiveSource(vb.observedBackendVersion) ||
            hasCjkSyntheticOrNonLiveClaim(vb.observedBackendVersion) ||
            isEmulatorOrVirtualDeviceText(vb.observedBackendVersion))
          ? "bundle"
          : "live_candidate_sha",
        "$.versionBinding.observedBackendVersion",
        "observedBackendVersion must be a structured semantic/calendar version or revision tag (no arbitrary stubs).",
      );
    } else if (observedRuntimeSha) {
      const explicitObservedSha = extractExplicitShaFromVersion(
        observedBackendVersion,
      );
      if (
        explicitObservedSha &&
        !explicitShaMatches(explicitObservedSha, observedRuntimeSha)
      ) {
        pushError(
          "BACKEND_VERSION_SHA_MISMATCH",
          "live_candidate_sha",
          "$.versionBinding.observedBackendVersion",
          "observedBackendVersion embeds an explicit SHA that contradicts observedRuntimeSha.",
        );
      }
    }

    const vbRecord = vb as unknown as Record<string, unknown>;
    if (inspectNegativeScenarioDetailFlags(vbRecord) !== null) {
      pushError(
        "INVALID_BACKEND_VERSION_READBACK",
        "live_candidate_sha",
        "$.versionBinding",
        "versionBinding reports contradictory or negative flags.",
      );
    }
    for (const [aliasKeys, expectedVal, code, errPath] of [
      [
        ["artifact_source_sha", "source_sha", "source_SHA", "sourceSha"],
        artifactSourceSha,
        "INVALID_ARTIFACT_SOURCE_SHA",
        "$.versionBinding.artifactSourceSha",
      ],
      [
        ["checker_sha", "checker_SHA"],
        checkerSha,
        "INVALID_CHECKER_SHA",
        "$.versionBinding.checkerSha",
      ],
      [
        [
          "observed_runtime_sha",
          "observed_runtime_SHA",
          "observedSha",
          "observed_sha",
        ],
        observedRuntimeSha,
        "INVALID_OBSERVED_RUNTIME_SHA",
        "$.versionBinding.observedRuntimeSha",
      ],
      [
        ["live_candidate_sha", "live_candidate_SHA"],
        liveCandidateSha,
        "INVALID_LIVE_CANDIDATE_SHA",
        "$.versionBinding.liveCandidateSha",
      ],
      [
        ["observed_backend_version"],
        observedBackendVersion,
        "INVALID_OBSERVED_BACKEND_VERSION",
        "$.versionBinding.observedBackendVersion",
      ],
      [
        ["release_control_ref"],
        isValidReferenceId(vb.releaseControlRef)
          ? vb.releaseControlRef.trim()
          : null,
        "INVALID_RELEASE_CONTROL_REF",
        "$.versionBinding.releaseControlRef",
      ],
    ] as Array<readonly [readonly string[], string | null, string, string]>) {
      for (const aliasKey of aliasKeys) {
        if (aliasKey in vbRecord && vbRecord[aliasKey] !== undefined) {
          if (
            expectedVal === null ||
            typeof vbRecord[aliasKey] !== "string" ||
            vbRecord[aliasKey].trim() !== expectedVal
          ) {
            pushError(
              code,
              aliasKey.includes("source")
                ? "native_build_candidate"
                : "live_candidate_sha",
              errPath,
              `versionBinding.${aliasKey} contradicts canonical versionBinding field.`,
            );
            break;
          }
        }
      }
    }
    if (
      "observed_at_utc" in vbRecord &&
      vbRecord.observed_at_utc !== undefined
    ) {
      const aliasObservedUs = parseUtcTimestampUs(vbRecord.observed_at_utc);
      if (
        aliasObservedUs === null ||
        observedAtUs === null ||
        aliasObservedUs !== observedAtUs
      ) {
        pushError(
          "INVALID_OBSERVED_AT_UTC",
          "live_candidate_sha",
          "$.versionBinding.observedAtUtc",
          "versionBinding.observed_at_utc contradicts observedAtUtc.",
        );
      }
    }
    for (const [snakeKey, camelVal] of [
      ["backend_version_readback", vb.backendVersionReadback],
      ["platform_observed_at_utc", vb.platformObservedAtUtc],
      [
        "platform_backend_version_readbacks",
        vb.platformBackendVersionReadbacks,
      ],
    ] as const) {
      if (
        snakeKey in vbRecord &&
        vbRecord[snakeKey] !== undefined &&
        stableStringify(vbRecord[snakeKey]) !== stableStringify(camelVal)
      ) {
        pushError(
          "INVALID_BACKEND_VERSION_READBACK",
          "live_candidate_sha",
          `$.versionBinding.${snakeKey}`,
          `versionBinding.${snakeKey} contradicts its camelCase counterpart.`,
        );
      }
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
      const mainBrInfo = validateBackendVersionReadbackEntry(
        vb.backendVersionReadback,
        "$.versionBinding.backendVersionReadback",
        observedAtUs,
      );
      mainBrAtUs = mainBrInfo.atUs;
      mainBrRef = mainBrInfo.ref;
    }
    if (observedAtUs === null) {
      pushError(
        "INVALID_OBSERVED_AT_UTC",
        "live_candidate_sha",
        "$.versionBinding.observedAtUtc",
        "observedAtUtc must be a strict UTC ISO-8601 timestamp.",
      );
    }
    if (!isValidReferenceId(vb.releaseControlRef)) {
      pushError(
        "INVALID_RELEASE_CONTROL_REF",
        "live_candidate_sha",
        "$.versionBinding.releaseControlRef",
        "releaseControlRef must be a concrete non-placeholder immutable release reference.",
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
    if (options.expectedLiveCandidateSha === undefined) {
      unverifiedItems.push({
        code: "EXPECTED_LIVE_SHA_UNSPECIFIED",
        gate: "live_candidate_sha",
        path: "$.versionBinding.liveCandidateSha",
        message:
          "SR_LIVE_DRIVER_001_EXPECTED_LIVE_SHA was not supplied; cannot independently verify liveCandidateSha.",
        blocksLiveAcceptance: true,
      });
    } else if (
      !isValidSha40(options.expectedLiveCandidateSha) ||
      liveCandidateSha !== options.expectedLiveCandidateSha
    ) {
      pushError(
        "EXPECTED_LIVE_SHA_MISMATCH",
        "live_candidate_sha",
        "$.versionBinding.liveCandidateSha",
        "liveCandidateSha does not match expected live candidate SHA.",
      );
    }
    if (options.expectedCheckerSha === undefined) {
      unverifiedItems.push({
        code: "EXPECTED_CHECKER_SHA_UNSPECIFIED",
        gate: "live_candidate_sha",
        path: "$.versionBinding.checkerSha",
        message:
          "SR_LIVE_DRIVER_001_EXPECTED_CHECKER_SHA was not supplied; cannot independently verify checkerSha.",
        blocksLiveAcceptance: true,
      });
    } else if (
      !isValidSha40(options.expectedCheckerSha) ||
      checkerSha !== options.expectedCheckerSha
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
      if (!isValidReferenceId(envInput[field])) {
        pushError(
          "INVALID_TEST_ENVIRONMENT_REF",
          "background_offline_sos_evidence",
          `$.testEnvironment.${field}`,
          `testEnvironment.${field} must be a concrete non-placeholder reference.`,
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
    const envObjFlagIssue = inspectNegativeOrNonPhysicalObjectFlags(envInput, {
      checkStatus: true,
      checkOutcome: true,
    });
    const envDetailFlagIssue = inspectNegativeScenarioDetailFlags(envInput);
    if (envObjFlagIssue !== null || envDetailFlagIssue !== null) {
      pushError(
        "INVALID_TEST_ENVIRONMENT_FLAG",
        "background_offline_sos_evidence",
        "$.testEnvironment",
        `testEnvironment reports negative or contradictory flag (${envObjFlagIssue ?? envDetailFlagIssue}).`,
      );
    }
    if (
      ("stationary_safe_environment_confirmed" in envInput &&
        envInput.stationary_safe_environment_confirmed !== undefined &&
        envInput.stationary_safe_environment_confirmed !== true) ||
      ("production_dispatch_untouched" in envInput &&
        envInput.production_dispatch_untouched !== undefined &&
        envInput.production_dispatch_untouched !== true)
    ) {
      pushError(
        "INVALID_TEST_ENVIRONMENT_FLAG",
        "background_offline_sos_evidence",
        "$.testEnvironment",
        "testEnvironment snake_case confirmation flags must be true when provided.",
      );
    }
    for (const [camelField, snakeField] of [
      ["dedicatedTestTenantRef", "dedicated_test_tenant_ref"],
      ["fleetOperatorApprovalRef", "fleet_operator_approval_ref"],
      ["isolatedSosRecipientRef", "isolated_sos_recipient_ref"],
      ["isolatedSosRecipientConsentRef", "isolated_sos_recipient_consent_ref"],
    ] as const) {
      if (
        snakeField in envInput &&
        envInput[snakeField] !== undefined &&
        envInput[snakeField] !== envInput[camelField]
      ) {
        pushError(
          "INVALID_TEST_ENVIRONMENT_REF",
          "background_offline_sos_evidence",
          `$.testEnvironment.${snakeField}`,
          `testEnvironment.${snakeField} contradicts ${camelField}.`,
        );
      }
    }
  }

  // 3. Validate buildReceipt (operations/verification/native-existing-builds/lookup.cjs schema)
  if (
    options.buildReceiptOverride !== undefined &&
    input.buildReceipt !== undefined &&
    (!isRecord(input.buildReceipt) ||
      stableStringify(input.buildReceipt) !==
        stableStringify(options.buildReceiptOverride))
  ) {
    pushError(
      "CONFLICTING_BUILD_RECEIPT",
      "native_build_candidate",
      "$.buildReceipt",
      "Embedded bundle buildReceipt contradicts external buildReceipt override.",
    );
  }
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
  const buildTerminalTimestampsByPlatform = new Map<
    NativePlatform,
    {
      createdAtUs: bigint | null;
      updatedAtUs: bigint | null;
      completedAtUs: bigint | null;
      expirationDateUs: bigint | null;
      path: string;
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
    const receiptAliasConflict = findConflictingCanonicalAliasKey(receiptRaw);
    if (receiptAliasConflict !== null) {
      pushError(
        "CONFLICTING_BUILD_RECEIPT_ALIAS",
        "native_build_candidate",
        "$.buildReceipt",
        `buildReceipt contains conflicting alias keys for "${receiptAliasConflict}".`,
      );
    }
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

    if (
      "awaitingOperatorAction" in receiptRaw &&
      receiptRaw.awaitingOperatorAction !== undefined &&
      receiptRaw.awaitingOperatorAction !== false
    ) {
      pushError(
        "BUILD_RECEIPT_AWAITING_OPERATOR",
        "native_build_candidate",
        "$.buildReceipt.awaitingOperatorAction",
        "buildReceipt.awaitingOperatorAction must be false for verified builds.",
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
      const optionalGuardrailFlags: Array<[string, boolean]> = [
        ["accountSwitched", false],
        ["alternateIdentityUsed", false],
        ["retryOnUnauthorizedPerformed", false],
        ["temporaryArtifactsDeleted", true],
      ];
      for (const [flag, expectedVal] of optionalGuardrailFlags) {
        if (
          flag in guardrails &&
          guardrails[flag] !== undefined &&
          guardrails[flag] !== expectedVal
        ) {
          pushError(
            "BUILD_GUARDRAIL_VIOLATION",
            "native_build_candidate",
            `$.buildReceipt.guardrails.${flag}`,
            `buildReceipt.guardrails.${flag} must be ${String(expectedVal)}.`,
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
      if (
        "cliFailure" in entry &&
        entry.cliFailure !== undefined &&
        entry.cliFailure !== null
      ) {
        pushError(
          "BUILD_CLI_FAILURE_RECORDED",
          "native_build_candidate",
          `${bPath}.cliFailure`,
          `Build ${plat} cannot have a non-null cliFailure.`,
        );
      }
      for (const entryBoolFlag of [
        "alternateIdentityUsed",
        "retryPerformed",
      ] as const) {
        if (
          entryBoolFlag in entry &&
          entry[entryBoolFlag] !== undefined &&
          entry[entryBoolFlag] !== false
        ) {
          pushError(
            "BUILD_GUARDRAIL_VIOLATION",
            "native_build_candidate",
            `${bPath}.${entryBoolFlag}`,
            `Build ${plat} ${entryBoolFlag} must be false.`,
          );
        }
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

      if (!meta || meta.platform !== plat) {
        pushError(
          "BUILD_ENTRY_PLATFORM_MISMATCH",
          "native_build_candidate",
          `${bPath}.metadataComparison.platform`,
          `Build ${plat} metadataComparison.platform must equal ${plat}.`,
        );
      }
      if (!meta || typeof buildId !== "string" || meta.id !== buildId) {
        pushError(
          "INVALID_BUILD_ID",
          "native_build_candidate",
          `${bPath}.metadataComparison.id`,
          `Build ${plat} metadataComparison.id must match build id.`,
        );
      }

      const terminal =
        meta && isRecord(meta.terminalState) ? meta.terminalState : null;
      if (
        !terminal ||
        terminal.status !== "FINISHED" ||
        terminal.isTerminal !== true ||
        terminal.isFinished !== true ||
        terminal.isErrored !== false ||
        ("error" in terminal &&
          terminal.error !== undefined &&
          terminal.error !== null)
      ) {
        pushError(
          "BUILD_NOT_FINISHED",
          "native_build_candidate",
          `${bPath}.metadataComparison.terminalState`,
          `Build ${plat} must be in FINISHED terminal state without error.`,
        );
      } else {
        if (
          "logFileUrlsRecorded" in terminal &&
          terminal.logFileUrlsRecorded !== undefined &&
          terminal.logFileUrlsRecorded !== false
        ) {
          pushError(
            "BUILD_GUARDRAIL_VIOLATION",
            "native_build_candidate",
            `${bPath}.metadataComparison.terminalState.logFileUrlsRecorded`,
            `Build ${plat} terminalState.logFileUrlsRecorded must be false.`,
          );
        }
        const parseOptionalBuildTs = (
          key: "createdAt" | "updatedAt" | "completedAt" | "expirationDate",
        ): bigint | null => {
          if (
            !(key in terminal) ||
            terminal[key] === undefined ||
            terminal[key] === null
          ) {
            return null;
          }
          const parsedTs = parseUtcTimestampUs(terminal[key]);
          if (parsedTs === null) {
            pushError(
              "INVALID_BUILD_TIMESTAMP",
              "native_build_candidate",
              `${bPath}.metadataComparison.terminalState.${key}`,
              `Build ${plat} terminalState.${key} must be a valid UTC ISO timestamp.`,
            );
          }
          return parsedTs;
        };
        const createdAtUs = parseOptionalBuildTs("createdAt");
        const updatedAtUs = parseOptionalBuildTs("updatedAt");
        const completedAtUs = parseOptionalBuildTs("completedAt");
        const expirationDateUs = parseOptionalBuildTs("expirationDate");
        if (
          (createdAtUs !== null &&
            completedAtUs !== null &&
            createdAtUs > completedAtUs) ||
          (createdAtUs !== null &&
            updatedAtUs !== null &&
            createdAtUs > updatedAtUs) ||
          (completedAtUs !== null &&
            expirationDateUs !== null &&
            completedAtUs > expirationDateUs)
        ) {
          pushError(
            "INVALID_BUILD_TIMESTAMP",
            "native_build_candidate",
            `${bPath}.metadataComparison.terminalState`,
            `Build ${plat} terminalState timestamps are chronologically inconsistent.`,
          );
        }
        buildTerminalTimestampsByPlatform.set(plat, {
          createdAtUs,
          updatedAtUs,
          completedAtUs,
          expirationDateUs,
          path: `${bPath}.metadataComparison.terminalState`,
        });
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
      if (
        !profileDist ||
        typeof profileDist.isForIosSimulator !== "boolean" ||
        !isNonEmptyString(profileDist.buildProfile) ||
        isPlaceholderValue(profileDist.buildProfile) ||
        !isNonEmptyString(profileDist.distribution) ||
        isPlaceholderValue(profileDist.distribution)
      ) {
        pushError(
          !profileDist || typeof profileDist.isForIosSimulator !== "boolean"
            ? "INVALID_IOS_SIMULATOR_FLAG"
            : "INVALID_BUILD_PROFILE_METADATA",
          "native_build_candidate",
          `${bPath}.metadataComparison.profileAndDistribution`,
          `Build ${plat} profileAndDistribution must specify buildProfile, distribution, and boolean isForIosSimulator.`,
        );
      } else if (profileDist.isForIosSimulator === true) {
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
      if (!srcRev || srcRev.matchesExpectedSourceSha !== true) {
        pushError(
          "MIXED_ARTIFACT_SOURCE_VERSION",
          "native_build_candidate",
          `${bPath}.metadataComparison.sourceRevision.matchesExpectedSourceSha`,
          `Build ${plat} sourceRevision.matchesExpectedSourceSha must be true.`,
        );
      }
      if (
        !srcRev ||
        !isValidSha40(srcRev.checkedOutHeadSha) ||
        (isValidSha40(receiptRaw.checkedOutHeadSha) &&
          srcRev.checkedOutHeadSha !== receiptRaw.checkedOutHeadSha)
      ) {
        pushError(
          "BUILD_RECEIPT_HEAD_SHA_MISMATCH",
          "native_build_candidate",
          `${bPath}.metadataComparison.sourceRevision.checkedOutHeadSha`,
          `Build ${plat} sourceRevision.checkedOutHeadSha must match buildReceipt.checkedOutHeadSha.`,
        );
      }
      if (
        srcRev &&
        "commitHashValid" in srcRev &&
        srcRev.commitHashValid !== undefined &&
        srcRev.commitHashValid !== true
      ) {
        pushError(
          "INVALID_BUILD_SOURCE_REVISION",
          "native_build_candidate",
          `${bPath}.metadataComparison.sourceRevision.commitHashValid`,
          `Build ${plat} sourceRevision.commitHashValid must be true.`,
        );
      }
      if (
        srcRev &&
        "matchesCurrentCheckoutHead" in srcRev &&
        srcRev.matchesCurrentCheckoutHead !== undefined
      ) {
        const expectedHeadMatch =
          buildSourceSha && isValidSha40(srcRev.checkedOutHeadSha)
            ? buildSourceSha === srcRev.checkedOutHeadSha
            : null;
        const expectedReceiptHeadMatch =
          buildSourceSha && isValidSha40(receiptRaw.checkedOutHeadSha)
            ? buildSourceSha === receiptRaw.checkedOutHeadSha
            : null;
        if (
          typeof srcRev.matchesCurrentCheckoutHead !== "boolean" ||
          (expectedHeadMatch !== null &&
            srcRev.matchesCurrentCheckoutHead !== expectedHeadMatch) ||
          (expectedReceiptHeadMatch !== null &&
            srcRev.matchesCurrentCheckoutHead !== expectedReceiptHeadMatch)
        ) {
          pushError(
            "BUILD_SOURCE_HEAD_RELATION_MISMATCH",
            "native_build_candidate",
            `${bPath}.metadataComparison.sourceRevision.matchesCurrentCheckoutHead`,
            `Build ${plat} sourceRevision.matchesCurrentCheckoutHead contradicts gitCommitHash vs checkedOutHeadSha.`,
          );
        }
      }
      if (
        srcRev &&
        srcRev.isAncestorOfCurrentCheckout === true &&
        srcRev.resolvableInCurrentCheckout === false
      ) {
        pushError(
          "INVALID_BUILD_SOURCE_REVISION",
          "native_build_candidate",
          `${bPath}.metadataComparison.sourceRevision`,
          `Build ${plat} sourceRevision cannot be an ancestor of checkout without being resolvable.`,
        );
      }
      if (
        meta &&
        "artifactDescriptor" in meta &&
        meta.artifactDescriptor !== undefined
      ) {
        const artDesc = isRecord(meta.artifactDescriptor)
          ? meta.artifactDescriptor
          : null;
        const allowedDescExts =
          plat === "ANDROID"
            ? new Set([".apk", ".aab"])
            : new Set([".ipa", ".tar.gz"]);
        const descExtOk =
          artDesc !== null &&
          (artDesc.extension === undefined ||
            artDesc.extension === null ||
            (typeof artDesc.extension === "string" &&
              allowedDescExts.has(artDesc.extension.toLowerCase())));
        if (
          !artDesc ||
          artDesc.present !== true ||
          !isNonEmptyString(artDesc.host) ||
          !isValidSha64(artDesc.canonicalUrlSha256) ||
          artDesc.rawUrlRecorded !== false ||
          artDesc.signedUrlRecorded !== false ||
          !descExtOk
        ) {
          pushError(
            "BUILD_ARTIFACT_DESCRIPTOR_CONTRADICTION",
            "native_build_candidate",
            `${bPath}.metadataComparison.artifactDescriptor`,
            `Build ${plat} metadataComparison.artifactDescriptor must be present, matching platform extension, and have zero recorded raw/signed URLs.`,
          );
        }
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
        !Number.isInteger(art.sizeBytes) ||
        art.sizeBytes <= 0 ||
        (art.httpStatus !== undefined &&
          (typeof art.httpStatus !== "number" ||
            !Number.isInteger(art.httpStatus) ||
            art.httpStatus < 200 ||
            art.httpStatus >= 300)) ||
        art.signedRedirectUrlRecorded !== false ||
        art.rawUrlRecorded !== false
      ) {
        pushError(
          "ARTIFACT_READBACK_UNVERIFIED",
          "native_build_candidate",
          `${bPath}.artifactReadback`,
          `Build ${plat} artifactReadback must be verified with positive integer sizeBytes and zero recorded URLs.`,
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
      const hasRequiredInspectionFields = Boolean(
        inspection &&
        isNonEmptyString(inspection.archive_format) &&
        typeof inspection.size_bytes === "number" &&
        Number.isInteger(inspection.size_bytes) &&
        inspection.size_bytes > 0 &&
        isValidSha64(inspection.sha256) &&
        isNonEmptyString(inspection.app_identifier) &&
        isNonEmptyString(inspection.app_version) &&
        isNonEmptyString(inspection.app_build_version) &&
        (plat !== "IOS" ||
          (receiptRaw.mode === "lookup-existing"
            ? inspectionProfile !== null &&
              inspectionProfile.device_identifiers_recorded === false
            : inspectionProfile?.device_identifiers_recorded === false ||
              inspection.device_identifiers_recorded === false)),
      );
      if (inspection && !hasRequiredInspectionFields) {
        pushError(
          "ARTIFACT_INSPECTION_INCOMPLETE",
          "native_build_candidate",
          `${bPath}.artifactReadback.inspection`,
          `Build ${plat} artifact inspection is missing required inspect-artifacts.py fields (archive_format, size_bytes, sha256, app_identifier, app_version, app_build_version, and redacted iOS provisioning flag).`,
        );
      }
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

      if (inspection) {
        let rawInspectionMetaMismatch = false;
        let rawInspectionSigInvalid = false;

        if (plat === "ANDROID") {
          if (
            inspection.info_plist !== undefined ||
            inspection.profile_consistency !== undefined ||
            inspection.provisioning_cms_signature !== undefined ||
            inspection.main_executable_cms_signature !== undefined ||
            inspection.code_directories !== undefined
          ) {
            rawInspectionMetaMismatch = true;
          }
          if (inspection.manifest !== undefined) {
            if (!isRecord(inspection.manifest)) {
              rawInspectionMetaMismatch = true;
            } else {
              const m = inspection.manifest;
              if (
                (m.package !== undefined &&
                  (m.package !== EXPECTED_DRIVER_APP.appIdentifier ||
                    (isNonEmptyString(inspection.app_identifier) &&
                      m.package !== inspection.app_identifier))) ||
                (m.version_name !== undefined &&
                  ((isNonEmptyString(inspection.app_version) &&
                    m.version_name !== inspection.app_version) ||
                    (metaAppVersion && m.version_name !== metaAppVersion) ||
                    (checkedOutAppVersion &&
                      m.version_name !== checkedOutAppVersion))) ||
                (m.version_code !== undefined &&
                  (typeof m.version_code !== "string" ||
                    (isNonEmptyString(inspection.app_build_version) &&
                      m.version_code !== inspection.app_build_version) ||
                    (metaAppBuildVersion &&
                      m.version_code !== metaAppBuildVersion) ||
                    (expectedPlatformBuildVersion &&
                      m.version_code !== expectedPlatformBuildVersion)))
              ) {
                rawInspectionMetaMismatch = true;
              }
            }
          }
          if (inspection.signature_schemes !== undefined) {
            if (
              !Array.isArray(inspection.signature_schemes) ||
              inspection.signature_schemes.length === 0
            ) {
              rawInspectionSigInvalid = true;
            } else {
              for (const scheme of inspection.signature_schemes) {
                if (!isRecord(scheme) || scheme.verified !== true) {
                  rawInspectionSigInvalid = true;
                  break;
                }
                if (scheme.signers !== undefined) {
                  if (
                    !Array.isArray(scheme.signers) ||
                    scheme.signers.length === 0
                  ) {
                    rawInspectionSigInvalid = true;
                    break;
                  }
                  for (const signer of scheme.signers) {
                    if (
                      !isRecord(signer) ||
                      (signer.content_digest_verified !== undefined &&
                        signer.content_digest_verified !== true) ||
                      (signer.public_key_matches_certificate !== undefined &&
                        signer.public_key_matches_certificate !== true)
                    ) {
                      rawInspectionSigInvalid = true;
                      break;
                    }
                  }
                }
                if (rawInspectionSigInvalid) {
                  break;
                }
              }
            }
          }
          if (
            inspection.embedded_expo_config !== undefined &&
            inspection.embedded_expo_config !== null
          ) {
            if (!isRecord(inspection.embedded_expo_config)) {
              rawInspectionMetaMismatch = true;
            } else {
              const expo = inspection.embedded_expo_config;
              if (
                (expo.slug !== undefined &&
                  expo.slug !== null &&
                  expo.slug !== EXPECTED_DRIVER_APP.slug) ||
                (expo.eas_project_id !== undefined &&
                  expo.eas_project_id !== null &&
                  expo.eas_project_id !== EXPECTED_DRIVER_APP.projectId) ||
                (expo.version !== undefined &&
                  expo.version !== null &&
                  ((metaAppVersion && expo.version !== metaAppVersion) ||
                    (checkedOutAppVersion &&
                      expo.version !== checkedOutAppVersion))) ||
                (expo.android_package !== undefined &&
                  expo.android_package !== null &&
                  expo.android_package !== EXPECTED_DRIVER_APP.appIdentifier) ||
                (expo.android_version_code !== undefined &&
                  expo.android_version_code !== null &&
                  ((metaAppBuildVersion &&
                    expo.android_version_code !== metaAppBuildVersion) ||
                    (expectedPlatformBuildVersion &&
                      expo.android_version_code !==
                        expectedPlatformBuildVersion)))
              ) {
                rawInspectionMetaMismatch = true;
              }
            }
          }
        } else {
          let rawInspectionIosSimulator = false;
          if (
            inspection.manifest !== undefined ||
            inspection.signature_schemes !== undefined
          ) {
            rawInspectionMetaMismatch = true;
          }
          if (inspection.info_plist !== undefined) {
            if (!isRecord(inspection.info_plist)) {
              rawInspectionMetaMismatch = true;
            } else {
              const plist = inspection.info_plist;
              if (
                (plist.CFBundleIdentifier !== undefined &&
                  (plist.CFBundleIdentifier !==
                    EXPECTED_DRIVER_APP.appIdentifier ||
                    (isNonEmptyString(inspection.app_identifier) &&
                      plist.CFBundleIdentifier !==
                        inspection.app_identifier))) ||
                (plist.CFBundleShortVersionString !== undefined &&
                  ((isNonEmptyString(inspection.app_version) &&
                    plist.CFBundleShortVersionString !==
                      inspection.app_version) ||
                    (metaAppVersion &&
                      plist.CFBundleShortVersionString !== metaAppVersion) ||
                    (checkedOutAppVersion &&
                      plist.CFBundleShortVersionString !==
                        checkedOutAppVersion))) ||
                (plist.CFBundleVersion !== undefined &&
                  ((isNonEmptyString(inspection.app_build_version) &&
                    plist.CFBundleVersion !== inspection.app_build_version) ||
                    (metaAppBuildVersion &&
                      plist.CFBundleVersion !== metaAppBuildVersion) ||
                    (expectedPlatformBuildVersion &&
                      plist.CFBundleVersion !== expectedPlatformBuildVersion)))
              ) {
                rawInspectionMetaMismatch = true;
              }
              if (plist.CFBundleSupportedPlatforms !== undefined) {
                if (
                  !Array.isArray(plist.CFBundleSupportedPlatforms) ||
                  plist.CFBundleSupportedPlatforms.length === 0 ||
                  plist.CFBundleSupportedPlatforms.some(
                    (p) => !isNonEmptyString(p),
                  )
                ) {
                  rawInspectionMetaMismatch = true;
                } else {
                  const plats = plist.CFBundleSupportedPlatforms.map((p) =>
                    String(p).trim().toLowerCase(),
                  );
                  if (plats.some((p) => p.includes("simulator"))) {
                    rawInspectionIosSimulator = true;
                    rawInspectionMetaMismatch = true;
                  }
                  if (!plats.includes("iphoneos")) {
                    rawInspectionMetaMismatch = true;
                  }
                }
              }
              if (plist.DTPlatformName !== undefined) {
                if (!isNonEmptyString(plist.DTPlatformName)) {
                  rawInspectionMetaMismatch = true;
                } else {
                  const dtPlat = plist.DTPlatformName.trim().toLowerCase();
                  if (dtPlat.includes("simulator")) {
                    rawInspectionIosSimulator = true;
                    rawInspectionMetaMismatch = true;
                  } else if (dtPlat !== "iphoneos") {
                    rawInspectionMetaMismatch = true;
                  }
                }
              }
            }
          }
          if (rawInspectionIosSimulator) {
            pushError(
              "IOS_SIMULATOR_BUILD_REJECTED",
              "native_build_candidate",
              `${bPath}.artifactReadback.inspection.info_plist`,
              "iOS inspection info_plist indicates simulator platform; physical iPhoneOS IPA is required.",
            );
          }

          let devCertHashes: Set<string> | null = null;
          if (
            isRecord(inspection.provisioning_profile) &&
            inspection.provisioning_profile.developer_certificates_sha256 !==
              undefined
          ) {
            const rawCerts =
              inspection.provisioning_profile.developer_certificates_sha256;
            if (
              !Array.isArray(rawCerts) ||
              rawCerts.length === 0 ||
              rawCerts.some((h) => !isValidSha64(h))
            ) {
              rawInspectionSigInvalid = true;
            } else {
              devCertHashes = new Set(rawCerts);
            }
          }

          let execSignerHashes: Set<string> | null = null;
          if (
            isRecord(inspection.main_executable_cms_signature) &&
            inspection.main_executable_cms_signature
              .verified_signer_certificates !== undefined
          ) {
            const rawSigners =
              inspection.main_executable_cms_signature
                .verified_signer_certificates;
            if (
              !Array.isArray(rawSigners) ||
              rawSigners.length === 0 ||
              rawSigners.some((c) => !isRecord(c) || !isValidSha64(c.sha256))
            ) {
              rawInspectionSigInvalid = true;
            } else {
              execSignerHashes = new Set(
                rawSigners.map((c) =>
                  String((c as Record<string, unknown>).sha256),
                ),
              );
            }
          }

          let claimedMatchingHashes: Set<string> | null = null;
          if (inspection.profile_consistency !== undefined) {
            if (!isRecord(inspection.profile_consistency)) {
              rawInspectionSigInvalid = true;
            } else {
              const pc = inspection.profile_consistency;
              if (
                pc.verified_signer_matches_profile !== undefined &&
                pc.verified_signer_matches_profile !== true
              ) {
                rawInspectionSigInvalid = true;
              }
              if (
                pc.verified_cms_signers_matching_profile_sha256 !== undefined
              ) {
                if (
                  !Array.isArray(
                    pc.verified_cms_signers_matching_profile_sha256,
                  ) ||
                  pc.verified_cms_signers_matching_profile_sha256.length ===
                    0 ||
                  pc.verified_cms_signers_matching_profile_sha256.some(
                    (s) => !isValidSha64(s),
                  )
                ) {
                  rawInspectionSigInvalid = true;
                } else {
                  claimedMatchingHashes = new Set(
                    pc.verified_cms_signers_matching_profile_sha256 as string[],
                  );
                }
              }
              if (pc.signed_entitlement_values_match_profile !== undefined) {
                if (
                  !isRecord(pc.signed_entitlement_values_match_profile) ||
                  Object.values(
                    pc.signed_entitlement_values_match_profile,
                  ).some((v) => v !== true)
                ) {
                  rawInspectionSigInvalid = true;
                }
              }
            }
          }
          if (devCertHashes && execSignerHashes) {
            const actualIntersection = Array.from(execSignerHashes).filter(
              (h) => devCertHashes!.has(h),
            );
            if (actualIntersection.length === 0) {
              rawInspectionSigInvalid = true;
            } else if (
              claimedMatchingHashes &&
              (claimedMatchingHashes.size !== actualIntersection.length ||
                actualIntersection.some((h) => !claimedMatchingHashes!.has(h)))
            ) {
              rawInspectionSigInvalid = true;
            }
          } else if (claimedMatchingHashes && devCertHashes) {
            if (
              Array.from(claimedMatchingHashes).some(
                (h) => !devCertHashes!.has(h),
              )
            ) {
              rawInspectionSigInvalid = true;
            }
          } else if (claimedMatchingHashes && execSignerHashes) {
            if (
              Array.from(claimedMatchingHashes).some(
                (h) => !execSignerHashes!.has(h),
              )
            ) {
              rawInspectionSigInvalid = true;
            }
          }
          for (const cmsSigField of [
            inspection.provisioning_cms_signature,
            inspection.main_executable_cms_signature,
          ]) {
            if (cmsSigField !== undefined) {
              if (
                !isRecord(cmsSigField) ||
                (cmsSigField.cms_verified !== undefined &&
                  cmsSigField.cms_verified !== true) ||
                (cmsSigField.exit_code !== undefined &&
                  cmsSigField.exit_code !== 0)
              ) {
                rawInspectionSigInvalid = true;
              }
            }
          }
          if (inspection.code_directories !== undefined) {
            if (
              !Array.isArray(inspection.code_directories) ||
              inspection.code_directories.length === 0
            ) {
              rawInspectionSigInvalid = true;
            } else {
              for (const cd of inspection.code_directories) {
                if (
                  !isRecord(cd) ||
                  (cd.all_executable_pages_match !== undefined &&
                    cd.all_executable_pages_match !== true) ||
                  (cd.special_slot_hash_matches !== undefined &&
                    (!isRecord(cd.special_slot_hash_matches) ||
                      Object.values(cd.special_slot_hash_matches).some(
                        (v) => v !== true,
                      )))
                ) {
                  rawInspectionSigInvalid = true;
                  break;
                }
              }
            }
          }
        }

        if (rawInspectionMetaMismatch) {
          pushError(
            "ARTIFACT_INSPECTION_METADATA_MISMATCH",
            "native_build_candidate",
            `${bPath}.artifactReadback.inspection`,
            `Build ${plat} raw artifact inspection fields (manifest/info_plist/embedded_expo_config) contradict receipt summary.`,
          );
        }
        if (rawInspectionSigInvalid) {
          pushError(
            "ARTIFACT_SIGNATURE_NOT_VERIFIED",
            "native_build_candidate",
            `${bPath}.artifactReadback.inspection`,
            `Build ${plat} raw artifact inspection signature/profile consistency checks failed.`,
          );
        }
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

    const validateTargetBuildIds = (
      targetIdsRaw: unknown,
      fieldPath: string,
    ): void => {
      const targetIds = Array.isArray(targetIdsRaw) ? targetIdsRaw : null;
      if (!targetIds) {
        pushError(
          "INVALID_DOWNSTREAM_TARGET_BUILDS",
          "native_build_candidate",
          fieldPath,
          "targetBuildIds must be an array containing exactly the verified ANDROID and IOS build IDs.",
        );
        return;
      }
      for (const targetId of targetIds) {
        if (isKnownHistoricalErroredBuildId(targetId)) {
          pushError(
            "HISTORICAL_ERRORED_BUILD_ID_REJECTED",
            "native_build_candidate",
            fieldPath,
            `targetBuildIds cannot include historical ERRORED build ${String(targetId)}.`,
          );
        }
      }
      for (const plat of REQUIRED_PLATFORMS) {
        const verifiedBuild = verifiedBuildsByPlatform.get(plat);
        if (verifiedBuild && !targetIds.includes(verifiedBuild.id)) {
          pushError(
            "DOWNSTREAM_TARGET_BUILD_MISSING",
            "native_build_candidate",
            fieldPath,
            `targetBuildIds must include ${plat} build ${verifiedBuild.id}.`,
          );
        }
      }
      const expectedBuildIds =
        verifiedAndroidBuild && verifiedIosBuild
          ? new Set([verifiedAndroidBuild.id, verifiedIosBuild.id])
          : null;
      const uniqueTargetIds = new Set(
        targetIds.filter((id): id is string => isValidUuid(id)),
      );
      if (
        targetIds.length !== REQUIRED_PLATFORMS.length ||
        uniqueTargetIds.size !== REQUIRED_PLATFORMS.length ||
        (expectedBuildIds &&
          Array.from(uniqueTargetIds).some((id) => !expectedBuildIds.has(id)))
      ) {
        pushError(
          "INVALID_DOWNSTREAM_TARGET_BUILDS",
          "native_build_candidate",
          fieldPath,
          "targetBuildIds must match the exact two verified ANDROID and IOS build IDs without duplicates or extra IDs.",
        );
      }
    };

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
      validateTargetBuildIds(
        origBinding.targetBuildIds,
        `$.buildReceipt.downstreamCardBindings["${ORIGINAL_TASK_ID}"].targetBuildIds`,
      );
    }
    const SIGNED_READBACK_CARD_ID = "NATIVE-SIGNED-BUILD-READBACK-20261123";
    if (
      bindings &&
      SIGNED_READBACK_CARD_ID in bindings &&
      bindings[SIGNED_READBACK_CARD_ID] !== undefined
    ) {
      const rbPath = `$.buildReceipt.downstreamCardBindings["${SIGNED_READBACK_CARD_ID}"]`;
      const rbBinding = bindings[SIGNED_READBACK_CARD_ID];
      if (!isRecord(rbBinding)) {
        pushError(
          "INVALID_DOWNSTREAM_BINDING",
          "native_build_candidate",
          rbPath,
          `${SIGNED_READBACK_CARD_ID} binding must be an object.`,
        );
      } else {
        if (
          rbBinding.requiredAcceptanceKey !== undefined &&
          rbBinding.requiredAcceptanceKey !==
            "actual_eas_builds_read_back_with_artifact_identity"
        ) {
          pushError(
            "INVALID_DOWNSTREAM_ACCEPTANCE_KEY",
            "native_build_candidate",
            `${rbPath}.requiredAcceptanceKey`,
            'requiredAcceptanceKey must equal "actual_eas_builds_read_back_with_artifact_identity".',
          );
        }
        if (rbBinding.terminalStateReadBack !== true) {
          pushError(
            "DOWNSTREAM_READBACK_BINDING_MISMATCH",
            "native_build_candidate",
            `${rbPath}.terminalStateReadBack`,
            `${SIGNED_READBACK_CARD_ID}.terminalStateReadBack must be true.`,
          );
        }
        if (rbBinding.signedArtifactsVerified !== true) {
          pushError(
            "DOWNSTREAM_READBACK_BINDING_MISMATCH",
            "native_build_candidate",
            `${rbPath}.signedArtifactsVerified`,
            `${SIGNED_READBACK_CARD_ID}.signedArtifactsVerified must be true.`,
          );
        }
        if (rbBinding.status !== "satisfied_by_hosted_eas_readback") {
          pushError(
            "DOWNSTREAM_READBACK_BINDING_MISMATCH",
            "native_build_candidate",
            `${rbPath}.status`,
            `${SIGNED_READBACK_CARD_ID}.status must equal "satisfied_by_hosted_eas_readback".`,
          );
        }
        validateTargetBuildIds(
          rbBinding.targetBuildIds,
          `${rbPath}.targetBuildIds`,
        );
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
      windowStartUs: bigint | null;
      windowEndUs: bigint | null;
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
      if (!isValidReferenceId(alias)) {
        pushError(
          "INVALID_DEVICE_ALIAS",
          "authorized_android_ios_devices",
          `${dPath}.device_alias`,
          "device_alias must be a concrete non-placeholder redacted alias.",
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

      if (
        dev.is_physical_device !== true ||
        dev.is_emulator !== false ||
        ("isPhysicalDevice" in dev && dev.isPhysicalDevice !== true) ||
        ("isEmulator" in dev && dev.isEmulator !== false) ||
        ("is_simulator" in dev && dev.is_simulator !== false) ||
        ("isSimulator" in dev && dev.isSimulator !== false)
      ) {
        pushError(
          "NON_PHYSICAL_DEVICE_REJECTED",
          "authorized_android_ios_devices",
          dPath,
          `Device ${plat} must be an authorized physical device (is_physical_device=true, is_emulator=false).`,
        );
      } else {
        const devFlagIssue = inspectNegativeOrNonPhysicalObjectFlags(dev);
        if (devFlagIssue === "non_physical_device_observation") {
          pushError(
            "NON_PHYSICAL_DEVICE_REJECTED",
            "authorized_android_ios_devices",
            dPath,
            `Device ${plat} indicates an emulator/simulator instead of a physical device.`,
          );
        } else if (devFlagIssue !== null) {
          pushError(
            "INVALID_DEVICE_METADATA",
            "authorized_android_ios_devices",
            dPath,
            `Device ${plat} reports negative/non-passing metadata (${devFlagIssue}).`,
          );
        }
      }
      if (isEmulatorOrVirtualDeviceText(osVal)) {
        pushError(
          "NON_PHYSICAL_DEVICE_REJECTED",
          "authorized_android_ios_devices",
          `${dPath}.OS`,
          `Device ${plat} OS "${osVal}" indicates an emulator/simulator instead of a physical device.`,
        );
      }
      if (isEmulatorOrVirtualDeviceText(dev.model)) {
        pushError(
          "NON_PHYSICAL_DEVICE_REJECTED",
          "authorized_android_ios_devices",
          `${dPath}.model`,
          `Device ${plat} model indicates an emulator/simulator instead of a physical device.`,
        );
      }
      if (isEmulatorOrVirtualDeviceText(alias)) {
        pushError(
          "NON_PHYSICAL_DEVICE_REJECTED",
          "authorized_android_ios_devices",
          `${dPath}.device_alias`,
          `Device ${plat} device_alias indicates an emulator/simulator instead of a physical device.`,
        );
      }

      for (const reqField of [
        "model",
        "operator_ref",
        "authorization_window_ref",
      ] as const) {
        if (!isValidReferenceId(dev[reqField])) {
          pushError(
            "INVALID_DEVICE_METADATA",
            "authorized_android_ios_devices",
            `${dPath}.${reqField}`,
            `Device ${reqField} must be a concrete non-placeholder reference.`,
          );
        }
      }

      const startUs = parseUtcTimestampUs(dev.authorized_window_start_utc);
      const endUs = parseUtcTimestampUs(dev.authorized_window_end_utc);
      if (startUs === null || endUs === null || startUs >= endUs) {
        pushError(
          "INVALID_AUTHORIZATION_WINDOW",
          "authorized_android_ios_devices",
          dPath,
          "Device authorized window UTC timestamps must be valid and start < end.",
        );
      }

      if (inspectNegativeScenarioDetailFlags(dev) !== null) {
        pushError(
          "INVALID_DEVICE_METADATA",
          "authorized_android_ios_devices",
          dPath,
          `Device ${plat} reports contradictory metadata flag.`,
        );
      }
      for (const authBoolKey of [
        "authorized",
        "is_authorized",
        "isAuthorized",
        "device_authorized",
        "deviceAuthorized",
      ] as const) {
        if (
          authBoolKey in dev &&
          dev[authBoolKey] !== undefined &&
          dev[authBoolKey] !== true
        ) {
          pushError(
            "INVALID_DEVICE_METADATA",
            "authorized_android_ios_devices",
            `${dPath}.${authBoolKey}`,
            `Device ${plat} ${authBoolKey} must be true when provided.`,
          );
        }
      }
      for (const revokedBoolKey of [
        "revoked",
        "is_revoked",
        "isRevoked",
        "unauthorized",
      ] as const) {
        if (
          revokedBoolKey in dev &&
          dev[revokedBoolKey] !== undefined &&
          dev[revokedBoolKey] !== false
        ) {
          pushError(
            "INVALID_DEVICE_METADATA",
            "authorized_android_ios_devices",
            `${dPath}.${revokedBoolKey}`,
            `Device ${plat} ${revokedBoolKey} must be false when provided.`,
          );
        }
      }
      for (const [aliasKeys, expectedVal, errCode, errField] of [
        [["deviceAlias"], alias, "INVALID_DEVICE_ALIAS", "device_alias"],
        [
          ["os", "osVersion", "os_version"],
          osVal,
          "DEVICE_OS_PLATFORM_MISMATCH",
          "OS",
        ],
        [
          ["deviceModel", "device_model"],
          isNonEmptyString(dev.model) ? dev.model.trim() : "",
          "INVALID_DEVICE_METADATA",
          "model",
        ],
        [
          ["operatorRef"],
          isNonEmptyString(dev.operator_ref) ? dev.operator_ref.trim() : "",
          "INVALID_DEVICE_METADATA",
          "operator_ref",
        ],
        [
          ["authorizationWindowRef"],
          isNonEmptyString(dev.authorization_window_ref)
            ? dev.authorization_window_ref.trim()
            : "",
          "INVALID_DEVICE_METADATA",
          "authorization_window_ref",
        ],
      ] as Array<readonly [readonly string[], string, string, string]>) {
        for (const aKey of aliasKeys) {
          if (aKey in dev && dev[aKey] !== undefined) {
            if (
              !expectedVal ||
              typeof dev[aKey] !== "string" ||
              dev[aKey].trim() !== expectedVal
            ) {
              pushError(
                errCode,
                "authorized_android_ios_devices",
                `${dPath}.${errField}`,
                `Device ${plat} ${aKey} contradicts ${errField}.`,
              );
              break;
            }
          }
        }
      }
      for (const [tsAliasKey, expectedWindowUs, canonicalKey] of [
        ["authorizedWindowStartUtc", startUs, "authorized_window_start_utc"],
        ["authorizedWindowEndUtc", endUs, "authorized_window_end_utc"],
      ] as const) {
        if (tsAliasKey in dev && dev[tsAliasKey] !== undefined) {
          const parsedAliasWindowUs = parseUtcTimestampUs(dev[tsAliasKey]);
          if (
            parsedAliasWindowUs === null ||
            expectedWindowUs === null ||
            parsedAliasWindowUs !== expectedWindowUs
          ) {
            pushError(
              "INVALID_AUTHORIZATION_WINDOW",
              "authorized_android_ios_devices",
              `${dPath}.${canonicalKey}`,
              `Device ${plat} ${tsAliasKey} contradicts ${canonicalKey}.`,
            );
          }
        }
      }
      if (
        "installedBuild" in dev &&
        dev.installedBuild !== undefined &&
        stableStringify(dev.installedBuild) !==
          stableStringify(dev.installed_build)
      ) {
        pushError(
          "INSTALLED_BUILD_MISMATCH",
          "native_build_candidate",
          `${dPath}.installedBuild`,
          `Device ${plat} installedBuild contradicts installed_build.`,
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
        const installedFlagIssue = inspectNegativeOrNonPhysicalObjectFlags(
          installed,
          { checkStatus: true, checkOutcome: true },
        );
        const installedDetailFlagIssue =
          inspectNegativeScenarioDetailFlags(installed);
        const hasInstalledAliasMismatch = (
          [
            [["platform"], plat, (s: string) => s.toUpperCase()],
            [["device_alias", "deviceAlias"], alias],
            [["OS", "os"], osVal],
            [["buildId"], installed.build_id],
            [["buildReceiptRef"], bundleBuildReceiptRef],
            [
              [
                "sourceSha",
                "source_sha",
                "artifactSourceSha",
                "artifact_source_sha",
              ],
              installed.source_SHA,
            ],
            [
              [
                "observed_runtime_SHA",
                "observedRuntimeSha",
                "observed_runtime_sha",
              ],
              observedRuntimeSha,
            ],
            [
              ["live_candidate_sha", "liveCandidateSha", "live_candidate_SHA"],
              liveCandidateSha,
            ],
            [["appIdentifier"], installed.app_identifier],
            [["appVersion"], installed.app_version],
            [["appBuildVersion"], installed.app_build_version],
            [["artifactSha256"], installed.artifact_sha256],
          ] as Array<
            readonly [readonly string[], unknown, ((s: string) => string)?]
          >
        ).some(([keys, expectedVal, transform]) => {
          for (const key of keys) {
            if (key in installed && installed[key] !== undefined) {
              if (
                typeof expectedVal !== "string" ||
                typeof installed[key] !== "string"
              ) {
                return true;
              }
              const actual = transform
                ? transform(installed[key].trim())
                : installed[key].trim();
              if (actual !== expectedVal) {
                return true;
              }
            }
          }
          return false;
        });
        if (
          installedFlagIssue !== null ||
          installedDetailFlagIssue !== null ||
          hasInstalledAliasMismatch ||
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
        windowStartUs: startUs,
        windowEndUs: endUs,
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

  for (const requiredPlat of REQUIRED_PLATFORMS) {
    if (!devicesByPlatform.has(requiredPlat)) {
      pushError(
        "MISSING_INSTALLED_BUILD",
        "native_build_candidate",
        "$.devices",
        `Cannot verify installed_build for ${requiredPlat} because its authorized physical device entry is missing.`,
      );
    }
  }

  const platformReadbacksRaw = vb?.platformBackendVersionReadbacks;
  if (platformReadbacksRaw !== undefined && !isRecord(platformReadbacksRaw)) {
    pushError(
      "INVALID_BACKEND_VERSION_READBACK",
      "live_candidate_sha",
      "$.versionBinding.platformBackendVersionReadbacks",
      "platformBackendVersionReadbacks must map platform names to backend version readback receipts.",
    );
  }
  const validatedPlatformReadbacks = new Set<NativePlatform>();
  const seenBackendReadbackRefs = new Map<
    string,
    { atUs: bigint; label: string }
  >();
  const recordBackendReadbackRef = (
    ref: string,
    atUs: bigint | null,
    path: string,
    label: string,
  ): void => {
    if (!ref || atUs === null) {
      return;
    }
    const normRef = normalizeUuidRefForComparison(ref);
    const prev = seenBackendReadbackRefs.get(normRef);
    if (prev === undefined) {
      seenBackendReadbackRefs.set(normRef, { atUs, label });
    } else if (prev.atUs !== atUs) {
      pushError(
        "INVALID_BACKEND_VERSION_READBACK",
        "live_candidate_sha",
        path,
        `${label}.readbackRef cannot reuse ${prev.label}.readbackRef for a distinct observation timestamp.`,
      );
    }
  };
  recordBackendReadbackRef(
    mainBrRef,
    mainBrAtUs,
    "$.versionBinding.backendVersionReadback.readbackRef",
    "backendVersionReadback",
  );
  if (observedAtUs !== null && devicesByPlatform.size > 0) {
    const platformObservedRaw = vb?.platformObservedAtUtc;
    if (platformObservedRaw !== undefined) {
      if (!isRecord(platformObservedRaw)) {
        pushError(
          "OBSERVED_AT_OUTSIDE_AUTH_WINDOW",
          "live_candidate_sha",
          "$.versionBinding.platformObservedAtUtc",
          "platformObservedAtUtc must map each platform to a UTC timestamp within its authorized device test window.",
        );
      } else {
        for (const [plat, devInfo] of devicesByPlatform.entries()) {
          const platTsUs = parseUtcTimestampUs(platformObservedRaw[plat]);
          if (
            platTsUs === null ||
            (devInfo.windowStartUs !== null &&
              devInfo.windowEndUs !== null &&
              (platTsUs < devInfo.windowStartUs ||
                platTsUs > devInfo.windowEndUs))
          ) {
            pushError(
              "OBSERVED_AT_OUTSIDE_AUTH_WINDOW",
              "live_candidate_sha",
              `$.versionBinding.platformObservedAtUtc.${plat}`,
              `platformObservedAtUtc.${plat} must be a valid UTC timestamp inside ${plat} authorized device test window.`,
            );
          } else if (
            isRecord(platformReadbacksRaw) &&
            plat in platformReadbacksRaw &&
            platformReadbacksRaw[plat] !== undefined
          ) {
            const platBrInfo = validateBackendVersionReadbackEntry(
              platformReadbacksRaw[plat],
              `$.versionBinding.platformBackendVersionReadbacks.${plat}`,
              platTsUs,
            );
            validatedPlatformReadbacks.add(plat);
            recordBackendReadbackRef(
              platBrInfo.ref,
              platBrInfo.atUs ?? platTsUs,
              `$.versionBinding.platformBackendVersionReadbacks.${plat}.readbackRef`,
              `platformBackendVersionReadbacks.${plat}`,
            );
          } else if (mainBrAtUs === null || platTsUs !== mainBrAtUs) {
            unverifiedItems.push({
              code: "MISSING_PLATFORM_BACKEND_VERSION_READBACK",
              gate: "live_candidate_sha",
              path: `$.versionBinding.platformObservedAtUtc.${plat}`,
              message: `No matching backend version readback receipt covers platformObservedAtUtc.${plat}.`,
              blocksLiveAcceptance: true,
            });
          }
        }
        const inAnyWindow = Array.from(devicesByPlatform.values()).some(
          (d) =>
            d.windowStartUs !== null &&
            d.windowEndUs !== null &&
            observedAtUs >= d.windowStartUs &&
            observedAtUs <= d.windowEndUs,
        );
        if (!inAnyWindow) {
          pushError(
            "OBSERVED_AT_OUTSIDE_AUTH_WINDOW",
            "live_candidate_sha",
            "$.versionBinding.observedAtUtc",
            "versionBinding.observedAtUtc falls outside all authorized device test windows.",
          );
        }
      }
    } else {
      for (const [plat, d] of devicesByPlatform.entries()) {
        if (
          d.windowStartUs !== null &&
          d.windowEndUs !== null &&
          (observedAtUs < d.windowStartUs || observedAtUs > d.windowEndUs)
        ) {
          pushError(
            "OBSERVED_AT_OUTSIDE_AUTH_WINDOW",
            "live_candidate_sha",
            "$.versionBinding.observedAtUtc",
            `versionBinding.observedAtUtc falls outside ${plat} authorized device test window.`,
          );
          break;
        }
      }
    }
  }
  if (isRecord(platformReadbacksRaw)) {
    for (const plat of REQUIRED_PLATFORMS) {
      if (
        !validatedPlatformReadbacks.has(plat) &&
        plat in platformReadbacksRaw &&
        platformReadbacksRaw[plat] !== undefined
      ) {
        const platBrInfo = validateBackendVersionReadbackEntry(
          platformReadbacksRaw[plat],
          `$.versionBinding.platformBackendVersionReadbacks.${plat}`,
          observedAtUs,
        );
        recordBackendReadbackRef(
          platBrInfo.ref,
          platBrInfo.atUs ?? observedAtUs,
          `$.versionBinding.platformBackendVersionReadbacks.${plat}.readbackRef`,
          `platformBackendVersionReadbacks.${plat}`,
        );
      }
    }
  }

  // 5. Validate scenario records across both platforms
  const scenariosRaw = Array.isArray(input.scenarios) ? input.scenarios : null;
  const seenPlatformScenarios = new Set<string>();
  const opsPlatforms = new Set<NativePlatform>();
  const opsReceiptIds = new Set<string>();
  // Scenario rows have their own device/build/event provenance below.
  const opsLayers: OpsResponseLayer[] = [];
  collectOpsLayers(opsLayers, input, {
    root: { ...input, scenarios: undefined },
  });
  const seenEvidenceHashes = new Set<string>();
  const seenEvidencePaths = new Set<string>();
  const orderRefsByPlatform = new Map<NativePlatform, string>();
  const proofRefsByPlatform = new Map<NativePlatform, string>();
  const scenarioRefsByPlatform = new Map<
    NativePlatform,
    Map<LifecycleScenarioName, string>
  >();
  const allRefsByPlatform = new Map<NativePlatform, Set<string>>();
  const scenarioWindowsByPlatform = new Map<
    NativePlatform,
    Map<LifecycleScenarioName, { startUs: bigint; endUs: bigint; path: string }>
  >();
  const navAcceptedAtByPlatform = new Map<NativePlatform, bigint>();
  const proofPhotoRefsByPlatform = new Map<NativePlatform, Set<string>>();
  const proofPhotoHashesByPlatform = new Map<NativePlatform, Set<string>>();
  const proofSignatureIdsByPlatform = new Map<NativePlatform, Set<string>>();
  const proofExpenseAttachmentIdsByPlatform = new Map<
    NativePlatform,
    Set<string>
  >();
  const explicitOrderIdsByPlatform = new Map<NativePlatform, Set<string>>();
  const explicitTaskIdsByPlatform = new Map<NativePlatform, Set<string>>();
  const explicitVehicleIdsByPlatform = new Map<NativePlatform, Set<string>>();
  const explicitHasNullVehicleIdByPlatform = new Map<NativePlatform, boolean>();
  const explicitAssignmentIdsByPlatform = new Map<
    NativePlatform,
    Set<string>
  >();
  const explicitHasNullAssignmentIdByPlatform = new Map<
    NativePlatform,
    boolean
  >();
  const explicitDispatchJobIdsByPlatform = new Map<
    NativePlatform,
    Set<string>
  >();
  const explicitHasNullDispatchJobIdByPlatform = new Map<
    NativePlatform,
    boolean
  >();
  const explicitAcceptedAtByPlatform = new Map<
    NativePlatform,
    Array<{
      scenario: LifecycleScenarioName;
      path: string;
      acceptedAtUs: bigint;
    }>
  >();
  const explicitCompletedAtByPlatform = new Map<
    NativePlatform,
    Array<{
      scenario: LifecycleScenarioName;
      path: string;
      endUs: bigint | null;
      completedAtUs: bigint;
    }>
  >();
  const explicitNullCompletedAtByPlatform = new Map<
    NativePlatform,
    Array<{
      scenario: LifecycleScenarioName;
      path: string;
      startUs: bigint | null;
      endUs: bigint | null;
      observedAtUs: bigint | null;
    }>
  >();
  const explicitTripMilestonesByPlatform = new Map<
    NativePlatform,
    Array<{
      scenario: LifecycleScenarioName;
      path: string;
      departedAtUs: bigint | null;
      arrivedPickupAtUs: bigint | null;
      startedAtUs: bigint | null;
      startUs: bigint | null;
      endUs: bigint | null;
      observedAtUs: bigint | null;
    }>
  >();
  const explicitNullTripMilestonesByPlatform = new Map<
    NativePlatform,
    Array<{
      field: "departedAt" | "arrivedPickupAt" | "startedAt";
      scenario: LifecycleScenarioName;
      path: string;
      startUs: bigint | null;
      endUs: bigint | null;
      observedAtUs: bigint | null;
      isCompleted: boolean;
    }>
  >();
  const explicitUpdatedAtByPlatform = new Map<
    NativePlatform,
    Array<{
      scenario: LifecycleScenarioName;
      path: string;
      updatedAtUs: bigint;
      isCompletedLocal: boolean;
    }>
  >();
  const recordSameOrderTaskMeta = (
    plat: NativePlatform,
    scenario: LifecycleScenarioName,
    meta: SameOrderTaskMetadata,
    metaPath: string,
    windows: {
      utcStartUs: bigint | null;
      utcEndUs: bigint | null;
      devWindowStartUs: bigint | null;
      devWindowEndUs: bigint | null;
    },
  ): void => {
    if (
      meta.hasInvalidOrRejectedStatus ||
      meta.statuses.length > 1 ||
      (scenario !== "order_accept_trip_navigation" &&
        meta.statuses.includes("proof_pending"))
    ) {
      pushError(
        "INVALID_TASK_STATUS_TRANSITION",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} reports non-accepted or conflicting task status.`,
      );
    }
    if (meta.hasInvalidAcceptedAt || meta.hasNullAcceptedAt) {
      pushError(
        "INVALID_TASK_ACCEPTED_AT",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} reports invalid or null acceptedAt timestamp.`,
      );
    }
    if (meta.acceptedAtValues.length > 0) {
      let platAccList = explicitAcceptedAtByPlatform.get(plat);
      if (!platAccList) {
        platAccList = [];
        explicitAcceptedAtByPlatform.set(plat, platAccList);
      }
      for (const acceptedAtUs of meta.acceptedAtValues) {
        if (
          !isTimestampInWindows(
            acceptedAtUs,
            scenario === "order_accept_trip_navigation"
              ? windows.utcStartUs
              : null,
            windows.utcEndUs,
            windows.devWindowStartUs,
            windows.devWindowEndUs,
          )
        ) {
          pushError(
            "INVALID_TASK_ACCEPTED_AT",
            "background_offline_sos_evidence",
            metaPath,
            `Platform ${plat} scenario ${scenario} acceptedAt falls outside scenario or device window.`,
          );
        }
        platAccList.push({
          scenario,
          path: metaPath,
          acceptedAtUs,
        });
      }
    }
    if (
      meta.hasInvalidCompletedAt ||
      (meta.hasNullCompletedAt && meta.statuses.includes("completed")) ||
      (meta.completedAtValues.length > 0 &&
        meta.statuses.some((s) => s !== "completed"))
    ) {
      pushError(
        "INVALID_TASK_COMPLETED_AT",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} reports invalid, null, or non-completed completedAt timestamp.`,
      );
    } else if (meta.hasNullCompletedAt) {
      let platNullList = explicitNullCompletedAtByPlatform.get(plat);
      if (!platNullList) {
        platNullList = [];
        explicitNullCompletedAtByPlatform.set(plat, platNullList);
      }
      platNullList.push({
        scenario,
        path: metaPath,
        startUs: windows.utcStartUs,
        endUs: windows.utcEndUs,
        observedAtUs: meta.observedAtUs,
      });
    }
    if (meta.completedAtValues.length > 0) {
      let platCompList = explicitCompletedAtByPlatform.get(plat);
      if (!platCompList) {
        platCompList = [];
        explicitCompletedAtByPlatform.set(plat, platCompList);
      }
      for (const completedAtUs of meta.completedAtValues) {
        if (
          !isTimestampInWindows(
            completedAtUs,
            null,
            windows.utcEndUs,
            windows.devWindowStartUs,
            windows.devWindowEndUs,
          )
        ) {
          pushError(
            "INVALID_TASK_COMPLETED_AT",
            "background_offline_sos_evidence",
            metaPath,
            `Platform ${plat} scenario ${scenario} completedAt falls outside scenario or device window.`,
          );
        }
        platCompList.push({
          scenario,
          path: metaPath,
          endUs: windows.utcEndUs,
          completedAtUs,
        });
      }
    }
    if (
      meta.hasInvalidVehicleId ||
      meta.vehicleIds.length > 1 ||
      (meta.vehicleIds.length > 0 && meta.hasNullVehicleId)
    ) {
      pushError(
        "INCONSISTENT_PLATFORM_VEHICLE_ID",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} reports invalid or conflicting vehicleId values.`,
      );
    }
    if (meta.vehicleIds.length > 0) {
      let platVehIds = explicitVehicleIdsByPlatform.get(plat);
      if (!platVehIds) {
        platVehIds = new Set<string>();
        explicitVehicleIdsByPlatform.set(plat, platVehIds);
      }
      for (const vid of meta.vehicleIds) {
        platVehIds.add(vid);
      }
    }
    if (meta.hasNullVehicleId) {
      explicitHasNullVehicleIdByPlatform.set(plat, true);
    }
    if (
      meta.hasInvalidAssignmentId ||
      meta.assignmentIds.length > 1 ||
      (meta.assignmentIds.length > 0 && meta.hasNullAssignmentId)
    ) {
      pushError(
        "INCONSISTENT_PLATFORM_ASSIGNMENT_ID",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} reports invalid or conflicting assignmentId values.`,
      );
    }
    if (meta.assignmentIds.length > 0) {
      let platAsgIds = explicitAssignmentIdsByPlatform.get(plat);
      if (!platAsgIds) {
        platAsgIds = new Set<string>();
        explicitAssignmentIdsByPlatform.set(plat, platAsgIds);
      }
      for (const aid of meta.assignmentIds) {
        platAsgIds.add(aid);
      }
    }
    if (meta.hasNullAssignmentId) {
      explicitHasNullAssignmentIdByPlatform.set(plat, true);
    }
    if (
      meta.hasInvalidDispatchJobId ||
      meta.dispatchJobIds.length > 1 ||
      (meta.dispatchJobIds.length > 0 && meta.hasNullDispatchJobId)
    ) {
      pushError(
        "INCONSISTENT_PLATFORM_DISPATCH_JOB_ID",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} reports invalid or conflicting dispatchJobId values.`,
      );
    }
    if (meta.dispatchJobIds.length > 0) {
      let platJobIds = explicitDispatchJobIdsByPlatform.get(plat);
      if (!platJobIds) {
        platJobIds = new Set<string>();
        explicitDispatchJobIdsByPlatform.set(plat, platJobIds);
      }
      for (const jid of meta.dispatchJobIds) {
        platJobIds.add(jid);
      }
    }
    if (meta.hasNullDispatchJobId) {
      explicitHasNullDispatchJobIdByPlatform.set(plat, true);
    }
    if (
      meta.hasInvalidDepartedAt ||
      meta.hasInvalidArrivedPickupAt ||
      meta.hasInvalidStartedAt ||
      meta.departedAtValues.length > 1 ||
      meta.arrivedPickupAtValues.length > 1 ||
      meta.startedAtValues.length > 1 ||
      (meta.departedAtValues.length > 0 && meta.hasNullDepartedAt) ||
      (meta.arrivedPickupAtValues.length > 0 && meta.hasNullArrivedPickupAt) ||
      (meta.startedAtValues.length > 0 && meta.hasNullStartedAt)
    ) {
      pushError(
        "INVALID_TASK_TRIP_TIMELINE",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} reports invalid or conflicting departedAt/arrivedPickupAt/startedAt timestamps.`,
      );
    }
    const isCompletedStatus = meta.statuses.includes("completed");
    if (
      (meta.hasNullDepartedAt && meta.statuses.includes("enroute_pickup")) ||
      (meta.hasNullArrivedPickupAt &&
        meta.statuses.some(
          (s) =>
            s === "arrived_pickup" ||
            s === "on_trip" ||
            s === "proof_pending" ||
            s === "completed",
        )) ||
      (meta.hasNullStartedAt &&
        meta.statuses.some(
          (s) => s === "on_trip" || s === "proof_pending" || s === "completed",
        ))
    ) {
      pushError(
        "INVALID_TASK_TRIP_TIMELINE",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} reports null departedAt/arrivedPickupAt/startedAt inconsistent with task status.`,
      );
    }
    for (const [hasNull, fieldName] of [
      [meta.hasNullDepartedAt, "departedAt"],
      [meta.hasNullArrivedPickupAt, "arrivedPickupAt"],
      [meta.hasNullStartedAt, "startedAt"],
    ] as const) {
      if (hasNull) {
        let platNullMiles = explicitNullTripMilestonesByPlatform.get(plat);
        if (!platNullMiles) {
          platNullMiles = [];
          explicitNullTripMilestonesByPlatform.set(plat, platNullMiles);
        }
        platNullMiles.push({
          field: fieldName,
          scenario,
          path: metaPath,
          startUs: windows.utcStartUs,
          endUs: windows.utcEndUs,
          observedAtUs: meta.observedAtUs,
          isCompleted: isCompletedStatus,
        });
      }
    }
    const departedAtUs = meta.departedAtValues[0] ?? null;
    const arrivedPickupAtUs = meta.arrivedPickupAtValues[0] ?? null;
    const startedAtUs = meta.startedAtValues[0] ?? null;
    const milestoneTsValues = [
      ...meta.departedAtValues,
      ...meta.arrivedPickupAtValues,
      ...meta.startedAtValues,
    ];
    for (const mTs of milestoneTsValues) {
      if (
        !isTimestampInWindows(
          mTs,
          null,
          windows.utcEndUs,
          windows.devWindowStartUs,
          windows.devWindowEndUs,
        ) ||
        (meta.observedAtUs !== null && mTs > meta.observedAtUs)
      ) {
        pushError(
          "INVALID_TASK_TRIP_TIMELINE",
          "background_offline_sos_evidence",
          metaPath,
          `Platform ${plat} scenario ${scenario} trip milestone timestamp falls outside scenario/device window or postdates observation timestamp.`,
        );
      }
    }
    if (
      (meta.statuses.includes("accepted") &&
        (departedAtUs !== null ||
          arrivedPickupAtUs !== null ||
          startedAtUs !== null)) ||
      (meta.statuses.includes("enroute_pickup") &&
        (arrivedPickupAtUs !== null || startedAtUs !== null)) ||
      (meta.statuses.includes("arrived_pickup") && startedAtUs !== null)
    ) {
      pushError(
        "INVALID_TASK_TRIP_TIMELINE",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} reports trip milestone timestamp ahead of task status.`,
      );
    }
    const orderedStagePairs: Array<readonly [bigint | null, bigint | null]> = [
      [meta.acceptedAtUs, departedAtUs],
      [meta.acceptedAtUs, arrivedPickupAtUs],
      [meta.acceptedAtUs, startedAtUs],
      [departedAtUs, arrivedPickupAtUs],
      [departedAtUs, startedAtUs],
      [departedAtUs, meta.completedAtUs],
      [arrivedPickupAtUs, startedAtUs],
      [arrivedPickupAtUs, meta.completedAtUs],
      [startedAtUs, meta.completedAtUs],
    ];
    if (
      orderedStagePairs.some(
        ([earlier, later]) =>
          earlier !== null && later !== null && earlier > later,
      )
    ) {
      pushError(
        "INVALID_TASK_TRIP_TIMELINE",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} violates acceptedAt <= departedAt <= arrivedPickupAt <= startedAt <= completedAt chronology.`,
      );
    }
    if (
      departedAtUs !== null ||
      arrivedPickupAtUs !== null ||
      startedAtUs !== null
    ) {
      let platMileList = explicitTripMilestonesByPlatform.get(plat);
      if (!platMileList) {
        platMileList = [];
        explicitTripMilestonesByPlatform.set(plat, platMileList);
      }
      platMileList.push({
        scenario,
        path: metaPath,
        departedAtUs,
        arrivedPickupAtUs,
        startedAtUs,
        startUs: windows.utcStartUs,
        endUs: windows.utcEndUs,
        observedAtUs: meta.observedAtUs,
      });
    }
    if (meta.hasInvalidUpdatedAt) {
      pushError(
        "INVALID_TASK_UPDATED_AT",
        "background_offline_sos_evidence",
        metaPath,
        `Platform ${plat} scenario ${scenario} reports invalid or null updatedAt timestamp.`,
      );
    }
    if (meta.updatedAtValues.length > 0) {
      let platUpdList = explicitUpdatedAtByPlatform.get(plat);
      if (!platUpdList) {
        platUpdList = [];
        explicitUpdatedAtByPlatform.set(plat, platUpdList);
      }
      for (const updatedAtUs of meta.updatedAtValues) {
        if (
          !isTimestampInWindows(
            updatedAtUs,
            scenario === "order_accept_trip_navigation"
              ? windows.utcStartUs
              : null,
            windows.utcEndUs,
            windows.devWindowStartUs,
            windows.devWindowEndUs,
          ) ||
          meta.acceptedAtValues.some((a) => updatedAtUs < a) ||
          milestoneTsValues.some((mTs) => updatedAtUs < mTs) ||
          meta.completedAtValues.some((c) => updatedAtUs < c)
        ) {
          pushError(
            "INVALID_TASK_UPDATED_AT",
            "background_offline_sos_evidence",
            metaPath,
            `Platform ${plat} scenario ${scenario} updatedAt precedes acceptedAt/completedAt or falls outside scenario window.`,
          );
        }
        platUpdList.push({
          scenario,
          path: metaPath,
          updatedAtUs,
          isCompletedLocal: meta.statuses.includes("completed"),
        });
      }
    }
    if (
      windows.utcStartUs !== null &&
      windows.utcEndUs !== null &&
      meta.statuses.length > 0
    ) {
      let platObsList = taskStatusObsByPlatform.get(plat);
      if (!platObsList) {
        platObsList = [];
        taskStatusObsByPlatform.set(plat, platObsList);
      }
      for (const st of meta.statuses) {
        platObsList.push({
          scenario,
          path: metaPath,
          startUs: windows.utcStartUs,
          endUs: windows.utcEndUs,
          status: st,
          completedAtUs: meta.completedAtUs,
          observedAtUs: meta.observedAtUs,
        });
      }
    }
  };
  const scenarioDriverIdsByPlatform = new Map<
    NativePlatform,
    Array<{
      scenario: LifecycleScenarioName;
      driverId: string;
      normalizedDriverId: string;
      path: string;
    }>
  >();
  const sosAckObsByPlatform = new Map<
    NativePlatform,
    Array<{
      path: string;
      ackByRefs: string[];
      ackAtUsList: bigint[];
    }>
  >();
  const sosEventObsByPlatform = new Map<
    NativePlatform,
    Array<{
      path: string;
      clientEventIds: string[];
      origTrigUsList: bigint[];
      srvRecvUsList: bigint[];
      incidentIds: string[];
      eventNos: string[];
      fleetReportConfirmedUsList: bigint[];
      timelineIds: string[];
      attachmentIds: string[];
      timelineFacts: SosTimelineImmutableFact[];
      hasTimelineArray: boolean;
      readbackTsUs: bigint | null;
      maxTimelineRecUs: bigint | null;
      primarySosEventId: string | null;
      driverIds: string[];
      orderIds: string[];
      hasNullOrderId: boolean;
      taskIds: string[];
      hasNullTaskId: boolean;
      vehicleIds: string[];
      hasNullVehicleId: boolean;
    }>
  >();
  const pushDeliveredAtObsByPlatform = new Map<
    NativePlatform,
    Array<{ path: string; deliveredAtUs: bigint }>
  >();
  const pushReceivedAtObsByPlatform = new Map<
    NativePlatform,
    Array<{ path: string; receivedAtUs: bigint }>
  >();
  const pushDeviceBindingsByPlatform = new Map<
    NativePlatform,
    Array<{ deviceIds: string[]; bindingIds: string[]; path: string }>
  >();
  const taskStatusObsByPlatform = new Map<
    NativePlatform,
    Array<{
      scenario: LifecycleScenarioName;
      path: string;
      startUs: bigint;
      endUs: bigint;
      status: AcceptedDriverTaskStatus;
      completedAtUs: bigint | null;
      observedAtUs: bigint | null;
    }>
  >();
  const proofObsByPlatform = new Map<
    NativePlatform,
    Array<{
      scenario: LifecycleScenarioName;
      path: string;
      endUs: bigint | null;
      observedAtUs: bigint | null;
      photoRefs: Set<string>;
      photoHashes: Set<string>;
      photoRefHashPairs: Map<string, Set<string>>;
      signatureIds: Set<string>;
      hasExplicitNullSignature: boolean;
      expenseItems: Map<string, number>;
      expenseAttachmentIds: Set<string>;
      hasExpenseItemsField: boolean;
      hasProofObject: boolean;
      hasOrderObject: boolean;
      proofRequirements: ExtractedProofRequirementsSummary;
    }>
  >();
  const explicitNullProofByPlatform = new Map<
    NativePlatform,
    Array<{
      scenario: LifecycleScenarioName;
      path: string;
      startUs: bigint | null;
      endUs: bigint | null;
      observedAtUs: bigint | null;
      isCompletedLocal: boolean;
      kind: "null_only" | "empty_or_invalid";
    }>
  >();
  const authBindingsByPlatform = new Map<
    NativePlatform,
    {
      bindingIds: Set<string>;
      deviceIds: Set<string>;
      driverIds: Set<string>;
      issuedAtUs: bigint | null;
      sessionIssuedAtUsList: Set<bigint>;
      bindingIssuedAtUsList: Set<bigint>;
    }
  >();
  const cleanupBindingsByPlatform = new Map<
    NativePlatform,
    {
      bindingIds: Set<string>;
      deviceIds: Set<string>;
      driverIds: Set<string>;
      revokedAtUs: bigint | null;
      isMultiBindingList: boolean;
    }
  >();
  const cleanupSourcesByPlatform = new Map<
    NativePlatform,
    Array<{
      isMultiBindingList: boolean;
      outerDriverId: string | null;
      records: ExtractedDeviceBindingRecord[];
      path: string;
    }>
  >();
  const srObservedAtByPlatformScenario = new Map<string, bigint>();
  const seenClientObsByPlatform = new Map<
    NativePlatform,
    Map<string, LifecycleScenarioName>
  >();
  const seenServerObsByPlatform = new Map<
    NativePlatform,
    Map<
      string,
      { scenario: LifecycleScenarioName; isStructuredSameOrder: boolean }
    >
  >();
  const pushEventIds = new Set<string>();
  const sosEventIds = new Set<string>();
  const scenarioCrossPlatformTexts: Array<{
    platform: NativePlatform;
    compositeKey: string;
    sPath: string;
    observedClient: string;
    observedServerOrRecipient: string;
    embeddedRootText: string;
  }> = [];
  const referencedFilesToCheck: Array<{
    opsDetail: OpsDetail | null | undefined;
    opsReadback?: { value: unknown; atUs: bigint | null };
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
    utcStart: string;
    utcEnd: string;
    utcStartUs: bigint | null;
    utcEndUs: bigint | null;
    deviceWindowStartUs: bigint | null;
    deviceWindowEndUs: bigint | null;
    observedClient: string;
    observedServerOrRecipient: string;
    cleanup: string;
    detailKey: string;
    detailValue: unknown;
    syntheticTaskEventRef: string;
    pushEventId: string | null;
    sosEventId: string | null;
    isolatedSosRecipientRef: string | null;
    sosEmittedAtUs: bigint | null;
    sosIngestedAtUs: bigint | null;
    sosAckedAtUs: bigint | null;
    sosSettledAtUs: bigint | null;
    navAcceptedAtUs: bigint | null;
    pushDeliveredAtUs: bigint | null;
    pushReceivedAtUs: bigint | null;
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
      const seenKey = compositeKey;
      seenPlatformScenarios.add(seenKey);

      const recFlagIssue =
        inspectNegativeOrNonPhysicalObjectFlags(rec, {
          checkOutcome: false,
        }) ?? inspectNegativeScenarioDetailFlags(rec);
      if (recFlagIssue !== null) {
        pushError(
          "NEGATIVE_SCENARIO_FLAG",
          "background_offline_sos_evidence",
          sPath,
          `Scenario ${compositeKey} reports negative/non-passing flag (${recFlagIssue}).`,
        );
      }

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

      const utcStart = parseUtcTimestampUs(rec.UTC_start);
      const utcEnd = parseUtcTimestampUs(rec.UTC_end);
      if (utcStart === null || utcEnd === null || utcStart > utcEnd) {
        pushError(
          "INVALID_SCENARIO_TIMESTAMPS",
          "background_offline_sos_evidence",
          sPath,
          `Scenario ${compositeKey} requires valid UTC_start <= UTC_end.`,
        );
      } else {
        let platWindows = scenarioWindowsByPlatform.get(plat);
        if (!platWindows) {
          platWindows = new Map();
          scenarioWindowsByPlatform.set(plat, platWindows);
        }
        platWindows.set(scenarioName as LifecycleScenarioName, {
          startUs: utcStart,
          endUs: utcEnd,
          path: sPath,
        });
        if (
          devInfo &&
          devInfo.windowStartUs !== null &&
          devInfo.windowEndUs !== null &&
          (utcStart < devInfo.windowStartUs || utcEnd > devInfo.windowEndUs)
        ) {
          pushError(
            "OUTSIDE_AUTHORIZATION_WINDOW",
            "authorized_android_ios_devices",
            sPath,
            `Scenario ${compositeKey} timestamps fall outside authorized device window.`,
          );
        }
      }

      if (
        !isValidReferenceId(rec.synthetic_task_event_ref, {
          allowSyntheticTaskPrefix: true,
        })
      ) {
        pushError(
          "PLACEHOLDER_SCENARIO_FIELD",
          "background_offline_sos_evidence",
          `${sPath}.synthetic_task_event_ref`,
          `Scenario ${compositeKey} field synthetic_task_event_ref must be a concrete non-placeholder reference.`,
        );
      }
      const taskRef = isNonEmptyString(rec.synthetic_task_event_ref)
        ? rec.synthetic_task_event_ref.trim()
        : "";
      const detailKey =
        SCENARIO_DETAIL_KEY_MAP[scenarioName as LifecycleScenarioName];
      const checkedOps =
        rec.ops_detail === undefined
          ? null
          : checkOpsDetail(rec, parseUtcTimestampUs, isValidReferenceId);
      const opsDetail = typeof checkedOps === "string" ? undefined : checkedOps;
      const pushDetailRec = isRecord(rec.push_detail) ? rec.push_detail : null;
      const sosDetailRec = isRecord(rec.sos_detail) ? rec.sos_detail : null;
      const navDetailRec = isRecord(rec.navigation_detail)
        ? rec.navigation_detail
        : null;
      const sosTimelineForScenario: SosTimelineContext | undefined =
        scenarioName === "offline_sos_recovery_and_settlement" && sosDetailRec
          ? {
              emittedUs: parseUtcTimestampUs(sosDetailRec.emitted_at_utc),
              ingestedUs: parseUtcTimestampUs(
                sosDetailRec.server_ingested_at_utc,
              ),
              ackedUs: parseUtcTimestampUs(sosDetailRec.recipient_acked_at_utc),
              settledUs: parseUtcTimestampUs(
                sosDetailRec.recipient_settled_at_utc,
              ),
            }
          : undefined;
      const pushDeliveredAtForScenario =
        scenarioName === "push_notification_delivery" && pushDetailRec
          ? parseUtcTimestampUs(
              pushDetailRec.delivered_at_utc ??
                pushDetailRec.deliveredAtUtc ??
                pushDetailRec.delivered_at ??
                pushDetailRec.deliveredAt,
            )
          : null;
      const pushReceivedAtForScenario =
        scenarioName === "push_notification_delivery" && pushDetailRec
          ? parseUtcTimestampUs(
              pushDetailRec.received_at_utc ??
                pushDetailRec.receivedAtUtc ??
                pushDetailRec.received_at ??
                pushDetailRec.receivedAt,
            )
          : null;
      const scenarioDeviceAlias = isNonEmptyString(rec.device_alias)
        ? rec.device_alias.trim()
        : "";
      const scenarioOs = isNonEmptyString(rec.OS) ? rec.OS.trim() : "";
      const scenarioBuildReceiptRef = isNonEmptyString(rec.build_receipt_ref)
        ? rec.build_receipt_ref.trim()
        : "";
      const scenarioSourceSha = isValidSha40(rec.source_SHA)
        ? rec.source_SHA
        : null;
      const scenarioObservedRuntimeSha = isValidSha40(rec.observed_runtime_SHA)
        ? rec.observed_runtime_SHA
        : null;
      const navAcceptedAtForScenario =
        scenarioName === "order_accept_trip_navigation" && navDetailRec
          ? parseUtcTimestampUs(navDetailRec.accepted_at_utc)
          : null;
      const recMetaMismatch = findScenarioBindingMetadataMismatch(rec, {
        platform: plat,
        deviceAlias: devInfo ? devInfo.alias : scenarioDeviceAlias,
        scenario: scenarioName as LifecycleScenarioName,
        sourceSha: artifactSourceSha ?? scenarioSourceSha,
        observedRuntimeSha: observedRuntimeSha ?? scenarioObservedRuntimeSha,
        os: devInfo ? devInfo.os : scenarioOs,
        buildReceiptRef: bundleBuildReceiptRef || scenarioBuildReceiptRef,
        syntheticTaskEventRef: taskRef,
        liveCandidateSha,
        isolatedSosRecipientRef,
      });
      if (recMetaMismatch !== null) {
        const recMismatchGate: OriginalAcceptanceKey =
          recMetaMismatch === "source_SHA" ||
          recMetaMismatch === "build_receipt_ref"
            ? "native_build_candidate"
            : recMetaMismatch === "observed_runtime_SHA" ||
                recMetaMismatch === "live_candidate_sha"
              ? "live_candidate_sha"
              : recMetaMismatch === "device_alias" || recMetaMismatch === "OS"
                ? "authorized_android_ios_devices"
                : "background_offline_sos_evidence";
        pushError(
          "SCENARIO_METADATA_ALIAS_MISMATCH",
          recMismatchGate,
          `${sPath}.${recMetaMismatch}`,
          `Scenario ${compositeKey} metadata alias field (${recMetaMismatch}) does not match canonical scenario binding.`,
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
        } else if (textField !== "expected") {
          if (isSyntheticOrNonLiveObservationText(String(rec[textField]))) {
            pushError(
              "SYNTHETIC_EVIDENCE_REJECTED",
              "bundle",
              `${sPath}.${textField}`,
              `Scenario ${compositeKey} field ${textField} cannot originate from synthetic or fixture evidence.`,
            );
          } else if (
            isNegativeOrMissingReadbackText(rec[textField], {
              scenario: scenarioName as LifecycleScenarioName,
              field: textField,
            })
          ) {
            pushError(
              "MISSING_OR_NEGATIVE_READBACK_TEXT",
              "background_offline_sos_evidence",
              `${sPath}.${textField}`,
              `Scenario ${compositeKey} field ${textField} reports missing or negative readback/verification.`,
            );
          } else if (
            textField === "observed_client" ||
            textField === "observed_server_or_recipient"
          ) {
            const structuredIssue = inspectStructuredObservation(
              String(rec[textField]),
              {
                opsDetail,
                platform: plat,
                deviceAlias: scenarioDeviceAlias,
                os: scenarioOs,
                buildReceiptRef: scenarioBuildReceiptRef,
                sourceSha: scenarioSourceSha,
                observedRuntimeSha: scenarioObservedRuntimeSha,
                liveCandidateSha,
                isolatedSosRecipientRef,
                scenario: scenarioName as LifecycleScenarioName,
                expectedTaskRef: taskRef,
                utcStartUs: utcStart,
                utcEndUs: utcEnd,
                devWindowStartUs: devInfo ? devInfo.windowStartUs : null,
                devWindowEndUs: devInfo ? devInfo.windowEndUs : null,
                field: textField,
                navAcceptedAtUs: navAcceptedAtForScenario,
                sosTimeline: sosTimelineForScenario,
                pushDeliveredAtUs: pushDeliveredAtForScenario,
                pushReceivedAtUs: pushReceivedAtForScenario,
              },
            );
            if (structuredIssue !== null) {
              if (
                scenarioName === "auth_and_keyboard_input" &&
                structuredIssue === "unrelated_or_incomplete_auth_payload"
              ) {
                unverifiedItems.push({
                  code: "AUTH_SESSION_CORRELATION_UNVERIFIED",
                  gate: "background_offline_sos_evidence",
                  path: `${sPath}.${textField}`,
                  message: `Scenario ${compositeKey} field ${textField} lacks effective session/device/driver correlation.`,
                  blocksLiveAcceptance: true,
                });
              }
              pushError(
                scenarioName === "order_accept_trip_navigation"
                  ? "ORDER_ACCEPTANCE_NOT_PROVEN"
                  : "MISSING_OR_NEGATIVE_READBACK_TEXT",
                "background_offline_sos_evidence",
                `${sPath}.${textField}`,
                `Scenario ${compositeKey} field ${textField} indicates failed/incomplete state (${structuredIssue}).`,
              );
            } else {
              const trimmedObs = String(rec[textField]).trim();
              const isStructuredObs = looksLikeStructuredJson(trimmedObs);
              if (!isStructuredObs) {
                const foreignScenario = findForeignScenarioMention(
                  trimmedObs,
                  scenarioName as LifecycleScenarioName,
                );
                const foreignTaskRef = findForeignTaskEventRefInText(
                  trimmedObs,
                  {
                    scenario: scenarioName as LifecycleScenarioName,
                    expectedTaskRef: taskRef,
                    deviceAlias: scenarioDeviceAlias,
                    isolatedSosRecipientRef,
                    buildReceiptRef: scenarioBuildReceiptRef,
                  },
                );
                if (foreignScenario !== null) {
                  pushError(
                    "CROSS_SCENARIO_OBSERVATION_MISMATCH",
                    "background_offline_sos_evidence",
                    `${sPath}.${textField}`,
                    `Scenario ${compositeKey} field ${textField} references foreign scenario "${foreignScenario}" without matching current scenario evidence.`,
                  );
                } else if (foreignTaskRef !== null) {
                  pushError(
                    "OBSERVATION_TASK_EVENT_REF_MISMATCH",
                    "background_offline_sos_evidence",
                    `${sPath}.${textField}`,
                    `Scenario ${compositeKey} field ${textField} references mismatched task/event ref "${foreignTaskRef}" instead of "${taskRef}".`,
                  );
                } else if (
                  !hasDistinguishableScenarioObservation(trimmedObs, {
                    scenario: scenarioName as LifecycleScenarioName,
                    field: textField,
                    deviceAlias: scenarioDeviceAlias,
                    expectedTaskRef: taskRef,
                    isolatedSosRecipientRef,
                  })
                ) {
                  unverifiedItems.push({
                    code: "OBSERVATION_READBACK_UNDISTINGUISHABLE",
                    gate: "background_offline_sos_evidence",
                    path: `${sPath}.${textField}`,
                    message: `Scenario ${compositeKey} field ${textField} lacks distinguishable scenario-specific readback or reference correlation.`,
                    blocksLiveAcceptance: true,
                  });
                }
              }
              const normalizedObs = trimmedObs
                .toLowerCase()
                .replace(/\s+/g, " ");
              if (textField === "observed_client") {
                let platSeen = seenClientObsByPlatform.get(plat);
                if (!platSeen) {
                  platSeen = new Map<string, LifecycleScenarioName>();
                  seenClientObsByPlatform.set(plat, platSeen);
                }
                const prevScenario = platSeen.get(normalizedObs);
                if (
                  prevScenario !== undefined &&
                  prevScenario !== (scenarioName as LifecycleScenarioName)
                ) {
                  pushError(
                    "REUSED_SCENARIO_OBSERVATION",
                    "background_offline_sos_evidence",
                    `${sPath}.${textField}`,
                    `Scenario ${compositeKey} field ${textField} reuses the exact observation from "${prevScenario}".`,
                  );
                } else if (prevScenario === undefined) {
                  platSeen.set(
                    normalizedObs,
                    scenarioName as LifecycleScenarioName,
                  );
                }
              } else {
                const isStructuredSameOrder =
                  SAME_ORDER_RECOVERY_OR_PROOF_SCENARIOS.has(
                    scenarioName as LifecycleScenarioName,
                  ) && isStructuredObs;
                let platSeen = seenServerObsByPlatform.get(plat);
                if (!platSeen) {
                  platSeen = new Map<
                    string,
                    {
                      scenario: LifecycleScenarioName;
                      isStructuredSameOrder: boolean;
                    }
                  >();
                  seenServerObsByPlatform.set(plat, platSeen);
                }
                const prevEntry = platSeen.get(normalizedObs);
                if (
                  prevEntry !== undefined &&
                  prevEntry.scenario !==
                    (scenarioName as LifecycleScenarioName) &&
                  !(isStructuredSameOrder && prevEntry.isStructuredSameOrder)
                ) {
                  pushError(
                    "REUSED_SCENARIO_OBSERVATION",
                    "background_offline_sos_evidence",
                    `${sPath}.${textField}`,
                    `Scenario ${compositeKey} field ${textField} reuses the exact observation from "${prevEntry.scenario}".`,
                  );
                } else if (prevEntry === undefined) {
                  platSeen.set(normalizedObs, {
                    scenario: scenarioName as LifecycleScenarioName,
                    isStructuredSameOrder,
                  });
                }
              }
            }
          }
        }
      }
      if (
        isNonEmptyString(rec.observed_client) &&
        isNonEmptyString(rec.observed_server_or_recipient)
      ) {
        const trimmedClientObs = String(rec.observed_client).trim();
        const trimmedServerObs = String(
          rec.observed_server_or_recipient,
        ).trim();
        const normClientObs = trimmedClientObs
          .toLowerCase()
          .replace(/\s+/g, " ");
        const normServerObs = trimmedServerObs
          .toLowerCase()
          .replace(/\s+/g, " ");
        const clientDedupObs = extractStructuredObservationsForDedup(
          trimmedClientObs,
          scenarioName as LifecycleScenarioName,
        );
        const serverDedupObs = extractStructuredObservationsForDedup(
          trimmedServerObs,
          scenarioName as LifecycleScenarioName,
        );
        let sameStructuredClientAndServer = false;
        for (const parsedClientObs of clientDedupObs) {
          for (const parsedServerObs of serverDedupObs) {
            if (
              isSameStructuredClientServerCopy(parsedClientObs, parsedServerObs)
            ) {
              sameStructuredClientAndServer = true;
              break;
            }
          }
          if (sameStructuredClientAndServer) {
            break;
          }
        }
        if (
          sameStructuredClientAndServer ||
          (normClientObs !== "" && normClientObs === normServerObs)
        ) {
          pushError(
            "REUSED_SCENARIO_OBSERVATION",
            "background_offline_sos_evidence",
            `${sPath}.observed_server_or_recipient`,
            `Scenario ${compositeKey} observed_client and observed_server_or_recipient cannot be identical copies without independent observation.`,
          );
        }
        if (clientDedupObs.length > 0) {
          for (const parsedClientObs of clientDedupObs) {
            if (
              isSameStructuredClientServerContainerCopy(
                parsedClientObs,
                rec,
                ROW_ROOT_WRAPPER_KEYS,
              )
            ) {
              pushError(
                "REUSED_SCENARIO_OBSERVATION",
                "background_offline_sos_evidence",
                sPath,
                `Scenario ${compositeKey} observed_client cannot copy the embedded row root server data without independent observation.`,
              );
              break;
            }
          }
          const canonicalDetailKey =
            SCENARIO_DETAIL_KEY_MAP[scenarioName as LifecycleScenarioName];
          const detailContainer = rec[canonicalDetailKey];
          if (isRecord(detailContainer)) {
            for (const parsedClientObs of clientDedupObs) {
              if (
                isSameStructuredClientServerContainerCopy(
                  parsedClientObs,
                  detailContainer,
                  DETAIL_WRAPPER_KEYS_BY_KEY[canonicalDetailKey] ??
                    EMPTY_WRAPPER_KEYS,
                )
              ) {
                pushError(
                  "REUSED_SCENARIO_OBSERVATION",
                  "background_offline_sos_evidence",
                  `${sPath}.${canonicalDetailKey}`,
                  `Scenario ${compositeKey} observed_client cannot copy the embedded ${canonicalDetailKey} server data without independent observation.`,
                );
                break;
              }
            }
          }
        }
      }
      if (SAME_ORDER_SCENARIOS.has(scenarioName as LifecycleScenarioName)) {
        const hasRowOuterProof =
          ("proof" in rec && rec.proof !== undefined) ||
          ("photos" in rec && rec.photos !== undefined) ||
          ("proofRequirements" in rec && rec.proofRequirements !== undefined) ||
          ("proof_requirements" in rec && rec.proof_requirements !== undefined);
        if (hasRowOuterProof) {
          const requireRowProof =
            (scenarioName === "proof_photo_capture_and_readback" &&
              (("proof" in rec && rec.proof !== undefined) ||
                ("photos" in rec && rec.photos !== undefined))) ||
            (rec.proof !== null && rec.proof !== undefined) ||
            ("photos" in rec && rec.photos !== undefined);
          const rowProofIssue = validateStructuredProofPayload(
            rec,
            rec,
            [rec],
            requireRowProof,
          );
          if (rowProofIssue !== null) {
            pushError(
              "INVALID_PROOF_DETAIL_PAYLOAD",
              "background_offline_sos_evidence",
              sPath,
              `Scenario ${compositeKey} outer proof fields are invalid (${rowProofIssue}).`,
            );
          }
        }
        const clientProof = extractProofPhotoArtifacts(rec.observed_client);
        const serverProof = extractProofPhotoArtifacts(
          rec.observed_server_or_recipient,
        );
        const detailProof: ExtractedProofPhotoArtifacts =
          scenarioName === "proof_photo_capture_and_readback"
            ? extractProofPhotoArtifacts(rec.proof_detail)
            : createEmptyProofArtifacts();
        const rowRootProof = extractProofPhotoArtifacts(rec, false);
        const proofSources = [
          clientProof,
          serverProof,
          detailProof,
          rowRootProof,
        ];
        let hasProofSourceMismatch = proofSources.some(
          (src) => hasInternalPhotoPairConflict(src) || src.hasInternalConflict,
        );
        for (
          let i = 0;
          i < proofSources.length && !hasProofSourceMismatch;
          i += 1
        ) {
          for (
            let j = i + 1;
            j < proofSources.length && !hasProofSourceMismatch;
            j += 1
          ) {
            if (proofArtifactsConflict(proofSources[i]!, proofSources[j]!)) {
              hasProofSourceMismatch = true;
            }
          }
        }
        if (hasProofSourceMismatch) {
          pushError(
            "PROOF_PHOTO_CLIENT_SERVER_MISMATCH",
            "background_offline_sos_evidence",
            sPath,
            `Scenario ${compositeKey} client, server, and proof_detail proof artifacts do not match.`,
          );
        }
        const combinedRefs = new Set<string>([
          ...clientProof.photoRefs,
          ...serverProof.photoRefs,
          ...detailProof.photoRefs,
          ...rowRootProof.photoRefs,
        ]);
        const combinedHashes = new Set<string>([
          ...clientProof.photoHashes,
          ...serverProof.photoHashes,
          ...detailProof.photoHashes,
          ...rowRootProof.photoHashes,
        ]);
        const combinedPairs = new Map<string, Set<string>>();
        for (const src of proofSources) {
          for (const [ref, hashes] of src.photoRefHashPairs) {
            for (const hash of hashes) {
              addPhotoRefHashPair(combinedPairs, ref, hash);
            }
          }
        }
        const combinedSignatures = new Set<string>([
          ...clientProof.signatureIds,
          ...serverProof.signatureIds,
          ...detailProof.signatureIds,
          ...rowRootProof.signatureIds,
        ]);
        const combinedNullSignature =
          clientProof.hasExplicitNullSignature ||
          serverProof.hasExplicitNullSignature ||
          rowRootProof.hasExplicitNullSignature;
        const expenseSource = proofSources.find((s) => s.hasExpenseItemsField);
        const combinedExpenseItems = new Map<string, number>(
          expenseSource ? expenseSource.expenseItems : [],
        );
        const combinedExpenseAttachmentIds = new Set<string>(
          expenseSource ? expenseSource.expenseAttachmentIds : [],
        );
        const combinedHasProofObject =
          clientProof.hasProofObject ||
          serverProof.hasProofObject ||
          detailProof.hasProofObject ||
          rowRootProof.hasProofObject;
        const combinedHasOrderObject =
          clientProof.hasOrderObject ||
          serverProof.hasOrderObject ||
          detailProof.hasOrderObject ||
          rowRootProof.hasOrderObject;
        const combinedProofRequirements = mergeProofRequirements([
          clientProof.proofRequirements,
          serverProof.proofRequirements,
          detailProof.proofRequirements,
          rowRootProof.proofRequirements,
        ]);
        const rowMetaList = extractSameOrderTaskMetadataList(rec);
        const rowMeta = rowMetaList[0] ?? null;
        const clientMetaList = isNonEmptyString(rec.observed_client)
          ? extractSameOrderTaskMetadataList(rec.observed_client)
          : [];
        const serverMetaList = isNonEmptyString(
          rec.observed_server_or_recipient,
        )
          ? extractSameOrderTaskMetadataList(rec.observed_server_or_recipient)
          : [];
        const hasConcreteProofData = (
          a: ExtractedProofPhotoArtifacts,
        ): boolean =>
          a.photoRefs.size > 0 ||
          a.photoHashes.size > 0 ||
          a.signatureIds.size > 0 ||
          a.hasExplicitNullSignature ||
          a.hasExpenseItemsField ||
          a.hasProofObject;
        const proofObservedAtCandidates: bigint[] = [];
        for (const rawFieldText of [
          rec.observed_server_or_recipient,
          rec.observed_client,
        ]) {
          if (!isNonEmptyString(rawFieldText)) {
            continue;
          }
          for (const obs of extractValidStructuredObservationsFromString(
            rawFieldText,
          )) {
            if (!isRecord(obs.payload)) {
              continue;
            }
            const segProof = extractProofPhotoArtifacts(obs.payload);
            if (!hasConcreteProofData(segProof)) {
              continue;
            }
            const segTsUs = obs.hasMetaTimestamp
              ? parseUtcTimestampUs(obs.metaTimestampRaw)
              : null;
            const segMeta = extractSameOrderTaskMetadata(obs.payload, segTsUs);
            if (segMeta.observedAtUs !== null) {
              proofObservedAtCandidates.push(segMeta.observedAtUs);
            }
          }
        }
        if (
          hasConcreteProofData(rowRootProof) &&
          rowMeta !== null &&
          rowMeta.observedAtUs !== null
        ) {
          proofObservedAtCandidates.push(rowMeta.observedAtUs);
        }
        const proofObservedAtUs =
          proofObservedAtCandidates.length > 0
            ? proofObservedAtCandidates.reduce((a, b) => (a > b ? a : b))
            : null;
        if (
          combinedRefs.size > 0 ||
          combinedHashes.size > 0 ||
          combinedSignatures.size > 0 ||
          combinedNullSignature ||
          expenseSource !== undefined ||
          combinedHasProofObject ||
          combinedProofRequirements.present
        ) {
          let platProofObs = proofObsByPlatform.get(plat);
          if (!platProofObs) {
            platProofObs = [];
            proofObsByPlatform.set(plat, platProofObs);
          }
          platProofObs.push({
            scenario: scenarioName as LifecycleScenarioName,
            path: sPath,
            endUs: utcEnd,
            observedAtUs: proofObservedAtUs,
            photoRefs: combinedRefs,
            photoHashes: combinedHashes,
            photoRefHashPairs: combinedPairs,
            signatureIds: combinedSignatures,
            hasExplicitNullSignature: combinedNullSignature,
            expenseItems: combinedExpenseItems,
            expenseAttachmentIds: combinedExpenseAttachmentIds,
            hasExpenseItemsField: expenseSource !== undefined,
            hasProofObject: combinedHasProofObject,
            hasOrderObject: combinedHasOrderObject,
            proofRequirements: combinedProofRequirements,
          });
        }
        const recordNullProofSource = (
          val: unknown,
          srcPath: string,
          meta: SameOrderTaskMetadata | null,
        ) => {
          const nullKind = inspectNullOrEmptyProof(val);
          if (nullKind === "none") {
            return;
          }
          let platNullList = explicitNullProofByPlatform.get(plat);
          if (!platNullList) {
            platNullList = [];
            explicitNullProofByPlatform.set(plat, platNullList);
          }
          platNullList.push({
            scenario: scenarioName as LifecycleScenarioName,
            path: srcPath,
            startUs: utcStart,
            endUs: utcEnd,
            observedAtUs: meta?.observedAtUs ?? null,
            isCompletedLocal:
              meta !== null &&
              (meta.statuses.includes("completed") ||
                meta.completedAtUs !== null),
            kind: nullKind,
          });
        };
        const recordStringNullProofSources = (
          rawText: unknown,
          srcPath: string,
        ) => {
          if (!isNonEmptyString(rawText)) {
            return;
          }
          for (const obs of extractValidStructuredObservationsFromString(
            rawText,
          )) {
            if (!isRecord(obs.payload)) {
              continue;
            }
            const segTsUs = obs.hasMetaTimestamp
              ? parseUtcTimestampUs(obs.metaTimestampRaw)
              : null;
            const segMeta = extractSameOrderTaskMetadata(obs.payload, segTsUs);
            recordNullProofSource(obs.payload, srcPath, segMeta);
          }
        };
        recordStringNullProofSources(
          rec.observed_client,
          `${sPath}.observed_client`,
        );
        recordStringNullProofSources(
          rec.observed_server_or_recipient,
          `${sPath}.observed_server_or_recipient`,
        );
        recordNullProofSource(rec, sPath, rowMeta);
        if (scenarioName === "proof_photo_capture_and_readback") {
          recordNullProofSource(
            rec.proof_detail,
            `${sPath}.proof_detail`,
            rowMeta,
          );
        }
        let platOrderIds = explicitOrderIdsByPlatform.get(plat);
        if (!platOrderIds) {
          platOrderIds = new Set<string>();
          explicitOrderIdsByPlatform.set(plat, platOrderIds);
        }
        let platTaskIds = explicitTaskIdsByPlatform.get(plat);
        if (!platTaskIds) {
          platTaskIds = new Set<string>();
          explicitTaskIdsByPlatform.set(plat, platTaskIds);
        }
        const detailCanonicalKey =
          SCENARIO_DETAIL_KEY_MAP[scenarioName as LifecycleScenarioName];
        const detailRecForSameOrder = isRecord(rec[detailCanonicalKey])
          ? rec[detailCanonicalKey]
          : null;
        const detailMetaList = detailRecForSameOrder
          ? extractSameOrderTaskMetadataList(detailRecForSameOrder)
          : [];
        const sameOrderMetaEntries: Array<
          readonly [SameOrderTaskMetadata, string]
        > = [
          ...rowMetaList.map((m) => [m, sPath] as const),
          ...clientMetaList.map(
            (m) => [m, `${sPath}.observed_client`] as const,
          ),
          ...serverMetaList.map(
            (m) => [m, `${sPath}.observed_server_or_recipient`] as const,
          ),
          ...detailMetaList.map(
            (m) => [m, `${sPath}.${detailCanonicalKey}`] as const,
          ),
        ];
        for (const [meta] of sameOrderMetaEntries) {
          for (const oid of meta.orderIds) {
            platOrderIds.add(oid);
          }
          for (const tid of meta.taskIds) {
            platTaskIds.add(tid);
          }
        }
        for (const [meta, metaPath] of sameOrderMetaEntries) {
          recordSameOrderTaskMeta(
            plat,
            scenarioName as LifecycleScenarioName,
            meta,
            metaPath,
            {
              utcStartUs: utcStart,
              utcEndUs: utcEnd,
              devWindowStartUs: devInfo ? devInfo.windowStartUs : null,
              devWindowEndUs: devInfo ? devInfo.windowEndUs : null,
            },
          );
        }
        if (utcStart !== null && utcEnd !== null) {
          let platObsList = taskStatusObsByPlatform.get(plat);
          if (!platObsList) {
            platObsList = [];
            taskStatusObsByPlatform.set(plat, platObsList);
          }
          if (
            scenarioName === "order_accept_trip_navigation" &&
            navDetailRec &&
            typeof navDetailRec.accepted_task_status === "string"
          ) {
            const navStatus = navDetailRec.accepted_task_status
              .trim()
              .toLowerCase();
            if (ACCEPTED_DRIVER_TASK_STATUS_SET.has(navStatus)) {
              platObsList.push({
                scenario: scenarioName as LifecycleScenarioName,
                path: `${sPath}.navigation_detail.accepted_task_status`,
                startUs: utcStart,
                endUs: utcEnd,
                status: navStatus as AcceptedDriverTaskStatus,
                completedAtUs: null,
                observedAtUs: parseUtcTimestampUs(navDetailRec.accepted_at_utc),
              });
            }
          }
        }
      } else if (scenarioName === "auth_and_keyboard_input") {
        let authRec = authBindingsByPlatform.get(plat);
        if (!authRec) {
          authRec = {
            bindingIds: new Set<string>(),
            deviceIds: new Set<string>(),
            driverIds: new Set<string>(),
            issuedAtUs: null,
            sessionIssuedAtUsList: new Set<bigint>(),
            bindingIssuedAtUsList: new Set<bigint>(),
          };
          authBindingsByPlatform.set(plat, authRec);
        }
        const ingestAuthMeta = (
          meta: ExtractedDeviceBindingMetadata,
          targetPath: string,
        ) => {
          for (const bid of meta.bindingIds) {
            authRec!.bindingIds.add(bid);
          }
          for (const did of meta.deviceIds) {
            authRec!.deviceIds.add(did);
            for (const [otherPlat, otherDev] of devicesByPlatform.entries()) {
              if (
                otherPlat !== plat &&
                did.trim().toLowerCase() === otherDev.alias.trim().toLowerCase()
              ) {
                pushError(
                  "CROSS_PLATFORM_READBACK_MISMATCH",
                  "background_offline_sos_evidence",
                  targetPath,
                  `Scenario ${compositeKey} at ${targetPath} references ${otherPlat} deviceId "${did}" instead of ${plat}.`,
                );
              }
            }
          }
          for (const drid of meta.driverIds) {
            authRec!.driverIds.add(drid);
          }
          for (const sTs of meta.sessionIssuedAtUsList) {
            authRec!.sessionIssuedAtUsList.add(sTs);
            if (authRec!.issuedAtUs === null || sTs < authRec!.issuedAtUs) {
              authRec!.issuedAtUs = sTs;
            }
          }
          for (const bTs of meta.bindingIssuedAtUsList) {
            authRec!.bindingIssuedAtUsList.add(bTs);
          }
          if (
            meta.records.some(
              (r) => r.isExplicitlyRevoked || r.revokedAtUs !== null,
            )
          ) {
            pushError(
              "AUTH_SESSION_NOT_ACTIVE",
              "background_offline_sos_evidence",
              targetPath,
              `Scenario ${compositeKey} at ${targetPath} reports revoked or inactive auth session/binding.`,
            );
          }
        };
        const embeddedAuthCtx: StructuredObservationContext = {
          opsDetail,
          platform: plat,
          deviceAlias: scenarioDeviceAlias,
          os: scenarioOs,
          buildReceiptRef: scenarioBuildReceiptRef,
          sourceSha: scenarioSourceSha,
          observedRuntimeSha: scenarioObservedRuntimeSha,
          liveCandidateSha,
          isolatedSosRecipientRef,
          scenario: "auth_and_keyboard_input",
          expectedTaskRef: taskRef,
          utcStartUs: utcStart,
          utcEndUs: utcEnd,
          devWindowStartUs: devInfo ? devInfo.windowStartUs : null,
          devWindowEndUs: devInfo ? devInfo.windowEndUs : null,
          field: "observed_server_or_recipient",
          navAcceptedAtUs: navAcceptedAtForScenario,
          sosTimeline: sosTimelineForScenario,
          pushDeliveredAtUs: pushDeliveredAtForScenario,
          pushReceivedAtUs: pushReceivedAtForScenario,
        };
        for (const [authObj, authObjPath] of [
          [rec, sPath] as const,
          ...(isRecord(rec.auth_keyboard_detail)
            ? [
                [
                  rec.auth_keyboard_detail,
                  `${sPath}.auth_keyboard_detail`,
                ] as const,
              ]
            : []),
        ]) {
          const authIssue = validateEmbeddedScenarioContainer(
            authObj,
            embeddedAuthCtx,
            AUTH_EMBEDDED_PAYLOAD_KEYS,
          );
          if (authIssue !== null) {
            if (authIssue === "unrelated_or_incomplete_auth_payload") {
              unverifiedItems.push({
                code: "AUTH_SESSION_CORRELATION_UNVERIFIED",
                gate: "background_offline_sos_evidence",
                path: authObjPath,
                message: `Scenario ${compositeKey} at ${authObjPath} lacks effective session/device/driver correlation.`,
                blocksLiveAcceptance: true,
              });
            }
            pushError(
              "MISSING_OR_NEGATIVE_READBACK_TEXT",
              "background_offline_sos_evidence",
              authObjPath,
              `Scenario ${compositeKey} at ${authObjPath} indicates failed/incomplete auth state (${authIssue}).`,
            );
          }
        }
        ingestAuthMeta(extractDeviceBindingMetadata(rec), sPath);
        if (isRecord(rec.auth_keyboard_detail)) {
          ingestAuthMeta(
            extractDeviceBindingMetadata(rec.auth_keyboard_detail),
            `${sPath}.auth_keyboard_detail`,
          );
        }
        for (const [obsField, rawObs] of [
          ["observed_client", rec.observed_client],
          ["observed_server_or_recipient", rec.observed_server_or_recipient],
        ] as const) {
          if (!isNonEmptyString(rawObs)) {
            continue;
          }
          for (const segMeta of extractDeviceBindingMetadataList(rawObs)) {
            ingestAuthMeta(segMeta, `${sPath}.${obsField}`);
          }
        }
      } else if (scenarioName === "post_test_cleanup") {
        let cleanRec = cleanupBindingsByPlatform.get(plat);
        if (!cleanRec) {
          cleanRec = {
            bindingIds: new Set<string>(),
            deviceIds: new Set<string>(),
            driverIds: new Set<string>(),
            revokedAtUs: null,
            isMultiBindingList: false,
          };
          cleanupBindingsByPlatform.set(plat, cleanRec);
        }
        const cleanupWindowCtx = {
          utcStartUs: utcStart,
          utcEndUs: utcEnd,
          devWindowStartUs: devInfo ? devInfo.windowStartUs : null,
          devWindowEndUs: devInfo ? devInfo.windowEndUs : null,
        };
        const ingestCleanupMeta = (
          meta: ExtractedDeviceBindingMetadata,
          targetPath: string,
        ) => {
          if (
            meta.isMultiBindingList ||
            meta.bindingIds.length > 0 ||
            meta.deviceIds.length > 0 ||
            meta.driverIds.length > 0
          ) {
            let srcList = cleanupSourcesByPlatform.get(plat);
            if (!srcList) {
              srcList = [];
              cleanupSourcesByPlatform.set(plat, srcList);
            }
            srcList.push({
              isMultiBindingList: meta.isMultiBindingList,
              outerDriverId: meta.outerDriverId,
              records: meta.records,
              path: targetPath,
            });
          }
          if (meta.isMultiBindingList) {
            cleanRec!.isMultiBindingList = true;
          }
          for (const bid of meta.bindingIds) {
            cleanRec!.bindingIds.add(bid);
          }
          for (const did of meta.deviceIds) {
            cleanRec!.deviceIds.add(did);
          }
          for (const drid of meta.driverIds) {
            cleanRec!.driverIds.add(drid);
          }
          if (meta.revokedAtUs !== null && cleanRec!.revokedAtUs === null) {
            cleanRec!.revokedAtUs = meta.revokedAtUs;
          }
        };
        ingestCleanupMeta(
          extractDeviceBindingMetadata(rec, cleanupWindowCtx),
          sPath,
        );
        if (isRecord(rec.cleanup_detail)) {
          ingestCleanupMeta(
            extractDeviceBindingMetadata(rec.cleanup_detail, cleanupWindowCtx),
            `${sPath}.cleanup_detail`,
          );
        }
        for (const [obsField, rawObs] of [
          ["observed_client", rec.observed_client],
          ["observed_server_or_recipient", rec.observed_server_or_recipient],
        ] as const) {
          if (!isNonEmptyString(rawObs)) {
            continue;
          }
          for (const segMeta of extractDeviceBindingMetadataList(
            rawObs,
            cleanupWindowCtx,
          )) {
            ingestCleanupMeta(segMeta, `${sPath}.${obsField}`);
          }
        }
      }
      if (
        scenarioName !== "auth_and_keyboard_input" &&
        scenarioName !== "offline_sos_recovery_and_settlement"
      ) {
        const embeddedRowCtx: StructuredObservationContext = {
          platform: plat,
          deviceAlias: scenarioDeviceAlias,
          os: scenarioOs,
          buildReceiptRef: scenarioBuildReceiptRef,
          sourceSha: scenarioSourceSha,
          observedRuntimeSha: scenarioObservedRuntimeSha,
          liveCandidateSha,
          isolatedSosRecipientRef,
          scenario: scenarioName as LifecycleScenarioName,
          expectedTaskRef: taskRef,
          utcStartUs: utcStart,
          utcEndUs: utcEnd,
          devWindowStartUs: devInfo ? devInfo.windowStartUs : null,
          devWindowEndUs: devInfo ? devInfo.windowEndUs : null,
          field: "observed_server_or_recipient",
          navAcceptedAtUs: navAcceptedAtForScenario,
          sosTimeline: sosTimelineForScenario,
          pushDeliveredAtUs: pushDeliveredAtForScenario,
          pushReceivedAtUs: pushReceivedAtForScenario,
        };
        const rowDetailKey =
          SCENARIO_DETAIL_KEY_MAP[scenarioName as LifecycleScenarioName];
        const rowDetailObj = isRecord(rec[rowDetailKey])
          ? rec[rowDetailKey]
          : null;
        for (const [embeddedTarget, embeddedPath, isDetailTarget] of [
          [rec, sPath, false] as const,
          ...(rowDetailObj
            ? [[rowDetailObj, `${sPath}.${rowDetailKey}`, true] as const]
            : []),
        ]) {
          const rowEmbeddedIssue = validateEmbeddedScenarioContainer(
            embeddedTarget,
            embeddedRowCtx,
            EMBEDDED_PAYLOAD_KEYS_BY_SCENARIO[
              scenarioName as LifecycleScenarioName
            ],
            { isScenarioDetailContainer: isDetailTarget },
          );
          if (rowEmbeddedIssue !== null) {
            pushError(
              "MISSING_OR_NEGATIVE_READBACK_TEXT",
              "background_offline_sos_evidence",
              embeddedPath,
              `Scenario ${compositeKey} at ${embeddedPath} indicates invalid/incomplete embedded scenario payload (${rowEmbeddedIssue}).`,
            );
          }
        }
      }
      if (
        scenarioName !== "auth_and_keyboard_input" &&
        scenarioName !== "post_test_cleanup"
      ) {
        let platDrvList = scenarioDriverIdsByPlatform.get(plat);
        if (!platDrvList) {
          platDrvList = [];
          scenarioDriverIdsByPlatform.set(plat, platDrvList);
        }
        for (const drid of extractStructuredDriverIds(rec)) {
          platDrvList.push({
            scenario: scenarioName as LifecycleScenarioName,
            driverId: drid,
            normalizedDriverId: normalizeDriverIdentity(drid),
            path: sPath,
          });
        }
        const rowDrvDetailKey =
          SCENARIO_DETAIL_KEY_MAP[scenarioName as LifecycleScenarioName];
        if (isRecord(rec[rowDrvDetailKey])) {
          for (const drid of extractStructuredDriverIds(rec[rowDrvDetailKey])) {
            platDrvList.push({
              scenario: scenarioName as LifecycleScenarioName,
              driverId: drid,
              normalizedDriverId: normalizeDriverIdentity(drid),
              path: `${sPath}.${rowDrvDetailKey}`,
            });
          }
        }
        for (const [obsField, rawObs] of [
          ["observed_client", rec.observed_client],
          ["observed_server_or_recipient", rec.observed_server_or_recipient],
        ] as const) {
          if (!isNonEmptyString(rawObs)) {
            continue;
          }
          for (const drid of extractStructuredDriverIds(rawObs)) {
            platDrvList.push({
              scenario: scenarioName as LifecycleScenarioName,
              driverId: drid,
              normalizedDriverId: normalizeDriverIdentity(drid),
              path: `${sPath}.${obsField}`,
            });
          }
        }
      }
      if (scenarioName === "push_notification_delivery") {
        let platPushDeliveredList = pushDeliveredAtObsByPlatform.get(plat);
        if (!platPushDeliveredList) {
          platPushDeliveredList = [];
          pushDeliveredAtObsByPlatform.set(plat, platPushDeliveredList);
        }
        if (pushDeliveredAtForScenario !== null) {
          platPushDeliveredList.push({
            path: `${sPath}.push_detail.delivered_at_utc`,
            deliveredAtUs: pushDeliveredAtForScenario,
          });
        }
        let platPushReceivedList = pushReceivedAtObsByPlatform.get(plat);
        if (!platPushReceivedList) {
          platPushReceivedList = [];
          pushReceivedAtObsByPlatform.set(plat, platPushReceivedList);
        }
        if (pushReceivedAtForScenario !== null) {
          platPushReceivedList.push({
            path: `${sPath}.push_detail.received_at_utc`,
            receivedAtUs: pushReceivedAtForScenario,
          });
        }
        for (const ts of extractPushDeliveredAtUs(rec)) {
          platPushDeliveredList.push({
            path: sPath,
            deliveredAtUs: ts,
          });
        }
        for (const ts of extractPushReceivedAtUs(rec)) {
          platPushReceivedList.push({
            path: sPath,
            receivedAtUs: ts,
          });
        }
        for (const [obsField, rawObs] of [
          ["observed_client", rec.observed_client],
          ["observed_server_or_recipient", rec.observed_server_or_recipient],
        ] as const) {
          if (!isNonEmptyString(rawObs)) {
            continue;
          }
          for (const ts of extractPushDeliveredAtUs(rawObs)) {
            platPushDeliveredList.push({
              path: `${sPath}.${obsField}`,
              deliveredAtUs: ts,
            });
          }
          for (const ts of extractPushReceivedAtUs(rawObs)) {
            platPushReceivedList.push({
              path: `${sPath}.${obsField}`,
              receivedAtUs: ts,
            });
          }
        }
        let platPushDevBindings = pushDeviceBindingsByPlatform.get(plat);
        if (!platPushDevBindings) {
          platPushDevBindings = [];
          pushDeviceBindingsByPlatform.set(plat, platPushDevBindings);
        }
        const recordRowPushBindings = (val: unknown, targetPath: string) => {
          const extracted = extractStructuredPushDeviceBindings(val);
          if (
            extracted.deviceIds.length > 0 ||
            extracted.bindingIds.length > 0
          ) {
            platPushDevBindings!.push({ ...extracted, path: targetPath });
          }
        };
        recordRowPushBindings(rec, sPath);
        if (isRecord(rec.push_detail)) {
          recordRowPushBindings(rec.push_detail, `${sPath}.push_detail`);
        }
        if (isNonEmptyString(rec.observed_client)) {
          recordRowPushBindings(
            rec.observed_client,
            `${sPath}.observed_client`,
          );
        }
        if (isNonEmptyString(rec.observed_server_or_recipient)) {
          recordRowPushBindings(
            rec.observed_server_or_recipient,
            `${sPath}.observed_server_or_recipient`,
          );
        }
      }
      if (scenarioName === "offline_sos_recovery_and_settlement") {
        let platSosAckList = sosAckObsByPlatform.get(plat);
        if (!platSosAckList) {
          platSosAckList = [];
          sosAckObsByPlatform.set(plat, platSosAckList);
        }
        let platSosEvList = sosEventObsByPlatform.get(plat);
        if (!platSosEvList) {
          platSosEvList = [];
          sosEventObsByPlatform.set(plat, platSosEvList);
        }
        if (sosTimelineForScenario?.ackedUs != null) {
          platSosAckList.push({
            path: `${sPath}.sos_detail.recipient_acked_at_utc`,
            ackByRefs: [],
            ackAtUsList: [sosTimelineForScenario.ackedUs],
          });
        }
        const hasSosCorrelationMeta = (
          m: ReturnType<typeof extractSosEventCorrelationMetadata>,
        ) =>
          m.clientEventIds.length > 0 ||
          m.origTrigUsList.length > 0 ||
          m.srvRecvUsList.length > 0 ||
          m.incidentIds.length > 0 ||
          m.eventNos.length > 0 ||
          m.fleetReportConfirmedUsList.length > 0 ||
          m.timelineIds.length > 0 ||
          m.attachmentIds.length > 0 ||
          m.timelineFacts.length > 0 ||
          m.hasTimelineArray ||
          m.driverIds.length > 0 ||
          m.orderIds.length > 0 ||
          m.hasNullOrderId ||
          m.taskIds.length > 0 ||
          m.hasNullTaskId ||
          m.vehicleIds.length > 0 ||
          m.hasNullVehicleId;
        if (
          isRecord(rec.event) ||
          isRecord(rec.data) ||
          hasNonNativePureEntityWrapperRecord(rec) ||
          "orderId" in rec ||
          "order_id" in rec ||
          "taskId" in rec ||
          "task_id" in rec ||
          Array.isArray(rec.timeline)
        ) {
          const rowEvMeta = extractSosEventCorrelationMetadata(rec);
          if (hasSosCorrelationMeta(rowEvMeta)) {
            platSosEvList.push({
              path: sPath,
              ...rowEvMeta,
            });
          }
        }
        const rowAckMeta = extractSosAckMetadata(rec);
        if (
          rowAckMeta.ackByRefs.length > 0 ||
          rowAckMeta.ackAtUsList.length > 0
        ) {
          platSosAckList.push({
            path: sPath,
            ackByRefs: rowAckMeta.ackByRefs,
            ackAtUsList: rowAckMeta.ackAtUsList,
          });
        }
        if (sosDetailRec) {
          const detailEvMeta = extractSosEventCorrelationMetadata(sosDetailRec);
          if (hasSosCorrelationMeta(detailEvMeta)) {
            platSosEvList.push({
              path: `${sPath}.sos_detail`,
              ...detailEvMeta,
            });
          }
          const detailAckMeta = extractSosAckMetadata(sosDetailRec);
          if (
            detailAckMeta.ackByRefs.length > 0 ||
            detailAckMeta.ackAtUsList.length > 0
          ) {
            platSosAckList.push({
              path: `${sPath}.sos_detail`,
              ackByRefs: detailAckMeta.ackByRefs,
              ackAtUsList: detailAckMeta.ackAtUsList,
            });
          }
        }
        const embeddedSosCtx: StructuredObservationContext = {
          platform: plat,
          deviceAlias: scenarioDeviceAlias,
          os: scenarioOs,
          buildReceiptRef: scenarioBuildReceiptRef,
          sourceSha: scenarioSourceSha,
          observedRuntimeSha: scenarioObservedRuntimeSha,
          liveCandidateSha,
          isolatedSosRecipientRef,
          scenario: "offline_sos_recovery_and_settlement",
          expectedTaskRef: taskRef,
          utcStartUs: utcStart,
          utcEndUs: utcEnd,
          devWindowStartUs: devInfo ? devInfo.windowStartUs : null,
          devWindowEndUs: devInfo ? devInfo.windowEndUs : null,
          field: "observed_server_or_recipient",
          navAcceptedAtUs: navAcceptedAtForScenario,
          sosTimeline: sosTimelineForScenario,
          pushDeliveredAtUs: pushDeliveredAtForScenario,
          pushReceivedAtUs: pushReceivedAtForScenario,
        };
        for (const [sosObjTarget, sosObjPath] of [
          [rec, sPath] as const,
          ...(sosDetailRec
            ? [[sosDetailRec, `${sPath}.sos_detail`] as const]
            : []),
        ]) {
          const sosIssue = validateEmbeddedScenarioContainer(
            sosObjTarget,
            embeddedSosCtx,
            SOS_EMBEDDED_PAYLOAD_KEYS,
          );
          if (sosIssue !== null) {
            pushError(
              "MISSING_OR_NEGATIVE_READBACK_TEXT",
              "background_offline_sos_evidence",
              sosObjPath,
              `Scenario ${compositeKey} at ${sosObjPath} indicates failed/incomplete SOS state (${sosIssue}).`,
            );
          }
        }
        for (const [obsField, rawObs] of [
          ["observed_client", rec.observed_client],
          ["observed_server_or_recipient", rec.observed_server_or_recipient],
        ] as const) {
          if (!isNonEmptyString(rawObs)) {
            continue;
          }
          const ackMeta = extractSosAckMetadata(rawObs);
          if (ackMeta.ackByRefs.length > 0 || ackMeta.ackAtUsList.length > 0) {
            platSosAckList.push({
              path: `${sPath}.${obsField}`,
              ackByRefs: ackMeta.ackByRefs,
              ackAtUsList: ackMeta.ackAtUsList,
            });
          }
          for (const evMeta of extractSosEventCorrelationMetadataList(rawObs)) {
            if (hasSosCorrelationMeta(evMeta)) {
              platSosEvList.push({
                path: `${sPath}.${obsField}`,
                ...evMeta,
              });
            }
          }
        }
      }
      for (const [obsField, rawObs] of [
        ["observed_client", rec.observed_client],
        ["observed_server_or_recipient", rec.observed_server_or_recipient],
      ] as const) {
        if (!isNonEmptyString(rawObs)) {
          continue;
        }
        for (const [otherPlat, otherDev] of devicesByPlatform.entries()) {
          if (
            otherPlat !== plat &&
            otherDev.alias.length >= 4 &&
            containsOtherPlatformAliasLeak(
              rawObs.trim(),
              scenarioName as LifecycleScenarioName,
              otherDev.alias,
              {
                utcStartUs: utcStart,
                utcEndUs: utcEnd,
                devWindowStartUs: devInfo ? devInfo.windowStartUs : null,
                devWindowEndUs: devInfo ? devInfo.windowEndUs : null,
              },
            )
          ) {
            pushError(
              "CROSS_PLATFORM_READBACK_MISMATCH",
              "background_offline_sos_evidence",
              `${sPath}.${obsField}`,
              `Scenario ${compositeKey} ${obsField} references ${otherPlat} device_alias instead of ${plat}.`,
            );
          }
        }
      }
      scenarioCrossPlatformTexts.push({
        platform: plat,
        compositeKey,
        sPath,
        observedClient: isNonEmptyString(rec.observed_client)
          ? rec.observed_client.trim()
          : "",
        observedServerOrRecipient: isNonEmptyString(
          rec.observed_server_or_recipient,
        )
          ? rec.observed_server_or_recipient.trim()
          : "",
        embeddedRootText:
          "data" in rec && rec.data !== undefined
            ? JSON.stringify(rec.data)
            : isRecord(rec.event)
              ? JSON.stringify(rec.event)
              : "",
      });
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

      // Absent captures are allowed on other rows. Invalid captures already
      // have a diagnostic and cannot be joined to a server receipt.
      if (rec.opsDetail !== undefined) {
        pushError(
          "INVALID_OPS_DETAIL",
          "background_offline_sos_evidence",
          sPath,
          "Use only the canonical ops_detail for an operations capture.",
        );
      }
      if (checkedOps !== null) {
        opsPlatforms.add(plat);
        if (typeof checkedOps === "string") {
          pushError(
            checkedOps,
            "background_offline_sos_evidence",
            `${sPath}.ops_detail`,
            `Scenario ${compositeKey} cannot establish a completed operations action (${checkedOps}).`,
          );
        } else {
          const { banner, driverId } = checkedOps.screen;
          for (const id of [banner.actionId, banner.auditId]) {
            const key = normalizeUuidRefForComparison(id);
            if (opsReceiptIds.has(key)) {
              pushError(
                "REUSED_OPS_RECEIPT",
                "background_offline_sos_evidence",
                `${sPath}.ops_detail`,
                "An action or audit ID cannot identify different operations captures.",
              );
            }
            opsReceiptIds.add(key);
          }
          const drivers = scenarioDriverIdsByPlatform.get(plat) ?? [];
          drivers.push({
            scenario: scenarioName as LifecycleScenarioName,
            driverId,
            normalizedDriverId: normalizeDriverIdentity(driverId),
            path: `${sPath}.ops_detail`,
          });
          scenarioDriverIdsByPlatform.set(plat, drivers);
          const instruction = checkedOps.instruction.value;
          if (
            instruction.kind === "proof_required" &&
            instruction.taskId &&
            instruction.orderId
          ) {
            explicitTaskIdsByPlatform.get(plat)?.add(instruction.taskId);
            explicitOrderIdsByPlatform.get(plat)?.add(instruction.orderId);
            if (utcStart !== null && utcEnd !== null) {
              const observations = taskStatusObsByPlatform.get(plat) ?? [];
              observations.push({
                scenario: "proof_photo_capture_and_readback",
                path: `${sPath}.ops_detail`,
                status: "completed",
                startUs: utcStart,
                endUs: utcEnd,
                completedAtUs: null,
                observedAtUs: parseUtcTimestampUs(
                  checkedOps.screen.displayedAt,
                ),
              });
              taskStatusObsByPlatform.set(plat, observations);
            }
          }
        }
      }

      // Retain the source even on rows without an operations capture. A
      // receipt can be repeated in either observation or a later attachment.
      collectOpsLayers(opsLayers, rec);

      if (evPath && evSha) {
        referencedFilesToCheck.push({
          opsDetail,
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
          utcStart: isNonEmptyString(rec.UTC_start) ? rec.UTC_start.trim() : "",
          utcEnd: isNonEmptyString(rec.UTC_end) ? rec.UTC_end.trim() : "",
          utcStartUs: utcStart,
          utcEndUs: utcEnd,
          deviceWindowStartUs: devInfo ? devInfo.windowStartUs : null,
          deviceWindowEndUs: devInfo ? devInfo.windowEndUs : null,
          observedClient: isNonEmptyString(rec.observed_client)
            ? rec.observed_client.trim()
            : "",
          observedServerOrRecipient: isNonEmptyString(
            rec.observed_server_or_recipient,
          )
            ? rec.observed_server_or_recipient.trim()
            : "",
          cleanup: isNonEmptyString(rec.cleanup) ? rec.cleanup.trim() : "",
          detailKey,
          detailValue: rec[detailKey] ?? null,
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
          sosEmittedAtUs: sosTimelineForScenario?.emittedUs ?? null,
          sosIngestedAtUs: sosTimelineForScenario?.ingestedUs ?? null,
          sosAckedAtUs: sosTimelineForScenario?.ackedUs ?? null,
          sosSettledAtUs: sosTimelineForScenario?.settledUs ?? null,
          navAcceptedAtUs: navDetailRec
            ? parseUtcTimestampUs(navDetailRec.accepted_at_utc)
            : null,
          pushDeliveredAtUs: pushDeliveredAtForScenario,
          pushReceivedAtUs: pushReceivedAtForScenario,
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

      if (scenarioName === "order_accept_trip_navigation" && taskRef) {
        orderRefsByPlatform.set(plat, taskRef);
      }
      if (scenarioName === "order_accept_trip_navigation" && navDetailRec) {
        const navAccUs = parseUtcTimestampUs(navDetailRec.accepted_at_utc);
        if (navAccUs !== null) {
          navAcceptedAtByPlatform.set(plat, navAccUs);
        }
      }
      if (scenarioName === "proof_photo_capture_and_readback" && taskRef) {
        proofRefsByPlatform.set(plat, taskRef);
      }

      const detailIds = validateScenarioDetail(
        scenarioName as LifecycleScenarioName,
        rec,
        {
          compositeKey,
          scenarioPath: sPath,
          taskRef,
          utcStartUs: utcStart,
          utcEndUs: utcEnd,
          devWindowStartUs: devInfo ? devInfo.windowStartUs : null,
          devWindowEndUs: devInfo ? devInfo.windowEndUs : null,
          isolatedSosRecipientRef,
          expectedBindingMeta: {
            platform: plat,
            deviceAlias: scenarioDeviceAlias,
            scenario: scenarioName as LifecycleScenarioName,
            sourceSha: scenarioSourceSha,
            observedRuntimeSha: scenarioObservedRuntimeSha,
            os: scenarioOs,
            buildReceiptRef: scenarioBuildReceiptRef,
            syntheticTaskEventRef: taskRef,
            liveCandidateSha,
            isolatedSosRecipientRef,
          },
          pushError,
        },
      );
      if (detailIds.pushEventId) {
        const normPushId = normalizeUuidRefForComparison(detailIds.pushEventId);
        if (pushEventIds.has(normPushId)) {
          pushError(
            "REUSED_PUSH_EVENT_REF",
            "background_offline_sos_evidence",
            `${sPath}.push_detail.push_event_id`,
            `push_event_id "${detailIds.pushEventId}" reused across platforms.`,
          );
        } else {
          pushEventIds.add(normPushId);
        }
      }
      if (detailIds.sosEventId) {
        const normSosId = normalizeUuidRefForComparison(detailIds.sosEventId);
        if (sosEventIds.has(normSosId)) {
          pushError(
            "REUSED_SOS_EVENT_REF",
            "background_offline_sos_evidence",
            `${sPath}.sos_detail.sos_event_id`,
            `sos_event_id "${detailIds.sosEventId}" reused across platforms.`,
          );
        } else {
          sosEventIds.add(normSosId);
        }
      }
    }

    const recoveryScenarios: LifecycleScenarioName[] = [
      "foreground_background_lockscreen",
      "weak_network_offline_recovery",
      "process_kill_and_reopen",
      "device_reboot_recovery",
    ];
    const orderDependentScenarios: LifecycleScenarioName[] = [
      "proof_photo_capture_and_readback",
      ...recoveryScenarios,
    ];

    for (const plat of REQUIRED_PLATFORMS) {
      if (!opsPlatforms.has(plat)) {
        pushError(
          "MISSING_OPS_INSTRUCTION",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} needs structured instruction, screen action and receipt evidence.`,
        );
      }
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
      if (
        orderRef &&
        proofRef &&
        normalizeUuidRefForComparison(orderRef) !==
          normalizeUuidRefForComparison(proofRef)
      ) {
        pushError(
          "UNCORRELATED_PROOF_ORDER",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} proof_photo_capture_and_readback synthetic_task_event_ref must match order_accept_trip_navigation.`,
        );
      }

      const platScenarioRefs = scenarioRefsByPlatform.get(plat);
      if (orderRef && platScenarioRefs) {
        const normOrderRef = normalizeUuidRefForComparison(orderRef);
        for (const recScenario of recoveryScenarios) {
          const recRef = platScenarioRefs.get(recScenario);
          if (
            recRef &&
            normalizeUuidRefForComparison(recRef) !== normOrderRef
          ) {
            pushError(
              "UNCORRELATED_RECOVERY_ORDER",
              "background_offline_sos_evidence",
              "$.scenarios",
              `Platform ${plat} ${recScenario} synthetic_task_event_ref must match order_accept_trip_navigation for same-order readback.`,
            );
          }
        }
      }

      if (platScenarioRefs) {
        const refEntries = Array.from(platScenarioRefs.entries());
        for (let a = 0; a < refEntries.length; a += 1) {
          for (let b = a + 1; b < refEntries.length; b += 1) {
            const [s1, ref1] = refEntries[a]!;
            const [s2, ref2] = refEntries[b]!;
            if (
              normalizeUuidRefForComparison(ref1) ===
                normalizeUuidRefForComparison(ref2) &&
              !(SAME_ORDER_SCENARIOS.has(s1) && SAME_ORDER_SCENARIOS.has(s2))
            ) {
              pushError(
                "SAME_PLATFORM_EVENT_REF_REUSE",
                "background_offline_sos_evidence",
                "$.scenarios",
                `Platform ${plat} scenarios ${s1} and ${s2} cannot reuse synthetic_task_event_ref "${ref1}".`,
              );
            }
          }
        }
      }

      const platWindows = scenarioWindowsByPlatform.get(plat);
      if (platWindows) {
        const cleanupWin = platWindows.get("post_test_cleanup");
        if (cleanupWin) {
          for (const [otherScenario, otherWin] of platWindows.entries()) {
            if (
              otherScenario !== "post_test_cleanup" &&
              cleanupWin.startUs < otherWin.endUs
            ) {
              pushError(
                "INVALID_SCENARIO_CHRONOLOGY",
                "background_offline_sos_evidence",
                cleanupWin.path,
                `Platform ${plat} post_test_cleanup must occur after ${otherScenario} ends.`,
              );
              break;
            }
          }
        }
        const authWin = platWindows.get("auth_and_keyboard_input");
        const orderWin = platWindows.get("order_accept_trip_navigation");
        if (authWin && orderWin && orderWin.startUs < authWin.startUs) {
          pushError(
            "INVALID_SCENARIO_CHRONOLOGY",
            "background_offline_sos_evidence",
            orderWin.path,
            `Platform ${plat} order_accept_trip_navigation cannot precede auth_and_keyboard_input.`,
          );
        }
        if (orderWin) {
          const navAcceptedUs = navAcceptedAtByPlatform.get(plat);
          for (const depScenario of orderDependentScenarios) {
            const depWin = platWindows.get(depScenario);
            if (
              depWin &&
              (depWin.startUs < orderWin.startUs ||
                (navAcceptedUs !== undefined && depWin.startUs < navAcceptedUs))
            ) {
              pushError(
                "INVALID_SCENARIO_CHRONOLOGY",
                "background_offline_sos_evidence",
                depWin.path,
                `Platform ${plat} ${depScenario} cannot precede order_accept_trip_navigation or its accepted_at_utc.`,
              );
            }
          }
        }
      }
    }

    for (const pushId of pushEventIds) {
      if (sosEventIds.has(pushId)) {
        pushError(
          "SAME_PLATFORM_EVENT_REF_REUSE",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Event reference "${pushId}" cannot be reused across push_notification_delivery and offline_sos_recovery_and_settlement.`,
        );
      }
    }

    const androidOrderRef = orderRefsByPlatform.get("ANDROID");
    const iosOrderRef = orderRefsByPlatform.get("IOS");
    if (
      androidOrderRef &&
      iosOrderRef &&
      normalizeUuidRefForComparison(androidOrderRef) ===
        normalizeUuidRefForComparison(iosOrderRef)
    ) {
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
      const normalizedIosAllRefs = new Set(
        Array.from(iosAllRefs, normalizeUuidRefForComparison),
      );
      for (const ref of androidAllRefs) {
        if (normalizedIosAllRefs.has(normalizeUuidRefForComparison(ref))) {
          pushError(
            "CROSS_PLATFORM_TASK_REF_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS scenarios cannot reuse synthetic_task_event_ref "${ref}" across platforms.`,
          );
        }
      }
      for (const item of scenarioCrossPlatformTexts) {
        const ownRefs =
          item.platform === "ANDROID" ? androidAllRefs : iosAllRefs;
        const otherPlat: NativePlatform =
          item.platform === "ANDROID" ? "IOS" : "ANDROID";
        const otherRefs =
          item.platform === "ANDROID" ? iosAllRefs : androidAllRefs;
        for (const [obsField, obsText] of [
          ["observed_client", item.observedClient],
          ["observed_server_or_recipient", item.observedServerOrRecipient],
          ["embedded_root", item.embeddedRootText],
        ] as const) {
          if (!obsText) {
            continue;
          }
          const leakedRef = containsCrossPlatformRefLeak(
            obsText,
            otherRefs,
            ownRefs,
          );
          if (leakedRef !== null) {
            pushError(
              "CROSS_PLATFORM_READBACK_MISMATCH",
              "background_offline_sos_evidence",
              obsField === "embedded_root"
                ? item.sPath
                : `${item.sPath}.${obsField}`,
              `Scenario ${item.compositeKey} ${obsField} references ${otherPlat} synthetic_task_event_ref "${leakedRef}" instead of ${item.platform}.`,
            );
          }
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
        const safePath = sanitizeDiagnosticPath(decl.path, uPath);
        const safeCode = sanitizeDiagnosticCode(
          decl.code,
          "UNVERIFIED_EVIDENCE_ITEM",
        );
        const hasValidCode =
          isNonEmptyString(decl.code) && safeCode === decl.code.trim();
        const hasValidPath =
          isNonEmptyString(decl.path) && safePath === decl.path.trim();
        const hasValidMessage =
          isNonEmptyString(decl.message) && !isPlaceholderValue(decl.message);
        if (!hasValidCode || !hasValidPath || !hasValidMessage) {
          pushError(
            "INVALID_UNVERIFIED_DECLARATION",
            "bundle",
            uPath,
            "Unverified declaration requires non-empty non-placeholder code, path, and message without sensitive values.",
          );
        }

        if (decl.blocksLiveAcceptance === false) {
          pushError(
            "UNVERIFIED_MANDATORY_GATE_DOWNGRADE_REJECTED",
            gate,
            `${uPath}.blocksLiveAcceptance`,
            `Mandatory gate ${gate} cannot downgrade an unverified declaration via blocksLiveAcceptance=false.`,
          );
        }
        const blocksLiveAcceptance = true;

        const item: UnverifiedItem = {
          code: safeCode,
          gate,
          path: safePath,
          message: hasValidMessage
            ? redactDriverEvidenceText(String(decl.message))
            : "Evidence item marked unverified.",
          blocksLiveAcceptance,
        };
        unverifiedItems.push(item);
        pushError(
          item.code,
          gate,
          item.path,
          `Blocking unverified evidence item: ${item.message}`,
        );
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
        const seenAttachmentReceiptIds = new Set<string>();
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

            inspectEvidenceProvenance(
              parsedArtifact,
              ref.fieldPath,
              true,
              pushError,
              parsedArtifact.server_readback,
            );

            const mismatches: string[] = [];
            const artifactFlagIssue = inspectNegativeOrNonPhysicalObjectFlags(
              parsedArtifact,
              { checkOutcome: false },
            );
            if (artifactFlagIssue !== null) {
              mismatches.push(`negative_flag(${artifactFlagIssue})`);
            }
            const artifactDetailFlagIssue =
              inspectNegativeScenarioDetailFlags(parsedArtifact);
            if (artifactDetailFlagIssue !== null) {
              mismatches.push(`negative_flag(${artifactDetailFlagIssue})`);
            }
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
            const attSosTimeline: SosTimelineContext | undefined =
              ref.scenario === "offline_sos_recovery_and_settlement"
                ? {
                    emittedUs: ref.sosEmittedAtUs,
                    ingestedUs: ref.sosIngestedAtUs,
                    ackedUs: ref.sosAckedAtUs,
                    settledUs: ref.sosSettledAtUs,
                  }
                : undefined;
            if (
              isNonEmptyString(parsedArtifact.observed_server_or_recipient) &&
              isSyntheticOrNonLiveObservationText(
                parsedArtifact.observed_server_or_recipient,
              )
            ) {
              pushError(
                "SYNTHETIC_EVIDENCE_REJECTED",
                "bundle",
                `${ref.fieldPath}.observed_server_or_recipient`,
                `Referenced JSON evidence file ${ref.path} observed_server_or_recipient indicates synthetic or fixture evidence.`,
              );
              mismatches.push("observed_server_or_recipient_synthetic");
            }
            if (
              !isSubstantiveText(parsedArtifact.observed_server_or_recipient) ||
              isNegativeOrMissingReadbackText(
                parsedArtifact.observed_server_or_recipient,
                {
                  scenario: ref.scenario,
                  field: "observed_server_or_recipient",
                },
              ) ||
              inspectStructuredObservation(
                String(parsedArtifact.observed_server_or_recipient),
                {
                  opsDetail: ref.opsDetail,
                  platform: ref.platform,
                  deviceAlias: ref.deviceAlias,
                  os: ref.os,
                  buildReceiptRef: ref.buildReceiptRef,
                  sourceSha: ref.sourceSha,
                  observedRuntimeSha: ref.observedRuntimeSha,
                  liveCandidateSha,
                  isolatedSosRecipientRef,
                  scenario: ref.scenario,
                  expectedTaskRef: ref.syntheticTaskEventRef,
                  utcStartUs: ref.utcStartUs,
                  utcEndUs: ref.utcEndUs,
                  devWindowStartUs: ref.deviceWindowStartUs,
                  devWindowEndUs: ref.deviceWindowEndUs,
                  field: "observed_server_or_recipient",
                  navAcceptedAtUs: ref.navAcceptedAtUs,
                  sosTimeline: attSosTimeline,
                  pushDeliveredAtUs: ref.pushDeliveredAtUs,
                  pushReceivedAtUs: ref.pushReceivedAtUs,
                },
              ) !== null ||
              (ref.observedServerOrRecipient &&
                String(parsedArtifact.observed_server_or_recipient).trim() !==
                  ref.observedServerOrRecipient)
            ) {
              mismatches.push("observed_server_or_recipient");
            } else if (
              isNonEmptyString(parsedArtifact.observed_server_or_recipient)
            ) {
              for (const [otherPlat, otherDev] of devicesByPlatform.entries()) {
                if (
                  otherPlat !== ref.platform &&
                  otherDev.alias.length >= 4 &&
                  containsOtherPlatformAliasLeak(
                    parsedArtifact.observed_server_or_recipient.trim(),
                    ref.scenario,
                    otherDev.alias,
                    {
                      utcStartUs: ref.utcStartUs,
                      utcEndUs: ref.utcEndUs,
                      devWindowStartUs: ref.deviceWindowStartUs,
                      devWindowEndUs: ref.deviceWindowEndUs,
                    },
                  )
                ) {
                  mismatches.push(
                    "observed_server_or_recipient_cross_platform",
                  );
                }
              }
              const attOtherPlat: NativePlatform =
                ref.platform === "ANDROID" ? "IOS" : "ANDROID";
              const attOtherRefs = allRefsByPlatform.get(attOtherPlat);
              const attOwnRefs = allRefsByPlatform.get(ref.platform);
              if (
                attOtherRefs &&
                containsCrossPlatformRefLeak(
                  parsedArtifact.observed_server_or_recipient.trim(),
                  attOtherRefs,
                  attOwnRefs,
                ) !== null
              ) {
                mismatches.push("observed_server_or_recipient_cross_platform");
              }
              if (
                findForeignTaskEventRefInText(
                  parsedArtifact.observed_server_or_recipient.trim(),
                  {
                    scenario: ref.scenario,
                    expectedTaskRef: ref.syntheticTaskEventRef,
                    deviceAlias: ref.deviceAlias,
                    isolatedSosRecipientRef:
                      ref.isolatedSosRecipientRef ?? isolatedSosRecipientRef,
                    buildReceiptRef: ref.buildReceiptRef,
                  },
                ) !== null
              ) {
                mismatches.push("observed_server_or_recipient_ref_mismatch");
              }
            }
            if (parsedArtifact.observed_client !== undefined) {
              if (
                isNonEmptyString(parsedArtifact.observed_client) &&
                isSyntheticOrNonLiveObservationText(
                  parsedArtifact.observed_client,
                )
              ) {
                pushError(
                  "SYNTHETIC_EVIDENCE_REJECTED",
                  "bundle",
                  `${ref.fieldPath}.observed_client`,
                  `Referenced JSON evidence file ${ref.path} observed_client indicates synthetic or fixture evidence.`,
                );
                mismatches.push("observed_client_synthetic");
              }
              if (
                !isSubstantiveText(parsedArtifact.observed_client) ||
                isNegativeOrMissingReadbackText(
                  parsedArtifact.observed_client,
                  {
                    scenario: ref.scenario,
                    field: "observed_client",
                  },
                ) ||
                inspectStructuredObservation(
                  String(parsedArtifact.observed_client),
                  {
                    opsDetail: ref.opsDetail,
                    platform: ref.platform,
                    deviceAlias: ref.deviceAlias,
                    os: ref.os,
                    buildReceiptRef: ref.buildReceiptRef,
                    sourceSha: ref.sourceSha,
                    observedRuntimeSha: ref.observedRuntimeSha,
                    liveCandidateSha,
                    isolatedSosRecipientRef,
                    scenario: ref.scenario,
                    expectedTaskRef: ref.syntheticTaskEventRef,
                    utcStartUs: ref.utcStartUs,
                    utcEndUs: ref.utcEndUs,
                    devWindowStartUs: ref.deviceWindowStartUs,
                    devWindowEndUs: ref.deviceWindowEndUs,
                    field: "observed_client",
                    navAcceptedAtUs: ref.navAcceptedAtUs,
                    sosTimeline: attSosTimeline,
                    pushDeliveredAtUs: ref.pushDeliveredAtUs,
                    pushReceivedAtUs: ref.pushReceivedAtUs,
                  },
                ) !== null ||
                (ref.observedClient &&
                  String(parsedArtifact.observed_client).trim() !==
                    ref.observedClient)
              ) {
                mismatches.push("observed_client");
              } else if (isNonEmptyString(parsedArtifact.observed_client)) {
                for (const [
                  otherPlat,
                  otherDev,
                ] of devicesByPlatform.entries()) {
                  if (
                    otherPlat !== ref.platform &&
                    otherDev.alias.length >= 4 &&
                    containsOtherPlatformAliasLeak(
                      parsedArtifact.observed_client.trim(),
                      ref.scenario,
                      otherDev.alias,
                      {
                        utcStartUs: ref.utcStartUs,
                        utcEndUs: ref.utcEndUs,
                        devWindowStartUs: ref.deviceWindowStartUs,
                        devWindowEndUs: ref.deviceWindowEndUs,
                      },
                    )
                  ) {
                    mismatches.push("observed_client_cross_platform");
                  }
                }
                const attOtherPlat: NativePlatform =
                  ref.platform === "ANDROID" ? "IOS" : "ANDROID";
                const attOtherRefs = allRefsByPlatform.get(attOtherPlat);
                const attOwnRefs = allRefsByPlatform.get(ref.platform);
                if (
                  attOtherRefs &&
                  containsCrossPlatformRefLeak(
                    parsedArtifact.observed_client.trim(),
                    attOtherRefs,
                    attOwnRefs,
                  ) !== null
                ) {
                  mismatches.push("observed_client_cross_platform");
                }
                if (
                  findForeignTaskEventRefInText(
                    parsedArtifact.observed_client.trim(),
                    {
                      scenario: ref.scenario,
                      expectedTaskRef: ref.syntheticTaskEventRef,
                      deviceAlias: ref.deviceAlias,
                      isolatedSosRecipientRef:
                        ref.isolatedSosRecipientRef ?? isolatedSosRecipientRef,
                      buildReceiptRef: ref.buildReceiptRef,
                    },
                  ) !== null
                ) {
                  mismatches.push("observed_client_ref_mismatch");
                }
              }
            }
            if (parsedArtifact.cleanup !== undefined) {
              if (
                isNonEmptyString(parsedArtifact.cleanup) &&
                isSyntheticOrNonLiveObservationText(parsedArtifact.cleanup)
              ) {
                pushError(
                  "SYNTHETIC_EVIDENCE_REJECTED",
                  "bundle",
                  `${ref.fieldPath}.cleanup`,
                  `Referenced JSON evidence file ${ref.path} cleanup indicates synthetic or fixture evidence.`,
                );
                mismatches.push("cleanup_synthetic");
              }
              if (
                !isSubstantiveText(parsedArtifact.cleanup) ||
                isNegativeOrMissingReadbackText(parsedArtifact.cleanup, {
                  scenario: ref.scenario,
                  field: "cleanup",
                }) ||
                (ref.cleanup &&
                  String(parsedArtifact.cleanup).trim() !== ref.cleanup)
              ) {
                mismatches.push("cleanup");
              }
            }
            if (parsedArtifact.OS !== ref.os) {
              mismatches.push("OS");
            }
            if (parsedArtifact.build_receipt_ref !== ref.buildReceiptRef) {
              mismatches.push("build_receipt_ref");
            }
            if (
              parsedArtifact.UTC_start !== ref.utcStart ||
              parsedArtifact.UTC_end !== ref.utcEnd
            ) {
              mismatches.push("UTC_window");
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
            const rootMetaMismatch = findScenarioBindingMetadataMismatch(
              parsedArtifact,
              {
                platform: ref.platform,
                deviceAlias: ref.deviceAlias,
                scenario: ref.scenario,
                sourceSha: ref.sourceSha,
                observedRuntimeSha: ref.observedRuntimeSha,
                os: ref.os,
                buildReceiptRef: ref.buildReceiptRef,
                syntheticTaskEventRef: ref.syntheticTaskEventRef,
                liveCandidateSha,
                isolatedSosRecipientRef:
                  ref.isolatedSosRecipientRef ?? isolatedSosRecipientRef,
              },
            );
            if (rootMetaMismatch !== null) {
              mismatches.push(`metadata_alias(${rootMetaMismatch})`);
            }

            if (parsedArtifact[ref.detailKey] === undefined) {
              unverifiedItems.push({
                code: "REFERENCED_EVIDENCE_DETAIL_UNVERIFIABLE",
                gate: "background_offline_sos_evidence",
                path: ref.fieldPath,
                message: `Referenced JSON evidence file ${ref.path} is missing structured ${ref.detailKey} for verification.`,
                blocksLiveAcceptance: true,
              });
            } else if (!isRecord(parsedArtifact[ref.detailKey])) {
              mismatches.push(ref.detailKey);
            } else {
              const detailErrors: ValidationIssue[] = [];
              validateScenarioDetail(ref.scenario, parsedArtifact, {
                compositeKey: `${ref.platform}:${ref.scenario}`,
                scenarioPath: ref.fieldPath,
                taskRef: ref.syntheticTaskEventRef,
                utcStartUs: ref.utcStartUs,
                utcEndUs: ref.utcEndUs,
                devWindowStartUs: ref.deviceWindowStartUs,
                devWindowEndUs: ref.deviceWindowEndUs,
                isolatedSosRecipientRef,
                expectedBindingMeta: {
                  platform: ref.platform,
                  deviceAlias: ref.deviceAlias,
                  scenario: ref.scenario,
                  sourceSha: ref.sourceSha,
                  observedRuntimeSha: ref.observedRuntimeSha,
                  os: ref.os,
                  buildReceiptRef: ref.buildReceiptRef,
                  syntheticTaskEventRef: ref.syntheticTaskEventRef,
                  liveCandidateSha,
                  isolatedSosRecipientRef:
                    ref.isolatedSosRecipientRef ?? isolatedSosRecipientRef,
                },
                pushError: (code, gate, fieldPath, message) => {
                  detailErrors.push({ code, gate, path: fieldPath, message });
                },
              });
              if (detailErrors.length > 0) {
                mismatches.push(
                  `${ref.detailKey}(${detailErrors.map((e) => e.code).join("+")})`,
                );
              } else if (
                ref.detailValue !== null &&
                stableStringify(parsedArtifact[ref.detailKey]) !==
                  stableStringify(ref.detailValue)
              ) {
                mismatches.push(`${ref.detailKey}_divergence`);
              }
            }

            const clientCopyRawStrings = Array.from(
              new Set(
                [
                  ref.observedClient,
                  isNonEmptyString(parsedArtifact.observed_client)
                    ? parsedArtifact.observed_client.trim()
                    : "",
                ].filter((c) => c.length > 0),
              ),
            );
            const clientDedupObsList = clientCopyRawStrings.flatMap((c) =>
              extractStructuredObservationsForDedup(c, ref.scenario),
            );
            if (clientDedupObsList.length > 0) {
              for (const parsedCliCandidate of clientDedupObsList) {
                if (
                  isSameStructuredClientServerContainerCopy(
                    parsedCliCandidate,
                    parsedArtifact,
                    ATT_ROOT_WRAPPER_KEYS,
                  )
                ) {
                  pushError(
                    "REUSED_SCENARIO_OBSERVATION",
                    "background_offline_sos_evidence",
                    ref.fieldPath,
                    `Scenario ${ref.platform}:${ref.scenario} observed_client cannot copy the embedded attachment root server data without independent observation.`,
                  );
                  mismatches.push("embedded_root_reused_client_observation");
                  break;
                }
              }
              const attDetailContainer =
                ref.detailKey !== ""
                  ? parsedArtifact[ref.detailKey]
                  : undefined;
              if (isRecord(attDetailContainer)) {
                for (const parsedCliCandidate of clientDedupObsList) {
                  if (
                    isSameStructuredClientServerContainerCopy(
                      parsedCliCandidate,
                      attDetailContainer,
                      DETAIL_WRAPPER_KEYS_BY_KEY[ref.detailKey] ??
                        EMPTY_WRAPPER_KEYS,
                    )
                  ) {
                    pushError(
                      "REUSED_SCENARIO_OBSERVATION",
                      "background_offline_sos_evidence",
                      `${ref.fieldPath}.${ref.detailKey}`,
                      `Scenario ${ref.platform}:${ref.scenario} observed_client cannot copy the embedded ${ref.detailKey} server data without independent observation.`,
                    );
                    mismatches.push(
                      "embedded_detail_reused_client_observation",
                    );
                    break;
                  }
                }
              }
            }

            if (
              parsedArtifact.opsDetail !== undefined ||
              (ref.opsDetail !== undefined &&
                stableStringify(parsedArtifact.ops_detail ?? null) !==
                  stableStringify(ref.opsDetail))
            ) {
              mismatches.push("ops_detail");
            }
            collectOpsLayers(opsLayers, parsedArtifact, {
              attachmentReadback: parsedArtifact.server_readback,
            });
            if (parsedArtifact.server_readback === undefined) {
              unverifiedItems.push({
                code: "REFERENCED_EVIDENCE_READBACK_UNVERIFIABLE",
                gate: "background_offline_sos_evidence",
                path: ref.fieldPath,
                message: `Referenced JSON evidence file ${ref.path} is missing structured server_readback receipt.`,
                blocksLiveAcceptance: true,
              });
            } else if (!isRecord(parsedArtifact.server_readback)) {
              mismatches.push("server_readback");
            } else {
              const sr = parsedArtifact.server_readback;
              const srAtUs = parseUtcTimestampUs(sr.observed_at_utc);
              if (srAtUs !== null) {
                srObservedAtByPlatformScenario.set(
                  `${ref.platform}:${ref.scenario}`,
                  srAtUs,
                );
              }
              const srEnvelope = unwrapStructuredApiEnvelope(sr);
              if (!srEnvelope.valid || srEnvelope.envelopeError !== null) {
                mismatches.push(
                  `server_readback(${srEnvelope.envelopeError ?? "invalid_api_envelope"})`,
                );
              }
              for (const parsedCliCandidate of clientDedupObsList) {
                if (
                  isSameStructuredClientServerContainerCopy(
                    parsedCliCandidate,
                    sr,
                    SERVER_READBACK_WRAPPER_KEYS,
                  )
                ) {
                  pushError(
                    "REUSED_SCENARIO_OBSERVATION",
                    "background_offline_sos_evidence",
                    `${ref.fieldPath}.server_readback`,
                    `Scenario ${ref.platform}:${ref.scenario} observed_client and attachment server_readback cannot copy the same payload without independent observation.`,
                  );
                  mismatches.push("server_readback_reused_client_observation");
                  break;
                }
              }
              let srMetaTsUs: bigint | null = null;
              if (srEnvelope.hasMetaTimestamp) {
                srMetaTsUs = parseUtcTimestampUs(srEnvelope.metaTimestampRaw);
                if (
                  srMetaTsUs === null ||
                  !isTimestampInWindows(
                    srMetaTsUs,
                    ref.utcStartUs,
                    ref.utcEndUs,
                    ref.deviceWindowStartUs,
                    ref.deviceWindowEndUs,
                  )
                ) {
                  mismatches.push(
                    "server_readback(invalid_api_meta_timestamp)",
                  );
                }
              }
              const effectiveSrCeilingUs =
                srMetaTsUs !== null && srAtUs !== null
                  ? srMetaTsUs < srAtUs
                    ? srMetaTsUs
                    : srAtUs
                  : (srMetaTsUs ?? srAtUs);
              if (
                sr.opsAction !== undefined ||
                (ref.opsDetail === null && sr.ops_action !== undefined)
              ) {
                pushError(
                  "UNEXPECTED_OPS_READBACK",
                  "background_offline_sos_evidence",
                  `${ref.fieldPath}.server_readback.ops_action`,
                  "An operations readback requires a matching operations capture.",
                );
              } else if (ref.opsDetail) {
                ref.opsReadback = {
                  value: sr.ops_action,
                  // A retained mutation was generated before the banner.
                  // Its timestamp cannot stand in for the later observation.
                  atUs: matchesOpsRequest(
                    sr.meta,
                    ref.opsDetail.screen.requestId,
                  )
                    ? srAtUs
                    : effectiveSrCeilingUs,
                };
              }
              if (
                srAtUs !== null &&
                srMetaTsUs !== null &&
                srAtUs < srMetaTsUs
              ) {
                mismatches.push(
                  "server_readback(readback_before_meta_timestamp)",
                );
              }
              const srTargets: Array<{
                obj: unknown;
                observedAtUs: bigint | null;
              }> = [{ obj: sr, observedAtUs: effectiveSrCeilingUs }];
              const hasUnwrappedSrData =
                srEnvelope.valid && srEnvelope.payload !== sr;
              if (hasUnwrappedSrData) {
                srTargets.push({
                  obj: srEnvelope.payload,
                  observedAtUs: effectiveSrCeilingUs,
                });
              }
              const receiptId = isNonEmptyString(sr.receipt_id)
                ? sr.receipt_id.trim()
                : "";
              const srSourceStatus = classifyReadbackSource(
                sr.source,
                "scenario_server",
                { scenario: ref.scenario, platform: ref.platform },
              );
              if (srSourceStatus === "synthetic") {
                pushError(
                  "SYNTHETIC_READBACK_SOURCE_REJECTED",
                  "bundle",
                  `${ref.fieldPath}.server_readback.source`,
                  `Referenced JSON evidence file ${ref.path} server_readback.source cannot originate from synthetic/fixture/mock readbacks.`,
                );
              } else if (srSourceStatus === "incompatible") {
                pushError(
                  "INCOMPATIBLE_SERVER_READBACK_SOURCE",
                  "background_offline_sos_evidence",
                  `${ref.fieldPath}.server_readback.source`,
                  `Referenced JSON evidence file ${ref.path} server_readback.source is incompatible with ${ref.platform}:${ref.scenario}.`,
                );
              } else if (srSourceStatus === "unverifiable") {
                unverifiedItems.push({
                  code: "SERVER_READBACK_SOURCE_UNVERIFIABLE",
                  gate: "background_offline_sos_evidence",
                  path: ref.fieldPath,
                  message: `Referenced JSON evidence file ${ref.path} server_readback.source is not in the verifiable live server readback source contract.`,
                  blocksLiveAcceptance: true,
                });
              }

              if (SAME_ORDER_SCENARIOS.has(ref.scenario)) {
                let platOrderIds = explicitOrderIdsByPlatform.get(ref.platform);
                if (!platOrderIds) {
                  platOrderIds = new Set<string>();
                  explicitOrderIdsByPlatform.set(ref.platform, platOrderIds);
                }
                let platTaskIds = explicitTaskIdsByPlatform.get(ref.platform);
                if (!platTaskIds) {
                  platTaskIds = new Set<string>();
                  explicitTaskIdsByPlatform.set(ref.platform, platTaskIds);
                }
                const attRootMetaList = extractSameOrderTaskMetadataList(
                  parsedArtifact,
                  srAtUs,
                );
                const attRootMeta = attRootMetaList[0] ?? null;
                const attDetailSameOrderMetaList =
                  ref.detailKey && isRecord(parsedArtifact[ref.detailKey])
                    ? extractSameOrderTaskMetadataList(
                        parsedArtifact[ref.detailKey],
                        srAtUs,
                      )
                    : [];
                for (const meta of [
                  ...attRootMetaList,
                  ...attDetailSameOrderMetaList,
                ]) {
                  for (const oid of meta.orderIds) {
                    platOrderIds.add(oid);
                  }
                  for (const tid of meta.taskIds) {
                    platTaskIds.add(tid);
                  }
                }
                for (const attRootMetaEntry of attRootMetaList) {
                  recordSameOrderTaskMeta(
                    ref.platform,
                    ref.scenario,
                    attRootMetaEntry,
                    ref.fieldPath,
                    {
                      utcStartUs: ref.utcStartUs,
                      utcEndUs: ref.utcEndUs,
                      devWindowStartUs: ref.deviceWindowStartUs,
                      devWindowEndUs: ref.deviceWindowEndUs,
                    },
                  );
                }
                for (const attDetailMetaEntry of attDetailSameOrderMetaList) {
                  recordSameOrderTaskMeta(
                    ref.platform,
                    ref.scenario,
                    attDetailMetaEntry,
                    `${ref.fieldPath}.${ref.detailKey}`,
                    {
                      utcStartUs: ref.utcStartUs,
                      utcEndUs: ref.utcEndUs,
                      devWindowStartUs: ref.deviceWindowStartUs,
                      devWindowEndUs: ref.deviceWindowEndUs,
                    },
                  );
                }
                const hasAttRootProof =
                  ("proof" in parsedArtifact &&
                    parsedArtifact.proof !== undefined) ||
                  ("photos" in parsedArtifact &&
                    parsedArtifact.photos !== undefined) ||
                  ("proofRequirements" in parsedArtifact &&
                    parsedArtifact.proofRequirements !== undefined) ||
                  ("proof_requirements" in parsedArtifact &&
                    parsedArtifact.proof_requirements !== undefined) ||
                  isRecord(parsedArtifact.task) ||
                  isRecord(parsedArtifact.order);
                if (hasAttRootProof) {
                  const requireAttRootProof =
                    (ref.scenario === "proof_photo_capture_and_readback" &&
                      (("proof" in parsedArtifact &&
                        parsedArtifact.proof !== undefined) ||
                        ("photos" in parsedArtifact &&
                          parsedArtifact.photos !== undefined))) ||
                    (parsedArtifact.proof !== null &&
                      parsedArtifact.proof !== undefined) ||
                    ("photos" in parsedArtifact &&
                      parsedArtifact.photos !== undefined);
                  const attRootProofIssue = validateStructuredProofPayload(
                    parsedArtifact,
                    parsedArtifact,
                    [parsedArtifact],
                    requireAttRootProof,
                  );
                  if (attRootProofIssue !== null) {
                    mismatches.push(`root_proof(${attRootProofIssue})`);
                  }
                }
                const attRootProof = extractProofPhotoArtifacts(
                  parsedArtifact,
                  false,
                );
                const attRootNullKind = inspectNullOrEmptyProof(parsedArtifact);
                if (
                  attRootProof.hasInternalConflict ||
                  hasInternalPhotoPairConflict(attRootProof)
                ) {
                  mismatches.push(
                    "root_proof(conflicting_embedded_proof_detail)",
                  );
                }
                const attRootHasConcreteProof =
                  attRootProof.photoRefs.size > 0 ||
                  attRootProof.photoHashes.size > 0 ||
                  attRootProof.signatureIds.size > 0 ||
                  attRootProof.hasExplicitNullSignature ||
                  attRootProof.hasExpenseItemsField ||
                  attRootProof.hasProofObject;
                if (
                  attRootHasConcreteProof ||
                  attRootProof.proofRequirements.present
                ) {
                  let platProofObs = proofObsByPlatform.get(ref.platform);
                  if (!platProofObs) {
                    platProofObs = [];
                    proofObsByPlatform.set(ref.platform, platProofObs);
                  }
                  platProofObs.push({
                    scenario: ref.scenario,
                    path: ref.fieldPath,
                    endUs: ref.utcEndUs,
                    observedAtUs:
                      attRootHasConcreteProof && attRootMeta !== null
                        ? attRootMeta.observedAtUs
                        : null,
                    photoRefs: attRootProof.photoRefs,
                    photoHashes: attRootProof.photoHashes,
                    photoRefHashPairs: attRootProof.photoRefHashPairs,
                    signatureIds: attRootProof.signatureIds,
                    hasExplicitNullSignature:
                      attRootProof.hasExplicitNullSignature,
                    expenseItems: attRootProof.expenseItems,
                    expenseAttachmentIds: attRootProof.expenseAttachmentIds,
                    hasExpenseItemsField: attRootProof.hasExpenseItemsField,
                    hasProofObject: attRootProof.hasProofObject,
                    hasOrderObject: attRootProof.hasOrderObject,
                    proofRequirements: attRootProof.proofRequirements,
                  });
                }
                if (attRootNullKind !== "none") {
                  let platNullList = explicitNullProofByPlatform.get(
                    ref.platform,
                  );
                  if (!platNullList) {
                    platNullList = [];
                    explicitNullProofByPlatform.set(ref.platform, platNullList);
                  }
                  platNullList.push({
                    scenario: ref.scenario,
                    path: ref.fieldPath,
                    startUs: ref.utcStartUs,
                    endUs: ref.utcEndUs,
                    observedAtUs: attRootMeta?.observedAtUs ?? null,
                    isCompletedLocal:
                      attRootMeta !== null &&
                      (attRootMeta.statuses.includes("completed") ||
                        attRootMeta.completedAtUs !== null),
                    kind: attRootNullKind,
                  });
                }
                for (const srTarget of srTargets) {
                  const srTaskMetaList = extractSameOrderTaskMetadataList(
                    srTarget.obj,
                    srTarget.observedAtUs,
                  );
                  const srPrimaryTaskMeta = srTaskMetaList[0] ?? null;
                  for (const srTaskMeta of srTaskMetaList) {
                    for (const oid of srTaskMeta.orderIds) {
                      platOrderIds.add(oid);
                    }
                    for (const tid of srTaskMeta.taskIds) {
                      platTaskIds.add(tid);
                    }
                    recordSameOrderTaskMeta(
                      ref.platform,
                      ref.scenario,
                      srTaskMeta,
                      `${ref.fieldPath}.server_readback`,
                      {
                        utcStartUs: ref.utcStartUs,
                        utcEndUs: ref.utcEndUs,
                        devWindowStartUs: ref.deviceWindowStartUs,
                        devWindowEndUs: ref.deviceWindowEndUs,
                      },
                    );
                    const srCompletedAtUs = srTaskMeta.completedAtUs;
                    if (
                      srTaskMeta.hasInvalidCompletedAt ||
                      (srTaskMeta.completedAtValues.length > 0 &&
                        srTaskMeta.statuses.some((s) => s !== "completed")) ||
                      (srCompletedAtUs !== null &&
                        (srTaskMeta.status !== "completed" ||
                          (ref.utcEndUs !== null &&
                            srCompletedAtUs > ref.utcEndUs) ||
                          (srTarget.observedAtUs !== null &&
                            srCompletedAtUs > srTarget.observedAtUs) ||
                          !isTimestampInWindows(
                            srCompletedAtUs,
                            null,
                            null,
                            ref.deviceWindowStartUs,
                            ref.deviceWindowEndUs,
                          )))
                    ) {
                      mismatches.push("server_readback");
                    }
                  }
                  const srProof = extractProofPhotoArtifacts(srTarget.obj);
                  const srNullKind = inspectNullOrEmptyProof(srTarget.obj);
                  if (
                    srProof.hasInternalConflict ||
                    hasInternalPhotoPairConflict(srProof)
                  ) {
                    mismatches.push(
                      "server_readback(conflicting_embedded_proof_detail)",
                    );
                  }
                  const srHasConcreteProof =
                    srProof.photoRefs.size > 0 ||
                    srProof.photoHashes.size > 0 ||
                    srProof.signatureIds.size > 0 ||
                    srProof.hasExplicitNullSignature ||
                    srProof.hasExpenseItemsField ||
                    srProof.hasProofObject;
                  if (srHasConcreteProof || srProof.proofRequirements.present) {
                    let platProofObs = proofObsByPlatform.get(ref.platform);
                    if (!platProofObs) {
                      platProofObs = [];
                      proofObsByPlatform.set(ref.platform, platProofObs);
                    }
                    platProofObs.push({
                      scenario: ref.scenario,
                      path: `${ref.fieldPath}.server_readback`,
                      endUs: ref.utcEndUs,
                      observedAtUs: srHasConcreteProof
                        ? (srPrimaryTaskMeta?.observedAtUs ??
                          srTarget.observedAtUs)
                        : null,
                      photoRefs: srProof.photoRefs,
                      photoHashes: srProof.photoHashes,
                      photoRefHashPairs: srProof.photoRefHashPairs,
                      signatureIds: srProof.signatureIds,
                      hasExplicitNullSignature:
                        srProof.hasExplicitNullSignature,
                      expenseItems: srProof.expenseItems,
                      expenseAttachmentIds: srProof.expenseAttachmentIds,
                      hasExpenseItemsField: srProof.hasExpenseItemsField,
                      hasProofObject: srProof.hasProofObject,
                      hasOrderObject: srProof.hasOrderObject,
                      proofRequirements: srProof.proofRequirements,
                    });
                  }
                  if (srNullKind !== "none") {
                    let platNullList = explicitNullProofByPlatform.get(
                      ref.platform,
                    );
                    if (!platNullList) {
                      platNullList = [];
                      explicitNullProofByPlatform.set(
                        ref.platform,
                        platNullList,
                      );
                    }
                    platNullList.push({
                      scenario: ref.scenario,
                      path: `${ref.fieldPath}.server_readback`,
                      startUs: ref.utcStartUs,
                      endUs: ref.utcEndUs,
                      observedAtUs:
                        srPrimaryTaskMeta?.observedAtUs ??
                        srTarget.observedAtUs,
                      isCompletedLocal: srTaskMetaList.some(
                        (m) =>
                          m.statuses.includes("completed") ||
                          m.completedAtUs !== null,
                      ),
                      kind: srNullKind,
                    });
                  }
                }
                if (
                  ref.scenario === "proof_photo_capture_and_readback" &&
                  isRecord(parsedArtifact.proof_detail)
                ) {
                  const attDetailProof = extractProofPhotoArtifacts(
                    parsedArtifact.proof_detail,
                  );
                  const attDetailNullKind = inspectNullOrEmptyProof(
                    parsedArtifact.proof_detail,
                  );
                  if (attDetailProof.hasInternalConflict) {
                    mismatches.push(
                      "proof_detail(conflicting_embedded_proof_detail)",
                    );
                  }
                  const attDetailHasConcreteProof =
                    attDetailProof.photoRefs.size > 0 ||
                    attDetailProof.photoHashes.size > 0 ||
                    attDetailProof.signatureIds.size > 0 ||
                    attDetailProof.hasExplicitNullSignature ||
                    attDetailProof.hasExpenseItemsField ||
                    attDetailProof.hasProofObject;
                  if (
                    attDetailHasConcreteProof ||
                    attDetailProof.proofRequirements.present ||
                    attDetailProof.hasInternalConflict
                  ) {
                    let platProofObs = proofObsByPlatform.get(ref.platform);
                    if (!platProofObs) {
                      platProofObs = [];
                      proofObsByPlatform.set(ref.platform, platProofObs);
                    }
                    platProofObs.push({
                      scenario: ref.scenario,
                      path: `${ref.fieldPath}.proof_detail`,
                      endUs: ref.utcEndUs,
                      observedAtUs:
                        attDetailHasConcreteProof && attRootMeta !== null
                          ? attRootMeta.observedAtUs
                          : null,
                      photoRefs: attDetailProof.photoRefs,
                      photoHashes: attDetailProof.photoHashes,
                      photoRefHashPairs: attDetailProof.photoRefHashPairs,
                      signatureIds: attDetailProof.signatureIds,
                      hasExplicitNullSignature:
                        attDetailProof.hasExplicitNullSignature,
                      expenseItems: attDetailProof.expenseItems,
                      expenseAttachmentIds: attDetailProof.expenseAttachmentIds,
                      hasExpenseItemsField: attDetailProof.hasExpenseItemsField,
                      hasProofObject: attDetailProof.hasProofObject,
                      hasOrderObject: attDetailProof.hasOrderObject,
                      proofRequirements: attDetailProof.proofRequirements,
                    });
                  }
                  if (attDetailNullKind !== "none") {
                    let platNullList = explicitNullProofByPlatform.get(
                      ref.platform,
                    );
                    if (!platNullList) {
                      platNullList = [];
                      explicitNullProofByPlatform.set(
                        ref.platform,
                        platNullList,
                      );
                    }
                    platNullList.push({
                      scenario: ref.scenario,
                      path: `${ref.fieldPath}.proof_detail`,
                      startUs: ref.utcStartUs,
                      endUs: ref.utcEndUs,
                      observedAtUs: attRootMeta?.observedAtUs ?? null,
                      isCompletedLocal: attRootMetaList.some(
                        (m) =>
                          m.statuses.includes("completed") ||
                          m.completedAtUs !== null,
                      ),
                      kind: attDetailNullKind,
                    });
                  }
                }
              } else if (ref.scenario === "auth_and_keyboard_input") {
                let authRec = authBindingsByPlatform.get(ref.platform);
                if (!authRec) {
                  authRec = {
                    bindingIds: new Set<string>(),
                    deviceIds: new Set<string>(),
                    driverIds: new Set<string>(),
                    issuedAtUs: null,
                    sessionIssuedAtUsList: new Set<bigint>(),
                    bindingIssuedAtUsList: new Set<bigint>(),
                  };
                  authBindingsByPlatform.set(ref.platform, authRec);
                }
                const ingestAttachmentAuthMeta = (
                  meta: ExtractedDeviceBindingMetadata,
                  fromRoot: boolean,
                ) => {
                  for (const bid of meta.bindingIds) {
                    authRec!.bindingIds.add(bid);
                  }
                  for (const did of meta.deviceIds) {
                    authRec!.deviceIds.add(did);
                    if (fromRoot) {
                      for (const [
                        otherPlat,
                        otherDev,
                      ] of devicesByPlatform.entries()) {
                        if (
                          otherPlat !== ref.platform &&
                          did.trim().toLowerCase() ===
                            otherDev.alias.trim().toLowerCase()
                        ) {
                          mismatches.push(
                            "attachment_root_cross_platform_device_id",
                          );
                        }
                      }
                    }
                  }
                  for (const drid of meta.driverIds) {
                    authRec!.driverIds.add(drid);
                  }
                  for (const sTs of meta.sessionIssuedAtUsList) {
                    authRec!.sessionIssuedAtUsList.add(sTs);
                    if (
                      authRec!.issuedAtUs === null ||
                      sTs < authRec!.issuedAtUs
                    ) {
                      authRec!.issuedAtUs = sTs;
                    }
                  }
                  for (const bTs of meta.bindingIssuedAtUsList) {
                    authRec!.bindingIssuedAtUsList.add(bTs);
                  }
                  if (
                    fromRoot &&
                    meta.records.some(
                      (r) => r.isExplicitlyRevoked || r.revokedAtUs !== null,
                    )
                  ) {
                    mismatches.push("attachment_root_auth_revoked");
                  }
                };
                const attEmbeddedAuthCtx: StructuredObservationContext = {
                  opsDetail: ref.opsDetail,
                  platform: ref.platform,
                  deviceAlias: ref.deviceAlias,
                  os: ref.os,
                  buildReceiptRef: ref.buildReceiptRef,
                  sourceSha: ref.sourceSha,
                  observedRuntimeSha: ref.observedRuntimeSha,
                  liveCandidateSha,
                  isolatedSosRecipientRef,
                  scenario: "auth_and_keyboard_input",
                  expectedTaskRef: ref.syntheticTaskEventRef,
                  utcStartUs: ref.utcStartUs,
                  utcEndUs: ref.utcEndUs,
                  devWindowStartUs: ref.deviceWindowStartUs,
                  devWindowEndUs: ref.deviceWindowEndUs,
                  field: "observed_server_or_recipient",
                  navAcceptedAtUs: ref.navAcceptedAtUs,
                  sosTimeline: attSosTimeline,
                  pushDeliveredAtUs: ref.pushDeliveredAtUs,
                  pushReceivedAtUs: ref.pushReceivedAtUs,
                };
                for (const [attAuthObj, attAuthLabel] of [
                  [parsedArtifact, "auth_root"] as const,
                  ...(isRecord(parsedArtifact.auth_keyboard_detail)
                    ? [
                        [
                          parsedArtifact.auth_keyboard_detail,
                          "auth_keyboard_detail",
                        ] as const,
                      ]
                    : []),
                ]) {
                  const attAuthIssue = validateEmbeddedScenarioContainer(
                    attAuthObj,
                    attEmbeddedAuthCtx,
                    AUTH_EMBEDDED_PAYLOAD_KEYS,
                  );
                  if (attAuthIssue !== null) {
                    if (
                      attAuthIssue === "unrelated_or_incomplete_auth_payload"
                    ) {
                      unverifiedItems.push({
                        code: "AUTH_SESSION_CORRELATION_UNVERIFIED",
                        gate: "background_offline_sos_evidence",
                        path: ref.fieldPath,
                        message: `Referenced JSON evidence file ${ref.path} ${attAuthLabel} lacks effective session/device/driver correlation.`,
                        blocksLiveAcceptance: true,
                      });
                    }
                    mismatches.push(`${attAuthLabel}(${attAuthIssue})`);
                  }
                }
                ingestAttachmentAuthMeta(
                  extractDeviceBindingMetadata(parsedArtifact),
                  true,
                );
                if (isRecord(parsedArtifact.auth_keyboard_detail)) {
                  ingestAttachmentAuthMeta(
                    extractDeviceBindingMetadata(
                      parsedArtifact.auth_keyboard_detail,
                    ),
                    true,
                  );
                }
                for (const srTarget of srTargets) {
                  ingestAttachmentAuthMeta(
                    extractDeviceBindingMetadata(srTarget.obj),
                    false,
                  );
                }
              } else if (ref.scenario === "post_test_cleanup") {
                const attCleanupWindowCtx = {
                  utcStartUs: ref.utcStartUs,
                  utcEndUs: ref.utcEndUs,
                  devWindowStartUs: ref.deviceWindowStartUs,
                  devWindowEndUs: ref.deviceWindowEndUs,
                };
                const ingestAttCleanupMeta = (
                  meta: ExtractedDeviceBindingMetadata,
                  targetPath: string,
                ) => {
                  if (
                    meta.isMultiBindingList ||
                    meta.bindingIds.length > 0 ||
                    meta.deviceIds.length > 0 ||
                    meta.driverIds.length > 0
                  ) {
                    let srcList = cleanupSourcesByPlatform.get(ref.platform);
                    if (!srcList) {
                      srcList = [];
                      cleanupSourcesByPlatform.set(ref.platform, srcList);
                    }
                    srcList.push({
                      isMultiBindingList: meta.isMultiBindingList,
                      outerDriverId: meta.outerDriverId,
                      records: meta.records,
                      path: targetPath,
                    });
                  }
                  let cleanRec = cleanupBindingsByPlatform.get(ref.platform);
                  if (!cleanRec) {
                    cleanRec = {
                      bindingIds: new Set<string>(),
                      deviceIds: new Set<string>(),
                      driverIds: new Set<string>(),
                      revokedAtUs: null,
                      isMultiBindingList: false,
                    };
                    cleanupBindingsByPlatform.set(ref.platform, cleanRec);
                  }
                  if (meta.isMultiBindingList) {
                    cleanRec.isMultiBindingList = true;
                  }
                  for (const bid of meta.bindingIds) {
                    cleanRec.bindingIds.add(bid);
                  }
                  for (const did of meta.deviceIds) {
                    cleanRec.deviceIds.add(did);
                  }
                  for (const drid of meta.driverIds) {
                    cleanRec.driverIds.add(drid);
                  }
                  if (
                    meta.revokedAtUs !== null &&
                    cleanRec.revokedAtUs === null
                  ) {
                    cleanRec.revokedAtUs = meta.revokedAtUs;
                  }
                };
                ingestAttCleanupMeta(
                  extractDeviceBindingMetadata(
                    parsedArtifact,
                    attCleanupWindowCtx,
                  ),
                  ref.fieldPath,
                );
                if (isRecord(parsedArtifact.cleanup_detail)) {
                  ingestAttCleanupMeta(
                    extractDeviceBindingMetadata(
                      parsedArtifact.cleanup_detail,
                      attCleanupWindowCtx,
                    ),
                    `${ref.fieldPath}.cleanup_detail`,
                  );
                }
                for (const srTarget of srTargets) {
                  ingestAttCleanupMeta(
                    extractDeviceBindingMetadata(
                      srTarget.obj,
                      attCleanupWindowCtx,
                    ),
                    `${ref.fieldPath}.server_readback`,
                  );
                }
              }
              if (
                ref.scenario !== "auth_and_keyboard_input" &&
                ref.scenario !== "offline_sos_recovery_and_settlement"
              ) {
                const attEmbeddedCtx: StructuredObservationContext = {
                  platform: ref.platform,
                  deviceAlias: ref.deviceAlias,
                  os: ref.os,
                  buildReceiptRef: ref.buildReceiptRef,
                  sourceSha: ref.sourceSha,
                  observedRuntimeSha: ref.observedRuntimeSha,
                  liveCandidateSha,
                  isolatedSosRecipientRef,
                  scenario: ref.scenario,
                  expectedTaskRef: ref.syntheticTaskEventRef,
                  utcStartUs: ref.utcStartUs,
                  utcEndUs: ref.utcEndUs,
                  devWindowStartUs: ref.deviceWindowStartUs,
                  devWindowEndUs: ref.deviceWindowEndUs,
                  field: "observed_server_or_recipient",
                  navAcceptedAtUs: ref.navAcceptedAtUs,
                  sosTimeline: attSosTimeline,
                  pushDeliveredAtUs: ref.pushDeliveredAtUs,
                  pushReceivedAtUs: ref.pushReceivedAtUs,
                };
                for (const [attEmbTarget, attEmbLabel, isAttDetail] of [
                  [parsedArtifact, "embedded_root", false] as const,
                  ...(ref.detailKey && isRecord(parsedArtifact[ref.detailKey])
                    ? [
                        [
                          parsedArtifact[ref.detailKey] as Record<
                            string,
                            unknown
                          >,
                          ref.detailKey,
                          true,
                        ] as const,
                      ]
                    : []),
                ]) {
                  const attEmbeddedIssue = validateEmbeddedScenarioContainer(
                    attEmbTarget,
                    attEmbeddedCtx,
                    EMBEDDED_PAYLOAD_KEYS_BY_SCENARIO[ref.scenario],
                    { isScenarioDetailContainer: isAttDetail },
                  );
                  if (attEmbeddedIssue !== null) {
                    mismatches.push(`${attEmbLabel}(${attEmbeddedIssue})`);
                  }
                }
              }
              if (
                ref.scenario !== "auth_and_keyboard_input" &&
                ref.scenario !== "post_test_cleanup"
              ) {
                const attDriverIds = extractStructuredDriverIds(parsedArtifact);
                const attDetailDriverIds =
                  ref.detailKey && isRecord(parsedArtifact[ref.detailKey])
                    ? extractStructuredDriverIds(parsedArtifact[ref.detailKey])
                    : [];
                for (const [dridList, dridPath] of [
                  [attDriverIds, ref.fieldPath] as const,
                  [
                    attDetailDriverIds,
                    `${ref.fieldPath}.${ref.detailKey}`,
                  ] as const,
                ]) {
                  if (dridList.length > 0) {
                    let platDrvList = scenarioDriverIdsByPlatform.get(
                      ref.platform,
                    );
                    if (!platDrvList) {
                      platDrvList = [];
                      scenarioDriverIdsByPlatform.set(
                        ref.platform,
                        platDrvList,
                      );
                    }
                    for (const drid of dridList) {
                      platDrvList.push({
                        scenario: ref.scenario,
                        driverId: drid,
                        normalizedDriverId: normalizeDriverIdentity(drid),
                        path: dridPath,
                      });
                    }
                  }
                }
                for (const srTarget of srTargets) {
                  const srDriverIds = extractStructuredDriverIds(srTarget.obj);
                  if (srDriverIds.length > 0) {
                    let platDrvList = scenarioDriverIdsByPlatform.get(
                      ref.platform,
                    );
                    if (!platDrvList) {
                      platDrvList = [];
                      scenarioDriverIdsByPlatform.set(
                        ref.platform,
                        platDrvList,
                      );
                    }
                    for (const drid of srDriverIds) {
                      platDrvList.push({
                        scenario: ref.scenario,
                        driverId: drid,
                        normalizedDriverId: normalizeDriverIdentity(drid),
                        path: `${ref.fieldPath}.server_readback`,
                      });
                    }
                  }
                }
              }
              if (ref.scenario === "push_notification_delivery") {
                let platPushDeliveredList = pushDeliveredAtObsByPlatform.get(
                  ref.platform,
                );
                if (!platPushDeliveredList) {
                  platPushDeliveredList = [];
                  pushDeliveredAtObsByPlatform.set(
                    ref.platform,
                    platPushDeliveredList,
                  );
                }
                let platPushReceivedList = pushReceivedAtObsByPlatform.get(
                  ref.platform,
                );
                if (!platPushReceivedList) {
                  platPushReceivedList = [];
                  pushReceivedAtObsByPlatform.set(
                    ref.platform,
                    platPushReceivedList,
                  );
                }
                if (isRecord(parsedArtifact.push_detail)) {
                  const attPushDeliveredUs = parseUtcTimestampUs(
                    parsedArtifact.push_detail.delivered_at_utc ??
                      parsedArtifact.push_detail.deliveredAtUtc ??
                      parsedArtifact.push_detail.delivered_at ??
                      parsedArtifact.push_detail.deliveredAt,
                  );
                  if (attPushDeliveredUs !== null) {
                    platPushDeliveredList.push({
                      path: `${ref.fieldPath}.push_detail.delivered_at_utc`,
                      deliveredAtUs: attPushDeliveredUs,
                    });
                  }
                  const attPushReceivedUs = parseUtcTimestampUs(
                    parsedArtifact.push_detail.received_at_utc ??
                      parsedArtifact.push_detail.receivedAtUtc ??
                      parsedArtifact.push_detail.received_at ??
                      parsedArtifact.push_detail.receivedAt,
                  );
                  if (attPushReceivedUs !== null) {
                    platPushReceivedList.push({
                      path: `${ref.fieldPath}.push_detail.received_at_utc`,
                      receivedAtUs: attPushReceivedUs,
                    });
                  }
                }
                for (const ts of extractPushDeliveredAtUs(parsedArtifact)) {
                  platPushDeliveredList.push({
                    path: ref.fieldPath,
                    deliveredAtUs: ts,
                  });
                }
                for (const ts of extractPushReceivedAtUs(parsedArtifact)) {
                  platPushReceivedList.push({
                    path: ref.fieldPath,
                    receivedAtUs: ts,
                  });
                }
                for (const srTarget of srTargets) {
                  for (const ts of extractPushDeliveredAtUs(srTarget.obj)) {
                    platPushDeliveredList.push({
                      path: `${ref.fieldPath}.server_readback`,
                      deliveredAtUs: ts,
                    });
                  }
                  for (const ts of extractPushReceivedAtUs(srTarget.obj)) {
                    platPushReceivedList.push({
                      path: `${ref.fieldPath}.server_readback`,
                      receivedAtUs: ts,
                    });
                  }
                }
                let platPushDevBindings = pushDeviceBindingsByPlatform.get(
                  ref.platform,
                );
                if (!platPushDevBindings) {
                  platPushDevBindings = [];
                  pushDeviceBindingsByPlatform.set(
                    ref.platform,
                    platPushDevBindings,
                  );
                }
                const recordAttPushBindings = (
                  val: unknown,
                  targetPath: string,
                ) => {
                  const extracted = extractStructuredPushDeviceBindings(val);
                  if (
                    extracted.deviceIds.length > 0 ||
                    extracted.bindingIds.length > 0
                  ) {
                    platPushDevBindings!.push({
                      ...extracted,
                      path: targetPath,
                    });
                  }
                };
                recordAttPushBindings(parsedArtifact, ref.fieldPath);
                if (isRecord(parsedArtifact.push_detail)) {
                  recordAttPushBindings(
                    parsedArtifact.push_detail,
                    `${ref.fieldPath}.push_detail`,
                  );
                }
                if (isNonEmptyString(parsedArtifact.observed_client)) {
                  recordAttPushBindings(
                    parsedArtifact.observed_client,
                    `${ref.fieldPath}.observed_client`,
                  );
                }
                if (
                  isNonEmptyString(parsedArtifact.observed_server_or_recipient)
                ) {
                  recordAttPushBindings(
                    parsedArtifact.observed_server_or_recipient,
                    `${ref.fieldPath}.observed_server_or_recipient`,
                  );
                }
                for (const srTarget of srTargets) {
                  recordAttPushBindings(
                    srTarget.obj,
                    `${ref.fieldPath}.server_readback`,
                  );
                }
              }
              if (ref.scenario === "offline_sos_recovery_and_settlement") {
                for (const srTarget of srTargets) {
                  const srSosAckMeta = extractSosAckMetadata(srTarget.obj);
                  if (
                    srSosAckMeta.ackByRefs.length > 0 ||
                    srSosAckMeta.ackAtUsList.length > 0
                  ) {
                    let platSosAckList = sosAckObsByPlatform.get(ref.platform);
                    if (!platSosAckList) {
                      platSosAckList = [];
                      sosAckObsByPlatform.set(ref.platform, platSosAckList);
                    }
                    platSosAckList.push({
                      path: `${ref.fieldPath}.server_readback`,
                      ackByRefs: srSosAckMeta.ackByRefs,
                      ackAtUsList: srSosAckMeta.ackAtUsList,
                    });
                  }
                }
                if (attSosTimeline?.ackedUs != null) {
                  let platSosAckList = sosAckObsByPlatform.get(ref.platform);
                  if (!platSosAckList) {
                    platSosAckList = [];
                    sosAckObsByPlatform.set(ref.platform, platSosAckList);
                  }
                  platSosAckList.push({
                    path: `${ref.fieldPath}.sos_detail.recipient_acked_at_utc`,
                    ackByRefs: [],
                    ackAtUsList: [attSosTimeline.ackedUs],
                  });
                }
                let platSosEvList = sosEventObsByPlatform.get(ref.platform);
                if (!platSosEvList) {
                  platSosEvList = [];
                  sosEventObsByPlatform.set(ref.platform, platSosEvList);
                }
                const hasAttSosCorrelationMeta = (
                  m: ReturnType<typeof extractSosEventCorrelationMetadata>,
                ) =>
                  m.clientEventIds.length > 0 ||
                  m.origTrigUsList.length > 0 ||
                  m.srvRecvUsList.length > 0 ||
                  m.incidentIds.length > 0 ||
                  m.eventNos.length > 0 ||
                  m.fleetReportConfirmedUsList.length > 0 ||
                  m.timelineIds.length > 0 ||
                  m.attachmentIds.length > 0 ||
                  m.timelineFacts.length > 0 ||
                  m.hasTimelineArray ||
                  m.driverIds.length > 0 ||
                  m.orderIds.length > 0 ||
                  m.hasNullOrderId ||
                  m.taskIds.length > 0 ||
                  m.hasNullTaskId ||
                  m.vehicleIds.length > 0 ||
                  m.hasNullVehicleId;
                if (
                  isRecord(parsedArtifact.event) ||
                  isRecord(parsedArtifact.data) ||
                  hasNonNativePureEntityWrapperRecord(parsedArtifact) ||
                  "orderId" in parsedArtifact ||
                  "order_id" in parsedArtifact ||
                  "taskId" in parsedArtifact ||
                  "task_id" in parsedArtifact ||
                  Array.isArray(parsedArtifact.timeline)
                ) {
                  const attRootEvMeta =
                    extractSosEventCorrelationMetadata(parsedArtifact);
                  if (hasAttSosCorrelationMeta(attRootEvMeta)) {
                    platSosEvList.push({
                      path: ref.fieldPath,
                      ...attRootEvMeta,
                    });
                  }
                }
                const attRootAckMeta = extractSosAckMetadata(parsedArtifact);
                if (
                  attRootAckMeta.ackByRefs.length > 0 ||
                  attRootAckMeta.ackAtUsList.length > 0
                ) {
                  let platSosAckList = sosAckObsByPlatform.get(ref.platform);
                  if (!platSosAckList) {
                    platSosAckList = [];
                    sosAckObsByPlatform.set(ref.platform, platSosAckList);
                  }
                  platSosAckList.push({
                    path: ref.fieldPath,
                    ackByRefs: attRootAckMeta.ackByRefs,
                    ackAtUsList: attRootAckMeta.ackAtUsList,
                  });
                }
                for (const srTarget of srTargets) {
                  const srSosEvMeta = extractSosEventCorrelationMetadata(
                    srTarget.obj,
                    srMetaTsUs ?? srAtUs,
                  );
                  if (hasAttSosCorrelationMeta(srSosEvMeta)) {
                    platSosEvList.push({
                      path: `${ref.fieldPath}.server_readback`,
                      ...srSosEvMeta,
                    });
                  }
                }
                if (isRecord(parsedArtifact.sos_detail)) {
                  const attDetailEvMeta = extractSosEventCorrelationMetadata(
                    parsedArtifact.sos_detail,
                  );
                  if (hasAttSosCorrelationMeta(attDetailEvMeta)) {
                    platSosEvList.push({
                      path: `${ref.fieldPath}.sos_detail`,
                      ...attDetailEvMeta,
                    });
                  }
                  const attDetailAckMeta = extractSosAckMetadata(
                    parsedArtifact.sos_detail,
                  );
                  if (
                    attDetailAckMeta.ackByRefs.length > 0 ||
                    attDetailAckMeta.ackAtUsList.length > 0
                  ) {
                    let platSosAckList = sosAckObsByPlatform.get(ref.platform);
                    if (!platSosAckList) {
                      platSosAckList = [];
                      sosAckObsByPlatform.set(ref.platform, platSosAckList);
                    }
                    platSosAckList.push({
                      path: `${ref.fieldPath}.sos_detail`,
                      ackByRefs: attDetailAckMeta.ackByRefs,
                      ackAtUsList: attDetailAckMeta.ackAtUsList,
                    });
                  }
                }
                const attEmbeddedSosCtx: StructuredObservationContext = {
                  platform: ref.platform,
                  deviceAlias: ref.deviceAlias,
                  os: ref.os,
                  buildReceiptRef: ref.buildReceiptRef,
                  sourceSha: ref.sourceSha,
                  observedRuntimeSha: ref.observedRuntimeSha,
                  liveCandidateSha,
                  isolatedSosRecipientRef,
                  scenario: "offline_sos_recovery_and_settlement",
                  expectedTaskRef: ref.syntheticTaskEventRef,
                  utcStartUs: ref.utcStartUs,
                  utcEndUs: ref.utcEndUs,
                  devWindowStartUs: ref.deviceWindowStartUs,
                  devWindowEndUs: ref.deviceWindowEndUs,
                  field: "observed_server_or_recipient",
                  navAcceptedAtUs: ref.navAcceptedAtUs,
                  sosTimeline: attSosTimeline,
                  pushDeliveredAtUs: ref.pushDeliveredAtUs,
                  pushReceivedAtUs: ref.pushReceivedAtUs,
                };
                for (const [attSosObj, attSosLabel] of [
                  [parsedArtifact, "sos_root"] as const,
                  ...(isRecord(parsedArtifact.sos_detail)
                    ? [[parsedArtifact.sos_detail, "sos_detail"] as const]
                    : []),
                ]) {
                  const attSosIssue = validateEmbeddedScenarioContainer(
                    attSosObj,
                    attEmbeddedSosCtx,
                    SOS_EMBEDDED_PAYLOAD_KEYS,
                  );
                  if (attSosIssue !== null) {
                    mismatches.push(`${attSosLabel}(${attSosIssue})`);
                  }
                }
              }
              const srObsContext: StructuredObservationContext = {
                opsDetail: ref.opsDetail,
                platform: ref.platform,
                deviceAlias: ref.deviceAlias,
                os: ref.os,
                buildReceiptRef: ref.buildReceiptRef,
                sourceSha: ref.sourceSha,
                observedRuntimeSha: ref.observedRuntimeSha,
                liveCandidateSha,
                isolatedSosRecipientRef,
                scenario: ref.scenario,
                expectedTaskRef: ref.syntheticTaskEventRef,
                utcStartUs: ref.utcStartUs,
                utcEndUs: ref.utcEndUs,
                devWindowStartUs: ref.deviceWindowStartUs,
                devWindowEndUs: ref.deviceWindowEndUs,
                field: "observed_server_or_recipient",
                navAcceptedAtUs: ref.navAcceptedAtUs,
                sosTimeline: attSosTimeline,
                pushDeliveredAtUs: ref.pushDeliveredAtUs,
                pushReceivedAtUs: ref.pushReceivedAtUs,
              };
              const srLayerIssue = validateStructuredEnvelopeLayers(
                sr,
                srObsContext,
                6,
                srAtUs,
              );
              if (srLayerIssue !== null)
                mismatches.push(`server_readback(${srLayerIssue})`);
              const srStructuredIssue = inspectStructuredPayloadObject(
                sr,
                srObsContext,
                effectiveSrCeilingUs,
                { isAttachmentServerReadback: true },
              );
              if (isRecord(sr.meta)) {
                const srMetaFlagIssue = inspectNegativeOrNonPhysicalObjectFlags(
                  sr.meta,
                );
                if (srMetaFlagIssue !== null) {
                  mismatches.push(`server_readback(${srMetaFlagIssue})`);
                }
                const srMetaDetailFlagIssue =
                  inspectNegativeScenarioDetailFlags(sr.meta);
                if (srMetaDetailFlagIssue !== null) {
                  mismatches.push(`server_readback(${srMetaDetailFlagIssue})`);
                }
                const srMetaBindingMismatch =
                  findScenarioBindingMetadataMismatch(sr.meta, {
                    platform: ref.platform,
                    deviceAlias: ref.deviceAlias,
                    scenario: ref.scenario,
                    sourceSha: ref.sourceSha,
                    observedRuntimeSha: ref.observedRuntimeSha,
                    os: ref.os,
                    buildReceiptRef: ref.buildReceiptRef,
                    syntheticTaskEventRef: ref.syntheticTaskEventRef,
                    liveCandidateSha,
                    isolatedSosRecipientRef:
                      ref.isolatedSosRecipientRef ?? isolatedSosRecipientRef,
                  });
                if (srMetaBindingMismatch !== null) {
                  mismatches.push(
                    `server_readback(mismatched_metadata_${srMetaBindingMismatch})`,
                  );
                }
              }
              const srOtherPlat: NativePlatform =
                ref.platform === "ANDROID" ? "IOS" : "ANDROID";
              const srOtherRefs = allRefsByPlatform.get(srOtherPlat);
              const srOwnRefs = allRefsByPlatform.get(ref.platform);
              const srSerialized = JSON.stringify(sr);
              for (const [otherPlat, otherDev] of devicesByPlatform.entries()) {
                if (
                  otherPlat !== ref.platform &&
                  otherDev.alias.length >= 4 &&
                  containsOtherPlatformAliasLeak(
                    srSerialized,
                    ref.scenario,
                    otherDev.alias,
                    {
                      utcStartUs: ref.utcStartUs,
                      utcEndUs: ref.utcEndUs,
                      devWindowStartUs: ref.deviceWindowStartUs,
                      devWindowEndUs: ref.deviceWindowEndUs,
                    },
                  )
                ) {
                  mismatches.push("server_readback_cross_platform");
                }
              }
              if (
                srOtherRefs &&
                containsCrossPlatformRefLeak(
                  srSerialized,
                  srOtherRefs,
                  srOwnRefs,
                ) !== null
              ) {
                mismatches.push("server_readback_cross_platform");
              }
              if (
                srOtherRefs &&
                (("data" in parsedArtifact &&
                  parsedArtifact.data !== undefined) ||
                  isRecord(parsedArtifact.event))
              ) {
                const attEmbeddedSerialized = JSON.stringify(
                  "data" in parsedArtifact && parsedArtifact.data !== undefined
                    ? parsedArtifact.data
                    : parsedArtifact.event,
                );
                if (
                  containsCrossPlatformRefLeak(
                    attEmbeddedSerialized,
                    srOtherRefs,
                    srOwnRefs,
                  ) !== null
                ) {
                  mismatches.push("embedded_root_cross_platform");
                }
              }
              const srDataIssue = hasUnwrappedSrData
                ? inspectStructuredPayloadObject(
                    srEnvelope.payload,
                    srObsContext,
                    effectiveSrCeilingUs,
                    {
                      isAttachmentServerReadback: false,
                      responseMeta: sr.meta,
                    },
                  )
                : null;
              if (srDataIssue !== null) {
                if (
                  ref.scenario === "auth_and_keyboard_input" &&
                  srDataIssue === "unrelated_or_incomplete_auth_payload"
                ) {
                  unverifiedItems.push({
                    code: "AUTH_SESSION_CORRELATION_UNVERIFIED",
                    gate: "background_offline_sos_evidence",
                    path: `${ref.fieldPath}.server_readback`,
                    message: `Referenced JSON evidence file ${ref.path} server_readback lacks effective session/device/driver correlation.`,
                    blocksLiveAcceptance: true,
                  });
                }
                mismatches.push(`server_readback(${srDataIssue})`);
              }
              const srHasSyntheticClaim = (() => {
                const visitSr = (node: unknown): boolean => {
                  if (typeof node === "string") {
                    return isSyntheticOrNonLiveObservationText(node);
                  }
                  if (Array.isArray(node)) {
                    return node.some(visitSr);
                  }
                  if (isRecord(node)) {
                    return Object.values(node).some(visitSr);
                  }
                  return false;
                };
                return visitSr(sr);
              })();
              if (srHasSyntheticClaim) {
                pushError(
                  "SYNTHETIC_EVIDENCE_REJECTED",
                  "bundle",
                  `${ref.fieldPath}.server_readback`,
                  `Referenced JSON evidence file ${ref.path} server_readback indicates synthetic or fixture evidence.`,
                );
                mismatches.push("server_readback_synthetic");
              }
              if (srStructuredIssue !== null) {
                if (
                  ref.scenario === "auth_and_keyboard_input" &&
                  srStructuredIssue === "unrelated_or_incomplete_auth_payload"
                ) {
                  unverifiedItems.push({
                    code: "AUTH_SESSION_CORRELATION_UNVERIFIED",
                    gate: "background_offline_sos_evidence",
                    path: `${ref.fieldPath}.server_readback`,
                    message: `Referenced JSON evidence file ${ref.path} server_readback lacks effective session/device/driver correlation.`,
                    blocksLiveAcceptance: true,
                  });
                }
                mismatches.push(`server_readback(${srStructuredIssue})`);
              }
              const artifactSosSettledUs =
                ref.scenario === "offline_sos_recovery_and_settlement" &&
                isRecord(parsedArtifact.sos_detail)
                  ? parseUtcTimestampUs(
                      parsedArtifact.sos_detail.recipient_settled_at_utc,
                    )
                  : null;
              const sosReadbackAfterSettlement =
                ref.scenario !== "offline_sos_recovery_and_settlement" ||
                (srAtUs !== null &&
                  ref.sosSettledAtUs !== null &&
                  srAtUs >= ref.sosSettledAtUs &&
                  (artifactSosSettledUs === null ||
                    srAtUs >= artifactSosSettledUs));
              const artifactNavAcceptedUs =
                ref.scenario === "order_accept_trip_navigation" &&
                isRecord(parsedArtifact.navigation_detail)
                  ? parseUtcTimestampUs(
                      parsedArtifact.navigation_detail.accepted_at_utc,
                    )
                  : null;
              const srAcceptedAtUs =
                sr.accepted_at_utc !== undefined
                  ? parseUtcTimestampUs(sr.accepted_at_utc)
                  : null;
              const platNavAcceptedUs = navAcceptedAtByPlatform.get(
                ref.platform,
              );
              const orderDependentScenariosSet = new Set<LifecycleScenarioName>(
                [
                  "proof_photo_capture_and_readback",
                  "foreground_background_lockscreen",
                  "weak_network_offline_recovery",
                  "process_kill_and_reopen",
                  "device_reboot_recovery",
                ],
              );
              const orderReadbackAfterAcceptance =
                (ref.scenario !== "order_accept_trip_navigation" ||
                  (typeof sr.status === "string" &&
                    ACCEPTED_DRIVER_TASK_STATUS_SET.has(sr.status) &&
                    srAtUs !== null &&
                    ref.navAcceptedAtUs !== null &&
                    srAtUs >= ref.navAcceptedAtUs &&
                    (artifactNavAcceptedUs === null ||
                      srAtUs >= artifactNavAcceptedUs) &&
                    (sr.accepted_at_utc === undefined ||
                      srAcceptedAtUs === ref.navAcceptedAtUs))) &&
                (!orderDependentScenariosSet.has(ref.scenario) ||
                  platNavAcceptedUs === undefined ||
                  (srAtUs !== null && srAtUs >= platNavAcceptedUs));
              const artifactPushDeliveredUs =
                ref.scenario === "push_notification_delivery" &&
                isRecord(parsedArtifact.push_detail)
                  ? parseUtcTimestampUs(
                      parsedArtifact.push_detail.delivered_at_utc ??
                        parsedArtifact.push_detail.deliveredAtUtc ??
                        parsedArtifact.push_detail.delivered_at ??
                        parsedArtifact.push_detail.deliveredAt,
                    )
                  : null;
              const pushReadbackAfterDelivery =
                ref.scenario !== "push_notification_delivery" ||
                (srAtUs !== null &&
                  (ref.pushDeliveredAtUs === null ||
                    srAtUs >= ref.pushDeliveredAtUs) &&
                  (artifactPushDeliveredUs === null ||
                    srAtUs >= artifactPushDeliveredUs));
              const srMetaMismatch = findScenarioBindingMetadataMismatch(sr, {
                platform: ref.platform,
                deviceAlias: ref.deviceAlias,
                scenario: ref.scenario,
                sourceSha: ref.sourceSha,
                observedRuntimeSha: ref.observedRuntimeSha,
                os: ref.os,
                buildReceiptRef: ref.buildReceiptRef,
                syntheticTaskEventRef: ref.syntheticTaskEventRef,
                liveCandidateSha,
                isolatedSosRecipientRef:
                  ref.isolatedSosRecipientRef ?? isolatedSosRecipientRef,
              });
              if (srMetaMismatch !== null) {
                mismatches.push(`server_readback_${srMetaMismatch}`);
              }
              const normalizedReceiptId = isValidReferenceId(receiptId)
                ? normalizeUuidRefForComparison(receiptId)
                : "";
              const prevBackendRef = normalizedReceiptId
                ? seenBackendReadbackRefs.get(normalizedReceiptId)
                : undefined;
              const reusesBackendReadbackRefAtDistinctTimestamp =
                prevBackendRef !== undefined &&
                (srAtUs === null ||
                  prevBackendRef.atUs !== srAtUs ||
                  (srMetaTsUs !== null && prevBackendRef.atUs !== srMetaTsUs));
              if (reusesBackendReadbackRefAtDistinctTimestamp) {
                mismatches.push("server_readback_reused_backend_readback_ref");
              }
              const srValid =
                (srSourceStatus === "valid" ||
                  srSourceStatus === "unverifiable") &&
                isValidReferenceId(receiptId) &&
                !seenAttachmentReceiptIds.has(normalizedReceiptId) &&
                !reusesBackendReadbackRefAtDistinctTimestamp &&
                sr.event_ref === ref.syntheticTaskEventRef &&
                sr.readback_observed === true &&
                typeof sr.status === "string" &&
                VALID_SERVER_READBACK_STATUSES_BY_SCENARIO[ref.scenario].has(
                  sr.status,
                ) &&
                (ref.scenario !== "offline_sos_recovery_and_settlement" ||
                  (sr.status === "acked_and_settled" &&
                    sr.recipient_ref === ref.isolatedSosRecipientRef)) &&
                sosReadbackAfterSettlement &&
                orderReadbackAfterAcceptance &&
                pushReadbackAfterDelivery &&
                srAtUs !== null &&
                (ref.utcStartUs === null ||
                  ref.utcEndUs === null ||
                  (srAtUs >= ref.utcStartUs && srAtUs <= ref.utcEndUs)) &&
                (ref.deviceWindowStartUs === null ||
                  ref.deviceWindowEndUs === null ||
                  (srAtUs >= ref.deviceWindowStartUs &&
                    srAtUs <= ref.deviceWindowEndUs));
              if (!srValid) {
                mismatches.push("server_readback");
              } else {
                seenAttachmentReceiptIds.add(normalizedReceiptId);
              }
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

  // Receipt identity spans the bundle. Writes must match the capture.
  // Independent queries may contradict the same driver/platform snapshot.
  for (const ref of referencedFilesToCheck) {
    if (!ref.opsDetail || !ref.opsReadback) continue;
    const issue = checkOpsReadback(
      ref.opsDetail,
      ref.opsReadback.value,
      ref.opsReadback.atUs,
      parseUtcTimestampUs,
      opsLayers,
      (completedAtUs) => {
        // Include retained completion facts in the same-order checks below,
        // alongside direct observations, acceptance, cleanup and readback.
        const observations =
          explicitCompletedAtByPlatform.get(ref.platform) ?? [];
        observations.push({
          scenario: ref.scenario,
          path: ref.fieldPath,
          endUs: ref.utcEndUs,
          completedAtUs,
        });
        explicitCompletedAtByPlatform.set(ref.platform, observations);
      },
    );
    if (issue) {
      pushError(
        issue,
        "background_offline_sos_evidence",
        `${ref.fieldPath}.server_readback.ops_action`,
        "Operations evidence does not corroborate the screen action and receipt.",
      );
    }
  }

  if (scenariosRaw) {
    for (const plat of REQUIRED_PLATFORMS) {
      const platOrderIds = explicitOrderIdsByPlatform.get(plat);
      if (platOrderIds && platOrderIds.size > 1) {
        pushError(
          "INCONSISTENT_PLATFORM_ORDER_ID",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} same-order scenarios reference conflicting orderId values.`,
        );
      }
      const platTaskIds = explicitTaskIdsByPlatform.get(plat);
      if (platTaskIds && platTaskIds.size > 1) {
        pushError(
          "INCONSISTENT_PLATFORM_TASK_ID",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} same-order scenarios reference conflicting taskId values.`,
        );
      }
      const platVehicleIds = explicitVehicleIdsByPlatform.get(plat);
      const platHasNullVehicleId =
        explicitHasNullVehicleIdByPlatform.get(plat) === true;
      if (
        platVehicleIds &&
        (platVehicleIds.size > 1 ||
          (platVehicleIds.size > 0 && platHasNullVehicleId))
      ) {
        pushError(
          "INCONSISTENT_PLATFORM_VEHICLE_ID",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} same-order scenarios reference conflicting or nullified vehicleId values.`,
        );
      }
      const platAssignmentIds = explicitAssignmentIdsByPlatform.get(plat);
      const platHasNullAssignmentId =
        explicitHasNullAssignmentIdByPlatform.get(plat) === true;
      if (
        platAssignmentIds &&
        (platAssignmentIds.size > 1 ||
          (platAssignmentIds.size > 0 && platHasNullAssignmentId))
      ) {
        pushError(
          "INCONSISTENT_PLATFORM_ASSIGNMENT_ID",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} same-order scenarios reference conflicting or nullified assignmentId values.`,
        );
      }
      const platDispatchJobIds = explicitDispatchJobIdsByPlatform.get(plat);
      const platHasNullDispatchJobId =
        explicitHasNullDispatchJobIdByPlatform.get(plat) === true;
      if (
        platDispatchJobIds &&
        (platDispatchJobIds.size > 1 ||
          (platDispatchJobIds.size > 0 && platHasNullDispatchJobId))
      ) {
        pushError(
          "INCONSISTENT_PLATFORM_DISPATCH_JOB_ID",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} same-order scenarios reference conflicting or nullified dispatchJobId values.`,
        );
      }

      const platWindows = scenarioWindowsByPlatform.get(plat);
      let earliestScenarioStartUs: bigint | null = null;
      if (platWindows) {
        for (const win of platWindows.values()) {
          if (
            earliestScenarioStartUs === null ||
            win.startUs < earliestScenarioStartUs
          ) {
            earliestScenarioStartUs = win.startUs;
          }
        }
      }
      if (earliestScenarioStartUs !== null) {
        if (isRecord(vb?.platformObservedAtUtc)) {
          const platObsUs = parseUtcTimestampUs(vb.platformObservedAtUtc[plat]);
          if (platObsUs !== null && platObsUs > earliestScenarioStartUs) {
            pushError(
              "OBSERVED_AT_AFTER_SCENARIO_START",
              "live_candidate_sha",
              `$.versionBinding.platformObservedAtUtc.${plat}`,
              `platformObservedAtUtc.${plat} must precede the first scenario start on ${plat}.`,
            );
          }
        } else if (
          observedAtUs !== null &&
          observedAtUs > earliestScenarioStartUs
        ) {
          pushError(
            "OBSERVED_AT_AFTER_SCENARIO_START",
            "live_candidate_sha",
            "$.versionBinding.observedAtUtc",
            `versionBinding.observedAtUtc must precede ${plat} scenario execution start.`,
          );
        }
      }
      const buildTs = buildTerminalTimestampsByPlatform.get(plat);
      if (buildTs) {
        const devInfo = devicesByPlatform.get(plat);
        for (const checkTs of [buildTs.createdAtUs, buildTs.completedAtUs]) {
          if (
            checkTs !== null &&
            ((devInfo?.windowEndUs != null && checkTs > devInfo.windowEndUs) ||
              (earliestScenarioStartUs !== null &&
                checkTs > earliestScenarioStartUs))
          ) {
            pushError(
              "BUILD_COMPLETED_AFTER_TEST_WINDOW",
              "native_build_candidate",
              `${buildTs.path}.completedAt`,
              `Build ${plat} terminalState timestamp occurs after authorized device window end or scenario execution start.`,
            );
            break;
          }
        }
      }
      const authWin = platWindows?.get("auth_and_keyboard_input");
      const cleanupWin = platWindows?.get("post_test_cleanup");
      const navAcceptedAt = navAcceptedAtByPlatform.get(plat);
      const platStatusObs = taskStatusObsByPlatform.get(plat);
      const platExplicitCompObs = explicitCompletedAtByPlatform.get(plat) ?? [];
      let minCompletedEndUs: bigint | null = null;
      const completedScenariosOnPlat = new Set<LifecycleScenarioName>();
      const distinctCompletedAt = new Set<bigint>();

      for (const compObs of platExplicitCompObs) {
        distinctCompletedAt.add(compObs.completedAtUs);
        const srAt = srObservedAtByPlatformScenario.get(
          `${plat}:${compObs.scenario}`,
        );
        if (
          (compObs.endUs !== null && compObs.completedAtUs > compObs.endUs) ||
          (navAcceptedAt !== undefined &&
            compObs.completedAtUs < navAcceptedAt) ||
          (cleanupWin !== undefined &&
            compObs.completedAtUs > cleanupWin.startUs) ||
          (srAt !== undefined && compObs.completedAtUs > srAt)
        ) {
          pushError(
            "INVALID_TASK_COMPLETED_AT",
            "background_offline_sos_evidence",
            compObs.path,
            `Platform ${plat} scenario ${compObs.scenario} completedAt falls outside scenario readback, acceptance, or cleanup chronology.`,
          );
        }
      }

      if (platStatusObs && platStatusObs.length > 0) {
        for (const obs of platStatusObs) {
          if (obs.status === "completed") {
            completedScenariosOnPlat.add(obs.scenario);
            if (minCompletedEndUs === null || obs.endUs < minCompletedEndUs) {
              minCompletedEndUs = obs.endUs;
            }
          }
          if (obs.completedAtUs !== null) {
            distinctCompletedAt.add(obs.completedAtUs);
            const srAt = srObservedAtByPlatformScenario.get(
              `${plat}:${obs.scenario}`,
            );
            if (
              obs.completedAtUs > obs.endUs ||
              (navAcceptedAt !== undefined &&
                obs.completedAtUs < navAcceptedAt) ||
              (cleanupWin !== undefined &&
                obs.completedAtUs > cleanupWin.startUs) ||
              (srAt !== undefined && obs.completedAtUs > srAt)
            ) {
              pushError(
                "INVALID_TASK_COMPLETED_AT",
                "background_offline_sos_evidence",
                obs.path,
                `Platform ${plat} scenario ${obs.scenario} completedAt falls outside scenario readback, acceptance, or cleanup chronology.`,
              );
            }
          }
        }

        let reportedTransitionError = false;
        for (
          let a = 0;
          a < platStatusObs.length && !reportedTransitionError;
          a += 1
        ) {
          for (
            let b = 0;
            b < platStatusObs.length && !reportedTransitionError;
            b += 1
          ) {
            if (a === b) {
              continue;
            }
            const first = platStatusObs[a]!;
            const second = platStatusObs[b]!;
            const explicitTimeOrdered =
              (first.observedAtUs !== null &&
                second.observedAtUs !== null &&
                (first.observedAtUs < second.observedAtUs ||
                  (first.status === "completed" &&
                    first.observedAtUs <= second.observedAtUs))) ||
              (first.completedAtUs !== null &&
                second.observedAtUs !== null &&
                first.completedAtUs <= second.observedAtUs);
            const crossScenarioOrdered =
              first.scenario !== second.scenario &&
              (first.endUs <= second.startUs ||
                (first.completedAtUs !== null &&
                  first.completedAtUs <= second.startUs) ||
                (first.observedAtUs !== null &&
                  second.observedAtUs === null &&
                  first.observedAtUs <= second.startUs) ||
                (first.observedAtUs === null &&
                  second.observedAtUs !== null &&
                  (first.endUs < second.observedAtUs ||
                    (first.status === "completed" &&
                      first.endUs <= second.observedAtUs))));
            const occursAfter = explicitTimeOrdered || crossScenarioOrdered;
            if (
              occursAfter &&
              DRIVER_TASK_STATUS_ORDER[second.status] <
                DRIVER_TASK_STATUS_ORDER[first.status]
            ) {
              pushError(
                "INVALID_TASK_STATUS_TRANSITION",
                "background_offline_sos_evidence",
                second.path,
                `Platform ${plat} scenario ${second.scenario} reports "${second.status}" after "${first.status}" (${first.scenario}), violating terminal driver task transition rules.`,
              );
              reportedTransitionError = true;
            }
          }
        }
      }
      if (distinctCompletedAt.size > 1) {
        pushError(
          "INCONSISTENT_TASK_COMPLETED_AT",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} same-order scenarios report conflicting completedAt timestamps.`,
        );
      }
      const minExplicitCompletedAtUs =
        distinctCompletedAt.size > 0
          ? Array.from(distinctCompletedAt).reduce((a, b) => (a < b ? a : b))
          : null;
      const completedObsList = (platStatusObs ?? []).filter(
        (obs) => obs.status === "completed",
      );
      const platNullCompleted =
        explicitNullCompletedAtByPlatform.get(plat) ?? [];
      for (const nullComp of platNullCompleted) {
        const invalidNullCompleted =
          nullComp.observedAtUs !== null
            ? (minExplicitCompletedAtUs !== null &&
                nullComp.observedAtUs >= minExplicitCompletedAtUs) ||
              (minExplicitCompletedAtUs === null &&
                completedObsList.some(
                  (c) =>
                    (c.observedAtUs !== null &&
                      nullComp.observedAtUs! >= c.observedAtUs) ||
                    (c.scenario !== nullComp.scenario &&
                      c.endUs !== null &&
                      nullComp.observedAtUs! >= c.endUs),
                ))
            : completedScenariosOnPlat.has(nullComp.scenario) ||
              (minCompletedEndUs !== null &&
                nullComp.endUs !== null &&
                nullComp.endUs >= minCompletedEndUs) ||
              (minExplicitCompletedAtUs !== null &&
                nullComp.startUs !== null &&
                nullComp.startUs >= minExplicitCompletedAtUs);
        if (invalidNullCompleted) {
          pushError(
            "INVALID_TASK_COMPLETED_AT",
            "background_offline_sos_evidence",
            nullComp.path,
            `Platform ${plat} scenario ${nullComp.scenario} reports null completedAt at or after task completion.`,
          );
        }
      }
      const platTripMilestones =
        explicitTripMilestonesByPlatform.get(plat) ?? [];
      const distinctDepartedAt = new Set<bigint>();
      const distinctArrivedPickupAt = new Set<bigint>();
      const distinctStartedAt = new Set<bigint>();
      for (const mObs of platTripMilestones) {
        if (mObs.departedAtUs !== null) {
          distinctDepartedAt.add(mObs.departedAtUs);
        }
        if (mObs.arrivedPickupAtUs !== null) {
          distinctArrivedPickupAt.add(mObs.arrivedPickupAtUs);
        }
        if (mObs.startedAtUs !== null) {
          distinctStartedAt.add(mObs.startedAtUs);
        }
        const srAt = srObservedAtByPlatformScenario.get(
          `${plat}:${mObs.scenario}`,
        );
        for (const mTs of [
          mObs.departedAtUs,
          mObs.arrivedPickupAtUs,
          mObs.startedAtUs,
        ]) {
          if (
            mTs !== null &&
            ((cleanupWin !== undefined && mTs > cleanupWin.startUs) ||
              (srAt !== undefined && mTs > srAt))
          ) {
            pushError(
              "INVALID_TASK_TRIP_TIMELINE",
              "background_offline_sos_evidence",
              mObs.path,
              `Platform ${plat} scenario ${mObs.scenario} trip milestone timestamp exceeds readback or cleanup chronology.`,
            );
          }
        }
      }
      if (
        distinctDepartedAt.size > 1 ||
        distinctArrivedPickupAt.size > 1 ||
        distinctStartedAt.size > 1
      ) {
        pushError(
          "INCONSISTENT_TASK_TRIP_TIMELINE",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} same-order scenarios report conflicting departedAt, arrivedPickupAt, or startedAt timestamps.`,
        );
      }
      const platNullTripMilestones =
        explicitNullTripMilestonesByPlatform.get(plat) ?? [];
      for (const [fieldName, distinctSet, getVal] of [
        [
          "departedAt",
          distinctDepartedAt,
          (m: (typeof platTripMilestones)[number]) => m.departedAtUs,
        ],
        [
          "arrivedPickupAt",
          distinctArrivedPickupAt,
          (m: (typeof platTripMilestones)[number]) => m.arrivedPickupAtUs,
        ],
        [
          "startedAt",
          distinctStartedAt,
          (m: (typeof platTripMilestones)[number]) => m.startedAtUs,
        ],
      ] as const) {
        if (distinctSet.size === 0) {
          continue;
        }
        const minTs = Array.from(distinctSet).reduce((a, b) => (a < b ? a : b));
        const nonNullEntries = platTripMilestones.filter(
          (m) => getVal(m) !== null,
        );
        for (const nullEntry of platNullTripMilestones) {
          if (nullEntry.field !== fieldName) {
            continue;
          }
          const invalidNullMilestone =
            nullEntry.isCompleted ||
            (nullEntry.observedAtUs !== null &&
              nullEntry.observedAtUs >= minTs) ||
            (nullEntry.observedAtUs === null &&
              (nonNullEntries.some((o) => o.scenario === nullEntry.scenario) ||
                (nullEntry.startUs !== null && nullEntry.startUs >= minTs) ||
                nonNullEntries.some(
                  (o) =>
                    o.endUs !== null &&
                    nullEntry.endUs !== null &&
                    nullEntry.endUs >= o.endUs,
                )));
          if (invalidNullMilestone) {
            pushError(
              "INVALID_TASK_TRIP_TIMELINE",
              "background_offline_sos_evidence",
              nullEntry.path,
              `Platform ${plat} scenario ${nullEntry.scenario} reports null ${fieldName} at or after milestone progression.`,
            );
          }
        }
      }
      const allAcceptedForTimeline: bigint[] = [
        ...(navAcceptedAt !== undefined ? [navAcceptedAt] : []),
        ...(explicitAcceptedAtByPlatform
          .get(plat)
          ?.map((a) => a.acceptedAtUs) ?? []),
      ];
      const stageSets: Array<readonly bigint[]> = [
        allAcceptedForTimeline,
        Array.from(distinctDepartedAt),
        Array.from(distinctArrivedPickupAt),
        Array.from(distinctStartedAt),
        Array.from(distinctCompletedAt),
      ];
      let reportedTripTimelineOrderError = false;
      for (
        let s1 = 0;
        s1 < stageSets.length && !reportedTripTimelineOrderError;
        s1 += 1
      ) {
        for (
          let s2 = s1 + 1;
          s2 < stageSets.length && !reportedTripTimelineOrderError;
          s2 += 1
        ) {
          if (s1 === 0 && s2 === 4) {
            continue;
          }
          for (const earlier of stageSets[s1]!) {
            for (const later of stageSets[s2]!) {
              if (earlier > later) {
                pushError(
                  "INVALID_TASK_TRIP_TIMELINE",
                  "background_offline_sos_evidence",
                  "$.scenarios",
                  `Platform ${plat} same-order trip chronology violates acceptedAt <= departedAt <= arrivedPickupAt <= startedAt <= completedAt.`,
                );
                reportedTripTimelineOrderError = true;
                break;
              }
            }
            if (reportedTripTimelineOrderError) {
              break;
            }
          }
        }
      }
      const platUpdatedObs = explicitUpdatedAtByPlatform.get(plat) ?? [];
      for (const updObs of platUpdatedObs) {
        if (
          (navAcceptedAt !== undefined && updObs.updatedAtUs < navAcceptedAt) ||
          (updObs.isCompletedLocal &&
            Array.from(distinctCompletedAt).some(
              (compUs) => updObs.updatedAtUs < compUs,
            ))
        ) {
          pushError(
            "INVALID_TASK_UPDATED_AT",
            "background_offline_sos_evidence",
            updObs.path,
            `Platform ${plat} scenario ${updObs.scenario} updatedAt precedes task acceptance or completion.`,
          );
        }
      }

      const platProofObs = proofObsByPlatform.get(plat);
      if (platProofObs && platProofObs.length > 0) {
        let platPhotoRefs = proofPhotoRefsByPlatform.get(plat);
        if (!platPhotoRefs) {
          platPhotoRefs = new Set<string>();
          proofPhotoRefsByPlatform.set(plat, platPhotoRefs);
        }
        let platPhotoHashes = proofPhotoHashesByPlatform.get(plat);
        if (!platPhotoHashes) {
          platPhotoHashes = new Set<string>();
          proofPhotoHashesByPlatform.set(plat, platPhotoHashes);
        }
        let platSignatureIds = proofSignatureIdsByPlatform.get(plat);
        if (!platSignatureIds) {
          platSignatureIds = new Set<string>();
          proofSignatureIdsByPlatform.set(plat, platSignatureIds);
        }
        let platExpenseAttachmentIds =
          proofExpenseAttachmentIdsByPlatform.get(plat);
        if (!platExpenseAttachmentIds) {
          platExpenseAttachmentIds = new Set<string>();
          proofExpenseAttachmentIdsByPlatform.set(
            plat,
            platExpenseAttachmentIds,
          );
        }
        for (const pObs of platProofObs) {
          for (const pr of pObs.photoRefs) {
            platPhotoRefs.add(pr);
          }
          for (const ph of pObs.photoHashes) {
            platPhotoHashes.add(ph);
          }
          for (const sig of pObs.signatureIds) {
            platSignatureIds.add(sig);
          }
          for (const expAtt of pObs.expenseAttachmentIds) {
            platExpenseAttachmentIds.add(expAtt);
          }
        }
        let reportedProofMismatch = false;
        for (
          let a = 0;
          a < platProofObs.length && !reportedProofMismatch;
          a += 1
        ) {
          for (
            let b = a + 1;
            b < platProofObs.length && !reportedProofMismatch;
            b += 1
          ) {
            const first = platProofObs[a]!;
            const second = platProofObs[b]!;
            if (proofArtifactsConflict(first, second)) {
              pushError(
                "SAME_ORDER_PROOF_PHOTO_MISMATCH",
                "background_offline_sos_evidence",
                second.path,
                `Platform ${plat} scenario ${second.scenario} proof artifacts conflict with ${first.scenario}.`,
              );
              reportedProofMismatch = true;
            }
          }
        }
      }

      const platNullProofs = explicitNullProofByPlatform.get(plat) ?? [];
      if (platNullProofs.length > 0) {
        const concreteProofObs = (platProofObs ?? []).filter(
          (p) =>
            p.photoRefs.size > 0 ||
            p.photoHashes.size > 0 ||
            p.signatureIds.size > 0 ||
            p.hasProofObject,
        );
        for (const nullProof of platNullProofs) {
          const invalidNullProof =
            nullProof.kind === "empty_or_invalid" ||
            nullProof.scenario === "proof_photo_capture_and_readback" ||
            nullProof.isCompletedLocal ||
            (nullProof.observedAtUs !== null
              ? (minExplicitCompletedAtUs !== null &&
                  nullProof.observedAtUs >= minExplicitCompletedAtUs) ||
                (minExplicitCompletedAtUs === null &&
                  completedObsList.some(
                    (c) =>
                      (c.observedAtUs !== null &&
                        nullProof.observedAtUs! >= c.observedAtUs) ||
                      (c.scenario !== nullProof.scenario &&
                        c.endUs !== null &&
                        nullProof.observedAtUs! >= c.endUs),
                  )) ||
                concreteProofObs.some(
                  (p) =>
                    (p.observedAtUs !== null &&
                      nullProof.observedAtUs! >= p.observedAtUs) ||
                    (p.scenario !== nullProof.scenario &&
                      p.endUs !== null &&
                      nullProof.observedAtUs! >= p.endUs),
                )
              : completedScenariosOnPlat.has(nullProof.scenario) ||
                (minCompletedEndUs !== null &&
                  nullProof.endUs !== null &&
                  nullProof.endUs >= minCompletedEndUs) ||
                (minExplicitCompletedAtUs !== null &&
                  nullProof.startUs !== null &&
                  nullProof.startUs >= minExplicitCompletedAtUs));
          if (invalidNullProof) {
            pushError(
              "SAME_ORDER_PROOF_PHOTO_MISMATCH",
              "background_offline_sos_evidence",
              nullProof.path,
              `Platform ${plat} scenario ${nullProof.scenario} omits or nullifies proof.`,
            );
          }
        }
      }

      const platAcceptedObs = explicitAcceptedAtByPlatform.get(plat) ?? [];
      if (platAcceptedObs.length > 0 || navAcceptedAt !== undefined) {
        const distinctAcceptedAt = new Set<bigint>();
        if (navAcceptedAt !== undefined) {
          distinctAcceptedAt.add(navAcceptedAt);
        }
        for (const acc of platAcceptedObs) {
          distinctAcceptedAt.add(acc.acceptedAtUs);
        }
        if (distinctAcceptedAt.size > 1) {
          pushError(
            "INCONSISTENT_TASK_ACCEPTED_AT",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Platform ${plat} same-order scenarios report conflicting acceptedAt timestamps.`,
          );
        }
        for (const acc of platAcceptedObs) {
          let badAccepted = false;
          for (const compUs of distinctCompletedAt) {
            if (acc.acceptedAtUs > compUs) {
              badAccepted = true;
              break;
            }
          }
          if (
            cleanupWin !== undefined &&
            acc.acceptedAtUs > cleanupWin.startUs
          ) {
            badAccepted = true;
          }
          if (badAccepted) {
            pushError(
              "INVALID_TASK_ACCEPTED_AT",
              "background_offline_sos_evidence",
              acc.path,
              `Platform ${plat} scenario ${acc.scenario} acceptedAt occurs after completion or cleanup.`,
            );
          }
        }
      }

      const authBind = authBindingsByPlatform.get(plat);
      const cleanupBind = cleanupBindingsByPlatform.get(plat);
      for (const ref of referencedFilesToCheck) {
        if (ref.platform !== plat || !ref.opsDetail) continue;
        const { instruction, screen } = ref.opsDetail;
        const shown = parseUtcTimestampUs(instruction.observedAt);
        if (shown === null) continue;
        if (authBind?.issuedAtUs != null && shown < authBind.issuedAtUs) {
          pushError(
            "INVALID_OPS_TIMELINE",
            "background_offline_sos_evidence",
            ref.fieldPath,
            "Operations instruction was displayed before the driver session was issued.",
          );
        }
        if (instruction.value.kind === "proof_required") {
          // Only proof_pending can yield this instruction. A task already
          // completed when shown, or before submission, cannot support it.
          const submitted = parseUtcTimestampUs(screen.submittedAt);
          const displayed = parseUtcTimestampUs(screen.displayedAt);
          const tooEarly = (at: bigint) =>
            at <= shown || (submitted !== null && at < submitted);
          if (
            (minExplicitCompletedAtUs !== null &&
              (tooEarly(minExplicitCompletedAtUs) ||
                (displayed !== null &&
                  minExplicitCompletedAtUs > displayed))) ||
            completedObsList.some((obs) =>
              tooEarly(obs.observedAtUs ?? obs.endUs),
            )
          ) {
            pushError(
              "INVALID_TASK_STATUS_TRANSITION",
              "background_offline_sos_evidence",
              ref.fieldPath,
              "Task completion contradicts the proof instruction, submission or completed banner.",
            );
          }
        }
      }
      const cleanupSources = cleanupSourcesByPlatform.get(plat) ?? [];
      const normalizedAuthDriverIds = authBind
        ? Array.from(
            new Set(
              Array.from(authBind.driverIds).map(normalizeDriverIdentity),
            ),
          )
        : [];
      if (authBind) {
        if (
          authBind.bindingIds.size > 1 ||
          authBind.deviceIds.size > 1 ||
          normalizedAuthDriverIds.length > 1
        ) {
          pushError(
            "INCONSISTENT_AUTH_BINDING",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Platform ${plat} auth_and_keyboard_input reports conflicting device binding identifiers.`,
          );
        }
      }
      const platScenarioDrivers = scenarioDriverIdsByPlatform.get(plat) ?? [];
      if (platScenarioDrivers.length > 0) {
        const distinctNormScenarioDrivers = new Set(
          platScenarioDrivers.map((d) => d.normalizedDriverId),
        );
        if (distinctNormScenarioDrivers.size > 1) {
          pushError(
            "INCONSISTENT_PLATFORM_DRIVER_ID",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Platform ${plat} lifecycle scenarios reference conflicting driverId values.`,
          );
        }
        const expectedAuthDriverId =
          normalizedAuthDriverIds.length === 1
            ? Array.from(authBind!.driverIds)[0]!
            : null;
        if (expectedAuthDriverId !== null) {
          for (const drvEntry of platScenarioDrivers) {
            if (
              !isDriverIdentityMatching(drvEntry.driverId, expectedAuthDriverId)
            ) {
              pushError(
                "PLATFORM_DRIVER_ID_MISMATCH",
                "background_offline_sos_evidence",
                drvEntry.path,
                `Platform ${plat} scenario ${drvEntry.scenario} driverId does not match auth_and_keyboard_input.`,
              );
            }
          }
        }
      }
      const platSosAcks = sosAckObsByPlatform.get(plat) ?? [];
      if (platSosAcks.length > 0) {
        const distinctAckActors = new Set<string>();
        const distinctAckTimestamps = new Set<bigint>();
        for (const ackObs of platSosAcks) {
          for (const actor of ackObs.ackByRefs) {
            distinctAckActors.add(actor);
          }
          for (const ts of ackObs.ackAtUsList) {
            distinctAckTimestamps.add(ts);
          }
        }
        if (distinctAckActors.size > 1 || distinctAckTimestamps.size > 1) {
          pushError(
            "SOS_DUTY_ACK_CONFLICT",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Platform ${plat} offline_sos_recovery_and_settlement reports conflicting duty acknowledgement actor or timestamp across observations/attachments.`,
          );
        }
      }
      const platPushDelivered = pushDeliveredAtObsByPlatform.get(plat) ?? [];
      if (platPushDelivered.length > 0) {
        const distinctPushDeliveredUs = new Set(
          platPushDelivered.map((obs) => obs.deliveredAtUs),
        );
        if (distinctPushDeliveredUs.size > 1) {
          pushError(
            "PUSH_DELIVERY_TIMESTAMP_CONFLICT",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Platform ${plat} push_notification_delivery reports conflicting deliveredAt timestamps across observations/attachments.`,
          );
        }
        const srPushAtUs = srObservedAtByPlatformScenario.get(
          `${plat}:push_notification_delivery`,
        );
        if (
          srPushAtUs !== undefined &&
          platPushDelivered.some((obs) => obs.deliveredAtUs > srPushAtUs)
        ) {
          pushError(
            "PUSH_READBACK_BEFORE_DELIVERY",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Platform ${plat} push_notification_delivery server_readback.observed_at_utc precedes deliveredAt.`,
          );
        }
      }
      const platPushReceived = pushReceivedAtObsByPlatform.get(plat) ?? [];
      if (platPushReceived.length > 0) {
        const distinctPushReceivedUs = new Set(
          platPushReceived.map((obs) => obs.receivedAtUs),
        );
        if (distinctPushReceivedUs.size > 1) {
          pushError(
            "PUSH_RECEIPT_TIMESTAMP_CONFLICT",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Platform ${plat} push_notification_delivery reports conflicting receivedAt timestamps across observations/attachments.`,
          );
        }
        const srPushAtUs = srObservedAtByPlatformScenario.get(
          `${plat}:push_notification_delivery`,
        );
        if (
          srPushAtUs !== undefined &&
          platPushReceived.some((obs) => obs.receivedAtUs > srPushAtUs)
        ) {
          pushError(
            "PUSH_READBACK_BEFORE_RECEIPT",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Platform ${plat} push_notification_delivery server_readback.observed_at_utc precedes receivedAt.`,
          );
        }
      }
      const platSosEvents = sosEventObsByPlatform.get(plat) ?? [];
      if (platSosEvents.length > 0) {
        const distinctClientEventIds = new Set<string>();
        const distinctOrigTrigUs = new Set<bigint>();
        const distinctSrvRecvUs = new Set<bigint>();
        const distinctIncidentIds = new Set<string>();
        const distinctEventNos = new Set<string>();
        const distinctFleetConfirmedUs = new Set<bigint>();
        const distinctOrderIds = new Set<string>();
        let hasNullOrderId = false;
        const distinctTaskIds = new Set<string>();
        let hasNullTaskId = false;
        const distinctVehicleIds = new Set<string>();
        let hasNullVehicleId = false;
        const factByTimelineId = new Map<string, string>();
        const uploadTimelineIdsByAttachmentId = new Map<string, Set<string>>();
        const timelineIdByEventStage = new Map<string, string>();
        const fallbackSosEventKey =
          platSosEvents
            .flatMap((e) => e.timelineFacts)
            .find((f) => f.normalizedSosEventId !== null)
            ?.normalizedSosEventId ?? "";
        let hasTimelineReplayConflict = false;
        for (const evObs of platSosEvents) {
          for (const cid of evObs.clientEventIds) {
            distinctClientEventIds.add(cid);
          }
          for (const ts of evObs.origTrigUsList) {
            distinctOrigTrigUs.add(ts);
          }
          for (const ts of evObs.srvRecvUsList) {
            distinctSrvRecvUs.add(ts);
          }
          for (const incId of evObs.incidentIds) {
            distinctIncidentIds.add(incId);
          }
          for (const evNo of evObs.eventNos) {
            distinctEventNos.add(evNo);
          }
          for (const fcTs of evObs.fleetReportConfirmedUsList) {
            distinctFleetConfirmedUs.add(fcTs);
          }
          for (const oid of evObs.orderIds) {
            distinctOrderIds.add(oid);
          }
          if (evObs.hasNullOrderId) {
            hasNullOrderId = true;
          }
          for (const tid of evObs.taskIds) {
            distinctTaskIds.add(tid);
          }
          if (evObs.hasNullTaskId) {
            hasNullTaskId = true;
          }
          for (const vid of evObs.vehicleIds) {
            distinctVehicleIds.add(vid);
          }
          if (evObs.hasNullVehicleId) {
            hasNullVehicleId = true;
          }
          for (const fact of evObs.timelineFacts) {
            const existingFingerprint = factByTimelineId.get(
              fact.normalizedTimelineId,
            );
            if (existingFingerprint === undefined) {
              factByTimelineId.set(
                fact.normalizedTimelineId,
                fact.factFingerprint,
              );
            } else if (existingFingerprint !== fact.factFingerprint) {
              hasTimelineReplayConflict = true;
            }
            if (SOS_UNIQUE_SINGLETON_TIMELINE_EVENT_SET.has(fact.eventType)) {
              const stageKey = `${fact.normalizedSosEventId ?? fallbackSosEventKey}:${fact.eventType}`;
              const existingStageTimelineId =
                timelineIdByEventStage.get(stageKey);
              if (existingStageTimelineId === undefined) {
                timelineIdByEventStage.set(stageKey, fact.normalizedTimelineId);
              } else if (
                existingStageTimelineId !== fact.normalizedTimelineId
              ) {
                hasTimelineReplayConflict = true;
              }
            }
            if (fact.attachmentUploadId !== null) {
              let uploadTlSet = uploadTimelineIdsByAttachmentId.get(
                fact.attachmentUploadId,
              );
              if (!uploadTlSet) {
                uploadTlSet = new Set<string>();
                uploadTimelineIdsByAttachmentId.set(
                  fact.attachmentUploadId,
                  uploadTlSet,
                );
              }
              uploadTlSet.add(fact.normalizedTimelineId);
              if (uploadTlSet.size > 1) {
                hasTimelineReplayConflict = true;
              }
            }
          }
        }
        const timelineSosObs = platSosEvents.filter((e) => e.hasTimelineArray);
        if (timelineSosObs.length > 1) {
          const allEventAttKeys = new Set<string>();
          const scansByObsAndAttKey = new Map<
            (typeof timelineSosObs)[number],
            Map<string, SosTimelineImmutableFact[]>
          >();
          const mentionedAttKeysByObs = new Map<
            (typeof timelineSosObs)[number],
            Set<string>
          >();
          const uploadedAttKeysByObs = new Map<
            (typeof timelineSosObs)[number],
            Set<string>
          >();
          const isFullTimelineByObs = new Map<
            (typeof timelineSosObs)[number],
            boolean
          >();
          const alertSingletonsByObs = new Map<
            (typeof timelineSosObs)[number],
            Map<string, SosTimelineImmutableFact>
          >();
          for (const obs of timelineSosObs) {
            const perAtt = new Map<string, SosTimelineImmutableFact[]>();
            const mentionedAttKeys = new Set<string>();
            const uploadedAttKeys = new Set<string>();
            const alertSingletons = new Map<string, SosTimelineImmutableFact>();
            let hasIncidentCreated = false;
            for (const fact of obs.timelineFacts) {
              if (fact.eventType === "incident_created") {
                hasIncidentCreated = true;
              }
              if (
                fact.eventType === "ops_alert_rendered" ||
                fact.eventType === "duty_alert_dispatched"
              ) {
                const evKey =
                  fact.normalizedSosEventId ??
                  obs.primarySosEventId ??
                  fallbackSosEventKey;
                alertSingletons.set(`${evKey}:${fact.eventType}`, fact);
              }
              if (
                fact.attachmentId === null ||
                (fact.eventType !== "attachment_uploaded" &&
                  fact.eventType !== "attachment_scan_updated")
              ) {
                continue;
              }
              const evKey =
                fact.normalizedSosEventId ??
                obs.primarySosEventId ??
                fallbackSosEventKey;
              const eventAttKey = `${evKey}:${fact.attachmentId}`;
              mentionedAttKeys.add(eventAttKey);
              if (fact.eventType === "attachment_uploaded") {
                uploadedAttKeys.add(eventAttKey);
                continue;
              }
              allEventAttKeys.add(eventAttKey);
              let arr = perAtt.get(eventAttKey);
              if (!arr) {
                arr = [];
                perAtt.set(eventAttKey, arr);
              }
              arr.push(fact);
            }
            for (const arr of perAtt.values()) {
              arr.sort((a, b) => {
                const aOcc = a.occurredAtUs ?? 0n;
                const bOcc = b.occurredAtUs ?? 0n;
                if (aOcc !== bOcc) {
                  return aOcc < bOcc ? -1 : 1;
                }
                const aRec = a.recordedAtUs ?? 0n;
                const bRec = b.recordedAtUs ?? 0n;
                if (aRec !== bRec) {
                  return aRec < bRec ? -1 : 1;
                }
                return a.orderIndex - b.orderIndex;
              });
            }
            scansByObsAndAttKey.set(obs, perAtt);
            mentionedAttKeysByObs.set(obs, mentionedAttKeys);
            uploadedAttKeysByObs.set(obs, uploadedAttKeys);
            isFullTimelineByObs.set(obs, hasIncidentCreated);
            alertSingletonsByObs.set(obs, alertSingletons);
          }
          const fullTimelineObs = timelineSosObs.filter(
            (obs) => isFullTimelineByObs.get(obs) === true,
          );
          if (fullTimelineObs.length > 1) {
            for (const obsA of fullTimelineObs) {
              const mentionedA = mentionedAttKeysByObs.get(obsA)!;
              const uploadedA = uploadedAttKeysByObs.get(obsA)!;
              const alertsA = alertSingletonsByObs.get(obsA)!;
              const evPrefixA = `${obsA.primarySosEventId ?? fallbackSosEventKey}:`;
              for (const obsB of fullTimelineObs) {
                if (obsA === obsB) {
                  continue;
                }
                const mentionedB = mentionedAttKeysByObs.get(obsB)!;
                const uploadedB = uploadedAttKeysByObs.get(obsB)!;
                const alertsB = alertSingletonsByObs.get(obsB)!;
                const evPrefixB = `${obsB.primarySosEventId ?? fallbackSosEventKey}:`;
                let missingFromB = false;
                for (const key of mentionedA) {
                  if (key.startsWith(evPrefixB) && !mentionedB.has(key)) {
                    missingFromB = true;
                    break;
                  }
                }
                if (!missingFromB) {
                  for (const key of uploadedA) {
                    if (key.startsWith(evPrefixB) && !uploadedB.has(key)) {
                      missingFromB = true;
                      break;
                    }
                  }
                }
                if (missingFromB) {
                  let missingFromA = false;
                  for (const key of mentionedB) {
                    if (key.startsWith(evPrefixA) && !mentionedA.has(key)) {
                      missingFromA = true;
                      break;
                    }
                  }
                  const bAtOrAfterA =
                    obsA.readbackTsUs !== null &&
                    obsB.readbackTsUs !== null &&
                    obsB.readbackTsUs >= obsA.readbackTsUs;
                  if (bAtOrAfterA || missingFromA) {
                    hasTimelineReplayConflict = true;
                    break;
                  }
                }
                if (evPrefixA === evPrefixB) {
                  for (const [alertKey, factA] of alertsA.entries()) {
                    if (!alertsB.has(alertKey)) {
                      const bAtOrAfterA =
                        obsA.readbackTsUs !== null &&
                        obsB.readbackTsUs !== null &&
                        obsB.readbackTsUs >= obsA.readbackTsUs;
                      const bAfterMissingRec =
                        factA.recordedAtUs !== null &&
                        ((obsB.readbackTsUs !== null &&
                          obsB.readbackTsUs > factA.recordedAtUs) ||
                          (obsB.maxTimelineRecUs !== null &&
                            obsB.maxTimelineRecUs > factA.recordedAtUs));
                      if (bAtOrAfterA || bAfterMissingRec) {
                        hasTimelineReplayConflict = true;
                        break;
                      }
                    }
                  }
                  if (hasTimelineReplayConflict) {
                    break;
                  }
                }
              }
              if (hasTimelineReplayConflict) {
                break;
              }
            }
          }
          if (!hasTimelineReplayConflict) {
            for (const eventAttKey of allEventAttKeys) {
              const seqEntries: Array<{
                obs: (typeof timelineSosObs)[number];
                scans: SosTimelineImmutableFact[];
              }> = [];
              for (const obs of timelineSosObs) {
                const mentioned = mentionedAttKeysByObs.get(obs)!;
                if (!mentioned.has(eventAttKey)) {
                  continue;
                }
                const perAtt = scansByObsAndAttKey.get(obs)!;
                const scans = perAtt.get(eventAttKey) ?? [];
                seqEntries.push({ obs, scans });
              }
              if (seqEntries.length < 2) {
                continue;
              }
              seqEntries.sort((a, b) => b.scans.length - a.scans.length);
              const longest = seqEntries[0]!;
              for (let i = 1; i < seqEntries.length; i += 1) {
                const other = seqEntries[i]!;
                for (let k = 0; k < other.scans.length; k += 1) {
                  const aFact = other.scans[k]!;
                  const bFact = longest.scans[k]!;
                  if (
                    aFact.normalizedTimelineId !== bFact.normalizedTimelineId ||
                    aFact.factFingerprint !== bFact.factFingerprint
                  ) {
                    hasTimelineReplayConflict = true;
                    break;
                  }
                }
                if (hasTimelineReplayConflict) {
                  break;
                }
              }
              if (hasTimelineReplayConflict) {
                break;
              }
              for (let aIdx = 0; aIdx < seqEntries.length; aIdx += 1) {
                const obsA = seqEntries[aIdx]!;
                for (let bIdx = 0; bIdx < seqEntries.length; bIdx += 1) {
                  if (aIdx === bIdx) {
                    continue;
                  }
                  const obsB = seqEntries[bIdx]!;
                  if (obsB.scans.length >= obsA.scans.length) {
                    continue;
                  }
                  const nextMissing = obsA.scans[obsB.scans.length]!;
                  const bAtOrAfterA =
                    obsA.obs.readbackTsUs !== null &&
                    obsB.obs.readbackTsUs !== null &&
                    obsB.obs.readbackTsUs >= obsA.obs.readbackTsUs;
                  const bTimelineAtOrAfterMissingRec =
                    obsB.obs.maxTimelineRecUs !== null &&
                    nextMissing.recordedAtUs !== null &&
                    obsB.obs.maxTimelineRecUs >= nextMissing.recordedAtUs;
                  const bWithScansAtOrAfterMissing =
                    obsB.scans.length > 0 &&
                    obsB.obs.readbackTsUs !== null &&
                    nextMissing.recordedAtUs !== null &&
                    obsB.obs.readbackTsUs >= nextMissing.recordedAtUs;
                  if (
                    bAtOrAfterA ||
                    bTimelineAtOrAfterMissingRec ||
                    bWithScansAtOrAfterMissing
                  ) {
                    hasTimelineReplayConflict = true;
                    break;
                  }
                }
                if (hasTimelineReplayConflict) {
                  break;
                }
              }
              if (hasTimelineReplayConflict) {
                break;
              }
            }
          }
        }
        if (hasTimelineReplayConflict) {
          pushError(
            "SOS_TIMELINE_REPLAY_CONFLICT",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Platform ${plat} offline_sos_recovery_and_settlement reports conflicting SOS timeline facts or duplicate attachment upload entries across observations/readbacks.`,
          );
        }
        if (
          distinctClientEventIds.size > 1 ||
          distinctOrigTrigUs.size > 1 ||
          distinctSrvRecvUs.size > 1 ||
          distinctIncidentIds.size > 1 ||
          distinctEventNos.size > 1 ||
          distinctFleetConfirmedUs.size > 1 ||
          distinctOrderIds.size > 1 ||
          (distinctOrderIds.size > 0 && hasNullOrderId) ||
          distinctTaskIds.size > 1 ||
          (distinctTaskIds.size > 0 && hasNullTaskId) ||
          distinctVehicleIds.size > 1 ||
          (distinctVehicleIds.size > 0 && hasNullVehicleId)
        ) {
          pushError(
            "SOS_EVENT_CORRELATION_CONFLICT",
            "background_offline_sos_evidence",
            "$.scenarios",
            `Platform ${plat} offline_sos_recovery_and_settlement reports conflicting clientEventId, incidentId, eventNo, orderId, taskId, vehicleId, originalTriggeredAt, serverReceivedAt, or fleetReportConfirmedAt across observations/attachments.`,
          );
        }
        const otherPlatForSos: NativePlatform =
          plat === "ANDROID" ? "IOS" : "ANDROID";
        const otherRefsForSos = new Set<string>([
          ...Array.from(
            allRefsByPlatform.get(otherPlatForSos) ?? [],
            normalizeUuidRefForComparison,
          ),
          ...Array.from(
            explicitOrderIdsByPlatform.get(otherPlatForSos) ?? [],
            normalizeUuidRefForComparison,
          ),
          ...Array.from(
            explicitTaskIdsByPlatform.get(otherPlatForSos) ?? [],
            normalizeUuidRefForComparison,
          ),
        ]);
        for (const oid of distinctOrderIds) {
          if (otherRefsForSos.has(normalizeUuidRefForComparison(oid))) {
            pushError(
              "CROSS_PLATFORM_READBACK_MISMATCH",
              "background_offline_sos_evidence",
              "$.scenarios",
              `Platform ${plat} offline_sos_recovery_and_settlement references ${otherPlatForSos} orderId "${oid}".`,
            );
          }
        }
        for (const tid of distinctTaskIds) {
          if (otherRefsForSos.has(normalizeUuidRefForComparison(tid))) {
            pushError(
              "CROSS_PLATFORM_READBACK_MISMATCH",
              "background_offline_sos_evidence",
              "$.scenarios",
              `Platform ${plat} offline_sos_recovery_and_settlement references ${otherPlatForSos} taskId "${tid}".`,
            );
          }
        }
      }
      if (authBind && (cleanupSources.length > 0 || cleanupBind)) {
        const expectedBindingId =
          authBind.bindingIds.size === 1
            ? Array.from(authBind.bindingIds)[0]!
            : null;
        const expectedDeviceId =
          authBind.deviceIds.size === 1
            ? Array.from(authBind.deviceIds)[0]!
            : null;
        const expectedDriverId =
          normalizedAuthDriverIds.length === 1
            ? Array.from(authBind.driverIds)[0]!
            : null;
        let reportedCleanupMismatch = false;
        let reportedCleanupChronology = false;

        for (const src of cleanupSources) {
          if (
            expectedDriverId !== null &&
            src.outerDriverId !== null &&
            !isDriverIdentityMatching(src.outerDriverId, expectedDriverId)
          ) {
            if (!reportedCleanupMismatch) {
              pushError(
                "CLEANUP_BINDING_MISMATCH",
                "background_offline_sos_evidence",
                src.path,
                `Platform ${plat} post_test_cleanup driverId does not match auth_and_keyboard_input.`,
              );
              reportedCleanupMismatch = true;
            }
            continue;
          }
          if (src.isMultiBindingList) {
            const listBindingIds = new Set<string>();
            let hasDuplicateBindingId = false;
            for (const rec of src.records) {
              if (rec.bindingId !== null) {
                if (listBindingIds.has(rec.bindingId)) {
                  hasDuplicateBindingId = true;
                  break;
                }
                listBindingIds.add(rec.bindingId);
              }
            }
            const conflictingActive = src.records.some(
              (rec) =>
                rec.isExplicitlyActive &&
                ((expectedBindingId !== null &&
                  rec.bindingId === expectedBindingId) ||
                  (expectedDeviceId !== null &&
                    rec.deviceId === expectedDeviceId)),
            );
            const conflictingBindingIdentity = src.records.some(
              (rec) =>
                expectedBindingId !== null &&
                rec.bindingId === expectedBindingId &&
                ((expectedDeviceId !== null &&
                  rec.deviceId !== null &&
                  rec.deviceId !== expectedDeviceId) ||
                  (expectedDriverId !== null &&
                    rec.driverId !== null &&
                    !isDriverIdentityMatching(rec.driverId, expectedDriverId))),
            );
            const matchedRecords = src.records.filter(
              (rec) =>
                (expectedBindingId === null ||
                  rec.bindingId === expectedBindingId) &&
                (expectedDeviceId === null ||
                  rec.deviceId === expectedDeviceId) &&
                (expectedDriverId === null ||
                  rec.driverId === null ||
                  isDriverIdentityMatching(rec.driverId, expectedDriverId)) &&
                rec.isExplicitlyRevoked &&
                !rec.isExplicitlyActive &&
                rec.inCleanupWindow,
            );
            if (
              hasDuplicateBindingId ||
              conflictingActive ||
              conflictingBindingIdentity ||
              matchedRecords.length === 0 ||
              (expectedBindingId !== null && matchedRecords.length !== 1)
            ) {
              if (!reportedCleanupMismatch) {
                pushError(
                  "CLEANUP_BINDING_MISMATCH",
                  "background_offline_sos_evidence",
                  src.path,
                  `Platform ${plat} post_test_cleanup binding list has missing, duplicate, or conflicting revoked record for auth_and_keyboard_input.`,
                );
                reportedCleanupMismatch = true;
              }
            } else if (
              matchedRecords.some(
                (rec) =>
                  (authBind.issuedAtUs !== null &&
                    rec.revokedAtUs !== null &&
                    rec.revokedAtUs < authBind.issuedAtUs) ||
                  (authBind.issuedAtUs !== null &&
                    rec.issuedAtUs !== null &&
                    rec.issuedAtUs > authBind.issuedAtUs) ||
                  (authWin !== undefined &&
                    expectedBindingId !== null &&
                    rec.bindingId === expectedBindingId &&
                    rec.issuedAtUs !== null &&
                    rec.issuedAtUs > authWin.endUs),
              ) &&
              !reportedCleanupChronology
            ) {
              pushError(
                "CLEANUP_BINDING_CHRONOLOGY_INVALID",
                "background_offline_sos_evidence",
                src.path,
                `Platform ${plat} post_test_cleanup binding issuedAt/revokedAt chronology conflicts with auth_and_keyboard_input.`,
              );
              reportedCleanupChronology = true;
            }
          } else {
            const singleRec = src.records[0];
            if (singleRec) {
              const singleMismatch =
                (expectedBindingId !== null &&
                  singleRec.bindingId !== null &&
                  singleRec.bindingId !== expectedBindingId) ||
                (expectedDeviceId !== null &&
                  singleRec.deviceId !== null &&
                  singleRec.deviceId !== expectedDeviceId) ||
                (expectedDriverId !== null &&
                  singleRec.driverId !== null &&
                  !isDriverIdentityMatching(
                    singleRec.driverId,
                    expectedDriverId,
                  ));
              if (singleMismatch && !reportedCleanupMismatch) {
                pushError(
                  "CLEANUP_BINDING_MISMATCH",
                  "background_offline_sos_evidence",
                  src.path,
                  `Platform ${plat} post_test_cleanup binding/device/driver identifiers do not match auth_and_keyboard_input.`,
                );
                reportedCleanupMismatch = true;
              } else if (
                ((authBind.issuedAtUs !== null &&
                  singleRec.revokedAtUs !== null &&
                  singleRec.revokedAtUs < authBind.issuedAtUs) ||
                  (authBind.issuedAtUs !== null &&
                    singleRec.issuedAtUs !== null &&
                    singleRec.issuedAtUs > authBind.issuedAtUs) ||
                  (authWin !== undefined &&
                    singleRec.issuedAtUs !== null &&
                    singleRec.issuedAtUs > authWin.endUs)) &&
                !reportedCleanupChronology
              ) {
                pushError(
                  "CLEANUP_BINDING_CHRONOLOGY_INVALID",
                  "background_offline_sos_evidence",
                  src.path,
                  `Platform ${plat} post_test_cleanup binding issuedAt/revokedAt chronology conflicts with auth_and_keyboard_input.`,
                );
                reportedCleanupChronology = true;
              }
            }
          }
        }
        if (cleanupBind && cleanupSources.length === 0) {
          const bindingIdMismatch =
            authBind.bindingIds.size > 0 &&
            cleanupBind.bindingIds.size > 0 &&
            !setsHaveSameValues(authBind.bindingIds, cleanupBind.bindingIds);
          const deviceIdMismatch =
            authBind.deviceIds.size > 0 &&
            cleanupBind.deviceIds.size > 0 &&
            !setsHaveSameValues(authBind.deviceIds, cleanupBind.deviceIds);
          const normCleanDriverIds = new Set(
            Array.from(cleanupBind.driverIds).map(normalizeDriverIdentity),
          );
          const driverIdMismatch =
            normalizedAuthDriverIds.length > 0 &&
            normCleanDriverIds.size > 0 &&
            !setsHaveSameValues(
              new Set(normalizedAuthDriverIds),
              normCleanDriverIds,
            );
          if (
            (bindingIdMismatch || deviceIdMismatch || driverIdMismatch) &&
            !reportedCleanupMismatch
          ) {
            pushError(
              "CLEANUP_BINDING_MISMATCH",
              "background_offline_sos_evidence",
              "$.scenarios",
              `Platform ${plat} post_test_cleanup binding/device/driver identifiers do not match auth_and_keyboard_input.`,
            );
          }
          if (
            authBind.issuedAtUs !== null &&
            cleanupBind.revokedAtUs !== null &&
            cleanupBind.revokedAtUs < authBind.issuedAtUs &&
            !reportedCleanupChronology
          ) {
            pushError(
              "CLEANUP_BINDING_CHRONOLOGY_INVALID",
              "background_offline_sos_evidence",
              "$.scenarios",
              `Platform ${plat} post_test_cleanup revokedAt precedes auth_and_keyboard_input issuedAt.`,
            );
          }
        }
      }
    }

    const androidAuthBind = authBindingsByPlatform.get("ANDROID");
    const iosAuthBind = authBindingsByPlatform.get("IOS");
    if (androidAuthBind && iosAuthBind) {
      const iosDeviceNorms = new Set(
        Array.from(iosAuthBind.deviceIds).map((d) => d.trim().toLowerCase()),
      );
      for (const andDevId of androidAuthBind.deviceIds) {
        if (iosDeviceNorms.has(andDevId.trim().toLowerCase())) {
          pushError(
            "CROSS_PLATFORM_READBACK_MISMATCH",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS auth_and_keyboard_input cannot share deviceId "${andDevId}".`,
          );
          break;
        }
      }
      const iosBindingNorms = new Set(
        Array.from(iosAuthBind.bindingIds).map((b) => b.trim().toLowerCase()),
      );
      for (const andBindId of androidAuthBind.bindingIds) {
        if (iosBindingNorms.has(andBindId.trim().toLowerCase())) {
          pushError(
            "CROSS_PLATFORM_READBACK_MISMATCH",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS auth_and_keyboard_input cannot share bindingId "${andBindId}".`,
          );
          break;
        }
      }
    }

    const androidPhotoRefs = proofPhotoRefsByPlatform.get("ANDROID");
    const iosPhotoRefs = proofPhotoRefsByPlatform.get("IOS");
    if (androidPhotoRefs && iosPhotoRefs) {
      for (const photoRef of androidPhotoRefs) {
        if (iosPhotoRefs.has(photoRef)) {
          pushError(
            "CROSS_PLATFORM_PROOF_PHOTO_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS proof_photo_capture_and_readback scenarios cannot reuse proof photo "${photoRef}".`,
          );
          break;
        }
      }
    }

    const androidPhotoHashes = proofPhotoHashesByPlatform.get("ANDROID");
    const iosPhotoHashes = proofPhotoHashesByPlatform.get("IOS");
    if (androidPhotoHashes && iosPhotoHashes) {
      for (const photoHash of androidPhotoHashes) {
        if (iosPhotoHashes.has(photoHash)) {
          pushError(
            "CROSS_PLATFORM_PROOF_PHOTO_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            "ANDROID and IOS proof_photo_capture_and_readback scenarios cannot reuse identical proof photo SHA-256 digests.",
          );
          break;
        }
      }
    }

    const androidSignatureIds = proofSignatureIdsByPlatform.get("ANDROID");
    const iosSignatureIds = proofSignatureIdsByPlatform.get("IOS");
    if (androidSignatureIds && iosSignatureIds) {
      for (const sigId of androidSignatureIds) {
        if (iosSignatureIds.has(sigId)) {
          pushError(
            "CROSS_PLATFORM_PROOF_SIGNATURE_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS scenarios cannot reuse proof signatureId "${sigId}".`,
          );
          break;
        }
      }
    }

    const androidExpenseAttIds =
      proofExpenseAttachmentIdsByPlatform.get("ANDROID");
    const iosExpenseAttIds = proofExpenseAttachmentIdsByPlatform.get("IOS");
    if (androidExpenseAttIds && iosExpenseAttIds) {
      for (const expAttId of androidExpenseAttIds) {
        if (iosExpenseAttIds.has(expAttId)) {
          pushError(
            "CROSS_PLATFORM_PROOF_EXPENSE_ATTACHMENT_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS scenarios cannot reuse proof expense attachmentId "${expAttId}".`,
          );
          break;
        }
      }
    }

    const androidOrderIds = explicitOrderIdsByPlatform.get("ANDROID");
    const iosOrderIds = explicitOrderIdsByPlatform.get("IOS");
    if (androidOrderIds && iosOrderIds) {
      const normalizedIosOrderIds = new Set(
        Array.from(iosOrderIds, normalizeUuidRefForComparison),
      );
      for (const oid of androidOrderIds) {
        if (normalizedIosOrderIds.has(normalizeUuidRefForComparison(oid))) {
          pushError(
            "CROSS_PLATFORM_TASK_REF_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS scenarios cannot reuse orderId "${oid}" across platforms.`,
          );
        }
      }
    }

    const androidTaskIds = explicitTaskIdsByPlatform.get("ANDROID");
    const iosTaskIds = explicitTaskIdsByPlatform.get("IOS");
    if (androidTaskIds && iosTaskIds) {
      const normalizedIosTaskIds = new Set(
        Array.from(iosTaskIds, normalizeUuidRefForComparison),
      );
      for (const tid of androidTaskIds) {
        if (normalizedIosTaskIds.has(normalizeUuidRefForComparison(tid))) {
          pushError(
            "CROSS_PLATFORM_TASK_REF_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS scenarios cannot reuse taskId "${tid}" across platforms.`,
          );
        }
      }
    }

    const taskIdToOrders = new Map<
      string,
      { orderIds: Set<string>; hasNullOrderId: boolean }
    >();
    const recordTaskOrderLink = (
      tid: string,
      oid: string | null,
      isNullOrder: boolean,
    ) => {
      const normTid = normalizeUuidRefForComparison(tid);
      let entry = taskIdToOrders.get(normTid);
      if (!entry) {
        entry = { orderIds: new Set<string>(), hasNullOrderId: false };
        taskIdToOrders.set(normTid, entry);
      }
      if (oid !== null) {
        entry.orderIds.add(normalizeUuidRefForComparison(oid));
      }
      if (isNullOrder) {
        entry.hasNullOrderId = true;
      }
    };
    for (const plat of REQUIRED_PLATFORMS) {
      const platTaskIds = explicitTaskIdsByPlatform.get(plat);
      const platOrderIds = explicitOrderIdsByPlatform.get(plat);
      if (platTaskIds && platTaskIds.size > 0) {
        const normalizedPlatTaskIds = new Set(
          Array.from(platTaskIds, normalizeUuidRefForComparison),
        );
        const orderRef = orderRefsByPlatform.get(plat);
        const orderCandidates =
          platOrderIds && platOrderIds.size > 0
            ? Array.from(platOrderIds)
            : orderRef &&
                !normalizedPlatTaskIds.has(
                  normalizeUuidRefForComparison(orderRef),
                )
              ? [orderRef]
              : [];
        for (const tid of platTaskIds) {
          for (const oid of orderCandidates) {
            recordTaskOrderLink(tid, oid, false);
          }
        }
      }
      const mergedSosTaskIds = new Set<string>();
      const mergedSosOrderIds = new Set<string>();
      let mergedSosHasNullOrderId = false;
      for (const evObs of sosEventObsByPlatform.get(plat) ?? []) {
        for (const tid of evObs.taskIds) {
          mergedSosTaskIds.add(tid);
        }
        for (const oid of evObs.orderIds) {
          mergedSosOrderIds.add(oid);
        }
        if (evObs.hasNullOrderId) {
          mergedSosHasNullOrderId = true;
        }
      }
      for (const tid of mergedSosTaskIds) {
        for (const oid of mergedSosOrderIds) {
          recordTaskOrderLink(tid, oid, false);
        }
        if (mergedSosHasNullOrderId) {
          recordTaskOrderLink(tid, null, true);
        }
      }
    }
    for (const [normTid, link] of taskIdToOrders.entries()) {
      if (link.orderIds.size > 1 || link.hasNullOrderId) {
        pushError(
          "SOS_TASK_ORDER_MISMATCH",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Task "${normTid}" cannot link to conflicting orderId values across scenarios.`,
        );
      }
    }

    const androidAssignmentIds = explicitAssignmentIdsByPlatform.get("ANDROID");
    const iosAssignmentIds = explicitAssignmentIdsByPlatform.get("IOS");
    if (androidAssignmentIds && iosAssignmentIds) {
      const normalizedIosAssignmentIds = new Set(
        Array.from(iosAssignmentIds, normalizeUuidRefForComparison),
      );
      for (const aid of androidAssignmentIds) {
        if (
          normalizedIosAssignmentIds.has(normalizeUuidRefForComparison(aid))
        ) {
          pushError(
            "CROSS_PLATFORM_TASK_REF_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS scenarios cannot reuse assignmentId "${aid}" across platforms.`,
          );
        }
      }
    }

    const androidDispatchJobIds =
      explicitDispatchJobIdsByPlatform.get("ANDROID");
    const iosDispatchJobIds = explicitDispatchJobIdsByPlatform.get("IOS");
    if (androidDispatchJobIds && iosDispatchJobIds) {
      const normalizedIosDispatchJobIds = new Set(
        Array.from(iosDispatchJobIds, normalizeUuidRefForComparison),
      );
      for (const jid of androidDispatchJobIds) {
        if (
          normalizedIosDispatchJobIds.has(normalizeUuidRefForComparison(jid))
        ) {
          pushError(
            "CROSS_PLATFORM_TASK_REF_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS scenarios cannot reuse dispatchJobId "${jid}" across platforms.`,
          );
        }
      }
    }

    const collectEffectivePlatformBindings = (
      plat: NativePlatform,
    ): { bindingIds: Set<string>; deviceIds: Set<string> } => {
      const authBind = authBindingsByPlatform.get(plat);
      const bindingIds = new Set<string>(authBind?.bindingIds ?? []);
      const deviceIds = new Set<string>(authBind?.deviceIds ?? []);
      const cleanupSources = cleanupSourcesByPlatform.get(plat) ?? [];
      if (cleanupSources.length === 0) {
        const cleanupBind = cleanupBindingsByPlatform.get(plat);
        for (const bid of cleanupBind?.bindingIds ?? []) {
          bindingIds.add(bid);
        }
        for (const did of cleanupBind?.deviceIds ?? []) {
          deviceIds.add(did);
        }
        return { bindingIds, deviceIds };
      }
      const expectedBindingId =
        authBind && authBind.bindingIds.size === 1
          ? Array.from(authBind.bindingIds)[0]!
          : null;
      const expectedDeviceId =
        authBind && authBind.deviceIds.size === 1
          ? Array.from(authBind.deviceIds)[0]!
          : null;
      for (const src of cleanupSources) {
        if (!src.isMultiBindingList) {
          for (const rec of src.records) {
            if (rec.bindingId) {
              bindingIds.add(rec.bindingId);
            }
            if (rec.deviceId) {
              deviceIds.add(rec.deviceId);
            }
          }
          continue;
        }
        for (const rec of src.records) {
          const matchesExpected =
            (expectedBindingId !== null || expectedDeviceId !== null) &&
            ((expectedBindingId !== null &&
              rec.bindingId === expectedBindingId) ||
              (expectedDeviceId !== null && rec.deviceId === expectedDeviceId));
          const includeRecord =
            rec.isExplicitlyActive ||
            matchesExpected ||
            (expectedBindingId === null &&
              expectedDeviceId === null &&
              rec.inCleanupWindow);
          if (!includeRecord) {
            continue;
          }
          if (rec.bindingId) {
            bindingIds.add(rec.bindingId);
          }
          if (rec.deviceId) {
            deviceIds.add(rec.deviceId);
          }
        }
      }
      return { bindingIds, deviceIds };
    };

    const androidEffectiveBindings =
      collectEffectivePlatformBindings("ANDROID");
    const iosEffectiveBindings = collectEffectivePlatformBindings("IOS");

    const normalizedIosEffectiveBindingIds = new Set(
      Array.from(
        iosEffectiveBindings.bindingIds,
        normalizeUuidRefForComparison,
      ),
    );
    for (const bid of androidEffectiveBindings.bindingIds) {
      if (
        normalizedIosEffectiveBindingIds.has(normalizeUuidRefForComparison(bid))
      ) {
        pushError(
          "CROSS_PLATFORM_BINDING_REUSE",
          "background_offline_sos_evidence",
          "$.scenarios",
          `ANDROID and IOS scenarios cannot reuse bindingId "${bid}" across platforms.`,
        );
      }
    }
    const normalizedIosEffectiveDeviceIds = new Set(
      Array.from(iosEffectiveBindings.deviceIds, normalizeUuidRefForComparison),
    );
    for (const did of androidEffectiveBindings.deviceIds) {
      if (
        normalizedIosEffectiveDeviceIds.has(normalizeUuidRefForComparison(did))
      ) {
        pushError(
          "CROSS_PLATFORM_BINDING_REUSE",
          "background_offline_sos_evidence",
          "$.scenarios",
          `ANDROID and IOS scenarios cannot reuse deviceId "${did}" across platforms.`,
        );
      }
    }

    const collectHistoricalOnlyBindingIds = (
      plat: NativePlatform,
      effective: { bindingIds: Set<string>; deviceIds: Set<string> },
    ): { bindingIds: Set<string>; deviceIds: Set<string> } => {
      const effBindingNorms = new Set(
        Array.from(effective.bindingIds, normalizeUuidRefForComparison),
      );
      const effDeviceNorms = new Set(
        Array.from(effective.deviceIds, normalizeUuidRefForComparison),
      );
      const histBindingNorms = new Set<string>();
      const histDeviceNorms = new Set<string>();
      for (const src of cleanupSourcesByPlatform.get(plat) ?? []) {
        for (const rec of src.records) {
          if (rec.bindingId) {
            const n = normalizeUuidRefForComparison(rec.bindingId);
            if (!effBindingNorms.has(n)) {
              histBindingNorms.add(n);
            }
          }
          if (rec.deviceId) {
            const n = normalizeUuidRefForComparison(rec.deviceId);
            if (!effDeviceNorms.has(n)) {
              histDeviceNorms.add(n);
            }
          }
        }
      }
      const cleanupBind = cleanupBindingsByPlatform.get(plat);
      for (const bid of cleanupBind?.bindingIds ?? []) {
        const n = normalizeUuidRefForComparison(bid);
        if (!effBindingNorms.has(n)) {
          histBindingNorms.add(n);
        }
      }
      for (const did of cleanupBind?.deviceIds ?? []) {
        const n = normalizeUuidRefForComparison(did);
        if (!effDeviceNorms.has(n)) {
          histDeviceNorms.add(n);
        }
      }
      return { bindingIds: histBindingNorms, deviceIds: histDeviceNorms };
    };

    for (const plat of REQUIRED_PLATFORMS) {
      const platPushBindings = pushDeviceBindingsByPlatform.get(plat) ?? [];
      if (platPushBindings.length === 0) {
        continue;
      }
      const otherPlat: NativePlatform = plat === "ANDROID" ? "IOS" : "ANDROID";
      const ownEffective =
        plat === "ANDROID" ? androidEffectiveBindings : iosEffectiveBindings;
      const otherEffective =
        plat === "ANDROID" ? iosEffectiveBindings : androidEffectiveBindings;
      const ownHistoricalOnly = collectHistoricalOnlyBindingIds(
        plat,
        ownEffective,
      );
      const ownDeviceNorms = new Set(
        Array.from(ownEffective.deviceIds, normalizeUuidRefForComparison),
      );
      const ownBindingNorms = new Set(
        Array.from(ownEffective.bindingIds, normalizeUuidRefForComparison),
      );
      const otherDeviceNorms = new Set(
        Array.from(otherEffective.deviceIds, normalizeUuidRefForComparison),
      );
      const otherBindingNorms = new Set(
        Array.from(otherEffective.bindingIds, normalizeUuidRefForComparison),
      );
      const otherPushDeviceNorms = new Set<string>();
      const otherPushBindingNorms = new Set<string>();
      for (const entry of pushDeviceBindingsByPlatform.get(otherPlat) ?? []) {
        for (const did of entry.deviceIds) {
          otherPushDeviceNorms.add(normalizeUuidRefForComparison(did));
        }
        for (const bid of entry.bindingIds) {
          otherPushBindingNorms.add(normalizeUuidRefForComparison(bid));
        }
      }
      const ownAliasNorm = devicesByPlatform.get(plat)
        ? devicesByPlatform.get(plat)!.alias.trim().toLowerCase()
        : null;
      const otherAliasNorm = devicesByPlatform.get(otherPlat)
        ? devicesByPlatform.get(otherPlat)!.alias.trim().toLowerCase()
        : null;

      const distinctPushDevices = new Map<
        string,
        { raw: string; path: string }
      >();
      const distinctPushBindings = new Map<
        string,
        { raw: string; path: string }
      >();
      for (const entry of platPushBindings) {
        for (const did of entry.deviceIds) {
          const norm = normalizeUuidRefForComparison(did);
          if (!distinctPushDevices.has(norm)) {
            distinctPushDevices.set(norm, { raw: did, path: entry.path });
          }
        }
        for (const bid of entry.bindingIds) {
          const norm = normalizeUuidRefForComparison(bid);
          if (!distinctPushBindings.has(norm)) {
            distinctPushBindings.set(norm, { raw: bid, path: entry.path });
          }
        }
      }
      if (distinctPushDevices.size > 1 || distinctPushBindings.size > 1) {
        pushError(
          "INCONSISTENT_PUSH_DEVICE_BINDING",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Platform ${plat} push_notification_delivery references conflicting deviceId or bindingId values.`,
        );
      }
      for (const [normDevId, info] of distinctPushDevices.entries()) {
        if (
          otherDeviceNorms.has(normDevId) ||
          otherPushDeviceNorms.has(normDevId) ||
          (otherAliasNorm !== null &&
            info.raw.trim().toLowerCase() === otherAliasNorm)
        ) {
          pushError(
            "PUSH_DEVICE_BINDING_MISMATCH",
            "background_offline_sos_evidence",
            info.path,
            `Platform ${plat} push_notification_delivery references ${otherPlat} deviceId "${info.raw}".`,
          );
        } else if (ownDeviceNorms.size > 0) {
          if (!ownDeviceNorms.has(normDevId)) {
            pushError(
              "PUSH_DEVICE_BINDING_MISMATCH",
              "background_offline_sos_evidence",
              info.path,
              `Platform ${plat} push_notification_delivery deviceId "${info.raw}" does not match auth/cleanup device binding.`,
            );
          }
        } else if (ownHistoricalOnly.deviceIds.has(normDevId)) {
          pushError(
            "PUSH_DEVICE_BINDING_MISMATCH",
            "background_offline_sos_evidence",
            info.path,
            `Platform ${plat} push_notification_delivery deviceId "${info.raw}" matches only a historical revoked device binding.`,
          );
        } else if (
          ownAliasNorm === null ||
          info.raw.trim().toLowerCase() !== ownAliasNorm
        ) {
          unverifiedItems.push({
            code: "PUSH_DEVICE_BINDING_OWNERSHIP_UNVERIFIED",
            gate: "background_offline_sos_evidence",
            path: info.path,
            message: `Platform ${plat} push_notification_delivery deviceId "${info.raw}" cannot be correlated with auth/cleanup device binding ownership.`,
            blocksLiveAcceptance: true,
          });
        }
      }
      for (const [normBindId, info] of distinctPushBindings.entries()) {
        if (
          otherBindingNorms.has(normBindId) ||
          otherPushBindingNorms.has(normBindId)
        ) {
          pushError(
            "PUSH_DEVICE_BINDING_MISMATCH",
            "background_offline_sos_evidence",
            info.path,
            `Platform ${plat} push_notification_delivery references ${otherPlat} bindingId "${info.raw}".`,
          );
        } else if (ownBindingNorms.size > 0) {
          if (!ownBindingNorms.has(normBindId)) {
            pushError(
              "PUSH_DEVICE_BINDING_MISMATCH",
              "background_offline_sos_evidence",
              info.path,
              `Platform ${plat} push_notification_delivery bindingId "${info.raw}" does not match auth/cleanup device binding.`,
            );
          }
        } else if (ownHistoricalOnly.bindingIds.has(normBindId)) {
          pushError(
            "PUSH_DEVICE_BINDING_MISMATCH",
            "background_offline_sos_evidence",
            info.path,
            `Platform ${plat} push_notification_delivery bindingId "${info.raw}" matches only a historical revoked binding.`,
          );
        } else {
          unverifiedItems.push({
            code: "PUSH_DEVICE_BINDING_OWNERSHIP_UNVERIFIED",
            gate: "background_offline_sos_evidence",
            path: info.path,
            message: `Platform ${plat} push_notification_delivery bindingId "${info.raw}" cannot be correlated with auth/cleanup binding ownership.`,
            blocksLiveAcceptance: true,
          });
        }
      }
    }

    const bindingOwnershipById = new Map<
      string,
      {
        deviceIds: Set<string>;
        driverIds: Set<string>;
        bindingIssuedAtUsSet: Set<bigint>;
        sessionIssuedAtUsSet: Set<bigint>;
        revokedAtUsSet: Set<bigint>;
      }
    >();
    const ensureBindingOwner = (bid: string) => {
      let entry = bindingOwnershipById.get(bid);
      if (!entry) {
        entry = {
          deviceIds: new Set<string>(),
          driverIds: new Set<string>(),
          bindingIssuedAtUsSet: new Set<bigint>(),
          sessionIssuedAtUsSet: new Set<bigint>(),
          revokedAtUsSet: new Set<bigint>(),
        };
        bindingOwnershipById.set(bid, entry);
      }
      return entry;
    };
    for (const plat of REQUIRED_PLATFORMS) {
      const authBind = authBindingsByPlatform.get(plat);
      if (authBind) {
        for (const andDevId of authBind.deviceIds) {
          for (const [otherPlat, otherDev] of devicesByPlatform.entries()) {
            if (
              otherPlat !== plat &&
              andDevId.trim().toLowerCase() ===
                otherDev.alias.trim().toLowerCase()
            ) {
              pushError(
                "CROSS_PLATFORM_READBACK_MISMATCH",
                "background_offline_sos_evidence",
                "$.scenarios",
                `${plat} auth_and_keyboard_input cannot reference ${otherPlat} deviceId "${andDevId}".`,
              );
            }
          }
        }
      }
      if (authBind && authBind.bindingIds.size === 1) {
        const bid = Array.from(authBind.bindingIds)[0]!;
        const owner = ensureBindingOwner(bid);
        for (const did of authBind.deviceIds) {
          owner.deviceIds.add(did);
        }
        for (const drid of authBind.driverIds) {
          owner.driverIds.add(normalizeDriverIdentity(drid));
        }
        for (const sTs of authBind.sessionIssuedAtUsList) {
          owner.sessionIssuedAtUsSet.add(sTs);
        }
        for (const bTs of authBind.bindingIssuedAtUsList) {
          owner.bindingIssuedAtUsSet.add(bTs);
        }
      }
      for (const src of cleanupSourcesByPlatform.get(plat) ?? []) {
        for (const rec of src.records) {
          if (!rec.bindingId) {
            continue;
          }
          const owner = ensureBindingOwner(rec.bindingId);
          if (rec.deviceId) {
            owner.deviceIds.add(rec.deviceId);
          }
          if (rec.driverId) {
            owner.driverIds.add(normalizeDriverIdentity(rec.driverId));
          }
          if (rec.issuedAtUs !== null) {
            if (rec.kind === "binding" || src.isMultiBindingList) {
              owner.bindingIssuedAtUsSet.add(rec.issuedAtUs);
            } else {
              owner.sessionIssuedAtUsSet.add(rec.issuedAtUs);
            }
          }
          if (rec.revokedAtUs !== null) {
            owner.revokedAtUsSet.add(rec.revokedAtUs);
          }
        }
      }
    }
    for (const [bid, owner] of bindingOwnershipById.entries()) {
      const bindingAfterSession = Array.from(owner.bindingIssuedAtUsSet).some(
        (bUs) =>
          Array.from(owner.sessionIssuedAtUsSet).some((sUs) => bUs > sUs),
      );
      if (
        owner.deviceIds.size > 1 ||
        owner.driverIds.size > 1 ||
        owner.bindingIssuedAtUsSet.size > 1 ||
        owner.revokedAtUsSet.size > 1 ||
        bindingAfterSession
      ) {
        pushError(
          "INCONSISTENT_DEVICE_BINDING_OWNERSHIP",
          "background_offline_sos_evidence",
          "$.scenarios",
          `Device binding "${bid}" reports conflicting deviceId, driverId, issuedAt, or revokedAt across auth/profile records.`,
        );
      }
    }

    const collectSosPlatformSummary = (plat: NativePlatform) => {
      const clientIds = new Set<string>();
      const timelineIds = new Set<string>();
      const incidentIds = new Set<string>();
      const eventNos = new Set<string>();
      const attachmentIds = new Set<string>();
      const driverIds = new Set<string>();
      for (const evObs of sosEventObsByPlatform.get(plat) ?? []) {
        for (const cid of evObs.clientEventIds) {
          clientIds.add(cid.toLowerCase());
        }
        for (const tlId of evObs.timelineIds) {
          timelineIds.add(tlId.toLowerCase());
        }
        for (const incId of evObs.incidentIds) {
          incidentIds.add(incId.toLowerCase());
        }
        for (const evNo of evObs.eventNos) {
          eventNos.add(evNo.toLowerCase());
        }
        for (const attId of evObs.attachmentIds) {
          attachmentIds.add(attId.toLowerCase());
        }
        for (const drid of evObs.driverIds) {
          driverIds.add(drid);
        }
      }
      if (driverIds.size === 0) {
        const authBind = authBindingsByPlatform.get(plat);
        if (authBind) {
          for (const drid of authBind.driverIds) {
            driverIds.add(normalizeDriverIdentity(drid));
          }
        }
      }
      if (driverIds.size === 0) {
        for (const sDrv of scenarioDriverIdsByPlatform.get(plat) ?? []) {
          if (sDrv.scenario === "offline_sos_recovery_and_settlement") {
            driverIds.add(sDrv.normalizedDriverId);
          }
        }
      }
      return {
        clientIds,
        timelineIds,
        incidentIds,
        eventNos,
        attachmentIds,
        driverIds,
      };
    };
    const androidSosSummary = collectSosPlatformSummary("ANDROID");
    const iosSosSummary = collectSosPlatformSummary("IOS");
    const sosDriversProvablyDistinct =
      androidSosSummary.driverIds.size > 0 &&
      iosSosSummary.driverIds.size > 0 &&
      !Array.from(androidSosSummary.driverIds).some((d) =>
        iosSosSummary.driverIds.has(d),
      );
    if (!sosDriversProvablyDistinct) {
      for (const cid of androidSosSummary.clientIds) {
        if (iosSosSummary.clientIds.has(cid)) {
          pushError(
            "CROSS_PLATFORM_SOS_CLIENT_EVENT_REUSE",
            "background_offline_sos_evidence",
            "$.scenarios",
            `ANDROID and IOS offline_sos_recovery_and_settlement cannot reuse clientEventId "${cid}" for the same driver.`,
          );
          break;
        }
      }
    }
    for (const tlId of androidSosSummary.timelineIds) {
      if (iosSosSummary.timelineIds.has(tlId)) {
        pushError(
          "CROSS_PLATFORM_SOS_TIMELINE_REUSE",
          "background_offline_sos_evidence",
          "$.scenarios",
          `ANDROID and IOS offline_sos_recovery_and_settlement cannot reuse timelineId "${tlId}" across platforms.`,
        );
        break;
      }
    }
    for (const incId of androidSosSummary.incidentIds) {
      if (iosSosSummary.incidentIds.has(incId)) {
        pushError(
          "CROSS_PLATFORM_SOS_INCIDENT_REUSE",
          "background_offline_sos_evidence",
          "$.scenarios",
          `ANDROID and IOS offline_sos_recovery_and_settlement cannot reuse incidentId "${incId}" across platforms.`,
        );
        break;
      }
    }
    for (const evNo of androidSosSummary.eventNos) {
      if (iosSosSummary.eventNos.has(evNo)) {
        pushError(
          "CROSS_PLATFORM_SOS_EVENT_NO_REUSE",
          "background_offline_sos_evidence",
          "$.scenarios",
          `ANDROID and IOS offline_sos_recovery_and_settlement cannot reuse eventNo "${evNo}" across platforms.`,
        );
        break;
      }
    }
    for (const attId of androidSosSummary.attachmentIds) {
      if (iosSosSummary.attachmentIds.has(attId)) {
        pushError(
          "CROSS_PLATFORM_SOS_ATTACHMENT_REUSE",
          "background_offline_sos_evidence",
          "$.scenarios",
          `ANDROID and IOS offline_sos_recovery_and_settlement cannot reuse attachmentId "${attId}" across platforms.`,
        );
        break;
      }
    }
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
