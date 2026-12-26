import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
import {
  checkBuild,
  checkInCall,
  checkPostHangup,
  checkPreStart,
  judgeReadiness,
  PINS,
} from "./readiness.mjs";

const readinessPath = fileURLToPath(
  new URL("./readiness.mjs", import.meta.url),
);

function h(label) {
  return digestBytes(Buffer.from(label));
}
const sha = (label) => h(label).slice(0, 40);
const artifact = (label) => artifactRef(h(label));

const RUN = h("run-A");
const RUN_OTHER = h("run-B");
const CANDIDATE = sha("candidate-A");

function build(overrides = {}) {
  return {
    runNamespaceHash: RUN,
    sourceCommit: PINS.sourceCommit,
    asteriskVersion: PINS.asteriskVersion,
    pjprojectVersion: PINS.pjprojectVersion,
    srtpVersion: PINS.srtpVersion,
    requiredTimingModule: PINS.requiredTimingModule,
    preflightExitCode: 0,
    ...overrides,
  };
}

function preStart(overrides = {}) {
  return {
    runNamespaceHash: RUN,
    coreVersion: PINS.asteriskVersion,
    moduleShow: [...PINS.requiredModules],
    timingTest: {
      module: PINS.requiredTimingModule,
      timeoutMs: 5000,
      waitedMs: 120,
      timedOut: false,
      completedAtMs: 110,
      result: "success",
    },
    pjsip: {
      transport: "spike-transport",
      transportBound: true,
      endpoint: "spike-endpoint",
      endpointLoaded: true,
    },
    dialplan: {
      context: "sip-ua-spike",
      extension: "media-spike",
      loaded: true,
    },
    ...overrides,
  };
}

function ari(overrides = {}) {
  return {
    callIdHash: h("call"),
    channelIdHash: h("channel"),
    bridgeIdHash: h("bridge"),
    externalMediaIdHash: h("media"),
    source: "asterisk_ari",
    channelStartedMs: 100,
    bridgeJoinedMs: 150,
    externalMediaStartedMs: 200,
    channelEndedMs: 9000,
    timeline: artifact("ari-timeline"),
    ...overrides,
  };
}

function inCall(overrides = {}) {
  const { ari: ariOverrides, ...rest } = overrides;
  return { runNamespaceHash: RUN, ...rest, ari: ari(ariOverrides) };
}

function cleanup(overrides = {}) {
  return {
    openChannels: 0,
    openBridges: 0,
    openExternalMedia: 0,
    openProviderSessions: 0,
    orphanedFixtures: 0,
    orphanedOffers: 0,
    orphanedRecordings: 0,
    trace: artifact("cleanup-trace"),
    ...overrides,
  };
}

function postHangup(overrides = {}) {
  const { cleanup: cleanupOverrides, ...rest } = overrides;
  return {
    runNamespaceHash: RUN,
    wait: { timeoutMs: 5000, waitedMs: 80, timedOut: false, settledAtMs: 70 },
    releasedResourceIds: {
      channelIdHash: h("channel"),
      bridgeIdHash: h("bridge"),
      externalMediaIdHash: h("media"),
    },
    ...rest,
    cleanup: cleanup(cleanupOverrides),
  };
}

function execution(overrides = {}) {
  const {
    build: buildOverrides,
    preStart: preStartOverrides,
    inCall: inCallOverrides,
    postHangup: postHangupOverrides,
    ...rest
  } = overrides;
  return {
    candidateSha: CANDIDATE,
    runNamespaceHash: RUN,
    callOutcome: "completed",
    ...rest,
    build: build(buildOverrides),
    preStart: preStart(preStartOverrides),
    inCall: inCall(inCallOverrides),
    postHangup: postHangup(postHangupOverrides),
  };
}

// --- checkBuild --------------------------------------------------------

test("checkBuild passes for the pinned source commit, versions and a verified preflight", () => {
  assert.deepEqual(checkBuild(build(), "build", RUN), {
    status: "pass",
    reasons: [],
  });
});

test("checkBuild reports missing_evidence when no build record was captured", () => {
  assert.deepEqual(checkBuild(undefined, "build", RUN), {
    status: "missing_evidence",
    reasons: ["build evidence was not recorded for this execution"],
  });
});

