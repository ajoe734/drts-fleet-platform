import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import type { Pool } from "pg";
import { computePayloadHash } from "../../../../apps/api/src/common/idempotency/canonical-json";
import type { VoiceApplicationEventRecord } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { syncRebookFollowupAfterCreation } from "../../../../apps/api/src/modules/voice-booking/rebooking/followup-transaction";
import {
  assertRebookOperationProjections,
  type RebookProjectionObservation,
} from "./operation-projection";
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
  SELECT application_event_id, event_ref, voice_session_id, event_sequence::text AS event_sequence,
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
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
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

const noIntake = { formalCaseAccepted: false, caseIntakeStatus: "not_created" };

function assertNewEvent(
  keys: RebookFollowupKeys,
  observation: RebookFollowupObservation,
  event: VoiceApplicationEventRecord,
  opening: VoiceApplicationEventRecord | null,
) {
  const { executionRef, expected, cancellation, replacement } = observation;
  const { applicationEventId, eventSequence, occurredAt, createdAt } = event;
  ok(
    applicationEventId?.trim() &&
      applicationEventId.trim() === applicationEventId,
    "invalid event id",
  );
  ok(
    Number.isSafeInteger(eventSequence) && eventSequence > 0,
    "event sequence",
  );
  for (const timestamp of [occurredAt, createdAt])
    strictEqual(
      new Date(timestamp).toISOString(),
      timestamp,
      "event timestamp",
    );

  const followupKey = trackingKey(keys);
  const status = opening ? "resolved" : "pending";
  if (opening) {
    ok(eventSequence > opening.eventSequence, "resolution before opening");
    ok(applicationEventId !== opening.applicationEventId, "reused event id");
  }
  deepStrictEqual(
    event,
    {
      applicationEventId,
      eventSequence,
      occurredAt,
      createdAt,
      voiceSessionId: keys.session.sid,
      eventRef: `${followupKey}_${opening ? "resolved" : "opened"}`,
      eventType: `rebook_followup_${status}`,
      taskRef: keys.taskRef,
      operationRef: keys.replacement.operationRef,
      resourceVersion: String(keys.originalVersion),
      handoffRef: null,
      // #4118 drops an overlength execution reference instead of truncating it.
      causationRef: opening
        ? opening.eventRef
        : executionRef.length <= 120
          ? executionRef
          : null,
      publicProjection: {
        schemaVersion: 1,
        followupKey,
        followupStatus: status,
        ...noIntake,
        brandId: keys.session.brandId,
        attemptRef: keys.attemptRef,
        bookingRef: keys.originalOrderId,
        replacementOrderId:
          expected.state === "succeeded" ? expected.orderId : null,
        cancelOperationRef: keys.cancellation.operationRef,
        createOperationRef: keys.replacement.operationRef,
        cancellation,
        creation: replacement,
        ...(opening ? { resolvedFromEventRef: opening.eventRef } : {}),
      },
    },
    `unexpected ${status} event`,
  );
}

function assertReply(
  keys: RebookFollowupKeys,
  observation: RebookFollowupObservation,
  pendingEvent: VoiceApplicationEventRecord | null,
  resolvedEvent: VoiceApplicationEventRecord | null,
  eventAction: "recorded" | "reused" | "none",
) {
  const { result, expected } = observation;
  const succeeded = expected.state === "succeeded";
  deepStrictEqual(
    result.progress,
    {
      kind: succeeded ? "resolved" : "pending",
      needsFollowup: !succeeded,
      followupKey: trackingKey(keys),
      ...noIntake,
      attempt: {
        voiceSessionId: keys.session.sid,
        callId: keys.session.callId,
        brandId: keys.session.brandId,
        taskRef: keys.taskRef,
        attemptRef: keys.attemptRef,
        bookingRef: keys.originalOrderId,
        originalVersion: keys.originalVersion,
        cancelIntentId: keys.cancellation.intentId,
        createIntentId: keys.replacement.intentId,
        replacementOrderId: succeeded ? expected.orderId : null,
      },
      cancellation: observation.cancellation,
      creation: observation.replacement,
      pendingEvent,
      resolvedEvent,
      eventAction,
    },
    "progress contradicts durable evidence",
  );

  const cancellation = "原訂單已取消。";
  const creation = succeeded
    ? "新訂單已建立。"
    : expected.state === "drafting"
      ? "新訂單的建立結果待確認。"
      : expected.source === "command_receipt"
        ? "建立新訂單的請求被拒絕。"
        : "新訂單建立失敗。";
  const followup = succeeded
    ? resolvedEvent
      ? "後續追蹤已完成。"
      : "已有追蹤紀錄，是否完成追蹤仍待確認。"
    : pendingEvent
      ? "已登記後續追蹤。"
      : "是否已登記後續追蹤仍待確認。";
  deepStrictEqual(
    result.response,
    {
      cancellation,
      creation,
      followup,
      message: cancellation + creation + followup,
    },
    "reply contradicts durable evidence",
  );
}

