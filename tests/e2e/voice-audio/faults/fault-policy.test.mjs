import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assessRecovery, scheduleFaults } from "./fault-policy.mjs";

// Load the real synchronous replay assertion, including its recording rules.
// Same contracts source alias as vitest.config.ts. No DB client or run fixture.
const root = new URL("../../../../", import.meta.url);
const apiRequire = createRequire(new URL("apps/api/package.json", root));
apiRequire("ts-node").register({
  project: fileURLToPath(new URL("apps/api/tsconfig.json", root)),
  transpileOnly: true,
});
const alias = registerHooks({
  resolve(id, context, next) {
    return next(
      id === "@drts/contracts"
        ? fileURLToPath(new URL("packages/contracts/src/index.ts", root))
        : id,
      context,
    );
  },
});
const readback = createRequire(import.meta.url)("../api-db/readback.ts");
alias.deregister();

const callIdHash = "a".repeat(64);
const scope = { callIdHash, generation: 3 };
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
      atMs: 13,
      expiresMs: 19,
    },
    before: { ...scope, atMs: 19, booking },
    fault: { ...scope, atMs: 21, triggerId: "accepted", type: "sip_bye" },
    closed: { ...scope, atMs: 23, booking: closed },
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