test("checkBuild rejects a wrong Asterisk version as a contradiction, not missing evidence", () => {
  const result = checkBuild(
    build({ asteriskVersion: "22.11.0" }),
    "build",
    RUN,
  );
  assert.equal(result.status, "fail");
  assert.ok(result.reasons.some((r) => r.includes("asteriskVersion")));
});

test("checkBuild rejects a sourceCommit that does not match the pinned #3866 lock", () => {
  const result = checkBuild(
    build({ sourceCommit: sha("rogue-commit") }),
    "build",
    RUN,
  );
  assert.equal(result.status, "fail");
  assert.ok(result.reasons.some((r) => r.includes("sourceCommit")));
});

test("checkBuild rejects a non-zero preflight exit code", () => {
  const result = checkBuild(build({ preflightExitCode: 1 }), "build", RUN);
  assert.equal(result.status, "fail");
});

test("checkBuild rejects build evidence recorded under a different run", () => {
  const result = checkBuild(
    build({ runNamespaceHash: RUN_OTHER }),
    "build",
    RUN,
  );
  assert.equal(result.status, "fail");
  assert.ok(result.reasons.some((r) => r.includes("runNamespaceHash")));
});

// --- checkPreStart -------------------------------------------------------

test("checkPreStart passes for the exact pinned module set, version and a completed timing test", () => {
  assert.deepEqual(checkPreStart(preStart(), "preStart", RUN), {
    status: "pass",
    reasons: [],
  });
});

test("checkPreStart reports missing_evidence when pre-start was never observed", () => {
  assert.equal(
    checkPreStart(undefined, "preStart", RUN).status,
    "missing_evidence",
  );
});

test("checkPreStart rejects a missing required module", () => {
  const modules = PINS.requiredModules.filter(
    (name) => name !== "res_pjsip.so",
  );
  const result = checkPreStart(
    preStart({ moduleShow: modules }),
    "preStart",
    RUN,
  );
  assert.equal(result.status, "fail");
  assert.ok(result.reasons.some((r) => r.includes("module set")));
});

test("checkPreStart rejects an extra, unpinned module", () => {
  const modules = [...PINS.requiredModules, "res_timing_pthread.so"];
  const result = checkPreStart(
    preStart({ moduleShow: modules }),
    "preStart",
    RUN,
  );
  assert.equal(result.status, "fail");
});

test("checkPreStart rejects a timing test that timed out", () => {
  const result = checkPreStart(
    preStart({
      timingTest: {
        module: PINS.requiredTimingModule,
        timeoutMs: 5000,
        waitedMs: 5000,
        timedOut: true,
        lastObserved: "res_timing_timerfd.so not yet registered",
      },
    }),
    "preStart",
    RUN,
  );
  assert.equal(result.status, "fail");
  assert.ok(result.reasons.some((r) => r.includes("timing test")));
});

test("checkPreStart treats a timed-out wait with a spoofed success result as a contradiction", () => {
  const result = checkPreStart(
    preStart({
      timingTest: {
        module: PINS.requiredTimingModule,
        timeoutMs: 5000,
        waitedMs: 5000,
        timedOut: true,
        lastObserved: "stuck",
        result: "success",
      },
    }),
    "preStart",
    RUN,
  );
  assert.equal(result.status, "fail");
});

test("checkPreStart rejects a non-timed-out wait missing its observed instant", () => {
  const result = checkPreStart(
    preStart({
      timingTest: {
        module: PINS.requiredTimingModule,
        timeoutMs: 5000,
        waitedMs: 120,
        timedOut: false,
        result: "success",
      },
    }),
    "preStart",
    RUN,
  );
  assert.equal(result.status, "fail");
});

test("checkPreStart rejects a waitedMs greater than its own timeoutMs", () => {
  const result = checkPreStart(
    preStart({
      timingTest: {
        module: PINS.requiredTimingModule,
        timeoutMs: 1000,
        waitedMs: 1001,
        timedOut: false,
        completedAtMs: 900,
        result: "success",
      },
    }),
    "preStart",
    RUN,
  );
  assert.equal(result.status, "fail");
});

