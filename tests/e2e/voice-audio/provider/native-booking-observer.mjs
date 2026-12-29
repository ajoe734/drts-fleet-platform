// Bounded, read-only, fail-closed in-memory observer that attaches to the real
// native-provider-observation projection hook (extended via compose/native-readonly.mjs)
// and hosted-native-websocket observation subscription, captures only minimal
// allowlisted bidirectional frame metadata keyed by each socket's own
// provider_connected connection_sha256, joins independent API/DB/readback
// observers, and invokes judgeNativeBooking.
//
// Offline/synthetic integration surface only: never authorizes live calls,
// never persists raw frames, audio, transcripts, or clientContent, and never
// alters outbound bytes or product behavior.
import { createHash } from "node:crypto";
import { extendProjection } from "../compose/native-readonly.mjs";
import { judgeNativeBooking } from "./native-booking-tools.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = (value) =>
  typeof value === "string" && value.length > 0 && value.trim() === value;
const SHA1_HEX_RE = /^[a-f0-9]{40}$/u;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const MAX_WIRE_ID_CHARS = 256;
const MAX_TOOL_NAME_CHARS = 160;
const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,160}$/u;
const PROPOSAL_REF_RE = /^[A-Za-z0-9_.:-]{1,256}$/u;
const isBoundedWireId = (value) =>
  isNonEmptyString(value) && value.length <= MAX_WIRE_ID_CHARS;

const SESSION_ERROR_CODES = new Map([
  ["voice_native_transport_error", "session_error:voice_native_transport_error"],
  ["voice_tool_proposal_invalid", "session_error:voice_tool_proposal_invalid"],
]);

const KNOWN_JUDGE_ERROR_CODES = new Set([
  "unproven_receipt_projection",
  "openai_transcription_unproven",
  "missing_approval",
  "unverified_api_origin",
  "incomplete_observation",
  "unbounded_connections",
  "native_sequence",
  "session_not_acknowledged",
  "unbound_wire",
  "main_role_unproven",
  "judge_role_unproven",
  "judge_session_unproven",
  "unbound_readback",
  "unbound_decision",
  "cancelled_native_call",
  "unmatched_execution",
  "foreign_native_record",
  "wire_call_unproven",
  "ambiguous_call",
  "missing_wire_result",
  "changed_wire_result",
  "unmatched_api_request",
  "foreign_api_result",
  "unbound_judgment_call",
  "main_call_unbound",
  "unmatched_wire_result",
  "not_a_native_provider",
  "no_native_connection",
  "second_native_connection",
  "endpoint_host_mismatch",
  "protocol_mismatch",
  "region_mismatch",
  "region_source_mismatch",
  "instructions_kind_mismatch",
  "baseline_instructions_sha256_mismatch",
  "tool_schema_sha256_mismatch",
  "model_mismatch",
  "changed_instructions",
  "forced_tool_choice",
  "changed_tools",
]);

