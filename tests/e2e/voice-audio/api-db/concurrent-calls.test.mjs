import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import test from "node:test";
import { reconcileLocalBatch, callerInterval } from "./concurrent-calls.mjs";

function example(size = 3) {
  const candidateSha = "a".repeat(40),
    batchId = "local-f20",
    clockId = "one-host";
  const calls = [],
    observations = [];
  for (let i = 0; i < size; i++) {
    const hash = (s) =>
      createHash("sha256")
        .update(s + i)
        .digest("hex");
    const n = Number(i !== 1),
      outcome = n ? "consent" : "refusal";
    const binding = {
      candidateSha,
      runIdSha256: hash("run"),
      databaseNameSha256: hash("db"),
      databaseOidSha256: hash("oid"),
      callBindingSha256: hash("sip"),
      allowlistSha256: hash("list"),
      savedAtDbEpochUs: "123456789000",
      anomalies: {
        missingOrderScope: 0,
        conflictingOrderFields: 0,
        duplicateOrderIds: 0,
        orphanJobs: 0,
        conflictingJobFields: 0,
        duplicateJobIds: 0,
        orphanAssignments: 0,
        missingAssignmentScope: 0,
        missingAssignmentDriver: 0,
        missingAssignmentVehicle: 0,
        conflictingAssignmentFields: 0,
        duplicateAssignmentIds: 0,
        duplicateAssignmentTaskLinks: 0,
        orphanTasks: 0,
        missingTaskScope: 0,
        missingTaskDriver: 0,
        missingTaskVehicle: 0,
        conflictingTaskFields: 0,
        duplicateTaskIds: 0,
        duplicateTaskAssignmentLinks: 0,
        inactiveScopes: 0,
        duplicateScopeIds: 0,
        conflictingDriverRows: 0,
        duplicateDriverIds: 0,
        conflictingVehicleRows: 0,
        duplicateVehicleIds: 0,
        unlinkedOrderRows: 0,
        unlinkedJobRows: 0,
        unlinkedAssignmentRows: 0,
        unlinkedTaskRows: 0,
      },
      schemaVersion: 1,
    };
    const seed = {
      scopeIdSha256: hash("scope"),
      driverIdSha256: hash("driver"),
      vehicleIdSha256: hash("vehicle"),
    };
    calls.push({ ...seed, ...binding, outcome });
    const business = (k) => ({ orders: k, jobs: k, assignments: k, tasks: k });
    const control = (name, k) => {
      const x = business(k);
      for (const kind of ["Scope", "Driver", "Vehicle"]) {
        const other = Number(name === "swap" + kind || name === "swapAll");
        x["outside" + kind] = (kind === "Scope" ? 4 : 2) * other * k;
        x["other" + kind + "s"] = other;
      }
      return x;
    };
    const counts = (sessions, k) => ({
      ...control("own", k),
      sessions,
      crmCallSessions: sessions,
      totalScopes: 1,
      totalDrivers: 1,
      totalVehicles: 1,
    });
    const ids = {
      callIdSha256: hash("api"),
      providerCallIdSha256: hash("leg"),
      voiceSessionIdSha256: hash("session"),
      orderIdSha256: n ? hash("order") : null,
      dispatchJobIdSha256: n ? hash("job") : null,
    };
    const recordingIdSha256 = hash("rec");
    const presentation = Object.fromEntries(
      [
        "confirmationIdSha256",
        "proposalIdSha256",
        "intentIdSha256",
        "proposalRefSha256",
        "operationRefSha256",
        "playbackIdSha256",
      ].map((k) => [k, hash(k)]),
    );
    presentation.playbackSequence = 10 + i;
    presentation.playbackGeneration = 1;
    const pre = { ...binding, ...seed, phase: "precall", counts: counts(0, 0) };
    const post = {
      ...binding,
      ...ids,
      phase: "postcall",
      counts: counts(1, n),
      passed: true,
      sessionMatched: true,
      callEnded: true,
      controlsVerified: true,
      reasons: [],
      expectedOutcome: outcome,
      dispatchAcceptanceEligible: Boolean(n),
      verdict: n
        ? "verified_dispatch_isolated"
        : "verified_refusal_no_dispatch",
      savedBeforeSession: true,
      sessionCreatedAtEpochUs: "123456789001",
      controls: Object.fromEntries(
        ["own", "swapScope", "swapDriver", "swapVehicle", "swapAll"].map(
          (key) => [key, control(key, n)],
        ),
      ),
    };
    observations.push({
      batchId,
      clockId,
      pre,
      post,
      caller: [
        { type: "calling", at_us: 90 + i, call_id: "sip" + i },
        { type: "answered", status: 200, at_us: 100 + i * 10 },
        { type: "rtp", at_us: 126 },
        { type: "ended", at_us: 150 + i * 10, status: 200 },
      ],
      db: {
        ...presentation,
        ...ids,
        recordingIdSha256,
        bookingDecision: outcome,
        databaseNameSha256: binding.databaseNameSha256,
        databaseOidSha256: binding.databaseOidSha256,
        closed: true,
        carrierEnded: true,
        recordingBound: true,
        finalizations: 1,
        recordingJobs: 1,
        callEnds: 1,
        effects: { ...business(n), dispatch: n, receipts: n, consumed: n },
      },
      observed: {
        ...presentation,
        ...ids,
        callBindingSha256: binding.callBindingSha256,
        decision: outcome,
        recordingIdSha256,
        recordingVerified: true,
      },
      cleanup: {
        channels: 0,
        calls: 0,
        bridges: 0,
        listeners: 0,
        testDatabases: 0,
      },
    });
  }
  return [
    { candidateSha, batchId, clockId, multiplier: size === 2 ? 1 : 1.5, calls },
    observations,
  ];
}
for (const size of [2, 3])
  test("rejects a replayed database OID in " + size + " calls", () => {
    const [plan, calls] = example(size);
    const oid = calls[0].pre.databaseOidSha256;
    plan.calls[1].databaseOidSha256 = oid;
    calls[1].pre.databaseOidSha256 = oid;
    calls[1].post.databaseOidSha256 = oid;
    calls[1].db.databaseOidSha256 = oid;
    assert.throws(() => reconcileLocalBatch(plan, calls), {
      message: "missing_or_reused_databaseOidSha256",
    });
  });
