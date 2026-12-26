// VCS-INTEGRATION-001-DEV-7: VA-R05 passes only on one causal chain.
//
// At dev 5aa3009506 the verdict was four independent "was it seen" checks. The
// fully reversed timeline in the first test, and every other sequence here that
// contains all four events, answered
// { status: "pass", reason: "verified_late_terminal_receipt_after_barge_in_with_output_fence" }.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createApiObserverCore,
  projectToolExecutionObservation,
} from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { hashOpaqueId } from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { createLiveObservationBridge } from "../../../tools/voice-d2-live-provider/live-observation-bridge.mjs";
import {
  statesFinalResult,
  validateEvidenceEvent,
} from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";

const CASE_ID = "VA-R05";
const PASS_REASON =
  "verified_late_terminal_receipt_after_barge_in_with_output_fence";
const BROKEN_REASON = "interruption_chain_out_of_order_or_not_bound";
const MISSING_REASON = "missing_barge_in_fence_or_terminal_receipt_convergence";
const LINKS = [
  "operation_accepted",
  "caller_interrupted",
  "output_fenced",
  "terminal_receipt_observed",
];

const session = hashOpaqueId("session");
const otherSession = hashOpaqueId("other-session");
const connection = hashOpaqueId("connection");
const otherConnection = hashOpaqueId("other-connection");
const operation = hashOpaqueId("operation");
const otherOperation = hashOpaqueId("other-operation");
const pendingCall = hashOpaqueId("pending-call");
const statusCall = hashOpaqueId("status-call");
const CANDIDATE_SHA = "a".repeat(40);

function evaluate(events, apiObservations, options = {}) {
  return evaluateAllCases({
    selectedCases: [CASE_ID],
    dryRun: false,
    events,
    apiObservations,
    ...options,
  })[CASE_ID];
}

/** The complete chain, as the events and API answers a real run leaves. */
function chain() {
  const answer = (row) => ({
    case_id: CASE_ID,
    kind: "tool_execution",
    status_code: 201,
    has_receipt: true,
    session_sha256: session,
    operation_ref_sha256: operation,
    ...row,
  });
  return {
    events: [
      { event_type: "session_opened", correlation_sha256: connection },
      {
        event_type: "operation_accepted",
        correlation_sha256: pendingCall,
        session_sha256: session,
        operation_ref_sha256: operation,
      },
      {
        event_type: "caller_interrupted",
        correlation_sha256: connection,
        session_sha256: session,
      },
      {
        event_type: "output_fenced",
        correlation_sha256: connection,
        session_sha256: session,
      },
      {
        event_type: "terminal_receipt_observed",
        correlation_sha256: statusCall,
        session_sha256: session,
        operation_ref_sha256: operation,
      },
    ].map((event, index) => ({
      case_id: CASE_ID,
      elapsed_ms: (index + 1) * 100,
      ...event,
    })),
    api: [
      answer({
        tool_name: "respond_to_confirmation",
        call_id_sha256: pendingCall,
        outcome: "pending",
        error_code: "OPERATION_PENDING",
        operation_status: "unknown",
      }),
      answer({
        tool_name: "get_operation_status",
        call_id_sha256: statusCall,
        outcome: "ok",
        operation_status: "succeeded",
      }),
    ],
  };
}

const eventOf = (run, type) =>
  run.events.find((event) => event.event_type === type);

/** Evaluates a changed chain. Every event goes through the public contract. */
function verdictOf(change = () => {}) {
  const run = chain();
  change(run);
  return evaluate(run.events.map(validateEvidenceEvent), run.api);
}

/** Array order is `types`; the clock keeps rising unless told otherwise. */
function reorder(run, types, elapsed = (index) => (index + 1) * 100) {
  run.events = types.map((type, index) => ({
    ...eventOf(run, type),
    elapsed_ms: elapsed(index),
  }));
}

test("the reversed timeline that used to pass no longer does", () => {
  const events = [...LINKS].reverse().map((event_type, index) =>
    validateEvidenceEvent({
      case_id: CASE_ID,
      event_type,
      elapsed_ms: (index + 1) * 100,
    }),
  );
  const { status, reason } = evaluate(events, []);
  assert.deepEqual(
    { status, reason },
    { status: "fail", reason: BROKEN_REASON },
  );

  // The same order is refused with every id and both API answers in place.
  const bound = verdictOf((run) =>
    reorder(run, ["session_opened", ...[...LINKS].reverse()]),
  );
  assert.equal(bound.status, "fail");
  assert.equal(bound.reason, BROKEN_REASON);
});

