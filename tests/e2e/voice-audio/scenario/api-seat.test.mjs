import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bridgeLegs,
  checkBindings,
  checkHeard,
  checkTerminal,
  rejectReceipt,
  stageSeat,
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
test("match one prepared and acknowledged bridge to the original carrier and the reserved operator", () => {
  assert.deepEqual(checkBindings(connected(), ids), {
    attempt: 1,
    ackVersion: 1,
    lease: 6,
    owner: "human",
  });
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
      () => checkBindings({ ...connected(), [key]: value }, ids),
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
        () => checkBindings(row, ids),
        new RegExp("api_seat_" + key, "u"),
      );
    }
  });
}
test("a replayed prepared bridge or a substituted relay cannot stand in for a live connection", () => {
  for (const field of ["relayChannelId", "bridgeId"]) {
    const row = connected();
    row.summary.pbxPreparedBridge.proof[field] = "another";
    assert.throws(() => checkBindings(row, ids), /api_seat_bridge/);
    const next = connected();
    next.summary.pbxBridge[field] = "another";
    assert.throws(() => checkBindings(next, ids), /api_seat_bridge/);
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
