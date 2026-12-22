import assert from "node:assert/strict";
import test from "node:test";
import {
  assessExecutedRecovery,
  awaitFaultSettlement,
  cancelFault,
  createFaultExecutionLedger,
  executeFault,
  FaultExecutionUnknown,
  sweepFaultLedger,
} from "./fault-execution.mjs";
import { assessRtpFaultMedia } from "./fault-media-evidence.mjs";
import { assessRecovery, scheduleFaults } from "./fault-policy.mjs";
import { createOfflineFaultStore } from "./fault-reconciliation.mjs";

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
    [
      {
        ...scope,
        type: "rtp_frame",
        eventId: "frame",
        direction: overrides.direction ?? "caller",
        channelIdHash: overrides.channelIdHash ?? "4".repeat(64),
        atMs: overrides.eventAtMs ?? 20,
        ...(overrides.sequenceNumber !== undefined
          ? { sequenceNumber: overrides.sequenceNumber }
          : {}),
      },
    ],
    overrides.eventAtMs ?? 20,
  )[0];
}

test("restart with two fresh ledgers and one store dispatches the same run and trigger once", async () => {
  const store = createOfflineFaultStore();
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

function harness(store) {
  const calls = [];
  let atMs = 20;
  store ??= createOfflineFaultStore(() => atMs);
  const restart = () => createFaultExecutionLedger(store);
  const send = ({
    ledger = restart(),
    trigger = schedule(),
    run = "run",
    inject,
    reconciliationTimeoutMs,
  } = {}) => {
    const boundary = (snapshot, claim) => {
      calls.push(claim);
      return inject ? inject(snapshot, claim) : "ack";
    };
    return executeFault(
      ledger,
      run,
      trigger,
      {
        rtp_loss: boundary,
        rtp_jitter: boundary,
        rtp_reorder: boundary,
      },
      () => atMs,
      { reconciliationTimeoutMs },
    );
  };
  return { store, calls, send, restart, advance: (now) => (atMs = now) };
}

test("no ledger or old Map-only path can skip the store", () => {
  for (const store of [
    undefined,
    {},
    new Map(),
    { ...createOfflineFaultStore(), claim: null },
  ])
    assert.throws(
      () => createFaultExecutionLedger(store),
      /invalid_fault_store/,
    );
  const h = harness();
  assert.throws(
    () => h.send({ ledger: { byKey: new Map() } }),
    /invalid_ledger/,
  );
  assert.equal(h.calls.length, 0);
});

test("all contenders read absent before one atomic insert wins, including an in-flight restart", async () => {
  const store = createOfflineFaultStore();
  const { read, claim } = store;
  const start = Promise.withResolvers();
  const release = Promise.withResolvers();
  let races = 0;
  store.read = async (key) => read(key);
  store.claim = async (row) => {
    races++;
    await start.promise;
    return claim(row);
  };
  const h = harness(store);
  const entered = Promise.withResolvers();
  const contenders = Array.from({ length: 8 }, () =>
    h.send({
      inject(snapshot, row) {
        assert.deepEqual(read(row.key), row);
        assert.deepEqual(snapshot, row.trigger);
        entered.resolve();
        return release.promise;
      },
    }),
  );
  await new Promise(setImmediate);
  assert.equal(races, 8);
  assert.equal(h.calls.length, 0);
  start.resolve();
  await entered.promise;
  const restarting = await h.send().promise;
  assert.equal(restarting.status, "unknown");
  assert.equal(restarting.reason, "receipt_pending");
  release.resolve("ack");
  const outcomes = await Promise.all(
    contenders.map((record) => record.promise),
  );
  assert.equal(outcomes.filter((entry) => entry.ok).length, 1);
  assert.equal(
    outcomes.filter((entry) => entry.status === "unknown").length,
    7,
  );
  assert.equal(h.calls.length, 1);
  assert.equal(store.rows.size, 1);
  assert.equal(
    (await h.send().promise).ok,
    false,
    "completion alone is not a receipt",
  );
  assert.equal(races, 8);
});

for (const path of ["on time", "sweep", "settlement", "before claim reply"]) {
  test(`losing claim reconciles the winner's dispatch: ${path}`, async () => {
    const h = harness();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let attempts = 0;
    const ledger = createFaultExecutionLedger({
      ...h.store,
      async claim(row) {
        attempts++;
        entered.resolve();
        await release.promise;
        return h.store.claim(row);
      },
    });
    const contender = h.send({ ledger });
    await entered.promise;
    const winner = await h.send({ inject: () => ({ status: "unknown" }) })
      .promise;
    const original = h.store.read(winner.key);
    assert.equal(winner.dispatchedAtMs, 20);
    assert.equal(original.completion.status, "unknown");
    if (path !== "on time") {
      h.advance(80);
      if (path === "sweep") sweepFaultLedger(ledger, 80);
      else await awaitFaultSettlement(contender, Promise.resolve(80));
    }
    if (path !== "before claim reply") {
      release.resolve();
      await contender.promise;
    }
    h.advance(85);
    for (const current of [ledger, h.restart()]) {
      const check = h.send({ ledger: current });
      assert.notEqual(check.promise, contender.promise);
      const replay = await check.promise;
      assert.equal(replay.status, "unknown");
      assert.equal(replay.reason, "receipt_pending");
      assert.equal(replay.dispatched, true);
      assert.equal(replay.dispatchedAtMs, 20);
      assert.equal(replay.cleanup, "timeout");
    }
    if (path === "before claim reply") {
      release.resolve();
      await contender.promise;
    }
    assert.equal(contender.status, "unknown");
    assert.equal(contender.cleanup, path === "on time" ? "pending" : "timeout");
    sweepFaultLedger(ledger, 85);
    assert.equal(contender.cleanup, "timeout");
    assert.equal(attempts, 1);
    assert.deepEqual(h.store.read(winner.key), original);
    assert.equal(h.calls.length, 1);
  });
}

test("a sweep before the first read cannot rule out a previous dispatch", async () => {
  const h = harness();
  const winner = await h.send({ inject: () => ({ status: "unknown" }) })
    .promise;
  const ledger = h.restart();
  const contender = h.send({ ledger });
  h.advance(80);
  sweepFaultLedger(ledger, 80);
  await contender.promise;
  assert.equal(contender.status, "unknown");
  assert.equal(contender.cleanup, "timeout");
  const replay = await h.send({ ledger }).promise;
  assert.equal(replay.dispatchedAtMs, winner.dispatchedAtMs);
  assert.equal(h.calls.length, 1);
});

test("a late empty read cannot start a claim after reconciliation timed out", async () => {
  const store = createOfflineFaultStore();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = harness(store);
  const ledger = createFaultExecutionLedger({
    ...store,
    async read(key) {
      const row = store.read(key);
      entered.resolve();
      await release.promise;
      return row;
    },
  });
  const record = h.send({ ledger });
  await entered.promise;
  h.advance(80);
  await awaitFaultSettlement(record, Promise.resolve(80));
  release.resolve();
  await record.promise;
  assert.equal(record.reason, "reconciliation_timeout");
  assert.equal(record.cleanup, "timeout");
  assert.equal((await h.send({ ledger }).promise).status, "unknown");
  assert.equal(store.rows.size, 0);
  assert.equal(h.calls.length, 0);
});

test("interruption before insert can recover, a lost claim acknowledgement never authorizes dispatch", async () => {
  for (const committed of [false, true]) {
    const store = createOfflineFaultStore();
    const { claim } = store;
    store.claim = async (row) => {
      if (committed) claim(row);
      throw new Error("interrupted");
    };
    const h = harness(store);
    const ledger = h.restart();
    const stopped = await h.send({ ledger }).promise;
    assert.equal(stopped.status, "unknown");
    assert.equal(stopped.ok, false);
    assert.equal(h.calls.length, 0);
    assert.equal(store.rows.size, Number(committed));
    store.claim = claim;
    assert.equal((await h.send({ ledger }).promise).ok, false);
    const retry = await h.send().promise;
    assert.equal(retry.status, committed ? "unknown" : "succeeded");
    assert.equal(h.calls.length, committed ? 0 : 1);
    assert.equal(store.rows.size, 1);
  }
});

test("bounded post-deadline queries cannot claim an empty key or extend an earlier attempt", async () => {
  for (const mode of ["empty", "late", "stalled", "rejected"]) {
    const h = harness();
    h.advance(85);
    const gate = Promise.withResolvers();
    const ledger = createFaultExecutionLedger({
      ...h.store,
      read: () => gate.promise,
    });
    const record = h.send({ ledger, reconciliationTimeoutMs: 10 });
    await Promise.resolve();
    if (mode === "stalled") {
      h.advance(95);
      await awaitFaultSettlement(record, Promise.resolve(95));
      assert.equal(record.reason, "reconciliation_timeout");
    }
    if (mode === "late") h.advance(95);
    if (mode === "rejected") gate.reject(new Error("unavailable"));
    else gate.resolve(null);
    await record.promise;
    assert.equal(record.status, "unknown");
    assert.equal(record.ok, false);
    assert.equal(record.cleanup, "timeout");
    if (mode === "late") assert.equal(record.reason, "reconciliation_timeout");
    assert.equal(h.store.rows.size, 0);
    assert.equal(h.calls.length, 0);
  }
  const h = harness();
  const ledger = h.restart();
  const gate = Promise.withResolvers();
  const record = h.send({
    ledger,
    reconciliationTimeoutMs: 10,
    inject: () => gate.promise,
  });
  await Promise.resolve();
  assert.equal(record.waitDeadlineMs, 80);
  h.advance(85);
  assert.equal(h.send({ ledger, reconciliationTimeoutMs: 10 }), record);
  await awaitFaultSettlement(record, Promise.resolve(85));
  gate.resolve("late");
  await record.promise;
  assert.equal(record.status, "unknown");
  assert.equal(record.cleanup, "timeout");
  assert.equal(h.calls.length, 1);
  for (const reconciliationTimeoutMs of [
    0,
    -1,
    Infinity,
    Number.MAX_SAFE_INTEGER,
  ])
    assert.throws(
      () => h.send({ reconciliationTimeoutMs }),
      /invalid_reconciliation_timeout/,
    );
});

test("unavailable reads, malformed grants and a mismatched claim fail closed", async () => {
  for (const change of [
    {
      read: async () => {
        throw new Error("read failed");
      },
    },
    { read: () => undefined },
    { claim: () => true },
    { claim: () => false },
    { claim: () => "true" },
    {
      claim(row) {
        this.rows.set(row.key, { ...row, claimId: "foreign" });
        return true;
      },
    },
  ]) {
    const h = harness(Object.assign(createOfflineFaultStore(), change));
    const outcome = await h.send().promise;
    assert.equal(outcome.status, "unknown");
    assert.equal(outcome.ok, false);
    assert.equal(h.calls.length, 0);
  }
});

test("durable cancellation and expiry fence fresh and widened schedules, even after clock rollback", async () => {
  for (const cancel of [true, false]) {
    const h = harness();
    h.advance(cancel ? 25 : 70);
    const record = cancel
      ? cancelFault(h.restart(), "run", schedule(), 25)
      : h.send();
    await record.promise;
    const expected = cancel ? "cancelled" : "ineligible";
    assert.equal(record.status, expected);
    assert.equal((await h.send().promise).status, expected);
    const changed = await h.send({
      trigger: schedule({ recoveryTimeoutMs: 100 }),
    }).promise;
    assert.equal(changed.reason, "claim_mismatch");
    h.advance(20);
    assert.equal((await h.send().promise).ok, false);
    assert.equal(h.calls.length, 0);
    assert.equal(h.store.rows.size, 1);
  }
});

for (const mode of ["sync", "promise"]) {
  for (const committedAt of [79, 80, 85]) {
    for (const stamped of [true, false]) {
      test(`direct cancellation at 25 ms, ${mode} claim at ${committedAt} ms, stamp=${stamped}`, async () => {
        const h = harness(stamped ? undefined : createOfflineFaultStore());
        const { claim } = h.store;
        const gate = Promise.withResolvers();
        const deadline = Promise.withResolvers();
        const insert = (row) => {
          h.advance(committedAt);
          if (committedAt >= 80) deadline.resolve(committedAt);
          return claim(row);
        };
        h.store.claim =
          mode === "sync"
            ? insert
            : (row) => gate.promise.then(() => insert(row));
        h.advance(25);
        const ledger = h.restart();
        const record = cancelFault(ledger, "run", schedule(), 25, "abort");
        const bounded =
          mode === "sync"
            ? awaitFaultSettlement(record, deadline.promise)
            : record.promise;
        gate.resolve();
        await bounded;
        await record.promise;
        const row = h.store.read(record.key);
        assert.equal(row.atMs, 25);
        assert.equal(row.committedAtMs, stamped ? committedAt : undefined);
        assert.equal(row.action, "cancelled");
        assert.equal(record.error, null);
        const timely = stamped && committedAt < 80;
        if (timely) {
          assert.equal(record.status, "cancelled");
          assert.equal(record.reason, "abort");
          assert.equal(record.settledAtMs, 25);
          assert.equal(record.cleanup, "clean");
        } else if (committedAt >= 80 && (mode === "sync" || stamped)) {
          assert.equal(record.cleanup, "timeout");
        } else {
          assert.equal(record.cleanup, "pending");
        }
        h.advance(85);
        sweepFaultLedger(ledger, 85);
        assert.equal(record.cleanup, timely ? "clean" : "timeout");
        for (const current of [ledger, h.restart()]) {
          const replay = await h.send({ ledger: current }).promise;
          assert.equal(replay.status, "cancelled");
          assert.equal(replay.cleanup, timely ? "clean" : "timeout");
          assert.equal(replay.settledAtMs, 25);
          assert.equal(replay.dispatchedAtMs, null);
        }
        assert.deepEqual(h.store.read(record.key), row);
        assert.equal(h.calls.length, 0);
      });
    }
  }

  test(`cancellation during the first ${mode} read persists the original decision`, async () => {
    const h = harness();
    const { read } = h.store;
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const cancel = () => {
      h.advance(25);
      return cancelFault(ledger, "run", schedule(), 25, "abort");
    };
    let first = true;
    h.store.read = (key) => {
      const row = read(key);
      if (!first) return row;
      first = false;
      if (mode === "promise") {
        entered.resolve();
        return gate.promise;
      }
      cancel();
      h.advance(55);
      return row;
    };
    const ledger = h.restart();
    const record = h.send({ ledger });
    if (mode === "promise") {
      await entered.promise;
      assert.equal(cancel(), record);
      h.advance(55);
      gate.resolve(null);
    }
    await record.promise;
    const row = read(record.key);
    assert.equal(row.action, "cancelled");
    assert.equal(row.atMs, 25);
    assert.equal(row.committedAtMs, 55);
    h.advance(85);
    for (const result of [record, await h.send().promise]) {
      assert.equal(result.status, "cancelled");
      assert.equal(result.cleanup, "clean");
      assert.equal(result.settledAtMs, 25);
      assert.equal(result.dispatchedAtMs, null);
    }
    assert.equal(h.calls.length, 0);
  });
}

test("direct cancellation without a clock needs an observation before cleanup", async () => {
  for (const observedAt of [79, 80, 85]) {
    const h = harness(createOfflineFaultStore());
    h.advance(25);
    const ledger = h.restart();
    const original = await cancelFault(ledger, "run", schedule(), 25).promise;
    // A second caller can also encounter the unstamped stop on its first read.
    const second = h.restart();
    const replay = await cancelFault(second, "run", schedule(), 25).promise;
    for (const record of [original, replay]) {
      assert.equal(record.status, "cancelled");
      assert.equal(record.cleanup, "pending");
    }
    h.advance(observedAt);
    const report = sweepFaultLedger(ledger, observedAt);
    const timely = observedAt === 79;
    assert.deepEqual(timely ? report.clean : report.timedOut, [original.key]);
    assert.equal(await h.send({ ledger: second }).promise, replay);
    for (const record of [original, replay]) {
      assert.equal(record.cleanup, timely ? "clean" : "timeout");
      assert.equal(record.settledAtMs, 25);
    }
    assert.equal(h.calls.length, 0);
  }
});

test("direct cancellation cannot use an earlier sweep or widened schedule as a read time", async () => {
  const h = harness(createOfflineFaultStore());
  const ledger = h.restart();
  const record = await cancelFault(ledger, "run", schedule(), 25).promise;
  const early = sweepFaultLedger(ledger, 24);
  assert.deepEqual(early.clean, []);
  assert.deepEqual(early.pending, [record.key]);
  h.advance(79);
  await h.send({ ledger, trigger: schedule({ cleanupTimeoutMs: 100 }) })
    .promise;
  assert.equal(record.cleanup, "pending");
  h.advance(80);
  assert.deepEqual(sweepFaultLedger(ledger, 80).timedOut, [record.key]);
  assert.equal(h.calls.length, 0);
});

test("cancel, sweep or expiry during asynchronous claim cannot leak a dispatch", async () => {
  for (const cutoff of [25, 70, 80]) {
    const store = createOfflineFaultStore();
    const { claim } = store;
    const release = Promise.withResolvers();
    store.claim = async (row) => {
      const won = claim(row);
      await release.promise;
      return won;
    };
    const h = harness(store);
    const ledger = h.restart();
    const record = h.send({ ledger });
    await Promise.resolve();
    assert.equal(store.rows.size, 1);
    h.advance(cutoff);
    if (cutoff === 25) cancelFault(ledger, "run", schedule(), cutoff);
    if (cutoff === 80) sweepFaultLedger(ledger, cutoff);
    release.resolve();
    await record.promise;
    assert.equal(record.status, cutoff === 25 ? "cancelled" : "ineligible");
    assert.equal((await h.send().promise).status, record.status);
    assert.equal(h.calls.length, 0);
  }
});

test("unknown reply and lost completion acknowledgement stay read-only across restarts", async () => {
  for (const mode of [
    "throw",
    "pending",
    "unknown",
    "finish",
    "finish-after-write",
  ]) {
    const store = createOfflineFaultStore();
    const { finish } = store;
    if (mode.startsWith("finish"))
      store.finish = async (key, completion) => {
        if (mode === "finish-after-write") finish(key, completion);
        throw new Error("lost commit response");
      };
    const h = harness(store);
    const ledger = h.restart();
    const first = await h.send({
      ledger,
      inject() {
        if (mode === "throw") throw new FaultExecutionUnknown("response lost");
        return mode.startsWith("finish") ? "ack" : { status: mode };
      },
    }).promise;
    assert.equal(first.status, "unknown");
    assert.equal(first.ok, false);
    const original = structuredClone(store.rows);
    for (const current of [ledger, h.restart()]) {
      const replay = await h.send({ ledger: current }).promise;
      assert.equal(replay.status, "unknown");
      assert.equal(replay.ok, false);
      assert.deepEqual(store.rows, original);
    }
    h.advance(80);
    assert.equal((await h.send().promise).cleanup, "timeout");
    assert.equal(h.calls.length, 1);
  }
});

test("an unacknowledged finish cannot expose success or overwrite the bounded timeout", async () => {
  const ack = Promise.withResolvers();
  const h = harness({
    ...createOfflineFaultStore(),
    finish: () => ack.promise,
  });
  const record = h.send();
  await new Promise(setImmediate);
  assert.equal(record.status, "pending");
  assert.notEqual(record.ok, true);
  h.advance(80);
  await awaitFaultSettlement(record, Promise.resolve(80));
  assert.equal(record.status, "unknown");
  ack.resolve(true);
  await record.promise;
  assert.equal(record.status, "unknown");
  assert.equal(record.cleanup, "timeout");
  assert.equal(h.calls.length, 1);
});

test("a timeout or unrecognized boundary status is never a successful acknowledgement", async () => {
  for (const status of ["timeout", "unconfirmed", "succeeded"]) {
    const h = harness();
    const ledger = h.restart();
    const first = await h.send({ ledger, inject: () => ({ status }) }).promise;
    const confirmed = status === "succeeded";
    assert.equal(first.status, confirmed ? "succeeded" : "unknown", status);
    assert.equal(first.ok, confirmed);
    const row = h.store.read(first.key);
    assert.equal(row.completion.status, first.status);
    if (!confirmed) assert.equal((await h.send({ ledger }).promise).ok, false);
    assert.equal((await h.send().promise).ok, false);
    assert.deepEqual(h.store.read(first.key), row);
    assert.equal(h.calls.length, 1);
  }
});

test("bounded reconciliation preserves a known dispatch while a store read stalls", async () => {
  for (const sameLedger of [true, false]) {
    const store = createOfflineFaultStore();
    const { read } = store;
    const gate = Promise.withResolvers();
    let stalled = false;
    store.read = (key) => (stalled ? gate.promise : read(key));
    const h = harness(store);
    const ledger = h.restart();
    const first = await h.send({
      ledger,
      inject: () => ({ status: "unknown" }),
    }).promise;
    const row = read(first.key);
    stalled = true;
    const current = sameLedger ? ledger : h.restart();
    const replay = h.send({ ledger: current });
    await Promise.resolve();
    h.advance(80);
    await awaitFaultSettlement(replay, Promise.resolve(80));
    assert.equal(replay.status, "unknown");
    assert.equal(replay.firstFailedStage, "reconciliation");
    assert.equal(replay.cleanup, "timeout");
    assert.equal(replay.dispatchedAtMs, sameLedger ? 20 : null);
    gate.resolve(row);
    await replay.promise;
    assert.equal(replay.status, "unknown");
    stalled = false;
    const checked = await h.send({ ledger: current }).promise;
    assert.equal(checked.reason, "receipt_pending");
    assert.equal(checked.dispatchedAtMs, 20);
    assert.deepEqual(read(first.key), row);
    assert.equal(h.calls.length, 1);
  }
});

test("a rejected finish uses the failure time for cleanup even without a sweep", async () => {
  const ack = Promise.withResolvers();
  const h = harness({
    ...createOfflineFaultStore(),
    finish: () => ack.promise,
  });
  const first = h.send();
  await new Promise(setImmediate);
  h.advance(80);
  ack.reject(new Error("lost acknowledgement"));
  await first.promise;
  assert.equal(first.status, "unknown");
  assert.equal(first.cleanup, "timeout");
  assert.equal((await h.send().promise).ok, false);
  assert.equal(h.calls.length, 1);
});

for (const status of ["pending", "timeout", "unknown"]) {
  test(`single deadline closes pending cleanup after receiving ${status}`, async () => {
    const h = harness();
    const ledger = h.restart();
    const gate = Promise.withResolvers();
    const record = h.send({ ledger, inject: () => ({ status }) });
    assert.equal(await awaitFaultSettlement(record, gate.promise), record);
    assert.equal(record.status, "unknown");
    assert.equal(record.cleanup, "pending");
    const original = h.store.read(record.key);
    h.advance(80);
    gate.resolve(80);
    await new Promise(setImmediate);
    assert.equal(record.cleanup, "timeout");
    assert.equal(record.reason, "receipt_pending");
    assert.equal(record.firstFailedStage, "boundary");
    assert.equal(record.dispatchedAtMs, 20);
    assert.equal(record.settledAtMs, 20);
    const replay = await h.send({ ledger }).promise;
    assert.notEqual(replay, record);
    assert.equal(replay.reason, "receipt_pending");
    assert.equal(replay.dispatchedAtMs, 20);
    assert.deepEqual(h.store.read(record.key), original);
    assert.equal(h.calls.length, 1);
  });
}

test("bulk cleanup reaches superseded records without duplicating keys", async () => {
  const h = harness();
  const ledger = h.restart();
  const first = await h.send({ ledger, inject: () => ({ status: "unknown" }) })
    .promise;
  const second = await h.send({ ledger }).promise;
  assert.notEqual(second, first);
  assert.equal(first.cleanup, "pending");
  assert.equal(second.cleanup, "pending");
  sweepFaultLedger(ledger, 79);
  assert.equal(first.cleanup, "pending");
  const report = sweepFaultLedger(ledger, 80);
  assert.deepEqual(report.unknown, [first.key]);
  for (const record of [first, second]) {
    assert.equal(record.cleanup, "timeout");
    assert.equal(record.status, "unknown");
    assert.equal(record.reason, "receipt_pending");
    assert.equal(record.dispatchedAtMs, 20);
  }
  assert.equal(first.firstFailedStage, "boundary");
  assert.equal(second.firstFailedStage, "reconciliation");
  assert.equal(h.calls.length, 1);
});

for (const status of ["cancelled", "ineligible"]) {
  for (const source of ["completion", "claim"]) {
    test(`contradictory ${source} cannot erase a known dispatch: ${status}`, async () => {
      const h = harness();
      const ledger = h.restart();
      const first = await h.send({
        ledger,
        inject: () => ({ status: "unknown" }),
      }).promise;
      const original = h.store.read(first.key);
      const row = h.store.rows.get(first.key);
      if (source === "completion") {
        row.completion = {
          claimId: row.claimId,
          status,
          dispatchedAtMs: null,
          settledAtMs: 70,
        };
      } else {
        delete row.completion;
        row.action = status;
        row.atMs = 70;
      }
      h.advance(75);
      const conflict = await h.send({ ledger }).promise;
      assert.equal(conflict.status, "unknown");
      assert.equal(conflict.ok, false);
      assert.equal(conflict.cleanup, "pending");
      assert.equal(conflict.dispatchedAtMs, 20);
      assert.equal(conflict.dispatched, true);
      h.store.rows.set(first.key, original);
      const restored = await h.send({ ledger }).promise;
      assert.equal(restored.reason, "receipt_pending");
      assert.equal(restored.dispatchedAtMs, 20);
      assert.deepEqual(h.store.read(first.key), original);
      assert.equal(h.calls.length, 1);
    });
  }
}

test("consistent stops preserve dispatched rejection and cancellation on restart", async () => {
  for (const status of ["failed", "cancelled"]) {
    const h = harness();
    const first = await h.send({ inject: () => ({ status }) }).promise;
    h.advance(85);
    const replay = await h.send().promise;
    assert.equal(replay.status, status);
    assert.equal(replay.ok, false);
    assert.equal(replay.dispatchedAtMs, 20);
    assert.equal(replay.settledAtMs, 20);
    assert.equal(replay.cleanup, "clean");
    assert.equal(first.status, status);
    assert.equal(h.calls.length, 1);
  }
});

test("stop cleanup needs a timely commit or a timely consistent read", async () => {
  for (const direct of [true, false]) {
    const h = harness(createOfflineFaultStore());
    const first = direct
      ? await cancelFault(h.restart(), "run", schedule(), 20).promise
      : await h.send({ inject: () => ({ status: "failed" }) }).promise;
    const row = h.store.rows.get(first.key);
    const stop = direct ? row : row.completion;
    assert.equal(stop.committedAtMs, undefined);
    h.advance(79);
    assert.equal((await h.send().promise).cleanup, "clean");
    h.advance(85);
    const unproven = await h.send().promise;
    assert.equal(unproven.status, first.status);
    assert.equal(unproven.cleanup, "timeout");
    for (const invalid of [19, 86, null, "79"]) {
      stop.committedAtMs = invalid;
      const replay = await h.send().promise;
      assert.equal(replay.status, "unknown");
      assert.equal(replay.cleanup, "timeout");
    }
    stop.committedAtMs = 79;
    assert.equal((await h.send().promise).cleanup, "clean");
    stop.committedAtMs = 80;
    assert.equal((await h.send().promise).cleanup, "timeout");
    assert.equal(h.calls.length, direct ? 0 : 1);
  }
});

for (const outcome of [
  "on time",
  "stalled",
  "late",
  "late after sweep",
  "late without signal",
  "rejected",
  "late rejection",
]) {
  test(`cancellation during claim waits for finish: ${outcome}`, async () => {
    const h = harness();
    const { store } = h;
    const { claim, finish } = store;
    const inserted = Promise.withResolvers();
    const grant = Promise.withResolvers();
    const writing = Promise.withResolvers();
    const commit = Promise.withResolvers();
    store.claim = async (row) => {
      const acquired = claim(row);
      inserted.resolve();
      await grant.promise;
      return acquired;
    };
    store.finish = async (key, completion) => {
      writing.resolve();
      await commit.promise;
      return finish(key, completion);
    };
    const ledger = h.restart();
    const record = h.send({ ledger });
    await inserted.promise;
    h.advance(25);
    assert.equal(cancelFault(ledger, "run", schedule(), 25, "abort"), record);
    grant.resolve();
    await writing.promise;
    assert.equal(store.read(record.key).completion, undefined);
    assert.equal((await h.send().promise).status, "unknown");
    const timely = outcome === "on time" || outcome === "rejected";
    if (timely || outcome === "late without signal") {
      assert.equal(record.status, "pending");
      assert.equal(record.cleanup, "pending");
      h.advance(timely ? 79 : 80);
    } else {
      h.advance(80);
      if (outcome === "late after sweep") sweepFaultLedger(ledger, 80);
      else await awaitFaultSettlement(record, Promise.resolve(80));
      assert.equal(record.status, "unknown");
      assert.equal(record.cleanup, "timeout");
      assert.equal(record.ok, false);
      assert.equal(store.read(record.key).completion, undefined);
      h.advance(85);
    }
    const rejected = outcome === "rejected" || outcome === "late rejection";
    if (outcome !== "stalled") {
      if (rejected) commit.reject(new Error("not committed"));
      else commit.resolve();
      await record.promise;
      if (rejected) assert.equal(record.error.message, "not committed");
    }
    if (outcome === "on time") {
      assert.equal(record.status, "cancelled");
      assert.equal(record.reason, "abort");
      assert.equal(record.settledAtMs, 25);
      assert.equal(record.cleanup, "clean");
    } else {
      assert.equal(record.status, "unknown");
      assert.equal(record.reason, "store_unconfirmed");
      assert.equal(record.cleanup, timely ? "pending" : "timeout");
    }
    assert.equal(record.dispatched, false);
    const committed = outcome !== "stalled" && !rejected;
    if (!timely && committed)
      assert.equal(record.lateResult.status, "cancelled");
    const row = store.read(record.key);
    assert.equal(row.completion?.status, committed ? "cancelled" : undefined);
    if (committed) {
      assert.equal(row.completion.settledAtMs, 25);
      assert.equal(
        row.completion.committedAtMs,
        timely ? 79 : outcome === "late without signal" ? 80 : 85,
      );
    }
    h.advance(85);
    for (const current of [ledger, h.restart()]) {
      const replay = await h.send({ ledger: current }).promise;
      assert.equal(replay.status, committed ? "cancelled" : "unknown");
      assert.equal(replay.dispatchedAtMs, null);
      assert.equal(replay.cleanup, outcome === "on time" ? "clean" : "timeout");
      if (committed) assert.equal(replay.settledAtMs, 25);
    }
    assert.deepEqual(store.read(record.key), row);
    assert.equal(h.calls.length, 0);
  });
}

test("expiry during claim cannot report clean while finish is outstanding", async () => {
  const h = harness();
  const { store } = h;
  const { claim, finish } = store;
  const writing = Promise.withResolvers();
  const commit = Promise.withResolvers();
  store.claim = async (row) => {
    const acquired = claim(row);
    h.advance(70);
    return acquired;
  };
  store.finish = async (key, completion) => {
    writing.resolve();
    await commit.promise;
    return finish(key, completion);
  };
  const ledger = h.restart();
  const record = h.send({ ledger });
  await writing.promise;
  assert.equal(record.status, "pending");
  assert.equal(record.cleanup, "pending");
  h.advance(80);
  await awaitFaultSettlement(record, Promise.resolve(80));
  assert.equal(record.status, "unknown");
  assert.equal(record.cleanup, "timeout");
  assert.equal(store.read(record.key).completion, undefined);
  h.advance(85);
  commit.resolve();
  await record.promise;
  assert.equal(record.status, "ineligible");
  assert.equal(record.cleanup, "timeout");
  assert.equal(record.settledAtMs, 70);
  assert.equal(store.read(record.key).completion.committedAtMs, 85);
  for (const current of [ledger, h.restart()]) {
    const replay = await h.send({ ledger: current }).promise;
    assert.equal(replay.status, "ineligible");
    assert.equal(replay.cleanup, "timeout");
    assert.equal(replay.settledAtMs, 70);
    assert.equal(replay.dispatchedAtMs, null);
  }
  assert.equal(h.calls.length, 0);
});

test("restart reconciliation accepts rtp_loss receipt backed by bidirectional capture and keeps hand-filled or wrong-direction receipts unknown", async () => {
  const trigger = schedule();
  const h = harness();
  const first = await h.send({
    trigger,
    inject: () => {
      throw new FaultExecutionUnknown("lost_reply");
    },
  }).promise;
  assert.equal(first.status, "unknown");
  const row = h.store.rows.get(first.key);
  const channelIdHash = "4".repeat(64);
  const mk = (direction, ssrc, byteBase, seqOffset, arrivalMs) => ({
    direction,
    source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
    callIdHash: trigger.callIdHash,
    sessionIdHash: trigger.sessionIdHash,
    generation: trigger.generation,
    channelIdHash,
    ssrc,
    payloadType: 0,
    sequenceNumber: 1000 + seqOffset,
    timestamp: 500000 + seqOffset * 160,
    arrivalMs,
    payload: new Uint8Array(160).fill(byteBase + seqOffset),
  });
  const impairedCapture = {
    callIdHash: trigger.callIdHash,
    sessionIdHash: trigger.sessionIdHash,
    generation: trigger.generation,
    channelIdHash,
    packets: [
      mk("callee", 2222, 0xa0, 0, 0),
      mk("caller", 1111, 0x20, 0, 0),
      mk("callee", 2222, 0xa0, 1, 20),
      mk("caller", 1111, 0x20, 1, 20),
      mk("callee", 2222, 0xa0, 2, 40),
      mk("callee", 2222, 0xa0, 3, 60),
      mk("caller", 1111, 0x20, 3, 60),
    ],
  };
  const cleanCapture = {
    ...impairedCapture,
    packets: [
      mk("callee", 2222, 0xa0, 0, 0),
      mk("caller", 1111, 0x20, 0, 0),
      mk("callee", 2222, 0xa0, 1, 20),
      mk("caller", 1111, 0x20, 1, 20),
      mk("callee", 2222, 0xa0, 2, 40),
      mk("caller", 1111, 0x20, 2, 40),
      mk("callee", 2222, 0xa0, 3, 60),
      mk("caller", 1111, 0x20, 3, 60),
    ],
  };
  const booking = {
    action: "create_owned_order",
    intentId: "intent",
    operationRef: trigger.operationRef,
    confirmationId: "confirmation",
    proposalVersion: 2,
    draftVersion: 1,
    receiptId: "receipt",
    receiptVersion: 1,
    orderId: "order",
    orderVersion: 1,
    dispatchWorkId: "dispatch",
    qualificationSha256: "3".repeat(64),
    requirementsSha256: "4".repeat(64),
    callState: "awaiting_dispatch",
    hangup: null,
  };
  const receiptScope = {
    callIdHash: trigger.callIdHash,
    sessionIdHash: trigger.sessionIdHash,
    generation: trigger.generation,
  };
  const makeObserved = (capture, direction = "caller") => ({
    confirmation: {
      ...receiptScope,
      confirmationId: booking.confirmationId,
      proposalVersion: booking.proposalVersion,
      decision: "confirm",
      playbackGeneration: 7,
      atMs: 13,
      expiresMs: 19,
    },
    before: { ...receiptScope, atMs: 20, playbackGeneration: 7, booking },
    fault: {
      ...receiptScope,
      atMs: 21,
      triggerId: trigger.triggerId,
      type: "packet_loss",
      direction,
      lostPacketCount: 1,
    },
    recovery: {
      ...receiptScope,
      type: "audio_resumed",
      triggerId: trigger.triggerId,
      direction,
      atMs: 65,
      echoAssessment: "checked_non_echo",
      booking: structuredClone(booking),
      commands: [
        {
          callIdHash: trigger.callIdHash,
          commandId: booking.receiptId,
          intentId: booking.intentId,
          action: booking.action,
          status: "succeeded",
          orderId: booking.orderId,
          resultVersion: booking.receiptVersion,
        },
      ],
      durableCommitCount: 1,
      unexpectedWrites: 0,
      handoff: null,
    },
    cleanup: {
      callIdHash: trigger.callIdHash,
      atMs: 71,
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
    },
    ...(capture !== undefined ? { mediaCapture: capture } : {}),
  });
  const setReceipt = (observed) => {
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger,
      dispatchedAtMs: 20,
      settledAtMs: 72,
      booking,
      observed,
    };
  };

  h.advance(72);
  // Hand-filled only (no capture) stays unknown
  setReceipt(makeObserved(undefined));
  assert.equal((await h.send({ trigger }).promise).ok, false);
  // Clean capture stays unknown
  setReceipt(makeObserved(cleanCapture));
  assert.equal((await h.send({ trigger }).promise).ok, false);
  // Wrong direction stays unknown
  setReceipt(makeObserved(impairedCapture, "callee"));
  assert.equal((await h.send({ trigger }).promise).ok, false);
  // Real impaired capture succeeds after restart
  setReceipt(makeObserved(impairedCapture));
  const reconciled = await h.send({ trigger }).promise;
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.status, "succeeded");
  assert.equal(h.calls.length, 1);
});

