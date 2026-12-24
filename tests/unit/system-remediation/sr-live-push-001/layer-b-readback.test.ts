import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PARTNER_NOTIFICATION_SCHEMA_VERSION,
  PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT,
  PARTNER_PASSENGER_EVENT_DEFAULT_TTL_SECONDS,
  PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME,
} from "@drts/contracts";
import {
  computePartnerEndpointFingerprint,
  computePartnerNotificationWireBytes,
  computePartnerNotificationWireHash,
  evaluateSyntheticLayerBEvidence,
  loadAndEvaluateLayerFromEnv,
  type LayerBAuthorization,
  type LayerBDeliveryAttemptRecord,
} from "../../../e2e/system-remediation/sr-live-push-001/evidence";
import {
  LAYER_B_FIELD_SOURCE_TABLE,
  LAYER_B_READBACK_QUERIES,
  LAYER_B_READBACK_TRANSACTION_SQL,
  ORDER_PARTNER_NOTIFICATION_ROUTE_POLICY_VERSION,
  assembleLayerBEvidence,
  normalizeTimestamptzToUtcIso,
  normalizeWirePayloadForEvidence,
  parsePgBigIntToSafePositiveInt,
  readLayerBPersistentRows,
  type AssembleLayerBEvidenceInput,
  type ConsumerNotificationOutboxRow,
  type LayerBPersistentRows,
  type LayerBReadbackCaptures,
  type LayerBReadbackQueryClient,
  type OrderPartnerNotificationRouteRow,
  type PartnerNotificationDeliveryContextRow,
  type PushDeliveryClaimRow,
  type PushDeliveryReceiptRow,
} from "../../../e2e/system-remediation/sr-live-push-001/layer-b-readback";

const REPO_ROOT = resolve(__dirname, "../../../..");

const BASE_SHA = "1111111111111111111111111111111111111111";
const CANDIDATE_SHA = "2222222222222222222222222222222222222222";
const GENERATED_AT = "2026-12-13T10:05:00.000Z";

const ENTRY_SLUG = "entry-synth-alpha";
const TENANT_ID = "tenant-synth-001";
const PARTNER_ID = "partner-synth-001";
const BINDING_ID = "00000000-0000-4000-8000-000000000b01";
const WEBHOOK_ID = "webhook-synth-001";
const ENDPOINT_URL = "https://notify-sandbox.partner-example.com/v1/push";
const ENDPOINT_EVENTS = [
  "tenant.webhook.test",
  PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT,
  PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.assignment_disclosure_ready,
  PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.eta_changed,
  PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.trip_cancelled,
];
const SECRET_VERSION = 2;
const ENDPOINT_FINGERPRINT = computePartnerEndpointFingerprint({
  url: ENDPOINT_URL,
  events: ENDPOINT_EVENTS,
  secretVersion: SECRET_VERSION,
  ownerRef: null,
});

const RETRY_POLICY = {
  maxAttempts: 5,
  initialBackoffSeconds: 10,
  backoffMultiplier: 2,
  maxBackoffSeconds: 300,
  retryableStatusCodes: [408, 429, 500, 502, 503, 504],
};

function makeAuthorization(
  overrides: Partial<LayerBAuthorization> = {},
): LayerBAuthorization {
  return {
    authorized: true,
    approvalRef: "APR-SYNTH-READBACK-001",
    partnerCode: "partner-synth",
    endpointCode: "endpoint-synth-01",
    entrySlug: ENTRY_SLUG,
    endpointUrl: ENDPOINT_URL,
    isControlledReceiver: false,
    operatorOwnedEndpoint: false,
    ...overrides,
  };
}

