import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { fixtureFor } from "../evidence/format.mjs";
import {
  CALL_STAGES,
  REJECTIONS,
  TEARDOWN_STEPS,
  applyEvent,
  beginWait,
  compileAllCases,
  compileCase,
  compileCasePlan,
  createMonotonicClock,
  createTimelineState,
  indexPlaybackAssets,
  runTimeline,
} from "./timeline.mjs";

const manifest = JSON.parse(
  readFileSync(
    new URL("../../../fixtures/voice-audio-e2e/manifest.json", import.meta.url),
    "utf8",
  ),
);
const { playbackAssets } = await validateCorpus(manifest, {
  assetRoot: new URL("../../../fixtures/voice-audio-e2e/", import.meta.url),
});
const realPlaybackIndex = indexPlaybackAssets(playbackAssets);
const CALLS = {
  "VA-B05": ["inside_free_window", "late_cancel_brand_b", "waiver"],
  "VA-B06": ["live_eta_and_fare", "eta_unknown_or_stale"],
  "VA-G03": ["not_entrance", "separate_rear_entrance_case"],
  "VA-C06": ["bystander", "aside_to_family", "quoted_speech"],
};

// ---------------------------------------------------------------------------
// Compiler: read-only load of the real 86 cases, honest gap reporting.
// ---------------------------------------------------------------------------

test("compiles all 86 canonical cases without throwing and without inventing media", () => {
  const plans = compileAllCases(realPlaybackIndex);
  assert.equal(plans.length, 86);
  assert.deepEqual(
    plans.map((plan) => plan.case_id),
    loadCaseMap().cases.map((row) => row.case_id),
  );
  for (const plan of plans) {
    assert.equal(typeof plan.case_id, "string", plan.case_id);
    assert.ok(["ready", "blocked"].includes(plan.readiness), plan.case_id);
    assert.deepEqual(plan.teardown, [...TEARDOWN_STEPS], plan.case_id);
    if (plan.readiness === "blocked") {
      assert.ok(plan.gaps.length > 0, plan.case_id);
    } else {
      assert.deepEqual(plan.gaps, [], plan.case_id);
    }
    // Four cases describe more than one call. None may pick one by itself.
    if (Object.hasOwn(CALLS, plan.case_id)) {
      assert.deepEqual(plan.gaps, [
        { reason: "scenario_required", scenarios: CALLS[plan.case_id] },
      ]);
      assert.deepEqual(plan.media_plan, []);
      assert.ok(plan.steps.every(({ media }) => media === null));
      continue;
    }
    const missing = [];
    for (const step of plan.steps) {
      if (step.kind !== "caller_audio") continue;
      const speech = playbackAssets.find(
        (asset) =>
          asset.case_id === plan.case_id &&
          asset.turn_id === step.turn_id &&
          asset.source_type !== "noise_overlay" &&
          asset.partition === "dev_tuning",
      );
      if (speech) {
        assert.equal(step.media.original_sha256, speech.original.sha256);
        assert.equal(step.media.transcoded_sha256, speech.transcoded.sha256);
      } else {
        assert.equal(step.media, null);
        missing.push({
          step: step.step,
          turn_id: step.turn_id,
          reason: "no_playback_asset_for_case_turn",
        });
      }
    }
    assert.deepEqual(plan.gaps, missing, plan.case_id);
  }
});

test("binds the L01 correction with its noise overlay and the R05 barge-in to real playback", () => {
  const l01 = compileCase("VA-L01", realPlaybackIndex);
  const correctionStep = l01.steps.find(
    (step) => step.turn_id === "utt_l01_01",
  );
  assert.ok(correctionStep, "VA-L01 should have the covered correction turn");
  assert.equal(correctionStep.missing_material, null);
  assert.equal(correctionStep.media.source_type, "synthetic_tts");
  assert.equal(
    correctionStep.media.overlays[0]?.utterance_id,
    "utt_aef380e40e641f33bd369e2138bd6f82",
  );

  const r05 = compileCase("VA-R05", realPlaybackIndex);
  const bargeInStep = r05.steps.find((step) => step.turn_id === "utt_r05_01");
  assert.ok(bargeInStep, "VA-R05 should have the covered barge-in turn");
  assert.equal(bargeInStep.missing_material, null);
});

const manifestAudio = (caseId, turnId) => {
  const rows = manifest.utterances.filter(
    (row) =>
      row.case_id === caseId &&
      row.turn_id === turnId &&
      row.source_type === "synthetic_tts",
  );
  assert.equal(rows.length, 1, turnId);
  return [turnId, rows[0].original.sha256, rows[0].transcoded.sha256];
};
const plannedAudio = (plan) =>
  plan.media_plan.map((media) => [
    media.turn_id,
    media.original_sha256,
    media.transcoded_sha256,
  ]);

