import { createHash } from "node:crypto";
import { voiceRecordingManifestRefSchema } from "@drts/contracts";
import type {
  TrustedExecutionContext,
  VoiceAgentToolName,
  VoiceCapabilityScope,
  VoiceRecordingContinuationEvent,
  VoiceCapabilityTokenEnvelope,
  VoicePbxBookingReadbackEvidence,
  VoicePbxRecordedDisclosure,
  VoiceDialogueSnapshotContent,
  VoiceDialogState,
  VoiceMediaState,
  VoiceControlOwner,
  VoiceToolExecutionRequest,
  VoiceToolExecutionResult,
  VoiceVerificationMethod,
} from "@drts/contracts";
import type { WorkloadIdentityTokenSource } from "./workload-identity-token-source";
import type {
  PbxRecordingNoticeAsset,
  PbxTrustedCallAdmission,
} from "../pbx/stasis-call-controller";
import type { RecordingManifestRef } from "../recording/immutable-manifest";
import type {
  ConfirmationBinding,
  RecordedConfirmationReceipt,
} from "../recording/confirmation-coverage";

/**
 * The first-party worker/API HTTP client SD §4.2/§10.1 already define
 * (Codex reopen round 5/6, R4) -- previously this worker "has no HTTP
 * client to call apps/api with" at all. Four routes this worker's own
 * dialogue turn loop needs are implemented: capability issuance, the CAS
 * input-resolution persist seam (`VoiceSessionService.resolveInput`), the
 * `request_handoff` tool gateway seam (`VoiceToolGatewayService.execute`
 * via `apps/api`'s `VoiceHandoffOnlyToolPorts`), and the ordered
 * control-event watermark seam (`VoiceSessionService.recordControlEvent`,
 * R4 residual) that durably advances the speech-start `inputEpoch`
 * `resolveInput` itself checks against. This is not a generic HTTP
 * client -- it has no method for any other SD §10.1 route, since nothing
 * in this worker's current composition calls one. `recordControlEvent`'s
 * own result is not yet consumed by `VoiceCallTurnCoordinator` to
 * reconcile this worker's process-local turn-sequencing counter against
 * the authoritative speech-start watermark -- that integration (and the
 * local/remote epoch-semantic split it requires) is scoped separately;
 * this client method exists so a future caller has a real seam to call
 * through rather than none at all.
 */
/** apps/api's global SnakeCaseInterceptor emits canonical wire keys. Match
 * the existing SDK's recursive response conversion before any typed worker
 * consumer sees a session, snapshot, recording event or readback plan. Opaque
 * values (ids, hashes, credentials and model strings) are never rewritten. */
function fromVoiceApiWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromVoiceApiWire);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key.replace(/_([a-z])/g, (_match, letter: string) =>
          letter.toUpperCase(),
        ),
        fromVoiceApiWire(nested),
      ]),
    );
  return value;
}

export function scopeForVoiceTool(
  toolName: VoiceAgentToolName,
): VoiceCapabilityScope {
  switch (toolName) {
    case "resolve_location":
      return "address_resolve";
    case "search_service_knowledge":
      return "knowledge_search";
    case "list_bookings":
    case "get_booking":
    case "get_operation_status":
      return "order_read_bound";
    case "request_handoff":
    case "get_handoff_status":
    case "cancel_handoff":
    case "contact_driver":
      return "handoff_request";
    default:
      return "session_execute";
  }
}

export function buildTrustedExecutionContext(input: {
  voiceSessionId: string;
  resourceScopeId: string;
  routeProfileVersion: number;
  leaseEpoch: number;
  sessionVersion: number;
  controlOwner?: "ai" | "coordinator" | "human";
  providerResponseId?: string;
  providerCallId: string;
  executionRef?: string;
  inputEpoch?: number;
  lastProcessedInputSequence?: number;
  sourceUtteranceRefs?: string[];
  confirmationUtterance?: TrustedExecutionContext["confirmationUtterance"];
  providerConnectionGeneration?: number;
}): TrustedExecutionContext {
  return {
    voiceSessionId: input.voiceSessionId,
    resourceScopeId: input.resourceScopeId,
    routeProfileVersion: input.routeProfileVersion,
    controlOwner: input.controlOwner ?? "ai",
    leaseEpoch: input.leaseEpoch,
    sessionVersion: Math.max(1, input.sessionVersion),
    providerConnectionGeneration: input.providerConnectionGeneration ?? 1,
    providerResponseId:
      input.providerResponseId ?? `resp_${input.providerCallId}`,
    providerCallId: input.providerCallId,
    executionRef: input.executionRef ?? `exec_${input.providerCallId}`,
    sourceUtteranceRefs: input.sourceUtteranceRefs ?? [],
    ...(input.confirmationUtterance
      ? { confirmationUtterance: { ...input.confirmationUtterance } }
      : {}),
    inputEpoch: input.inputEpoch ?? 0,
    lastProcessedInputSequence: input.lastProcessedInputSequence ?? 0,
  };
}

export class VoiceApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "VoiceApiError";
  }
}

export interface PbxBookingReceipt {
  commandId: string;
  status: "pending" | "succeeded" | "rejected";
  orderId: string | null;
  resultVersion: number;
}

function parsePbxBookingReceipt(value: unknown): PbxBookingReceipt {
  const receipt = value as Partial<PbxBookingReceipt> | null;
  if (
    typeof receipt?.commandId !== "string" ||
    !receipt.commandId.trim() ||
    typeof receipt.resultVersion !== "number" ||
    !Number.isSafeInteger(receipt.resultVersion) ||
    receipt.resultVersion < 1 ||
    (receipt.status === "succeeded"
      ? typeof receipt.orderId !== "string" || !receipt.orderId.trim()
      : (receipt.status !== "pending" && receipt.status !== "rejected") ||
        receipt.orderId !== null)
  ) {
    throw new VoiceApiError(
      "VOICE_INVALID_BOOKING_RECEIPT",
      "The booking receipt is incomplete.",
    );
  }
  return {
    commandId: receipt.commandId,
    status: receipt.status,
    orderId: receipt.orderId,
    resultVersion: receipt.resultVersion,
  } as PbxBookingReceipt;
}

export interface VoiceApiClientConfig {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  onPbxRecordingAuthority?: (
    sessionId: string,
    token: string,
    signal?: AbortSignal,
  ) => void | Promise<void>;
}