test("one bound chain in order passes, also within a single millisecond", () => {
  for (const elapsed of [undefined, () => 700]) {
    const result = verdictOf((run) =>
      reorder(run, ["session_opened", ...LINKS], elapsed),
    );
    assert.equal(result.status, "pass");
    assert.equal(result.reason, PASS_REASON);
    assert.deepEqual(
      result.subchecks,
      LINKS.map((name) => ({ name, passed: true })),
    );
  }
  for (const state of ["rejected", "failed"]) {
    const result = verdictOf((run) => (run.api[1].operation_status = state));
    assert.equal(result.status, "pass", state);
  }
  // The operation's state makes the receipt final, whatever else is answered.
  const refused = verdictOf((run) =>
    Object.assign(run.api[1], {
      tool_name: "respond_to_confirmation",
      outcome: "rejected",
      error_code: "IDENTITY_REQUIRED",
      operation_status: "failed",
    }),
  );
  assert.equal(refused.status, "pass");
  for (const state of ["accepted", "pending", "unknown"]) {
    const result = verdictOf((run) => (run.api[0].operation_status = state));
    assert.equal(result.status, "pass", `left open as ${state}`);
  }
});

test("every other order of the four events fails, also within a single millisecond", () => {
  const orders = (items) =>
    items.length < 2
      ? [items]
      : items.flatMap((item, index) =>
          orders(items.filter((_, other) => other !== index)).map((rest) => [
            item,
            ...rest,
          ]),
        );
  const wrong = orders(LINKS).filter((o) => o.join() !== LINKS.join());
  assert.equal(wrong.length, 23);
  for (const order of wrong) {
    for (const elapsed of [undefined, () => 700]) {
      const result = verdictOf((run) =>
        reorder(run, ["session_opened", ...order], elapsed),
      );
      assert.equal(result.status, "fail", order.join(" > "));
      assert.equal(result.reason, BROKEN_REASON);
    }
  }
});

const BROKEN_CHAINS = {
  "a clock running against the order": (run) =>
    (eventOf(run, "output_fenced").elapsed_ms = 50),
  "the call opened only after the operation": (run) =>
    reorder(run, ["operation_accepted", "session_opened", ...LINKS.slice(1)]),
  "no call opened": (run) => run.events.shift(),

  "the interruption in another session": (run) =>
    (eventOf(run, "caller_interrupted").session_sha256 = otherSession),
  "the fence in another session": (run) =>
    (eventOf(run, "output_fenced").session_sha256 = otherSession),
  "interruption and fence together in another session": (run) => {
    eventOf(run, "caller_interrupted").session_sha256 = otherSession;
    eventOf(run, "output_fenced").session_sha256 = otherSession;
  },
  "the receipt in another session": (run) => {
    eventOf(run, "terminal_receipt_observed").session_sha256 = otherSession;
    run.api[1].session_sha256 = otherSession;
  },
  "the operation in another session": (run) => {
    eventOf(run, "operation_accepted").session_sha256 = otherSession;
    run.api[0].session_sha256 = otherSession;
  },

  "the interruption on another connection": (run) =>
    (eventOf(run, "caller_interrupted").correlation_sha256 = otherConnection),
  "the fence on another connection": (run) =>
    (eventOf(run, "output_fenced").correlation_sha256 = otherConnection),
  "interruption and fence on a connection this case never opened": (run) => {
    eventOf(run, "caller_interrupted").correlation_sha256 = otherConnection;
    eventOf(run, "output_fenced").correlation_sha256 = otherConnection;
  },

  "the receipt of another operation": (run) => {
    eventOf(run, "terminal_receipt_observed").operation_ref_sha256 =
      otherOperation;
    run.api[1].operation_ref_sha256 = otherOperation;
  },
  "a receipt event relabelled from another operation's answer": (run) =>
    (run.api[1].operation_ref_sha256 = otherOperation),
  "a receipt event relabelled from another session's answer": (run) =>
    (run.api[1].session_sha256 = otherSession),

  "a pending event relabelled from another operation's answer": (run) =>
    (run.api[0].operation_ref_sha256 = otherOperation),
  "a pending event relabelled from another session's answer": (run) =>
    (run.api[0].session_sha256 = otherSession),

  "a pending event with no API answer": (run) => run.api.shift(),
  "a receipt event with no API answer": (run) => run.api.pop(),
  "an API answer of another case": (run) => (run.api[0].case_id = "VA-R06"),
  "a first answer that was never pending": (run) => (run.api[0].outcome = "ok"),
  "a pending answer the API refused": (run) => (run.api[0].status_code = 503),
  "a receipt answer the API refused": (run) => (run.api[1].status_code = 503),
  "a pending answer from another tool": (run) =>
    (run.api[0].tool_name = "prepare_booking"),
  "a pending answer that does not say the operation is open": (run) =>
    delete run.api[0].operation_status,
  "a pending answer that also states the final result by another field": (
    run,
  ) =>
    (run.api[0].related_operations = [
      { operation_ref_sha256: operation, operation_status: "failed" },
    ]),
  "an operation that is still unknown": (run) =>
    (run.api[1].operation_status = "unknown"),
  "an operation that is still pending": (run) =>
    (run.api[1].operation_status = "pending"),
  "an operation that is only accepted": (run) =>
    (run.api[1].operation_status = "accepted"),
  "an operation whose state was not observed": (run) =>
    delete run.api[1].operation_status,

  "a receipt already read before the interruption, then read again": (run) =>
    run.api.splice(1, 0, {
      ...run.api[1],
      call_id_sha256: hashOpaqueId("earlier-status-call"),
    }),
  "a final answer that has no receipt": (run) =>
    (run.api[1].has_receipt = false),
  "a receipt answered before the operation was pending": (run) =>
    run.api.reverse(),
  "the receipt's call answered twice": (run) => run.api.push({ ...run.api[1] }),
  "the pending call answered twice": (run) => run.api.push({ ...run.api[0] }),
  "the pending call's own answer standing in for the receipt": (run) => {
    eventOf(run, "terminal_receipt_observed").correlation_sha256 = pendingCall;
    run.api[1].call_id_sha256 = pendingCall;
  },

  "digests of different kinds that happen to be equal": (run) => {
    // One value everywhere proves no link: the connection was never opened.
    for (const event of run.events.slice(1)) {
      event.correlation_sha256 = session;
      event.session_sha256 = session;
      if (event.operation_ref_sha256) event.operation_ref_sha256 = session;
    }
  },
};
for (const state of ["succeeded", "rejected", "failed"]) {
  BROKEN_CHAINS[`a pending answer whose operation has already ${state}`] = (
    run,
  ) => (run.api[0].operation_status = state);
  // An answer before the late receipt that already states the same result.
  for (const [name, earlier] of Object.entries({
    "a rejected confirmation": {
      outcome: "rejected",
      error_code: "IDENTITY_REQUIRED",
      operation_status: state,
    },
    "a second pending answer": {
      outcome: "pending",
      error_code: "OPERATION_PENDING",
      operation_status: state,
    },
    "an answer about the cancellation": {
      tool_name: "get_operation_status",
      operation_ref_sha256: otherOperation,
      operation_status: "succeeded",
      related_operations: [
        { operation_ref_sha256: operation, operation_status: state },
      ],
    },
  })) {
    BROKEN_CHAINS[`the result ${state} already stated by ${name}`] = (run) =>
      run.api.splice(1, 0, {
        ...run.api[1],
        tool_name: "respond_to_confirmation",
        call_id_sha256: hashOpaqueId("earlier-call"),
        ...earlier,
      });
  }
}
for (const type of LINKS) {
  BROKEN_CHAINS[`${type} replayed`] = (run) =>
    run.events.push({ ...eventOf(run, type), elapsed_ms: 900 });
  BROKEN_CHAINS[`${type} without its session`] = (run) =>
    delete eventOf(run, type).session_sha256;
  BROKEN_CHAINS[`${type} without its call or connection`] = (run) =>
    delete eventOf(run, type).correlation_sha256;
}
for (const type of ["operation_accepted", "terminal_receipt_observed"]) {
  BROKEN_CHAINS[`${type} without its operation`] = (run) =>
    delete eventOf(run, type).operation_ref_sha256;
}