for (const [caseId, ...turns] of [
  ["VA-B01", "utt_b01_01", "utt_b01_02"],
  ["VA-B02", "utt_b02_01", "utt_b02_02"],
  ["VA-B04", "utt_b04_01", "utt_b04_02"],
  ["VA-L01", "utt_l01_01", "utt_l01_02", "utt_l01_03"],
  ["VA-L03", "utt_l03_01", "utt_l03_02"],
  ["VA-L05", "utt_l05_01", "utt_l05_02", "utt_l05_03", "utt_l05_04"],
  ["VA-L06", "utt_l06_01", "utt_l06_02"],
  ["VA-L07", "utt_l07_01"],
  ["VA-L08", "utt_l08_01", "utt_l08_02"],
  ["VA-B08", "utt_b08_01", "utt_b08_02"],
  ["VA-B10", "utt_b10_01", "utt_b10_02"],
  ["VA-C01", "utt_c01_01"],
  ["VA-C02", "utt_c02_01", "utt_c02_02"],
  ["VA-C03", "utt_c03_01", "utt_c03_02"],
  ["VA-C04", "utt_c04_01"],
  ["VA-C05", "utt_c05_01"],
  ["VA-C09", "utt_c09_01"],
  ["VA-C11", "utt_c11_01", "utt_c11_02"],
  ["VA-H02", "utt_h02_01"],
  ["VA-H03", "utt_h03_01"],
  ["VA-H04", "utt_h04_01", "utt_h04_02"],
  ["VA-H05", "utt_h05_01"],
  ["VA-H08", "utt_h08_01"],
  ["VA-G01", "utt_g01_01", "utt_g01_02"],
  ["VA-G04", "utt_g04_01"],
  ["VA-G05", "utt_g05_01", "utt_g05_02"],
  ["VA-S02", "utt_s02_01", "utt_s02_02"],
  ["VA-S04", "utt_s04_01"],
]) {
  test(`${caseId} is ready with every caller turn bound to its manifest audio`, () => {
    const plan = compileCase(caseId, realPlaybackIndex);
    assert.equal(plan.readiness, "ready");
    assert.deepEqual(plan.gaps, []);
    assert.deepEqual(
      plannedAudio(plan),
      turns.map((turnId) => manifestAudio(caseId, turnId)),
    );
  });
}

test("VA-B03 keeps its covered turns but stays blocked on the unscripted negative branch", () => {
  const plan = compileCase("VA-B03", realPlaybackIndex);
  assert.equal(plan.readiness, "blocked");
  assert.deepEqual(plan.gaps, [
    {
      step: 4,
      turn_id: "utt_b03_03",
      reason: "no_playback_asset_for_case_turn",
    },
  ]);
  assert.deepEqual(plannedAudio(plan), [
    manifestAudio("VA-B03", "utt_b03_01"),
    manifestAudio("VA-B03", "utt_b03_02"),
  ]);
});

// Recognisers wrote these turns down as other words, so no clip is registered.
for (const [caseId, gaps, ...turns] of [
  ["VA-L02", { utt_l02_01: 1 }, "utt_l02_02", "utt_l02_03"],
  ["VA-L04", { utt_l04_01: 1, utt_l04_02: 3, utt_l04_03: 5 }],
  ["VA-L09", { utt_l09_01: 1, utt_l09_02: 2 }, "utt_l09_03"],
]) {
  test(`${caseId} stays blocked on the turns that were not heard correctly`, () => {
    const plan = compileCase(caseId, realPlaybackIndex);
    assert.equal(plan.readiness, "blocked");
    assert.deepEqual(
      plan.gaps,
      Object.entries(gaps).map(([turn_id, step]) => ({
        step,
        turn_id,
        reason: "no_playback_asset_for_case_turn",
      })),
    );
    assert.deepEqual(
      plannedAudio(plan),
      turns.map((turnId) => manifestAudio(caseId, turnId)),
    );
  });
}

for (const [caseId, gaps, ...turns] of [
  ["VA-B07", { utt_b07_01: 1 }, "utt_b07_02"],
  ["VA-B09", { utt_b09_02: 3 }, "utt_b09_01"],
  ["VA-B11", { utt_b11_01: 1 }, "utt_b11_02"],
  ["VA-G02", { utt_g02_01: 1 }, "utt_g02_02"],
  // Reviewed lines of scripts that also hold a stage cue. The other turns are
  // two lines in one, Taiwanese or not yet understandable.
  ["VA-C10", { utt_c10_02: 3 }, "utt_c10_01", "utt_c10_03"],
  ["VA-H01", { utt_h01_02: 2 }, "utt_h01_01"],
  ["VA-M02", { utt_m02_01: 1, utt_m02_02: 2 }, "utt_m02_03"],
  // Two calls: the taxi one has no recording, so the shuttle one waits too.
  ["VA-G09", { utt_g09_01: 1 }, "utt_g09_02"],
]) {
  test(`${caseId} binds its verified turn and stays blocked on remaining missing turns`, () => {
    const plan = compileCase(caseId, realPlaybackIndex);
    assert.equal(plan.readiness, "blocked");
    assert.deepEqual(
      plan.gaps,
      Object.entries(gaps).map(([turn_id, step]) => ({
        step,
        turn_id,
        reason: "no_playback_asset_for_case_turn",
      })),
    );
    assert.deepEqual(
      plannedAudio(plan),
      turns.map((turnId) => manifestAudio(caseId, turnId)),
    );
  });
}

test("each of the 86 cases has a plan per call, and only four cases have more", () => {
  const runs = compileAllCases(realPlaybackIndex).flatMap(({ case_id }) =>
    (CALLS[case_id] ?? [undefined]).map((scenario) =>
      compileCase(case_id, realPlaybackIndex, { scenario }),
    ),
  );
  assert.equal(runs.length, 92);
  assert.equal(runs.filter(({ gaps }) => gaps.length === 0).length, 65);
  for (const plan of runs) {
    // The other 82 plans are what they were, without any field about calls.
    const calls = Object.hasOwn(CALLS, plan.case_id);
    assert.equal(Object.hasOwn(plan, "scenario"), calls, plan.case_id);
    for (const step of plan.steps)
      for (const key of ["role", "release"])
        assert.equal(
          Object.hasOwn(step, key),
          calls && step.kind === "caller_audio",
          plan.case_id,
        );
  }
});

