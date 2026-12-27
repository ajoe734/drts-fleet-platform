import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import {
  bridgeLegs,
  changedColumns,
  checkBindings,
  checkHeard,
  checkSignal,
  checkSignals,
  checkTerminal,
  describeCall,
  readAck,
  rejectReceipt,
  SIGNALS,
  stageSeat,
  startAckGate,
} from "../asterisk/isolated/api-seat.mjs";

const ids = {
  session: "session",
  call: "call",
  scope: "scope",
  carrier: "carrier",
  handoff: "handoff",
  operator: "operator",
  agent: "agent",
  bridge: "seat-bridge",
  relay: "seat-media",
  endpoint: "audio_agent_fixture",
  initialLease: 4,
};
function connected() {
  const common = {
    agentChannelId: ids.agent,
    carrierChannelId: ids.carrier,
    endpointName: ids.endpoint,
  };
  const pair = { ...common, bridgeId: ids.bridge, relayChannelId: ids.relay };
  const receipt = (proof) => ({
    bridgeAttempt: 1,
    agentId: ids.operator,
    leaseEpoch: 5,
    proof: { ...proof },
  });
  return {
    voice_session_id: ids.session,
    handoff_id: ids.handoff,
    call_id: ids.call,
    resource_scope_id: ids.scope,
    agent_id: ids.operator,
    provider_call_id: ids.carrier,
    lease_epoch: 6,
    rebound_lease_epoch: 5,
    queue_status: "connected",
    handoff_status: "connected",
    control_owner: "human",
    conversation_mode: "human",
    media_ack_at: new Date("2026-01-20T12:00:00Z"),
    media_ack_version: 1,
    bridge_attempts: 1,
    summary: {
      pbxDialPlan: receipt(common),
      pbxDialOrigin: receipt(common),
      pbxPreparedBridge: receipt(pair),
      pbxBridge: pair,
    },
  };
}
const token = (claims) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
/** The Worker's request and the API's reply for `connected()`, as on the wire. */
const acknowledged = () => ({
  session: ids.session,
  handoff: ids.handoff,
  capability: token({ voiceSessionId: ids.session, leaseEpoch: 6 }),
  body: { mediaAckVersion: 1 },
  status: 201,
  reply: {
    data: {
      session: {
        voice_session_id: ids.session,
        call_id: ids.call,
        provider_call_id: ids.carrier,
        control_owner: "human",
        conversation_mode: "human",
        lease_epoch: 6,
      },
      handoff: {
        handoff_id: ids.handoff,
        voice_session_id: ids.session,
        call_id: ids.call,
        resource_scope_id: ids.scope,
        assigned_agent_id: ids.operator,
        status: "connected",
        handoff_status: "connected",
        bridge_attempts: 1,
        rebound_lease_epoch: 5,
        media_ack_at: "2026-01-20T12:00:00.000Z",
        media_ack_version: 1,
        summary: {
          pbx_bridge: {
            carrier_channel_id: ids.carrier,
            agent_channel_id: ids.agent,
            endpoint_name: ids.endpoint,
            bridge_id: ids.bridge,
            relay_channel_id: ids.relay,
          },
        },
      },
    },
  },
});
const bound = { ...ids, ack: readAck(acknowledged()) };

