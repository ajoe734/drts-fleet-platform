// VOICE-E2E-COMPOSE-001-DEV-7 covers the observer for VOICE-E2E-COMPOSE-001's
// planned run.mjs integration. Only stage resources are simulated.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLifecycleCancellation,
  createManualScheduler,
  runLifecycle,
} from "./lifecycle.mjs";

function setup(...ids) {
  const starts = [];
  const releases = [];
  const options = {
    runId: "observer-isolation",
    scheduler: createManualScheduler(),
    overallTimeoutMs: 1000,
    stages: ids.map((id) => ({
      id,
      timeoutMs: 100,
      acquire() {
        starts.push(id);
        return id;
      },
      release(resource) {
        releases.push(resource);
      },
    })),
  };
  return { options, starts, releases };
}

test("a synchronous observer cannot turn a ready run's acquired stage into a failure", async () => {
  const { options, releases } = setup("A");
  const result = await runLifecycle({
    ...options,
    onStageSettled(report) {
      report.status = "failed";
    },
  });

  assert.equal(result.status, "ready");
  assert.equal(result.firstFailure, null);
  await result.dispose();
  assert.deepEqual(releases, ["A"]);
  assert.deepEqual(result.stages, [{ id: "A", status: "acquired" }]);
});

test("edits after await leave both acquisitions with the caller until dispose", async () => {
  const { options, releases } = setup("A", "B");
  const seen = [];
  const result = await runLifecycle({
    ...options,
    async onStageSettled(report) {
      await Promise.resolve();
      seen.push({ ...report });
      report.id = "edited";
      report.status = "failed";
      report.reason = "observer";
    },
  });

  assert.deepEqual(seen, [
    { id: "A", status: "acquired" },
    { id: "B", status: "acquired" },
  ]);
  assert.equal(result.status, "ready");
  assert.equal(result.firstFailure, null);
  assert.deepEqual(result.stages, seen);
  assert.deepEqual([...result.resources.keys()], ["A", "B"]);
  assert.deepEqual(releases, []);
  await result.dispose();
  await result.dispose();
  assert.deepEqual(releases, ["B", "A"]);
});

test("retained reports cannot rewrite acquired, failed or skipped stages after return", async () => {
  const { options, starts, releases } = setup("A", "B", "C");
  const failure = new Error("B unavailable");
  options.stages[1].acquire = () => {
    starts.push("B");
    throw failure;
  };
  const retained = [];
  const result = await runLifecycle({
    ...options,
    onStageSettled(report) {
      retained.push(report);
      if (report.status !== "acquired") throw new Error("observer");
    },
  });

  const expected = [
    { id: "A", status: "acquired" },
    { id: "B", status: "failed", reason: "acquire_rejected" },
    { id: "C", status: "skipped", reason: "previous_stage_failed" },
  ];
  assert.deepEqual(retained, expected);
  for (const report of retained) {
    report.id = "edited";
    report.status = "cancelled";
    report.reason = "observer";
  }
  assert.equal(result.status, "failed");
  assert.deepEqual(result.stages, expected);
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "acquire_rejected");
  assert.equal(result.firstFailure.error, failure);
  assert.deepEqual(starts, ["A", "B"]);
  assert.deepEqual(releases, ["A"]);
});

test("a mutating observer that throws stops acquisition at the original stage", async () => {
  const { options, starts, releases } = setup("A", "B", "C");
  const failure = new Error("observer failed");
  const result = await runLifecycle({
    ...options,
    onStageSettled(report) {
      if (report.id === "A") return;
      report.id = "edited";
      report.status = "failed";
      report.reason = "observer";
      throw failure;
    },
  });

  assert.equal(result.status, "failed");
  assert.deepEqual(result.stages, [
    { id: "A", status: "acquired" },
    { id: "B", status: "acquired" },
    { id: "C", status: "skipped", reason: "previous_stage_failed" },
  ]);
  assert.equal(result.firstFailure.stageId, "B");
  assert.equal(result.firstFailure.reason, "on_stage_settled_failed");
  assert.equal(result.firstFailure.error, failure);
  assert.equal(result.resources, null);
  assert.equal(result.dispose, null);
  assert.deepEqual(starts, ["A", "B"]);
  assert.deepEqual(releases, ["B", "A"]);
  assert.deepEqual(result.cleanup, [
    { id: "B", status: "released" },
    { id: "A", status: "released" },
  ]);
});

function cancelDuringAcquire(reason, onStageSettled) {
  const { options, releases } = setup("A");
  const cancellation = createLifecycleCancellation();
  options.stages[0].acquire = () => {
    cancellation.cancel(reason);
    return "A";
  };
  const pending = runLifecycle({ ...options, cancellation, onStageSettled });
  return { pending, releases };
}

test("an observer cannot edit the in-flight cancellation reason shared with firstFailure", async () => {
  const reason = {
    detail: { code: "stop" },
    flags: new Uint8Array(new SharedArrayBuffer(1)),
  };
  let observed;
  const { pending, releases } = cancelDuringAcquire(reason, async (report) => {
    observed = report;
    await Promise.resolve();
    report.reason.detail.code = "edited";
    report.reason.flags[0] = 1;
  });
  const result = await pending;

  assert.equal(observed.reason.detail.code, "edited");
  assert.equal(observed.reason.flags[0], 1);
  assert.equal(result.status, "cancelled");
  assert.deepEqual(result.stages, [{ id: "A", status: "cancelled", reason }]);
  assert.equal(result.firstFailure.stageId, "A");
  assert.equal(result.firstFailure.reason, reason);
  assert.equal(reason.detail.code, "stop");
  assert.equal(reason.flags[0], 0);
  assert.deepEqual(releases, ["A"]);
  assert.deepEqual(result.lateArrivals, [
    { id: "A", status: "late_released", settledAtMs: 0 },
  ]);
});

test("an opaque reason still notifies the observer and stays on the cancelled result", async () => {
  const reason = { callback() {} };
  const seen = [];
  const { pending, releases } = cancelDuringAcquire(reason, (report) => {
    seen.push(report);
  });
  const result = await pending;

  assert.deepEqual(seen, [
    { id: "A", status: "cancelled", reason: "cancelled" },
  ]);
  assert.equal(result.status, "cancelled");
  assert.equal(result.stages[0].reason, reason);
  assert.equal(result.firstFailure.reason, reason);
  assert.deepEqual(releases, ["A"]);
});
