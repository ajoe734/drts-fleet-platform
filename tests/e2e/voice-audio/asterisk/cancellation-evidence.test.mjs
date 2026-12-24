import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactRef } from "../evidence/format.mjs";
import { runAsteriskLifecycle } from "./lifecycle.mjs";
import { inspectRuntime } from "./runtime.mjs";

// Exercise the shared cleanup contract through a supplied before_start probe.
// lifecycle.test.mjs covers the two paths that actually start a fake process.
const runNamespaceHash = "a".repeat(64);
const candidateSha = "b".repeat(40);
const counts = {
  openChannels: 0,
  openBridges: 0,
  openExternalMedia: 0,
  openProviderSessions: 0,
  orphanedFixtures: 0,
  orphanedOffers: 0,
  orphanedRecordings: 0,
};
const trace = artifactRef("c".repeat(64));

async function cancelWith(probePostCancel) {
  const result = await runAsteriskLifecycle({
    isolation: {
      environment: "isolated_hosted",
      runNamespaceHash,
      candidateSha,
    },
    signal: AbortSignal.abort("before_start"),
    ua: {
      startCall: assert.fail,
      hangupCall: assert.fail,
      abortCall: assert.fail,
    },
    probes: {
      probeInCall: assert.fail,
      probeRtpCounters: assert.fail,
      probeHangup: assert.fail,
      probePostHangup: assert.fail,
      probeChannelEnd: assert.fail,
      probePostCancel,
    },
  });
  assert.equal(inspectRuntime(runNamespaceHash), undefined);
  assert.equal(result.ok, false);
  assert.equal(result.callOutcome, "cancelled_before_call");
  assert.equal(result.uaCalled, false);
  assert.deepEqual(result.runtime, {
    start: null,
    cancel: null,
    stop: null,
    finalStatus: null,
  });
  assert.equal(result.zeroOrphans, result.orphanCheck.zeroOrphans);
  return result;
}

test("a pre-aborted run can report measured zeroes from an explicit probe", async () => {
  const contexts = [];
  const result = await cancelWith(async (ctx) => {
    contexts.push(ctx);
    return { ...counts, trace };
  });
  assert.deepEqual(contexts, [
    { candidateSha, runNamespaceHash, phase: "before_start" },
  ]);
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "aborted_before_start");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.orphanCheck, {
    status: "pass",
    zeroOrphans: true,
    reasons: [],
    counts,
  });
});

for (const key of [...Object.keys(counts), "trace"]) {
  test(`post-cancel cleanup requires ${key}`, async () => {
    const cleanup = { ...counts, trace };
    delete cleanup[key];
    const result = await cancelWith(() => cleanup);
    assert.equal(result.status, "fail");
    assert.equal(result.reason, "post_cancel_probe_invalid");
    assert.equal(result.orphanCheck.status, "fail");
    assert.equal(result.zeroOrphans, false);
    assert.equal(result.orphanCheck.counts, null);
    assert.ok(
      result.orphanCheck.reasons[0].startsWith(
        `lifecycle.postCancel.cleanup.${key}: `,
      ),
    );
  });
}

for (const [label, cleanup] of [
  ["no result", undefined],
  ["null", null],
  ["coerced zero", { ...counts, trace, openBridges: "0" }],
  [
    "unsafe integer",
    { ...counts, trace, openChannels: Number.MAX_SAFE_INTEGER + 1 },
  ],
  ["invalid trace", { ...counts, trace: { ...trace, uri: "uncontrolled" } }],
  [
    "unreadable counter",
    {
      ...counts,
      trace,
      get orphanedOffers() {
        throw new Error("offline");
      },
    },
  ],
]) {
  test(`post-cancel cleanup rejects invalid evidence (${label})`, async () => {
    const result = await cancelWith(() => cleanup);
    assert.equal(result.status, "fail");
    assert.equal(result.reason, "post_cancel_probe_invalid");
    assert.equal(result.orphanCheck.status, "fail");
    assert.equal(result.zeroOrphans, false);
    assert.equal(result.orphanCheck.counts, null);
  });
}

test("post-cancel cleanup reports every residual and retains the measured counts", async () => {
  const residuals = {
    openChannels: 1,
    openBridges: 2,
    openExternalMedia: 3,
    openProviderSessions: 4,
    orphanedFixtures: 5,
    orphanedOffers: 6,
    orphanedRecordings: 7,
  };
  const result = await cancelWith(() => ({ ...residuals, trace }));
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "post_cancel_orphans_detected");
  assert.deepEqual(result.orphanCheck, {
    status: "fail",
    zeroOrphans: false,
    counts: residuals,
    reasons: [
      "open_channels_remaining",
      "open_bridges_remaining",
      "open_external_media_remaining",
      "open_provider_sessions_remaining",
      "orphaned_fixtures_remaining",
      "orphaned_offers_remaining",
      "orphaned_recordings_remaining",
    ],
  });
});

test("post-cancel cleanup reports the same counter snapshot it validated", async () => {
  let reads = 0;
  const result = await cancelWith(() => ({
    ...counts,
    trace,
    get orphanedRecordings() {
      return ++reads === 1 ? 1 : 0;
    },
  }));
  assert.equal(result.reason, "post_cancel_orphans_detected");
  assert.equal(result.zeroOrphans, false);
  assert.deepEqual(result.orphanCheck.counts, {
    ...counts,
    orphanedRecordings: 1,
  });
});
