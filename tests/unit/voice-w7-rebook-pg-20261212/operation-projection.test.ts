import { describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { assertRebookAttemptSequence } from "../../integration/voice-customer-service/w7-rebook/attempt-sequence";
import { assertRebookOperationProjections } from "../../integration/voice-customer-service/w7-rebook/operation-projection";
import type {
  RebookKeys,
  RebookRows,
} from "../../integration/voice-customer-service/w7-rebook/operation-readback";

const keys: RebookKeys = {
  session: { sid: "session", callId: "call", brandId: "brand" },
  originalOrderId: "old",
  original: { intentId: "first", operationRef: "op-first" },
  cancellation: { intentId: "cancel", operationRef: "op-cancel" },
  replacement: { intentId: "next", operationRef: "op-next" },
};

const session = { voice_session_id: "session", call_id: "call" };
const scope = { ...session, brand_id: "brand" };
const create = { action: "create_owned_order", effect: "create_booking" };

function addBooking(rows: RebookRows, original: boolean) {
  const op = original ? keys.original : keys.replacement;
  const { intentId: intent_id, operationRef: operation_ref } = op;
  const order_id = original ? "old" : "new";
  const status = original ? "cancelled" : "created";
  const command_id = `cmd-${intent_id}`;
  rows.intents.push({
    voice_session_id: session.voice_session_id,
    intent_id,
    operation_ref,
    ...create,
    status: "committed",
    bound_order_id: order_id,
    target_resource_ref: order_id,
    target_resource_type: null,
  });
  rows.orders.push({
    order_id,
    status,
    call_id: session.call_id,
    voice_intent_id: intent_id,
    record_order_id: order_id,
    record_status: status,
    record_voice_session_id: session.voice_session_id,
    aggregate_version: original ? 2 : 1,
    service_product_code: original ? "standard" : "accessible-van",
  });
  rows.receipts.push({
    command_id,
    intent_id,
    brand_id: scope.brand_id,
    call_id: session.call_id,
    action: create.action,
    status: "succeeded",
    order_id,
    error_code: null,
    result_version: 1,
  });
  rows.links.push({
    ...session,
    link_id: `link-${intent_id}`,
    intent_id,
    resource_type: "order",
    resource_ref: order_id,
    ownership_source: "receipt_bound",
  });
  rows.audits.push({
    command_id,
    order_id,
    intent_id,
    operation_ref,
    call_id: session.call_id,
  });
}

// Only the query boundary is synthetic. Use both production repository reads
// so the public projections exercise mapOperationReceiptRow.
async function readPair(rows: RebookRows) {
  const query = vi.fn(async (_sql: string, [sid, ref]: unknown[]) => {
    const intent = rows.intents.find(
      (i) => i.voice_session_id === sid && i.operation_ref === ref,
    )!;
    const command = rows.receipts.find((r) => r.intent_id === intent.intent_id);
    return {
      rows: [
        {
          ...intent,
          ...command,
          intent_status: intent.status,
          receipt_status: command?.status ?? null,
          intent_updated_at: "2026-12-12T01:00:00Z",
        },
      ],
    };
  });
  const repo = new VoiceBookingRepository({
    isEnabled: () => true,
    query,
  } as DatabaseService);
  const read = (ref: string) =>
    repo.findOperationReceiptByExecutionRef(keys.session.sid, ref);
  return {
    cancellation: await read(keys.cancellation.operationRef),
    replacement: await read(keys.replacement.operationRef),
  };
}

async function success() {
  const rows: RebookRows = {
    sessions: [scope],
    intents: [
      {
        voice_session_id: session.voice_session_id,
        intent_id: "cancel",
        operation_ref: "op-cancel",
        action: "cancel_booking",
        effect: "cancel_booking",
        status: "committed",
        bound_order_id: "old",
        target_resource_ref: "old",
        target_resource_type: "order",
      },
    ],
    receipts: [],
    orders: [],
    links: [],
    audits: [],
    events: [
      {
        voice_session_id: session.voice_session_id,
        operation_ref: "op-next",
        event_type: "create_booking_completed",
        public_projection: {
          operation_ref: "op-next",
          effect: create.effect,
          booking_ref: "new",
          status: "created",
          receipt_status: "succeeded",
        },
      },
    ],
  };
  addBooking(rows, true);
  addBooking(rows, false);
  return {
    rows,
    expected: { state: "succeeded", orderId: "new" } as const,
    ...(await readPair(rows)),
  };
}

describe("VA-B11 rebook operation projections", () => {
  it.each(["swapped receipts", "replacement pointing to the original"])(
    "rejects %s despite a consistent SQL sequence",
    async (fault) => {
      const retry = await success();
      const replay = await success();
      if (fault === "swapped receipts")
        [replay.cancellation, replay.replacement] = [
          replay.replacement,
          replay.cancellation,
        ];
      else replay.replacement!.resourceRef = keys.originalOrderId;
      const attempts = [retry, replay];
      assertRebookAttemptSequence(keys, attempts);
      expect(() => assertRebookOperationProjections(keys, attempts)).toThrow(
        "Rebook attempt 2",
      );
    },
  );
});
