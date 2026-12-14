import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import {
  ORDER_PARTNER_NOTIFICATION_ROUTE_POLICY_VERSION,
  OWNED_ORDER_STATUSES,
  PARTNER_NOTIFICATION_ACK_STATUSES,
  PARTNER_NOTIFICATION_ATTEMPT_TIMEOUT_MS,
  PARTNER_NOTIFICATION_DELIVERY_TARGETS,
  PARTNER_NOTIFICATION_DOWNSTREAM_STATUSES,
  PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES,
  PARTNER_NOTIFICATION_SCHEMA_VERSION,
  PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT,
  PARTNER_PASSENGER_EVENT_DEFAULT_TTL_SECONDS,
  PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME,
  PARTNER_PASSENGER_NOTIFICATION_EXTERNAL_EVENTS,
  type OwnedOrderStatus,
  type PartnerPassengerEventType,
  type WebhookRetryPolicyRecord,
} from "@drts/contracts";

/**
 * Acceptance evidence schema and offline/live validator for SR-LIVE-PUSH-001.
 *
 * Contract sources:
 * - docs/04-uat/system-remediation-20260906/SR-LIVE-PUSH-001.md (§§2–5)
 * - docs/02-architecture/partner-notification-20260917/01_system_sa_sd.md (§§1, 3–10, 14)
 * - docs/02-architecture/passenger-notification-channel-routing-20261006.md (D1–D3)
 * - packages/contracts/src/partner-passenger-notification.ts
 * - apps/api/src/modules/tenant-partner/partner-entry-notification-binding.service.ts
 * - apps/api/src/modules/tenant-partner/partner-notification-fingerprint.ts
 * - apps/api/src/modules/tenant-partner/partner-notification-wire.ts
 * - apps/api/src/modules/tenant-partner/tenant-partner.controller.ts
 * - apps/api/src/modules/multi-taxi/partner-notification.transport.ts
 * - infra/migrations/V0099__sr_passenger_push_delivery.sql
 * - infra/migrations/V0105__sr_partner_notification_delivery_context.sql
 *
 * Isolation & safety invariants:
 * - Layer B (`partner_endpoint_verified`) and Layer C (`pilot_ready`) are strictly isolated.
 * - Controlled receivers (Layer A) and synthetic offline fixtures NEVER satisfy B or C.
 * - Live evaluation requires `evidenceSource === "live_authorized"`, `isSynthetic === false`,
 *   non-synthetic markers/domains, and an independent `expectedCandidateSha` matching both
 *   `candidateSha` and `deployedSha`.
 * - Synthetic offline evaluation (`evaluateSynthetic*`) validates structure and rejection rules
 *   without ever producing a live `LayerBProof` or `LayerCProof` (`isLiveProof: false`, `proof: null`).
 * - Expected non-deliveries (`no_notification_channel`) never count as B/C successes.
 * - Missing authorization, SHA, or real receipts preserve `unverified` with `proof: null`
 *   and never throw on malformed or partial input.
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
export type SyntheticVerificationState =
  | "synthetic_valid"
  | "unverified"
  | "rejected";

export type EvidenceLayer = "B" | "C";
export type EvaluationMode = "live" | "synthetic";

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

export interface SyntheticLayerBSummary {
  layer: "B";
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

export interface SyntheticLayerCSummary {
  layer: "C";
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

export interface SyntheticLayerEvaluationResult<TSummary> {
  layer: EvidenceLayer;
  mode: "synthetic_offline";
  state: SyntheticVerificationState;
  schemaValid: boolean;
  isLiveProof: false;
  proof: null;
  summary: TSummary | null;
  missingRequirements: string[];
  reasons: EvidenceRejection[];
}

export interface SyntheticBundleEvaluationResult {
  mode: "synthetic_offline";
  layerB: SyntheticLayerEvaluationResult<SyntheticLayerBSummary>;
  layerC: SyntheticLayerEvaluationResult<SyntheticLayerCSummary>;
  overallState: SyntheticVerificationState;
  schemaValid: boolean;
  isLiveProof: false;
  proof: null;
}

export interface LayerBAuthorization {
  authorized: boolean;
  approvalRef: string;
  partnerCode: string;
  endpointCode: string;
  entrySlug: string;
  endpointUrl: string;
  isControlledReceiver: boolean;
  operatorOwnedEndpoint: boolean;
}

// The transport limits are platform settings, not part of V0105.
// maxAckBodyBytes, when supplied, reflects the fixed 4 KiB platform ACK cap
// enforced in WebhookDispatchService.readPartnerAckV1 (webhook-dispatch.service.ts:335-339).
export interface LayerBRetryPolicySnapshot extends WebhookRetryPolicyRecord {
  attemptTimeoutMs?: number;
  maxAckBodyBytes?: number;
}

export interface LayerBBindingActivationTransition {
  bindingId: string;
  fromVersion: number;
  toVersion: number;
  fromState: "test_pending" | "disabled";
  toState: "ready";
  validatedEndpointFingerprint: string;
  activatedAtUtc: string;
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
  secretVersion: number;
  ownerRef?: string | null;
  version: number;
  state: string;
  entryStatus: string;
  webhookStatus: string;
  validatedEndpointFingerprint: string;
  currentEndpointFingerprint: string;
  contractTestEvent: string;
  contractTestPassed: boolean;
  contractTestBindingVersion: number;
  activationTransition?: LayerBBindingActivationTransition;
  bindingEventTypes: string[];
  endpointEvents: string[];
  hmacSecretVersion: string;
  retryPolicySnapshot: LayerBRetryPolicySnapshot;
}

export interface LayerBOrderNotificationRouteSnapshot {
  orderId: string;
  tenantId: string;
  partnerId: string;
  entrySlug: string;
  partnerUserRef: string;
  rideRef: string;
  notificationPolicyVersion: string;
  frozenAtUtc: string;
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

export interface LayerBDeliveryAttemptRecord {
  attemptNumber: number;
  fenceToken: number;
  attemptedAtUtc: string;
  wirePayloadBytes: string;
  wirePayloadHash: string;
  outcome:
    | "timeout"
    | "transient_error"
    | "unknown_db_failure"
    | "partner_accepted";
  retryDisposition: "automatic" | "none" | null;
  failureReason: "provider_transient_error" | null;
  reason?: string | null;
  httpStatus: number | null;
  ackStatus: "accepted" | "duplicate" | null;
  receiptId: string | null;
  secretVersion?: number;
  /** Optional partner ACK timestamp for this specific attempt (used to bound early post-ACK device receipt). */
  acknowledgedAtUtc?: string | null;
  /** MultiTaxiService failure time and persisted automatic retry schedule. */
  failedAtUtc?: string | null;
  nextAttemptAtUtc?: string | null;
  /** Required on both sides of an unknown DB outcome and lease recovery. */
  claimedAtUtc?: string | null;
  leaseExpiresAtUtc?: string | null;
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
  partnerUserRef: string;
  eventType: string;
  wireEvent: string;
  eventSequence: number;
  channel: string;
  failureReason?: string | null;
  route: LayerBOrderNotificationRouteSnapshot;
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
    secretVersion: number;
  };
  ack: LayerBPartnerAckV1;
  outbox: {
    outboxId: string;
    status: string;
    attemptCount: number;
    nextAttemptAtUtc: string;
    deliveredAtUtc: string;
    partnerNotification: {
      deliveryTarget: string;
      deliveryStage: string | null;
      downstreamStatus: string;
      receiptId: string | null;
      failureReason: string | null;
      retryDisposition: string | null;
      expiresAtUtc: string;
    };
  };
  deliveryContext: {
    outboxId: string;
    deliveryId: string;
    orderId: string;
    entrySlug: string;
    tenantId: string;
    partnerId: string;
    bindingId: string;
    bindingVersion: number;
    webhookId: string;
    endpointFingerprint: string;
    eventSequence: number;
    wirePayloadHash: string;
    expiresAtUtc: string;
    deliveryTarget: string;
    deliveryStage: string | null;
    retryDisposition: string | null;
    failureReason: string | null;
    downstreamStatus: string;
    receiptId: string | null;
    deliveredAtUtc: string;
    retryPolicySnapshot: WebhookRetryPolicyRecord;
  };
  pushDeliveryReceipt: {
    outboxId: string;
    fenceToken: number;
    localReceiptRowId: string;
    providerName: string;
    providerAckState: string;
    providerMessageRef: string | null;
    deviceDeliveryState: string;
  };
  claim: {
    outboxId: string;
    claimState: string;
    fenceToken: number;
  };
  serviceReadback?: {
    result?: string | null;
  };
  attempts?: LayerBDeliveryAttemptRecord[];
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
  partnerUserRef: string;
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

export interface LayerCPartnerResendDispatchRecord {
  resendIndex: number;
  dispatchedAtUtc: string;
  providerDispatchRef: string;
}

export interface LayerCDedupeVerificationRecord {
  notificationId: string;
  deviceCode: string;
  resendAttemptCount: number;
  renderedCountOnDevice: number;
  /** End of the device's observation window, if later than receipt. */
  observedAtUtc?: string;
  resendSource?: "layer_b_retry" | "partner_resend";
  partnerResendDispatches?: LayerCPartnerResendDispatchRecord[];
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
  partnerUserRef: string;
  authenticatedPartnerUserRef?: string;
  resolvedPartnerUserRef?: string;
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
  latestOrderStatus: OwnedOrderStatus;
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
  unauthenticatedPartner?: {
    httpStatus: number;
    freshHttpOnlySessionIssued: boolean;
    autoCreatedOrder: boolean;
    orderEnumerated: boolean;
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
const PLACEHOLDER_EVIDENCE_VALUES = new Set([
  "todo",
  "tbd",
  "tba",
  "pending",
  "none",
  "n/a",
  "na",
  "readiness-report",
  "unconfirmed",
  "placeholder",
  "待補",
  "待定",
  "待驗",
]);
const ELIGIBLE_ACK_HTTP_STATUSES = new Set([200, 201, 202]);
// MultiTaxiService.PUSH_DELIVERY_LEASE_SECONDS, used by claimPartnerNotification.
const PARTNER_CLAIM_LEASE_MS = 120_000;
const EXPECTED_RESOLVE_HTTP_STATUS = 201;
const EXPECTED_HANDOFF_TTL_SECONDS = 120;
const RECEIPT_AND_OUTBOX_EVIDENCE_FIELDS = [
  "ack",
  "http",
  "outbox",
  "deliveryContext",
  "pushDeliveryReceipt",
  "serviceReadback",
] as const;

// Per partner-entry-notification-binding.service.ts:38-44, PUT binding API currently accepts 5 internal event types;
// `trip_cancelled` / `passenger.trip_cancelled.v1` remains a §5.2 restriction until binding API support lands.
const CONFIGURABLE_BINDING_EVENT_TYPES = new Set<string>([
  "assignment_disclosure_ready",
  "assignment_replaced",
  "eta_changed",
  "driver_arrived",
  "receipt_ready",
]);
const ALLOWED_ENDPOINT_TEST_EVENTS = new Set<string>([
  PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT,
  "tenant.webhook.test",
]);
const VALID_PASSENGER_EXTERNAL_EVENTS = new Set<string>(
  PARTNER_PASSENGER_NOTIFICATION_EXTERNAL_EVENTS,
);
const ALLOWED_ENDPOINT_EVENTS = new Set<string>([
  ...VALID_PASSENGER_EXTERNAL_EVENTS,
  ...ALLOWED_ENDPOINT_TEST_EVENTS,
]);
const ETA_ALLOWED_EVENTS = new Set<string>([
  "eta_changed",
  "assignment_disclosure_ready",
  "assignment_replaced",
]);

/**
 * Matches `apps/api/src/modules/multi-taxi/partner-notification.transport.ts:25-32`.
 * Notification message copy is strictly fixed per event type; free-text input is forbidden.
 */
const FIXED_PARTNER_NOTIFICATION_MESSAGES: Readonly<
  Record<PartnerPassengerEventType, string>
> = {
  assignment_disclosure_ready: "車輛已安排，請回行程查看。",
  assignment_replaced: "車輛安排已更新，請回行程查看。",
  eta_changed: "預計抵達時間已更新，請回行程查看。",
  driver_arrived: "司機已抵達，請回行程查看。",
  receipt_ready: "乘車證明已備妥，請回行程查看。",
  trip_cancelled: "行程已取消，請回行程查看。",
};

const ALLOWED_WIRE_ENVELOPE_KEYS = new Set([
  "event",
  "deliveryId",
  "delivery_id",
  "occurredAt",
  "occurred_at",
  "tenantId",
  "tenant_id",
  "data",
]);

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

// Normalized lowercase keys (hyphens and underscores stripped).
// Note: do NOT include "authorization" because layerB.authorization and layerC.authorization are schema sections.
const PROHIBITED_OBJECT_KEYS = new Set([
  "phone",
  "mobile",
  "residentname",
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
  "driverid",
  "drivername",
  "plate",
  "licenseplate",
  "licensenumber",
  "payment",
  "card",
  "insurance",
  "accesstoken",
  "sessiontoken",
  "refreshtoken",
  "idtoken",
  "handoffartifact",
  "artifact",
  "destinationurl",
  "loginurl",
  "handoffurl",
  "navigationurl",
  "cookie",
  "setcookie",
  "secret",
  "vapid",
  "apikey",
  "xapikey",
  "xtenantapikey",
  "authorizationheader",
  "authheader",
  "privatekey",
  "password",
  "drtspassengerid",
  "passengersubjectref",
]);

const TAIWAN_MOBILE_RE = /\b09\d{2}[- ]?\d{3}[- ]?\d{3}\b/;
const RAW_BEARER_RE =
  /\bBearer\s+(?!\[REDACTED(?:_TOKEN)?\])[A-Za-z0-9\-._~+/]+=*/i;
const WEBHOOK_SECRET_RE = /\bwhsec_[A-Za-z0-9_-]{6,}\b/i;
const QUERY_ARTIFACT_RE =
  /[?&#](?:artifact|token|access_token|accessToken|session_token|sessionToken|handoffArtifact|handoff_artifact|secret|apiKey|api_key|code)=[^&#\s]+/i;
const LOGINABLE_HANDOFF_URL_RE =
  /https?:\/\/[^\s]*\/api\/referral\/(?:notification-navigation|session|handoff)\b/i;
const RAW_JWT_RE =
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;
const RAW_COOKIE_HEADER_RE = /\b(?:Set-Cookie|Cookie)\s*:/i;
const SYNTHETIC_MARKER_TOKEN_RE =
  /(?:^|[-_.:/])(synth|synthetic|mock|fake|dummy|controlled|fixture)(?:$|[-_.:/0-9])/i;
const EXAMPLE_HOSTNAME_RE =
  /(?:^|\.)(?:example\.com|example\.org|example\.net|example|test|invalid|partner-example\.com)$/i;

const VALID_PLATFORMS = new Set<string>(["ios", "android"]);
const VALID_APP_STATES = new Set<string>(["background", "cold_start"]);
const VALID_HANDOFF_ORDER_STATUSES = new Set<string>(OWNED_ORDER_STATUSES);
const VALID_HANDOFF_LANDING_VIEWS = new Set<string>([
  "trip",
  "cancelled",
  "receipt",
]);
const CANCELLED_HANDOFF_ORDER_STATUSES = new Set<OwnedOrderStatus>([
  "cancelled",
  "dispatch_failed",
  "dispatch_timeout",
  "no_supply",
]);

function expectedHandoffLandingView(
  status: OwnedOrderStatus,
): LayerCClickHandoffRecord["landedView"] {
  if (status === "completed") return "receipt";
  if (CANCELLED_HANDOFF_ORDER_STATUSES.has(status)) return "cancelled";
  return "trip";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStrictBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isPlaceholderApproval(value: unknown): boolean {
  if (!isNonEmptyString(value)) return true;
  return PLACEHOLDER_EVIDENCE_VALUES.has(value.trim().toLowerCase());
}

function isExplicitPlaceholderString(value: unknown): boolean {
  if (!isNonEmptyString(value)) return false;
  return PLACEHOLDER_EVIDENCE_VALUES.has(value.trim().toLowerCase());
}

function computeMinimalPartnerAckBytes(
  ackRaw: Record<string, unknown>,
): number | null {
  if (
    !isNonEmptyString(ackRaw.notification_id) ||
    !isNonEmptyString(ackRaw.delivery_id) ||
    !isNonEmptyString(ackRaw.partner_entry_slug) ||
    !isNonEmptyString(ackRaw.status) ||
    !isNonEmptyString(ackRaw.receipt_id)
  ) {
    return null;
  }
  const minimalAck: Record<string, unknown> = {};
  if (ackRaw.schema_version !== undefined) {
    minimalAck.schema_version = ackRaw.schema_version;
  }
  minimalAck.notification_id = ackRaw.notification_id;
  minimalAck.delivery_id = ackRaw.delivery_id;
  minimalAck.partner_entry_slug = ackRaw.partner_entry_slug;
  minimalAck.status = ackRaw.status;
  minimalAck.receipt_id = ackRaw.receipt_id;
  return Buffer.byteLength(JSON.stringify(minimalAck), "utf8");
}

// IDs are opaque and may contain colons (e.g. referral-assignment:<id>).
// Encode typed tuples so no two boundaries can collapse into the same key.
function evidenceKey(...parts: (string | number)[]): string {
  return JSON.stringify(parts);
}

function parseUtcMs(value: unknown): number | null {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)
  )
    return null;
  const parsed = Date.parse(value);
  // Date.parse normalizes some impossible dates (e.g. February 30).
  return Number.isFinite(parsed) &&
    new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19)
    ? parsed
    : null;
}

function isAllowedRetryableHttpStatus(status: unknown): status is number {
  return (
    isPositiveSafeInteger(status) &&
    (status === 408 || status === 429 || (status >= 500 && status <= 599))
  );
}

function isRetryPolicy(raw: unknown): raw is WebhookRetryPolicyRecord {
  return (
    isPlainObject(raw) &&
    isPositiveSafeInteger(raw.maxAttempts) &&
    isFiniteNumber(raw.initialBackoffSeconds) &&
    raw.initialBackoffSeconds > 0 &&
    isFiniteNumber(raw.backoffMultiplier) &&
    raw.backoffMultiplier >= 1 &&
    isFiniteNumber(raw.maxBackoffSeconds) &&
    raw.maxBackoffSeconds > 0 &&
    Array.isArray(raw.retryableStatusCodes) &&
    raw.retryableStatusCodes.every(isAllowedRetryableHttpStatus) &&
    (raw.attemptTimeoutMs === undefined ||
      (isPositiveSafeInteger(raw.attemptTimeoutMs) &&
        raw.attemptTimeoutMs <= PARTNER_NOTIFICATION_ATTEMPT_TIMEOUT_MS)) &&
    (raw.maxAckBodyBytes === undefined ||
      raw.maxAckBodyBytes === PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES)
  );
}

const UNACKED_TRANSPORT_FAILURE_REASONS = new Set([
  "network_error",
  "partner_notification_deadline",
  "read_aborted",
]);

const INVALID_ELIGIBLE_ACK_REASONS = new Set([
  "read_aborted",
  "no_body_reader",
  "empty_body",
  "body_too_large",
  "not_json",
  "schema_version_invalid",
  "id_mismatch",
  "status_invalid",
  "receipt_missing",
]);

function isPreIoUnknownDbFailure(entry: Record<string, unknown>): boolean {
  return (
    entry.outcome === "unknown_db_failure" &&
    entry.httpStatus === null &&
    (entry.reason === undefined || entry.reason === null)
  );
}

// The repository reserves attempt_count before IO. An unknown pre-IO DB
// outcome consumes budget but cannot prove a previous dispatch.
function dispatchCount(attempts: unknown): number {
  if (!Array.isArray(attempts)) return 1;
  return attempts.filter(
    (entry) => isPlainObject(entry) && !isPreIoUnknownDbFailure(entry),
  ).length;
}

// MultiTaxiService.deliverPartnerNotification schedules from the caught
// failure, not WebhookDispatchService's attempt-start-based suggestion.
function checkRetryTiming(
  attempt: Record<string, unknown>,
  next: Record<string, unknown>,
  index: number,
  policy: WebhookRetryPolicyRecord,
  deadlineMs: number,
  queuedMs: number,
  expiresMs: number,
  generatedMs: number | null,
  attemptAckMs: number | null,
  path: string,
  rejections: EvidenceRejection[],
): void {
  const started = parseUtcMs(attempt.attemptedAtUtc);
  const retried = parseUtcMs(next.attemptedAtUtc);
  const reclaimed = parseUtcMs(next.claimedAtUtc);
  const minElapsed =
    attempt.reason === "partner_notification_deadline" ? deadlineMs : 0;
  if (attempt.outcome === "unknown_db_failure") {
    const claimed = parseUtcMs(attempt.claimedAtUtc);
    const leaseEnd = parseUtcMs(attempt.leaseExpiresAtUtc);
    // The transaction reserves a slot and a 120 s lease before any IO.
    // An unknown outcome retains that lease, unlike a persisted failure.
    if (
      claimed === null ||
      started === null ||
      leaseEnd === null ||
      reclaimed === null ||
      retried === null ||
      claimed < queuedMs ||
      claimed > started ||
      leaseEnd !== claimed + PARTNER_CLAIM_LEASE_MS ||
      started >= leaseEnd ||
      reclaimed < leaseEnd ||
      retried < reclaimed ||
      retried >= expiresMs ||
      (attempt.nextAttemptAtUtc != null &&
        parseUtcMs(attempt.nextAttemptAtUtc) !== leaseEnd)
    ) {
      rejections.push({
        code: "retry_lease_recovery_timestamp_invalid",
        layer: "B",
        path,
        message:
          "Unknown DB outcome requires a 120s claim lease and a fresh claim after expiry, before the next send",
      });
    }
    if (attempt.failedAtUtc !== undefined && attempt.failedAtUtc !== null) {
      const failed = parseUtcMs(attempt.failedAtUtc);
      if (
        failed === null ||
        started === null ||
        failed < started + minElapsed ||
        (attemptAckMs !== null && failed < attemptAckMs) ||
        (generatedMs !== null && failed > generatedMs)
      ) {
        rejections.push({
          code: "retry_attempt_timestamp_invalid",
          layer: "B",
          path: `${path}.failedAtUtc`,
          message:
            "Unknown DB outcome failedAtUtc, when provided, must be a valid UTC timestamp at or after attempt start/deadline/ACK and not after evidence generation",
        });
      }
    }
    return;
  }

  const failed = parseUtcMs(attempt.failedAtUtc);
  const scheduled = parseUtcMs(attempt.nextAttemptAtUtc);
  const attemptClaimed =
    attempt.claimedAtUtc != null ? parseUtcMs(attempt.claimedAtUtc) : null;
  const failLeaseEndMs =
    attemptClaimed !== null
      ? attemptClaimed + PARTNER_CLAIM_LEASE_MS
      : started !== null
        ? started + PARTNER_CLAIM_LEASE_MS
        : null;
  if (failed !== null && failLeaseEndMs !== null && failed >= failLeaseEndMs) {
    rejections.push({
      code: "retry_lease_recovery_timestamp_invalid",
      layer: "B",
      path: `${path}.failedAtUtc`,
      message:
        "Persisted failure writeback requires lease_expires_at > clock_timestamp() (< 120s from claim or attempt start)",
    });
  }
  const delayMs =
    Math.min(
      policy.initialBackoffSeconds * policy.backoffMultiplier ** index,
      policy.maxBackoffSeconds,
    ) * 1000;
  const due = failed === null ? null : Math.trunc(failed + delayMs);
  if (
    started === null ||
    failed === null ||
    failed < started + minElapsed ||
    (generatedMs !== null && failed > generatedMs) ||
    scheduled === null ||
    scheduled !== due ||
    (next.claimedAtUtc != null &&
      (reclaimed === null || retried === null || reclaimed > retried))
  ) {
    rejections.push({
      code: "retry_attempt_timestamp_invalid",
      layer: "B",
      path,
      message:
        "Automatic retry requires the actual failure time and matching persisted backoff schedule",
    });
  }
  if (due !== null && due >= expiresMs) {
    rejections.push({
      code: "retry_backoff_exceeds_expiry",
      layer: "B",
      path,
      message: "A retry due at or after expiry must be terminal",
    });
  }
  if (
    due !== null &&
    ((retried !== null && retried < due) ||
      (reclaimed !== null && reclaimed < due))
  ) {
    rejections.push({
      code: "retry_backoff_not_elapsed",
      layer: "B",
      path,
      message:
        "The next attempt cannot start before the frozen backoff elapses",
    });
  }
}

function isDeliveryStubWithoutReceiptOrOutbox(recordRaw: unknown): boolean {
  if (!isPlainObject(recordRaw)) return false;
  const hasAnyEvidenceObject = RECEIPT_AND_OUTBOX_EVIDENCE_FIELDS.some(
    (field) => recordRaw[field] !== undefined && recordRaw[field] !== null,
  );
  if (hasAnyEvidenceObject) return false;
  if (
    recordRaw.attempts !== undefined &&
    recordRaw.attempts !== null &&
    (!Array.isArray(recordRaw.attempts) || recordRaw.attempts.length > 0)
  ) {
    return false;
  }
  return true;
}

function camelToSnakeCase(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function deepToSnakeCase(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(deepToSnakeCase);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        camelToSnakeCase(k),
        deepToSnakeCase(v),
      ]),
    );
  }
  return value;
}

