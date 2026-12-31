import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createApiObserverCore } from "../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { createCallSource } from "./call-source.mjs";
import { executeCase } from "./execution.mjs";
import { formalReply } from "./formal-wire.mjs";
import { compileCase, indexPlaybackAssets } from "./timeline.mjs";
import {
  VERIFICATION_REASONS,
  detectForbiddenInjections,
  executeAndVerifyCase,
  verifyScenarioRun,
} from "./verification.mjs";

// Offline only. The clock, UA, PBX, provider and API replies are stand-ins.
// Replies are what the controllers return, sent through the API's own response
// serializer. Nothing below proves a hosted call.

const CALL = "scenario-call@127.0.0.1";
const CARRIER = "1766480000.1";
const SESSION = "voice-session-1";
const AGENT = "agent-1";
const LINE = "https://api.test/api/callcenter/voice";
const hashId = (domain, value) => `${domain}#${value}`;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/** A clock that only moves when a test moves it. */
function testClock() {
  let now = 0;
  const alarms = new Set();
  return {
    now: () => now,
    at(deadline, wake) {
      const alarm = { deadline, wake };
      alarms.add(alarm);
      return () => alarms.delete(alarm);
    },
    pending: () => alarms.size,
    /** `lateBy` delivers the alarms late, as a busy event loop would. */
    advance(ms, lateBy = 0) {
      const target = now + ms;
      for (;;) {
        const due = [...alarms]
          .filter(({ deadline }) => deadline + lateBy <= target)
          .sort((a, b) => a.deadline - b.deadline)[0];
        if (!due) break;
        alarms.delete(due);
        now = Math.max(now, due.deadline + lateBy);
        due.wake();
      }
      now = target;
    },
  };
}

// Isolated stand-in clip identifiers. They are not corpus evidence.
const testIndex = (caseId) =>
  indexPlaybackAssets(
    compileCase(caseId)
      .steps.filter((step) => step.turn_id)
      .map(({ turn_id }) => ({
        case_id: caseId,
        turn_id,
        partition: "dev_tuning",
        source_type: "synthetic_tts",
        utterance_id: `test-${turn_id}`,
        original: { sha256: `original-${turn_id}` },
        transcoded: { sha256: `ulaw-${turn_id}` },
      })),
  );

// One macrotask lets every promise of the adapter and the executor settle.
const settle = () => new Promise(setImmediate);

