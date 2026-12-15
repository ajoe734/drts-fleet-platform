import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { judgeReadiness } from "../asterisk/readiness.mjs";
import {
  buildSmokePlan,
  loadSmokePlan,
  SMOKE_STEP_IDS,
} from "./smoke-plan.mjs";
import {
  createLifecycleCancellation,
  createManualScheduler,
  runLifecycle,
} from "./lifecycle.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// createManualScheduler
// ---------------------------------------------------------------------------

test("createManualScheduler fires due timers in deadline order, ties broken by registration order", () => {
  const scheduler = createManualScheduler(10);
  const fired = [];
  scheduler.setTimer(20, () => fired.push("a")); // due at 30
  scheduler.setTimer(5, () => fired.push("b")); // due at 15
  scheduler.setTimer(20, () => fired.push("c")); // due at 30, registered after "a"
  scheduler.advance(25);
  assert.deepEqual(fired, ["b", "a", "c"]);
  assert.equal(scheduler.now(), 35);
});

test("createManualScheduler.clearTimer prevents a cleared timer from firing", () => {
  const scheduler = createManualScheduler(0);
  const fired = [];
  const token = scheduler.setTimer(10, () => fired.push("x"));
  scheduler.clearTimer(token);
  scheduler.advance(20);
  assert.deepEqual(fired, []);
});

test("createManualScheduler rejects invalid construction and timer inputs", () => {
  assert.throws(() => createManualScheduler(-1), TypeError);
  assert.throws(() => createManualScheduler(1.5), TypeError);
  const scheduler = createManualScheduler();
  assert.throws(() => scheduler.setTimer(-1, () => {}), TypeError);
  assert.throws(() => scheduler.setTimer(10, null), TypeError);
  assert.throws(() => scheduler.advance(-1), TypeError);
  assert.throws(() => scheduler.advance(1.5), TypeError);
});

// ---------------------------------------------------------------------------
// createLifecycleCancellation
// ---------------------------------------------------------------------------

test("createLifecycleCancellation.cancel is idempotent and notifies each listener once", () => {
  const cancellation = createLifecycleCancellation();
  const seen = [];
  cancellation.onCancel((reason) => seen.push(reason));
  cancellation.cancel("first");
  cancellation.cancel("second");
  assert.deepEqual(seen, ["first"]);
  assert.equal(cancellation.reason, "first");
  assert.equal(cancellation.cancelled, true);
});

test("createLifecycleCancellation.onCancel fires immediately when already cancelled", () => {
  const cancellation = createLifecycleCancellation();
  cancellation.cancel("done");
  const seen = [];
  cancellation.onCancel((reason) => seen.push(reason));
  assert.deepEqual(seen, ["done"]);
});

// ---------------------------------------------------------------------------
// runLifecycle input validation
// ---------------------------------------------------------------------------

const okStage = {
  id: "s",
  timeoutMs: 1000,
  acquire: async () => "resource",
  release: async () => {},
};

test("runLifecycle rejects malformed input", async () => {
  const scheduler = createManualScheduler(0);
  const base = {
    runId: "r",
    scheduler,
    overallTimeoutMs: 1000,
    stages: [okStage],
  };
  await assert.rejects(runLifecycle({ ...base, runId: "" }), TypeError);
  await assert.rejects(runLifecycle({ ...base, scheduler: {} }), TypeError);
  await assert.rejects(runLifecycle({ ...base, stages: [] }), TypeError);
  await assert.rejects(
    runLifecycle({ ...base, overallTimeoutMs: 0 }),
    TypeError,
  );
  await assert.rejects(
    runLifecycle({ ...base, stages: [okStage, okStage] }),
    /duplicate_stage_id:s/,
  );
  await assert.rejects(
    runLifecycle({ ...base, stages: [{ id: "x", timeoutMs: 1000 }] }),
    TypeError,
  );
  await assert.rejects(
    runLifecycle({
      ...base,
      stages: [{ ...okStage, timeoutMs: 0 }],
    }),
    TypeError,
  );
  await assert.rejects(
    runLifecycle({ ...base, onStageSettled: "not-a-function" }),
    TypeError,
  );
});

// ---------------------------------------------------------------------------
// Normal completion
// ---------------------------------------------------------------------------

