import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeRtpPacket } from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import { ENTITY_ID } from "../asterisk/isolated/staging.mjs";
import { digestBytes } from "../evidence/format.mjs";
import {
  packetProfile,
  checkBridge,
  bookingReadback,
  carrierEnded,
} from "./drive-call.mjs";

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
    present: () => readback.beforeAnswer("channel", armed),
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
