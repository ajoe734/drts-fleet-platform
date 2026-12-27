import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assessRecovery,
  FAULT_KINDS,
  scheduleFaults,
} from "./fault-policy.mjs";

import {
  assessExecutedRecovery,
  createFaultExecutionLedger,
  executeFault,
} from "./fault-execution.mjs";
import { createOfflineFaultStore } from "./fault-reconciliation.mjs";
import { createCases } from "./isolated/cases.mjs";

// Load the real synchronous replay assertion, including its recording rules.
// Same contracts source alias as vitest.config.ts. No DB client or run fixture.
const root = new URL("../../../../", import.meta.url);
function loadReadback() {
  const apiRequire = createRequire(new URL("apps/api/package.json", root));
  const hoisted = createRequire(
    new URL("node_modules/.pnpm/package.json", root),
  );
  const alias = registerHooks({
    resolve(id, context, next) {
      if (id === "@drts/contracts")
        return next(
          fileURLToPath(new URL("packages/contracts/src/index.ts", root)),
          context,
        );
      try {
        return next(id, context);
      } catch (error) {
        // Isolated worktrees can have only pnpm's hoisted dependencies.
        if (error.code !== "MODULE_NOT_FOUND" || !/^[@a-z]/u.test(id))
          throw error;
        return next(hoisted.resolve(id), context);
      }
    },
  });
  try {
    apiRequire("ts-node").register({
      project: fileURLToPath(new URL("apps/api/tsconfig.json", root)),
      transpileOnly: true,
    });
    return createRequire(import.meta.url)("../api-db/readback.ts");
  } finally {
    alias.deregister();
  }
}
const readback = loadReadback();

const callIdHash = "a".repeat(64);
const scope = {
  callIdHash,
  sessionIdHash: "b".repeat(64),
  generation: 3,
  connectionIdHash: "c".repeat(64),
  turnId: "utt_r09_02",
  playbackIdHash: "3".repeat(64),
  providerTurnIdHash: "d".repeat(64),
  apiTurnIdHash: "e".repeat(64),
  itemIdHash: "1".repeat(64),
  toolCallIdHash: "2".repeat(64),
  taskRef: "task",
  operationRef: "operation",
  receiptId: "receipt",
  confirmationId: "confirmation",
  proposalVersion: 2,
  playbackGeneration: 7,
};
const plan = {
  ...scope,
  seed: "r09",
  operationRef: "operation",
  startedAtMs: 10,
  triggerTimeoutMs: 20,
  recoveryTimeoutMs: 50,
  cleanupTimeoutMs: 10,
  faults: ["hangup"],
  handoff: null,
};
const accepted = {
  ...scope,
  eventId: "accepted",
  type: "operation_accepted",
  operationRef: "operation",
  atMs: 20,
  toolEvents: [
    { ...scope, type: "argument_delta", sequence: 1 },
    {
      ...scope,
      type: "arguments_complete",
      sequence: 2,
      toolName: "respond_to_confirmation",
    },
    { ...scope, type: "tool_dispatched", toolName: "respond_to_confirmation" },
    {
      ...scope,
      type: "tool_execution",
      toolName: "respond_to_confirmation",
      statusCode: 201,
      outcome: "ok",
    },
    {
      ...scope,
      type: "tool_result_sent",
      sequence: 3,
      toolName: "respond_to_confirmation",
    },
  ],
};

for (const [label, change] of [
  ["connection", { connectionIdHash: "9".repeat(64) }],
  ["turn", { turnId: "utt_r09_01" }],
  [
    "connection and turn",
    { connectionIdHash: "9".repeat(64), turnId: "utt_r09_01" },
  ],
  ["original", {}],
]) {
  test("C06 accepted source " + label, async () => {
    const ledger = createFaultExecutionLedger(createOfflineFaultStore());
    let calls = 0;
    const event = { ...accepted, ...change };
    const dispatch = () => {
      const [trigger] = scheduleFaults(plan, [event], 20);
      return executeFault(
        ledger,
        "run",
        trigger,
        { hangup: () => calls++ },
        () => 20,
      );
    };
    const record = dispatch();
    await Promise.all([record.promise, dispatch().promise]);
    const valid = label === "original";
    assert.deepEqual(
      [record.status, calls],
      valid ? ["succeeded", 1] : ["ineligible", 0],
    );
  });
}

function observations() {
  const booking = {
    action: "create_owned_order",
    intentId: "intent",
    operationRef: "operation",
    confirmationId: "confirmation",
    proposalVersion: 2,
    draftVersion: 1,
    receiptId: "receipt",
    receiptVersion: 1,
    orderId: "order",
    orderVersion: 1,
    orderStatus: "created",
    orderRecordingSha256: "1".repeat(64),
    otherComplianceSha256: "2".repeat(64),
    recordingExceptions: [],
    qualificationSha256: "3".repeat(64),
    requirementsSha256: "4".repeat(64),
    callState: "awaiting_dispatch",
    hangup: null,
    dispatchWorkId: "dispatch",
    dispatchWorkStatus: "pending",
    dispatchCommandId: null,
    dispatchJobs: [],
    offers: [],
    driverTasks: [],
  };
  const closed = {
    ...booking,
    callState: "closed",
    hangup: {
      sessionVersion: 8,
      recordingState: "finalizing",
      completion: null,
      eventId: "close",
      sourceEventId: "bye",
      workId: "finalize",
      dedupeKey: "finalize_recording:ai:session",
      workPayloadSha256: "5".repeat(64),
      closureSha256: null,
    },
  };
  return {
    confirmation: {
      ...scope,
      confirmationId: "confirmation",
      proposalVersion: 2,
      decision: "confirm",
      playbackGeneration: 7,
      atMs: 13,
      expiresMs: 19,
    },
    before: { ...scope, atMs: 20, playbackGeneration: 7, booking },
    fault: { ...scope, atMs: 21, triggerId: "accepted", type: "sip_bye" },
    closed: { ...scope, atMs: 23, booking: closed },
    replay: {
      ...scope,
      atMs: 25,
      operationRef: "operation",
      outcome: "voice_session_not_owner",
    },
    recovery: {
      ...scope,
      type: "receipt_reconciled",
      dispatches: [],
      triggerId: "accepted",
      atMs: 69,
      booking: structuredClone(closed),
      commands: [
        {
          callIdHash,
          commandId: "receipt",
          intentId: "intent",
          action: "create_owned_order",
          status: "succeeded",
          orderId: "order",
          resultVersion: 1,
        },
      ],
      durableCommitCount: 1,
      unexpectedWrites: 0,
      handoff: null,
    },
    cleanup: {
      callIdHash,
      atMs: 71,
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
    },
  };
}

test("formal hangup replay rejects a second transaction even on the same order", () => {
  const { before, closed, recovery } = observations();
  readback.assertHangupReplay(before.booking, closed.booking, recovery.booking);
  recovery.booking.receiptId = "second-command";
  assert.throws(
    () =>
      readback.assertHangupReplay(
        before.booking,
        closed.booking,
        recovery.booking,
      ),
    /changed the committed booking/,
  );
});

function hangup(observed, nowMs = 72) {
  const [trigger] = scheduleFaults(plan, [accepted], nowMs);
  return assessRecovery(trigger, observed, nowMs, readback);
}

test("accepted then hung up and retried with a second command fails reconciliation", () => {
  const data = observations();
  data.recovery.commands.push({
    ...data.recovery.commands[0],
    commandId: "second",
  });
  assert.equal(hangup(data).reason, "receipt_mismatch");
});

test("a stale confirmation generation fails despite a matching replay", () => {
  const data = observations();
  data.confirmation.generation--;
  assert.equal(hangup(data).reason, "invalid_confirmation");
});

test("recovery one millisecond before the deadline passes, exactly at it fails", () => {
  const data = observations();
  assert.equal(hangup(data).ok, true);
  data.recovery.atMs = 70;
  assert.equal(hangup(data).reason, "recovery_timeout");
});

// Without a handoff the hangup itself closes the session. No recorder ran here.
function closedByCaller() {
  const data = observations();
  return {
    ...data,
    closed: undefined,
    carrierEnded: { ...scope, atMs: 23, sessionClosed: true },
    replay: { ...data.replay, outcome: "voice_session_not_owner" },
    recovery: {
      ...data.recovery,
      booking: {
        ...data.before.booking,
        callState: "closed",
        hangup: {
          sessionVersion: 8,
          recordingState: "none",
          completion: null,
          eventId: "close",
          sourceEventId: "session-close:session",
          workId: null,
          dedupeKey: null,
          workPayloadSha256: null,
          closureSha256: null,
        },
      },
    },
  };
}

test("a hangup that closes the session is reconciled by the refusal of the same request", () => {
  assert.deepEqual(hangup(closedByCaller()), hangup(observations()));
  assert.equal(hangup(closedByCaller()).ok, true);
});

for (const [what, change] of [
  ["no word of the end of the call", (data) => delete data.carrierEnded],
  [
    "a session that stays open",
    ({ carrierEnded }) => (carrierEnded.sessionClosed = false),
  ],
  [
    "a session that nobody looked at",
    ({ carrierEnded }) => delete carrierEnded.sessionClosed,
  ],
  [
    "the end of another connection",
    ({ carrierEnded }) => (carrierEnded.connectionIdHash = "9".repeat(64)),
  ],
  ["an end before the hangup", ({ carrierEnded }) => (carrierEnded.atMs = 20)],
  ["no replay", (data) => delete data.replay],
  ["a replay before the end", ({ replay }) => (replay.atMs = 22)],
  ["a replay after the recovery", ({ replay }) => (replay.atMs = 70)],
  ["a replay of another turn", ({ replay }) => (replay.turnId = "utt_r09_01")],
  ["a second booking", ({ replay }) => (replay.outcome = "ok")],
  ["an unknown answer", ({ replay }) => (replay.outcome = "unrecognised")],
  [
    "a request that the closed call still answers",
    ({ replay }) =>
      Object.assign(replay, { outcome: "idempotent_replay", orderId: "order" }),
  ],
  ["another operation", ({ replay }) => (replay.operationRef = "other")],
  ["a refusal that names an order", ({ replay }) => (replay.orderId = "order")],
  [
    "a booking whose call is still open",
    ({ recovery }) => (recovery.booking.callState = "awaiting_dispatch"),
  ],
  [
    "a booking that records no hangup",
    ({ recovery }) => (recovery.booking.hangup = null),
  ],
  [
    "a booking without the event of the hangup",
    ({ recovery }) => (recovery.booking.hangup.eventId = null),
  ],
  [
    "a booking that waits for a recording",
    ({ recovery }) =>
      (recovery.booking.hangup = observations().closed.booking.hangup),
  ],
])
  test(`a hangup that closes the session is not reconciled by ${what}`, () => {
    const data = closedByCaller();
    change(data);
    const { ok, firstFailedStage, reason } = hangup(data);
    assert.deepEqual(
      [ok, firstFailedStage, reason],
      [false, "receipt", "replay_mismatch"],
    );
  });

/** The isolated run asks again after the call: the confirmed request, and a yes
 * that the network had held back. Both get this answer. No network. */
async function askedAfterEnd(t, [status, body]) {
  const toolCall = {
    name: "respond_to_confirmation",
    args: { decision: "confirm", proposal_ref: "proposal" },
  };
  const raw = (pathname) => ({
    pathname,
    raw: { method: "POST", url: pathname, headers: {}, body: "{}" },
  });
  t.mock.method(globalThis, "fetch", async ({ pathname }) =>
    pathname === "/voice/capabilities"
      ? Response.json({ data: { token: "fixture" } }, { status: 201 })
      : Response.json(body, { status }),
  );
  const receipt = {
    callId: "call",
    commandId: "receipt",
    action: "create_owned_order",
    orderId: "order",
  };
  const { resendExpired, scenarios } = createCases({
    clock: { now: () => 25 },
    db: {
      countEffects: async () => ({ orders: 1, receipts: 1 }),
      readCall: async () => ({ orderId: null }),
    },
    queryReceipt: async () => receipt,
  });
  const call = {
    channelId: () => "channel",
    presentation: { proposal: { operationRef: "operation" }, expiresMs: 19 },
    row: { sessionId: "session", orderId: "order", callId: "call" },
    effectsBefore: { orders: 0, receipts: 0 },
    peer: [{ type: "called", call: { ...toolCall, done: { call_id: "yes" } } }],
    api: [
      {
        ...raw("/voice/tool-executions"),
        kind: "tool_execution",
        request: { toolCall, trustedContext: { providerCallId: "yes" } },
      },
      { ...raw("/voice/capabilities"), statusCode: 201 },
      { pathname: "/pbx-handoff-carrier-close", reply: { data: {} } },
    ],
  };
  const heldBack = { ...call, late: { raw: call.api[0].raw } };
  await scenarios.late_confirmation.after(heldBack);
  return { resent: await resendExpired(call), late: heldBack.late };
}
const refusal = (code) => ({ error: { code } });
const receiptAgain = {
  data: {
    outcome: "ok",
    data: {
      idempotent_replay: true,
      operation_ref: "operation",
      booking_ref: "order",
    },
  },
};

for (const [what, answer, outcome] of [
  [
    "the refusal of the ended call",
    [409, refusal("VOICE_SESSION_NOT_OWNER")],
    "voice_session_not_owner",
  ],
  ["an empty success", [200, {}], "unrecognised"],
  ["a server fault", [500, refusal("INTERNAL_SERVER_ERROR")], "unrecognised"],
  ["an API that is down", [503, refusal("UNAVAILABLE")], "unrecognised"],
  [
    "the code of the refusal on a server fault",
    [500, refusal("VOICE_SESSION_NOT_OWNER")],
    "unrecognised",
  ],
  ["another conflict", [409, refusal("VOICE_DRAFT_STALE")], "unrecognised"],
  ["a conflict without a code", [409, {}], "unrecognised"],
  [
    "a refusal that also carries a result",
    [409, { ...refusal("VOICE_SESSION_NOT_OWNER"), data: { outcome: "ok" } }],
    "unrecognised: ok",
  ],
  [
    "a rejection by the tool",
    [201, { data: { outcome: "rejected" } }],
    "unrecognised: rejected",
  ],
  // A result may call itself what the run calls a verified answer.
  ...[
    [200, {}],
    [409, refusal("VOICE_SESSION_NOT_OWNER")],
    [500, refusal("INTERNAL_SERVER_ERROR")],
  ].flatMap(([status, body]) =>
    ["voice_session_not_owner", "idempotent_replay"].map((outcome) => [
      `a result named ${outcome} with ${status}`,
      [status, { ...body, data: { outcome } }],
      `unrecognised: ${outcome}`,
    ]),
  ),
  [
    "the receipt on a server fault",
    [500, { ...refusal("INTERNAL_SERVER_ERROR"), ...receiptAgain }],
    "unrecognised: ok",
  ],
  ["the receipt again", [201, receiptAgain], "idempotent_replay"],
])
  test(`a request resent after the call: ${what} is ${outcome}`, async (t) => {
    const { resent, late } = await askedAfterEnd(t, answer);
    assert.deepEqual(
      [resent.outcome, resent.statusCode, resent.hangupReported],
      [outcome, answer[0], true],
    );
    const data = closedByCaller();
    data.replay.outcome = resent.outcome;
    assert.equal(hangup(data).ok, outcome === "voice_session_not_owner");
    // A held-back yes has no receipt, so getting one is no refusal either.
    assert.equal(
      late.outcome,
      outcome === "idempotent_replay" ? "unrecognised: ok" : outcome,
    );
  });