function buildRestartRtpHarness(
  kind,
  sentAtMs = 85,
  sequenceNumber,
  eventAtMs = 20,
) {
  const channelIdHash = "4".repeat(64);
  const trigger = schedule({
    seed: `restart-${kind}-${sentAtMs}${sequenceNumber !== undefined ? `-${sequenceNumber}` : ""}`,
    recoveryTimeoutMs: 200,
    faults: [kind],
    channelIdHash,
    direction: "caller",
    ...(eventAtMs === 40
      ? { startedAtMs: 40, triggerTimeoutMs: 50, eventAtMs }
      : {}),
    ...(sequenceNumber !== undefined ? { sequenceNumber } : {}),
  });
  const h = harness();
  h.advance(sentAtMs);
  const mk = (direction, ssrc, byteBase, seqOffset, arrivalMs) => ({
    direction,
    source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
    callIdHash: trigger.callIdHash,
    sessionIdHash: trigger.sessionIdHash,
    generation: trigger.generation,
    channelIdHash,
    ssrc,
    payloadType: 0,
    sequenceNumber: 1000 + seqOffset,
    timestamp: 500000 + seqOffset * 160,
    arrivalMs,
    payload: new Uint8Array(160).fill(byteBase + seqOffset),
  });
  const baseCallee = (maxIndex = 7) =>
    Array.from({ length: maxIndex + 1 }, (_, i) =>
      mk("callee", 2222, 0xa0, i, i * 20),
    );
  const baseCaller = (maxIndex = 7) =>
    Array.from({ length: maxIndex + 1 }, (_, i) =>
      mk("caller", 1111, 0x20, i, i * 20),
    );
  const wrapCapture = (callerPackets, calleePackets = baseCallee()) => ({
    callIdHash: trigger.callIdHash,
    sessionIdHash: trigger.sessionIdHash,
    generation: trigger.generation,
    channelIdHash,
    packets: [...calleePackets, ...callerPackets].sort(
      (a, b) => a.arrivalMs - b.arrivalMs,
    ),
  });
  const booking = {
    action: "create_owned_order",
    intentId: "intent",
    operationRef: trigger.operationRef,
    confirmationId: "confirmation",
    proposalVersion: 2,
    draftVersion: 1,
    receiptId: "receipt",
    receiptVersion: 1,
    orderId: "order",
    orderVersion: 1,
    dispatchWorkId: "dispatch",
    qualificationSha256: "3".repeat(64),
    requirementsSha256: "4".repeat(64),
    callState: "awaiting_dispatch",
    hangup: null,
  };
  const receiptScope = {
    callIdHash: trigger.callIdHash,
    sessionIdHash: trigger.sessionIdHash,
    generation: trigger.generation,
  };
  const faultType =
    kind === "rtp_loss"
      ? "packet_loss"
      : kind === "rtp_jitter"
        ? "packet_jitter"
        : "packet_reorder";
  const makeObserved = (
    capture,
    {
      direction = "caller",
      faultAtMs = sentAtMs,
      recoveryAtMs = 140,
      cleanupAtMs = 145,
      faultExtra = {},
    } = {},
  ) => ({
    confirmation: {
      ...receiptScope,
      confirmationId: booking.confirmationId,
      proposalVersion: booking.proposalVersion,
      decision: "confirm",
      playbackGeneration: 7,
      atMs: 13,
      expiresMs: 19,
    },
    before: { ...receiptScope, atMs: 20, playbackGeneration: 7, booking },
    fault: {
      ...receiptScope,
      atMs: faultAtMs,
      triggerId: trigger.triggerId,
      type: faultType,
      direction,
      ...faultExtra,
    },
    recovery: {
      ...receiptScope,
      type: "audio_resumed",
      triggerId: trigger.triggerId,
      direction,
      atMs: recoveryAtMs,
      echoAssessment: "checked_non_echo",
      booking: structuredClone(booking),
      commands: [
        {
          callIdHash: trigger.callIdHash,
          commandId: booking.receiptId,
          intentId: booking.intentId,
          action: booking.action,
          status: "succeeded",
          orderId: booking.orderId,
          resultVersion: booking.receiptVersion,
        },
      ],
      durableCommitCount: 1,
      unexpectedWrites: 0,
      handoff: null,
    },
    cleanup: {
      callIdHash: trigger.callIdHash,
      atMs: cleanupAtMs,
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
    },
    ...(capture !== undefined ? { mediaCapture: capture } : {}),
  });
  return {
    trigger,
    h,
    booking,
    baseCaller,
    baseCallee,
    wrapCapture,
    makeObserved,
  };
}