for (const [name, decision] of [
  ["contrary consent", "refusal"],
  ["missing refusal", null],
  ["contrary refusal", "consent"],
  ["absent consent", undefined],
])
  test("rejects " + name + " in database decision", () => {
    const [plan, calls] = example(2);
    const index = name.includes("consent") ? 0 : 1;
    calls[index].db.bookingDecision = decision;
    assert.throws(() => reconcileLocalBatch(plan, calls), {
      message: "database_decision_mismatch",
    });
  });
for (const size of [2, 3])
  test(
    "exact simultaneous " + size + " and mixed results, unordered receipts",
    () => {
      const [p, x] = example(size);
      const report = reconcileLocalBatch(p, x.reverse());
      assert.equal(report.target, size);
      assert.equal(report.overlapUs, size === 2 ? 40 : 30);
      assert.equal(report.refusal, 1);
      assert.equal(report.consent, size - 1);
      assert.deepEqual(Object.values(report.totals), Array(7).fill(size - 1));
      assert.equal(report.livePasses, 0);
    },
  );
test("ordinary hangup accepts an open session with no call.ended and a complete bound recording", () => {
  const [plan, calls] = example(2);
  for (const entry of calls)
    Object.assign(entry.db, { closed: false, callEnds: 0 });
  const actual = reconcileLocalBatch(plan, calls);
  assert.equal(actual.consent, 1);
  assert.equal(actual.refusal, 1);
  assert.equal(actual.livePasses, 0);
});
for (const [reason, invalid] of [
  [
    "open session but the carrier is still up",
    { closed: false, callEnds: 0, carrierEnded: false },
  ],
  ["half-closed session", { closed: null, callEnds: 0 }],
  ["closed session missing call.ended", { closed: true, callEnds: 0 }],
  ["open session with call.ended", { closed: false, callEnds: 1 }],
  ["duplicate call.ended", { closed: true, callEnds: 2 }],
  [
    "unbound recording on ordinary hangup",
    { closed: false, callEnds: 0, recordingBound: false },
  ],
  [
    "missing recording finalization",
    { closed: false, callEnds: 0, finalizations: 0 },
  ],
  [
    "extra recording job on ordinary hangup",
    { closed: false, callEnds: 0, recordingJobs: 2 },
  ],
]) {
  test("rejects " + reason, () => {
    for (let index = 0; index < 2; index++) {
      const [plan, calls] = example(2);
      Object.assign(calls[index].db, invalid);
      assert.throws(() => reconcileLocalBatch(plan, calls), {
        message:
          invalid.carrierEnded === false
            ? "inbound_carrier_not_ended"
            : "recording_mismatch",
      });
    }
  });
}
const failures = {
  touching: "no_common_answer_window",
  sequential: "no_common_answer_window",
  unanswered: "ua_lifecycle",
  provisional: "ua_answer_window",
  "process overlap only": "no_common_answer_window",
  "replayed answer": "ua_lifecycle",
  "incorrect clock": "batch_or_clock_mismatch",
  "other batch": "batch_or_clock_mismatch",
  "invalid clock units": "ua_answer_window",
  "other caller": "ua_call_mismatch",
  "reused seed": "missing_or_reused_driverIdSha256",
  "duplicate call": "batch_or_clock_mismatch",
  "extra call": "wrong_size",
  "mixed source": "candidate_mismatch",
  "reused session": "missing_or_reused_voiceSessionIdSha256",
  "wrong database": "wrong_observation",
  "cross-order swap": "wrong_link",
  "equal totals but false dispatch": "wrong_effect_count",
  "unexpected refusal receipt": "wrong_effect_count",
  "partial controls": "peer_missing",
  "missing post receipt": "candidate_mismatch",
  "missing observed decision": "wrong_observation",
  "missing pinned confirmation": "database_decision_mismatch",
  "wrong pinned proposal": "database_decision_mismatch",
  "wrong playback sequence": "database_decision_mismatch",
  "missing database readback": "wrong_observation",
  "missing effect": "wrong_effect_count",
  "recording replay": "missing_or_reused_recordingIdSha256",
  "too late": "unfinished_call",
  "closed but carrier still up": "inbound_carrier_not_ended",
  "missing carrier evidence": "inbound_carrier_not_ended",
  "no hangup": "recording_mismatch",
  "leftover call": "cleanup_incomplete",
  "unfinished cleanup": "cleanup_incomplete",
  "missing anomaly": "dispatch_anomaly",
  "anomaly present": "dispatch_anomaly",
  "database switched": "wrong_database",
  "second recording job": "recording_mismatch",
  "no archive": "recording_mismatch",
  "mutated saved time": "unfinished_call",
  "precall order": "dispatch_count",
  "refusal granted credit": "decision_mismatch",
};
for (const [reason, corrupt] of Object.entries({
  touching: (p) => {
    p[0].caller[3].at_us = 120;
  },
  sequential: (p) => {
    p[2].caller[1].at_us = 159;
  },
  unanswered: (p) => {
    p[2].caller.splice(1, 1);
  },
  provisional: (p) => {
    p[1].caller[1].status = 180;
  },
  "process overlap only": (p) => {
    p[0].caller[3].at_us = 108;
  },
  "replayed answer": (p) => {
    p[0].caller.push(p[0].caller[1]);
  },
  "incorrect clock": (p) => {
    p[0].clockId = "relative";
  },
  "other batch": (p) => {
    p[1].batchId = "other";
  },
  "invalid clock units": (p) => {
    p[1].caller[1].at_us = 103.4;
  },
  "other caller": (p) => {
    p[0].caller[1].call_id = "other";
  },
  "reused seed": (p, plan) => {
    plan.calls[1].driverIdSha256 = p[1].pre.driverIdSha256 =
      p[2].pre.driverIdSha256;
  },
  "duplicate call": (p) => {
    p[0] = p[1];
  },
  "extra call": (p) => {
    p.push(p[0]);
  },
  "mixed source": (p) => {
    p[0].post.candidateSha = "b".repeat(40);
  },
  "reused session": (p) => {
    p[0].db.voiceSessionIdSha256 =
      p[0].observed.voiceSessionIdSha256 =
      p[0].post.voiceSessionIdSha256 =
        p[2].post.voiceSessionIdSha256;
  },
  "wrong database": (p) => {
    p[2].db.databaseOidSha256 = p[0].db.databaseOidSha256;
  },
  "cross-order swap": (p) => {
    [p[0].db.orderIdSha256, p[2].db.orderIdSha256] = [
      p[2].db.orderIdSha256,
      p[0].db.orderIdSha256,
    ];
  },
  "equal totals but false dispatch": (p) => {
    p[0].db.effects.jobs = 0;
    p[1].db.effects.jobs = 1;
  },
  "unexpected refusal receipt": (p) => {
    p[1].db.effects.receipts = 1;
  },
  "partial controls": (p) => {
    delete p[1].post.controls.swapScope;
  },
  "missing post receipt": (p) => {
    delete p[0].post;
  },
  "missing observed decision": (p) => {
    delete p[1].observed.decision;
  },
  "missing pinned confirmation": (p) => {
    delete p[1].observed.confirmationIdSha256;
  },
  "wrong pinned proposal": (p) => {
    p[0].db.proposalIdSha256 = p[1].db.proposalIdSha256;
  },
  "wrong playback sequence": (p) => {
    p[1].db.playbackSequence++;
  },
  "missing database readback": (p) => {
    delete p[2].db;
  },
  "missing effect": (p) => {
    delete p[0].db.effects.consumed;
  },
  "recording replay": (p) => {
    p[0].db.recordingIdSha256 = p[0].observed.recordingIdSha256 =
      p[1].db.recordingIdSha256;
  },
  "too late": (p) => {
    p[1].post.sessionCreatedAtEpochUs = p[1].pre.savedAtDbEpochUs;
  },
  "closed but carrier still up": (p) => {
    p[0].db.carrierEnded = false;
  },
  "missing carrier evidence": (p) => {
    delete p[1].db.carrierEnded;
  },
  "no hangup": (p) => {
    p[1].db.closed = false;
  },
  "leftover call": (p) => {
    p[0].cleanup.calls = 1;
  },
  "unfinished cleanup": (p) => {
    delete p[0].cleanup.testDatabases;
  },
  "missing anomaly": (p) => {
    delete p[0].post.anomalies.duplicateOrderIds;
  },
  "anomaly present": (p) => {
    p[1].post.anomalies.missingAssignmentDriver = 1;
  },
  "database switched": (p) => {
    p[0].pre.databaseOidSha256 =
      p[0].post.databaseOidSha256 =
      p[0].db.databaseOidSha256 =
        p[2].db.databaseOidSha256;
  },
  "second recording job": (p) => {
    p[0].db.recordingJobs = 2;
  },
  "no archive": (p) => {
    p[1].observed.recordingVerified = false;
  },
  "mutated saved time": (p) => {
    p[1].pre.savedAtDbEpochUs = p[1].post.savedAtDbEpochUs = "1234";
  },
  "precall order": (p) => {
    p[1].pre.counts.orders = 1;
  },
  "refusal granted credit": (p) => {
    p[1].post.dispatchAcceptanceEligible = true;
  },
}))
  test("rejects " + reason, () => {
    const [plan, calls] = example();
    corrupt(calls, plan);
    assert.throws(() => reconcileLocalBatch(plan, calls), {
      message: failures[reason],
    });
  });
test("rejects a wall-clock or missing session", () => {
  assert.throws(() =>
    callerInterval([
      { type: "calling", time: 1 },
      { type: "ended", time: 5 },
    ]),
  );
});
