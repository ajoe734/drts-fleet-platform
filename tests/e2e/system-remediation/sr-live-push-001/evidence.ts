import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import {
  PARTNER_NOTIFICATION_ACK_STATUSES,
  PARTNER_NOTIFICATION_ATTEMPT_TIMEOUT_MS,
  PARTNER_NOTIFICATION_DELIVERY_TARGETS,
  PARTNER_NOTIFICATION_DOWNSTREAM_STATUSES,
  PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES,
  PARTNER_NOTIFICATION_SCHEMA_VERSION,
  PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT,
  PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME,
  PARTNER_PASSENGER_NOTIFICATION_EXTERNAL_EVENTS,
  type PartnerPassengerEventType,
} from "@drts/contracts";

/**
 * Acceptance evidence schema and offline/live validator for SR-LIVE-PUSH-001.
 *
 * Contract sources:
 * - docs/04-uat/system-remediation-20260906/SR-LIVE-PUSH-001.md (§§2–5)
 * - docs/02-architecture/partner-notification-20260917/01_system_sa_sd.md (§§1, 3–10, 14)
 * - docs/02-architecture/passenger-notification-channel-routing-20261006.md (D1–D3)
 * - packages/contracts/src/partner-passenger-notification.ts
 *
 * Layer B (`partner_endpoint_verified`) and Layer C (`pilot_ready`) are strictly
 * isolated: controlled receivers (Layer A) never satisfy B or C, B never implies C,
 * expected non-deliveries (`no_notification_channel`) never count as B/C successes,
 * and missing authorization or real receipts preserve `unverified` with `proof: null`.
 */

export const LIVE_PUSH_REQUIRED_ACCEPTANCE_KEYS = {
  B: [
    "authorized_partner_test_endpoint",
    "partner_endpoint_receipt_and_durable_outbox_evidence",
    "live_candidate_sha",
  ],
  C: [
    "authorized_test_device",
    "device_delivery_evidence",
    "native_notification_click_fresh_handoff_evidence",
    "live_candidate_sha",
  ],
} as const;

export type VerificationState = "verified" | "unverified" | "rejected";

export type EvidenceLayer = "B" | "C";

export interface EvidenceRejection {
  code: string;
  layer: "common" | EvidenceLayer;
  path: string;
  message: string;
}

export interface LayerBProof {
  layer: "B";
  targetStatus: "partner_endpoint_verified";
  candidateSha: string;
  deployedSha: string;
  partnerCode: string;
  endpointCode: string;
  entrySlug: string;
  receiptIds: string[];
  acceptedDeliveryCount: number;
  expectedNonDeliveryCount: number;
  verifiedAtUtc: string;
}

export interface LayerCProof {
  layer: "C";
  targetStatus: "pilot_ready";
  candidateSha: string;
  deployedSha: string;
  partnerCode: string;
  endpointCode: string;
  nativeAppVersion: string;
  verifiedPlatforms: ("ios" | "android")[];
  deviceCodes: string[];
  correlatedReceiptIds: string[];
  verifiedAtUtc: string;
}

export interface LayerEvaluationResult<TProof> {
  layer: EvidenceLayer;
  state: VerificationState;
  passed: boolean;
  proof: TProof | null;
  missingRequirements: string[];
  reasons: EvidenceRejection[];
}

export interface BundleEvaluationResult {
  layerB: LayerEvaluationResult<LayerBProof>;
  layerC: LayerEvaluationResult<LayerCProof>;
  overallState: VerificationState;
  passed: boolean;
  proof: {
    layerB: LayerBProof;
    layerC: LayerCProof;
  } | null;
}

export interface LayerBAuthorization {
  authorized: boolean;
  approvalRef: string;
  partnerCode: string;
  endpointCode: string;
  entrySlug: string;
  endpointUrl: string;
  isControlledReceiver?: boolean;
  operatorOwnedEndpoint?: boolean;
}

export interface LayerBRetryPolicySnapshot {
  maxAttempts: number;
  initialBackoffSeconds: number;
  backoffMultiplier: number;
  maxBackoffSeconds: number;
  attemptTimeoutMs: number;
  maxAckBodyBytes: number;
}

export interface LayerBBindingSnapshot {
  bindingId: string;
  entrySlug: string;
  tenantId: string;
  entryTenantId: string;
  webhookTenantId: string;
  partnerId: string;
  entryPartnerId: string;
  webhookId: string;
  version: number;
  state: string;
  entryStatus: string;
  webhookStatus: string;
  validatedEndpointFingerprint: string;
  currentEndpointFingerprint: string;
  contractTestEvent: string;
  contractTestPassed: boolean;
  contractTestBindingVersion: number;
  bindingEventTypes: string[];
  endpointEvents: string[];
  hmacSecretVersion: string;
  retryPolicySnapshot: LayerBRetryPolicySnapshot;
}