function makeFixture(): {
  rows: LayerBPersistentRows;
  captures: LayerBReadbackCaptures;
  deliveryOutboxIds: string[];
  expectedNonDeliveryOutboxIds: string[];
  singleOutboxId: string;
  retryOutboxId: string;
  nonDeliveryOutboxId: string;
  singleReceiptPartnerId: string;
  singleReceiptLocalUuid: string;
  retryReceiptPartnerId: string;
  retryReceiptLocalUuid: string;
} {
  const singleOutboxId = "outbox-synth-single-001";
  const singleDeliveryId = "00000000-0000-4000-8000-00000000d001";
  const singleOrderId = "order-synth-single-001";
  const singleRideRef = "ride-ref-synth-single-001";
  const singleReceiptPartnerId = "partner-rcpt-synth-single-001";
  const singleReceiptLocalUuid = "00000000-0000-4000-8000-00000000c001";

  // Production PartnerNotificationTransport stores camelCase wire_payload in jsonb.
  const singleWirePayload = {
    event: PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.assignment_disclosure_ready,
    deliveryId: singleDeliveryId,
    occurredAt: "2026-12-13T10:00:00.000Z",
    tenantId: TENANT_ID,
    data: {
      schemaVersion: PARTNER_NOTIFICATION_SCHEMA_VERSION,
      notificationId: singleOutboxId,
      partnerEntrySlug: ENTRY_SLUG,
      recipient: { partnerUserRef: "opaque-resident-synth-a" },
      rideRef: singleRideRef,
      eventSequence: 1,
      assignmentVersion: 1,
      expiresAt: "2026-12-13T10:10:00.000Z",
      message: "車輛已安排，請回行程查看。",
      navigation: { type: "ride", rideRef: singleRideRef },
    },
  };
  const singleWireHash = computePartnerNotificationWireHash(singleWirePayload);

  const retryOutboxId = "outbox-synth-retry-002";
  const retryDeliveryId = "00000000-0000-4000-8000-00000000d002";
  const retryOrderId = "order-synth-retry-002";
  const retryRideRef = "ride-ref-synth-retry-002";
  const retryReceiptPartnerId = "partner-rcpt-synth-retry-002";
  const retryReceiptLocalUuid = "00000000-0000-4000-8000-00000000c002";
  const retryAttempt1ReceiptLocalUuid = "00000000-0000-4000-8000-00000000c011";

  const retryExpiresAtIso = new Date(
    Date.parse("2026-12-13T10:01:00.000Z") +
      PARTNER_PASSENGER_EVENT_DEFAULT_TTL_SECONDS.eta_changed * 1000,
  ).toISOString();

  const retryWirePayload = {
    event: PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.eta_changed,
    deliveryId: retryDeliveryId,
    occurredAt: "2026-12-13T10:01:00.000Z",
    tenantId: TENANT_ID,
    data: {
      schemaVersion: PARTNER_NOTIFICATION_SCHEMA_VERSION,
      notificationId: retryOutboxId,
      partnerEntrySlug: ENTRY_SLUG,
      recipient: { partnerUserRef: "opaque-resident-synth-b" },
      rideRef: retryRideRef,
      eventSequence: 1,
      assignmentVersion: 1,
      expiresAt: retryExpiresAtIso,
      message: "預計抵達時間已更新，請回行程查看。",
      navigation: { type: "ride", rideRef: retryRideRef },
      eta: { minutes: 5, asOf: "2026-12-13T10:01:00.000Z" },
    },
  };
  const retryWireBytes = computePartnerNotificationWireBytes(retryWirePayload);
  const retryWireHash = computePartnerNotificationWireHash(retryWirePayload);

  const nonDeliveryOutboxId = "outbox-synth-none-003";
  const nonDeliveryOrderId = "order-synth-none-003";

  const rows: LayerBPersistentRows = {
    entry: {
      entry_slug: ENTRY_SLUG,
      tenant_id: TENANT_ID,
      partner_id: PARTNER_ID,
      status: "active",
    },
    binding: {
      entry_slug: ENTRY_SLUG,
      binding_id: BINDING_ID,
      tenant_id: TENANT_ID,
      partner_id: PARTNER_ID,
      webhook_id: WEBHOOK_ID,
      version: 2,
      state: "ready",
      purpose: "passenger_notification",
      event_types: [
        "assignment_disclosure_ready",
        "eta_changed",
        "trip_cancelled",
      ],
      schema_version: "1.0",
      acknowledgement_policy: "durable_partner_acceptance_v1",
      validated_endpoint_fingerprint: ENDPOINT_FINGERPRINT,
      validated_at: "2026-12-13T09:50:00.123456+00",
      updated_at: "2026-12-13T09:55:00.000000+00",
    },
    webhookEndpoint: {
      webhook_id: WEBHOOK_ID,
      tenant_id: TENANT_ID,
      status: "active",
      url: ENDPOINT_URL,
      events: [...ENDPOINT_EVENTS],
      secret_version: SECRET_VERSION,
      owner_ref: null,
      retry_policy: { ...RETRY_POLICY },
    },
    outboxRows: [
      {
        outbox_id: singleOutboxId,
        order_id: singleOrderId,
        event_type: "assignment_disclosure_ready",
        assignment_version: 1,
        partner_notification: {
          deliveryTarget: "partner_endpoint",
          deliveryStage: "partner_accepted",
          downstreamStatus: "unknown",
          receiptId: singleReceiptPartnerId,
          failureReason: null,
          retryDisposition: "none",
          expiresAt: "2026-12-13T18:10:00.000999+08:00",
        },
        channel_routing: null,
        status: "delivered",
        attempt_count: 1,
        next_attempt_at: "2026-12-13T10:00:05.000789+00",
        created_at: new Date("2026-12-13T10:00:01.000Z"),
        delivered_at: "2026-12-13T18:00:05.000789+08:00",
      },
      {
        outbox_id: retryOutboxId,
        order_id: retryOrderId,
        event_type: "eta_changed",
        assignment_version: 1,
        partner_notification: {
          deliveryTarget: "partner_endpoint",
          deliveryStage: "partner_accepted",
          downstreamStatus: "unknown",
          receiptId: retryReceiptPartnerId,
          failureReason: null,
          retryDisposition: "none",
          expiresAt: retryExpiresAtIso,
        },
        channel_routing: null,
        status: "delivered",
        attempt_count: "2" as unknown as number,
        next_attempt_at: "2026-12-13T10:01:15.000000+00",
        created_at: "2026-12-13T10:01:01.000000+00",
        delivered_at: "2026-12-13T10:01:15.000000+00",
      },
      {
        outbox_id: nonDeliveryOutboxId,
        order_id: nonDeliveryOrderId,
        event_type: "assignment_disclosure_ready",
        assignment_version: 1,
        partner_notification: null,
        channel_routing: {
          resolvedChannel: "none",
          deliveryTarget: null,
          deliveryStage: null,
          retryDisposition: "none",
          failureReason: "no_notification_channel",
          receiptId: null,
          downstreamStatus: "unknown",
          expiresAt: null,
        },
        status: "failed",
        attempt_count: 1,
        next_attempt_at: "2026-12-13T10:02:02.000000+00",
        created_at: "2026-12-13T10:02:00.000000+00",
        delivered_at: null,
      },
    ],
    deliveryContextRows: [
      {
        outbox_id: singleOutboxId,
        delivery_id: singleDeliveryId,
        order_id: singleOrderId,
        entry_slug: ENTRY_SLUG,
        tenant_id: TENANT_ID,
        partner_id: PARTNER_ID,
        binding_id: BINDING_ID,
        binding_version: 2,
        webhook_id: WEBHOOK_ID,
        endpoint_fingerprint: ENDPOINT_FINGERPRINT,
        wire_payload: singleWirePayload,
        wire_payload_hash: singleWireHash,
        // PostgreSQL bigint returned as string by pg driver.
        event_sequence: "1",
        expires_at: "2026-12-13T10:10:00.000999+00",
        retry_policy_snapshot: { ...RETRY_POLICY },
        delivery_target: "partner_endpoint",
        delivery_stage: "partner_accepted",
        retry_disposition: "none",
        failure_reason: null,
        receipt_id: singleReceiptPartnerId,
        downstream_status: "unknown",
        created_at: "2026-12-13T10:00:02.000000+00",
        delivered_at: "2026-12-13T10:00:05.000789+00",
      },
      {
        outbox_id: retryOutboxId,
        delivery_id: retryDeliveryId,
        order_id: retryOrderId,
        entry_slug: ENTRY_SLUG,
        tenant_id: TENANT_ID,
        partner_id: PARTNER_ID,
        binding_id: BINDING_ID,
        binding_version: 2,
        webhook_id: WEBHOOK_ID,
        endpoint_fingerprint: ENDPOINT_FINGERPRINT,
        wire_payload: retryWirePayload,
        wire_payload_hash: retryWireHash,
        event_sequence: 1n,
        expires_at: retryExpiresAtIso,
        retry_policy_snapshot: { ...RETRY_POLICY },
        delivery_target: "partner_endpoint",
        delivery_stage: "partner_accepted",
        retry_disposition: "none",
        failure_reason: null,
        receipt_id: retryReceiptPartnerId,
        downstream_status: "unknown",
        created_at: "2026-12-13T10:01:02.000000+00",
        delivered_at: "2026-12-13T10:01:15.000000+00",
      },
    ],
    routeRows: [
      {
        order_id: singleOrderId,
        tenant_id: TENANT_ID,
        partner_id: PARTNER_ID,
        entry_slug: ENTRY_SLUG,
        partner_user_ref: "opaque-resident-synth-a",
        notification_policy_version:
          ORDER_PARTNER_NOTIFICATION_ROUTE_POLICY_VERSION,
        ride_ref: singleRideRef,
        created_at: "2026-12-13T09:59:50.000000+00",
      },
      {
        order_id: retryOrderId,
        tenant_id: TENANT_ID,
        partner_id: PARTNER_ID,
        entry_slug: ENTRY_SLUG,
        partner_user_ref: "opaque-resident-synth-b",
        notification_policy_version:
          ORDER_PARTNER_NOTIFICATION_ROUTE_POLICY_VERSION,
        ride_ref: retryRideRef,
        created_at: "2026-12-13T10:00:50.000000+00",
      },
    ],
    claimRows: [
      {
        outbox_id: singleOutboxId,
        claim_state: "released",
        fence_token: 7,
        lease_expires_at: "2026-12-13T10:02:01.000000+00",
        claimed_at: "2026-12-13T10:00:01.500000+00",
      },
      {
        // Only one live claim row exists even after 2 attempts.
        outbox_id: retryOutboxId,
        claim_state: "released",
        fence_token: 12,
        lease_expires_at: "2026-12-13T10:03:14.000000+00",
        claimed_at: "2026-12-13T10:01:14.000000+00",
      },
      {
        outbox_id: nonDeliveryOutboxId,
        claim_state: "released",
        fence_token: 3,
        lease_expires_at: "2026-12-13T10:04:00.000000+00",
        claimed_at: "2026-12-13T10:02:01.000000+00",
      },
    ],
    receiptRows: [
      {
        receipt_id: singleReceiptLocalUuid,
        outbox_id: singleOutboxId,
        dedupe_key: `${singleOutboxId}:7`,
        fence_token: 7,
        provider_name: "partner_webhook",
        provider_ack_state: "provider_acknowledged",
        provider_message_ref: singleReceiptPartnerId,
        device_delivery_state: "unknown",
        acked_at: null,
        created_at: "2026-12-13T10:00:05.000789+00",
      },
      {
        receipt_id: retryAttempt1ReceiptLocalUuid,
        outbox_id: retryOutboxId,
        dedupe_key: `${retryOutboxId}:11`,
        fence_token: 11,
        provider_name: "partner_webhook",
        provider_ack_state: "provider_rejected",
        provider_message_ref: null,
        device_delivery_state: "unknown",
        acked_at: null,
        created_at: "2026-12-13T10:01:03.200999+00",
      },
      {
        receipt_id: retryReceiptLocalUuid,
        outbox_id: retryOutboxId,
        dedupe_key: `${retryOutboxId}:12`,
        fence_token: 12,
        provider_name: "partner_webhook",
        provider_ack_state: "provider_acknowledged",
        provider_message_ref: retryReceiptPartnerId,
        device_delivery_state: "unknown",
        acked_at: null,
        created_at: "2026-12-13T10:01:15.000000+00",
      },
      {
        receipt_id: "00000000-0000-4000-8000-00000000c003",
        outbox_id: nonDeliveryOutboxId,
        dedupe_key: `${nonDeliveryOutboxId}:3`,
        fence_token: 3,
        provider_name: null,
        provider_ack_state: "provider_not_configured",
        provider_message_ref: null,
        device_delivery_state: "unknown",
        acked_at: null,
        created_at: "2026-12-13T10:02:02.000000+00",
      },
    ],
  };

  const retryAttempts: LayerBDeliveryAttemptRecord[] = [
    {
      attemptNumber: 1,
      fenceToken: 11,
      attemptedAtUtc: "2026-12-13T10:01:02.000000+00",
      wirePayloadBytes: retryWireBytes,
      wirePayloadHash: retryWireHash,
      outcome: "transient_error",
      retryDisposition: "automatic",
      failureReason: "provider_transient_error",
      httpStatus: 503,
      ackStatus: null,
      receiptId: null,
      secretVersion: SECRET_VERSION,
      // .200999 MUST truncate to .200 (never round to .201) to match backoff.
      failedAtUtc: "2026-12-13T10:01:03.200999+00",
      nextAttemptAtUtc: "2026-12-13T10:01:13.200999+00",
      claimedAtUtc: "2026-12-13T10:01:01.500000+00",
      leaseExpiresAtUtc: "2026-12-13T10:03:01.500000+00",
    },
    {
      attemptNumber: 2,
      fenceToken: 12,
      attemptedAtUtc: "2026-12-13T10:01:14.100000+00",
      wirePayloadBytes: retryWireBytes,
      wirePayloadHash: retryWireHash,
      outcome: "partner_accepted",
      retryDisposition: "none",
      failureReason: null,
      httpStatus: 200,
      ackStatus: "duplicate",
      receiptId: retryReceiptPartnerId,
      secretVersion: SECRET_VERSION,
      acknowledgedAtUtc: "2026-12-13T10:01:14.500000+00",
      nextAttemptAtUtc: "2026-12-13T10:01:15.000000+00",
      claimedAtUtc: "2026-12-13T10:01:14.000000+00",
      leaseExpiresAtUtc: "2026-12-13T10:03:14.000000+00",
    },
  ];

  const singleAck = {
    schema_version: PARTNER_NOTIFICATION_SCHEMA_VERSION,
    notification_id: singleOutboxId,
    delivery_id: singleDeliveryId,
    partner_entry_slug: ENTRY_SLUG,
    status: "accepted" as const,
    receipt_id: singleReceiptPartnerId,
  };
  const retryAck = {
    schema_version: PARTNER_NOTIFICATION_SCHEMA_VERSION,
    notification_id: retryOutboxId,
    delivery_id: retryDeliveryId,
    partner_entry_slug: ENTRY_SLUG,
    status: "duplicate" as const,
    receipt_id: retryReceiptPartnerId,
  };

  const captures: LayerBReadbackCaptures = {
    binding: {
      contractTestEvent: PARTNER_NOTIFICATION_TEST_EXTERNAL_EVENT,
      contractTestPassed: true,
      contractTestBindingVersion: 2,
    },
    deliveries: {
      [singleOutboxId]: {
        http: {
          status: 200,
          redirectFollowed: false,
          dnsResolvedPrivateIp: false,
          hmacVerified: true,
          ackBodyBytes: Buffer.byteLength(JSON.stringify(singleAck), "utf8"),
          secretVersion: SECRET_VERSION,
        },
        ack: singleAck,
        timestamps: {
          firstAttemptAtUtc: "2026-12-13T10:00:02.000000+00",
          partnerAcceptedAtUtc: "2026-12-13T10:00:04.000000+00",
        },
      },
      [retryOutboxId]: {
        http: {
          status: 200,
          redirectFollowed: false,
          dnsResolvedPrivateIp: false,
          hmacVerified: true,
          ackBodyBytes: Buffer.byteLength(JSON.stringify(retryAck), "utf8"),
          secretVersion: SECRET_VERSION,
        },
        ack: retryAck,
        timestamps: {
          firstAttemptAtUtc: "2026-12-13T10:01:02.000000+00",
          partnerAcceptedAtUtc: "2026-12-13T10:01:14.500000+00",
        },
        attempts: retryAttempts,
      },
    },
    expectedNonDeliveries: {
      [nonDeliveryOutboxId]: {
        fallbackUsed: false,
      },
    },
  };

  return {
    rows,
    captures,
    deliveryOutboxIds: [singleOutboxId, retryOutboxId],
    expectedNonDeliveryOutboxIds: [nonDeliveryOutboxId],
    singleOutboxId,
    retryOutboxId,
    nonDeliveryOutboxId,
    singleReceiptPartnerId,
    singleReceiptLocalUuid,
    retryReceiptPartnerId,
    retryReceiptLocalUuid,
  };
}

function makeBaseInput(
  fx: ReturnType<typeof makeFixture>,
): AssembleLayerBEvidenceInput {
  return {
    rows: fx.rows,
    deliveryOutboxIds: fx.deliveryOutboxIds,
    expectedNonDeliveryOutboxIds: fx.expectedNonDeliveryOutboxIds,
    captures: fx.captures,
    authorization: makeAuthorization(),
    evidenceSource: "synthetic_offline",
    isSynthetic: true,
    baseSha: BASE_SHA,
    candidateSha: CANDIDATE_SHA,
    deployedSha: CANDIDATE_SHA,
    generatedAtUtc: GENERATED_AT,
  };
}