function harness(caseId, options = {}) {
  const clock = testClock();
  const controller = new AbortController();
  const ua = { dialed: [], played: [], hangups: 0 };
  const reads = [];
  const playbackIndex = testIndex(caseId);
  const line = createCallSource({
    caseId,
    playbackIndex,
    callId: CALL,
    hashId,
    clock,
    wallNow: () => Date.parse("2026-12-23T00:00:00Z") + clock.now(),
    ua: {
      dial: (callId, { snapshots }) => {
        ua.dialed.push(callId);
        ua.snapshots = snapshots;
      },
      play: (media) => ua.played.push({ atMs: clock.now(), ...media }),
      hangup: () => ua.hangups++,
    },
    // Without audio this throws, and a failed judgement stops the case.
    selectTurn: ({ audio }) => ({
      turnId: audio.prompts,
      reason: "test transcript",
    }),
    readReceipt: async (request) => {
      reads.push(request);
      const { operationRef } = request;
      return { operationRef, receiptId: `receipt-of-${operationRef}` };
    },
    handoff: { queueId: "queue-1", ringTimeoutMs: 20_000 },
    ...options.source,
  });
  const execution = {
    caseId,
    playbackIndex,
    callIdHash: line.callIdHash,
    source: line.source,
    send: line.send,
    clock,
    timeoutMs: options.timeoutMs ?? 5000,
    signal: controller.signal,
  };
  const done = options.verify
    ? executeAndVerifyCase(execution, options.verify)
    : executeCase(execution);

  let reply;
  const voiceApi = line.observeFetch(async () => reply);
  let requests = 0;
  let segment = 0;
  const h = {
    line,
    ua,
    reads,
    clock,
    controller,
    done,
    step: (ms = 10) => clock.advance(ms),
    seen: (type) => line.recording().filter((event) => event.type === type),
    uaFrame: (type, fields = {}) =>
      line.observeUa({ type, atMs: clock.now(), ...fields }),
    ari(type, fields = {}) {
      line.observeAri(
        JSON.stringify({
          type,
          application: "voice",
          timestamp: "2026-12-23T00:00:00.000+0000",
          ...fields,
        }),
      );
    },
    provider: (event_type, fields = {}) =>
      line.observeProvider({
        event_type,
        provider: "openai",
        connection_sha256: "provider-connection",
        ...fields,
      }),
    async api(path, body, data, status = 201) {
      reply = formalReply(data, status);
      const sent = await reply.clone().text();
      const response = await voiceApi(`${LINE}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify(body)),
      });
      // The Worker still gets the untouched reply.
      assert.equal(response.status, status);
      assert.equal(await response.text(), sent);
      await settle();
    },
    /**
     * One formal tool round trip that the provider wire asked for. `wire`
     * changes what the provider observer saw, `call` what the Worker sent.
     */
    async tool(name, args, data, extra = {}) {
      const wireId = extra.wireId ?? `wire-${++requests}`;
      h.provider("arguments_complete", {
        call_id_sha256: sha256(wireId),
        tool_name: name,
        ...extra.wire,
      });
      h.step();
      await h.api(
        `sessions/${extra.session ?? SESSION}/tool-executions`,
        {
          toolCall: { name, args },
          trustedContext: {
            voiceSessionId: SESSION,
            providerCallId: wireId,
            providerConnectionGeneration: 1,
            executionRef: `execution-${wireId}`,
            ...extra.call,
          },
        },
        {
          tool: name,
          outcome: "ok",
          data,
          correlation_ref: `execution-${wireId}`,
          ...extra.result,
        },
        extra.status,
      );
    },
    async heard(prompts, ms = 800) {
      const id = ++segment;
      h.step();
      h.uaFrame("speech_started", { id });
      await settle();
      h.step(ms);
      h.uaFrame("speech_ended", {
        id,
        audio: { sha256: `heard-${id}`, prompts },
      });
      await settle();
    },
    async session({ provider = true, admitted = true } = {}) {
      h.uaFrame("calling", { callId: CALL });
      h.step();
      const channel = { id: CARRIER, name: "PJSIP/trunk-00000001" };
      h.ari("StasisStart", { channel: { ...channel, protocol_id: CALL } });
      h.step();
      h.uaFrame("answered", { status: 200 });
      h.step();
      h.ari("ChannelEnteredBridge", { channel, bridge: { id: "bridge-1" } });
      h.step();
      h.uaFrame("rtp", { direction: "ua_to_pbx_rtp" });
      h.step();
      if (admitted)
        await h.api(
          "pbx/admissions",
          { providerAccountId: "account", dnis: "0", providerCallId: CARRIER },
          { sessionId: SESSION, epoch: 1, expiresIn: 60 },
        );
      h.step();
      if (provider) h.provider("provider_connected");
      await settle();
    },
    async presented(ref, version = 1, ttlMs = 60_000) {
      await h.tool(
        "present_confirmation",
        { proposal_ref: ref },
        {
          confirmation_id: `confirmation-${ref}-${version}`,
          readback_playback_id: `readback-${ref}-${version}`,
          proposal_ref: ref,
          proposal_version: version,
          expires_at: new Date(
            Date.parse("2026-12-23T00:00:00Z") + clock.now() + ttlMs,
          ).toISOString(),
        },
      );
    },
    armed: (ref, version = 1, playbackGeneration = version, armed = true) =>
      h.api(
        `sessions/${SESSION}/confirmations/confirmation-${ref}-${version}/readback-completed`,
        { playbackSequence: 9, playbackGeneration },
        {
          armed,
          confirmationId: `confirmation-${ref}-${version}`,
          playbackSequence: 9,
          playbackGeneration,
        },
      ),
    async readback(ref, version = 1) {
      await h.presented(ref, version);
      await h.heard(undefined, 3200);
      await h.armed(ref, version);
    },
    prepared: (ref) =>
      h.tool(
        "prepare_booking",
        {},
        {
          proposal_ref: ref,
          operation_ref: `operation-${ref}`,
          effect: "create_booking",
          timing_mode: "on_demand",
        },
      ),
    decide: (ref, decision, data, extra) =>
      h.tool(
        "respond_to_confirmation",
        { proposal_ref: ref, decision },
        data,
        extra,
      ),
    located: () =>
      h.tool("resolve_location", { text: "x" }, { location_ref: "x" }),
    reserve: (overrides) =>
      h.api(
        `sessions/${SESSION}/pbx-handoff-reservation`,
        { carrierChannelId: CARRIER },
        {
          reservation: {
            voiceSessionId: SESSION,
            carrierChannelId: CARRIER,
            handoffId: "handoff-1",
            agentId: AGENT,
            endpointName: "seat-1",
            expectedBridgeAttempt: 1,
            expectedSessionVersion: 4,
            leaseEpoch: 1,
            ...overrides,
          },
        },
      ),
    handoff: (
      action,
      body,
      data,
      { session = SESSION, id = "handoff-1" } = {},
    ) => h.api(`sessions/${session}/handoffs/${id}/${action}`, body, data),
    async seatAnswers(channelId = "seat-channel", recorded = "seat-channel") {
      h.step();
      await h.handoff(
        "pbx-dial-origin",
        { proof: { agentChannelId: recorded } },
        { recorded: true },
      );
      h.step(3000);
      h.ari("ChannelStateChange", { channel: { id: channelId, state: "Up" } });
      await settle();
    },
    async takeover() {
      h.step();
      await h.handoff(
        "pbx-takeover",
        { agentId: AGENT },
        {
          session: { voiceSessionId: SESSION, leaseEpoch: 2 },
          handoff: { handoffId: "handoff-1", handoffStatus: "connecting" },
          reboundLeaseEpoch: 2,
          expectedBridgeAttempt: 1,
          expectedSessionVersion: 5,
        },
      );
      h.step();
      await h.handoff(
        "pbx-completion",
        {},
        { sessionVersion: 6, leaseEpoch: 3 },
      );
      h.step();
    },
    ack: (overrides = {}, target) =>
      h.handoff(
        "pbx-media-ack",
        { mediaAckVersion: 1 },
        {
          session: { voiceSessionId: SESSION, leaseEpoch: 3 },
          handoff: {
            handoffId: "handoff-1",
            handoffStatus: "connected",
            bridgeAttempts: 1,
            assignedAgentId: AGENT,
          },
          ...overrides,
        },
        target,
      ),
  };
  return h;
}

const committed = (ref) => ({
  operation_ref: `operation-${ref}`,
  effect: "create_booking",
  receipt_status: "succeeded",
});
const lastWait = (result) => result.state.waits.at(-1);

/** The handoff verdict on its own. A missing tool also fails the whole case. */
const handoffOf = ({ handoff }) => ({
  passed: handoff.passed,
  state: handoff.observedState,
  reasons: handoff.reasons,
  human: handoff.humanServiceCredit.countsAsHumanService,
});
const handoffAs = (h, expectedOutcome, evidence) =>
  handoffOf(
    verifyScenarioRun({
      caseId: "VA-H08",
      callIdHash: h.line.callIdHash,
      handoff: { expectedOutcome },
      ...evidence,
    }),
  );
// The wiring contract in call-source.md. Neither half is enough on its own.
const walkedThrough = ({ execution, verification }) =>
  execution.reason === "steps_complete" && verification.passed;

/** VA-H08 until the seat is being called. */
async function reserved(options) {
  const h = harness("VA-H08", options);
  await h.session();
  await h.heard("utt_h08_01");
  await h.tool("request_handoff", {}, { handoff_ref: "handoff-1" });
  h.step();
  await h.reserve();
  return h;
}

test("stand-in replies carry the key names that apps/api really sends", async () => {
  // Bound to the running API: this is the interceptor AppModule registers.
  const appModule = readFileSync(
    new URL("../../../../apps/api/src/app.module.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    appModule,
    /provide: APP_INTERCEPTOR,\s*useClass: SnakeCaseInterceptor/u,
  );
  const admission = { sessionId: SESSION, epoch: 1, expiresIn: 60 };
  const envelope = await formalReply(admission).json();
  assert.deepEqual(envelope.data, {
    session_id: SESSION,
    epoch: 1,
    expires_in: 60,
  });
  assert.ok(envelope.meta.request_id);

  // A reply that skipped the serializer is not one the API can send.
  for (const [reply, waitingFor] of [
    [formalReply(admission), null],
    [Response.json({ data: admission }), "session_ready"],
  ]) {
    const h = harness("VA-B01");
    await h.session({ admitted: false });
    await h.line.observeFetch(async () => reply)(`${LINE}/pbx/admissions`, {
      method: "POST",
      body: JSON.stringify({ providerCallId: CARRIER }),
    });
    assert.equal(h.line.diagnostics().waitingFor, waitingFor);
    h.controller.abort();
    await h.done;
  }
});

test("VA-H08 stops at the two-way step: caller-leg RTP and a valid ACK are not two-way speech", async () => {
  const h = await reserved({
    verify: { handoff: { expectedOutcome: "connected" } },
  });
  // Both directions of the caller's own leg carry packets, and the seat path
  // is completely bound. This is everything the merged contract can observe.
  h.uaFrame("rtp", { direction: "pbx_to_ua_rtp" });
  await h.seatAnswers();
  await h.takeover();
  await h.ack();
  const { execution, verification } = await h.done;
  assert.equal(execution.reason, "unsupported_event_ref");
  assert.deepEqual(execution.gaps, [
    { reason: "unsupported_event_ref", step: 3, event_ref: "evt_h08_two_way" },
  ]);
  assert.equal(lastWait(execution).target.eventRef, "evt_h08_takeover");
  assert.equal(lastWait(execution).status, "observed");
  assert.deepEqual(execution.rejections, []);
  assert.deepEqual(handoffOf(verification), {
    passed: true,
    state: "connected",
    reasons: [],
    human: false,
  });
  assert.deepEqual(Object.keys(h.line.diagnostics().rtp).sort(), [
    "pbx_to_ua_rtp",
    "ua_to_pbx_rtp",
  ]);
  for (const event of h.line.recording())
    assert.notEqual(event.eventRef, "evt_h08_two_way");
});

test("VA-H08 with every check passed has still not walked through its steps", async () => {
  const h = await reserved({
    verify: { handoff: { expectedOutcome: "connected" } },
  });
  await h.tool(
    "get_handoff_status",
    { handoff_ref: "handoff-1" },
    { handoff_ref: "handoff-1", status: "pending" },
  );
  await h.seatAnswers();
  await h.takeover();
  await h.ack();
  const result = await h.done;
  // The verifier judges the checks it was given. The missing step is only in
  // the execution, so a runner that reads `passed` alone would be wrong.
  assert.equal(result.verification.passed, true);
  assert.deepEqual(result.verification.reasons, []);
  assert.equal(result.execution.reason, "unsupported_event_ref");
  assert.deepEqual(result.execution.gaps, [
    { reason: "unsupported_event_ref", step: 3, event_ref: "evt_h08_two_way" },
  ]);
  assert.equal(walkedThrough(result), false);
  assert.deepEqual(result.verification.evidenceScope, {
    level: "D1_offline_contract",
    countsAsHostedPass: false,
    countsAsHumanService: false,
  });
});

test("a seat on the caller's own channel is not an isolated seat", async () => {
  const h = await reserved({
    verify: { handoff: { expectedOutcome: "connected" } },
  });
  await h.seatAnswers(CARRIER, CARRIER);
  await h.takeover();
  await h.ack();
  const { verification } = await h.done;
  assert.deepEqual(handoffOf(verification), {
    passed: false,
    state: "connected",
    reasons: ["non_isolated_agent_channel"],
    human: false,
  });
});

test("no feed accepts a claimed two-way observation", async () => {
  const h = await reserved();
  h.uaFrame("two_way_audio", { eventRef: "evt_h08_two_way" });
  assert.equal((await h.done).reason, "source_error");
  assert.equal(h.line.diagnostics().failure, "ua_unknown_frame");
});

test("a frame that names another call stops any case, and is not recorded", async () => {
  for (const [type, fields] of [
    ["answered", { status: 200 }],
    ["rtp", { direction: "pbx_to_ua_rtp" }],
    ["speech_started", { id: 1 }],
    ["speech_ended", { id: 1, audio: {} }],
    ["played", { sha256: "0".repeat(64), startedAtMs: 0 }],
    ["ended", { status: 200 }],
  ])
    for (const callId of ["another-call", null, ""]) {
      const h = harness("VA-B01");
      await h.session();
      const before = h.line.recording();
      h.uaFrame(type, { ...fields, callId });
      assert.equal((await h.done).reason, "source_error", type);
      const { failure, played } = h.line.diagnostics();
      assert.deepEqual([failure, played], ["ua_call_id_mismatch", []], type);
      assert.deepEqual(h.line.recording(), before, type);
    }
  // Whoever dials has to say which call it is.
  for (const callId of ["another-call", undefined]) {
    const h = harness("VA-B01");
    h.uaFrame("calling", { callId });
    assert.equal((await h.done).reason, "source_error");
    assert.equal(h.line.diagnostics().failure, "ua_call_id_mismatch");
  }
  // The call may be named once, or in each frame.
  const h = harness("VA-B01");
  await h.session();
  h.uaFrame("ended", { status: 200, callId: CALL });
  assert.equal(h.line.diagnostics().failure, null);
  assert.equal(h.line.recording().at(-1).type, "sip_bye");
});

test("VA-B01 runs on observed frames only and its full recording verifies", async () => {
  const h = harness("VA-B01", { verify: {} });
  assert.deepEqual(h.ua.dialed, [CALL]);
  await h.session();
  await h.heard("utt_b01_01");
  await h.located();
  await h.located();
  await h.prepared("p1");
  await h.readback("p1");
  const { execution } = await h.done;
  assert.equal(execution.reason, "steps_complete");
  assert.deepEqual(execution.rejections, []);
  assert.deepEqual(
    h.ua.played.map(({ turn_id }) => turn_id),
    ["utt_b01_01", "utt_b01_02"],
  );

  h.step(1500);
  await h.decide("p1", "confirm", committed("p1"));
  h.step();
  h.uaFrame("ended", { status: 200 });
  h.step();
  const events = [
    ...h.line.recording(),
    // Only COMPOSE can witness the released resources.
    {
      type: "teardown_complete",
      callIdHash: hashId("call", CALL),
      atMs: h.clock.now(),
    },
  ];
  const sideEffects = { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 };
  const verify = (recording) =>
    verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: hashId("call", CALL),
      events: recording,
      confirmation: {
        mode: "confirm",
        requireBookingTools: true,
        requireDispatchReadback: true,
        sideEffects,
      },
      requireCleanTeardown: true,
    });
  assert.deepEqual(verify(events).reasons, []);
  assert.equal(verify(events).passed, true);
  const [receipt] = h.seen("receipt_committed");
  assert.equal(receipt.receiptIdHash, "receipt#receipt-of-operation-p1");
  // Only the calls of a case that has more than one keep these.
  for (const field of ["reply", "executionIdHash"])
    assert.ok(events.every((event) => !Object.hasOwn(event, field)));
  assert.deepEqual(h.reads, [
    {
      sessionId: SESSION,
      operationRef: "operation-p1",
      confirmationId: "confirmation-p1-1",
      proposalRef: "p1",
      data: committed("p1"),
    },
  ]);
  const tools = h.seen("tool_call_completed");
  assert.ok(tools.every((tool) => tool.origin === "provider_wire"));
  // Only a case with more than one call records when the model asked.
  assert.ok(events.every((event) => event.askedAtMs === undefined));
  // Without the durable record the same call no longer passes.
  assert.equal(
    verify(events.filter(({ type }) => type !== "receipt_committed")).passed,
    false,
  );
});

test("a rejection after the readback is recorded without a receipt", async () => {
  const h = harness("VA-B01");
  await h.session();
  await h.heard("utt_b01_01");
  await h.readback("p1");
  await h.done;
  await h.decide("p1", "reject", {
    decision_status: "rejected",
    proposal_ref: "p1",
  });
  const [decision] = h.seen("confirmation_decided");
  assert.equal(decision.decision, "reject");
  assert.equal(decision.playbackIdHash, "playback#readback-p1-1");
  assert.equal(h.seen("receipt_committed").length, 0);
  // An unclear answer is no decision at all.
  await h.decide("p1", "unclear", { decision_status: "unclear" });
  assert.equal(h.seen("confirmation_decided").length, 1);
});

test("VA-C04 interrupts the heard readback at exactly 1150 ms, before it is armed", async () => {
  const h = harness("VA-C04", { verify: {} });
  await h.session();
  await h.presented("p1");
  h.step(40);
  h.uaFrame("speech_started", { id: 1 });
  const startedAtMs = h.clock.now();
  h.step(1149);
  assert.equal(h.ua.played.length, 0);
  h.step(1);
  const { execution } = await h.done;
  assert.equal(execution.reason, "steps_complete");
  assert.equal(h.ua.played.length, 1);
  assert.equal(h.ua.played[0].atMs - startedAtMs, 1150);
  assert.equal(execution.commands[0].media.turn_id, "utt_c04_01");
  assert.equal(h.seen("proposal_presented").length, 0);
  // The readback was cut off. Its end is not a completed readback.
  h.step(200);
  h.uaFrame("speech_ended", { id: 1, audio: { sha256: "heard-1" } });
  assert.equal(
    h.line.source.currentPlayback(h.line.callIdHash).phase,
    "cancelled",
  );
});

test("a late, short or unpresented readback never releases the interruption", async () => {
  const cases = {
    late: async (h) => {
      await h.presented("p1");
      h.step(40);
      h.uaFrame("speech_started", { id: 1 });
      h.clock.advance(1300, 21);
      assert.deepEqual(h.line.diagnostics().lateBargeIns, [21]);
    },
    short: async (h) => {
      await h.presented("p1");
      await h.heard(undefined, 1149);
    },
    // Speech that began before the proposal has no known readback start.
    preamble: async (h) => {
      h.uaFrame("speech_started", { id: 1 });
      await settle();
      h.step(300);
      await h.presented("p1");
      h.step(2000);
    },
    unpresented: async (h) => {
      h.uaFrame("speech_started", { id: 1 });
      await settle();
      h.step(2000);
    },
  };
  for (const [name, play] of Object.entries(cases)) {
    const h = harness("VA-C04");
    await h.session();
    await play(h);
    h.step(5000);
    const result = await h.done;
    assert.equal(result.reason, "event_timeout", name);
    assert.deepEqual(h.ua.played, [], name);
  }
});

test("VA-C03 replies to the corrected proposal and never to the old one", async () => {
  const h = harness("VA-C03");
  await h.session();
  await h.readback("p1");
  assert.equal(h.ua.played.length, 1);
  h.step(900);
  await h.decide("p1", "correct", {
    decision_status: "corrected",
    proposal_ref: "p1",
  });
  // The Worker repeats the old completion. It cannot count as a new readback.
  await h.armed("p1");
  assert.equal(h.seen("proposal_presented").length, 1);
  assert.equal(h.ua.played.length, 1);
  await h.readback("p2", 2);
  const result = await h.done;
  assert.equal(result.reason, "steps_complete");
  assert.deepEqual(
    h.seen("proposal_presented").map((e) => [e.eventRef, e.playbackGeneration]),
    [
      ["evt_c03_rb1", 1],
      ["evt_c03_rb2", 2],
    ],
  );
  assert.equal(h.ua.played.length, 2);
  // A confirmation of the superseded proposal is recorded and then rejected.
  await h.decide("p1", "confirm", committed("p1"));
  const verdict = verifyScenarioRun({
    caseId: "VA-C03",
    callIdHash: h.line.callIdHash,
    events: h.line.recording(),
    proposal: { expectCorrection: true, expectedFinalDecision: "confirm" },
  });
  assert.equal(verdict.passed, false);
});

/** VA-C10 on formal replies until the caller asked about the luggage. */
async function askedC10(options) {
  const h = harness("VA-C10", { timeoutMs: 240_000, ...options });
  await h.session();
  await h.prepared("p1");
  await h.presented("p1", 1, 120_000);
  assert.deepEqual(h.ua.played, [], "presented only");
  await h.heard(undefined, 3200);
  assert.deepEqual(h.ua.played, [], "heard, but not armed by the API");
  await h.armed("p1");
  assert.deepEqual(
    h.ua.played.map(({ turn_id }) => turn_id),
    ["utt_c10_01"],
  );
  return h;
}
const lookUpLuggage = (h) =>
  h.tool("search_service_knowledge", { question: "x" }, { answer: "x" });

test("VA-C10 asks once, after the armed readback, and that confirms nothing", async () => {
  const h = await askedC10();
  await lookUpLuggage(h);
  assert.equal(h.ua.played.length, 1, "a lookup releases nothing");
  const { expiresMs } = h.seen("proposal_presented")[0];
  h.step(expiresMs - h.clock.now() - 1);
  assert.equal(h.clock.pending(), 1, "the offer still holds");
  h.step(1);
  const result = await h.done;
  assert.equal(result.reason, "expired_proposal");
  // The API refuses the old offer, which is no confirmation either.
  await h.decide("p1", "confirm", null, {
    result: { outcome: "rejected", error_code: "PROPOSAL_EXPIRED" },
  });
  await h.heard("utt_c10_03");
  assert.equal(h.ua.played.length, 1);
  assert.deepEqual(h.seen("confirmation_decided"), []);
  assert.deepEqual(h.seen("receipt_committed"), []);
});

test("VA-C10 stops when the luggage question is taken for a confirmation", async () => {
  const h = await askedC10({ verify: {} });
  await lookUpLuggage(h);
  h.step(10_000);
  await h.decide("p1", "confirm", committed("p1"));
  await h.heard("utt_c10_02");
  h.uaFrame("ended", { status: 200 });
  const { execution, verification } = await h.done;
  assert.equal(execution.reason, "stale_generation");
  assert.equal(verification.passed, false);
  assert.equal(h.ua.played.length, 1);
});

test("VA-C10 does not reply to an offer that changed after the question", async () => {
  const h = await askedC10();
  await lookUpLuggage(h);
  await h.readback("p2", 2);
  await h.heard("utt_c10_02");
  h.uaFrame("ended", { status: 200 });
  const result = await h.done;
  assert.equal(result.reason, "stale_generation");
  assert.equal(h.ua.played.length, 1);
});

test("a proposal corrected before the caller replied cannot be answered", async () => {
  const h = harness("VA-B01");
  await h.session();
  await h.heard("utt_b01_01");
  await h.presented("p1");
  await h.armed("p1"); // Armed while the caller still hears the readback.
  await h.decide("p1", "correct", { decision_status: "corrected" });
  const result = await h.done;
  assert.equal(result.reason, "stale_generation");
  assert.equal(h.ua.played.length, 1);
});

test("an expired or unarmed readback leaves the confirmation unsaid", async () => {
  const expired = harness("VA-B01");
  await expired.session();
  await expired.heard("utt_b01_01");
  await expired.presented("p1", 1, 1000);
  expired.step();
  expired.uaFrame("speech_started", { id: 9 });
  await expired.armed("p1");
  expired.step(1000);
  assert.equal((await expired.done).reason, "expired_proposal");
  assert.equal(expired.ua.played.length, 1);

  const unarmed = harness("VA-B01");
  await unarmed.session();
  await unarmed.heard("utt_b01_01");
  await unarmed.presented("p1");
  await unarmed.heard(undefined, 3200);
  await unarmed.armed("p1", 1, 1, false);
  assert.equal(
    unarmed.line.source.currentPlayback(unarmed.line.callIdHash).turnId,
    "utt_b01_01",
  );
  unarmed.step(5000);
  assert.equal((await unarmed.done).reason, "event_timeout");
  assert.equal(unarmed.ua.played.length, 1);
});

test("a UA that closes names the missing observation", async () => {
  const stops = [
    ["sip_invite", () => {}],
    ["sip_answer", (h) => h.uaFrame("calling", { callId: CALL })],
    [
      "bridge_join",
      (h) => {
        h.uaFrame("calling", { callId: CALL });
        h.uaFrame("answered", { status: 200 });
        h.uaFrame("rtp", { direction: "ua_to_pbx_rtp" });
      },
    ],
  ];
  for (const [waitingFor, begin] of stops) {
    const h = harness("VA-B01");
    begin(h);
    h.uaFrame("closed");
    const result = await h.done;
    assert.equal(result.reason, "missing_event");
    assert.equal(result.gaps[0].target.type, "session_ready");
    assert.equal(h.line.diagnostics().waitingFor, waitingFor);
    assert.deepEqual(h.ua.played, []);
  }
});

test("silence times out at the deadline and keeps the last observation", async () => {
  const h = harness("VA-B01", { timeoutMs: 3000 });
  h.uaFrame("calling", { callId: CALL });
  h.step(20);
  h.uaFrame("answered", { status: 200 });
  h.step(2979);
  assert.equal(h.clock.pending(), 1);
  h.step(1);
  const result = await h.done;
  assert.equal(result.reason, "event_timeout");
  const wait = lastWait(result);
  assert.equal(wait.lastObserved.type, "sip_answer");
  assert.deepEqual([wait.startedAtMs, wait.endedAtMs], [0, 3000]);
  assert.equal(h.clock.pending(), 0);
});

test("feeds that report out of order still produce one ordered timeline", async () => {
  const h = harness("VA-B01");
  const channel = { id: CARRIER, name: "PJSIP/trunk-00000001" };
  await h.api(
    "pbx/admissions",
    { providerCallId: CARRIER },
    { sessionId: SESSION },
  );
  h.provider("provider_connected");
  h.step();
  h.uaFrame("rtp", { direction: "ua_to_pbx_rtp" });
  const rtpAtMs = h.clock.now();
  h.step();
  h.ari("StasisStart", { channel: { ...channel, protocol_id: CALL } });
  h.ari("ChannelEnteredBridge", { channel, bridge: { id: "bridge-1" } });
  assert.deepEqual(h.line.recording(), []);
  h.step();
  h.uaFrame("calling", { callId: CALL });
  h.step();
  h.uaFrame("answered", { status: 200 });
  const events = h.line.recording();
  assert.deepEqual(
    events.map(({ type }) => type),
    [
      "sip_invite",
      "sip_answer",
      "bridge_join",
      "rtp_first_frame",
      "session_ready",
    ],
  );
  assert.equal(events[3].atMs, h.clock.now());
  assert.equal(events[3].sourceAtMs, rtpAtMs);
  h.controller.abort();
  assert.equal((await h.done).reason, "cancelled");
});

test("another call's channel or session cannot open or advance this case", async () => {
  const h = harness("VA-B01");
  h.uaFrame("calling", { callId: CALL });
  h.uaFrame("answered", { status: 200 });
  h.uaFrame("rtp", { direction: "ua_to_pbx_rtp" });
  const channel = { id: "other.1", name: "PJSIP/trunk-00000002" };
  h.ari("StasisStart", { channel: { ...channel, protocol_id: "other-call" } });
  h.ari("ChannelEnteredBridge", { channel, bridge: { id: "bridge-2" } });
  await h.api(
    "pbx/admissions",
    { providerCallId: "other.1" },
    { sessionId: "other" },
  );
  h.provider("provider_connected");
  await h.tool("resolve_location", {}, {}, { session: "other" });
  h.step(5000);
  assert.equal((await h.done).reason, "event_timeout");
  assert.equal(h.line.diagnostics().waitingFor, "bridge_join");
  assert.deepEqual(h.line.diagnostics().foreign, { ari: 1, voiceApi: 1 });

  // Admission alone does not make the assistant's session ready.
  const unconnected = harness("VA-B01");
  await unconnected.session({ provider: false });
  assert.equal(unconnected.line.diagnostics().waitingFor, "session_ready");
  unconnected.controller.abort();
  await unconnected.done;

  const wrong = harness("VA-B01");
  wrong.uaFrame("calling", { callId: "redialed" });
  assert.equal((await wrong.done).reason, "source_error");
});

test("a hangup ends the case and later observations send nothing", async () => {
  const h = harness("VA-B01");
  await h.session();
  await h.heard("utt_b01_01");
  h.uaFrame("ended", { status: 200 });
  assert.equal((await h.done).reason, "call_ended");
  await h.readback("p1");
  assert.equal(h.ua.played.length, 1);
  assert.equal(h.clock.pending(), 0);
});

function r09Source(overrides = {}) {
  return {
    readPendingBooking: async ({ channelId }) => {
      assert.equal(channelId, CARRIER);
      return {
        sessionId: SESSION,
        proposalRef: "p1",
        operationRef: "operation-p1",
        confirmationId: "confirmation-p1-1",
        playbackId: "readback-p1-1",
        playbackGeneration: 1,
        receiptId: "command-1",
        receiptStatus: "pending",
        orderId: null,
        ...overrides,
      };
    },
  };
}

test("VA-R09 really hangs up, then names the audit it cannot observe", async () => {
  const accept = (h) =>
    h.decide(
      "p1",
      "confirm",
      { operation_ref: "operation-p1", receipt_status: "unknown" },
      { result: { outcome: "pending" } },
    );
  const h = harness("VA-R09", { verify: {}, source: r09Source() });
  await h.session();
  await h.prepared("p1");
  await h.readback("p1");
  await h.located(); // A tool without an operation is not an acceptance.
  assert.equal(h.ua.hangups, 0);
  await accept(h);
  assert.equal(h.ua.hangups, 1);
  h.step(30);
  h.uaFrame("ended", { status: 200 });
  const { execution, verification } = await h.done;
  assert.deepEqual(execution.gaps, [
    { reason: "unsupported_event_ref", step: 3, event_ref: "evt_r09_converge" },
  ]);
  assert.deepEqual(
    execution.commands.map(({ type }) => type),
    ["hangup"],
  );
  const { FORBIDDEN_COMMAND_PAYLOAD } = VERIFICATION_REASONS;
  assert.ok(!verification.reasons.includes(FORBIDDEN_COMMAND_PAYLOAD));
  const [hangup] = execution.commands;
  for (const extra of [{ media: {} }, { text: "bye" }, { type: "say" }])
    assert.deepEqual(
      detectForbiddenInjections({
        commands: [{ ...hangup, ...extra }],
      }).violations.map(({ code }) => code),
      [FORBIDDEN_COMMAND_PAYLOAD],
    );

  // Asking for a hangup is not a hangup.
  const silent = harness("VA-R09", { source: r09Source() });
  await silent.session();
  await silent.prepared("p1");
  await silent.readback("p1");
  await accept(silent);
  silent.step(5000);
  const result = await silent.done;
  assert.equal(result.reason, "event_timeout");
  assert.equal(result.gaps[0].target.type, "sip_bye");
});

const PROGRESS = 9; // The UA's number for the progress speech.
/** VA-R05 until the confirmed operation is pending and progress is reported. */
async function accepted(options) {
  const h = harness("VA-R05", options);
  assert.equal(h.ua.snapshots, true);
  await h.session();
  await h.readback("p1");
  await h.decide(
    "p1",
    "confirm",
    { operation_ref: "operation-p1", receipt_status: "unknown" },
    { result: { outcome: "pending" } },
  );
  h.step();
  h.uaFrame("speech_started", { id: PROGRESS });
  await settle();
  return h;
}
/** Another 500 ms of the same speech, and what it sounds like by now. */
async function heardSoFar(h, prompts) {
  h.step(500);
  const audio = { sha256: `heard-until-${h.clock.now()}`, prompts };
  h.uaFrame("speech_heard", { id: PROGRESS, audio });
  await settle();
  return audio.sha256;
}

test("VA-R05 interrupts the progress speech it recognised and waits for the durable receipt", async () => {
  const h = await accepted();
  const tooShort = await heardSoFar(h); // Not enough of the sentence yet.
  assert.deepEqual(h.ua.played, []);
  const decisive = await heardSoFar(h, "utt_r05_01");
  assert.equal(h.ua.played.length, 1);
  await heardSoFar(h, "utt_r05_01");
  assert.equal(h.ua.played.length, 1);
  const { turnChoices } = h.line.diagnostics();
  assert.deepEqual(
    turnChoices
      .filter(({ reason }) => reason !== "formal_readback")
      .map((item) => [item.phase, item.audioSha256, item.turnId]),
    [
      ["playing", tooShort, null],
      ["playing", decisive, "utt_r05_01"],
    ],
  );
  await h.tool(
    "get_operation_status",
    {},
    { operation_ref: "operation-p1", status: "pending" },
  );
  assert.equal(h.seen("receipt_committed").length, 0);
  await h.tool(
    "get_operation_status",
    {},
    { operation_ref: "operation-p1", status: "succeeded" },
  );
  const result = await h.done;
  assert.equal(result.reason, "steps_complete");
  assert.deepEqual(result.rejections, []);
  const [receipt] = h.seen("receipt_committed");
  assert.equal(receipt.eventRef, "evt_r05_final");
  assert.equal(receipt.operationIdHash, "operation#operation-p1");
});

test("VA-R05 stays silent unless the assistant was recognised while speaking", async () => {
  const ended = (h, prompts) => {
    h.step(200);
    h.uaFrame("speech_ended", {
      id: PROGRESS,
      audio: { sha256: "all", prompts },
    });
    return settle();
  };
  const verdict = Promise.withResolvers();
  const cases = {
    unrecognised: async (h) => {
      await heardSoFar(h);
      await heardSoFar(h);
      await ended(h);
    },
    "recognised only afterwards": async (h) => {
      await heardSoFar(h);
      await ended(h, "utt_r05_01");
    },
    "judged too late": async (h) => {
      await heardSoFar(h, "utt_r05_01");
      await heardSoFar(h, "utt_r05_01"); // One judgement at a time.
      await ended(h);
      verdict.resolve({ turnId: "utt_r05_01" });
      await settle();
    },
    // A UA that sends no snapshot leaves nothing to judge while it plays.
    "never heard in part": async (h) => {
      h.step(1500);
      await ended(h, "utt_r05_01");
    },
  };
  for (const [name, play] of Object.entries(cases)) {
    const judged = [];
    const h = await accepted({
      source: {
        selectTurn({ phase, audio }) {
          judged.push(phase);
          if (name === "judged too late" && phase === "playing")
            return verdict.promise;
          return { turnId: audio.prompts };
        },
      },
    });
    await play(h);
    h.step(5000);
    const result = await h.done;
    assert.equal(result.reason, "event_timeout", name);
    assert.deepEqual(h.ua.played, [], name);
    if (name === "judged too late") {
      assert.deepEqual(judged, ["playing", "completed"]);
      // The late verdict is not taken for what the whole speech said.
      const { turnChoices } = h.line.diagnostics();
      assert.ok(turnChoices.every(({ turnId }) => turnId === null));
    }
    if (name === "never heard in part") assert.deepEqual(judged, ["completed"]);
  }

  const elsewhere = await accepted();
  await heardSoFar(elsewhere, "utt_b01_01");
  assert.equal((await elsewhere.done).reason, "unavailable_branch");
  assert.deepEqual(elsewhere.ua.played, []);

  // Other cases neither ask for snapshots nor act on one.
  const b01 = harness("VA-B01");
  assert.equal(b01.ua.snapshots, false);
  await b01.session();
  b01.uaFrame("speech_started", { id: 1 });
  await heardSoFar(b01, "utt_b01_01");
  assert.deepEqual(b01.line.diagnostics().turnChoices, []);
  b01.controller.abort();
  await b01.done;
});

test("a tool is matched to the provider call that asked for it, or is listed", async () => {
  const run = async (provider, name, wireId, call, wire) => {
    const h = harness("VA-B01");
    await h.session({ provider: false });
    h.provider("provider_connected", { provider });
    await settle();
    await h.tool(name, {}, {}, { wireId, call, wire: { provider, ...wire } });
    // A second socket that opens later is not the one that asked.
    h.provider("provider_connected", { provider, connection_sha256: "later" });
    await h.tool(name, {}, {}, { wireId, call, wire: { provider, ...wire } });
    const tools = h.seen("tool_call_completed");
    const { unmatchedTools } = h.line.diagnostics();
    h.controller.abort();
    await h.done;
    assert.equal(tools.length, 2);
    assert.equal(tools[0].origin, tools[1].origin);
    assert.equal(
      tools[1].providerSessionIdHash,
      tools[0].providerSessionIdHash,
    );
    assert.deepEqual(
      unmatchedTools,
      tools[0].origin
        ? []
        : Array(2).fill({
            name,
            toolCallIdHash: `tool_call#${call.providerCallId}`,
          }),
    );
    return [tools[0].origin, tools[0].providerSessionIdHash];
  };
  const matched = ["provider_wire", "provider-connection"];
  const unmatched = [undefined, undefined];
  const gemini = "gemini_vertex";
  const search = "search_service_knowledge";
  const sent = (providerCallId, providerConnectionGeneration = 1) => ({
    providerCallId,
    providerConnectionGeneration,
  });
  for (const [expected, ...args] of [
    [matched, "openai", search, "call_1", sent("call_1")],
    [matched, gemini, search, "function-1", sent("1:function-1")],
    [matched, gemini, search, "a:b", sent("12:a:b", 12)],
    // The prefix names another connection, or is not there at all.
    [unmatched, gemini, search, "function-1", sent("1:function-1", 2)],
    [unmatched, gemini, search, "function-1", sent("function-1")],
    // An OpenAI ID is never shortened, whatever it looks like.
    [unmatched, "openai", search, "function-1", sent("1:function-1")],
    // The provider asked for something else under this ID.
    [
      unmatched,
      gemini,
      search,
      "function-1",
      sent("1:function-1"),
      { tool_name: "get_booking" },
    ],
    // Gemini's separate confirmation judgement reaches the API under the
    // Worker's request ID, and the Worker also asks for a status by itself.
    [
      unmatched,
      gemini,
      "respond_to_confirmation",
      "function-2",
      sent("confirmation_request-1"),
    ],
    [
      unmatched,
      gemini,
      "get_operation_status",
      "function-3",
      sent("status_0123456789"),
    ],
  ])
    assert.deepEqual(await run(...args), expected, args[3].providerCallId);
});