export interface LayerBWirePayloadData {
  schema_version: string;
  notification_id: string;
  partner_entry_slug: string;
  recipient: {
    partner_user_ref: string;
    [key: string]: unknown;
  };
  ride_ref: string;
  event_sequence: number;
  assignment_version: number | null;
  expires_at: string;
  message: string;
  navigation: {
    type: string;
    ride_ref: string;
    [key: string]: unknown;
  };
  eta?: {
    minutes: number;
    as_of: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface LayerBPartnerAckV1 {
  schema_version?: unknown;
  notification_id: string;
  delivery_id: string;
  partner_entry_slug: string;
  status: string;
  receipt_id: string;
}

export interface LayerBDeliveryRecord {
  candidateSha: string;
  deployedSha: string;
  outboxId: string;
  notificationId: string;
  deliveryId: string;
  orderId: string;
  rideRef: string;
  entrySlug: string;
  tenantId: string;
  partnerId: string;
  eventType: string;
  wireEvent: string;
  eventSequence: number;
  channel?: string;
  failureReason?: string | null;
  wirePayload: {
    event: string;
    deliveryId?: string;
    delivery_id?: string;
    occurredAt?: string;
    occurred_at?: string;
    tenantId?: string;
    tenant_id?: string;
    data: LayerBWirePayloadData;
  };
  wirePayloadHash: string;
  http: {
    status: number;
    redirectFollowed: boolean;
    dnsResolvedPrivateIp: boolean;
    hmacVerified: boolean;
    ackBodyBytes: number;
  };
  ack: LayerBPartnerAckV1;
  outbox: {
    outboxId: string;
    status: string;
    attemptCount: number;
    deliveredAtUtc: string;
    partnerNotification: {
      deliveryTarget: string;
      deliveryStage: string | null;
      downstreamStatus: string;
      receiptId: string | null;
      failureReason: string | null;
      retryDisposition: string | null;
    };
  };
  deliveryContext: {
    outboxId: string;
    deliveryId: string;
    orderId: string;
    entrySlug: string;
    bindingId: string;
    bindingVersion: number;
    endpointFingerprint: string;
    eventSequence: number;
    wirePayloadHash: string;
    deliveryTarget: string;
    deliveryStage: string | null;
    downstreamStatus: string;
    receiptId: string | null;
    deliveredAtUtc: string;
  };
  pushDeliveryReceipt: {
    outboxId: string;
    localReceiptRowId: string;
    providerAckState: string;
    providerMessageRef: string | null;
  };
  claim: {
    claimState: string;
    fenceToken: number;
  };
  serviceReadback?: {
    result?: string | null;
  };
  timestamps: {
    occurredAtUtc: string;
    queuedAtUtc: string;
    firstAttemptAtUtc: string;
    partnerAcceptedAtUtc: string;
  };
}

export interface LayerBExpectedNonDeliveryRecord {
  outboxId: string;
  orderId: string;
  channel: string;
  failureReason: string;
  retryDisposition: string;
  outboxStatus: string;
  serviceResult: string | null;
  countedAsSuccess: boolean;
  fallbackUsed: boolean;
  receiptId: string | null;
  deliveryStage: string | null;
}

export interface LayerBEvidence {
  authorization?: LayerBAuthorization;
  bindingSnapshot?: LayerBBindingSnapshot;
  deliveries?: LayerBDeliveryRecord[];
  expectedNonDeliveries?: LayerBExpectedNonDeliveryRecord[];
}

export interface LayerCDevice {
  deviceCode: string;
  platform: "ios" | "android";
  osVersion: string;
  notificationPermission: "granted" | "denied";
  testResidentAccountCode: string;
}

export interface LayerCAuthorization {
  authorized: boolean;
  approvalRef: string;
  partnerCode: string;
  endpointCode: string;
  nativeAppVersion: string;
  supportedPlatforms: ("ios" | "android")[];
  verifiedPlatforms: ("ios" | "android")[];
  singlePlatformLimitationNote?: string;
  devices: LayerCDevice[];
}

export interface LayerCDeviceDeliveryRecord {
  candidateSha: string;
  deployedSha: string;
  notificationId: string;
  deliveryId: string;
  receiptId: string;
  orderId: string;
  rideRef: string;
  entrySlug: string;
  deviceCode: string;
  platform: "ios" | "android";
  appState: "background" | "cold_start";
  deliveryStage: string;
  deviceObservationRef: string;
  partnerAcceptedAtUtc: string;
  deviceReceivedAtUtc: string;
}

export interface LayerCDedupeVerificationRecord {
  notificationId: string;
  deviceCode: string;
  resendAttemptCount: number;
  renderedCountOnDevice: number;
}

export interface LayerCClickHandoffRecord {
  candidateSha: string;
  deployedSha: string;
  notificationId: string;
  receiptId: string;
  orderId: string;
  rideRef: string;
  entrySlug: string;
  deviceCode: string;
  appState: "background" | "cold_start";
  clickedAtUtc: string;
  openedAtUtc: string;
  resolveEndpoint: string;
  resolveHttpStatus: number;
  handoffTtlSeconds: number;
  singleUse: boolean;
  freshHttpOnlySessionIssued: boolean;
  stalePayloadIgnored: boolean;
  handoffArtifactRedacted: boolean;
  latestOrderStatus: "assigned" | "cancelled" | "completed";
  landedView: "trip" | "cancelled" | "receipt";
  replayRejected: {
    getNavigationStatus: number;
    postSessionExchangeStatus: number;
  };
}

export interface LayerCNegativeSecurityEvidence {
  logoutRevoked?: {
    httpStatus: number;
    sessionCleared: boolean;
    autoCreatedOrder: boolean;
    orderEnumerated: boolean;
  };
  accountSwitch?: {
    httpStatus: number;
    existingSessionUnchanged: boolean;
    autoCreatedOrder: boolean;
    orderEnumerated: boolean;
  };
  wrongEntrySlug?: {
    httpStatus: number;
    existingSessionUnchanged: boolean;
    autoCreatedOrder: boolean;
    orderEnumerated: boolean;
  };
  replayConsumedArtifact?: {
    getNavigationStatus: number;
    postSessionExchangeStatus: number;
    autoCreatedOrder: boolean;
  };
  expiredArtifact?: {
    getNavigationStatus: number;
    postSessionExchangeStatus: number;
    autoCreatedOrder: boolean;
  };
  expiredWebViewSessionWithAuthenticatedPartner?: {
    resolveHttpStatus: number;
    freshHttpOnlySessionIssued: boolean;
  };
}

export interface LayerCEvidence {
  authorization?: LayerCAuthorization;
  deviceDeliveries?: LayerCDeviceDeliveryRecord[];
  dedupeVerifications?: LayerCDedupeVerificationRecord[];
  clickHandoffs?: LayerCClickHandoffRecord[];
  negativeSecurity?: LayerCNegativeSecurityEvidence;
}

export interface LivePushAcceptanceBundle {
  schemaVersion?: string;
  evidenceSource?: string;
  isSynthetic?: boolean;
  verificationLevel?: string;
  baseSha?: string;
  candidateSha?: string;
  deployedSha?: string;
  generatedAtUtc?: string;
  layerB?: LayerBEvidence;
  layerC?: LayerCEvidence;
}

export interface EvaluateEvidenceOptions {
  expectedCandidateSha?: string | undefined;
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const PLACEHOLDER_APPROVAL_VALUES = new Set([
  "todo",
  "tbd",
  "pending",
  "none",
  "n/a",
  "na",
  "readiness-report",
  "unconfirmed",
  "placeholder",
]);
const ELIGIBLE_ACK_HTTP_STATUSES = new Set([200, 201, 202]);
const VALID_PARTNER_EVENT_TYPES = new Set<string>(
  Object.keys(PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME),
);
const VALID_EXTERNAL_EVENTS = new Set<string>(
  PARTNER_PASSENGER_NOTIFICATION_EXTERNAL_EVENTS,
);

const ALLOWED_WIRE_DATA_KEYS = new Set([
  "schema_version",
  "notification_id",
  "partner_entry_slug",
  "recipient",
  "ride_ref",
  "event_sequence",
  "assignment_version",
  "expires_at",
  "message",
  "navigation",
  "eta",
]);

const PROHIBITED_OBJECT_KEYS = new Set([
  "phone",
  "mobile",
  "resident_name",
  "residentname",
  "passenger_name",
  "passengername",
  "room",
  "unit",
  "address",
  "origin",
  "destination",
  "gps",
  "lat",
  "lng",
  "latitude",
  "longitude",
  "trace",
  "driver_id",
  "driverid",
  "driver_name",
  "drivername",
  "plate",
  "license_plate",
  "licenseplate",
  "license_number",
  "licensenumber",
  "payment",
  "card",
  "insurance",
  "access_token",
  "accesstoken",
  "handoff_artifact",
  "handoffartifact",
  "cookie",
  "secret",
  "vapid",
  "api_key",
  "apikey",
  "drts_passenger_id",
  "drtspassengerid",
  "passenger_subject_ref",
  "passengersubjectref",
]);

const TAIWAN_MOBILE_RE = /\b09\d{2}[- ]?\d{3}[- ]?\d{3}\b/;
const RAW_BEARER_RE =
  /\bBearer\s+(?!\[REDACTED(?:_TOKEN)?\])[A-Za-z0-9\-._~+/]+=*/i;
const WEBHOOK_SECRET_RE = /\bwhsec_[A-Za-z0-9_-]{6,}\b/i;
const QUERY_ARTIFACT_RE =
  /[?&](?:token|access_token|handoffArtifact|handoff_artifact|secret|apiKey|api_key)=[^&\s]+/i;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlaceholderApproval(value: unknown): boolean {
  if (!isNonEmptyString(value)) return true;
  return PLACEHOLDER_APPROVAL_VALUES.has(value.trim().toLowerCase());
}

function parseUtcMs(value: unknown): number | null {
  if (!isNonEmptyString(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isSyntheticReceiptId(
  value: string,
  outboxId: string,
  notificationId: string,
): boolean {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (
    trimmed === `receipt-${outboxId}` ||
    trimmed === `receipt-${notificationId}`
  ) {
    return true;
  }
  return (
    lower.startsWith("receipt-outbox") ||
    lower.startsWith("synthetic-") ||
    lower.startsWith("mock-") ||
    lower.startsWith("fake-") ||
    lower.startsWith("controlled-")
  );
}

function isPrivateOrDisallowedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateOrDisallowedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("::ffff:")) {
    const v4 = normalized.slice("::ffff:".length);
    if (isIP(v4) === 4) return isPrivateOrDisallowedIpv4(v4);
  }
  const firstHextet = normalized.split(":")[0] ?? "";
  if (firstHextet.startsWith("fc") || firstHextet.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(firstHextet)) return true;
  return false;
}

function validatePublicHttpsEndpointUrl(
  urlString: unknown,
): { ok: true } | { ok: false; reason: string } {
  if (!isNonEmptyString(urlString)) {
    return { ok: false, reason: "endpointUrl must be a non-empty HTTPS URL" };
  }
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return { ok: false, reason: "endpointUrl is not a valid URL" };
  }
  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `endpointUrl protocol must be https:, got ${parsed.protocol}`,
    };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata.google.internal"
  ) {
    return {
      ok: false,
      reason: `endpointUrl hostname is disallowed: ${hostname}`,
    };
  }
  const ipKind = isIP(hostname);
  if (ipKind === 4 && isPrivateOrDisallowedIpv4(hostname)) {
    return {
      ok: false,
      reason: `endpointUrl IPv4 address is non-public: ${hostname}`,
    };
  }
  if (ipKind === 6 && isPrivateOrDisallowedIpv6(hostname)) {
    return {
      ok: false,
      reason: `endpointUrl IPv6 address is non-public: ${hostname}`,
    };
  }
  return { ok: true };
}

function scanForProhibitedContent(
  value: unknown,
  currentPath: string,
  layer: "common" | EvidenceLayer,
  rejections: EvidenceRejection[],
): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    if (
      TAIWAN_MOBILE_RE.test(value) ||
      RAW_BEARER_RE.test(value) ||
      WEBHOOK_SECRET_RE.test(value) ||
      QUERY_ARTIFACT_RE.test(value)
    ) {
      rejections.push({
        code: "prohibited_pii_or_secret_detected",
        layer,
        path: currentPath,
        message:
          "Evidence contains unredacted PII, credential, secret, or handoff artifact",
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      scanForProhibitedContent(
        item,
        `${currentPath}[${index}]`,
        layer,
        rejections,
      ),
    );
    return;
  }
  if (typeof value === "object") {
    for (const [key, entryValue] of Object.entries(
      value as Record<string, unknown>,
    )) {
      const lowerKey = key.toLowerCase();
      if (PROHIBITED_OBJECT_KEYS.has(lowerKey)) {
        rejections.push({
          code: "prohibited_pii_or_secret_detected",
          layer,
          path: `${currentPath}.${key}`,
          message: `Prohibited PII/secret field "${key}" is forbidden in evidence/payload`,
        });
      }
      scanForProhibitedContent(
        entryValue,
        `${currentPath}.${key}`,
        layer,
        rejections,
      );
    }
  }
}

function validateWirePayloadAllowlist(
  wirePayload: LayerBDeliveryRecord["wirePayload"],
  recordIndex: number,
  rejections: EvidenceRejection[],
): void {
  const pathPrefix = `layerB.deliveries[${recordIndex}].wirePayload.data`;
  const data = wirePayload?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: pathPrefix,
      message: "wirePayload.data must be an object",
    });
    return;
  }
  for (const key of Object.keys(data)) {
    if (!ALLOWED_WIRE_DATA_KEYS.has(key)) {
      rejections.push({
        code: "wire_payload_field_not_allowlisted",
        layer: "B",
        path: `${pathPrefix}.${key}`,
        message: `Wire payload field "${key}" is outside SA/SD §6 allowlist`,
      });
    }
  }
  if (data.schema_version !== PARTNER_NOTIFICATION_SCHEMA_VERSION) {
    rejections.push({
      code: "wire_payload_schema_version_invalid",
      layer: "B",
      path: `${pathPrefix}.schema_version`,
      message: `wirePayload.data.schema_version must equal "${PARTNER_NOTIFICATION_SCHEMA_VERSION}"`,
    });
  }
  if (!data.recipient || typeof data.recipient !== "object") {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${pathPrefix}.recipient`,
      message: "wirePayload.data.recipient is required",
    });
  } else {
    const recipientKeys = Object.keys(data.recipient);
    if (
      recipientKeys.length !== 1 ||
      recipientKeys[0] !== "partner_user_ref" ||
      !isNonEmptyString(data.recipient.partner_user_ref)
    ) {
      rejections.push({
        code: "wire_payload_field_not_allowlisted",
        layer: "B",
        path: `${pathPrefix}.recipient`,
        message:
          "wirePayload.data.recipient must contain only non-empty partner_user_ref",
      });
    }
  }
  if (!data.navigation || typeof data.navigation !== "object") {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${pathPrefix}.navigation`,
      message: "wirePayload.data.navigation is required",
    });
  } else {
    const navKeys = Object.keys(data.navigation);
    if (
      navKeys.some((k) => k !== "type" && k !== "ride_ref") ||
      data.navigation.type !== "ride" ||
      !isNonEmptyString(data.navigation.ride_ref)
    ) {
      rejections.push({
        code: "wire_payload_field_not_allowlisted",
        layer: "B",
        path: `${pathPrefix}.navigation`,
        message:
          "wirePayload.data.navigation must contain only { type: 'ride', ride_ref }",
      });
    }
  }
  if (data.eta !== undefined) {
    if (
      !data.eta ||
      typeof data.eta !== "object" ||
      Object.keys(data.eta).some((k) => k !== "minutes" && k !== "as_of") ||
      typeof data.eta.minutes !== "number" ||
      !Number.isFinite(data.eta.minutes) ||
      !isNonEmptyString(data.eta.as_of)
    ) {
      rejections.push({
        code: "wire_payload_field_not_allowlisted",
        layer: "B",
        path: `${pathPrefix}.eta`,
        message: "wirePayload.data.eta must contain only { minutes, as_of }",
      });
    }
  }
}

