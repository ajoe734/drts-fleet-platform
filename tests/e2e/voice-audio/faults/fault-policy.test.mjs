import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assessRecovery,
  FAULT_KINDS,
  scheduleFaults,
} from "./fault-policy.mjs";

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
const scope = { callIdHash, sessionIdHash: "b".repeat(64), generation: 3 };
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
};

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
    { ...accepted, operationRef: "another", eventId: "other" },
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
