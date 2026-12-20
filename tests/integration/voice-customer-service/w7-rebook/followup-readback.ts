import type { Pool } from "pg";
import { computePayloadHash } from "../../../../apps/api/src/common/idempotency/canonical-json";
import type { VoiceApplicationEventRecord } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { syncRebookFollowupAfterCreation } from "../../../../apps/api/src/modules/voice-booking/rebooking/followup-transaction";
import { type RebookProjectionObservation } from "./operation-projection";
import { readRebookOperations, type RebookKeys } from "./operation-readback";

export type RebookFollowupKeys = RebookKeys & {
  taskRef: string;
  attemptRef: string;
  originalVersion: number;
};

// Use only the preflight and journey identities for the policy's stable key.
// Neither the returned progress nor an event can supply its own lookup key.
function trackingKey(keys: RebookFollowupKeys) {
  const { brandId, callId, sid } = keys.session;
  return `rebook_followup_${computePayloadHash([
    brandId,
    callId,
    sid,
    keys.taskRef,
    keys.attemptRef,
    keys.originalOrderId,
  ])}`;
}

// V0147. Keep stray rows on the isolated call and rows attached to these
// operations in another session. Filtering on a correct projection, joining
// through a receipt or selecting only one row would hide corrupt evidence.
const followupSql = `
  SELECT application_event_id, event_ref, voice_session_id, event_sequence::text,
         task_ref, operation_ref, handoff_ref, resource_version, causation_ref,
         event_type, public_projection, occurred_at, created_at
  FROM voice.application_event
  WHERE event_ref = ANY($5::varchar[])
     OR public_projection->>'followupKey' = $4
     OR ((event_type IN ('rebook_followup_pending', 'rebook_followup_resolved')
          OR starts_with(event_ref, 'rebook_followup_')
          OR public_projection ? 'followupKey')
         AND (voice_session_id = $1 OR operation_ref = ANY($2::varchar[])
              OR public_projection->>'attemptRef' = $3
              OR public_projection->>'cancelOperationRef' = ANY($2::varchar[])
              OR public_projection->>'createOperationRef' = ANY($2::varchar[])
              OR causation_ref = ANY($5::varchar[])
              OR public_projection->>'resolvedFromEventRef' = ANY($5::varchar[])))`;

type EventRow = {
  application_event_id: string;
  event_ref: string;
  voice_session_id: string;
  event_sequence: string;
  task_ref: string | null;
  operation_ref: string | null;
  handoff_ref: string | null;
  resource_version: string | null;
  causation_ref: string | null;
  event_type: string;
  public_projection: Record<string, unknown>;
  occurred_at: Date;
  created_at: Date;
};

function eventRecord(row: EventRow): VoiceApplicationEventRecord {
  return {
    applicationEventId: row.application_event_id,
    eventRef: row.event_ref,
    voiceSessionId: row.voice_session_id,
    eventSequence: Number(row.event_sequence),
    taskRef: row.task_ref,
    operationRef: row.operation_ref,
    handoffRef: row.handoff_ref,
    resourceVersion: row.resource_version,
    causationRef: row.causation_ref,
    eventType: row.event_type,
    publicProjection: row.public_projection,
    occurredAt: row.occurred_at.toISOString(),
    createdAt: row.created_at.toISOString(),
  };
}

/** Check out a separate client from h.read() after the writer settles.
 * Both SELECTs see the same committed snapshot, even on reconnect. */
export async function readRebookFollowupSnapshot(
  pool: Pick<Pool, "connect">,
  keys: RebookFollowupKeys,
) {
  const key = trackingKey(keys);
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const rows = await readRebookOperations(client, keys);
    const result = await client.query<EventRow>(followupSql, [
      keys.session.sid,
      [keys.cancellation.operationRef, keys.replacement.operationRef],
      keys.attemptRef,
      key,
      [`${key}_opened`, `${key}_resolved`],
    ]);
    const followups = result.rows.map(eventRecord);
    await client.query("COMMIT");
    committed = true;
    return { rows, followups };
  } finally {
    // Discard the checkout on failure so no open transaction can be reused.
    client.release(!committed);
  }
}

export type RebookFollowupObservation = RebookProjectionObservation & {
  followups: VoiceApplicationEventRecord[];
  result: Awaited<ReturnType<typeof syncRebookFollowupAfterCreation>>;
  entry: "sync" | "read" | "lost_ack";
  executionRef: string;
};