/**
 * Matches `apps/api/src/modules/tenant-partner/partner-notification-fingerprint.ts`.
 */
export function computePartnerEndpointFingerprint(endpoint: {
  url: string;
  events: readonly string[];
  secretVersion: number;
  ownerRef?: string | null;
}): string {
  const material = JSON.stringify({
    url: endpoint.url,
    events: [...endpoint.events].sort(),
    secretVersion: endpoint.secretVersion,
    ownerRef: endpoint.ownerRef ?? null,
  });
  return createHash("sha256").update(material).digest("hex");
}

/**
 * Matches `apps/api/src/modules/tenant-partner/partner-notification-wire.ts`.
 */
export function computePartnerNotificationWireBytes(payload: unknown): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, sort(item)]),
      );
    }
    return value;
  };
  return JSON.stringify(sort(deepToSnakeCase(payload)));
}

export function computePartnerNotificationWireHash(payload: unknown): string {
  return createHash("sha256")
    .update(computePartnerNotificationWireBytes(payload))
    .digest("hex");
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
  mode: EvaluationMode,
): { ok: true; hostname: string } | { ok: false; reason: string } {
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
      reason: "endpointUrl protocol must be https:",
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
      reason: "endpointUrl hostname is disallowed",
    };
  }
  if (mode === "live" && EXAMPLE_HOSTNAME_RE.test(hostname)) {
    return {
      ok: false,
      reason: "endpointUrl uses an example/synthetic hostname",
    };
  }
  const ipKind = isIP(hostname);
  if (ipKind === 4 && isPrivateOrDisallowedIpv4(hostname)) {
    return {
      ok: false,
      reason: "endpointUrl IPv4 address is non-public",
    };
  }
  if (ipKind === 6 && isPrivateOrDisallowedIpv6(hostname)) {
    return {
      ok: false,
      reason: "endpointUrl IPv6 address is non-public",
    };
  }
  return { ok: true, hostname };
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
      QUERY_ARTIFACT_RE.test(value) ||
      LOGINABLE_HANDOFF_URL_RE.test(value) ||
      RAW_JWT_RE.test(value) ||
      RAW_COOKIE_HEADER_RE.test(value)
    ) {
      rejections.push({
        code: "prohibited_pii_or_secret_detected",
        layer,
        path: currentPath,
        message:
          "Evidence contains unredacted PII, credential, secret, handoff artifact, or loginable navigation URL",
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
      const normalizedKey = key.toLowerCase().replace(/[-_]/g, "");
      if (PROHIBITED_OBJECT_KEYS.has(normalizedKey)) {
        rejections.push({
          code: "prohibited_pii_or_secret_detected",
          layer,
          path: `${currentPath}.${key}`,
          message:
            "Prohibited PII, credential, secret, or handoff/navigation field is forbidden in evidence/payload",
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

interface ResolvedWireEnvelope {
  deliveryId: string;
  tenantId: string;
  occurredAtMs: number;
  partnerUserRef: string;
  rideRef: string;
  expiresAtUtc: string;
  expiresAtMs: number;
  valid: boolean;
}

function validateWirePayloadAllowlist(
  wirePayloadRaw: unknown,
  eventType: unknown,
  recordIndex: number,
  rejections: EvidenceRejection[],
): ResolvedWireEnvelope | null {
  const basePath = `layerB.deliveries[${recordIndex}].wirePayload`;
  if (!isPlainObject(wirePayloadRaw)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: basePath,
      message: "wirePayload must be an object",
    });
    return null;
  }

  for (const key of Object.keys(wirePayloadRaw)) {
    if (!ALLOWED_WIRE_ENVELOPE_KEYS.has(key)) {
      rejections.push({
        code: "wire_payload_field_not_allowlisted",
        layer: "B",
        path: `${basePath}.${key}`,
        message:
          "wirePayload envelope contains a field outside the partner webhook contract",
      });
    }
  }

  const camelDelivery = wirePayloadRaw.deliveryId;
  const snakeDelivery = wirePayloadRaw.delivery_id;
  let resolvedDeliveryId = "";
  if (camelDelivery !== undefined && !isNonEmptyString(camelDelivery)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${basePath}.deliveryId`,
      message: "wirePayload.deliveryId must be a non-empty string",
    });
  }
  if (snakeDelivery !== undefined && !isNonEmptyString(snakeDelivery)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${basePath}.delivery_id`,
      message: "wirePayload.delivery_id must be a non-empty string",
    });
  }
  if (
    isNonEmptyString(camelDelivery) &&
    isNonEmptyString(snakeDelivery) &&
    camelDelivery !== snakeDelivery
  ) {
    rejections.push({
      code: "wire_payload_correlation_mismatch",
      layer: "B",
      path: `${basePath}.deliveryId`,
      message:
        "wirePayload.deliveryId and wirePayload.delivery_id must match when both are present",
    });
  } else if (isNonEmptyString(camelDelivery)) {
    resolvedDeliveryId = camelDelivery;
  } else if (isNonEmptyString(snakeDelivery)) {
    resolvedDeliveryId = snakeDelivery;
  } else {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${basePath}.deliveryId`,
      message: "wirePayload requires non-empty deliveryId/delivery_id",
    });
  }

  const camelTenant = wirePayloadRaw.tenantId;
  const snakeTenant = wirePayloadRaw.tenant_id;
  let resolvedTenantId = "";
  if (camelTenant !== undefined && !isNonEmptyString(camelTenant)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${basePath}.tenantId`,
      message: "wirePayload.tenantId must be a non-empty string",
    });
  }
  if (snakeTenant !== undefined && !isNonEmptyString(snakeTenant)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${basePath}.tenant_id`,
      message: "wirePayload.tenant_id must be a non-empty string",
    });
  }
  if (
    isNonEmptyString(camelTenant) &&
    isNonEmptyString(snakeTenant) &&
    camelTenant !== snakeTenant
  ) {
    rejections.push({
      code: "wire_payload_correlation_mismatch",
      layer: "B",
      path: `${basePath}.tenantId`,
      message:
        "wirePayload.tenantId and wirePayload.tenant_id must match when both are present",
    });
  } else if (isNonEmptyString(camelTenant)) {
    resolvedTenantId = camelTenant;
  } else if (isNonEmptyString(snakeTenant)) {
    resolvedTenantId = snakeTenant;
  } else {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${basePath}.tenantId`,
      message: "wirePayload requires non-empty tenantId/tenant_id",
    });
  }

  const camelOccurredAt = wirePayloadRaw.occurredAt;
  const snakeOccurredAt = wirePayloadRaw.occurred_at;
  const camelOccurredMs =
    camelOccurredAt !== undefined ? parseUtcMs(camelOccurredAt) : null;
  const snakeOccurredMs =
    snakeOccurredAt !== undefined ? parseUtcMs(snakeOccurredAt) : null;
  let resolvedOccurredAtMs: number | null = null;
  if (camelOccurredAt !== undefined && camelOccurredMs === null) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${basePath}.occurredAt`,
      message: "wirePayload.occurredAt must be a valid UTC ISO timestamp",
    });
  }
  if (snakeOccurredAt !== undefined && snakeOccurredMs === null) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${basePath}.occurred_at`,
      message: "wirePayload.occurred_at must be a valid UTC ISO timestamp",
    });
  }
  if (
    camelOccurredMs !== null &&
    snakeOccurredMs !== null &&
    camelOccurredMs !== snakeOccurredMs
  ) {
    rejections.push({
      code: "wire_payload_correlation_mismatch",
      layer: "B",
      path: `${basePath}.occurredAt`,
      message:
        "wirePayload.occurredAt and wirePayload.occurred_at must match when both are present",
    });
  } else if (camelOccurredMs !== null) {
    resolvedOccurredAtMs = camelOccurredMs;
  } else if (snakeOccurredMs !== null) {
    resolvedOccurredAtMs = snakeOccurredMs;
  } else {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${basePath}.occurredAt`,
      message:
        "wirePayload requires valid occurredAt/occurred_at UTC ISO timestamp",
    });
  }

  const dataPath = `${basePath}.data`;
  const data = wirePayloadRaw.data;
  if (!isPlainObject(data)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: dataPath,
      message: "wirePayload.data must be an object",
    });
    return null;
  }

  for (const key of Object.keys(data)) {
    if (!ALLOWED_WIRE_DATA_KEYS.has(key)) {
      rejections.push({
        code: "wire_payload_field_not_allowlisted",
        layer: "B",
        path: `${dataPath}.${key}`,
        message: "Wire payload field is outside SA/SD §6 allowlist",
      });
    }
  }

  if (data.schema_version !== PARTNER_NOTIFICATION_SCHEMA_VERSION) {
    rejections.push({
      code: "wire_payload_schema_version_invalid",
      layer: "B",
      path: `${dataPath}.schema_version`,
      message: `wirePayload.data.schema_version must equal "${PARTNER_NOTIFICATION_SCHEMA_VERSION}"`,
    });
  }
  if (!isNonEmptyString(data.notification_id)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${dataPath}.notification_id`,
      message: "wirePayload.data.notification_id must be a non-empty string",
    });
  }
  if (!isNonEmptyString(data.partner_entry_slug)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${dataPath}.partner_entry_slug`,
      message: "wirePayload.data.partner_entry_slug must be a non-empty string",
    });
  }

  let partnerUserRef = "";
  if (!isPlainObject(data.recipient)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${dataPath}.recipient`,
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
        path: `${dataPath}.recipient`,
        message:
          "wirePayload.data.recipient must contain only non-empty partner_user_ref",
      });
    } else {
      partnerUserRef = data.recipient.partner_user_ref;
    }
  }

  let dataRideRef = "";
  if (!isNonEmptyString(data.ride_ref)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${dataPath}.ride_ref`,
      message: "wirePayload.data.ride_ref must be a non-empty string",
    });
  } else {
    dataRideRef = data.ride_ref;
  }

  if (!isPositiveSafeInteger(data.event_sequence)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${dataPath}.event_sequence`,
      message: "wirePayload.data.event_sequence must be a positive integer",
    });
  }
  if (
    data.assignment_version !== null &&
    !isNonNegativeSafeInteger(data.assignment_version)
  ) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${dataPath}.assignment_version`,
      message:
        "wirePayload.data.assignment_version must be null or a non-negative integer",
    });
  }

  const expiresAtMs = parseUtcMs(data.expires_at);
  if (expiresAtMs === null) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${dataPath}.expires_at`,
      message: "wirePayload.data.expires_at must be a valid UTC ISO timestamp",
    });
  } else if (
    resolvedOccurredAtMs !== null &&
    expiresAtMs <= resolvedOccurredAtMs
  ) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${dataPath}.expires_at`,
      message: "wirePayload.data.expires_at must be after occurredAt",
    });
  }

  if (!isNonEmptyString(data.message)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${dataPath}.message`,
      message: "wirePayload.data.message must be a non-empty string",
    });
  } else if (
    isNonEmptyString(eventType) &&
    Object.prototype.hasOwnProperty.call(
      FIXED_PARTNER_NOTIFICATION_MESSAGES,
      eventType,
    )
  ) {
    const expectedMessage =
      FIXED_PARTNER_NOTIFICATION_MESSAGES[
        eventType as PartnerPassengerEventType
      ];
    if (data.message !== expectedMessage) {
      rejections.push({
        code: "wire_payload_message_not_fixed_copy",
        layer: "B",
        path: `${dataPath}.message`,
        message:
          "wirePayload.data.message must match the fixed de-identified event copy; free-text input is forbidden",
      });
    }
  }

  if (!isPlainObject(data.navigation)) {
    rejections.push({
      code: "wire_payload_invalid",
      layer: "B",
      path: `${dataPath}.navigation`,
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
        path: `${dataPath}.navigation`,
        message:
          "wirePayload.data.navigation must contain only { type: 'ride', ride_ref }",
      });
    } else if (dataRideRef && data.navigation.ride_ref !== dataRideRef) {
      rejections.push({
        code: "wire_payload_correlation_mismatch",
        layer: "B",
        path: `${dataPath}.navigation.ride_ref`,
        message:
          "wirePayload.data.navigation.ride_ref must match wirePayload.data.ride_ref",
      });
    }
  }

  if (data.eta !== undefined) {
    if (isNonEmptyString(eventType) && !ETA_ALLOWED_EVENTS.has(eventType)) {
      rejections.push({
        code: "wire_payload_field_not_allowlisted",
        layer: "B",
        path: `${dataPath}.eta`,
        message:
          "wirePayload.data.eta is only permitted on eta/assignment events",
      });
    } else if (
      !isPlainObject(data.eta) ||
      Object.keys(data.eta).some((k) => k !== "minutes" && k !== "as_of") ||
      !isFiniteNumber(data.eta.minutes) ||
      data.eta.minutes < 0 ||
      parseUtcMs(data.eta.as_of) === null
    ) {
      rejections.push({
        code: "wire_payload_field_not_allowlisted",
        layer: "B",
        path: `${dataPath}.eta`,
        message:
          "wirePayload.data.eta must contain only { minutes >= 0, valid UTC as_of }",
      });
    }
  }

  return {
    deliveryId: resolvedDeliveryId,
    tenantId: resolvedTenantId,
    occurredAtMs: resolvedOccurredAtMs ?? 0,
    partnerUserRef,
    rideRef: dataRideRef,
    expiresAtUtc: isNonEmptyString(data.expires_at) ? data.expires_at : "",
    expiresAtMs: expiresAtMs ?? 0,
    valid:
      Boolean(resolvedDeliveryId) &&
      Boolean(resolvedTenantId) &&
      resolvedOccurredAtMs !== null &&
      Boolean(partnerUserRef) &&
      Boolean(dataRideRef) &&
      expiresAtMs !== null,
  };
}

function scanLiveAntiSyntheticStrings(
  value: unknown,
  currentPath: string,
  layer: EvidenceLayer,
  rejections: EvidenceRejection[],
): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    if (SYNTHETIC_MARKER_TOKEN_RE.test(value)) {
      const isReceiptField =
        currentPath.endsWith(".receipt_id") ||
        currentPath.endsWith(".receiptId") ||
        currentPath.endsWith(".providerMessageRef");
      rejections.push({
        code: isReceiptField
          ? "synthetic_receipt_id_forbidden"
          : "synthetic_evidence_not_live",
        layer,
        path: currentPath,
        message: isReceiptField
          ? "Synthetic/mock/dummy/controlled receipt_id markers are forbidden in live mode"
          : "Synthetic/mock/dummy/controlled markers are forbidden in live mode",
      });
    } else if (/^https?:\/\//i.test(value.trim())) {
      try {
        const parsedUrl = new URL(value.trim());
        const hostname = parsedUrl.hostname
          .toLowerCase()
          .replace(/^\[|\]$/g, "");
        if (
          EXAMPLE_HOSTNAME_RE.test(hostname) ||
          hostname === "localhost" ||
          hostname.endsWith(".localhost") ||
          hostname.endsWith(".local") ||
          hostname.endsWith(".internal")
        ) {
          rejections.push({
            code: "synthetic_evidence_not_live",
            layer,
            path: currentPath,
            message:
              "Example/synthetic URL hostnames are forbidden in live mode",
          });
        }
      } catch {
        // Non-URL strings with http prefix are handled by structural validators.
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      scanLiveAntiSyntheticStrings(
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
      scanLiveAntiSyntheticStrings(
        entryValue,
        `${currentPath}.${key}`,
        layer,
        rejections,
      );
    }
  }
}

function checkLiveAntiSyntheticMarkers(
  bundle: Record<string, unknown>,
  layer: EvidenceLayer,
  rejections: EvidenceRejection[],
): void {
  if (layer === "B") {
    for (const [key, entryValue] of Object.entries(bundle)) {
      if (key === "layerC") continue;
      scanLiveAntiSyntheticStrings(entryValue, key, "B", rejections);
    }
    return;
  }

  if (isPlainObject(bundle.layerC)) {
    scanLiveAntiSyntheticStrings(bundle.layerC, "layerC", "C", rejections);
  }
}

function checkProvenanceAndSha(
  bundle: Record<string, unknown>,
  options: EvaluateEvidenceOptions,
  mode: EvaluationMode,
  layer: EvidenceLayer,
  rejections: EvidenceRejection[],
  missingRequirements: string[],
): { candidateSha: string; deployedSha: string } {
  const layerB = isPlainObject(bundle.layerB) ? bundle.layerB : null;
  const authB =
    layerB && isPlainObject(layerB.authorization) ? layerB.authorization : null;

  if (!isStrictBoolean(bundle.isSynthetic)) {
    rejections.push({
      code: "invalid_provenance_type",
      layer: "common",
      path: "isSynthetic",
      message: "isSynthetic must be a strict boolean (true or false)",
    });
  }

  if (authB) {
    if (authB.authorized !== undefined && !isStrictBoolean(authB.authorized)) {
      rejections.push({
        code: "invalid_authorization_type",
        layer: "B",
        path: "layerB.authorization.authorized",
        message: "layerB.authorization.authorized must be a strict boolean",
      });
    }
    if (
      authB.isControlledReceiver !== undefined &&
      !isStrictBoolean(authB.isControlledReceiver)
    ) {
      rejections.push({
        code: "invalid_provenance_type",
        layer: "B",
        path: "layerB.authorization.isControlledReceiver",
        message:
          "layerB.authorization.isControlledReceiver must be a strict boolean",
      });
    } else if (
      authB.authorized === true &&
      authB.isControlledReceiver !== false &&
      authB.isControlledReceiver !== true
    ) {
      rejections.push({
        code: "invalid_provenance_type",
        layer: "B",
        path: "layerB.authorization.isControlledReceiver",
        message:
          "layerB.authorization.isControlledReceiver must explicitly be false for authorized Layer B endpoints",
      });
    }
    if (
      authB.operatorOwnedEndpoint !== undefined &&
      !isStrictBoolean(authB.operatorOwnedEndpoint)
    ) {
      rejections.push({
        code: "invalid_provenance_type",
        layer: "B",
        path: "layerB.authorization.operatorOwnedEndpoint",
        message:
          "layerB.authorization.operatorOwnedEndpoint must be a strict boolean",
      });
    } else if (
      authB.authorized === true &&
      authB.operatorOwnedEndpoint !== false &&
      authB.operatorOwnedEndpoint !== true
    ) {
      rejections.push({
        code: "invalid_provenance_type",
        layer: "B",
        path: "layerB.authorization.operatorOwnedEndpoint",
        message:
          "layerB.authorization.operatorOwnedEndpoint must explicitly be false for authorized Layer B endpoints",
      });
    }
  }

  const isControlled =
    bundle.verificationLevel === "controlled_receiver_verified" ||
    bundle.evidenceSource === "controlled_receiver" ||
    authB?.isControlledReceiver === true ||
    authB?.operatorOwnedEndpoint === true;

  if (isControlled) {
    rejections.push({
      code: "controlled_receiver_cannot_substitute_live",
      layer: "common",
      path: "evidenceSource",
      message:
        "Layer A controlled receiver or operator-owned endpoint cannot substitute for B/C",
    });
  } else if (mode === "live") {
    if (
      bundle.isSynthetic === true ||
      bundle.evidenceSource !== "live_authorized"
    ) {
      rejections.push({
        code: "synthetic_evidence_not_live",
        layer: "common",
        path: "evidenceSource",
        message:
          'Live evaluation requires evidenceSource="live_authorized" and isSynthetic=false',
      });
    }
  } else {
    if (
      bundle.isSynthetic !== true ||
      bundle.evidenceSource !== "synthetic_offline"
    ) {
      rejections.push({
        code: "invalid_synthetic_provenance",
        layer: "common",
        path: "evidenceSource",
        message:
          'Synthetic evaluation requires evidenceSource="synthetic_offline" and isSynthetic=true',
      });
    }
  }

  if (mode === "live") {
    checkLiveAntiSyntheticMarkers(bundle, layer, rejections);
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
        message: "candidateSha does not match deployedSha",
      });
    }
  }

  if (mode === "live") {
    if (!isNonEmptyString(options.expectedCandidateSha)) {
      missingRequirements.push("live_candidate_sha");
    } else if (!FULL_SHA_RE.test(options.expectedCandidateSha)) {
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
        message: "Evidence SHA does not match expected candidate SHA",
      });
    }
  } else if (options.expectedCandidateSha !== undefined) {
    if (
      !isNonEmptyString(options.expectedCandidateSha) ||
      !FULL_SHA_RE.test(options.expectedCandidateSha)
    ) {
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
        message: "Evidence SHA does not match expected candidate SHA",
      });
    }
  }

  return {
    candidateSha: isNonEmptyString(candidateSha) ? candidateSha : "",
    deployedSha: isNonEmptyString(deployedSha) ? deployedSha : "",
  };
}

