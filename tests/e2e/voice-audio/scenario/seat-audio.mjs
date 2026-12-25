import { readFileSync } from "node:fs";
import {
  EvidenceError,
  digestBytes,
  hash,
  nat,
  oneOf,
  positive,
  shape,
} from "../evidence/format.mjs";

// Did the caller and the seat hear each other after the formal media ACK?
//
// Everything here judges what was recorded and captured. Nothing here places a
// call or plays audio, and no input can say that somebody heard something: the
// verdict comes from both recordings and from the RTP on the wire. A seat UA is
// a simulator, so a pass is isolated evidence and never a human service.

const RATE = 8000;
const FRAME = RATE / 50; // 20 ms
const LOUD_RMS = 300;

/** What the seat says. Neither tone is a harmonic or alias of a prompt's. */
export const SEAT_TONE = Object.freeze({ hz: 1100, ms: 1500 });
/** What the AI still says after the ACK, and nobody may hear. */
export const LATE_AI = Object.freeze({ hz: 1850, ms: 900 });

// ---- G.711 mu-law and PCM ---------------------------------------------------

function toUlaw(sample) {
  const biased = Math.min(Math.abs(sample), 32635) + 132;
  const exponent = 31 - Math.clz32(biased) - 7;
  const mantissa = (biased >> (exponent + 3)) & 15;
  return ~((sample < 0 ? 128 : 0) | (exponent << 4) | mantissa) & 255;
}
const FROM_ULAW = Int16Array.from({ length: 256 }, (_, byte) => {
  const code = ~byte & 255;
  const magnitude = (((code & 15) << 3) + 132) << ((code >> 4) & 7);
  return code & 128 ? 132 - magnitude : magnitude - 132;
});
export const decodeUlaw = (bytes) =>
  Int16Array.from(bytes, (byte) => FROM_ULAW[byte]);
export const tone = (hz, ms) =>
  Buffer.from(
    Array.from({ length: ms * 8 }, (_, i) =>
      toUlaw(Math.round(9000 * Math.sin((2 * Math.PI * hz * i) / RATE))),
    ),
  );

function rms(pcm) {
  let sum = 0;
  for (const sample of pcm) sum += sample * sample;
  return pcm.length > 0 ? Math.sqrt(sum / pcm.length) : 0;
}
export const isLoud = (ulaw) => rms(decodeUlaw(ulaw)) >= LOUD_RMS;

/** The samples of a mono 8 kHz PCM16 WAV file, as both UAs write them. */
export function readRecording(path, sha256) {
  const file = readFileSync(path);
  if (digestBytes(file) !== sha256)
    throw new Error("A recording does not match its SHA-256");
  const samples = file.subarray(44);
  return new Int16Array(
    samples.buffer.slice(
      samples.byteOffset,
      samples.byteOffset + samples.length - (samples.length % 2),
    ),
  );
}

// ---- what a recording holds -------------------------------------------------

function* framesOf(pcm) {
  for (let at = 0; at + FRAME <= pcm.length; at += FRAME)
    yield pcm.subarray(at, at + FRAME);
}

/** Whether a 20 ms frame is audible and is nothing but a tone of `hz`. */
function holdsTone(frame, hz) {
  let energy = 0;
  let real = 0;
  let imaginary = 0;
  for (const [i, sample] of frame.entries()) {
    const angle = (2 * Math.PI * hz * i) / RATE;
    energy += sample * sample;
    real += sample * Math.cos(angle);
    imaginary += sample * Math.sin(angle);
  }
  if (energy < frame.length * LOUD_RMS ** 2) return false;
  // 1 for a pure tone of `hz`, whatever its level and phase.
  return (2 * (real ** 2 + imaginary ** 2)) / (frame.length * energy) >= 0.7;
}
export function toneMs(pcm, hz) {
  let frames = 0;
  for (const frame of framesOf(pcm)) if (holdsTone(frame, hz)) frames++;
  return frames * 20;
}

