// VOICE-E2E-COMPOSE-001-DEV-8 exercises the parent run.mjs handoff through
// runLifecycle. Only the resources are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLifecycleCancellation,
  createManualScheduler,
  runLifecycle,
} from "./lifecycle.mjs";

function setup(...ids) {
  const scheduler = createManualScheduler();
  const releases = [];
  const options = {
    runId: "final-deadline",
    scheduler,
    overallTimeoutMs: 10,
    stages: ids.map((id) => ({
      id,
      timeoutMs: 20,
      acquire: () => id,
      release(resource, { lateArrival }) {
        releases.push({ resource, lateArrival });
      },
    })),
  };
  return { options, scheduler, releases };
}

function assertNoHandoff(result) {
  assert.equal(result.resources, null);
  assert.equal(result.dispose, null);
  assert.deepEqual(result.lateArrivals, []);
}

for (const elapsed of [9, 10, 11]) {
  test(`final observer settles at ${elapsed}ms with a 10ms overall deadline`, async () => {
    const { options, scheduler, releases } = setup("A");
    const result = await runLifecycle({
      ...options,
      async onStageSettled() {
        await Promise.resolve();
        scheduler.advance(elapsed);
      },
    });

    assert.equal(result.settledAtMs, elapsed);
    assert.deepEqual(result.stages, [{ id: "A", status: "acquired" }]);
    if (elapsed === 9) {
      assert.equal(result.status, "ready");
      assert.equal(result.firstFailure, null);
      assert.equal(result.resources.get("A"), "A");
      assert.deepEqual(releases, []);
      await result.dispose();
      await result.dispose();
    } else {
      assert.equal(result.status, "failed");
      assertNoHandoff(result);
      assert.deepEqual(result.firstFailure, {
        stageId: "A",
        reason: "overall_deadline_elapsed",
        error: null,
      });
      assert.deepEqual(result.cleanup, [{ id: "A", status: "released" }]);
    }
    assert.deepEqual(releases, [{ resource: "A", lateArrival: false }]);
  });
}

test("observers share one budget and expiry unwinds both acquisitions despite a release failure", async () => {
  const { options, scheduler, releases } = setup("A", "B");
  scheduler.advance(50);
  const releaseError = new Error("B release");
  options.stages[1].release = async (resource, { lateArrival }) => {
    releases.push({ resource, lateArrival });
    throw releaseError;
  };
  const seen = [];
  const result = await runLifecycle({
    ...options,
    async onStageSettled(report) {
      seen.push(report.id);
      await Promise.resolve();
      scheduler.advance(report.id === "A" ? 4 : 6);
      report.id = "edited";
      report.status = "skipped";
    },
  });

  assert.equal(result.status, "failed");
  assertNoHandoff(result);
  assert.equal(result.settledAtMs, 60);
  assert.deepEqual(seen, ["A", "B"]);
  assert.deepEqual(result.stages, [
    { id: "A", status: "acquired" },
    { id: "B", status: "acquired" },
  ]);
  assert.deepEqual(result.firstFailure, {
    stageId: "B",
    reason: "overall_deadline_elapsed",
    error: null,
  });
  assert.deepEqual(releases, [
    { resource: "B", lateArrival: false },
    { resource: "A", lateArrival: false },
  ]);
  assert.deepEqual(result.cleanup, [
    { id: "B", status: "release_failed", error: releaseError },
    { id: "A", status: "released" },
  ]);
});

test("final cancellation takes precedence over expiry", async () => {
  const { options, scheduler, releases } = setup("A");
  const cancellation = createLifecycleCancellation();
  const result = await runLifecycle({
    ...options,
    cancellation,
    async onStageSettled() {
      await Promise.resolve();
      scheduler.advance(10);
      cancellation.cancel("stop");
    },
  });

  assert.equal(result.status, "cancelled");
  assertNoHandoff(result);
  assert.deepEqual(result.firstFailure, {
    stageId: "A",
    reason: "stop",
    error: null,
  });
  assert.deepEqual(releases, [{ resource: "A", lateArrival: false }]);
});

test("a final observer rejecting after expiry keeps its own error", async () => {
  const { options, scheduler, releases } = setup("A");
  const error = new Error("observer");
  const result = await runLifecycle({
    ...options,
    async onStageSettled() {
      await Promise.resolve();
      scheduler.advance(11);
      throw error;
    },
  });

  assert.equal(result.status, "failed");
  assertNoHandoff(result);
  assert.equal(result.firstFailure.stageId, "A");
  assert.equal(result.firstFailure.reason, "on_stage_settled_failed");
  assert.equal(result.firstFailure.error, error);
  assert.deepEqual(releases, [{ resource: "A", lateArrival: false }]);
});

test("a prior acquisition failure survives cancellation and expiry in the final observer", async () => {
  const { options, scheduler, releases } = setup("A", "B");
  const cancellation = createLifecycleCancellation();
  const error = new Error("B unavailable");
  options.stages[1].acquire = () => Promise.reject(error);
  const result = await runLifecycle({
    ...options,
    cancellation,
    async onStageSettled({ id }) {
      if (id === "B") {
        await Promise.resolve();
        scheduler.advance(11);
        cancellation.cancel("stop");
      }
    },
  });

  assert.equal(result.status, "cancelled");
  assertNoHandoff(result);
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "acquire_rejected");
  assert.equal(result.firstFailure.error, error);
  assert.deepEqual(releases, [{ resource: "A", lateArrival: false }]);
});
