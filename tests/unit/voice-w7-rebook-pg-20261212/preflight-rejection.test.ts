import { describe, expect, it } from "vitest";
import {
  assertPreflightPreserved,
  type PreflightKeys,
  type PreflightRows,
} from "../../integration/voice-customer-service/w7-rebook/preflight-preservation";

const keys: PreflightKeys = {
  session: { sid: "session", callId: "call", brandId: "brand" },
  original: { intentId: "first", operationRef: "op-first" },
  originalOrderId: "original",
  originalProductCode: "taxi_realtime",
};

// One fresh journey after the original respond_to_confirmation. Synthetic
// readbacks exercise the assertion only, never the product or a database.
function snapshot(): PreflightRows {
  const session = { voice_session_id: "session", call_id: "call" };
  const operation = {
    voice_session_id: "session",
    intent_id: "first",
    operation_ref: "op-first",
    effect: "create_booking",
  };
  const order = { order_id: "original", call_id: "call" };
  const command = {
    ...order,
    intent_id: "first",
    command_id: "command",
    brand_id: "brand",
  };
  return {
    sessions: [{ ...session, brand_id: "brand", resource_scope_id: "scope" }],
    orders: [
      {
        ...order,
        voice_intent_id: "first",
        status: "created",
        booking_actor_type: "voice_agent",
        customer_confirmation_id: "answer",
        record_brand_id: "brand",
        record_scope_id: "scope",
        qualified_product_code: "taxi_realtime",
        record_order_id: "original",
        record_status: "created",
        record_voice_session_id: "session",
        aggregate_version: 1,
        record_version: 1,
        service_product_code: "taxi_realtime",
        record_product_code: "taxi_realtime",
      },
    ],
    intents: [
      {
        ...operation,
        action: "create_owned_order",
        status: "committed",
        bound_order_id: "original",
        target_resource_type: null,
        target_resource_ref: "original",
      },
    ],
    receipts: [
      {
        ...command,
        action: "create_owned_order",
        status: "succeeded",
        result_version: 1,
        error_code: null,
        payload_hash: "hash",
      },
    ],
    links: [
      {
        ...session,
        link_id: "link",
        intent_id: "first",
        resource_type: "order",
        resource_ref: "original",
        ownership_source: "receipt_bound",
      },
    ],
    audits: [
      {
        ...command,
        operation_ref: "op-first",
        confirmation_id: "answer",
        resource_scope_id: "scope",
      },
    ],
    confirmations: [
      {
        confirmation_id: "answer",
        proposal_id: "proposal",
        voice_session_id: "session",
        intent_id: "first",
        action: "create_booking",
        state: "consumed",
        decision: "confirm",
      },
    ],
    proposals: [{ ...operation, proposal_id: "proposal", status: "consumed" }],
    events: [
      {
        voice_session_id: "session",
        event_ref: "completed",
        task_ref: "original-task",
        causation_ref: "response",
        operation_ref: "op-first",
        event_type: "create_booking_completed",
        public_projection: {
          effect: "create_booking",
          operation_ref: "op-first",
          booking_ref: "original",
          status: "created",
          receipt_status: "succeeded",
        },
      },
    ],
  };
}

describe("VA-B11 six-person wheelchair preflight", () => {
  it("the preservation check alone accepts two independent identical reads and zero calls", () => {
    expect(() =>
      assertPreflightPreserved(keys, snapshot(), snapshot()),
    ).not.toThrow();
  });
});
