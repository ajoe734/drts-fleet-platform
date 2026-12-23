import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  syncRebookFollowupAfterCreation,
  readRebookFollowupOnReconnect,
} from "../../../apps/api/src/modules/voice-booking/rebooking/followup-transaction";
import {
  assertRebookFollowupSequence,
  readRebookFollowupSnapshot,
  type RebookFollowupObservation,
} from "../../integration/voice-customer-service/w7-rebook/followup-readback";
import { assertRebookOperationProjections } from "../../integration/voice-customer-service/w7-rebook/operation-projection";
import type {
  RebookKeys,
  RebookRows,
} from "../../integration/voice-customer-service/w7-rebook/operation-readback";

const keys = {
  session: { sid: "session", callId: "call", brandId: "brand" },
  taskRef: "task_rebook_1",
  attemptRef: "rebook_1",
  originalVersion: 1,
  originalOrderId: "old",
  original: { intentId: "original", operationRef: "op-original" },
  cancellation: { intentId: "cancel", operationRef: "op_cancel_rebook_1" },
  replacement: { intentId: "create", operationRef: "op_new_rebook_1" },
};
const session = {
  voice_session_id: keys.session.sid,
  call_id: keys.session.callId,
};
const at = "2026-12-12T01:00:00.000Z";
const outcomes = {
  failed: {
    state: "failed",
    source: "application_event",
    errorCode: "ORDER_VERSION_CHANGED",
  },
  rejected: {
    state: "failed",
    source: "command_receipt",
    errorCode: "BOOKING_REQUIREMENTS_INVALID",
  },
  drafting: { state: "drafting" },
  committed: { state: "succeeded", orderId: "new" },
} as const;

// Synthetic inputs to the existing independent operation checks. The original
// create owns the only command after cancellation and a failed replacement.
function operations(status: keyof typeof outcomes): RebookRows {
  const rows: RebookRows = {
    sessions: [{ ...session, brand_id: keys.session.brandId }],
    intents: [
      {
        voice_session_id: session.voice_session_id,
        intent_id: keys.cancellation.intentId,
        operation_ref: keys.cancellation.operationRef,
        action: "cancel_booking",
        effect: "cancel_booking",
        status: "committed",
        target_resource_type: "order",
        target_resource_ref: "old",
        bound_order_id: "old",
      },
    ],
    receipts: [],
    orders: [],
    links: [],
    audits: [],
    events: [],
  };
  const action = "create_owned_order";
  const effect = "create_booking";
  for (const op of [keys.original, keys.replacement]) {
    const { intentId: intent_id, operationRef: operation_ref } = op;
    const original = op === keys.original;
    const order_id = original ? "old" : status === "committed" ? "new" : null;
    rows.intents.push({
      voice_session_id: session.voice_session_id,
      intent_id,
      operation_ref,
      action,
      effect,
      status: original ? "committed" : status,
      target_resource_type: null,
      target_resource_ref: order_id,
      bound_order_id: order_id,
    });
    if (!order_id) continue;
    const command_id = "cmd-" + intent_id;
    const orderStatus = original ? "cancelled" : "created";
    rows.orders.push({
      order_id,
      voice_intent_id: intent_id,
      call_id: session.call_id,
      status: orderStatus,
      record_status: orderStatus,
      record_order_id: order_id,
      record_voice_session_id: session.voice_session_id,
      aggregate_version: original ? 2 : 1,
      service_product_code: original ? "taxi_realtime" : "taxi_reservation",
    });
    rows.receipts.push({
      command_id,
      intent_id,
      action,
      order_id,
      brand_id: keys.session.brandId,
      call_id: session.call_id,
      status: "succeeded",
      result_version: 1,
      error_code: null,
    });
    rows.links.push({
      ...session,
      intent_id,
      link_id: "link-" + intent_id,
      resource_type: "order",
      resource_ref: order_id,
      ownership_source: "receipt_bound",
    });
    rows.audits.push({
      command_id,
      intent_id,
      operation_ref,
      order_id,
      call_id: session.call_id,
    });
  }
  if (status === "rejected") {
    rows.receipts.push({
      command_id: "rejection",
      intent_id: keys.replacement.intentId,
      brand_id: keys.session.brandId,
      call_id: session.call_id,
      action,
      status,
      order_id: null,
      result_version: 2,
      error_code: outcomes.rejected.errorCode,
    });
  } else if (status !== "drafting") {
    const operation_ref = keys.replacement.operationRef;
    rows.events.push({
      voice_session_id: session.voice_session_id,
      operation_ref,
      event_type:
        status === "failed"
          ? "create_booking_failed"
          : "create_booking_completed",
      public_projection: {
        operation_ref,
        effect,
        ...(status === "failed"
          ? { receipt_status: "failed", error_code: outcomes.failed.errorCode }
          : {
              receipt_status: "succeeded",
              status: "created",
              booking_ref: "new",
            }),
      },
    });
  }
  return rows;
}

