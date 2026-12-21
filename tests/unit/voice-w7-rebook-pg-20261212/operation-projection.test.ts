import { describe, expect, it } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { assertRebookAttemptSequence } from "../../integration/voice-customer-service/w7-rebook/attempt-sequence";
import {
  assertRebookOperationProjections,
  type RebookProjectionObservation,
} from "../../integration/voice-customer-service/w7-rebook/operation-projection";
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

function addBooking(rows: RebookRows, role: "original" | "replacement") {
  const original = role === "original";
  const { intentId: intent_id, operationRef: operation_ref } = keys[role];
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
    service_product_code: original ? "taxi_realtime" : "taxi_reservation",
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
async function readPair(
  rows: RebookRows,
  touched?: "cancellation" | "replacement",
) {
  async function query(
    _sql: string,
    [sid, ref]: readonly unknown[] = [],
  ): ReturnType<DatabaseService["query"]> {
    const intent = rows.intents.find(
      (i) => i.voice_session_id === sid && i.operation_ref === ref,
    )!;
    const command = rows.receipts.find((r) => r.intent_id === intent.intent_id);
    return {
      command: "SELECT",
      rowCount: 1,
      oid: 0,
      fields: [],
      rows: [
        {
          ...intent,
          ...command,
          intent_status: intent.status,
          receipt_status: command?.status ?? null,
          intent_updated_at:
            touched === "cancellation" && ref === keys.cancellation.operationRef
              ? "2026-12-12T01:01:00Z"
              : "2026-12-12T01:00:00Z",
          receipt_updated_at: command
            ? touched === "replacement"
              ? "2026-12-12T01:01:00Z"
              : "2026-12-12T01:00:00Z"
            : null,
        },
      ],
    };
  }
  const repo = new VoiceBookingRepository({
    isEnabled: (): boolean => true,
    query,
  } as DatabaseService);
  const read = (ref: string) =>
    repo.findOperationReceiptByExecutionRef(keys.session.sid, ref);
  return {
    cancellation: await read(keys.cancellation.operationRef),
    replacement: await read(keys.replacement.operationRef),
  };
}

function cancelledJourney() {
  const rows: RebookRows = {
    sessions: [{ ...scope }],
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
    events: [],
  };
  addBooking(rows, "original");
  return rows;
}

async function success() {
  const rows = cancelledJourney();
  addBooking(rows, "replacement");
  rows.events.push({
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
  });
  return {
    rows,
    expected: { state: "succeeded", orderId: "new" } as const,
    ...(await readPair(rows)),
  };
}

const unsuccessful = {
  drafting: { state: "drafting" },
  rejected: {
    state: "failed",
    source: "command_receipt",
    errorCode: "BOOKING_REQUIREMENTS_INVALID",
  },
  failed: {
    state: "failed",
    source: "application_event",
    errorCode: "ORDER_VERSION_CHANGED",
  },
} as const;

async function withoutOrder(status: keyof typeof unsuccessful) {
  const rows = cancelledJourney();
  rows.intents.push({
    voice_session_id: session.voice_session_id,
    intent_id: "next",
    operation_ref: "op-next",
    ...create,
    status,
    bound_order_id: null,
    target_resource_ref: null,
    target_resource_type: null,
  });
  if (status === "rejected") {
    // Synthetic command control only. The runner can stop at a prior order
    // on the same call before attempting validation.
    rows.receipts.push({
      command_id: "cmd-next",
      intent_id: "next",
      brand_id: scope.brand_id,
      call_id: session.call_id,
      action: create.action,
      status,
      order_id: null,
      error_code: unsuccessful.rejected.errorCode,
      result_version: 2,
    });
  }
  if (status === "failed") {
    rows.events.push({
      voice_session_id: session.voice_session_id,
      operation_ref: "op-next",
      event_type: "create_booking_failed",
      public_projection: {
        operation_ref: "op-next",
        effect: create.effect,
        receipt_status: "failed",
        error_code: unsuccessful.failed.errorCode,
      },
    });
  }
  return { rows, expected: unsuccessful[status], ...(await readPair(rows)) };
}

describe("VA-B11 rebook operation projections", () => {
  it("accepts the two repository results with a single independent snapshot", async () => {
    const { rows, cancellation, replacement } = await success();
    expect(rows.receipts.map((r) => r.intent_id)).toEqual(["first", "next"]);
    assertRebookOperationProjections(keys, { rows, cancellation, replacement });
  });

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
        fault === "swapped receipts"
          ? "attempt 2 cancellation: operationRef"
          : "attempt 2 replacement: resourceRef",
      );
    },
  );

  it.each(["cancellation", "replacement"] as const)(
    "rejects a missing %s on success",
    async (role) => {
      const read = await success();
      read[role] = null;
      expect(() => assertRebookOperationProjections(keys, read)).toThrow(
        `${role}: missing receipt`,
      );
    },
  );

  it("rejects an incomplete view even when the operation and resource agree", async () => {
    const read = await success();
    read.replacement!.taskRef = "";
    expect(() => assertRebookOperationProjections(keys, read)).toThrow(
      "replacement: invalid receipt",
    );
  });

  it.each([
    ["cancellation", "operationRef", "op-next"],
    ["cancellation", "effect", "create_booking"],
    ["cancellation", "state", "accepted"],
    ["cancellation", "resourceRef", "new"],
    ["cancellation", "actionKey", "brand:call:first:create_owned_order"],
    ["cancellation", "rejectionCode", "CANCEL_REJECTED"],
    ["replacement", "operationRef", "op-first"],
    ["replacement", "effect", "cancel_booking"],
    ["replacement", "state", "pending"],
    ["replacement", "resourceRef", null],
    ["replacement", "resourceType", "customer_case"],
    ["replacement", "actionKey", "brand:call:first:create_owned_order"],
    ["replacement", "receiptVersion", 2],
    ["replacement", "pendingReason", "unresolved"],
    ["replacement", "rejectionCode", "ORDER_VERSION_CHANGED"],
  ] as const)(
    "rejects a contradictory %s %s (%s)",
    async (role, field, value) => {
      const read = await success();
      Object.assign(read[role]!, { [field]: value });
      expect(() => assertRebookOperationProjections(keys, read)).toThrow(
        `${role}: ${field}`,
      );
    },
  );

  it("rejects a projected success when the cancellation did not commit", async () => {
    const read = await success();
    read.rows.intents[0]!.status = "drafting";
    expect(() => assertRebookOperationProjections(keys, read)).toThrow(
      "unconfirmed cancellation",
    );
  });

  it("rejects a projected success without the replacement command", async () => {
    const read = await success();
    read.rows.receipts.pop();
    expect(() => assertRebookOperationProjections(keys, read)).toThrow(
      "incomplete replacement commit",
    );
  });
});