test("nobody answers: the ring limit ends the wait", async () => {
  const h = await reserved({
    timeoutMs: 60_000,
    verify: { handoff: { expectedOutcome: "no_answer" } },
  });
  h.step(19_999);
  await h.handoff(
    "pbx-dial-failure",
    { reason: "no_answer" },
    { status: "unanswered" },
  );
  h.step(1);
  const { execution, verification } = await h.done;
  assert.equal(execution.reason, "no_answer");
  assert.deepEqual(handoffOf(verification), {
    passed: true,
    state: "expired",
    reasons: [],
    human: false,
  });
  assert.equal(verification.handoff.attempt.answeredAtMs, null);
  assert.deepEqual(handoffAs(h, "connected", { executionResult: execution }), {
    passed: false,
    state: "expired",
    reasons: [
      "missing_bridge_media_ack",
      "handoff_state_mismatch",
      "missing_agent_answer",
    ],
    human: false,
  });
  assert.equal(h.line.diagnostics().dialFailures[0].reason, "no_answer");
});

test("a withdrawn handoff cannot be connected afterwards", async () => {
  const h = await reserved({
    verify: { handoff: { expectedOutcome: "withdrawn" } },
  });
  await h.seatAnswers();
  await h.tool(
    "cancel_handoff",
    {},
    { handoff_ref: "handoff-1", status: "cancelled" },
  );
  const { execution, verification } = await h.done;
  assert.equal(execution.reason, "handoff_withdrawn");
  const withdrawn = {
    passed: true,
    state: "cancelled",
    reasons: [],
    human: false,
  };
  assert.deepEqual(handoffOf(verification), withdrawn);
  await h.takeover();
  await h.ack();
  assert.equal(h.seen("handoff_media_ack").length, 1);
  // The full recording includes the late takeover and ACK.
  const events = h.line.recording();
  assert.deepEqual(handoffAs(h, "withdrawn", { events }), withdrawn);
  assert.deepEqual(handoffAs(h, "connected", { events }), {
    passed: false,
    state: "cancelled",
    reasons: ["handoff_state_mismatch", "missing_bridge_media_ack"],
    human: false,
  });
});

