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
    hangup: { voiceSessionId: "session", pbxCarrierLegId: "leg" },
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
  const store = {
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
        proposal: { proposalRef: "ref" },
      };
    },
    effects: async () => counts,
    readSettlement: async () => ({
      legId: "leg",
      report: {
        session_open: false,
        order_bound: true,
        dispatch: "completed",
        recording: "completed",
      },
    }),
    offered: async (run, fixture, row, presentation) => {
      assert.equal(presentation.playbackId, "play");
      assert.deepEqual(presentation.sourceUtteranceRefs, ["caller"]);
      return {
        order_sha256: digestBytes("order"),
        job_sha256: digestBytes("job"),
        confirmation_sha256: digestBytes("id"),
        task_sha256: digestBytes("task"),
        assignment_sha256: digestBytes("assignment"),
      };
    },
  };
  const pending = { receiptId: "receipt", dispatchWorkId: "work" };
  store.bindVoiceAudioReadback = () => ({
    createdBooking: async (input) => {
      assert.equal(input.expectOffer, false);
      assert.equal(input.confirmationId, slot.confirmation_id);
      assert.equal(input.orderId, "order");
      return pending;
    },
  });
  store.assertAwaitingFirstDispatch = (snapshot) =>
    assert.equal(snapshot, pending);
  const run = {
    database: {
      query: async (sql, args) => {
        assert.match(sql, /JOIN voice.work_item/u);
        assert.equal(args[1], "receipt");
        assert.equal(args[5], "work");
        return { rows: [{ status: "pending" }] };
      },
    },
  };
  const readback = bookingReadback(run, {}, store, tools);
  return {
    slot,
    answer,
    tools,
    counts,
    readback,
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
      });
    },
    reject: () => {
      append("respond_to_confirmation");
      answer.decision = "reject";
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
  assert.deepEqual(await b.readback.dispatch(), { status: "passed" });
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

test("a pending request is checked by command and work IDs and never counts as a driver offer", async () => {
  const b = exampleBooking();
  await b.present();
  b.confirm();
  b.slot.job_id = null;
  for (const key of ["jobs", "assignments", "tasks"]) b.counts[key] = 0;
  const expected = { status: "blocked", reason: "missing_recording_proof" };
  assert.deepEqual(await b.readback.booking(b.answer), expected);
  assert.deepEqual(await b.readback.dispatch(), expected);
  b.slot.order_id = "swapped";
  await assert.rejects(b.readback.dispatch(), /dispatch_mismatch/u);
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
