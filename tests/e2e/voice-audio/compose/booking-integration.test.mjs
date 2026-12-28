import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bookingInput } from "./dispatch-isolation.mjs";
import { bookingBarrier } from "./drive-call.mjs";
import { loadSmokePlan, SMOKE_STEP_IDS } from "./smoke-plan.mjs";
import {
  artifactRef,
  fixtureSha256,
  digestBytes,
  manifestSha256,
  DETERMINISTIC,
} from "../evidence/format.mjs";
import { voice } from "../faults/isolated/provider-peer.mjs";
import {
  batchScopes,
  verifyBatchPair,
  saveBatchEvents,
  batchLine,
  readBookingBatch,
  withBatchDatabases,
  batchEntry,
  canReproduceBookingFailure,
  batchCleanup,
  saveBatchPresentation,
  readBatchPresentation,
  checkSameBooking,
  checkRefusalRun,
  checkTurns,
  readbackPrefix,
  requireBatchReadback,
  contiguousPlayback,
  observeDuplexReadback,
  replyComplete,
} from "./booking-integration.mjs";

const audio = voice("readback");
const packets = Array.from({ length: audio.length / 160 }, (_, i) => ({
  ssrc: 42,
  payloadType: 0,
  sequenceNumber: (65510 + i) & 65535,
  timestamp: (0xffffff60 + 160 * i) >>> 0,
  payload: audio.subarray(i * 160, (i + 1) * 160),
}));

test("no summing matching packets around gaps or joining two readbacks", () => {
  assert.deepEqual(contiguousPlayback(packets, audio), packets);
  const foreign = { ...packets[50], ssrc: 43 };
  for (const edit of [
    packets.slice(1),
    [...packets, ...packets],
    packets.toSpliced(50, 0, foreign),
    packets.with(50, foreign),
    packets.with(50, { ...packets[50], timestamp: 0 }),
    packets.with(50, { ...packets[50], sequenceNumber: 0 }),
    packets.with(50, { ...packets[50], payloadType: 101 }),
  ])
    assert.throws(() => contiguousPlayback(edit, audio));
});

test("a partial line reports only the contiguous prefix and cannot authorize an answer", () => {
  assert.equal(readbackPrefix([]), 0);
  assert.equal(readbackPrefix(packets.slice(1)), 0);
  assert.equal(readbackPrefix(packets.toSpliced(62, 1)), 62);
  assert.equal(
    readbackPrefix(packets.with(62, { ...packets[62], ssrc: 99 })),
    62,
  );
  assert.equal(readbackPrefix([packets.at(-1), ...packets]), 100);
  const readbackTiming = {
    speechEndedMs: 17000,
    ackMs: 16948,
    awaitingMs: 17499,
  };
  requireBatchReadback({ readbackTiming, receivedFrames: 100 });
  for (const receivedFrames of [0, 62, 99, 101, undefined])
    assert.throws(
      () => requireBatchReadback({ readbackTiming, receivedFrames }),
      /incomplete_readback/u,
    );
  for (const key of Object.keys(readbackTiming))
    for (const value of [17500, -1, undefined, null])
      assert.throws(
        () =>
          requireBatchReadback({
            readbackTiming: { ...readbackTiming, [key]: value },
            receivedFrames: 100,
          }),
        /incomplete_readback/u,
      );
});

test("the original PCMU turns must each occur once in wire order on the right leg", () => {
  const turns = [1, 2, 3, 4].map((byte, i) => ({
    ...packets[i],
    direction: i % 2 ? "callee" : "caller",
    payload: Buffer.alloc(160, byte),
    atUs: i * 20000,
  }));
  const bytes = turns.map((p) => p.payload);
  const check = (input) => checkTurns(input, ...bytes);
  assert.deepEqual(check(turns), turns.slice(-1));
  assert.equal(checkTurns(turns.slice(0, 3), ...bytes.slice(0, 3)), undefined);
  for (const edit of [
    turns.with(1, { ...turns[1], atUs: 40000 }),
    turns.with(2, { ...turns[2], direction: "callee" }),
    turns.with(3, { ...turns[3], payload: turns[2].payload }),
    [...turns, turns[0]],
    turns.slice(1),
    turns.slice(0, 3),
  ])
    assert.throws(() => check(edit));
});

function wire() {
  const w = observeDuplexReadback();
  const events = [];
  const socket = () => w.attach({ hook: (...args) => events.push(args) });
  const c = socket();
  const request = {
    type: "conversation.item.create",
    item: {
      content: [
        {
          text:
            "[APPLICATION_EVENT:confirmation_readback_request] " +
            JSON.stringify({
              confirmation_id: "a",
              authoritative_readback: "依跳表計費",
              verbatim_only: true,
            }),
        },
      ],
    },
  };
  const send = (c, event = request) => c.hook("sent", JSON.stringify(event));
  const respond = (c, id = "r") => {
    for (const event of [
      { type: "response.created", response: { id } },
      {
        type: "response.output_audio.delta",
        response_id: id,
        delta: audio.toString("base64"),
      },
      { type: "response.output_audio.done", response_id: id },
      { type: "response.done", response: { id, status: "completed" } },
    ])
      c.hook("message", JSON.stringify(event));
  };
  send(c);
  const notes = [{ type: "spoke", prompt: "readback", responseId: "r", audio }];
  return { w, c, send, respond, notes, socket, events };
}

