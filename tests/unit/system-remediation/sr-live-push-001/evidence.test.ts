import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  computePartnerEndpointFingerprint,
  computePartnerNotificationWireHash,
  evaluateLayerBEvidence,
  evaluateLayerCEvidence,
  evaluateLivePushAcceptanceBundle,
  evaluateSyntheticLayerBEvidence,
  evaluateSyntheticLayerCEvidence,
  evaluateSyntheticLivePushBundle,
  loadAndEvaluateLayerFromEnv,
  type LayerBDeliveryRecord,
  type LivePushAcceptanceBundle,
} from "../../../e2e/system-remediation/sr-live-push-001/evidence";

/**
 * Offline synthetic regression suite for SR-LIVE-PUSH-001 evidence validator.
 *
 * IMPORTANT: All fixtures in this file are strictly de-identified synthetic test
 * structures used ONLY to verify offline parsing, correlation, and rejection rules.
 * `createSyntheticBundle()` is explicitly marked `evidenceSource: "synthetic_offline"`
 * and `isSynthetic: true`; it NEVER produces a live proof (`proof: null`).
 */

const BASE_SHA = "1111111111111111111111111111111111111111";
const CANDIDATE_SHA = "2222222222222222222222222222222222222222";
const OTHER_SHA = "3333333333333333333333333333333333333333";

const ENDPOINT_URL_SYNTH = "https://notify-sandbox.partner-example.com/v1/push";
const ENDPOINT_EVENTS_SYNTH = [
  "tenant.webhook.test",
  "passenger.notification.test.v1",
  "passenger.assignment_disclosure_ready.v1",
  "passenger.assignment_replaced.v1",
  "passenger.eta_changed.v1",
  "passenger.driver_arrived.v1",
  "passenger.receipt_ready.v1",
];
const ENDPOINT_SECRET_VERSION = 2;
const ENDPOINT_FP_SYNTH = computePartnerEndpointFingerprint({
  url: ENDPOINT_URL_SYNTH,
  events: ENDPOINT_EVENTS_SYNTH,
  secretVersion: ENDPOINT_SECRET_VERSION,
  ownerRef: null,
});