function checkProvenanceAndSha(
  bundle: LivePushAcceptanceBundle,
  options: EvaluateEvidenceOptions,
  rejections: EvidenceRejection[],
  missingRequirements: string[],
): { candidateSha: string; deployedSha: string } {
  if (bundle.isSynthetic === true) {
    rejections.push({
      code: "synthetic_evidence_not_live",
      layer: "common",
      path: "isSynthetic",
      message:
        "Synthetic offline fixtures cannot be treated as live acceptance evidence",
    });
  }
  if (
    bundle.verificationLevel === "controlled_receiver_verified" ||
    bundle.evidenceSource === "controlled_receiver" ||
    bundle.layerB?.authorization?.isControlledReceiver === true ||
    bundle.layerB?.authorization?.operatorOwnedEndpoint === true
  ) {
    rejections.push({
      code: "controlled_receiver_cannot_substitute_live",
      layer: "common",
      path: "evidenceSource",
      message:
        "Layer A controlled receiver or operator-owned endpoint cannot substitute for B/C",
    });
  } else if (bundle.evidenceSource !== "live_authorized") {
    rejections.push({
      code: "synthetic_evidence_not_live",
      layer: "common",
      path: "evidenceSource",
      message: `evidenceSource must be "live_authorized", received ${String(bundle.evidenceSource ?? "undefined")}`,
    });
  }

  const baseSha = bundle.baseSha;
  const candidateSha = bundle.candidateSha;
  const deployedSha = bundle.deployedSha;

  if (
    !isNonEmptyString(baseSha) ||
    !isNonEmptyString(candidateSha) ||
    !isNonEmptyString(deployedSha)
  ) {
    missingRequirements.push("live_candidate_sha");
  } else {
    if (!FULL_SHA_RE.test(baseSha)) {
      rejections.push({
        code: "invalid_sha_format",
        layer: "common",
        path: "baseSha",
        message: "baseSha must be a full 40-char lowercase git SHA",
      });
    }
    if (!FULL_SHA_RE.test(candidateSha)) {
      rejections.push({
        code: "invalid_sha_format",
        layer: "common",
        path: "candidateSha",
        message: "candidateSha must be a full 40-char lowercase git SHA",
      });
    }
    if (!FULL_SHA_RE.test(deployedSha)) {
      rejections.push({
        code: "invalid_sha_format",
        layer: "common",
        path: "deployedSha",
        message: "deployedSha must be a full 40-char lowercase git SHA",
      });
    }
    if (
      FULL_SHA_RE.test(candidateSha) &&
      FULL_SHA_RE.test(deployedSha) &&
      candidateSha !== deployedSha
    ) {
      rejections.push({
        code: "candidate_deployed_sha_mismatch",
        layer: "common",
        path: "deployedSha",
        message: `candidateSha (${candidateSha}) does not match deployedSha (${deployedSha})`,
      });
    }
  }

  if (options.expectedCandidateSha !== undefined) {
    if (!FULL_SHA_RE.test(options.expectedCandidateSha)) {
      rejections.push({
        code: "invalid_sha_format",
        layer: "common",
        path: "expectedCandidateSha",
        message:
          "Expected candidate SHA must be a full 40-char lowercase git SHA",
      });
    } else if (
      (isNonEmptyString(candidateSha) &&
        candidateSha !== options.expectedCandidateSha) ||
      (isNonEmptyString(deployedSha) &&
        deployedSha !== options.expectedCandidateSha)
    ) {
      rejections.push({
        code: "candidate_sha_mismatch",
        layer: "common",
        path: "candidateSha",
        message: `Evidence SHA does not match expected candidate SHA ${options.expectedCandidateSha}`,
      });
    }
  }

  return {
    candidateSha: candidateSha ?? "",
    deployedSha: deployedSha ?? "",
  };
}

function validateExpectedNonDeliveries(
  records: LayerBExpectedNonDeliveryRecord[] | undefined,
  rejections: EvidenceRejection[],
): number {
  if (!records || records.length === 0) return 0;
  records.forEach((entry, index) => {
    const pathPrefix = `layerB.expectedNonDeliveries[${index}]`;
    if (entry.countedAsSuccess !== false) {
      rejections.push({
        code: "expected_non_delivery_misclassified",
        layer: "B",
        path: `${pathPrefix}.countedAsSuccess`,
        message:
          "Expected non-delivery (no_notification_channel) must never be counted as success",
      });
    }
    if (entry.fallbackUsed !== false) {
      rejections.push({
        code: "forbidden_fallback_used",
        layer: "B",
        path: `${pathPrefix}.fallbackUsed`,
        message:
          "First-party/Web Push fallback is forbidden for no_notification_channel orders",
      });
    }
    if (
      entry.channel !== "none" ||
      entry.failureReason !== "no_notification_channel" ||
      entry.retryDisposition !== "none" ||
      entry.outboxStatus !== "failed" ||
      entry.serviceResult !== "provider_not_configured" ||
      entry.receiptId !== null ||
      entry.deliveryStage !== null
    ) {
      rejections.push({
        code: "expected_non_delivery_misclassified",
        layer: "B",
        path: pathPrefix,
        message:
          "Expected non-delivery must keep channel=none, failureReason=no_notification_channel, retryDisposition=none, outboxStatus=failed, serviceResult=provider_not_configured, receiptId=null, deliveryStage=null",
      });
    }
  });
  return records.length;
}