test("the outgoing Worker request and returned audio must share one socket and response", () => {
  const { w, c, send, respond, socket, notes, events } = wire();
  respond(socket());
  assert.throws(() => w.rendered("a", notes));
  respond(c);
  assert.deepEqual(w.rendered("a", notes), {
    scriptSha256: digestBytes("依跳表計費"),
    renderedPcmu: audio,
  });
  assert.equal(events.length, 9);
  assert.throws(() => w.rendered("b", notes));
  assert.throws(() => w.rendered("a", [...notes, ...notes]));
  assert.throws(() =>
    w.rendered("a", [{ ...notes[0], audio: audio.subarray(160) }]),
  );
  assert.throws(() => w.rendered("a", [{ ...notes[0], responseId: "other" }]));
  assert.throws(() => send(socket()));
});

test("two earlier phrases cannot end the call, and only one complete reply may follow the actual answer", () => {
  const speech = (id, atMs) => [
    { type: "speech_started", id, atMs },
    { type: "speech_ended", id, atMs: atMs + 100 },
  ];
  const frames = [
    ...speech(1, 0),
    ...speech(2, 110),
    { type: "played", sha256: "answer", atMs: 230 },
  ];
  const notes = [
    { type: "spoke", prompt: "readback" },
    { type: "result", call: { name: "respond_to_confirmation" } },
    { type: "spoke", prompt: "booked" },
  ];
  const read = (f, n = notes) => replyComplete(f, n, 1, "answer");
  assert.equal(read(frames), false);
  frames.push(...speech(3, 240));
  assert.equal(read(frames).id, 3);
  assert.equal(read(frames.slice(0, -1)), false);
  assert.throws(() => read([...frames, ...speech(4, 350)]));
  assert.throws(() => read(frames, [notes[0], notes[2], notes[1]]));
  assert.throws(() => read(frames, [...notes, notes[2]]));
  assert.throws(() => read(frames.with(-1, { ...frames.at(-1), id: 4 })));
});

test("a real silent packet on each side covers a nonzero UA sample phase", () => {
  const silence = Buffer.alloc(160, 0xff);
  const sides = [packets[0], packets.at(-1)].map((p, i) => ({
    ...p,
    payload: silence,
    sequenceNumber: (p.sequenceNumber + (i ? 1 : -1)) & 65535,
    timestamp: (p.timestamp + (i ? 160 : -160)) >>> 0,
  }));
  const input = [sides[0], ...packets, sides[1]];
  const expected = Buffer.concat([silence, audio, silence]);
  const actual = contiguousPlayback(input, expected);
  assert.equal(actual.length, 102);
  assert.equal(actual[0], input[0]);
  assert.equal(actual.at(-1), input.at(-1));
  for (const altered of [
    input.slice(1),
    input.slice(0, -1),
    input.with(0, packets[0]),
    input.with(-1, sides[0]),
  ])
    assert.throws(() => contiguousPlayback(altered, expected));
});