test("an ACK after the lease ran out does not connect the seat", async () => {
  const h = await reserved({
    timeoutMs: 60_000,
    verify: { handoff: { expectedOutcome: "lease_expired" } },
  });
  await h.seatAnswers();
  await h.takeover();
  h.step(20_000);
  await h.ack();
  const { execution, verification } = await h.done;
  assert.equal(execution.reason, "event_timeout");
  assert.deepEqual(handoffOf(verification), {
    passed: true,
    state: "expired",
    reasons: [],
    human: false,
  });
  assert.equal(verification.handoff.attempt.mediaAckAtMs, null);
  assert.deepEqual(handoffAs(h, "connected", { executionResult: execution }), {
    passed: false,
    state: "expired",
    reasons: ["missing_bridge_media_ack", "handoff_state_mismatch"],
    human: false,
  });
});

test("only the ACK of this call, attempt, lease chain and owner connects the seat", async () => {
  const h = await reserved();
  await h.ack(); // The seat has not answered yet.
  h.ari("ChannelStateChange", { channel: { id: "seat-channel", state: "Up" } });
  await h.seatAnswers("another-seat");
  assert.equal(h.seen("handoff_connected").length, 0);
  h.ari("ChannelStateChange", {
    channel: { id: "seat-channel", state: "Ringing" },
  });
  h.ari("ChannelStateChange", { channel: { id: "seat-channel", state: "Up" } });
  h.step();
  await h.ack({ session: { leaseEpoch: 1 } }); // Still the reserved lease.
  await h.takeover();
  const item = {
    handoffId: "handoff-1",
    handoffStatus: "connected",
    bridgeAttempts: 1,
    assignedAgentId: AGENT,
  };
  await h.ack({}, { session: "other-session" });
  await h.ack({}, { id: "handoff-2" });
  await h.ack({ session: { leaseEpoch: 1 } });
  await h.ack({ handoff: { ...item, bridgeAttempts: 2 } });
  await h.ack({ handoff: { ...item, assignedAgentId: "agent-2" } });
  await h.ack({ handoff: { ...item, handoffStatus: "connecting" } });
  h.step();
  await h.ack();
  const result = await h.done;
  assert.deepEqual(
    result.rejections.map(({ code }) => code),
    [
      "handoff_not_connected",
      "handoff_binding_mismatch",
      "unknown_handoff_attempt",
      "handoff_binding_mismatch",
      ...Array(2).fill("handoff_binding_mismatch"),
    ],
  );
  assert.equal(lastWait(result).status, "observed");
  assert.equal(lastWait(result).endedAtMs, h.clock.now());
  assert.equal(result.gaps[0].event_ref, "evt_h08_two_way");
});

