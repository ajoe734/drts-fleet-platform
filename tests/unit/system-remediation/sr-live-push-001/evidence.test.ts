import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateLayerBEvidence,
  evaluateLayerCEvidence,
  evaluateLivePushAcceptanceBundle,
  loadAndEvaluateLayerFromEnv,
  type LayerBDeliveryRecord,
  type LivePushAcceptanceBundle,
} from "../../../e2e/system-remediation/sr-live-push-001/evidence";

/**
 * Offline synthetic regression suite for SR-LIVE-PUSH-001 evidence validator.
 *
 * IMPORTANT: All fixtures in this file are strictly de-identified synthetic test
 * structures used ONLY to verify offline parsing, correlation, and rejection rules.
 * They are NOT live partner/device acceptance evidence.
 */

const BASE_SHA = "1111111111111111111111111111111111111111";
const CANDIDATE_SHA = "2222222222222222222222222222222222222222";
const OTHER_SHA = "3333333333333333333333333333333333333333";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

function buildDeliveryRecord(
  overrides: Partial<LayerBDeliveryRecord> = {},
): LayerBDeliveryRecord {
  const outboxId = overrides.outboxId ?? "outbox-synth-001";
  const notificationId = overrides.notificationId ?? outboxId;
  const deliveryId = overrides.deliveryId ?? "deliv-synth-001";
  const orderId = overrides.orderId ?? "order-synth-001";
  const rideRef = overrides.rideRef ?? "ride-ref-synth-001";
  const entrySlug = overrides.entrySlug ?? "entry-synth-alpha";
  const eventSequence = overrides.eventSequence ?? 1;
  const wirePayloadHash = overrides.wirePayloadHash ?? HASH_A;
  const receiptId = overrides.ack?.receipt_id ?? "partner-rcpt-synth-001";
  const deliveredAtUtc =
    overrides.outbox?.deliveredAtUtc ?? "2026-12-13T10:00:05.000Z";

  return {
    candidateSha: CANDIDATE_SHA,
    deployedSha: CANDIDATE_SHA,
    outboxId,
    notificationId,
    deliveryId,
    orderId,
    rideRef,
    entrySlug,
    tenantId: "tenant-synth-001",
    partnerId: "partner-synth-001",
    eventType: "assignment_disclosure_ready",
    wireEvent: "passenger.assignment_disclosure_ready.v1",
    eventSequence,
    wirePayload: {
      event: "passenger.assignment_disclosure_ready.v1",
      deliveryId,
      occurredAt: "2026-12-13T10:00:00.000Z",
      tenantId: "tenant-synth-001",
      data: {
        schema_version: "1.0",
        notification_id: notificationId,
        partner_entry_slug: entrySlug,
        recipient: { partner_user_ref: "opaque-resident-synth-01" },
        ride_ref: rideRef,
        event_sequence: eventSequence,
        assignment_version: 1,
        expires_at: "2026-12-13T10:10:00.000Z",
        message: "車輛已安排，請回行程查看。",
        navigation: { type: "ride", ride_ref: rideRef },
      },
    },
    wirePayloadHash,
    http: {
      status: 200,
      redirectFollowed: false,
      dnsResolvedPrivateIp: false,
      hmacVerified: true,
      ackBodyBytes: 184,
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
      deliveredAtUtc,
      partnerNotification: {
        deliveryTarget: "partner_endpoint",
        deliveryStage: "partner_accepted",
        downstreamStatus: "unknown",
        receiptId,
        failureReason: null,
        retryDisposition: "none",
      },
    },
    deliveryContext: {
      outboxId,
      deliveryId,
      orderId,
      entrySlug,
      bindingId: "binding-synth-001",
      bindingVersion: 3,
      endpointFingerprint: "fp-synth-v3",
      eventSequence,
      wirePayloadHash,
      deliveryTarget: "partner_endpoint",
      deliveryStage: "partner_accepted",
      downstreamStatus: "unknown",
      receiptId,
      deliveredAtUtc,
    },
    pushDeliveryReceipt: {
      outboxId,
      localReceiptRowId: "00000000-0000-4000-8000-000000000101",
      providerAckState: "provider_acknowledged",
      providerMessageRef: receiptId,
    },
    claim: {
      claimState: "released",
      fenceToken: 7,
    },
    serviceReadback: {
      result: "delivered",
    },
    timestamps: {
      occurredAtUtc: "2026-12-13T10:00:00.000Z",
      queuedAtUtc: "2026-12-13T10:00:01.000Z",
      firstAttemptAtUtc: "2026-12-13T10:00:02.000Z",
      partnerAcceptedAtUtc: "2026-12-13T10:00:04.000Z",
    },
    ...overrides,
  };
}