for (const [name, change] of Object.entries(BROKEN_CHAINS)) {
  test(`VA-R05 fails with all four events present but ${name}`, () => {
    const result = verdictOf(change);
    assert.equal(result.status, "fail");
    assert.equal(result.reason, BROKEN_REASON);
  });
}

/** The chain with both database reads that job-runner.mjs requires. */
function persistedVerdict(change = () => {}, options = {}) {
  const run = chain();
  const read = (elapsed_ms, row) => ({
    case_id: CASE_ID,
    event_type: "persisted_operation_read",
    elapsed_ms,
    session_sha256: session,
    operation_ref_sha256: operation,
    ...row,
  });
  const open = read(450, {
    state: "open",
    receipt_count: 0,
    result_event_count: 0,
    last_event_sequence: 5,
  });
  const final = read(550, {
    state: "succeeded",
    receipt_count: 1,
    result_event_count: 1,
    result_event_sequence: 6,
    last_event_sequence: 7,
  });
  run.events.splice(4, 0, open);
  run.events.push(final);
  Object.assign(run, { open, final });
  change(run);
  return evaluate(run.events, run.api, {
    requirePersistedOperation: true,
    ...options,
  });
}

test("the database has to agree that the operation was open behind the fence and finished once after it", () => {
  const passed = persistedVerdict();
  assert.equal(passed.status, "pass");
  assert.equal(passed.reason, PASS_REASON);
  assert.deepEqual(passed.subchecks, [
    ...LINKS.slice(0, 3).map((name) => ({ name, passed: true })),
    {
      name: "operation_open_after_fence",
      passed: true,
      last_event_sequence: 5,
    },
    { name: LINKS[3], passed: true },
    {
      name: "terminal_receipt_persisted_once",
      passed: true,
      result_event_sequence: 6,
    },
  ]);

  const without = (row) => (run) =>
    run.events.splice(run.events.indexOf(run[row]), 1);
  const move = (row, index, elapsed_ms) => (run) => {
    without(row)(run);
    run.events.splice(index, 0, Object.assign(run[row], { elapsed_ms }));
  };
  const set = (row, change) => (run) => Object.assign(run[row], change);
  for (const [name, change] of Object.entries({
    "no read at all": (run) => (without("open")(run), without("final")(run)),
    "no read behind the fence": without("open"),
    "no read after the receipt": without("final"),
    "a third read": (run) => run.events.push({ ...run.final }),
    "the open read taken before the fence": move("open", 3, 350),
    "the open read taken before the interruption": move("open", 2, 250),
    "the open read taken after the receipt": move("open", 5, 520),
    "the final read taken before the receipt": move("final", 5, 480),
    "a clock running against the reads": set("open", { elapsed_ms: 50 }),
    "an operation that was given up": set("open", { state: "other" }),
    // The API told it late, but it was stored before the interruption.
    "a result stored behind the caller's back": set("open", {
      state: "succeeded",
      receipt_count: 1,
      result_event_count: 1,
    }),
    "a receipt behind the fence without its event": set("open", {
      receipt_count: 1,
    }),
    "an event behind the fence without its receipt": set("open", {
      result_event_count: 1,
    }),
    "an open read without a sequence": (run) =>
      delete run.open.last_event_sequence,
    "an open read of another session": set("open", {
      session_sha256: otherSession,
    }),
    "an open read of another operation": set("open", {
      operation_ref_sha256: otherOperation,
    }),
    "a final read of another session": set("final", {
      session_sha256: otherSession,
    }),
    "a final read of another operation": set("final", {
      operation_ref_sha256: otherOperation,
    }),
    "an operation that is still open": set("final", { state: "open" }),
    "a result that was no booking": set("final", { state: "other" }),
    "two receipts": set("final", { receipt_count: 2 }),
    "two results": set("final", { result_event_count: 2 }),
    "a result that is not newer": set("final", { result_event_sequence: 5 }),
    "a result without a sequence": (run) =>
      delete run.final.result_event_sequence,
    "an answer that states another result": (run) =>
      (run.api[1].operation_status = "failed"),
  })) {
    const result = persistedVerdict(change);
    assert.equal(result.status, "fail", name);
    assert.equal(
      result.reason,
      "persisted_operation_does_not_confirm_late_receipt",
      name,
    );
    assert.equal(result.subchecks.at(-1).passed, false, name);
  }

  const unfenced = persistedVerdict((run) =>
    run.events.push({
      case_id: CASE_ID,
      event_type: "output_not_fenced",
      elapsed_ms: 350,
    }),
  );
  assert.equal(unfenced.status, "fail");
  assert.equal(unfenced.reason, BROKEN_REASON);

  // The reads never stand in for a link of the chain itself.
  for (const [name, change] of Object.entries(BROKEN_CHAINS)) {
    assert.equal(persistedVerdict(change).status, "fail", name);
  }
});

