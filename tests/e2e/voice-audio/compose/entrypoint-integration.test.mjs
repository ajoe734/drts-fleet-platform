import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { wiring } from "../run.mjs";
import { loadSmokePlan, SMOKE_STEP_IDS } from "./smoke-plan.mjs";
import { REQUIRED_STAGE_IDS } from "./run-harness.mjs";

test("unapproved D2 controller dispatch stops at the single entry without a report or credentials", () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../run.mjs", import.meta.url)), "--d2-preflight"],
    {
      encoding: "utf8",
      timeout: 15000,
      env: { GITHUB_EVENT_NAME: "pull_request", D2_CONTROL: "private-receipt" },
    },
  );
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /D2 preflight refused/u);
  assert.doesNotMatch(result.stderr, /private-receipt/u);
});

test("the isolated driver accounts for the ordered plan without granting D2 credit to a diagnostic", async () => {
  assert.deepEqual(Object.keys(wiring.stageFactories), REQUIRED_STAGE_IDS);
  const runId = "isolated",
    candidateSha = "ab".repeat(20);
  const cancellation = new AbortController();
  const { signal } = cancellation;
  let calls = 0;
  const resources = new Map([
    [
      "provider",
      {
        runId,
        candidateSha,
        book: async () => ({
          status: "blocked",
          reason: "missing_booking_playback",
        }),
        dispatch: async () => ({
          status: "blocked",
          reason: "missing_booking_receipt",
        }),
        async diagnose(stopping) {
          assert.equal(stopping, signal);
          calls++;
        },
      },
    ],
  ]);
  const input = { runId, candidateSha, resources, signal };
  const steps = loadSmokePlan();
  const blocked = [];
  for (const step of steps) {
    const result = await wiring.driveCall({ ...input, step });
    if (result.status === "blocked") blocked.push(step.id);
  }
  assert.equal(calls, 1);
  assert.deepEqual(blocked, SMOKE_STEP_IDS.slice(1));
  const first = { ...input, step: steps[0] };
  await assert.rejects(
    wiring.driveCall({ ...first, runId: "different" }),
    /cross_run/u,
  );
  await assert.rejects(
    wiring.driveCall({ ...first, candidateSha: "cd".repeat(20) }),
    /cross_run/u,
  );
  await assert.rejects(
    wiring.driveCall({ ...first, step: { ...steps[0], order: 2 } }),
    /step_mismatch/u,
  );
  cancellation.abort();
  await assert.rejects(wiring.driveCall(first), { name: "AbortError" });
  assert.equal(calls, 1);
});

for (const mode of ["--d2-execute", "--d2-finalize"]) {
  test(`${mode} accepts no candidate source, control file or preflight artifact`, () => {
    for (const extra of [
      [],
      ["--control", "d2-preflight.json"],
      ["--d2-preflight"],
    ]) {
      const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../run.mjs", import.meta.url)), mode, ...extra],
        {
          encoding: "utf8",
          timeout: 15000,
          env: {
            GITHUB_EVENT_NAME: "pull_request",
            D2_CONTROL: "private-receipt",
            GH_TOKEN: "private-token",
          },
        },
      );
      assert.equal(result.status, 2);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /D2 .*refused/u);
      assert.doesNotMatch(result.stderr, /private-|d2-preflight\.json/u);
    }
  });
}

test("neither a copied admission nor a trusted-looking preflight permits an ordinary LIVE harness call", async () => {
  const { runHarness } = await import("./run-harness.mjs");
  const { LIVE } = await import("../evidence/format.mjs");
  const candidateSha = "ab".repeat(20);
  const forged = {
    candidateSha,
    liveAuthorized: true,
    cases: ["VA-R03"],
    pins: {},
  };
  let acquired = 0;
  const report = await runHarness({
    request: { profile: LIVE, candidateSha },
    admission: structuredClone(forged),
    control: forged,
    approvedScope: forged,
    stageFactories: Object.fromEntries(
      REQUIRED_STAGE_IDS.map((id) => [
        id,
        () => {
          acquired++;
        },
      ]),
    ),
  });
  assert.equal(report.firstFailure.reason, "live_not_authorized");
  assert.equal(acquired, 0);
  assert.equal(report.results.blocked.length, 10);
  assert.equal(report.liveAuthorized, false);
  assert.equal(report.livePasses, 0);
});