const step = {
  taskRef: keys.taskRef,
  voiceSessionId: keys.session.sid,
  resourceRefs: ["old"],
  resourceVersions: { old: "1" },
};
const verified = {
  binding: {
    callId: keys.session.callId,
    attemptRef: keys.attemptRef,
    bookingRef: keys.originalOrderId,
    originalVersion: keys.originalVersion,
  },
  cancellation: {
    ...step,
    ...keys.cancellation,
    effect: "cancel_booking" as const,
  },
  creation: { ...step, ...keys.replacement, effect: "create_booking" as const },
};

// Simulate pg data I/O only. The actual transaction entrypoints, event writer,
// receipt projections, recovery and response renderer run unchanged. Capture
// the INSERT parameters independently of the returned progress/response.
// This does not execute PostgreSQL or establish VA-B11 acceptance.
function journey() {
  const events: Record<string, unknown>[] = [];
  let rows: RebookRows;
  let loseAck = false;
  let execution = 0;
  async function query(sql: string, params: unknown[] = []) {
    if (sql === "COMMIT" && loseAck) {
      loseAck = false;
      throw new Error("lost acknowledgement");
    }
    if (/^(BEGIN|ROLLBACK|COMMIT|SET TRANSACTION)/.test(sql))
      return { rows: [] };
    const timestamps = { created_at: at, updated_at: at };
    if (sql.includes("FROM voice.session"))
      return {
        rows: [
          {
            ...session,
            ...timestamps,
            resource_scope_id: "scope",
            route_profile_version: 2,
            control_owner: "ai",
            lease_epoch: 3,
            session_version: 4,
          },
        ],
      };
    if (sql.includes("FROM voice.resource_scope"))
      return { rows: [{ scope_id: "scope", brand_id: keys.session.brandId }] };
    if (sql.includes("FROM voice.intent")) {
      const intent = rows.intents.find(
        (i) =>
          i.voice_session_id === params[0] && i.operation_ref === params[1],
      )!;
      if (!sql.includes("JOIN voice.command_receipt"))
        return { rows: [{ ...intent, ...timestamps, task_ref: keys.taskRef }] };
      const command = rows.receipts.find(
        (r) => r.intent_id === intent.intent_id,
      );
      return {
        rows: [
          {
            ...intent,
            ...command,
            ...timestamps,
            task_ref: keys.taskRef,
            intent_status: intent.status,
            receipt_status: command?.status ?? null,
            intent_updated_at: at,
          },
        ],
      };
    }
    if (sql.startsWith("INSERT INTO voice.application_event")) {
      const [
        event_ref,
        voice_session_id,
        task_ref,
        operation_ref,
        handoff_ref,
        resource_version,
        causation_ref,
        event_type,
        json,
        timestamp,
      ] = params;
      const row = {
        application_event_id: "event-" + events.length,
        event_sequence: String(7 + events.length),
        event_ref,
        voice_session_id,
        task_ref,
        operation_ref,
        handoff_ref,
        resource_version,
        causation_ref,
        event_type,
        public_projection: JSON.parse(String(json)),
        occurred_at: new Date(String(timestamp)),
        created_at: new Date(String(timestamp)),
      };
      events.push(row);
      return { rows: [structuredClone(row)] };
    }
    if (sql.startsWith("SELECT * FROM voice.application_event"))
      return { rows: structuredClone(events) };
    throw new Error("unexpected writer query: " + sql);
  }
  const repo = new VoiceBookingRepository({
    isEnabled: () => true,
    getActiveTransactionClient: () => null,
    connect: async () => ({ query, release() {} }),
    query,
  } as unknown as DatabaseService);
  const read = (op: RebookKeys["cancellation"]) =>
    repo.findOperationReceiptByExecutionRef(keys.session.sid, op.operationRef);

  const connect = vi.fn(async () => ({
    release: vi.fn(),
    query: vi.fn(async (sql: string) => {
      if (sql.startsWith("BEGIN") || sql === "COMMIT") return { rows: [] };
      if (sql.includes("WITH sessions AS"))
        return { rows: [structuredClone(rows)] };
      if (sql.includes("FROM voice.application_event"))
        return { rows: structuredClone(events) };
      throw new Error("unexpected snapshot query: " + sql);
    }),
  }));
  const pool = { connect } as unknown as Pick<Pool, "connect">;
  async function observe(
    status: keyof typeof outcomes,
    entry: RebookFollowupObservation["entry"] = "sync",
    executionRef = "exec-" + ++execution,
  ): Promise<RebookFollowupObservation> {
    rows = operations(status);
    loseAck = entry === "lost_ack";
    const run =
      entry === "read"
        ? readRebookFollowupOnReconnect
        : syncRebookFollowupAfterCreation;
    const result = await run(
      repo,
      {
        voiceSessionId: keys.session.sid,
        resourceScopeId: "scope",
        routeProfileVersion: 2,
        leaseEpoch: 3,
        sessionVersion: 4,
        controlOwner: "ai",
        executionRef,
      },
      verified,
    );
    return {
      ...(await readRebookFollowupSnapshot(pool, keys)),
      expected: outcomes[status],
      cancellation: await read(keys.cancellation),
      replacement: await read(keys.replacement),
      result,
      entry,
      executionRef,
    };
  }
  return { observe, connect };
}

