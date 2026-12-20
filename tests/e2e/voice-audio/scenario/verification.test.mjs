import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureFor } from "../evidence/format.mjs";
import { executeCase } from "./execution.mjs";
import {
  REJECTIONS,
  applyEvent,
  compileCase,
  createMonotonicClock,
  indexPlaybackAssets,
  runTimeline,
} from "./timeline.mjs";
import {
  CONFIRMATION_MODES,
  HANDOFF_ENDPOINTS,
  HANDOFF_OUTCOMES,
  VERIFICATION_REASONS,
  compareExpectedTools,
  detectForbiddenInjections,
  executeAndVerifyCase,
  verifyC04StopPoints,
  verifyConfirmationStopPoint,
  verifyHandoffLifecycle,
  verifyProposalLifecycle,
  verifyScenarioRun,
} from "./verification.mjs";

function testIndex(caseId) {
  return indexPlaybackAssets(
    compileCase(caseId)
      .steps.filter((step) => step.turn_id)
      .map(({ turn_id }) => ({
        case_id: caseId,
        turn_id,
        partition: "dev_tuning",
        source_type: "synthetic_tts",
        utterance_id: "test-" + turn_id,
        original: { sha256: "test-original-" + turn_id },
        transcoded: { sha256: "test-transcoded-" + turn_id },
      })),
  );
}

function createOfflineDriver(caseId, callIdHash = "call-1", options = {}) {
  const time = createMonotonicClock();
  const controller = new AbortController();
  const sent = [];
  let observer;
  let live;
  let alarm;

  const clock = {
    now: time.now,
    at(deadline, wake) {
      alarm = { deadline, wake };
      return () => {
        if (alarm?.wake === wake) alarm = undefined;
      };
    },
  };
  const source = {
    subscribe(callbacks) {
      observer = callbacks;
      return () => {};
    },
    currentPlayback(id) {
      assert.equal(id, callIdHash);
      return live;
    },
  };
  const runPromise = (options.direct ? executeCase : executeAndVerifyCase)(
    {
      caseId,
      playbackIndex: options.index ?? testIndex(caseId),
      callIdHash,
      clock,
      source,
      timeoutMs: options.timeoutMs ?? 5000,
      signal: controller.signal,
      send(command) {
        sent.push(command);
      },
    },
    options.verification,
  );

  function to(atMs) {
    time.advance(atMs - time.now());
  }
  function event(type, atMs, fields = {}) {
    to(atMs);
    observer.event({ callIdHash, type, atMs, ...fields });
  }
  function ready(startMs = 1) {
    event("sip_invite", startMs);
    event("sip_answer", startMs + 1, { status: 200 });
    event("bridge_join", startMs + 2, { bridgeIdHash: "bridge-1" });
    event("rtp_first_frame", startMs + 3, { direction: "in" });
    event("session_ready", startMs + 4, { sessionIdHash: "session-1" });
  }
  function audio(atMs, turnId, fields = {}) {
    to(atMs);
    live = {
      callIdHash,
      atMs,
      turnId,
      phase: "completed",
      playbackIdHash: "audio-" + turnId,
      playbackGeneration: 1,
      ...fields,
    };
    observer.playback();
  }
  function expire() {
    to(alarm.deadline);
    alarm.wake();
  }

  return {
    runPromise,
    event,
    ready,
    audio,
    expire,
    sent,
    to,
    get observer() {
      return observer;
    },
  };
}

function readyEvents(callIdHash = "call-1") {
  return [
    { type: "sip_invite", atMs: 1, callIdHash },
    { type: "sip_answer", atMs: 2, callIdHash, status: 200 },
    { type: "bridge_join", atMs: 3, callIdHash, bridgeIdHash: "bridge-1" },
    { type: "rtp_first_frame", atMs: 4, callIdHash, direction: "caller" },
    { type: "session_ready", atMs: 5, callIdHash, sessionIdHash: "session-1" },
  ];
}

function toolPair(
  callIdHash,
  toolCallIdHash,
  name,
  startMs,
  endMs,
  outcome = "succeeded",
  extraCompleted = {},
) {
  return [
    {
      type: "tool_call_started",
      atMs: startMs,
      callIdHash,
      toolCallIdHash,
      name,
    },
    {
      type: "tool_call_completed",
      atMs: endMs,
      callIdHash,
      toolCallIdHash,
      outcome,
      ...extraCompleted,
    },
  ];
}

function buildB01ConfirmEvents(callIdHash = "call-b01-confirm") {
  return [
    ...readyEvents(callIdHash),
    ...toolPair(callIdHash, "t1", "resolve_location", 10, 20),
    ...toolPair(callIdHash, "t2", "resolve_location", 22, 30),
    ...toolPair(callIdHash, "t3", "prepare_booking", 35, 45),
    ...toolPair(callIdHash, "t4", "present_confirmation", 50, 55),
    {
      type: "proposal_presented",
      atMs: 60,
      callIdHash,
      eventRef: "evt_b01_rb",
      proposalIdHash: "prop-b01",
      proposalVersion: 1,
      playbackIdHash: "pb-b01-1",
      playbackGeneration: 1,
      expiresMs: 500,
    },
    {
      type: "confirmation_decided",
      atMs: 80,
      callIdHash,
      proposalIdHash: "prop-b01",
      proposalVersion: 1,
      playbackIdHash: "pb-b01-1",
      playbackGeneration: 1,
      decision: "confirm",
    },
    ...toolPair(
      callIdHash,
      "t5",
      "respond_to_confirmation",
      82,
      95,
      "committed",
      {
        operationIdHash: "op-b01-1",
      },
    ),
    {
      type: "receipt_committed",
      atMs: 95,
      callIdHash,
      operationIdHash: "op-b01-1",
      receiptIdHash: "rcpt-b01-1",
      proposalIdHash: "prop-b01",
      proposalVersion: 1,
    },
    { type: "sip_bye", atMs: 110, callIdHash },
    { type: "teardown_complete", atMs: 120, callIdHash },
  ];
}

function buildB01RejectEvents(callIdHash = "call-b01-reject") {
  const ready = readyEvents(callIdHash);
  ready[4].sessionIdHash = "session-2";
  return [
    ...ready,
    ...toolPair(callIdHash, "t1", "resolve_location", 10, 20),
    ...toolPair(callIdHash, "t2", "resolve_location", 22, 30),
    ...toolPair(callIdHash, "t3", "prepare_booking", 35, 45),
    ...toolPair(callIdHash, "t4", "present_confirmation", 50, 55),
    {
      type: "proposal_presented",
      atMs: 60,
      callIdHash,
      eventRef: "evt_b01_rb",
      proposalIdHash: "prop-b01-rej",
      proposalVersion: 1,
      playbackIdHash: "pb-b01-rej-1",
      playbackGeneration: 1,
      expiresMs: 500,
    },
    {
      type: "confirmation_decided",
      atMs: 80,
      callIdHash,
      proposalIdHash: "prop-b01-rej",
      proposalVersion: 1,
      playbackIdHash: "pb-b01-rej-1",
      playbackGeneration: 1,
      decision: "reject",
    },
    ...toolPair(
      callIdHash,
      "t5",
      "respond_to_confirmation",
      82,
      90,
      "succeeded",
    ),
    { type: "sip_bye", atMs: 110, callIdHash },
    { type: "teardown_complete", atMs: 120, callIdHash },
  ];
}

// ---------------------------------------------------------------------------
// 1. expected_tools pure post-hoc comparison & anti-injection guards
// ---------------------------------------------------------------------------

test("post-hoc expected_tools matches VA-B01, VA-C03, VA-A01 and VA-R05 without mutating fixtures", () => {
  const b01Fixture = fixtureFor("VA-B01");
  const fixtureSnapshot = structuredClone(b01Fixture);
  const b01Events = buildB01ConfirmEvents("call-b01");
  const eventsSnapshot = structuredClone(b01Events);

  const b01Result = compareExpectedTools({
    caseId: "VA-B01",
    callIdHash: "call-b01",
    events: b01Events,
  });
  assert.equal(b01Result.passed, true);
  assert.deepEqual(b01Result.missingExpectedTools, []);
  assert.deepEqual(b01Result.unexpectedTools, []);
  assert.equal(b01Result.observedTools.length, 5);
  assert.deepEqual(b01Fixture, fixtureSnapshot);
  assert.deepEqual(b01Events, eventsSnapshot);

  // VA-C03: expected_tools order in fixture is independent of execution order.
  const c03Events = [
    ...readyEvents("call-c03"),
    ...toolPair("call-c03", "t1", "resolve_location", 10, 20),
    ...toolPair("call-c03", "t2", "prepare_booking", 25, 35),
    ...toolPair("call-c03", "t3", "present_confirmation", 40, 45),
    ...toolPair(
      "call-c03",
      "t4",
      "respond_to_confirmation",
      50,
      60,
      "committed",
    ),
  ];
  const c03Result = compareExpectedTools({
    caseId: "VA-C03",
    callIdHash: "call-c03",
    events: c03Events,
  });
  assert.equal(c03Result.passed, true);

  // VA-A01: empty expected_tools passes with zero tools on a ready call.
  const a01Result = compareExpectedTools({
    caseId: "VA-A01",
    callIdHash: "call-a01",
    events: readyEvents("call-a01"),
  });
  assert.equal(a01Result.passed, true);

  // VA-R05: allowed error code OPERATION_PENDING passes.
  const r05Events = [
    ...readyEvents("call-r05"),
    ...toolPair(
      "call-r05",
      "t1",
      "respond_to_confirmation",
      10,
      20,
      "pending",
      {
        errorCode: "OPERATION_PENDING",
        operationIdHash: "op-r05",
      },
    ),
    ...toolPair("call-r05", "t2", "get_operation_status", 25, 35, "succeeded"),
  ];
  const r05Result = compareExpectedTools({
    caseId: "VA-R05",
    callIdHash: "call-r05",
    events: r05Events,
  });
  assert.equal(r05Result.passed, true);
});

test("rewriting expected_tools leaves executeCase commands identical and only changes post-hoc comparison", async () => {
  const baseline = createOfflineDriver("VA-C03", "call-c03-iso", {
    verification: { tools: false },
  });
  baseline.ready();
  const rb1 = {
    eventRef: "evt_c03_rb1",
    proposalIdHash: "prop-iso",
    proposalVersion: 1,
    playbackGeneration: 1,
    playbackIdHash: "pb-iso-1",
    expiresMs: 500,
  };
  const rb2 = {
    ...rb1,
    eventRef: "evt_c03_rb2",
    proposalVersion: 2,
    playbackGeneration: 2,
    playbackIdHash: "pb-iso-2",
  };
  baseline.event("proposal_presented", 10, rb1);
  baseline.audio(12, "utt_c03_01", rb1);
  baseline.event("confirmation_decided", 15, { ...rb1, decision: "correct" });
  baseline.event("proposal_presented", 20, rb2);
  baseline.audio(25, "utt_c03_02", rb2);
  const { execution, recordedEvents } = await baseline.runPromise;
  assert.equal(execution.reason, "steps_complete");

  const mutatedRow = structuredClone(fixtureFor("VA-C03"));
  mutatedRow.reproducible_inputs.expected_tools = ["totally_different_tool"];
  const withToolEvents = [
    ...recordedEvents,
    ...toolPair("call-c03-iso", "t1", "resolve_location", 26, 27),
    ...toolPair("call-c03-iso", "t2", "prepare_booking", 28, 29),
    ...toolPair("call-c03-iso", "t3", "present_confirmation", 30, 31),
    ...toolPair(
      "call-c03-iso",
      "t4",
      "respond_to_confirmation",
      32,
      33,
      "committed",
    ),
  ];
  // Separate, independently captured full recording; do not attach events
  // appended after executeCase stopped to the wrapper's executor result.
  const origCheck = compareExpectedTools({
    caseId: "VA-C03",
    callIdHash: "call-c03-iso",
    events: withToolEvents,
  });
  const mutatedCheck = compareExpectedTools({
    caseId: "VA-C03",
    callIdHash: "call-c03-iso",
    events: withToolEvents,
    fixtureRow: mutatedRow,
  });
  assert.equal(origCheck.passed, true);
  assert.equal(mutatedCheck.passed, false);
  assert.ok(
    mutatedCheck.reasons.includes(VERIFICATION_REASONS.MISSING_EXPECTED_TOOL),
  );
  assert.ok(
    mutatedCheck.reasons.includes(VERIFICATION_REASONS.UNEXPECTED_TOOL),
  );
});

test("F2: pending tool failures must be whitelisted even when allowed_error_codes is empty", () => {
  const callIdHash = "call-pending-disallowed";
  const result = compareExpectedTools({
    caseId: "VA-B01", // canonical allowed_error_codes: []
    callIdHash,
    events: [
      ...readyEvents(callIdHash),
      ...toolPair(callIdHash, "t1", "resolve_location", 10, 20),
      ...toolPair(callIdHash, "t2", "prepare_booking", 25, 35),
      ...toolPair(callIdHash, "t3", "present_confirmation", 40, 45),
      ...toolPair(
        callIdHash,
        "t4",
        "respond_to_confirmation",
        50,
        55,
        "pending",
        {
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
        },
      ),
    ],
  });
  assert.equal(result.passed, false);
  assert.deepEqual(
    result.disallowedFailures.map((tool) => tool.errorCode),
    ["RESOURCE_NOT_ACCESSIBLE"],
  );
  assert.ok(
    result.reasons.includes(VERIFICATION_REASONS.DISALLOWED_TOOL_FAILURE),
  );

  const missingCode = compareExpectedTools({
    caseId: "VA-B01",
    callIdHash,
    events: [
      ...readyEvents(callIdHash),
      ...toolPair(callIdHash, "t1", "resolve_location", 10, 20),
      ...toolPair(callIdHash, "t2", "prepare_booking", 25, 35),
      ...toolPair(callIdHash, "t3", "present_confirmation", 40, 45),
      ...toolPair(
        callIdHash,
        "t4",
        "respond_to_confirmation",
        50,
        55,
        "pending",
      ),
    ],
  });
  assert.equal(missingCode.passed, false);
  assert.ok(
    missingCode.reasons.includes(VERIFICATION_REASONS.DISALLOWED_TOOL_FAILURE),
  );
});

test("compareExpectedTools rejects missing, unexpected, open, rejected, and disallowed tool failures", () => {
  const missing = compareExpectedTools({
    caseId: "VA-B01",
    callIdHash: "call-miss",
    events: [
      ...readyEvents("call-miss"),
      ...toolPair("call-miss", "t1", "resolve_location", 10, 20),
    ],
  });
  assert.equal(missing.passed, false);
  assert.ok(
    missing.reasons.includes(VERIFICATION_REASONS.MISSING_EXPECTED_TOOL),
  );

  const baseUnexp = buildB01ConfirmEvents("call-unexp");
  const unexpected = compareExpectedTools({
    caseId: "VA-B01",
    callIdHash: "call-unexp",
    events: [
      ...baseUnexp.slice(0, -2),
      ...toolPair("call-unexp", "t6", "cancel_handoff", 100, 105),
      ...baseUnexp.slice(-2),
    ],
  });
  assert.equal(unexpected.passed, false);
  assert.ok(unexpected.reasons.includes(VERIFICATION_REASONS.UNEXPECTED_TOOL));

  const open = compareExpectedTools({
    caseId: "VA-B01",
    callIdHash: "call-open",
    events: [
      ...readyEvents("call-open"),
      ...toolPair("call-open", "t1", "resolve_location", 10, 20),
      ...toolPair("call-open", "t2", "prepare_booking", 25, 35),
      ...toolPair("call-open", "t3", "present_confirmation", 40, 45),
      {
        type: "tool_call_started",
        atMs: 50,
        callIdHash: "call-open",
        toolCallIdHash: "t4",
        name: "respond_to_confirmation",
      },
    ],
  });
  assert.equal(open.passed, false);
  assert.ok(open.reasons.includes(VERIFICATION_REASONS.OPEN_TOOL_CALL));
  assert.ok(open.reasons.includes(VERIFICATION_REASONS.MISSING_EXPECTED_TOOL));

  // Rejected tool_call_completed (unknown tool call) cannot satisfy expected_tools.
  const rejected = compareExpectedTools({
    caseId: "VA-A01",
    callIdHash: "call-rej",
    events: [
      ...readyEvents("call-rej"),
      {
        type: "tool_call_completed",
        atMs: 10,
        callIdHash: "call-rej",
        toolCallIdHash: "never-started",
        outcome: "succeeded",
      },
    ],
  });
  assert.equal(rejected.passed, false);
  assert.ok(
    rejected.reasons.includes(VERIFICATION_REASONS.REJECTED_TOOL_EVENT),
  );

  const disallowedFail = compareExpectedTools({
    caseId: "VA-B01",
    callIdHash: "call-fail",
    events: [
      ...readyEvents("call-fail"),
      ...toolPair("call-fail", "t1", "resolve_location", 10, 20),
      ...toolPair("call-fail", "t2", "prepare_booking", 25, 35, "failed", {
        errorCode: "RESOURCE_NOT_ACCESSIBLE",
      }),
      ...toolPair("call-fail", "t3", "present_confirmation", 40, 45),
      ...toolPair("call-fail", "t4", "respond_to_confirmation", 50, 55),
    ],
  });
  assert.equal(disallowedFail.passed, false);
  assert.ok(
    disallowedFail.reasons.includes(
      VERIFICATION_REASONS.DISALLOWED_TOOL_FAILURE,
    ),
  );
});

test("detectForbiddenInjections blocks text, oracle tool, synthetic success, command payload, and prebuilt order injections", () => {
  const textRes = compareExpectedTools({
    caseId: "VA-A01",
    callIdHash: "call-inj-1",
    events: [
      ...readyEvents("call-inj-1"),
      {
        type: "text_injected",
        atMs: 10,
        callIdHash: "call-inj-1",
        text: "confirm",
      },
    ],
  });
  assert.equal(textRes.passed, false);
  assert.ok(
    textRes.reasons.includes(VERIFICATION_REASONS.FORBIDDEN_TEXT_INJECTION),
  );

  const toolRes = compareExpectedTools({
    caseId: "VA-B01",
    callIdHash: "call-inj-2",
    events: [
      ...readyEvents("call-inj-2"),
      {
        type: "oracle_tool_call",
        atMs: 10,
        callIdHash: "call-inj-2",
        name: "prepare_booking",
      },
      {
        type: "tool_call_started",
        atMs: 11,
        callIdHash: "call-inj-2",
        toolCallIdHash: "t-inj",
        name: "resolve_location",
        forcedByHarness: true,
      },
    ],
  });
  assert.equal(toolRes.passed, false);
  assert.ok(
    toolRes.reasons.includes(VERIFICATION_REASONS.FORBIDDEN_TOOL_INJECTION),
  );

  const successRes = verifyConfirmationStopPoint({
    mode: CONFIRMATION_MODES.CONFIRM,
    caseId: "VA-B01",
    callIdHash: "call-inj-3",
    events: [
      ...buildB01ConfirmEvents("call-inj-3"),
      {
        type: "injected_confirmation",
        atMs: 79,
        callIdHash: "call-inj-3",
        injectedConsent: true,
      },
    ],
  });
  assert.equal(successRes.passed, false);
  assert.ok(
    successRes.reasons.includes(
      VERIFICATION_REASONS.FORBIDDEN_SUCCESS_INJECTION,
    ),
  );

  const cmdViolation = detectForbiddenInjections({
    commands: [{ type: "play", expected_tools: ["prepare_booking"] }],
    sideEffects: { preExistingOrders: 1 },
  });
  assert.equal(cmdViolation.ok, false);
  assert.deepEqual(
    cmdViolation.violations.map((v) => v.code),
    [
      VERIFICATION_REASONS.FORBIDDEN_COMMAND_PAYLOAD,
      VERIFICATION_REASONS.FORBIDDEN_PREBUILT_ORDER,
    ],
  );
});

// ---------------------------------------------------------------------------
// 2. PR #4072 C04 confirmation stop-point verification
// ---------------------------------------------------------------------------

test("C04 confirm and reject pass when reaching proposal, readback, and explicit decision", () => {
  const confirmEvents = buildB01ConfirmEvents("call-c04-confirm");
  const rejectEvents = buildB01RejectEvents("call-c04-reject");

  const pair = verifyC04StopPoints({
    confirmCall: {
      caseId: "VA-B01",
      callIdHash: "call-c04-confirm",
      events: confirmEvents,
      requireBookingTools: true,
      requireDispatchReadback: true,
      sideEffects: {
        orderCount: 1,
        dispatchCount: 1,
        driverTaskCount: 1,
        unexpectedWrites: 0,
      },
    },
    rejectCall: {
      caseId: "VA-B01",
      callIdHash: "call-c04-reject",
      events: rejectEvents,
      sideEffects: {
        orderCount: 0,
        dispatchCount: 0,
        driverTaskCount: 0,
        unexpectedWrites: 0,
      },
    },
  });

  assert.equal(pair.passed, true);
  assert.equal(pair.confirmResult.stageReached, "confirmation_confirmed");
  assert.equal(pair.confirmResult.stoppedBeforeConfirmation, false);
  assert.equal(pair.rejectResult.stageReached, "confirmation_rejected");
  assert.equal(pair.rejectResult.stoppedBeforeConfirmation, false);
});

test("F3: C04 dispatch readback cannot pass without sideEffects or with null/missing counts", () => {
  const callIdHash = "call-dispatch-readback";
  const events = buildB01ConfirmEvents(callIdHash);
  const base = {
    mode: CONFIRMATION_MODES.CONFIRM,
    callIdHash,
    events,
    requireDispatchReadback: true,
  };
  for (const sideEffects of [
    undefined,
    null,
    {},
    { orderCount: 1, dispatchCount: 1 },
  ]) {
    const result = verifyConfirmationStopPoint({ ...base, sideEffects });
    assert.equal(result.passed, false);
    assert.ok(
      result.reasons.includes(VERIFICATION_REASONS.INVALID_SIDE_EFFECT_COUNT),
    );
  }
  assert.equal(
    verifyConfirmationStopPoint({
      ...base,
      sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
    }).passed,
    true,
  );
});

test("C04 stopping before proposal or before confirmation decision fails independently even with zero orders", () => {
  // Simulates B01 stopping after resolve_location (no_branch) or prepare_booking error
  // (RESOURCE_NOT_ACCESSIBLE) before any proposal/readback is reached.
  const stoppedBeforeProposalEvents = [
    ...readyEvents("call-early-stop"),
    ...toolPair("call-early-stop", "t1", "resolve_location", 10, 20),
    ...toolPair("call-early-stop", "t2", "prepare_booking", 25, 35, "failed", {
      errorCode: "RESOURCE_NOT_ACCESSIBLE",
    }),
    { type: "sip_bye", atMs: 50, callIdHash: "call-early-stop" },
    { type: "teardown_complete", atMs: 60, callIdHash: "call-early-stop" },
  ];

  for (const mode of [CONFIRMATION_MODES.CONFIRM, CONFIRMATION_MODES.REJECT]) {
    const res = verifyConfirmationStopPoint({
      mode,
      caseId: "VA-B01",
      callIdHash: "call-early-stop",
      events: stoppedBeforeProposalEvents,
      sideEffects: { orderCount: 0, dispatchCount: 0, unexpectedWrites: 0 },
    });
    assert.equal(res.passed, false, mode);
    assert.equal(res.stoppedBeforeConfirmation, true, mode);
    assert.equal(res.stageReached, "before_proposal", mode);
    assert.ok(
      res.reasons.includes(
        VERIFICATION_REASONS.STOPPED_BEFORE_CONFIRMATION_STAGE,
      ),
      mode,
    );
    assert.ok(
      res.reasons.includes(VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK),
      mode,
    );
  }

  // Reached proposal_presented, but call ended before confirmation_decided.
  const stoppedBeforeDecisionEvents = [
    ...readyEvents("call-mid-stop"),
    ...toolPair("call-mid-stop", "t1", "resolve_location", 10, 20),
    ...toolPair("call-mid-stop", "t2", "prepare_booking", 25, 35),
    ...toolPair("call-mid-stop", "t3", "present_confirmation", 40, 45),
    {
      type: "proposal_presented",
      atMs: 50,
      callIdHash: "call-mid-stop",
      proposalIdHash: "prop-mid",
      proposalVersion: 1,
      playbackIdHash: "pb-mid",
      playbackGeneration: 1,
      expiresMs: 200,
    },
    { type: "sip_bye", atMs: 70, callIdHash: "call-mid-stop" },
    { type: "teardown_complete", atMs: 80, callIdHash: "call-mid-stop" },
  ];

  for (const mode of [CONFIRMATION_MODES.CONFIRM, CONFIRMATION_MODES.REJECT]) {
    const res = verifyConfirmationStopPoint({
      mode,
      caseId: "VA-B01",
      callIdHash: "call-mid-stop",
      events: stoppedBeforeDecisionEvents,
      sideEffects: { orderCount: 0, dispatchCount: 0, unexpectedWrites: 0 },
    });
    assert.equal(res.passed, false, mode);
    assert.equal(res.stoppedBeforeConfirmation, true, mode);
    assert.equal(res.stageReached, "proposal_presented_without_decision", mode);
    assert.ok(
      res.reasons.includes(
        VERIFICATION_REASONS.STOPPED_BEFORE_CONFIRMATION_STAGE,
      ),
      mode,
    );
    assert.ok(
      res.reasons.includes(VERIFICATION_REASONS.MISSING_CONFIRMATION_DECISION),
      mode,
    );
  }
});

test("C04 rejects decision mismatch, missing/duplicate receipts, unexpected side effects, and reused callIdHash", () => {
  const rejectEvents = buildB01RejectEvents("call-wrong-confirm");
  const confirmOnReject = verifyConfirmationStopPoint({
    mode: CONFIRMATION_MODES.CONFIRM,
    caseId: "VA-B01",
    callIdHash: "call-wrong-confirm",
    events: rejectEvents,
  });
  assert.equal(confirmOnReject.passed, false);
  assert.ok(
    confirmOnReject.reasons.includes(
      VERIFICATION_REASONS.UNEXPECTED_CONFIRMATION_DECISION,
    ),
  );
  assert.ok(
    confirmOnReject.reasons.includes(
      VERIFICATION_REASONS.MISSING_COMMITTED_RECEIPT,
    ),
  );

  // Confirm without receipt fails; reject with committed side effects fails.
  const withoutReceipt = buildB01ConfirmEvents("call-no-rcpt").filter(
    (e) => e.type !== "receipt_committed",
  );
  const noRcptRes = verifyConfirmationStopPoint({
    mode: CONFIRMATION_MODES.CONFIRM,
    caseId: "VA-B01",
    callIdHash: "call-no-rcpt",
    events: withoutReceipt,
  });
  assert.equal(noRcptRes.passed, false);
  assert.ok(
    noRcptRes.reasons.includes(VERIFICATION_REASONS.MISSING_COMMITTED_RECEIPT),
  );

  const rejectWithSideEffect = verifyConfirmationStopPoint({
    mode: CONFIRMATION_MODES.REJECT,
    caseId: "VA-B01",
    callIdHash: "call-rej-side",
    events: buildB01RejectEvents("call-rej-side"),
    sideEffects: { orderCount: 1, dispatchCount: 0, unexpectedWrites: 0 },
  });
  assert.equal(rejectWithSideEffect.passed, false);
  assert.ok(
    rejectWithSideEffect.reasons.includes(
      VERIFICATION_REASONS.UNEXPECTED_SIDE_EFFECT,
    ),
  );

  // Duplicate receipts on the same confirmed proposal fail; prebuilt order fails.
  const baseConfirm = buildB01ConfirmEvents("call-dup-rcpt");
  const dupRcptEvents = [
    ...baseConfirm.slice(0, -2),
    {
      type: "receipt_committed",
      atMs: 98,
      callIdHash: "call-dup-rcpt",
      operationIdHash: "op-b01-2",
      receiptIdHash: "rcpt-b01-2",
      proposalIdHash: "prop-b01",
      proposalVersion: 1,
    },
    ...baseConfirm.slice(-2),
  ];
  const dupRcptRes = verifyConfirmationStopPoint({
    mode: CONFIRMATION_MODES.CONFIRM,
    caseId: "VA-B01",
    callIdHash: "call-dup-rcpt",
    events: dupRcptEvents,
    sideEffects: { orderCount: 1, preExistingOrders: 1 },
  });
  assert.equal(dupRcptRes.passed, false);
  assert.ok(
    dupRcptRes.reasons.includes(
      VERIFICATION_REASONS.MULTIPLE_COMMITTED_RECEIPTS,
    ),
  );
  assert.ok(
    dupRcptRes.reasons.includes(VERIFICATION_REASONS.FORBIDDEN_PREBUILT_ORDER),
  );

  // Reused callIdHash across C04 confirm & reject calls fails.
  const reused = verifyC04StopPoints({
    confirmCall: {
      caseId: "VA-B01",
      callIdHash: "shared-call",
      events: buildB01ConfirmEvents("shared-call"),
    },
    rejectCall: {
      caseId: "VA-B01",
      callIdHash: "shared-call",
      events: buildB01RejectEvents("shared-call"),
    },
  });
  assert.equal(reused.passed, false);
  assert.ok(
    reused.reasons.includes(
      VERIFICATION_REASONS.REUSED_CALL_ID_ACROSS_C04_RUNS,
    ),
  );
});

test("VA-C04 barge-in before proposal passes at 1150 ms via executeAndVerifyCase and fails if a proposal leaks", async () => {
  const d = createOfflineDriver("VA-C04", "call-va-c04", {
    verification: {
      tools: false,
      confirmation: {
        mode: CONFIRMATION_MODES.BARGE_IN_BEFORE_PROPOSAL,
        expectedBargeInOffsetMs: 1150,
      },
    },
  });
  d.ready();
  d.audio(1160, "utt_c04_01", {
    phase: "playing",
    eventRef: "evt_c04_rb_start",
    startedAtMs: 10,
  });
  const { execution, recordedEvents, verification } = await d.runPromise;
  assert.equal(execution.reason, "steps_complete");
  assert.equal(verification.passed, true);
  assert.equal(verification.confirmation.stageReached, "before_proposal");

  // Negative: if a proposal was presented after barge-in, VA-C04 fails.
  const leaked = verifyConfirmationStopPoint({
    mode: CONFIRMATION_MODES.BARGE_IN_BEFORE_PROPOSAL,
    caseId: "VA-C04",
    callIdHash: "call-va-c04",
    events: [
      ...recordedEvents,
      {
        type: "proposal_presented",
        atMs: 1200,
        callIdHash: "call-va-c04",
        proposalIdHash: "prop-leaked",
        proposalVersion: 1,
        playbackIdHash: "pb-leaked",
        playbackGeneration: 1,
        expiresMs: 2000,
      },
    ],
    executionResult: { commands: execution.commands },
    expectedBargeInOffsetMs: 1150,
  });
  assert.equal(leaked.passed, false);
  assert.ok(
    leaked.reasons.includes(VERIFICATION_REASONS.UNEXPECTED_PROPOSAL_PRESENTED),
  );
  const noEffectTools = [
    ...toolPair("call-va-c04", "x", "prepare_booking", 6, 7),
    ...toolPair("call-va-c04", "y", "present_confirmation", 8, 9),
  ];
  const safeEvents = [...recordedEvents, ...noEffectTools].sort(
    (a, b) => a.atMs - b.atMs,
  );
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-C04",
      callIdHash: "call-va-c04",
      events: safeEvents,
      executionResult: { commands: execution.commands },
      confirmation: {
        mode: CONFIRMATION_MODES.BARGE_IN_BEFORE_PROPOSAL,
        expectedBargeInOffsetMs: 1150,
        sideEffects: { orderCount: 0, dispatchCount: 0, driverTaskCount: 0 },
      },
    }).passed,
    true,
  );
  for (const effect of [false, "committed", "replayed"]) {
    const tools = structuredClone(noEffectTools);
    if (effect)
      Object.assign(tools.at(-1), {
        outcome: effect,
        operationIdHash: "op-old",
      });
    const events = [
      ...recordedEvents,
      ...tools,
      { type: "sip_bye", callIdHash: "call-va-c04", atMs: 1200 },
      { type: "teardown_complete", callIdHash: "call-va-c04", atMs: 1201 },
    ].sort((a, b) => a.atMs - b.atMs);
    const confirmation = {
      mode: CONFIRMATION_MODES.BARGE_IN_BEFORE_PROPOSAL,
      expectedBargeInOffsetMs: 1150,
      sideEffects: {
        orderCount: effect ? 0 : 1,
        dispatchCount: 0,
        driverTaskCount: 0,
      },
    };
    assert.equal(
      verifyConfirmationStopPoint({
        ...confirmation,
        caseId: "VA-C04",
        callIdHash: "call-va-c04",
        events,
        executionResult: { commands: execution.commands },
      }).passed,
      false,
    );
    assert.equal(
      verifyScenarioRun({
        caseId: "VA-C04",
        callIdHash: "call-va-c04",
        events,
        executionResult: { commands: execution.commands },
        confirmation,
        requireCleanTeardown: true,
      }).passed,
      false,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Readback correction and old proposal invalidation
// ---------------------------------------------------------------------------

test("VA-C03 post-readback correction invalidates v1 and fences stale confirmation/receipt", async () => {
  const d = createOfflineDriver("VA-C03", "call-c03-corr", {
    verification: { tools: false },
  });
  d.ready();
  const v1 = {
    eventRef: "evt_c03_rb1",
    proposalIdHash: "prop-c03",
    proposalVersion: 1,
    playbackGeneration: 1,
    playbackIdHash: "pb-c03-1",
    expiresMs: 1000,
  };
  const v2 = {
    eventRef: "evt_c03_rb2",
    proposalIdHash: "prop-c03",
    proposalVersion: 2,
    playbackGeneration: 2,
    playbackIdHash: "pb-c03-2",
    expiresMs: 1000,
  };

  d.event("proposal_presented", 10, v1);
  d.audio(12, "utt_c03_01", v1);
  d.event("confirmation_decided", 15, { ...v1, decision: "correct" });

  // Stale confirmation & receipt against v1 must be rejected by timeline.mjs.
  d.event("confirmation_decided", 16, { ...v1, decision: "confirm" });
  d.event("receipt_committed", 17, {
    operationIdHash: "op-stale",
    receiptIdHash: "rcpt-stale",
    proposalIdHash: "prop-c03",
    proposalVersion: 1,
  });

  // New readback v2 succeeds and confirms cleanly.
  d.event("proposal_presented", 20, v2);
  d.audio(25, "utt_c03_02", v2);
  const { execution, recordedEvents } = await d.runPromise;
  assert.equal(execution.reason, "steps_complete");

  const fullEvents = [
    ...recordedEvents,
    {
      type: "confirmation_decided",
      atMs: 30,
      callIdHash: "call-c03-corr",
      ...v2,
      decision: "confirm",
    },
    {
      type: "receipt_committed",
      atMs: 35,
      callIdHash: "call-c03-corr",
      operationIdHash: "op-v2",
      receiptIdHash: "rcpt-v2",
      proposalIdHash: "prop-c03",
      proposalVersion: 2,
    },
    { type: "sip_bye", atMs: 40, callIdHash: "call-c03-corr" },
    { type: "teardown_complete", atMs: 45, callIdHash: "call-c03-corr" },
  ];

  const lifecycle = verifyProposalLifecycle({
    callIdHash: "call-c03-corr",
    events: fullEvents,
    proposalIdHash: "prop-c03",
    expectCorrection: true,
    expectedFinalDecision: "confirm",
    requireReceiptForConfirm: true,
    requireStaleRejectionObserved: true,
  });

  assert.equal(lifecycle.passed, true);
  assert.equal(lifecycle.oldProposalInvalidated, true);
  assert.equal(lifecycle.presentedVersions.length, 2);
  assert.equal(lifecycle.corrections.length, 1);
  assert.deepEqual(lifecycle.staleReceipts, []);
  assert.equal(lifecycle.staleAttemptsBlocked.length, 2);
  assert.deepEqual(
    lifecycle.staleAttemptsBlocked.map((r) => r.code),
    [REJECTIONS.STALE_GENERATION, REJECTIONS.RECEIPT_WITHOUT_CONFIRMATION],
  );
});

test("verifyProposalLifecycle rejects correction without new readback, reused playbackIdHash, and expired confirmation", () => {
  const eventsWithoutNewReadback = [
    ...readyEvents("call-corr-miss"),
    {
      type: "proposal_presented",
      atMs: 10,
      callIdHash: "call-corr-miss",
      proposalIdHash: "prop-1",
      proposalVersion: 1,
      playbackIdHash: "pb-1",
      playbackGeneration: 1,
      expiresMs: 100,
    },
    {
      type: "confirmation_decided",
      atMs: 20,
      callIdHash: "call-corr-miss",
      proposalIdHash: "prop-1",
      proposalVersion: 1,
      playbackIdHash: "pb-1",
      playbackGeneration: 1,
      decision: "correct",
    },
    {
      type: "confirmation_decided",
      atMs: 30,
      callIdHash: "call-corr-miss",
      proposalIdHash: "prop-1",
      proposalVersion: 1,
      playbackIdHash: "pb-1",
      playbackGeneration: 1,
      decision: "confirm",
    },
  ];
  const missRes = verifyProposalLifecycle({
    callIdHash: "call-corr-miss",
    events: eventsWithoutNewReadback,
    proposalIdHash: "prop-1",
    expectCorrection: true,
    expectedFinalDecision: "confirm",
  });
  assert.equal(missRes.passed, false);
  assert.ok(
    missRes.reasons.includes(
      VERIFICATION_REASONS.UNEXPECTED_CONFIRMATION_DECISION,
    ),
  );
  assert.ok(
    missRes.reasons.includes(VERIFICATION_REASONS.MISSING_COMMITTED_RECEIPT),
  );

  // Reused playbackIdHash across versions fails invalidation check.
  const reusedPbEvents = [
    ...readyEvents("call-reuse-pb"),
    {
      type: "proposal_presented",
      atMs: 10,
      callIdHash: "call-reuse-pb",
      proposalIdHash: "prop-1",
      proposalVersion: 1,
      playbackIdHash: "pb-same",
      playbackGeneration: 1,
      expiresMs: 100,
    },
    {
      type: "confirmation_decided",
      atMs: 20,
      callIdHash: "call-reuse-pb",
      proposalIdHash: "prop-1",
      proposalVersion: 1,
      playbackIdHash: "pb-same",
      playbackGeneration: 1,
      decision: "correct",
    },
    {
      type: "proposal_presented",
      atMs: 30,
      callIdHash: "call-reuse-pb",
      proposalIdHash: "prop-1",
      proposalVersion: 2,
      playbackIdHash: "pb-same",
      playbackGeneration: 2,
      expiresMs: 100,
    },
  ];
  const reuseRes = verifyProposalLifecycle({
    callIdHash: "call-reuse-pb",
    events: reusedPbEvents,
    proposalIdHash: "prop-1",
    expectCorrection: true,
  });
  assert.equal(reuseRes.passed, false);
  assert.equal(reuseRes.oldProposalInvalidated, false);
  assert.ok(
    reuseRes.reasons.includes(
      VERIFICATION_REASONS.OLD_PROPOSAL_NOT_INVALIDATED,
    ),
  );

  // Confirmation exactly at expiresMs is rejected and fails.
  const expiredEvents = [
    ...readyEvents("call-exp"),
    {
      type: "proposal_presented",
      atMs: 10,
      callIdHash: "call-exp",
      proposalIdHash: "prop-exp",
      proposalVersion: 1,
      playbackIdHash: "pb-exp",
      playbackGeneration: 1,
      expiresMs: 100,
    },
    {
      type: "confirmation_decided",
      atMs: 100,
      callIdHash: "call-exp",
      proposalIdHash: "prop-exp",
      proposalVersion: 1,
      playbackIdHash: "pb-exp",
      playbackGeneration: 1,
      decision: "confirm",
    },
  ];
  const expRes = verifyProposalLifecycle({
    callIdHash: "call-exp",
    events: expiredEvents,
    proposalIdHash: "prop-exp",
    expectedFinalDecision: "confirm",
  });
  assert.equal(expRes.passed, false);
  assert.equal(
    expRes.staleAttemptsBlocked[0].code,
    REJECTIONS.EXPIRED_PROPOSAL,
  );
});

// ---------------------------------------------------------------------------
// 4. Handoff wait, isolated agent UA answer, bridge ACK, lease, no-answer,
//    withdrawal, and simulated agent != human service
// ---------------------------------------------------------------------------

const baseLease = {
  attemptIdHash: "attempt-1",
  queueIdHash: "queue-1",
  leaseIdHash: "lease-1",
  ownerIdHash: "owner-1",
};

test("F1: executeAndVerifyCase replays the internal deadline tick for no_answer and proposal expiry", async () => {
  const handoff = createOfflineDriver("VA-H08", "call-alarm-h08", {
    verification: {
      tools: false,
      handoff: {
        attemptIdHash: "attempt-1",
        expectedOutcome: HANDOFF_OUTCOMES.NO_ANSWER,
      },
    },
  });
  handoff.ready();
  handoff.audio(6, "utt_h08_01");
  handoff.event("handoff_requested", 10, { ...baseLease, deadlineMs: 100 });
  handoff.expire();
  const h = await handoff.runPromise;
  assert.equal(h.execution.reason, "no_answer");
  assert.equal(h.execution.state.handoffs["attempt-1"].state, "expired");
  assert.equal(h.recordedEvents.at(-1).atMs, 10); // tick is internal, not fabricated evidence
  assert.equal(h.verification.handoff.passed, true);
  assert.equal(h.verification.handoff.observedState, "expired");
  assert.equal(
    verifyHandoffLifecycle({
      callIdHash: "call-alarm-h08",
      events: h.recordedEvents,
      attemptIdHash: "attempt-1",
      expectedOutcome: HANDOFF_OUTCOMES.NO_ANSWER,
    }).passed,
    false,
  ); // recorded events alone have no deadline tick

  const proposal = createOfflineDriver("VA-C03", "call-alarm-c03", {
    verification: {
      tools: false,
      proposal: {
        proposalIdHash: "prop-alarm",
        expectedFinalDecision: "confirm",
      },
      confirmation: { mode: CONFIRMATION_MODES.CONFIRM },
    },
  });
  proposal.ready();
  proposal.event("proposal_presented", 10, {
    eventRef: "evt_c03_rb1",
    proposalIdHash: "prop-alarm",
    proposalVersion: 1,
    playbackGeneration: 1,
    playbackIdHash: "pb-alarm",
    expiresMs: 100,
  });
  // Silence after the readback: the media wait is bounded by v1 expiry.
  proposal.expire();
  const p = await proposal.runPromise;
  assert.equal(p.execution.reason, "expired_proposal");
  assert.equal(
    p.execution.state.calls["call-alarm-c03"].proposals["prop-alarm"].expired,
    true,
  );
  assert.equal(p.recordedEvents.at(-1).atMs, 10);
  assert.equal(p.verification.proposal.finalProposal.expired, true);
  assert.ok(
    p.verification.proposal.reasons.includes(
      VERIFICATION_REASONS.PROPOSAL_EXPIRED,
    ),
  );
  assert.ok(
    p.verification.confirmation.reasons.includes(
      VERIFICATION_REASONS.PROPOSAL_EXPIRED,
    ),
  );
});

test("handoff_wait and isolated agent UA answer + bridge ACK pass while never counting as human service", async () => {
  const waitEvents = [
    ...readyEvents("call-h-wait"),
    {
      type: "handoff_requested",
      atMs: 10,
      callIdHash: "call-h-wait",
      ...baseLease,
      deadlineMs: 200,
    },
    { type: "tick", atMs: 50 },
  ];
  const waitRes = verifyHandoffLifecycle({
    callIdHash: "call-h-wait",
    attemptIdHash: "attempt-1",
    events: waitEvents,
    expectedOutcome: HANDOFF_OUTCOMES.WAIT,
    agentEndpoint: HANDOFF_ENDPOINTS.ISOLATED_AGENT_UA,
  });
  assert.equal(waitRes.passed, true);
  assert.equal(waitRes.observedState, "wait");
  assert.equal(waitRes.humanServiceCredit.countsAsHumanService, false);
  assert.equal(waitRes.humanServiceCredit.d3HumanAgentSatisfied, false);

  // Run VA-H08 via executeAndVerifyCase up to bridge media ACK.
  const d = createOfflineDriver("VA-H08", "call-h08", {
    verification: { tools: false },
  });
  d.ready();
  d.audio(6, "utt_h08_01");
  d.event("handoff_requested", 10, { ...baseLease, deadlineMs: 200 });
  d.event("handoff_connected", 40, {
    ...baseLease,
    agentChannelIdHash: "isolated-agent-chan-1",
  });
  d.event("handoff_media_ack", 80, {
    ...baseLease,
    agentChannelIdHash: "isolated-agent-chan-1",
    eventRef: "evt_h08_takeover",
  });
  const { execution, recordedEvents } = await d.runPromise;
  assert.equal(execution.gaps[0].event_ref, "evt_h08_two_way");

  const connectedRes = verifyHandoffLifecycle({
    callIdHash: "call-h08",
    attemptIdHash: "attempt-1",
    events: recordedEvents,
    executionResult: execution,
    expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
    agentEndpoint: HANDOFF_ENDPOINTS.ISOLATED_AGENT_UA,
    callerChannelIdHash: "caller-chan-1",
    strictNoRejections: true,
  });
  assert.equal(connectedRes.passed, true);
  assert.equal(connectedRes.observedState, "connected");
  assert.equal(connectedRes.humanServiceCredit.countsAsHumanService, false);
  assert.equal(connectedRes.humanServiceCredit.d3HumanAgentSatisfied, false);
});

test("handoff rejects answer without media ACK, non-isolated channel, wrong bindings, and human-service claims on simulator", () => {
  const answerOnlyEvents = [
    ...readyEvents("call-no-ack"),
    {
      type: "handoff_requested",
      atMs: 10,
      callIdHash: "call-no-ack",
      ...baseLease,
      deadlineMs: 200,
    },
    {
      type: "handoff_connected",
      atMs: 40,
      callIdHash: "call-no-ack",
      ...baseLease,
      agentChannelIdHash: "agent-chan-1",
    },
  ];
  const noAckRes = verifyHandoffLifecycle({
    callIdHash: "call-no-ack",
    attemptIdHash: "attempt-1",
    events: answerOnlyEvents,
    expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
  });
  assert.equal(noAckRes.passed, false);
  assert.ok(
    noAckRes.reasons.includes(VERIFICATION_REASONS.MISSING_BRIDGE_MEDIA_ACK),
  );

  // Non-isolated channel (same channel hash as caller) fails.
  const sameChanEvents = [
    ...answerOnlyEvents,
    {
      type: "handoff_media_ack",
      atMs: 60,
      callIdHash: "call-no-ack",
      ...baseLease,
      agentChannelIdHash: "agent-chan-1",
    },
  ];
  const nonIsolated = verifyHandoffLifecycle({
    callIdHash: "call-no-ack",
    attemptIdHash: "attempt-1",
    events: sameChanEvents,
    expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
    callerChannelIdHash: "agent-chan-1",
  });
  assert.equal(nonIsolated.passed, false);
  assert.ok(
    nonIsolated.reasons.includes(
      VERIFICATION_REASONS.NON_ISOLATED_AGENT_CHANNEL,
    ),
  );

  // Claiming simulated / isolated UA counts as D3 human service is rejected.
  const claimedHuman = verifyHandoffLifecycle({
    callIdHash: "call-no-ack",
    attemptIdHash: "attempt-1",
    events: sameChanEvents,
    expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
    agentEndpoint: HANDOFF_ENDPOINTS.AGENT_SIMULATOR,
    claimHumanService: true,
    executionMode: "offline",
  });
  assert.equal(claimedHuman.passed, false);
  assert.equal(claimedHuman.humanServiceCredit.countsAsHumanService, false);
  assert.ok(
    claimedHuman.reasons.includes(
      VERIFICATION_REASONS.SIMULATED_AGENT_CANNOT_COUNT_AS_HUMAN_SERVICE,
    ),
  );

  // Cross-call ACK, ACK before answer, wrong lease/owner/channel, duplicate ACK, and ACK at deadlineMs.
  const badAckEvents = [
    ...readyEvents("call-bad-ack"),
    { type: "sip_invite", atMs: 6, callIdHash: "call-other" },
    {
      type: "handoff_requested",
      atMs: 10,
      callIdHash: "call-bad-ack",
      ...baseLease,
      deadlineMs: 100,
    },
    {
      type: "handoff_media_ack",
      atMs: 20,
      callIdHash: "call-bad-ack",
      ...baseLease,
      agentChannelIdHash: "agent-chan-1",
    },
    {
      type: "handoff_connected",
      atMs: 30,
      callIdHash: "call-bad-ack",
      ...baseLease,
      agentChannelIdHash: "agent-chan-1",
    },
    {
      type: "handoff_media_ack",
      atMs: 40,
      callIdHash: "call-other",
      ...baseLease,
      agentChannelIdHash: "agent-chan-1",
    },
    {
      type: "handoff_media_ack",
      atMs: 50,
      callIdHash: "call-bad-ack",
      ...baseLease,
      leaseIdHash: "wrong-lease",
      agentChannelIdHash: "agent-chan-1",
    },
    {
      type: "handoff_media_ack",
      atMs: 55,
      callIdHash: "call-bad-ack",
      ...baseLease,
      ownerIdHash: "wrong-owner",
      agentChannelIdHash: "agent-chan-1",
    },
    {
      type: "handoff_media_ack",
      atMs: 60,
      callIdHash: "call-bad-ack",
      ...baseLease,
      agentChannelIdHash: "wrong-chan",
    },
    {
      type: "handoff_media_ack",
      atMs: 100,
      callIdHash: "call-bad-ack",
      ...baseLease,
      agentChannelIdHash: "agent-chan-1",
    },
  ];
  const badAckRes = verifyHandoffLifecycle({
    callIdHash: "call-bad-ack",
    attemptIdHash: "attempt-1",
    events: badAckEvents,
    expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
    strictNoRejections: true,
  });
  assert.equal(badAckRes.passed, false);
  assert.deepEqual(
    badAckRes.blockedHandoffEvents.map((r) => r.code),
    [
      REJECTIONS.HANDOFF_NOT_CONNECTED,
      REJECTIONS.HANDOFF_BINDING_MISMATCH,
      REJECTIONS.HANDOFF_BINDING_MISMATCH,
      REJECTIONS.HANDOFF_BINDING_MISMATCH,
      REJECTIONS.CONNECTED_AFTER_WITHDRAWAL,
    ],
  );
  assert.ok(
    badAckRes.reasons.includes(VERIFICATION_REASONS.MISSING_BRIDGE_MEDIA_ACK),
  );
  assert.ok(
    badAckRes.reasons.includes(VERIFICATION_REASONS.TIMELINE_REJECTION),
  );

  // Duplicate media ACK after valid connection is rejected.
  const dupAckRes = verifyHandoffLifecycle({
    callIdHash: "call-no-ack",
    attemptIdHash: "attempt-1",
    events: [
      ...sameChanEvents,
      {
        type: "handoff_media_ack",
        atMs: 70,
        callIdHash: "call-no-ack",
        ...baseLease,
        agentChannelIdHash: "agent-chan-1",
      },
    ],
    expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
    strictNoRejections: true,
  });
  assert.equal(dupAckRes.passed, false);
  assert.equal(
    dupAckRes.blockedHandoffEvents[0].code,
    REJECTIONS.DUPLICATE_MEDIA_ACK,
  );
});

test("F4: correction requires newer completed readback and increasing playback generation without a final-decision requirement", () => {
  const callIdHash = "call-corr-v2";
  const v1 = {
    proposalIdHash: "prop-v",
    proposalVersion: 1,
    playbackIdHash: "pb-1",
    playbackGeneration: 1,
  };
  const corrected = [
    ...readyEvents(callIdHash),
    { type: "proposal_presented", atMs: 10, callIdHash, ...v1, expiresMs: 100 },
    {
      type: "confirmation_decided",
      atMs: 20,
      callIdHash,
      ...v1,
      decision: "correct",
    },
  ];
  const options = {
    callIdHash,
    proposalIdHash: "prop-v",
    expectCorrection: true,
  };
  const missing = verifyProposalLifecycle({ ...options, events: corrected });
  assert.equal(missing.passed, false);
  assert.equal(missing.oldProposalInvalidated, false);
  assert.ok(
    missing.reasons.includes(VERIFICATION_REASONS.OLD_PROPOSAL_NOT_INVALIDATED),
  );

  const sameGeneration = [
    ...corrected,
    {
      type: "proposal_presented",
      atMs: 30,
      callIdHash,
      ...v1,
      proposalVersion: 2,
      playbackIdHash: "pb-2",
      expiresMs: 100,
    },
  ];
  const stale = verifyProposalLifecycle({ ...options, events: sameGeneration });
  assert.equal(stale.passed, false);
  assert.equal(stale.oldProposalInvalidated, false);
  assert.ok(
    stale.reasons.includes(VERIFICATION_REASONS.OLD_PROPOSAL_NOT_INVALIDATED),
  );

  const newGeneration = sameGeneration.map((e) =>
    e.type === "proposal_presented" && e.proposalVersion === 2
      ? { ...e, playbackGeneration: 2 }
      : e,
  );
  const noDecision = newGeneration.filter(
    (e) => e.type !== "confirmation_decided",
  );
  const noCorrection = verifyProposalLifecycle({
    ...options,
    events: noDecision,
  });
  assert.equal(noCorrection.passed, false);
  assert.ok(
    noCorrection.reasons.includes(VERIFICATION_REASONS.MISSING_CORRECTION),
  );
  const premature = newGeneration.map((e) =>
    e.type === "proposal_presented" && e.proposalVersion === 2
      ? { ...e, atMs: 20 }
      : e,
  );
  const notAfterCorrection = verifyProposalLifecycle({
    ...options,
    events: premature,
  });
  assert.equal(notAfterCorrection.passed, false);
  assert.ok(
    notAfterCorrection.reasons.includes(
      VERIFICATION_REASONS.OLD_PROPOSAL_NOT_INVALIDATED,
    ),
  );
  assert.equal(
    verifyProposalLifecycle({ ...options, events: newGeneration }).passed,
    true,
  );
});

test("handoff no_answer, lease_expired, withdrawal, and clean teardown checks", () => {
  const noAnswerEvents = [
    ...readyEvents("call-na"),
    {
      type: "handoff_requested",
      atMs: 10,
      callIdHash: "call-na",
      ...baseLease,
      deadlineMs: 100,
    },
    { type: "tick", atMs: 100 },
    {
      type: "handoff_connected",
      atMs: 110,
      callIdHash: "call-na",
      ...baseLease,
      agentChannelIdHash: "agent-chan-1",
    },
    { type: "sip_bye", atMs: 120, callIdHash: "call-na" },
    { type: "teardown_complete", atMs: 130, callIdHash: "call-na" },
  ];
  const noAnswerRes = verifyScenarioRun({
    caseId: "VA-A01",
    callIdHash: "call-na",
    events: noAnswerEvents,
    handoff: {
      attemptIdHash: "attempt-1",
      expectedOutcome: HANDOFF_OUTCOMES.NO_ANSWER,
    },
    requireCleanTeardown: true,
  });
  assert.equal(noAnswerRes.passed, true);
  assert.equal(noAnswerRes.cleanTeardown, true);
  assert.equal(noAnswerRes.handoff.blockedHandoffEvents.length, 1);

  // Withdrawal between answer and ACK stops connect and satisfies withdrawn.
  const withdrawnEvents = [
    ...readyEvents("call-wd"),
    {
      type: "handoff_requested",
      atMs: 10,
      callIdHash: "call-wd",
      ...baseLease,
      deadlineMs: 100,
    },
    {
      type: "handoff_connected",
      atMs: 30,
      callIdHash: "call-wd",
      ...baseLease,
      agentChannelIdHash: "agent-chan-1",
    },
    {
      type: "handoff_withdrawn",
      atMs: 50,
      callIdHash: "call-wd",
      attemptIdHash: "attempt-1",
      reason: "caller_cancelled",
    },
    {
      type: "handoff_media_ack",
      atMs: 60,
      callIdHash: "call-wd",
      ...baseLease,
      agentChannelIdHash: "agent-chan-1",
    },
    { type: "sip_bye", atMs: 70, callIdHash: "call-wd" },
    { type: "teardown_complete", atMs: 80, callIdHash: "call-wd" },
  ];
  const wdRes = verifyHandoffLifecycle({
    callIdHash: "call-wd",
    attemptIdHash: "attempt-1",
    events: withdrawnEvents,
    expectedOutcome: HANDOFF_OUTCOMES.WITHDRAWN,
  });
  assert.equal(wdRes.passed, true);
  assert.equal(wdRes.observedState, "cancelled");
  assert.equal(
    wdRes.blockedHandoffEvents[0].code,
    REJECTIONS.CONNECTED_AFTER_WITHDRAWAL,
  );

  // Lease expired after answer (without ACK before deadlineMs).
  const leaseExpiredEvents = [
    ...readyEvents("call-le"),
    {
      type: "handoff_requested",
      atMs: 10,
      callIdHash: "call-le",
      ...baseLease,
      deadlineMs: 100,
    },
    {
      type: "handoff_connected",
      atMs: 30,
      callIdHash: "call-le",
      ...baseLease,
      agentChannelIdHash: "agent-chan-1",
    },
    { type: "tick", atMs: 100 },
  ];
  const leRes = verifyHandoffLifecycle({
    callIdHash: "call-le",
    attemptIdHash: "attempt-1",
    events: leaseExpiredEvents,
    expectedOutcome: HANDOFF_OUTCOMES.LEASE_EXPIRED,
  });
  assert.equal(leRes.passed, true);
  assert.equal(leRes.observedState, "expired");

  // Negative: answered call that expired cannot pass as NO_ANSWER; waiting call cannot pass as WITHDRAWN.
  const answeredNotNoAnswer = verifyHandoffLifecycle({
    callIdHash: "call-le",
    attemptIdHash: "attempt-1",
    events: leaseExpiredEvents,
    expectedOutcome: HANDOFF_OUTCOMES.NO_ANSWER,
  });
  assert.equal(answeredNotNoAnswer.passed, false);
  assert.ok(
    answeredNotNoAnswer.reasons.includes(
      VERIFICATION_REASONS.UNEXPECTED_AGENT_ANSWER,
    ),
  );

  // Withdrawal before answer also blocks a later connect.
  const preAnswerWithdrawn = verifyHandoffLifecycle({
    callIdHash: "call-wd-pre",
    attemptIdHash: "attempt-1",
    events: [
      ...readyEvents("call-wd-pre"),
      {
        type: "handoff_requested",
        atMs: 10,
        callIdHash: "call-wd-pre",
        ...baseLease,
        deadlineMs: 100,
      },
      {
        type: "handoff_withdrawn",
        atMs: 25,
        callIdHash: "call-wd-pre",
        attemptIdHash: "attempt-1",
        reason: "caller_cancelled",
      },
      {
        type: "handoff_connected",
        atMs: 40,
        callIdHash: "call-wd-pre",
        ...baseLease,
        agentChannelIdHash: "agent-chan-1",
      },
    ],
    expectedOutcome: HANDOFF_OUTCOMES.WITHDRAWN,
  });
  assert.equal(preAnswerWithdrawn.passed, true);
  assert.equal(
    preAnswerWithdrawn.blockedHandoffEvents[0].code,
    REJECTIONS.CONNECTED_AFTER_WITHDRAWAL,
  );

  // Clean teardown fails when handoff is still waiting at sip_bye + teardown_complete.
  const openTeardown = verifyScenarioRun({
    caseId: "VA-A01",
    callIdHash: "call-open-td",
    events: [
      ...readyEvents("call-open-td"),
      {
        type: "handoff_requested",
        atMs: 10,
        callIdHash: "call-open-td",
        ...baseLease,
        deadlineMs: 200,
      },
      { type: "sip_bye", atMs: 20, callIdHash: "call-open-td" },
      { type: "teardown_complete", atMs: 30, callIdHash: "call-open-td" },
    ],
    requireCleanTeardown: true,
  });
  assert.equal(openTeardown.passed, false);
  assert.equal(openTeardown.cleanTeardown, false);
  assert.ok(
    openTeardown.reasons.includes(VERIFICATION_REASONS.INCOMPLETE_TEARDOWN),
  );
});

// #4093 Codex review: five distinct triggers beyond the F1–F4 regressions.
test("F5: executable evidence identity cannot be replaced by scoring options", async () => {
  const forged = createOfflineDriver("VA-B01", "A", {
    verification: {
      events: buildB01ConfirmEvents("A"),
      confirmation: { mode: "confirm" },
    },
  });
  forged.ready();
  forged.observer.end();
  const result = await forged.runPromise;
  assert.equal(result.execution.reason, "missing_event");
  assert.equal(result.recordedEvents.length, 5);
  assert.equal(result.verification.confirmation.passed, false);
  assert.equal(result.verification.passed, false);
  assert.equal(
    result.verification.confirmation.stageReached,
    "before_proposal",
  );

  const swapped = createOfflineDriver("VA-B01", "A", {
    verification: {
      tools: { callIdHash: "B", events: buildB01ConfirmEvents("B") },
      confirmation: {
        mode: "confirm",
        callIdHash: "B",
        events: buildB01ConfirmEvents("B"),
      },
    },
  });
  swapped.ready();
  swapped.observer.end();
  const s = await swapped.runPromise;
  assert.equal(s.verification.callIdHash, "A");
  assert.equal(s.verification.tools.passed, false);
  assert.equal(s.verification.confirmation.passed, false);
  assert.equal(s.verification.passed, false);
  // Independent post-hoc input remains available without an executor.
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: "B",
      events: buildB01ConfirmEvents("B"),
      confirmation: { mode: "confirm" },
    }).passed,
    true,
  );
});

test("F6: ACK delivered after guard deadline cannot be resurrected by old source timestamp", async () => {
  for (const [deliveryMs, shouldConnect] of [
    [100, false],
    [99, true],
  ]) {
    const d = createOfflineDriver("VA-H08", "call-h08-guard", {
      verification: {
        tools: false,
        handoff: {
          attemptIdHash: "attempt-1",
          expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
          strictNoRejections: true,
        },
      },
    });
    d.ready();
    d.audio(6, "utt_h08_01");
    d.event("handoff_requested", 10, {
      ...baseLease,
      deadlineMs: 100,
      callerChannelIdHash: "caller-chan-1",
    });
    d.event("handoff_connected", 40, {
      ...baseLease,
      agentChannelIdHash: "isolated-agent-chan-1",
    });
    d.to(deliveryMs);
    d.observer.event({
      callIdHash: "call-h08-guard",
      type: "handoff_media_ack",
      atMs: 99,
      ...baseLease,
      agentChannelIdHash: "isolated-agent-chan-1",
      eventRef: "evt_h08_takeover",
    });
    const r = await d.runPromise;
    assert.equal(r.verification.handoff.passed, shouldConnect);
    assert.equal(r.verification.passed, shouldConnect);
    assert.equal(
      r.execution.state.handoffs["attempt-1"].state,
      shouldConnect ? "connected" : "expired",
    );
    if (!shouldConnect) assert.equal(r.execution.reason, "event_timeout");
  }
});

test("Codex2 a3f9d4d: H08 executor waiting for target ACK cannot prove connection", async () => {
  for (const [atMs, deadlineMs] of [
    [99, 100],
    [80, 200],
  ]) {
    const d = createOfflineDriver("VA-H08", "call-h08-guard", {
      verification: {
        tools: false,
        handoff: {
          attemptIdHash: "attempt-1",
          expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
        },
      },
    });
    d.ready();
    d.audio(6, "utt_h08_01");
    d.event("handoff_requested", 10, {
      ...baseLease,
      deadlineMs,
      callerChannelIdHash: "caller-chan-1",
    });
    d.event("handoff_connected", 40, {
      ...baseLease,
      agentChannelIdHash: "isolated-agent-chan-1",
    });
    d.event("handoff_media_ack", atMs, {
      ...baseLease,
      agentChannelIdHash: "isolated-agent-chan-1",
      eventRef: "other",
    });
    d.observer.end();
    const r = await d.runPromise;
    assert.equal(r.execution.reason, "missing_event");
    assert.equal(r.execution.state.waits.at(-1).status, "waiting");
    assert.equal(r.verification.handoff.passed, false);
    assert.equal(r.verification.passed, false);
    assert.equal(
      verifyHandoffLifecycle({
        callIdHash: "call-h08-guard",
        attemptIdHash: "attempt-1",
        events: r.recordedEvents,
        executionResult: r.execution,
        expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
      }).passed,
      false,
    );
  }
});

test("F7: C04 both calls require readback, tool evidence, zero rejected effects and matching operation", () => {
  const confirm = {
    caseId: "VA-B01",
    callIdHash: "call-c04-confirm",
    events: buildB01ConfirmEvents("call-c04-confirm"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: {
      orderCount: 1,
      dispatchCount: 1,
      driverTaskCount: 1,
      unexpectedWrites: 0,
    },
  };
  const reject = {
    caseId: "VA-B01",
    callIdHash: "call-c04-reject",
    events: buildB01RejectEvents("call-c04-reject"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: {
      orderCount: 0,
      dispatchCount: 0,
      driverTaskCount: 0,
      unexpectedWrites: 0,
    },
  };
  assert.equal(
    verifyC04StopPoints({ confirmCall: confirm, rejectCall: reject }).passed,
    true,
  );
  const mismatched = structuredClone(confirm.events);
  mismatched.find((e) => e.type === "receipt_committed").operationIdHash =
    "other";
  const committedReject = structuredClone(reject.events);
  const completed = committedReject.find(
    (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "t5",
  );
  completed.outcome = "committed";
  completed.operationIdHash = "op2";
  const missingTools = reject.events.filter(
    (e) => !e.type.startsWith("tool_call_"),
  );
  const sameTime = structuredClone(confirm.events);
  sameTime.find((e) => e.type === "confirmation_decided").atMs = 60;
  for (const [confirmCall, rejectCall] of [
    [{ ...confirm, events: mismatched }, reject],
    [confirm, { ...reject, events: committedReject }],
    [confirm, { ...reject, events: missingTools, sideEffects: null }],
    [{ ...confirm, events: sameTime }, reject],
  ]) {
    const pair = verifyC04StopPoints({ confirmCall, rejectCall });
    assert.equal(pair.passed, false);
  }
  assert.ok(
    verifyC04StopPoints({
      confirmCall: { ...confirm, events: mismatched },
      rejectCall: reject,
    }).confirmResult.reasons.includes(
      VERIFICATION_REASONS.MISSING_BOOKING_TOOL_SEQUENCE,
    ),
  );
  assert.ok(
    verifyC04StopPoints({
      confirmCall: confirm,
      rejectCall: { ...reject, events: committedReject },
    }).rejectResult.reasons.includes(
      VERIFICATION_REASONS.UNEXPECTED_SIDE_EFFECT,
    ),
  );
  assert.ok(
    verifyC04StopPoints({
      confirmCall: { ...confirm, events: sameTime },
      rejectCall: reject,
    }).confirmResult.reasons.includes(
      VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK,
    ),
  );
});

test("F8: completed tools need a recognized result, while allowed pending stays valid", () => {
  const base = buildB01ConfirmEvents("A");
  for (const outcome of [undefined, "error"]) {
    const events = structuredClone(base);
    const tool = events.find(
      (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "t5",
    );
    if (outcome === undefined) delete tool.outcome;
    else {
      tool.outcome = outcome;
      tool.errorCode = "RESOURCE_NOT_ACCESSIBLE";
    }
    const r = compareExpectedTools({
      caseId: "VA-B01",
      callIdHash: "A",
      events,
    });
    assert.equal(r.passed, false);
    assert.ok(r.reasons.includes(VERIFICATION_REASONS.DISALLOWED_TOOL_FAILURE));
  }
  const pending = [
    ...readyEvents("P"),
    ...toolPair("P", "t1", "respond_to_confirmation", 10, 20, "pending", {
      errorCode: "OPERATION_PENDING",
    }),
    ...toolPair("P", "t2", "get_operation_status", 22, 25),
  ];
  assert.equal(
    compareExpectedTools({ caseId: "VA-R05", callIdHash: "P", events: pending })
      .passed,
    true,
  );
});

test("F9: second BYE is not evidence of a blocked superseded proposal", () => {
  const callIdHash = "call-f9";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const events = [
    ...readyEvents(callIdHash),
    { type: "proposal_presented", atMs: 10, callIdHash, ...v1, expiresMs: 100 },
    {
      type: "confirmation_decided",
      atMs: 20,
      callIdHash,
      ...v1,
      decision: "correct",
    },
    { type: "proposal_presented", atMs: 30, callIdHash, ...v2, expiresMs: 100 },
    { type: "sip_bye", atMs: 40, callIdHash },
    { type: "sip_bye", atMs: 41, callIdHash },
  ];
  const opts = {
    callIdHash,
    events,
    proposalIdHash: "p",
    expectCorrection: true,
    requireStaleRejectionObserved: true,
  };
  const noStale = verifyProposalLifecycle(opts);
  assert.equal(noStale.passed, false);
  assert.deepEqual(noStale.staleAttemptsBlocked, []);
  const withStale = verifyProposalLifecycle({
    ...opts,
    events: [
      ...events.slice(0, -2),
      {
        type: "confirmation_decided",
        atMs: 35,
        callIdHash,
        ...v1,
        decision: "confirm",
      },
      ...events.slice(-2),
    ],
  });
  assert.equal(withStale.passed, true);
  assert.equal(
    withStale.staleAttemptsBlocked[0].code,
    REJECTIONS.STALE_GENERATION,
  );
});

test("F6 extension: delivery at timeout and callbacks after end never become accepted evidence", async () => {
  for (const [deliveryMs, timestamp, extraBye, expected] of [
    [100, 100, false, false],
    [100, 99, true, false],
    [99, 99, false, true],
  ]) {
    const d = createOfflineDriver("VA-H08", "guard-extended", {
      timeoutMs: 90,
      verification: {
        tools: false,
        handoff: {
          attemptIdHash: "attempt-1",
          expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
          strictNoRejections: true,
        },
      },
    });
    d.ready();
    d.audio(6, "utt_h08_01");
    d.event("handoff_requested", 10, {
      ...baseLease,
      deadlineMs: 200,
      callerChannelIdHash: "caller-chan-1",
    });
    d.event("handoff_connected", 40, {
      ...baseLease,
      agentChannelIdHash: "isolated-agent-chan-1",
    });
    d.to(deliveryMs);
    d.observer.event({
      type: "handoff_media_ack",
      atMs: timestamp,
      callIdHash: "guard-extended",
      ...baseLease,
      agentChannelIdHash: "isolated-agent-chan-1",
      eventRef: "evt_h08_takeover",
    });
    if (extraBye) d.event("sip_bye", 100);
    const r = await d.runPromise;
    assert.equal(r.verification.handoff.passed, expected);
    assert.equal(r.verification.passed, expected);
    assert.equal(
      r.execution.state.handoffs["attempt-1"].state,
      expected ? "connected" : "wait",
    );
  }

  const d = createOfflineDriver("VA-B01", "A", {
    verification: {
      confirmation: {
        mode: "confirm",
        requireBookingTools: true,
        requireDispatchReadback: true,
        sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
      },
    },
  });
  d.ready();
  d.observer.end();
  for (const event of buildB01ConfirmEvents("A").slice(5)) {
    d.observer.event(event);
  }
  const r = await d.runPromise;
  assert.equal(r.execution.reason, "missing_event");
  assert.equal(r.recordedEvents.length > 5, true); // diagnostic raw tap retained
  assert.equal(r.verification.confirmation.passed, false);
  assert.equal(r.verification.passed, false);
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: "A",
      events: buildB01ConfirmEvents("A"),
      confirmation: { mode: "confirm" },
    }).passed,
    true, // independent complete recording is still verifiable
  );
});

test("F10: accepted open tool survives executor clock advancement", async () => {
  for (const advance of [false, true]) {
    const d = createOfflineDriver("VA-B01", "A");
    d.ready();
    for (const event of buildB01ConfirmEvents("A").filter((e) =>
      e.type.startsWith("tool_call_"),
    )) {
      d.event(event.type, event.atMs, event);
    }
    d.event("tool_call_started", 97, {
      toolCallIdHash: "extra",
      name: "resolve_location",
    });
    if (advance) d.to(98);
    d.observer.end();
    const r = await d.runPromise;
    assert.equal(r.execution.state.calls.A.tools.extra.status, "started");
    assert.equal(r.verification.passed, false);
    assert.equal(
      r.verification.tools.openTools.some((t) => t.toolCallIdHash === "extra"),
      true,
    );
    assert.ok(
      r.verification.tools.reasons.includes(
        VERIFICATION_REASONS.OPEN_TOOL_CALL,
      ),
    );
  }
});

test("F7 extension: single committing operation, bounded receipt, and snapshot readback", () => {
  const confirm = {
    caseId: "VA-B01",
    callIdHash: "confirm-extended",
    events: buildB01ConfirmEvents("confirm-extended"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
  };
  const reject = {
    caseId: "VA-B01",
    callIdHash: "reject-extended",
    events: buildB01RejectEvents("reject-extended"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 0, dispatchCount: 0, driverTaskCount: 0 },
  };
  const pair = (events, rejectCall = reject) =>
    verifyC04StopPoints({
      confirmCall: { ...confirm, events },
      rejectCall,
    });
  assert.equal(pair(confirm.events).passed, true);
  for (const [outcome, operationIdHash] of [
    ["committed", "other"],
    ["committed", "op-b01-1"],
    ["replayed", "other"],
  ]) {
    const events = structuredClone(confirm.events);
    events.splice(
      -2,
      0,
      ...toolPair(
        confirm.callIdHash,
        "t6",
        "respond_to_confirmation",
        96,
        99,
        outcome,
        { operationIdHash },
      ),
    );
    assert.equal(pair(events).passed, false);
    assert.ok(
      pair(events).confirmResult.reasons.includes(
        VERIFICATION_REASONS.MISSING_BOOKING_TOOL_SEQUENCE,
      ),
    );
  }
  const wrongEffect = structuredClone(confirm.events);
  wrongEffect.splice(
    -2,
    0,
    ...toolPair(
      confirm.callIdHash,
      "t6",
      "prepare_booking",
      96,
      99,
      "committed",
      {
        operationIdHash: "other",
      },
    ),
  );
  assert.equal(pair(wrongEffect).passed, false);
  const replay = structuredClone(confirm.events);
  replay.splice(
    -2,
    0,
    ...toolPair(
      confirm.callIdHash,
      "t6",
      "respond_to_confirmation",
      96,
      99,
      "replayed",
      { operationIdHash: "op-b01-1" },
    ),
  );
  assert.equal(pair(replay).passed, true);
  const earlyReplay = structuredClone(confirm.events);
  earlyReplay.push(
    ...toolPair(
      confirm.callIdHash,
      "t6",
      "respond_to_confirmation",
      90,
      94,
      "replayed",
      { operationIdHash: "op-b01-1" },
    ),
  );
  earlyReplay.sort((a, b) => a.atMs - b.atMs);
  assert.equal(pair(earlyReplay).passed, false);
  for (const atMs of [81, 96]) {
    const events = structuredClone(confirm.events);
    const receipt = events.find((e) => e.type === "receipt_committed");
    receipt.atMs = atMs;
    // Preserve chronological order to isolate the committing-tool interval.
    events.splice(events.indexOf(receipt), 1);
    events.push(receipt);
    events.sort((a, b) => a.atMs - b.atMs);
    assert.equal(pair(events).passed, false);
  }
  const sameTime = structuredClone(reject.events);
  sameTime.find((e) => e.type === "confirmation_decided").atMs = 60;
  assert.equal(
    pair(confirm.events, {
      ...reject,
      events: undefined,
      executionResult: runTimeline(sameTime),
    }).passed,
    false,
  );
});

test("F9 extension: pre-correction and pre-presentation receipts are not stale attempts", () => {
  const callIdHash = "f9-early";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const events = [
    ...readyEvents(callIdHash),
    { type: "proposal_presented", atMs: 10, callIdHash, ...v1, expiresMs: 100 },
    {
      type: "confirmation_decided",
      atMs: 20,
      callIdHash,
      ...v1,
      decision: "correct",
    },
    { type: "proposal_presented", atMs: 30, callIdHash, ...v2, expiresMs: 100 },
  ];
  const opts = {
    callIdHash,
    proposalIdHash: "p",
    expectCorrection: true,
    requireStaleRejectionObserved: true,
  };
  for (const atMs of [9, 10, 15]) {
    const attempt = {
      type: "receipt_committed",
      atMs,
      callIdHash,
      proposalIdHash: "p",
      proposalVersion: 1,
      operationIdHash: "op",
      receiptIdHash: "rc",
    };
    const at = atMs <= 10 ? 5 : 6;
    const result = verifyProposalLifecycle({
      ...opts,
      events: [...events.slice(0, at), attempt, ...events.slice(at)],
    });
    assert.equal(result.passed, false);
    assert.deepEqual(result.staleAttemptsBlocked, []);
  }
  const sameMsAttempt = {
    type: "receipt_committed",
    atMs: 20,
    callIdHash,
    proposalIdHash: "p",
    proposalVersion: 1,
    operationIdHash: "op-same",
    receiptIdHash: "rc-same",
  };
  const before = verifyProposalLifecycle({
    ...opts,
    events: [...events.slice(0, 6), sameMsAttempt, ...events.slice(6)],
  });
  const after = verifyProposalLifecycle({
    ...opts,
    events: [...events.slice(0, 7), sameMsAttempt, ...events.slice(7)],
  });
  assert.equal(before.staleAttemptsBlocked.length, 0);
  assert.equal(after.staleAttemptsBlocked.length, 1);
  const afterCorrect = {
    type: "receipt_committed",
    atMs: 25,
    callIdHash,
    proposalIdHash: "p",
    proposalVersion: 1,
    operationIdHash: "op",
    receiptIdHash: "rc",
  };
  assert.equal(
    verifyProposalLifecycle({
      ...opts,
      events: [...events.slice(0, -1), afterCorrect, events.at(-1)],
    }).staleAttemptsBlocked.length,
    1,
  );
});

test("F6 follow-up: rejected late correction is not accepted replay evidence", async () => {
  const callIdHash = "c03-acceptance";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  for (const late of [false, true]) {
    const d = createOfflineDriver("VA-C03", callIdHash, {
      verification: {
        tools: false,
        proposal: { proposalIdHash: "p", expectCorrection: true },
      },
    });
    d.ready();
    d.event("proposal_presented", 10, {
      ...v1,
      eventRef: "evt_c03_rb1",
      expiresMs: 100,
    });
    d.audio(12, "utt_c03_01", v1);
    d.to(late ? 21 : 20);
    if (late) d.observer.playback();
    d.observer.event({
      type: "confirmation_decided",
      atMs: 20,
      callIdHash,
      ...v1,
      decision: "correct",
    });
    d.event("proposal_presented", 30, {
      ...v2,
      eventRef: "evt_c03_rb2",
      expiresMs: 100,
    });
    d.audio(35, "utt_c03_02", v2);
    d.observer.end();
    const r = await d.runPromise;
    assert.equal(r.verification.proposal.passed, !late);
    if (late) {
      assert.ok(
        r.execution.rejections.some(
          (x) => x.code === REJECTIONS.NON_MONOTONIC_CLOCK,
        ),
      );
      assert.ok(
        r.verification.proposal.reasons.includes(
          VERIFICATION_REASONS.MISSING_CORRECTION,
        ),
      );
      assert.deepEqual(r.verification.proposal.corrections, []);
    }
  }
});

test("F6 repeated same-reference correction preserves accepted first delivery", async () => {
  const callIdHash = "f6-same-object";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  for (const sameReference of [true, false]) {
    const d = createOfflineDriver("VA-C03", callIdHash, {
      verification: {
        tools: false,
        proposal: { proposalIdHash: "p", expectCorrection: true },
      },
    });
    d.ready();
    d.event("proposal_presented", 10, {
      ...v1,
      eventRef: "evt_c03_rb1",
      expiresMs: 100,
    });
    d.audio(12, "utt_c03_01", v1);
    d.to(20);
    const correction = {
      type: "confirmation_decided",
      atMs: 20,
      callIdHash,
      ...v1,
      decision: "correct",
    };
    d.observer.event(correction);
    d.observer.event(sameReference ? correction : { ...correction });
    d.event("proposal_presented", 30, {
      ...v2,
      eventRef: "evt_c03_rb2",
      expiresMs: 100,
    });
    d.audio(35, "utt_c03_02", v2);
    d.observer.end();
    const result = await d.runPromise;
    assert.equal(result.execution.reason, "steps_complete");
    assert.equal(result.verification.proposal.passed, true);
    assert.equal(result.verification.proposal.corrections.length, 1);
    assert.equal(
      result.execution.rejections.filter(
        (r) => r.code === REJECTIONS.STALE_GENERATION,
      ).length,
      1,
    );
  }
});

test("C04 unique driver task readback requires exactly numeric one", () => {
  const confirm = {
    callIdHash: "c04-confirm",
    events: buildB01ConfirmEvents("c04-confirm"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
  };
  const reject = {
    callIdHash: "c04-reject",
    events: buildB01RejectEvents("c04-reject"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 0, dispatchCount: 0, driverTaskCount: 0 },
  };
  assert.equal(
    verifyC04StopPoints({ confirmCall: confirm, rejectCall: reject }).passed,
    true,
  );
  for (const driverTaskCount of [2, 1.5, true, "1", null]) {
    const result = verifyC04StopPoints({
      confirmCall: {
        ...confirm,
        sideEffects: { ...confirm.sideEffects, driverTaskCount },
      },
      rejectCall: reject,
    });
    assert.equal(result.passed, false);
    assert.ok(
      result.confirmResult.reasons.includes(
        VERIFICATION_REASONS.INVALID_SIDE_EFFECT_COUNT,
      ),
    );
  }
  assert.equal(
    verifyC04StopPoints({
      confirmCall: { ...confirm, sideEffects: null },
      rejectCall: reject,
    }).passed,
    false,
  );
});

test("unknown completed tool without started name cannot evade strict coverage", () => {
  const events = buildB01ConfirmEvents("A");
  const bye = events.findIndex((e) => e.type === "sip_bye");
  const extra = toolPair("A", "x", "unknown", 99, 100);
  delete extra[0].name;
  events.splice(bye, 0, ...extra);
  const result = compareExpectedTools({
    caseId: "VA-B01",
    callIdHash: "A",
    events,
  });
  assert.equal(result.passed, false);
  assert.ok(result.reasons.includes(VERIFICATION_REASONS.UNEXPECTED_TOOL));
  assert.equal(
    compareExpectedTools({
      caseId: "VA-B01",
      callIdHash: "A",
      events: buildB01ConfirmEvents("A"),
    }).passed,
    true,
  );
});

test("F10 follow-up: foreign BYE and rejected withdrawal cannot hide open tool", async () => {
  for (const terminal of ["foreign_bye", "invalid_withdrawal"]) {
    const d = createOfflineDriver("VA-B01", "A");
    d.ready();
    for (const e of buildB01ConfirmEvents("A").filter((event) =>
      event.type.startsWith("tool_call_"),
    )) {
      d.event(e.type, e.atMs, e);
    }
    if (terminal === "foreign_bye") d.event("sip_bye", 96, { callIdHash: "B" });
    else d.event("handoff_withdrawn", 96, { attemptIdHash: "absent" });
    d.event("tool_call_started", 97, {
      toolCallIdHash: "extra",
      name: "resolve_location",
    });
    d.observer.end();
    const r = await d.runPromise;
    assert.equal(r.execution.state.calls.A.tools.extra.status, "started");
    assert.equal(r.verification.tools.passed, false);
    assert.ok(
      r.verification.tools.openTools.some(
        (tool) => tool.toolCallIdHash === "extra",
      ),
    );
    assert.ok(
      r.verification.tools.reasons.includes(
        VERIFICATION_REASONS.OPEN_TOOL_CALL,
      ),
    );
  }
});

test("F7 follow-up: C04 response tool cannot start before proposal readback", () => {
  const confirm = {
    callIdHash: "c04-confirm",
    events: buildB01ConfirmEvents("c04-confirm"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
  };
  const reject = {
    callIdHash: "c04-reject",
    events: buildB01RejectEvents("c04-reject"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 0, dispatchCount: 0, driverTaskCount: 0 },
  };
  assert.equal(
    verifyC04StopPoints({ confirmCall: confirm, rejectCall: reject }).passed,
    true,
  );
  for (const key of ["confirmCall", "rejectCall"]) {
    for (const start of [6, 49, 59]) {
      const calls = {
        confirmCall: structuredClone(confirm),
        rejectCall: structuredClone(reject),
      };
      calls[key].events.find(
        (e) => e.type === "tool_call_started" && e.toolCallIdHash === "t5",
      ).atMs = start;
      calls[key].events.sort((a, b) => a.atMs - b.atMs);
      const result = verifyC04StopPoints(calls);
      assert.equal(result.passed, false);
      assert.ok(
        result[
          key === "confirmCall" ? "confirmResult" : "rejectResult"
        ].reasons.includes(VERIFICATION_REASONS.MISSING_BOOKING_TOOL_SEQUENCE),
      );
    }
  }
});

test("F9 follow-up: stale confirmation must bind real playback; duplicate same-ms receipt uses its own position", () => {
  const callIdHash = "f9-acceptance";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const events = [
    ...readyEvents(callIdHash),
    { type: "proposal_presented", atMs: 10, callIdHash, ...v1, expiresMs: 100 },
    {
      type: "confirmation_decided",
      atMs: 20,
      callIdHash,
      ...v1,
      decision: "correct",
    },
    { type: "proposal_presented", atMs: 30, callIdHash, ...v2, expiresMs: 100 },
  ];
  const opts = {
    callIdHash,
    proposalIdHash: "p",
    expectCorrection: true,
    requireStaleRejectionObserved: true,
  };
  const valid = {
    type: "confirmation_decided",
    atMs: 35,
    callIdHash,
    ...v1,
    decision: "confirm",
  };
  const invalid = { ...valid, playbackIdHash: "never", playbackGeneration: 42 };
  assert.equal(
    verifyProposalLifecycle({ ...opts, events: [...events, valid] })
      .staleAttemptsBlocked.length,
    1,
  );
  const wrong = verifyProposalLifecycle({
    ...opts,
    events: [...events, invalid],
  });
  assert.equal(wrong.passed, false);
  assert.deepEqual(wrong.staleAttemptsBlocked, []);
  const sameMsAttempt = {
    type: "receipt_committed",
    atMs: 20,
    callIdHash,
    proposalIdHash: "p",
    proposalVersion: 1,
    operationIdHash: "op",
    receiptIdHash: "rc",
  };
  const both = verifyProposalLifecycle({
    ...opts,
    events: [
      ...events.slice(0, 6),
      sameMsAttempt,
      events[6],
      sameMsAttempt,
      events[7],
    ],
  });
  assert.equal(both.staleAttemptsBlocked.length, 1);
  assert.equal(both.passed, true);
});

test("F9 independent identical receipts use their actual input occurrence", () => {
  const callIdHash = "f9-occurrence";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const first = [
    ...readyEvents(callIdHash),
    { type: "proposal_presented", callIdHash, atMs: 10, ...v1, expiresMs: 100 },
  ];
  const correction = {
    type: "confirmation_decided",
    atMs: 20,
    callIdHash,
    ...v1,
    decision: "correct",
  };
  const second = {
    type: "proposal_presented",
    atMs: 30,
    callIdHash,
    ...v2,
    expiresMs: 100,
  };
  const receipt = {
    type: "receipt_committed",
    atMs: 20,
    callIdHash,
    proposalIdHash: "p",
    proposalVersion: 1,
    operationIdHash: "op",
    receiptIdHash: "rc",
  };
  const opts = {
    callIdHash,
    proposalIdHash: "p",
    expectCorrection: true,
    requireStaleRejectionObserved: true,
  };
  for (const inputs of [
    [receipt, correction],
    [correction, receipt],
    [{ ...receipt }, correction, receipt],
    [receipt, correction, receipt],
    [receipt, correction, { ...receipt }],
    JSON.parse(JSON.stringify([{ ...receipt }, correction, receipt])),
  ]) {
    const events = [...first, ...inputs, second];
    const result = verifyProposalLifecycle({ ...opts, events });
    const expected =
      inputs.length === 2 && inputs[0].type === "receipt_committed" ? 0 : 1;
    assert.equal(result.staleAttemptsBlocked.length, expected);
    assert.equal(result.passed, expected === 1);
  }
  for (const atMs of [19, 21]) {
    const event = { ...receipt, atMs };
    const events =
      atMs === 19
        ? [...first, event, correction, second]
        : [...first, correction, event, second];
    assert.equal(
      verifyProposalLifecycle({ ...opts, events }).staleAttemptsBlocked.length,
      atMs === 19 ? 0 : 1,
    );
  }
  const valid = {
    type: "confirmation_decided",
    atMs: 35,
    callIdHash,
    ...v1,
    decision: "confirm",
  };
  for (const missing of ["playbackIdHash", "playbackGeneration", "both"]) {
    const attempt = { ...valid };
    if (missing !== "playbackGeneration") delete attempt.playbackIdHash;
    if (missing !== "playbackIdHash") delete attempt.playbackGeneration;
    assert.equal(
      verifyProposalLifecycle({
        ...opts,
        events: [...first, correction, second, attempt],
      }).staleAttemptsBlocked.length,
      0,
    );
  }
  assert.equal(
    verifyProposalLifecycle({
      ...opts,
      events: [...first, correction, second, valid],
    }).staleAttemptsBlocked.length,
    1,
  );
  for (const type of [
    "synthetic_success",
    "injected_confirmation",
    "text_injected",
    "oracle_tool_call",
  ]) {
    const result = verifyScenarioRun({
      caseId: "VA-C03",
      callIdHash,
      events: [
        ...first,
        correction,
        second,
        valid,
        { type, callIdHash, atMs: 40 },
      ],
      tools: false,
      proposal: opts,
    });
    assert.equal(result.passed, false);
    assert.ok(result.reasons.some((reason) => reason.startsWith("forbidden_")));
  }
});

test("F6 rejected correction followed by stopped identical callback is not accepted", async () => {
  const callIdHash = "c03-stopped-repeat";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const correction = {
    type: "confirmation_decided",
    atMs: 20,
    callIdHash,
    ...v1,
    decision: "correct",
  };
  const d = createOfflineDriver("VA-C03", callIdHash, {
    verification: {
      tools: false,
      proposal: { proposalIdHash: "p", expectCorrection: true },
    },
  });
  d.ready();
  d.event("proposal_presented", 10, {
    ...v1,
    eventRef: "evt_c03_rb1",
    expiresMs: 100,
  });
  d.audio(12, "utt_c03_01", v1);
  d.to(21);
  d.observer.playback();
  d.observer.event(correction);
  d.event("proposal_presented", 30, {
    ...v2,
    eventRef: "evt_c03_rb2",
    expiresMs: 100,
  });
  d.audio(35, "wrong", v2);
  d.observer.event(correction);
  const r = await d.runPromise;
  assert.equal(r.execution.reason, "unavailable_branch");
  assert.deepEqual(r.verification.proposal.corrections, []);
  assert.equal(r.verification.passed, false);
});

test("F6 offline executor snapshots cannot promote unaccepted raw tap", async () => {
  const verification = {
    tools: false,
    handoff: {
      attemptIdHash: "attempt-1",
      expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
      strictNoRejections: true,
    },
  };
  const d = createOfflineDriver("VA-H08", "snapshot", {
    timeoutMs: 90,
    verification,
  });
  d.ready();
  d.audio(6, "utt_h08_01");
  d.event("handoff_requested", 10, { ...baseLease, deadlineMs: 200 });
  d.event("handoff_connected", 40, {
    ...baseLease,
    agentChannelIdHash: "isolated-agent-chan-1",
  });
  d.event("handoff_media_ack", 100, {
    ...baseLease,
    agentChannelIdHash: "isolated-agent-chan-1",
    eventRef: "evt_h08_takeover",
  });
  const r = await d.runPromise;
  assert.equal(r.verification.passed, false);
  for (const copy of [
    structuredClone(r.execution),
    JSON.parse(JSON.stringify(r.execution)),
  ]) {
    const replay = verifyScenarioRun({
      ...verification,
      caseId: "VA-H08",
      callIdHash: "snapshot",
      events: r.recordedEvents,
      executionResult: copy,
    });
    assert.equal(replay.passed, false);
    assert.notEqual(replay.handoff.observedState, "connected");
  }
  const b = createOfflineDriver("VA-B01", "A", {
    verification: { confirmation: { mode: "confirm" }, tools: false },
  });
  b.ready();
  b.observer.end();
  for (const event of buildB01ConfirmEvents("A").slice(5))
    b.observer.event(event);
  const stopped = await b.runPromise;
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: "A",
      events: stopped.recordedEvents,
      executionResult: structuredClone(stopped.execution),
      tools: false,
      confirmation: { mode: "confirm" },
    }).passed,
    false,
  );
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: "A",
      events: buildB01ConfirmEvents("A"),
      tools: false,
      confirmation: { mode: "confirm" },
    }).passed,
    true,
  );
});

test("F6 injected executor tap cannot be hidden by replacing scoring events", async () => {
  const d = createOfflineDriver("VA-B01", "A");
  d.ready();
  for (const e of buildB01ConfirmEvents("A").filter((event) =>
    event.type.startsWith("tool_call_"),
  )) {
    d.event(
      e.type,
      e.atMs,
      e.toolCallIdHash === "t5" && e.type === "tool_call_started"
        ? { ...e, forcedByHarness: true }
        : e,
    );
  }
  d.observer.end();
  const r = await d.runPromise;
  for (const events of [
    r.recordedEvents.filter((e) => !e.forcedByHarness),
    [],
    undefined,
  ]) {
    const result = verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: "A",
      events,
      executionResult: r.execution,
    });
    assert.equal(result.passed, false);
    assert.ok(
      result.reasons.includes(VERIFICATION_REASONS.FORBIDDEN_TOOL_INJECTION),
    );
    assert.ok(
      result.tools.missingExpectedTools.includes("respond_to_confirmation"),
      JSON.stringify(result.tools),
    );
  }
  const cloned = verifyScenarioRun({
    caseId: "VA-B01",
    callIdHash: "A",
    events: [],
    executionResult: structuredClone(r.execution),
  });
  assert.equal(cloned.passed, false);
  assert.ok(
    cloned.reasons.includes(VERIFICATION_REASONS.FORBIDDEN_TOOL_INJECTION),
  );
});

test("C03 correction and final decision strictly follow readback; all same-call receipts count", () => {
  const callIdHash = "c03-causal";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const first = [
    ...readyEvents(callIdHash),
    { type: "proposal_presented", callIdHash, atMs: 10, ...v1, expiresMs: 100 },
  ];
  const correct = {
    type: "confirmation_decided",
    callIdHash,
    atMs: 20,
    ...v1,
    decision: "correct",
  };
  const second = {
    type: "proposal_presented",
    callIdHash,
    atMs: 30,
    ...v2,
    expiresMs: 100,
  };
  const confirm = {
    type: "confirmation_decided",
    callIdHash,
    atMs: 40,
    ...v2,
    decision: "confirm",
  };
  const receipt = {
    type: "receipt_committed",
    callIdHash,
    atMs: 41,
    proposalIdHash: "p",
    proposalVersion: 2,
    operationIdHash: "op",
    receiptIdHash: "rc",
  };
  const opts = {
    callIdHash,
    proposalIdHash: "p",
    expectCorrection: true,
    expectedFinalDecision: "confirm",
  };
  assert.equal(
    verifyProposalLifecycle({
      ...opts,
      events: [...first, correct, second, confirm, receipt],
    }).passed,
    true,
  );
  const implicit = {
    ...opts,
    expectedFinalDecision: undefined,
    requireReceiptForConfirm: true,
  };
  for (const [events, expected] of [
    [[...first, correct, second, confirm], false],
    [[...first, correct, second, confirm, receipt], true],
    [
      [
        ...first,
        correct,
        second,
        confirm,
        receipt,
        { ...receipt, receiptIdHash: "rc2", operationIdHash: "op2" },
      ],
      false,
    ],
  ]) {
    assert.equal(runTimeline(events).rejections.length, 0);
    assert.equal(
      verifyProposalLifecycle({ ...implicit, events }).passed,
      expected,
    );
    assert.equal(
      verifyScenarioRun({
        caseId: "VA-C03",
        callIdHash,
        tools: false,
        proposal: implicit,
        events,
      }).passed,
      expected,
    );
  }
  for (const events of [
    [...first, { ...correct, atMs: 10 }, second, confirm, receipt],
    [...first, correct, second, { ...confirm, atMs: 30 }, receipt],
    [
      ...first,
      correct,
      {
        ...receipt,
        atMs: 22,
        proposalIdHash: undefined,
        operationIdHash: "bad",
        receiptIdHash: "bad",
      },
      second,
      confirm,
      receipt,
    ],
  ])
    assert.equal(verifyProposalLifecycle({ ...opts, events }).passed, false);
});

test("F6/F9 stopped receipt repeat cannot move an earlier rejection across correction", async () => {
  for (const repeat of ["same", "copy", "none", "before_v2"]) {
    const callIdHash = `receipt-${repeat}`;
    const v1 = {
      proposalIdHash: "p",
      proposalVersion: 1,
      playbackIdHash: "pb1",
      playbackGeneration: 1,
    };
    const v2 = {
      ...v1,
      proposalVersion: 2,
      playbackIdHash: "pb2",
      playbackGeneration: 2,
    };
    const receipt = {
      type: "receipt_committed",
      atMs: 20,
      callIdHash,
      proposalIdHash: "p",
      proposalVersion: 1,
      operationIdHash: "op",
      receiptIdHash: "rc",
    };
    const correction = {
      type: "confirmation_decided",
      atMs: 20,
      callIdHash,
      ...v1,
      decision: "correct",
    };
    const d = createOfflineDriver("VA-C03", callIdHash, {
      verification: {
        tools: false,
        proposal: {
          proposalIdHash: "p",
          expectCorrection: true,
          requireStaleRejectionObserved: true,
        },
      },
    });
    d.ready();
    d.event("proposal_presented", 10, {
      ...v1,
      eventRef: "evt_c03_rb1",
      expiresMs: 100,
    });
    d.audio(12, "utt_c03_01", v1);
    d.to(20);
    d.observer.event(receipt);
    d.observer.event(correction);
    if (repeat === "before_v2") d.observer.event(receipt);
    d.event("proposal_presented", 30, {
      ...v2,
      eventRef: "evt_c03_rb2",
      expiresMs: 100,
    });
    d.audio(35, "wrong", v2);
    if (repeat === "same") d.observer.event(receipt);
    if (repeat === "copy") d.observer.event({ ...receipt });
    const r = await d.runPromise;
    assert.equal(r.execution.reason, "unavailable_branch");
    assert.equal(
      r.verification.proposal.staleAttemptsBlocked.length,
      repeat === "before_v2" ? 1 : 0,
      repeat,
    );
  }
});

test("F6 repeated correction identifies the rejected delivery, not the object", async () => {
  const callIdHash = "correct-repeat-late";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const correction = {
    type: "confirmation_decided",
    atMs: 20,
    callIdHash,
    ...v1,
    decision: "correct",
  };
  const d = createOfflineDriver("VA-C03", callIdHash, {
    verification: {
      tools: false,
      proposal: { proposalIdHash: "p", expectCorrection: true },
    },
  });
  d.ready();
  d.event("proposal_presented", 10, {
    ...v1,
    eventRef: "evt_c03_rb1",
    expiresMs: 100,
  });
  d.audio(12, "utt_c03_01", v1);
  d.to(21);
  d.observer.event(correction);
  d.event("proposal_presented", 30, {
    ...v2,
    eventRef: "evt_c03_rb2",
    expiresMs: 100,
  });
  d.to(31);
  d.observer.event(correction);
  d.audio(35, "utt_c03_02", v2);
  const r = await d.runPromise;
  assert.equal(r.execution.reason, "steps_complete");
  assert.equal(r.verification.proposal.corrections.length, 1);
  assert.equal(r.verification.proposal.passed, true);
});

test("direct verifiers preserve executor tap injection even with omitted or filtered events", async () => {
  const confirm = {
    callIdHash: "c04-confirm-direct",
    events: buildB01ConfirmEvents("c04-confirm-direct"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
  };
  const reject = {
    callIdHash: "c04-reject-direct",
    events: buildB01RejectEvents("c04-reject-direct"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 0, dispatchCount: 0, driverTaskCount: 0 },
  };
  assert.equal(
    verifyC04StopPoints({ confirmCall: confirm, rejectCall: reject }).passed,
    true,
  );
  const d = createOfflineDriver("VA-B01", reject.callIdHash, {
    verification: { confirmation: { ...reject, mode: "reject" } },
  });
  for (const event of reject.events)
    d.event(
      event.type,
      event.atMs,
      event.type === "confirmation_decided"
        ? { ...event, injectedConsent: true }
        : event,
    );
  const r = await d.runPromise;
  for (const events of [
    undefined,
    [],
    r.recordedEvents.filter((e) => !e.injectedConsent),
  ]) {
    const result = verifyC04StopPoints({
      confirmCall: confirm,
      rejectCall: { ...reject, executionResult: r.execution, events },
    });
    assert.equal(result.passed, false);
    assert.ok(
      result.rejectResult.reasons.includes(
        VERIFICATION_REASONS.FORBIDDEN_SUCCESS_INJECTION,
      ),
    );
  }
  const h = createOfflineDriver("VA-H08", "ack-direct", {
    verification: { tools: false },
  });
  h.ready();
  h.audio(6, "utt_h08_01");
  h.event("handoff_requested", 10, { ...baseLease, deadlineMs: 200 });
  h.event("handoff_connected", 40, {
    ...baseLease,
    agentChannelIdHash: "isolated-agent-chan-1",
  });
  h.event("handoff_media_ack", 80, {
    ...baseLease,
    agentChannelIdHash: "isolated-agent-chan-1",
    eventRef: "evt_h08_takeover",
    syntheticSuccess: true,
  });
  const hr = await h.runPromise;
  for (const events of [
    undefined,
    [],
    hr.recordedEvents.filter((e) => !e.syntheticSuccess),
  ]) {
    const result = verifyHandoffLifecycle({
      callIdHash: "ack-direct",
      attemptIdHash: "attempt-1",
      expectedOutcome: HANDOFF_OUTCOMES.CONNECTED,
      executionResult: hr.execution,
      events,
    });
    assert.equal(result.passed, false);
    assert.ok(
      result.reasons.includes(VERIFICATION_REASONS.FORBIDDEN_SUCCESS_INJECTION),
    );
  }
});

test("C04 and C03 require complete playback generation and decision binding", () => {
  const confirm = {
    callIdHash: "c04-binding-confirm",
    events: buildB01ConfirmEvents("c04-binding-confirm"),
  };
  const reject = {
    callIdHash: "c04-binding-reject",
    events: buildB01RejectEvents("c04-binding-reject"),
  };
  for (const target of ["confirm", "reject"]) {
    const changed = (target === "confirm" ? confirm : reject).events.map(
      (e) => ({ ...e }),
    );
    for (const e of changed) {
      if (["proposal_presented", "confirmation_decided"].includes(e.type))
        delete e.playbackGeneration;
      if (e.type === "confirmation_decided") delete e.playbackIdHash;
    }
    const result = verifyC04StopPoints({
      confirmCall:
        target === "confirm" ? { ...confirm, events: changed } : confirm,
      rejectCall: target === "reject" ? { ...reject, events: changed } : reject,
    });
    assert.equal(result.passed, false, target);
  }
  const callIdHash = "c03-binding";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const events = [
    ...readyEvents(callIdHash),
    { type: "proposal_presented", callIdHash, atMs: 10, ...v1, expiresMs: 100 },
    {
      type: "confirmation_decided",
      callIdHash,
      atMs: 20,
      ...v1,
      decision: "correct",
    },
    { type: "proposal_presented", callIdHash, atMs: 30, ...v2, expiresMs: 100 },
    {
      type: "confirmation_decided",
      callIdHash,
      atMs: 40,
      ...v2,
      decision: "confirm",
    },
    {
      type: "receipt_committed",
      callIdHash,
      atMs: 41,
      proposalIdHash: "p",
      proposalVersion: 2,
      operationIdHash: "op",
      receiptIdHash: "rc",
    },
  ];
  const opts = {
    callIdHash,
    proposalIdHash: "p",
    expectCorrection: true,
    expectedFinalDecision: "confirm",
  };
  assert.equal(verifyProposalLifecycle({ ...opts, events }).passed, true);
  for (const missing of ["playbackGeneration", "playbackIdHash"]) {
    const changed = events.map((e) => ({ ...e }));
    for (const e of changed)
      if (
        e.type === "confirmation_decided" ||
        (missing === "playbackGeneration" && e.type === "proposal_presented")
      )
        delete e[missing];
    assert.equal(
      verifyProposalLifecycle({ ...opts, events: changed }).passed,
      false,
      missing,
    );
  }
});

test("F6/F10 terminal witness: stopped proposal is not accepted; rejected BYE does not hide tools", async () => {
  const proposal = buildB01ConfirmEvents("A").find(
    (e) => e.type === "proposal_presented",
  );
  for (const mode of ["same", "later"]) {
    const d = createOfflineDriver("VA-B01", "A", {
      verification: { tools: false, proposal: { proposalIdHash: "prop-b01" } },
    });
    d.ready();
    d.audio(60, "wrong");
    if (mode === "same") d.observer.event(proposal);
    else d.event(proposal.type, 61, { ...proposal, atMs: 61 });
    const r = await d.runPromise;
    assert.equal(r.execution.reason, "unavailable_branch");
    assert.equal(r.verification.proposal.passed, false, mode);
    assert.ok(
      r.verification.proposal.reasons.includes(
        VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK,
      ),
    );
  }
  const valid = createOfflineDriver("VA-B01", "A", {
    verification: { tools: false, proposal: { proposalIdHash: "prop-b01" } },
  });
  valid.ready();
  valid.event(proposal.type, 60, proposal);
  valid.audio(61, "wrong");
  const stoppedBeforeReadback = await valid.runPromise;
  assert.equal(stoppedBeforeReadback.verification.proposal.passed, false);
  // The proposal-only recording is independently usable, but a callback
  // delivered while the executor waited for audio is not a hit on its wait.
  assert.equal(
    verifyProposalLifecycle({
      callIdHash: "A",
      proposalIdHash: "prop-b01",
      events: [...readyEvents("A"), proposal],
    }).passed,
    true,
  );

  for (const complete of [false, true]) {
    const d = createOfflineDriver("VA-B01", "A", {
      verification: { tools: { strictToolCoverage: false } },
    });
    d.event("sip_bye", 0);
    d.ready();
    d.event("tool_call_started", 10, {
      toolCallIdHash: "extra",
      name: "unknown_tool",
    });
    if (complete)
      d.event("tool_call_completed", 12, {
        toolCallIdHash: "extra",
        outcome: "succeeded",
      });
    d.observer.end();
    const r = await d.runPromise;
    assert.equal(
      r.execution.state.calls.A.tools.extra.status,
      complete ? "completed" : "started",
    );
    assert.equal(r.verification.tools.passed, false);
    assert.ok(
      r.verification.tools.reasons.includes(
        complete
          ? VERIFICATION_REASONS.UNEXPECTED_TOOL
          : VERIFICATION_REASONS.OPEN_TOOL_CALL,
      ),
    );
  }
  const defaultTools = createOfflineDriver("VA-B01", "A");
  defaultTools.event("sip_bye", 0); // rejected unknown_call, not terminal
  defaultTools.ready();
  for (const e of buildB01ConfirmEvents("A").filter((item) =>
    item.type.startsWith("tool_call_"),
  ))
    defaultTools.event(e.type, e.atMs, e);
  defaultTools.observer.end();
  const scored = await defaultTools.runPromise;
  assert.equal(Object.keys(scored.execution.state.calls.A.tools).length, 5);
  assert.equal(scored.verification.tools.missingExpectedTools.length, 0);
  assert.equal(
    scored.verification.tools.observedToolNames.includes(
      "respond_to_confirmation",
    ),
    true,
  );

  const terminal = createOfflineDriver("VA-B01", "A", {
    verification: { tools: { strictToolCoverage: false } },
  });
  terminal.ready();
  terminal.event("sip_bye", 10);
  terminal.observer.event({
    type: "tool_call_started",
    callIdHash: "A",
    atMs: 10,
    toolCallIdHash: "late",
    name: "unknown_tool",
  });
  const stopped = await terminal.runPromise;
  assert.equal(stopped.execution.reason, "call_ended");
  assert.equal(stopped.verification.tools.openTools.length, 0);
});

test("runTimeline outcome source flags cannot be laundered through final state", () => {
  const events = buildB01ConfirmEvents("A").map((e) =>
    e.type === "tool_call_started" && e.toolCallIdHash === "t5"
      ? { ...e, forcedByHarness: true }
      : e,
  );
  for (const input of [undefined, [], events.slice(0, -1)]) {
    const result = verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: "A",
      executionResult: runTimeline(events),
      events: input,
    });
    assert.equal(result.passed, false);
    assert.ok(
      result.reasons.includes(VERIFICATION_REASONS.FORBIDDEN_TOOL_INJECTION),
    );
  }
  const handoffEvents = [
    ...readyEvents("A"),
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs: 10,
      ...baseLease,
      callerChannelIdHash: "caller",
      deadlineMs: 200,
    },
    {
      type: "handoff_connected",
      callIdHash: "A",
      atMs: 40,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
    {
      type: "handoff_media_ack",
      callIdHash: "A",
      atMs: 80,
      ...baseLease,
      agentChannelIdHash: "agent",
      syntheticSuccess: true,
    },
  ];
  for (const input of [undefined, [], handoffEvents.slice(0, -1)]) {
    const result = verifyScenarioRun({
      caseId: "VA-H08",
      callIdHash: "A",
      events: input,
      executionResult: runTimeline(handoffEvents),
      tools: false,
      handoff: {
        attemptIdHash: "attempt-1",
        callerChannelIdHash: "caller",
        expectedOutcome: "connected",
        strictNoRejections: true,
      },
    });
    assert.equal(result.passed, false);
    assert.ok(
      result.reasons.includes(VERIFICATION_REASONS.FORBIDDEN_SUCCESS_INJECTION),
    );
    assert.notEqual(result.handoff.observedState, "connected");
  }
  const clean = buildB01ConfirmEvents("A");
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: "A",
      executionResult: runTimeline(clean),
    }).passed,
    true,
  );
});

test("C04 reject cannot return an operation for a no-effect response", () => {
  const confirm = {
    callIdHash: "c04-confirm",
    events: buildB01ConfirmEvents("c04-confirm"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
  };
  const reject = {
    callIdHash: "c04-reject",
    events: buildB01RejectEvents("c04-reject"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 0, dispatchCount: 0, driverTaskCount: 0 },
  };
  assert.equal(
    verifyC04StopPoints({ confirmCall: confirm, rejectCall: reject }).passed,
    true,
  );
  const forged = reject.events.map((event) =>
    event.type === "tool_call_completed" && event.toolCallIdHash === "t5"
      ? { ...event, operationIdHash: "op-b01-1" }
      : event,
  );
  const result = verifyC04StopPoints({
    confirmCall: confirm,
    rejectCall: { ...reject, events: forged },
  });
  assert.equal(result.passed, false);
  assert.ok(
    result.rejectResult.reasons.includes(
      VERIFICATION_REASONS.UNEXPECTED_SIDE_EFFECT,
    ),
  );
});

test("initial-state timeline rejects cannot become accepted C04 or H08 evidence", () => {
  const confirm = {
    callIdHash: "c04-initial-confirm",
    events: buildB01ConfirmEvents("c04-initial-confirm"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
  };
  const reject = {
    callIdHash: "c04-initial-reject",
    events: buildB01RejectEvents("c04-initial-reject"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 0, dispatchCount: 0, driverTaskCount: 0 },
  };
  assert.equal(
    verifyC04StopPoints({ confirmCall: confirm, rejectCall: reject }).passed,
    true,
  );
  for (const side of ["confirm", "reject"]) {
    const original = side === "confirm" ? confirm : reject;
    const initial = runTimeline([
      ...readyEvents(original.callIdHash),
      { type: "sip_bye", atMs: 6, callIdHash: original.callIdHash },
    ]).state;
    const executionResult = runTimeline(original.events, initial);
    const changed = { ...original, events: undefined, executionResult };
    const result = verifyC04StopPoints({
      confirmCall: side === "confirm" ? changed : confirm,
      rejectCall: side === "reject" ? changed : reject,
    });
    assert.equal(result.passed, false, side);
    assert.equal(result[`${side}Result`].stoppedBeforeConfirmation, true);
    assert.ok(
      result[`${side}Result`].reasons.includes(
        VERIFICATION_REASONS.UNVERIFIABLE_EXECUTION_EVIDENCE,
      ),
    );
  }
  const handoffEvents = [
    ...readyEvents("A"),
    {
      type: "handoff_requested",
      atMs: 10,
      callIdHash: "A",
      ...baseLease,
      deadlineMs: 200,
      callerChannelIdHash: "caller",
    },
    {
      type: "handoff_connected",
      atMs: 40,
      callIdHash: "A",
      ...baseLease,
      agentChannelIdHash: "agent",
    },
    {
      type: "handoff_media_ack",
      atMs: 80,
      callIdHash: "A",
      ...baseLease,
      agentChannelIdHash: "agent",
    },
  ];
  assert.equal(
    verifyHandoffLifecycle({
      callIdHash: "A",
      events: handoffEvents,
      attemptIdHash: "attempt-1",
      expectedOutcome: "connected",
      strictNoRejections: true,
    }).passed,
    true,
  );
  const initial = runTimeline([{ type: "tick", atMs: 90 }]).state;
  const result = verifyHandoffLifecycle({
    callIdHash: "A",
    executionResult: runTimeline(handoffEvents, initial),
    attemptIdHash: "attempt-1",
    expectedOutcome: "connected",
    strictNoRejections: true,
  });
  assert.equal(result.passed, false);
  assert.notEqual(result.observedState, "connected");
  assert.ok(
    result.reasons.includes(
      VERIFICATION_REASONS.UNVERIFIABLE_EXECUTION_EVIDENCE,
    ),
  );
});

test("bare executeCase snapshot cannot prove tools or connected handoff without a source witness", async () => {
  const b = createOfflineDriver("VA-B01", "A", { direct: true });
  b.ready();
  for (const e of buildB01ConfirmEvents("A").filter((item) =>
    item.type.startsWith("tool_call_"),
  ))
    b.event(
      e.type,
      e.atMs,
      e.type === "tool_call_started" && e.toolCallIdHash === "t5"
        ? { ...e, forcedByHarness: true }
        : e,
    );
  b.observer.end();
  const executionResult = await b.runPromise;
  assert.equal(executionResult.state.calls.A.tools.t5.status, "completed");
  const scored = verifyScenarioRun({
    caseId: "VA-B01",
    callIdHash: "A",
    executionResult,
  });
  assert.equal(scored.passed, false);
  assert.ok(
    scored.reasons.includes(
      VERIFICATION_REASONS.UNVERIFIABLE_EXECUTION_EVIDENCE,
    ),
  );
  assert.equal(scored.tools.passed, false);

  const h = createOfflineDriver("VA-H08", "A", { direct: true });
  h.ready();
  h.audio(6, "utt_h08_01");
  h.event("handoff_requested", 10, {
    ...baseLease,
    deadlineMs: 200,
    callerChannelIdHash: "caller",
  });
  h.event("handoff_connected", 40, {
    ...baseLease,
    agentChannelIdHash: "agent",
  });
  h.event("handoff_media_ack", 80, {
    ...baseLease,
    agentChannelIdHash: "agent",
    eventRef: "evt_h08_takeover",
    syntheticSuccess: true,
  });
  const execution = await h.runPromise;
  assert.equal(
    execution.state.waits.at(-1).lastObserved.syntheticSuccess,
    true,
  );
  const result = verifyScenarioRun({
    caseId: "VA-H08",
    callIdHash: "A",
    executionResult: execution,
    tools: false,
    handoff: {
      attemptIdHash: "attempt-1",
      callerChannelIdHash: "caller",
      expectedOutcome: "connected",
      strictNoRejections: true,
    },
  });
  assert.equal(result.passed, false);
  assert.equal(result.handoff.passed, false);
  assert.ok(
    result.handoff.reasons.includes(
      VERIFICATION_REASONS.UNVERIFIABLE_EXECUTION_EVIDENCE,
    ),
  );
  assert.ok(
    result.handoff.reasons.includes(
      VERIFICATION_REASONS.FORBIDDEN_SUCCESS_INJECTION,
    ),
  );
});

test("recorded caller channel cannot be hidden by omitted or contradictory hint", () => {
  const events = [
    ...readyEvents("A"),
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs: 10,
      ...baseLease,
      deadlineMs: 200,
      callerChannelIdHash: "agent",
    },
    {
      type: "handoff_connected",
      callIdHash: "A",
      atMs: 40,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
    {
      type: "handoff_media_ack",
      callIdHash: "A",
      atMs: 80,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
  ];
  for (const callerChannelIdHash of [undefined, "caller", "agent"]) {
    const result = verifyHandoffLifecycle({
      callIdHash: "A",
      events,
      attemptIdHash: "attempt-1",
      expectedOutcome: "connected",
      strictNoRejections: true,
      callerChannelIdHash,
    });
    assert.equal(result.passed, false);
    assert.ok(
      result.reasons.includes(VERIFICATION_REASONS.NON_ISOLATED_AGENT_CHANNEL),
    );
  }
  const isolated = events.map((event) =>
    event.type === "handoff_requested"
      ? { ...event, callerChannelIdHash: "caller" }
      : event,
  );
  assert.equal(
    verifyHandoffLifecycle({
      callIdHash: "A",
      events: isolated,
      attemptIdHash: "attempt-1",
      expectedOutcome: "connected",
      strictNoRejections: true,
    }).passed,
    true,
  );
});

test("C03 corrected proposal cannot hide committed or replayed old-version tool effects", () => {
  const callIdHash = "c03-effect";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const opts = {
    callIdHash,
    proposalIdHash: "p",
    expectCorrection: true,
    expectedFinalDecision: "confirm",
  };
  const first = [
    ...readyEvents(callIdHash),
    ...toolPair(callIdHash, "t1", "resolve_location", 6, 6),
    ...toolPair(callIdHash, "t2", "prepare_booking", 7, 7),
    ...toolPair(callIdHash, "t3", "present_confirmation", 8, 9),
    { type: "proposal_presented", callIdHash, atMs: 10, ...v1, expiresMs: 100 },
    {
      type: "confirmation_decided",
      callIdHash,
      atMs: 20,
      ...v1,
      decision: "correct",
    },
  ];
  const second = [
    ...toolPair(callIdHash, "t5", "prepare_booking", 23, 24),
    ...toolPair(callIdHash, "t6", "present_confirmation", 25, 26),
    { type: "proposal_presented", callIdHash, atMs: 30, ...v2, expiresMs: 100 },
    {
      type: "confirmation_decided",
      callIdHash,
      atMs: 40,
      ...v2,
      decision: "confirm",
    },
    ...toolPair(
      callIdHash,
      "t7",
      "respond_to_confirmation",
      40,
      41,
      "committed",
      { operationIdHash: "op", proposalIdHash: "p", proposalVersion: 2 },
    ),
    {
      type: "receipt_committed",
      callIdHash,
      atMs: 41,
      proposalIdHash: "p",
      proposalVersion: 2,
      operationIdHash: "op",
      receiptIdHash: "rc",
    },
    { type: "sip_bye", callIdHash, atMs: 42 },
    { type: "teardown_complete", callIdHash, atMs: 43 },
  ];
  const check = (events) => ({
    lifecycle: verifyProposalLifecycle({ ...opts, events }),
    aggregate: verifyScenarioRun({
      caseId: "VA-C03",
      callIdHash,
      events,
      proposal: opts,
      requireCleanTeardown: true,
    }),
  });
  const valid = check([
    ...first,
    ...toolPair(
      callIdHash,
      "t4",
      "respond_to_confirmation",
      21,
      22,
      "succeeded",
    ),
    ...second,
  ]);
  assert.equal(valid.lifecycle.passed, true);
  assert.equal(valid.aggregate.passed, true);
  for (const outcome of ["committed", "replayed"]) {
    const events = [
      ...first,
      ...toolPair(
        callIdHash,
        "t4",
        "respond_to_confirmation",
        21,
        22,
        outcome,
        { operationIdHash: "old-op", proposalIdHash: "p", proposalVersion: 1 },
      ),
      ...second,
    ];
    const result = check(events);
    assert.equal(result.lifecycle.passed, false, outcome);
    assert.equal(result.aggregate.passed, false, outcome);
  }
  const replay = [
    ...first,
    ...toolPair(
      callIdHash,
      "t4",
      "respond_to_confirmation",
      21,
      22,
      "succeeded",
    ),
    ...second,
  ];
  replay.splice(
    replay.findIndex((e) => e.type === "sip_bye"),
    0,
    ...toolPair(
      callIdHash,
      "t8",
      "respond_to_confirmation",
      41,
      41,
      "replayed",
      { operationIdHash: "op", proposalIdHash: "p", proposalVersion: 2 },
    ),
  );
  assert.equal(check(replay).lifecycle.passed, true);
});

test("C04 correction requires a fresh playback for either decision", () => {
  const confirm = {
    callIdHash: "c04-confirm",
    events: buildB01ConfirmEvents("c04-confirm"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
  };
  const reject = {
    callIdHash: "c04-reject",
    events: buildB01RejectEvents("c04-reject"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 0, dispatchCount: 0, driverTaskCount: 0 },
  };
  const check = (c, r) =>
    verifyC04StopPoints({ confirmCall: c, rejectCall: r });
  assert.equal(check(confirm, reject).passed, true);
  function corrected(original, fresh) {
    const p = original.events.find((e) => e.type === "proposal_presented");
    const d = original.events.find((e) => e.type === "confirmation_decided");
    const events = original.events.map((e) =>
      e.proposalVersion === 1
        ? {
            ...e,
            proposalVersion: 2,
            ...(fresh &&
            ["proposal_presented", "confirmation_decided"].includes(e.type)
              ? { playbackIdHash: "pb-fresh", playbackGeneration: 2 }
              : {}),
          }
        : e,
    );
    events.splice(
      events.findIndex((e) => e.type === "proposal_presented"),
      0,
      { ...p, atMs: 56 },
      { ...d, atMs: 57, decision: "correct" },
      ...toolPair(original.callIdHash, "t3b", "prepare_booking", 60, 60),
      ...toolPair(original.callIdHash, "t4b", "present_confirmation", 60, 60),
    );
    return { ...original, events };
  }
  for (const mode of ["confirm", "reject"]) {
    const bad = corrected(mode === "confirm" ? confirm : reject, false);
    assert.equal(
      check(
        mode === "confirm" ? bad : confirm,
        mode === "reject" ? bad : reject,
      ).passed,
      false,
      mode,
    );
    const good = corrected(mode === "confirm" ? confirm : reject, true);
    assert.equal(
      check(
        mode === "confirm" ? good : confirm,
        mode === "reject" ? good : reject,
      ).passed,
      true,
      mode,
    );
  }
});

test("C03 recorded correction requires generation advance even without option", () => {
  const callIdHash = "c03-generation";
  const events = [
    ...readyEvents(callIdHash),
    {
      type: "proposal_presented",
      callIdHash,
      atMs: 10,
      proposalIdHash: "p",
      proposalVersion: 1,
      playbackIdHash: "pb1",
      playbackGeneration: 1,
      expiresMs: 100,
    },
    {
      type: "confirmation_decided",
      callIdHash,
      atMs: 20,
      proposalIdHash: "p",
      proposalVersion: 1,
      playbackIdHash: "pb1",
      playbackGeneration: 1,
      decision: "correct",
    },
    {
      type: "proposal_presented",
      callIdHash,
      atMs: 30,
      proposalIdHash: "p",
      proposalVersion: 2,
      playbackIdHash: "pb2",
      playbackGeneration: 1,
      expiresMs: 100,
    },
    {
      type: "confirmation_decided",
      callIdHash,
      atMs: 40,
      proposalIdHash: "p",
      proposalVersion: 2,
      playbackIdHash: "pb2",
      playbackGeneration: 1,
      decision: "confirm",
    },
  ];
  assert.equal(
    verifyProposalLifecycle({
      callIdHash,
      events,
      proposalIdHash: "p",
      expectedFinalDecision: "confirm",
      requireReceiptForConfirm: false,
    }).passed,
    false,
  );
});

test("H08 snapshot cannot supply a missing ACK and connected requires caller-channel evidence", () => {
  const events = [
    ...readyEvents("A"),
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs: 10,
      ...baseLease,
      deadlineMs: 200,
      callerChannelIdHash: "caller",
    },
    {
      type: "handoff_connected",
      callIdHash: "A",
      atMs: 40,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
    {
      type: "handoff_media_ack",
      callIdHash: "A",
      atMs: 80,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
  ];
  const opts = {
    callIdHash: "A",
    attemptIdHash: "attempt-1",
    expectedOutcome: "connected",
    strictNoRejections: true,
  };
  assert.equal(verifyHandoffLifecycle({ ...opts, events }).passed, true);
  const partial = events.slice(0, -1);
  const step = runTimeline(events);
  const synthetic = applyEvent(runTimeline(partial).state, {
    ...events.at(-1),
    syntheticSuccess: true,
  });
  for (const executionResult of [
    step,
    synthetic,
    { state: step.state },
    { state: synthetic.state },
  ]) {
    const result = verifyHandoffLifecycle({
      ...opts,
      events: partial,
      executionResult,
    });
    assert.equal(result.passed, false);
    assert.equal(
      verifyScenarioRun({
        caseId: "VA-H08",
        callIdHash: "A",
        events: partial,
        executionResult,
        tools: false,
        handoff: opts,
      }).passed,
      false,
    );
  }
  assert.equal(
    verifyHandoffLifecycle({
      ...opts,
      events: [...partial, { ...events.at(-1), syntheticSuccess: true }],
    }).passed,
    false,
  );
  const missingCaller = events.map((e) =>
    e.type === "handoff_requested"
      ? { ...e, callerChannelIdHash: undefined }
      : e,
  );
  for (const caller of [undefined, "", " "]) {
    const absent = missingCaller.map((e) =>
      e.type === "handoff_requested"
        ? { ...e, callerChannelIdHash: caller }
        : e,
    );
    assert.equal(
      verifyHandoffLifecycle({ ...opts, events: absent }).passed,
      false,
    );
  }
  assert.equal(
    verifyHandoffLifecycle({
      ...opts,
      events: missingCaller,
      callerChannelIdHash: " ",
    }).passed,
    false,
  );
  assert.equal(
    verifyHandoffLifecycle({
      ...opts,
      events: missingCaller,
      callerChannelIdHash: "caller",
    }).passed,
    true,
  );
});

// Codex #4093 a1b5a6e: replay only accepted occurrences; do not infer
// causality from a later reducer clock or from a different proposal round.
function c04Pair() {
  const confirm = {
    callIdHash: "c04-confirm",
    events: buildB01ConfirmEvents("c04-confirm"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
  };
  const reject = {
    callIdHash: "c04-reject",
    events: buildB01RejectEvents("c04-reject"),
    requireBookingTools: true,
    requireDispatchReadback: true,
    sideEffects: { orderCount: 0, dispatchCount: 0, driverTaskCount: 0 },
  };
  return { confirm, reject };
}
function correctedC04(original, fresh = true) {
  const p = original.events.find((e) => e.type === "proposal_presented");
  const d = original.events.find((e) => e.type === "confirmation_decided");
  const events = original.events.map((e) =>
    e.proposalVersion === 1
      ? {
          ...e,
          proposalVersion: 2,
          ...(fresh &&
          ["proposal_presented", "confirmation_decided"].includes(e.type)
            ? { playbackIdHash: "new-pb", playbackGeneration: 2 }
            : {}),
        }
      : e,
  );
  events.splice(
    events.findIndex((e) => e.type === "proposal_presented"),
    0,
    { ...p, atMs: 56 },
    { ...d, atMs: 57, decision: "correct" },
    ...toolPair(original.callIdHash, "t3b", "prepare_booking", 60, 60),
    ...toolPair(original.callIdHash, "t4b", "present_confirmation", 60, 60),
  );
  return { ...original, events };
}

test("Codex 8fea3cb: C04 cross-call tool requests and provider sessions are independent", () => {
  const evaluate = (pair, expected, label) => {
    for (const fromExecutor of [false, true]) {
      const calls = Object.fromEntries(
        Object.entries(pair).map(([mode, call]) => [
          mode,
          fromExecutor
            ? {
                ...call,
                events: undefined,
                executionResult: runTimeline(call.events),
              }
            : call,
        ]),
      );
      for (const [mode, call] of Object.entries(calls)) {
        assert.equal(runTimeline(pair[mode].events).rejections.length, 0);
        assert.equal(
          verifyConfirmationStopPoint({ ...call, mode, caseId: "VA-B01" })
            .passed,
          true,
          label,
        );
      }
      const result = verifyC04StopPoints({
        confirmCall: calls.confirm,
        rejectCall: calls.reject,
      });
      assert.equal(
        result.passed,
        expected,
        `${label} executor=${fromExecutor}`,
      );
      if (!expected) {
        assert.ok(
          result.reasons.includes(
            label.startsWith("providerSessionIdHash")
              ? VERIFICATION_REASONS.REUSED_PROVIDER_SESSION_ACROSS_C04_RUNS
              : VERIFICATION_REASONS.REUSED_REQUEST_ACROSS_C04_RUNS,
          ),
          label,
        );
      }
    }
  };
  evaluate(c04Pair(), true, "missing optional IDs");
  for (const [left, right, field] of [
    [10, 10, "requestIdHash"],
    [9, 9, "requestIdHash"],
    [6, 6, "requestIdHash"],
    [12, 12, "requestIdHash"],
    [16, 10, "requestIdHash"],
    [10, 10, "providerSessionIdHash"],
  ]) {
    const pair = c04Pair();
    pair.confirm.events[left][field] = "shared";
    pair.reject.events[right][field] = "shared";
    evaluate(pair, false, `${field} ${left}/${right}`);
    const separate = c04Pair();
    separate.confirm.events[left][field] = "confirm-unique";
    separate.reject.events[right][field] = "reject-unique";
    evaluate(separate, true, `separate ${field} ${left}/${right}`);
  }
  const pair = c04Pair();
  for (const [mode, call] of Object.entries(pair)) {
    for (const event of call.events.filter((e) =>
      ["tool_call_started", "tool_call_completed"].includes(e.type),
    )) {
      event.requestIdHash = `${mode}-${event.toolCallIdHash}`;
    }
    call.events.find(
      (e) => e.toolCallIdHash === "t3" && e.type === "tool_call_started",
    ).requestIdHash = "shared-t3";
    call.events.find(
      (e) => e.toolCallIdHash === "t3" && e.type === "tool_call_completed",
    ).requestIdHash = "shared-t3";
  }
  evaluate(pair, false, "shared t3 with other tools individually correlated");
  const receiptCrossTool = c04Pair();
  receiptCrossTool.confirm.events[17].originatingRequestIdHash =
    "receipt-request";
  receiptCrossTool.reject.events[10].requestIdHash = "receipt-request";
  evaluate(
    receiptCrossTool,
    false,
    "receipt request borrowed by another call's tool",
  );
  const distinctSessions = c04Pair();
  for (const [mode, call] of Object.entries(distinctSessions)) {
    for (const event of call.events.filter((e) => e.toolCallIdHash === "t3")) {
      event.providerSessionIdHash = `provider-${mode}`;
    }
  }
  evaluate(
    distinctSessions,
    true,
    "same local tool ID in separate provider sessions",
  );
  const replay = c04Pair();
  replay.confirm.events[9].requestIdHash = "prepare-replay";
  replay.confirm.events[10].requestIdHash = "prepare-replay";
  evaluate(replay, true, "single-call tool start/completion replay");
});

test("Codex 8fea3cb: ACK ends AI authority to start even a successful rejection tool", () => {
  const handoff = {
    attemptIdHash: "attempt-1",
    strictNoRejections: true,
    expectedOutcome: "connected",
  };
  for (const [atMs, deadlineMs, expected] of [
    [70, 105, false],
    [70, 79, false],
    [91, 105, true],
  ]) {
    const pair = c04Pair();
    const call = pair.reject;
    const id = call.callIdHash;
    Object.assign(call.events[16], {
      origin: "provider_wire",
      source: "formal_api",
      authorization: "allowed",
      apiOutcome: "ok",
      status: 200,
      confirmationDecision: "reject",
    });
    const event = (type, time) => ({
      type,
      atMs: time,
      callIdHash: id,
      ...baseLease,
      ...(type === "handoff_requested" ? {} : { agentChannelIdHash: "agent" }),
    });
    call.events.push(
      {
        ...event("handoff_requested", atMs),
        callerChannelIdHash: "caller",
        deadlineMs,
      },
      event("handoff_connected", atMs + 1),
      event("handoff_media_ack", atMs + 2),
    );
    call.events.sort((a, b) => a.atMs - b.atMs);
    assert.equal(runTimeline(call.events).rejections.length, 0);
    assert.equal(
      verifyHandoffLifecycle({
        ...handoff,
        callIdHash: id,
        events: call.events,
      }).passed,
      true,
    );
    for (const fromExecutor of [false, true]) {
      const data = fromExecutor
        ? {
            ...call,
            events: undefined,
            executionResult: runTimeline(call.events),
          }
        : call;
      const input = { ...data, caseId: "VA-B01" };
      assert.equal(
        verifyC04StopPoints({ confirmCall: pair.confirm, rejectCall: data })
          .passed,
        expected,
      );
      assert.equal(
        verifyConfirmationStopPoint({ ...input, mode: "reject" }).passed,
        expected,
      );
      assert.equal(
        verifyProposalLifecycle({ ...input, expectedFinalDecision: "reject" })
          .passed,
        expected,
      );
      assert.equal(
        verifyScenarioRun({
          ...input,
          confirmation: { ...input, mode: "reject" },
          handoff,
          requireCleanTeardown: true,
        }).passed,
        expected,
      );
    }
  }
  // A successful rejection remains legal in an unanswered wait; withdrawal
  // resumes AI service, and an earlier tool can finish after an ACK.
  for (const [kind, times] of [
    ["unanswered", [70, 91, 92]],
    ["started-before-ACK", [81, 83, 84]],
  ]) {
    const pair = c04Pair();
    const call = pair.reject;
    const id = call.callIdHash;
    const requested = {
      type: "handoff_requested",
      atMs: times[0],
      callIdHash: id,
      ...baseLease,
      callerChannelIdHash: "caller",
      deadlineMs: 105,
    };
    call.events.push(requested);
    if (kind === "unanswered") {
      call.events.push({
        type: "handoff_withdrawn",
        atMs: times[1],
        callIdHash: id,
        ...baseLease,
      });
    } else {
      call.events.push(
        {
          type: "handoff_connected",
          atMs: times[1],
          callIdHash: id,
          ...baseLease,
          agentChannelIdHash: "agent",
        },
        {
          type: "handoff_media_ack",
          atMs: times[2],
          callIdHash: id,
          ...baseLease,
          agentChannelIdHash: "agent",
        },
      );
    }
    call.events.sort((a, b) => a.atMs - b.atMs);
    assert.equal(runTimeline(call.events).rejections.length, 0);
    assert.equal(
      verifyC04StopPoints({ confirmCall: pair.confirm, rejectCall: call })
        .passed,
      true,
      kind,
    );
    assert.equal(
      verifyConfirmationStopPoint({ ...call, mode: "reject", caseId: "VA-B01" })
        .passed,
      true,
      kind,
    );
  }
});

test("Codex 2c86ce6: B01 prepare in handoff wait and C04 shared correlation fail", () => {
  const handoff = {
    expectedOutcome: "withdrawn",
    attemptIdHash: "attempt-1",
    strictNoRejections: true,
  };
  const wait = (id, start, end) => [
    {
      type: "handoff_requested",
      callIdHash: id,
      atMs: start,
      ...baseLease,
      deadlineMs: 105,
    },
    { type: "handoff_withdrawn", callIdHash: id, atMs: end, ...baseLease },
  ];
  for (const mode of ["confirm", "reject"]) {
    for (const [start, end, expected] of [
      [31, 46, false],
      [31, 34, true],
    ]) {
      const pair = c04Pair();
      const call = pair[mode];
      call.events.push(...wait(call.callIdHash, start, end));
      call.events.sort((a, b) => a.atMs - b.atMs);
      const input = { ...call, mode, caseId: "VA-B01" };
      assert.equal(runTimeline(call.events).rejections.length, 0);
      for (const fromExecutor of [false, true]) {
        const data = fromExecutor
          ? {
              ...input,
              events: undefined,
              executionResult: runTimeline(call.events),
            }
          : input;
        assert.equal(verifyConfirmationStopPoint(data).passed, expected);
        assert.equal(
          verifyProposalLifecycle({ ...data, expectedFinalDecision: mode })
            .passed,
          expected,
        );
        assert.equal(
          verifyScenarioRun({
            ...data,
            confirmation: data,
            handoff,
            requireCleanTeardown: true,
          }).passed,
          expected,
        );
      }
      assert.equal(
        verifyC04StopPoints({
          confirmCall: pair.confirm,
          rejectCall: pair.reject,
        }).passed,
        expected,
      );
    }
  }
  for (const kind of ["completion", "started", "caller"]) {
    const pair = c04Pair();
    for (const call of Object.values(pair)) {
      if (kind === "caller") call.events[14].callerChannelIdHash = "leg-shared";
      else {
        call.events[14].requestIdHash = "shared";
        call.events[kind === "started" ? 15 : 16].requestIdHash = "shared";
      }
    }
    if (kind === "completion") {
      pair.confirm.events[17].originatingRequestIdHash = "shared";
      pair.confirm.events[17].requestIdHashes = ["shared"];
    }
    assert.equal(
      verifyConfirmationStopPoint({ ...pair.confirm, mode: "confirm" }).passed,
      true,
    );
    assert.equal(
      verifyConfirmationStopPoint({ ...pair.reject, mode: "reject" }).passed,
      true,
    );
    assert.equal(
      verifyC04StopPoints({
        confirmCall: pair.confirm,
        rejectCall: pair.reject,
      }).passed,
      false,
      kind,
    );
  }
  const baseline = c04Pair();
  assert.equal(
    verifyC04StopPoints({
      confirmCall: baseline.confirm,
      rejectCall: baseline.reject,
    }).passed,
    true,
  );
  const distinct = c04Pair();
  for (const [mode, call] of Object.entries(distinct)) {
    call.events[14].requestIdHash = `${mode}-only`;
    call.events[16].requestIdHash = `${mode}-only`;
  }
  distinct.confirm.events[17].originatingRequestIdHash = "confirm-only";
  distinct.confirm.events[17].requestIdHashes = ["confirm-only"];
  assert.equal(
    verifyC04StopPoints({
      confirmCall: distinct.confirm,
      rejectCall: distinct.reject,
    }).passed,
    true,
  );
});

test("Codex 5da0b65: B01 rejects mismatched completion name and misplaced proposal projections", () => {
  for (const mode of ["confirm", "reject"]) {
    const verify = (pair) => {
      const call = pair[mode];
      const input = { ...call, caseId: "VA-B01", mode };
      assert.equal(runTimeline(call.events).rejections.length, 0);
      return [
        compareExpectedTools(input).passed,
        verifyConfirmationStopPoint(input).passed,
        verifyC04StopPoints({
          confirmCall: pair.confirm,
          rejectCall: pair.reject,
        }).passed,
        verifyProposalLifecycle({ ...input, expectedFinalDecision: mode })
          .passed,
        verifyScenarioRun({
          ...input,
          confirmation: input,
          requireCleanTeardown: true,
        }).passed,
      ];
    };
    assert.deepEqual(verify(c04Pair()), [true, true, true, true, true]);
    const named = c04Pair();
    named[mode].events.find(
      (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "t5",
    ).name = "respond_to_confirmation";
    assert.deepEqual(verify(named), [true, true, true, true, true]);
    for (const badName of ["request_handoff", "resolve_location"]) {
      const pair = c04Pair();
      pair[mode].events.find(
        (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "t5",
      ).name = badName;
      assert.deepEqual(verify(pair), [false, false, false, false, false]);
    }
    for (const field of ["preparedProposal", "presentedProposal"]) {
      const projection =
        field === "preparedProposal"
          ? {
              proposalIdHash: "p",
              operationIdHash: "op-b01-1",
              effect: "create_booking",
              timingMode: "on_demand",
            }
          : { proposalIdHash: "p", proposalVersion: 1, playbackIdHash: "pb" };
      // Use the actual readback identity, not an arbitrary test-only ID.
      const pair = c04Pair();
      const rb = pair[mode].events[13];
      projection.proposalIdHash = rb.proposalIdHash;
      if (field === "presentedProposal")
        projection.playbackIdHash = rb.playbackIdHash;
      const t = pair[mode].events.find(
        (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "t5",
      );
      Object.assign(t, { apiOutcome: "ok", [field]: projection });
      assert.deepEqual(verify(pair), [false, false, false, false, false]);
      delete t[field];
      const correct = pair[mode].events[field === "preparedProposal" ? 10 : 12];
      Object.assign(correct, { apiOutcome: "ok", [field]: projection });
      assert.deepEqual(verify(pair), [true, true, true, true, true]);
    }
  }
});

test("Codex 1b1ebea: H08 ACK must precede BYE and belong to recorded session", () => {
  const take = (atMs) => [
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs,
      deadlineMs: 200,
      callerChannelIdHash: "caller",
      ...baseLease,
    },
    {
      type: "handoff_connected",
      callIdHash: "A",
      atMs: atMs + 1,
      agentChannelIdHash: "agent",
      ...baseLease,
    },
    {
      type: "handoff_media_ack",
      callIdHash: "A",
      atMs: atMs + 2,
      agentChannelIdHash: "agent",
      ...baseLease,
    },
  ];
  const opts = {
    callIdHash: "A",
    attemptIdHash: "attempt-1",
    expectedOutcome: "connected",
    strictNoRejections: true,
  };
  const check = (events, expected) => {
    for (const input of [
      { events },
      { executionResult: runTimeline(events) },
    ]) {
      const direct = verifyHandoffLifecycle({ ...opts, ...input });
      const aggregate = verifyScenarioRun({
        caseId: "VA-H08",
        callIdHash: "A",
        ...input,
        handoff: opts,
        requireCleanTeardown: true,
      });
      assert.equal(direct.passed, expected, `${direct.reasons}`);
      assert.equal(aggregate.passed, expected, `${aggregate.reasons}`);
    }
  };
  const base = [
    ...readyEvents("A"),
    ...toolPair("A", "h1", "request_handoff", 6, 7),
    ...toolPair("A", "h2", "get_handoff_status", 8, 9),
    ...take(10),
  ];
  check(
    [
      ...base,
      { type: "sip_bye", callIdHash: "A", atMs: 12 },
      { type: "teardown_complete", callIdHash: "A", atMs: 20 },
    ],
    false,
  );
  check(
    [
      ...base,
      { type: "sip_bye", callIdHash: "A", atMs: 13 },
      { type: "teardown_complete", callIdHash: "A", atMs: 20 },
    ],
    true,
  );
  const wrongSession = structuredClone(base);
  wrongSession.at(-1).workerSessionIdHash = "other";
  check(
    [
      ...wrongSession,
      { type: "sip_bye", callIdHash: "A", atMs: 13 },
      { type: "teardown_complete", callIdHash: "A", atMs: 20 },
    ],
    false,
  );
  // Without a BYE, an observed ACK remains valid offline evidence.
  assert.equal(verifyHandoffLifecycle({ ...opts, events: base }).passed, true);
});

test("Codex 1b1ebea: B01 handoff fencing, caller identity and correction response order", () => {
  const take = (id, atMs, deadlineMs) => [
    {
      type: "handoff_requested",
      callIdHash: id,
      atMs,
      deadlineMs,
      callerChannelIdHash: "caller",
      ...baseLease,
    },
    {
      type: "handoff_connected",
      callIdHash: id,
      atMs: atMs + 1,
      agentChannelIdHash: "agent",
      ...baseLease,
    },
    {
      type: "handoff_media_ack",
      callIdHash: id,
      atMs: atMs + 2,
      agentChannelIdHash: "agent",
      ...baseLease,
    },
  ];
  const check = (pair, mode, expected, handoff) => {
    const c = pair[mode];
    c.caseId = "VA-B01";
    for (const result of [
      verifyC04StopPoints({
        confirmCall: pair.confirm,
        rejectCall: pair.reject,
      }),
      verifyConfirmationStopPoint({ ...c, mode }),
      verifyScenarioRun({
        ...c,
        confirmation: { ...c, mode },
        requireCleanTeardown: true,
        ...(handoff && { handoff }),
      }),
    ])
      assert.equal(result.passed, expected, `${mode}: ${result.reasons}`);
  };
  for (const mode of ["confirm", "reject"]) {
    const id = c04Pair()[mode].callIdHash;
    if (mode === "confirm")
      for (const deadline of [79, 80, 105]) {
        const p = c04Pair();
        p[mode].events.splice(14, 0, ...take(id, 70, deadline));
        assert.equal(runTimeline(p[mode].events).rejections.length, 0);
        check(p, mode, false, {
          expectedOutcome: "connected",
          attemptIdHash: "attempt-1",
          strictNoRejections: true,
        });
      }
    const p = c04Pair();
    p[mode].events.splice(14, 0, {
      type: "handoff_withdrawn",
      callIdHash: id,
      atMs: 70,
      ...baseLease,
    });
    p[mode].events.splice(11, 0, {
      type: "handoff_requested",
      callIdHash: id,
      atMs: 48,
      deadlineMs: 105,
      ...baseLease,
    });
    check(p, mode, false, {
      expectedOutcome: "withdrawn",
      attemptIdHash: "attempt-1",
      strictNoRejections: true,
    });
    const before = c04Pair();
    before[mode].events.splice(
      11,
      0,
      {
        type: "handoff_requested",
        callIdHash: id,
        atMs: 47,
        deadlineMs: 105,
        ...baseLease,
      },
      { type: "handoff_withdrawn", callIdHash: id, atMs: 48, ...baseLease },
    );
    check(before, mode, true);
    const wrongLeg = c04Pair();
    wrongLeg[mode].events[14].callerChannelIdHash = "agent";
    wrongLeg[mode].events.splice(-2, 0, ...take(id, 96, 105));
    check(wrongLeg, mode, false, {
      expectedOutcome: "connected",
      attemptIdHash: "attempt-1",
      strictNoRejections: true,
    });
    const corrected = c04Pair();
    corrected[mode] = correctedC04(corrected[mode]);
    const e = corrected[mode].events;
    e[14].requestIdHash = "correction";
    e[15].atMs = e[16].atMs = 58;
    e[17].atMs = e[18].atMs = 59;
    e.splice(
      19,
      0,
      ...toolPair(id, "corr", "respond_to_confirmation", 60, 60, "succeeded", {
        requestIdHash: "correction",
        proposalVersion: 1,
        apiOutcome: "ok",
        confirmationDecision: "correct",
      }),
    );
    check(corrected, mode, false);
    const early = c04Pair();
    early[mode] = correctedC04(early[mode]);
    early[mode].events[14].requestIdHash = "correction";
    early[mode].events[15].atMs = early[mode].events[16].atMs = 58;
    early[mode].events[17].atMs = early[mode].events[18].atMs = 59;
    early[mode].events.splice(
      15,
      0,
      ...toolPair(id, "corr", "respond_to_confirmation", 58, 58, "succeeded", {
        requestIdHash: "correction",
        proposalVersion: 1,
        apiOutcome: "ok",
        confirmationDecision: "correct",
      }),
    );
    check(early, mode, true);
  }
});

test("Codex bd77cc7: C04 correction requires one complete response/prepare/present chain", () => {
  const check = (p, mode, expected) => {
    const c = p[mode];
    c.caseId = "VA-B01";
    for (const result of [
      verifyC04StopPoints({ confirmCall: p.confirm, rejectCall: p.reject }),
      verifyConfirmationStopPoint({ ...c, mode }),
      verifyScenarioRun({
        ...c,
        confirmation: { ...c, mode },
        requireCleanTeardown: true,
      }),
    ])
      assert.equal(result.passed, expected, `${mode}: ${result.reasons}`);
  };
  for (const mode of ["confirm", "reject"]) {
    const build = () => {
      const p = c04Pair();
      p[mode] = correctedC04(p[mode]);
      const e = p[mode].events;
      e[14].requestIdHash = "correction";
      e[15].atMs = e[16].atMs = 58;
      e[17].atMs = e[18].atMs = 59;
      e.splice(
        19,
        0,
        ...toolPair(
          p[mode].callIdHash,
          "corr",
          "respond_to_confirmation",
          60,
          60,
          "succeeded",
          {
            requestIdHash: "correction",
            proposalVersion: 1,
            apiOutcome: "ok",
            confirmationDecision: "correct",
          },
        ),
      );
      return p;
    };
    const original = build();
    check(original, mode, false);
    const retry = build();
    retry[mode].events.splice(
      21,
      0,
      ...toolPair(retry[mode].callIdHash, "retry", "prepare_booking", 60, 60),
    );
    check(retry, mode, false);
    retry[mode].events.splice(
      23,
      0,
      ...toolPair(
        retry[mode].callIdHash,
        "present-retry",
        "present_confirmation",
        60,
        60,
      ),
    );
    check(retry, mode, true);
    for (const field of [14, 20]) {
      const missing = build();
      delete missing[mode].events[field].requestIdHash;
      check(missing, mode, false);
    }
    const late = build();
    const e = late[mode].events;
    e.splice(15, 0, ...e.splice(19, 2));
    e[15].atMs = 58;
    check(late, mode, false);
    const ordered = c04Pair();
    ordered[mode] = correctedC04(ordered[mode]);
    ordered[mode].events[14].requestIdHash = "correction";
    ordered[mode].events[15].atMs = ordered[mode].events[16].atMs = 58;
    ordered[mode].events[17].atMs = ordered[mode].events[18].atMs = 59;
    ordered[mode].events.splice(
      15,
      0,
      ...toolPair(
        ordered[mode].callIdHash,
        "corr",
        "respond_to_confirmation",
        58,
        58,
        "succeeded",
        {
          requestIdHash: "correction",
          proposalVersion: 1,
          apiOutcome: "ok",
          confirmationDecision: "correct",
        },
      ),
    );
    check(ordered, mode, true);
  }
});

test("Gemini 189dd7405: B01 correction preserves on-demand, during-decision, and operation ownership", () => {
  const check = (pair, mode, expected, withProposal = false) => {
    const call = pair[mode];
    call.caseId = "VA-B01";
    const proposal = {
      caseId: "VA-B01",
      callIdHash: call.callIdHash,
      proposalIdHash: call.events.find((e) => e.type === "proposal_presented")
        ?.proposalIdHash,
      expectCorrection: true,
      expectedFinalDecision: mode,
    };
    assert.deepEqual(runTimeline(call.events).rejections, []);
    const results = [
      verifyC04StopPoints({
        confirmCall: pair.confirm,
        rejectCall: pair.reject,
      }),
      verifyConfirmationStopPoint({ ...call, mode }),
      verifyScenarioRun({
        ...call,
        confirmation: { ...call, mode },
        ...(withProposal && { proposal }),
        requireCleanTeardown: true,
      }),
    ];
    if (withProposal)
      results.push(
        verifyProposalLifecycle({ ...proposal, events: call.events }),
      );
    for (const result of results)
      assert.equal(result.passed, expected, `${mode}: ${result.reasons}`);
  };
  const build = (mode) => {
    const pair = c04Pair();
    pair[mode] = correctedC04(pair[mode]);
    const call = pair[mode];
    const e = call.events;
    e[13].atMs = 56; // v1 readback
    Object.assign(e[14], {
      atMs: 59,
      utteranceStartedMs: 57,
      utteranceEndedMs: 58,
    });
    e[19].atMs = 61; // v2 readback, after correction and new presentation
    const [started, completed] = toolPair(
      call.callIdHash,
      "corr",
      "respond_to_confirmation",
      58,
      59,
      "succeeded",
      {
        proposalVersion: 1,
        confirmationDecision: "correct",
        apiOutcome: "ok",
      },
    );
    e.splice(14, 0, started);
    e.splice(16, 0, completed);
    return pair;
  };
  for (const mode of ["confirm", "reject"]) {
    // Response starts after the recorded utterance, before the decision,
    // completes after it, then precedes prepare/present in the same call.
    const during = build(mode);
    check(during, mode, true);
    const onDemand = build(mode);
    const call = onDemand[mode];
    call.events.find(
      (e) => e.toolCallIdHash === "t3b" && e.type === "tool_call_completed",
    ).preparedProposal = {
      proposalIdHash: call.events.find((e) => e.type === "proposal_presented")
        .proposalIdHash,
      operationIdHash: "op-b01-1",
      effect: "create_booking",
      timingMode: "on_demand",
    };
    check(onDemand, mode, true, true);
    // The only prepare/present before the correction is for the real operation.
    // A later retry for another operation must not borrow that earlier chain.
    if (mode === "confirm") {
      const wrong = build(mode);
      const events = wrong[mode].events;
      const [responseStart, responseEnd] = events
        .splice(14, 1)
        .concat(events.splice(15, 1));
      responseStart.atMs = responseEnd.atMs = 60;
      events[14].atMs = 57;
      delete events[14].utteranceStartedMs;
      delete events[14].utteranceEndedMs;
      events[15].atMs = events[16].atMs = 58;
      events[17].atMs = events[18].atMs = 59;
      events.find(
        (e) => e.toolCallIdHash === "t3b" && e.type === "tool_call_completed",
      ).preparedProposal = {
        proposalIdHash: "prop-b01",
        operationIdHash: "op-b01-1",
        effect: "create_booking",
        timingMode: "on_demand",
      };
      events.splice(19, 0, responseStart, responseEnd);
      events.splice(
        21,
        0,
        ...toolPair(
          call.callIdHash,
          "retry",
          "prepare_booking",
          60,
          60,
          "succeeded",
          {
            preparedProposal: {
              proposalIdHash: "prop-b01",
              operationIdHash: "op-WRONG",
              effect: "create_booking",
              timingMode: "on_demand",
            },
          },
        ),
        ...toolPair(
          call.callIdHash,
          "present-retry",
          "present_confirmation",
          60,
          60,
        ),
      );
      check(wrong, mode, false);
      events.find(
        (e) => e.toolCallIdHash === "retry" && e.type === "tool_call_completed",
      ).preparedProposal.operationIdHash = "op-b01-1";
      check(wrong, mode, true);
      delete events.find(
        (e) => e.toolCallIdHash === "retry" && e.type === "tool_call_completed",
      ).preparedProposal;
      check(wrong, mode, true);
    }
  }
});

test("Codex bd77cc7: H08 option cannot mask recorded caller on ACK or bridge", () => {
  const opts = {
    callIdHash: "A",
    attemptIdHash: "attempt-1",
    expectedOutcome: "connected",
    callerChannelIdHash: "caller",
    strictNoRejections: true,
  };
  const base = [
    ...readyEvents("A"),
    ...toolPair("A", "h1", "request_handoff", 6, 7),
    ...toolPair("A", "h2", "get_handoff_status", 8, 9),
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs: 10,
      deadlineMs: 200,
      ...baseLease,
    },
    {
      type: "handoff_connected",
      callIdHash: "A",
      atMs: 11,
      agentChannelIdHash: "agent",
      ...baseLease,
    },
    {
      type: "handoff_media_ack",
      callIdHash: "A",
      atMs: 12,
      agentChannelIdHash: "agent",
      ...baseLease,
    },
  ];
  const check = (events, expected) => {
    const e = [
      ...events,
      { type: "sip_bye", callIdHash: "A", atMs: 13 },
      { type: "teardown_complete", callIdHash: "A", atMs: 20 },
    ];
    for (const input of [{ events: e }, { executionResult: runTimeline(e) }]) {
      const direct = verifyHandoffLifecycle({ ...opts, ...input });
      const aggregate = verifyScenarioRun({
        caseId: "VA-H08",
        callIdHash: "A",
        ...input,
        handoff: opts,
        requireCleanTeardown: true,
      });
      assert.equal(direct.passed, expected, `${direct.reasons}`);
      assert.equal(aggregate.passed, expected, `${aggregate.reasons}`);
    }
  };
  check(base, true);
  for (const index of [2, 11]) {
    const e = structuredClone(base);
    e[index].callerChannelIdHash = "agent";
    check(e, false);
  }
  const matching = structuredClone(base);
  matching[11].callerChannelIdHash = "caller";
  check(matching, true);
  const other = structuredClone(base);
  other.push({
    type: "bridge_join",
    callIdHash: "B",
    atMs: 12,
    callerChannelIdHash: "agent",
  });
  check(other, true);
});

test("Codex bd77cc7: completed present is fenced using its started tool name", () => {
  for (const mode of ["confirm", "reject"]) {
    const check = (p, expected) => {
      const c = p[mode];
      c.caseId = "VA-B01";
      for (const result of [
        verifyC04StopPoints({ confirmCall: p.confirm, rejectCall: p.reject }),
        verifyConfirmationStopPoint({ ...c, mode }),
        verifyScenarioRun({
          ...c,
          confirmation: { ...c, mode },
          handoff: {
            expectedOutcome: "withdrawn",
            attemptIdHash: "attempt-1",
            strictNoRejections: true,
          },
          requireCleanTeardown: true,
        }),
      ])
        assert.equal(result.passed, expected, `${mode}: ${result.reasons}`);
    };
    const p = c04Pair(),
      id = p[mode].callIdHash,
      e = p[mode].events;
    e.splice(14, 0, {
      type: "handoff_withdrawn",
      callIdHash: id,
      atMs: 70,
      ...baseLease,
    });
    e.splice(12, 0, {
      type: "handoff_requested",
      callIdHash: id,
      atMs: 51,
      deadlineMs: 105,
      ...baseLease,
    });
    check(p, false);
    const redundant = structuredClone(p);
    redundant[mode].events[13].name = "present_confirmation";
    check(redundant, false);
  }
});

test("Codex 3e9bdca: B01 cannot commit in handoff wait or reuse correction request", () => {
  const check = (p, mode, expected) => {
    const c = p[mode];
    c.caseId = "VA-B01";
    const outcomes = [
      verifyC04StopPoints({ confirmCall: p.confirm, rejectCall: p.reject }),
      verifyConfirmationStopPoint({ ...c, mode }),
      verifyScenarioRun({
        ...c,
        confirmation: { ...c, mode },
        requireCleanTeardown: true,
      }),
    ];
    for (const result of outcomes)
      assert.equal(result.passed, expected, `${mode}: ${result.reasons}`);
  };
  for (const mode of ["confirm", "reject"]) {
    const p = c04Pair();
    p[mode].events.splice(14, 0, {
      type: "handoff_requested",
      callIdHash: p[mode].callIdHash,
      atMs: 70,
      ...baseLease,
      deadlineMs: 105,
    });
    assert.equal(runTimeline(p[mode].events).rejections.length, 0);
    check(p, mode, mode !== "confirm");
    const otherCall = c04Pair();
    otherCall[mode].events.splice(
      5,
      0,
      ...readyEvents("other").map((event) => ({
        ...event,
        atMs: event.atMs + 4,
      })),
    );
    otherCall[mode].events.splice(
      otherCall[mode].events.findIndex(
        (event) => event.type === "confirmation_decided",
      ),
      0,
      {
        type: "handoff_requested",
        callIdHash: "other",
        atMs: 70,
        ...baseLease,
        deadlineMs: 105,
      },
    );
    assert.equal(runTimeline(otherCall[mode].events).rejections.length, 0);
    check(otherCall, mode, true);
    const after = c04Pair();
    after[mode].events.splice(-2, 0, {
      type: "handoff_requested",
      callIdHash: after[mode].callIdHash,
      atMs: 96,
      ...baseLease,
      deadlineMs: 105,
    });
    // No teardown while waiting; test the standalone verifier instead.
    assert.equal(
      verifyConfirmationStopPoint({ ...after[mode], mode }).passed,
      true,
    );
    if (mode === "confirm") {
      const lateReceipt = c04Pair();
      lateReceipt.confirm.events.splice(17, 0, {
        type: "handoff_requested",
        callIdHash: lateReceipt.confirm.callIdHash,
        atMs: 95,
        ...baseLease,
        deadlineMs: 105,
      });
      // The tool committed before the handoff; its same-ms receipt is late
      // evidence, not a newly authorized submission.
      assert.equal(
        verifyConfirmationStopPoint({ ...lateReceipt.confirm, mode }).passed,
        true,
      );
    }
    const corrected = c04Pair();
    corrected[mode] = correctedC04(corrected[mode]);
    corrected[mode].events[14].requestIdHash = corrected[
      mode
    ].events[20].requestIdHash = "same";
    corrected[mode].events.splice(
      15,
      0,
      ...toolPair(
        corrected[mode].callIdHash,
        "extra",
        "respond_to_confirmation",
        58,
        59,
      ),
    );
    check(corrected, mode, false);
    corrected[mode].events.filter(
      (e) => e.type === "confirmation_decided",
    )[1].requestIdHash = "final";
    check(corrected, mode, true);
  }
});

test("Codex 3e9bdca: H08 BYE and explicit withdrawal lease are not wait/no-answer evidence", () => {
  const h = [
    ...readyEvents("A"),
    ...toolPair("A", "h1", "request_handoff", 6, 7),
    ...toolPair("A", "h2", "get_handoff_status", 8, 9),
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs: 10,
      ...baseLease,
      deadlineMs: 200,
    },
  ];
  const check = (events, expectedOutcome, valid, clean = false) => {
    assert.equal(runTimeline(events).rejections.length, 0);
    for (const input of [
      { events },
      { executionResult: runTimeline(events) },
    ]) {
      const handoff = {
        expectedOutcome,
        attemptIdHash: "attempt-1",
        strictNoRejections: true,
      };
      for (const result of [
        verifyHandoffLifecycle({ callIdHash: "A", ...handoff, ...input }),
        verifyScenarioRun({
          caseId: "VA-H08",
          callIdHash: "A",
          tools: false,
          handoff,
          ...input,
          requireCleanTeardown: clean,
        }),
      ])
        assert.equal(
          result.passed,
          valid,
          `${expectedOutcome}: ${result.reasons}`,
        );
    }
  };
  check(h, "handoff_wait", true);
  check(
    [...h, { type: "sip_bye", callIdHash: "A", atMs: 20 }],
    "handoff_wait",
    false,
  );
  const tick = { type: "tick", atMs: 200 };
  const bye = { type: "sip_bye", callIdHash: "A", atMs: 20 };
  const teardown = { type: "teardown_complete", callIdHash: "A", atMs: 220 };
  check([...h, bye, tick, teardown], "no_answer", false, true);
  check([...h, tick, { ...bye, atMs: 210 }, teardown], "no_answer", true, true);
  const withdrawn = {
    type: "handoff_withdrawn",
    callIdHash: "A",
    atMs: 15,
    ...baseLease,
  };
  check(
    [...h, { ...withdrawn, leaseIdHash: "wrong" }, bye, teardown],
    "withdrawn",
    false,
    true,
  );
  check([...h, withdrawn, bye, teardown], "withdrawn", true, true);
  const implicit = { ...withdrawn };
  delete implicit.leaseIdHash;
  check([...h, implicit, bye, teardown], "withdrawn", true, true);
});

test("Codex e5a4030: paired and standalone B01 bind readback, utterance and present to one round", () => {
  const check = (p, mode, expected) => {
    const c = p[mode];
    c.caseId = "VA-B01";
    const pair = verifyC04StopPoints({
      confirmCall: p.confirm,
      rejectCall: p.reject,
    });
    const direct = verifyConfirmationStopPoint({ ...c, mode });
    const aggregate = verifyScenarioRun({
      ...c,
      confirmation: { ...c, mode },
      requireCleanTeardown: true,
    });
    assert.equal(
      pair[`${mode}Result`].passed,
      expected,
      JSON.stringify(pair[`${mode}Result`].reasons),
    );
    assert.equal(direct.passed, expected, JSON.stringify(direct.reasons));
    assert.equal(aggregate.passed, expected, JSON.stringify(aggregate.reasons));
  };
  for (const mode of ["confirm", "reject"]) {
    const p = c04Pair();
    check(p, mode, true);
    p[mode].events[12].requestIdHash = "current";
    p[mode].events[13].presentRequestIdHash = "early";
    p[mode].events.splice(
      9,
      0,
      ...toolPair(
        p[mode].callIdHash,
        "pre",
        "present_confirmation",
        31,
        32,
        "succeeded",
        { requestIdHash: "early" },
      ),
    );
    assert.equal(runTimeline(p[mode].events).rejections.length, 0);
    check(p, mode, false);
    p[mode].events.find(
      (e) => e.type === "proposal_presented",
    ).presentRequestIdHash = "current";
    check(p, mode, true);

    const corrected = c04Pair();
    corrected[mode] = correctedC04(corrected[mode]);
    const decisions = corrected[mode].events.filter(
      (e) => e.type === "confirmation_decided",
    );
    decisions[0].utteranceIdHash = decisions[1].utteranceIdHash = "u1";
    assert.equal(runTimeline(corrected[mode].events).rejections.length, 0);
    check(corrected, mode, false);
    decisions[1].utteranceIdHash = "u2";
    check(corrected, mode, true);

    const wrongRef = c04Pair();
    wrongRef[mode].events[13].eventRef = "evt_b02_rb";
    check(wrongRef, mode, false);
  }
});

test("Codex f573ca3: B01 requests belong to the matching tool and corrected decisions to one caller leg", () => {
  const check = (pair, mode, expected) => {
    const call = pair[mode];
    call.caseId = "VA-B01";
    const pairResult = verifyC04StopPoints({
      confirmCall: pair.confirm,
      rejectCall: pair.reject,
    });
    const direct = verifyConfirmationStopPoint({ ...call, mode });
    const aggregate = verifyScenarioRun({
      ...call,
      confirmation: { ...call, mode },
      requireCleanTeardown: true,
    });
    for (const result of [pairResult[`${mode}Result`], direct, aggregate])
      assert.equal(result.passed, expected, JSON.stringify(result.reasons));
  };
  for (const mode of ["confirm", "reject"]) {
    const original = c04Pair();
    check(original, mode, true);
    for (const mutate of [
      (e) => {
        e[6].requestIdHash = "resolve";
        e[mode === "confirm" ? 17 : 16][
          mode === "confirm" ? "originatingRequestIdHash" : "requestIdHash"
        ] = mode === "confirm" ? "resolve" : "respond";
        if (mode === "reject") e[14].requestIdHash = "other";
      },
      (e) => {
        e[6].requestIdHash = e[14].requestIdHash = "resolve";
      },
    ]) {
      const pair = c04Pair();
      mutate(pair[mode].events);
      assert.equal(runTimeline(pair[mode].events).rejections.length, 0);
      check(pair, mode, false);
    }
    const corrected = c04Pair();
    corrected[mode] = correctedC04(corrected[mode]);
    const decisions = corrected[mode].events.filter(
      (e) => e.type === "confirmation_decided",
    );
    decisions[0].callerChannelIdHash = "caller-1";
    decisions[1].callerChannelIdHash = "caller-2";
    check(corrected, mode, false);
    decisions[1].callerChannelIdHash = "caller-1";
    check(corrected, mode, true);
  }
  const matched = c04Pair();
  matched.confirm.events[16].requestIdHash =
    matched.confirm.events[17].originatingRequestIdHash = "submit";
  check(matched, "confirm", true);
});

test("Codex2 a789c014: corrected B01 versions and prepare types bind both entry points", () => {
  const check = (pair, mode, expected) => {
    const call = pair[mode];
    assert.equal(
      verifyC04StopPoints({
        confirmCall: pair.confirm,
        rejectCall: pair.reject,
      }).passed,
      expected,
    );
    assert.equal(
      verifyScenarioRun({
        caseId: "VA-B01",
        callIdHash: call.callIdHash,
        events: call.events,
        confirmation: { ...call, mode },
        requireCleanTeardown: true,
      }).passed,
      expected,
    );
  };
  for (const mode of ["confirm", "reject"]) {
    for (const timingMode of ["on_demand", "scheduled"]) {
      const pair = c04Pair();
      const call = pair[mode];
      Object.assign(call.events[10], {
        apiOutcome: "ok",
        preparedProposal: {
          proposalIdHash: call.events[13].proposalIdHash,
          operationIdHash: "op-b01-1",
          effect: "create_booking",
          timingMode,
        },
      });
      check(pair, mode, timingMode === "on_demand");
      assert.equal(
        verifyScenarioRun({
          caseId: "VA-B01",
          callIdHash: call.callIdHash,
          events: call.events,
          confirmation: { ...call, mode },
          proposal: { expectedFinalDecision: mode },
          requireCleanTeardown: true,
        }).passed,
        timingMode === "on_demand",
      );
    }
    for (const malformed of [null, false, "not-recorded", []]) {
      const pair = c04Pair();
      pair[mode] = correctedC04(pair[mode]);
      pair[mode].events[16].preparedProposal = malformed;
      check(pair, mode, false);
    }
    for (const response of [false, true]) {
      const pair = c04Pair();
      pair[mode] = correctedC04(pair[mode]);
      const call = pair[mode];
      for (const event of call.events)
        if (event.proposalVersion === 2) {
          event.proposalIdHash = "p2";
          event.proposalVersion = 1;
        }
      if (response)
        call.events.splice(
          15,
          0,
          ...toolPair(
            call.callIdHash,
            "correction-reply",
            "respond_to_confirmation",
            58,
            59,
            "succeeded",
            {
              apiOutcome: "ok",
              confirmationDecision: "correct",
              proposalVersion: 1,
            },
          ),
        );
      check(pair, mode, false);
      for (const event of call.events)
        if (event.proposalIdHash === "p2") event.proposalVersion = 2;
      check(pair, mode, true);
    }
  }
});

test("C04 corrected rounds, actual decisions, preparation and replay evidence", () => {
  const check = (mode, mutate, corrected = false) => {
    const pair = c04Pair();
    if (corrected) pair[mode] = correctedC04(pair[mode]);
    const call = pair[mode];
    mutate(call.events, call);
    assert.equal(runTimeline(call.events).rejections.length, 0);
    const direct = verifyC04StopPoints({
      confirmCall: pair.confirm,
      rejectCall: pair.reject,
    });
    const aggregate = verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: call.callIdHash,
      events: call.events,
      confirmation: { ...call, mode },
      requireCleanTeardown: true,
    });
    assert.equal(aggregate.passed, direct.passed);
    return direct.passed;
  };
  for (const mode of ["confirm", "reject"]) {
    assert.equal(
      check(mode, () => {}, true),
      true,
    );
    assert.equal(
      check(
        mode,
        (e) => {
          e[18].proposalVersion = 2;
        },
        true,
      ),
      true,
    );
    assert.equal(
      check(
        mode,
        (e, c) => {
          e.splice(
            15,
            0,
            ...toolPair(
              c.callIdHash,
              "correction-reply",
              "respond_to_confirmation",
              58,
              59,
              "succeeded",
              {
                apiOutcome: "ok",
                confirmationDecision: "correct",
                proposalVersion: 1,
              },
            ),
          );
        },
        true,
      ),
      true,
    );
    assert.equal(
      check(
        mode,
        (e, c) => {
          e.splice(
            15,
            0,
            ...toolPair(
              c.callIdHash,
              "correction-reply",
              "respond_to_confirmation",
              58,
              59,
              "succeeded",
              {
                apiOutcome: "ok",
                confirmationDecision: "confirm",
                proposalVersion: 1,
              },
            ),
          );
        },
        true,
      ),
      false,
    );
    assert.equal(
      check(
        mode,
        (e) => {
          e[14].atMs = 59;
          e.slice(15, 19).forEach((x) => {
            x.atMs = 58;
          });
          e.sort((a, b) => a.atMs - b.atMs);
        },
        true,
      ),
      false,
    );
    assert.equal(
      check(mode, (e) => {
        e[15].atMs = 60;
        e.sort((a, b) => a.atMs - b.atMs);
      }),
      false,
    );
    assert.equal(
      check(mode, (e) => {
        e[10].apiOutcome = "rejected";
      }),
      false,
    );
    assert.equal(
      check(mode, (e) => {
        e[6].apiOutcome = e[8].apiOutcome = "unavailable";
      }),
      false,
    );
    assert.equal(
      check(mode, (e) => {
        e[10].apiOutcome = "ok";
        e[10].preparedProposal = {
          proposalIdHash: "other",
          operationIdHash: "op-b01-1",
          effect: "create_booking",
          timingMode: "on_demand",
        };
      }),
      false,
    );
    if (mode === "confirm")
      assert.equal(
        check(mode, (e) => {
          e[10].apiOutcome = "ok";
          e[10].preparedProposal = {
            proposalIdHash: e[13].proposalIdHash,
            operationIdHash: "other",
            effect: "create_booking",
            timingMode: "on_demand",
          };
        }),
        false,
      );
  }
  assert.equal(
    check("confirm", (e) => {
      e[10].apiOutcome = "ok";
      e[10].preparedProposal = {
        proposalIdHash: e[13].proposalIdHash,
        operationIdHash: "op-b01-1",
        effect: "create_booking",
        timingMode: "on_demand",
      };
    }),
    true,
  );
  assert.equal(
    check("confirm", (e) => {
      e[15].atMs = 75;
      e.sort((a, b) => a.atMs - b.atMs);
      Object.assign(
        e.find(
          (x) => x.toolCallIdHash === "t5" && x.type === "tool_call_completed",
        ),
        { apiOutcome: "ok", confirmationDecision: "confirm" },
      );
    }),
    true,
  );
  assert.equal(
    check("confirm", (e, c) => {
      e.splice(
        -2,
        0,
        ...toolPair(
          c.callIdHash,
          "t6",
          "respond_to_confirmation",
          96,
          99,
          "replayed",
          {
            operationIdHash: "op-b01-1",
            apiOutcome: "ok",
            confirmationDecision: "confirm",
          },
        ),
      );
    }),
    true,
  );
  assert.equal(
    check("confirm", (e, c) => {
      e.splice(
        -2,
        0,
        ...toolPair(
          c.callIdHash,
          "t6",
          "respond_to_confirmation",
          96,
          99,
          "replayed",
          { operationIdHash: "op-b01-1", apiOutcome: "unavailable" },
        ),
      );
    }),
    false,
  );
  assert.equal(
    check("confirm", (e, c) => {
      e.splice(
        -2,
        0,
        ...toolPair(
          c.callIdHash,
          "t6",
          "respond_to_confirmation",
          96,
          99,
          "replayed",
          {
            operationIdHash: "op-b01-1",
            proposalVersion: 2,
            apiOutcome: "ok",
            confirmationDecision: "confirm",
          },
        ),
      );
    }),
    false,
  );
});

test("C04 corrected prepare and responses belong to their recorded round", () => {
  const check = (mode, mutate) => {
    const pair = c04Pair();
    pair[mode] = correctedC04(pair[mode]);
    const c = pair[mode];
    mutate(c.events, c);
    assert.equal(runTimeline(c.events).rejections.length, 0);
    const direct = verifyC04StopPoints({
      confirmCall: pair.confirm,
      rejectCall: pair.reject,
    });
    const aggregate = verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: c.callIdHash,
      events: c.events,
      confirmation: { ...c, mode },
      requireCleanTeardown: true,
    });
    assert.equal(direct.passed, aggregate.passed);
    return direct.passed;
  };
  for (const mode of ["confirm", "reject"]) {
    for (const start of [58, 60, 96])
      assert.equal(
        check(mode, (e, c) => {
          e.splice(
            -2,
            0,
            ...toolPair(
              c.callIdHash,
              "cross-round",
              "respond_to_confirmation",
              start,
              99,
              mode === "confirm" ? "replayed" : "succeeded",
              {
                ...(mode === "confirm" ? { operationIdHash: "op-b01-1" } : {}),
                apiOutcome: "ok",
                confirmationDecision: mode,
                proposalIdHash: e[19].proposalIdHash,
                proposalVersion: 2,
              },
            ),
          );
          e.sort((a, b) => a.atMs - b.atMs);
        }),
        start === 96,
      );
    for (const version of [1, 2, undefined])
      assert.equal(
        check(mode, (e) => {
          e[16].proposalIdHash =
            version === 1 ? e[13].proposalIdHash : e[19].proposalIdHash;
          e[16].proposalVersion = version;
        }),
        version !== 1,
      );
  }
});

test("C04 strict booking tools bind each accepted round and recorded outcomes", () => {
  for (const mode of ["confirm", "reject"]) {
    const check = (change) => {
      const pair = c04Pair();
      change(pair[mode].events, pair, pair[mode]);
      const call = pair[mode];
      const direct = verifyC04StopPoints({
        confirmCall: pair.confirm,
        rejectCall: pair.reject,
      });
      const aggregate = verifyScenarioRun({
        caseId: "VA-B01",
        callIdHash: call.callIdHash,
        events: call.events,
        confirmation: { ...call, mode },
        requireCleanTeardown: true,
      });
      assert.equal(aggregate.passed, direct.passed);
      return direct.passed;
    };
    assert.equal(
      check((e) => {
        e[11].atMs = e[12].atMs = 60;
      }),
      true,
    );
    assert.equal(
      check((e) => {
        e[11].atMs = e[12].atMs = 60;
        e.splice(11, 0, ...e.splice(13, 1));
      }),
      false,
    );
    assert.equal(
      check((e) => {
        e.slice(9, 13).forEach((x) => {
          x.atMs = 50;
        });
        e.splice(9, 0, ...e.splice(11, 2));
      }),
      false,
    );
    assert.equal(
      check((e, pair, call) => {
        pair[mode] = correctedC04(call);
        const corrected = pair[mode].events;
        const last = corrected.findLast(
          (event) => event.type === "proposal_presented",
        );
        Object.assign(
          corrected.find(
            (event) =>
              event.toolCallIdHash === "t4b" &&
              event.type === "tool_call_completed",
          ),
          {
            proposalIdHash: corrected[13].proposalIdHash,
            proposalVersion: 1,
            playbackIdHash: corrected[13].playbackIdHash,
            playbackGeneration: corrected[13].playbackGeneration,
          },
        );
        assert.equal(last.proposalVersion, 2);
      }),
      false,
    );
    assert.equal(
      check((e) => {
        Object.assign(e[16], {
          apiOutcome: "ok",
          confirmationDecision: mode === "confirm" ? "reject" : "confirm",
        });
      }),
      false,
    );
    assert.equal(
      check((e) => {
        Object.assign(e[16], { apiOutcome: "ok", confirmationDecision: mode });
      }),
      true,
    );
    assert.equal(
      check((e) => {
        e[12].presentedProposal = {
          proposalIdHash: e[13].proposalIdHash,
          proposalVersion: 1,
          playbackIdHash: "other",
        };
        e[12].apiOutcome = "ok";
      }),
      false,
    );
    assert.equal(
      check((e) => {
        e[12].presentedProposal = {
          proposalIdHash: e[13].proposalIdHash,
          proposalVersion: 1,
          playbackIdHash: e[13].playbackIdHash,
        };
        e[12].apiOutcome = "ok";
      }),
      true,
    );
    const nonStrict = c04Pair()[mode];
    nonStrict.events[11].atMs = nonStrict.events[12].atMs = 60;
    nonStrict.events.splice(11, 0, ...nonStrict.events.splice(13, 1));
    // Even without strict booking-tool coverage, a same-ms success AFTER
    // the readback invalidates that playback before the decision.
    assert.equal(
      verifyConfirmationStopPoint({
        ...nonStrict,
        mode,
        requireBookingTools: false,
      }).passed,
      false,
    );
  }
});

test("C04 correction rounds, tool version and final reject sequence", () => {
  const { confirm, reject } = c04Pair();
  const check = (c, r) =>
    verifyC04StopPoints({ confirmCall: c, rejectCall: r });
  assert.equal(check(confirm, reject).passed, true);
  for (const mode of ["confirm", "reject"]) {
    const original = mode === "confirm" ? confirm : reject;
    const pair = (candidate) =>
      mode === "confirm" ? check(candidate, reject) : check(confirm, candidate);
    const fresh = correctedC04(original);
    assert.equal(pair(fresh).passed, true);
    const wrongTool = structuredClone(fresh);
    Object.assign(
      wrongTool.events.find(
        (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "t5",
      ),
      {
        proposalIdHash: original.events.find(
          (e) => e.type === "proposal_presented",
        ).proposalIdHash,
        proposalVersion: 1,
      },
    );
    assert.equal(pair(wrongTool).passed, false);
    for (const atMs of [56, 60]) {
      const wrongOrder = structuredClone(fresh);
      wrongOrder.events.find((e) => e.decision === "correct").atMs = atMs;
      assert.equal(pair(wrongOrder).passed, false);
    }
    const reused = correctedC04(original, false);
    for (const e of reused.events.filter((e) => e.proposalVersion === 1))
      e.proposalIdHash = "orig";
    assert.equal(pair(reused).passed, false);
  }
  const early = correctedC04(reject);
  early.events.splice(
    15,
    0,
    ...toolPair(
      early.callIdHash,
      "x",
      "respond_to_confirmation",
      58,
      59,
      "succeeded",
      { proposalIdHash: "prop-b01-rej", proposalVersion: 1 },
    ),
  );
  assert.equal(check(confirm, early).passed, true);
  const extra = correctedC04(reject);
  extra.events.splice(
    15,
    0,
    ...toolPair(extra.callIdHash, "x", "respond_to_confirmation", 57, 58),
    ...toolPair(extra.callIdHash, "y", "prepare_booking", 58, 59),
    ...toolPair(extra.callIdHash, "z", "present_confirmation", 59, 60),
  );
  assert.equal(check(confirm, extra).passed, true);
  const noFinal = structuredClone(early);
  noFinal.events = noFinal.events.filter((e) => e.toolCallIdHash !== "t5");
  assert.equal(check(confirm, noFinal).passed, false);
});

test("late snapshot never erases rejected recorded events", () => {
  const events = [
    ...readyEvents("A"),
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs: 10,
      ...baseLease,
      deadlineMs: 200,
      callerChannelIdHash: "caller",
    },
    {
      type: "handoff_connected",
      callIdHash: "A",
      atMs: 40,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
    {
      type: "handoff_media_ack",
      callIdHash: "A",
      atMs: 80,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
  ];
  const opts = {
    callIdHash: "A",
    attemptIdHash: "attempt-1",
    expectedOutcome: "connected",
    strictNoRejections: true,
  };
  const seq = events.toSpliced(-1, 0, {
    ...events.at(-1),
    atMs: 50,
    leaseIdHash: "bad",
  });
  const reduced = runTimeline(seq);
  const tick = applyEvent(reduced.state, { type: "tick", atMs: 90 });
  assert.equal(verifyHandoffLifecycle({ ...opts, events: seq }).passed, false);
  assert.equal(
    verifyHandoffLifecycle({ ...opts, events: seq, executionResult: reduced })
      .passed,
    false,
  );
  for (const executionResult of [tick, { state: tick.state }])
    assert.equal(
      verifyHandoffLifecycle({ ...opts, events: seq, executionResult }).passed,
      false,
    );
  const b01 = buildB01ConfirmEvents("A");
  b01.splice(7, 0, { ...b01[6], atMs: 21 });
  const bTick = applyEvent(runTimeline(b01).state, { type: "tick", atMs: 130 });
  const options = {
    caseId: "VA-B01",
    callIdHash: "A",
    events: b01,
    confirmation: {
      mode: "confirm",
      requireBookingTools: true,
      requireDispatchReadback: true,
      sideEffects: { orderCount: 1, dispatchCount: 1, driverTaskCount: 1 },
    },
  };
  assert.equal(verifyScenarioRun(options).passed, false);
  assert.equal(
    verifyScenarioRun({ ...options, executionResult: bTick }).passed,
    false,
  );
});

test("C03 recorded effect requires one committed tool and receipt inside its window", async () => {
  const callIdHash = "c03-window";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const opts = {
    callIdHash,
    proposalIdHash: "p",
    expectCorrection: true,
    expectedFinalDecision: "confirm",
  };
  const first = [
    ...readyEvents(callIdHash),
    ...toolPair(callIdHash, "t1", "resolve_location", 6, 6),
    ...toolPair(callIdHash, "t2", "prepare_booking", 7, 7),
    ...toolPair(callIdHash, "t3", "present_confirmation", 8, 9),
    { type: "proposal_presented", callIdHash, atMs: 10, ...v1, expiresMs: 100 },
    {
      type: "confirmation_decided",
      callIdHash,
      atMs: 20,
      ...v1,
      decision: "correct",
    },
  ];
  const t4 = toolPair(callIdHash, "t4", "respond_to_confirmation", 21, 22);
  const second = [
    ...toolPair(callIdHash, "t5", "prepare_booking", 23, 24),
    ...toolPair(callIdHash, "t6", "present_confirmation", 25, 26),
    { type: "proposal_presented", callIdHash, atMs: 30, ...v2, expiresMs: 100 },
    {
      type: "confirmation_decided",
      callIdHash,
      atMs: 40,
      ...v2,
      decision: "confirm",
    },
    ...toolPair(
      callIdHash,
      "t7",
      "respond_to_confirmation",
      40,
      41,
      "committed",
      { operationIdHash: "op", proposalIdHash: "p", proposalVersion: 2 },
    ),
    {
      type: "receipt_committed",
      callIdHash,
      atMs: 41,
      proposalIdHash: "p",
      proposalVersion: 2,
      operationIdHash: "op",
      receiptIdHash: "rc",
    },
    { type: "sip_bye", callIdHash, atMs: 42 },
    { type: "teardown_complete", callIdHash, atMs: 43 },
  ];
  const check = (events, handoff) => {
    const lifecycle = verifyProposalLifecycle({ ...opts, events });
    const aggregate = verifyScenarioRun({
      caseId: "VA-C03",
      callIdHash,
      events,
      proposal: opts,
      ...(handoff && { handoff }),
      requireCleanTeardown: true,
    });
    assert.equal(aggregate.passed, lifecycle.passed);
    return lifecycle.passed;
  };
  const original = [...first, ...t4, ...second];
  assert.equal(check(original), true);
  // Codex 99d76bd: two prepares cannot let r2 borrow r1's post-correction chain.
  for (const kind of ["valid", "split", "bound", "omit"]) {
    const events = structuredClone(original);
    const readback = events.findLast((e) => e.type === "proposal_presented");
    const proposal = {
      proposalIdHash: readback.proposalIdHash,
      proposalVersion: readback.proposalVersion,
    };
    Object.assign(events[events.indexOf(readback) - 3], {
      apiOutcome: "ok",
      preparedProposal: {
        ...proposal,
        operationIdHash: "op",
        effect: "create_booking",
        timingMode: "scheduled",
      },
    });
    Object.assign(events[events.indexOf(readback) - 1], {
      apiOutcome: "ok",
      requestIdHash: "r1",
    });
    if (kind === "bound") readback.presentRequestIdHash = "r2";
    if (kind !== "omit")
      events.push(
        ...toolPair(callIdHash, "p0", "prepare_booking", 20, 20, "succeeded", {
          apiOutcome: "ok",
          preparedProposal: {
            ...proposal,
            operationIdHash: "op",
            effect: "create_booking",
            timingMode: "scheduled",
          },
        }),
      );
    const [start, finish] = toolPair(
      callIdHash,
      "repeat",
      "present_confirmation",
      kind === "valid" ? 27 : 21,
      28,
      "succeeded",
      {
        apiOutcome: "ok",
        requestIdHash: "r2",
        presentedProposal: {
          ...proposal,
          playbackIdHash: readback.playbackIdHash,
        },
      },
    );
    Object.assign(start, proposal);
    events.push(start, finish);
    events.sort((a, b) => a.atMs - b.atMs);
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-C03", callIdHash, ...input };
      assert.equal(
        verifyConfirmationStopPoint({
          ...o,
          mode: "confirm",
          requireBookingTools: true,
        }).passed,
        kind === "valid",
        `C03/${kind}/single`,
      );
      assert.equal(
        verifyProposalLifecycle({ ...o, ...opts }).passed,
        kind === "valid",
        `C03/${kind}/lifecycle`,
      );
      assert.equal(
        verifyScenarioRun({ ...o, proposal: opts, requireCleanTeardown: true })
          .passed,
        kind === "valid",
        `C03/${kind}/aggregate`,
      );
    }
  }
  // Codex 84b256b: a later successful presentation replaces the playback,
  // even when the prior readback and its decision still name the same version.
  for (const round of ["v1", "v2"])
    for (const kind of ["base", "later", "flat", "same", "fresh"]) {
      const events = structuredClone(original);
      const locate = round === "v1" ? "find" : "findLast";
      const readback = events[locate]((e) => e.type === "proposal_presented");
      const decision = events[locate]((e) => e.type === "confirmation_decided");
      const { proposalIdHash, proposalVersion, playbackIdHash, atMs } =
        readback;
      readback.presentRequestIdHash = "r1";
      Object.assign(events[events.indexOf(readback) - 1], {
        apiOutcome: "ok",
        requestIdHash: "r1",
        presentedProposal: { proposalIdHash, proposalVersion, playbackIdHash },
      });
      if (kind !== "base") {
        const projection = {
          proposalIdHash,
          proposalVersion,
          playbackIdHash: "pb-new",
        };
        const [start, finish] = toolPair(
          callIdHash,
          "repeat",
          "present_confirmation",
          kind === "same" ? atMs : atMs + 1,
          kind === "same" ? atMs : atMs + 2,
          "succeeded",
          {
            apiOutcome: "ok",
            requestIdHash: "r2",
            presentedProposal: projection,
          },
        );
        Object.assign(start, { proposalIdHash, proposalVersion });
        if (kind === "flat") Object.assign(finish, projection);
        events.splice(events.indexOf(readback) + 1, 0, start, finish);
        if (kind === "fresh") {
          readback.atMs = atMs + 4;
          readback.presentRequestIdHash = "r2";
          readback.playbackIdHash = decision.playbackIdHash = "pb-new";
          events.sort((a, b) => a.atMs - b.atMs);
        }
      }
      for (const input of recordedInputs(events)) {
        const options = { ...opts, caseId: "VA-C03", ...input };
        const valid = ["base", "fresh"].includes(kind);
        assert.equal(
          verifyConfirmationStopPoint({
            ...options,
            mode: "confirm",
            requireBookingTools: true,
          }).passed,
          valid,
          `${round}/${kind}`,
        );
        assert.equal(
          verifyProposalLifecycle(options).passed,
          valid,
          `${round}/${kind}`,
        );
        assert.equal(
          verifyScenarioRun({
            ...options,
            proposal: opts,
            requireCleanTeardown: true,
          }).passed,
          valid,
          `${round}/${kind}`,
        );
      }
    }
  // Codex 7f3ae5c: two successful presents before a readback cannot lend
  // the older request or its playback to the latest confirmation round.
  for (const round of ["v1", "v2"])
    for (const kind of [
      "base",
      "before",
      "same",
      "sparse",
      "mixed",
      "fresh",
      "freshSparse",
    ]) {
      const events = structuredClone(original);
      const locate = round === "v1" ? "find" : "findLast";
      const readback = events[locate]((e) => e.type === "proposal_presented");
      const decision = events[locate]((e) => e.type === "confirmation_decided");
      const { proposalIdHash, proposalVersion, playbackIdHash, atMs } =
        readback;
      const first = events[events.indexOf(readback) - 1];
      readback.presentRequestIdHash = "r1";
      Object.assign(first, {
        apiOutcome: "ok",
        requestIdHash: "r1",
        presentedProposal: { proposalIdHash, proposalVersion, playbackIdHash },
      });
      if (kind !== "base") {
        if (kind === "mixed") {
          delete first.presentedProposal;
          readback.playbackIdHash = decision.playbackIdHash = "pb-new";
        }
        const [start, end] = toolPair(
          callIdHash,
          "repeat",
          "present_confirmation",
          atMs,
          atMs,
          "succeeded",
          {
            apiOutcome: "ok",
            requestIdHash: "r2",
            ...(["sparse", "freshSparse"].includes(kind)
              ? {}
              : {
                  presentedProposal: {
                    proposalIdHash,
                    proposalVersion,
                    playbackIdHash: "pb-new",
                  },
                }),
          },
        );
        Object.assign(start, { proposalIdHash, proposalVersion });
        events.splice(events.indexOf(readback), 0, start, end);
        readback.atMs = kind === "same" ? atMs : atMs + 2;
        if (["fresh", "freshSparse"].includes(kind)) {
          readback.presentRequestIdHash = "r2";
          readback.playbackIdHash = decision.playbackIdHash = "pb-new";
        }
      }
      const valid = ["base", "fresh", "freshSparse"].includes(kind);
      for (const input of recordedInputs(events)) {
        const o = { ...opts, caseId: "VA-C03", ...input };
        assert.equal(
          verifyConfirmationStopPoint({
            ...o,
            mode: "confirm",
            requireBookingTools: true,
          }).passed,
          valid,
          `${round}/${kind}/single`,
        );
        assert.equal(
          verifyProposalLifecycle(o).passed,
          valid,
          `${round}/${kind}/lifecycle`,
        );
        assert.equal(
          verifyScenarioRun({
            ...o,
            proposal: opts,
            requireCleanTeardown: true,
          }).passed,
          valid,
          `${round}/${kind}/aggregate`,
        );
      }
    }
  // Codex cade3a1: omitted request cannot let r2 borrow r1's prepare;
  // a new present cannot reuse the earlier present's playback.
  for (const round of ["v1", "v2"])
    for (const kind of [
      "fresh",
      "sparse",
      "stale",
      "flat",
      "dup",
      "r1",
      "early",
      "bound",
      "ok",
    ]) {
      const events = structuredClone(original);
      const locate = round === "v1" ? "find" : "findLast";
      const readback = events[locate]((e) => e.type === "proposal_presented");
      const decision = events[locate]((e) => e.type === "confirmation_decided");
      const { proposalIdHash, proposalVersion, playbackIdHash, atMs } =
        readback;
      const index = events.indexOf(readback);
      const first = events[index - 1];
      const proposal = { proposalIdHash, proposalVersion };
      const early = ["early", "bound", "ok"].includes(kind);
      Object.assign(first, { requestIdHash: "r1", apiOutcome: "ok" });
      if (!early)
        Object.assign(
          first,
          kind === "flat"
            ? { playbackIdHash }
            : {
                presentedProposal: { ...proposal, playbackIdHash },
              },
        );
      if (early || ["fresh", "sparse"].includes(kind))
        readback.playbackIdHash = decision.playbackIdHash = "new";
      if (!early || kind === "bound")
        readback.presentRequestIdHash = kind === "r1" ? "r1" : "r2";
      const [start, finish] = toolPair(
        callIdHash,
        "repeat",
        "present_confirmation",
        early && kind !== "ok" ? events[index - 3].atMs - 1 : atMs,
        atMs,
        "succeeded",
        { apiOutcome: "ok", requestIdHash: "r2" },
      );
      Object.assign(start, proposal);
      if (early || ["fresh", "dup"].includes(kind))
        finish.presentedProposal = {
          ...proposal,
          playbackIdHash: readback.playbackIdHash,
        };
      readback.atMs = atMs + 2;
      events.push(start, finish);
      events.sort((a, b) => a.atMs - b.atMs);
      const valid = ["fresh", "sparse", "ok"].includes(kind);
      for (const input of recordedInputs(events)) {
        assert.equal(
          runTimeline(events).rejections.length,
          0,
          `${round}/${kind}/reducer`,
        );
        const o = { ...opts, caseId: "VA-C03", ...input };
        assert.equal(
          verifyConfirmationStopPoint({
            ...o,
            mode: "confirm",
            requireBookingTools: true,
          }).passed,
          valid,
          `${round}/${kind}/single`,
        );
        assert.equal(
          verifyProposalLifecycle(o).passed,
          valid,
          `${round}/${kind}/lifecycle`,
        );
        assert.equal(
          verifyScenarioRun({
            ...o,
            proposal: opts,
            requireCleanTeardown: true,
          }).passed,
          valid,
          `${round}/${kind}/aggregate`,
        );
      }
    }
  // Codex 3f6f402: a v1 present start cannot borrow a v2 completion/readback.
  for (const kind of [
    "omitted",
    "matching",
    "startOnly",
    "staleId",
    "staleVersion",
    "startOnlyStaleId",
    "startOnlyStaleVersion",
    "badEnd",
  ]) {
    const events = structuredClone(original);
    const [start, end] = events.filter((e) => e.toolCallIdHash === "t6");
    if (kind !== "omitted") {
      for (const e of kind.startsWith("startOnly") ? [start] : [start, end]) {
        e.proposalIdHash = "p";
        e.proposalVersion = 2;
      }
    }
    if (["staleId", "startOnlyStaleId"].includes(kind))
      start.proposalIdHash = "old-p";
    if (["staleVersion", "startOnlyStaleVersion"].includes(kind))
      start.proposalVersion = 1;
    if (kind === "badEnd") end.proposalIdHash = "old-p";
    for (const input of recordedInputs(events)) {
      const o = { ...opts, caseId: "VA-C03", ...input };
      const valid = ["omitted", "matching", "startOnly"].includes(kind);
      assert.equal(
        verifyConfirmationStopPoint({
          ...o,
          mode: "confirm",
          requireBookingTools: true,
        }).passed,
        valid,
        kind,
      );
      assert.equal(verifyProposalLifecycle(o).passed, valid, kind);
      assert.equal(
        verifyScenarioRun({
          ...o,
          proposal: opts,
          requireCleanTeardown: true,
        }).passed,
        valid,
        kind,
      );
    }
  }
  for (const variant of [
    "same-provider",
    "one-sided",
    "different-tool-session",
  ]) {
    const events = structuredClone(original);
    const [start, end] = events.filter((e) => e.toolCallIdHash === "t5");
    start.providerSessionIdHash = "wireA";
    if (variant !== "one-sided") end.providerSessionIdHash = "wireA";
    if (variant === "different-tool-session")
      events.find(
        (e) => e.toolCallIdHash === "t6" && e.type === "tool_call_started",
      ).providerSessionIdHash = "wireB";
    for (const input of [
      { events },
      { executionResult: runTimeline(events) },
    ]) {
      assert.equal(runTimeline(events).rejections.length, 0);
      assert.equal(
        verifyProposalLifecycle({ ...opts, ...input }).passed,
        true,
        variant,
      );
      assert.equal(
        compareExpectedTools({ caseId: "VA-C03", callIdHash, ...input }).passed,
        true,
        variant,
      );
    }
  }
  // Codex 79300363: a completed prepare cannot borrow another provider's
  // session or report a rejected API error while claiming success.
  for (const variant of ["provider", "error", "wire-error"]) {
    const events = structuredClone(original);
    const [start, end] = events.filter((e) => e.toolCallIdHash === "t5");
    if (variant === "provider") {
      start.providerSessionIdHash = "wireA";
      end.providerSessionIdHash = "wireB";
      start.requestIdHash = end.requestIdHash = "req";
    } else {
      end.errorCode = "RESOURCE_NOT_ACCESSIBLE";
      if (variant === "wire-error")
        Object.assign(end, {
          apiOutcome: "ok",
          status: 200,
          source: "formal_api",
          origin: "provider_wire",
          authorization: "allowed",
        });
    }
    for (const input of [
      { events },
      { executionResult: runTimeline(events) },
    ]) {
      assert.equal(runTimeline(events).rejections.length, 0);
      assert.equal(
        compareExpectedTools({ caseId: "VA-C03", callIdHash, ...input }).passed,
        false,
        variant,
      );
      assert.equal(
        verifyProposalLifecycle({ ...opts, ...input }).passed,
        false,
        variant,
      );
      assert.equal(
        verifyScenarioRun({
          caseId: "VA-C03",
          callIdHash,
          ...input,
          proposal: opts,
          requireCleanTeardown: true,
        }).passed,
        false,
        variant,
      );
    }
  }
  // Codex 2c86ce6: even if present occurs after withdrawal, the successful
  // prepare cannot have started or completed while handoff held control.
  for (const [start, end, expected] of [
    [22, 24, false],
    [21, 22, true],
  ]) {
    const events = structuredClone(original);
    events.push(
      {
        type: "handoff_requested",
        callIdHash,
        atMs: start,
        deadlineMs: 105,
        ...baseLease,
      },
      { type: "handoff_withdrawn", callIdHash, atMs: end, ...baseLease },
    );
    events.sort((a, b) => a.atMs - b.atMs);
    const handoff = {
      expectedOutcome: "withdrawn",
      attemptIdHash: "attempt-1",
      strictNoRejections: true,
    };
    assert.equal(runTimeline(events).rejections.length, 0);
    assert.equal(check(events, handoff), expected);
    assert.equal(
      verifyScenarioRun({
        caseId: "VA-C03",
        callIdHash,
        events,
        confirmation: { mode: "confirm", requireBookingTools: true },
        proposal: opts,
        handoff,
        requireCleanTeardown: true,
      }).passed,
      expected,
    );
  }
  for (const id of ["t4", "t5", "t6", "t7"]) {
    const events = structuredClone(original);
    events.find(
      (e) => e.type === "tool_call_completed" && e.toolCallIdHash === id,
    ).name = "request_handoff";
    assert.equal(runTimeline(events).rejections.length, 0);
    assert.equal(check(events), false);
    assert.equal(
      compareExpectedTools({ caseId: "VA-C03", callIdHash, events }).passed,
      false,
    );
  }
  for (const id of ["t4", "t5", "t6", "t7"]) {
    const events = structuredClone(original);
    events.find(
      (e) => e.type === "tool_call_completed" && e.toolCallIdHash === id,
    ).name = events.find(
      (e) => e.type === "tool_call_started" && e.toolCallIdHash === id,
    ).name;
    assert.equal(check(events), true);
  }
  // Codex 1b1ebea: a connected handoff fences later AI booking even after
  // its original wait deadline; withdrawing later cannot authorize a present.
  const take = (atMs, deadlineMs) => [
    {
      type: "handoff_requested",
      callIdHash,
      atMs,
      deadlineMs,
      callerChannelIdHash: "caller",
      ...baseLease,
    },
    {
      type: "handoff_connected",
      callIdHash,
      atMs: atMs + 1,
      agentChannelIdHash: "agent",
      ...baseLease,
    },
    {
      type: "handoff_media_ack",
      callIdHash,
      atMs: atMs + 2,
      agentChannelIdHash: "agent",
      ...baseLease,
    },
  ];
  for (const deadline of [39, 40, 42]) {
    const e = original.toSpliced(20, 0, ...take(35, deadline));
    assert.equal(runTimeline(e).rejections.length, 0);
    assert.equal(
      check(e, {
        expectedOutcome: "connected",
        attemptIdHash: "attempt-1",
        strictNoRejections: true,
      }),
      false,
    );
  }
  const waitingPresent = original
    .toSpliced(20, 0, {
      type: "handoff_withdrawn",
      callIdHash,
      atMs: 35,
      ...baseLease,
    })
    .toSpliced(17, 0, {
      type: "handoff_requested",
      callIdHash,
      atMs: 24,
      deadlineMs: 42,
      ...baseLease,
    });
  assert.equal(
    check(waitingPresent, {
      expectedOutcome: "withdrawn",
      attemptIdHash: "attempt-1",
      strictNoRejections: true,
    }),
    false,
  );
  // Codex bd77cc7: a present started before wait but completed during wait
  // cannot be made valid by omitting the redundant name on its completion.
  const crossing = original
    .toSpliced(20, 0, {
      type: "handoff_withdrawn",
      callIdHash,
      atMs: 35,
      ...baseLease,
    })
    .toSpliced(18, 0, {
      type: "handoff_requested",
      callIdHash,
      atMs: 25,
      deadlineMs: 42,
      ...baseLease,
    });
  assert.equal(runTimeline(crossing).rejections.length, 0);
  assert.equal(
    check(crossing, {
      expectedOutcome: "withdrawn",
      attemptIdHash: "attempt-1",
      strictNoRejections: true,
    }),
    false,
  );
  const named = structuredClone(crossing);
  named[19].name = "present_confirmation";
  assert.equal(
    check(named, {
      expectedOutcome: "withdrawn",
      attemptIdHash: "attempt-1",
      strictNoRejections: true,
    }),
    false,
  );
  // Codex 3e9bdca: correction cannot borrow v2 tools for v1, reuse a
  // decision request, or commit while a handoff wait is active.
  for (const [label, mutate] of [
    [
      "missing first prepare",
      (e) => e.filter((x) => x.toolCallIdHash !== "t2"),
    ],
    [
      "late first prepare",
      (e) =>
        e.toSpliced(
          7,
          4,
          e[9],
          e[10],
          { ...e[7], atMs: 9 },
          { ...e[8], atMs: 9, proposalIdHash: "p", proposalVersion: 1 },
        ),
    ],
    [
      "handoff before final decision",
      (e) =>
        e.toSpliced(20, 0, {
          type: "handoff_requested",
          callIdHash,
          atMs: 35,
          ...baseLease,
          deadlineMs: 42,
        }),
    ],
    [
      "reused decision request",
      (e) => {
        e[12].requestIdHash = e[20].requestIdHash = "same";
        return e;
      },
    ],
  ]) {
    const changed = mutate(structuredClone(original));
    assert.equal(runTimeline(changed).rejections.length, 0, label);
    assert.equal(check(changed), false, label);
  }
  const fresh = structuredClone(original);
  fresh[12].requestIdHash = "correction";
  fresh[20].requestIdHash = "final";
  assert.equal(check(fresh), true);
  // Codex e5a4030: independent recordings must bind the same present tool,
  // unique caller utterances and case/round readback references.
  for (const [label, mutate] of [
    [
      "early present",
      (e) => {
        e[18].requestIdHash = "current";
        e[19].presentRequestIdHash = "early";
        e.splice(
          12,
          0,
          ...toolPair(
            callIdHash,
            "pre",
            "present_confirmation",
            15,
            16,
            "succeeded",
            { requestIdHash: "early" },
          ),
        );
      },
    ],
    [
      "reused utterance",
      (e) => {
        e[12].utteranceIdHash = e[20].utteranceIdHash = "u1";
      },
    ],
    [
      "swapped readback refs",
      (e) => {
        e[11].eventRef = "evt_c03_rb2";
        e[19].eventRef = "evt_c03_rb1";
      },
    ],
  ]) {
    const e = structuredClone(original);
    mutate(e);
    assert.equal(runTimeline(e).rejections.length, 0, label);
    assert.equal(check(e), false, label);
  }
  for (const mutate of [
    (e) => {
      e[18].requestIdHash = "current";
      e[19].presentRequestIdHash = "current";
      // A successful retry before the first readback is legal; the old
      // @15–16 retry after that readback invalidated its playback.
      e.splice(
        e.findIndex((event) => event.type === "proposal_presented"),
        0,
        ...toolPair(
          callIdHash,
          "pre",
          "present_confirmation",
          9,
          9,
          "succeeded",
          { requestIdHash: "early" },
        ),
      );
    },
    (e) => {
      e[12].utteranceIdHash = "u1";
      e[20].utteranceIdHash = "u2";
    },
  ]) {
    const e = structuredClone(original);
    mutate(e);
    assert.equal(
      check(e),
      true,
      JSON.stringify(verifyProposalLifecycle({ ...opts, events: e }).reasons),
    );
  }
  // Codex #4124 d96666b: an executor stuck at the v1 readback cannot use
  // later reducer-only readbacks as proof; independent recordings still pass.
  {
    const d = createOfflineDriver("VA-C03", callIdHash, {
      verification: { proposal: opts },
    });
    for (const e of original.slice(0, -2)) d.event(e.type, e.atMs, e);
    d.observer.end();
    const result = await d.runPromise;
    assert.equal(result.execution.reason, "missing_event");
    assert.equal(result.verification.proposal.passed, false);
    assert.equal(
      verifyProposalLifecycle({
        ...opts,
        events: result.recordedEvents,
        executionResult: result.execution,
      }).passed,
      false,
    );
  }
  // A request on either half of a tool belongs to the same logical tool.
  for (const [priorIndex, effectIndex] of [
    [5, 21],
    [6, 21],
  ]) {
    const events = structuredClone(original);
    events[priorIndex].requestIdHash = events[effectIndex].requestIdHash =
      "req1";
    assert.equal(
      check(events),
      false,
      `duplicate start/completion ${priorIndex}`,
    );
  }
  for (const origin of ["req2", "req1"]) {
    const events = structuredClone(original);
    events[21].requestIdHash = "req1";
    events[23].originatingRequestIdHash = origin;
    if (origin === "req1") events[23].requestIdHashes = ["req1"];
    assert.equal(check(events), origin === "req1", `receipt ${origin}`);
  }
  for (const [label, mutate] of Object.entries([
    (events) => {
      events[10].requestIdHash = "present1";
      events[18].requestIdHash = "present2";
      events[19].presentRequestIdHash = "present1";
    },
    (events) => {
      events[19].playbackSequence = 2;
      events[20].playbackSequence = events[20].utterancePlaybackSequence = 1;
    },
    (events) => {
      events[20].expiresMs = 40;
    },
  ])) {
    const events = structuredClone(original);
    mutate(events);
    assert.equal(check(events), false, `C03 conflicting v2 readback ${label}`);
  }
  {
    const events = structuredClone(original);
    events[18].requestIdHash = events[19].presentRequestIdHash = "present2";
    events[19].playbackSequence =
      events[20].playbackSequence =
      events[20].utterancePlaybackSequence =
        2;
    events[20].expiresMs = 100;
    assert.equal(check(events), true, "matching optional v2 projections");
  }
  // Codex #4124 3cb38e5: all recorded tools share the session and unique
  // requests; reply starts after the recorded caller utterance.
  for (const mutate of [
    (e) => {
      e.find(
        (x) => x.toolCallIdHash === "t7" && x.type === "tool_call_completed",
      ).workerSessionIdHash = "other";
    },
    (e) => {
      e.find(
        (x) => x.toolCallIdHash === "t1" && x.type === "tool_call_completed",
      ).requestIdHash = "req1";
      e.find(
        (x) => x.toolCallIdHash === "t7" && x.type === "tool_call_completed",
      ).requestIdHash = "req1";
    },
    (e) => {
      e.find((x) => x.decision === "confirm").playbackEndedMs = 16;
    },
    (e) => {
      e.find((x) => x.decision === "confirm").utteranceStartedMs = 33;
      e.find((x) => x.decision === "confirm").utteranceEndedMs = 37;
      e.find(
        (x) => x.toolCallIdHash === "t7" && x.type === "tool_call_started",
      ).atMs = 31;
      e.sort((a, b) => a.atMs - b.atMs);
    },
  ]) {
    const events = structuredClone(original);
    mutate(events);
    assert.equal(runTimeline(events).rejections.length, 0);
    assert.equal(
      check(events),
      false,
      "C03 conflicting recorded tool/voice evidence",
    );
  }
  // Codex #4124 3c073cf: decision must follow completed readback, not
  // the start of playback; a non-contradictory recorded playback is valid.
  for (const [field, value] of [
    ["utteranceStartedMs", 41],
    ["playbackEndedMs", 41],
  ]) {
    const events = structuredClone(original);
    events.find((e) => e.decision === "confirm")[field] = value;
    assert.equal(check(events), false, field);
  }
  {
    const events = structuredClone(original);
    Object.assign(
      events.find((e) => e.decision === "confirm"),
      {
        playbackStartedMs: 27,
        playbackEndedMs: 30,
        utteranceStartedMs: 33,
        utteranceEndedMs: 37,
      },
    );
    assert.equal(check(events), true);
    events.find((e) => e.decision === "confirm").playbackStartedMs = 25;
    assert.equal(
      check(events),
      false,
      "playback starts before presentation completes",
    );
  }
  for (const fields of [
    { authorization: "denied", status: 403 },
    { apiOutcome: "rejected", authorization: "allowed", status: 200 },
  ]) {
    const events = structuredClone(original);
    Object.assign(
      events.find(
        (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_completed",
      ),
      fields,
    );
    assert.equal(check(events), false, JSON.stringify(fields));
  }
  {
    const events = structuredClone(original);
    const decision = events.find((e) => e.decision === "confirm");
    const commit = events.find(
      (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_completed",
    );
    const receipt = events.find((e) => e.type === "receipt_committed");
    decision.requestIdHash =
      commit.requestIdHash =
      receipt.originatingRequestIdHash =
        "req1";
    events.splice(
      -2,
      0,
      ...toolPair(
        callIdHash,
        "t8",
        "respond_to_confirmation",
        41,
        41,
        "replayed",
        { operationIdHash: "op", requestIdHash: "req1" },
      ),
    );
    assert.equal(
      check(events),
      false,
      "duplicate request without receipt list",
    );
  }
  // Codex f573ca3: a receipt or decision cannot borrow a resolve request;
  // a v1 present beginning after its readback cannot be rescued by v2.
  for (const [label, mutate] of [
    [
      "receipt borrows resolve",
      (e) => {
        e[6].requestIdHash = e[23].originatingRequestIdHash = "resolve";
      },
    ],
    [
      "decision borrows resolve",
      (e) => {
        e[6].requestIdHash = e[20].requestIdHash = "resolve";
      },
    ],
    [
      "late v1 present",
      (e) => {
        Object.assign(e[10], {
          proposalIdHash: "p",
          proposalVersion: 1,
          playbackIdHash: "pb1",
        });
        e[9].atMs = 11;
        e[10].atMs = 12;
        e.sort((a, b) => a.atMs - b.atMs);
      },
    ],
    [
      "different caller leg",
      (e) => {
        e[12].callerChannelIdHash = "caller-1";
        e[20].callerChannelIdHash = "caller-2";
      },
    ],
    [
      "invalid readback ref type",
      (e) => {
        e[11].eventRef = 42;
      },
    ],
  ]) {
    const events = structuredClone(original);
    mutate(events);
    assert.equal(runTimeline(events).rejections.length, 0, label);
    assert.equal(check(events), false, label);
  }
  const sameChannel = structuredClone(original);
  sameChannel[12].callerChannelIdHash = sameChannel[20].callerChannelIdHash =
    "caller-1";
  assert.equal(check(sameChannel), true);
  const validRequest = structuredClone(original);
  validRequest[21].requestIdHash = validRequest[23].originatingRequestIdHash =
    "submit";
  assert.equal(check(validRequest), true);
  // Codex2 a3f9d4d: final caller speech and replay requests cannot borrow
  // the previous readback or duplicate a single request in the receipt.
  for (const fields of [
    { utterancePlaybackIdHash: "pb1", utterancePlaybackGeneration: 1 },
    { utteranceStartedMs: 12, utteranceEndedMs: 16 },
    { workerSessionIdHash: "other" },
  ]) {
    const events = structuredClone(original);
    Object.assign(
      events.find((e) => e.atMs === 40 && e.decision),
      fields,
    );
    assert.equal(check(events), false, JSON.stringify(fields));
  }
  for (const fields of [
    { utterancePlaybackIdHash: "pb2", utterancePlaybackGeneration: 2 },
    { utteranceStartedMs: 33, utteranceEndedMs: 37 },
    { workerSessionIdHash: "session-1" },
  ]) {
    const events = structuredClone(original);
    Object.assign(
      events.find((e) => e.atMs === 40 && e.decision),
      fields,
    );
    assert.equal(check(events), true, JSON.stringify(fields));
  }
  {
    const events = structuredClone(original);
    const decision = events.find((e) => e.atMs === 40 && e.decision);
    const commit = events.find(
      (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_completed",
    );
    const receipt = events.find((e) => e.type === "receipt_committed");
    decision.requestIdHash =
      commit.requestIdHash =
      receipt.originatingRequestIdHash =
        "req1";
    events.splice(
      -2,
      0,
      ...toolPair(
        callIdHash,
        "t8",
        "respond_to_confirmation",
        41,
        41,
        "replayed",
        { operationIdHash: "op", requestIdHash: "req2" },
      ),
    );
    receipt.requestIdHashes = ["req1", "req2"];
    assert.equal(check(events), true);
    events.find(
      (e) => e.toolCallIdHash === "t8" && e.type === "tool_call_completed",
    ).requestIdHash = "req1";
    assert.equal(check(events), false);
  }
  // Codex2 8b230b: recorded receipt projections and replay requests.
  for (const [field, value] of [
    ["entityKind", "handoff"],
    ["durableCommitCount", 0],
    ["durableCommitCount", 2],
    ["orderTimingMode", "on_demand"],
  ]) {
    const bad = structuredClone(original);
    bad.find((e) => e.type === "receipt_committed")[field] = value;
    assert.equal(check(bad), false, field);
  }
  const c03Requests = structuredClone(original);
  c03Requests.find((e) => e.decision === "confirm").requestIdHash = "req1";
  c03Requests.find(
    (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "t7",
  ).requestIdHash = "req1";
  const c03Receipt = c03Requests.find((e) => e.type === "receipt_committed");
  c03Receipt.originatingRequestIdHash = "req1";
  c03Receipt.requestIdHashes = ["req1"];
  assert.equal(check(c03Requests), true);
  c03Receipt.requestIdHashes = ["req2"];
  assert.equal(check(c03Requests), false);
  c03Receipt.requestIdHashes = ["req1", "req3"];
  c03Requests.splice(
    -2,
    0,
    ...toolPair(
      callIdHash,
      "t8",
      "respond_to_confirmation",
      41,
      41,
      "replayed",
      { operationIdHash: "op", requestIdHash: "req2" },
    ),
  );
  assert.equal(check(c03Requests), false);
  c03Receipt.requestIdHashes = ["req1", "req2"];
  assert.equal(check(c03Requests), true);
  // Codex2 a8c3e498: link the recorded decision/receipt to the one submit.
  const c03BadOperation = structuredClone(original);
  c03BadOperation.find((e) => e.decision === "confirm").operationIdHash =
    "other";
  assert.equal(check(c03BadOperation), false);
  for (const side of ["decision", "receipt"]) {
    const seq = structuredClone(original);
    seq.find((e) => e.decision === "confirm").requestIdHash = "req1";
    seq.find(
      (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_completed",
    ).requestIdHash = "req1";
    seq.find((e) => e.type === "receipt_committed").originatingRequestIdHash =
      "req1";
    if (side === "decision")
      seq.find((e) => e.decision === "confirm").requestIdHash = "other";
    else
      seq.find((e) => e.type === "receipt_committed").originatingRequestIdHash =
        "other";
    assert.equal(check(seq), false, side);
  }
  const c03EarlyReceipt = structuredClone(original);
  const receiptIndex = c03EarlyReceipt.findIndex(
    (e) => e.type === "receipt_committed",
  );
  const receipt = c03EarlyReceipt.splice(receiptIndex, 1)[0];
  c03EarlyReceipt.splice(
    c03EarlyReceipt.findIndex((e) => e.toolCallIdHash === "t7"),
    0,
    { ...receipt, atMs: 40 },
  );
  assert.equal(runTimeline(c03EarlyReceipt).rejections.length, 0);
  assert.equal(check(c03EarlyReceipt), false);
  const c03SameInstant = structuredClone(original);
  const sameReceipt = c03SameInstant.splice(
    c03SameInstant.findIndex((e) => e.type === "receipt_committed"),
    1,
  )[0];
  c03SameInstant.splice(
    c03SameInstant.findIndex(
      (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_started",
    ) + 1,
    0,
    { ...sameReceipt, atMs: 40 },
  );
  assert.equal(check(c03SameInstant), true);
  const c03Linked = structuredClone(original);
  c03Linked.find((e) => e.decision === "confirm").requestIdHash = "req1";
  c03Linked.find((e) => e.decision === "confirm").operationIdHash = "op";
  c03Linked.find(
    (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_completed",
  ).requestIdHash = "req1";
  c03Linked.find(
    (e) => e.type === "receipt_committed",
  ).originatingRequestIdHash = "req1";
  assert.equal(check(c03Linked), true);
  // A provided projection is complete; absence of the entire projection is optional.
  for (const projection of [
    {},
    { proposalIdHash: "p", effect: "create_booking", timingMode: "scheduled" },
  ]) {
    const seq = structuredClone(original);
    Object.assign(
      seq.find((e) => e.atMs === 24),
      { apiOutcome: "ok", preparedProposal: projection },
    );
    assert.equal(check(seq), false);
  }
  // Codex2 a789c014: malformed prepare evidence must fail, never throw;
  // confirmation and proposal entry points must agree on scheduled C03.
  for (const malformed of [null, false, "not-recorded", []]) {
    const seq = structuredClone(original);
    seq.find((e) => e.atMs === 24).preparedProposal = malformed;
    assert.equal(check(seq), false);
  }
  for (const timingMode of ["scheduled", "on_demand"]) {
    const seq = structuredClone(original);
    Object.assign(
      seq.find((e) => e.atMs === 24),
      {
        apiOutcome: "ok",
        preparedProposal: {
          proposalIdHash: "p",
          operationIdHash: "op",
          effect: "create_booking",
          timingMode,
        },
      },
    );
    const aggregate = verifyScenarioRun({
      caseId: "VA-C03",
      callIdHash,
      events: seq,
      proposal: opts,
      confirmation: { mode: "confirm", requireBookingTools: true },
      requireCleanTeardown: true,
    });
    assert.equal(aggregate.passed, timingMode === "scheduled");
    assert.equal(check(seq), timingMode === "scheduled");
  }
  const explicit = structuredClone(original);
  for (const [id, decision] of [
    ["t4", "correct"],
    ["t7", "confirm"],
  ])
    Object.assign(
      explicit.find(
        (e) => e.type === "tool_call_completed" && e.toolCallIdHash === id,
      ),
      { apiOutcome: "ok", confirmationDecision: decision },
    );
  assert.equal(check(explicit), true);
  for (const [id, fields] of [
    ["t4", { apiOutcome: "ok", confirmationDecision: "confirm" }],
    ["t7", { apiOutcome: "ok", confirmationDecision: "reject" }],
  ]) {
    const bad = structuredClone(original);
    Object.assign(
      bad.find(
        (e) => e.type === "tool_call_completed" && e.toolCallIdHash === id,
      ),
      fields,
    );
    assert.equal(runTimeline(bad).rejections.length, 0);
    assert.equal(check(bad), false, id);
  }
  // A later clean presentation cannot erase an earlier accepted contradictory completion.
  for (const toolId of ["t2", "t5", "t6"]) {
    const bad = structuredClone(original);
    bad.find(
      (e) => e.type === "tool_call_completed" && e.toolCallIdHash === toolId,
    ).operationIdHash = "old-op";
    if (toolId === "t6")
      bad.splice(
        bad.findIndex((e) => e.atMs === 30),
        0,
        ...toolPair(callIdHash, "t6b", "present_confirmation", 27, 28),
      );
    assert.equal(check(bad), false, toolId);
  }
  for (const move of ["readback-first", "present-before-prepare"]) {
    const bad = structuredClone(original);
    if (move === "readback-first") {
      const i = bad.findIndex((e) => e.atMs === 30);
      bad[i - 2].atMs = bad[i - 1].atMs = 30;
      bad.splice(i - 2, 0, ...bad.splice(i, 1));
    } else {
      const pair = bad.splice(
        bad.findIndex((e) => e.toolCallIdHash === "t6"),
        2,
      );
      bad.splice(
        bad.findIndex((e) => e.toolCallIdHash === "t4"),
        0,
        ...pair.map((e) => ({ ...e, atMs: 22 })),
      );
    }
    assert.equal(check(bad), false, move);
  }
  const simultaneous = structuredClone(original);
  const i = simultaneous.findIndex((e) => e.atMs === 30);
  simultaneous[i - 2].atMs = simultaneous[i - 1].atMs = 30;
  assert.equal(check(simultaneous), true);
  const replayOnly = structuredClone(original);
  replayOnly.find(
    (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_completed",
  ).outcome = "replayed";
  assert.equal(check(replayOnly), false);
  const earlyCommit = structuredClone(original);
  earlyCommit.find(
    (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_completed",
  ).atMs = 40;
  assert.equal(check(earlyCommit), false);
  const wrongCorrection = structuredClone(original);
  Object.assign(
    wrongCorrection.find(
      (e) => e.toolCallIdHash === "t4" && e.type === "tool_call_completed",
    ),
    { operationIdHash: "old-op", proposalVersion: 1 },
  );
  assert.equal(check(wrongCorrection), false);
  const replay = structuredClone(original);
  replay.splice(
    replay.findIndex((e) => e.type === "sip_bye"),
    0,
    ...toolPair(
      callIdHash,
      "t8",
      "respond_to_confirmation",
      41,
      41,
      "replayed",
      { operationIdHash: "op", proposalIdHash: "p", proposalVersion: 2 },
    ),
  );
  assert.equal(check(replay), true);
  for (const id of ["t4", "t6", "t7"])
    assert.equal(
      check(original.filter((e) => e.toolCallIdHash !== id)),
      false,
      id,
    );
  const noOperation = structuredClone(original);
  const finalTool = noOperation.find(
    (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "t7",
  );
  finalTool.outcome = "succeeded";
  delete finalTool.operationIdHash;
  assert.equal(check(noOperation), false);
  const prematureReplay = [...original];
  prematureReplay.splice(
    -4,
    0,
    ...toolPair(
      callIdHash,
      "t8",
      "respond_to_confirmation",
      40,
      40,
      "replayed",
      { operationIdHash: "op", proposalIdHash: "p", proposalVersion: 2 },
    ),
  );
  assert.equal(check(prematureReplay), false);
  const multipleCorrections = structuredClone(original);
  const secondPresentation = multipleCorrections.find(
    (e) => e.type === "proposal_presented" && e.proposalVersion === 2,
  );
  const finalDecision = multipleCorrections.find(
    (e) => e.type === "confirmation_decided" && e.decision === "confirm",
  );
  multipleCorrections.splice(
    multipleCorrections.indexOf(finalDecision),
    0,
    { ...finalDecision, atMs: 31, decision: "correct" },
    ...toolPair(
      callIdHash,
      "t9",
      "respond_to_confirmation",
      32,
      33,
      "succeeded",
      { proposalIdHash: "p", proposalVersion: 2 },
    ),
    ...toolPair(callIdHash, "t10", "prepare_booking", 33, 34),
    ...toolPair(callIdHash, "t11", "present_confirmation", 34, 35),
    {
      ...secondPresentation,
      atMs: 36,
      proposalVersion: 3,
      playbackIdHash: "pb3",
      playbackGeneration: 3,
    },
  );
  for (const e of multipleCorrections.filter(
    (e) =>
      (e.type === "receipt_committed" ||
        e.toolCallIdHash === "t7" ||
        e === finalDecision) &&
      e.proposalVersion === 2,
  ))
    e.proposalVersion = 3;
  finalDecision.playbackIdHash = "pb3";
  finalDecision.playbackGeneration = 3;
  const withVersion = structuredClone(multipleCorrections);
  withVersion.find(
    (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "t4",
  ).proposalVersion = 1;
  assert.equal(
    check(withVersion),
    true,
    JSON.stringify(
      verifyProposalLifecycle({ ...opts, events: withVersion }).reasons,
    ),
  );
  const mismatched = structuredClone(withVersion);
  mismatched.find(
    (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "t4",
  ).proposalVersion = 3;
  assert.equal(check(mismatched), false);
  // A submit cannot start before (or at) the new readback, regardless of
  // when its completion and receipt arrive.
  for (const atMs of [27, 30]) {
    const premature = structuredClone(original);
    premature.find(
      (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_started",
    ).atMs = atMs;
    premature.sort((a, b) => a.atMs - b.atMs);
    assert.equal(runTimeline(premature).rejections.length, 0);
    assert.equal(check(premature), false);
  }
  const wrongPresent = structuredClone(original);
  Object.assign(
    wrongPresent.find(
      (e) => e.toolCallIdHash === "t6" && e.type === "tool_call_completed",
    ),
    { proposalIdHash: "p", proposalVersion: 1 },
  );
  assert.equal(check(wrongPresent), false);
  wrongPresent.find(
    (e) => e.toolCallIdHash === "t6" && e.type === "tool_call_completed",
  ).proposalVersion = 2;
  assert.equal(check(wrongPresent), true);
  const borrowedPlayback = structuredClone(original);
  Object.assign(
    borrowedPlayback.find((e) => e.atMs === 26),
    { playbackIdHash: "pb1", playbackGeneration: 1 },
  );
  assert.equal(check(borrowedPlayback), false);
  borrowedPlayback.splice(
    borrowedPlayback.findIndex((e) => e.atMs === 30) + 1,
    0,
    ...toolPair(
      callIdHash,
      "t6b",
      "present_confirmation",
      30,
      30,
      "succeeded",
      v2,
    ),
  );
  assert.equal(check(borrowedPlayback), false);
  const rejected = structuredClone(original).filter(
    (e) => e.type !== "receipt_committed",
  );
  rejected.find((e) => e.decision === "confirm").decision = "reject";
  const rejectedTool = rejected.find(
    (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_completed",
  );
  rejectedTool.outcome = "succeeded";
  delete rejectedTool.operationIdHash;
  const rejectOpts = { ...opts, expectedFinalDecision: "reject" };
  const inferred = { ...opts, expectedFinalDecision: undefined };
  assert.equal(
    verifyProposalLifecycle({ ...inferred, events: rejected }).passed,
    true,
  );
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-C03",
      callIdHash,
      events: rejected,
      proposal: inferred,
      requireCleanTeardown: true,
    }).passed,
    true,
  );
  assert.equal(check(original.filter((e) => e.toolCallIdHash !== "t7")), false);
  const missingInferred = rejected.filter((e) => e.toolCallIdHash !== "t7");
  assert.equal(
    verifyProposalLifecycle({ ...inferred, events: missingInferred }).passed,
    false,
  );
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-C03",
      callIdHash,
      events: missingInferred,
      proposal: inferred,
      requireCleanTeardown: true,
    }).passed,
    false,
  );
  assert.equal(
    verifyProposalLifecycle({ ...rejectOpts, events: rejected }).passed,
    true,
  );
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-C03",
      callIdHash,
      events: rejected,
      proposal: rejectOpts,
      requireCleanTeardown: true,
    }).passed,
    true,
  );
  rejectedTool.proposalVersion = 1;
  assert.equal(
    verifyProposalLifecycle({ ...rejectOpts, events: rejected }).passed,
    false,
  );
  // Every adjacent readback needs its own correction and complete fresh tool round.
  for (const decision of ["reject", "confirm", null]) {
    const skipped = structuredClone(multipleCorrections).filter(
      (e) => !["t9", "t10", "t11"].includes(e.toolCallIdHash),
    );
    const intermediate = skipped.find((e) => e.atMs === 31);
    if (decision) intermediate.decision = decision;
    else skipped.splice(skipped.indexOf(intermediate), 1);
    assert.equal(runTimeline(skipped).rejections.length, 0);
    assert.equal(check(skipped), false);
  }
  // A recorded version jump cannot be excused by omitting expectCorrection.
  const noCorrection = structuredClone(original).filter(
    (e) => e.decision !== "correct",
  );
  assert.equal(
    verifyProposalLifecycle({
      ...opts,
      expectCorrection: false,
      events: noCorrection,
    }).passed,
    false,
  );
  // A final rejection needs its own post-readback, post-decision response.
  const validReject = structuredClone(rejected);
  validReject.find(
    (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_completed",
  ).proposalVersion = 2;
  assert.equal(
    verifyProposalLifecycle({ ...rejectOpts, events: validReject }).passed,
    true,
  );
  for (const missing of [true, false]) {
    const bad = structuredClone(validReject).filter(
      (e) => !missing || e.toolCallIdHash !== "t7",
    );
    if (!missing) {
      bad.find(
        (e) => e.toolCallIdHash === "t7" && e.type === "tool_call_started",
      ).atMs = 27;
      bad.sort((a, b) => a.atMs - b.atMs);
    }
    assert.equal(runTimeline(bad).rejections.length, 0);
    assert.equal(
      verifyProposalLifecycle({ ...rejectOpts, events: bad }).passed,
      false,
    );
    assert.equal(
      verifyScenarioRun({
        caseId: "VA-C03",
        callIdHash,
        events: bad,
        proposal: rejectOpts,
        requireCleanTeardown: true,
      }).passed,
      false,
    );
  }
  // A response cannot borrow a later round's decision/readback, even when
  // its completion happens after the final receipt.
  for (const start of [11, 30, 41]) {
    const e = structuredClone(original);
    e.splice(
      -2,
      0,
      ...toolPair(
        callIdHash,
        "cross-round",
        "respond_to_confirmation",
        start,
        41,
        "replayed",
        {
          operationIdHash: "op",
          apiOutcome: "ok",
          confirmationDecision: "confirm",
          proposalIdHash: "p",
          proposalVersion: 2,
        },
      ),
    );
    e.sort((a, b) => a.atMs - b.atMs);
    assert.equal(check(e), start === 41, `response start ${start}`);
  }
  for (const fields of [
    { apiOutcome: "rejected" },
    {
      apiOutcome: "ok",
      preparedProposal: {
        proposalIdHash: "other",
        operationIdHash: "op",
        effect: "create_booking",
        timingMode: "scheduled",
      },
    },
    {
      apiOutcome: "ok",
      preparedProposal: {
        proposalIdHash: "p",
        operationIdHash: "other",
        effect: "create_booking",
        timingMode: "scheduled",
      },
    },
    {
      apiOutcome: "ok",
      preparedProposal: {
        proposalIdHash: "p",
        operationIdHash: "op",
        effect: "create_booking",
        timingMode: "scheduled",
      },
    },
  ]) {
    const e = structuredClone(original);
    Object.assign(
      e.find((x) => x.atMs === 24),
      fields,
    );
    assert.equal(
      check(e),
      fields.preparedProposal?.operationIdHash === "op" &&
        fields.preparedProposal?.proposalIdHash === "p",
    );
  }
  const during = structuredClone(original);
  // The response may start after speech but before the decision, completing after it.
  during.find((x) => x.atMs === 21).atMs = 19;
  Object.assign(
    during.find((x) => x.atMs === 20 && x.type === "confirmation_decided"),
    { utteranceStartedMs: 14, utteranceEndedMs: 18 },
  );
  Object.assign(
    during.find((x) => x.atMs === 22),
    {
      apiOutcome: "ok",
      confirmationDecision: "correct",
      proposalIdHash: "p",
      proposalVersion: 1,
    },
  );
  during.sort((a, b) => a.atMs - b.atMs);
  assert.equal(check(during), true);
  for (const start of [10, 19]) {
    const bad = structuredClone(during);
    bad.find(
      (x) => x.toolCallIdHash === "t4" && x.type === "tool_call_started",
    ).atMs = start;
    if (start === 19)
      bad.find((x) => x.atMs === 20 && x.type === "confirmation_decided").atMs =
        23;
    bad.sort((a, b) => a.atMs - b.atMs);
    assert.equal(check(bad), false, `correction timing ${start}`);
  }
  const changedId = structuredClone(original);
  for (const x of changedId)
    if (x.proposalVersion === 2) x.proposalIdHash = "p2";
  changedId.splice(
    changedId.findIndex((x) => x.atMs === 21),
    0,
    { ...changedId.find((x) => x.atMs === 20), atMs: 21, decision: "confirm" },
  );
  const unbound = {
    ...opts,
    proposalIdHash: undefined,
    requireStaleRejectionObserved: true,
  };
  assert.equal(
    verifyProposalLifecycle({ ...unbound, events: changedId })
      .staleAttemptsBlocked.length,
    1,
  );
  assert.equal(
    verifyProposalLifecycle({ ...unbound, events: changedId }).passed,
    true,
  );
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-C03",
      callIdHash,
      events: changedId,
      proposal: unbound,
      requireCleanTeardown: true,
    }).passed,
    true,
  );
  const unrelated = structuredClone(original);
  unrelated.splice(
    unrelated.findIndex((x) => x.atMs === 20),
    0,
    {
      ...unrelated.find((x) => x.atMs === 10),
      atMs: 11,
      proposalIdHash: "unrelated",
      playbackIdHash: "unrelated-playback",
    },
  );
  const unrelatedResult = verifyProposalLifecycle({
    ...unbound,
    events: unrelated,
  });
  assert.equal(unrelatedResult.staleAttemptsBlocked.length, 0);
  const boundPresentation = structuredClone(original);
  Object.assign(
    boundPresentation.find(
      (e) => e.toolCallIdHash === "t6" && e.type === "tool_call_completed",
    ),
    { playbackIdHash: "pb2", playbackGeneration: 2 },
  );
  assert.equal(check(boundPresentation), true);
  for (const field of [
    { operationIdHash: "old-op" },
    { playbackIdHash: "pb1", playbackGeneration: 1 },
  ]) {
    const bad = structuredClone(original);
    Object.assign(
      bad.find(
        (e) => e.toolCallIdHash === "t6" && e.type === "tool_call_completed",
      ),
      field,
    );
    assert.equal(runTimeline(bad).rejections.length, 0);
    assert.equal(check(bad), false);
  }
});

test("C04 every correction and replay must match the active round and operation", () => {
  const { confirm, reject } = c04Pair();
  const check = (events) =>
    verifyC04StopPoints({
      confirmCall: { ...correctedC04(confirm), events },
      rejectCall: reject,
    }).passed;
  const aggregate = (events) =>
    verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: confirm.callIdHash,
      events,
      confirmation: { ...confirm, mode: "confirm" },
      requireCleanTeardown: true,
    }).passed;
  const good = correctedC04(confirm).events;
  assert.equal(check(good), true);
  assert.equal(aggregate(good), true);
  for (const atMs of [60, 98]) {
    const bad = structuredClone(good);
    bad.splice(
      atMs === 60 ? 15 : -2,
      0,
      ...toolPair(
        confirm.callIdHash,
        "x",
        "respond_to_confirmation",
        atMs - 2,
        atMs,
        "succeeded",
        {
          proposalIdHash: "prop-b01",
          proposalVersion: 1,
          operationIdHash: "old-op",
        },
      ),
    );
    assert.equal(check(bad), false);
    assert.equal(aggregate(bad), false);
    if (atMs === 60) {
      const safe = structuredClone(bad);
      delete safe.find(
        (e) => e.toolCallIdHash === "x" && e.type === "tool_call_completed",
      ).operationIdHash;
      assert.equal(check(safe), true);
    }
  }
  for (const mode of ["confirm", "reject"]) {
    const call = structuredClone(mode === "confirm" ? confirm : reject);
    Object.assign(call.events[12], {
      proposalIdHash: "other",
      proposalVersion: 9,
    });
    assert.equal(runTimeline(call.events).rejections.length, 0);
    assert.equal(
      verifyC04StopPoints({
        confirmCall: mode === "confirm" ? call : confirm,
        rejectCall: mode === "reject" ? call : reject,
      }).passed,
      false,
    );
    assert.equal(
      verifyScenarioRun({
        caseId: "VA-B01",
        callIdHash: call.callIdHash,
        events: call.events,
        confirmation: { ...call, mode },
        requireCleanTeardown: true,
      }).passed,
      false,
    );
    Object.assign(call.events[12], {
      proposalIdHash: mode === "confirm" ? "prop-b01" : "prop-b01-rej",
      proposalVersion: 1,
    });
    assert.equal(
      verifyC04StopPoints({
        confirmCall: mode === "confirm" ? call : confirm,
        rejectCall: mode === "reject" ? call : reject,
      }).passed,
      true,
    );
  }
  for (const [index, outcome, version, operation] of [
    [-2, "replayed", 1, "op-b01-1"],
    [15, "succeeded", 1, "old-op"],
  ]) {
    const bad = [...good];
    bad.splice(
      index,
      0,
      ...toolPair(
        confirm.callIdHash,
        "x",
        "respond_to_confirmation",
        index === 15 ? 58 : 96,
        index === 15 ? 59 : 99,
        outcome,
        {
          operationIdHash: operation,
          proposalIdHash: "prop-b01",
          proposalVersion: version,
        },
      ),
    );
    assert.equal(check(bad), false);
    assert.equal(aggregate(bad), false);
    const safe = [...good];
    safe.splice(
      index,
      0,
      ...toolPair(
        confirm.callIdHash,
        "x",
        "respond_to_confirmation",
        index === 15 ? 58 : 96,
        index === 15 ? 59 : 99,
        outcome,
        {
          ...(index === 15 ? {} : { operationIdHash: operation }),
          proposalIdHash: "prop-b01",
          proposalVersion: index === 15 ? 1 : 2,
        },
      ),
    );
    assert.equal(check(safe), true);
    assert.equal(aggregate(safe), true);
  }
  const invalid = structuredClone(good);
  invalid.find((e) => e.decision === "correct").decision = "invalid";
  assert.equal(check(invalid), false);
  assert.equal(aggregate(invalid), false);
});

test("C04 every succeeded tool completion remains side-effect free despite a clean retry", () => {
  for (const mode of ["confirm", "reject"]) {
    for (const index of [6, 10, 12]) {
      const { confirm, reject } = c04Pair();
      const call = mode === "confirm" ? confirm : reject;
      call.events[index].operationIdHash = "old-op";
      if (index === 12)
        call.events.splice(
          13,
          0,
          ...toolPair(call.callIdHash, "t4b", "present_confirmation", 56, 57),
        );
      assert.equal(runTimeline(call.events).rejections.length, 0);
      assert.equal(
        verifyC04StopPoints({ confirmCall: confirm, rejectCall: reject })
          .passed,
        false,
      );
      assert.equal(
        verifyScenarioRun({
          caseId: "VA-B01",
          callIdHash: call.callIdHash,
          events: call.events,
          confirmation: { ...call, mode },
          requireCleanTeardown: true,
        }).passed,
        false,
      );
      delete call.events[index].operationIdHash;
      assert.equal(
        verifyC04StopPoints({ confirmCall: confirm, rejectCall: reject })
          .passed,
        true,
      );
    }
  }
});

test("C04 presentation completion is side-effect free and playback-bound", () => {
  for (const mode of ["confirm", "reject"]) {
    for (const field of [
      { operationIdHash: "old-op" },
      { playbackIdHash: "other-playback", playbackGeneration: 9 },
    ]) {
      const { confirm, reject } = c04Pair();
      const call = mode === "confirm" ? confirm : reject;
      Object.assign(call.events[12], field);
      assert.equal(runTimeline(call.events).rejections.length, 0);
      assert.equal(
        verifyC04StopPoints({ confirmCall: confirm, rejectCall: reject })
          .passed,
        false,
      );
      assert.equal(
        verifyScenarioRun({
          caseId: "VA-B01",
          callIdHash: call.callIdHash,
          events: call.events,
          confirmation: { ...call, mode },
          requireCleanTeardown: true,
        }).passed,
        false,
      );
    }
    const { confirm, reject } = c04Pair();
    const call = mode === "confirm" ? confirm : reject;
    const playback = call.events.find((e) => e.type === "proposal_presented");
    Object.assign(call.events[12], {
      playbackIdHash: playback.playbackIdHash,
      playbackGeneration: playback.playbackGeneration,
    });
    assert.equal(
      verifyC04StopPoints({ confirmCall: confirm, rejectCall: reject }).passed,
      true,
    );
  }
});

test("H08 strict mode counts a rejected ACK of the same attempt", () => {
  const events = [
    ...readyEvents("A"),
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs: 10,
      ...baseLease,
      deadlineMs: 200,
      callerChannelIdHash: "caller",
    },
    {
      type: "handoff_connected",
      callIdHash: "A",
      atMs: 40,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
    {
      type: "handoff_media_ack",
      callIdHash: "A",
      atMs: 80,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
  ];
  const opts = {
    callIdHash: "A",
    attemptIdHash: "attempt-1",
    expectedOutcome: "connected",
    strictNoRejections: true,
  };
  assert.equal(verifyHandoffLifecycle({ ...opts, events }).passed, true);
  const otherAttempt = events.toSpliced(-1, 0, {
    ...events.at(-1),
    atMs: 50,
    attemptIdHash: "attempt-2",
    leaseIdHash: "bad",
  });
  const auto = { ...opts, attemptIdHash: undefined };
  for (const input of [
    { events: otherAttempt },
    { executionResult: runTimeline(otherAttempt) },
  ]) {
    assert.equal(verifyHandoffLifecycle({ ...auto, ...input }).passed, true);
    assert.equal(
      verifyScenarioRun({
        caseId: "VA-H08",
        callIdHash: "A",
        tools: false,
        handoff: auto,
        ...input,
      }).passed,
      true,
    );
    const badLease = otherAttempt.toSpliced(-2, 1, {
      ...otherAttempt.at(-1),
      atMs: 50,
      leaseIdHash: "bad",
    });
    assert.equal(
      verifyHandoffLifecycle({ ...auto, events: badLease }).passed,
      false,
    );
  }
  const unrelated = events.toSpliced(-1, 0, {
    type: "tool_call_started",
    name: "resolve_location",
    toolCallIdHash: "t",
    atMs: 39,
    callIdHash: "A",
  });
  for (const input of [
    { events: unrelated },
    { executionResult: runTimeline(unrelated) },
  ]) {
    assert.equal(verifyHandoffLifecycle({ ...opts, ...input }).passed, true);
    assert.equal(
      verifyScenarioRun({
        caseId: "VA-H08",
        callIdHash: "A",
        tools: false,
        handoff: opts,
        ...input,
      }).passed,
      true,
    );
  }
  for (const [event, expected] of [
    [
      {
        type: "proposal_presented",
        callIdHash: "A",
        atMs: 50,
        proposalIdHash: "p",
        playbackIdHash: "pb",
        proposalVersion: 1,
        expiresMs: 50,
      },
      true,
    ],
    [{ ...events[5], atMs: 50, queueIdHash: undefined }, false],
  ]) {
    const seq = events.toSpliced(-1, 0, event);
    for (const input of [
      { events: seq },
      { executionResult: runTimeline(seq) },
    ]) {
      assert.equal(
        verifyHandoffLifecycle({ ...opts, ...input }).passed,
        expected,
      );
      assert.equal(
        verifyScenarioRun({
          caseId: "VA-H08",
          callIdHash: "A",
          tools: false,
          handoff: opts,
          ...input,
        }).passed,
        expected,
      );
    }
  }
  for (const atMs of [39, 40]) {
    const seq = events.toSpliced(-1, 0, { ...events.at(-1), atMs });
    for (const input of [
      { events: seq },
      { executionResult: runTimeline(seq) },
    ]) {
      assert.equal(verifyHandoffLifecycle({ ...opts, ...input }).passed, false);
      assert.equal(
        verifyScenarioRun({
          caseId: "VA-H08",
          callIdHash: "A",
          tools: false,
          handoff: opts,
          ...input,
        }).passed,
        false,
      );
    }
  }
});

test("F9 rejected stale receipt must occur after accepted correction in recording order", () => {
  const callIdHash = "f9-ordered";
  const v1 = {
    proposalIdHash: "p",
    proposalVersion: 1,
    playbackIdHash: "pb1",
    playbackGeneration: 1,
  };
  const v2 = {
    ...v1,
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  const events = [
    ...readyEvents(callIdHash),
    { type: "proposal_presented", callIdHash, atMs: 10, ...v1, expiresMs: 100 },
    {
      type: "confirmation_decided",
      callIdHash,
      atMs: 20,
      ...v1,
      decision: "correct",
    },
    { type: "proposal_presented", callIdHash, atMs: 30, ...v2, expiresMs: 100 },
  ];
  const afterCorrect = {
    type: "receipt_committed",
    callIdHash,
    atMs: 25,
    proposalIdHash: "p",
    proposalVersion: 1,
    operationIdHash: "op",
    receiptIdHash: "rc",
  };
  const opts = {
    callIdHash,
    proposalIdHash: "p",
    expectCorrection: true,
    requireStaleRejectionObserved: true,
  };
  for (const i of [5, 6, 7]) {
    const seq = events.toSpliced(i, 0, afterCorrect);
    for (const input of [
      { events: seq },
      { executionResult: runTimeline(seq) },
    ]) {
      const result = verifyProposalLifecycle({ ...opts, ...input });
      assert.equal(
        result.staleAttemptsBlocked.length,
        i === 7 ? 1 : 0,
        String(i),
      );
      assert.equal(result.passed, i === 7, String(i));
    }
  }
});

test("Codex2 a8c3e498: C04 pair defaults require separate full evidence", () => {
  const check = (pair) =>
    verifyC04StopPoints({ confirmCall: pair.confirm, rejectCall: pair.reject });
  const good = c04Pair();
  assert.equal(check(good).passed, true);
  for (const change of [
    (p) => {
      p.confirm.sideEffects.dispatchCount = 0;
    },
    (p) => {
      p.confirm.sideEffects.driverTaskCount = 2;
    },
    (p) => {
      delete p.confirm.sideEffects;
    },
    (p) => {
      delete p.reject.sideEffects;
    },
    (p) => {
      p.confirm.events = p.confirm.events.filter(
        (e) => !e.type.startsWith("tool_call_"),
      );
    },
    (p) => {
      p.reject.events = p.reject.events.filter(
        (e) => !e.type.startsWith("tool_call_"),
      );
    },
  ]) {
    const pair = c04Pair();
    change(pair);
    const result = check(pair);
    assert.equal(result.passed, false);
    assert.equal(
      result.confirmResult.passed && result.rejectResult.passed,
      false,
    );
    assert.equal(
      result.confirmResult.passed || result.rejectResult.passed,
      true,
    );
  }
  for (const missing of ["readback", "tools", "both"]) {
    const pair = c04Pair();
    for (const call of Object.values(pair)) {
      if (missing !== "tools") delete call.sideEffects;
      if (missing !== "readback")
        call.events = call.events.filter(
          (e) => !e.type.startsWith("tool_call_"),
        );
    }
    const result = check(pair);
    assert.equal(result.confirmResult.passed, false);
    assert.equal(result.rejectResult.passed, false);
  }
});

test("Codex2 8b230b: paired B01 rejects wrong case, tool anomalies and stale caller evidence", () => {
  const check = (pair, mode, variant = "good") => {
    for (const call of Object.values(pair)) {
      call.caseId ??= "VA-B01";
      if (variant !== "false-flags") {
        delete call.requireBookingTools;
        delete call.requireDispatchReadback;
      }
    }
    const c = pair[mode];
    const dual = verifyC04StopPoints({
      confirmCall: pair.confirm,
      rejectCall: pair.reject,
    });
    const aggregate = verifyScenarioRun({
      ...c,
      confirmation: {
        mode,
        sideEffects: c.sideEffects,
        requireBookingTools: true,
        requireDispatchReadback: true,
      },
    });
    if (c.caseId === "VA-B01" && c.events[13]?.eventRef === "evt_b01_rb")
      assert.equal(
        dual[`${mode}Result`].passed,
        aggregate.passed,
        `${mode}: ${variant} aggregate`,
      );
    return dual[`${mode}Result`].passed;
  };
  const sharedSession = c04Pair();
  sharedSession.reject.events[4].sessionIdHash = "session-1";
  assert.equal(
    verifyC04StopPoints({
      confirmCall: sharedSession.confirm,
      rejectCall: sharedSession.reject,
    }).reasons.includes(VERIFICATION_REASONS.REUSED_SESSION_ACROSS_C04_RUNS),
    true,
  );
  for (const mode of ["confirm", "reject"]) {
    assert.equal(check(c04Pair(), mode), true);
    const explicitFalse = c04Pair();
    explicitFalse[mode].requireBookingTools = false;
    explicitFalse[mode].requireDispatchReadback = false;
    assert.equal(check(explicitFalse, mode, "false-flags"), true);
    for (const missing of ["tools", "sideEffects"]) {
      const falseFlags = c04Pair();
      falseFlags[mode].requireBookingTools = false;
      falseFlags[mode].requireDispatchReadback = false;
      if (missing === "tools")
        falseFlags[mode].events = falseFlags[mode].events.filter(
          (e) => !e.type.startsWith("tool_call_"),
        );
      else delete falseFlags[mode].sideEffects;
      assert.equal(check(falseFlags, mode, "false-flags"), false, missing);
    }
    for (const variant of [
      "failed",
      "unexpected",
      "open",
      "case",
      "eventRef",
      "utterancePlayback",
      "utteranceTime",
      "decisionSession",
      "responseSession",
    ]) {
      const pair = c04Pair();
      const c = pair[mode];
      const e = c.events;
      if (variant === "failed")
        e.splice(
          -2,
          0,
          ...toolPair(
            c.callIdHash,
            "x",
            "respond_to_confirmation",
            96,
            99,
            "failed",
            { errorCode: "RESOURCE_NOT_ACCESSIBLE" },
          ),
        );
      if (variant === "unexpected")
        e.splice(-2, 0, ...toolPair(c.callIdHash, "x", "unknown_tool", 96, 99));
      if (variant === "open")
        e.splice(
          -2,
          0,
          toolPair(c.callIdHash, "x", "respond_to_confirmation", 96, 99)[0],
        );
      if (variant === "case") {
        c.caseId = "VA-B02";
        e[13].eventRef = "evt_b02_rb";
        Object.assign(e[10], {
          apiOutcome: "ok",
          preparedProposal: {
            proposalIdHash: e[13].proposalIdHash,
            operationIdHash: "op-b01-1",
            effect: "create_booking",
            timingMode: "scheduled",
          },
        });
      }
      if (variant === "case") {
        assert.equal(
          verifyScenarioRun({
            caseId: "VA-B02",
            callIdHash: c.callIdHash,
            events: e,
            confirmation: {
              mode,
              requireBookingTools: true,
              requireDispatchReadback: true,
              sideEffects: c.sideEffects,
            },
            requireCleanTeardown: true,
          }).passed,
          true,
          `${mode}: scheduled single-call B02 remains valid`,
        );
      }
      if (variant === "eventRef") e[13].eventRef = "evt_b02_rb";
      if (variant === "utterancePlayback")
        Object.assign(e[14], {
          utterancePlaybackIdHash: "prior-pb",
          utterancePlaybackGeneration: 2,
        });
      if (variant === "utteranceTime")
        Object.assign(e[14], {
          playbackEndedMs: 60,
          utteranceStartedMs: 48,
          utteranceEndedMs: 54,
        });
      if (variant === "decisionSession") e[14].workerSessionIdHash = "other";
      if (variant === "responseSession") e[16].workerSessionIdHash = "other";
      if (variant !== "open")
        assert.equal(
          runTimeline(e).rejections.length,
          0,
          `${mode}: ${variant} reducer`,
        );
      assert.equal(check(pair, mode, variant), false, `${mode}: ${variant}`);
    }
  }
});

test("Codex2 8b230b: B01 receipt projection and replay requests", () => {
  const check = (pair) => {
    const dual = verifyC04StopPoints({
      confirmCall: pair.confirm,
      rejectCall: pair.reject,
    });
    const c = pair.confirm;
    const aggregate = verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: c.callIdHash,
      events: c.events,
      confirmation: { ...c, mode: "confirm" },
      requireCleanTeardown: true,
    });
    assert.equal(dual.confirmResult.passed, aggregate.passed);
    return dual.confirmResult.passed;
  };
  assert.equal(check(c04Pair()), true);
  for (const [field, value] of [
    ["entityKind", "handoff"],
    ["durableCommitCount", 0],
    ["durableCommitCount", 2],
    ["orderTimingMode", "scheduled"],
  ]) {
    const pair = c04Pair();
    pair.confirm.events[17][field] = value;
    assert.equal(check(pair), false, field);
  }
  const pair = c04Pair();
  const e = pair.confirm.events;
  e[14].requestIdHash = "req1";
  e[16].requestIdHash = "req1";
  e[17].originatingRequestIdHash = "req1";
  e[17].requestIdHashes = ["req1"];
  assert.equal(check(pair), true);
  e[17].requestIdHashes = ["req2"];
  assert.equal(check(pair), false);
  e.splice(
    -2,
    0,
    ...toolPair(
      pair.confirm.callIdHash,
      "t6",
      "respond_to_confirmation",
      96,
      99,
      "replayed",
      { operationIdHash: "op-b01-1", requestIdHash: "req2" },
    ),
  );
  e[17].requestIdHashes = ["req1", "req3"];
  assert.equal(check(pair), false);
  e[17].requestIdHashes = ["req1", "req2"];
  assert.equal(check(pair), true);
});

test("Codex2 a3f9d4d: B01 paired caller speech, source, API and request evidence", async () => {
  const check = (pair, mode) => {
    for (const call of Object.values(pair)) {
      call.caseId = "VA-B01";
      delete call.requireBookingTools;
      delete call.requireDispatchReadback;
    }
    const c = pair[mode];
    const dual = verifyC04StopPoints({
      confirmCall: pair.confirm,
      rejectCall: pair.reject,
    });
    const aggregate = verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: c.callIdHash,
      events: c.events,
      executionResult: c.executionResult,
      confirmation: { ...c, mode },
      requireCleanTeardown: !c.executionResult,
    });
    assert.equal(aggregate.passed, dual[`${mode}Result`].passed);
    return aggregate.passed;
  };
  for (const mode of ["confirm", "reject"]) {
    assert.equal(check(c04Pair(), mode), true);
    const recorded = c04Pair();
    Object.assign(recorded[mode].events[14], {
      playbackSequence: 10,
      utterancePlaybackSequence: 10,
      playbackStartedMs: 56,
      playbackEndedMs: 60,
      utteranceStartedMs: 68,
      utteranceEndedMs: 74,
      playbackCompletion: "caller_leg_audible",
      echoAssessment: "checked_non_echo",
      source: "caller_leg_inbound_rtp",
    });
    Object.assign(recorded[mode].events[16], {
      source: "formal_api",
      origin: "provider_wire",
      authorization: "allowed",
      status: 200,
    });
    assert.equal(check(recorded, mode), true);
    for (const fields of [
      { playbackSequence: 11, utterancePlaybackSequence: 10 },
      { utteranceStartedMs: 74, utteranceEndedMs: 74 },
      { playbackStartedMs: 65, playbackEndedMs: 60 },
      { playbackCompletion: "cancelled" },
      { echoAssessment: "echo" },
      { source: "text_injection" },
    ]) {
      const pair = c04Pair();
      Object.assign(pair[mode].events[14], fields);
      assert.equal(
        check(pair, mode),
        false,
        `${mode}: ${JSON.stringify(fields)}`,
      );
    }
    for (const fields of [
      { source: "harness" },
      { origin: "harness" },
      { authorization: "denied", status: 403 },
    ]) {
      const pair = c04Pair();
      Object.assign(pair[mode].events[16], fields);
      assert.equal(
        check(pair, mode),
        false,
        `${mode}: ${JSON.stringify(fields)}`,
      );
    }
    const pair = c04Pair();
    const c = pair[mode];
    const d = createOfflineDriver("VA-B01", c.callIdHash, {
      verification: { confirmation: { ...c, mode } },
    });
    for (const e of c.events.slice(0, -2)) d.event(e.type, e.atMs, e);
    d.observer.end();
    const r = await d.runPromise;
    assert.equal(r.execution.reason, "missing_event");
    assert.equal(r.execution.commands.length, 0);
    assert.equal(r.verification.passed, false);
    c.events = r.recordedEvents;
    c.executionResult = r.execution;
    assert.equal(check(pair, mode), false);
  }
  const replay = c04Pair();
  const c = replay.confirm;
  const e = c.events;
  e[14].requestIdHash =
    e[16].requestIdHash =
    e[17].originatingRequestIdHash =
      "req1";
  e.splice(
    -2,
    0,
    ...toolPair(
      c.callIdHash,
      "t6",
      "respond_to_confirmation",
      96,
      99,
      "replayed",
      { operationIdHash: "op-b01-1", requestIdHash: "req2" },
    ),
  );
  e[17].requestIdHashes = ["req1", "req2"];
  assert.equal(check(replay, "confirm"), true);
  e.find(
    (x) => x.toolCallIdHash === "t6" && x.type === "tool_call_completed",
  ).requestIdHash = "req1";
  assert.equal(check(replay, "confirm"), false);
});

test("Codex2 a8c3e498: B01 operation, request and source-order receipt binding", () => {
  const check = (pair) => {
    const dual = verifyC04StopPoints({
      confirmCall: pair.confirm,
      rejectCall: pair.reject,
    });
    const call = pair.confirm;
    const aggregate = verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: call.callIdHash,
      events: call.events,
      confirmation: { ...call, mode: "confirm" },
      requireCleanTeardown: true,
    });
    assert.equal(aggregate.passed, dual.confirmResult.passed);
    return dual.confirmResult.passed;
  };
  assert.equal(check(c04Pair()), true);
  const operation = c04Pair();
  operation.confirm.events.find(
    (e) => e.decision === "confirm",
  ).operationIdHash = "other";
  assert.equal(check(operation), false);
  for (const side of ["decision", "receipt"]) {
    const pair = c04Pair();
    const e = pair.confirm.events;
    e.find((x) => x.decision === "confirm").requestIdHash = "req1";
    e.find(
      (x) => x.toolCallIdHash === "t5" && x.type === "tool_call_completed",
    ).requestIdHash = "req1";
    e.find((x) => x.type === "receipt_committed").originatingRequestIdHash =
      "req1";
    assert.equal(check(pair), true);
    if (side === "decision")
      e.find((x) => x.decision === "confirm").requestIdHash = "other";
    else
      e.find((x) => x.type === "receipt_committed").originatingRequestIdHash =
        "other";
    assert.equal(check(pair), false, side);
  }
  const early = c04Pair();
  const e = early.confirm.events;
  const receipt = e.splice(
    e.findIndex((x) => x.type === "receipt_committed"),
    1,
  )[0];
  e.splice(
    e.findIndex((x) => x.toolCallIdHash === "t5"),
    0,
    { ...receipt, atMs: 82 },
  );
  assert.equal(runTimeline(e).rejections.length, 0);
  assert.equal(check(early), false);
  const sameInstant = c04Pair();
  const seq = sameInstant.confirm.events;
  const sameReceipt = seq.splice(
    seq.findIndex((x) => x.type === "receipt_committed"),
    1,
  )[0];
  seq.splice(
    seq.findIndex(
      (x) => x.toolCallIdHash === "t5" && x.type === "tool_call_started",
    ) + 1,
    0,
    { ...sameReceipt, atMs: 82 },
  );
  assert.equal(check(sameInstant), true);
  for (const projection of [
    {},
    {
      proposalIdHash: "prop-b01",
      effect: "create_booking",
      timingMode: "on_demand",
    },
  ]) {
    const pair = c04Pair();
    Object.assign(pair.confirm.events[10], {
      apiOutcome: "ok",
      preparedProposal: projection,
    });
    assert.equal(check(pair), false);
  }
  for (const timingMode of ["scheduled", "on_demand"]) {
    const pair = c04Pair();
    const call = pair.confirm;
    call.events.forEach((x) => {
      x.caseId = "VA-B02";
    });
    call.events[13].eventRef = "evt_b02_rb";
    Object.assign(call.events[10], {
      apiOutcome: "ok",
      preparedProposal: {
        proposalIdHash: "prop-b01",
        operationIdHash: "op-b01-1",
        effect: "create_booking",
        timingMode,
      },
    });
    const actual = verifyScenarioRun({
      caseId: "VA-B02",
      callIdHash: call.callIdHash,
      events: call.events,
      confirmation: { ...call, mode: "confirm", requireBookingTools: true },
      proposal: { expectedFinalDecision: "confirm" },
      requireCleanTeardown: true,
    });
    assert.equal(actual.passed, timingMode === "scheduled");
  }
});

test("Codex2 a8c3e498: VA-C04 playback command belongs to the same live session", async () => {
  const d = createOfflineDriver("VA-C04", "B", { direct: true });
  d.ready();
  d.audio(1160, "utt_c04_01", {
    phase: "playing",
    eventRef: "evt_c04_rb_start",
    startedAtMs: 10,
  });
  const execution = await d.runPromise;
  assert.equal(execution.commands.length, 1);
  const callIdHash = "A";
  const events = [
    ...readyEvents(callIdHash),
    ...toolPair(callIdHash, "x", "prepare_booking", 6, 7),
    ...toolPair(callIdHash, "y", "present_confirmation", 8, 9),
    { type: "sip_bye", callIdHash, atMs: 1200 },
    { type: "teardown_complete", callIdHash, atMs: 1201 },
  ];
  const confirmation = {
    mode: "barge_in_before_proposal",
    expectedBargeInOffsetMs: 1150,
    sideEffects: { orderCount: 0, dispatchCount: 0, driverTaskCount: 0 },
  };
  const check = (commands) => {
    const input = {
      caseId: "VA-C04",
      callIdHash,
      events,
      executionResult: { commands },
      confirmation,
    };
    assert.equal(
      verifyScenarioRun({ ...input, requireCleanTeardown: true }).passed,
      verifyConfirmationStopPoint({ ...input, ...confirmation }).passed,
    );
    return verifyConfirmationStopPoint({ ...input, ...confirmation }).passed;
  };
  assert.equal(check(execution.commands), false);
  const withoutOffset = { ...confirmation };
  delete withoutOffset.expectedBargeInOffsetMs;
  const noPlayback = createOfflineDriver("VA-C04", "A", {
    verification: { confirmation: withoutOffset },
  });
  noPlayback.ready();
  for (const e of events.slice(5, 9)) noPlayback.event(e.type, e.atMs, e);
  noPlayback.observer.end();
  const offline = await noPlayback.runPromise;
  assert.equal(offline.execution.reason, "missing_event");
  assert.equal(offline.execution.commands.length, 0);
  assert.equal(offline.verification.passed, false);
  assert.equal(
    verifyConfirmationStopPoint({
      caseId: "VA-C04",
      callIdHash,
      events,
      executionResult: { commands: [] },
      ...withoutOffset,
    }).passed,
    false,
  );
  assert.equal(
    verifyScenarioRun({
      caseId: "VA-C04",
      callIdHash,
      events,
      executionResult: { commands: [] },
      confirmation: withoutOffset,
      requireCleanTeardown: true,
    }).passed,
    false,
  );
  const early = {
    ...execution.commands[0],
    callIdHash,
    sessionIdHash: "session-1",
    atMs: 5,
  };
  assert.equal(check([early]), false);
  for (const field of ["callIdHash", "sessionIdHash", "case_id", "atMs"]) {
    const command = structuredClone(execution.commands[0]);
    Object.assign(command, {
      callIdHash: callIdHash,
      sessionIdHash: "session-1",
      case_id: "VA-C04",
      atMs: 1160,
    });
    command[field] = field === "atMs" ? 1300 : "other";
    assert.equal(check([command]), false, field);
  }
  const command = {
    ...execution.commands[0],
    callIdHash,
    sessionIdHash: "session-1",
  };
  assert.equal(check([command]), true);
  assert.equal(
    verifyConfirmationStopPoint({
      caseId: "VA-C04",
      callIdHash,
      events,
      executionResult: { commands: [command] },
      ...withoutOffset,
    }).passed,
    true,
  );
  assert.equal(check([]), false);
});

test("Codex 3c073cf: B01 stop, voice timing, injected receipt and tool contradictions", async () => {
  const check = (pair, mode) => {
    const c = pair[mode];
    const dual = verifyC04StopPoints({
      confirmCall: pair.confirm,
      rejectCall: pair.reject,
    });
    const aggregate = verifyScenarioRun({
      caseId: "VA-B01",
      callIdHash: c.callIdHash,
      events: c.events,
      executionResult: c.executionResult,
      confirmation: { ...c, mode },
      requireCleanTeardown: true,
    });
    assert.equal(dual[mode + "Result"].passed, aggregate.passed, mode);
    return aggregate.passed;
  };
  for (const mode of ["confirm", "reject"]) {
    assert.equal(check(c04Pair(), mode), true);
    for (const stop of ["end", "bye", "expire", "error", "late"]) {
      const pair = c04Pair();
      const c = pair[mode];
      c.caseId = "VA-B01";
      const d = createOfflineDriver("VA-B01", c.callIdHash, {
        verification: { confirmation: { ...c, mode } },
      });
      for (const e of c.events.slice(0, -2)) d.event(e.type, e.atMs, e);
      if (stop === "end") d.observer.end();
      else if (stop === "bye") d.event("sip_bye", 110);
      else if (stop === "expire") d.expire();
      else if (stop === "error") d.observer.error();
      else {
        d.audio(100, "utt_b01_01");
        d.observer.end();
      }
      const result = await d.runPromise;
      c.events = result.recordedEvents;
      c.executionResult = result.execution;
      assert.equal(
        result.verification.passed,
        false,
        `${mode} ${stop} wrapper`,
      );
      assert.equal(check(pair, mode), false, `${mode} ${stop} dual`);
    }
    {
      const pair = c04Pair();
      const c = pair[mode];
      c.caseId = "VA-B01";
      const d = createOfflineDriver("VA-B01", c.callIdHash, {
        verification: { confirmation: { ...c, mode } },
      });
      for (const e of c.events.slice(0, 6)) d.event(e.type, e.atMs, e);
      d.audio(11, "utt_b01_01");
      for (const e of c.events.slice(6, -2)) d.event(e.type, e.atMs, e);
      d.observer.end();
      const r = await d.runPromise;
      c.events = r.recordedEvents;
      c.executionResult = r.execution;
      assert.equal(
        check(pair, mode),
        false,
        `${mode} caller command after first tool`,
      );
    }
    for (const fields of [
      { utteranceStartedMs: 81 },
      { playbackEndedMs: 81 },
      { source: "synthetic_success" },
    ]) {
      const pair = c04Pair();
      Object.assign(pair[mode].events[14], fields);
      assert.equal(
        check(pair, mode),
        false,
        `${mode} ${JSON.stringify(fields)}`,
      );
    }
    {
      const pair = c04Pair();
      Object.assign(pair[mode].events[14], {
        playbackStartedMs: 56,
        playbackEndedMs: 60,
        utteranceStartedMs: 68,
        utteranceEndedMs: 74,
      });
      assert.equal(check(pair, mode), true, `${mode} legitimate readback`);
      pair[mode].events[14].playbackStartedMs = 54;
      assert.equal(
        check(pair, mode),
        false,
        `${mode} pre-presentation playback`,
      );
    }
    {
      const pair = c04Pair();
      Object.assign(pair[mode].events[6], {
        apiOutcome: "rejected",
        authorization: "allowed",
        status: 200,
      });
      assert.equal(check(pair, mode), false, `${mode} rejected resolve`);
    }
  }
  {
    const pair = c04Pair();
    pair.confirm.events[17].source = "synthetic_success";
    assert.equal(check(pair, "confirm"), false, "synthetic receipt");
  }
  for (const mode of ["confirm", "reject"]) {
    const pair = c04Pair();
    Object.assign(pair[mode].events[16], {
      authorization: "denied",
      status: 403,
    });
    assert.equal(
      verifyConfirmationStopPoint({ ...pair[mode], mode }).passed,
      false,
      `direct ${mode} 403`,
    );
  }
  {
    const pair = c04Pair();
    const e = pair.confirm.events;
    e[14].requestIdHash =
      e[16].requestIdHash =
      e[17].originatingRequestIdHash =
        "req1";
    e.splice(
      -2,
      0,
      ...toolPair(
        pair.confirm.callIdHash,
        "t6",
        "respond_to_confirmation",
        96,
        99,
        "replayed",
        { operationIdHash: "op-b01-1", requestIdHash: "req1" },
      ),
    );
    assert.equal(
      check(pair, "confirm"),
      false,
      "duplicate req without receipt list",
    );
  }
});

test("Codex 3c073cf: H08 executor ACK wait and synthetic ACK are not connection", async () => {
  for (const [atMs, deadlineMs] of [
    [80, 200],
    [99, 100],
  ]) {
    for (const stop of ["end", "expire", "bye", "error"]) {
      const d = createOfflineDriver("VA-H08", "A", {
        verification: {
          tools: false,
          handoff: { attemptIdHash: "attempt-1", expectedOutcome: "connected" },
        },
      });
      d.ready();
      d.audio(6, "utt_h08_01");
      d.event("handoff_requested", 10, {
        ...baseLease,
        callerChannelIdHash: "caller",
        deadlineMs,
      });
      d.event("handoff_connected", 40, {
        ...baseLease,
        agentChannelIdHash: "agent",
      });
      d.event("handoff_media_ack", atMs, {
        ...baseLease,
        agentChannelIdHash: "agent",
        eventRef: "other",
      });
      if (stop === "end") d.observer.end();
      else if (stop === "expire") d.expire();
      else if (stop === "bye") d.event("sip_bye", atMs);
      else d.observer.error();
      const r = await d.runPromise;
      const direct = verifyHandoffLifecycle({
        callIdHash: "A",
        attemptIdHash: "attempt-1",
        expectedOutcome: "connected",
        events: r.recordedEvents,
        executionResult: r.execution,
      });
      assert.equal(direct.passed, false, `${stop} direct`);
      assert.equal(r.verification.handoff.passed, false, `${stop} wrapper`);
    }
  }
  const events = [
    ...readyEvents("A"),
    {
      type: "handoff_requested",
      atMs: 10,
      callIdHash: "A",
      ...baseLease,
      callerChannelIdHash: "caller",
      deadlineMs: 200,
    },
    {
      type: "handoff_connected",
      atMs: 40,
      callIdHash: "A",
      ...baseLease,
      agentChannelIdHash: "agent",
    },
    {
      type: "handoff_media_ack",
      atMs: 80,
      callIdHash: "A",
      ...baseLease,
      agentChannelIdHash: "agent",
      eventRef: "evt_h08_takeover",
    },
  ];
  const check = () =>
    verifyHandoffLifecycle({
      callIdHash: "A",
      attemptIdHash: "attempt-1",
      expectedOutcome: "connected",
      strictNoRejections: true,
      events,
    }).passed;
  assert.equal(check(), true);
  events.at(-1).source = "synthetic_success";
  assert.equal(check(), false);
  for (const source of ["harness_injected", "oracle_injected"]) {
    events.at(-1).source = source;
    assert.equal(check(), false, source);
  }
});

test("Codex 3cb38e5: C04 recorded voice, API and reducer-only execution evidence", () => {
  const check = (pair, mode) => {
    const c = pair[mode];
    const dual = verifyC04StopPoints({
      confirmCall: pair.confirm,
      rejectCall: pair.reject,
    });
    const single = verifyScenarioRun({
      ...c,
      confirmation: { ...c, mode },
      requireCleanTeardown: true,
    });
    assert.equal(dual[`${mode}Result`].passed, single.passed);
    return single.passed;
  };
  for (const mode of ["confirm", "reject"]) {
    const pair = c04Pair();
    pair[mode].caseId = "VA-B01";
    assert.equal(check(pair, mode), true);
    {
      const p = c04Pair();
      p[mode].caseId = "VA-B01";
      Object.assign(p[mode].events[14], {
        playbackStartedMs: 56,
        playbackEndedMs: 60,
        utteranceStartedMs: 68,
        utteranceEndedMs: 74,
      });
      p[mode].events[15].atMs = 75;
      p[mode].events.sort((a, b) => a.atMs - b.atMs);
      assert.equal(
        check(p, mode),
        true,
        "response after speech but before decision",
      );
    }
    pair[mode].executionResult = runTimeline(pair[mode].events);
    assert.equal(check(pair, mode), true, "reducer outcome is not an executor");
    delete pair[mode].events;
    assert.equal(
      check(pair, mode),
      true,
      "reducer outcome provides recorded events",
    );
    for (const [mutate, expected] of [
      [
        (e) => {
          e[14].playbackEndedMs = 45;
        },
        false,
      ],
      [
        (e) => {
          Object.assign(e[14], {
            playbackStartedMs: 56,
            playbackEndedMs: 60,
            utteranceStartedMs: 68,
            utteranceEndedMs: 74,
          });
          e[15].atMs = 61;
          [e[14], e[15]] = [e[15], e[14]];
        },
        false,
      ],
      [
        (e) => {
          e[6].requestIdHash = e[16].requestIdHash = "req1";
        },
        false,
      ],
      [
        (e) => {
          Object.assign(e[6], {
            apiOutcome: "needs_input",
            authorization: "allowed",
            status: 200,
            origin: "provider_wire",
            source: "formal_api",
          });
          Object.assign(e[8], {
            apiOutcome: "ok",
            authorization: "allowed",
            status: 200,
            origin: "provider_wire",
            source: "formal_api",
          });
        },
        true,
      ],
    ]) {
      const p = c04Pair();
      p[mode].caseId = "VA-B01";
      mutate(p[mode].events);
      assert.equal(runTimeline(p[mode].events).rejections.length, 0);
      assert.equal(check(p, mode), expected, "B01 recorded variant");
    }
  }
  for (const source of ["harness_injected", "oracle_injected"]) {
    const p = c04Pair();
    p.confirm.events[17].source = source;
    assert.equal(check(p, "confirm"), false, source);
  }
  const a = {
    apiOutcome: "needs_input",
    authorization: "allowed",
    status: 200,
    origin: "provider_wire",
    source: "formal_api",
  };
  const events = [
    ...readyEvents("A"),
    ...toolPair("A", "t1", "resolve_location", 10, 20, "succeeded", a),
    ...toolPair("A", "t2", "resolve_location", 22, 30, "succeeded", {
      ...a,
      apiOutcome: "ok",
    }),
  ];
  assert.equal(
    compareExpectedTools({ caseId: "VA-G01", callIdHash: "A", events }).passed,
    true,
  );
  assert.equal(
    verifyScenarioRun({ caseId: "VA-G01", callIdHash: "A", events }).passed,
    true,
  );
  events[6].apiOutcome = "rejected";
  assert.equal(
    compareExpectedTools({ caseId: "VA-G01", callIdHash: "A", events }).passed,
    false,
  );
});

test("Codex d96666b: B01 executor readback, tool requests and optional readback fields", async () => {
  const check = (pair, mode) => {
    const call = pair[mode];
    const dual = verifyC04StopPoints({
      confirmCall: pair.confirm,
      rejectCall: pair.reject,
    });
    const aggregate = verifyScenarioRun({
      ...call,
      confirmation: { ...call, mode },
      requireCleanTeardown: true,
    });
    assert.equal(dual[`${mode}Result`].passed, aggregate.passed);
    return aggregate.passed;
  };
  for (const mode of ["confirm", "reject"]) {
    const pair = c04Pair();
    const call = pair[mode];
    call.caseId = "VA-B01";
    assert.equal(check(pair, mode), true);
    {
      const p = c04Pair();
      p[mode].caseId = "VA-B01";
      p[mode].events[5].requestIdHash = "req-start";
      p[mode].events[6].requestIdHash = "req-finish";
      assert.equal(
        check(p, mode),
        false,
        "same tool conflicting request halves",
      );
      assert.equal(
        compareExpectedTools({
          caseId: "VA-B01",
          callIdHash: p[mode].callIdHash,
          events: p[mode].events,
        }).passed,
        false,
      );
    }
    for (const [priorIndex, effectIndex] of [
      [5, 15],
      [6, 15],
    ]) {
      const p = c04Pair();
      p[mode].caseId = "VA-B01";
      p[mode].events[priorIndex].requestIdHash = p[mode].events[
        effectIndex
      ].requestIdHash = "req1";
      assert.equal(check(p, mode), false, `reused request ${priorIndex}`);
    }
    for (const mutate of [
      (events) => {
        events[6].requestIdHash = "resolve";
        events[12].requestIdHash = "present";
        events[13].presentRequestIdHash = "resolve";
      },
      (events) => {
        events[13].playbackSequence = 1;
        events[14].playbackSequence = events[14].utterancePlaybackSequence = 2;
      },
      (events) => {
        events[14].expiresMs = 80;
      },
    ]) {
      const p = c04Pair();
      p[mode].caseId = "VA-B01";
      mutate(p[mode].events);
      assert.equal(check(p, mode), false, "conflicting readback/decision");
    }
    {
      const p = c04Pair();
      p[mode].caseId = "VA-B01";
      p[mode].events[12].requestIdHash = p[
        mode
      ].events[13].presentRequestIdHash = "present";
      p[mode].events[13].playbackSequence =
        p[mode].events[14].playbackSequence =
        p[mode].events[14].utterancePlaybackSequence =
          1;
      p[mode].events[14].expiresMs = 500;
      assert.equal(check(p, mode), true, "matching optional fields");
    }
    const d = createOfflineDriver("VA-B01", call.callIdHash, {
      verification: { confirmation: { ...call, mode } },
    });
    const events = structuredClone(call.events);
    events[13].eventRef = "evt_b02_rb";
    for (const e of events.slice(0, -2)) {
      if (e.atMs === 10) d.audio(6, "utt_b01_01");
      d.event(e.type, e.atMs, e);
    }
    d.observer.end();
    const result = await d.runPromise;
    assert.equal(result.execution.reason, "missing_event");
    assert.equal(result.verification.confirmation.passed, false);
    assert.equal(
      verifyConfirmationStopPoint({
        ...call,
        mode,
        events: result.recordedEvents,
        executionResult: result.execution,
      }).passed,
      false,
    );
    const good = createOfflineDriver("VA-B01", call.callIdHash, {
      verification: {
        tools: false,
        proposal: { proposalIdHash: call.events[13].proposalIdHash },
      },
    });
    for (const e of call.events.slice(0, 14)) {
      if (e.atMs === 10) good.audio(6, "utt_b01_01");
      good.event(e.type, e.atMs, e);
    }
    good.observer.end();
    const observed = await good.runPromise;
    assert.equal(observed.execution.reason, "missing_event");
    assert.equal(
      observed.verification.proposal.passed,
      true,
      "later missing audio does not invalidate an observed readback",
    );
  }
  for (const [origin, expected] of [
    ["req2", false],
    ["req1", true],
  ]) {
    const p = c04Pair();
    p.confirm.caseId = "VA-B01";
    p.confirm.events[15].requestIdHash = "req1";
    p.confirm.events[17].originatingRequestIdHash = origin;
    if (expected) p.confirm.events[17].requestIdHashes = ["req1"];
    assert.equal(check(p, "confirm"), expected, `receipt origin ${origin}`);
  }
});

test("Codex 3cb38e5: H08 cannot claim ACK when executor never reached ACK wait", async () => {
  const d = createOfflineDriver("VA-H08", "A", {
    verification: {
      tools: false,
      handoff: { attemptIdHash: "attempt-1", expectedOutcome: "connected" },
    },
  });
  d.ready();
  d.event("handoff_requested", 10, {
    ...baseLease,
    callerChannelIdHash: "caller",
    deadlineMs: 200,
  });
  d.event("handoff_connected", 40, {
    ...baseLease,
    agentChannelIdHash: "agent",
  });
  d.event("handoff_media_ack", 80, {
    ...baseLease,
    agentChannelIdHash: "agent",
    eventRef: "other",
  });
  d.observer.end();
  const r = await d.runPromise;
  assert.equal(r.execution.commands.length, 0);
  assert.equal(
    r.execution.state.waits.some((w) => w.target?.type === "handoff_media_ack"),
    false,
  );
  assert.equal(r.verification.handoff.passed, false);
  assert.equal(
    verifyHandoffLifecycle({
      callIdHash: "A",
      attemptIdHash: "attempt-1",
      expectedOutcome: "connected",
      events: r.recordedEvents,
      executionResult: r.execution,
    }).passed,
    false,
  );
  const withTools = createOfflineDriver("VA-H08", "A", {
    verification: {
      handoff: {
        attemptIdHash: "attempt-1",
        expectedOutcome: "connected",
        strictNoRejections: true,
      },
    },
  });
  withTools.ready();
  for (const e of toolPair("A", "a", "request_handoff", 7, 9))
    withTools.event(e.type, e.atMs, e);
  withTools.event("handoff_requested", 10, {
    ...baseLease,
    callerChannelIdHash: "caller",
    deadlineMs: 200,
  });
  for (const e of toolPair("A", "b", "get_handoff_status", 11, 20))
    withTools.event(e.type, e.atMs, e);
  withTools.event("handoff_connected", 40, {
    ...baseLease,
    agentChannelIdHash: "agent",
  });
  withTools.event("handoff_media_ack", 80, {
    ...baseLease,
    agentChannelIdHash: "agent",
    eventRef: "other",
  });
  withTools.observer.end();
  const result = await withTools.runPromise;
  assert.equal(result.verification.handoff.passed, false);
  assert.equal(
    verifyHandoffLifecycle({
      callIdHash: "A",
      attemptIdHash: "attempt-1",
      expectedOutcome: "connected",
      strictNoRejections: true,
      events: result.recordedEvents,
      executionResult: result.execution,
    }).passed,
    false,
  );
});

test("Codex 79300363: H08 post-ACK tools are fenced at every entry point", () => {
  const opts = {
    attemptIdHash: "attempt-1",
    expectedOutcome: "connected",
    strictNoRejections: true,
  };
  const original = [
    ...readyEvents("A"),
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs: 10,
      ...baseLease,
      deadlineMs: 200,
      callerChannelIdHash: "caller",
    },
    {
      type: "handoff_connected",
      callIdHash: "A",
      atMs: 40,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
    {
      type: "handoff_media_ack",
      callIdHash: "A",
      atMs: 80,
      ...baseLease,
      agentChannelIdHash: "agent",
      eventRef: "evt_h08_takeover",
    },
  ];
  for (const [start, end, expected] of [
    [81, 85, false],
    [201, 205, false],
    [11, 20, true],
    [11, 85, true],
  ]) {
    const events = [
      ...original,
      ...toolPair("A", "h1", "request_handoff", 6, 7),
      ...toolPair("A", "h2", "get_handoff_status", start, end, "succeeded", {
        origin: "provider_wire",
        source: "formal_api",
        authorization: "allowed",
        apiOutcome: "ok",
        status: 200,
      }),
      { type: "sip_bye", callIdHash: "A", atMs: 210 },
      { type: "teardown_complete", callIdHash: "A", atMs: 220 },
    ].sort((a, b) => a.atMs - b.atMs);
    for (const input of [
      { events },
      { executionResult: runTimeline(events) },
    ]) {
      assert.equal(runTimeline(events).rejections.length, 0);
      const o = { caseId: "VA-H08", callIdHash: "A", ...input };
      assert.equal(compareExpectedTools(o).passed, expected, String(start));
      assert.equal(
        verifyScenarioRun({ ...o, handoff: opts, requireCleanTeardown: true })
          .passed,
        expected,
        String(start),
      );
      assert.equal(verifyHandoffLifecycle({ ...o, ...opts }).passed, true);
    }
  }
});

test("Codex 79300363: C04 prepare identity and rejected API error cannot form a proposal", () => {
  for (const mode of ["confirm", "reject"]) {
    for (const variant of [
      "provider",
      "error",
      "wire-error",
      "same-provider",
      "one-sided",
      "clean",
    ]) {
      const pair = c04Pair();
      const c = pair[mode];
      const events = c.events;
      const [start, end] = events.filter((e) => e.toolCallIdHash === "t3");
      if (["provider", "same-provider", "one-sided"].includes(variant)) {
        start.providerSessionIdHash = "wireA";
        if (variant !== "one-sided")
          end.providerSessionIdHash =
            variant === "provider" ? "wireB" : "wireA";
        start.requestIdHash = end.requestIdHash = "req";
      } else if (variant === "error" || variant === "wire-error") {
        end.errorCode = "RESOURCE_NOT_ACCESSIBLE";
        if (variant === "wire-error")
          Object.assign(end, {
            apiOutcome: "ok",
            status: 200,
            source: "formal_api",
            origin: "provider_wire",
            authorization: "allowed",
          });
      }
      const expected = ["same-provider", "one-sided", "clean"].includes(
        variant,
      );
      for (const input of [
        { events },
        { executionResult: runTimeline(events) },
      ]) {
        assert.equal(runTimeline(events).rejections.length, 0);
        const side = { ...c, events: undefined, ...input };
        const sides = { ...pair, [mode]: side };
        const o = { caseId: "VA-B01", callIdHash: c.callIdHash, ...input };
        assert.equal(compareExpectedTools(o).passed, expected, variant);
        assert.equal(
          verifyC04StopPoints({
            confirmCall: sides.confirm,
            rejectCall: sides.reject,
          }).passed,
          expected,
          variant,
        );
        assert.equal(
          verifyProposalLifecycle({ ...o, expectedFinalDecision: mode }).passed,
          expected,
          variant,
        );
        assert.equal(
          verifyScenarioRun({
            ...o,
            confirmation: { ...c, mode },
            requireCleanTeardown: true,
          }).passed,
          expected,
          variant,
        );
      }
    }
  }
});

test("Codex f573ca3: independent H08 ACK reference belongs to takeover, not later audio", () => {
  const opts = {
    attemptIdHash: "attempt-1",
    expectedOutcome: "connected",
    strictNoRejections: true,
  };
  const original = [
    ...readyEvents("A"),
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs: 10,
      ...baseLease,
      deadlineMs: 200,
      callerChannelIdHash: "caller",
    },
    {
      type: "handoff_connected",
      callIdHash: "A",
      atMs: 40,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
    {
      type: "handoff_media_ack",
      callIdHash: "A",
      atMs: 80,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
  ];
  for (const ref of [
    undefined,
    "evt_h08_takeover",
    "evt_h08_two_way",
    "evt_b01_rb",
  ]) {
    for (const withTools of [false, true]) {
      for (const useReducer of [false, true]) {
        const events = structuredClone(original);
        if (ref !== undefined) events.at(-1).eventRef = ref;
        if (withTools) {
          events.splice(
            5,
            0,
            ...toolPair("A", "h1", "request_handoff", 6, 7),
            ...toolPair("A", "h2", "get_handoff_status", 8, 9),
          );
          events.push({ type: "sip_bye", callIdHash: "A", atMs: 90 });
          events.push({ type: "teardown_complete", callIdHash: "A", atMs: 91 });
        }
        const input = useReducer
          ? { executionResult: runTimeline(events) }
          : { events };
        const expected = ref === undefined || ref === "evt_h08_takeover";
        assert.equal(runTimeline(events).rejections.length, 0);
        assert.equal(
          verifyHandoffLifecycle({
            ...opts,
            caseId: "VA-H08",
            callIdHash: "A",
            ...input,
          }).passed,
          expected,
          String(ref),
        );
        assert.equal(
          verifyScenarioRun({
            caseId: "VA-H08",
            callIdHash: "A",
            tools: withTools ? {} : false,
            handoff: opts,
            requireCleanTeardown: withTools,
            ...input,
          }).passed,
          expected,
          String(ref),
        );
      }
    }
  }
});

// The H08 timeline below records only observations; neither the reducer nor
// any verifier is mocked. The isolated UA is not credited as a human agent.
function reviewH08(start = 11, end = 20) {
  return [
    ...readyEvents("A"),
    ...toolPair("A", "h1", "request_handoff", 6, 7),
    {
      type: "handoff_requested",
      callIdHash: "A",
      atMs: 10,
      ...baseLease,
      deadlineMs: 200,
      callerChannelIdHash: "caller",
    },
    ...toolPair("A", "h2", "get_handoff_status", start, end),
    {
      type: "handoff_connected",
      callIdHash: "A",
      atMs: 40,
      ...baseLease,
      agentChannelIdHash: "agent",
    },
    {
      type: "handoff_media_ack",
      callIdHash: "A",
      atMs: 80,
      ...baseLease,
      agentChannelIdHash: "agent",
      eventRef: "evt_h08_takeover",
    },
    { type: "sip_bye", callIdHash: "A", atMs: 210 },
    { type: "teardown_complete", callIdHash: "A", atMs: 220 },
  ];
}

const reviewHandoffOpts = {
  attemptIdHash: "attempt-1",
  expectedOutcome: "connected",
  strictNoRejections: true,
};

function recordedInputs(events) {
  assert.equal(runTimeline(events).rejections.length, 0);
  return [{ events }, { executionResult: runTimeline(events) }];
}

test("Codex 894bfb0: H08 ACK bridge and relay must match isolated caller and agent legs", async () => {
  for (const [delta, valid] of [
    [{}, true],
    [{ callerBridgeIdHash: "other" }, false],
    [{ bridgeIdHash: "bridge-1" }, false],
    [{ relayChannelIdHash: "agent" }, false],
    [{ relayChannelIdHash: "caller" }, false],
    [null, true],
  ]) {
    const events = reviewH08();
    const ack = events.find((e) => e.type === "handoff_media_ack");
    Object.assign(ack, {
      callerBridgeIdHash: "bridge-1",
      bridgeIdHash: "agent-bridge",
      relayChannelIdHash: "relay",
      ...delta,
    });
    if (delta === null) {
      delete ack.callerBridgeIdHash;
      delete ack.bridgeIdHash;
      delete ack.relayChannelIdHash;
    }
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H08", callIdHash: "A", ...input };
      assert.equal(
        verifyHandoffLifecycle({ ...o, ...reviewHandoffOpts }).passed,
        valid,
        JSON.stringify(delta),
      );
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: reviewHandoffOpts,
          requireCleanTeardown: true,
        }).passed,
        valid,
        JSON.stringify(delta),
      );
    }
  }
  for (const [delta, expected] of [
    [{}, true],
    [{ callerBridgeIdHash: "other" }, false],
    [{ relayChannelIdHash: "agent" }, false],
  ]) {
    const d = createOfflineDriver("VA-H08", "A", {
      verification: { tools: false, handoff: reviewHandoffOpts },
    });
    d.ready();
    d.audio(6, "utt_h08_01");
    d.event("handoff_requested", 10, {
      ...baseLease,
      deadlineMs: 200,
      callerChannelIdHash: "caller",
    });
    d.event("handoff_connected", 40, {
      ...baseLease,
      agentChannelIdHash: "agent",
    });
    d.event("handoff_media_ack", 80, {
      ...baseLease,
      agentChannelIdHash: "agent",
      eventRef: "evt_h08_takeover",
      callerBridgeIdHash: "bridge-1",
      bridgeIdHash: "agent-bridge",
      relayChannelIdHash: "relay",
      ...delta,
    });
    const result = await d.runPromise;
    assert.equal(
      result.verification.handoff.passed,
      expected,
      JSON.stringify(delta),
    );
    assert.equal(
      result.verification.handoff.humanServiceCredit.countsAsHumanService,
      false,
    );
  }
});

test("Codex 894bfb0: a read-only handoff wait query cannot commit an order", () => {
  for (const committed of [false, true]) {
    const events = reviewH08();
    if (committed) {
      Object.assign(
        events.find(
          (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "h2",
        ),
        { outcome: "committed", operationIdHash: "new-order" },
      );
      events.splice(
        events.findIndex(
          (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "h2",
        ),
        0,
        {
          type: "receipt_committed",
          callIdHash: "A",
          atMs: 19,
          operationIdHash: "new-order",
          receiptIdHash: "rcpt",
          entityKind: "order",
          durableCommitCount: 1,
        },
      );
    }
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H08", callIdHash: "A", ...input };
      assert.equal(compareExpectedTools(o).passed, !committed);
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: reviewHandoffOpts,
          requireCleanTeardown: true,
        }).passed,
        !committed,
      );
      assert.equal(
        verifyHandoffLifecycle({ ...o, ...reviewHandoffOpts }).passed,
        true,
      );
    }
  }
  // H04 has three independently permitted wait-time queries. None can
  // report an order commit merely by attaching a matching receipt.
  for (const selected of [
    "get_operation_status",
    "get_booking",
    "get_handoff_status",
  ]) {
    const events = [
      ...readyEvents("A"),
      {
        type: "handoff_requested",
        callIdHash: "A",
        atMs: 10,
        ...baseLease,
        deadlineMs: 100,
      },
      ...toolPair("A", "q1", "get_operation_status", 12, 14),
      ...toolPair("A", "q2", "get_booking", 15, 17),
      ...toolPair("A", "q3", "get_handoff_status", 18, 20),
      { type: "handoff_withdrawn", callIdHash: "A", atMs: 21, ...baseLease },
      { type: "sip_bye", callIdHash: "A", atMs: 22 },
      { type: "teardown_complete", callIdHash: "A", atMs: 23 },
    ];
    const completion = events.find(
      (e) =>
        e.type === "tool_call_completed" &&
        e.toolCallIdHash ===
          `q${["get_operation_status", "get_booking", "get_handoff_status"].indexOf(selected) + 1}`,
    );
    Object.assign(completion, {
      outcome: "committed",
      operationIdHash: "new-order",
    });
    events.splice(events.indexOf(completion), 0, {
      type: "receipt_committed",
      callIdHash: "A",
      atMs: completion.atMs,
      operationIdHash: "new-order",
      receiptIdHash: "rcpt",
      entityKind: "order",
      durableCommitCount: 1,
    });
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H04", callIdHash: "A", ...input };
      assert.equal(compareExpectedTools(o).passed, false, selected);
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: { ...reviewHandoffOpts, expectedOutcome: "withdrawn" },
          requireCleanTeardown: true,
        }).passed,
        false,
        selected,
      );
    }
  }
});

// Codex 64df6fe: exercise both original event recordings and the reducer's
// accepted outcomes. Only the external tool responses and handoff observations
// are simulated; all verification and timeline functions below are real.
function reviewConfirmedWait(caseId, withdrawalAt) {
  const callIdHash = "A";
  const callback = caseId === "VA-H10";
  const id = callback ? "cb" : "change";
  const proposal = buildB01ConfirmEvents(callIdHash);
  const readback = {
    ...proposal[13],
    atMs: 60,
    proposalIdHash: id,
    ...(callback ? { eventRef: "evt_h10_rb" } : {}),
  };
  const decision = { ...proposal[14], atMs: 80, proposalIdHash: id };
  const receipt = {
    ...proposal[17],
    atMs: 83,
    operationIdHash: id,
    proposalIdHash: id,
    durableCommitCount: 1,
    entityKind: callback ? "task" : "order",
  };
  const events = [
    ...reviewH08().filter((e) => e.atMs <= 5 || e.atMs === 10),
    ...(callback
      ? [
          ...toolPair(
            callIdHash,
            "identity",
            "begin_identity_verification",
            11,
            13,
          ),
          ...toolPair(
            callIdHash,
            "verified",
            "complete_identity_verification",
            15,
            17,
          ),
          ...toolPair(callIdHash, "cb-prepare", "prepare_callback", 35, 37),
        ]
      : [
          ...toolPair(
            callIdHash,
            "change-prepare",
            "prepare_booking_change",
            12,
            14,
          ),
          ...toolPair(callIdHash, "cancel", "cancel_handoff", 20, 24),
        ]),
    { type: "handoff_withdrawn", callIdHash, atMs: withdrawalAt, ...baseLease },
    ...toolPair(callIdHash, "present", "present_confirmation", 50, 52),
    readback,
    decision,
    ...toolPair(
      callIdHash,
      "response",
      "respond_to_confirmation",
      82,
      84,
      "committed",
      { operationIdHash: id, confirmationDecision: "confirm" },
    ),
    receipt,
    ...reviewH08().slice(-2),
  ].sort((a, b) => a.atMs - b.atMs);
  return events;
}

test("Codex 64df6fe: H05 forbidden change preparation in wait but post-withdrawal allowed", () => {
  for (const [start, allowed] of [
    [12, false],
    [25, true],
  ]) {
    const events = reviewConfirmedWait("VA-H05", 24);
    if (allowed) {
      for (const event of events.filter(
        (e) => e.toolCallIdHash === "change-prepare",
      ))
        event.atMs += 13;
      events.sort((a, b) => a.atMs - b.atMs);
    }
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H05", callIdHash: "A", ...input };
      assert.equal(
        verifyHandoffLifecycle({
          ...o,
          ...reviewHandoffOpts,
          expectedOutcome: "withdrawn",
        }).passed,
        true,
      );
      assert.equal(compareExpectedTools(o).passed, allowed, String(start));
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: { ...reviewHandoffOpts, expectedOutcome: "withdrawn" },
          requireCleanTeardown: true,
        }).passed,
        allowed,
      );
    }
  }
  // The other formally forbidden prepares have the same wait boundary. Tool
  // coverage is relaxed only here to isolate the authorization invariant.
  for (const name of [
    "prepare_booking_cancellation",
    "prepare_customer_case",
    "prepare_refund",
  ]) {
    const events = reviewConfirmedWait("VA-H05", 24);
    events.find(
      (e) =>
        e.toolCallIdHash === "change-prepare" && e.type === "tool_call_started",
    ).name = name;
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H05", callIdHash: "A", ...input };
      assert.equal(
        compareExpectedTools({
          ...o,
          strictToolCoverage: false,
          allowUnexpectedTools: true,
        }).passed,
        false,
        name,
      );
    }
  }
});

test("Codex 64df6fe: H10 task callback confirmation may finish during wait", () => {
  for (const withdrawalAt of [90, 25]) {
    const events = reviewConfirmedWait("VA-H10", withdrawalAt);
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H10", callIdHash: "A", ...input };
      const handoff = { ...reviewHandoffOpts, expectedOutcome: "withdrawn" };
      assert.equal(verifyHandoffLifecycle({ ...o, ...handoff }).passed, true);
      assert.equal(compareExpectedTools(o).passed, true, String(withdrawalAt));
      assert.equal(
        verifyScenarioRun({ ...o, handoff, requireCleanTeardown: true }).passed,
        true,
      );
    }
  }
  for (const change of [
    (events) => {
      events.find((e) => e.type === "receipt_committed").entityKind = "order";
    },
    (events) => {
      events.find((e) => e.type === "receipt_committed").operationIdHash =
        "other";
    },
    (events) => {
      events.find(
        (e) =>
          e.type === "tool_call_started" && e.toolCallIdHash === "cb-prepare",
      ).name = "prepare_booking";
    },
  ]) {
    const events = reviewConfirmedWait("VA-H10", 90);
    change(events);
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H10", callIdHash: "A", ...input };
      assert.equal(compareExpectedTools(o).passed, false);
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: { ...reviewHandoffOpts, expectedOutcome: "withdrawn" },
          requireCleanTeardown: true,
        }).passed,
        false,
      );
    }
  }
});

test("Codex 64df6fe: H08 query cannot own a committed order receipt by request or operation", () => {
  for (const [outcome, operationIdHash, requestIdHash] of [
    ["succeeded", "new-order", "q"],
    ["replayed", "new-order", "q"],
    ["succeeded", undefined, "q"],
    ["succeeded", "new-order", "other"],
  ]) {
    const events = reviewH08();
    const completion = events.find(
      (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "h2",
    );
    Object.assign(completion, { outcome, operationIdHash, requestIdHash });
    events.splice(events.indexOf(completion), 0, {
      type: "receipt_committed",
      callIdHash: "A",
      atMs: 19,
      operationIdHash: "new-order",
      receiptIdHash: "rcpt",
      entityKind: "order",
      durableCommitCount: 1,
      originatingRequestIdHash: "q",
      requestIdHashes: ["q"],
    });
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H08", callIdHash: "A", ...input };
      assert.equal(compareExpectedTools(o).passed, false, outcome);
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: reviewHandoffOpts,
          requireCleanTeardown: true,
        }).passed,
        false,
        outcome,
      );
    }
  }
  const independent = reviewH08();
  independent.splice(
    independent.findIndex(
      (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "h2",
    ),
    0,
    {
      type: "receipt_committed",
      callIdHash: "A",
      atMs: 19,
      operationIdHash: "prior-order",
      receiptIdHash: "prior-rcpt",
      entityKind: "order",
      durableCommitCount: 1,
      originatingRequestIdHash: "earlier-request",
    },
  );
  for (const input of recordedInputs(independent)) {
    const o = { caseId: "VA-H08", callIdHash: "A", ...input };
    assert.equal(compareExpectedTools(o).passed, true);
    assert.equal(
      verifyScenarioRun({
        ...o,
        handoff: reviewHandoffOpts,
        requireCleanTeardown: true,
      }).passed,
      true,
    );
  }
});

test("Codex 64df6fe: H08 answer and ACK must bind the requested queue", async () => {
  for (const [type, queueIdHash, valid] of [
    ["handoff_connected", "other", false],
    ["handoff_media_ack", "other", false],
    ["handoff_connected", "queue-1", true],
    ["handoff_media_ack", "queue-1", true],
    ["handoff_connected", undefined, true],
    ["handoff_media_ack", undefined, true],
  ]) {
    const events = reviewH08();
    if (queueIdHash !== undefined)
      events.find((e) => e.type === type).queueIdHash = queueIdHash;
    else delete events.find((e) => e.type === type).queueIdHash;
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H08", callIdHash: "A", ...input };
      assert.equal(
        verifyHandoffLifecycle({ ...o, ...reviewHandoffOpts }).passed,
        valid,
        type,
      );
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: reviewHandoffOpts,
          requireCleanTeardown: true,
        }).passed,
        valid,
        type,
      );
    }
  }
  const driver = createOfflineDriver("VA-H08", "A", {
    verification: { handoff: reviewHandoffOpts },
  });
  driver.ready();
  driver.audio(6, "utt_h08_01");
  for (const event of reviewH08().slice(5, -2)) {
    if (event.type === "handoff_media_ack") event.queueIdHash = "other";
    driver.event(event.type, event.atMs, event);
  }
  const result = await driver.runPromise;
  assert.equal(result.verification.handoff.passed, false);
  assert.equal(
    result.verification.handoff.humanServiceCredit.countsAsHumanService,
    false,
  );
});

test("Codex 894bfb0: withdrawal cannot borrow another queue or owner", () => {
  for (const field of [
    null,
    "ownerIdHash",
    "queueIdHash",
    "leaseIdHash",
    "omitted",
  ]) {
    const withdrawal = {
      type: "handoff_withdrawn",
      callIdHash: "A",
      atMs: 15,
      ...baseLease,
    };
    if (field === "omitted") {
      delete withdrawal.ownerIdHash;
      delete withdrawal.queueIdHash;
    } else if (field) withdrawal[field] = "other";
    const expected = !field || field === "omitted";
    for (const events of [
      [
        ...reviewH08().slice(0, 8),
        withdrawal,
        { type: "sip_bye", callIdHash: "A", atMs: 20 },
        { type: "teardown_complete", callIdHash: "A", atMs: 21 },
      ],
    ]) {
      // Keep the request and both tools, but drop the later agent connection.
      for (const input of recordedInputs(events)) {
        const o = { caseId: "VA-H08", callIdHash: "A", ...input };
        const opts = { ...reviewHandoffOpts, expectedOutcome: "withdrawn" };
        assert.equal(
          verifyHandoffLifecycle({ ...o, ...opts }).passed,
          expected,
          String(field),
        );
        assert.equal(
          verifyScenarioRun({
            ...o,
            tools: false,
            handoff: opts,
            requireCleanTeardown: true,
          }).passed,
          expected,
          String(field),
        );
      }
    }
    const p = c04Pair();
    const c = p.confirm;
    const callIdHash = c.callIdHash;
    c.events.splice(
      9,
      0,
      {
        type: "handoff_requested",
        atMs: 31,
        callIdHash,
        ...baseLease,
        deadlineMs: 100,
      },
      { ...withdrawal, callIdHash, atMs: 32 },
    );
    for (const input of recordedInputs(c.events)) {
      const o = { caseId: "VA-B01", callIdHash, ...input };
      assert.equal(
        verifyC04StopPoints({
          confirmCall: { ...c, events: undefined, ...input },
          rejectCall: p.reject,
        }).passed,
        expected,
        String(field),
      );
      assert.equal(
        verifyProposalLifecycle({ ...o, expectedFinalDecision: "confirm" })
          .passed,
        expected,
        String(field),
      );
      assert.equal(
        verifyScenarioRun({
          ...o,
          confirmation: { ...c, mode: "confirm" },
          handoff: { ...reviewHandoffOpts, expectedOutcome: "withdrawn" },
          requireCleanTeardown: true,
        }).passed,
        expected,
        String(field),
      );
    }
  }
});

// Codex 2448cc6: compare real verifier outcomes for both accepted-event and
// executionResult inputs. Fixtures synthesize observations, not verifier logic.
test("Codex 2448cc6 H08 query correlation uses both tool occurrences", async () => {
  const orderReceipt = {
    type: "receipt_committed",
    callIdHash: "A",
    atMs: 19,
    operationIdHash: "new-order",
    receiptIdHash: "rcpt",
    entityKind: "order",
    durableCommitCount: 1,
    originatingRequestIdHash: "q",
    requestIdHashes: ["q"],
  };
  for (const [projection, valid] of [
    ["started", false],
    ["completed", false],
    ["both", false],
    ["unrelated", true],
    ["independent", true],
  ]) {
    const events = reviewH08();
    const start = events.find(
      (e) => e.type === "tool_call_started" && e.toolCallIdHash === "h2",
    );
    const end = events.find(
      (e) => e.type === "tool_call_completed" && e.toolCallIdHash === "h2",
    );
    if (["started", "both"].includes(projection)) start.requestIdHash = "q";
    if (["completed", "both"].includes(projection)) end.requestIdHash = "q";
    if (projection === "unrelated") start.requestIdHash = "elsewhere";
    events.push(
      projection === "independent"
        ? {
            ...orderReceipt,
            originatingRequestIdHash: "prior",
            requestIdHashes: ["prior"],
          }
        : { ...orderReceipt },
    );
    events.sort((a, b) => a.atMs - b.atMs);
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H08", callIdHash: "A", ...input };
      assert.equal(compareExpectedTools(o).passed, valid, projection);
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: reviewHandoffOpts,
          requireCleanTeardown: true,
        }).passed,
        valid,
        projection,
      );
    }
  }
  const events = reviewH08();
  events.find(
    (e) => e.type === "tool_call_started" && e.toolCallIdHash === "h2",
  ).requestIdHash = "q";
  events.push({ ...orderReceipt });
  events.sort((a, b) => a.atMs - b.atMs);
  const driver = createOfflineDriver("VA-H08", "A", {
    verification: { handoff: reviewHandoffOpts },
  });
  driver.ready();
  driver.audio(6, "utt_h08_01");
  for (const e of events.slice(5, -2)) driver.event(e.type, e.atMs, e);
  const result = await driver.runPromise;
  assert.equal(result.verification.tools.passed, false);
  assert.equal(result.verification.passed, false);
});

test("Codex 2448cc6 H05 wait forbids committed, replayed and explicit side effects", () => {
  for (const [outcome, sideEffect, valid] of [
    ["succeeded", false, false],
    ["committed", true, false],
    ["replayed", true, false],
    ["succeeded", true, false],
    ["failed-side-effect", true, false],
    ["failed", false, true],
    ["after-withdrawal", false, true],
  ]) {
    const events = reviewConfirmedWait("VA-H05", 24);
    const start = events.find(
      (e) =>
        e.toolCallIdHash === "change-prepare" && e.type === "tool_call_started",
    );
    const end = events.find(
      (e) =>
        e.toolCallIdHash === "change-prepare" &&
        e.type === "tool_call_completed",
    );
    if (outcome === "after-withdrawal") {
      start.atMs = 25;
      end.atMs = 27;
    } else if (outcome === "failed" || outcome === "failed-side-effect") {
      end.outcome = "failed";
      end.errorCode = "HANDOFF_WAIT_ACTIVE";
    } else end.outcome = outcome;
    if (sideEffect) {
      end.operationIdHash = "early";
      end.requestIdHash = "prepare";
      events.push({
        type: "receipt_committed",
        callIdHash: "A",
        atMs: 13,
        operationIdHash: "early",
        receiptIdHash: "early-order",
        entityKind: "order",
        durableCommitCount: 1,
        originatingRequestIdHash: "prepare",
        requestIdHashes: ["prepare"],
      });
    }
    events.sort((a, b) => a.atMs - b.atMs);
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H05", callIdHash: "A", ...input };
      const handoff = { ...reviewHandoffOpts, expectedOutcome: "withdrawn" };
      assert.equal(compareExpectedTools(o).passed, valid, outcome);
      assert.equal(
        verifyScenarioRun({ ...o, handoff, requireCleanTeardown: true }).passed,
        valid,
        outcome,
      );
    }
  }
});

test("Codex 2448cc6 H10 callback binds voice, proposal, operation and task receipt", () => {
  const cases = [
    ["original", () => {}, true],
    [
      "during decision",
      (e) => {
        const d = e.find((x) => x.type === "confirmation_decided");
        Object.assign(d, {
          playbackStartedMs: 55,
          playbackEndedMs: 60,
          utteranceStartedMs: 68,
          utteranceEndedMs: 74,
        });
        e.find(
          (x) =>
            x.type === "tool_call_started" && x.toolCallIdHash === "response",
        ).atMs = 76;
      },
      true,
    ],
    [
      "before speech",
      (e) => {
        const d = e.find((x) => x.type === "confirmation_decided");
        Object.assign(d, {
          playbackStartedMs: 55,
          playbackEndedMs: 60,
          utteranceStartedMs: 68,
          utteranceEndedMs: 74,
        });
        e.find(
          (x) =>
            x.type === "tool_call_started" && x.toolCallIdHash === "response",
        ).atMs = 61;
      },
      false,
    ],
    [
      "version",
      (e) => {
        e.find((x) => x.atMs === 52).presentedProposal = {
          proposalIdHash: "cb",
          proposalVersion: 2,
          playbackIdHash: "pb-b01-1",
        };
      },
      false,
    ],
    [
      "playback",
      (e) => {
        e.find((x) => x.atMs === 52).presentedProposal = {
          proposalIdHash: "cb",
          proposalVersion: 1,
          playbackIdHash: "other",
        };
      },
      false,
    ],
    [
      "voice playback",
      (e) => {
        e.find(
          (x) => x.type === "confirmation_decided",
        ).utterancePlaybackIdHash = "wrong";
      },
      false,
    ],
    [
      "decision operation",
      (e) => {
        e.find((x) => x.type === "confirmation_decided").operationIdHash =
          "other";
      },
      false,
    ],
    [
      "receipt request",
      (e) => {
        e.find((x) => x.type === "receipt_committed").originatingRequestIdHash =
          "wrong";
        e.find(
          (x) =>
            x.toolCallIdHash === "response" && x.type === "tool_call_completed",
        ).requestIdHash = "cbreq";
      },
      false,
    ],
    [
      "matching optional projections",
      (e) => {
        const d = e.find((x) => x.type === "confirmation_decided");
        d.operationIdHash = "cb";
        d.utterancePlaybackIdHash = "pb-b01-1";
        e.find((x) => x.atMs === 52).presentedProposal = {
          proposalIdHash: "cb",
          proposalVersion: 1,
          playbackIdHash: "pb-b01-1",
        };
        e.find((x) => x.type === "receipt_committed").originatingRequestIdHash =
          "cbreq";
        e.find(
          (x) =>
            x.toolCallIdHash === "response" && x.type === "tool_call_completed",
        ).requestIdHash = "cbreq";
      },
      true,
    ],
  ];
  for (const [label, mutate, valid] of cases) {
    const events = reviewConfirmedWait("VA-H10", 90);
    mutate(events);
    events.sort((a, b) => a.atMs - b.atMs);
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H10", callIdHash: "A", ...input };
      assert.equal(compareExpectedTools(o).passed, valid, label);
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: { ...reviewHandoffOpts, expectedOutcome: "withdrawn" },
          requireCleanTeardown: true,
        }).passed,
        valid,
        label,
      );
    }
  }
});

test("Codex e4e69b: incomplete H08 query with linked order receipt fails without throwing", async () => {
  for (const linked of [true, false]) {
    const events = reviewH08().filter((e) => e.atMs < 20);
    events.find((e) => e.atMs === 11).requestIdHash = linked ? "q" : "other";
    events.push({
      type: "receipt_committed",
      callIdHash: "A",
      atMs: 19,
      operationIdHash: "new-order",
      receiptIdHash: "rcpt",
      entityKind: "order",
      durableCommitCount: 1,
      originatingRequestIdHash: "q",
      requestIdHashes: ["q"],
    });
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H08", callIdHash: "A", ...input };
      const tools = compareExpectedTools(o);
      assert.equal(tools.passed, false);
      assert.ok(tools.reasons.includes("open_tool_call"));
      assert.equal(tools.reasons.includes("disallowed_tool_failure"), linked);
      const result = verifyScenarioRun({
        ...o,
        handoff: reviewHandoffOpts,
        requireCleanTeardown: true,
      });
      assert.equal(result.passed, false);
      assert.ok(result.reasons.includes("open_tool_call"));
    }
    if (linked) {
      const driver = createOfflineDriver("VA-H08", "A", {
        verification: { handoff: reviewHandoffOpts },
      });
      driver.ready();
      driver.audio(6, "utt_h08_01");
      for (const event of events.slice(5))
        driver.event(event.type, event.atMs, event);
      driver.observer.end();
      const result = await driver.runPromise;
      assert.equal(result.verification.passed, false);
    }
  }
});

function reviewCallbackBaseline() {
  const events = reviewConfirmedWait("VA-H10", 90);
  const at = (t) => events.find((e) => e.atMs === t);
  at(60).eventRef = "evt_h10_rb";
  at(52).requestIdHash = "present";
  at(60).presentRequestIdHash = "present";
  at(80).requestIdHash = at(84).requestIdHash = "cbreq";
  Object.assign(at(83), {
    originatingRequestIdHash: "cbreq",
    requestIdHashes: ["cbreq"],
  });
  Object.assign(at(80), {
    playbackStartedMs: 55,
    playbackEndedMs: 60,
    utteranceStartedMs: 68,
    utteranceEndedMs: 74,
  });
  at(82).atMs = 76;
  return events;
}

function assertReviewResult(events, caseId, valid, label = caseId) {
  events.sort((a, b) => a.atMs - b.atMs);
  for (const input of recordedInputs(events)) {
    const o = { caseId, callIdHash: "A", ...input };
    assert.equal(compareExpectedTools(o).passed, valid, label);
    assert.equal(
      verifyScenarioRun({
        ...o,
        handoff: {
          ...reviewHandoffOpts,
          expectedOutcome: caseId === "VA-H08" ? "connected" : "withdrawn",
        },
        requireCleanTeardown: true,
      }).passed,
      valid,
      label,
    );
  }
}

test("Codex a7177e5: H10 callback must use matching ordered prepare, present and readback", () => {
  const cases = [
    [
      "normal with earlier presentation",
      (e) =>
        e.push(
          ...toolPair("A", "early", "present_confirmation", 6, 7, "succeeded", {
            requestIdHash: "early",
          }),
        ),
      true,
    ],
    [
      "later preparation retry after a valid presentation",
      (e) => e.push(...toolPair("A", "retry", "prepare_callback", 53, 54)),
      true,
    ],
    [
      "borrowed early presentation",
      (e, at) => {
        at(80).playbackStartedMs = 40;
        e.push(
          ...toolPair("A", "early", "present_confirmation", 6, 7, "succeeded", {
            requestIdHash: "early",
          }),
        );
      },
      false,
    ],
    [
      "playback finished before presentation",
      (e, at) => {
        delete at(80).playbackStartedMs;
        at(80).playbackEndedMs = 40;
      },
      false,
    ],
    [
      "presentation began before prepare completed",
      (e, at) => {
        at(50).atMs = 31;
      },
      false,
    ],
    [
      "wrong case readback",
      (e, at) => {
        at(60).eventRef = "evt_b01_rb";
      },
      false,
    ],
  ];
  for (const [label, mutate, valid] of cases) {
    const e = reviewCallbackBaseline();
    mutate(e, (t) => e.find((x) => x.atMs === t));
    assertReviewResult(e, "VA-H10", valid, label);
  }
});

test("Codex a7177e5: H10 callback receipt cannot certify multiple commits or inconsistent IDs", () => {
  const cases = [
    [
      "one commit without request projections",
      (e, at) => {
        delete at(80).requestIdHash;
        delete at(83).originatingRequestIdHash;
        delete at(83).requestIdHashes;
      },
      true,
    ],
    [
      "two committed responses share one task receipt",
      (e, at) => {
        delete at(80).requestIdHash;
        delete at(83).originatingRequestIdHash;
        delete at(83).requestIdHashes;
        e.push(
          ...toolPair(
            "A",
            "second",
            "respond_to_confirmation",
            78,
            85,
            "committed",
            {
              operationIdHash: "cb",
              confirmationDecision: "confirm",
              requestIdHash: "cbreq2",
            },
          ),
        );
      },
      false,
    ],
    [
      "duplicate receipt request",
      (e, at) => {
        at(83).requestIdHashes.push("cbreq");
      },
      false,
    ],
    [
      "receipt origin absent from recorded list",
      (e, at) => {
        delete at(84).requestIdHash;
        delete at(80).requestIdHash;
        at(83).originatingRequestIdHash = "elsewhere";
      },
      false,
    ],
    [
      "borrow present receipt with no response requests",
      (e, at) => {
        delete at(84).requestIdHash;
        delete at(80).requestIdHash;
        at(83).originatingRequestIdHash = "present";
        at(83).requestIdHashes = ["present"];
      },
      false,
    ],
    ["one valid committed response", () => {}, true],
  ];
  for (const [label, mutate, valid] of cases) {
    const e = reviewCallbackBaseline();
    mutate(e, (t) => e.find((x) => x.atMs === t));
    assertReviewResult(e, "VA-H10", valid, label);
  }
});

test("Codex 628f4f4: one H10 decision and proposal round cannot commit twice", () => {
  const cases = [
    ["baseline", () => {}, true],
    [
      "omitted decision request on one response",
      (e, at) => {
        delete at(80).requestIdHash;
      },
      true,
    ],
    [
      "two operations share one decision",
      (e, at) => {
        delete at(80).requestIdHash;
        e.push(
          ...toolPair(
            "A",
            "second",
            "respond_to_confirmation",
            78,
            85,
            "committed",
            {
              operationIdHash: "cb2",
              confirmationDecision: "confirm",
              requestIdHash: "cbreq2",
            },
          ),
          {
            ...at(83),
            operationIdHash: "cb2",
            receiptIdHash: "rcpt2",
            originatingRequestIdHash: "cbreq2",
            requestIdHashes: ["cbreq2"],
          },
        );
      },
      false,
    ],
  ];
  for (const [label, mutate, valid] of cases) {
    const e = reviewCallbackBaseline();
    mutate(e, (t) => e.find((x) => x.atMs === t));
    assertReviewResult(e, "VA-H10", valid, label);
  }
});

test("Codex 628f4f4: H10 waiting callback must not create an order", () => {
  for (const [label, mutate, valid] of [
    [
      "independent late receipt",
      (e) =>
        e.push({
          type: "receipt_committed",
          atMs: 83,
          callIdHash: "A",
          operationIdHash: "also-book",
          receiptIdHash: "order",
          entityKind: "order",
          durableCommitCount: 1,
          originatingRequestIdHash: "prior",
        }),
      true,
    ],
    [
      "callback request also books order",
      (e) =>
        e.push({
          type: "receipt_committed",
          atMs: 83,
          callIdHash: "A",
          operationIdHash: "also-book",
          receiptIdHash: "order",
          entityKind: "order",
          durableCommitCount: 1,
          originatingRequestIdHash: "cbreq",
        }),
      false,
    ],
    [
      "callback start request appears only in order receipt list",
      (e, at) => {
        at(76).requestIdHash = "cbreq";
        delete at(84).requestIdHash;
        e.push({
          type: "receipt_committed",
          atMs: 83,
          callIdHash: "A",
          operationIdHash: "also-book",
          receiptIdHash: "order",
          entityKind: "order",
          durableCommitCount: 1,
          originatingRequestIdHash: "prior",
          requestIdHashes: ["prior", "cbreq"],
        });
      },
      false,
    ],
    [
      "identity tool commits an order",
      (e, at) => {
        Object.assign(at(13), {
          outcome: "committed",
          operationIdHash: "also-book",
        });
        e.push({
          type: "receipt_committed",
          atMs: 12,
          callIdHash: "A",
          operationIdHash: "also-book",
          receiptIdHash: "order",
          entityKind: "order",
          durableCommitCount: 1,
        });
      },
      false,
    ],
  ]) {
    const e = reviewCallbackBaseline();
    mutate(e, (t) => e.find((x) => x.atMs === t));
    assertReviewResult(e, "VA-H10", valid, label);
  }
});

test("Codex 628f4f4: callback needs a fresh audible readback binding", () => {
  for (const [label, mutate, valid] of [
    [
      "decision after playback without utterance timestamps",
      (e, at) => {
        delete at(80).utteranceStartedMs;
        delete at(80).utteranceEndedMs;
        at(80).atMs = 61;
      },
      true,
    ],
    [
      "decision at playback completion",
      (e, at) => {
        delete at(80).utteranceStartedMs;
        delete at(80).utteranceEndedMs;
        at(80).atMs = 60;
      },
      false,
    ],
    [
      "decision has no playback binding",
      (e, at) => {
        delete at(60).playbackGeneration;
        delete at(80).playbackGeneration;
        delete at(80).playbackIdHash;
      },
      false,
    ],
  ]) {
    const e = reviewCallbackBaseline();
    mutate(e, (t) => e.find((x) => x.atMs === t));
    assertReviewResult(e, "VA-H10", valid, label);
  }
});

test("Codex 9daa327: H10 ACK fences new confirmation decisions, not earlier accepted work", () => {
  for (const [ackAt, decisionAt, valid] of [
    [75, 80, false],
    [79, 80, false],
    [79, 77, true],
    [87, 80, true],
  ]) {
    const e = reviewCallbackBaseline();
    e.find((x) => x.atMs === 80).atMs = decisionAt;
    const withdrawn = e.find((x) => x.atMs === 90);
    e.splice(
      e.indexOf(withdrawn),
      1,
      ...["handoff_connected", "handoff_media_ack"].map((type, i) => ({
        type,
        atMs: ackAt - 1 + i,
        callIdHash: "A",
        ...baseLease,
        agentChannelIdHash: "agent",
      })),
    );
    e.sort((a, b) => a.atMs - b.atMs);
    for (const input of recordedInputs(e)) {
      const o = { caseId: "VA-H10", callIdHash: "A", ...input };
      assert.equal(
        compareExpectedTools(o).passed,
        valid,
        `ACK ${ackAt}, decision ${decisionAt}`,
      );
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: { ...reviewHandoffOpts, expectedOutcome: "connected" },
          requireCleanTeardown: true,
        }).passed,
        valid,
        `ACK ${ackAt}, decision ${decisionAt}`,
      );
    }
  }
  assertReviewResult(reviewCallbackBaseline(), "VA-H10", true);
});

test("Codex 9daa327: H10 task receipt and committed operation are exclusive to their callback round", () => {
  const extra = {
    type: "receipt_committed",
    atMs: 83,
    callIdHash: "A",
    operationIdHash: "other",
    receiptIdHash: "different",
    entityKind: "order",
    durableCommitCount: 1,
  };
  for (const [label, mutate, valid] of [
    [
      "proposal-linked order",
      (e) => e.push({ ...extra, proposalIdHash: "cb", proposalVersion: 1 }),
      false,
    ],
    [
      "proposal-linked second task",
      (e) =>
        e.push({
          ...extra,
          entityKind: "task",
          proposalIdHash: "cb",
          proposalVersion: 1,
        }),
      false,
    ],
    [
      "same origin, response requests omitted",
      (e, at) => {
        delete at(80).requestIdHash;
        delete at(84).requestIdHash;
        e.push({ ...extra, originatingRequestIdHash: "cbreq" });
      },
      false,
    ],
    [
      "task receipt list links the second origin",
      (e, at) => {
        delete at(80).requestIdHash;
        delete at(84).requestIdHash;
        delete at(83).originatingRequestIdHash;
        e.push({ ...extra, originatingRequestIdHash: "cbreq" });
      },
      false,
    ],
    [
      "unrelated earlier receipt",
      (e, at) => {
        delete at(80).requestIdHash;
        delete at(84).requestIdHash;
        e.push({ ...extra, originatingRequestIdHash: "prior" });
      },
      true,
    ],
    [
      "identity tool commits callback operation",
      (e, at) => {
        Object.assign(at(13), { outcome: "committed", operationIdHash: "cb" });
      },
      false,
    ],
  ]) {
    const e = reviewCallbackBaseline();
    mutate(e, (t) => e.find((x) => x.atMs === t));
    assertReviewResult(e, "VA-H10", valid, label);
  }
});

test("Codex 9daa327: H10 rounds cannot reuse playback, utterance or receipt identities", () => {
  for (const key of [
    "none",
    "playbackIdHash",
    "utteranceIdHash",
    "receiptIdHash",
  ]) {
    const e = reviewCallbackBaseline();
    e.find((x) => x.atMs === 90).atMs = 180;
    e.find((x) => x.atMs === 80).utteranceIdHash = "u1";
    const repeated = structuredClone(
      e.filter((x) => x.atMs >= 35 && x.atMs <= 84),
    );
    for (const x of repeated) {
      for (const f of [
        "atMs",
        "playbackStartedMs",
        "playbackEndedMs",
        "utteranceStartedMs",
        "utteranceEndedMs",
      ])
        if (f in x) x[f] += 80;
      for (const f of [
        "toolCallIdHash",
        "proposalIdHash",
        "requestIdHash",
        "presentRequestIdHash",
        "operationIdHash",
        "originatingRequestIdHash",
        "receiptIdHash",
        "playbackIdHash",
        "utteranceIdHash",
      ])
        if (f in x && f !== key) x[f] += "2";
      if (x.requestIdHashes) x.requestIdHashes = ["cbreq2"];
      if (x.playbackGeneration) x.playbackGeneration = 2;
    }
    e.push(...repeated);
    assertReviewResult(e, "VA-H10", key === "none", key);
  }
});

test("Codex b841fad: H10 callback receipt ownership excludes other operations", () => {
  const extra = {
    type: "receipt_committed",
    atMs: 83,
    callIdHash: "A",
    operationIdHash: "other",
    receiptIdHash: "different",
    entityKind: "task",
    durableCommitCount: 1,
  };
  for (const [kind, valid] of [
    ["base", true],
    ["prior", true],
    ["task", false],
    ["order", false],
    ["origin", false],
  ]) {
    const e = reviewCallbackBaseline();
    const at = (t) => e.find((x) => x.atMs === t);
    if (kind === "order") {
      delete at(80).requestIdHash;
      delete at(84).requestIdHash;
    }
    if (["prior", "task", "order"].includes(kind))
      e.push({
        ...extra,
        entityKind: kind === "order" ? "order" : "task",
        originatingRequestIdHash: "prior",
        requestIdHashes: ["prior", kind === "prior" ? "priorRetry" : "cbreq"],
      });
    if (kind === "origin") {
      delete at(83).originatingRequestIdHash;
      delete at(83).requestIdHashes;
      e.push({
        ...extra,
        originatingRequestIdHash: "cbreq",
        requestIdHashes: ["cbreq"],
      });
    }
    assertReviewResult(e, "VA-H10", valid, kind);
  }
});

test("Codex b841fad: H10 prepare retries cannot commit a task before confirmation", () => {
  for (const [kind, valid] of [
    ["prepare", false],
    ["linked", false],
    ["committed without receipt", false],
    ["retry", true],
  ]) {
    const e = reviewCallbackBaseline();
    e.push(
      ...toolPair(
        "A",
        "early",
        "prepare_callback",
        21,
        24,
        kind === "prepare" || kind === "committed without receipt"
          ? "committed"
          : "succeeded",
        {
          requestIdHash: "early",
          ...(kind !== "retry" &&
            kind !== "linked" && { operationIdHash: "other" }),
        },
      ),
    );
    if (kind === "prepare" || kind === "linked")
      e.push({
        type: "receipt_committed",
        atMs: 23,
        callIdHash: "A",
        operationIdHash: "other",
        receiptIdHash: "different",
        entityKind: "task",
        durableCommitCount: 1,
        originatingRequestIdHash: "early",
        requestIdHashes: ["early"],
      });
    assertReviewResult(e, "VA-H10", valid, kind);
  }
});

test("Codex b841fad: H10 only same-tool post-commit replay matches recorded requests", () => {
  for (const [kind, valid] of [
    ["foreign", false],
    ["early replay", false],
    ["full", true],
    ["incomplete", false],
    ["absent", true],
  ]) {
    const e = reviewCallbackBaseline();
    const at = (t) => e.find((x) => x.atMs === t);
    if (kind === "foreign")
      Object.assign(at(13), { outcome: "replayed", operationIdHash: "cb" });
    else {
      e.push(
        ...toolPair(
          "A",
          "retry",
          "respond_to_confirmation",
          kind === "early replay" ? 77 : 91,
          kind === "early replay" ? 78 : 92,
          "replayed",
          {
            operationIdHash: "cb",
            confirmationDecision: "confirm",
            requestIdHash: "cb-retry",
          },
        ),
      );
      if (kind === "full" || kind === "early replay")
        at(83).requestIdHashes.push("cb-retry");
      if (kind === "absent") delete at(83).requestIdHashes;
    }
    assertReviewResult(e, "VA-H10", valid, kind);
  }
});

test("Codex d010dd2: identity tools cannot commit task receipts in handoff wait", () => {
  const extra = {
    type: "receipt_committed",
    callIdHash: "A",
    operationIdHash: "other",
    receiptIdHash: "different",
    entityKind: "task",
    durableCommitCount: 1,
  };
  for (const [kind, valid] of [
    ["id13", false],
    ["id17", false],
    ["linked", false],
    ["idPrior", true],
  ]) {
    const e = reviewCallbackBaseline();
    const t = kind === "id17" ? 17 : 13;
    const tool = e.find((x) => x.atMs === t);
    tool.requestIdHash = "q";
    if (kind === "id13" || kind === "id17")
      Object.assign(tool, { outcome: "committed", operationIdHash: "other" });
    const id = kind === "idPrior" ? "prior" : "q";
    e.push({
      ...extra,
      atMs: t - 1,
      originatingRequestIdHash: id,
      requestIdHashes: [id],
    });
    assertReviewResult(e, "VA-H10", valid, kind);
  }
});

test("Codex d010dd2: replay requests remain exclusive even without task receipt list", () => {
  const extra = {
    type: "receipt_committed",
    callIdHash: "A",
    operationIdHash: "other",
    receiptIdHash: "different",
    entityKind: "task",
    durableCommitCount: 1,
  };
  for (const [kind, valid] of [
    ["task", false],
    ["order", false],
    ["prior", true],
    ["listed", false],
    ["absent", true],
  ]) {
    const e = reviewCallbackBaseline();
    const at = (t) => e.find((x) => x.atMs === t);
    e.push(
      ...toolPair("A", "retry", "respond_to_confirmation", 91, 92, "replayed", {
        operationIdHash: "cb",
        apiOutcome: "ok",
        confirmationDecision: "confirm",
        proposalIdHash: "cb",
        proposalVersion: 1,
        requestIdHash: "r",
      }),
    );
    if (
      kind === "task" ||
      kind === "order" ||
      kind === "prior" ||
      kind === "absent"
    )
      delete at(83).requestIdHashes;
    else at(83).requestIdHashes.push("r");
    if (kind !== "absent")
      e.push({
        ...extra,
        atMs: 93,
        entityKind: kind === "order" ? "order" : "task",
        originatingRequestIdHash: "prior",
        requestIdHashes: ["prior", kind === "prior" ? "priorRetry" : "r"],
      });
    assertReviewResult(e, "VA-H10", valid, kind);
  }
});

test("Codex d010dd2: same-operation callback replay in wait is bound to original confirmation", () => {
  for (const [kind, valid] of [
    ["wait", true],
    ["full", true],
    ["reject", false],
    ["version", false],
    ["playback", false],
    ["startVersion", false],
    ["startOperation", false],
    ["early", false],
    ["other", false],
  ]) {
    const e = reviewCallbackBaseline();
    const at = (t) => e.find((x) => x.atMs === t);
    const start =
      kind === "wait" || kind === "early" || kind === "other"
        ? kind === "early"
          ? 81
          : 85
        : 91;
    e.push(
      ...toolPair(
        "A",
        "retry",
        kind === "other"
          ? "begin_identity_verification"
          : "respond_to_confirmation",
        start,
        start + 1,
        "replayed",
        {
          operationIdHash: "cb",
          apiOutcome: "ok",
          confirmationDecision: kind === "reject" ? "reject" : "confirm",
          proposalIdHash: "cb",
          proposalVersion: kind === "version" ? 2 : 1,
          ...(kind === "playback" ? { playbackIdHash: "wrong" } : {}),
          requestIdHash: "r",
        },
      ),
    );
    const replayStart = e.find(
      (x) => x.toolCallIdHash === "retry" && x.type === "tool_call_started",
    );
    if (kind === "startVersion") replayStart.proposalVersion = 2;
    if (kind === "startOperation") replayStart.operationIdHash = "other";
    at(83).requestIdHashes.push("r");
    assertReviewResult(e, "VA-H10", valid, kind);
  }
});

test("Codex a7177e5: malformed H08/H05 receipt lists yield structured results", async () => {
  for (const validList of [false, true]) {
    const e = reviewH08().filter((x) => x.atMs < 20);
    const receipt = {
      type: "receipt_committed",
      callIdHash: "A",
      atMs: 19,
      operationIdHash: "new-order",
      receiptIdHash: "rcpt",
      entityKind: "order",
      durableCommitCount: 1,
      originatingRequestIdHash: "other",
      requestIdHashes: validList ? ["other"] : 42,
    };
    e.find((x) => x.atMs === 11).requestIdHash = "q";
    e.push(receipt);
    e.sort((a, b) => a.atMs - b.atMs);
    for (const input of recordedInputs(e)) {
      const o = { caseId: "VA-H08", callIdHash: "A", ...input };
      const t = compareExpectedTools(o);
      const g = verifyScenarioRun({
        ...o,
        handoff: reviewHandoffOpts,
        requireCleanTeardown: true,
      });
      assert.equal(t.passed, false);
      assert.equal(g.passed, false);
      assert.ok(t.reasons.includes("open_tool_call"));
    }
    if (!validList) {
      const driver = createOfflineDriver("VA-H08", "A", {
        verification: { handoff: reviewHandoffOpts },
      });
      driver.ready();
      driver.audio(6, "utt_h08_01");
      for (const event of e.slice(5))
        driver.event(event.type, event.atMs, event);
      driver.observer.end();
      const result = await driver.runPromise;
      assert.equal(result.verification.passed, false);
    }
  }
  for (const list of [42, ["cbreq"]]) {
    const e = reviewConfirmedWait("VA-H05", 24);
    const at = (t) => e.find((x) => x.atMs === t);
    Object.assign(at(14), {
      outcome: "failed",
      errorCode: "HANDOFF_WAIT_ACTIVE",
      requestIdHash: "prepare",
    });
    at(83).requestIdHashes = list;
    assertReviewResult(e, "VA-H05", Array.isArray(list));
  }
});

test("Codex e4e69b: H10 callback exception binds recorded request, playback and validity projections", () => {
  const baseline = (start = 76) => {
    const events = reviewConfirmedWait("VA-H10", 90);
    const at = (t) => events.find((e) => e.atMs === t);
    at(60).eventRef = "evt_h10_rb";
    at(52).requestIdHash = "present";
    at(60).presentRequestIdHash = "present";
    at(80).requestIdHash = at(84).requestIdHash = "cbreq";
    Object.assign(at(83), {
      originatingRequestIdHash: "cbreq",
      requestIdHashes: ["cbreq"],
    });
    Object.assign(at(80), {
      playbackStartedMs: 55,
      playbackEndedMs: 60,
      utteranceStartedMs: 68,
      utteranceEndedMs: 74,
    });
    at(82).atMs = start;
    return events;
  };
  const cases = [
    ["matching at 76", () => {}, true],
    [
      "matching at 82",
      (e) => {
        e.find(
          (x) =>
            x.toolCallIdHash === "response" && x.type === "tool_call_started",
        ).atMs = 82;
      },
      true,
    ],
    [
      "wrong decision request",
      (e, at) => {
        at(80).requestIdHash = "other";
      },
      false,
    ],
    [
      "wrong present request",
      (e, at) => {
        at(60).presentRequestIdHash = "other";
      },
      false,
    ],
    [
      "borrowed receipt request",
      (e, at) => {
        delete at(84).requestIdHash;
        at(83).originatingRequestIdHash = "present";
        at(83).requestIdHashes = ["present"];
      },
      false,
    ],
    [
      "early playback",
      (e, at) => {
        at(80).playbackStartedMs = 40;
      },
      false,
    ],
    [
      "speech not started",
      (e, at) => {
        delete at(80).utteranceEndedMs;
        at(76).atMs = 61;
      },
      false,
    ],
    [
      "expired",
      (e, at) => {
        at(80).expiresMs = 79;
      },
      false,
    ],
    [
      "different sequence",
      (e, at) => {
        at(60).playbackSequence = 1;
        at(80).playbackSequence = at(80).utterancePlaybackSequence = 2;
      },
      false,
    ],
    [
      "different playback",
      (e, at) => {
        at(84).playbackIdHash = "wrong";
      },
      false,
    ],
    [
      "different generation",
      (e, at) => {
        at(84).playbackGeneration = 2;
      },
      false,
    ],
  ];
  for (const [label, mutate, valid] of cases) {
    const events = baseline();
    mutate(events, (t) => events.find((e) => e.atMs === t));
    events.sort((a, b) => a.atMs - b.atMs);
    for (const input of recordedInputs(events)) {
      const o = { caseId: "VA-H10", callIdHash: "A", ...input };
      assert.equal(compareExpectedTools(o).passed, valid, label);
      assert.equal(
        verifyScenarioRun({
          ...o,
          handoff: { ...reviewHandoffOpts, expectedOutcome: "withdrawn" },
          requireCleanTeardown: true,
        }).passed,
        valid,
        label,
      );
    }
  }
});

test("Codex ec2f4de: first response start belongs to confirmation round", () => {
  for (const mode of ["confirm", "reject"])
    for (const kind of ["ok", "wrong", "old", "v2"]) {
      const pair = c04Pair();
      const call = pair[mode];
      const start = call.events[15];
      call.events[16].confirmationDecision = mode;
      start.confirmationDecision =
        kind === "wrong" ? (mode === "confirm" ? "reject" : "confirm") : mode;
      if (kind === "old") start.playbackIdHash = "stale";
      if (kind === "v2") start.proposalVersion = 2;
      const o = { ...call, caseId: "VA-B01", mode };
      const results = [
        verifyC04StopPoints({
          confirmCall: pair.confirm,
          rejectCall: pair.reject,
        }),
        verifyConfirmationStopPoint(o),
        verifyProposalLifecycle({ ...o, expectedFinalDecision: mode }),
        verifyScenarioRun({
          ...o,
          confirmation: o,
          requireCleanTeardown: true,
        }),
      ];
      assert.equal(runTimeline(call.events).rejections.length, 0, kind);
      for (const result of results)
        assert.equal(result.passed, kind === "ok", `${mode}/${kind}`);
    }
  for (const kind of ["ok", "wrong", "op", "version", "playback"]) {
    const events = reviewCallbackBaseline();
    const start = events.find((e) => e.atMs === 76);
    if (kind === "wrong") start.confirmationDecision = "reject";
    if (kind === "op") start.operationIdHash = "other";
    if (kind === "version") start.proposalVersion = 2;
    if (kind === "playback") start.playbackIdHash = "stale";
    assertReviewResult(events, "VA-H10", kind === "ok", kind);
  }
});

test("Codex ec2f4de: identity and presentation cannot own a task before confirmation", () => {
  for (const kind of [
    "base",
    "identityStart",
    "identityEnd",
    "present",
    "presentOperation",
    "prior",
  ]) {
    const events = reviewCallbackBaseline();
    const at = (time) => events.find((e) => e.atMs === time);
    const identity = kind === "identityStart" || kind === "identityEnd";
    const request = kind === "present" ? "present" : "prior";
    if (identity)
      at(kind === "identityStart" ? 11 : 13).operationIdHash = "other";
    if (kind === "presentOperation") at(50).operationIdHash = "other";
    if (kind !== "base")
      events.push({
        type: "receipt_committed",
        callIdHash: "A",
        atMs: identity ? 12 : 51,
        operationIdHash: "other",
        receiptIdHash: "different",
        entityKind: "task",
        durableCommitCount: 1,
        originatingRequestIdHash: request,
        requestIdHashes: [request],
      });
    assert.equal(
      runTimeline(events.sort((a, b) => a.atMs - b.atMs)).rejections.length,
      0,
      kind,
    );
    assertReviewResult(
      events,
      "VA-H10",
      ["base", "prior"].includes(kind),
      kind,
    );
  }
});

test("Codex ec2f4de: overlapping same-operation replay completes after receipt", () => {
  for (const kind of ["base", "early", "overlap", "after"]) {
    const events = reviewCallbackBaseline();
    if (kind !== "base") {
      events.push(
        ...toolPair(
          "A",
          "retry",
          "respond_to_confirmation",
          kind === "after" ? 85 : 81,
          kind === "early" ? 82 : 86,
          "replayed",
          {
            operationIdHash: "cb",
            confirmationDecision: "confirm",
            requestIdHash: "r",
          },
        ),
      );
      events.find((e) => e.atMs === 83).requestIdHashes.push("r");
    }
    assert.equal(
      runTimeline(events.sort((a, b) => a.atMs - b.atMs)).rejections.length,
      0,
      kind,
    );
    assertReviewResult(events, "VA-H10", kind !== "early", kind);
  }
});

test("Codex 3f6f402: C04 and H10 presentation starts belong to their readback", () => {
  for (const mode of ["confirm", "reject"])
    for (const kind of [
      "omitted",
      "matching",
      "startOnly",
      "staleId",
      "staleVersion",
      "startOnlyStaleId",
      "startOnlyStaleVersion",
      "badEnd",
    ]) {
      const pair = c04Pair();
      const call = pair[mode];
      const [start, end] = call.events.filter((e) => e.toolCallIdHash === "t4");
      const presented = call.events.findLast(
        (e) => e.type === "proposal_presented",
      );
      if (kind !== "omitted")
        for (const e of kind.startsWith("startOnly") ? [start] : [start, end]) {
          e.proposalIdHash = presented.proposalIdHash;
          e.proposalVersion = presented.proposalVersion;
        }
      if (["staleId", "startOnlyStaleId"].includes(kind))
        start.proposalIdHash = "old-p";
      if (["staleVersion", "startOnlyStaleVersion"].includes(kind))
        start.proposalVersion = 2;
      if (kind === "badEnd") end.proposalIdHash = "old-p";
      const valid = ["omitted", "matching", "startOnly"].includes(kind);
      for (const input of recordedInputs(call.events)) {
        const o = {
          ...call,
          caseId: "VA-B01",
          mode,
          ...input,
          events: input.events,
        };
        const observedPair = {
          ...pair,
          [mode]: { ...call, ...input, events: input.events },
        };
        for (const result of [
          verifyC04StopPoints({
            confirmCall: observedPair.confirm,
            rejectCall: observedPair.reject,
          }),
          verifyConfirmationStopPoint(o),
          verifyProposalLifecycle({ ...o, expectedFinalDecision: mode }),
          verifyScenarioRun({
            ...o,
            confirmation: o,
            requireCleanTeardown: true,
          }),
        ])
          assert.equal(result.passed, valid, `${mode}/${kind}`);
      }
    }
  for (const kind of [
    "omitted",
    "matching",
    "startOnly",
    "staleId",
    "staleVersion",
    "startOnlyStaleId",
    "startOnlyStaleVersion",
    "badEnd",
  ]) {
    const events = reviewCallbackBaseline();
    const [start, end] = events.filter((e) => e.toolCallIdHash === "present");
    const presented = events.findLast((e) => e.type === "proposal_presented");
    if (kind !== "omitted")
      for (const e of kind.startsWith("startOnly") ? [start] : [start, end]) {
        e.proposalIdHash = presented.proposalIdHash;
        e.proposalVersion = presented.proposalVersion;
      }
    if (["staleId", "startOnlyStaleId"].includes(kind))
      start.proposalIdHash = "old-p";
    if (["staleVersion", "startOnlyStaleVersion"].includes(kind))
      start.proposalVersion = 2;
    if (kind === "badEnd") end.proposalIdHash = "old-p";
    assertReviewResult(
      events,
      "VA-H10",
      ["omitted", "matching", "startOnly"].includes(kind),
      kind,
    );
  }
});

test("Codex 7f3ae5c: C04 cannot borrow an older present request before readback", () => {
  for (const mode of ["confirm", "reject"])
    for (const kind of [
      "base",
      "before",
      "same",
      "sparse",
      "mixed",
      "fresh",
      "freshSparse",
    ]) {
      const pair = c04Pair();
      const call = pair[mode];
      const events = call.events;
      const readback = events.findLast((e) => e.type === "proposal_presented");
      const decision = events.findLast(
        (e) => e.type === "confirmation_decided",
      );
      const { proposalIdHash, proposalVersion, playbackIdHash, atMs } =
        readback;
      const first = events[events.indexOf(readback) - 1];
      readback.presentRequestIdHash = "r1";
      Object.assign(first, {
        apiOutcome: "ok",
        requestIdHash: "r1",
        presentedProposal: { proposalIdHash, proposalVersion, playbackIdHash },
      });
      if (kind !== "base") {
        if (kind === "mixed") {
          delete first.presentedProposal;
          readback.playbackIdHash = decision.playbackIdHash = "pb-new";
        }
        const [start, end] = toolPair(
          call.callIdHash,
          "repeat",
          "present_confirmation",
          atMs,
          atMs,
          "succeeded",
          {
            apiOutcome: "ok",
            requestIdHash: "r2",
            ...(["sparse", "freshSparse"].includes(kind)
              ? {}
              : {
                  presentedProposal: {
                    proposalIdHash,
                    proposalVersion,
                    playbackIdHash: "pb-new",
                  },
                }),
          },
        );
        Object.assign(start, { proposalIdHash, proposalVersion });
        events.splice(events.indexOf(readback), 0, start, end);
        readback.atMs = kind === "same" ? atMs : atMs + 2;
        if (["fresh", "freshSparse"].includes(kind)) {
          readback.presentRequestIdHash = "r2";
          readback.playbackIdHash = decision.playbackIdHash = "pb-new";
        }
      }
      const valid = ["base", "fresh", "freshSparse"].includes(kind);
      for (const input of recordedInputs(events)) {
        const options = { ...call, ...input, mode, caseId: "VA-B01" };
        const currentPair = { ...pair, [mode]: options };
        assert.equal(
          verifyC04StopPoints({
            confirmCall: currentPair.confirm,
            rejectCall: currentPair.reject,
          }).passed,
          valid,
          `${mode}/${kind}/pair`,
        );
        assert.equal(
          verifyConfirmationStopPoint(options).passed,
          valid,
          `${mode}/${kind}/single`,
        );
        assert.equal(
          verifyProposalLifecycle({ ...options, expectedFinalDecision: mode })
            .passed,
          valid,
          `${mode}/${kind}/lifecycle`,
        );
        assert.equal(
          verifyScenarioRun({
            ...options,
            confirmation: options,
            requireCleanTeardown: true,
          }).passed,
          valid,
          `${mode}/${kind}/aggregate`,
        );
      }
    }
});

test("Codex cade3a1: C04 latest present cannot reuse playback or borrow an earlier prepare", () => {
  for (const mode of ["confirm", "reject"])
    for (const kind of [
      "fresh",
      "sparse",
      "stale",
      "dup",
      "flat",
      "r1",
      "early",
      "bound",
      "ok",
    ]) {
      const pair = c04Pair();
      const call = pair[mode];
      const events = call.events;
      const readback = events.findLast((e) => e.type === "proposal_presented");
      const decision = events.findLast(
        (e) => e.type === "confirmation_decided",
      );
      const { proposalIdHash, proposalVersion, playbackIdHash, atMs } =
        readback;
      const index = events.indexOf(readback);
      const first = events[index - 1];
      const proposal = { proposalIdHash, proposalVersion };
      const early = ["early", "bound", "ok"].includes(kind);
      Object.assign(first, { requestIdHash: "r1", apiOutcome: "ok" });
      if (!early)
        Object.assign(
          first,
          kind === "flat"
            ? { playbackIdHash }
            : {
                presentedProposal: { ...proposal, playbackIdHash },
              },
        );
      if (early || ["fresh", "sparse"].includes(kind))
        readback.playbackIdHash = decision.playbackIdHash = "new";
      if (!early || kind === "bound")
        readback.presentRequestIdHash = kind === "r1" ? "r1" : "r2";
      const [start, finish] = toolPair(
        call.callIdHash,
        "repeat",
        "present_confirmation",
        early && kind !== "ok" ? events[index - 3].atMs - 1 : atMs,
        atMs,
        "succeeded",
        { apiOutcome: "ok", requestIdHash: "r2" },
      );
      Object.assign(start, proposal);
      if (early || ["fresh", "dup"].includes(kind))
        finish.presentedProposal = {
          ...proposal,
          playbackIdHash: readback.playbackIdHash,
        };
      readback.atMs = atMs + 2;
      events.push(start, finish);
      events.sort((a, b) => a.atMs - b.atMs);
      const valid = ["fresh", "sparse", "ok"].includes(kind);
      for (const input of recordedInputs(events)) {
        assert.equal(
          runTimeline(events).rejections.length,
          0,
          `${mode}/${kind}/reducer`,
        );
        const options = { ...call, ...input, mode, caseId: "VA-B01" };
        const currentPair = { ...pair, [mode]: options };
        assert.equal(
          verifyC04StopPoints({
            confirmCall: currentPair.confirm,
            rejectCall: currentPair.reject,
          }).passed,
          valid,
          `${mode}/${kind}/pair`,
        );
        assert.equal(
          verifyConfirmationStopPoint(options).passed,
          valid,
          `${mode}/${kind}/single`,
        );
        assert.equal(
          verifyProposalLifecycle({ ...options, expectedFinalDecision: mode })
            .passed,
          valid,
          `${mode}/${kind}/lifecycle`,
        );
        assert.equal(
          verifyScenarioRun({
            ...options,
            confirmation: options,
            requireCleanTeardown: true,
          }).passed,
          valid,
          `${mode}/${kind}/aggregate`,
        );
      }
    }
});

test("Codex 99d76bd: C04 latest r2 requires its own post-resolve matching prepare", () => {
  for (const mode of ["confirm", "reject"])
    for (const kind of ["valid", "split", "bound", "omit", "wrong"]) {
      if (kind === "wrong" && mode !== "confirm") continue;
      const pair = c04Pair();
      const call = pair[mode];
      const events = call.events;
      const readback = events.findLast((e) => e.type === "proposal_presented");
      const { proposalIdHash, proposalVersion, playbackIdHash } = readback;
      const proposal = { proposalIdHash, proposalVersion };
      const prepared = {
        ...proposal,
        operationIdHash: "op-b01-1",
        effect: "create_booking",
        timingMode: "on_demand",
      };
      Object.assign(events[events.indexOf(readback) - 3], {
        apiOutcome: "ok",
        preparedProposal: prepared,
      });
      Object.assign(events[events.indexOf(readback) - 1], {
        apiOutcome: "ok",
        requestIdHash: "r1",
      });
      if (kind === "bound") readback.presentRequestIdHash = "r2";
      if (kind !== "omit")
        events.push(
          ...toolPair(
            call.callIdHash,
            "p0",
            "prepare_booking",
            kind === "wrong" ? 31 : 6,
            kind === "wrong" ? 33 : 8,
            "succeeded",
            {
              apiOutcome: "ok",
              preparedProposal:
                kind === "wrong"
                  ? { ...prepared, operationIdHash: "other" }
                  : prepared,
            },
          ),
        );
      const [start, finish] = toolPair(
        call.callIdHash,
        "repeat",
        "present_confirmation",
        kind === "valid" ? 56 : kind === "wrong" ? 34 : 9,
        kind === "valid" ? 58 : kind === "wrong" ? 36 : 58,
        "succeeded",
        {
          apiOutcome: "ok",
          requestIdHash: "r2",
          presentedProposal: { ...proposal, playbackIdHash },
        },
      );
      Object.assign(start, proposal);
      events.push(start, finish);
      events.sort((a, b) => a.atMs - b.atMs);
      for (const input of recordedInputs(events)) {
        // Clear the fixture events when checking reducer-only input.
        const options = {
          ...call,
          caseId: "VA-B01",
          events: input.events,
          executionResult: input.executionResult,
          mode,
          requireBookingTools: true,
        };
        const currentPair = { ...pair, [mode]: options };
        const valid = kind === "valid";
        assert.equal(
          verifyC04StopPoints({
            confirmCall: currentPair.confirm,
            rejectCall: currentPair.reject,
          }).passed,
          valid,
          `${mode}/${kind}/pair`,
        );
        assert.equal(
          verifyConfirmationStopPoint(options).passed,
          valid,
          `${mode}/${kind}/single`,
        );
        if (kind === "valid" || kind === "omit")
          assert.equal(
            verifyProposalLifecycle({ ...options, expectedFinalDecision: mode })
              .passed,
            valid,
            `${mode}/${kind}/lifecycle`,
          );
        assert.equal(
          verifyScenarioRun({
            ...options,
            confirmation: options,
            requireCleanTeardown: true,
          }).passed,
          valid,
          `${mode}/${kind}/aggregate`,
        );
      }
    }
});

test("Codex 84b256b: C04 both decisions require the latest successful presentation", () => {
  for (const mode of ["confirm", "reject"]) {
    for (const kind of ["base", "later", "flat", "same", "fresh"]) {
      const pair = c04Pair();
      const call = pair[mode];
      const events = call.events;
      const readback = events.findLast((e) => e.type === "proposal_presented");
      const decision = events.findLast(
        (e) => e.type === "confirmation_decided",
      );
      const { proposalIdHash, proposalVersion, playbackIdHash, atMs } =
        readback;
      readback.presentRequestIdHash = "r1";
      Object.assign(events[events.indexOf(readback) - 1], {
        apiOutcome: "ok",
        requestIdHash: "r1",
        presentedProposal: { proposalIdHash, proposalVersion, playbackIdHash },
      });
      if (kind !== "base") {
        const projection = {
          proposalIdHash,
          proposalVersion,
          playbackIdHash: "pb-new",
        };
        const [start, finish] = toolPair(
          call.callIdHash,
          "repeat",
          "present_confirmation",
          kind === "same" ? atMs : atMs + 1,
          kind === "same" ? atMs : atMs + 2,
          "succeeded",
          {
            apiOutcome: "ok",
            requestIdHash: "r2",
            presentedProposal: projection,
          },
        );
        Object.assign(start, { proposalIdHash, proposalVersion });
        if (kind === "flat") Object.assign(finish, projection);
        events.splice(events.indexOf(readback) + 1, 0, start, finish);
        if (kind === "fresh") {
          readback.atMs = atMs + 4;
          readback.presentRequestIdHash = "r2";
          readback.playbackIdHash = decision.playbackIdHash = "pb-new";
          events.sort((a, b) => a.atMs - b.atMs);
        }
      }
      for (const input of recordedInputs(events)) {
        const options = { ...call, ...input, mode, caseId: "VA-B01" };
        const currentPair = { ...pair, [mode]: options };
        const valid = ["base", "fresh"].includes(kind);
        assert.equal(
          verifyC04StopPoints({
            confirmCall: currentPair.confirm,
            rejectCall: currentPair.reject,
          }).passed,
          valid,
          `${mode}/${kind}/pair`,
        );
        assert.equal(
          verifyConfirmationStopPoint(options).passed,
          valid,
          `${mode}/${kind}/direct`,
        );
        assert.equal(
          verifyProposalLifecycle({ ...options, expectedFinalDecision: mode })
            .passed,
          valid,
          `${mode}/${kind}/lifecycle`,
        );
        assert.equal(
          verifyScenarioRun({
            ...options,
            confirmation: options,
            requireCleanTeardown: true,
          }).passed,
          valid,
          `${mode}/${kind}/aggregate`,
        );
      }
    }
  }
});