test("match one prepared and acknowledged bridge to the original carrier and the reserved operator", () => {
  assert.deepEqual(checkBindings(connected(), bound), {
    attempt: 1,
    ackVersion: 1,
    lease: 6,
    owner: "human",
  });
});
test("the stored version must be the one that the Worker sent and the API confirmed", () => {
  // The database agrees with itself here, which used to be enough.
  const stored = { ...connected(), media_ack_version: 2 };
  assert.throws(() => checkBindings(stored, bound), /api_seat_ack_version/);

  const confirmed = acknowledged();
  confirmed.reply.data.handoff.media_ack_version = 2;
  const sent = acknowledged();
  sent.body.mediaAckVersion = 2;
  for (const row of [connected(), stored])
    for (const ack of [confirmed, sent].map(readAck))
      assert.throws(
        () => checkBindings(row, { ...ids, ack }),
        /api_seat_ack_version/,
      );
  const later = acknowledged();
  later.reply.data.handoff.media_ack_at = "2026-01-20T12:00:00.001Z";
  assert.throws(
    () => checkBindings(connected(), { ...ids, ack: readAck(later) }),
    /api_seat_ack_version/,
  );
});
test("a connected row without the API's own receipt proves nothing", () => {
  assert.throws(() => checkBindings(connected(), ids), /api_seat_ack_sent/);
  for (const change of [
    { status: undefined, reply: undefined },
    { status: 409 },
    { status: 500, reply: { error: { code: "INTERNAL_SERVER_ERROR" } } },
    { reply: {} },
    { reply: { data: { session: {} } } },
    { reply: { data: { handoff: {} } } },
  ]) {
    const ack = readAck({ ...acknowledged(), ...change });
    assert.throws(
      () => checkBindings(connected(), { ...ids, ack }),
      /api_seat_ack_receipt$/,
    );
  }
});
test("an ACK for another call, lease or bridge cannot confirm this one", () => {
  const refuse = (ack, why) =>
    assert.throws(
      () => checkBindings(connected(), { ...ids, ack: readAck(ack) }),
      why,
    );
  for (const change of [
    { session: "another" },
    { handoff: "another" },
    { capability: token({ voiceSessionId: "another", leaseEpoch: 6 }) },
    { capability: token({ voiceSessionId: ids.session, leaseEpoch: 5 }) },
    { body: { mediaAckVersion: 0 } },
    { body: { mediaAckVersion: "1" } },
    { body: {} },
  ])
    refuse({ ...acknowledged(), ...change }, /api_seat_ack_sent$/);
  const { session, handoff } = acknowledged().reply.data;
  const timed = ["media_ack_at", "media_ack_version", "summary"];
  for (const [part, keys] of [
    ["session", Object.keys(session)],
    ["handoff", Object.keys(handoff).filter((key) => !timed.includes(key))],
  ])
    for (const key of keys) {
      const ack = acknowledged();
      ack.reply.data[part][key] = "another";
      refuse(ack, /api_seat_ack_receipt_binding$/);
    }
  for (const key of Object.keys(handoff.summary.pbx_bridge)) {
    const ack = acknowledged();
    ack.reply.data.handoff.summary.pbx_bridge[key] = "another";
    refuse(ack, /api_seat_ack_receipt_bridge$/);
  }
});

const answers = (names) =>
  names.map((name) => ({
    name,
    http: SIGNALS[name].http,
    code: SIGNALS[name].code,
    changes: [],
  }));
const EVERY = Object.keys(SIGNALS);
const FIRST_CALL = EVERY.filter((name) => !/^(other|seatLeft)/u.test(name));

