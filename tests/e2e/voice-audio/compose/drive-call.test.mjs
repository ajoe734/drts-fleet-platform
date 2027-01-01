import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeRtpPacket } from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { ENTITY_ID } from "../asterisk/isolated/staging.mjs";
import { digestBytes } from "../evidence/format.mjs";
import {
  API_LIMIT,
  apiRoom,
  driveCall,
  observeBookingApi,
  packetProfile,
  checkBridge,
  bookingReadback,
  waitForTriggerArchive,
  checkTriggerRelease,
  carrierEnded,
} from "./drive-call.mjs";

test("trigger routing refuses a live profile, a smoke step, the original D1 reference and a different run", async () => {
  let calls = 0;
  const resource = {
    runId: "isolated",
    candidateSha: "a".repeat(40),
    triggerScenario(id, signal, race) {
      assert.equal(signal, input.signal);
      if (id === "VA-H11") assert.equal(race, "agent_first");
      else assert.equal(race, undefined);
      calls++;
    },
  };
  const input = {
    runId: resource.runId,
    candidateSha: resource.candidateSha,
    profile: "media_only_deterministic",
    scenarioId: "VA-H06",
    resources: new Map([["provider", resource]]),
    signal: new AbortController().signal,
  };
  for (const change of [
    { profile: "D2_sip_audio_live_provider" },
    { profile: "D1_contract_unit" },
    { step: { id: "sip_basic", order: 1 } },
    { scenarioId: "VA-R04" },
    { scenarioId: "VA-B01" },
    { scenarioId: "VA-H11" },
    { scenarioId: "VA-H11", race: "unknown" },
    { race: "agent_first" },
    { runId: "elsewhere" },
    { candidateSha: "b".repeat(40) },
  ])
    await assert.rejects(
      driveCall({ ...input, ...change }),
      /invalid_trigger|cross_run/u,
    );
  await assert.rejects(driveCall({ ...input, signal: AbortSignal.abort() }), {
    name: "AbortError",
  });
  assert.equal(calls, 0);
  assert.deepEqual(await driveCall(input), { status: "not_run" });
  assert.deepEqual(
    await driveCall({ ...input, scenarioId: "VA-H11", race: "agent_first" }),
    { status: "not_run" },
  );
  assert.equal(calls, 2);
});

