import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assessRecovery, scheduleFaults } from "./fault-policy.mjs";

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

// R09 accepted event and booking snapshots from fault-policy.test.mjs.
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
const handoff = { handoffId: "attempt", lease: 5, mediaAckVersion: 2 };
const plan = {
  ...scope,
  seed: "r09",
  startedAtMs: 10,
  triggerTimeoutMs: 20,
  recoveryTimeoutMs: 50,
  cleanupTimeoutMs: 10,
  faults: ["hangup"],
  handoff,
};
const tool = { ...scope, toolName: "respond_to_confirmation" };
const accepted = {
  ...scope,
  eventId: "accepted",
  type: "operation_accepted",
  atMs: 20,
  toolEvents: [
    { ...scope, type: "argument_delta", sequence: 1 },
    { ...tool, type: "arguments_complete", sequence: 2 },
    { ...tool, type: "tool_dispatched" },
    { ...tool, type: "tool_execution", statusCode: 201, outcome: "ok" },
    { ...tool, type: "tool_result_sent", sequence: 3 },
  ],
};

function observations(mediaAcknowledgedMs) {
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
    confirmation: { ...scope, decision: "confirm", atMs: 13, expiresMs: 19 },
    before: { ...scope, atMs: 20, booking },
    fault: { ...scope, atMs: 21, triggerId: "accepted", type: "sip_bye" },
    closed: { ...scope, atMs: 23, booking: closed },
    replay: { ...scope, atMs: 25, outcome: "voice_session_not_owner" },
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
      handoff: {
        ...handoff,
        publicStatus: "connected",
        queueStatus: "connected",
        owner: "human",
        reboundLease: 4,
        sessionVersion: 7,
        mediaAckAt: new Date(
          Date.UTC(2026, 11, 12, 0, 0, 0, mediaAcknowledgedMs),
        ).toISOString(),
        answeredMs: 8,
        mediaAcknowledgedMs,
        callerToAgentPackets: 8,
        agentToCallerPackets: 6,
      },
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

const success = {
  ok: true,
  lastSuccessfulStage: "cleanup",
  firstFailedStage: null,
  failureCategory: null,
  reason: null,
  recoveryMs: 49,
  cleanup: "clean",
};
const rejected = {
  ok: false,
  lastSuccessfulStage: "receipt",
  firstFailedStage: "handoff",
  failureCategory: "HANDOFF",
  reason: "unverified_connection",
  recoveryMs: 49,
  cleanup: "clean",
};

for (const [ackMs, expected] of [
  [20, success],
  [21, rejected],
  [22, rejected],
]) {
  test(`assessRecovery: ACK at ${ackMs}ms with sip_bye at 21ms`, () => {
    const [trigger] = scheduleFaults(plan, [accepted], 20);
    assert.deepEqual(
      assessRecovery(trigger, observations(ackMs), 72, readback),
      expected,
    );
  });
}
