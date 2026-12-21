import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLifecycleCancellation,
  createManualScheduler,
  runLifecycle,
} from "./lifecycle.mjs";

// The clock reaches each due time, but the event loop has yet to deliver
// the timer callback. Keep the queued callbacks available for a late delivery.
function delayedScheduler() {
  const clock = createManualScheduler();
  const queued = [];
  return {
    ...clock,
    queued,
    setTimer(delayMs, callback) {
      return clock.setTimer(delayMs, () => queued.push(callback));
    },
  };
}

function setup(durations, scheduler = delayedScheduler()) {
  const calls = [];
  const releases = [];
  const stages = Object.entries(durations).map(([id, elapsed]) => ({
    id,
    timeoutMs: 5,
    async acquire() {
      calls.push(id);
      scheduler.advance(elapsed);
      return id;
    },
    release(resource, { lateArrival }) {
      releases.push({ resource, lateArrival });
    },
  }));
  const options = {
    runId: "stage-deadline",
    scheduler,
    overallTimeoutMs: 100,
    stages,
  };
  return { options, scheduler, calls, releases };
}

function assertTimeout(result, stageId) {
  assert.equal(result.status, "failed");
  assert.equal(result.resources, null);
  assert.equal(result.dispose, null);
  assert.deepEqual(result.firstFailure, {
    stageId,
    reason: "stage_deadline_elapsed",
    error: null,
  });
  assert.deepEqual(
    result.stages.find(({ id }) => id === stageId),
    {
      id: stageId,
      status: "timed_out",
      reason: "stage_deadline_elapsed",
    },
  );
}

for (const elapsed of [4, 5, 6]) {
  test(`A fulfills at ${elapsed}ms with a 5ms deadline and delayed timers`, async () => {
    const { options, scheduler, calls, releases } = setup({ A: elapsed, B: 0 });
    const result = await runLifecycle(options);

    assert.equal(result.settledAtMs, elapsed);
    if (elapsed === 4) {
      assert.equal(result.status, "ready");
      assert.deepEqual(calls, ["A", "B"]);
      assert.deepEqual([...result.resources.keys()], ["A", "B"]);
      assert.deepEqual(releases, []);
      assert.deepEqual(result.lateArrivals, []);
      await result.dispose();
      await result.dispose();
      assert.deepEqual(releases, [
        { resource: "B", lateArrival: false },
        { resource: "A", lateArrival: false },
      ]);
      return;
    }

    assert.equal(scheduler.queued.length, 1);
    assert.deepEqual(
      { status: result.status, calls },
      { status: "failed", calls: ["A"] },
    );
    assertTimeout(result, "A");
    assert.deepEqual(result.stages[1], {
      id: "B",
      status: "skipped",
      reason: "previous_stage_failed",
    });
    assert.deepEqual(result.cleanup, []);
    assert.deepEqual(result.lateArrivals, [
      { id: "A", status: "late_released", settledAtMs: elapsed },
    ]);
    scheduler.queued[0]();
    await Promise.resolve();
    assert.deepEqual(releases, [{ resource: "A", lateArrival: true }]);
  });
}

test("timely fulfillment remains valid when timer cleanup crosses the deadline", async () => {
  const { options, scheduler, releases } = setup({ A: 4 });
  const clear = scheduler.clearTimer;
  scheduler.clearTimer = (token) => {
    clear(token);
    scheduler.advance(2);
  };
  const result = await runLifecycle(options);

  assert.equal(result.settledAtMs, 6);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.lateArrivals, []);
  await result.dispose();
  assert.deepEqual(releases, [{ resource: "A", lateArrival: false }]);
});

for (const [limit, overallTimeoutMs, duration] of [
  ["stage", 100, 5],
  ["overall", 6, 2],
]) {
  test(`final B fulfills at its effective ${limit} deadline with delayed timers`, async () => {
    const { options, scheduler, releases } = setup({ A: 4, B: duration });
    scheduler.advance(20);
    const result = await runLifecycle({ ...options, overallTimeoutMs });

    assertTimeout(result, "B");
    assert.equal(result.settledAtMs, 24 + duration);
    assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);
    assert.deepEqual(result.lateArrivals, [
      { id: "B", status: "late_released", settledAtMs: 24 + duration },
    ]);
    assert.deepEqual(releases, [
      { resource: "B", lateArrival: true },
      { resource: "A", lateArrival: false },
    ]);
  });
}

test("late and earlier release failures and a rejecting observer preserve the timeout", async () => {
  const { options, calls, releases } = setup({ A: 1, B: 1, C: 6, D: 0 });
  const lateError = new Error("C release");
  const cleanupError = new Error("B release");
  const seen = [];
  for (const [stage, error] of [
    [options.stages[1], cleanupError],
    [options.stages[2], lateError],
  ]) {
    const release = stage.release;
    stage.release = async (...args) => {
      release(...args);
      throw error;
    };
  }
  const result = await runLifecycle({
    ...options,
    async onStageSettled(report) {
      seen.push(report.status);
      if (report.id === "C") {
        report.status = "acquired";
        throw new Error("observer");
      }
    },
  });

  assertTimeout(result, "C");
  assert.deepEqual(calls, ["A", "B", "C"]);
  assert.deepEqual(seen, ["acquired", "acquired", "timed_out", "skipped"]);
  assert.deepEqual(result.lateArrivals, [
    {
      id: "C",
      status: "late_release_failed",
      error: lateError,
      settledAtMs: 8,
    },
  ]);
  assert.deepEqual(result.cleanup, [
    { id: "B", status: "release_failed", error: cleanupError },
    { id: "A", status: "released" },
  ]);
  assert.deepEqual(releases, [
    { resource: "C", lateArrival: true },
    { resource: "B", lateArrival: false },
    { resource: "A", lateArrival: false },
  ]);
});

for (const via of ["timer", "cancellation"]) {
  test(`${via} wins before the pending acquire fulfills late`, async () => {
    const cancellation = createLifecycleCancellation();
    const { options, scheduler, calls, releases } = setup(
      { A: 0, B: 0 },
      via === "timer" ? createManualScheduler() : delayedScheduler(),
    );
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const observed = Promise.withResolvers();
    options.stages[0].acquire = () => {
      calls.push("A");
      started.resolve();
      return pending.promise;
    };
    const run = runLifecycle({
      ...options,
      cancellation,
      onStageSettled: (report) => observed.resolve(report),
    });
    await started.promise;
    if (via === "cancellation") cancellation.cancel("stop");
    scheduler.advance(6);
    const report = await observed.promise;
    assert.equal(report.id, "A");
    assert.equal(report.status, via === "timer" ? "timed_out" : "cancelled");
    pending.resolve("A");
    const result = await run;

    if (via === "timer") {
      assertTimeout(result, "A");
    } else {
      assert.equal(result.status, "cancelled");
      assert.equal(result.stages[0].status, "cancelled");
      assert.deepEqual(result.firstFailure, {
        stageId: "A",
        reason: "stop",
        error: null,
      });
    }
    assert.deepEqual(calls, ["A"]);
    assert.deepEqual(result.cleanup, []);
    assert.deepEqual(result.lateArrivals, [
      { id: "A", status: "late_released", settledAtMs: 6 },
    ]);
    assert.deepEqual(releases, [{ resource: "A", lateArrival: true }]);
  });
}