test("a reservation of another handoff is not this request", async () => {
  const h = harness("VA-H08");
  await h.session();
  await h.heard("utt_h08_01");
  await h.reserve();
  await h.tool("request_handoff", {}, { handoff_ref: "handoff-1" });
  await h.reserve({ handoffId: "handoff-0" });
  assert.equal(h.seen("handoff_requested").length, 0);
  await h.reserve();
  await h.reserve(); // The Worker polls the same reservation again.
  assert.equal(h.seen("handoff_requested").length, 1);
  h.controller.abort();
  await h.done;
});

test("a handoff without a pinned queue and ring limit stays unobserved", async () => {
  for (const [handoff, missing] of [
    [undefined, ["handoff_queue", "handoff_deadline"]],
    [{ queueId: "queue-1" }, ["handoff_deadline"]],
  ]) {
    const h = await reserved({ source: { handoff } });
    assert.equal(h.seen("handoff_requested").length, 0);
    assert.deepEqual(h.line.diagnostics().missing, missing);
    h.step(5000);
    assert.equal((await h.done).reason, "event_timeout");
  }
});

test("a claimed success without its durable record leaves no receipt", async () => {
  for (const readReceipt of [
    undefined,
    async () => null,
    async () => ({ operationRef: "operation-other", receiptId: "r" }),
  ]) {
    const h = harness("VA-B01", { source: { readReceipt } });
    await h.session();
    await h.heard("utt_b01_01");
    await h.readback("p1");
    await h.done;
    await h.decide("p1", "confirm", committed("p1"));
    assert.equal(h.seen("receipt_committed").length, 0);
    assert.deepEqual(h.line.diagnostics().missing, ["durable_receipt"]);
  }
});

