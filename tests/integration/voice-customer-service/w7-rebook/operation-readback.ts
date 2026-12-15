import { deepStrictEqual } from "node:assert/strict";

/** VOICE-W7-REBOOK-PG-20261212: read after each attempt on a fresh journey
 * call (original booking, cancellation, replacement). Pass h.read() and the
 * proposal identities captured before confirmation. Keep the returned rows
 * alongside the public tool responses in the hosted test's observations. */
type Operation = { intentId: string; operationRef: string };

export type RebookKeys = {
  session: { sid: string; callId: string; brandId: string };
  original: Operation;
  originalOrderId: string;
  cancellation: Operation;
  replacement: Operation;
};

type SessionRow = { voice_session_id: string; call_id: string };
type IntentRow = {
  voice_session_id: string;
  intent_id: string;
  operation_ref: string;
  action: string;
  effect: string;
  status: string;
  bound_order_id: string | null;
  target_resource_type: string | null;
  target_resource_ref: string | null;
};

export type RebookRows = {
  sessions: (SessionRow & { brand_id: string })[];
  intents: IntentRow[];
  receipts: {
    command_id: string;
    brand_id: string;
    call_id: string;
    intent_id: string;
    action: string;
    status: string;
    order_id: string | null;
    error_code: string | null;
    result_version: number;
  }[];
  orders: {
    order_id: string;
    call_id: string | null;
    voice_intent_id: string | null;
    status: string;
    record_order_id: string | null;
    record_status: string | null;
    record_voice_session_id: string | null;
    aggregate_version: number;
    service_product_code: string | null;
  }[];
  links: (SessionRow & {
    link_id: string;
    intent_id: string | null;
    resource_type: string;
    resource_ref: string;
    ownership_source: string;
  })[];
  audits: {
    command_id: string;
    order_id: string;
    intent_id: string;
    operation_ref: string;
    call_id: string;
  }[];
  events: {
    voice_session_id: string;
    operation_ref: string | null;
    event_type: string;
    public_projection: Record<string, unknown>;
  }[];
};

// One statement gives all sets the same snapshot. Aggregate each independently:
// joining only matching effects could hide a stray order, and a fan-out join
// could manufacture duplicates. Include both sides of a broken call/intent
// association, even when a receipt is missing. Leave unrelated follow-up
// resources (e.g. a customer case with its own intent) to the parent test.
const readbackSql = `
  WITH sessions AS (
    SELECT s.voice_session_id, s.call_id, scope.brand_id
    FROM voice.session s
    JOIN voice.resource_scope scope ON scope.scope_id = s.resource_scope_id
    WHERE s.voice_session_id = $1
  ), intents AS (
    SELECT voice_session_id, intent_id, operation_ref, action, effect, status,
           bound_order_id, target_resource_type, target_resource_ref
    FROM voice.intent
    WHERE voice_session_id = $1 AND operation_ref = ANY($2::varchar[])
  ), orders AS (
    SELECT order_id, call_id, voice_intent_id, status, aggregate_version, service_product_code,
           record->>'orderId' AS record_order_id,
           record->>'status' AS record_status,
           record#>>'{bookingActor,voiceSessionId}' AS record_voice_session_id
    FROM ops.phase1_owned_orders
    WHERE call_id = $4 OR voice_intent_id = ANY($3::uuid[]) OR order_id = $5
  ), receipts AS (
    SELECT command_id, brand_id, call_id, intent_id, action, status,
           order_id, error_code, result_version
    FROM voice.command_receipt
    WHERE call_id = $4 OR intent_id = ANY($3::uuid[])
       OR order_id IN (SELECT order_id FROM orders)
  ), links AS (
    SELECT link_id, voice_session_id, call_id, intent_id,
           resource_type, resource_ref, ownership_source
    FROM voice.call_resource_link
    WHERE intent_id = ANY($3::uuid[])
       OR (resource_type = 'order' AND (voice_session_id = $1 OR call_id = $4
           OR resource_ref IN (SELECT order_id FROM orders)))
  ), audits AS (
    SELECT command_id, order_id, record->>'intentId' AS intent_id,
           record->>'operationRef' AS operation_ref, record->>'callId' AS call_id
    FROM voice.booking_audit_intent
    WHERE command_id IN (SELECT command_id FROM receipts)
       OR order_id IN (SELECT order_id FROM orders) OR record->>'callId' = $4
  ), events AS (
    SELECT voice_session_id, operation_ref, event_type, public_projection
    FROM voice.application_event
    WHERE voice_session_id = $1
      AND (operation_ref = $6 OR public_projection->>'operation_ref' = $6)
      AND event_type IN ('create_booking_completed', 'create_booking_failed')
  )
  SELECT (SELECT COALESCE(jsonb_agg(s), '[]') FROM sessions s) AS sessions,
         (SELECT COALESCE(jsonb_agg(i), '[]') FROM intents i) AS intents,
         (SELECT COALESCE(jsonb_agg(r), '[]') FROM receipts r) AS receipts,
         (SELECT COALESCE(jsonb_agg(o), '[]') FROM orders o) AS orders,
         (SELECT COALESCE(jsonb_agg(l), '[]') FROM links l) AS links,
         (SELECT COALESCE(jsonb_agg(a), '[]') FROM audits a) AS audits,
         (SELECT COALESCE(jsonb_agg(e), '[]') FROM events e) AS events`;

