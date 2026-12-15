import {
  computePartnerEndpointFingerprint,
  computePartnerNotificationWireBytes,
  computePartnerNotificationWireHash,
  type LayerBDeliveryRecord,
  type LivePushAcceptanceBundle,
} from "../../../e2e/system-remediation/sr-live-push-001/evidence";
import {
  PARTNER_PASSENGER_EVENT_DEFAULT_TTL_SECONDS,
  PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME,
} from "@drts/contracts";

/**
 * Shared synthetic event/delivery fixtures for the SR-LIVE-PUSH-001 offline
 * evidence regression suite (`evidence.test.ts`). Strictly de-identified
 * synthetic test structures used ONLY to verify offline parsing,
 * correlation, and rejection rules — never a live proof source.
 */

export const BASE_SHA = "1111111111111111111111111111111111111111";
export const CANDIDATE_SHA = "2222222222222222222222222222222222222222";
export const OTHER_SHA = "3333333333333333333333333333333333333333";

export const ENDPOINT_URL_SYNTH =
  "https://notify-sandbox.partner-example.com/v1/push";
export const ENDPOINT_EVENTS_SYNTH = [
  "tenant.webhook.test",
  "passenger.notification.test.v1",
  "passenger.assignment_disclosure_ready.v1",
  "passenger.assignment_replaced.v1",
  "passenger.eta_changed.v1",
  "passenger.driver_arrived.v1",
  "passenger.receipt_ready.v1",
];
export const ENDPOINT_SECRET_VERSION = 2;
export const ENDPOINT_FP_SYNTH = computePartnerEndpointFingerprint({
  url: ENDPOINT_URL_SYNTH,
  events: ENDPOINT_EVENTS_SYNTH,
  secretVersion: ENDPOINT_SECRET_VERSION,
  ownerRef: null,
});

/** Endpoint event allowlist with `passenger.trip_cancelled.v1` explicitly subscribed. */
export const ENDPOINT_EVENTS_SYNTH_WITH_CANCEL = [
  ...ENDPOINT_EVENTS_SYNTH,
  PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.trip_cancelled,
];
export const ENDPOINT_FP_SYNTH_WITH_CANCEL = computePartnerEndpointFingerprint({
  url: ENDPOINT_URL_SYNTH,
  events: ENDPOINT_EVENTS_SYNTH_WITH_CANCEL,
  secretVersion: ENDPOINT_SECRET_VERSION,
  ownerRef: null,
});

/** Fixed §5 de-identified copy for `trip_cancelled`, matching the formal contract. */
export const TRIP_CANCELLED_FIXED_MESSAGE = "行程已取消，請回行程查看。";

export function frozenPolicy() {
  return {
    maxAttempts: 5,
    initialBackoffSeconds: 10,
    backoffMultiplier: 2,
    maxBackoffSeconds: 300,
    retryableStatusCodes: [408, 429, 500, 502, 503, 504],
  };
}

export function buildDeliveryRecord(
  overrides: Partial<LayerBDeliveryRecord> = {},
): LayerBDeliveryRecord {
  const outboxId = overrides.outboxId ?? "outbox-synth-001";
  const notificationId = overrides.notificationId ?? outboxId;
  const deliveryId = overrides.deliveryId ?? "deliv-synth-001";
  const orderId = overrides.orderId ?? "order-synth-001";
  const rideRef = overrides.rideRef ?? "ride-ref-synth-001";
  const entrySlug = overrides.entrySlug ?? "entry-synth-alpha";
  const tenantId = overrides.tenantId ?? "tenant-synth-001";
  const partnerId = overrides.partnerId ?? "partner-synth-001";
  const partnerUserRef = overrides.partnerUserRef ?? "opaque-resident-synth-a";
  const eventSequence = overrides.eventSequence ?? 1;
  const eventType = overrides.eventType ?? "assignment_disclosure_ready";
  const wireEvent =
    overrides.wireEvent ?? "passenger.assignment_disclosure_ready.v1";
  const occurredAtUtc =
    overrides.timestamps?.occurredAtUtc ?? "2026-12-13T10:00:00.000Z";
  const expiresAtUtc =
    overrides.wirePayload?.data?.expires_at ?? "2026-12-13T10:10:00.000Z";
  const receiptId = overrides.ack?.receipt_id ?? "partner-rcpt-synth-001";
  const deliveredAtUtc =
    overrides.outbox?.deliveredAtUtc ?? "2026-12-13T10:00:05.000Z";
  const fenceToken = overrides.claim?.fenceToken ?? 7;

  const wirePayload: LayerBDeliveryRecord["wirePayload"] =
    overrides.wirePayload ?? {
      event: wireEvent,
      deliveryId,
      occurredAt: occurredAtUtc,
      tenantId,
      data: {
        schema_version: "1.0",
        notification_id: notificationId,
        partner_entry_slug: entrySlug,
        recipient: { partner_user_ref: partnerUserRef },
        ride_ref: rideRef,
        event_sequence: eventSequence,
        assignment_version: 1,
        expires_at: expiresAtUtc,
        message: "車輛已安排，請回行程查看。",
        navigation: { type: "ride", ride_ref: rideRef },
      },
    };
  const wirePayloadHash =
    overrides.wirePayloadHash ??
    computePartnerNotificationWireHash(wirePayload);

  return {
    candidateSha: CANDIDATE_SHA,
    deployedSha: CANDIDATE_SHA,
    outboxId,
    notificationId,
    deliveryId,
    orderId,
    rideRef,
    entrySlug,
    tenantId,
    partnerId,
    partnerUserRef,
    eventType,
    wireEvent,
    eventSequence,
    channel: "partner_webhook",
    failureReason: null,
    route: overrides.route ?? {
      orderId,
      tenantId,
      partnerId,
      entrySlug,
      partnerUserRef,
      rideRef,
      notificationPolicyVersion: "partner_notification_v1",
      frozenAtUtc: "2026-12-13T09:59:50.000Z",
    },
    wirePayload,
    wirePayloadHash,
    http: overrides.http ?? {
      status: 200,
      redirectFollowed: false,
      dnsResolvedPrivateIp: false,
      hmacVerified: true,
      ackBodyBytes: 184,
      secretVersion: ENDPOINT_SECRET_VERSION,
    },
    ack: overrides.ack ?? {
      notification_id: notificationId,
      delivery_id: deliveryId,
      partner_entry_slug: entrySlug,
      status: "accepted",
      receipt_id: receiptId,
    },
    outbox: overrides.outbox ?? {
      outboxId,
      status: "delivered",
      attemptCount: 1,
      nextAttemptAtUtc: deliveredAtUtc,
      deliveredAtUtc,
      partnerNotification: {
        deliveryTarget: "partner_endpoint",
        deliveryStage: "partner_accepted",
        downstreamStatus: "unknown",
        receiptId,
        failureReason: null,
        retryDisposition: "none",
        expiresAtUtc,
      },
    },
    deliveryContext: overrides.deliveryContext ?? {
      retryPolicySnapshot: frozenPolicy(),
      outboxId,
      deliveryId,
      orderId,
      entrySlug,
      tenantId,
      partnerId,
      bindingId: "binding-synth-001",
      bindingVersion: 2,
      webhookId: "webhook-synth-001",
      endpointFingerprint: ENDPOINT_FP_SYNTH,
      eventSequence,
      wirePayloadHash,
      expiresAtUtc,
      deliveryTarget: "partner_endpoint",
      deliveryStage: "partner_accepted",
      retryDisposition: "none",
      failureReason: null,
      downstreamStatus: "unknown",
      receiptId,
      deliveredAtUtc,
    },
    pushDeliveryReceipt: overrides.pushDeliveryReceipt ?? {
      outboxId,
      fenceToken,
      localReceiptRowId: "00000000-0000-4000-8000-000000000101",
      providerName: "partner_webhook",
      providerAckState: "provider_acknowledged",
      providerMessageRef: receiptId,
      deviceDeliveryState: "unknown",
    },
    claim: overrides.claim ?? {
      outboxId,
      claimState: "released",
      fenceToken,
    },
    serviceReadback: overrides.serviceReadback ?? {
      result: "delivered",
    },
    timestamps: overrides.timestamps ?? {
      occurredAtUtc,
      queuedAtUtc: "2026-12-13T10:00:01.000Z",
      firstAttemptAtUtc: "2026-12-13T10:00:02.000Z",
      partnerAcceptedAtUtc: "2026-12-13T10:00:04.000Z",
    },
    ...overrides,
  };
}