test("an operation bound by nothing at all fails although both sides agree", () => {
  const result = verdictOf((run) => {
    for (const row of [...run.events, ...run.api]) {
      delete row.session_sha256;
      delete row.operation_ref_sha256;
    }
  });
  assert.equal(result.status, "fail");

  // The same rule in the bridge: no operation named, no result stated.
  const [, answer] = chain().api;
  assert.equal(statesFinalResult(answer, operation), true);
  delete answer.operation_ref_sha256;
  assert.equal(statesFinalResult(answer, undefined), false);
});

test("a missing link fails, and without a pending operation the case has not run", () => {
  for (const type of LINKS.slice(1)) {
    const result = verdictOf((run) => {
      run.events = run.events.filter((event) => event.event_type !== type);
    });
    assert.equal(result.status, "fail", type);
    assert.equal(result.reason, MISSING_REASON);
  }

  const noPending = verdictOf((run) => {
    run.events = run.events.filter(
      (event) => event.event_type !== "operation_accepted",
    );
  });
  assert.equal(noPending.status, "not_run");
  assert.equal(noPending.reason, "no_hosted_evidence");

  // Even a complete chain cannot speak for a fixture that was not there.
  const { events, api } = chain();
  const noFixture = evaluate(events, api, {
    fixtureStatus: { [CASE_ID]: "fixture_unavailable" },
  });
  assert.equal(noFixture.status, "not_run");
  assert.equal(noFixture.reason, "fixture_unavailable");
});

test("the timeline contract takes the named ids only as digests, on the events that have them", () => {
  const { events } = chain();
  for (const event of events) {
    assert.deepEqual(validateEvidenceEvent(event), event);
  }
  const rejected = [
    [events[0], { session_sha256: session }],
    [events[2], { operation_ref_sha256: operation }],
    [events[3], { operation_ref_sha256: operation }],
    [events[1], { session_sha256: "synthetic-session" }],
    [events[1], { operation_ref_sha256: [operation] }],
    [events[4], { operation_ref_sha256: `${operation}\n` }],
    [events[4], { connection_sha256: connection }],
  ];
  for (const [event, change] of rejected) {
    assert.throws(
      () => validateEvidenceEvent({ ...event, ...change }),
      /invalid_evidence_event/,
    );
  }
});

