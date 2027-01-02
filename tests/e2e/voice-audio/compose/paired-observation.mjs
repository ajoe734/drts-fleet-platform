import { voice } from "../faults/isolated/provider-peer.mjs";
import { contiguousPlayback, readbackLimitMs } from "./booking-integration.mjs";

// Arrival gaps on the UA side do not establish whether the PBX lost a frame.
const FRAME_US = 20_000;
const FRAME_SAMPLES = 160;
// "missing" says that no finalize_recording item exists. The rest are the
// states that voice.work_item allows. Anything else stays unknown.
const WORK_STATES = Object.freeze([
  "missing",
  "pending",
  "leased",
  "completed",
  "failed",
  "dead_letter",
]);

function identity(value) {
  return (
    typeof value === "string" && value.length > 0 && value.trim() === value
  );
}

function unsigned(value, max) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function pcmu(packet, callId) {
  return (
    (packet.callId === undefined ||
      (identity(callId) && packet.callId === callId)) &&
    (packet.version === undefined || packet.version === 2) &&
    packet.payloadType === 0 &&
    packet.payload instanceof Uint8Array &&
    packet.payload.byteLength === FRAME_SAMPLES &&
    unsigned(packet.ssrc, 0xffffffff) &&
    unsigned(packet.sequenceNumber, 0xffff) &&
    unsigned(packet.timestamp, 0xffffffff) &&
    unsigned(packet.atUs, Number.MAX_SAFE_INTEGER)
  );
}

// readCall has already restricted the packets to one negotiated SIP dialog.
// DTMF, a stream change or an invalid frame breaks adjacency on that side.
function arrivals(call, direction) {
  if (!Array.isArray(call?.packets)) return null;
  let previous,
    seen = false;
  let pairs = 0,
    peakUs = 0,
    gaps = 0,
    emptySlots = 0,
    longest = 0;
  for (const packet of call.packets) {
    if (packet?.direction !== direction) {
      if (packet?.direction !== "caller" && packet?.direction !== "callee")
        previous = undefined;
      continue;
    }
    const before = previous;
    previous = pcmu(packet, call.callId) ? packet : undefined;
    if (!previous) continue;
    seen = true;
    if (
      !before ||
      before.ssrc !== packet.ssrc ||
      ((packet.sequenceNumber - before.sequenceNumber) & 0xffff) !== 1 ||
      (packet.timestamp - before.timestamp) >>> 0 !== FRAME_SAMPLES ||
      packet.atUs < before.atUs
    )
      continue;
    pairs++;
    peakUs = Math.max(peakUs, packet.atUs - before.atUs);
    const empty =
      Math.floor(packet.atUs / FRAME_US) -
      Math.floor(before.atUs / FRAME_US) -
      1;
    if (empty > 0) {
      gaps++;
      emptySlots += empty;
      longest = Math.max(longest, empty);
    }
  }
  if (!seen) return null;
  if (!pairs)
    return { pairs, peakUs: null, gaps: null, emptySlots: null, longest: null };
  return { pairs, peakUs, gaps, emptySlots, longest };
}

function carrierEnds(events, caller, asteriskId, start) {
  if (!Array.isArray(events) || !identity(caller) || !identity(asteriskId))
    return null;
  let count = 0;
  for (const event of events) {
    if (!identity(event?.type)) return null;
    if (event.type !== "StasisEnd") continue;
    const channel = event.channel?.id;
    const pbx = event.asterisk_id;
    if (identity(channel) && channel !== caller) continue;
    if (identity(pbx) && pbx !== asteriskId) continue;
    if (!identity(channel) || !identity(pbx)) return null;
    // An ARI channel id can be reused. Reject explicit evidence of another
    // SIP dialog or lifetime, even when the node and channel ids match.
    if (event.channel.protocol_id != null) {
      if (!identity(start?.protocolId) || !identity(event.channel.protocol_id))
        return null;
      if (event.channel.protocol_id !== start.protocolId) continue;
    }
    if (event.channel.creationtime != null) {
      const created = Date.parse(event.channel.creationtime);
      if (!Number.isFinite(start?.createdAt) || !Number.isFinite(created))
        return null;
      if (created !== start.createdAt) continue;
    }
    if (event.timestamp != null && Number.isFinite(start?.createdAt)) {
      const ended = Date.parse(event.timestamp);
      if (!Number.isFinite(ended)) return null;
      if (ended < start.createdAt) continue;
    }
    count++;
  }
  return count;
}

// Independent diagnostics must never obscure the original failure.
function observe(read) {
  try {
    return read();
  } catch {
    return null;
  }
}

export function pairedObservation(
  call,
  events,
  caller,
  asteriskId,
  snapshot,
  start,
) {
  const flag = (key) =>
    observe(() => {
      const value = snapshot?.[key];
      return typeof value === "boolean" && Object.hasOwn(snapshot, key)
        ? value
        : null;
    });
  return {
    caller: observe(() => arrivals(call, "caller")),
    callee: observe(() => arrivals(call, "callee")),
    sameCarrierEnds: observe(() =>
      carrierEnds(events, caller, asteriskId, start),
    ),
    closureSeen: flag("closureSeen"),
    recordingWork: observe(() => {
      const work = snapshot?.recordingWork;
      return WORK_STATES.includes(work) ? work : null;
    }),
    completed: flag("completed"),
    orderBound: flag("orderBound"),
    evidenceSeen: flag("evidenceSeen"),
  };
}

// Only the original completed dialog can supply this transport interval.
// A marker in RTP does not prove UA playback, authorisation or a DB change.
export function readbackTimeoutObservation(capture, callId, timing) {
  const elapsed = (key) =>
    observe(() => {
      const value = timing?.[key];
      return unsigned(value, readbackLimitMs - 1) && Object.hasOwn(timing, key)
        ? value
        : null;
    });
  return {
    readbackLastToByeUs: observe(() => {
      const call = capture();
      if (
        !identity(callId) ||
        call.callId !== callId ||
        call.afterBye !== 0 ||
        !unsigned(call.byeUs, Number.MAX_SAFE_INTEGER)
      )
        return null;
      const played = contiguousPlayback(
        call.packets.filter(
          (p) => p.direction === "callee" && p.payloadType === 0,
        ),
        voice("readback"),
      );
      if (
        played.length !== timing?.prefixFrames ||
        !played.every((p) => pcmu(p, callId) && p.atUs < call.byeUs)
      )
        return null;
      return call.byeUs - played.at(-1).atUs;
    }),
    speechEndedMs: elapsed("speechEndedMs"),
    ackMs: elapsed("ackMs"),
    awaitingMs: elapsed("awaitingMs"),
  };
}