test("expected results of a case never change the plan of one of its calls", () => {
  for (const [caseId, scenarios] of Object.entries(CALLS))
    for (const scenario of scenarios) {
      const row = structuredClone(fixtureFor(caseId));
      const inputs = row.reproducible_inputs;
      inputs.expected_tools = ["a_totally_different_tool"];
      inputs.allowed_error_codes = ["unexpected_error"];
      inputs.expected_proposal_effects = ["create_booking"];
      assert.deepEqual(
        compileCasePlan(row, realPlaybackIndex, { scenario }),
        compileCase(caseId, realPlaybackIndex, { scenario }),
      );
    }
});

test("a case without corpus speech reports every caller turn as a real gap", () => {
  const plan = compileCase("VA-M07", realPlaybackIndex);
  assert.equal(plan.readiness, "blocked");
  assert.deepEqual(plan.media_plan, []);
  assert.deepEqual(
    plan.gaps,
    ["utt_m07_01", "utt_m07_02", "utt_m07_03"].map((turn_id, i) => ({
      step: i + 1,
      turn_id,
      reason: "no_playback_asset_for_case_turn",
    })),
  );
});

test("noise alone and assets outside the selected partition cannot fill a speech gap", () => {
  const noise = indexPlaybackAssets(
    playbackAssets.filter((asset) => asset.source_type === "noise_overlay"),
  );
  assert.deepEqual(compileCase("VA-L01", noise).media_plan, []);
  const holdout = indexPlaybackAssets(playbackAssets, "final_holdout");
  assert.equal(compileCase("VA-R05", holdout).readiness, "blocked");
});

test("an unknown case id compiles to a blocked plan instead of throwing", () => {
  const plan = compileCase("VA-ZZ99", realPlaybackIndex);
  assert.equal(plan.readiness, "blocked");
  assert.deepEqual(plan.gaps, [{ reason: "unknown_case_id" }]);
});

// ---------------------------------------------------------------------------
// Compiler: comparison-only fields never change the execution plan.
// ---------------------------------------------------------------------------

test("rewriting expected_tools leaves each of the 86 complete execution plans identical", () => {
  const plans = compileAllCases(realPlaybackIndex);
  for (const original of plans) {
    const row = fixtureFor(original.case_id);
    const mutated = structuredClone(row);
    mutated.reproducible_inputs.expected_tools = ["a_totally_different_tool"];
    assert.deepEqual(
      compileCasePlan(mutated, realPlaybackIndex),
      original,
      row.case_id,
    );
    mutated.reproducible_inputs.allowed_error_codes = ["unexpected_error"];
    mutated.reproducible_inputs.expected_proposal_effects = ["cancel_booking"];
    assert.deepEqual(
      compileCasePlan(mutated, realPlaybackIndex),
      original,
      row.case_id,
    );
    assert.equal("comparison" in original, false);
  }
});

test("the compiler retains event references and barge-in timing without script text", () => {
  const plans = compileAllCases(realPlaybackIndex);
  for (const { case_id, steps } of plans) {
    const inputs = fixtureFor(case_id).reproducible_inputs.turns_or_steps;
    assert.equal(steps.length, inputs.length, case_id);
    for (const [i, step] of steps.entries()) {
      assert.equal(step.step, inputs[i].step, case_id);
      assert.equal(step.event_ref, inputs[i].event_ref ?? null, case_id);
      assert.equal(
        step.barge_in_offset_ms,
        inputs[i].barge_in_offset_ms ?? null,
        case_id,
      );
      assert.equal("content_or_event" in step, false);
    }
  }
});

test("a missing event reference or missing corpus is a specific material gap", () => {
  const row = structuredClone(fixtureFor("VA-C07"));
  delete row.reproducible_inputs.turns_or_steps[0].event_ref;
  const plan = compileCasePlan(row, realPlaybackIndex);
  assert.equal(plan.readiness, "blocked");
  assert.deepEqual(plan.gaps, [{ step: 1, reason: "missing_event_ref" }]);
  const missing = compileCase("VA-R05");
  assert.equal(missing.readiness, "blocked");
  assert.deepEqual(missing.gaps, [
    {
      step: 2,
      turn_id: "utt_r05_01",
      reason: "no_playback_asset_for_case_turn",
    },
  ]);
});

test("a case with no caller-audio turns at all is ready with an empty media plan", () => {
  const row = fixtureFor("VA-C07");
  const hasAudio = row.reproducible_inputs.turns_or_steps.some(
    (step) => step.source_utterance_ref,
  );
  assert.equal(hasAudio, false, "VA-C07 is expected to have no audio turns");
  const plan = compileCasePlan(row, realPlaybackIndex);
  assert.equal(plan.readiness, "ready");
  assert.deepEqual(plan.media_plan, []);
});

// ---------------------------------------------------------------------------
// Reducer: happy-path call lifecycle with the controlled clock.
// ---------------------------------------------------------------------------

function ok(result) {
  assert.equal(result.outcome.accepted, true, JSON.stringify(result.outcome));
  return result.state;
}