const toolRequest = (toolName, args, callId) =>
  JSON.stringify({
    toolCall: { name: toolName, args },
    trustedContext: {
      providerCallId: `1:${callId}`,
      providerResponseId: `resp_1:${callId}`,
      providerConnectionGeneration: 1,
    },
  });

/** What the API observer keeps of one tool answer. */
function observeAnswer(toolName, args, data, outcome = "ok") {
  return projectToolExecutionObservation({
    requestBodyText: toolRequest(toolName, args, "call"),
    responseBodyText: JSON.stringify({
      data: { tool: toolName, outcome, data },
    }),
    statusCode: 201,
    elapsedMs: 5,
    sessionId: "session",
    caseId: CASE_ID,
  });
}

test("the API observer reads an operation's state only from a tool that reports one", () => {
  // Every field a state could be in, and the one a missing mapping would read.
  const everywhere = {
    operation_ref: "operation",
    status: "succeeded",
    receipt_status: "succeeded",
    followup_status: "succeeded",
    undefined: "succeeded",
  };
  for (const toolName of [
    "get_booking",
    "get_customer_case",
    "get_handoff_status",
    "prepare_booking",
    "request_handoff",
    "a_tool_nobody_listed",
  ]) {
    const observed = observeAnswer(toolName, {}, everywhere);
    assert.equal("operation_status" in observed, false, toolName);
  }

  // Each reporting tool is read from its own field, never from the other's.
  for (const [toolName, own, other] of [
    ["get_operation_status", "status", "receipt_status"],
    ["respond_to_confirmation", "receipt_status", "status"],
    ["present_confirmation", "receipt_status", "status"],
  ]) {
    for (const state of [
      "accepted",
      "pending",
      "succeeded",
      "rejected",
      "failed",
      "unknown",
    ]) {
      const observed = observeAnswer(
        toolName,
        {},
        { operation_ref: "operation", [own]: state, [other]: "cancelled" },
      );
      assert.equal(observed.operation_status, state, toolName);
    }
    const wrongField = observeAnswer(
      toolName,
      {},
      { operation_ref: "operation", [other]: "succeeded" },
    );
    assert.equal("operation_status" in wrongField, false, toolName);
  }
});

test("the API observer keeps no state it does not know, and nothing else of the answer", () => {
  const privateText = "0912345678 台北市信義區";
  for (const status of [
    // Intent states: the operation has no receipt yet.
    "drafting",
    "committed",
    "SUCCEEDED",
    " succeeded",
    privateText,
    ["succeeded"],
    { state: "succeeded" },
    true,
    1,
    null,
    undefined,
  ]) {
    const observed = observeAnswer(
      "get_operation_status",
      { operation_ref: "operation" },
      {
        operation_ref: "operation",
        status,
        resource_ref: privateText,
        note: privateText,
      },
    );
    assert.equal("operation_status" in observed, false, String(status));
    assert.equal(JSON.stringify(observed).includes(privateText), false);
  }
});

test("the API observer never files another operation's state under the one asked about", () => {
  const asked = { operation_ref: "operation" };
  const same = observeAnswer("get_operation_status", asked, {
    operation_ref: "operation",
    status: "succeeded",
  });
  assert.equal(same.operation_ref_sha256, operation);
  assert.equal(same.operation_status, "succeeded");
  for (const data of [
    { operation_ref: "other-operation", status: "succeeded" },
    { operation_ref: "", status: "succeeded" },
    { status: "succeeded" },
  ]) {
    const observed = observeAnswer("get_operation_status", asked, data);
    assert.equal("operation_status" in observed, false, JSON.stringify(data));
  }
  // A confirmation is not asked about an operation: its answer has to name one.
  const unnamed = observeAnswer(
    "respond_to_confirmation",
    { proposal_ref: "proposal", decision: "confirm" },
    { receipt_status: "succeeded" },
  );
  assert.equal("operation_status" in unnamed, false);
});

test("the API observer reads what an answer states of a rebooking's other operation", () => {
  const cancellation = hashOpaqueId("cancel-operation");
  const pair = {
    operation_ref: "cancel-operation",
    status: "succeeded",
    original_status: "cancelled",
    cancellation_operation_ref: "cancel-operation",
    replacement_operation_ref: "operation",
    replacement_status: "failed",
  };
  const related = [
    { operation_ref_sha256: operation, operation_status: "failed" },
    { operation_ref_sha256: cancellation, operation_status: "succeeded" },
  ];
  for (const toolName of [
    "get_operation_status",
    "respond_to_confirmation",
    "present_confirmation",
  ]) {
    const observed = observeAnswer(toolName, {}, pair);
    assert.deepEqual(observed.related_operations, related, toolName);
    assert.equal(observed.operation_ref_sha256, cancellation);
  }
  for (const toolName of ["get_booking", "a_tool_nobody_listed"]) {
    const observed = observeAnswer(toolName, {}, pair);
    assert.equal("related_operations" in observed, false, toolName);
  }

  // A state that is not one, and an operation that is not named, are left out.
  const privateText = "0912345678 台北市信義區";
  for (const change of [
    {
      replacement_status: "awaiting_separate_confirmation",
      original_status: "active",
    },
    { replacement_status: privateText, original_status: privateText },
    { replacement_status: ["failed"], original_status: undefined },
    { replacement_operation_ref: "", cancellation_operation_ref: 7 },
  ]) {
    const observed = observeAnswer(
      "get_operation_status",
      {},
      { ...pair, ...change },
    );
    assert.equal(
      "related_operations" in observed,
      false,
      JSON.stringify(change),
    );
    assert.equal(JSON.stringify(observed).includes(privateText), false);
  }
});