test("seed fixes media positions and same-time priority across all nine faults", () => {
  const config = { ...plan, faults: FAULT_KINDS, mediaWindow: 3 };
  const events = [
    "rtp_frame",
    "assistant_audio_started",
    "assistant_audio_started",
    "rtp_frame",
    "rtp_frame",
    "assistant_audio_started",
    "receipt_committed",
    "operation_accepted",
  ].map((type, index) => ({
    ...accepted,
    type,
    ...((type === "rtp_frame" || type === "assistant_audio_started") && {
      channelIdHash: "4".repeat(64),
    }),
    ...(type === "rtp_frame" && {
      direction: "caller",
    }),
    atMs: 10 + index,
    eventId: String(index),
  }));
  const first = scheduleFaults(config, events, 17);
  assert.deepEqual(
    first.map(({ kind, triggeredAtMs }) => [kind, triggeredAtMs]),
    [
      ["barge_in", 11],
      ["echo", 12],
      ["rtp_jitter", 13],
      ["rtp_loss", 14],
      ["rtp_reorder", 14],
      ["api_timeout", 16],
      ["provider_disconnect", 16],
      ["worker_restart", 17],
      ["hangup", 17],
    ],
  );
  const repeated = [...events, structuredClone(events[0])];
  assert.deepEqual(
    scheduleFaults(
      { ...config, faults: [...FAULT_KINDS].reverse() },
      repeated,
      17,
    ),
    first,
  );
  const changed = scheduleFaults({ ...config, seed: "other" }, events, 17);
  assert.notDeepEqual(
    changed.map((x) => x.triggerId),
    first.map((x) => x.triggerId),
  );
});

test("the caller clock gates the trigger on [start, deadline) without sleeping", () => {
  const schedule = (nowMs, atMs) =>
    scheduleFaults(plan, [{ ...accepted, atMs }], nowMs)[0];
  assert.equal(schedule(10, 9).status, "waiting");
  assert.equal(schedule(10, 10).status, "triggered");
  assert.equal(schedule(19, 20).status, "waiting");
  assert.equal(schedule(20, 20).triggeredAtMs, 20);
  assert.equal(schedule(29, 29).status, "triggered");
  assert.equal(schedule(30, 30).status, "timeout");
  assert.equal(schedule(31, 31).status, "timeout");
  assert.equal(schedule(31, 29).triggeredAtMs, 29);
});

test("wrong scope, stale generation or another operation cannot arm a trigger", () => {
  const events = [
    { ...accepted, callIdHash: "another" },
    { ...accepted, generation: 2 },
    {
      ...accepted,
      operationRef: "another",
      toolCallIdHash: "8".repeat(64),
      eventId: "other",
    },
  ];
  assert.equal(scheduleFaults(plan, events, 30)[0].status, "timeout");
  assert.deepEqual(
    scheduleFaults(plan, [...events, accepted, accepted], 20),
    scheduleFaults(plan, [accepted], 20),
  );
  assert.throws(
    () => scheduleFaults(plan, [accepted, { ...accepted, atMs: 21 }], 21),
    /conflicting_event/,
  );
  assert.throws(
    () =>
      scheduleFaults(
        plan,
        [accepted, { ...accepted, eventId: "earlier", atMs: 19 }],
        21,
      ),
    /clock_regression/,
  );
});

test("rejects ambiguous schedules, invalid observations and unbounded timeouts", () => {
  for (const change of [
    { faults: [] },
    { faults: ["hangup", "hangup"] },
    { faults: ["other"] },
    { seed: "" },
    { generation: -1 },
    { mediaWindow: 0 },
    { triggerTimeoutMs: 0 },
    { cleanupTimeoutMs: -1 },
    { recoveryTimeoutMs: Infinity },
    { recoveryTimeoutMs: Number.MAX_SAFE_INTEGER },
    { recoveryTimeoutMs: 1.1 },
  ])
    assert.throws(() => scheduleFaults({ ...plan, ...change }, [], 20));
  assert.throws(() => scheduleFaults(plan, [null], 20), /invalid_event/);
  assert.throws(() => scheduleFaults(plan, [], NaN), /invalid_fault_plan/);
});

test("a closed snapshot copied twice without the intervening retry is not replay evidence", () => {
  const data = observations();
  delete data.replay;
  assert.equal(hangup(data).ok, false);
});

test("missing recovery and cleanup bounds cannot turn a late recovery into a pass", () => {
  const [trigger] = scheduleFaults(plan, [accepted], 80);
  for (const field of [
    "recoveryDeadlineMs",
    "cleanupDeadlineMs",
    "triggerDeadlineMs",
  ]) {
    const incomplete = { ...trigger };
    delete incomplete[field];
    assert.equal(
      assessRecovery(incomplete, observations(), 80, readback).ok,
      false,
    );
  }
});

test("zero is not a valid API playback generation even if both observations agree", () => {
  const data = observations();
  data.before.playbackGeneration = data.confirmation.playbackGeneration = 0;
  assert.equal(hangup(data).ok, false);
});

test("returns the first failure with cleanup independently of later errors", () => {
  const data = observations();
  data.recovery.booking.orderId = "wrong-order";
  data.recovery.handoff = { publicStatus: "connected" };
  data.cleanup.openChannels = 1;
  assert.deepEqual(hangup(data), {
    ok: false,
    lastSuccessfulStage: "recovery",
    firstFailedStage: "receipt",
    failureCategory: "TRANSACTION_RECEIPT",
    reason: "receipt_mismatch",
    recoveryMs: 49,
    cleanup: "leaked",
  });
  data.confirmation.expiresMs = data.confirmation.atMs;
  const failure = hangup(data);
  assert.equal(failure.lastSuccessfulStage, "baseline");
  assert.equal(failure.firstFailedStage, "confirmation");
  assert.equal(failure.recoveryMs, null);
  assert.equal(failure.cleanup, "leaked");
});

test("wrong or missing observations at any checkpoint cannot pass", () => {
  for (const key of [
    "confirmation",
    "before",
    "fault",
    "closed",
    "replay",
    "recovery",
    "cleanup",
  ]) {
    const data = observations();
    for (const change of [
      { callIdHash: "other" },
      { atMs: NaN },
      { atMs: 100 },
      ...(key === "cleanup"
        ? []
        : [{ sessionIdHash: "other" }, { generation: 2 }]),
    ]) {
      const invalid = { ...data, [key]: { ...data[key], ...change } };
      assert.equal(hangup(invalid).ok, false, key + " " + Object.keys(change));
    }
    delete data[key];
    assert.equal(hangup(data).ok, false, key);
  }
  assert.equal(hangup(undefined).ok, false);
  const [waiting] = scheduleFaults(plan, [], 20);
  assert.equal(
    assessRecovery(waiting, {}, 20, readback).reason,
    "missing_trigger",
  );
  assert.equal(
    assessRecovery(waiting, {}, 30, readback).reason,
    "trigger_timeout",
  );
});

test("fault must be observed after the right trigger and before recovery", () => {
  for (const change of [
    { type: "operation_accepted" },
    { triggerId: "another" },
    { atMs: 19 },
    { atMs: 69 },
    { atMs: 70 },
  ]) {
    const data = observations();
    Object.assign(data.fault, change);
    assert.equal(hangup(data).ok, false);
  }
  const data = observations();
  delete data.recovery;
  assert.equal(hangup(data, 69).reason, "missing_recovery");
  assert.equal(hangup(data, 70).reason, "recovery_timeout");
  delete data.fault;
  assert.equal(hangup(data, 70).reason, "fault_timeout");
});

test("confirmation belongs to the presented version and expires at its exact deadline", () => {
  const data = observations();
  for (const change of [
    { decision: "reject" },
    { proposalVersion: 1 },
    { confirmationId: "old" },
    { playbackGeneration: 6 },
    { expiresMs: 13 },
    { atMs: 21, expiresMs: 24 },
  ]) {
    const invalid = {
      ...data,
      confirmation: { ...data.confirmation, ...change },
    };
    assert.equal(hangup(invalid).firstFailedStage, "confirmation");
  }
  data.confirmation.expiresMs = 14;
  assert.equal(hangup(data).ok, true);
});

test("accepted without the one successful command and its actual order fails", () => {
  const data = observations();
  for (const change of [
    { commands: [] },
    { commands: null },
    { booking: null },
    { durableCommitCount: 0 },
    { durableCommitCount: 2 },
    { unexpectedWrites: 1 },
    { durableCommitCount: undefined },
    { unexpectedWrites: undefined },
  ]) {
    const invalid = { ...data, recovery: { ...data.recovery, ...change } };
    assert.equal(hangup(invalid).reason, "receipt_mismatch");
  }
  for (const change of [
    { status: "pending" },
    { status: "rejected" },
    { status: "accepted" },
    { commandId: "" },
    { commandId: "another" },
    { orderId: "another" },
    { callIdHash: "foreign" },
    { resultVersion: 2 },
    { action: "other" },
    { intentId: "other" },
  ]) {
    const invalid = observations();
    Object.assign(invalid.recovery.commands[0], change);
    assert.equal(hangup(invalid).reason, "receipt_mismatch");
  }
});

test("replay binds the same receipt, operation, order, dispatch and persisted closure", () => {
  for (const change of [
    { receiptId: "another" },
    { operationRef: "other" },
    { intentId: "other" },
    { orderVersion: 0 },
    { orderId: "other" },
    { confirmationId: "other" },
    { dispatchWorkId: "other" },
    { receiptVersion: 2 },
    { dispatchJobs: [{ id: "extra" }] },
    { callState: "awaiting_dispatch" },
    { hangup: null },
  ]) {
    const data = observations();
    Object.assign(data.recovery.booking, change);
    assert.equal(hangup(data).firstFailedStage, "receipt");
  }
  for (const change of [
    { eventId: "another" },
    { workId: "another" },
    { workPayloadSha256: "" },
  ]) {
    const data = observations();
    Object.assign(data.closed.booking.hangup, change);
    assert.equal(hangup(data).reason, "replay_mismatch");
  }
  for (const change of [
    { atMs: 22 },
    { atMs: 70 },
    { outcome: "accepted" },
    { operationRef: "new" },
  ]) {
    const data = observations();
    Object.assign(data.replay, change);
    assert.equal(hangup(data).reason, "replay_mismatch");
  }
  const [trigger] = scheduleFaults(plan, [accepted], 72);
  assert.equal(assessRecovery(trigger, observations(), 72).ok, false);
});

test("the formal replay assertion allows recording completion, never a second job", () => {
  const data = observations();
  const after = data.recovery.booking;
  Object.assign(after.hangup, {
    sessionVersion: 9,
    recordingState: "finalized",
    closureSha256: "6".repeat(64),
    completion: {
      attemptId: "attempt",
      recordingSha256: after.orderRecordingSha256,
    },
  });
  assert.equal(hangup(data).ok, true);
  after.hangup.workId = "new-job";
  assert.equal(hangup(data).reason, "replay_mismatch");
});

test("only committed human takeover with media ACK and both directions is connected", () => {
  const handoff = { handoffId: "attempt", lease: 5, mediaAckVersion: 2 };
  const [trigger] = scheduleFaults({ ...plan, handoff }, [accepted], 72);
  const data = observations();
  const check = () => assessRecovery(trigger, data, 72, readback);
  assert.equal(check().firstFailedStage, "handoff");
  const acknowledged = {
    ...handoff,
    publicStatus: "connected",
    queueStatus: "connected",
    owner: "human",
    reboundLease: 4,
    sessionVersion: 7,
    mediaAckAt: "2026-12-12T00:00:00.010Z",
    answeredMs: 8,
    mediaAcknowledgedMs: 10,
    callerToAgentPackets: 8,
    agentToCallerPackets: 6,
  };
  data.recovery.handoff = acknowledged;
  assert.equal(check().ok, true);
  assert.equal(hangup(data).reason, "unverified_connection");
  for (const change of [
    { handoffId: "other" },
    { publicStatus: "connecting" },
    { queueStatus: "bridging" },
    { owner: "coordinator" },
    { lease: 4 },
    { reboundLease: 3 },
    { mediaAckAt: null },
    { mediaAckVersion: 1 },
    { callerToAgentPackets: 0 },
    { agentToCallerPackets: undefined },
    { answeredMs: 10 },
    { mediaAcknowledgedMs: 22 },
  ]) {
    data.recovery.handoff = { ...acknowledged, ...change };
    assert.equal(check().reason, "unverified_connection");
  }
});

test("all seven resource counts must be observed zero after recovery and before cleanup expiry", () => {
  const data = observations();
  for (const key of [
    "openChannels",
    "openBridges",
    "openExternalMedia",
    "openProviderSessions",
    "orphanedFixtures",
    "orphanedOffers",
    "orphanedRecordings",
  ]) {
    const dirty = observations();
    dirty.cleanup[key] = 1;
    assert.equal(hangup(dirty).cleanup, "leaked");
    assert.equal(hangup(dirty).firstFailedStage, "cleanup");
    delete dirty.cleanup[key];
    assert.equal(hangup(dirty).reason, "cleanup_incomplete");
  }
  data.cleanup.atMs = 68;
  assert.equal(hangup(data).cleanup, "invalid");
  data.cleanup.atMs = 79;
  assert.equal(hangup(data, 80).ok, true);
  data.cleanup.atMs = 80;
  assert.equal(hangup(data, 80).reason, "cleanup_timeout");
  delete data.cleanup;
  assert.equal(hangup(data, 80).cleanup, "timeout");
});

function activeCall(kind, on, fault, recovery, eventChanges) {
  const event = { ...accepted, type: on, ...eventChanges };
  const [trigger] = scheduleFaults(
    {
      ...plan,
      faults: [kind],
      // Reorder's final packet (1004) has nominal RTP time 80, even when
      // received early at 60; recovery cannot be asserted at 69 from it.
      ...(kind === "rtp_reorder" ? { recoveryTimeoutMs: 70 } : {}),
    },
    [event],
    72,
  );
  const data = observations();
  delete data.closed;
  delete data.replay;
  Object.assign(data.fault, fault);
  if (kind === "provider_disconnect") {
    // The restore is a runtime read, with no new provider proposal.
    for (const key of Object.keys(scope)) delete data.recovery[key];
  }
  Object.assign(
    data.recovery,
    { booking: structuredClone(data.before.booking) },
    recovery,
  );
  return {
    trigger,
    data,
    check: (nowMs = 72) => assessRecovery(trigger, data, nowMs, readback),
  };
}

