// Development VM only. No live human transfer or carrier credit.
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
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
    done = false;
  const progress = { steps: [], livePasses: 0 };
  const mark = (phase) => progress.steps.push(phase);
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
      progress.queuedRejected = await rejectReceipt(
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
      mark("queued");
      need(api === "http://127.0.0.1:18080", "nonlocal_api");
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
      mark("reserved");
      seat.answer();
      await seat.until("answered");
      mark("answered");
      accepted = await until(
        "api_seat_ack",
        async () => {
          const item = await current(database, session);
          return item.media_ack_at ? item : undefined;
        },
        12000,
      );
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
      const linked = checkBindings(accepted, {
        session,
        carrier,
        handoff,
        call,
        initialLease,
        agent,
        bridge,
        relay,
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
      progress.staleRejected = await rejectReceipt(
        readback,
        { ...request, lease: linked.lease - 1 },
        QUEUE_ERROR,
      );
      progress.wrongVersionRejected = await rejectReceipt(
        readback,
        { ...request, mediaAckVersion: linked.ackVersion + 1 },
        MEDIA_ERROR,
      );
      if (priorSeats.length) {
        const previous = priorSeats.at(-1);
        need(
          previous.handoffId !== handoff && previous.sessionId !== session,
          "same_call",
        );
        progress.crossCallRejected = await rejectReceipt(
          readback,
          {
            ...request,
            handoffId: previous.handoffId,
            mediaAckVersion: previous.mediaAckVersion,
          },
          QUEUE_ERROR,
        );
      }
      priorSeats.push(request);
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
      progress.terminal = await terminalReceipt(database, ua.bound, mode);
      mark("verified");
    },
    async cleanup() {
      if (!done) await seat.close();
    },
  };
}