test("restart reconciliation enforces sent dispatchedAtMs lower bound for rtp_loss across pre-dispatch, clean, wrong-direction, wrong-window, and boundary cases", async () => {
  const {
    trigger,
    h,
    booking,
    baseCaller,
    baseCallee,
    wrapCapture,
    makeObserved,
  } = buildRestartRtpHarness("rtp_loss", 85);
  const first = await h.send({
    trigger,
    inject: () => {
      throw new FaultExecutionUnknown("lost_reply");
    },
  }).promise;
  assert.equal(first.status, "unknown");
  const row = h.store.rows.get(first.key);
  const setReceipt = (observed) => {
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger,
      dispatchedAtMs: 85,
      settledAtMs: 140,
      booking,
      observed,
    };
  };

  const dropAt = (index) =>
    wrapCapture(baseCaller().filter((_, i) => i !== index));
  const drop40ms = dropAt(2);
  const drop80ms = dropAt(4);
  const drop100ms = dropAt(5);
  const clean = wrapCapture(baseCaller());
  const calleeDrop100ms = wrapCapture(
    baseCaller(),
    baseCallee().filter((_, i) => i !== 5),
  );
  const missingPreTrigger = wrapCapture(
    baseCaller().filter((p) => p.arrivalMs >= 20 && p.sequenceNumber !== 1005),
    baseCallee().filter((p) => p.arrivalMs >= 20),
  );
  const afterRecoveryOnly = wrapCapture(
    baseCaller(9).filter((p) => p.sequenceNumber !== 1008),
    baseCallee(9),
  );

  h.advance(150);
  for (const [label, obs, expectedReason] of [
    [
      "pre_dispatch_40ms",
      makeObserved(drop40ms, { faultExtra: { lostPacketCount: 1 } }),
      "invalid_fault",
    ],
    [
      "clean",
      makeObserved(clean, { faultExtra: { lostPacketCount: 1 } }),
      "invalid_fault",
    ],
    [
      "wrong_direction_obs",
      makeObserved(drop100ms, {
        direction: "callee",
        faultExtra: { lostPacketCount: 1 },
      }),
      "invalid_fault",
    ],
    [
      "wrong_direction_track",
      makeObserved(calleeDrop100ms, { faultExtra: { lostPacketCount: 1 } }),
      "invalid_fault",
    ],
    [
      "missing_pre_trigger",
      makeObserved(missingPreTrigger, { faultExtra: { lostPacketCount: 1 } }),
      "invalid_fault",
    ],
    [
      "after_recovery_only",
      makeObserved(afterRecoveryOnly, { faultExtra: { lostPacketCount: 1 } }),
      "invalid_fault",
    ],
    [
      "boundary_80_before_85",
      makeObserved(drop80ms, { faultExtra: { lostPacketCount: 1 } }),
      "invalid_fault",
    ],
    [
      "fault_at_84_before_85",
      makeObserved(drop100ms, {
        faultAtMs: 84,
        faultExtra: { lostPacketCount: 1 },
      }),
      "receipt_mismatch",
    ],
  ]) {
    setReceipt(obs);
    const res = await h.send({ trigger }).promise;
    assert.equal(res.ok, false, label);
    assert.equal(res.status, "unknown", label);
    assert.equal(res.firstFailedStage, "reconciliation", label);
    assert.equal(res.reason, expectedReason, label);
    assert.equal(res.dispatchedAtMs, 85, label);
  }
  assert.equal(h.calls.length, 1);

  // 100ms post-dispatch drop reconciles cleanly
  setReceipt(makeObserved(drop100ms, { faultExtra: { lostPacketCount: 1 } }));
  const reconciled = await h.send({ trigger }).promise;
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.status, "succeeded");
  assert.equal(reconciled.dispatchedAtMs, 85);
  assert.equal(reconciled.cleanup, "clean");
  assert.equal(h.calls.length, 1);

  // Re-evaluating the reconciled record via assessExecutedRecovery enforces the same lower bound and booking pin
  assert.equal(
    assessExecutedRecovery(
      reconciled,
      trigger,
      makeObserved(drop40ms, { faultExtra: { lostPacketCount: 1 } }),
      150,
    ).reason,
    "invalid_fault",
  );
  assert.equal(
    assessExecutedRecovery(
      reconciled,
      trigger,
      makeObserved(drop100ms, { faultExtra: { lostPacketCount: 1 } }),
      150,
    ).ok,
    true,
  );
  const swapped = makeObserved(drop100ms, {
    faultExtra: { lostPacketCount: 1 },
  });
  swapped.before.booking = { ...booking, orderId: "other-order" };
  assert.equal(
    assessExecutedRecovery(reconciled, trigger, swapped, 150).reason,
    "receipt_mismatch",
  );

  // Same 80ms drop reconciles when sent === 80
  const boundary = buildRestartRtpHarness("rtp_loss", 80);
  const bFirst = await boundary.h.send({
    trigger: boundary.trigger,
    inject: () => {
      throw new FaultExecutionUnknown("lost_reply");
    },
  }).promise;
  const bRow = boundary.h.store.rows.get(bFirst.key);
  bRow.receipt = {
    status: "succeeded",
    key: bFirst.key,
    claimId: bRow.claimId,
    trigger: boundary.trigger,
    dispatchedAtMs: 80,
    settledAtMs: 140,
    booking: boundary.booking,
    observed: boundary.makeObserved(drop80ms, {
      faultExtra: { lostPacketCount: 1 },
    }),
  };
  boundary.h.advance(150);
  const bReconciled = await boundary.h.send({ trigger: boundary.trigger })
    .promise;
  assert.equal(bReconciled.ok, true);
  assert.equal(bReconciled.status, "succeeded");
});

test("restart reconciliation enforces sent dispatchedAtMs lower bound for rtp_jitter and rtp_reorder", async () => {
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    const { trigger, h, booking, baseCaller, wrapCapture, makeObserved } =
      buildRestartRtpHarness(kind, 85);
    const first = await h.send({
      trigger,
      inject: () => {
        throw new FaultExecutionUnknown("lost_reply");
      },
    }).promise;
    const row = h.store.rows.get(first.key);
    const preCaller =
      kind === "rtp_jitter"
        ? baseCaller().map((p) =>
            p.sequenceNumber === 1002 ? { ...p, arrivalMs: 48 } : p,
          )
        : baseCaller().map((p) =>
            p.sequenceNumber === 1003
              ? { ...p, arrivalMs: 40 }
              : p.sequenceNumber === 1002
                ? { ...p, arrivalMs: 60 }
                : p,
          );
    const postCaller =
      kind === "rtp_jitter"
        ? baseCaller().map((p) =>
            p.sequenceNumber === 1005 ? { ...p, arrivalMs: 108 } : p,
          )
        : baseCaller().map((p) =>
            p.sequenceNumber === 1006
              ? { ...p, arrivalMs: 100 }
              : p.sequenceNumber === 1005
                ? { ...p, arrivalMs: 120 }
                : p,
          );
    const setReceipt = (callerPackets) => {
      row.receipt = {
        status: "succeeded",
        key: first.key,
        claimId: row.claimId,
        trigger,
        dispatchedAtMs: 85,
        settledAtMs: 140,
        booking,
        observed: makeObserved(wrapCapture(callerPackets)),
      };
    };
    h.advance(150);
    setReceipt(preCaller);
    const preRes = await h.send({ trigger }).promise;
    assert.equal(preRes.ok, false, kind);
    assert.equal(preRes.status, "unknown", kind);
    assert.equal(preRes.reason, "invalid_fault", kind);
    setReceipt(postCaller);
    const postRes = await h.send({ trigger }).promise;
    assert.equal(postRes.ok, true, kind);
    assert.equal(postRes.status, "succeeded", kind);
    assert.equal(h.calls.length, 1, kind);
  }
});

test("restart reconciliation rejects sparse opposite coverage and invalid sequenceNumber pins on receipt replay", async () => {
  for (const [label, seqNum, dropIdx, calleePick, expectedOk] of [
    ["pin1001_sparse_callee_0_7", 1001, 5, (d) => [d[0], d[7]], false],
    ["pin500_full", 500, 5, (d) => d, false],
    ["pin1001_full", 1001, 5, (d) => d, true],
    ["pin1001_callee_0_only", 1001, 5, (d) => [d[0]], false],
    ["pin1001_pre_dispatch_drop_2", 1001, 2, (d) => d, false],
  ]) {
    const {
      trigger,
      h,
      booking,
      baseCaller,
      baseCallee,
      wrapCapture,
      makeObserved,
    } = buildRestartRtpHarness("rtp_loss", 85, seqNum);
    const first = await h.send({
      trigger,
      inject: () => {
        throw new FaultExecutionUnknown("lost_reply");
      },
    }).promise;
    assert.equal(first.status, "unknown", label);
    const row = h.store.rows.get(first.key);
    const capture = wrapCapture(
      baseCaller().filter((_, i) => i !== dropIdx),
      calleePick(baseCallee()),
    );
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger,
      dispatchedAtMs: 85,
      settledAtMs: 140,
      booking,
      observed: makeObserved(capture),
    };
    h.advance(150);
    const res = await h.send({ trigger }).promise;
    assert.equal(res.ok, expectedOk, label);
    assert.equal(res.status, expectedOk ? "succeeded" : "unknown", label);
    if (!expectedOk) {
      assert.equal(res.firstFailedStage, "reconciliation", label);
      assert.equal(res.reason, "invalid_fault", label);
    }
    assert.equal(h.calls.length, 1, label);
  }
});

test("PR #4133 round-2 #1: normal ack and restart replay reject pre-dispatch delayed frame even after higher seq arrived", async () => {
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    for (const seqNum of [1001, undefined]) {
      const tag = `${kind}:pin=${seqNum ?? "none"}`;
      const h0 = buildRestartRtpHarness(kind, 85, seqNum);
      for (const [vLabel, callerPkts, expectedOk] of [
        [
          "c[2]=110",
          h0
            .baseCaller()
            .map((p, i) => (i === 2 ? { ...p, arrivalMs: 110 } : p)),
          false,
        ],
        ["clean", h0.baseCaller(), false],
        [
          "c[2]=70",
          h0
            .baseCaller()
            .map((p, i) => (i === 2 ? { ...p, arrivalMs: 70 } : p)),
          false,
        ],
        [
          "c[5]=125",
          h0
            .baseCaller()
            .map((p, i) => (i === 5 ? { ...p, arrivalMs: 125 } : p)),
          true,
        ],
      ]) {
        // Normal ack path
        {
          const { trigger, h, wrapCapture, makeObserved } =
            buildRestartRtpHarness(kind, 85, seqNum);
          const first = await h.send({ trigger }).promise;
          assert.equal(first.status, "succeeded", `ack:${tag}:${vLabel}`);
          const res = assessExecutedRecovery(
            first,
            trigger,
            makeObserved(wrapCapture(callerPkts)),
            150,
          );
          assert.equal(res.ok, expectedOk, `ack:${tag}:${vLabel}`);
          if (!expectedOk) {
            assert.equal(res.firstFailedStage, "fault", `ack:${tag}:${vLabel}`);
            assert.equal(res.reason, "invalid_fault", `ack:${tag}:${vLabel}`);
          }
          assert.equal(h.calls.length, 1, `ack:${tag}:${vLabel}`);
        }
        // Restart lost_reply + receipt replay path
        {
          const { trigger, h, booking, wrapCapture, makeObserved } =
            buildRestartRtpHarness(kind, 85, seqNum);
          const first = await h.send({
            trigger,
            inject: () => {
              throw new FaultExecutionUnknown("lost_reply");
            },
          }).promise;
          assert.equal(first.status, "unknown", `recon:${tag}:${vLabel}`);
          const row = h.store.rows.get(first.key);
          row.receipt = {
            status: "succeeded",
            key: first.key,
            claimId: row.claimId,
            trigger,
            dispatchedAtMs: 85,
            settledAtMs: 140,
            booking,
            observed: makeObserved(wrapCapture(callerPkts)),
          };
          h.advance(150);
          const res = await h.send({ trigger }).promise;
          assert.equal(res.ok, expectedOk, `recon:${tag}:${vLabel}`);
          assert.equal(
            res.status,
            expectedOk ? "succeeded" : "unknown",
            `recon:${tag}:${vLabel}`,
          );
          if (!expectedOk) {
            assert.equal(
              res.firstFailedStage,
              "reconciliation",
              `recon:${tag}:${vLabel}`,
            );
            assert.equal(res.reason, "invalid_fault", `recon:${tag}:${vLabel}`);
          }
          assert.equal(h.calls.length, 1, `recon:${tag}:${vLabel}`);
        }
      }
    }
  }
});

test("PR #4133 round-2 #2: normal ack and restart replay reject opposite-direction late gap-fill packets", async () => {
  const h0 = buildRestartRtpHarness("rtp_loss", 85, 1001);
  const d = h0.baseCallee();
  for (const [label, calleePkts, expectedOk] of [
    ["callee_0_4", [d[0], d[4]], false],
    [
      "callee_0_4_late1@100_late2@120",
      [d[0], d[4], { ...d[1], arrivalMs: 100 }, { ...d[2], arrivalMs: 120 }],
      false,
    ],
    ["callee_full", d, true],
    ["callee_0_4_5_6", [d[0], d[4], d[5], d[6]], true],
  ]) {
    // Normal ack path
    {
      const { trigger, h, baseCaller, wrapCapture, makeObserved } =
        buildRestartRtpHarness("rtp_loss", 85, 1001);
      const first = await h.send({ trigger }).promise;
      assert.equal(first.status, "succeeded", `ack:${label}`);
      const res = assessExecutedRecovery(
        first,
        trigger,
        makeObserved(
          wrapCapture(
            baseCaller().filter((_, i) => i !== 5),
            calleePkts,
          ),
        ),
        150,
      );
      assert.equal(res.ok, expectedOk, `ack:${label}`);
      if (!expectedOk) {
        assert.equal(res.firstFailedStage, "fault", `ack:${label}`);
        assert.equal(res.reason, "invalid_fault", `ack:${label}`);
      }
      assert.equal(h.calls.length, 1, `ack:${label}`);
    }
    // Restart lost_reply + receipt replay path
    {
      const { trigger, h, booking, baseCaller, wrapCapture, makeObserved } =
        buildRestartRtpHarness("rtp_loss", 85, 1001);
      const first = await h.send({
        trigger,
        inject: () => {
          throw new FaultExecutionUnknown("lost_reply");
        },
      }).promise;
      assert.equal(first.status, "unknown", `recon:${label}`);
      const row = h.store.rows.get(first.key);
      row.receipt = {
        status: "succeeded",
        key: first.key,
        claimId: row.claimId,
        trigger,
        dispatchedAtMs: 85,
        settledAtMs: 140,
        booking,
        observed: makeObserved(
          wrapCapture(
            baseCaller().filter((_, i) => i !== 5),
            calleePkts,
          ),
        ),
      };
      h.advance(150);
      const res = await h.send({ trigger }).promise;
      assert.equal(res.ok, expectedOk, `recon:${label}`);
      assert.equal(
        res.status,
        expectedOk ? "succeeded" : "unknown",
        `recon:${label}`,
      );
      if (!expectedOk) {
        assert.equal(res.firstFailedStage, "reconciliation", `recon:${label}`);
        assert.equal(res.reason, "invalid_fault", `recon:${label}`);
      }
      assert.equal(h.calls.length, 1, `recon:${label}`);
    }
  }
});

