import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  awaitFaultSettlement,
  cancelFault,
  createFaultExecutionLedger,
  executeFault,
  FaultExecutionUnknown,
} from "./fault-execution.mjs";
import { FAULT_KINDS, scheduleFaults } from "./fault-policy.mjs";
import {
  createFaultSchema,
  openFaultReceiptRecorder,
  openFaultStore,
} from "./fault-postgres-store.mjs";
import { reconcileFault } from "./fault-reconciliation.mjs";

// Offline only. This stand-in replaces the PostgreSQL client below the store
// and models one committed table. It proves how the store treats replies, lost
// replies and the clock. It does not prove SQL, locking or atomicity: the
// voice-audio-d1 job runs those cases on PostgreSQL.
const { Pool } = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
)("pg");

const runId = "0123abcd-0123-4bcd-8bcd-0123456789ab";
const run = {
  runId,
  connectionString: `postgresql://synthetic@127.0.0.1/voice_audio_${runId.replaceAll("-", "")}`,
};
const epochMs = 1_798_000_000_000;

function postgres(t) {
  const db = {
    name: `voice_audio_${runId.replaceAll("-", "")}`,
    ready: true,
    // The database clock, and this process's monotonic clock.
    atMs: epochMs,
    localMs: 5_000,
    rows: new Map(),
    receipts: new Map(),
    log: [],
    open: 0,
    // Tests replace this to delay or lose a reply.
    around: (_operation, run) => run(),
    advance(ms) {
      db.atMs += ms;
      db.localMs += ms;
    },
    writes: () => db.log.filter((name) => !/^(open|read|name)$/.test(name)),
  };
  const ok = (rows, rowCount = rows.length) => ({ rows, rowCount });
  const operations = [
    [/^SELECT current_database\(\)/, "name", () => ok([{ name: db.name }])],
    [/to_regclass/, "open", () => ok([{ now_ms: db.atMs, ready: db.ready }])],
    [/^\s*CREATE SCHEMA/, "create", () => ok([])],
    [
      /^INSERT INTO voice_audio_faults\.executions/,
      "claim",
      ([key, claimId, action, atMs, trigger]) => {
        if (db.rows.has(key)) return ok([], 0);
        db.rows.set(key, {
          claim_id: claimId,
          action,
          decided_at_ms: String(atMs),
          trigger_snapshot: trigger,
          claim_committed_at_ms: null,
          completion: null,
          completion_committed_at_ms: null,
        });
        return ok([], 1);
      },
    ],
    [
      /^UPDATE voice_audio_faults\.executions SET completion = /,
      "finish",
      ([key, claimId, completion]) => {
        const row = db.rows.get(key);
        if (
          row?.claim_id !== claimId ||
          row.action !== "dispatch" ||
          row.completion !== null
        )
          return ok([], 0);
        row.completion = completion;
        return ok([], 1);
      },
    ],
    [
      /^UPDATE voice_audio_faults\.executions SET (\w+_committed_at_ms) = /,
      "stamp",
      ([key, claimId], [, column]) => {
        const row = db.rows.get(key);
        if (row?.claim_id !== claimId || row[column] !== null) return ok([]);
        row[column] = String(db.atMs);
        return ok([{ now_ms: row[column] }]);
      },
    ],
    [
      /^SELECT .*LEFT JOIN voice_audio_faults\.executions/s,
      "read",
      ([key]) => {
        const row = db.rows.get(key);
        const receipt = db.receipts.get(row?.claim_id) ?? null;
        return ok([
          { now_ms: String(db.atMs), claim_id: null, ...row, receipt },
        ]);
      },
    ],
    [
      /^INSERT INTO voice_audio_faults\.receipts/,
      "receipt",
      ([key, claimId, receipt]) => {
        const row = db.rows.get(key);
        if (
          row?.claim_id !== claimId ||
          row.action !== "dispatch" ||
          db.receipts.has(claimId)
        )
          return ok([], 0);
        db.receipts.set(claimId, receipt);
        return ok([], 1);
      },
    ],
  ];
  t.mock.method(performance, "now", () => db.localMs);
  t.mock.method(Pool.prototype, "query", async (sql, values) => {
    for (const [pattern, name, execute] of operations) {
      const match = pattern.exec(sql);
      if (!match) continue;
      db.log.push(name);
      return db.around(name, async () => execute(values, match));
    }
    throw new Error("Unexpected statement");
  });
  t.mock.method(Pool.prototype, "end", async () => {
    db.ended = (db.ended ?? 0) + 1;
  });
  return db;
}