export interface IssueCapabilityCommand {
  voiceSessionId: string;
  resourceScopeId: string;
  routeProfileVersion: number;
  leaseEpoch: number;
  scopes: readonly VoiceCapabilityScope[];
  ttlSeconds?: number;
}

export interface GetSessionResult {
  recordingContext?: { brandId: string; callId: string };
  session: {
    voiceSessionId: string;
    resourceScopeId: string;
    callId?: string;
    providerCallId?: string;
    conversationMode?: string;
    providerAccountId?: string;
    routeProfileVersion: number;
    leaseEpoch: number;
    sessionVersion: number;
    inputEpoch?: number;
    controlOwner?: VoiceControlOwner | "coordinator";
    dialogState?: VoiceDialogState;
    mediaState?: VoiceMediaState;
    confirmationState?: string;
    commitStatus?: string;
    pendingInput?: boolean;
    lastAppliedControlSequence?: number;
  };
}

export interface ResolveInputCommand {
  expectedSessionVersion: number;
  inputEpoch: number;
  resolution: "relevant" | "irrelevant";
}

export interface ResolveInputResult {
  /** The real backend route (`VoiceBookingController#resolveInput`) already
   * returns the full `VoiceSessionRecord` -- `createTrustedDialoguePersistPort`
   * needs more than just `voiceSessionId`/`inputEpoch` to correlate a
   * response against the exact binding it issued the request for (Codex
   * reopen round 5/6, R4-persist residual, then round 13/the no-history-
   * rewrite successor's R4-persist finding): `resourceScopeId`,
   * `routeProfileVersion` and `leaseEpoch` must also match, or a response
   * that happens to carry the right `voiceSessionId`/`inputEpoch`/
   * `sessionVersion+1` but a foreign scope/route/lease could still be
   * silently accepted. */
  session: GetSessionResult["session"] & {
    inputEpoch: number;
    pendingInput: boolean;
  };
}

export interface PersistDialogueSnapshotCommand {
  expectedSessionVersion: number;
  inputEpoch: number;
  mediaEpoch: number;
  turnId: string;
  content: VoiceDialogueSnapshotContent;
}

export interface PersistDialogueSnapshotResult {
  snapshot: {
    snapshotId: string;
    voiceSessionId: string;
    sessionVersion: number;
    inputEpoch: number;
    mediaEpoch: number;
    turnId: string;
    content: VoiceDialogueSnapshotContent;
    createdAt: string;
    retentionExpiresAt: string;
  };
  deduped: boolean;
}

/**
 * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist late-acceptance fence
 * (Codex reopen, canonical 2026-10-03T23:31:57Z): the single atomic
 * adjudication `reconcileUnresolvedCommit` (`dialogue-persist-port.ts`)
 * falls back to once its own bounded restoration-read polling exhausts
 * with nothing correlating observed -- see
 * `VoiceSessionService.resolveDialogueSnapshotOutcome`'s own doc for the
 * server-side atomicity this relies on.
 */
export interface ResolveDialogueSnapshotOutcomeCommand {
  expectedSessionVersion: number;
  inputEpoch: number;
  mediaEpoch: number;
  turnId: string;
}

/**
 * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-resolve expired-content
 * resurrection (Codex reopen, canonical 2026-10-04T00:26:49Z): a third
 * shape, distinct from both `accepted: true` (with restorable content) and
 * `accepted: false` (durably voided) -- the exact pending write WAS
 * accepted (never falsely reported as rolled back), but its content has
 * already passed its own retention window server-side and is therefore not
 * returned as restorable/live content at all. Carries the same identifying
 * fields as a normal accepted snapshot (so the worker can still verify this
 * is genuinely an answer about ITS OWN pending write) but never `content`.
 */
export type ResolveDialogueSnapshotOutcomeResult =
  | {
      accepted: true;
      snapshot: PersistDialogueSnapshotResult["snapshot"];
    }
  | {
      accepted: true;
      expired: true;
      voiceSessionId: string;
      sessionVersion: number;
      inputEpoch: number;
      mediaEpoch: number;
      turnId: string;
      retentionExpiresAt: string;
    }
  | {
      accepted: false;
      /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist incomplete
       * discriminated response validation (Codex reopen, canonical
       * 2026-10-04T01:25:05Z): mirrors `VoiceSessionService
       * .resolveDialogueSnapshotOutcome`'s own doc -- a server-generated
       * correlation token, never a caller-supplied echo. This client-side
       * type is compile-time only (see `VoiceApiClient.request`'s own doc
       * on zero runtime validation); `classifyResolveOutcome`
       * (`dialogue-persist-port.ts`) is what actually enforces these
       * fields correlate before trusting this as confirmed non-acceptance. */
      voiceSessionId: string;
      sessionVersion: number;
      inputEpoch: number;
      mediaEpoch: number;
      turnId: string;
      fenceVersion: number;
    }
  | {
      /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention purge-receipt
       * lifecycle (Codex reopen, canonical 2026-10-04T02:13:45Z): mirrors
       * `VoiceSessionService.resolveDialogueSnapshotOutcome`'s own doc on
       * this fourth, genuinely indeterminate outcome. This client-side type
       * is compile-time only; `classifyResolveOutcome`
       * (`dialogue-persist-port.ts`) already treats any `accepted` value
       * other than the literals `true`/`false` as its own existing safe
       * `"unknown"` verdict -- bounded-retried, never trusted as either
       * acceptance or confirmed rejection -- with no code changes needed
       * there for this literal specifically. */
      accepted: "unknown";
      voiceSessionId: string;
      sessionVersion: number;
      inputEpoch: number;
      mediaEpoch: number;
      turnId: string;
    };

export interface DialogueSnapshotRestorationResult {
  session: GetSessionResult["session"] & {
    inputEpoch: number;
    pendingInput: boolean;
    /** SD §5.4's ordered control-event watermark (`VoiceSessionRecord.
     * lastAppliedControlSequence`, apps/api) -- `attach()`'s
     * `restoreBoundAttachment` seeds this attachment's own next
     * `recordControlEvent` `sequence` from `this value + 1` so a
     * restored/reattached session's control-stream numbering stays
     * contiguous with whatever a prior attachment already durably applied,
     * instead of every fresh `attach()` wrongly restarting at 1 (AUDIT-
     * VOICE-APPLICATION-WIRING-20261003 R4 residual). The real backend
     * route already returns the full session record, including this
     * field -- only this worker-side type was narrower than the actual
     * response. */
    lastAppliedControlSequence: number;
  };
  snapshot: PersistDialogueSnapshotResult["snapshot"] | null;
}