const BLOCK = RATE / 10; // 100 ms
const DRIFT = RATE / 4; // What jitter buffers may add or drop in one clip.
const ALIKE = 0.9;

/**
 * Where `heard` holds `clip`. Each audible 100 ms of the clip is looked for by
 * its waveform, near one common offset. `share` is the part that was found, so
 * other speech, a tone, or fragments in another order do not add up to it.
 */
export function findClip(heard, clip) {
  const energy = new Float64Array(heard.length + 1);
  for (const [i, sample] of heard.entries())
    energy[i + 1] = energy[i] + sample * sample;
  const blocks = [];
  for (let at = 0; at + BLOCK <= clip.length; at += BLOCK) {
    const level = rms(clip.subarray(at, at + BLOCK));
    if (level >= LOUD_RMS) blocks.push({ at, level });
  }

  function closest({ at, level }, from, to) {
    const own = level * Math.sqrt(BLOCK);
    const last = Math.min(to, heard.length - BLOCK);
    let best = { position: -1, likeness: 0 };
    for (let position = Math.max(from, 0); position <= last; position++) {
      const other = energy[position + BLOCK] - energy[position];
      if (other < BLOCK * (LOUD_RMS / 2) ** 2) continue;
      // Every fourth sample already tells an unlike waveform, far sooner.
      let product = 0;
      for (let i = 0; i < BLOCK; i += 4)
        product += heard[position + i] * clip[at + i];
      if (4 * product < (ALIKE - 0.3) * own * Math.sqrt(other)) continue;
      product = 0;
      for (let i = 0; i < BLOCK; i++)
        product += heard[position + i] * clip[at + i];
      const likeness = product / (own * Math.sqrt(other));
      if (likeness > best.likeness) best = { position, likeness };
    }
    return best;
  }

  let found = [];
  // One loud block gives the offset. The loudest of each quarter is tried,
  // because a jitter buffer can have cut one and a part can be missing.
  const quarter = Math.ceil(blocks.length / 4);
  const anchors = [0, 1, 2, 3].flatMap((i) =>
    blocks
      .slice(i * quarter, (i + 1) * quarter)
      .toSorted((a, b) => b.level - a.level)
      .slice(0, 1),
  );
  for (const anchor of anchors) {
    const { position, likeness } = closest(anchor, 0, heard.length);
    if (likeness < ALIKE) continue;
    const offset = position - anchor.at;
    const matches = blocks
      .map((block) =>
        closest(block, block.at + offset - DRIFT, block.at + offset + DRIFT),
      )
      .filter((match) => match.likeness >= ALIKE);
    if (matches.length > found.length) found = matches;
    if (found.length === blocks.length) break;
  }
  const mean =
    found.reduce((sum, { likeness }) => sum + likeness, 0) / found.length;
  return {
    share: blocks.length > 0 ? found.length / blocks.length : 0,
    likeness: found.length > 0 ? Math.round(mean * 1000) / 1000 : 0,
    positions: found.map(({ position }) => position),
  };
}

// ---- the verdict ------------------------------------------------------------

const ENOUGH = 0.8; // Of a clip or a tone, to say that it was heard.
const TRACE_MS = 60; // Of a tone that should not be there.
const TRACE_SHARE = 0.2; // Of a clip that should not be there.

const joined = (packets) => {
  const pcm = new Int16Array(packets.length * FRAME);
  for (const [i, packet] of packets.entries())
    pcm.set(packet.pcm.subarray(0, FRAME), i * FRAME);
  return pcm;
};

/**
 * @param acknowledgedAtMs When the formal Worker's media ACK was accepted.
 * @param lateAi `{ hz, requestedAtMs, quietUntilMs }` of the AI audio that was
 * handed to the Worker after the ACK. Nobody spoke before `quietUntilMs`.
 * @param clip `{ pcm, sha256 }` that the caller played.
 * @param seatTone `{ hz, ms }` that the seat played.
 * @param seatHeard `{ pcm, sha256 }` of all that the seat heard.
 * @param callerHeard The same for each stretch the caller heard after the ACK.
 * @param wire `toSeat` and `toCaller`: the RTP that the PBX sent to each party,
 * as `{ atMs, pcm }` in the order of capture.
 */