function joined() {
  const candidateSha = "a".repeat(40),
    profile = "media_only_deterministic",
    namespace = digestBytes("namespace");
  const scope = {
    candidateSha,
    profile,
    provider: "deterministic",
    evidenceClass: DETERMINISTIC,
    runNamespaceHash: namespace,
  };
  const entry = {
    runId: "run",
    candidateSha,
    profile,
    firstFailure: null,
    status: "blocked",
    liveAuthorized: false,
    livePasses: 0,
    lateArrivals: [],
    cleanup: ["provider", "worker", "asterisk", "api_db"].map((id) => ({
      id,
      status: "released",
    })),
  };
  const ids = { candidateSha, run: digestBytes(entry.runId), namespace };
  const common = {
    call_sha256: digestBytes("call"),
    channel_sha256: digestBytes("channel"),
    session_sha256: digestBytes("session"),
    db_call_sha256: digestBytes("db"),
    status: "sent",
    simulation: false,
  };
  const clips = [digestBytes("first"), digestBytes("second")];
  const transport = {
    candidateSha,
    run_sha256: ids.run,
    call_sha256: common.call_sha256,
    session_sha256: common.session_sha256,
    confirmation_sha256: digestBytes("confirmation"),
    proposal_sha256: digestBytes("proposal"),
    order_sha256: digestBytes("order"),
    caller_sha256: digestBytes("in"),
    callee_sha256: digestBytes("out"),
    pcap_sha256: digestBytes("pcap"),
    ua_sha256: digestBytes("reply"),
    api_ms: 12,
    speech_start_ms: 15,
    speech_end_ms: 20,
    bye_us: 23000,
  };
  const booking = {
    ...ids,
    call: common.call_sha256,
    channel: common.channel_sha256,
    session: common.session_sha256,
    apiCall: common.db_call_sha256,
    confirmation: transport.confirmation_sha256,
    order: transport.order_sha256,
    proposal: transport.proposal_sha256,
    pcap: transport.pcap_sha256,
    uaToPbx: { sha256: transport.caller_sha256 },
    pbxToUa: { sha256: transport.callee_sha256 },
    reply: { sha256: transport.ua_sha256, id: 4 },
    liveAuthorized: false,
    livePasses: 0,
    clips,
    cleanup: Array(3).fill("fulfilled"),
    playbackSource: "deterministic_peer_marker",
    decision: "confirm",
    returnProof: {
      status: "blocked",
      caseResult: null,
      livePasses: 0,
      reason: "transport_only",
      missing: ["independent_recognition"],
      transport,
    },
    caller: [
      { ...common, branch: "request", transcoded_sha256: clips[0], at_ms: 1 },
      {
        ...common,
        branch: "confirm",
        transcoded_sha256: clips[1],
        played_sha256: clips[0],
        confirmation_sha256: transport.confirmation_sha256,
        proposal_sha256: transport.proposal_sha256,
        rendered_sha256: digestBytes("marker"),
        received_sha256: digestBytes("marker"),
        speech_id: 3,
        presented_ms: 2,
        started_ms: 3,
        completed_ms: 4,
        armed_ms: 5,
        ended_ms: 6,
        at_ms: 7,
      },
    ],
  };
  const dispatch = { ...ids, offer: { proposal_sha256: booking.proposal } };
  return {
    scope,
    entry,
    booking,
    dispatch,
    transport,
    answer: booking.caller[1],
  };
}

test("a refusal binds a separate C12 recording and its exact receipt, with no booked return", () => {
  const { booking, scope, entry, answer, dispatch } = joined();
  const reply = booking.reply;
  delete booking.reply;
  delete booking.returnProof;
  booking.decision = answer.branch = "reject";
  answer.source_turn_id = "utt_c12_01";
  const check = () => {
    const bytes = Buffer.from(JSON.stringify(booking));
    dispatch.bookingSha256 = digestBytes(bytes);
    return checkRefusalRun(scope, entry, bytes, dispatch);
  };
  assert.deepEqual(check(), booking);
  assert.throws(() =>
    checkRefusalRun(scope, entry, JSON.stringify(booking, null, 2), dispatch),
  );
  booking.reply = reply;
  assert.throws(check);
  delete booking.reply;
  answer.source_turn_id = "utt_b01_02";
  assert.throws(check);
  answer.source_turn_id = "utt_c12_01";
  dispatch.namespace = digestBytes("another call");
  assert.throws(check);
});

for (const [name, change] of [
  [
    "entry failed release",
    (s) => (s.entry.cleanup[1].status = "release_failed"),
  ],
  ["peer cleanup rejected", (s) => (s.booking.cleanup[2] = "rejected")],
  ["authorization", (s) => (s.entry.liveAuthorized = true)],
  ["another namespace", (s) => (s.dispatch.namespace = digestBytes("other"))],
  ["prior dispatch", (s) => (s.dispatch.run = digestBytes("other"))],
  ["another SHA", (s) => (s.transport.candidateSha = "b".repeat(40))],
  ["another line", (s) => (s.answer.channel_sha256 = digestBytes("other"))],
  ["another call", (s) => (s.transport.call_sha256 = digestBytes("other"))],
  [
    "another session",
    (s) => (s.transport.session_sha256 = digestBytes("other")),
  ],
  ["another order", (s) => (s.transport.order_sha256 = digestBytes("other"))],
  [
    "another confirmation",
    (s) => (s.answer.confirmation_sha256 = digestBytes("other")),
  ],
  [
    "another proposal",
    (s) => (s.dispatch.offer.proposal_sha256 = digestBytes("other")),
  ],
  ["earlier segment", (s) => (s.booking.reply.id = s.answer.speech_id)],
  ["prior answer", (s) => (s.transport.speech_start_ms = s.transport.api_ms)],
  ["unheard marker", (s) => (s.answer.received_sha256 = digestBytes("other"))],
  [
    "missing audio hashes",
    (s) => {
      delete s.answer.received_sha256;
      delete s.answer.rendered_sha256;
    },
  ],
  ["reply after BYE", (s) => (s.transport.bye_us = 20000)],
  ["answer before completion", (s) => (s.answer.at_ms = 4)],
  ["other capture", (s) => (s.transport.pcap_sha256 = digestBytes("other"))],
  ["substituted caller", (s) => (s.answer.simulation = true)],
  [
    "claimed semantic success",
    (s) => (s.booking.returnProof.status = "verified"),
  ],
  ["live credit", (s) => (s.booking.returnProof.livePasses = 1)],
]) {
  test("isolated report refuses " + name, () => {
    const sample = joined();
    const check = () =>
      checkSameBooking(
        sample.scope,
        sample.entry,
        sample.booking,
        sample.dispatch,
      );
    check();
    change(sample);
    assert.throws(check);
  });
}