function buildDeliveryRecord(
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
      outboxId,
      deliveryId,
      orderId,
      entrySlug,
      tenantId,
      partnerId,
      bindingId: "binding-synth-001",
      bindingVersion: 3,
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

function createSyntheticBundle(): LivePushAcceptanceBundle {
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
      nextAttemptAtUtc: "2026-12-13T10:05:06.000Z",
      deliveredAtUtc: "2026-12-13T10:05:06.000Z",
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
      outboxId: "outbox-synth-002",
      deliveryId: "deliv-synth-002",
      orderId: "order-synth-002",
      entrySlug: "entry-synth-alpha",
      tenantId: "tenant-synth-001",
      partnerId: "partner-synth-001",
      bindingId: "binding-synth-001",
      bindingVersion: 3,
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
      deliveredAtUtc: "2026-12-13T10:05:06.000Z",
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
    timestamps: {
      occurredAtUtc: "2026-12-13T10:05:00.000Z",
      queuedAtUtc: "2026-12-13T10:05:01.000Z",
      firstAttemptAtUtc: "2026-12-13T10:05:02.000Z",
      partnerAcceptedAtUtc: "2026-12-13T10:05:05.000Z",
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
      outboxId: "outbox-synth-003",
      deliveryId: "deliv-synth-003",
      orderId: "order-synth-003",
      entrySlug: "entry-synth-alpha",
      tenantId: "tenant-synth-001",
      partnerId: "partner-synth-001",
      bindingId: "binding-synth-001",
      bindingVersion: 3,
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
      outboxId: "outbox-synth-004",
      deliveryId: "deliv-synth-004",
      orderId: "order-synth-004",
      entrySlug: "entry-synth-alpha",
      tenantId: "tenant-synth-001",
      partnerId: "partner-synth-001",
      bindingId: "binding-synth-001",
      bindingVersion: 3,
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
        version: 3,
        state: "ready",
        entryStatus: "active",
        webhookStatus: "active",
        validatedEndpointFingerprint: ENDPOINT_FP_SYNTH,
        currentEndpointFingerprint: ENDPOINT_FP_SYNTH,
        contractTestEvent: "passenger.notification.test.v1",
        contractTestPassed: true,
        contractTestBindingVersion: 3,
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
          maxAttempts: 5,
          initialBackoffSeconds: 10,
          backoffMultiplier: 2,
          maxBackoffSeconds: 300,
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
          partnerAcceptedAtUtc: "2026-12-13T10:05:05.000Z",
          deviceReceivedAtUtc: "2026-12-13T10:05:10.000Z",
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
          appState: "cold_start",
          clickedAtUtc: "2026-12-13T10:05:20.000Z",
          openedAtUtc: "2026-12-13T10:05:23.000Z",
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

describe("SR-LIVE-PUSH-001 offline evidence verifier (synthetic regression fixtures only)", () => {
  describe("1. Structural parsing & B/C correlation (synthetic mode only, proof=null)", () => {
    it("parses complete synthetic B+C schema with passenger.notification.test.v1, tenant.webhook.test, HTTP 201 resolve, and never emits live proof", () => {
      const bundle = createSyntheticBundle();
      const result = evaluateSyntheticLivePushBundle(bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });

      expect(result.mode).toBe("synthetic_offline");
      expect(result.overallState).toBe("synthetic_valid");
      expect(result.schemaValid).toBe(true);
      expect(result.isLiveProof).toBe(false);
      expect(result.proof).toBeNull();

      expect(result.layerB.state).toBe("synthetic_valid");
      expect(result.layerB.isLiveProof).toBe(false);
      expect(result.layerB.proof).toBeNull();
      expect(result.layerB.summary).toMatchObject({
        layer: "B",
        candidateSha: CANDIDATE_SHA,
        deployedSha: CANDIDATE_SHA,
        acceptedDeliveryCount: 4,
        expectedNonDeliveryCount: 1,
        receiptIds: [
          "partner-rcpt-synth-001",
          "partner-rcpt-synth-002",
          "partner-rcpt-synth-003",
          "partner-rcpt-synth-004",
        ],
      });

      expect(result.layerC.state).toBe("synthetic_valid");
      expect(result.layerC.isLiveProof).toBe(false);
      expect(result.layerC.proof).toBeNull();
      expect(result.layerC.summary).toMatchObject({
        layer: "C",
        candidateSha: CANDIDATE_SHA,
        verifiedPlatforms: ["ios", "android"],
        correlatedReceiptIds: [
          "partner-rcpt-synth-001",
          "partner-rcpt-synth-003",
          "partner-rcpt-synth-004",
          "partner-rcpt-synth-002",
        ],
      });
    });

    it("evaluates synthetic Layer B independently while preserving Layer C as unverified when C resources are absent", () => {
      const bundle = createSyntheticBundle();
      delete bundle.layerC;

      const result = evaluateSyntheticLivePushBundle(bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });

      expect(result.layerB.state).toBe("synthetic_valid");
      expect(result.layerB.schemaValid).toBe(true);
      expect(result.layerB.proof).toBeNull();

      expect(result.layerC.state).toBe("unverified");
      expect(result.layerC.schemaValid).toBe(false);
      expect(result.layerC.proof).toBeNull();
      expect(result.layerC.missingRequirements).toEqual([
        "authorized_test_device",
        "device_delivery_evidence",
        "native_notification_click_fresh_handoff_evidence",
      ]);

      expect(result.overallState).toBe("unverified");
      expect(result.schemaValid).toBe(false);
      expect(result.proof).toBeNull();
    });

    it("refuses Layer C when Layer B is unverified or rejected", () => {
      const unverifiedB = createSyntheticBundle();
      unverifiedB.layerB!.authorization!.authorized = false;
      const resUnverified = evaluateSyntheticLayerCEvidence(unverifiedB, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(resUnverified.state).toBe("unverified");
      expect(resUnverified.schemaValid).toBe(false);
      expect(resUnverified.proof).toBeNull();

      const rejectedB = createSyntheticBundle();
      rejectedB.layerB!.deliveries![0]!.http.status = 204;
      const resRejected = evaluateSyntheticLayerCEvidence(rejectedB, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(resRejected.state).toBe("rejected");
      expect(resRejected.schemaValid).toBe(false);
      expect(resRejected.proof).toBeNull();
      expect(
        resRejected.reasons.some((r) => r.code === "layer_b_not_verified"),
      ).toBe(true);
    });

    it("supports single-platform Layer C when limitation note is explicit and all platform background/cold_start evidence matches verifiedPlatforms", () => {
      const singlePlatform = createSyntheticBundle();
      singlePlatform.layerC!.authorization!.supportedPlatforms = ["ios"];
      singlePlatform.layerC!.authorization!.verifiedPlatforms = ["ios"];
      singlePlatform.layerC!.authorization!.singlePlatformLimitationNote =
        "Android partner app pending pilot build";
      singlePlatform.layerC!.deviceDeliveries =
        singlePlatform.layerC!.deviceDeliveries!.filter(
          (d) => d.platform === "ios",
        );
      singlePlatform.layerC!.dedupeVerifications = [
        {
          notificationId: "outbox-synth-001",
          deviceCode: "DEV-SYNTH-IOS-01",
          resendAttemptCount: 2,
          renderedCountOnDevice: 1,
        },
      ];
      singlePlatform.layerC!.clickHandoffs =
        singlePlatform.layerC!.clickHandoffs!.filter(
          (h) => h.deviceCode === "DEV-SYNTH-IOS-01",
        );

      const ok = evaluateSyntheticLayerCEvidence(singlePlatform, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(ok.state).toBe("synthetic_valid");
      expect(ok.schemaValid).toBe(true);
      expect(ok.proof).toBeNull();

      // Finding 7: ios-only declaration with leftover android cold_start delivery/click must reject
      const crossPlatformLeak = createSyntheticBundle();
      crossPlatformLeak.layerC!.authorization!.supportedPlatforms = ["ios"];
      crossPlatformLeak.layerC!.authorization!.verifiedPlatforms = ["ios"];
      crossPlatformLeak.layerC!.authorization!.singlePlatformLimitationNote =
        "Android partner app pending pilot build";
      // Remove iOS cold_start so Android cold_start was trying to fill in
      crossPlatformLeak.layerC!.deviceDeliveries =
        crossPlatformLeak.layerC!.deviceDeliveries!.filter(
          (d) => !(d.platform === "ios" && d.appState === "cold_start"),
        );
      crossPlatformLeak.layerC!.clickHandoffs =
        crossPlatformLeak.layerC!.clickHandoffs!.filter(
          (h) =>
            !(
              h.deviceCode === "DEV-SYNTH-IOS-01" && h.appState === "cold_start"
            ),
        );

      const failCross = evaluateSyntheticLayerCEvidence(crossPlatformLeak, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(failCross.state).toBe("rejected");
      expect(failCross.proof).toBeNull();
      expect(
        failCross.reasons.some(
          (r) => r.code === "platform_not_in_verified_scope",
        ),
      ).toBe(true);
      expect(
        failCross.reasons.some(
          (r) => r.code === "missing_cold_start_delivery_evidence",
        ),
      ).toBe(true);
      expect(
        failCross.reasons.some(
          (r) => r.code === "missing_cold_start_click_handoff",
        ),
      ).toBe(true);
    });
  });

  describe("2. Finding 1: Endpoint test subscriptions, delivery events, binding events, fingerprint & §5.2 restriction", () => {
    it("rejects missing passenger.notification.test.v1, stale fingerprint, wildcard, test events as deliveries, and trip_cancelled in PUT binding", () => {
      // Missing passenger.notification.test.v1
      const missingContractTestSub = createSyntheticBundle();
      const filteredEvents = ENDPOINT_EVENTS_SYNTH.filter(
        (e) => e !== "passenger.notification.test.v1",
      );
      const fpWithoutTest = computePartnerEndpointFingerprint({
        url: ENDPOINT_URL_SYNTH,
        events: filteredEvents,
        secretVersion: ENDPOINT_SECRET_VERSION,
        ownerRef: null,
      });
      missingContractTestSub.layerB!.bindingSnapshot!.endpointEvents =
        filteredEvents;
      missingContractTestSub.layerB!.bindingSnapshot!.validatedEndpointFingerprint =
        fpWithoutTest;
      missingContractTestSub.layerB!.bindingSnapshot!.currentEndpointFingerprint =
        fpWithoutTest;
      missingContractTestSub.layerB!.deliveries!.forEach((d) => {
        d.deliveryContext.endpointFingerprint = fpWithoutTest;
      });
      const rMissingTest = evaluateSyntheticLayerBEvidence(
        missingContractTestSub,
      );
      expect(rMissingTest.state).toBe("rejected");
      expect(
        rMissingTest.reasons.some(
          (r) => r.code === "endpoint_missing_contract_test_event",
        ),
      ).toBe(true);

      // Fingerprint mismatch when endpointEvents is modified without recomputing fingerprint
      const staleFp = createSyntheticBundle();
      staleFp.layerB!.bindingSnapshot!.endpointEvents =
        ENDPOINT_EVENTS_SYNTH.filter((e) => e !== "tenant.webhook.test");
      const rStaleFp = evaluateSyntheticLayerBEvidence(staleFp);
      expect(rStaleFp.state).toBe("rejected");
      expect(
        rStaleFp.reasons.some(
          (r) => r.code === "endpoint_fingerprint_mismatch",
        ),
      ).toBe(true);

      // Wildcard still forbidden
      const wildcard = createSyntheticBundle();
      wildcard.layerB!.bindingSnapshot!.endpointEvents.push("passenger.*");
      const rWildcard = evaluateSyntheticLayerBEvidence(wildcard);
      expect(rWildcard.state).toBe("rejected");
      expect(
        rWildcard.reasons.some(
          (r) => r.code === "event_allowlist_wildcard_or_invalid",
        ),
      ).toBe(true);

      // §5.2 restriction: trip_cancelled rejected in PUT bindingEventTypes
      const tripCancelledBinding = createSyntheticBundle();
      tripCancelledBinding.layerB!.bindingSnapshot!.bindingEventTypes.push(
        "trip_cancelled",
      );
      const eventsWithCancel = [
        ...ENDPOINT_EVENTS_SYNTH,
        "passenger.trip_cancelled.v1",
      ];
      const fpCancel = computePartnerEndpointFingerprint({
        url: ENDPOINT_URL_SYNTH,
        events: eventsWithCancel,
        secretVersion: ENDPOINT_SECRET_VERSION,
        ownerRef: null,
      });
      tripCancelledBinding.layerB!.bindingSnapshot!.endpointEvents =
        eventsWithCancel;
      tripCancelledBinding.layerB!.bindingSnapshot!.validatedEndpointFingerprint =
        fpCancel;
      tripCancelledBinding.layerB!.bindingSnapshot!.currentEndpointFingerprint =
        fpCancel;
      tripCancelledBinding.layerB!.deliveries!.forEach((d) => {
        d.deliveryContext.endpointFingerprint = fpCancel;
      });
      const rTripCancel = evaluateSyntheticLayerBEvidence(tripCancelledBinding);
      expect(rTripCancel.state).toBe("rejected");
      expect(
        rTripCancel.reasons.some(
          (r) => r.code === "binding_event_trip_cancelled_unsupported",
        ),
      ).toBe(true);

      // Test event cannot be recorded as an actual passenger delivery
      const testEventDelivery = createSyntheticBundle();
      testEventDelivery.layerB!.deliveries![0]!.eventType =
        "passenger.notification.test.v1";
      const rTestDeliv = evaluateSyntheticLayerBEvidence(testEventDelivery);
      expect(rTestDeliv.state).toBe("rejected");
      expect(
        rTestDeliv.reasons.some((r) => r.code === "invalid_event_type"),
      ).toBe(true);
    });
  });

  describe("3. Finding 2: Layer C resolve endpoint HTTP 201 contract", () => {
    it("rejects HTTP 200 on clickHandoffs and expiredWebViewSessionWithAuthenticatedPartner while accepting HTTP 201", () => {
      const click200 = createSyntheticBundle();
      click200.layerC!.clickHandoffs![0]!.resolveHttpStatus = 200;
      const r1 = evaluateSyntheticLayerCEvidence(click200);
      expect(r1.state).toBe("rejected");
      expect(r1.proof).toBeNull();
      expect(
        r1.reasons.some((r) => r.code === "resolve_endpoint_invalid"),
      ).toBe(true);

      const expiredWebView200 = createSyntheticBundle();
      expiredWebView200.layerC!.negativeSecurity!.expiredWebViewSessionWithAuthenticatedPartner!.resolveHttpStatus = 200;
      const r2 = evaluateSyntheticLayerCEvidence(expiredWebView200);
      expect(r2.state).toBe("rejected");
      expect(r2.proof).toBeNull();
      expect(
        r2.reasons.some(
          (r) => r.code === "expired_webview_session_handoff_failed",
        ),
      ).toBe(true);
    });
  });

  describe("4. Finding 3: Synthetic/live isolation, independent SHA requirement & strict provenance types", () => {
    it("never emits live proof for synthetic fixtures or via loadAndEvaluateLayerFromEnv without independent expectedCandidateSha", () => {
      const synthBundle = createSyntheticBundle();

      // Direct live evaluator must reject synthetic_offline / isSynthetic=true
      const liveEval = evaluateLivePushAcceptanceBundle(synthBundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(liveEval.overallState).toBe("rejected");
      expect(liveEval.passed).toBe(false);
      expect(liveEval.proof).toBeNull();
      expect(
        liveEval.layerB.reasons.some(
          (r) => r.code === "synthetic_evidence_not_live",
        ),
      ).toBe(true);

      // Even if a synthetic fixture flips evidenceSource/isSynthetic to claim live_authorized,
      // live anti-synthetic marker & example-domain guards still reject it
      const spoofedSynth = createSyntheticBundle();
      spoofedSynth.evidenceSource = "live_authorized";
      spoofedSynth.isSynthetic = false;
      const rSpoof = evaluateLivePushAcceptanceBundle(spoofedSynth, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rSpoof.overallState).toBe("rejected");
      expect(rSpoof.passed).toBe(false);
      expect(rSpoof.proof).toBeNull();

      // File loader with missing SHA env vars must NEVER verify or emit proof
      const tempDir = mkdtempSync(path.join(tmpdir(), "sr-live-push-f3-"));
      try {
        const synthFile = path.join(tempDir, "synth.json");
        writeFileSync(synthFile, JSON.stringify(synthBundle), "utf8");
        const loaderB = loadAndEvaluateLayerFromEnv("B", {
          DRTS_LIVE_PUSH_EVIDENCE_PATH: synthFile,
        });
        const loaderC = loadAndEvaluateLayerFromEnv("C", {
          DRTS_LIVE_PUSH_EVIDENCE_PATH: synthFile,
        });
        expect(loaderB.state).toBe("rejected");
        expect(loaderB.proof).toBeNull();
        expect(loaderC.state).toBe("rejected");
        expect(loaderC.proof).toBeNull();

        // Even a clean non-synthetic live-shaped payload without expectedCandidateSha in env must remain unverified
        const cleanLiveShape = createSyntheticBundle();
        cleanLiveShape.evidenceSource = "live_authorized";
        cleanLiveShape.isSynthetic = false;
        cleanLiveShape.layerB!.authorization!.approvalRef = "AUTH-PROD-B-001";
        cleanLiveShape.layerB!.authorization!.partnerCode = "PARTNER-REAL-01";
        cleanLiveShape.layerB!.authorization!.endpointCode = "EP-REAL-01";
        cleanLiveShape.layerB!.authorization!.endpointUrl =
          "https://hooks.acme-partner.tw/drts/push";
        const realFp = computePartnerEndpointFingerprint({
          url: cleanLiveShape.layerB!.authorization!.endpointUrl,
          events: ENDPOINT_EVENTS_SYNTH,
          secretVersion: ENDPOINT_SECRET_VERSION,
          ownerRef: null,
        });
        cleanLiveShape.layerB!.bindingSnapshot!.validatedEndpointFingerprint =
          realFp;
        cleanLiveShape.layerB!.bindingSnapshot!.currentEndpointFingerprint =
          realFp;
        cleanLiveShape.layerB!.deliveries!.forEach((d, idx) => {
          d.deliveryContext.endpointFingerprint = realFp;
          const rcpt = `rcpt-live-00${idx + 1}`;
          d.ack.receipt_id = rcpt;
          d.outbox.partnerNotification.receiptId = rcpt;
          d.deliveryContext.receiptId = rcpt;
          d.pushDeliveryReceipt.providerMessageRef = rcpt;
        });
        const cleanFile = path.join(tempDir, "clean.json");
        writeFileSync(cleanFile, JSON.stringify(cleanLiveShape), "utf8");

        const noShaB = loadAndEvaluateLayerFromEnv("B", {
          DRTS_LIVE_PUSH_EVIDENCE_PATH: cleanFile,
        });
        expect(noShaB.state).toBe("unverified");
        expect(noShaB.passed).toBe(false);
        expect(noShaB.proof).toBeNull();
        expect(noShaB.missingRequirements).toContain("live_candidate_sha");

        // Conflicting SHA env vars rejected
        const conflictSha = loadAndEvaluateLayerFromEnv("B", {
          DRTS_LIVE_PUSH_EVIDENCE_PATH: cleanFile,
          DRTS_LIVE_PUSH_CANDIDATE_SHA: CANDIDATE_SHA,
          CANDIDATE_SHA: OTHER_SHA,
        });
        expect(conflictSha.state).toBe("rejected");
        expect(conflictSha.proof).toBeNull();
        expect(conflictSha.reasons[0]?.code).toBe(
          "expected_candidate_sha_conflict",
        );
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('rejects string "true" / "false" coercion on isSynthetic, isControlledReceiver, operatorOwnedEndpoint, and authorized', () => {
      const stringFlags = createSyntheticBundle() as unknown as Record<
        string,
        unknown
      >;
      stringFlags.isSynthetic = "true";
      const layerB = stringFlags.layerB as Record<string, unknown>;
      const authB = layerB.authorization as Record<string, unknown>;
      authB.isControlledReceiver = "true";
      authB.operatorOwnedEndpoint = "false";
      authB.authorized = "true";

      const res = evaluateSyntheticLayerBEvidence(
        stringFlags as unknown as LivePushAcceptanceBundle,
      );
      expect(res.state).toBe("rejected");
      expect(res.proof).toBeNull();
      expect(
        res.reasons.some((r) => r.code === "invalid_provenance_type"),
      ).toBe(true);
      expect(
        res.reasons.some((r) => r.code === "invalid_authorization_type"),
      ).toBe(true);
    });

    it("rejects controlled receivers and synthetic receipt_id formats", () => {
      const controlled = createSyntheticBundle();
      controlled.evidenceSource = "controlled_receiver";
      controlled.verificationLevel = "controlled_receiver_verified";
      const r1 = evaluateLayerBEvidence(controlled, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(r1.state).toBe("rejected");
      expect(r1.proof).toBeNull();
      expect(
        r1.reasons.some(
          (r) => r.code === "controlled_receiver_cannot_substitute_live",
        ),
      ).toBe(true);

      const r1C = evaluateLayerCEvidence(controlled, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(r1C.state).toBe("rejected");
      expect(r1C.proof).toBeNull();
      expect(
        r1C.reasons.some(
          (r) => r.code === "controlled_receiver_cannot_substitute_live",
        ),
      ).toBe(true);

      const badReceipt = createSyntheticBundle();
      const d0 = badReceipt.layerB!.deliveries![0]!;
      const synthRcpt = `receipt-${d0.outboxId}`;
      d0.ack.receipt_id = synthRcpt;
      d0.outbox.partnerNotification.receiptId = synthRcpt;
      d0.deliveryContext.receiptId = synthRcpt;
      d0.pushDeliveryReceipt.providerMessageRef = synthRcpt;
      const r2 = evaluateSyntheticLayerBEvidence(badReceipt);
      expect(r2.state).toBe("rejected");
      expect(
        r2.reasons.some((r) => r.code === "synthetic_receipt_id_forbidden"),
      ).toBe(true);
    });
  });

  describe("5. Finding 4: B-1/B-2 request, wire, frozen route, binding/webhook, outbox, context, claim/receipt & C recipient mismatches", () => {
    it("rejects wirePayload deliveryId, tenantId, navigation.ride_ref, and recipient.partner_user_ref mutations", () => {
      const mutDelivId = createSyntheticBundle();
      mutDelivId.layerB!.deliveries![0]!.wirePayload.deliveryId = "deliv-other";
      expect(evaluateSyntheticLayerBEvidence(mutDelivId).state).toBe(
        "rejected",
      );

      const mutSnakeDelivId = createSyntheticBundle();
      mutSnakeDelivId.layerB!.deliveries![1]!.wirePayload.delivery_id =
        "deliv-other";
      expect(evaluateSyntheticLayerBEvidence(mutSnakeDelivId).state).toBe(
        "rejected",
      );

      const mutTenant = createSyntheticBundle();
      mutTenant.layerB!.deliveries![0]!.wirePayload.tenantId = "tenant-other";
      expect(evaluateSyntheticLayerBEvidence(mutTenant).state).toBe("rejected");

      const mutNavRide = createSyntheticBundle();
      mutNavRide.layerB!.deliveries![0]!.wirePayload.data.navigation.ride_ref =
        "ride-other";
      expect(evaluateSyntheticLayerBEvidence(mutNavRide).state).toBe(
        "rejected",
      );

      const mutUserRef = createSyntheticBundle();
      mutUserRef.layerB!.deliveries![0]!.wirePayload.data.recipient.partner_user_ref =
        "resident-other";
      expect(evaluateSyntheticLayerBEvidence(mutUserRef).state).toBe(
        "rejected",
      );
    });

    it("rejects deleted delivery IDs across all fields, missing webhookId, mismatched claim/receipt, outbox nextAttemptAt, and C device partnerUserRef", () => {
      // Deleting deliveryId everywhere must not pass via undefined === undefined
      const delDelivIds = createSyntheticBundle();
      const d0 = delDelivIds.layerB!.deliveries![0]!;
      delete (d0 as unknown as Record<string, unknown>).deliveryId;
      delete d0.wirePayload.deliveryId;
      delete (d0.ack as unknown as Record<string, unknown>).delivery_id;
      delete (d0.deliveryContext as unknown as Record<string, unknown>)
        .deliveryId;
      const rDelIds = evaluateSyntheticLayerBEvidence(delDelivIds);
      expect(rDelIds.state).toBe("rejected");
      expect(
        rDelIds.reasons.some(
          (r) => r.code === "delivery_required_field_missing",
        ),
      ).toBe(true);

      // Missing binding.webhookId
      const missingWebhookId = createSyntheticBundle();
      delete (
        missingWebhookId.layerB!.bindingSnapshot as unknown as Record<
          string,
          unknown
        >
      ).webhookId;
      const rMissingWh = evaluateSyntheticLayerBEvidence(missingWebhookId);
      expect(rMissingWh.state).toBe("rejected");
      expect(
        rMissingWh.reasons.some((r) => r.code === "binding_field_missing"),
      ).toBe(true);

      // Simultaneous wrong claim.outboxId and pushDeliveryReceipt.fenceToken
      const badClaimReceipt = createSyntheticBundle();
      badClaimReceipt.layerB!.deliveries![0]!.claim.outboxId = "outbox-wrong";
      badClaimReceipt.layerB!.deliveries![0]!.pushDeliveryReceipt.fenceToken = 999;
      const rClaimRcpt = evaluateSyntheticLayerBEvidence(badClaimReceipt);
      expect(rClaimRcpt.state).toBe("rejected");
      expect(
        rClaimRcpt.reasons.some((r) => r.code === "claim_fence_invalid"),
      ).toBe(true);
      expect(
        rClaimRcpt.reasons.some(
          (r) => r.code === "push_receipt_provider_ref_mismatch",
        ),
      ).toBe(true);

      // Mismatched outbox.nextAttemptAtUtc
      const badNextAttempt = createSyntheticBundle();
      badNextAttempt.layerB!.deliveries![0]!.outbox.nextAttemptAtUtc =
        "2026-12-13T10:01:00.000Z";
      expect(evaluateSyntheticLayerBEvidence(badNextAttempt).state).toBe(
        "rejected",
      );

      // Mismatched Layer C device partnerUserRef vs frozen Layer B route
      const badCUser = createSyntheticBundle();
      badCUser.layerC!.authorization!.devices[0]!.partnerUserRef =
        "opaque-wrong-resident";
      const rCUser = evaluateSyntheticLayerCEvidence(badCUser);
      expect(rCUser.state).toBe("rejected");
      expect(
        rCUser.reasons.some((r) => r.code === "device_recipient_mismatch"),
      ).toBe(true);
    });
  });

  describe("6. Finding 5: Deduplication, retry wire digest integrity, non-delivery overlap & channel enforcement", () => {
    it("rejects verbatim duplicate delivery, mutated retry message with stale hash, overlapping expectedNonDeliveries, and non-partner_webhook channel; allows valid duplicate retry and deduplicates count", () => {
      // Verbatim copy of d pushed into deliveries -> rejected
      const verbatimDup = createSyntheticBundle();
      verbatimDup.layerB!.deliveries!.push(
        structuredClone(verbatimDup.layerB!.deliveries![0]!),
      );
      const rDup = evaluateSyntheticLayerBEvidence(verbatimDup);
      expect(rDup.state).toBe("rejected");
      expect(
        rDup.reasons.some(
          (r) => r.code === "duplicate_delivery_attempt_record",
        ),
      ).toBe(true);

      // Valid duplicate ACK retry (attempt 1 accepted + attempt 2 duplicate, identical wire bytes)
      // acceptedDeliveryCount must equal unique logical deliveries (4), matching receiptIds.length (4)
      const validRetry = createSyntheticBundle();
      const attempt2 = structuredClone(validRetry.layerB!.deliveries![0]!);
      attempt2.outbox.attemptCount = 2;
      attempt2.ack.status = "duplicate";
      attempt2.outbox.deliveredAtUtc = "2026-12-13T10:00:08.000Z";
      attempt2.outbox.nextAttemptAtUtc = "2026-12-13T10:00:08.000Z";
      attempt2.deliveryContext.deliveredAtUtc = "2026-12-13T10:00:08.000Z";
      validRetry.layerB!.deliveries!.push(attempt2);
      const rValidRetry = evaluateSyntheticLayerBEvidence(validRetry);
      expect(rValidRetry.state).toBe("synthetic_valid");
      expect(rValidRetry.summary?.acceptedDeliveryCount).toBe(4);
      expect(rValidRetry.summary?.receiptIds).toHaveLength(4);

      // Retry mutates wirePayload.data.message while keeping declared wirePayloadHash -> rejected
      const mutatedRetryMsg = createSyntheticBundle();
      const badAttempt2 = structuredClone(
        mutatedRetryMsg.layerB!.deliveries![0]!,
      );
      badAttempt2.outbox.attemptCount = 2;
      badAttempt2.ack.status = "duplicate";
      badAttempt2.wirePayload.data.message = "Tampered retry message";
      mutatedRetryMsg.layerB!.deliveries!.push(badAttempt2);
      const rMutMsg = evaluateSyntheticLayerBEvidence(mutatedRetryMsg);
      expect(rMutMsg.state).toBe("rejected");
      expect(
        rMutMsg.reasons.some((r) => r.code === "wire_payload_hash_mismatch"),
      ).toBe(true);
      expect(
        rMutMsg.reasons.some((r) => r.code === "retry_payload_hash_mismatch"),
      ).toBe(true);

      // expectedNonDeliveries overlapping delivery outboxId/orderId -> rejected
      const overlapNonDeliv = createSyntheticBundle();
      overlapNonDeliv.layerB!.expectedNonDeliveries![0]!.outboxId =
        overlapNonDeliv.layerB!.deliveries![0]!.outboxId;
      overlapNonDeliv.layerB!.expectedNonDeliveries![0]!.orderId =
        overlapNonDeliv.layerB!.deliveries![0]!.orderId;
      const rOverlap = evaluateSyntheticLayerBEvidence(overlapNonDeliv);
      expect(rOverlap.state).toBe("rejected");
      expect(
        rOverlap.reasons.some(
          (r) => r.code === "expected_non_delivery_overlaps_delivery",
        ),
      ).toBe(true);

      // d.channel = "first_party_app" -> rejected
      const firstParty = createSyntheticBundle();
      firstParty.layerB!.deliveries![0]!.channel = "first_party_app";
      const rFirstParty = evaluateSyntheticLayerBEvidence(firstParty);
      expect(rFirstParty.state).toBe("rejected");
      expect(
        rFirstParty.reasons.some(
          (r) => r.code === "non_partner_webhook_channel_forbidden",
        ),
      ).toBe(true);
    });
  });

  describe("7. Finding 6: Defensive shape, required numeric/enum checks & no TypeError on missing pieces", () => {
    it("never throws TypeError when nested delivery objects or required fields are deleted, returning rejected with proof=null", () => {
      const nestedFields = [
        "ack",
        "outbox",
        "deliveryContext",
        "claim",
        "pushDeliveryReceipt",
        "route",
        "http",
        "wirePayload",
        "timestamps",
      ] as const;

      for (const field of nestedFields) {
        const b = createSyntheticBundle();
        delete (b.layerB!.deliveries![0] as unknown as Record<string, unknown>)[
          field
        ];
        const res = evaluateSyntheticLivePushBundle(b);
        expect(res.overallState).toBe("rejected");
        expect(res.proof).toBeNull();
      }

      // Deleted numeric/enum required fields must reject (not pass via undefined comparisons)
      const delAckBytes = createSyntheticBundle();
      delete (
        delAckBytes.layerB!.deliveries![0]!.http as unknown as Record<
          string,
          unknown
        >
      ).ackBodyBytes;
      expect(evaluateSyntheticLivePushBundle(delAckBytes).overallState).toBe(
        "rejected",
      );

      const delHandoffTtl = createSyntheticBundle();
      delete (
        delHandoffTtl.layerC!.clickHandoffs![0] as unknown as Record<
          string,
          unknown
        >
      ).handoffTtlSeconds;
      expect(evaluateSyntheticLivePushBundle(delHandoffTtl).overallState).toBe(
        "rejected",
      );

      const delResendCount = createSyntheticBundle();
      delete (
        delResendCount.layerC!.dedupeVerifications![0] as unknown as Record<
          string,
          unknown
        >
      ).resendAttemptCount;
      expect(evaluateSyntheticLivePushBundle(delResendCount).overallState).toBe(
        "rejected",
      );

      const delStatusAndView = createSyntheticBundle();
      delete (
        delStatusAndView.layerC!.clickHandoffs![0] as unknown as Record<
          string,
          unknown
        >
      ).latestOrderStatus;
      delete (
        delStatusAndView.layerC!.clickHandoffs![0] as unknown as Record<
          string,
          unknown
        >
      ).landedView;
      expect(
        evaluateSyntheticLivePushBundle(delStatusAndView).overallState,
      ).toBe("rejected");
    });

    it("returns unverified with proof=null when env has no evidence path or non-existent file, and rejects non-object JSON", () => {
      const resB = loadAndEvaluateLayerFromEnv("B", {});
      expect(resB.state).toBe("unverified");
      expect(resB.passed).toBe(false);
      expect(resB.proof).toBeNull();
      expect(resB.missingRequirements).toEqual([
        "authorized_partner_test_endpoint",
        "partner_endpoint_receipt_and_durable_outbox_evidence",
        "live_candidate_sha",
      ]);

      const resC = loadAndEvaluateLayerFromEnv("C", {
        DRTS_LIVE_PUSH_EVIDENCE_PATH: "/nonexistent/path/live-push.json",
      });
      expect(resC.state).toBe("unverified");
      expect(resC.passed).toBe(false);
      expect(resC.proof).toBeNull();
      expect(resC.missingRequirements).toEqual([
        "authorized_test_device",
        "device_delivery_evidence",
        "native_notification_click_fresh_handoff_evidence",
        "live_candidate_sha",
      ]);

      const tempDir = mkdtempSync(path.join(tmpdir(), "sr-live-push-f6-"));
      try {
        const arrJson = path.join(tempDir, "array.json");
        writeFileSync(arrJson, "[]", "utf8");
        const arrRes = loadAndEvaluateLayerFromEnv("B", {
          DRTS_LIVE_PUSH_EVIDENCE_PATH: arrJson,
          DRTS_LIVE_PUSH_CANDIDATE_SHA: CANDIDATE_SHA,
        });
        expect(arrRes.state).toBe("rejected");
        expect(arrRes.proof).toBeNull();
        expect(arrRes.reasons[0]?.code).toBe("invalid_evidence_json");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("8. Finding 7: Per-platform C-1..C-3 coverage and required C-4 contrast cases", () => {
    it("rejects missing background/cold_start on a single platform in dual-platform pilot, and rejects missing expiredWebViewSessionWithAuthenticatedPartner or unauthenticatedPartner", () => {
      const missingIosColdStartClick = createSyntheticBundle();
      missingIosColdStartClick.layerC!.clickHandoffs =
        missingIosColdStartClick.layerC!.clickHandoffs!.filter(
          (h) =>
            !(
              h.deviceCode === "DEV-SYNTH-IOS-01" && h.appState === "cold_start"
            ),
        );
      const r1 = evaluateSyntheticLayerCEvidence(missingIosColdStartClick);
      expect(r1.state).toBe("rejected");
      expect(
        r1.reasons.some((r) => r.code === "missing_cold_start_click_handoff"),
      ).toBe(true);

      const missingExpiredWebView = createSyntheticBundle();
      delete missingExpiredWebView.layerC!.negativeSecurity!
        .expiredWebViewSessionWithAuthenticatedPartner;
      const r2 = evaluateSyntheticLayerCEvidence(missingExpiredWebView);
      expect(r2.state).toBe("rejected");
      expect(
        r2.reasons.some(
          (r) => r.code === "expired_webview_session_handoff_failed",
        ),
      ).toBe(true);

      const missingUnauth = createSyntheticBundle();
      delete missingUnauth.layerC!.negativeSecurity!.unauthenticatedPartner;
      const r3 = evaluateSyntheticLayerCEvidence(missingUnauth);
      expect(r3.state).toBe("rejected");
      expect(
        r3.reasons.some((r) => r.code === "negative_security_case_failed"),
      ).toBe(true);
    });
  });

  describe("9. Finding 8: De-identification & zero echo of prohibited handoff artifacts / loginable URLs", () => {
    it("rejects destinationUrl with ?artifact=... and artifact fields without echoing raw values in diagnostics", () => {
      const withDestinationUrl = createSyntheticBundle();
      (
        withDestinationUrl.layerC!.clickHandoffs![0] as unknown as Record<
          string,
          unknown
        >
      ).destinationUrl =
        "https://refer.smarttransport.tw/api/referral/notification-navigation?artifact=nonsecret-dummy&entrySlug=entry-synth-alpha";

      const r1 = evaluateSyntheticLayerCEvidence(withDestinationUrl);
      expect(r1.state).toBe("rejected");
      expect(r1.proof).toBeNull();
      expect(
        r1.reasons.some((r) => r.code === "prohibited_pii_or_secret_detected"),
      ).toBe(true);
      expect(JSON.stringify(r1)).not.toContain("nonsecret-dummy");
      expect(JSON.stringify(r1)).not.toContain("refer.smarttransport.tw");

      const withArtifactField = createSyntheticBundle();
      (
        withArtifactField.layerC!.clickHandoffs![0] as unknown as Record<
          string,
          unknown
        >
      ).artifact = "nonsecret-dummy-artifact-val";
      const r2 = evaluateSyntheticLayerCEvidence(withArtifactField);
      expect(r2.state).toBe("rejected");
      expect(r2.proof).toBeNull();
      expect(
        r2.reasons.some((r) => r.code === "prohibited_pii_or_secret_detected"),
      ).toBe(true);
      expect(JSON.stringify(r2)).not.toContain("nonsecret-dummy-artifact-val");
    });

    it("ensures live-push.spec.ts separates Layer B and Layer C and never uses test.skip", () => {
      const specPath = path.resolve(
        __dirname,
        "../../../e2e/system-remediation/sr-live-push-001/live-push.spec.ts",
      );
      const specSource = readFileSync(specPath, "utf8");
      expect(specSource).toContain("SR-LIVE-PUSH-001 Layer B");
      expect(specSource).toContain("SR-LIVE-PUSH-001 Layer C");
      expect(specSource).not.toMatch(/test\.skip\b/);
    });
  });
});