function materializePlain(value, maxDepth = 16, depth = 0, seen = new Set()) {
  if (depth > maxDepth) {
    throw new Error("max_depth_exceeded");
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value !== "object") {
    throw new Error("unsupported_value_type");
  }
  if (seen.has(value)) {
    throw new Error("cyclic_value");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const len = value.length;
      const out = new Array(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = materializePlain(value[i], maxDepth, depth + 1, seen);
      }
      return out;
    }
    const out = {};
    for (const key of Object.keys(value)) {
      const prop = materializePlain(value[key], maxDepth, depth + 1, seen);
      Object.defineProperty(out, key, {
        value: prop,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function isAbortSignalLike(value) {
  return (
    isObject(value) &&
    typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function" &&
    typeof value.removeEventListener === "function"
  );
}

function isParentSessionReceiver(value) {
  if (!isObject(value) || value === globalThis) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) return false;
  return (
    value.candidateId === "gemini_live" &&
    typeof value.connect === "function" &&
    typeof value.reconnect === "function" &&
    typeof value.requestConfirmationDecision === "function" &&
    typeof value.submitToolResult === "function" &&
    typeof value.terminate === "function" &&
    typeof value.onEvent === "function" &&
    typeof value.isConnected === "function" &&
    typeof value.getConnectionGeneration === "function" &&
    typeof value.isTerminated === "function"
  );
}

export const DEFAULT_OBSERVER_LIMITS = Object.freeze({
  maxConnections: 4,
  maxFramesPerConnection: 64,
  maxEvents: 256,
  maxSessions: 16,
  maxFrameBytes: 131_072,
  maxTotalBytes: 524_288,
  maxCancelIds: 64,
});

export const OBSERVER_LIMITATIONS = Object.freeze([
  "openai_transcription_unproven",
  "offline_memory_join_only",
  "not_live_provider_proven",
  "no_d2_live_authorization",
]);

export class NativeBookingObserverError extends Error {
  constructor(code) {
    super(code);
    this.name = "NativeBookingObserverError";
    this.code = code;
  }
}

const CLEAR_RAW_FRAME = Symbol("clear_raw_frame");
const installedByProjection = new WeakMap();
let activeFactoryContext = null;

function validateLimits(overrides) {
  if (overrides !== undefined && !isObject(overrides)) {
    throw new NativeBookingObserverError("invalid_observer_limits");
  }
  const merged = { ...DEFAULT_OBSERVER_LIMITS, ...(overrides ?? {}) };
  for (const key of Object.keys(DEFAULT_OBSERVER_LIMITS)) {
    const value = merged[key];
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new NativeBookingObserverError("invalid_observer_limits");
    }
  }
  return Object.freeze(merged);
}

function projectSetup(setup) {
  if (!isObject(setup)) return null;
  const projected = {};
  if (Object.hasOwn(setup, "tools") && setup.tools !== undefined) {
    if (!Array.isArray(setup.tools)) return null;
    const tools = [];
    for (const group of setup.tools) {
      if (!isObject(group) || !Array.isArray(group.functionDeclarations)) {
        tools.push({});
        continue;
      }
      const declarations = [];
      for (const decl of group.functionDeclarations) {
        if (!isObject(decl)) return null;
        const entry = {};
        if (Object.hasOwn(decl, "name") && decl.name !== undefined) {
          if (typeof decl.name !== "string" || decl.name.length > MAX_TOOL_NAME_CHARS) {
            return null;
          }
          entry.name = decl.name;
        }
        if (Object.hasOwn(decl, "description") && decl.description !== undefined) {
          if (typeof decl.description !== "string") return null;
          entry.description = decl.description;
        }
        if (
          Object.hasOwn(decl, "parametersJsonSchema") &&
          decl.parametersJsonSchema !== undefined
        ) {
          if (!isObject(decl.parametersJsonSchema)) return null;
          entry.parametersJsonSchema = structuredClone(
            decl.parametersJsonSchema,
          );
        }
        declarations.push(entry);
      }
      tools.push({ functionDeclarations: declarations });
    }
    projected.tools = tools;
  }
  if (
    isObject(setup.systemInstruction) &&
    Array.isArray(setup.systemInstruction.parts)
  ) {
    projected.systemInstruction = {
      parts: setup.systemInstruction.parts.map((part) =>
        isObject(part) && typeof part.text === "string"
          ? { text: part.text }
          : {},
      ),
    };
  }
  if (
    isObject(setup.realtimeInputConfig) &&
    isObject(setup.realtimeInputConfig.automaticActivityDetection)
  ) {
    projected.realtimeInputConfig = {
      automaticActivityDetection: {
        disabled:
          setup.realtimeInputConfig.automaticActivityDetection.disabled ===
          true,
      },
    };
  }
  if (setup.inputAudioTranscription) {
    projected.inputAudioTranscription = {};
  }
  return projected;
}

function projectFunctionCall(fc) {
  if (!isObject(fc)) return null;
  if (!isBoundedWireId(fc.id)) return null;
  if (typeof fc.name !== "string" || !TOOL_NAME_RE.test(fc.name)) return null;
  if (
    Object.hasOwn(fc, "args") &&
    fc.args !== undefined &&
    fc.args !== null &&
    !isObject(fc.args)
  ) {
    return null;
  }
  const entry = {
    id: fc.id,
    name: fc.name,
  };
  if (fc.name === "respond_to_confirmation" && isObject(fc.args)) {
    const args = {};
    if (
      Object.hasOwn(fc.args, "proposal_ref") &&
      fc.args.proposal_ref !== undefined
    ) {
      if (
        typeof fc.args.proposal_ref !== "string" ||
        !PROPOSAL_REF_RE.test(fc.args.proposal_ref)
      ) {
        return null;
      }
      args.proposal_ref = fc.args.proposal_ref;
    }
    if (Object.hasOwn(fc.args, "decision") && fc.args.decision !== undefined) {
      if (fc.args.decision !== "confirm" && fc.args.decision !== "reject") {
        return null;
      }
      args.decision = fc.args.decision;
    }
    entry.args = args;
  }
  return entry;
}

function projectFunctionResponse(r) {
  if (!isObject(r)) return null;
  if (!isBoundedWireId(r.id)) return null;
  if (typeof r.name !== "string" || !TOOL_NAME_RE.test(r.name)) return null;
  if (!isObject(r.response)) return null;
  return {
    id: r.id,
    name: r.name,
    response: structuredClone(r.response),
  };
}

function projectWireFrame(phase, data, maxCancelIds) {
  if (typeof data !== "string") return { malformed: true, frame: null };
  let raw;
  try {
    raw = JSON.parse(data);
  } catch {
    return { malformed: true, frame: null };
  }
  if (!isObject(raw)) return { malformed: true, frame: null };

  const out = {};
  if (phase === "sent") {
    if (Object.hasOwn(raw, "setup") && raw.setup !== undefined) {
      const setup = projectSetup(raw.setup);
      if (setup === null) return { malformed: true, frame: null };
      out.setup = setup;
    }
    if (isObject(raw.realtimeInput) && raw.realtimeInput.activityEnd) {
      out.realtimeInput = { activityEnd: {} };
    }
    if (Object.hasOwn(raw, "toolResponse") && raw.toolResponse !== undefined) {
      if (
        !isObject(raw.toolResponse) ||
        !Array.isArray(raw.toolResponse.functionResponses)
      ) {
        return { malformed: true, frame: null };
      }
      const functionResponses = [];
      for (const r of raw.toolResponse.functionResponses) {
        const projected = projectFunctionResponse(r);
        if (projected === null) return { malformed: true, frame: null };
        functionResponses.push(projected);
      }
      out.toolResponse = { functionResponses };
    }
  } else if (phase === "message") {
    if (isObject(raw.setupComplete)) {
      out.setupComplete = {};
    }
    if (Object.hasOwn(raw, "toolCall") && raw.toolCall !== undefined) {
      if (
        !isObject(raw.toolCall) ||
        !Array.isArray(raw.toolCall.functionCalls)
      ) {
        return { malformed: true, frame: null };
      }
      const functionCalls = [];
      for (const fc of raw.toolCall.functionCalls) {
        const projected = projectFunctionCall(fc);
        if (projected === null) return { malformed: true, frame: null };
        functionCalls.push(projected);
      }
      out.toolCall = { functionCalls };
    }
    if (
      Object.hasOwn(raw, "toolCallCancellation") &&
      raw.toolCallCancellation !== undefined
    ) {
      if (
        Array.isArray(raw.toolCallCancellation?.ids) &&
        raw.toolCallCancellation.ids.length > 0
      ) {
        out.toolCallCancellation = {
          ids: raw.toolCallCancellation.ids
            .slice(0, maxCancelIds)
            .map((id) =>
              typeof id === "string"
                ? hash(id)
                : hash("malformed_tool_call_cancellation"),
            ),
        };
      } else {
        out.toolCallCancellation = {
          ids: [hash("malformed_tool_call_cancellation")],
        };
      }
    }
    if (isObject(raw.serverContent) && raw.serverContent.interrupted === true) {
      out.serverContent = { interrupted: true };
    }
    if (raw.goAway) {
      out.goAway = {};
    }
  }
  return { malformed: false, frame: Object.keys(out).length > 0 ? out : null };
}

function getOrInstallProjectionState(projection) {
  let state = installedByProjection.get(projection);
  if (state) return state;

  const original = projection.createNativeProviderProjection;
  // Shim before extendProjection so sending CLEAR_RAW_FRAME clears
  // extendProjection's closure-held `text` variable without invoking `original`.
  const shim = {
    createNativeProviderProjection: (provider, observe, observeSession) => {
      const rawHook = original(provider, observe, observeSession);
      return (phase, data) => {
        if (phase === CLEAR_RAW_FRAME) return;
        return rawHook(phase, data);
      };
    },
  };
  extendProjection(shim);
  const extended = shim.createNativeProviderProjection;
  const activeObservers = new Set();

  const dispatcher = (provider, observe, observeSession) => {
    const ctx = activeFactoryContext;
    const target =
      ctx && activeObservers.has(ctx.observer) && ctx.observer.isActive()
        ? ctx.observer
        : null;
    if (!target) {
      return original(provider, observe, observeSession);
    }

    ctx.factoryCall.hookCount += 1;
    const attempt = target.registerAttempt();
    // Hold the observer behind a clearable box so dispose() severs strong
    // references from still-open sockets back to the observer.
    const targetBox = { observer: attempt ? target : null };
    if (attempt) {
      target.registerDetach(() => {
        targetBox.observer = null;
      });
    }

    let connectionSha256 = null;
    let disconnected = false;
    let preOpenFailureRecorded = false;
    let abnormalTerminationRecorded = false;
    let sawMainSessionAck = false;
    let sawConfirmationCallIdSha256 = null;

    const recordFailure = (code) => {
      targetBox.observer?.recordFailure(code);
    };

    const wrappedObserve = (event) => {
      try {
        const active = targetBox.observer;
        if (active && active.isActive()) {
          if (event?.event_type === "provider_connected") {
            const id = event.connection_sha256;
            if (!isNonEmptyString(id)) {
              recordFailure("missing_connection_digest");
            } else if (connectionSha256 !== null && connectionSha256 !== id) {
              recordFailure("conflicting_connection_digest");
            } else {
              connectionSha256 = id;
              active.registerConnection(id, attempt);
            }
          } else if (event?.event_type === "provider_disconnected") {
            disconnected = true;
            const id = event.connection_sha256;
            if (connectionSha256 === null) {
              if (isNonEmptyString(id)) {
                connectionSha256 = id;
                active.registerConnection(id, attempt);
              }
              if (!preOpenFailureRecorded) {
                preOpenFailureRecorded = true;
                recordFailure("connection_closed_before_open");
              }
            } else if (id !== connectionSha256) {
              recordFailure("mismatched_event_connection");
            }
            if (event.termination !== "close" && !abnormalTerminationRecorded) {
              abnormalTerminationRecorded = true;
              active.recordAbnormalTermination(connectionSha256);
            }
          } else if (connectionSha256 === null) {
            recordFailure("event_before_connection_open");
          } else if (event?.connection_sha256 !== connectionSha256) {
            recordFailure("mismatched_event_connection");
          } else if (
            event?.event_type === "arguments_complete" &&
            event.tool_name === "respond_to_confirmation" &&
            isNonEmptyString(event.call_id_sha256)
          ) {
            sawConfirmationCallIdSha256 = event.call_id_sha256;
          }
        }
      } catch {
        recordFailure("wire_capture_error");
      }
      return observe(event);
    };

    const wrappedObserveSession =
      typeof observeSession === "function"
        ? (session) => {
            try {
              const active = targetBox.observer;
              if (
                active &&
                active.isActive() &&
                connectionSha256 !== null &&
                session?.connection_sha256 === connectionSha256 &&
                session?.instructions_kind === "main_dialogue"
              ) {
                sawMainSessionAck = true;
              }
            } catch {
              recordFailure("wire_capture_error");
            }
            return observeSession(session);
          }
        : undefined;

    const innerHook = extended(provider, wrappedObserve, wrappedObserveSession);

    return (phase, data) => {
      const active = targetBox.observer;
      if (phase === "sent" || phase === "message") {
        if (active && active.isActive()) {
          active.flushPendingSyncMatch();
        }
        sawMainSessionAck = false;
        sawConfirmationCallIdSha256 = null;
        try {
          if (active && active.isActive()) {
            if (connectionSha256 === null) {
              recordFailure("unattributed_wire_frame");
            } else {
              if (disconnected) {
                recordFailure("frame_after_disconnect");
              }
              active.recordWireFrame(connectionSha256, phase, data);
            }
          }
        } catch {
          recordFailure("wire_capture_error");
        }
        try {
          return innerHook(phase, data);
        } finally {
          innerHook(CLEAR_RAW_FRAME, undefined);
          if (phase === "message" && connectionSha256 !== null && active && active.isActive()) {
            if (sawMainSessionAck) {
              active.armPendingSyncMatch({
                type: "main_ready",
                connectionSha256,
              });
            } else if (sawConfirmationCallIdSha256 !== null) {
              active.armPendingSyncMatch({
                type: "confirmation_proposal",
                connectionSha256,
                callIdSha256: sawConfirmationCallIdSha256,
              });
            }
          }
          sawMainSessionAck = false;
          sawConfirmationCallIdSha256 = null;
        }
      }
      let result;
      try {
        result = innerHook(phase, data);
      } finally {
        innerHook(CLEAR_RAW_FRAME, undefined);
      }
      if (active && active.isActive() && (phase === "close" || phase === "error")) {
        if (connectionSha256 === null && !preOpenFailureRecorded) {
          preOpenFailureRecorded = true;
          recordFailure("connection_closed_before_open");
        }
        if (phase === "error" && !abnormalTerminationRecorded) {
          abnormalTerminationRecorded = true;
          active.recordAbnormalTermination(connectionSha256);
        }
      }
      return result;
    };
  };

  projection.createNativeProviderProjection = dispatcher;
  state = { original, extended, dispatcher, activeObservers };
  installedByProjection.set(projection, state);
  return state;
}

function releaseProjectionState(projection, state, observer) {
  state.activeObservers.delete(observer);
  if (state.activeObservers.size === 0) {
    if (projection.createNativeProviderProjection === state.dispatcher) {
      projection.createNativeProviderProjection = state.original;
    }
    installedByProjection.delete(projection);
  }
}

function normalizeApiObservation(apiObserved) {
  if (
    apiObserved?.api &&
    typeof apiObserved.api === "object" &&
    Array.isArray(apiObserved.exchanges)
  ) {
    return { api: apiObserved.api, exchanges: apiObserved.exchanges };
  }
  if (
    apiObserved?.sha &&
    typeof apiObserved.sha === "object" &&
    Array.isArray(apiObserved.exchanges)
  ) {
    return {
      api: {
        sha: apiObserved.sha,
        admissions: apiObserved.admissions,
        requests: apiObserved.requests,
        executions: apiObserved.executions,
      },
      exchanges: apiObserved.exchanges,
    };
  }
  throw new NativeBookingObserverError("missing_independent_api_observer");
}

function hasValidReadback(readback) {
  return (
    isObject(readback) &&
    isObject(readback.armed) &&
    isObject(readback.judgment) &&
    isNonEmptyString(readback.judgePromptSha256)
  );
}

/**
 * Create a bounded, read-only in-memory observer bound to the real
 * `native-provider-observation` projection hook and `hosted-native-websocket`
 * observation subscriber, feeding `judgeNativeBooking` without exposing raw
 * frames, audio, transcripts, or altering outbound bytes.
 */
export function createNativeBookingObserver(options = {}) {
  const {
    projection,
    transport,
    scope = "factory",
    transportFactory,
    limits: rawLimits,
    timeoutMs,
    signal,
    nowMs = Date.now,
  } = options;

  if (
    !projection ||
    typeof projection.createNativeProviderProjection !== "function"
  ) {
    throw new NativeBookingObserverError("missing_projection_module");
  }
  if (
    !transport ||
    typeof transport.subscribeNativeProviderObservation !== "function"
  ) {
    throw new NativeBookingObserverError("missing_transport_module");
  }
  if (scope !== "factory") {
    throw new NativeBookingObserverError("invalid_observer_scope");
  }
  if (transportFactory !== undefined && typeof transportFactory !== "function") {
    throw new NativeBookingObserverError("invalid_transport_factory");
  }
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
  ) {
    throw new NativeBookingObserverError("invalid_observer_timeout");
  }
  if (typeof nowMs !== "function") {
    throw new NativeBookingObserverError("invalid_clock");
  }
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new NativeBookingObserverError("invalid_abort_signal");
  }

  const limits = validateLimits(rawLimits);

  let abortSignal = signal;
  let clockFn = nowMs;
  let disposed = false;
  let judging = false;
  let factoryBound = false;
  let signalSubscribed = false;
  let ownerBound = false;
  let ownerSessionRef = null;
  let verifiedMainConnection = null;
  let verifiedJudgeConnection = null;
  let verifiedConfirmationRequestIdSha256 = null;
  let pendingSyncMatch = null;
  let terminatedReason = null;
  let retainedBytes = 0;
  let totalAttempts = 0;
  let timer;
  let unsubscribe;
  let state;

  const ownedConnections = new Set();
  const wireByConnection = new Map();
  const pendingAttempts = new Set();
  const abnormalConnections = new Set();
  const detachCallbacks = new Set();
  const terminationWaiters = new Set();
  const events = [];
  const sessions = [];
  const failures = [];

  const isActive = () => !disposed && terminatedReason === null;

  const recordFailure = (code) => {
    if (!isActive()) return;
    if (failures.length < limits.maxEvents) {
      failures.push(code);
    }
  };

  const registerDetach = (fn) => {
    if (isActive()) detachCallbacks.add(fn);
  };

  const registerAttempt = () => {
    if (!isActive()) return null;
    totalAttempts += 1;
    if (totalAttempts > limits.maxConnections) {
      recordFailure("connection_limit_exceeded");
      return null;
    }
    const token = Symbol("connection_attempt");
    pendingAttempts.add(token);
    return token;
  };

  const recordAbnormalTermination = (connectionSha256) => {
    if (!isActive()) return;
    if (isNonEmptyString(connectionSha256)) {
      if (abnormalConnections.has(connectionSha256)) return;
      abnormalConnections.add(connectionSha256);
    }
    recordFailure("abnormal_connection_termination");
  };

  const registerConnection = (connectionSha256, attemptToken) => {
    if (!isActive() || !isNonEmptyString(connectionSha256)) return;
    if (attemptToken) pendingAttempts.delete(attemptToken);
    if (ownedConnections.has(connectionSha256)) return;
    if (ownedConnections.size >= limits.maxConnections) {
      recordFailure("connection_limit_exceeded");
      return;
    }
    ownedConnections.add(connectionSha256);
    wireByConnection.set(connectionSha256, {
      sent: [],
      received: [],
      overflowed: false,
    });
  };

  const recordWireFrame = (connectionSha256, phase, data) => {
    if (!isActive()) return;
    const rec = wireByConnection.get(connectionSha256);
    if (!rec) {
      recordFailure("unattributed_wire_frame");
      return;
    }
    const { malformed, frame } = projectWireFrame(
      phase,
      data,
      limits.maxCancelIds,
    );
    if (malformed) {
      recordFailure("malformed_wire_frame");
      return;
    }
    if (!frame) return;
    if (rec.overflowed) return;
    if (rec.sent.length + rec.received.length >= limits.maxFramesPerConnection) {
      rec.overflowed = true;
      recordFailure("wire_frame_limit_exceeded");
      return;
    }
    const frameBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
    if (
      frameBytes > limits.maxFrameBytes ||
      retainedBytes + frameBytes > limits.maxTotalBytes
    ) {
      rec.overflowed = true;
      recordFailure("wire_byte_limit_exceeded");
      return;
    }
    retainedBytes += frameBytes;
    if (phase === "sent") rec.sent.push(frame);
    else rec.received.push(frame);
  };

  const readClockMs = () => {
    let atMs;
    try {
      atMs = clockFn();
    } catch {
      // Never read, convert, or retain whatever the clock threw.
      recordFailure("run_clock_threw");
      return null;
    }
    if (!Number.isSafeInteger(atMs) || Object.is(atMs, -0) || atMs < 0) {
      recordFailure("invalid_run_clock_timestamp");
      return null;
    }
    return atMs;
  };

  const onEvent = (event) => {
    try {
      if (!isActive()) return;
      const id = event?.connection_sha256;
      if (!ownedConnections.has(id)) return;
      if (
        event.event_type === "provider_disconnected" &&
        event.termination !== "close"
      ) {
        recordAbnormalTermination(id);
      }
      const atMs = readClockMs();
      if (atMs === null || !isActive() || !ownedConnections.has(id)) return;
      if (events.length >= limits.maxEvents) {
        recordFailure("event_limit_exceeded");
        return;
      }
      events.push({ ...event, at_ms: atMs });
    } catch {
      recordFailure("observation_collection_error");
    }
  };

  const onSession = (session) => {
    try {
      if (!isActive()) return;
      const id = session?.connection_sha256;
      if (!ownedConnections.has(id)) return;
      const atMs = readClockMs();
      if (atMs === null || !isActive() || !ownedConnections.has(id)) return;
      if (sessions.length >= limits.maxSessions) {
        recordFailure("session_limit_exceeded");
        return;
      }
      sessions.push({ ...session, at_ms: atMs });
    } catch {
      recordFailure("observation_collection_error");
    }
  };

  const flushPendingSyncMatch = (expectedToken) => {
    if (!isActive() || !pendingSyncMatch) return;
    if (expectedToken !== undefined && pendingSyncMatch.token !== expectedToken) {
      return;
    }
    const pending = pendingSyncMatch;
    pendingSyncMatch = null;
    if (pending.type === "main_ready") {
      recordFailure("unverified_main_session_binding");
    } else if (pending.type === "confirmation_proposal") {
      recordFailure("unverified_confirmation_session_binding");
    }
  };

  const armPendingSyncMatch = (match) => {
    if (!isActive()) return;
    if (
      match.type === "confirmation_proposal" &&
      verifiedJudgeConnection === match.connectionSha256
    ) {
      return;
    }
    flushPendingSyncMatch();
    const token = Symbol("sync_match");
    pendingSyncMatch = { ...match, token };
    queueMicrotask(() => flushPendingSyncMatch(token));
  };

  const onOwnerSessionEvent = (event) => {
    try {
      if (!isActive() || !isObject(event)) return;
      const { kind } = event;
      if (kind === "error") {
        recordFailure(
          SESSION_ERROR_CODES.get(event.code) ?? "session_error:unknown",
        );
        return;
      }
      if (kind === "ended") {
        if (event.reason === "transport_error") {
          recordFailure("session_ended:transport_error");
        } else if (
          event.reason !== "closed_by_caller" &&
          event.reason !== "closed_by_provider"
        ) {
          recordFailure("session_ended:unknown");
        }
        return;
      }
      if (kind === "reconnected") {
        recordFailure("session_reconnected");
        return;
      }
      if (kind === "session_ready") {
        const owner = ownerSessionRef?.deref();
        const gen = owner?.getConnectionGeneration?.();
        if (gen !== 1) {
          recordFailure("unexpected_session_generation");
          if (pendingSyncMatch?.type === "main_ready") {
            pendingSyncMatch = null;
          }
          return;
        }
        if (pendingSyncMatch?.type === "main_ready") {
          const connId = pendingSyncMatch.connectionSha256;
          pendingSyncMatch = null;
          if (verifiedMainConnection !== null && verifiedMainConnection !== connId) {
            recordFailure("duplicate_main_session_ready");
          } else {
            verifiedMainConnection = connId;
          }
        } else {
          recordFailure("unobserved_session_ready");
        }
        return;
      }
      if (kind === "tool_proposal") {
        if (event.confirmationRequestId !== undefined) {
          const owner = ownerSessionRef?.deref();
          const gen = owner?.getConnectionGeneration?.();
          if (pendingSyncMatch?.type !== "confirmation_proposal") {
            recordFailure("unobserved_confirmation_proposal");
            return;
          }
          const pending = pendingSyncMatch;
          pendingSyncMatch = null;
          const valid =
            gen === 1 &&
            verifiedMainConnection !== null &&
            pending.connectionSha256 !== verifiedMainConnection &&
            isNonEmptyString(event.confirmationRequestId) &&
            event.callId === `confirmation_${event.confirmationRequestId}` &&
            typeof event.itemId === "string" &&
            event.itemId.startsWith("1:") &&
            event.itemId.length > 2 &&
            hash(event.itemId.slice(2)) === pending.callIdSha256 &&
            event.proposal?.name === "respond_to_confirmation" &&
            typeof event.isConfirmationCurrent === "function" &&
            event.isConfirmationCurrent() === true;
          if (valid) {
            verifiedJudgeConnection = pending.connectionSha256;
            verifiedConfirmationRequestIdSha256 = hash(
              event.confirmationRequestId,
            );
          } else {
            recordFailure(
              gen !== 1
                ? "unexpected_session_generation"
                : "unverified_confirmation_session_binding",
            );
          }
          return;
        }
        if (typeof event.callId === "string" && !event.callId.startsWith("1:")) {
          recordFailure("unexpected_session_generation");
        }
      }
    } catch {
      recordFailure("session_observation_error");
    }
  };

  const onAbort = () => {
    if (terminatedReason === null) terminatedReason = "observer_aborted";
    dispose();
  };

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (abortSignal && signalSubscribed) {
      signalSubscribed = false;
      try {
        abortSignal.removeEventListener("abort", onAbort);
      } catch {
        // Ensure cleanup finishes even if signal.removeEventListener throws.
      }
    }
    abortSignal = undefined;
    clockFn = undefined;
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {
        // Ensure cleanup finishes even if unsubscribe throws.
      }
      unsubscribe = undefined;
    }
    if (state) {
      releaseProjectionState(projection, state, handle);
      state = undefined;
    }
    for (const detach of detachCallbacks) detach();
    detachCallbacks.clear();
    ownerBound = false;
    ownerSessionRef = null;
    verifiedMainConnection = null;
    verifiedJudgeConnection = null;
    verifiedConfirmationRequestIdSha256 = null;
    pendingSyncMatch = null;
    events.length = 0;
    sessions.length = 0;
    failures.length = 0;
    wireByConnection.clear();
    ownedConnections.clear();
    pendingAttempts.clear();
    abnormalConnections.clear();
    totalAttempts = 0;
    retainedBytes = 0;
    const err = new NativeBookingObserverError(
      terminatedReason ?? "observer_disposed",
    );
    for (const reject of terminationWaiters) {
      reject(err);
    }
    terminationWaiters.clear();
  }

  const handle = {
    scope,
    isActive,
    recordFailure,
    registerDetach,
    registerAttempt,
    recordAbnormalTermination,
    registerConnection,
    recordWireFrame,
    armPendingSyncMatch,
    flushPendingSyncMatch,
    onOwnerSessionEvent,
  };

  function wrapTransportFactory(baseFactory) {
    if (typeof baseFactory !== "function") {
      throw new NativeBookingObserverError("invalid_transport_factory");
    }
    if (factoryBound) {
      throw new NativeBookingObserverError("transport_factory_already_bound");
    }
    factoryBound = true;
    return function wrappedTransportFactory(...args) {
      if (!isActive()) return Reflect.apply(baseFactory, this, args);
      if (!isParentSessionReceiver(this)) {
        recordFailure("unattributed_parent_session");
      } else if (!ownerBound) {
        let alreadyStarted = false;
        try {
          alreadyStarted =
            this.isConnected() === true ||
            this.getConnectionGeneration() !== undefined ||
            this.isTerminated() === true;
        } catch {
          alreadyStarted = true;
        }
        if (alreadyStarted) {
          recordFailure("mid_session_transport_binding");
        }
        ownerBound = true;
        ownerSessionRef = new WeakRef(this);
        const ownerBox = { observer: handle };
        let unsubSession;
        try {
          unsubSession = this.onEvent((event) => {
            ownerBox.observer?.onOwnerSessionEvent(event);
          });
        } catch {
          recordFailure("session_listener_attach_failed");
        }
        if (typeof unsubSession !== "function") {
          recordFailure("session_listener_attach_failed");
        }
        registerDetach(() => {
          ownerBox.observer = null;
          if (typeof unsubSession === "function") {
            try {
              unsubSession();
            } catch {
              // Ensure dispose completes even if unsubscribe throws.
            }
            unsubSession = undefined;
          }
        });
      } else if (ownerSessionRef?.deref() !== this) {
        recordFailure("cross_session_transport_factory");
        return Reflect.apply(baseFactory, this, args);
      }
      const factoryCall = { hookCount: 0 };
      const previous = activeFactoryContext;
      activeFactoryContext = { observer: handle, factoryCall };
      try {
        const result = Reflect.apply(baseFactory, this, args);
        if (factoryCall.hookCount === 0) {
          recordFailure("unhooked_transport_attempt");
        } else if (factoryCall.hookCount > 1) {
          recordFailure("multiple_hooks_per_transport");
        }
        return result;
      } catch (error) {
        recordFailure("transport_creation_failed");
        throw error;
      } finally {
        activeFactoryContext = previous;
      }
    };
  }

  const wrappedTransportFactory =
    transportFactory !== undefined
      ? wrapTransportFactory(transportFactory)
      : undefined;

  if (signal?.aborted) {
    terminatedReason = "observer_aborted";
    disposed = true;
  } else {
    try {
      state = getOrInstallProjectionState(projection);
      state.activeObservers.add(handle);
      unsubscribe = transport.subscribeNativeProviderObservation(
        onEvent,
        onSession,
      );
      if (abortSignal) {
        abortSignal.addEventListener("abort", onAbort, { once: true });
        signalSubscribed = true;
      }
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (terminatedReason === null) terminatedReason = "observer_timed_out";
          dispose();
        }, timeoutMs);
        timer.unref?.();
      }
    } catch (error) {
      dispose();
      throw error;
    }
  }

  function assertLiveState() {
    if (terminatedReason === "observer_timed_out") {
      throw new NativeBookingObserverError("observer_timed_out");
    }
    if (terminatedReason === "observer_aborted") {
      throw new NativeBookingObserverError("observer_aborted");
    }
    if (disposed) {
      throw new NativeBookingObserverError("observer_disposed");
    }
  }

  async function awaitWhileLive(invoke, failureCode) {
    assertLiveState();
    let onTerminate;
    const terminated = new Promise((_, reject) => {
      onTerminate = reject;
      terminationWaiters.add(reject);
    });
    terminated.catch(() => {});
    try {
      let sourcePromise;
      try {
        sourcePromise = Promise.resolve(invoke());
      } catch {
        assertLiveState();
        throw new NativeBookingObserverError(failureCode);
      }
      const sanitizedSource = sourcePromise.then(
        (value) => value,
        () => {
          assertLiveState();
          throw new NativeBookingObserverError(failureCode);
        },
      );
      // Prevent late unhandled rejections if abort/timeout settles first.
      sanitizedSource.catch(() => {});
      return await Promise.race([sanitizedSource, terminated]);
    } finally {
      terminationWaiters.delete(onTerminate);
    }
  }

  async function judge(inputs) {
    if (judging) {
      throw new NativeBookingObserverError("observer_judge_in_progress");
    }
    judging = true;
    timer?.ref?.();
    try {
      assertLiveState();
      if (!isObject(inputs)) {
        throw new NativeBookingObserverError("missing_judge_inputs");
      }
      let hasApiObserver;
      let apiObserverObj;
      let apiObserverReadonly;
      let hasObserveApi;
      let observeApiFn;
      let observeSlotFn;
      let observeReadbackFn;
      let voiceSessionId;
      let approved;
      let buildInstructions;
      try {
        if (
          Object.hasOwn(inputs, "wire") ||
          Object.hasOwn(inputs, "observation")
        ) {
          throw new NativeBookingObserverError("caller_provenance_not_allowed");
        }
        apiObserverObj = inputs.apiObserver;
        apiObserverReadonly =
          apiObserverObj && typeof apiObserverObj.readonly === "function"
            ? apiObserverObj.readonly
            : undefined;
        hasApiObserver = typeof apiObserverReadonly === "function";
        observeApiFn = inputs.observeApi;
        hasObserveApi = typeof observeApiFn === "function";
        observeSlotFn = inputs.observeSlot;
        observeReadbackFn = inputs.observeReadback;
        voiceSessionId = inputs.voiceSessionId;
        buildInstructions = inputs.buildInstructions;
        approved = materializePlain(inputs.approved);
      } catch (error) {
        if (error instanceof NativeBookingObserverError) throw error;
        throw new NativeBookingObserverError("invalid_judge_inputs");
      }
      if (!hasApiObserver && !hasObserveApi) {
        throw new NativeBookingObserverError(
          "missing_independent_api_observer",
        );
      }
      if (typeof observeSlotFn !== "function") {
        throw new NativeBookingObserverError("missing_independent_db_observer");
      }
      if (typeof observeReadbackFn !== "function") {
        throw new NativeBookingObserverError(
          "missing_independent_readback_observer",
        );
      }

      const rawReadback = await awaitWhileLive(
        () =>
          observeReadbackFn({
            voiceSessionId,
          }),
        "readback_observer_failed",
      );
      assertLiveState();
      let readback;
      try {
        readback = materializePlain(rawReadback);
      } catch {
        throw new NativeBookingObserverError("readback_observer_failed");
      }
      if (!hasValidReadback(readback)) {
        throw new NativeBookingObserverError(
          "missing_independent_readback_observer",
        );
      }

      const rawApiObserved = await awaitWhileLive(
        () =>
          hasApiObserver
            ? apiObserverReadonly.call(apiObserverObj)
            : observeApiFn({ voiceSessionId }),
        "api_observer_failed",
      );
      assertLiveState();
      let apiObserved;
      try {
        apiObserved = materializePlain(rawApiObserved);
      } catch {
        throw new NativeBookingObserverError("api_observer_failed");
      }
      const { api, exchanges } = normalizeApiObservation(apiObserved);

      const rawSlot = await awaitWhileLive(
        () =>
          observeSlotFn({
            voiceSessionId,
            armed: readback.armed,
          }),
        "db_observer_failed",
      );
      assertLiveState();
      let slot;
      try {
        slot = materializePlain(rawSlot);
      } catch {
        throw new NativeBookingObserverError("db_observer_failed");
      }
      if (!isObject(slot)) {
        throw new NativeBookingObserverError("missing_independent_db_observer");
      }

      flushPendingSyncMatch();
      if (pendingAttempts.size > 0) {
        recordFailure("pending_connection_attempt");
      } else if (totalAttempts !== ownedConnections.size) {
        recordFailure("unopened_connection_attempt");
      }

      if (approved?.provider !== "gemini_live") {
        throw new NativeBookingObserverError("openai_transcription_unproven");
      }
      if (!isNonEmptyString(voiceSessionId)) {
        throw new NativeBookingObserverError("invalid_voice_session_id");
      }

      const observation = {
        events: [...events],
        sessions: [...sessions],
        failures: [...failures],
      };
      const wire = [...wireByConnection.entries()].map(
        ([connection_sha256, rec]) => ({
          connection_sha256,
          sent: rec.sent,
          received: rec.received,
        }),
      );

      let judged;
      try {
        judged = judgeNativeBooking({
          observation,
          approved,
          buildInstructions,
          judgePromptSha256: readback.judgePromptSha256,
          wire,
          exchanges,
          api,
          voiceSessionId,
          armed: readback.armed,
          slot,
          judgment: readback.judgment,
        });
      } catch (error) {
        const code =
          error &&
          typeof error === "object" &&
          typeof error.code === "string" &&
          KNOWN_JUDGE_ERROR_CODES.has(error.code)
            ? error.code
            : "judge_evaluation_failed";
        throw new NativeBookingObserverError(code);
      }

      const mainConn = judged.connections.find((c) => c.role === "main")?.sha256;
      const judgeConn = judged.connections.find(
        (c) => c.role === "judge",
      )?.sha256;
      if (
        verifiedMainConnection === null ||
        verifiedJudgeConnection === null ||
        verifiedMainConnection === verifiedJudgeConnection ||
        mainConn !== verifiedMainConnection ||
        judgeConn !== verifiedJudgeConnection ||
        verifiedConfirmationRequestIdSha256 === null ||
        !isNonEmptyString(readback.armed?.requestId) ||
        hash(readback.armed.requestId) !== verifiedConfirmationRequestIdSha256
      ) {
        throw new NativeBookingObserverError("incomplete_observation");
      }

      if (
        !SHA1_HEX_RE.test(approved.candidateSha) ||
        !SHA1_HEX_RE.test(api?.sha?.last_observed_api_sha)
      ) {
        throw new NativeBookingObserverError("unverified_api_origin");
      }
      const voiceSessionSha256 = hash(voiceSessionId);
      if (
        !SHA256_HEX_RE.test(voiceSessionSha256) ||
        !SHA256_HEX_RE.test(readback.judgePromptSha256) ||
        !judged.connections.every((c) => SHA256_HEX_RE.test(c.sha256)) ||
        !judged.calls.every(
          (c) =>
            SHA256_HEX_RE.test(c.call) &&
            SHA256_HEX_RE.test(c.connection) &&
            SHA256_HEX_RE.test(c.output),
        )
      ) {
        throw new NativeBookingObserverError("invalid_summary_digest");
      }

      return Object.freeze({
        version: 1,
        kind: "native_booking_observer_summary",
        provider: approved.provider,
        liveAuthorized: judged.liveAuthorized,
        livePasses: 0,
        selection: judged.selection,
        openaiProven: false,
        limitations: OBSERVER_LIMITATIONS,
        candidateSha: approved.candidateSha,
        voiceSessionSha256,
        judgePromptSha256: readback.judgePromptSha256,
        connections: Object.freeze(
          judged.connections.map((c) =>
            Object.freeze({ role: c.role, sha256: c.sha256 }),
          ),
        ),
        calls: Object.freeze(
          judged.calls.map((c) =>
            Object.freeze({
              role: c.role,
              call: c.call,
              connection: c.connection,
              output: c.output,
              outcome: c.outcome,
            }),
          ),
        ),
        counts: Object.freeze({
          connections: judged.connections.length,
          events: observation.events.length,
          sessions: observation.sessions.length,
          sentFrames: wire.reduce((n, w) => n + w.sent.length, 0),
          receivedFrames: wire.reduce((n, w) => n + w.received.length, 0),
        }),
      });
    } finally {
      judging = false;
      dispose();
    }
  }

  function stats() {
    let sentFrames = 0;
    let receivedFrames = 0;
    for (const rec of wireByConnection.values()) {
      sentFrames += rec.sent.length;
      receivedFrames += rec.received.length;
    }
    return Object.freeze({
      active: isActive(),
      disposed,
      terminatedReason,
      scope,
      attempts: totalAttempts,
      pendingAttempts: pendingAttempts.size,
      connections: ownedConnections.size,
      events: events.length,
      sessions: sessions.length,
      failures: failures.length,
      failureCodes: Object.freeze([...new Set(failures)]),
      sentFrames,
      receivedFrames,
      retainedBytes,
    });
  }

  return Object.freeze({
    scope,
    limits,
    ...(wrappedTransportFactory !== undefined
      ? { transportFactory: wrappedTransportFactory }
      : {}),
    wrapTransportFactory,
    judge,
    stats,
    dispose,
    close: dispose,
  });
}

/**
 * Run an async operation with a managed observer and unconditionally dispose
 * listeners and in-memory buffers on completion or failure.
 */
export async function withNativeBookingObserver(options, run) {
  if (typeof run !== "function") {
    throw new NativeBookingObserverError("missing_observer_callback");
  }
  const observer = createNativeBookingObserver(options);
  try {
    return await run(observer);
  } finally {
    observer.dispose();
  }
}