test("runLifecycle acquires every stage in order and dispose releases them in reverse, idempotently", async () => {
  const scheduler = createManualScheduler(0);
  const order = [];
  const releaseCalls = [];
  const stages = ["A", "B", "C"].map((id) => ({
    id,
    timeoutMs: 1000,
    acquire: async () => {
      order.push(id);
      return `${id}-resource`;
    },
    release: async (resource) => {
      releaseCalls.push(resource);
    },
  }));

  const result = await runLifecycle({
    runId: "run-ready",
    scheduler,
    overallTimeoutMs: 10_000,
    stages,
  });

  assert.equal(result.status, "ready");
  assert.equal(result.firstFailure, null);
  assert.deepEqual(result.cleanup, []);
  assert.deepEqual(order, ["A", "B", "C"]);
  assert.deepEqual(
    result.stages.map((s) => s.status),
    ["acquired", "acquired", "acquired"],
  );
  assert.deepEqual(
    [...result.resources.entries()],
    [
      ["A", "A-resource"],
      ["B", "B-resource"],
      ["C", "C-resource"],
    ],
  );

  await result.dispose();
  assert.deepEqual(releaseCalls, ["C-resource", "B-resource", "A-resource"]);

  await result.dispose();
  assert.deepEqual(
    releaseCalls,
    ["C-resource", "B-resource", "A-resource"],
    "a second dispose() call must not release anything a second time",
  );
});

// ---------------------------------------------------------------------------
// Partial creation failure (plain rejection, no timeout involved)
// ---------------------------------------------------------------------------