test("a full call lifecycle produces no rejections and a clean teardown", () => {
  const clock = createMonotonicClock();
  const call = "call-a";
  let state = createTimelineState();
  state = ok(
    applyEvent(state, {
      type: "sip_invite",
      atMs: clock.now(),
      callIdHash: call,
    }),
  );
  clock.advance(10);
  state = ok(
    applyEvent(state, {
      type: "sip_answer",
      atMs: clock.now(),
      callIdHash: call,
      status: 200,
    }),
  );
  clock.advance(10);
  state = ok(
    applyEvent(state, {
      type: "bridge_join",
      atMs: clock.now(),
      callIdHash: call,
      bridgeIdHash: "bridge-a",
    }),
  );
  clock.advance(10);
  state = ok(
    applyEvent(state, {
      type: "rtp_first_frame",
      atMs: clock.now(),
      callIdHash: call,
      direction: "caller",
    }),
  );
  clock.advance(5);
  state = ok(
    applyEvent(state, {
      type: "session_ready",
      atMs: clock.now(),
      callIdHash: call,
      sessionIdHash: "session-a",
    }),
  );
  clock.advance(20);
  state = ok(
    applyEvent(state, {
      type: "tool_call_started",
      atMs: clock.now(),
      callIdHash: call,
      toolCallIdHash: "tool-1",
      name: "resolve_location",
    }),
  );
  clock.advance(20);
  state = ok(
    applyEvent(state, {
      type: "tool_call_completed",
      atMs: clock.now(),
      callIdHash: call,
      toolCallIdHash: "tool-1",
      outcome: "succeeded",
    }),
  );
  clock.advance(10);
  state = ok(
    applyEvent(state, {
      type: "proposal_presented",
      atMs: clock.now(),
      callIdHash: call,
      proposalIdHash: "proposal-1",
      proposalVersion: 1,
      playbackIdHash: "playback-1",
      expiresMs: clock.now() + 500,
    }),
  );
  clock.advance(50);
  state = ok(
    applyEvent(state, {
      type: "confirmation_decided",
      atMs: clock.now(),
      callIdHash: call,
      proposalIdHash: "proposal-1",
      proposalVersion: 1,
      decision: "confirm",
    }),
  );
  clock.advance(10);
  state = ok(
    applyEvent(state, {
      type: "receipt_committed",
      atMs: clock.now(),
      callIdHash: call,
      operationIdHash: "operation-1",
      receiptIdHash: "receipt-1",
      proposalIdHash: "proposal-1",
      proposalVersion: 1,
    }),
  );
  clock.advance(10);
  state = ok(
    applyEvent(state, { type: "sip_bye", atMs: clock.now(), callIdHash: call }),
  );
  clock.advance(5);
  state = ok(
    applyEvent(state, {
      type: "teardown_complete",
      atMs: clock.now(),
      callIdHash: call,
    }),
  );

  assert.equal(state.calls[call].stage, "ended");
  assert.equal(typeof state.calls[call].tornDownAtMs, "number");
  assert.equal(
    state.calls[call].receipts["operation-1"].receiptIdHash,
    "receipt-1",
  );
});

test("out-of-order stage transitions are rejected and leave state untouched", () => {
  const state = createTimelineState();
  const { state: afterInvite } = applyEvent(state, {
    type: "sip_invite",
    atMs: 0,
    callIdHash: "call-a",
  });
  const result = applyEvent(afterInvite, {
    type: "bridge_join",
    atMs: 10,
    callIdHash: "call-a",
    bridgeIdHash: "bridge-a",
  });
  assert.equal(result.outcome.accepted, false);
  assert.equal(result.outcome.code, REJECTIONS.OUT_OF_ORDER_STAGE);
  assert.equal(result.state, afterInvite);
  assert.equal(result.state.calls["call-a"].stage, "invited");
});

test("an unanswered call or incomplete observation cannot advance a stage", () => {
  const callIdHash = "call-a";
  const invited = ok(
    applyEvent(createTimelineState(), {
      type: "sip_invite",
      atMs: 0,
      callIdHash,
    }),
  );
  const answerEvent = { type: "sip_answer", atMs: 1, callIdHash };
  for (const status of [180, 408, 486]) {
    assert.equal(
      applyEvent(invited, { ...answerEvent, status }).outcome.code,
      REJECTIONS.SIP_NOT_ANSWERED,
    );
  }
  const answered = ok(applyEvent(invited, { ...answerEvent, status: 200 }));
  const missing = applyEvent(answered, {
    type: "bridge_join",
    callIdHash,
    atMs: 2,
  });
  assert.equal(missing.outcome.code, REJECTIONS.MISSING_CORRELATION);
  assert.equal(missing.state, answered);
});

test("a duplicate SIP invite for the same call is rejected", () => {
  const state = createTimelineState();
  const { state: afterInvite } = applyEvent(state, {
    type: "sip_invite",
    atMs: 0,
    callIdHash: "call-a",
  });
  const result = applyEvent(afterInvite, {
    type: "sip_invite",
    atMs: 1,
    callIdHash: "call-a",
  });
  assert.equal(result.outcome.code, REJECTIONS.DUPLICATE_CALL);
});

test("the clock never runs backward: an earlier atMs is rejected", () => {
  const state = createTimelineState();
  const { state: afterInvite } = applyEvent(state, {
    type: "sip_invite",
    atMs: 100,
    callIdHash: "call-a",
  });
  assert.equal(afterInvite.atMs, 100);
  const result = applyEvent(afterInvite, {
    type: "sip_answer",
    atMs: 50,
    callIdHash: "call-a",
    status: 200,
  });
  assert.equal(result.outcome.code, REJECTIONS.NON_MONOTONIC_CLOCK);
  assert.equal(result.state.atMs, 100);
  assert.equal(result.state, afterInvite);
});

test("empty input and ticks alone cannot satisfy a bounded event wait", () => {
  const clock = createMonotonicClock();
  const target = { type: "sip_answer", callIdHash: "call-a" };
  const initial = beginWait(createTimelineState(), target, 100);
  assert.deepEqual(runTimeline([]).gaps, [{ reason: "no_events" }]);
  assert.deepEqual(runTimeline([], initial).gaps, [
    { reason: "missing_event", target },
  ]);
  const tick = { type: "tick", atMs: clock.advance(100) };
  const { state, gaps } = runTimeline([tick], initial);
  assert.deepEqual(gaps, [{ reason: "event_timeout", target }]);
  assert.deepEqual(state.waits[0], {
    target,
    status: "timeout",
    startedAtMs: 0,
    deadlineMs: 100,
    endedAtMs: 100,
    lastObserved: null,
  });
  assert.equal(initial.waits[0].status, "waiting");
  for (const timeout of [0, -1, Infinity, NaN]) {
    assert.throws(() => beginWait(initial, target, timeout), TypeError);
  }
});

