import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EvidenceError,
  digestBytes,
  hash,
  nat,
  oneOf,
  positive,
  shape,
} from "../evidence/format.mjs";

// Did the caller and the seat hear each other after the formal media ACK? And
// when the formal handoff failed: was that clean, and who heard whom then?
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
/** What the AI says to a caller who is still, or again, with the AI. */
export const AI_TONE = Object.freeze({ hz: 600, ms: 900 });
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

/** Keeps samples the way both UAs do, and names the file by its digest. */
export function keepRecording(directory, name, pcm) {
  const path = join(directory, name);
  const size = pcm.length * 2;
  const file = Buffer.alloc(44 + size);
  file.write("RIFF", 0);
  file.writeUInt32LE(36 + size, 4);
  file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20); // PCM
  file.writeUInt16LE(1, 22); // One channel
  file.writeUInt32LE(RATE, 24);
  file.writeUInt32LE(RATE * 2, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write("data", 36);
  file.writeUInt32LE(size, 40);
  for (const [i, sample] of pcm.entries())
    file.writeInt16LE(sample, 44 + i * 2);
  writeFileSync(path, file, { flag: "wx" });
  return { path, sha256: digestBytes(file) };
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

// ---- a handoff that failed --------------------------------------------------

export const LEG_FIELDS = [...BYE_FIELDS, "sip.CSeq.method"];

/** Each time that the PBX called the seat, from the first INVITE to the end. */
export function seatLegsOf(rows, ports, toRunMs) {
  const legs = new Map();
  for (const [at, source, , method, status, dialog, answers] of rows) {
    const atMs = toRunMs(Number(at) * 1000);
    const fromSeat = Number(source) === ports.seat;
    if (method === "INVITE" && !fromSeat && !legs.has(dialog))
      legs.set(dialog, {
        invitedAtMs: atMs,
        rangAtMs: null,
        answeredAtMs: null,
        endedAtMs: null,
        ended: null,
      });
    const leg = legs.get(dialog);
    if (!leg) continue;
    if (method === "BYE") leg.ended ??= fromSeat ? "seat_bye" : "pbx_bye";
    if (!fromSeat || !status) continue;
    if (status === "180") leg.rangAtMs ??= atMs;
    if (status === "200" && answers === "INVITE") leg.answeredAtMs ??= atMs;
    if (status === "200" && answers === "BYE") leg.endedAtMs ??= atMs;
    if (status === "487") {
      leg.ended ??= "cancelled";
      leg.endedAtMs ??= atMs;
    }
  }
  return [...legs.values()];
}

/** Whether any two of these spans had a moment in common. */
function overlap(spans) {
  const sorted = spans.toSorted((a, b) => a.from - b.from);
  return sorted.some(
    ({ to }, i) =>
      i + 1 < sorted.length && (to ?? Infinity) > sorted[i + 1].from,
  );
}

/** AI audio that was already on its way to the PBX when the takeover began. */
const ON_ITS_WAY_MS = 300;
/** The Worker looks every second, and one look may take three more. */
const WITHDRAWN_WITHIN_S = 5;
const seconds = (from, to) =>
  Number.isFinite(from) && Number.isFinite(to)
    ? Math.round((to - from) / 10) / 100
    : null;

/**
 * Whether a handoff that did not connect was as clean as its path asks for.
 *
 * @param path The path of formalHandoff. Of "second_attempt" this judges the
 * first attempt, and that nothing of it still counted during the second one.
 * @param legs The result of `seatLegsOf`.
 * @param conduct The script's `conduct()`.
 * @param failure What the script returned, with `pcm` read for each recording.
 * @param seatHeard `{ pcm, sha256 }`, or null when the seat never had a call.
 * @param clip `{ pcm, sha256 }` that the caller was told to say to the AI.
 * @param wire The result of `rtpOf`.
 * @param byes The result of `byesOf`.
 * @param remaining `{ channels, bridges }` in the PBX after the call.
 */
export function judgeFailedHandoff({
  path,
  legs,
  conduct,
  failure,
  seatHeard,
  clip,
  wire,
  byes,
  remaining,
}) {
  const reasons = [];
  const need = (condition, reason) => {
    if (!condition && !reasons.includes(reason)) reasons.push(reason);
  };
  const answered = ["relay_lost", "withdrawn_answered"].includes(path);
  const withdrawn = path.startsWith("withdrawn");
  const again = path === "second_attempt";
  const { withdrawal, relayBrokenAtMs } = conduct;
  // A second attempt has a verdict of its own and must not hide the first one.
  const overAtMs = failure.over_at_ms ?? Infinity;
  const reports = conduct.reports.filter(({ atMs }) => atMs < overAtMs);
  const statuses = conduct.statuses.filter(({ atMs }) => atMs < overAtMs);
  const sent = (action) => reports.filter((report) => report.action === action);
  const taken = (action) => sent(action).filter(({ accepted }) => accepted);
  const [leg] = legs;
  const callerTone = (hz, from = -Infinity, to = Infinity) =>
    wire.toCaller.filter(
      ({ atMs, pcm }) => atMs >= from && atMs < to && holdsTone(pcm, hz),
    );

  // One seat at a time, and nobody is left behind.
  need(legs.length === (again ? 2 : 1), "wrong_number_of_seat_legs");
  need(
    !overlap(
      legs.map(({ invitedAtMs, endedAtMs }) => ({
        from: invitedAtMs,
        to: endedAtMs,
      })),
    ) &&
      !overlap(
        conduct.seatChannels.map(({ from_ms, to_ms }) => ({
          from: from_ms,
          to: to_ms,
        })),
      ),
    "more_than_one_seat_leg",
  );
  const { channels = [], bridges = [] } = failure.in_call ?? {};
  const atSeat = channels.filter(({ name }) => name.startsWith("PJSIP/seat-"));
  need(leg?.endedAtMs != null && atSeat.length === 0, "seat_leg_remains");
  need(
    channels.some(({ caller }) => caller) &&
      byes.filter(({ from }) => from === "caller").length === 1 &&
      !byes.some(({ to }) => to === "caller"),
    "caller_did_not_stay",
  );
  // The caller, the caller's own media, and the bridge of these two.
  need(
    channels.length - atSeat.length <= 2 && bridges.length <= 1,
    "relay_or_bridge_remains",
  );
  need(
    remaining.channels === 0 && remaining.bridges === 0,
    "pbx_resources_remain",
  );
  if (answered)
    need(
      leg?.answeredAtMs != null && leg.ended === "pbx_bye",
      "seat_got_no_bye",
    );
  else
    need(
      leg?.rangAtMs != null &&
        leg.answeredAtMs === null &&
        leg.ended === "cancelled",
      "seat_not_withdrawn_while_ringing",
    );

  // No ACK was even asked for, and nobody was told of a connection.
  need(sent("pbx-media-ack").length === 0, "media_ack_after_failure");
  need(
    !statuses.some(({ status }) => status === "connected"),
    "published_as_connected",
  );
  const takenAtMs = taken("pbx-takeover")[0]?.atMs ?? Infinity;
  need(
    statuses.every(
      ({ status, atMs }) => status !== "connecting" || atMs >= takenAtMs,
    ),
    "connecting_before_takeover",
  );
  const [failures, dropped] = [sent("pbx-dial-failure"), sent("pbx-drop")];
  if (withdrawn) {
    need(
      withdrawal?.accepted &&
        !withdrawal.seat_answered_before &&
        !withdrawal.seat_ended_before,
      "not_withdrawn_while_ringing",
    );
    need(taken("pbx-takeover").length === 0, "takeover_after_withdrawal");
    need(
      taken("pbx-dial-failure").length + taken("pbx-drop").length === 0,
      "failure_accepted_after_withdrawal",
    );
    need(statuses.at(-1)?.status === "cancelled", "not_published_as_cancelled");
    // Without an end there is no time either, and "seat_leg_remains" says so.
    need(
      !(seconds(withdrawal?.at_ms, leg?.endedAtMs) > WITHDRAWN_WITHIN_S),
      "seat_rang_on_after_withdrawal",
    );
  } else if (path === "relay_lost") {
    const [prepared] = taken("pbx-completion-prepare");
    const [completed] = taken("pbx-completion");
    need(prepared && completed, "bridge_was_not_prepared");
    need(relayBrokenAtMs >= completed?.atMs, "fault_not_injected");
    need(
      failures.length === 0 &&
        dropped.length === 1 &&
        dropped[0].accepted &&
        dropped[0].reason === "agent",
      "failure_not_reported_once",
    );
  } else {
    need(sent("pbx-takeover").length === 0, "takeover_without_answer");
    need(failures.length > 0, "failure_not_reported");
    need(
      failures.length === 0 ||
        (failures.length === 1 &&
          failures[0].accepted &&
          failures[0].reason === "no_answer" &&
          dropped.length === 0),
      "failure_not_reported_once",
    );
  }

  // What the seat got.
  const toSeat = wire.toSeat.filter(({ atMs }) => atMs < overAtMs);
  const loudAtSeat = (seatHeard ? [...framesOf(seatHeard.pcm)] : []).filter(
    (frame) => rms(frame) >= LOUD_RMS,
  );
  const seatSpoke = wire.fromSeat.some(({ pcm }) =>
    holdsTone(pcm, SEAT_TONE.hz),
  );
  if (answered) {
    // After a withdrawal the seat can lose its call before it says a word.
    need(seatSpoke || withdrawn, "seat_did_not_speak");
    need(
      loudAtSeat.length === 0 && toSeat.every(({ pcm }) => rms(pcm) < LOUD_RMS),
      "seat_heard_somebody",
    );
  } else need(toSeat.length === 0, "seat_got_audio");

  // What the caller got. The seat may never be heard, whatever it said.
  const stretches = [
    ...(failure.caller_heard ?? []),
    ...(failure.with_ai?.caller_heard ?? []),
    ...(failure.with_ai_afterwards?.caller_heard ?? []),
  ];
  const callerHeard = (hz) =>
    callerTone(hz, -Infinity, overAtMs).length * 20 >= TRACE_MS ||
    stretches.some(({ pcm }) => toneMs(pcm, hz) >= TRACE_MS);
  need(!callerHeard(SEAT_TONE.hz), "caller_heard_seat");
  let aiAfterTakeoverMs = null;
  if (path === "relay_lost") {
    const from = taken("pbx-takeover")[0]?.atMs ?? 0;
    // From here on the AI is meant to be heard again.
    const backAtMs = failure.with_ai?.ai_said.requestedAtMs ?? Infinity;
    const said = callerTone(AI_TONE.hz, -Infinity, backAtMs);
    need(
      said.some(({ atMs }) => atMs >= from - ON_ITS_WAY_MS && atMs < from),
      "ai_was_not_speaking",
    );
    aiAfterTakeoverMs = Math.max(
      0,
      Math.round((said.at(-1)?.atMs ?? 0) - from),
    );
    need(aiAfterTakeoverMs <= ON_ITS_WAY_MS, "ai_audio_after_takeover");
    // The AI spoke after the fault and before the seat was given up.
    const late = failure.late_ai;
    need(
      late?.requestedAtMs >= relayBrokenAtMs &&
        late.requestedAtMs <= dropped[0]?.atMs &&
        late.quietUntilMs >= late.requestedAtMs + late.ms,
      "late_ai_not_sent",
    );
    need(!callerHeard(LATE_AI.hz), "caller_heard_late_ai");
    need(
      wire.toCaller.every(
        ({ atMs, pcm }) =>
          atMs < from + ON_ITS_WAY_MS ||
          atMs >= late?.quietUntilMs ||
          rms(pcm) < LOUD_RMS,
      ),
      "sound_in_quiet_window",
    );
  }
  // On every path the caller is with the AI in the end.
  for (const phase of [
    failure.with_ai,
    ...(withdrawn ? [failure.with_ai_afterwards] : []),
  ]) {
    const heard = (phase?.caller_heard ?? []).map(({ pcm }) =>
      toneMs(pcm, AI_TONE.hz),
    );
    const from = phase?.ai_said.requestedAtMs;
    need(
      Math.max(0, ...heard) >= ENOUGH * AI_TONE.ms,
      "caller_did_not_hear_ai",
    );
    need(
      callerTone(AI_TONE.hz, from, from + AI_TONE.ms + 1000).length > 0,
      "no_ai_packets",
    );
  }
  const { share } = failure.with_ai?.ai_heard
    ? findClip(failure.with_ai.ai_heard.pcm, clip.pcm)
    : { share: 0 };
  need(share >= ENOUGH, "ai_did_not_hear_caller");

  if (again) {
    // The events and requests of the first attempt came again while the seat
    // rang for the second one.
    const second = legs[1];
    need(
      failure.late?.at_ms >= second?.invitedAtMs &&
        failure.late.at_ms < (second.answeredAtMs ?? Infinity) &&
        failure.late.replies.length === 2,
      "late_report_not_sent",
    );
    need(
      failure.late?.replies.every(({ status }) => status === 409) &&
        conduct.reports.every(
          ({ action, atMs }) =>
            atMs < overAtMs ||
            action === "pbx-dial-origin" ||
            atMs >= (second?.answeredAtMs ?? Infinity),
        ),
      "late_report_counted",
    );
  }

  return {
    passed: reasons.length === 0,
    reasons,
    seat_legs: legs.map((each) => ({
      ...each,
      rang_seconds: seconds(
        each.rangAtMs,
        each.answeredAtMs ?? each.endedAtMs ?? undefined,
      ),
    })),
    withdrawal_to_leg_end_seconds: withdrawal
      ? seconds(withdrawal.at_ms, leg?.endedAtMs ?? undefined)
      : null,
    broken_relay_to_leg_end_seconds: seconds(
      relayBrokenAtMs ?? undefined,
      leg?.endedAtMs ?? undefined,
    ),
    ai_audio_after_takeover_ms: aiAfterTakeoverMs,
    seat_recording_sha256: seatHeard?.sha256 ?? null,
    caller_recording_sha256: stretches.map(({ sha256 }) => sha256),
    ai_recording_sha256: failure.with_ai?.ai_heard?.sha256 ?? null,
    rtp_packets_to_seat: toSeat.length,
    seat_spoke: seatSpoke,
  };
}

/**
 * Sets what happened beside the words of cases-86.json. `met` says whether the
 * named part of it was so here: a stand-in or an unused layer gives null, and
 * false is a difference to report. No row passes or fails the call, and none
 * says that a case passed.
 *
 * @param verdict The result of `judgeFailedHandoff`.
 * @param effectsOf `(caseId) => expected_effects` of that file.
 * @param connected The report of the second attempt, if there was one.
 */
export function compareWithCases({
  path,
  verdict,
  conduct,
  failure,
  effectsOf,
  connected,
}) {
  const without = (...codes) =>
    !verdict.reasons.some((reason) => codes.includes(reason));
  // Only what was said while the caller was there.
  const statuses = conduct.statuses.filter(
    ({ atMs }) => atMs < (conduct.callerLeftAtMs ?? Infinity),
  );
  const published = statuses.map(({ status }) => status);
  const row = (case_id, effect, part, observed, met) => ({
    case_id,
    effect,
    expected: effectsOf(case_id)[effect],
    part,
    observed,
    met,
  });
  const talks = without(
    "caller_did_not_hear_ai",
    "no_ai_packets",
    "ai_did_not_hear_caller",
  );
  const withAi = `caller hears AI and AI hears caller: ${talks}`;
  const unheard = without("caller_heard_seat", "seat_heard_somebody");
  if (path === "no_answer")
    return [
      row(
        "VA-H01",
        "domain_and_db_receipt",
        "status while the caller waits is queued or ringing",
        `published: ${published.join(" > ")}`,
        published.every((status) => ["queued", "ringing"].includes(status)),
      ),
      row("VA-H01", "media_and_handoff", "all", withAi, talks),
      row("VA-H04", "media_and_handoff", "all", withAi, talks),
    ];
  if (path === "second_attempt") {
    const ackAt = conduct.reports.find(
      ({ action, accepted }) => action === "pbx-media-ack" && accepted,
    );
    const connectedAt = statuses.find(({ status }) => status === "connected");
    return [
      row(
        "VA-H08",
        "tool_and_session",
        "one attempt keeps its lease, and connected follows its media ACK",
        `ACK of attempt ${connected?.bridge_attempt ?? "none"}; published: ${published.join(" > ")}`,
        Boolean(connected?.passed && connectedAt?.atMs >= ackAt?.atMs),
      ),
      row(
        "VA-H08",
        "dialogue_and_audio",
        "both hear each other without AI audio",
        `reasons: ${connected?.audio.reasons.join() || "none"}`,
        connected?.audio.passed ?? false,
      ),
      row(
        "VA-H08",
        "domain_and_db_receipt",
        "none: no database and no agent screen here",
        "not covered",
        null,
      ),
    ];
  }
  if (path === "relay_lost") {
    const after = statuses
      .filter(({ atMs }) => atMs >= conduct.relayBrokenAtMs)
      .map(({ status }) => status);
    const { transmitted, discarded } = failure.late_ai ?? {};
    return [
      row(
        "VA-H07",
        "dialogue_and_audio",
        "the caller is not left in silence: the AI is there again",
        `${withAi}; AI audio during the takeover sent ${transmitted}, dropped ${discarded}`,
        talks,
      ),
      row(
        "VA-H07",
        "dialogue_and_audio",
        "none of the words: the AI is a tone here and explains nothing",
        "not covered",
        null,
      ),
      row(
        "VA-H07",
        "dialogue_and_audio",
        "no overlap of AI and seat, and no claim of a connection",
        `reasons: ${verdict.reasons.join() || "none"}`,
        unheard && without("ai_audio_after_takeover", "published_as_connected"),
      ),
      row(
        "VA-H07",
        "tool_and_session",
        "the status stays unavailable or recovering",
        `published after the fault: ${after.join(" > ") || "no change"}`,
        after.length > 0 &&
          after.every((status) =>
            ["unavailable", "recovering"].includes(status),
          ),
      ),
      row(
        "VA-H07",
        "tool_and_session",
        "not connected, the AI is fenced and the old leg is cleared",
        `leg ended after ${verdict.broken_relay_to_leg_end_seconds} s`,
        without(
          "published_as_connected",
          "caller_heard_late_ai",
          "seat_leg_remains",
          "relay_or_bridge_remains",
        ),
      ),
      row(
        "VA-H07",
        "domain_and_db_receipt",
        "none: no database here",
        "not covered",
        null,
      ),
      row(
        "VA-H07",
        "media_and_handoff",
        "all",
        `caller heard the seat or the seat heard anybody: ${!unheard}`,
        unheard && without("ai_audio_after_takeover", "caller_heard_late_ai"),
      ),
    ];
  }
  const { withdrawal } = conduct;
  const ended = `seat leg ended ${verdict.withdrawal_to_leg_end_seconds} s after the withdrawal`;
  const cleared = without(
    "seat_leg_remains",
    "takeover_after_withdrawal",
    "seat_rang_on_after_withdrawal",
  );
  return [
    row(
      "VA-H05",
      "tool_and_session",
      "none: the stand-in takes the withdrawal, not the API's own queue and lock",
      `queue item was ${withdrawal?.queueStatus} when the caller withdrew`,
      null,
    ),
    row(
      "VA-H05",
      "media_and_handoff",
      "all",
      `${ended}; seat and caller heard each other: ${!unheard}`,
      unheard && cleared,
    ),
    row(
      "VA-H06",
      "media_and_handoff",
      "the withdrawal won, so the seat leg is refused or cleared",
      ended,
      cleared,
    ),
  ];
}

/** Everything that one formal call has to show after its handoff had failed. */
export function reportFailedCall({
  path,
  seat,
  conduct,
  clip,
  rtp,
  byes,
  legs,
  remaining,
  effectsOf,
  connected,
}) {
  const read = (kept) =>
    kept && { ...kept, pcm: readRecording(kept.path, kept.sha256) };
  const phase = (part) =>
    part && {
      ...part,
      ...(part.caller_heard && { caller_heard: part.caller_heard.map(read) }),
      ...(part.ai_heard && { ai_heard: read(part.ai_heard) }),
    };
  const failure = {
    ...phase(seat.failure),
    with_ai: phase(seat.failure.with_ai),
    with_ai_afterwards: phase(seat.failure.with_ai_afterwards),
  };
  // Of two calls, the seat's only recording is that of the second attempt.
  const kept = connected
    ? undefined
    : seat.frames.find(({ type }) => type === "recorded");
  const verdict = judgeFailedHandoff({
    path,
    legs,
    conduct,
    failure,
    seatHeard: kept ? read(kept) : null,
    clip,
    wire: rtp,
    byes,
    remaining,
  });
  return {
    path,
    seat: "simulator",
    human_agents: 0,
    voice_api: "stand_in",
    ...verdict,
    conduct,
    remaining,
    expectations: compareWithCases({
      path,
      verdict,
      conduct,
      failure,
      effectsOf,
      connected,
    }),
  };
}
