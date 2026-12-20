import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import type { BookingQualification } from "@drts/contracts";
import type { RebookKeys, RebookRows } from "./operation-readback";

export type PreflightKeys = Pick<
  RebookKeys,
  "session" | "original" | "originalOrderId"
> & { originalProductCode: BookingQualification["serviceProductCode"] };

export interface PreflightRows extends RebookRows {
  sessions: (RebookRows["sessions"][number] & { resource_scope_id: string })[];
  orders: (RebookRows["orders"][number] & {
    booking_actor_type: string | null;
    customer_confirmation_id: string | null;
    record_brand_id: string | null;
    record_scope_id: string | null;
    record_product_code: string | null;
    qualified_product_code: string | null;
    record_version: number | null;
  })[];
  receipts: (RebookRows["receipts"][number] & { payload_hash: string })[];
  audits: (RebookRows["audits"][number] & {
    confirmation_id: string;
    brand_id: string;
    resource_scope_id: string;
  })[];
  events: (RebookRows["events"][number] & {
    event_ref: string;
    task_ref: string | null;
    causation_ref: string | null;
  })[];
  proposals: {
    proposal_id: string;
    voice_session_id: string;
    intent_id: string;
    operation_ref: string;
    effect: string;
    status: string;
  }[];
  confirmations: {
    confirmation_id: string;
    proposal_id: string;
    voice_session_id: string;
    intent_id: string;
    action: string;
    state: string;
    decision: string | null;
  }[];
}

// The post-cancellation reader requires two more operation identities. Here
// beginPreflight can append an attempt before either intent exists. As in
// operation-readback, aggregate independently in one statement and follow
// both sides of the associations, including writes with no matching receipt.
const preflightSql = `
  WITH sessions AS (
    SELECT s.voice_session_id, s.call_id, s.resource_scope_id, scope.brand_id
    FROM voice.session s
    JOIN voice.resource_scope scope ON scope.scope_id = s.resource_scope_id
    WHERE s.voice_session_id = $1 OR s.call_id = $2
  ), intents AS (
    SELECT voice_session_id, intent_id, operation_ref, action, effect, status,
           bound_order_id, target_resource_type, target_resource_ref
    FROM voice.intent
    WHERE voice_session_id = $1 OR intent_id = $4
       OR bound_order_id = $3 OR target_resource_ref = $3
  ), orders AS (
    SELECT order_id, call_id, voice_intent_id, status, aggregate_version, service_product_code,
           booking_actor_type, customer_confirmation_id,
           record->>'orderId' AS record_order_id,
           record->>'status' AS record_status,
           record#>>'{bookingActor,voiceSessionId}' AS record_voice_session_id,
           record->>'brandId' AS record_brand_id,
           record->>'resourceScopeId' AS record_scope_id,
           record->>'serviceProductCode' AS record_product_code,
           record#>>'{bookingQualification,serviceProductCode}' AS qualified_product_code,
           record->'aggregateVersion' AS record_version
    FROM ops.phase1_owned_orders
    WHERE order_id = $3 OR call_id = $2
       OR voice_intent_id IN (SELECT intent_id FROM intents)
       OR record#>>'{bookingActor,voiceSessionId}' = $1::uuid::text
  ), receipts AS (
    SELECT command_id, brand_id, call_id, intent_id, action, status,
           order_id, error_code, result_version, payload_hash
    FROM voice.command_receipt
    WHERE call_id = $2 OR intent_id IN (SELECT intent_id FROM intents)
       OR order_id IN (SELECT order_id FROM orders)
  ), links AS (
    SELECT link_id, voice_session_id, call_id, intent_id,
           resource_type, resource_ref, ownership_source
    FROM voice.call_resource_link
    WHERE intent_id IN (SELECT intent_id FROM intents)
       OR (resource_type = 'order' AND (voice_session_id = $1 OR call_id = $2
           OR resource_ref IN (SELECT order_id FROM orders)))
  ), audits AS (
    SELECT command_id, order_id, record->>'intentId' AS intent_id,
           record->>'operationRef' AS operation_ref, record->>'callId' AS call_id,
           record->>'confirmationId' AS confirmation_id, record->>'brandId' AS brand_id,
           record->>'resourceScopeId' AS resource_scope_id
    FROM voice.booking_audit_intent
    WHERE command_id IN (SELECT command_id FROM receipts)
       OR order_id IN (SELECT order_id FROM orders) OR record->>'callId' = $2
       OR record->>'intentId' IN (SELECT intent_id::text FROM intents)
  ), proposals AS (
    SELECT proposal_id, voice_session_id, intent_id, operation_ref, effect, status
    FROM voice.proposal
    WHERE status IN ('confirmed', 'consumed')
      AND (voice_session_id = $1 OR intent_id IN (SELECT intent_id FROM intents))
  ), confirmations AS (
    SELECT confirmation_id, proposal_id, voice_session_id, intent_id, action, state, decision
    FROM voice.confirmation
    WHERE state IN ('accepted', 'consumed')
      AND (voice_session_id = $1 OR intent_id IN (SELECT intent_id FROM intents)
           OR proposal_id IN (SELECT proposal_id FROM proposals))
  ), events AS (
    SELECT voice_session_id, event_ref, task_ref, causation_ref,
           operation_ref, event_type, public_projection
    FROM voice.application_event
    WHERE (voice_session_id = $1 OR public_projection->>'booking_ref' = $3)
      AND event_type IN ('booking_replacement_requested', 'booking_replacement_preflight',
                         'create_booking_completed', 'create_booking_failed',
                         'cancel_booking_completed', 'cancel_booking_failed',
                         'create_booking_abandoned', 'create_booking_expired')
  )
  SELECT (SELECT COALESCE(jsonb_agg(s), '[]') FROM sessions s) AS sessions,
         (SELECT COALESCE(jsonb_agg(i), '[]') FROM intents i) AS intents,
         (SELECT COALESCE(jsonb_agg(r), '[]') FROM receipts r) AS receipts,
         (SELECT COALESCE(jsonb_agg(o), '[]') FROM orders o) AS orders,
         (SELECT COALESCE(jsonb_agg(l), '[]') FROM links l) AS links,
         (SELECT COALESCE(jsonb_agg(a), '[]') FROM audits a) AS audits,
         (SELECT COALESCE(jsonb_agg(p), '[]') FROM proposals p) AS proposals,
         (SELECT COALESCE(jsonb_agg(c), '[]') FROM confirmations c) AS confirmations,
         (SELECT COALESCE(jsonb_agg(e), '[]') FROM events e) AS events`;