function rtpCaptureForPolicy(kind, channelIdHash = "4".repeat(64)) {
  const mk = (direction, ssrc, byteBase, seqOffset, arrivalMs) => ({
    direction,
    source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
    callIdHash,
    sessionIdHash: scope.sessionIdHash,
    generation: scope.generation,
    channelIdHash,
    ssrc,
    payloadType: 0,
    sequenceNumber: 1000 + seqOffset,
    timestamp: 500000 + seqOffset * 160,
    arrivalMs,
    payload: new Uint8Array(160).fill(byteBase + seqOffset),
  });
  const callee = [0, 20, 40, 60].map((ms, idx) =>
    mk("callee", 2222, 0xa0, idx, ms),
  );
  let caller;
  if (kind === "rtp_loss") {
    caller = [
      mk("caller", 1111, 0x20, 0, 0),
      mk("caller", 1111, 0x20, 1, 20),
      mk("caller", 1111, 0x20, 3, 60),
    ];
  } else if (kind === "rtp_jitter") {
    caller = [
      mk("caller", 1111, 0x20, 0, 0),
      mk("caller", 1111, 0x20, 1, 20),
      mk("caller", 1111, 0x20, 2, 48),
      mk("caller", 1111, 0x20, 3, 60),
    ];
  } else if (kind === "rtp_reorder") {
    caller = [
      mk("caller", 1111, 0x20, 0, 0),
      mk("caller", 1111, 0x20, 1, 20),
      mk("caller", 1111, 0x20, 3, 40),
      mk("caller", 1111, 0x20, 2, 50),
      mk("caller", 1111, 0x20, 4, 60),
    ];
  } else {
    caller = [0, 20, 40, 60].map((ms, idx) =>
      mk("caller", 1111, 0x20, idx, ms),
    );
  }
  const packets = [...caller, ...callee].sort(
    (a, b) =>
      a.arrivalMs - b.arrivalMs ||
      (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
  );
  return {
    callIdHash,
    sessionIdHash: scope.sessionIdHash,
    generation: scope.generation,
    channelIdHash,
    packets,
  };
}

function sineMuLawPayload(freqHz, phaseOffset = 0, amplitude = 10000) {
  const payload = new Uint8Array(160);
  for (let i = 0; i < 160; i += 1) {
    const sample = Math.round(
      amplitude * Math.sin((2 * Math.PI * freqHz * (i + phaseOffset)) / 8000),
    );
    const sign = sample < 0 ? 0x80 : 0;
    let mag = Math.min(Math.abs(sample), 32635) + 0x84;
    let exp = 7;
    for (let mask = 0x4000; exp > 0 && (mag & mask) === 0; mask >>= 1) {
      exp -= 1;
    }
    const mantissa = (mag >> (exp + 3)) & 0x0f;
    payload[i] = ~(sign | (exp << 4) | mantissa) & 0xff;
  }
  return payload;
}

function conversationCaptureForPolicy(kind, channelIdHash = "4".repeat(64)) {
  const oldId = scope.playbackIdHash;
  const oldGen = scope.playbackGeneration;
  const newId = "9".repeat(64);
  const newGen = oldGen + 1;
  const silence = () => new Uint8Array(160).fill(0xff);
  const oldWave = (idx) => sineMuLawPayload(440, idx * 160, 10000);
  const newWave = (idx) => sineMuLawPayload(660, idx * 160, 10000);
  const callerWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
  const mk = (direction, ssrc, seqOffset, arrivalMs, payload, extra = {}) => ({
    direction,
    source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
    callIdHash: scope.callIdHash,
    sessionIdHash: scope.sessionIdHash,
    generation: scope.generation,
    channelIdHash,
    ssrc,
    payloadType: 0,
    sequenceNumber: (direction === "caller" ? 2000 : 1000) + seqOffset,
    timestamp: (direction === "caller" ? 800000 : 500000) + seqOffset * 160,
    arrivalMs,
    payload,
    ...extra,
  });
  const times = [0, 20, 40, 60];
  let callee;
  let caller;
  if (kind === "barge_in") {
    callee = times.map((ms, idx) =>
      mk("callee", 2222, idx, ms, ms >= 40 ? newWave(idx) : oldWave(idx), {
        attribution: {
          callIdHash: scope.callIdHash,
          playbackIdHash: ms >= 40 ? newId : oldId,
          playbackGeneration: ms >= 40 ? newGen : oldGen,
        },
      }),
    );
    caller = times.map((ms, idx) =>
      mk("caller", 1111, idx, ms, ms === 20 ? callerWave(idx) : silence(), {
        speech:
          ms === 20
            ? { speechCandidate: true, echoChecked: true, likelyEcho: false }
            : { speechCandidate: false, echoChecked: false, likelyEcho: false },
      }),
    );
  } else {
    const oldFrames = times.map((_, idx) => oldWave(idx));
    callee = times.map((ms, idx) =>
      mk("callee", 2222, idx, ms, oldFrames[idx], {
        attribution: {
          callIdHash: scope.callIdHash,
          playbackIdHash: oldId,
          playbackGeneration: oldGen,
        },
      }),
    );
    caller = times.map((ms, idx) => {
      if (ms === 20) {
        return mk("caller", 1111, idx, ms + 1, oldFrames[1].slice(), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
          },
        });
      }
      if (ms === 40) {
        return mk("caller", 1111, idx, ms, callerWave(idx), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
          },
        });
      }
      return mk("caller", 1111, idx, ms, silence(), {
        speech: {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        },
      });
    });
  }
  const packets = [...caller, ...callee].sort(
    (a, b) =>
      a.arrivalMs - b.arrivalMs ||
      (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
  );
  return {
    capture: {
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      packets,
    },
    newId,
    newGen,
  };
}

test("scheduleFaults rejects assistant_audio_started missing channel, playback ID, or positive generation", () => {
  const baseEvent = {
    ...accepted,
    type: "assistant_audio_started",
    channelIdHash: "4".repeat(64),
  };
  const convPlan = {
    ...plan,
    faults: ["barge_in", "echo"],
    channelIdHash: "4".repeat(64),
  };
  assert.equal(
    scheduleFaults(convPlan, [baseEvent], 20).every(
      (item) =>
        item.status === "triggered" &&
        item.channelIdHash === "4".repeat(64) &&
        item.playbackIdHash === scope.playbackIdHash &&
        item.playbackGeneration === scope.playbackGeneration,
    ),
    true,
  );
  for (const override of [
    { channelIdHash: undefined },
    { channelIdHash: "5".repeat(64) },
    { playbackIdHash: undefined },
    { playbackIdHash: "bad" },
    { playbackGeneration: 0 },
    { playbackGeneration: -1 },
    { playbackGeneration: undefined },
  ]) {
    const res = scheduleFaults(convPlan, [{ ...baseEvent, ...override }], 30);
    assert.equal(
      res.every((item) => item.status === "timeout"),
      true,
    );
  }
});

for (const [kind, on, fault] of [
  [
    "barge_in",
    "assistant_audio_started",
    { type: "barge_in", assistantPlaying: true, outputCleared: true },
  ],
  ["echo", "assistant_audio_started", { type: "echo_observed" }],
]) {
  test(
    kind +
      " requires verified bidirectional media capture and rejects self-reported substitutes, splices, pre-dispatch, and expiry",
    () => {
      const { capture, newId, newGen } = conversationCaptureForPolicy(kind);
      const { data, check } = activeCall(
        kind,
        on,
        fault,
        {
          type: "audio_resumed",
          receivedFrameCount: 2,
          echoAssessment: "checked_non_echo",
          ...(kind === "barge_in"
            ? { playbackIdHash: newId, playbackGeneration: newGen }
            : {}),
        },
        { channelIdHash: "4".repeat(64) },
      );
      data.mediaCapture = capture;
      data.fault.atMs = 25;
      data.recovery.atMs = 65;
      const original = structuredClone(data);
      const passed = check();
      assert.equal(passed.ok, true);
      assert.equal(passed.lastSuccessfulStage, "cleanup");
      assert.equal(passed.recoveryMs, 45);
      assert.equal(passed.cleanup, "clean");
      // Replay determinism and non-mutation
      assert.deepEqual(check(), passed);
      assert.deepEqual(data, original);

      // Removing mediaCapture (old self-reported positive case) now fails at fault/OUTPUT_AUDIO
      delete data.mediaCapture;
      const selfReported = check();
      assert.equal(selfReported.ok, false);
      assert.equal(selfReported.firstFailedStage, "fault");
      assert.equal(selfReported.failureCategory, "OUTPUT_AUDIO");
      assert.equal(selfReported.reason, "invalid_fault");
      assert.equal(selfReported.recoveryMs, null);
      assert.equal(selfReported.cleanup, "clean");

      // Pre-dispatch options.dispatchedAtMs rejects measured fault before dispatch and preserves cleanup
      data.mediaCapture = capture;
      data.cleanup.openChannels = 1;
      const [trigger] = scheduleFaults(
        { ...plan, faults: [kind], channelIdHash: "4".repeat(64) },
        [
          {
            ...accepted,
            type: on,
            channelIdHash: "4".repeat(64),
          },
        ],
        72,
      );
      const preDispatch = assessRecovery(trigger, data, 72, readback, {
        dispatchedAtMs: 22,
      });
      assert.equal(preDispatch.ok, false);
      assert.equal(preDispatch.firstFailedStage, "fault");
      assert.equal(preDispatch.reason, "fault_before_dispatch");
      assert.equal(preDispatch.cleanup, "leaked");
      data.cleanup.openChannels = 0;

      // Cross-call / cross-generation splice fails at fault
      const crossCallCap = structuredClone(capture);
      crossCallCap.packets[0].callIdHash = "c".repeat(64);
      data.mediaCapture = crossCallCap;
      assert.equal(check().firstFailedStage, "fault");

      const crossGenCap = structuredClone(capture);
      crossGenCap.packets[0].generation = scope.generation + 1;
      data.mediaCapture = crossGenCap;
      assert.equal(check().firstFailedStage, "fault");

      // Silence-filled recovery claiming receivedFrameCount fails at recovery
      data.mediaCapture = capture;
      data.recovery.echoAssessment = "echo";
      assert.equal(check().firstFailedStage, "recovery");
      data.recovery.echoAssessment = "checked_non_echo";
      data.recovery.receivedFrameCount = 0;
      data.recovery.filledFrameCount = 5;
      assert.equal(check().firstFailedStage, "recovery");
      data.recovery.receivedFrameCount = 2;
      delete data.recovery.filledFrameCount;

      // Contradictory fault fields fail at fault
      for (const key of Object.keys(fault)) {
        data.fault[key] = 0;
        assert.equal(check().firstFailedStage, "fault");
        data.fault[key] = fault[key];
      }

      // Expired recovery fails with recovery_timeout while preserving cleanup
      data.recovery.atMs = 70;
      data.cleanup.atMs = 71;
      const expired = check();
      assert.equal(expired.ok, false);
      assert.equal(expired.firstFailedStage, "recovery");
      assert.equal(expired.reason, "recovery_timeout");
      assert.equal(expired.cleanup, "clean");
    },
  );
}