test("waits retain the last accepted observation for their call and exclude the deadline", () => {
  const clock = createMonotonicClock(40);
  const callIdHash = "call-a";
  const target = {
    type: "tool_call_completed",
    callIdHash,
    toolCallIdHash: "tool-1",
  };
  const initial = beginWait(readyCallState(), target, 60);
  const tool = {
    type: "tool_call_started",
    callIdHash,
    toolCallIdHash: "tool-1",
    name: "resolve_location",
    atMs: clock.advance(10),
  };
  const other = {
    type: "sip_invite",
    callIdHash: "call-b",
    atMs: clock.advance(5),
  };
  const wrong = {
    ...target,
    toolCallIdHash: "other",
    atMs: clock.advance(5),
    outcome: "succeeded",
  };
  const { state, rejections } = runTimeline([tool, other, wrong], initial);
  assert.equal(rejections[0].code, REJECTIONS.UNKNOWN_TOOL_CALL);
  assert.deepEqual(state.waits[0].lastObserved, tool);

  const completed = {
    ...target,
    outcome: "succeeded",
    atMs: clock.advance(39),
  };
  const observed = runTimeline([completed], state);
  assert.deepEqual(observed.gaps, []);
  assert.equal(observed.state.waits[0].status, "observed");
  assert.equal(observed.state.waits[0].startedAtMs, 40);
  assert.equal(observed.state.waits[0].endedAtMs, 99);
  assert.deepEqual(observed.state.waits[0].lastObserved, completed);
  const late = runTimeline([{ ...completed, atMs: clock.advance(1) }], state);
  assert.deepEqual(late.gaps, [{ reason: "event_timeout", target }]);
  assert.deepEqual(late.state.waits[0].lastObserved, tool);
  assert.equal(late.state.waits[0].endedAtMs, 100);
});

// ---------------------------------------------------------------------------
// Reducer: readback correction, stale generation, last-observed value.
// ---------------------------------------------------------------------------

function readyCallState(callIdHash = "call-a") {
  const events = [
    { type: "sip_invite", atMs: 0, callIdHash },
    { type: "sip_answer", atMs: 10, callIdHash, status: 200 },
    { type: "bridge_join", atMs: 20, callIdHash, bridgeIdHash: "bridge-a" },
    { type: "rtp_first_frame", atMs: 30, callIdHash, direction: "caller" },
    { type: "session_ready", atMs: 40, callIdHash, sessionIdHash: "session-a" },
  ];
  return runTimeline(events).state;
}

test("a corrected proposal supersedes the prior generation as the last observed value", () => {
  const callIdHash = "call-a";
  let state = readyCallState(callIdHash);
  state = ok(
    applyEvent(state, {
      type: "proposal_presented",
      atMs: 50,
      callIdHash,
      proposalIdHash: "proposal-1",
      proposalVersion: 1,
      playbackIdHash: "playback-1",
      expiresMs: 10_000,
    }),
  );
  // The caller corrects the readback before confirming: a fresh generation.
  state = ok(
    applyEvent(state, {
      type: "proposal_presented",
      atMs: 60,
      callIdHash,
      proposalIdHash: "proposal-1",
      proposalVersion: 2,
      playbackIdHash: "playback-2",
      expiresMs: 10_000,
    }),
  );
  assert.equal(state.calls[callIdHash].proposals["proposal-1"].lastVersion, 2);
  assert.equal(
    state.calls[callIdHash].proposals["proposal-1"].playbackIdHash,
    "playback-2",
  );

  // A confirmation bound to the superseded generation must not land.
  const stale = applyEvent(state, {
    type: "confirmation_decided",
    atMs: 70,
    callIdHash,
    proposalIdHash: "proposal-1",
    proposalVersion: 1,
    decision: "confirm",
  });
  assert.equal(stale.outcome.code, REJECTIONS.STALE_GENERATION);

  // The current generation still confirms cleanly.
  const current = applyEvent(state, {
    type: "confirmation_decided",
    atMs: 70,
    callIdHash,
    proposalIdHash: "proposal-1",
    proposalVersion: 2,
    decision: "confirm",
  });
  assert.equal(current.outcome.accepted, true);
});

test("presenting an older or equal generation after a newer one is itself rejected", () => {
  const callIdHash = "call-a";
  let state = readyCallState(callIdHash);
  state = ok(
    applyEvent(state, {
      type: "proposal_presented",
      atMs: 50,
      callIdHash,
      proposalIdHash: "proposal-1",
      proposalVersion: 2,
      playbackIdHash: "playback-2",
      expiresMs: 10_000,
    }),
  );
  const result = applyEvent(state, {
    type: "proposal_presented",
    atMs: 60,
    callIdHash,
    proposalIdHash: "proposal-1",
    proposalVersion: 1,
    playbackIdHash: "playback-1",
    expiresMs: 10_000,
  });
  assert.equal(result.outcome.code, REJECTIONS.STALE_GENERATION);
});

