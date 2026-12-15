import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { fixtureFor } from "../evidence/format.mjs";
import {
  CALL_STAGES,
  REJECTIONS,
  TEARDOWN_STEPS,
  applyEvent,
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

// ---------------------------------------------------------------------------
// Compiler: read-only load of the real 86 cases, honest gap reporting.
// ---------------------------------------------------------------------------

test("compiles all 86 canonical cases without throwing and without inventing media", () => {
  const plans = compileAllCases(realPlaybackIndex);
  assert.equal(plans.length, 86);
  for (const plan of plans) {
    assert.equal(typeof plan.case_id, "string", plan.case_id);
    assert.ok(["ready", "blocked"].includes(plan.readiness), plan.case_id);
    assert.deepEqual(plan.teardown, [...TEARDOWN_STEPS], plan.case_id);
    if (plan.readiness === "blocked") {
      assert.ok(plan.gaps.length > 0, plan.case_id);
    } else {
      assert.deepEqual(plan.gaps, [], plan.case_id);
    }
    for (const step of plan.steps) {
      if (step.kind === "caller_audio" && !step.missing_material) {
        assert.equal(
          typeof step.media.transcoded_sha256,
          "string",
          plan.case_id,
        );
      }
    }
  }
});

test("reports the two corpus-covered turns as ready with real playback hashes", () => {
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

test("most other cases with caller-audio turns report the real corpus gap", () => {
  const b01 = compileCase("VA-B01", realPlaybackIndex);
  assert.equal(b01.readiness, "blocked");
  assert.ok(
    b01.gaps.some((gap) => gap.reason === "no_playback_asset_for_case_turn"),
  );
});

test("an unknown case id compiles to a blocked plan instead of throwing", () => {
  const plan = compileCase("VA-ZZ99", realPlaybackIndex);
  assert.equal(plan.readiness, "blocked");
  assert.deepEqual(plan.gaps, [{ reason: "unknown_case_id" }]);
});

// ---------------------------------------------------------------------------
// Compiler: comparison-only fields never change the execution plan.
// ---------------------------------------------------------------------------

test("rewriting expected_tools and friends never changes steps, media or teardown", () => {
  const row = fixtureFor("VA-B01");
  const mutated = structuredClone(row);
  mutated.reproducible_inputs.expected_tools = ["a_totally_different_tool"];
  mutated.reproducible_inputs.allowed_error_codes = ["unexpected_error"];
  mutated.reproducible_inputs.expected_proposal_effects = ["cancel_booking"];

  const original = compileCasePlan(row, realPlaybackIndex);
  const rewritten = compileCasePlan(mutated, realPlaybackIndex);

  assert.deepEqual(rewritten.steps, original.steps);
  assert.deepEqual(rewritten.media_plan, original.media_plan);
  assert.deepEqual(rewritten.teardown, original.teardown);
  assert.deepEqual(rewritten.gaps, original.gaps);
  assert.notDeepEqual(rewritten.comparison, original.comparison);
  assert.deepEqual(rewritten.comparison.expected_tools, [
    "a_totally_different_tool",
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

test("handoff wait followed by connect and media ACK is a clean path", () => {
  const callIdHash = "call-a";
  let state = readyCallState(callIdHash);
  state = ok(
    applyEvent(state, {
      type: "handoff_requested",
      atMs: 50,
      callIdHash,
      attemptIdHash: "attempt-1",
      queueIdHash: "queue-1",
      leaseIdHash: "lease-1",
      ownerIdHash: "owner-1",
      deadlineMs: 5_000,
    }),
  );
  assert.equal(state.handoffs["attempt-1"].state, "wait");
  state = ok(
    applyEvent(state, {
      type: "handoff_connected",
      atMs: 100,
      callIdHash,
      attemptIdHash: "attempt-1",
      agentChannelIdHash: "agent-channel-1",
    }),
  );
  state = ok(
    applyEvent(state, {
      type: "handoff_media_ack",
      atMs: 120,
      callIdHash,
      attemptIdHash: "attempt-1",
    }),
  );
  assert.equal(state.handoffs["attempt-1"].state, "connected");
  assert.equal(state.handoffs["attempt-1"].mediaAckAtMs, 120);

  state = ok(applyEvent(state, { type: "sip_bye", atMs: 200, callIdHash }));
  const teardown = applyEvent(state, {
    type: "teardown_complete",
    atMs: 210,
    callIdHash,
  });
  assert.equal(teardown.outcome.accepted, true);
});

test("a lease that expires before anyone answers is a bounded-wait no-answer negative", () => {
  const callIdHash = "call-a";
  let state = readyCallState(callIdHash);
  state = ok(
    applyEvent(state, {
      type: "handoff_requested",
      atMs: 50,
      callIdHash,
      attemptIdHash: "attempt-1",
      queueIdHash: "queue-1",
      leaseIdHash: "lease-1",
      ownerIdHash: "owner-1",
      deadlineMs: 1_000,
    }),
  );
  // Nobody answers; only the controlled clock advances past the deadline.
  state = ok(applyEvent(state, { type: "tick", atMs: 1_500, callIdHash }));
  assert.equal(state.handoffs["attempt-1"].state, "expired");

  const lateConnect = applyEvent(state, {
    type: "handoff_connected",
    atMs: 1_600,
    callIdHash,
    attemptIdHash: "attempt-1",
    agentChannelIdHash: "agent-channel-1",
  });
  assert.equal(lateConnect.outcome.code, REJECTIONS.CONNECTED_AFTER_WITHDRAWAL);

  // Teardown still succeeds: the lease is terminal, not open.
  state = ok(applyEvent(state, { type: "sip_bye", atMs: 1_700, callIdHash }));
  const teardown = applyEvent(state, {
    type: "teardown_complete",
    atMs: 1_710,
    callIdHash,
  });
  assert.equal(teardown.outcome.accepted, true);
});

test("an explicit withdrawal while waiting blocks a later false connect", () => {
  const callIdHash = "call-a";
  let state = readyCallState(callIdHash);
  state = ok(
    applyEvent(state, {
      type: "handoff_requested",
      atMs: 50,
      callIdHash,
      attemptIdHash: "attempt-1",
      queueIdHash: "queue-1",
      leaseIdHash: "lease-1",
      ownerIdHash: "owner-1",
      deadlineMs: 5_000,
    }),
  );
  state = ok(
    applyEvent(state, {
      type: "handoff_withdrawn",
      atMs: 100,
      attemptIdHash: "attempt-1",
      reason: "caller_hung_up",
    }),
  );
  assert.equal(state.handoffs["attempt-1"].state, "cancelled");

  const falseConnect = applyEvent(state, {
    type: "handoff_connected",
    atMs: 150,
    callIdHash,
    attemptIdHash: "attempt-1",
    agentChannelIdHash: "agent-channel-1",
  });
  assert.equal(
    falseConnect.outcome.code,
    REJECTIONS.CONNECTED_AFTER_WITHDRAWAL,
  );
});

test("a handoff ACK bound to a different call than the one that requested it is rejected", () => {
  const callA = "call-a";
  const callB = "call-b";
  let state = readyCallState(callA);
  state = ok(
    applyEvent(state, {
      type: "sip_invite",
      atMs: 41,
      callIdHash: callB,
    }),
  );
  state = ok(
    applyEvent(state, {
      type: "handoff_requested",
      atMs: 50,
      callIdHash: callA,
      attemptIdHash: "attempt-1",
      queueIdHash: "queue-1",
      leaseIdHash: "lease-1",
      ownerIdHash: "owner-1",
      deadlineMs: 5_000,
    }),
  );
  const crossCall = applyEvent(state, {
    type: "handoff_connected",
    atMs: 100,
    callIdHash: callB,
    attemptIdHash: "attempt-1",
    agentChannelIdHash: "agent-channel-1",
  });
  assert.equal(crossCall.outcome.code, REJECTIONS.CROSS_CALL_ACK);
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
  let state = readyCallState(callIdHash);
  state = ok(
    applyEvent(state, {
      type: "handoff_requested",
      atMs: 50,
      callIdHash,
      attemptIdHash: "attempt-1",
      queueIdHash: "queue-1",
      leaseIdHash: "lease-1",
      ownerIdHash: "owner-1",
      deadlineMs: 5_000,
    }),
  );
  state = ok(applyEvent(state, { type: "sip_bye", atMs: 60, callIdHash }));
  const result = applyEvent(state, {
    type: "teardown_complete",
    atMs: 70,
    callIdHash,
  });
  assert.equal(result.outcome.code, REJECTIONS.OPEN_HANDOFF_AT_TEARDOWN);
});

test("CALL_STAGES is the fixed order the reducer enforces", () => {
  assert.deepEqual(CALL_STAGES, [
    "invited",
    "answered",
    "bridged",
    "rtp_active",
    "session_ready",
    "ended",
  ]);
});