test("PR #4181 rework: assessRecovery enforces findings 1-5 for echo and barge_in with deterministic replay", () => {
  const newId = "9".repeat(64);
  const newGen = scope.playbackGeneration + 1;
  const thirdId = "7".repeat(64);
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);

  const setup = (kind) => {
    const fx = conversationCaptureForPolicy(kind);
    const { data } = activeCall(
      kind,
      "assistant_audio_started",
      kind === "barge_in"
        ? { type: "barge_in", assistantPlaying: true, outputCleared: true }
        : { type: "echo_observed" },
      {
        type: "audio_resumed",
        receivedFrameCount: 2,
        echoAssessment: "checked_non_echo",
        ...(kind === "barge_in"
          ? { playbackIdHash: fx.newId, playbackGeneration: fx.newGen }
          : {}),
      },
      { channelIdHash: "4".repeat(64) },
    );
    data.mediaCapture = fx.capture;
    data.fault.atMs = 25;
    data.recovery.atMs = 60;
    data.cleanup.atMs = 65;
    const [trigger] = scheduleFaults(
      { ...plan, faults: [kind], channelIdHash: "4".repeat(64) },
      [
        {
          ...accepted,
          type: "assistant_audio_started",
          channelIdHash: "4".repeat(64),
        },
      ],
      68,
    );
    return { trigger, data, fx };
  };

  // Finding 1: echo wrong gen / fabricated ref / future ref / 8->7 regression
  for (const [label, mutate] of [
    [
      "wrong_gen",
      (cap) => {
        const c = byDir(cap, "caller");
        c[2].speech = {
          ...c[2].speech,
          referencePlaybackIdHash: scope.playbackIdHash,
          referencePlaybackGeneration: newGen,
        };
      },
    ],
    [
      "fabricated_ref",
      (cap) => {
        const c = byDir(cap, "caller");
        c[2].speech = {
          ...c[2].speech,
          referencePlaybackIdHash: thirdId,
          referencePlaybackGeneration: 999,
        };
      },
    ],
    [
      "future_ref",
      (cap) => {
        const d = byDir(cap, "callee");
        const c = byDir(cap, "caller");
        d[3].attribution = {
          callIdHash: scope.callIdHash,
          playbackIdHash: newId,
          playbackGeneration: newGen,
        };
        c[2].speech = {
          ...c[2].speech,
          referencePlaybackIdHash: newId,
          referencePlaybackGeneration: newGen,
        };
      },
    ],
    [
      "gen_regression",
      (cap) => {
        const d = byDir(cap, "callee");
        d[2].attribution = {
          callIdHash: scope.callIdHash,
          playbackIdHash: newId,
          playbackGeneration: newGen,
        };
      },
    ],
  ]) {
    const { trigger, data } = setup("echo");
    mutate(data.mediaCapture);
    const res = assessRecovery(trigger, data, 68, readback);
    assert.equal(res.ok, false, label);
    assert.equal(res.lastSuccessfulStage, "fault", label);
    assert.equal(res.firstFailedStage, "recovery", label);
    assert.equal(res.reason, "missing_recovery_proof", label);
    assert.equal(res.recoveryMs, 40, label);
    assert.equal(res.cleanup, "clean", label);
    assert.deepEqual(assessRecovery(trigger, data, 68, readback), res, label);
  }

  // Finding 2: echo same-payload opposite verdict both directions
  for (const [label, mutate, expectStage, expectReason, expectRecMs] of [
    [
      "c2_eq_c1",
      (cap) => {
        const c = byDir(cap, "caller");
        c[2].payload = c[1].payload.slice();
      },
      "recovery",
      "missing_recovery_proof",
      40,
    ],
    [
      "c1_eq_c2",
      (cap) => {
        const c = byDir(cap, "caller");
        c[1].payload = c[2].payload.slice();
      },
      "fault",
      "invalid_fault",
      null,
    ],
  ]) {
    const { trigger, data } = setup("echo");
    mutate(data.mediaCapture);
    const res = assessRecovery(trigger, data, 68, readback);
    assert.equal(res.ok, false, label);
    assert.equal(res.firstFailedStage, expectStage, label);
    assert.equal(res.reason, expectReason, label);
    assert.equal(res.recoveryMs, expectRecMs, label);
    assert.equal(res.cleanup, "clean", label);
  }

  // Finding 5: echo recovery-only deleted speech preserves fault stage, recoveryMs, and cleanup
  {
    const { trigger, data } = setup("echo");
    delete byDir(data.mediaCapture, "caller")[2].speech;
    const res = assessRecovery(trigger, data, 68, readback);
    assert.equal(res.ok, false);
    assert.equal(res.lastSuccessfulStage, "fault");
    assert.equal(res.firstFailedStage, "recovery");
    assert.equal(res.reason, "missing_recovery_proof");
    assert.equal(res.recoveryMs, 40);
    assert.equal(res.cleanup, "clean");
  }

  // Finding 3: barge_in reordered pre-dispatch onset frame
  {
    const { trigger, data } = setup("barge_in");
    const c = byDir(data.mediaCapture, "caller");
    c[1].arrivalMs = 24;
    c[2].arrivalMs = 20;
    data.mediaCapture.packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
    data.fault.atMs = 25;
    const res = assessRecovery(trigger, data, 68, readback, {
      dispatchedAtMs: 22,
    });
    assert.equal(res.ok, false);
    assert.equal(res.firstFailedStage, "fault");
    assert.equal(res.reason, "fault_before_dispatch");
    assert.equal(res.cleanup, "clean");
  }

  // Finding 4: barge_in unchecked recovery speech rejected; echoChecked=false onset accepted
  {
    const { trigger, data } = setup("barge_in");
    const c = byDir(data.mediaCapture, "caller");
    const d = byDir(data.mediaCapture, "callee");
    c[2].payload = d[1].payload.slice();
    c[2].speech = {
      speechCandidate: true,
      echoChecked: false,
      likelyEcho: false,
    };
    const res = assessRecovery(trigger, data, 68, readback);
    assert.equal(res.ok, false);
    assert.equal(res.lastSuccessfulStage, "fault");
    assert.equal(res.firstFailedStage, "recovery");
    assert.equal(res.reason, "missing_recovery_proof");
    assert.equal(res.cleanup, "clean");
  }
  {
    const { trigger, data } = setup("barge_in");
    byDir(data.mediaCapture, "caller")[1].speech.echoChecked = false;
    const res = assessRecovery(trigger, data, 68, readback);
    assert.equal(res.ok, true);
    assert.equal(res.lastSuccessfulStage, "cleanup");
    assert.equal(res.recoveryMs, 40);
  }

  // Round-2 #1-#5 through assessRecovery
  for (const [label, kind, mutate, expectStage, expectRecMs] of [
    [
      "R2_1a_echo_signflip_rec",
      "echo",
      (data) => {
        const c = byDir(data.mediaCapture, "caller");
        c[2].payload = c[1].payload.slice();
        c[2].payload[40] ^= 128;
      },
      "recovery",
      40,
    ],
    [
      "R2_1b_echo_signflip_fault",
      "echo",
      (data) => {
        const c = byDir(data.mediaCapture, "caller");
        c[1].payload = c[2].payload.slice();
        c[1].payload[0] ^= 128;
      },
      "fault",
      null,
    ],
    [
      "R2_1e_echo_const_ref",
      "echo",
      (data) => {
        for (const p of byDir(data.mediaCapture, "callee"))
          p.payload.fill(0x41);
      },
      "fault",
      null,
    ],
    [
      "R2_2_echo_cross_gen_splice",
      "echo",
      (data) => {
        const d = byDir(data.mediaCapture, "callee");
        d[2].payload.fill(0xff);
        d[3].attribution = {
          callIdHash: scope.callIdHash,
          playbackIdHash: newId,
          playbackGeneration: newGen,
        };
        d[3].payload = sineMuLawPayload(660);
        data.recovery.playbackIdHash = newId;
        data.recovery.playbackGeneration = newGen;
        data.recovery.receivedFrameCount = 1;
      },
      "recovery",
      40,
    ],
    [
      "R2_3a_barge_in_onset_third_999",
      "barge_in",
      (data) => {
        const c = byDir(data.mediaCapture, "caller");
        c[1].speech.referencePlaybackIdHash = thirdId;
        c[1].speech.referencePlaybackGeneration = 999;
      },
      "fault",
      null,
    ],
    [
      "R2_3b_barge_in_swap_d1_d2_seq_ts",
      "barge_in",
      (data) => {
        const d = byDir(data.mediaCapture, "callee");
        [d[1].sequenceNumber, d[2].sequenceNumber] = [
          d[2].sequenceNumber,
          d[1].sequenceNumber,
        ];
        [d[1].timestamp, d[2].timestamp] = [d[2].timestamp, d[1].timestamp];
        data.recovery.receivedFrameCount = 1;
      },
      "fault",
      null,
    ],
    [
      "R2_4a_barge_in_callee_echo_caller",
      "barge_in",
      (data) => {
        const c = byDir(data.mediaCapture, "caller");
        for (const p of byDir(data.mediaCapture, "callee").slice(2)) {
          p.payload = c[1].payload.slice();
        }
      },
      "recovery",
      40,
    ],
    [
      "R2_4b_barge_in_unchecked_onset_echo",
      "barge_in",
      (data) => {
        const c = byDir(data.mediaCapture, "caller");
        c[1].payload = byDir(data.mediaCapture, "callee")[0].payload.slice();
        c[1].speech.echoChecked = false;
      },
      "fault",
      null,
    ],
    [
      "R2_5a_barge_in_del_rec_speech",
      "barge_in",
      (data) => {
        delete byDir(data.mediaCapture, "caller")[2].speech;
      },
      "recovery",
      40,
    ],
    [
      "R2_5b_barge_in_checked_onset_echo",
      "barge_in",
      (data) => {
        const c = byDir(data.mediaCapture, "caller");
        c[1].payload = byDir(data.mediaCapture, "callee")[0].payload.slice();
      },
      "fault",
      null,
    ],
  ]) {
    const { trigger, data } = setup(kind);
    mutate(data);
    const res = assessRecovery(trigger, data, 68, readback);
    assert.equal(res.ok, false, label);
    assert.equal(res.firstFailedStage, expectStage, label);
    assert.equal(res.recoveryMs, expectRecMs, label);
    assert.equal(res.cleanup, "clean", label);
    assert.deepEqual(assessRecovery(trigger, data, 68, readback), res, label);
  }

  // Round-3 #1-#4 through assessRecovery
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const shiftEchoCheckedToEnd = (data) => {
    const c = byDir(data.mediaCapture, "caller");
    const tmpP = c[3].payload;
    const tmpS = c[3].speech;
    c[3].payload = c[2].payload;
    c[3].speech = c[2].speech;
    c[2].payload = tmpP;
    c[2].speech = tmpS;
  };

  // Positive controls
  for (const [label, kind, mutate] of [
    [
      "R3_1_ctrl_prior_gen_valid",
      "echo",
      (data) => {
        const d = byDir(data.mediaCapture, "callee");
        const c = byDir(data.mediaCapture, "caller");
        d[0].attribution = {
          callIdHash: scope.callIdHash,
          playbackIdHash: thirdId,
          playbackGeneration: 6,
        };
        d[0].payload = sineMuLawPayload(900);
        c[1].speech = {
          ...c[1].speech,
          referencePlaybackIdHash: scope.playbackIdHash,
          referencePlaybackGeneration: scope.playbackGeneration,
        };
      },
    ],
    [
      "R3_2_ctrl_echo_low_vol",
      "echo",
      (data) => {
        byDir(data.mediaCapture, "caller")[3].payload = sineMuLawPayload(
          440,
          3 * 160,
          200,
        );
      },
    ],
    [
      "R3_2_ctrl_barge_in_low_vol",
      "barge_in",
      (data) => {
        byDir(data.mediaCapture, "caller")[3].payload = sineMuLawPayload(
          440,
          3 * 160,
          200,
        );
      },
    ],
    [
      "R3_3_ctrl_echo_legit_reorder",
      "echo",
      (data) => {
        shiftEchoCheckedToEnd(data);
        const c = byDir(data.mediaCapture, "caller");
        [c[1].sequenceNumber, c[2].sequenceNumber] = [
          c[2].sequenceNumber,
          c[1].sequenceNumber,
        ];
        [c[1].timestamp, c[2].timestamp] = [c[2].timestamp, c[1].timestamp];
      },
    ],
    [
      "R3_3_ctrl_barge_in_legit_reorder",
      "barge_in",
      (data) => {
        const c = byDir(data.mediaCapture, "caller");
        [c[1].sequenceNumber, c[2].sequenceNumber] = [
          c[2].sequenceNumber,
          c[1].sequenceNumber,
        ];
        [c[1].timestamp, c[2].timestamp] = [c[2].timestamp, c[1].timestamp];
      },
    ],
  ]) {
    const { trigger, data } = setup(kind);
    mutate(data);
    const res = assessRecovery(trigger, data, 68, readback, {
      dispatchedAtMs: 20,
    });
    assert.equal(res.ok, true, label);
    assert.equal(res.recoveryMs, 40, label);
    assert.equal(res.cleanup, "clean", label);
    assert.deepEqual(
      assessRecovery(trigger, data, 68, readback, { dispatchedAtMs: 20 }),
      res,
      label,
    );
  }

  // Negative cases
  for (const [label, kind, mutate, expectStage, expectRecMs] of [
    [
      "R3_1_echo_prior_gen_only",
      "echo",
      (data) => {
        const d = byDir(data.mediaCapture, "callee");
        const c = byDir(data.mediaCapture, "caller");
        d[0].attribution = {
          callIdHash: scope.callIdHash,
          playbackIdHash: thirdId,
          playbackGeneration: 6,
        };
        d[0].payload = sineMuLawPayload(900);
        c[1].payload = d[0].payload.slice();
        c[1].speech = {
          ...c[1].speech,
          referencePlaybackIdHash: scope.playbackIdHash,
          referencePlaybackGeneration: scope.playbackGeneration,
        };
      },
      "fault",
      null,
    ],
    [
      "R3_2_echo_hidden_residual_echo",
      "echo",
      (data) => {
        const d = byDir(data.mediaCapture, "callee");
        const c = byDir(data.mediaCapture, "caller");
        d[1].payload = sineMuLawPayload(440, 160, 16000);
        c[3].payload = d[1].payload.slice();
      },
      "recovery",
      40,
    ],
    [
      "R3_2_barge_in_hidden_residual_echo",
      "barge_in",
      (data) => {
        const d = byDir(data.mediaCapture, "callee");
        const c = byDir(data.mediaCapture, "caller");
        d[1].payload = sineMuLawPayload(440, 160, 16000);
        c[3].payload = d[1].payload.slice();
      },
      "recovery",
      40,
    ],
    [
      "R3_3_echo_reordered_bad_ref",
      "echo",
      (data) => {
        shiftEchoCheckedToEnd(data);
        const c = byDir(data.mediaCapture, "caller");
        c[2].payload = sineMuLawPayload(900);
        c[2].speech = {
          speechCandidate: true,
          echoChecked: true,
          likelyEcho: false,
          referencePlaybackIdHash: thirdId,
          referencePlaybackGeneration: 999,
        };
        [c[1].sequenceNumber, c[2].sequenceNumber] = [
          c[2].sequenceNumber,
          c[1].sequenceNumber,
        ];
        [c[1].timestamp, c[2].timestamp] = [c[2].timestamp, c[1].timestamp];
      },
      "recovery",
      40,
    ],
    [
      "R3_3_barge_in_reordered_bad_ref",
      "barge_in",
      (data) => {
        const c = byDir(data.mediaCapture, "caller");
        c[2].payload = sineMuLawPayload(900);
        c[2].speech = {
          speechCandidate: true,
          echoChecked: true,
          likelyEcho: false,
          referencePlaybackIdHash: thirdId,
          referencePlaybackGeneration: 999,
        };
        [c[1].sequenceNumber, c[2].sequenceNumber] = [
          c[2].sequenceNumber,
          c[1].sequenceNumber,
        ];
        [c[1].timestamp, c[2].timestamp] = [c[2].timestamp, c[1].timestamp];
      },
      "recovery",
      40,
    ],
    [
      "R3_4_echo_removed_callee_gap",
      "echo",
      (data) => {
        shiftEchoCheckedToEnd(data);
        const c = byDir(data.mediaCapture, "caller");
        const d = byDir(data.mediaCapture, "callee");
        d[2].payload = c[3].payload.slice();
        data.mediaCapture.packets = data.mediaCapture.packets.filter(
          (p) => p !== d[2],
        );
        data.recovery.receivedFrameCount = 1;
      },
      "recovery",
      40,
    ],
    [
      "R3_4_echo_late_callee_gap",
      "echo",
      (data) => {
        shiftEchoCheckedToEnd(data);
        const c = byDir(data.mediaCapture, "caller");
        const d = byDir(data.mediaCapture, "callee");
        d[2].payload = c[3].payload.slice();
        d[2].arrivalMs = 61;
        sortPkts(data.mediaCapture.packets);
        data.recovery.receivedFrameCount = 1;
      },
      "recovery",
      40,
    ],
  ]) {
    const { trigger, data } = setup(kind);
    mutate(data);
    const res = assessRecovery(trigger, data, 68, readback, {
      dispatchedAtMs: 20,
    });
    assert.equal(res.ok, false, label);
    assert.equal(res.firstFailedStage, expectStage, label);
    assert.equal(
      res.reason,
      expectStage === "fault" ? "invalid_fault" : "missing_recovery_proof",
      label,
    );
    assert.equal(res.recoveryMs, expectRecMs, label);
    assert.equal(res.cleanup, "clean", label);
    assert.deepEqual(
      assessRecovery(trigger, data, 68, readback, { dispatchedAtMs: 20 }),
      res,
      label,
    );
  }

  // Round-4 #1-#3 through assessRecovery
  for (const kind of ["echo", "barge_in"]) {
    // #1 positive control: amp 200 non-speech & valid custom vadRmsThreshold
    const lowCtrl = setup(kind);
    byDir(lowCtrl.data.mediaCapture, "caller")[3].payload = sineMuLawPayload(
      440,
      3 * 160,
      200,
    );
    assert.equal(
      assessRecovery(lowCtrl.trigger, lowCtrl.data, 68, readback, {
        dispatchedAtMs: 20,
      }).ok,
      true,
      `R4_1_ctrl_${kind}_low`,
    );

    const customCtrl = setup(kind);
    customCtrl.data.mediaCapture.vadRmsThreshold = 7000;
    byDir(customCtrl.data.mediaCapture, "caller")[3].payload = sineMuLawPayload(
      440,
      3 * 160,
      5000,
    );
    assert.equal(
      assessRecovery(customCtrl.trigger, customCtrl.data, 68, readback, {
        dispatchedAtMs: 20,
        vadRmsThreshold: 7000,
      }).ok,
      true,
      `R4_1_ctrl_${kind}_custom_threshold`,
    );
    assert.throws(
      () =>
        assessRecovery(customCtrl.trigger, customCtrl.data, 68, readback, {
          dispatchedAtMs: 20,
          vadRmsThreshold: 0,
        }),
      TypeError,
    );

    // #2 positive control: post-window higher-seq echo passes
    const postCtrl = setup(kind);
    const postC = byDir(postCtrl.data.mediaCapture, "caller");
    const postD = byDir(postCtrl.data.mediaCapture, "callee");
    const lastC = postC[postC.length - 1];
    postCtrl.data.mediaCapture.packets.push({
      ...lastC,
      sequenceNumber: (lastC.sequenceNumber + 1) & 0xffff,
      timestamp: (lastC.timestamp + 160) >>> 0,
      arrivalMs: 61,
      payload: postD[1].payload.slice(),
      speech: {
        speechCandidate: true,
        echoChecked: true,
        likelyEcho: true,
      },
    });
    sortPkts(postCtrl.data.mediaCapture.packets);
    assert.equal(
      assessRecovery(postCtrl.trigger, postCtrl.data, 68, readback, {
        dispatchedAtMs: 20,
      }).ok,
      true,
      `R4_2_ctrl_${kind}_post_window_higher_seq`,
    );

    // #1 and #2 rejection cases
    for (const [label, mutate] of [
      [
        `R4_1_${kind}_amp9000_hidden_echo`,
        (data) => {
          if (kind === "echo") shiftEchoCheckedToEnd(data);
          const c = byDir(data.mediaCapture, "caller");
          const d = byDir(data.mediaCapture, "callee");
          d[1].payload = sineMuLawPayload(440, 160, 9000);
          c[2].payload = d[1].payload.slice();
        },
      ],
      [
        `R4_1_${kind}_unmod_callee_hidden_echo`,
        (data) => {
          if (kind === "echo") shiftEchoCheckedToEnd(data);
          const c = byDir(data.mediaCapture, "caller");
          const d = byDir(data.mediaCapture, "callee");
          c[2].payload = d[1].payload.slice();
        },
      ],
      [
        `R4_2_${kind}_late_residual_echo`,
        (data) => {
          if (kind === "echo") shiftEchoCheckedToEnd(data);
          const c = byDir(data.mediaCapture, "caller");
          const d = byDir(data.mediaCapture, "callee");
          c[2].payload = d[1].payload.slice();
          c[2].speech = {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
          };
          c[2].arrivalMs = 61;
          sortPkts(data.mediaCapture.packets);
        },
      ],
      [
        `R4_2_${kind}_late_residual_echo_wrap`,
        (data) => {
          if (kind === "echo") shiftEchoCheckedToEnd(data);
          const c = byDir(data.mediaCapture, "caller");
          const d = byDir(data.mediaCapture, "callee");
          c.forEach((p, j) => {
            p.sequenceNumber = (65535 - 1 + j) & 0xffff;
          });
          c[2].payload = d[1].payload.slice();
          c[2].speech = {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
          };
          c[2].arrivalMs = 61;
          sortPkts(data.mediaCapture.packets);
        },
      ],
      [
        `R4_2_${kind}_removed_b`,
        (data) => {
          if (kind === "echo") shiftEchoCheckedToEnd(data);
          const b = byDir(data.mediaCapture, "caller")[2];
          data.mediaCapture.packets = data.mediaCapture.packets.filter(
            (p) => p !== b,
          );
        },
      ],
      [
        `R4_2_${kind}_late_silent`,
        (data) => {
          if (kind === "echo") shiftEchoCheckedToEnd(data);
          byDir(data.mediaCapture, "caller")[2].arrivalMs = 61;
          sortPkts(data.mediaCapture.packets);
        },
      ],
    ]) {
      const { trigger, data } = setup(kind);
      mutate(data);
      const res = assessRecovery(trigger, data, 68, readback, {
        dispatchedAtMs: 20,
      });
      assert.equal(res.ok, false, label);
      assert.equal(res.lastSuccessfulStage, "fault", label);
      assert.equal(res.firstFailedStage, "recovery", label);
      assert.equal(res.reason, "missing_recovery_proof", label);
      assert.equal(res.recoveryMs, 40, label);
      assert.equal(res.cleanup, "clean", label);
      assert.deepEqual(
        assessRecovery(trigger, data, 68, readback, { dispatchedAtMs: 20 }),
        res,
        label,
      );
    }

    // #3 policy layer retains fault/invalid_fault & recovery/invalid_recovery
    for (const [target, expectStage, expectReason] of [
      ["fault", "fault", "invalid_fault"],
      ["recovery", "recovery", "invalid_recovery"],
    ]) {
      for (const [field, value] of [
        ["callIdHash", "c".repeat(64)],
        ["sessionIdHash", "f".repeat(64)],
        ["generation", 777],
        ["triggerId", "another-event"],
      ]) {
        const { trigger, data } = setup(kind);
        data[target][field] = value;
        const res = assessRecovery(trigger, data, 68, readback, {
          dispatchedAtMs: 20,
        });
        assert.equal(res.ok, false, `R4_3_${kind}_${target}_${field}`);
        assert.equal(
          res.firstFailedStage,
          expectStage,
          `R4_3_${kind}_${target}_${field}`,
        );
        assert.equal(
          res.reason,
          expectReason,
          `R4_3_${kind}_${target}_${field}`,
        );
      }
    }
  }
});

