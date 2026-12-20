// VOICE-E2E-COMPOSE-001-DEV-5: exercise the runLifecycle boundary used by
// VOICE-E2E-COMPOSE-001's planned run.mjs. Only stage resources are simulated.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLifecycleCancellation,
  createManualScheduler,
  runLifecycle,
} from "./lifecycle.mjs";

function setup(...ids) {
  const scheduler = createManualScheduler();
  const cancellation = createLifecycleCancellation();
  const starts = [];
  const releases = [];
  const stages = ids.map((id) => ({
    id,
    timeoutMs: 100,
    acquire() {
      starts.push(id);
      return id;
    },
    release(resource) {
      releases.push(resource);
    },
  }));

  function run(onStageSettled) {
    return runLifecycle({
      runId: "observer",
      scheduler,
      overallTimeoutMs: 1000,
      cancellation,
      stages,
      onStageSettled,
    });
  }

  return { scheduler, cancellation, starts, releases, stages, run };
}

function assertNoHandoff(result) {
  assert.equal(result.resources, null);
  assert.equal(result.dispose, null);
}

for (const mode of ["throw", "reject"]) {
  const error = new Error(`onStageSettled: ${mode}`);
  function fail() {
    if (mode === "throw") throw error;
    return Promise.reject(error);
  }

  test(`observer ${mode} after a single acquisition releases it`, async () => {
    const { run, starts, releases } = setup("A");
    const result = await run(fail);

    assert.deepEqual(starts, ["A"]);
    assert.deepEqual(releases, ["A"]);
    assert.equal(result.status, "failed");
    assertNoHandoff(result);
    assert.deepEqual(result.stages, [{ id: "A", status: "acquired" }]);
    assert.equal(result.firstFailure.stageId, "A");
    assert.equal(result.firstFailure.reason, "on_stage_settled_failed");
    assert.equal(result.firstFailure.error, error);
    assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);
  });

  test(`observer ${mode} at B skips C and releases B then A once`, async () => {
    const { run, starts, releases } = setup("A", "B", "C");
    const seen = [];
    const result = await run((report) => {
      seen.push(report.id);
      if (report.id === "B") return fail();
    });

    assert.equal(result.status, "failed");
    assertNoHandoff(result);
    assert.equal(result.firstFailure.stageId, "B");
    assert.equal(result.firstFailure.error, error);
    assert.deepEqual(seen, ["A", "B", "C"]);
    assert.deepEqual(result.stages[2], {
      id: "C",
      status: "skipped",
      reason: "previous_stage_failed",
    });
    assert.deepEqual(starts, ["A", "B"]);
    assert.deepEqual(releases, ["B", "A"]);
    assert.deepEqual(result.cleanup, [
      { id: "B", status: "released" },
      { id: "A", status: "released" },
    ]);
  });
}

test("cancellation in the last observer releases the only resource", async () => {
  const { run, cancellation, starts, releases } = setup("A");
  const result = await run(() => cancellation.cancel("stop"));

  assert.deepEqual(starts, ["A"]);
  assert.deepEqual(releases, ["A"]);
  assert.equal(result.status, "cancelled");
  assertNoHandoff(result);
  assert.deepEqual(result.firstFailure, {
    stageId: "A",
    reason: "stop",
    error: null,
  });
  assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);
});

test("an async final observer can cancel both acquisitions before handoff", async () => {
  const { run, cancellation, releases } = setup("A", "B");
  const result = await run(async ({ id }) => {
    if (id === "B") {
      await Promise.resolve();
      cancellation.cancel();
      cancellation.cancel("again");
    }
  });

  assert.equal(result.status, "cancelled");
  assertNoHandoff(result);
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "cancelled");
  assert.deepEqual(releases, ["B", "A"]);
});

test("acquisition failure precedes failed and skipped stage observer errors", async () => {
  const { run, stages, releases, starts } = setup("A", "B", "C");
  const acquireError = new Error("B unavailable");
  stages[1].acquire = () => {
    starts.push("B");
    return Promise.reject(acquireError);
  };
  const seen = [];
  const result = await run(({ status }) => {
    seen.push(status);
    if (status === "failed") throw new Error("failed stage observer");
    if (status === "skipped") return Promise.reject(new Error("skip observer"));
  });

  assert.equal(result.status, "failed");
  assertNoHandoff(result);
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "acquire_rejected");
  assert.equal(result.firstFailure.error, acquireError);
  assert.deepEqual(seen, ["acquired", "failed", "skipped"]);
  assert.deepEqual(starts, ["A", "B"]);
  assert.deepEqual(releases, ["A"]);
});

test("an observer error on a skipped stage cannot mask the overall deadline", async () => {
  const { run, scheduler, starts, releases } = setup("A", "B");
  const result = await run(({ id }) => {
    if (id === "A") scheduler.advance(1000);
    else throw new Error("deadline observer");
  });

  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.reason, "overall_deadline_elapsed");
  assert.deepEqual(starts, ["A"]);
  assert.deepEqual(releases, ["A"]);
});

test("a release failure preserves the observer error and cleanup continues", async () => {
  const { run, stages, releases } = setup("A", "B");
  const observerError = new Error("observer");
  const releaseError = new Error("B release");
  stages[1].release = async (resource) => {
    releases.push(resource);
    throw releaseError;
  };
  const result = await run(({ id }) => {
    if (id === "B") throw observerError;
  });

  assert.equal(result.status, "failed");
  assertNoHandoff(result);
  assert.equal(result.firstFailure.error, observerError);
  assert.deepEqual(releases, ["B", "A"]);
  assert.deepEqual(result.cleanup, [
    { id: "B", status: "release_failed", error: releaseError },
    { id: "A", status: "released" },
  ]);
});

test("a timeout observer rejection cannot strand a late resource", async () => {
  const { run, stages, scheduler, releases, starts } = setup("A", "B", "C");
  const entered = Promise.withResolvers();
  const late = Promise.withResolvers();
  stages[1].acquire = () => {
    starts.push("B");
    entered.resolve();
    return late.promise;
  };
  stages[0].release = (resource) => {
    releases.push(resource);
    // B only arrives once normal cleanup has started.
    late.resolve("late B");
  };
  stages[1].release = (resource, info) => {
    releases.push({ resource, lateArrival: info.lateArrival });
  };
  const pending = run(({ status }) => {
    if (status === "timed_out") return Promise.reject(new Error("observer"));
  });
  await entered.promise;
  scheduler.advance(stages[1].timeoutMs);
  const result = await pending;

  assert.equal(result.status, "failed");
  assertNoHandoff(result);
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
  assert.deepEqual(starts, ["A", "B"]);
  assert.deepEqual(releases, ["A", { resource: "late B", lateArrival: true }]);
  assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);
  assert.deepEqual(result.lateArrivals, [
    { id: "B", status: "late_released", settledAtMs: 100 },
  ]);
});

test("successful observation leaves resources with the caller until dispose", async () => {
  const { run, releases, cancellation } = setup("A", "B");
  const result = await run(() => Promise.resolve());

  assert.equal(result.status, "ready");
  assert.equal(result.firstFailure, null);
  assert.deepEqual(result.cleanup, []);
  assert.deepEqual([...result.resources.values()], ["A", "B"]);
  cancellation.cancel("after handoff");
  assert.deepEqual(releases, []);
  const disposing = result.dispose();
  assert.equal(result.dispose(), disposing);
  await disposing;
  assert.equal(result.dispose(), disposing);
  assert.deepEqual(releases, ["B", "A"]);
});
