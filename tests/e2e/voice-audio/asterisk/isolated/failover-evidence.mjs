import {
  readCall,
  readUdpDatagrams,
  requireValue as check,
} from "../../rtp/pbx-capture.mjs";
import { analyzeTrackPackets } from "../../rtp/track-analysis.mjs";
import { parseSipMessage } from "../../sip-to-llm-sim/sip-rtp-ua.mjs";
import { CALLER_HZ, countTone } from "./capture.mjs";
import { REPLY_HZ } from "./provider-double.mjs";
import { nodes } from "./staging.mjs";

export function checkNodes(primary, standby) {
  check(primary !== standby, "same_pbx");
  check(
    primary === nodes.primary.entity && standby === nodes.standby.entity,
    "wrong_pbx_identity",
  );
}

export function checkDrain(log, exitCode) {
  const results = [
    ...log.matchAll(
      /Drain complete\. Drained (\d+) sessions \(timedOut: (true|false)\)/gu,
    ),
  ];
  check(results.length === 1 && exitCode === 0, "missing_drain_result");
  const [, sessions, timedOut] = results[0];
  check(
    timedOut === "false" &&
      !/Graceful drain (?:failed|reached its deadline)/u.test(log),
    "drain timedOut: true or failed",
  );
  return { drainedSessions: Number(sessions), timedOut: false };
}

// Require the rejection on the wire, including the UA's ACK. No media or
// alternate SIP peer may have shared this source.
export function refusal(bytes, ua) {
  const messages = readUdpDatagrams(bytes).map(
    ({ atUs, from, to, payload }) => {
      const sip = parseSipMessage(payload);
      const request = sip.kind === "request";
      check(
        from === (request ? 15063 : 15060) && to === (request ? 15060 : 15063),
        "wrong_refusal_peer",
      );
      check(
        ua.callId && sip.headers["call-id"] === ua.callId,
        "wrong_refusal_dialog",
      );
      return { sip, atUs };
    },
  );
  const first = messages[0]?.sip;
  const last = messages.at(-1)?.sip;
  const cseq = first?.headers.cseq;
  check(
    first?.method === "INVITE" &&
      /^\d+ INVITE$/u.test(cseq) &&
      last?.method === "ACK" &&
      last.headers.cseq === cseq.replace("INVITE", "ACK"),
    "missing_refusal_ack",
  );
  const replies = messages.slice(1, -1).map(({ sip }) => sip);
  check(
    replies.length > 0 &&
      replies.every(
        (sip, index) =>
          sip.headers.cseq === cseq &&
          (index === replies.length - 1
            ? sip.statusCode === ua.status &&
              ua.status >= 400 &&
              ua.status < 700
            : sip.statusCode >= 100 && sip.statusCode < 200),
      ),
    "unexpected_refusal",
  );
  return {
    status: ua.status,
    inviteUs: messages[0].atUs,
    ackUs: messages.at(-1).atUs,
  };
}

export function dialog(bytes, role, callId) {
  const call = readCall(bytes, role === "primary" ? 0 : 1, role);
  check(call.callId === callId, "wrong_sip_dialog");
  return call;
}

export function checkOverlap(a, b, rejected, drainUs, overlapUs) {
  check(
    new Set([a.callId, b.callId, rejected.callId]).size === 3,
    "reused_dialog",
  );
  check(
    a.ackUs < drainUs &&
      drainUs <= rejected.inviteUs &&
      rejected.ackUs < b.inviteUs &&
      b.ackUs < overlapUs &&
      overlapUs < a.byeUs &&
      a.byeOkUs < b.byeUs,
    "calls_did_not_overlap",
  );
  const windows = [];
  const tracks = (call, marker, reply) => {
    const counts = {};
    for (const direction of ["caller", "callee"]) {
      const packets = call.packets.filter((p) => p.direction === direction);
      const analysis = analyzeTrackPackets(
        packets.map((p) => ({ ...p, arrivalMs: p.atUs / 1000 })),
      );
      check(
        !analysis.lostPacketCount && !analysis.duplicatePacketCount,
        "rtp_loss_or_duplicate",
      );
      const initial = packets.filter(
        (p) => p.atUs < (call === a ? drainUs : overlapUs),
      );
      const during = packets.filter(
        (p) => p.atUs >= overlapUs && p.atUs < a.byeUs,
      );
      const inbound = direction === "caller";
      const before = countTone(initial, inbound ? CALLER_HZ : reply);
      const heard = during.filter((packet) =>
        countTone([packet], inbound ? marker : reply),
      );
      const concurrent = heard.length;
      check(before >= 6 && concurrent >= 10, "missing_duplex_overlap");
      windows.push([heard[0].atUs, heard.at(-1).atUs]);
      counts[direction] = {
        packets: packets.length,
        before,
        concurrent,
        lost: analysis.lostPacketCount,
      };
    }
    return counts;
  };
  const primary = tracks(a, 700, REPLY_HZ);
  const standby = tracks(b, 800, 1050);
  const sharedUs =
    Math.min(...windows.map(([, end]) => end)) -
    Math.max(...windows.map(([start]) => start));
  check(sharedUs > 0, "disjoint_media");
  return {
    simultaneousMediaMs: sharedUs / 1000,
    overlapMs: (a.byeUs - b.ackUs) / 1000,
    primary,
    standby,
  };
}