test("PR #4133 round-3 #1/#2/#3: normal ack and restart replay enforce window isolation, jitter baseline recovery, and own-direction recovery timing", async () => {
  async function verifyBothPaths(
    label,
    {
      kind,
      sent,
      seq,
      now,
      faultAtMs,
      recoveryAtMs = 140,
      callerPkts,
      calleePkts,
      expectedOk,
      expectedStage,
      expectedReason,
      expectedMediaReason,
      verifyMedia = false,
      expectedActiveLostCount,
      expectedFullLostCount = expectedActiveLostCount,
      faultExtra = {},
      eventAtMs = 20,
    },
  ) {
    if (verifyMedia) {
      const { trigger, wrapCapture, makeObserved } = buildRestartRtpHarness(
        kind,
        sent,
        seq,
        eventAtMs,
      );
      const observed = makeObserved(wrapCapture(callerPkts, calleePkts), {
        faultAtMs,
        recoveryAtMs,
        faultExtra,
      });
      const media = assessRtpFaultMedia({
        trigger,
        fault: observed.fault,
        recovery: observed.recovery,
        capture: observed.mediaCapture,
        dispatchedAtMs: sent,
        nowMs: now,
      });
      assert.equal(media.ok, expectedOk, `media:${label}`);
      if (expectedActiveLostCount !== undefined) {
        assert.equal(
          media.measured?.activeWindow.lostPacketCount,
          expectedActiveLostCount,
          `media:active-loss:${label}`,
        );
        assert.equal(
          media.measured?.fullTrack.caller.analysis.lostPacketCount,
          expectedFullLostCount,
          `media:full-loss:${label}`,
        );
      }
      if (!expectedOk) {
        assert.equal(media.stage, expectedStage, `media:${label}`);
        assert.equal(
          media.reason,
          expectedMediaReason ??
            (expectedStage === "recovery"
              ? "silent_recovery_audio"
              : "unverified_rtp_fault"),
          `media:${label}`,
        );
      }
    }
    // Normal ack path
    {
      const { trigger, h, wrapCapture, makeObserved } = buildRestartRtpHarness(
        kind,
        sent,
        seq,
        eventAtMs,
      );
      const first = await h.send({ trigger }).promise;
      assert.equal(first.status, "succeeded", `ack:${label}`);
      const res = assessExecutedRecovery(
        first,
        trigger,
        makeObserved(wrapCapture(callerPkts, calleePkts), {
          faultAtMs,
          recoveryAtMs,
          faultExtra,
        }),
        now,
      );
      assert.equal(res.ok, expectedOk, `ack:${label}`);
      if (!expectedOk) {
        assert.equal(res.firstFailedStage, expectedStage, `ack:${label}`);
        assert.equal(res.reason, expectedReason, `ack:${label}`);
      }
      assert.equal(h.calls.length, 1, `ack:${label}`);
    }
    // Restart lost_reply + receipt replay path
    {
      const { trigger, h, booking, wrapCapture, makeObserved } =
        buildRestartRtpHarness(kind, sent, seq, eventAtMs);
      const first = await h.send({
        trigger,
        inject: () => {
          throw new FaultExecutionUnknown("lost_reply");
        },
      }).promise;
      assert.equal(first.status, "unknown", `recon:${label}`);
      const row = h.store.rows.get(first.key);
      row.receipt = {
        status: "succeeded",
        key: first.key,
        claimId: row.claimId,
        trigger,
        dispatchedAtMs: sent,
        settledAtMs: 140,
        booking,
        observed: makeObserved(wrapCapture(callerPkts, calleePkts), {
          faultAtMs,
          recoveryAtMs,
          faultExtra,
        }),
      };
      h.advance(now);
      const res = await h.send({ trigger }).promise;
      assert.equal(res.ok, expectedOk, `recon:${label}`);
      assert.equal(
        res.status,
        expectedOk ? "succeeded" : "unknown",
        `recon:${label}`,
      );
      if (!expectedOk) {
        assert.equal(res.firstFailedStage, "reconciliation", `recon:${label}`);
        assert.equal(res.reason, expectedReason, `recon:${label}`);
      }
      assert.equal(h.calls.length, 1, `recon:${label}`);
    }
  }

  // Codex 48059040: an early packet outside the RTP media-time cutoff must
  // neither corroborate the event clock nor advance a missing-sequence gap.
  {
    const h0 = buildRestartRtpHarness("rtp_jitter", 40, 1002, 40);
    const callerPkts = h0.baseCaller().map((p, i) => ({
      ...p,
      arrivalMs: [0, 25, 51, 65, 85, 105, 125, 139][i],
    }));
    await verifyBothPaths("round12:clock-minimal", {
      kind: "rtp_jitter",
      sent: 40,
      seq: 1002,
      now: 150,
      faultAtMs: 60,
      recoveryAtMs: 139,
      callerPkts,
      calleePkts: h0.baseCallee(),
      expectedOk: false,
      expectedStage: "fault",
      expectedReason: "invalid_fault",
      expectedMediaReason: "unverified_rtp_fault",
      verifyMedia: true,
      eventAtMs: 40,
    });
  }

  // The same event clock must bound witnesses for all three faults. The
  // independent 1001@24 is within the ±4 ms clock tolerance; 1001@25 is not.
  for (const kind of ["rtp_jitter", "rtp_loss", "rtp_reorder"]) {
    for (const seq of [undefined, 1002, 1001]) {
      const h0 = buildRestartRtpHarness(kind, 40, seq, 40);
      for (const tailAt of [136, 137, 138, 139]) {
        for (const preAt of [25, 24]) {
          const callerPkts = h0
            .baseCaller()
            .map((p, i) => ({
              ...p,
              arrivalMs:
                i === 1
                  ? preAt
                  : i === 7
                    ? tailAt
                    : i === 2 && kind === "rtp_reorder"
                      ? 70
                      : [0, 20, 51, 65, 85, 105, 125, 140][i],
            }))
            .filter((_, i) => kind !== "rtp_loss" || i !== 2);
          for (const recoveryAtMs of [tailAt - 1, tailAt, 140]) {
            const badClock =
              seq === 1001 || (preAt === 25 && recoveryAtMs < 140);
            const noPostJitter = kind === "rtp_jitter" && recoveryAtMs === 140;
            const expectedOk = !badClock && !noPostJitter;
            await verifyBothPaths(
              `round12:clock:${kind}:${seq}:${tailAt}:${preAt}:${recoveryAtMs}`,
              {
                kind,
                sent: 40,
                seq,
                now: 150,
                faultAtMs: 60,
                recoveryAtMs,
                callerPkts,
                calleePkts: h0.baseCallee(),
                expectedOk,
                expectedStage: badClock ? "fault" : "recovery",
                expectedReason: badClock
                  ? "invalid_fault"
                  : "missing_recovery_proof",
                expectedMediaReason: badClock
                  ? "unverified_rtp_fault"
                  : "missing_recovery_audio",
                verifyMedia: true,
                eventAtMs: 40,
              },
            );
          }
        }
      }
    }
  }

  // The cutoff controls both the number of advanced gaps and the reported
  // metric. A full-track loss is not necessarily an in-window loss yet.
  for (const seq of [undefined, 1002, 1001]) {
    const h0 = buildRestartRtpHarness("rtp_loss", 40, seq, 40);
    for (const tailAt of [136, 137, 138, 139]) {
      const callerPkts = h0
        .baseCaller()
        .map((p, i) => ({ ...p, arrivalMs: i === 7 ? tailAt : p.arrivalMs }))
        .filter((_, i) => i !== 2 && i !== 6);
      for (const recoveryAtMs of [tailAt - 1, tailAt, 140]) {
        const count = recoveryAtMs === 140 ? 2 : 1;
        for (const reported of [undefined, 1, 2]) {
          const badPin = seq === 1001;
          const mismatch = reported !== undefined && reported !== count;
          const expectedOk = !badPin && !mismatch;
          await verifyBothPaths(
            `round12:loss:${seq}:${tailAt}:${recoveryAtMs}:${reported}`,
            {
              kind: "rtp_loss",
              sent: 40,
              seq,
              now: 150,
              faultAtMs: 60,
              recoveryAtMs,
              callerPkts,
              calleePkts: h0.baseCallee(),
              expectedOk,
              expectedStage: expectedOk ? undefined : "fault",
              expectedReason: "invalid_fault",
              expectedMediaReason: badPin
                ? "unverified_rtp_fault"
                : "self_reported_metric_mismatch",
              expectedActiveLostCount: badPin || mismatch ? undefined : count,
              expectedFullLostCount: 2,
              faultExtra:
                reported === undefined ? {} : { lostPacketCount: reported },
              verifyMedia: true,
              eventAtMs: 40,
            },
          );
        }
      }
    }
  }

  // Codex f9af8b5: an early-arriving voiced packet whose nominal RTP time
  // is beyond the recovery cutoff cannot be the only proof of recovery. The
  // exact same capture must fail at 138, 139 and 140 for distinct reasons.
  {
    const h0 = buildRestartRtpHarness("rtp_jitter", 40, 1002, 40);
    const callerPkts = h0.baseCaller().map((p, i) => ({
      ...p,
      arrivalMs: i === 3 ? 68 : i === 7 ? 139 : p.arrivalMs,
      payload: i >= 4 && i <= 6 ? new Uint8Array(160).fill(0xff) : p.payload,
    }));
    for (const [recoveryAtMs, expectedMediaReason] of [
      [138, "silent_recovery_audio"],
      [139, "silent_recovery_audio"],
      [140, "missing_recovery_audio"],
    ]) {
      await verifyBothPaths(`round11:early-voiced:${recoveryAtMs}`, {
        kind: "rtp_jitter",
        sent: 40,
        seq: 1002,
        now: 150,
        faultAtMs: 60,
        recoveryAtMs,
        callerPkts,
        calleePkts: h0.baseCallee(),
        expectedOk: false,
        expectedStage: "recovery",
        expectedReason: "missing_recovery_proof",
        expectedMediaReason,
        verifyMedia: true,
        eventAtMs: 40,
      });
    }
  }

  // The same early arrival spans three faults, optional/correct/wrong pin,
  // voiced/silent tail and cutoffs on either side of the nominal 140 ms.
  // Loss and reorder can use voiced 1007 at 140; jitter must first observe a
  // new voiced frame after that packet's last transit-time change.
  for (const kind of ["rtp_jitter", "rtp_loss", "rtp_reorder"]) {
    for (const seq of [undefined, 1002, 1001]) {
      const h0 = buildRestartRtpHarness(kind, 40, seq, 40);
      for (const arrival of [136, 137, 138, 139]) {
        for (const voiced of [true, false]) {
          const packets = h0
            .baseCaller()
            .map((p, i) => ({
              ...p,
              arrivalMs:
                i === 7
                  ? arrival
                  : i === 3 && kind === "rtp_jitter"
                    ? 68
                    : i === 2 && kind === "rtp_reorder"
                      ? 70
                      : p.arrivalMs,
              payload:
                (i >= 4 && i <= 6) || (i === 7 && !voiced)
                  ? new Uint8Array(160).fill(0xff)
                  : p.payload,
            }))
            .filter((_, i) => i !== 2 || kind !== "rtp_loss");
          for (const recoveryAtMs of [arrival - 1, arrival, 140]) {
            const expectedOk =
              seq !== 1001 &&
              kind !== "rtp_jitter" &&
              voiced &&
              recoveryAtMs === 140;
            const expectedStage = seq === 1001 ? "fault" : "recovery";
            await verifyBothPaths(
              `round11:${kind}:${seq}:${arrival}:${voiced}:${recoveryAtMs}`,
              {
                kind,
                sent: 40,
                seq,
                now: 150,
                faultAtMs: 60,
                recoveryAtMs,
                callerPkts: packets,
                calleePkts: h0.baseCallee(),
                expectedOk,
                expectedStage,
                expectedReason:
                  expectedStage === "fault"
                    ? "invalid_fault"
                    : "missing_recovery_proof",
                expectedMediaReason:
                  expectedStage === "fault"
                    ? "unverified_rtp_fault"
                    : kind === "rtp_jitter" && recoveryAtMs === 140
                      ? "missing_recovery_audio"
                      : "silent_recovery_audio",
                verifyMedia: true,
                eventAtMs: 40,
              },
            );
          }
        }
      }
    }
  }

  // A nominal/on-time silent last frame does not alter the baseline:
  // preceding genuine voiced audio may prove recovery; all-silent may not.
  for (const seq of [undefined, 1002, 1001]) {
    const h0 = buildRestartRtpHarness("rtp_jitter", 40, seq, 40);
    for (const priorVoiced of [true, false]) {
      const packets = h0.baseCaller().map((p, i) => ({
        ...p,
        arrivalMs: i === 3 ? 68 : p.arrivalMs,
        payload:
          i === 7 || (i >= 4 && (i !== 6 || !priorVoiced))
            ? new Uint8Array(160).fill(0xff)
            : p.payload,
      }));
      for (const recoveryAtMs of [135, 136, 137, 138, 139, 140]) {
        const expectedStage = seq === 1001 ? "fault" : "recovery";
        await verifyBothPaths(
          `round11:on-time-silent:${seq}:${priorVoiced}:${recoveryAtMs}`,
          {
            kind: "rtp_jitter",
            sent: 40,
            seq,
            now: 150,
            faultAtMs: 60,
            recoveryAtMs,
            callerPkts: packets,
            calleePkts: h0.baseCallee(),
            expectedOk: seq !== 1001 && priorVoiced,
            expectedStage,
            expectedReason:
              expectedStage === "fault"
                ? "invalid_fault"
                : "missing_recovery_proof",
            expectedMediaReason:
              expectedStage === "fault"
                ? "unverified_rtp_fault"
                : "silent_recovery_audio",
            verifyMedia: true,
            eventAtMs: 40,
          },
        );
      }
    }
  }

  // Codex 1c57d067: a single pre-event offset cannot roll the last jitter
  // step back. Both paths, and an independent direct-media check, must require
  // voiced media after that step, never count its own voiced first packet.
  for (const seq of [undefined, 1001]) {
    const h0 = buildRestartRtpHarness("rtp_jitter", 20, seq);
    for (const delta of [0, 1, 2, 3, 4]) {
      for (const tail of ["silent", "missing", "voiced"]) {
        const callerPkts = h0
          .baseCaller()
          .slice(0, 7)
          .map((p, i) => ({
            ...p,
            arrivalMs: [delta, 20, 40, 68, 80, 102, 122][i],
            payload:
              i === 6 && tail === "silent"
                ? new Uint8Array(160).fill(0xff)
                : p.payload,
          }))
          .filter((_, i) => tail !== "missing" || i !== 6);
        const label = `round8:jitter:${seq}:${delta}:${tail}`;
        // The recovery-stage failure is a lack of new audio or all-silent
        // audio; in both cases policy and receipt replay fail closed.
        await verifyBothPaths(label, {
          kind: "rtp_jitter",
          sent: 20,
          seq,
          now: 150,
          faultAtMs: 60,
          callerPkts,
          calleePkts: h0.baseCallee(),
          expectedOk: tail === "voiced",
          expectedStage: "recovery",
          expectedReason: "missing_recovery_proof",
          expectedMediaReason:
            tail === "missing"
              ? "missing_recovery_audio"
              : "silent_recovery_audio",
          verifyMedia: true,
        });
      }
    }
  }

  // Codex 1c57d067: old 1001 arriving beside 1002@40 is not a competing
  // event. Cover both dispatch entrypoints and direct capture, preserving
  // rejection of clean media and an incorrect pinned sequence.
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    for (const seq of [undefined, 1002, 1001]) {
      const h0 = buildRestartRtpHarness(kind, 65, seq, 40);
      for (const oldArrival of [35, 36, 39, 41, 44, 45, 70]) {
        for (const impaired of [false, true]) {
          const callerPkts = h0
            .baseCaller()
            .map((p, i) => ({
              ...p,
              arrivalMs:
                i === 1
                  ? oldArrival
                  : i === 4 && impaired && kind !== "rtp_loss"
                    ? kind === "rtp_jitter"
                      ? 88
                      : 110
                    : p.arrivalMs,
            }))
            .filter((_, i) => !(impaired && kind === "rtp_loss" && i === 4));
          const expectedOk = impaired && seq !== 1001;
          await verifyBothPaths(
            `round8:old:${kind}:${seq}:${oldArrival}:${impaired}`,
            {
              kind,
              sent: 65,
              seq,
              now: 150,
              faultAtMs: 100,
              callerPkts,
              calleePkts: h0.baseCallee(),
              expectedOk,
              expectedStage: "fault",
              expectedReason: "invalid_fault",
              verifyMedia: true,
              eventAtMs: 40,
            },
          );
        }
      }
    }
  }

  // #4133 round-4: the verified pin fixes RTP nominal time independently of
  // neighboring arrival offsets for both the ack and receipt replay paths.
  {
    const h0 = buildRestartRtpHarness("rtp_loss", 85, 1001);
    const d = h0.baseCallee();
    for (const offset of [0, 4, 5, 6]) {
      for (const [dropIndex, expectedOk] of [
        [4, false],
        [5, true],
      ]) {
        const callerPkts = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs: p.arrivalMs + ([3, 5].includes(i) ? offset : 0),
          }))
          .filter((_, i) => i !== dropIndex);
        await verifyBothPaths(`round4:loss:drop${dropIndex}:offset${offset}`, {
          kind: "rtp_loss",
          sent: 85,
          seq: 1001,
          now: 150,
          faultAtMs: 100,
          callerPkts,
          calleePkts: d,
          expectedOk,
          expectedStage: "fault",
          expectedReason: "invalid_fault",
        });
      }
    }
  }
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    const h0 = buildRestartRtpHarness(kind, 101, 1001);
    const d = h0.baseCallee();
    for (const offset of [0, 1, 2]) {
      const callerPkts = h0.baseCaller().map((p, i) => ({
        ...p,
        arrivalMs:
          i === 5
            ? kind === "rtp_jitter"
              ? 110
              : 130
            : p.arrivalMs + ([0, 2, 3, 4].includes(i) ? offset : 0),
      }));
      await verifyBothPaths(`round4:${kind}:old-c5:offset${offset}`, {
        kind,
        sent: 101,
        seq: 1001,
        now: 150,
        faultAtMs: 120,
        callerPkts,
        calleePkts: d,
        expectedOk: false,
        expectedStage: "fault",
        expectedReason: "invalid_fault",
      });
    }
  }
  {
    const h0 = buildRestartRtpHarness("rtp_loss", 45, 1001);
    const d = h0.baseCallee();
    for (const offset of [0, 1, 2, 3]) {
      for (const voiced of [false, true]) {
        const callerPkts = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs:
              i === 5 ? 115 : p.arrivalMs + ([0, 2].includes(i) ? offset : 0),
            payload:
              !voiced && i >= 6 ? new Uint8Array(160).fill(0xff) : p.payload,
          }))
          .filter((_, i) => i !== 3);
        await verifyBothPaths(
          `round4:recovery:offset${offset}:voiced${voiced}`,
          {
            kind: "rtp_loss",
            sent: 45,
            seq: 1001,
            now: 150,
            faultAtMs: 101,
            callerPkts,
            calleePkts: d,
            expectedOk: voiced,
            expectedStage: "recovery",
            expectedReason: "missing_recovery_proof",
          },
        );
      }
    }
  }

  // Codex PR #4165: an omitted pin must not let shifted arrival offsets
  // move old media past dispatch or recovery; a nearby wrong pin is not a
  // substitute for an independently corroborated trigger clock.
  for (const seq of [undefined, 1001]) {
    const h0 = buildRestartRtpHarness("rtp_loss", 85, seq);
    for (const offset of [0, 4, 5, 6]) {
      for (const dropIndex of [4, 5]) {
        const callerPkts = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs: p.arrivalMs + ([3, 5].includes(i) ? offset : 0),
          }))
          .filter((_, i) => i !== dropIndex);
        await verifyBothPaths(`round5:loss:${seq}:${offset}:${dropIndex}`, {
          kind: "rtp_loss",
          sent: 85,
          seq,
          now: 150,
          faultAtMs: 100,
          callerPkts,
          calleePkts: h0.baseCallee(),
          expectedOk: dropIndex === 5,
          expectedStage: "fault",
          expectedReason: "invalid_fault",
        });
      }
    }
  }
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    for (const seq of [undefined, 1001]) {
      const h0 = buildRestartRtpHarness(kind, 101, seq);
      for (const offset of [0, 1, 2]) {
        const callerPkts = h0.baseCaller().map((p, i) => ({
          ...p,
          arrivalMs:
            i === 5
              ? kind === "rtp_jitter"
                ? 110
                : 130
              : p.arrivalMs + ([0, 2, 3, 4].includes(i) ? offset : 0),
        }));
        await verifyBothPaths(`round5:${kind}:${seq}:${offset}`, {
          kind,
          sent: 101,
          seq,
          now: 150,
          faultAtMs: 120,
          callerPkts,
          calleePkts: h0.baseCallee(),
          expectedOk: false,
          expectedStage: "fault",
          expectedReason: "invalid_fault",
        });
      }
    }
  }
  for (const seq of [undefined, 1001]) {
    const h0 = buildRestartRtpHarness("rtp_loss", 45, seq);
    for (const offset of [0, 1, 2, 3]) {
      for (const voiced of [false, true]) {
        const callerPkts = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs:
              i === 5 ? 115 : p.arrivalMs + ([0, 2].includes(i) ? offset : 0),
            payload:
              !voiced && i >= 6 ? new Uint8Array(160).fill(0xff) : p.payload,
          }))
          .filter((_, i) => i !== 3);
        await verifyBothPaths(`round5:recovery:${seq}:${offset}:${voiced}`, {
          kind: "rtp_loss",
          sent: 45,
          seq,
          now: 150,
          faultAtMs: 101,
          callerPkts,
          calleePkts: h0.baseCallee(),
          expectedOk: voiced,
          expectedStage: "recovery",
          expectedReason: "missing_recovery_proof",
        });
      }
    }
  }
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    const h0 = buildRestartRtpHarness(kind, 85, 1000);
    for (const offset of [0, 1, 2]) {
      const callerPkts = h0
        .baseCaller()
        .map((p, i) => ({
          ...p,
          arrivalMs:
            i === 0
              ? offset
              : i === 4 && kind !== "rtp_loss"
                ? kind === "rtp_jitter"
                  ? 90
                  : 110
                : p.arrivalMs,
        }))
        .filter((_, i) => kind !== "rtp_loss" || i !== 4);
      await verifyBothPaths(`round5:wrong-pin:${kind}:${offset}`, {
        kind,
        sent: 85,
        seq: 1000,
        now: 150,
        faultAtMs: 100,
        callerPkts,
        calleePkts: h0.baseCallee(),
        expectedOk: false,
        expectedStage: "fault",
        expectedReason: "invalid_fault",
      });
    }
  }

  // Nine valid early-neighbor pin controls (18 entrypoint results): actual
  // trigger loss or delayed trigger frame, never a pre-dispatch old frame.
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    const h0 = buildRestartRtpHarness(kind, 20, 1001);
    for (const neighborAt of [39, 40, 41]) {
      const callerPkts = h0
        .baseCaller()
        .map((p, i) => ({
          ...p,
          arrivalMs:
            i === 2
              ? neighborAt
              : i === 1 && kind !== "rtp_loss"
                ? 50
                : p.arrivalMs,
        }))
        .filter((_, i) => kind !== "rtp_loss" || i !== 1);
      await verifyBothPaths(`round4:early:${kind}:${neighborAt}`, {
        kind,
        sent: 20,
        seq: 1001,
        now: 150,
        faultAtMs: 60,
        callerPkts,
        calleePkts: h0.baseCallee(),
        expectedOk: true,
      });
    }
  }

  // Codex PR #4165 0e108f48: event c[1] is 1001@20 in every case.
  // A drifted pre-window or a late pre-dispatch group must not move c[4]
  // into the active window or c[5] beyond the recovery floor.
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    for (const seq of [undefined, 1001]) {
      const h0 = buildRestartRtpHarness(kind, 81, seq);
      for (const delta of [0, 1, 2]) {
        for (const epsilon of [0, -1]) {
          for (const valid of [false, true]) {
            const callerPkts = h0
              .baseCaller()
              .map((p, i) => ({
                ...p,
                arrivalMs:
                  valid && i === 5
                    ? kind === "rtp_loss"
                      ? p.arrivalMs + epsilon
                      : kind === "rtp_jitter"
                        ? 110
                        : 130
                    : !valid && i === 4 && kind !== "rtp_loss"
                      ? kind === "rtp_jitter"
                        ? 90
                        : 110
                      : p.arrivalMs +
                        ([0, 2, 3].includes(i) ? delta : i >= 5 ? epsilon : 0),
              }))
              .filter(
                (_, i) => !(kind === "rtp_loss" && i === (valid ? 5 : 4)),
              );
            await verifyBothPaths(
              `round6:early:${kind}:${seq}:${delta}:${epsilon}:${valid}`,
              {
                kind,
                sent: 81,
                seq,
                now: 150,
                faultAtMs: 100,
                callerPkts,
                calleePkts: h0.baseCallee(),
                expectedOk: valid,
                expectedStage: "fault",
                expectedReason: "invalid_fault",
                verifyMedia: true,
              },
            );
          }
        }
      }
    }
    for (const seq of [1000, undefined, 1001]) {
      const h0 = buildRestartRtpHarness(kind, 85, seq);
      for (const delta of [0, 1, 2]) {
        const callerPkts = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs:
              i === 0
                ? delta
                : [2, 3].includes(i)
                  ? p.arrivalMs + 20
                  : i === 4 && kind !== "rtp_loss"
                    ? kind === "rtp_jitter"
                      ? 90
                      : 110
                    : p.arrivalMs - (i >= 5 ? 1 : 0),
          }))
          .filter((_, i) => kind !== "rtp_loss" || i !== 4);
        await verifyBothPaths(`round6:wrong-clock:${kind}:${seq}:${delta}`, {
          kind,
          sent: 85,
          seq,
          now: 150,
          faultAtMs: 100,
          callerPkts,
          calleePkts: h0.baseCallee(),
          expectedOk: false,
          expectedStage: "fault",
          expectedReason: "invalid_fault",
          verifyMedia: true,
        });
      }
    }
  }
  for (const seq of [undefined, 1001]) {
    const h0 = buildRestartRtpHarness("rtp_loss", 20, seq);
    for (const delta of [0, 1, 2]) {
      for (const voiced of [false, true]) {
        const callerPkts = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs:
              i === 5 ? 115 : p.arrivalMs + ([0, 2].includes(i) ? delta : 0),
            payload:
              !voiced && i >= 6 ? new Uint8Array(160).fill(0xff) : p.payload,
          }))
          .filter((_, i) => i !== 3);
        await verifyBothPaths(`round6:recovery:${seq}:${delta}:${voiced}`, {
          kind: "rtp_loss",
          sent: 20,
          seq,
          now: 150,
          faultAtMs: 100,
          callerPkts,
          calleePkts: h0.baseCallee(),
          expectedOk: voiced,
          expectedStage: "recovery",
          expectedReason: "missing_recovery_proof",
          verifyMedia: true,
        });
      }
    }
  }

  // Codex 6f336bd1: a one-millisecond shift of the event packet must not
  // make a pre-dispatch injury or old recovery audio into new media. Conversely,
  // independently supported near-event clocks must admit post-dispatch loss.
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    for (const seq of [undefined, 1000, 1001]) {
      for (const eventArrival of [20, 21]) {
        const h0 = buildRestartRtpHarness(kind, 85, seq);
        const callerPkts = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs:
              i === 0
                ? 1
                : i === 1
                  ? eventArrival
                  : i === 2 || i === 3
                    ? p.arrivalMs + 20
                    : i === 4 && kind !== "rtp_loss"
                      ? kind === "rtp_jitter"
                        ? 90
                        : 110
                      : p.arrivalMs,
          }))
          .filter((_, i) => kind !== "rtp_loss" || i !== 4);
        await verifyBothPaths(`round7:old:${kind}:${seq}:${eventArrival}`, {
          kind,
          sent: 85,
          seq,
          now: 150,
          faultAtMs: 100,
          callerPkts,
          calleePkts: h0.baseCallee(),
          expectedOk: false,
          expectedStage: "fault",
          expectedReason: "invalid_fault",
          verifyMedia: true,
        });
      }
    }
    for (const seq of [undefined, 1001]) {
      for (const eventArrival of [20, 21]) {
        const h0 = buildRestartRtpHarness(kind, 85, seq);
        const callerPkts = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs: [2, 3, 4].includes(i)
              ? [0, 0, 39, 62, 78][i]
              : i === 1
                ? eventArrival
                : i === 0
                  ? 1
                  : i === 5 && kind !== "rtp_loss"
                    ? kind === "rtp_jitter"
                      ? 110
                      : 130
                    : p.arrivalMs,
          }))
          .filter((_, i) => kind !== "rtp_loss" || i !== 5);
        await verifyBothPaths(`round7:new:${kind}:${seq}:${eventArrival}`, {
          kind,
          sent: 85,
          seq,
          now: 150,
          faultAtMs: 100,
          callerPkts,
          calleePkts: h0.baseCallee(),
          expectedOk: true,
          verifyMedia: true,
        });
      }
    }
  }
  for (const seq of [undefined, 1000, 1001]) {
    const h0 = buildRestartRtpHarness("rtp_loss", 65, seq);
    for (const eventArrival of [20, 21]) {
      for (const voiced of [false, true]) {
        const callerPkts = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs:
              i === 0
                ? 1
                : i === 1
                  ? eventArrival
                  : [2, 3].includes(i)
                    ? p.arrivalMs + 20
                    : i === 5
                      ? 115
                      : p.arrivalMs,
            payload:
              !voiced && i >= 6 ? new Uint8Array(160).fill(0xff) : p.payload,
          }))
          .filter((_, i) => i !== 4);
        await verifyBothPaths(
          `round7:recovery:${seq}:${eventArrival}:${voiced}`,
          {
            kind: "rtp_loss",
            sent: 65,
            seq,
            now: 150,
            faultAtMs: 100,
            callerPkts,
            calleePkts: h0.baseCallee(),
            expectedOk: seq !== 1000 && voiced,
            expectedStage: seq === 1000 ? "fault" : "recovery",
            expectedReason:
              seq === 1000 ? "invalid_fault" : "missing_recovery_proof",
            verifyMedia: true,
          },
        );
      }
    }
  }

  // Six controls bring this round's 37 cases to 74 independent entrypoint
  // results; clean media and an unrelated pin never prove a fault.
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    const h0 = buildRestartRtpHarness(kind, 85, 1001);
    for (const [label, seq, callerPkts] of [
      ["clean", 1001, h0.baseCaller()],
      [
        "wrong-pin",
        500,
        kind === "rtp_loss"
          ? h0.baseCaller().filter((_, i) => i !== 5)
          : h0.baseCaller().map((p, i) => ({
              ...p,
              arrivalMs: i === 5 ? 125 : p.arrivalMs,
            })),
      ],
    ]) {
      await verifyBothPaths(`round4:${kind}:${label}`, {
        kind,
        sent: 85,
        seq,
        now: 150,
        faultAtMs: 85,
        callerPkts,
        calleePkts: h0.baseCallee(),
        expectedOk: false,
        expectedStage: "fault",
        expectedReason: "invalid_fault",
      });
    }
  }

  // #1: post-window tail shift (+0/+4/+5) cannot flip pre-dispatch c[4] 80 -> 110 ms
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    const h0 = buildRestartRtpHarness(kind, 85, 1001);
    const d = h0.baseCallee(15);
    for (const tailShift of [0, 4, 5]) {
      const cBad = h0.baseCaller(15).map((p, i) => ({
        ...p,
        arrivalMs: (i === 4 ? 110 : p.arrivalMs) + (i >= 8 ? tailShift : 0),
      }));
      await verifyBothPaths(`#1:${kind}:c4=110:tail+${tailShift}`, {
        kind,
        sent: 85,
        seq: 1001,
        now: 320,
        faultAtMs: 85,
        callerPkts: cBad,
        calleePkts: d,
        expectedOk: false,
        expectedStage: "fault",
        expectedReason: "invalid_fault",
      });
      const cGood = h0.baseCaller(15).map((p, i) => ({
        ...p,
        arrivalMs: (i === 5 ? 125 : p.arrivalMs) + (i >= 8 ? tailShift : 0),
      }));
      await verifyBothPaths(`#1:${kind}:c5=125:tail+${tailShift}`, {
        kind,
        sent: 85,
        seq: 1001,
        now: 320,
        faultAtMs: 85,
        callerPkts: cGood,
        calleePkts: d,
        expectedOk: true,
      });
    }
  }

  // #2: pre-trigger offset +1 cannot rehabilitate pulse-then-step silence
  {
    const h0 = buildRestartRtpHarness("rtp_jitter", 40, 1001);
    const d = h0.baseCallee();
    for (const offset of [0, 1]) {
      const mk = (silent) =>
        h0.baseCaller().map((p, i) => ({
          ...p,
          arrivalMs:
            p.arrivalMs + (i === 1 ? offset : 0) + (i === 2 || i >= 4 ? 8 : 0),
          payload:
            silent && i >= 5
              ? new Uint8Array(160).fill(0xff)
              : new Uint8Array(p.payload),
        }));
      await verifyBothPaths(`#2:silent:preOffset=${offset}`, {
        kind: "rtp_jitter",
        sent: 40,
        seq: 1001,
        now: 150,
        faultAtMs: 60,
        callerPkts: mk(true),
        calleePkts: d,
        expectedOk: false,
        expectedStage: "recovery",
        expectedReason: "missing_recovery_proof",
      });
      await verifyBothPaths(`#2:voiced:preOffset=${offset}`, {
        kind: "rtp_jitter",
        sent: 40,
        seq: 1001,
        now: 150,
        faultAtMs: 60,
        callerPkts: mk(false),
        calleePkts: d,
        expectedOk: true,
      });
    }
  }

  // #3: rtp_loss delayed old audio frame c[5] 100 -> 115 ms cannot mask silent recovery
  {
    const h0 = buildRestartRtpHarness("rtp_loss", 45, 1001);
    const d = h0.baseCallee();
    for (const [label, delay, silent, expectedOk] of [
      ["undelayed_silent", false, true, false],
      ["delayed_silent", true, true, false],
      ["undelayed_voiced", false, false, true],
      ["delayed_voiced", true, false, true],
    ]) {
      const callerPkts = h0
        .baseCaller()
        .map((p, i) => ({
          ...p,
          arrivalMs: delay && i === 5 ? 115 : p.arrivalMs,
          payload:
            silent && (i === 6 || i === 7)
              ? new Uint8Array(160).fill(0xff)
              : new Uint8Array(p.payload),
        }))
        .filter((_, i) => i !== 3);
      await verifyBothPaths(`#3:${label}`, {
        kind: "rtp_loss",
        sent: 45,
        seq: 1001,
        now: 150,
        faultAtMs: 110,
        callerPkts,
        calleePkts: d,
        expectedOk,
        expectedStage: "recovery",
        expectedReason: "missing_recovery_proof",
      });
    }
  }

  // Codex 2b715dd5: a damaged predecessor must not veto a missing pinned
  // trigger whose independent pre-window and later packets agree on its clock.
  {
    const h0 = buildRestartRtpHarness("rtp_loss", 40, 1002, 40);
    const callerPkts = h0
      .baseCaller()
      .map((p, i) => ({ ...p, arrivalMs: i === 1 ? 41 : p.arrivalMs }))
      .filter((p) => p.sequenceNumber !== 1002);
    await verifyBothPaths("round9:lost-trigger:late-predecessor", {
      kind: "rtp_loss",
      sent: 40,
      seq: 1002,
      now: 150,
      faultAtMs: 60,
      callerPkts,
      calleePkts: h0.baseCallee(),
      expectedOk: true,
      verifyMedia: true,
      eventAtMs: 40,
    });
  }

  // Same-window independent sequence witnesses, including when the pinned
  // trigger is missing/late and the nearest older/newer packet is impaired.
  // The clean controls must not allow a late old frame to prove a fault.
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    for (const seq of [undefined, 1002, 1001]) {
      const h0 = buildRestartRtpHarness(kind, 40, seq, 40);
      const base = h0.baseCaller();
      const check = async (label, packets, impaired) => {
        const expectedOk = impaired && seq !== 1001;
        await verifyBothPaths(`round9:${kind}:${seq}:${label}`, {
          kind,
          sent: 40,
          seq,
          now: 150,
          faultAtMs: 60,
          callerPkts: packets,
          calleePkts: h0.baseCallee(),
          expectedOk,
          expectedStage: "fault",
          expectedReason: "invalid_fault",
          verifyMedia: true,
          eventAtMs: 40,
        });
      };
      for (const arrival of [null, 20, 39, 40, 41, 45, 70, 145]) {
        const packets = base
          .map((p, i) => ({
            ...p,
            arrivalMs:
              i === 1 && arrival !== null
                ? arrival
                : i === 2 && kind !== "rtp_loss"
                  ? 70
                  : p.arrivalMs,
          }))
          .filter((_, i) => i !== 2 || kind !== "rtp_loss")
          .filter((p) => arrival !== null || p.sequenceNumber !== 1001);
        await check(`pre=${arrival}`, packets, true);
      }
      for (const arrival of [60, 79, 80, 81, 95]) {
        const packets = base
          .map((p, i) => ({
            ...p,
            arrivalMs:
              i === 3
                ? arrival
                : i === 2 && kind !== "rtp_loss"
                  ? 90
                  : p.arrivalMs,
          }))
          .filter((_, i) => i !== 2 || kind !== "rtp_loss");
        await check(`succ=${arrival}`, packets, true);
      }
      for (const arrival of [20, 39, 40, 41, 45, 70, 145]) {
        await check(
          `clean-pre=${arrival}`,
          base.map((p, i) => ({
            ...p,
            arrivalMs: i === 1 ? arrival : p.arrivalMs,
          })),
          false,
        );
      }
    }
  }

  // Codex c8fede4: the immediately following sequence may arrive after the
  // fault window, while a still-higher sequence already proves advancement
  // inside it. Count every genuinely absent sequence before judging recovery.
  for (const seq of [undefined, 1002, 1001]) {
    const h0 = buildRestartRtpHarness("rtp_loss", 40, seq, 40);
    const d = h0.baseCallee();
    for (const arrival of [120, 139, 140, 141, 145, 150, null]) {
      for (const silent of [true, false]) {
        const doubleGap = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs: i === 6 && arrival !== null ? arrival : p.arrivalMs,
            payload:
              silent && i >= 6
                ? new Uint8Array(160).fill(0xff)
                : new Uint8Array(p.payload),
          }))
          .filter(
            (_, i) => i !== 2 && i !== 5 && (arrival !== null || i !== 6),
          );
        const expectedOk = seq !== 1001 && !silent;
        await verifyBothPaths(
          `round10:double-gap:${seq}:${arrival}:${silent}`,
          {
            kind: "rtp_loss",
            sent: 40,
            seq,
            now: 150,
            faultAtMs: 60,
            callerPkts: doubleGap,
            calleePkts: d,
            expectedOk,
            expectedStage: seq === 1001 ? "fault" : "recovery",
            expectedReason:
              seq === 1001 ? "invalid_fault" : "missing_recovery_proof",
            expectedMediaReason:
              seq === 1001 ? "unverified_rtp_fault" : "silent_recovery_audio",
            expectedActiveLostCount:
              seq === 1001 ? undefined : arrival === null ? 3 : 2,
            verifyMedia: true,
            eventAtMs: 40,
          },
        );
      }
    }
    for (const arrival of [140, 141]) {
      for (const reported of [1, 2]) {
        const doubleGap = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs: i === 6 ? arrival : p.arrivalMs,
          }))
          .filter((_, i) => i !== 2 && i !== 5);
        await verifyBothPaths(
          `round10:reported:${seq}:${arrival}:${reported}`,
          {
            kind: "rtp_loss",
            sent: 40,
            seq,
            now: 150,
            faultAtMs: 60,
            callerPkts: doubleGap,
            calleePkts: d,
            faultExtra: { lostPacketCount: reported },
            expectedOk: seq !== 1001 && reported === 2,
            expectedStage: "fault",
            expectedReason: "invalid_fault",
            expectedMediaReason:
              seq === 1001
                ? "unverified_rtp_fault"
                : "self_reported_metric_mismatch",
            verifyMedia: true,
            eventAtMs: 40,
          },
        );
      }
    }
    // A late gap-fill is not missing at all; a higher sequence only seen
    // outside the cutoff does not prove the second gap happened in-window.
    if (seq !== 1001) {
      for (const [label, arrival5, arrival6, arrival7, expectedCount] of [
        ["late-fill", 145, 120, 140, 1],
        ["late-advance", null, 145, 150, 1],
      ]) {
        const packets = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs:
              i === 5 && arrival5 !== null
                ? arrival5
                : i === 6
                  ? arrival6
                  : i === 7
                    ? arrival7
                    : p.arrivalMs,
          }))
          .filter((_, i) => i !== 2 && (arrival5 !== null || i !== 5));
        await verifyBothPaths(`round10:${label}:${seq}`, {
          kind: "rtp_loss",
          sent: 40,
          seq,
          now: 150,
          faultAtMs: 60,
          callerPkts: packets,
          calleePkts: d,
          expectedOk: true,
          expectedActiveLostCount: expectedCount,
          expectedFullLostCount: label === "late-advance" ? 2 : 1,
          verifyMedia: true,
          eventAtMs: 40,
        });
        await verifyBothPaths(`round10:${label}:wrong-count:${seq}`, {
          kind: "rtp_loss",
          sent: 40,
          seq,
          now: 150,
          faultAtMs: 60,
          callerPkts: packets,
          calleePkts: d,
          faultExtra: { lostPacketCount: 2 },
          expectedOk: false,
          expectedStage: "fault",
          expectedReason: "invalid_fault",
          expectedMediaReason: "self_reported_metric_mismatch",
          verifyMedia: true,
          eventAtMs: 40,
        });
      }
    }
    for (const arrival of [60, 95, 139, 140, 141, 145, 150, null]) {
      for (const missingTrigger of [true, false]) {
        const singleGap = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs: i === 3 && arrival !== null ? arrival : p.arrivalMs,
          }))
          .filter(
            (_, i) =>
              (!missingTrigger || i !== 2) && (arrival !== null || i !== 3),
          );
        const expectedOk = seq !== 1001 && (missingTrigger || arrival === null);
        await verifyBothPaths(
          `round10:single-gap:${seq}:${arrival}:${missingTrigger}`,
          {
            kind: "rtp_loss",
            sent: 40,
            seq,
            now: 150,
            faultAtMs: 60,
            callerPkts: singleGap,
            calleePkts: d,
            expectedOk,
            expectedStage: "fault",
            expectedReason: "invalid_fault",
            verifyMedia: true,
            eventAtMs: 40,
          },
        );
      }
    }
  }

  // Delayed/reordered packets still use their actual active-window arrival;
  // do not treat an impairment at the recovery instant as already recovered.
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    for (const seq of [undefined, 1002, 1001]) {
      const h0 = buildRestartRtpHarness(kind, 40, seq, 40);
      for (const arrival of [139, 140, 141, 145, 150, null]) {
        const packets = h0
          .baseCaller()
          .map((p, i) => ({
            ...p,
            arrivalMs:
              i === 2
                ? 90
                : i === 3 && arrival !== null
                  ? arrival
                  : p.arrivalMs,
          }))
          .filter((_, i) => arrival !== null || i !== 3);
        const expectedOk = seq !== 1001 && arrival !== 140;
        const expectedStage = seq === 1001 ? "fault" : "recovery";
        await verifyBothPaths(`round10:${kind}:${seq}:${arrival}`, {
          kind,
          sent: 40,
          seq,
          now: 150,
          faultAtMs: 60,
          callerPkts: packets,
          calleePkts: h0.baseCallee(),
          expectedOk,
          expectedStage,
          expectedReason:
            expectedStage === "fault"
              ? "invalid_fault"
              : "missing_recovery_proof",
          expectedMediaReason:
            expectedStage === "fault"
              ? "unverified_rtp_fault"
              : "missing_recovery_audio",
          verifyMedia: true,
          eventAtMs: 40,
        });
      }
    }
  }
});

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

