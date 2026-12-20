import { ok, strictEqual } from "node:assert/strict";
import type {
  BookingQualification,
  BookingRequirements,
} from "@drts/contracts";
import type { Pool } from "pg";
import {
  classifyRebookOperations,
  readRebookOperations,
  type RebookKeys,
} from "./operation-readback";

type ReplacementRow = {
  order_id: string;
  call_id: string | null;
  voice_intent_id: string | null;
  service_product_code: string | null;
  runtime_profile_code: string | null;
  timing_mode: string | null;
  record_order_id: string | null;
  record_session_id: string | null;
  record_brand_id: string | null;
  record_scope_id: string | null;
  record_product: string | null;
  record_profile: string | null;
  record_timing: string | null;
  qualification: BookingQualification | null;
  requirements: BookingRequirements | null;
};

// insertVoiceOrder writes the V0056 columns separately from the JSONB
// snapshot read by findOrderById. V0088 generates call_id and voice_intent_id
// from that record. Keep either side of a broken link and preserve JSON types.
const replacementSql = `
  SELECT order_id, call_id, voice_intent_id, service_product_code,
         runtime_profile_code, timing_mode,
         record->'orderId' AS record_order_id,
         record#>'{bookingActor,voiceSessionId}' AS record_session_id,
         record->'brandId' AS record_brand_id,
         record->'resourceScopeId' AS record_scope_id,
         record->'serviceProductCode' AS record_product,
         record->'runtimeProfileCode' AS record_profile,
         record->'timingMode' AS record_timing,
         record->'bookingQualification' AS qualification,
         record->'bookingRequirements' AS requirements
  FROM ops.phase1_owned_orders
  WHERE order_id = $1 OR voice_intent_id = $2::uuid OR record->>'orderId' = $1`;

/** After each successful confirmation or replay, read both sets on the same
 * independent checkout. The cancelled order must never supply the details. */
export async function readReplacementSnapshot(
  pool: Pick<Pool, "connect">,
  keys: RebookKeys,
) {
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const rows = await readRebookOperations(client, keys);
    const outcome = classifyRebookOperations(keys, rows);
    ok(outcome.state === "succeeded", "missing verified replacement");
    const result = await client.query<ReplacementRow>(replacementSql, [
      outcome.orderId,
      keys.replacement.intentId,
    ]);
    strictEqual(result.rows.length, 1, "expected one replacement record");
    await client.query("COMMIT");
    committed = true;
    return { rows, detail: result.rows[0]! };
  } finally {
    client.release(!committed);
  }
}