export async function readRebookOperations(
  db: {
    query(sql: string, values: unknown[]): Promise<{ rows: RebookRows[] }>;
  },
  keys: RebookKeys,
): Promise<RebookRows> {
  const operations = [keys.original, keys.cancellation, keys.replacement];
  const { rows } = await db.query(readbackSql, [
    keys.session.sid,
    operations.map((op) => op.operationRef),
    operations.map((op) => op.intentId),
    keys.session.callId,
    keys.originalOrderId,
    keys.replacement.operationRef,
  ]);
  if (rows.length !== 1 || !rows[0]) {
    throw new Error(`Expected one rebook snapshot, received ${rows.length}`);
  }
  return rows[0];
}

type RebookOutcome =
  | { state: "succeeded"; orderId: string }
  | {
      state: "failed";
      source: "command_receipt" | "application_event";
      errorCode: string;
    }
  | { state: "drafting" };

function insufficient(reason: string) {
  return { state: "insufficient", reason } as const;
}

function only<T>(rows: T[], matches: (row: T) => boolean) {
  const found = rows.filter(matches);
  return found.length === 1 ? found[0] : undefined;
}

function distinctIds(ids: string[]) {
  return ids.every((id) => id?.trim()) && new Set(ids).size === ids.length;
}

/** The cancellation upsert preserves the original create intent on the link
 * (VoiceBookingRepository.upsertCallResourceLink). Neither the original order
 * nor its physical receipt belongs to the cancellation intent. */
function matchesCreation(
  rows: RebookRows,
  intent: IntentRow,
  orderId: string,
  cancelled: boolean,
) {
  const receipt = only(rows.receipts, (r) => r.intent_id === intent.intent_id);
  const order = only(
    rows.orders,
    (o) => o.voice_intent_id === intent.intent_id,
  );
  const link = only(rows.links, (l) => l.intent_id === intent.intent_id);
  const audit = only(rows.audits, (a) => a.intent_id === intent.intent_id);
  return (
    intent.status === "committed" &&
    intent.bound_order_id === orderId &&
    intent.target_resource_ref === orderId &&
    (intent.target_resource_type === null ||
      intent.target_resource_type === "order") &&
    receipt?.status === "succeeded" &&
    // Both journey confirmations insert succeeded at v1. Replay reuses it.
    receipt.result_version === 1 &&
    receipt.order_id === orderId &&
    receipt.error_code === null &&
    order?.order_id === orderId &&
    order.status === (cancelled ? "cancelled" : "created") &&
    // findOrderById reads record. V0088 only reports status drift.
    order.record_order_id === orderId &&
    order.record_status === order.status &&
    order.record_voice_session_id === intent.voice_session_id &&
    order.aggregate_version === (cancelled ? 2 : 1) &&
    link?.resource_type === "order" &&
    link.resource_ref === orderId &&
    link.ownership_source === "receipt_bound" &&
    audit?.command_id === receipt.command_id &&
    audit.order_id === orderId &&
    audit.operation_ref === intent.operation_ref
  );
}

/** Examine the whole isolated call, including effects under a different intent
 * on retry. A clean draft describes durable state only. The caller must still
 * demonstrate the failed attempt and rollback in the hosted test. */
