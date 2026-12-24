import {
  ORDER_PARTNER_NOTIFICATION_ROUTE_POLICY_VERSION,
  PARTNER_NOTIFICATION_SCHEMA_VERSION,
  PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME,
  type PartnerPassengerEventType,
  type WebhookRetryPolicyRecord,
} from "@drts/contracts";
import {
  computePartnerEndpointFingerprint,
  computePartnerNotificationWireBytes,
  computePartnerNotificationWireHash,
  type LayerBAuthorization,
  type LayerBBindingActivationTransition,
  type LayerBBindingSnapshot,
  type LayerBDeliveryAttemptRecord,
  type LayerBDeliveryRecord,
  type LayerBEvidence,
  type LayerBExpectedNonDeliveryRecord,
  type LayerBPartnerAckV1,
  type LayerBRetryPolicySnapshot,
  type LivePushAcceptanceBundle,
} from "./evidence";

/**
 * Read-only Layer B persistent-record readback and pure evidence assembler for
 * SR-LIVE-PUSH-001-DEV-5 (handback target: SR-LIVE-PUSH-001).
 *
 * Design guarantees:
 * - Part A (`readLayerBPersistentRows`) accepts a caller-provided query client,
 *   runs inside `REPEATABLE READ READ ONLY`, uses explicit column-listed
 *   `SELECT` queries (never `SELECT *`, never `FOR UPDATE`), omits
 *   `passenger_subject_ref` and `drts_passenger_id`, and extracts only
 *   non-secret keys from `admin.phase1_tenant_webhook_endpoints.record`.
 * - Part B (`assembleLayerBEvidence`) is a pure function with zero I/O, zero
 *   wall-clock access, and zero fabricated defaults. Missing DB rows or
 *   non-persisted capture fields are returned as itemized `missing[]`; cross-table
 *   or hash/fence/receipt/provenance mismatches are returned as `issues[]`.
 * - Reuses fingerprint, wire-byte, wire-hash functions and types directly from
 *   `./evidence` (never duplicates them).
 * - Does NOT alter `evidence.ts` verdicts and does NOT satisfy any live
 *   acceptance gate by itself.
 */

export const LAYER_B_READBACK_TRANSACTION_SQL = Object.freeze({
  begin: "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
  commit: "COMMIT",
  rollback: "ROLLBACK",
});

export const LAYER_B_READBACK_QUERIES = Object.freeze({
  partnerChannelEntry: [
    "SELECT entry_slug, tenant_id, partner_id, status",
    "FROM admin.phase1_partner_channel_entries",
    "WHERE entry_slug = $1",
  ].join(" "),
  partnerNotificationBinding: [
    "SELECT entry_slug, binding_id, tenant_id, partner_id, webhook_id,",
    "version, state, purpose, event_types, schema_version,",
    "acknowledgement_policy, validated_endpoint_fingerprint,",
    "validated_at, updated_at",
    "FROM admin.phase1_partner_notification_bindings",
    "WHERE entry_slug = $1",
  ].join(" "),
  tenantWebhookEndpoint: [
    "SELECT webhook_id, tenant_id, status,",
    "record->>'url' AS url,",
    "record->'events' AS events,",
    "record->'secretVersion' AS secret_version,",
    "record->>'ownerRef' AS owner_ref,",
    "record->'retryPolicy' AS retry_policy",
    "FROM admin.phase1_tenant_webhook_endpoints",
    "WHERE webhook_id = $1",
  ].join(" "),
  consumerNotificationOutbox: [
    "SELECT outbox_id, order_id, event_type, assignment_version,",
    "payload->'partnerNotification' AS partner_notification,",
    "payload->'channelRouting' AS channel_routing,",
    "status, attempt_count, next_attempt_at, created_at, delivered_at",
    "FROM ops.consumer_notification_outbox",
    "WHERE outbox_id = ANY($1::varchar[])",
    "ORDER BY created_at ASC, outbox_id ASC",
  ].join(" "),
  partnerNotificationDeliveryContexts: [
    "SELECT outbox_id, delivery_id, order_id, entry_slug, tenant_id,",
    "partner_id, binding_id, binding_version, webhook_id,",
    "endpoint_fingerprint, wire_payload, wire_payload_hash,",
    "event_sequence, expires_at, retry_policy_snapshot,",
    "delivery_target, delivery_stage, retry_disposition, failure_reason,",
    "receipt_id, downstream_status, created_at, delivered_at",
    "FROM mobility.phase1_partner_notification_delivery_contexts",
    "WHERE outbox_id = ANY($1::varchar[])",
    "ORDER BY created_at ASC, outbox_id ASC",
  ].join(" "),
  orderPartnerNotificationRoutes: [
    "SELECT order_id, tenant_id, partner_id, entry_slug, partner_user_ref,",
    "notification_policy_version, ride_ref, created_at",
    "FROM mobility.phase1_order_partner_notification_routes",
    "WHERE order_id = ANY($1::varchar[])",
    "ORDER BY created_at ASC, order_id ASC",
  ].join(" "),
  pushDeliveryClaims: [
    "SELECT outbox_id, claim_state, fence_token, lease_expires_at, claimed_at",
    "FROM ops.phase1_push_delivery_claims",
    "WHERE outbox_id = ANY($1::varchar[])",
    "ORDER BY outbox_id ASC",
  ].join(" "),
  pushDeliveryReceipts: [
    "SELECT receipt_id, outbox_id, dedupe_key, fence_token, provider_name,",
    "provider_ack_state, provider_message_ref, device_delivery_state,",
    "acked_at, created_at",
    "FROM ops.phase1_push_delivery_receipts",
    "WHERE outbox_id = ANY($1::varchar[])",
    "ORDER BY outbox_id ASC, fence_token ASC, created_at ASC",
  ].join(" "),
});

export type LayerBFieldSourceKind =
  | "database"
  | "database_derived"
  | "capture_required"
  | "capture_conditional"
  | "caller_authorization"
  | "caller_provenance";

export interface LayerBFieldSourceEntry {
  readonly evidencePath: string;
  readonly sourceKind: LayerBFieldSourceKind;
  readonly tableOrSource: string;
  readonly columnOrKey: string;
  readonly migrationOrContractRef: string;
  readonly notes: string;
}

/**
 * Authoritative field-to-source map for `LivePushAcceptanceBundle` /
 * `LayerBEvidence`. Verified against V0012, V0021, V0056, V0099, V0104, V0105,
 * `multi-taxi.repository.ts`, and `tenant-partner.service.ts`.
 *
 * Audited non-persisted items (must come from caller-attached capture records):
 * 1. HTTP status (`deliveries[].http.status`) — not stored on V0056/V0099/V0105.
 * 2. Redirect / DNS private-IP / HMAC verification flags (`http.redirectFollowed`,
 *    `dnsResolvedPrivateIp`, `hmacVerified`, `secretVersion`) — never persisted.
 * 3. Raw ACK object & byte count (`ack.*`, `http.ackBodyBytes`) — only
 *    `receipt_id` is stored on `delivery_contexts.receipt_id`,
 *    `outbox.payload.partnerNotification.receiptId`, and
 *    `receipts.provider_message_ref`; ACK `schema_version`, `status`, and byte
 *    size are never persisted.
 * 4. Contract test outcome (`contractTestEvent`, `contractTestPassed`,
 *    `contractTestBindingVersion`) — V0104 stores only current
 *    `validated_endpoint_fingerprint` and `validated_at`.
 * 5. Binding activation transition (`activationTransition`) — V0104 has a single
 *    mutable row per `entry_slug`, no version transition history table.
 * 6. First-attempt & partner-accepted timestamps (`firstAttemptAtUtc`,
 *    `partnerAcceptedAtUtc`) — `claims.claimed_at` is overwritten on reclaim;
 *    `recordPushDeliveryOutcome` never writes `receipts.acked_at`.
 * 7. Per-attempt retry history (`attempts[]`) — `ops.phase1_push_delivery_claims`
 *    has exactly 1 row per `outbox_id` and `admin.phase1_tenant_webhook_deliveries`
 *    has 1 row per `delivery_id` overwritten on retry; neither is attempt history.
 */