test("confirmation at expiresMs is rejected with or without a same-time tick", () => {
  const clock = createMonotonicClock(50);
  const proposal = {
    callIdHash: "call-a",
    proposalIdHash: "proposal-1",
    proposalVersion: 1,
  };
  const state = ok(
    applyEvent(readyCallState(), {
      ...proposal,
      type: "proposal_presented",
      atMs: clock.now(),
      playbackIdHash: "playback-1",
      expiresMs: 100,
    }),
  );
  const decide = (input) =>
    applyEvent(input, {
      ...proposal,
      type: "confirmation_decided",
      atMs: clock.now(),
      decision: "confirm",
    });

  clock.advance(49);
  ok(decide(state));
  clock.advance(1);
  const ticked = ok(applyEvent(state, { type: "tick", atMs: clock.now() }));
  for (const input of [ticked, state]) {
    const result = decide(input);
    assert.equal(result.outcome.code, REJECTIONS.EXPIRED_PROPOSAL);
    assert.equal(result.outcome.accepted, false);
    assert.equal(result.state, input);
    assert.equal(input.calls["call-a"].proposals["proposal-1"].decided, false);
  }
});

test("a confirmation decided after its bounded expiry is rejected even without a tick", () => {
  const callIdHash = "call-a";
  let state = readyCallState(callIdHash);
  state = ok(
    applyEvent(state, {
      type: "proposal_presented",
      atMs: 50,
      callIdHash,
      proposalIdHash: "proposal-1",
      proposalVersion: 1,
      playbackIdHash: "playback-1",
      expiresMs: 100,
    }),
  );
  const result = applyEvent(state, {
    type: "confirmation_decided",
    atMs: 150,
    callIdHash,
    proposalIdHash: "proposal-1",
    proposalVersion: 1,
    decision: "confirm",
  });
  assert.equal(result.outcome.code, REJECTIONS.EXPIRED_PROPOSAL);
});

test("a tick past the proposal's bound expiry marks it expired for later events", () => {
  const callIdHash = "call-a";
  let state = readyCallState(callIdHash);
  state = ok(
    applyEvent(state, {
      type: "proposal_presented",
      atMs: 50,
      callIdHash,
      proposalIdHash: "proposal-1",
      proposalVersion: 1,
      playbackIdHash: "playback-1",
      expiresMs: 100,
    }),
  );
  state = ok(applyEvent(state, { type: "tick", atMs: 200, callIdHash }));
  assert.equal(state.calls[callIdHash].proposals["proposal-1"].expired, true);
  const result = applyEvent(state, {
    type: "confirmation_decided",
    atMs: 200,
    callIdHash,
    proposalIdHash: "proposal-1",
    proposalVersion: 1,
    decision: "confirm",
  });
  assert.equal(result.outcome.code, REJECTIONS.EXPIRED_PROPOSAL);
});

test("a playback generation, correction, or hangup fences stale confirmation and receipts", () => {
  const binding = {
    callIdHash: "call-a",
    proposalIdHash: "proposal-1",
    proposalVersion: 2,
    playbackIdHash: "playback-2",
    playbackGeneration: 3,
  };
  const presented = ok(
    applyEvent(readyCallState(), {
      ...binding,
      type: "proposal_presented",
      atMs: 50,
      expiresMs: 100,
    }),
  );
  const confirm = {
    ...binding,
    type: "confirmation_decided",
    atMs: 60,
    decision: "confirm",
  };
  for (const mismatch of [
    { playbackGeneration: 2 },
    { playbackGeneration: undefined },
    { playbackIdHash: "playback-1" },
  ]) {
    const stale = applyEvent(presented, { ...confirm, ...mismatch });
    assert.equal(stale.outcome.code, REJECTIONS.STALE_GENERATION);
    assert.equal(stale.state, presented);
  }
  const corrected = ok(
    applyEvent(presented, { ...confirm, decision: "correct" }),
  );
  assert.equal(applyEvent(corrected, confirm).outcome.accepted, false);
  const bye = { type: "sip_bye", callIdHash: binding.callIdHash, atMs: 60 };
  const ended = ok(applyEvent(presented, bye));
  assert.equal(
    applyEvent(ended, confirm).outcome.code,
    REJECTIONS.CALL_ALREADY_ENDED,
  );

  const confirmed = ok(applyEvent(presented, confirm));
  const receipt = {
    type: "receipt_committed",
    atMs: 70,
    callIdHash: binding.callIdHash,
    operationIdHash: "operation-1",
    receiptIdHash: "receipt-1",
    proposalIdHash: binding.proposalIdHash,
    proposalVersion: binding.proposalVersion,
  };
  assert.equal(
    applyEvent(confirmed, { ...receipt, proposalVersion: 1 }).outcome.code,
    REJECTIONS.STALE_GENERATION,
  );
  // Already accepted work can finish after hangup, before teardown.
  ok(applyEvent(ok(applyEvent(confirmed, bye)), receipt));
});

test("a receipt cannot precede session readiness or arrive after teardown", () => {
  const callIdHash = "call-a";
  const invited = ok(
    applyEvent(createTimelineState(), {
      type: "sip_invite",
      callIdHash,
      atMs: 0,
    }),
  );
  const receipt = {
    type: "receipt_committed",
    atMs: 80,
    callIdHash,
    operationIdHash: "operation-1",
    receiptIdHash: "receipt-1",
  };
  assert.equal(
    applyEvent(invited, receipt).outcome.code,
    REJECTIONS.OUT_OF_ORDER_STAGE,
  );
  const { state } = runTimeline(
    [
      { type: "sip_bye", callIdHash, atMs: 50 },
      { type: "teardown_complete", callIdHash, atMs: 60 },
    ],
    readyCallState(),
  );
  assert.equal(
    applyEvent(state, receipt).outcome.code,
    REJECTIONS.CALL_ALREADY_ENDED,
  );
});