export function judgeTwoWay({
  acknowledgedAtMs,
  lateAi,
  clip,
  seatTone,
  seatHeard,
  callerHeard,
  wire,
}) {
  const reasons = [];
  const need = (condition, reason) => {
    if (!condition) reasons.push(reason);
  };
  const acknowledged = Number.isFinite(acknowledgedAtMs);
  need(acknowledged, "no_media_ack");
  const lateSent =
    acknowledged &&
    lateAi?.requestedAtMs >= acknowledgedAtMs &&
    lateAi.quietUntilMs >= lateAi.requestedAtMs + lateAi.ms;
  need(!acknowledged || lateSent, "late_ai_not_sent");

  const after = (packets) =>
    packets.filter(({ atMs }) => !acknowledged || atMs >= acknowledgedAtMs);
  const toSeat = after(wire.toSeat);
  const toCaller = after(wire.toCaller);
  const heardLate = (pcm) =>
    lateAi ? toneMs(pcm, lateAi.hz) >= TRACE_MS : false;

  // The seat: the caller's clip, not its own tone, and nothing of the AI.
  const atSeat = findClip(seatHeard.pcm, clip.pcm);
  const seatEcho = toneMs(seatHeard.pcm, seatTone.hz);
  const carried = new Set();
  for (const position of findClip(joined(toSeat), clip.pcm).positions)
    for (let at = position; at < position + BLOCK; at += FRAME)
      carried.add(Math.floor(at / FRAME));
  const callerToAgentPackets = carried.size;
  need(atSeat.share >= ENOUGH, "seat_did_not_hear_caller");
  need(callerToAgentPackets > 0, "no_caller_to_agent_packets");
  need(seatEcho < TRACE_MS, "seat_heard_itself");
  need(
    !heardLate(seatHeard.pcm) && !heardLate(joined(toSeat)),
    "seat_heard_late_ai",
  );

  // The caller: the seat's tone, not its own clip, and nothing of the AI.
  const stretches = callerHeard.map((heard) => ({
    sha256: heard.sha256,
    toneMs: toneMs(heard.pcm, seatTone.hz),
    ownShare: findClip(heard.pcm, clip.pcm).share,
  }));
  const [atCaller] = stretches.toSorted((a, b) => b.toneMs - a.toneMs);
  const callerEcho = Math.max(0, ...stretches.map(({ ownShare }) => ownShare));
  const agentToCallerPackets = toCaller.filter(({ pcm }) =>
    holdsTone(pcm, seatTone.hz),
  ).length;
  need(atCaller?.toneMs >= ENOUGH * seatTone.ms, "caller_did_not_hear_seat");
  need(agentToCallerPackets > 0, "no_agent_to_caller_packets");
  need(callerEcho < TRACE_SHARE, "caller_heard_itself");
  need(
    !callerHeard.some(({ pcm }) => heardLate(pcm)) &&
      !heardLate(joined(toCaller)),
    "caller_heard_late_ai",
  );

  // Nobody spoke while the AI audio was due, so the lines had to be silent.
  const quiet = ({ atMs, pcm }) =>
    atMs < lateAi.requestedAtMs ||
    atMs >= lateAi.quietUntilMs ||
    rms(pcm) < LOUD_RMS;
  need(
    !lateSent || (toSeat.every(quiet) && toCaller.every(quiet)),
    "sound_in_quiet_window",
  );

  return {
    passed: reasons.length === 0,
    reasons,
    seat_heard: {
      recording_sha256: seatHeard.sha256,
      clip_sha256: clip.sha256,
      clip_share: Math.round(atSeat.share * 1000) / 1000,
      waveform_likeness: atSeat.likeness,
      own_tone_ms: seatEcho,
    },
    caller_heard: {
      recording_sha256: atCaller?.sha256 ?? null,
      stretches: stretches.length,
      tone_hz: seatTone.hz,
      tone_ms: atCaller?.toneMs ?? 0,
      own_clip_share: Math.round(callerEcho * 1000) / 1000,
    },
    callerToAgentPackets,
    agentToCallerPackets,
  };
}

