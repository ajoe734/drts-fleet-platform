import { createHash } from "node:crypto";

import { isConversationMediaFault } from "./fault-conversation-media.mjs";
import { isRtpDigest, isRtpFault } from "./fault-media-evidence.mjs";
import { FAULT_KINDS } from "./fault-policy.mjs";

// Turns the playback snapshots executeCase reads into trigger events for
// scheduleFaults. Pure data: no timer, connection or boundary call. The plan
// is only compared with the observations. It never fills in a missing one.

const TYPE = "assistant_audio_started";
const PHASES = ["playing", "completed", "cancelled"];
const id = (value) => typeof value === "string" && value.trim().length > 0;
const nat = (value) => Number.isSafeInteger(value) && value >= 0;

// A playing snapshot shows neither a tool's provider and API correlation nor
// an RTP frame. Name those faults instead of making up their identifiers.
function unsupportedFaults(faults) {
  if (
    !Array.isArray(faults) ||
    !faults.every((kind) => FAULT_KINDS.includes(kind))
  )
    throw new TypeError("invalid_fault_plan");
  return faults
    .filter((kind) => !isConversationMediaFault(kind))
    .map((kind) => ({
      kind,
      reason: isRtpFault(kind)
        ? "rtp_frame_required"
        : "tool_correlation_required",
    }));
}

function connectionsOfCall(connections, callIdHash) {
  const own = [];
  let lastMs = 0;
  for (const row of connections) {
    if (
      !nat(row?.atMs) ||
      !id(row.callIdHash) ||
      !id(row.sessionIdHash) ||
      !nat(row.generation) ||
      !isRtpDigest(row.channelIdHash)
    )
      throw new TypeError("invalid_connection");
    if (row.atMs < lastMs) throw new RangeError("clock_regression");
    lastMs = row.atMs;
    if (row.callIdHash !== callIdHash) continue;
    const previous = own.at(-1);
    if (
      previous?.sessionIdHash === row.sessionIdHash &&
      row.generation < previous.generation
    )
      throw new RangeError("generation_regression");
    own.push(row);
  }
  return own;
}

function connectionMismatch(connection, plan) {
  if (!connection) return "missing_connection";
  if (connection.sessionIdHash !== plan.sessionIdHash)
    return "session_mismatch";
  if (connection.generation !== plan.generation) return "generation_mismatch";
  // The channel pin is optional in scheduleFaults.
  if (
    plan.channelIdHash !== undefined &&
    connection.channelIdHash !== plan.channelIdHash
  )
    return "channel_mismatch";
  return null;
}

function validPlayback(playback, receivedAtMs) {
  const { phase, atMs, startedAtMs, playbackIdHash, playbackGeneration } =
    playback;
  return (
    PHASES.includes(phase) &&
    nat(atMs) &&
    atMs <= receivedAtMs &&
    isRtpDigest(playbackIdHash) &&
    nat(playbackGeneration) &&
    playbackGeneration > 0 &&
    (phase !== "playing" || (nat(startedAtMs) && startedAtMs <= atMs))
  );
}

function startedEvent(connection, playback) {
  const { callIdHash, sessionIdHash, generation, channelIdHash } = connection;
  const { playbackIdHash, playbackGeneration, startedAtMs } = playback;
  return {
    // Leaves out the time and playback generation. If they ever change for
    // one playback, scheduleFaults sees a conflict and not a second event.
    eventId: createHash("sha256")
      .update(
        JSON.stringify([
          TYPE,
          callIdHash,
          sessionIdHash,
          generation,
          channelIdHash,
          playbackIdHash,
        ]),
      )
      .digest("hex"),
    type: TYPE,
    atMs: startedAtMs,
    callIdHash,
    sessionIdHash,
    generation,
    channelIdHash,
    playbackIdHash,
    playbackGeneration,
  };
}

/**
 * Evaluate again as the caller's clock advances, like scheduleFaults.
 *
 * @param plan The plan given to scheduleFaults.
 * @param playbacks Every playback notification of the case, in order, as
 * `{ receivedAtMs, playback }`. `playback` is the unchanged result of
 * `source.currentPlayback` and `receivedAtMs` the run clock at that moment.
 * @param connections Independent observations of the voice connection, in
 * order, as `{ atMs, callIdHash, sessionIdHash, generation, channelIdHash }`.
 * @returns `events` for scheduleFaults, `refused` as `{ index, reason }` for
 * playbacks that cannot trigger, and `unsupported` as `{ kind, reason }`.
 * Malformed or contradictory observations throw.
 */
export function scenarioFaultEvents(plan, { playbacks, connections }, nowMs) {
  if (!Array.isArray(playbacks) || !Array.isArray(connections) || !nat(nowMs))
    throw new TypeError("invalid_scenario_observations");
  const unsupported = unsupportedFaults(plan.faults);
  const own = connectionsOfCall(connections, plan.callIdHash);
  const events = [];
  const refused = [];
  const started = new Map();
  const ended = new Set();
  let latestGeneration = 1;
  let lastReceivedMs = 0;
  let lastObservedMs = 0;
  let lastStart;

  for (const [index, row] of playbacks.entries()) {
    if (!nat(row?.receivedAtMs)) throw new TypeError("invalid_playback");
    const { receivedAtMs, playback } = row;
    if (receivedAtMs < lastReceivedMs) throw new RangeError("clock_regression");
    lastReceivedMs = receivedAtMs;
    // The start time can be long past. Only delivery makes it known.
    if (receivedAtMs > nowMs || playback === null) continue;
    const refuse = (reason) => refused.push({ index, reason });
    if (playback?.callIdHash !== plan.callIdHash) {
      refuse("call_mismatch");
      continue;
    }
    if (!validPlayback(playback, receivedAtMs))
      throw new TypeError("invalid_playback");
    const { phase, atMs, startedAtMs, playbackIdHash, playbackGeneration } =
      playback;
    if (atMs < lastObservedMs) throw new RangeError("clock_regression");
    lastObservedMs = atMs;

    const stale = playbackGeneration < latestGeneration;
    latestGeneration = Math.max(latestGeneration, playbackGeneration);
    if (phase !== "playing") {
      ended.add(playbackIdHash);
      continue;
    }
    const known = started.get(playbackIdHash);
    if (
      known?.startedAtMs === startedAtMs &&
      known.playbackGeneration === playbackGeneration
    )
      continue;
    if (ended.has(playbackIdHash)) {
      refuse("playback_ended");
      continue;
    }
    if (known) throw new Error("conflicting_playback");
    if (stale) {
      refuse("stale_playback_generation");
      continue;
    }
    // An earlier start would change which playback a seed has selected.
    if (startedAtMs < lastStart) throw new RangeError("clock_regression");
    // One caller leg cannot start two playbacks at once.
    if (startedAtMs === lastStart) throw new Error("conflicting_playback");
    lastStart = startedAtMs;
    started.set(playbackIdHash, playback);

    // scheduleFaults only sees the start time. Learning of it after the
    // deadline must not turn a reported timeout into a trigger.
    if (receivedAtMs >= plan.startedAtMs + plan.triggerTimeoutMs) {
      refuse("trigger_deadline_passed");
      continue;
    }
    const connection = own.findLast((row) => row.atMs <= startedAtMs);
    const mismatch = connectionMismatch(connection, plan);
    if (mismatch) refuse(mismatch);
    else events.push(startedEvent(connection, playback));
  }
  return { events, refused, unsupported };
}
