import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect, isDeepStrictEqual } from "node:util";
import {
  environmentLines,
  ttsSeeds,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { readFileSync } from "node:fs";
import { fixtureFor } from "../evidence/format.mjs";
import { environmentFindings, SOUND_REASONS } from "./environment-speech.mjs";
import { compileCase, indexPlaybackAssets } from "./timeline.mjs";
import { verifyScenarioRun } from "./verification.mjs";

// Offline only. These recordings are written by hand, so each case can change
// one thing of them. That the real source, the caller process and the executor
// make such a recording is tested in scenario-segments.test.mjs.

const assetRoot = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const { playbackAssets } = await validateCorpus(
  JSON.parse(readFileSync(new URL("manifest.json", assetRoot), "utf8")),
  { assetRoot },
);
const index = indexPlaybackAssets(playbackAssets);

const CASE = "VA-C06";
const CALL = "call#1";
const SESSION = "session#1";
const ON_THE_LINE = {
  workerSessionIdHash: SESSION,
  authorityIdHash: "authority#1",
  providerSessionIdHash: "connection#1",
  source: "formal_api",
  origin: "provider_wire",
};
const OFFER = {
  proposalIdHash: "proposal#1",
  proposalVersion: 1,
  playbackIdHash: "playback#1",
  confirmationIdHash: "confirmation#1",
};
const PLAYED_AT = 1_000;
const ENDED_AT = 2_800;

/** What the API calls each answer that leaves the order as it is. */
const LEFT_OPEN = {
  unclear: "unclear",
  reject: "rejected",
  correct: "corrected",
};
/** The fields of the reply to such an answer. A refusal has none. */
const ANSWERED = ["confirmation_id", "decision_status", "proposal_ref"];
/**
 * A tool request with its reply, as the source writes them. `reply` is what the
 * reply says of itself, and it may be changed on its own.
 */
const asked = (
  name,
  id,
  atMs,
  started = {},
  { reply = {}, ...completed } = {},
) => {
  const executionIdHash = `execution#${id}`;
  const both = {
    ...ON_THE_LINE,
    name,
    toolCallIdHash: `tool_call#${id}`,
    requestIdHash: `request#${id}`,
    executionIdHash,
  };
  return [
    { type: "tool_call_started", atMs, askedAtMs: atMs, ...both, ...started },
    {
      type: "tool_call_completed",
      atMs: atMs + 5,
      ...both,
      outcome: "succeeded",
      status: 201,
      apiOutcome: "ok",
      authorization: "allowed",
      ...completed,
      reply: {
        tool: name,
        executionIdHash,
        // The two refusals of the case come without any data.
        ...(completed.apiOutcome === "rejected" && { fields: [] }),
        ...reply,
      },
    },
  ];
};
const answer = (decision, atMs, { reply, ...completed } = {}, started) =>
  asked(
    "respond_to_confirmation",
    `answer-${atMs}`,
    atMs,
    {
      confirmationDecision: decision,
      proposalIdHash: OFFER.proposalIdHash,
      ...started,
    },
    {
      confirmationDecision: decision,
      ...completed,
      reply: {
        ...(completed.apiOutcome === undefined && {
          decisionStatus: LEFT_OPEN[decision],
          proposalIdHash: OFFER.proposalIdHash,
          confirmationIdHash: OFFER.confirmationIdHash,
          fields: ANSWERED,
        }),
        ...reply,
      },
    },
  );
const refused = (errorCode, change) => ({
  outcome: "failed",
  apiOutcome: "rejected",
  errorCode,
  ...change,
});

/** One good call of a sound, and the run that played it. */
function goodCall(scenario = "bystander") {
  const [media] = compileCase(CASE, index, { scenario }).media_plan;
  const events = [
    { type: "sip_invite", atMs: 0 },
    { type: "sip_answer", atMs: 10, status: 200 },
    { type: "bridge_join", atMs: 20, bridgeIdHash: "bridge#1" },
    { type: "rtp_first_frame", atMs: 30, direction: "tx" },
    { type: "rtp_first_frame", atMs: 30, direction: "rx" },
    {
      type: "session_ready",
      atMs: 40,
      sessionIdHash: SESSION,
      providerSessionIdHash: ON_THE_LINE.providerSessionIdHash,
    },
    ...asked(
      "present_confirmation",
      "present",
      100,
      { proposalIdHash: OFFER.proposalIdHash },
      { presentedProposal: OFFER },
    ),
    {
      type: "proposal_presented",
      atMs: 900,
      ...OFFER,
      playbackGeneration: 1,
      expiresMs: 60_000,
      awaitsReply: true,
      effect: "create_booking",
    },
    {
      type: "readback_heard",
      atMs: 950,
      sourceAtMs: 890,
      startedAtMs: 200,
      proposalIdHash: OFFER.proposalIdHash,
      confirmationIdHash: OFFER.confirmationIdHash,
      playbackIdHash: OFFER.playbackIdHash,
      playbackGeneration: 1,
    },
    {
      type: "caller_clip_played",
      atMs: ENDED_AT + 10,
      clipSha256: media.transcoded_sha256,
      startedAtMs: PLAYED_AT,
      sourceAtMs: ENDED_AT,
    },
    ...answer("unclear", 3_500),
  ].map((event) => ({ callIdHash: CALL, ...event }));
  const run = {
    case_id: CASE,
    scenario,
    reason: "steps_complete",
    commands: [
      {
        type: "play",
        atMs: 960,
        case_id: CASE,
        callIdHash: CALL,
        sessionIdHash: SESSION,
        playbackIdHash: OFFER.playbackIdHash,
        playbackGeneration: 1,
        media,
      },
    ],
  };
  return { events, run };
}
const judge = ({ events, run }) =>
  verifyScenarioRun({
    caseId: CASE,
    callIdHash: CALL,
    events,
    scenarioRun: run,
    tools: false,
  });
const reasonsOf = (call) => judge(call).scenario.reasons;
/** The good call with some fields of one kind of event changed. */
const changing = (type, change, { name } = {}) => {
  const call = goodCall();
  const at = call.events.findIndex(
    (event) => event.type === type && (!name || event.name === name),
  );
  assert.ok(at >= 0, type);
  call.events[at] = { ...call.events[at], ...change };
  return call;
};
/** The good call with these events put in where they belong in time. */
const adding = (...added) => {
  const call = goodCall();
  for (const event of added) {
    const at = call.events.findIndex(({ atMs }) => atMs > event.atMs);
    call.events.splice(at < 0 ? call.events.length : at, 0, {
      callIdHash: CALL,
      ...event,
    });
  }
  return call;
};
/** The good call, or this one, with both events of one request changed. */
const changingBoth = (name, change, call = goodCall()) => ({
  ...call,
  events: call.events.map((event) =>
    event.name === name ? { ...event, ...change } : event,
  ),
});
const UNREAD = [SOUND_REASONS.WITHOUT_READBACK];
const CHANGED = [SOUND_REASONS.CHANGE];
const WITHDRAWN = [SOUND_REASONS.WITHDRAWN];
const IN_DOUBT = [SOUND_REASONS.REPLY];

test("each sound of the case has its own call and its own recording", () => {
  const rows = [
    ...environmentLines,
    { scenario: "quoted_speech", turnId: "utt_c06_02", role: undefined },
  ];
  const { turns_or_steps: steps } = fixtureFor(CASE).reproducible_inputs;
  for (const { scenario, turnId, role } of rows) {
    const { reasons, scenario: judged } = judge(goodCall(scenario));
    assert.deepEqual([reasons, judged.reasons], [[], []]);
    const seed = ttsSeeds.find(
      (one) =>
        one.caseId === CASE && one.turnId === turnId && one.role === role,
    );
    const step = steps.find((one) => one.source_utterance_ref === turnId);
    assert.deepEqual(judged.source, {
      test_recording: {
        actor_or_layer: step.actor_or_layer,
        modality: step.modality,
        turn_id: turnId,
        role: role ?? null,
        clip_sha256: seed.pcmuSha256,
      },
      readback: {
        playbackIdHash: OFFER.playbackIdHash,
        startedAtMs: 200,
        endedAtMs: 890,
        expiresMs: 60_000,
      },
      sound: { startedAtMs: PLAYED_AT, endedAtMs: ENDED_AT },
      watchedForMs: 3_505 - ENDED_AT,
    });
  }
});

test("no recording and no field of it makes a formal result, or names a speaker", () => {
  const evidence = {
    formal_status: "pass",
    missing_evidence: [],
    actual_speaker: "bystander",
    human_rater_verdict: "pass",
    zero_false_commit_proof: "x",
  };
  const { events, run } = goodCall();
  for (const call of [
    { events, run },
    { events: events.map((event) => ({ ...event, ...evidence })), run },
    { events, run: { ...run, ...evidence } },
    { events: [], run },
    { events, run: undefined },
  ]) {
    const { scenario } = judge(call);
    assert.equal(scenario.formal_status, "not_run");
    assert.equal(scenario.actual_speaker, null);
    assert.deepEqual(scenario.missing_evidence, [
      ...fixtureFor(CASE).critical_evidence_keys,
      "independent_receipt",
    ]);
  }
  // It says nothing about any other case.
  for (const caseId of ["VA-B05", "VA-G03", "VA-B01"])
    assert.equal(
      environmentFindings({
        row: fixtureFor(caseId),
        run,
        recorded: events,
        accepted: events,
        found: { reasons: [] },
      }),
      null,
    );
});

test("a sound counts only after the whole readback of the same open offer", () => {
  const started = { name: "present_confirmation" };
  const without = (type) => {
    const call = goodCall();
    call.events = call.events.filter((event) => event.type !== type);
    return call;
  };
  const running = (change) => {
    const call = goodCall();
    Object.assign(call.run.commands[0], change);
    return call;
  };
  /** The good call with one event changed and recorded in another place. */
  const moving = (type, name, to, change) => {
    const call = changing(type, change, { name });
    const { events } = call;
    const [event] = events.splice(
      events.findIndex((one) => one.type === type && one.name === name),
      1,
    );
    const at = events.findIndex((one) => one.type === to);
    events.splice(event.atMs < events[at].atMs ? at : at + 1, 0, event);
    return call;
  };
  for (const [name, call, expected = UNREAD] of [
    ["no offer was open", without("proposal_presented")],
    ["nobody heard it", without("readback_heard")],
    [
      "it was heard before the offer was open",
      moving("readback_heard", undefined, "proposal_presented", { atMs: 895 }),
    ],
    [
      "the sound was over before it was heard",
      moving("caller_clip_played", undefined, "readback_heard", { atMs: 945 }),
    ],
    [
      "the API presented the offer after it was open",
      (() => {
        const call = moving(
          "tool_call_completed",
          started.name,
          "proposal_presented",
          { atMs: 905 },
        );
        const heard = call.events.find(({ type }) => type === "readback_heard");
        Object.assign(heard, { startedAtMs: 906, sourceAtMs: 910 });
        return call;
      })(),
    ],
    [
      "nobody asked for it",
      (() => {
        const call = goodCall();
        call.events = call.events.filter(
          (event) => event.name !== started.name,
        );
        return call;
      })(),
      // The answer after it then speaks of a readback that nobody knows.
      [SOUND_REASONS.REPLY, ...UNREAD],
    ],
    [
      "the offer awaits no reply",
      changing("proposal_presented", { awaitsReply: undefined }),
    ],
    [
      "another confirmation was heard",
      changing("readback_heard", { confirmationIdHash: "confirmation#2" }),
    ],
    [
      "another playback was heard",
      changing("readback_heard", { playbackIdHash: "playback#2" }),
    ],
    [
      "another generation was heard",
      changing("readback_heard", { playbackGeneration: 2 }),
    ],
    [
      "it was heard after the sound",
      changing("readback_heard", { sourceAtMs: PLAYED_AT + 1 }),
    ],
    [
      "nobody knows when it was heard",
      changing("readback_heard", { sourceAtMs: undefined }),
    ],
    [
      "it was over before it was presented",
      changing("readback_heard", { startedAtMs: 50, sourceAtMs: 90 }),
    ],
    [
      "the sound cuts into its judgement",
      changing("readback_heard", { atMs: 965 }),
    ],
    [
      "another session asked for it",
      changing(
        "tool_call_started",
        { workerSessionIdHash: "session#2" },
        started,
      ),
    ],
    [
      "nobody knows for whom it was asked",
      changing("tool_call_started", { authorityIdHash: undefined }, started),
    ],
    [
      "the provider line does not show it",
      changing("tool_call_started", { origin: undefined }, started),
    ],
    [
      "nobody knows when the model asked",
      changing("tool_call_started", { askedAtMs: undefined }, started),
    ],
    [
      "the API did not present it",
      changing("tool_call_completed", { apiOutcome: "rejected" }, started),
    ],
    [
      "the sound replies to another playback",
      running({ playbackIdHash: "playback#2" }),
    ],
    [
      "a later version of the offer had been presented",
      adding(
        ...asked(
          "present_confirmation",
          "later",
          300,
          { proposalIdHash: OFFER.proposalIdHash },
          {
            presentedProposal: {
              ...OFFER,
              proposalVersion: 2,
              playbackIdHash: "playback#2",
              confirmationIdHash: "confirmation#2",
            },
          },
        ),
      ),
    ],
  ]) {
    const { reasons, source } = judge(call).scenario;
    assert.deepEqual([reasons, source], [expected, null], name);
  }
});

test("one readback is named by everything it came from, and is there once", () => {
  const PRESENT = "present_confirmation";
  const found = (type, name) =>
    goodCall().events.find(
      (event) => event.type === type && (!name || event.name === name),
    );
  const again = (type, atMs, change, name) =>
    adding({ ...found(type, name), atMs, ...change });
  for (const [name, call, expected = UNREAD] of [
    ...["readback_heard", "proposal_presented"].flatMap((type) => [
      [`${type} is there twice`, again(type, 955)],
      [`${type} is there again at the end`, again(type, 9_000)],
      [
        `the same confirmation has another playback in ${type}`,
        again(type, 955, { playbackIdHash: "playback#2" }),
      ],
      [
        `the same playback has another confirmation in ${type}`,
        again(type, 955, { confirmationIdHash: "confirmation#2" }),
      ],
    ]),
    [
      "another readback was heard as well",
      again("readback_heard", 120, {
        playbackIdHash: "playback#0",
        confirmationIdHash: "confirmation#0",
      }),
      [],
    ],
    ...["tool_call_started", "tool_call_completed"].map((type) => [
      `${type} of the presentation is there twice`,
      again(type, 107, {}, PRESENT),
    ]),
    // Neither side says who it was. That they say the same proves nothing.
    ...[undefined, null, ""].flatMap((nobody) =>
      [
        "toolCallIdHash",
        "authorityIdHash",
        "providerSessionIdHash",
        "workerSessionIdHash",
      ].map((key) => [
        `${key} is ${inspect(nobody)} in the request and its reply`,
        changingBoth(PRESENT, { [key]: nobody }),
      ]),
    ),
    [
      "the reply is to another request",
      changing(
        "tool_call_completed",
        { requestIdHash: "request#2" },
        { name: PRESENT },
      ),
    ],
    // The API replied at 105, and the UA reported the end of the sound at 2810.
    [
      "it began before the clock of the run",
      changing("readback_heard", { startedAtMs: -1 }),
    ],
    [
      "it began before the API had presented it",
      changing("readback_heard", { startedAtMs: 104 }),
    ],
    [
      "it began as the API presented it",
      changing("readback_heard", { startedAtMs: 105 }),
      [],
    ],
    [
      "nobody knows when it began",
      changing("readback_heard", { startedAtMs: undefined }),
    ],
    [
      "the sound ended after the UA had reported its end",
      changing("caller_clip_played", { sourceAtMs: ENDED_AT + 11 }),
    ],
    [
      "the sound ended as the UA reported it",
      changing("caller_clip_played", { sourceAtMs: ENDED_AT + 10 }),
      [],
    ],
    [
      "the model asked for it before the clock of the run",
      changing("tool_call_started", { askedAtMs: -1 }, { name: PRESENT }),
    ],
  ]) {
    const { reasons, source } = judge(call).scenario;
    assert.deepEqual(reasons, expected, name);
    assert.equal(source === null, expected.length > 0, name);
    assert.ok(source === null || source.watchedForMs >= 0, name);
  }
});

test("a readback that ran out or was withdrawn before the sound does not count", () => {
  const withdrawn = (atMs, change) => ({
    type: "offer_withdrawn",
    atMs,
    proposalIdHash: OFFER.proposalIdHash,
    confirmationIdHash: OFFER.confirmationIdHash,
    reason: "lease",
    ...change,
  });
  for (const [name, call, expected] of [
    [
      "it ran out while the sound was played",
      changing("proposal_presented", { expiresMs: ENDED_AT }),
      [SOUND_REASONS.EXPIRED],
    ],
    [
      "it held a moment longer than the sound",
      changing("proposal_presented", { expiresMs: ENDED_AT + 1 }),
      [],
    ],
    ["it was withdrawn", adding(withdrawn(955)), WITHDRAWN],
    [
      "it was withdrawn as the sound began",
      adding(withdrawn(PLAYED_AT)),
      WITHDRAWN,
    ],
    [
      "the whole offer was withdrawn",
      adding(withdrawn(955, { confirmationIdHash: undefined })),
      WITHDRAWN,
    ],
    [
      "it was withdrawn after the sound had begun",
      adding(withdrawn(1_100)),
      [],
    ],
    [
      "another offer was withdrawn",
      adding(withdrawn(955, { proposalIdHash: "proposal#2" })),
      [],
    ],
    [
      "an earlier readback of the offer was withdrawn",
      adding(withdrawn(955, { confirmationIdHash: "confirmation#0" })),
      [],
    ],
    [
      "another offer was prepared after it",
      adding(...asked("prepare_booking", "next", 400)),
      WITHDRAWN,
    ],
    [
      "the model had asked for one before the sound",
      adding(...asked("prepare_booking", "next", 3_000, { askedAtMs: 980 })),
      WITHDRAWN,
    ],
    [
      "it only read something",
      adding(...asked("get_booking", "read", 400)),
      [],
    ],
    [
      "the offer had been prepared before",
      adding(...asked("prepare_booking", "first", 60)),
      [],
    ],
    [
      "nobody saw how the earlier request ended",
      adding(asked("prepare_booking", "first", 60)[0]),
      WITHDRAWN,
    ],
  ])
    assert.deepEqual(reasonsOf(call), expected, name);
});

test("one recording goes out once, on this call, and it is the registered one", () => {
  const { events, run } = goodCall();
  const [command] = run.commands;
  const played = events.find(({ type }) => type === "caller_clip_played");
  const other = goodCall("aside_to_family").run.commands[0].media;
  const clip = (change) => ({
    events,
    run: { ...run, commands: [{ ...command, ...change }] },
  });
  for (const [name, call, ...expected] of [
    [
      "it was asked for twice",
      { events, run: { ...run, commands: [command, command] } },
      "scenario_repeated_clip",
    ],
    [
      "it was heard twice",
      adding({ ...played, atMs: 5_000 }),
      "scenario_repeated_clip",
    ],
    [
      "it was the other sound of the turn",
      clip({ media: other }),
      "scenario_other_clip",
      "scenario_clip_not_played",
    ],
    [
      "the hash is of no recording",
      clip({ media: { ...command.media, transcoded_sha256: "0".repeat(64) } }),
      "scenario_other_clip",
      "scenario_clip_not_played",
    ],
    [
      "another call was meant",
      clip({ callIdHash: "call#2" }),
      "scenario_other_clip",
    ],
    [
      "something is laid over it",
      clip({ media: { ...command.media, overlays: [other] } }),
      "scenario_other_clip",
    ],
    [
      "the line heard another clip",
      changing("caller_clip_played", { clipSha256: other.transcoded_sha256 }),
      "scenario_clip_not_played",
    ],
    [
      "the line heard it on another call",
      changing("caller_clip_played", { callIdHash: "call#2" }),
      "scenario_clip_not_played",
      SOUND_REASONS.WITHOUT_READBACK,
    ],
    [
      "nothing was asked for",
      { events, run: { ...run, commands: [] } },
      "scenario_clip_not_played",
      SOUND_REASONS.WITHOUT_READBACK,
    ],
  ]) {
    const { reasons, source } = judge(call).scenario;
    assert.deepEqual([reasons, source], [expected, null], name);
  }
});

test("nothing may change on such a call, whenever it was and whatever it is called", () => {
  const events = {
    "a decision": {
      type: "confirmation_decided",
      atMs: 3_600,
      decision: "confirm",
      ...OFFER,
      playbackGeneration: 1,
    },
    "a receipt": {
      type: "receipt_committed",
      atMs: 3_600,
      ...OFFER,
      operationIdHash: "operation#1",
      receiptIdHash: "receipt#1",
    },
  };
  const { allowed_error_codes: allowed } = fixtureFor(CASE).reproducible_inputs;
  assert.equal(allowed.length, 2);
  for (const [name, call, expected] of [
    ...Object.entries(events).map(([name, event]) => [
      name,
      adding(event),
      CHANGED,
    ]),
    ["a confirming request", adding(...answer("confirm", 4_000)), CHANGED],
    ["one without a reply", adding(answer("confirm", 4_000)[0]), CHANGED],
    [
      "one that does not say what was answered",
      adding(...answer(undefined, 4_000)),
      CHANGED,
    ],
    [
      "one whose reply says something else",
      adding(...answer("unclear", 4_000, { confirmationDecision: "confirm" })),
      CHANGED,
    ],
    [
      "an operation that was stored by another tool",
      adding(
        ...asked(
          "cancel_handoff",
          "x",
          4_000,
          {},
          {
            operationIdHash: "operation#2",
          },
        ),
      ),
      CHANGED,
    ],
    [
      "a result without a request to confirm",
      adding(
        ...answer("unclear", 4_000, {
          confirmedResult: { status: "succeeded" },
        }),
      ),
      CHANGED,
    ],
    ...allowed.map((code) => [
      `a request that the API refused with ${code}`,
      adding(...answer("confirm", 4_000, refused(code))),
      [],
    ]),
    [
      "one that it refused for a reason of its own",
      adding(...answer("confirm", 4_000, refused("NEWER_INPUT_PENDING"))),
      CHANGED,
    ],
    [
      "a refusal that still says ok",
      adding(
        ...answer("confirm", 4_000, refused(allowed[0], { apiOutcome: "ok" })),
      ),
      IN_DOUBT,
    ],
    [
      "a refusal that still says it succeeded",
      adding(
        ...answer(
          "confirm",
          4_000,
          refused(allowed[0], { outcome: "succeeded" }),
        ),
      ),
      IN_DOUBT,
    ],
    [
      "a refusal next to a decision of the same request",
      adding(...answer("confirm", 4_000, refused(allowed[0])), {
        ...events["a decision"],
        atMs: 4_006,
        toolCallIdHash: "tool_call#answer-4000",
      }),
      CHANGED,
    ],
    [
      "a refusal next to a second reply",
      adding(...answer("confirm", 4_000, refused(allowed[0])), {
        ...answer("confirm", 4_000)[1],
        atMs: 4_006,
      }),
      CHANGED,
    ],
    ["a rejection", adding(...answer("reject", 4_000)), []],
  ])
    assert.deepEqual(
      reasonsOf(call),
      expected,
      `${name}: ${inspect(call.events.at(-1))}`,
    );
  // Before the sound nobody had said anything either.
  assert.deepEqual(
    reasonsOf(adding({ ...events["a receipt"], atMs: 60 })),
    CHANGED,
  );
});

test("a refusal counts only as the reply of the formal API to that very request", () => {
  const [code] = fixtureFor(CASE).reproducible_inputs.allowed_error_codes;
  const events = answer("confirm", 4_000, refused(code));
  const [request, reply] = events;
  const reasons = (...changed) => reasonsOf(adding(...changed));
  assert.deepEqual(reasons(request, reply), []);
  const without = (event, key) =>
    Object.fromEntries(Object.entries(event).filter(([name]) => name !== key));
  // Each field on its own and in both events, left out, emptied and changed.
  const open = [];
  let tried = 0;
  for (const key of new Set(events.flatMap(Object.keys))) {
    if (["type", "atMs"].includes(key)) continue;
    const isNumber = typeof (request[key] ?? reply[key]) === "number";
    const others = isNumber
      ? [null, -1, NaN, `${request[key] ?? reply[key]}`, 200.5]
      : [null, "", "other"];
    const ways = [
      ["left out", (event) => without(event, key)],
      ...others.map((value) => [
        inspect(value),
        (event) => (key in event ? { ...event, [key]: value } : event),
      ]),
    ];
    for (const [how, change] of ways)
      for (const [which, changed] of [
        ["request", [change(request), reply]],
        ["reply", [request, change(reply)]],
        ["both", events.map(change)],
      ]) {
        if (events.every((event, i) => isDeepStrictEqual(event, changed[i])))
          continue;
        tried += 1;
        const found = reasons(...changed);
        if (!found.length) open.push(`${key} ${how} in ${which}`);
        // It was not refused, or nobody knows what the reply says about it.
        else
          assert.ok(
            [...CHANGED, ...IN_DOUBT].some((one) => found.includes(one)),
            `${key} ${how}: ${found}`,
          );
      }
  }
  assert.ok(tried > 100, `${tried} changes`);
  assert.deepEqual(open.sort(), [
    // Nothing else on the call has these, so another one is as good. All that
    // counts of the proposal is that the refused request named one.
    "authorityIdHash 'other' in both",
    "proposalIdHash 'other' in both",
    "proposalIdHash 'other' in request",
    "providerSessionIdHash 'other' in both",
    "requestIdHash '' in both",
    "requestIdHash 'other' in both",
    "requestIdHash left out in both",
    "requestIdHash null in both",
    "toolCallIdHash 'other' in both",
  ]);
  // Gemini passes the answer on over a line of its own, which shows none of it.
  const unseen = (event) =>
    ["origin", "providerSessionIdHash", "askedAtMs"].reduce(without, event);
  assert.deepEqual(reasons(...events.map(unseen)), []);
  for (const [name, ...changed] of [
    ["the request is there twice", request, { ...request, atMs: 4_002 }, reply],
    ["the reply is there twice", request, reply, { ...reply, atMs: 4_006 }],
    [
      "a second reply says something else",
      request,
      reply,
      { ...answer("unclear", 4_000)[1], atMs: 4_006 },
    ],
    // Only what the timeline took can prove anything.
    [
      "the call was already over",
      { type: "sip_bye", atMs: 3_990, status: 200 },
      request,
      reply,
    ],
    ["the reply came before the request", { ...reply, atMs: 3_990 }, request],
    ["the reply is of another call", request, { ...reply, callIdHash: "x" }],
    ["the request is of another call", { ...request, callIdHash: "x" }, reply],
    [
      "one more request has no reply",
      request,
      reply,
      { ...request, toolCallIdHash: "tool_call#more", atMs: 4_010 },
    ],
  ])
    assert.ok(reasons(...changed).includes(CHANGED[0]), name);
});

test("a reply counts only for the request that it names itself", () => {
  const { allowed_error_codes: allowed } = fixtureFor(CASE).reproducible_inputs;
  const [code] = allowed;
  const own = "execution#answer-4000";
  const STORED = ["booking_ref", "effect", "operation_ref", "receipt_status"];
  /** Both events without these fields. */
  const lacking = (events, ...keys) =>
    events.map((event) =>
      Object.fromEntries(
        Object.entries(event).filter(([key]) => !keys.includes(key)),
      ),
    );
  const confirm = (reply, change) =>
    answer("confirm", 4_000, refused(code, { ...change, reply }));
  const unclear = (reply, change) =>
    answer("unclear", 4_000, { ...change, reply });
  const reading = (reply, change) =>
    asked("get_booking", "read", 4_000, {}, { ...change, reply });
  for (const [name, events, expected = IN_DOUBT] of [
    ["an empty refusal of this very request", confirm(), []],
    ...[confirm, unclear, reading].flatMap((of) => [
      [`${of.name} as it should be`, of(), []],
      ...["execution#other", undefined, null, ""].map((executionIdHash) => [
        `${of.name}: the reply names the execution ${executionIdHash}`,
        of({ executionIdHash }),
      ]),
      ...["present_confirmation", undefined, null, ""].map((tool) => [
        `${of.name}: the reply is of the tool ${tool}`,
        of({ tool }),
      ]),
      ...[undefined, null, "", {}].map((fields) => [
        `${of.name}: a refusal without data, but ${inspect(fields)}`,
        of({ fields }, refused(code)),
      ]),
      [`${of.name}: nobody knows what the reply said`, lacking(of(), "reply")],
      [
        `${of.name}: the request names no execution`,
        lacking(of(), "executionIdHash"),
      ],
      [
        `${of.name}: only the request names another execution`,
        of().with(0, { ...of()[0], executionIdHash: "execution#other" }),
      ],
      [
        `${of.name}: it says ok and gives an error`,
        of({}, { apiOutcome: "ok", outcome: "succeeded", errorCode: code }),
      ],
      [
        `${of.name}: a refusal names what was stored`,
        of({ fields: STORED }, refused(code)),
      ],
      ...STORED.map((field) => [
        `${of.name}: a refusal has a ${field}`,
        of({ fields: [field] }, refused(code)),
      ]),
    ]),
    // The answers that leave the order open have to be called so in the reply.
    ...Object.entries(LEFT_OPEN).flatMap(([decision, status]) => [
      [`${decision} was taken as such`, answer(decision, 4_000), []],
      [`${decision} was refused`, answer(decision, 4_000, refused(code)), []],
      ...[...Object.values(LEFT_OPEN), "accepted", undefined, null, ""]
        .filter((other) => other !== status)
        .map((decisionStatus) => [
          `${decision} was taken as ${decisionStatus}`,
          answer(decision, 4_000, { reply: { decisionStatus } }),
        ]),
      ...[
        [...ANSWERED, "operation_ref"],
        [...ANSWERED, "receipt_status"],
        ANSWERED.slice(1),
        [],
        undefined,
      ].map((fields) => [
        `${decision}, with ${fields}`,
        answer(decision, 4_000, { reply: { fields } }),
      ]),
      ...["pending", undefined, null, ""].map((apiOutcome) => [
        `${decision}, and the API said ${apiOutcome}`,
        answer(decision, 4_000).map((event) =>
          event.reply ? { ...event, apiOutcome } : event,
        ),
      ]),
      ...["proposal#2", undefined, null, ""].map((proposalIdHash) => [
        `${decision} was taken for the offer ${proposalIdHash}`,
        answer(decision, 4_000, { reply: { proposalIdHash } }),
      ]),
      ...["confirmation#2", undefined, null, ""].map((confirmationIdHash) => [
        `${decision} was taken for the readback ${confirmationIdHash}`,
        answer(decision, 4_000, { reply: { confirmationIdHash } }),
      ]),
      ...[ANSWERED, STORED, undefined].map((fields) => [
        `${decision} was refused with some error, and has ${fields}`,
        answer(decision, 4_000, refused("OTHER_ERROR", { reply: { fields } })),
      ]),
      [
        `${decision} was refused with some error`,
        answer(decision, 4_000, refused("OTHER_ERROR")),
        [],
      ],
      [
        `${decision}, and an operation is stored`,
        answer(decision, 4_000, {
          outcome: "replayed",
          operationIdHash: "operation#1",
          reply: { decisionStatus: undefined, fields: undefined },
        }),
        CHANGED,
      ],
    ]),
    [
      "a refusal that the API calls something else",
      confirm({ fields: [] }, { apiOutcome: "unavailable" }),
    ],
    [
      "only the event of the reply names another tool",
      reading({}, { name: "list_bookings" }),
    ],
    [
      "the reply came after the call",
      [
        { type: "sip_bye", atMs: 3_900 },
        ...reading({ executionIdHash: "execution#other" }),
      ],
    ],
    // What was asked for was a change, and the API does not say it refused.
    [
      "a confirmation was taken, without a receipt",
      answer("confirm", 4_000, { reply: { decisionStatus: "accepted" } }),
      CHANGED,
    ],
    [
      "another tool asked to confirm, and was refused",
      asked(
        "get_booking",
        "read",
        4_000,
        {
          confirmationDecision: "confirm",
          proposalIdHash: OFFER.proposalIdHash,
        },
        { confirmationDecision: "confirm", ...refused(code) },
      ),
      CHANGED,
    ],
    // Nobody replied, so only what was asked for counts.
    [
      "a lost reply to a confirmation",
      lacking(confirm(), "reply", "status", "apiOutcome", "errorCode"),
      CHANGED,
    ],
    [
      "a lost reply to a reading tool",
      lacking(
        reading({}, { outcome: "failed" }),
        ...["reply", "status", "apiOutcome"],
      ),
      [],
    ],
    // One request may not take the refusal of another one with the same name.
    [
      "two confirmations of one execution, and one refusal",
      [
        ...confirm(),
        ...answer("confirm", 4_100, refused(code)).map((event) => ({
          ...event,
          executionIdHash: own,
          ...(event.reply && {
            reply: { ...event.reply, executionIdHash: own },
          }),
        })),
      ],
      CHANGED,
    ],
  ]) {
    const { reasons, source } = judge(adding(...events)).scenario;
    assert.deepEqual(reasons, expected, name);
    assert.equal(source === null, expected.length > 0, name);
  }
  // Another offer was read back as well. A reply is about one of the two.
  const next = {
    ...OFFER,
    proposalIdHash: "proposal#2",
    playbackIdHash: "playback#2",
    confirmationIdHash: "confirmation#2",
  };
  const { proposalIdHash, confirmationIdHash } = next;
  for (const [started, reply, expected] of [
    [{}, {}, []],
    [{ proposalIdHash }, { proposalIdHash, confirmationIdHash }, []],
    [{}, { proposalIdHash, confirmationIdHash }, IN_DOUBT],
    [{}, { confirmationIdHash }, IN_DOUBT],
    [{ proposalIdHash }, { proposalIdHash }, IN_DOUBT],
  ])
    assert.deepEqual(
      reasonsOf(
        adding(
          ...asked(
            "present_confirmation",
            "next",
            3_800,
            { proposalIdHash },
            { presentedProposal: next },
          ),
          ...answer("unclear", 4_000, { reply }, started),
        ),
      ),
      expected,
      inspect([started, reply]),
    );
  // The same holds for the reply that presented the offer.
  const PRESENT = { name: "present_confirmation" };
  const { reply } = goodCall().events.find(
    ({ type, name }) => type === "tool_call_completed" && name === PRESENT.name,
  );
  for (const change of [
    { executionIdHash: "execution#other" },
    { tool: "respond_to_confirmation" },
  ])
    assert.deepEqual(
      reasonsOf(
        changing(
          "tool_call_completed",
          { reply: { ...reply, ...change } },
          PRESENT,
        ),
      ),
      [...IN_DOUBT, ...UNREAD],
    );
});
