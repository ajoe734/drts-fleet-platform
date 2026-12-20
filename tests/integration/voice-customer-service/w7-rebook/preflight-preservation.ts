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
  for (const rows of [before, after]) {
    const order = one(rows.orders, "order");
    strictEqual(order.order_id, keys.originalOrderId, "original order");
    strictEqual(order.status, "created", "original status");
    strictEqual(
      order.service_product_code,
      keys.originalProductCode,
      "product",
    );
  }
}