describe("independent rebook follow-up", () => {
  it.each([0, 2])(
    "rejects %i pending rows despite two correct operations",
    async (count) => {
      const observed = await journey().observe("failed");
      expect(observed.cancellation?.state).toBe("succeeded");
      expect(observed.replacement?.state).toBe("failed");
      assertRebookFollowupSequence(keys, [observed]);
      if (count === 0) observed.followups.pop();
      else
        observed.followups.push({
          ...observed.followups[0]!,
          applicationEventId: "extra",
          eventSequence: 8,
          eventRef: "duplicate",
        });
      assertRebookOperationProjections(keys, observed);
      expect(() => assertRebookFollowupSequence(keys, [observed])).toThrow(
        "follow-up count",
      );
    },
  );

  it("retains the failed creation and the same opening across retry and reconnect", async () => {
    const { observe } = journey();
    const first = await observe("failed");
    const replay = await observe("failed");
    const read = await observe("failed", "read");
    assertRebookFollowupSequence(keys, [first, replay, read]);
    expect(read.result.response.message).toBe(
      "原訂單已取消。新訂單建立失敗。已登記後續追蹤。",
    );
    replay.followups = first.followups;
    expect(() => assertRebookFollowupSequence(keys, [first, replay])).toThrow(
      "reused follow-up snapshot",
    );
  });

  it("distinguishes an unconfirmed read from a required tracking write", async () => {
    const observed = await journey().observe("failed", "read");
    assertRebookFollowupSequence(keys, [observed]);
    expect(observed.result.response.message).toBe(
      "原訂單已取消。新訂單建立失敗。是否已登記後續追蹤仍待確認。",
    );
    observed.entry = "sync";
    expect(() => assertRebookFollowupSequence(keys, [observed])).toThrow(
      "follow-up count",
    );
  });

  it("cannot substitute a different failure code behind matching tracking and reply", async () => {
    const observed = await journey().observe("failed");
    observed.rows.events[0]!.public_projection.error_code =
      "CAPABILITY_UNAVAILABLE";
    expect(() => assertRebookFollowupSequence(keys, [observed])).toThrow(
      "unexpected operation outcome",
    );
  });

  it("keeps a rolled-back draft unconfirmed, then resolves once after the same proposal succeeds", async () => {
    const { observe } = journey();
    const first = await observe("drafting");
    const retry = await observe("committed");
    expect(retry.result.progress).toMatchObject({
      kind: "resolved",
      eventAction: "recorded",
    });
    const replay = await observe("committed");
    replay.followups.reverse();
    for (const table of Object.values(replay.rows)) table.reverse();
    assertRebookFollowupSequence(keys, [first, retry, replay]);
    expect(first.result.response.creation).toBe("新訂單的建立結果待確認。");
    expect(replay.result.response.message).toBe(
      "原訂單已取消。新訂單已建立。後續追蹤已完成。",
    );
  });
});

