import { describe, expect, it } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  assertRebookOperationProjections,
  type RebookProjectionObservation,
} from "../../integration/voice-customer-service/w7-rebook/operation-projection";
import type {
  RebookKeys,
  RebookRows,
} from "../../integration/voice-customer-service/w7-rebook/operation-readback";

const keys = {
  session: { sid: "session", callId: "call", brandId: "brand" },
  taskRef: "task_rebook_1",
  attemptRef: "rebook_1",
  originalVersion: 1,
  originalOrderId: "old",
  original: { intentId: "original", operationRef: "op-original" },
  cancellation: { intentId: "cancel", operationRef: "op_cancel_rebook_1" },
  replacement: { intentId: "create", operationRef: "op_new_rebook_1" },
};
const session = {
  voice_session_id: keys.session.sid,
  call_id: keys.session.callId,
};
const at = "2026-12-12T01:00:00.000Z";
const outcomes = {
  failed: {
    state: "failed",
    source: "application_event",
    errorCode: "ORDER_VERSION_CHANGED",
  },
  drafting: { state: "drafting" },
  committed: { state: "succeeded", orderId: "new" },
} as const;

// Synthetic inputs to the existing independent operation checks. The original
// create owns the only command after cancellation and a failed replacement.
function operations(status: keyof typeof outcomes): RebookRows {
  const rows: RebookRows = {
    sessions: [{ ...session, brand_id: keys.session.brandId }],
    intents: [
      {
        voice_session_id: session.voice_session_id,
        intent_id: keys.cancellation.intentId,
        operation_ref: keys.cancellation.operationRef,
        action: "cancel_booking",
        effect: "cancel_booking",
        status: "committed",
        target_resource_type: "order",
        target_resource_ref: "old",
        bound_order_id: "old",
      },
    ],
    receipts: [],
    orders: [],
    links: [],
    audits: [],
    events: [],
  };
  const action = "create_owned_order";
  const effect = "create_booking";
  for (const op of [keys.original, keys.replacement]) {
    const { intentId: intent_id, operationRef: operation_ref } = op;
    const original = op === keys.original;
    const order_id = original ? "old" : status === "committed" ? "new" : null;
    rows.intents.push({
      voice_session_id: session.voice_session_id,
      intent_id,
      operation_ref,
      action,
      effect,
      status: original ? "committed" : status,
      target_resource_type: null,
      target_resource_ref: order_id,
      bound_order_id: order_id,
    });
    if (!order_id) continue;
    const command_id = "cmd-" + intent_id;
    const orderStatus = original ? "cancelled" : "created";
    rows.orders.push({
      order_id,
      voice_intent_id: intent_id,
      call_id: session.call_id,
      status: orderStatus,
      record_status: orderStatus,
      record_order_id: order_id,
      record_voice_session_id: session.voice_session_id,
      aggregate_version: original ? 2 : 1,
      service_product_code: original ? "taxi_realtime" : "taxi_reservation",
    });
    rows.receipts.push({
      command_id,
      intent_id,
      action,
      order_id,
      brand_id: keys.session.brandId,
      call_id: session.call_id,
      status: "succeeded",
      result_version: 1,
      error_code: null,
    });
    rows.links.push({
      ...session,
      intent_id,
      link_id: "link-" + intent_id,
      resource_type: "order",
      resource_ref: order_id,
      ownership_source: "receipt_bound",
    });
    rows.audits.push({
      command_id,
      intent_id,
      operation_ref,
      order_id,
      call_id: session.call_id,
    });
  }
  if (status !== "drafting") {
    const operation_ref = keys.replacement.operationRef;
    rows.events.push({
      voice_session_id: session.voice_session_id,
      operation_ref,
      event_type:
        status === "failed"
          ? "create_booking_failed"
          : "create_booking_completed",
      public_projection: {
        operation_ref,
        effect,
        ...(status === "failed"
          ? { receipt_status: "failed", error_code: outcomes.failed.errorCode }
          : {
              receipt_status: "succeeded",
              status: "created",
              booking_ref: "new",
            }),
      },
    });
  }
  return rows;
}

async function attempt(
  status: keyof typeof outcomes,
): Promise<RebookProjectionObservation> {
  const rows = operations(status);
  async function query(_sql: string, [, ref]: unknown[]) {
    const intent = rows.intents.find((i) => i.operation_ref === ref)!;
    const command = rows.receipts.find((r) => r.intent_id === intent.intent_id);
    return {
      rows: [
        {
          ...intent,
          ...command,
          task_ref: keys.taskRef,
          intent_status: intent.status,
          receipt_status: command?.status ?? null,
          intent_updated_at: at,
        },
      ],
    };
  }
  const repo = new VoiceBookingRepository({
    isEnabled: () => true,
    query,
  } as unknown as DatabaseService);
  const read = (op: RebookKeys["cancellation"]) =>
    repo.findOperationReceiptByExecutionRef(keys.session.sid, op.operationRef);
  return {
    rows,
    expected: outcomes[status],
    cancellation: await read(keys.cancellation),
    replacement: await read(keys.replacement),
  };
}

describe("independent rebook follow-up", () => {
  it.each([0, 2])(
    "rejects %i pending rows despite two correct operations",
    async (count) => {
      const observed = {
        ...(await attempt("failed")),
        followups: Array.from({ length: count }, () => ({
          event_type: "rebook_followup_pending",
        })),
      };
      expect(observed.cancellation?.state).toBe("succeeded");
      expect(observed.replacement?.state).toBe("failed");
      expect(() => assertRebookOperationProjections(keys, observed)).toThrow();
    },
  );
});
