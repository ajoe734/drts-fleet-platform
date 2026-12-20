// VOICE-E2E-COMPOSE-001-DEV-7 exercises the observer used by the parent
// VOICE-E2E-COMPOSE-001 run.mjs integration. Only stage resources are simulated.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createManualScheduler, runLifecycle } from "./lifecycle.mjs";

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
