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
