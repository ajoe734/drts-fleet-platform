// Development VM only. No live human transfer or carrier credit.
import { once } from "node:events";
import { appendFileSync, readFileSync } from "node:fs";
import { Agent, createServer, request as httpRequest } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { startSeat } from "../../scenario/api-seat.mjs";
import {
  readRecording,
  toneMs,
  CALLER_STAYS_MS,
  SEAT_TONE,
} from "../../scenario/seat-audio.mjs";
import { digestBytes } from "../../evidence/format.mjs";

export const seatCases = ["caller-first", "seat-first"];
const need = (condition, why) => {
  if (!condition) throw new Error("api_seat_" + why);
};
export function stageSeat(stage, endpoint) {
  need(/^audio_agent_[a-z0-9_]{1,64}$/u.test(endpoint), "endpoint");
  appendFileSync(
    stage + "/etc/pjsip.conf",
    `
[${endpoint}]
type=aor
contact=sip:seat@127.0.0.1:15071

[${endpoint}]
type=endpoint
transport=spike-transport
context=sip-ua-spike
aors=${endpoint}
disallow=all
allow=ulaw
direct_media=no
media_encryption=no
media_address=127.0.0.1
bind_rtp_to_media_address=yes
`,
  );
}

const MEDIA_ACK =
  /^\/api\/callcenter\/voice\/sessions\/([^/]+)\/handoffs\/([^/]+)\/pbx-media-ack$/u;
const CAPABILITIES = "/api/callcenter/voice/capabilities";
const claimsOf = (capability) =>
  JSON.parse(
    Buffer.from(capability.split(".")[1] ?? "", "base64url").toString(),
  );

/**
 * Stands between the Worker and the API and forwards every request and reply
 * unchanged. The Worker's media ACK waits here until `release()`: that is the one
 * state in which the API takes it, so a wrong signal sent meanwhile is refused for
 * what it says and not for its timing. Credentials stay in memory.
 */