test("checkPreStart rejects an unbound PJSIP transport", () => {
  const result = checkPreStart(
    preStart({
      pjsip: {
        transport: "spike-transport",
        transportBound: false,
        endpoint: "spike-endpoint",
        endpointLoaded: true,
      },
    }),
    "preStart",
    RUN,
  );
  assert.equal(result.status, "fail");
});

test("checkPreStart rejects an unloaded dialplan context", () => {
  const result = checkPreStart(
    preStart({
      dialplan: {
        context: "sip-ua-spike",
        extension: "media-spike",
        loaded: false,
      },
    }),
    "preStart",
    RUN,
  );
  assert.equal(result.status, "fail");
});

test("checkPreStart rejects pre-start evidence recorded under a different run", () => {
  const result = checkPreStart(
    preStart({ runNamespaceHash: RUN_OTHER }),
    "preStart",
    RUN,
  );
  assert.equal(result.status, "fail");
});

// --- checkInCall -----------------------------------------------------------

test("checkInCall passes and returns the observed resource ids for a monotonic ARI timeline", () => {
  const result = checkInCall(inCall(), "inCall", RUN);
  assert.equal(result.status, "pass");
  assert.deepEqual(result.resourceIds, {
    channelIdHash: h("channel"),
    bridgeIdHash: h("bridge"),
    externalMediaIdHash: h("media"),
  });
});

test("checkInCall reports missing_evidence when no call was observed at all", () => {
  assert.equal(
    checkInCall(undefined, "inCall", RUN).status,
    "missing_evidence",
  );
});

test("checkInCall rejects an empty object masquerading as an observed call", () => {
  const result = checkInCall({ runNamespaceHash: RUN }, "inCall", RUN);
  assert.equal(result.status, "fail");
});

test("checkInCall rejects a completely empty in-call record", () => {
  const result = checkInCall({}, "inCall", RUN);
  assert.equal(result.status, "fail");
});

test("checkInCall rejects out-of-order Stasis/Bridge/ExternalMedia milestones", () => {
  const result = checkInCall(
    inCall({ ari: { bridgeJoinedMs: 50 } }),
    "inCall",
    RUN,
  );
  assert.equal(result.status, "fail");
  assert.ok(result.reasons.some((r) => r.includes("monotonically")));
});

test("checkInCall rejects an invalid channel id hash via the real evidence v2 ari shape", () => {
  const result = checkInCall(
    inCall({ ari: { channelIdHash: "not-a-hash" } }),
    "inCall",
    RUN,
  );
  assert.equal(result.status, "fail");
});

test("checkInCall rejects in-call evidence recorded under a different run", () => {
  const result = checkInCall(
    inCall({ runNamespaceHash: RUN_OTHER }),
    "inCall",
    RUN,
  );
  assert.equal(result.status, "fail");
});

// --- checkPostHangup ---------------------------------------------------

test("checkPostHangup passes when zero resources remain and ids match the observed call", () => {
  const observed = checkInCall(inCall(), "inCall", RUN);
  const result = checkPostHangup(
    postHangup(),
    "postHangup",
    RUN,
    observed.resourceIds,
  );
  assert.deepEqual(result, { status: "pass", reasons: [] });
});

test("checkPostHangup passes identically for an interrupted call outcome, given clean cleanup", () => {
  const observed = checkInCall(inCall(), "inCall", RUN);
  const result = checkPostHangup(
    postHangup(),
    "postHangup",
    RUN,
    observed.resourceIds,
  );
  assert.equal(result.status, "pass");
});

test("checkPostHangup reports missing_evidence when cleanup was never observed", () => {
  assert.equal(
    checkPostHangup(undefined, "postHangup", RUN, {
      channelIdHash: h("channel"),
      bridgeIdHash: h("bridge"),
      externalMediaIdHash: h("media"),
    }).status,
    "missing_evidence",
  );
});

test("checkPostHangup rejects an unreleased channel after normal hangup", () => {
  const observed = checkInCall(inCall(), "inCall", RUN);
  const result = checkPostHangup(
    postHangup({ cleanup: { openChannels: 1 } }),
    "postHangup",
    RUN,
    observed.resourceIds,
  );
  assert.equal(result.status, "fail");
  assert.ok(result.reasons.some((r) => r.includes("unreleased")));
});