function buildRestartConversationHarness(kind, sentAtMs = 45, planExtra = {}) {
  const scope = {
    callIdHash: "a".repeat(64),
    sessionIdHash: "b".repeat(64),
    generation: 3,
    operationRef: "operation",
  };
  const channelIdHash = "4".repeat(64);
  const oldId = "3".repeat(64);
  const oldGen = 7;
  const newId = "9".repeat(64);
  const newGen = 8;
  const trigger = scheduleFaults(
    {
      ...scope,
      channelIdHash,
      seed: `restart-conv-${kind}-${sentAtMs}`,
      startedAtMs: 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 120,
      cleanupTimeoutMs: 20,
      faults: [kind],
      handoff: null,
      ...planExtra,
    },
    [
      {
        ...scope,
        type: "assistant_audio_started",
        eventId: `conv-${kind}`,
        channelIdHash,
        playbackIdHash: oldId,
        playbackGeneration: oldGen,
        atMs: 20,
      },
    ],
    20,
  )[0];
  let atMs = sentAtMs;
  const store = createOfflineFaultStore(() => atMs);
  const calls = [];
  const send = (inject) => {
    const ledger = createFaultExecutionLedger(store);
    const boundary = (snapshot, claim) => {
      calls.push(claim);
      return inject ? inject(snapshot, claim) : "ack";
    };
    return executeFault(
      ledger,
      "run",
      trigger,
      { [kind]: boundary },
      () => atMs,
    );
  };
  const booking = {
    action: "create_owned_order",
    intentId: "intent",
    operationRef: trigger.operationRef,
    confirmationId: "confirmation",
    proposalVersion: 2,
    draftVersion: 1,
    receiptId: "receipt",
    receiptVersion: 1,
    orderId: "order",
    orderVersion: 1,
    dispatchWorkId: "dispatch",
    qualificationSha256: "3".repeat(64),
    requirementsSha256: "4".repeat(64),
    callState: "awaiting_dispatch",
    hangup: null,
  };
  const silence = () => new Uint8Array(160).fill(0xff);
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
  const times = [0, 20, 40, 60, 80, 100];
  const makeCapture = ({ faultEventMs = 60, recoverySpeechMs = 100 } = {}) => {
    const oldFrames = times.map((_, idx) =>
      sineMuLawPayload(440, idx * 160, 10000),
    );
    const newFrames = times.map((_, idx) =>
      sineMuLawPayload(660, idx * 160, 10000),
    );
    const callerWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
    const callee = times.map((ms, idx) =>
      mk(
        "callee",
        2222,
        idx,
        ms,
        kind === "barge_in" && ms > faultEventMs
          ? newFrames[idx]
          : oldFrames[idx],
        {
          attribution: {
            callIdHash: scope.callIdHash,
            playbackIdHash:
              kind === "barge_in" && ms > faultEventMs ? newId : oldId,
            playbackGeneration:
              kind === "barge_in" && ms > faultEventMs ? newGen : oldGen,
          },
        },
      ),
    );
    const caller = times.map((ms, idx) => {
      if (ms === faultEventMs) {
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
      if (kind === "echo" && ms === recoverySpeechMs) {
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
    return {
      callIdHash: scope.callIdHash,
      sessionIdHash: scope.sessionIdHash,
      generation: scope.generation,
      channelIdHash,
      packets: [...caller, ...callee].sort(
        (a, b) =>
          a.arrivalMs - b.arrivalMs ||
          (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
      ),
    };
  };
  const makeObserved = (
    capture,
    { faultAtMs = 65, recoveryAtMs = 100, cleanupAtMs = 110 } = {},
  ) => ({
    confirmation: {
      ...scope,
      confirmationId: booking.confirmationId,
      proposalVersion: booking.proposalVersion,
      decision: "confirm",
      playbackGeneration: oldGen,
      atMs: 13,
      expiresMs: 19,
    },
    before: { ...scope, atMs: 20, playbackGeneration: oldGen, booking },
    fault: {
      ...scope,
      atMs: faultAtMs,
      triggerId: trigger.triggerId,
      ...(kind === "barge_in"
        ? { type: "barge_in", assistantPlaying: true, outputCleared: true }
        : { type: "echo_observed", echoFiltered: true }),
    },
    recovery: {
      ...scope,
      type: "audio_resumed",
      triggerId: trigger.triggerId,
      atMs: recoveryAtMs,
      echoAssessment: "checked_non_echo",
      receivedFrameCount: 2,
      ...(kind === "barge_in"
        ? { playbackIdHash: newId, playbackGeneration: newGen }
        : {}),
      booking: structuredClone(booking),
      commands: [
        {
          callIdHash: scope.callIdHash,
          commandId: booking.receiptId,
          intentId: booking.intentId,
          action: booking.action,
          status: "succeeded",
          orderId: booking.orderId,
          resultVersion: booking.receiptVersion,
        },
      ],
      durableCommitCount: 1,
      unexpectedWrites: 0,
      handoff: null,
    },
    cleanup: {
      callIdHash: scope.callIdHash,
      atMs: cleanupAtMs,
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
    },
    ...(capture !== undefined ? { mediaCapture: capture } : {}),
  });
  return {
    trigger,
    store,
    calls,
    send,
    booking,
    makeCapture,
    makeObserved,
    advance: (now) => {
      atMs = now;
    },
  };
}

for (const kind of ["barge_in", "echo"]) {
  test(`restart reconciliation enforces bidirectional capture and sent dispatchedAtMs lower bound for ${kind}`, async () => {
    const h = buildRestartConversationHarness(kind, 45);
    const first = h.send(() =>
      Promise.reject(new FaultExecutionUnknown("lost")),
    );
    await first.promise;
    const row = h.store.rows.get(first.key);
    const setReceipt = (observed, nowMs = 120) => {
      h.advance(nowMs);
      row.receipt = {
        status: "succeeded",
        key: first.key,
        claimId: row.claimId,
        trigger: h.trigger,
        dispatchedAtMs: 45,
        settledAtMs: nowMs,
        booking: h.booking,
        observed,
      };
    };

    const validCapture = h.makeCapture({ faultEventMs: 60 });

    // Hand-filled receipt without mediaCapture stays unknown
    setReceipt(h.makeObserved(undefined));
    assert.equal((await h.send().promise).ok, false);

    // Missing echo/speech observations stay unknown
    const plainCapture = structuredClone(validCapture);
    for (const p of plainCapture.packets) {
      if (p.direction === "caller") delete p.speech;
    }
    setReceipt(h.makeObserved(plainCapture));
    assert.equal((await h.send().promise).ok, false);

    // Measured barge-in / echo before sent dispatchedAtMs stays unknown
    setReceipt(
      h.makeObserved(h.makeCapture({ faultEventMs: 40 }), { faultAtMs: 65 }),
    );
    assert.equal((await h.send().promise).ok, false);

    // fault.atMs before sent dispatchedAtMs stays unknown
    setReceipt(h.makeObserved(validCapture, { faultAtMs: 44 }));
    assert.equal((await h.send().promise).ok, false);

    // Silent recovery stays unknown
    const silentCap = structuredClone(validCapture);
    for (const p of silentCap.packets) {
      if (p.direction === "callee" && p.arrivalMs > 65) p.payload.fill(0xff);
    }
    setReceipt(h.makeObserved(silentCap));
    assert.equal((await h.send().promise).ok, false);

    // Residual echo in recovery stays unknown
    const echoCap = structuredClone(validCapture);
    const recCaller = echoCap.packets.find(
      (p) => p.direction === "caller" && p.arrivalMs === 80,
    );
    recCaller.payload = echoCap.packets
      .find((p) => p.direction === "callee" && p.arrivalMs === 20)
      .payload.slice();
    recCaller.speech = {
      speechCandidate: true,
      echoChecked: true,
      likelyEcho: true,
    };
    setReceipt(h.makeObserved(echoCap));
    assert.equal((await h.send().promise).ok, false);

    // Cross-call splice stays unknown
    const crossCap = structuredClone(validCapture);
    crossCap.packets[0].callIdHash = "c".repeat(64);
    setReceipt(h.makeObserved(crossCap));
    assert.equal((await h.send().promise).ok, false);

    // Expired recovery stays unknown
    setReceipt(
      h.makeObserved(validCapture, { recoveryAtMs: 140, cleanupAtMs: 145 }),
      150,
    );
    assert.equal((await h.send().promise).ok, false);

    // Valid bidirectional capture succeeds after restart without redispatch
    setReceipt(h.makeObserved(validCapture), 120);
    const reconciled = await h.send().promise;
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.status, "succeeded");
    assert.equal(h.calls.length, 1);
  });
}

test("PR #4181 rework: all three formal entry points enforce findings 1-5 with deterministic replay", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const oldId = "3".repeat(64);
  const oldGen = 7;
  const newId = "9".repeat(64);
  const newGen = 8;
  const thirdId = "7".repeat(64);
  const callIdHash = "a".repeat(64);
  const sortCap = (cap) => {
    cap.packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  };

  async function runCase(label, kind, mutateCap, opts = {}) {
    // Entry 1 & 2: assessRecovery -> assessExecutedRecovery
    const execH = buildRestartConversationHarness(kind, 45);
    const execRecord = await execH.send().promise;
    assert.equal(execRecord.status, "succeeded", label);
    assert.equal(execH.calls.length, 1, label);

    // Entry 3: independent lost-reply restart reconcileFault
    const restartH = buildRestartConversationHarness(kind, 45);
    const first = restartH.send(() =>
      Promise.reject(new FaultExecutionUnknown("lost")),
    );
    await first.promise;
    const row = restartH.store.rows.get(first.key);

    const cap = execH.makeCapture({ faultEventMs: 60 });
    if (kind === "echo") {
      const c = byDir(cap, "caller");
      c[3].speech = {
        ...c[3].speech,
        referencePlaybackIdHash: oldId,
        referencePlaybackGeneration: oldGen,
      };
      c[5].speech = {
        ...c[5].speech,
        referencePlaybackIdHash: oldId,
        referencePlaybackGeneration: oldGen,
      };
    }
    if (mutateCap) mutateCap(cap);

    const observed = execH.makeObserved(cap, {
      faultAtMs: opts.faultAtMs ?? 65,
      recoveryAtMs: 100,
      cleanupAtMs: 110,
    });
    if (opts.recoveryExtra) {
      Object.assign(observed.recovery, opts.recoveryExtra);
    }

    const rPolicy = assessRecovery(
      execH.trigger,
      observed,
      120,
      {},
      {
        dispatchedAtMs: 45,
      },
    );
    const rExec = assessExecutedRecovery(
      execRecord,
      execH.trigger,
      observed,
      120,
      {},
    );
    restartH.advance(120);
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger: restartH.trigger,
      dispatchedAtMs: 45,
      settledAtMs: 120,
      booking: restartH.booking,
      observed,
    };
    const rRestart = await restartH.send(() => "never").promise;
    assert.equal(restartH.calls.length, 1, label);
    // Replay determinism check on policy entry
    assert.deepEqual(
      assessRecovery(execH.trigger, observed, 120, {}, { dispatchedAtMs: 45 }),
      rPolicy,
      label,
    );
    return { rPolicy, rExec, rRestart };
  }

  for (const [label, mutate, expectStage = "recovery", expectRecMs = 80] of [
    [
      "F1a_echo_wrong_gen",
      (cap) => {
        byDir(cap, "caller")[5].speech.referencePlaybackGeneration = newGen;
      },
    ],
    [
      "F1b_echo_third_999",
      (cap) => {
        const c = byDir(cap, "caller");
        c[5].speech.referencePlaybackIdHash = thirdId;
        c[5].speech.referencePlaybackGeneration = 999;
      },
    ],
    [
      "F1c_echo_future_at_100",
      (cap) => {
        byDir(cap, "callee")[5].attribution = {
          callIdHash,
          playbackIdHash: newId,
          playbackGeneration: newGen,
        };
        const c = byDir(cap, "caller");
        c[4].payload = sineMuLawPayload(1100, 4 * 160, 12000);
        c[4].speech = {
          speechCandidate: true,
          echoChecked: true,
          likelyEcho: false,
          referencePlaybackIdHash: newId,
          referencePlaybackGeneration: newGen,
        };
      },
    ],
    [
      "F1d_echo_8_to_7",
      (cap) => {
        byDir(cap, "callee")[3].attribution = {
          callIdHash,
          playbackIdHash: newId,
          playbackGeneration: newGen,
        };
      },
    ],
    [
      "F2a_echo_c5_eq_c3",
      (cap) => {
        const c = byDir(cap, "caller");
        c[5].payload = c[3].payload.slice();
      },
    ],
    [
      "F2b_echo_c3_eq_c5",
      (cap) => {
        const c = byDir(cap, "caller");
        c[3].payload = c[5].payload.slice();
      },
      "fault",
      null,
    ],
    [
      "F5_echo_delete_recovery_speech",
      (cap) => {
        delete byDir(cap, "caller")[5].speech;
      },
    ],
  ]) {
    const { rPolicy, rExec, rRestart } = await runCase(label, "echo", mutate);
    const expectReason =
      expectStage === "fault" ? "invalid_fault" : "missing_recovery_proof";
    for (const r of [rPolicy, rExec]) {
      assert.equal(r.ok, false, label);
      assert.equal(r.firstFailedStage, expectStage, label);
      assert.equal(r.reason, expectReason, label);
      assert.equal(r.recoveryMs, expectRecMs, label);
      assert.equal(r.cleanup, "clean", label);
    }
    assert.equal(rRestart.ok, false, label);
    assert.equal(rRestart.status, "unknown", label);
    assert.equal(rRestart.reason, expectReason, label);
  }

  // F3: barge_in reordered pre-dispatch frame
  {
    const { rPolicy, rExec, rRestart } = await runCase(
      "F3_barge_in_reordered_pre_dispatch",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        c[3].arrivalMs = 52;
        c[4].arrivalMs = 40;
        sortCap(cap);
      },
      { faultAtMs: 55 },
    );
    for (const r of [rPolicy, rExec]) {
      assert.equal(r.ok, false);
      assert.equal(r.firstFailedStage, "fault");
      assert.equal(r.reason, "fault_before_dispatch");
      assert.equal(r.cleanup, "clean");
    }
    assert.equal(rRestart.ok, false);
    assert.equal(rRestart.status, "unknown");
    assert.equal(rRestart.reason, "fault_before_dispatch");
  }

  // F4: barge_in unchecked recovery speech
  {
    const { rPolicy, rExec, rRestart } = await runCase(
      "F4_barge_in_unchecked_recovery_speech",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        c[4].payload = byDir(cap, "callee")[1].payload.slice();
        c[4].speech = {
          speechCandidate: true,
          echoChecked: false,
          likelyEcho: false,
        };
      },
    );
    for (const r of [rPolicy, rExec]) {
      assert.equal(r.ok, false);
      assert.equal(r.lastSuccessfulStage, "fault");
      assert.equal(r.firstFailedStage, "recovery");
      assert.equal(r.reason, "missing_recovery_proof");
      assert.equal(r.recoveryMs, 80);
      assert.equal(r.cleanup, "clean");
    }
    assert.equal(rRestart.ok, false);
    assert.equal(rRestart.status, "unknown");
    assert.equal(rRestart.reason, "missing_recovery_proof");
  }

  // Positive control 1: echo clean 7 -> 8 transition with explicit recovery reference
  {
    const { rPolicy, rExec, rRestart } = await runCase(
      "CTRL_echo_clean_7_to_8",
      "echo",
      (cap) => {
        for (const p of byDir(cap, "callee")) {
          if (p.arrivalMs >= 80) {
            p.attribution = {
              callIdHash,
              playbackIdHash: newId,
              playbackGeneration: newGen,
            };
          }
        }
        byDir(cap, "caller")[5].speech = {
          ...byDir(cap, "caller")[5].speech,
          referencePlaybackIdHash: newId,
          referencePlaybackGeneration: newGen,
        };
      },
      { recoveryExtra: { playbackIdHash: newId, playbackGeneration: newGen } },
    );
    assert.equal(rPolicy.ok, true);
    assert.equal(rExec.ok, true);
    assert.equal(rRestart.ok, true);
    assert.equal(rRestart.status, "succeeded");
  }

  // Positive control 2: barge_in onset echoChecked=false with verified recovery
  {
    const { rPolicy, rExec, rRestart } = await runCase(
      "CTRL_barge_in_onset_unchecked",
      "barge_in",
      (cap) => {
        byDir(cap, "caller")[3].speech.echoChecked = false;
      },
    );
    assert.equal(rPolicy.ok, true);
    assert.equal(rExec.ok, true);
    assert.equal(rRestart.ok, true);
    assert.equal(rRestart.status, "succeeded");
  }

  // Round-2 findings #1-#5 across all three formal entry points
  for (const [label, kind, mutate, opts, expectStage, expectRecMs] of [
    [
      "R2_1a_echo_c5_eq_c3_signflip",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        c[5].payload = c[3].payload.slice();
        c[5].payload[40] ^= 128;
      },
      {},
      "recovery",
      80,
    ],
    [
      "R2_1b_echo_c3_eq_c5_signflip",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        c[3].payload = c[5].payload.slice();
        c[3].payload[0] ^= 128;
      },
      {},
      "fault",
      null,
    ],
    [
      "R2_1c_echo_c3_sine900",
      "echo",
      (cap) => {
        byDir(cap, "caller")[3].payload = sineMuLawPayload(900);
      },
      {},
      "fault",
      null,
    ],
    [
      "R2_1d_echo_c5_const_0x35",
      "echo",
      (cap) => {
        byDir(cap, "caller")[5].payload.fill(0x35);
      },
      {},
      "recovery",
      80,
    ],
    [
      "R2_1e_echo_all_d_const_0x41",
      "echo",
      (cap) => {
        for (const p of byDir(cap, "callee")) p.payload.fill(0x41);
      },
      {},
      "fault",
      null,
    ],
    [
      "R2_2_echo_cross_gen_splice",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        const d = byDir(cap, "callee");
        const tmpS = c[5].speech;
        const tmpP = c[5].payload;
        c[5].speech = c[4].speech;
        c[5].payload = c[4].payload;
        c[4].speech = tmpS;
        c[4].payload = tmpP;
        d[4].payload.fill(0xff);
        d[5].attribution = {
          callIdHash,
          playbackIdHash: newId,
          playbackGeneration: newGen,
        };
        d[5].payload = sineMuLawPayload(660);
      },
      {
        recoveryExtra: {
          playbackIdHash: newId,
          playbackGeneration: newGen,
          receivedFrameCount: 1,
        },
      },
      "recovery",
      80,
    ],
    [
      "R2_3a_barge_in_onset_third_999",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        c[3].speech.referencePlaybackIdHash = thirdId;
        c[3].speech.referencePlaybackGeneration = 999;
      },
      {},
      "fault",
      null,
    ],
    [
      "R2_3b_barge_in_swap_d3_d4_seq_ts",
      "barge_in",
      (cap) => {
        const d = byDir(cap, "callee");
        [d[3].sequenceNumber, d[4].sequenceNumber] = [
          d[4].sequenceNumber,
          d[3].sequenceNumber,
        ];
        [d[3].timestamp, d[4].timestamp] = [d[4].timestamp, d[3].timestamp];
      },
      { recoveryExtra: { receivedFrameCount: 1 } },
      "fault",
      null,
    ],
    [
      "R2_4a_barge_in_callee_echo_caller",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        for (const p of byDir(cap, "callee").slice(4)) {
          p.payload = c[3].payload.slice();
        }
      },
      {},
      "recovery",
      80,
    ],
    [
      "R2_4b_barge_in_unchecked_onset_echo",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        c[3].payload = byDir(cap, "callee")[1].payload.slice();
        c[3].speech.echoChecked = false;
      },
      {},
      "fault",
      null,
    ],
    [
      "R2_5a_barge_in_del_c4_speech",
      "barge_in",
      (cap) => {
        delete byDir(cap, "caller")[4].speech;
      },
      {},
      "recovery",
      80,
    ],
    [
      "R2_5b_barge_in_checked_onset_echo",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        c[3].payload = byDir(cap, "callee")[1].payload.slice();
      },
      {},
      "fault",
      null,
    ],
  ]) {
    const { rPolicy, rExec, rRestart } = await runCase(
      label,
      kind,
      mutate,
      opts,
    );
    const expectReason =
      expectStage === "fault" ? "invalid_fault" : "missing_recovery_proof";
    for (const r of [rPolicy, rExec]) {
      assert.equal(r.ok, false, label);
      assert.equal(r.firstFailedStage, expectStage, label);
      assert.equal(r.reason, expectReason, label);
      assert.equal(r.recoveryMs, expectRecMs, label);
      assert.equal(r.cleanup, "clean", label);
    }
    assert.equal(rRestart.ok, false, label);
    assert.equal(rRestart.status, "unknown", label);
    assert.equal(rRestart.reason, expectReason, label);
  }

  // Positive control 3: barge_in same-generation reordering in OLD/7 stays accepted across all 3 entry points
  {
    const { rPolicy, rExec, rRestart } = await runCase(
      "CTRL_barge_in_same_gen_reorder",
      "barge_in",
      (cap) => {
        const d = byDir(cap, "callee");
        [d[0].sequenceNumber, d[1].sequenceNumber] = [
          d[1].sequenceNumber,
          d[0].sequenceNumber,
        ];
        [d[0].timestamp, d[1].timestamp] = [d[1].timestamp, d[0].timestamp];
      },
    );
    assert.equal(rPolicy.ok, true);
    assert.equal(rExec.ok, true);
    assert.equal(rRestart.ok, true);
    assert.equal(rRestart.status, "succeeded");
  }

  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );

  // Round-3 #1-#4 positive controls across all three formal entry points
  for (const [label, kind, mutate] of [
    [
      "R3_1_ctrl_prior_gen_valid",
      "echo",
      (cap) => {
        const d = byDir(cap, "callee");
        const c = byDir(cap, "caller");
        d[0].attribution = {
          callIdHash,
          playbackIdHash: thirdId,
          playbackGeneration: 6,
        };
        d[0].payload = sineMuLawPayload(900);
        c[3].speech = {
          ...c[3].speech,
          referencePlaybackIdHash: oldId,
          referencePlaybackGeneration: oldGen,
        };
      },
    ],
    [
      "R3_2_ctrl_echo_low_vol",
      "echo",
      (cap) => {
        byDir(cap, "caller")[4].payload = sineMuLawPayload(440, 4 * 160, 200);
      },
    ],
    [
      "R3_2_ctrl_barge_in_low_vol",
      "barge_in",
      (cap) => {
        byDir(cap, "caller")[4].payload = sineMuLawPayload(440, 4 * 160, 200);
      },
    ],
    [
      "R3_3_ctrl_echo_legit_reorder",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        [c[3].sequenceNumber, c[4].sequenceNumber] = [
          c[4].sequenceNumber,
          c[3].sequenceNumber,
        ];
        [c[3].timestamp, c[4].timestamp] = [c[4].timestamp, c[3].timestamp];
      },
    ],
    [
      "R3_3_ctrl_barge_in_legit_reorder",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        [c[3].sequenceNumber, c[4].sequenceNumber] = [
          c[4].sequenceNumber,
          c[3].sequenceNumber,
        ];
        [c[3].timestamp, c[4].timestamp] = [c[4].timestamp, c[3].timestamp];
      },
    ],
  ]) {
    const { rPolicy, rExec, rRestart } = await runCase(label, kind, mutate);
    assert.equal(rPolicy.ok, true, label);
    assert.equal(rExec.ok, true, label);
    assert.equal(rRestart.ok, true, label);
    assert.equal(rRestart.status, "succeeded", label);
  }

  // Round-3 #1-#4 negative cases across all three formal entry points
  for (const [label, kind, mutate, opts, expectStage, expectRecMs] of [
    [
      "R3_1_echo_prior_gen_only",
      "echo",
      (cap) => {
        const d = byDir(cap, "callee");
        const c = byDir(cap, "caller");
        d[0].attribution = {
          callIdHash,
          playbackIdHash: thirdId,
          playbackGeneration: 6,
        };
        d[0].payload = sineMuLawPayload(900);
        c[3].payload = d[0].payload.slice();
        c[3].speech = {
          ...c[3].speech,
          referencePlaybackIdHash: oldId,
          referencePlaybackGeneration: oldGen,
        };
      },
      {},
      "fault",
      null,
    ],
    [
      "R3_2_echo_hidden_residual_echo",
      "echo",
      (cap) => {
        const d = byDir(cap, "callee");
        const c = byDir(cap, "caller");
        d[3].payload = sineMuLawPayload(440, 3 * 160, 16000);
        c[4].payload = d[3].payload.slice();
      },
      {},
      "recovery",
      80,
    ],
    [
      "R3_2_barge_in_hidden_residual_echo",
      "barge_in",
      (cap) => {
        const d = byDir(cap, "callee");
        const c = byDir(cap, "caller");
        d[3].payload = sineMuLawPayload(440, 3 * 160, 16000);
        c[4].payload = d[3].payload.slice();
      },
      {},
      "recovery",
      80,
    ],
    [
      "R3_3_echo_reordered_bad_ref",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        const b = c[4];
        b.payload = sineMuLawPayload(900);
        b.speech = {
          speechCandidate: true,
          echoChecked: true,
          likelyEcho: false,
          referencePlaybackIdHash: thirdId,
          referencePlaybackGeneration: 999,
        };
        [c[3].sequenceNumber, b.sequenceNumber] = [
          b.sequenceNumber,
          c[3].sequenceNumber,
        ];
        [c[3].timestamp, b.timestamp] = [b.timestamp, c[3].timestamp];
      },
      {},
      "recovery",
      80,
    ],
    [
      "R3_3_barge_in_reordered_bad_ref",
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        const b = c[4];
        b.payload = sineMuLawPayload(900);
        b.speech = {
          speechCandidate: true,
          echoChecked: true,
          likelyEcho: false,
          referencePlaybackIdHash: thirdId,
          referencePlaybackGeneration: 999,
        };
        [c[3].sequenceNumber, b.sequenceNumber] = [
          b.sequenceNumber,
          c[3].sequenceNumber,
        ];
        [c[3].timestamp, b.timestamp] = [b.timestamp, c[3].timestamp];
      },
      {},
      "recovery",
      80,
    ],
    [
      "R3_4_echo_removed_callee_gap",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        const d = byDir(cap, "callee");
        d[4].payload = c[5].payload.slice();
        cap.packets = cap.packets.filter((p) => p !== d[4]);
      },
      { recoveryExtra: { receivedFrameCount: 1 } },
      "recovery",
      80,
    ],
    [
      "R3_4_echo_late_callee_gap",
      "echo",
      (cap) => {
        const c = byDir(cap, "caller");
        const d = byDir(cap, "callee");
        d[4].payload = c[5].payload.slice();
        d[4].arrivalMs = 101;
        sortPkts(cap.packets);
      },
      { recoveryExtra: { receivedFrameCount: 1 } },
      "recovery",
      80,
    ],
  ]) {
    const { rPolicy, rExec, rRestart } = await runCase(
      label,
      kind,
      mutate,
      opts,
    );
    const expectReason =
      expectStage === "fault" ? "invalid_fault" : "missing_recovery_proof";
    for (const r of [rPolicy, rExec]) {
      assert.equal(r.ok, false, label);
      assert.equal(r.firstFailedStage, expectStage, label);
      assert.equal(r.reason, expectReason, label);
      assert.equal(r.recoveryMs, expectRecMs, label);
      assert.equal(r.cleanup, "clean", label);
    }
    assert.equal(rRestart.ok, false, label);
    assert.equal(rRestart.status, "unknown", label);
    assert.equal(rRestart.reason, expectReason, label);
  }

  // Round-4 #1-#2 across all three formal entry points (including lost-reply restart)
  for (const kind of ["echo", "barge_in"]) {
    const lowRes = await runCase(`R4_1_ctrl_${kind}_low`, kind, (cap) => {
      byDir(cap, "caller")[4].payload = sineMuLawPayload(440, 4 * 160, 200);
    });
    assert.equal(lowRes.rPolicy.ok, true);
    assert.equal(lowRes.rExec.ok, true);
    assert.equal(lowRes.rRestart.status, "succeeded");

    const postRes = await runCase(
      `R4_2_ctrl_${kind}_post_window_higher_seq`,
      kind,
      (cap) => {
        const c = byDir(cap, "caller");
        const d = byDir(cap, "callee");
        const lastC = c[c.length - 1];
        cap.packets.push({
          ...lastC,
          sequenceNumber: (lastC.sequenceNumber + 1) & 0xffff,
          timestamp: (lastC.timestamp + 160) >>> 0,
          arrivalMs: 101,
          payload: d[3].payload.slice(),
          speech: {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
          },
        });
        sortPkts(cap.packets);
      },
    );
    assert.equal(postRes.rPolicy.ok, true);
    assert.equal(postRes.rExec.ok, true);
    assert.equal(postRes.rRestart.status, "succeeded");

    for (const [label, mutate] of [
      [
        `R4_1_${kind}_amp9000_hidden_echo`,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          d[3].payload = sineMuLawPayload(440, 3 * 160, 9000);
          c[4].payload = d[3].payload.slice();
        },
      ],
      [
        `R4_1_${kind}_unmod_callee_hidden_echo`,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          c[4].payload = d[3].payload.slice();
        },
      ],
      [
        `R4_2_${kind}_late_residual_echo`,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          c[4].payload = d[3].payload.slice();
          c[4].speech = {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
          };
          c[4].arrivalMs = 101;
          sortPkts(cap.packets);
        },
      ],
      [
        `R4_2_${kind}_late_residual_echo_wrap`,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          c.forEach((p, j) => {
            p.sequenceNumber = (65535 - 3 + j) & 0xffff;
          });
          c[4].payload = d[3].payload.slice();
          c[4].speech = {
            speechCandidate: true,
            echoChecked: true,
            likelyEcho: true,
          };
          c[4].arrivalMs = 101;
          sortPkts(cap.packets);
        },
      ],
      [
        `R4_2_${kind}_removed_b`,
        (cap) => {
          const b = byDir(cap, "caller")[4];
          cap.packets = cap.packets.filter((p) => p !== b);
        },
      ],
    ]) {
      const { rPolicy, rExec, rRestart } = await runCase(label, kind, mutate);
      for (const r of [rPolicy, rExec]) {
        assert.equal(r.ok, false, label);
        assert.equal(r.lastSuccessfulStage, "fault", label);
        assert.equal(r.firstFailedStage, "recovery", label);
        assert.equal(r.reason, "missing_recovery_proof", label);
        assert.equal(r.recoveryMs, 80, label);
        assert.equal(r.cleanup, "clean", label);
      }
      assert.equal(rRestart.ok, false, label);
      assert.equal(rRestart.status, "unknown", label);
      assert.equal(rRestart.reason, "missing_recovery_proof", label);
    }
  }
});