export async function startAckGate({ port, target }) {
  const acks = [];
  const capabilities = new Map();
  const agent = new Agent({ keepAlive: false });
  const { promise: released, resolve: release } = Promise.withResolvers();
  let workload;
  const read = async (stream) => Buffer.concat(await stream.toArray());

  async function forward(request, response) {
    const body = await read(request);
    const route = MEDIA_ACK.exec(request.url);
    const ack = route && {
      session: decodeURIComponent(route[1]),
      handoff: decodeURIComponent(route[2]),
      capability: request.headers["x-drts-voice-capability"]?.slice(7),
      body: JSON.parse(body),
    };
    if (ack) {
      acks.push(ack);
      await released;
      if (response.destroyed) return; // The Worker gave up. So does its request.
    }
    const upstream = httpRequest({
      host: "127.0.0.1",
      port: target,
      method: request.method,
      path: request.url,
      headers: request.headers,
      agent,
    });
    upstream.on("error", () => {});
    response.on("close", () => upstream.destroy());
    upstream.end(body);
    const [reply] = await once(upstream, "response");
    const answer = await read(reply);
    if (request.url === CAPABILITIES && reply.statusCode < 300) {
      const { token } = JSON.parse(answer).data;
      const { voiceSessionId, leaseEpoch, scopes } = claimsOf(token);
      if (scopes.includes("session_execute")) {
        workload = request.headers.authorization;
        capabilities.set(`${voiceSessionId} ${leaseEpoch}`, token);
      }
    }
    if (ack)
      Object.assign(ack, {
        status: reply.statusCode,
        reply: JSON.parse(answer),
      });
    response.writeHead(reply.statusCode, reply.headers).end(answer);
  }

  const server = createServer((request, response) => {
    forward(request, response).catch(() => response.destroy());
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    /** Each media ACK of the Worker, with the API's reply once there is one. */
    acks,
    release,
    workload: () => workload,
    /** The capability that the API gave the Worker for this session and lease. */
    capability: (session, lease) => capabilities.get(`${session} ${lease}`),
    async close() {
      release();
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      agent.destroy();
      await closed;
    },
  };
}

/** What the Worker sent and what the API answered, before any look at the database. */
export function readAck({ session, handoff, capability, body, status, reply }) {
  const claims = claimsOf(capability);
  return {
    session,
    handoff,
    capabilitySession: claims.voiceSessionId,
    capabilityLease: claims.leaseEpoch,
    version: body.mediaAckVersion,
    status,
    receipt: reply?.data,
  };
}

const NOT_OWNER = "VOICE_SESSION_NOT_OWNER";
const refused = { http: 409, code: NOT_OWNER, changes: [] };
/**
 * Every ACK that the probe itself sends to the formal route, and what must come of
 * it. `changes` names the only columns that may differ afterwards, in either call.
 */
export const SIGNALS = Object.freeze({
  // Waiting and ringing are not connected, whoever says so.
  queued: refused,
  ringing: refused,
  // The Worker's ACK is held back, so the API would take that one now.
  staleWaiting: refused, // The lease under which the AI still had the call.
  staleTakeover: refused, // The lease between the takeover and its completion.
  otherHandoff: refused, // This call's lease, the other call's handoff.
  otherSession: refused, // The other call's lease, this call's handoff.
  otherCapability: { ...refused, http: 403 }, // This call's route, the other's lease.
  // The same request again. The API takes it and dates the ACK anew. It must not
  // take the caller over a second time.
  repeated: {
    http: 201,
    code: null,
    changes: [
      "thisCall.handoff.media_ack_at",
      "thisCall.handoff.updated_at",
      "thisCall.session.session_version",
      "thisCall.session.updated_at",
    ],
  },
  // The accepted request once more, when what it confirmed is over.
  seatLeft: refused,
  callEnded: refused,
});
const OTHER_CALL = ["otherHandoff", "otherSession", "otherCapability"];

export function checkSignal({ name, http, code, changes }) {
  const expected = SIGNALS[name];
  need(expected, "signal_name");
  need(http === expected.http && code === expected.code, `${name}_answer`);
  need(
    Array.isArray(changes) &&
      changes.every((column) => expected.changes.includes(column)),
    `${name}_changed_state`,
  );
}

/** A seat call without each of these answers from the API proves no isolation. */
export function checkSignals(mode, signals, afterOtherCall) {
  need(Array.isArray(signals), "signals");
  signals.forEach(checkSignal);
  const expected = Object.keys(SIGNALS).filter(
    (name) =>
      (name !== "seatLeft" || mode === "seat-first") &&
      (afterOtherCall || !OTHER_CALL.includes(name)),
  );
  need(
    isDeepStrictEqual(
      signals.map(({ name }) => name),
      expected,
    ),
    "signals",
  );
}

/** Names every column that differs, as `call.table.column`. */
export function changedColumns(before, after) {
  const paths = (value) =>
    Object.entries(value).flatMap(([call, tables]) =>
      Object.entries(tables ?? {}).flatMap(([table, row]) =>
        row && typeof row === "object" && !Array.isArray(row)
          ? Object.entries(row).map(([key, cell]) => [
              `${call}.${table}.${key}`,
              cell,
            ])
          : [[`${call}.${table}`, row]],
      ),
    );
  const [old, now] = [before, after].map((state) => new Map(paths(state)));
  return [...new Set([...old.keys(), ...now.keys()])]
    .filter((path) => !isDeepStrictEqual(old.get(path), now.get(path)))
    .sort();
}

/** The PBX uses two mixing bridges. The Worker relays PCM between their WebSocket legs. */
export function bridgeLegs(bridges, events, carrier, agent) {
  need(Array.isArray(bridges) && bridges.length === 2, "bridge_count");
  const members = (id) => {
    const found = bridges.filter(
      (row) => row.bridge_type === "mixing" && row.channels?.includes(id),
    );
    need(
      found.length === 1 && found[0].channels.length === 2 && found[0].id,
      "membership",
    );
    const other = found[0].channels.find((channel) => channel !== id);
    const stasis = events.filter(
      (e) => e.type === "StasisStart" && e.channel?.id === other,
    );
    need(
      stasis.length === 1 && stasis[0].channel.name?.startsWith("WebSocket/"),
      "relay",
    );
    for (const channel of [id, other])
      need(
        events.some(
          (e) =>
            e.type === "ChannelEnteredBridge" &&
            e.channel?.id === channel &&
            e.bridge?.id === found[0].id,
        ),
        "membership_event",
      );
    return { id: found[0].id, other };
  };
  const caller = members(carrier),
    seat = members(agent);
  need(
    caller.id !== seat.id &&
      new Set([carrier, agent, caller.other, seat.other]).size === 4,
    "mixed_legs",
  );
  return {
    bridge: seat.id,
    relay: seat.other,
    callerBridge: caller.id,
    media: caller.other,
  };
}

/** Compares the database with the Worker's own ACK, the API's reply and the PBX. */
export function checkBindings(item, bindings) {
  const {
    session,
    carrier,
    handoff,
    scope,
    operator,
    endpoint,
    call,
    agent,
    bridge,
    relay,
    initialLease,
    ack,
  } = bindings;
  need(
    [session, carrier, handoff, call, scope, operator, endpoint].every(
      (id) => typeof id === "string" && id.trim().length > 0,
    ) &&
      Number.isSafeInteger(initialLease) &&
      initialLease >= 0,
    "inputs",
  );
  need(
    item.voice_session_id === session &&
      item.handoff_id === handoff &&
      item.resource_scope_id === scope &&
      item.call_id === call &&
      item.agent_id === operator &&
      item.provider_call_id === carrier &&
      item.lease_epoch > initialLease,
    "identity",
  );
  need(
    item.queue_status === "connected" &&
      item.handoff_status === "connected" &&
      item.rebound_lease_epoch === item.lease_epoch - 1 &&
      item.rebound_lease_epoch > initialLease &&
      item.control_owner === "human" &&
      item.conversation_mode === "human" &&
      Number.isSafeInteger(item.lease_epoch) &&
      item.media_ack_at instanceof Date &&
      Number.isFinite(item.media_ack_at.valueOf()) &&
      Number.isSafeInteger(item.media_ack_version) &&
      item.media_ack_version > 0 &&
      item.bridge_attempts === 1,
    "ack",
  );
  need(
    [carrier, agent, bridge, relay].every(
      (id) => typeof id === "string" && id.length > 0,
    ) && new Set([carrier, agent, bridge, relay]).size === 4,
    "leg_ids",
  );
  const same = (p) =>
    p?.carrierChannelId === carrier &&
    p.agentChannelId === agent &&
    p.endpointName === endpoint;
  for (const key of ["pbxDialPlan", "pbxDialOrigin", "pbxPreparedBridge"]) {
    const link = item.summary?.[key];
    need(
      link?.bridgeAttempt === item.bridge_attempts &&
        link.agentId === operator &&
        link.leaseEpoch === item.rebound_lease_epoch &&
        same(link.proof),
      key,
    );
  }
  need(
    same(item.summary?.pbxBridge) &&
      item.summary.pbxBridge.bridgeId === bridge &&
      item.summary.pbxPreparedBridge.proof.bridgeId === bridge &&
      item.summary.pbxBridge.relayChannelId === relay &&
      item.summary.pbxPreparedBridge.proof.relayChannelId === relay,
    "bridge",
  );
  need(
    ack?.session === session &&
      ack.handoff === handoff &&
      ack.capabilitySession === session &&
      ack.capabilityLease === item.lease_epoch &&
      Number.isSafeInteger(ack.version) &&
      ack.version > 0,
    "ack_sent",
  );
  const taken = ack.receipt?.handoff;
  const owned = ack.receipt?.session;
  need(ack.status === 201 && taken && owned, "ack_receipt");
  need(
    taken.media_ack_version === ack.version &&
      item.media_ack_version === ack.version &&
      Date.parse(taken.media_ack_at) === item.media_ack_at.valueOf(),
    "ack_version",
  );
  need(
    taken.handoff_id === handoff &&
      taken.voice_session_id === session &&
      taken.call_id === call &&
      taken.resource_scope_id === scope &&
      taken.assigned_agent_id === operator &&
      taken.status === "connected" &&
      taken.handoff_status === "connected" &&
      taken.bridge_attempts === item.bridge_attempts &&
      taken.rebound_lease_epoch === item.rebound_lease_epoch &&
      owned.voice_session_id === session &&
      owned.call_id === call &&
      owned.provider_call_id === carrier &&
      owned.control_owner === "human" &&
      owned.conversation_mode === "human" &&
      owned.lease_epoch === item.lease_epoch,
    "ack_receipt_binding",
  );
  const linked = taken.summary?.pbx_bridge;
  need(
    linked?.carrier_channel_id === carrier &&
      linked.agent_channel_id === agent &&
      linked.endpoint_name === endpoint &&
      linked.bridge_id === bridge &&
      linked.relay_channel_id === relay,
    "ack_receipt_bridge",
  );
  return {
    attempt: item.bridge_attempts,
    ackVersion: item.media_ack_version,
    lease: item.lease_epoch,
    owner: item.control_owner,
  };
}

export function checkHeard({ fromCaller, fromSeat, seatEcho, callerEcho }) {
  need(
    [fromCaller, fromSeat, seatEcho, callerEcho].every(
      (ms) => Number.isSafeInteger(ms) && ms >= 0,
    ),
    "measurement",
  );
  need(
    fromCaller >= 1000 &&
      fromSeat >= 1000 &&
      seatEcho < 100 &&
      callerEcho < 100,
    "two_way_audio",
  );
}

async function current(db, session) {
  const { rows } = await db.query(
    `SELECT s.provider_call_id,s.control_owner,s.conversation_mode,s.lease_epoch,
 h.voice_session_id,h.handoff_id,h.call_id,h.agent_id,h.resource_scope_id,h.summary,h.bridge_attempts,
 h.queue_status,h.handoff_status,h.rebound_lease_epoch,h.media_ack_at,h.media_ack_version
 FROM voice.session s JOIN voice.handoff h ON s.voice_session_id=h.voice_session_id AND s.call_id=h.call_id
 WHERE h.voice_session_id=$1`,
    [session],
  );
  need(rows.length === 1, "session_count");
  return rows[0];
}

/** Every column of one call, so that no write to it can go unnoticed. */
async function callState(db, session) {
  const { rows } = await db.query(
    `SELECT to_jsonb(s) AS session, to_jsonb(h) AS handoff,
      (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.leg_id) FROM voice.call_leg l WHERE l.voice_session_id=s.voice_session_id) AS legs,
      (SELECT count(*)::int FROM voice.session_event e WHERE e.voice_session_id=s.voice_session_id) AS events
     FROM voice.session s JOIN voice.handoff h USING (voice_session_id) WHERE s.voice_session_id=$1`,
    [session],
  );
  need(rows.length === 1, "session_count");
  return rows[0];
}

/** What of a call's state may be kept as evidence. Identifiers only as hashes. */
export function describeCall({ session, handoff, legs, events }, hashId) {
  const hashed = (domain, id) => (id ? hashId(domain, id) : null);
  const bridge = handoff.summary?.pbxBridge;
  return {
    owner: session.control_owner,
    dialog: session.dialog_state,
    media: session.media_state,
    mode: session.conversation_mode,
    lease: session.lease_epoch,
    sessionVersion: session.session_version,
    state: handoff.state,
    queue: handoff.queue_status,
    handoff: handoff.handoff_status,
    attempt: handoff.bridge_attempts,
    reboundLease: handoff.rebound_lease_epoch,
    ackVersion: handoff.media_ack_version,
    ackAt: handoff.media_ack_at,
    operator: hashed("operator", handoff.agent_id),
    carrier: hashed("channel", session.provider_call_id),
    seatLeg: hashed("channel", bridge?.agentChannelId),
    bridge: hashed("bridge", bridge?.bridgeId),
    legs: legs?.length ?? 0,
    openLegs: legs?.filter((leg) => !leg.ended_at).length ?? 0,
    events,
  };
}

/** A readback must fail for the expected reason. Rejecting a DB error proves nothing. */
export async function rejectReceipt(readback, request, expected) {
  try {
    await readback.handoff(request);
  } catch (error) {
    if (error.message === expected) return true;
    throw error;
  }
  throw new Error("api_seat_unbound_receipt");
}

const QUEUE_ERROR =
  "Handoff queue or lease evidence is missing or outside the run";
const MEDIA_ERROR =
  "Connected handoff is missing the committed human owner and media ACK";
export function checkTerminal(row, mode) {
  need(
    seatCases.includes(mode) &&
      row?.inbound === 1 &&
      row?.ended === 1 &&
      row?.endEvents === 1,
    "carrier_end",
  );
  need(
    row.status === "abandoned" &&
      row.queue === "caller_dropped" &&
      row.dialog === "closed" &&
      row.media === "ended" &&
      row.control === (mode === "seat-first" ? "coordinator" : "human"),
    "terminal",
  );
}
async function terminalReceipt(db, bound, mode) {
  const { rows } = await db.query(
    `SELECT h.state AS status,h.queue_status AS queue,s.control_owner AS control,s.dialog_state AS dialog,s.media_state AS media,
  (SELECT count(*)::int FROM voice.call_leg l WHERE l.voice_session_id=s.voice_session_id AND l.leg_role='inbound_carrier') AS inbound,
  (SELECT count(*)::int FROM voice.call_leg l WHERE l.voice_session_id=s.voice_session_id AND l.leg_role='inbound_carrier'
    AND l.provider_account_id=s.provider_account_id AND l.provider_leg_id=s.provider_call_id
    AND isfinite(l.ended_at) AND isfinite(l.started_at) AND l.ended_at>=l.started_at) AS ended,
  (SELECT count(*)::int FROM voice.session_event e WHERE e.voice_session_id=s.voice_session_id AND e.event_type='call.ended') AS "endEvents"
  FROM voice.handoff h JOIN voice.session s ON h.voice_session_id=s.voice_session_id AND h.call_id=s.call_id
  WHERE s.voice_session_id=$1 AND s.provider_call_id=$2 AND s.call_id=$3 AND h.handoff_id=$4`,
    [bound.session, bound.carrier, bound.call, bound.handoff],
  );
  need(rows.length === 1, "terminal_count");
  checkTerminal(rows[0], mode);
  return rows[0];
}

export function createSeatProbe({
  api,
  ari,
  priorSeats,
  mode,
  fixture,
  readback,
  gate,
  directory,
  database,
  events,
  ua,
  children,
  hashId,
  until,
}) {
  const clock = { fromMonotonicUs: (v) => v / 1000 };
  const seat = startSeat(clock, directory);
  let accepted,
    replay,
    done = false;
  const previous = priorSeats.at(-1);
  const progress = {
    steps: [],
    livePasses: 0,
    // Reads that must fail. They say nothing about what the API lets in.
    readbackRejects: {},
    signals: [],
  };
  const mark = (phase) => progress.steps.push(phase);

  async function pbxState() {
    const read = async (path) => {
      const { status, body } = await ari({
        method: "GET",
        path,
        signal: AbortSignal.timeout(3000),
      });
      need(status === 200 && Array.isArray(body), "ari_snapshot");
      return body;
    };
    const byId = (rows) => rows.sort((a, b) => a.id.localeCompare(b.id));
    return {
      bridges: byId(
        (await read("/bridges")).map(({ id, channels }) => ({
          id,
          channels: channels.toSorted(),
        })),
      ),
      channels: byId(
        (await read("/channels")).map(({ id, state }) => ({ id, state })),
      ),
    };
  }
  const watch = async (live) => ({
    thisCall: await callState(database, ua.bound.session),
    ...(previous && {
      otherCall: await callState(database, previous.session),
    }),
    ...(live && { pbx: await pbxState() }),
  });
  const describe = ({ thisCall, otherCall }) => ({
    thisCall: describeCall(thisCall, hashId),
    ...(otherCall && { otherCall: describeCall(otherCall, hashId) }),
  });

  /**
   * Sends one ACK to the formal route as the Worker's own workload, straight to the
   * API, and compares both calls and the PBX before and after it.
   */
  async function signal(name, { session, handoff, capability, live = true }) {
    need(capability && gate.workload(), `${name}_capability`);
    const before = await watch(live);
    const response = await fetch(
      `${api}/api/callcenter/voice/sessions/${encodeURIComponent(session)}/handoffs/${encodeURIComponent(handoff)}/pbx-media-ack`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: gate.workload(),
          "x-drts-voice-capability": `Bearer ${capability}`,
        },
        signal: AbortSignal.timeout(6000),
        body: JSON.stringify({ mediaAckVersion: 1 }),
      },
    );
    const reply = await response.json();
    const after = await watch(live);
    const record = {
      name,
      http: response.status,
      code: reply.error?.code ?? null,
      changes: changedColumns(before, after),
      before: describe(before),
      after: describe(after),
    };
    progress.signals.push(record);
    checkSignal(record);
  }

  /** The other call's lease, from the route that also gives the Worker its own. */
  async function otherCapability() {
    const response = await fetch(api + CAPABILITIES, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: gate.workload(),
      },
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify({
        voiceSessionId: previous.session,
        resourceScopeId: fixture.scopeId,
        routeProfileVersion: previous.routeProfileVersion,
        leaseEpoch: previous.lease,
        scopes: ["session_execute"],
      }),
    });
    need(response.ok, "other_capability");
    return (await response.json()).data.token;
  }
  return {
    progress,
    async ready() {
      await seat.until("listening");
      mark("listening");
    },
    async connect() {
      const { session, carrier, handoff, call, initialLease } = ua.bound;
      const initial = await current(database, session);
      need(
        !initial.agent_id &&
          initial.queue_status === "queued" &&
          !initial.media_ack_at &&
          !initial.media_ack_version &&
          !initial.bridge_attempts,
        "not_queued",
      );
      progress.readbackRejects.queued = await rejectReceipt(
        readback,
        {
          sessionId: session,
          handoffId: handoff,
          phase: "acknowledged",
          initialLease,
          lease: initialLease,
          mediaAckVersion: 1,
        },
        QUEUE_ERROR,
      );
      need(api === "http://127.0.0.1:18080", "nonlocal_api");
      const own = { session, handoff };
      const waiting = await until(
        "api_seat_waiting_capability",
        () => gate.capability(session, initialLease),
        8000,
      );
      await signal("queued", { ...own, capability: waiting });
      mark("queued");
      const claim = (actor) =>
        fetch(
          api +
            "/api/callcenter/sessions/" +
            encodeURIComponent(call) +
            "/takeover",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-actor-id": actor,
              "x-actor-type": "ops_user",
              "x-realm": "ops",
              "x-tenant-id": fixture.brandId,
              "x-scopes": "callcenter:write,callcenter:read",
            },
            signal: AbortSignal.timeout(6000),
            body: JSON.stringify({ reason: "isolated software seat" }),
          },
        );
      const use = await claim(fixture.agentId);
      progress.claimHttp = use.status;
      need(use.ok, "claim_" + use.status);
      await use.arrayBuffer();
      mark("claimed");
      await seat.until("ringing", 13000);
      mark("ringing");
      const ringing = await current(database, session);
      need(
        ringing.agent_id === fixture.agentId &&
          ringing.bridge_attempts === 1 &&
          !ringing.media_ack_at &&
          !ringing.media_ack_version,
        "early_ack",
      );
      // The reserved leg can still be withdrawn. Only answering starts takeover.
      progress.ringStatus = ringing.handoff_status;
      progress.ringOwner = ringing.control_owner;
      progress.ringLeaseStep = ringing.lease_epoch - initialLease;
      need(
        ringing.handoff_status === "ringing" &&
          ringing.queue_status === "bridging" &&
          ringing.control_owner === "ai" &&
          ringing.lease_epoch === initialLease &&
          ringing.rebound_lease_epoch === null,
        "early_connection",
      );
      const repeat = await claim(fixture.agentId);
      progress.repeatedClaim = repeat.status;
      await repeat.arrayBuffer();
      need(repeat.ok, "repeat_status");
      const competitor = await claim(fixture.agentId + "-second");
      progress.competitor = competitor.status;
      await competitor.arrayBuffer();
      need(competitor.status === 409, "competitor");
      const reserved = await current(database, session);
      need(
        reserved.agent_id === fixture.agentId &&
          reserved.bridge_attempts === 1 &&
          reserved.lease_epoch === initialLease &&
          !reserved.media_ack_at &&
          !reserved.media_ack_version,
        "reclaimed",
      );
      await signal("ringing", { ...own, capability: waiting });
      mark("reserved");
      seat.answer();
      await seat.until("answered");
      mark("answered");
      // The Worker has bridged both sides and now asks to be connected.
      const held = await until("api_seat_ack", () => gate.acks[0], 12000);
      const ready = await current(database, session);
      const connecting = await readback.handoff({
        sessionId: session,
        handoffId: handoff,
        phase: "connecting",
        initialLease,
        lease: ready.lease_epoch,
      });
      need(
        connecting.publicStatus === "connecting" &&
          connecting.owner === "human" &&
          ready.lease_epoch === initialLease + 2,
        "not_ready_for_ack",
      );
      progress.beforeAck = connecting.publicStatus;
      await signal("staleWaiting", { ...own, capability: waiting });
      await signal("staleTakeover", {
        ...own,
        capability: gate.capability(session, initialLease + 1),
      });
      if (previous) {
        need(
          previous.handoff !== handoff && previous.session !== session,
          "same_call",
        );
        const other = await otherCapability();
        await signal("otherHandoff", {
          session,
          handoff: previous.handoff,
          capability: held.capability,
        });
        await signal("otherSession", {
          session: previous.session,
          handoff,
          capability: other,
        });
        await signal("otherCapability", { ...own, capability: other });
      }
      need(held.status === undefined, "ack_not_held");
      mark("held");
      gate.release();
      await until("api_seat_ack_reply", () => held.status, 6000);
      accepted = await current(database, session);
      mark("ack");
      Object.assign(progress, {
        attempts: accepted.bridge_attempts,
        leaseStep: accepted.lease_epoch - initialLease,
        reboundStep: accepted.lease_epoch - accepted.rebound_lease_epoch,
      });
      const agents = events.filter(
        (e) =>
          e.type === "StasisStart" &&
          e.channel?.name?.startsWith("PJSIP/" + fixture.agentEndpoint + "-"),
      );
      need(agents.length === 1, "single_agent");
      const agent = agents[0].channel.id;
      const response = await ari({
        method: "GET",
        path: "/bridges",
        signal: AbortSignal.timeout(3000),
      });
      need(response.status === 200, "ari_snapshot");
      const { bridge, relay, media, callerBridge } = bridgeLegs(
        response.body,
        events,
        carrier,
        agent,
      );
      Object.assign(progress, {
        relay: hashId("channel", relay),
        media: hashId("channel", media),
        callerBridge: hashId("bridge", callerBridge),
      });
      mark("bridged");
      const ack = readAck(held);
      progress.ack = {
        sent: { version: ack.version, lease: ack.capabilityLease },
        http: ack.status,
        receipt: {
          version: ack.receipt?.handoff?.media_ack_version,
          at: ack.receipt?.handoff?.media_ack_at,
        },
        stored: {
          version: accepted.media_ack_version,
          at: accepted.media_ack_at,
        },
      };
      const linked = checkBindings(accepted, {
        session,
        carrier,
        handoff,
        call,
        initialLease,
        agent,
        bridge,
        relay,
        ack,
        scope: fixture.scopeId,
        operator: fixture.agentId,
        endpoint: fixture.agentEndpoint,
      });
      mark("bound");
      const request = {
        sessionId: session,
        handoffId: handoff,
        phase: "acknowledged",
        initialLease,
        lease: linked.lease,
        mediaAckVersion: linked.ackVersion,
      };
      const stable = await readback.handoff(request);
      progress.readbackRejects.stale = await rejectReceipt(
        readback,
        { ...request, lease: linked.lease - 1 },
        QUEUE_ERROR,
      );
      progress.readbackRejects.wrongVersion = await rejectReceipt(
        readback,
        { ...request, mediaAckVersion: linked.ackVersion + 1 },
        MEDIA_ERROR,
      );
      if (previous) {
        progress.readbackRejects.otherCall = await rejectReceipt(
          readback,
          { ...request, handoffId: previous.handoff },
          QUEUE_ERROR,
        );
      }
      need(
        stable.publicStatus === "connected" && stable.owner === "human",
        "committed_ack",
      );
      Object.assign(progress, {
        ...linked,
        carrier: hashId("channel", carrier),
        agent: hashId("channel", agent),
        bridge: hashId("bridge", bridge),
        publicStatus: stable.publicStatus,
      });
      replay = { ...own, capability: held.capability };
      await signal("repeated", replay);
      need(
        events.filter(
          (e) =>
            e.type === "StasisStart" &&
            e.channel?.name?.startsWith("PJSIP/" + fixture.agentEndpoint + "-"),
        ).length === 1 && gate.acks.length === 1,
        "second_takeover",
      );
      priorSeats.push({
        ...own,
        lease: linked.lease,
        routeProfileVersion: claimsOf(held.capability).routeProfileVersion,
      });
      mark("connected");
      children.ua.stdin.write("say-after-ack\n");
      seat.play(SEAT_TONE);
      await seat.until("played");
      await wait(500);
      const still = await current(database, session);
      need(
        still.media_ack_version === accepted.media_ack_version &&
          still.lease_epoch === accepted.lease_epoch &&
          still.bridge_attempts === 1,
        "unstable_ack",
      );
      mark("sent");
      need(
        !seat.seen("ended") &&
          children.ua.exitCode === null &&
          children.ua.signalCode === null,
        "early_hangup",
      );
      if (mode === "seat-first") {
        seat.hangup();
        await seat.until("ended");
        mark("seat_left");
        const since = performance.now();
        await until(
          "api_seat_drop",
          async () =>
            (await current(database, session)).control_owner === "coordinator",
          5000,
        );
        await signal("seatLeft", replay);
        await wait(CALLER_STAYS_MS + 50);
        progress.callerStayedMs = Math.floor(performance.now() - since);
        need(
          progress.callerStayedMs >= CALLER_STAYS_MS &&
            children.ua.exitCode === null &&
            children.ua.signalCode === null,
          "caller_disconnected",
        );
      }
    },
    async inspect() {
      await seat.until("ended", 6500);
      await seat.until("recorded", 3000);
      mark("ended");
      const rec = seat.frames.find((e) => e.type === "recorded");
      need(
        rec && rec.call === 1 && rec.path === directory + "/seat-heard.wav",
        "seat_capture",
      );
      const hears = readRecording(rec.path, rec.sha256);
      const path = directory + "/ua-return.wav",
        hash = digestBytes(readFileSync(path));
      const caller = readRecording(path, hash);
      const metrics = {
        fromSeat: toneMs(caller, SEAT_TONE.hz),
        fromCaller: toneMs(hears, 700),
        callerEcho: toneMs(caller, 700),
        seatEcho: toneMs(hears, SEAT_TONE.hz),
      };
      Object.assign(progress, {
        callerFile: hash,
        seatFile: rec.sha256,
        ...metrics,
      });

      const finish = await seat.close();
      done = true;
      need(finish.code === 0, "seat_exit");
      checkHeard(metrics);
      mark("heard");
      mark("closed");
    },
    async observeEnd() {
      await terminalReceipt(database, ua.bound, mode);
      await signal("callEnded", { ...replay, live: false });
      progress.terminal = await terminalReceipt(database, ua.bound, mode);
      mark("verified");
    },
    async cleanup() {
      if (!done) await seat.close();
    },
  };
}