const scope = {
  callIdHash: "a".repeat(64),
  sessionIdHash: "b".repeat(64),
  generation: 3,
  connectionIdHash: "c".repeat(64),
  turnId: "utt_r09_02",
  playbackIdHash: "3".repeat(64),
  providerTurnIdHash: "d".repeat(64),
  apiTurnIdHash: "e".repeat(64),
  itemIdHash: "1".repeat(64),
  toolCallIdHash: "2".repeat(64),
  taskRef: "任務 \u2028 \\ \" '",
  operationRef: "operation",
  receiptId: "receipt",
  confirmationId: "confirmation",
  proposalVersion: 2,
  playbackGeneration: 7,
};
const tool = { ...scope, toolName: "respond_to_confirmation" };
const toolEvents = [
  { ...scope, type: "argument_delta", sequence: 1 },
  { ...tool, type: "arguments_complete", sequence: 2 },
  { ...tool, type: "tool_dispatched" },
  { ...tool, type: "tool_execution", statusCode: 201, outcome: "ok" },
  { ...tool, type: "tool_result_sent", sequence: 3 },
];

// Every kind, from the formal scheduler, triggered 20 ms after the run start.
function schedule(overrides = {}) {
  const atMs = epochMs + 20;
  const event = { ...scope, atMs, channelIdHash: "4".repeat(64) };
  return scheduleFaults(
    {
      ...scope,
      seed: "postgres",
      startedAtMs: epochMs + 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 50,
      cleanupTimeoutMs: 10,
      faults: FAULT_KINDS,
      handoff: { handoffId: "attempt", lease: 5, mediaAckVersion: 2 },
      vadRmsThreshold: 0.1 + 0.2,
      ...overrides,
    },
    [
      { ...event, eventId: "accepted", type: "operation_accepted", toolEvents },
      { ...event, eventId: "committed", type: "receipt_committed", toolEvents },
      { ...event, eventId: "playing", type: "assistant_audio_started" },
      {
        ...event,
        eventId: "frame",
        type: "rtp_frame",
        direction: "caller",
        sequenceNumber: 65_535,
      },
    ],
    atMs,
  );
}
const scheduleOne = (kind, overrides) =>
  schedule({ faults: [kind], ...overrides })[0];

const executor = (calls, outcome) =>
  Object.fromEntries(
    FAULT_KINDS.map((kind) => [
      kind,
      (snapshot, claim) => {
        calls.push(claim);
        return outcome ? outcome(claim) : "ack";
      },
    ]),
  );

const send = (store, trigger, calls, outcome) =>
  executeFault(
    createFaultExecutionLedger(store),
    "run",
    trigger,
    executor(calls, outcome),
    store.now,
  );