// ---- whose connection it was ------------------------------------------------

// The connection of `handoff` in evidence/format.mjs, without `mediaAck`: that
// is a reference into the controlled store, and no isolated call writes there.
const connectionShape = shape({
  endpoint: oneOf("agent_simulator"),
  agentChannelIdHash: hash,
  relayChannelIdHash: hash,
  callerBridgeIdHash: hash,
  bridgeIdHash: hash,
  leaseIdHash: hash,
  ownerIdHash: hash,
  answeredMs: nat,
  mediaAcknowledgedMs: positive,
  callerToAgentPackets: positive,
  agentToCallerPackets: positive,
});

/** The channels that entered each bridge, from raw ARI messages. */
export function bridgeMembers(messages) {
  const members = new Map();
  for (const message of messages) {
    const { type, bridge, channel } = JSON.parse(message);
    if (type !== "ChannelEnteredBridge") continue;
    if (!members.has(bridge.id)) members.set(bridge.id, new Set());
    members.get(bridge.id).add(channel.id);
  }
  return members;
}

/**
 * Names the channels and bridges of the connected attempt and checks that they
 * all belong to it.
 *
 * @param recording The events of createCallSource.
 * @param completion `{ handoffId, bridgeAttempt, agentId, proof }` as the formal
 * Worker sent it in the completion that the Voice API accepted.
 * @param members What `bridgeMembers` read from the Worker's ARI connection.
 */
export function bindConnection({
  recording,
  completion,
  members,
  callerChannelId,
  hashId,
  packets,
}) {
  const [requested, connected, ack] = [
    "handoff_requested",
    "handoff_connected",
    "handoff_media_ack",
  ].map((type) => recording.filter((event) => event.type === type));
  if (
    !completion ||
    [requested, connected, ack].some((events) => events.length !== 1)
  )
    return { connection: null, reasons: ["no_single_connected_attempt"] };

  const reasons = [];
  const need = (condition, reason) => {
    if (!condition) reasons.push(reason);
  };
  const attempt = [requested[0], connected[0], ack[0]];
  const { handoffId, bridgeAttempt, agentId, proof } = completion;
  const { attemptIdHash, leaseIdHash, ownerIdHash } = ack[0];
  need(
    attemptIdHash ===
      hashId("handoff_attempt", `${handoffId}/${bridgeAttempt}`) &&
      ownerIdHash === hashId("owner", agentId) &&
      attempt.every(
        (event) =>
          event.attemptIdHash === attemptIdHash &&
          event.leaseIdHash === leaseIdHash &&
          event.ownerIdHash === ownerIdHash,
      ),
    "another_attempt",
  );

  const { agentChannelId, relayChannelId, bridgeId } = proof;
  const agentChannelIdHash = hashId("channel", agentChannelId);
  need(
    proof.carrierChannelId === callerChannelId &&
      connected[0].agentChannelIdHash === agentChannelIdHash &&
      ack[0].agentChannelIdHash === agentChannelIdHash,
    "another_channel",
  );

  // The seat and the relay share one bridge. The caller and its own media stay
  // in the bridge that the caller entered first.
  const bridgeOf = (channelId) =>
    [...members].filter(([, channels]) => channels.has(channelId));
  const callerBridges = bridgeOf(callerChannelId);
  const [callerBridgeId, callerMembers = new Set()] = callerBridges[0] ?? [];
  const seatMembers = members.get(bridgeId) ?? new Set();
  const callerBridgeIdHash = recording.find(
    ({ type }) => type === "bridge_join",
  )?.bridgeIdHash;
  need(
    callerBridges.length === 1 &&
      callerBridgeId !== bridgeId &&
      callerBridgeIdHash === hashId("bridge", callerBridgeId) &&
      callerMembers.size === 2 &&
      seatMembers.size === 2 &&
      seatMembers.has(agentChannelId) &&
      seatMembers.has(relayChannelId) &&
      bridgeOf(agentChannelId).length === 1 &&
      bridgeOf(relayChannelId).length === 1,
    "another_bridge",
  );

  const answeredMs = connected[0].atMs;
  const mediaAcknowledgedMs = ack[0].atMs;
  need(answeredMs < mediaAcknowledgedMs, "acknowledged_before_the_answer");
  const connection = {
    endpoint: "agent_simulator",
    agentChannelIdHash,
    relayChannelIdHash: hashId("channel", relayChannelId),
    callerBridgeIdHash,
    bridgeIdHash: hashId("bridge", bridgeId),
    leaseIdHash,
    ownerIdHash,
    answeredMs,
    mediaAcknowledgedMs,
    callerToAgentPackets: packets.callerToAgentPackets,
    agentToCallerPackets: packets.agentToCallerPackets,
  };
  try {
    connectionShape(connection, "connection");
  } catch (error) {
    if (!(error instanceof EvidenceError)) throw error;
    reasons.push(`${error.path}:${error.code}`);
  }
  return { attemptIdHash, connection, reasons };
}