const privateFixture = (n = 2) => {
  const candidateSha = "d".repeat(40);
  const namespace = digestBytes("ns");
  const decisions =
    n === 2 ? ["consent", "refusal"] : ["refusal", "consent", "consent"];
  const data = decisions.map((expectedOutcome, slot) => {
    const scopeId = randomUUID();
    const callBinding = randomUUID() + "@compose";
    const source = {
      callBinding,
      fixture: {
        lineBindingId: randomUUID(),
        scopeId,
        tenantId: scopeId,
        providerAccountId: "spike-endpoint",
      },
      identity: { callBindingSha256: digestBytes(callBinding) },
    };
    const runId = randomUUID(),
      suffix = runId.replaceAll("-", "");
    Object.assign(source.fixture, {
      runId,
      dnis: batchLine(candidateSha, slot),
      brandId: "voice-audio-" + suffix,
      driverId: "audio-driver-" + suffix,
      vehicleId: "audio-vehicle-" + suffix,
    });
    Object.assign(source.identity, {
      databaseOidSha256: digestBytes("db" + slot),
      databaseNameSha256: digestBytes("voice_audio_" + suffix),
    });
    return { source, expectedOutcome, candidateSha, namespace };
  });
  const input = {
    batchId: randomUUID(),
    clockId: digestBytes(readFileSync("/proc/sys/kernel/random/boot_id")),
  };
  const env = {
    VOICE_COMPOSE_WORK: "/work",
    VOICE_AUDIO_HOSTED_PG: "1",
    VOICE_ISOLATED_CANDIDATE_SHA: candidateSha,
    VOICE_COMPOSE_LOCAL_CONCURRENT: "1",
  };
  const read = () =>
    readBookingBatch(
      {
        ...env,
        VOICE_COMPOSE_PRIVATE_BATCH: JSON.stringify({
          ...input,
          inputs: data.map(bookingInput),
        }),
      },
      namespace,
      candidateSha,
    );
  return { data, input, read, env };
};