test("all nine scheduled triggers survive JSON storage, a new connection and a new ledger", async (t) => {
  const db = postgres(t);
  db.advance(20);
  const original = await openFaultStore(run);
  const calls = [];
  for (const trigger of schedule()) {
    assert.equal(trigger.status, "triggered");
    const record = await send(original, trigger, calls).promise;
    assert.equal(record.status, "succeeded", trigger.kind);
    const claim = calls.at(-1);
    const row = await original.read(record.key);
    const { completion, ...stored } = row;
    // The same comparison that reconcileFault makes, on real schedule data.
    assert.deepStrictEqual(stored, { ...claim });
    assert.equal(Object.hasOwn(stored, "committedAtMs"), false);
    assert.equal(completion.claimId, claim.claimId);
    await original.close();

    const restarted = await openFaultStore(run);
    assert.deepStrictEqual(await restarted.read(record.key), row);
    const [replayed] = schedule({ faults: [trigger.kind] });
    const expected = { key: record.key, trigger: replayed };
    const nowMs = restarted.now();
    const before = reconcileFault(row, expected, nowMs);
    assert.equal(before.reason, "receipt_pending");
    assert.equal(before.dispatched, true);
    assert.deepStrictEqual(
      reconcileFault(await restarted.read(record.key), expected, nowMs),
      before,
    );
    const replay = await send(restarted, replayed, calls).promise;
    assert.equal(replay.status, "unknown");
    assert.equal(replay.reason, "receipt_pending");
    assert.equal(replay.dispatchedAtMs, record.dispatchedAtMs);
  }
  assert.equal(calls.length, 9);
  assert.equal(db.rows.size, 9);
});

test("a stop takes its commit time from the database after the write, not from the caller", async (t) => {
  for (const [stampMs, cleanup] of [
    [79, "clean"],
    [80, "timeout"],
  ]) {
    const db = postgres(t);
    db.advance(25);
    const store = await openFaultStore(run);
    // The decision is made at 25 ms. The write only commits much later.
    db.around = async (name, execute) => {
      const reply = await execute();
      if (name === "claim") db.advance(stampMs - 25);
      return reply;
    };
    const trigger = scheduleOne("rtp_loss");
    const ledger = createFaultExecutionLedger(store);
    const record = cancelFault(ledger, "run", trigger, store.now(), "stop");
    await record.promise;
    db.around = (_name, execute) => execute();
    const restarted = await openFaultStore(run);
    const row = await restarted.read(record.key);
    assert.equal(row.atMs, epochMs + 25);
    assert.equal(row.committedAtMs, epochMs + stampMs);
    db.advance(1_000);
    const calls = [];
    const replay = await send(restarted, scheduleOne("rtp_loss"), calls)
      .promise;
    assert.equal(replay.status, "cancelled");
    assert.equal(replay.cleanup, cleanup);
    assert.equal(calls.length, 0);
    t.mock.restoreAll();
  }
});

test("a deadline that passed before the claim is stored as a stop with its commit time", async (t) => {
  const db = postgres(t);
  db.advance(70);
  const store = await openFaultStore(run);
  const calls = [];
  const record = await send(store, scheduleOne("hangup"), calls).promise;
  assert.equal(record.status, "ineligible");
  const row = await store.read(record.key);
  assert.equal(row.action, "ineligible");
  assert.equal(row.committedAtMs, epochMs + 70);
  assert.equal(calls.length, 0);
});

test("a write without its stamp is bounded by the time of the read", async (t) => {
  for (const operation of ["claim", "finish"]) {
    const db = postgres(t);
    db.advance(20);
    const store = await openFaultStore(run);
    db.around = async (name, execute) => {
      if (name === "stamp") throw new Error("connection lost");
      return execute();
    };
    const calls = [];
    const trigger = scheduleOne("rtp_loss");
    const record =
      operation === "claim"
        ? cancelFault(
            createFaultExecutionLedger(store),
            "run",
            trigger,
            store.now(),
          )
        : send(store, trigger, calls);
    await record.promise;
    assert.equal(record.status, "unknown", "the write was not confirmed");
    assert.equal(record.reason, "store_unconfirmed");

    db.advance(65);
    const row = await store.read(record.key);
    const stopped = operation === "claim" ? row : row.completion;
    assert.equal(stopped.committedAtMs, epochMs + 85);
    const replay = await send(store, scheduleOne("rtp_loss"), calls).promise;
    assert.equal(replay.cleanup, "timeout", "no proof of a write before 80");
    assert.equal(calls.length, operation === "claim" ? 0 : 1);
    t.mock.restoreAll();
  }
});

