import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { createJourneyHarness } from "../../integration/voice-customer-service/w7-journey-geo/postgres-harness";
import {
  assertPreflightPreserved,
  readPreflightSnapshot,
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
    sessions: [{ ...session, brand_id: "brand" }],
    orders: [
      {
        ...order,
        voice_intent_id: "first",
        status: "created",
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
      { ...command, operation_ref: "op-first", confirmation_id: "answer" },
    ],
    confirmations: [
      {
        confirmation_id: "answer",
        proposal_id: "proposal",
        voice_session_id: "session",
        intent_id: "first",
        action: "create_booking",
        state: "consumed",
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

describe("W7 preflight before any cancellation", () => {
  it("rejects a version-only write even when identity, status and counts agree", () => {
    const after = snapshot();
    after.orders[0]!.aggregate_version = 2;
    after.orders[0]!.record_version = 2;
    expect(() => assertPreflightPreserved(keys, snapshot(), after)).toThrow(
      /version/,
    );
  });
});

// #3887 handlePrepareBookingChange / beginPreflight, before any proposal.
function rejectedPreview() {
  const rows = snapshot();
  const task = {
    voice_session_id: "session",
    task_ref: "task_rebook",
    operation_ref: null,
  };
  rows.events.push(
    {
      ...task,
      event_type: "booking_replacement_requested",
      event_ref: "request",
      causation_ref: null,
      public_projection: {
        booking_ref: "original",
        field_hashes: { passenger_count: "digest" },
      },
    },
    {
      ...task,
      event_type: "booking_replacement_preflight",
      event_ref: "attempt",
      causation_ref: "request",
      public_projection: {},
    },
  );
  return rows;
}

function draft(cancel = false): PreflightRows["intents"][number] {
  return {
    voice_session_id: "session",
    intent_id: cancel ? "cancel" : "next",
    operation_ref: cancel ? "op-cancel" : "op-next",
    action: cancel ? "cancel_booking" : "create_owned_order",
    effect: cancel ? "cancel_booking" : "create_booking",
    status: cancel ? "collecting" : "drafting",
    bound_order_id: null,
    target_resource_type: cancel ? "order" : null,
    target_resource_ref: cancel ? "original" : null,
  };
}

function withRejectedCommand() {
  const rows = rejectedPreview();
  rows.intents.push({ ...draft(), status: "rejected" });
  rows.receipts.push({
    ...rows.receipts[0]!,
    command_id: "other",
    intent_id: "next",
    status: "rejected",
    order_id: null,
    error_code: "BOOKING_REQUIREMENTS_INVALID",
    result_version: 2,
    payload_hash: "other-hash",
  });
  return rows;
}

describe("W7 preflight evidence", () => {
  it("allows request and attempt events without manufacturing either operation", () => {
    const after = rejectedPreview();
    expect(() =>
      assertPreflightPreserved(keys, snapshot(), after),
    ).not.toThrow();
    const before = rejectedPreview();
    before.events.pop();
    expect(() => assertPreflightPreserved(keys, before, after)).not.toThrow();
    expect(() => assertPreflightPreserved(keys, after, before)).toThrow(
      "events row lost",
    );
  });

  it("allows separate identical reads but rejects reuse of a single observation", () => {
    const before = snapshot();
    expect(() =>
      assertPreflightPreserved(keys, before, snapshot()),
    ).not.toThrow();
    expect(() => assertPreflightPreserved(keys, before, before)).toThrow(
      "reused snapshot",
    );
  });

  it("accepts an unbound preview pair and a corrected attempt that supersedes it", () => {
    const pair = rejectedPreview();
    pair.intents.push(draft(), draft(true));
    expect(() =>
      assertPreflightPreserved(keys, snapshot(), pair),
    ).not.toThrow();
    const corrected = structuredClone(pair);
    corrected.events.push({ ...pair.events[2]!, event_ref: "retry" });
    expect(() => assertPreflightPreserved(keys, pair, corrected)).not.toThrow();
  });

  it("matches by key despite independent row permutations and does not reorder the inputs", () => {
    const before = withRejectedCommand();
    before.intents.push(draft(true));
    const after = structuredClone(before);
    after.receipts.reverse();
    after.intents.reverse();
    after.events.reverse();
    const unchanged = structuredClone([before, after]);
    expect(() => assertPreflightPreserved(keys, before, after)).not.toThrow();
    expect([before, after]).toEqual(unchanged);
    after.receipts[0]!.payload_hash = "rewritten";
    expect(() => assertPreflightPreserved(keys, before, after)).toThrow(
      "receipts row lost",
    );
  });

  it("accepts an independently rejected command with no bound order", () => {
    expect(() =>
      assertPreflightPreserved(keys, snapshot(), withRejectedCommand()),
    ).not.toThrow();
  });

  it.each(Object.keys(snapshot()) as (keyof PreflightRows)[])(
    "requires original %s evidence on both sides even if both are equally incomplete",
    (table) => {
      const missing = snapshot();
      missing[table].pop();
      expect(() =>
        assertPreflightPreserved(keys, missing, snapshot()),
      ).toThrow();
      expect(() =>
        assertPreflightPreserved(keys, snapshot(), missing),
      ).toThrow();
      expect(() =>
        assertPreflightPreserved(keys, missing, structuredClone(missing)),
      ).toThrow();
    },
  );

  const changes: [string, (rows: PreflightRows) => void, string][] = [
    [
      "cancelled order",
      (r) => {
        r.orders[0]!.status = "cancelled";
        r.orders[0]!.record_status = "cancelled";
      },
      "original status",
    ],
    [
      "record-only cancellation",
      (r) => (r.orders[0]!.record_status = "cancelled"),
      "record status",
    ],
    [
      "missing JSON version",
      (r) => (r.orders[0]!.record_version = null),
      "record version",
    ],
    [
      "wrong order",
      (r) => (r.orders[0]!.order_id = "another"),
      "original order",
    ],
    [
      "wrong record",
      (r) => (r.orders[0]!.record_order_id = "another"),
      "record order",
    ],
    ["wrong call", (r) => (r.orders[0]!.call_id = null), "original call"],
    [
      "wrong intent",
      (r) => (r.orders[0]!.voice_intent_id = "next"),
      "original intent",
    ],
    [
      "wrong actor",
      (r) => (r.orders[0]!.record_voice_session_id = "foreign"),
      "record session",
    ],
    [
      "missing product",
      (r) => (r.orders[0]!.service_product_code = null),
      "product",
    ],
    [
      "record-only product edit",
      (r) => (r.orders[0]!.record_product_code = "taxi_reservation"),
      "record product",
    ],
    [
      "different product",
      (r) => {
        r.orders[0]!.record_product_code = r.orders[0]!.service_product_code =
          "taxi_reservation";
      },
      "product",
    ],
    ["wrong brand", (r) => (r.sessions[0]!.brand_id = "foreign"), "brand"],
    [
      "extra order without command or call",
      (r) =>
        r.orders.push({
          ...r.orders[0]!,
          order_id: "new",
          record_order_id: "new",
          voice_intent_id: null,
          call_id: null,
        }),
      "one order",
    ],
    [
      "order replaced under the same count",
      (r) => {
        r.orders[0]!.record_order_id = r.orders[0]!.order_id = "new";
      },
      "original order",
    ],
    [
      "cancel intent alone",
      (r) =>
        r.intents.push({
          ...draft(true),
          status: "committed",
          bound_order_id: "original",
        }),
      "bound intent",
    ],
    [
      "committed cancellation missing binding",
      (r) => r.intents.push({ ...draft(true), status: "committed" }),
      "unexpected cancellation",
    ],
    [
      "wrong cancellation target",
      (r) => r.intents.push({ ...draft(true), target_resource_ref: "new" }),
      "unexpected cancellation",
    ],
    [
      "replacement commit",
      (r) => r.intents.push({ ...draft(), status: "committed" }),
      "unexpected replacement",
    ],
    [
      "bound draft",
      (r) => r.intents.push({ ...draft(), target_resource_ref: "new" }),
      "replacement target",
    ],
    [
      "duplicate intent",
      (r) => r.intents.push({ ...draft(), intent_id: "first" }),
      "duplicate intent",
    ],
    [
      "duplicate operation",
      (r) => r.intents.push({ ...draft(), operation_ref: "op-first" }),
      "duplicate operation",
    ],
    [
      "foreign draft",
      (r) => r.intents.push({ ...draft(), voice_session_id: "foreign" }),
      "intent session",
    ],
    [
      "lost intent operation",
      (r) => (r.intents[0]!.operation_ref = " "),
      "missing operation",
    ],
    [
      "wrong intent binding",
      (r) => (r.intents[0]!.bound_order_id = null),
      "original intent",
    ],
    [
      "duplicate command",
      (r) => r.receipts.push({ ...r.receipts[0]! }),
      "duplicate command",
    ],
    [
      "duplicate action under another command",
      (r) => r.receipts.push({ ...r.receipts[0]!, command_id: "other" }),
      "duplicate receipt action key",
    ],
    [
      "receipt scope",
      (r) => (r.receipts[0]!.brand_id = "foreign"),
      "receipt association",
    ],
    [
      "receipt call",
      (r) => (r.receipts[0]!.call_id = "foreign"),
      "receipt association",
    ],
    [
      "receipt action",
      (r) => (r.receipts[0]!.action = "cancel_booking"),
      "receipt association",
    ],
    [
      "receipt version",
      (r) => r.receipts[0]!.result_version++,
      "original receipt",
    ],
    [
      "receipt target",
      (r) => (r.receipts[0]!.order_id = "new"),
      "original receipt",
    ],
    [
      "receipt payload",
      (r) => (r.receipts[0]!.payload_hash = "changed"),
      "receipts row lost",
    ],
    [
      "replaced command and audit",
      (r) => {
        r.receipts[0]!.command_id = r.audits[0]!.command_id = "replaced";
      },
      "original evidence changed",
    ],
    [
      "replaced link",
      (r) => (r.links[0]!.link_id = "other"),
      "original evidence changed",
    ],
    [
      "duplicate link",
      (r) => r.links.push({ ...r.links[0]! }),
      "one order link",
    ],
    [
      "link ownership",
      (r) => (r.links[0]!.ownership_source = "grant_bound_operation"),
      "original order link",
    ],
    [
      "link intent",
      (r) => (r.links[0]!.intent_id = "cancel"),
      "original order link",
    ],
    [
      "link resource",
      (r) => (r.links[0]!.resource_ref = "new"),
      "original order link",
    ],
    [
      "audit operation",
      (r) => (r.audits[0]!.operation_ref = "op-next"),
      "original booking audit",
    ],
    [
      "audit command",
      (r) => (r.audits[0]!.command_id = "other"),
      "original booking audit",
    ],
    [
      "audit answer",
      (r) => (r.audits[0]!.confirmation_id = "other"),
      "original booking audit",
    ],
    [
      "extra audit",
      (r) => r.audits.push({ ...r.audits[0]!, command_id: "other" }),
      "one booking audit",
    ],
    [
      "consumed proposal",
      (r) => r.proposals.push({ ...r.proposals[0]!, proposal_id: "other" }),
      "one confirmed proposal",
    ],
    [
      "consumed answer",
      (r) =>
        r.confirmations.push({
          ...r.confirmations[0]!,
          confirmation_id: "other",
        }),
      "one confirmation",
    ],
    [
      "misbound confirmation",
      (r) => (r.confirmations[0]!.proposal_id = "other"),
      "original confirmation",
    ],
    [
      "cancel completion",
      (r) =>
        r.events.push({
          ...r.events[0]!,
          event_ref: "other",
          event_type: "cancel_booking_completed",
          operation_ref: "op-cancel",
        }),
      "unexpected operation event",
    ],
    [
      "extra create completion",
      (r) =>
        r.events.push({
          ...r.events[0]!,
          event_ref: "other",
          operation_ref: "op-next",
        }),
      "one creation event",
    ],
    [
      "duplicate event",
      (r) => r.events.push({ ...r.events[1]! }),
      "duplicate event",
    ],
    [
      "wrong completed order",
      (r) => (r.events[0]!.public_projection.booking_ref = "new"),
      "original creation event",
    ],
    [
      "wrong request target",
      (r) => (r.events[1]!.public_projection.booking_ref = "new"),
      "replacement request",
    ],
    [
      "unrelated attempt",
      (r) => (r.events[2]!.causation_ref = "other"),
      "preflight request",
    ],
    [
      "success hidden in preflight",
      (r) => (r.events[2]!.public_projection.receipt_status = "succeeded"),
      "preflight projection",
    ],
  ];
  it.each(changes)("rejects %s", (_label, change, message) => {
    const after = rejectedPreview();
    change(after);
    expect(() => assertPreflightPreserved(keys, snapshot(), after)).toThrow(
      message,
    );
  });

  it.each([
    { status: "pending" },
    { status: "succeeded", order_id: "new" },
    { order_id: "original" },
    { error_code: null },
    { result_version: 1 },
  ])("rejects a contradictory command %j", (fields) => {
    const after = withRejectedCommand();
    Object.assign(after.receipts[1]!, fields);
    expect(() => assertPreflightPreserved(keys, snapshot(), after)).toThrow(
      "unexpected replacement command",
    );
  });
});

describe("W7 preflight SQL boundary (mock query only)", () => {
  it("reads once per observation using only the actual call, session, order and create intent", async () => {
    type Pool = ReturnType<ReturnType<typeof createJourneyHarness>["read"]>;
    type Reader = Parameters<typeof readPreflightSnapshot>[0];
    expectTypeOf<Pool>().toMatchTypeOf<Reader>();
    const raw = rejectedPreview();
    raw.orders.push({ ...raw.orders[0]!, order_id: "stray" });
    const query = vi
      .fn<Reader["query"]>()
      .mockResolvedValueOnce({ rows: [snapshot()] })
      .mockResolvedValueOnce({ rows: [raw] });
    const before = await readPreflightSnapshot({ query }, keys);
    const after = await readPreflightSnapshot({ query }, keys);
    expect(query).toHaveBeenCalledTimes(2);
    for (const [, values] of query.mock.calls)
      expect(values).toEqual(["session", "call", "original", "first"]);
    const sql = query.mock.calls[0]![0].replace(/\s+/g, " ");
    expect(sql).not.toMatch(
      /\b(insert|update|delete|merge|limit|distinct)\b|;/i,
    );
    expect(sql.match(/jsonb_agg\(/g)).toHaveLength(9);
    expect(sql).toContain(
      "FROM voice.intent WHERE voice_session_id = $1 OR intent_id = $4",
    );
    expect(sql).toContain(
      "FROM ops.phase1_owned_orders WHERE order_id = $3 OR call_id = $2 OR voice_intent_id IN (SELECT intent_id FROM intents)",
    );
    expect(sql).toContain(
      "OR record#>>'{bookingActor,voiceSessionId}' = $1::uuid::text",
    );
    expect(sql).toContain(
      "FROM voice.command_receipt WHERE call_id = $2 OR intent_id IN (SELECT intent_id FROM intents) OR order_id IN (SELECT order_id FROM orders)",
    );
    expect(sql).toContain(
      "FROM voice.call_resource_link WHERE intent_id IN (SELECT intent_id FROM intents)",
    );
    expect(sql).toContain("OR resource_ref IN (SELECT order_id FROM orders)");
    expect(sql).toContain(
      "FROM voice.booking_audit_intent WHERE command_id IN (SELECT command_id FROM receipts)",
    );
    expect(sql).toContain(
      "FROM voice.confirmation WHERE state IN ('accepted', 'consumed')",
    );
    expect(sql).toContain(
      "FROM voice.proposal WHERE status IN ('confirmed', 'consumed')",
    );
    expect(sql).toContain(
      "FROM voice.application_event WHERE (voice_session_id = $1 OR public_projection->>'booking_ref' = $3)",
    );
    expect(sql).toContain("'cancel_booking_completed'");
    expect(sql).toContain("'booking_replacement_preflight'");
    expect(after).toBe(raw);
    expect(() => assertPreflightPreserved(keys, before, after)).toThrow(
      "one order",
    );
  });

  it("fails closed for no result, ambiguous results or query errors", async () => {
    for (const rows of [[], [snapshot(), snapshot()]]) {
      await expect(
        readPreflightSnapshot({ query: async () => ({ rows }) }, keys),
      ).rejects.toThrow("one preflight snapshot");
    }
    await expect(
      readPreflightSnapshot(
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