/**
 * The run as production makes it: every API call goes through the API observer
 * proxy's own request handler into the bridge, call events through the bridge's
 * ARI and barge-in entries, and the bridge's state into the verdict. Only
 * apps/api's answers are made up.
 */
async function runThroughBridge(play) {
  let clock = 1_000;
  let calls = 0;
  let upstream;
  const bridge = createLiveObservationBridge({
    startedAtMs: clock,
    now: () => (clock += 10),
  });
  const proxy = createApiObserverCore({
    upstreamBaseUrl: "http://127.0.0.1:1/api",
    expectedCandidateSha: CANDIDATE_SHA,
    onRequest: (request) => bridge.onApiRequest(request),
    onObservation: (observation) => bridge.onApiObservation(observation),
    fetchImpl: async () =>
      new Response(JSON.stringify(upstream.body), {
        status: upstream.statusCode,
        headers: {
          "content-type": "application/json",
          "x-drts-candidate-sha": upstream.candidateSha,
        },
      }),
  });
  const answer = async (
    toolName,
    args,
    outcome,
    data,
    {
      sessionId = "session",
      statusCode = 201,
      candidateSha = CANDIDATE_SHA,
      callId = `call-${++calls}`,
      errorCode,
    } = {},
  ) => {
    upstream = {
      body: {
        data: { tool: toolName, outcome, data, error_code: errorCode },
      },
      statusCode,
      candidateSha,
    };
    await proxy.handleRequest({
      method: "POST",
      url: `/callcenter/voice/sessions/${sessionId}/tool-executions`,
      body: Buffer.from(toolRequest(toolName, args, callId)),
    });
  };
  proxy.setActiveCase(CASE_ID);
  bridge.beginCase(CASE_ID);
  bridge.onAriObservation({
    kind: "ari_external_media_created",
    connection_id: "connection",
    session_id: "session",
  });
  bridge.onMediaConnected({ caseId: CASE_ID, connectionId: "connection" });
  // What apps/api adds to every answer about either operation of a rebooking.
  const pair = (replacementStatus) => ({
    original_status: "cancelled",
    cancellation_operation_ref: "cancel-operation",
    replacement_operation_ref: "operation",
    replacement_status: replacementStatus,
  });
  const confirmation = (outcome, errorCode) => (receiptStatus, options) =>
    answer(
      "respond_to_confirmation",
      { proposal_ref: "proposal", decision: "confirm" },
      outcome,
      {
        operation_ref: "operation",
        ...pair(receiptStatus),
        receipt_status: receiptStatus,
      },
      { errorCode, ...options },
    );
  const steps = {
    pending: (options) =>
      confirmation("pending", "OPERATION_PENDING")("unknown", options),
    // The confirmation was stored, but the API never got its COMMIT reply.
    pendingWithStoredResult: confirmation("pending", "OPERATION_PENDING"),
    // The caller, or the model, confirms once more.
    rejectedConfirmation: confirmation("rejected", "IDENTITY_REQUIRED"),
    replayedConfirmation: confirmation("ok"),
    // The model asks for the read-back again after the proposal expired, or
    // after a "no" that was stored but whose COMMIT reply was lost. apps/api
    // answers both with the receipt it closed the replacement with.
    rejectedReadback: () =>
      answer(
        "present_confirmation",
        { proposal_ref: "proposal" },
        "rejected",
        {
          operation_ref: "operation",
          cancellation_operation_ref: "cancel-operation",
          original_booking_ref: "original",
          original_status: "cancelled",
          submitted: false,
          effect: "create_booking",
          receipt_status: "rejected",
          error_code: "PROPOSAL_EXPIRED",
        },
        { errorCode: "PROPOSAL_EXPIRED" },
      ),
    // A read-back that does start names no operation.
    startedReadback: () =>
      answer("present_confirmation", { proposal_ref: "proposal" }, "ok", {
        confirmation_id: "confirmation",
        readback_playback_id: "playback",
        proposal_ref: "proposal",
        proposal_version: 1,
        effect: "create_booking",
      }),
    cancellationStatus: (replacementStatus) =>
      answer(
        "get_operation_status",
        { operation_ref: "cancel-operation" },
        "ok",
        {
          ...pair(replacementStatus),
          operation_ref: "cancel-operation",
          status: "succeeded",
        },
      ),
    pendingCancellation: () =>
      answer(
        "respond_to_confirmation",
        { proposal_ref: "cancel-proposal", decision: "confirm" },
        "pending",
        {
          operation_ref: "cancel-operation",
          replacement_operation_ref: "operation",
          receipt_status: "unknown",
        },
        { errorCode: "OPERATION_PENDING" },
      ),
    interrupt: (connectionId = "connection") =>
      bridge.onCallerBargeInSent({ caseId: CASE_ID, connectionId }),
    flush: (connectionId = "connection") =>
      bridge.onAriObservation({
        kind: "external_media_flush",
        connection_id: connectionId,
      }),
    status: (
      status,
      {
        ref = "operation",
        answeredRef = ref,
        replacementStatus,
        ...upstreamOptions
      } = {},
    ) =>
      answer(
        "get_operation_status",
        { operation_ref: ref },
        "ok",
        {
          ...(replacementStatus ? pair(replacementStatus) : {}),
          operation_ref: answeredRef,
          status,
          resource_ref: null,
        },
        upstreamOptions,
      ),
    otherTool: () =>
      answer("get_booking", { operation_ref: "operation" }, "ok", {
        operation_ref: "operation",
        ...pair("succeeded"),
        status: "succeeded",
        receipt_status: "succeeded",
        undefined: "succeeded",
      }),
  };
  // `play` lists the steps; each one runs only after the one before it.
  const on = Object.fromEntries(
    Object.entries(steps).map(([name, run]) => [
      name,
      (...args) =>
        () =>
          run(...args),
    ]),
  );
  for (const step of play(on)) await step();
  const { evaluationEvents, apiObservations } = bridge.getState();
  return {
    status: evaluate(evaluationEvents, apiObservations).status,
    links: evaluationEvents
      .map((event) => event.event_type)
      .filter((type) => LINKS.includes(type)),
  };
}