export function classifyRebookOperations(
  keys: RebookKeys,
  rows: RebookRows,
): RebookOutcome | ReturnType<typeof insufficient> {
  const {
    session: { sid, callId, brandId },
    originalOrderId,
    replacement,
  } = keys;
  const ops = [keys.original, keys.cancellation, replacement];
  if (
    !distinctIds(ops.map((op) => op.operationRef)) ||
    !distinctIds(ops.map((op) => op.intentId)) ||
    !sid?.trim() ||
    !callId?.trim() ||
    !brandId?.trim() ||
    !originalOrderId?.trim() ||
    rows.sessions.length !== 1 ||
    !rows.sessions.every(
      (s) =>
        s.voice_session_id === sid &&
        s.call_id === callId &&
        s.brand_id === brandId,
    )
  )
    return insufficient("session or operation identities");

  function intentFor(op: Operation, action: string, effect: string) {
    return only(
      rows.intents,
      (i) =>
        i.voice_session_id === sid &&
        i.intent_id === op.intentId &&
        i.operation_ref === op.operationRef &&
        i.action === action &&
        i.effect === effect,
    );
  }
  const original = intentFor(
    keys.original,
    "create_owned_order",
    "create_booking",
  );
  const cancel = intentFor(
    keys.cancellation,
    "cancel_booking",
    "cancel_booking",
  );
  const create = intentFor(replacement, "create_owned_order", "create_booking");
  if (rows.intents.length !== 3 || !original || !cancel || !create)
    return insufficient("missing, duplicate or mismatched intent");
  if (
    cancel.status !== "committed" ||
    cancel.target_resource_type !== "order" ||
    cancel.target_resource_ref !== originalOrderId ||
    cancel.bound_order_id !== originalOrderId
  )
    return insufficient("unconfirmed cancellation or wrong target");

  if (
    !rows.receipts.every(
      (r) =>
        r.call_id === callId &&
        r.brand_id === brandId &&
        r.action === "create_owned_order",
    ) ||
    !rows.orders.every((o) => o.call_id === callId) ||
    !rows.links.every(
      (l) => l.voice_session_id === sid && l.call_id === callId,
    ) ||
    !rows.audits.every((a) => a.call_id === callId) ||
    // Either reference brings the event into scope. Both must agree.
    !rows.events.every(
      (e) =>
        e.voice_session_id === sid &&
        e.operation_ref === replacement.operationRef &&
        e.public_projection?.operation_ref === replacement.operationRef,
    ) ||
    !distinctIds(rows.receipts.map((r) => r.command_id)) ||
    !distinctIds(rows.orders.map((o) => o.order_id)) ||
    !distinctIds(rows.links.map((l) => l.link_id))
  )
    return insufficient("duplicate identity or unrelated effect");

  if (!matchesCreation(rows, original, originalOrderId, true))
    return insufficient("original booking or cancellation did not persist");

  const created = create.status === "committed";
  const count = created ? 2 : 1;
  const receipt = only(rows.receipts, (r) => r.intent_id === create.intent_id);
  if (
    rows.orders.length !== count ||
    rows.links.length !== count ||
    rows.audits.length !== count ||
    rows.receipts.length !== (receipt ? 2 : 1) ||
    rows.events.length > 1
  )
    return insufficient("missing or extra effects on the call");

  const [event] = rows.events;
  const projection = event?.public_projection;
  if (event && projection?.effect !== "create_booking")
    return insufficient("mismatched replacement event");

  if (created) {
    const orderId = create.bound_order_id;
    if (
      !orderId ||
      orderId === originalOrderId ||
      !matchesCreation(rows, create, orderId, false) ||
      event?.event_type !== "create_booking_completed" ||
      projection?.booking_ref !== orderId ||
      projection.status !== "created" ||
      projection.error_code != null ||
      projection.receipt_status !== "succeeded"
    )
      return insufficient("incomplete replacement commit");
    return { state: "succeeded", orderId };
  }

  if (
    create.bound_order_id !== null ||
    create.target_resource_ref !== null ||
    create.target_resource_type !== null
  )
    return insufficient("uncommitted replacement has a resource");

  // The command runner rejects an accepted command. A confirmed proposal
  // rejected by VoiceDomainToolPorts instead records a failed intent and
  // application event outside the rolled-back transaction. Both writes are
  // best effort, so a lone failed intent/event cannot prove this outcome.
  if (
    create.status === "rejected" &&
    receipt?.status === "rejected" &&
    // Only the runner rejects, advancing pending v1 once.
    receipt.result_version === 2 &&
    receipt.order_id === null &&
    receipt.error_code?.trim() &&
    !event
  )
    return {
      state: "failed",
      source: "command_receipt",
      errorCode: receipt.error_code,
    };
  if (
    create.status === "failed" &&
    !receipt &&
    event?.event_type === "create_booking_failed" &&
    projection?.receipt_status === "failed" &&
    (projection.status == null || projection.status === "failed") &&
    typeof projection.error_code === "string" &&
    projection.error_code.trim() &&
    projection.booking_ref == null
  )
    return {
      state: "failed",
      source: "application_event",
      errorCode: projection.error_code,
    };
  if (create.status === "drafting" && !receipt && !event)
    return { state: "drafting" };
  return insufficient("indeterminate replacement outcome");
}

/** Compare to the independently observed response (including booking_ref on
 * success). An insufficient snapshot is never an acceptable assertion. */
export function assertRebookOperations(
  keys: RebookKeys,
  rows: RebookRows,
  expected: RebookOutcome,
) {
  deepStrictEqual(classifyRebookOperations(keys, rows), expected);
}