export const LAYER_B_FIELD_SOURCE_TABLE: readonly LayerBFieldSourceEntry[] =
  Object.freeze([
    {
      evidencePath: "schemaVersion",
      sourceKind: "caller_provenance",
      tableOrSource: "contract_constant",
      columnOrKey: "PARTNER_NOTIFICATION_SCHEMA_VERSION",
      migrationOrContractRef: "packages/contracts",
      notes: "Fixed schema version constant '1.0'.",
    },
    {
      evidencePath: "evidenceSource",
      sourceKind: "caller_provenance",
      tableOrSource: "caller_input",
      columnOrKey: "evidenceSource",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "Must be explicitly provided ('live_authorized' or 'synthetic_offline').",
    },
    {
      evidencePath: "isSynthetic",
      sourceKind: "caller_provenance",
      tableOrSource: "caller_input",
      columnOrKey: "isSynthetic",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes: "Must be explicitly provided boolean matching evidenceSource.",
    },
    {
      evidencePath: "baseSha",
      sourceKind: "caller_provenance",
      tableOrSource: "caller_input",
      columnOrKey: "baseSha",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes: "Full 40-char lowercase git SHA supplied by caller.",
    },
    {
      evidencePath: "candidateSha",
      sourceKind: "caller_provenance",
      tableOrSource: "caller_input",
      columnOrKey: "candidateSha",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes: "Full 40-char lowercase git SHA supplied by caller.",
    },
    {
      evidencePath: "deployedSha",
      sourceKind: "caller_provenance",
      tableOrSource: "caller_input",
      columnOrKey: "deployedSha",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes: "Full 40-char lowercase deployed git SHA supplied by caller.",
    },
    {
      evidencePath: "generatedAtUtc",
      sourceKind: "caller_provenance",
      tableOrSource: "caller_input",
      columnOrKey: "generatedAtUtc",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes: "Explicit caller UTC timestamp normalized by truncation to ms.",
    },
    {
      evidencePath: "layerB.authorization",
      sourceKind: "caller_authorization",
      tableOrSource: "caller_input",
      columnOrKey: "authorization",
      migrationOrContractRef: "SR-LIVE-PUSH-001 §3.1",
      notes:
        "Written authorization metadata; cross-checked against entrySlug and endpoint URL.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.bindingId",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_notification_bindings",
      columnOrKey: "binding_id",
      migrationOrContractRef: "V0104",
      notes: "Unique binding UUID.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.entrySlug",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_notification_bindings",
      columnOrKey: "entry_slug",
      migrationOrContractRef: "V0104",
      notes:
        "Cross-checked with partner_channel_entries.entry_slug and authorization.entrySlug.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.tenantId",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_notification_bindings",
      columnOrKey: "tenant_id",
      migrationOrContractRef: "V0104",
      notes: "Must match entryTenantId and webhookTenantId.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.entryTenantId",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_channel_entries",
      columnOrKey: "tenant_id",
      migrationOrContractRef: "V0021",
      notes: "Partner channel entry owning tenant.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.webhookTenantId",
      sourceKind: "database",
      tableOrSource: "admin.phase1_tenant_webhook_endpoints",
      columnOrKey: "tenant_id",
      migrationOrContractRef: "V0012",
      notes: "Webhook endpoint owning tenant.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.partnerId",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_notification_bindings",
      columnOrKey: "partner_id",
      migrationOrContractRef: "V0104",
      notes: "Must match entryPartnerId.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.entryPartnerId",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_channel_entries",
      columnOrKey: "partner_id",
      migrationOrContractRef: "V0021",
      notes: "Partner channel entry owning partner.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.webhookId",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_notification_bindings",
      columnOrKey: "webhook_id",
      migrationOrContractRef: "V0104",
      notes: "Must match admin.phase1_tenant_webhook_endpoints.webhook_id.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.secretVersion",
      sourceKind: "database",
      tableOrSource: "admin.phase1_tenant_webhook_endpoints",
      columnOrKey: "record->'secretVersion'",
      migrationOrContractRef: "V0012",
      notes:
        "Extracted key only; raw record/secret material is never selected.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.hmacSecretVersion",
      sourceKind: "database_derived",
      tableOrSource: "admin.phase1_tenant_webhook_endpoints",
      columnOrKey: "record->'secretVersion'",
      migrationOrContractRef: "V0012",
      notes: "Formatted strictly as `v${secretVersion}`.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.ownerRef",
      sourceKind: "database",
      tableOrSource: "admin.phase1_tenant_webhook_endpoints",
      columnOrKey: "record->>'ownerRef'",
      migrationOrContractRef: "V0012",
      notes: "Extracted key only (nullable); feeds endpoint fingerprint.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.version",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_notification_bindings",
      columnOrKey: "version",
      migrationOrContractRef: "V0104",
      notes: "Optimistic-concurrency version integer.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.state",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_notification_bindings",
      columnOrKey: "state",
      migrationOrContractRef: "V0104",
      notes: "Current binding governance state.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.entryStatus",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_channel_entries",
      columnOrKey: "status",
      migrationOrContractRef: "V0021",
      notes: "Current partner entry status.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.webhookStatus",
      sourceKind: "database",
      tableOrSource: "admin.phase1_tenant_webhook_endpoints",
      columnOrKey: "status",
      migrationOrContractRef: "V0012",
      notes: "Current webhook endpoint status.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.validatedEndpointFingerprint",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_notification_bindings",
      columnOrKey: "validated_endpoint_fingerprint",
      migrationOrContractRef: "V0104",
      notes: "Stored SHA-256 fingerprint from last passing binding test.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.currentEndpointFingerprint",
      sourceKind: "database_derived",
      tableOrSource: "admin.phase1_tenant_webhook_endpoints",
      columnOrKey:
        "record->>'url', record->'events', record->'secretVersion', record->>'ownerRef'",
      migrationOrContractRef: "V0012 / partner-notification-fingerprint.ts",
      notes:
        "Recomputed via computePartnerEndpointFingerprint from evidence.ts.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.contractTestEvent",
      sourceKind: "capture_required",
      tableOrSource: "capture.binding",
      columnOrKey: "contractTestEvent",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "Not persisted in V0104; only validated_endpoint_fingerprint/validated_at exist.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.contractTestPassed",
      sourceKind: "capture_required",
      tableOrSource: "capture.binding",
      columnOrKey: "contractTestPassed",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "Not persisted in V0104; caller must supply captured test outcome.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.contractTestBindingVersion",
      sourceKind: "capture_required",
      tableOrSource: "capture.binding",
      columnOrKey: "contractTestBindingVersion",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "Not persisted in V0104; caller must supply the binding version tested.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.activationTransition",
      sourceKind: "capture_conditional",
      tableOrSource: "capture.binding",
      columnOrKey: "activationTransition",
      migrationOrContractRef: "V0104 / SR-LIVE-PUSH-001",
      notes:
        "No binding history table exists; required when contractTestBindingVersion === binding.version - 1.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.bindingEventTypes",
      sourceKind: "database",
      tableOrSource: "admin.phase1_partner_notification_bindings",
      columnOrKey: "event_types",
      migrationOrContractRef: "V0104",
      notes: "Internal subscribed event allowlist (jsonb string array).",
    },
    {
      evidencePath: "layerB.bindingSnapshot.endpointEvents",
      sourceKind: "database",
      tableOrSource: "admin.phase1_tenant_webhook_endpoints",
      columnOrKey: "record->'events'",
      migrationOrContractRef: "V0012",
      notes: "External wire event allowlist extracted from webhook record.",
    },
    {
      evidencePath: "layerB.bindingSnapshot.retryPolicySnapshot",
      sourceKind: "database",
      tableOrSource: "admin.phase1_tenant_webhook_endpoints",
      columnOrKey: "record->'retryPolicy'",
      migrationOrContractRef: "V0012",
      notes: "Current endpoint retry policy object (non-secret key only).",
    },
    {
      evidencePath:
        "layerB.bindingSnapshot.retryPolicySnapshot.attemptTimeoutMs",
      sourceKind: "capture_conditional",
      tableOrSource: "capture.binding",
      columnOrKey: "attemptTimeoutMs",
      migrationOrContractRef: "partner-notification-https.ts",
      notes: "Optional platform transport limit not stored in V0105/V0012.",
    },
    {
      evidencePath:
        "layerB.bindingSnapshot.retryPolicySnapshot.maxAckBodyBytes",
      sourceKind: "capture_conditional",
      tableOrSource: "capture.binding",
      columnOrKey: "maxAckBodyBytes",
      migrationOrContractRef: "webhook-dispatch.service.ts",
      notes:
        "Optional platform 4 KiB ACK cap declaration not stored in V0105/V0012.",
    },
    {
      evidencePath: "layerB.deliveries[].outboxId",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "outbox_id",
      migrationOrContractRef: "V0056",
      notes:
        "Primary key; cross-checked with delivery_contexts, claim, and receipts.",
    },
    {
      evidencePath: "layerB.deliveries[].notificationId",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "wire_payload.data.notification_id",
      migrationOrContractRef: "V0105",
      notes: "Cross-checked to equal outbox_id.",
    },
    {
      evidencePath: "layerB.deliveries[].deliveryId",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "delivery_id",
      migrationOrContractRef: "V0105",
      notes: "Unique UUID cross-checked with wire_payload.deliveryId.",
    },
    {
      evidencePath: "layerB.deliveries[].orderId",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "order_id",
      migrationOrContractRef: "V0056",
      notes:
        "Cross-checked with delivery_contexts.order_id and routes.order_id.",
    },
    {
      evidencePath: "layerB.deliveries[].rideRef",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_order_partner_notification_routes",
      columnOrKey: "ride_ref",
      migrationOrContractRef: "V0104",
      notes:
        "Cross-checked with wire_payload.data.ride_ref and navigation.ride_ref.",
    },
    {
      evidencePath: "layerB.deliveries[].entrySlug",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "entry_slug",
      migrationOrContractRef: "V0105",
      notes: "Cross-checked with routes.entry_slug and binding.entry_slug.",
    },
    {
      evidencePath: "layerB.deliveries[].tenantId",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "tenant_id",
      migrationOrContractRef: "V0105",
      notes: "Cross-checked with routes.tenant_id and binding.tenant_id.",
    },
    {
      evidencePath: "layerB.deliveries[].partnerId",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "partner_id",
      migrationOrContractRef: "V0105",
      notes: "Cross-checked with routes.partner_id and binding.partner_id.",
    },
    {
      evidencePath: "layerB.deliveries[].partnerUserRef",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_order_partner_notification_routes",
      columnOrKey: "partner_user_ref",
      migrationOrContractRef: "V0104",
      notes:
        "Opaque partner ref only; drts_passenger_id and passenger_subject_ref are excluded.",
    },
    {
      evidencePath: "layerB.deliveries[].eventType",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "event_type",
      migrationOrContractRef: "V0056",
      notes: "Internal event type.",
    },
    {
      evidencePath: "layerB.deliveries[].wireEvent",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "wire_payload.event",
      migrationOrContractRef: "V0105",
      notes:
        "Cross-checked against PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME[eventType].",
    },
    {
      evidencePath: "layerB.deliveries[].eventSequence",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "event_sequence",
      migrationOrContractRef: "V0105",
      notes: "PostgreSQL bigint parsed via strict positive safe-integer check.",
    },
    {
      evidencePath: "layerB.deliveries[].channel",
      sourceKind: "database_derived",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "delivery_target",
      migrationOrContractRef: "V0105",
      notes:
        "Mapped to 'partner_webhook' when delivery_target='partner_endpoint' and no channelRouting='none'.",
    },
    {
      evidencePath: "layerB.deliveries[].failureReason",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "failure_reason",
      migrationOrContractRef: "V0105",
      notes:
        "Taken directly from delivery_contexts.failure_reason (null on accepted delivery; never hardcoded).",
    },
    {
      evidencePath: "layerB.deliveries[].route",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_order_partner_notification_routes",
      columnOrKey:
        "order_id, tenant_id, partner_id, entry_slug, partner_user_ref, ride_ref, notification_policy_version, created_at",
      migrationOrContractRef: "V0104",
      notes:
        "Excludes drts_passenger_id and passenger_subject_ref; created_at maps to frozenAtUtc.",
    },
    {
      evidencePath: "layerB.deliveries[].wirePayload",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "wire_payload",
      migrationOrContractRef: "V0105",
      notes:
        "Normalized strictly to allowlisted keys with snake_case data keys without altering values.",
    },
    {
      evidencePath: "layerB.deliveries[].wirePayloadHash",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "wire_payload_hash",
      migrationOrContractRef: "V0105",
      notes:
        "Verified against computePartnerNotificationWireHash from evidence.ts.",
    },
    {
      evidencePath: "layerB.deliveries[].http.status",
      sourceKind: "capture_required",
      tableOrSource: "capture.deliveries[outboxId].http",
      columnOrKey: "status",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "Not stored on V0056/V0099/V0105; webhook_deliveries overwrites single row on retry.",
    },
    {
      evidencePath: "layerB.deliveries[].http.redirectFollowed",
      sourceKind: "capture_required",
      tableOrSource: "capture.deliveries[outboxId].http",
      columnOrKey: "redirectFollowed",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes: "Transport security check result is not persisted in PostgreSQL.",
    },
    {
      evidencePath: "layerB.deliveries[].http.dnsResolvedPrivateIp",
      sourceKind: "capture_required",
      tableOrSource: "capture.deliveries[outboxId].http",
      columnOrKey: "dnsResolvedPrivateIp",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes: "DNS resolution check result is not persisted in PostgreSQL.",
    },
    {
      evidencePath: "layerB.deliveries[].http.hmacVerified",
      sourceKind: "capture_required",
      tableOrSource: "capture.deliveries[outboxId].http",
      columnOrKey: "hmacVerified",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes: "Partner HMAC verification result is not persisted in PostgreSQL.",
    },
    {
      evidencePath: "layerB.deliveries[].http.ackBodyBytes",
      sourceKind: "capture_required",
      tableOrSource: "capture.deliveries[outboxId].http",
      columnOrKey: "ackBodyBytes",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes: "Raw ACK byte length is not persisted in PostgreSQL.",
    },
    {
      evidencePath: "layerB.deliveries[].http.secretVersion",
      sourceKind: "capture_required",
      tableOrSource: "capture.deliveries[outboxId].http",
      columnOrKey: "secretVersion",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "Actual signing secretVersion used on the wire must come from capture and match binding.",
    },
    {
      evidencePath: "layerB.deliveries[].ack",
      sourceKind: "capture_required",
      tableOrSource: "capture.deliveries[outboxId].ack",
      columnOrKey:
        "schema_version?, notification_id, delivery_id, partner_entry_slug, status, receipt_id",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "Raw partner_ack_v1 response is not persisted; receipt_id is cross-checked with delivery_contexts.receipt_id and receipts.provider_message_ref.",
    },
    {
      evidencePath: "layerB.deliveries[].outbox",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey:
        "outbox_id, status, attempt_count, next_attempt_at, delivered_at, payload->'partnerNotification'",
      migrationOrContractRef: "V0056",
      notes: "Excludes passenger_subject_ref and raw payload.",
    },
    {
      evidencePath: "layerB.deliveries[].deliveryContext",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey:
        "outbox_id, delivery_id, order_id, entry_slug, tenant_id, partner_id, binding_id, binding_version, webhook_id, endpoint_fingerprint, event_sequence, wire_payload_hash, expires_at, delivery_target, delivery_stage, retry_disposition, failure_reason, downstream_status, receipt_id, delivered_at, retry_policy_snapshot",
      migrationOrContractRef: "V0105",
      notes:
        "receipt_id here is the partner ACK receipt_id (NOT V0099 receipts.receipt_id UUID).",
    },
    {
      evidencePath: "layerB.deliveries[].pushDeliveryReceipt",
      sourceKind: "database",
      tableOrSource: "ops.phase1_push_delivery_receipts",
      columnOrKey:
        "outbox_id, fence_token, receipt_id, provider_name, provider_ack_state, provider_message_ref, device_delivery_state",
      migrationOrContractRef: "V0099",
      notes:
        "receipt_id maps to localReceiptRowId (local UUID); provider_message_ref must equal delivery_contexts.receipt_id.",
    },
    {
      evidencePath: "layerB.deliveries[].claim",
      sourceKind: "database",
      tableOrSource: "ops.phase1_push_delivery_claims",
      columnOrKey: "outbox_id, claim_state, fence_token",
      migrationOrContractRef: "V0099",
      notes:
        "One live claim row per outbox_id — NOT a per-attempt history table.",
    },
    {
      evidencePath: "layerB.deliveries[].serviceReadback.result",
      sourceKind: "database_derived",
      tableOrSource: "ops.consumer_notification_outbox + delivery_contexts",
      columnOrKey: "listPartnerNotificationDeliveries CASE expression",
      migrationOrContractRef: "multi-taxi.repository.ts:3146-3154",
      notes:
        "Derived using the exact SQL CASE logic (delivered / provider_not_configured / provider_error / null).",
    },
    {
      evidencePath: "layerB.deliveries[].attempts",
      sourceKind: "capture_conditional",
      tableOrSource: "capture.deliveries[outboxId].attempts",
      columnOrKey: "attempts[]",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "Required when outbox.attempt_count >= 2; claims has 1 row per outbox_id and cannot substitute for attempt history.",
    },
    {
      evidencePath: "layerB.deliveries[].timestamps.occurredAtUtc",
      sourceKind: "database",
      tableOrSource: "mobility.phase1_partner_notification_delivery_contexts",
      columnOrKey: "wire_payload.occurredAt",
      migrationOrContractRef: "V0105",
      notes: "Normalized via truncation to UTC ms.",
    },
    {
      evidencePath: "layerB.deliveries[].timestamps.queuedAtUtc",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "created_at",
      migrationOrContractRef: "V0056",
      notes: "Normalized via truncation to UTC ms.",
    },
    {
      evidencePath: "layerB.deliveries[].timestamps.firstAttemptAtUtc",
      sourceKind: "capture_required",
      tableOrSource: "capture.deliveries[outboxId].timestamps",
      columnOrKey: "firstAttemptAtUtc",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "Not durably preserved across retries (claims.claimed_at is overwritten on reclaim).",
    },
    {
      evidencePath: "layerB.deliveries[].timestamps.partnerAcceptedAtUtc",
      sourceKind: "capture_required",
      tableOrSource: "capture.deliveries[outboxId].timestamps",
      columnOrKey: "partnerAcceptedAtUtc",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "recordPushDeliveryOutcome does not write ops.phase1_push_delivery_receipts.acked_at.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].outboxId",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "outbox_id",
      migrationOrContractRef: "V0056",
      notes: "Must not overlap deliveries.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].orderId",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "order_id",
      migrationOrContractRef: "V0056",
      notes: "Must not overlap deliveries.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].channel",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "payload->'channelRouting'->>'resolvedChannel'",
      migrationOrContractRef: "V0056 / multi-taxi.repository.ts",
      notes: "Must equal 'none'.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].failureReason",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "payload->'channelRouting'->>'failureReason'",
      migrationOrContractRef: "V0056 / multi-taxi.repository.ts",
      notes: "Must equal 'no_notification_channel'.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].retryDisposition",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "payload->'channelRouting'->>'retryDisposition'",
      migrationOrContractRef: "V0056 / multi-taxi.repository.ts",
      notes: "Must equal 'none'.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].outboxStatus",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "status",
      migrationOrContractRef: "V0056",
      notes: "Must equal 'failed'.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].serviceResult",
      sourceKind: "database_derived",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "listPartnerNotificationDeliveries CASE expression",
      migrationOrContractRef: "multi-taxi.repository.ts:3146-3154",
      notes:
        "Derived as 'provider_not_configured' for no_notification_channel.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].countedAsSuccess",
      sourceKind: "database_derived",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "payload->'channelRouting'",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes: "Always false; never counted as B/C success.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].fallbackUsed",
      sourceKind: "capture_required",
      tableOrSource: "capture.expectedNonDeliveries[outboxId]",
      columnOrKey: "fallbackUsed",
      migrationOrContractRef: "SR-LIVE-PUSH-001",
      notes:
        "DB outbox rows alone cannot prove no first-party/Web Push fallback was used.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].receiptId",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "payload->'channelRouting'->>'receiptId'",
      migrationOrContractRef: "V0056",
      notes: "Must be null.",
    },
    {
      evidencePath: "layerB.expectedNonDeliveries[].deliveryStage",
      sourceKind: "database",
      tableOrSource: "ops.consumer_notification_outbox",
      columnOrKey: "payload->'channelRouting'->>'deliveryStage'",
      migrationOrContractRef: "V0056",
      notes: "Must be null.",
    },
  ]);

export interface LayerBQueryResult<TRow = Record<string, unknown>> {
  rows: readonly TRow[];
}

export interface LayerBReadbackQueryClient {
  query<TRow = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<LayerBQueryResult<TRow>>;
}

export interface PartnerChannelEntryRow {
  entry_slug: string;
  tenant_id: string;
  partner_id: string;
  status: string;
}

export interface PartnerNotificationBindingRow {
  entry_slug: string;
  binding_id: string;
  tenant_id: string;
  partner_id: string;
  webhook_id: string;
  version: number | string;
  state: string;
  purpose: string;
  event_types: unknown;
  schema_version: string;
  acknowledgement_policy: string;
  validated_endpoint_fingerprint: string | null;
  validated_at: string | Date | null;
  updated_at: string | Date;
}

export interface TenantWebhookEndpointSummaryRow {
  webhook_id: string;
  tenant_id: string;
  status: string;
  url: unknown;
  events: unknown;
  secret_version: unknown;
  owner_ref: unknown;
  retry_policy: unknown;
}

export interface OutboxPartnerNotificationMetadataRow {
  deliveryTarget?: unknown;
  deliveryStage?: unknown;
  downstreamStatus?: unknown;
  receiptId?: unknown;
  failureReason?: unknown;
  retryDisposition?: unknown;
  expiresAt?: unknown;
}

export interface OutboxChannelRoutingMetadataRow {
  resolvedChannel?: unknown;
  deliveryTarget?: unknown;
  deliveryStage?: unknown;
  retryDisposition?: unknown;
  failureReason?: unknown;
  receiptId?: unknown;
  downstreamStatus?: unknown;
  expiresAt?: unknown;
}

export interface ConsumerNotificationOutboxRow {
  outbox_id: string;
  order_id: string;
  event_type: string;
  assignment_version: number | string | null;
  partner_notification: OutboxPartnerNotificationMetadataRow | null;
  channel_routing: OutboxChannelRoutingMetadataRow | null;
  status: string;
  attempt_count: number | string;
  next_attempt_at: string | Date;
  created_at: string | Date;
  delivered_at: string | Date | null;
}

export interface PartnerNotificationDeliveryContextRow {
  outbox_id: string;
  delivery_id: string;
  order_id: string;
  entry_slug: string;
  tenant_id: string;
  partner_id: string;
  binding_id: string;
  binding_version: number | string;
  webhook_id: string;
  endpoint_fingerprint: string;
  wire_payload: unknown;
  wire_payload_hash: string;
  event_sequence: number | bigint | string;
  expires_at: string | Date;
  retry_policy_snapshot: unknown;
  delivery_target: string;
  delivery_stage: string | null;
  retry_disposition: string | null;
  failure_reason: string | null;
  receipt_id: string | null;
  downstream_status: string;
  created_at: string | Date;
  delivered_at: string | Date | null;
}

export interface OrderPartnerNotificationRouteRow {
  order_id: string;
  tenant_id: string;
  partner_id: string;
  entry_slug: string;
  partner_user_ref: string;
  notification_policy_version: string;
  ride_ref: string;
  created_at: string | Date;
}

export interface PushDeliveryClaimRow {
  outbox_id: string;
  claim_state: string;
  fence_token: number | string;
  lease_expires_at: string | Date;
  claimed_at: string | Date | null;
}

export interface PushDeliveryReceiptRow {
  receipt_id: string;
  outbox_id: string;
  dedupe_key: string;
  fence_token: number | string;
  provider_name: string | null;
  provider_ack_state: string;
  provider_message_ref: string | null;
  device_delivery_state: string;
  acked_at: string | Date | null;
  created_at: string | Date;
}

export interface LayerBPersistentRows {
  entry: PartnerChannelEntryRow | null;
  binding: PartnerNotificationBindingRow | null;
  webhookEndpoint: TenantWebhookEndpointSummaryRow | null;
  outboxRows: readonly ConsumerNotificationOutboxRow[];
  deliveryContextRows: readonly PartnerNotificationDeliveryContextRow[];
  routeRows: readonly OrderPartnerNotificationRouteRow[];
  claimRows: readonly PushDeliveryClaimRow[];
  receiptRows: readonly PushDeliveryReceiptRow[];
}

