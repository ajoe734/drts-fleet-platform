import {
  isPendingOperationAnswer,
  statesFinalResult,
  validateEvidenceEvent,
} from "./offline-contract.mjs";
import { hashOpaqueId } from "./budget-and-privacy.mjs";

const AUDIBLE_RMS_THRESHOLD = 0.01;
const HANDOFF_POLL_MIN_SPAN_MS = 2_000;
// Distinct failure mode: the underlying booking/confirmation PROPOSAL itself
// expired, independent of connection generation.
// Note: non-existent product error codes (STALE_GENERATION /
// VOICE_GENERATION_STALE) were removed in VCS-INTEGRATION-001-DEV-6 because
// apps/, packages/, and infra/ never emit them; stale_generation_rejected
// stays unemitted/fail until the worker exposes a real observation point.
const EXPIRED_PROPOSAL_ERROR_CODES = new Set(["PROPOSAL_EXPIRED"]);
const NON_COMMIT_DECISIONS = new Set(["reject", "correct", "unclear"]);
const NON_COMMIT_STATUSES = new Set(["rejected", "corrected", "unclear"]);
// The two tools whose request names a proposal_ref, so their
// proposal_ref_sha256 values can be compared with each other.
const CONFIRMATION_TOOLS = new Set([
  "present_confirmation",
  "respond_to_confirmation",
]);
const HEX_DIGEST_RE = /^[0-9a-f]{64}$/;
const isHexDigest = (value) =>
  typeof value === "string" && HEX_DIGEST_RE.test(value);
// native-provider-observation.ts's emit() always stamps the connection's
// own fixed `provider` on every wire row -- these four are the ONLY wire
// event types validateEvidenceEvent's public EVENT_TYPES allowlist also
// recognizes (argument_delta/arguments_complete/tool_result_sent carry a
// call_id_sha256 worth projecting via correlation_sha256;
// provider_disconnected projects via its connection_sha256). This is a
// SEPARATE projection from `evaluationEvents` (full wire fidelity, never
// written to timeline.json) -- never reuses `recordEvent`, which would
// double-push the same row into evaluationEvents.
const ALLOWLISTED_WIRE_TIMELINE_TYPES = new Set([
  "argument_delta",
  "arguments_complete",
  "tool_result_sent",
  "provider_disconnected",
]);

/**
 * The stages one inbound call passes before its media is connected, in the
 * order the worker runs them: stasis-call-controller.ts's handleStasisStart
 * admits the call, answers and bridges the carrier channel, then creates the
 * ExternalMedia channel, whose connection id makes pbx-gateway.ts dial the
 * media WebSocket.
 */
export const MEDIA_ATTACH_STAGES = Object.freeze([
  "inbound_call",
  "admission",
  "bridge",
  "external_media",
  "media_websocket",
]);

function hashOrUndefined(id) {
  return typeof id === "string" && id.length > 0 ? hashOpaqueId(id) : undefined;
}

/**
 * Per-case record of which media-attach stages were seen. Ownership comes from
 * the call's own ids (carrier channel -> admitted session -> bridge and media
 * connection), never from which case is active when an observation arrives: a
 * late one belongs to the call it names. One that names no known call marks
 * the stage "unknown" for every call presented so far.
 */
function createMediaAttachTracker() {
  const cases = new Map();
  // null marks an id claimed by two cases, which can no longer name either.
  const ownerByIdHash = new Map();

  function ensure(caseId) {
    let attach = cases.get(caseId);
    if (!attach) {
      attach = {
        presented: false,
        ended: false,
        stages: Object.fromEntries(
          MEDIA_ATTACH_STAGES.map((stage) => [
            stage,
            { observation: "not_observed", after_case_end: false },
          ]),
        ),
        admission_outcome: null,
        admission_status_code: null,
        admission_error_code: null,
        ari_refusals: {
          unauthorized: "not_observed",
          unsupported_route: "not_observed",
        },
        failure_code: null,
      };
      cases.set(caseId, attach);
    }
    return attach;
  }

  function bind(owner, ...idHashes) {
    for (const idHash of idHashes) {
      if (!idHash) continue;
      const known = ownerByIdHash.get(idHash);
      ownerByIdHash.set(
        idHash,
        known === undefined || known === owner ? owner : null,
      );
    }
  }

  function ownerOf(...idHashes) {
    const owners = new Set(
      idHashes
        .filter((idHash) => idHash && ownerByIdHash.has(idHash))
        .map((idHash) => ownerByIdHash.get(idHash)),
    );
    return owners.size === 1 ? [...owners][0] : null;
  }

  function presentedCases() {
    return [...cases.values()].filter((attach) => attach.presented);
  }

  function markStage(stage, owner) {
    if (!owner) {
      for (const { stages } of presentedCases()) {
        if (stages[stage].observation === "not_observed") {
          stages[stage].observation = "unknown";
        }
      }
      return;
    }
    const attach = ensure(owner);
    if (attach.stages[stage].observation === "observed") return;
    attach.stages[stage] = {
      observation: "observed",
      after_case_end: attach.ended,
    };
  }

  return {
    ensure,
    ownerOf,

    onAdmissionRequest(reqMeta) {
      const owner = ownerOf(reqMeta.provider_call_sha256);
      markStage("admission", owner);
      if (owner) ensure(owner).admission_outcome ??= "no_response_observed";
    },

    onAdmissionResult(obs) {
      const owner = ownerOf(obs.provider_call_sha256);
      markStage("admission", owner);
      if (!owner) return;
      const attach = ensure(owner);
      if (attach.admission_outcome === "accepted") return;
      const accepted = obs.status_code >= 200 && obs.status_code < 300;
      attach.admission_outcome =
        obs.admission_failure ?? (accepted ? "accepted" : "http_error");
      attach.admission_status_code =
        obs.status_code ?? obs.upstream_status_code ?? null;
      attach.admission_error_code = obs.error_code ?? null;
      if (accepted) bind(owner, obs.admitted_session_sha256);
    },

    onAriObservation(obs, activeCaseId) {
      const channel = hashOrUndefined(obs.channel_id);
      const connection = hashOrUndefined(obs.connection_id);
      if (obs.kind === "carrier_stasis_start") {
        if (!activeCaseId) return;
        bind(activeCaseId, channel);
        ensure(activeCaseId).presented = true;
        if (obs.delivered) markStage("inbound_call", activeCaseId);
      } else if (obs.kind === "ari_bridge_add_channel") {
        const bridge = hashOrUndefined(obs.bridge_id);
        const owner = ownerOf(channel, bridge);
        markStage("bridge", owner);
        if (owner) bind(owner, bridge);
      } else if (obs.kind === "ari_external_media_created") {
        const owner = ownerOf(hashOrUndefined(obs.session_id));
        markStage("external_media", owner);
        if (owner) bind(owner, channel, connection);
      } else if (obs.kind === "external_media_ws_connected") {
        markStage("media_websocket", ownerOf(connection));
      } else if (obs.kind === "ari_request_refused") {
        const owner = ownerOf(hashOrUndefined(obs.resource_id));
        if (owner) {
          ensure(owner).ari_refusals[obs.category] = "observed";
          return;
        }
        for (const { ari_refusals } of presentedCases()) {
          if (ari_refusals[obs.category] === "not_observed") {
            ari_refusals[obs.category] = "unknown";
          }
        }
      }
    },

    getState: () => structuredClone(Object.fromEntries(cases)),
  };
}