test("a durable receipt requires its proposal to already be confirmed", () => {
  const callIdHash = "call-a";
  const state = readyCallState(callIdHash);
  const result = applyEvent(state, {
    type: "receipt_committed",
    atMs: 50,
    callIdHash,
    operationIdHash: "operation-1",
    receiptIdHash: "receipt-1",
    proposalIdHash: "never-presented",
  });
  assert.equal(result.outcome.code, REJECTIONS.RECEIPT_WITHOUT_CONFIRMATION);
});

test("the same durable operation cannot be receipted twice", () => {
  const callIdHash = "call-a";
  const events = [
    {
      type: "receipt_committed",
      atMs: 50,
      callIdHash,
      operationIdHash: "operation-1",
      receiptIdHash: "receipt-1",
    },
    {
      type: "receipt_committed",
      atMs: 51,
      callIdHash,
      operationIdHash: "operation-1",
      receiptIdHash: "receipt-1-retry",
    },
  ];
  const { rejections } = runTimeline(events, readyCallState(callIdHash));
  assert.equal(rejections.length, 1);
  assert.equal(rejections[0].code, REJECTIONS.DUPLICATE_RECEIPT);
});

// ---------------------------------------------------------------------------
// Reducer: handoff wait, ACK, lease expiry, no-answer, cross-call ACK.
// ---------------------------------------------------------------------------

const handoff = {
  callIdHash: "call-a",
  attemptIdHash: "attempt-1",
  leaseIdHash: "lease-1",
  ownerIdHash: "owner-1",
};
const request = {
  ...handoff,
  type: "handoff_requested",
  atMs: 50,
  queueIdHash: "queue-1",
  deadlineMs: 100,
};
const answer = {
  ...handoff,
  type: "handoff_connected",
  agentChannelIdHash: "agent-channel-1",
  atMs: 80,
};
const ack = { ...answer, type: "handoff_media_ack", atMs: 99 };

test("handoff deadline fences answer and ACK even without a tick", () => {
  const waiting = ok(applyEvent(readyCallState(), request));
  const answered = ok(applyEvent(waiting, answer));
  for (const [state, event] of [
    [waiting, answer],
    [answered, ack],
  ]) {
    ok(applyEvent(state, { ...event, atMs: 99 }));
    for (const atMs of [100, 101]) {
      const ticked = ok(applyEvent(state, { type: "tick", atMs }));
      assert.equal(ticked.handoffs["attempt-1"].state, "expired");
      for (const input of [state, ticked]) {
        const result = applyEvent(input, { ...event, atMs });
        assert.equal(
          result.outcome.code,
          REJECTIONS.CONNECTED_AFTER_WITHDRAWAL,
        );
        assert.equal(result.state, input);
      }
    }
  }
});

test("handoff ACK needs the live call, lease, owner and answered leg", () => {
  const waiting = ok(applyEvent(readyCallState(), request));
  assert.equal(
    applyEvent(waiting, ack).outcome.code,
    REJECTIONS.HANDOFF_NOT_CONNECTED,
  );
  const answered = ok(applyEvent(waiting, answer));
  for (const field of [
    "callIdHash",
    "leaseIdHash",
    "ownerIdHash",
    "agentChannelIdHash",
  ]) {
    const result = applyEvent(answered, { ...ack, [field]: "other" });
    assert.equal(result.outcome.accepted, false, field);
    assert.equal(result.state, answered);
  }
  assert.equal(
    applyEvent(answered, { ...ack, atMs: answer.atMs }).outcome.accepted,
    false,
  );
  const connected = ok(applyEvent(answered, ack));
  assert.equal(connected.handoffs["attempt-1"].state, "connected");
  assert.equal(
    applyEvent(connected, ack).outcome.code,
    REJECTIONS.DUPLICATE_MEDIA_ACK,
  );
});

test("handoff cannot complete after withdrawal or BYE between answer and ACK", () => {
  const waiting = ok(applyEvent(readyCallState(), request));
  const answered = ok(applyEvent(waiting, answer));
  assert.equal(answered.handoffs["attempt-1"].state, "wait");
  const withdrawal = { ...handoff, type: "handoff_withdrawn", atMs: 90 };
  assert.equal(
    applyEvent(answered, { ...withdrawal, callIdHash: "other" }).outcome.code,
    REJECTIONS.CROSS_CALL_ACK,
  );
  const cancelled = ok(applyEvent(answered, withdrawal));
  assert.equal(
    applyEvent(cancelled, ack).outcome.code,
    REJECTIONS.CONNECTED_AFTER_WITHDRAWAL,
  );

  const ended = ok(
    applyEvent(answered, {
      type: "sip_bye",
      atMs: 90,
      callIdHash: handoff.callIdHash,
    }),
  );
  assert.equal(
    applyEvent(ended, ack).outcome.code,
    REJECTIONS.CALL_ALREADY_ENDED,
  );
  const teardown = {
    type: "teardown_complete",
    atMs: 99,
    callIdHash: handoff.callIdHash,
  };
  assert.equal(
    applyEvent(ended, teardown).outcome.code,
    REJECTIONS.OPEN_HANDOFF_AT_TEARDOWN,
  );
  ok(applyEvent(ok(applyEvent(ended, withdrawal)), teardown));
});

test("handoff wait followed by connect and media ACK is a clean path", () => {
  const { callIdHash, attemptIdHash } = handoff;
  const { state, rejections } = runTimeline(
    [
      request,
      answer,
      ack,
      { type: "sip_bye", atMs: 200, callIdHash },
      { type: "teardown_complete", atMs: 210, callIdHash },
    ],
    readyCallState(callIdHash),
  );
  assert.deepEqual(rejections, []);
  assert.equal(state.handoffs[attemptIdHash].state, "connected");
  assert.equal(state.handoffs[attemptIdHash].answeredAtMs, answer.atMs);
  assert.equal(state.handoffs[attemptIdHash].mediaAckAtMs, ack.atMs);
});