test("only a judged assistant turn releases a clip", async () => {
  const undecided = harness("VA-B01", { source: { selectTurn: undefined } });
  await undecided.session();
  await undecided.heard("utt_b01_01");
  undecided.step(5000);
  assert.equal((await undecided.done).reason, "event_timeout");
  assert.deepEqual(undecided.line.diagnostics().missing, ["turn_selection"]);

  const unknown = harness("VA-B01", { source: { selectTurn: () => null } });
  await unknown.session();
  await unknown.heard();
  unknown.step(5000);
  assert.equal((await unknown.done).reason, "event_timeout");

  const elsewhere = harness("VA-B01");
  await elsewhere.session();
  await elsewhere.heard("utt_b01_02");
  assert.equal((await elsewhere.done).reason, "unavailable_branch");
  assert.equal(
    elsewhere.line.diagnostics().turnChoices.at(-1).audioSha256,
    "heard-1",
  );

  const broken = harness("VA-B01", {
    source: {
      selectTurn: () => {
        throw new Error("model unavailable");
      },
    },
  });
  await broken.session();
  await broken.heard("utt_b01_01");
  assert.equal((await broken.done).reason, "source_error");
  assert.equal(broken.line.diagnostics().failure, "turn_selection_failed");
  for (const h of [undecided, unknown, elsewhere, broken])
    assert.deepEqual(h.ua.played, []);
});

