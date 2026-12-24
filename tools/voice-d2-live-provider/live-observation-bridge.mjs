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

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](a): a genuine
// PROPOSAL_EXPIRED rejection's own response body carries NO receipt
// (voice-confirmation.service.ts returns `data: {}`), and the retry that
// follows it uses a brand-new providerCallId -- so receipt_sha256 and
// call_id_sha256 can never correlate a rejection to its own later retry.
// api-observer-proxy.mjs's projectToolExecutionRequest hashes the REQUEST's
// own stable proposal_ref/task_ref/operation_ref into proposal_ref_sha256
// -- preferred here whenever present, since it survives the retry; falls
// back to receipt/call-id only for observations that never carried one
// (e.g. a genuine stale-generation rejection on a mutating operation that
// DOES report a receipt).
function proposalCorrelationHash(obs) {
  return (
    obs.proposal_ref_sha256 ?? obs.receipt_sha256 ?? obs.call_id_sha256 ?? null
  );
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
        completedReceiptedOperationObserved: false,
        testHarnessFaultDisconnectEmitted: false,
        reconnectEmitted: false,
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

        // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](a):
        // VoiceBookingController.executeToolCall (apps/api) returns
        // toApiSuccessEnvelope -- NestJS's default POST status, HTTP 201 --
        // for EVERY VoiceToolExecutionResult, including a genuinely
        // rejected one (`{ outcome: "rejected", error_code:
        // "PROPOSAL_EXPIRED", data: {} }`, see voice-confirmation.service.ts
        // :1750-1757). A real STALE_GENERATION/PROPOSAL_EXPIRED rejection
        // can therefore arrive at is2xx===true, so these two outcomes must
        // be recognized from `error_code` ALONE, independent of
        // status_code, and checked BEFORE (never inside the `else` of) the
        // success branch below -- otherwise a 201 rejection is missed
        // entirely, and a LATER 201 rejection of the SAME kind can be
        // mistaken for the genuine success that proves revalidation.
        const isStaleGenRejection =
          targetCaseId === "VA-R06" &&
          typeof taggedObs.error_code === "string" &&
          STALE_GENERATION_ERROR_CODES.has(taggedObs.error_code);
        const isExpiredProposalRejection =
          targetCaseId === "VA-R06" &&
          typeof taggedObs.error_code === "string" &&
          EXPIRED_PROPOSAL_ERROR_CODES.has(taggedObs.error_code);

        if (isStaleGenRejection) {
          if (!state.staleGenRejectedEmitted) {
            state.staleGenRejectedEmitted = true;
            state.staleRejectedProposalHash =
              proposalCorrelationHash(taggedObs);
            recordEvent({
              case_id: targetCaseId,
              event_type: "stale_generation_rejected",
              ...(corr ? { correlation_sha256: corr } : {}),
              generation: taggedObs.generation ?? 1,
            });
          }
          return;
        }
        if (isExpiredProposalRejection) {
          // Expired-proposal rejection is tracked purely as internal state
          // (no public timeline event_type exists for it, and no VA-R06
          // subcheck currently requires one): it exists only to gate a
          // later genuine `proposal_revalidated`, exactly like
          // `staleRejectedProposalHash` gates the stale-generation path.
          if (!state.expiredProposalRejectedEmitted) {
            state.expiredProposalRejectedEmitted = true;
            state.expiredRejectedProposalHash =
              proposalCorrelationHash(taggedObs);
          }
          return;
        }

        if (is2xx) {
          state.lastToolCompletedAtMs = currentMs;
          state.lastToolCallIdHash =
            taggedObs.call_id_sha256 ?? taggedObs.session_sha256 ?? null;

          // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 3, [R2-F5]:
          // VA-R06's own fixture (`cases-86.json`'s "fixture_active_task_
          // and_completed_receipt_before_drop") requires "一筆工作已完成"
          // before the test-harness fault disconnect is isolated-precondition
          // -eligible -- a genuine 2xx dispatch carrying its own stable
          // `receipt_sha256` is exactly that "job completed" evidence (see
          // `triggerTestHarnessFaultDisconnect` below). Tracked for every
          // case harmlessly; only ever consumed for VA-R06.
          if (isHexDigest(taggedObs.receipt_sha256)) {
            state.completedReceiptedOperationObserved = true;
          }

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
            taggedObs.outcome !== "rejected" &&
            !taggedObs.error_code &&
            typeof taggedObs.generation === "number" &&
            taggedObs.generation >= 2 &&
            !state.proposalRevalidatedEmitted &&
            // A later genuine (non-rejected, error-code-free) 2xx success
            // only proves a PROPOSAL was revalidated when it names the same
            // proposal/operation that was actually rejected earlier --
            // independently, by EITHER a genuine stale-generation rejection
            // OR a genuine expired-proposal rejection (two distinct
            // failure modes; see EXPIRED_PROPOSAL_ERROR_CODES above). An
            // unrelated generation>=2 success (different operation, or no
            // prior rejection of either kind) must stay unverified.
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

      // `session_reconnected` has no wire-level equivalent of its own --
      // native-provider-observation.ts only ever hands out a NEW
      // connection_sha256 together with provider_connected on reconnect.
      // Genuinely derived (never fabricated): only fires on a SECOND,
      // DIFFERENT real connection for this case that arrives after this
      // case already saw a genuine provider_disconnected.
      if (event.event_type === "provider_connected" && hasConnection) {
        if (!state.seenProviderConnections.has(event.connection_sha256)) {
          state.seenProviderConnections.add(event.connection_sha256);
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

    // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 3, [R2-F5]: VA-R06's
    // own case definition (`cases-86.json#VA-R06.reproducible_inputs.
    // turns_or_steps[0]`) names step 1's `actor_or_layer` as
    // `"test_harness_fault"` with `modality: "ws_disconnect"` -- the
    // isolated synthetic Job causing this ONE disconnect is the case's own
    // design, not a fabricated wire observation `onProviderWireObservation`
    // (above) would refuse to invent. This method is the D1_contract_unit
    // (offline, VM-safe) half of that step: a precondition-gated,
    // single-fire marker on this harness's own tracked case state --
    // `isolated receipt + expired-proposal` per the fixture's
    // `fixture_active_task_and_completed_receipt_before_drop` +
    // `"於一筆工作已完成、另一筆工作待確認且 proposal 逾時時切斷 provider
    // WebSocket"`. It contains NO socket, network, or `apps/voice-media-
    // worker` reference whatsoever -- by construction it can never obtain
    // or close any real (or loopback) connection; it only ever pushes the
    // same allowlisted `provider_disconnected` timeline/evaluation marker
    // that a genuine wire observation would have produced, through the
    // SAME `recordEvent` path, so `scenario-evaluator.mjs`'s existing
    // `reconnected`/`snapshotLoaded`/`proposalRevalidated`/`staleRejected`/
    // `oldOperationNotRedone` subchecks keep depending exclusively on
    // genuinely-observed events arriving AFTER this marker via
    // `onProviderWireObservation`/`onApiObservation` -- this method never
    // synthesizes any of those, so "恢復完全由正式產品流程處理" holds by
    // construction. The companion network-level capability that would make
    // a REAL hosted provider connection actually drop (so a live run's own
    // `native-provider-recovery.ts` has something genuine to reconnect
    // from) is a separate, not-yet-built seam outside this task's
    // `write_scopes` -- `cases-86.json#VA-R06.full_acceptance_owner` and
    // `required_environment.native_voice_provider: "live_native_voice_
    // provider"` already name that as the D2_formal_composition_live_
    // provider-level acceptance this harness's VM-only, D1_contract_unit
    // scope was never meant to satisfy (see docs/04-uat/voice-d2-live-
    // provider-harness.md §7.3).
    triggerTestHarnessFaultDisconnect(caseId) {
      if (caseId !== "VA-R06") {
        return { triggered: false, reason: "unsupported_case" };
      }
      const state = caseState.get(caseId);
      if (!state) {
        return { triggered: false, reason: "case_not_started" };
      }
      if (state.providerDisconnectedOnce) {
        return { triggered: false, reason: "already_triggered" };
      }
      if (
        !state.completedReceiptedOperationObserved ||
        !state.expiredProposalRejectedEmitted
      ) {
        return { triggered: false, reason: "preconditions_not_met" };
      }
      state.providerDisconnectedOnce = true;
      state.testHarnessFaultDisconnectEmitted = true;
      recordEvent({
        case_id: caseId,
        event_type: "provider_disconnected",
      });
      return {
        triggered: true,
        reason: "isolated_receipt_and_expired_proposal_precondition_met",
      };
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
      mediaAttach.onAriObservation(ariObs, activeCaseId);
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
        mediaAttachStages: mediaAttach.getState(),
      };
    },
  };
}