test("the bridge's own events pass for a late final receipt of the pending operation", async () => {
  for (const play of [
    (on) => [on.pending(), on.interrupt(), on.flush(), on.status("succeeded")],
    (on) => [on.pending(), on.interrupt(), on.flush(), on.status("failed")],
    // An open state is no receipt, and does not use up the one that follows.
    (on) => [
      on.pending(),
      on.status("pending"),
      on.interrupt(),
      on.flush(),
      on.status("unknown"),
      on.status("succeeded"),
    ],
    // Neither does another operation's receipt.
    (on) => [
      on.pending(),
      on.interrupt(),
      on.flush(),
      on.status("succeeded", { ref: "other-operation" }),
      on.status("succeeded"),
    ],
    (on) => [
      on.pending(),
      on.interrupt(),
      on.flush(),
      on.replayedConfirmation("succeeded"),
    ],
    // The late result may come first in a refused confirmation, or in the
    // answer about the cancellation, which the API asks to look up as well.
    (on) => [
      on.pending(),
      on.interrupt(),
      on.flush(),
      on.rejectedConfirmation("failed"),
      on.status("failed"),
    ],
    (on) => [
      on.pending(),
      on.cancellationStatus("unknown"),
      on.interrupt(),
      on.flush(),
      on.cancellationStatus("failed"),
      on.status("failed"),
    ],
    // A read-back that closes the replacement after the fence is late as well,
    // and one that only starts before it states no result. The worker flushes
    // once to start it and once more for the caller who interrupts it.
    (on) => [
      on.pending(),
      on.startedReadback(),
      on.flush(),
      on.interrupt(),
      on.flush(),
      on.rejectedReadback(),
      on.status("rejected"),
    ],
  ]) {
    assert.deepEqual(await runThroughBridge(play), {
      status: "pass",
      links: LINKS,
    });
  }
});

test("a pending answer that already carries the final result is no pending operation", async () => {
  for (const state of ["failed", "rejected", "succeeded"]) {
    assert.deepEqual(
      await runThroughBridge((on) => [
        on.pendingWithStoredResult(state),
        on.interrupt(),
        on.flush(),
        on.status(state),
      ]),
      { status: "not_run", links: [LINKS[1], LINKS[2]] },
      state,
    );
  }
});

