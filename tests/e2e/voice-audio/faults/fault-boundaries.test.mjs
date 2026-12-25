import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { createApiObserverCore } from "../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { hashOpaqueId } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { createRunClock } from "../scenario/call-source.mjs";
import { createUaCaller } from "../scenario/ua-caller.mjs";
import { createFaultBoundaries } from "./fault-boundaries.mjs";
import {
  assessExecutedRecovery,
  createFaultExecutionLedger,
  executeFault,
  FaultExecutionCancelled,
  FaultExecutionUnknown,
} from "./fault-execution.mjs";
import { FAULT_KINDS, scheduleFaults } from "./fault-policy.mjs";
import { openFaultStore } from "./fault-postgres-store.mjs";
import { createOfflineFaultStore } from "./fault-reconciliation.mjs";

// Offline only. The control functions act on a simulated call, so these cases
// prove what the boundaries do with a control's replies and observations. They
// do not prove that a real PBX, network, provider or Worker was disturbed.
// Every injection goes through scheduleFaults and executeFault.

const TRIGGERED_MS = 20;
const EFFECT_MS = 5; // From an action to its observable effect.
const RECOVERY_MS = 70;
const CLEANUP_MS = 80;

const hex = (character) => character.repeat(64);
const OLD_WORKER = hex("5");
const NEW_WORKER = hex("6");
const CLIPS = { barge_in: hex("7"), echo: hex("8") };

const scope = {
  callIdHash: hex("a"),
  sessionIdHash: hex("b"),
  generation: 3,
  connectionIdHash: hex("c"),
  turnId: "utt_r09_02",
  playbackIdHash: hex("3"),
  providerTurnIdHash: hex("d"),
  apiTurnIdHash: hex("e"),
  itemIdHash: hex("1"),
  toolCallIdHash: hex("2"),
  taskRef: "task",
  operationRef: "operation",
  receiptId: "receipt",
  confirmationId: "confirmation",
  proposalVersion: 2,
  playbackGeneration: 7,
};
const isRtp = (kind) => kind.startsWith("rtp_");
const isPlayback = (kind) => kind === "barge_in" || kind === "echo";
const isTool = (kind) => !isRtp(kind) && !isPlayback(kind);

function schedule(
  kind,
  {
    base = 0,
    replySent = false,
    recoveryTimeoutMs = RECOVERY_MS - TRIGGERED_MS,
    ...overrides
  } = {},
) {
  const source = { ...scope, ...overrides };
  const tool = { ...source, toolName: "respond_to_confirmation" };
  const pending = kind === "api_timeout" && !replySent;
  const event = {
    ...source,
    eventId: "trigger",
    atMs: base + TRIGGERED_MS,
    ...(isRtp(kind)
      ? { type: "rtp_frame", direction: "caller", channelIdHash: hex("4") }
      : isPlayback(kind)
        ? { type: "assistant_audio_started", channelIdHash: hex("4") }
        : {
            type: ["provider_disconnect", "api_timeout"].includes(kind)
              ? "receipt_committed"
              : "operation_accepted",
            ...(pending && { replyPending: true }),
            toolEvents: [
              { ...source, type: "argument_delta", sequence: 1 },
              { ...tool, type: "arguments_complete", sequence: 2 },
              { ...tool, type: "tool_dispatched" },
              {
                ...tool,
                type: "tool_execution",
                statusCode: 201,
                outcome: "ok",
              },
              ...(pending
                ? []
                : [{ ...tool, type: "tool_result_sent", sequence: 3 }]),
            ],
          }),
  };
  const [trigger] = scheduleFaults(
    {
      ...source,
      seed: "boundaries",
      startedAtMs: base + 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs,
      cleanupTimeoutMs: CLEANUP_MS - RECOVERY_MS,
      faults: [kind],
      handoff: null,
    },
    [event],
    event.atMs,
  );
  assert.equal(trigger.status, "triggered");
  return trigger;
}