describe("independent SQL observation", () => {
  it("checks out one read-only snapshot per call and binds both operations and the preflight identity", async () => {
    const { observe, connect } = journey();
    const first = await observe("failed");
    const replay = await observe("failed");
    expect(connect).toHaveBeenCalledTimes(2);
    const clients = await Promise.all(
      connect.mock.results.map((call) => call.value),
    );
    expect(clients[0]).not.toBe(clients[1]);
    const key =
      "rebook_followup_a194c656bdf9195acde9a58bdd038f6485919c5af1520ea8776ebdb8aa73d2f8";
    for (const client of clients) {
      expect(client.query.mock.calls).toEqual([
        ["BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY"],
        [
          expect.stringContaining("FROM voice.command_receipt"),
          expect.any(Array),
        ],
        [
          expect.stringContaining("FROM voice.application_event"),
          [
            "session",
            ["op_cancel_rebook_1", "op_new_rebook_1"],
            "rebook_1",
            key,
            [key + "_opened", key + "_resolved"],
          ],
        ],
        ["COMMIT"],
      ]);
      const sql = client.query.mock.calls[2]![0];
      expect(sql).toMatch(/voice_session_id = \$1 OR operation_ref = ANY/);
      expect(sql).toContain("public_projection->>'cancelOperationRef'");
      expect(sql).toContain("public_projection->>'createOperationRef'");
      expect(sql).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|DISTINCT|LIMIT|JOIN)\b/i,
      );
      expect(client.release).toHaveBeenCalledExactlyOnceWith(false);
    }
    expect(first.followups).not.toBe(replay.followups);
    expect(first.followups[0]).not.toBe(first.result.progress.pendingEvent);
    assertRebookFollowupSequence(keys, [first, replay]);
  });

  it("propagates a failed event SELECT and discards the open checkout", async () => {
    const release = vi.fn();
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [operations("failed")] })
      .mockRejectedValueOnce(new Error("event read failed"));
    const pool = {
      connect: async () => ({ query, release }),
    } as unknown as Pick<Pool, "connect">;
    await expect(readRebookFollowupSnapshot(pool, keys)).rejects.toThrow(
      "event read failed",
    );
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
  });
});