/**
 * Builds a `trip_cancelled` delivery record aligned with the formal contract:
 * external wire name `passenger.trip_cancelled.v1`, fixed §5 copy, and the
 * 7-day (`PARTNER_PASSENGER_EVENT_DEFAULT_TTL_SECONDS.trip_cancelled`) TTL.
 * Defaults to a fully valid positive fixture; callers mutate the returned
 * record (or pass `overrides`) to build negative cases.
 */
export function buildTripCancelledDeliveryRecord(
  overrides: Partial<LayerBDeliveryRecord> = {},
): LayerBDeliveryRecord {
  const outboxId = overrides.outboxId ?? "outbox-synth-cancel-001";
  const notificationId = overrides.notificationId ?? outboxId;
  const deliveryId = overrides.deliveryId ?? "deliv-synth-cancel-001";
  const orderId = overrides.orderId ?? "order-synth-cancel-001";
  const rideRef = overrides.rideRef ?? "ride-ref-synth-cancel-001";
  const entrySlug = overrides.entrySlug ?? "entry-synth-alpha";
  const tenantId = overrides.tenantId ?? "tenant-synth-001";
  const partnerUserRef = overrides.partnerUserRef ?? "opaque-resident-synth-a";
  const eventSequence = overrides.eventSequence ?? 2;
  const occurredAtUtc =
    overrides.timestamps?.occurredAtUtc ?? "2026-12-13T11:00:00.000Z";
  const wireEvent =
    overrides.wireEvent ??
    PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.trip_cancelled;
  const ttlMs =
    PARTNER_PASSENGER_EVENT_DEFAULT_TTL_SECONDS.trip_cancelled * 1000;
  const expiresAtUtc =
    overrides.wirePayload?.data?.expires_at ??
    new Date(Date.parse(occurredAtUtc) + ttlMs).toISOString();
  const receiptId =
    overrides.ack?.receipt_id ?? "partner-rcpt-synth-cancel-001";
  const deliveredAtUtc =
    overrides.outbox?.deliveredAtUtc ?? "2026-12-13T11:00:05.000Z";

  const wirePayload: LayerBDeliveryRecord["wirePayload"] =
    overrides.wirePayload ?? {
      event: wireEvent,
      deliveryId,
      occurredAt: occurredAtUtc,
      tenantId,
      data: {
        schema_version: "1.0",
        notification_id: notificationId,
        partner_entry_slug: entrySlug,
        recipient: { partner_user_ref: partnerUserRef },
        ride_ref: rideRef,
        event_sequence: eventSequence,
        assignment_version: null,
        expires_at: expiresAtUtc,
        message: TRIP_CANCELLED_FIXED_MESSAGE,
        navigation: { type: "ride", ride_ref: rideRef },
      },
    };

  return buildDeliveryRecord({
    outboxId,
    notificationId,
    deliveryId,
    orderId,
    rideRef,
    entrySlug,
    tenantId,
    partnerUserRef,
    eventType: "trip_cancelled",
    wireEvent,
    eventSequence,
    wirePayload,
    wirePayloadHash: computePartnerNotificationWireHash(wirePayload),
    route: {
      orderId,
      tenantId,
      partnerId: "partner-synth-001",
      entrySlug,
      partnerUserRef,
      rideRef,
      notificationPolicyVersion: "partner_notification_v1",
      frozenAtUtc: "2026-12-13T10:59:50.000Z",
    },
    http: {
      status: 200,
      redirectFollowed: false,
      dnsResolvedPrivateIp: false,
      hmacVerified: true,
      ackBodyBytes: 256,
      secretVersion: ENDPOINT_SECRET_VERSION,
    },
    ack: {
      notification_id: notificationId,
      delivery_id: deliveryId,
      partner_entry_slug: entrySlug,
      status: "accepted",
      receipt_id: receiptId,
    },
    outbox: {
      outboxId,
      status: "delivered",
      attemptCount: 1,
      nextAttemptAtUtc: deliveredAtUtc,
      deliveredAtUtc,
      partnerNotification: {
        deliveryTarget: "partner_endpoint",
        deliveryStage: "partner_accepted",
        downstreamStatus: "unknown",
        receiptId,
        failureReason: null,
        retryDisposition: "none",
        expiresAtUtc,
      },
    },
    deliveryContext: {
      retryPolicySnapshot: frozenPolicy(),
      outboxId,
      deliveryId,
      orderId,
      entrySlug,
      tenantId,
      partnerId: "partner-synth-001",
      bindingId: "binding-synth-001",
      bindingVersion: 2,
      webhookId: "webhook-synth-001",
      endpointFingerprint: ENDPOINT_FP_SYNTH_WITH_CANCEL,
      eventSequence,
      wirePayloadHash: computePartnerNotificationWireHash(wirePayload),
      expiresAtUtc,
      deliveryTarget: "partner_endpoint",
      deliveryStage: "partner_accepted",
      retryDisposition: "none",
      failureReason: null,
      downstreamStatus: "unknown",
      receiptId,
      deliveredAtUtc,
    },
    pushDeliveryReceipt: {
      outboxId,
      fenceToken: overrides.claim?.fenceToken ?? 11,
      localReceiptRowId: "00000000-0000-4000-8000-000000000501",
      providerName: "partner_webhook",
      providerAckState: "provider_acknowledged",
      providerMessageRef: receiptId,
      deviceDeliveryState: "unknown",
    },
    claim: {
      outboxId,
      claimState: "released",
      fenceToken: overrides.claim?.fenceToken ?? 11,
    },
    serviceReadback: {
      result: "delivered",
    },
    timestamps: {
      occurredAtUtc,
      queuedAtUtc: "2026-12-13T11:00:01.000Z",
      firstAttemptAtUtc: "2026-12-13T11:00:02.000Z",
      partnerAcceptedAtUtc: "2026-12-13T11:00:04.000Z",
    },
    ...overrides,
  });
}

