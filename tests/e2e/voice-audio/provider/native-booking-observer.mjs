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

const installedByProjection = new WeakMap();
let activeFactoryObserver = null;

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
  if (!isObject(setup)) return setup;
  const projected = {};
  if (Array.isArray(setup.tools)) {
    projected.tools = setup.tools.map((group) => {
      if (!isObject(group) || !Array.isArray(group.functionDeclarations)) {
        return {};
      }
      return {
        functionDeclarations: group.functionDeclarations.map((decl) =>
          isObject(decl)
            ? {
                ...(Object.hasOwn(decl, "name") ? { name: decl.name } : {}),
                ...(Object.hasOwn(decl, "description")
                  ? { description: decl.description }
                  : {}),
                ...(Object.hasOwn(decl, "parametersJsonSchema")
                  ? {
                      parametersJsonSchema: structuredClone(
                        decl.parametersJsonSchema,
                      ),
                    }
                  : {}),
              }
            : decl,
        ),
      };
    });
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
  if (!isObject(fc)) return fc;
  const entry = {
    ...(Object.hasOwn(fc, "id") ? { id: fc.id } : {}),
    ...(Object.hasOwn(fc, "name") ? { name: fc.name } : {}),
  };
  if (fc.name === "respond_to_confirmation" && isObject(fc.args)) {
    const args = {};
    if (Object.hasOwn(fc.args, "proposal_ref")) {
      args.proposal_ref = fc.args.proposal_ref;
    }
    if (Object.hasOwn(fc.args, "decision")) {
      args.decision = fc.args.decision;
    }
    entry.args = args;
  }
  return entry;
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
    if (Object.hasOwn(raw, "setup") && raw.setup) {
      out.setup = projectSetup(raw.setup);
    }
    if (isObject(raw.realtimeInput) && raw.realtimeInput.activityEnd) {
      out.realtimeInput = { activityEnd: {} };
    }
    if (isObject(raw.toolResponse)) {
      out.toolResponse = {
        functionResponses: Array.isArray(raw.toolResponse.functionResponses)
          ? raw.toolResponse.functionResponses.map((r) =>
              isObject(r)
                ? {
                    ...(Object.hasOwn(r, "id") ? { id: r.id } : {}),
                    ...(Object.hasOwn(r, "name") ? { name: r.name } : {}),
                    ...(Object.hasOwn(r, "response")
                      ? { response: structuredClone(r.response) }
                      : {}),
                  }
                : r,
            )
          : raw.toolResponse.functionResponses,
      };
    }
  } else if (phase === "message") {
    if (raw.setupComplete) {
      out.setupComplete = {};
    }
    if (isObject(raw.toolCall)) {
      out.toolCall = {
        functionCalls: Array.isArray(raw.toolCall.functionCalls)
          ? raw.toolCall.functionCalls.map(projectFunctionCall)
          : raw.toolCall.functionCalls,
      };
    }
    if (
      Array.isArray(raw.toolCallCancellation?.ids) &&
      raw.toolCallCancellation.ids.length > 0
    ) {
      out.toolCallCancellation = {
        ids: raw.toolCallCancellation.ids
          .slice(0, maxCancelIds)
          .map((id) => hash(String(id))),
      };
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
  const shim = { createNativeProviderProjection: original };
  extendProjection(shim);
  const extended = shim.createNativeProviderProjection;
  const activeObservers = new Set();

  const dispatcher = (provider, observe, observeSession) => {
    const targets = [];
    if (
      activeFactoryObserver &&
      activeObservers.has(activeFactoryObserver) &&
      activeFactoryObserver.isActive()
    ) {
      targets.push(activeFactoryObserver);
    }
    for (const observer of activeObservers) {
      if (observer.scope === "process" && observer.isActive()) {
        if (!targets.includes(observer)) targets.push(observer);
      }
    }
    if (targets.length === 0) {
      return original(provider, observe, observeSession);
    }

    let connectionSha256 = null;
    let disconnected = false;
    let preOpenFailureRecorded = false;

    const recordAll = (code) => {
      for (const observer of targets) observer.recordFailure(code);
    };

    const wrappedObserve = (event) => {
      try {
        if (event?.event_type === "provider_connected") {
          const id = event.connection_sha256;
          if (!isNonEmptyString(id)) {
            recordAll("missing_connection_digest");
          } else if (connectionSha256 !== null && connectionSha256 !== id) {
            recordAll("conflicting_connection_digest");
          } else {
            connectionSha256 = id;
            for (const observer of targets) observer.registerConnection(id);
          }
        } else if (event?.event_type === "provider_disconnected") {
          disconnected = true;
          const id = event.connection_sha256;
          if (connectionSha256 === null) {
            if (isNonEmptyString(id)) {
              connectionSha256 = id;
              for (const observer of targets) observer.registerConnection(id);
            }
            if (!preOpenFailureRecorded) {
              preOpenFailureRecorded = true;
              recordAll("connection_closed_before_open");
            }
          } else if (id !== connectionSha256) {
            recordAll("mismatched_event_connection");
          }
        } else if (
          connectionSha256 !== null &&
          event?.connection_sha256 !== connectionSha256
        ) {
          recordAll("mismatched_event_connection");
        }
      } catch {
        recordAll("wire_capture_error");
      }
      return observe(event);
    };

    const innerHook = extended(provider, wrappedObserve, observeSession);

    return (phase, data) => {
      if (phase === "sent" || phase === "message") {
        try {
          if (connectionSha256 === null) {
            recordAll("unattributed_wire_frame");
          } else {
            if (disconnected) {
              recordAll("frame_after_disconnect");
            }
            for (const observer of targets) {
              observer.recordWireFrame(connectionSha256, phase, data);
            }
          }
        } catch {
          recordAll("wire_capture_error");
        }
        return innerHook(phase, data);
      }
      const result = innerHook(phase, data);
      if (
        (phase === "close" || phase === "error") &&
        connectionSha256 === null &&
        !preOpenFailureRecorded
      ) {
        preOpenFailureRecorded = true;
        recordAll("connection_closed_before_open");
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
  if (scope !== "factory" && scope !== "process") {
    throw new NativeBookingObserverError("invalid_observer_scope");
  }
  if (transportFactory !== undefined) {
    if (scope !== "factory" || typeof transportFactory !== "function") {
      throw new NativeBookingObserverError("invalid_transport_factory");
    }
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

  const limits = validateLimits(rawLimits);

  let disposed = false;
  let terminatedReason = null;
  let retainedBytes = 0;
  let timer;
  let unsubscribe;
  let state;

  const ownedConnections = new Set();
  const wireByConnection = new Map();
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

  const registerConnection = (connectionSha256) => {
    if (!isActive() || !isNonEmptyString(connectionSha256)) return;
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

  const onEvent = (event) => {
    if (!isActive()) return;
    const id = event?.connection_sha256;
    if (!ownedConnections.has(id)) {
      if (scope === "factory") return;
      recordFailure("unhooked_connection_event");
    }
    if (events.length >= limits.maxEvents) {
      recordFailure("event_limit_exceeded");
      return;
    }
    events.push({ ...event, at_ms: nowMs() });
  };

  const onSession = (session) => {
    if (!isActive()) return;
    const id = session?.connection_sha256;
    if (!ownedConnections.has(id)) {
      if (scope === "factory") return;
      recordFailure("unhooked_connection_session");
    }
    if (sessions.length >= limits.maxSessions) {
      recordFailure("session_limit_exceeded");
      return;
    }
    sessions.push({ ...session, at_ms: nowMs() });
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
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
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
    events.length = 0;
    sessions.length = 0;
    failures.length = 0;
    wireByConnection.clear();
    ownedConnections.clear();
    retainedBytes = 0;
  }

  const handle = {
    scope,
    isActive,
    recordFailure,
    registerConnection,
    recordWireFrame,
  };

  function wrapTransportFactory(baseFactory) {
    if (scope !== "factory" || typeof baseFactory !== "function") {
      throw new NativeBookingObserverError("invalid_transport_factory");
    }
    return (url, headers) => {
      if (!isActive()) return baseFactory(url, headers);
      const previous = activeFactoryObserver;
      activeFactoryObserver = handle;
      try {
        return baseFactory(url, headers);
      } finally {
        activeFactoryObserver = previous;
      }
    };
  }

  if (signal?.aborted) {
    terminatedReason = "observer_aborted";
    disposed = true;
  } else {
    state = getOrInstallProjectionState(projection);
    state.activeObservers.add(handle);
    unsubscribe = transport.subscribeNativeProviderObservation(
      onEvent,
      onSession,
    );
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (terminatedReason === null) terminatedReason = "observer_timed_out";
        dispose();
      }, timeoutMs);
      timer.unref?.();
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

  async function judge(inputs) {
    try {
      assertLiveState();
      if (!isObject(inputs)) {
        throw new NativeBookingObserverError("missing_judge_inputs");
      }
      if (
        Object.hasOwn(inputs, "wire") ||
        Object.hasOwn(inputs, "observation")
      ) {
        throw new NativeBookingObserverError("caller_provenance_not_allowed");
      }
      const hasApiObserver =
        inputs.apiObserver && typeof inputs.apiObserver.readonly === "function";
      const hasObserveApi = typeof inputs.observeApi === "function";
      if (!hasApiObserver && !hasObserveApi) {
        throw new NativeBookingObserverError(
          "missing_independent_api_observer",
        );
      }
      if (typeof inputs.observeSlot !== "function") {
        throw new NativeBookingObserverError("missing_independent_db_observer");
      }
      if (typeof inputs.observeReadback !== "function") {
        throw new NativeBookingObserverError(
          "missing_independent_readback_observer",
        );
      }

      const readback = await inputs.observeReadback({
        voiceSessionId: inputs.voiceSessionId,
      });
      assertLiveState();
      if (!hasValidReadback(readback)) {
        throw new NativeBookingObserverError(
          "missing_independent_readback_observer",
        );
      }

      const apiObserved = hasApiObserver
        ? await inputs.apiObserver.readonly()
        : await inputs.observeApi({ voiceSessionId: inputs.voiceSessionId });
      assertLiveState();
      const { api, exchanges } = normalizeApiObservation(apiObserved);

      const slot = await inputs.observeSlot({
        voiceSessionId: inputs.voiceSessionId,
        armed: readback.armed,
      });
      assertLiveState();
      if (!isObject(slot)) {
        throw new NativeBookingObserverError("missing_independent_db_observer");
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

      const judged = judgeNativeBooking({
        observation,
        approved: inputs.approved,
        buildInstructions: inputs.buildInstructions,
        judgePromptSha256: readback.judgePromptSha256,
        wire,
        exchanges,
        api,
        voiceSessionId: inputs.voiceSessionId,
        armed: readback.armed,
        slot,
        judgment: readback.judgment,
      });

      return Object.freeze({
        version: 1,
        kind: "native_booking_observer_summary",
        provider: inputs.approved.provider,
        liveAuthorized: judged.liveAuthorized,
        livePasses: 0,
        selection: judged.selection,
        openaiProven: false,
        limitations: OBSERVER_LIMITATIONS,
        candidateSha: inputs.approved.candidateSha,
        voiceSessionSha256: hash(inputs.voiceSessionId),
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
      connections: ownedConnections.size,
      events: events.length,
      sessions: sessions.length,
      failures: failures.length,
      sentFrames,
      receivedFrames,
      retainedBytes,
    });
  }

  return Object.freeze({
    scope,
    limits,
    ...(transportFactory !== undefined
      ? { transportFactory: wrapTransportFactory(transportFactory) }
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