test("the bridge's own events fail for a receipt that is early, open or not the operation's", async () => {
  const three = LINKS.slice(0, 3);
  for (const [name, play, links] of [
    [
      "read before the interruption and again after it",
      (on) => [
        on.pending(),
        on.status("succeeded"),
        on.interrupt(),
        on.flush(),
        on.status("succeeded"),
      ],
      [LINKS[0], LINKS[3], LINKS[1], LINKS[2]],
    ],
    [
      "stated by a second confirmation before the interruption",
      (on) => [
        on.pending(),
        on.rejectedConfirmation("failed"),
        on.interrupt(),
        on.flush(),
        on.status("failed"),
      ],
      [LINKS[0], LINKS[3], LINKS[1], LINKS[2]],
    ],
    [
      "stated by a second confirmation before the fence",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.rejectedConfirmation("failed"),
        on.flush(),
        on.status("failed"),
      ],
      [LINKS[0], LINKS[1], LINKS[3], LINKS[2]],
    ],
    [
      "stated by a second pending answer before the interruption",
      (on) => [
        on.pending(),
        on.pendingWithStoredResult("failed"),
        on.interrupt(),
        on.flush(),
        on.status("failed"),
      ],
      [LINKS[0], LINKS[3], LINKS[1], LINKS[2]],
    ],
    [
      "stated by a repeated read-back before the interruption",
      (on) => [
        on.pending(),
        on.rejectedReadback(),
        on.interrupt(),
        on.flush(),
        on.status("rejected"),
      ],
      [LINKS[0], LINKS[3], LINKS[1], LINKS[2]],
    ],
    [
      "stated by a repeated read-back before the fence",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.rejectedReadback(),
        on.flush(),
        on.status("rejected"),
      ],
      [LINKS[0], LINKS[1], LINKS[3], LINKS[2]],
    ],
    [
      "stated by the cancellation's answer before the interruption",
      (on) => [
        on.pending(),
        on.cancellationStatus("failed"),
        on.interrupt(),
        on.flush(),
        on.status("failed"),
      ],
      [LINKS[0], LINKS[3], LINKS[1], LINKS[2]],
    ],
    [
      "a cancellation's, stated by the replacement's answer before the interruption",
      (on) => [
        on.pendingCancellation(),
        on.status("drafting", { replacementStatus: "unknown" }),
        on.interrupt(),
        on.flush(),
        on.cancellationStatus("unknown"),
      ],
      [LINKS[0], LINKS[3], LINKS[1], LINKS[2]],
    ],
    [
      "before the fence",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.status("succeeded"),
        on.flush(),
      ],
      [LINKS[0], LINKS[1], LINKS[3], LINKS[2]],
    ],
    [
      "before the pending answer",
      (on) => [
        on.status("succeeded"),
        on.pending(),
        on.interrupt(),
        on.flush(),
        on.status("succeeded"),
      ],
      LINKS,
    ],
    [
      "still unknown",
      (on) => [on.pending(), on.interrupt(), on.flush(), on.status("unknown")],
      three,
    ],
    [
      "delivered twice by one call",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.flush(),
        on.status("succeeded", { callId: "status" }),
        on.status("succeeded", { callId: "status" }),
      ],
      LINKS,
    ],
    [
      "of a pending answer that was delivered twice",
      (on) => [
        on.pending({ callId: "confirm" }),
        on.interrupt(),
        on.flush(),
        on.pending({ callId: "confirm" }),
        on.status("succeeded"),
      ],
      LINKS,
    ],
    [
      "still pending",
      (on) => [on.pending(), on.interrupt(), on.flush(), on.status("pending")],
      three,
    ],
    [
      "an intent state without a receipt",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.flush(),
        on.status("committed"),
      ],
      three,
    ],
    [
      "another operation's, answering for the pending one",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.flush(),
        on.status("succeeded", { answeredRef: "other-operation" }),
      ],
      three,
    ],
    [
      "another tool's answer naming the operation",
      (on) => [on.pending(), on.interrupt(), on.flush(), on.otherTool()],
      three,
    ],
    [
      "refused by the API",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.flush(),
        on.status("succeeded", { statusCode: 500 }),
      ],
      three,
    ],
    [
      "from an API of another version",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.flush(),
        on.status("succeeded", { candidateSha: "b".repeat(40) }),
      ],
      three,
    ],
    [
      "another operation's",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.flush(),
        on.status("succeeded", { ref: "other-operation" }),
      ],
      three,
    ],
    [
      "another session's",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.flush(),
        on.status("succeeded", { sessionId: "other-session" }),
      ],
      three,
    ],
    [
      "after an interruption that came before the pending answer",
      (on) => [
        on.interrupt(),
        on.pending(),
        on.flush(),
        on.status("succeeded"),
      ],
      [LINKS[1], LINKS[0], LINKS[2], LINKS[3]],
    ],
    [
      "after the flush that only started a read-back",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.startedReadback(),
        on.flush(),
        on.status("succeeded"),
      ],
      [LINKS[0], LINKS[1], LINKS[3]],
    ],
    [
      "after another connection's flush",
      (on) => [
        on.pending(),
        on.interrupt(),
        on.flush("other-connection"),
        on.status("succeeded"),
      ],
      [LINKS[0], LINKS[1], LINKS[3]],
    ],
    [
      "after an interruption on another connection",
      (on) => [
        on.pending(),
        on.interrupt("other-connection"),
        on.flush(),
        on.status("succeeded"),
      ],
      LINKS,
    ],
  ]) {
    assert.deepEqual(
      await runThroughBridge(play),
      { status: "fail", links },
      name,
    );
  }
});