for (const [operation, reply, calls] of [
  ["read", "refused", 0],
  ["claim", "refused", 0],
  ["claim", "lost after commit", 0],
  ["finish", "refused", 1],
  ["finish", "lost after commit", 1],
])
  test(`a ${operation} ${reply} stays unknown and never releases or repeats the claim`, async (t) => {
    const db = postgres(t);
    db.advance(20);
    const store = await openFaultStore(run);
    const failure = Object.assign(
      new Error(`duplicate ${scope.callIdHash} at ${run.connectionString}`),
      { code: "57014", detail: scope.callIdHash },
    );
    let failures = 0;
    db.around = async (name, execute) => {
      if (name !== operation || failures++ > 0) return execute();
      if (reply === "lost after commit") await execute();
      throw failure;
    };
    const sent = [];
    const trigger = scheduleOne("hangup");
    const ledger = createFaultExecutionLedger(store);
    const attempt = () =>
      executeFault(ledger, "run", trigger, executor(sent), store.now).promise;
    const record = await attempt();
    assert.equal(record.status, "unknown");
    assert.equal(record.ok, false);
    assert.equal(record.reason, "store_unconfirmed");
    assert.equal(record.cleanup, "pending");
    assert.ok(record.error instanceof FaultExecutionUnknown);
    assert.equal(
      record.error.message,
      `fault_store_${operation}_unconfirmed`,
      "no row values or connection details",
    );
    assert.equal(record.error.code, "57014");
    assert.equal(record.error.cause, undefined);
    assert.equal(sent.length, calls);
    assert.equal(
      db.log.filter((name) => name === operation).length,
      1,
      "the statement is not retried",
    );

    const committed = structuredClone(db.rows);
    const writes = db.writes().length;
    assert.equal((await attempt()).status, "unknown");
    assert.equal(db.writes().length, writes, "the same ledger only reads");
    if (committed.size > 0) {
      const restarted = await openFaultStore(run);
      await send(restarted, scheduleOne("hangup"), sent).promise;
      assert.deepEqual(db.rows, committed);
      assert.equal(sent.length, calls);
    }
  });

test("a store that never answers is a timeout, and its late grant cannot dispatch", async (t) => {
  const db = postgres(t);
  db.advance(20);
  const store = await openFaultStore(run);
  const release = Promise.withResolvers();
  const entered = Promise.withResolvers();
  db.around = async (name, execute) => {
    if (name === "claim") {
      entered.resolve();
      await release.promise;
    }
    return execute();
  };
  const calls = [];
  const record = send(store, scheduleOne("hangup"), calls);
  await entered.promise;
  db.advance(60);
  await awaitFaultSettlement(record, Promise.resolve(epochMs + 80));
  assert.equal(record.status, "unknown");
  assert.equal(record.reason, "reconciliation_timeout");
  release.resolve();
  await record.promise;
  assert.equal(calls.length, 0);
  assert.equal(db.rows.size, 1, "the late claim is kept");
});

test("each connection bounds connecting, waiting and running on the server", async (t) => {
  const db = postgres(t);
  const pools = [];
  const { query } = Pool.prototype;
  t.mock.method(Pool.prototype, "query", function (...args) {
    pools.push(this);
    return query.apply(this, args);
  });
  const store = await openFaultStore(run, { timeoutMs: 321 });
  await store.read("key");
  assert.equal(pools.length, 3);
  for (const pool of pools) {
    // Without a listener, losing an idle connection would end the process.
    assert.equal(pool.emit("error", new Error("idle connection lost")), true);
    const { options } = pool;
    assert.equal(options.connectionTimeoutMillis, 321);
    assert.equal(options.query_timeout, 321);
    assert.equal(options.statement_timeout, 321);
    assert.equal(options.options, "-c synchronous_commit=on");
  }
  await store.close();
  await store.close();
  assert.equal(db.ended, 1);
  for (const timeoutMs of [0, -1, 1.5, "5"])
    await assert.rejects(
      openFaultStore(run, { timeoutMs }),
      /invalid_fault_store_timeout/,
    );
});