export function checkResources({
  channels,
  bridges,
  stored,
  files,
  open,
  gaps,
}) {
  for (const [name, value] of Object.entries({
    channels,
    bridges,
    stored,
    files,
    open,
    gaps,
  }))
    check(value === 0, `unclean_${name}`);
}

// These are non-recorded audio calls. Count the whole fresh database so
// that an unexpected third call, booking or unbound work item cannot hide
// behind the expected channel IDs.
export async function effects(db) {
  const { rows } = await db.query(`SELECT
    (SELECT count(*)::int FROM voice.call_admission) AS admissions,
    (SELECT count(*)::int FROM voice.session) AS sessions,
    (SELECT count(*)::int FROM crm.phase1_call_sessions) AS calls,
    (SELECT count(*)::int FROM voice.call_leg) AS legs,
    (SELECT count(*)::int FROM voice.handoff) AS handoffs,
    (SELECT count(*)::int FROM voice.session_event WHERE event_type IN ('call.ended','session.closed')) AS endings,
    (SELECT count(*)::int FROM voice.recording_checkpoint) AS checkpoints,
    (SELECT count(*)::int FROM voice.recording_continuation_event) AS recordings,
    (SELECT count(*)::int FROM voice.intent) AS intents,
    (SELECT count(*)::int FROM voice.confirmation) AS confirmations,
    (SELECT count(*)::int FROM voice.command_receipt) AS commands,
    (SELECT count(*)::int FROM voice.work_item) AS work,
    (SELECT count(*)::int FROM ops.phase1_owned_orders) AS orders`);
  return rows[0];
}

export function checkEffects(counts, admitted, closed) {
  for (const name of ["admissions", "sessions", "calls", "legs"])
    check(counts[name] === admitted, `unexpected_${name}`);
  check(counts.endings === closed, "unexpected_endings");
  for (const name of [
    "handoffs",
    "checkpoints",
    "recordings",
    "intents",
    "confirmations",
    "commands",
    "work",
    "orders",
  ])
    check(counts[name] === 0, `unexpected_${name}`);
}

export async function receipt({ database, fixture }, channel, caller) {
  const { rows } = await database.query(
    `SELECT s.voice_session_id AS session, s.call_id AS call,
    l.leg_id AS leg, s.control_owner AS owner,
    s.dialog_state AS dialog, s.media_state AS media, c.status AS crm,
    s.commit_status AS commit, s.recording_state AS recording,
    c.record->>'recordingId' AS recorder, c.record->>'endedAt' AS "crmEnd",
    l.ended_at IS NULL AS live, isfinite(l.ended_at) AND l.ended_at >= l.started_at AS ended,
    (SELECT count(*)::int FROM voice.session_event e WHERE e.voice_session_id=s.voice_session_id
      AND e.event_type='call.ended' AND e.source='pbx_handoff' AND e.source_event_id='session-close:' || s.voice_session_id::text
      AND e.leg_id=l.leg_id AND e.provider_account_id=s.provider_account_id
      AND e.payload->>'carrierChannelId'=s.provider_call_id AND e.payload->>'carrierLegId'=l.leg_id::text) AS endings
    FROM voice.session s JOIN voice.call_admission a USING(voice_session_id,provider_account_id,provider_call_id,line_binding_id)
      JOIN crm.phase1_call_sessions c USING(voice_session_id,call_id)
      JOIN voice.call_leg l USING(voice_session_id,provider_account_id)
    WHERE s.provider_account_id=$1 AND s.provider_call_id=$2 AND s.line_binding_id=$3 AND s.resource_scope_id=$4
      AND s.route_profile_id=$5 AND s.route_profile_version=$6 AND c.record->>'callerPhone'=$7
      AND l.provider_leg_id=s.provider_call_id AND l.leg_role='inbound_carrier'
      AND a.outcome='admitted'`,
    [
      fixture.providerAccountId,
      channel,
      fixture.lineBindingId,
      fixture.scopeId,
      fixture.routeProfileId,
      fixture.routeProfileVersion,
      caller,
    ],
  );
  check(rows.length <= 1, "duplicate_receipt");
  return rows[0];
}

export function checkReceipt(row, bound, ended) {
  check(
    row &&
      ["session", "call", "leg"].every((k) => row[k] && row[k] === bound[k]),
    "changed_receipt",
  );
  // V0086 leaves the default 'starting' on unrecorded calls. Require the
  // admission's explicit recordingEligible=false and zero journal/work too.
  check(
    row.commit === "none" &&
      row.recording === "starting" &&
      row.recorder === null,
    "unexpected_transaction_or_recording",
  );
  if (!ended) {
    check(
      row.live &&
        row.dialog !== "closed" &&
        row.media !== "ended" &&
        row.crm === "active" &&
        row.owner === "ai" &&
        row.endings === 0,
      "call_not_live",
    );
  } else {
    check(
      row.ended &&
        row.endings === 1 &&
        row.dialog === "closed" &&
        row.media === "ended" &&
        row.crm === "closed" &&
        Number.isFinite(Date.parse(row.crmEnd)),
      "incomplete_closure",
    );
  }
}