function createMockReadbackClient(
  rows: LayerBPersistentRows,
  failOnSqlSubstring?: string,
): {
  client: LayerBReadbackQueryClient;
  calls: Array<{ text: string; values: readonly unknown[] | undefined }>;
} {
  const calls: Array<{ text: string; values: readonly unknown[] | undefined }> =
    [];
  const client: LayerBReadbackQueryClient = {
    async query<TRow = Record<string, unknown>>(
      text: string,
      values?: readonly unknown[],
    ) {
      calls.push({ text, values });
      if (failOnSqlSubstring && text.includes(failOnSqlSubstring)) {
        throw new Error(`simulated DB error on ${failOnSqlSubstring}`);
      }
      if (
        text === LAYER_B_READBACK_TRANSACTION_SQL.begin ||
        text === LAYER_B_READBACK_TRANSACTION_SQL.commit ||
        text === LAYER_B_READBACK_TRANSACTION_SQL.rollback
      ) {
        return { rows: [] as TRow[] };
      }
      if (text === LAYER_B_READBACK_QUERIES.partnerChannelEntry) {
        return { rows: (rows.entry ? [rows.entry] : []) as TRow[] };
      }
      if (text === LAYER_B_READBACK_QUERIES.partnerNotificationBinding) {
        return { rows: (rows.binding ? [rows.binding] : []) as TRow[] };
      }
      if (text === LAYER_B_READBACK_QUERIES.tenantWebhookEndpoint) {
        return {
          rows: (rows.webhookEndpoint ? [rows.webhookEndpoint] : []) as TRow[],
        };
      }
      if (text === LAYER_B_READBACK_QUERIES.consumerNotificationOutbox) {
        return { rows: rows.outboxRows as unknown as TRow[] };
      }
      if (
        text === LAYER_B_READBACK_QUERIES.partnerNotificationDeliveryContexts
      ) {
        return { rows: rows.deliveryContextRows as unknown as TRow[] };
      }
      if (text === LAYER_B_READBACK_QUERIES.orderPartnerNotificationRoutes) {
        return { rows: rows.routeRows as unknown as TRow[] };
      }
      if (text === LAYER_B_READBACK_QUERIES.pushDeliveryClaims) {
        return { rows: rows.claimRows as unknown as TRow[] };
      }
      if (text === LAYER_B_READBACK_QUERIES.pushDeliveryReceipts) {
        return { rows: rows.receiptRows as unknown as TRow[] };
      }
      throw new Error(`Unexpected query: ${text}`);
    },
  };
  return { client, calls };
}

function parseMigrationTableColumns(): Map<string, Set<string>> {
  const migrationFiles = [
    "infra/migrations/V0012__phase1_remaining_runtime_snapshots.sql",
    "infra/migrations/V0021__partner_registry_and_eligibility_persistence.sql",
    "infra/migrations/V0056__multi_taxi_runtime_compliance_closure.sql",
    "infra/migrations/V0099__sr_passenger_push_delivery.sql",
    "infra/migrations/V0104__sr_partner_notification_binding_and_routing.sql",
    "infra/migrations/V0105__sr_partner_notification_delivery_context.sql",
  ];
  const tables = new Map<string, Set<string>>();
  const createTableRe =
    /CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([a-z0-9_.]+)\s*\(([\s\S]*?)\);/gi;

  for (const relPath of migrationFiles) {
    const sql = readFileSync(join(REPO_ROOT, relPath), "utf8");
    let match: RegExpExecArray | null;
    while ((match = createTableRe.exec(sql)) !== null) {
      const tableName = match[1]!.toLowerCase();
      const body = match[2]!;
      const cols = new Set<string>();
      for (const rawLine of body.split(/\r?\n/)) {
        const line = rawLine.replace(/--.*$/, "").trim();
        if (!line) continue;
        if (
          /^(CONSTRAINT|PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY|REFERENCES|ON\s+)/i.test(
            line,
          )
        ) {
          continue;
        }
        const colMatch = /^([a-z_][a-z0-9_]*)\s+/i.exec(line);
        if (colMatch) {
          cols.add(colMatch[1]!.toLowerCase());
        }
      }
      tables.set(tableName, cols);
    }
  }
  return tables;
}

