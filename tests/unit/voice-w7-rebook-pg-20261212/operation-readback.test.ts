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
      "FROM voice.application_event WHERE voice_session_id = $1 AND operation_ref = $6",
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
        error_code: orderId ? null : "INVALID",
        result_version: orderId ? 1 : 2,
      });
    }
    if (orderId) {
      rows.orders.push({
        order_id: orderId,
        call_id: "call",
        voice_intent_id: id,
        status: id === "first" ? "cancelled" : "created",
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