/** Time moves only when a test moves it. */
function manualClock(ms) {
  const timers = new Set();
  const settle = () => new Promise(setImmediate);
  return {
    now: () => ms,
    at(deadlineMs, wake) {
      const timer = { deadlineMs, wake };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    armed: () => timers.size,
    async to(targetMs) {
      await settle();
      while (ms < targetMs) {
        ms++;
        for (const timer of [...timers])
          if (timer.deadlineMs <= ms && timers.delete(timer)) timer.wake();
        await settle();
      }
    },
  };
}

// Each action, the function that observes it and the effect it has.
const ACTIONS = {
  "hangup.hangup": ["ended", ({ callIdHash }) => ({ callIdHash })],
  ...Object.fromEntries(
    ["barge_in.play", "echo.play"].map((path) => [
      path,
      [
        "started",
        ({ callIdHash }, { media }) => ({
          callIdHash,
          sha256: media.transcoded_sha256,
        }),
      ],
    ]),
  ),
  ...Object.fromEntries(
    FAULT_KINDS.filter(isRtp).map((kind) => [
      `${kind}.apply`,
      [
        "affected",
        ({ callIdHash, kind, direction, channelIdHash }) => ({
          callIdHash,
          kind,
          direction,
          channelIdHash,
          affectedPackets: 4,
        }),
      ],
    ]),
  ),
  "provider_disconnect.close": [
    "closed",
    ({ callIdHash, sessionIdHash, generation, connectionIdHash }) => ({
      callIdHash,
      sessionIdHash,
      generation,
      connectionIdHash,
    }),
  ],
  "api_timeout.hold": [
    "expired",
    (trigger) => ({
      callIdHash: trigger.callIdHash,
      sessionIdHash: trigger.sessionIdHash,
      generation: trigger.generation,
      toolCallIdHash: trigger.toolCallIdHash,
      operationRef: trigger.operationRef,
      receiptId: trigger.receiptId,
      heldReplies: 1,
    }),
  ],
  "worker_restart.stop": [
    "exited",
    (_trigger, { workerIdHash }) => ({ workerIdHash }),
  ],
  "worker_restart.start": ["ready", () => ({ workerIdHash: NEW_WORKER })],
};
const actionsOf = (kind) =>
  Object.keys(ACTIONS).filter((path) => path.startsWith(`${kind}.`));
// Everything a successful injection does to the system under test.
const injected = (kind) => [
  ...actionsOf(kind),
  ...(isRtp(kind) ? [`${kind}.remove`] : []),
];

/**
 * A simulated call. `override[path]` replaces one function and receives the
 * normal one first. `effect[path]` changes what is observed after an action.
 */
function rig({
  base = 0,
  override = {},
  effect = {},
  effectMs = EFFECT_MS,
  clock,
} = {}) {
  clock ??= manualClock(base + TRIGGERED_MS);
  const calls = [];
  const signals = [];
  const watching = {};
  const connection = { ...scope, workerIdHash: OLD_WORKER };
  const network = new Set(["someone-else"]);
  const workers = new Set([OLD_WORKER]);
  const controls = { connection: () => connection };

  const add = (path, normal) => {
    const [kind, name] = path.split(".");
    controls[kind] ??= isPlayback(kind)
      ? { media: { transcoded_sha256: CLIPS[kind], overlays: [] } }
      : {};
    controls[kind][name] = (trigger, context) => {
      calls.push(path);
      if (context.signal) signals.push(context.signal);
      return override[path]
        ? override[path](() => normal(trigger, context), trigger, context)
        : normal(trigger, context);
    };
  };
  for (const [path, [observer, describe]] of Object.entries(ACTIONS)) {
    const [kind] = path.split(".");
    const seen = `${kind}.${observer}`;
    add(seen, () => (watching[seen] = Promise.withResolvers()).promise);
    add(path, (trigger, context) => {
      if (isRtp(kind)) network.add(context.claimId);
      if (path === "worker_restart.start")
        assert.equal(workers.size, 0, "started beside the old worker");
      const show = () => {
        if (path === "worker_restart.stop") workers.delete(OLD_WORKER);
        if (path === "worker_restart.start") workers.add(NEW_WORKER);
        watching[seen]?.resolve({
          ...describe(trigger, context),
          atMs: clock.now(),
          ...effect[path],
        });
      };
      if (effectMs === 0) show();
      else clock.at(clock.now() + effectMs, show);
      return "sent";
    });
    if (isRtp(kind))
      add(`${kind}.remove`, (_trigger, { claimId }) => {
        network.delete(claimId);
        return !network.has(claimId);
      });
  }
  const store = createOfflineFaultStore(clock.now);
  const boundaries = createFaultBoundaries({ controls, clock });
  return {
    base,
    clock,
    calls,
    signals,
    connection,
    network,
    workers,
    controls,
    store,
    boundaries,
    done: () => calls.filter((path) => !/ed$|ready$/u.test(path)),
    inject: (kind, options = {}) =>
      executeFault(
        options.ledger ?? createFaultExecutionLedger(options.store ?? store),
        "run",
        options.trigger ?? schedule(kind, { base }),
        options.boundaries ?? boundaries,
        options.now ?? clock.now,
      ),
  };
}

const forEachKind = (title, run) => {
  for (const kind of FAULT_KINDS)
    test(`${kind}: ${title}`, (t) => run(kind, t));
};
function assertNothingLeft({ clock, network, signals }) {
  assert.equal(clock.armed(), 0, "no deadline is left armed");
  assert.deepEqual([...network], ["someone-else"], "only its own impairment");
  assert.ok(signals.every(({ aborted }) => aborted));
}

test("all nine kinds have a boundary, and any missing control is refused before an injection", () => {
  const { controls, clock, boundaries, calls } = rig();
  assert.deepEqual(Object.keys(boundaries), [...FAULT_KINDS]);
  const refusal = (change) => {
    const copy = Object.fromEntries(
      Object.entries(controls).map(([name, value]) => [
        name,
        typeof value === "function" ? value : { ...value },
      ]),
    );
    const input = { controls: copy, clock: { ...clock } };
    change(input);
    let message;
    assert.throws(
      () => createFaultBoundaries(input),
      (error) => {
        message = error.message;
        return error instanceof TypeError;
      },
    );
    return message.replace("missing_fault_controls:", "");
  };
  for (const kind of FAULT_KINDS) {
    const names = Object.keys(controls[kind]);
    assert.ok(names.length >= 2, kind);
    for (const name of names)
      for (const absent of [undefined, "not a function"])
        assert.equal(
          refusal((input) => (input.controls[kind][name] = absent)),
          `${kind}.${name}`,
        );
    assert.equal(
      refusal((input) => delete input.controls[kind]).split(",").length,
      names.length,
    );
  }
  assert.equal(
    refusal((input) => delete input.controls.connection),
    "connection",
  );
  for (const name of ["now", "at"])
    assert.equal(
      refusal((input) => delete input.clock[name]),
      `clock.${name}`,
    );
  assert.throws(() => createFaultBoundaries(), /clock\.now.*worker_restart/u);
  assert.deepEqual(calls, []);
});

forEachKind(
  "succeeds only once its effect was observed, not when the command was sent",
  async (kind) => {
    const call = rig();
    const record = call.inject(kind);
    await call.clock.to(TRIGGERED_MS + EFFECT_MS - 1);
    assert.equal(call.done()[0], actionsOf(kind)[0], "the command was sent");
    assert.equal(record.status, "pending");
    await call.clock.to(TRIGGERED_MS + 3 * EFFECT_MS);
    assert.equal(record.status, "succeeded");
    assert.equal(record.cleanup, "clean");
    assert.deepEqual(call.done(), injected(kind));
    const atMs = TRIGGERED_MS + EFFECT_MS;
    assert.deepEqual(record.outcome, {
      status: "succeeded",
      kind,
      atMs,
      ...(isRtp(kind) && { affectedPackets: 4 }),
      ...(kind === "worker_restart" && {
        stoppedWorkerIdHash: OLD_WORKER,
        readyAtMs: atMs + EFFECT_MS,
        readyWorkerIdHash: NEW_WORKER,
      }),
    });
    assertNothingLeft(call);
  },
);

test("an effect that follows its action at once is not missed", async () => {
  for (const kind of FAULT_KINDS) {
    const call = rig({ effectMs: 0 });
    const record = call.inject(kind);
    await call.clock.to(TRIGGERED_MS + 1);
    assert.equal(record.status, "succeeded", kind);
    assertNothingLeft(call);
  }
});

test("an accepted command whose effect never shows is unknown at the deadline", async () => {
  for (const path of Object.keys(ACTIONS)) {
    const [kind] = path.split(".");
    const call = rig({ override: { [path]: () => "sent" } });
    const record = call.inject(kind);
    await call.clock.to(RECOVERY_MS - 1);
    assert.equal(record.status, "pending", path);
    await call.clock.to(RECOVERY_MS);
    assert.equal(record.status, "unknown", path);
    assert.equal(record.ok, false);
    assert.ok(record.error instanceof FaultExecutionUnknown);
    assert.equal(record.settledAtMs, RECOVERY_MS);
    assertNothingLeft(call);
  }
});

forEachKind(
  "replays, a rebuilt ledger and a rebuilt boundary never repeat the injection",
  async (kind) => {
    const call = rig();
    const ledger = createFaultExecutionLedger(call.store);
    const first = call.inject(kind, { ledger });
    assert.equal(call.inject(kind, { ledger }), first, "still running");
    await call.clock.to(TRIGGERED_MS + 1);
    // Another process starts while the first injection is still under way.
    const concurrent = call.inject(kind);
    await call.clock.to(TRIGGERED_MS + 3 * EFFECT_MS);
    assert.equal(first.status, "succeeded");
    assert.equal(call.inject(kind, { ledger }), first);
    const restarted = rig({ clock: call.clock });
    const replay = restarted.inject(kind, { store: call.store });
    await call.clock.to(CLEANUP_MS + 5);
    for (const record of [concurrent, replay]) {
      assert.equal(record.status, "unknown");
      assert.equal(record.reason, "receipt_pending");
    }
    // Only the later one could read back when the injection had started.
    assert.equal(concurrent.dispatchedAtMs, null);
    assert.equal(replay.dispatchedAtMs, first.dispatchedAtMs);
    assert.deepEqual(call.done(), injected(kind));
    assert.deepEqual(restarted.calls, []);
  },
);

const secrets = [
  "postgresql://voice:hunter2@10.0.0.5:5432/voice",
  "Authorization: Bearer ya29.secret-token",
  "raw-call-1798000000.42@pbx.internal",
];
const leaked = (record) => {
  const { status, reason, error, outcome, lateResult } = record;
  const text = inspect(
    { status, reason, error, outcome, lateResult, cause: error?.cause },
    { depth: Infinity, showHidden: true },
  );
  return secrets.filter((secret) => text.includes(secret));
};

forEachKind(
  "a control that confirms it did nothing cancels, and the call goes on",
  async (kind) => {
    const [path] = actionsOf(kind);
    const call = rig({
      override: {
        [path]: async () => {
          throw new FaultExecutionCancelled(secrets.join(" "));
        },
      },
    });
    const record = call.inject(kind);
    await call.clock.to(TRIGGERED_MS + 1);
    assert.equal(record.status, "cancelled");
    assert.equal(record.cleanup, "clean");
    assert.equal(record.reason, "not_executed");
    assert.ok(record.error instanceof FaultExecutionCancelled);
    assert.deepEqual(leaked(record), []);
    assert.deepEqual([...call.workers], [OLD_WORKER]);
    assertNothingLeft(call);
  },
);

forEachKind(
  "a lost reply is unknown, even when the effect was observed",
  async (kind) => {
    for (const path of actionsOf(kind))
      for (const lose of [
        () => {
          throw new FaultExecutionUnknown(secrets.join(" "));
        },
        () => Promise.reject(new Error(secrets.join(" "))),
        () => {
          throw new Error(secrets.join(" "));
        },
      ]) {
        const call = rig({
          override: {
            [path]: (normal) => {
              normal();
              return lose();
            },
          },
        });
        const record = call.inject(kind);
        await call.clock.to(TRIGGERED_MS + 3 * EFFECT_MS);
        assert.equal(record.status, "unknown", path);
        assert.equal(record.ok, false);
        assert.ok(record.error instanceof FaultExecutionUnknown);
        assert.equal(record.error.message, `${kind}_unconfirmed`);
        assert.deepEqual(leaked(record), []);
        // The claim is kept, so nobody may try again.
        const replay = call.inject(kind);
        await call.clock.to(TRIGGERED_MS + 3 * EFFECT_MS + 1);
        assert.equal(replay.status, "unknown");
        assert.equal(call.done().filter((name) => name === path).length, 1);
        assertNothingLeft(call);
      }
  },
);

forEachKind(
  "nothing is injected into another call, session or generation",
  async (kind) => {
    const others = {
      "another call": { callIdHash: hex("9") },
      "another session": { sessionIdHash: hex("9") },
      "a newer generation": { generation: scope.generation + 1 },
      "an older generation": { generation: scope.generation - 1 },
      "an unknown generation": { generation: undefined },
      ...(isTool(kind) && {
        "another provider connection": { connectionIdHash: hex("9") },
      }),
    };
    const cases = Object.entries(others).map(([name, change]) => [
      name,
      "connection_mismatch",
      (call) => Object.assign(call.connection, change),
    ]);
    cases.push(
      ...[null, undefined, Promise.resolve({ ...scope })].map((current) => [
        `connection() returning ${inspect(current)}`,
        "connection_mismatch",
        (call) => (call.controls.connection = () => current),
      ]),
      [
        "connection() failing",
        "connection_unavailable",
        (call) =>
          (call.controls.connection = () => {
            throw new Error(secrets.join(" "));
          }),
      ],
    );
    for (const [name, reason, change] of cases) {
      const call = rig();
      change(call);
      const record = call.inject(kind);
      await call.clock.to(TRIGGERED_MS + 1);
      assert.equal(record.status, "cancelled", name);
      assert.equal(record.reason, reason, name);
      assert.deepEqual(leaked(record), []);
      assert.deepEqual(call.calls, [], name);
    }
  },
);

test("an effect of something else, or at an impossible time, proves nothing", async () => {
  const wrong = {
    "hangup.hangup": [{ callIdHash: hex("9") }],
    "barge_in.play": [{ callIdHash: hex("9") }, { sha256: CLIPS.echo }],
    "echo.play": [{ callIdHash: hex("9") }, { sha256: CLIPS.barge_in }],
    "provider_disconnect.close": [
      { callIdHash: hex("9") },
      { sessionIdHash: hex("9") },
      { generation: scope.generation + 1 },
      { connectionIdHash: hex("9") },
    ],
    "api_timeout.hold": [
      { callIdHash: hex("9") },
      { sessionIdHash: hex("9") },
      { generation: scope.generation + 1 },
      { toolCallIdHash: hex("9") },
      { operationRef: "other" },
      { receiptId: "other" },
      { heldReplies: 0 },
      { heldReplies: 2 },
    ],
    "worker_restart.stop": [{ workerIdHash: hex("9") }],
    "worker_restart.start": [
      { workerIdHash: OLD_WORKER },
      { workerIdHash: "pid-4711" },
      { workerIdHash: undefined },
    ],
  };
  for (const kind of FAULT_KINDS.filter(isRtp))
    wrong[`${kind}.apply`] = [
      { callIdHash: hex("9") },
      { kind: kind === "rtp_loss" ? "rtp_jitter" : "rtp_loss" },
      { direction: "callee" },
      { channelIdHash: hex("9") },
      { affectedPackets: 0 },
      { affectedPackets: undefined },
    ];
  assert.deepEqual(Object.keys(wrong).sort(), Object.keys(ACTIONS).sort());
  for (const [path, changes] of Object.entries(wrong))
    for (const change of [
      ...changes,
      { atMs: TRIGGERED_MS - 1 },
      { atMs: RECOVERY_MS - 1 },
      { atMs: TRIGGERED_MS + 0.5 },
      { atMs: undefined },
    ]) {
      const [kind] = path.split(".");
      const call = rig({ effect: { [path]: change } });
      const record = call.inject(kind);
      await call.clock.to(TRIGGERED_MS + 3 * EFFECT_MS);
      assert.equal(record.status, "unknown", `${path} ${inspect(change)}`);
      assertNothingLeft(call);
    }
  for (const effect of [null, undefined, "closed", true]) {
    const call = rig({ override: { "hangup.ended": async () => effect } });
    const record = call.inject("hangup");
    await call.clock.to(TRIGGERED_MS + 1);
    assert.equal(record.status, "unknown");
  }
});

test("an effect exactly at the deadline is too late, even when the timer wakes later", async () => {
  for (const [atMs, status] of [
    [RECOVERY_MS - 1, "succeeded"],
    [RECOVERY_MS, "unknown"],
  ]) {
    const manual = manualClock(TRIGGERED_MS);
    const clock = {
      ...manual,
      at: (deadlineMs, wake) => manual.at(deadlineMs + 1, wake),
    };
    const { callIdHash } = scope;
    const call = rig({
      clock,
      override: {
        "hangup.ended": () =>
          new Promise((resolve) =>
            manual.at(atMs, () => resolve({ callIdHash, atMs })),
          ),
      },
    });
    const record = call.inject("hangup");
    await manual.to(RECOVERY_MS);
    assert.equal(record.status, status);
  }
});

test("only the action can say that nothing was done, never its observer", async () => {
  for (const [path, [observer]] of Object.entries(ACTIONS)) {
    const [kind] = path.split(".");
    const call = rig({
      override: {
        // The observer fails while the action is still waiting for its reply.
        [path]: async (normal) => {
          await new Promise((resolve) =>
            call.clock.at(call.clock.now() + 2, resolve),
          );
          return normal();
        },
        [`${kind}.${observer}`]: async () => {
          throw new FaultExecutionCancelled(secrets.join(" "));
        },
      },
    });
    const record = call.inject(kind);
    await call.clock.to(TRIGGERED_MS + 3 * EFFECT_MS);
    assert.equal(record.status, "unknown", path);
    assert.deepEqual(leaked(record), []);
    assertNothingLeft(call);
  }
});

test("nothing can reconnect between the connection check and the action", async () => {
  for (const kind of FAULT_KINDS) {
    const [path] = actionsOf(kind);
    let current = scope.generation;
    const call = rig({
      override: {
        [path]: (normal) => {
          assert.equal(current, scope.generation, path);
          return normal();
        },
      },
    });
    call.controls.connection = () => {
      queueMicrotask(() => current++);
      return { ...call.connection, generation: current };
    };
    const record = call.inject(kind);
    await call.clock.to(TRIGGERED_MS + 3 * EFFECT_MS);
    assert.equal(record.status, "succeeded");
  }
});

test("a fault without an observer, or too late to be observed, is not injected", async () => {
  for (const kind of FAULT_KINDS) {
    const [path] = actionsOf(kind);
    const observer = `${kind}.${ACTIONS[path][0]}`;
    const blind = rig({
      override: {
        [observer]: () => {
          throw new Error(secrets.join(" "));
        },
      },
    });
    const record = blind.inject(kind);
    await blind.clock.to(TRIGGERED_MS + 1);
    assert.equal(record.reason, "observer_unavailable");
    assert.equal(record.status, "cancelled");
    assert.deepEqual(leaked(record), []);
    assert.deepEqual(blind.done(), []);
    assertNothingLeft(blind);

    // The claim was made in time, but the deadline passed before the action.
    const late = rig();
    await late.clock.to(RECOVERY_MS);
    const now = () => Math.min(late.clock.now(), RECOVERY_MS - 1);
    const overdue = late.inject(kind, { now });
    await late.clock.to(RECOVERY_MS + 1);
    assert.equal(overdue.status, "cancelled");
    assert.equal(overdue.reason, "recovery_timeout");
    assert.deepEqual(late.calls, []);
  }
});

test("no control can make a boundary wait past its deadline, and only the given clock counts", async (t) => {
  for (const timer of ["setTimeout", "setInterval"])
    t.mock.method(globalThis, timer, () => {
      throw new Error("a boundary may not start its own timer");
    });
  for (const kind of FAULT_KINDS) {
    const observers = actionsOf(kind).map(
      (path) => `${kind}.${ACTIONS[path][0]}`,
    );
    for (const path of [...injected(kind), ...observers]) {
      const hangs = Promise.withResolvers();
      const call = rig({ override: { [path]: () => hangs.promise } });
      const record = call.inject(kind);
      const dueMs = path.endsWith(".remove") ? CLEANUP_MS : RECOVERY_MS;
      await call.clock.to(dueMs - 1);
      assert.equal(record.status, "pending", path);
      await call.clock.to(dueMs);
      assert.equal(record.status, "unknown", path);
      assert.equal(call.clock.armed(), 0, path);
      // Its late failure reaches nobody, and must not end the process.
      hangs.reject(new Error("late"));
      await call.clock.to(dueMs + 1);
      assert.equal(record.status, "unknown");
    }
  }
});

for (const kind of FAULT_KINDS.filter(isRtp)) {
  const apply = `${kind}.apply`;
  const remove = `${kind}.remove`;

  test(`${kind}: a removal that is not confirmed never succeeds, cancels or counts as clean`, async () => {
    const failures = {
      "reports it is still there": () => false,
      "reports nothing": () => undefined,
      throws: () => {
        throw new Error(secrets.join(" "));
      },
      "says it was cancelled": async () => {
        throw new FaultExecutionCancelled(secrets.join(" "));
      },
    };
    const applied = {
      succeeded: (normal) => normal(),
      failed: (normal) => {
        normal();
        throw new Error("apply failed");
      },
      cancelled: () => {
        throw new FaultExecutionCancelled("not applied");
      },
    };
    for (const [ending, applying] of Object.entries(applied))
      for (const [failure, removing] of Object.entries(failures)) {
        const call = rig({
          override: { [apply]: applying, [remove]: removing },
        });
        const record = call.inject(kind);
        await call.clock.to(TRIGGERED_MS + EFFECT_MS);
        assert.equal(record.status, "unknown", `${ending}, ${failure}`);
        assert.equal(record.cleanup, "pending");
        assert.deepEqual(leaked(record), []);
        assert.deepEqual(call.done(), [apply, remove]);
      }
  });

  test(`${kind}: an apply that finishes after its deadline is removed again`, async () => {
    for (const ending of ["resolve", "reject"]) {
      const slow = Promise.withResolvers();
      const call = rig({
        override: {
          [apply]: async (normal, _trigger, { claimId }) => {
            await slow.promise.catch(() => {});
            normal();
            assert.ok(call.network.has(claimId));
            if (ending === "reject") throw new Error("late");
          },
        },
      });
      const record = call.inject(kind);
      await call.clock.to(RECOVERY_MS + 1);
      assert.equal(record.status, "unknown");
      assert.deepEqual(call.done(), [apply, remove], "removed at the deadline");
      slow[ending]();
      await call.clock.to(RECOVERY_MS + 1);
      assert.deepEqual(call.done(), [apply, remove, remove]);
      assert.deepEqual([...call.network], ["someone-else"]);
    }
  });
}

test("worker_restart starts the new worker only after the old one is known to be gone", async () => {
  const call = rig();
  const record = call.inject("worker_restart");
  await call.clock.to(TRIGGERED_MS + EFFECT_MS - 1);
  assert.deepEqual(call.done(), ["worker_restart.stop"]);
  await call.clock.to(TRIGGERED_MS + EFFECT_MS);
  assert.deepEqual([...call.workers], []);
  assert.deepEqual(call.done(), injected("worker_restart"));
  await call.clock.to(TRIGGERED_MS + 2 * EFFECT_MS);
  assert.deepEqual([...call.workers], [NEW_WORKER]);
  assert.equal(record.status, "succeeded");

  // Another worker's exit is not the exit of the one that serves this call.
  const other = rig({
    effect: { "worker_restart.stop": { workerIdHash: hex("9") } },
  });
  const unproven = other.inject("worker_restart");
  await other.clock.to(TRIGGERED_MS + 3 * EFFECT_MS);
  assert.equal(unproven.status, "unknown");
  assert.deepEqual(other.done(), ["worker_restart.stop"]);

  // The old worker is gone, so "not started" is not "not executed".
  for (const path of ["worker_restart.start", "worker_restart.ready"]) {
    const half = rig({
      override: {
        [path]: () => {
          throw new FaultExecutionCancelled("not started");
        },
      },
    });
    const stopped = half.inject("worker_restart");
    await half.clock.to(TRIGGERED_MS + 3 * EFFECT_MS);
    assert.equal(stopped.status, "unknown", path);
    assertNothingLeft(half);
  }

  for (const workerIdHash of [undefined, "pid-4711"]) {
    const unnamed = rig();
    unnamed.connection.workerIdHash = workerIdHash;
    const refused = unnamed.inject("worker_restart");
    await unnamed.clock.to(TRIGGERED_MS + 1);
    assert.equal(refused.status, "cancelled");
    assert.equal(refused.reason, "worker_unidentified");
    assert.deepEqual(unnamed.calls, []);
  }
});

test("provider_disconnect names the connection of the trigger, not the newest one", async () => {
  const open = new Map([
    [2, hex("9")],
    [3, scope.connectionIdHash],
  ]);
  const call = rig({
    override: {
      "provider_disconnect.close": (normal, trigger) => {
        assert.equal(open.get(trigger.generation), trigger.connectionIdHash);
        open.delete(trigger.generation);
        return normal();
      },
    },
  });
  const record = call.inject("provider_disconnect");
  await call.clock.to(TRIGGERED_MS + EFFECT_MS);
  assert.equal(record.status, "succeeded");
  assert.deepEqual([...open.keys()], [2]);
});

test("api_timeout holds one committed reply behind the real API observer and sends nothing", async () => {
  const session = "session-1";
  const ids = { committed: "call-1", unrelated: "call-2", lookup: "call-3" };
  const upstream = [];
  const core = createApiObserverCore({
    upstreamBaseUrl: "http://127.0.0.1:9/api",
    requireExactShaMatch: false,
    fetchImpl: async (_url, { body }) => {
      const { trustedContext, toolCall } = JSON.parse(body);
      upstream.push([trustedContext.providerCallId, toolCall.name]);
      return Response.json({ data: { outcome: "ok" } }, { status: 201 });
    },
  });
  // Stands where the formal wiring has to: between the reply and the Worker.
  const holds = new Map();
  const replies = {};
  const request = async (name, tool) => {
    const reply = await core.handleRequest({
      method: "POST",
      url: `/callcenter/voice/sessions/${session}/tool-executions`,
      body: JSON.stringify({
        toolCall: { name: tool, args: {} },
        trustedContext: { providerCallId: ids[name] },
      }),
    });
    const hold = holds.get(core.getObservations().at(-1).call_id_sha256);
    if (hold) return hold();
    replies[name] = reply.statusCode;
  };

  const toolCallIdHash = hashOpaqueId(ids.committed);
  const heldAt = [];
  const call = rig({
    override: {
      "api_timeout.hold": (normal, trigger, { signal }) => {
        const id = trigger.toolCallIdHash;
        holds.set(id, () => {
          holds.delete(id); // One reply only.
          heldAt.push(call.clock.now());
          normal(); // The Worker gives up EFFECT_MS later.
        });
        signal.addEventListener("abort", () => holds.delete(id));
      },
    },
  });
  call.connection.toolCallIdHash = toolCallIdHash;
  const options = {
    trigger: schedule("api_timeout", { toolCallIdHash }),
    ledger: createFaultExecutionLedger(call.store),
  };
  const record = call.inject("api_timeout", options);
  await call.clock.to(TRIGGERED_MS + 1);
  await request("unrelated", "get_booking");
  assert.equal(record.status, "pending", "no reply was held yet");
  await request("committed", "respond_to_confirmation");
  await call.clock.to(TRIGGERED_MS + 1 + EFFECT_MS);
  assert.equal(record.status, "succeeded");
  // The status lookup that reconciles the operation gets its reply.
  await request("lookup", "get_operation_status");
  assert.equal(call.inject("api_timeout", options), record);
  await call.clock.to(CLEANUP_MS);
  assert.deepEqual(replies, { unrelated: 201, lookup: 201 });
  assert.deepEqual(heldAt, [TRIGGERED_MS + 1]);
  assert.deepEqual(upstream, [
    [ids.unrelated, "get_booking"],
    [ids.committed, "respond_to_confirmation"],
    [ids.lookup, "get_operation_status"],
  ]);
  assert.equal(holds.size, 0);

  // Once the reply has been sent there is nothing left to hold.
  const sent = rig();
  const late = sent.inject("api_timeout", {
    trigger: schedule("api_timeout", { replySent: true }),
  });
  await sent.clock.to(TRIGGERED_MS + 1);
  assert.equal(late.status, "cancelled");
  assert.equal(late.reason, "reply_already_sent");
  assert.deepEqual(sent.calls, []);
});

test("raw identifiers and secrets in an observation are not reported", async () => {
  for (const kind of FAULT_KINDS) {
    const extra = { callId: secrets[2], url: secrets[0], header: secrets[1] };
    const call = rig({
      effect: Object.fromEntries(actionsOf(kind).map((path) => [path, extra])),
    });
    const record = call.inject(kind);
    await call.clock.to(TRIGGERED_MS + 3 * EFFECT_MS);
    assert.equal(record.status, "succeeded");
    assert.deepEqual(leaked(record), []);
    for (const hash of [scope.callIdHash, scope.sessionIdHash])
      assert.equal(JSON.stringify(record.outcome).includes(hash), false);
  }
  // A raw worker name instead of its digest is refused, not reported.
  const call = rig({
    effect: { "worker_restart.start": { workerIdHash: secrets[2] } },
  });
  const record = call.inject("worker_restart");
  await call.clock.to(TRIGGERED_MS + 3 * EFFECT_MS);
  assert.equal(record.status, "unknown");
  assert.deepEqual(leaked(record), []);
});

// The PostgreSQL client below the DEV-12 store, reduced to one committed table.
// The store's own tests cover its SQL; the voice-audio-d1 job runs it for real.
function openStoreOn(t, clock) {
  const runId = "0123abcd-0123-4bcd-8bcd-0123456789ab";
  const database = `voice_audio_${runId.replaceAll("-", "")}`;
  const rows = new Map();
  const reply = (values) => ({ rows: values, rowCount: values.length });
  const { Pool } = createRequire(
    new URL("../../../../apps/api/package.json", import.meta.url),
  )("pg");
  t.mock.method(performance, "now", clock.now);
  t.mock.method(Pool.prototype, "end", async () => {});
  t.mock.method(Pool.prototype, "query", async (sql, values = []) => {
    const now_ms = clock.now();
    const [key, claim_id, third, decided_at_ms, trigger_snapshot] = values;
    if (sql.includes("current_database()")) return reply([{ name: database }]);
    if (sql.includes("to_regclass")) return reply([{ now_ms, ready: true }]);
    const row = rows.get(key);
    if (sql.startsWith("INSERT INTO voice_audio_faults.executions")) {
      if (row) return reply([]);
      rows.set(key, {
        claim_id,
        action: third,
        decided_at_ms,
        trigger_snapshot,
        completion: null,
      });
      return reply([{}]);
    }
    if (sql.includes("SET completion = $3")) {
      if (row?.claim_id !== claim_id || row.completion) return reply([]);
      row.completion = third;
      return reply([{}]);
    }
    if (sql.includes("SET completion_committed_at_ms")) {
      row.completion_committed_at_ms = now_ms;
      return reply([{ now_ms }]);
    }
    if (sql.includes("LEFT JOIN"))
      return reply([{ now_ms, claim_id: null, receipt: null, ...row }]);
    throw new Error(`Unexpected statement: ${sql}`);
  });
  const connectionString = `postgresql://synthetic@127.0.0.1/${database}`;
  return { rows, open: () => openFaultStore({ runId, connectionString }) };
}

test("the DEV-12 store keeps a restarted run from injecting any kind again", async (t) => {
  const base = 1_798_000_000_000;
  for (const finished of [true, false]) {
    const clock = manualClock(base + TRIGGERED_MS);
    const { rows, open } = openStoreOn(t, clock);
    const store = await open();
    const first = rig({ base, clock });
    const run = (call, opened, now) =>
      FAULT_KINDS.map((kind) => call.inject(kind, { store: opened, now }));
    const records = run(first, store, store.now);
    // Either every injection ended, or the process died in the middle of it.
    await clock.to(
      base + TRIGGERED_MS + (finished ? 3 * EFFECT_MS : EFFECT_MS - 1),
    );
    for (const { status, kind } of records)
      assert.equal(status, finished ? "succeeded" : "pending", kind);
    const before = [...first.done()].sort();
    assert.deepEqual(
      before,
      finished
        ? FAULT_KINDS.flatMap(injected).sort()
        : FAULT_KINDS.map((kind) => actionsOf(kind)[0]).sort(),
    );
    assert.equal(rows.size, FAULT_KINDS.length);

    // New connection, new ledgers, new boundaries and a repeated schedule.
    const reopened = await open();
    const second = rig({ base, clock });
    const replays = run(second, reopened, reopened.now);
    await clock.to(clock.now());
    await Promise.all(replays.map(({ promise }) => promise));
    for (const [index, replay] of replays.entries()) {
      assert.equal(replay.status, "unknown");
      assert.equal(replay.reason, "receipt_pending");
      assert.equal(replay.kind, FAULT_KINDS[index]);
    }
    assert.deepEqual(second.calls, []);
    assert.equal(rows.size, FAULT_KINDS.length);
    await clock.to(base + CLEANUP_MS);
    t.mock.restoreAll();
  }
});

test("a restarted worker is then judged by the formal recovery assessment", async () => {
  const call = rig();
  const trigger = schedule("worker_restart");
  const record = call.inject("worker_restart", { trigger });
  await call.clock.to(TRIGGERED_MS + 2 * EFFECT_MS);
  const { atMs, readyAtMs, stoppedWorkerIdHash, readyWorkerIdHash } =
    record.outcome;
  const booking = {
    action: "create_owned_order",
    intentId: "intent",
    operationRef: scope.operationRef,
    confirmationId: scope.confirmationId,
    proposalVersion: scope.proposalVersion,
    draftVersion: 1,
    receiptId: scope.receiptId,
    receiptVersion: 1,
    orderId: "order",
    orderVersion: 1,
    qualificationSha256: hex("3"),
    requirementsSha256: hex("4"),
    callState: "awaiting_dispatch",
    hangup: null,
    dispatchWorkId: "dispatch",
  };
  const { callIdHash } = scope;
  const assess = (workerIdHash) =>
    assessExecutedRecovery(
      record,
      trigger,
      {
        confirmation: {
          ...scope,
          decision: "confirm",
          atMs: 13,
          expiresMs: 19,
        },
        before: { ...scope, atMs: TRIGGERED_MS, booking },
        fault: {
          ...scope,
          type: "worker_stopped",
          triggerId: trigger.triggerId,
          atMs,
          workerIdHash: stoppedWorkerIdHash,
        },
        recovery: {
          ...scope,
          type: "worker_ready",
          triggerId: trigger.triggerId,
          atMs: readyAtMs,
          workerIdHash,
          dispatches: [],
          booking,
          commands: [
            {
              callIdHash,
              commandId: scope.receiptId,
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
          atMs: readyAtMs + 1,
          openChannels: 0,
          openBridges: 0,
          openExternalMedia: 0,
          openProviderSessions: 0,
          orphanedFixtures: 0,
          orphanedOffers: 0,
          orphanedRecordings: 0,
        },
      },
      readyAtMs + 1,
    );
  assert.equal(assess(readyWorkerIdHash).ok, true);
  assert.equal(assess(stoppedWorkerIdHash).firstFailedStage, "recovery");
});

// A stand-in for the caller process: the same command lines and frames as
// ua_caller.py, without SIP. createUaCaller itself is the real one.
const UA = (log, ignored) => `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const now = () => Number(process.hrtime.bigint() / 1000n);
const report = (frame) => console.log(JSON.stringify({ at_us: now(), ...frame }));
let ignored = ${ignored};
report({ type: "answered", status: 200 });
for await (const line of createInterface({ input: process.stdin })) {
  const { type, sha256 } = JSON.parse(line);
  appendFileSync(${JSON.stringify(log)}, type + "\\n");
  if (ignored-- > 0) continue;
  if (type === "play") report({ type: "played", sha256, started_us: now() });
  if (type === "hangup") {
    report({ type: "ended", status: 200 });
    process.exit(0);
  }
}
`;

for (const obeys of [true, false])
  test(`barge_in and hangup on the real UA caller are ${obeys ? "confirmed by its frames" : "unknown when no frame follows"}`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "fault-boundaries-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const python = join(directory, "ua.mjs");
    const log = join(directory, "commands.log");
    writeFileSync(python, UA(log, obeys ? 0 : 2), { mode: 0o700 });

    const clock = createRunClock();
    const frames = new EventTarget();
    // The first frame of one of these types that arrives from now on.
    const next = (types, signal) =>
      new Promise((resolve) => {
        for (const type of types)
          frames.addEventListener(type, (event) => resolve(event.detail), {
            signal,
          });
      });
    const ua = createUaCaller({
      directory,
      playbackAssets: [
        { transcoded: { sha256: CLIPS.barge_in, location: "clip.ulaw" } },
      ],
      assetRoot: pathToFileURL(`${directory}/`),
      clock,
      python,
      onFrame: (detail) =>
        frames.dispatchEvent(new CustomEvent(detail.type, { detail })),
    });
    const answered = next(["answered"]);
    ua.dial("raw-call@test");
    await answered;

    const { callIdHash } = scope;
    const { controls } = rig({ clock });
    Object.assign(controls.barge_in, {
      play: (_trigger, { media }) => ua.play(media),
      started: async (_trigger, { signal }) => {
        const { sha256, startedAtMs } = await next(["played"], signal);
        return { callIdHash, sha256, atMs: startedAtMs };
      },
    });
    Object.assign(controls.hangup, {
      hangup: () => ua.hangup(),
      // `ended` is the BYE. `closed` has no time of its own.
      ended: async (_trigger, { signal }) => {
        const { atMs = clock.now() } = await next(["ended", "closed"], signal);
        return { callIdHash, atMs };
      },
    });
    const boundaries = createFaultBoundaries({ controls, clock });
    const ledger = createFaultExecutionLedger(
      createOfflineFaultStore(clock.now),
    );
    try {
      for (const kind of ["barge_in", "hangup"]) {
        const trigger = schedule(kind, {
          base: clock.now() - TRIGGERED_MS,
          recoveryTimeoutMs: obeys ? 10_000 : 150,
        });
        const inject = () =>
          executeFault(ledger, "run", trigger, boundaries, clock.now);
        const record = inject();
        await record.promise;
        assert.equal(record.status, obeys ? "succeeded" : "unknown", kind);
        await inject().promise;
      }
      assert.equal(readFileSync(log, "utf8"), "play\nhangup\n");
    } finally {
      // The stand-in ignores at most two commands.
      for (let sent = 0; sent < 3; sent++) ua.hangup();
      await ua.exited;
    }
  });