describe("SR-LIVE-PUSH-001-DEV-5 Layer B read-only readback & assembler", () => {
  it("reads in REPEATABLE READ READ ONLY and assembles single + retry + no_notification_channel as synthetic_valid", async () => {
    const fx = makeFixture();
    const { client, calls } = createMockReadbackClient(fx.rows);

    const readRows = await readLayerBPersistentRows(client, {
      entrySlug: ENTRY_SLUG,
      deliveryOutboxIds: fx.deliveryOutboxIds,
      expectedNonDeliveryOutboxIds: fx.expectedNonDeliveryOutboxIds,
    });

    expect(calls[0]?.text).toBe(
      "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    expect(calls[calls.length - 1]?.text).toBe("COMMIT");

    const assembled = assembleLayerBEvidence({
      ...makeBaseInput(fx),
      rows: readRows,
    });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) {
      throw new Error(
        `Expected ok=true, got missing=${JSON.stringify(assembled.missing)} issues=${JSON.stringify(assembled.issues)}`,
      );
    }

    const evaluation = evaluateSyntheticLayerBEvidence(assembled.bundle);
    expect(evaluation.reasons).toEqual([]);
    expect(evaluation.state).toBe("synthetic_valid");
    expect(evaluation.schemaValid).toBe(true);
    expect(evaluation.isLiveProof).toBe(false);
    expect(evaluation.proof).toBeNull();
    expect(evaluation.reasons).toEqual([]);
    expect(evaluation.summary?.acceptedDeliveryCount).toBe(2);
    expect(evaluation.summary?.expectedNonDeliveryCount).toBe(1);
    expect(evaluation.summary?.receiptIds).toEqual([
      fx.singleReceiptPartnerId,
      fx.retryReceiptPartnerId,
    ]);
    expect(evaluation.summary?.receiptIds).not.toContain(
      fx.singleReceiptLocalUuid,
    );
    expect(evaluation.summary?.receiptIds).not.toContain(
      fx.retryReceiptLocalUuid,
    );
  });

  it("rolls back the read-only transaction on query error and rethrows the original error", async () => {
    const fx = makeFixture();
    const { client, calls } = createMockReadbackClient(
      fx.rows,
      "ops.phase1_push_delivery_receipts",
    );

    await expect(
      readLayerBPersistentRows(client, {
        entrySlug: ENTRY_SLUG,
        deliveryOutboxIds: fx.deliveryOutboxIds,
      }),
    ).rejects.toThrow(
      "simulated DB error on ops.phase1_push_delivery_receipts",
    );

    expect(calls[0]?.text).toBe(LAYER_B_READBACK_TRANSACTION_SQL.begin);
    expect(calls[calls.length - 1]?.text).toBe(
      LAYER_B_READBACK_TRANSACTION_SQL.rollback,
    );
    expect(
      calls.some((c) => c.text === LAYER_B_READBACK_TRANSACTION_SQL.commit),
    ).toBe(false);
  });

  it("uses only read-only column-listed SELECTs verified against actual migration SQL", () => {
    const migrationTables = parseMigrationTableColumns();

    for (const [queryName, sql] of Object.entries(LAYER_B_READBACK_QUERIES)) {
      expect(sql, queryName).toMatch(/^SELECT\s+/);
      expect(sql, queryName).not.toMatch(/SELECT\s+\*/i);
      expect(sql, queryName).not.toMatch(/\bFOR\s+UPDATE\b/i);
      expect(sql, queryName).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE)\b/i,
      );
      expect(sql, queryName).not.toContain("passenger_subject_ref");
      expect(sql, queryName).not.toContain("drts_passenger_id");

      const fromMatch = /\bFROM\s+([a-z0-9_.]+)/i.exec(sql);
      expect(fromMatch, `${queryName} FROM`).not.toBeNull();
      const tableName = fromMatch![1]!.toLowerCase();
      const tableCols = migrationTables.get(tableName);
      expect(tableCols, `table ${tableName} in migrations`).toBeDefined();

      const selectBody = /^SELECT\s+([\s\S]+?)\s+FROM\s+/i.exec(sql)![1]!;
      const expressions = selectBody.split(",").map((part) => part.trim());
      for (const expr of expressions) {
        const jsonMatch = /^([a-z_][a-z0-9_]*)->>?'([^']+)'/i.exec(expr);
        if (jsonMatch) {
          expect(
            tableCols!.has(jsonMatch[1]!.toLowerCase()),
            `${tableName}.${jsonMatch[1]} (${queryName})`,
          ).toBe(true);
          continue;
        }
        const colName = expr.split(/\s+/)[0]!.toLowerCase();
        // Never select raw webhook record jsonb or raw outbox payload jsonb.
        if (
          tableName === "admin.phase1_tenant_webhook_endpoints" &&
          colName === "record"
        ) {
          throw new Error("Must never select whole webhook record jsonb");
        }
        if (
          tableName === "ops.consumer_notification_outbox" &&
          colName === "payload"
        ) {
          throw new Error("Must never select whole outbox payload jsonb");
        }
        expect(
          tableCols!.has(colName),
          `${tableName}.${colName} (${queryName})`,
        ).toBe(true);
      }
    }

    // Verify all single-column `database` rows in LAYER_B_FIELD_SOURCE_TABLE match migrations.
    for (const entry of LAYER_B_FIELD_SOURCE_TABLE) {
      if (entry.sourceKind !== "database") continue;
      const tableCols = migrationTables.get(entry.tableOrSource.toLowerCase());
      if (!tableCols) continue;
      const firstToken = entry.columnOrKey.split(/[,\s]+/)[0]!;
      if (firstToken.includes(".")) continue;
      if (firstToken.includes("->")) {
        const baseCol = firstToken.split("->")[0]!.toLowerCase();
        expect(
          tableCols.has(baseCol),
          `${entry.tableOrSource}.${baseCol}`,
        ).toBe(true);
      } else {
        expect(
          tableCols.has(firstToken.toLowerCase()),
          `${entry.tableOrSource}.${firstToken}`,
        ).toBe(true);
      }
    }
  });

  it("documents all 7 non-persisted categories as capture-supplied and refuses defaults when missing", () => {
    const captureByPath = new Map(
      LAYER_B_FIELD_SOURCE_TABLE.map((entry) => [entry.evidencePath, entry]),
    );
    for (const path of [
      "layerB.deliveries[].http.status",
      "layerB.deliveries[].http.redirectFollowed",
      "layerB.deliveries[].http.dnsResolvedPrivateIp",
      "layerB.deliveries[].http.hmacVerified",
      "layerB.deliveries[].http.ackBodyBytes",
      "layerB.deliveries[].ack",
      "layerB.bindingSnapshot.contractTestEvent",
      "layerB.bindingSnapshot.contractTestPassed",
      "layerB.bindingSnapshot.contractTestBindingVersion",
      "layerB.bindingSnapshot.activationTransition",
      "layerB.deliveries[].timestamps.firstAttemptAtUtc",
      "layerB.deliveries[].timestamps.partnerAcceptedAtUtc",
      "layerB.deliveries[].attempts",
      "layerB.expectedNonDeliveries[].fallbackUsed",
    ]) {
      const entry = captureByPath.get(path);
      expect(entry, path).toBeDefined();
      expect(
        entry!.sourceKind === "capture_required" ||
          entry!.sourceKind === "capture_conditional",
        `${path} must be capture-supplied`,
      ).toBe(true);
    }

    // Omit each required capture field one at a time.
    const omissions: Array<{
      label: string;
      expectedPath: string;
      mutate: (
        input: AssembleLayerBEvidenceInput,
        fx: ReturnType<typeof makeFixture>,
      ) => void;
    }> = [
      {
        label: "http.status",
        expectedPath: "layerB.deliveries[outbox-synth-single-001].http.status",
        mutate: (input, fx) => {
          delete input.captures.deliveries![fx.singleOutboxId]!.http!.status;
        },
      },
      {
        label: "http.hmacVerified",
        expectedPath:
          "layerB.deliveries[outbox-synth-single-001].http.hmacVerified",
        mutate: (input, fx) => {
          delete input.captures.deliveries![fx.singleOutboxId]!.http!
            .hmacVerified;
        },
      },
      {
        label: "http.dnsResolvedPrivateIp",
        expectedPath:
          "layerB.deliveries[outbox-synth-single-001].http.dnsResolvedPrivateIp",
        mutate: (input, fx) => {
          delete input.captures.deliveries![fx.singleOutboxId]!.http!
            .dnsResolvedPrivateIp;
        },
      },
      {
        label: "http.ackBodyBytes",
        expectedPath:
          "layerB.deliveries[outbox-synth-single-001].http.ackBodyBytes",
        mutate: (input, fx) => {
          delete input.captures.deliveries![fx.singleOutboxId]!.http!
            .ackBodyBytes;
        },
      },
      {
        label: "ack.status",
        expectedPath: "layerB.deliveries[outbox-synth-single-001].ack.status",
        mutate: (input, fx) => {
          delete input.captures.deliveries![fx.singleOutboxId]!.ack!.status;
        },
      },
      {
        label: "contractTestPassed",
        expectedPath: "layerB.bindingSnapshot.contractTestPassed",
        mutate: (input) => {
          delete input.captures.binding!.contractTestPassed;
        },
      },
      {
        label:
          "activationTransition when contractTestBindingVersion === version - 1",
        expectedPath: "layerB.bindingSnapshot.activationTransition",
        mutate: (input) => {
          input.captures.binding!.contractTestBindingVersion = 1;
        },
      },
      {
        label: "firstAttemptAtUtc",
        expectedPath:
          "layerB.deliveries[outbox-synth-single-001].timestamps.firstAttemptAtUtc",
        mutate: (input, fx) => {
          delete input.captures.deliveries![fx.singleOutboxId]!.timestamps!
            .firstAttemptAtUtc;
        },
      },
      {
        label: "partnerAcceptedAtUtc",
        expectedPath:
          "layerB.deliveries[outbox-synth-single-001].timestamps.partnerAcceptedAtUtc",
        mutate: (input, fx) => {
          delete input.captures.deliveries![fx.singleOutboxId]!.timestamps!
            .partnerAcceptedAtUtc;
        },
      },
      {
        label:
          "attempts[] when outbox.attempt_count >= 2 (claims cannot substitute)",
        expectedPath: "layerB.deliveries[outbox-synth-retry-002].attempts",
        mutate: (input, fx) => {
          delete input.captures.deliveries![fx.retryOutboxId]!.attempts;
        },
      },
      {
        label: "expectedNonDeliveries.fallbackUsed",
        expectedPath:
          "layerB.expectedNonDeliveries[outbox-synth-none-003].fallbackUsed",
        mutate: (input, fx) => {
          delete input.captures.expectedNonDeliveries![fx.nonDeliveryOutboxId]!
            .fallbackUsed;
        },
      },
    ];

    for (const omission of omissions) {
      const fx = makeFixture();
      const input = makeBaseInput(fx);
      omission.mutate(input, fx);
      const result = assembleLayerBEvidence(input);
      expect(result.ok, omission.label).toBe(false);
      expect(result.layerB, omission.label).toBeNull();
      expect(result.bundle, omission.label).toBeNull();
      expect(
        result.missing.some((m) => m.path === omission.expectedPath),
        `${omission.label}: expected missing path ${omission.expectedPath}, got ${JSON.stringify(result.missing)}`,
      ).toBe(true);
    }
  });

  it("enforces safe positive bigint parsing for event_sequence and truncation-based timestamptz normalization", () => {
    expect(parsePgBigIntToSafePositiveInt(1)).toBe(1);
    expect(parsePgBigIntToSafePositiveInt("1")).toBe(1);
    expect(parsePgBigIntToSafePositiveInt("9007199254740991")).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(parsePgBigIntToSafePositiveInt(42n)).toBe(42);
    expect(parsePgBigIntToSafePositiveInt("0")).toBeNull();
    expect(parsePgBigIntToSafePositiveInt("-1")).toBeNull();
    expect(parsePgBigIntToSafePositiveInt("1.5")).toBeNull();
    expect(parsePgBigIntToSafePositiveInt("9007199254740992")).toBeNull();
    expect(parsePgBigIntToSafePositiveInt("9223372036854775807")).toBeNull();
    expect(parsePgBigIntToSafePositiveInt(Number.NaN)).toBeNull();
    expect(parsePgBigIntToSafePositiveInt("abc")).toBeNull();

    // Truncate (floor) sub-ms digits — never round up!
    expect(normalizeTimestamptzToUtcIso("2026-12-13T10:01:03.123999Z")).toBe(
      "2026-12-13T10:01:03.123Z",
    );
    expect(normalizeTimestamptzToUtcIso("2026-12-13 10:01:03.999999+00")).toBe(
      "2026-12-13T10:01:03.999Z",
    );
    expect(normalizeTimestamptzToUtcIso("2026-12-13T18:01:03.5+08:00")).toBe(
      "2026-12-13T10:01:03.500Z",
    );
    expect(normalizeTimestamptzToUtcIso("2026-12-13T04:31:03-05:30")).toBe(
      "2026-12-13T10:01:03.000Z",
    );
    expect(
      normalizeTimestamptzToUtcIso(new Date("2026-12-13T10:01:03.456Z")),
    ).toBe("2026-12-13T10:01:03.456Z");
    expect(normalizeTimestamptzToUtcIso("2026-12-13 10:01:03")).toBeNull();
    expect(normalizeTimestamptzToUtcIso("2026-02-30T10:01:03Z")).toBeNull();

    // Unsafe bigint event_sequence must be rejected during assembly.
    const fx = makeFixture();
    (
      fx.rows.deliveryContextRows[0] as PartnerNotificationDeliveryContextRow
    ).event_sequence = "9007199254740992";
    const result = assembleLayerBEvidence(makeBaseInput(fx));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === "invalid_event_sequence")).toBe(
      true,
    );
  });

  it("rejects mismatched identifiers, fence tokens, receipt_id/local UUID confusion, and wire hashes", () => {
    const cases: Array<{
      code: string;
      mutate: (fx: ReturnType<typeof makeFixture>) => void;
    }> = [
      {
        code: "outbox_context_order_id_mismatch",
        mutate: (fx) => {
          (
            fx.rows
              .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow
          ).order_id = "other-order-id";
        },
      },
      {
        code: "route_context_order_id_mismatch",
        mutate: (fx) => {
          (
            fx.rows
              .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow
          ).order_id = "other-order-id";
        },
      },
      {
        code: "route_context_scope_mismatch",
        mutate: (fx) => {
          (
            fx.rows.routeRows[0] as OrderPartnerNotificationRouteRow
          ).partner_id = "other-partner-id";
        },
      },
      {
        code: "outbox_context_binding_mismatch",
        mutate: (fx) => {
          (
            fx.rows
              .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow
          ).binding_version = 1;
        },
      },
      {
        code: "outbox_context_scope_mismatch",
        mutate: (fx) => {
          (
            fx.rows
              .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow
          ).tenant_id = "other-tenant-id";
          (fx.rows.routeRows[0] as OrderPartnerNotificationRouteRow).tenant_id =
            "other-tenant-id";
        },
      },
      {
        code: "outbox_context_delivered_at_mismatch",
        mutate: (fx) => {
          (
            fx.rows.outboxRows[0] as ConsumerNotificationOutboxRow
          ).delivered_at = "2026-12-13T10:00:06.000Z";
        },
      },
      {
        code: "outbox_context_expires_at_mismatch",
        mutate: (fx) => {
          (
            fx.rows.outboxRows[0] as ConsumerNotificationOutboxRow
          ).partner_notification!.expiresAt = "2026-12-13T10:11:00.000Z";
        },
      },
      {
        code: "binding_webhook_id_mismatch",
        mutate: (fx) => {
          fx.rows.webhookEndpoint!.webhook_id = "other-webhook-id";
        },
      },
      {
        code: "authorization_entry_slug_mismatch",
        mutate: (fx) => {
          fx.rows.entry!.entry_slug = "other-entry-slug";
        },
      },
      {
        code: "binding_ownership_mismatch",
        mutate: (fx) => {
          fx.rows.entry!.tenant_id = "other-tenant-id";
        },
      },
      {
        code: "claim_receipt_fence_mismatch",
        mutate: (fx) => {
          (fx.rows.claimRows[0] as PushDeliveryClaimRow).fence_token = 999;
        },
      },
      {
        code: "receipt_dedupe_key_mismatch",
        mutate: (fx) => {
          (fx.rows.receiptRows[0] as PushDeliveryReceiptRow).dedupe_key =
            "wrong:dedupe";
        },
      },
      {
        code: "receipt_provider_message_ref_mismatch",
        mutate: (fx) => {
          (
            fx.rows.receiptRows[0] as PushDeliveryReceiptRow
          ).provider_message_ref = "partner-rcpt-mismatch";
        },
      },
      {
        code: "receipt_local_id_confused_with_partner_receipt_id",
        mutate: (fx) => {
          const localId = fx.singleReceiptLocalUuid;
          (
            fx.rows
              .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow
          ).receipt_id = localId;
          (
            fx.rows.receiptRows[0] as PushDeliveryReceiptRow
          ).provider_message_ref = localId;
          (
            fx.rows.outboxRows[0] as ConsumerNotificationOutboxRow
          ).partner_notification!.receiptId = localId;
          fx.captures.deliveries![fx.singleOutboxId]!.ack!.receipt_id = localId;
        },
      },
      {
        code: "outbox_context_receipt_id_mismatch",
        mutate: (fx) => {
          (
            fx.rows.outboxRows[0] as ConsumerNotificationOutboxRow
          ).partner_notification!.receiptId = "different-partner-rcpt";
        },
      },
      {
        code: "wire_payload_hash_mismatch",
        mutate: (fx) => {
          (
            fx.rows
              .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow
          ).wire_payload_hash = "0".repeat(64);
        },
      },
      {
        code: "wire_payload_identifier_mismatch",
        mutate: (fx) => {
          const ctx = fx.rows
            .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow;
          const tampered = {
            ...(ctx.wire_payload as Record<string, unknown>),
            deliveryId: "00000000-0000-4000-8000-00000000dead",
          };
          ctx.wire_payload = tampered;
          ctx.wire_payload_hash = computePartnerNotificationWireHash(tampered);
        },
      },
      {
        code: "outbox_wire_assignment_version_mismatch",
        mutate: (fx) => {
          (
            fx.rows.outboxRows[0] as ConsumerNotificationOutboxRow
          ).assignment_version = 4;
        },
      },
      {
        code: "binding_fingerprint_mismatch",
        mutate: (fx) => {
          fx.rows.binding!.validated_endpoint_fingerprint = "f".repeat(64);
        },
      },
      {
        code: "capture_ack_identity_mismatch",
        mutate: (fx) => {
          fx.captures.deliveries![fx.singleOutboxId]!.ack!.delivery_id =
            "00000000-0000-4000-8000-00000000dead";
        },
      },
      {
        code: "capture_ack_receipt_id_mismatch",
        mutate: (fx) => {
          fx.captures.deliveries![fx.singleOutboxId]!.ack!.receipt_id =
            "partner-rcpt-wrong-capture";
        },
      },
      {
        code: "capture_http_secret_version_mismatch",
        mutate: (fx) => {
          fx.captures.deliveries![fx.singleOutboxId]!.http!.secretVersion = 99;
        },
      },
      {
        code: "capture_attempts_count_mismatch",
        mutate: (fx) => {
          fx.captures.deliveries![fx.retryOutboxId]!.attempts = [
            fx.captures.deliveries![fx.retryOutboxId]!.attempts![0]!,
          ];
        },
      },
      {
        code: "capture_attempts_wire_hash_mismatch",
        mutate: (fx) => {
          const arr = [...fx.captures.deliveries![fx.retryOutboxId]!.attempts!];
          arr[0] = { ...arr[0]!, wirePayloadBytes: '{"tampered":true}' };
          fx.captures.deliveries![fx.retryOutboxId]!.attempts = arr;
        },
      },
      {
        code: "capture_attempts_final_fence_mismatch",
        mutate: (fx) => {
          const arr = [...fx.captures.deliveries![fx.retryOutboxId]!.attempts!];
          arr[1] = { ...arr[1]!, fenceToken: 99 };
          fx.captures.deliveries![fx.retryOutboxId]!.attempts = arr;
        },
      },
      {
        code: "capture_attempts_receipt_mismatch",
        mutate: (fx) => {
          const arr = [...fx.captures.deliveries![fx.retryOutboxId]!.attempts!];
          arr[0] = { ...arr[0]!, fenceToken: 5 };
          fx.captures.deliveries![fx.retryOutboxId]!.attempts = arr;
        },
      },
    ];

    for (const tc of cases) {
      const fx = makeFixture();
      tc.mutate(fx);
      const result = assembleLayerBEvidence(makeBaseInput(fx));
      expect(result.ok, tc.code).toBe(false);
      expect(result.bundle, tc.code).toBeNull();
      expect(
        result.issues.some((i) => i.code === tc.code),
        `${tc.code}: got issues=${JSON.stringify(result.issues)} missing=${JSON.stringify(result.missing)}`,
      ).toBe(true);
    }

    // Authorization-specific mismatch codes (entrySlug & endpointUrl).
    const fxAuthSlug = makeFixture();
    const resAuthSlug = assembleLayerBEvidence({
      ...makeBaseInput(fxAuthSlug),
      authorization: makeAuthorization({ entrySlug: "other-auth-entry" }),
    });
    expect(resAuthSlug.ok).toBe(false);
    expect(
      resAuthSlug.issues.some(
        (i) => i.code === "authorization_entry_slug_mismatch",
      ),
    ).toBe(true);

    const fxAuthUrl = makeFixture();
    const resAuthUrl = assembleLayerBEvidence({
      ...makeBaseInput(fxAuthUrl),
      authorization: makeAuthorization({
        endpointUrl: "https://other.partner-example.com/v1/push",
      }),
    });
    expect(resAuthUrl.ok).toBe(false);
    expect(
      resAuthUrl.issues.some(
        (i) => i.code === "authorization_endpoint_url_mismatch",
      ),
    ).toBe(true);

    // Missing required DB rows (outbox/context/route/claim/receipt) are itemized in missing[].
    const fxMissingClaim = makeFixture();
    (fxMissingClaim.rows.claimRows as PushDeliveryClaimRow[])[0] = {
      ...fxMissingClaim.rows.claimRows[0]!,
      outbox_id: "other-outbox-id",
    };
    const resMissingClaim = assembleLayerBEvidence(
      makeBaseInput(fxMissingClaim),
    );
    expect(resMissingClaim.ok).toBe(false);
    expect(
      resMissingClaim.missing.some(
        (m) =>
          m.path ===
          `layerB.deliveries[${fxMissingClaim.singleOutboxId}].claim`,
      ),
    ).toBe(true);

    // outbox.assignment_version null vs wire_payload mismatch rejected; both null accepted.
    const fxNullMismatch = makeFixture();
    (
      fxNullMismatch.rows.outboxRows[0] as ConsumerNotificationOutboxRow
    ).assignment_version = null;
    const resNullMismatch = assembleLayerBEvidence(
      makeBaseInput(fxNullMismatch),
    );
    expect(resNullMismatch.ok).toBe(false);
    expect(
      resNullMismatch.issues.some(
        (i) => i.code === "outbox_wire_assignment_version_mismatch",
      ),
    ).toBe(true);

    const fxBothNull = makeFixture();
    (
      fxBothNull.rows.outboxRows[0] as ConsumerNotificationOutboxRow
    ).assignment_version = null;
    const ctxNull = fxBothNull.rows
      .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow;
    const wpNull = ctxNull.wire_payload as Record<string, unknown>;
    const patchedWpNull = {
      ...wpNull,
      data: {
        ...(wpNull.data as Record<string, unknown>),
        assignmentVersion: null,
      },
    };
    ctxNull.wire_payload = patchedWpNull;
    ctxNull.wire_payload_hash =
      computePartnerNotificationWireHash(patchedWpNull);
    const resBothNull = assembleLayerBEvidence(makeBaseInput(fxBothNull));
    expect(resBothNull.ok).toBe(true);

    // Delivery outbox row carrying channelRouting (ambiguous / first_party_app) must be rejected.
    for (const ch of ["ambiguous", "first_party_app"] as const) {
      const fxCh = makeFixture();
      (
        fxCh.rows.outboxRows[0] as ConsumerNotificationOutboxRow
      ).channel_routing = {
        resolvedChannel: ch,
        failureReason:
          ch === "ambiguous" ? "route_ambiguous" : "configuration_blocked",
        retryDisposition: "manual_only",
        deliveryStage: null,
        receiptId: null,
      };
      const resCh = assembleLayerBEvidence(makeBaseInput(fxCh));
      expect(resCh.ok, ch).toBe(false);
      expect(
        resCh.issues.some((i) => i.code === "delivery_has_channel_routing"),
        ch,
      ).toBe(true);
    }
  });

  it("strips injected passenger identifiers and webhook secrets from assembled output", () => {
    const fx = makeFixture();
    const secretMarker = "whsec_live_secret_must_not_leak";
    const subjectMarker = "subj_secret_passenger_001";
    const passengerIdMarker = "drts_pax_secret_001";

    Object.assign(fx.rows.webhookEndpoint!, {
      secretValue: secretMarker,
      secretCredentials: [{ secretValue: secretMarker }],
      secretPreview: "whsec_...leak",
      secretHistory: [{ secretValue: secretMarker }],
      signingSecret: secretMarker,
      secret: secretMarker,
    });
    Object.assign(fx.rows.outboxRows[0]!, {
      passenger_subject_ref: subjectMarker,
      drts_passenger_id: passengerIdMarker,
    });
    Object.assign(fx.rows.routeRows[0]!, {
      passenger_subject_ref: subjectMarker,
      drts_passenger_id: passengerIdMarker,
    });
    Object.assign(fx.rows.claimRows[0]!, {
      passenger_subject_ref: subjectMarker,
    });
    Object.assign(fx.rows.receiptRows[0]!, {
      passenger_subject_ref: subjectMarker,
    });

    const result = assembleLayerBEvidence(makeBaseInput(fx));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const json = JSON.stringify(result.bundle);
    expect(json).not.toContain("passenger_subject_ref");
    expect(json).not.toContain("drts_passenger_id");
    expect(json).not.toContain("secretValue");
    expect(json).not.toContain("secretCredentials");
    expect(json).not.toContain("secretPreview");
    expect(json).not.toContain("secretHistory");
    expect(json).not.toContain("signingSecret");
    expect(json).not.toContain(secretMarker);
    expect(json).not.toContain(subjectMarker);
    expect(json).not.toContain(passengerIdMarker);

    const evaluation = evaluateSyntheticLayerBEvidence(result.bundle);
    expect(evaluation.state).toBe("synthetic_valid");
  });

  it("requires explicit provenance and keeps synthetic bundles rejected by loadAndEvaluateLayerFromEnv", () => {
    const fx = makeFixture();
    const missingProv = assembleLayerBEvidence({
      ...makeBaseInput(fx),
      evidenceSource: undefined as unknown as "synthetic_offline",
      isSynthetic: undefined as unknown as boolean,
    });
    expect(missingProv.ok).toBe(false);
    expect(missingProv.missing.some((m) => m.path === "evidenceSource")).toBe(
      true,
    );
    expect(missingProv.missing.some((m) => m.path === "isSynthetic")).toBe(
      true,
    );

    const mismatchProv = assembleLayerBEvidence({
      ...makeBaseInput(fx),
      evidenceSource: "live_authorized",
      isSynthetic: true,
    });
    expect(mismatchProv.ok).toBe(false);
    expect(
      mismatchProv.issues.some(
        (i) => i.code === "invalid_provenance_combination",
      ),
    ).toBe(true);

    const validSynth = assembleLayerBEvidence(makeBaseInput(fx));
    expect(validSynth.ok).toBe(true);
    if (!validSynth.ok) return;

    const tempDir = mkdtempSync(join(tmpdir(), "sr-live-push-readback-"));
    try {
      const evidencePath = join(tempDir, "bundle.json");
      writeFileSync(evidencePath, JSON.stringify(validSynth.bundle), "utf8");
      const liveEval = loadAndEvaluateLayerFromEnv("B", {
        DRTS_LIVE_PUSH_EVIDENCE_PATH: evidencePath,
        DRTS_LIVE_PUSH_CANDIDATE_SHA: CANDIDATE_SHA,
      });
      expect(liveEval.state).toBe("rejected");
      expect(liveEval.passed).toBe(false);
      expect(liveEval.proof).toBeNull();
      expect(
        liveEval.reasons.some((r) => r.code === "synthetic_evidence_not_live"),
      ).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("isolates no_notification_channel rows strictly to expectedNonDeliveries", () => {
    const fx = makeFixture();
    const misclassified = assembleLayerBEvidence({
      ...makeBaseInput(fx),
      deliveryOutboxIds: [fx.singleOutboxId, fx.nonDeliveryOutboxId],
      expectedNonDeliveryOutboxIds: [],
    });
    expect(misclassified.ok).toBe(false);
    expect(
      misclassified.issues.some(
        (i) => i.code === "no_notification_channel_in_deliveries",
      ),
    ).toBe(true);

    const overlapping = assembleLayerBEvidence({
      ...makeBaseInput(fx),
      deliveryOutboxIds: [fx.singleOutboxId],
      expectedNonDeliveryOutboxIds: [fx.singleOutboxId],
    });
    expect(overlapping.ok).toBe(false);
    expect(
      overlapping.issues.some(
        (i) => i.code === "expected_non_delivery_overlaps_delivery",
      ),
    ).toBe(true);

    const valid = assembleLayerBEvidence(makeBaseInput(fx));
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    expect(valid.layerB.expectedNonDeliveries).toEqual([
      {
        outboxId: fx.nonDeliveryOutboxId,
        orderId: "order-synth-none-003",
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
    ]);

    // Order-id overlap between expectedNonDeliveries and deliveries must be rejected.
    const fxOrderOverlap = makeFixture();
    (
      fxOrderOverlap.rows.outboxRows[2] as ConsumerNotificationOutboxRow
    ).order_id = fxOrderOverlap.rows.outboxRows[0]!.order_id;
    const resOrderOverlap = assembleLayerBEvidence(
      makeBaseInput(fxOrderOverlap),
    );
    expect(resOrderOverlap.ok).toBe(false);
    expect(
      resOrderOverlap.issues.some(
        (i) => i.code === "expected_non_delivery_overlaps_delivery",
      ),
    ).toBe(true);

    // Invalid non-delivery outbox row metadata (status='delivered').
    const fxBadRow = makeFixture();
    (fxBadRow.rows.outboxRows[2] as ConsumerNotificationOutboxRow).status =
      "delivered";
    const resBadRow = assembleLayerBEvidence(makeBaseInput(fxBadRow));
    expect(resBadRow.ok).toBe(false);
    expect(
      resBadRow.issues.some(
        (i) => i.code === "expected_non_delivery_invalid_row",
      ),
    ).toBe(true);

    // N1: acknowledged receipt with partner ref on another fence.
    const fxN1 = makeFixture();
    (fxN1.rows.receiptRows as PushDeliveryReceiptRow[]).push({
      ...fxN1.rows.receiptRows[3]!,
      receipt_id: "00000000-0000-4000-8000-00000000c099",
      fence_token: 2,
      dedupe_key: `${fxN1.nonDeliveryOutboxId}:2`,
      provider_name: "partner_webhook",
      provider_ack_state: "provider_acknowledged",
      provider_message_ref: "partner-rcpt-real",
    });
    const resN1 = assembleLayerBEvidence(makeBaseInput(fxN1));
    expect(resN1.ok).toBe(false);
    expect(
      resN1.issues.some(
        (i) => i.code === "expected_non_delivery_receipt_invalid",
      ),
    ).toBe(true);

    // N2: claim fence 9, only receipt is acknowledged at fence 3.
    const fxN2 = makeFixture();
    (fxN2.rows.claimRows[2] as PushDeliveryClaimRow).fence_token = 9;
    Object.assign(fxN2.rows.receiptRows[3]!, {
      provider_ack_state: "provider_acknowledged",
      provider_message_ref: "partner-rcpt-real",
    });
    const resN2 = assembleLayerBEvidence(makeBaseInput(fxN2));
    expect(resN2.ok).toBe(false);
    expect(
      resN2.issues.some(
        (i) => i.code === "expected_non_delivery_receipt_invalid",
      ),
    ).toBe(true);
    expect(
      resN2.missing.some(
        (m) =>
          m.path ===
          `layerB.expectedNonDeliveries[${fxN2.nonDeliveryOutboxId}].pushDeliveryReceipt`,
      ),
    ).toBe(true);

    // N3: no claim row, receipt acknowledged.
    const fxN3 = makeFixture();
    (fxN3.rows.claimRows as PushDeliveryClaimRow[]).splice(2, 1);
    Object.assign(fxN3.rows.receiptRows[3]!, {
      provider_ack_state: "provider_acknowledged",
      provider_message_ref: "partner-rcpt-real",
    });
    const resN3 = assembleLayerBEvidence(makeBaseInput(fxN3));
    expect(resN3.ok).toBe(false);
    expect(
      resN3.missing.some(
        (m) =>
          m.path ===
          `layerB.expectedNonDeliveries[${fxN3.nonDeliveryOutboxId}].claim`,
      ),
    ).toBe(true);
    expect(
      resN3.issues.some(
        (i) => i.code === "expected_non_delivery_receipt_invalid",
      ),
    ).toBe(true);

    // N4: acknowledged at claim fence.
    const fxN4 = makeFixture();
    Object.assign(fxN4.rows.receiptRows[3]!, {
      provider_ack_state: "provider_acknowledged",
      provider_message_ref: "partner-rcpt-real",
    });
    const resN4 = assembleLayerBEvidence(makeBaseInput(fxN4));
    expect(resN4.ok).toBe(false);
    expect(
      resN4.issues.some(
        (i) => i.code === "expected_non_delivery_receipt_invalid",
      ),
    ).toBe(true);

    // N5: claim fence 9 vs receipt fence 3 (provider_not_configured).
    const fxN5 = makeFixture();
    (fxN5.rows.claimRows[2] as PushDeliveryClaimRow).fence_token = 9;
    const resN5 = assembleLayerBEvidence(makeBaseInput(fxN5));
    expect(resN5.ok).toBe(false);
    expect(
      resN5.missing.some(
        (m) =>
          m.path ===
          `layerB.expectedNonDeliveries[${fxN5.nonDeliveryOutboxId}].pushDeliveryReceipt`,
      ),
    ).toBe(true);

    // N6: no claim and no receipt rows.
    const fxN6 = makeFixture();
    (fxN6.rows.claimRows as PushDeliveryClaimRow[]).splice(2, 1);
    fxN6.rows.receiptRows = fxN6.rows.receiptRows.filter(
      (r) => r.outbox_id !== fxN6.nonDeliveryOutboxId,
    );
    const resN6 = assembleLayerBEvidence(makeBaseInput(fxN6));
    expect(resN6.ok).toBe(false);
    expect(
      resN6.missing.some(
        (m) =>
          m.path ===
          `layerB.expectedNonDeliveries[${fxN6.nonDeliveryOutboxId}].claim`,
      ),
    ).toBe(true);
    expect(
      resN6.missing.some(
        (m) =>
          m.path ===
          `layerB.expectedNonDeliveries[${fxN6.nonDeliveryOutboxId}].pushDeliveryReceipt`,
      ),
    ).toBe(true);

    // Bad dedupe_key on non-delivery receipt.
    const fxBadDedupe = makeFixture();
    (fxBadDedupe.rows.receiptRows[3] as PushDeliveryReceiptRow).dedupe_key =
      "wrong:dedupe";
    const resBadDedupe = assembleLayerBEvidence(makeBaseInput(fxBadDedupe));
    expect(resBadDedupe.ok).toBe(false);
    expect(
      resBadDedupe.issues.some((i) => i.code === "receipt_dedupe_key_mismatch"),
    ).toBe(true);

    // Manual retry on non-delivery leaving multiple provider_not_configured receipts remains valid.
    const fxManualRetry = makeFixture();
    (fxManualRetry.rows.claimRows[2] as PushDeliveryClaimRow).fence_token = 4;
    (fxManualRetry.rows.receiptRows as PushDeliveryReceiptRow[]).push({
      ...fxManualRetry.rows.receiptRows[3]!,
      receipt_id: "00000000-0000-4000-8000-00000000c004",
      fence_token: 4,
      dedupe_key: `${fxManualRetry.nonDeliveryOutboxId}:4`,
    });
    const resManualRetry = assembleLayerBEvidence(makeBaseInput(fxManualRetry));
    expect(resManualRetry.ok).toBe(true);
    if (resManualRetry.ok) {
      expect(evaluateSyntheticLayerBEvidence(resManualRetry.bundle).state).toBe(
        "synthetic_valid",
      );
    }
  });

  it("rejects non-allowlisted or conflicting keys in wire_payload normalization", () => {
    const badExtra = normalizeWirePayloadForEvidence({
      event:
        PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.assignment_disclosure_ready,
      deliveryId: "d-1",
      occurredAt: "2026-12-13T10:00:00.000Z",
      tenantId: TENANT_ID,
      data: {
        schemaVersion: "1.0",
        phone: "0912345678",
      },
    });
    expect(badExtra.ok).toBe(false);
    if (!badExtra.ok) {
      expect(badExtra.code).toBe("wire_payload_field_not_allowlisted");
    }

    const badConflict = normalizeWirePayloadForEvidence({
      event:
        PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.assignment_disclosure_ready,
      deliveryId: "d-1",
      delivery_id: "d-2",
      occurredAt: "2026-12-13T10:00:00.000Z",
      tenantId: TENANT_ID,
      data: {},
    });
    expect(badConflict.ok).toBe(false);
    if (!badConflict.ok) {
      expect(badConflict.code).toBe("wire_payload_conflicting_keys");
    }

    // Missing wire_payload.data.recipient or navigation (with recomputed hash) must return wire_payload_invalid without throwing.
    for (const missingKey of ["recipient", "navigation"] as const) {
      const fx = makeFixture();
      const ctx = fx.rows
        .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow;
      const wp = ctx.wire_payload as Record<string, unknown>;
      const dataCopy = { ...(wp.data as Record<string, unknown>) };
      delete dataCopy[missingKey];
      ctx.wire_payload = { ...wp, data: dataCopy };
      ctx.wire_payload_hash = computePartnerNotificationWireHash(
        ctx.wire_payload,
      );
      const res = assembleLayerBEvidence(makeBaseInput(fx));
      expect(res.ok, missingKey).toBe(false);
      expect(
        res.issues.some((i) => i.code === "wire_payload_invalid"),
        missingKey,
      ).toBe(true);
    }
  });

  it("itemizes missing attempts[] fields, distinguishes explicit null, reconciles attempts[] with DB receipts, and populates deliveries[].failureReason", () => {
    // 1. Omitting any of the 11 required fields or outcome-conditional timestamps/claim must report missing[] (no silent ok:true).
    const requiredAttemptKeys = [
      "attemptNumber",
      "fenceToken",
      "attemptedAtUtc",
      "wirePayloadBytes",
      "wirePayloadHash",
      "outcome",
      "retryDisposition",
      "failureReason",
      "httpStatus",
      "ackStatus",
      "receiptId",
      "failedAtUtc",
      "nextAttemptAtUtc",
      "claimedAtUtc",
    ] as const;

    for (const key of requiredAttemptKeys) {
      const fx = makeFixture();
      const attempts = [
        ...fx.captures.deliveries![fx.retryOutboxId]!.attempts!,
      ];
      const copy = { ...attempts[0]! } as Record<string, unknown>;
      delete copy[key];
      attempts[0] = copy as unknown as LayerBDeliveryAttemptRecord;
      fx.captures.deliveries![fx.retryOutboxId]!.attempts = attempts;
      const res = assembleLayerBEvidence(makeBaseInput(fx));
      expect(res.ok, `omitted ${key}`).toBe(false);
      expect(
        res.missing.some(
          (m) =>
            m.path ===
            `layerB.deliveries[${fx.retryOutboxId}].attempts[0].${key}`,
        ),
        `omitted ${key}: got missing=${JSON.stringify(res.missing)} issues=${JSON.stringify(res.issues)}`,
      ).toBe(true);
      expect(res.issues, `omitted ${key}`).toEqual([]);
    }

    // 2. Omitting optional secretVersion or leaseExpiresAtUtc on transient_error still passes as synthetic_valid.
    for (const optKey of ["secretVersion", "leaseExpiresAtUtc"] as const) {
      const fx = makeFixture();
      const attempts = [
        ...fx.captures.deliveries![fx.retryOutboxId]!.attempts!,
      ];
      const copy = { ...attempts[0]! } as Record<string, unknown>;
      delete copy[optKey];
      attempts[0] = copy as unknown as LayerBDeliveryAttemptRecord;
      fx.captures.deliveries![fx.retryOutboxId]!.attempts = attempts;
      const res = assembleLayerBEvidence(makeBaseInput(fx));
      expect(res.ok, `optional ${optKey}`).toBe(true);
      if (res.ok) {
        expect(
          evaluateSyntheticLayerBEvidence(res.bundle).state,
          `optional ${optKey}`,
        ).toBe("synthetic_valid");
      }
    }

    // 3. Reconcile attempts[] against DB push_delivery_receipts (A2, A3, A4, A5, single-attempt extra receipt).
    // A2: captured transient_error/timeout with missing DB receipt for fence 11.
    const fxA2 = makeFixture();
    fxA2.rows.receiptRows = fxA2.rows.receiptRows.filter(
      (r) => !(r.outbox_id === fxA2.retryOutboxId && r.fence_token === 11),
    );
    const resA2 = assembleLayerBEvidence(makeBaseInput(fxA2));
    expect(resA2.ok).toBe(false);
    expect(
      resA2.issues.some((i) => i.code === "capture_attempts_receipt_mismatch"),
    ).toBe(true);

    // A3: extra DB rejected receipt fence 10 not listed in captured attempts[].
    const fxA3 = makeFixture();
    (fxA3.rows.receiptRows as PushDeliveryReceiptRow[]).push({
      ...fxA3.rows.receiptRows[1]!,
      receipt_id: "00000000-0000-4000-8000-00000000c010",
      fence_token: 10,
      dedupe_key: `${fxA3.retryOutboxId}:10`,
    });
    const resA3 = assembleLayerBEvidence(makeBaseInput(fxA3));
    expect(resA3.ok).toBe(false);
    expect(
      resA3.issues.some((i) => i.code === "capture_attempts_receipt_mismatch"),
    ).toBe(true);

    // A4: DB receipt says provider_not_configured while capture says transient_error.
    const fxA4 = makeFixture();
    (fxA4.rows.receiptRows[1] as PushDeliveryReceiptRow).provider_ack_state =
      "provider_not_configured";
    const resA4 = assembleLayerBEvidence(makeBaseInput(fxA4));
    expect(resA4.ok).toBe(false);
    expect(
      resA4.issues.some((i) => i.code === "capture_attempts_receipt_mismatch"),
    ).toBe(true);

    // Single-attempt delivery without attempts[] cannot have an extra receipt row on another fence.
    const fxSingleExtra = makeFixture();
    (fxSingleExtra.rows.receiptRows as PushDeliveryReceiptRow[]).push({
      ...fxSingleExtra.rows.receiptRows[0]!,
      receipt_id: "00000000-0000-4000-8000-00000000c098",
      fence_token: 6,
      dedupe_key: `${fxSingleExtra.singleOutboxId}:6`,
      provider_ack_state: "provider_rejected",
      provider_message_ref: null,
    });
    const resSingleExtra = assembleLayerBEvidence(makeBaseInput(fxSingleExtra));
    expect(resSingleExtra.ok).toBe(false);
    expect(
      resSingleExtra.issues.some(
        (i) => i.code === "capture_attempts_receipt_mismatch",
      ),
    ).toBe(true);

    // 4. unknown_db_failure: valid when DB has no receipt for fence 11; rejected when DB has receipt; missing lease/claimedAtUtc itemized.
    const makeUnknownDbFx = () => {
      const fx = makeFixture();
      fx.rows.receiptRows = fx.rows.receiptRows.filter(
        (r) => !(r.outbox_id === fx.retryOutboxId && r.fence_token === 11),
      );
      // Use assignment_disclosure_ready (TTL 600s) so 120s lease recovery finishes well before expires_at.
      const unknownExpiresAt = new Date(
        Date.parse("2026-12-13T10:01:00.000Z") +
          PARTNER_PASSENGER_EVENT_DEFAULT_TTL_SECONDS.assignment_disclosure_ready *
            1000,
      ).toISOString();
      const origWp = fx.rows.deliveryContextRows[1]!.wire_payload as Record<
        string,
        unknown
      >;
      const retryWp = {
        ...origWp,
        event:
          PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME.assignment_disclosure_ready,
        data: {
          ...(origWp.data as Record<string, unknown>),
          expiresAt: unknownExpiresAt,
          message: "車輛已安排，請回行程查看。",
        },
      };
      delete (retryWp.data as Record<string, unknown>).eta;
      const wireBytes = computePartnerNotificationWireBytes(retryWp);
      const wireHash = computePartnerNotificationWireHash(retryWp);
      (fx.rows.outboxRows[1] as ConsumerNotificationOutboxRow).event_type =
        "assignment_disclosure_ready";
      (
        fx.rows.outboxRows[1] as ConsumerNotificationOutboxRow
      ).partner_notification!.expiresAt = unknownExpiresAt;
      (
        fx.rows.deliveryContextRows[1] as PartnerNotificationDeliveryContextRow
      ).wire_payload = retryWp;
      (
        fx.rows.deliveryContextRows[1] as PartnerNotificationDeliveryContextRow
      ).wire_payload_hash = wireHash;
      (
        fx.rows.deliveryContextRows[1] as PartnerNotificationDeliveryContextRow
      ).expires_at = unknownExpiresAt;
      // queued_at = 10:01:01.000Z, claimed = 10:01:01.500Z, lease = 10:03:01.500Z, reclaim = 10:03:02.000Z
      (fx.rows.outboxRows[1] as ConsumerNotificationOutboxRow).delivered_at =
        "2026-12-13T10:03:03.000Z";
      (fx.rows.outboxRows[1] as ConsumerNotificationOutboxRow).next_attempt_at =
        "2026-12-13T10:03:03.000Z";
      (
        fx.rows.deliveryContextRows[1] as PartnerNotificationDeliveryContextRow
      ).delivered_at = "2026-12-13T10:03:03.000Z";
      (fx.rows.claimRows[1] as PushDeliveryClaimRow).claimed_at =
        "2026-12-13T10:03:02.000Z";
      (fx.rows.claimRows[1] as PushDeliveryClaimRow).lease_expires_at =
        "2026-12-13T10:05:02.000Z";
      fx.captures.deliveries![fx.retryOutboxId]!.timestamps = {
        firstAttemptAtUtc: "2026-12-13T10:01:02.000Z",
        partnerAcceptedAtUtc: "2026-12-13T10:03:02.500Z",
      };
      fx.captures.deliveries![fx.retryOutboxId]!.ack = {
        ...fx.captures.deliveries![fx.retryOutboxId]!.ack!,
        status: "accepted",
      };
      const ackObj = fx.captures.deliveries![fx.retryOutboxId]!.ack!;
      fx.captures.deliveries![fx.retryOutboxId]!.http!.ackBodyBytes =
        Buffer.byteLength(JSON.stringify(ackObj), "utf8");
      fx.captures.deliveries![fx.retryOutboxId]!.attempts = [
        {
          attemptNumber: 1,
          fenceToken: 11,
          attemptedAtUtc: "2026-12-13T10:01:02.000Z",
          wirePayloadBytes: wireBytes,
          wirePayloadHash: wireHash,
          outcome: "unknown_db_failure",
          retryDisposition: null,
          failureReason: null,
          httpStatus: null,
          ackStatus: null,
          receiptId: null,
          secretVersion: SECRET_VERSION,
          claimedAtUtc: "2026-12-13T10:01:01.500Z",
          leaseExpiresAtUtc: "2026-12-13T10:03:01.500Z",
        },
        {
          attemptNumber: 2,
          fenceToken: 12,
          attemptedAtUtc: "2026-12-13T10:03:02.100Z",
          wirePayloadBytes: wireBytes,
          wirePayloadHash: wireHash,
          outcome: "partner_accepted",
          retryDisposition: "none",
          failureReason: null,
          httpStatus: 200,
          ackStatus: "accepted",
          receiptId: fx.retryReceiptPartnerId,
          secretVersion: SECRET_VERSION,
          acknowledgedAtUtc: "2026-12-13T10:03:02.500Z",
          nextAttemptAtUtc: "2026-12-13T10:03:03.000Z",
          claimedAtUtc: "2026-12-13T10:03:02.000Z",
          leaseExpiresAtUtc: "2026-12-13T10:05:02.000Z",
        },
      ];
      return fx;
    };

    const fxUnknownOk = makeUnknownDbFx();
    const resUnknownOk = assembleLayerBEvidence(makeBaseInput(fxUnknownOk));
    expect(resUnknownOk.ok).toBe(true);
    if (resUnknownOk.ok) {
      const ev = evaluateSyntheticLayerBEvidence(resUnknownOk.bundle);
      expect(ev.state, JSON.stringify(ev.reasons)).toBe("synthetic_valid");
    }

    const fxUnknownWithReceipt = makeUnknownDbFx();
    (fxUnknownWithReceipt.rows.receiptRows as PushDeliveryReceiptRow[]).push({
      receipt_id: "00000000-0000-4000-8000-00000000c011",
      outbox_id: fxUnknownWithReceipt.retryOutboxId,
      dedupe_key: `${fxUnknownWithReceipt.retryOutboxId}:11`,
      fence_token: 11,
      provider_name: "partner_webhook",
      provider_ack_state: "provider_rejected",
      provider_message_ref: null,
      device_delivery_state: "unknown",
      acked_at: null,
      created_at: "2026-12-13T10:01:03.000Z",
    });
    const resUnknownWithReceipt = assembleLayerBEvidence(
      makeBaseInput(fxUnknownWithReceipt),
    );
    expect(resUnknownWithReceipt.ok).toBe(false);
    expect(
      resUnknownWithReceipt.issues.some(
        (i) => i.code === "capture_attempts_receipt_mismatch",
      ),
    ).toBe(true);

    const fxUnknownMissingLease = makeUnknownDbFx();
    const attArr = [
      ...fxUnknownMissingLease.captures.deliveries![
        fxUnknownMissingLease.retryOutboxId
      ]!.attempts!,
    ];
    const att0Copy = { ...attArr[0]! } as Record<string, unknown>;
    delete att0Copy.leaseExpiresAtUtc;
    const att1Copy = { ...attArr[1]! } as Record<string, unknown>;
    delete att1Copy.claimedAtUtc;
    delete att1Copy.leaseExpiresAtUtc;
    attArr[0] = att0Copy as unknown as LayerBDeliveryAttemptRecord;
    attArr[1] = att1Copy as unknown as LayerBDeliveryAttemptRecord;
    fxUnknownMissingLease.captures.deliveries![
      fxUnknownMissingLease.retryOutboxId
    ]!.attempts = attArr;
    const resUnknownMissingLease = assembleLayerBEvidence(
      makeBaseInput(fxUnknownMissingLease),
    );
    expect(resUnknownMissingLease.ok).toBe(false);
    expect(
      resUnknownMissingLease.missing.some(
        (m) =>
          m.path ===
          `layerB.deliveries[${fxUnknownMissingLease.retryOutboxId}].attempts[0].leaseExpiresAtUtc`,
      ),
    ).toBe(true);
    expect(
      resUnknownMissingLease.missing.some(
        (m) =>
          m.path ===
          `layerB.deliveries[${fxUnknownMissingLease.retryOutboxId}].attempts[1].claimedAtUtc`,
      ),
    ).toBe(true);

    // 5. deliveries[].failureReason comes from delivery_contexts.failure_reason and is documented in LAYER_B_FIELD_SOURCE_TABLE.
    const failureReasonEntry = LAYER_B_FIELD_SOURCE_TABLE.find(
      (e) => e.evidencePath === "layerB.deliveries[].failureReason",
    );
    expect(failureReasonEntry).toBeDefined();
    expect(failureReasonEntry?.sourceKind).toBe("database");
    expect(failureReasonEntry?.tableOrSource).toBe(
      "mobility.phase1_partner_notification_delivery_contexts",
    );
    expect(failureReasonEntry?.columnOrKey).toBe("failure_reason");

    const fxFailReason = makeFixture();
    (
      fxFailReason.rows
        .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow
    ).failure_reason = "provider_transient_error";
    const resFailReason = assembleLayerBEvidence(makeBaseInput(fxFailReason));
    expect(resFailReason.ok).toBe(true);
    if (resFailReason.ok) {
      expect(resFailReason.layerB.deliveries![0]!.failureReason).toBe(
        "provider_transient_error",
      );
      expect(evaluateSyntheticLayerBEvidence(resFailReason.bundle).state).toBe(
        "rejected",
      );
    }
  });

  it("rejects invalid optional attempt timestamps and reports missing subfields without silent fallbacks", () => {
    // 1. Optional attempt timestamp without timezone must fail with invalid_timestamp.
    const fxTs = makeFixture();
    const retryArr = [
      ...fxTs.captures.deliveries![fxTs.retryOutboxId]!.attempts!,
    ];
    retryArr[0] = { ...retryArr[0]!, failedAtUtc: "2026-12-13 10:01:03" };
    fxTs.captures.deliveries![fxTs.retryOutboxId]!.attempts = retryArr;
    const resTs = assembleLayerBEvidence(makeBaseInput(fxTs));
    expect(resTs.ok).toBe(false);
    expect(
      resTs.issues.some(
        (i) =>
          i.code === "invalid_timestamp" &&
          i.path ===
            `layerB.deliveries[${fxTs.retryOutboxId}].attempts[0].failedAtUtc`,
      ),
    ).toBe(true);

    // 2. Partial activationTransition reports itemized missing subfields.
    const fxTr = makeFixture();
    fxTr.captures.binding!.activationTransition = {
      bindingId: "",
      fromVersion: 0,
      toVersion: 2,
      fromState: "test_pending",
      toState: "ready",
      validatedEndpointFingerprint: ENDPOINT_FINGERPRINT,
      activatedAtUtc: undefined as unknown as string,
    };
    const resTr = assembleLayerBEvidence(makeBaseInput(fxTr));
    expect(resTr.ok).toBe(false);
    expect(
      resTr.missing.some(
        (m) =>
          m.path === "layerB.bindingSnapshot.activationTransition.bindingId",
      ),
    ).toBe(true);
    expect(
      resTr.missing.some(
        (m) =>
          m.path === "layerB.bindingSnapshot.activationTransition.fromVersion",
      ),
    ).toBe(true);
    expect(
      resTr.missing.some(
        (m) =>
          m.path ===
          "layerB.bindingSnapshot.activationTransition.activatedAtUtc",
      ),
    ).toBe(true);

    // 3. Partial authorization, missing partnerNotification subfields, missing provider_name, invalid binding_version.
    const fxFields = makeFixture();
    (
      fxFields.rows.outboxRows[0] as ConsumerNotificationOutboxRow
    ).partner_notification = {
      receiptId: fxFields.singleReceiptPartnerId,
    };
    (fxFields.rows.receiptRows[0] as PushDeliveryReceiptRow).provider_name =
      null;
    (
      fxFields.rows
        .deliveryContextRows[0] as PartnerNotificationDeliveryContextRow
    ).binding_version = "not-a-number";
    const resFields = assembleLayerBEvidence({
      ...makeBaseInput(fxFields),
      authorization: {
        ...makeAuthorization(),
        approvalRef: "",
      },
    });
    expect(resFields.ok).toBe(false);
    expect(
      resFields.missing.some(
        (m) => m.path === "layerB.authorization.approvalRef",
      ),
    ).toBe(true);
    expect(
      resFields.missing.some(
        (m) =>
          m.path ===
          `layerB.deliveries[${fxFields.singleOutboxId}].outbox.partnerNotification.deliveryTarget`,
      ),
    ).toBe(true);
    expect(
      resFields.missing.some(
        (m) =>
          m.path ===
          `layerB.deliveries[${fxFields.singleOutboxId}].outbox.partnerNotification.downstreamStatus`,
      ),
    ).toBe(true);
    expect(
      resFields.missing.some(
        (m) =>
          m.path ===
          `layerB.deliveries[${fxFields.singleOutboxId}].outbox.partnerNotification.expiresAtUtc`,
      ),
    ).toBe(true);
    expect(
      resFields.missing.some(
        (m) =>
          m.path ===
          `layerB.deliveries[${fxFields.singleOutboxId}].pushDeliveryReceipt.providerName`,
      ),
    ).toBe(true);
    expect(
      resFields.issues.some(
        (i) =>
          i.code === "invalid_binding_version" &&
          i.path ===
            `layerB.deliveries[${fxFields.singleOutboxId}].deliveryContext.bindingVersion`,
      ),
    ).toBe(true);

    // 4. Schema/list/shape validation issue codes.
    const shapeCases: Array<{
      code: string;
      mutate: (
        fx: ReturnType<typeof makeFixture>,
        input: AssembleLayerBEvidenceInput,
      ) => void;
    }> = [
      {
        code: "invalid_outbox_id",
        mutate: (_fx, input) => {
          input.deliveryOutboxIds = ["", ...input.deliveryOutboxIds];
        },
      },
      {
        code: "duplicate_outbox_id",
        mutate: (fx, input) => {
          input.deliveryOutboxIds = [fx.singleOutboxId, fx.singleOutboxId];
        },
      },
      {
        code: "binding_version_invalid",
        mutate: (fx) => {
          fx.rows.binding!.version = 0;
        },
      },
      {
        code: "webhook_events_invalid",
        mutate: (fx) => {
          fx.rows.webhookEndpoint!.events = "not-an-array";
        },
      },
      {
        code: "binding_event_types_invalid",
        mutate: (fx) => {
          fx.rows.binding!.event_types = "not-an-array";
        },
      },
      {
        code: "webhook_secret_version_invalid",
        mutate: (fx) => {
          fx.rows.webhookEndpoint!.secret_version = 0;
        },
      },
      {
        code: "webhook_owner_ref_invalid",
        mutate: (fx) => {
          fx.rows.webhookEndpoint!.owner_ref = 123;
        },
      },
      {
        code: "retry_policy_snapshot_invalid",
        mutate: (fx) => {
          fx.rows.webhookEndpoint!.retry_policy = { maxAttempts: 0 };
        },
      },
      {
        code: "invalid_attempt_count",
        mutate: (fx) => {
          (
            fx.rows.outboxRows[0] as ConsumerNotificationOutboxRow
          ).attempt_count = 0;
        },
      },
      {
        code: "invalid_assignment_version",
        mutate: (fx) => {
          (
            fx.rows.outboxRows[0] as ConsumerNotificationOutboxRow
          ).assignment_version = -1;
        },
      },
      {
        code: "claim_fence_invalid",
        mutate: (fx) => {
          (fx.rows.claimRows[0] as PushDeliveryClaimRow).fence_token = 0;
        },
      },
      {
        code: "capture_attempts_invalid",
        mutate: (fx) => {
          const arr = [...fx.captures.deliveries![fx.retryOutboxId]!.attempts!];
          arr[0] = {
            ...arr[0]!,
            outcome: "bogus_outcome" as LayerBDeliveryAttemptRecord["outcome"],
          };
          fx.captures.deliveries![fx.retryOutboxId]!.attempts = arr;
        },
      },
    ];

    for (const sc of shapeCases) {
      const fx = makeFixture();
      const input = makeBaseInput(fx);
      sc.mutate(fx, input);
      const res = assembleLayerBEvidence(input);
      expect(res.ok, sc.code).toBe(false);
      expect(
        res.issues.some((i) => i.code === sc.code),
        `${sc.code}: got issues=${JSON.stringify(res.issues)}`,
      ).toBe(true);
    }
  });
});