describe("VA-B11 replacement without an order", () => {
  it("keeps the committed cancellation and requires null for a rolled-back draft", async () => {
    const read = await withoutOrder("drafting");
    expect(read.replacement).toBeNull();
    assertRebookOperationProjections(keys, read);
    read.cancellation = null;
    expect(() => assertRebookOperationProjections(keys, read)).toThrow(
      "cancellation: missing receipt",
    );
  });

  it.each(["rejected", "failed"] as const)(
    "checks the %s view against its own durable evidence",
    async (status) => {
      const read = await withoutOrder(status);
      expect(read.replacement).toMatchObject({
        state: status,
        resourceRef: null,
      });
      assertRebookOperationProjections(keys, read);
      const other = await withoutOrder(
        status === "failed" ? "rejected" : "failed",
      );
      for (const replacement of [
        null,
        other.replacement,
        (await success()).replacement,
      ]) {
        expect(() =>
          assertRebookOperationProjections(keys, { ...read, replacement }),
        ).toThrow("replacement:");
      }
      read.replacement!.resourceRef = keys.originalOrderId;
      expect(() => assertRebookOperationProjections(keys, read)).toThrow(
        "replacement: resourceRef",
      );
    },
  );

  it.each(["rejected", "failed"] as const)(
    "rejects a contradictory rejection code on %s",
    async (status) => {
      const read = await withoutOrder(status);
      read.replacement!.rejectionCode = "CAPABILITY_UNAVAILABLE";
      expect(() => assertRebookOperationProjections(keys, read)).toThrow(
        "replacement: rejectionCode",
      );
    },
  );

  it("checks the failed event code against the response even though the view has no code", async () => {
    const read = await withoutOrder("failed");
    read.rows.events[0]!.public_projection.error_code =
      "CAPABILITY_UNAVAILABLE";
    expect(() => assertRebookOperationProjections(keys, read)).toThrow(
      "unexpected operation outcome",
    );
  });
});