export function evaluateLayerBEvidence(
  bundle: LivePushAcceptanceBundle | null | undefined,
  options: EvaluateEvidenceOptions = {},
): LayerEvaluationResult<LayerBProof> {
  if (!bundle || typeof bundle !== "object") {
    return {
      layer: "B",
      state: "unverified",
      passed: false,
      proof: null,
      missingRequirements: [...LIVE_PUSH_REQUIRED_ACCEPTANCE_KEYS.B],
      reasons: [],
    };
  }

  const rejections: EvidenceRejection[] = [];
  const missingRequirements: string[] = [];

  const { candidateSha, deployedSha } = checkProvenanceAndSha(
    bundle,
    options,
    rejections,
    missingRequirements,
  );
  scanForProhibitedContent(bundle, "bundle", "common", rejections);

  const layerB = bundle.layerB;
  const auth = layerB?.authorization;
  if (
    !layerB ||
    !auth ||
    auth.authorized !== true ||
    isPlaceholderApproval(auth.approvalRef) ||
    !isNonEmptyString(auth.partnerCode) ||
    !isNonEmptyString(auth.endpointCode) ||
    !isNonEmptyString(auth.entrySlug)
  ) {
    missingRequirements.push("authorized_partner_test_endpoint");
  }

  const expectedNonDeliveryCount = validateExpectedNonDeliveries(
    layerB?.expectedNonDeliveries,
    rejections,
  );

  const deliveries = layerB?.deliveries;
  if (!deliveries || deliveries.length === 0) {
    missingRequirements.push(
      "partner_endpoint_receipt_and_durable_outbox_evidence",
    );
  }

  const uniqueMissing = Array.from(new Set(missingRequirements));
  if (rejections.length > 0 && uniqueMissing.length > 0) {
    return {
      layer: "B",
      state: "rejected",
      passed: false,
      proof: null,
      missingRequirements: uniqueMissing,
      reasons: rejections,
    };
  }
  if (uniqueMissing.length > 0) {
    return {
      layer: "B",
      state: "unverified",
      passed: false,
      proof: null,
      missingRequirements: uniqueMissing,
      reasons: [],
    };
  }

  const resolvedAuth = auth!;
  const resolvedDeliveries = deliveries!;

  const urlCheck = validatePublicHttpsEndpointUrl(resolvedAuth.endpointUrl);
  if (!urlCheck.ok) {
    rejections.push({
      code: "endpoint_url_disallowed",
      layer: "B",
      path: "layerB.authorization.endpointUrl",
      message: urlCheck.reason,
    });
  }

  const binding = layerB!.bindingSnapshot;
  if (!binding) {
    rejections.push({
      code: "missing_binding_snapshot",
      layer: "B",
      path: "layerB.bindingSnapshot",
      message: "Layer B binding snapshot is required",
    });
  } else {
    if (binding.state !== "ready") {
      rejections.push({
        code: "binding_not_ready",
        layer: "B",
        path: "layerB.bindingSnapshot.state",
        message: `Binding state must be "ready", got "${binding.state}"`,
      });
    }
    if (
      binding.entryStatus !== "active" ||
      binding.webhookStatus !== "active"
    ) {
      rejections.push({
        code: "binding_target_inactive",
        layer: "B",
        path: "layerB.bindingSnapshot",
        message: "Both entryStatus and webhookStatus must be active",
      });
    }
    if (
      binding.entryTenantId !== binding.tenantId ||
      binding.webhookTenantId !== binding.tenantId ||
      binding.entryPartnerId !== binding.partnerId ||
      binding.entrySlug !== resolvedAuth.entrySlug
    ) {
      rejections.push({
        code: "binding_ownership_mismatch",
        layer: "B",
        path: "layerB.bindingSnapshot",
        message:
          "Entry, binding, and webhook tenant/partner/entrySlug ownership must match",
      });
    }
    if (!Number.isSafeInteger(binding.version) || binding.version < 1) {
      rejections.push({
        code: "binding_version_invalid",
        layer: "B",
        path: "layerB.bindingSnapshot.version",
        message: "bindingSnapshot.version must be a positive integer",
      });
    }
    if (
      !isNonEmptyString(binding.validatedEndpointFingerprint) ||
      binding.validatedEndpointFingerprint !==
        binding.currentEndpointFingerprint
    ) {
      rejections.push({
        code: "endpoint_fingerprint_mismatch",
        layer: "B",
        path: "layerB.bindingSnapshot.validatedEndpointFingerprint",
        message:
          "validatedEndpointFingerprint must match currentEndpointFingerprint",
      });
    }
    if (
      binding.contractTestEvent !== PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT ||
      binding.contractTestPassed !== true ||
      binding.contractTestBindingVersion !== binding.version
    ) {
      rejections.push({
        code: "contract_test_version_mismatch",
        layer: "B",
        path: "layerB.bindingSnapshot.contractTestBindingVersion",
        message: `Contract test (${PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT}) must pass on the exact binding version`,
      });
    }

    if (
      !Array.isArray(binding.bindingEventTypes) ||
      binding.bindingEventTypes.length === 0 ||
      !Array.isArray(binding.endpointEvents) ||
      binding.endpointEvents.length === 0
    ) {
      rejections.push({
        code: "event_allowlist_empty",
        layer: "B",
        path: "layerB.bindingSnapshot",
        message:
          "bindingEventTypes and endpointEvents must both be non-empty allowlists",
      });
    } else {
      for (const internalEv of binding.bindingEventTypes) {
        if (
          internalEv.includes("*") ||
          !VALID_PARTNER_EVENT_TYPES.has(internalEv)
        ) {
          rejections.push({
            code: "event_allowlist_wildcard_or_invalid",
            layer: "B",
            path: "layerB.bindingSnapshot.bindingEventTypes",
            message: `Invalid or wildcard binding eventType "${internalEv}"`,
          });
          continue;
        }
        const expectedExternal =
          PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME[
            internalEv as PartnerPassengerEventType
          ];
        if (!binding.endpointEvents.includes(expectedExternal)) {
          rejections.push({
            code: "endpoint_event_allowlist_mismatch",
            layer: "B",
            path: "layerB.bindingSnapshot.endpointEvents",
            message: `endpointEvents is missing external event "${expectedExternal}" for "${internalEv}"`,
          });
        }
      }
      for (const extEv of binding.endpointEvents) {
        if (extEv.includes("*") || !VALID_EXTERNAL_EVENTS.has(extEv)) {
          rejections.push({
            code: "event_allowlist_wildcard_or_invalid",
            layer: "B",
            path: "layerB.bindingSnapshot.endpointEvents",
            message: `Invalid or wildcard endpoint event "${extEv}"`,
          });
        }
      }
    }

    if (!isNonEmptyString(binding.hmacSecretVersion)) {
      rejections.push({
        code: "hmac_secret_version_missing",
        layer: "B",
        path: "layerB.bindingSnapshot.hmacSecretVersion",
        message: "hmacSecretVersion is required",
      });
    }

    const policy = binding.retryPolicySnapshot;
    if (
      !policy ||
      !Number.isSafeInteger(policy.maxAttempts) ||
      policy.maxAttempts < 1 ||
      policy.initialBackoffSeconds <= 0 ||
      policy.backoffMultiplier < 1 ||
      policy.maxBackoffSeconds < policy.initialBackoffSeconds ||
      policy.attemptTimeoutMs <= 0 ||
      policy.attemptTimeoutMs > PARTNER_NOTIFICATION_ATTEMPT_TIMEOUT_MS ||
      policy.maxAckBodyBytes <= 0 ||
      policy.maxAckBodyBytes > PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES
    ) {
      rejections.push({
        code: "retry_policy_snapshot_invalid",
        layer: "B",
        path: "layerB.bindingSnapshot.retryPolicySnapshot",
        message:
          "retryPolicySnapshot violates platform timeout (10s) or ack body (4 KiB) bounds",
      });
    }
  }

  const seenReceiptOwnership = new Map<
    string,
    { outboxId: string; deliveryId: string }
  >();
  const seenOrderSequences = new Map<string, string>();
  const seenDeliveryPayloadHash = new Map<
    string,
    { hash: string; receiptId: string }
  >();
  const verifiedReceiptIds = new Set<string>();
  let latestAcceptedMs = 0;

  resolvedDeliveries.forEach((record, index) => {
    const pathPrefix = `layerB.deliveries[${index}]`;
    if (
      record.channel === "none" ||
      record.failureReason === "no_notification_channel"
    ) {
      rejections.push({
        code: "expected_non_delivery_counted_as_success",
        layer: "B",
        path: pathPrefix,
        message:
          "no_notification_channel record must not appear in accepted deliveries",
      });
      return;
    }

    if (
      record.candidateSha !== candidateSha ||
      record.deployedSha !== deployedSha
    ) {
      rejections.push({
        code: "record_sha_mismatch",
        layer: "B",
        path: `${pathPrefix}.candidateSha`,
        message:
          "Delivery record SHA does not match bundle candidateSha/deployedSha",
      });
    }

    if (record.notificationId !== record.outboxId) {
      rejections.push({
        code: "notification_outbox_id_mismatch",
        layer: "B",
        path: `${pathPrefix}.notificationId`,
        message: "notificationId must equal outboxId",
      });
    }

    if (
      !Number.isSafeInteger(record.eventSequence) ||
      record.eventSequence < 1
    ) {
      rejections.push({
        code: "invalid_event_sequence",
        layer: "B",
        path: `${pathPrefix}.eventSequence`,
        message: "eventSequence must be a positive safe integer",
      });
    } else {
      const seqKey = `${record.orderId}:${record.eventSequence}`;
      const existingOutboxForSeq = seenOrderSequences.get(seqKey);
      if (existingOutboxForSeq && existingOutboxForSeq !== record.outboxId) {
        rejections.push({
          code: "duplicate_event_sequence",
          layer: "B",
          path: `${pathPrefix}.eventSequence`,
          message: `Order ${record.orderId} reused eventSequence ${record.eventSequence} across distinct outbox rows`,
        });
      } else {
        seenOrderSequences.set(seqKey, record.outboxId);
      }
    }

    if (!SHA256_HEX_RE.test(record.wirePayloadHash)) {
      rejections.push({
        code: "invalid_wire_payload_hash",
        layer: "B",
        path: `${pathPrefix}.wirePayloadHash`,
        message: "wirePayloadHash must be a 64-char SHA-256 hex digest",
      });
    }

    if (!VALID_PARTNER_EVENT_TYPES.has(record.eventType)) {
      rejections.push({
        code: "invalid_event_type",
        layer: "B",
        path: `${pathPrefix}.eventType`,
        message: `Unknown partner passenger eventType "${record.eventType}"`,
      });
    } else {
      const expectedWire =
        PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME[
          record.eventType as PartnerPassengerEventType
        ];
      if (
        record.wireEvent !== expectedWire ||
        record.wirePayload?.event !== expectedWire
      ) {
        rejections.push({
          code: "wire_event_mismatch",
          layer: "B",
          path: `${pathPrefix}.wireEvent`,
          message: `wireEvent must equal "${expectedWire}" for "${record.eventType}"`,
        });
      }
      if (binding) {
        if (!binding.bindingEventTypes.includes(record.eventType)) {
          rejections.push({
            code: "event_not_in_binding_allowlist",
            layer: "B",
            path: `${pathPrefix}.eventType`,
            message: `Event "${record.eventType}" is not in binding.bindingEventTypes`,
          });
        }
        if (!binding.endpointEvents.includes(expectedWire)) {
          rejections.push({
            code: "event_not_in_endpoint_allowlist",
            layer: "B",
            path: `${pathPrefix}.wireEvent`,
            message: `Wire event "${expectedWire}" is not in binding.endpointEvents`,
          });
        }
      }
    }

    if (binding) {
      if (
        record.entrySlug !== binding.entrySlug ||
        record.tenantId !== binding.tenantId ||
        record.partnerId !== binding.partnerId
      ) {
        rejections.push({
          code: "delivery_binding_scope_mismatch",
          layer: "B",
          path: pathPrefix,
          message:
            "Delivery entrySlug/tenantId/partnerId must match bindingSnapshot",
        });
      }
    }

    validateWirePayloadAllowlist(record.wirePayload, index, rejections);
    if (record.wirePayload?.data) {
      if (
        record.wirePayload.data.notification_id !== record.notificationId ||
        record.wirePayload.data.partner_entry_slug !== record.entrySlug ||
        record.wirePayload.data.ride_ref !== record.rideRef ||
        record.wirePayload.data.event_sequence !== record.eventSequence
      ) {
        rejections.push({
          code: "wire_payload_correlation_mismatch",
          layer: "B",
          path: `${pathPrefix}.wirePayload.data`,
          message: "wirePayload.data identifiers do not match delivery record",
        });
      }
    }

    if (!ELIGIBLE_ACK_HTTP_STATUSES.has(record.http.status)) {
      rejections.push({
        code: "http_status_not_eligible",
        layer: "B",
        path: `${pathPrefix}.http.status`,
        message: `HTTP status must be 200, 201, or 202, got ${record.http.status}`,
      });
    }
    if (
      record.http.redirectFollowed !== false ||
      record.http.dnsResolvedPrivateIp !== false
    ) {
      rejections.push({
        code: "transport_security_violation",
        layer: "B",
        path: `${pathPrefix}.http`,
        message: "HTTP redirects and private DNS resolutions are forbidden",
      });
    }
    if (record.http.hmacVerified !== true) {
      rejections.push({
        code: "hmac_verification_failed",
        layer: "B",
        path: `${pathPrefix}.http.hmacVerified`,
        message: "HMAC-SHA256 verification must pass",
      });
    }
    if (
      record.http.ackBodyBytes <= 0 ||
      record.http.ackBodyBytes > PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES
    ) {
      rejections.push({
        code: "ack_body_size_invalid",
        layer: "B",
        path: `${pathPrefix}.http.ackBodyBytes`,
        message: `ACK body bytes must be in 1..${PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES}`,
      });
    }

    const ack = record.ack;
    if (
      ack.schema_version !== undefined &&
      ack.schema_version !== PARTNER_NOTIFICATION_SCHEMA_VERSION
    ) {
      rejections.push({
        code: "ack_schema_version_invalid",
        layer: "B",
        path: `${pathPrefix}.ack.schema_version`,
        message: `partner_ack_v1 schema_version must be omitted or "${PARTNER_NOTIFICATION_SCHEMA_VERSION}"`,
      });
    }
    if (
      ack.notification_id !== record.notificationId ||
      ack.delivery_id !== record.deliveryId ||
      ack.partner_entry_slug !== record.entrySlug
    ) {
      rejections.push({
        code: "ack_identity_mismatch",
        layer: "B",
        path: `${pathPrefix}.ack`,
        message:
          "ACK notification_id, delivery_id, and partner_entry_slug must match request",
      });
    }
    if (
      !(PARTNER_NOTIFICATION_ACK_STATUSES as readonly string[]).includes(
        ack.status,
      )
    ) {
      rejections.push({
        code: "ack_status_invalid",
        layer: "B",
        path: `${pathPrefix}.ack.status`,
        message: `ACK status must be accepted or duplicate, got "${ack.status}"`,
      });
    }
    if (!isNonEmptyString(ack.receipt_id)) {
      rejections.push({
        code: "ack_receipt_missing",
        layer: "B",
        path: `${pathPrefix}.ack.receipt_id`,
        message: "ACK receipt_id must be a non-empty string",
      });
    } else if (
      isSyntheticReceiptId(
        ack.receipt_id,
        record.outboxId,
        record.notificationId,
      )
    ) {
      rejections.push({
        code: "synthetic_receipt_id_forbidden",
        layer: "B",
        path: `${pathPrefix}.ack.receipt_id`,
        message: `Synthetic receipt_id "${ack.receipt_id}" is forbidden`,
      });
    } else {
      const priorOwner = seenReceiptOwnership.get(ack.receipt_id);
      if (
        priorOwner &&
        (priorOwner.outboxId !== record.outboxId ||
          priorOwner.deliveryId !== record.deliveryId)
      ) {
        rejections.push({
          code: "duplicate_receipt_id_reused",
          layer: "B",
          path: `${pathPrefix}.ack.receipt_id`,
          message: `receipt_id "${ack.receipt_id}" was reused across distinct notifications`,
        });
      } else {
        seenReceiptOwnership.set(ack.receipt_id, {
          outboxId: record.outboxId,
          deliveryId: record.deliveryId,
        });
      }

      const priorAttempt = seenDeliveryPayloadHash.get(record.deliveryId);
      if (priorAttempt) {
        if (priorAttempt.hash !== record.wirePayloadHash) {
          rejections.push({
            code: "retry_payload_hash_mismatch",
            layer: "B",
            path: `${pathPrefix}.wirePayloadHash`,
            message:
              "Retry attempt mutated wirePayloadHash for identical deliveryId",
          });
        }
        if (priorAttempt.receiptId !== ack.receipt_id) {
          rejections.push({
            code: "duplicate_receipt_id_mismatch",
            layer: "B",
            path: `${pathPrefix}.ack.receipt_id`,
            message: "Retry attempt returned a different receipt_id",
          });
        }
      } else {
        seenDeliveryPayloadHash.set(record.deliveryId, {
          hash: record.wirePayloadHash,
          receiptId: ack.receipt_id,
        });
      }
      verifiedReceiptIds.add(ack.receipt_id);
    }

    if (ack.status === "duplicate" && record.outbox.attemptCount < 2) {
      rejections.push({
        code: "unexpected_duplicate_on_first_attempt",
        layer: "B",
        path: `${pathPrefix}.ack.status`,
        message: "ACK status 'duplicate' requires outbox.attemptCount >= 2",
      });
    }

    const expectedTarget = PARTNER_NOTIFICATION_DELIVERY_TARGETS[0];
    const expectedDownstream = PARTNER_NOTIFICATION_DOWNSTREAM_STATUSES[0];
    const outbox = record.outbox;
    const maxAttempts =
      binding?.retryPolicySnapshot.maxAttempts ?? Number.MAX_SAFE_INTEGER;
    if (
      outbox.outboxId !== record.outboxId ||
      outbox.status !== "delivered" ||
      !Number.isSafeInteger(outbox.attemptCount) ||
      outbox.attemptCount < 1 ||
      outbox.attemptCount > maxAttempts ||
      outbox.partnerNotification.deliveryTarget !== expectedTarget ||
      outbox.partnerNotification.deliveryStage !== "partner_accepted" ||
      outbox.partnerNotification.downstreamStatus !== expectedDownstream ||
      outbox.partnerNotification.receiptId !== ack.receipt_id ||
      outbox.partnerNotification.failureReason !== null ||
      outbox.partnerNotification.retryDisposition !== "none"
    ) {
      rejections.push({
        code: "outbox_readback_mismatch",
        layer: "B",
        path: `${pathPrefix}.outbox`,
        message:
          "Outbox durable readback does not match partner_accepted contract",
      });
    }

    const ctx = record.deliveryContext;
    if (
      ctx.outboxId !== record.outboxId ||
      ctx.deliveryId !== record.deliveryId ||
      ctx.orderId !== record.orderId ||
      ctx.entrySlug !== record.entrySlug ||
      (binding &&
        (ctx.bindingId !== binding.bindingId ||
          ctx.bindingVersion !== binding.version ||
          ctx.endpointFingerprint !== binding.validatedEndpointFingerprint)) ||
      ctx.eventSequence !== record.eventSequence ||
      ctx.wirePayloadHash !== record.wirePayloadHash ||
      ctx.deliveryTarget !== expectedTarget ||
      ctx.deliveryStage !== "partner_accepted" ||
      ctx.downstreamStatus !== expectedDownstream ||
      ctx.receiptId !== ack.receipt_id ||
      ctx.deliveredAtUtc !== outbox.deliveredAtUtc
    ) {
      rejections.push({
        code: "delivery_context_readback_mismatch",
        layer: "B",
        path: `${pathPrefix}.deliveryContext`,
        message:
          "delivery_contexts row does not match binding, hash, sequence, or receipt_id",
      });
    }

    const receiptRow = record.pushDeliveryReceipt;
    if (
      receiptRow.outboxId !== record.outboxId ||
      !isNonEmptyString(receiptRow.localReceiptRowId) ||
      receiptRow.providerAckState !== "provider_acknowledged" ||
      receiptRow.providerMessageRef !== ack.receipt_id
    ) {
      rejections.push({
        code: "push_receipt_provider_ref_mismatch",
        layer: "B",
        path: `${pathPrefix}.pushDeliveryReceipt`,
        message:
          "V0099 push_delivery_receipts.provider_message_ref must equal partner receipt_id (never substitute local UUID)",
      });
    }

    if (
      record.claim.claimState !== "released" ||
      !Number.isSafeInteger(record.claim.fenceToken) ||
      record.claim.fenceToken < 1
    ) {
      rejections.push({
        code: "claim_fence_invalid",
        layer: "B",
        path: `${pathPrefix}.claim`,
        message: "Durable claim must be released with a positive fenceToken",
      });
    }

    if (
      record.serviceReadback &&
      record.serviceReadback.result !== "delivered"
    ) {
      rejections.push({
        code: "service_readback_not_delivered",
        layer: "B",
        path: `${pathPrefix}.serviceReadback.result`,
        message: "Service/history readback result must be delivered",
      });
    }

    const tOcc = parseUtcMs(record.timestamps.occurredAtUtc);
    const tQue = parseUtcMs(record.timestamps.queuedAtUtc);
    const tAtt = parseUtcMs(record.timestamps.firstAttemptAtUtc);
    const tAcc = parseUtcMs(record.timestamps.partnerAcceptedAtUtc);
    const tOutDel = parseUtcMs(outbox.deliveredAtUtc);
    if (
      tOcc === null ||
      tQue === null ||
      tAtt === null ||
      tAcc === null ||
      tOutDel === null ||
      !(tOcc <= tQue && tQue <= tAtt && tAtt <= tAcc && tOutDel >= tAtt)
    ) {
      rejections.push({
        code: "segmented_latency_timestamps_invalid",
        layer: "B",
        path: `${pathPrefix}.timestamps`,
        message:
          "Segmented timestamps must be valid UTC ISO and monotonic: occurred <= queued <= firstAttempt <= partnerAccepted (and deliveredAt >= firstAttempt)",
      });
    } else if (tAcc > latestAcceptedMs) {
      latestAcceptedMs = tAcc;
    }
  });

  if (rejections.length > 0) {
    return {
      layer: "B",
      state: "rejected",
      passed: false,
      proof: null,
      missingRequirements: [],
      reasons: rejections,
    };
  }

  return {
    layer: "B",
    state: "verified",
    passed: true,
    proof: {
      layer: "B",
      targetStatus: "partner_endpoint_verified",
      candidateSha,
      deployedSha,
      partnerCode: resolvedAuth.partnerCode,
      endpointCode: resolvedAuth.endpointCode,
      entrySlug: resolvedAuth.entrySlug,
      receiptIds: Array.from(verifiedReceiptIds),
      acceptedDeliveryCount: resolvedDeliveries.length,
      expectedNonDeliveryCount,
      verifiedAtUtc: new Date(latestAcceptedMs || Date.now()).toISOString(),
    },
    missingRequirements: [],
    reasons: [],
  };
}