export async function readPreflightSnapshot(
  db: {
    query(sql: string, values: unknown[]): Promise<{ rows: PreflightRows[] }>;
  },
  keys: PreflightKeys,
): Promise<PreflightRows> {
  const { rows } = await db.query(preflightSql, [
    keys.session.sid,
    keys.session.callId,
    keys.originalOrderId,
    keys.original.intentId,
  ]);
  return one(rows, "preflight snapshot");
}

function one<T>(rows: T[], label: string) {
  strictEqual(rows.length, 1, `Expected one ${label}`);
  ok(rows[0], `Missing ${label}`);
  return rows[0];
}

function indexBy<T>(rows: T[], key: (row: T) => string, label: string) {
  const index = new Map<string, T>();
  for (const row of rows) {
    const id = key(row);
    ok(id?.trim(), `missing ${label}`);
    ok(!index.has(id), `duplicate ${label}`);
    index.set(id, row);
  }
  return index;
}

function verifyOperations(keys: PreflightKeys, rows: PreflightRows) {
  const { session, original, originalOrderId } = keys;
  const intents = indexBy(rows.intents, (i) => i.intent_id, "intent");
  indexBy(rows.intents, (i) => i.operation_ref, "operation");
  const receipts = indexBy(rows.receipts, (r) => r.command_id, "command");
  // Brand, call and action below are constant, so intent completes the
  // V0086 command action key even if a second command has a different UUID.
  const commands = indexBy(
    rows.receipts,
    (r) => r.intent_id,
    "receipt action key",
  );
  for (const r of rows.receipts) {
    ok(
      r.brand_id === session.brandId &&
        r.call_id === session.callId &&
        r.action === "create_owned_order" &&
        r.payload_hash?.trim() &&
        intents.get(r.intent_id)?.effect === "create_booking",
      "receipt association",
    );
  }
  const receipt = commands.get(original.intentId);
  ok(
    receipt &&
      receipt.status === "succeeded" &&
      receipt.result_version === 1 &&
      receipt.error_code === null &&
      receipt.order_id === originalOrderId,
    "original receipt",
  );
  ok(intents.has(original.intentId), "missing original intent");
  for (const i of rows.intents) {
    strictEqual(i.voice_session_id, session.sid, "intent session");
    if (i.intent_id === original.intentId) {
      ok(
        i.operation_ref === original.operationRef &&
          i.action === "create_owned_order" &&
          i.effect === "create_booking" &&
          i.status === "committed" &&
          i.bound_order_id === originalOrderId &&
          (i.target_resource_type === null ||
            i.target_resource_type === "order") &&
          i.target_resource_ref === originalOrderId,
        "original intent",
      );
      continue;
    }

    // createOrGetTaskIntent targets the old order for a cancellation
    // preview. Only bindIntentResource binds it on commit.
    strictEqual(i.bound_order_id, null, "additional bound intent");
    if (i.effect === "cancel_booking") {
      ok(
        i.action === "cancel_booking" &&
          i.status === "collecting" &&
          i.target_resource_type === "order" &&
          i.target_resource_ref === originalOrderId,
        "unexpected cancellation",
      );
      continue;
    }
    ok(
      i.action === "create_owned_order" &&
        i.effect === "create_booking" &&
        i.target_resource_type === null &&
        i.target_resource_ref === null,
      "replacement target",
    );
    const command = commands.get(i.intent_id);
    if (!command) {
      strictEqual(i.status, "drafting", "unexpected replacement");
      continue;
    }
    // Only the command runner's terminal rejection can leave an additional
    // physical receipt with no order. A preview itself needs no command.
    ok(
      i.status === "rejected" &&
        command.status === "rejected" &&
        command.result_version === 2 &&
        command.order_id === null &&
        command.error_code?.trim(),
      "unexpected replacement command",
    );
  }
  return { intents, receipts, receipt };
}