test("checkPostHangup rejects an unreleased bridge after an interrupted call", () => {
  const observed = checkInCall(inCall(), "inCall", RUN);
  const result = checkPostHangup(
    postHangup({ cleanup: { openBridges: 1 } }),
    "postHangup",
    RUN,
    observed.resourceIds,
  );
  assert.equal(result.status, "fail");
});

test("checkPostHangup rejects an unreleased ExternalMedia channel", () => {
  const observed = checkInCall(inCall(), "inCall", RUN);
  const result = checkPostHangup(
    postHangup({ cleanup: { openExternalMedia: 1 } }),
    "postHangup",
    RUN,
    observed.resourceIds,
  );
  assert.equal(result.status, "fail");
});

test("checkPostHangup rejects cleanup that cannot be bound to any observed in-call resource set", () => {
  const result = checkPostHangup(postHangup(), "postHangup", RUN, undefined);
  assert.equal(result.status, "fail");
  assert.ok(result.reasons.some((r) => r.includes("cannot be bound")));
});

test("checkPostHangup rejects cleanup that releases a different run's resources (cross-run mixing)", () => {
  const observed = checkInCall(inCall(), "inCall", RUN);
  const result = checkPostHangup(
    postHangup({
      releasedResourceIds: {
        channelIdHash: h("other-channel"),
        bridgeIdHash: h("bridge"),
        externalMediaIdHash: h("media"),
      },
    }),
    "postHangup",
    RUN,
    observed.resourceIds,
  );
  assert.equal(result.status, "fail");
  assert.ok(result.reasons.some((r) => r.includes("different run")));
});

test("checkPostHangup rejects cleanup recorded under a different run's runNamespaceHash", () => {
  const observed = checkInCall(inCall(), "inCall", RUN);
  const result = checkPostHangup(
    postHangup({ runNamespaceHash: RUN_OTHER }),
    "postHangup",
    RUN,
    observed.resourceIds,
  );
  assert.equal(result.status, "fail");
});

test("checkPostHangup rejects a cleanup wait that timed out before settling", () => {
  const observed = checkInCall(inCall(), "inCall", RUN);
  const result = checkPostHangup(
    postHangup({
      wait: {
        timeoutMs: 5000,
        waitedMs: 5000,
        timedOut: true,
        lastObserved: "1 channel still open",
      },
    }),
    "postHangup",
    RUN,
    observed.resourceIds,
  );
  assert.equal(result.status, "fail");
});

// --- judgeReadiness: full aggregation -----------------------------------

test("judgeReadiness passes only when build, preStart, inCall and postHangup all pass", () => {
  const verdict = judgeReadiness(execution());
  assert.equal(verdict.status, "pass");
  assert.equal(verdict.candidateSha, CANDIDATE);
  assert.equal(verdict.runNamespaceHash, RUN);
  for (const phase of Object.values(verdict.phases)) {
    assert.deepEqual(phase, { status: "pass", reasons: [] });
  }
});

test("judgeReadiness passes for an interrupted call outcome with clean teardown", () => {
  const verdict = judgeReadiness(execution({ callOutcome: "interrupted" }));
  assert.equal(verdict.status, "pass");
  assert.equal(verdict.callOutcome, "interrupted");
});

test("judgeReadiness is blocked, not passed, when only build evidence exists (rejects build-only)", () => {
  const record = execution();
  delete record.preStart;
  delete record.inCall;
  delete record.postHangup;
  const verdict = judgeReadiness(record);
  assert.equal(verdict.status, "blocked");
  assert.notEqual(verdict.status, "pass");
});

test("judgeReadiness is not_run, not passed, when nothing at all was observed", () => {
  const record = execution();
  delete record.build;
  delete record.preStart;
  delete record.inCall;
  delete record.postHangup;
  const verdict = judgeReadiness(record);
  assert.equal(verdict.status, "not_run");
});