export interface ReadLayerBPersistentRowsInput {
  entrySlug: string;
  deliveryOutboxIds: readonly string[];
  expectedNonDeliveryOutboxIds?: readonly string[];
}

export interface LayerBBindingCapture {
  contractTestEvent?: string;
  contractTestPassed?: boolean;
  contractTestBindingVersion?: number;
  activationTransition?: LayerBBindingActivationTransition;
  attemptTimeoutMs?: number;
  maxAckBodyBytes?: number;
}

export interface LayerBHttpCapture {
  status?: number;
  redirectFollowed?: boolean;
  dnsResolvedPrivateIp?: boolean;
  hmacVerified?: boolean;
  ackBodyBytes?: number;
  secretVersion?: number;
}

export interface LayerBDeliveryTimestampsCapture {
  firstAttemptAtUtc?: string | Date;
  partnerAcceptedAtUtc?: string | Date;
}

export interface LayerBDeliveryCapture {
  http?: LayerBHttpCapture;
  ack?: Partial<LayerBPartnerAckV1>;
  timestamps?: LayerBDeliveryTimestampsCapture;
  attempts?: readonly LayerBDeliveryAttemptRecord[];
}

export interface LayerBExpectedNonDeliveryCapture {
  fallbackUsed?: boolean;
}

export interface LayerBReadbackCaptures {
  binding?: LayerBBindingCapture;
  deliveries?: Readonly<Record<string, LayerBDeliveryCapture>>;
  expectedNonDeliveries?: Readonly<
    Record<string, LayerBExpectedNonDeliveryCapture>
  >;
}

export type LayerBEvidenceSource = "live_authorized" | "synthetic_offline";

export interface AssembleLayerBEvidenceInput {
  rows: LayerBPersistentRows;
  deliveryOutboxIds: readonly string[];
  expectedNonDeliveryOutboxIds?: readonly string[];
  captures: LayerBReadbackCaptures;
  authorization?: LayerBAuthorization;
  evidenceSource: LayerBEvidenceSource;
  isSynthetic: boolean;
  baseSha: string;
  candidateSha: string;
  deployedSha: string;
  generatedAtUtc: string | Date;
}

export interface LayerBReadbackMissingItem {
  path: string;
  source: "database" | "capture" | "caller";
  reason: string;
}

export interface LayerBReadbackIssue {
  code: string;
  path: string;
  message: string;
}

export type AssembleLayerBEvidenceResult =
  | {
      ok: true;
      layerB: LayerBEvidence;
      bundle: LivePushAcceptanceBundle;
      missing: [];
      issues: [];
    }
  | {
      ok: false;
      layerB: null;
      bundle: null;
      missing: LayerBReadbackMissingItem[];
      issues: LayerBReadbackIssue[];
    };

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const POSITIVE_INT_STRING_RE = /^[1-9]\d*$/;
const TIMESTAMPTZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2})(?::?(\d{2}))?)$/;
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
const ALLOWED_WIRE_DATA_KEY_MAP: Readonly<Record<string, string>> = {
  schemaVersion: "schema_version",
  schema_version: "schema_version",
  notificationId: "notification_id",
  notification_id: "notification_id",
  partnerEntrySlug: "partner_entry_slug",
  partner_entry_slug: "partner_entry_slug",
  recipient: "recipient",
  rideRef: "ride_ref",
  ride_ref: "ride_ref",
  eventSequence: "event_sequence",
  event_sequence: "event_sequence",
  assignmentVersion: "assignment_version",
  assignment_version: "assignment_version",
  expiresAt: "expires_at",
  expires_at: "expires_at",
  message: "message",
  navigation: "navigation",
  eta: "eta",
};

const VALID_ATTEMPT_OUTCOMES = new Set([
  "timeout",
  "transient_error",
  "unknown_db_failure",
  "partner_accepted",
]);
const VALID_ATTEMPT_RETRY_DISPOSITIONS = new Set(["automatic", "none"]);
const VALID_ATTEMPT_ACK_STATUSES = new Set(["accepted", "duplicate"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFieldPresent(obj: Record<string, unknown>, key: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRetryPolicyRecord(
  value: unknown,
): value is WebhookRetryPolicyRecord {
  return (
    isPlainObject(value) &&
    isPositiveSafeInteger(value.maxAttempts) &&
    isFiniteNumber(value.initialBackoffSeconds) &&
    value.initialBackoffSeconds > 0 &&
    isFiniteNumber(value.backoffMultiplier) &&
    value.backoffMultiplier >= 1 &&
    isFiniteNumber(value.maxBackoffSeconds) &&
    value.maxBackoffSeconds > 0 &&
    Array.isArray(value.retryableStatusCodes) &&
    value.retryableStatusCodes.every(
      (code) =>
        isPositiveSafeInteger(code) &&
        (code === 408 || code === 429 || (code >= 500 && code <= 599)),
    )
  );
}

function parseIntegerField(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) return null;
    const parsed = BigInt(trimmed);
    if (parsed < 0n || parsed > MAX_SAFE_BIGINT) return null;
    return Number(parsed);
  }
  if (typeof value === "bigint") {
    if (value < 0n || value > MAX_SAFE_BIGINT) return null;
    return Number(value);
  }
  return null;
}

/**
 * Converts a PostgreSQL `bigint` column (`number | bigint | string`) into a
 * strictly positive JavaScript safe integer (`1..Number.MAX_SAFE_INTEGER`).
 * Returns `null` for `0`, negatives, floats, unsafe integers, or malformed input.
 */
export function parsePgBigIntToSafePositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === "bigint") {
    return value >= 1n && value <= MAX_SAFE_BIGINT ? Number(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!POSITIVE_INT_STRING_RE.test(trimmed)) return null;
    const parsed = BigInt(trimmed);
    if (parsed < 1n || parsed > MAX_SAFE_BIGINT) return null;
    return Number(parsed);
  }
  return null;
}

/**
 * Normalizes a PostgreSQL `timestamptz` string (with explicit timezone offset
 * and optional fractional seconds up to nanoseconds) or `Date` into canonical
 * UTC ISO format `YYYY-MM-DDTHH:mm:ss.sssZ`.
 *
 * Fixed precision rule: **truncate (floor) sub-millisecond digits to 3 digits;
 * never round up**. This keeps millisecond timestamps consistent with JS
 * `Date.parse`, `new Date().toISOString()`, and `evidence.ts` retry-schedule
 * arithmetic (`Math.trunc(failed + delayMs)`), avoiding 1ms drift.
 */
export function normalizeTimestamptzToUtcIso(value: unknown): string | null {
  if (value instanceof Date) {
    const timeMs = value.getTime();
    return Number.isFinite(timeMs) ? new Date(timeMs).toISOString() : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = TIMESTAMPTZ_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const tz = match[8];
  const tzSign = match[9];
  const tzHourStr = match[10];
  const tzMinuteStr = match[11];

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  // Truncate (never round) sub-millisecond fractional digits to 3 digits.
  const ms = Number(fraction.slice(0, 3).padEnd(3, "0"));

  const localUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(localUtcMs);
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

  if (tz === "Z") {
    return check.toISOString();
  }

  const offsetHours = Number(tzHourStr);
  const offsetMinutes = Number(tzMinuteStr ?? "0");
  if (offsetHours > 23 || offsetMinutes > 59) {
    return null;
  }
  const offsetTotalMs = (offsetHours * 60 + offsetMinutes) * 60_000;
  const signedOffsetMs = tzSign === "+" ? offsetTotalMs : -offsetTotalMs;
  const epochMs = localUtcMs - signedOffsetMs;
  if (!Number.isFinite(epochMs)) return null;
  return new Date(epochMs).toISOString();
}

export type NormalizeWirePayloadResult =
  | { ok: true; payload: LayerBDeliveryRecord["wirePayload"] }
  | { ok: false; code: string; message: string };

/**
 * Normalizes a persisted `delivery_contexts.wire_payload` (camelCase as written
 * by `PartnerNotificationTransport.send` or already snake_case) into the
 * allowlisted `LayerBDeliveryRecord["wirePayload"]` shape without altering any
 * scalar string or numeric values (so wire hash stays byte-for-byte identical).
 */
export function normalizeWirePayloadForEvidence(
  raw: unknown,
): NormalizeWirePayloadResult {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      code: "wire_payload_invalid",
      message: "delivery_contexts.wire_payload must be a plain object",
    };
  }
  if (!isNonEmptyString(raw.event)) {
    return {
      ok: false,
      code: "wire_payload_invalid",
      message: "wire_payload.event must be a non-empty string",
    };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_WIRE_ENVELOPE_KEYS.has(key)) {
      return {
        ok: false,
        code: "wire_payload_field_not_allowlisted",
        message: `wire_payload envelope contains non-allowlisted key "${key}"`,
      };
    }
  }

  if (
    raw.deliveryId !== undefined &&
    raw.delivery_id !== undefined &&
    raw.deliveryId !== raw.delivery_id
  ) {
    return {
      ok: false,
      code: "wire_payload_conflicting_keys",
      message: "wire_payload contains conflicting deliveryId and delivery_id",
    };
  }
  if (
    raw.occurredAt !== undefined &&
    raw.occurred_at !== undefined &&
    raw.occurredAt !== raw.occurred_at
  ) {
    return {
      ok: false,
      code: "wire_payload_conflicting_keys",
      message: "wire_payload contains conflicting occurredAt and occurred_at",
    };
  }
  if (
    raw.tenantId !== undefined &&
    raw.tenant_id !== undefined &&
    raw.tenantId !== raw.tenant_id
  ) {
    return {
      ok: false,
      code: "wire_payload_conflicting_keys",
      message: "wire_payload contains conflicting tenantId and tenant_id",
    };
  }

  if (!isPlainObject(raw.data)) {
    return {
      ok: false,
      code: "wire_payload_invalid",
      message: "wire_payload.data must be a plain object",
    };
  }

  const normalizedData: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw.data)) {
    const mapped = ALLOWED_WIRE_DATA_KEY_MAP[key];
    if (!mapped) {
      return {
        ok: false,
        code: "wire_payload_field_not_allowlisted",
        message: `wire_payload.data contains non-allowlisted key "${key}"`,
      };
    }
    if (Object.prototype.hasOwnProperty.call(normalizedData, mapped)) {
      return {
        ok: false,
        code: "wire_payload_conflicting_keys",
        message: `wire_payload.data contains duplicate camel/snake key for "${mapped}"`,
      };
    }
    if (mapped === "recipient") {
      if (!isPlainObject(value)) {
        return {
          ok: false,
          code: "wire_payload_invalid",
          message: "wire_payload.data.recipient must be an object",
        };
      }
      const rKeys = Object.keys(value);
      if (
        rKeys.length !== 1 ||
        (rKeys[0] !== "partnerUserRef" && rKeys[0] !== "partner_user_ref")
      ) {
        return {
          ok: false,
          code: "wire_payload_field_not_allowlisted",
          message:
            "wire_payload.data.recipient must contain only partner_user_ref",
        };
      }
      const refVal =
        rKeys[0] === "partnerUserRef"
          ? value.partnerUserRef
          : value.partner_user_ref;
      normalizedData.recipient = { partner_user_ref: refVal };
    } else if (mapped === "navigation") {
      if (!isPlainObject(value)) {
        return {
          ok: false,
          code: "wire_payload_invalid",
          message: "wire_payload.data.navigation must be an object",
        };
      }
      const navKeys = Object.keys(value);
      if (
        navKeys.some(
          (k) => k !== "type" && k !== "rideRef" && k !== "ride_ref",
        ) ||
        (value.rideRef !== undefined &&
          value.ride_ref !== undefined &&
          value.rideRef !== value.ride_ref)
      ) {
        return {
          ok: false,
          code: "wire_payload_field_not_allowlisted",
          message:
            "wire_payload.data.navigation must contain only type and ride_ref",
        };
      }
      normalizedData.navigation = {
        type: value.type,
        ride_ref: value.rideRef ?? value.ride_ref,
      };
    } else if (mapped === "eta") {
      if (!isPlainObject(value)) {
        return {
          ok: false,
          code: "wire_payload_invalid",
          message: "wire_payload.data.eta must be an object",
        };
      }
      const etaKeys = Object.keys(value);
      if (
        etaKeys.some((k) => k !== "minutes" && k !== "asOf" && k !== "as_of") ||
        (value.asOf !== undefined &&
          value.as_of !== undefined &&
          value.asOf !== value.as_of)
      ) {
        return {
          ok: false,
          code: "wire_payload_field_not_allowlisted",
          message: "wire_payload.data.eta must contain only minutes and as_of",
        };
      }
      normalizedData.eta = {
        minutes: value.minutes,
        as_of: value.asOf ?? value.as_of,
      };
    } else {
      normalizedData[mapped] = value;
    }
  }

  if (!isPlainObject(normalizedData.recipient)) {
    return {
      ok: false,
      code: "wire_payload_invalid",
      message: "wire_payload.data.recipient is required",
    };
  }
  if (!isPlainObject(normalizedData.navigation)) {
    return {
      ok: false,
      code: "wire_payload_invalid",
      message: "wire_payload.data.navigation is required",
    };
  }

  const envelope: LayerBDeliveryRecord["wirePayload"] = {
    event: raw.event,
    data: normalizedData as LayerBDeliveryRecord["wirePayload"]["data"],
  };
  const deliveryId = raw.deliveryId ?? raw.delivery_id;
  if (deliveryId !== undefined) {
    envelope.deliveryId = deliveryId as string;
  }
  const occurredAt = raw.occurredAt ?? raw.occurred_at;
  if (occurredAt !== undefined) {
    envelope.occurredAt = occurredAt as string;
  }
  const tenantId = raw.tenantId ?? raw.tenant_id;
  if (tenantId !== undefined) {
    envelope.tenantId = tenantId as string;
  }

  return { ok: true, payload: envelope };
}

function validateOutboxIdLists(
  entrySlug: string,
  deliveryOutboxIds: readonly string[],
  expectedNonDeliveryOutboxIds: readonly string[],
): void {
  if (!isNonEmptyString(entrySlug)) {
    throw new Error("entrySlug must be a non-empty string");
  }
  const seenDelivery = new Set<string>();
  for (const id of deliveryOutboxIds) {
    if (!isNonEmptyString(id)) {
      throw new Error("deliveryOutboxIds must contain only non-empty strings");
    }
    if (seenDelivery.has(id)) {
      throw new Error(`Duplicate outbox_id in deliveryOutboxIds: ${id}`);
    }
    seenDelivery.add(id);
  }
  const seenNonDelivery = new Set<string>();
  for (const id of expectedNonDeliveryOutboxIds) {
    if (!isNonEmptyString(id)) {
      throw new Error(
        "expectedNonDeliveryOutboxIds must contain only non-empty strings",
      );
    }
    if (seenNonDelivery.has(id)) {
      throw new Error(
        `Duplicate outbox_id in expectedNonDeliveryOutboxIds: ${id}`,
      );
    }
    if (seenDelivery.has(id)) {
      throw new Error(
        `outbox_id cannot appear in both deliveryOutboxIds and expectedNonDeliveryOutboxIds: ${id}`,
      );
    }
    seenNonDelivery.add(id);
  }
}

/**
 * Part A: Reads all Layer B persistent rows inside a single
 * `REPEATABLE READ READ ONLY` transaction using explicit column lists.
 * Caller owns the query client lifecycle (this function never calls `release()`).
 */
