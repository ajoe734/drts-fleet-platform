import { describe, expect, it } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import {
  VoiceBookingRepository,
  type VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { assessRebookFollowup } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-policy";
import {
  readRebookFollowup,
  type VerifiedRebookPreflight,
} from "../../../apps/api/src/modules/voice-booking/rebooking/followup-readback";

const sid = "10000000-0000-4000-8000-000000000001";
const scopeId = "10000000-0000-4000-8000-000000000002";
const cancelId = "10000000-0000-4000-8000-000000000003";
const createId = "10000000-0000-4000-8000-000000000004";
const callId = "call-1";
const brandId = "brand-1";
const taskRef = "task_rebook_2d09743346100d827e99f481a331e13d";
const attemptRef = "rebook_32da5be1f903";
const cancelOp = `op_cancel_${attemptRef}`;
const createOp = `op_new_${attemptRef}`;
const bookingRef = "original";
const replacement = "replacement";
const now = "2026-12-12T03:00:00.000Z";
const step = {
  voiceSessionId: sid,
  taskRef,
  resourceRefs: [bookingRef],
  resourceVersions: { [bookingRef]: "7" },
};
const verified: VerifiedRebookPreflight = {
  binding: { attemptRef, callId, bookingRef, originalVersion: 7 },
  cancellation: {
    ...step,
    intentId: cancelId,
    operationRef: cancelOp,
    effect: "cancel_booking",
  },
  creation: {
    ...step,
    intentId: createId,
    operationRef: createOp,
    effect: "create_booking",
  },
};

type Previous = NonNullable<Parameters<typeof readRebookFollowup>[4]>;
type Row = Record<string, unknown>;

// Only the database transport is substituted. Return the selected V0086 /
// V0147 fields, leaving both repository mappers and the policy in production.
function fixture() {
  const timestamps = { created_at: now, updated_at: now };
  const session = {
    ...timestamps,
    voice_session_id: sid,
    resource_scope_id: scopeId,
    call_id: callId,
  };
  const intent = {
    ...timestamps,
    voice_session_id: sid,
    task_ref: taskRef,
    current_draft_version: 0,
  };
  const cancel = {
    ...intent,
    intent_id: cancelId,
    operation_ref: cancelOp,
    effect: "cancel_booking",
    action: "cancel_booking",
    status: "committed",
    bound_order_id: bookingRef,
    target_resource_type: "order",
    target_resource_ref: bookingRef,
  };
  const create = {
    ...intent,
    intent_id: createId,
    operation_ref: createOp,
    effect: "create_booking",
    action: "create_owned_order",
    status: "drafting",
    bound_order_id: null,
    target_resource_type: null,
    target_resource_ref: null,
  };
  const rows: Record<
    "session" | "scope" | "cancel" | "create" | "cancellation" | "creation",
    Row | null
  > = {
    session,
    scope: { scope_id: scopeId, brand_id: brandId },
    cancel,
    create,
    cancellation: {
      ...cancel,
      intent_status: cancel.status,
      intent_updated_at: now,
    },
    creation: {
      ...create,
      intent_status: create.status,
      intent_updated_at: now,
    },
  };
  const queries: [string, readonly unknown[]][] = [];
  const database: Pick<DatabaseService, "isEnabled" | "query"> = {
    isEnabled: () => true,
    query() {
      throw new Error("query escaped the transaction");
    },
  };
  const repo = new VoiceBookingRepository(database as DatabaseService);
  const tx = {
    async query(sql: string, params: readonly unknown[]) {
      expect(this).toBe(tx);
      expect(sql).toMatch(/^SELECT /);
      let key: keyof typeof rows;
      if (sql.includes("FROM voice.session")) key = "session";
      else if (sql.includes("FROM voice.resource_scope")) key = "scope";
      else {
        expect(sql).toContain("FROM voice.intent");
        expect(sql).toMatch(
          /voice_session_id = \$1 AND (?:i\.)?operation_ref = \$2/,
        );
        expect([cancelOp, createOp]).toContain(params[1]);
        if (sql.includes("LEFT JOIN voice.command_receipt")) {
          key = params[1] === cancelOp ? "cancellation" : "creation";
        } else {
          key = params[1] === cancelOp ? "cancel" : "create";
        }
      }
      queries.push([key, params]);
      return { rows: rows[key] ? [rows[key]] : [] };
    },
  } as VoiceQueryExecutor;
  return {
    rows,
    queries,
    read: (
      previous?: Previous,
      input: VerifiedRebookPreflight | null = verified,
    ) => readRebookFollowup(repo, tx, sid, input, previous),
  };
}

const command = {
  brand_id: brandId,
  call_id: callId,
  result_version: 1,
  receipt_status: "pending",
  receipt_updated_at: now,
  order_id: null,
};
const bound = {
  status: "committed",
  bound_order_id: replacement,
  target_resource_ref: replacement,
};
const unresolved = {
  kind: "undetermined",
  needsFollowup: null,
  followupKey: null,
};

function assessed(result: Awaited<ReturnType<typeof readRebookFollowup>>) {
  if (result.kind !== "assessed") throw new Error(result.reason);
  return result;
}

describe("VA-B11 session-scoped rebooking readback", () => {
  it("requires a verified preflight before looking up any operation", async () => {
    const { read, queries } = fixture();
    expect(await read(undefined, null)).toMatchObject({
      ...unresolved,
      reason: "unverified_attempt",
    });
    expect(queries).toHaveLength(0);
  });

  it("reads the session, both intents and both projections on the caller's executor", async () => {
    const { read, rows, queries } = fixture();
    rows.create!.status = "failed";
    rows.creation!.intent_status = "failed";
    const result = assessed(await read());
    expect(queries).toEqual([
      ["session", [sid]],
      ["scope", [scopeId]],
      ["cancel", [sid, cancelOp]],
      ["create", [sid, createOp]],
      ["cancellation", [sid, cancelOp]],
      ["creation", [sid, createOp]],
    ]);
    expect(result).toMatchObject({
      attempt: {
        voiceSessionId: sid,
        brandId,
        callId,
        taskRef,
        attemptRef,
        bookingRef,
        cancelIntentId: cancelId,
        createIntentId: createId,
        replacementOrderId: null,
      },
      cancellation: {
        actionKey: cancelOp,
        state: "succeeded",
        resourceRef: bookingRef,
      },
      creation: { actionKey: createOp, state: "failed", resourceRef: null },
      needsFollowup: true,
      followupKey: expect.stringMatching(/^rebook_followup_/),
    });
    expect(result).toEqual({
      ...assessRebookFollowup(result.attempt, result),
      attempt: result.attempt,
    });
  });

  it("retains the last verified pair through missing rows, late success and older replays", async () => {
    const { read, rows } = fixture();
    const missing = assessed(await read());
    expect(missing).toMatchObject({ creation: null, needsFollowup: true });
    rows.cancellation = null;
    Object.assign(rows.creation!, command);
    const pending = assessed(await read(missing));
    expect(pending).toMatchObject({
      cancellation: missing.cancellation,
      creation: { state: "pending", receiptVersion: 1 },
      needsFollowup: true,
    });
    Object.assign(rows.create!, bound);
    Object.assign(rows.creation!, bound, {
      intent_status: "committed",
      receipt_status: "succeeded",
      order_id: replacement,
      result_version: 2,
    });
    const success = assessed(await read(pending));
    expect(success).toMatchObject({
      attempt: { replacementOrderId: replacement },
      cancellation: missing.cancellation,
      creation: {
        actionKey: `${brandId}:${callId}:${createId}:create_owned_order`,
        resourceRef: replacement,
        state: "succeeded",
        receiptVersion: 2,
      },
      needsFollowup: false,
      followupKey: missing.followupKey,
    });
    Object.assign(rows.creation!, command);
    expect(await read(success)).toEqual(success);
    rows.creation = null;
    expect(await read(success)).toEqual(success);
  });

  it("keeps verified unknown evidence when the draft still has no receipt", async () => {
    const { read, rows } = fixture();
    const missing = assessed(await read());
    // The repository projects a draft as null. Only the previous verified
    // pair carries unknown here, never a synthetic command_receipt status.
    const prior = assessRebookFollowup(missing.attempt, {
      cancellation: missing.cancellation,
      creation: {
        actionKey: createOp,
        operationRef: createOp,
        taskRef,
        effect: "create_booking",
        state: "unknown",
        receiptVersion: 1,
        resourceType: null,
        resourceRef: null,
        updatedAt: now,
      },
    });
    if (prior.kind !== "assessed") throw new Error(prior.reason);
    const unknown = assessed(
      await read({ ...prior, attempt: missing.attempt }),
    );
    expect(unknown).toMatchObject({
      needsFollowup: true,
      creation: { state: "unknown" },
      followupKey: missing.followupKey,
    });

    // A synchronous creation writes its first command at version one,
    // the same version as the earlier intent-only projection.
    Object.assign(rows.create!, bound);
    Object.assign(rows.creation!, bound, command, {
      intent_status: "committed",
      receipt_status: "succeeded",
      order_id: replacement,
    });
    expect(await read(unknown)).toMatchObject({
      needsFollowup: false,
      creation: {
        state: "succeeded",
        receiptVersion: 1,
        resourceRef: replacement,
      },
      followupKey: missing.followupKey,
    });
  });

  it("propagates a transaction read error instead of treating it as a missing receipt", async () => {
    const { read, rows } = fixture();
    const previous = assessed(await read());
    const failure = new Error("receipt read failed");
    Object.defineProperty(rows, "creation", {
      get() {
        throw failure;
      },
    });
    await expect(read(previous)).rejects.toBe(failure);
  });

  it.each(["cancellation", "creation"] as const)(
    "leaves a same-version %s conflict unresolved",
    async (side) => {
      const { rows, read } = fixture();
      Object.assign(rows.cancellation!, command, {
        receipt_status: "succeeded",
        order_id: bookingRef,
      });
      Object.assign(rows.creation!, command);
      const previous = assessed(await read());
      rows[side]!.receipt_status = "rejected";
      expect(await read(previous)).toMatchObject({
        ...unresolved,
        reason: `${side}_version_conflict`,
        creation: null,
        cancellation: side === "creation" ? previous.cancellation : null,
      });
      expect(previous.needsFollowup).toBe(true);
    },
  );

  it("does not use an earlier success to mask an unverified new order", async () => {
    const { rows, read } = fixture();
    Object.assign(rows.create!, bound);
    Object.assign(rows.creation!, bound, command, {
      intent_status: "committed",
      receipt_status: "succeeded",
      order_id: replacement,
    });
    const previous = assessed(await read());
    expect(previous.needsFollowup).toBe(false);
    rows.creation!.order_id = "other";
    expect(await read(previous)).toMatchObject({
      ...unresolved,
      reason: "unverified_creation",
    });
    rows.create = null;
    expect(await read(previous)).toMatchObject({
      ...unresolved,
      reason: "unverified_attempt",
    });
  });
});

describe("VA-B11 preflight and intent identity", () => {
  it.each([
    ["cancellation", { operationRef: createOp }],
    ["creation", { operationRef: "op_new_rebook_corrected" }],
    ["creation", { taskRef: "task_rebook_other" }],
    ["cancellation", { voiceSessionId: "elsewhere" }],
    ["creation", { effect: "cancel_booking" }],
    ["cancellation", { resourceRefs: ["other"] }],
    ["creation", { resourceVersions: { [bookingRef]: "8" } }],
    ["binding", { originalVersion: 0 }],
    ["binding", { callId: "other" }],
    ["binding", { attemptRef: "rebook_other" }],
    ["binding", { bookingRef: "other" }],
  ] as const)(
    "rejects mismatched %s preflight evidence (%#)",
    async (part, change) => {
      const { read } = fixture();
      const input = { ...verified, [part]: { ...verified[part], ...change } };
      expect(await read(undefined, input)).toMatchObject({
        ...unresolved,
        reason: "unverified_attempt",
      });
    },
  );

  it.each(["session", "scope", "cancel", "create"] as const)(
    "cannot reconstruct a missing %s from the previous pair",
    async (key) => {
      const { rows, read } = fixture();
      const previous = assessed(await read());
      rows[key] = null;
      expect(await read(previous)).toMatchObject({
        ...unresolved,
        reason: "unverified_attempt",
      });
    },
  );

  it.each([
    ["session", { voice_session_id: "other" }],
    ["session", { call_id: "other" }],
    ["scope", { scope_id: "other" }],
    ["scope", { brand_id: "" }],
    ["cancel", { voice_session_id: "other" }],
    ["create", { voice_session_id: "other" }],
    ["cancel", { task_ref: "task_rebook_other" }],
    ["create", { task_ref: null }],
    ["cancel", { intent_id: "other" }],
    ["create", { intent_id: cancelId }],
    ["cancel", { action: "create_owned_order" }],
    ["create", { action: "create_booking" }],
    ["cancel", { effect: "change_booking" }],
    ["create", { effect: null }],
    ["cancel", { operation_ref: createOp }],
    ["create", { operation_ref: "op_new_rebook_other" }],
    ["cancel", { target_resource_type: "customer_case" }],
    ["cancel", { target_resource_ref: "other" }],
    ["cancel", { bound_order_id: null }],
    ["cancel", { bound_order_id: "other" }],
    [
      "create",
      { ...bound, bound_order_id: bookingRef, target_resource_ref: bookingRef },
    ],
    ["create", { target_resource_type: "customer_case" }],
    ["create", { ...bound, target_resource_ref: "other" }],
  ] as const)(
    "does not rely on a foreign or incomplete %s row (%#)",
    async (key, change) => {
      const { rows, read } = fixture();
      Object.assign(rows[key]!, change);
      expect(await read()).toMatchObject({
        ...unresolved,
        reason: "unverified_attempt",
      });
    },
  );

  it("does not accept an order ID from the command or the caller in place of an intent binding", async () => {
    const { rows, read } = fixture();
    Object.assign(rows.creation!, command, {
      receipt_status: "succeeded",
      order_id: replacement,
    });
    const extra = { ...verified, replacementOrderId: replacement };
    expect(await read(undefined, extra)).toMatchObject({
      ...unresolved,
      reason: "unverified_creation",
      cancellation: { state: "succeeded", resourceRef: bookingRef },
    });
  });

  it.each([
    ["cancel", { status: "failed" }],
    ["create", { status: "committed" }],
    ["create", { ...bound, status: "drafting" }],
  ] as const)(
    "rejects contradictory %s commit and order bindings (%#)",
    async (key, change) => {
      const { rows, read } = fixture();
      Object.assign(rows[key]!, change);
      if (key === "cancel") {
        Object.assign(rows.cancellation!, command, {
          intent_status: "failed",
          receipt_status: "succeeded",
          order_id: bookingRef,
        });
      } else if (change.status === "drafting") {
        Object.assign(rows.creation!, command, change, {
          receipt_status: "succeeded",
          order_id: replacement,
        });
      } else {
        rows.creation = null;
      }
      expect(await read()).toMatchObject({
        ...unresolved,
        reason: "unverified_attempt",
      });
    },
  );

  it.each([
    ["cancellation", { order_id: "other" }],
    ["creation", { brand_id: "other" }],
    ["creation", { call_id: "other" }],
    ["creation", { intent_id: cancelId }],
    ["creation", { operation_ref: cancelOp }],
    ["creation", { task_ref: "task_rebook_other" }],
  ] as const)(
    "checks the mapped %s receipt against the attempt (%#)",
    async (side, change) => {
      const { rows, read } = fixture();
      Object.assign(
        rows[side]!,
        command,
        { receipt_status: side === "cancellation" ? "succeeded" : "pending" },
        change,
      );
      expect(await read()).toMatchObject({
        ...unresolved,
        reason: `unverified_${side}`,
      });
    },
  );

  it("never infers cancellation from the intent when no verified receipt is available", async () => {
    const { read, rows } = fixture();
    rows.cancellation = null;
    expect(await read()).toMatchObject({
      ...unresolved,
      reason: "unverified_cancellation",
    });
  });

  it.each([
    { voiceSessionId: "another-session" },
    { brandId: "another-brand" },
    { callId: "another-call" },
    { originalVersion: 5 },
    { createIntentId: "another-create" },
    { replacementOrderId: "previously-bound" },
  ])(
    "rejects a different replay identity even with identical projected operation keys (%#)",
    async (change) => {
      const { rows, read } = fixture();
      const previous = assessed(await read());
      rows.cancellation = null;
      expect(
        await read({
          ...previous,
          attempt: { ...previous.attempt, ...change },
        }),
      ).toMatchObject({
        ...unresolved,
        reason: "unverified_attempt",
      });
    },
  );
});