for (const size of [2, 3]) {
  test(
    "every isolated line is bound before admission for " + size + " calls",
    () => {
      const { read, data } = privateFixture(size);
      const batch = read();
      assert.equal(batch.lines.length, size);
      for (const [i, line] of batch.lines.entries()) {
        assert.equal(line.expectedOutcome, data[i].expectedOutcome);
        assert.deepEqual(line.input.fixture, data[i].source.fixture);
      }
    },
  );
}
for (const [label, change] of [
  ["missing phone", (f) => f.data.pop()],
  ["foreign boot", (f) => (f.input.clockId = digestBytes("different"))],
  [
    "crossed dnis",
    (f) => (f.data[0].source.fixture.dnis = f.data[1].source.fixture.dnis),
  ],
  ["wrong scope", (f) => (f.data[1].namespace = digestBytes("other"))],
  ["wrong control", (f) => (f.data[1].expectedOutcome = "consent")],
  [
    "reused OID",
    (f) =>
      (f.data[0].source.identity.databaseOidSha256 =
        f.data[1].source.identity.databaseOidSha256),
  ],
  [
    "reused UA",
    (f) => {
      f.data[1].source.callBinding = f.data[0].source.callBinding;
      f.data[1].source.identity.callBindingSha256 =
        f.data[0].source.identity.callBindingSha256;
    },
  ],
  ["outside local mode", (f) => (f.env.VOICE_COMPOSE_LOCAL_CONCURRENT = "0")],
  [
    "unrelated rejection",
    (f) => (f.env.VOICE_COMPOSE_REJECTION_DIAGNOSTIC = "1"),
  ],
  ["truncation", (f) => (f.env.VOICE_COMPOSE_FAULT = "cut_return")],
  ["unrelated pair", (f) => (f.env.VOICE_COMPOSE_DISPATCH_PAIR = "unexpected")],
]) {
  test("reject a malformed batch before SIP: " + label, () => {
    const f = privateFixture();
    change(f);
    assert.throws(f.read);
  });
}
test("a batch frees all three leases on a mid-call error", async () => {
  const finished = new Set(),
    opened = new Set();
  let n = 0;
  const create = async (env, fn) => {
    const i = n++;
    opened.add(i);
    try {
      await fn(i);
    } finally {
      finished.add(i);
    }
  };
  await assert.rejects(
    withBatchDatabases(
      create,
      {},
      async (...runs) => {
        assert.deepEqual(runs, [0, 1, 2]);
        assert.equal(finished.size, 0);
        throw Error("interrupted");
      },
      3,
    ),
    /interrupted/u,
  );
  assert.equal(finished.size, 3);
  assert.deepEqual(finished, opened);
  await assert.rejects(withBatchDatabases(create, {}, () => {}, 4));
});
function localReport() {
  const candidateSha = "9".repeat(40);
  const entry = {
    status: "blocked",
    exitCode: 2,
    profile: "media_only_deterministic",
    firstFailure: null,
    unsettledStepId: null,
    lateArrivals: [],
    smokePlanSha256: manifestSha256(loadSmokePlan()),
    candidateSha,
    runId: randomUUID(),
    stages: ["api_db", "asterisk", "worker", "provider"].map((id) => ({
      id,
      status: "acquired",
    })),
    results: {
      failed: [],
      not_run: [],
      passed: SMOKE_STEP_IDS.slice(0, 3).map((id) => ({ id })),
      blocked: SMOKE_STEP_IDS.slice(3).map((id) => ({
        id,
        reason: "live_not_authorized",
      })),
    },
    livePasses: 0,
    liveAuthorized: false,
  };
  entry.cleanup = entry.stages
    .map((s) => ({ ...s, status: "released" }))
    .reverse();
  return entry;
}
test("only a fully released blocked report for the same candidate has local credit", () => {
  const entry = localReport();
  const { candidateSha } = entry;
  batchEntry(entry, candidateSha);
  for (const change of [
    (r) => (r.runId = null),
    (r) => (r.candidateSha = "a".repeat(40)),
    (r) => r.cleanup.pop(),
    (r) => r.cleanup.reverse(),
    (r) => r.stages.reverse(),
    (r) => (r.exitCode = 0),
    (r) => r.lateArrivals.push({}),
    (r) => r.results.failed.push({}),
    (r) => r.results.not_run.push({}),
    (r) => (r.smokePlanSha256 = digestBytes("other")),
    (r) => (r.stages[1].status = "failed"),
    (r) => (r.liveAuthorized = true),
    (r) => (r.livePasses = 1),
    (r) => r.results.passed.reverse(),
    (r) => r.results.blocked.pop(),
    (r) => (r.firstFailure = { stepId: "booking_happy_path" }),
  ]) {
    const drift = structuredClone(entry);
    change(drift);
    assert.throws(() => batchEntry(drift, candidateSha));
  }
});
test("PBX and system inventories both have to return to idle", () => {
  const before = {
    databases: ["control"],
    sockets: ["postgres"],
    processes: [],
    containers: [],
    work: [],
  };
  const pbx = { channels: 0, calls: 0, bridges: 0 };
  const check = (after, inside) => batchCleanup(before, after, inside);
  assert.deepEqual(check(structuredClone(before), pbx), {
    ...pbx,
    testDatabases: 0,
    listeners: 0,
  });
  for (const field of Object.keys(pbx))
    assert.throws(() => check(before, { ...pbx, [field]: 1 }));
  for (const field of Object.keys(before)) {
    const after = structuredClone(before);
    after[field].push("unexpected");
    assert.throws(() => check(after, pbx));
  }
  assert.throws(() => check(before, undefined));
});
function armedBatch(t) {
  const batch = privateFixture().read();
  batch.folder = mkdtempSync(join(tmpdir(), "voice-presented-"));
  t.after(() => rmSync(batch.folder, { recursive: true, force: true }));
  const call = batch.lines[0].input.callBinding;
  const armed = {
    session: randomUUID(),
    confirmation: randomUUID(),
    sequence: 15,
    generation: 2,
  };
  const proposal = {
    status: "awaiting_confirmation",
    voiceSessionId: armed.session,
    proposalId: randomUUID(),
    intentId: randomUUID(),
    proposalRef: randomUUID(),
    operationRef: randomUUID(),
  };
  const shown = {
    playbackId: randomUUID(),
    playbackSequence: armed.sequence,
    playbackGeneration: armed.generation,
    proposal,
  };
  const path = join(batch.folder, "playback-0.private.json");
  const booking = {
    session: digestBytes(armed.session),
    confirmation: digestBytes(armed.confirmation),
    call: digestBytes(call),
    proposal: digestBytes(proposal.proposalRef),
  };
  const save = () =>
    (booking.presentation = saveBatchPresentation(
      batch,
      0,
      call,
      armed,
      shown,
    ));
  const read = () => readBatchPresentation(batch, 0, call, booking);
  return { batch, call, armed, shown, booking, save, read, path };
}
test("freeze the exact playback before answering without exposing private identity", (t) => {
  const f = armedBatch(t),
    { booking, armed, shown, read, save, path } = f;
  assert.throws(read);
  const proof = save();
  assert.throws(save, /EEXIST/u);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert(Object.isFrozen(proof));
  const { pin } = read();
  assert(Object.isFrozen(pin));
  for (const [k, value] of Object.entries(pin)) {
    if (typeof value === "string") {
      assert(!JSON.stringify(booking).includes(value));
      if (k !== "sessionId")
        assert.equal(proof[k + "Sha256"], digestBytes(value));
    } else assert.equal(proof[k], value);
  }
  assert.equal(Object.keys(proof).length, 8);
  armed.confirmation = randomUUID();
  shown.proposal.proposalRef = randomUUID();
  assert.deepEqual(read(), { pin, proof });
});
for (const key of [
  "sessionId",
  "confirmationId",
  "proposalId",
  "intentId",
  "proposalRef",
  "operationRef",
  "playbackId",
  "playbackSequence",
  "playbackGeneration",
]) {
  test(
    "a different frozen " + key + " cannot validate the current decision",
    (t) => {
      const f = armedBatch(t);
      f.save();
      const entry = JSON.parse(readFileSync(f.path));
      entry.pin[key] =
        typeof entry.pin[key] === "string" ? randomUUID() : entry.pin[key] + 1;
      writeFileSync(f.path, JSON.stringify(entry));
      assert.throws(f.read, /changed_presentation/);
    },
  );
}
test("reject another line and a different batch even with an otherwise valid presentation", (t) => {
  const f = armedBatch(t);
  const { batch, call, booking } = f;
  assert.throws(
    () => saveBatchPresentation(batch, 1, call, f.armed, f.shown),
    /crossed_presentation/,
  );
  f.save();
  for (const x of [
    { batchId: randomUUID() },
    { namespace: digestBytes("other") },
    { clockId: digestBytes("other boot") },
  ]) {
    assert.throws(
      () => readBatchPresentation({ ...batch, ...x }, 0, call, booking),
      /crossed_presentation/,
    );
  }
  assert.throws(
    () =>
      readBatchPresentation(
        batch,
        0,
        batch.lines[1].input.callBinding,
        booking,
      ),
    /crossed_presentation/,
  );
  delete booking.presentation;
  assert.throws(f.read, /changed_presentation/);
});
for (const [name, change] of [
  [
    "no ACK",
    (f) => {
      delete f.armed.confirmation;
    },
  ],
  [
    "foreign session",
    (f) => {
      f.shown.proposal.voiceSessionId = randomUUID();
    },
  ],
  [
    "already consumed",
    (f) => {
      f.shown.proposal.status = "consumed";
    },
  ],
  [
    "different playback",
    (f) => {
      f.shown.playbackGeneration++;
    },
  ],
  [
    "stale playback",
    (f) => {
      f.armed.sequence--;
    },
  ],
  [
    "negative sequence",
    (f) => {
      f.armed.sequence = f.shown.playbackSequence = -1;
    },
  ],
  [
    "no playback",
    (f) => {
      f.shown.playbackId = "";
    },
  ],
  [
    "missing intent",
    (f) => {
      delete f.shown.proposal.intentId;
    },
  ],
]) {
  test("do not persist an incomplete or stale presentation: " + name, (t) => {
    const f = armedBatch(t);
    change(f);
    assert.throws(f.save, /invalid_presentation|crossed_presentation/);
    assert.throws(() => statSync(f.path), /ENOENT/u);
  });
}