test("PR #4193 round-5 #1-#3: all three entry points enforce pinned VAD threshold, duplicate audio conflicts, and barge_in callee seq gaps", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const runCase = async (label, kind, mutateCap, opts = {}) => {
    const planExtra = opts.planExtra ?? {};
    const execH = buildRestartConversationHarness(kind, 45, planExtra);
    const execRecord = await execH.send().promise;
    assert.equal(execRecord.status, "succeeded", label);
    assert.equal(execH.calls.length, 1, label);

    const restartH = buildRestartConversationHarness(kind, 45, planExtra);
    const first = restartH.send(() =>
      Promise.reject(new FaultExecutionUnknown("lost")),
    );
    await first.promise;
    const row = restartH.store.rows.get(first.key);

    const cap = execH.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    const observed = execH.makeObserved(cap, {
      faultAtMs: 65,
      recoveryAtMs: 100,
      cleanupAtMs: 110,
    });
    if (opts.recoveryExtra) {
      Object.assign(observed.recovery, opts.recoveryExtra);
    }

    const rPolicy = assessRecovery(
      execH.trigger,
      observed,
      120,
      {},
      { dispatchedAtMs: 45 },
    );
    const rExec = assessExecutedRecovery(
      execRecord,
      execH.trigger,
      observed,
      120,
      {},
    );
    restartH.advance(120);
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger: restartH.trigger,
      dispatchedAtMs: 45,
      settledAtMs: 120,
      booking: execH.booking,
      observed,
    };
    const rRestart = await restartH.send(() =>
      Promise.reject(new Error("must_not_redispatch")),
    ).promise;
    assert.equal(restartH.calls.length, 1, label);
    return { rPolicy, rExec, rRestart };
  };

  for (const kind of ["echo", "barge_in"]) {
    const unbound = await runCase(`${kind}_unbound_vad`, kind, (cap) => {
      const c = byDir(cap, "caller");
      const d = byDir(cap, "callee");
      d[3].payload = sineMuLawPayload(440, 3 * 160, 9000);
      c[4].payload = d[3].payload.slice();
      cap.vadRmsThreshold = 7000;
    });
    for (const r of [unbound.rPolicy, unbound.rExec]) {
      assert.equal(r.ok, false, `${kind}_unbound_vad`);
      assert.equal(r.firstFailedStage, "fault", `${kind}_unbound_vad`);
      assert.equal(r.reason, "invalid_fault", `${kind}_unbound_vad`);
      assert.equal(r.recoveryMs, null, `${kind}_unbound_vad`);
      assert.equal(r.cleanup, "clean", `${kind}_unbound_vad`);
    }
    assert.equal(unbound.rRestart.status, "unknown", `${kind}_unbound_vad`);

    const pinned = await runCase(
      `${kind}_pinned_vad_7000`,
      kind,
      (cap) => {
        cap.vadRmsThreshold = 7000;
        byDir(cap, "caller")[4].payload = sineMuLawPayload(440, 4 * 160, 5000);
      },
      { planExtra: { vadRmsThreshold: 7000 } },
    );
    assert.equal(pinned.rPolicy.ok, true, `${kind}_pinned_vad_7000`);
    assert.equal(pinned.rExec.ok, true, `${kind}_pinned_vad_7000`);
    assert.equal(
      pinned.rRestart.status,
      "succeeded",
      `${kind}_pinned_vad_7000`,
    );

    for (const [label, mutate, stage, reason, recMs] of [
      [
        "dup_b",
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          cap.packets.push({
            ...c[4],
            arrivalMs: c[4].arrivalMs + 1,
            payload: d[3].payload.slice(),
          });
          sortPkts(cap.packets);
        },
        "recovery",
        "missing_recovery_proof",
        80,
      ],
      [
        "dup_ci",
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          cap.packets.push({
            ...c[3],
            arrivalMs: c[3].arrivalMs + 1,
            payload:
              kind === "echo" ? sineMuLawPayload(1100) : d[1].payload.slice(),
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
            ...d[4],
            arrivalMs: d[4].arrivalMs + 1,
            payload: new Uint8Array(160).fill(0xff),
          });
          sortPkts(cap.packets);
        },
        "recovery",
        "missing_recovery_proof",
        80,
      ],
    ]) {
      const res = await runCase(`${kind}_${label}`, kind, mutate);
      for (const r of [res.rPolicy, res.rExec]) {
        assert.equal(r.ok, false, `${kind}_${label}`);
        assert.equal(r.firstFailedStage, stage, `${kind}_${label}`);
        assert.equal(r.reason, reason, `${kind}_${label}`);
        assert.equal(r.recoveryMs, recMs, `${kind}_${label}`);
        assert.equal(r.cleanup, "clean", `${kind}_${label}`);
      }
      assert.equal(res.rRestart.status, "unknown", `${kind}_${label}`);
    }

    const ident = await runCase(`${kind}_ident_dup`, kind, (cap) => {
      const c = byDir(cap, "caller");
      const d = byDir(cap, "callee");
      cap.packets.push(
        {
          ...c[3],
          arrivalMs: c[3].arrivalMs + 1,
          payload: c[3].payload.slice(),
        },
        {
          ...c[4],
          arrivalMs: c[4].arrivalMs + 1,
          payload: c[4].payload.slice(),
        },
        {
          ...d[4],
          arrivalMs: d[4].arrivalMs + 1,
          payload: d[4].payload.slice(),
        },
      );
      sortPkts(cap.packets);
    });
    assert.equal(ident.rPolicy.ok, true, `${kind}_ident_dup`);
    assert.equal(ident.rExec.ok, true, `${kind}_ident_dup`);
    assert.equal(ident.rRestart.status, "succeeded", `${kind}_ident_dup`);
  }

  for (const [label, wrap] of [
    ["normal", false],
    ["wrap", true],
  ]) {
    const res = await runCase(
      `barge_in_callee_gap_${label}`,
      "barge_in",
      (cap) => {
        const c = byDir(cap, "caller");
        const d = byDir(cap, "callee");
        if (wrap) {
          d.forEach((p, j) => {
            p.sequenceNumber = (65535 - 3 + j) & 0xffff;
          });
        }
        d[4].payload = c[3].payload.slice();
        d[4].arrivalMs = 101;
        sortPkts(cap.packets);
      },
      { recoveryExtra: { receivedFrameCount: 1 } },
    );
    for (const r of [res.rPolicy, res.rExec]) {
      assert.equal(r.ok, false, label);
      assert.equal(r.lastSuccessfulStage, "fault", label);
      assert.equal(r.firstFailedStage, "recovery", label);
      assert.equal(r.reason, "missing_recovery_proof", label);
      assert.equal(r.recoveryMs, 80, label);
      assert.equal(r.cleanup, "clean", label);
    }
    assert.equal(res.rRestart.status, "unknown", label);
  }

  const reorder = await runCase(
    "barge_in_callee_in_window_reorder",
    "barge_in",
    (cap) => {
      const d = byDir(cap, "callee");
      [d[4].sequenceNumber, d[5].sequenceNumber] = [
        d[5].sequenceNumber,
        d[4].sequenceNumber,
      ];
      [d[4].timestamp, d[5].timestamp] = [d[5].timestamp, d[4].timestamp];
      sortPkts(cap.packets);
    },
  );
  assert.equal(reorder.rPolicy.ok, true);
  assert.equal(reorder.rExec.ok, true);
  assert.equal(reorder.rRestart.status, "succeeded");

  const post = await runCase(
    "barge_in_post_window_d5_replay_101",
    "barge_in",
    (cap) => {
      const c = byDir(cap, "caller");
      const d = byDir(cap, "callee");
      d[5].payload = c[3].payload.slice();
      d[5].arrivalMs = 101;
      sortPkts(cap.packets);
    },
    { recoveryExtra: { receivedFrameCount: 1 } },
  );
  assert.equal(post.rPolicy.ok, true);
  assert.equal(post.rExec.ok, true);
  assert.equal(post.rRestart.status, "succeeded");
});

