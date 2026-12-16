import { validateEvidenceEvent } from "./offline-contract.mjs";
import { hashOpaqueId } from "./budget-and-privacy.mjs";

const AUDIBLE_RMS_THRESHOLD = 0.01;
const HANDOFF_POLL_MIN_SPAN_MS = 2_000;
// VA-R06 honesty boundary: a stale CONNECTION GENERATION rejection (the
// runtime retried with a superseded providerConnectionGeneration) is a
// distinct failure mode from a stale PROPOSAL (the underlying booking/
// confirmation offer itself expired). Conflating them let an unrelated
// expired-proposal rejection count as proof of generation-fencing. Only
// these codes may ever satisfy `stale_generation_rejected`.
const STALE_GENERATION_ERROR_CODES = new Set([
  "STALE_GENERATION",
  "VOICE_GENERATION_STALE",
]);
// Distinct failure mode from STALE_GENERATION_ERROR_CODES: the underlying
// booking/confirmation PROPOSAL itself expired, independent of whether the
// connection generation is stale. Conflating the two let an unrelated
// expired-proposal rejection masquerade as proof of generation fencing, or
// vice versa -- see the `proposal_revalidated` emission below.
const EXPIRED_PROPOSAL_ERROR_CODES = new Set(["PROPOSAL_EXPIRED"]);
const HEX_DIGEST_RE = /^[0-9a-f]{64}$/;
const isHexDigest = (value) =>
  typeof value === "string" && HEX_DIGEST_RE.test(value);