// ---- who hung up, and what was left -----------------------------------------

/** Longer than one 3 s poll of the handoff Worker. */
export const CALLER_STAYS_MS = 4000;

/**
 * @param first Who hangs up first: "caller" or "seat".
 * @param byes `{ atMs, from, to, answered }` for each BYE on the wire, in order.
 * @param drops `{ leg, accepted }` for each hangup that the Worker reported.
 * @param callerLeftAtMs When the PBX said that the caller's channel had left.
 * @param remaining `{ channels, bridges }` in the PBX after both had left and
 * before the Worker stopped.
 */
export function judgeHangup({ first, byes, drops, callerLeftAtMs, remaining }) {
  const reasons = [];
  const need = (condition, reason) => {
    if (!condition) reasons.push(reason);
  };
  const path = byes.map(({ from, to }) => `${from}>${to}`).join();
  const [ended, last] = byes;
  if (first === "caller") {
    need(path === "caller>pbx,pbx>seat", "seat_got_no_bye");
  } else {
    // The PBX still answers for the caller's dialog, long after the seat left.
    need(path === "seat>pbx,caller>pbx", "caller_did_not_stay");
    need(
      last?.atMs - ended?.atMs >= CALLER_STAYS_MS &&
        callerLeftAtMs - ended?.atMs >= CALLER_STAYS_MS,
      "caller_left_early",
    );
  }
  need(
    byes.every(({ answered }) => answered),
    "bye_not_answered",
  );
  need(
    drops.length === 1 &&
      drops[0].accepted &&
      drops[0].leg === (first === "caller" ? "caller" : "agent"),
    "hangup_not_reported_once",
  );
  need(
    remaining.channels === 0 && remaining.bridges === 0,
    "pbx_resources_remain",
  );
  return { passed: reasons.length === 0, reasons };
}

// ---- the packet capture -----------------------------------------------------

/** The fields that `rtpOf` and `byesOf` read from each captured packet. */
export const RTP_FIELDS = [
  "frame.time_epoch",
  "udp.srcport",
  "udp.dstport",
  "rtp.ssrc",
  "rtp.seq",
  "rtp.payload",
];
export const BYE_FIELDS = [
  "frame.time_epoch",
  "udp.srcport",
  "udp.dstport",
  "sip.Method",
  "sip.Status-Code",
  "sip.Call-ID",
];