test("PR #4193 round-6 #1-#2: all three entry points reject reordered barge_in replay and pinned echo recovery replay", async () => {
  const callIdHash = "a".repeat(64);
  const oldId = "3".repeat(64);
  const oldGen = 7;
  const newId = "9".repeat(64);
  const newGen = 8;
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
  const runCase = async (label, kind, mutateCap, recExtra, withCount) => {
    const execH = buildRestartConversationHarness(kind, 45);
    const execRecord = await execH.send().promise;
    assert.equal(execRecord.status, "succeeded", label);
    assert.equal(execH.calls.length, 1, label);

    const restartH = buildRestartConversationHarness(kind, 45);
    const first = restartH.send(() =>
      Promise.reject(new FaultExecutionUnknown("lost")),
    );
    await first.promise;
    const row = restartH.store.rows.get(first.key);

    const cap = execH.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    sortPkts(cap.packets);
    const observed = execH.makeObserved(cap, {
      faultAtMs: 65,
      recoveryAtMs: 100,
      cleanupAtMs: 110,
    });
    Object.assign(observed.recovery, recExtra);
    if (!withCount) {
      delete observed.recovery.receivedFrameCount;
    }

    const rPolicy = assessRecovery(
      execH.trigger,
      observed,
      120,
      {},
      { dispatchedAtMs: 45 },
    );
    const rExec = assessExecutedRecovery(
      execRecord,
      execH.trigger,
      observed,
      120,
      {},
    );
    restartH.advance(120);
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger: restartH.trigger,
      dispatchedAtMs: 45,
      settledAtMs: 120,
      booking: execH.booking,
      observed,
    };
    const rRestart = await restartH.send(() =>
      Promise.reject(new Error("must_not_redispatch")),
    ).promise;
    assert.equal(restartH.calls.length, 1, label);
    return { rPolicy, rExec, rRestart };
  };
  const applyF1Base = (cap) => {
    const c = byDir(cap, "caller");
    const d = byDir(cap, "callee");
    d[3].arrivalMs = c[3].arrivalMs + 4;
    d[3].attribution = {
      callIdHash,
      playbackIdHash: newId,
      playbackGeneration: newGen,
    };
    d[3].payload = sineMuLawPayload(660, 3 * 160, 10000);
    return { c, d };
  };
  const applyF2Base = (cap, replay) => {
    const c = byDir(cap, "caller");
    const d = byDir(cap, "callee");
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
      callIdHash,
      playbackIdHash: newId,
      playbackGeneration: newGen,
    };
    d[5].payload = sineMuLawPayload(660, 5 * 160, 10000);
    d[5].arrivalMs -= 1;
    c[5].speech.referencePlaybackIdHash = newId;
    c[5].speech.referencePlaybackGeneration = newGen;
    return { c, d };
  };
  const assertReject = (res, label) => {
    for (const r of [res.rPolicy, res.rExec]) {
      assert.equal(r.ok, false, label);
      assert.equal(r.lastSuccessfulStage, "fault", label);
      assert.equal(r.firstFailedStage, "recovery", label);
      assert.equal(r.reason, "missing_recovery_proof", label);
      assert.equal(r.recoveryMs, 80, label);
      assert.equal(r.cleanup, "clean", label);
    }
    assert.equal(res.rRestart.status, "unknown", label);
  };
  const assertPass = (res, label) => {
    assert.equal(res.rPolicy.ok, true, label);
    assert.equal(res.rExec.ok, true, label);
    assert.equal(res.rRestart.status, "succeeded", label);
  };

  for (const withCount of [true, false]) {
    for (const [label, wrap] of [
      ["normal", false],
      ["wrap", true],
    ]) {
      assertReject(
        await runCase(
          `F1_reordered_${label}_${withCount}`,
          "barge_in",
          (cap) => {
            const { c, d } = applyF1Base(cap);
            d[4].payload = c[3].payload.slice();
            if (wrap) {
              d.forEach((p, j) => {
                p.sequenceNumber = (65535 - 3 + j) & 0xffff;
              });
            }
            swapSeqTs(d[3], d[4]);
          },
          withCount ? { receivedFrameCount: 1 } : {},
          withCount,
        ),
        `F1_reordered_${label}_${withCount}`,
      );

      assertPass(
        await runCase(
          `F1_ctrl_clean_${label}_${withCount}`,
          "barge_in",
          (cap) => {
            const { d } = applyF1Base(cap);
            if (wrap) {
              d.forEach((p, j) => {
                p.sequenceNumber = (65535 - 3 + j) & 0xffff;
              });
            }
            swapSeqTs(d[3], d[4]);
          },
          withCount ? { receivedFrameCount: 1 } : {},
          withCount,
        ),
        `F1_ctrl_clean_${label}_${withCount}`,
      );
    }

    assertReject(
      await runCase(
        `F1_prefault_${withCount}`,
        "barge_in",
        (cap) => {
          const { c, d } = applyF1Base(cap);
          d[3].payload = c[3].payload.slice();
        },
        withCount ? { receivedFrameCount: 2 } : {},
        withCount,
      ),
      `F1_prefault_${withCount}`,
    );

    assertReject(
      await runCase(
        `F2_unpinned_${withCount}`,
        "echo",
        (cap) => {
          applyF2Base(cap, true);
        },
        withCount ? { receivedFrameCount: 2 } : {},
        withCount,
      ),
      `F2_unpinned_${withCount}`,
    );

    assertReject(
      await runCase(
        `F2_pinned_${withCount}`,
        "echo",
        (cap) => {
          applyF2Base(cap, true);
        },
        {
          playbackIdHash: newId,
          playbackGeneration: newGen,
          ...(withCount ? { receivedFrameCount: 1 } : {}),
        },
        withCount,
      ),
      `F2_pinned_${withCount}`,
    );

    assertPass(
      await runCase(
        `F2_ctrl_pinned_clean_${withCount}`,
        "echo",
        (cap) => {
          applyF2Base(cap, false);
        },
        {
          playbackIdHash: newId,
          playbackGeneration: newGen,
          ...(withCount ? { receivedFrameCount: 1 } : {}),
        },
        withCount,
      ),
      `F2_ctrl_pinned_clean_${withCount}`,
    );

    assertPass(
      await runCase(
        `F2_ctrl_post_window_${withCount}`,
        "echo",
        (cap) => {
          const { c, d } = applyF2Base(cap, false);
          const lastD = d[5];
          cap.packets.push({
            ...lastD,
            sequenceNumber: (lastD.sequenceNumber + 1) & 0xffff,
            timestamp: (lastD.timestamp + 160) >>> 0,
            arrivalMs: 101,
            payload: c[4].payload.slice(),
            attribution: {
              callIdHash,
              playbackIdHash: newId,
              playbackGeneration: newGen,
            },
          });
        },
        {
          playbackIdHash: newId,
          playbackGeneration: newGen,
          ...(withCount ? { receivedFrameCount: 1 } : {}),
        },
        withCount,
      ),
      `F2_ctrl_post_window_${withCount}`,
    );
  }
});