for (const [kind, selfReported] of [
  ["rtp_loss", { type: "packet_loss", lostPacketCount: 1 }],
  ["rtp_jitter", { type: "packet_jitter", jitterMs: 0.96875 }],
  ["rtp_reorder", { type: "packet_reorder", reorderedPacketCount: 1 }],
]) {
  test(
    kind +
      " requires measured bidirectional RTP evidence and rejects self-reported or wrong-direction substitutes",
    () => {
      const { data, check } = activeCall(
        kind,
        "rtp_frame",
        { ...selfReported, direction: "caller" },
        {
          type: "audio_resumed",
          direction: "caller",
          echoAssessment: "checked_non_echo",
        },
        { direction: "caller", channelIdHash: "4".repeat(64) },
      );
      data.mediaCapture = rtpCaptureForPolicy(kind);
      if (kind === "rtp_reorder") {
        data.recovery.atMs = 80;
        data.cleanup.atMs = 85;
      }
      const checkAtCaptureCutoff = () =>
        check(kind === "rtp_reorder" ? 89 : 72);
      assert.equal(checkAtCaptureCutoff().ok, true);

      data.recovery.echoAssessment = "echo";
      assert.equal(checkAtCaptureCutoff().firstFailedStage, "recovery");
      data.recovery.echoAssessment = "checked_non_echo";

      const originalCapture = data.mediaCapture;
      // Missing capture with hand-filled positive counters must fail at fault
      delete data.mediaCapture;
      assert.equal(checkAtCaptureCutoff().firstFailedStage, "fault");
      // Clean capture with hand-filled positive counters must fail at fault
      data.mediaCapture = rtpCaptureForPolicy("clean");
      assert.equal(checkAtCaptureCutoff().firstFailedStage, "fault");
      // Wrong direction must fail at fault
      data.mediaCapture = originalCapture;
      data.fault.direction = "callee";
      assert.equal(checkAtCaptureCutoff().firstFailedStage, "fault");
      data.fault.direction = "caller";
      // Silent recovery audio fails at recovery
      const silentCapture = structuredClone(originalCapture);
      for (const packet of silentCapture.packets) {
        if (packet.direction === "caller" && packet.arrivalMs > 21) {
          packet.payload.fill(0xff);
        }
      }
      data.mediaCapture = silentCapture;
      assert.equal(checkAtCaptureCutoff().firstFailedStage, "recovery");
    },
  );
}

function statusRead(connection = scope) {
  return {
    callIdHash,
    sessionIdHash: scope.sessionIdHash,
    connectionIdHash: connection.connectionIdHash,
    generation: connection.generation,
    toolCallIdHash: "6".repeat(64),
    atMs: 50,
    taskRef: "task",
    operationRef: "operation",
    receiptId: "receipt",
    toolName: "get_operation_status",
    executionRef: "execution",
    correlationRef: "execution",
    statusCode: 201,
    outcome: "ok",
    effect: "create_booking",
    status: "succeeded",
    resourceRef: "order",
  };
}

function restored(generation = 4, lost = false) {
  const connection = {
    callIdHash,
    sessionIdHash: scope.sessionIdHash,
    connectionIdHash: "5".repeat(64),
    generation,
    taskRef: scope.taskRef,
    operationRef: scope.operationRef,
    receiptId: scope.receiptId,
  };
  const snapshot = {
    ...connection,
    atMs: 35,
    orderId: "order",
    confirmationArmed: false,
  };
  const staleConfirmation = {
    ...scope,
    atMs: 60,
    outcome: "rejected",
    reason: "stale_generation",
  };
  return activeCall(
    "provider_disconnect",
    "receipt_committed",
    { type: "provider_disconnected" },
    {
      ...connection,
      type: "session_restored",
      lookup: "get_operation_status",
      reconnectedAtMs: 30,
      snapshot,
      staleConfirmation,
      dispatches: [statusRead(connection)],
      ...(lost && { lostReply: { ...scope, atMs: 22, outcome: "lost" } }),
    },
    lost
      ? { replyPending: true, toolEvents: accepted.toolEvents.slice(0, -1) }
      : {},
  );
}

test("C06 restore accepts a generation gap after a failed reconnect attempt", () => {
  assert.equal(restored(6).check().ok, true);
});

test("C06 restore rejects a redispatched mutation even with a single durable commit", () => {
  const { data, check } = restored();
  assert.equal(check().ok, true);
  data.recovery.dispatches.push({
    ...statusRead(data.recovery),
    toolName: "respond_to_confirmation",
    toolCallIdHash: "7".repeat(64),
  });
  assert.equal(check().ok, false);
});

test("provider reconnect needs a newer generation, matching restored snapshot and rejected stale confirmation", () => {
  const { data, check } = restored();
  assert.equal(check().ok, true);
  const good = data.recovery;
  const { snapshot, staleConfirmation } = good;
  for (const change of [
    { type: "session_ready" },
    { lookup: "respond_to_confirmation" },
    { lookup: undefined },
    { generation: 3 },
    { generation: 5 },
    { snapshot: undefined },
    { snapshot: { ...snapshot, sessionIdHash: "other" } },
    { snapshot: { ...snapshot, generation: 3 } },
    { snapshot: { ...snapshot, operationRef: "other" } },
    { snapshot: { ...snapshot, receiptId: "new" } },
    { snapshot: { ...snapshot, orderId: "new" } },
    { staleConfirmation: undefined },
    { staleConfirmation: { ...staleConfirmation, generation: 4 } },
    { staleConfirmation: { ...staleConfirmation, outcome: "accepted" } },
    { staleConfirmation: { ...staleConfirmation, atMs: 20 } },
  ]) {
    data.recovery = { ...good, ...change };
    assert.equal(check().firstFailedStage, "recovery");
  }
});

test("timeout after commit needs the original operation status and a single durable result", () => {
  const { data, check } = activeCall(
    "api_timeout",
    "receipt_committed",
    { type: "api_timeout" },
    {
      type: "operation_reconciled",
      lookup: "get_operation_status",
      dispatches: [statusRead()],
      operationRef: "operation",
    },
  );
  assert.equal(check().ok, true);
  const good = data.recovery;
  for (const change of [
    { lookup: "create_owned_order" },
    { operationRef: "new" },
    { booking: null },
    { durableCommitCount: 2 },
    { booking: { ...good.booking, receiptId: "other" } },
    { booking: { ...good.booking, orderId: "other" } },
    { booking: { ...good.booking, dispatchWorkId: "another" } },
  ]) {
    data.recovery = { ...good, ...change };
    assert.equal(check().ok, false);
  }
});

test("worker recovery requires a replacement worker and retains the original booking", () => {
  const { data, check } = activeCall(
    "worker_restart",
    "operation_accepted",
    { type: "worker_stopped", workerIdHash: "original" },
    { type: "worker_ready", workerIdHash: "replacement" },
  );
  assert.equal(check().ok, true);
  data.recovery.workerIdHash = "original";
  assert.equal(check().firstFailedStage, "recovery");
  data.recovery.workerIdHash = "replacement";
  data.recovery.booking.orderVersion++;
  assert.equal(check().ok, true);
  data.recovery.booking.receiptVersion++;
  assert.equal(check().reason, "receipt_mismatch");
});

test("repeated evaluation never mutates observations or leaks business IDs", () => {
  const data = observations();
  const original = structuredClone(data);
  assert.deepEqual(hangup(data), {
    ok: true,
    lastSuccessfulStage: "cleanup",
    firstFailedStage: null,
    failureCategory: null,
    reason: null,
    recoveryMs: 49,
    cleanup: "clean",
  });
  assert.deepEqual(hangup(data), hangup(original));
  assert.deepEqual(data, original);
  data.recovery.booking.orderId = "private-business-id";
  assert.doesNotMatch(JSON.stringify(hangup(data)), /private-business-id/u);
});

test("a different trigger in the same call cannot supply the recovery checkpoint", () => {
  const data = observations();
  data.recovery.triggerId = "other-event";
  assert.equal(hangup(data).ok, false);
});

test("two equally incomplete closure observations do not prove durable cleanup", () => {
  const data = observations();
  delete data.closed.booking.hangup.sessionVersion;
  delete data.recovery.booking.hangup.sessionVersion;
  assert.equal(hangup(data).ok, false);
});

test("C06 no checkpoint may borrow a different turn, item, confirmation or receipt", () => {
  for (const checkpoint of [
    "before",
    "confirmation",
    "closed",
    "replay",
    "fault",
    "recovery",
  ]) {
    for (const field of Object.keys(scope)) {
      const data = observations();
      delete data[checkpoint][field];
      assert.equal(hangup(data).ok, false, checkpoint + " missing " + field);
      data[checkpoint][field] =
        typeof scope[field] === "number" ? scope[field] + 1 : "9".repeat(64);
      assert.equal(hangup(data).ok, false, checkpoint + " changed " + field);
    }
  }
  const data = observations();
  data.confirmation.playbackGeneration = data.before.playbackGeneration = 6;
  assert.equal(hangup(data).ok, false);
  const [trigger] = scheduleFaults(plan, [accepted], 20);
  assert.equal(
    assessRecovery(
      { ...trigger, turnId: "wrong" },
      observations(),
      72,
      readback,
    ).firstFailedStage,
    "trigger",
  );
});

test("C06 restore after a lost result requires a read of the original receipt, never a second write", async () => {
  const { trigger, data, check } = restored(6, true);
  const ledger = createFaultExecutionLedger(createOfflineFaultStore());
  let calls = 0;
  const send = () =>
    executeFault(
      ledger,
      "run",
      trigger,
      { provider_disconnect: () => calls++ },
      () => 20,
    );
  const record = send();
  await Promise.all([record.promise, send().promise]);
  assert.equal(calls, 1);
  const assess = () =>
    assessExecutedRecovery(record, trigger, data, 72, readback);
  assert.equal(assess().ok, true);
  assert.equal(check().ok, true);
  const good = structuredClone(data.recovery);
  const [read] = good.dispatches;
  for (const change of [
    { lostReply: undefined },
    { lostReply: { ...good.lostReply, outcome: "sent" } },
    { lostReply: { ...good.lostReply, generation: 6 } },
    { lostReply: { ...good.lostReply, atMs: 31 } },
    { dispatches: undefined },
    { dispatches: [] },
    { dispatches: [read, read] },
    { dispatches: [{ ...read, toolName: "list_bookings" }] },
    {
      dispatches: [
        read,
        {
          ...read,
          toolName: "respond_to_confirmation",
          toolCallIdHash: "9".repeat(64),
          status: "rejected",
        },
      ],
    },
    {
      dispatches: [
        read,
        {
          ...read,
          toolName: "create_owned_order",
          operationRef: "other",
          taskRef: "other",
          toolCallIdHash: "9".repeat(64),
        },
      ],
    },
    { booking: { ...good.booking, receiptId: "other" } },
    { durableCommitCount: 2 },
    { commands: [{ ...good.commands[0], commandId: "other" }] },
  ]) {
    data.recovery = { ...good, ...change };
    assert.equal(assess().ok, false);
  }
  for (const change of [
    { toolCallIdHash: scope.toolCallIdHash },
    { generation: 3 },
    { connectionIdHash: scope.connectionIdHash },
    { sessionIdHash: "a".repeat(64) },
    { taskRef: "other" },
    { operationRef: "other" },
    { receiptId: "other" },
    { statusCode: 500 },
    { errorCode: "STALE_GENERATION" },
    { outcome: "rejected" },
    { status: "pending" },
    { executionRef: undefined, correlationRef: undefined },
    { correlationRef: "other" },
    { effect: "cancel_booking" },
    { resourceRef: "other" },
    { atMs: 34 },
    { atMs: 70 },
  ]) {
    data.recovery = { ...good, dispatches: [{ ...read, ...change }] };
    assert.equal(assess().ok, false, Object.keys(change).join(","));
  }
  data.recovery = good;
  data.cleanup.atMs = 80;
  assert.equal(
    assessExecutedRecovery(record, trigger, data, 80, readback).reason,
    "cleanup_timeout",
  );
  assert.equal(calls, 1);
});

test("C06 restore isolates interleaved task receipts and permits read-only observations", () => {
  const { data, check } = restored();
  const [read] = data.recovery.dispatches;
  const other = {
    ...read,
    taskRef: "two",
    operationRef: "op-two",
    receiptId: "receipt-two",
    resourceRef: "order-two",
    toolCallIdHash: "7".repeat(64),
    executionRef: "other",
    correlationRef: "other",
  };
  const bookingRead = {
    ...read,
    toolName: "get_booking",
    toolCallIdHash: "8".repeat(64),
  };
  for (const dispatches of [
    [other, read],
    [read, other],
    [bookingRead, other, read],
  ]) {
    data.recovery.dispatches = dispatches;
    assert.equal(check().ok, true);
  }
  for (const dispatches of [
    [other],
    [other, bookingRead],
    [other, { ...read, taskRef: "two" }],
    [read, { ...other, receiptId: "receipt" }],
  ]) {
    data.recovery.dispatches = dispatches;
    assert.equal(check().ok, false);
  }
});