/**
 * VOICE-W7-REBOOK-PG-20261212, w7-r03-rebook.integration.test.ts:
 * start at the first partial result on an isolated journey. Capture keys from
 * the verified proposals before confirmation. After each call combine a fresh
 * readRebookFollowupSnapshot(h.read(), keys) with #4104's two repository
 * views, independent tool outcome and #4118's actual { progress, response }.
 * Select entry from the exercised path, never the returned eventAction:
 * sync must persist, read (also recovery after rollback) cannot append, and
 * lost_ack represents an independently injected loss after successful COMMIT.
 * Only a rolled-back draft can later bind an order in this same-key sequence.
 */
export function assertRebookFollowupSequence(
  keys: RebookFollowupKeys,
  observations: readonly RebookFollowupObservation[],
) {
  const first = observations[0];
  ok(first, "missing partial result");
  assertRebookOperationProjections(
    keys,
    observations.length === 1 ? first : observations,
  );
  const original = first.rows.orders.find(
    (order) => order.order_id === keys.originalOrderId,
  );
  ok(
    original && original.aggregate_version === keys.originalVersion + 1,
    "preflight version",
  );
  ok(
    /^task_rebook_\S+$/.test(keys.taskRef) && keys.taskRef.length <= 120,
    "task reference",
  );
  ok(/^rebook_\S+$/.test(keys.attemptRef), "attempt reference");
  ok(keys.cancellation.operationRef.length <= 120, "cancel reference");
  ok(keys.replacement.operationRef.length <= 120, "create reference");
  strictEqual(
    keys.cancellation.operationRef,
    `op_cancel_${keys.attemptRef}`,
    "cancel operation",
  );
  strictEqual(
    keys.replacement.operationRef,
    `op_new_${keys.attemptRef}`,
    "create operation",
  );

  let pending: VoiceApplicationEventRecord | null = null;
  let resolved: VoiceApplicationEventRecord | null = null;
  const snapshots = new Set<VoiceApplicationEventRecord[]>();
  for (const observation of observations) {
    const {
      followups,
      entry,
      expected,
      cancellation,
      replacement,
      executionRef,
    } = observation;
    ok(!snapshots.has(followups), "reused follow-up snapshot");
    snapshots.add(followups);
    strictEqual(cancellation?.taskRef, keys.taskRef, "cancel task");
    if (replacement)
      strictEqual(replacement.taskRef, keys.taskRef, "create task");
    const success = expected.state === "succeeded";
    if (success) {
      ok(pending, "success without an observed pending event");
      const order = observation.rows.orders.find(
        (row) => row.order_id === expected.orderId,
      );
      ok(
        original.service_product_code &&
          order?.service_product_code &&
          order.service_product_code !== original.service_product_code,
        "replacement product",
      );
    }

    // Determine the entire expected set before looking at the returned rows.
    const append: boolean = entry !== "read" && !(success ? resolved : pending);
    const priorCount: number = resolved ? 2 : pending ? 1 : 0;
    strictEqual(
      followups.length,
      priorCount + Number(append),
      "unexpected follow-up count",
    );
    const opening = followups.find(
      (e) => e.eventType === "rebook_followup_pending",
    );
    const closing = followups.find(
      (e) => e.eventType === "rebook_followup_resolved",
    );
    if (pending)
      deepStrictEqual(opening, pending, "pending event lost or changed");
    if (resolved)
      deepStrictEqual(closing, resolved, "resolved event lost or changed");
    if (append) {
      const event = success ? closing : opening;
      ok(event, "missing expected follow-up event");
      ok(
        executionRef?.trim() && executionRef.trim() === executionRef,
        "execution reference",
      );
      assertNewEvent(keys, observation, event, pending);
      if (success) resolved = event;
      else pending = event;
    }
    const action = entry !== "sync" ? "none" : append ? "recorded" : "reused";
    assertReply(keys, observation, pending, resolved, action);
  }
}