test("finish accepts only the matching claim, once", async (t) => {
  const db = postgres(t);
  db.advance(20);
  const store = await openFaultStore(run);
  const claim = {
    key: "key",
    claimId: randomUUID(),
    trigger: scheduleOne("hangup"),
    atMs: store.now(),
    action: "dispatch",
  };
  const completion = {
    claimId: claim.claimId,
    status: "succeeded",
    dispatchedAtMs: claim.atMs,
    settledAtMs: claim.atMs,
  };
  assert.equal(await store.finish("key", completion), false, "no claim yet");
  assert.equal(await store.claim(claim), true);
  assert.equal(await store.claim({ ...claim, claimId: randomUUID() }), false);
  assert.equal(
    await store.finish("key", { ...completion, claimId: randomUUID() }),
    false,
  );
  assert.equal(await store.finish("other", completion), false);
  assert.equal((await store.read("key")).completion, undefined);
  assert.equal(await store.finish("key", completion), true);
  const row = await store.read("key");
  assert.deepEqual(row.completion, {
    ...completion,
    committedAtMs: epochMs + 20,
  });
  db.advance(5);
  assert.equal(
    await store.finish("key", { ...completion, status: "failed" }),
    false,
  );
  assert.deepEqual(await store.read("key"), row);
});

test("only the observer can add a receipt, once, and packet bytes come back intact", async (t) => {
  const db = postgres(t);
  db.advance(20);
  const store = await openFaultStore(run);
  assert.deepEqual(Object.keys(store).sort(), [
    "claim",
    "close",
    "finish",
    "now",
    "read",
  ]);
  const calls = [];
  const { key } = await send(store, scheduleOne("rtp_loss"), calls).promise;
  const [{ claimId, trigger }] = calls;
  const receipt = {
    key,
    claimId,
    trigger,
    status: "succeeded",
    dispatchedAtMs: epochMs + 20,
    settledAtMs: epochMs + 20,
    booking: { receiptId: "receipt" },
    observed: {
      mediaCapture: {
        packets: [{ payload: Uint8Array.from({ length: 160 }, (_, i) => i) }],
      },
    },
  };

  // Neither executor write can smuggle in a receipt.
  const before = db.log.length;
  await assert.rejects(
    store.finish(key, {
      claimId,
      status: "succeeded",
      dispatchedAtMs: epochMs + 20,
      settledAtMs: epochMs + 20,
      receipt,
    }),
    /invalid_fault_completion/,
  );
  await assert.rejects(
    store.claim({ ...calls[0], key: "other", receipt }),
    /invalid_fault_claim/,
  );
  assert.equal(db.log.length, before, "refused before any statement");
  assert.equal(db.log.includes("receipt"), false);
  assert.equal(Object.hasOwn(await store.read(key), "receipt"), false);

  const observer = await openFaultReceiptRecorder(run);
  assert.deepEqual(Object.keys(observer).sort(), ["close", "record"]);
  assert.equal(
    await observer.record({ ...receipt, claimId: randomUUID() }),
    false,
  );
  assert.equal(await observer.record({ ...receipt, key: "other" }), false);
  await assert.rejects(
    observer.record({ ...receipt, completion: {} }),
    /invalid_fault_receipt/,
  );
  const { completion } = await store.read(key);
  assert.equal(await observer.record(receipt), true);
  assert.equal(await observer.record({ ...receipt, booking: null }), false);
  const row = await store.read(key);
  assert.deepStrictEqual(row.receipt, structuredClone(receipt));
  assert.deepStrictEqual(row.completion, completion);

  // A stop never ran the fault, so there is nothing to observe.
  const stop = { ...calls[0], key: "stop", claimId: randomUUID() };
  await store.claim({ ...stop, action: "cancelled" });
  assert.equal(
    await observer.record({ ...receipt, key: "stop", claimId: stop.claimId }),
    false,
  );
});