function validateExpectedNonDeliveries(
  recordsRaw: unknown,
  deliveryOutboxIds: ReadonlySet<string>,
  deliveryOrderIds: ReadonlySet<string>,
  rejections: EvidenceRejection[],
): number {
  if (recordsRaw === undefined) return 0;
  if (!Array.isArray(recordsRaw)) {
    rejections.push({
      code: "expected_non_delivery_misclassified",
      layer: "B",
      path: "layerB.expectedNonDeliveries",
      message: "expectedNonDeliveries must be an array",
    });
    return 0;
  }

  const seenNonDeliveryOutboxIds = new Set<string>();
  recordsRaw.forEach((entry, index) => {
    const pathPrefix = `layerB.expectedNonDeliveries[${index}]`;
    if (!isPlainObject(entry)) {
      rejections.push({
        code: "expected_non_delivery_misclassified",
        layer: "B",
        path: pathPrefix,
        message: "Expected non-delivery entry must be an object",
      });
      return;
    }
    if (!isNonEmptyString(entry.outboxId) || !isNonEmptyString(entry.orderId)) {
      rejections.push({
        code: "expected_non_delivery_misclassified",
        layer: "B",
        path: pathPrefix,
        message:
          "Expected non-delivery requires non-empty outboxId and orderId",
      });
    } else {
      if (seenNonDeliveryOutboxIds.has(entry.outboxId)) {
        rejections.push({
          code: "duplicate_expected_non_delivery",
          layer: "B",
          path: `${pathPrefix}.outboxId`,
          message: "Duplicate outboxId inside expectedNonDeliveries",
        });
      }
      seenNonDeliveryOutboxIds.add(entry.outboxId);
      if (
        deliveryOutboxIds.has(entry.outboxId) ||
        deliveryOrderIds.has(entry.orderId)
      ) {
        rejections.push({
          code: "expected_non_delivery_overlaps_delivery",
          layer: "B",
          path: pathPrefix,
          message:
            "expectedNonDeliveries must not overlap any outboxId or orderId in deliveries",
        });
      }
    }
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
  return recordsRaw.length;
}

interface DeliveryAcceptanceTiming {
  hasProvenPriorAcceptance: boolean;
  earliestDeviceAcceptMs: number;
  acceptedPartnerTimestampMs: Set<number>;
  finalDispatchMs: number;
  finalConfirmedMs: number;
}

interface InternalLayerBResult {
  state: VerificationState;
  proof: LayerBProof | null;
  missingRequirements: string[];
  reasons: EvidenceRejection[];
  deliveriesByKey: Map<string, LayerBDeliveryRecord>;
  deliveryTimingByKey: Map<string, DeliveryAcceptanceTiming>;
}

function evaluateLayerBInternal(
  bundleRaw: unknown,
  options: EvaluateEvidenceOptions,
  mode: EvaluationMode,
): InternalLayerBResult {
  if (!isPlainObject(bundleRaw)) {
    return {
      state: "unverified",
      proof: null,
      missingRequirements: [...LIVE_PUSH_REQUIRED_ACCEPTANCE_KEYS.B],
      reasons: [],
      deliveriesByKey: new Map(),
      deliveryTimingByKey: new Map(),
    };
  }

  const rejections: EvidenceRejection[] = [];
  const missingRequirements: string[] = [];

  const { candidateSha, deployedSha } = checkProvenanceAndSha(
    bundleRaw,
    options,
    mode,
    "B",
    rejections,
    missingRequirements,
  );
  // Scan the root itself, including prohibited field names. C is checked
  // separately and must never invalidate independent endpoint evidence.
  const endpointEvidence = { ...bundleRaw };
  delete endpointEvidence.layerC;
  scanForProhibitedContent(endpointEvidence, "bundle", "common", rejections);

  const layerBRaw = bundleRaw.layerB;
  if (layerBRaw !== undefined && !isPlainObject(layerBRaw)) {
    rejections.push({
      code: "layer_b_invalid_shape",
      layer: "B",
      path: "layerB",
      message: "layerB must be an object",
    });
  }
  const layerB = isPlainObject(layerBRaw) ? layerBRaw : null;
  const authRaw = layerB?.authorization;
  if (layerB && authRaw !== undefined && !isPlainObject(authRaw)) {
    rejections.push({
      code: "layer_b_invalid_shape",
      layer: "B",
      path: "layerB.authorization",
      message: "layerB.authorization must be an object",
    });
  }
  const auth = isPlainObject(authRaw) ? authRaw : null;
  if (
    !layerB ||
    !auth ||
    auth.authorized !== true ||
    isPlaceholderApproval(auth.approvalRef) ||
    isPlaceholderApproval(auth.partnerCode) ||
    isPlaceholderApproval(auth.endpointCode) ||
    isPlaceholderApproval(auth.entrySlug) ||
    isExplicitPlaceholderString(auth.endpointUrl)
  ) {
    missingRequirements.push("authorized_partner_test_endpoint");
  }

  const deliveriesRaw = layerB?.deliveries;
  if (layerB && deliveriesRaw !== undefined && !Array.isArray(deliveriesRaw)) {
    rejections.push({
      code: "layer_b_invalid_shape",
      layer: "B",
      path: "layerB.deliveries",
      message: "layerB.deliveries must be an array",
    });
  }
  const deliveries = Array.isArray(deliveriesRaw) ? deliveriesRaw : null;
  if (!deliveries || deliveries.length === 0) {
    missingRequirements.push(
      "partner_endpoint_receipt_and_durable_outbox_evidence",
    );
  } else if (deliveries.every(isDeliveryStubWithoutReceiptOrOutbox)) {
    missingRequirements.push(
      "partner_endpoint_receipt_and_durable_outbox_evidence",
    );
    if (
      auth &&
      auth.authorized === true &&
      auth.endpointUrl !== undefined &&
      !isExplicitPlaceholderString(auth.endpointUrl)
    ) {
      const stubUrlCheck = validatePublicHttpsEndpointUrl(
        auth.endpointUrl,
        mode,
      );
      if (!stubUrlCheck.ok) {
        rejections.push({
          code: "endpoint_url_disallowed",
          layer: "B",
          path: "layerB.authorization.endpointUrl",
          message: stubUrlCheck.reason,
        });
      }
    }
    deliveries.forEach((stubRaw, stubIdx) => {
      if (!isPlainObject(stubRaw)) return;
      const stubPath = `layerB.deliveries[${stubIdx}]`;
      if (
        stubRaw.channel === "none" ||
        stubRaw.failureReason === "no_notification_channel"
      ) {
        rejections.push({
          code: "expected_non_delivery_counted_as_success",
          layer: "B",
          path: stubPath,
          message:
            "no_notification_channel record must not appear in accepted deliveries",
        });
      } else if (
        stubRaw.channel !== undefined &&
        stubRaw.channel !== "partner_webhook"
      ) {
        rejections.push({
          code: "non_partner_webhook_channel_forbidden",
          layer: "B",
          path: `${stubPath}.channel`,
          message:
            'Layer B delivery channel must explicitly equal "partner_webhook"',
        });
      }
      if (
        stubRaw.failureReason !== undefined &&
        stubRaw.failureReason !== null
      ) {
        rejections.push({
          code: "accepted_delivery_has_failure_reason",
          layer: "B",
          path: `${stubPath}.failureReason`,
          message: "Accepted Layer B delivery must not carry a failureReason",
        });
      }
      if (
        (stubRaw.candidateSha !== undefined &&
          candidateSha &&
          stubRaw.candidateSha !== candidateSha) ||
        (stubRaw.deployedSha !== undefined &&
          deployedSha &&
          stubRaw.deployedSha !== deployedSha)
      ) {
        rejections.push({
          code: "record_sha_mismatch",
          layer: "B",
          path: `${stubPath}.candidateSha`,
          message:
            "Delivery record SHA does not match bundle candidateSha/deployedSha",
        });
      }
    });
  }

  const uniqueMissing = Array.from(new Set(missingRequirements));
  if (rejections.length > 0 && uniqueMissing.length > 0) {
    return {
      state: "rejected",
      proof: null,
      missingRequirements: uniqueMissing,
      reasons: rejections,
      deliveriesByKey: new Map(),
      deliveryTimingByKey: new Map(),
    };
  }
  if (uniqueMissing.length > 0) {
    return {
      state: "unverified",
      proof: null,
      missingRequirements: uniqueMissing,
      reasons: [],
      deliveriesByKey: new Map(),
      deliveryTimingByKey: new Map(),
    };
  }

  const resolvedAuth = auth!;
  const resolvedDeliveries = deliveries!;
  const generatedMs = parseUtcMs(bundleRaw.generatedAtUtc);
  if (generatedMs === null) {
    rejections.push({
      code: "invalid_generation_timestamp",
      layer: "common",
      path: "generatedAtUtc",
      message: "A UTC generation timestamp is required to bound observations",
    });
  }

  const urlCheck = validatePublicHttpsEndpointUrl(
    resolvedAuth.endpointUrl,
    mode,
  );
  if (!urlCheck.ok) {
    rejections.push({
      code: "endpoint_url_disallowed",
      layer: "B",
      path: "layerB.authorization.endpointUrl",
      message: urlCheck.reason,
    });
  }

  const bindingRaw = layerB!.bindingSnapshot;
  const binding = isPlainObject(bindingRaw) ? bindingRaw : null;
  let bindingActivatedAtMs: number | null = null;
  let deadlineMs: number = PARTNER_NOTIFICATION_ATTEMPT_TIMEOUT_MS;

  if (!binding) {
    rejections.push({
      code: "missing_binding_snapshot",
      layer: "B",
      path: "layerB.bindingSnapshot",
      message: "Layer B binding snapshot object is required",
    });
  } else {
    const requiredBindingStrings = [
      "bindingId",
      "entrySlug",
      "tenantId",
      "entryTenantId",
      "webhookTenantId",
      "partnerId",
      "entryPartnerId",
      "webhookId",
      "validatedEndpointFingerprint",
      "currentEndpointFingerprint",
      "hmacSecretVersion",
    ] as const;
    for (const field of requiredBindingStrings) {
      if (!isNonEmptyString(binding[field])) {
        rejections.push({
          code: "binding_field_missing",
          layer: "B",
          path: `layerB.bindingSnapshot.${field}`,
          message: `bindingSnapshot.${field} must be a non-empty string`,
        });
      }
    }
    if (
      isExplicitPlaceholderString(binding.bindingId) ||
      isExplicitPlaceholderString(binding.webhookId) ||
      isExplicitPlaceholderString(binding.tenantId) ||
      isExplicitPlaceholderString(binding.entryTenantId) ||
      isExplicitPlaceholderString(binding.webhookTenantId) ||
      isExplicitPlaceholderString(binding.partnerId) ||
      isExplicitPlaceholderString(binding.entryPartnerId)
    ) {
      missingRequirements.push("authorized_partner_test_endpoint");
    }

    if (binding.state !== "ready") {
      rejections.push({
        code: "binding_not_ready",
        layer: "B",
        path: "layerB.bindingSnapshot.state",
        message: 'Binding state must be "ready"',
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
      !isNonEmptyString(binding.tenantId) ||
      !isNonEmptyString(binding.entryTenantId) ||
      !isNonEmptyString(binding.webhookTenantId) ||
      !isNonEmptyString(binding.partnerId) ||
      !isNonEmptyString(binding.entryPartnerId) ||
      !isNonEmptyString(binding.entrySlug) ||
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
    if (!isPositiveSafeInteger(binding.version)) {
      rejections.push({
        code: "binding_version_invalid",
        layer: "B",
        path: "layerB.bindingSnapshot.version",
        message: "bindingSnapshot.version must be a positive integer",
      });
    }
    if (!isPositiveSafeInteger(binding.secretVersion)) {
      rejections.push({
        code: "binding_secret_version_invalid",
        layer: "B",
        path: "layerB.bindingSnapshot.secretVersion",
        message: "bindingSnapshot.secretVersion must be a positive integer",
      });
    } else if (
      isNonEmptyString(binding.hmacSecretVersion) &&
      binding.hmacSecretVersion !== `v${binding.secretVersion}`
    ) {
      rejections.push({
        code: "hmac_secret_version_mismatch",
        layer: "B",
        path: "layerB.bindingSnapshot.hmacSecretVersion",
        message:
          "bindingSnapshot.hmacSecretVersion must match frozen endpoint secretVersion",
      });
    }
    if (
      binding.ownerRef !== undefined &&
      binding.ownerRef !== null &&
      typeof binding.ownerRef !== "string"
    ) {
      rejections.push({
        code: "binding_field_missing",
        layer: "B",
        path: "layerB.bindingSnapshot.ownerRef",
        message: "bindingSnapshot.ownerRef must be a string, null, or omitted",
      });
    }

    let activationTransitionValid = false;
    if (binding.activationTransition !== undefined) {
      const transition = binding.activationTransition;
      if (
        isPlainObject(transition) &&
        isExplicitPlaceholderString(transition.bindingId)
      ) {
        missingRequirements.push("authorized_partner_test_endpoint");
      }
      const transitionValidShape =
        isPlainObject(transition) &&
        isNonEmptyString(transition.bindingId) &&
        isNonEmptyString(binding.bindingId) &&
        transition.bindingId === binding.bindingId &&
        isPositiveSafeInteger(transition.fromVersion) &&
        isPositiveSafeInteger(transition.toVersion) &&
        isPositiveSafeInteger(binding.version) &&
        transition.toVersion === binding.version &&
        transition.fromVersion === binding.version - 1 &&
        (transition.fromState === "test_pending" ||
          transition.fromState === "disabled") &&
        transition.toState === "ready" &&
        isNonEmptyString(transition.validatedEndpointFingerprint) &&
        SHA256_HEX_RE.test(transition.validatedEndpointFingerprint) &&
        transition.validatedEndpointFingerprint ===
          binding.validatedEndpointFingerprint &&
        transition.validatedEndpointFingerprint ===
          binding.currentEndpointFingerprint &&
        parseUtcMs(transition.activatedAtUtc) !== null;
      if (!transitionValidShape) {
        rejections.push({
          code: "binding_activation_transition_invalid",
          layer: "B",
          path: "layerB.bindingSnapshot.activationTransition",
          message:
            "bindingSnapshot.activationTransition must match bindingId, version-1 -> version ready transition, valid timestamp, and unchanged validatedEndpointFingerprint",
        });
      } else {
        activationTransitionValid = true;
        bindingActivatedAtMs = parseUtcMs(transition.activatedAtUtc);
      }
    }

    const contractVersionMatches =
      isPositiveSafeInteger(binding.contractTestBindingVersion) &&
      isPositiveSafeInteger(binding.version) &&
      (binding.contractTestBindingVersion === binding.version ||
        (binding.contractTestBindingVersion === binding.version - 1 &&
          activationTransitionValid));

    if (
      binding.contractTestEvent !== PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT ||
      binding.contractTestPassed !== true ||
      !contractVersionMatches
    ) {
      rejections.push({
        code: "contract_test_version_mismatch",
        layer: "B",
        path: "layerB.bindingSnapshot.contractTestBindingVersion",
        message: `Contract test (${PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT}) must pass on the active binding version or version-1 with valid same-fingerprint activationTransition evidence`,
      });
    }

    let endpointEventsValid = false;
    const validEndpointEvents: string[] = [];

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
      const endpointEventSet = new Set<string>();
      let allEndpointEventsValid = true;
      for (const extEv of binding.endpointEvents) {
        if (
          !isNonEmptyString(extEv) ||
          extEv.includes("*") ||
          !ALLOWED_ENDPOINT_EVENTS.has(extEv)
        ) {
          allEndpointEventsValid = false;
          rejections.push({
            code: "event_allowlist_wildcard_or_invalid",
            layer: "B",
            path: "layerB.bindingSnapshot.endpointEvents",
            message:
              "Endpoint event allowlist contains an invalid or wildcard event",
          });
        } else {
          endpointEventSet.add(extEv);
          validEndpointEvents.push(extEv);
        }
      }
      endpointEventsValid = allEndpointEventsValid;

      if (!endpointEventSet.has(PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT)) {
        rejections.push({
          code: "endpoint_missing_contract_test_event",
          layer: "B",
          path: "layerB.bindingSnapshot.endpointEvents",
          message: `endpointEvents must subscribe to "${PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT}" for binding contract test`,
        });
      }

      for (const internalEv of binding.bindingEventTypes) {
        if (!isNonEmptyString(internalEv) || internalEv.includes("*")) {
          rejections.push({
            code: "event_allowlist_wildcard_or_invalid",
            layer: "B",
            path: "layerB.bindingSnapshot.bindingEventTypes",
            message: "Invalid or wildcard binding eventType",
          });
          continue;
        }
        if (internalEv === "trip_cancelled") {
          rejections.push({
            code: "binding_event_trip_cancelled_unsupported",
            layer: "B",
            path: "layerB.bindingSnapshot.bindingEventTypes",
            message:
              "PUT binding API currently rejects trip_cancelled (SR-LIVE-PUSH-001.md §5.2 restriction)",
          });
          continue;
        }
        if (!CONFIGURABLE_BINDING_EVENT_TYPES.has(internalEv)) {
          rejections.push({
            code: "event_allowlist_wildcard_or_invalid",
            layer: "B",
            path: "layerB.bindingSnapshot.bindingEventTypes",
            message: "Invalid binding eventType",
          });
          continue;
        }
        const expectedExternal =
          PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME[
            internalEv as PartnerPassengerEventType
          ];
        if (!endpointEventSet.has(expectedExternal)) {
          rejections.push({
            code: "endpoint_event_allowlist_mismatch",
            layer: "B",
            path: "layerB.bindingSnapshot.endpointEvents",
            message: `endpointEvents is missing external event "${expectedExternal}" for "${internalEv}"`,
          });
        }
      }
    }

    if (
      !isNonEmptyString(binding.validatedEndpointFingerprint) ||
      !SHA256_HEX_RE.test(binding.validatedEndpointFingerprint) ||
      binding.validatedEndpointFingerprint !==
        binding.currentEndpointFingerprint
    ) {
      rejections.push({
        code: "endpoint_fingerprint_mismatch",
        layer: "B",
        path: "layerB.bindingSnapshot.validatedEndpointFingerprint",
        message:
          "validatedEndpointFingerprint must be a SHA-256 hex digest matching currentEndpointFingerprint",
      });
    } else if (
      urlCheck.ok &&
      endpointEventsValid &&
      isPositiveSafeInteger(binding.secretVersion)
    ) {
      const expectedFingerprint = computePartnerEndpointFingerprint({
        url: String(resolvedAuth.endpointUrl),
        events: validEndpointEvents,
        secretVersion: binding.secretVersion,
        ownerRef:
          typeof binding.ownerRef === "string" || binding.ownerRef === null
            ? binding.ownerRef
            : null,
      });
      if (binding.validatedEndpointFingerprint !== expectedFingerprint) {
        rejections.push({
          code: "endpoint_fingerprint_mismatch",
          layer: "B",
          path: "layerB.bindingSnapshot.validatedEndpointFingerprint",
          message:
            "validatedEndpointFingerprint does not match endpoint URL, events, secretVersion, and ownerRef",
        });
      }
    }

    if (!isRetryPolicy(binding.retryPolicySnapshot)) {
      rejections.push({
        code: "retry_policy_snapshot_invalid",
        layer: "B",
        path: "layerB.bindingSnapshot.retryPolicySnapshot",
        message:
          "retryPolicySnapshot violates required numeric types, retryableStatusCodes, or platform timeout (10s) / fixed 4 KiB ack body cap",
      });
    } else if (
      "attemptTimeoutMs" in binding.retryPolicySnapshot &&
      isPositiveSafeInteger(binding.retryPolicySnapshot.attemptTimeoutMs)
    ) {
      deadlineMs = binding.retryPolicySnapshot.attemptTimeoutMs;
    }
  }

  const seenReceiptOwnership = new Map<
    string,
    { outboxId: string; deliveryId: string }
  >();
  const seenOrderSequences = new Map<string, string>();
  const orderSequenceEntries = new Map<
    string,
    Array<{
      outboxId: string;
      eventSequence: number;
      queuedAtMs: number;
      occurredAtMs: number;
      index: number;
    }>
  >();
  const seenOrderRoutes = new Map<
    string,
    {
      tenantId: string;
      partnerId: string;
      entrySlug: string;
      partnerUserRef: string;
      rideRef: string;
      frozenAtMs: number;
    }
  >();
  const seenOutboxToDelivery = new Map<string, string>();
  const seenDeliveryToOutbox = new Map<string, string>();
  const seenDeliveredOutboxIds = new Set<string>();
  const seenDeliveredDeliveryIds = new Set<string>();
  const seenRideRefToOrderId = new Map<string, string>();
  const seenLocalReceiptRowIds = new Set<string>();
  const seenReceiptDedupeKeys = new Set<string>();
  const uniqueAcceptedDeliveryIds = new Set<string>();
  const deliveryOutboxIds = new Set<string>();
  const deliveryOrderIds = new Set<string>();
  const verifiedReceiptIds = new Set<string>();
  const deliveriesByKey = new Map<string, LayerBDeliveryRecord>();
  const deliveryTimingByKey = new Map<string, DeliveryAcceptanceTiming>();
  let latestAcceptedMs = -Infinity;

  resolvedDeliveries.forEach((recordRaw, index) => {
    const pathPrefix = `layerB.deliveries[${index}]`;
    if (!isPlainObject(recordRaw)) {
      rejections.push({
        code: "delivery_record_invalid",
        layer: "B",
        path: pathPrefix,
        message: "Delivery record must be an object",
      });
      return;
    }

    if (
      recordRaw.channel === "none" ||
      recordRaw.failureReason === "no_notification_channel"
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

    if (recordRaw.channel !== "partner_webhook") {
      rejections.push({
        code: "non_partner_webhook_channel_forbidden",
        layer: "B",
        path: `${pathPrefix}.channel`,
        message:
          'Layer B delivery channel must explicitly equal "partner_webhook"',
      });
    }
    if (
      recordRaw.failureReason !== undefined &&
      recordRaw.failureReason !== null
    ) {
      rejections.push({
        code: "accepted_delivery_has_failure_reason",
        layer: "B",
        path: `${pathPrefix}.failureReason`,
        message: "Accepted Layer B delivery must not carry a failureReason",
      });
    }

    const requiredRecordStrings = [
      "outboxId",
      "notificationId",
      "deliveryId",
      "orderId",
      "rideRef",
      "entrySlug",
      "tenantId",
      "partnerId",
      "partnerUserRef",
      "eventType",
      "wireEvent",
      "wirePayloadHash",
    ] as const;
    for (const field of requiredRecordStrings) {
      if (!isNonEmptyString(recordRaw[field])) {
        rejections.push({
          code: "delivery_required_field_missing",
          layer: "B",
          path: `${pathPrefix}.${field}`,
          message: `Delivery record ${field} must be a non-empty string`,
        });
      }
    }

    const outboxId = isNonEmptyString(recordRaw.outboxId)
      ? recordRaw.outboxId
      : "";
    const notificationId = isNonEmptyString(recordRaw.notificationId)
      ? recordRaw.notificationId
      : "";
    const deliveryId = isNonEmptyString(recordRaw.deliveryId)
      ? recordRaw.deliveryId
      : "";
    const orderId = isNonEmptyString(recordRaw.orderId)
      ? recordRaw.orderId
      : "";
    const rideRef = isNonEmptyString(recordRaw.rideRef)
      ? recordRaw.rideRef
      : "";
    const entrySlug = isNonEmptyString(recordRaw.entrySlug)
      ? recordRaw.entrySlug
      : "";
    const tenantId = isNonEmptyString(recordRaw.tenantId)
      ? recordRaw.tenantId
      : "";
    const partnerId = isNonEmptyString(recordRaw.partnerId)
      ? recordRaw.partnerId
      : "";
    const partnerUserRef = isNonEmptyString(recordRaw.partnerUserRef)
      ? recordRaw.partnerUserRef
      : "";

    const outboxIdIsPlaceholder = isExplicitPlaceholderString(outboxId);
    const notificationIdIsPlaceholder =
      isExplicitPlaceholderString(notificationId);
    const deliveryIdIsPlaceholder = isExplicitPlaceholderString(deliveryId);
    const orderIdIsPlaceholder = isExplicitPlaceholderString(orderId);
    const rideRefIsPlaceholder = isExplicitPlaceholderString(rideRef);
    const partnerUserRefIsPlaceholder =
      isExplicitPlaceholderString(partnerUserRef);
    const correlationHasPlaceholder =
      outboxIdIsPlaceholder ||
      notificationIdIsPlaceholder ||
      deliveryIdIsPlaceholder ||
      orderIdIsPlaceholder ||
      rideRefIsPlaceholder ||
      partnerUserRefIsPlaceholder;
    if (correlationHasPlaceholder) {
      missingRequirements.push(
        "partner_endpoint_receipt_and_durable_outbox_evidence",
      );
    }

    if (outboxId && !outboxIdIsPlaceholder) {
      deliveryOutboxIds.add(outboxId);
      if (seenDeliveredOutboxIds.has(outboxId)) {
        rejections.push({
          code: "duplicate_delivered_notification_record",
          layer: "B",
          path: `${pathPrefix}.outboxId`,
          message:
            "Duplicate delivered notification record for same outboxId; already-delivered rows cannot be reclaimed (represent retries under attempts[])",
        });
      } else {
        seenDeliveredOutboxIds.add(outboxId);
      }
    }
    if (orderId && !orderIdIsPlaceholder) deliveryOrderIds.add(orderId);
    if (deliveryId && !deliveryIdIsPlaceholder) {
      if (seenDeliveredDeliveryIds.has(deliveryId)) {
        rejections.push({
          code: "duplicate_delivered_notification_record",
          layer: "B",
          path: `${pathPrefix}.deliveryId`,
          message:
            "Duplicate delivered notification record for same deliveryId; already-delivered rows cannot be reclaimed (represent retries under attempts[])",
        });
      } else {
        seenDeliveredDeliveryIds.add(deliveryId);
      }
    }
    if (rideRef && orderId && !rideRefIsPlaceholder && !orderIdIsPlaceholder) {
      const existingOrderForRideRef = seenRideRefToOrderId.get(rideRef);
      if (existingOrderForRideRef && existingOrderForRideRef !== orderId) {
        rejections.push({
          code: "duplicate_ride_ref_across_orders",
          layer: "B",
          path: `${pathPrefix}.route.rideRef`,
          message:
            "V0104 ride_ref must be unique per order_id across OrderPartnerNotificationRoute rows",
        });
      } else {
        seenRideRefToOrderId.set(rideRef, orderId);
      }
    }

    if (
      !isNonEmptyString(recordRaw.candidateSha) ||
      !isNonEmptyString(recordRaw.deployedSha) ||
      recordRaw.candidateSha !== candidateSha ||
      recordRaw.deployedSha !== deployedSha
    ) {
      rejections.push({
        code: "record_sha_mismatch",
        layer: "B",
        path: `${pathPrefix}.candidateSha`,
        message:
          "Delivery record SHA does not match bundle candidateSha/deployedSha",
      });
    }

    if (outboxId && notificationId && notificationId !== outboxId) {
      rejections.push({
        code: "notification_outbox_id_mismatch",
        layer: "B",
        path: `${pathPrefix}.notificationId`,
        message: "notificationId must equal outboxId",
      });
    }

    if (
      outboxId &&
      deliveryId &&
      !outboxIdIsPlaceholder &&
      !deliveryIdIsPlaceholder
    ) {
      const priorDeliv = seenOutboxToDelivery.get(outboxId);
      const priorOutbox = seenDeliveryToOutbox.get(deliveryId);
      if (
        (priorDeliv && priorDeliv !== deliveryId) ||
        (priorOutbox && priorOutbox !== outboxId)
      ) {
        rejections.push({
          code: "duplicate_outbox_delivery_mismatch",
          layer: "B",
          path: `${pathPrefix}.deliveryId`,
          message: "outboxId and deliveryId must remain 1:1 across deliveries",
        });
      } else {
        seenOutboxToDelivery.set(outboxId, deliveryId);
        seenDeliveryToOutbox.set(deliveryId, outboxId);
      }
    }

    if (!isPositiveSafeInteger(recordRaw.eventSequence)) {
      rejections.push({
        code: "invalid_event_sequence",
        layer: "B",
        path: `${pathPrefix}.eventSequence`,
        message: "eventSequence must be a positive safe integer",
      });
    } else if (
      orderId &&
      outboxId &&
      !orderIdIsPlaceholder &&
      !outboxIdIsPlaceholder
    ) {
      const seqKey = evidenceKey(orderId, recordRaw.eventSequence);
      const existingOutboxForSeq = seenOrderSequences.get(seqKey);
      if (existingOutboxForSeq && existingOutboxForSeq !== outboxId) {
        rejections.push({
          code: "duplicate_event_sequence",
          layer: "B",
          path: `${pathPrefix}.eventSequence`,
          message: "Order reused eventSequence across distinct outbox rows",
        });
      } else {
        seenOrderSequences.set(seqKey, outboxId);
      }
    }

    if (
      !isNonEmptyString(recordRaw.wirePayloadHash) ||
      !SHA256_HEX_RE.test(recordRaw.wirePayloadHash)
    ) {
      rejections.push({
        code: "invalid_wire_payload_hash",
        layer: "B",
        path: `${pathPrefix}.wirePayloadHash`,
        message: "wirePayloadHash must be a 64-char SHA-256 hex digest",
      });
    }

    const eventType = recordRaw.eventType;
    if (isNonEmptyString(eventType)) {
      if (eventType === "trip_cancelled") {
        rejections.push({
          code: "binding_event_trip_cancelled_unsupported",
          layer: "B",
          path: `${pathPrefix}.eventType`,
          message:
            "trip_cancelled delivery cannot be verified while PUT binding API rejects trip_cancelled (§5.2 restriction)",
        });
      } else if (!CONFIGURABLE_BINDING_EVENT_TYPES.has(eventType)) {
        rejections.push({
          code: "invalid_event_type",
          layer: "B",
          path: `${pathPrefix}.eventType`,
          message: "Unknown or non-deliverable partner passenger eventType",
        });
      } else {
        const expectedWire =
          PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME[
            eventType as PartnerPassengerEventType
          ];
        const wireEnvelopeEvent = isPlainObject(recordRaw.wirePayload)
          ? recordRaw.wirePayload.event
          : undefined;
        if (
          recordRaw.wireEvent !== expectedWire ||
          wireEnvelopeEvent !== expectedWire
        ) {
          rejections.push({
            code: "wire_event_mismatch",
            layer: "B",
            path: `${pathPrefix}.wireEvent`,
            message: `wireEvent and wirePayload.event must equal "${expectedWire}"`,
          });
        }
        if (binding) {
          if (
            !Array.isArray(binding.bindingEventTypes) ||
            !binding.bindingEventTypes.includes(eventType)
          ) {
            rejections.push({
              code: "event_not_in_binding_allowlist",
              layer: "B",
              path: `${pathPrefix}.eventType`,
              message: "Delivery eventType is not in binding.bindingEventTypes",
            });
          }
          if (
            !Array.isArray(binding.endpointEvents) ||
            !binding.endpointEvents.includes(expectedWire)
          ) {
            rejections.push({
              code: "event_not_in_endpoint_allowlist",
              layer: "B",
              path: `${pathPrefix}.wireEvent`,
              message: "Delivery wireEvent is not in binding.endpointEvents",
            });
          }
        }
      }
    }

    if (binding) {
      if (
        entrySlug !== binding.entrySlug ||
        tenantId !== binding.tenantId ||
        partnerId !== binding.partnerId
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

    // Frozen route snapshot validation (partner-notification.transport.ts:88-106)
    const routeRaw = recordRaw.route;
    let routeFrozenMs: number | null = null;
    if (!isPlainObject(routeRaw)) {
      rejections.push({
        code: "order_route_snapshot_missing",
        layer: "B",
        path: `${pathPrefix}.route`,
        message: "Frozen OrderPartnerNotificationRoute snapshot is required",
      });
    } else {
      routeFrozenMs = parseUtcMs(routeRaw.frozenAtUtc);
      if (
        !isNonEmptyString(routeRaw.orderId) ||
        !isNonEmptyString(routeRaw.tenantId) ||
        !isNonEmptyString(routeRaw.partnerId) ||
        !isNonEmptyString(routeRaw.entrySlug) ||
        !isNonEmptyString(routeRaw.partnerUserRef) ||
        !isNonEmptyString(routeRaw.rideRef) ||
        routeRaw.notificationPolicyVersion !==
          ORDER_PARTNER_NOTIFICATION_ROUTE_POLICY_VERSION ||
        routeFrozenMs === null
      ) {
        rejections.push({
          code: "order_route_snapshot_invalid",
          layer: "B",
          path: `${pathPrefix}.route`,
          message:
            "Frozen route must include valid orderId, tenantId, partnerId, entrySlug, partnerUserRef, rideRef, policyVersion, and frozenAtUtc",
        });
      } else {
        if (
          routeRaw.orderId !== orderId ||
          routeRaw.tenantId !== tenantId ||
          routeRaw.partnerId !== partnerId ||
          routeRaw.entrySlug !== entrySlug ||
          routeRaw.partnerUserRef !== partnerUserRef ||
          routeRaw.rideRef !== rideRef
        ) {
          rejections.push({
            code: "order_route_mismatch",
            layer: "B",
            path: `${pathPrefix}.route`,
            message:
              "Delivery identifiers/recipient do not match frozen OrderPartnerNotificationRoute",
          });
        }
        if (!orderIdIsPlaceholder) {
          const priorRoute = seenOrderRoutes.get(orderId);
          if (priorRoute) {
            if (
              priorRoute.tenantId !== routeRaw.tenantId ||
              priorRoute.partnerId !== routeRaw.partnerId ||
              priorRoute.entrySlug !== routeRaw.entrySlug ||
              priorRoute.partnerUserRef !== routeRaw.partnerUserRef ||
              priorRoute.rideRef !== routeRaw.rideRef ||
              priorRoute.frozenAtMs !== routeFrozenMs
            ) {
              rejections.push({
                code: "order_route_mutated",
                layer: "B",
                path: `${pathPrefix}.route`,
                message:
                  "Frozen OrderPartnerNotificationRoute changed across deliveries for the same order",
              });
            }
          } else {
            seenOrderRoutes.set(orderId, {
              tenantId: routeRaw.tenantId,
              partnerId: routeRaw.partnerId,
              entrySlug: routeRaw.entrySlug,
              partnerUserRef: routeRaw.partnerUserRef,
              rideRef: routeRaw.rideRef,
              frozenAtMs: routeFrozenMs,
            });
          }
        }
      }
    }

    // Timestamps validation (must validate shape before comparing wire occurredAt)
    const tsRaw = recordRaw.timestamps;
    let tOcc: number | null = null;
    let tQue: number | null = null;
    let tAtt: number | null = null;
    let tAcc: number | null = null;
    if (!isPlainObject(tsRaw)) {
      rejections.push({
        code: "segmented_latency_timestamps_invalid",
        layer: "B",
        path: `${pathPrefix}.timestamps`,
        message: "Delivery timestamps object is required",
      });
    } else {
      tOcc = parseUtcMs(tsRaw.occurredAtUtc);
      tQue = parseUtcMs(tsRaw.queuedAtUtc);
      tAtt = parseUtcMs(tsRaw.firstAttemptAtUtc);
      tAcc = parseUtcMs(tsRaw.partnerAcceptedAtUtc);
      if (
        tOcc === null ||
        tQue === null ||
        tAtt === null ||
        tAcc === null ||
        !(tOcc <= tQue && tQue <= tAtt && tAtt <= tAcc)
      ) {
        rejections.push({
          code: "segmented_latency_timestamps_invalid",
          layer: "B",
          path: `${pathPrefix}.timestamps`,
          message:
            "Segmented timestamps must be valid UTC ISO and monotonic: occurred <= queued <= firstAttempt <= partnerAccepted",
        });
      }
      if (
        routeFrozenMs !== null &&
        ((tOcc !== null && routeFrozenMs > tOcc) ||
          (tQue !== null && routeFrozenMs > tQue))
      ) {
        rejections.push({
          code: "order_route_frozen_after_event",
          layer: "B",
          path: `${pathPrefix}.route.frozenAtUtc`,
          message:
            "Frozen OrderPartnerNotificationRoute frozenAtUtc must be <= occurredAtUtc and queuedAtUtc",
        });
      }
      if (
        bindingActivatedAtMs !== null &&
        tAtt !== null &&
        bindingActivatedAtMs > tAtt
      ) {
        rejections.push({
          code: "binding_activated_after_dispatch",
          layer: "B",
          path: `${pathPrefix}.timestamps.firstAttemptAtUtc`,
          message:
            "Binding activationTransition.activatedAtUtc must be <= delivery firstAttemptAtUtc",
        });
      }
    }

    if (
      orderId &&
      outboxId &&
      !orderIdIsPlaceholder &&
      !outboxIdIsPlaceholder &&
      isPositiveSafeInteger(recordRaw.eventSequence) &&
      tQue !== null &&
      tOcc !== null
    ) {
      const entries = orderSequenceEntries.get(orderId) ?? [];
      entries.push({
        outboxId,
        eventSequence: recordRaw.eventSequence,
        queuedAtMs: tQue,
        occurredAtMs: tOcc,
        index,
      });
      orderSequenceEntries.set(orderId, entries);
    }

    const wireEnvelope = validateWirePayloadAllowlist(
      recordRaw.wirePayload,
      eventType,
      index,
      rejections,
    );
    let actualWireBytes = "";
    let actualWireHash = "";
    if (isPlainObject(recordRaw.wirePayload)) {
      actualWireBytes = computePartnerNotificationWireBytes(
        recordRaw.wirePayload,
      );
      actualWireHash = computePartnerNotificationWireHash(
        recordRaw.wirePayload,
      );
      if (
        isNonEmptyString(recordRaw.wirePayloadHash) &&
        SHA256_HEX_RE.test(recordRaw.wirePayloadHash) &&
        recordRaw.wirePayloadHash !== actualWireHash
      ) {
        rejections.push({
          code: "wire_payload_hash_mismatch",
          layer: "B",
          path: `${pathPrefix}.wirePayloadHash`,
          message:
            "wirePayloadHash does not match SHA-256 of canonical snake_case wire bytes",
        });
      }

      if (wireEnvelope && isPlainObject(recordRaw.wirePayload.data)) {
        const data = recordRaw.wirePayload.data;
        if (
          wireEnvelope.deliveryId !== deliveryId ||
          wireEnvelope.tenantId !== tenantId ||
          (tOcc !== null && wireEnvelope.occurredAtMs !== tOcc) ||
          data.notification_id !== notificationId ||
          data.partner_entry_slug !== entrySlug ||
          wireEnvelope.partnerUserRef !== partnerUserRef ||
          wireEnvelope.rideRef !== rideRef ||
          data.event_sequence !== recordRaw.eventSequence
        ) {
          rejections.push({
            code: "wire_payload_correlation_mismatch",
            layer: "B",
            path: `${pathPrefix}.wirePayload`,
            message:
              "wirePayload envelope/data identifiers or recipient do not match delivery/route record",
          });
        }
      }

      if (
        wireEnvelope &&
        wireEnvelope.valid &&
        ((tQue !== null && tQue >= wireEnvelope.expiresAtMs) ||
          (tAtt !== null && tAtt >= wireEnvelope.expiresAtMs))
      ) {
        rejections.push({
          code: "notification_expired_before_attempt",
          layer: "B",
          path: `${pathPrefix}.wirePayload.data.expires_at`,
          message:
            "Notification expires_at must be strictly after queuedAtUtc and actual dispatch attempt timestamp",
        });
      }

      if (
        wireEnvelope &&
        wireEnvelope.valid &&
        isNonEmptyString(eventType) &&
        Object.prototype.hasOwnProperty.call(
          PARTNER_PASSENGER_EVENT_DEFAULT_TTL_SECONDS,
          eventType,
        )
      ) {
        const maxExpiresAtMs =
          wireEnvelope.occurredAtMs +
          PARTNER_PASSENGER_EVENT_DEFAULT_TTL_SECONDS[
            eventType as PartnerPassengerEventType
          ] *
            1000;
        if (wireEnvelope.expiresAtMs > maxExpiresAtMs) {
          rejections.push({
            code: "notification_expiry_exceeds_event_ttl",
            layer: "B",
            path: `${pathPrefix}.wirePayload.data.expires_at`,
            message:
              "Notification expires_at must not exceed occurredAt + event default TTL (shorter expiry is permitted)",
          });
        }
      }
    }

    // HTTP transport validation
    const httpRaw = recordRaw.http;
    if (!isPlainObject(httpRaw)) {
      rejections.push({
        code: "http_metadata_missing",
        layer: "B",
        path: `${pathPrefix}.http`,
        message: "Delivery http transport metadata object is required",
      });
    } else {
      if (
        !isPositiveSafeInteger(httpRaw.status) ||
        !ELIGIBLE_ACK_HTTP_STATUSES.has(httpRaw.status)
      ) {
        rejections.push({
          code: "http_status_not_eligible",
          layer: "B",
          path: `${pathPrefix}.http.status`,
          message: "HTTP status must be 200, 201, or 202",
        });
      }
      if (
        httpRaw.redirectFollowed !== false ||
        httpRaw.dnsResolvedPrivateIp !== false
      ) {
        rejections.push({
          code: "transport_security_violation",
          layer: "B",
          path: `${pathPrefix}.http`,
          message: "HTTP redirects and private DNS resolutions are forbidden",
        });
      }
      if (httpRaw.hmacVerified !== true) {
        rejections.push({
          code: "hmac_verification_failed",
          layer: "B",
          path: `${pathPrefix}.http.hmacVerified`,
          message: "HMAC-SHA256 verification must pass",
        });
      }
      if (
        !isPositiveSafeInteger(httpRaw.secretVersion) ||
        (binding &&
          isPositiveSafeInteger(binding.secretVersion) &&
          httpRaw.secretVersion !== binding.secretVersion)
      ) {
        rejections.push({
          code: "hmac_secret_version_mismatch",
          layer: "B",
          path: `${pathPrefix}.http.secretVersion`,
          message:
            "Delivery HTTP signing secretVersion must match frozen bindingSnapshot.secretVersion",
        });
      }
      if (
        !isPositiveSafeInteger(httpRaw.ackBodyBytes) ||
        httpRaw.ackBodyBytes > PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES
      ) {
        rejections.push({
          code: "ack_body_size_invalid",
          layer: "B",
          path: `${pathPrefix}.http.ackBodyBytes`,
          message: `ACK body bytes must be a positive integer in 1..${PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES}`,
        });
      }
    }

    // ACK validation
    const ackRaw = recordRaw.ack;
    let ackReceiptId = "";
    let ackReceiptIsPlaceholder = false;
    let ackStatus = "";
    if (!isPlainObject(ackRaw)) {
      rejections.push({
        code: "ack_missing_or_invalid",
        layer: "B",
        path: `${pathPrefix}.ack`,
        message: "Delivery ack object is required",
      });
    } else {
      if (
        ackRaw.schema_version !== undefined &&
        ackRaw.schema_version !== PARTNER_NOTIFICATION_SCHEMA_VERSION
      ) {
        rejections.push({
          code: "ack_schema_version_invalid",
          layer: "B",
          path: `${pathPrefix}.ack.schema_version`,
          message: `partner_ack_v1 schema_version must be omitted or "${PARTNER_NOTIFICATION_SCHEMA_VERSION}"`,
        });
      }
      if (
        !isNonEmptyString(ackRaw.notification_id) ||
        !isNonEmptyString(ackRaw.delivery_id) ||
        !isNonEmptyString(ackRaw.partner_entry_slug) ||
        ackRaw.notification_id !== notificationId ||
        ackRaw.delivery_id !== deliveryId ||
        ackRaw.partner_entry_slug !== entrySlug
      ) {
        rejections.push({
          code: "ack_identity_mismatch",
          layer: "B",
          path: `${pathPrefix}.ack`,
          message:
            "ACK notification_id, delivery_id, and partner_entry_slug must be non-empty and match request",
        });
      }
      if (
        !isNonEmptyString(ackRaw.status) ||
        !(PARTNER_NOTIFICATION_ACK_STATUSES as readonly string[]).includes(
          ackRaw.status,
        )
      ) {
        rejections.push({
          code: "ack_status_invalid",
          layer: "B",
          path: `${pathPrefix}.ack.status`,
          message: "ACK status must be accepted or duplicate",
        });
      } else {
        ackStatus = ackRaw.status;
      }
      if (!isNonEmptyString(ackRaw.receipt_id)) {
        rejections.push({
          code: "ack_receipt_missing",
          layer: "B",
          path: `${pathPrefix}.ack.receipt_id`,
          message: "ACK receipt_id must be a non-empty string",
        });
      } else if (
        isSyntheticReceiptId(ackRaw.receipt_id, outboxId, notificationId)
      ) {
        rejections.push({
          code: "synthetic_receipt_id_forbidden",
          layer: "B",
          path: `${pathPrefix}.ack.receipt_id`,
          message: "Synthetic receipt_id is forbidden",
        });
      } else if (isExplicitPlaceholderString(ackRaw.receipt_id)) {
        ackReceiptIsPlaceholder = true;
        ackReceiptId = ackRaw.receipt_id;
        missingRequirements.push(
          "partner_endpoint_receipt_and_durable_outbox_evidence",
        );
      } else {
        ackReceiptId = ackRaw.receipt_id;
      }
      const minAckBytes = computeMinimalPartnerAckBytes(ackRaw);
      if (minAckBytes !== null) {
        if (minAckBytes > PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES) {
          rejections.push({
            code: "ack_body_size_invalid",
            layer: "B",
            path: `${pathPrefix}.ack`,
            message: `Minimal partner_ack_v1 payload (${minAckBytes} UTF-8 bytes) exceeds ${PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES} bytes`,
          });
        } else if (
          isPlainObject(httpRaw) &&
          isPositiveSafeInteger(httpRaw.ackBodyBytes) &&
          httpRaw.ackBodyBytes <= PARTNER_NOTIFICATION_MAX_ACK_BODY_BYTES &&
          httpRaw.ackBodyBytes < minAckBytes
        ) {
          rejections.push({
            code: "ack_body_size_invalid",
            layer: "B",
            path: `${pathPrefix}.http.ackBodyBytes`,
            message: `Reported ackBodyBytes (${httpRaw.ackBodyBytes}) is smaller than minimal partner_ack_v1 UTF-8 payload (${minAckBytes} bytes)`,
          });
        }
      }
    }

    // Outbox validation
    const outboxRaw = recordRaw.outbox;
    let outboxAttemptCount = 0;
    let tOutDel: number | null = null;
    if (!isPlainObject(outboxRaw)) {
      rejections.push({
        code: "outbox_readback_mismatch",
        layer: "B",
        path: `${pathPrefix}.outbox`,
        message: "Outbox durable readback object is required",
      });
    } else {
      const pnRaw = outboxRaw.partnerNotification;
      tOutDel = parseUtcMs(outboxRaw.deliveredAtUtc);
      const tOutNext = parseUtcMs(outboxRaw.nextAttemptAtUtc);
      if (tOutDel === null || tOutNext === null || tOutDel !== tOutNext) {
        rejections.push({
          code: "outbox_readback_mismatch",
          layer: "B",
          path: `${pathPrefix}.outbox.nextAttemptAtUtc`,
          message:
            "Outbox deliveredAtUtc and nextAttemptAtUtc must be valid matching UTC timestamps on delivery",
        });
      } else {
        if (
          (tAtt !== null && tOutDel < tAtt) ||
          (tAcc !== null && tOutDel < tAcc) ||
          (generatedMs !== null && tOutDel > generatedMs)
        ) {
          rejections.push({
            code: "segmented_latency_timestamps_invalid",
            layer: "B",
            path: `${pathPrefix}.outbox.deliveredAtUtc`,
            message:
              "Outbox writeback must follow the send and ACK and cannot postdate evidence generation",
          });
        }
      }

      if (
        !isNonEmptyString(outboxRaw.outboxId) ||
        outboxRaw.outboxId !== outboxId ||
        outboxRaw.status !== "delivered" ||
        !isPositiveSafeInteger(outboxRaw.attemptCount) ||
        !isPlainObject(pnRaw) ||
        pnRaw.deliveryTarget !== PARTNER_NOTIFICATION_DELIVERY_TARGETS[0] ||
        pnRaw.deliveryStage !== "partner_accepted" ||
        pnRaw.downstreamStatus !==
          PARTNER_NOTIFICATION_DOWNSTREAM_STATUSES[0] ||
        !isNonEmptyString(pnRaw.receiptId) ||
        pnRaw.receiptId !== ackReceiptId ||
        pnRaw.failureReason !== null ||
        pnRaw.retryDisposition !== "none" ||
        !isNonEmptyString(pnRaw.expiresAtUtc) ||
        (wireEnvelope?.expiresAtUtc &&
          parseUtcMs(pnRaw.expiresAtUtc) !== wireEnvelope.expiresAtMs)
      ) {
        rejections.push({
          code: "outbox_readback_mismatch",
          layer: "B",
          path: `${pathPrefix}.outbox`,
          message:
            "Outbox durable readback does not match partner_accepted contract",
        });
      }
      if (isPositiveSafeInteger(outboxRaw.attemptCount)) {
        outboxAttemptCount = outboxRaw.attemptCount;
      }
    }

    if (ackStatus === "duplicate" && dispatchCount(recordRaw.attempts) < 2) {
      rejections.push({
        code: "unexpected_duplicate_on_first_attempt",
        layer: "B",
        path: `${pathPrefix}.ack.status`,
        message:
          "ACK status 'duplicate' requires a prior dispatch, not just a reserved claim",
      });
    }

    // Deduplication & retry content integrity
    if (
      ackReceiptId &&
      !ackReceiptIsPlaceholder &&
      !correlationHasPlaceholder &&
      outboxId &&
      deliveryId
    ) {
      const priorOwner = seenReceiptOwnership.get(ackReceiptId);
      if (
        priorOwner &&
        (priorOwner.outboxId !== outboxId ||
          priorOwner.deliveryId !== deliveryId)
      ) {
        rejections.push({
          code: "duplicate_receipt_id_reused",
          layer: "B",
          path: `${pathPrefix}.ack.receipt_id`,
          message: "receipt_id was reused across distinct notifications",
        });
      } else {
        seenReceiptOwnership.set(ackReceiptId, { outboxId, deliveryId });
      }
      verifiedReceiptIds.add(ackReceiptId);
    }

    if (deliveryId && !ackReceiptIsPlaceholder && !correlationHasPlaceholder) {
      uniqueAcceptedDeliveryIds.add(deliveryId);
    }

    // V0105 deliveryContext validation
    const ctxRaw = recordRaw.deliveryContext;
    // V0105 stores the immutable first-attempt policy. The endpoint's current
    // budget, status codes and backoff cannot replace that snapshot.
    let effectiveRetryPolicy: WebhookRetryPolicyRecord | null = null;
    if (!isPlainObject(ctxRaw)) {
      rejections.push({
        code: "delivery_context_readback_mismatch",
        layer: "B",
        path: `${pathPrefix}.deliveryContext`,
        message: "delivery_contexts row object is required",
      });
    } else {
      if (isRetryPolicy(ctxRaw.retryPolicySnapshot)) {
        effectiveRetryPolicy = ctxRaw.retryPolicySnapshot;
      } else {
        rejections.push({
          code: "retry_policy_snapshot_invalid",
          layer: "B",
          path: `${pathPrefix}.deliveryContext.retryPolicySnapshot`,
          message:
            "V0105 requires a frozen WebhookRetryPolicyRecord including retryableStatusCodes",
        });
      }
      if (
        isExplicitPlaceholderString(ctxRaw.bindingId) ||
        isExplicitPlaceholderString(ctxRaw.webhookId)
      ) {
        missingRequirements.push("authorized_partner_test_endpoint");
      }
      const ctxExpMs = parseUtcMs(ctxRaw.expiresAtUtc);
      const ctxDelMs = parseUtcMs(ctxRaw.deliveredAtUtc);
      if (
        !isNonEmptyString(ctxRaw.outboxId) ||
        ctxRaw.outboxId !== outboxId ||
        !isNonEmptyString(ctxRaw.deliveryId) ||
        ctxRaw.deliveryId !== deliveryId ||
        !isNonEmptyString(ctxRaw.orderId) ||
        ctxRaw.orderId !== orderId ||
        !isNonEmptyString(ctxRaw.entrySlug) ||
        ctxRaw.entrySlug !== entrySlug ||
        !isNonEmptyString(ctxRaw.tenantId) ||
        ctxRaw.tenantId !== tenantId ||
        !isNonEmptyString(ctxRaw.partnerId) ||
        ctxRaw.partnerId !== partnerId ||
        !isNonEmptyString(ctxRaw.webhookId) ||
        (binding &&
          (ctxRaw.bindingId !== binding.bindingId ||
            ctxRaw.bindingVersion !== binding.version ||
            ctxRaw.webhookId !== binding.webhookId ||
            ctxRaw.endpointFingerprint !==
              binding.validatedEndpointFingerprint)) ||
        ctxRaw.eventSequence !== recordRaw.eventSequence ||
        ctxRaw.wirePayloadHash !== actualWireHash ||
        ctxExpMs === null ||
        (wireEnvelope?.expiresAtUtc && ctxExpMs !== wireEnvelope.expiresAtMs) ||
        ctxRaw.deliveryTarget !== PARTNER_NOTIFICATION_DELIVERY_TARGETS[0] ||
        ctxRaw.deliveryStage !== "partner_accepted" ||
        ctxRaw.retryDisposition !== "none" ||
        ctxRaw.failureReason !== null ||
        ctxRaw.downstreamStatus !==
          PARTNER_NOTIFICATION_DOWNSTREAM_STATUSES[0] ||
        !isNonEmptyString(ctxRaw.receiptId) ||
        ctxRaw.receiptId !== ackReceiptId ||
        tOutDel === null ||
        ctxDelMs === null ||
        ctxDelMs !== tOutDel
      ) {
        rejections.push({
          code: "delivery_context_readback_mismatch",
          layer: "B",
          path: `${pathPrefix}.deliveryContext`,
          message:
            "delivery_contexts row does not match binding, webhook, route scope, hash, sequence, or receipt_id",
        });
      }
    }
    if (
      effectiveRetryPolicy &&
      outboxAttemptCount > effectiveRetryPolicy.maxAttempts
    ) {
      rejections.push({
        code: "outbox_readback_mismatch",
        layer: "B",
        path: `${pathPrefix}.outbox.attemptCount`,
        message:
          "outbox.attemptCount exceeds frozen retryPolicySnapshot.maxAttempts",
      });
    }
    const effectiveAttemptDeadlineMs =
      effectiveRetryPolicy &&
      "attemptTimeoutMs" in effectiveRetryPolicy &&
      isPositiveSafeInteger(effectiveRetryPolicy.attemptTimeoutMs)
        ? Math.min(deadlineMs, effectiveRetryPolicy.attemptTimeoutMs)
        : deadlineMs;

    // V0099 claim & pushDeliveryReceipt validation
    const claimRaw = recordRaw.claim;
    let claimFenceToken = 0;
    let claimOutboxId = "";
    if (!isPlainObject(claimRaw)) {
      rejections.push({
        code: "claim_fence_invalid",
        layer: "B",
        path: `${pathPrefix}.claim`,
        message: "Durable claim object is required",
      });
    } else {
      if (isPositiveSafeInteger(claimRaw.fenceToken)) {
        claimFenceToken = claimRaw.fenceToken;
      }
      if (isNonEmptyString(claimRaw.outboxId)) {
        claimOutboxId = claimRaw.outboxId;
      }
      if (
        !isNonEmptyString(claimRaw.outboxId) ||
        claimRaw.outboxId !== outboxId ||
        claimRaw.claimState !== "released" ||
        !isPositiveSafeInteger(claimRaw.fenceToken)
      ) {
        rejections.push({
          code: "claim_fence_invalid",
          layer: "B",
          path: `${pathPrefix}.claim`,
          message:
            "Durable claim must match outboxId, be released, and have a positive fenceToken",
        });
      }
    }

    const receiptRowRaw = recordRaw.pushDeliveryReceipt;
    if (!isPlainObject(receiptRowRaw)) {
      rejections.push({
        code: "push_receipt_provider_ref_mismatch",
        layer: "B",
        path: `${pathPrefix}.pushDeliveryReceipt`,
        message: "V0099 push_delivery_receipts row object is required",
      });
    } else {
      const localReceiptIdIsPlaceholder = isExplicitPlaceholderString(
        receiptRowRaw.localReceiptRowId,
      );
      if (localReceiptIdIsPlaceholder) {
        missingRequirements.push(
          "partner_endpoint_receipt_and_durable_outbox_evidence",
        );
      }
      if (
        isNonEmptyString(receiptRowRaw.localReceiptRowId) &&
        !localReceiptIdIsPlaceholder
      ) {
        if (seenLocalReceiptRowIds.has(receiptRowRaw.localReceiptRowId)) {
          rejections.push({
            code: "duplicate_local_receipt_row_id",
            layer: "B",
            path: `${pathPrefix}.pushDeliveryReceipt.localReceiptRowId`,
            message:
              "V0099 push_delivery_receipts localReceiptRowId must be globally unique across deliveries",
          });
        } else {
          seenLocalReceiptRowIds.add(receiptRowRaw.localReceiptRowId);
        }
        if (
          ackReceiptId &&
          !ackReceiptIsPlaceholder &&
          receiptRowRaw.localReceiptRowId === ackReceiptId
        ) {
          rejections.push({
            code: "push_receipt_provider_ref_mismatch",
            layer: "B",
            path: `${pathPrefix}.pushDeliveryReceipt.localReceiptRowId`,
            message:
              "V0099 localReceiptRowId must not be substituted for partner receipt_id",
          });
        }
      }
      if (
        isNonEmptyString(receiptRowRaw.outboxId) &&
        !isExplicitPlaceholderString(receiptRowRaw.outboxId) &&
        isPositiveSafeInteger(receiptRowRaw.fenceToken)
      ) {
        const dedupeKey = evidenceKey(
          receiptRowRaw.outboxId,
          receiptRowRaw.fenceToken,
        );
        if (seenReceiptDedupeKeys.has(dedupeKey)) {
          rejections.push({
            code: "duplicate_push_receipt_dedupe_key",
            layer: "B",
            path: `${pathPrefix}.pushDeliveryReceipt`,
            message:
              "V0099 push_delivery_receipts (outboxId, fenceToken) dedupe_key must be unique",
          });
        } else {
          seenReceiptDedupeKeys.add(dedupeKey);
        }
      }
      if (
        !isNonEmptyString(receiptRowRaw.outboxId) ||
        receiptRowRaw.outboxId !== outboxId ||
        (claimOutboxId && receiptRowRaw.outboxId !== claimOutboxId) ||
        !isPositiveSafeInteger(receiptRowRaw.fenceToken) ||
        (claimFenceToken > 0 && receiptRowRaw.fenceToken !== claimFenceToken) ||
        !isNonEmptyString(receiptRowRaw.localReceiptRowId) ||
        receiptRowRaw.providerName !== "partner_webhook" ||
        receiptRowRaw.providerAckState !== "provider_acknowledged" ||
        !isNonEmptyString(receiptRowRaw.providerMessageRef) ||
        receiptRowRaw.providerMessageRef !== ackReceiptId ||
        receiptRowRaw.deviceDeliveryState !== "unknown"
      ) {
        rejections.push({
          code: "push_receipt_provider_ref_mismatch",
          layer: "B",
          path: `${pathPrefix}.pushDeliveryReceipt`,
          message:
            "V0099 push_delivery_receipts must match outboxId, claim fenceToken, provider_acknowledged, unknown device_delivery_state, and provider_message_ref=receipt_id",
        });
      }
    }

    // Retry attempt history validation (multi-attempt requires prior attempt evidence + identical wire bytes + monotonic fenceToken)
    let firstPriorAcceptedAttempt: {
      attemptedAtMs: number;
      acknowledgedAtMs: number | null;
      failedAtMs: number | null;
      path: string;
    } | null = null;
    const priorVerifiedAckMs = new Set<number>();
    let finalAttemptMs: number | null = null;
    let finalConfirmedMs: number | null = tAcc;
    let finalAttemptAckMs: number | null = null;
    if (outboxAttemptCount >= 2 && recordRaw.attempts === undefined) {
      rejections.push({
        code: "retry_attempt_evidence_missing",
        layer: "B",
        path: `${pathPrefix}.attempts`,
        message:
          "Multi-attempt delivery (attemptCount >= 2) requires attempts[] evidence to verify prior transient failure, monotonic fenceToken, expiry, and identical wire bytes",
      });
    } else if (recordRaw.attempts === undefined) {
      if (
        tAtt !== null &&
        ((tOutDel !== null && tOutDel >= tAtt + PARTNER_CLAIM_LEASE_MS) ||
          (tAcc !== null && tAcc >= tAtt + PARTNER_CLAIM_LEASE_MS))
      ) {
        rejections.push({
          code: "retry_lease_recovery_timestamp_invalid",
          layer: "B",
          path: `${pathPrefix}.outbox.deliveredAtUtc`,
          message:
            "Single-attempt confirmation and outbox writeback require lease_expires_at > clock_timestamp() (< 120s from attempt start)",
        });
      }
      if (
        tAtt !== null &&
        tAcc !== null &&
        tAcc >= tAtt &&
        tAcc - tAtt > effectiveAttemptDeadlineMs
      ) {
        rejections.push({
          code: "attempt_ack_timeout_exceeded",
          layer: "B",
          path: `${pathPrefix}.timestamps.partnerAcceptedAtUtc`,
          message:
            "HTTP dispatch-to-ACK duration (including partner_ack_v1 body read) exceeds per-attempt timeout deadline",
        });
      }
    } else if (recordRaw.attempts !== undefined) {
      const attemptsRaw = recordRaw.attempts;
      if (
        !Array.isArray(attemptsRaw) ||
        attemptsRaw.length === 0 ||
        (outboxAttemptCount >= 1 && attemptsRaw.length !== outboxAttemptCount)
      ) {
        rejections.push({
          code: "retry_attempt_evidence_invalid",
          layer: "B",
          path: `${pathPrefix}.attempts`,
          message:
            "attempts[] must be a non-empty array with length equal to outbox.attemptCount",
        });
      } else {
        let prevFenceToken = 0;
        let priorAck = false;
        let priorDispatch = false;
        let prevAttemptMs: number | null = null;
        for (let attIdx = 0; attIdx < attemptsRaw.length; attIdx += 1) {
          const attRaw = attemptsRaw[attIdx];
          const attPath = `${pathPrefix}.attempts[${attIdx}]`;
          if (!isPlainObject(attRaw)) {
            rejections.push({
              code: "retry_attempt_evidence_invalid",
              layer: "B",
              path: attPath,
              message: "Attempt entry must be an object",
            });
            continue;
          }
          if (attRaw.attemptNumber !== attIdx + 1) {
            rejections.push({
              code: "retry_attempt_evidence_invalid",
              layer: "B",
              path: `${attPath}.attemptNumber`,
              message: `Attempt ${attIdx + 1} must have sequential attemptNumber=${attIdx + 1}`,
            });
          }
          if (
            !isPositiveSafeInteger(attRaw.fenceToken) ||
            attRaw.fenceToken <= prevFenceToken
          ) {
            rejections.push({
              code: "retry_fence_token_not_monotonic",
              layer: "B",
              path: `${attPath}.fenceToken`,
              message:
                "Reclaimed attempt fenceToken must be a strictly increasing positive integer",
            });
          }
          if (isPositiveSafeInteger(attRaw.fenceToken)) {
            prevFenceToken = attRaw.fenceToken;
          }

          const attMs = parseUtcMs(attRaw.attemptedAtUtc);
          if (
            attMs === null ||
            (attIdx === 0 && tAtt !== null && attMs !== tAtt) ||
            (tQue !== null && attMs < tQue) ||
            (prevAttemptMs !== null && attMs < prevAttemptMs)
          ) {
            rejections.push({
              code: "retry_attempt_timestamp_invalid",
              layer: "B",
              path: `${attPath}.attemptedAtUtc`,
              message:
                "Attempt timestamp must be valid UTC ISO, monotonic, >= queuedAtUtc, and attempt 1 must match firstAttemptAtUtc",
            });
          } else {
            if (bindingActivatedAtMs !== null && attMs < bindingActivatedAtMs) {
              rejections.push({
                code: "binding_activated_after_dispatch",
                layer: "B",
                path: `${attPath}.attemptedAtUtc`,
                message:
                  "Binding activationTransition.activatedAtUtc must be <= attempt timestamp",
              });
            }
            if (
              wireEnvelope &&
              wireEnvelope.valid &&
              attMs >= wireEnvelope.expiresAtMs
            ) {
              rejections.push({
                code: "notification_expired_before_attempt",
                layer: "B",
                path: `${attPath}.attemptedAtUtc`,
                message:
                  "Attempt timestamp must be strictly before notification expires_at",
              });
            }
            prevAttemptMs = attMs;
          }

          let attAckMs: number | null = null;
          if (
            attRaw.acknowledgedAtUtc !== undefined &&
            attRaw.acknowledgedAtUtc !== null
          ) {
            attAckMs = parseUtcMs(attRaw.acknowledgedAtUtc);
            if (
              (attRaw.ackStatus !== "accepted" &&
                attRaw.ackStatus !== "duplicate") ||
              attAckMs === null ||
              (attMs !== null && attAckMs < attMs) ||
              (tOutDel !== null && attAckMs > tOutDel) ||
              (generatedMs !== null && attAckMs > generatedMs)
            ) {
              rejections.push({
                code: "retry_attempt_evidence_invalid",
                layer: "B",
                path: `${attPath}.acknowledgedAtUtc`,
                message:
                  "Attempt acknowledgedAtUtc must be a valid UTC timestamp between attempt start and outbox writeback on an accepted/duplicate ACK",
              });
            } else {
              if (
                attMs !== null &&
                attAckMs - attMs > effectiveAttemptDeadlineMs
              ) {
                rejections.push({
                  code: "attempt_ack_timeout_exceeded",
                  layer: "B",
                  path: `${attPath}.acknowledgedAtUtc`,
                  message:
                    "HTTP dispatch-to-ACK duration (including partner_ack_v1 body read) exceeds per-attempt timeout deadline",
                });
              }
            }
          }

          if (
            !isNonEmptyString(attRaw.wirePayloadBytes) ||
            !isNonEmptyString(attRaw.wirePayloadHash) ||
            !SHA256_HEX_RE.test(attRaw.wirePayloadHash)
          ) {
            rejections.push({
              code: "retry_payload_hash_mismatch",
              layer: "B",
              path: `${attPath}.wirePayloadHash`,
              message:
                "Attempt must record canonical wirePayloadBytes and 64-char SHA-256 wirePayloadHash",
            });
          } else {
            const computedAttHash = createHash("sha256")
              .update(attRaw.wirePayloadBytes)
              .digest("hex");
            if (
              computedAttHash !== attRaw.wirePayloadHash ||
              (actualWireBytes &&
                attRaw.wirePayloadBytes !== actualWireBytes) ||
              (actualWireHash && attRaw.wirePayloadHash !== actualWireHash)
            ) {
              rejections.push({
                code: "retry_payload_hash_mismatch",
                layer: "B",
                path: `${attPath}.wirePayloadBytes`,
                message:
                  "Retry attempt wirePayloadBytes/wirePayloadHash must be byte-for-byte identical to the canonical wire payload",
              });
            }
          }

          if (
            attRaw.secretVersion !== undefined &&
            (!isPositiveSafeInteger(attRaw.secretVersion) ||
              (binding &&
                isPositiveSafeInteger(binding.secretVersion) &&
                attRaw.secretVersion !== binding.secretVersion))
          ) {
            rejections.push({
              code: "hmac_secret_version_mismatch",
              layer: "B",
              path: `${attPath}.secretVersion`,
              message:
                "Attempt signing secretVersion must match frozen bindingSnapshot.secretVersion",
            });
          }

          const isFinalAttempt = attIdx === attemptsRaw.length - 1;
          const nextAttRaw = !isFinalAttempt
            ? attemptsRaw[attIdx + 1]
            : undefined;
          if (
            isPlainObject(nextAttRaw) &&
            effectiveRetryPolicy &&
            tQue !== null &&
            wireEnvelope?.valid &&
            (attRaw.outcome === "timeout" ||
              attRaw.outcome === "transient_error" ||
              attRaw.outcome === "unknown_db_failure")
          ) {
            checkRetryTiming(
              attRaw,
              nextAttRaw,
              attIdx,
              effectiveRetryPolicy,
              effectiveAttemptDeadlineMs,
              tQue,
              wireEnvelope.expiresAtMs,
              generatedMs,
              attAckMs,
              attPath,
              rejections,
            );
          }

          let activeClaimLeaseEndMs: number | null = null;
          if (isFinalAttempt || attRaw.outcome !== "unknown_db_failure") {
            const hasClaim =
              attRaw.claimedAtUtc !== undefined && attRaw.claimedAtUtc !== null;
            const hasLease =
              attRaw.leaseExpiresAtUtc !== undefined &&
              attRaw.leaseExpiresAtUtc !== null;
            if (hasLease && !hasClaim) {
              rejections.push({
                code: "retry_lease_recovery_timestamp_invalid",
                layer: "B",
                path: `${attPath}.leaseExpiresAtUtc`,
                message:
                  "Attempt leaseExpiresAtUtc requires matching claimedAtUtc",
              });
            } else if (hasClaim) {
              const claimedMs = parseUtcMs(attRaw.claimedAtUtc);
              const expectedLeaseEndMs =
                claimedMs === null ? null : claimedMs + PARTNER_CLAIM_LEASE_MS;
              const explicitLeaseEndMs = hasLease
                ? parseUtcMs(attRaw.leaseExpiresAtUtc)
                : null;
              if (
                claimedMs === null ||
                expectedLeaseEndMs === null ||
                (tQue !== null && claimedMs < tQue) ||
                attMs === null ||
                claimedMs > attMs ||
                attMs >= expectedLeaseEndMs ||
                (hasLease &&
                  (explicitLeaseEndMs === null ||
                    explicitLeaseEndMs !== expectedLeaseEndMs))
              ) {
                rejections.push({
                  code: "retry_lease_recovery_timestamp_invalid",
                  layer: "B",
                  path: attPath,
                  message:
                    "Claim lease must span 120s from claimedAtUtc and remain unexpired during attempt execution",
                });
              } else {
                activeClaimLeaseEndMs = expectedLeaseEndMs;
              }
            }
          }

          const effectiveRetryableCodes =
            effectiveRetryPolicy?.retryableStatusCodes ?? [];

          const preIo = isPreIoUnknownDbFailure(attRaw);
          if (!preIo) {
            if (
              (attRaw.ackStatus === "duplicate" && !priorDispatch) ||
              (attRaw.ackStatus === "accepted" && priorAck)
            ) {
              rejections.push({
                code: "retry_attempt_evidence_invalid",
                layer: "B",
                path: attPath,
                message:
                  "A duplicate needs a previous dispatch and a previously acknowledged notification cannot be accepted as new",
              });
            }
            priorDispatch = true;
            if (
              attRaw.ackStatus === "accepted" ||
              attRaw.ackStatus === "duplicate"
            )
              priorAck = true;
          }
          if (!isFinalAttempt) {
            if (attRaw.outcome === "partner_accepted") {
              rejections.push({
                code: "retry_after_accepted_attempt_forbidden",
                layer: "B",
                path: `${attPath}.outcome`,
                message:
                  "Prior attempt cannot already be partner_accepted on a retried outbox row",
              });
            } else if (
              attRaw.outcome === "timeout" ||
              attRaw.outcome === "transient_error"
            ) {
              const validTimeoutShape =
                attRaw.outcome === "timeout" &&
                (attRaw.httpStatus === null ||
                  (isPositiveSafeInteger(attRaw.httpStatus) &&
                    ELIGIBLE_ACK_HTTP_STATUSES.has(attRaw.httpStatus))) &&
                (attRaw.reason === undefined ||
                  attRaw.reason === null ||
                  attRaw.reason === "read_aborted" ||
                  attRaw.reason === "partner_notification_deadline");

              const validTransientShape =
                attRaw.outcome === "transient_error" &&
                ((attRaw.httpStatus === null &&
                  (attRaw.reason === undefined ||
                    attRaw.reason === null ||
                    attRaw.reason === "network_error")) ||
                  (attRaw.httpStatus !== null &&
                    isPositiveSafeInteger(attRaw.httpStatus) &&
                    ELIGIBLE_ACK_HTTP_STATUSES.has(attRaw.httpStatus) &&
                    attRaw.reason === "read_aborted") ||
                  (attRaw.httpStatus !== null &&
                    isPositiveSafeInteger(attRaw.httpStatus) &&
                    effectiveRetryableCodes.includes(attRaw.httpStatus) &&
                    (attRaw.reason === undefined ||
                      attRaw.reason === null ||
                      attRaw.reason === "http_status_not_eligible")));

              if (
                !(validTimeoutShape || validTransientShape) ||
                attRaw.retryDisposition !== "automatic" ||
                attRaw.failureReason !== "provider_transient_error" ||
                attRaw.ackStatus !== null ||
                attRaw.receiptId !== null
              ) {
                rejections.push({
                  code: "retry_attempt_evidence_invalid",
                  layer: "B",
                  path: attPath,
                  message:
                    "Prior timeout/transient_error attempt must match WebhookDispatchService retry classification (network/deadline timeout, 200/201/202 read_aborted, or retryable HTTP status) with automatic/provider_transient_error",
                });
              }
            } else if (attRaw.outcome === "unknown_db_failure") {
              const postAckUnknownDb =
                attRaw.httpStatus !== null &&
                isPositiveSafeInteger(attRaw.httpStatus) &&
                ELIGIBLE_ACK_HTTP_STATUSES.has(attRaw.httpStatus) &&
                (attRaw.ackStatus === "accepted" ||
                  (attIdx >= 1 && attRaw.ackStatus === "duplicate")) &&
                attRaw.receiptId === ackReceiptId &&
                (attRaw.reason === undefined || attRaw.reason === null);
              const preIoUnknownDb =
                attRaw.httpStatus === null &&
                attRaw.ackStatus === null &&
                attRaw.receiptId === null &&
                (attRaw.reason === undefined || attRaw.reason === null);
              const postIoUnackedUnknownDb =
                attRaw.ackStatus === null &&
                attRaw.receiptId === null &&
                ((attRaw.httpStatus === null &&
                  isNonEmptyString(attRaw.reason) &&
                  UNACKED_TRANSPORT_FAILURE_REASONS.has(attRaw.reason)) ||
                  (attRaw.httpStatus !== null &&
                    isPositiveSafeInteger(attRaw.httpStatus) &&
                    attRaw.httpStatus >= 100 &&
                    attRaw.httpStatus <= 599 &&
                    !ELIGIBLE_ACK_HTTP_STATUSES.has(attRaw.httpStatus) &&
                    (attRaw.reason === undefined ||
                      attRaw.reason === null ||
                      attRaw.reason === "http_status_not_eligible")) ||
                  (attRaw.httpStatus !== null &&
                    isPositiveSafeInteger(attRaw.httpStatus) &&
                    ELIGIBLE_ACK_HTTP_STATUSES.has(attRaw.httpStatus) &&
                    (attRaw.reason === undefined ||
                      attRaw.reason === null ||
                      attRaw.reason === "partner_notification_deadline" ||
                      (isNonEmptyString(attRaw.reason) &&
                        INVALID_ELIGIBLE_ACK_REASONS.has(attRaw.reason)))));

              if (
                !(
                  postAckUnknownDb ||
                  preIoUnknownDb ||
                  postIoUnackedUnknownDb
                ) ||
                attRaw.retryDisposition !== null ||
                attRaw.failureReason !== null
              ) {
                rejections.push({
                  code: "retry_attempt_evidence_invalid",
                  layer: "B",
                  path: attPath,
                  message:
                    "Prior unknown_db_failure attempt must be pre-IO (null http/ack/receipt), post-IO unacknowledged (HTTP/transport failure with null ack/receipt), or post-eligible-ACK (200/201/202 + accepted/duplicate + matching receiptId), with null retryDisposition and failureReason",
                });
              } else if (
                postAckUnknownDb &&
                (attRaw.ackStatus === "accepted" ||
                  attRaw.ackStatus === "duplicate") &&
                attMs !== null
              ) {
                if (firstPriorAcceptedAttempt === null) {
                  firstPriorAcceptedAttempt = {
                    attemptedAtMs: attMs,
                    acknowledgedAtMs: attAckMs,
                    failedAtMs:
                      attRaw.failedAtUtc !== undefined &&
                      attRaw.failedAtUtc !== null
                        ? parseUtcMs(attRaw.failedAtUtc)
                        : null,
                    path: attPath,
                  };
                }
                if (attAckMs !== null) {
                  priorVerifiedAckMs.add(attAckMs);
                }
              }
            } else {
              rejections.push({
                code: "retry_attempt_evidence_invalid",
                layer: "B",
                path: `${attPath}.outcome`,
                message:
                  "Prior attempt outcome must be timeout, transient_error, or unknown_db_failure",
              });
            }
          } else {
            finalAttemptMs = attMs;
            finalAttemptAckMs = attAckMs;
            const partnerAcceptedTimingOk =
              firstPriorAcceptedAttempt === null
                ? (tAcc === null || attMs === null || attMs <= tAcc) &&
                  (attAckMs === null || tAcc === null || attAckMs === tAcc)
                : tAcc !== null &&
                  ((attMs !== null &&
                    tAcc >= attMs &&
                    (attAckMs === null || tAcc === attAckMs) &&
                    (firstPriorAcceptedAttempt.acknowledgedAtMs === null ||
                      tAcc >= firstPriorAcceptedAttempt.acknowledgedAtMs)) ||
                    (tAcc >= firstPriorAcceptedAttempt.attemptedAtMs &&
                      (attMs === null || tAcc < attMs) &&
                      (firstPriorAcceptedAttempt.acknowledgedAtMs === null ||
                        tAcc === firstPriorAcceptedAttempt.acknowledgedAtMs)));

            finalConfirmedMs =
              attAckMs ??
              (tAcc !== null && attMs !== null && tAcc >= attMs
                ? tAcc
                : (tOutDel ?? attMs));

            if (tAcc !== null) {
              if (attMs !== null && tAcc >= attMs) {
                if (
                  attAckMs === null &&
                  tAcc - attMs > effectiveAttemptDeadlineMs
                ) {
                  rejections.push({
                    code: "attempt_ack_timeout_exceeded",
                    layer: "B",
                    path: `${pathPrefix}.timestamps.partnerAcceptedAtUtc`,
                    message:
                      "HTTP dispatch-to-ACK duration (including partner_ack_v1 body read) exceeds per-attempt timeout deadline",
                  });
                }
              } else if (
                firstPriorAcceptedAttempt !== null &&
                firstPriorAcceptedAttempt.acknowledgedAtMs === null &&
                tAcc >= firstPriorAcceptedAttempt.attemptedAtMs
              ) {
                if (
                  tAcc - firstPriorAcceptedAttempt.attemptedAtMs >
                  effectiveAttemptDeadlineMs
                ) {
                  rejections.push({
                    code: "attempt_ack_timeout_exceeded",
                    layer: "B",
                    path: `${pathPrefix}.timestamps.partnerAcceptedAtUtc`,
                    message:
                      "HTTP dispatch-to-ACK duration (including partner_ack_v1 body read) exceeds per-attempt timeout deadline",
                  });
                }
                if (
                  attMs !== null &&
                  tAcc < attMs &&
                  firstPriorAcceptedAttempt.failedAtMs !== null &&
                  firstPriorAcceptedAttempt.failedAtMs < tAcc
                ) {
                  rejections.push({
                    code: "retry_attempt_timestamp_invalid",
                    layer: "B",
                    path: `${firstPriorAcceptedAttempt.path}.failedAtUtc`,
                    message:
                      "Unknown DB outcome failedAtUtc, when provided, must be a valid UTC timestamp at or after attempt start/deadline/ACK and not after evidence generation",
                  });
                }
              }
            }

            if (
              attRaw.outcome !== "partner_accepted" ||
              attRaw.retryDisposition !== "none" ||
              attRaw.failureReason !== null ||
              (attRaw.reason !== undefined && attRaw.reason !== null) ||
              (isPlainObject(httpRaw) &&
                attRaw.httpStatus !== httpRaw.status) ||
              attRaw.ackStatus !== ackStatus ||
              attRaw.receiptId !== ackReceiptId ||
              (claimFenceToken > 0 && attRaw.fenceToken !== claimFenceToken) ||
              !partnerAcceptedTimingOk ||
              (firstPriorAcceptedAttempt?.acknowledgedAtMs != null &&
                finalConfirmedMs !== null &&
                firstPriorAcceptedAttempt.acknowledgedAtMs > finalConfirmedMs)
            ) {
              rejections.push({
                code: "retry_attempt_evidence_invalid",
                layer: "B",
                path: attPath,
                message:
                  "Final attempt must match partner_accepted, claim fenceToken, HTTP status, ACK status, receipt_id, and partnerAcceptedAtUtc",
              });
            }
            if (
              attRaw.failedAtUtc !== undefined &&
              attRaw.failedAtUtc !== null
            ) {
              rejections.push({
                code: "retry_attempt_evidence_invalid",
                layer: "B",
                path: `${attPath}.failedAtUtc`,
                message:
                  "Final partner_accepted attempt cannot record a failure timestamp (failedAtUtc)",
              });
            }
            if (
              attRaw.nextAttemptAtUtc !== undefined &&
              attRaw.nextAttemptAtUtc !== null
            ) {
              const finalNextAttemptMs = parseUtcMs(attRaw.nextAttemptAtUtc);
              if (
                finalNextAttemptMs === null ||
                tOutDel === null ||
                finalNextAttemptMs !== tOutDel
              ) {
                rejections.push({
                  code: "retry_attempt_timestamp_invalid",
                  layer: "B",
                  path: `${attPath}.nextAttemptAtUtc`,
                  message:
                    "Final partner_accepted attempt nextAttemptAtUtc, when provided, must be a valid UTC timestamp matching outbox deliveredAtUtc",
                });
              }
            }
            if (tOutDel !== null && attMs !== null && tOutDel < attMs) {
              rejections.push({
                code: "segmented_latency_timestamps_invalid",
                layer: "B",
                path: `${pathPrefix}.outbox.deliveredAtUtc`,
                message:
                  "Outbox deliveredAtUtc must be >= final attempt timestamp",
              });
            }
            const finalLeaseUpperBoundMs =
              activeClaimLeaseEndMs ??
              (attMs !== null ? attMs + PARTNER_CLAIM_LEASE_MS : null);
            if (
              finalLeaseUpperBoundMs !== null &&
              ((tOutDel !== null && tOutDel >= finalLeaseUpperBoundMs) ||
                (finalConfirmedMs !== null &&
                  finalConfirmedMs >= finalLeaseUpperBoundMs))
            ) {
              rejections.push({
                code: "retry_lease_recovery_timestamp_invalid",
                layer: "B",
                path: `${pathPrefix}.outbox.deliveredAtUtc`,
                message:
                  "Final attempt confirmation and outbox writeback require lease_expires_at > clock_timestamp() (< 120s from claim or attempt start)",
              });
            }
          }
        }
      }
    }

    if (recordRaw.serviceReadback !== undefined) {
      if (
        !isPlainObject(recordRaw.serviceReadback) ||
        recordRaw.serviceReadback.result !== "delivered"
      ) {
        rejections.push({
          code: "service_readback_not_delivered",
          layer: "B",
          path: `${pathPrefix}.serviceReadback.result`,
          message: "Service/history readback result must be delivered",
        });
      }
    }

    const recordLatestAcceptedMs = Math.max(
      tAcc ?? -Infinity,
      finalConfirmedMs ?? -Infinity,
    );
    if (recordLatestAcceptedMs > latestAcceptedMs) {
      latestAcceptedMs = recordLatestAcceptedMs;
    }

    if (
      notificationId &&
      ackReceiptId &&
      !ackReceiptIsPlaceholder &&
      !correlationHasPlaceholder
    ) {
      deliveriesByKey.set(
        evidenceKey(notificationId, ackReceiptId),
        recordRaw as unknown as LayerBDeliveryRecord,
      );
      const acceptedPartnerTimestampMs = new Set<number>();
      if (tAcc !== null) {
        acceptedPartnerTimestampMs.add(tAcc);
      }
      if (
        firstPriorAcceptedAttempt?.acknowledgedAtMs !== null &&
        firstPriorAcceptedAttempt?.acknowledgedAtMs !== undefined
      ) {
        acceptedPartnerTimestampMs.add(
          firstPriorAcceptedAttempt.acknowledgedAtMs,
        );
      }
      for (const priorMs of priorVerifiedAckMs) {
        acceptedPartnerTimestampMs.add(priorMs);
      }
      if (finalAttemptAckMs !== null) {
        acceptedPartnerTimestampMs.add(finalAttemptAckMs);
      }
      const earliestDeviceAcceptMs =
        firstPriorAcceptedAttempt !== null
          ? (firstPriorAcceptedAttempt.acknowledgedAtMs ??
            (tAcc !== null && finalAttemptMs !== null && tAcc < finalAttemptMs
              ? tAcc
              : firstPriorAcceptedAttempt.attemptedAtMs))
          : (tAcc ?? finalAttemptMs ?? tAtt ?? 0);
      const resolvedFinalDispatchMs = finalAttemptMs ?? tAtt ?? 0;
      const resolvedFinalConfirmedMs =
        finalConfirmedMs ?? tAcc ?? resolvedFinalDispatchMs;
      deliveryTimingByKey.set(evidenceKey(notificationId, ackReceiptId), {
        hasProvenPriorAcceptance: firstPriorAcceptedAttempt !== null,
        earliestDeviceAcceptMs,
        acceptedPartnerTimestampMs,
        finalDispatchMs: resolvedFinalDispatchMs,
        finalConfirmedMs: resolvedFinalConfirmedMs,
      });
    }
  });

  for (const entries of orderSequenceEntries.values()) {
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i]!;
        const b = entries[j]!;
        if (a.outboxId === b.outboxId) continue;
        const aBeforeB =
          a.queuedAtMs < b.queuedAtMs ||
          (a.queuedAtMs === b.queuedAtMs && a.occurredAtMs < b.occurredAtMs);
        const bBeforeA =
          b.queuedAtMs < a.queuedAtMs ||
          (b.queuedAtMs === a.queuedAtMs && b.occurredAtMs < a.occurredAtMs);
        if (aBeforeB && a.eventSequence >= b.eventSequence) {
          rejections.push({
            code: "event_sequence_not_monotonic",
            layer: "B",
            path: `layerB.deliveries[${b.index}].eventSequence`,
            message:
              "Per-order durable eventSequence must strictly increase with enqueue order",
          });
        } else if (bBeforeA && b.eventSequence >= a.eventSequence) {
          rejections.push({
            code: "event_sequence_not_monotonic",
            layer: "B",
            path: `layerB.deliveries[${a.index}].eventSequence`,
            message:
              "Per-order durable eventSequence must strictly increase with enqueue order",
          });
        }
      }
    }
  }

  const expectedNonDeliveryCount = validateExpectedNonDeliveries(
    layerB!.expectedNonDeliveries,
    deliveryOutboxIds,
    deliveryOrderIds,
    rejections,
  );

  const finalMissing = Array.from(new Set(missingRequirements));
  if (rejections.length > 0) {
    return {
      state: "rejected",
      proof: null,
      missingRequirements: finalMissing,
      reasons: rejections,
      deliveriesByKey,
      deliveryTimingByKey,
    };
  }
  if (finalMissing.length > 0) {
    return {
      state: "unverified",
      proof: null,
      missingRequirements: finalMissing,
      reasons: [],
      deliveriesByKey: new Map(),
      deliveryTimingByKey: new Map(),
    };
  }

  return {
    state: "verified",
    proof: {
      layer: "B",
      targetStatus: "partner_endpoint_verified",
      candidateSha,
      deployedSha,
      partnerCode: String(resolvedAuth.partnerCode),
      endpointCode: String(resolvedAuth.endpointCode),
      entrySlug: String(resolvedAuth.entrySlug),
      receiptIds: Array.from(verifiedReceiptIds),
      acceptedDeliveryCount: uniqueAcceptedDeliveryIds.size,
      expectedNonDeliveryCount,
      verifiedAtUtc: new Date(latestAcceptedMs).toISOString(),
    },
    missingRequirements: [],
    reasons: [],
    deliveriesByKey,
    deliveryTimingByKey,
  };
}

function evaluateLayerCInternal(
  bundleRaw: unknown,
  options: EvaluateEvidenceOptions,
  mode: EvaluationMode,
): LayerEvaluationResult<LayerCProof> {
  const layerBResult = evaluateLayerBInternal(bundleRaw, options, mode);

  if (!isPlainObject(bundleRaw)) {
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
  if (mode === "live") {
    checkLiveAntiSyntheticMarkers(bundleRaw, "C", rejections);
  }
  if (bundleRaw.layerC !== undefined) {
    scanForProhibitedContent(
      bundleRaw.layerC,
      "bundle.layerC",
      "C",
      rejections,
    );
  }
  const cMissing: string[] = [];

  if (
    !FULL_SHA_RE.test(
      isNonEmptyString(bundleRaw.candidateSha) ? bundleRaw.candidateSha : "",
    ) ||
    !FULL_SHA_RE.test(
      isNonEmptyString(bundleRaw.deployedSha) ? bundleRaw.deployedSha : "",
    ) ||
    (mode === "live" && !isNonEmptyString(options.expectedCandidateSha))
  ) {
    cMissing.push("live_candidate_sha");
  }

  const layerCRaw = bundleRaw.layerC;
  if (layerCRaw !== undefined && !isPlainObject(layerCRaw)) {
    rejections.push({
      code: "layer_c_invalid_shape",
      layer: "C",
      path: "layerC",
      message: "layerC must be an object",
    });
  }
  const layerC = isPlainObject(layerCRaw) ? layerCRaw : null;
  const authRaw = layerC?.authorization;
  if (layerC && authRaw !== undefined && !isPlainObject(authRaw)) {
    rejections.push({
      code: "layer_c_invalid_shape",
      layer: "C",
      path: "layerC.authorization",
      message: "layerC.authorization must be an object",
    });
  }
  const auth = isPlainObject(authRaw) ? authRaw : null;
  if (
    auth &&
    auth.authorized !== undefined &&
    !isStrictBoolean(auth.authorized)
  ) {
    rejections.push({
      code: "invalid_authorization_type",
      layer: "C",
      path: "layerC.authorization.authorized",
      message: "layerC.authorization.authorized must be a strict boolean",
    });
  }

  if (
    !layerC ||
    !auth ||
    auth.authorized !== true ||
    isPlaceholderApproval(auth.approvalRef) ||
    isPlaceholderApproval(auth.partnerCode) ||
    isPlaceholderApproval(auth.endpointCode) ||
    isPlaceholderApproval(auth.nativeAppVersion) ||
    !Array.isArray(auth.devices) ||
    auth.devices.length === 0
  ) {
    cMissing.push("authorized_test_device");
  }
  if (auth && Array.isArray(auth.devices)) {
    for (const devRaw of auth.devices) {
      if (
        isPlainObject(devRaw) &&
        (isExplicitPlaceholderString(devRaw.deviceCode) ||
          isExplicitPlaceholderString(devRaw.osVersion) ||
          isExplicitPlaceholderString(devRaw.testResidentAccountCode) ||
          isExplicitPlaceholderString(devRaw.partnerUserRef))
      ) {
        cMissing.push("authorized_test_device");
        break;
      }
    }
  }

  const deviceDeliveriesRaw = layerC?.deviceDeliveries;
  if (
    layerC &&
    deviceDeliveriesRaw !== undefined &&
    !Array.isArray(deviceDeliveriesRaw)
  ) {
    rejections.push({
      code: "layer_c_invalid_shape",
      layer: "C",
      path: "layerC.deviceDeliveries",
      message: "layerC.deviceDeliveries must be an array",
    });
  }
  if (!Array.isArray(deviceDeliveriesRaw) || deviceDeliveriesRaw.length === 0) {
    cMissing.push("device_delivery_evidence");
  }

  const clickHandoffsRaw = layerC?.clickHandoffs;
  if (
    layerC &&
    clickHandoffsRaw !== undefined &&
    !Array.isArray(clickHandoffsRaw)
  ) {
    rejections.push({
      code: "layer_c_invalid_shape",
      layer: "C",
      path: "layerC.clickHandoffs",
      message: "layerC.clickHandoffs must be an array",
    });
  }
  if (!Array.isArray(clickHandoffsRaw) || clickHandoffsRaw.length === 0) {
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
        ...rejections,
      ],
    };
  }

  if (rejections.length > 0) {
    return {
      layer: "C",
      state: "rejected",
      passed: false,
      proof: null,
      missingRequirements: uniqueCMissing,
      reasons: rejections,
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

  const canEvaluateCBody =
    Boolean(layerC) &&
    Boolean(auth) &&
    auth!.authorized === true &&
    Array.isArray(auth!.devices) &&
    auth!.devices.length > 0 &&
    Array.isArray(deviceDeliveriesRaw) &&
    deviceDeliveriesRaw.length > 0 &&
    Array.isArray(clickHandoffsRaw) &&
    clickHandoffsRaw.length > 0 &&
    !uniqueCMissing.includes("live_candidate_sha");

  if (!canEvaluateCBody && uniqueCMissing.length > 0) {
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
  const bProof = layerBResult.proof!;
  // The independent B check above validated the common UTC boundary.
  const generatedMs = parseUtcMs(bundleRaw.generatedAtUtc)!;
  const deliveries = deviceDeliveriesRaw as unknown[];
  const handoffs = clickHandoffsRaw as unknown[];

  if (
    (!isExplicitPlaceholderString(resolvedAuth.partnerCode) &&
      resolvedAuth.partnerCode !== bProof.partnerCode) ||
    (!isExplicitPlaceholderString(resolvedAuth.endpointCode) &&
      resolvedAuth.endpointCode !== bProof.endpointCode)
  ) {
    rejections.push({
      code: "layer_c_partner_endpoint_mismatch",
      layer: "C",
      path: "layerC.authorization",
      message:
        "Layer C partnerCode/endpointCode must match Layer B authorization",
    });
  }

  const supportedPlatformsRaw = resolvedAuth.supportedPlatforms;
  const verifiedPlatformsRaw = resolvedAuth.verifiedPlatforms;
  const supportedPlatforms: ("ios" | "android")[] = [];
  const verifiedPlatforms: ("ios" | "android")[] = [];

  if (
    !Array.isArray(supportedPlatformsRaw) ||
    supportedPlatformsRaw.length === 0 ||
    supportedPlatformsRaw.some(
      (p) => !isNonEmptyString(p) || !VALID_PLATFORMS.has(p),
    )
  ) {
    rejections.push({
      code: "supported_platforms_invalid",
      layer: "C",
      path: "layerC.authorization.supportedPlatforms",
      message: "supportedPlatforms must be a non-empty array of ios/android",
    });
  } else {
    for (const p of Array.from(new Set(supportedPlatformsRaw))) {
      supportedPlatforms.push(p as "ios" | "android");
    }
  }

  if (
    !Array.isArray(verifiedPlatformsRaw) ||
    verifiedPlatformsRaw.length === 0 ||
    verifiedPlatformsRaw.some(
      (p) =>
        !isNonEmptyString(p) ||
        !VALID_PLATFORMS.has(p) ||
        !supportedPlatforms.includes(p as "ios" | "android"),
    )
  ) {
    rejections.push({
      code: "verified_platforms_invalid",
      layer: "C",
      path: "layerC.authorization.verifiedPlatforms",
      message:
        "verifiedPlatforms must be a non-empty subset of supportedPlatforms",
    });
  } else {
    for (const p of Array.from(new Set(verifiedPlatformsRaw))) {
      verifiedPlatforms.push(p as "ios" | "android");
    }
  }

  if (supportedPlatforms.length === 1) {
    if (!isNonEmptyString(resolvedAuth.singlePlatformLimitationNote)) {
      rejections.push({
        code: "single_platform_limitation_note_missing",
        layer: "C",
        path: "layerC.authorization.singlePlatformLimitationNote",
        message:
          "Single-platform pilot must declare explicit unsupported-platform limitation note",
      });
    } else if (
      isExplicitPlaceholderString(resolvedAuth.singlePlatformLimitationNote)
    ) {
      cMissing.push("authorized_test_device");
    }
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
  (resolvedAuth.devices as unknown[]).forEach((deviceRaw, index) => {
    if (
      !isPlainObject(deviceRaw) ||
      !isNonEmptyString(deviceRaw.deviceCode) ||
      !isNonEmptyString(deviceRaw.platform) ||
      !VALID_PLATFORMS.has(deviceRaw.platform) ||
      !isNonEmptyString(deviceRaw.osVersion) ||
      !isNonEmptyString(deviceRaw.testResidentAccountCode) ||
      !isNonEmptyString(deviceRaw.partnerUserRef) ||
      (deviceRaw.notificationPermission !== "granted" &&
        deviceRaw.notificationPermission !== "denied")
    ) {
      rejections.push({
        code: "authorized_device_metadata_invalid",
        layer: "C",
        path: `layerC.authorization.devices[${index}]`,
        message:
          "Authorized device must include deviceCode, platform, osVersion, notificationPermission, testResidentAccountCode, and partnerUserRef",
      });
    } else if (deviceMap.has(deviceRaw.deviceCode)) {
      rejections.push({
        code: "duplicate_authorized_device_code",
        layer: "C",
        path: `layerC.authorization.devices[${index}].deviceCode`,
        message:
          "Duplicate deviceCode in layerC.authorization.devices is forbidden",
      });
    } else {
      deviceMap.set(deviceRaw.deviceCode, deviceRaw as unknown as LayerCDevice);
    }
  });

  const verifiedPlatformSet = new Set<"ios" | "android">(verifiedPlatforms);
  const deliveryAppStatesByPlatform = new Map<
    "ios" | "android",
    Set<"background" | "cold_start">
  >();
  const clickAppStatesByPlatform = new Map<
    "ios" | "android",
    Set<"background" | "cold_start">
  >();
  const observedDeviceCodes = new Set<string>();
  const correlatedReceipts = new Set<string>();
  const seenDeviceObservationRefs = new Set<string>();
  const seenDeviceNotificationKeys = new Set<string>();
  const seenDeviceReceiptKeys = new Set<string>();
  const deviceReceiveStateAtTime = new Map<string, string>();
  const verifiedDeviceDeliveriesByKey = new Map<
    string,
    {
      record: LayerCDeviceDeliveryRecord;
      platform: "ios" | "android";
      partnerUserRef: string;
    }
  >();
  const verifiedDeviceDeliveryByNotifDevice = new Map<
    string,
    {
      record: LayerCDeviceDeliveryRecord;
      correlatedB: LayerBDeliveryRecord;
      device: LayerCDevice;
    }
  >();
  let latestDeviceEventMs = -Infinity;

  deliveries.forEach((recRaw, index) => {
    const pathPrefix = `layerC.deviceDeliveries[${index}]`;
    if (!isPlainObject(recRaw)) {
      rejections.push({
        code: "device_delivery_invalid",
        layer: "C",
        path: pathPrefix,
        message: "Device delivery record must be an object",
      });
      return;
    }

    if (
      !isNonEmptyString(recRaw.candidateSha) ||
      !isNonEmptyString(recRaw.deployedSha) ||
      recRaw.candidateSha !== bProof.candidateSha ||
      recRaw.deployedSha !== bProof.deployedSha
    ) {
      rejections.push({
        code: "record_sha_mismatch",
        layer: "C",
        path: `${pathPrefix}.candidateSha`,
        message:
          "Layer C device delivery SHA does not match Layer B candidateSha/deployedSha",
      });
    }

    const notificationId = isNonEmptyString(recRaw.notificationId)
      ? recRaw.notificationId
      : "";
    const deliveryId = isNonEmptyString(recRaw.deliveryId)
      ? recRaw.deliveryId
      : "";
    const receiptId = isNonEmptyString(recRaw.receiptId)
      ? recRaw.receiptId
      : "";
    const orderId = isNonEmptyString(recRaw.orderId) ? recRaw.orderId : "";
    const rideRef = isNonEmptyString(recRaw.rideRef) ? recRaw.rideRef : "";
    const entrySlug = isNonEmptyString(recRaw.entrySlug)
      ? recRaw.entrySlug
      : "";
    const deviceCode = isNonEmptyString(recRaw.deviceCode)
      ? recRaw.deviceCode
      : "";

    const correlatedB =
      notificationId && receiptId
        ? layerBResult.deliveriesByKey.get(
            evidenceKey(notificationId, receiptId),
          )
        : undefined;
    const correlatedTiming =
      notificationId && receiptId
        ? layerBResult.deliveryTimingByKey.get(
            evidenceKey(notificationId, receiptId),
          )
        : undefined;
    if (
      !correlatedB ||
      correlatedB.deliveryId !== deliveryId ||
      correlatedB.orderId !== orderId ||
      correlatedB.rideRef !== rideRef ||
      correlatedB.entrySlug !== entrySlug
    ) {
      rejections.push({
        code: "device_delivery_uncorrelated_to_layer_b",
        layer: "C",
        path: pathPrefix,
        message:
          "Device delivery must correlate notificationId, deliveryId, receiptId, orderId, rideRef, and entrySlug to a verified Layer B delivery",
      });
    } else {
      correlatedReceipts.add(receiptId);
      const recPartnerAccMs = parseUtcMs(recRaw.partnerAcceptedAtUtc);
      const correlatedBPartnerAccMs = parseUtcMs(
        correlatedB.timestamps.partnerAcceptedAtUtc,
      );
      const partnerAccValid =
        recPartnerAccMs !== null &&
        (correlatedTiming
          ? correlatedTiming.acceptedPartnerTimestampMs.has(recPartnerAccMs)
          : correlatedBPartnerAccMs !== null &&
            recPartnerAccMs === correlatedBPartnerAccMs);
      if (!partnerAccValid) {
        rejections.push({
          code: "device_partner_timestamp_mismatch",
          layer: "C",
          path: `${pathPrefix}.partnerAcceptedAtUtc`,
          message:
            "partnerAcceptedAtUtc must match correlated Layer B delivery timestamp",
        });
      }
    }

    const device = deviceCode ? deviceMap.get(deviceCode) : undefined;
    if (
      !device ||
      !isNonEmptyString(recRaw.platform) ||
      !VALID_PLATFORMS.has(recRaw.platform) ||
      device.platform !== recRaw.platform
    ) {
      rejections.push({
        code: "unauthorized_device",
        layer: "C",
        path: `${pathPrefix}.deviceCode`,
        message: "Device is not in authorized devices or platform mismatches",
      });
    } else {
      if (device.notificationPermission !== "granted") {
        rejections.push({
          code: "notification_permission_denied",
          layer: "C",
          path: `${pathPrefix}.deviceCode`,
          message: "Authorized device has OS notification permission denied",
        });
      }
      if (!verifiedPlatformSet.has(device.platform)) {
        rejections.push({
          code: "platform_not_in_verified_scope",
          layer: "C",
          path: `${pathPrefix}.platform`,
          message:
            "Device delivery platform is outside verifiedPlatforms/supportedPlatforms",
        });
      }
      if (
        correlatedB &&
        device.partnerUserRef !== correlatedB.route.partnerUserRef
      ) {
        rejections.push({
          code: "device_recipient_mismatch",
          layer: "C",
          path: `${pathPrefix}.deviceCode`,
          message:
            "Authorized device partnerUserRef does not match correlated Layer B frozen route recipient",
        });
      }
    }

    const obsRefIsPlaceholder = isExplicitPlaceholderString(
      recRaw.deviceObservationRef,
    );
    if (obsRefIsPlaceholder) {
      cMissing.push("device_delivery_evidence");
    }
    if (
      recRaw.deliveryStage !== "device_received" ||
      !isNonEmptyString(recRaw.deviceObservationRef)
    ) {
      rejections.push({
        code: "device_delivery_stage_invalid",
        layer: "C",
        path: `${pathPrefix}.deliveryStage`,
        message:
          "Device delivery requires deliveryStage='device_received' and deviceObservationRef",
      });
    }

    if (
      !isNonEmptyString(recRaw.appState) ||
      !VALID_APP_STATES.has(recRaw.appState)
    ) {
      rejections.push({
        code: "device_app_state_invalid",
        layer: "C",
        path: `${pathPrefix}.appState`,
        message:
          'Device delivery appState must be "background" or "cold_start"',
      });
    }

    const tPartnerAcc = parseUtcMs(recRaw.partnerAcceptedAtUtc);
    const tDevRec = parseUtcMs(recRaw.deviceReceivedAtUtc);
    const minDeviceAcceptMs = correlatedTiming
      ? correlatedTiming.earliestDeviceAcceptMs
      : tPartnerAcc;
    if (
      tPartnerAcc === null ||
      tDevRec === null ||
      minDeviceAcceptMs === null ||
      tDevRec < minDeviceAcceptMs ||
      tDevRec > generatedMs
    ) {
      rejections.push({
        code: "device_timestamp_invalid",
        layer: "C",
        path: `${pathPrefix}.deviceReceivedAtUtc`,
        message:
          "Device receipt must be UTC between partner acceptance and evidence generation",
      });
    } else if (tDevRec > latestDeviceEventMs) {
      latestDeviceEventMs = tDevRec;
    }

    let isDuplicateDeviceObservation = false;
    if (isNonEmptyString(recRaw.deviceObservationRef) && !obsRefIsPlaceholder) {
      if (seenDeviceObservationRefs.has(recRaw.deviceObservationRef)) {
        isDuplicateDeviceObservation = true;
        rejections.push({
          code: "duplicate_device_observation_ref",
          layer: "C",
          path: `${pathPrefix}.deviceObservationRef`,
          message:
            "deviceObservationRef must be unique across device deliveries; one observation cannot satisfy multiple states",
        });
      } else {
        seenDeviceObservationRefs.add(recRaw.deviceObservationRef);
      }
    }
    if (notificationId && deviceCode) {
      const notifDeviceKey = evidenceKey(notificationId, deviceCode);
      if (seenDeviceNotificationKeys.has(notifDeviceKey)) {
        isDuplicateDeviceObservation = true;
        rejections.push({
          code: "duplicate_device_delivery_observation",
          layer: "C",
          path: pathPrefix,
          message:
            "The same notification on the same device cannot be recorded multiple times or reused across app states",
        });
      } else {
        seenDeviceNotificationKeys.add(notifDeviceKey);
      }
    }
    if (receiptId && deviceCode) {
      const receiptDeviceKey = evidenceKey(receiptId, deviceCode);
      if (seenDeviceReceiptKeys.has(receiptDeviceKey)) {
        isDuplicateDeviceObservation = true;
        rejections.push({
          code: "duplicate_device_delivery_observation",
          layer: "C",
          path: pathPrefix,
          message:
            "The same receipt on the same device cannot be recorded multiple times or reused across app states",
        });
      } else {
        seenDeviceReceiptKeys.add(receiptDeviceKey);
      }
    }
    if (
      deviceCode &&
      tDevRec !== null &&
      isNonEmptyString(recRaw.appState) &&
      VALID_APP_STATES.has(recRaw.appState)
    ) {
      const timeKey = evidenceKey(deviceCode, tDevRec);
      const priorAppState = deviceReceiveStateAtTime.get(timeKey);
      if (priorAppState && priorAppState !== recRaw.appState) {
        isDuplicateDeviceObservation = true;
        rejections.push({
          code: "contradictory_device_app_state_timestamp",
          layer: "C",
          path: pathPrefix,
          message:
            "A single device cannot observe contradictory appStates at the exact same timestamp",
        });
      } else {
        deviceReceiveStateAtTime.set(timeKey, recRaw.appState);
      }
    }

    if (
      isNonEmptyString(recRaw.platform) &&
      VALID_PLATFORMS.has(recRaw.platform) &&
      isNonEmptyString(recRaw.appState) &&
      VALID_APP_STATES.has(recRaw.appState)
    ) {
      const p = recRaw.platform as "ios" | "android";
      const s = recRaw.appState as "background" | "cold_start";
      const existing = deliveryAppStatesByPlatform.get(p) ?? new Set();
      existing.add(s);
      deliveryAppStatesByPlatform.set(p, existing);
    }

    if (deviceCode) observedDeviceCodes.add(deviceCode);
    if (
      !isDuplicateDeviceObservation &&
      notificationId &&
      receiptId &&
      deviceCode &&
      isNonEmptyString(recRaw.appState) &&
      VALID_APP_STATES.has(recRaw.appState) &&
      device
    ) {
      verifiedDeviceDeliveriesByKey.set(
        evidenceKey(notificationId, receiptId, deviceCode),
        {
          record: recRaw as unknown as LayerCDeviceDeliveryRecord,
          platform: device.platform,
          partnerUserRef: device.partnerUserRef,
        },
      );
      if (correlatedB) {
        verifiedDeviceDeliveryByNotifDevice.set(
          evidenceKey(notificationId, deviceCode),
          {
            record: recRaw as unknown as LayerCDeviceDeliveryRecord,
            correlatedB,
            device,
          },
        );
      }
    }
  });

  for (const requiredPlatform of supportedPlatforms) {
    const states = deliveryAppStatesByPlatform.get(requiredPlatform);
    if (!states || states.size === 0) {
      rejections.push({
        code: "missing_supported_platform_coverage",
        layer: "C",
        path: "layerC.deviceDeliveries",
        message: `Missing actual device delivery evidence for supported platform "${requiredPlatform}"`,
      });
    } else {
      if (!states.has("background")) {
        rejections.push({
          code: "missing_background_delivery_evidence",
          layer: "C",
          path: "layerC.deviceDeliveries",
          message: `Layer C requires background device delivery evidence on platform "${requiredPlatform}"`,
        });
      }
      if (!states.has("cold_start")) {
        rejections.push({
          code: "missing_cold_start_delivery_evidence",
          layer: "C",
          path: "layerC.deviceDeliveries",
          message: `Layer C requires cold_start device delivery evidence on platform "${requiredPlatform}"`,
        });
      }
    }
  }

  const dedupes = layerC!.dedupeVerifications;
  const seenDedupeNotifDeviceKeys = new Set<string>();
  const verifiedDedupeNotifDeviceKeys = new Set<string>();
  if (!Array.isArray(dedupes) || dedupes.length === 0) {
    rejections.push({
      code: "missing_device_dedupe_verification",
      layer: "C",
      path: "layerC.dedupeVerifications",
      message: "Layer C requires resend deduplication verification on device",
    });
  } else {
    dedupes.forEach((dedupeRaw, index) => {
      const pathPrefix = `layerC.dedupeVerifications[${index}]`;
      if (!isPlainObject(dedupeRaw)) {
        rejections.push({
          code: "invalid_dedupe_verification",
          layer: "C",
          path: pathPrefix,
          message: "Dedupe verification record must be an object",
        });
        return;
      }
      if (
        !isPositiveSafeInteger(dedupeRaw.resendAttemptCount) ||
        dedupeRaw.resendAttemptCount < 2
      ) {
        rejections.push({
          code: "invalid_dedupe_attempt_count",
          layer: "C",
          path: `${pathPrefix}.resendAttemptCount`,
          message:
            "Deduplication verification requires integer resendAttemptCount >= 2",
        });
      }
      if (dedupeRaw.renderedCountOnDevice !== 1) {
        rejections.push({
          code: "duplicate_notification_rendered_on_device",
          layer: "C",
          path: `${pathPrefix}.renderedCountOnDevice`,
          message:
            "Expected exactly 1 rendered notification on device (renderedCountOnDevice === 1)",
        });
      }
      const dedupeNotifId = isNonEmptyString(dedupeRaw.notificationId)
        ? dedupeRaw.notificationId
        : "";
      const dedupeDeviceCode = isNonEmptyString(dedupeRaw.deviceCode)
        ? dedupeRaw.deviceCode
        : "";
      const dedupeKey =
        dedupeNotifId && dedupeDeviceCode
          ? evidenceKey(dedupeNotifId, dedupeDeviceCode)
          : "";
      if (dedupeKey) {
        if (seenDedupeNotifDeviceKeys.has(dedupeKey)) {
          rejections.push({
            code: "duplicate_dedupe_verification",
            layer: "C",
            path: pathPrefix,
            message:
              "Duplicate dedupe verification for same notificationId and deviceCode",
          });
        } else {
          seenDedupeNotifDeviceKeys.add(dedupeKey);
        }
      }

      const matched = dedupeKey
        ? verifiedDeviceDeliveryByNotifDevice.get(dedupeKey)
        : undefined;
      if (!matched) {
        rejections.push({
          code: "dedupe_uncorrelated_to_device_delivery",
          layer: "C",
          path: pathPrefix,
          message: "Dedupe verification must match a verified device delivery",
        });
        return;
      }

      const receivedMs = parseUtcMs(matched.record.deviceReceivedAtUtc);
      const observedMs =
        dedupeRaw.observedAtUtc === undefined
          ? receivedMs
          : parseUtcMs(dedupeRaw.observedAtUtc);
      if (
        observedMs === null ||
        receivedMs === null ||
        observedMs < receivedMs ||
        observedMs > generatedMs
      ) {
        rejections.push({
          code: "dedupe_resend_evidence_invalid",
          layer: "C",
          path: pathPrefix,
          message:
            "Dedupe observation must cover device receipt and precede evidence generation",
        });
        return;
      }
      latestDeviceEventMs = Math.max(latestDeviceEventMs, observedMs);
      const resendSource = dedupeRaw.resendSource;
      if (
        resendSource !== undefined &&
        resendSource !== "layer_b_retry" &&
        resendSource !== "partner_resend"
      ) {
        rejections.push({
          code: "invalid_dedupe_verification",
          layer: "C",
          path: `${pathPrefix}.resendSource`,
          message:
            'resendSource must be "layer_b_retry" or "partner_resend" when provided',
        });
        return;
      }
      if (
        resendSource === "layer_b_retry" &&
        dedupeRaw.partnerResendDispatches !== undefined
      ) {
        rejections.push({
          code: "invalid_dedupe_verification",
          layer: "C",
          path: `${pathPrefix}.partnerResendDispatches`,
          message:
            'partnerResendDispatches cannot be paired with resendSource="layer_b_retry"',
        });
        return;
      }

      const layerBAttempts = dispatchCount(matched.correlatedB.attempts);
      const matchedTiming = layerBResult.deliveryTimingByKey.get(
        evidenceKey(matched.record.notificationId, matched.record.receiptId),
      );
      if (
        resendSource === "partner_resend" ||
        dedupeRaw.partnerResendDispatches !== undefined
      ) {
        const dispatchesRaw = dedupeRaw.partnerResendDispatches;
        if (!Array.isArray(dispatchesRaw) || dispatchesRaw.length < 2) {
          rejections.push({
            code: "dedupe_resend_evidence_missing",
            layer: "C",
            path: `${pathPrefix}.partnerResendDispatches`,
            message:
              "Partner-side resend dedupe requires >= 2 partnerResendDispatches evidence entries",
          });
          return;
        }
        if (
          isPositiveSafeInteger(dedupeRaw.resendAttemptCount) &&
          dispatchesRaw.length !== dedupeRaw.resendAttemptCount
        ) {
          rejections.push({
            code: "dedupe_resend_count_mismatch",
            layer: "C",
            path: `${pathPrefix}.resendAttemptCount`,
            message:
              "resendAttemptCount must equal partnerResendDispatches.length",
          });
        }
        const partnerAcceptedMs =
          matchedTiming?.earliestDeviceAcceptMs ??
          parseUtcMs(matched.correlatedB.timestamps.partnerAcceptedAtUtc);
        const seenDispatchRefs = new Set<string>();
        let prevDispatchMs: number | null = null;
        dispatchesRaw.forEach((dispRaw, dispIdx) => {
          const dispPath = `${pathPrefix}.partnerResendDispatches[${dispIdx}]`;
          if (!isPlainObject(dispRaw)) {
            rejections.push({
              code: "dedupe_resend_evidence_invalid",
              layer: "C",
              path: dispPath,
              message: "Partner resend dispatch entry must be an object",
            });
            return;
          }
          if (dispRaw.resendIndex !== dispIdx + 1) {
            rejections.push({
              code: "dedupe_resend_evidence_invalid",
              layer: "C",
              path: `${dispPath}.resendIndex`,
              message: `partnerResendDispatches[${dispIdx}] must have sequential resendIndex=${dispIdx + 1}`,
            });
          }
          const dispMs = parseUtcMs(dispRaw.dispatchedAtUtc);
          if (
            dispMs === null ||
            dispMs > observedMs ||
            (partnerAcceptedMs !== null && dispMs < partnerAcceptedMs) ||
            (prevDispatchMs !== null && dispMs < prevDispatchMs)
          ) {
            rejections.push({
              code: "dedupe_resend_evidence_invalid",
              layer: "C",
              path: `${dispPath}.dispatchedAtUtc`,
              message:
                "Partner dispatches must be ordered between partner acceptance and the device dedupe observation",
            });
          } else {
            prevDispatchMs = dispMs;
          }
          if (!isNonEmptyString(dispRaw.providerDispatchRef)) {
            rejections.push({
              code: "dedupe_resend_evidence_invalid",
              layer: "C",
              path: `${dispPath}.providerDispatchRef`,
              message:
                "Partner resend dispatch requires non-empty providerDispatchRef",
            });
          } else if (isExplicitPlaceholderString(dispRaw.providerDispatchRef)) {
            cMissing.push("device_delivery_evidence");
          } else if (seenDispatchRefs.has(dispRaw.providerDispatchRef)) {
            rejections.push({
              code: "dedupe_resend_evidence_invalid",
              layer: "C",
              path: `${dispPath}.providerDispatchRef`,
              message:
                "Duplicate providerDispatchRef in partnerResendDispatches",
            });
          } else {
            seenDispatchRefs.add(dispRaw.providerDispatchRef);
          }
        });
      } else {
        if (layerBAttempts < 2) {
          rejections.push({
            code: "dedupe_resend_evidence_missing",
            layer: "C",
            path: pathPrefix,
            message:
              "Notification has only one evidenced dispatch and no partnerResendDispatches",
          });
        } else {
          if (
            isPositiveSafeInteger(dedupeRaw.resendAttemptCount) &&
            dedupeRaw.resendAttemptCount !== layerBAttempts
          ) {
            rejections.push({
              code: "dedupe_resend_count_mismatch",
              layer: "C",
              path: `${pathPrefix}.resendAttemptCount`,
              message:
                "resendAttemptCount must match actual evidenced resend attempts",
            });
          }
        }
      }

      if (
        layerBAttempts >= 2 &&
        matchedTiming &&
        observedMs <
          Math.max(
            matchedTiming.finalDispatchMs,
            matchedTiming.finalConfirmedMs,
          )
      ) {
        rejections.push({
          code: "dedupe_resend_evidence_invalid",
          layer: "C",
          path: `${pathPrefix}.observedAtUtc`,
          message:
            "Dedupe observation window must cover the retried Layer B dispatch and final confirmation",
        });
      }

      verifiedDedupeNotifDeviceKeys.add(dedupeKey);
    });
  }

  for (const [key, entry] of verifiedDeviceDeliveryByNotifDevice.entries()) {
    if (
      dispatchCount(entry.correlatedB.attempts) >= 2 &&
      !verifiedDedupeNotifDeviceKeys.has(key)
    ) {
      rejections.push({
        code: "missing_retried_delivery_dedupe_verification",
        layer: "C",
        path: "layerC.dedupeVerifications",
        message:
          "Every repeated Layer B dispatch delivered to a device requires C-1 dedupe verification",
      });
    }
  }

  const seenClickNotificationKeys = new Set<string>();
  const seenClickReceiptKeys = new Set<string>();
  const deviceClickStateAtTime = new Map<string, string>();

  handoffs.forEach((handoffRaw, index) => {
    const pathPrefix = `layerC.clickHandoffs[${index}]`;
    if (!isPlainObject(handoffRaw)) {
      rejections.push({
        code: "click_handoff_invalid",
        layer: "C",
        path: pathPrefix,
        message: "Click handoff record must be an object",
      });
      return;
    }

    if (
      !isNonEmptyString(handoffRaw.candidateSha) ||
      !isNonEmptyString(handoffRaw.deployedSha) ||
      handoffRaw.candidateSha !== bProof.candidateSha ||
      handoffRaw.deployedSha !== bProof.deployedSha
    ) {
      rejections.push({
        code: "record_sha_mismatch",
        layer: "C",
        path: `${pathPrefix}.candidateSha`,
        message:
          "Click handoff SHA does not match Layer B candidateSha/deployedSha",
      });
    }

    const notificationId = isNonEmptyString(handoffRaw.notificationId)
      ? handoffRaw.notificationId
      : "";
    const receiptId = isNonEmptyString(handoffRaw.receiptId)
      ? handoffRaw.receiptId
      : "";
    const deviceCode = isNonEmptyString(handoffRaw.deviceCode)
      ? handoffRaw.deviceCode
      : "";
    const orderId = isNonEmptyString(handoffRaw.orderId)
      ? handoffRaw.orderId
      : "";
    const rideRef = isNonEmptyString(handoffRaw.rideRef)
      ? handoffRaw.rideRef
      : "";
    const entrySlug = isNonEmptyString(handoffRaw.entrySlug)
      ? handoffRaw.entrySlug
      : "";
    const appState = isNonEmptyString(handoffRaw.appState)
      ? handoffRaw.appState
      : "";

    if (!VALID_APP_STATES.has(appState)) {
      rejections.push({
        code: "click_handoff_app_state_invalid",
        layer: "C",
        path: `${pathPrefix}.appState`,
        message: 'Click handoff appState must be "background" or "cold_start"',
      });
    }

    if (notificationId && deviceCode) {
      const notifClickKey = evidenceKey(notificationId, deviceCode);
      if (seenClickNotificationKeys.has(notifClickKey)) {
        rejections.push({
          code: "duplicate_click_handoff_observation",
          layer: "C",
          path: pathPrefix,
          message:
            "The same notification click on the same device cannot be recorded multiple times or reused across app states",
        });
      } else {
        seenClickNotificationKeys.add(notifClickKey);
      }
    }
    if (receiptId && deviceCode) {
      const receiptClickKey = evidenceKey(receiptId, deviceCode);
      if (seenClickReceiptKeys.has(receiptClickKey)) {
        rejections.push({
          code: "duplicate_click_handoff_observation",
          layer: "C",
          path: pathPrefix,
          message:
            "The same receipt click on the same device cannot be recorded multiple times or reused across app states",
        });
      } else {
        seenClickReceiptKeys.add(receiptClickKey);
      }
    }

    const matchedDelivery =
      notificationId &&
      receiptId &&
      deviceCode &&
      VALID_APP_STATES.has(appState)
        ? verifiedDeviceDeliveriesByKey.get(
            evidenceKey(notificationId, receiptId, deviceCode),
          )
        : undefined;

    if (!isNonEmptyString(handoffRaw.partnerUserRef)) {
      rejections.push({
        code: "click_handoff_recipient_mismatch",
        layer: "C",
        path: `${pathPrefix}.partnerUserRef`,
        message:
          "Click handoff must record non-empty de-identified authenticated/resolve partnerUserRef",
      });
    }

    if (
      !matchedDelivery ||
      matchedDelivery.record.appState !== appState ||
      matchedDelivery.record.orderId !== orderId ||
      matchedDelivery.record.rideRef !== rideRef ||
      matchedDelivery.record.entrySlug !== entrySlug
    ) {
      rejections.push({
        code: "click_handoff_uncorrelated_to_device_delivery",
        layer: "C",
        path: pathPrefix,
        message: "Click handoff must correlate to a verified device delivery",
      });
    } else {
      if (
        isNonEmptyString(handoffRaw.partnerUserRef) &&
        handoffRaw.partnerUserRef !== matchedDelivery.partnerUserRef
      ) {
        rejections.push({
          code: "click_handoff_recipient_mismatch",
          layer: "C",
          path: `${pathPrefix}.partnerUserRef`,
          message:
            "Click handoff authenticated/resolve partnerUserRef does not match notification recipient",
        });
      }
      if (
        handoffRaw.authenticatedPartnerUserRef !== undefined &&
        (!isNonEmptyString(handoffRaw.authenticatedPartnerUserRef) ||
          handoffRaw.authenticatedPartnerUserRef !==
            matchedDelivery.partnerUserRef)
      ) {
        rejections.push({
          code: "click_handoff_recipient_mismatch",
          layer: "C",
          path: `${pathPrefix}.authenticatedPartnerUserRef`,
          message:
            "Click handoff authenticatedPartnerUserRef does not match notification recipient",
        });
      }
      if (
        handoffRaw.resolvedPartnerUserRef !== undefined &&
        (!isNonEmptyString(handoffRaw.resolvedPartnerUserRef) ||
          handoffRaw.resolvedPartnerUserRef !== matchedDelivery.partnerUserRef)
      ) {
        rejections.push({
          code: "click_handoff_recipient_mismatch",
          layer: "C",
          path: `${pathPrefix}.resolvedPartnerUserRef`,
          message:
            "Click handoff resolvedPartnerUserRef does not match notification recipient",
        });
      }
      if (!verifiedPlatformSet.has(matchedDelivery.platform)) {
        rejections.push({
          code: "platform_not_in_verified_scope",
          layer: "C",
          path: `${pathPrefix}.deviceCode`,
          message:
            "Click handoff device platform is outside verifiedPlatforms/supportedPlatforms",
        });
      } else if (VALID_APP_STATES.has(appState)) {
        const existing =
          clickAppStatesByPlatform.get(matchedDelivery.platform) ?? new Set();
        existing.add(appState as "background" | "cold_start");
        clickAppStatesByPlatform.set(matchedDelivery.platform, existing);
      }

      const tDevRec = parseUtcMs(matchedDelivery.record.deviceReceivedAtUtc);
      const tClick = parseUtcMs(handoffRaw.clickedAtUtc);
      const tOpen = parseUtcMs(handoffRaw.openedAtUtc);
      if (
        tDevRec === null ||
        tClick === null ||
        tOpen === null ||
        !(tDevRec <= tClick && tClick <= tOpen && tOpen <= generatedMs)
      ) {
        rejections.push({
          code: "click_handoff_timestamp_invalid",
          layer: "C",
          path: pathPrefix,
          message:
            "Timestamps must satisfy deviceReceivedAtUtc <= clickedAtUtc <= openedAtUtc <= generatedAtUtc",
        });
      } else {
        const clickTimeKey = evidenceKey(deviceCode, tClick);
        const priorClickState = deviceClickStateAtTime.get(clickTimeKey);
        if (priorClickState && priorClickState !== appState) {
          rejections.push({
            code: "contradictory_device_app_state_timestamp",
            layer: "C",
            path: pathPrefix,
            message:
              "A single device cannot click notifications in contradictory appStates at the exact same timestamp",
          });
        } else {
          deviceClickStateAtTime.set(clickTimeKey, appState);
        }
        if (tOpen > latestDeviceEventMs) {
          latestDeviceEventMs = tOpen;
        }
      }
    }

    const expectedResolveEndpoint = `/api/partner/entries/${entrySlug}/notification-navigation/resolve`;
    if (
      !entrySlug ||
      handoffRaw.resolveEndpoint !== expectedResolveEndpoint ||
      handoffRaw.resolveHttpStatus !== EXPECTED_RESOLVE_HTTP_STATUS
    ) {
      rejections.push({
        code: "resolve_endpoint_invalid",
        layer: "C",
        path: `${pathPrefix}.resolveEndpoint`,
        message: `Resolve must target ${expectedResolveEndpoint} and return HTTP ${EXPECTED_RESOLVE_HTTP_STATUS}`,
      });
    }

    if (
      !isPositiveSafeInteger(handoffRaw.handoffTtlSeconds) ||
      handoffRaw.handoffTtlSeconds !== EXPECTED_HANDOFF_TTL_SECONDS ||
      handoffRaw.singleUse !== true ||
      handoffRaw.freshHttpOnlySessionIssued !== true ||
      handoffRaw.stalePayloadIgnored !== true ||
      handoffRaw.handoffArtifactRedacted !== true
    ) {
      rejections.push({
        code: "fresh_handoff_security_invariant_failed",
        layer: "C",
        path: pathPrefix,
        message: `Fresh handoff requires singleUse=true, fixed handoffTtlSeconds=${EXPECTED_HANDOFF_TTL_SECONDS}, freshHttpOnlySessionIssued=true, stalePayloadIgnored=true, handoffArtifactRedacted=true`,
      });
    }

    if (
      !isNonEmptyString(handoffRaw.latestOrderStatus) ||
      !VALID_HANDOFF_ORDER_STATUSES.has(handoffRaw.latestOrderStatus) ||
      !isNonEmptyString(handoffRaw.landedView) ||
      !VALID_HANDOFF_LANDING_VIEWS.has(handoffRaw.landedView) ||
      expectedHandoffLandingView(
        handoffRaw.latestOrderStatus as OwnedOrderStatus,
      ) !== handoffRaw.landedView
    ) {
      rejections.push({
        code: "invalid_handoff_landing_view",
        layer: "C",
        path: `${pathPrefix}.landedView`,
        message:
          "latestOrderStatus (OWNED_ORDER_STATUSES) and landedView (trip/cancelled/receipt) must be valid and aligned",
      });
    }

    const replayRaw = handoffRaw.replayRejected;
    if (
      !isPlainObject(replayRaw) ||
      replayRaw.getNavigationStatus !== 403 ||
      replayRaw.postSessionExchangeStatus !== 409
    ) {
      rejections.push({
        code: "handoff_replay_not_rejected",
        layer: "C",
        path: `${pathPrefix}.replayRejected`,
        message:
          "Consumed handoff replay must return GET 403 and POST exchange 409",
      });
    }
  });

  for (const requiredPlatform of supportedPlatforms) {
    const states = clickAppStatesByPlatform.get(requiredPlatform);
    if (!states || !states.has("background")) {
      rejections.push({
        code: "missing_background_click_handoff",
        layer: "C",
        path: "layerC.clickHandoffs",
        message: `Layer C requires background click fresh handoff evidence on platform "${requiredPlatform}"`,
      });
    }
    if (!states || !states.has("cold_start")) {
      rejections.push({
        code: "missing_cold_start_click_handoff",
        layer: "C",
        path: "layerC.clickHandoffs",
        message: `Layer C requires cold_start click fresh handoff evidence on platform "${requiredPlatform}"`,
      });
    }
  }

  const negRaw = layerC!.negativeSecurity;
  if (!isPlainObject(negRaw)) {
    rejections.push({
      code: "missing_negative_security_matrix",
      layer: "C",
      path: "layerC.negativeSecurity",
      message: "C-4 negative security matrix is required",
    });
  } else {
    const logoutRevoked = negRaw.logoutRevoked;
    if (
      !isPlainObject(logoutRevoked) ||
      logoutRevoked.httpStatus !== 403 ||
      logoutRevoked.sessionCleared !== true ||
      logoutRevoked.autoCreatedOrder !== false ||
      logoutRevoked.orderEnumerated !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.logoutRevoked",
        message:
          "logoutRevoked must return 403, clear session, and avoid order creation/enumeration",
      });
    }
    const accountSwitch = negRaw.accountSwitch;
    if (
      !isPlainObject(accountSwitch) ||
      accountSwitch.httpStatus !== 403 ||
      accountSwitch.existingSessionUnchanged !== true ||
      accountSwitch.autoCreatedOrder !== false ||
      accountSwitch.orderEnumerated !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.accountSwitch",
        message:
          "accountSwitch must return 403, keep existing session intact, and avoid order creation/enumeration",
      });
    }
    const wrongEntrySlug = negRaw.wrongEntrySlug;
    if (
      !isPlainObject(wrongEntrySlug) ||
      wrongEntrySlug.httpStatus !== 403 ||
      wrongEntrySlug.existingSessionUnchanged !== true ||
      wrongEntrySlug.autoCreatedOrder !== false ||
      wrongEntrySlug.orderEnumerated !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.wrongEntrySlug",
        message:
          "wrongEntrySlug must return 403, keep existing session intact, and avoid order creation/enumeration",
      });
    }
    const replayConsumed = negRaw.replayConsumedArtifact;
    if (
      !isPlainObject(replayConsumed) ||
      replayConsumed.getNavigationStatus !== 403 ||
      replayConsumed.postSessionExchangeStatus !== 409 ||
      replayConsumed.autoCreatedOrder !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.replayConsumedArtifact",
        message:
          "replayConsumedArtifact must return GET 403 / POST 409 with autoCreatedOrder=false",
      });
    }
    const expiredArtifact = negRaw.expiredArtifact;
    if (
      !isPlainObject(expiredArtifact) ||
      expiredArtifact.getNavigationStatus !== 403 ||
      expiredArtifact.postSessionExchangeStatus !== 410 ||
      expiredArtifact.autoCreatedOrder !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.expiredArtifact",
        message:
          "expiredArtifact must return GET 403 / POST 410 with autoCreatedOrder=false",
      });
    }
    const expiredWebView = negRaw.expiredWebViewSessionWithAuthenticatedPartner;
    if (
      !isPlainObject(expiredWebView) ||
      expiredWebView.resolveHttpStatus !== EXPECTED_RESOLVE_HTTP_STATUS ||
      expiredWebView.freshHttpOnlySessionIssued !== true
    ) {
      rejections.push({
        code: "expired_webview_session_handoff_failed",
        layer: "C",
        path: "layerC.negativeSecurity.expiredWebViewSessionWithAuthenticatedPartner",
        message: `Authenticated partner with expired WebView session is required, must resolve with HTTP ${EXPECTED_RESOLVE_HTTP_STATUS}, and issue fresh HttpOnly session`,
      });
    }
    const unauthenticatedPartner = negRaw.unauthenticatedPartner;
    if (
      !isPlainObject(unauthenticatedPartner) ||
      unauthenticatedPartner.httpStatus !== 403 ||
      unauthenticatedPartner.freshHttpOnlySessionIssued !== false ||
      unauthenticatedPartner.autoCreatedOrder !== false ||
      unauthenticatedPartner.orderEnumerated !== false
    ) {
      rejections.push({
        code: "negative_security_case_failed",
        layer: "C",
        path: "layerC.negativeSecurity.unauthenticatedPartner",
        message:
          "unauthenticatedPartner contrast case is required and must return 403 without issuing session or creating/enumerating orders",
      });
    }
  }

  const finalCMissing = Array.from(new Set(cMissing));
  if (rejections.length > 0) {
    return {
      layer: "C",
      state: "rejected",
      passed: false,
      proof: null,
      missingRequirements: finalCMissing,
      reasons: rejections,
    };
  }
  if (finalCMissing.length > 0) {
    return {
      layer: "C",
      state: "unverified",
      passed: false,
      proof: null,
      missingRequirements: finalCMissing,
      reasons: [],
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
      partnerCode: String(resolvedAuth.partnerCode),
      endpointCode: String(resolvedAuth.endpointCode),
      nativeAppVersion: String(resolvedAuth.nativeAppVersion),
      verifiedPlatforms,
      deviceCodes: Array.from(observedDeviceCodes),
      correlatedReceiptIds: Array.from(correlatedReceipts),
      verifiedAtUtc: new Date(latestDeviceEventMs).toISOString(),
    },
    missingRequirements: [],
    reasons: [],
  };
}

