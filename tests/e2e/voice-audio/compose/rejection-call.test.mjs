import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { audioTurns } from "../../../fixtures/voice-audio-e2e/sources.mjs";
import { digestBytes } from "../evidence/format.mjs";
import { createRecogniser, voice } from "../faults/isolated/provider-peer.mjs";
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";
import { REQUIRED_STAGE_IDS } from "./run-harness.mjs";
import {
  useRefusal,
  rejectionClip,
  refusalSnapshot,
  verifyRejection,
  checkSpokenRefusal,
  checkRefusalPlayback,
} from "./rejection-call.mjs";

const candidate = "a".repeat(40);

test("the caller must receive the complete ordered readback before refusing", () => {
  const audio = voice("readback");
  const packets = Array.from({ length: audio.length / 160 }, (_, i) => ({
    payload: audio.subarray(i * 160, (i + 1) * 160),
  }));
  checkRefusalPlayback(packets);
  for (const bad of [
    [],
    packets.slice(0, -1),
    packets.toReversed(),
    packets.with(50, packets[49]),
  ])
    assert.throws(() => checkRefusalPlayback(bad), /unheard_readback/u);
});

const env = {
  VOICE_AUDIO_HOSTED_PG: "1",
  VOICE_ISOLATED_CANDIDATE_SHA: candidate,
  VOICE_COMPOSE_REJECTION_DIAGNOSTIC: "1",
};
test("refusal is opt-in and belongs to a single isolated candidate", () => {
  assert.equal(useRefusal({}, candidate), false);
  assert.equal(useRefusal(env, candidate), true);
  for (const bad of [
    { VOICE_AUDIO_HOSTED_PG: "0" },
    { VOICE_COMPOSE_FAULT: "cut_return" },
    { VOICE_ISOLATED_CANDIDATE_SHA: "b".repeat(40) },
    { VOICE_COMPOSE_REJECTION_DIAGNOSTIC: "true" },
  ]) {
    assert.throws(
      () => useRefusal({ ...env, ...bad }, candidate),
      /invalid_refusal_scope/u,
    );
  }
});
test("the provider recognizes the approved C12 clip, distinguishable from B01, silence and unrelated audio", async () => {
  const root = new URL("../../../fixtures/voice-audio-e2e/", import.meta.url);
  const { playbackAssets } = await validateCorpus(
    JSON.parse(readFileSync(new URL("manifest.json", root))),
    { assetRoot: root },
  );
  const asset = (id) => playbackAssets.find((a) => a.turn_id === id);
  const bytes = (id) =>
    readFileSync(new URL(asset(id).transcoded.location, root));
  const turn = asset("utt_c12_01");
  const args = { [turn.transcoded.location]: bytes(turn.turn_id) };
  const refusal = rejectionClip(playbackAssets, args, audioTurns);
  const yes = { id: "utt_b01_02", text: "yes", ulaw: bytes("utt_b01_02") };
  const recognise = createRecogniser([yes, refusal]);
  assert.equal(recognise(refusal.ulaw).id, "utt_c12_01");
  assert.equal(recognise(yes.ulaw).id, yes.id);
  assert.equal(recognise(Buffer.alloc(8000, 255)).id, null);
  assert.notEqual(recognise(bytes("utt_b01_01")).id, refusal.id);
  for (const invalid of [
    [],
    [turn, turn],
    [{ ...turn, case_id: "VA-B01" }],
    [{ ...turn, source_type: "other" }],
  ])
    assert.throws(
      () => rejectionClip(invalid, args, audioTurns),
      /missing_refusal_audio/u,
    );
  assert.throws(
    () =>
      rejectionClip(
        playbackAssets,
        { [turn.transcoded.location]: yes.ulaw },
        audioTurns,
      ),
    /missing_refusal_audio/u,
  );
});
const before = {
  voice_session_id: "s",
  call_id: "api",
  confirmation_id: "c",
  proposal_ref: "proposal",
  proposal_id: "p",
  intent_id: "i",
  operation_ref: "op",
  readback_playback_id: "play",
  playback_generation: 1,
  armed_after_playback_seq: "5",
  state: "awaiting_answer",
};
const row = {
  ...before,
  decision: "reject",
  state: "invalidated",
  order_id: null,
  receipt_status: null,
  work_status: null,
  job_id: null,
  active_confirmation_id: null,
};
const none = {
  orders: 0,
  jobs: 0,
  assignments: 0,
  tasks: 0,
  dispatch: 0,
  receipts: 0,
  consumed: 0,
};
test("only an invalidation on the just-played proposal qualifies", () => {
  const snapshot = refusalSnapshot(before, row, none);
  assert.equal(snapshot.state, "invalidated");
  for (const k of Object.keys(row)) {
    assert.throws(() =>
      refusalSnapshot(before, { ...row, [k]: "other" }, none),
    );
    const missing = { ...row };
    delete missing[k];
    assert.throws(() => refusalSnapshot(before, missing, none));
  }
  assert.throws(() =>
    refusalSnapshot({ ...before, state: "invalidated" }, row, none),
  );
  for (const k of Object.keys(none))
    assert.throws(() => refusalSnapshot(before, row, { ...none, [k]: 1 }));
});
function sample() {
  const witness = refusalSnapshot(before, row, none);
  const plan = digestBytes("plan");
  const refs = {
    call: digestBytes("sip"),
    apiCall: witness.call,
    providerCall: digestBytes("provider-call"),
    providerResponse: digestBytes("provider-response"),
    database: digestBytes("database"),
    pcap: digestBytes("media"),
    proposal: witness.proposal,
    session: witness.session,
    confirmation: witness.confirmation,
  };
  const other = Object.fromEntries(
    Object.keys(refs).map((k) => [k, digestBytes("positive" + k)]),
  );
  const clips = [digestBytes("request"), digestBytes("no")];
  const run = {
    candidateSha: candidate,
    runId: "no",
    profile: "media_only_deterministic",
    exitCode: 2,
    status: "blocked",
    livePasses: 0,
    liveAuthorized: false,
    firstFailure: null,
    smokePlanSha256: plan,
    stages: REQUIRED_STAGE_IDS.map((id) => ({ id, status: "acquired" })),
    cleanup: REQUIRED_STAGE_IDS.toReversed().map((id) => ({
      id,
      status: "released",
    })),
    results: {
      passed: [{ id: "sip_basic" }],
      blocked: SMOKE_STEP_IDS.slice(1).map((id, i) => ({
        id,
        reason:
          ["booking_rejected", "missing_booking_receipt"][i] ??
          "live_not_authorized",
      })),
      not_run: [],
      failed: [],
    },
  };
  const booking = {
    ...refs,
    booking: "blocked",
    decision: "reject",
    answer: "utt_c12_01",
    apiStatus: 201,
    decisionStatus: "rejected",
    recognizedShare: 0.85,
    receipt: null,
    receivedFrames: 100,
    notes: [
      { type: "spoke", prompt: "readback" },
      { type: "judged", clip: "utt_c12_01" },
      { type: "called", tool: "respond_to_confirmation" },
      { type: "result", tool: "respond_to_confirmation", outcome: "ok" },
    ],
    clips,
    rejected: witness,
    before: { ...none },
    afterAnswer: { ...none },
    effects: { ...none },
    uaToPbx: { lostPackets: 0 },
    pbxToUa: { lostPackets: 0 },
  };
  return {
    candidate,
    refusalSha256: clips[1],
    run,
    booking,
    dispatch: {
      call: refs.call,
      session: refs.session,
      result: { status: "blocked", reason: "missing_booking_receipt" },
      rejected: structuredClone(witness),
    },
    positive: {
      candidateSha: candidate,
      runId: "yes",
      smokePlanSha256: plan,
      booking: {
        ...other,
        decision: "confirm",
        answer: "utt_b01_02",
        clips: [clips[0], digestBytes("yes")],
      },
    },
    control: { candidateSha: candidate, runId: "cut" },
  };
}
test("keep the ten-step plan, independent call and cleanup, and zero live credit", () => {
  assert.equal(verifyRejection(sample()), true);
  for (const mutate of [
    (x) => (x.run.runId = x.control.runId),
    (x) => (x.run.candidateSha = "changed"),
    (x) => (x.run.firstFailure = {}),
    (x) => (x.run.livePasses = 1),
    (x) => (x.run.liveAuthorized = true),
    (x) => x.run.cleanup.pop(),
    (x) => x.run.cleanup.reverse(),
    (x) => (x.run.stages[1].status = "failed"),
    (x) => x.run.results.blocked.pop(),
    (x) => x.run.results.failed.push({}),
    (x) => x.run.results.blocked.reverse(),
    (x) => (x.booking.decision = "unclear"),
    (x) => (x.booking.apiStatus = 400),
    (x) => (x.booking.decisionStatus = "unclear"),
    (x) => (x.booking.recognizedShare = 0),
    (x) => (x.booking.answer = "utt_b01_02"),
    (x) => (x.booking.receivedFrames = 0),
    (x) => (x.booking.receivedFrames = 99),
    (x) => x.booking.notes.shift(),
    (x) => x.booking.notes.push({ type: "spoke", prompt: "booked" }),
    (x) => (x.booking.clips[1] = digestBytes("unrelated audio")),
    (x) => (x.booking.command = digestBytes("command")),
    (x) => (x.booking.work = digestBytes("work")),
    (x) => (x.booking.order = digestBytes("order")),
    (x) => (x.dispatch.call = x.positive.booking.call),
    (x) => (x.dispatch.session = x.positive.booking.session),
    (x) => (x.dispatch.effects = { ...none, jobs: 1 }),
    (x) => (x.booking.receipt = "succeeded"),
    (x) => (x.dispatch.offer = {}),
    (x) => (x.booking.pbxToUa.lostPackets = 1),
    (x) => (x.booking.clips = x.positive.booking.clips),
    (x) => (x.booking.rejected.state = "consumed"),
    (x) => (x.dispatch.rejected.proposal = digestBytes("wrong")),
    (x) => (x.booking.uaToPbx.lostPackets = 1),
    ...[
      "call",
      "apiCall",
      "providerCall",
      "providerResponse",
      "database",
      "confirmation",
      "session",
      "proposal",
      "pcap",
    ].map((key) => (x) => (x.positive.booking[key] = x.booking[key])),
  ]) {
    const o = sample();
    mutate(o);
    assert.throws(() => verifyRejection(o));
  }
});
for (const k of Object.keys(none))
  test("refuse any " + k + " before, during or after rejection", () => {
    for (const key of ["before", "afterAnswer", "effects", "late"]) {
      const x = sample();
      const row = key === "late" ? x.dispatch.rejected.effects : x.booking[key];
      row[k] = 1;
      assert.throws(() => verifyRejection(x));
      delete row[k];
      assert.throws(() => verifyRejection(x));
    }
  });