test("a stage rejection stops the next stage and cleans up what was already acquired, in reverse order", async () => {
  const scheduler = createManualScheduler(0);
  const releaseOrder = [];
  let cCalled = false;
  const stages = [
    {
      id: "A",
      timeoutMs: 1000,
      acquire: async () => "a",
      release: async (resource) => releaseOrder.push(resource),
    },
    {
      id: "B",
      timeoutMs: 1000,
      acquire: async () => "b",
      release: async (resource) => releaseOrder.push(resource),
    },
    {
      id: "C",
      timeoutMs: 1000,
      acquire: async () => {
        throw new Error("C cannot initialize");
      },
      release: async () => {
        cCalled = true;
      },
    },
    {
      id: "D",
      timeoutMs: 1000,
      acquire: async () => {
        throw new Error("D must never be called");
      },
      release: async () => {},
    },
  ];

  const result = await runLifecycle({
    runId: "run-partial",
    scheduler,
    overallTimeoutMs: 10_000,
    stages,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "C");
  assert.equal(result.firstFailure.reason, "acquire_rejected");
  assert.match(result.firstFailure.error.message, /C cannot initialize/);
  assert.deepEqual(
    result.stages.map((s) => ({ id: s.id, status: s.status })),
    [
      { id: "A", status: "acquired" },
      { id: "B", status: "acquired" },
      { id: "C", status: "failed" },
      { id: "D", status: "skipped" },
    ],
  );
  assert.equal(
    cCalled,
    false,
    "a stage whose acquire rejected is never released",
  );
  assert.deepEqual(releaseOrder, ["b", "a"]);
  assert.deepEqual(
    result.cleanup.map((c) => c.id),
    ["B", "A"],
  );
});

// ---------------------------------------------------------------------------
// Minimal counterexample: A acquired, B times out then arrives late while
// A's own cleanup simultaneously fails. C must never start, the recorded
// failure must stay B's timeout (not B's own late rejection, not A's
// cleanup failure), and B's late resource must still be reclaimed.
// ---------------------------------------------------------------------------

test("minimal counterexample: late arrival after timeout is reclaimed without starting the next stage or losing the first failure", async () => {
  const scheduler = createManualScheduler(0);
  const bStarted = deferred();
  const bDeferred = deferred();
  const releaseLog = [];
  let cCalled = false;

  const stages = [
    {
      id: "A",
      timeoutMs: 1000,
      acquire: async () => "resource-a",
      release: async () => {
        releaseLog.push({ id: "A", outcome: "attempted" });
        throw new Error("A release boom");
      },
    },
    {
      id: "B",
      timeoutMs: 500,
      acquire: () => {
        bStarted.resolve();
        return bDeferred.promise;
      },
      release: async (resource, info) => {
        releaseLog.push({ id: "B", resource, lateArrival: info.lateArrival });
      },
    },
    {
      id: "C",
      timeoutMs: 1000,
      acquire: async () => {
        cCalled = true;
        return "resource-c";
      },
      release: async () => {},
    },
  ];

  const resultPromise = runLifecycle({
    runId: "run-minimal-counterexample",
    scheduler,
    overallTimeoutMs: 100_000,
    stages,
  });

  await bStarted.promise; // B's own deadline timer is now registered
  scheduler.advance(500); // B's stage deadline elapses: B times out
  for (let i = 0; i < 5; i += 1) await Promise.resolve(); // let the timeout settle first
  bDeferred.resolve("resource-b-late"); // B's init finally completes, after the fact

  const result = await resultPromise;

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
  assert.equal(cCalled, false, "stage C must never start after B's timeout");
  assert.deepEqual(
    result.stages.map((s) => ({ id: s.id, status: s.status })),
    [
      { id: "A", status: "acquired" },
      { id: "B", status: "timed_out" },
      { id: "C", status: "skipped" },
    ],
  );

  assert.equal(result.cleanup.length, 1);
  assert.equal(result.cleanup[0].id, "A");
  assert.equal(result.cleanup[0].status, "release_failed");
  assert.match(result.cleanup[0].error.message, /A release boom/);

  assert.equal(result.lateArrivals.length, 1);
  assert.equal(result.lateArrivals[0].id, "B");
  assert.equal(result.lateArrivals[0].status, "late_released");
  assert.deepEqual(releaseLog, [
    { id: "A", outcome: "attempted" },
    { id: "B", resource: "resource-b-late", lateArrival: true },
  ]);
});

test("a late arrival that itself fails is recorded without overwriting the original timeout", async () => {
  const scheduler = createManualScheduler(0);
  const bStarted = deferred();
  const bDeferred = deferred();

  const stages = [
    {
      id: "B",
      timeoutMs: 100,
      acquire: () => {
        bStarted.resolve();
        return bDeferred.promise;
      },
      release: async () => {},
    },
  ];

  const resultPromise = runLifecycle({
    runId: "run-late-failure",
    scheduler,
    overallTimeoutMs: 100_000,
    stages,
  });

  await bStarted.promise;
  scheduler.advance(100);
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  bDeferred.reject(new Error("late init also failed"));

  const result = await resultPromise;
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
  assert.equal(result.lateArrivals[0].status, "late_failed");
  assert.match(result.lateArrivals[0].error.message, /late init also failed/);
});

// ---------------------------------------------------------------------------
// Cancellation mid-stage
// ---------------------------------------------------------------------------

test("cancelling mid-stage stops the next stage and is idempotent across repeated cancel() calls", async () => {
  const scheduler = createManualScheduler(0);
  const cancellation = createLifecycleCancellation();
  const bStarted = deferred();
  const bDeferred = deferred();
  const releaseLog = [];
  let cCalled = false;

  const stages = [
    {
      id: "A",
      timeoutMs: 1000,
      acquire: async () => "a",
      release: async () => releaseLog.push("A"),
    },
    {
      id: "B",
      timeoutMs: 1000,
      acquire: () => {
        bStarted.resolve();
        return bDeferred.promise;
      },
      release: async () => releaseLog.push("B-late"),
    },
    {
      id: "C",
      timeoutMs: 1000,
      acquire: async () => {
        cCalled = true;
      },
      release: async () => {},
    },
  ];

  const resultPromise = runLifecycle({
    runId: "run-cancel",
    scheduler,
    overallTimeoutMs: 10_000,
    stages,
    cancellation,
  });

  await bStarted.promise;
  cancellation.cancel("user_abort");
  cancellation.cancel("second_cancel_is_a_noop");
  bDeferred.resolve("b-late-resource");

  const result = await resultPromise;

  assert.equal(result.status, "cancelled");
  assert.equal(cancellation.reason, "user_abort");
  assert.equal(cCalled, false);
  assert.deepEqual(
    result.stages.map((s) => ({ id: s.id, status: s.status })),
    [
      { id: "A", status: "acquired" },
      { id: "B", status: "cancelled" },
      { id: "C", status: "skipped" },
    ],
  );
  assert.deepEqual(releaseOf(result.cleanup), ["A"]);
  assert.deepEqual(
    result.lateArrivals.map((l) => l.id),
    ["B"],
  );
  assert.deepEqual(new Set(releaseLog), new Set(["A", "B-late"]));
});

function releaseOf(cleanup) {
  return cleanup.map((entry) => entry.id);
}

// ---------------------------------------------------------------------------
// Cleanup failure is recorded but never hides other resources' cleanup
// ---------------------------------------------------------------------------

test("one resource's release failure does not stop the rest of the reverse cleanup", async () => {
  const scheduler = createManualScheduler(0);
  const releaseOrder = [];
  const stages = [
    {
      id: "A",
      timeoutMs: 1000,
      acquire: async () => "a",
      release: async (resource) => {
        releaseOrder.push(resource);
      },
    },
    {
      id: "B",
      timeoutMs: 1000,
      acquire: async () => "b",
      release: async (resource) => {
        releaseOrder.push(resource);
        throw new Error("B refuses to release");
      },
    },
    {
      id: "C",
      timeoutMs: 1000,
      acquire: async () => {
        throw new Error("C never initializes");
      },
      release: async () => {},
    },
  ];

  const result = await runLifecycle({
    runId: "run-cleanup-failure",
    scheduler,
    overallTimeoutMs: 10_000,
    stages,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "C");
  assert.deepEqual(releaseOrder, ["b", "a"]);
  assert.deepEqual(
    result.cleanup.map((c) => ({ id: c.id, status: c.status })),
    [
      { id: "B", status: "release_failed" },
      { id: "A", status: "released" },
    ],
  );
});

// ---------------------------------------------------------------------------
// Cross-run isolation
// ---------------------------------------------------------------------------

test("two concurrent runs sharing a scheduler never observe or release each other's resources", async () => {
  const scheduler = createManualScheduler(0);
  const released = { run1: [], run2: [] };
  const r1bStarted = deferred();
  const r1bDeferred = deferred();

  const run1Stages = [
    {
      id: "r1-a",
      timeoutMs: 1000,
      acquire: async () => "r1-a-resource",
      release: async () => released.run1.push("r1-a"),
    },
    {
      id: "r1-b",
      timeoutMs: 50,
      acquire: () => {
        r1bStarted.resolve();
        return r1bDeferred.promise;
      },
      release: async () => released.run1.push("r1-b-late"),
    },
  ];

  const run2Stages = [
    {
      id: "r2-a",
      timeoutMs: 100_000,
      acquire: async () => "r2-a-resource",
      release: async () => released.run2.push("r2-a"),
    },
    {
      id: "r2-b",
      timeoutMs: 100_000,
      acquire: async () => "r2-b-resource",
      release: async () => released.run2.push("r2-b"),
    },
  ];

  const run1Promise = runLifecycle({
    runId: "run1",
    scheduler,
    overallTimeoutMs: 100_000,
    stages: run1Stages,
  });
  const run2Promise = runLifecycle({
    runId: "run2",
    scheduler,
    overallTimeoutMs: 100_000,
    stages: run2Stages,
  });

  await r1bStarted.promise;
  scheduler.advance(50); // only run1's 50ms stage deadline elapses
  r1bDeferred.resolve("r1-b-late-resource");

  const [result1, result2] = await Promise.all([run1Promise, run2Promise]);

  assert.equal(result1.status, "failed");
  assert.equal(result1.firstFailure.stageId, "r1-b");
  assert.deepEqual(
    result1.cleanup.map((c) => c.id),
    ["r1-a"],
  );
  assert.deepEqual(new Set(released.run1), new Set(["r1-a", "r1-b-late"]));
  assert.deepEqual(released.run2, []);

  assert.equal(result2.status, "ready");
  assert.deepEqual([...result2.resources.keys()], ["r2-a", "r2-b"]);
  await result2.dispose();
  assert.deepEqual(released.run2, ["r2-b", "r2-a"]);
  assert.deepEqual(
    new Set(released.run1),
    new Set(["r1-a", "r1-b-late"]),
    "run2's dispose must never touch run1's resources",
  );
});

// ---------------------------------------------------------------------------
// Direct reuse of the merged smoke-plan and asterisk readiness contracts.
// This module never redefines either judgment; a stage's acquire() calling
// the real exported function is the only way it can gate on them.
// ---------------------------------------------------------------------------

test("loadSmokePlan's ten selections and order are unaffected by lifecycle.mjs", () => {
  const plan = loadSmokePlan();
  assert.deepEqual(
    plan.map((step) => step.id),
    SMOKE_STEP_IDS,
  );
  assert.deepEqual(plan, loadSmokePlan());
});

test("a stage gated on the real smoke-plan contract blocks the next stage when a case is forged as already run", async () => {
  const scheduler = createManualScheduler(0);
  const mutated = structuredClone(loadCaseMap());
  mutated.cases.find((row) => row.case_id === "VA-B01").harness_status = "pass";
  let nextStarted = false;

  const stages = [
    {
      id: "smoke_plan_ready",
      timeoutMs: 1000,
      acquire: async () => buildSmokePlan(mutated),
      release: async () => {},
    },
    {
      id: "next",
      timeoutMs: 1000,
      acquire: async () => {
        nextStarted = true;
      },
      release: async () => {},
    },
  ];

  const result = await runLifecycle({
    runId: "run-smoke-gate",
    scheduler,
    overallTimeoutMs: 10_000,
    stages,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "smoke_plan_ready");
  assert.match(
    result.firstFailure.error.message,
    /unexpected_execution_status:VA-B01/,
  );
  assert.equal(nextStarted, false);
});

test("a stage gated on the real asterisk readiness contract blocks the next stage when evidence is incomplete", async () => {
  const scheduler = createManualScheduler(0);
  const execution = {
    candidateSha: "a".repeat(40),
    runNamespaceHash: "b".repeat(64),
    callOutcome: "completed",
  };
  let nextStarted = false;

  const stages = [
    {
      id: "asterisk_readiness",
      timeoutMs: 1000,
      acquire: async () => {
        const verdict = judgeReadiness(execution);
        if (verdict.status !== "pass") {
          throw new Error(`asterisk_readiness_${verdict.status}`);
        }
        return verdict;
      },
      release: async () => {},
    },
    {
      id: "next",
      timeoutMs: 1000,
      acquire: async () => {
        nextStarted = true;
      },
      release: async () => {},
    },
  ];

  const result = await runLifecycle({
    runId: "run-readiness-gate",
    scheduler,
    overallTimeoutMs: 10_000,
    stages,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "asterisk_readiness");
  assert.match(result.firstFailure.error.message, /asterisk_readiness_not_run/);
  assert.equal(nextStarted, false);
});

// ---------------------------------------------------------------------------
// Overall deadline bounding
// ---------------------------------------------------------------------------

test("a stage whose own timeout would exceed the overall deadline is bounded by the overall deadline instead", async () => {
  const scheduler = createManualScheduler(0);
  const aStarted = deferred();
  const aDeferred = deferred();

  const stages = [
    {
      id: "A",
      timeoutMs: 10_000, // far longer than the overall budget below
      acquire: () => {
        aStarted.resolve();
        return aDeferred.promise;
      },
      release: async () => {},
    },
  ];

  const resultPromise = runLifecycle({
    runId: "run-overall-bound",
    scheduler,
    overallTimeoutMs: 100,
    stages,
  });

  await aStarted.promise;
  scheduler.advance(100); // the overall deadline, not A's own 10_000ms budget, elapses first
  aDeferred.resolve("late-a");

  const result = await resultPromise;
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "A");
  assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
});

test("a stage reached after the overall deadline already elapsed is skipped without ever starting", async () => {
  const scheduler = createManualScheduler(0);
  let bCalled = false;
  const stages = [
    {
      id: "A",
      timeoutMs: 1000, // bounded down to the 100ms overall budget
      acquire: async () => "a",
      release: async () => {},
    },
    {
      id: "B",
      timeoutMs: 1000,
      acquire: async () => {
        bCalled = true;
      },
      release: async () => {},
    },
  ];

  // onStageSettled is the only seam between two stages; use it to advance
  // the clock past the overall deadline right after A succeeds, so B's own
  // precondition check (not a timed-out race) is what skips it.
  const result = await runLifecycle({
    runId: "run-already-elapsed",
    scheduler,
    overallTimeoutMs: 100,
    stages,
    onStageSettled(report) {
      if (report.id === "A") scheduler.advance(100);
    },
  });

  assert.equal(result.status, "failed");
  assert.deepEqual(
    result.stages.map((s) => ({
      id: s.id,
      status: s.status,
      reason: s.reason ?? null,
    })),
    [
      { id: "A", status: "acquired", reason: null },
      { id: "B", status: "skipped", reason: "overall_deadline_elapsed" },
    ],
  );
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "overall_deadline_elapsed");
  assert.equal(bCalled, false);
});