test("each wrong ACK needs the API's own refusal and two untouched calls", () => {
  for (const signal of answers(EVERY)) {
    const { name } = signal;
    assert.doesNotThrow(() => checkSignal(signal), name);
    const answer = new RegExp(`api_seat_${name}_answer$`, "u");
    const state = new RegExp(`api_seat_${name}_changed_state$`, "u");
    // Taken instead of refused, refused for another reason, or no answer at all.
    for (const change of [
      { http: name === "repeated" ? 409 : 201 },
      { http: 401, code: "VOICE_INVALID_PROOF" },
      { http: 500, code: "INTERNAL_SERVER_ERROR" },
      { code: "VOICE_HANDOFF_NOT_FOUND" },
      { http: undefined, code: undefined },
    ])
      assert.throws(() => checkSignal({ ...signal, ...change }), answer);
    for (const column of [
      "thisCall.session.control_owner",
      "thisCall.session.lease_epoch",
      "thisCall.handoff.bridge_attempts",
      "thisCall.handoff.media_ack_version",
      "thisCall.handoff.summary",
      "thisCall.legs",
      "otherCall.handoff.media_ack_at",
      "otherCall.session.session_version",
      "pbx.bridges",
    ])
      assert.throws(() => checkSignal({ ...signal, changes: [column] }), state);
    assert.throws(() => checkSignal({ ...signal, changes: undefined }), state);
  }
  // Only a repeated ACK may date itself anew, and only in its own call.
  const dated = ["thisCall.handoff.media_ack_at"];
  for (const signal of answers(EVERY)) {
    const check = () => checkSignal({ ...signal, changes: dated });
    if (signal.name === "repeated") assert.doesNotThrow(check);
    else assert.throws(check, /changed_state$/);
  }
  assert.throws(
    () => checkSignal({ ...answers(["queued"])[0], name: "readback" }),
    /api_seat_signal_name/,
  );
});
test("a run is rejected when any wrong ACK was never put to the API", () => {
  assert.doesNotThrow(() => checkSignals("seat-first", answers(EVERY), true));
  assert.doesNotThrow(() =>
    checkSignals("caller-first", answers(FIRST_CALL), false),
  );
  for (const [mode, names, after] of [
    ["seat-first", EVERY, true],
    ["caller-first", FIRST_CALL, false],
  ])
    for (const missing of names)
      assert.throws(
        () =>
          checkSignals(
            mode,
            answers(names.filter((name) => name !== missing)),
            after,
          ),
        /api_seat_signals$/,
        missing,
      );
  // Refusals from the first call alone do not separate two calls.
  assert.throws(
    () => checkSignals("caller-first", answers(FIRST_CALL), true),
    /api_seat_signals$/,
  );
  for (const none of [undefined, []])
    assert.throws(
      () => checkSignals("caller-first", none, false),
      /api_seat_signals$/,
    );
  const taken = answers(EVERY);
  taken.find(({ name }) => name === "otherHandoff").http = 201;
  assert.throws(
    () => checkSignals("seat-first", taken, true),
    /api_seat_otherHandoff_answer$/,
  );
});
test("a changed, added or removed column is named with its call and table", () => {
  const state = () => ({
    thisCall: {
      session: { lease_epoch: 2, updated_at: "a" },
      handoff: { summary: { pbxBridge: { bridgeId: "b" } } },
      legs: [{ leg_id: "l", ended_at: null }],
      events: 3,
    },
    otherCall: { session: { lease_epoch: 2 }, handoff: {}, legs: null },
    pbx: { bridges: [{ id: "b", channels: ["c"] }], channels: [] },
  });
  assert.deepEqual(changedColumns(state(), state()), []);
  const after = state();
  after.thisCall.session.updated_at = "b";
  after.thisCall.handoff.summary.pbxBridge.bridgeId = "c";
  after.thisCall.legs[0].ended_at = "now";
  after.thisCall.events = 4;
  after.otherCall.session.lease_epoch = 3;
  after.otherCall.handoff.media_ack_at = "now";
  after.pbx.bridges[0].channels.push("d");
  const changes = [
    "otherCall.handoff.media_ack_at",
    "otherCall.session.lease_epoch",
    "pbx.bridges",
    "thisCall.events",
    "thisCall.handoff.summary",
    "thisCall.legs",
    "thisCall.session.updated_at",
  ];
  assert.deepEqual(changedColumns(state(), after), changes);
  assert.deepEqual(changedColumns(after, state()), changes);
  const alone = state();
  delete alone.otherCall;
  assert.deepEqual(changedColumns(alone, state()).slice(0, 2), [
    "otherCall.legs",
    "otherCall.session.lease_epoch",
  ]);
});
test("kept evidence names operators, channels and bridges only as hashes", () => {
  const kept = describeCall(
    {
      session: {
        control_owner: "human",
        provider_call_id: "carrier-raw",
        lease_epoch: 2,
      },
      handoff: {
        agent_id: "operator-raw",
        media_ack_version: 1,
        summary: {
          pbxBridge: { agentChannelId: "seat-raw", bridgeId: "bridge-raw" },
        },
      },
      legs: [
        { provider_leg_id: "leg-raw", ended_at: null },
        { provider_leg_id: "leg-raw-2", ended_at: "now" },
      ],
      events: 5,
    },
    (domain, id) => `${domain}#${id.length}`,
  );
  assert.doesNotMatch(JSON.stringify(kept), /raw/);
  assert.equal(kept.carrier, "channel#11");
  assert.equal(kept.seatLeg, "channel#8");
  assert.deepEqual([kept.legs, kept.openLegs, kept.events], [2, 1, 5]);
  assert.equal(kept.lease, 2);
});