test("a lease that expires before anyone answers is a bounded-wait no-answer negative", () => {
  const { callIdHash, attemptIdHash } = handoff;
  const waiting = ok(applyEvent(readyCallState(), request));
  const state = ok(applyEvent(waiting, { type: "tick", atMs: 150 }));
  assert.equal(state.handoffs[attemptIdHash].state, "expired");
  assert.equal(state.handoffs[attemptIdHash].answeredAtMs, null);
  const lateConnect = applyEvent(state, { ...answer, atMs: 160 });
  assert.equal(lateConnect.outcome.code, REJECTIONS.CONNECTED_AFTER_WITHDRAWAL);
  const ended = ok(
    applyEvent(state, { type: "sip_bye", atMs: 170, callIdHash }),
  );
  ok(applyEvent(ended, { type: "teardown_complete", atMs: 180, callIdHash }));
});

test("an explicit withdrawal while waiting blocks a later false connect", () => {
  const waiting = ok(applyEvent(readyCallState(), request));
  const cancelled = ok(
    applyEvent(waiting, {
      ...handoff,
      type: "handoff_withdrawn",
      atMs: 60,
      reason: "caller_hung_up",
    }),
  );
  assert.equal(cancelled.handoffs[handoff.attemptIdHash].state, "cancelled");
  assert.equal(
    applyEvent(cancelled, answer).outcome.code,
    REJECTIONS.CONNECTED_AFTER_WITHDRAWAL,
  );
});

test("a different call cannot answer or acknowledge this attempt", () => {
  const callIdHash = "call-b";
  const state = ok(
    applyEvent(readyCallState(), {
      type: "sip_invite",
      atMs: 41,
      callIdHash,
    }),
  );
  const waiting = ok(applyEvent(state, request));
  assert.equal(
    applyEvent(waiting, { ...answer, callIdHash }).outcome.code,
    REJECTIONS.CROSS_CALL_ACK,
  );
  const answered = ok(applyEvent(waiting, answer));
  assert.equal(
    applyEvent(answered, { ...ack, callIdHash }).outcome.code,
    REJECTIONS.CROSS_CALL_ACK,
  );
});

test("a missing or invalid deadline cannot open an unbounded wait", () => {
  const state = readyCallState();
  for (const deadline of [undefined, NaN, Infinity, 49, 50]) {
    assert.equal(
      applyEvent(state, { ...request, deadlineMs: deadline }).outcome.code,
      REJECTIONS.INVALID_DEADLINE,
    );
    assert.equal(
      applyEvent(state, {
        type: "proposal_presented",
        atMs: 50,
        callIdHash: "call-a",
        proposalIdHash: "proposal-1",
        proposalVersion: 1,
        playbackIdHash: "playback-1",
        expiresMs: deadline,
      }).outcome.code,
      REJECTIONS.INVALID_DEADLINE,
    );
  }
});

// ---------------------------------------------------------------------------
// Reducer: clean teardown is refused while work is still open.
// ---------------------------------------------------------------------------

test("teardown is refused while a tool call is still open", () => {
  const callIdHash = "call-a";
  let state = readyCallState(callIdHash);
  state = ok(
    applyEvent(state, {
      type: "tool_call_started",
      atMs: 50,
      callIdHash,
      toolCallIdHash: "tool-1",
      name: "resolve_location",
    }),
  );
  state = ok(applyEvent(state, { type: "sip_bye", atMs: 60, callIdHash }));
  const result = applyEvent(state, {
    type: "teardown_complete",
    atMs: 70,
    callIdHash,
  });
  assert.equal(result.outcome.code, REJECTIONS.OPEN_TOOL_CALL_AT_TEARDOWN);
});

test("teardown is refused while a handoff is still waiting", () => {
  const callIdHash = "call-a";
  let state = ok(applyEvent(readyCallState(callIdHash), request));
  state = ok(applyEvent(state, { type: "sip_bye", atMs: 60, callIdHash }));
  const result = applyEvent(state, {
    type: "teardown_complete",
    atMs: 70,
    callIdHash,
  });
  assert.equal(result.outcome.code, REJECTIONS.OPEN_HANDOFF_AT_TEARDOWN);
});

test("stage waits observe SIP, bridge, RTP, session, BYE and teardown in order", () => {
  const callIdHash = "call-a";
  const clock = createMonotonicClock();
  const observations = [
    { type: "sip_invite" },
    { type: "sip_answer", status: 200 },
    { type: "bridge_join", bridgeIdHash: "bridge-a" },
    { type: "rtp_first_frame", direction: "caller" },
    { type: "session_ready", sessionIdHash: "session-a" },
    { type: "sip_bye" },
    { type: "teardown_complete" },
  ];
  let state = createTimelineState();
  const stages = [];
  for (const observation of observations) {
    const target = { callIdHash, type: observation.type };
    const waiting = beginWait(state, target, 10);
    state = ok(
      applyEvent(waiting, {
        ...observation,
        callIdHash,
        atMs: clock.advance(5),
      }),
    );
    assert.equal(state.waits.at(-1).status, "observed");
    assert.equal(state.waits.at(-1).endedAtMs, clock.now());
    if (observation.type !== "teardown_complete")
      stages.push(state.calls[callIdHash].stage);
  }
  assert.deepEqual(stages, CALL_STAGES);
  assert.equal(state.calls[callIdHash].tornDownAtMs, clock.now());
});