function verifyEvents(keys: PreflightKeys, rows: PreflightRows) {
  const events = indexBy(rows.events, (e) => e.event_ref, "event");
  const completed = one(
    rows.events.filter((e) => e.event_type === "create_booking_completed"),
    "creation event",
  );
  for (const event of rows.events) {
    const projection = event.public_projection;
    strictEqual(event.voice_session_id, keys.session.sid, "event session");
    if (event === completed) {
      ok(
        event.operation_ref === keys.original.operationRef &&
          projection.operation_ref === event.operation_ref &&
          projection.effect === "create_booking" &&
          projection.booking_ref === keys.originalOrderId &&
          projection.status === "created" &&
          projection.receipt_status === "succeeded" &&
          projection.error_code == null,
        "original creation event",
      );
      continue;
    }
    // #3887 requestProjection / beginPreflight are append-only observations.
    // Neither is an executable intent or a completed action.
    ok(
      event.task_ref?.trim() && event.operation_ref === null,
      "unexpected operation event",
    );
    if (event.event_type === "booking_replacement_requested") {
      ok(
        projection.booking_ref === keys.originalOrderId &&
          projection.operation_ref == null &&
          projection.receipt_status == null &&
          projection.status == null &&
          projection.effect == null,
        "replacement request",
      );
    } else {
      strictEqual(
        event.event_type,
        "booking_replacement_preflight",
        "unexpected booking event",
      );
      const request = event.causation_ref && events.get(event.causation_ref);
      ok(
        request &&
          request.event_type === "booking_replacement_requested" &&
          request.task_ref === event.task_ref,
        "preflight request",
      );
      deepStrictEqual(projection, {}, "preflight projection");
    }
  }
  return events;
}