test("C06 restored session cannot reuse a socket, generation, old output or expired proposal", () => {
  for (const generation of [2, 3, 3.5, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(restored(generation).check().ok, false);
  const { data, check } = restored();
  const good = structuredClone(data.recovery);
  const { snapshot, staleConfirmation } = good;
  for (const change of [
    {
      connectionIdHash: scope.connectionIdHash,
      snapshot: { ...snapshot, connectionIdHash: scope.connectionIdHash },
      dispatches: [
        { ...good.dispatches[0], connectionIdHash: scope.connectionIdHash },
      ],
    },
    { reconnectedAtMs: 21 },
    { reconnectedAtMs: 36 },
    { reconnectedAtMs: undefined },
    { snapshot: { ...snapshot, atMs: 29 } },
    { snapshot: { ...snapshot, confirmationArmed: true } },
    { snapshot: { ...snapshot, connectionIdHash: scope.connectionIdHash } },
    { snapshot: { ...snapshot, taskRef: "two" } },
    { staleConfirmation: { ...staleConfirmation, atMs: 29 } },
    { staleConfirmation: { ...staleConfirmation, confirmationId: "other" } },
    { staleConfirmation: { ...staleConfirmation, playbackGeneration: 6 } },
    { staleConfirmation: { ...staleConfirmation, turnId: "another" } },
    {
      staleConfirmation: {
        ...staleConfirmation,
        connectionIdHash: good.connectionIdHash,
      },
    },
    {
      staleConfirmation: {
        ...staleConfirmation,
        toolCallIdHash: "9".repeat(64),
      },
    },
  ]) {
    data.recovery = { ...good, ...change };
    assert.equal(check().ok, false, Object.keys(change).join(","));
  }
});

test("C06 API timeout cannot hide a second dispatch behind an unchanged DB receipt", () => {
  const { data, check } = activeCall(
    "api_timeout",
    "receipt_committed",
    { type: "api_timeout" },
    {
      type: "operation_reconciled",
      lookup: "get_operation_status",
      dispatches: [statusRead()],
    },
  );
  assert.equal(check().ok, true);
  data.recovery.dispatches.push({
    ...statusRead(),
    toolName: "respond_to_confirmation",
    toolCallIdHash: "9".repeat(64),
  });
  assert.equal(check().ok, false);
  delete data.recovery.dispatches;
  assert.equal(check().ok, false);
});

test("assessRecovery enforces options.dispatchedAtMs lower bound for non-RTP faults and preserves cleanup", () => {
  const [trigger] = scheduleFaults(plan, [accepted], 72);
  const data = observations();
  data.fault.atMs = 21;
  data.cleanup.openChannels = 1;
  const early = assessRecovery(trigger, data, 72, readback, {
    dispatchedAtMs: 22,
  });
  assert.equal(early.ok, false);
  assert.equal(early.firstFailedStage, "fault");
  assert.equal(early.reason, "fault_before_dispatch");
  assert.equal(early.cleanup, "leaked");

  data.cleanup.openChannels = 0;
  assert.equal(
    assessRecovery(trigger, data, 72, readback, { dispatchedAtMs: 21 }).ok,
    true,
  );
  assert.equal(
    assessRecovery(trigger, data, 72, readback, { dispatchedAtMs: 73 }).reason,
    "invalid_fault",
  );
});

test("PR #4193 round-5 #1-#3: scheduleFaults pins vadRmsThreshold and assessRecovery rejects unbound threshold, duplicate audio conflicts, and barge_in callee seq gaps", () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const setup = (kind, planExtra = {}) => {
    const fx = conversationCaptureForPolicy(kind);
    const { data } = activeCall(
      kind,
      "assistant_audio_started",
      kind === "barge_in"
        ? { type: "barge_in", assistantPlaying: true, outputCleared: true }
        : { type: "echo_observed" },
      {
        type: "audio_resumed",
        receivedFrameCount: 2,
        echoAssessment: "checked_non_echo",
        ...(kind === "barge_in"
          ? { playbackIdHash: fx.newId, playbackGeneration: fx.newGen }
          : {}),
      },
      { channelIdHash: "4".repeat(64) },
    );
    data.mediaCapture = fx.capture;
    data.fault.atMs = 25;
    data.recovery.atMs = 60;
    data.cleanup.atMs = 65;
    const [trigger] = scheduleFaults(
      { ...plan, faults: [kind], channelIdHash: "4".repeat(64), ...planExtra },
      [
        {
          ...accepted,
          type: "assistant_audio_started",
          channelIdHash: "4".repeat(64),
        },
      ],
      68,
    );
    return { trigger, data };
  };

  for (const kind of ["echo", "barge_in"]) {
    // scheduleFaults validates optional plan.vadRmsThreshold
    for (const bad of [0, -1, Number.NaN, "7000"]) {
      assert.throws(() => setup(kind, { vadRmsThreshold: bad }), TypeError);
    }

    // #1: unbound capture.vadRmsThreshold rejected at fault; pinned plan.vadRmsThreshold passes
    const unbound = setup(kind);
    const ubC = byDir(unbound.data.mediaCapture, "caller");
    const ubD = byDir(unbound.data.mediaCapture, "callee");
    ubD[2].payload = sineMuLawPayload(440, 2 * 160, 9000);
    ubC[3].payload = ubD[2].payload.slice();
    unbound.data.mediaCapture.vadRmsThreshold = 7000;
    const rUnbound = assessRecovery(
      unbound.trigger,
      unbound.data,
      68,
      readback,
      {
        dispatchedAtMs: 20,
      },
    );
    assert.equal(rUnbound.ok, false, `${kind}:unbound`);
    assert.equal(rUnbound.firstFailedStage, "fault", `${kind}:unbound`);
    assert.equal(rUnbound.reason, "invalid_fault", `${kind}:unbound`);
    assert.equal(rUnbound.recoveryMs, null, `${kind}:unbound`);
    assert.equal(rUnbound.cleanup, "clean", `${kind}:unbound`);

    const pinned = setup(kind, { vadRmsThreshold: 7000 });
    assert.equal(pinned.trigger.vadRmsThreshold, 7000);
    pinned.data.mediaCapture.vadRmsThreshold = 7000;
    byDir(pinned.data.mediaCapture, "caller")[3].payload = sineMuLawPayload(
      440,
      3 * 160,
      5000,
    );
    assert.equal(
      assessRecovery(pinned.trigger, pinned.data, 68, readback, {
        dispatchedAtMs: 20,
      }).ok,
      true,
      `${kind}:pinned_7000`,
    );

    // #2: duplicate audio conflicts rejected at expected stage; identical duplicates count once
    const dupCases = [
      [
        "dup_b",
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          cap.packets.push({
            ...c[2],
            arrivalMs: c[2].arrivalMs + 1,
            payload: d[1].payload.slice(),
          });
          sortPkts(cap.packets);
        },
        "recovery",
        "missing_recovery_proof",
        40,
      ],
      [
        "dup_ci",
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          cap.packets.push({
            ...c[1],
            arrivalMs: c[1].arrivalMs + 1,
            payload:
              kind === "echo" ? sineMuLawPayload(1100) : d[0].payload.slice(),
          });
          sortPkts(cap.packets);
        },
        "fault",
        "invalid_fault",
        null,
      ],
      [
        "dup_di1",
        (cap) => {
          const d = byDir(cap, "callee");
          cap.packets.push({
            ...d[2],
            arrivalMs: d[2].arrivalMs + 1,
            payload: new Uint8Array(160).fill(0xff),
          });
          sortPkts(cap.packets);
        },
        "recovery",
        "missing_recovery_proof",
        40,
      ],
    ];
    for (const [label, mutate, stage, reason, recMs] of dupCases) {
      const s = setup(kind);
      mutate(s.data.mediaCapture);
      const r = assessRecovery(s.trigger, s.data, 68, readback, {
        dispatchedAtMs: 20,
      });
      assert.equal(r.ok, false, `${kind}:${label}`);
      assert.equal(r.firstFailedStage, stage, `${kind}:${label}`);
      assert.equal(r.reason, reason, `${kind}:${label}`);
      assert.equal(r.recoveryMs, recMs, `${kind}:${label}`);
      assert.equal(r.cleanup, "clean", `${kind}:${label}`);
    }

    const ident = setup(kind);
    const idC = byDir(ident.data.mediaCapture, "caller");
    const idD = byDir(ident.data.mediaCapture, "callee");
    ident.data.mediaCapture.packets.push(
      {
        ...idC[1],
        arrivalMs: idC[1].arrivalMs + 1,
        payload: idC[1].payload.slice(),
      },
      {
        ...idC[2],
        arrivalMs: idC[2].arrivalMs + 1,
        payload: idC[2].payload.slice(),
      },
      {
        ...idD[2],
        arrivalMs: idD[2].arrivalMs + 1,
        payload: idD[2].payload.slice(),
      },
    );
    sortPkts(ident.data.mediaCapture.packets);
    assert.equal(
      assessRecovery(ident.trigger, ident.data, 68, readback, {
        dispatchedAtMs: 20,
      }).ok,
      true,
      `${kind}:ident_dup`,
    );
  }

  // #3: barge_in callee sequence gap hiding new-gen caller replay (normal & wraparound)
  for (const [label, wrap] of [
    ["normal", false],
    ["wrap", true],
  ]) {
    const s = setup("barge_in");
    const c = byDir(s.data.mediaCapture, "caller");
    const d = byDir(s.data.mediaCapture, "callee");
    if (wrap) {
      d.forEach((p, j) => {
        p.sequenceNumber = (65535 - 1 + j) & 0xffff;
      });
    }
    d[2].payload = c[1].payload.slice();
    d[2].arrivalMs = 61;
    s.data.recovery.receivedFrameCount = 1;
    sortPkts(s.data.mediaCapture.packets);
    const r = assessRecovery(s.trigger, s.data, 68, readback, {
      dispatchedAtMs: 20,
    });
    assert.equal(r.ok, false, label);
    assert.equal(r.lastSuccessfulStage, "fault", label);
    assert.equal(r.firstFailedStage, "recovery", label);
    assert.equal(r.reason, "missing_recovery_proof", label);
    assert.equal(r.recoveryMs, 40, label);
    assert.equal(r.cleanup, "clean", label);
  }

  const reorder = setup("barge_in");
  const rD = byDir(reorder.data.mediaCapture, "callee");
  [rD[2].sequenceNumber, rD[3].sequenceNumber] = [
    rD[3].sequenceNumber,
    rD[2].sequenceNumber,
  ];
  [rD[2].timestamp, rD[3].timestamp] = [rD[3].timestamp, rD[2].timestamp];
  sortPkts(reorder.data.mediaCapture.packets);
  assert.equal(
    assessRecovery(reorder.trigger, reorder.data, 68, readback, {
      dispatchedAtMs: 20,
    }).ok,
    true,
  );

  const post = setup("barge_in");
  const pC = byDir(post.data.mediaCapture, "caller");
  const pD = byDir(post.data.mediaCapture, "callee");
  pD[3].payload = pC[1].payload.slice();
  pD[3].arrivalMs = 61;
  post.data.recovery.receivedFrameCount = 1;
  sortPkts(post.data.mediaCapture.packets);
  assert.equal(
    assessRecovery(post.trigger, post.data, 68, readback, {
      dispatchedAtMs: 20,
    }).ok,
    true,
  );
});

test("PR #4193 round-6 #1-#2: assessRecovery checks full recovery-window callee arrivals regardless of seq filtering or recovery playback pinning", () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const swapSeqTs = (a, b) => {
    [a.sequenceNumber, b.sequenceNumber] = [b.sequenceNumber, a.sequenceNumber];
    [a.timestamp, b.timestamp] = [b.timestamp, a.timestamp];
  };
  const oldId = scope.playbackIdHash;
  const oldGen = scope.playbackGeneration;
  const newId = "9".repeat(64);
  const newGen = oldGen + 1;
  const channelIdHash = "4".repeat(64);
  const times = [0, 20, 40, 60, 80, 100];
  const setup = (kind) => {
    const oldFrames = times.map((_, idx) =>
      sineMuLawPayload(440, idx * 160, 10000),
    );
    const newFrames = times.map((_, idx) =>
      sineMuLawPayload(660, idx * 160, 10000),
    );
    const callerWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
    const silence = () => new Uint8Array(160).fill(0xff);
    const mk = (direction, ssrc, idx, ms, payload, extra = {}) => ({
      direction,
      source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      ssrc,
      payloadType: 0,
      sequenceNumber: (direction === "caller" ? 2000 : 1000) + idx,
      timestamp: (direction === "caller" ? 800000 : 500000) + idx * 160,
      arrivalMs: ms,
      payload,
      ...extra,
    });
    const callee = times.map((ms, idx) =>
      mk(
        "callee",
        2222,
        idx,
        ms,
        kind === "barge_in" && ms > 60 ? newFrames[idx] : oldFrames[idx],
        {
          attribution: {
            callIdHash: scope.callIdHash,
            playbackIdHash: kind === "barge_in" && ms > 60 ? newId : oldId,
            playbackGeneration:
              kind === "barge_in" && ms > 60 ? newGen : oldGen,
          },
        },
      ),
    );
    const caller = times.map((ms, idx) => {
      if (ms === 60) {
        return mk(
          "caller",
          1111,
          idx,
          ms,
          kind === "echo" ? oldFrames[1].slice() : callerWave(idx),
          {
            speech: {
              speechCandidate: true,
              echoChecked: true,
              likelyEcho: kind === "echo",
            },
          },
        );
      }
      if (kind === "echo" && ms === 100) {
        return mk("caller", 1111, idx, ms, callerWave(idx), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
          },
        });
      }
      return mk("caller", 1111, idx, ms, silence(), {
        speech: {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        },
      });
    });
    const { data } = activeCall(
      kind,
      "assistant_audio_started",
      kind === "barge_in"
        ? { type: "barge_in", assistantPlaying: true, outputCleared: true }
        : { type: "echo_observed" },
      {
        type: "audio_resumed",
        receivedFrameCount: 2,
        echoAssessment: "checked_non_echo",
        ...(kind === "barge_in"
          ? { playbackIdHash: newId, playbackGeneration: newGen }
          : {}),
      },
      { channelIdHash },
    );
    data.mediaCapture = {
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      packets: sortPkts([...caller, ...callee]),
    };
    data.fault.atMs = 65;
    data.recovery.atMs = 100;
    data.cleanup.atMs = 110;
    const [trigger] = scheduleFaults(
      {
        ...plan,
        faults: [kind],
        channelIdHash,
        recoveryTimeoutMs: 120,
        cleanupTimeoutMs: 20,
      },
      [
        {
          ...accepted,
          type: "assistant_audio_started",
          channelIdHash,
        },
      ],
      20,
    );
    return { trigger, data };
  };

  for (const withCount of [true, false]) {
    const run = (s, rec) => {
      Object.assign(s.data.recovery, rec);
      if (!withCount) {
        delete s.data.recovery.receivedFrameCount;
      }
      sortPkts(s.data.mediaCapture.packets);
      return assessRecovery(s.trigger, s.data, 120, readback, {
        dispatchedAtMs: 45,
      });
    };
    const assertReject = (r, label) => {
      assert.equal(r.ok, false, label);
      assert.equal(r.lastSuccessfulStage, "fault", label);
      assert.equal(r.firstFailedStage, "recovery", label);
      assert.equal(r.reason, "missing_recovery_proof", label);
      assert.equal(r.recoveryMs, 80, label);
      assert.equal(r.cleanup, "clean", label);
    };

    // #1 barge_in reordered new-gen replay (normal & wraparound) + clean controls
    const applyF1 = (s) => {
      const c = byDir(s.data.mediaCapture, "caller");
      const d = byDir(s.data.mediaCapture, "callee");
      d[3].arrivalMs = c[3].arrivalMs + 4;
      d[3].attribution = {
        callIdHash: scope.callIdHash,
        playbackIdHash: newId,
        playbackGeneration: newGen,
      };
      d[3].payload = sineMuLawPayload(660, 3 * 160, 10000);
      return { c, d };
    };
    for (const [label, wrap] of [
      ["normal", false],
      ["wrap", true],
    ]) {
      const s = setup("barge_in");
      const { c, d } = applyF1(s);
      d[4].payload = c[3].payload.slice();
      if (wrap) {
        d.forEach((p, j) => {
          p.sequenceNumber = (65535 - 3 + j) & 0xffff;
        });
      }
      swapSeqTs(d[3], d[4]);
      assertReject(
        run(s, withCount ? { receivedFrameCount: 1 } : {}),
        `F1_${label}:${withCount}`,
      );

      const ctrl = setup("barge_in");
      const { d: ctrlD } = applyF1(ctrl);
      if (wrap) {
        ctrlD.forEach((p, j) => {
          p.sequenceNumber = (65535 - 3 + j) & 0xffff;
        });
      }
      swapSeqTs(ctrlD[3], ctrlD[4]);
      assert.equal(
        run(ctrl, withCount ? { receivedFrameCount: 1 } : {}).ok,
        true,
        `F1_ctrl_${label}:${withCount}`,
      );
    }

    const prefault = setup("barge_in");
    const { c: pfC, d: pfD } = applyF1(prefault);
    pfD[3].payload = pfC[3].payload.slice();
    assertReject(
      run(prefault, withCount ? { receivedFrameCount: 2 } : {}),
      `F1_prefault:${withCount}`,
    );

    // #2 echo pinned NEW/8 with OLD/7 replay inside (fault.atMs, recovery.atMs]
    const applyF2 = (s, replay) => {
      const c = byDir(s.data.mediaCapture, "caller");
      const d = byDir(s.data.mediaCapture, "callee");
      c[4].payload = sineMuLawPayload(900);
      c[4].speech = {
        speechCandidate: true,
        echoChecked: true,
        likelyEcho: false,
        referencePlaybackIdHash: oldId,
        referencePlaybackGeneration: oldGen,
      };
      d[4].arrivalMs += 5;
      if (replay) {
        d[4].payload = c[4].payload.slice();
      }
      d[5].attribution = {
        callIdHash: scope.callIdHash,
        playbackIdHash: newId,
        playbackGeneration: newGen,
      };
      d[5].payload = sineMuLawPayload(660, 5 * 160, 10000);
      d[5].arrivalMs -= 1;
      c[5].speech.referencePlaybackIdHash = newId;
      c[5].speech.referencePlaybackGeneration = newGen;
      return { c, d };
    };

    const eUnpinned = setup("echo");
    applyF2(eUnpinned, true);
    assertReject(
      run(eUnpinned, withCount ? { receivedFrameCount: 2 } : {}),
      `F2_unpinned:${withCount}`,
    );

    const ePinned = setup("echo");
    applyF2(ePinned, true);
    assertReject(
      run(ePinned, {
        playbackIdHash: newId,
        playbackGeneration: newGen,
        ...(withCount ? { receivedFrameCount: 1 } : {}),
      }),
      `F2_pinned:${withCount}`,
    );

    const eClean = setup("echo");
    applyF2(eClean, false);
    assert.equal(
      run(eClean, {
        playbackIdHash: newId,
        playbackGeneration: newGen,
        ...(withCount ? { receivedFrameCount: 1 } : {}),
      }).ok,
      true,
      `F2_ctrl_pinned_clean:${withCount}`,
    );

    const ePost = setup("echo");
    const { c: postC, d: postD } = applyF2(ePost, false);
    const lastD = postD[5];
    ePost.data.mediaCapture.packets.push({
      ...lastD,
      sequenceNumber: (lastD.sequenceNumber + 1) & 0xffff,
      timestamp: (lastD.timestamp + 160) >>> 0,
      arrivalMs: 101,
      payload: postC[4].payload.slice(),
      attribution: {
        callIdHash: scope.callIdHash,
        playbackIdHash: newId,
        playbackGeneration: newGen,
      },
    });
    assert.equal(
      run(ePost, {
        playbackIdHash: newId,
        playbackGeneration: newGen,
        ...(withCount ? { receivedFrameCount: 1 } : {}),
      }).ok,
      true,
      `F2_ctrl_post_window:${withCount}`,
    );
  }
});