function dialGroup(size = 2) {
  const ac = new AbortController();
  const registered = [];
  const slots = Array.from({ length: size }, (_, slot) => ({ slot }));
  const barrier = bookingBarrier(
    ac.signal,
    {
      slots,
      register(slot, port) {
        registered.push([slot, port]);
      },
    },
    () => {},
  );
  return { ac, slots, registered, ...barrier };
}
test("batch retains the original timeout while every participant finishes cleanup", async () => {
  const g = dialGroup();
  const first = new Error("readback_timeout");
  const work = g.slots.map(async (leg) =>
    g.dialTogether(leg, { port: 7000 + leg.slot }),
  );
  await g.finishAll(work);
  assert.deepEqual(g.registered, [
    [0, 7000],
    [1, 7001],
  ]);
  g.stopBatch(first);
  let released = false;
  const cleanup = Promise.resolve().then(() => {
    released = true;
    throw new Error("provider_unavailable");
  });
  await assert.rejects(
    g.finishAll([cleanup, Promise.reject(first)]),
    (err) => err === first,
  );
  assert.equal(released, true);
  assert.equal(g.signal.reason, first);
});
test("aborting setup also releases a line waiting for an absent participant", async () => {
  const g = dialGroup(3);
  const waiting = g.dialTogether(g.slots[0], { port: 7000 });
  const expected = new Error("external deadline");
  g.ac.abort(expected);
  await assert.rejects(waiting, (err) => err === expected);
  await assert.rejects(
    g.dialTogether(g.slots[1], { port: 7001 }),
    (err) => err === expected,
  );
  assert.deepEqual(g.registered, [[0, 7000]]);
});
test("a duplicate participant cannot trigger an early dial", async () => {
  const g = dialGroup();
  const work = [0, 0].map(() => g.dialTogether(g.slots[0], { port: 7000 }));
  await assert.rejects(g.finishAll(work), /invalid_batch_participant/u);
  assert.deepEqual(g.registered, [[0, 7000]]);
});

