import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { createJourneyHarness } from "../../integration/voice-customer-service/w7-journey-geo/postgres-harness";
import {
  assertRebookOperations,
  classifyRebookOperations,
  readRebookOperations,
  type RebookKeys,
  type RebookRows,
} from "../../integration/voice-customer-service/w7-rebook/operation-readback";

const keys: RebookKeys = {
  session: { sid: "session", callId: "call", brandId: "brand" },
  original: { intentId: "first", operationRef: "op-first" },
  originalOrderId: "old",
  cancellation: { intentId: "cancel", operationRef: "op-cancel" },
  replacement: { intentId: "next", operationRef: "op-next" },
};

describe("W7 rebook SQL boundary (no database)", () => {
  it("accepts the journey pool and binds the three independent proposals in one read", async () => {
    type JourneyPool = ReturnType<
      ReturnType<typeof createJourneyHarness>["read"]
    >;
    expectTypeOf<JourneyPool>().toMatchTypeOf<
      Parameters<typeof readRebookOperations>[0]
    >();
    const raw = snapshot("drafting");
    raw.links.push({ ...raw.links[0]!, resource_ref: "stray" });
    const query = vi
      .fn<Parameters<typeof readRebookOperations>[0]["query"]>()
      .mockResolvedValue({ rows: [raw] });
    const result = await readRebookOperations({ query }, keys);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, values] = query.mock.calls[0]!;
    expect(values).toEqual([
      "session",
      ["op-first", "op-cancel", "op-next"],
      ["first", "cancel", "next"],
      "call",
      "old",
      "op-next",
    ]);
    expect(sql).not.toMatch(
      /\b(insert|update|delete|merge|limit|distinct)\b|op-next|op-cancel/i,
    );
    const statement = sql.replace(/\s+/g, " ");
    expect(statement).toContain("FROM voice.session s");
    expect(statement).toContain(
      "FROM voice.intent WHERE voice_session_id = $1 AND operation_ref = ANY($2::varchar[])",
    );
    expect(statement).toContain("record->>'orderId' AS record_order_id");
    expect(statement).toContain("record->>'status' AS record_status");
    expect(statement).toContain(
      "record#>>'{bookingActor,voiceSessionId}' AS record_voice_session_id FROM ops.phase1_owned_orders",
    );
    expect(statement).toContain(
      "FROM ops.phase1_owned_orders WHERE call_id = $4 OR voice_intent_id = ANY($3::uuid[]) OR order_id = $5",
    );
    expect(statement).toContain(
      "FROM voice.command_receipt WHERE call_id = $4 OR intent_id = ANY($3::uuid[])",
    );
    expect(statement).toContain(
      "FROM voice.call_resource_link WHERE intent_id = ANY($3::uuid[])",
    );
    expect(statement).toContain("voice_session_id = $1 OR call_id = $4");
    expect(statement).toContain("FROM voice.booking_audit_intent");
    expect(statement).toContain(
      "FROM voice.application_event WHERE voice_session_id = $1 " +
        "AND (operation_ref = $6 OR public_projection->>'operation_ref' = $6) " +
        "AND event_type IN ('create_booking_completed', 'create_booking_failed') )",
    );
    expect(result).toBe(raw);
    expectInsufficient(result);
  });

  it("does not pick a snapshot on missing or repeated results or swallow a query error", async () => {
    const raw = snapshot("drafting");
    for (const rows of [[], [raw, raw]]) {
      await expect(
        readRebookOperations({ query: async () => ({ rows }) }, keys),
      ).rejects.toThrow("one rebook snapshot");
    }
    await expect(
      readRebookOperations(
        {
          query: async () => {
            throw new Error("read failed");
          },
        },
        keys,
      ),
    ).rejects.toThrow("read failed");
  });
});