export async function readLayerBPersistentRows(
  client: LayerBReadbackQueryClient,
  input: ReadLayerBPersistentRowsInput,
): Promise<LayerBPersistentRows> {
  const expectedNonDeliveryOutboxIds = input.expectedNonDeliveryOutboxIds ?? [];
  validateOutboxIdLists(
    input.entrySlug,
    input.deliveryOutboxIds,
    expectedNonDeliveryOutboxIds,
  );

  const allOutboxIds = [
    ...input.deliveryOutboxIds,
    ...expectedNonDeliveryOutboxIds,
  ];

  await client.query(LAYER_B_READBACK_TRANSACTION_SQL.begin);
  try {
    const entryRes = await client.query<PartnerChannelEntryRow>(
      LAYER_B_READBACK_QUERIES.partnerChannelEntry,
      [input.entrySlug],
    );
    const bindingRes = await client.query<PartnerNotificationBindingRow>(
      LAYER_B_READBACK_QUERIES.partnerNotificationBinding,
      [input.entrySlug],
    );

    const entry = entryRes.rows[0] ?? null;
    const binding = bindingRes.rows[0] ?? null;

    let webhookEndpoint: TenantWebhookEndpointSummaryRow | null = null;
    if (binding && isNonEmptyString(binding.webhook_id)) {
      const endpointRes = await client.query<TenantWebhookEndpointSummaryRow>(
        LAYER_B_READBACK_QUERIES.tenantWebhookEndpoint,
        [binding.webhook_id],
      );
      webhookEndpoint = endpointRes.rows[0] ?? null;
    }

    let outboxRows: readonly ConsumerNotificationOutboxRow[] = [];
    let deliveryContextRows: readonly PartnerNotificationDeliveryContextRow[] =
      [];
    let routeRows: readonly OrderPartnerNotificationRouteRow[] = [];
    let claimRows: readonly PushDeliveryClaimRow[] = [];
    let receiptRows: readonly PushDeliveryReceiptRow[] = [];

    if (allOutboxIds.length > 0) {
      const outboxRes = await client.query<ConsumerNotificationOutboxRow>(
        LAYER_B_READBACK_QUERIES.consumerNotificationOutbox,
        [allOutboxIds],
      );
      const contextRes =
        await client.query<PartnerNotificationDeliveryContextRow>(
          LAYER_B_READBACK_QUERIES.partnerNotificationDeliveryContexts,
          [allOutboxIds],
        );
      outboxRows = outboxRes.rows;
      deliveryContextRows = contextRes.rows;

      const orderIdSet = new Set<string>();
      for (const row of outboxRows) {
        if (isNonEmptyString(row.order_id)) orderIdSet.add(row.order_id);
      }
      for (const row of deliveryContextRows) {
        if (isNonEmptyString(row.order_id)) orderIdSet.add(row.order_id);
      }
      if (orderIdSet.size > 0) {
        const routeRes = await client.query<OrderPartnerNotificationRouteRow>(
          LAYER_B_READBACK_QUERIES.orderPartnerNotificationRoutes,
          [Array.from(orderIdSet)],
        );
        routeRows = routeRes.rows;
      }

      const claimRes = await client.query<PushDeliveryClaimRow>(
        LAYER_B_READBACK_QUERIES.pushDeliveryClaims,
        [allOutboxIds],
      );
      const receiptRes = await client.query<PushDeliveryReceiptRow>(
        LAYER_B_READBACK_QUERIES.pushDeliveryReceipts,
        [allOutboxIds],
      );
      claimRows = claimRes.rows;
      receiptRows = receiptRes.rows;
    }

    await client.query(LAYER_B_READBACK_TRANSACTION_SQL.commit);
    return {
      entry,
      binding,
      webhookEndpoint,
      outboxRows,
      deliveryContextRows,
      routeRows,
      claimRows,
      receiptRows,
    };
  } catch (error) {
    try {
      await client.query(LAYER_B_READBACK_TRANSACTION_SQL.rollback);
    } catch {
      // Preserve the original read error if rollback itself fails.
    }
    throw error;
  }
}

/**
 * Matches the derived `result` SQL `CASE` in
 * `apps/api/src/modules/multi-taxi/multi-taxi.repository.ts:3146-3154`.
 */
function deriveServiceReadbackResult(
  outbox: ConsumerNotificationOutboxRow,
  ctx: PartnerNotificationDeliveryContextRow | null,
): string | null {
  if (outbox.status === "delivered") return "delivered";
  const failureReason = isPlainObject(outbox.channel_routing)
    ? outbox.channel_routing.failureReason
    : (ctx?.failure_reason ??
      (isPlainObject(outbox.partner_notification)
        ? outbox.partner_notification.failureReason
        : null));
  if (
    failureReason === "endpoint_disabled" ||
    failureReason === "configuration_blocked" ||
    failureReason === "no_notification_channel"
  ) {
    return "provider_not_configured";
  }
  if (outbox.status === "failed") return "provider_error";
  return null;
}

function pickRetryPolicySnapshot(
  raw: unknown,
): WebhookRetryPolicyRecord | null {
  if (!isRetryPolicyRecord(raw)) return null;
  return {
    maxAttempts: raw.maxAttempts,
    initialBackoffSeconds: raw.initialBackoffSeconds,
    backoffMultiplier: raw.backoffMultiplier,
    maxBackoffSeconds: raw.maxBackoffSeconds,
    retryableStatusCodes: [...raw.retryableStatusCodes],
  };
}

function pickAuthorization(raw: LayerBAuthorization): LayerBAuthorization {
  return {
    authorized: raw.authorized,
    approvalRef: raw.approvalRef,
    partnerCode: raw.partnerCode,
    endpointCode: raw.endpointCode,
    entrySlug: raw.entrySlug,
    endpointUrl: raw.endpointUrl,
    isControlledReceiver: raw.isControlledReceiver,
    operatorOwnedEndpoint: raw.operatorOwnedEndpoint,
  };
}

function pickActivationTransition(
  raw: LayerBBindingActivationTransition,
): LayerBBindingActivationTransition {
  return {
    bindingId: raw.bindingId,
    fromVersion: raw.fromVersion,
    toVersion: raw.toVersion,
    fromState: raw.fromState,
    toState: raw.toState,
    validatedEndpointFingerprint: raw.validatedEndpointFingerprint,
    activatedAtUtc: raw.activatedAtUtc,
  };
}

function pickAttemptRecord(
  raw: LayerBDeliveryAttemptRecord,
  normalizedAttemptedAtUtc: string,
  normalizedOptionalTs: Partial<
    Record<
      | "acknowledgedAtUtc"
      | "failedAtUtc"
      | "nextAttemptAtUtc"
      | "claimedAtUtc"
      | "leaseExpiresAtUtc",
      string | null
    >
  >,
): LayerBDeliveryAttemptRecord {
  const picked: LayerBDeliveryAttemptRecord = {
    attemptNumber: raw.attemptNumber,
    fenceToken: raw.fenceToken,
    attemptedAtUtc: normalizedAttemptedAtUtc,
    wirePayloadBytes: raw.wirePayloadBytes,
    wirePayloadHash: raw.wirePayloadHash,
    outcome: raw.outcome,
    retryDisposition: raw.retryDisposition,
    failureReason: raw.failureReason,
    httpStatus: raw.httpStatus,
    ackStatus: raw.ackStatus,
    receiptId: raw.receiptId,
  };
  if (raw.reason !== undefined) picked.reason = raw.reason;
  if (raw.secretVersion !== undefined) picked.secretVersion = raw.secretVersion;
  if (normalizedOptionalTs.acknowledgedAtUtc !== undefined) {
    picked.acknowledgedAtUtc = normalizedOptionalTs.acknowledgedAtUtc;
  }
  if (normalizedOptionalTs.failedAtUtc !== undefined) {
    picked.failedAtUtc = normalizedOptionalTs.failedAtUtc;
  }
  if (normalizedOptionalTs.nextAttemptAtUtc !== undefined) {
    picked.nextAttemptAtUtc = normalizedOptionalTs.nextAttemptAtUtc;
  }
  if (normalizedOptionalTs.claimedAtUtc !== undefined) {
    picked.claimedAtUtc = normalizedOptionalTs.claimedAtUtc;
  }
  if (normalizedOptionalTs.leaseExpiresAtUtc !== undefined) {
    picked.leaseExpiresAtUtc = normalizedOptionalTs.leaseExpiresAtUtc;
  }
  return picked;
}

/**
 * Part B: Pure assembly function. Converts persistent rows + caller-supplied
 * captures + explicit provenance/SHA/authorization into either a complete
 * `LayerBEvidence` / `LivePushAcceptanceBundle` or itemized `missing`/`issues`.
 */