const EXPECTED_HANDOFF_VIEWS: Record<
  LayerCClickHandoffRecord["latestOrderStatus"],
  LayerCClickHandoffRecord["landedView"]
> = {
  assigned: "trip",
  cancelled: "cancelled",
  completed: "receipt",
};

export function evaluateLayerCEvidence(
  bundle: LivePushAcceptanceBundle | null | undefined,
  options: EvaluateEvidenceOptions = {},
): LayerEvaluationResult<LayerCProof> {
  const layerBResult = evaluateLayerBEvidence(bundle, options);

  if (!bundle || typeof bundle !== "object") {
    return {
      layer: "C",
      state: "unverified",
      passed: false,
      proof: null,
      missingRequirements: [...LIVE_PUSH_REQUIRED_ACCEPTANCE_KEYS.C],
      reasons: [],
    };
  }

  const rejections: EvidenceRejection[] = [];
  const cMissing: string[] = [];

  if (
    !FULL_SHA_RE.test(bundle.candidateSha ?? "") ||
    !FULL_SHA_RE.test(bundle.deployedSha ?? "")
  ) {
    cMissing.push("live_candidate_sha");
  }

  const layerC = bundle.layerC;
  const auth = layerC?.authorization;
  if (
    !layerC ||
    !auth ||
    auth.authorized !== true ||
    isPlaceholderApproval(auth.approvalRef) ||
    !isNonEmptyString(auth.partnerCode) ||
    !isNonEmptyString(auth.endpointCode) ||
    !isNonEmptyString(auth.nativeAppVersion) ||
    !Array.isArray(auth.devices) ||
    auth.devices.length === 0
  ) {
    cMissing.push("authorized_test_device");
  }

  if (!layerC?.deviceDeliveries || layerC.deviceDeliveries.length === 0) {
    cMissing.push("device_delivery_evidence");
  }
  if (!layerC?.clickHandoffs || layerC.clickHandoffs.length === 0) {
    cMissing.push("native_notification_click_fresh_handoff_evidence");
  }

  const uniqueCMissing = Array.from(new Set(cMissing));

  if (layerBResult.state === "rejected") {
    return {
      layer: "C",
      state: "rejected",
      passed: false,
      proof: null,
      missingRequirements: uniqueCMissing,
      reasons: [
        {
          code: "layer_b_not_verified",
          layer: "C",
          path: "layerB",
          message: "Layer C cannot be verified when Layer B is rejected",
        },
        ...layerBResult.reasons,
      ],
    };
  }

  if (layerBResult.state === "unverified") {
    return {
      layer: "C",
      state: "unverified",
      passed: false,
      proof: null,
      missingRequirements: Array.from(
        new Set([...layerBResult.missingRequirements, ...uniqueCMissing]),
      ),
      reasons: [
        {
          code: "layer_b_not_verified",
          layer: "C",
          path: "layerB",
          message:
            "Layer C requires Layer B partner endpoint verification first",
        },
      ],
    };
  }

  if (uniqueCMissing.length > 0) {
    return {
      layer: "C",
      state: "unverified",
      passed: false,
      proof: null,
      missingRequirements: uniqueCMissing,
      reasons: [],
    };
  }

  const resolvedAuth = auth!;
  const layerBDeliveries = bundle.layerB!.deliveries!;
  const bProof = layerBResult.proof!;
  const deliveries = layerC!.deviceDeliveries!;
  const handoffs = layerC!.clickHandoffs!;

  if (
    resolvedAuth.partnerCode !== bProof.partnerCode ||
    resolvedAuth.endpointCode !== bProof.endpointCode
  ) {
    rejections.push({
      code: "layer_c_partner_endpoint_mismatch",
      layer: "C",
      path: "layerC.authorization",
      message:
        "Layer C partnerCode/endpointCode must match Layer B authorization",
    });
  }

  const supportedPlatforms = Array.from(
    new Set(resolvedAuth.supportedPlatforms),
  );
  const verifiedPlatforms = Array.from(new Set(resolvedAuth.verifiedPlatforms));
  if (
    supportedPlatforms.length === 0 ||
    supportedPlatforms.some((p) => p !== "ios" && p !== "android")
  ) {
    rejections.push({
      code: "supported_platforms_invalid",
      layer: "C",
      path: "layerC.authorization.supportedPlatforms",
      message: "supportedPlatforms must contain ios and/or android",
    });
  }
  if (
    verifiedPlatforms.length === 0 ||
    verifiedPlatforms.some((p) => !supportedPlatforms.includes(p))
  ) {
    rejections.push({
      code: "verified_platforms_invalid",
      layer: "C",
      path: "layerC.authorization.verifiedPlatforms",
      message:
        "verifiedPlatforms must be a non-empty subset of supportedPlatforms",
    });
  }
  if (
    supportedPlatforms.length === 1 &&
    !isNonEmptyString(resolvedAuth.singlePlatformLimitationNote)
  ) {
    rejections.push({
      code: "single_platform_limitation_note_missing",
      layer: "C",
      path: "layerC.authorization.singlePlatformLimitationNote",
      message:
        "Single-platform pilot must declare explicit unsupported-platform limitation note",
    });
  }
  if (
    supportedPlatforms.includes("ios") &&
    supportedPlatforms.includes("android") &&
    (!verifiedPlatforms.includes("ios") ||
      !verifiedPlatforms.includes("android"))
  ) {
    rejections.push({
      code: "missing_supported_platform_coverage",
      layer: "C",
      path: "layerC.authorization.verifiedPlatforms",
      message:
        "Dual-platform partner requires both iOS and Android verification",
    });
  }

  const deviceMap = new Map<string, LayerCDevice>();
  resolvedAuth.devices.forEach((device, index) => {
    if (
      !isNonEmptyString(device.deviceCode) ||
      !isNonEmptyString(device.osVersion) ||
      !isNonEmptyString(device.testResidentAccountCode)
    ) {
      rejections.push({
        code: "authorized_device_metadata_invalid",
        layer: "C",
        path: `layerC.authorization.devices[${index}]`,
        message:
          "Authorized device must include deviceCode, osVersion, and testResidentAccountCode",
      });
    } else {
      deviceMap.set(device.deviceCode, device);
    }
  });

  const bByNotificationAndReceipt = new Map<string, LayerBDeliveryRecord>();
  for (const bRec of layerBDeliveries) {
    bByNotificationAndReceipt.set(
      `${bRec.notificationId}:${bRec.ack.receipt_id}`,
      bRec,
    );
  }

  let hasBackgroundDelivery = false;
  let hasColdStartDelivery = false;
  const observedPlatforms = new Set<"ios" | "android">();
  const observedDeviceCodes = new Set<string>();
  const correlatedReceipts = new Set<string>();
  const verifiedDeviceDeliveriesByKey = new Map<
    string,
    LayerCDeviceDeliveryRecord
  >();
  let latestDeviceEventMs = 0;

  deliveries.forEach((rec, index) => {
    const pathPrefix = `layerC.deviceDeliveries[${index}]`;
    if (
      rec.candidateSha !== bProof.candidateSha ||
      rec.deployedSha !== bProof.deployedSha
    ) {
      rejections.push({
        code: "record_sha_mismatch",
        layer: "C",
        path: `${pathPrefix}.candidateSha`,
        message:
          "Layer C device delivery SHA does not match Layer B candidateSha/deployedSha",
      });
    }

    const correlatedB = bByNotificationAndReceipt.get(
      `${rec.notificationId}:${rec.receiptId}`,
    );
    if (
      !correlatedB ||
      correlatedB.deliveryId !== rec.deliveryId ||
      correlatedB.orderId !== rec.orderId ||
      correlatedB.rideRef !== rec.rideRef ||
      correlatedB.entrySlug !== rec.entrySlug
    ) {
      rejections.push({
        code: "device_delivery_uncorrelated_to_layer_b",
        layer: "C",
        path: pathPrefix,
        message:
          "Device delivery must correlate notificationId, deliveryId, receiptId, orderId, rideRef, and entrySlug to a verified Layer B delivery",
      });
    } else {
      correlatedReceipts.add(rec.receiptId);
      if (
        rec.partnerAcceptedAtUtc !== correlatedB.timestamps.partnerAcceptedAtUtc
      ) {
        rejections.push({
          code: "device_partner_timestamp_mismatch",
          layer: "C",
          path: `${pathPrefix}.partnerAcceptedAtUtc`,
          message:
            "partnerAcceptedAtUtc must match correlated Layer B delivery timestamp",
        });
      }
    }

    const device = deviceMap.get(rec.deviceCode);
    if (!device || device.platform !== rec.platform) {
      rejections.push({
        code: "unauthorized_device",
        layer: "C",
        path: `${pathPrefix}.deviceCode`,
        message: `Device "${rec.deviceCode}" (${rec.platform}) is not in authorized devices`,
      });
    } else if (device.notificationPermission !== "granted") {
      rejections.push({
        code: "notification_permission_denied",
        layer: "C",
        path: `${pathPrefix}.deviceCode`,
        message: `Device "${rec.deviceCode}" has OS notification permission denied`,
      });
    }

    if (
      rec.deliveryStage !== "device_received" ||
      !isNonEmptyString(rec.deviceObservationRef)
    ) {
      rejections.push({
        code: "device_delivery_stage_invalid",
        layer: "C",
        path: `${pathPrefix}.deliveryStage`,
        message:
          "Device delivery requires deliveryStage='device_received' and deviceObservationRef",
      });
    }

    const tPartnerAcc = parseUtcMs(rec.partnerAcceptedAtUtc);
    const tDevRec = parseUtcMs(rec.deviceReceivedAtUtc);
    if (tPartnerAcc === null || tDevRec === null || tDevRec < tPartnerAcc) {
      rejections.push({
        code: "device_timestamp_invalid",
        layer: "C",
        path: `${pathPrefix}.deviceReceivedAtUtc`,
        message:
          "deviceReceivedAtUtc must be valid UTC ISO and >= partnerAcceptedAtUtc",
      });
    } else if (tDevRec > latestDeviceEventMs) {
      latestDeviceEventMs = tDevRec;
    }

    if (rec.appState === "background") hasBackgroundDelivery = true;
    if (rec.appState === "cold_start") hasColdStartDelivery = true;
    observedPlatforms.add(rec.platform);
    observedDeviceCodes.add(rec.deviceCode);
    verifiedDeviceDeliveriesByKey.set(
      `${rec.notificationId}:${rec.receiptId}:${rec.deviceCode}:${rec.appState}`,
      rec,
    );
  });

  if (!hasBackgroundDelivery) {
    rejections.push({
      code: "missing_background_delivery_evidence",
      layer: "C",
      path: "layerC.deviceDeliveries",
      message:
        "Layer C requires at least one background device delivery record",
    });
  }
  if (!hasColdStartDelivery) {
    rejections.push({
      code: "missing_cold_start_delivery_evidence",
      layer: "C",
      path: "layerC.deviceDeliveries",
      message:
        "Layer C requires at least one cold_start device delivery record",
    });
  }
  for (const requiredPlatform of supportedPlatforms) {
    if (!observedPlatforms.has(requiredPlatform)) {
      rejections.push({
        code: "missing_supported_platform_coverage",
        layer: "C",
        path: "layerC.deviceDeliveries",
        message: `Missing actual device delivery evidence for supported platform "${requiredPlatform}"`,
      });
    }
  }

  const dedupes = layerC!.dedupeVerifications;
  if (!dedupes || dedupes.length === 0) {
    rejections.push({
      code: "missing_device_dedupe_verification",
      layer: "C",
      path: "layerC.dedupeVerifications",
      message: "Layer C requires resend deduplication verification on device",
    });
  } else {
    dedupes.forEach((dedupe, index) => {
      const pathPrefix = `layerC.dedupeVerifications[${index}]`;
      if (dedupe.resendAttemptCount < 2) {
        rejections.push({
          code: "invalid_dedupe_attempt_count",
          layer: "C",
          path: `${pathPrefix}.resendAttemptCount`,
          message:
            "Deduplication verification requires resendAttemptCount >= 2",
        });
      }
      if (dedupe.renderedCountOnDevice !== 1) {
        rejections.push({
          code: "duplicate_notification_rendered_on_device",
          layer: "C",
          path: `${pathPrefix}.renderedCountOnDevice`,
          message: `Expected exactly 1 rendered notification on device, observed ${dedupe.renderedCountOnDevice}`,
        });
      }
      const matchesDelivery = deliveries.some(
        (d) =>
          d.notificationId === dedupe.notificationId &&
          d.deviceCode === dedupe.deviceCode,
      );
      if (!matchesDelivery) {
        rejections.push({
          code: "dedupe_uncorrelated_to_device_delivery",
          layer: "C",
          path: pathPrefix,
          message: "Dedupe verification must match a verified device delivery",
        });
      }
    });
  }

  let hasBackgroundClick = false;
  let hasColdStartClick = false;

  handoffs.forEach((handoff, index) => {
    const pathPrefix = `layerC.clickHandoffs[${index}]`;
    if (
      handoff.candidateSha !== bProof.candidateSha ||
      handoff.deployedSha !== bProof.deployedSha
    ) {
      rejections.push({
        code: "record_sha_mismatch",
        layer: "C",
        path: `${pathPrefix}.candidateSha`,
        message:
          "Click handoff SHA does not match Layer B candidateSha/deployedSha",
      });
    }

    const matchedDelivery = verifiedDeviceDeliveriesByKey.get(
      `${handoff.notificationId}:${handoff.receiptId}:${handoff.deviceCode}:${handoff.appState}`,
    );
    if (
      !matchedDelivery ||
      matchedDelivery.orderId !== handoff.orderId ||
      matchedDelivery.rideRef !== handoff.rideRef ||
      matchedDelivery.entrySlug !== handoff.entrySlug
    ) {
      rejections.push({
        code: "click_handoff_uncorrelated_to_device_delivery",
        layer: "C",
        path: pathPrefix,
        message: "Click handoff must correlate to a verified device delivery",
      });
    } else {
      const tDevRec = parseUtcMs(matchedDelivery.deviceReceivedAtUtc);
      const tClick = parseUtcMs(handoff.clickedAtUtc);
      const tOpen = parseUtcMs(handoff.openedAtUtc);
      if (
        tDevRec === null ||
        tClick === null ||
        tOpen === null ||
        !(tDevRec <= tClick && tClick <= tOpen)
      ) {
        rejections.push({
          code: "click_handoff_timestamp_invalid",
          layer: "C",
          path: pathPrefix,
          message:
            "Timestamps must satisfy deviceReceivedAtUtc <= clickedAtUtc <= openedAtUtc",
        });
      } else if (tOpen > latestDeviceEventMs) {
        latestDeviceEventMs = tOpen;
      }
    }

    const expectedResolveEndpoint = `/api/partner/entries/${handoff.entrySlug}/notification-navigation/resolve`;
    if (
      handoff.resolveEndpoint !== expectedResolveEndpoint ||
      handoff.resolveHttpStatus !== 200
    ) {
      rejections.push({
        code: "resolve_endpoint_invalid",
        layer: "C",
        path: `${pathPrefix}.resolveEndpoint`,
        message: `Resolve must target ${expectedResolveEndpoint} and return 200`,
      });
    }
    if (
      handoff.handoffTtlSeconds <= 0 ||
      handoff.handoffTtlSeconds > 120 ||
      handoff.singleUse !== true ||
      handoff.freshHttpOnlySessionIssued !== true ||
      handoff.stalePayloadIgnored !== true ||
      handoff.handoffArtifactRedacted !== true
    ) {
      rejections.push({
        code: "fresh_handoff_security_invariant_failed",
        layer: "C",
        path: pathPrefix,
        message:
          "Fresh handoff requires singleUse=true, TTL<=120s, freshHttpOnlySessionIssued=true, stalePayloadIgnored=true, handoffArtifactRedacted=true",
      });
    }
    if (
      EXPECTED_HANDOFF_VIEWS[handoff.latestOrderStatus] !== handoff.landedView
    ) {
      rejections.push({
        code: "invalid_handoff_landing_view",
        layer: "C",
        path: `${pathPrefix}.landedView`,
        message: `Order status "${handoff.latestOrderStatus}" must land on "${EXPECTED_HANDOFF_VIEWS[handoff.latestOrderStatus]}", got "${handoff.landedView}"`,
      });
    }
    if (
      handoff.replayRejected?.getNavigationStatus !== 403 ||
      handoff.replayRejected?.postSessionExchangeStatus !== 409
    ) {
      rejections.push({
        code: "handoff_replay_not_rejected",
        layer: "C",
        path: `${pathPrefix}.replayRejected`,
        message:
          "Consumed handoff replay must return GET 403 and POST exchange 409",
      });
    }

    if (handoff.appState === "background") hasBackgroundClick = true;
    if (handoff.appState === "cold_start") hasColdStartClick = true;
  });

  if (!hasBackgroundClick) {
    rejections.push({
      code: "missing_background_click_handoff",
      layer: "C",
      path: "layerC.clickHandoffs",
      message:
        "Layer C requires at least one background click fresh handoff record",
    });
  }
  if (!hasColdStartClick) {
    rejections.push({
      code: "missing_cold_start_click_handoff",
      layer: "C",
      path: "layerC.clickHandoffs",
      message:
        "Layer C requires at least one cold_start click fresh handoff record",
    });
  }

  const neg = layerC!.negativeSecurity;
  if (!neg) {
    rejections.push({
      code: "missing_negative_security_matrix",
      layer: "C",
      path: "layerC.negativeSecurity",
      message: "C-4 negative security matrix is required",
    });
  } else {
    if (
      !neg.logoutRevoked ||
      neg.logoutRevoked.httpStatus !== 403 ||
      neg.logoutRevoked.sessionCleared !== true ||
      neg.logoutRevoked.autoCreatedOrder !== false ||
      neg.logoutRevoked.orderEnumerated !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.logoutRevoked",
        message:
          "logoutRevoked must return 403, clear session, and avoid order creation/enumeration",
      });
    }
    if (
      !neg.accountSwitch ||
      neg.accountSwitch.httpStatus !== 403 ||
      neg.accountSwitch.existingSessionUnchanged !== true ||
      neg.accountSwitch.autoCreatedOrder !== false ||
      neg.accountSwitch.orderEnumerated !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.accountSwitch",
        message:
          "accountSwitch must return 403, keep existing session intact, and avoid order creation/enumeration",
      });
    }
    if (
      !neg.wrongEntrySlug ||
      neg.wrongEntrySlug.httpStatus !== 403 ||
      neg.wrongEntrySlug.existingSessionUnchanged !== true ||
      neg.wrongEntrySlug.autoCreatedOrder !== false ||
      neg.wrongEntrySlug.orderEnumerated !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.wrongEntrySlug",
        message:
          "wrongEntrySlug must return 403, keep existing session intact, and avoid order creation/enumeration",
      });
    }
    if (
      !neg.replayConsumedArtifact ||
      neg.replayConsumedArtifact.getNavigationStatus !== 403 ||
      neg.replayConsumedArtifact.postSessionExchangeStatus !== 409 ||
      neg.replayConsumedArtifact.autoCreatedOrder !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.replayConsumedArtifact",
        message:
          "replayConsumedArtifact must return GET 403 / POST 409 with autoCreatedOrder=false",
      });
    }
    if (
      !neg.expiredArtifact ||
      neg.expiredArtifact.getNavigationStatus !== 403 ||
      neg.expiredArtifact.postSessionExchangeStatus !== 410 ||
      neg.expiredArtifact.autoCreatedOrder !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.expiredArtifact",
        message:
          "expiredArtifact must return GET 403 / POST 410 with autoCreatedOrder=false",
      });
    }
    if (
      neg.expiredWebViewSessionWithAuthenticatedPartner &&
      (neg.expiredWebViewSessionWithAuthenticatedPartner.resolveHttpStatus !==
        200 ||
        neg.expiredWebViewSessionWithAuthenticatedPartner
          .freshHttpOnlySessionIssued !== true)
    ) {
      rejections.push({
        code: "expired_webview_session_handoff_failed",
        layer: "C",
        path: "layerC.negativeSecurity.expiredWebViewSessionWithAuthenticatedPartner",
        message:
          "Authenticated partner with expired WebView session must issue fresh HttpOnly session",
      });
    }
  }

  if (rejections.length > 0) {
    return {
      layer: "C",
      state: "rejected",
      passed: false,
      proof: null,
      missingRequirements: [],
      reasons: rejections,
    };
  }

  return {
    layer: "C",
    state: "verified",
    passed: true,
    proof: {
      layer: "C",
      targetStatus: "pilot_ready",
      candidateSha: bProof.candidateSha,
      deployedSha: bProof.deployedSha,
      partnerCode: resolvedAuth.partnerCode,
      endpointCode: resolvedAuth.endpointCode,
      nativeAppVersion: resolvedAuth.nativeAppVersion,
      verifiedPlatforms,
      deviceCodes: Array.from(observedDeviceCodes),
      correlatedReceiptIds: Array.from(correlatedReceipts),
      verifiedAtUtc: new Date(latestDeviceEventMs || Date.now()).toISOString(),
    },
    missingRequirements: [],
    reasons: [],
  };
}