function createSyntheticBundle(): LivePushAcceptanceBundle {
  const delivery1 = buildDeliveryRecord();
  const delivery2 = buildDeliveryRecord({
    outboxId: "outbox-synth-002",
    notificationId: "outbox-synth-002",
    deliveryId: "deliv-synth-002",
    orderId: "order-synth-002",
    rideRef: "ride-ref-synth-002",
    eventType: "receipt_ready",
    wireEvent: "passenger.receipt_ready.v1",
    eventSequence: 1,
    wirePayload: {
      event: "passenger.receipt_ready.v1",
      deliveryId: "deliv-synth-002",
      occurredAt: "2026-12-13T10:05:00.000Z",
      tenantId: "tenant-synth-001",
      data: {
        schema_version: "1.0",
        notification_id: "outbox-synth-002",
        partner_entry_slug: "entry-synth-alpha",
        recipient: { partner_user_ref: "opaque-resident-synth-02" },
        ride_ref: "ride-ref-synth-002",
        event_sequence: 1,
        assignment_version: 2,
        expires_at: "2026-12-20T10:05:00.000Z",
        message: "乘車證明已備妥，請回行程查看。",
        navigation: { type: "ride", ride_ref: "ride-ref-synth-002" },
      },
    },
    wirePayloadHash: HASH_B,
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
      deliveredAtUtc: "2026-12-13T10:05:06.000Z",
      partnerNotification: {
        deliveryTarget: "partner_endpoint",
        deliveryStage: "partner_accepted",
        downstreamStatus: "unknown",
        receiptId: "partner-rcpt-synth-002",
        failureReason: null,
        retryDisposition: "none",
      },
    },
    deliveryContext: {
      outboxId: "outbox-synth-002",
      deliveryId: "deliv-synth-002",
      orderId: "order-synth-002",
      entrySlug: "entry-synth-alpha",
      bindingId: "binding-synth-001",
      bindingVersion: 3,
      endpointFingerprint: "fp-synth-v3",
      eventSequence: 1,
      wirePayloadHash: HASH_B,
      deliveryTarget: "partner_endpoint",
      deliveryStage: "partner_accepted",
      downstreamStatus: "unknown",
      receiptId: "partner-rcpt-synth-002",
      deliveredAtUtc: "2026-12-13T10:05:06.000Z",
    },
    pushDeliveryReceipt: {
      outboxId: "outbox-synth-002",
      localReceiptRowId: "00000000-0000-4000-8000-000000000202",
      providerAckState: "provider_acknowledged",
      providerMessageRef: "partner-rcpt-synth-002",
    },
    claim: {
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

  return {
    schemaVersion: "1.0",
    // Synthetic fixture deliberately uses the live schema shape to exercise
    // positive parsing and correlation offline (never treated as live).
    evidenceSource: "live_authorized",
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
        endpointUrl: "https://notify-sandbox.partner-example.com/v1/push",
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
        version: 3,
        state: "ready",
        entryStatus: "active",
        webhookStatus: "active",
        validatedEndpointFingerprint: "fp-synth-v3",
        currentEndpointFingerprint: "fp-synth-v3",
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
        endpointEvents: [
          "passenger.assignment_disclosure_ready.v1",
          "passenger.assignment_replaced.v1",
          "passenger.eta_changed.v1",
          "passenger.driver_arrived.v1",
          "passenger.receipt_ready.v1",
        ],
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
      deliveries: [delivery1, delivery2],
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
          },
          {
            deviceCode: "DEV-SYNTH-AND-01",
            platform: "android",
            osVersion: "15",
            notificationPermission: "granted",
            testResidentAccountCode: "RESIDENT-SYNTH-B",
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
          resolveHttpStatus: 200,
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
          resolveHttpStatus: 200,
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
          resolveHttpStatus: 200,
          freshHttpOnlySessionIssued: true,
        },
      },
    },
  };
}