function spoken() {
  const armed = { confirmation: "c", session: "s", generation: 1, sequence: 5 };
  const slot = {
    voice_session_id: "s",
    confirmation_id: "c",
    decision: "reject",
    state: "invalidated",
    proposal_ref: "p",
    playback_generation: 1,
    armed_after_playback_seq: "5",
    readback_playback_id: "ready",
  };
  const judged = {
    type: "judged",
    decision: "reject",
    clip: "utt_c12_01",
    heard: 0.86,
  };
  const call = {
    name: "respond_to_confirmation",
    args: { proposal_ref: "p", decision: "reject" },
    done: { call_id: "request", response_id: "response" },
  };
  const context = {
    sourceUtteranceRefs: ["recent"],
    voiceSessionId: "s",
    providerCallId: "request",
    providerResponseId: "response",
  };
  const exchange = {
    name: call.name,
    statusCode: 201,
    session_id: "s",
    context,
    decision: "reject",
    data: {
      outcome: "ok",
      data: {
        decision_status: "rejected",
        proposal_ref: "p",
        confirmation_id: "c",
      },
    },
  };
  const answer = {
    decision: "reject",
    session: "s",
    confirmation: "c",
    principalId: "worker",
    sourceUtteranceRefs: ["recent"],
    refusal: {
      exchange,
      events: [
        judged,
        { type: "called", call },
        { type: "result", call, output: structuredClone(exchange.data) },
      ],
    },
  };
  const rows = [{ refs: ["recent"] }];
  const run = {
    database: {
      query: async (sql, params) => {
        assert.match(sql, /decision='reject'/u);
        assert.deepEqual(params, ["s", "c", "ready", 1, 5]);
        return { rows };
      },
    },
  };
  return {
    judged,
    call,
    slot,
    context,
    answer,
    exchange,
    rows,
    check: () => checkSpokenRefusal(run, slot, answer, armed),
  };
}
test("a non-authorizing answer is independently bound to the provider turn, API and saved playback", async () => {
  await spoken().check();
  const noRefs = spoken();
  noRefs.rows[0].refs =
    noRefs.answer.sourceUtteranceRefs =
    noRefs.context.sourceUtteranceRefs =
      [];
  await noRefs.check();
});
for (const [name, mutate] of [
  ["consent", (f) => (f.answer.decision = "confirm")],
  ["early", (f) => f.answer.refusal.events.reverse()],
  ["ambiguous audio", (f) => (f.judged.heard = 0.59)],
  ["no audio", (f) => (f.judged.clip = null)],
  ["unclear answer", (f) => (f.judged.decision = "unclear")],
  ["missing tool output", (f) => f.answer.refusal.events.pop()],
  [
    "different tool output",
    (f) =>
      (f.answer.refusal.events[2].output.data.decision_status = "accepted"),
  ],
  [
    "different confirmation",
    (f) => (f.exchange.data.data.confirmation_id = "previous"),
  ],
  [
    "different returned proposal",
    (f) => (f.exchange.data.data.proposal_ref = "previous"),
  ],
  [
    "unclear response",
    (f) => (f.exchange.data.data.decision_status = "unclear"),
  ],
  ["booking response", (f) => (f.exchange.data.data.booking_ref = "order")],
  ["other clip", (f) => (f.judged.clip = "utt_b01_02")],
  ["duplicate", (f) => f.answer.refusal.events.push(f.judged)],
  ["proposal", (f) => (f.call.args.proposal_ref = "old")],
  ["unbound decision", (f) => (f.exchange.decision = "confirm")],
  ["response", (f) => (f.call.done.response_id = "other")],
  ["generation", (f) => (f.slot.playback_generation = 2)],
  ["previous playback", (f) => (f.slot.armed_after_playback_seq = "4")],
  ["failed response", (f) => (f.exchange.statusCode = 500)],
  ["silent fallback", (f) => (f.answer.refusal = undefined)],
  ["fabricated authority", (f) => (f.context.confirmationUtterance = {})],
  ["no match", (f) => f.rows.pop()],
  ["different evidence", (f) => (f.rows[0].refs = [])],
]) {
  test("the refusal cannot use " + name, async () => {
    const value = spoken();
    mutate(value);
    await assert.rejects(value.check());
  });
}