test("the next dial waits until no API route can exceed the limit the API enforces", () => {
  const limits = readFileSync(
    new URL(
      "../../../../apps/api/src/common/throttling/rate-limit.constants.ts",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(
    limits,
    /GLOBAL_RATE_LIMIT = \[\s*\{\s*ttl: minutes\(1\),\s*limit: 60,/u,
  );
  assert.deepEqual(API_LIMIT, { requests: 60, windowMs: 60_000 });

  let at = 0;
  const room = apiRoom(() => at);
  const session = (n) =>
    "/api/callcenter/voice/sessions/" +
    String(n).padStart(8, "0") +
    "-0000-4000-8000-000000000000";
  assert.equal(room.delay("VA-H11"), 0);
  // One read a second, each for a different call: the limit is per route.
  for (; at < 46_000; at += 1000) room.count("GET", session(at));
  // Other routes and methods have limits of their own.
  for (let n = 0; n < 40; n++) room.count("POST", session(n));
  for (let n = 0; n < 40; n++)
    room.count("GET", session(n) + "/recording-events");
  // The fifteenth request of A04 is sent seven seconds after its dial or
  // later. Only by then must the first of the 46 reads have expired.
  assert.equal(room.delay("VA-A04"), 8_000);
  assert.equal(room.delay("VA-H06"), 48_000);
  assert.equal(room.delay("VA-H11"), 48_000);
  at += 8_000;
  assert.equal(room.delay("VA-A04"), 0);
  assert.equal(room.delay("VA-H11"), 40_000);
  at += 40_000;
  assert.equal(room.delay("VA-H11"), 0);
});

test("ten diagnostic calls that send as fast as allowed for stay within the limit in every minute", () => {
  const requests = { "VA-H06": 25, "VA-H07": 25, "VA-H11": 40 };
  const ids = ["VA-H06", "VA-H07", "VA-H11", "VA-H11", "VA-H11", "VA-R01"];
  ids.push("VA-A01", "VA-A02", "VA-A04", "VA-A05");
  let at = 0;
  const sent = [];
  const room = apiRoom(() => at);
  for (const id of ids) {
    at += room.delay(id);
    const dialed = at;
    for (let n = 1; n <= (requests[id] ?? 15); n++) {
      at = dialed + Math.max(0, n - 8) * 1000;
      room.count("GET", "/api/callcenter/voice/sessions/s");
      sent.push(at);
    }
  }
  assert.equal(sent.length, 245);
  for (const end of sent)
    assert.ok(
      sent.filter((ms) => ms > end - API_LIMIT.windowMs && ms <= end).length <=
        API_LIMIT.requests,
    );
  // 245 requests need four full minutes and five requests more. The isolated
  // check has 900 s in all, so the pacing must stay close to that.
  assert.ok(at < 260_000, String(at));
});

test("the API observer counts every request, also one that the API refuses", async () => {
  const candidateSha = "a".repeat(40);
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(429, {
      "content-type": "application/json",
      "x-drts-candidate-sha": candidateSha,
    });
    res.end("{}");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const origin = "http://127.0.0.1:";
  const observer = await observeBookingApi({
    baseUrl: origin + upstream.address().port + "/api",
    candidateSha,
    port: 0,
  });
  try {
    assert.equal(observer.dialDelay("VA-H11"), 0);
    for (let n = 0; n < 21; n++) {
      const reply = await fetch(
        origin + observer.port + "/api/callcenter/voice/sessions/s",
      );
      assert.equal(reply.status, 429);
      await reply.arrayBuffer();
    }
    const delay = observer.dialDelay("VA-H11");
    assert.ok(delay > 20_000 && delay <= 29_000, String(delay));
    assert.equal(observer.dialDelay("VA-A04"), 0);
  } finally {
    await observer.close();
    upstream.close();
    upstream.closeAllConnections();
  }
});

function packets({
  codec = "PCMU/8000",
  pt = 0,
  size = 160,
  delta = size,
} = {}) {
  const message = (request, from, to, port) => ({
    from,
    to,
    payload: Buffer.from(
      [
        request,
        "Call-ID: dialog",
        "CSeq: 1 INVITE",
        "",
        "v=0",
        "c=IN IP4 127.0.0.1",
        `m=audio ${port} RTP/AVP 0`,
        `a=rtpmap:0 ${codec}`,
        "",
      ].join("\r\n"),
    ),
  });
  return [
    message("INVITE sip:pbx@127.0.0.1 SIP/2.0", 15061, 15060, 16000),
    message("SIP/2.0 200 OK", 15060, 15061, 20000),
    ...[0, 1, 2].map((i) => ({
      from: 16000,
      to: 20000,
      payload: encodeRtpPacket({
        payloadType: pt,
        sequenceNumber: 65534 + i,
        timestamp: 0xffffff60 + i * delta,
        ssrc: 42,
        payload: Buffer.alloc(size),
      }),
    })),
  ];
}
test("ptime follows PCMU RTP timestamps and payload across wrap, not a fixed 20 ms setting", () => {
  for (const size of [80, 160, 320])
    assert.deepEqual(packetProfile(packets({ size }), "dialog"), {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: size / 8,
    });
});
test("no packet pin from fewer than three frames, foreign dialog, clock, payload or unbound port", () => {
  const wrong = packets();
  wrong.at(-1).to++;
  for (const invalid of [
    packets().slice(0, -1),
    wrong,
    packets({ codec: "PCMA/8000" }),
    packets({ pt: 8 }),
    packets({ delta: 80 }),
  ])
    assert.equal(packetProfile(invalid, "dialog"), undefined);
  assert.equal(packetProfile(packets(), "another"), undefined);
});

test("each batch checks the fixed SIP and RTP pair, including the first caller", () => {
  const expected = packetProfile(packets(), "dialog");
  for (const [slot, rtp] of [16000, 16002, 16006].entries()) {
    const leg = packets();
    leg[0].from = leg[1].to = 15061 + slot;
    const offer = leg[0].payload.toString();
    const move = (port) => {
      leg[0].payload = Buffer.from(offer.replace("16000", String(port)));
      for (const packet of leg.slice(2)) packet.from = port;
    };
    move(rtp);
    assert.deepEqual(packetProfile(leg, "dialog", slot), expected);
    assert.equal(packetProfile(leg, "dialog", (slot + 1) % 3), undefined);
    move(16004);
    assert.equal(packetProfile(leg, "dialog", slot), undefined);
  }
});

test("Stasis and both sides of a single ExternalMedia bridge must identify this SIP dialog", () => {
  const events = ["PJSIP/spike-endpoint-0001", "WebSocket/media"].flatMap(
    (name, i) => {
      const channel = { name, id: String(i), protocol_id: "dialog" };
      return [
        { type: "StasisStart", asterisk_id: ENTITY_ID, channel },
        { type: "ChannelEnteredBridge", channel, bridge: { id: "bridge" } },
      ];
    },
  );
  assert.deepEqual(checkBridge(events, "dialog"), {
    caller: "0",
    media: "1",
    bridge: "bridge",
  });
  assert.throws(() => checkBridge(events, "another"), /unbound_stasis/u);
  assert.throws(
    () => checkBridge([...events, events[0]], "dialog"),
    /unbound_stasis/u,
  );
  assert.throws(
    () => checkBridge([...events, events.at(-1)], "dialog"),
    /unbound_bridge/u,
  );
  events.at(-1).bridge.id = "foreign";
  assert.throws(() => checkBridge(events, "dialog"), /unbound_bridge/u);
});

// Synthetic boundary rows. The isolated runner uses C04's own SQL readers.
function exampleBooking() {
  const slot = {
    voice_session_id: "session",
    input_epoch: 1,
    call_id: "call",
    confirmation_id: "id",
    proposal_ref: "ref",
    intent_id: "intent",
    operation_ref: "operation",
    proposal_id: "proposal",
    readback_playback_id: "play",
    armed_after_playback_seq: "3",
    playback_generation: 4,
    effect: "create_booking",
    timing: "on_demand",
    route_matches: true,
    state: "awaiting_answer",
  };
  const armed = {
    session: "session",
    confirmation: "id",
    sequence: 3,
    generation: 4,
  };
  const created = "2026-12-25T23:59:30.001+0000";
  const occurredAt = "2026-12-25T23:59:34.900Z";
  const sourceEventId =
    "asterisk-dtmf:" +
    digestBytes(
      JSON.stringify(["session", "channel", created, occurredAt, "1"]),
    );
  const carrierChannel = { id: "channel", creationtime: created };
  const recording = {
    events: [
      { type: "StasisStart", channel: carrierChannel, asterisk_id: "switch" },
      {
        type: "ChannelDtmfReceived",
        channel: carrierChannel,
        asterisk_id: "switch",
        timestamp: "2026-12-25T23:59:34.900+0000",
        digit: "1",
        duration_ms: 160,
      },
    ],
    proof: {
      consent: {
        digit: "1",
        durationMs: 160,
        sourceEventId,
        occurredAt,
        asteriskId: "switch",
        voiceSessionId: "session",
        channelId: "channel",
        carrierLegId: "leg",
      },
      disclosure: {
        carrierLegId: "leg",
        consentSourceEventId: sourceEventId,
        captureStartedAt: "2026-12-25T23:59:35.000Z",
        endMs: 1500,
      },
    },
  };
  const answer = {
    ...armed,
    decision: "confirm",
    orderId: "order",
    receivedFrames: 12,
    inputEpoch: 1,
    utterance: {
      callerLegId: "session",
      confirmationId: "id",
      startedAfterPlaybackSeq: 3,
      playbackGeneration: 4,
      sourceUtteranceRef: "caller",
      echoFiltered: true,
    },
    principalId: "principal",
    sourceUtteranceRefs: ["caller"],
  };
  const tools = { events: [], failures: [] };
  const append = (toolName) => {
    const shared = {
      atMs: tools.events.length,
      sessionIdHash: "connection",
      toolCallIdHash: String(tools.events.length),
    };
    tools.events.push(
      { ...shared, kind: "tool_call", toolName },
      { ...shared, kind: "tool_output" },
    );
  };
  ["resolve_location", "prepare_booking", "present_confirmation"].forEach(
    append,
  );
  const counts = {};
  const fill = (n) => {
    for (const key of [
      "orders",
      "jobs",
      "assignments",
      "tasks",
      "dispatch",
      "receipts",
      "consumed",
    ])
      counts[key] = n;
  };
  fill(0);
  const journal = [
    {
      kind: "closure",
      eventKey: "closure",
      scope: {
        brandId: "brand",
        callId: "call",
        legId: "leg",
        recordingId: digestBytes(JSON.stringify(["session", "leg"])),
      },
      payload: { endedAt: "2026-12-26T00:00:00.000Z", endMs: 25000 },
    },
  ];
  const settlement = {
    legId: "leg",
    evidenceRef: "manifest",
    report: {
      session_open: true,
      order_bound: true,
      dispatch: "completed",
      recording: "completed",
    },
  };
  const offered = {
    order_sha256: digestBytes("order"),
    job_sha256: digestBytes("job"),
    confirmation_sha256: digestBytes("id"),
    task_sha256: digestBytes("task"),
    assignment_sha256: digestBytes("assignment"),
    receipt_sha256: digestBytes("receipt"),
    work_sha256: digestBytes("work"),
    work: "completed",
  };
  const store = {
    VoiceBookingRepository: class {
      async readRecordingContinuation(id) {
        assert.equal(id, "session");
        return journal;
      }
    },
    readSlot: async (run, fixture, channel, confirmation) => {
      assert.equal(channel, "channel");
      assert.equal(
        confirmation,
        slot.state === "awaiting_answer" ? undefined : "id",
      );
      return slot;
    },
    capturePresentation: async (run, row, binding) => {
      assert.equal(row.state, "awaiting_answer");
      assert.equal(binding, armed);
      return {
        callId: "call",
        playbackId: "play",
        playbackSequence: 3,
        playbackGeneration: 4,
        armedAtInputEpoch: 1,
        proposal: {
          proposalRef: "ref",
          proposalId: "proposal",
          intentId: "intent",
          operationRef: "operation",
        },
      };
    },
    effects: async () => counts,
    readSettlement: async () => settlement,
    offered: async (run, fixture, row, presentation, hangup) => {
      assert.equal(presentation.playbackId, "play");
      assert.deepEqual(presentation.sourceUtteranceRefs, ["caller"]);
      assert.deepEqual(hangup, {
        voiceSessionId: "session",
        pbxCarrierLegId: "leg",
        endedAt: "2026-12-26T00:00:00.000Z",
        endMs: 25000,
      });
      return offered;
    },
    bindVoiceAudioReadback: () => ({
      createdBooking: async (input) => {
        assert.equal(input.expectOffer, false);
        assert.equal(input.confirmationId, slot.confirmation_id);
        assert.equal(input.orderId, "order");
        return {
          orderId: input.orderId,
          receiptId: "receipt",
          dispatchWorkId: "work",
          dispatchWorkStatus: slot.work_status,
          dispatchJobs: slot.job_id ? [{ id: slot.job_id }] : [],
        };
      },
    }),
    assertAwaitingFirstDispatch: (snapshot) =>
      assert.equal(snapshot.dispatchWorkStatus, "pending"),
  };
  const work = { status: "completed" };
  const carrier = { leg_id: "leg", ended: true };
  const run = {
    database: {
      query: async (sql, args) => {
        if (sql.includes("source_utterance_refs")) {
          assert.deepEqual(args, ["session", "id", "play", 4, 3]);
          return { rows: [{ refs: ["recent"] }] };
        }
        if (sql.includes("voice.call_leg")) {
          assert.deepEqual(args, ["session", "account", "channel"]);
          return { rows: [carrier] };
        }
        assert.match(sql, /JOIN voice.work_item/u);
        assert.deepEqual(args, [
          "session",
          "receipt",
          "call",
          "intent",
          "order",
          "work",
        ]);
        return { rows: [work] };
      },
    },
  };
  const readback = bookingReadback(
    run,
    { providerAccountId: "account", brandId: "brand" },
    store,
    tools,
  );
  function dispatchJob(ready) {
    slot.job_id = ready ? "job" : null;
    work.status =
      slot.work_status =
      settlement.report.dispatch =
        ready ? "completed" : "pending";
    for (const key of ["jobs", "assignments", "tasks"])
      counts[key] = Number(ready);
  }
  return {
    slot,
    answer,
    tools,
    counts,
    readback,
    store,
    settlement,
    journal,
    offered,
    dispatchJob,
    carrier,
    work,
    recording,
    present: () => readback.beforeAnswer("channel", armed, recording),
    confirm: () => {
      append("respond_to_confirmation");
      fill(1);
      Object.assign(slot, {
        decision: "confirm",
        state: "consumed",
        receipt_status: "succeeded",
        order_id: "order",
        job_id: "job",
        work_status: "completed",
      });
    },
    reject: () => {
      append("respond_to_confirmation");
      answer.decision = "reject";
      delete answer.orderId;
      delete answer.utterance;
      answer.sourceUtteranceRefs = ["recent"];
      const call = {
        name: "respond_to_confirmation",
        args: { decision: "reject", proposal_ref: "ref" },
        done: { call_id: "provider-call", response_id: "response" },
      };
      const data = {
        outcome: "ok",
        data: {
          decision_status: "rejected",
          proposal_ref: "ref",
          confirmation_id: "id",
        },
      };
      answer.refusal = {
        exchange: {
          name: call.name,
          decision: "reject",
          session_id: "session",
          statusCode: 201,
          data,
          context: {
            voiceSessionId: "session",
            providerCallId: call.done.call_id,
            providerResponseId: call.done.response_id,
            sourceUtteranceRefs: ["recent"],
          },
        },
        events: [
          { type: "judged", clip: "utt_c12_01", heard: 1, decision: "reject" },
          { type: "called", call },
          { type: "result", call, output: data },
        ],
      };
      Object.assign(slot, {
        decision: "reject",
        state: "invalidated",
        confirmation_state: "invalidated",
      });
    },
  };
}

test("C04 reads the original presentation and the same confirmed receipt through dispatch", async () => {
  const b = exampleBooking();
  await b.present();
  b.confirm();
  assert.deepEqual(await b.readback.booking(b.answer), { status: "passed" });
  const trace = {};
  assert.deepEqual(await b.readback.afterHangup(undefined, trace, 0), {
    status: "passed",
  });
  const dispatched = {};
  assert.deepEqual(await b.readback.dispatch(undefined, 0, dispatched), {
    status: "passed",
  });
  assert.equal(dispatched.offer.receipt_sha256, trace.command);
  assert.equal(dispatched.offer.work_sha256, trace.work);
  assert.equal(dispatched.closure, trace.closure);
  b.slot.job_id = "another";
  await assert.rejects(b.readback.dispatch(), /dispatch_mismatch/u);
});

test("C04 rejects a missing query, crossed tool outputs, a premature write or a stale answer", async () => {
  for (const corrupt of [
    (b) => b.tools.events.splice(0, 2),
    (b) => (b.tools.events[1].sessionIdHash = "foreign"),
    (b) => b.counts.orders++,
    (b) => delete b.counts.receipts,
  ]) {
    const b = exampleBooking();
    corrupt(b);
    await assert.rejects(b.present());
  }
  for (const corrupt of [
    (b) => (b.answer.inputEpoch = 0),
    (b) => (b.answer.orderId = "another"),
    (b) => (b.slot.input_epoch = 2),
    (b) => (b.answer.utterance.echoFiltered = false),
    (b) => (b.answer.utterance.callerLegId = "other"),
    (b) => (b.answer.utterance.startedAfterPlaybackSeq = 2),
    (b) => (b.answer.utterance.sourceUtteranceRef = "other"),
    (b) => b.tools.events.slice(-2).forEach((e) => (e.sessionIdHash = "stale")),
    (b) => (b.answer.receivedFrames = 0),
    (b) => b.slot.playback_generation++,
    (b) => (b.slot.proposal_ref = "other"),
    (b) => (b.slot.decision = "reject"),
    (b) => b.counts.tasks++,
    (b) => b.counts.orders++,
  ]) {
    const b = exampleBooking();
    await b.present();
    b.confirm();
    corrupt(b);
    await assert.rejects(b.readback.booking(b.answer));
  }
  const b = exampleBooking();
  b.counts.receipts++;
  await assert.rejects(b.readback.booking(), /unexpected_booking/u);
});

test("a refusal cannot borrow the affirmative utterance in place of spoken evidence", async () => {
  const b = exampleBooking();
  await b.present();
  const { utterance, sourceUtteranceRefs } = b.answer;
  b.reject();
  Object.assign(b.answer, { utterance, sourceUtteranceRefs });
  delete b.answer.refusal;
  await assert.rejects(b.readback.booking(b.answer));
});

test("a refusal requires the invalidated slot and zero effects, and cannot grant dispatch credit", async () => {
  const b = exampleBooking();
  await b.present();
  b.reject();
  assert.deepEqual(await b.readback.booking(b.answer), {
    status: "blocked",
    reason: "booking_rejected",
  });
  assert.equal(
    (await b.readback.afterHangup(undefined, {}, 0)).reason,
    "booking_rejected",
  );
  assert.deepEqual(await b.readback.dispatch(), {
    status: "blocked",
    reason: "missing_booking_receipt",
  });
  for (const key of Object.keys(b.counts)) {
    b.counts[key] = 1;
    await assert.rejects(b.readback.booking(b.answer), /unexpected_booking/u);
    b.counts[key] = 0;
  }
});

test("C04 follows the same receipt from pending through recorder closure and a later offer", async () => {
  const b = exampleBooking();
  await b.present();
  b.confirm();
  b.dispatchJob(false);
  const [closure] = b.journal.splice(0);
  await b.readback.booking(b.answer);
  b.answer.sourceUtteranceRefs[0] = "changed_after_booking";
  let reads = 0;
  b.store.readSettlement = async () => {
    if (++reads === 2) {
      b.journal.push(closure);
      b.dispatchJob(true);
    }
    return b.settlement;
  };
  assert.equal(
    (await b.readback.afterHangup(undefined, {}, 1500)).status,
    "passed",
  );
  assert.deepEqual(await b.readback.dispatch(undefined, 1500), {
    status: "passed",
  });
  assert.ok(reads >= 2);
});

test("C04 checks the ended carrier, journal, confirmed order, receipt and work even for an early job", async () => {
  for (const corrupt of [
    (b) => (b.slot.order_id = "swapped"),
    (b) => (b.slot.intent_id = "swapped"),
    (b) => (b.slot.decision = "reject"),
    (b) => (b.settlement.legId = "other"),
    (b) => (b.carrier.leg_id = "other"),
    (b) => (b.carrier.ended = false),
    (b) => (b.journal[0].scope.legId = "other"),
    (b) => (b.journal[0].scope.recordingId = "other"),
    (b) => (b.journal[0].payload.endMs = 0),
    (b) => delete b.journal[0].payload.endedAt,
    (b) => b.journal.push(b.journal[0]),
    (b) => (b.offered.receipt_sha256 = digestBytes("other")),
    (b) => (b.offered.work_sha256 = digestBytes("other")),
    (b) => (b.settlement.report.dispatch = "dead_letter"),
    (b) => (b.settlement.report.recording = "failed"),
    (b) => b.counts.assignments++,
  ]) {
    const b = exampleBooking();
    await b.present();
    b.confirm();
    await b.readback.booking(b.answer);
    assert.equal(
      (await b.readback.afterHangup(undefined, {}, 1500)).status,
      "passed",
    );
    corrupt(b);
    await assert.rejects(
      b.readback.dispatch(undefined, 0),
      undefined,
      String(corrupt),
    );
  }
});

test("C04 cannot replace a missing closure or evidence with a BYE or a job", async () => {
  for (const corrupt of [
    (b) => b.journal.pop(),
    (b) => delete b.settlement.evidenceRef,
    (b) => (b.settlement.report.order_bound = false),
    (b) => (b.settlement.report.recording = "pending"),
  ]) {
    const b = exampleBooking();
    await b.present();
    b.confirm();
    await b.readback.booking(b.answer);
    corrupt(b);
    assert.equal((await b.readback.dispatch(undefined, 0)).status, "blocked");
  }
});

test("a pending request is checked by command and work IDs and never counts as a driver offer", async () => {
  const b = exampleBooking();
  await b.present();
  b.confirm();
  b.dispatchJob(false);
  b.journal.length = 0;
  b.settlement.report.recording = null;
  await b.readback.booking(b.answer);
  const expected = { status: "blocked", reason: "missing_recording_proof" };
  assert.deepEqual(await b.readback.afterHangup(undefined, {}, 0), expected);
  assert.deepEqual(await b.readback.dispatch(undefined, 0), expected);
  await assert.rejects(b.readback.dispatch(AbortSignal.abort()), {
    name: "AbortError",
  });
  b.slot.order_id = "swapped";
  await assert.rejects(b.readback.dispatch(undefined, 0), /dispatch_mismatch/u);
});

test("hangup requires one ended inbound leg for the exact session, account and Stasis channel", async () => {
  for (const [rows, expected] of [
    [[], false],
    [[{ ended: false }], false],
    [[{ ended: true }, { ended: true }], false],
    [[{ ended: true }], true],
  ]) {
    const database = {
      async query(sql, args) {
        assert.match(sql, /ended_at IS NOT NULL AND ended_at >= started_at/);
        assert.match(
          sql,
          /FROM voice\.call_leg WHERE voice_session_id=\$1 AND provider_account_id=\$2\s+AND provider_leg_id=\$3 AND leg_role='inbound_carrier'/,
        );
        assert.deepEqual(args, ["session", "account", "channel"]);
        return { rows };
      },
    };
    assert.equal(
      await carrierEnded(
        { database },
        { providerAccountId: "account" },
        "channel",
        "session",
      ),
      expected,
    );
  }
});

test("C04 accepts a job that first appears between BYE and the first dispatch read", async () => {
  const b = exampleBooking();
  await b.present();
  b.confirm();
  b.dispatchJob(false);
  await b.readback.booking(b.answer);
  assert.equal(
    (await b.readback.afterHangup(undefined, {}, 1500)).status,
    "passed",
  );
  b.dispatchJob(true);
  assert.deepEqual(await b.readback.dispatch(undefined, 0), {
    status: "passed",
  });
});

test("a finalized recording alone cannot grant a pending dispatch credit", async () => {
  const b = exampleBooking();
  await b.present();
  b.confirm();
  b.dispatchJob(false);
  await b.readback.booking(b.answer);
  assert.equal(
    (await b.readback.afterHangup(undefined, {}, 0)).status,
    "passed",
  );
  assert.equal((await b.readback.dispatch(undefined, 0)).status, "blocked");
  b.journal[0].payload.endMs++;
  await assert.rejects(b.readback.dispatch(undefined, 0), /unbound_recording/u);
});

async function leasedDispatch() {
  const b = exampleBooking();
  await b.present();
  b.confirm();
  b.dispatchJob(false);
  await b.readback.booking(b.answer);
  assert.equal(
    (await b.readback.afterHangup(undefined, {}, 1500)).status,
    "passed",
  );
  // The dispatch job is visible before the offer transaction commits.
  b.slot.job_id = "job";
  b.counts.jobs = 1;
  b.work.status = b.slot.work_status = b.settlement.report.dispatch = "leased";
  return b;
}

test("C04 waits for the leased job's assignment and task before verifying the offer", async () => {
  const b = await leasedDispatch();
  let reads = 0;
  b.store.readSettlement = async () => {
    if (++reads === 2) b.dispatchJob(true);
    return b.settlement;
  };
  const verify = b.store.offered;
  b.store.offered = async (...args) => {
    assert.equal(reads, 2);
    return verify(...args);
  };
  const trace = {};
  assert.deepEqual(await b.readback.dispatch(undefined, 1500, trace), {
    status: "passed",
  });
  assert.equal(trace.offer.job_sha256, digestBytes("job"));
  assert.equal(trace.offer.assignment_sha256, digestBytes("assignment"));
  assert.equal(trace.offer.task_sha256, digestBytes("task"));
});

test("C04 blocks an unassigned lease at the deadline and rejects a completed job without an offer", async () => {
  const b = await leasedDispatch();
  b.store.offered = async () => assert.fail("no offer is available");
  assert.equal((await b.readback.dispatch(undefined, 0)).status, "blocked");
  b.work.status =
    b.slot.work_status =
    b.settlement.report.dispatch =
      "completed";
  await assert.rejects(
    b.readback.dispatch(undefined, 0),
    /unexpected_booking/u,
  );
});

test("C04 rejects duplicate, partial or misbound effects during a lease without retrying", async () => {
  for (const corrupt of [
    (b) => (b.counts.jobs = 2),
    (b) => (b.counts.assignments = b.counts.tasks = 2),
    (b) => (b.counts.assignments = 1),
    (b) => (b.counts.tasks = 1),
    (b) => delete b.counts.assignments,
    (b) => delete b.counts.tasks,
    (b) => (b.counts.receipts = 2),
    (b) => (b.counts.dispatch = 2),
    (b) => (b.slot.order_id = "other"),
  ]) {
    const b = await leasedDispatch();
    corrupt(b);
    let reads = 0;
    b.store.readSettlement = async () => {
      ++reads;
      return b.settlement;
    };
    await assert.rejects(
      b.readback.dispatch(undefined, 500),
      /unexpected_booking|dispatch_mismatch/u,
      String(corrupt),
    );
    assert.equal(reads, 1, String(corrupt));
  }
});

test("C04 rejects a replacement for the job first observed under lease", async () => {
  const b = await leasedDispatch();
  assert.equal((await b.readback.dispatch(undefined, 0)).status, "blocked");
  b.dispatchJob(true);
  b.slot.job_id = "other";
  b.offered.job_sha256 = digestBytes("other");
  await assert.rejects(b.readback.dispatch(undefined, 0), /dispatch_mismatch/u);
});

test("C04 checks job-only booking snapshots without granting offer credit", async () => {
  for (const status of ["pending", "leased", "completed"]) {
    const b = exampleBooking();
    await b.present();
    b.confirm();
    b.dispatchJob(false);
    b.work.status = b.slot.work_status = b.settlement.report.dispatch = status;
    if (status !== "pending") b.slot.job_id = "job";
    b.counts.jobs = 1;
    if (status === "completed") {
      await assert.rejects(b.readback.booking(b.answer), /unexpected_booking/u);
      continue;
    }
    assert.equal((await b.readback.booking(b.answer)).status, "passed");
    assert.equal(
      (await b.readback.afterHangup(undefined, {}, 1500)).status,
      "passed",
    );
    assert.equal((await b.readback.dispatch(undefined, 0)).status, "blocked");
    b.dispatchJob(true);
    assert.equal((await b.readback.dispatch(undefined, 0)).status, "passed");
  }
});

for (const [label, corrupt] of [
  ["different DTMF duration", ({ proof }) => (proof.consent.durationMs = 120)],
  [
    "different DTMF event time",
    ({ proof }) => (proof.consent.occurredAt = "2026-12-25T23:59:34.901Z"),
  ],
  [
    "different DTMF source",
    ({ proof }) =>
      (proof.disclosure.consentSourceEventId = proof.consent.sourceEventId =
        "asterisk-dtmf:" + "f".repeat(64)),
  ],
  [
    "replaced caller",
    ({ events }) =>
      (events[0].channel.creationtime = "2026-12-25T23:59:30.002+0000"),
  ],
  ["repeated tone", ({ events }) => events.push(events[1])],
  [
    "different stored leg",
    ({ proof }) => (proof.disclosure.carrierLegId = "other"),
  ],
]) {
  test("B01 rejects " + label + " before the answer", async () => {
    const b = exampleBooking();
    corrupt(b.recording);
    await assert.rejects(b.present(), /unbound_pbx_consent/u);
  });
}

for (const [label, corrupt] of [
  ["different recorder origin", (b) => b.journal[0].payload.endMs--],
  [
    "different terminal time",
    (b) => (b.journal[0].payload.endedAt = "2026-12-26T00:00:00.001Z"),
  ],
  [
    "closure before the disclosure tail",
    (b) =>
      Object.assign(b.journal[0].payload, {
        endedAt: "2026-12-25T23:59:36.499Z",
        endMs: 1499,
      }),
  ],
  [
    "changed leg without a closure",
    (b) => {
      b.carrier.leg_id = b.settlement.legId = "other";
      b.journal.length = 0;
    },
  ],
  [
    "changed leg with a matching journal",
    (b) => {
      b.carrier.leg_id =
        b.settlement.legId =
        b.journal[0].scope.legId =
          "other";
      b.journal[0].scope.recordingId = digestBytes(
        JSON.stringify(["session", "other"]),
      );
    },
  ],
]) {
  test("B01 rejects " + label + " after hangup", async () => {
    const b = exampleBooking();
    await b.present();
    b.confirm();
    await b.readback.booking(b.answer);
    corrupt(b);
    await assert.rejects(
      b.readback.afterHangup(undefined, {}, 0),
      /unbound_recording/u,
    );
  });
}

test("B01 retains the pre-answer recorder boundary, not a mutable reference", async () => {
  const b = exampleBooking();
  await b.present();
  b.recording.proof.disclosure.captureStartedAt = "2026-12-25T23:59:36.000Z";
  b.confirm();
  await b.readback.booking(b.answer);
  assert.deepEqual(await b.readback.afterHangup(undefined, {}, 0), {
    status: "passed",
  });
});

async function pendingFinalization() {
  const b = exampleBooking();
  await b.present();
  b.confirm();
  await b.readback.booking(b.answer);
  return b;
}

function captureForBooking(trace) {
  const callId = "isolated-sip-call";
  trace.call = digestBytes(callId);
  const ends = [
    { type: "StasisEnd", asterisk_id: "switch", channel: { id: "channel" } },
    { type: "StasisEnd", asterisk_id: "switch", channel: { id: "other-leg" } },
    { type: "StasisEnd", asterisk_id: "unrelated", channel: { id: "channel" } },
  ];
  const packets = [0, 1].map((i) => ({
    direction: "caller",
    ssrc: 2,
    payloadType: 0,
    timestamp: 160 * i,
    sequenceNumber: i,
    atUs: 10 + i * 56_000,
    payload: Buffer.alloc(160),
  }));
  return { call: { callId, packets }, events: () => ends };
}

test("missing recording retains the last same-call facts, even when no receipt could be issued", async () => {
  const b = await pendingFinalization();
  const trace = {};
  const observation = captureForBooking(trace);
  b.journal.length = 0;
  b.settlement.report.order_bound = false;
  observation.events().push(observation.events()[0]);
  const result = await b.readback.afterHangup(undefined, trace, 0, observation);
  assert.deepEqual(result, {
    status: "blocked",
    reason: "missing_recording_proof",
  });
  assert.deepEqual(trace.pairedObservation, {
    caller: { pairs: 1, peakUs: 56000, gaps: 1, emptySlots: 1, longest: 1 },
    callee: null,
    sameCarrierEnds: 2,
    closureSeen: false,
    completed: true,
    orderBound: false,
    evidenceSeen: true,
  });
  assert.equal(trace.recordingRefSha256, undefined);
  assert.equal((await b.readback.dispatch(undefined, 0)).status, "blocked");
});

test("a reused channel id does not make an older hangup part of the new call", async () => {
  const b = await pendingFinalization();
  const trace = {};
  const observation = captureForBooking(trace);
  const events = observation.events();
  const end = events[0];
  events.push(
    { ...end, channel: { id: "channel", protocol_id: "foreign-sip-call" } },
    {
      ...end,
      channel: { id: "channel", creationtime: "2026-12-24T10:00:00.000Z" },
    },
    { ...end, timestamp: "2026-12-25T23:59:30.000Z" },
    {
      ...end,
      channel: {
        id: "channel",
        protocol_id: observation.call.callId,
        creationtime: "2026-12-25T23:59:30.001Z",
      },
    },
  );
  b.journal.length = 0;
  assert.equal(
    (await b.readback.afterHangup(undefined, trace, 0, observation)).status,
    "blocked",
  );
  assert.equal(trace.pairedObservation.sameCarrierEnds, 2);
  assert.doesNotMatch(
    JSON.stringify(trace.pairedObservation),
    /sip-call|channel|2026-/,
  );
});

for (const [field, status] of [
  ["recording", "failed"],
  ["dispatch", "dead_letter"],
]) {
  test(
    "the last timely " +
      field +
      " failure replaces a pending report without granting credit",
    async () => {
      const b = await pendingFinalization();
      const trace = {};
      let reads = 0;
      b.store.readSettlement = async () =>
        ++reads === 1
          ? {
              legId: "leg",
              evidenceRef: null,
              report: { recording: "pending", dispatch: "pending" },
            }
          : {
              ...b.settlement,
              report: { ...b.settlement.report, [field]: status },
            };
      await assert.rejects(
        b.readback.afterHangup(undefined, trace),
        /work_failed/,
      );
      assert.equal(trace.settlement[field], status);
      assert.equal(trace.recordingRefSha256, undefined);
      assert.equal(trace.pairedObservation, undefined);
    },
  );
}

test("a different SIP dialog and unavailable ARI log cannot change a blocked outcome", async () => {
  const b = await pendingFinalization();
  const trace = {};
  const observation = captureForBooking(trace);
  observation.call.callId = "other-call";
  observation.events = () => {
    throw Error("private details");
  };
  b.settlement.evidenceRef = null;
  b.settlement.report.order_bound = null;
  b.settlement.report.recording = "leased";
  assert.equal(
    (await b.readback.afterHangup(undefined, trace, 0, observation)).reason,
    "missing_recording_proof",
  );
  assert.deepEqual(trace.pairedObservation, {
    caller: null,
    callee: null,
    sameCarrierEnds: null,
    closureSeen: true,
    completed: false,
    orderBound: null,
    evidenceSeen: false,
  });
  assert.doesNotMatch(JSON.stringify(trace), /private details|other-call/);
});

test("timing diagnostics never suppress the original journal failure or add fields to a passing receipt", async () => {
  const b = await pendingFinalization();
  const trace = {};
  const observation = captureForBooking(trace);
  observation.events = () => {
    throw Error("timing unavailable");
  };
  b.settlement.legId = "unrelated";
  await assert.rejects(
    b.readback.afterHangup(undefined, trace, 0, observation),
    /unbound_carrier/,
  );
  b.settlement.legId = "leg";
  assert.equal(
    (await b.readback.afterHangup(undefined, trace, 0, observation)).status,
    "passed",
  );
  assert.equal(trace.pairedObservation, undefined);
});

for (const mode of ["late", "aborted"]) {
  test(
    mode + " settlement cannot leave booking or dispatch evidence",
    async (t) => {
      const b = await pendingFinalization();
      const stop = new AbortController();
      const trace = {};
      const observation = captureForBooking(trace);
      let now = 100;
      t.mock.method(performance, "now", () => now);
      const read = b.store.readSettlement;
      b.store.readSettlement = async () => {
        if (mode === "aborted") stop.abort();
        else now += 8001;
        return b.settlement;
      };
      const pending = b.readback.afterHangup(
        stop.signal,
        trace,
        undefined,
        observation,
      );
      if (mode === "aborted")
        await assert.rejects(pending, { name: "AbortError" });
      else {
        assert.equal((await pending).reason, "missing_recording_proof");
        assert.equal(trace.pairedObservation.closureSeen, null);
        assert.equal(trace.pairedObservation.evidenceSeen, null);
      }
      assert.equal(trace.recordingRefSha256, undefined);
      assert.equal(trace.settlement, undefined);
      assert.equal(trace.closure, undefined);
      b.store.readSettlement = read;
      assert.equal((await b.readback.dispatch(undefined, 0)).status, "blocked");
    },
  );
}

test("a late poll cannot backfill the last incomplete on-time observation", async (t) => {
  const b = await pendingFinalization();
  const trace = {};
  const observation = captureForBooking(trace);
  let now = 10,
    reads = 0;
  t.mock.method(performance, "now", () => now);
  b.store.readSettlement = async () => {
    if (++reads === 1)
      return {
        legId: "leg",
        evidenceRef: null,
        report: {
          recording: "pending",
          order_bound: null,
          dispatch: "pending",
        },
      };
    now += 8000;
    return b.settlement;
  };
  const booking = await b.readback.afterHangup(
    undefined,
    trace,
    undefined,
    observation,
  );
  assert.equal(booking.status, "blocked");
  assert.equal(reads, 2);
  assert.equal(trace.settlement.recording, "pending");
  assert.equal(trace.pairedObservation.closureSeen, true);
  assert.equal(trace.pairedObservation.completed, false);
  assert.equal(trace.pairedObservation.orderBound, null);
  assert.equal(trace.pairedObservation.evidenceSeen, false);
  assert.equal(trace.recordingRefSha256, undefined);
});

test("an offer returned after its deadline is not published", async (t) => {
  const b = await pendingFinalization();
  await b.readback.afterHangup(undefined, {}, 0);
  let now = 10;
  t.mock.method(performance, "now", () => now);
  const offered = b.store.offered;
  b.store.offered = async (...args) => {
    now += 38_001;
    return offered(...args);
  };
  const trace = {};
  assert.equal(
    (await b.readback.dispatch(undefined, undefined, trace)).status,
    "blocked",
  );
  assert.deepEqual(trace, {});
});

test("a refused call cannot pin the recording of a cancelled observation", async () => {
  const b = exampleBooking();
  await b.present();
  b.reject();
  await b.readback.booking(b.answer);
  b.settlement.report.order_bound = null;
  b.settlement.report.dispatch = null;
  const trace = {};
  const stop = new AbortController();
  const effects = b.store.effects;
  b.store.effects = async (...args) => {
    stop.abort();
    return effects(...args);
  };
  await assert.rejects(
    b.readback.verifyRefusalRecording(stop.signal, trace, 0),
    { name: "AbortError" },
  );
  assert.deepEqual(trace, {});
  b.store.effects = effects;
  b.settlement.evidenceRef = "actual-refusal";
  await b.readback.verifyRefusalRecording(undefined, trace, 0);
  assert.equal(trace.recordingRefSha256, digestBytes("actual-refusal"));
});

for (const [name, change] of [
  ["leased recording", (x) => (x.report.recording = "leased")],
  ["pending recording", (x) => (x.report.recording = "pending")],
  ["no order binding", (x) => (x.report.order_bound = null)],
  ["wrong order binding", (x) => (x.report.order_bound = false)],
  ["no evidence reference", (x) => delete x.evidenceRef],
  ["blank evidence reference", (x) => (x.evidenceRef = "  ")],
  ["recording error", (x) => (x.report.recording_error = "UPLOAD_FAILED")],
]) {
  test("recording finalization blocks a closed leg with " + name, async () => {
    const b = await pendingFinalization();
    change(b.settlement);
    const trace = {};
    assert.deepEqual(await b.readback.afterHangup(undefined, trace, 0), {
      status: "blocked",
      reason: "missing_recording_proof",
    });
    assert.ok(trace.closure);
    assert.equal(trace.recordingRefSha256, undefined);
  });
}

test("recording finalization waits for the same closed leg to bind its order", async () => {
  const b = await pendingFinalization();
  let reads = 0;
  b.store.readSettlement = async () =>
    ++reads === 1
      ? {
          legId: b.settlement.legId,
          evidenceRef: null,
          report: {
            session_open: true,
            recording: "leased",
            recording_error: null,
            dispatch: "pending",
            dispatch_error: "VOICE_DISPATCH_WAITING_FOR_RECORDING",
            order_bound: null,
          },
        }
      : b.settlement;
  const booking = {},
    dispatch = {};
  assert.deepEqual(await b.readback.afterHangup(undefined, booking, 2000), {
    status: "passed",
  });
  assert.equal(reads, 2);
  assert.equal(booking.recordingRefSha256, digestBytes("manifest"));
  assert.equal(booking.settlement.recording, "completed");
  assert.deepEqual(await b.readback.dispatch(undefined, 0, dispatch), {
    status: "passed",
  });
  assert.equal(dispatch.closure, booking.closure);
  assert.equal(dispatch.recordingRefSha256, booking.recordingRefSha256);
});
test("recording finalization rejects a different evidence reference on dispatch", async () => {
  const b = await pendingFinalization();
  assert.deepEqual(await b.readback.afterHangup(undefined, {}, 0), {
    status: "passed",
  });
  b.settlement.evidenceRef = "unrelated";
  await assert.rejects(b.readback.dispatch(undefined, 0), /lost_recording/u);
});
test("recording finalization does not outlive cancellation", async () => {
  const b = await pendingFinalization();
  const stop = new AbortController();
  b.store.readSettlement = async () => {
    stop.abort();
    return b.settlement;
  };
  await assert.rejects(b.readback.afterHangup(stop.signal, {}, 1000), {
    name: "AbortError",
  });
});

test("a late recording after step 2 timed out cannot promote step 3", async () => {
  const b = await pendingFinalization();
  b.settlement.report.recording = "leased";
  assert.equal(
    (await b.readback.afterHangup(undefined, {}, 0)).status,
    "blocked",
  );
  b.settlement.report.recording = "completed";
  b.store.offered = async () => assert.fail("missing step 2 recording receipt");
  assert.equal((await b.readback.dispatch(undefined, 0)).status, "blocked");
  b.slot.order_id = "unrelated";
  await assert.rejects(b.readback.dispatch(undefined, 0), /dispatch_mismatch/u);
});

test("step 3 requires the recording receipt already verified by step 2", async () => {
  const b = await pendingFinalization();
  assert.equal((await b.readback.dispatch(undefined, 0)).status, "blocked");
  const receipt = {};
  assert.equal(
    (await b.readback.afterHangup(undefined, receipt, 0)).status,
    "passed",
  );
  const result = {};
  assert.equal(
    (await b.readback.dispatch(undefined, 0, result)).status,
    "passed",
  );
  assert.equal(result.recordingRefSha256, receipt.recordingRefSha256);
});

test("the refused batch line still needs its own stable recording and zero dispatch", async () => {
  const b = exampleBooking();
  await b.present();
  b.reject();
  const read = (trace = {}) =>
    b.readback.verifyRefusalRecording(undefined, trace, 0);
  await assert.rejects(read(), /missing_refusal/);
  await b.readback.booking(b.answer);
  b.settlement.report.order_bound = null;
  b.settlement.report.dispatch = null;
  const trace = {};
  await read(trace);
  assert.equal(trace.recordingRefSha256, digestBytes("manifest"));
  assert.match(trace.closure, /^[a-f0-9]{64}$/u);
  b.settlement.report.dispatch = "pending";
  await assert.rejects(read(), /unexpected_booking/);
  b.settlement.report.dispatch = null;
  b.settlement.evidenceRef = "another";
  await assert.rejects(read(), /lost_recording/);
  b.settlement.evidenceRef = "manifest";
  b.counts.orders = 1;
  await assert.rejects(read(), /unexpected_booking/);
  b.counts.orders = 0;
  b.journal.length = 0;
  await assert.rejects(read(), /lost_recording/);
});

function triggerArchiveFixture() {
  const { store, journal, settlement } = exampleBooking();
  const trace = {};
  const stop = new AbortController();
  const { call, events } = captureForBooking({});
  const [first, last] = call.packets;
  last.atUs = first.atUs + 24243;
  call.packets.push(
    { ...first, direction: "callee" },
    { ...last, direction: "callee", atUs: first.atUs + 22756 },
  );
  call.byeUs = 48000;
  call.afterBye = 0;
  const input = {
    modules: store,
    run: {},
    trace,
    signal: stop.signal,
    recording: {
      leg: "leg",
      asteriskId: "switch",
      origin: Date.parse("2026-12-25T23:59:35.000Z"),
      through: 1500,
    },
    channel: "channel",
    callId: call.callId,
    capture: () => call,
    events: events(),
    session: "session",
    brandId: "brand",
    apiCallId: "call",
    async wait(read, code, limit) {
      assert.equal(limit, 8000);
      const result = await read();
      if (!result) throw Object.assign(new Error(code), { code });
      return result;
    },
  };
  return { input, call, trace, stop, journal, settlement };
}

for (const seen of [false, true]) {
  test(
    "trigger with BYE and zero empty slots still requires an archive (closure " +
      seen +
      ")",
    async () => {
      const { input, call, trace, journal, settlement } =
        triggerArchiveFixture();
      if (!seen) journal.length = 0;
      else {
        call.packets[1].atUs = 24103;
        call.packets[3].atUs = 24611;
      }
      settlement.report = { recording: "pending", order_bound: null };
      settlement.evidenceRef = null;
      await assert.rejects(waitForTriggerArchive(input), {
        code: "missing_trigger_archive",
      });
      const facts = trace.pairedObservation;
      assert.deepEqual(
        [facts.caller.emptySlots, facts.callee.emptySlots],
        [0, 0],
      );
      assert.deepEqual(
        [facts.caller.peakUs, facts.callee.peakUs],
        seen ? [24093, 24601] : [24243, 22756],
      );
      assert.deepEqual(
        [
          facts.sameCarrierEnds,
          facts.closureSeen,
          facts.completed,
          facts.orderBound,
          facts.evidenceSeen,
        ],
        [1, seen, false, null, false],
      );
      assert.equal(trace.recording, undefined);
    },
  );
}

test("trigger missing media, ambiguous journal or another session never invents an empty journal", async () => {
  for (const change of [
    (b) => b.journal.push(b.journal[0]),
    (b) => {
      b.journal[0].scope.callId = "elsewhere";
    },
    (b) => {
      b.input.modules.VoiceBookingRepository = class {
        async readRecordingContinuation() {
          throw Error("private");
        }
      };
    },
    (b) => {
      b.settlement.legId = "other";
    },
  ]) {
    const b = triggerArchiveFixture();
    b.settlement.report.recording = "pending";
    b.input.capture = () => {
      throw Error("private");
    };
    change(b);
    await assert.rejects(waitForTriggerArchive(b.input), {
      code: "missing_trigger_archive",
    });
    assert.equal(b.trace.pairedObservation.closureSeen, null);
    assert.equal(b.trace.pairedObservation.caller, null);
    assert.doesNotMatch(
      JSON.stringify(b.trace),
      /private|elsewhere|manifest|isolated-sip-call/u,
    );
  }
});

test("only a timely, uncancelled trigger read may reach archive validation", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const mode of ["early", "deadline", "aborted", "late journal"]) {
    const { input, stop, settlement, trace, journal } = triggerArchiveFixture();
    input.modules.readSettlement = async () => {
      if (mode === "deadline") now += 8000;
      if (mode === "aborted") stop.abort();
      if (mode === "late journal") settlement.report.recording = "pending";
      return settlement;
    };
    input.modules.VoiceBookingRepository = class {
      async readRecordingContinuation() {
        now += 8001;
        return journal;
      }
    };
    const result = waitForTriggerArchive(input);
    if (mode === "early") assert.equal(await result, settlement);
    else if (mode === "aborted")
      await assert.rejects(result, { name: "AbortError" });
    else {
      await assert.rejects(result, { code: "missing_trigger_archive" });
      assert.equal(trace.pairedObservation.closureSeen, null);
      assert.equal(trace.pairedObservation.completed, null);
    }
    if (mode === "early" || mode === "aborted")
      assert.equal(trace.pairedObservation, undefined);
    assert.equal(trace.recording, undefined);
  }
});

test("cleanup failure is visible and cannot replace the first trigger rejection", () => {
  const rejected = [{ status: "fulfilled" }, { status: "rejected" }];
  for (const reason of [
    "trigger_partial_callback_readback",
    "missing_trigger_archive",
  ]) {
    const trace = {};
    const first = Error(reason);
    assert.throws(
      () => {
        try {
          throw first;
        } finally {
          checkTriggerRelease(trace, rejected, first);
        }
      },
      (e) => e === first,
    );
    assert.deepEqual(trace, { released: false });
  }
  assert.throws(() => checkTriggerRelease({}, rejected), {
    code: "trigger_release",
  });
  const trace = {};
  checkTriggerRelease(trace, [{ status: "fulfilled" }]);
  assert.deepEqual(trace, { released: true });
});

test("a pending diagnostic cannot hold up settlement or publish after the trigger exits", async () => {
  for (const mode of ["completed", "aborted", "timed out"]) {
    const { input, trace, stop, settlement, journal } = triggerArchiveFixture();
    const probe = Promise.withResolvers();
    let attempts = 0,
      samples = 0;
    input.modules.VoiceBookingRepository = class {
      readRecordingContinuation() {
        samples++;
        return probe.promise;
      }
    };
    input.modules.readSettlement = async () => {
      if (++attempts === 2 && mode === "completed") return settlement;
      return {
        ...settlement,
        report: { recording: "pending" },
        evidenceRef: null,
      };
    };
    input.wait = async (read, code) => {
      assert.equal(await read(), false);
      if (mode === "aborted") stop.abort();
      const next = await read();
      if (next) return next;
      throw Object.assign(Error(code), { code });
    };
    const outcome = waitForTriggerArchive(input);
    outcome.catch(() => {});
    // Give the two immediate settlement calls the entire microtask turn.
    await new Promise((resolve) => setImmediate(resolve));
    const readsWhileBlocked = attempts;
    const before = structuredClone(trace);
    probe.resolve(journal);
    if (mode === "completed") assert.equal(await outcome, settlement);
    if (mode === "aborted")
      await assert.rejects(outcome, { name: "AbortError" });
    if (mode === "timed out") {
      await assert.rejects(outcome, { code: "missing_trigger_archive" });
      assert.equal(trace.pairedObservation.closureSeen, null);
    }
    assert.equal(samples, 1);
    assert.equal(readsWhileBlocked, 2);
    assert.deepEqual(trace, before);
  }
});

test("a slow journal sample stays single and cannot cross a mismatched leg", async (t) => {
  const { input, trace, journal, settlement } = triggerArchiveFixture();
  let now = 0,
    samples = 0,
    reads = 0;
  t.mock.method(performance, "now", () => now);
  const probe = Promise.withResolvers();
  input.modules.VoiceBookingRepository = class {
    readRecordingContinuation() {
      samples++;
      return probe.promise;
    }
  };
  input.modules.readSettlement = async () => ({
    ...settlement,
    legId: ++reads === 3 ? "other" : "leg",
    report: { recording: "pending" },
    evidenceRef: null,
  });
  input.wait = async (read, code) => {
    await read();
    now += 1050;
    await read();
    await read();
    await read();
    assert.equal(samples, 1);
    probe.resolve(journal);
    await new Promise((resolve) => setImmediate(resolve));
    throw Object.assign(Error(code), { code });
  };
  await assert.rejects(waitForTriggerArchive(input), {
    code: "missing_trigger_archive",
  });
  assert.equal(trace.pairedObservation.closureSeen, null);
  assert.equal(trace.pairedObservation.completed, false);
});