function verifySnapshot(keys: PreflightKeys, rows: PreflightRows) {
  const { session, original, originalOrderId, originalProductCode } = keys;
  const current = one(rows.sessions, "session");
  strictEqual(current.voice_session_id, session.sid, "session");
  strictEqual(current.call_id, session.callId, "call");
  strictEqual(current.brand_id, session.brandId, "brand");
  ok(current.resource_scope_id?.trim(), "missing scope");
  const order = one(rows.orders, "order");
  strictEqual(order.order_id, originalOrderId, "original order");
  strictEqual(order.call_id, session.callId, "original call");
  strictEqual(order.voice_intent_id, original.intentId, "original intent");
  strictEqual(order.status, "created", "original status");
  strictEqual(order.aggregate_version, 1, "original version");
  strictEqual(order.service_product_code, originalProductCode, "product");
  strictEqual(order.record_order_id, originalOrderId, "record order");
  strictEqual(order.booking_actor_type, "voice_agent", "booking actor");
  strictEqual(order.record_voice_session_id, session.sid, "record session");
  strictEqual(order.record_brand_id, session.brandId, "record brand");
  strictEqual(order.record_scope_id, current.resource_scope_id, "record scope");
  strictEqual(order.record_status, order.status, "record status");
  strictEqual(order.record_version, order.aggregate_version, "record version");
  strictEqual(order.record_product_code, originalProductCode, "record product");
  strictEqual(
    order.qualified_product_code,
    originalProductCode,
    "qualified product",
  );

  const { intents, receipts, receipt } = verifyOperations(keys, rows);
  const link = one(rows.links, "order link");
  ok(
    link.link_id?.trim() &&
      link.voice_session_id === session.sid &&
      link.call_id === session.callId &&
      link.intent_id === original.intentId &&
      link.resource_type === "order" &&
      link.resource_ref === originalOrderId &&
      link.ownership_source === "receipt_bound",
    "original order link",
  );

  // Retain #3817's one consumed answer. An additional accepted answer
  // would also authorize work, unlike a prepared or invalidated preview.
  const proposal = one(rows.proposals, "confirmed proposal");
  ok(
    proposal.proposal_id?.trim() &&
      proposal.voice_session_id === session.sid &&
      proposal.intent_id === original.intentId &&
      proposal.operation_ref === original.operationRef &&
      proposal.effect === "create_booking" &&
      proposal.status === "consumed",
    "original proposal",
  );
  const answer = one(rows.confirmations, "confirmation");
  ok(
    answer.confirmation_id?.trim() &&
      answer.confirmation_id === order.customer_confirmation_id &&
      answer.voice_session_id === session.sid &&
      answer.intent_id === original.intentId &&
      answer.proposal_id === proposal.proposal_id &&
      answer.action === "create_booking" &&
      answer.decision === "confirm" &&
      answer.state === "consumed",
    "original confirmation",
  );
  const audit = one(rows.audits, "booking audit");
  ok(
    audit.command_id === receipt.command_id &&
      audit.order_id === originalOrderId &&
      audit.operation_ref === original.operationRef &&
      audit.intent_id === original.intentId &&
      audit.confirmation_id === answer.confirmation_id &&
      audit.brand_id === session.brandId &&
      audit.resource_scope_id === current.resource_scope_id &&
      audit.call_id === session.callId,
    "original booking audit",
  );

  return {
    original: { current, order, link, proposal, answer, audit },
    intents,
    receipts,
    events: verifyEvents(keys, rows),
  };
}

/**
 * VOICE-W7-REBOOK-PG-20261212: start with one just-created taxi (v1).
 * Take the session and original proposal from the journey, booking_ref
 * from its confirmation and originalProductCode from the test scenario.
 * Call readPreflightSnapshot(h.read(), keys) on each side of the real
 * cross-product preview. Assert the tool rejection separately. Preserved
 * state alone cannot demonstrate that an attempt was made.
 */
export function assertPreflightPreserved(
  keys: PreflightKeys,
  before: PreflightRows,
  after: PreflightRows,
) {
  ok(before !== after, "reused snapshot");
  const { session, original, originalOrderId, originalProductCode } = keys;
  for (const id of [
    session.sid,
    session.callId,
    session.brandId,
    original.intentId,
    original.operationRef,
    originalOrderId,
    originalProductCode,
  ])
    ok(id?.trim(), "missing original identity");

  const first = verifySnapshot(keys, before);
  const second = verifySnapshot(keys, after);
  deepStrictEqual(second.original, first.original, "original evidence changed");
  for (const table of ["intents", "receipts", "events"] as const) {
    for (const [id, row] of first[table])
      deepStrictEqual(
        second[table].get(id),
        row,
        `${table} row lost or changed`,
      );
  }
}