export function createSyntheticBundle(): LivePushAcceptanceBundle {
  // Delivery 1: iOS background (resident A)
  const delivery1 = buildDeliveryRecord();

  // Delivery 2: Android cold_start with duplicate retry ACK & snake_case wire envelope (resident B)
  const delivery2Wire: LayerBDeliveryRecord["wirePayload"] = {
    event: "passenger.receipt_ready.v1",
    delivery_id: "deliv-synth-002",
    occurred_at: "2026-12-13T10:05:00.000Z",
    tenant_id: "tenant-synth-001",
    data: {
      schema_version: "1.0",
      notification_id: "outbox-synth-002",
      partner_entry_slug: "entry-synth-alpha",
      recipient: { partner_user_ref: "opaque-resident-synth-b" },
      ride_ref: "ride-ref-synth-002",
      event_sequence: 1,
      assignment_version: 2,
      expires_at: "2026-12-20T10:05:00.000Z",
      message: "乘車證明已備妥，請回行程查看。",
      navigation: { type: "ride", ride_ref: "ride-ref-synth-002" },
    },
  };
  const delivery2 = buildDeliveryRecord({
    outboxId: "outbox-synth-002",
    notificationId: "outbox-synth-002",
    deliveryId: "deliv-synth-002",
    orderId: "order-synth-002",
    rideRef: "ride-ref-synth-002",
    partnerUserRef: "opaque-resident-synth-b",
    eventType: "receipt_ready",
    wireEvent: "passenger.receipt_ready.v1",
    eventSequence: 1,
    route: {
      orderId: "order-synth-002",
      tenantId: "tenant-synth-001",
      partnerId: "partner-synth-001",
      entrySlug: "entry-synth-alpha",
      partnerUserRef: "opaque-resident-synth-b",
      rideRef: "ride-ref-synth-002",
      notificationPolicyVersion: "partner_notification_v1",
      frozenAtUtc: "2026-12-13T10:04:50.000Z",
    },
    wirePayload: delivery2Wire,
    wirePayloadHash: computePartnerNotificationWireHash(delivery2Wire),
    http: {
      status: 201,
      redirectFollowed: false,
      dnsResolvedPrivateIp: false,
      hmacVerified: true,
      ackBodyBytes: 210,
      secretVersion: ENDPOINT_SECRET_VERSION,
    },
    ack: {
      schema_version: "1.0",
      notification_id: "outbox-synth-002",
      delivery_id: "deliv-synth-002",
      partner_entry_slug: "entry-synth-alpha",
      status: "duplicate",
      receipt_id: "partner-rcpt-synth-002",
    },
    outbox: {
      outboxId: "outbox-synth-002",
      status: "delivered",
      attemptCount: 2,
      nextAttemptAtUtc: "2026-12-13T10:05:16.000Z",
      deliveredAtUtc: "2026-12-13T10:05:16.000Z",
      partnerNotification: {
        deliveryTarget: "partner_endpoint",
        deliveryStage: "partner_accepted",
        downstreamStatus: "unknown",
        receiptId: "partner-rcpt-synth-002",
        failureReason: null,
        retryDisposition: "none",
        expiresAtUtc: "2026-12-20T10:05:00.000Z",
      },
    },
    deliveryContext: {
      retryPolicySnapshot: frozenPolicy(),
      outboxId: "outbox-synth-002",
      deliveryId: "deliv-synth-002",
      orderId: "order-synth-002",
      entrySlug: "entry-synth-alpha",
      tenantId: "tenant-synth-001",
      partnerId: "partner-synth-001",
      bindingId: "binding-synth-001",
      bindingVersion: 2,
      webhookId: "webhook-synth-001",
      endpointFingerprint: ENDPOINT_FP_SYNTH,
      eventSequence: 1,
      wirePayloadHash: computePartnerNotificationWireHash(delivery2Wire),
      expiresAtUtc: "2026-12-20T10:05:00.000Z",
      deliveryTarget: "partner_endpoint",
      deliveryStage: "partner_accepted",
      retryDisposition: "none",
      failureReason: null,
      downstreamStatus: "unknown",
      receiptId: "partner-rcpt-synth-002",
      deliveredAtUtc: "2026-12-13T10:05:16.000Z",
    },
    pushDeliveryReceipt: {
      outboxId: "outbox-synth-002",
      fenceToken: 8,
      localReceiptRowId: "00000000-0000-4000-8000-000000000202",
      providerName: "partner_webhook",
      providerAckState: "provider_acknowledged",
      providerMessageRef: "partner-rcpt-synth-002",
      deviceDeliveryState: "unknown",
    },
    claim: {
      outboxId: "outbox-synth-002",
      claimState: "released",
      fenceToken: 8,
    },
    attempts: [
      {
        attemptNumber: 1,
        fenceToken: 7,
        attemptedAtUtc: "2026-12-13T10:05:02.000Z",
        failedAtUtc: "2026-12-13T10:05:03.000Z",
        nextAttemptAtUtc: "2026-12-13T10:05:13.000Z",
        wirePayloadBytes: computePartnerNotificationWireBytes(delivery2Wire),
        wirePayloadHash: computePartnerNotificationWireHash(delivery2Wire),
        outcome: "timeout",
        retryDisposition: "automatic",
        failureReason: "provider_transient_error",
        httpStatus: null,
        ackStatus: null,
        receiptId: null,
        secretVersion: ENDPOINT_SECRET_VERSION,
      },
      {
        attemptNumber: 2,
        fenceToken: 8,
        attemptedAtUtc: "2026-12-13T10:05:13.000Z",
        wirePayloadBytes: computePartnerNotificationWireBytes(delivery2Wire),
        wirePayloadHash: computePartnerNotificationWireHash(delivery2Wire),
        outcome: "partner_accepted",
        retryDisposition: "none",
        failureReason: null,
        httpStatus: 201,
        ackStatus: "duplicate",
        receiptId: "partner-rcpt-synth-002",
        secretVersion: ENDPOINT_SECRET_VERSION,
      },
    ],
    timestamps: {
      occurredAtUtc: "2026-12-13T10:05:00.000Z",
      queuedAtUtc: "2026-12-13T10:05:01.000Z",
      firstAttemptAtUtc: "2026-12-13T10:05:02.000Z",
      partnerAcceptedAtUtc: "2026-12-13T10:05:15.000Z",
    },
  });

  // Delivery 3: iOS cold_start (resident A, order-synth-003)
  const delivery3Wire: LayerBDeliveryRecord["wirePayload"] = {
    event: "passenger.driver_arrived.v1",
    deliveryId: "deliv-synth-003",
    occurredAt: "2026-12-13T10:08:00.000Z",
    tenantId: "tenant-synth-001",
    data: {
      schema_version: "1.0",
      notification_id: "outbox-synth-003",
      partner_entry_slug: "entry-synth-alpha",
      recipient: { partner_user_ref: "opaque-resident-synth-a" },
      ride_ref: "ride-ref-synth-003",
      event_sequence: 1,
      assignment_version: 1,
      expires_at: "2026-12-13T10:13:00.000Z",
      message: "司機已抵達，請回行程查看。",
      navigation: { type: "ride", ride_ref: "ride-ref-synth-003" },
    },
  };
  const delivery3 = buildDeliveryRecord({
    outboxId: "outbox-synth-003",
    notificationId: "outbox-synth-003",
    deliveryId: "deliv-synth-003",
    orderId: "order-synth-003",
    rideRef: "ride-ref-synth-003",
    partnerUserRef: "opaque-resident-synth-a",
    eventType: "driver_arrived",
    wireEvent: "passenger.driver_arrived.v1",
    eventSequence: 1,
    route: {
      orderId: "order-synth-003",
      tenantId: "tenant-synth-001",
      partnerId: "partner-synth-001",
      entrySlug: "entry-synth-alpha",
      partnerUserRef: "opaque-resident-synth-a",
      rideRef: "ride-ref-synth-003",
      notificationPolicyVersion: "partner_notification_v1",
      frozenAtUtc: "2026-12-13T10:07:50.000Z",
    },
    wirePayload: delivery3Wire,
    wirePayloadHash: computePartnerNotificationWireHash(delivery3Wire),
    ack: {
      notification_id: "outbox-synth-003",
      delivery_id: "deliv-synth-003",
      partner_entry_slug: "entry-synth-alpha",
      status: "accepted",
      receipt_id: "partner-rcpt-synth-003",
    },
    outbox: {
      outboxId: "outbox-synth-003",
      status: "delivered",
      attemptCount: 1,
      nextAttemptAtUtc: "2026-12-13T10:08:05.000Z",
      deliveredAtUtc: "2026-12-13T10:08:05.000Z",
      partnerNotification: {
        deliveryTarget: "partner_endpoint",
        deliveryStage: "partner_accepted",
        downstreamStatus: "unknown",
        receiptId: "partner-rcpt-synth-003",
        failureReason: null,
        retryDisposition: "none",
        expiresAtUtc: "2026-12-13T10:13:00.000Z",
      },
    },
    deliveryContext: {
      retryPolicySnapshot: frozenPolicy(),
      outboxId: "outbox-synth-003",
      deliveryId: "deliv-synth-003",
      orderId: "order-synth-003",
      entrySlug: "entry-synth-alpha",
      tenantId: "tenant-synth-001",
      partnerId: "partner-synth-001",
      bindingId: "binding-synth-001",
      bindingVersion: 2,
      webhookId: "webhook-synth-001",
      endpointFingerprint: ENDPOINT_FP_SYNTH,
      eventSequence: 1,
      wirePayloadHash: computePartnerNotificationWireHash(delivery3Wire),
      expiresAtUtc: "2026-12-13T10:13:00.000Z",
      deliveryTarget: "partner_endpoint",
      deliveryStage: "partner_accepted",
      retryDisposition: "none",
      failureReason: null,
      downstreamStatus: "unknown",
      receiptId: "partner-rcpt-synth-003",
      deliveredAtUtc: "2026-12-13T10:08:05.000Z",
    },
    pushDeliveryReceipt: {
      outboxId: "outbox-synth-003",
      fenceToken: 9,
      localReceiptRowId: "00000000-0000-4000-8000-000000000303",
      providerName: "partner_webhook",
      providerAckState: "provider_acknowledged",
      providerMessageRef: "partner-rcpt-synth-003",
      deviceDeliveryState: "unknown",
    },
    claim: {
      outboxId: "outbox-synth-003",
      claimState: "released",
      fenceToken: 9,
    },
    timestamps: {
      occurredAtUtc: "2026-12-13T10:08:00.000Z",
      queuedAtUtc: "2026-12-13T10:08:01.000Z",
      firstAttemptAtUtc: "2026-12-13T10:08:02.000Z",
      partnerAcceptedAtUtc: "2026-12-13T10:08:04.000Z",
    },
  });

  // Delivery 4: Android background (resident B, order-synth-004)
  const delivery4Wire: LayerBDeliveryRecord["wirePayload"] = {
    event: "passenger.eta_changed.v1",
    deliveryId: "deliv-synth-004",
    occurredAt: "2026-12-13T10:10:00.000Z",
    tenantId: "tenant-synth-001",
    data: {
      schema_version: "1.0",
      notification_id: "outbox-synth-004",
      partner_entry_slug: "entry-synth-alpha",
      recipient: { partner_user_ref: "opaque-resident-synth-b" },
      ride_ref: "ride-ref-synth-004",
      event_sequence: 1,
      assignment_version: 1,
      expires_at: "2026-12-13T10:12:00.000Z",
      message: "預計抵達時間已更新，請回行程查看。",
      navigation: { type: "ride", ride_ref: "ride-ref-synth-004" },
      eta: { minutes: 4, as_of: "2026-12-13T10:10:00.000Z" },
    },
  };
  const delivery4 = buildDeliveryRecord({
    outboxId: "outbox-synth-004",
    notificationId: "outbox-synth-004",
    deliveryId: "deliv-synth-004",
    orderId: "order-synth-004",
    rideRef: "ride-ref-synth-004",
    partnerUserRef: "opaque-resident-synth-b",
    eventType: "eta_changed",
    wireEvent: "passenger.eta_changed.v1",
    eventSequence: 1,
    route: {
      orderId: "order-synth-004",
      tenantId: "tenant-synth-001",
      partnerId: "partner-synth-001",
      entrySlug: "entry-synth-alpha",
      partnerUserRef: "opaque-resident-synth-b",
      rideRef: "ride-ref-synth-004",
      notificationPolicyVersion: "partner_notification_v1",
      frozenAtUtc: "2026-12-13T10:09:50.000Z",
    },
    wirePayload: delivery4Wire,
    wirePayloadHash: computePartnerNotificationWireHash(delivery4Wire),
    ack: {
      notification_id: "outbox-synth-004",
      delivery_id: "deliv-synth-004",
      partner_entry_slug: "entry-synth-alpha",
      status: "accepted",
      receipt_id: "partner-rcpt-synth-004",
    },
    outbox: {
      outboxId: "outbox-synth-004",
      status: "delivered",
      attemptCount: 1,
      nextAttemptAtUtc: "2026-12-13T10:10:05.000Z",
      deliveredAtUtc: "2026-12-13T10:10:05.000Z",
      partnerNotification: {
        deliveryTarget: "partner_endpoint",
        deliveryStage: "partner_accepted",
        downstreamStatus: "unknown",
        receiptId: "partner-rcpt-synth-004",
        failureReason: null,
        retryDisposition: "none",
        expiresAtUtc: "2026-12-13T10:12:00.000Z",
      },
    },
    deliveryContext: {
      retryPolicySnapshot: frozenPolicy(),
      outboxId: "outbox-synth-004",
      deliveryId: "deliv-synth-004",
      orderId: "order-synth-004",
      entrySlug: "entry-synth-alpha",
      tenantId: "tenant-synth-001",
      partnerId: "partner-synth-001",
      bindingId: "binding-synth-001",
      bindingVersion: 2,
      webhookId: "webhook-synth-001",
      endpointFingerprint: ENDPOINT_FP_SYNTH,
      eventSequence: 1,
      wirePayloadHash: computePartnerNotificationWireHash(delivery4Wire),
      expiresAtUtc: "2026-12-13T10:12:00.000Z",
      deliveryTarget: "partner_endpoint",
      deliveryStage: "partner_accepted",
      retryDisposition: "none",
      failureReason: null,
      downstreamStatus: "unknown",
      receiptId: "partner-rcpt-synth-004",
      deliveredAtUtc: "2026-12-13T10:10:05.000Z",
    },
    pushDeliveryReceipt: {
      outboxId: "outbox-synth-004",
      fenceToken: 10,
      localReceiptRowId: "00000000-0000-4000-8000-000000000404",
      providerName: "partner_webhook",
      providerAckState: "provider_acknowledged",
      providerMessageRef: "partner-rcpt-synth-004",
      deviceDeliveryState: "unknown",
    },
    claim: {
      outboxId: "outbox-synth-004",
      claimState: "released",
      fenceToken: 10,
    },
    timestamps: {
      occurredAtUtc: "2026-12-13T10:10:00.000Z",
      queuedAtUtc: "2026-12-13T10:10:01.000Z",
      firstAttemptAtUtc: "2026-12-13T10:10:02.000Z",
      partnerAcceptedAtUtc: "2026-12-13T10:10:04.000Z",
    },
  });

  return {
    schemaVersion: "1.0",
    evidenceSource: "synthetic_offline",
    isSynthetic: true,
    baseSha: BASE_SHA,
    candidateSha: CANDIDATE_SHA,
    deployedSha: CANDIDATE_SHA,
    generatedAtUtc: "2026-12-13T10:20:00.000Z",
    layerB: {
      authorization: {
        authorized: true,
        approvalRef: "AUTH-SYNTH-B-20261213",
        partnerCode: "PARTNER-SYNTH-01",
        endpointCode: "EP-SYNTH-01",
        entrySlug: "entry-synth-alpha",
        endpointUrl: ENDPOINT_URL_SYNTH,
        isControlledReceiver: false,
        operatorOwnedEndpoint: false,
      },
      bindingSnapshot: {
        bindingId: "binding-synth-001",
        entrySlug: "entry-synth-alpha",
        tenantId: "tenant-synth-001",
        entryTenantId: "tenant-synth-001",
        webhookTenantId: "tenant-synth-001",
        partnerId: "partner-synth-001",
        entryPartnerId: "partner-synth-001",
        webhookId: "webhook-synth-001",
        secretVersion: ENDPOINT_SECRET_VERSION,
        ownerRef: null,
        version: 2,
        state: "ready",
        entryStatus: "active",
        webhookStatus: "active",
        validatedEndpointFingerprint: ENDPOINT_FP_SYNTH,
        currentEndpointFingerprint: ENDPOINT_FP_SYNTH,
        contractTestEvent: "passenger.notification.test.v1",
        contractTestPassed: true,
        contractTestBindingVersion: 1,
        activationTransition: {
          bindingId: "binding-synth-001",
          fromVersion: 1,
          toVersion: 2,
          fromState: "test_pending",
          toState: "ready",
          validatedEndpointFingerprint: ENDPOINT_FP_SYNTH,
          activatedAtUtc: "2026-12-13T09:57:00.000Z",
        },
        bindingEventTypes: [
          "assignment_disclosure_ready",
          "assignment_replaced",
          "eta_changed",
          "driver_arrived",
          "receipt_ready",
        ],
        endpointEvents: [...ENDPOINT_EVENTS_SYNTH],
        hmacSecretVersion: "v2",
        retryPolicySnapshot: {
          ...frozenPolicy(),
          attemptTimeoutMs: 10_000,
          maxAckBodyBytes: 4096,
        },
      },
      deliveries: [delivery1, delivery2, delivery3, delivery4],
      expectedNonDeliveries: [
        {
          outboxId: "outbox-synth-no-channel-001",
          orderId: "order-synth-phone-001",
          channel: "none",
          failureReason: "no_notification_channel",
          retryDisposition: "none",
          outboxStatus: "failed",
          serviceResult: "provider_not_configured",
          countedAsSuccess: false,
          fallbackUsed: false,
          receiptId: null,
          deliveryStage: null,
        },
      ],
    },
    layerC: {
      authorization: {
        authorized: true,
        approvalRef: "AUTH-SYNTH-C-20261213",
        partnerCode: "PARTNER-SYNTH-01",
        endpointCode: "EP-SYNTH-01",
        nativeAppVersion: "2.4.0-rc1",
        supportedPlatforms: ["ios", "android"],
        verifiedPlatforms: ["ios", "android"],
        devices: [
          {
            deviceCode: "DEV-SYNTH-IOS-01",
            platform: "ios",
            osVersion: "18.1",
            notificationPermission: "granted",
            testResidentAccountCode: "RESIDENT-SYNTH-A",
            partnerUserRef: "opaque-resident-synth-a",
          },
          {
            deviceCode: "DEV-SYNTH-AND-01",
            platform: "android",
            osVersion: "15",
            notificationPermission: "granted",
            testResidentAccountCode: "RESIDENT-SYNTH-B",
            partnerUserRef: "opaque-resident-synth-b",
          },
        ],
      },
      deviceDeliveries: [
        {
          candidateSha: CANDIDATE_SHA,
          deployedSha: CANDIDATE_SHA,
          notificationId: "outbox-synth-001",
          deliveryId: "deliv-synth-001",
          receiptId: "partner-rcpt-synth-001",
          orderId: "order-synth-001",
          rideRef: "ride-ref-synth-001",
          entrySlug: "entry-synth-alpha",
          deviceCode: "DEV-SYNTH-IOS-01",
          platform: "ios",
          appState: "background",
          deliveryStage: "device_received",
          deviceObservationRef: "obs-ios-bg-001",
          partnerAcceptedAtUtc: "2026-12-13T10:00:04.000Z",
          deviceReceivedAtUtc: "2026-12-13T10:00:08.000Z",
        },
        {
          candidateSha: CANDIDATE_SHA,
          deployedSha: CANDIDATE_SHA,
          notificationId: "outbox-synth-003",
          deliveryId: "deliv-synth-003",
          receiptId: "partner-rcpt-synth-003",
          orderId: "order-synth-003",
          rideRef: "ride-ref-synth-003",
          entrySlug: "entry-synth-alpha",
          deviceCode: "DEV-SYNTH-IOS-01",
          platform: "ios",
          appState: "cold_start",
          deliveryStage: "device_received",
          deviceObservationRef: "obs-ios-cs-003",
          partnerAcceptedAtUtc: "2026-12-13T10:08:04.000Z",
          deviceReceivedAtUtc: "2026-12-13T10:08:09.000Z",
        },
        {
          candidateSha: CANDIDATE_SHA,
          deployedSha: CANDIDATE_SHA,
          notificationId: "outbox-synth-004",
          deliveryId: "deliv-synth-004",
          receiptId: "partner-rcpt-synth-004",
          orderId: "order-synth-004",
          rideRef: "ride-ref-synth-004",
          entrySlug: "entry-synth-alpha",
          deviceCode: "DEV-SYNTH-AND-01",
          platform: "android",
          appState: "background",
          deliveryStage: "device_received",
          deviceObservationRef: "obs-and-bg-004",
          partnerAcceptedAtUtc: "2026-12-13T10:10:04.000Z",
          deviceReceivedAtUtc: "2026-12-13T10:10:09.000Z",
        },
        {
          candidateSha: CANDIDATE_SHA,
          deployedSha: CANDIDATE_SHA,
          notificationId: "outbox-synth-002",
          deliveryId: "deliv-synth-002",
          receiptId: "partner-rcpt-synth-002",
          orderId: "order-synth-002",
          rideRef: "ride-ref-synth-002",
          entrySlug: "entry-synth-alpha",
          deviceCode: "DEV-SYNTH-AND-01",
          platform: "android",
          appState: "cold_start",
          deliveryStage: "device_received",
          deviceObservationRef: "obs-and-cs-002",
          partnerAcceptedAtUtc: "2026-12-13T10:05:15.000Z",
          deviceReceivedAtUtc: "2026-12-13T10:05:20.000Z",
        },
      ],
      dedupeVerifications: [
        {
          notificationId: "outbox-synth-002",
          deviceCode: "DEV-SYNTH-AND-01",
          resendAttemptCount: 2,
          renderedCountOnDevice: 1,
        },
      ],
      clickHandoffs: [
        {
          candidateSha: CANDIDATE_SHA,
          deployedSha: CANDIDATE_SHA,
          notificationId: "outbox-synth-001",
          receiptId: "partner-rcpt-synth-001",
          orderId: "order-synth-001",
          rideRef: "ride-ref-synth-001",
          entrySlug: "entry-synth-alpha",
          deviceCode: "DEV-SYNTH-IOS-01",
          partnerUserRef: "opaque-resident-synth-a",
          appState: "background",
          clickedAtUtc: "2026-12-13T10:00:15.000Z",
          openedAtUtc: "2026-12-13T10:00:17.000Z",
          resolveEndpoint:
            "/api/partner/entries/entry-synth-alpha/notification-navigation/resolve",
          resolveHttpStatus: 201,
          handoffTtlSeconds: 120,
          singleUse: true,
          freshHttpOnlySessionIssued: true,
          stalePayloadIgnored: true,
          handoffArtifactRedacted: true,
          latestOrderStatus: "assigned",
          landedView: "trip",
          replayRejected: {
            getNavigationStatus: 403,
            postSessionExchangeStatus: 409,
          },
        },
        {
          candidateSha: CANDIDATE_SHA,
          deployedSha: CANDIDATE_SHA,
          notificationId: "outbox-synth-003",
          receiptId: "partner-rcpt-synth-003",
          orderId: "order-synth-003",
          rideRef: "ride-ref-synth-003",
          entrySlug: "entry-synth-alpha",
          deviceCode: "DEV-SYNTH-IOS-01",
          partnerUserRef: "opaque-resident-synth-a",
          appState: "cold_start",
          clickedAtUtc: "2026-12-13T10:08:15.000Z",
          openedAtUtc: "2026-12-13T10:08:17.000Z",
          resolveEndpoint:
            "/api/partner/entries/entry-synth-alpha/notification-navigation/resolve",
          resolveHttpStatus: 201,
          handoffTtlSeconds: 120,
          singleUse: true,
          freshHttpOnlySessionIssued: true,
          stalePayloadIgnored: true,
          handoffArtifactRedacted: true,
          latestOrderStatus: "cancelled",
          landedView: "cancelled",
          replayRejected: {
            getNavigationStatus: 403,
            postSessionExchangeStatus: 409,
          },
        },
        {
          candidateSha: CANDIDATE_SHA,
          deployedSha: CANDIDATE_SHA,
          notificationId: "outbox-synth-004",
          receiptId: "partner-rcpt-synth-004",
          orderId: "order-synth-004",
          rideRef: "ride-ref-synth-004",
          entrySlug: "entry-synth-alpha",
          deviceCode: "DEV-SYNTH-AND-01",
          partnerUserRef: "opaque-resident-synth-b",
          appState: "background",
          clickedAtUtc: "2026-12-13T10:10:15.000Z",
          openedAtUtc: "2026-12-13T10:10:17.000Z",
          resolveEndpoint:
            "/api/partner/entries/entry-synth-alpha/notification-navigation/resolve",
          resolveHttpStatus: 201,
          handoffTtlSeconds: 120,
          singleUse: true,
          freshHttpOnlySessionIssued: true,
          stalePayloadIgnored: true,
          handoffArtifactRedacted: true,
          latestOrderStatus: "assigned",
          landedView: "trip",
          replayRejected: {
            getNavigationStatus: 403,
            postSessionExchangeStatus: 409,
          },
        },
        {
          candidateSha: CANDIDATE_SHA,
          deployedSha: CANDIDATE_SHA,
          notificationId: "outbox-synth-002",
          receiptId: "partner-rcpt-synth-002",
          orderId: "order-synth-002",
          rideRef: "ride-ref-synth-002",
          entrySlug: "entry-synth-alpha",
          deviceCode: "DEV-SYNTH-AND-01",
          partnerUserRef: "opaque-resident-synth-b",
          appState: "cold_start",
          clickedAtUtc: "2026-12-13T10:05:25.000Z",
          openedAtUtc: "2026-12-13T10:05:28.000Z",
          resolveEndpoint:
            "/api/partner/entries/entry-synth-alpha/notification-navigation/resolve",
          resolveHttpStatus: 201,
          handoffTtlSeconds: 120,
          singleUse: true,
          freshHttpOnlySessionIssued: true,
          stalePayloadIgnored: true,
          handoffArtifactRedacted: true,
          latestOrderStatus: "completed",
          landedView: "receipt",
          replayRejected: {
            getNavigationStatus: 403,
            postSessionExchangeStatus: 409,
          },
        },
      ],
      negativeSecurity: {
        logoutRevoked: {
          httpStatus: 403,
          sessionCleared: true,
          autoCreatedOrder: false,
          orderEnumerated: false,
        },
        accountSwitch: {
          httpStatus: 403,
          existingSessionUnchanged: true,
          autoCreatedOrder: false,
          orderEnumerated: false,
        },
        wrongEntrySlug: {
          httpStatus: 403,
          existingSessionUnchanged: true,
          autoCreatedOrder: false,
          orderEnumerated: false,
        },
        replayConsumedArtifact: {
          getNavigationStatus: 403,
          postSessionExchangeStatus: 409,
          autoCreatedOrder: false,
        },
        expiredArtifact: {
          getNavigationStatus: 403,
          postSessionExchangeStatus: 410,
          autoCreatedOrder: false,
        },
        expiredWebViewSessionWithAuthenticatedPartner: {
          resolveHttpStatus: 201,
          freshHttpOnlySessionIssued: true,
        },
        unauthenticatedPartner: {
          httpStatus: 403,
          freshHttpOnlySessionIssued: false,
          autoCreatedOrder: false,
          orderEnumerated: false,
        },
      },
    },
  };
}