describe("SR-LIVE-PUSH-001 offline evidence verifier (synthetic regression fixtures only)", () => {
  describe("1. Structural parsing & B/C correlation", () => {
    it("accepts a complete synthetic B+C schema-shaped bundle with omitted & 1.0 schema_version, duplicate retry, and excluded non-deliveries", () => {
      const bundle = createSyntheticBundle();
      const result = evaluateLivePushAcceptanceBundle(bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });

      expect(result.overallState).toBe("verified");
      expect(result.passed).toBe(true);
      expect(result.layerB.state).toBe("verified");
      expect(result.layerB.proof).toMatchObject({
        layer: "B",
        targetStatus: "partner_endpoint_verified",
        candidateSha: CANDIDATE_SHA,
        deployedSha: CANDIDATE_SHA,
        acceptedDeliveryCount: 2,
        expectedNonDeliveryCount: 1,
        receiptIds: ["partner-rcpt-synth-001", "partner-rcpt-synth-002"],
      });
      expect(result.layerC.state).toBe("verified");
      expect(result.layerC.proof).toMatchObject({
        layer: "C",
        targetStatus: "pilot_ready",
        candidateSha: CANDIDATE_SHA,
        verifiedPlatforms: ["ios", "android"],
        correlatedReceiptIds: [
          "partner-rcpt-synth-001",
          "partner-rcpt-synth-002",
        ],
      });
      expect(result.proof).not.toBeNull();
    });

    it("verifies Layer B independently while preserving Layer C as unverified when C resources are absent", () => {
      const bundle = createSyntheticBundle();
      delete bundle.layerC;

      const result = evaluateLivePushAcceptanceBundle(bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });

      expect(result.layerB.state).toBe("verified");
      expect(result.layerB.passed).toBe(true);
      expect(result.layerB.proof).not.toBeNull();

      expect(result.layerC.state).toBe("unverified");
      expect(result.layerC.passed).toBe(false);
      expect(result.layerC.proof).toBeNull();
      expect(result.layerC.missingRequirements).toEqual([
        "authorized_test_device",
        "device_delivery_evidence",
        "native_notification_click_fresh_handoff_evidence",
      ]);

      expect(result.overallState).toBe("unverified");
      expect(result.passed).toBe(false);
      expect(result.proof).toBeNull();
    });

    it("refuses Layer C verification when Layer B is unverified or rejected", () => {
      const unverifiedB = createSyntheticBundle();
      unverifiedB.layerB!.authorization!.authorized = false;
      const resUnverified = evaluateLayerCEvidence(unverifiedB, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(resUnverified.state).toBe("unverified");
      expect(resUnverified.passed).toBe(false);
      expect(resUnverified.proof).toBeNull();

      const rejectedB = createSyntheticBundle();
      rejectedB.layerB!.deliveries![0]!.http.status = 204;
      const resRejected = evaluateLayerCEvidence(rejectedB, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(resRejected.state).toBe("rejected");
      expect(resRejected.passed).toBe(false);
      expect(resRejected.proof).toBeNull();
      expect(
        resRejected.reasons.some((r) => r.code === "layer_b_not_verified"),
      ).toBe(true);
    });

    it("supports single-platform Layer C when limitation note is explicit and rejects dual-platform gaps", () => {
      const singlePlatform = createSyntheticBundle();
      singlePlatform.layerC!.authorization!.supportedPlatforms = ["ios"];
      singlePlatform.layerC!.authorization!.verifiedPlatforms = ["ios"];
      singlePlatform.layerC!.authorization!.singlePlatformLimitationNote =
        "Android partner app pending pilot build";
      singlePlatform.layerC!.deviceDeliveries =
        singlePlatform.layerC!.deviceDeliveries!.map((d) => ({
          ...d,
          deviceCode: "DEV-SYNTH-IOS-01",
          platform: "ios",
        }));
      singlePlatform.layerC!.dedupeVerifications = [
        {
          notificationId: "outbox-synth-002",
          deviceCode: "DEV-SYNTH-IOS-01",
          resendAttemptCount: 2,
          renderedCountOnDevice: 1,
        },
      ];
      singlePlatform.layerC!.clickHandoffs =
        singlePlatform.layerC!.clickHandoffs!.map((h) => ({
          ...h,
          deviceCode: "DEV-SYNTH-IOS-01",
        }));

      const ok = evaluateLayerCEvidence(singlePlatform, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(ok.state).toBe("verified");
      expect(ok.passed).toBe(true);

      const missingAndroid = createSyntheticBundle();
      missingAndroid.layerC!.authorization!.verifiedPlatforms = ["ios"];
      const fail = evaluateLayerCEvidence(missingAndroid, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(fail.state).toBe("rejected");
      expect(fail.proof).toBeNull();
      expect(
        fail.reasons.some(
          (r) => r.code === "missing_supported_platform_coverage",
        ),
      ).toBe(true);
    });
  });

  describe("2. Anti-synthetic & anti-controlled-receiver guards", () => {
    it("rejects synthetic_offline and isSynthetic=true evidence", () => {
      const synthSource = createSyntheticBundle();
      synthSource.evidenceSource = "synthetic_offline";
      const r1 = evaluateLayerBEvidence(synthSource);
      expect(r1.state).toBe("rejected");
      expect(r1.proof).toBeNull();
      expect(
        r1.reasons.some((r) => r.code === "synthetic_evidence_not_live"),
      ).toBe(true);

      const synthFlag = createSyntheticBundle();
      synthFlag.isSynthetic = true;
      const r2 = evaluateLayerBEvidence(synthFlag);
      expect(r2.state).toBe("rejected");
      expect(r2.proof).toBeNull();
      expect(
        r2.reasons.some((r) => r.code === "synthetic_evidence_not_live"),
      ).toBe(true);
    });

    it("rejects Layer A controlled receiver or operator-owned endpoint substitution", () => {
      const controlled = createSyntheticBundle();
      controlled.evidenceSource = "controlled_receiver";
      controlled.verificationLevel = "controlled_receiver_verified";
      const r1 = evaluateLayerBEvidence(controlled);
      expect(r1.state).toBe("rejected");
      expect(r1.proof).toBeNull();
      expect(
        r1.reasons.some(
          (r) => r.code === "controlled_receiver_cannot_substitute_live",
        ),
      ).toBe(true);

      const opOwned = createSyntheticBundle();
      opOwned.layerB!.authorization!.operatorOwnedEndpoint = true;
      const r2 = evaluateLayerBEvidence(opOwned);
      expect(r2.state).toBe("rejected");
      expect(r2.proof).toBeNull();
      expect(
        r2.reasons.some(
          (r) => r.code === "controlled_receiver_cannot_substitute_live",
        ),
      ).toBe(true);
    });

    it("rejects synthetic receipt_id formats such as receipt-${outboxId}", () => {
      const bundle = createSyntheticBundle();
      const d0 = bundle.layerB!.deliveries![0]!;
      const badReceipt = `receipt-${d0.outboxId}`;
      d0.ack.receipt_id = badReceipt;
      d0.outbox.partnerNotification.receiptId = badReceipt;
      d0.deliveryContext.receiptId = badReceipt;
      d0.pushDeliveryReceipt.providerMessageRef = badReceipt;

      const res = evaluateLayerBEvidence(bundle);
      expect(res.state).toBe("rejected");
      expect(res.proof).toBeNull();
      expect(
        res.reasons.some((r) => r.code === "synthetic_receipt_id_forbidden"),
      ).toBe(true);
    });
  });

  describe("3. Missing authorization or real receipts preserve unverified state with no proof", () => {
    it("returns unverified with proof=null when env has no evidence path or non-existent file", () => {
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
    });

    it("keeps unverified when approvalRef is placeholder or deliveries array is empty", () => {
      const placeholderAuth = createSyntheticBundle();
      placeholderAuth.layerB!.authorization!.approvalRef = "readiness-report";
      const r1 = evaluateLayerBEvidence(placeholderAuth);
      expect(r1.state).toBe("unverified");
      expect(r1.passed).toBe(false);
      expect(r1.proof).toBeNull();
      expect(r1.missingRequirements).toContain(
        "authorized_partner_test_endpoint",
      );

      const emptyDeliveries = createSyntheticBundle();
      emptyDeliveries.layerB!.deliveries = [];
      const r2 = evaluateLayerBEvidence(emptyDeliveries);
      expect(r2.state).toBe("unverified");
      expect(r2.passed).toBe(false);
      expect(r2.proof).toBeNull();
      expect(r2.missingRequirements).toContain(
        "partner_endpoint_receipt_and_durable_outbox_evidence",
      );
    });

    it("fails Layer C with proof=null when cold_start delivery or C-4 negative cases are missing", () => {
      const noColdStart = createSyntheticBundle();
      noColdStart.layerC!.deviceDeliveries =
        noColdStart.layerC!.deviceDeliveries!.map((d) => ({
          ...d,
          appState: "background",
        }));
      const r1 = evaluateLayerCEvidence(noColdStart);
      expect(r1.passed).toBe(false);
      expect(r1.proof).toBeNull();
      expect(
        r1.reasons.some(
          (r) => r.code === "missing_cold_start_delivery_evidence",
        ),
      ).toBe(true);

      const missingNeg = createSyntheticBundle();
      delete missingNeg.layerC!.negativeSecurity!.expiredArtifact;
      const r2 = evaluateLayerCEvidence(missingNeg);
      expect(r2.passed).toBe(false);
      expect(r2.proof).toBeNull();
      expect(
        r2.reasons.some((r) => r.code === "negative_security_case_failed"),
      ).toBe(true);
    });
  });

  describe("4. Version & SHA mismatches (錯版)", () => {
    it("rejects mismatched candidateSha, deployedSha, record SHA, binding version, and ACK schema_version 2.0", () => {
      const wrongCandidate = createSyntheticBundle();
      const r1 = evaluateLayerBEvidence(wrongCandidate, {
        expectedCandidateSha: OTHER_SHA,
      });
      expect(r1.state).toBe("rejected");
      expect(r1.proof).toBeNull();
      expect(r1.reasons.some((r) => r.code === "candidate_sha_mismatch")).toBe(
        true,
      );

      const wrongDeployed = createSyntheticBundle();
      wrongDeployed.deployedSha = OTHER_SHA;
      const r2 = evaluateLayerBEvidence(wrongDeployed);
      expect(r2.state).toBe("rejected");
      expect(r2.proof).toBeNull();
      expect(
        r2.reasons.some((r) => r.code === "candidate_deployed_sha_mismatch"),
      ).toBe(true);

      const wrongRecordSha = createSyntheticBundle();
      wrongRecordSha.layerB!.deliveries![0]!.deployedSha = OTHER_SHA;
      const r3 = evaluateLayerBEvidence(wrongRecordSha);
      expect(r3.state).toBe("rejected");
      expect(r3.proof).toBeNull();
      expect(r3.reasons.some((r) => r.code === "record_sha_mismatch")).toBe(
        true,
      );

      const staleContractVersion = createSyntheticBundle();
      staleContractVersion.layerB!.bindingSnapshot!.contractTestBindingVersion = 2;
      const r4 = evaluateLayerBEvidence(staleContractVersion);
      expect(r4.state).toBe("rejected");
      expect(r4.proof).toBeNull();
      expect(
        r4.reasons.some((r) => r.code === "contract_test_version_mismatch"),
      ).toBe(true);

      const ackV2 = createSyntheticBundle();
      ackV2.layerB!.deliveries![0]!.ack.schema_version = "2.0";
      const r5 = evaluateLayerBEvidence(ackV2);
      expect(r5.state).toBe("rejected");
      expect(r5.proof).toBeNull();
      expect(
        r5.reasons.some((r) => r.code === "ack_schema_version_invalid"),
      ).toBe(true);
    });
  });

  describe("5. Mismatches (錯配), transport security, and PII/secret rejections", () => {
    it("rejects ACK identity mismatch and V0099 local UUID vs providerMessageRef substitution", () => {
      const badAckId = createSyntheticBundle();
      badAckId.layerB!.deliveries![0]!.ack.delivery_id = "deliv-other";
      const r1 = evaluateLayerBEvidence(badAckId);
      expect(r1.state).toBe("rejected");
      expect(r1.reasons.some((r) => r.code === "ack_identity_mismatch")).toBe(
        true,
      );

      // Even if localReceiptRowId happens to equal receipt_id, providerMessageRef mismatch must reject
      const wrongProviderRef = createSyntheticBundle();
      const d0 = wrongProviderRef.layerB!.deliveries![0]!;
      d0.pushDeliveryReceipt.localReceiptRowId = d0.ack.receipt_id;
      d0.pushDeliveryReceipt.providerMessageRef = "wrong-provider-ref";
      const r2 = evaluateLayerBEvidence(wrongProviderRef);
      expect(r2.state).toBe("rejected");
      expect(
        r2.reasons.some((r) => r.code === "push_receipt_provider_ref_mismatch"),
      ).toBe(true);
    });

    it("rejects non-ready binding, wildcard event allowlist, non-HTTPS/private IP/redirect, and oversized ACK", () => {
      const wildcard = createSyntheticBundle();
      wildcard.layerB!.bindingSnapshot!.endpointEvents.push("passenger.*");
      const r1 = evaluateLayerBEvidence(wildcard);
      expect(r1.state).toBe("rejected");
      expect(
        r1.reasons.some(
          (r) => r.code === "event_allowlist_wildcard_or_invalid",
        ),
      ).toBe(true);

      const privateIp = createSyntheticBundle();
      privateIp.layerB!.authorization!.endpointUrl =
        "https://169.254.169.254/latest/meta-data";
      const r2 = evaluateLayerBEvidence(privateIp);
      expect(r2.state).toBe("rejected");
      expect(r2.reasons.some((r) => r.code === "endpoint_url_disallowed")).toBe(
        true,
      );

      const redirectAndBigBody = createSyntheticBundle();
      redirectAndBigBody.layerB!.deliveries![0]!.http.redirectFollowed = true;
      redirectAndBigBody.layerB!.deliveries![0]!.http.ackBodyBytes = 4097;
      const r3 = evaluateLayerBEvidence(redirectAndBigBody);
      expect(r3.state).toBe("rejected");
      expect(
        r3.reasons.some((r) => r.code === "transport_security_violation"),
      ).toBe(true);
      expect(r3.reasons.some((r) => r.code === "ack_body_size_invalid")).toBe(
        true,
      );
    });

    it("rejects non-monotonic timestamps, uncorrelated C receipt, invalid handoff TTL/landing view, and C-4 wrong status codes", () => {
      const badTimestamps = createSyntheticBundle();
      badTimestamps.layerB!.deliveries![0]!.timestamps.partnerAcceptedAtUtc =
        "2026-12-13T09:59:59.000Z";
      const r1 = evaluateLayerBEvidence(badTimestamps);
      expect(r1.state).toBe("rejected");
      expect(
        r1.reasons.some(
          (r) => r.code === "segmented_latency_timestamps_invalid",
        ),
      ).toBe(true);

      const badC = createSyntheticBundle();
      badC.layerC!.deviceDeliveries![0]!.receiptId = "uncorrelated-receipt";
      badC.layerC!.clickHandoffs![0]!.handoffTtlSeconds = 121;
      badC.layerC!.clickHandoffs![0]!.latestOrderStatus = "cancelled";
      badC.layerC!.clickHandoffs![0]!.landedView = "trip";
      badC.layerC!.negativeSecurity!.replayConsumedArtifact!.postSessionExchangeStatus = 200;
      badC.layerC!.negativeSecurity!.expiredArtifact!.postSessionExchangeStatus = 409;
      const r2 = evaluateLayerCEvidence(badC);
      expect(r2.state).toBe("rejected");
      expect(r2.proof).toBeNull();
      expect(
        r2.reasons.some(
          (r) => r.code === "device_delivery_uncorrelated_to_layer_b",
        ),
      ).toBe(true);
      expect(
        r2.reasons.some(
          (r) => r.code === "fresh_handoff_security_invariant_failed",
        ),
      ).toBe(true);
      expect(
        r2.reasons.some((r) => r.code === "invalid_handoff_landing_view"),
      ).toBe(true);
      expect(
        r2.reasons.some((r) => r.code === "negative_security_case_failed"),
      ).toBe(true);
    });

    it("rejects SA/SD §6 prohibited PII or secrets inside wire payload or evidence", () => {
      const piiBundle = createSyntheticBundle();
      piiBundle.layerB!.deliveries![0]!.wirePayload.data.plate = "ABC-1234";
      piiBundle.layerB!.deliveries![0]!.wirePayload.data.message =
        "Contact 0912-345-678";
      const res = evaluateLayerBEvidence(piiBundle);
      expect(res.state).toBe("rejected");
      expect(res.proof).toBeNull();
      expect(
        res.reasons.some((r) => r.code === "prohibited_pii_or_secret_detected"),
      ).toBe(true);
      expect(
        res.reasons.some(
          (r) => r.code === "wire_payload_field_not_allowlisted",
        ),
      ).toBe(true);
    });
  });

  describe("6. Duplicate receipts, replay hash mutation, and device dedupe failures (重複回執)", () => {
    it("rejects duplicate receipt_id reused across distinct notifications and duplicate eventSequence on same order", () => {
      const dupReceipt = createSyntheticBundle();
      const d1 = dupReceipt.layerB!.deliveries![1]!;
      d1.ack.receipt_id = "partner-rcpt-synth-001";
      d1.outbox.partnerNotification.receiptId = "partner-rcpt-synth-001";
      d1.deliveryContext.receiptId = "partner-rcpt-synth-001";
      d1.pushDeliveryReceipt.providerMessageRef = "partner-rcpt-synth-001";
      const r1 = evaluateLayerBEvidence(dupReceipt);
      expect(r1.state).toBe("rejected");
      expect(
        r1.reasons.some((r) => r.code === "duplicate_receipt_id_reused"),
      ).toBe(true);

      const dupSeq = createSyntheticBundle();
      dupSeq.layerB!.deliveries![1]!.orderId = "order-synth-001";
      dupSeq.layerB!.deliveries![1]!.eventSequence = 1;
      const r2 = evaluateLayerBEvidence(dupSeq);
      expect(r2.state).toBe("rejected");
      expect(
        r2.reasons.some((r) => r.code === "duplicate_event_sequence"),
      ).toBe(true);
    });

    it("rejects duplicate ACK on attemptCount=1, retry payload hash mutation, and device double-rendering", () => {
      const dupFirstAttempt = createSyntheticBundle();
      dupFirstAttempt.layerB!.deliveries![1]!.outbox.attemptCount = 1;
      const r1 = evaluateLayerBEvidence(dupFirstAttempt);
      expect(r1.state).toBe("rejected");
      expect(
        r1.reasons.some(
          (r) => r.code === "unexpected_duplicate_on_first_attempt",
        ),
      ).toBe(true);

      const mutatedRetry = createSyntheticBundle();
      const retryAttempt = buildDeliveryRecord({
        outboxId: "outbox-synth-001",
        notificationId: "outbox-synth-001",
        deliveryId: "deliv-synth-001",
        wirePayloadHash: HASH_C,
        ack: {
          notification_id: "outbox-synth-001",
          delivery_id: "deliv-synth-001",
          partner_entry_slug: "entry-synth-alpha",
          status: "duplicate",
          receipt_id: "partner-rcpt-synth-001",
        },
        outbox: {
          outboxId: "outbox-synth-001",
          status: "delivered",
          attemptCount: 2,
          deliveredAtUtc: "2026-12-13T10:00:08.000Z",
          partnerNotification: {
            deliveryTarget: "partner_endpoint",
            deliveryStage: "partner_accepted",
            downstreamStatus: "unknown",
            receiptId: "partner-rcpt-synth-001",
            failureReason: null,
            retryDisposition: "none",
          },
        },
        deliveryContext: {
          outboxId: "outbox-synth-001",
          deliveryId: "deliv-synth-001",
          orderId: "order-synth-001",
          entrySlug: "entry-synth-alpha",
          bindingId: "binding-synth-001",
          bindingVersion: 3,
          endpointFingerprint: "fp-synth-v3",
          eventSequence: 1,
          wirePayloadHash: HASH_C,
          deliveryTarget: "partner_endpoint",
          deliveryStage: "partner_accepted",
          downstreamStatus: "unknown",
          receiptId: "partner-rcpt-synth-001",
          deliveredAtUtc: "2026-12-13T10:00:08.000Z",
        },
      });
      mutatedRetry.layerB!.deliveries!.push(retryAttempt);
      const r2 = evaluateLayerBEvidence(mutatedRetry);
      expect(r2.state).toBe("rejected");
      expect(
        r2.reasons.some((r) => r.code === "retry_payload_hash_mismatch"),
      ).toBe(true);

      const doubleRender = createSyntheticBundle();
      doubleRender.layerC!.dedupeVerifications![0]!.renderedCountOnDevice = 2;
      const r3 = evaluateLayerCEvidence(doubleRender);
      expect(r3.state).toBe("rejected");
      expect(
        r3.reasons.some(
          (r) => r.code === "duplicate_notification_rendered_on_device",
        ),
      ).toBe(true);
    });
  });

  describe("7. Expected non-deliveries (no_notification_channel) must never be misclassified as success", () => {
    it("rejects no_notification_channel in deliveries or expectedNonDeliveries marked countedAsSuccess/fallbackUsed", () => {
      const inDeliveries = createSyntheticBundle();
      inDeliveries.layerB!.deliveries!.push(
        buildDeliveryRecord({
          outboxId: "outbox-synth-none",
          channel: "none",
          failureReason: "no_notification_channel",
        }),
      );
      const r1 = evaluateLayerBEvidence(inDeliveries);
      expect(r1.state).toBe("rejected");
      expect(
        r1.reasons.some(
          (r) => r.code === "expected_non_delivery_counted_as_success",
        ),
      ).toBe(true);

      const badExpected = createSyntheticBundle();
      badExpected.layerB!.expectedNonDeliveries![0]!.countedAsSuccess = true;
      badExpected.layerB!.expectedNonDeliveries![0]!.fallbackUsed = true;
      const r2 = evaluateLayerBEvidence(badExpected);
      expect(r2.state).toBe("rejected");
      expect(
        r2.reasons.some(
          (r) => r.code === "expected_non_delivery_misclassified",
        ),
      ).toBe(true);
      expect(r2.reasons.some((r) => r.code === "forbidden_fallback_used")).toBe(
        true,
      );
    });
  });

  describe("8. File loading & Playwright spec contract guards", () => {
    it("loads JSON files via loadAndEvaluateLayerFromEnv and rejects invalid JSON", () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), "sr-live-push-test-"));
      try {
        const validFile = path.join(tempDir, "bundle.json");
        writeFileSync(
          validFile,
          JSON.stringify(createSyntheticBundle()),
          "utf8",
        );

        const bRes = loadAndEvaluateLayerFromEnv("B", {
          DRTS_LIVE_PUSH_EVIDENCE_PATH: validFile,
          DRTS_LIVE_PUSH_CANDIDATE_SHA: CANDIDATE_SHA,
        });
        expect(bRes.state).toBe("verified");
        expect(bRes.passed).toBe(true);

        const badJsonFile = path.join(tempDir, "bad.json");
        writeFileSync(badJsonFile, "{not-valid-json", "utf8");
        const badRes = loadAndEvaluateLayerFromEnv("C", {
          DRTS_LIVE_PUSH_LAYER_C_EVIDENCE_PATH: badJsonFile,
        });
        expect(badRes.state).toBe("rejected");
        expect(badRes.proof).toBeNull();
        expect(badRes.reasons[0]?.code).toBe("invalid_evidence_json");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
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