// Synthetic controls for single-fault counterexamples only. Nothing here
// provisions a database, runs a booking or records acceptance evidence.
function snapshot(
  status: "committed" | "drafting" | "failed" | "rejected",
): RebookRows {
  const session = { voice_session_id: "session", call_id: "call" };
  const action = "create_owned_order";
  const effect = "create_booking";
  const rows: RebookRows = {
    sessions: [{ ...session, brand_id: "brand" }],
    intents: [
      {
        voice_session_id: "session",
        intent_id: "cancel",
        operation_ref: "op-cancel",
        action: "cancel_booking",
        effect: "cancel_booking",
        status: "committed",
        bound_order_id: "old",
        target_resource_type: "order",
        target_resource_ref: "old",
      },
    ],
    orders: [],
    receipts: [],
    links: [],
    audits: [],
    events: [],
  };
  for (const [id, state, orderId] of [
    ["first", "committed", "old"],
    ["next", status, status === "committed" ? "new" : null],
  ] as const) {
    const operation_ref = `op-${id}`;
    const command_id = `command-${id}`;
    rows.intents.push({
      voice_session_id: "session",
      intent_id: id,
      operation_ref,
      action,
      effect,
      status: state,
      bound_order_id: orderId,
      target_resource_type: null,
      target_resource_ref: orderId,
    });
    if (orderId || state === "rejected") {
      rows.receipts.push({
        command_id,
        brand_id: "brand",
        call_id: "call",
        intent_id: id,
        action,
        status: orderId ? "succeeded" : "rejected",
        order_id: orderId,
        error_code: orderId ? null : "BOOKING_REQUIREMENTS_INVALID",
        result_version: orderId ? 1 : 2,
      });
    }
    if (orderId) {
      const orderStatus = id === "first" ? "cancelled" : "created";
      rows.orders.push({
        order_id: orderId,
        call_id: "call",
        voice_intent_id: id,
        status: orderStatus,
        record_order_id: orderId,
        record_status: orderStatus,
        record_voice_session_id: session.voice_session_id,
        aggregate_version: id === "first" ? 2 : 1,
        service_product_code: null,
      });
      rows.links.push({
        ...session,
        link_id: `link-${id}`,
        intent_id: id,
        resource_type: "order",
        resource_ref: orderId,
        ownership_source: "receipt_bound",
      });
      rows.audits.push({
        command_id,
        order_id: orderId,
        intent_id: id,
        operation_ref,
        call_id: "call",
      });
    }
  }
  if (status === "committed" || status === "failed") {
    rows.events.push({
      voice_session_id: "session",
      operation_ref: "op-next",
      event_type:
        status === "committed"
          ? "create_booking_completed"
          : "create_booking_failed",
      public_projection: {
        effect,
        operation_ref: "op-next",
        ...(status === "committed"
          ? {
              receipt_status: "succeeded",
              booking_ref: "new",
              status: "created",
            }
          : { receipt_status: "failed", error_code: "INVALID" }),
      },
    });
  }
  return rows;
}

function expectInsufficient(rows: RebookRows, input = keys) {
  expect(classifyRebookOperations(input, rows)).toMatchObject({
    state: "insufficient",
  });
  expect(() =>
    assertRebookOperations(input, rows, { state: "succeeded", orderId: "new" }),
  ).toThrow();
}

describe("W7 cancellation and replacement identity", () => {
  it("keeps both creation receipts and the original link across cancellation regardless of row order", () => {
    const rows = snapshot("committed");
    rows.intents.reverse();
    rows.receipts.reverse();
    rows.audits.reverse();
    assertRebookOperations(keys, rows, { state: "succeeded", orderId: "new" });
    expect(() =>
      assertRebookOperations(keys, rows, {
        state: "succeeded",
        orderId: "other",
      }),
    ).toThrow();
    rows.receipts.push({
      ...rows.receipts[1]!,
      command_id: "third",
      intent_id: "cancel",
    });
    expectInsufficient(rows);
  });

  it("rejects swapped or reused operation refs and independently supplied wrong identities", () => {
    const rows = snapshot("committed");
    expectInsufficient(rows, {
      ...keys,
      cancellation: { ...keys.cancellation, operationRef: "op-next" },
      replacement: { ...keys.replacement, operationRef: "op-cancel" },
    });
    expectInsufficient(rows, { ...keys, replacement: keys.original });
    expectInsufficient(rows, { ...keys, originalOrderId: "new" });
    expectInsufficient(rows, {
      ...keys,
      session: { ...keys.session, sid: "foreign" },
    });
  });

  it.each([
    "sessions",
    "intents",
    "receipts",
    "orders",
    "links",
    "audits",
    "events",
  ] as const)(
    "rejects missing or duplicate %s even when the first match is correct",
    (table) => {
      const rows = snapshot("committed");
      const set = rows[table];
      expectInsufficient({ ...rows, [table]: set.slice(0, -1) });
      expectInsufficient({ ...rows, [table]: [...set, ...set.slice(-1)] });
    },
  );
});