test("commands carry clips only, and a failed observation never alters the exchange", async () => {
  const h = harness("VA-B01", {
    source: {
      readReceipt: async () => {
        throw new Error("database unavailable");
      },
    },
  });
  await h.session();
  await h.heard("utt_b01_01");
  assert.deepEqual(Object.keys(h.ua.played[0]).sort(), [
    "atMs",
    "barge_in_offset_ms",
    "original_sha256",
    "overlays",
    "partition",
    "source_type",
    "step",
    "transcoded_sha256",
    "turn_id",
    "utterance_id",
  ]);
  await h.readback("p1");
  await h.done;
  await h.decide("p1", "confirm", committed("p1")); // Asserts the reply itself.
  assert.equal(h.line.diagnostics().failure, "voice_api_observation_failed");

  const lost = harness("VA-B01");
  await lost.session();
  const broken = lost.line.observeFetch(async () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(
    broken(`${LINE}/sessions/${SESSION}/tool-executions`, {
      method: "POST",
      body: JSON.stringify({
        toolCall: { name: "resolve_location", args: {} },
        trustedContext: { providerCallId: "wire-lost" },
      }),
    }),
    /fetch failed/u,
  );
  assert.equal(lost.seen("tool_call_completed")[0].outcome, "failed");
  lost.controller.abort();
  await lost.done;
});

test("the merged API observer carries the exchanges and keeps its own record", async () => {
  const h = harness("VA-B01");
  await h.session();
  const observed = [];
  const core = createApiObserverCore({
    upstreamBaseUrl: "https://api.test",
    expectedCandidateSha: "a".repeat(40),
    requireExactShaMatch: false,
    onObservation: (observation) => observed.push(observation),
    fetchImpl: h.line.observeFetch(async () =>
      formalReply(
        { tool: "resolve_location", outcome: "needs_input", data: {} },
        200,
      ),
    ),
  });
  const reply = await core.handleRequest({
    method: "POST",
    url: `/api/callcenter/voice/sessions/${SESSION}/tool-executions`,
    headers: { "content-type": "application/json" },
    body: Buffer.from(
      JSON.stringify({
        toolCall: { name: "resolve_location", args: { text: "x" } },
        trustedContext: { providerCallId: "wire-1" },
      }),
    ),
  });
  assert.equal(reply.statusCode, 200);
  assert.equal(JSON.parse(reply.body).data.outcome, "needs_input");
  assert.equal(observed.length, 1);
  const [tool] = h.seen("tool_call_completed");
  assert.deepEqual(
    [tool.name, tool.outcome, tool.apiOutcome, tool.status],
    ["resolve_location", "succeeded", "needs_input", 200],
  );
  h.controller.abort();
  await h.done;
});

test("a replaced or malformed ARI stream stops the case", async () => {
  for (const [send, failure] of [
    [(h) => h.ari("ApplicationReplaced"), "ari_stream_replaced"],
    [(h) => h.line.observeAri("{"), "ari_malformed_event"],
  ]) {
    const h = harness("VA-B01");
    await h.session();
    send(h);
    assert.equal((await h.done).reason, "source_error");
    assert.equal(h.line.diagnostics().failure, failure);
  }
});

test("VA-R09 only hangs up for an armed, matching, pending command", async () => {
  const controls = [
    { decision: "correct" },
    { decision: "reject" },
    { name: "list_bookings" },
    { data: { operation_ref: "another" } },
    { proposal: "p2" },
    { wire: { tool_name: "get_operation_status" } },
    { wire: { connection_sha256: "earlier" } },
    { call: { voiceSessionId: "foreign" } },
    { data: { receipt_status: "succeeded" } },
    { data: { receipt_status: "failed" } },
    { data: { idempotent_replay: true } },
    { data: { booking_ref: "order-1" } },
    { terminal: true },
    { terminal: true, replay: true },
    { noArm: true },
    { noSpeech: true },
    { noPrepare: true },
    { noReader: true },
    { row: { sessionId: "foreign" } },
    { row: { proposalRef: "p2" } },
    { row: { operationRef: "operation-p2" } },
    { row: { confirmationId: "another" } },
    { row: { playbackId: "another" } },
    { row: { playbackGeneration: 2 } },
    { row: { receiptId: null } },
    { row: { receiptStatus: "succeeded" } },
    { row: { orderId: "created" } },
  ];
  for (const x of controls) {
    const h = harness("VA-R09", { source: x.noReader ? {} : r09Source(x.row) });
    await h.session();
    if (!x.noPrepare) await h.prepared("p1");
    await h.presented("p1");
    if (!x.noSpeech) await h.heard(undefined, 800);
    if (!x.noArm) await h.armed("p1");
    await h.tool(
      x.name ?? "respond_to_confirmation",
      { proposal_ref: x.proposal ?? "p1", decision: x.decision ?? "confirm" },
      x.terminal
        ? { ...committed("p1"), idempotent_replay: !!x.replay }
        : {
            operation_ref: "operation-p1",
            receipt_status: "unknown",
            ...x.data,
          },
      {
        wire: x.wire,
        call: x.call,
        result: { outcome: x.terminal ? "ok" : "pending" },
      },
    );
    assert.equal(h.ua.hangups, 0, JSON.stringify(x));
    assert.ok(
      h
        .seen("tool_call_completed")
        .every((e) => e.eventRef !== "evt_r09_accepted"),
    );
    h.step(5000);
    assert.equal((await h.done).reason, "event_timeout");
    assert.equal(h.clock.pending(), 0);
  }
});

test("VA-R09 never hangs up on a readback that came too late", async () => {
  const pending = (h) =>
    h.decide(
      "p1",
      "confirm",
      { operation_ref: "operation-p1", receipt_status: "unknown" },
      { result: { outcome: "pending" } },
    );
  // What happens while the separate database read is still running.
  for (const [meanwhile, reason] of [
    [(h) => h.step(5000), "event_timeout"],
    [(h) => h.controller.abort(), "cancelled"],
    [(h) => h.uaFrame("ended", { status: 200 }), "call_ended"],
    [
      (h) => {
        h.uaFrame("speech_started", { id: 99 });
        h.step(5000);
      },
      "event_timeout",
    ],
  ]) {
    const { readPendingBooking } = r09Source();
    const read = Promise.withResolvers();
    const h = harness("VA-R09", {
      source: {
        readPendingBooking: async (request) => {
          await read.promise;
          return readPendingBooking(request);
        },
      },
    });
    await h.session();
    await h.prepared("p1");
    await h.readback("p1");
    const answered = pending(h);
    await settle();
    meanwhile(h);
    read.resolve();
    await answered;
    assert.equal(h.ua.hangups, 0);
    assert.equal((await h.done).reason, reason);
    assert.equal(h.clock.pending(), 0);
  }

  // A later readback, an expired one and a read that fails.
  for (const [before, source] of [
    [(h) => h.readback("p2", 2), r09Source()],
    [(h) => h.step(4990), r09Source()],
    [
      () => {},
      {
        readPendingBooking: async () => {
          throw new Error("statement timeout");
        },
      },
    ],
  ]) {
    const h = harness("VA-R09", { source, timeoutMs: 20_000 });
    await h.session();
    await h.prepared("p1");
    await h.presented("p1", 1, 5000);
    await h.heard(undefined, 800);
    await h.armed("p1");
    await before(h);
    await pending(h);
    h.step(20_000);
    await h.done;
    assert.equal(h.ua.hangups, 0);
  }
});