function sameJobIdentity(a, b) {
  if (!a || !b) return false;
  const taskMatch =
    isHexDigest(a.taskHash) && isHexDigest(b.taskHash)
      ? a.taskHash === b.taskHash
      : null;
  const opMatch =
    isHexDigest(a.operationHash) && isHexDigest(b.operationHash)
      ? a.operationHash === b.operationHash
      : null;
  if (taskMatch === false || opMatch === false) return false;
  return taskMatch === true || opMatch === true;
}

function getOperationHash(obs) {
  if (isHexDigest(obs.operation_ref_sha256)) return obs.operation_ref_sha256;
  if (isHexDigest(obs.receipt_sha256)) return obs.receipt_sha256;
  return null;
}

function isConfirmedCommit(obs, preparedOperations) {
  if (
    obs.tool_name !== "respond_to_confirmation" ||
    obs.outcome !== "ok" ||
    obs.error_code ||
    obs.has_receipt !== true
  ) {
    return false;
  }
  if (
    NON_COMMIT_DECISIONS.has(obs.confirmation_decision) ||
    NON_COMMIT_STATUSES.has(obs.decision_status)
  ) {
    return false;
  }
  const opHash = getOperationHash(obs);
  return opHash !== null && preparedOperations.has(opHash);
}

/**
 * Pure, socket-free translator bridging genuine worker/API/ARI boundary
 * observations into allowlisted D2 timeline events (`validateEvidenceEvent`)
 * and case-tagged API observations.
 *
 * Honesty & fail-closed invariants:
 * - Never fabricates tool calls, `provider_turn_sha256`, `operation_accepted`,
 *   `provider_disconnected`, or `session_reconnected`.
 * - For VA-R03, NEVER fabricates `arguments_complete` or `tool_result_sent`
 *   from post-tool audio; `same-turn-results.mjs` remains strictly fail-closed
 *   (`not_run`) unless genuine provider-wire turn/call-id evidence exists.
 * - For VA-A02, emits `provider_setup_acknowledged` only once genuine provider
 *   activity (real tool execution or non-silent outbound audio) arrives on an
 *   opened unmodified-worker session (`GeminiLiveDuplexSession` strictly gates
 *   both on `setupComplete`).
 * - For VA-A04, emits `tool_result_sent` only when non-silent provider audio
 *   arrives AFTER a 2xx `tool_execution` response, and `handoff_event_observed`
 *   only when real `/handoffs` traffic or periodic `attachPbxHandoffWorker`
 *   `GET /callcenter/voice/sessions/:id` polling (>=2 polls spanning >=2s) is
 *   observed after `session_opened`.
 * - For VA-R05, records each of `operation_accepted`, `caller_interrupted`,
 *   `output_fenced` (real `FLUSH_MEDIA`, except the one that only starts a
 *   confirmation readback) and `terminal_receipt_observed` once,
 *   when it happens and with the ids it really carried. The receipt is the
 *   first answer that states the accepted operation's final result, whatever
 *   that answer's outcome and even when it is too early to count:
 *   scenario-evaluator.mjs judges the order, and skipping an early one here
 *   would let a later repeat of it pass as the late one.
 */