describe("VA-B11 same-proposal retry and replay", () => {
  it.each(["cancellation", "replacement"] as const)(
    "rejects a replay that touched only the %s receipt timestamp",
    async (role) => {
      const draft = await withoutOrder("drafting");
      const retry = await success();
      const replay = await success();
      Object.assign(replay, await readPair(replay.rows, role));
      expect(replay[role]).toEqual({
        ...retry[role],
        updatedAt: "2026-12-12T01:01:00.000Z",
      });
      assertRebookOperationProjections(keys, replay);
      expect(() =>
        assertRebookOperationProjections(keys, [draft, retry, replay]),
      ).toThrow(`${role} receipt changed`);
    },
  );

  it("keeps cancellation through a receipt-write rollback, successful retry and reordered replay", async () => {
    const replay = await success();
    for (const table of Object.values(replay.rows)) table.reverse();
    const attempts: RebookProjectionObservation[] = [
      await withoutOrder("drafting"),
      await success(),
      replay,
    ];
    const before = structuredClone(attempts);
    assertRebookOperationProjections(keys, attempts);
    expect(attempts).toEqual(before);
  });

  it("rejects invented draft receipts even if retry and replay succeed", async () => {
    const draft = await withoutOrder("drafting");
    const retry = await success();
    const replay = await success();
    for (const { replacement } of [
      retry,
      await withoutOrder("rejected"),
      await withoutOrder("failed"),
    ]) {
      const attempts = [{ ...draft, replacement }, retry, replay];
      assertRebookAttemptSequence(keys, attempts);
      expect(() => assertRebookOperationProjections(keys, attempts)).toThrow(
        "attempt 1 drafting replacement",
      );
    }
  });

  it("rejects a lost cancellation projection on retry even if both SQL and replay are correct", async () => {
    const retry = await success();
    retry.cancellation = null;
    const attempts = [await withoutOrder("drafting"), retry, await success()];
    assertRebookAttemptSequence(keys, attempts);
    expect(() => assertRebookOperationProjections(keys, attempts)).toThrow(
      "attempt 2 cancellation: missing receipt",
    );
  });

  it.each(["failed", "rejected"] as const)(
    "preserves durable %s evidence instead of treating it as a clean rollback",
    async (status) => {
      const first = await withoutOrder(status);
      assertRebookOperationProjections(keys, [
        first,
        await withoutOrder(status),
      ]);
      const retry = await success();
      expect(() =>
        assertRebookOperationProjections(keys, [first, retry]),
      ).toThrow(
        status === "failed" ? "attempt 2: events" : "attempt 2: receipts",
      );
    },
  );

  it("still detects replacement of the original command and audit between valid reads", async () => {
    const draft = await withoutOrder("drafting");
    const retry = await success();
    retry.rows.receipts[0]!.command_id = "substituted";
    retry.rows.audits[0]!.command_id = "substituted";
    assertRebookOperationProjections(keys, retry);
    expect(() =>
      assertRebookOperationProjections(keys, [draft, retry]),
    ).toThrow("attempt 2: receipts");
  });

  it("requires the replay response to name the new order independently", async () => {
    const replay = await success();
    const attempts = [
      await success(),
      { ...replay, expected: { state: "succeeded" as const, orderId: "old" } },
    ];
    expect(() => assertRebookOperationProjections(keys, attempts)).toThrow(
      "attempt 2: unexpected operation outcome",
    );
  });
});