describe("follow-up identity and history", () => {
  it.each([
    ["voiceSessionId", "other-session"],
    ["eventRef", "wrong-ref"],
    ["operationRef", keys.cancellation.operationRef],
    ["taskRef", "task_rebook_other"],
    ["resourceVersion", "2"],
    ["handoffRef", "human"],
    ["causationRef", "later-execution"],
    ["eventSequence", 0],
  ] as const)(
    "rejects a wrong pending %s even when reported by the transaction",
    async (field, value) => {
      const observed = await journey().observe("failed");
      Object.assign(observed.followups[0]!, { [field]: value });
      Object.assign(observed.result.progress.pendingEvent!, { [field]: value });
      expect(() => assertRebookFollowupSequence(keys, [observed])).toThrow(
        /event/,
      );
    },
  );

  it.each([
    ["schemaVersion", 2],
    ["followupKey", "rebook_followup_" + "f".repeat(64)],
    ["followupStatus", "resolved"],
    ["brandId", "other-brand"],
    ["attemptRef", "rebook_other"],
    ["bookingRef", "new"],
    ["replacementOrderId", "old"],
    ["cancelOperationRef", keys.original.operationRef],
    ["createOperationRef", keys.cancellation.operationRef],
    ["formalCaseAccepted", true],
    ["caseIntakeStatus", "accepted"],
    ["resolvedFromEventRef", "unrelated"],
  ] as const)(
    "rejects pending projection drift in %s",
    async (field, value) => {
      const observed = await journey().observe("failed");
      observed.followups[0]!.publicProjection[field] = value;
      expect(() => assertRebookFollowupSequence(keys, [observed])).toThrow(
        "unexpected pending event",
      );
    },
  );

  it.each(["cancellation", "creation"] as const)(
    "checks the entire embedded %s receipt",
    async (field) => {
      const observed = await journey().observe("failed");
      observed.followups[0]!.publicProjection[field] =
        field === "creation" ? observed.cancellation : observed.replacement;
      expect(() => assertRebookFollowupSequence(keys, [observed])).toThrow(
        "unexpected pending event",
      );
    },
  );

  it("requires both validated public views to belong to the original task", async () => {
    const observed = await journey().observe("failed");
    observed.replacement!.taskRef = "task_rebook_foreign";
    assertRebookOperationProjections(keys, observed);
    expect(() => assertRebookFollowupSequence(keys, [observed])).toThrow(
      "create task",
    );
  });

  it("catches an extra opening from another session on replay", async () => {
    const { observe } = journey();
    const first = await observe("failed");
    const replay = await observe("failed");
    replay.followups.push({
      ...first.followups[0]!,
      voiceSessionId: "foreign",
      eventRef: "extra",
      applicationEventId: "extra",
    });
    expect(() => assertRebookFollowupSequence(keys, [first, replay])).toThrow(
      "follow-up count",
    );
  });

  it("never silently replaces a terminal failure with success on the same proposal", async () => {
    const { observe } = journey();
    const failed = await observe("failed");
    const overwritten = await observe("committed");
    expect(() =>
      assertRebookFollowupSequence(keys, [failed, overwritten]),
    ).toThrow("events row lost or changed");
  });
});