export function createLiveObservationBridge({
  startedAtMs = Date.now(),
  now = () => Date.now(),
  // The real run's expected wire-level provider name ("openai" or
  // "gemini_vertex" -- see hosted-native-websocket.ts's
  // HostedNativeVoiceTarget), supplied by job-runner.mjs from the same
  // VOICE_NATIVE_PROVIDER the candidate worker was actually started with.
  // `null` (tests that never assert cross-provider contamination) disables
  // this check -- it never rejects on a mismatch it was not told to expect.
  expectedWireProvider = null,
} = {}) {
  const timeline = [];
  const apiObservations = [];
  // Every event scenario-evaluator.mjs/same-turn-results.mjs ever see, in
  // TRUE chronological (call) order -- both the validated/allowlist-stripped
  // `timeline` entries AND the raw provider-wire entries. Array POSITION is
  // itself an ordering signal those evaluators rely on (see
  // scenario-evaluator.mjs's `violatesOrder`), so this must never be
  // reconstructed by concatenating `timeline` and the wire-only events as
  // two separate blocks after the fact -- that would silently destroy the
  // real interleaving between e.g. a wire `arguments_complete` and the
  // bridge's own `tool_dispatched` marker for the SAME call. Never written
  // to timeline.json; job-runner.mjs reads this (not `timeline`) as the
  // `events` input to evaluateAllCases.
  const evaluationEvents = [];
  const mediaAudioSummaries = {};
  const caseState = new Map();
  // Binds each real connection_sha256 to the case whose beginCase() was
  // active when that connection's OWN provider_connected was observed --
  // set exactly once per connection, at open time, and never reassigned.
  // A later wire event (notably a delayed provider_disconnected delivered
  // asynchronously over IPC after endCase() moved activeCaseId to a
  // DIFFERENT case) is attributed to the case that actually opened the
  // connection, never to whichever case merely happens to be active when
  // it arrives.
  const connectionCaseId = new Map();
  // media connection -> the voice session the worker created it for, both
  // hashed. The ExternalMedia request is the one observation naming both.
  // null marks a connection claimed by two sessions.
  const mediaSessionByConnection = new Map();
  // Kept apart from `timeline`: job-runner.mjs hands it to the evaluator
  // through getState(), and it never reaches timeline.json.
  const mediaAttach = createMediaAttachTracker();
  let activeCaseId = null;
  let workerStarted = false;
  let firstFormalSessionConnectionHash = null;

  function elapsedMs() {
    const raw = Math.round(now() - startedAtMs);
    if (!Number.isFinite(raw) || raw < 0) return 0;
    return Math.min(raw, 15 * 60 * 1000);
  }

  function recordEvent(rawEvent) {
    const validated = validateEvidenceEvent({
      ...rawEvent,
      elapsed_ms:
        rawEvent.elapsed_ms !== undefined ? rawEvent.elapsed_ms : elapsedMs(),
    });
    timeline.push(validated);
    evaluationEvents.push(validated);
    return validated;
  }

  /** True only when the row names a session other than the one on the line. */
  function isOfOtherSession(state, { session_sha256: session }) {
    const own = mediaSessionByConnection.get(state.sessionConnectionHash);
    return Boolean(own && session && session !== own);
  }

  /** Event ids of a media connection: itself, and the session it serves. */
  function mediaBinding(connectionId) {
    if (!connectionId) return {};
    const connection = hashOpaqueId(connectionId);
    const session = mediaSessionByConnection.get(connection);
    return {
      correlation_sha256: connection,
      ...(session ? { session_sha256: session } : {}),
    };
  }

  /** For the evaluator only. Nothing that comes later takes it back. */
  function recordOutputNotFenced(state) {
    if (state.outputNotFenced) return;
    state.outputNotFenced = true;
    evaluationEvents.push({
      case_id: state.caseId,
      event_type: "output_not_fenced",
      elapsed_ms: elapsedMs(),
    });
  }

  function recordOperationEvent(eventType, obs, operationRefHash) {
    recordEvent({
      case_id: obs.case_id,
      event_type: eventType,
      ...(isHexDigest(obs.call_id_sha256)
        ? { correlation_sha256: obs.call_id_sha256 }
        : {}),
      ...(isHexDigest(obs.session_sha256)
        ? { session_sha256: obs.session_sha256 }
        : {}),
      ...(isHexDigest(operationRefHash)
        ? { operation_ref_sha256: operationRefHash }
        : {}),
    });
  }

  function ensureCase(caseId) {
    let state = caseState.get(caseId);
    if (!state) {
      state = {
        caseId,
        workerStartedEmitted: false,
        sessionOpened: false,
        sessionConnectionHash: null,
        setupAckEmitted: false,
        lastToolCompletedAtMs: null,
        lastToolCallIdHash: null,
        toolResultSentEmitted: false,
        sessionReadPolls: [],
        handoffObservedEmitted: false,
        // The answer that left the operation open, once one was seen.
        acceptedOperation: null,
        callerInterruptedObserved: false,
        // What the caller interrupted was heard to its end.
        interruptedOutputOver: false,
        // The caller has said all of what they interrupted with.
        interruptionOver: false,
        outputFencedEmitted: false,
        // Digests of what was played before the output was dropped.
        oldOutput: new Set(),
        // How often this call's queued output was dropped.
        flushes: 0,
        // The provider's responses seen so far on the conversation.
        knownResponses: new Set(),
        // The provider began to answer what the caller interrupted with.
        interruptionAnswered: false,
        outputNotFenced: false,
        // A confirmation readback was asked for and has not flushed yet.
        readbackFlushExpected: false,
        // "given" once the API gave out its text, and "playing" from the flush
        // that makes room for it until it ends or is dropped.
        readback: null,
        terminalReceiptEmitted: false,
        snapshotLoadedEmitted: false,
        proposalRevalidatedEmitted: false,
        expiredProposalRejectedEmitted: false,
        expiredJob: null,
        proposalToJob: new Map(),
        repreparedProposals: new Map(),
        committedTasks: new Set(),
        committedOperations: new Set(),
        providerConnectCount: 0,
        providerDisconnectedOnce: false,
        reconnectEmitted: false,
        hungUp: false,
        // The open connection the conversation runs on, and every connection
        // opened beside one.
        conversationConnection: null,
        sideConnections: new Set(),
        // Every one of them, and whether it is open.
        providerConnections: new Map(),
        // The call ended before the worker had connected again.
        endedWhileLost: false,
        preparedOperations: new Set(),
        committedProposals: new Set(),
        disconnectPreconditionMet: false,
        disconnectTargetTaken: false,
        // Every real connection_sha256 this case has genuinely seen its OWN
        // provider_connected for -- a Set, not a single "last" value, so a
        // THIRD (or later) connection re-observing an EARLIER one's id
        // (never possible on the real wire, but never trusted either) is
        // still recognized as already-seen rather than compared only
        // against the single most recent connection.
        seenProviderConnections: new Set(),
      };
      caseState.set(caseId, state);
    }
    return state;
  }

  return {
    onWorkerStarted({ selectedCases = [], negativeConfigCheck = null } = {}) {
      workerStarted = true;
      if (
        negativeConfigCheck?.ok === true &&
        negativeConfigCheck?.ready_status_code === 503 &&
        selectedCases.includes("VA-A04")
      ) {
        recordEvent({
          case_id: "VA-A04",
          event_type: "configuration_rejected",
        });
      }
    },

    beginCase(caseId) {
      activeCaseId = caseId;
      mediaAttach.ensure(caseId);
      const state = ensureCase(caseId);
      if (workerStarted && !state.workerStartedEmitted) {
        state.workerStartedEmitted = true;
        recordEvent({
          case_id: caseId,
          event_type: "worker_started",
        });
      }
    },

    endCase(caseId) {
      mediaAttach.ensure(caseId).ended = true;
      if (activeCaseId === caseId) {
        activeCaseId = null;
      }
    },

    onMediaConnected({ caseId, connectionId }) {
      const targetCaseId = caseId ?? activeCaseId;
      if (!targetCaseId || !connectionId) return;
      const state = ensureCase(targetCaseId);
      const connHash = hashOpaqueId(connectionId);
      state.sessionOpened = true;
      state.sessionConnectionHash = connHash;
      if (!firstFormalSessionConnectionHash) {
        firstFormalSessionConnectionHash = connHash;
      }
      recordEvent({
        case_id: targetCaseId,
        event_type: "session_opened",
        correlation_sha256: connHash,
        generation: 1,
      });
    },

    /** True only when the leg provably belongs to a call of another case. */
    isMediaOfAnotherCase(caseId, connectionId) {
      const owner = mediaAttach.ownerOf(hashOrUndefined(connectionId));
      return owner !== null && owner !== caseId;
    },

    onCaseFailure({ caseId, code }) {
      const attach = mediaAttach.ensure(caseId);
      attach.failure_code = code;
      attach.ended = true;
    },

    onApiRequest(reqMeta) {
      if (reqMeta?.kind === "pbx_admission") {
        mediaAttach.onAdmissionRequest(reqMeta);
      }
      const targetCaseId = reqMeta?.case_id ?? activeCaseId;
      if (!targetCaseId) return;
      const state = ensureCase(targetCaseId);
      if (reqMeta.kind === "capability_issue") {
        if (reqMeta.session_sha256) {
          // Pair this capability issuance with the most recent unpaired
          // session_read for the same session (createNativeToolCallExecutor
          // always calls GET /sessions/:id immediately before POST /capabilities).
          for (let i = state.sessionReadPolls.length - 1; i >= 0; i -= 1) {
            const poll = state.sessionReadPolls[i];
            if (
              poll.sessionHash === reqMeta.session_sha256 &&
              !poll.pairedWithCapability
            ) {
              poll.pairedWithCapability = true;
              break;
            }
          }
        }
        return;
      }
      // The worker reports that it has played the readback, or the provider asks
      // for the next thing.
      if (
        ["confirmation_readback", "tool_execution"].includes(reqMeta.kind) &&
        !isOfOtherSession(state, reqMeta)
      ) {
        state.readback = null;
      }
      if (reqMeta.kind === "tool_execution") {
        if (state.sessionOpened && !state.setupAckEmitted) {
          state.setupAckEmitted = true;
          recordEvent({
            case_id: targetCaseId,
            event_type: "provider_setup_acknowledged",
            ...(state.sessionConnectionHash
              ? { correlation_sha256: state.sessionConnectionHash }
              : {}),
            generation: reqMeta.generation ?? 1,
          });
        }
        if (
          reqMeta.tool_name === "present_confirmation" &&
          !isOfOtherSession(state, reqMeta)
        ) {
          state.readbackFlushExpected = true;
        }
        const corr = reqMeta.call_id_sha256 ?? reqMeta.session_sha256;
        recordEvent({
          case_id: targetCaseId,
          event_type: "tool_dispatched",
          ...(corr ? { correlation_sha256: corr } : {}),
          ...(reqMeta.generation !== undefined
            ? { generation: reqMeta.generation }
            : {}),
        });
      }
    },

    onApiObservation(obs) {
      if (!obs || typeof obs !== "object") return;
      if (obs.kind === "pbx_admission") mediaAttach.onAdmissionResult(obs);
      const targetCaseId = obs.case_id ?? activeCaseId;
      const taggedObs =
        targetCaseId && !obs.case_id ? { ...obs, case_id: targetCaseId } : obs;
      apiObservations.push(taggedObs);
      if (!targetCaseId) return;
      const state = ensureCase(targetCaseId);
      const currentMs = now();
      const is2xx =
        typeof taggedObs.status_code === "number" &&
        taggedObs.status_code >= 200 &&
        taggedObs.status_code < 300;

      if (taggedObs.kind === "tool_execution") {
        const corr =
          taggedObs.call_id_sha256 ??
          taggedObs.receipt_sha256 ??
          taggedObs.session_sha256;
        recordEvent({
          case_id: targetCaseId,
          event_type: "api_response_received",
          ...(corr ? { correlation_sha256: corr } : {}),
          ...(taggedObs.generation !== undefined
            ? { generation: taggedObs.generation }
            : {}),
        });
        if (
          taggedObs.tool_name === "present_confirmation" &&
          !(is2xx && taggedObs.outcome === "ok") &&
          !isOfOtherSession(state, taggedObs)
        ) {
          // Nothing is read aloud, so no flush comes for it.
          state.readbackFlushExpected = false;
        }
        if (
          taggedObs.tool_name === "present_confirmation" &&
          is2xx &&
          taggedObs.outcome === "ok" &&
          !isOfOtherSession(state, taggedObs)
        ) {
          state.readback = "given";
        }

        // VoiceBookingController.executeToolCall returns HTTP 201 for every
        // VoiceToolExecutionResult, including outcome:"rejected", so
        // PROPOSAL_EXPIRED must be recognized from error_code alone before the
        // 2xx success branch. Non-existent stale-generation codes
        // (STALE_GENERATION / VOICE_GENERATION_STALE) are intentionally NOT
        // recognized here.
        const isExpiredProposalRejection =
          targetCaseId === "VA-R06" &&
          typeof taggedObs.error_code === "string" &&
          EXPIRED_PROPOSAL_ERROR_CODES.has(taggedObs.error_code);

        if (isExpiredProposalRejection) {
          const propHash = isHexDigest(taggedObs.proposal_ref_sha256)
            ? taggedObs.proposal_ref_sha256
            : null;
          const knownJob = propHash ? state.proposalToJob.get(propHash) : null;
          const taskHash =
            knownJob?.taskHash ??
            (isHexDigest(taggedObs.task_ref_sha256)
              ? taggedObs.task_ref_sha256
              : null);
          const opHash =
            knownJob?.operationHash ??
            (isHexDigest(taggedObs.operation_ref_sha256)
              ? taggedObs.operation_ref_sha256
              : null);
          // The API gives a repeated answer to a committed proposal this same
          // code, so the expired one must be a different, uncommitted job.
          const notCommitted =
            propHash !== null &&
            !state.committedProposals.has(propHash) &&
            (!taskHash || !state.committedTasks.has(taskHash)) &&
            (!opHash || !state.committedOperations.has(opHash));
          if (
            CONFIRMATION_TOOLS.has(taggedObs.tool_name) &&
            state.committedProposals.size > 0 &&
            notCommitted
          ) {
            state.disconnectPreconditionMet = true;
            if (!state.expiredProposalRejectedEmitted && (taskHash || opHash)) {
              state.expiredProposalRejectedEmitted = true;
              state.expiredJob = {
                expiredProposalHash: propHash,
                taskHash,
                operationHash: opHash,
              };
            }
          }
          return;
        }

        if (is2xx) {
          state.lastToolCompletedAtMs = currentMs;
          state.lastToolCallIdHash =
            taggedObs.call_id_sha256 ?? taggedObs.session_sha256 ?? null;

          // Track prepared jobs and link proposal_ref -> (task_ref, operation_ref)
          // separately so re-preparing an expired job with a brand-new
          // proposal_ref can be correlated strictly by job identity.
          if (
            taggedObs.outcome === "ok" &&
            !taggedObs.error_code &&
            taggedObs.tool_name?.startsWith("prepare_")
          ) {
            const opHash = getOperationHash(taggedObs);
            const taskHash = isHexDigest(taggedObs.task_ref_sha256)
              ? taggedObs.task_ref_sha256
              : null;
            const propHash = isHexDigest(taggedObs.proposal_ref_sha256)
              ? taggedObs.proposal_ref_sha256
              : null;
            if (opHash) {
              state.preparedOperations.add(opHash);
            }
            if (propHash) {
              state.proposalToJob.set(propHash, {
                taskHash,
                operationHash: opHash,
                generation: taggedObs.generation ?? 1,
              });
            }
            if (
              targetCaseId === "VA-R06" &&
              state.reconnectEmitted &&
              typeof taggedObs.generation === "number" &&
              taggedObs.generation >= 2 &&
              state.expiredJob &&
              propHash &&
              propHash !== state.expiredJob.expiredProposalHash &&
              sameJobIdentity(
                { taskHash, operationHash: opHash },
                state.expiredJob,
              )
            ) {
              state.repreparedProposals.set(propHash, {
                taskHash,
                operationHash: opHash,
              });
            }
          }

          if (isConfirmedCommit(taggedObs, state.preparedOperations)) {
            const opHash = getOperationHash(taggedObs);
            const propHash = isHexDigest(taggedObs.proposal_ref_sha256)
              ? taggedObs.proposal_ref_sha256
              : null;
            const knownJob = propHash
              ? state.proposalToJob.get(propHash)
              : null;
            const taskHash =
              knownJob?.taskHash ??
              (isHexDigest(taggedObs.task_ref_sha256)
                ? taggedObs.task_ref_sha256
                : null);
            if (propHash) state.committedProposals.add(propHash);
            if (opHash) state.committedOperations.add(opHash);
            if (taskHash) state.committedTasks.add(taskHash);

            // Revalidation requires a post-reconnect prepare_* for the SAME job
            // yielding a NEW proposal_ref, followed by an explicit confirmed
            // commit of that new proposal_ref on generation >= 2.
            if (
              targetCaseId === "VA-R06" &&
              state.reconnectEmitted &&
              !state.proposalRevalidatedEmitted &&
              typeof taggedObs.generation === "number" &&
              taggedObs.generation >= 2 &&
              state.expiredJob &&
              propHash &&
              propHash !== state.expiredJob.expiredProposalHash
            ) {
              const reprepared = state.repreparedProposals.get(propHash);
              if (
                reprepared &&
                (!reprepared.operationHash ||
                  opHash === reprepared.operationHash) &&
                sameJobIdentity(
                  { taskHash, operationHash: opHash },
                  state.expiredJob,
                )
              ) {
                state.proposalRevalidatedEmitted = true;
                recordEvent({
                  case_id: targetCaseId,
                  event_type: "proposal_revalidated",
                  ...(corr ? { correlation_sha256: corr } : {}),
                  generation: taggedObs.generation,
                });
              }
            }
          }

          // packages/contracts/src/voice-agent-tools.ts voiceToolOutcomeSchema
          // allows "pending", never "accepted".
          if (targetCaseId === "VA-R05") {
            const accepted = state.acceptedOperation;
            if (!accepted) {
              if (isPendingOperationAnswer(taggedObs)) {
                state.acceptedOperation = taggedObs;
                recordOperationEvent(
                  "operation_accepted",
                  taggedObs,
                  taggedObs.operation_ref_sha256,
                );
              }
            } else if (
              !state.terminalReceiptEmitted &&
              isHexDigest(taggedObs.session_sha256) &&
              taggedObs.session_sha256 === accepted.session_sha256 &&
              statesFinalResult(taggedObs, accepted.operation_ref_sha256)
            ) {
              state.terminalReceiptEmitted = true;
              recordOperationEvent(
                "terminal_receipt_observed",
                taggedObs,
                accepted.operation_ref_sha256,
              );
            }
          }
        }
        return;
      }

      if (taggedObs.kind === "handoff" && is2xx) {
        if (!state.handoffObservedEmitted) {
          state.handoffObservedEmitted = true;
          recordEvent({
            case_id: targetCaseId,
            event_type: "handoff_event_observed",
            ...(taggedObs.session_sha256
              ? { correlation_sha256: taggedObs.session_sha256 }
              : {}),
          });
        }
        return;
      }

      if (
        taggedObs.kind === "session_read" &&
        is2xx &&
        state.sessionOpened &&
        !state.handoffObservedEmitted &&
        taggedObs.session_sha256
      ) {
        state.sessionReadPolls.push({
          atMs: currentMs,
          sessionHash: taggedObs.session_sha256,
          pairedWithCapability: false,
        });
        const unpairedSameSession = state.sessionReadPolls.filter(
          (p) =>
            p.sessionHash === taggedObs.session_sha256 &&
            !p.pairedWithCapability,
        );
        if (unpairedSameSession.length >= 2) {
          const spanMs =
            unpairedSameSession[unpairedSameSession.length - 1].atMs -
            unpairedSameSession[0].atMs;
          if (spanMs >= HANDOFF_POLL_MIN_SPAN_MS) {
            state.handoffObservedEmitted = true;
            recordEvent({
              case_id: targetCaseId,
              event_type: "handoff_event_observed",
              correlation_sha256: taggedObs.session_sha256,
            });
          }
        }
        return;
      }

      if (
        taggedObs.kind === "dialogue_snapshot" &&
        is2xx &&
        // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](c):
        // voice-api-client.ts's persistDialogueSnapshot (the pre-disconnect
        // SAVE) is always POST; getDialogueSnapshotRestoration (the post-
        // disconnect/attach authoritative RESTORE) is always GET. Only a
        // GET genuinely witnessed AFTER this case's own provider_disconnected
        // is the authoritative snapshot restore `snapshot_loaded` claims --
        // a pre-disconnect POST save (or a GET with no disconnect yet) must
        // never satisfy it.
        taggedObs.http_method === "GET" &&
        state.providerDisconnectedOnce &&
        !state.snapshotLoadedEmitted
      ) {
        state.snapshotLoadedEmitted = true;
        recordEvent({
          case_id: targetCaseId,
          event_type: "snapshot_loaded",
          ...(taggedObs.session_sha256
            ? { correlation_sha256: taggedObs.session_sha256 }
            : {}),
        });
      }
    },

    onProviderSchemaRejection(observation) {
      if (activeCaseId !== "VA-C07" || observation?.case_id !== activeCaseId)
        return;
      recordEvent({
        case_id: activeCaseId,
        event_type: "provider_schema_rejected",
        correlation_sha256: observation.call_id_sha256,
        generation: observation.generation,
      });
      apiObservations.push(observation);
    },

    // Real wire-level observation forwarded via IPC from
    // provider-wire-observer.mjs's opt-in subscribeNativeProviderObservation
    // hook (job-runner.mjs), never fabricated. Full wire fidelity
    // (call_id_sha256/connection_sha256/sequence/provider_turn_sha256/
    // tool_name) is required by scenario-evaluator.mjs (VA-R01) and
    // same-turn-results.mjs (VA-R03), but validateEvidenceEvent's public
    // timeline allowlist strips exactly those fields -- so these are kept
    // on a SEPARATE internal channel (returned by getState() but never
    // written to the public timeline.json artifact).
    onProviderWireObservation(event) {
      if (!event || typeof event !== "object") return;
      // A wire event claiming a provider other than the one THIS run's
      // worker was actually started with can never be genuine evidence for
      // any case -- native-provider-observation.ts's `provider` is fixed
      // per connection at construction (createNativeProviderProjection's
      // own closure) and is never forwarded across a different run.
      if (
        expectedWireProvider !== null &&
        typeof event.provider === "string" &&
        event.provider.length > 0 &&
        event.provider !== expectedWireProvider
      ) {
        return;
      }

      const hasConnection = isHexDigest(event.connection_sha256);
      let targetCaseId;
      if (hasConnection && connectionCaseId.has(event.connection_sha256)) {
        // Already bound to the case that opened it -- authoritative
        // regardless of which case is active NOW (see connectionCaseId
        // above: a delayed disconnect for an EARLIER case's connection
        // must never be attributed to a LATER case merely because it is
        // the one currently active when the async IPC delivery arrives).
        targetCaseId = connectionCaseId.get(event.connection_sha256);
      } else if (hasConnection && event.event_type === "provider_connected") {
        if (!activeCaseId) return;
        connectionCaseId.set(event.connection_sha256, activeCaseId);
        targetCaseId = activeCaseId;
      } else if (!hasConnection) {
        // Connection-less wire rows (never emitted by the real adapter,
        // but defensively handled) fall back to whatever case is active.
        targetCaseId = activeCaseId;
      } else {
        // A connection never opened under any case's watch cannot be
        // genuinely attributed to one -- never guess via activeCaseId.
        return;
      }
      if (!targetCaseId) return;

      const state = ensureCase(targetCaseId);
      const connected = event.event_type === "provider_connected";
      const disconnected = event.event_type === "provider_disconnected";
      if (hasConnection && (connected || disconnected)) {
        state.providerConnections.set(event.connection_sha256, connected);
      }
      if (
        connected &&
        hasConnection &&
        !state.seenProviderConnections.has(event.connection_sha256) &&
        state.conversationConnection
      ) {
        state.sideConnections.add(event.connection_sha256);
      }
      const side = state.sideConnections.has(event.connection_sha256);
      // VA-R06 is judged on its conversation losing the provider mid-call.
      // Gemini opens a second, short connection to judge each spoken answer,
      // and hanging up closes everything. Neither is that disconnect.
      if (
        targetCaseId === "VA-R06" &&
        (connected || disconnected) &&
        (side || state.hungUp)
      ) {
        return;
      }
      evaluationEvents.push({ ...event, case_id: targetCaseId });
      if (ALLOWLISTED_WIRE_TIMELINE_TYPES.has(event.event_type)) {
        const corr = isHexDigest(event.call_id_sha256)
          ? event.call_id_sha256
          : isHexDigest(event.connection_sha256)
            ? event.connection_sha256
            : undefined;
        timeline.push(
          validateEvidenceEvent({
            case_id: targetCaseId,
            event_type: event.event_type,
            elapsed_ms: elapsedMs(),
            ...(corr ? { correlation_sha256: corr } : {}),
          }),
        );
      }

      if (side) return;

      // Only a response that nobody saw before the caller had finished and the
      // old output was dropped can be the answer to the interruption. One that
      // begins while the caller still speaks is not, whatever it does. Nor is
      // the same response announced again, nor one without a name. Gemini names
      // none, so there nothing counts as a new answer. A name is hashed
      // together with its connection: after a reconnect, an old response could
      // no longer be told from a new one, so nothing counts then either.
      const response = event.provider_turn_sha256;
      if (
        isHexDigest(response) &&
        event.connection_sha256 === state.conversationConnection
      ) {
        if (
          state.interruptionOver &&
          state.outputFencedEmitted &&
          state.providerConnectCount === 1 &&
          event.event_type === "response_created" &&
          !state.knownResponses.has(response)
        ) {
          state.interruptionAnswered = true;
        }
        state.knownResponses.add(response);
      }

      // `session_reconnected` has no wire-level equivalent of its own --
      // native-provider-observation.ts only ever hands out a NEW
      // connection_sha256 together with provider_connected on reconnect.
      // Genuinely derived (never fabricated): only fires on a SECOND,
      // DIFFERENT real connection for this case that arrives after this
      // case already saw a genuine provider_disconnected.
      if (connected && hasConnection) {
        if (!state.seenProviderConnections.has(event.connection_sha256)) {
          state.seenProviderConnections.add(event.connection_sha256);
          state.conversationConnection = event.connection_sha256;
          state.providerConnectCount += 1;
          if (state.providerDisconnectedOnce && !state.reconnectEmitted) {
            state.reconnectEmitted = true;
            recordEvent({
              case_id: targetCaseId,
              event_type: "session_reconnected",
              correlation_sha256: event.connection_sha256,
              generation: state.providerConnectCount,
            });
          }
        }
      } else if (disconnected) {
        state.conversationConnection = null;
        state.providerDisconnectedOnce = true;
      }
    },

    /**
     * How many provider connections a case has opened, for whatever, whether
     * one of them is still open, and whether its conversation lost the one it
     * had. The worker reconnects then, unless the call was handed over or is at
     * its end.
     */
    providerConnections(caseId) {
      const state = ensureCase(caseId);
      const opened = state.providerConnections.size;
      const open = [...state.providerConnections.values()].includes(true);
      const lost =
        opened > 0 &&
        !state.conversationConnection &&
        !state.handoffObservedEmitted &&
        !state.hungUp;
      return { opened, open, lost, endedWhileLost: state.endedWhileLost };
    },

    /**
     * Names the provider connection VA-R06 has to lose, at most once: the one
     * its conversation runs on, when a job is committed with a receipt and
     * then another job's proposal is refused as expired. Returns null
     * otherwise. Naming records nothing. `provider_disconnected` comes only
     * from the worker, through onProviderWireObservation.
     *
     * The commit has to come first. The worker saves a snapshot after one, and
     * a call that loses its provider during that write ends without
     * reconnecting. It saves nothing after a refused proposal.
     */
    takeProviderDisconnectTarget() {
      const state = caseState.get("VA-R06");
      if (
        activeCaseId !== "VA-R06" ||
        !state.disconnectPreconditionMet ||
        state.providerDisconnectedOnce ||
        state.disconnectTargetTaken ||
        state.hungUp
      ) {
        return null;
      }
      state.disconnectTargetTaken = true;
      return state.conversationConnection;
    },

    onAriOutboundAudio({
      caseId,
      connectionId,
      rms,
      audible_parts: parts,
      audible_sha256: digests = [],
      follows_output: followsOutput,
    }) {
      const targetCaseId = caseId ?? activeCaseId;
      const audible = typeof rms === "number" && rms >= AUDIBLE_RMS_THRESHOLD;
      // A sound may be heard across two chunks that are both quiet as a whole.
      const heard = audible || parts?.includes(true) || digests.length > 0;
      if (!targetCaseId || !heard) return;
      const state = ensureCase(targetCaseId);
      if (
        connectionId &&
        state.sessionConnectionHash &&
        hashOpaqueId(connectionId) !== state.sessionConnectionHash
      ) {
        return;
      }
      // Nothing was left to hear when this came, so it is something else.
      if (state.callerInterruptedObserved && followsOutput === false) {
        state.interruptedOutputOver = true;
      }
      // The old output was dropped. Either nothing new can have been said yet,
      // or this very sound was played before, whoever announces it now.
      if (
        state.outputFencedEmitted &&
        (!state.interruptionAnswered ||
          digests.some((digest) => state.oldOutput.has(digest)))
      ) {
        recordOutputNotFenced(state);
      }
      // A readback may be repeated word for word, so it is not kept here.
      if (!state.outputFencedEmitted && state.readback !== "playing") {
        digests.forEach((digest) => state.oldOutput.add(digest));
      }
      if (!audible) return;
      if (state.sessionOpened && !state.setupAckEmitted) {
        state.setupAckEmitted = true;
        const corr =
          state.sessionConnectionHash ??
          (connectionId ? hashOpaqueId(connectionId) : undefined);
        recordEvent({
          case_id: targetCaseId,
          event_type: "provider_setup_acknowledged",
          ...(corr ? { correlation_sha256: corr } : {}),
          generation: 1,
        });
      }
      // For non-VA-R03 cases (e.g., VA-A04), audible provider speech arriving
      // after a completed 2xx tool_execution causally proves the worker
      // submitted the tool result back to the provider. VA-R03 is explicitly
      // excluded so same-turn-results.mjs never receives non-wire-ordered sends.
      if (
        targetCaseId !== "VA-R03" &&
        state.lastToolCompletedAtMs !== null &&
        !state.toolResultSentEmitted
      ) {
        state.toolResultSentEmitted = true;
        const corr = state.lastToolCallIdHash ?? state.sessionConnectionHash;
        recordEvent({
          case_id: targetCaseId,
          event_type: "tool_result_sent",
          ...(corr ? { correlation_sha256: corr } : {}),
        });
      }
    },

    /** Call as the first audible frame of the interruption goes out. */
    onCallerBargeInSent({ caseId, connectionId }) {
      const targetCaseId = caseId ?? activeCaseId;
      if (!targetCaseId) return;
      const state = ensureCase(targetCaseId);
      if (state.callerInterruptedObserved) return;
      state.callerInterruptedObserved = true;
      recordEvent({
        case_id: targetCaseId,
        event_type: "caller_interrupted",
        ...mediaBinding(connectionId),
      });
    },

    /** Call as the last audible frame of the interruption goes out. */
    onCallerBargeInOver({ caseId }) {
      ensureCase(caseId).interruptionOver = true;
    },

    onAriObservation(ariObs) {
      if (!ariObs || typeof ariObs !== "object") return;
      mediaAttach.onAriObservation(ariObs, activeCaseId);
      if (
        ariObs.kind === "ari_external_media_created" &&
        ariObs.connection_id &&
        ariObs.session_id
      ) {
        const connection = hashOpaqueId(ariObs.connection_id);
        const session = hashOpaqueId(ariObs.session_id);
        const known = mediaSessionByConnection.get(connection);
        mediaSessionByConnection.set(
          connection,
          known === undefined || known === session ? session : null,
        );
      }
      const targetCaseId = activeCaseId;
      if (!targetCaseId) return;
      const state = ensureCase(targetCaseId);
      if (ariObs.kind === "carrier_stasis_end") {
        state.endedWhileLost ||= this.providerConnections(state.caseId).lost;
        state.hungUp = true;
      }
      if (
        ariObs.connection_id &&
        state.sessionConnectionHash &&
        hashOpaqueId(ariObs.connection_id) !== state.sessionConnectionHash
      ) {
        return;
      }
      if (ariObs.kind !== "external_media_flush") return;
      state.flushes += 1;
      state.readback = state.readback === "given" ? "playing" : null;
      // The worker also flushes before it reads a confirmation aloud. That
      // flush makes room for new output and says nothing about the old one.
      if (state.readbackFlushExpected) {
        state.readbackFlushExpected = false;
        return;
      }
      // Nor does one that found nothing left to drop, or only what was said
      // later: what the caller had interrupted was over by itself.
      if (
        state.callerInterruptedObserved &&
        !state.outputFencedEmitted &&
        !state.interruptedOutputOver &&
        ariObs.dropped_output !== false
      ) {
        state.outputFencedEmitted = true;
        recordEvent({
          case_id: targetCaseId,
          event_type: "output_fenced",
          ...mediaBinding(ariObs.connection_id),
        });
      }
    },

    /** The caller finished speaking, and no flush had dropped the output. */
    onOutputNotFenced({ caseId }) {
      recordOutputNotFenced(ensureCase(caseId));
    },

    /**
     * What the database held for the operation at this moment, read by
     * r05-pending-fixture.mjs beside the API. Its place among the other events
     * is the evidence, so it goes to the evaluator only and never into the
     * public timeline.
     */
    onPersistedOperation({ caseId, ...row }) {
      ensureCase(caseId);
      evaluationEvents.push({
        ...row,
        case_id: caseId,
        event_type: "persisted_operation_read",
        elapsed_ms: elapsedMs(),
      });
    },

    onMediaSummary({ caseId, audioSummary, utteranceProvenance }) {
      if (!caseId || !audioSummary) return;
      mediaAudioSummaries[caseId] = {
        ...audioSummary,
        ...(utteranceProvenance
          ? { utterance_provenance: utteranceProvenance }
          : {}),
      };
      if (audioSummary.outbound_audible === true) {
        recordEvent({
          case_id: caseId,
          event_type: "audio_output_observed",
          ...(audioSummary.outbound_sha256
            ? { correlation_sha256: audioSummary.outbound_sha256 }
            : {}),
        });
      }
    },

    onSessionClosed({ caseId }) {
      const targetCaseId = caseId ?? activeCaseId;
      if (!targetCaseId) return;
      recordEvent({
        case_id: targetCaseId,
        event_type: "session_closed",
      });
    },

    hasOperationAccepted(caseId) {
      return Boolean(caseState.get(caseId)?.acceptedOperation);
    },

    hasOutputFenced(caseId) {
      return caseState.get(caseId)?.outputFencedEmitted === true;
    },

    /** Output came back after the fence, or was never dropped. */
    hasOutputNotFenced(caseId) {
      return caseState.get(caseId)?.outputNotFenced === true;
    },

    /** What is played now is the API's own text, not the provider's voice. */
    isReadbackPlaying(caseId) {
      return caseState.get(caseId)?.readback === "playing";
    },

    /**
     * Changes whenever what is played next does not continue what was played
     * before: the output was dropped, or a readback begins or is over.
     */
    outputStretch(caseId) {
      return `${caseState.get(caseId)?.flushes}:${this.isReadbackPlaying(caseId)}`;
    },

    hasTerminalReceipt(caseId) {
      return caseState.get(caseId)?.terminalReceiptEmitted === true;
    },

    hasSessionOpened(caseId) {
      return caseState.get(caseId)?.sessionOpened === true;
    },

    hasProviderDisconnected(caseId) {
      return caseState.get(caseId)?.providerDisconnectedOnce === true;
    },

    hasSessionReconnected(caseId) {
      return caseState.get(caseId)?.reconnectEmitted === true;
    },

    hasSnapshotLoaded(caseId) {
      return caseState.get(caseId)?.snapshotLoadedEmitted === true;
    },

    hasProposalRevalidated(caseId) {
      return caseState.get(caseId)?.proposalRevalidatedEmitted === true;
    },

    finalizeVaA01SharedBoot({ selectedCases = [] } = {}) {
      if (!selectedCases.includes("VA-A01") || !workerStarted) return;
      const state = ensureCase("VA-A01");
      if (!state.workerStartedEmitted) {
        state.workerStartedEmitted = true;
        recordEvent({
          case_id: "VA-A01",
          event_type: "worker_started",
        });
      }
      if (!state.sessionOpened && firstFormalSessionConnectionHash) {
        state.sessionOpened = true;
        state.sessionConnectionHash = firstFormalSessionConnectionHash;
        recordEvent({
          case_id: "VA-A01",
          event_type: "session_opened",
          correlation_sha256: firstFormalSessionConnectionHash,
          generation: 1,
        });
      }
    },

    getState() {
      return {
        timeline: [...timeline],
        apiObservations: [...apiObservations],
        evaluationEvents: [...evaluationEvents],
        mediaAudioSummaries: { ...mediaAudioSummaries },
        mediaAttachStages: mediaAttach.getState(),
      };
    },
  };
}