for (const size of [2, 3]) {
  test(
    "prepare " +
      size +
      " empty databases one at a time and hold all leases for the call",
    async () => {
      const active = new Set(),
        finished = [];
      let starting = 0,
        created = 0;
      const create = async (env, use) => {
        const ordinal = ++created;
        assert.equal(++starting, 1);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(--starting, 0);
        active.add(ordinal);
        try {
          return await use(ordinal);
        } finally {
          active.delete(ordinal);
          finished.push(ordinal);
        }
      };
      const value = await withBatchDatabases(
        create,
        {},
        async (...runs) => {
          assert.equal(active.size, size);
          assert.deepEqual([...active], runs);
          assert.equal(finished.length, 0);
          return runs.length;
        },
        size,
      );
      assert.equal(value, size);
      assert.equal(finished.length, size);
      assert.equal(active.size, 0);
    },
  );
}
for (const failure of [1, 2, 3]) {
  test(
    "a failed migration at slot " +
      failure +
      " frees the earlier leases without starting another call",
    async () => {
      let attempts = 0,
        used = false,
        closed = 0;
      const create = async (env, use) => {
        const i = ++attempts;
        if (i === failure) throw Error("migration_failed");
        try {
          await use(i);
        } finally {
          closed++;
        }
      };
      await assert.rejects(
        withBatchDatabases(
          create,
          {},
          async () => {
            used = true;
          },
          3,
        ),
        /migration_failed/u,
      );
      assert.equal(attempts, failure);
      assert.equal(closed, failure - 1);
      assert.equal(used, false);
    },
  );
}

function testScope() {
  return {
    candidateSha: localReport().candidateSha,
    candidateIdHash: digestBytes("sha"),
    apiImageDigest: "sha256:" + digestBytes("api"),
    workerImageDigest: "sha256:" + digestBytes("worker"),
    pbxPackageDigest: "sha256:" + digestBytes("asterisk"),
    pbxModuleManifest: artifactRef(digestBytes("modules")),
    schemaVersion: "1",
    migrationSha256: digestBytes("schema"),
    fixtureSha256,
    dataSha256: digestBytes("data"),
    configSha256: digestBytes("config"),
    corpusSha256: digestBytes("corpus"),
    promptSha256: digestBytes("prompt"),
    toolSchemaSha256: digestBytes("tools"),
    environment: "isolated_hosted",
    runNamespaceHash: digestBytes("measurement"),
    evidenceClass: DETERMINISTIC,
    provider: "deterministic",
    model: "scripted",
    region: "offline",
    protocol: "ga",
    profile: "media_only_deterministic",
    audioProfile: {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: 20,
    },
    costCeilingUsdMicros: 0,
  };
}
test("same build, corpus and resource scope for both batches before SIP", () => {
  const measured = testScope();
  const ns = [digestBytes("first"), digestBytes("second")];
  const scopes = batchScopes(measured, ns);
  const restore = (scope) => ({
    ...scope,
    runNamespaceHash: measured.runNamespaceHash,
  });
  assert.deepEqual(scopes.map(restore), [measured, measured]);
  for (const bad of [
    { region: "live" },
    { costCeilingUsdMicros: 1 },
    { provider: "openai_realtime" },
    { corpusSha256: "" },
    { workerImageDigest: "latest" },
  ])
    assert.throws(() => batchScopes({ ...measured, ...bad }, ns));
  for (const ids of [
    [ns[0]],
    [ns[0], ns[0]],
    [measured.runNamespaceHash, ns[0]],
  ])
    assert.throws(() => batchScopes(measured, ids));
});
test("two successful summaries cannot be spliced across builds, calls or scopes", () => {
  const scopes = batchScopes(testScope(), [
    digestBytes("first"),
    digestBytes("second"),
  ]);
  const results = scopes.map((scope, i) => {
    const target = i + 2;
    const fields = (names) =>
      Object.fromEntries(
        names.map((k) => [k + "Sha256", digestBytes(randomUUID())]),
      );
    return {
      entry: localReport(),
      namespace: scope.runNamespaceHash,
      scopeSha256: manifestSha256(scope),
      totals: {
        candidateSha: scope.candidateSha,
        batchId: randomUUID(),
        clockId: "same",
        target,
        consent: i + 1,
        refusal: 1,
        overlapUs: 15,
        livePasses: 0,
        totals: Object.fromEntries(
          [
            "orders",
            "jobs",
            "assignments",
            "tasks",
            "dispatch",
            "receipts",
            "consumed",
          ].map((k) => [k, i + 1]),
        ),
      },
      calls: Array.from({ length: target }, (_, slot) => ({
        pre: fields([
          "runId",
          "scopeId",
          "driverId",
          "vehicleId",
          "databaseName",
          "databaseOid",
          "callBinding",
          "allowlist",
        ]),
        observed: {
          ...fields([
            "callId",
            "voiceSessionId",
            "recordingId",
            "confirmationId",
            "proposalId",
            "intentId",
            "manifest",
            "orderId",
            "dispatchJobId",
            "assignmentId",
            "taskId",
          ]),
          decision: slot === i + 1 ? "refusal" : "consent",
        },
      })),
    };
  });
  assert.equal(verifyBatchPair(scopes, results), true);
  assert.throws(() => verifyBatchPair(scopes, results.slice(0, 1)));
  for (const bad of [
    { corpusSha256: digestBytes("new") },
    { apiImageDigest: "sha256:" + digestBytes("other") },
    { candidateSha: "b".repeat(40) },
  ]) {
    const mixed = [scopes[0], { ...scopes[1], ...bad }];
    assert.throws(() =>
      verifyBatchPair(mixed, [
        results[0],
        { ...results[1], scopeSha256: manifestSha256(mixed[1]) },
      ]),
    );
  }
  for (const alter of [
    ([a, b]) => (b.entry.runId = a.entry.runId),
    ([a, b]) => (b.totals.batchId = a.totals.batchId),
    ([a, b]) => (b.calls[0].pre = a.calls[0].pre),
    ([a, b]) =>
      (b.calls[0].observed.recordingIdSha256 =
        a.calls[0].observed.recordingIdSha256),
    ([a, b]) =>
      (b.calls[0].observed.orderIdSha256 = a.calls[0].observed.orderIdSha256),
    ([, b]) => (b.totals.clockId = "other"),
    ([, b]) => (b.totals.totals.tasks = 1),
    ([, b]) => (b.totals.overlapUs = 0),
    ([, b]) => b.calls.pop(),
  ]) {
    const copy = structuredClone(results);
    alter(copy);
    assert.throws(() => verifyBatchPair(scopes, copy));
  }
});
test("raw UA microseconds are private and must belong to that exact slot", (t) => {
  const { batch } = armedBatch(t);
  const events = batch.lines.map(({ input }, i) => [
    { type: "calling", call_id: input.callBinding, at_us: 1 + i },
    { type: "answered", status: 200, at_us: 4 + i },
    { type: "ended", at_us: 9 + i },
  ]);
  const pbx = { channels: 0, calls: 0, bridges: 0 };
  for (const invalid of [
    events.toReversed(),
    events.slice(0, 1),
    events.with(0, events[1]),
    events.with(0, events[0].toReversed()),
  ])
    assert.throws(() => saveBatchEvents(batch, invalid, pbx));
  saveBatchEvents(batch, events, pbx);
  const path = join(batch.folder, "events.json");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path)).events, events);
  assert.throws(() => saveBatchEvents(batch, events, pbx), /EEXIST/u);
});

