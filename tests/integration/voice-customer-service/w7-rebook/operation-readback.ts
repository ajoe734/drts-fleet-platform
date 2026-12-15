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
    operation_ref: string;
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
    SELECT order_id, call_id, voice_intent_id, status, aggregate_version,
           record->>'serviceProductCode' AS service_product_code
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
    WHERE voice_session_id = $1 AND operation_ref = $6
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
