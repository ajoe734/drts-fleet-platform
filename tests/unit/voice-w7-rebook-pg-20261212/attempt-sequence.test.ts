import { describe, expect, it } from "vitest";
import {
  assertRebookAttemptSequence,
  type RebookAttemptObservation,
} from "../../integration/voice-customer-service/w7-rebook/attempt-sequence";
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
  status: "drafting" | "committed" | "failed" | "rejected",
  keys = journey,
  newOrderId = "new",
): RebookAttemptObservation {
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
    const command_id = `cmd-${intent_id}`;
    if (order_id || status === "rejected") {
      rows.receipts.push({
        command_id,
        brand_id,
        call_id,
        intent_id,
        action,
        status: order_id ? "succeeded" : "rejected",
        order_id,
        error_code: order_id ? null : "BOOKING_REQUIREMENTS_INVALID",
        result_version: order_id ? 1 : 2,
      });
    }
    if (!order_id) continue;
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
  const operation_ref = replacement.operationRef;
  if (status === "committed") {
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
    return { rows, expected: { state: "succeeded", orderId: newOrderId } };
  }
  if (status === "failed") {
    rows.events.push({
      voice_session_id,
      operation_ref,
      event_type: "create_booking_failed",
      public_projection: {
        effect,
        operation_ref,
        receipt_status: "failed",
        error_code: "ORDER_VERSION_CHANGED",
      },
    });
    return {
      rows,
      expected: {
        state: "failed",
        source: "application_event",
        errorCode: "ORDER_VERSION_CHANGED",
      },
    };
  }
  // Synthetic terminal receipt control only. The runner checks for prior
  // orders on the call before it can reject a pending command.
  if (status === "rejected") {
    return {
      rows,
      expected: {
        state: "failed",
        source: "command_receipt",
        errorCode: "BOOKING_REQUIREMENTS_INVALID",
      },
    };
  }
  return { rows, expected: { state: "drafting" } };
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
    ).toThrow("attempt 2: orders");
  });

  it("preserves the cancellation through drafts, one success and reordered replay reads", () => {
    const replay = attempt("committed");
    for (const table of Object.values(replay.rows)) table.reverse();
    const attempts = [
      attempt("drafting"),
      attempt("drafting"),
      attempt("committed"),
      replay,
      attempt("committed"),
    ];
    const before = structuredClone(attempts);
    assertRebookAttemptSequence(journey, attempts);
    expect(attempts).toEqual(before);
  });

  it("requires separate reads even when a successful replay should look identical", () => {
    const success = attempt("committed");
    for (const attempts of [[], [success]])
      expect(() => assertRebookAttemptSequence(journey, attempts)).toThrow(
        "at least two",
      );
    expect(() =>
      assertRebookAttemptSequence(journey, [
        success,
        attempt("committed"),
        { ...success },
      ]),
    ).toThrow("attempt 3: reused snapshot");
  });
});

describe("VA-B11 draft and durable failure evidence", () => {
  it.each(["rejected", "failed"] as const)(
    "retains the %s outcome and its evidence on another read",
    (status) => {
      const failure = attempt(status);
      assertRebookAttemptSequence(journey, [
        attempt("drafting"),
        failure,
        attempt(status),
      ]);
      for (const next of [
        "drafting",
        "committed",
        status === "failed" ? "rejected" : "failed",
      ] as const) {
        const later = attempt(next);
        assertRebookOperations(journey, later.rows, later.expected);
        expect(() =>
          assertRebookAttemptSequence(journey, [failure, later]),
        ).toThrow(
          status === "failed" ? "attempt 2: events" : "attempt 2: receipts",
        );
      }
    },
  );

  it("rejects a changed command ID on an otherwise identical rejection", () => {
    const later = attempt("rejected");
    later.rows.receipts[1]!.command_id = "different-rejection";
    assertRebookOperations(journey, later.rows, later.expected);
    expect(() =>
      assertRebookAttemptSequence(journey, [attempt("rejected"), later]),
    ).toThrow("attempt 2: receipts");
  });

  it("rejects a rewritten failure event even when the new response agrees", () => {
    const later = attempt("failed");
    later.rows.events[0]!.public_projection.error_code =
      "CAPABILITY_UNAVAILABLE";
    later.expected = {
      state: "failed",
      source: "application_event",
      errorCode: "CAPABILITY_UNAVAILABLE",
    };
    assertRebookOperations(journey, later.rows, later.expected);
    expect(() =>
      assertRebookAttemptSequence(journey, [attempt("failed"), later]),
    ).toThrow("attempt 2: events");
  });

  it.each([
    ["drafting", "failed"],
    ["failed", "drafting"],
    ["rejected", "failed"],
    ["committed", "drafting"],
  ] as const)(
    "rejects %s when the observed response indicates %s",
    (actual, reported) => {
      const later = attempt(actual);
      later.expected = attempt(reported).expected;
      expect(() =>
        assertRebookAttemptSequence(journey, [attempt("drafting"), later]),
      ).toThrow("attempt 2: unexpected operation outcome");
    },
  );

  it.each(["failed", "rejected"] as const)(
    "rejects missing evidence on the first %s read even if the next read is complete",
    (status) => {
      const incomplete = attempt(status);
      if (status === "failed") incomplete.rows.events.pop();
      else incomplete.rows.receipts.pop();
      expect(() =>
        assertRebookAttemptSequence(journey, [incomplete, attempt(status)]),
      ).toThrow("attempt 1: indeterminate replacement outcome");
    },
  );
});