test("PR #4193 round-7 #1: all three entry points reject callee replay of sub-VAD audible caller frames and preserve controls", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const runCase = async (label, kind, mutateCap, withCount) => {
    const execH = buildRestartConversationHarness(kind, 45);
    const execRecord = await execH.send().promise;
    assert.equal(execRecord.status, "succeeded", label);
    assert.equal(execH.calls.length, 1, label);

    const restartH = buildRestartConversationHarness(kind, 45);
    const first = restartH.send(() =>
      Promise.reject(new FaultExecutionUnknown("lost")),
    );
    await first.promise;
    const row = restartH.store.rows.get(first.key);

    const cap = execH.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    sortPkts(cap.packets);
    const observed = execH.makeObserved(cap, {
      faultAtMs: 65,
      recoveryAtMs: 100,
      cleanupAtMs: 110,
    });
    if (!withCount) {
      delete observed.recovery.receivedFrameCount;
    }

    const rPolicy = assessRecovery(
      execH.trigger,
      observed,
      120,
      {},
      { dispatchedAtMs: 45 },
    );
    const rExec = assessExecutedRecovery(
      execRecord,
      execH.trigger,
      observed,
      120,
      {},
    );
    restartH.advance(120);
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger: restartH.trigger,
      dispatchedAtMs: 45,
      settledAtMs: 120,
      booking: execH.booking,
      observed,
    };
    const rRestart = await restartH.send(() =>
      Promise.reject(new Error("must_not_redispatch")),
    ).promise;
    assert.equal(restartH.calls.length, 1, label);
    return { rPolicy, rExec, rRestart };
  };
  const assertReject = (res, label) => {
    for (const r of [res.rPolicy, res.rExec]) {
      assert.equal(r.ok, false, label);
      assert.equal(r.lastSuccessfulStage, "fault", label);
      assert.equal(r.firstFailedStage, "recovery", label);
      assert.equal(r.reason, "missing_recovery_proof", label);
      assert.equal(r.recoveryMs, 80, label);
      assert.equal(r.cleanup, "clean", label);
    }
    assert.equal(res.rRestart.status, "unknown", label);
    assert.equal(res.rRestart.ok, false, label);
  };
  const assertPass = (res, label) => {
    assert.equal(res.rPolicy.ok, true, label);
    assert.equal(res.rExec.ok, true, label);
    assert.equal(res.rRestart.status, "succeeded", label);
  };

  for (const kind of ["barge_in", "echo"]) {
    for (const withCount of [true, false]) {
      for (const amplitude of [500, 600]) {
        for (const variant of ["independent", "silence", "copy", "gain"]) {
          const tag = `${kind}_${withCount}_${amplitude}_${variant}`;
          const res = await runCase(
            tag,
            kind,
            (cap) => {
              const c = byDir(cap, "caller");
              const d = byDir(cap, "callee");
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
            },
            withCount,
          );
          if (variant === "independent") {
            assertPass(res, tag);
          } else {
            assertReject(res, tag);
          }
        }
      }

      // Control: true silent caller frame at 79ms with independent recovery
      assertPass(
        await runCase(
          `${kind}_ctrl_true_silence_${withCount}`,
          kind,
          (cap) => {
            const c = byDir(cap, "caller");
            const d = byDir(cap, "callee");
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
          },
          withCount,
        ),
        `${kind}_ctrl_true_silence_${withCount}`,
      );

      // Control: attenuated callee-originated caller frame below VAD threshold
      assertPass(
        await runCase(
          `${kind}_ctrl_callee_originated_sub_vad_${withCount}`,
          kind,
          (cap) => {
            const c = byDir(cap, "caller");
            const d = byDir(cap, "callee");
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
          },
          withCount,
        ),
        `${kind}_ctrl_callee_originated_sub_vad_${withCount}`,
      );
    }
  }
});

test("PR #4193 round-8 #1 & #2: lost-reply restart reconcileFault blocks same-ms self-bootstrapping and inconclusive recovery verdicts", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const silence = () => new Uint8Array(160).fill(0xff);
  const runCase = async (label, kind, mutateCap, withCount) => {
    const execH = buildRestartConversationHarness(kind, 45);
    const execRecord = await execH.send().promise;
    assert.equal(execRecord.status, "succeeded", label);
    assert.equal(execH.calls.length, 1, label);

    const restartH = buildRestartConversationHarness(kind, 45);
    const first = restartH.send(() =>
      Promise.reject(new FaultExecutionUnknown("lost")),
    );
    await first.promise;
    const row = restartH.store.rows.get(first.key);

    const cap = execH.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    const observed = execH.makeObserved(cap, {
      faultAtMs: 65,
      recoveryAtMs: 100,
      cleanupAtMs: 110,
    });
    if (!withCount) {
      delete observed.recovery.receivedFrameCount;
    }

    const rPolicy = assessRecovery(
      execH.trigger,
      observed,
      120,
      {},
      { dispatchedAtMs: 45 },
    );
    const rExec = assessExecutedRecovery(
      execRecord,
      execH.trigger,
      observed,
      120,
      {},
    );
    restartH.advance(120);
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger: restartH.trigger,
      dispatchedAtMs: 45,
      settledAtMs: 120,
      booking: execH.booking,
      observed,
    };
    const rRestart = await restartH.send(() =>
      Promise.reject(new Error("must_not_redispatch")),
    ).promise;
    assert.equal(restartH.calls.length, 1, label);
    return { rPolicy, rExec, rRestart };
  };
  const assertReject = (res, label) => {
    for (const r of [res.rPolicy, res.rExec]) {
      assert.equal(r.ok, false, label);
      assert.equal(r.lastSuccessfulStage, "fault", label);
      assert.equal(r.firstFailedStage, "recovery", label);
      assert.equal(r.reason, "missing_recovery_proof", label);
      assert.equal(r.recoveryMs, 80, label);
      assert.equal(r.cleanup, "clean", label);
    }
    assert.equal(res.rRestart.status, "unknown", label);
    assert.equal(res.rRestart.ok, false, label);
  };
  const assertPass = (res, label) => {
    assert.equal(res.rPolicy.ok, true, label);
    assert.equal(res.rExec.ok, true, label);
    assert.equal(res.rRestart.status, "succeeded", label);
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
        const tag = `${kind}_${withCount}_${offset}_${hz}_${amp}_${swap}`;
        const res = await runCase(
          tag,
          kind,
          (cap) => {
            const c = byDir(cap, "caller");
            const d = byDir(cap, "callee");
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
            sortPkts(cap.packets);
            if (swap) {
              const ix = cap.packets.indexOf(a);
              cap.packets.splice(ix, 2, b, a);
            }
          },
          withCount,
        );
        if (hz === 660) assertPass(res, tag);
        else assertReject(res, tag);
      }

      assertPass(
        await runCase(
          `ctrl_earlier_${kind}_${withCount}`,
          kind,
          (cap) => {
            const c = byDir(cap, "caller");
            const d = byDir(cap, "callee");
            c[4].payload = sineMuLawPayload(440, 4 * 160, 500);
            c[4].speech = {
              speechCandidate: false,
              echoChecked: false,
              likelyEcho: false,
            };
            for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
            d[4].payload = sineMuLawPayload(440, 4 * 160, 10000);
            sortPkts(cap.packets);
          },
          withCount,
        ),
        `ctrl_earlier_${kind}_${withCount}`,
      );

      assertPass(
        await runCase(
          `ctrl_silence_${kind}_${withCount}`,
          kind,
          (cap) => {
            const c = byDir(cap, "caller");
            const d = byDir(cap, "callee");
            c[4].payload = silence();
            c[4].speech = {
              speechCandidate: false,
              echoChecked: false,
              likelyEcho: false,
            };
            for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
            d[4].payload = sineMuLawPayload(660, 0, 10000);
            sortPkts(cap.packets);
          },
          withCount,
        ),
        `ctrl_silence_${kind}_${withCount}`,
      );

      for (const [hz, amp] of [
        [900, 50],
        [938, 10000],
      ]) {
        assertPass(
          await runCase(
            `ctrl_with_independent_${kind}_${withCount}_${hz}_${amp}`,
            kind,
            (cap) => {
              const c = byDir(cap, "caller");
              const d = byDir(cap, "callee");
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
              sortPkts(cap.packets);
            },
            withCount,
          ),
          `ctrl_with_independent_${kind}_${withCount}_${hz}_${amp}`,
        );
      }
    }
  }

  for (const [kind, hz, amp] of [
    ["echo", 900, 50],
    ["barge_in", 938, 10000],
  ]) {
    assertPass(
      await runCase(
        `ctrl_no_suspicious_${kind}_${hz}_${amp}`,
        kind,
        (cap) => {
          const c = byDir(cap, "caller");
          const d = byDir(cap, "callee");
          c[4].payload = silence();
          c[4].speech = {
            speechCandidate: false,
            echoChecked: false,
            likelyEcho: false,
          };
          for (let j = 4; j <= 5; j += 1) d[j].payload = silence();
          d[4].payload = sineMuLawPayload(hz, 0, amp);
          sortPkts(cap.packets);
        },
        true,
      ),
      `ctrl_no_suspicious_${kind}_${hz}_${amp}`,
    );
  }
});

test("PR #4193 round-9 #1: lost-reply restart reconcileFault requires strictly prior callee provenance for positive likelyEcho", async () => {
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
  const runRestart = async (label, mutateCap, withCount) => {
    const restartH = buildRestartConversationHarness("echo", 45);
    const first = restartH.send(() =>
      Promise.reject(new FaultExecutionUnknown("lost")),
    );
    await first.promise;
    const row = restartH.store.rows.get(first.key);
    const cap = restartH.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    const observed = restartH.makeObserved(cap, {
      faultAtMs: 65,
      recoveryAtMs: 100,
      cleanupAtMs: 110,
    });
    if (!withCount) {
      delete observed.recovery.receivedFrameCount;
    }
    restartH.advance(120);
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger: restartH.trigger,
      dispatchedAtMs: 45,
      settledAtMs: 120,
      booking: restartH.booking,
      observed,
    };
    const rRestart = await restartH.send(() =>
      Promise.reject(new Error("must_not_redispatch")),
    ).promise;
    assert.equal(restartH.calls.length, 1, label);
    return rRestart;
  };

  for (const withCount of [true, false]) {
    for (const source of ["silent", "other", "match"]) {
      for (const offset of [-1, 0, 1, 2]) {
        for (const flip of offset === 0 ? [false, true] : [false]) {
          const tag = `r9_restart:${withCount}:${source}:${offset}:${flip}`;
          const t = await runRestart(
            tag,
            (cap) => {
              const c = byDir(cap, "caller");
              const d = byDir(cap, "callee");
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
              sortPkts(cap.packets);
              if (flip) {
                const ix = cap.packets.indexOf(a);
                assert.equal(cap.packets[ix + 1], b);
                cap.packets.splice(ix, 2, b, a);
              }
            },
            withCount,
          );
          const pass = source === "match" || offset < 0;
          if (pass) {
            assert.equal(t.status, "succeeded", tag);
          } else {
            assert.equal(t.ok, false, tag);
            assert.equal(t.status, "unknown", tag);
          }
        }
      }
    }
  }
});

test("PR #4193 round-10 #1: lost-reply restart reconcileFault rejects recovery checked_non_echo backed only by same-ms or late-reordered callee frames", async () => {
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
  const newId = "9".repeat(64);
  const newGen = 8;
  const runRestart = async (kind, label, mutateCap, withCount) => {
    const restartH = buildRestartConversationHarness(kind, 45);
    const first = restartH.send(() =>
      Promise.reject(new FaultExecutionUnknown("lost")),
    );
    await first.promise;
    const row = restartH.store.rows.get(first.key);
    const cap = restartH.makeCapture({ faultEventMs: 60 });
    mutateCap(cap, restartH.trigger);
    const observed = restartH.makeObserved(cap, {
      faultAtMs: 65,
      recoveryAtMs: 100,
      cleanupAtMs: 110,
    });
    if (!withCount) {
      delete observed.recovery.receivedFrameCount;
    }
    restartH.advance(120);
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger: restartH.trigger,
      dispatchedAtMs: 45,
      settledAtMs: 120,
      booking: restartH.booking,
      observed,
    };
    const rRestart = await restartH.send(() =>
      Promise.reject(new Error("must_not_redispatch")),
    ).promise;
    assert.equal(restartH.calls.length, 1, label);
    return rRestart;
  };

  for (const kind of ["echo", "barge_in"]) {
    for (const withCount of [true, false]) {
      for (const source of ["silent", "dc", "valid"]) {
        for (const mode of ["early", "tie", "late", "reorder"]) {
          const tag = `r10_restart:${kind}:${withCount}:${source}:${mode}`;
          const t = await runRestart(
            kind,
            tag,
            (cap, trigger) => {
              const c = byDir(cap, "caller");
              const d = byDir(cap, "callee");
              const a = d[5];
              const b = c[5];
              for (const p of d.slice(4)) {
                p.attribution = {
                  callIdHash: trigger.callIdHash,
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
              sortPkts(cap.packets);
              if (mode === "tie") {
                const ix = cap.packets.indexOf(a);
                assert.equal(cap.packets[ix + 1], b);
                cap.packets.splice(ix, 2, b, a);
              }
            },
            withCount,
          );
          const pass = source === "valid" || mode === "early";
          if (pass) {
            assert.equal(t.status, "succeeded", tag);
          } else {
            assert.equal(t.ok, false, tag);
            assert.equal(t.status, "unknown", tag);
          }
        }
      }
    }
  }
});

test("PR #4193 round-11 #1: lost-reply restart reconcileFault rejects callee replay after same-ms non-target old playback in both orders", async () => {
  const byDir = (cap, dir) => cap.packets.filter((p) => p.direction === dir);
  const sortPkts = (packets) =>
    packets.sort(
      (a, b) =>
        a.arrivalMs - b.arrivalMs ||
        (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
    );
  const runRestart = async (kind, label, mutateCap, withCount) => {
    const restartH = buildRestartConversationHarness(kind, 45);
    const first = restartH.send(() =>
      Promise.reject(new FaultExecutionUnknown("lost")),
    );
    await first.promise;
    const row = restartH.store.rows.get(first.key);
    const cap = restartH.makeCapture({ faultEventMs: 60 });
    mutateCap(cap);
    const observed = restartH.makeObserved(cap, {
      faultAtMs: 65,
      recoveryAtMs: 100,
      cleanupAtMs: 110,
    });
    if (!withCount) {
      delete observed.recovery.receivedFrameCount;
    }
    restartH.advance(120);
    row.receipt = {
      status: "succeeded",
      key: first.key,
      claimId: row.claimId,
      trigger: restartH.trigger,
      dispatchedAtMs: 45,
      settledAtMs: 120,
      booking: restartH.booking,
      observed,
    };
    const rRestart = await restartH.send(() =>
      Promise.reject(new Error("must_not_redispatch")),
    ).promise;
    assert.equal(restartH.calls.length, 1, label);
    return rRestart;
  };

  for (const kind of ["echo", "barge_in"]) {
    for (const withCount of [true, false]) {
      for (const amp of [500, 10000]) {
        for (const dt of [-1, 0, 1]) {
          const orders =
            dt === 0 ? ["caller_first", "callee_first"] : ["default"];
          for (const order of orders) {
            for (const replay of [true, false]) {
              const tag = `r11_restart:${kind}:${withCount}:${amp}:${dt}:${order}:${replay}`;
              const t = await runRestart(
                kind,
                tag,
                (cap) => {
                  const c = byDir(cap, "caller");
                  const d = byDir(cap, "callee");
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
                    p.payload = replay
                      ? b.payload.slice()
                      : sineMuLawPayload(660);
                  }
                  sortPkts(cap.packets);
                  if (dt === 0) {
                    const j = cap.packets.indexOf(a);
                    assert.equal(cap.packets[j + 1], b);
                    if (order === "caller_first") {
                      cap.packets.splice(j, 2, b, a);
                    }
                  }
                },
                withCount,
              );
              const pass = dt < 0 || !replay;
              if (pass) {
                assert.equal(t.status, "succeeded", tag);
              } else {
                assert.equal(t.ok, false, tag);
                assert.equal(t.status, "unknown", tag);
              }
            }
          }
        }
      }
    }
  }
});