describe("resolution and passenger reply", () => {
  it("keeps tracking unconfirmed until each write is durable", async () => {
    const { observe } = journey();
    const before = await observe("drafting", "read");
    const opened = await observe("drafting", "sync", "x".repeat(160));
    const interim = await observe("committed", "read");
    const resolved = await observe("committed", "lost_ack");
    const recovered = await observe("committed", "read");
    const history = [before, opened, interim, resolved, recovered];
    assertRebookFollowupSequence(keys, history);
    expect(before.result.response.followup).toBe(
      "是否已登記後續追蹤仍待確認。",
    );
    expect(opened.followups[0]!.causationRef).toBeNull();
    expect(interim.result.response.followup).toBe(
      "已有追蹤紀錄，是否完成追蹤仍待確認。",
    );
    expect(recovered.result.progress).toMatchObject({
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
    });
    interim.result.response = resolved.result.response;
    expect(() => assertRebookFollowupSequence(keys, history)).toThrow(
      "reply contradicts",
    );
  });

  it("tracks a command rejection without claiming an order or formal intake", async () => {
    const { observe } = journey();
    const first = await observe("rejected", "lost_ack");
    const replay = await observe("rejected");
    assertRebookFollowupSequence(keys, [first, replay]);
    expect(replay.result.response.message).toBe(
      "原訂單已取消。建立新訂單的請求被拒絕。已登記後續追蹤。",
    );
  });

  it.each([
    ["missing", "follow-up count"],
    ["duplicate", "follow-up count"],
    ["orphan", "pending event lost"],
    ["substituted opening", "pending event lost"],
    ["causationRef", "unexpected resolved event"],
    ["resolvedFromEventRef", "unexpected resolved event"],
    ["replacementOrderId", "unexpected resolved event"],
    ["creation", "unexpected resolved event"],
    ["sequence", "resolution before opening"],
    ["event id", "reused event id"],
  ])("rejects a bad resolution (%s)", async (fault, reason) => {
    const { observe } = journey();
    const first = await observe("drafting");
    const retry = await observe("committed");
    const [opening, closing] = retry.followups;
    if (!opening || !closing) throw new Error("incomplete fixture");
    switch (fault) {
      case "missing":
        retry.followups.pop();
        break;
      case "duplicate":
        retry.followups.push({
          ...closing,
          applicationEventId: "extra",
          eventRef: "extra",
          eventSequence: 9,
        });
        break;
      case "orphan":
        retry.followups[0] = closing;
        break;
      case "substituted opening":
        opening.applicationEventId = "different";
        break;
      case "causationRef":
        closing.causationRef = retry.executionRef;
        break;
      case "resolvedFromEventRef":
        closing.publicProjection.resolvedFromEventRef = "other-open";
        break;
      case "replacementOrderId":
        closing.publicProjection.replacementOrderId = "old";
        break;
      case "creation":
        closing.publicProjection.creation = first.replacement;
        break;
      case "sequence":
        closing.eventSequence = opening.eventSequence - 1;
        break;
      case "event id":
        closing.applicationEventId = opening.applicationEventId;
        break;
    }
    expect(() => assertRebookFollowupSequence(keys, [first, retry])).toThrow(
      reason,
    );
  });

  it("rejects a changed closing on replay even with a matching reported event", async () => {
    const { observe } = journey();
    const opened = await observe("drafting");
    const resolved = await observe("committed");
    const replay = await observe("committed");
    replay.followups[1]!.applicationEventId = "new-id";
    replay.result.progress.resolvedEvent!.applicationEventId = "new-id";
    expect(() =>
      assertRebookFollowupSequence(keys, [opened, resolved, replay]),
    ).toThrow("resolved event lost or changed");
  });

  it("requires a distinct product even when all order references agree", async () => {
    const { observe } = journey();
    const first = await observe("drafting");
    const retry = await observe("committed");
    retry.rows.orders.find(
      (row) => row.order_id === "new",
    )!.service_product_code = "taxi_realtime";
    assertRebookOperationProjections(keys, [first, retry]);
    expect(() => assertRebookFollowupSequence(keys, [first, retry])).toThrow(
      "replacement product",
    );
  });

  it.each([
    ["eventAction", "recorded"],
    ["pendingEvent", null],
    ["formalCaseAccepted", true],
    ["caseIntakeStatus", "accepted"],
    ["needsFollowup", false],
    ["creation", null],
  ] as const)(
    "rejects conflicting replay progress for %s",
    async (field, value) => {
      const { observe } = journey();
      const first = await observe("failed");
      const replay = await observe("failed");
      Object.assign(replay.result.progress, { [field]: value });
      expect(() => assertRebookFollowupSequence(keys, [first, replay])).toThrow(
        "progress contradicts",
      );
    },
  );

  it.each([
    ["cancellation", "原訂單取消失敗。"],
    ["creation", "新訂單已建立。"],
    ["followup", "後續追蹤已完成。"],
    ["message", "原訂單已取消。新訂單建立失敗。案件已正式受理。"],
  ] as const)("rejects a contradictory passenger %s", async (field, value) => {
    const observed = await journey().observe("failed");
    observed.result.response[field] = value;
    expect(() => assertRebookFollowupSequence(keys, [observed])).toThrow(
      "reply contradicts",
    );
  });
});