describe("VA-B11 journey and effect identity", () => {
  it.each([
    { session: { ...journey.session, sid: "foreign" } },
    { session: { ...journey.session, brandId: "foreign" } },
    { session: { ...journey.session, callId: "foreign" } },
    { originalOrderId: "foreign" },
    { original: { ...journey.original, operationRef: "foreign" } },
    { cancellation: { ...journey.cancellation, operationRef: "foreign" } },
    { cancellation: { ...journey.cancellation, intentId: "foreign" } },
    { replacement: { ...journey.replacement, operationRef: "foreign" } },
    { replacement: { ...journey.replacement, intentId: "foreign" } },
  ])("rejects a separately valid read under changed keys %j", (patch) => {
    const foreign = { ...journey, ...patch };
    const retry = attempt("committed", foreign);
    assertRebookOperations(foreign, retry.rows, retry.expected);
    expect(() =>
      assertRebookAttemptSequence(journey, [attempt("drafting"), retry]),
    ).toThrow("attempt 2:");
  });

  it("rejects a missing cancellation even if it reappears on retry", () => {
    const lost = attempt("drafting");
    lost.rows.intents.shift();
    expect(() =>
      assertRebookAttemptSequence(journey, [
        attempt("drafting"),
        lost,
        attempt("committed"),
      ]),
    ).toThrow("attempt 2: missing");
  });

  it("rejects an extra physical command attributed to cancellation", () => {
    const retry = attempt("committed");
    retry.rows.receipts.push({
      ...retry.rows.receipts[0]!,
      intent_id: journey.cancellation.intentId,
      command_id: "extra",
      action: "cancel_booking",
    });
    expect(() =>
      assertRebookAttemptSequence(journey, [attempt("drafting"), retry]),
    ).toThrow("attempt 2:");
  });

  it.each(["orders", "receipts", "links", "audits", "events"] as const)(
    "rejects an extra row in %s on replay",
    (table) => {
      const replay = attempt("committed");
      const extra = attempt(
        "committed",
        {
          ...journey,
          replacement: { ...journey.replacement, intentId: "extra" },
        },
        "extra-order",
      );
      const rows = {
        ...replay.rows,
        [table]: [...replay.rows[table], ...extra.rows[table].slice(-1)],
      };
      expect(() =>
        assertRebookAttemptSequence(journey, [
          attempt("committed"),
          { ...replay, rows },
        ]),
      ).toThrow("attempt 2:");
    },
  );

  it.each([
    ["links", 0, { link_id: "other" }],
    ["links", 1, { link_id: "other" }],
    ["orders", 0, { service_product_code: "taxi_reservation" }],
    ["orders", 1, { service_product_code: "taxi_realtime" }],
    ["intents", 2, { target_resource_type: "order" }],
  ] as const)(
    "rejects changed %s[%i] even with stable counts and IDs elsewhere",
    (table, index, patch) => {
      const replay = attempt("committed");
      Object.assign(replay.rows[table][index]!, patch);
      assertRebookOperations(journey, replay.rows, replay.expected);
      expect(() =>
        assertRebookAttemptSequence(journey, [
          attempt("drafting"),
          attempt("committed"),
          replay,
        ]),
      ).toThrow(`attempt 3: ${table}`);
    },
  );

  it("keeps the replacement command from the first success through replay", () => {
    const replay = attempt("committed");
    replay.rows.receipts[1]!.command_id = "other-command";
    replay.rows.audits[1]!.command_id = "other-command";
    assertRebookOperations(journey, replay.rows, replay.expected);
    expect(() =>
      assertRebookAttemptSequence(journey, [
        attempt("drafting"),
        attempt("committed"),
        replay,
      ]),
    ).toThrow("attempt 3: receipts");
  });

  it.each(["drafting", "failed", "rejected"] as const)(
    "rejects a committed replacement disappearing into %s",
    (status) => {
      expect(() =>
        assertRebookAttemptSequence(journey, [
          attempt("committed"),
          attempt(status),
        ]),
      ).toThrow("attempt 2: orders");
    },
  );

  it("compares the booking ref from the replay response even with identical SQL evidence", () => {
    const replay = attempt("committed");
    replay.expected = { state: "succeeded", orderId: "not-the-replayed-order" };
    expect(() =>
      assertRebookAttemptSequence(journey, [attempt("committed"), replay]),
    ).toThrow("attempt 2: unexpected operation outcome");
  });
});