export function evaluateLayerBEvidence(
  bundle: LivePushAcceptanceBundle | null | undefined,
  options: EvaluateEvidenceOptions = {},
): LayerEvaluationResult<LayerBProof> {
  const internal = evaluateLayerBInternal(bundle, options, "live");
  return {
    layer: "B",
    state: internal.state,
    passed: internal.state === "verified" && internal.proof !== null,
    proof: internal.proof,
    missingRequirements: internal.missingRequirements,
    reasons: internal.reasons,
  };
}

export function evaluateLayerCEvidence(
  bundle: LivePushAcceptanceBundle | null | undefined,
  options: EvaluateEvidenceOptions = {},
): LayerEvaluationResult<LayerCProof> {
  return evaluateLayerCInternal(bundle, options, "live");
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

/**
 * Offline synthetic validation entrypoints — exercise schema, correlation, and rejection
 * rules against de-identified synthetic bundles without ever returning a live proof.
 */
export function evaluateSyntheticLayerBEvidence(
  bundle: LivePushAcceptanceBundle | null | undefined,
  options: EvaluateEvidenceOptions = {},
): SyntheticLayerEvaluationResult<SyntheticLayerBSummary> {
  const internal = evaluateLayerBInternal(bundle, options, "synthetic");
  const state: SyntheticVerificationState =
    internal.state === "verified" ? "synthetic_valid" : internal.state;
  const summary: SyntheticLayerBSummary | null = internal.proof
    ? {
        layer: "B",
        candidateSha: internal.proof.candidateSha,
        deployedSha: internal.proof.deployedSha,
        partnerCode: internal.proof.partnerCode,
        endpointCode: internal.proof.endpointCode,
        entrySlug: internal.proof.entrySlug,
        receiptIds: internal.proof.receiptIds,
        acceptedDeliveryCount: internal.proof.acceptedDeliveryCount,
        expectedNonDeliveryCount: internal.proof.expectedNonDeliveryCount,
        verifiedAtUtc: internal.proof.verifiedAtUtc,
      }
    : null;
  return {
    layer: "B",
    mode: "synthetic_offline",
    state,
    schemaValid: state === "synthetic_valid",
    isLiveProof: false,
    proof: null,
    summary,
    missingRequirements: internal.missingRequirements,
    reasons: internal.reasons,
  };
}

export function evaluateSyntheticLayerCEvidence(
  bundle: LivePushAcceptanceBundle | null | undefined,
  options: EvaluateEvidenceOptions = {},
): SyntheticLayerEvaluationResult<SyntheticLayerCSummary> {
  const internal = evaluateLayerCInternal(bundle, options, "synthetic");
  const state: SyntheticVerificationState =
    internal.state === "verified" ? "synthetic_valid" : internal.state;
  const summary: SyntheticLayerCSummary | null = internal.proof
    ? {
        layer: "C",
        candidateSha: internal.proof.candidateSha,
        deployedSha: internal.proof.deployedSha,
        partnerCode: internal.proof.partnerCode,
        endpointCode: internal.proof.endpointCode,
        nativeAppVersion: internal.proof.nativeAppVersion,
        verifiedPlatforms: internal.proof.verifiedPlatforms,
        deviceCodes: internal.proof.deviceCodes,
        correlatedReceiptIds: internal.proof.correlatedReceiptIds,
        verifiedAtUtc: internal.proof.verifiedAtUtc,
      }
    : null;
  return {
    layer: "C",
    mode: "synthetic_offline",
    state,
    schemaValid: state === "synthetic_valid",
    isLiveProof: false,
    proof: null,
    summary,
    missingRequirements: internal.missingRequirements,
    reasons: internal.reasons,
  };
}

export function evaluateSyntheticLivePushBundle(
  bundle: LivePushAcceptanceBundle | null | undefined,
  options: EvaluateEvidenceOptions = {},
): SyntheticBundleEvaluationResult {
  const layerB = evaluateSyntheticLayerBEvidence(bundle, options);
  const layerC = evaluateSyntheticLayerCEvidence(bundle, options);

  let overallState: SyntheticVerificationState;
  if (layerB.state === "rejected" || layerC.state === "rejected") {
    overallState = "rejected";
  } else if (
    layerB.state === "synthetic_valid" &&
    layerC.state === "synthetic_valid"
  ) {
    overallState = "synthetic_valid";
  } else {
    overallState = "unverified";
  }

  return {
    mode: "synthetic_offline",
    layerB,
    layerC,
    overallState,
    schemaValid: overallState === "synthetic_valid",
    isLiveProof: false,
    proof: null,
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
  const livePushSha = env.DRTS_LIVE_PUSH_CANDIDATE_SHA?.trim() || "";
  const genericSha = env.CANDIDATE_SHA?.trim() || "";

  if (livePushSha && genericSha && livePushSha !== genericSha) {
    return {
      layer,
      state: "rejected",
      passed: false,
      proof: null,
      missingRequirements: [],
      reasons: [
        {
          code: "expected_candidate_sha_conflict",
          layer: "common",
          path: "DRTS_LIVE_PUSH_CANDIDATE_SHA",
          message:
            "DRTS_LIVE_PUSH_CANDIDATE_SHA and CANDIDATE_SHA conflict; both must match when provided",
        },
      ],
    };
  }

  const expectedCandidateSha = livePushSha || genericSha || undefined;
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

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(evidencePath, "utf8")) as unknown;
  } catch {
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
          path: "evidence",
          message: "Live-push evidence could not be read or parsed as JSON",
        },
      ],
    };
  }

  if (!isPlainObject(parsed)) {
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
          path: "evidence",
          message: "Live-push evidence JSON root must be a JSON object",
        },
      ],
    };
  }

  const evalOptions: EvaluateEvidenceOptions = expectedCandidateSha
    ? { expectedCandidateSha }
    : {};
  if (layer === "B") {
    return evaluateLayerBEvidence(
      parsed as LivePushAcceptanceBundle,
      evalOptions,
    );
  }
  return evaluateLayerCEvidence(
    parsed as LivePushAcceptanceBundle,
    evalOptions,
  );
}