test("a released booking failure allows diagnosis but is never an accepted entry", () => {
  const good = localReport();
  const late = localReport();
  const { candidateSha } = good;
  late.exitCode = 1;
  late.status = "failed";
  late.firstFailure = {
    phase: "call",
    stepId: "booking_happy_path",
    reason: "call_rejected",
    error: { code: "readback_timeout" },
  };
  late.results.passed = late.results.passed.slice(0, 1);
  late.results.failed = [{ id: "booking_happy_path", reason: "call_rejected" }];
  late.results.not_run = SMOKE_STEP_IDS.slice(2).map((id) => ({
    id,
    reason: null,
  }));
  late.results.blocked = [];
  assert.equal(canReproduceBookingFailure(good, late, candidateSha), true);
  good.results.passed = good.results.passed.slice(0, 1);
  good.results.blocked.unshift(
    { id: "booking_happy_path", reason: "booking_rejected" },
    { id: "dispatch_readback", reason: "missing_booking_receipt" },
  );
  assert.equal(canReproduceBookingFailure(late, good, candidateSha), true);
  for (const code of [
    "readback_timeout",
    "business_session",
    "booking_return_speech_window",
  ]) {
    late.firstFailure.error.code = code;
    assert.equal(canReproduceBookingFailure(late, good, candidateSha), true);
    assert.throws(() => batchEntry(late, candidateSha), /incomplete_batch/);
    const confirmed = localReport();
    assert.equal(
      canReproduceBookingFailure(confirmed, late, candidateSha),
      code !== "booking_return_speech_window",
    );
  }
  late.firstFailure.error.code = "readback_timeout";
  for (const mutate of [
    (r) => r.results.not_run.pop(),
    (r) => r.results.blocked.push({}),
    (r) => (r.firstFailure.error.code = "different_failure"),
    (r) => (r.liveAuthorized = true),
    (r) => (r.livePasses = 1),
    (r) => (r.runId = good.runId),
    (r) => r.cleanup.pop(),
    (r) => (r.cleanup[0].status = "failed"),
    (r) => r.stages.pop(),
    (r) => (r.candidateSha = "b".repeat(40)),
    (r) => (r.smokePlanSha256 = "other"),
    (r) => r.results.failed.push({}),
  ]) {
    const wrong = structuredClone(late);
    mutate(wrong);
    assert.equal(canReproduceBookingFailure(wrong, good, candidateSha), false);
  }
  assert.equal(canReproduceBookingFailure(late, null, candidateSha), false);
});
