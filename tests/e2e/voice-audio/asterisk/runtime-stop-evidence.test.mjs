import assert from "node:assert/strict";
import { test } from "node:test";
import { runAsteriskLifecycle } from "./lifecycle.mjs";
import { createHarness, freshNamespace } from "./lifecycle.test.mjs";
import { inspectRuntime } from "./runtime.mjs";

const zeroCounts = {
  openChannels: 0,
  openBridges: 0,
  openExternalMedia: 0,
  openProviderSessions: 0,
  orphanedFixtures: 0,
  orphanedOffers: 0,
  orphanedRecordings: 0,
};

function callHarness(outcome, exitOn) {
  const controller = new AbortController();
  return createHarness(freshNamespace(), {
    // Deliver a requested exit before the 5 ms grace timer can race the
    // next event loop turn. Ignored signals still use the real stop deadline.
    processOptions: { exitOn, scheduleExit: queueMicrotask },
    stopTimeoutMs: 20,
    driver: { stopGraceMs: 5 },
    signal: controller.signal,
    onCallActive:
      outcome === "interrupted"
        ? () => controller.abort("interrupt")
        : undefined,
  });
}

for (const outcome of ["completed", "interrupted"]) {
  for (const [state, exitOn] of [
    ["stopped", ["SIGTERM"]],
    ["failed", []],
  ]) {
    test(`runtime stop evidence: ${outcome}, ${state} with seven zero counts`, async () => {
      const { request, proc, events } = callHarness(outcome, exitOn);
      const result = await runAsteriskLifecycle(request);
      const stopped = state === "stopped";
      assert.equal(result.callOutcome, outcome);
      assert.equal(result.readiness.status, "pass");
      assert.equal(result.correlation.status, "pass");
      assert.equal(result.runtime.stop.ok, stopped);
      assert.equal(result.runtime.stop.status, state);
      assert.equal(
        result.runtime.stop.reason,
        stopped ? undefined : "stop_timeout",
      );
      assert.equal(result.runtime.finalStatus, state);
      assert.equal(inspectRuntime(result.runNamespaceHash).status, state);
      assert.deepEqual(events, [
        "ua.startCall",
        "probes.probeInCall",
        outcome === "completed" ? "ua.hangupCall" : "ua.abortCall",
        `probes.teardownCall:${outcome}`,
        "probes.probeRtpCounters",
        "probes.probeHangup",
        "probes.probePostHangup",
      ]);
      assert.deepEqual(
        proc.calls,
        stopped ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"],
      );
      assert.equal(result.ok, stopped);
      assert.equal(result.status, stopped ? "pass" : "fail");
      assert.equal(result.reason, stopped ? null : "runtime_stop_failed");
      assert.deepEqual(
        result.errors,
        stopped
          ? []
          : [{ code: "runtime_stop_failed", detail: "stop_timeout" }],
      );
      assert.deepEqual(
        { zeroOrphans: result.zeroOrphans, orphanCheck: result.orphanCheck },
        {
          zeroOrphans: stopped,
          orphanCheck: {
            status: stopped ? "pass" : "fail",
            zeroOrphans: stopped,
            reasons: stopped ? [] : ["runtime_stop_failed"],
            counts: zeroCounts,
          },
        },
      );
    });
  }
}

test("stop timeout retains the measured residuals and their reasons", async () => {
  const { request } = callHarness("completed", []);
  const { probePostHangup } = request.probes;
  request.probes.probePostHangup = async (ctx) => {
    const record = await probePostHangup(ctx);
    record.cleanup.openProviderSessions = 1;
    record.cleanup.orphanedOffers = 2;
    return record;
  };

  const result = await runAsteriskLifecycle(request);
  assert.equal(result.reason, "runtime_stop_failed");
  assert.equal(result.zeroOrphans, false);
  assert.deepEqual(result.orphanCheck, {
    status: "fail",
    zeroOrphans: false,
    reasons: ["open_provider_sessions_remaining", "orphaned_offers_remaining"],
    counts: { ...zeroCounts, openProviderSessions: 1, orphanedOffers: 2 },
  });
});

test("stop timeout keeps an unverified UA session blocked despite measured zeroes", async () => {
  const { request } = callHarness("completed", []);
  request.ua.hangupCall = async () => ({});

  const result = await runAsteriskLifecycle(request);
  assert.equal(result.reason, "runtime_stop_failed");
  assert.equal(result.correlation.sip.status, "missing_evidence");
  assert.equal(result.zeroOrphans, false);
  assert.deepEqual(result.orphanCheck, {
    status: "blocked",
    zeroOrphans: false,
    reasons: ["ua_session_unverified"],
    counts: zeroCounts,
  });
});

test("stop timeout precedes the post-hangup probe error and preserves missing evidence", async () => {
  const { request } = callHarness("interrupted", []);
  request.probes.probePostHangup = async () => {
    throw new Error("probe offline");
  };

  const result = await runAsteriskLifecycle(request);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "runtime_stop_failed");
  assert.deepEqual(result.errors, [
    { code: "runtime_stop_failed", detail: "stop_timeout" },
    { code: "probe_post_hangup_failed", detail: "probe offline" },
  ]);
  assert.equal(result.zeroOrphans, false);
  assert.deepEqual(result.orphanCheck, {
    status: "missing_evidence",
    zeroOrphans: false,
    reasons: [
      "post-hangup cleanup evidence was not recorded for this execution",
    ],
    counts: null,
  });
});