export function assembleLayerBEvidence(
  input: AssembleLayerBEvidenceInput,
): AssembleLayerBEvidenceResult {
  const missing: LayerBReadbackMissingItem[] = [];
  const issues: LayerBReadbackIssue[] = [];
  const expectedNonDeliveryOutboxIds = input.expectedNonDeliveryOutboxIds ?? [];

  // 1. Validate caller provenance, SHAs, generation timestamp, authorization.
  const rawInput = input as unknown as Record<string, unknown>;
  const hasValidEvidenceSource =
    rawInput.evidenceSource === "live_authorized" ||
    rawInput.evidenceSource === "synthetic_offline";
  if (
    rawInput.evidenceSource === undefined ||
    rawInput.evidenceSource === null
  ) {
    missing.push({
      path: "evidenceSource",
      source: "caller",
      reason: "Caller must explicitly specify evidenceSource",
    });
  } else if (!hasValidEvidenceSource) {
    issues.push({
      code: "invalid_provenance_combination",
      path: "evidenceSource",
      message:
        'evidenceSource must explicitly be "live_authorized" or "synthetic_offline"',
    });
  }

  if (rawInput.isSynthetic === undefined || rawInput.isSynthetic === null) {
    missing.push({
      path: "isSynthetic",
      source: "caller",
      reason: "Caller must explicitly specify isSynthetic boolean",
    });
  } else if (typeof rawInput.isSynthetic !== "boolean") {
    issues.push({
      code: "invalid_provenance_combination",
      path: "isSynthetic",
      message: "isSynthetic must be a strict boolean",
    });
  } else if (hasValidEvidenceSource) {
    const expectedSynthetic = rawInput.evidenceSource === "synthetic_offline";
    if (rawInput.isSynthetic !== expectedSynthetic) {
      issues.push({
        code: "invalid_provenance_combination",
        path: "isSynthetic",
        message: `evidenceSource="${String(rawInput.evidenceSource)}" requires isSynthetic=${String(expectedSynthetic)}`,
      });
    }
  }

  for (const shaField of ["baseSha", "candidateSha", "deployedSha"] as const) {
    if (!isNonEmptyString(input[shaField])) {
      missing.push({
        path: shaField,
        source: "caller",
        reason: `Caller must supply non-empty ${shaField}`,
      });
    }
  }

  const generatedAtIso =
    input.generatedAtUtc === undefined || input.generatedAtUtc === null
      ? null
      : normalizeTimestamptzToUtcIso(input.generatedAtUtc);
  if (input.generatedAtUtc === undefined || input.generatedAtUtc === null) {
    missing.push({
      path: "generatedAtUtc",
      source: "caller",
      reason: "Caller must supply generatedAtUtc",
    });
  } else if (generatedAtIso === null) {
    issues.push({
      code: "invalid_timestamp",
      path: "generatedAtUtc",
      message:
        "generatedAtUtc must be a valid timezone-aware timestamp or Date",
    });
  }

  if (!input.authorization) {
    missing.push({
      path: "layerB.authorization",
      source: "caller",
      reason: "Caller must supply written Layer B authorization metadata",
    });
  } else {
    const authRec = input.authorization as unknown as Record<string, unknown>;
    for (const boolKey of [
      "authorized",
      "isControlledReceiver",
      "operatorOwnedEndpoint",
    ] as const) {
      if (typeof authRec[boolKey] !== "boolean") {
        missing.push({
          path: `layerB.authorization.${boolKey}`,
          source: "caller",
          reason: `Caller must supply boolean authorization.${boolKey}`,
        });
      }
    }
    for (const strKey of [
      "approvalRef",
      "partnerCode",
      "endpointCode",
      "entrySlug",
      "endpointUrl",
    ] as const) {
      if (!isNonEmptyString(authRec[strKey])) {
        missing.push({
          path: `layerB.authorization.${strKey}`,
          source: "caller",
          reason: `Caller must supply non-empty authorization.${strKey}`,
        });
      }
    }
  }

  // 2. Validate outbox ID lists without throwing inside pure assembler.
  const seenDeliveryOutbox = new Set<string>();
  for (const id of input.deliveryOutboxIds) {
    if (!isNonEmptyString(id)) {
      issues.push({
        code: "invalid_outbox_id",
        path: "deliveryOutboxIds",
        message: "deliveryOutboxIds must contain only non-empty strings",
      });
      continue;
    }
    if (seenDeliveryOutbox.has(id)) {
      issues.push({
        code: "duplicate_outbox_id",
        path: `deliveryOutboxIds[${id}]`,
        message: `Duplicate outbox_id "${id}" in deliveryOutboxIds`,
      });
    }
    seenDeliveryOutbox.add(id);
  }

  const seenNonDeliveryOutbox = new Set<string>();
  for (const id of expectedNonDeliveryOutboxIds) {
    if (!isNonEmptyString(id)) {
      issues.push({
        code: "invalid_outbox_id",
        path: "expectedNonDeliveryOutboxIds",
        message:
          "expectedNonDeliveryOutboxIds must contain only non-empty strings",
      });
      continue;
    }
    if (seenNonDeliveryOutbox.has(id)) {
      issues.push({
        code: "duplicate_outbox_id",
        path: `expectedNonDeliveryOutboxIds[${id}]`,
        message: `Duplicate outbox_id "${id}" in expectedNonDeliveryOutboxIds`,
      });
    }
    if (seenDeliveryOutbox.has(id)) {
      issues.push({
        code: "expected_non_delivery_overlaps_delivery",
        path: `expectedNonDeliveryOutboxIds[${id}]`,
        message: `outbox_id "${id}" overlaps deliveryOutboxIds`,
      });
    }
    seenNonDeliveryOutbox.add(id);
  }

  // 3. Assemble bindingSnapshot from entry + binding + webhook + binding captures.
  const { entry, binding, webhookEndpoint } = input.rows;
  if (!entry) {
    missing.push({
      path: "layerB.bindingSnapshot.entry",
      source: "database",
      reason: "Missing admin.phase1_partner_channel_entries row",
    });
  }
  if (!binding) {
    missing.push({
      path: "layerB.bindingSnapshot",
      source: "database",
      reason: "Missing admin.phase1_partner_notification_bindings row",
    });
  }
  if (!webhookEndpoint) {
    missing.push({
      path: "layerB.bindingSnapshot.webhookEndpoint",
      source: "database",
      reason: "Missing admin.phase1_tenant_webhook_endpoints row",
    });
  }

  const bindingCapture = input.captures?.binding;
  if (!bindingCapture || !isNonEmptyString(bindingCapture.contractTestEvent)) {
    missing.push({
      path: "layerB.bindingSnapshot.contractTestEvent",
      source: "capture",
      reason:
        "Contract test event is not persisted in V0104; attach capture record",
    });
  }
  if (
    !bindingCapture ||
    typeof bindingCapture.contractTestPassed !== "boolean"
  ) {
    missing.push({
      path: "layerB.bindingSnapshot.contractTestPassed",
      source: "capture",
      reason:
        "Contract test pass/fail result is not persisted in V0104; attach capture record",
    });
  }
  if (
    !bindingCapture ||
    !isPositiveSafeInteger(bindingCapture.contractTestBindingVersion)
  ) {
    missing.push({
      path: "layerB.bindingSnapshot.contractTestBindingVersion",
      source: "capture",
      reason:
        "Contract test binding version is not persisted in V0104; attach capture record",
    });
  }

  const bindingVersion = binding ? parseIntegerField(binding.version) : null;
  if (binding && (bindingVersion === null || bindingVersion < 1)) {
    issues.push({
      code: "binding_version_invalid",
      path: "layerB.bindingSnapshot.version",
      message: "binding.version must be a positive safe integer",
    });
  }

  const needsActivationTransition =
    bindingVersion !== null &&
    bindingCapture?.contractTestBindingVersion === bindingVersion - 1;
  let normalizedActivationTransition:
    | LayerBBindingActivationTransition
    | undefined;
  if (
    needsActivationTransition &&
    bindingCapture?.activationTransition === undefined
  ) {
    missing.push({
      path: "layerB.bindingSnapshot.activationTransition",
      source: "capture",
      reason:
        "No binding version history table exists; activationTransition capture is required when contractTestBindingVersion === binding.version - 1",
    });
  } else if (bindingCapture?.activationTransition !== undefined) {
    const rawTr = bindingCapture.activationTransition;
    const trRec = rawTr as unknown as Record<string, unknown>;
    let transitionComplete = true;
    for (const strKey of [
      "bindingId",
      "fromState",
      "toState",
      "validatedEndpointFingerprint",
    ] as const) {
      if (!isNonEmptyString(trRec[strKey])) {
        transitionComplete = false;
        missing.push({
          path: `layerB.bindingSnapshot.activationTransition.${strKey}`,
          source: "capture",
          reason: `activationTransition.${strKey} must be a non-empty string`,
        });
      }
    }
    for (const intKey of ["fromVersion", "toVersion"] as const) {
      if (!isPositiveSafeInteger(trRec[intKey])) {
        transitionComplete = false;
        missing.push({
          path: `layerB.bindingSnapshot.activationTransition.${intKey}`,
          source: "capture",
          reason: `activationTransition.${intKey} must be a positive safe integer`,
        });
      }
    }
    let activatedAtIso: string | null = null;
    if (trRec.activatedAtUtc === undefined || trRec.activatedAtUtc === null) {
      transitionComplete = false;
      missing.push({
        path: "layerB.bindingSnapshot.activationTransition.activatedAtUtc",
        source: "capture",
        reason: "activationTransition.activatedAtUtc must be provided",
      });
    } else {
      activatedAtIso = normalizeTimestamptzToUtcIso(rawTr.activatedAtUtc);
      if (activatedAtIso === null) {
        transitionComplete = false;
        issues.push({
          code: "invalid_timestamp",
          path: "layerB.bindingSnapshot.activationTransition.activatedAtUtc",
          message:
            "activationTransition.activatedAtUtc must be a valid UTC timestamp",
        });
      }
    }
    if (transitionComplete && activatedAtIso !== null) {
      normalizedActivationTransition = {
        ...pickActivationTransition(rawTr),
        activatedAtUtc: activatedAtIso,
      };
    }
  }

  let bindingSnapshot: LayerBBindingSnapshot | null = null;
  let bindingRetryPolicySnapshot: LayerBRetryPolicySnapshot | null = null;

  if (entry && binding && webhookEndpoint) {
    if (binding.webhook_id !== webhookEndpoint.webhook_id) {
      issues.push({
        code: "binding_webhook_id_mismatch",
        path: "layerB.bindingSnapshot.webhookId",
        message: "binding.webhook_id does not match webhookEndpoint.webhook_id",
      });
    }
    if (
      entry.entry_slug !== binding.entry_slug ||
      (input.authorization &&
        input.authorization.entrySlug !== entry.entry_slug)
    ) {
      issues.push({
        code: "authorization_entry_slug_mismatch",
        path: "layerB.bindingSnapshot.entrySlug",
        message:
          "entry_slug must match across entry, binding, and authorization",
      });
    }
    if (
      entry.tenant_id !== binding.tenant_id ||
      webhookEndpoint.tenant_id !== binding.tenant_id ||
      entry.partner_id !== binding.partner_id
    ) {
      issues.push({
        code: "binding_ownership_mismatch",
        path: "layerB.bindingSnapshot",
        message:
          "tenant_id and partner_id must match across entry, binding, and webhook endpoint",
      });
    }

    const endpointUrl = webhookEndpoint.url;
    if (!isNonEmptyString(endpointUrl)) {
      missing.push({
        path: "layerB.bindingSnapshot.endpointUrl",
        source: "database",
        reason:
          "Missing record->>'url' on admin.phase1_tenant_webhook_endpoints",
      });
    } else if (
      input.authorization &&
      input.authorization.endpointUrl !== endpointUrl
    ) {
      issues.push({
        code: "authorization_endpoint_url_mismatch",
        path: "layerB.authorization.endpointUrl",
        message:
          "authorization.endpointUrl does not match webhook endpoint URL",
      });
    }

    const endpointEventsRaw = webhookEndpoint.events;
    const endpointEvents =
      Array.isArray(endpointEventsRaw) &&
      endpointEventsRaw.every((ev) => typeof ev === "string")
        ? [...endpointEventsRaw]
        : null;
    if (!endpointEvents) {
      issues.push({
        code: "webhook_events_invalid",
        path: "layerB.bindingSnapshot.endpointEvents",
        message:
          "webhook record->'events' must be an array of event name strings",
      });
    }

    const bindingEventTypes =
      Array.isArray(binding.event_types) &&
      binding.event_types.every((ev) => typeof ev === "string")
        ? [...binding.event_types]
        : null;
    if (!bindingEventTypes) {
      issues.push({
        code: "binding_event_types_invalid",
        path: "layerB.bindingSnapshot.bindingEventTypes",
        message: "binding.event_types must be an array of event type strings",
      });
    }

    const secretVersion = parseIntegerField(webhookEndpoint.secret_version);
    if (secretVersion === null || secretVersion < 1) {
      issues.push({
        code: "webhook_secret_version_invalid",
        path: "layerB.bindingSnapshot.secretVersion",
        message:
          "webhook record->'secretVersion' must be a positive safe integer",
      });
    }

    const ownerRef =
      webhookEndpoint.owner_ref === null ||
      webhookEndpoint.owner_ref === undefined
        ? null
        : typeof webhookEndpoint.owner_ref === "string"
          ? webhookEndpoint.owner_ref
          : undefined;
    if (ownerRef === undefined) {
      issues.push({
        code: "webhook_owner_ref_invalid",
        path: "layerB.bindingSnapshot.ownerRef",
        message: "webhook record->>'ownerRef' must be a string or null",
      });
    }

    const basePolicy = pickRetryPolicySnapshot(webhookEndpoint.retry_policy);
    if (!basePolicy) {
      issues.push({
        code: "retry_policy_snapshot_invalid",
        path: "layerB.bindingSnapshot.retryPolicySnapshot",
        message:
          "webhook record->'retryPolicy' is missing or violates WebhookRetryPolicyRecord shape",
      });
    } else {
      bindingRetryPolicySnapshot = { ...basePolicy };
      if (bindingCapture?.attemptTimeoutMs !== undefined) {
        bindingRetryPolicySnapshot.attemptTimeoutMs =
          bindingCapture.attemptTimeoutMs;
      }
      if (bindingCapture?.maxAckBodyBytes !== undefined) {
        bindingRetryPolicySnapshot.maxAckBodyBytes =
          bindingCapture.maxAckBodyBytes;
      }
    }

    if (
      isNonEmptyString(endpointUrl) &&
      endpointEvents !== null &&
      secretVersion !== null &&
      secretVersion >= 1 &&
      ownerRef !== undefined
    ) {
      const currentEndpointFingerprint = computePartnerEndpointFingerprint({
        url: endpointUrl,
        events: endpointEvents,
        secretVersion,
        ownerRef,
      });

      if (!isNonEmptyString(binding.validated_endpoint_fingerprint)) {
        missing.push({
          path: "layerB.bindingSnapshot.validatedEndpointFingerprint",
          source: "database",
          reason:
            "binding.validated_endpoint_fingerprint is null; run binding contract test first",
        });
      } else if (
        binding.validated_endpoint_fingerprint !== currentEndpointFingerprint
      ) {
        issues.push({
          code: "binding_fingerprint_mismatch",
          path: "layerB.bindingSnapshot.validatedEndpointFingerprint",
          message:
            "binding.validated_endpoint_fingerprint does not match current webhook endpoint fingerprint",
        });
      }

      if (
        bindingVersion !== null &&
        bindingVersion >= 1 &&
        bindingEventTypes !== null &&
        bindingRetryPolicySnapshot !== null &&
        isNonEmptyString(binding.validated_endpoint_fingerprint) &&
        bindingCapture &&
        isNonEmptyString(bindingCapture.contractTestEvent) &&
        typeof bindingCapture.contractTestPassed === "boolean" &&
        isPositiveSafeInteger(bindingCapture.contractTestBindingVersion)
      ) {
        bindingSnapshot = {
          bindingId: binding.binding_id,
          entrySlug: binding.entry_slug,
          tenantId: binding.tenant_id,
          entryTenantId: entry.tenant_id,
          webhookTenantId: webhookEndpoint.tenant_id,
          partnerId: binding.partner_id,
          entryPartnerId: entry.partner_id,
          webhookId: binding.webhook_id,
          secretVersion,
          ownerRef,
          version: bindingVersion,
          state: binding.state,
          entryStatus: entry.status,
          webhookStatus: webhookEndpoint.status,
          validatedEndpointFingerprint: binding.validated_endpoint_fingerprint,
          currentEndpointFingerprint,
          contractTestEvent: bindingCapture.contractTestEvent,
          contractTestPassed: bindingCapture.contractTestPassed,
          contractTestBindingVersion: bindingCapture.contractTestBindingVersion,
          bindingEventTypes,
          endpointEvents,
          hmacSecretVersion: `v${secretVersion}`,
          retryPolicySnapshot: bindingRetryPolicySnapshot,
        };
        if (normalizedActivationTransition !== undefined) {
          bindingSnapshot.activationTransition = normalizedActivationTransition;
        }
      }
    }
  }

  // Index rows by primary/foreign keys for O(1) deterministic lookup.
  const outboxById = new Map<string, ConsumerNotificationOutboxRow>();
  for (const row of input.rows.outboxRows) {
    outboxById.set(row.outbox_id, row);
  }
  const contextByOutboxId = new Map<
    string,
    PartnerNotificationDeliveryContextRow
  >();
  for (const row of input.rows.deliveryContextRows) {
    contextByOutboxId.set(row.outbox_id, row);
  }
  const routeByOrderId = new Map<string, OrderPartnerNotificationRouteRow>();
  for (const row of input.rows.routeRows) {
    routeByOrderId.set(row.order_id, row);
  }
  const claimByOutboxId = new Map<string, PushDeliveryClaimRow>();
  for (const row of input.rows.claimRows) {
    claimByOutboxId.set(row.outbox_id, row);
  }
  const receiptsByOutboxId = new Map<string, PushDeliveryReceiptRow[]>();
  for (const row of input.rows.receiptRows) {
    const bucket = receiptsByOutboxId.get(row.outbox_id) ?? [];
    bucket.push(row);
    receiptsByOutboxId.set(row.outbox_id, bucket);
  }

  // 4. Assemble accepted deliveries.
  const assembledDeliveries: LayerBDeliveryRecord[] = [];
  const deliveryOrderIds = new Set<string>();

  for (const outboxId of input.deliveryOutboxIds) {
    if (!isNonEmptyString(outboxId)) continue;
    const pathPrefix = `layerB.deliveries[${outboxId}]`;
    const outbox = outboxById.get(outboxId) ?? null;
    const ctx = contextByOutboxId.get(outboxId) ?? null;
    const claim = claimByOutboxId.get(outboxId) ?? null;
    const receiptsForOutbox = receiptsByOutboxId.get(outboxId) ?? [];
    const route = outbox ? (routeByOrderId.get(outbox.order_id) ?? null) : null;
    const capture = input.captures?.deliveries?.[outboxId];

    if (outbox) {
      deliveryOrderIds.add(outbox.order_id);
      if (
        isPlainObject(outbox.channel_routing) &&
        (outbox.channel_routing.resolvedChannel === "none" ||
          outbox.channel_routing.failureReason === "no_notification_channel")
      ) {
        issues.push({
          code: "no_notification_channel_in_deliveries",
          path: pathPrefix,
          message:
            "no_notification_channel outbox row must only appear in expectedNonDeliveries, never in deliveries",
        });
        continue;
      } else if (
        outbox.channel_routing !== null &&
        outbox.channel_routing !== undefined
      ) {
        issues.push({
          code: "delivery_has_channel_routing",
          path: `${pathPrefix}.outbox.channelRouting`,
          message:
            "Partner webhook delivery outbox row must not carry payload.channelRouting (router-sealed non-partner outcome)",
        });
        continue;
      }
    }

    if (!outbox) {
      missing.push({
        path: `${pathPrefix}.outbox`,
        source: "database",
        reason: `Missing ops.consumer_notification_outbox row for ${outboxId}`,
      });
    }
    if (!ctx) {
      missing.push({
        path: `${pathPrefix}.deliveryContext`,
        source: "database",
        reason: `Missing mobility.phase1_partner_notification_delivery_contexts row for ${outboxId}`,
      });
    }
    if (outbox && !route) {
      missing.push({
        path: `${pathPrefix}.route`,
        source: "database",
        reason: `Missing mobility.phase1_order_partner_notification_routes row for order ${outbox.order_id}`,
      });
    }
    if (!claim) {
      missing.push({
        path: `${pathPrefix}.claim`,
        source: "database",
        reason: `Missing ops.phase1_push_delivery_claims row for ${outboxId}`,
      });
    }
    if (receiptsForOutbox.length === 0) {
      missing.push({
        path: `${pathPrefix}.pushDeliveryReceipt`,
        source: "database",
        reason: `Missing ops.phase1_push_delivery_receipts row for ${outboxId}`,
      });
    }

    // Check required capture fields without fabricating defaults.
    const httpCap = capture?.http;
    const ackCap = capture?.ack;
    const tsCap = capture?.timestamps;

    if (!httpCap || typeof httpCap.status !== "number") {
      missing.push({
        path: `${pathPrefix}.http.status`,
        source: "capture",
        reason: "HTTP status is not persisted in DB; attach capture record",
      });
    }
    if (!httpCap || typeof httpCap.redirectFollowed !== "boolean") {
      missing.push({
        path: `${pathPrefix}.http.redirectFollowed`,
        source: "capture",
        reason:
          "HTTP redirect check result is not persisted in DB; attach capture record",
      });
    }
    if (!httpCap || typeof httpCap.dnsResolvedPrivateIp !== "boolean") {
      missing.push({
        path: `${pathPrefix}.http.dnsResolvedPrivateIp`,
        source: "capture",
        reason:
          "DNS private-IP check result is not persisted in DB; attach capture record",
      });
    }
    if (!httpCap || typeof httpCap.hmacVerified !== "boolean") {
      missing.push({
        path: `${pathPrefix}.http.hmacVerified`,
        source: "capture",
        reason:
          "HMAC verification result is not persisted in DB; attach capture record",
      });
    }
    if (!httpCap || typeof httpCap.ackBodyBytes !== "number") {
      missing.push({
        path: `${pathPrefix}.http.ackBodyBytes`,
        source: "capture",
        reason:
          "ACK body byte length is not persisted in DB; attach capture record",
      });
    }
    if (!httpCap || typeof httpCap.secretVersion !== "number") {
      missing.push({
        path: `${pathPrefix}.http.secretVersion`,
        source: "capture",
        reason:
          "Wire signing secretVersion is not persisted in DB; attach capture record",
      });
    }

    for (const ackKey of [
      "notification_id",
      "delivery_id",
      "partner_entry_slug",
      "status",
      "receipt_id",
    ] as const) {
      if (!ackCap || !isNonEmptyString(ackCap[ackKey])) {
        missing.push({
          path: `${pathPrefix}.ack.${ackKey}`,
          source: "capture",
          reason: `Raw partner_ack_v1.${ackKey} is not persisted in DB; attach capture record`,
        });
      }
    }

    const firstAttemptAtIso =
      tsCap?.firstAttemptAtUtc === undefined || tsCap.firstAttemptAtUtc === null
        ? null
        : normalizeTimestamptzToUtcIso(tsCap.firstAttemptAtUtc);
    if (
      tsCap?.firstAttemptAtUtc === undefined ||
      tsCap.firstAttemptAtUtc === null
    ) {
      missing.push({
        path: `${pathPrefix}.timestamps.firstAttemptAtUtc`,
        source: "capture",
        reason:
          "First attempt timestamp is not preserved across retries; attach capture record",
      });
    } else if (firstAttemptAtIso === null) {
      issues.push({
        code: "invalid_timestamp",
        path: `${pathPrefix}.timestamps.firstAttemptAtUtc`,
        message: "firstAttemptAtUtc must be a valid UTC timestamp",
      });
    }

    const partnerAcceptedAtIso =
      tsCap?.partnerAcceptedAtUtc === undefined ||
      tsCap.partnerAcceptedAtUtc === null
        ? null
        : normalizeTimestamptzToUtcIso(tsCap.partnerAcceptedAtUtc);
    if (
      tsCap?.partnerAcceptedAtUtc === undefined ||
      tsCap.partnerAcceptedAtUtc === null
    ) {
      missing.push({
        path: `${pathPrefix}.timestamps.partnerAcceptedAtUtc`,
        source: "capture",
        reason:
          "recordPushDeliveryOutcome does not persist receipts.acked_at; attach capture record",
      });
    } else if (partnerAcceptedAtIso === null) {
      issues.push({
        code: "invalid_timestamp",
        path: `${pathPrefix}.timestamps.partnerAcceptedAtUtc`,
        message: "partnerAcceptedAtUtc must be a valid UTC timestamp",
      });
    }

    const attemptCount = outbox
      ? parseIntegerField(outbox.attempt_count)
      : null;
    if (outbox && (attemptCount === null || attemptCount < 1)) {
      issues.push({
        code: "invalid_attempt_count",
        path: `${pathPrefix}.outbox.attemptCount`,
        message: "outbox.attempt_count must be a positive safe integer",
      });
    }
    if (
      attemptCount !== null &&
      attemptCount >= 2 &&
      (!capture || !Array.isArray(capture.attempts))
    ) {
      missing.push({
        path: `${pathPrefix}.attempts`,
        source: "capture",
        reason:
          "outbox.attempt_count >= 2 requires per-attempt capture history; ops.phase1_push_delivery_claims has only 1 row per outbox_id",
      });
    }

    if (!outbox || !ctx || !route || !claim || receiptsForOutbox.length === 0) {
      continue;
    }

    // Cross-table consistency checks (outbox <-> context <-> route <-> claim <-> receipt).
    let outboxAssignmentVersion: number | null = null;
    let outboxAssignmentVersionValid = true;
    if (
      outbox.assignment_version !== null &&
      outbox.assignment_version !== undefined
    ) {
      const parsedAssignmentVersion = parseIntegerField(
        outbox.assignment_version,
      );
      if (parsedAssignmentVersion === null || parsedAssignmentVersion < 0) {
        outboxAssignmentVersionValid = false;
        issues.push({
          code: "invalid_assignment_version",
          path: `${pathPrefix}.outbox.assignmentVersion`,
          message:
            "outbox.assignment_version must be null or a non-negative safe integer",
        });
      } else {
        outboxAssignmentVersion = parsedAssignmentVersion;
      }
    }
    if (outbox.order_id !== ctx.order_id) {
      issues.push({
        code: "outbox_context_order_id_mismatch",
        path: `${pathPrefix}.deliveryContext.orderId`,
        message: "outbox.order_id does not match delivery_contexts.order_id",
      });
    }
    if (route.order_id !== ctx.order_id) {
      issues.push({
        code: "route_context_order_id_mismatch",
        path: `${pathPrefix}.route.orderId`,
        message: "route.order_id does not match delivery_contexts.order_id",
      });
    }
    if (
      route.entry_slug !== ctx.entry_slug ||
      route.tenant_id !== ctx.tenant_id ||
      route.partner_id !== ctx.partner_id
    ) {
      issues.push({
        code: "route_context_scope_mismatch",
        path: `${pathPrefix}.route`,
        message:
          "route entry_slug/tenant_id/partner_id must match delivery_contexts",
      });
    }
    const ctxBindingVersion = parseIntegerField(ctx.binding_version);
    if (ctxBindingVersion === null || ctxBindingVersion < 1) {
      issues.push({
        code: "invalid_binding_version",
        path: `${pathPrefix}.deliveryContext.bindingVersion`,
        message:
          "delivery_contexts.binding_version must be a positive safe integer",
      });
    }
    if (binding) {
      if (
        ctx.binding_id !== binding.binding_id ||
        ctxBindingVersion !== bindingVersion ||
        ctx.webhook_id !== binding.webhook_id ||
        ctx.endpoint_fingerprint !== binding.validated_endpoint_fingerprint
      ) {
        issues.push({
          code: "outbox_context_binding_mismatch",
          path: `${pathPrefix}.deliveryContext`,
          message:
            "delivery_contexts binding_id/binding_version/webhook_id/endpoint_fingerprint must match binding snapshot",
        });
      }
      if (
        ctx.entry_slug !== binding.entry_slug ||
        ctx.tenant_id !== binding.tenant_id ||
        ctx.partner_id !== binding.partner_id
      ) {
        issues.push({
          code: "outbox_context_scope_mismatch",
          path: `${pathPrefix}.deliveryContext`,
          message:
            "delivery_contexts entry_slug/tenant_id/partner_id must match binding snapshot",
        });
      }
    }
    const claimFenceToken = parsePgBigIntToSafePositiveInt(claim.fence_token);
    if (claimFenceToken === null) {
      issues.push({
        code: "claim_fence_invalid",
        path: `${pathPrefix}.claim.fenceToken`,
        message: "claim.fence_token must be a positive safe integer",
      });
    }

    // Index and verify dedupe_key across all receipt rows for this outbox.
    const receiptByFence = new Map<number, PushDeliveryReceiptRow>();
    for (const r of receiptsForOutbox) {
      const rFence = parsePgBigIntToSafePositiveInt(r.fence_token);
      if (rFence === null) {
        issues.push({
          code: "claim_receipt_fence_mismatch",
          path: `${pathPrefix}.pushDeliveryReceipt.fenceToken`,
          message: "receipt.fence_token must be a positive safe integer",
        });
        continue;
      }
      const expectedDedupeKey = `${outbox.outbox_id}:${rFence}`;
      if (r.dedupe_key !== expectedDedupeKey) {
        issues.push({
          code: "receipt_dedupe_key_mismatch",
          path: `${pathPrefix}.pushDeliveryReceipt.dedupeKey`,
          message: `receipt.dedupe_key must equal "${expectedDedupeKey}"`,
        });
      }
      if (receiptByFence.has(rFence)) {
        issues.push({
          code: "claim_receipt_fence_mismatch",
          path: `${pathPrefix}.pushDeliveryReceipt`,
          message: `Duplicate push_delivery_receipts row for fence_token=${rFence}`,
        });
      } else {
        receiptByFence.set(rFence, r);
      }
    }

    // Match receipt row strictly by (outbox_id, claim.fence_token).
    const matchingReceipts =
      claimFenceToken === null
        ? []
        : receiptsForOutbox.filter(
            (r) =>
              r.outbox_id === outbox.outbox_id &&
              parsePgBigIntToSafePositiveInt(r.fence_token) === claimFenceToken,
          );
    const otherFenceAcked =
      claimFenceToken === null
        ? []
        : receiptsForOutbox.filter(
            (r) =>
              r.provider_ack_state === "provider_acknowledged" &&
              parsePgBigIntToSafePositiveInt(r.fence_token) !== claimFenceToken,
          );

    let matchedReceipt: PushDeliveryReceiptRow | null = null;
    if (matchingReceipts.length !== 1 || otherFenceAcked.length > 0) {
      issues.push({
        code: "claim_receipt_fence_mismatch",
        path: `${pathPrefix}.pushDeliveryReceipt`,
        message:
          "Expected exactly one push_delivery_receipts row matching (outbox_id, claim.fence_token) and no acknowledged receipt on a different fence_token",
      });
    } else {
      matchedReceipt = matchingReceipts[0]!;
      if (!isNonEmptyString(ctx.receipt_id)) {
        missing.push({
          path: `${pathPrefix}.deliveryContext.receiptId`,
          source: "database",
          reason: "delivery_contexts.receipt_id is null or empty",
        });
      } else {
        if (matchedReceipt.receipt_id === ctx.receipt_id) {
          issues.push({
            code: "receipt_local_id_confused_with_partner_receipt_id",
            path: `${pathPrefix}.pushDeliveryReceipt.localReceiptRowId`,
            message:
              "V0099 local receipts.receipt_id UUID must never be confused with partner receipt_id (use provider_message_ref)",
          });
        }
        if (matchedReceipt.provider_message_ref !== ctx.receipt_id) {
          issues.push({
            code: "receipt_provider_message_ref_mismatch",
            path: `${pathPrefix}.pushDeliveryReceipt.providerMessageRef`,
            message:
              "receipts.provider_message_ref must equal delivery_contexts.receipt_id",
          });
        }
      }
    }

    if (
      attemptCount === 1 &&
      capture?.attempts === undefined &&
      receiptByFence.size > 1
    ) {
      issues.push({
        code: "capture_attempts_receipt_mismatch",
        path: `${pathPrefix}.pushDeliveryReceipt`,
        message:
          "Single-attempt delivery without captured attempts[] cannot have extra push_delivery_receipts rows on other fences",
      });
    }

    // Validate outbox.payload.partnerNotification metadata.
    const pn = outbox.partner_notification;
    let pnDeliveryTarget: string | null = null;
    let pnDownstreamStatus: string | null = null;
    if (!isPlainObject(pn)) {
      missing.push({
        path: `${pathPrefix}.outbox.partnerNotification`,
        source: "database",
        reason: "outbox.payload->'partnerNotification' is missing",
      });
    } else {
      if (pn.receiptId !== ctx.receipt_id) {
        issues.push({
          code: "outbox_context_receipt_id_mismatch",
          path: `${pathPrefix}.outbox.partnerNotification.receiptId`,
          message:
            "outbox.payload.partnerNotification.receiptId must equal delivery_contexts.receipt_id",
        });
      }
      if (isNonEmptyString(pn.deliveryTarget)) {
        pnDeliveryTarget = pn.deliveryTarget;
      } else {
        missing.push({
          path: `${pathPrefix}.outbox.partnerNotification.deliveryTarget`,
          source: "database",
          reason:
            "outbox.payload.partnerNotification.deliveryTarget is missing or empty",
        });
      }
      if (isNonEmptyString(pn.downstreamStatus)) {
        pnDownstreamStatus = pn.downstreamStatus;
      } else {
        missing.push({
          path: `${pathPrefix}.outbox.partnerNotification.downstreamStatus`,
          source: "database",
          reason:
            "outbox.payload.partnerNotification.downstreamStatus is missing or empty",
        });
      }
    }

    let matchedReceiptProviderName: string | null = null;
    if (matchedReceipt !== null) {
      if (isNonEmptyString(matchedReceipt.provider_name)) {
        matchedReceiptProviderName = matchedReceipt.provider_name;
      } else {
        missing.push({
          path: `${pathPrefix}.pushDeliveryReceipt.providerName`,
          source: "database",
          reason:
            "ops.phase1_push_delivery_receipts.provider_name is null or empty",
        });
      }
    }

    // Parse bigint event_sequence safely.
    const eventSequence = parsePgBigIntToSafePositiveInt(ctx.event_sequence);
    if (eventSequence === null) {
      issues.push({
        code: "invalid_event_sequence",
        path: `${pathPrefix}.deliveryContext.eventSequence`,
        message:
          "delivery_contexts.event_sequence (bigint) must be a positive JavaScript safe integer",
      });
    }

    // Normalize all timestamptz columns using fixed truncation rule.
    const outboxCreatedIso = normalizeTimestamptzToUtcIso(outbox.created_at);
    const outboxNextAttemptIso = normalizeTimestamptzToUtcIso(
      outbox.next_attempt_at,
    );
    const outboxDeliveredIso =
      outbox.delivered_at === null
        ? null
        : normalizeTimestamptzToUtcIso(outbox.delivered_at);
    const ctxExpiresIso = normalizeTimestamptzToUtcIso(ctx.expires_at);
    const ctxDeliveredIso =
      ctx.delivered_at === null
        ? null
        : normalizeTimestamptzToUtcIso(ctx.delivered_at);
    const routeFrozenIso = normalizeTimestamptzToUtcIso(route.created_at);
    const pnExpiresIso =
      isPlainObject(pn) && pn.expiresAt !== undefined
        ? normalizeTimestamptzToUtcIso(pn.expiresAt)
        : null;

    if (outboxCreatedIso === null) {
      issues.push({
        code: "invalid_timestamp",
        path: `${pathPrefix}.timestamps.queuedAtUtc`,
        message: "outbox.created_at must be a valid timezone-aware timestamp",
      });
    }
    if (outboxNextAttemptIso === null) {
      issues.push({
        code: "invalid_timestamp",
        path: `${pathPrefix}.outbox.nextAttemptAtUtc`,
        message:
          "outbox.next_attempt_at must be a valid timezone-aware timestamp",
      });
    }
    if (outbox.delivered_at === null) {
      missing.push({
        path: `${pathPrefix}.outbox.deliveredAtUtc`,
        source: "database",
        reason: "outbox.delivered_at is null",
      });
    } else if (outboxDeliveredIso === null) {
      issues.push({
        code: "invalid_timestamp",
        path: `${pathPrefix}.outbox.deliveredAtUtc`,
        message: "outbox.delivered_at must be a valid timezone-aware timestamp",
      });
    }
    if (ctxExpiresIso === null) {
      issues.push({
        code: "invalid_timestamp",
        path: `${pathPrefix}.deliveryContext.expiresAtUtc`,
        message:
          "delivery_contexts.expires_at must be a valid timezone-aware timestamp",
      });
    }
    if (ctx.delivered_at === null) {
      missing.push({
        path: `${pathPrefix}.deliveryContext.deliveredAtUtc`,
        source: "database",
        reason: "delivery_contexts.delivered_at is null",
      });
    } else if (ctxDeliveredIso === null) {
      issues.push({
        code: "invalid_timestamp",
        path: `${pathPrefix}.deliveryContext.deliveredAtUtc`,
        message:
          "delivery_contexts.delivered_at must be a valid timezone-aware timestamp",
      });
    }
    if (routeFrozenIso === null) {
      issues.push({
        code: "invalid_timestamp",
        path: `${pathPrefix}.route.frozenAtUtc`,
        message: "route.created_at must be a valid timezone-aware timestamp",
      });
    }
    if (isPlainObject(pn) && pn.expiresAt === undefined) {
      missing.push({
        path: `${pathPrefix}.outbox.partnerNotification.expiresAtUtc`,
        source: "database",
        reason: "outbox.payload.partnerNotification.expiresAt is missing",
      });
    } else if (
      isPlainObject(pn) &&
      pn.expiresAt !== undefined &&
      pnExpiresIso === null
    ) {
      issues.push({
        code: "invalid_timestamp",
        path: `${pathPrefix}.outbox.partnerNotification.expiresAtUtc`,
        message:
          "outbox.payload.partnerNotification.expiresAt must be a valid timezone-aware timestamp",
      });
    }
    if (
      outboxDeliveredIso !== null &&
      ctxDeliveredIso !== null &&
      outboxDeliveredIso !== ctxDeliveredIso
    ) {
      issues.push({
        code: "outbox_context_delivered_at_mismatch",
        path: `${pathPrefix}.deliveryContext.deliveredAtUtc`,
        message:
          "outbox.delivered_at and delivery_contexts.delivered_at must match at UTC millisecond precision",
      });
    }
    if (
      pnExpiresIso !== null &&
      ctxExpiresIso !== null &&
      pnExpiresIso !== ctxExpiresIso
    ) {
      issues.push({
        code: "outbox_context_expires_at_mismatch",
        path: `${pathPrefix}.outbox.partnerNotification.expiresAtUtc`,
        message:
          "outbox.partnerNotification.expiresAt and delivery_contexts.expires_at must match at UTC millisecond precision",
      });
    }

    // Normalize wire_payload and verify wire_payload_hash using evidence.ts helpers.
    const wireNorm = normalizeWirePayloadForEvidence(ctx.wire_payload);
    let normalizedWirePayload: LayerBDeliveryRecord["wirePayload"] | null =
      null;
    let canonicalWireBytes = "";
    let occurredAtIso: string | null = null;
    if (!wireNorm.ok) {
      issues.push({
        code: wireNorm.code,
        path: `${pathPrefix}.wirePayload`,
        message: wireNorm.message,
      });
    } else {
      normalizedWirePayload = wireNorm.payload;
      const rawHash = computePartnerNotificationWireHash(ctx.wire_payload);
      const normHash = computePartnerNotificationWireHash(
        normalizedWirePayload,
      );
      canonicalWireBytes = computePartnerNotificationWireBytes(
        normalizedWirePayload,
      );
      if (
        rawHash !== ctx.wire_payload_hash ||
        normHash !== ctx.wire_payload_hash
      ) {
        issues.push({
          code: "wire_payload_hash_mismatch",
          path: `${pathPrefix}.wirePayloadHash`,
          message:
            "delivery_contexts.wire_payload_hash does not match SHA-256 of canonical wire bytes",
        });
      }

      const rawOccurredAt =
        normalizedWirePayload.occurredAt ?? normalizedWirePayload.occurred_at;
      occurredAtIso = normalizeTimestamptzToUtcIso(rawOccurredAt);
      if (occurredAtIso === null) {
        issues.push({
          code: "invalid_timestamp",
          path: `${pathPrefix}.timestamps.occurredAtUtc`,
          message: "wire_payload.occurredAt must be a valid UTC timestamp",
        });
      }

      const wireData = normalizedWirePayload.data;
      const wireDeliveryId =
        normalizedWirePayload.deliveryId ?? normalizedWirePayload.delivery_id;
      const wireTenantId =
        normalizedWirePayload.tenantId ?? normalizedWirePayload.tenant_id;
      const wireExpiresIso = normalizeTimestamptzToUtcIso(wireData.expires_at);
      const expectedExternalEvent = Object.prototype.hasOwnProperty.call(
        PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME,
        outbox.event_type,
      )
        ? PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME[
            outbox.event_type as PartnerPassengerEventType
          ]
        : null;

      if (
        outboxAssignmentVersionValid &&
        wireData.assignment_version !== outboxAssignmentVersion
      ) {
        issues.push({
          code: "outbox_wire_assignment_version_mismatch",
          path: `${pathPrefix}.wirePayload.data.assignment_version`,
          message:
            "wire_payload.data.assignment_version must match ops.consumer_notification_outbox.assignment_version",
        });
      }
      if (
        wireDeliveryId !== ctx.delivery_id ||
        wireTenantId !== ctx.tenant_id ||
        wireData.notification_id !== outbox.outbox_id ||
        wireData.partner_entry_slug !== ctx.entry_slug ||
        wireData.recipient.partner_user_ref !== route.partner_user_ref ||
        wireData.ride_ref !== route.ride_ref ||
        wireData.navigation.ride_ref !== route.ride_ref ||
        (eventSequence !== null && wireData.event_sequence !== eventSequence) ||
        (ctxExpiresIso !== null && wireExpiresIso !== ctxExpiresIso) ||
        (expectedExternalEvent !== null &&
          normalizedWirePayload.event !== expectedExternalEvent)
      ) {
        issues.push({
          code: "wire_payload_identifier_mismatch",
          path: `${pathPrefix}.wirePayload`,
          message:
            "wire_payload identifiers, recipient, event, sequence, or expires_at do not match DB rows",
        });
      }
    }

    // Validate ctx.retry_policy_snapshot.
    const ctxRetryPolicy = pickRetryPolicySnapshot(ctx.retry_policy_snapshot);
    if (!ctxRetryPolicy) {
      issues.push({
        code: "retry_policy_snapshot_invalid",
        path: `${pathPrefix}.deliveryContext.retryPolicySnapshot`,
        message:
          "delivery_contexts.retry_policy_snapshot violates WebhookRetryPolicyRecord shape",
      });
    }

    // Cross-check capture ACK and HTTP fields against DB rows.
    if (
      ackCap &&
      isNonEmptyString(ackCap.notification_id) &&
      isNonEmptyString(ackCap.delivery_id) &&
      isNonEmptyString(ackCap.partner_entry_slug) &&
      (ackCap.notification_id !== outbox.outbox_id ||
        ackCap.delivery_id !== ctx.delivery_id ||
        ackCap.partner_entry_slug !== ctx.entry_slug)
    ) {
      issues.push({
        code: "capture_ack_identity_mismatch",
        path: `${pathPrefix}.ack`,
        message:
          "Captured ACK notification_id/delivery_id/partner_entry_slug must match DB rows",
      });
    }
    if (
      ackCap &&
      isNonEmptyString(ackCap.receipt_id) &&
      isNonEmptyString(ctx.receipt_id) &&
      ackCap.receipt_id !== ctx.receipt_id
    ) {
      issues.push({
        code: "capture_ack_receipt_id_mismatch",
        path: `${pathPrefix}.ack.receipt_id`,
        message:
          "Captured ACK receipt_id must match delivery_contexts.receipt_id",
      });
    }
    if (
      httpCap &&
      typeof httpCap.secretVersion === "number" &&
      bindingSnapshot !== null &&
      httpCap.secretVersion !== bindingSnapshot.secretVersion
    ) {
      issues.push({
        code: "capture_http_secret_version_mismatch",
        path: `${pathPrefix}.http.secretVersion`,
        message:
          "Captured HTTP secretVersion must match binding endpoint secretVersion",
      });
    }

    // Validate optional/conditional capture attempts[].
    let assembledAttempts: LayerBDeliveryAttemptRecord[] | undefined;
    if (capture?.attempts !== undefined) {
      if (
        !Array.isArray(capture.attempts) ||
        (attemptCount !== null && capture.attempts.length !== attemptCount)
      ) {
        issues.push({
          code: "capture_attempts_count_mismatch",
          path: `${pathPrefix}.attempts`,
          message: "Captured attempts[] length must equal outbox.attempt_count",
        });
      } else {
        const pickedAttempts: LayerBDeliveryAttemptRecord[] = [];
        const expectedReceiptFences = new Set<number>();
        let allAttemptsHaveValidFenceAndOutcome = true;
        const optionalAttemptTsKeys = [
          "acknowledgedAtUtc",
          "failedAtUtc",
          "nextAttemptAtUtc",
          "claimedAtUtc",
          "leaseExpiresAtUtc",
        ] as const;
        for (let idx = 0; idx < capture.attempts.length; idx += 1) {
          const att = capture.attempts[idx]!;
          const attPath = `${pathPrefix}.attempts[${idx}]`;
          const isFinalAttempt = idx === capture.attempts.length - 1;
          if (!isPlainObject(att)) {
            allAttemptsHaveValidFenceAndOutcome = false;
            issues.push({
              code: "capture_attempts_invalid",
              path: attPath,
              message: "Each captured attempt entry must be a plain object",
            });
            continue;
          }
          const attRec = att as unknown as Record<string, unknown>;
          let attemptValid = true;

          if (
            !isFieldPresent(attRec, "attemptNumber") ||
            attRec.attemptNumber === null
          ) {
            attemptValid = false;
            missing.push({
              path: `${attPath}.attemptNumber`,
              source: "capture",
              reason: "Attempt attemptNumber is required in capture record",
            });
          } else if (!isPositiveSafeInteger(attRec.attemptNumber)) {
            attemptValid = false;
            issues.push({
              code: "capture_attempts_invalid",
              path: `${attPath}.attemptNumber`,
              message: "Attempt attemptNumber must be a positive safe integer",
            });
          }

          let attFence: number | null = null;
          if (
            !isFieldPresent(attRec, "fenceToken") ||
            attRec.fenceToken === null
          ) {
            attemptValid = false;
            allAttemptsHaveValidFenceAndOutcome = false;
            missing.push({
              path: `${attPath}.fenceToken`,
              source: "capture",
              reason: "Attempt fenceToken is required in capture record",
            });
          } else if (!isPositiveSafeInteger(attRec.fenceToken)) {
            attemptValid = false;
            allAttemptsHaveValidFenceAndOutcome = false;
            issues.push({
              code: "capture_attempts_invalid",
              path: `${attPath}.fenceToken`,
              message: "Attempt fenceToken must be a positive safe integer",
            });
          } else {
            attFence = attRec.fenceToken;
          }

          let attIso: string | null = null;
          if (
            !isFieldPresent(attRec, "attemptedAtUtc") ||
            attRec.attemptedAtUtc === null
          ) {
            attemptValid = false;
            missing.push({
              path: `${attPath}.attemptedAtUtc`,
              source: "capture",
              reason: "Attempt attemptedAtUtc is required in capture record",
            });
          } else {
            attIso = normalizeTimestamptzToUtcIso(attRec.attemptedAtUtc);
            if (attIso === null) {
              attemptValid = false;
              issues.push({
                code: "invalid_timestamp",
                path: `${attPath}.attemptedAtUtc`,
                message: "Attempt attemptedAtUtc must be a valid UTC timestamp",
              });
            }
          }

          const hasWireBytes =
            isFieldPresent(attRec, "wirePayloadBytes") &&
            attRec.wirePayloadBytes !== null;
          if (!hasWireBytes) {
            attemptValid = false;
            missing.push({
              path: `${attPath}.wirePayloadBytes`,
              source: "capture",
              reason: "Attempt wirePayloadBytes is required in capture record",
            });
          }
          const hasWireHash =
            isFieldPresent(attRec, "wirePayloadHash") &&
            attRec.wirePayloadHash !== null;
          if (!hasWireHash) {
            attemptValid = false;
            missing.push({
              path: `${attPath}.wirePayloadHash`,
              source: "capture",
              reason: "Attempt wirePayloadHash is required in capture record",
            });
          }

          let attOutcome: string | null = null;
          if (!isFieldPresent(attRec, "outcome") || attRec.outcome === null) {
            attemptValid = false;
            allAttemptsHaveValidFenceAndOutcome = false;
            missing.push({
              path: `${attPath}.outcome`,
              source: "capture",
              reason: "Attempt outcome is required in capture record",
            });
          } else if (
            typeof attRec.outcome !== "string" ||
            !VALID_ATTEMPT_OUTCOMES.has(attRec.outcome)
          ) {
            attemptValid = false;
            allAttemptsHaveValidFenceAndOutcome = false;
            issues.push({
              code: "capture_attempts_invalid",
              path: `${attPath}.outcome`,
              message:
                "Attempt outcome must be timeout, transient_error, unknown_db_failure, or partner_accepted",
            });
          } else {
            attOutcome = attRec.outcome;
          }

          if (!isFieldPresent(attRec, "retryDisposition")) {
            attemptValid = false;
            missing.push({
              path: `${attPath}.retryDisposition`,
              source: "capture",
              reason:
                "Attempt retryDisposition is required in capture record (explicit null allowed)",
            });
          } else if (
            attRec.retryDisposition !== null &&
            (typeof attRec.retryDisposition !== "string" ||
              !VALID_ATTEMPT_RETRY_DISPOSITIONS.has(attRec.retryDisposition))
          ) {
            attemptValid = false;
            issues.push({
              code: "capture_attempts_invalid",
              path: `${attPath}.retryDisposition`,
              message:
                "Attempt retryDisposition must be 'automatic', 'none', or null",
            });
          }

          if (!isFieldPresent(attRec, "failureReason")) {
            attemptValid = false;
            missing.push({
              path: `${attPath}.failureReason`,
              source: "capture",
              reason:
                "Attempt failureReason is required in capture record (explicit null allowed)",
            });
          } else if (
            attRec.failureReason !== null &&
            attRec.failureReason !== "provider_transient_error"
          ) {
            attemptValid = false;
            issues.push({
              code: "capture_attempts_invalid",
              path: `${attPath}.failureReason`,
              message:
                "Attempt failureReason must be 'provider_transient_error' or null",
            });
          }

          if (!isFieldPresent(attRec, "httpStatus")) {
            attemptValid = false;
            missing.push({
              path: `${attPath}.httpStatus`,
              source: "capture",
              reason:
                "Attempt httpStatus is required in capture record (explicit null allowed)",
            });
          } else if (
            attRec.httpStatus !== null &&
            !isPositiveSafeInteger(attRec.httpStatus)
          ) {
            attemptValid = false;
            issues.push({
              code: "capture_attempts_invalid",
              path: `${attPath}.httpStatus`,
              message:
                "Attempt httpStatus must be a positive safe integer or null",
            });
          }

          if (!isFieldPresent(attRec, "ackStatus")) {
            attemptValid = false;
            missing.push({
              path: `${attPath}.ackStatus`,
              source: "capture",
              reason:
                "Attempt ackStatus is required in capture record (explicit null allowed)",
            });
          } else if (
            attRec.ackStatus !== null &&
            (typeof attRec.ackStatus !== "string" ||
              !VALID_ATTEMPT_ACK_STATUSES.has(attRec.ackStatus))
          ) {
            attemptValid = false;
            issues.push({
              code: "capture_attempts_invalid",
              path: `${attPath}.ackStatus`,
              message:
                "Attempt ackStatus must be 'accepted', 'duplicate', or null",
            });
          }

          if (!isFieldPresent(attRec, "receiptId")) {
            attemptValid = false;
            missing.push({
              path: `${attPath}.receiptId`,
              source: "capture",
              reason:
                "Attempt receiptId is required in capture record (explicit null allowed)",
            });
          } else if (
            attRec.receiptId !== null &&
            !isNonEmptyString(attRec.receiptId)
          ) {
            attemptValid = false;
            issues.push({
              code: "capture_attempts_invalid",
              path: `${attPath}.receiptId`,
              message: "Attempt receiptId must be a non-empty string or null",
            });
          }

          // Outcome-conditional required timestamp and lease fields.
          if (
            !isFinalAttempt &&
            (attOutcome === "timeout" || attOutcome === "transient_error")
          ) {
            if (
              !isFieldPresent(attRec, "failedAtUtc") ||
              attRec.failedAtUtc === null
            ) {
              attemptValid = false;
              missing.push({
                path: `${attPath}.failedAtUtc`,
                source: "capture",
                reason:
                  "Prior timeout/transient_error attempt requires failedAtUtc",
              });
            }
            if (
              !isFieldPresent(attRec, "nextAttemptAtUtc") ||
              attRec.nextAttemptAtUtc === null
            ) {
              attemptValid = false;
              missing.push({
                path: `${attPath}.nextAttemptAtUtc`,
                source: "capture",
                reason:
                  "Prior timeout/transient_error attempt requires nextAttemptAtUtc",
              });
            }
          }
          const isUnknownDbNonFinal =
            !isFinalAttempt && attOutcome === "unknown_db_failure";
          const prevAttempt = idx > 0 ? capture.attempts[idx - 1] : undefined;
          const prevWasUnknownDb =
            isPlainObject(prevAttempt) &&
            prevAttempt.outcome === "unknown_db_failure";
          const hasLeaseExpiresAt =
            isFieldPresent(attRec, "leaseExpiresAtUtc") &&
            attRec.leaseExpiresAtUtc !== null;
          if (isUnknownDbNonFinal || prevWasUnknownDb || hasLeaseExpiresAt) {
            if (
              !isFieldPresent(attRec, "claimedAtUtc") ||
              attRec.claimedAtUtc === null
            ) {
              attemptValid = false;
              missing.push({
                path: `${attPath}.claimedAtUtc`,
                source: "capture",
                reason:
                  "Attempt claimedAtUtc is required when leaseExpiresAtUtc is present or around unknown_db_failure",
              });
            }
          }
          if (isUnknownDbNonFinal && !hasLeaseExpiresAt) {
            attemptValid = false;
            missing.push({
              path: `${attPath}.leaseExpiresAtUtc`,
              source: "capture",
              reason:
                "Prior unknown_db_failure attempt requires leaseExpiresAtUtc",
            });
          }

          let optionalTsValid = true;
          const normalizedOptionalTs: Partial<
            Record<(typeof optionalAttemptTsKeys)[number], string | null>
          > = {};
          for (const tsKey of optionalAttemptTsKeys) {
            const rawVal = att[tsKey];
            if (rawVal === undefined) continue;
            if (rawVal === null) {
              normalizedOptionalTs[tsKey] = null;
              continue;
            }
            const normVal = normalizeTimestamptzToUtcIso(rawVal);
            if (normVal === null) {
              optionalTsValid = false;
              issues.push({
                code: "invalid_timestamp",
                path: `${attPath}.${tsKey}`,
                message: `Attempt ${tsKey} must be a valid timezone-aware UTC timestamp`,
              });
            } else {
              normalizedOptionalTs[tsKey] = normVal;
            }
          }
          if (
            hasWireBytes &&
            hasWireHash &&
            canonicalWireBytes &&
            (att.wirePayloadBytes !== canonicalWireBytes ||
              att.wirePayloadHash !== ctx.wire_payload_hash)
          ) {
            issues.push({
              code: "capture_attempts_wire_hash_mismatch",
              path: attPath,
              message:
                "Captured attempt wirePayloadBytes/wirePayloadHash must match canonical DB wire payload",
            });
          }
          if (
            isFinalAttempt &&
            attFence !== null &&
            claimFenceToken !== null &&
            attFence !== claimFenceToken
          ) {
            issues.push({
              code: "capture_attempts_final_fence_mismatch",
              path: `${attPath}.fenceToken`,
              message:
                "Final captured attempt fenceToken must equal claim.fence_token",
            });
          }

          // Reconcile captured attempt against durable push_delivery_receipts rows.
          if (attFence !== null && attOutcome !== null) {
            const dbReceipt = receiptByFence.get(attFence);
            if (attOutcome === "timeout" || attOutcome === "transient_error") {
              expectedReceiptFences.add(attFence);
              if (
                !dbReceipt ||
                dbReceipt.provider_ack_state !== "provider_rejected" ||
                dbReceipt.provider_message_ref !== null
              ) {
                issues.push({
                  code: "capture_attempts_receipt_mismatch",
                  path: attPath,
                  message: `Attempt outcome="${attOutcome}" at fence_token=${attFence} requires a DB push_delivery_receipts row with provider_ack_state='provider_rejected' and null provider_message_ref`,
                });
              }
            } else if (attOutcome === "partner_accepted") {
              expectedReceiptFences.add(attFence);
              if (
                !dbReceipt ||
                dbReceipt.provider_ack_state !== "provider_acknowledged" ||
                dbReceipt.provider_message_ref !== ctx.receipt_id
              ) {
                issues.push({
                  code: "capture_attempts_receipt_mismatch",
                  path: attPath,
                  message: `Attempt outcome="partner_accepted" at fence_token=${attFence} requires a DB push_delivery_receipts row with provider_ack_state='provider_acknowledged' and provider_message_ref matching delivery_contexts.receipt_id`,
                });
              }
            } else if (attOutcome === "unknown_db_failure") {
              if (dbReceipt !== undefined) {
                issues.push({
                  code: "capture_attempts_receipt_mismatch",
                  path: attPath,
                  message: `Attempt outcome="unknown_db_failure" at fence_token=${attFence} must not have a DB push_delivery_receipts row`,
                });
              }
            }
          }

          if (attemptValid && attIso !== null && optionalTsValid) {
            pickedAttempts.push(
              pickAttemptRecord(
                att as unknown as LayerBDeliveryAttemptRecord,
                attIso,
                normalizedOptionalTs,
              ),
            );
          }
        }
        if (allAttemptsHaveValidFenceAndOutcome) {
          for (const [dbFence, dbReceipt] of receiptByFence.entries()) {
            if (!expectedReceiptFences.has(dbFence)) {
              issues.push({
                code: "capture_attempts_receipt_mismatch",
                path: `${pathPrefix}.pushDeliveryReceipt`,
                message: `DB push_delivery_receipts has fence_token=${dbFence} (${dbReceipt.provider_ack_state}) not accounted for by captured attempts[]`,
              });
            }
          }
        }
        if (pickedAttempts.length === capture.attempts.length) {
          assembledAttempts = pickedAttempts;
        }
      }
    }

    // Build delivery record only if every required component resolved cleanly.
    if (
      matchedReceipt !== null &&
      matchedReceiptProviderName !== null &&
      claimFenceToken !== null &&
      ctxBindingVersion !== null &&
      ctxBindingVersion >= 1 &&
      eventSequence !== null &&
      attemptCount !== null &&
      attemptCount >= 1 &&
      isPlainObject(pn) &&
      pnDeliveryTarget !== null &&
      pnDownstreamStatus !== null &&
      pnExpiresIso !== null &&
      ctxRetryPolicy !== null &&
      normalizedWirePayload !== null &&
      occurredAtIso !== null &&
      outboxCreatedIso !== null &&
      outboxNextAttemptIso !== null &&
      outboxDeliveredIso !== null &&
      ctxExpiresIso !== null &&
      ctxDeliveredIso !== null &&
      routeFrozenIso !== null &&
      firstAttemptAtIso !== null &&
      partnerAcceptedAtIso !== null &&
      httpCap !== undefined &&
      typeof httpCap.status === "number" &&
      typeof httpCap.redirectFollowed === "boolean" &&
      typeof httpCap.dnsResolvedPrivateIp === "boolean" &&
      typeof httpCap.hmacVerified === "boolean" &&
      typeof httpCap.ackBodyBytes === "number" &&
      typeof httpCap.secretVersion === "number" &&
      ackCap !== undefined &&
      isNonEmptyString(ackCap.notification_id) &&
      isNonEmptyString(ackCap.delivery_id) &&
      isNonEmptyString(ackCap.partner_entry_slug) &&
      isNonEmptyString(ackCap.status) &&
      isNonEmptyString(ackCap.receipt_id) &&
      !(attemptCount >= 2 && assembledAttempts === undefined)
    ) {
      const ackObj: LayerBPartnerAckV1 = {
        notification_id: ackCap.notification_id,
        delivery_id: ackCap.delivery_id,
        partner_entry_slug: ackCap.partner_entry_slug,
        status: ackCap.status,
        receipt_id: ackCap.receipt_id,
      };
      if (ackCap.schema_version !== undefined) {
        ackObj.schema_version = ackCap.schema_version;
      }

      const record: LayerBDeliveryRecord = {
        candidateSha: input.candidateSha,
        deployedSha: input.deployedSha,
        outboxId: outbox.outbox_id,
        notificationId: normalizedWirePayload.data.notification_id,
        deliveryId: ctx.delivery_id,
        orderId: outbox.order_id,
        rideRef: route.ride_ref,
        entrySlug: ctx.entry_slug,
        tenantId: ctx.tenant_id,
        partnerId: ctx.partner_id,
        partnerUserRef: route.partner_user_ref,
        eventType: outbox.event_type,
        wireEvent: normalizedWirePayload.event,
        eventSequence,
        channel: "partner_webhook",
        failureReason: ctx.failure_reason,
        route: {
          orderId: route.order_id,
          tenantId: route.tenant_id,
          partnerId: route.partner_id,
          entrySlug: route.entry_slug,
          partnerUserRef: route.partner_user_ref,
          rideRef: route.ride_ref,
          notificationPolicyVersion: route.notification_policy_version,
          frozenAtUtc: routeFrozenIso,
        },
        wirePayload: normalizedWirePayload,
        wirePayloadHash: ctx.wire_payload_hash,
        http: {
          status: httpCap.status,
          redirectFollowed: httpCap.redirectFollowed,
          dnsResolvedPrivateIp: httpCap.dnsResolvedPrivateIp,
          hmacVerified: httpCap.hmacVerified,
          ackBodyBytes: httpCap.ackBodyBytes,
          secretVersion: httpCap.secretVersion,
        },
        ack: ackObj,
        outbox: {
          outboxId: outbox.outbox_id,
          status: outbox.status,
          attemptCount,
          nextAttemptAtUtc: outboxNextAttemptIso,
          deliveredAtUtc: outboxDeliveredIso,
          partnerNotification: {
            deliveryTarget: pnDeliveryTarget,
            deliveryStage:
              pn.deliveryStage === null || pn.deliveryStage === undefined
                ? null
                : String(pn.deliveryStage),
            downstreamStatus: pnDownstreamStatus,
            receiptId:
              pn.receiptId === null || pn.receiptId === undefined
                ? null
                : String(pn.receiptId),
            failureReason:
              pn.failureReason === null || pn.failureReason === undefined
                ? null
                : String(pn.failureReason),
            retryDisposition:
              pn.retryDisposition === null || pn.retryDisposition === undefined
                ? null
                : String(pn.retryDisposition),
            expiresAtUtc: pnExpiresIso,
          },
        },
        deliveryContext: {
          outboxId: ctx.outbox_id,
          deliveryId: ctx.delivery_id,
          orderId: ctx.order_id,
          entrySlug: ctx.entry_slug,
          tenantId: ctx.tenant_id,
          partnerId: ctx.partner_id,
          bindingId: ctx.binding_id,
          bindingVersion: ctxBindingVersion,
          webhookId: ctx.webhook_id,
          endpointFingerprint: ctx.endpoint_fingerprint,
          eventSequence,
          wirePayloadHash: ctx.wire_payload_hash,
          expiresAtUtc: ctxExpiresIso,
          deliveryTarget: ctx.delivery_target,
          deliveryStage: ctx.delivery_stage,
          retryDisposition: ctx.retry_disposition,
          failureReason: ctx.failure_reason,
          downstreamStatus: ctx.downstream_status,
          receiptId: ctx.receipt_id,
          deliveredAtUtc: ctxDeliveredIso,
          retryPolicySnapshot: ctxRetryPolicy,
        },
        pushDeliveryReceipt: {
          outboxId: matchedReceipt.outbox_id,
          fenceToken: claimFenceToken,
          localReceiptRowId: matchedReceipt.receipt_id,
          providerName: matchedReceiptProviderName,
          providerAckState: matchedReceipt.provider_ack_state,
          providerMessageRef: matchedReceipt.provider_message_ref,
          deviceDeliveryState: matchedReceipt.device_delivery_state,
        },
        claim: {
          outboxId: claim.outbox_id,
          claimState: claim.claim_state,
          fenceToken: claimFenceToken,
        },
        serviceReadback: {
          result: deriveServiceReadbackResult(outbox, ctx),
        },
        timestamps: {
          occurredAtUtc: occurredAtIso,
          queuedAtUtc: outboxCreatedIso,
          firstAttemptAtUtc: firstAttemptAtIso,
          partnerAcceptedAtUtc: partnerAcceptedAtIso,
        },
      };
      if (assembledAttempts !== undefined) {
        record.attempts = assembledAttempts;
      }
      assembledDeliveries.push(record);
    }
  }

  // 5. Assemble expected non-deliveries (`no_notification_channel` only).
  const assembledNonDeliveries: LayerBExpectedNonDeliveryRecord[] = [];
  for (const outboxId of expectedNonDeliveryOutboxIds) {
    if (!isNonEmptyString(outboxId)) continue;
    const pathPrefix = `layerB.expectedNonDeliveries[${outboxId}]`;
    const outbox = outboxById.get(outboxId) ?? null;
    const ctx = contextByOutboxId.get(outboxId) ?? null;
    const claim = claimByOutboxId.get(outboxId) ?? null;
    const receiptsForOutbox = receiptsByOutboxId.get(outboxId) ?? [];
    const nonDeliveryCapture =
      input.captures?.expectedNonDeliveries?.[outboxId];

    if (!outbox) {
      missing.push({
        path: `${pathPrefix}.outbox`,
        source: "database",
        reason: `Missing ops.consumer_notification_outbox row for ${outboxId}`,
      });
    }
    if (
      !nonDeliveryCapture ||
      typeof nonDeliveryCapture.fallbackUsed !== "boolean"
    ) {
      missing.push({
        path: `${pathPrefix}.fallbackUsed`,
        source: "capture",
        reason:
          "Absence of first-party/Web Push fallback is not persisted in outbox rows; attach capture record",
      });
    }
    if (!claim) {
      missing.push({
        path: `${pathPrefix}.claim`,
        source: "database",
        reason: `Missing ops.phase1_push_delivery_claims row for ${outboxId}`,
      });
    }
    const claimFenceToken = claim
      ? parsePgBigIntToSafePositiveInt(claim.fence_token)
      : null;
    if (claim && claimFenceToken === null) {
      issues.push({
        code: "claim_fence_invalid",
        path: `${pathPrefix}.claim.fenceToken`,
        message: "claim.fence_token must be a positive safe integer",
      });
    }

    let matchingFenceReceiptCount = 0;
    for (const r of receiptsForOutbox) {
      const rFence = parsePgBigIntToSafePositiveInt(r.fence_token);
      if (rFence === null) {
        issues.push({
          code: "expected_non_delivery_receipt_invalid",
          path: `${pathPrefix}.pushDeliveryReceipt`,
          message:
            "Expected non-delivery receipt fence_token must be a positive safe integer",
        });
        continue;
      }
      const expectedDedupeKey = `${outboxId}:${rFence}`;
      if (r.dedupe_key !== expectedDedupeKey) {
        issues.push({
          code: "receipt_dedupe_key_mismatch",
          path: `${pathPrefix}.pushDeliveryReceipt.dedupeKey`,
          message: `Expected non-delivery receipt.dedupe_key must equal "${expectedDedupeKey}"`,
        });
      }
      if (
        r.provider_ack_state !== "provider_not_configured" ||
        r.provider_message_ref !== null
      ) {
        issues.push({
          code: "expected_non_delivery_receipt_invalid",
          path: `${pathPrefix}.pushDeliveryReceipt`,
          message:
            "Every receipt on an expected non-delivery outbox must be provider_not_configured with null provider_message_ref",
        });
      }
      if (claimFenceToken !== null && rFence === claimFenceToken) {
        matchingFenceReceiptCount += 1;
      }
    }
    if (
      receiptsForOutbox.length === 0 ||
      (claimFenceToken !== null && matchingFenceReceiptCount === 0)
    ) {
      missing.push({
        path: `${pathPrefix}.pushDeliveryReceipt`,
        source: "database",
        reason:
          claimFenceToken !== null
            ? `Missing ops.phase1_push_delivery_receipts row matching claim.fence_token=${claimFenceToken} for ${outboxId}`
            : `Missing ops.phase1_push_delivery_receipts row for ${outboxId}`,
      });
    } else if (matchingFenceReceiptCount > 1) {
      issues.push({
        code: "expected_non_delivery_receipt_invalid",
        path: `${pathPrefix}.pushDeliveryReceipt`,
        message:
          "Expected at most one push_delivery_receipts row per fence_token on an expected non-delivery outbox",
      });
    }
    if (!outbox) continue;

    if (deliveryOrderIds.has(outbox.order_id)) {
      issues.push({
        code: "expected_non_delivery_overlaps_delivery",
        path: pathPrefix,
        message: `Expected non-delivery order_id "${outbox.order_id}" overlaps a delivery order_id`,
      });
    }

    const cr = outbox.channel_routing;
    const hasPartnerRoute = routeByOrderId.has(outbox.order_id);
    const hasValidNonDeliveryRow =
      isPlainObject(cr) &&
      cr.resolvedChannel === "none" &&
      cr.failureReason === "no_notification_channel" &&
      cr.retryDisposition === "none" &&
      cr.deliveryStage === null &&
      cr.receiptId === null &&
      outbox.status === "failed" &&
      outbox.delivered_at === null &&
      ctx === null &&
      !hasPartnerRoute;

    if (!hasValidNonDeliveryRow) {
      issues.push({
        code: "expected_non_delivery_invalid_row",
        path: pathPrefix,
        message:
          "Expected non-delivery row must have channelRouting={resolvedChannel:'none', failureReason:'no_notification_channel', retryDisposition:'none', deliveryStage:null, receiptId:null}, outbox.status='failed', delivered_at=null, and no delivery_contexts or partner route row",
      });
    }

    if (
      hasValidNonDeliveryRow &&
      claim !== null &&
      claimFenceToken !== null &&
      matchingFenceReceiptCount === 1 &&
      nonDeliveryCapture &&
      typeof nonDeliveryCapture.fallbackUsed === "boolean"
    ) {
      assembledNonDeliveries.push({
        outboxId: outbox.outbox_id,
        orderId: outbox.order_id,
        channel: "none",
        failureReason: "no_notification_channel",
        retryDisposition: "none",
        outboxStatus: outbox.status,
        serviceResult: deriveServiceReadbackResult(outbox, null),
        countedAsSuccess: false,
        fallbackUsed: nonDeliveryCapture.fallbackUsed,
        receiptId: null,
        deliveryStage: null,
      });
    }
  }

  if (
    missing.length > 0 ||
    issues.length > 0 ||
    !input.authorization ||
    !bindingSnapshot ||
    !generatedAtIso
  ) {
    return { ok: false, layerB: null, bundle: null, missing, issues };
  }

  const layerB: LayerBEvidence = {
    authorization: pickAuthorization(input.authorization),
    bindingSnapshot,
    deliveries: assembledDeliveries,
  };
  if (expectedNonDeliveryOutboxIds.length > 0) {
    layerB.expectedNonDeliveries = assembledNonDeliveries;
  }

  const bundle: LivePushAcceptanceBundle = {
    schemaVersion: PARTNER_NOTIFICATION_SCHEMA_VERSION,
    evidenceSource: input.evidenceSource,
    isSynthetic: input.isSynthetic,
    baseSha: input.baseSha,
    candidateSha: input.candidateSha,
    deployedSha: input.deployedSha,
    generatedAtUtc: generatedAtIso,
    layerB,
  };

  return {
    ok: true,
    layerB,
    bundle,
    missing: [],
    issues: [],
  };
}

export { ORDER_PARTNER_NOTIFICATION_ROUTE_POLICY_VERSION };
