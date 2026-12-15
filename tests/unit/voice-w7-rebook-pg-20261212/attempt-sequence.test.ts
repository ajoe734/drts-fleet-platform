import { describe, expect, it } from "vitest";
import { assertRebookAttemptSequence } from "../../integration/voice-customer-service/w7-rebook/attempt-sequence";
import {
  assertRebookOperations,
  type RebookKeys,
  type RebookRows,
} from "../../integration/voice-customer-service/w7-rebook/operation-readback";

const journey: RebookKeys = {
  session: { sid: "session", callId: "call", brandId: "brand" },
  original: { intentId: "original", operationRef: "op-original" },
  originalOrderId: "old",
  cancellation: { intentId: "cancel", operationRef: "op-cancel" },
  replacement: { intentId: "replace", operationRef: "op-replace" },
};

// Independent synthetic readbacks. Product codes here only test preservation.
function attempt(
  status: "drafting" | "committed",
  keys = journey,
  newOrderId = "new",
) {
  const { original, cancellation, replacement, originalOrderId } = keys;
  const {
    sid: voice_session_id,
    callId: call_id,
    brandId: brand_id,
  } = keys.session;
  const session = { voice_session_id, call_id };
  const rows: RebookRows = {
    sessions: [{ ...session, brand_id }],
    intents: [
      {
        voice_session_id,
        intent_id: cancellation.intentId,
        operation_ref: cancellation.operationRef,
        action: "cancel_booking",
        effect: "cancel_booking",
        status: "committed",
        target_resource_type: "order",
        target_resource_ref: originalOrderId,
        bound_order_id: originalOrderId,
      },
    ],
    orders: [],
    receipts: [],
    links: [],
    audits: [],
    events: [],
  };
  const action = "create_owned_order";
  const effect = "create_booking";
  for (const op of [original, replacement]) {
    const cancelled = op === original;
    const { intentId: intent_id, operationRef: operation_ref } = op;
    const order_id = cancelled
      ? originalOrderId
      : status === "committed"
        ? newOrderId
        : null;
    rows.intents.push({
      voice_session_id,
      intent_id,
      operation_ref,
      action,
      effect,
      status: cancelled ? "committed" : status,
      target_resource_type: null,
      target_resource_ref: order_id,
      bound_order_id: order_id,
    });
    if (!order_id) continue;
    const command_id = `cmd-${intent_id}`;
    const orderStatus = cancelled ? "cancelled" : "created";
    rows.orders.push({
      order_id,
      call_id,
      voice_intent_id: intent_id,
      status: orderStatus,
      record_status: orderStatus,
      record_order_id: order_id,
      record_voice_session_id: voice_session_id,
      aggregate_version: cancelled ? 2 : 1,
      service_product_code: cancelled ? "taxi_realtime" : "taxi_reservation",
    });
    rows.receipts.push({
      command_id,
      brand_id,
      call_id,
      intent_id,
      action,
      status: "succeeded",
      order_id,
      error_code: null,
      result_version: 1,
    });
    rows.audits.push({
      command_id,
      order_id,
      intent_id,
      operation_ref,
      call_id,
    });
    rows.links.push({
      ...session,
      link_id: `link-${intent_id}`,
      intent_id,
      resource_type: "order",
      resource_ref: order_id,
      ownership_source: "receipt_bound",
    });
  }
  if (status === "committed") {
    const operation_ref = replacement.operationRef;
    rows.events.push({
      voice_session_id,
      operation_ref,
      event_type: "create_booking_completed",
      public_projection: {
        effect,
        operation_ref,
        receipt_status: "succeeded",
        status: "created",
        booking_ref: newOrderId,
      },
    });
    return {
      rows,
      expected: { state: "succeeded", orderId: newOrderId } as const,
    };
  }
  return { rows, expected: { state: "drafting" } as const };
}

describe("VA-B11 independent rebook attempts", () => {
  it("detects a coordinated command and audit swap on the cancelled order", () => {
    const draft = attempt("drafting");
    const retry = attempt("committed");
    // Cancellation is an intent projection. The physical command on the
    // cancelled order belongs to its original creation.
    retry.rows.receipts[0]!.command_id = "other-command";
    retry.rows.audits[0]!.command_id = "other-command";
    for (const { rows, expected } of [draft, retry])
      assertRebookOperations(journey, rows, expected);
    expect(() => assertRebookAttemptSequence(journey, [draft, retry])).toThrow(
      "attempt 2: receipts",
    );
  });

  it("detects a different rebooking that leaves all counts unchanged", () => {
    const success = attempt("committed");
    const replay = attempt("committed", journey, "another");
    for (const { rows, expected } of [success, replay])
      assertRebookOperations(journey, rows, expected);
    expect(() =>
      assertRebookAttemptSequence(journey, [success, replay]),
    ).toThrow("attempt 2:");
  });
});