test("PR #4193 round-7 #1: assessRecovery rejects callee replay of sub-VAD audible caller frames and preserves controls", () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const oldId = scope.playbackIdHash;
  const oldGen = scope.playbackGeneration;
  const newId = "9".repeat(64);
  const newGen = oldGen + 1;
  const channelIdHash = "4".repeat(64);
  const times = [0, 20, 40, 60, 80, 100];

  const setup = (kind) => {
    const oldFrames = times.map((_, idx) =>
      sineMuLawPayload(440, idx * 160, 10000),
    );
    const newFrames = times.map((_, idx) =>
      sineMuLawPayload(660, idx * 160, 10000),
    );
    const callerWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
    const mk = (direction, ssrc, idx, ms, payload, extra = {}) => ({
      direction,
      source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      ssrc,
      payloadType: 0,
      sequenceNumber: (direction === "caller" ? 2000 : 1000) + idx,
      timestamp: (direction === "caller" ? 800000 : 500000) + idx * 160,
      arrivalMs: ms,
      payload,
      ...extra,
    });
    const callee = times.map((ms, idx) =>
      mk(
        "callee",
        2222,
        idx,
        ms,
        kind === "barge_in" && ms > 60 ? newFrames[idx] : oldFrames[idx],
        {
          attribution: {
            callIdHash: scope.callIdHash,
            playbackIdHash: kind === "barge_in" && ms > 60 ? newId : oldId,
            playbackGeneration:
              kind === "barge_in" && ms > 60 ? newGen : oldGen,
          },
        },
      ),
    );
    const caller = times.map((ms, idx) => {
      if (ms === 60) {
        return mk(
          "caller",
          1111,
          idx,
          ms,
          kind === "echo" ? oldFrames[1].slice() : callerWave(idx),
          {
            speech: {
              speechCandidate: true,
              echoChecked: true,
              likelyEcho: kind === "echo",
            },
          },
        );
      }
      if (kind === "echo" && ms === 100) {
        return mk("caller", 1111, idx, ms, callerWave(idx), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
          },
        });
      }
      return mk("caller", 1111, idx, ms, silence(), {
        speech: {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        },
      });
    });
    const { data } = activeCall(
      kind,
      "assistant_audio_started",
      kind === "barge_in"
        ? { type: "barge_in", assistantPlaying: true, outputCleared: true }
        : { type: "echo_observed" },
      {
        type: "audio_resumed",
        receivedFrameCount: 2,
        echoAssessment: "checked_non_echo",
        ...(kind === "barge_in"
          ? { playbackIdHash: newId, playbackGeneration: newGen }
          : {}),
      },
      { channelIdHash },
    );
    data.mediaCapture = {
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      packets: sortPkts([...caller, ...callee]),
    };
    data.fault.atMs = 65;
    data.recovery.atMs = 100;
    data.cleanup.atMs = 110;
    const [trigger] = scheduleFaults(
      {
        ...plan,
        faults: [kind],
        channelIdHash,
        recoveryTimeoutMs: 120,
        cleanupTimeoutMs: 20,
      },
      [
        {
          ...accepted,
          type: "assistant_audio_started",
          channelIdHash,
        },
      ],
      20,
    );
    return { trigger, data };
  };

  const run = (s, withCount) => {
    if (!withCount) {
      delete s.data.recovery.receivedFrameCount;
    }
    sortPkts(s.data.mediaCapture.packets);
    return assessRecovery(s.trigger, s.data, 120, readback, {
      dispatchedAtMs: 45,
    });
  };
  const assertReject = (r, label) => {
    assert.equal(r.ok, false, label);
    assert.equal(r.lastSuccessfulStage, "fault", label);
    assert.equal(r.firstFailedStage, "recovery", label);
    assert.equal(r.reason, "missing_recovery_proof", label);
    assert.equal(r.recoveryMs, 80, label);
    assert.equal(r.cleanup, "clean", label);
  };

  for (const kind of ["barge_in", "echo"]) {
    for (const withCount of [true, false]) {
      for (const amplitude of [500, 600]) {
        for (const variant of ["independent", "silence", "copy", "gain"]) {
          const s = setup(kind);
          const c = byDir(s.data.mediaCapture, "caller");
          const d = byDir(s.data.mediaCapture, "callee");
          const b = c[4];
          b.arrivalMs -= 1;
          b.payload = sineMuLawPayload(900, 0, amplitude);
          b.speech = {
            speechCandidate: amplitude === 600,
            echoChecked: amplitude === 600,
            likelyEcho: false,
          };
          for (let j = 4; j <= 5; j += 1) {
            d[j].payload = silence();
          }
          d[5].payload =
            variant === "copy"
              ? b.payload.slice()
              : variant === "gain"
                ? sineMuLawPayload(900, 0, 10000)
                : variant === "independent"
                  ? sineMuLawPayload(660, 0, 10000)
                  : silence();
          const r = run(s, withCount);
          const tag = `${kind}:${withCount}:${amplitude}:${variant}`;
          if (variant === "independent") {
            assert.equal(r.ok, true, tag);
          } else {
            assertReject(r, tag);
          }
        }
      }

      // Control: true silent caller frame at 79ms with independent recovery
      {
        const s = setup(kind);
        const c = byDir(s.data.mediaCapture, "caller");
        const d = byDir(s.data.mediaCapture, "callee");
        const b = c[4];
        b.arrivalMs -= 1;
        b.payload = silence();
        b.speech = {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        };
        for (let j = 4; j <= 5; j += 1) {
          d[j].payload = silence();
        }
        d[5].payload = sineMuLawPayload(660, 0, 10000);
        assert.equal(
          run(s, withCount).ok,
          true,
          `${kind}:ctrl_true_silence:${withCount}`,
        );
      }

      // Control: attenuated callee-originated caller frame below VAD threshold
      {
        const s = setup(kind);
        const c = byDir(s.data.mediaCapture, "caller");
        const d = byDir(s.data.mediaCapture, "callee");
        const b = c[4];
        b.arrivalMs -= 1;
        b.payload = sineMuLawPayload(440, 4 * 160, 500);
        b.speech = {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        };
        for (let j = 4; j <= 5; j += 1) {
          d[j].payload = silence();
        }
        d[5].payload = sineMuLawPayload(440, 5 * 160, 10000);
        assert.equal(
          run(s, withCount).ok,
          true,
          `${kind}:ctrl_callee_originated_sub_vad:${withCount}`,
        );
      }
    }
  }
});

test("PR #4193 round-8 #1 & #2: scheduleFaults and assessRecovery block same-ms self-bootstrapping and inconclusive recovery verdicts", () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const oldId = scope.playbackIdHash;
  const oldGen = scope.playbackGeneration;
  const newId = "9".repeat(64);
  const newGen = oldGen + 1;
  const channelIdHash = "4".repeat(64);
  const times = [0, 20, 40, 60, 80, 100];

  const setup = (kind) => {
    const oldFrames = times.map((_, idx) =>
      sineMuLawPayload(440, idx * 160, 10000),
    );
    const newFrames = times.map((_, idx) =>
      sineMuLawPayload(660, idx * 160, 10000),
    );
    const callerWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
    const mk = (direction, ssrc, idx, ms, payload, extra = {}) => ({
      direction,
      source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      ssrc,
      payloadType: 0,
      sequenceNumber: (direction === "caller" ? 2000 : 1000) + idx,
      timestamp: (direction === "caller" ? 800000 : 500000) + idx * 160,
      arrivalMs: ms,
      payload,
      ...extra,
    });
    const callee = times.map((ms, idx) =>
      mk(
        "callee",
        2222,
        idx,
        ms,
        kind === "barge_in" && ms > 60 ? newFrames[idx] : oldFrames[idx],
        {
          attribution: {
            callIdHash: scope.callIdHash,
            playbackIdHash: kind === "barge_in" && ms > 60 ? newId : oldId,
            playbackGeneration:
              kind === "barge_in" && ms > 60 ? newGen : oldGen,
          },
        },
      ),
    );
    const caller = times.map((ms, idx) => {
      if (ms === 60) {
        return mk(
          "caller",
          1111,
          idx,
          ms,
          kind === "echo" ? oldFrames[1].slice() : callerWave(idx),
          {
            speech: {
              speechCandidate: true,
              echoChecked: true,
              likelyEcho: kind === "echo",
            },
          },
        );
      }
      if (kind === "echo" && ms === 100) {
        return mk("caller", 1111, idx, ms, callerWave(idx), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
          },
        });
      }
      return mk("caller", 1111, idx, ms, silence(), {
        speech: {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        },
      });
    });
    const { data } = activeCall(
      kind,
      "assistant_audio_started",
      kind === "barge_in"
        ? { type: "barge_in", assistantPlaying: true, outputCleared: true }
        : { type: "echo_observed" },
      {
        type: "audio_resumed",
        receivedFrameCount: 2,
        echoAssessment: "checked_non_echo",
        ...(kind === "barge_in"
          ? { playbackIdHash: newId, playbackGeneration: newGen }
          : {}),
      },
      { channelIdHash },
    );
    data.mediaCapture = {
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      packets: sortPkts([...caller, ...callee]),
    };
    data.fault.atMs = 65;
    data.recovery.atMs = 100;
    data.cleanup.atMs = 110;
    const [trigger] = scheduleFaults(
      {
        ...plan,
        faults: [kind],
        channelIdHash,
        recoveryTimeoutMs: 120,
        cleanupTimeoutMs: 20,
      },
      [
        {
          ...accepted,
          type: "assistant_audio_started",
          channelIdHash,
        },
      ],
      20,
    );
    return { trigger, data };
  };

  const run = (s, withCount) => {
    if (!withCount) {
      delete s.data.recovery.receivedFrameCount;
    }
    return assessRecovery(s.trigger, s.data, 120, readback, {
      dispatchedAtMs: 45,
    });
  };
  const assertReject = (r, label) => {
    assert.equal(r.ok, false, label);
    assert.equal(r.lastSuccessfulStage, "fault", label);
    assert.equal(r.firstFailedStage, "recovery", label);
    assert.equal(r.reason, "missing_recovery_proof", label);
    assert.equal(r.recoveryMs, 80, label);
    assert.equal(r.cleanup, "clean", label);
  };

  for (const kind of ["barge_in", "echo"]) {
    for (const withCount of [true, false]) {
      for (const [offset, hz, amp, swap] of [
        [0, 900, 500, true],
        [0, 900, 10000, true],
        [0, 900, 500, false],
        [-1, 900, 50, false],
        [-1, 938, 10000, false],
        [0, 660, 10000, true],
        [-1, 660, 10000, false],
      ]) {
        const s = setup(kind);
        const c = byDir(s.data.mediaCapture, "caller");
        const d = byDir(s.data.mediaCapture, "callee");
        const b = c[4];
        const a = d[4];
        b.arrivalMs += offset;
        b.payload = sineMuLawPayload(900, 0, 500);
        b.speech = {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        };
        for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
        a.payload = sineMuLawPayload(hz, 0, amp);
        sortPkts(s.data.mediaCapture.packets);
        if (swap) {
          const ix = s.data.mediaCapture.packets.indexOf(a);
          s.data.mediaCapture.packets.splice(ix, 2, b, a);
        }
        const r = run(s, withCount);
        const tag = `${kind}:${withCount}:${offset}:${hz}:${amp}:${swap}`;
        if (hz === 660) assert.equal(r.ok, true, tag);
        else assertReject(r, tag);
      }

      // Controls: earlier 440Hz callee source, true silence, independent alongside undefined
      {
        const s = setup(kind);
        const c = byDir(s.data.mediaCapture, "caller");
        const d = byDir(s.data.mediaCapture, "callee");
        c[4].payload = sineMuLawPayload(440, 4 * 160, 500);
        c[4].speech = {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        };
        for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
        d[4].payload = sineMuLawPayload(440, 4 * 160, 10000);
        sortPkts(s.data.mediaCapture.packets);
        assert.equal(
          run(s, withCount).ok,
          true,
          `ctrl_earlier:${kind}:${withCount}`,
        );
      }
      {
        const s = setup(kind);
        const c = byDir(s.data.mediaCapture, "caller");
        const d = byDir(s.data.mediaCapture, "callee");
        c[4].payload = silence();
        c[4].speech = {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        };
        for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
        d[4].payload = sineMuLawPayload(660, 0, 10000);
        sortPkts(s.data.mediaCapture.packets);
        assert.equal(
          run(s, withCount).ok,
          true,
          `ctrl_silence:${kind}:${withCount}`,
        );
      }
      for (const [hz, amp] of [
        [900, 50],
        [938, 10000],
      ]) {
        const s = setup(kind);
        const c = byDir(s.data.mediaCapture, "caller");
        const d = byDir(s.data.mediaCapture, "callee");
        c[4].arrivalMs -= 1;
        c[4].payload = sineMuLawPayload(900, 0, 500);
        c[4].speech = {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        };
        for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
        d[4].payload = sineMuLawPayload(hz, 0, amp);
        d[5].payload = sineMuLawPayload(660, 0, 10000);
        sortPkts(s.data.mediaCapture.packets);
        assert.equal(
          run(s, withCount).ok,
          true,
          `ctrl_with_independent:${kind}:${withCount}:${hz}:${amp}`,
        );
      }
    }
  }

  for (const [kind, hz, amp] of [
    ["echo", 900, 50],
    ["barge_in", 938, 10000],
  ]) {
    const s = setup(kind);
    const c = byDir(s.data.mediaCapture, "caller");
    const d = byDir(s.data.mediaCapture, "callee");
    c[4].payload = silence();
    c[4].speech = {
      speechCandidate: false,
      echoChecked: false,
      likelyEcho: false,
    };
    for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
    d[4].payload = sineMuLawPayload(hz, 0, amp);
    sortPkts(s.data.mediaCapture.packets);
    assert.equal(
      run(s, true).ok,
      true,
      `ctrl_no_suspicious:${kind}:${hz}:${amp}`,
    );
  }
});

