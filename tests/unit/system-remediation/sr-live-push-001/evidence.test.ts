import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { harness } from "../sr-partner-notify-transport-20260918/transport-harness";
import {
  computePartnerEndpointFingerprint,
  computePartnerNotificationWireBytes,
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
import { PartnerEntryNotificationBindingRepository } from "../../../../apps/api/src/modules/tenant-partner/partner-entry-notification-binding.repository";
import { PartnerNotificationNavigationRepository } from "../../../../apps/api/src/modules/tenant-partner/partner-notification-navigation.repository";
import { TenantPartnerController } from "../../../../apps/api/src/modules/tenant-partner/tenant-partner.controller";
import { WebhookDispatchService } from "../../../../apps/api/src/modules/tenant-partner/webhook-dispatch.service";
import { notificationExpiresAt } from "../../../../apps/api/src/modules/multi-taxi/partner-notification.transport";
import { PassengerPushPersistenceUnknownError } from "../../../../apps/api/src/modules/multi-taxi/multi-taxi.service";
import type { OwnedOrderStatus } from "@drts/contracts";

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

function frozenPolicy() {
  return {
    maxAttempts: 5,
    initialBackoffSeconds: 10,
    backoffMultiplier: 2,
    maxBackoffSeconds: 300,
    retryableStatusCodes: [408, 429, 500, 502, 503, 504],
  };
}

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
          resendSource: "partner_resend",
          partnerResendDispatches: [
            {
              resendIndex: 1,
              dispatchedAtUtc: "2026-12-13T10:00:05.000Z",
              providerDispatchRef: "partner-push-disp-ios-001-a",
            },
            {
              resendIndex: 2,
              dispatchedAtUtc: "2026-12-13T10:00:07.000Z",
              providerDispatchRef: "partner-push-disp-ios-001-b",
            },
          ],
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

        // A live-shaped payload that still carries synthetic IDs (entry-synth-alpha, outbox-synth-001, etc.)
        // MUST be rejected by loadAndEvaluateLayerFromEnv even when expectedCandidateSha matches (and without layerC)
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
        cleanLiveShape.layerB!.bindingSnapshot!.activationTransition!.validatedEndpointFingerprint =
          realFp;
        cleanLiveShape.layerB!.deliveries!.forEach((d, idx) => {
          d.deliveryContext.endpointFingerprint = realFp;
          const rcpt = `rcpt-live-00${idx + 1}`;
          d.ack.receipt_id = rcpt;
          d.outbox.partnerNotification.receiptId = rcpt;
          d.deliveryContext.receiptId = rcpt;
          d.pushDeliveryReceipt.providerMessageRef = rcpt;
          if (d.attempts) {
            d.attempts[d.attempts.length - 1]!.receiptId = rcpt;
          }
        });
        const cleanSynthFile = path.join(tempDir, "clean-with-synth-ids.json");
        writeFileSync(cleanSynthFile, JSON.stringify(cleanLiveShape), "utf8");

        const sameShaReject = loadAndEvaluateLayerFromEnv("B", {
          DRTS_LIVE_PUSH_EVIDENCE_PATH: cleanSynthFile,
          DRTS_LIVE_PUSH_CANDIDATE_SHA: CANDIDATE_SHA,
        });
        expect(sameShaReject.state).toBe("rejected");
        expect(sameShaReject.passed).toBe(false);
        expect(sameShaReject.proof).toBeNull();
        expect(
          sameShaReject.reasons.some(
            (r) => r.code === "synthetic_evidence_not_live",
          ),
        ).toBe(true);
        expect(
          sameShaReject.reasons.every(
            (r) =>
              r.code === "synthetic_evidence_not_live" ||
              r.code === "synthetic_receipt_id_forbidden",
          ),
        ).toBe(true);

        const withoutLayerC = structuredClone(cleanLiveShape);
        delete withoutLayerC.layerC;
        const directNoLayerC = evaluateLayerBEvidence(withoutLayerC, {
          expectedCandidateSha: CANDIDATE_SHA,
        });
        expect(directNoLayerC.state).toBe("rejected");
        expect(directNoLayerC.passed).toBe(false);
        expect(directNoLayerC.proof).toBeNull();
        expect(
          directNoLayerC.reasons.some(
            (r) => r.code === "synthetic_evidence_not_live",
          ),
        ).toBe(true);
        expect(
          directNoLayerC.reasons.every(
            (r) =>
              r.code === "synthetic_evidence_not_live" ||
              r.code === "synthetic_receipt_id_forbidden",
          ),
        ).toBe(true);

        // Truly non-synthetic live-shaped payload (all synthetic tokens replaced) without expectedCandidateSha
        // must remain unverified (and wrong expectedCandidateSha must reject)
        const nonSynthPayload = JSON.parse(
          JSON.stringify(cleanLiveShape)
            .replace(/entry-synth-alpha/g, "entry-partner-alpha")
            .replace(
              /outbox-synth-no-channel-001/g,
              "outbox-live-no-channel-001",
            )
            .replace(/outbox-synth-/g, "outbox-live-")
            .replace(/deliv-synth-/g, "deliv-live-")
            .replace(/order-synth-phone-/g, "order-live-phone-")
            .replace(/order-synth-/g, "order-live-")
            .replace(/ride-ref-synth-/g, "ride-ref-live-")
            .replace(/tenant-synth-/g, "tenant-live-")
            .replace(/partner-synth-/g, "partner-live-")
            .replace(/opaque-resident-synth-/g, "opaque-resident-live-")
            .replace(/binding-synth-/g, "binding-live-")
            .replace(/webhook-synth-/g, "webhook-live-")
            .replace(/PARTNER-SYNTH-/g, "PARTNER-REAL-")
            .replace(/EP-SYNTH-/g, "EP-REAL-")
            .replace(/AUTH-SYNTH-/g, "AUTH-PROD-")
            .replace(/DEV-SYNTH-/g, "DEV-PROD-")
            .replace(/RESIDENT-SYNTH-/g, "RESIDENT-PROD-")
            .replace(/partner-rcpt-synth-/g, "rcpt-live-"),
        ) as LivePushAcceptanceBundle;
        const nonSynthFile = path.join(tempDir, "clean-nonsynth.json");
        writeFileSync(nonSynthFile, JSON.stringify(nonSynthPayload), "utf8");

        const noShaB = loadAndEvaluateLayerFromEnv("B", {
          DRTS_LIVE_PUSH_EVIDENCE_PATH: nonSynthFile,
        });
        expect(noShaB.state).toBe("unverified");
        expect(noShaB.passed).toBe(false);
        expect(noShaB.proof).toBeNull();
        expect(noShaB.missingRequirements).toContain("live_candidate_sha");

        const wrongShaB = loadAndEvaluateLayerFromEnv("B", {
          DRTS_LIVE_PUSH_EVIDENCE_PATH: nonSynthFile,
          DRTS_LIVE_PUSH_CANDIDATE_SHA: OTHER_SHA,
        });
        expect(wrongShaB.state).toBe("rejected");
        expect(wrongShaB.passed).toBe(false);
        expect(wrongShaB.proof).toBeNull();
        expect(
          wrongShaB.reasons.some((r) => r.code === "candidate_sha_mismatch"),
        ).toBe(true);

        // Conflicting SHA env vars rejected
        const conflictSha = loadAndEvaluateLayerFromEnv("B", {
          DRTS_LIVE_PUSH_EVIDENCE_PATH: nonSynthFile,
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

  describe("6. Finding 5 & R2-F4: Unique final writeback, retry attempts[] integrity, non-delivery overlap & channel enforcement", () => {
    it("rejects duplicate delivered outbox rows (even with attemptCount=2/duplicate), missing or mutated retry attempts[], overlapping expectedNonDeliveries, and non-partner_webhook channel; allows valid attempt history", () => {
      // Verbatim copy of d pushed into deliveries -> rejected
      const verbatimDup = createSyntheticBundle();
      verbatimDup.layerB!.deliveries!.push(
        structuredClone(verbatimDup.layerB!.deliveries![0]!),
      );
      const rDup = evaluateSyntheticLayerBEvidence(verbatimDup);
      expect(rDup.state).toBe("rejected");
      expect(
        rDup.reasons.some(
          (r) => r.code === "duplicate_delivered_notification_record",
        ),
      ).toBe(true);

      // Re-delivering an already-delivered row with attemptCount=2 / duplicate ACK / incremented fence must STILL reject
      // (multi-taxi.repository.ts forbids reclaiming delivered rows; retries belong in attempts[])
      const dupDeliveredRow = createSyntheticBundle();
      const bogusSecondDelivered = structuredClone(
        dupDeliveredRow.layerB!.deliveries![0]!,
      );
      bogusSecondDelivered.outbox.attemptCount = 2;
      bogusSecondDelivered.ack.status = "duplicate";
      bogusSecondDelivered.claim.fenceToken = 12;
      bogusSecondDelivered.pushDeliveryReceipt.fenceToken = 12;
      bogusSecondDelivered.pushDeliveryReceipt.localReceiptRowId =
        "00000000-0000-4000-8000-000000000999";
      bogusSecondDelivered.outbox.deliveredAtUtc = "2026-12-13T10:00:08.000Z";
      bogusSecondDelivered.outbox.nextAttemptAtUtc = "2026-12-13T10:00:08.000Z";
      bogusSecondDelivered.deliveryContext.deliveredAtUtc =
        "2026-12-13T10:00:08.000Z";
      dupDeliveredRow.layerB!.deliveries!.push(bogusSecondDelivered);
      const rDupDelivered = evaluateSyntheticLayerBEvidence(dupDeliveredRow);
      expect(rDupDelivered.state).toBe("rejected");
      expect(
        rDupDelivered.reasons.some(
          (r) => r.code === "duplicate_delivered_notification_record",
        ),
      ).toBe(true);

      // Baseline delivery2 has valid attempt 1 timeout + attempt 2 duplicate ACK with identical wire bytes and monotonic fence (7 -> 8)
      const validRetry = createSyntheticBundle();
      const rValidRetry = evaluateSyntheticLayerBEvidence(validRetry);
      expect(rValidRetry.state).toBe("synthetic_valid");
      expect(rValidRetry.summary?.acceptedDeliveryCount).toBe(4);
      expect(rValidRetry.summary?.receiptIds).toHaveLength(4);

      // Multi-attempt delivery without attempts[] evidence -> rejected
      const missingAttempts = createSyntheticBundle();
      delete missingAttempts.layerB!.deliveries![1]!.attempts;
      const rMissingAttempts = evaluateSyntheticLayerBEvidence(missingAttempts);
      expect(rMissingAttempts.state).toBe("rejected");
      expect(
        rMissingAttempts.reasons.some(
          (r) => r.code === "retry_attempt_evidence_missing",
        ),
      ).toBe(true);

      // Retry mutates wirePayloadBytes on attempt 1 -> rejected
      const mutatedRetryBytes = createSyntheticBundle();
      const tamperedWire = structuredClone(
        mutatedRetryBytes.layerB!.deliveries![1]!.wirePayload,
      );
      tamperedWire.data.message = "司機已抵達，請回行程查看。";
      mutatedRetryBytes.layerB!.deliveries![1]!.attempts![0]!.wirePayloadBytes =
        computePartnerNotificationWireBytes(tamperedWire);
      mutatedRetryBytes.layerB!.deliveries![1]!.attempts![0]!.wirePayloadHash =
        computePartnerNotificationWireHash(tamperedWire);
      const rMutBytes = evaluateSyntheticLayerBEvidence(mutatedRetryBytes);
      expect(rMutBytes.state).toBe("rejected");
      expect(
        rMutBytes.reasons.some((r) => r.code === "retry_payload_hash_mismatch"),
      ).toBe(true);

      // Non-monotonic fenceToken on retry -> rejected
      const flatFence = createSyntheticBundle();
      flatFence.layerB!.deliveries![1]!.attempts![0]!.fenceToken = 8;
      const rFlatFence = evaluateSyntheticLayerBEvidence(flatFence);
      expect(rFlatFence.state).toBe("rejected");
      expect(
        rFlatFence.reasons.some(
          (r) => r.code === "retry_fence_token_not_monotonic",
        ),
      ).toBe(true);

      // Prior attempt cannot already be partner_accepted -> rejected
      const priorAccepted = createSyntheticBundle();
      priorAccepted.layerB!.deliveries![1]!.attempts![0]!.outcome =
        "partner_accepted";
      priorAccepted.layerB!.deliveries![1]!.attempts![0]!.retryDisposition =
        "none";
      priorAccepted.layerB!.deliveries![1]!.attempts![0]!.failureReason = null;
      const rPriorAccepted = evaluateSyntheticLayerBEvidence(priorAccepted);
      expect(rPriorAccepted.state).toBe("rejected");
      expect(
        rPriorAccepted.reasons.some(
          (r) => r.code === "retry_after_accepted_attempt_forbidden",
        ),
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

  describe("10. Codex2 R2 Regressions: Activation transition, C observation reuse, V0099/V0104 uniqueness, expiry/signing, fixed copy & restored Acceptance 3 checks", () => {
    it("R2-F2: accepts real PartnerEntryNotificationBindingRepository put(0) -> setValidated -> setState(ready) 1->1->2 flow and rejects missing/mutated activationTransition", async () => {
      const repo = new PartnerEntryNotificationBindingRepository();
      const putOutcome = await repo.put({
        entrySlug: "entry-synth-alpha",
        tenantId: "tenant-synth-001",
        partnerId: "partner-synth-001",
        webhookId: "webhook-synth-001",
        eventTypes: [
          "assignment_disclosure_ready",
          "assignment_replaced",
          "eta_changed",
          "driver_arrived",
          "receipt_ready",
        ],
        expectedVersion: 0,
        now: "2026-12-13T09:55:00.000Z",
      });
      expect(putOutcome.outcome).toBe("written");
      if (putOutcome.outcome !== "written") throw new Error("unreachable");

      const validatedOutcome = await repo.setValidated({
        entrySlug: "entry-synth-alpha",
        expectedVersion: putOutcome.binding.version,
        validatedEndpointFingerprint: ENDPOINT_FP_SYNTH,
        now: "2026-12-13T09:56:00.000Z",
      });
      expect(validatedOutcome.outcome).toBe("written");
      if (validatedOutcome.outcome !== "written")
        throw new Error("unreachable");

      const enabledOutcome = await repo.setState({
        entrySlug: "entry-synth-alpha",
        expectedVersion: validatedOutcome.binding.version,
        nextState: "ready",
        now: "2026-12-13T09:57:00.000Z",
      });
      expect(enabledOutcome.outcome).toBe("written");
      if (enabledOutcome.outcome !== "written") throw new Error("unreachable");

      expect(putOutcome.binding.version).toBe(1);
      expect(validatedOutcome.binding.version).toBe(1);
      expect(enabledOutcome.binding.version).toBe(2);
      expect(enabledOutcome.binding.state).toBe("ready");
      expect(enabledOutcome.binding.validatedEndpointFingerprint).toBe(
        ENDPOINT_FP_SYNTH,
      );

      // Sync real repository bindingId + version=2 + contractTestBindingVersion=1 + activationTransition
      const realFlow = createSyntheticBundle();
      realFlow.layerB!.bindingSnapshot!.bindingId =
        enabledOutcome.binding.bindingId;
      realFlow.layerB!.bindingSnapshot!.version =
        enabledOutcome.binding.version;
      realFlow.layerB!.bindingSnapshot!.contractTestBindingVersion =
        validatedOutcome.binding.version;
      realFlow.layerB!.bindingSnapshot!.activationTransition = {
        bindingId: enabledOutcome.binding.bindingId,
        fromVersion: validatedOutcome.binding.version,
        toVersion: enabledOutcome.binding.version,
        fromState: "test_pending",
        toState: "ready",
        validatedEndpointFingerprint:
          enabledOutcome.binding.validatedEndpointFingerprint!,
        activatedAtUtc: enabledOutcome.binding.updatedAt,
      };
      realFlow.layerB!.deliveries!.forEach((d) => {
        d.deliveryContext.bindingId = enabledOutcome.binding.bindingId;
        d.deliveryContext.bindingVersion = enabledOutcome.binding.version;
      });
      const okReal = evaluateSyntheticLivePushBundle(realFlow, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(okReal.overallState).toBe("synthetic_valid");
      expect(okReal.proof).toBeNull();

      // Re-tested after enable (contractTestBindingVersion === version) also passes without activationTransition
      const postEnableRetest = createSyntheticBundle();
      postEnableRetest.layerB!.bindingSnapshot!.contractTestBindingVersion =
        postEnableRetest.layerB!.bindingSnapshot!.version;
      delete postEnableRetest.layerB!.bindingSnapshot!.activationTransition;
      expect(evaluateSyntheticLayerBEvidence(postEnableRetest).state).toBe(
        "synthetic_valid",
      );

      // Missing activationTransition when contractTestBindingVersion=1 and version=2 -> rejected
      const missingTransition = createSyntheticBundle();
      delete missingTransition.layerB!.bindingSnapshot!.activationTransition;
      const rMissingTransition =
        evaluateSyntheticLayerBEvidence(missingTransition);
      expect(rMissingTransition.state).toBe("rejected");
      expect(
        rMissingTransition.reasons.some(
          (r) => r.code === "contract_test_version_mismatch",
        ),
      ).toBe(true);

      // Wrong activationTransition bindingId -> rejected
      const wrongTransitionId = createSyntheticBundle();
      wrongTransitionId.layerB!.bindingSnapshot!.activationTransition!.bindingId =
        "binding-other-999";
      const rWrongId = evaluateSyntheticLayerBEvidence(wrongTransitionId);
      expect(rWrongId.state).toBe("rejected");
      expect(
        rWrongId.reasons.some(
          (r) => r.code === "binding_activation_transition_invalid",
        ),
      ).toBe(true);

      // Stale config / version gap (contractTestBindingVersion=1, version=3) -> rejected
      const versionGap = createSyntheticBundle();
      versionGap.layerB!.bindingSnapshot!.version = 3;
      versionGap.layerB!.bindingSnapshot!.activationTransition!.toVersion = 3;
      versionGap.layerB!.deliveries!.forEach((d) => {
        d.deliveryContext.bindingVersion = 3;
      });
      const rGap = evaluateSyntheticLayerBEvidence(versionGap);
      expect(rGap.state).toBe("rejected");
      expect(
        rGap.reasons.some((r) => r.code === "contract_test_version_mismatch"),
      ).toBe(true);
    });

    it("R2-F3: rejects reusing one device observation across appState and duplicate authorized deviceCode", () => {
      const reusedObs = createSyntheticBundle();
      reusedObs.layerC!.deviceDeliveries![1] = {
        ...reusedObs.layerC!.deviceDeliveries![0]!,
        appState: "cold_start",
      };
      reusedObs.layerC!.clickHandoffs![1] = {
        ...reusedObs.layerC!.clickHandoffs![0]!,
        appState: "cold_start",
      };
      const rObs = evaluateSyntheticLivePushBundle(reusedObs, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rObs.overallState).toBe("rejected");
      expect(rObs.proof).toBeNull();
      expect(
        rObs.layerC.reasons.some(
          (r) => r.code === "duplicate_device_observation_ref",
        ),
      ).toBe(true);
      expect(
        rObs.layerC.reasons.some(
          (r) => r.code === "duplicate_device_delivery_observation",
        ),
      ).toBe(true);
      expect(
        rObs.layerC.reasons.some(
          (r) => r.code === "duplicate_click_handoff_observation",
        ),
      ).toBe(true);

      const dupDevices = createSyntheticBundle();
      dupDevices.layerC!.authorization!.devices.unshift({
        ...dupDevices.layerC!.authorization!.devices[0]!,
        partnerUserRef:
          dupDevices.layerC!.authorization!.devices[1]!.partnerUserRef,
      });
      const rDupDev = evaluateSyntheticLivePushBundle(dupDevices, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rDupDev.overallState).toBe("rejected");
      expect(rDupDev.proof).toBeNull();
      expect(
        rDupDev.layerC.reasons.some(
          (r) => r.code === "duplicate_authorized_device_code",
        ),
      ).toBe(true);
    });

    it("R2-F4: rejects duplicate V0099 localReceiptRowId and duplicate V0104 ride_ref across orders", () => {
      const dupPk = createSyntheticBundle();
      dupPk.layerB!.deliveries![1]!.pushDeliveryReceipt.localReceiptRowId =
        dupPk.layerB!.deliveries![0]!.pushDeliveryReceipt.localReceiptRowId;
      const rPk = evaluateSyntheticLivePushBundle(dupPk, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rPk.overallState).toBe("rejected");
      expect(rPk.proof).toBeNull();
      expect(
        rPk.layerB.reasons.some(
          (r) => r.code === "duplicate_local_receipt_row_id",
        ),
      ).toBe(true);

      const dupRide = createSyntheticBundle();
      const d = dupRide.layerB!.deliveries![0]!;
      const q = dupRide.layerB!.deliveries![1]!;
      q.rideRef = d.rideRef;
      q.route.rideRef = d.rideRef;
      q.wirePayload.data.ride_ref = d.rideRef;
      q.wirePayload.data.navigation.ride_ref = d.rideRef;
      const newBytes = computePartnerNotificationWireBytes(q.wirePayload);
      const newHash = computePartnerNotificationWireHash(q.wirePayload);
      q.wirePayloadHash = newHash;
      q.deliveryContext.wirePayloadHash = newHash;
      q.attempts!.forEach((a) => {
        a.wirePayloadBytes = newBytes;
        a.wirePayloadHash = newHash;
      });
      dupRide.layerC!.deviceDeliveries!.forEach((dd) => {
        if (dd.notificationId === q.notificationId) dd.rideRef = d.rideRef;
      });
      dupRide.layerC!.clickHandoffs!.forEach((ch) => {
        if (ch.notificationId === q.notificationId) ch.rideRef = d.rideRef;
      });
      const rRide = evaluateSyntheticLivePushBundle(dupRide, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rRide.overallState).toBe("rejected");
      expect(rRide.proof).toBeNull();
      expect(
        rRide.layerB.reasons.some(
          (r) => r.code === "duplicate_ride_ref_across_orders",
        ),
      ).toBe(true);
    });

    it("R2-F5: rejects expiry <= attempt time (including equal-to-expiry) and mismatched hmacSecretVersion / http.secretVersion", () => {
      // Expiry equal to queuedAtUtc -> rejected
      const expAtQueue = createSyntheticBundle();
      const d0 = expAtQueue.layerB!.deliveries![0]!;
      d0.wirePayload.data.expires_at = d0.timestamps.queuedAtUtc;
      d0.deliveryContext.expiresAtUtc = d0.timestamps.queuedAtUtc;
      d0.outbox.partnerNotification.expiresAtUtc = d0.timestamps.queuedAtUtc;
      d0.wirePayloadHash = computePartnerNotificationWireHash(d0.wirePayload);
      d0.deliveryContext.wirePayloadHash = d0.wirePayloadHash;
      const rExpQ = evaluateSyntheticLivePushBundle(expAtQueue, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rExpQ.overallState).toBe("rejected");
      expect(
        rExpQ.layerB.reasons.some(
          (r) => r.code === "notification_expired_before_attempt",
        ),
      ).toBe(true);

      // Expiry strictly equal to firstAttemptAtUtc -> rejected
      const expEqualAttempt = createSyntheticBundle();
      const dEq = expEqualAttempt.layerB!.deliveries![0]!;
      dEq.wirePayload.data.expires_at = dEq.timestamps.firstAttemptAtUtc;
      dEq.deliveryContext.expiresAtUtc = dEq.timestamps.firstAttemptAtUtc;
      dEq.outbox.partnerNotification.expiresAtUtc =
        dEq.timestamps.firstAttemptAtUtc;
      dEq.wirePayloadHash = computePartnerNotificationWireHash(dEq.wirePayload);
      dEq.deliveryContext.wirePayloadHash = dEq.wirePayloadHash;
      const rExpEq = evaluateSyntheticLivePushBundle(expEqualAttempt, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rExpEq.overallState).toBe("rejected");
      expect(
        rExpEq.layerB.reasons.some(
          (r) => r.code === "notification_expired_before_attempt",
        ),
      ).toBe(true);

      // Expiry equal to retry attempt 2 timestamp -> rejected
      const expEqualRetry = createSyntheticBundle();
      const qRetry = expEqualRetry.layerB!.deliveries![1]!;
      const retryTs = qRetry.attempts![1]!.attemptedAtUtc;
      qRetry.wirePayload.data.expires_at = retryTs;
      qRetry.deliveryContext.expiresAtUtc = retryTs;
      qRetry.outbox.partnerNotification.expiresAtUtc = retryTs;
      const retryWireBytes = computePartnerNotificationWireBytes(
        qRetry.wirePayload,
      );
      const retryWireHash = computePartnerNotificationWireHash(
        qRetry.wirePayload,
      );
      qRetry.wirePayloadHash = retryWireHash;
      qRetry.deliveryContext.wirePayloadHash = retryWireHash;
      qRetry.attempts!.forEach((a) => {
        a.wirePayloadBytes = retryWireBytes;
        a.wirePayloadHash = retryWireHash;
      });
      const rExpRetry = evaluateSyntheticLivePushBundle(expEqualRetry, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rExpRetry.overallState).toBe("rejected");
      expect(
        rExpRetry.layerB.reasons.some(
          (r) => r.code === "notification_expired_before_attempt",
        ),
      ).toBe(true);

      // hmacSecretVersion = "v999" while secretVersion = 2 -> rejected
      const badHmacVer = createSyntheticBundle();
      badHmacVer.layerB!.bindingSnapshot!.hmacSecretVersion = "v999";
      const rHmac = evaluateSyntheticLivePushBundle(badHmacVer, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rHmac.overallState).toBe("rejected");
      expect(
        rHmac.layerB.reasons.some(
          (r) => r.code === "hmac_secret_version_mismatch",
        ),
      ).toBe(true);

      // delivery http.secretVersion = 999 while bindingSnapshot.secretVersion = 2 -> rejected
      const badHttpSecret = createSyntheticBundle();
      badHttpSecret.layerB!.deliveries![0]!.http.secretVersion = 999;
      const rHttpSecret = evaluateSyntheticLivePushBundle(badHttpSecret, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rHttpSecret.overallState).toBe("rejected");
      expect(
        rHttpSecret.layerB.reasons.some(
          (r) => r.code === "hmac_secret_version_mismatch",
        ),
      ).toBe(true);
    });

    it("R2-F6: rejects free-text wirePayload.data.message even with recomputed hashes and never echoes rejected text", () => {
      const freeText = createSyntheticBundle();
      const d = freeText.layerB!.deliveries![0]!;
      const piiLikeText = "測試住戶甲，測試大樓房號 000";
      d.wirePayload.data.message = piiLikeText;
      d.wirePayloadHash = computePartnerNotificationWireHash(d.wirePayload);
      d.deliveryContext.wirePayloadHash = d.wirePayloadHash;
      const res = evaluateSyntheticLivePushBundle(freeText, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(res.overallState).toBe("rejected");
      expect(res.proof).toBeNull();
      expect(
        res.layerB.reasons.some(
          (r) => r.code === "wire_payload_message_not_fixed_copy",
        ),
      ).toBe(true);
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain("測試住戶甲");
      expect(serialized).not.toContain("測試大樓");
      expect(serialized).not.toContain("房號 000");

      // Cross-event copy mismatch (assignment_disclosure_ready using driver_arrived fixed copy) -> rejected
      const crossEvent = createSyntheticBundle();
      const dc = crossEvent.layerB!.deliveries![0]!;
      dc.wirePayload.data.message = "司機已抵達，請回行程查看。";
      dc.wirePayloadHash = computePartnerNotificationWireHash(dc.wirePayload);
      dc.deliveryContext.wirePayloadHash = dc.wirePayloadHash;
      const resCross = evaluateSyntheticLayerBEvidence(crossEvent);
      expect(resCross.state).toBe("rejected");
      expect(
        resCross.reasons.some(
          (r) => r.code === "wire_payload_message_not_fixed_copy",
        ),
      ).toBe(true);
    });

    it("R2-F7: restores direct Acceptance 3 synthetic regressions for SHAs, ACK identity/schema 2.0, shared receipt_id, V0099 UUID substitution, C correlation, non-delivery flags, and unverified controls", () => {
      // Wrong expectedCandidateSha / deployedSha / per-record SHAs
      const wrongExpectedSha = evaluateSyntheticLivePushBundle(
        createSyntheticBundle(),
        { expectedCandidateSha: OTHER_SHA },
      );
      expect(wrongExpectedSha.overallState).toBe("rejected");
      expect(
        wrongExpectedSha.layerB.reasons.some(
          (r) => r.code === "candidate_sha_mismatch",
        ),
      ).toBe(true);

      const wrongDeployed = createSyntheticBundle();
      wrongDeployed.deployedSha = OTHER_SHA;
      expect(
        evaluateSyntheticLivePushBundle(wrongDeployed).layerB.reasons.some(
          (r) => r.code === "candidate_deployed_sha_mismatch",
        ),
      ).toBe(true);

      const wrongRecordShaB = createSyntheticBundle();
      wrongRecordShaB.layerB!.deliveries![0]!.candidateSha = OTHER_SHA;
      expect(
        evaluateSyntheticLayerBEvidence(wrongRecordShaB).reasons.some(
          (r) => r.code === "record_sha_mismatch",
        ),
      ).toBe(true);

      const wrongRecordShaC = createSyntheticBundle();
      wrongRecordShaC.layerC!.deviceDeliveries![0]!.candidateSha = OTHER_SHA;
      expect(
        evaluateSyntheticLayerCEvidence(wrongRecordShaC).reasons.some(
          (r) => r.code === "record_sha_mismatch",
        ),
      ).toBe(true);

      const wrongClickShaC = createSyntheticBundle();
      wrongClickShaC.layerC!.clickHandoffs![0]!.candidateSha = OTHER_SHA;
      expect(
        evaluateSyntheticLayerCEvidence(wrongClickShaC).reasons.some(
          (r) => r.code === "record_sha_mismatch",
        ),
      ).toBe(true);

      // ACK identity mismatches & schema_version="2.0"
      const badAckNotif = createSyntheticBundle();
      badAckNotif.layerB!.deliveries![0]!.ack.notification_id = "outbox-other";
      expect(
        evaluateSyntheticLayerBEvidence(badAckNotif).reasons.some(
          (r) => r.code === "ack_identity_mismatch",
        ),
      ).toBe(true);

      const badAckDeliv = createSyntheticBundle();
      badAckDeliv.layerB!.deliveries![0]!.ack.delivery_id = "deliv-other";
      expect(
        evaluateSyntheticLayerBEvidence(badAckDeliv).reasons.some(
          (r) => r.code === "ack_identity_mismatch",
        ),
      ).toBe(true);

      const badAckSlug = createSyntheticBundle();
      badAckSlug.layerB!.deliveries![0]!.ack.partner_entry_slug = "entry-other";
      expect(
        evaluateSyntheticLayerBEvidence(badAckSlug).reasons.some(
          (r) => r.code === "ack_identity_mismatch",
        ),
      ).toBe(true);

      const badAckSchema2 = createSyntheticBundle();
      badAckSchema2.layerB!.deliveries![0]!.ack.schema_version = "2.0";
      expect(
        evaluateSyntheticLayerBEvidence(badAckSchema2).reasons.some(
          (r) => r.code === "ack_schema_version_invalid",
        ),
      ).toBe(true);

      // Shared partner receipt_id across distinct notifications
      const sharedPartnerReceipt = createSyntheticBundle();
      const firstRcpt =
        sharedPartnerReceipt.layerB!.deliveries![0]!.ack.receipt_id;
      const qShared = sharedPartnerReceipt.layerB!.deliveries![1]!;
      qShared.ack.receipt_id = firstRcpt;
      qShared.outbox.partnerNotification.receiptId = firstRcpt;
      qShared.deliveryContext.receiptId = firstRcpt;
      qShared.pushDeliveryReceipt.providerMessageRef = firstRcpt;
      qShared.attempts![1]!.receiptId = firstRcpt;
      expect(
        evaluateSyntheticLayerBEvidence(sharedPartnerReceipt).reasons.some(
          (r) => r.code === "duplicate_receipt_id_reused",
        ),
      ).toBe(true);

      // V0099 local UUID substituted into providerMessageRef
      const uuidSub = createSyntheticBundle();
      const dUuid = uuidSub.layerB!.deliveries![0]!;
      dUuid.pushDeliveryReceipt.providerMessageRef =
        dUuid.pushDeliveryReceipt.localReceiptRowId;
      expect(
        evaluateSyntheticLayerBEvidence(uuidSub).reasons.some(
          (r) => r.code === "push_receipt_provider_ref_mismatch",
        ),
      ).toBe(true);

      // Layer C deviceDeliveries & clickHandoffs receipt mismatch
      const cDeviceMismatch = createSyntheticBundle();
      cDeviceMismatch.layerC!.deviceDeliveries![0]!.receiptId = "rcpt-other";
      expect(
        evaluateSyntheticLayerCEvidence(cDeviceMismatch).reasons.some(
          (r) => r.code === "device_delivery_uncorrelated_to_layer_b",
        ),
      ).toBe(true);

      const cClickMismatch = createSyntheticBundle();
      cClickMismatch.layerC!.clickHandoffs![0]!.receiptId = "rcpt-other";
      expect(
        evaluateSyntheticLayerCEvidence(cClickMismatch).reasons.some(
          (r) => r.code === "click_handoff_uncorrelated_to_device_delivery",
        ),
      ).toBe(true);

      // expectedNonDeliveries countedAsSuccess=true & fallbackUsed=true
      const nonDelivSuccess = createSyntheticBundle();
      nonDelivSuccess.layerB!.expectedNonDeliveries![0]!.countedAsSuccess = true;
      expect(
        evaluateSyntheticLayerBEvidence(nonDelivSuccess).reasons.some(
          (r) => r.code === "expected_non_delivery_misclassified",
        ),
      ).toBe(true);

      const nonDelivFallback = createSyntheticBundle();
      nonDelivFallback.layerB!.expectedNonDeliveries![0]!.fallbackUsed = true;
      expect(
        evaluateSyntheticLayerBEvidence(nonDelivFallback).reasons.some(
          (r) => r.code === "forbidden_fallback_used",
        ),
      ).toBe(true);

      // Duplicate eventSequence on same orderId across distinct outbox rows
      const dupSeq = createSyntheticBundle();
      const qSeq = dupSeq.layerB!.deliveries![1]!;
      qSeq.orderId = dupSeq.layerB!.deliveries![0]!.orderId;
      qSeq.route.orderId = qSeq.orderId;
      qSeq.route.rideRef = dupSeq.layerB!.deliveries![0]!.rideRef;
      qSeq.rideRef = dupSeq.layerB!.deliveries![0]!.rideRef;
      qSeq.wirePayload.data.ride_ref = qSeq.rideRef;
      qSeq.wirePayload.data.navigation.ride_ref = qSeq.rideRef;
      qSeq.deliveryContext.orderId = qSeq.orderId;
      expect(
        evaluateSyntheticLayerBEvidence(dupSeq).reasons.some(
          (r) => r.code === "duplicate_event_sequence",
        ),
      ).toBe(true);

      // Non-ready binding, non-HTTPS, private IP, redirect, oversized ACK, duplicate on attempt 1, double render, C-4 wrong status
      const nonReady = createSyntheticBundle();
      nonReady.layerB!.bindingSnapshot!.state = "test_pending";
      expect(
        evaluateSyntheticLayerBEvidence(nonReady).reasons.some(
          (r) => r.code === "binding_not_ready",
        ),
      ).toBe(true);

      const httpUrl = createSyntheticBundle();
      httpUrl.layerB!.authorization!.endpointUrl =
        "http://hooks.acme-partner.tw/push";
      expect(
        evaluateSyntheticLayerBEvidence(httpUrl).reasons.some(
          (r) => r.code === "endpoint_url_disallowed",
        ),
      ).toBe(true);

      const privateDns = createSyntheticBundle();
      privateDns.layerB!.deliveries![0]!.http.dnsResolvedPrivateIp = true;
      expect(
        evaluateSyntheticLayerBEvidence(privateDns).reasons.some(
          (r) => r.code === "transport_security_violation",
        ),
      ).toBe(true);

      const redirect = createSyntheticBundle();
      redirect.layerB!.deliveries![0]!.http.redirectFollowed = true;
      expect(
        evaluateSyntheticLayerBEvidence(redirect).reasons.some(
          (r) => r.code === "transport_security_violation",
        ),
      ).toBe(true);

      const oversizedAck = createSyntheticBundle();
      oversizedAck.layerB!.deliveries![0]!.http.ackBodyBytes = 4097;
      expect(
        evaluateSyntheticLayerBEvidence(oversizedAck).reasons.some(
          (r) => r.code === "ack_body_size_invalid",
        ),
      ).toBe(true);

      const dupAttempt1 = createSyntheticBundle();
      dupAttempt1.layerB!.deliveries![0]!.ack.status = "duplicate";
      expect(
        evaluateSyntheticLayerBEvidence(dupAttempt1).reasons.some(
          (r) => r.code === "unexpected_duplicate_on_first_attempt",
        ),
      ).toBe(true);

      const doubleRender = createSyntheticBundle();
      doubleRender.layerC!.dedupeVerifications![0]!.renderedCountOnDevice = 2;
      expect(
        evaluateSyntheticLayerCEvidence(doubleRender).reasons.some(
          (r) => r.code === "duplicate_notification_rendered_on_device",
        ),
      ).toBe(true);

      const badLogout = createSyntheticBundle();
      badLogout.layerC!.negativeSecurity!.logoutRevoked!.httpStatus = 200;
      expect(
        evaluateSyntheticLayerCEvidence(badLogout).reasons.some(
          (r) => r.code === "negative_security_case_failed",
        ),
      ).toBe(true);

      // Missing/placeholder approvalRef & empty deliveries preserve unverified + proof=null
      const placeholderAuth = createSyntheticBundle();
      placeholderAuth.layerB!.authorization!.approvalRef = "TBD";
      const rPlaceholder = evaluateSyntheticLayerBEvidence(placeholderAuth);
      expect(rPlaceholder.state).toBe("unverified");
      expect(rPlaceholder.proof).toBeNull();
      expect(rPlaceholder.missingRequirements).toContain(
        "authorized_partner_test_endpoint",
      );

      const emptyDeliveries = createSyntheticBundle();
      emptyDeliveries.layerB!.deliveries = [];
      const rEmptyDeliv = evaluateSyntheticLayerBEvidence(emptyDeliveries);
      expect(rEmptyDeliv.state).toBe("unverified");
      expect(rEmptyDeliv.proof).toBeNull();
      expect(rEmptyDeliv.missingRequirements).toContain(
        "partner_endpoint_receipt_and_durable_outbox_evidence",
      );
    });
  });

  describe("11. Codex2 R3 Regressions: B-2 attempt classification/backoff/writeback, B-1 freeze/TTL/sequence, C-1 dedupe, C-2/3 identity/TTL & B independence", () => {
    it("R3-F1: aligns B-2 attempt classification with WebhookDispatchService.dispatchAttempt (204/401/404 rejected, 200 read_aborted & 503 accepted, unknown_db_failure 204+accepted rejected)", async () => {
      // Production WebhookDispatchService probe (mock fetch only)
      const svc204 = new WebhookDispatchService(async () => ({
        ok: false,
        status: 204,
      }));
      const out204 = await svc204.dispatchAttempt({
        deliveryId: "deliv-probe-1",
        tenantId: "tenant-synth-001",
        eventType: "passenger.receipt_ready.v1",
        url: ENDPOINT_URL_SYNTH,
        secretValue: "test-signing-key",
        secretVersion: 1,
        attempt: 1,
        payload: { a: 1 },
        retryPolicy: {
          maxAttempts: 5,
          initialBackoffSeconds: 1,
          backoffMultiplier: 2,
          maxBackoffSeconds: 10,
          retryableStatusCodes: [408, 429, 500, 502, 503, 504],
        },
        partnerAckV1: {
          mode: "partner_ack_v1",
          expected: {
            notificationId: "outbox-probe-1",
            deliveryId: "deliv-probe-1",
            partnerEntrySlug: "entry-synth-alpha",
          },
        },
      });
      expect(out204.status).toBe("delivery_failed");
      expect(out204.partnerAckV1).toEqual({
        kind: "invalid",
        reason: "http_status_not_eligible",
      });

      const svc200Abort = new WebhookDispatchService(async () => ({
        ok: true,
        status: 200,
        text: async () => {
          throw new Error("socket aborted");
        },
      }));
      const out200Abort = await svc200Abort.dispatchAttempt({
        deliveryId: "deliv-probe-2",
        tenantId: "tenant-synth-001",
        eventType: "passenger.receipt_ready.v1",
        url: ENDPOINT_URL_SYNTH,
        secretValue: "test-signing-key",
        secretVersion: 1,
        attempt: 1,
        payload: { a: 1 },
        retryPolicy: {
          maxAttempts: 5,
          initialBackoffSeconds: 1,
          backoffMultiplier: 2,
          maxBackoffSeconds: 10,
          retryableStatusCodes: [408, 429, 500, 502, 503, 504],
        },
        partnerAckV1: {
          mode: "partner_ack_v1",
          expected: {
            notificationId: "outbox-probe-2",
            deliveryId: "deliv-probe-2",
            partnerEntrySlug: "entry-synth-alpha",
          },
        },
      });
      expect(out200Abort.status).toBe("queued");
      expect(out200Abort.partnerAckV1).toEqual({
        kind: "invalid",
        reason: "read_aborted",
      });
      expect(
        Date.parse(out200Abort.nextAttemptAt!) -
          Date.parse(out200Abort.attemptedAt),
      ).toBe(1000);

      const svc503 = new WebhookDispatchService(async () => ({
        ok: false,
        status: 503,
      }));
      const out503 = await svc503.dispatchAttempt({
        deliveryId: "deliv-probe-3",
        tenantId: "tenant-synth-001",
        eventType: "passenger.receipt_ready.v1",
        url: ENDPOINT_URL_SYNTH,
        secretValue: "test-signing-key",
        secretVersion: 1,
        attempt: 1,
        payload: { a: 1 },
        retryPolicy: {
          maxAttempts: 5,
          initialBackoffSeconds: 1,
          backoffMultiplier: 2,
          maxBackoffSeconds: 10,
          retryableStatusCodes: [408, 429, 500, 502, 503, 504],
        },
        partnerAckV1: {
          mode: "partner_ack_v1",
          expected: {
            notificationId: "outbox-probe-3",
            deliveryId: "deliv-probe-3",
            partnerEntrySlug: "entry-synth-alpha",
          },
        },
      });
      expect(out503.status).toBe("queued");
      expect(out503.partnerAckV1).toEqual({
        kind: "invalid",
        reason: "http_status_not_eligible",
      });

      // Non-retryable HTTP statuses (204, 401, 404) marked transient_error + automatic -> rejected
      for (const badStatus of [204, 401, 404]) {
        const bBad = createSyntheticBundle();
        bBad.layerB!.bindingSnapshot!.retryPolicySnapshot.initialBackoffSeconds = 1;
        bBad.layerB!.deliveries![1]!.attempts![0]!.outcome = "transient_error";
        bBad.layerB!.deliveries![1]!.attempts![0]!.httpStatus = badStatus;
        const rBad = evaluateSyntheticLivePushBundle(bBad, {
          expectedCandidateSha: CANDIDATE_SHA,
        });
        expect(rBad.overallState).toBe("rejected");
        expect(rBad.proof).toBeNull();
        expect(
          rBad.layerB.reasons.some(
            (r) => r.code === "retry_attempt_evidence_invalid",
          ),
        ).toBe(true);
      }

      // 200 without read_aborted marked transient_error -> rejected
      const b200NoAbort = createSyntheticBundle();
      b200NoAbort.layerB!.bindingSnapshot!.retryPolicySnapshot.initialBackoffSeconds = 1;
      b200NoAbort.layerB!.deliveries![1]!.attempts![0]!.outcome =
        "transient_error";
      b200NoAbort.layerB!.deliveries![1]!.attempts![0]!.httpStatus = 200;
      const r200NoAbort = evaluateSyntheticLivePushBundle(b200NoAbort, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(r200NoAbort.overallState).toBe("rejected");

      // unknown_db_failure with 204 + accepted -> rejected
      const bUnknown204 = createSyntheticBundle();
      bUnknown204.layerB!.bindingSnapshot!.retryPolicySnapshot.initialBackoffSeconds = 1;
      bUnknown204.layerB!.deliveries![1]!.attempts![0]!.outcome =
        "unknown_db_failure";
      bUnknown204.layerB!.deliveries![1]!.attempts![0]!.httpStatus = 204;
      bUnknown204.layerB!.deliveries![1]!.attempts![0]!.ackStatus = "accepted";
      const rUnknown204 = evaluateSyntheticLivePushBundle(bUnknown204, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rUnknown204.overallState).toBe("rejected");
      expect(
        rUnknown204.layerB.reasons.some(
          (r) => r.code === "retry_attempt_evidence_invalid",
        ),
      ).toBe(true);

      // Valid 200 + read_aborted -> synthetic_valid
      const b200Abort = createSyntheticBundle();
      b200Abort.layerB!.bindingSnapshot!.retryPolicySnapshot.initialBackoffSeconds = 1;
      b200Abort.layerB!.deliveries![1]!.attempts![0]!.outcome =
        "transient_error";
      b200Abort.layerB!.deliveries![1]!.attempts![0]!.httpStatus = 200;
      b200Abort.layerB!.deliveries![1]!.attempts![0]!.reason = "read_aborted";
      expect(
        evaluateSyntheticLivePushBundle(b200Abort, {
          expectedCandidateSha: CANDIDATE_SHA,
        }).overallState,
      ).toBe("synthetic_valid");

      // Valid 503 transient_error -> synthetic_valid
      const b503 = createSyntheticBundle();
      b503.layerB!.bindingSnapshot!.retryPolicySnapshot.initialBackoffSeconds = 1;
      b503.layerB!.deliveries![1]!.attempts![0]!.outcome = "transient_error";
      b503.layerB!.deliveries![1]!.attempts![0]!.httpStatus = 503;
      if (out503.partnerAckV1?.kind === "invalid") {
        b503.layerB!.deliveries![1]!.attempts![0]!.reason =
          out503.partnerAckV1.reason;
      }
      expect(
        evaluateSyntheticLivePushBundle(b503, {
          expectedCandidateSha: CANDIDATE_SHA,
        }).overallState,
      ).toBe("synthetic_valid");
    });

    it("R3-F2: enforces frozen backoff delay, retry nextAttemptAt < expires_at, post-final-ACK outbox/context writeback, and separate lease recovery", () => {
      // Retry before frozen 10s initialBackoffSeconds elapses (10:05:02Z -> 10:05:04Z) -> rejected
      const tooEarlyRetry = createSyntheticBundle();
      tooEarlyRetry.layerB!.deliveries![1]!.attempts![1]!.attemptedAtUtc =
        "2026-12-13T10:05:04.000Z";
      const rEarlyRetry = evaluateSyntheticLivePushBundle(tooEarlyRetry, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rEarlyRetry.overallState).toBe("rejected");
      expect(rEarlyRetry.proof).toBeNull();
      expect(
        rEarlyRetry.layerB.reasons.some(
          (r) => r.code === "retry_backoff_not_elapsed",
        ),
      ).toBe(true);

      // Earliest nextAttemptAt (failure 10:05:03Z + 10s = 10:05:13Z) >= expires_at (10:05:12Z) -> rejected (must be terminal)
      const backoffMeetsExpiry = createSyntheticBundle();
      const qExp = backoffMeetsExpiry.layerB!.deliveries![1]!;
      qExp.wirePayload.data.expires_at = "2026-12-13T10:05:12.000Z";
      qExp.deliveryContext.expiresAtUtc = "2026-12-13T10:05:12.000Z";
      qExp.outbox.partnerNotification.expiresAtUtc = "2026-12-13T10:05:12.000Z";
      const qExpBytes = computePartnerNotificationWireBytes(qExp.wirePayload);
      const qExpHash = computePartnerNotificationWireHash(qExp.wirePayload);
      qExp.wirePayloadHash = qExpHash;
      qExp.deliveryContext.wirePayloadHash = qExpHash;
      qExp.attempts!.forEach((a) => {
        a.wirePayloadBytes = qExpBytes;
        a.wirePayloadHash = qExpHash;
      });
      const rBackoffExp = evaluateSyntheticLivePushBundle(backoffMeetsExpiry, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rBackoffExp.overallState).toBe("rejected");
      expect(
        rBackoffExp.layerB.reasons.some(
          (r) => r.code === "retry_backoff_exceeds_expiry",
        ),
      ).toBe(true);

      // Outbox/context deliveredAtUtc earlier than final attempt / partnerAcceptedAtUtc -> rejected
      const earlyWriteback = createSyntheticBundle();
      const qWb = earlyWriteback.layerB!.deliveries![1]!;
      qWb.outbox.deliveredAtUtc = "2026-12-13T10:05:02.000Z";
      qWb.outbox.nextAttemptAtUtc = "2026-12-13T10:05:02.000Z";
      qWb.deliveryContext.deliveredAtUtc = "2026-12-13T10:05:02.000Z";
      const rWb = evaluateSyntheticLivePushBundle(earlyWriteback, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rWb.overallState).toBe("rejected");
      expect(
        rWb.layerB.reasons.some(
          (r) => r.code === "segmented_latency_timestamps_invalid",
        ),
      ).toBe(true);

      // A post-ACK persistence failure retains the original claim for 120s.
      const { bundle: leaseRecovery } = recoveryCase(true);
      expect(evaluateSyntheticLivePushBundle(leaseRecovery).overallState).toBe(
        "synthetic_valid",
      );
    });

    it("R3-F3: enforces route freeze <= enqueue, binding activation <= dispatch, and notification expires_at <= occurredAt + event TTL (allowing shorter TTL)", () => {
      // Production notificationExpiresAt verification
      const capped = notificationExpiresAt({
        outboxId: "outbox-synth-001",
        orderId: "order-synth-001",
        passengerSubjectRef: "subj-synth-1",
        eventType: "assignment_disclosure_ready",
        assignmentVersion: 1,
        attemptCount: 1,
        createdAt: "2026-12-13T10:00:00.000Z",
        payload: { expiresAt: "2026-12-14T10:00:00.000Z" },
      });
      expect(capped).toBe("2026-12-13T10:10:00.000Z");

      const shortened = notificationExpiresAt({
        outboxId: "outbox-synth-001",
        orderId: "order-synth-001",
        passengerSubjectRef: "subj-synth-1",
        eventType: "assignment_disclosure_ready",
        assignmentVersion: 1,
        attemptCount: 1,
        createdAt: "2026-12-13T10:00:00.000Z",
        payload: { expiresAt: "2026-12-13T10:05:00.000Z" },
      });
      expect(shortened).toBe("2026-12-13T10:05:00.000Z");

      // Binding activated after dispatch -> rejected
      const activatedAfter = createSyntheticBundle();
      activatedAfter.layerB!.bindingSnapshot!.activationTransition!.activatedAtUtc =
        "2026-12-13T10:15:00.000Z";
      const rAct = evaluateSyntheticLivePushBundle(activatedAfter, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rAct.overallState).toBe("rejected");
      expect(
        rAct.layerB.reasons.some(
          (r) => r.code === "binding_activated_after_dispatch",
        ),
      ).toBe(true);

      // Route frozen after event/enqueue -> rejected
      const frozenAfter = createSyntheticBundle();
      frozenAfter.layerB!.deliveries![0]!.route.frozenAtUtc =
        "2026-12-13T10:15:00.000Z";
      const rFrozen = evaluateSyntheticLivePushBundle(frozenAfter, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rFrozen.overallState).toBe("rejected");
      expect(
        rFrozen.layerB.reasons.some(
          (r) => r.code === "order_route_frozen_after_event",
        ),
      ).toBe(true);

      // Next-day expires_at exceeding 10-min event TTL cap -> rejected
      const ttlExceeded = createSyntheticBundle();
      const dTtl = ttlExceeded.layerB!.deliveries![0]!;
      dTtl.wirePayload.data.expires_at = "2026-12-14T10:00:00.000Z";
      dTtl.deliveryContext.expiresAtUtc = "2026-12-14T10:00:00.000Z";
      dTtl.outbox.partnerNotification.expiresAtUtc = "2026-12-14T10:00:00.000Z";
      dTtl.wirePayloadHash = computePartnerNotificationWireHash(
        dTtl.wirePayload,
      );
      dTtl.deliveryContext.wirePayloadHash = dTtl.wirePayloadHash;
      const rTtl = evaluateSyntheticLivePushBundle(ttlExceeded, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rTtl.overallState).toBe("rejected");
      expect(
        rTtl.layerB.reasons.some(
          (r) => r.code === "notification_expiry_exceeds_event_ttl",
        ),
      ).toBe(true);

      // Legitimately shortened expiry (10:05:00Z < 10:10:00Z) -> synthetic_valid
      const shortBundle = createSyntheticBundle();
      const dShort = shortBundle.layerB!.deliveries![0]!;
      dShort.wirePayload.data.expires_at = "2026-12-13T10:05:00.000Z";
      dShort.deliveryContext.expiresAtUtc = "2026-12-13T10:05:00.000Z";
      dShort.outbox.partnerNotification.expiresAtUtc =
        "2026-12-13T10:05:00.000Z";
      dShort.wirePayloadHash = computePartnerNotificationWireHash(
        dShort.wirePayload,
      );
      dShort.deliveryContext.wirePayloadHash = dShort.wirePayloadHash;
      expect(
        evaluateSyntheticLivePushBundle(shortBundle, {
          expectedCandidateSha: CANDIDATE_SHA,
        }).overallState,
      ).toBe("synthetic_valid");
    });

    it("R3-F4: enforces per-order monotonic eventSequence by durable enqueue order while allowing 1->2 in reversed array order", () => {
      const makeSameOrderBundle = (
        seqD: number,
        seqR: number,
        reverse = false,
      ) => {
        const b = createSyntheticBundle();
        delete b.layerC;
        const d = b.layerB!.deliveries![0]!;
        const r = b.layerB!.deliveries![2]!;
        r.route = structuredClone(d.route);
        r.orderId = d.orderId;
        r.deliveryContext.orderId = d.orderId;
        r.rideRef = d.rideRef;
        r.wirePayload.data.ride_ref = d.rideRef;
        r.wirePayload.data.navigation.ride_ref = d.rideRef;

        d.eventSequence = seqD;
        d.deliveryContext.eventSequence = seqD;
        d.wirePayload.data.event_sequence = seqD;
        d.wirePayloadHash = computePartnerNotificationWireHash(d.wirePayload);
        d.deliveryContext.wirePayloadHash = d.wirePayloadHash;

        r.eventSequence = seqR;
        r.deliveryContext.eventSequence = seqR;
        r.wirePayload.data.event_sequence = seqR;
        r.wirePayloadHash = computePartnerNotificationWireHash(r.wirePayload);
        r.deliveryContext.wirePayloadHash = r.wirePayloadHash;

        b.layerB!.deliveries = reverse ? [r, d] : [d, r];
        return b;
      };

      // 10:00 seq=2 -> 10:08 seq=1 (non-monotonic regression) -> rejected
      const regressed = evaluateSyntheticLayerBEvidence(
        makeSameOrderBundle(2, 1),
        { expectedCandidateSha: CANDIDATE_SHA },
      );
      expect(regressed.state).toBe("rejected");
      expect(
        regressed.reasons.some(
          (r) => r.code === "event_sequence_not_monotonic",
        ),
      ).toBe(true);

      // 10:00 seq=1 -> 10:08 seq=1 (duplicate sequence) -> rejected
      const dupSeq = evaluateSyntheticLayerBEvidence(
        makeSameOrderBundle(1, 1),
        { expectedCandidateSha: CANDIDATE_SHA },
      );
      expect(dupSeq.state).toBe("rejected");
      expect(
        dupSeq.reasons.some((r) => r.code === "duplicate_event_sequence"),
      ).toBe(true);

      // 10:00 seq=1 -> 10:08 seq=2 -> synthetic_valid
      expect(
        evaluateSyntheticLayerBEvidence(makeSameOrderBundle(1, 2), {
          expectedCandidateSha: CANDIDATE_SHA,
        }).state,
      ).toBe("synthetic_valid");

      // Reversed array order [r (10:08 seq=2), d (10:00 seq=1)] -> synthetic_valid
      expect(
        evaluateSyntheticLayerBEvidence(makeSameOrderBundle(1, 2, true), {
          expectedCandidateSha: CANDIDATE_SHA,
        }).state,
      ).toBe("synthetic_valid");
    });

    it("R3-F5: correlates C-1 dedupeVerifications to actual Layer B retries or explicit partnerResendDispatches and rejects unverified retries or bogus counts", () => {
      // Rebind dedupeVerifications[0] to d (attemptCount=1, no partnerResendDispatches) and omit q -> rejected
      const rebound = createSyntheticBundle();
      rebound.layerC!.dedupeVerifications![0]!.notificationId =
        rebound.layerB!.deliveries![0]!.notificationId;
      rebound.layerC!.dedupeVerifications![0]!.deviceCode =
        rebound.layerC!.deviceDeliveries![0]!.deviceCode;
      const rRebound = evaluateSyntheticLivePushBundle(rebound, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rRebound.overallState).toBe("rejected");
      expect(
        rRebound.layerC.reasons.some(
          (r) => r.code === "dedupe_resend_evidence_missing",
        ),
      ).toBe(true);
      expect(
        rRebound.layerC.reasons.some(
          (r) => r.code === "missing_retried_delivery_dedupe_verification",
        ),
      ).toBe(true);

      // Bogus resendAttemptCount=900 without 900 attempts -> rejected
      const count900 = createSyntheticBundle();
      count900.layerC!.dedupeVerifications![0]!.resendAttemptCount = 900;
      const r900 = evaluateSyntheticLivePushBundle(count900, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(r900.overallState).toBe("rejected");
      expect(
        r900.layerC.reasons.some(
          (r) => r.code === "dedupe_resend_count_mismatch",
        ),
      ).toBe(true);

      // Valid partner-side independent resend with partnerResendDispatches alongside q's Layer B retry dedupe -> synthetic_valid
      const validPartnerResend = createSyntheticBundle();
      validPartnerResend.layerC!.dedupeVerifications!.push({
        notificationId: "outbox-synth-001",
        deviceCode: "DEV-SYNTH-IOS-01",
        resendAttemptCount: 2,
        renderedCountOnDevice: 1,
        resendSource: "partner_resend",
        partnerResendDispatches: [
          {
            resendIndex: 1,
            dispatchedAtUtc: "2026-12-13T10:00:05.000Z",
            providerDispatchRef: "partner-push-disp-001-a",
          },
          {
            resendIndex: 2,
            dispatchedAtUtc: "2026-12-13T10:00:07.000Z",
            providerDispatchRef: "partner-push-disp-001-b",
          },
        ],
      });
      expect(
        evaluateSyntheticLivePushBundle(validPartnerResend, {
          expectedCandidateSha: CANDIDATE_SHA,
        }).overallState,
      ).toBe("synthetic_valid");
    });

    it("R3-F6: enforces click-time partnerUserRef identity and fixed 120s handoff TTL without echoing raw values", () => {
      // Cross-resident clickHandoff (partnerUserRef = resident B on resident A's notification) -> rejected
      const switchedUser = createSyntheticBundle();
      const wrongUserRef = switchedUser.layerB!.deliveries![1]!.partnerUserRef;
      switchedUser.layerC!.clickHandoffs![0]!.partnerUserRef = wrongUserRef;
      const rSwitch = evaluateSyntheticLivePushBundle(switchedUser, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rSwitch.overallState).toBe("rejected");
      expect(rSwitch.proof).toBeNull();
      expect(
        rSwitch.layerC.reasons.some(
          (r) => r.code === "click_handoff_recipient_mismatch",
        ),
      ).toBe(true);
      expect(JSON.stringify(rSwitch.layerC.reasons)).not.toContain(
        wrongUserRef,
      );

      // Missing partnerUserRef -> rejected
      const missingUser = createSyntheticBundle();
      delete (
        missingUser.layerC!.clickHandoffs![0] as unknown as Record<
          string,
          unknown
        >
      ).partnerUserRef;
      const rMissingUser = evaluateSyntheticLivePushBundle(missingUser, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(rMissingUser.overallState).toBe("rejected");
      expect(
        rMissingUser.layerC.reasons.some(
          (r) => r.code === "click_handoff_recipient_mismatch",
        ),
      ).toBe(true);

      // Non-120s handoffTtlSeconds (1, 119, 121) -> rejected
      for (const badTtl of [1, 119, 121]) {
        const bTtl = createSyntheticBundle();
        bTtl.layerC!.clickHandoffs![0]!.handoffTtlSeconds = badTtl;
        const rTtl = evaluateSyntheticLivePushBundle(bTtl, {
          expectedCandidateSha: CANDIDATE_SHA,
        });
        expect(rTtl.overallState).toBe("rejected");
        expect(
          rTtl.layerC.reasons.some(
            (r) => r.code === "fresh_handoff_security_invariant_failed",
          ),
        ).toBe(true);
      }
    });

    it("R3-F7: isolates Layer B from Layer C validation errors and returns unverified when receipts/outbox are completely absent", () => {
      // C.authorization.authorized = "false" must NOT reject Layer B
      const cBadType = createSyntheticBundle();
      (
        cBadType.layerC!.authorization as unknown as Record<string, unknown>
      ).authorized = "false";
      const resB = evaluateSyntheticLayerBEvidence(cBadType, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(resB.state).toBe("synthetic_valid");
      expect(resB.proof).toBeNull();

      const resC = evaluateSyntheticLayerCEvidence(cBadType, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(resC.state).toBe("rejected");
      expect(
        resC.reasons.some((r) => r.code === "invalid_authorization_type"),
      ).toBe(true);

      // Delivery stub missing ack/http/outbox/deliveryContext/pushDeliveryReceipt/serviceReadback -> unverified
      const stubBundle = createSyntheticBundle();
      delete stubBundle.layerC;
      const stubD = structuredClone(
        stubBundle.layerB!.deliveries![0]!,
      ) as unknown as Record<string, unknown>;
      delete stubD.ack;
      delete stubD.http;
      delete stubD.outbox;
      delete stubD.deliveryContext;
      delete stubD.pushDeliveryReceipt;
      delete stubD.serviceReadback;
      stubBundle.layerB!.deliveries = [
        stubD as unknown as LayerBDeliveryRecord,
      ];

      const resStub = evaluateSyntheticLayerBEvidence(stubBundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(resStub.state).toBe("unverified");
      expect(resStub.proof).toBeNull();
      expect(resStub.missingRequirements).toEqual([
        "partner_endpoint_receipt_and_durable_outbox_evidence",
      ]);

      // Contradictory stub (wrong candidateSha) still rejects
      stubD.candidateSha = OTHER_SHA;
      const resBadStub = evaluateSyntheticLayerBEvidence(stubBundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(resBadStub.state).toBe("rejected");
      expect(resBadStub.proof).toBeNull();
      expect(
        resBadStub.reasons.some((r) => r.code === "record_sha_mismatch"),
      ).toBe(true);
    });
  });
});

// Adjacent candidate b4673cc1e (Codex2 R4). Exercise the shared evaluator
// with offline observations only. Never promote a synthetic success to live.
function refreshWire(record: LayerBDeliveryRecord) {
  const hash = computePartnerNotificationWireHash(record.wirePayload);
  record.wirePayloadHash = hash;
  record.deliveryContext.wirePayloadHash = hash;
  for (const attempt of record.attempts ?? []) {
    attempt.wirePayloadBytes = computePartnerNotificationWireBytes(
      record.wirePayload,
    );
    attempt.wirePayloadHash = hash;
  }
}

function retryCase() {
  const bundle = createSyntheticBundle();
  const record = bundle.layerB!.deliveries![1]!;
  const first = record.attempts![0]!;
  const last = record.attempts![1]!;
  const device = bundle.layerC!.deviceDeliveries![3]!;
  const click = bundle.layerC!.clickHandoffs![3]!;
  const dedupe = bundle.layerC!.dedupeVerifications![0]!;
  function moveRetry(utc: string) {
    const after = (seconds: number) =>
      new Date(Date.parse(utc) + seconds * 1000).toISOString();
    last.attemptedAtUtc = utc;
    record.timestamps.partnerAcceptedAtUtc = device.partnerAcceptedAtUtc =
      after(2);
    record.outbox.deliveredAtUtc =
      record.outbox.nextAttemptAtUtc =
      record.deliveryContext.deliveredAtUtc =
        after(3);
    device.deviceReceivedAtUtc = after(6);
    click.clickedAtUtc = after(12);
    click.openedAtUtc = after(15);
  }
  function expireAt(utc: string) {
    record.wirePayload.data.expires_at =
      record.deliveryContext.expiresAtUtc =
      record.outbox.partnerNotification.expiresAtUtc =
        utc;
    refreshWire(record);
  }
  return {
    bundle,
    record,
    first,
    last,
    device,
    click,
    dedupe,
    moveRetry,
    expireAt,
  };
}

function recoveryCase(postAck: boolean) {
  const scenario = retryCase();
  const { first, last, record, moveRetry } = scenario;
  first.outcome = "unknown_db_failure";
  first.failureReason = first.retryDisposition = null;
  delete first.failedAtUtc;
  delete first.nextAttemptAtUtc;
  first.claimedAtUtc = "2026-12-13T10:05:01.000Z";
  first.leaseExpiresAtUtc = "2026-12-13T10:07:01.000Z";
  last.claimedAtUtc = first.leaseExpiresAtUtc;
  moveRetry("2026-12-13T10:07:03.000Z");
  if (postAck) {
    first.httpStatus = 200;
    first.ackStatus = "accepted";
    first.receiptId = record.ack.receipt_id;
  } else {
    last.ackStatus = record.ack.status = "accepted";
  }
  return scenario;
}

function expectRejection(
  bundle: LivePushAcceptanceBundle,
  layer: "layerB" | "layerC",
  code: string,
) {
  const result = evaluateSyntheticLivePushBundle(bundle, {
    expectedCandidateSha: CANDIDATE_SHA,
  });
  expect(result.overallState).toBe("rejected");
  expect(result.proof).toBeNull();
  expect(result[layer].reasons.map((r) => r.code)).toContain(code);
}

describe("Codex2 R4 offline receipt regressions", () => {
  it.each(["device", "click", "dedupe"])(
    "R4-F1 preserves colon-bearing IDs but refuses a different %s tuple",
    (target) => {
      const { bundle, dedupe } = retryCase();
      const retried = target === "dedupe";
      const record = bundle.layerB!.deliveries![retried ? 1 : 0]!;
      const device = bundle.layerC!.deviceDeliveries![retried ? 3 : 0]!;
      const click = bundle.layerC!.clickHandoffs![retried ? 3 : 0]!;
      const id = "referral-assignment:xyz";
      record.notificationId =
        record.ack.notification_id =
        record.wirePayload.data.notification_id =
          id;
      for (const row of [
        record,
        record.outbox,
        record.claim,
        record.deliveryContext,
        record.pushDeliveryReceipt,
      ]) {
        row.outboxId = id;
      }
      refreshWire(record);
      click.notificationId = device.notificationId = id;
      if (retried) dedupe.notificationId = id;
      expect(evaluateSyntheticLivePushBundle(bundle).overallState).toBe(
        "synthetic_valid",
      );
      if (target === "dedupe") {
        dedupe.notificationId = "referral-assignment";
        dedupe.deviceCode = "xyz:" + dedupe.deviceCode;
        expectRejection(
          bundle,
          "layerC",
          "dedupe_uncorrelated_to_device_delivery",
        );
      } else {
        click.notificationId = "referral-assignment";
        click.receiptId = "xyz:" + click.receiptId;
        if (target === "device") {
          device.notificationId = click.notificationId;
          device.receiptId = click.receiptId;
          expectRejection(
            bundle,
            "layerC",
            "device_delivery_uncorrelated_to_layer_b",
          );
        } else {
          expectRejection(
            bundle,
            "layerC",
            "click_handoff_uncorrelated_to_device_delivery",
          );
        }
      }
    },
  );

  it("R4-F2/F3 matches the actual service failure clock, lease argument and frozen schedule", async () => {
    // The existing harness substitutes external fetch, data repositories and
    // identity lookup. The transport, dispatcher and retry owner run normally.
    const { bundle, first, record, moveRetry } = retryCase();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(first.attemptedAtUtc));
      const h = await harness();
      h.row.eventType = "receipt_ready";
      h.fetch.mockImplementationOnce(async () => {
        vi.setSystemTime(new Date("2026-12-13T10:05:12.000Z"));
        throw new Error("partner_notification_deadline");
      });
      const outcome = await h.service.deliverPassengerNotification(h.row);
      expect(h.repository.claimPartnerNotification).toHaveBeenCalledWith(
        h.row.outboxId,
        expect.any(String),
        120,
      );
      expect(outcome).toMatchObject({
        status: "failed",
        retryDisposition: "automatic",
        failureReason: "provider_transient_error",
        nextAttemptAt: "2026-12-13T10:05:42.000Z",
      });
      record.deliveryContext.retryPolicySnapshot =
        h.getContext()!.retryPolicySnapshot;
      first.reason = "partner_notification_deadline";
      first.failedAtUtc = new Date().toISOString();
      first.nextAttemptAtUtc = outcome.nextAttemptAt;
      moveRetry(outcome.nextAttemptAt);
      expect(evaluateSyntheticLivePushBundle(bundle).overallState).toBe(
        "synthetic_valid",
      );
      // A persisted schedule computed from the send start would be 10 s early.
      first.nextAttemptAtUtc = "2026-12-13T10:05:32.000Z";
      expectRejection(bundle, "layerB", "retry_attempt_timestamp_invalid");
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("R4-F2 measures automatic backoff from failure, including the deadline, with a strict expiry", () => {
    const { bundle, first, expireAt, moveRetry } = retryCase();
    first.reason = "partner_notification_deadline";
    expireAt("2026-12-13T10:05:22.000Z");
    expectRejection(bundle, "layerB", "retry_attempt_timestamp_invalid");
    first.failedAtUtc = "2026-12-13T10:05:12.000Z";
    first.nextAttemptAtUtc = "2026-12-13T10:05:22.000Z";
    expectRejection(bundle, "layerB", "retry_backoff_exceeds_expiry");
    expireAt("2026-12-13T10:05:23.000Z");
    expectRejection(bundle, "layerB", "retry_backoff_not_elapsed");
    moveRetry(first.nextAttemptAtUtc);
    expect(evaluateSyntheticLivePushBundle(bundle).overallState).toBe(
      "synthetic_valid",
    );
  });

  it.each([
    "missing failure",
    "missing schedule",
    "late failure",
    "wrong schedule",
  ])("R4-F2 rejects %s on an early network interruption", (variant) => {
    const { bundle, first } = retryCase();
    first.outcome = "transient_error";
    first.reason = "network_error";
    expect(evaluateSyntheticLivePushBundle(bundle).overallState).toBe(
      "synthetic_valid",
    );
    if (variant === "missing failure") delete first.failedAtUtc;
    if (variant === "missing schedule") delete first.nextAttemptAtUtc;
    if (variant === "late failure")
      first.failedAtUtc = "2026-12-13T10:05:04.000Z";
    if (variant === "wrong schedule")
      first.nextAttemptAtUtc = "2026-12-13T10:05:12.000Z";
    expectRejection(bundle, "layerB", "retry_attempt_timestamp_invalid");
  });

  it.each([
    "missing claim",
    "missing lease",
    "missing reclaim",
    "short lease",
    "early reclaim",
    "early send",
  ])("R4-F2 refuses lease recovery with %s", (variant) => {
    const { bundle, first, last, moveRetry } = recoveryCase(true);
    expect(evaluateSyntheticLivePushBundle(bundle).overallState).toBe(
      "synthetic_valid",
    );
    if (variant === "missing claim") delete first.claimedAtUtc;
    if (variant === "missing lease") delete first.leaseExpiresAtUtc;
    if (variant === "missing reclaim") delete last.claimedAtUtc;
    if (variant === "short lease")
      first.leaseExpiresAtUtc = "2026-12-13T10:05:07.000Z";
    if (variant === "early reclaim")
      last.claimedAtUtc = "2026-12-13T10:07:00.999Z";
    if (variant === "early send") moveRetry("2026-12-13T10:05:02.001Z");
    expectRejection(bundle, "layerB", "retry_lease_recovery_timestamp_invalid");
  });

  it("R4-F3 uses the V0105 WebhookRetryPolicyRecord even after the endpoint budget changes", () => {
    const { bundle, record } = retryCase();
    record.deliveryContext.retryPolicySnapshot = frozenPolicy();
    expect(evaluateSyntheticLivePushBundle(bundle).overallState).toBe(
      "synthetic_valid",
    );
    // Mirror transport.test.ts:345-375, including the changed current backoff.
    Object.assign(bundle.layerB!.bindingSnapshot!.retryPolicySnapshot, {
      maxAttempts: 1,
      initialBackoffSeconds: 999,
      retryableStatusCodes: [429],
    });
    expect(evaluateSyntheticLivePushBundle(bundle).overallState).toBe(
      "synthetic_valid",
    );
    record.deliveryContext.retryPolicySnapshot.maxAttempts = 1;
    expectRejection(bundle, "layerB", "outbox_readback_mismatch");
    Reflect.deleteProperty(record.deliveryContext, "retryPolicySnapshot");
    expectRejection(bundle, "layerB", "retry_policy_snapshot_invalid");
  });

  it("R4-F3 accepts http_status_not_eligible only for policy-eligible failures", () => {
    const { bundle, record, first } = retryCase();
    first.outcome = "transient_error";
    first.httpStatus = 503;
    first.reason = "http_status_not_eligible";
    expect(evaluateSyntheticLivePushBundle(bundle).overallState).toBe(
      "synthetic_valid",
    );
    record.deliveryContext.retryPolicySnapshot.retryableStatusCodes = [429];
    expectRejection(bundle, "layerB", "retry_attempt_evidence_invalid");
    first.httpStatus = 204;
    expectRejection(bundle, "layerB", "retry_attempt_evidence_invalid");
  });

  it("R4-F4 disallows a second new acceptance after a known durable ACK", () => {
    const { bundle, record, last } = recoveryCase(true);
    last.ackStatus = record.ack.status = "accepted";
    expectRejection(bundle, "layerB", "retry_attempt_evidence_invalid");
  });

  it("R4-F4 counts sends, excluding an unknown pre-IO failure even with a later ACK", () => {
    const { bundle, record, last } = recoveryCase(false);
    expect(evaluateSyntheticLayerBEvidence(bundle).state).toBe(
      "synthetic_valid",
    );
    expectRejection(bundle, "layerC", "dedupe_resend_evidence_missing");
    last.ackStatus = record.ack.status = "duplicate";
    expectRejection(bundle, "layerB", "unexpected_duplicate_on_first_attempt");
  });

  it("R4-F4 requires device observation to cover all partner resends", () => {
    const { bundle, dedupe } = retryCase();
    dedupe.resendSource = "partner_resend";
    const second = {
      resendIndex: 2,
      dispatchedAtUtc: "2026-12-13T10:05:18.000Z",
      providerDispatchRef: "dispatch-synth-two",
    };
    dedupe.partnerResendDispatches = [
      {
        resendIndex: 1,
        dispatchedAtUtc: "2026-12-13T10:05:16.000Z",
        providerDispatchRef: "dispatch-synth-one",
      },
      second,
    ];
    expect(evaluateSyntheticLivePushBundle(bundle).overallState).toBe(
      "synthetic_valid",
    );
    second.dispatchedAtUtc = "2026-12-13T10:05:21.000Z";
    expectRejection(bundle, "layerC", "dedupe_resend_evidence_invalid");
    dedupe.observedAtUtc = "2026-12-13T10:11:00Z";
    const observed = evaluateSyntheticLivePushBundle(bundle);
    expect(observed.overallState).toBe("synthetic_valid");
    expect(observed.layerC.summary?.verifiedAtUtc).toBe(
      "2026-12-13T10:11:00.000Z",
    );
    dedupe.observedAtUtc = "2026-12-14T10:01:03.000Z";
    expectRejection(bundle, "layerC", "dedupe_resend_evidence_invalid");
    delete dedupe.observedAtUtc;
    second.dispatchedAtUtc = "2026-12-14T10:01:02.000Z";
    expectRejection(bundle, "layerC", "dedupe_resend_evidence_invalid");
  });

  it.each([
    "2099",
    "2026-02-30T10:10:20Z",
    "2026-12-13T10:15:00",
    "2026-12-13T10:20:00.001Z",
  ])("R4-F4 rejects invalid or post-generation opening time %s", (value) => {
    const { bundle, click } = retryCase();
    click.openedAtUtc = value;
    expectRejection(bundle, "layerC", "click_handoff_timestamp_invalid");
  });

  it("R4-F4 bounds each layer independently at the evidence generation time", () => {
    const { bundle } = retryCase();
    bundle.generatedAtUtc = "2026-12-13T10:10:08Z";
    expect(evaluateSyntheticLayerBEvidence(bundle).state).toBe(
      "synthetic_valid",
    );
    expectRejection(bundle, "layerC", "device_timestamp_invalid");
    bundle.generatedAtUtc = "2026-12-13T10:10:04Z";
    expectRejection(bundle, "layerB", "segmented_latency_timestamps_invalid");
    delete bundle.generatedAtUtc;
    expectRejection(bundle, "layerB", "invalid_generation_timestamp");
  });

  it.each(["residentName", "artifact"])(
    "R4-F5 scans root %s without reflecting values or including C in B",
    (key) => {
      const bundle = createSyntheticBundle();
      Object.assign(bundle.layerC!, { [key]: "redaction-marker" });
      expect(evaluateSyntheticLayerBEvidence(bundle).state).toBe(
        "synthetic_valid",
      );
      delete bundle.layerC;
      Object.assign(bundle, { [key]: "redaction-marker" });
      expectRejection(bundle, "layerB", "prohibited_pii_or_secret_detected");
      expect(
        JSON.stringify(evaluateSyntheticLayerBEvidence(bundle)),
      ).not.toContain("redaction-marker");
    },
  );

  it("R4-F5 keeps invalid B authorization diagnostics specific to B", () => {
    const bundle = createSyntheticBundle();
    Object.assign(bundle.layerB!.authorization!, { authorized: "false" });
    expect(evaluateSyntheticLayerBEvidence(bundle).reasons).toMatchObject([
      {
        code: "invalid_authorization_type",
        layer: "B",
        path: "layerB.authorization.authorized",
      },
    ]);
  });

  it("R4-F5 never includes parser excerpts or paths in malformed JSON diagnostics", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sr-live-push-r4-"));
    try {
      const file = path.join(dir, "private-file.json");
      writeFileSync(file, '{"residentName":DEMO42}');
      const result = loadAndEvaluateLayerFromEnv("B", {
        DRTS_LIVE_PUSH_EVIDENCE_PATH: file,
        DRTS_LIVE_PUSH_CANDIDATE_SHA: CANDIDATE_SHA,
      });
      expect(result).toMatchObject({
        state: "rejected",
        proof: null,
        reasons: [{ code: "invalid_evidence_json" }],
      });
      expect(JSON.stringify(result)).not.toMatch(/DEMO42|private-file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Codex2 R5 offline receipt regressions", () => {
  it.each([
    { withExplicitLease: true, mode: "expired_send" as const },
    { withExplicitLease: false, mode: "expired_send" as const },
    { withExplicitLease: true, mode: "writeback_at_expiry" as const },
    { withExplicitLease: false, mode: "writeback_at_expiry" as const },
  ])(
    "R5-F1 rejects final claim lease expiration ($mode, explicitLease=$withExplicitLease)",
    ({ withExplicitLease, mode }) => {
      const { bundle, last, moveRetry } = recoveryCase(true);
      last.claimedAtUtc = "2026-12-13T10:07:01.000Z";
      if (withExplicitLease) {
        last.leaseExpiresAtUtc = "2026-12-13T10:09:01.000Z";
      } else {
        delete last.leaseExpiresAtUtc;
      }

      // Baseline 10:07:03Z -> writeback 10:07:06Z remains valid duplicate
      expect(
        evaluateSyntheticLivePushBundle(bundle, {
          expectedCandidateSha: CANDIDATE_SHA,
        }).overallState,
      ).toBe("synthetic_valid");

      if (mode === "expired_send") {
        // Send at 10:09:02Z (> 10:09:01Z lease expiry), writeback at 10:09:05Z
        moveRetry("2026-12-13T10:09:02.000Z");
      } else {
        // Send at 10:08:58Z (< expiry), ACK 10:09:00Z, writeback at 10:09:01Z (=== lease_expires_at)
        moveRetry("2026-12-13T10:08:58.000Z");
      }
      expectRejection(
        bundle,
        "layerB",
        "retry_lease_recovery_timestamp_invalid",
      );
    },
  );

  it("R5-F1 rejects contradictory or unanchored final claim lease metadata", () => {
    const wrongLease = recoveryCase(true);
    wrongLease.last.claimedAtUtc = "2026-12-13T10:07:01.000Z";
    wrongLease.last.leaseExpiresAtUtc = "2026-12-13T10:15:01.000Z";
    expectRejection(
      wrongLease.bundle,
      "layerB",
      "retry_lease_recovery_timestamp_invalid",
    );

    const unanchored = recoveryCase(true);
    delete unanchored.last.claimedAtUtc;
    unanchored.last.leaseExpiresAtUtc = "2026-12-13T10:09:01.000Z";
    expectRejection(
      unanchored.bundle,
      "layerB",
      "retry_lease_recovery_timestamp_invalid",
    );
  });

  it("R5-F2 rejects undersized ackBodyBytes and aligns 4096/4097 ACK byte cap with WebhookDispatchService.dispatchAttempt", async () => {
    // Minimal JSON of d.ack already exceeds 1 byte
    const undersized = createSyntheticBundle();
    undersized.layerB!.deliveries![0]!.http.ackBodyBytes = 1;
    expectRejection(undersized, "layerB", "ack_body_size_invalid");

    const buildAckBundle = (targetBytes: number) => {
      const bundle = createSyntheticBundle();
      const d = bundle.layerB!.deliveries![0]!;
      const emptyAckBytes = Buffer.byteLength(
        JSON.stringify({ ...d.ack, receipt_id: "" }),
        "utf8",
      );
      const rcpt = "r".repeat(targetBytes - emptyAckBytes);
      d.ack.receipt_id = rcpt;
      d.outbox.partnerNotification.receiptId = rcpt;
      d.deliveryContext.receiptId = rcpt;
      d.pushDeliveryReceipt.providerMessageRef = rcpt;
      bundle.layerC!.deviceDeliveries![0]!.receiptId = rcpt;
      bundle.layerC!.clickHandoffs![0]!.receiptId = rcpt;
      d.http.ackBodyBytes = 4096;
      return { bundle, d, rawJson: JSON.stringify(d.ack) };
    };

    const overCap = buildAckBundle(4097);
    expect(Buffer.byteLength(overCap.rawJson, "utf8")).toBe(4097);
    const svc4097 = new WebhookDispatchService(async () => ({
      ok: true,
      status: 200,
      text: async () => overCap.rawJson,
    }));
    const out4097 = await svc4097.dispatchAttempt({
      deliveryId: overCap.d.deliveryId,
      tenantId: overCap.d.tenantId,
      eventType: overCap.d.wireEvent,
      url: ENDPOINT_URL_SYNTH,
      secretValue: "test-signing-key",
      secretVersion: ENDPOINT_SECRET_VERSION,
      attempt: 1,
      payload: overCap.d.wirePayload,
      retryPolicy: overCap.d.deliveryContext.retryPolicySnapshot,
      partnerAckV1: {
        mode: "partner_ack_v1",
        expected: {
          notificationId: overCap.d.notificationId,
          deliveryId: overCap.d.deliveryId,
          partnerEntrySlug: overCap.d.entrySlug,
        },
      },
    });
    expect(out4097.status).toBe("delivery_failed");
    expect(out4097.partnerAckV1).toEqual({
      kind: "invalid",
      reason: "body_too_large",
    });
    expectRejection(overCap.bundle, "layerB", "ack_body_size_invalid");

    const atCap = buildAckBundle(4096);
    expect(Buffer.byteLength(atCap.rawJson, "utf8")).toBe(4096);
    const svc4096 = new WebhookDispatchService(async () => ({
      ok: true,
      status: 200,
      text: async () => atCap.rawJson,
    }));
    const out4096 = await svc4096.dispatchAttempt({
      deliveryId: atCap.d.deliveryId,
      tenantId: atCap.d.tenantId,
      eventType: atCap.d.wireEvent,
      url: ENDPOINT_URL_SYNTH,
      secretValue: "test-signing-key",
      secretVersion: ENDPOINT_SECRET_VERSION,
      attempt: 1,
      payload: atCap.d.wirePayload,
      retryPolicy: atCap.d.deliveryContext.retryPolicySnapshot,
      partnerAckV1: {
        mode: "partner_ack_v1",
        expected: {
          notificationId: atCap.d.notificationId,
          deliveryId: atCap.d.deliveryId,
          partnerEntrySlug: atCap.d.entrySlug,
        },
      },
    });
    expect(out4096.status).toBe("delivered");
    expect(
      evaluateSyntheticLivePushBundle(atCap.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // Preserve optional schema_version and legal JSON whitespace (ackBodyBytes > compact JSON, <= 4096)
    const spaced = createSyntheticBundle();
    const sd = spaced.layerB!.deliveries![0]!;
    sd.ack.schema_version = "1.0";
    sd.http.ackBodyBytes =
      Buffer.byteLength(JSON.stringify(sd.ack), "utf8") + 32;
    expect(
      evaluateSyntheticLivePushBundle(spaced, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");
  });

  it.each(["TBD", "pending", "N/A"])(
    "R5-F3 treats explicit Layer B receipt placeholder %s as unverified without counting deliveries",
    (placeholder) => {
      const b = createSyntheticBundle();
      const d = b.layerB!.deliveries![0]!;
      b.layerB!.deliveries = [d];
      delete b.layerC;
      d.ack.receipt_id = placeholder;
      d.outbox.partnerNotification.receiptId = placeholder;
      d.deliveryContext.receiptId = placeholder;
      d.pushDeliveryReceipt.providerMessageRef = placeholder;

      const res = evaluateSyntheticLayerBEvidence(b, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(res.state).toBe("unverified");
      expect(res.proof).toBeNull();
      expect(res.summary).toBeNull();
      expect(res.missingRequirements).toEqual([
        "partner_endpoint_receipt_and_durable_outbox_evidence",
      ]);

      // Contradiction with placeholder (wrong SHA or mismatched receipt) still rejects
      d.outbox.partnerNotification.receiptId = "partner-rcpt-synth-001";
      expect(
        evaluateSyntheticLayerBEvidence(b, {
          expectedCandidateSha: CANDIDATE_SHA,
        }).state,
      ).toBe("rejected");
    },
  );

  it("R5-F3 treats explicit Layer B/C authorization and Layer C observation placeholders as unverified while rejecting contradictions", () => {
    // C deviceObservationRef placeholders (distinct & repeated) -> C unverified, B stays valid
    const obsMixed = createSyntheticBundle();
    const refs = ["TBD", "pending", "N/A", "unconfirmed"];
    obsMixed.layerC!.deviceDeliveries!.forEach((dd, idx) => {
      dd.deviceObservationRef = refs[idx]!;
    });
    const obsMixedRes = evaluateSyntheticLivePushBundle(obsMixed, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(obsMixedRes.layerB.state).toBe("synthetic_valid");
    expect(obsMixedRes.layerC.state).toBe("unverified");
    expect(obsMixedRes.layerC.proof).toBeNull();
    expect(obsMixedRes.layerC.missingRequirements).toContain(
      "device_delivery_evidence",
    );
    expect(obsMixedRes.overallState).toBe("unverified");
    expect(obsMixedRes.proof).toBeNull();

    // Repeated placeholder on all deviceObservationRef must not trip duplicate_device_observation_ref
    const obsRepeated = createSyntheticBundle();
    obsRepeated.layerC!.deviceDeliveries!.forEach((dd) => {
      dd.deviceObservationRef = "TBD";
    });
    const obsRepeatedRes = evaluateSyntheticLivePushBundle(obsRepeated, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(obsRepeatedRes.layerC.state).toBe("unverified");
    expect(obsRepeatedRes.layerC.reasons).toEqual([]);

    // Contradiction in C alongside placeholder observationRef still rejects
    obsMixed.layerC!.clickHandoffs![0]!.candidateSha = OTHER_SHA;
    expectRejection(obsMixed, "layerC", "record_sha_mismatch");

    // C authorization nativeAppVersion placeholder -> unverified
    const appVerPending = createSyntheticBundle();
    appVerPending.layerC!.authorization!.nativeAppVersion = "TBD";
    const appVerRes = evaluateSyntheticLivePushBundle(appVerPending, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(appVerRes.layerB.state).toBe("synthetic_valid");
    expect(appVerRes.layerC.state).toBe("unverified");
    expect(appVerRes.layerC.missingRequirements).toContain(
      "authorized_test_device",
    );
    expect(appVerRes.overallState).toBe("unverified");
    expect(appVerRes.proof).toBeNull();

    // Contradiction in C authorization alongside nativeAppVersion="TBD" still rejects
    appVerPending.layerC!.authorization!.partnerCode = "OTHER-PARTNER";
    expectRejection(
      appVerPending,
      "layerC",
      "layer_c_partner_endpoint_mismatch",
    );

    // B authorization placeholder -> B unverified
    const bAuthPending = createSyntheticBundle();
    bAuthPending.layerB!.authorization!.endpointCode = "TBD";
    const bAuthRes = evaluateSyntheticLayerBEvidence(bAuthPending, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(bAuthRes.state).toBe("unverified");
    expect(bAuthRes.missingRequirements).toContain(
      "authorized_partner_test_endpoint",
    );
    expect(bAuthRes.proof).toBeNull();
  });

  it.each([
    ["assigned", "trip"],
    ["driver_accepted", "trip"],
    ["enroute_pickup", "trip"],
    ["arrived_pickup", "trip"],
    ["on_trip", "trip"],
    ["cancelled", "cancelled"],
    ["dispatch_failed", "cancelled"],
    ["dispatch_timeout", "cancelled"],
    ["no_supply", "cancelled"],
    ["completed", "receipt"],
  ] as const)(
    "R5-F4 aligns C-2/3 order status %s -> %s with PartnerNotificationNavigationRepository & TenantPartnerController",
    async (status, expectedScreen) => {
      // Production path: DB rows, tenantPartnerService & identity link repository are boundaries
      const query = vi.fn(async () => ({
        rows: [
          {
            order_id: "order-synth-003",
            tenant_id: "tenant-synth-001",
            partner_id: "partner-synth-001",
            entry_slug: "entry-synth-alpha",
            partner_user_ref: "opaque-resident-synth-a",
            drts_passenger_id: "passenger-synth-1",
            ride_ref: "ride-ref-synth-003",
            consent_bundle_version: "v1",
            status,
          },
        ],
      }));
      const repository = new PartnerNotificationNavigationRepository({
        connect: async () => ({ query, release: vi.fn() }),
      } as never);
      const issue = vi.fn(async () => ({ artifact: "fresh-test-artifact" }));
      const controller = new TenantPartnerController(
        {
          getPartnerEntry: vi.fn(async () => ({
            tenantId: "tenant-synth-001",
            partnerId: "partner-synth-001",
            entryHost: "entry.example.test",
          })),
          authenticatePartnerBootstrap: vi.fn(),
          issueReferralEmbedHandoffArtifact: issue,
        } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {
          find: async () => ({
            status: "active",
            drtsPassengerId: "passenger-synth-1",
          }),
        } as never,
        repository,
      );
      await controller.resolvePartnerNotificationNavigation(
        "entry-synth-alpha",
        {
          rideRef: "ride-ref-synth-003",
          partnerUserRef: "opaque-resident-synth-a",
        },
        { headers: { "x-api-key": "test-only" } },
      );
      expect(issue).toHaveBeenCalledWith(
        expect.objectContaining({
          navigationContext: {
            orderId: "order-synth-003",
            screen: expectedScreen,
          },
        }),
        undefined,
        { allowInternalBootstrap: false },
      );

      const b = createSyntheticBundle();
      b.layerC!.clickHandoffs![1]!.latestOrderStatus = status;
      b.layerC!.clickHandoffs![1]!.landedView = expectedScreen;
      const res = evaluateSyntheticLivePushBundle(b, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(res.overallState).toBe("synthetic_valid");
      expect(res.proof).toBeNull();
    },
  );

  it("R5-F4 rejects unknown order statuses and mismatched landing views", () => {
    const unknownStatus = createSyntheticBundle();
    unknownStatus.layerC!.clickHandoffs![1]!.latestOrderStatus =
      "unknown_status" as unknown as OwnedOrderStatus;
    unknownStatus.layerC!.clickHandoffs![1]!.landedView = "trip";
    expectRejection(unknownStatus, "layerC", "invalid_handoff_landing_view");

    const badPairs: [OwnedOrderStatus, "trip" | "cancelled" | "receipt"][] = [
      ["arrived_pickup", "cancelled"],
      ["on_trip", "receipt"],
      ["dispatch_failed", "trip"],
      ["dispatch_timeout", "trip"],
      ["no_supply", "receipt"],
      ["completed", "trip"],
      ["cancelled", "trip"],
    ];
    for (const [status, wrongView] of badPairs) {
      const b = createSyntheticBundle();
      b.layerC!.clickHandoffs![1]!.latestOrderStatus = status;
      b.layerC!.clickHandoffs![1]!.landedView = wrongView;
      expectRejection(b, "layerC", "invalid_handoff_landing_view");
    }
  });

  it("R5-F5 allows post-ACK DB-failure device receipt before retry while preserving dedupe coverage and strict unaccepted bounds", () => {
    // Pattern A: record.timestamps.partnerAcceptedAtUtc & device.partnerAcceptedAtUtc stay at final duplicate (10:07:05Z),
    // device actually received early at 10:05:15Z from first post-ACK accepted attempt (10:05:02Z)
    const patA = recoveryCase(true);
    patA.device.deviceReceivedAtUtc = "2026-12-13T10:05:15.000Z";
    patA.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    expect(
      evaluateSyntheticLivePushBundle(patA.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // Pattern B: record.timestamps.partnerAcceptedAtUtc & device.partnerAcceptedAtUtc record first acceptance (10:05:04Z)
    const patB = recoveryCase(true);
    patB.record.timestamps.partnerAcceptedAtUtc = "2026-12-13T10:05:04.000Z";
    patB.device.partnerAcceptedAtUtc = "2026-12-13T10:05:04.000Z";
    patB.device.deviceReceivedAtUtc = "2026-12-13T10:05:15.000Z";
    patB.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    expect(
      evaluateSyntheticLivePushBundle(patB.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // Pattern C: explicit per-attempt acknowledgedAtUtc bounds early device receipt
    const patC = recoveryCase(true);
    patC.first.acknowledgedAtUtc = "2026-12-13T10:05:04.000Z";
    patC.last.acknowledgedAtUtc = "2026-12-13T10:07:05.000Z";
    patC.device.deviceReceivedAtUtc = "2026-12-13T10:05:15.000Z";
    patC.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    expect(
      evaluateSyntheticLivePushBundle(patC.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // Device receipt before first.acknowledgedAtUtc (10:05:03Z < 10:05:04Z) -> rejected
    patC.device.deviceReceivedAtUtc = "2026-12-13T10:05:03.000Z";
    expectRejection(patC.bundle, "layerC", "device_timestamp_invalid");

    // Device receipt before first.attemptedAtUtc (10:05:01Z < 10:05:02Z) -> rejected
    const tooEarly = recoveryCase(true);
    tooEarly.device.deviceReceivedAtUtc = "2026-12-13T10:05:01.000Z";
    tooEarly.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    expectRejection(tooEarly.bundle, "layerC", "device_timestamp_invalid");

    // Dedupe observation omitted (defaults to early 10:05:15Z) or before retry (10:07:00Z) -> rejected
    const noDedupeWindow = recoveryCase(true);
    noDedupeWindow.device.deviceReceivedAtUtc = "2026-12-13T10:05:15.000Z";
    delete noDedupeWindow.dedupe.observedAtUtc;
    expectRejection(
      noDedupeWindow.bundle,
      "layerC",
      "dedupe_resend_evidence_invalid",
    );
    noDedupeWindow.dedupe.observedAtUtc = "2026-12-13T10:07:00.000Z";
    expectRejection(
      noDedupeWindow.bundle,
      "layerC",
      "dedupe_resend_evidence_invalid",
    );

    // Unproven prior acceptance (timeout retry & pre-IO unknown DB failure) MUST NOT relax timing
    const timeoutRetry = retryCase();
    timeoutRetry.device.deviceReceivedAtUtc = "2026-12-13T10:05:08.000Z";
    timeoutRetry.dedupe.observedAtUtc = "2026-12-13T10:05:25.000Z";
    expectRejection(timeoutRetry.bundle, "layerC", "device_timestamp_invalid");

    const preIo = recoveryCase(false);
    preIo.device.deviceReceivedAtUtc = "2026-12-13T10:05:15.000Z";
    preIo.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    expectRejection(preIo.bundle, "layerC", "device_timestamp_invalid");

    preIo.record.timestamps.partnerAcceptedAtUtc = "2026-12-13T10:05:04.000Z";
    preIo.device.partnerAcceptedAtUtc = "2026-12-13T10:05:04.000Z";
    expectRejection(preIo.bundle, "layerB", "retry_attempt_evidence_invalid");
  });
});

describe("Codex2 R6 offline receipt regressions", () => {
  it("R6-F1 enforces 120s claim lease ceiling on success & failure write-backs even without claimedAtUtc", async () => {
    // 1. retryCase() last attempt without claimedAtUtc (10:05:13Z send) + writeback at +120s / +121s -> rejected
    for (const writebackUtc of [
      "2026-12-13T10:07:13.000Z",
      "2026-12-13T10:07:14.000Z",
    ]) {
      const { bundle, record, last } = retryCase();
      delete last.claimedAtUtc;
      record.outbox.deliveredAtUtc =
        record.outbox.nextAttemptAtUtc =
        record.deliveryContext.deliveredAtUtc =
          writebackUtc;
      expectRejection(
        bundle,
        "layerB",
        "retry_lease_recovery_timestamp_invalid",
      );
    }

    // 2. Single-attempt delivery without attempts[] (10:00:02Z send) + writeback at +120s -> rejected; +43s -> valid
    const singleExpired = createSyntheticBundle();
    const dExp = singleExpired.layerB!.deliveries![0]!;
    dExp.outbox.deliveredAtUtc =
      dExp.outbox.nextAttemptAtUtc =
      dExp.deliveryContext.deliveredAtUtc =
        "2026-12-13T10:02:02.000Z";
    expectRejection(
      singleExpired,
      "layerB",
      "retry_lease_recovery_timestamp_invalid",
    );

    const singleValidSlowDb = createSyntheticBundle();
    const dSlow = singleValidSlowDb.layerB!.deliveries![0]!;
    dSlow.outbox.deliveredAtUtc =
      dSlow.outbox.nextAttemptAtUtc =
      dSlow.deliveryContext.deliveredAtUtc =
        "2026-12-13T10:00:45.000Z";
    expect(
      evaluateSyntheticLivePushBundle(singleValidSlowDb, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // 3. Persisted failure writeback at lease expiry (with claimedAtUtc/leaseExpiresAtUtc) -> rejected
    const failWithClaim = retryCase();
    failWithClaim.first.claimedAtUtc = "2026-12-13T10:05:01.000Z";
    failWithClaim.first.leaseExpiresAtUtc = "2026-12-13T10:07:01.000Z";
    failWithClaim.first.attemptedAtUtc =
      failWithClaim.record.timestamps.firstAttemptAtUtc =
        "2026-12-13T10:06:58.000Z";
    failWithClaim.first.failedAtUtc = "2026-12-13T10:07:01.000Z";
    failWithClaim.first.nextAttemptAtUtc = "2026-12-13T10:07:11.000Z";
    failWithClaim.last.claimedAtUtc = "2026-12-13T10:07:11.000Z";
    failWithClaim.moveRetry("2026-12-13T10:07:11.000Z");
    expectRejection(
      failWithClaim.bundle,
      "layerB",
      "retry_lease_recovery_timestamp_invalid",
    );

    // 4. Persisted failure writeback at +120s from attempt start (without claimedAtUtc) -> rejected
    const failNoClaim = retryCase();
    delete failNoClaim.first.claimedAtUtc;
    failNoClaim.first.failedAtUtc = "2026-12-13T10:07:02.000Z";
    failNoClaim.first.nextAttemptAtUtc = "2026-12-13T10:07:12.000Z";
    failNoClaim.moveRetry("2026-12-13T10:07:12.000Z");
    expectRejection(
      failNoClaim.bundle,
      "layerB",
      "retry_lease_recovery_timestamp_invalid",
    );

    // 5. Positive boundaries: persisted failure 1s before lease expiry & legal reclaim on recoveryCase(true)
    const failBeforeExpiry = retryCase();
    failBeforeExpiry.first.claimedAtUtc = "2026-12-13T10:05:01.000Z";
    failBeforeExpiry.first.leaseExpiresAtUtc = "2026-12-13T10:07:01.000Z";
    failBeforeExpiry.first.attemptedAtUtc =
      failBeforeExpiry.record.timestamps.firstAttemptAtUtc =
        "2026-12-13T10:06:58.000Z";
    failBeforeExpiry.first.failedAtUtc = "2026-12-13T10:07:00.000Z";
    failBeforeExpiry.first.nextAttemptAtUtc = "2026-12-13T10:07:10.000Z";
    failBeforeExpiry.last.claimedAtUtc = "2026-12-13T10:07:10.000Z";
    failBeforeExpiry.moveRetry("2026-12-13T10:07:10.000Z");
    expect(
      evaluateSyntheticLivePushBundle(failBeforeExpiry.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    const legalReclaim = recoveryCase(true);
    expect(
      evaluateSyntheticLivePushBundle(legalReclaim.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // 6. Production harness: lease expires before failure writeback -> PassengerPushPersistenceUnknownError, sending, retryDisposition=null
    vi.useFakeTimers();
    try {
      const h = await harness();
      h.fetch.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 120_000);
        return { ok: false, status: 503, text: async () => "" };
      });
      await expect(
        h.service.deliverPassengerNotification(h.row),
      ).rejects.toThrow(PassengerPushPersistenceUnknownError);
      expect(h.row.status).toBe("sending");
      expect(h.getContext()?.retryDisposition).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("R6-F2 rejects HTTP dispatch-to-ACK beyond per-attempt deadline while excluding retry wait and DB writeback", async () => {
    // 1. retryCase() last attempt 10:05:13Z, ACK 10:06:15Z (+62s), writeback 10:06:16Z, device/click 10:06:20/21/25Z -> rejected
    const withAckTs = retryCase();
    withAckTs.last.acknowledgedAtUtc =
      withAckTs.record.timestamps.partnerAcceptedAtUtc =
      withAckTs.device.partnerAcceptedAtUtc =
        "2026-12-13T10:06:15.000Z";
    withAckTs.record.outbox.deliveredAtUtc =
      withAckTs.record.outbox.nextAttemptAtUtc =
      withAckTs.record.deliveryContext.deliveredAtUtc =
        "2026-12-13T10:06:16.000Z";
    withAckTs.device.deviceReceivedAtUtc = "2026-12-13T10:06:20.000Z";
    withAckTs.click.clickedAtUtc = "2026-12-13T10:06:21.000Z";
    withAckTs.click.openedAtUtc = "2026-12-13T10:06:25.000Z";
    expectRejection(withAckTs.bundle, "layerB", "attempt_ack_timeout_exceeded");

    // 2. Same scenario with last.acknowledgedAtUtc omitted -> rejected
    const withoutAckTs = retryCase();
    delete withoutAckTs.last.acknowledgedAtUtc;
    withoutAckTs.record.timestamps.partnerAcceptedAtUtc =
      withoutAckTs.device.partnerAcceptedAtUtc = "2026-12-13T10:06:15.000Z";
    withoutAckTs.record.outbox.deliveredAtUtc =
      withoutAckTs.record.outbox.nextAttemptAtUtc =
      withoutAckTs.record.deliveryContext.deliveredAtUtc =
        "2026-12-13T10:06:16.000Z";
    withoutAckTs.device.deviceReceivedAtUtc = "2026-12-13T10:06:20.000Z";
    withoutAckTs.click.clickedAtUtc = "2026-12-13T10:06:21.000Z";
    withoutAckTs.click.openedAtUtc = "2026-12-13T10:06:25.000Z";
    expectRejection(
      withoutAckTs.bundle,
      "layerB",
      "attempt_ack_timeout_exceeded",
    );

    // 3. Single-attempt delivery (10:00:02Z send, ACK 10:01:04Z +62s, writeback 10:01:05Z) -> rejected
    const singleAckSlow = createSyntheticBundle();
    const sd = singleAckSlow.layerB!.deliveries![0]!;
    sd.timestamps.partnerAcceptedAtUtc =
      singleAckSlow.layerC!.deviceDeliveries![0]!.partnerAcceptedAtUtc =
        "2026-12-13T10:01:04.000Z";
    sd.outbox.deliveredAtUtc =
      sd.outbox.nextAttemptAtUtc =
      sd.deliveryContext.deliveredAtUtc =
        "2026-12-13T10:01:05.000Z";
    singleAckSlow.layerC!.deviceDeliveries![0]!.deviceReceivedAtUtc =
      "2026-12-13T10:01:08.000Z";
    singleAckSlow.layerC!.clickHandoffs![0]!.clickedAtUtc =
      "2026-12-13T10:01:15.000Z";
    singleAckSlow.layerC!.clickHandoffs![0]!.openedAtUtc =
      "2026-12-13T10:01:17.000Z";
    expectRejection(singleAckSlow, "layerB", "attempt_ack_timeout_exceeded");

    // 4. Positive boundaries: normal retry backoff wait (10s) and slow DB writeback (32s < 120s lease) remain valid
    const normalRetry = retryCase();
    expect(
      evaluateSyntheticLivePushBundle(normalRetry.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    const slowDbAfterFastAck = retryCase();
    slowDbAfterFastAck.last.acknowledgedAtUtc =
      slowDbAfterFastAck.record.timestamps.partnerAcceptedAtUtc =
      slowDbAfterFastAck.device.partnerAcceptedAtUtc =
        "2026-12-13T10:05:15.000Z";
    slowDbAfterFastAck.record.outbox.deliveredAtUtc =
      slowDbAfterFastAck.record.outbox.nextAttemptAtUtc =
      slowDbAfterFastAck.record.deliveryContext.deliveredAtUtc =
        "2026-12-13T10:05:45.000Z";
    expect(
      evaluateSyntheticLivePushBundle(slowDbAfterFastAck.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // 5. Production WebhookDispatchService.dispatchAttempt (201, attempt 2, 10s deadline): 2s -> delivered, 62s -> queued
    vi.useFakeTimers();
    try {
      const { record } = retryCase();
      const rawJson = JSON.stringify(record.ack);
      const runWithBodyDelay = async (delayMs: number) => {
        const svc = new WebhookDispatchService(async () => ({
          ok: true,
          status: 201,
          text: () =>
            new Promise<string>((resolve) => {
              setTimeout(() => resolve(rawJson), delayMs);
            }),
        }));
        const pending = svc.dispatchAttempt({
          deliveryId: record.deliveryId,
          tenantId: record.tenantId,
          eventType: record.wireEvent,
          url: ENDPOINT_URL_SYNTH,
          secretValue: "test-signing-key",
          secretVersion: ENDPOINT_SECRET_VERSION,
          attempt: 2,
          payload: record.wirePayload,
          retryPolicy: record.deliveryContext.retryPolicySnapshot,
          partnerAckV1: {
            mode: "partner_ack_v1",
            expected: {
              notificationId: record.notificationId,
              deliveryId: record.deliveryId,
              partnerEntrySlug: record.entrySlug,
            },
          },
        });
        await vi.advanceTimersByTimeAsync(delayMs);
        return await pending;
      };

      const fast = await runWithBodyDelay(2_000);
      expect(fast.status).toBe("delivered");
      expect(fast.partnerAckV1?.kind).toBe("accepted");

      const slow = await runWithBodyDelay(62_000);
      expect(slow.status).toBe("queued");
      expect(slow.partnerAckV1).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("R6-F3 requires C-1 dedupe observation to cover Layer B retry & final confirmation even with partner_resend", () => {
    const setupPartnerResendRecovery = (observedAtUtc: string) => {
      const scenario = recoveryCase(true);
      scenario.first.acknowledgedAtUtc = "2026-12-13T10:05:04.000Z";
      scenario.last.acknowledgedAtUtc = "2026-12-13T10:07:05.000Z";
      scenario.device.deviceReceivedAtUtc = "2026-12-13T10:05:15.000Z";
      scenario.dedupe.observedAtUtc = observedAtUtc;
      scenario.dedupe.resendSource = "partner_resend";
      scenario.dedupe.partnerResendDispatches = [
        {
          resendIndex: 1,
          dispatchedAtUtc: "2026-12-13T10:05:06.000Z",
          providerDispatchRef: "provider-disp-r6-001",
        },
        {
          resendIndex: 2,
          dispatchedAtUtc: "2026-12-13T10:05:08.000Z",
          providerDispatchRef: "provider-disp-r6-002",
        },
      ];
      return scenario;
    };

    // Observed at 10:05:30Z before platform retry at 10:07:03Z/10:07:05Z -> rejected
    const uncovered = setupPartnerResendRecovery("2026-12-13T10:05:30.000Z");
    expectRejection(
      uncovered.bundle,
      "layerC",
      "dedupe_resend_evidence_invalid",
    );

    // Observed at 10:07:22Z covering both partner resends and platform final retry -> valid
    const covered = setupPartnerResendRecovery("2026-12-13T10:07:22.000Z");
    expect(
      evaluateSyntheticLivePushBundle(covered.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // Positive partner-resend-only case (single Layer B attempt) preserved
    const singleAttemptResend = createSyntheticBundle();
    const d0 = singleAttemptResend.layerB!.deliveries![0]!;
    singleAttemptResend.layerC!.dedupeVerifications!.push({
      notificationId: d0.notificationId,
      deviceCode: singleAttemptResend.layerC!.deviceDeliveries![0]!.deviceCode,
      resendAttemptCount: 2,
      renderedCountOnDevice: 1,
      observedAtUtc: "2026-12-13T10:00:12.000Z",
      resendSource: "partner_resend",
      partnerResendDispatches: [
        {
          resendIndex: 1,
          dispatchedAtUtc: "2026-12-13T10:00:05.000Z",
          providerDispatchRef: "provider-disp-single-001",
        },
        {
          resendIndex: 2,
          dispatchedAtUtc: "2026-12-13T10:00:07.000Z",
          providerDispatchRef: "provider-disp-single-002",
        },
      ],
    });
    expect(
      evaluateSyntheticLivePushBundle(singleAttemptResend, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");
  });

  it("R6-F4 accepts early device receipt after a prior verified duplicate ACK + unknown_db_failure while guarding unaccepted bounds", async () => {
    const buildThreeAttemptCase = () => {
      const scenario = retryCase();
      const { record, last, device, click, dedupe } = scenario;
      const middle = {
        ...structuredClone(last),
        attemptNumber: 2,
        fenceToken: 8,
        outcome: "unknown_db_failure" as const,
        retryDisposition: null,
        failureReason: null,
        claimedAtUtc: "2026-12-13T10:05:13.000Z",
        leaseExpiresAtUtc: "2026-12-13T10:07:13.000Z",
        attemptedAtUtc: "2026-12-13T10:05:13.000Z",
        acknowledgedAtUtc: "2026-12-13T10:05:15.000Z",
        httpStatus: 201,
        ackStatus: "duplicate" as const,
        receiptId: record.ack.receipt_id,
      };
      last.attemptNumber = 3;
      last.fenceToken = 9;
      last.claimedAtUtc = "2026-12-13T10:07:13.000Z";
      last.attemptedAtUtc = "2026-12-13T10:07:14.000Z";
      last.acknowledgedAtUtc = "2026-12-13T10:07:15.000Z";
      last.outcome = "partner_accepted";
      last.httpStatus = 201;
      last.ackStatus = "duplicate";
      last.receiptId = record.ack.receipt_id;
      record.attempts = [scenario.first, middle, last];
      record.outbox.attemptCount = 3;
      record.claim.fenceToken = 9;
      record.pushDeliveryReceipt.fenceToken = 9;
      record.outbox.deliveredAtUtc =
        record.outbox.nextAttemptAtUtc =
        record.deliveryContext.deliveredAtUtc =
          "2026-12-13T10:07:16.000Z";
      record.timestamps.partnerAcceptedAtUtc = device.partnerAcceptedAtUtc =
        "2026-12-13T10:07:15.000Z";
      dedupe.resendAttemptCount = 3;
      dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
      click.clickedAtUtc = "2026-12-13T10:07:24.000Z";
      click.openedAtUtc = "2026-12-13T10:07:26.000Z";
      device.deviceReceivedAtUtc = "2026-12-13T10:07:18.000Z";
      return scenario;
    };

    // Baseline after final attempt -> valid
    const baseline = buildThreeAttemptCase();
    expect(
      evaluateSyntheticLivePushBundle(baseline.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // Early receipt at 10:05:20Z (after attempt 2's verified duplicate ACK at 10:05:15Z) -> valid
    const earlyFinalTs = buildThreeAttemptCase();
    earlyFinalTs.device.deviceReceivedAtUtc = "2026-12-13T10:05:20.000Z";
    expect(
      evaluateSyntheticLivePushBundle(earlyFinalTs.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // device.partnerAcceptedAtUtc referencing attempt 2's ACK (10:05:15Z) + early receipt -> valid
    const earlyDevicePartnerTs = buildThreeAttemptCase();
    earlyDevicePartnerTs.device.partnerAcceptedAtUtc =
      "2026-12-13T10:05:15.000Z";
    earlyDevicePartnerTs.device.deviceReceivedAtUtc =
      "2026-12-13T10:05:20.000Z";
    expect(
      evaluateSyntheticLivePushBundle(earlyDevicePartnerTs.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    // Before attempt 2's verified ACK (10:05:14Z < 10:05:15Z) or during attempt 1 timeout (10:05:05Z) -> rejected
    const beforeSecondAck = buildThreeAttemptCase();
    beforeSecondAck.device.deviceReceivedAtUtc = "2026-12-13T10:05:14.000Z";
    expectRejection(
      beforeSecondAck.bundle,
      "layerC",
      "device_timestamp_invalid",
    );

    const duringFirstTimeout = buildThreeAttemptCase();
    duringFirstTimeout.device.deviceReceivedAtUtc = "2026-12-13T10:05:05.000Z";
    expectRejection(
      duringFirstTimeout.bundle,
      "layerC",
      "device_timestamp_invalid",
    );

    // Timeout-only and pre-IO unknown DB failure remain strict
    const timeoutOnly = retryCase();
    timeoutOnly.device.deviceReceivedAtUtc = "2026-12-13T10:05:08.000Z";
    timeoutOnly.dedupe.observedAtUtc = "2026-12-13T10:05:25.000Z";
    expectRejection(timeoutOnly.bundle, "layerC", "device_timestamp_invalid");

    const preIoOnly = recoveryCase(false);
    preIoOnly.device.deviceReceivedAtUtc = "2026-12-13T10:05:15.000Z";
    preIoOnly.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    expectRejection(preIoOnly.bundle, "layerC", "device_timestamp_invalid");

    // Production harness combining transport.test.ts:112-181 (timeout -> duplicate+DB fail -> duplicate delivered)
    vi.useFakeTimers();
    try {
      const h = await harness();
      const normal = h.fetch.getMockImplementation()!;
      h.fetch.mockImplementationOnce(async (...args) => {
        await normal(...args);
        throw new Error("connection timed out after durable enqueue");
      });
      const firstOutcome = await h.service.deliverPassengerNotification(h.row);
      expect(firstOutcome).toMatchObject({
        result: "provider_error",
        retryDisposition: "automatic",
        attemptCount: 1,
      });

      await vi.advanceTimersByTimeAsync(
        Date.parse(firstOutcome.nextAttemptAt) - Date.now(),
      );
      h.repository.recordPushDeliveryOutcome.mockRejectedValueOnce(
        new Error("commit unavailable"),
      );
      await expect(
        h.service.deliverPassengerNotification(h.row),
      ).rejects.toThrow(PassengerPushPersistenceUnknownError);
      expect(h.row.status).toBe("sending");
      expect(h.received.size).toBe(1);

      await vi.advanceTimersByTimeAsync(120_001);
      const thirdOutcome = await h.service.deliverPassengerNotification(h.row);
      expect(thirdOutcome).toMatchObject({
        result: "delivered",
        receiptId: "real-partner-receipt-42",
        attemptCount: 3,
      });
      expect(h.fetch.mock.calls[2]![1]?.body).toBe(
        h.fetch.mock.calls[0]![1]?.body,
      );
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("R6-F5 marks explicit placeholders on bindingId, webhookId, and singlePlatformLimitationNote as unverified while rejecting contradictions", () => {
    // 1. Consistent TBD on bindingId across bindingSnapshot, activationTransition, and deliveryContext -> unverified
    const pendingBindingId = createSyntheticBundle();
    pendingBindingId.layerB!.bindingSnapshot!.bindingId = "TBD";
    pendingBindingId.layerB!.bindingSnapshot!.activationTransition!.bindingId =
      "TBD";
    pendingBindingId.layerB!.deliveries!.forEach((d) => {
      d.deliveryContext.bindingId = "TBD";
    });
    const bindingIdRes = evaluateSyntheticLivePushBundle(pendingBindingId, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(bindingIdRes.layerB.state).toBe("unverified");
    expect(bindingIdRes.layerB.proof).toBeNull();
    expect(bindingIdRes.layerB.missingRequirements).toContain(
      "authorized_partner_test_endpoint",
    );
    expect(bindingIdRes.overallState).toBe("unverified");
    expect(bindingIdRes.proof).toBeNull();

    // Contradictory bindingId alongside TBD still rejects
    pendingBindingId.layerB!.deliveries![0]!.deliveryContext.bindingId =
      "binding-synth-001";
    expectRejection(
      pendingBindingId,
      "layerB",
      "delivery_context_readback_mismatch",
    );

    // 2. Consistent TBD on webhookId across bindingSnapshot and deliveryContext -> unverified
    const pendingWebhookId = createSyntheticBundle();
    pendingWebhookId.layerB!.bindingSnapshot!.webhookId = "TBD";
    pendingWebhookId.layerB!.deliveries!.forEach((d) => {
      d.deliveryContext.webhookId = "TBD";
    });
    const webhookIdRes = evaluateSyntheticLivePushBundle(pendingWebhookId, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(webhookIdRes.layerB.state).toBe("unverified");
    expect(webhookIdRes.layerB.proof).toBeNull();
    expect(webhookIdRes.layerB.missingRequirements).toContain(
      "authorized_partner_test_endpoint",
    );
    expect(webhookIdRes.overallState).toBe("unverified");
    expect(webhookIdRes.proof).toBeNull();

    // Contradictory webhookId alongside TBD still rejects
    pendingWebhookId.layerB!.deliveries![0]!.deliveryContext.webhookId =
      "webhook-synth-001";
    expectRejection(
      pendingWebhookId,
      "layerB",
      "delivery_context_readback_mismatch",
    );

    // 3. Android-only Layer C with singlePlatformLimitationNote="TBD" -> unverified, B stays valid; "" -> rejected; real note -> valid
    const buildAndroidOnly = (note: string) => {
      const b = createSyntheticBundle();
      const authC = b.layerC!.authorization!;
      authC.supportedPlatforms = ["android"];
      authC.verifiedPlatforms = ["android"];
      authC.devices = authC.devices.filter((d) => d.platform === "android");
      authC.singlePlatformLimitationNote = note;
      b.layerC!.deviceDeliveries = b.layerC!.deviceDeliveries!.filter(
        (d) => d.platform === "android",
      );
      const andDeviceCodes = new Set(authC.devices.map((d) => d.deviceCode));
      b.layerC!.clickHandoffs = b.layerC!.clickHandoffs!.filter((h) =>
        andDeviceCodes.has(h.deviceCode),
      );
      return b;
    };

    const noteTbd = buildAndroidOnly("TBD");
    const noteTbdRes = evaluateSyntheticLivePushBundle(noteTbd, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(noteTbdRes.layerB.state).toBe("synthetic_valid");
    expect(noteTbdRes.layerC.state).toBe("unverified");
    expect(noteTbdRes.layerC.proof).toBeNull();
    expect(noteTbdRes.layerC.missingRequirements).toContain(
      "authorized_test_device",
    );
    expect(noteTbdRes.overallState).toBe("unverified");
    expect(noteTbdRes.proof).toBeNull();

    // Contradiction alongside singlePlatformLimitationNote="TBD" still rejects
    noteTbd.layerC!.authorization!.partnerCode = "OTHER-PARTNER";
    expectRejection(noteTbd, "layerC", "layer_c_partner_endpoint_mismatch");

    const noteEmpty = buildAndroidOnly("");
    expectRejection(
      noteEmpty,
      "layerC",
      "single_platform_limitation_note_missing",
    );

    const noteReal = buildAndroidOnly("Android-only pilot; iOS out of scope");
    expect(
      evaluateSyntheticLivePushBundle(noteReal, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");
  });
});

describe("Codex2 R7 offline receipt regressions", () => {
  it("R7-F1 enforces first-attempt ACK timeout even when final attempt records acknowledgedAtUtc", async () => {
    const withFinalAck = recoveryCase(true);
    withFinalAck.record.timestamps.partnerAcceptedAtUtc =
      withFinalAck.device.partnerAcceptedAtUtc = "2026-12-13T10:06:04.000Z";
    withFinalAck.last.acknowledgedAtUtc = "2026-12-13T10:07:05.000Z";
    expectRejection(
      withFinalAck.bundle,
      "layerB",
      "attempt_ack_timeout_exceeded",
    );

    const withoutFinalAck = recoveryCase(true);
    withoutFinalAck.record.timestamps.partnerAcceptedAtUtc =
      withoutFinalAck.device.partnerAcceptedAtUtc = "2026-12-13T10:06:04.000Z";
    expectRejection(
      withoutFinalAck.bundle,
      "layerB",
      "attempt_ack_timeout_exceeded",
    );

    vi.useFakeTimers();
    try {
      const { record } = recoveryCase(true);
      const rawJson = JSON.stringify({
        ...record.ack,
        status: "accepted",
      });
      const svc = new WebhookDispatchService(async () => ({
        ok: true,
        status: 200,
        text: () =>
          new Promise<string>((resolve) => {
            setTimeout(() => resolve(rawJson), 62_000);
          }),
      }));
      const pending = svc.dispatchAttempt({
        deliveryId: record.deliveryId,
        tenantId: record.tenantId,
        eventType: record.wireEvent,
        url: ENDPOINT_URL_SYNTH,
        secretValue: "test-signing-key",
        secretVersion: ENDPOINT_SECRET_VERSION,
        attempt: 1,
        payload: record.wirePayload,
        retryPolicy: record.deliveryContext.retryPolicySnapshot,
        partnerAckV1: {
          mode: "partner_ack_v1",
          expected: {
            notificationId: record.notificationId,
            deliveryId: record.deliveryId,
            partnerEntrySlug: record.entrySlug,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(62_000);
      const result = await pending;
      expect(result.status).toBe("queued");
      expect(result.partnerAckV1).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }

    const validSlowDb = recoveryCase(true);
    validSlowDb.record.timestamps.partnerAcceptedAtUtc =
      validSlowDb.device.partnerAcceptedAtUtc = "2026-12-13T10:05:04.000Z";
    validSlowDb.last.acknowledgedAtUtc = "2026-12-13T10:07:05.000Z";
    validSlowDb.record.outbox.deliveredAtUtc =
      validSlowDb.record.outbox.nextAttemptAtUtc =
      validSlowDb.record.deliveryContext.deliveredAtUtc =
        "2026-12-13T10:07:37.000Z";
    validSlowDb.device.deviceReceivedAtUtc = "2026-12-13T10:05:15.000Z";
    validSlowDb.dedupe.observedAtUtc = "2026-12-13T10:07:45.000Z";
    const validRes = evaluateSyntheticLivePushBundle(validSlowDb.bundle, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(validRes.overallState).toBe("synthetic_valid");
    expect(validRes.proof).toBeNull();
  });

  it("R7-F2 treats explicit placeholders in required B-1/2 correlation identifiers as unverified while preserving real IDs and single-sided mismatch rejections", () => {
    const replaceExactString = (
      node: unknown,
      target: string,
      replacement: string,
    ): void => {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          if (node[i] === target) {
            node[i] = replacement;
          } else {
            replaceExactString(node[i], target, replacement);
          }
        }
        return;
      }
      if (node && typeof node === "object") {
        const record = node as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          if (record[key] === target) {
            record[key] = replacement;
          } else {
            replaceExactString(record[key], target, replacement);
          }
        }
      }
    };

    const baselineB = createSyntheticBundle();
    baselineB.layerB!.deliveries = [baselineB.layerB!.deliveries![0]!];
    delete baselineB.layerC;
    expect(
      evaluateSyntheticLayerBEvidence(baselineB, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).state,
    ).toBe("synthetic_valid");

    const fields = [
      { key: "deliveryId", original: "deliv-synth-001", syncFullBundle: true },
      { key: "outboxId", original: "outbox-synth-001", syncFullBundle: true },
      { key: "orderId", original: "order-synth-001", syncFullBundle: true },
      { key: "rideRef", original: "ride-ref-synth-001", syncFullBundle: true },
      {
        key: "partnerUserRef",
        original: "opaque-resident-synth-a",
        syncFullBundle: true,
      },
    ] as const;

    for (const field of fields) {
      const bOnly = createSyntheticBundle();
      const d = bOnly.layerB!.deliveries![0]!;
      bOnly.layerB!.deliveries = [d];
      delete bOnly.layerC;
      replaceExactString(bOnly, field.original, "TBD");
      refreshWire(d);
      const resB = evaluateSyntheticLayerBEvidence(bOnly, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(resB.state).toBe("unverified");
      expect(resB.schemaValid).toBe(false);
      expect(resB.proof).toBeNull();
      expect(resB.summary).toBeNull();
      expect(resB.reasons).toEqual([]);
      expect(resB.missingRequirements).toContain(
        "partner_endpoint_receipt_and_durable_outbox_evidence",
      );

      if (field.syncFullBundle) {
        const full = createSyntheticBundle();
        replaceExactString(full, field.original, "TBD");
        for (const deliv of full.layerB!.deliveries!) {
          refreshWire(deliv);
        }
        const resFull = evaluateSyntheticLivePushBundle(full, {
          expectedCandidateSha: CANDIDATE_SHA,
        });
        expect(resFull.layerB.state).toBe("unverified");
        expect(resFull.layerB.missingRequirements).toContain(
          "partner_endpoint_receipt_and_durable_outbox_evidence",
        );
        expect(resFull.overallState).toBe("unverified");
        expect(resFull.proof).toBeNull();
      }
    }

    const mismatchCases: Array<{
      mutate: (d: LayerBDeliveryRecord) => void;
    }> = [
      {
        mutate: (d) => {
          d.deliveryId = "TBD";
        },
      },
      {
        mutate: (d) => {
          d.outboxId = "TBD";
        },
      },
      {
        mutate: (d) => {
          d.orderId = "TBD";
        },
      },
      {
        mutate: (d) => {
          d.rideRef = "TBD";
        },
      },
      {
        mutate: (d) => {
          d.partnerUserRef = "TBD";
        },
      },
    ];
    for (const mc of mismatchCases) {
      const bMismatch = createSyntheticBundle();
      const d = bMismatch.layerB!.deliveries![0]!;
      bMismatch.layerB!.deliveries = [d];
      delete bMismatch.layerC;
      mc.mutate(d);
      const resMismatch = evaluateSyntheticLayerBEvidence(bMismatch, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(resMismatch.state).toBe("rejected");
      expect(resMismatch.proof).toBeNull();
    }
  });

  it("R7-F3 allows post-IO unacknowledged unknown_db_failure lease recovery (e.g. 503 + commit fail) without faking automatic backoff or proving early receipt", async () => {
    const b503Only = recoveryCase(false);
    b503Only.first.httpStatus = 503;
    b503Only.record.http.status = b503Only.last.httpStatus = 202;
    b503Only.last.ackStatus = b503Only.record.ack.status = "accepted";
    const layerBOnly = evaluateSyntheticLayerBEvidence(b503Only.bundle, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(layerBOnly.state).toBe("synthetic_valid");
    expect(layerBOnly.proof).toBeNull();

    b503Only.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    const full503 = evaluateSyntheticLivePushBundle(b503Only.bundle, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(full503.overallState).toBe("synthetic_valid");
    expect(full503.proof).toBeNull();

    const otherPostIoVariants: Array<{
      httpStatus: number | null;
      reason: string;
    }> = [
      { httpStatus: 503, reason: "http_status_not_eligible" },
      { httpStatus: null, reason: "partner_notification_deadline" },
      { httpStatus: 200, reason: "read_aborted" },
    ];
    for (const variant of otherPostIoVariants) {
      const c = recoveryCase(false);
      c.first.httpStatus = variant.httpStatus;
      c.first.reason = variant.reason;
      c.record.http.status = c.last.httpStatus = 202;
      c.last.ackStatus = c.record.ack.status = "accepted";
      const res = evaluateSyntheticLayerBEvidence(c.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(res.state).toBe("synthetic_valid");
      expect(res.proof).toBeNull();
    }

    vi.useFakeTimers();
    try {
      const h = await harness();
      h.row.eventType = "receipt_ready";
      const normalFetch = h.fetch.getMockImplementation()!;
      h.fetch.mockImplementationOnce(async () => ({
        ok: false,
        status: 503,
        text: async () => "unavailable",
      }));
      h.repository.recordPushDeliveryOutcome.mockRejectedValueOnce(
        new Error("commit_failed"),
      );
      await expect(
        h.service.deliverPassengerNotification(h.row),
      ).rejects.toThrow(PassengerPushPersistenceUnknownError);
      expect(h.row.status).toBe("sending");
      expect(h.getContext()?.retryDisposition).toBeNull();

      await vi.advanceTimersByTimeAsync(120_001);
      h.fetch.mockImplementationOnce(normalFetch);
      const secondOutcome = await h.service.deliverPassengerNotification(h.row);
      expect(secondOutcome).toMatchObject({
        result: "delivered",
        attemptCount: 2,
      });
      expect(h.fetch).toHaveBeenCalledTimes(2);
      expect(h.fetch.mock.calls[1]![1]?.body).toBe(
        h.fetch.mock.calls[0]![1]?.body,
      );
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }

    const fakeAutomatic = recoveryCase(false);
    fakeAutomatic.first.httpStatus = 503;
    fakeAutomatic.first.retryDisposition = "automatic";
    fakeAutomatic.record.http.status = fakeAutomatic.last.httpStatus = 202;
    fakeAutomatic.last.ackStatus = fakeAutomatic.record.ack.status = "accepted";
    expectRejection(
      fakeAutomatic.bundle,
      "layerB",
      "retry_attempt_evidence_invalid",
    );

    const earlyReclaim = recoveryCase(false);
    earlyReclaim.first.httpStatus = 503;
    earlyReclaim.last.claimedAtUtc = "2026-12-13T10:07:00.999Z";
    earlyReclaim.record.http.status = earlyReclaim.last.httpStatus = 202;
    earlyReclaim.last.ackStatus = earlyReclaim.record.ack.status = "accepted";
    expectRejection(
      earlyReclaim.bundle,
      "layerB",
      "retry_lease_recovery_timestamp_invalid",
    );

    const badFence = recoveryCase(false);
    badFence.first.httpStatus = 503;
    badFence.last.fenceToken = badFence.first.fenceToken;
    badFence.record.http.status = badFence.last.httpStatus = 202;
    badFence.last.ackStatus = badFence.record.ack.status = "accepted";
    expectRejection(
      badFence.bundle,
      "layerB",
      "retry_fence_token_not_monotonic",
    );

    const alteredBytes = recoveryCase(false);
    alteredBytes.first.httpStatus = 503;
    alteredBytes.last.wirePayloadBytes =
      alteredBytes.last.wirePayloadBytes + " ";
    alteredBytes.record.http.status = alteredBytes.last.httpStatus = 202;
    alteredBytes.last.ackStatus = alteredBytes.record.ack.status = "accepted";
    expectRejection(
      alteredBytes.bundle,
      "layerB",
      "retry_payload_hash_mismatch",
    );

    const earlyDeviceOn503 = recoveryCase(false);
    earlyDeviceOn503.first.httpStatus = 503;
    earlyDeviceOn503.record.http.status =
      earlyDeviceOn503.last.httpStatus = 202;
    earlyDeviceOn503.last.ackStatus = earlyDeviceOn503.record.ack.status =
      "accepted";
    earlyDeviceOn503.device.deviceReceivedAtUtc = "2026-12-13T10:05:15.000Z";
    earlyDeviceOn503.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    expectRejection(
      earlyDeviceOn503.bundle,
      "layerC",
      "device_timestamp_invalid",
    );

    const preIoDup = recoveryCase(false);
    preIoDup.last.ackStatus = preIoDup.record.ack.status = "duplicate";
    expectRejection(
      preIoDup.bundle,
      "layerB",
      "unexpected_duplicate_on_first_attempt",
    );
  });

  it("R7-F4 compares non-wire UTC timestamps by strict parsed millisecond instant while rejecting 1ms drift, invalid timestamps, and altered retry wire bytes", () => {
    const deviceTsBundle = createSyntheticBundle();
    deviceTsBundle.layerC!.deviceDeliveries![0]!.partnerAcceptedAtUtc =
      "2026-12-13T10:00:04Z";
    const deviceTsRes = evaluateSyntheticLivePushBundle(deviceTsBundle, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(deviceTsRes.overallState).toBe("synthetic_valid");
    expect(deviceTsRes.proof).toBeNull();

    const ctxTsBundle = createSyntheticBundle();
    ctxTsBundle.layerB!.deliveries![0]!.deliveryContext.deliveredAtUtc =
      "2026-12-13T10:00:05Z";
    const ctxTsRes = evaluateSyntheticLivePushBundle(ctxTsBundle, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(ctxTsRes.overallState).toBe("synthetic_valid");
    expect(ctxTsRes.proof).toBeNull();

    const routeFreezeBundle = createSyntheticBundle();
    const d0 = routeFreezeBundle.layerB!.deliveries![0]!;
    const d3 = routeFreezeBundle.layerB!.deliveries![2]!;
    d3.route = structuredClone(d0.route);
    d3.route.frozenAtUtc = "2026-12-13T09:59:50Z";
    d3.orderId = d0.orderId;
    d3.rideRef = d0.rideRef;
    d3.eventSequence = 2;
    d3.wirePayload.data.event_sequence = 2;
    d3.wirePayload.data.ride_ref = d0.rideRef;
    d3.wirePayload.data.navigation = {
      type: "ride",
      ride_ref: d0.rideRef,
    };
    d3.deliveryContext.orderId = d0.orderId;
    d3.deliveryContext.eventSequence = 2;
    refreshWire(d3);
    routeFreezeBundle.layerC!.deviceDeliveries![1]!.orderId = d0.orderId;
    routeFreezeBundle.layerC!.deviceDeliveries![1]!.rideRef = d0.rideRef;
    routeFreezeBundle.layerC!.clickHandoffs![1]!.orderId = d0.orderId;
    routeFreezeBundle.layerC!.clickHandoffs![1]!.rideRef = d0.rideRef;
    expect(
      evaluateSyntheticLivePushBundle(routeFreezeBundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    const priorAckShort = recoveryCase(true);
    priorAckShort.first.acknowledgedAtUtc = "2026-12-13T10:05:04.000Z";
    priorAckShort.device.partnerAcceptedAtUtc = "2026-12-13T10:05:04Z";
    expect(
      evaluateSyntheticLivePushBundle(priorAckShort.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    const driftDevice = createSyntheticBundle();
    driftDevice.layerC!.deviceDeliveries![0]!.partnerAcceptedAtUtc =
      "2026-12-13T10:00:04.001Z";
    expectRejection(driftDevice, "layerC", "device_partner_timestamp_mismatch");

    const driftContext = createSyntheticBundle();
    driftContext.layerB!.deliveries![0]!.deliveryContext.deliveredAtUtc =
      "2026-12-13T10:00:05.001Z";
    expectRejection(
      driftContext,
      "layerB",
      "delivery_context_readback_mismatch",
    );

    const invalidDeviceTs = createSyntheticBundle();
    invalidDeviceTs.layerC!.deviceDeliveries![0]!.partnerAcceptedAtUtc =
      "2026-12-13T10:00:04+00:00";
    expectRejection(
      invalidDeviceTs,
      "layerC",
      "device_partner_timestamp_mismatch",
    );

    const impossibleCtxTs = createSyntheticBundle();
    impossibleCtxTs.layerB!.deliveries![0]!.deliveryContext.deliveredAtUtc =
      "2026-02-30T10:00:05Z";
    expectRejection(
      impossibleCtxTs,
      "layerB",
      "delivery_context_readback_mismatch",
    );

    const wireShortAttempt = retryCase();
    wireShortAttempt.last.wirePayloadBytes =
      wireShortAttempt.last.wirePayloadBytes.replace(
        "2026-12-13T10:05:00.000Z",
        "2026-12-13T10:05:00Z",
      );
    wireShortAttempt.last.wirePayloadHash = createHash("sha256")
      .update(wireShortAttempt.last.wirePayloadBytes)
      .digest("hex");
    expectRejection(
      wireShortAttempt.bundle,
      "layerB",
      "retry_payload_hash_mismatch",
    );
  });

  it("R7-F5 enforces fixed 4096-byte platform ACK cap when maxAckBodyBytes is declared while preserving omission, 4096, and legal JSON whitespace", () => {
    const makeBOnly = () => {
      const b = createSyntheticBundle();
      const d = b.layerB!.deliveries![0]!;
      b.layerB!.deliveries = [d];
      delete b.layerC;
      d.http.ackBodyBytes = Buffer.byteLength(JSON.stringify(d.ack), "utf8");
      return { b, d };
    };

    for (const badCap of [168, 1, 4097]) {
      const { b } = makeBOnly();
      b.layerB!.bindingSnapshot!.retryPolicySnapshot.maxAckBodyBytes = badCap;
      const res = evaluateSyntheticLayerBEvidence(b, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(res.state).toBe("rejected");
      expect(res.proof).toBeNull();
      expect(res.reasons.map((r) => r.code)).toContain(
        "retry_policy_snapshot_invalid",
      );
    }

    const { b: badCtxCap, d: badCtxD } = makeBOnly();
    Object.assign(badCtxD.deliveryContext.retryPolicySnapshot, {
      maxAckBodyBytes: 168,
    });
    const ctxRes = evaluateSyntheticLayerBEvidence(badCtxCap, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(ctxRes.state).toBe("rejected");
    expect(ctxRes.proof).toBeNull();
    expect(ctxRes.reasons.map((r) => r.code)).toContain(
      "retry_policy_snapshot_invalid",
    );

    const { b: omittedCap } = makeBOnly();
    delete omittedCap.layerB!.bindingSnapshot!.retryPolicySnapshot
      .maxAckBodyBytes;
    const omittedRes = evaluateSyntheticLayerBEvidence(omittedCap, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(omittedRes.state).toBe("synthetic_valid");
    expect(omittedRes.proof).toBeNull();

    const { b: exactCap } = makeBOnly();
    exactCap.layerB!.bindingSnapshot!.retryPolicySnapshot.maxAckBodyBytes = 4096;
    const exactRes = evaluateSyntheticLayerBEvidence(exactCap, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(exactRes.state).toBe("synthetic_valid");
    expect(exactRes.proof).toBeNull();

    const { b: whitespaceCap, d: whitespaceD } = makeBOnly();
    whitespaceD.http.ackBodyBytes =
      Buffer.byteLength(JSON.stringify(whitespaceD.ack), "utf8") + 32;
    whitespaceCap.layerB!.bindingSnapshot!.retryPolicySnapshot.maxAckBodyBytes = 4096;
    expect(
      evaluateSyntheticLayerBEvidence(whitespaceCap, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).state,
    ).toBe("synthetic_valid");

    delete whitespaceCap.layerB!.bindingSnapshot!.retryPolicySnapshot
      .maxAckBodyBytes;
    expect(
      evaluateSyntheticLayerBEvidence(whitespaceCap, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).state,
    ).toBe("synthetic_valid");
  });
});

describe("Codex2 R8 regressions", () => {
  it("R8-F1 allows post-IO eligible-HTTP (200/201/202) body-read deadline unknown_db_failure lease recovery without faking read_aborted or clearing httpStatus", async () => {
    for (const status of [200, 201, 202] as const) {
      for (const reason of [
        "partner_notification_deadline",
        undefined,
        null,
      ] as const) {
        const c = recoveryCase(false);
        c.first.httpStatus = status;
        if (reason === undefined) {
          delete c.first.reason;
        } else {
          c.first.reason = reason;
        }
        c.record.http.status = c.last.httpStatus = status;
        c.last.ackStatus = c.record.ack.status = "accepted";
        c.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";

        const layerBOnly = evaluateSyntheticLayerBEvidence(c.bundle, {
          expectedCandidateSha: CANDIDATE_SHA,
        });
        expect(layerBOnly.state).toBe("synthetic_valid");
        expect(layerBOnly.proof).toBeNull();

        const fullBundle = evaluateSyntheticLivePushBundle(c.bundle, {
          expectedCandidateSha: CANDIDATE_SHA,
        });
        expect(fullBundle.overallState).toBe("synthetic_valid");
        expect(fullBundle.proof).toBeNull();
      }
    }

    const dupAfterDeadline = recoveryCase(false);
    dupAfterDeadline.first.httpStatus = 202;
    dupAfterDeadline.first.reason = "partner_notification_deadline";
    dupAfterDeadline.record.http.status =
      dupAfterDeadline.last.httpStatus = 202;
    dupAfterDeadline.last.ackStatus = dupAfterDeadline.record.ack.status =
      "duplicate";
    dupAfterDeadline.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    const dupRes = evaluateSyntheticLivePushBundle(dupAfterDeadline.bundle, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(dupRes.overallState).toBe("synthetic_valid");
    expect(dupRes.proof).toBeNull();

    vi.useFakeTimers();
    try {
      const h = await harness();
      h.row.eventType = "receipt_ready";
      const normalFetch = h.fetch.getMockImplementation()!;
      const dispatchSpy = vi.spyOn(
        WebhookDispatchService.prototype,
        "dispatchAttempt",
      );
      h.fetch.mockImplementationOnce(async () => ({
        ok: true,
        status: 202,
        text: () =>
          new Promise<string>((resolve) =>
            setTimeout(() => resolve("late"), 62_000),
          ),
      }));
      h.repository.recordPushDeliveryOutcome.mockRejectedValueOnce(
        new Error("commit_failed"),
      );

      const firstRun = h.service.deliverPassengerNotification(h.row);
      const firstAssertion = expect(firstRun).rejects.toThrow(
        PassengerPushPersistenceUnknownError,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await firstAssertion;

      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      const firstDispatchResult = await dispatchSpy.mock.results[0]!.value;
      expect(firstDispatchResult).toMatchObject({
        httpStatus: 202,
        status: "queued",
      });
      expect(firstDispatchResult.partnerAckV1).toBeUndefined();
      expect(h.row.status).toBe("sending");
      expect(h.getContext()?.retryDisposition).toBeNull();

      await vi.advanceTimersByTimeAsync(110_001);
      h.fetch.mockImplementationOnce(normalFetch);
      const secondOutcome = await h.service.deliverPassengerNotification(h.row);
      expect(secondOutcome).toMatchObject({
        result: "delivered",
        attemptCount: 2,
      });
      expect(h.fetch).toHaveBeenCalledTimes(2);
      expect(h.fetch.mock.calls[1]![1]?.body).toBe(
        h.fetch.mock.calls[0]![1]?.body,
      );
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }

    for (const badReason of [
      "http_status_not_eligible",
      "network_error",
      "",
      "bogus_reason",
    ]) {
      const bad = recoveryCase(false);
      bad.first.httpStatus = 202;
      bad.first.reason = badReason;
      bad.record.http.status = bad.last.httpStatus = 202;
      bad.last.ackStatus = bad.record.ack.status = "accepted";
      expectRejection(bad.bundle, "layerB", "retry_attempt_evidence_invalid");
    }

    const earlyDeviceOn202Deadline = recoveryCase(false);
    earlyDeviceOn202Deadline.first.httpStatus = 202;
    earlyDeviceOn202Deadline.first.reason = "partner_notification_deadline";
    earlyDeviceOn202Deadline.record.http.status =
      earlyDeviceOn202Deadline.last.httpStatus = 202;
    earlyDeviceOn202Deadline.last.ackStatus =
      earlyDeviceOn202Deadline.record.ack.status = "accepted";
    earlyDeviceOn202Deadline.device.deviceReceivedAtUtc =
      "2026-12-13T10:05:15.000Z";
    earlyDeviceOn202Deadline.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    expectRejection(
      earlyDeviceOn202Deadline.bundle,
      "layerC",
      "device_timestamp_invalid",
    );

    const earlyReclaim = recoveryCase(false);
    earlyReclaim.first.httpStatus = 202;
    earlyReclaim.first.reason = "partner_notification_deadline";
    earlyReclaim.last.claimedAtUtc = "2026-12-13T10:07:00.999Z";
    earlyReclaim.record.http.status = earlyReclaim.last.httpStatus = 202;
    earlyReclaim.last.ackStatus = earlyReclaim.record.ack.status = "accepted";
    expectRejection(
      earlyReclaim.bundle,
      "layerB",
      "retry_lease_recovery_timestamp_invalid",
    );

    const badFence = recoveryCase(false);
    badFence.first.httpStatus = 202;
    badFence.first.reason = "partner_notification_deadline";
    badFence.last.fenceToken = badFence.first.fenceToken;
    badFence.record.http.status = badFence.last.httpStatus = 202;
    badFence.last.ackStatus = badFence.record.ack.status = "accepted";
    expectRejection(
      badFence.bundle,
      "layerB",
      "retry_fence_token_not_monotonic",
    );

    const alteredBytes = recoveryCase(false);
    alteredBytes.first.httpStatus = 202;
    alteredBytes.first.reason = "partner_notification_deadline";
    alteredBytes.last.wirePayloadBytes =
      alteredBytes.last.wirePayloadBytes + " ";
    alteredBytes.record.http.status = alteredBytes.last.httpStatus = 202;
    alteredBytes.last.ackStatus = alteredBytes.record.ack.status = "accepted";
    expectRejection(
      alteredBytes.bundle,
      "layerB",
      "retry_payload_hash_mismatch",
    );

    const fakeAutomatic = recoveryCase(false);
    fakeAutomatic.first.httpStatus = 202;
    fakeAutomatic.first.reason = "partner_notification_deadline";
    fakeAutomatic.first.retryDisposition = "automatic";
    fakeAutomatic.record.http.status = fakeAutomatic.last.httpStatus = 202;
    fakeAutomatic.last.ackStatus = fakeAutomatic.record.ack.status = "accepted";
    expectRejection(
      fakeAutomatic.bundle,
      "layerB",
      "retry_attempt_evidence_invalid",
    );

    for (const baseline of [
      {
        httpStatus: 503 as number | null,
        reason: undefined as string | undefined,
        dispatchedCount: 2,
      },
      {
        httpStatus: 200 as number | null,
        reason: "read_aborted" as string | undefined,
        dispatchedCount: 2,
      },
      {
        httpStatus: null,
        reason: undefined as string | undefined,
        dispatchedCount: 1,
      },
    ]) {
      const b = recoveryCase(false);
      b.first.httpStatus = baseline.httpStatus;
      if (baseline.reason !== undefined) {
        b.first.reason = baseline.reason;
      } else {
        delete b.first.reason;
      }
      b.record.http.status = b.last.httpStatus = 202;
      b.last.ackStatus = b.record.ack.status = "accepted";
      b.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
      if (baseline.dispatchedCount === 1) {
        b.dedupe.resendSource = "partner_resend";
        b.dedupe.resendAttemptCount = 2;
        b.dedupe.partnerResendDispatches = [
          {
            resendIndex: 1,
            dispatchedAtUtc: "2026-12-13T10:07:06.000Z",
            providerDispatchRef: "provider-disp-r8-preio-001",
          },
          {
            resendIndex: 2,
            dispatchedAtUtc: "2026-12-13T10:07:08.000Z",
            providerDispatchRef: "provider-disp-r8-preio-002",
          },
        ];
      }
      expect(
        evaluateSyntheticLayerBEvidence(b.bundle, {
          expectedCandidateSha: CANDIDATE_SHA,
        }).state,
      ).toBe("synthetic_valid");
      expect(
        evaluateSyntheticLivePushBundle(b.bundle, {
          expectedCandidateSha: CANDIDATE_SHA,
        }).overallState,
      ).toBe("synthetic_valid");
    }
  });

  it("R8-F2 validates attempt failedAtUtc and nextAttemptAtUtc by outcome on final partner_accepted and unknown_db_failure", () => {
    const finalFailed = retryCase();
    finalFailed.last.failedAtUtc = "2026-12-13T10:05:14.000Z";
    expectRejection(
      finalFailed.bundle,
      "layerB",
      "retry_attempt_evidence_invalid",
    );

    const finalInvalidFailed = retryCase();
    finalInvalidFailed.last.failedAtUtc = "not-a-timestamp";
    expectRejection(
      finalInvalidFailed.bundle,
      "layerB",
      "retry_attempt_evidence_invalid",
    );

    const finalWrongNext = retryCase();
    finalWrongNext.last.nextAttemptAtUtc = "2026-12-13T10:05:34.000Z";
    expectRejection(
      finalWrongNext.bundle,
      "layerB",
      "retry_attempt_timestamp_invalid",
    );

    const finalInvalidNext = retryCase();
    finalInvalidNext.last.nextAttemptAtUtc = "not-a-timestamp";
    expectRejection(
      finalInvalidNext.bundle,
      "layerB",
      "retry_attempt_timestamp_invalid",
    );

    const finalDriftNext = retryCase();
    finalDriftNext.last.nextAttemptAtUtc = "2026-12-13T10:05:16.001Z";
    expectRejection(
      finalDriftNext.bundle,
      "layerB",
      "retry_attempt_timestamp_invalid",
    );

    const finalBothBad = retryCase();
    finalBothBad.last.failedAtUtc = "2026-12-13T10:05:14.000Z";
    finalBothBad.last.nextAttemptAtUtc = "2026-12-13T10:05:34.000Z";
    const finalBothRes = evaluateSyntheticLivePushBundle(finalBothBad.bundle, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(finalBothRes.overallState).toBe("rejected");
    expect(finalBothRes.proof).toBeNull();
    expect(finalBothRes.layerB.reasons.map((r) => r.code)).toContain(
      "retry_attempt_evidence_invalid",
    );
    expect(finalBothRes.layerB.reasons.map((r) => r.code)).toContain(
      "retry_attempt_timestamp_invalid",
    );

    const finalNullFields = retryCase();
    finalNullFields.last.failedAtUtc = null;
    finalNullFields.last.nextAttemptAtUtc = null;
    expect(
      evaluateSyntheticLivePushBundle(finalNullFields.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    for (const matchingNext of [
      "2026-12-13T10:05:16.000Z",
      "2026-12-13T10:05:16Z",
    ]) {
      const finalMatchingNext = retryCase();
      finalMatchingNext.last.nextAttemptAtUtc = matchingNext;
      const res = evaluateSyntheticLivePushBundle(finalMatchingNext.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(res.overallState).toBe("synthetic_valid");
      expect(res.proof).toBeNull();
    }

    const unknownEarlyFailed = recoveryCase(false);
    unknownEarlyFailed.first.httpStatus = 503;
    unknownEarlyFailed.first.failedAtUtc = "2026-12-13T10:04:13Z";
    unknownEarlyFailed.record.http.status =
      unknownEarlyFailed.last.httpStatus = 202;
    unknownEarlyFailed.last.ackStatus = unknownEarlyFailed.record.ack.status =
      "accepted";
    expectRejection(
      unknownEarlyFailed.bundle,
      "layerB",
      "retry_attempt_timestamp_invalid",
    );

    const unknownInvalidFailed = recoveryCase(false);
    unknownInvalidFailed.first.httpStatus = 503;
    unknownInvalidFailed.first.failedAtUtc = "not-a-timestamp";
    unknownInvalidFailed.record.http.status =
      unknownInvalidFailed.last.httpStatus = 202;
    unknownInvalidFailed.last.ackStatus =
      unknownInvalidFailed.record.ack.status = "accepted";
    expectRejection(
      unknownInvalidFailed.bundle,
      "layerB",
      "retry_attempt_timestamp_invalid",
    );

    const unknownAfterGen = recoveryCase(false);
    unknownAfterGen.first.httpStatus = 503;
    unknownAfterGen.first.failedAtUtc = "2026-12-13T10:25:00.000Z";
    unknownAfterGen.record.http.status = unknownAfterGen.last.httpStatus = 202;
    unknownAfterGen.last.ackStatus = unknownAfterGen.record.ack.status =
      "accepted";
    expectRejection(
      unknownAfterGen.bundle,
      "layerB",
      "retry_attempt_timestamp_invalid",
    );

    const unknownBeforeDeadline = recoveryCase(false);
    unknownBeforeDeadline.first.httpStatus = 202;
    unknownBeforeDeadline.first.reason = "partner_notification_deadline";
    unknownBeforeDeadline.first.failedAtUtc = "2026-12-13T10:05:05.000Z";
    unknownBeforeDeadline.record.http.status =
      unknownBeforeDeadline.last.httpStatus = 202;
    unknownBeforeDeadline.last.ackStatus =
      unknownBeforeDeadline.record.ack.status = "accepted";
    expectRejection(
      unknownBeforeDeadline.bundle,
      "layerB",
      "retry_attempt_timestamp_invalid",
    );

    const postAckBeforeAck = recoveryCase(true);
    postAckBeforeAck.first.acknowledgedAtUtc = "2026-12-13T10:05:04.000Z";
    postAckBeforeAck.first.failedAtUtc = "2026-12-13T10:05:03.000Z";
    expectRejection(
      postAckBeforeAck.bundle,
      "layerB",
      "retry_attempt_timestamp_invalid",
    );

    const unknownBadNext = recoveryCase(false);
    unknownBadNext.first.httpStatus = 503;
    unknownBadNext.first.nextAttemptAtUtc = "2026-12-13T10:05:13.000Z";
    unknownBadNext.record.http.status = unknownBadNext.last.httpStatus = 202;
    unknownBadNext.last.ackStatus = unknownBadNext.record.ack.status =
      "accepted";
    expectRejection(
      unknownBadNext.bundle,
      "layerB",
      "retry_lease_recovery_timestamp_invalid",
    );

    for (const validPatch of [
      { failedAtUtc: undefined, nextAttemptAtUtc: undefined },
      { failedAtUtc: null, nextAttemptAtUtc: null },
      {
        failedAtUtc: "2026-12-13T10:05:03.000Z",
        nextAttemptAtUtc: undefined,
      },
      {
        failedAtUtc: "2026-12-13T10:07:02.000Z",
        nextAttemptAtUtc: "2026-12-13T10:07:01Z",
      },
    ]) {
      const ok = recoveryCase(false);
      ok.first.httpStatus = 503;
      if (validPatch.failedAtUtc === undefined) {
        delete ok.first.failedAtUtc;
      } else {
        ok.first.failedAtUtc = validPatch.failedAtUtc;
      }
      if (validPatch.nextAttemptAtUtc === undefined) {
        delete ok.first.nextAttemptAtUtc;
      } else {
        ok.first.nextAttemptAtUtc = validPatch.nextAttemptAtUtc;
      }
      ok.record.http.status = ok.last.httpStatus = 202;
      ok.last.ackStatus = ok.record.ack.status = "accepted";
      ok.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
      const res = evaluateSyntheticLivePushBundle(ok.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(res.overallState).toBe("synthetic_valid");
      expect(res.proof).toBeNull();
    }

    const deadlineAtBound = recoveryCase(false);
    deadlineAtBound.first.httpStatus = 202;
    deadlineAtBound.first.reason = "partner_notification_deadline";
    deadlineAtBound.first.failedAtUtc = "2026-12-13T10:05:12.000Z";
    deadlineAtBound.record.http.status = deadlineAtBound.last.httpStatus = 202;
    deadlineAtBound.last.ackStatus = deadlineAtBound.record.ack.status =
      "accepted";
    deadlineAtBound.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    expect(
      evaluateSyntheticLivePushBundle(deadlineAtBound.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");

    const autoRetry = retryCase();
    expect(
      evaluateSyntheticLivePushBundle(autoRetry.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      }).overallState,
    ).toBe("synthetic_valid");
  });
});

describe("Codex2 R9 regressions", () => {
  it("R9-F1 rejects post-ACK unknown_db_failure failedAtUtc earlier than attributed partnerAcceptedAtUtc across accepted/duplicate and omitted/null/explicit ACK forms", async () => {
    const buildThreeAttemptCase = () => {
      const scenario = retryCase();
      const { record, last, device, click, dedupe } = scenario;
      const middle: NonNullable<LayerBDeliveryRecord["attempts"]>[number] = {
        ...structuredClone(last),
        attemptNumber: 2,
        fenceToken: 8,
        outcome: "unknown_db_failure",
        retryDisposition: null,
        failureReason: null,
        claimedAtUtc: "2026-12-13T10:05:13.000Z",
        leaseExpiresAtUtc: "2026-12-13T10:07:13.000Z",
        attemptedAtUtc: "2026-12-13T10:05:13.000Z",
        httpStatus: 201,
        ackStatus: "duplicate",
        receiptId: record.ack.receipt_id,
      };
      delete middle.acknowledgedAtUtc;
      delete middle.failedAtUtc;
      delete middle.nextAttemptAtUtc;
      last.attemptNumber = 3;
      last.fenceToken = 9;
      last.claimedAtUtc = "2026-12-13T10:07:13.000Z";
      last.attemptedAtUtc = "2026-12-13T10:07:14.000Z";
      last.acknowledgedAtUtc = "2026-12-13T10:07:15.000Z";
      last.outcome = "partner_accepted";
      last.httpStatus = 201;
      last.ackStatus = "duplicate";
      last.receiptId = record.ack.receipt_id;
      record.attempts = [scenario.first, middle, last];
      record.outbox.attemptCount = 3;
      record.claim.fenceToken = 9;
      record.pushDeliveryReceipt.fenceToken = 9;
      record.outbox.deliveredAtUtc =
        record.outbox.nextAttemptAtUtc =
        record.deliveryContext.deliveredAtUtc =
          "2026-12-13T10:07:16.000Z";
      record.timestamps.partnerAcceptedAtUtc = device.partnerAcceptedAtUtc =
        "2026-12-13T10:05:15Z";
      dedupe.resendAttemptCount = 3;
      dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
      click.clickedAtUtc = "2026-12-13T10:07:24.000Z";
      click.openedAtUtc = "2026-12-13T10:07:26.000Z";
      device.deviceReceivedAtUtc = "2026-12-13T10:07:18.000Z";
      return { ...scenario, middle };
    };

    // 1. 2-attempt recoveryCase(true) (accepted): tAcc attributed to first attempt (10:05:04Z), failedAtUtc 1ms earlier -> rejected (with and without layerC, across omitted/null first.acknowledgedAtUtc & last.acknowledgedAtUtc)
    for (const firstAck of [undefined, null] as const) {
      for (const lastAck of [
        undefined,
        null,
        "2026-12-13T10:07:05.000Z",
      ] as const) {
        const c = recoveryCase(true);
        c.record.timestamps.partnerAcceptedAtUtc =
          c.device.partnerAcceptedAtUtc = "2026-12-13T10:05:04Z";
        if (firstAck === undefined) {
          delete c.first.acknowledgedAtUtc;
        } else {
          c.first.acknowledgedAtUtc = firstAck;
        }
        if (lastAck === undefined) {
          delete c.last.acknowledgedAtUtc;
        } else {
          c.last.acknowledgedAtUtc = lastAck;
        }
        c.first.failedAtUtc = "2026-12-13T10:05:03.999Z";
        c.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";

        const fullRes = evaluateSyntheticLivePushBundle(c.bundle, {
          expectedCandidateSha: c.bundle.candidateSha,
        });
        expect(fullRes.overallState).toBe("rejected");
        expect(fullRes.proof).toBeNull();
        expect(fullRes.layerB.reasons).toContainEqual(
          expect.objectContaining({
            code: "retry_attempt_timestamp_invalid",
            path: "layerB.deliveries[1].attempts[0].failedAtUtc",
          }),
        );

        const bOnly = structuredClone(c.bundle);
        delete bOnly.layerC;
        const bOnlyRes = evaluateSyntheticLayerBEvidence(bOnly, {
          expectedCandidateSha: bOnly.candidateSha,
        });
        expect(bOnlyRes.state).toBe("rejected");
        expect(bOnlyRes.proof).toBeNull();
        expect(bOnlyRes.reasons).toContainEqual(
          expect.objectContaining({
            code: "retry_attempt_timestamp_invalid",
            path: "layerB.deliveries[1].attempts[0].failedAtUtc",
          }),
        );
      }
    }

    // 2. 3-attempt case (duplicate + unknown_db_failure on middle attempt): tAcc=10:05:15Z, middle.failedAtUtc < 10:05:15Z -> rejected; >= or omitted/null -> valid
    for (const midAck of [undefined, null] as const) {
      for (const badFail of [
        "2026-12-13T10:05:14Z",
        "2026-12-13T10:05:14.999Z",
      ]) {
        const c = buildThreeAttemptCase();
        if (midAck === undefined) {
          delete c.middle.acknowledgedAtUtc;
        } else {
          c.middle.acknowledgedAtUtc = midAck;
        }
        c.middle.failedAtUtc = badFail;

        const fullRes = evaluateSyntheticLivePushBundle(c.bundle, {
          expectedCandidateSha: c.bundle.candidateSha,
        });
        expect(fullRes.overallState).toBe("rejected");
        expect(fullRes.proof).toBeNull();
        expect(fullRes.layerB.reasons).toContainEqual(
          expect.objectContaining({
            code: "retry_attempt_timestamp_invalid",
            path: "layerB.deliveries[1].attempts[1].failedAtUtc",
          }),
        );

        const bOnly = structuredClone(c.bundle);
        delete bOnly.layerC;
        const bOnlyRes = evaluateSyntheticLayerBEvidence(bOnly, {
          expectedCandidateSha: bOnly.candidateSha,
        });
        expect(bOnlyRes.state).toBe("rejected");
        expect(bOnlyRes.proof).toBeNull();
        expect(bOnlyRes.reasons).toContainEqual(
          expect.objectContaining({
            code: "retry_attempt_timestamp_invalid",
            path: "layerB.deliveries[1].attempts[1].failedAtUtc",
          }),
        );
      }

      for (const okFail of [
        "2026-12-13T10:05:15.000Z",
        "2026-12-13T10:05:15.001Z",
        undefined,
        null,
      ] as const) {
        const c = buildThreeAttemptCase();
        if (midAck === undefined) {
          delete c.middle.acknowledgedAtUtc;
        } else {
          c.middle.acknowledgedAtUtc = midAck;
        }
        if (okFail === undefined) {
          delete c.middle.failedAtUtc;
        } else {
          c.middle.failedAtUtc = okFail;
        }
        const res = evaluateSyntheticLivePushBundle(c.bundle, {
          expectedCandidateSha: c.bundle.candidateSha,
        });
        expect(res.overallState).toBe("synthetic_valid");
        expect(res.proof).toBeNull();
      }
    }

    // 3. Explicit first.acknowledgedAtUtc control (rejects < ACK without duplicate errors, accepts >= ACK)
    const explicitBad = recoveryCase(true);
    explicitBad.record.timestamps.partnerAcceptedAtUtc =
      explicitBad.device.partnerAcceptedAtUtc = "2026-12-13T10:05:04Z";
    explicitBad.first.acknowledgedAtUtc = "2026-12-13T10:05:04Z";
    explicitBad.first.failedAtUtc = "2026-12-13T10:05:03.999Z";
    explicitBad.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
    const explicitBadRes = evaluateSyntheticLivePushBundle(explicitBad.bundle, {
      expectedCandidateSha: explicitBad.bundle.candidateSha,
    });
    expect(explicitBadRes.overallState).toBe("rejected");
    expect(explicitBadRes.proof).toBeNull();
    expect(
      explicitBadRes.layerB.reasons.filter(
        (r) =>
          r.code === "retry_attempt_timestamp_invalid" &&
          r.path === "layerB.deliveries[1].attempts[0].failedAtUtc",
      ),
    ).toHaveLength(1);

    for (const okFail of [
      "2026-12-13T10:05:04.000Z",
      "2026-12-13T10:05:04.001Z",
    ]) {
      const explicitOk = recoveryCase(true);
      explicitOk.record.timestamps.partnerAcceptedAtUtc =
        explicitOk.device.partnerAcceptedAtUtc = "2026-12-13T10:05:04Z";
      explicitOk.first.acknowledgedAtUtc = "2026-12-13T10:05:04Z";
      explicitOk.first.failedAtUtc = okFail;
      explicitOk.dedupe.observedAtUtc = "2026-12-13T10:07:22.000Z";
      const res = evaluateSyntheticLivePushBundle(explicitOk.bundle, {
        expectedCandidateSha: explicitOk.bundle.candidateSha,
      });
      expect(res.overallState).toBe("synthetic_valid");
      expect(res.proof).toBeNull();
    }

    // 4. Positive boundaries: equal/after/omitted/null with early receipt & slow DB; tAcc pointing to final attempt does NOT constrain prior attempt failedAtUtc
    for (const okFail of [
      "2026-12-13T10:05:04.000Z",
      "2026-12-13T10:05:04.001Z",
      undefined,
      null,
    ] as const) {
      const validEarlySlowDb = recoveryCase(true);
      validEarlySlowDb.record.timestamps.partnerAcceptedAtUtc =
        validEarlySlowDb.device.partnerAcceptedAtUtc = "2026-12-13T10:05:04Z";
      delete validEarlySlowDb.first.acknowledgedAtUtc;
      if (okFail === undefined) {
        delete validEarlySlowDb.first.failedAtUtc;
      } else {
        validEarlySlowDb.first.failedAtUtc = okFail;
      }
      validEarlySlowDb.last.acknowledgedAtUtc = "2026-12-13T10:07:05.000Z";
      validEarlySlowDb.record.outbox.deliveredAtUtc =
        validEarlySlowDb.record.outbox.nextAttemptAtUtc =
        validEarlySlowDb.record.deliveryContext.deliveredAtUtc =
          "2026-12-13T10:07:37.000Z";
      validEarlySlowDb.device.deviceReceivedAtUtc = "2026-12-13T10:05:15.000Z";
      validEarlySlowDb.dedupe.observedAtUtc = "2026-12-13T10:07:45.000Z";
      const res = evaluateSyntheticLivePushBundle(validEarlySlowDb.bundle, {
        expectedCandidateSha: validEarlySlowDb.bundle.candidateSha,
      });
      expect(res.overallState).toBe("synthetic_valid");
      expect(res.proof).toBeNull();
    }

    const finalTAccDoesNotConstrainPrior = recoveryCase(true);
    delete finalTAccDoesNotConstrainPrior.first.acknowledgedAtUtc;
    finalTAccDoesNotConstrainPrior.first.failedAtUtc =
      "2026-12-13T10:05:04.000Z";
    finalTAccDoesNotConstrainPrior.record.timestamps.partnerAcceptedAtUtc =
      finalTAccDoesNotConstrainPrior.device.partnerAcceptedAtUtc =
        "2026-12-13T10:07:05.000Z";
    finalTAccDoesNotConstrainPrior.dedupe.observedAtUtc =
      "2026-12-13T10:07:22.000Z";
    const finalTAccRes = evaluateSyntheticLivePushBundle(
      finalTAccDoesNotConstrainPrior.bundle,
      {
        expectedCandidateSha:
          finalTAccDoesNotConstrainPrior.bundle.candidateSha,
      },
    );
    expect(finalTAccRes.overallState).toBe("synthetic_valid");
    expect(finalTAccRes.proof).toBeNull();

    // 5. Formal production runtime probe (deliverPassengerNotification + fake timers): ACK read completes at 10:05:04Z before recordPushDeliveryOutcome commit failure
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T10:05:02.000Z"));
    try {
      const h = await harness();
      h.row.eventType = "receipt_ready";
      const normalFetch = h.fetch.getMockImplementation()!;
      const outcomeCallTimes: string[] = [];
      h.fetch.mockImplementationOnce(async (url, init) => {
        const resp = await normalFetch(url, init);
        return {
          ok: resp.ok,
          status: resp.status,
          text: () =>
            new Promise<string>((resolve) => {
              setTimeout(() => {
                void resp.text!().then(resolve);
              }, 2_000);
            }),
        };
      });
      h.repository.recordPushDeliveryOutcome.mockImplementationOnce(
        async () => {
          outcomeCallTimes.push(new Date().toISOString());
          throw new Error("commit_failed");
        },
      );

      const firstRun = h.service.deliverPassengerNotification(h.row);
      const firstAssertion = expect(firstRun).rejects.toThrow(
        PassengerPushPersistenceUnknownError,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.repository.recordPushDeliveryOutcome).toHaveBeenCalledTimes(0);

      await vi.advanceTimersByTimeAsync(1_000);
      await firstAssertion;
      expect(outcomeCallTimes).toEqual(["2026-12-13T10:05:04.000Z"]);
      expect(h.row.status).toBe("sending");
      expect(h.getContext()?.retryDisposition).toBeNull();

      await vi.advanceTimersByTimeAsync(120_001);
      const secondOutcome = await h.service.deliverPassengerNotification(h.row);
      expect(secondOutcome).toMatchObject({
        result: "delivered",
        attemptCount: 2,
      });
      expect(h.fetch).toHaveBeenCalledTimes(2);
      expect(h.fetch.mock.calls[1]![1]?.body).toBe(
        h.fetch.mock.calls[0]![1]?.body,
      );
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