/**
 * RTP by direction. `ports` are those of the two UAs, and `toRunMs` turns the
 * capture's epoch time into the time of the run clock.
 */
export function rtpOf(rows, ports, toRunMs) {
  const legs = { toSeat: [], toCaller: [], fromSeat: [], fromCaller: [] };
  const seen = new Set();
  for (const [at, source, target, ssrc, sequence, payload = ""] of rows) {
    const leg =
      Number(target) === ports.seat
        ? "toSeat"
        : Number(target) === ports.caller
          ? "toCaller"
          : Number(source) === ports.seat
            ? "fromSeat"
            : Number(source) === ports.caller
              ? "fromCaller"
              : null;
    const key = `${leg}/${ssrc}/${sequence}`;
    if (!leg || seen.has(key)) continue;
    seen.add(key);
    legs[leg].push({
      atMs: toRunMs(Number(at) * 1000),
      pcm: decodeUlaw(Buffer.from(payload.replaceAll(":", ""), "hex")),
    });
  }
  return legs;
}

/** Each BYE once, whether it was sent again or not, and whether it got a 200. */
export function byesOf(rows, ports, toRunMs) {
  const party = (port) =>
    Object.keys(ports).find((name) => ports[name] === Number(port)) ?? "other";
  const byes = new Map();
  for (const [at, source, target, method, status, dialog] of rows) {
    if (method === "BYE") {
      const key = `${dialog}/${source}>${target}`;
      if (!byes.has(key))
        byes.set(key, {
          atMs: toRunMs(Number(at) * 1000),
          from: party(source),
          to: party(target),
          answered: false,
        });
    } else if (status === "200") {
      const bye = byes.get(`${dialog}/${target}>${source}`);
      if (bye) bye.answered = true;
    }
  }
  return [...byes.values()];
}

// ---- one formal call --------------------------------------------------------

/**
 * Everything that one formal call has to show after its media ACK.
 *
 * @param seat What the formalHandoff script returned after the call.
 * @param attempt The script's `attempt()`.
 * @param recording The events of createCallSource.
 * @param clip `{ pcm, sha256 }` that the caller was told to say.
 * @param rtp The result of `rtpOf`, and `byes` that of `byesOf`.
 */
export function reportCall({
  first,
  seat,
  attempt,
  recording,
  hashId,
  clip,
  rtp,
  byes,
  remaining,
}) {
  const { late_ai: lateAi, caller_heard: callerHeard } = seat.talk;
  const kept = seat.frames.find(({ type }) => type === "recorded");
  const audio = judgeTwoWay({
    acknowledgedAtMs: recording.find(({ type }) => type === "handoff_media_ack")
      ?.atMs,
    lateAi,
    clip,
    seatTone: SEAT_TONE,
    seatHeard: kept
      ? { pcm: readRecording(kept.path, kept.sha256), sha256: kept.sha256 }
      : { pcm: new Int16Array(), sha256: null },
    callerHeard: callerHeard.map(({ path, sha256 }) => ({
      pcm: readRecording(path, sha256),
      sha256,
    })),
    wire: rtp,
  });
  const bound = bindConnection({
    ...attempt,
    recording,
    hashId,
    packets: audio,
  });
  const hangup = judgeHangup({
    first,
    byes,
    drops: seat.drops,
    callerLeftAtMs: attempt.callerLeftAtMs,
    remaining,
  });
  return {
    passed: audio.passed && bound.reasons.length === 0 && hangup.passed,
    seat: "simulator",
    human_agents: 0,
    voice_api: "stand_in",
    first_to_hang_up: first,
    audio,
    attempt_id_hash: bound.attemptIdHash ?? null,
    connection: bound.connection,
    connection_reasons: bound.reasons,
    hangup: { ...hangup, byes, drops: seat.drops, remaining },
    // All RTP of the call by direction, silence included.
    rtp_packets: Object.fromEntries(
      Object.entries(rtp).map(([leg, packets]) => [leg, packets.length]),
    ),
  };
}
