import { ok, strictEqual } from "node:assert/strict";
import type { BookingQualification } from "@drts/contracts";
import type { RebookKeys, RebookRows } from "./operation-readback";

export type PreflightKeys = Pick<
  RebookKeys,
  "session" | "original" | "originalOrderId"
> & { originalProductCode: BookingQualification["serviceProductCode"] };

export interface PreflightRows extends RebookRows {
  orders: (RebookRows["orders"][number] & {
    record_product_code: string | null;
    record_version: number | null;
  })[];
  receipts: (RebookRows["receipts"][number] & { payload_hash: string })[];
  audits: (RebookRows["audits"][number] & {
    confirmation_id: string;
    brand_id: string;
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
  }[];
}

function one<T>(rows: T[], label: string) {
  strictEqual(rows.length, 1, `Expected one ${label}`);
  return rows[0]!;
}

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
  for (const rows of [before, after]) {
    const current = one(rows.sessions, "session");
    strictEqual(current.voice_session_id, session.sid, "session");
    strictEqual(current.call_id, session.callId, "call");
    strictEqual(current.brand_id, session.brandId, "brand");
    const order = one(rows.orders, "order");
    strictEqual(order.order_id, originalOrderId, "original order");
    strictEqual(order.call_id, session.callId, "original call");
    strictEqual(order.voice_intent_id, original.intentId, "original intent");
    strictEqual(order.status, "created", "original status");
    strictEqual(order.aggregate_version, 1, "original version");
    strictEqual(order.service_product_code, originalProductCode, "product");
    strictEqual(order.record_order_id, originalOrderId, "record order");
    strictEqual(order.record_voice_session_id, session.sid, "record session");
    strictEqual(order.record_status, order.status, "record status");
    strictEqual(
      order.record_version,
      order.aggregate_version,
      "record version",
    );
    strictEqual(
      order.record_product_code,
      originalProductCode,
      "record product",
    );
  }
}