export function evaluateLivePushAcceptanceBundle(
  bundle: LivePushAcceptanceBundle | null | undefined,
  options: EvaluateEvidenceOptions = {},
): BundleEvaluationResult {
  const layerB = evaluateLayerBEvidence(bundle, options);
  const layerC = evaluateLayerCEvidence(bundle, options);

  let overallState: VerificationState;
  if (layerB.state === "rejected" || layerC.state === "rejected") {
    overallState = "rejected";
  } else if (layerB.state === "verified" && layerC.state === "verified") {
    overallState = "verified";
  } else {
    overallState = "unverified";
  }

  const passed =
    overallState === "verified" &&
    layerB.proof !== null &&
    layerC.proof !== null;

  return {
    layerB,
    layerC,
    overallState,
    passed,
    proof: passed
      ? {
          layerB: layerB.proof!,
          layerC: layerC.proof!,
        }
      : null,
  };
}

export function loadAndEvaluateLayerFromEnv(
  layer: "B",
  env?: NodeJS.ProcessEnv,
): LayerEvaluationResult<LayerBProof>;
export function loadAndEvaluateLayerFromEnv(
  layer: "C",
  env?: NodeJS.ProcessEnv,
): LayerEvaluationResult<LayerCProof>;
export function loadAndEvaluateLayerFromEnv(
  layer: EvidenceLayer,
  env: NodeJS.ProcessEnv = process.env,
): LayerEvaluationResult<LayerBProof> | LayerEvaluationResult<LayerCProof> {
  const expectedCandidateSha =
    env.DRTS_LIVE_PUSH_CANDIDATE_SHA?.trim() ||
    env.CANDIDATE_SHA?.trim() ||
    undefined;
  const layerSpecificPath =
    layer === "B"
      ? env.DRTS_LIVE_PUSH_LAYER_B_EVIDENCE_PATH?.trim()
      : env.DRTS_LIVE_PUSH_LAYER_C_EVIDENCE_PATH?.trim();
  const evidencePath =
    layerSpecificPath || env.DRTS_LIVE_PUSH_EVIDENCE_PATH?.trim() || "";

  if (!evidencePath || !existsSync(evidencePath)) {
    const missing = [...LIVE_PUSH_REQUIRED_ACCEPTANCE_KEYS[layer]];
    return {
      layer,
      state: "unverified",
      passed: false,
      proof: null,
      missingRequirements: missing,
      reasons: [],
    };
  }

  let parsed: LivePushAcceptanceBundle;
  try {
    parsed = JSON.parse(
      readFileSync(evidencePath, "utf8"),
    ) as LivePushAcceptanceBundle;
  } catch (error) {
    return {
      layer,
      state: "rejected",
      passed: false,
      proof: null,
      missingRequirements: [],
      reasons: [
        {
          code: "invalid_evidence_json",
          layer,
          path: evidencePath,
          message: `Failed to parse live-push evidence JSON: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }

  const evalOptions: EvaluateEvidenceOptions = expectedCandidateSha
    ? { expectedCandidateSha }
    : {};
  if (layer === "B") {
    return evaluateLayerBEvidence(parsed, evalOptions);
  }
  return evaluateLayerCEvidence(parsed, evalOptions);
}