describe("W7 inconsistent evidence with unchanged row counts", () => {
  it.each([
    ["committed", 0, { record_status: "created" }],
    ["committed", 0, { record_order_id: "new" }],
    ["committed", 0, { record_voice_session_id: "foreign" }],
    ["committed", 1, { record_status: "cancelled" }],
    ["committed", 1, { record_order_id: "old" }],
    ["committed", 1, { record_voice_session_id: "foreign" }],
    ["rejected", 0, { record_status: "created" }],
    ["failed", 0, { record_order_id: null }],
    ["drafting", 0, { record_voice_session_id: null }],
    ["committed", 0, { record_status: null }],
    ["committed", 1, { record_status: null }],
    ["committed", 1, { record_order_id: null }],
    ["committed", 1, { record_voice_session_id: null }],
  ] as const)(
    "rejects a %s replacement when order record [%i] has %j",
    (status, index, patch) => {
      const rows = snapshot(status);
      Object.assign(rows.orders[index]!, patch);
      expectInsufficient(rows);
    },
  );

  it.each([
    ["committed", { status: "cancelled" }],
    ["committed", { error_code: "INVALID" }],
    ["committed", { booking_ref: "old" }],
    ["committed", { operation_ref: "op-cancel" }],
    ["committed", { operation_ref: null }],
    ["failed", { status: "created" }],
  ] as const)(
    "rejects a %s event contradicting the order with %j",
    (status, patch) => {
      const rows = snapshot(status);
      Object.assign(rows.events[0]!.public_projection, patch);
      expectInsufficient(rows);
    },
  );

  it.each([
    ["sessions", 0, { call_id: "other" }],
    ["intents", 0, { voice_session_id: "other" }],
    ["intents", 0, { status: "collecting" }],
    ["intents", 0, { target_resource_ref: "new" }],
    ["intents", 0, { bound_order_id: "new" }],
    ["intents", 0, { effect: "change_booking" }],
    ["intents", 2, { voice_session_id: "other" }],
    ["intents", 2, { target_resource_ref: "old" }],
    ["intents", 2, { bound_order_id: "old" }],
    ["intents", 2, { action: "cancel_booking" }],
    ["receipts", 0, { intent_id: "cancel" }],
    ["receipts", 1, { brand_id: "other" }],
    ["receipts", 1, { call_id: "other" }],
    ["receipts", 1, { intent_id: "first" }],
    ["receipts", 1, { action: "cancel_booking" }],
    ["receipts", 1, { order_id: "old" }],
    ["receipts", 1, { command_id: "command-first" }],
    ["receipts", 1, { status: "pending" }],
    [
      "receipts",
      1,
      { status: "rejected", order_id: null, error_code: "INVALID" },
    ],
    ["orders", 0, { status: "created" }],
    ["orders", 0, { aggregate_version: 1 }],
    ["orders", 1, { status: "cancelled" }],
    ["orders", 1, { voice_intent_id: "first" }],
    ["orders", 1, { call_id: "other" }],
    ["orders", 1, { order_id: "other" }],
    ["links", 0, { intent_id: "cancel" }],
    ["links", 1, { voice_session_id: "other" }],
    ["links", 1, { call_id: "other" }],
    ["links", 1, { intent_id: "cancel" }],
    ["links", 1, { resource_ref: "old" }],
    ["links", 1, { resource_type: "customer_case" }],
    ["audits", 1, { operation_ref: "op-cancel" }],
    ["audits", 1, { command_id: "command-first" }],
    ["events", 0, { operation_ref: "op-cancel" }],
    ["events", 0, { voice_session_id: "other" }],
    ["events", 0, { event_type: "create_booking_failed" }],
  ] as const)("rejects %s[%i] with %j", (table, index, patch) => {
    const rows = snapshot("committed");
    Object.assign(rows[table][index]!, patch);
    expectInsufficient(rows);
  });
});