test("a value that JSON would change is refused before it is written", async (t) => {
  const db = postgres(t);
  db.advance(20);
  const store = await openFaultStore(run);
  const handoff = { handoffId: "attempt", lease: 5, mediaAckVersion: 2 };
  const calls = [];
  for (const lossy of [undefined, Number.NaN, -0, 1n, new Date(0)]) {
    const trigger = scheduleOne("hangup", {
      handoff: { ...handoff, lossy },
      operationRef: "operation",
    });
    const record = await send(store, trigger, calls).promise;
    assert.equal(record.status, "unknown");
    assert.equal(record.reason, "store_unconfirmed");
    assert.ok(record.error instanceof TypeError, String(lossy));
  }
  assert.deepEqual(db.writes(), []);
  assert.equal(calls.length, 0);
});

test("the schema is created only in the database of the same run", async (t) => {
  const db = postgres(t);
  for (const name of [
    "voice_audio_control",
    "postgres",
    `voice_audio_${"f".repeat(32)}`,
    `${db.name}_copy`,
    db.name.toUpperCase(),
    undefined,
  ]) {
    db.name = name;
    for (const open of [
      createFaultSchema,
      openFaultStore,
      openFaultReceiptRecorder,
    ])
      await assert.rejects(open(run), /fault_store_database_mismatch/);
  }
  assert.deepEqual(new Set(db.log), new Set(["name"]));
  assert.equal(db.ended, 18, "every refused connection is closed");

  db.log.length = 0;
  for (const invalid of [undefined, "", "control", `${runId}0`, `x${runId}`])
    await assert.rejects(
      createFaultSchema({ ...run, runId: invalid }),
      /invalid_fault_store_run/,
    );
  assert.deepEqual(db.log, [], "refused before connecting");
});

test("a store never creates missing tables", async (t) => {
  const db = postgres(t);
  db.ready = false;
  await assert.rejects(openFaultStore(run), /fault_store_schema_missing/);
  assert.deepEqual(db.writes(), []);
  assert.equal(db.ended, 1);
  await createFaultSchema(run);
  assert.deepEqual(db.writes(), ["create"]);
  assert.equal(db.ended, 2);
});

test("now is synchronous, never ahead of the database and never behind a reading", async (t) => {
  const db = postgres(t);
  // The first reply takes 30 ms to arrive.
  db.around = async (name, execute) => {
    const reply = await execute();
    if (name === "open") db.advance(30);
    return reply;
  };
  const store = await openFaultStore(run);
  assert.equal(store.now(), epochMs, "30 ms behind, not ahead");
  db.advance(7);
  assert.equal(store.now(), epochMs + 7);
  db.around = (_name, execute) => execute();
  await store.read("key");
  assert.equal(store.now(), epochMs + 37);

  // A local clock that runs slow cannot place a confirmed write in the future.
  db.atMs += 5;
  assert.equal(store.now(), epochMs + 37);
  await store.claim({
    key: "stop",
    claimId: randomUUID(),
    trigger: scheduleOne("hangup"),
    atMs: store.now(),
    action: "cancelled",
  });
  assert.equal(store.now(), epochMs + 42);

  // An older reply that arrives last must not move the clock back.
  const release = Promise.withResolvers();
  db.around = async (_name, execute) => {
    const reply = await execute();
    await release.promise;
    return reply;
  };
  const slow = store.read("key");
  await new Promise(setImmediate);
  db.around = (_name, execute) => execute();
  db.advance(10);
  await store.read("key");
  release.resolve();
  await slow;
  assert.equal(store.now(), epochMs + 52);

  // A local clock that runs fast is corrected by the next reading.
  db.localMs += 100;
  db.advance(200);
  await store.read("key");
  assert.equal(store.now(), db.atMs);
});