/**
 * Single AI tool execution gateway route (`POST /callcenter/voice/sessions/:sessionId/tool-executions`).
 * Replaces the retired legacy `requestHandoff` (`/handoffs`) endpoint.
 */

export interface PbxHandoffReservation {
  voiceSessionId: string;
  carrierChannelId: string;
  handoffId: string;
  agentId: string;
  agentChannelId?: string;
  endpointName: string;
  expectedBridgeAttempt: number;
  expectedSessionVersion: number;
  leaseEpoch: number;
}

export interface PbxHandoffTakeoverReceipt {
  session?: {
    voiceSessionId?: string;
    leaseEpoch?: number;
    sessionVersion?: number;
    controlOwner?: string;
    dialogState?: string;
  };
  handoff?: {
    handoffId?: string;
    bridgeAttempts?: number;
    reboundLeaseEpoch?: number;
    handoffStatus?: string;
  };
  reboundLeaseEpoch?: number;
}

export interface CompletePbxHandoffCommand {
  expectedBridgeAttempt: number;
  expectedSessionVersion: number;
  agentId: string;
  proof: {
    carrierChannelId: string;
    agentChannelId: string;
    relayChannelId: string;
    bridgeId: string;
    endpointName: string;
  };
}

export type PbxHandoffAttempt = Pick<
  PbxHandoffReservation,
  "voiceSessionId" | "handoffId" | "agentId" | "expectedBridgeAttempt"
>;

export interface PbxCarrierRecoveryProof {
  carrierChannelId: string;
  carrierLegId: string;
  channelCreatedAt: string;
  instance: { entityId: string; startedAt: string; nodeName?: string };
}

export interface PbxDialPlanProof {
  carrierChannelId: string;
  agentChannelId: string;
  endpointName: string;
}

export interface PbxDialOriginProof extends PbxDialPlanProof {
  channelName: string;
  channelCreatedAt: string;
}

export type PbxRecoverableHandoff = PbxHandoffAttempt & {
  leaseEpoch: number;
  sessionVersion: number;
} & (
    | {
        state: "prepared" | "connected";
        proof: CompletePbxHandoffCommand["proof"];
      }
    | { state: "originated"; proof: PbxDialOriginProof }
    | { state: "planned"; proof: PbxDialPlanProof }
  );

type PbxDialFailureEvidence =
  | {
      prepared: {
        sessionVersion: number;
        proof: CompletePbxHandoffCommand["proof"];
      };
    }
  | { originated: { sessionVersion: number; proof: PbxDialOriginProof } }
  | { planned: { sessionVersion: number; proof: PbxDialPlanProof } };

export type PbxDialFailure =
  | "busy"
  | "no_answer"
  | "agent_ended"
  | "unavailable"
  | "setup_failed";

/** Mirrors `RecordControlEventCommand` (apps/api's
 * `voice-session.service.ts`) minus `voiceSessionId`/`leaseEpoch`, which
 * this client's `recordControlEvent` call already carries via the path and
 * the capability token respectively -- never a client-supplied body
 * field, same convention as `issueCapability`/`requestHandoff`. */
export interface RecordControlEventCommand {
  source: string;
  providerAccountId?: string;
  sourceEventId?: string;
  legId?: string;
  occurredAt: string;
  /** This attachment's own monotonic control-stream position (SD §5.4):
   * the caller must track and advance this per attachment, starting at 1
   * for the first event ever sent for a session -- `apps/api` fails this
   * event closed into a durably-buffered gap, never silently skipped, if
   * it does not arrive as the current contiguous next value. */
  sequence: number;
  mediaEpoch: number;
  eventType: string;
  payload?: unknown;
  payloadRef?: string;
}

export interface RecordControlEventResult {
  deduped: boolean;
  applied: boolean;
  gap: boolean;
  appliedThroughSequence: number;
  retryAtSequence?: number;
  session: {
    voiceSessionId: string;
    sessionVersion: number;
    inputEpoch: number;
    pendingInput: boolean;
  };
}

interface ApiErrorEnvelope {
  error?: { code?: string; message?: string };
}

export interface AssistTranscriptSegmentInput {
  segmentId: string;
  speaker: "caller" | "agent" | "unknown";
  text: string;
  startedAt?: string | null;
}

/** Resolves a Voice API endpoint path against `baseUrl` while preserving any
 * base path prefix (e.g. `/api`, where `apps/api` mounts its routes).
 * `new URL("/callcenter/…", "https://host/api")` alone resolves against the
 * origin and drops `/api`. */