describe("W7 partial success and replay", () => {
  // Synthetic only. The command runner stops before validation if the call
  // already has an order, so this cannot demonstrate a live rebook failure.
  const commandFailure = {
    state: "failed",
    source: "command_receipt",
    errorCode: "BOOKING_REQUIREMENTS_INVALID",
  } as const;
  const expected = {
    committed: { state: "succeeded", orderId: "new" },
    failed: {
      state: "failed",
      source: "application_event",
      errorCode: "INVALID",
    },
    rejected: commandFailure,
    drafting: { state: "drafting" },
  } as const;

  it.each([
    ["committed", 1],
    ["committed", 0],
    ["failed", 0],
    ["rejected", 0],
    ["drafting", 0],
  ] as const)(
    "requires synchronous success v1 for a %s replacement with receipt [%i]",
    (status, index) => {
      const rows = snapshot(status);
      assertRebookOperations(keys, rows, expected[status]);
      for (const version of [3, 2]) {
        rows.receipts[index]!.result_version = version;
        expect(classifyRebookOperations(keys, rows).state).toBe("insufficient");
        expect(() =>
          assertRebookOperations(keys, rows, expected[status]),
        ).toThrow();
      }
    },
  );

  it.each([1, 3])(
    "treats a rejected receipt at result_version %i as insufficient",
    (version) => {
      const rows = snapshot("rejected");
      assertRebookOperations(keys, rows, commandFailure);
      rows.receipts[1]!.result_version = version;
      expect(classifyRebookOperations(keys, rows).state).toBe("insufficient");
      expect(() =>
        assertRebookOperations(keys, rows, commandFailure),
      ).toThrow();
    },
  );

  it.each([
    ["committed", "failed"],
    ["failed", "committed"],
    ["drafting", "committed"],
    ["rejected", "committed"],
  ] as const)(
    "rejects a %s replacement when an extra %s event names it only in the projection",
    async (status, extra) => {
      const rows = snapshot(status);
      assertRebookOperations(keys, rows, expected[status]);
      const event = snapshot(extra).events[0]!;
      for (const operation_ref of [keys.cancellation.operationRef, null]) {
        const conflict = { ...event, operation_ref };
        const raw = { ...rows, events: [...rows.events, conflict] };
        const result = await readRebookOperations(
          { query: async () => ({ rows: [raw] }) },
          keys,
        );
        expect(result.events).toContainEqual(conflict);
        expect(classifyRebookOperations(keys, result).state).toBe(
          "insufficient",
        );
        expect(() =>
          assertRebookOperations(keys, result, expected[status]),
        ).toThrow();
      }
    },
  );

  it("requires both the rejection and its matching durable command", () => {
    const rows = snapshot("rejected");
    assertRebookOperations(keys, rows, commandFailure);
    const rejected = rows.receipts[1]!;
    for (const patch of [
      { call_id: "other" },
      { intent_id: "cancel" },
      { error_code: null },
      { order_id: "old" },
      { status: "pending" },
    ]) {
      expectInsufficient({
        ...rows,
        receipts: [rows.receipts[0]!, { ...rejected, ...patch }],
      });
    }
    rows.receipts.pop();
    expectInsufficient(rows);
  });

  it("requires matching durable failure evidence for a rejected confirmation without a physical receipt", () => {
    const rows = snapshot("failed");
    assertRebookOperations(keys, rows, expected.failed);
    const event = rows.events[0]!;
    for (const patch of [
      { operation_ref: "op-cancel" },
      { effect: "cancel_booking" },
      { error_code: "" },
      { receipt_status: "succeeded" },
      { booking_ref: "old" },
    ]) {
      expectInsufficient({
        ...rows,
        events: [
          {
            ...event,
            public_projection: { ...event.public_projection, ...patch },
          },
        ],
      });
    }
    rows.events = [];
    expectInsufficient(rows);
  });

  it("distinguishes the clean receipt-less draft from a failed or unknown result", () => {
    const rows = snapshot("drafting");
    assertRebookOperations(keys, rows, expected.drafting);
    expect(() => assertRebookOperations(keys, rows, commandFailure)).toThrow();
    for (const status of [
      "pending",
      "collecting",
      "abandoned",
      "qualified",
      "committed",
    ]) {
      rows.intents[2]!.status = status;
      expectInsufficient(rows);
    }
  });

  it.each(["receipts", "orders", "links", "audits", "events"] as const)(
    "rejects residual %s after rollback even without other side effects",
    (table) => {
      const rows = snapshot("drafting");
      const residue = snapshot("committed")[table].slice(-1);
      expectInsufficient({ ...rows, [table]: [...rows[table], ...residue] });
    },
  );

  it("rejects a bound draft or a failure event without a matching failed intent", () => {
    const rows = snapshot("drafting");
    expectInsufficient({ ...rows, events: snapshot("failed").events });
    rows.intents[2]!.bound_order_id = "new";
    expectInsufficient(rows);
  });

  it.each(["next", "fresh-retry-intent"])(
    "detects a second order on retry with intent %s despite an intact first receipt",
    (voice_intent_id) => {
      const rows = snapshot("committed");
      assertRebookOperations(keys, rows, expected.committed);
      rows.orders.push({
        ...rows.orders[1]!,
        voice_intent_id,
        order_id: "another",
        record_order_id: "another",
      });
      expectInsufficient(rows);
    },
  );
});