/**
 * Clones `createSyntheticBundle()` and adds an explicit `trip_cancelled`
 * subscription (binding + endpoint allowlists, recomputed fingerprint) plus
 * one matching delivery — the synthetic positive case for the formal
 * contract's `trip_cancelled` event mapping. `deliveryOverrides` builds the
 * `trip_cancelled` delivery via `buildTripCancelledDeliveryRecord`, so
 * callers can construct negative cases (mismatched wire event, expired TTL,
 * invalid ACK, etc) without duplicating the whole bundle. Callers may also
 * mutate the returned bundle directly (e.g. to test an unsubscribed event).
 */
export function createSyntheticBundleWithTripCancelled(
  deliveryOverrides: Partial<LayerBDeliveryRecord> = {},
): LivePushAcceptanceBundle {
  const bundle = createSyntheticBundle();
  const cancelledDelivery = buildTripCancelledDeliveryRecord(deliveryOverrides);

  bundle.layerB!.bindingSnapshot!.bindingEventTypes = [
    ...bundle.layerB!.bindingSnapshot!.bindingEventTypes,
    "trip_cancelled",
  ];
  bundle.layerB!.bindingSnapshot!.endpointEvents = [
    ...ENDPOINT_EVENTS_SYNTH_WITH_CANCEL,
  ];
  bundle.layerB!.bindingSnapshot!.validatedEndpointFingerprint =
    ENDPOINT_FP_SYNTH_WITH_CANCEL;
  bundle.layerB!.bindingSnapshot!.currentEndpointFingerprint =
    ENDPOINT_FP_SYNTH_WITH_CANCEL;
  // The re-validated fingerprint supersedes the version-1->2 activation
  // transition captured by createSyntheticBundle(); drop it and align
  // contractTestBindingVersion to the current version rather than
  // fabricating a second transition.
  delete bundle.layerB!.bindingSnapshot!.activationTransition;
  bundle.layerB!.bindingSnapshot!.contractTestBindingVersion =
    bundle.layerB!.bindingSnapshot!.version;
  // Every delivery's persisted deliveryContext.endpointFingerprint is a
  // readback of the binding's *current* validatedEndpointFingerprint
  // (evidence.ts cross-checks the two), so the pre-existing deliveries must
  // be re-stamped with the re-validated fingerprint, not just the new one.
  for (const delivery of bundle.layerB!.deliveries!) {
    delivery.deliveryContext.endpointFingerprint =
      ENDPOINT_FP_SYNTH_WITH_CANCEL;
  }
  bundle.layerB!.deliveries = [
    ...bundle.layerB!.deliveries!,
    cancelledDelivery,
  ];
  // generatedAtUtc must not precede any delivery's outbox writeback; the
  // trip_cancelled delivery's timestamps are later than
  // createSyntheticBundle()'s fixed 2026-12-13T10:20:00.000Z.
  bundle.generatedAtUtc = "2026-12-13T11:05:00.000Z";

  return bundle;
}