function proposalCorrelationHash(obs) {
  return obs.receipt_sha256 ?? obs.call_id_sha256 ?? null;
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
 * - For VA-R05, emits `operation_accepted`, `caller_interrupted`,
 *   `output_fenced` (real `FLUSH_MEDIA`), and `terminal_receipt_observed` only
 *   when each corresponding real boundary event actually occurs in order.
 */
export function createLiveObservationBridge({
  startedAtMs = Date.now(),
  now = () => Date.now(),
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
        operationAcceptedObserved: false,
        callerInterruptedObserved: false,
        outputFencedEmitted: false,
        terminalReceiptEmitted: false,
        snapshotLoadedEmitted: false,
        proposalRevalidatedEmitted: false,
        staleGenRejectedEmitted: false,
        staleRejectedProposalHash: null,
        expiredProposalRejectedEmitted: false,
        expiredRejectedProposalHash: null,
        providerConnectCount: 0,
        providerDisconnectedOnce: false,
        reconnectEmitted: false,
        lastProviderConnection: null,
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

    onApiRequest(reqMeta) {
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

        if (is2xx) {
          state.lastToolCompletedAtMs = currentMs;
          state.lastToolCallIdHash =
            taggedObs.call_id_sha256 ?? taggedObs.session_sha256 ?? null;

          if (
            targetCaseId === "VA-R05" &&
            (taggedObs.outcome === "accepted" ||
              taggedObs.outcome === "pending")
          ) {
            if (!state.operationAcceptedObserved) {
              state.operationAcceptedObserved = true;
              const opCorr =
                taggedObs.receipt_sha256 ??
                taggedObs.call_id_sha256 ??
                taggedObs.session_sha256;
              recordEvent({
                case_id: targetCaseId,
                event_type: "operation_accepted",
                ...(opCorr ? { correlation_sha256: opCorr } : {}),
              });
            }
          } else if (
            targetCaseId === "VA-R05" &&
            state.operationAcceptedObserved &&
            state.callerInterruptedObserved &&
            !state.terminalReceiptEmitted &&
            (taggedObs.outcome === "ok" ||
              taggedObs.outcome === "completed" ||
              taggedObs.outcome === "succeeded") &&
            taggedObs.has_receipt === true
          ) {
            state.terminalReceiptEmitted = true;
            const rcptCorr =
              taggedObs.receipt_sha256 ?? taggedObs.call_id_sha256;
            recordEvent({
              case_id: targetCaseId,
              event_type: "terminal_receipt_observed",
              ...(rcptCorr ? { correlation_sha256: rcptCorr } : {}),
            });
          }

          if (
            targetCaseId === "VA-R06" &&
            typeof taggedObs.generation === "number" &&
            taggedObs.generation >= 2 &&
            !state.proposalRevalidatedEmitted &&
            // A later 2xx success only proves a PROPOSAL was revalidated
            // when it names the same proposal/operation that was actually
            // rejected earlier -- independently, by EITHER a genuine stale-
            // generation rejection OR a genuine expired-proposal rejection
            // (two distinct failure modes; see EXPIRED_PROPOSAL_ERROR_CODES
            // above). An unrelated generation>=2 success (different
            // operation, or no prior rejection of either kind) must stay
            // unverified.
            ((state.staleGenRejectedEmitted &&
              state.staleRejectedProposalHash !== null &&
              proposalCorrelationHash(taggedObs) ===
                state.staleRejectedProposalHash) ||
              (state.expiredProposalRejectedEmitted &&
                state.expiredRejectedProposalHash !== null &&
                proposalCorrelationHash(taggedObs) ===
                  state.expiredRejectedProposalHash))
          ) {
            state.proposalRevalidatedEmitted = true;
            recordEvent({
              case_id: targetCaseId,
              event_type: "proposal_revalidated",
              ...(corr ? { correlation_sha256: corr } : {}),
              generation: taggedObs.generation,
            });
          }
        } else if (
          targetCaseId === "VA-R06" &&
          typeof taggedObs.error_code === "string" &&
          STALE_GENERATION_ERROR_CODES.has(taggedObs.error_code) &&
          !state.staleGenRejectedEmitted
        ) {
          state.staleGenRejectedEmitted = true;
          state.staleRejectedProposalHash = proposalCorrelationHash(taggedObs);
          recordEvent({
            case_id: targetCaseId,
            event_type: "stale_generation_rejected",
            ...(corr ? { correlation_sha256: corr } : {}),
            generation: taggedObs.generation ?? 1,
          });
        } else if (
          targetCaseId === "VA-R06" &&
          typeof taggedObs.error_code === "string" &&
          EXPIRED_PROPOSAL_ERROR_CODES.has(taggedObs.error_code) &&
          !state.expiredProposalRejectedEmitted
        ) {
          // Expired-proposal rejection is tracked purely as internal state
          // (no public timeline event_type exists for it, and no VA-R06
          // subcheck currently requires one): it exists only to gate a
          // later genuine `proposal_revalidated`, exactly like
          // `staleRejectedProposalHash` gates the stale-generation path.
          state.expiredProposalRejectedEmitted = true;
          state.expiredRejectedProposalHash =
            proposalCorrelationHash(taggedObs);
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
      const targetCaseId = activeCaseId;
      if (!targetCaseId) return;
      const state = ensureCase(targetCaseId);
      evaluationEvents.push({ ...event, case_id: targetCaseId });

      // `session_reconnected` has no wire-level equivalent of its own --
      // native-provider-observation.ts only ever hands out a NEW
      // connection_sha256 together with provider_connected on reconnect.
      // Genuinely derived (never fabricated): only fires on a SECOND,
      // DIFFERENT real connection for this case that arrives after this
      // case already saw a genuine provider_disconnected.
      if (
        event.event_type === "provider_connected" &&
        isHexDigest(event.connection_sha256)
      ) {
        if (state.lastProviderConnection !== event.connection_sha256) {
          state.lastProviderConnection = event.connection_sha256;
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
      } else if (event.event_type === "provider_disconnected") {
        state.providerDisconnectedOnce = true;
      }
    },

    onAriOutboundAudio({ caseId, connectionId, rms }) {
      const targetCaseId = caseId ?? activeCaseId;
      if (
        !targetCaseId ||
        typeof rms !== "number" ||
        rms < AUDIBLE_RMS_THRESHOLD
      ) {
        return;
      }
      const state = ensureCase(targetCaseId);
      if (
        connectionId &&
        state.sessionConnectionHash &&
        hashOpaqueId(connectionId) !== state.sessionConnectionHash
      ) {
        return;
      }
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

    onCallerBargeInSent({ caseId, connectionId }) {
      const targetCaseId = caseId ?? activeCaseId;
      if (!targetCaseId) return;
      const state = ensureCase(targetCaseId);
      if (state.callerInterruptedObserved) return;
      state.callerInterruptedObserved = true;
      recordEvent({
        case_id: targetCaseId,
        event_type: "caller_interrupted",
        ...(connectionId
          ? { correlation_sha256: hashOpaqueId(connectionId) }
          : {}),
      });
    },

    onAriObservation(ariObs) {
      if (!ariObs || typeof ariObs !== "object") return;
      const targetCaseId = activeCaseId;
      if (!targetCaseId) return;
      const state = ensureCase(targetCaseId);
      if (
        ariObs.connection_id &&
        state.sessionConnectionHash &&
        hashOpaqueId(ariObs.connection_id) !== state.sessionConnectionHash
      ) {
        return;
      }
      if (
        ariObs.kind === "external_media_flush" &&
        state.callerInterruptedObserved &&
        !state.outputFencedEmitted
      ) {
        state.outputFencedEmitted = true;
        recordEvent({
          case_id: targetCaseId,
          event_type: "output_fenced",
          ...(ariObs.connection_id
            ? { correlation_sha256: hashOpaqueId(ariObs.connection_id) }
            : {}),
        });
      }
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
      return caseState.get(caseId)?.operationAcceptedObserved === true;
    },

    hasSessionOpened(caseId) {
      return caseState.get(caseId)?.sessionOpened === true;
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
      };
    },
  };
}