test("judgeReadiness fails, not passed, on a confirmed version mismatch even if every phase is otherwise present", () => {
  const verdict = judgeReadiness(
    execution({ build: { asteriskVersion: "20.0.0" } }),
  );
  assert.equal(verdict.status, "fail");
});

test("judgeReadiness fails on an empty in-call set pretending to be a completed call", () => {
  const record = execution();
  record.inCall = { runNamespaceHash: RUN };
  const verdict = judgeReadiness(record);
  assert.equal(verdict.status, "fail");
  assert.equal(verdict.phases.inCall.status, "fail");
});

test("judgeReadiness fails on residual resources even when an upstream phase is merely missing", () => {
  const record = execution();
  delete record.build;
  record.postHangup = postHangup({ cleanup: { openBridges: 1 } });
  const verdict = judgeReadiness(record);
  assert.equal(verdict.status, "fail");
});

test("judgeReadiness fails on cross-execution resource mixing across the whole bound record", () => {
  const record = execution();
  record.postHangup = postHangup({
    releasedResourceIds: {
      channelIdHash: h("someone-elses-channel"),
      bridgeIdHash: h("bridge"),
      externalMediaIdHash: h("media"),
    },
  });
  const verdict = judgeReadiness(record);
  assert.equal(verdict.status, "fail");
  assert.ok(
    verdict.phases.postHangup.reasons.some((r) => r.includes("different run")),
  );
});

test("judgeReadiness throws on a malformed envelope rather than returning a false pass", () => {
  assert.throws(() => judgeReadiness(execution({ candidateSha: "too-short" })));
  assert.throws(() =>
    judgeReadiness(execution({ runNamespaceHash: "not-a-hash" })),
  );
  assert.throws(() => judgeReadiness(execution({ callOutcome: "cancelled" })));
});

test("PINS reflects the real infra constants and #3866 lock, not a second hardcoded source", () => {
  assert.equal(PINS.asteriskVersion, "22.12.0");
  assert.ok(PINS.requiredModules.includes("res_pjsip.so"));
  assert.ok(PINS.requiredModules.includes("res_timing_timerfd.so"));
  assert.ok(PINS.requiredModules.includes("func_drts_paired_recording.so"));
  assert.ok(PINS.requiredModules.includes("func_callerid.so"));
  assert.ok(PINS.requiredModules.includes("res_ari_asterisk.so"));
  assert.ok(PINS.requiredModules.includes("bridge_holding.so"));
  assert.ok(PINS.requiredModules.includes("res_pjsip_caller_id.so"));
  assert.equal(PINS.sourceCommit, "e2a050ce44ad88c033103d53d654e17a991fce78");
});

// --- CLI -----------------------------------------------------------------

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [readinessPath, ...args], {
      encoding: "utf8",
    });
    return { status: 0, stdout };
  } catch (error) {
    return { status: error.status, stdout: error.stdout, stderr: error.stderr };
  }
}

test("CLI exits 0 and prints a pass verdict for a fully bound clean execution", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "asterisk-readiness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recordPath = join(dir, "record.json");
  writeFileSync(recordPath, JSON.stringify(execution()));
  const result = runCli([recordPath, "--candidate-sha", CANDIDATE]);
  assert.equal(result.status, 0);
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.status, "pass");
});

test("CLI exits 1 and reports the phase reason for a residual bridge", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "asterisk-readiness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recordPath = join(dir, "record.json");
  writeFileSync(
    recordPath,
    JSON.stringify(execution({ postHangup: { cleanup: { openBridges: 1 } } })),
  );
  const result = runCli([recordPath, "--candidate-sha", CANDIDATE]);
  assert.equal(result.status, 1);
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.status, "fail");
  assert.ok(
    verdict.phases.postHangup.reasons.some((r) => r.includes("unreleased")),
  );
});

test("CLI exits 1 when the supplied --candidate-sha does not match the record", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "asterisk-readiness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recordPath = join(dir, "record.json");
  writeFileSync(recordPath, JSON.stringify(execution()));
  const result = runCli([
    recordPath,
    "--candidate-sha",
    sha("some-other-candidate"),
  ]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
});

test("CLI exits 1 with a usage message when invoked without the required flag", () => {
  const result = runCli(["/dev/null"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /usage: node readiness\.mjs/);
});
