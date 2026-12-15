import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// These are observations from the caller, never actions or tool results.
// The scheduling event is deliberately distinct from proof of the fault.
const rules = {
  hangup: [
    "operation_accepted",
    "sip_bye",
    "receipt_reconciled",
    "SIP_SIGNALING",
  ],
  barge_in: [
    "assistant_audio_started",
    "barge_in",
    "audio_resumed",
    "OUTPUT_AUDIO",
  ],
  echo: [
    "assistant_audio_started",
    "echo_observed",
    "audio_resumed",
    "OUTPUT_AUDIO",
  ],
  rtp_loss: ["rtp_frame", "packet_loss", "audio_resumed", "RTP_INGRESS"],
  rtp_jitter: ["rtp_frame", "packet_jitter", "audio_resumed", "RTP_INGRESS"],
  rtp_reorder: ["rtp_frame", "packet_reorder", "audio_resumed", "RTP_INGRESS"],
  provider_disconnect: [
    "receipt_committed",
    "provider_disconnected",
    "session_restored",
    "PROVIDER_AUDIO",
  ],
  api_timeout: [
    "receipt_committed",
    "api_timeout",
    "operation_reconciled",
    "TOOL_EXECUTION",
  ],
  worker_restart: [
    "operation_accepted",
    "worker_stopped",
    "worker_ready",
    "WORKER_SESSION",
  ],
};

export const FAULT_KINDS = Object.freeze(Object.keys(rules));

const id = (value) => typeof value === "string" && value.trim().length > 0;
const nat = (value) => Number.isSafeInteger(value) && value >= 0;
const positive = (value) => nat(value) && value > 0;
const inScope = (event, plan, generation = plan.generation) =>
  event?.callIdHash === plan.callIdHash &&
  event.generation === generation &&
  nat(event.atMs);

function deadline(start, timeout) {
  if (!nat(start) || !positive(timeout) || !nat(start + timeout))
    throw new RangeError("invalid_timeout");
  return start + timeout;
}

// Evaluate a prefix again as the caller's monotonic clock advances. Each
// entry describes one independent probe. No timer, packet or connection I/O.
export function scheduleFaults(plan, events, nowMs) {
  const {
    seed,
    callIdHash,
    generation,
    operationRef,
    faults,
    startedAtMs,
    handoff,
    mediaWindow = 1,
  } = plan;
  if (
    !id(seed) ||
    !id(callIdHash) ||
    !id(operationRef) ||
    !nat(generation) ||
    !nat(nowMs) ||
    nowMs < startedAtMs ||
    !positive(mediaWindow) ||
    !Array.isArray(events) ||
    !Array.isArray(faults) ||
    !faults.length ||
    new Set(faults).size !== faults.length ||
    (handoff !== null &&
      !(
        id(handoff?.handoffId) &&
        positive(handoff.lease) &&
        positive(handoff.mediaAckVersion)
      ))
  )
    throw new TypeError("invalid_fault_plan");

  const triggerDeadlineMs = deadline(startedAtMs, plan.triggerTimeoutMs);
  deadline(
    deadline(triggerDeadlineMs, plan.recoveryTimeoutMs),
    plan.cleanupTimeoutMs,
  );
  const seen = new Map();
  const candidates = new Map();
  let lastMs = 0;
  for (const event of events) {
    if (!nat(event?.atMs) || !id(event.type) || !id(event.eventId))
      throw new TypeError("invalid_event");
    if (event.atMs > nowMs || !inScope(event, plan)) continue;
    if (seen.has(event.eventId)) {
      if (!isDeepStrictEqual(seen.get(event.eventId), event))
        throw new Error("conflicting_event");
      continue;
    }
    if (event.atMs < lastMs) throw new RangeError("clock_regression");
    lastMs = event.atMs;
    seen.set(event.eventId, event);
    if (event.atMs < startedAtMs || event.atMs >= triggerDeadlineMs) continue;
    if (
      ["operation_accepted", "receipt_committed"].includes(event.type) &&
      event.operationRef !== operationRef
    )
      continue;
    if (!candidates.has(event.type)) candidates.set(event.type, []);
    candidates.get(event.type).push(event);
  }

  return faults
    .map((kind) => {
      if (!FAULT_KINDS.includes(kind)) throw new TypeError("unknown_fault");
      const [on] = rules[kind];
      const digest = createHash("sha256")
        .update(JSON.stringify([seed, kind]))
        .digest();
      const window =
        on === "rtp_frame" || on === "assistant_audio_started"
          ? mediaWindow
          : 1;
      const occurrence = 1 + (digest.readUInt32BE(0) % window);
      const event = candidates.get(on)?.[occurrence - 1];
      const recoveryDeadlineMs = event
        ? deadline(event.atMs, plan.recoveryTimeoutMs)
        : null;
      return {
        kind,
        on,
        occurrence,
        callIdHash,
        generation,
        operationRef,
        handoff: handoff && { ...handoff },
        priority: digest.readUInt32BE(4),
        status: event
          ? "triggered"
          : nowMs < triggerDeadlineMs
            ? "waiting"
            : "timeout",
        startedAtMs,
        triggerDeadlineMs,
        triggerId: event?.eventId ?? null,
        triggeredAtMs: event?.atMs ?? null,
        recoveryDeadlineMs,
        cleanupDeadlineMs: deadline(
          recoveryDeadlineMs ?? triggerDeadlineMs,
          plan.cleanupTimeoutMs,
        ),
      };
    })
    .sort(
      (a, b) =>
        (a.triggeredAtMs ?? triggerDeadlineMs) -
          (b.triggeredAtMs ?? triggerDeadlineMs) ||
        a.priority - b.priority ||
        FAULT_KINDS.indexOf(a.kind) - FAULT_KINDS.indexOf(b.kind),
    );
}