/** The gate in front of a small API that notes what reaches it. */
async function gated(t, answer = () => ({ status: 201, body: { data: {} } })) {
  const reached = [];
  const api = createServer(async (request, response) => {
    const body = Buffer.concat(await request.toArray()).toString();
    reached.push({ url: request.url, headers: request.headers, body });
    const { status, body: reply } = answer(request.url);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(reply));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const gate = await startAckGate({ port: 0, target: api.address().port });
  t.after(async () => {
    await gate.close();
    api.close();
    api.closeAllConnections();
  });
  const post = (path, { headers, body = {}, signal } = {}) =>
    fetch(`http://127.0.0.1:${gate.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal,
    });
  return { gate, post, reached };
}
const ACK_PATH =
  "/api/callcenter/voice/sessions/session/handoffs/handoff/pbx-media-ack";
const fromWorker = {
  headers: {
    authorization: "Bearer workload",
    "x-drts-voice-capability": `Bearer ${acknowledged().capability}`,
  },
  body: { mediaAckVersion: 1 },
};
const turn = () => new Promise((resolve) => setTimeout(resolve, 50));

test("the Worker's ACK waits at the gate while its other requests pass", async (t) => {
  const { gate, post, reached } = await gated(t, (url) => ({
    status: url === ACK_PATH ? 201 : 404,
    body: url === ACK_PATH ? acknowledged().reply : { error: { code: "NONE" } },
  }));
  const pending = post(ACK_PATH, fromWorker);
  const other = await post("/api/other?a=1", { body: { kept: true } });
  assert.equal(other.status, 404);
  assert.deepEqual(await other.json(), { error: { code: "NONE" } });
  await turn();
  assert.deepEqual(
    reached.map(({ url }) => url),
    ["/api/other?a=1"],
  );
  assert.equal(reached[0].body, '{"kept":true}');
  assert.equal(gate.acks.length, 1);
  assert.equal(gate.acks[0].status, undefined);

  gate.release();
  const reply = await pending;
  assert.equal(reply.status, 201);
  assert.deepEqual(await reply.json(), acknowledged().reply);
  assert.equal(reached[1].url, ACK_PATH);
  assert.equal(reached[1].body, '{"mediaAckVersion":1}');
  assert.equal(reached[1].headers.authorization, "Bearer workload");
  assert.deepEqual(gate.acks, [acknowledged()]);
  assert.doesNotThrow(() =>
    checkBindings(connected(), { ...ids, ack: readAck(gate.acks[0]) }),
  );
});
test("an ACK that the Worker gave up on never reaches the API", async (t) => {
  const { gate, post, reached } = await gated(t);
  const abort = new AbortController();
  const pending = post(ACK_PATH, { ...fromWorker, signal: abort.signal });
  while (!gate.acks.length) await turn();
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await turn();
  gate.release();
  await turn();
  assert.deepEqual(reached, []);
  assert.equal(gate.acks[0].status, undefined);
});
test("the gate keeps a capability by its session and lease, and only one that may acknowledge", async (t) => {
  const issue = (claims) => ({
    status: 201,
    body: { data: { token: token(claims) } },
  });
  const claims = { voiceSessionId: "session", leaseEpoch: 4 };
  const replies = [
    issue({ ...claims, scopes: ["quote"] }),
    { status: 403, body: { error: { code: "VOICE_INVALID_ACTOR" } } },
    issue({ ...claims, scopes: ["session_execute"] }),
  ];
  const { gate, post } = await gated(t, () => replies.shift());
  const ask = () =>
    post("/api/callcenter/voice/capabilities", {
      headers: { authorization: "Bearer workload" },
    });
  for (const status of [201, 403]) {
    assert.equal((await ask()).status, status);
    assert.equal(gate.capability("session", 4), undefined);
    assert.equal(gate.workload(), undefined);
  }
  await ask();
  assert.equal(
    gate.capability("session", 4),
    token({ ...claims, scopes: ["session_execute"] }),
  );
  assert.equal(gate.workload(), "Bearer workload");
  assert.equal(gate.capability("session", 5), undefined);
  assert.equal(gate.capability("another", 4), undefined);
});
for (const [key, value] of Object.entries({
  voice_session_id: "another",
  handoff_id: "another",
  call_id: "another",
  resource_scope_id: "another",
  agent_id: "another",
  provider_call_id: "another",
  lease_epoch: 4,
  rebound_lease_epoch: 6,
  queue_status: "queued",
  handoff_status: "ringing",
  control_owner: "coordinator",
  conversation_mode: "connecting",
  media_ack_at: null,
  media_ack_version: 0,
  bridge_attempts: 2,
})) {
  test(`an unrelated or incomplete ${key} cannot prove takeover`, () => {
    assert.throws(
      () => checkBindings({ ...connected(), [key]: value }, bound),
      /api_seat_(identity|ack)/,
    );
  });
}
for (const key of ["pbxDialPlan", "pbxDialOrigin", "pbxPreparedBridge"]) {
  test(`${key} must refer to the same reserved attempt, lease, operator and legs`, () => {
    for (const field of [
      "bridgeAttempt",
      "agentId",
      "leaseEpoch",
      "carrierChannelId",
      "agentChannelId",
      "endpointName",
    ]) {
      const row = connected();
      const part = row.summary[key];
      (field in part ? part : part.proof)[field] = "another";
      assert.throws(
        () => checkBindings(row, bound),
        new RegExp("api_seat_" + key, "u"),
      );
    }
  });
}
test("a replayed prepared bridge or a substituted relay cannot stand in for a live connection", () => {
  for (const field of ["relayChannelId", "bridgeId"]) {
    const row = connected();
    row.summary.pbxPreparedBridge.proof[field] = "another";
    assert.throws(() => checkBindings(row, bound), /api_seat_bridge/);
    const next = connected();
    next.summary.pbxBridge[field] = "another";
    assert.throws(() => checkBindings(next, bound), /api_seat_bridge/);
  }
});
test("independent ARI inventory and channel events bind each media channel once", () => {
  const bridges = [
    {
      id: "caller-bridge",
      bridge_type: "mixing",
      channels: [ids.carrier, "media"],
    },
    { id: ids.bridge, bridge_type: "mixing", channels: [ids.agent, ids.relay] },
  ];
  const events = bridges.flatMap((bridge) => [
    {
      type: "StasisStart",
      channel: { name: "WebSocket/local", id: bridge.channels[1] },
    },
    ...bridge.channels.map((id) => ({
      type: "ChannelEnteredBridge",
      channel: { id },
      bridge: { id: bridge.id },
    })),
  ]);
  const read = (current, seen = events) =>
    bridgeLegs(current, seen, ids.carrier, ids.agent);
  assert.deepEqual(read(bridges), {
    bridge: ids.bridge,
    relay: ids.relay,
    callerBridge: "caller-bridge",
    media: "media",
  });
  assert.throws(() => read(bridges.slice(0, 1)), /bridge_count/);
  assert.throws(() => read(bridges, events.slice(1)), /relay/);
  assert.throws(() => read(bridges, events.slice(0, -1)), /membership_event/);
  const stale = structuredClone(bridges);
  stale[1].channels.push("other");
  assert.throws(() => read(stale), /membership/);
  const extra = { ...bridges[1], id: "leftover" };
  assert.throws(() => read([...bridges, extra]), /bridge_count/);
});
test("no configuration can be added outside the dedicated fixture endpoint namespace", () => {
  for (const endpoint of [
    "trunk",
    "audio_agent_x\n[nested]",
    "audio_agent_@other",
    "audio_agent_",
  ]) {
    assert.throws(() => stageSeat("", endpoint), /api_seat_endpoint/);
  }
});
test("reject either missing direction, reflected audio, a silent return and malformed metrics", () => {
  const clear = {
    fromCaller: 1500,
    fromSeat: 1500,
    seatEcho: 0,
    callerEcho: 0,
  };
  assert.doesNotThrow(() => checkHeard(clear));
  for (const changed of [
    { fromCaller: 0 },
    { fromSeat: 0 },
    { fromCaller: 0, fromSeat: 0 },
    { fromCaller: 999 },
    { fromSeat: 999 },
    { callerEcho: 100 },
    { seatEcho: 100 },
    { fromCaller: NaN },
    { fromSeat: undefined },
  ]) {
    assert.throws(
      () => checkHeard({ ...clear, ...changed }),
      /api_seat_(measurement|two_way_audio)/,
    );
  }
});
test("a stale-receipt check cannot claim credit for a database outage or a successful read", async () => {
  const request = {};
  const throws = (message) => ({
    handoff: async () => {
      throw new Error(message);
    },
  });
  assert.equal(await rejectReceipt(throws("stale"), request, "stale"), true);
  await assert.rejects(
    rejectReceipt(throws("database"), request, "stale"),
    /database/,
  );
  await assert.rejects(
    rejectReceipt({ handoff: async () => ({}) }, request, "stale"),
    /unbound_receipt/,
  );
});
test("both hangup orders require a single ended carrier and call event, a closed dialog and ended media", () => {
  for (const [mode, control] of [
    ["caller-first", "human"],
    ["seat-first", "coordinator"],
  ]) {
    const row = {
      control,
      inbound: 1,
      ended: 1,
      endEvents: 1,
      dialog: "closed",
      media: "ended",
      status: "abandoned",
      queue: "caller_dropped",
    };
    assert.doesNotThrow(() => checkTerminal(row, mode));
    for (const changed of [
      { inbound: 2 },
      { ended: 0 },
      { endEvents: 2 },
      { dialog: "active" },
      { media: "active" },
      { control: "ai" },
      { status: "active" },
      { queue: "connected" },
    ]) {
      assert.throws(
        () => checkTerminal({ ...row, ...changed }, mode),
        /api_seat_(carrier_end|terminal)/,
      );
    }
  }
});
