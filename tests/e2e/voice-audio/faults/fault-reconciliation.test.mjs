import assert from "node:assert/strict";
import test from "node:test";
import {
  createFaultExecutionLedger,
  executeFault,
} from "./fault-execution.mjs";
import { scheduleFaults } from "./fault-policy.mjs";

// One isolated store survives replacement of every ledger. Clone at the
// adapter boundary so neither object identity nor promises survive a restart.
function isolatedStore() {
  const rows = new Map();
  return {
    rows,
    claim(row) {
      if (rows.has(row.key)) return false;
      rows.set(row.key, structuredClone(row));
      return true;
    },
    finish(key, completion) {
      const row = rows.get(key);
      if (!row || row.claimId !== completion.claimId || row.completion)
        return false;
      row.completion = structuredClone(completion);
      return true;
    },
    read(key) {
      return structuredClone(rows.get(key) ?? null);
    },
  };
}

function schedule(overrides = {}) {
  const scope = {
    callIdHash: "a".repeat(64),
    sessionIdHash: "b".repeat(64),
    generation: 3,
    operationRef: "operation",
  };
  return scheduleFaults(
    {
      ...scope,
      seed: "restart",
      startedAtMs: 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 50,
      cleanupTimeoutMs: 10,
      faults: ["rtp_loss"],
      handoff: null,
      ...overrides,
    },
    [{ ...scope, type: "rtp_frame", eventId: "frame", atMs: 20 }],
    20,
  )[0];
}

test("restart with two fresh ledgers and one store dispatches the same run and trigger once", async () => {
  const store = isolatedStore();
  const injections = [];
  const send = () =>
    executeFault(
      createFaultExecutionLedger(store),
      "run",
      schedule(),
      { rtp_loss: (trigger) => injections.push(trigger.triggerId) },
      () => 20,
    );
  const first = await send().promise;
  const replay = await send().promise;
  assert.notEqual(first, replay);
  assert.equal(first.key, replay.key);
  assert.deepEqual(injections, ["frame"]);
  assert.equal(store.rows.size, 1);
});