export function resolveVoiceApiUrl(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(normalizedPath, base);
  const basePath = base.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}${url.pathname}`;
  return url;
}

export class VoiceApiClient {
  constructor(
    private readonly config: VoiceApiClientConfig,
    private readonly workloadTokenSource: WorkloadIdentityTokenSource,
  ) {}

  /** Stage 1 (workload) + stage 2 (capability) of SD §4.2's exchange,
   * combined: mints this worker's own Google workload identity token,
   * then exchanges it for a short-lived, session-bound capability. */
  async issueCapability(
    command: IssueCapabilityCommand,
    signal?: AbortSignal,
  ): Promise<VoiceCapabilityTokenEnvelope> {
    // AUDIT-VOICE-APPLICATION-WIRING-20261003 R11 residual (Codex reopen,
    // canonical 2026-10-03T20:13:00Z): this workload-identity mint is the
    // FIRST await in this method, ahead of `request()`'s own already-bound
    // fetch/body stages below -- an uncooperative `workloadTokenSource`
    // (the real `GoogleMetadataIdentityTokenSource`'s metadata fetch/body,
    // or any double that ignores `signal`) previously left every caller
    // (`restoreBoundAttachment`, `recordAuthoritativeControlEvent`,
    // `createTrustedDialoguePersistPort`, ...) pending forever regardless
    // of `signal` firing, same class of gap `raceAgainstAbort` already
    // closed for `request()`'s own fetch/body stages.
    const workloadToken = await this.raceAgainstAbort(
      signal,
      this.workloadTokenSource.getToken(signal),
    );
    return this.request<VoiceCapabilityTokenEnvelope>(
      "POST",
      "/callcenter/voice/capabilities",
      workloadToken,
      command,
      signal,
    );
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-entry: resolves this
   * session's `resourceScopeId`/`routeProfileVersion`/`leaseEpoch`/
   * `sessionVersion` using ONLY this worker's own stage-1 workload
   * identity token -- never a capability token, since minting one
   * (`issueCapability` above) already requires the caller to supply
   * those same coordinates, and this is how a real `MediaWorkerServer`
   * admission (`resolveSessionBinding`) discovers them in the first
   * place to construct a `VoiceSessionBinding`. Rejects (never returns a
   * fabricated/default binding) when apps/api has no durable `voice.session`
   * row for this id -- e.g. the real, still-missing SD §4.1 provider
   * webhook never created one; the caller must treat that as "stay on
   * the fixture-only path for this attachment," not an admission failure.
   */
  async appendRecordingEvent(
    voiceSessionId: string,
    event: VoiceRecordingContinuationEvent,
    signal?: AbortSignal,
  ): Promise<{ event: VoiceRecordingContinuationEvent }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(voiceSessionId)}/recording-events`,
      event,
      signal,
    );
  }
  /**
   * CALLCENTER-AI-ASSIST-20261111: final speech-recognition segments of a
   * call a human agent is handling, so apps/api can keep the agent's
   * AI-prefilled booking draft current. Service identity, like recording
   * events: the segments belong to the call, not to an AI voice session.
   */
  async postAssistTranscript(
    callId: string,
    segments: readonly AssistTranscriptSegmentInput[],
    signal?: AbortSignal,
  ): Promise<{ callId: string; draftVersion: number; extractor: string }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/sessions/${encodeURIComponent(callId)}/assist/transcript`,
      { segments },
      signal,
    );
  }

  async readPbxRecordingConfirmation(
    credential: string,
    binding: ConfirmationBinding,
    ref?: RecordingManifestRef,
  ): Promise<RecordedConfirmationReceipt | null> {
    const token = /^Bearer\s+(\S+)$/i.exec(credential.trim())?.[1];
    if (!token) return null;
    const result = await this.request<{
      receipt: RecordedConfirmationReceipt | null;
    }>(
      "POST",
      "/callcenter/voice/recording-confirmation-evidence/query",
      token,
      {
        ...binding,
        ...(ref
          ? { manifest: voiceRecordingManifestRefSchema.parse(ref) }
          : {}),
      },
      AbortSignal.timeout(5_000),
    );
    return result?.receipt ?? null;
  }

  async createRecordingCheckpoint(
    voiceSessionId: string,
    capabilityToken: string,
    input: {
      recordingId: string;
      manifestVersion: number;
      manifest: RecordingManifestRef;
    },
    signal: AbortSignal = AbortSignal.timeout(8_000),
  ): Promise<string> {
    const result = await this.request<{ checkpointId?: unknown }>(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(voiceSessionId)}/recording-checkpoints`,
      capabilityToken,
      {
        ...input,
        manifest: voiceRecordingManifestRefSchema.parse(input.manifest),
      },
      signal,
    );
    if (
      typeof result?.checkpointId !== "string" ||
      !result.checkpointId.trim()
    ) {
      throw new VoiceApiError(
        "VOICE_INVALID_RECORDING_CHECKPOINT",
        "Missing verified checkpoint ID.",
      );
    }
    return result.checkpointId;
  }

  async acceptPbxBookingConfirmation(
    voiceSessionId: string,
    capabilityToken: string,
    input: { confirmationId: string; checkpointId: string },
    signal: AbortSignal = AbortSignal.timeout(10_000),
  ): Promise<{ confirmationId: string; checkpointId: string }> {
    const result = await this.requestWithWorkloadIdentity<{
      confirmationId: string;
      checkpointId: string;
    }>(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(voiceSessionId)}/pbx-booking-confirmations`,
      input,
      signal,
      undefined,
      capabilityToken,
    );
    if (
      result?.confirmationId !== input.confirmationId ||
      result?.checkpointId !== input.checkpointId
    ) {
      throw new VoiceApiError(
        "VOICE_INVALID_RECORDING_CONFIRMATION",
        "Booking confirmation acknowledgement does not match the checkpoint.",
      );
    }
    return result;
  }

  async submitPbxBookingCommand(
    voiceSessionId: string,
    capabilityToken: string,
    confirmationId: string,
    signal: AbortSignal = AbortSignal.timeout(10_000),
  ): Promise<PbxBookingReceipt> {
    const result = await this.requestWithWorkloadIdentity<{ receipt: unknown }>(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(voiceSessionId)}/pbx-booking-commands`,
      { confirmationId },
      signal,
      undefined,
      capabilityToken,
    );
    return parsePbxBookingReceipt(result?.receipt);
  }

  async readPbxBookingReceipt(
    voiceSessionId: string,
    capabilityToken: string,
    confirmationId?: string,
    signal: AbortSignal = AbortSignal.timeout(5_000),
  ): Promise<PbxBookingReceipt | null> {
    const path =
      confirmationId === undefined
        ? "pbx-booking-receipt"
        : `pbx-booking-receipts/${encodeURIComponent(confirmationId)}`;
    const result = await this.request<{ receipt: unknown }>(
      "GET",
      `/callcenter/voice/sessions/${encodeURIComponent(voiceSessionId)}/${path}`,
      capabilityToken,
      undefined,
      signal,
    );
    return result?.receipt === null
      ? null
      : parsePbxBookingReceipt(result?.receipt);
  }

  async getRecordingEvents(
    voiceSessionId: string,
    signal?: AbortSignal,
  ): Promise<{ events: VoiceRecordingContinuationEvent[] }> {
    return this.requestWithWorkloadIdentity(
      "GET",
      `/callcenter/voice/sessions/${encodeURIComponent(voiceSessionId)}/recording-events`,
      undefined,
      signal,
    );
  }

  /**
   * UV-PBX-002: the real network half of `PbxAdmissionPort`
   * (apps/voice-media-worker/src/pbx/stasis-call-controller.ts) --
   * exchanges this worker's own stage-1 workload identity for apps/api's
   * `VoicePbxAdmissionService.admitCall` result (SD §4.1 step 2's
   * previously-missing provider webhook). `admission` carries only the
   * facts the ARI controller itself derived from Asterisk's own verified
   * channel identity (the matched PJSIP endpoint, the Stasis `EXTEN`
   * argument, channel id, and optional unverified caller number) -- this
   * client adds no authority of its own beyond the workload identity
   * token every other call here already uses.
   */
  async admitPbxCall(
    admission: PbxTrustedCallAdmission,
    signal?: AbortSignal,
  ): Promise<{
    sessionId: string;
    callAuthorityToken: string;
    epoch: number;
    expiresIn: number;
    lineBindingId: string;
    brandId: string;
    carrierLegId?: string;
    /** The real `voice-tool-gateway` capability apps/api's
     * `VoicePbxAdmissionService.admitCall` mints via the existing
     * `VoiceCapabilityService.issue`, bound to this call's canonical
     * session/scope/route-version/lease -- the same envelope shape
     * `issueCapability` above already returns. */
    lineCapability: VoiceCapabilityTokenEnvelope;
    /** UV-REC-002: apps/api's own admission-time recording decision for
     * this exact call, derived from the published, pinned
     * `voice.route_profile.recording_policy` -- `true` only when it is
     * enabled, carries non-empty consent/disclosure evidence, and its
     * scope/effective window match this call's resolved brand/line/
     * provider leg right now. */
    recordingEligible: boolean;
    recordingNotice?: PbxRecordingNoticeAsset;
    /** apps/api's `VoicePbxAdmissionService.admitCall` own live
     * `availableVoiceIdentityMethods`-equivalent check (currently: whether
     * the passenger-app SMS adapter is configured), re-derived fresh on
     * every admission, never cached from a prior call. A realtime duplex
     * session's `availableVerificationMethods` option -- threaded into
     * `getRealtimeVoiceTools`/`buildProviderToolCatalog` -- is the
     * intended consumer once a caller resolves this per-call, before
     * constructing that call's session (no composition caller does so
     * yet; no native-voice provider account is verified in any
     * environment today, UV-EXEC-027/028). */
    availableVerificationMethods: readonly VoiceVerificationMethod[];
  }> {
    // Use the same provider-call key as the API admission ledger.
    const idempotencyKey = createHash("sha256")
      .update(`${admission.providerAccountId}\u0000${admission.providerCallId}`)
      .digest("hex");
    try {
      return await this.requestWithWorkloadIdentity(
        "POST",
        "/callcenter/voice/pbx/admissions",
        admission,
        signal,
        idempotencyKey,
      );
    } catch (error) {
      if (!admission.assertedCallerPhone) throw error;
      // A proxy or transport error can echo the POST body. Keep only a
      // machine code and never forward free text from a numbered admission.
      const code =
        error instanceof VoiceApiError && /^VOICE_[A-Z_]+$/.test(error.code)
          ? error.code
          : "VOICE_PBX_ADMISSION_FAILED";
      throw new VoiceApiError(code, "PBX admission failed");
    }
  }

  /**
   * The verification half of the same boundary -- backs
   * `apps/voice-media-worker/src/pbx/pbx-call-authority-verifier.ts`'s
   * production `VoiceCallAuthorityVerifier`, since this worker holds no
   * signing-key material of its own and must resolve a presented
   * call-authority token through apps/api instead of verifying it
   * offline.
   */
  async verifyPbxCallAuthority(
    token: string,
    operation: "admit" | "finalize",
    signal?: AbortSignal,
  ): Promise<{
    principalId: string;
    sessionId: string;
    epoch: number;
    scope:
      | { brandId: string; callId: string; recordingId: string; legId: string }
      | undefined;
  }> {
    const result = await this.requestWithWorkloadIdentity<{
      claims: {
        principalId: string;
        sessionId: string;
        epoch: number;
        scope:
          | {
              brandId: string;
              callId: string;
              recordingId: string;
              legId: string;
            }
          | undefined;
      };
    }>(
      "POST",
      "/callcenter/voice/pbx/call-authority/verify",
      { token, operation },
      signal,
    );
    return result.claims;
  }

  async getSession(
    voiceSessionId: string,
    signal?: AbortSignal,
  ): Promise<GetSessionResult> {
    // R11 residual, same as `issueCapability` above.
    const workloadToken = await this.raceAgainstAbort(
      signal,
      this.workloadTokenSource.getToken(signal),
    );
    return this.request<GetSessionResult>(
      "GET",
      `/callcenter/voice/sessions/${encodeURIComponent(voiceSessionId)}`,
      workloadToken,
      undefined,
      signal,
    );
  }

  async resolveInput(
    sessionId: string,
    capabilityToken: string,
    command: ResolveInputCommand,
    signal?: AbortSignal,
  ): Promise<ResolveInputResult> {
    return this.request<ResolveInputResult>(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/input-resolutions`,
      capabilityToken,
      command,
      signal,
    );
  }

  /** SD §5.3/§5.4's ordered control-event watermark seam
   * (`VoiceSessionService.recordControlEvent`, Codex reopen round 5/6, R4
   * residual) -- durably applies one control event (speech-start, clear,
   * playback terminal, DTMF, owner/language switch) and, when it is the
   * next contiguous one, advances the session's authoritative
   * `inputEpoch`/`pendingInput` watermark that `resolveInput` above
   * actually checks against. See `RecordControlEventCommand.sequence`'s
   * own doc for the bootstrap/contiguity contract the caller must honor. */
  async recordControlEvent(
    sessionId: string,
    capabilityToken: string,
    command: RecordControlEventCommand,
    signal?: AbortSignal,
  ): Promise<RecordControlEventResult> {
    return this.request<RecordControlEventResult>(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/events`,
      capabilityToken,
      command,
      signal,
    );
  }

  async recordPbxRecordedDisclosure(
    sessionId: string,
    capabilityToken: string,
    input: VoicePbxRecordedDisclosure,
    signal: AbortSignal,
  ): Promise<void> {
    const result =
      await this.requestWithWorkloadIdentity<RecordControlEventResult>(
        "POST",
        `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/pbx-recorded-disclosure`,
        input,
        signal,
        undefined,
        capabilityToken,
      );
    if (
      result?.gap !== false ||
      (!result.applied && !result.deduped) ||
      result.appliedThroughSequence !== input.controlSequence + 1 ||
      result.session?.voiceSessionId !== sessionId ||
      result.session.sessionVersion !== input.sessionVersion + 1
    ) {
      throw new VoiceApiError(
        "VOICE_PBX_EVIDENCE_INVALID",
        "The paired disclosure was not durably recorded.",
      );
    }
  }

  async recordPbxBookingReadback(
    sessionId: string,
    capabilityToken: string,
    input: VoicePbxBookingReadbackEvidence,
    signal: AbortSignal,
  ): Promise<RecordControlEventResult> {
    const result =
      await this.requestWithWorkloadIdentity<RecordControlEventResult>(
        "POST",
        `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/pbx-booking-readback-evidence`,
        input,
        signal,
        undefined,
        capabilityToken,
      );
    if (
      result?.gap !== false ||
      (!result.applied && !result.deduped) ||
      result.appliedThroughSequence !== input.controlSequence + 2 ||
      result.session?.voiceSessionId !== sessionId ||
      result.session.inputEpoch !== input.inputEpoch ||
      result.session.pendingInput !== false
    ) {
      throw new VoiceApiError(
        "VOICE_PBX_EVIDENCE_INVALID",
        "The booking readback was not durably recorded.",
      );
    }
    return result;
  }

  async recordPbxRecordingEvidence(
    sessionId: string,
    capabilityToken: string,
    command: Omit<
      RecordControlEventCommand,
      "source" | "providerAccountId" | "legId" | "payloadRef"
    > & { sourceEventId: string },
    signal?: AbortSignal,
  ): Promise<RecordControlEventResult & { recordingAuthorityToken?: string }> {
    const result = await this.requestWithWorkloadIdentity<
      RecordControlEventResult & { recordingAuthorityToken?: string }
    >(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/pbx-recording-events`,
      command,
      signal,
      undefined,
      capabilityToken,
    );
    if (
      command.eventType === "recording_consent_received" &&
      result?.gap === false &&
      result.session?.voiceSessionId === sessionId &&
      Number.isSafeInteger(result.appliedThroughSequence) &&
      result.appliedThroughSequence >= command.sequence &&
      typeof result.recordingAuthorityToken === "string" &&
      result.recordingAuthorityToken.length > 0 &&
      !signal?.aborted
    ) {
      await this.raceAgainstAbort(
        signal,
        Promise.resolve(
          this.config.onPbxRecordingAuthority?.(
            sessionId,
            result.recordingAuthorityToken,
            signal,
          ),
        ),
      );
    }
    return result;
  }

  /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R4: persists this turn's
   * versioned, encrypted dialogue-content snapshot through
   * `VoiceSessionService.persistDialogueSnapshot` (see that service
   * method's own doc and `infra/migrations/V0106__voice_dialogue_snapshot.sql`).
   * Always called with the SAME capability token issued for this turn's
   * `resolveInput` call above, immediately after it succeeds -- content is
   * never persisted by itself without a corresponding admitted CAS. */
  async persistDialogueSnapshot(
    sessionId: string,
    capabilityToken: string,
    command: PersistDialogueSnapshotCommand,
    signal?: AbortSignal,
  ): Promise<PersistDialogueSnapshotResult> {
    return this.request<PersistDialogueSnapshotResult>(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/dialogue-snapshot`,
      capabilityToken,
      command,
      signal,
    );
  }

  /** Restoration read `VoiceCallTurnCoordinator.attach` uses to seed a bound
   * attachment's dialogue state and `VoiceSessionBinding.sessionVersion`
   * from authoritative truth instead of starting fresh/blank -- see
   * `VoiceSessionService.getDialogueSnapshotRestoration`'s own doc. */
  async getDialogueSnapshotRestoration(
    sessionId: string,
    capabilityToken: string,
    signal?: AbortSignal,
  ): Promise<DialogueSnapshotRestorationResult> {
    return this.request<DialogueSnapshotRestorationResult>(
      "GET",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/dialogue-snapshot`,
      capabilityToken,
      undefined,
      signal,
    );
  }

  /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist late-acceptance
   * fence: see `ResolveDialogueSnapshotOutcomeCommand`'s own doc. */
  async resolveDialogueSnapshotOutcome(
    sessionId: string,
    capabilityToken: string,
    command: ResolveDialogueSnapshotOutcomeCommand,
    signal?: AbortSignal,
  ): Promise<ResolveDialogueSnapshotOutcomeResult> {
    return this.request<ResolveDialogueSnapshotOutcomeResult>(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/dialogue-snapshot/resolve`,
      capabilityToken,
      command,
      signal,
    );
  }

  async executeToolCall(
    sessionId: string,
    capabilityToken: string,
    command: VoiceToolExecutionRequest,
    signal?: AbortSignal,
  ): Promise<VoiceToolExecutionResult> {
    return this.request<VoiceToolExecutionResult>(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/tool-executions`,
      capabilityToken,
      command,
      signal,
      undefined,
      undefined,
      true,
    );
  }

  async beginPbxHandoffTakeover(
    sessionId: string,
    handoffId: string,
    capabilityToken: string,
    command: { agentId: string },
    signal: AbortSignal,
  ): Promise<PbxHandoffTakeoverReceipt> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/handoffs/${encodeURIComponent(handoffId)}/pbx-takeover`,
      command,
      signal,
      undefined,
      capabilityToken,
    );
  }

  async recordPbxMediaAck(
    sessionId: string,
    handoffId: string,
    capabilityToken: string,
    command: { mediaAckVersion: number },
    signal: AbortSignal,
  ): Promise<{ session: unknown; handoff: unknown }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/handoffs/${encodeURIComponent(handoffId)}/pbx-media-ack`,
      command,
      signal,
      undefined,
      capabilityToken,
    );
  }

  async markConfirmationReadbackCompleted(
    sessionId: string,
    capabilityToken: string,
    confirmationId: string,
    command: {
      playbackSequence: number;
      playbackGeneration: number;
    },
    signal?: AbortSignal,
  ): Promise<{
    armed: boolean;
    confirmationId: string;
    playbackSequence: number;
    playbackGeneration: number;
  }> {
    return this.request<{
      armed: boolean;
      confirmationId: string;
      playbackSequence: number;
      playbackGeneration: number;
    }>(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/confirmations/${encodeURIComponent(confirmationId)}/readback-completed`,
      capabilityToken,
      command,
      signal,
    );
  }

  async verifyPbxHandoffOwner(
    sessionId: string,
    handoffId: string,
    capabilityToken: string,
    command: {
      agentId: string;
      carrierChannelId: string;
      expectedBridgeAttempt: number;
      proof?: CompletePbxHandoffCommand["proof"];
    },
    signal: AbortSignal,
  ): Promise<{ sessionVersion: number }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/handoffs/${encodeURIComponent(handoffId)}/pbx-owner/verify`,
      command,
      signal,
      undefined,
      capabilityToken,
    );
  }

  async bindPbxCarrierRecovery(
    sessionId: string,
    capabilityToken: string,
    proof: PbxCarrierRecoveryProof,
    signal: AbortSignal,
  ): Promise<{ bound: boolean }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/pbx-carrier-recovery`,
      proof,
      signal,
      undefined,
      capabilityToken,
    );
  }

  async listPbxCarrierRecovery(
    instance: PbxCarrierRecoveryProof["instance"],
    afterHandoffId: string | null,
    signal: AbortSignal,
  ): Promise<{
    candidates: Array<{
      voiceSessionId: string;
      proof: PbxCarrierRecoveryProof;
    }>;
    nextHandoffId: string | null;
  }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      "/callcenter/voice/pbx-carrier-recovery",
      { instance, afterHandoffId },
      signal,
    );
  }

  async closePbxHandoffCarrier(
    sessionId: string,
    capabilityToken: string,
    evidence: {
      carrierChannelId: string;
      carrierLegId: string;
      occurredAt: string;
      recovery?: PbxCarrierRecoveryProof;
      observedInstance?: PbxCarrierRecoveryProof["instance"];
    },
    signal: AbortSignal,
  ): Promise<{ sessionClosed: boolean }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/pbx-handoff-carrier-close`,
      evidence,
      signal,
      undefined,
      capabilityToken,
    );
  }

  async readRecoverablePbxHandoff(
    sessionId: string,
    capabilityToken: string,
    carrierChannelId: string,
    signal: AbortSignal,
  ): Promise<{ binding: PbxRecoverableHandoff | null }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/pbx-handoff-recovery`,
      { carrierChannelId },
      signal,
      undefined,
      capabilityToken,
    );
  }

  async reservePbxHandoff(
    sessionId: string,
    capabilityToken: string,
    carrierChannelId: string,
    signal: AbortSignal,
    agentChannelId?: string,
  ): Promise<{ reservation: PbxHandoffReservation | null }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/pbx-handoff-reservation`,
      {
        carrierChannelId,
        ...(agentChannelId !== undefined ? { agentChannelId } : {}),
      },
      signal,
      undefined,
      capabilityToken,
    );
  }

  async recordPbxDialOrigin(
    reservation: PbxHandoffReservation,
    capabilityToken: string,
    proof: PbxDialOriginProof,
    signal: AbortSignal,
  ): Promise<{ recorded: true }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(reservation.voiceSessionId)}/handoffs/${encodeURIComponent(reservation.handoffId)}/pbx-dial-origin`,
      {
        expectedBridgeAttempt: reservation.expectedBridgeAttempt,
        expectedSessionVersion: reservation.expectedSessionVersion,
        agentId: reservation.agentId,
        proof,
      },
      signal,
      undefined,
      capabilityToken,
    );
  }

  async preparePbxHandoffCompletion(
    sessionId: string,
    handoffId: string,
    capabilityToken: string,
    command: CompletePbxHandoffCommand,
    signal: AbortSignal,
  ): Promise<{ prepared: true }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/handoffs/${encodeURIComponent(handoffId)}/pbx-completion-prepare`,
      command,
      signal,
      undefined,
      capabilityToken,
    );
  }

  async completePbxHandoff(
    sessionId: string,
    handoffId: string,
    capabilityToken: string,
    command: CompletePbxHandoffCommand,
    signal: AbortSignal,
  ): Promise<{ sessionVersion: number; leaseEpoch: number }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/handoffs/${encodeURIComponent(handoffId)}/pbx-completion`,
      command,
      signal,
      undefined,
      capabilityToken,
    );
  }

  async reportPbxDialFailure(
    reservation: PbxHandoffAttempt & { carrierChannelId: string },
    capabilityToken: string,
    reason: PbxDialFailure,
    signal: AbortSignal,
    evidence?: PbxDialFailureEvidence,
  ): Promise<{ status: "unanswered" }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(reservation.voiceSessionId)}/handoffs/${encodeURIComponent(reservation.handoffId)}/pbx-dial-failure`,
      {
        agentId: reservation.agentId,
        carrierChannelId: reservation.carrierChannelId,
        expectedBridgeAttempt: reservation.expectedBridgeAttempt,
        reason,
        ...evidence,
      },
      signal,
      undefined,
      capabilityToken,
    );
  }

  async reportPbxHandoffDrop(
    reservation: PbxHandoffAttempt,
    capabilityToken: string,
    proof: CompletePbxHandoffCommand["proof"],
    leg: "caller" | "agent",
    signal: AbortSignal,
  ): Promise<{ redispatched: boolean; sessionClosed: boolean }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(reservation.voiceSessionId)}/handoffs/${encodeURIComponent(reservation.handoffId)}/pbx-drop`,
      {
        agentId: reservation.agentId,
        expectedBridgeAttempt: reservation.expectedBridgeAttempt,
        leg,
        proof,
      },
      signal,
      undefined,
      capabilityToken,
    );
  }

  async verifyPbxAgentDrop(
    reservation: PbxHandoffAttempt,
    capabilityToken: string,
    proof: CompletePbxHandoffCommand["proof"],
    priorLeaseEpoch: number,
    signal: AbortSignal,
  ): Promise<{ redispatched: true }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(reservation.voiceSessionId)}/handoffs/${encodeURIComponent(reservation.handoffId)}/pbx-drop-receipt`,
      {
        agentId: reservation.agentId,
        expectedBridgeAttempt: reservation.expectedBridgeAttempt,
        priorLeaseEpoch,
        proof,
      },
      signal,
      undefined,
      capabilityToken,
    );
  }

  async getPbxCallbackOffer(
    reservation: PbxHandoffReservation,
    capabilityToken: string,
    signal: AbortSignal,
  ): Promise<{
    offer: { offerId: string; audioSha256: string; format: string } | null;
  }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(reservation.voiceSessionId)}/handoffs/${encodeURIComponent(reservation.handoffId)}/pbx-callback-offer`,
      {
        agentId: reservation.agentId,
        carrierChannelId: reservation.carrierChannelId,
        expectedBridgeAttempt: reservation.expectedBridgeAttempt,
      },
      signal,
      undefined,
      capabilityToken,
    );
  }

  async submitPbxCallbackConsent(
    reservation: PbxHandoffReservation,
    capabilityToken: string,
    evidence: import("../pbx/pbx-gateway").PbxHandoffCallbackConsent,
    signal: AbortSignal,
  ): Promise<{ taskId: string; commandId: string; replayed: boolean }> {
    return this.requestWithWorkloadIdentity(
      "POST",
      `/callcenter/voice/sessions/${encodeURIComponent(reservation.voiceSessionId)}/handoffs/${encodeURIComponent(reservation.handoffId)}/pbx-callback-consent`,
      {
        agentId: reservation.agentId,
        carrierChannelId: reservation.carrierChannelId,
        expectedBridgeAttempt: reservation.expectedBridgeAttempt,
        evidence,
      },
      signal,
      undefined,
      capabilityToken,
    );
  }

  /** `signal` is forwarded to the real `fetch` so an in-flight request is
   * actually cancelled on abort, not merely ignored after the fact --
   * callers (e.g. `createTrustedDialoguePersistPort`) still must re-check
   * `signal.aborted` at every await boundary themselves, since an
   * already-settled promise cannot be un-resolved by a signal firing
   * afterward. */
  /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R11/R12 boundedness residual
   * (Codex reopen, canonical 2026-10-03T19:24:15Z): handing `signal` to
   * `fetchImpl` and to `response.json()` and simply awaiting them is not
   * itself a bound -- an `await` only ever settles once the awaited
   * promise settles, and an uncooperative `fetchImpl` (a hung transport,
   * or a double that never checks `signal` at all) leaves every caller of
   * this method (`restoreBoundAttachment`, `resolveSessionBinding`'s own
   * callers, `recordAuthoritativeControlEvent`, `createTrustedDialogue
   * PersistPort`, ...) pending forever regardless of whatever fires
   * `signal`'s abort event. Races both awaits against `signal` itself,
   * exactly like `VoiceDialogueEngine.boundedStage` already does for the
   * engine's own stages, so every one of this client's callers settles on
   * schedule whether or not the underlying transport cooperates. An
   * orphaned `fetchImpl`/`response.json()` promise (if any) keeps running
   * harmlessly in the background -- its eventual settlement is never
   * awaited or acted on again. */
  private raceAgainstAbort<T>(
    signal: AbortSignal | undefined,
    operation: Promise<T>,
  ): Promise<T> {
    if (!signal) return operation;
    if (signal.aborted) {
      void operation.catch(() => undefined);
      return Promise.reject(
        new Error(
          "voice_api_client_aborted: operation was already aborted before it could run.",
        ),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(
          new Error(
            "voice_api_client_aborted: operation did not settle before this bound's own abort fired.",
          ),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      operation.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  private async requestWithWorkloadIdentity<T>(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
    idempotencyKey?: string,
    sessionCapability?: string,
    preserveWireKeys = false,
  ): Promise<T> {
    signal?.throwIfAborted();
    const token = await this.raceAgainstAbort(
      signal,
      this.workloadTokenSource.getToken(signal),
    );
    signal?.throwIfAborted();
    return this.request<T>(
      method,
      path,
      token,
      body,
      signal,
      idempotencyKey,
      sessionCapability,
      preserveWireKeys,
    );
  }

  private async request<T>(
    method: string,
    path: string,
    bearerToken: string,
    body: unknown,
    signal?: AbortSignal,
    idempotencyKey?: string,
    sessionCapability?: string,
    preserveWireKeys = false,
  ): Promise<T> {
    const fetchImpl = this.config.fetchImpl ?? fetch;
    let response: Response;
    try {
      signal?.throwIfAborted();
      response = await this.raceAgainstAbort(
        signal,
        fetchImpl(resolveVoiceApiUrl(this.config.baseUrl, path), {
          method,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${bearerToken}`,
            ...(sessionCapability === undefined
              ? {}
              : { "x-drts-voice-capability": `Bearer ${sessionCapability}` }),
            ...(idempotencyKey === undefined
              ? {}
              : { "idempotency-key": idempotencyKey }),
          },
          body: JSON.stringify(body),
          signal: signal ?? null,
        }),
      );
    } catch (err) {
      throw new VoiceApiError(
        "VOICE_API_UNREACHABLE",
        `Unable to reach apps/api at '${path}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = await this.raceAgainstAbort(signal, response.json());
    } catch (err) {
      // A bound-driven abort (the body read itself hung past `signal`'s
      // own deadline/release) is not a parse failure -- it must still
      // surface as a clear, bounded failure, never be swallowed into a
      // `null` body that then crashes `response.ok` success handling
      // below with an unrelated TypeError.
      if (
        err instanceof Error &&
        err.message.startsWith("voice_api_client_aborted")
      ) {
        throw new VoiceApiError("VOICE_API_UNREACHABLE", err.message);
      }
      parsed = null;
    }

    if (!response.ok) {
      const envelope = (parsed ?? {}) as ApiErrorEnvelope;
      // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist (Codex reopen,
      // canonical 2026-10-03T22:41:06Z, "every non-2xx is treated as a
      // trustworthy domain decision"): `envelope.error?.code` present means
      // apps/api itself parsed this exact request and returned a structured
      // domain decision (e.g. `VOICE_DRAFT_STALE`) -- that is real evidence
      // the write never landed. Its ABSENCE means this response carries no
      // structured error body at all: an intermediary (reverse proxy, load
      // balancer) returning a bare 502/504, or any other opaque/malformed
      // reply apps/api itself never produced. That case is exactly as
      // ambiguous as `VOICE_API_UNREACHABLE` -- a response being received
      // from *something* is not evidence the application ever saw, let
      // alone rejected, this request -- so it gets its own distinct code
      // instead of silently defaulting to the generic `VOICE_API_ERROR`
      // label, which `dialogue-persist-port.ts`'s `isDefinitiveRejection`
      // check must treat as ambiguous (reconcile), never as a confirmed
      // rejection (fail closed immediately).
      throw new VoiceApiError(
        envelope.error?.code ?? "VOICE_API_UNSTRUCTURED_RESPONSE",
        envelope.error?.message ??
          `apps/api '${path}' returned HTTP ${response.status}.`,
      );
    }

    const data = (parsed as { data: unknown }).data;
    return (preserveWireKeys ? data : fromVoiceApiWire(data)) as T;
  }
}