test("PR #4193 round-9 #1: scheduleFaults and assessRecovery require strictly prior callee provenance for positive likelyEcho", () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const swapSeqTs = (a, b) => {
    [a.sequenceNumber, b.sequenceNumber] = [b.sequenceNumber, a.sequenceNumber];
    [a.timestamp, b.timestamp] = [b.timestamp, a.timestamp];
  };
  const oldId = scope.playbackIdHash;
  const oldGen = scope.playbackGeneration;
  const channelIdHash = "4".repeat(64);
  const times = [0, 20, 40, 60, 80, 100];

  const setup = () => {
    const oldFrames = times.map((_, idx) =>
      sineMuLawPayload(440, idx * 160, 10000),
    );
    const callerWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
    const mk = (direction, ssrc, idx, ms, payload, extra = {}) => ({
      direction,
      source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      ssrc,
      payloadType: 0,
      sequenceNumber: (direction === "caller" ? 2000 : 1000) + idx,
      timestamp: (direction === "caller" ? 800000 : 500000) + idx * 160,
      arrivalMs: ms,
      payload,
      ...extra,
    });
    const callee = times.map((ms, idx) =>
      mk("callee", 2222, idx, ms, oldFrames[idx], {
        attribution: {
          callIdHash: scope.callIdHash,
          playbackIdHash: oldId,
          playbackGeneration: oldGen,
        },
      }),
    );
    const caller = times.map((ms, idx) => {
      if (ms === 60) {
        return mk("caller", 1111, idx, ms, oldFrames[1].slice(), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
          },
        });
      }
      if (ms === 100) {
        return mk("caller", 1111, idx, ms, callerWave(idx), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
          },
        });
      }
      return mk("caller", 1111, idx, ms, silence(), {
        speech: {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        },
      });
    });
    const { data } = activeCall(
      "echo",
      "assistant_audio_started",
      { type: "echo_observed" },
      {
        type: "audio_resumed",
        receivedFrameCount: 2,
        echoAssessment: "checked_non_echo",
      },
      { channelIdHash },
    );
    data.mediaCapture = {
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      packets: sortPkts([...caller, ...callee]),
    };
    data.fault.atMs = 65;
    data.recovery.atMs = 100;
    data.cleanup.atMs = 110;
    const [trigger] = scheduleFaults(
      {
        ...plan,
        faults: ["echo"],
        channelIdHash,
        recoveryTimeoutMs: 120,
        cleanupTimeoutMs: 20,
      },
      [
        {
          ...accepted,
          type: "assistant_audio_started",
          channelIdHash,
        },
      ],
      20,
    );
    return { trigger, data };
  };

  for (const withCount of [true, false]) {
    for (const source of ["silent", "other", "match"]) {
      for (const offset of [-1, 0, 1, 2]) {
        for (const flip of offset === 0 ? [false, true] : [false]) {
          const s = setup();
          const c = byDir(s.data.mediaCapture, "caller");
          const d = byDir(s.data.mediaCapture, "callee");
          const b = c[3];
          const a = d[3];
          a.arrivalMs += offset;
          a.payload = sineMuLawPayload(900);
          b.payload = a.payload.slice();
          if (source === "silent") {
            for (const p of d.slice(0, 3)) p.payload = silence();
          }
          if (source === "match") {
            d[1].payload = b.payload.slice();
          }
          if (offset === 2) swapSeqTs(a, d[2]);
          sortPkts(s.data.mediaCapture.packets);
          if (flip) {
            const ix = s.data.mediaCapture.packets.indexOf(a);
            assert.equal(s.data.mediaCapture.packets[ix + 1], b);
            s.data.mediaCapture.packets.splice(ix, 2, b, a);
          }
          if (!withCount) {
            delete s.data.recovery.receivedFrameCount;
          }
          const r = assessRecovery(s.trigger, s.data, 120, readback, {
            dispatchedAtMs: 45,
          });
          assert.deepEqual(
            assessRecovery(s.trigger, s.data, 120, readback, {
              dispatchedAtMs: 45,
            }),
            r,
          );
          const pass = source === "match" || offset < 0;
          const tag = `r9_policy:${withCount}:${source}:${offset}:${flip}`;
          if (pass) {
            assert.equal(r.ok, true, tag);
          } else {
            assert.equal(r.ok, false, tag);
            assert.equal(r.firstFailedStage, "fault", tag);
            assert.equal(r.reason, "invalid_fault", tag);
            assert.equal(r.recoveryMs, null, tag);
            assert.equal(r.cleanup, "clean", tag);
          }
        }
      }
    }
  }
});

test("PR #4193 round-10 #1: assessRecovery rejects recovery checked_non_echo backed only by same-ms or late-reordered callee frames", () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const swapSeqTs = (a, b) => {
    [a.sequenceNumber, b.sequenceNumber] = [b.sequenceNumber, a.sequenceNumber];
    [a.timestamp, b.timestamp] = [b.timestamp, a.timestamp];
  };
  const oldId = scope.playbackIdHash;
  const oldGen = scope.playbackGeneration;
  const newId = "9".repeat(64);
  const newGen = oldGen + 1;
  const channelIdHash = "4".repeat(64);
  const times = [0, 20, 40, 60, 80, 100];

  const setup = (kind) => {
    const oldFrames = times.map((_, idx) =>
      sineMuLawPayload(440, idx * 160, 10000),
    );
    const newFrames = times.map((_, idx) =>
      sineMuLawPayload(660, idx * 160, 10000),
    );
    const callerWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
    const mk = (direction, ssrc, idx, ms, payload, extra = {}) => ({
      direction,
      source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      ssrc,
      payloadType: 0,
      sequenceNumber: (direction === "caller" ? 2000 : 1000) + idx,
      timestamp: (direction === "caller" ? 800000 : 500000) + idx * 160,
      arrivalMs: ms,
      payload,
      ...extra,
    });
    const callee = times.map((ms, idx) =>
      mk(
        "callee",
        2222,
        idx,
        ms,
        kind === "barge_in" && ms > 60 ? newFrames[idx] : oldFrames[idx],
        {
          attribution: {
            callIdHash: scope.callIdHash,
            playbackIdHash: kind === "barge_in" && ms > 60 ? newId : oldId,
            playbackGeneration:
              kind === "barge_in" && ms > 60 ? newGen : oldGen,
          },
        },
      ),
    );
    const caller = times.map((ms, idx) => {
      if (kind === "barge_in" && ms === 60) {
        return mk("caller", 1111, idx, ms, callerWave(idx), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
          },
        });
      }
      if (kind === "echo" && ms === 60) {
        return mk("caller", 1111, idx, ms, oldFrames[1].slice(), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
            referencePlaybackIdHash: oldId,
            referencePlaybackGeneration: oldGen,
          },
        });
      }
      if (kind === "echo" && ms === 100) {
        return mk("caller", 1111, idx, ms, callerWave(idx), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
            referencePlaybackIdHash: oldId,
            referencePlaybackGeneration: oldGen,
          },
        });
      }
      return mk("caller", 1111, idx, ms, silence(), {
        speech: {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        },
      });
    });
    const { data } = activeCall(
      kind,
      "assistant_audio_started",
      kind === "barge_in"
        ? { type: "barge_in", assistantPlaying: true, outputCleared: true }
        : { type: "echo_observed" },
      {
        type: "audio_resumed",
        receivedFrameCount: 2,
        echoAssessment: "checked_non_echo",
        ...(kind === "barge_in"
          ? { playbackIdHash: newId, playbackGeneration: newGen }
          : {}),
      },
      { channelIdHash },
    );
    data.mediaCapture = {
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      packets: sortPkts([...caller, ...callee]),
    };
    if (kind === "echo") {
      delete data.recovery.playbackIdHash;
      delete data.recovery.playbackGeneration;
    }
    data.fault.atMs = 65;
    data.recovery.atMs = 100;
    data.cleanup.atMs = 110;
    const [trigger] = scheduleFaults(
      {
        ...plan,
        faults: [kind],
        channelIdHash,
        recoveryTimeoutMs: 120,
        cleanupTimeoutMs: 20,
      },
      [
        {
          ...accepted,
          type: "assistant_audio_started",
          channelIdHash,
        },
      ],
      20,
    );
    return { trigger, data };
  };

  for (const kind of ["echo", "barge_in"]) {
    for (const withCount of [true, false]) {
      for (const source of ["silent", "dc", "valid"]) {
        for (const mode of ["early", "tie", "late", "reorder"]) {
          const s = setup(kind);
          const c = byDir(s.data.mediaCapture, "caller");
          const d = byDir(s.data.mediaCapture, "callee");
          const a = d[5];
          const b = c[5];
          for (const p of d.slice(4)) {
            p.attribution = {
              callIdHash: scope.callIdHash,
              playbackIdHash: newId,
              playbackGeneration: newGen,
            };
            p.payload =
              p === a || source === "valid"
                ? sineMuLawPayload(660)
                : source === "dc"
                  ? new Uint8Array(160).fill(0x41)
                  : silence();
          }
          b.payload = sineMuLawPayload(900);
          b.speech = {
            speechCandidate: true,
            likelyEcho: false,
            echoChecked: true,
            referencePlaybackIdHash: newId,
            referencePlaybackGeneration: newGen,
          };
          if (mode === "early") a.arrivalMs = 99;
          if (mode === "late" || mode === "reorder") b.arrivalMs = 99;
          if (mode === "reorder") swapSeqTs(a, d[4]);
          sortPkts(s.data.mediaCapture.packets);
          if (mode === "tie") {
            const ix = s.data.mediaCapture.packets.indexOf(a);
            assert.equal(s.data.mediaCapture.packets[ix + 1], b);
            s.data.mediaCapture.packets.splice(ix, 2, b, a);
          }
          if (!withCount) {
            delete s.data.recovery.receivedFrameCount;
          }
          const r = assessRecovery(s.trigger, s.data, 120, readback, {
            dispatchedAtMs: 45,
          });
          assert.deepEqual(
            assessRecovery(s.trigger, s.data, 120, readback, {
              dispatchedAtMs: 45,
            }),
            r,
          );
          const pass = source === "valid" || mode === "early";
          const tag = `r10_policy:${kind}:${withCount}:${source}:${mode}`;
          if (pass) {
            assert.equal(r.ok, true, tag);
          } else {
            assert.equal(r.ok, false, tag);
            assert.equal(r.firstFailedStage, "recovery", tag);
            assert.equal(r.reason, "missing_recovery_proof", tag);
            assert.equal(r.recoveryMs, 80, tag);
            assert.equal(r.cleanup, "clean", tag);
          }
        }
      }
    }
  }
});

test("PR #4193 round-11 #1: assessRecovery rejects callee replay after same-ms non-target old playback in both orders", () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const oldId = scope.playbackIdHash;
  const oldGen = scope.playbackGeneration;
  const newId = "9".repeat(64);
  const newGen = oldGen + 1;
  const channelIdHash = "4".repeat(64);
  const times = [0, 20, 40, 60, 80, 100];

  const setup = (kind) => {
    const oldFrames = times.map((_, idx) =>
      sineMuLawPayload(440, idx * 160, 10000),
    );
    const newFrames = times.map((_, idx) =>
      sineMuLawPayload(660, idx * 160, 10000),
    );
    const callerWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
    const mk = (direction, ssrc, idx, ms, payload, extra = {}) => ({
      direction,
      source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      ssrc,
      payloadType: 0,
      sequenceNumber: (direction === "caller" ? 2000 : 1000) + idx,
      timestamp: (direction === "caller" ? 800000 : 500000) + idx * 160,
      arrivalMs: ms,
      payload,
      ...extra,
    });
    const callee = times.map((ms, idx) =>
      mk(
        "callee",
        2222,
        idx,
        ms,
        kind === "barge_in" && ms > 60 ? newFrames[idx] : oldFrames[idx],
        {
          attribution: {
            callIdHash: scope.callIdHash,
            playbackIdHash: kind === "barge_in" && ms > 60 ? newId : oldId,
            playbackGeneration:
              kind === "barge_in" && ms > 60 ? newGen : oldGen,
          },
        },
      ),
    );
    const caller = times.map((ms, idx) => {
      if (kind === "barge_in" && ms === 60) {
        return mk("caller", 1111, idx, ms, callerWave(idx), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
          },
        });
      }
      if (kind === "echo" && ms === 60) {
        return mk("caller", 1111, idx, ms, oldFrames[1].slice(), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
            referencePlaybackIdHash: oldId,
            referencePlaybackGeneration: oldGen,
          },
        });
      }
      if (kind === "echo" && ms === 100) {
        return mk("caller", 1111, idx, ms, callerWave(idx), {
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: false,
            referencePlaybackIdHash: oldId,
            referencePlaybackGeneration: oldGen,
          },
        });
      }
      return mk("caller", 1111, idx, ms, silence(), {
        speech: {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        },
      });
    });
    const { data } = activeCall(
      kind,
      "assistant_audio_started",
      kind === "barge_in"
        ? { type: "barge_in", assistantPlaying: true, outputCleared: true }
        : { type: "echo_observed" },
      {
        type: "audio_resumed",
        receivedFrameCount: 2,
        echoAssessment: "checked_non_echo",
        ...(kind === "barge_in"
          ? { playbackIdHash: newId, playbackGeneration: newGen }
          : {}),
      },
      { channelIdHash },
    );
    data.mediaCapture = {
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      packets: sortPkts([...caller, ...callee]),
    };
    if (kind === "echo") {
      delete data.recovery.playbackIdHash;
      delete data.recovery.playbackGeneration;
    }
    data.fault.atMs = 65;
    data.recovery.atMs = 100;
    data.cleanup.atMs = 110;
    const [trigger] = scheduleFaults(
      {
        ...plan,
        faults: [kind],
        channelIdHash,
        recoveryTimeoutMs: 120,
        cleanupTimeoutMs: 20,
      },
      [
        {
          ...accepted,
          type: "assistant_audio_started",
          channelIdHash,
        },
      ],
      20,
    );
    return { trigger, data };
  };

  for (const kind of ["echo", "barge_in"]) {
    for (const withCount of [true, false]) {
      for (const amp of [500, 10000]) {
        for (const dt of [-1, 0, 1]) {
          const orders =
            dt === 0 ? ["caller_first", "callee_first"] : ["default"];
          for (const order of orders) {
            for (const replay of [true, false]) {
              const s = setup(kind);
              const c = byDir(s.data.mediaCapture, "caller");
              const d = byDir(s.data.mediaCapture, "callee");
              const b = c[2];
              const a = d[2];
              b.arrivalMs = 50;
              b.payload = sineMuLawPayload(900, 0, 500);
              b.speech = {
                speechCandidate: false,
                echoChecked: false,
                likelyEcho: false,
              };
              a.arrivalMs = 50 + dt;
              a.payload = sineMuLawPayload(900, 0, amp);
              for (const p of d.slice(4)) {
                p.payload = replay ? b.payload.slice() : sineMuLawPayload(660);
              }
              sortPkts(s.data.mediaCapture.packets);
              if (dt === 0) {
                const j = s.data.mediaCapture.packets.indexOf(a);
                assert.equal(s.data.mediaCapture.packets[j + 1], b);
                if (order === "caller_first") {
                  s.data.mediaCapture.packets.splice(j, 2, b, a);
                }
              }
              if (!withCount) {
                delete s.data.recovery.receivedFrameCount;
              }
              const r = assessRecovery(s.trigger, s.data, 120, readback, {
                dispatchedAtMs: 45,
              });
              assert.deepEqual(
                assessRecovery(s.trigger, s.data, 120, readback, {
                  dispatchedAtMs: 45,
                }),
                r,
              );
              const pass = dt < 0 || !replay;
              const tag = `r11_policy:${kind}:${withCount}:${amp}:${dt}:${order}:${replay}`;
              if (pass) {
                assert.equal(r.ok, true, tag);
              } else {
                assert.equal(r.ok, false, tag);
                assert.equal(r.firstFailedStage, "recovery", tag);
                assert.equal(r.reason, "missing_recovery_proof", tag);
                assert.equal(r.recoveryMs, 80, tag);
                assert.equal(r.cleanup, "clean", tag);
              }
            }
          }
        }
      }
    }
  }
});
