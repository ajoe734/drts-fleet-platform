import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Injectable, Logger, Optional } from "@nestjs/common";
import type { VoiceHandoffPublicStatus } from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import type { AssistFieldMap } from "../callcenter-assist/assist-fields";
import {
  buildAssistFieldsFromDialogue,
  summarizeDialogueSlots,
} from "../callcenter-assist/assist-voice-draft";
import { CallcenterAssistService } from "../callcenter-assist/callcenter-assist.service";
import {
  VoiceHandoffQueueService,
  type HandoffQueueItem,
} from "../callcenter/voice-handoff-queue.service";
import type { VoiceHangupReason } from "../callcenter/voice-cti.adapter";
import type { VoiceSessionRecord } from "./voice-booking.repository";
import { VoiceBookingRepository } from "./voice-booking.repository";
import {
  VoiceSessionRepository,
  type VoiceQueryExecutor,
} from "./voice-session.repository";
import {
  VoiceSessionService,
  confirmedMediaPatch,
} from "./voice-session.service";
import { VoiceCallbackService } from "./voice-callback.service";
import { VoiceContactService } from "./voice-contact.service";

export interface HandoffDraftSummary {
  draftVersion: number;
  slots: Record<string, unknown>;
  validationErrors?: string[];
}

export interface HandoffConfirmationProof {
  confirmationId: string;
  snapshotHash: string;
  confirmedAt?: string | null | undefined;
}

export interface HandoffRealOrderSummary {
  orderId: string;
  status: string;
  orderSource: string;
}

export interface HandoffUnknownReceiptSummary {
  commandId: string;
  intentId: string;
  action: string;
  status: "pending";
  payloadHash: string;
}

export interface HandoffCandidateSummary {
  field: string;
  rawText: string;
  candidate: string;
  candidates?: unknown[];
}

export interface HandoffSummary {
  handoffId: string;
  voiceSessionId: string;
  callId: string;
  reason: string;
  priority: "normal" | "urgent" | "emergency";
  nextResponsibleParty: string;
  draft: HandoffDraftSummary;
  proof: HandoffConfirmationProof | null;
  realOrder: HandoffRealOrderSummary | null;
  unknownReceipt: HandoffUnknownReceiptSummary | null;
  rawUtterances: string[];
  candidates: HandoffCandidateSummary[];
  createdAt: string;
}

export interface InitiateHandoffCommand {
  voiceSessionId: string;
  expectedSessionVersion: number;
  expectedLeaseEpoch: number;
  reason: string;
  priority?: "normal" | "urgent" | "emergency";
  nextResponsibleParty?: string;
  draft?: Partial<HandoffDraftSummary>;
  activeProof?: HandoffConfirmationProof | null;
  rawUtterances?: string[];
  candidates?: HandoffCandidateSummary[];
  callerPhone?: string;
}

/** Internal turn authority, not a caller-supplied HTTP command. The signal is
 * bounded by the gateway's deadline and must reach the final pre-CAS boundary. */
export interface HandoffTurnAdmission {
  readonly signal: AbortSignal;
  readonly inputEpoch: number;
  readonly resourceScopeId: string;
  readonly routeProfileVersion: number;
}

export interface InitiateHandoffResult {
  session: VoiceSessionRecord;
  handoffId: string;
  summary: HandoffSummary;
  queueItem: HandoffQueueItem;
  coordinatorClaims: {
    voiceSessionId: string;
    resourceScopeId: string;
    leaseEpoch: number;
    scopes: string[];
  };
}

export interface LateAiToolResultCommand {
  voiceSessionId: string;
  leaseEpoch: number;
  toolName: string;
  toolResult: unknown;
  callId?: string;
  initiatedAt?: string;
}

export interface LateAiToolResultOutcome {
  accepted: boolean;
  audited: boolean;
  reason?: string;
  auditEventId?: string;
}

export interface HandoffReturnOperator {
  actorId: string;
  actorType: string;
  realm: string;
  tenantId: string | null;
  principalId?: string | null;
  scopes: readonly string[];
}

export interface RecordHandoffInputCommand {
  voiceSessionId: string;
  expectedSessionVersion: number;
  speechText?: string;
  rawUtterance?: string;
}

export interface RecordHandoffInputResult {
  session: VoiceSessionRecord;
  invalidatedConfirmation: boolean;
  inputEpoch: number;
}

export interface CompleteHandoffCommand {
  voiceSessionId: string;
  handoffId: string;
  expectedSessionVersion: number;
  expectedLeaseEpoch: number;
  agentId: string;
  resourceScopeId: string;
  expectedBridgeAttempt: number;
  pbx?: { routeProfileVersion: number; proof: PbxHandoffBridgeProof };
}

export interface PbxHandoffBridgeProof {
  carrierChannelId: string;
  agentChannelId: string;
  relayChannelId: string;
  bridgeId: string;
  endpointName: string;
}

export interface PbxInstanceIdentity {
  entityId: string;
  startedAt: string;
  nodeName?: string;
}

export interface PbxCarrierRecoveryProof {
  carrierChannelId: string;
  carrierLegId: string;
  channelCreatedAt: string;
  instance: PbxInstanceIdentity;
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

export interface VerifyPbxHandoffOwnerCommand {
  voiceSessionId: string;
  handoffId: string;
  resourceScopeId: string;
  routeProfileVersion: number;
  leaseEpoch: number;
  expectedBridgeAttempt: number;
  agentId: string;
  carrierChannelId: string;
  proof?: PbxHandoffBridgeProof | undefined;
}

type PbxCompletionCommand = CompleteHandoffCommand & {
  pbx: NonNullable<CompleteHandoffCommand["pbx"]>;
};

type StoredPbxAttemptProof = {
  bridgeAttempt: number;
  agentId: string;
  leaseEpoch: number;
  sessionVersion: number;
  proof: unknown;
};

function pbxAttemptProof(
  summary: unknown,
  field: "pbxPreparedBridge" | "pbxDialOrigin" | "pbxDialPlan",
): StoredPbxAttemptProof | undefined {
  const value = handoffSummaryFields(summary)[field];
  if (!value || typeof value !== "object") return;
  const candidate = value as StoredPbxAttemptProof;
  if (
    Number.isSafeInteger(candidate.bridgeAttempt) &&
    typeof candidate.agentId === "string" &&
    Number.isSafeInteger(candidate.leaseEpoch) &&
    Number.isSafeInteger(candidate.sessionVersion)
  )
    return candidate;
}

function expectedPbxBridge(
  command: PbxCompletionCommand,
): StoredPbxAttemptProof {
  return {
    bridgeAttempt: command.expectedBridgeAttempt,
    agentId: command.agentId,
    leaseEpoch: command.expectedLeaseEpoch,
    sessionVersion: command.expectedSessionVersion,
    proof: command.pbx.proof,
  };
}

type PbxHandoffSessionBinding = Omit<
  VerifyPbxHandoffOwnerCommand,
  "handoffId" | "expectedBridgeAttempt" | "agentId" | "proof"
>;

function matchesPbxBinding(
  session: VoiceSessionRecord,
  binding: PbxHandoffSessionBinding,
): boolean {
  return (
    binding.resourceScopeId === session.resourceScopeId &&
    session.routeProfileVersion === binding.routeProfileVersion &&
    session.providerCallId === binding.carrierChannelId &&
    session.leaseEpoch === binding.leaseEpoch
  );
}

function matchesPbxHandoffItem(
  session: VoiceSessionRecord | null,
  item: HandoffQueueItem,
  binding: PbxHandoffSessionBinding,
): session is VoiceSessionRecord {
  return (
    session !== null &&
    item.voiceSessionId === session.voiceSessionId &&
    item.callId === session.callId &&
    item.resourceScopeId === session.resourceScopeId &&
    matchesPbxBinding(session, binding)
  );
}

function matchesActivePbxSession(
  session: VoiceSessionRecord | null,
  item: HandoffQueueItem,
  binding: PbxHandoffSessionBinding,
): session is VoiceSessionRecord {
  return (
    matchesPbxHandoffItem(session, item, binding) &&
    session.mediaState === "active"
  );
}

/** Closing after a confirmed hangup only. A call that began waiting before
 * #4418 is still saved as `connecting`, but the PBX reports a hangup only
 * for a call whose media was attached. The recovery scan is not included: it
 * binds active calls only. */
function matchesEndedPbxCaller(
  session: VoiceSessionRecord | null,
  item: HandoffQueueItem,
  command: PbxHandoffSessionBinding & { recovery?: unknown },
): session is VoiceSessionRecord {
  return (
    matchesPbxHandoffItem(session, item, command) &&
    (session.mediaState === "active" ||
      (session.mediaState === "connecting" &&
        !command.recovery &&
        isWaitingOrPendingHandoffSession(session)))
  );
}

function isWaitingOrPendingHandoffSession(
  session: VoiceSessionRecord,
): boolean {
  const isLegacyPending =
    (session.controlOwner === "handoff" ||
      session.controlOwner === "coordinator") &&
    session.dialogState === "handoff_pending";
  const isActiveWait =
    session.controlOwner === "ai" && session.dialogState === "handoff_wait";
  return isLegacyPending || isActiveWait;
}

type ClosePbxHandoffCarrierCommand = PbxHandoffSessionBinding & {
  carrierLegId: string;
  occurredAt: string;
  recovery?: {
    principalId: string;
    proof: PbxCarrierRecoveryProof;
    observedInstance: PbxInstanceIdentity;
  };
};

export const PBX_DIAL_FAILURES = [
  "busy",
  "no_answer",
  "agent_ended",
  "unavailable",
  "setup_failed",
] as const;
export type PbxDialFailure = (typeof PBX_DIAL_FAILURES)[number];

function assignedPbxEndpoint(
  brandId: string,
  agentId: string,
): string | undefined {
  let entries: unknown;
  try {
    entries = JSON.parse(
      process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS ?? "[]",
    );
  } catch {
    return;
  }
  if (!Array.isArray(entries)) return;
  const configured = entries.filter(
    (entry) =>
      entry && entry.brandId === brandId && entry.operatorId === agentId,
  );
  if (configured.length !== 1) return;
  const endpoint = configured[0].endpointName;
  if (
    typeof endpoint !== "string" ||
    !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(endpoint) ||
    entries.some(
      (entry) =>
        entry &&
        entry.endpointName === endpoint &&
        entry.operatorId !== agentId,
    )
  )
    return;
  return endpoint;
}

export async function findHandoffCarrierLeg(
  session: VoiceSessionRecord,
  executor: VoiceQueryExecutor,
): Promise<string | null> {
  const found = await executor.query<{ leg_id: string }>(
    `SELECT leg_id FROM voice.call_leg
     WHERE voice_session_id = $1 AND provider_account_id = $2 AND provider_leg_id = $3
       AND leg_role = 'inbound_carrier' AND ended_at IS NULL LIMIT 2`,
    [session.voiceSessionId, session.providerAccountId, session.providerCallId],
  );
  return found.rows.length === 1 ? (found.rows[0]?.leg_id ?? null) : null;
}

/** The same leg once a hangup has ended it. */
async function findEndedHandoffCarrierLeg(
  session: VoiceSessionRecord,
  executor: VoiceQueryExecutor,
): Promise<{ carrierLegId: string; occurredAt: string } | null> {
  const found = await executor.query<{
    leg_id: string;
    ended_at: Date | string;
  }>(
    `SELECT leg_id, ended_at FROM voice.call_leg
     WHERE voice_session_id = $1 AND provider_account_id = $2 AND provider_leg_id = $3
       AND leg_role = 'inbound_carrier' AND ended_at IS NOT NULL LIMIT 1`,
    [session.voiceSessionId, session.providerAccountId, session.providerCallId],
  );
  const leg = found.rows[0];
  return leg
    ? {
        carrierLegId: leg.leg_id,
        occurredAt: new Date(leg.ended_at).toISOString(),
      }
    : null;
}

function handoffSummaryFields(summary: unknown): Record<string, unknown> {
  return summary && typeof summary === "object" && !Array.isArray(summary)
    ? (summary as Record<string, unknown>)
    : {};
}

/**
 * Returns true when durable server-persisted PBX handoff evidence shows an
 * active or unretired PBX bridge/leg on this handoff. Client-supplied flags
 * such as `simulated` must never override this check (Doc 3 §8.2).
 */
function hasUnretiredPbxHandoffBridge(item: HandoffQueueItem): boolean {
  const summary = handoffSummaryFields(item.summary);
  if (
    (summary.pbxBridge !== undefined && summary.pbxBridge !== null) ||
    (summary.pbxCarrierRecovery !== undefined &&
      summary.pbxCarrierRecovery !== null)
  ) {
    return true;
  }
  for (const field of [
    "pbxPreparedBridge",
    "pbxDialOrigin",
    "pbxDialPlan",
  ] as const) {
    const proof = pbxAttemptProof(summary, field);
    if (proof && proof.bridgeAttempt === item.bridgeAttempts) {
      return true;
    }
  }
  return false;
}

/** A reserved attempt is `bridging` in the queue both while the phone rings
 * and while a human takes over (contract §8.1). A takeover from the AI stores
 * `connecting`. A caller who never waited with the AI has a coordinator from
 * the start, which only the session shows. */
export function resolvePublicHandoffStatus(
  item: Pick<HandoffQueueItem, "status" | "handoffStatus" | "mediaAckAt">,
  session?: Pick<VoiceSessionRecord, "controlOwner"> | null,
): VoiceHandoffPublicStatus {
  const mediaAcked = Boolean(item.mediaAckAt);
  const effectiveRaw =
    item.handoffStatus &&
    !(item.handoffStatus === "queued" && item.status !== "queued")
      ? item.handoffStatus
      : item.status;

  switch (effectiveRaw) {
    case "requested":
      return "requested";
    case "queued":
    case "unanswered":
      return "queued";
    case "assigned":
    case "ringing":
    case "bridging":
      return item.status === "bridging" &&
        session &&
        session.controlOwner !== "ai"
        ? "connecting"
        : "ringing";
    case "connecting":
      return "connecting";
    case "connected":
    case "completed":
      return mediaAcked ? "connected" : "connecting";
    case "cancelled":
      return "cancelled";
    case "unavailable":
    case "failed":
      return "unavailable";
    case "caller_dropped":
    case "agent_dropped":
    case "recovering":
      return "recovering";
    default:
      return "queued";
  }
}

function isPublicHandoffCancellable(
  status: VoiceHandoffPublicStatus,
  session:
    | Pick<VoiceSessionRecord, "controlOwner" | "dialogState">
    | null
    | undefined,
): boolean {
  if (
    session &&
    (session.controlOwner !== "ai" || session.dialogState === "closed")
  )
    return false;
  return (
    status === "requested" ||
    status === "queued" ||
    status === "ringing" ||
    // The AI has the caller again after a takeover that failed.
    (status === "recovering" && session?.controlOwner === "ai")
  );
}

type PbxCallbackBinding = VerifyPbxHandoffOwnerCommand & {
  servicePrincipalId: string;
};

interface PbxCallbackPolicy {
  brandId: string;
  routeProfileVersion: number;
  policyId: string;
  audioSha256: string;
  format: string;
  windowSeconds: number;
}

interface StoredPbxCallbackOffer {
  offerId: string;
  carrierLegId: string;
  callerRevision: number;
  agentId: string;
  servicePrincipalId: string;
  bridgeAttempt: number;
  leaseEpoch: number;
  issuedAt: number;
  expiresAt: number;
  policy: PbxCallbackPolicy;
}

export interface PbxCallbackConsentEvidence {
  offerId: string;
  audioSha256: string;
  playback: {
    sessionId: string;
    carrierChannelId: string;
    carrierLegId: string;
    markerId: string;
    occurredAt: string;
    asteriskId: string;
  };
  input: {
    sessionId: string;
    carrierChannelId: string;
    carrierLegId: string;
    sourceEventId: string;
    digit: "1";
    durationMs: number;
    occurredAt: string;
    asteriskId: string;
  };
}

function pbxCallbackPolicy(
  brandId: string,
  routeProfileVersion: number,
): PbxCallbackPolicy | undefined {
  try {
    const configured: unknown = JSON.parse(
      process.env.VOICE_PBX_CALLBACK_OFFER_POLICIES ?? "[]",
    );
    if (!Array.isArray(configured)) return;
    const matches = configured.filter(
      (row: Partial<PbxCallbackPolicy> | null) =>
        row?.brandId === brandId &&
        row.routeProfileVersion === routeProfileVersion,
    );
    if (matches.length !== 1) return;
    const row = matches[0] as Partial<PbxCallbackPolicy>;
    if (
      typeof row.policyId !== "string" ||
      !row.policyId.trim() ||
      typeof row.audioSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(row.audioSha256) ||
      (row.format !== "ulaw" && row.format !== "alaw") ||
      typeof row.windowSeconds !== "number" ||
      !Number.isSafeInteger(row.windowSeconds) ||
      row.windowSeconds < 60 ||
      row.windowSeconds > 3_600
    )
      return;
    return {
      brandId,
      routeProfileVersion,
      policyId: row.policyId,
      audioSha256: row.audioSha256,
      format: row.format,
      windowSeconds: row.windowSeconds,
    };
  } catch {
    return;
  }
}

function storedPbxCallbackOffer(
  item: HandoffQueueItem,
): StoredPbxCallbackOffer | undefined {
  const offer = handoffSummaryFields(
    handoffSummaryFields(item.summary).pbxCallbackOffer,
  );
  const policy = handoffSummaryFields(offer.policy);
  if (
    typeof offer.offerId !== "string" ||
    typeof offer.carrierLegId !== "string" ||
    typeof offer.callerRevision !== "number" ||
    typeof offer.agentId !== "string" ||
    typeof offer.servicePrincipalId !== "string" ||
    typeof offer.bridgeAttempt !== "number" ||
    typeof offer.leaseEpoch !== "number" ||
    typeof offer.issuedAt !== "number" ||
    typeof offer.expiresAt !== "number" ||
    typeof policy.policyId !== "string" ||
    typeof policy.brandId !== "string" ||
    typeof policy.routeProfileVersion !== "number" ||
    typeof policy.audioSha256 !== "string" ||
    typeof policy.format !== "string" ||
    typeof policy.windowSeconds !== "number"
  )
    return;
  return {
    offerId: offer.offerId,
    carrierLegId: offer.carrierLegId,
    callerRevision: offer.callerRevision,
    agentId: offer.agentId,
    servicePrincipalId: offer.servicePrincipalId,
    bridgeAttempt: offer.bridgeAttempt,
    leaseEpoch: offer.leaseEpoch,
    issuedAt: offer.issuedAt,
    expiresAt: offer.expiresAt,
    policy: {
      policyId: policy.policyId,
      brandId: policy.brandId,
      routeProfileVersion: policy.routeProfileVersion,
      audioSha256: policy.audioSha256,
      format: policy.format,
      windowSeconds: policy.windowSeconds,
    },
  };
}

export interface PostBridgeDropCommand {
  voiceSessionId: string;
  handoffId: string;
  hangupReason: VoiceHangupReason;
  callerStillConnected: boolean;
  expectedSessionVersion: number | undefined;
  expectedLeaseEpoch: number;
  resourceScopeId: string;
  expectedBridgeAttempt: number;
  agentId?: string | undefined;
  pbx?: { routeProfileVersion: number; proof: PbxHandoffBridgeProof };
}

export interface PostBridgeDropResult {
  callerStillConnected: boolean;
  redispatched: boolean;
  sessionClosed: boolean;
  session?: VoiceSessionRecord;
}

/**
 * SD §5.4 / §12.5 Coordinator for human handoff and queue control.
 *
 * Requirements:
 * 1. Owner lease atomic transfer:
 *    - Fencing checks sessionVersion and leaseEpoch.
 *    - Updates controlOwner to "coordinator" and increments leaseEpoch.
 *    - Old AI worker cannot make further mutations.
 * 2. Minimal coordinator capability:
 *    - Only allowed to read, play wait audio, collect callback consent, invalidate confirmation.
 *    - Coordinator CANNOT create booking orders (order_create_bound is strictly excluded).
 * 3. 真人與 AI 不可同時寫:
 *    - Stale AI tool results arriving after handoff are audited for compliance,
 *      but REJECTED from executing commands or mutating state.
 *    - Stale AI cannot mint new epochs.
 * 4. Queue / Unanswered / Post-bridge drop & redispatch:
 *    - CTI bridge uncertainty keeps status pending.
 *    - Unanswered transitions to unanswered.
 *    - Post-bridge drop: if agent hangs up and caller is still connected, redispatches.
 * 5. Comprehensive handoff summary:
 *    - draft, proof, real order, unknown receipt, raw utterances, candidates, next responsible party.
 * 6. Customer speech during handoff safely invalidates confirmation without creating orders.
 */
const handoffEnqueueSignal = new AsyncLocalStorage<AbortSignal>();

/** Propagate an AbortSignal to `enqueueWaitingHandoff` without altering its command payload. */
export function runWithHandoffEnqueueSignal<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  return signal ? handoffEnqueueSignal.run(signal, work) : work();
}

@Injectable()
export class VoiceHandoffService {
  private readonly logger = new Logger(VoiceHandoffService.name);

  constructor(
    private readonly sessionRepository: VoiceSessionRepository,
    private readonly sessionService: VoiceSessionService,
    private readonly bookingRepository: VoiceBookingRepository,
    private readonly handoffQueueService: VoiceHandoffQueueService,
    @Optional() private readonly auditService?: AuditNotificationService,
    @Optional() private readonly assistService?: CallcenterAssistService,
    @Optional() private readonly callbackService?: VoiceCallbackService,
    @Optional() private readonly contactService?: VoiceContactService,
  ) {}

  /**
   * CALLCENTER-AI-ASSIST-20261111: what the AI had already collected, read
   * from its own persisted dialogue snapshot. The handoff tool call carries
   * only a reason, so without this the human agent started from an empty
   * form. Best effort: a missing key or snapshot never blocks the handoff.
   */
  private async collectedFields(
    voiceSessionId: string,
  ): Promise<AssistFieldMap> {
    try {
      const restoration =
        await this.sessionService.getDialogueSnapshotRestoration(
          voiceSessionId,
        );
      return buildAssistFieldsFromDialogue(
        restoration?.snapshot?.content ?? null,
      );
    } catch (error) {
      this.logger.warn(
        `Handoff ${voiceSessionId}: dialogue snapshot unavailable for the agent draft: ${error instanceof Error ? error.message : String(error)}`,
      );
      return {};
    }
  }

  private withEnqueueTransaction<T>(
    persist: (executor?: VoiceQueryExecutor) => Promise<T>,
  ): Promise<T> {
    if (!this.handoffQueueService.durable) return persist();
    return this.sessionRepository.withTransaction(async (executor) => {
      // Match queue mutations. Let a blocked enqueue fail inside the tool
      // deadline so the caller receives a result and the transaction ends.
      await executor.query("SET LOCAL lock_timeout = '3s'");
      return persist(executor);
    });
  }

  /**
   * Queue the caller, unless they have already hung up. A hangup that is
   * handled while this request is on its way finds no item, so it closes the
   * call by itself (`closeWithoutHandoff`). Both sides hold the session row:
   * either the hangup sees this item, or `persist` finds the call closed.
   * A call whose leg was ended before hangups closed the call is still open.
   * Its item is dropped here, before any operator can read it.
   */
  private async enqueueCaller<
    T extends { session: VoiceSessionRecord; queueItem: HandoffQueueItem },
  >(persist: (executor?: VoiceQueryExecutor) => Promise<T>): Promise<T> {
    let reportClosed: (() => void) | undefined;
    const queued = await this.withEnqueueTransaction(async (executor) => {
      const result = await persist(executor);
      const { session, queueItem } = result;
      if (!executor || (await findHandoffCarrierLeg(session, executor)))
        return result;
      const ended = await findEndedHandoffCarrierLeg(session, executor);
      if (!ended) return result;
      await this.handoffQueueService.mutateItemWith(
        queueItem.handoffId,
        async (item) => {
          reportClosed = await this.closeEndedCaller(
            session,
            { ...ended, legAlreadyEnded: true },
            executor,
          );
          return {
            result: undefined,
            // As `finishCallDropWith` leaves an item whose caller hung up.
            next: {
              ...item,
              status: "caller_dropped",
              lastError: "caller_hangup:caller_hangup",
            },
          };
        },
        executor,
      );
      return result;
    });
    if (!reportClosed) return queued;
    reportClosed();
    throw new ApiRequestError(
      404,
      "VOICE_SESSION_NOT_FOUND",
      "The caller hung up before the handoff was queued.",
    );
  }

  /** Returns the metrics report to run once the transaction has committed. */
  private async closeEndedCaller(
    session: VoiceSessionRecord,
    ended: {
      carrierLegId: string;
      occurredAt: string;
      legAlreadyEnded?: true;
      recordingEndsWithRecorder?: true;
    },
    executor: VoiceQueryExecutor,
  ): Promise<() => void> {
    let report: () => void = () => undefined;
    await this.sessionService.closeSessionWithFinalizeRecording(
      {
        voiceSessionId: session.voiceSessionId,
        expectedSessionVersion: session.sessionVersion,
        expectedLeaseEpoch: session.leaseEpoch,
        pbxCarrierLegId: ended.carrierLegId,
        pbxCarrierLegAlreadyEnded: ended.legAlreadyEnded,
        recordingEndsWithRecorder: ended.recordingEndsWithRecorder,
        closeEvent: {
          occurredAt: ended.occurredAt,
          source: "pbx_handoff",
          payload: {
            carrierChannelId: session.providerCallId,
            carrierLegId: ended.carrierLegId,
          },
        },
      },
      {
        executor,
        afterCommit: (callback) => {
          report = callback;
        },
      },
    );
    return report;
  }

  /**
   * SD §5.4 / §12.5: Atomically transition control from AI to Handoff Coordinator.
   */
  async initiateHandoff(
    command: InitiateHandoffCommand,
    admission?: HandoffTurnAdmission,
  ): Promise<InitiateHandoffResult> {
    admission?.signal.throwIfAborted();
    const session = await this.sessionRepository.findSessionById(
      command.voiceSessionId,
    );
    // Promise.race in the gateway does not cancel this continuation. Check
    // after the actual repository await, not merely in the caller's port.
    admission?.signal.throwIfAborted();
    if (!session) {
      throw new ApiRequestError(
        404,
        "VOICE_SESSION_NOT_FOUND",
        `Voice session '${command.voiceSessionId}' not found.`,
      );
    }

    if (
      admission &&
      (session.voiceSessionId !== command.voiceSessionId ||
        session.resourceScopeId !== admission.resourceScopeId ||
        session.routeProfileVersion !== admission.routeProfileVersion ||
        session.inputEpoch !== admission.inputEpoch ||
        session.controlOwner !== "ai" ||
        session.dialogState === "closed")
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_DRAFT_STALE",
        "The admitted handoff turn no longer owns this session input.",
      );
    }

    if (session.dialogState === "closed") {
      throw new ApiRequestError(
        404,
        "VOICE_SESSION_NOT_FOUND",
        "The call ended before the handoff was queued.",
      );
    }

    // Fencing checks: caller must match expected lease epoch and session version
    if (session.leaseEpoch !== command.expectedLeaseEpoch) {
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        "Lease epoch no longer matches the session owner.",
      );
    }
    if (session.sessionVersion !== command.expectedSessionVersion) {
      throw new ApiRequestError(
        409,
        "VOICE_DRAFT_STALE",
        "Session revision changed; reload before handoff.",
      );
    }
    if (
      session.controlOwner !== "ai" &&
      session.controlOwner !== "coordinator" &&
      session.controlOwner !== "handoff"
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        `Cannot initiate handoff from controlOwner '${session.controlOwner}'.`,
      );
    }

    const collected = await this.collectedFields(session.voiceSessionId);
    const result = await this.enqueueCaller((executor) =>
      this.transferToCoordinator(
        command,
        session,
        collected,
        admission,
        executor,
      ),
    );
    if (this.assistService) {
      await this.assistService
        .seedFromVoiceHandoff({
          callId: session.callId,
          handoffId: result.handoffId,
          voiceSessionId: session.voiceSessionId,
          fields: collected,
        })
        .catch(() => {
          this.logger.warn(
            `Handoff ${result.handoffId}: agent draft could not be prefilled.`,
          );
        });
    }

    return result;
  }

  private async transferToCoordinator(
    command: InitiateHandoffCommand,
    session: VoiceSessionRecord,
    collected: AssistFieldMap,
    admission?: HandoffTurnAdmission,
    executor?: VoiceQueryExecutor,
  ): Promise<InitiateHandoffResult> {
    // A keypress may refresh an existing item. Lock it before the session
    // CAS, in the same order as cancel and takeover.
    const existingHandoff = await this.handoffQueueService.findActiveForSession(
      session.voiceSessionId,
      executor,
      executor !== undefined,
    );
    const nextLeaseEpoch = session.leaseEpoch + 1;

    // Last cancellable boundary: no await between this check and starting CAS.
    // Once CAS has been sent, abort cannot prove rollback. A successful CAS
    // must still complete its handoff/queue result; never drop accepted work
    // merely because the gateway has stopped awaiting this operation.
    admission?.signal.throwIfAborted();
    // Atomic CAS transfer of controlOwner to coordinator with new leaseEpoch
    const updatedSession = await this.sessionRepository.casUpdateSessionControl(
      session.voiceSessionId,
      session.sessionVersion,
      {
        controlOwner: "coordinator",
        leaseEpoch: nextLeaseEpoch,
        dialogState: "handoff_pending",
        pendingInput: false,
        ...confirmedMediaPatch(session),
      },
      executor,
    );

    if (!updatedSession) {
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        "Session was modified concurrently during handoff transfer.",
      );
    }

    // Determine active confirmation proof if any
    let proof: HandoffConfirmationProof | null = command.activeProof ?? null;
    if (!proof) {
      const activeConf = await this.bookingRepository.findActiveConfirmation(
        command.voiceSessionId,
        command.draft?.draftVersion ?? 1,
        "create_owned_order",
        executor,
      );
      if (activeConf) {
        proof = {
          confirmationId: activeConf.confirmationId,
          snapshotHash: activeConf.snapshotHash,
          confirmedAt: activeConf.confirmedAt,
        };
      }
    }

    // Determine pending receipts or existing real order
    const pendingReceipts =
      await this.sessionRepository.findPendingReceiptsForSession(
        session.voiceSessionId,
        executor,
      );

    let unknownReceipt: HandoffUnknownReceiptSummary | null = null;
    let realOrder: HandoffRealOrderSummary | null = null;

    for (const r of pendingReceipts) {
      if (r.status === "pending") {
        unknownReceipt = {
          commandId: r.commandId,
          intentId: r.intentId,
          action: r.action,
          status: "pending",
          payloadHash: r.payloadHash,
        };
      } else if (r.status === "succeeded" && r.orderId) {
        realOrder = {
          orderId: r.orderId,
          status: "created",
          orderSource: "phone",
        };
      }
    }

    const handoffId = existingHandoff?.handoffId ?? randomUUID();
    const nextResponsibleParty = command.nextResponsibleParty ?? "human_agent";
    const collectedEntries = Object.entries(collected);

    // Assemble comprehensive handoff summary (SD §12.5)
    const summary: HandoffSummary = {
      handoffId,
      voiceSessionId: session.voiceSessionId,
      callId: session.callId,
      reason: command.reason,
      priority: command.priority ?? "normal",
      nextResponsibleParty,
      draft: {
        draftVersion: command.draft?.draftVersion ?? 1,
        slots: command.draft?.slots ?? summarizeDialogueSlots(collected),
        validationErrors: command.draft?.validationErrors ?? [],
      },
      proof,
      realOrder,
      unknownReceipt,
      rawUtterances:
        command.rawUtterances ??
        collectedEntries.flatMap(([, value]) =>
          value.rawText ? [value.rawText] : [],
        ),
      candidates:
        command.candidates ??
        collectedEntries
          .filter(
            ([, value]) =>
              value.status === "uncertain" || value.candidates.length,
          )
          .map(([field, value]) => ({
            field,
            rawText: value.rawText ?? value.value,
            candidate: value.value,
            candidates: value.candidates,
          })),
      createdAt: new Date().toISOString(),
    };

    // Enqueue into human handoff queue
    const queueItem = await this.handoffQueueService.enqueue(
      {
        handoffId,
        voiceSessionId: session.voiceSessionId,
        callId: session.callId,
        resourceScopeId: session.resourceScopeId,
        priority: command.priority,
        reason: command.reason,
        summary,
      },
      executor,
    );

    // Minimal coordinator capability scopes (SD §5.4/§12.5)
    // Coordinator can query receipts, request handoff, execute session interactions,
    // but CANNOT create booking orders (order_create_bound strictly excluded!)
    const coordinatorClaims = {
      voiceSessionId: session.voiceSessionId,
      resourceScopeId: session.resourceScopeId,
      leaseEpoch: nextLeaseEpoch,
      scopes: ["session_execute", "order_read_bound", "handoff_request"],
    };

    return {
      session: updatedSession,
      handoffId,
      summary,
      queueItem,
      coordinatorClaims,
    };
  }

  /**
   * VOICE-LLM-REDESIGN-20261207: Enqueue human handoff in waiting mode while
   * keeping `controlOwner = 'ai'` so the caller can continue read-only
   * queries, callback setup, or `cancel_handoff` before media takeover begins.
   */
  async enqueueWaitingHandoff(command: {
    voiceSessionId: string;
    initiatedBy: "customer_request" | "assistant_judgment";
    reasonSummary: string;
    customerGoal: string;
    expectedLeaseEpoch: number;
    signal?: AbortSignal;
  }): Promise<{
    handoffRef: string;
    handoffVersion: number;
    status: VoiceHandoffPublicStatus;
    conversationMode: string;
    canCancel: boolean;
    session: VoiceSessionRecord;
    queueItem: HandoffQueueItem;
  }> {
    const readSession = async (executor?: VoiceQueryExecutor) => {
      const session = await this.sessionRepository.findSessionById(
        command.voiceSessionId,
        executor,
        executor !== undefined,
      );
      if (!session || session.dialogState === "closed") {
        throw new ApiRequestError(
          404,
          "VOICE_SESSION_NOT_FOUND",
          "Voice session unavailable.",
        );
      }
      if (session.leaseEpoch !== command.expectedLeaseEpoch) {
        throw new ApiRequestError(
          409,
          "VOICE_SESSION_NOT_OWNER",
          "Lease epoch changed before handoff enqueue.",
        );
      }

      return session;
    };

    const initial = await readSession();
    // Snapshot restoration uses the pool. Finish it before holding a client
    // or a row lock, even when the pool has only one connection.
    const collected = await this.collectedFields(initial.voiceSessionId);

    const persist = async (executor?: VoiceQueryExecutor) => {
      // Serialize concurrent requests on the session. After waiting for a
      // winner, check its lease and reuse its open item. Read the queue
      // without FOR UPDATE: cancellation and takeover lock the item first.
      const session = executor ? await readSession(executor) : initial;
      const existing = await this.handoffQueueService.findActiveForSession(
        session.voiceSessionId,
        executor,
      );
      if (existing) return { session, queueItem: existing, created: false };

      if (session.controlOwner !== "ai") {
        throw new ApiRequestError(
          409,
          "VOICE_SESSION_NOT_OWNER",
          `Cannot enqueue waiting handoff while owned by '${session.controlOwner}'.`,
        );
      }

      // Keep the original version so a competing edit still wins the CAS.
      const activeSignal = command.signal ?? handoffEnqueueSignal.getStore();
      activeSignal?.throwIfAborted();
      const updatedSession =
        await this.sessionRepository.casUpdateSessionControl(
          session.voiceSessionId,
          initial.sessionVersion,
          {
            dialogState: "handoff_wait",
            conversationMode: "handoff_wait",
            controlOwner: "ai",
            confirmationState: "invalidated",
            activeConfirmationId: null,
            invalidateConfirmationsForHandoffWait: true,
            // The worker runs a call's tools only once its media leg is up
            // and bridged, so this request also confirms the media. A call
            // that has sent no control event yet has no earlier write.
            ...confirmedMediaPatch(session),
          },
          executor,
        );
      if (!updatedSession) {
        throw new ApiRequestError(
          409,
          "VOICE_DRAFT_STALE",
          "Session modified concurrently while enqueueing handoff.",
        );
      }

      const handoffId = randomUUID();
      const summary: HandoffSummary = {
        handoffId,
        voiceSessionId: session.voiceSessionId,
        callId: session.callId,
        reason: `${command.initiatedBy}: ${command.reasonSummary}`,
        priority: "normal",
        nextResponsibleParty: "human_agent",
        draft: {
          draftVersion: 1,
          slots: summarizeDialogueSlots(collected),
          validationErrors: [],
        },
        proof: null,
        realOrder: null,
        unknownReceipt: null,
        rawUtterances: [],
        candidates: [],
        createdAt: new Date().toISOString(),
      };
      const queueItem = await this.handoffQueueService.enqueue(
        {
          handoffId,
          voiceSessionId: session.voiceSessionId,
          callId: session.callId,
          resourceScopeId: session.resourceScopeId,
          priority: "normal",
          reason: command.reasonSummary,
          summary: {
            ...summary,
            initiatedBy: command.initiatedBy,
            customerGoal: command.customerGoal,
          },
        },
        executor,
      );
      return { session: updatedSession, queueItem, created: true };
    };

    const { session, queueItem, created } = await this.enqueueCaller(persist);
    if (created && this.assistService) {
      await this.assistService
        .seedFromVoiceHandoff({
          callId: session.callId,
          handoffId: queueItem.handoffId,
          voiceSessionId: session.voiceSessionId,
          fields: collected,
        })
        .catch(() => undefined);
    }
    const status = resolvePublicHandoffStatus(queueItem, session);
    return {
      handoffRef: queueItem.handoffId,
      handoffVersion: Math.max(1, session.sessionVersion),
      status,
      conversationMode: session.conversationMode ?? "handoff_wait",
      canCancel: isPublicHandoffCancellable(status, session),
      session,
      queueItem,
    };
  }

  /**
   * Cancels a waiting/ringing handoff before takeover starts. Succeeds even if
   * an operator claimed the queue item (`assigned`) or the phone already rings
   * (`bridging`). `beginTakeover` takes the session from the AI and stores
   * `connecting` under the same row locks, so only one of the two succeeds:
   * returns `TOO_LATE_CONNECTING` after a takeover (contract §8.3).
   */
  async cancelHandoff(command: {
    voiceSessionId: string;
    handoffRef: string;
    expectedLeaseEpoch?: number;
    replacedByCallbackId?: string;
    executor?: VoiceQueryExecutor;
  }): Promise<
    | {
        ok: true;
        handoffRef: string;
        status: "cancelled";
        session: VoiceSessionRecord;
      }
    | {
        ok: false;
        errorCode:
          | "TOO_LATE_CONNECTING"
          | "RESOURCE_NOT_ACCESSIBLE"
          | "OWNER_CHANGED";
        message: string;
      }
  > {
    const item = await this.handoffQueueService.getHandoffItem(
      command.handoffRef,
    );
    if (!item || item.voiceSessionId !== command.voiceSessionId) {
      return {
        ok: false,
        errorCode: "RESOURCE_NOT_ACCESSIBLE",
        message: "Handoff reference not found for this session.",
      };
    }

    return this.handoffQueueService.mutateItemWith<
      | {
          ok: true;
          handoffRef: string;
          status: "cancelled";
          session: VoiceSessionRecord;
        }
      | {
          ok: false;
          errorCode:
            | "TOO_LATE_CONNECTING"
            | "RESOURCE_NOT_ACCESSIBLE"
            | "OWNER_CHANGED";
          message: string;
        }
    >(
      command.handoffRef,
      async (lockedItem, executor) => {
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          executor !== undefined,
        );
        // A late withdrawal must not open a call again that has ended.
        if (!session || session.dialogState === "closed") {
          return {
            result: {
              ok: false as const,
              errorCode: "RESOURCE_NOT_ACCESSIBLE" as const,
              message: "Session not found or already ended.",
            },
            next: null,
          };
        }
        if (
          session.controlOwner !== "ai" ||
          lockedItem.status === "connected" ||
          lockedItem.status === "completed" ||
          lockedItem.handoffStatus === "connecting" ||
          lockedItem.handoffStatus === "connected"
        ) {
          return {
            result: {
              ok: false as const,
              errorCode: "TOO_LATE_CONNECTING" as const,
              message:
                "Human agent takeover is already connecting or connected.",
            },
            next: null,
          };
        }
        if (
          command.expectedLeaseEpoch !== undefined &&
          session.leaseEpoch !== command.expectedLeaseEpoch
        ) {
          return {
            result: {
              ok: false as const,
              errorCode: "OWNER_CHANGED" as const,
              message: "Lease epoch changed before cancel.",
            },
            next: null,
          };
        }
        if (
          lockedItem.status === "cancelled" ||
          lockedItem.handoffStatus === "cancelled"
        ) {
          return {
            result: {
              ok: true as const,
              handoffRef: lockedItem.handoffId,
              status: "cancelled" as const,
              session,
            },
            next: null,
          };
        }

        const updatedSession =
          await this.sessionRepository.casUpdateSessionControl(
            session.voiceSessionId,
            session.sessionVersion,
            {
              dialogState: command.replacedByCallbackId
                ? "callback_pending"
                : "collecting",
              conversationMode: command.replacedByCallbackId
                ? "active"
                : "active",
              controlOwner: "ai",
            },
            executor,
          );
        if (!updatedSession) {
          return {
            result: {
              ok: false as const,
              errorCode: "OWNER_CHANGED" as const,
              message: "Session changed concurrently during handoff cancel.",
            },
            next: null,
          };
        }

        return {
          result: {
            ok: true as const,
            handoffRef: lockedItem.handoffId,
            status: "cancelled" as const,
            session: updatedSession,
          },
          next: {
            ...lockedItem,
            status: "cancelled",
            handoffStatus: "cancelled",
            assignedAgentId: null,
            cancelledAt: new Date().toISOString(),
            ...(command.replacedByCallbackId
              ? { replacedByCallbackId: command.replacedByCallbackId }
              : {}),
          },
        };
      },
      command.executor,
    );
  }

  /**
   * Coordinator takeover barrier: atomically fences AI, increments leaseEpoch,
   * sets `controlOwner = 'coordinator'`, and rebinds the same handoff attempt
   * to the new lease (`reboundLeaseEpoch`).
   */
  async beginTakeover(command: {
    voiceSessionId: string;
    handoffRef: string;
    agentId: string;
    expectedLeaseEpoch: number;
  }): Promise<{
    session: VoiceSessionRecord;
    handoff: HandoffQueueItem;
    reboundLeaseEpoch: number;
    expectedBridgeAttempt: number;
    expectedSessionVersion: number;
  }> {
    return this.handoffQueueService.mutateItemWith(
      command.handoffRef,
      async (item, executor) => {
        if (item.voiceSessionId !== command.voiceSessionId) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "Handoff does not belong to this session.",
          );
        }
        if (
          item.status === "cancelled" ||
          item.handoffStatus === "cancelled" ||
          item.status === "caller_dropped" ||
          item.status === "failed" ||
          // This attempt is over. Only a new claim can start another one.
          item.status === "unanswered" ||
          (item.status === "bridging" &&
            item.assignedAgentId !== command.agentId)
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_INVALID_STATE",
            `Cannot begin takeover in '${item.handoffStatus ?? item.status}' state.`,
          );
        }
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          executor !== undefined,
        );
        if (
          !session ||
          session.dialogState === "closed" ||
          session.leaseEpoch !== command.expectedLeaseEpoch
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "Session lease epoch changed before takeover.",
          );
        }
        const reboundLeaseEpoch = session.leaseEpoch + 1;
        const updatedSession =
          await this.sessionRepository.casUpdateSessionControl(
            session.voiceSessionId,
            session.sessionVersion,
            {
              controlOwner: "coordinator",
              leaseEpoch: reboundLeaseEpoch,
              dialogState: "handoff_pending",
              conversationMode: "connecting",
              pendingInput: false,
            },
            executor,
          );
        if (!updatedSession) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "Concurrent session change aborted takeover.",
          );
        }
        const nextBridgeAttempts =
          item.status === "bridging" && item.bridgeAttempts > 0
            ? item.bridgeAttempts
            : Math.max(1, item.bridgeAttempts + 1);
        const reboundSummary = { ...handoffSummaryFields(item.summary) };
        for (const proofField of ["pbxDialPlan", "pbxDialOrigin"] as const) {
          const existingProof = pbxAttemptProof(reboundSummary, proofField);
          if (existingProof?.bridgeAttempt === nextBridgeAttempts) {
            reboundSummary[proofField] = {
              ...existingProof,
              agentId: command.agentId,
              leaseEpoch: reboundLeaseEpoch,
              sessionVersion: updatedSession.sessionVersion,
            };
          }
        }
        const nextItem: HandoffQueueItem = {
          ...item,
          assignedAgentId: command.agentId,
          status: "bridging",
          handoffStatus: "connecting",
          reboundLeaseEpoch,
          bridgeAttempts: nextBridgeAttempts,
          ...(Object.keys(reboundSummary).length > 0
            ? { summary: reboundSummary }
            : {}),
        };
        return {
          result: {
            session: updatedSession,
            handoff: nextItem,
            reboundLeaseEpoch,
            expectedBridgeAttempt: nextBridgeAttempts,
            expectedSessionVersion: updatedSession.sessionVersion,
          },
          next: nextItem,
        };
      },
    );
  }

  /**
   * Persists durable media activation acknowledgement before publishing `connected`
   * (Doc 3 §8.2 step 7). Until ack is persisted, `conversationMode` remains `connecting`.
   */
  async recordMediaActivationAck(command: {
    voiceSessionId: string;
    handoffRef: string;
    expectedLeaseEpoch: number;
    mediaAckVersion: number;
  }): Promise<{
    session: VoiceSessionRecord;
    handoff: HandoffQueueItem;
  }> {
    return this.handoffQueueService.mutateItemWith(
      command.handoffRef,
      async (item, executor) => {
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          executor !== undefined,
        );
        if (
          !session ||
          item.voiceSessionId !== command.voiceSessionId ||
          session.leaseEpoch !== command.expectedLeaseEpoch ||
          session.controlOwner !== "human" ||
          // The caller's hangup keeps the owner and the lease. An ACK that comes
          // late must not open the call again.
          session.dialogState === "closed" ||
          session.mediaState === "ended"
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "Cannot record media activation ack without committed human owner.",
          );
        }
        const updatedSession =
          await this.sessionRepository.casUpdateSessionControl(
            session.voiceSessionId,
            session.sessionVersion,
            {
              dialogState: "human_controlled",
              conversationMode: "human",
            },
            executor,
          );
        if (!updatedSession) {
          throw new ApiRequestError(
            409,
            "VOICE_DRAFT_STALE",
            "Session changed concurrently during media activation ack.",
          );
        }
        const nextItem: HandoffQueueItem = {
          ...item,
          status: "connected",
          handoffStatus: "connected",
          mediaAckAt: new Date().toISOString(),
          mediaAckVersion: command.mediaAckVersion,
        };
        return {
          result: { session: updatedSession, handoff: nextItem },
          next: nextItem,
        };
      },
    );
  }

  async getHandoffStatus(
    voiceSessionId: string,
    handoffRef: string,
  ): Promise<{
    handoffRef: string;
    status: VoiceHandoffPublicStatus;
    handoffQueueStatus: string;
    conversationMode: string;
    canCancel: boolean;
    mediaAcked: boolean;
    assignedAgentId: string | null;
    returnedToAi: boolean;
    resolutionSummary: string | null;
    resolutionOutcome: string | null;
    handledActions: string[];
    simulatedResolution: boolean;
  } | null> {
    const item = await this.handoffQueueService.getHandoffItem(handoffRef);
    if (!item || item.voiceSessionId !== voiceSessionId) return null;
    const session =
      await this.sessionRepository.findSessionById(voiceSessionId);
    const mediaAcked = Boolean(item.mediaAckAt);
    const status = resolvePublicHandoffStatus(item, session);
    const summary = handoffSummaryFields(item.summary);
    const handledActions = Array.isArray(summary.handledActions)
      ? summary.handledActions.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [];
    return {
      handoffRef: item.handoffId,
      status,
      handoffQueueStatus: item.status,
      conversationMode: session?.conversationMode ?? "handoff_wait",
      canCancel: isPublicHandoffCancellable(status, session),
      mediaAcked,
      assignedAgentId: item.assignedAgentId,
      returnedToAi: summary.returnedToAi === true,
      resolutionSummary:
        typeof summary.resolutionSummary === "string"
          ? summary.resolutionSummary
          : null,
      resolutionOutcome:
        typeof summary.resolutionOutcome === "string"
          ? summary.resolutionOutcome
          : null,
      handledActions,
      simulatedResolution: summary.simulated === true,
    };
  }

  /**
   * Completes a human-controlled handoff after the agent (or an explicitly
   * flagged simulated agent seat in rehearsal/E2E) finishes handling the
   * caller's issue, persists a durable `human_handoff_resolved` application
   * event, and atomically returns session control to AI at `leaseEpoch + 1`.
   * Rejects PBX-bridged handoffs whose PBX human media teardown has not been
   * confirmed, regardless of `simulated` (Doc 3 §8.2).
   */
  async completeHumanResolutionAndReturnToAi(command: {
    voiceSessionId: string;
    handoffId: string;
    operator: HandoffReturnOperator;
    agentId?: string;
    expectedLeaseEpoch: number;
    expectedSessionVersion: number;
    resolutionSummary: string;
    resolutionOutcome?: "resolved" | "followup_required";
    handledActions?: string[];
    simulated?: boolean;
  }): Promise<{
    session: VoiceSessionRecord;
    handoff: HandoffQueueItem;
  }> {
    const operatorId = command.operator?.actorId?.trim() ?? "";
    if (
      !operatorId ||
      command.operator.realm !== "ops" ||
      command.operator.actorType !== "ops_user" ||
      !Array.isArray(command.operator.scopes) ||
      !command.operator.scopes.includes("callcenter:write") ||
      (command.agentId !== undefined && command.agentId.trim() !== operatorId)
    ) {
      throw new ApiRequestError(
        403,
        "VOICE_HANDOFF_OPERATOR_FORBIDDEN",
        "Returning a handoff to AI requires the assigned authenticated callcenter operator.",
      );
    }
    const resolutionOutcome = command.resolutionOutcome ?? "resolved";
    const handledActions = (command.handledActions ?? [])
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const resolutionSummary = command.resolutionSummary.trim();
    if (!resolutionSummary) {
      throw new ApiRequestError(
        400,
        "VOICE_HANDOFF_RESOLUTION_REQUIRED",
        "Resolution summary is required when returning a handoff to AI.",
      );
    }
    const simulated = Boolean(command.simulated);
    const nowIso = new Date().toISOString();

    let resolvedBrandId = "";
    const committed = await this.handoffQueueService.mutateItemWith(
      command.handoffId,
      async (item, executor) => {
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          executor !== undefined,
        );
        if (!session) {
          throw new ApiRequestError(
            404,
            "VOICE_SESSION_NOT_FOUND",
            "Session not found.",
          );
        }
        if (
          item.voiceSessionId !== command.voiceSessionId ||
          item.resourceScopeId !== session.resourceScopeId
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "Handoff session or resource scope does not match.",
          );
        }
        const scope = await this.bookingRepository.findResourceScopeById(
          session.resourceScopeId,
          executor,
        );
        if (
          !scope ||
          scope.status !== "active" ||
          (command.operator.tenantId &&
            scope.brandId !== command.operator.tenantId)
        ) {
          throw new ApiRequestError(
            403,
            "UNAUTHORIZED_BRAND",
            "The voice handoff is outside the operator's active scope.",
          );
        }
        if (item.assignedAgentId && item.assignedAgentId !== operatorId) {
          throw new ApiRequestError(
            403,
            "VOICE_HANDOFF_OPERATOR_FORBIDDEN",
            "Only the assigned callcenter operator may return this handoff to AI.",
          );
        }
        if (item.status !== "connected") {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_NOT_ACTIVE",
            `Cannot return handoff to AI in '${item.status}' state.`,
          );
        }
        if (!item.assignedAgentId || item.assignedAgentId !== operatorId) {
          throw new ApiRequestError(
            403,
            "VOICE_HANDOFF_OPERATOR_FORBIDDEN",
            "Only the assigned callcenter operator may return this handoff to AI.",
          );
        }
        if (
          session.controlOwner !== "human" ||
          session.dialogState !== "human_controlled" ||
          session.leaseEpoch !== command.expectedLeaseEpoch
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "Session is not currently held by this human handoff lease.",
          );
        }
        const publicStatus = resolvePublicHandoffStatus(item, session);
        if (
          !item.mediaAckAt ||
          publicStatus !== "connected" ||
          session.conversationMode !== "human" ||
          session.mediaState !== "active"
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_MEDIA_NOT_CONFIRMED",
            "Cannot return handoff to AI before human media activation is confirmed.",
          );
        }
        if (session.sessionVersion !== command.expectedSessionVersion) {
          throw new ApiRequestError(
            409,
            "VOICE_DRAFT_STALE",
            "Session version stale; cannot return handoff to AI.",
          );
        }
        if (hasUnretiredPbxHandoffBridge(item)) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_PBX_MEDIA_ACTIVE",
            "Cannot return a PBX-bridged handoff to AI while PBX human media teardown is unconfirmed.",
          );
        }

        const updatedSession =
          await this.sessionRepository.casUpdateSessionControl(
            session.voiceSessionId,
            session.sessionVersion,
            {
              controlOwner: "ai",
              leaseEpoch: session.leaseEpoch + 1,
              dialogState: "collecting",
              conversationMode: "active",
            },
            executor,
          );
        if (!updatedSession) {
          throw new ApiRequestError(
            409,
            "VOICE_DRAFT_STALE",
            "Session changed concurrently while returning handoff to AI.",
          );
        }

        resolvedBrandId = scope.brandId;
        const nextSummary: Record<string, unknown> = {
          ...handoffSummaryFields(item.summary),
          resolvedAt: nowIso,
          resolvedByActorId: operatorId,
          resolvedByActorType: command.operator.actorType,
          resolvedByRealm: command.operator.realm,
          resolvedByTenantId: command.operator.tenantId,
          resolvedByBrandId: scope.brandId,
          resolutionSummary,
          resolutionOutcome,
          handledActions,
          returnedToAi: true,
          returnedLeaseEpoch: updatedSession.leaseEpoch,
          simulated,
        };
        const nextItem: HandoffQueueItem = {
          ...item,
          status: "completed",
          handoffStatus: "connected",
          updatedAt: nowIso,
          summary: nextSummary,
        };

        if (
          typeof this.bookingRepository.appendApplicationEvent === "function"
        ) {
          await this.bookingRepository.appendApplicationEvent(
            {
              eventRef: `evt_handoff_resolved_${randomUUID()}`,
              voiceSessionId: session.voiceSessionId,
              handoffRef: item.handoffId,
              eventType: "human_handoff_resolved",
              publicProjection: {
                handoff_ref: item.handoffId,
                agent_id: operatorId,
                operator_actor_id: operatorId,
                operator_actor_type: command.operator.actorType,
                operator_realm: command.operator.realm,
                operator_tenant_id: command.operator.tenantId,
                brand_id: scope.brandId,
                resolution_outcome: resolutionOutcome,
                resolution_summary: resolutionSummary,
                handled_actions: handledActions,
                returned_to_ai: true,
                simulated,
                lease_epoch: updatedSession.leaseEpoch,
              },
              occurredAt: nowIso,
            },
            executor,
          );
        }

        return {
          result: { session: updatedSession, handoff: nextItem },
          next: nextItem,
        };
      },
    );

    if (this.auditService) {
      await this.auditService.recordAuditLogAsync({
        auditId: randomUUID(),
        tenantId: command.operator.tenantId ?? resolvedBrandId,
        moduleName: "voice_booking",
        actionName: "return_handoff_to_ai",
        resourceType: "voice_handoff",
        resourceId: committed.handoff.handoffId,
        actorId: operatorId,
        actorType: "ops_user",
        newValuesSummary: {
          voiceSessionId: committed.session.voiceSessionId,
          handoffId: committed.handoff.handoffId,
          operatorActorId: operatorId,
          returnedLeaseEpoch: committed.session.leaseEpoch,
          resolutionOutcome,
          simulated,
        },
      });
    }

    return committed;
  }

  /**
   * SD §5.4 / Acceptance 2:
   * 真人與 AI 不可同時寫；舊工具結果可入 audit 不可再觸發命令，舊 AI 不可自行申請新 epoch。
   */
  async handleLateAiToolResult(
    command: LateAiToolResultCommand,
  ): Promise<LateAiToolResultOutcome> {
    const session = await this.sessionRepository.findSessionById(
      command.voiceSessionId,
    );
    if (!session) {
      throw new ApiRequestError(
        404,
        "VOICE_SESSION_NOT_FOUND",
        "Session not found for late tool result.",
      );
    }

    // Check if session has moved on from the AI's epoch or owner
    const isStale =
      session.controlOwner !== "ai" ||
      session.leaseEpoch !== command.leaseEpoch;

    if (isStale) {
      // The session has been handed off to coordinator or human agent!
      // Must NOT execute any command, mutate draft, or affect order.
      // Safely record to audit log for compliance and auditability.
      // `audited` must reflect a durable write, not merely an in-memory
      // append: use recordAuditLogAsync (persists via AuditLogRepository
      // when DB-backed) and only claim `audited: true` once that resolves.
      const auditEventId = randomUUID();
      let audited = false;
      if (this.auditService) {
        await this.auditService.recordAuditLogAsync({
          auditId: auditEventId,
          tenantId: session.resourceScopeId,
          moduleName: "voice_booking",
          actionName: "late_ai_tool_result_discarded",
          resourceType: "voice_session",
          resourceId: session.voiceSessionId,
          actorId: "voice_ai_worker",
          actorType: "system",
          newValuesSummary: {
            reason: "session_handed_off_owner_changed",
            toolName: command.toolName,
            callingLeaseEpoch: command.leaseEpoch,
            currentLeaseEpoch: session.leaseEpoch,
            currentControlOwner: session.controlOwner,
            toolResult: command.toolResult,
          },
        });
        audited = true;
      }

      return {
        accepted: false,
        audited,
        reason: "session_handed_off_owner_changed",
        ...(audited ? { auditEventId } : {}),
      };
    }

    // Session is still actively owned by AI at this epoch
    return {
      accepted: true,
      audited: false,
    };
  }

  /**
   * SD §5.4 / Acceptance 2:
   * 舊 AI 不可自行申請新 epoch.
   * If a superseded worker or AI principal tries to request/issue a new epoch,
   * verify that current session owner is AI and current lease epoch matches.
   */
  async assertCanIssueEpoch(
    voiceSessionId: string,
    requestedEpoch: number,
    principalRole: string = "ai",
  ): Promise<VoiceSessionRecord> {
    const session =
      await this.sessionRepository.findSessionById(voiceSessionId);
    if (!session) {
      throw new ApiRequestError(
        404,
        "VOICE_SESSION_NOT_FOUND",
        "Session not found.",
      );
    }

    if (session.controlOwner !== principalRole) {
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        `Principal role '${principalRole}' is not the current session owner ('${session.controlOwner}').`,
      );
    }

    if (session.leaseEpoch !== requestedEpoch) {
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        `Requested lease epoch ${requestedEpoch} is stale; current epoch is ${session.leaseEpoch}.`,
      );
    }

    return session;
  }

  /**
   * SD §5.4 / §12.5: Customer speaks during handoff.
   * 新語句仍可安全失效確認，但 coordinator 不得建單.
   */
  async recordCustomerInputDuringHandoff(
    command: RecordHandoffInputCommand,
  ): Promise<RecordHandoffInputResult> {
    const session = await this.sessionRepository.findSessionById(
      command.voiceSessionId,
    );
    if (!session) {
      throw new ApiRequestError(
        404,
        "VOICE_SESSION_NOT_FOUND",
        "Session not found.",
      );
    }

    if (
      session.controlOwner !== "coordinator" &&
      session.controlOwner !== "human" &&
      session.dialogState !== "handoff_pending"
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        `Cannot record handoff input for session in owner '${session.controlOwner}', dialogState '${session.dialogState}'.`,
      );
    }

    if (session.sessionVersion !== command.expectedSessionVersion) {
      throw new ApiRequestError(
        409,
        "VOICE_DRAFT_STALE",
        "Session version stale when recording handoff input.",
      );
    }

    // Invalidate active confirmation tickets (SD §5.4: 新語句使確認失效)
    await this.sessionRepository.invalidateActiveConfirmationForSession(
      session.voiceSessionId,
    );

    const nextInputEpoch = session.inputEpoch + 1;

    // CAS update to mark pendingInput and advance inputEpoch
    const updated = await this.sessionRepository.casUpdateSessionControl(
      session.voiceSessionId,
      session.sessionVersion,
      {
        inputEpoch: nextInputEpoch,
        pendingInput: true,
        confirmationState: "invalidated",
      },
    );

    if (!updated) {
      throw new ApiRequestError(
        409,
        "VOICE_DRAFT_STALE",
        "Session revision moved concurrently while recording customer input.",
      );
    }

    return {
      session: updated,
      invalidatedConfirmation: true,
      inputEpoch: nextInputEpoch,
    };
  }

  async recordPbxDialOrigin(
    command: Omit<VerifyPbxHandoffOwnerCommand, "proof"> & {
      expectedSessionVersion: number;
      proof: PbxDialOriginProof;
    },
  ): Promise<{ recorded: true }> {
    return this.handoffQueueService.updateSummaryWith(
      command.handoffId,
      async (item, executor) => {
        if (!executor)
          throw new ApiRequestError(
            503,
            "VOICE_API_UNREACHABLE",
            "PBX dial evidence requires durable storage.",
          );
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          true,
        );
        if (
          !matchesActivePbxSession(session, item, command) ||
          item.status !== "bridging" ||
          item.assignedAgentId !== command.agentId ||
          item.bridgeAttempts !== command.expectedBridgeAttempt ||
          !isWaitingOrPendingHandoffSession(session) ||
          session.sessionVersion < command.expectedSessionVersion ||
          command.proof.carrierChannelId !== command.carrierChannelId
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "The originated channel no longer matches the reserved dial.",
          );
        }
        const scope = await this.bookingRepository.findResourceScopeById(
          session.resourceScopeId,
          executor,
        );
        if (
          scope?.status !== "active" ||
          assignedPbxEndpoint(scope.brandId, command.agentId) !==
            command.proof.endpointName
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "The originated channel does not match the assigned endpoint.",
          );
        }
        const proof = {
          bridgeAttempt: item.bridgeAttempts,
          agentId: item.assignedAgentId,
          sessionVersion: command.expectedSessionVersion,
          leaseEpoch: session.leaseEpoch,
          proof: command.proof,
        };
        const planned = pbxAttemptProof(item.summary, "pbxDialPlan");
        const { carrierChannelId, agentChannelId, endpointName } =
          command.proof;
        if (
          planned?.bridgeAttempt === item.bridgeAttempts &&
          !isDeepStrictEqual(planned, {
            ...proof,
            proof: { carrierChannelId, agentChannelId, endpointName },
          })
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "The created channel does not match the planned dial.",
          );
        }
        const existing = pbxAttemptProof(item.summary, "pbxDialOrigin");
        if (existing?.bridgeAttempt === item.bridgeAttempts) {
          if (!isDeepStrictEqual(existing, proof)) {
            throw new ApiRequestError(
              409,
              "VOICE_HANDOFF_IDENTITY_MISMATCH",
              "This attempt already has a different originated channel.",
            );
          }
          return { result: { recorded: true } };
        }
        return {
          result: { recorded: true },
          summary: {
            ...handoffSummaryFields(item.summary),
            pbxDialOrigin: proof,
          },
        };
      },
    );
  }

  async preparePbxHandoffCompletion(
    command: PbxCompletionCommand,
  ): Promise<{ prepared: true }> {
    return this.handoffQueueService.updateSummaryWith(
      command.handoffId,
      async (item, executor) => {
        if (!executor)
          throw new ApiRequestError(
            503,
            "VOICE_API_UNREACHABLE",
            "PBX bridge preparation requires durable storage.",
          );
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          true,
        );
        const { routeProfileVersion, proof } = command.pbx;
        if (
          !matchesActivePbxSession(session, item, {
            ...command,
            routeProfileVersion,
            carrierChannelId: proof.carrierChannelId,
            leaseEpoch: command.expectedLeaseEpoch,
          }) ||
          item.status !== "bridging" ||
          item.assignedAgentId !== command.agentId ||
          item.bridgeAttempts !== command.expectedBridgeAttempt ||
          (session.controlOwner !== "coordinator" &&
            session.controlOwner !== "handoff") ||
          session.dialogState !== "handoff_pending" ||
          session.sessionVersion !== command.expectedSessionVersion
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "The prepared bridge no longer matches the reserved attempt.",
          );
        }
        const scope = await this.bookingRepository.findResourceScopeById(
          session.resourceScopeId,
          executor,
        );
        if (
          scope?.status !== "active" ||
          assignedPbxEndpoint(scope.brandId, command.agentId) !==
            proof.endpointName
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "The prepared bridge does not match the assigned endpoint.",
          );
        }
        const origin = pbxAttemptProof(item.summary, "pbxDialOrigin");
        const plan = pbxAttemptProof(item.summary, "pbxDialPlan");
        if (
          plan?.bridgeAttempt === item.bridgeAttempts &&
          origin?.bridgeAttempt !== item.bridgeAttempts
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "The planned PBX channel has no creation receipt.",
          );
        }
        if (origin?.bridgeAttempt === item.bridgeAttempts) {
          const dial = origin.proof as PbxDialOriginProof | undefined;
          if (
            origin.leaseEpoch !== session.leaseEpoch ||
            !dial ||
            dial.agentChannelId !== proof.agentChannelId ||
            dial.carrierChannelId !== proof.carrierChannelId ||
            dial.endpointName !== proof.endpointName
          ) {
            throw new ApiRequestError(
              409,
              "VOICE_HANDOFF_IDENTITY_MISMATCH",
              "The bridge did not use the recorded originated channel.",
            );
          }
        }
        const existing = pbxAttemptProof(item.summary, "pbxPreparedBridge");
        const prepared = expectedPbxBridge(command);
        if (existing?.bridgeAttempt === item.bridgeAttempts) {
          if (!isDeepStrictEqual(existing, prepared)) {
            throw new ApiRequestError(
              409,
              "VOICE_HANDOFF_IDENTITY_MISMATCH",
              "This attempt already has a different prepared bridge.",
            );
          }
          return { result: { prepared: true } };
        }
        return {
          result: { prepared: true },
          summary: {
            ...handoffSummaryFields(item.summary),
            pbxPreparedBridge: prepared,
          },
        };
      },
    );
  }

  /**
   * Complete handoff to human agent when CTI confirms bridge.
   * CTI clear/bridge 不確定時保留 pending 而非宣稱已接通.
   */
  async completeHandoffToHuman(
    command: CompleteHandoffCommand,
  ): Promise<VoiceSessionRecord> {
    const pbx = command.pbx;
    return this.handoffQueueService.completeBridgeWith(
      command.handoffId,
      async (item, executor) => {
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          executor !== undefined,
        );
        if (!session) {
          throw new ApiRequestError(
            404,
            "VOICE_SESSION_NOT_FOUND",
            "Session not found.",
          );
        }
        if (
          item.voiceSessionId !== session.voiceSessionId ||
          item.callId !== session.callId ||
          item.resourceScopeId !== session.resourceScopeId ||
          command.resourceScopeId !== session.resourceScopeId ||
          !command.agentId.trim() ||
          item.assignedAgentId !== command.agentId ||
          !Number.isSafeInteger(command.expectedBridgeAttempt) ||
          command.expectedBridgeAttempt < 1 ||
          item.bridgeAttempts !== command.expectedBridgeAttempt
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "Handoff, scope, agent or bridge attempt does not match.",
          );
        }
        if (pbx) {
          const scope = await this.bookingRepository.findResourceScopeById(
            session.resourceScopeId,
            executor,
          );
          if (
            session.providerCallId !== pbx.proof.carrierChannelId ||
            session.routeProfileVersion !== pbx.routeProfileVersion ||
            scope?.status !== "active" ||
            assignedPbxEndpoint(scope.brandId, command.agentId) !==
              pbx.proof.endpointName
          ) {
            throw new ApiRequestError(
              409,
              "VOICE_HANDOFF_IDENTITY_MISMATCH",
              "The PBX bridge does not match the reserved carrier or endpoint.",
            );
          }
        }
        if (item.status === "connected") {
          if (
            session.controlOwner === "human" &&
            session.dialogState === "human_controlled" &&
            session.mediaState === "active" &&
            session.leaseEpoch === command.expectedLeaseEpoch + 1 &&
            session.sessionVersion === command.expectedSessionVersion + 1 &&
            (!pbx ||
              isDeepStrictEqual(
                handoffSummaryFields(item.summary).pbxBridge,
                pbx.proof,
              ))
          )
            return session;
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "A newer session state superseded the completed handoff.",
          );
        }
        if (
          (session.controlOwner !== "coordinator" &&
            session.controlOwner !== "handoff") ||
          session.dialogState !== "handoff_pending" ||
          session.mediaState !== "active" ||
          session.leaseEpoch !== command.expectedLeaseEpoch
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "Session no longer authorizes this bridge completion.",
          );
        }
        if (session.sessionVersion !== command.expectedSessionVersion) {
          throw new ApiRequestError(
            409,
            "VOICE_DRAFT_STALE",
            "Session revision stale; cannot complete handoff to human.",
          );
        }

        const prepared = pbxAttemptProof(item.summary, "pbxPreparedBridge");
        const origin = pbxAttemptProof(item.summary, "pbxDialOrigin");
        const plan = pbxAttemptProof(item.summary, "pbxDialPlan");
        const requiresPreparedBridge =
          pbx !== undefined ||
          plan?.bridgeAttempt === item.bridgeAttempts ||
          origin?.bridgeAttempt === item.bridgeAttempts;
        if (
          requiresPreparedBridge &&
          prepared?.bridgeAttempt !== item.bridgeAttempts
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "This PBX attempt has no prepared bridge.",
          );
        }
        if (
          prepared?.bridgeAttempt === item.bridgeAttempts &&
          (!pbx ||
            !isDeepStrictEqual(
              prepared,
              expectedPbxBridge({ ...command, pbx }),
            ))
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "Completion does not match the prepared PBX bridge.",
          );
        }

        const updated = await this.sessionRepository.casUpdateSessionControl(
          session.voiceSessionId,
          session.sessionVersion,
          {
            controlOwner: "human",
            leaseEpoch: session.leaseEpoch + 1,
            dialogState: "human_controlled",
            conversationMode: pbx ? "connecting" : "human",
          },
          executor,
        );
        if (!updated) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "Failed to transition control owner to human concurrently.",
          );
        }
        return updated;
      },
      pbx
        ? (item) => ({
            ...handoffSummaryFields(item.summary),
            pbxBridge: pbx.proof,
          })
        : undefined,
    );
  }

  async readRecoverablePbxHandoff(command: PbxHandoffSessionBinding) {
    const active = await this.handoffQueueService.findActiveForSession(
      command.voiceSessionId,
    );
    if (!active) return null;
    return this.handoffQueueService.readWith(
      active.handoffId,
      async (item, executor) => {
        if (
          !executor ||
          (item.status !== "connected" && item.status !== "bridging") ||
          !item.assignedAgentId ||
          !Number.isSafeInteger(item.bridgeAttempts) ||
          item.bridgeAttempts < 1
        )
          return null;
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          true,
        );
        if (!matchesActivePbxSession(session, item, command)) return null;
        const binding = {
          voiceSessionId: session.voiceSessionId,
          handoffId: item.handoffId,
          agentId: item.assignedAgentId,
          expectedBridgeAttempt: item.bridgeAttempts,
          leaseEpoch: session.leaseEpoch,
          sessionVersion: session.sessionVersion,
        };
        if (
          item.status === "connected" &&
          session.controlOwner === "human" &&
          session.dialogState === "human_controlled"
        ) {
          return {
            ...binding,
            state: "connected" as const,
            proof: handoffSummaryFields(item.summary).pbxBridge,
          };
        }
        if (
          item.status !== "bridging" ||
          !isWaitingOrPendingHandoffSession(session)
        )
          return null;
        const stages = [
          ["prepared", "pbxPreparedBridge"],
          ["originated", "pbxDialOrigin"],
          ["planned", "pbxDialPlan"],
        ] as const;
        for (const [state, field] of stages) {
          const evidence = pbxAttemptProof(item.summary, field);
          if (
            evidence?.bridgeAttempt === item.bridgeAttempts &&
            evidence.agentId === item.assignedAgentId &&
            evidence.leaseEpoch === session.leaseEpoch
          ) {
            // The stored revision identifies the proof even if new caller input
            // has since advanced the current session revision in the same lease.
            return {
              ...binding,
              state,
              sessionVersion: evidence.sessionVersion,
              proof: evidence.proof,
            };
          }
        }
        return null;
      },
    );
  }

  async reservePbxHandoff(
    command: PbxHandoffSessionBinding & { agentChannelId?: string },
  ) {
    const active = await this.handoffQueueService.findActiveForSession(
      command.voiceSessionId,
    );
    if (!active) return null;
    const reserved = await this.handoffQueueService.reserveAssignedBridge(
      active.handoffId,
      async (item, executor) => {
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          executor !== undefined,
        );
        if (
          !matchesActivePbxSession(session, item, command) ||
          !isWaitingOrPendingHandoffSession(session) ||
          !item.assignedAgentId
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "The PBX worker no longer owns this handoff session.",
          );
        }
        if (command.agentChannelId && !executor) {
          throw new ApiRequestError(
            503,
            "VOICE_API_UNREACHABLE",
            "PBX dial planning requires durable storage.",
          );
        }
        const scope = await this.bookingRepository.findResourceScopeById(
          session.resourceScopeId,
          executor,
        );
        const endpointName =
          scope?.status === "active"
            ? assignedPbxEndpoint(scope.brandId, item.assignedAgentId)
            : undefined;
        if (!endpointName) return null;
        return {
          voiceSessionId: session.voiceSessionId,
          carrierChannelId: session.providerCallId,
          handoffId: item.handoffId,
          agentId: item.assignedAgentId,
          endpointName,
          expectedSessionVersion: session.sessionVersion,
          leaseEpoch: session.leaseEpoch,
          ...(command.agentChannelId
            ? { agentChannelId: command.agentChannelId }
            : {}),
        };
      },
      (item, binding, bridgeAttempt) => {
        if (!binding.agentChannelId) return item.summary;
        return {
          ...handoffSummaryFields(item.summary),
          pbxDialPlan: {
            bridgeAttempt,
            agentId: binding.agentId,
            leaseEpoch: binding.leaseEpoch,
            sessionVersion: binding.expectedSessionVersion,
            proof: {
              carrierChannelId: binding.carrierChannelId,
              agentChannelId: binding.agentChannelId,
              endpointName: binding.endpointName,
            },
          },
        };
      },
    );
    return (
      reserved && {
        ...reserved.binding,
        expectedBridgeAttempt: reserved.bridgeAttempt,
      }
    );
  }

  /** Read the connected handoff and its session under the same locks used
   * by completion and drop. This path cannot promote a pending handoff. */
  async verifyPbxHandoffOwner(
    command: VerifyPbxHandoffOwnerCommand,
  ): Promise<{ sessionVersion: number }> {
    return this.handoffQueueService.completeBridgeWith(
      command.handoffId,
      async (item, executor) => {
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          executor !== undefined,
        );
        if (
          !matchesActivePbxSession(session, item, command) ||
          item.status !== "connected" ||
          item.assignedAgentId !== command.agentId ||
          item.bridgeAttempts !== command.expectedBridgeAttempt ||
          session.controlOwner !== "human" ||
          session.dialogState !== "human_controlled" ||
          !isDeepStrictEqual(
            handoffSummaryFields(item.summary).pbxBridge,
            command.proof,
          )
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "The PBX relay no longer matches the connected handoff owner.",
          );
        }
        return { sessionVersion: session.sessionVersion };
      },
    );
  }

  async reportPbxDialFailure(
    command: VerifyPbxHandoffOwnerCommand & {
      reason: PbxDialFailure;
      prepared?: { sessionVersion: number; proof: PbxHandoffBridgeProof };
      originated?: { sessionVersion: number; proof: PbxDialOriginProof };
      planned?: { sessionVersion: number; proof: PbxDialPlanProof };
    },
  ): Promise<void> {
    await this.handoffQueueService.recordReservedBridgeFailure(
      command.handoffId,
      `pbx_dial:${command.reason}`,
      async (item, executor) => {
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          executor !== undefined,
        );
        if (
          !matchesActivePbxSession(session, item, command) ||
          item.assignedAgentId !== command.agentId ||
          item.bridgeAttempts !== command.expectedBridgeAttempt ||
          !isWaitingOrPendingHandoffSession(session)
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "This diagnostic no longer matches the reserved PBX attempt.",
          );
        }
        const prepared = command.prepared;
        const stored = pbxAttemptProof(item.summary, "pbxPreparedBridge");
        const requiresProof = stored?.bridgeAttempt === item.bridgeAttempts;
        if (
          command.planned &&
          (requiresProof ||
            !executor ||
            command.reason !== "agent_ended" ||
            pbxAttemptProof(item.summary, "pbxDialOrigin")?.bridgeAttempt ===
              item.bridgeAttempts ||
            !isDeepStrictEqual(pbxAttemptProof(item.summary, "pbxDialPlan"), {
              bridgeAttempt: item.bridgeAttempts,
              agentId: item.assignedAgentId,
              sessionVersion: command.planned.sessionVersion,
              leaseEpoch: session.leaseEpoch,
              proof: command.planned.proof,
            }))
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "The planned dial has changed or already advanced.",
          );
        }
        if (
          command.originated &&
          (requiresProof ||
            !executor ||
            command.reason !== "agent_ended" ||
            !isDeepStrictEqual(pbxAttemptProof(item.summary, "pbxDialOrigin"), {
              bridgeAttempt: item.bridgeAttempts,
              agentId: item.assignedAgentId,
              sessionVersion: command.originated.sessionVersion,
              leaseEpoch: session.leaseEpoch,
              proof: command.originated.proof,
            }))
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "Retirement does not match the recorded originated channel.",
          );
        }

        if (
          (requiresProof || prepared) &&
          (!executor ||
            !prepared ||
            command.reason !== "agent_ended" ||
            !isDeepStrictEqual(stored, {
              bridgeAttempt: item.bridgeAttempts,
              agentId: item.assignedAgentId,
              sessionVersion: prepared.sessionVersion,
              leaseEpoch: session.leaseEpoch,
              proof: prepared.proof,
            }))
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "Retirement does not match the prepared PBX bridge.",
          );
        }
        // A repeated report finds this attempt retired and changes nothing.
        if (
          item.status === "bridging" &&
          item.reboundLeaseEpoch === session.leaseEpoch
        ) {
          await this.returnToWaitingAi(session, executor);
          return { handoffStatus: "recovering" as const };
        }
      },
    );
  }

  /**
   * The takeover of a caller who waited with the AI failed before its media
   * was confirmed. Contract §8.3: clean up, then restore the AI under a new
   * lease. The worker reports the failure only once the phone has gone.
   * `reboundLeaseEpoch` marks such an attempt. A handoff that never waited
   * with the AI (`initiateHandoff`) has none and stays with the coordinator.
   */
  private async returnToWaitingAi(
    session: VoiceSessionRecord,
    executor: VoiceQueryExecutor | undefined,
  ): Promise<VoiceSessionRecord> {
    const restored = await this.sessionRepository.casUpdateSessionControl(
      session.voiceSessionId,
      session.sessionVersion,
      {
        controlOwner: "ai",
        leaseEpoch: session.leaseEpoch + 1,
        dialogState: "handoff_wait",
        conversationMode: "handoff_wait",
      },
      executor,
    );
    if (!restored) {
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        "Session changed concurrently while returning the caller to the AI.",
      );
    }
    return restored;
  }

  private async currentPbxCallback(
    item: HandoffQueueItem,
    binding: PbxCallbackBinding,
    executor: VoiceQueryExecutor | undefined,
  ) {
    if (!executor)
      throw new ApiRequestError(
        503,
        "VOICE_API_UNREACHABLE",
        "Durable PBX callback requires storage.",
      );
    const session = await this.sessionRepository.findSessionById(
      binding.voiceSessionId,
      executor,
      true,
    );
    if (
      !matchesActivePbxSession(session, item, binding) ||
      !isWaitingOrPendingHandoffSession(session) ||
      item.status !== "unanswered" ||
      (item.lastError !== "pbx_dial:busy" &&
        item.lastError !== "pbx_dial:no_answer") ||
      item.assignedAgentId !== binding.agentId ||
      item.bridgeAttempts !== binding.expectedBridgeAttempt
    ) {
      throw new ApiRequestError(
        409,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Callback requires the matching unanswered PBX attempt.",
      );
    }
    const carrierLegId = await findHandoffCarrierLeg(session, executor);
    const scope = await this.bookingRepository.findResourceScopeById(
      session.resourceScopeId,
      executor,
    );
    const policy =
      scope?.status === "active"
        ? pbxCallbackPolicy(scope.brandId, session.routeProfileVersion)
        : undefined;
    return { carrierLegId, policy };
  }

  async offerPbxCallback(
    binding: PbxCallbackBinding,
  ): Promise<{ offerId: string; audioSha256: string; format: string } | null> {
    if (!this.callbackService || !this.contactService) return null;
    const contacts = this.contactService;
    return this.handoffQueueService.updateSummaryWith(
      binding.handoffId,
      async (item, executor) => {
        const { carrierLegId, policy } = await this.currentPbxCallback(
          item,
          binding,
          executor,
        );
        if (!carrierLegId || !policy || !executor) return { result: null };
        const summary = handoffSummaryFields(item.summary);
        if (summary.pbxCallbackConsent) return { result: null };
        const existing = storedPbxCallbackOffer(item);
        if (existing?.bridgeAttempt === binding.expectedBridgeAttempt) {
          if (
            existing.expiresAt <= Date.now() ||
            existing.leaseEpoch !== binding.leaseEpoch ||
            existing.carrierLegId !== carrierLegId ||
            existing.servicePrincipalId !== binding.servicePrincipalId ||
            existing.agentId !== binding.agentId ||
            !isDeepStrictEqual(existing.policy, policy)
          )
            return { result: null };
          return {
            result: {
              offerId: existing.offerId,
              audioSha256: policy.audioSha256,
              format: policy.format,
            },
          };
        }
        const effective = await contacts.getEffectiveContactsDurable(
          binding.voiceSessionId,
          executor,
        );
        const callerRevision = effective?.activeRevisions.caller?.revision;
        if (callerRevision === undefined) return { result: null };
        const issuedAt = Date.now();
        const offer: StoredPbxCallbackOffer = {
          offerId: randomUUID(),
          carrierLegId,
          callerRevision,
          agentId: binding.agentId,
          servicePrincipalId: binding.servicePrincipalId,
          bridgeAttempt: binding.expectedBridgeAttempt,
          leaseEpoch: binding.leaseEpoch,
          issuedAt,
          expiresAt: issuedAt + 45_000,
          policy,
        };
        return {
          result: {
            offerId: offer.offerId,
            audioSha256: policy.audioSha256,
            format: policy.format,
          },
          summary: { ...summary, pbxCallbackOffer: offer },
        };
      },
    );
  }

  async acceptPbxCallback(
    binding: PbxCallbackBinding,
    evidence: PbxCallbackConsentEvidence,
  ) {
    if (!this.callbackService)
      throw new ApiRequestError(
        503,
        "VOICE_API_UNREACHABLE",
        "PBX callback storage is unavailable.",
      );
    const item = await this.handoffQueueService.getHandoffItem(
      binding.handoffId,
    );
    const offer = item ? storedPbxCallbackOffer(item) : undefined;
    const { playback, input } = evidence;
    const playedAt = Date.parse(playback.occurredAt);
    const answeredAt = Date.parse(input.occurredAt);
    if (
      !item ||
      item.voiceSessionId !== binding.voiceSessionId ||
      item.resourceScopeId !== binding.resourceScopeId ||
      !offer ||
      evidence.offerId !== offer.offerId ||
      evidence.audioSha256 !== offer.policy.audioSha256 ||
      offer.bridgeAttempt !== binding.expectedBridgeAttempt ||
      offer.agentId !== binding.agentId ||
      offer.servicePrincipalId !== binding.servicePrincipalId ||
      binding.leaseEpoch < offer.leaseEpoch ||
      offer.policy.routeProfileVersion !== binding.routeProfileVersion ||
      [playback, input].some(
        (event) =>
          event.sessionId !== binding.voiceSessionId ||
          event.carrierChannelId !== binding.carrierChannelId ||
          event.carrierLegId !== offer.carrierLegId,
      ) ||
      playback.asteriskId !== input.asteriskId ||
      !Number.isFinite(playedAt) ||
      !Number.isFinite(answeredAt) ||
      playedAt < offer.issuedAt - 2_000 ||
      answeredAt > offer.expiresAt ||
      answeredAt > Date.now() + 2_000 ||
      answeredAt - input.durationMs <= playedAt
    ) {
      throw new ApiRequestError(
        409,
        "CALLBACK_CONSENT_REQUIRED",
        "No approved PBX offer matches the verified caller input.",
      );
    }
    const proofHash = createHash("sha256")
      .update(JSON.stringify(evidence))
      .digest("hex");
    const outcome = await this.callbackService.createPbxCallback({
      voiceSessionId: binding.voiceSessionId,
      resourceScopeId: binding.resourceScopeId,
      handoffId: binding.handoffId,
      bridgeAttempt: binding.expectedBridgeAttempt,
      callerRevision: offer.callerRevision,
      consentRef: `${offer.offerId}:${input.sourceEventId}`,
      consentProofHash: proofHash,
      scheduledAt: new Date(answeredAt).toISOString(),
      dueAt: new Date(
        answeredAt + offer.policy.windowSeconds * 1_000,
      ).toISOString(),
      authoriseHandoff: async (tx) => {
        await this.handoffQueueService.updateSummaryWith(
          binding.handoffId,
          async (current, executor) => {
            const { carrierLegId, policy } = await this.currentPbxCallback(
              current,
              binding,
              executor,
            );
            const summary = handoffSummaryFields(current.summary);
            if (
              binding.leaseEpoch !== offer.leaseEpoch ||
              Date.now() > offer.expiresAt ||
              carrierLegId !== offer.carrierLegId ||
              !isDeepStrictEqual(policy, offer.policy) ||
              !isDeepStrictEqual(offer, storedPbxCallbackOffer(current)) ||
              summary.pbxCallbackConsent
            ) {
              throw new ApiRequestError(
                409,
                "CALLBACK_CONSENT_REQUIRED",
                "The PBX callback offer is no longer valid.",
              );
            }
            return {
              result: undefined,
              summary: {
                ...summary,
                pbxCallbackConsent: { proofHash, evidence },
              },
            };
          },
          tx,
        );
      },
    });
    if (!outcome.receipt) throw new Error("PBX callback receipt missing");
    return {
      taskId: outcome.task.taskId,
      commandId: outcome.receipt.commandId,
      replayed: outcome.replayed,
    };
  }

  async bindPbxCarrierRecovery(
    command: PbxHandoffSessionBinding & {
      principalId: string;
      proof: PbxCarrierRecoveryProof;
    },
  ): Promise<{ bound: boolean }> {
    const handoff = await this.handoffQueueService.findActiveForSession(
      command.voiceSessionId,
    );
    if (!handoff) return { bound: false };
    return this.handoffQueueService.updateSummaryWith(
      handoff.handoffId,
      async (item, executor) => {
        if (!executor) return { result: { bound: false } };
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          true,
        );
        if (
          !matchesActivePbxSession(session, item, command) ||
          !isWaitingOrPendingHandoffSession(session) ||
          (await findHandoffCarrierLeg(session, executor)) !==
            command.proof.carrierLegId
        ) {
          return { result: { bound: false } };
        }
        const summary = handoffSummaryFields(item.summary);
        const binding = {
          principalId: command.principalId,
          proof: command.proof,
        };
        if (summary.pbxCarrierRecovery !== undefined) {
          return {
            result: {
              bound: isDeepStrictEqual(summary.pbxCarrierRecovery, binding),
            },
          };
        }
        return {
          result: { bound: true },
          summary: { ...summary, pbxCarrierRecovery: binding },
        };
      },
    );
  }

  async listPbxCarrierRecovery(
    principalId: string,
    instance: PbxInstanceIdentity,
    afterHandoffId: string | null,
  ) {
    const items = await this.handoffQueueService.listPbxCarrierRecovery(
      principalId,
      instance.entityId,
      instance.startedAt,
      afterHandoffId,
      instance.nodeName ?? null,
    );
    return {
      candidates: items.map((item) => {
        const binding = handoffSummaryFields(item.summary)
          .pbxCarrierRecovery as { proof?: unknown } | undefined;
        return { voiceSessionId: item.voiceSessionId, proof: binding?.proof };
      }),
      nextHandoffId:
        items.length === 25 ? (items.at(-1)?.handoffId ?? null) : null,
    };
  }

  /**
   * A caller hung up and no handoff is open. This closes the call, so a
   * request that arrives later, for a human or for a new booking, is
   * refused. What was accepted before the hangup still completes. Returns
   * null when a handoff committed first.
   */
  private async closeWithoutHandoff(
    command: ClosePbxHandoffCarrierCommand,
  ): Promise<{ sessionClosed: boolean } | null> {
    if (command.recovery) return { sessionClosed: false };
    let afterCommit: (() => void) | undefined;
    const result = await this.withEnqueueTransaction(async (executor) => {
      if (!executor) return { sessionClosed: false };
      const session = await this.sessionRepository.findSessionById(
        command.voiceSessionId,
        executor,
        true,
      );
      if (!session || session.dialogState === "closed")
        return { sessionClosed: false };
      if (
        await this.handoffQueueService.findActiveForSession(
          command.voiceSessionId,
          executor,
        )
      )
        return null;
      if (
        matchesPbxBinding(session, command) &&
        session.controlOwner === "ai" &&
        session.mediaState !== "ended"
      ) {
        const liveLegId = await findHandoffCarrierLeg(session, executor);
        // The leg of a call from before hangups closed it is already ended.
        const ended = liveLegId
          ? { carrierLegId: liveLegId, occurredAt: command.occurredAt }
          : await findEndedHandoffCarrierLeg(session, executor);
        if (ended?.carrierLegId === command.carrierLegId) {
          afterCommit = await this.closeEndedCaller(
            session,
            {
              ...ended,
              ...(liveLegId ? {} : { legAlreadyEnded: true as const }),
              recordingEndsWithRecorder: true,
            },
            executor,
          );
          return { sessionClosed: true };
        }
      }
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        "Carrier end does not match the call.",
      );
    });
    afterCommit?.();
    return result;
  }

  async closePbxHandoffCarrier(
    command: ClosePbxHandoffCarrierCommand,
  ): Promise<{ sessionClosed: boolean }> {
    const handoff = await this.handoffQueueService.findActiveForSession(
      command.voiceSessionId,
    );
    if (!handoff)
      return (
        (await this.closeWithoutHandoff(command)) ??
        this.closePbxHandoffCarrier(command)
      );
    let afterCommit: (() => void) | undefined;
    const result = await this.handoffQueueService.finishCallDropWith(
      handoff.handoffId,
      "caller_hangup",
      false,
      async (item, executor) => {
        if (!executor)
          throw new ApiRequestError(
            503,
            "VOICE_API_UNREACHABLE",
            "PBX carrier closure requires durable storage.",
          );
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          true,
        );
        if (
          !matchesEndedPbxCaller(session, item, command) ||
          (await findHandoffCarrierLeg(session, executor)) !==
            command.carrierLegId
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "Carrier end does not match the handoff.",
          );
        }
        const summary = handoffSummaryFields(item.summary);
        const pending = isWaitingOrPendingHandoffSession(session);
        const bridge = summary.pbxBridge as
          | Partial<PbxHandoffBridgeProof>
          | undefined;
        const committed =
          command.recovery &&
          session.controlOwner === "human" &&
          session.dialogState === "human_controlled" &&
          item.status === "connected" &&
          bridge?.carrierChannelId === command.carrierChannelId;
        if (!pending && !committed) {
          throw new ApiRequestError(
            409,
            "VOICE_SESSION_NOT_OWNER",
            "The current handoff owner cannot be closed by this observation.",
          );
        }
        if (command.recovery) {
          const { proof, principalId, observedInstance } = command.recovery;
          const original = proof.instance;
          const sameBoot = original.startedAt === observedInstance.startedAt;
          const sameNode =
            original.entityId === observedInstance.entityId &&
            (!original.nodeName ||
              original.nodeName === observedInstance.nodeName);
          const laterBoot =
            original.nodeName &&
            original.nodeName === observedInstance.nodeName &&
            Date.parse(observedInstance.startedAt) >
              Date.parse(proof.channelCreatedAt);
          if (
            !sameNode ||
            (!sameBoot && !laterBoot) ||
            Date.parse(command.occurredAt) <
              Date.parse(observedInstance.startedAt) ||
            !isDeepStrictEqual(summary.pbxCarrierRecovery, {
              proof,
              principalId,
            })
          ) {
            throw new ApiRequestError(
              409,
              "VOICE_HANDOFF_IDENTITY_MISMATCH",
              "Recovery does not match the original PBX node and startup order.",
            );
          }
        }
        afterCommit = await this.closeEndedCaller(session, command, executor);
        return { result: { sessionClosed: true } };
      },
    );
    afterCommit?.();
    return result;
  }

  /**
   * Post-bridge drop handling (接後掉線及重新分派).
   * If caller dropped: close session.
   * If agent dropped while caller connected: return control to coordinator, redispatch.
   * If that agent was never heard, the caller goes back to the AI instead.
   */
  async handlePostBridgeDrop(
    command: PostBridgeDropCommand,
  ): Promise<PostBridgeDropResult> {
    let afterCommit: (() => void) | undefined;
    const result =
      await this.handoffQueueService.finishCallDropWith<PostBridgeDropResult>(
        command.handoffId,
        command.hangupReason,
        command.callerStillConnected,
        async (item, executor) => {
          const session = await this.sessionRepository.findSessionById(
            command.voiceSessionId,
            executor,
            executor !== undefined,
          );
          if (!session) {
            throw new ApiRequestError(
              404,
              "VOICE_SESSION_NOT_FOUND",
              "Session not found for post-bridge drop.",
            );
          }
          if (
            item.voiceSessionId !== session.voiceSessionId ||
            item.callId !== session.callId ||
            item.resourceScopeId !== session.resourceScopeId ||
            command.resourceScopeId !== session.resourceScopeId ||
            !Number.isSafeInteger(command.expectedBridgeAttempt) ||
            command.expectedBridgeAttempt < 1 ||
            item.bridgeAttempts !== command.expectedBridgeAttempt ||
            (command.callerStillConnected &&
              (!command.agentId || item.assignedAgentId !== command.agentId))
          ) {
            throw new ApiRequestError(
              409,
              "VOICE_HANDOFF_IDENTITY_MISMATCH",
              "Drop does not match the current handoff, scope, agent or attempt.",
            );
          }
          const pbx = command.pbx;
          if (
            pbx &&
            (item.assignedAgentId !== command.agentId ||
              session.routeProfileVersion !== pbx.routeProfileVersion ||
              session.providerCallId !== pbx.proof.carrierChannelId ||
              !isDeepStrictEqual(
                handoffSummaryFields(item.summary).pbxBridge,
                pbx.proof,
              ))
          ) {
            throw new ApiRequestError(
              409,
              "VOICE_HANDOFF_IDENTITY_MISMATCH",
              "Drop does not match the committed PBX bridge.",
            );
          }
          const callerClosed = {
            callerStillConnected: false,
            redispatched: false,
            sessionClosed: true,
          };
          if (item.status === "caller_dropped") {
            if (
              session.dialogState === "closed" &&
              session.mediaState === "ended" &&
              session.leaseEpoch === command.expectedLeaseEpoch &&
              (pbx ||
                session.sessionVersion ===
                  (command.expectedSessionVersion ?? -1) + 1)
            )
              return { result: callerClosed, replay: true };
            throw new ApiRequestError(
              409,
              "VOICE_SESSION_NOT_OWNER",
              "A newer state superseded this caller drop.",
            );
          }
          if (
            (session.controlOwner !== "human" &&
              session.controlOwner !== "coordinator" &&
              session.controlOwner !== "handoff") ||
            session.mediaState !== "active" ||
            session.leaseEpoch !== command.expectedLeaseEpoch ||
            ((pbx || command.callerStillConnected) &&
              (session.controlOwner !== "human" ||
                session.dialogState !== "human_controlled"))
          ) {
            throw new ApiRequestError(
              409,
              "VOICE_SESSION_NOT_OWNER",
              "Session no longer authorizes this bridge drop.",
            );
          }
          if (
            !pbx &&
            session.sessionVersion !== command.expectedSessionVersion
          ) {
            throw new ApiRequestError(
              409,
              "VOICE_DRAFT_STALE",
              "Session revision changed before recording the drop.",
            );
          }
          if (!command.callerStillConnected) {
            const carrierLegId =
              pbx && executor
                ? await findHandoffCarrierLeg(session, executor)
                : null;
            await this.sessionService.closeSessionWithFinalizeRecording(
              {
                voiceSessionId: session.voiceSessionId,
                expectedSessionVersion: session.sessionVersion,
                expectedLeaseEpoch: session.leaseEpoch,
                ...(carrierLegId ? { pbxCarrierLegId: carrierLegId } : {}),
              },
              {
                executor,
                afterCommit: (report) => {
                  afterCommit = report;
                },
              },
            );
            return { result: callerClosed };
          }

          const neverHeard =
            pbx !== undefined &&
            !item.mediaAckAt &&
            item.reboundLeaseEpoch === session.leaseEpoch - 1;
          const updated = neverHeard
            ? await this.returnToWaitingAi(session, executor)
            : await this.sessionRepository.casUpdateSessionControl(
                session.voiceSessionId,
                session.sessionVersion,
                {
                  controlOwner: "coordinator",
                  leaseEpoch: session.leaseEpoch + 1,
                  dialogState: "handoff_pending",
                },
                executor,
              );
          if (!updated) {
            throw new ApiRequestError(
              409,
              "VOICE_DRAFT_STALE",
              "Session revision moved concurrently during agent drop redispatch.",
            );
          }
          return {
            result: {
              callerStillConnected: true,
              redispatched: true,
              sessionClosed: false,
              session: updated,
            },
            ...(neverHeard ? { handoffStatus: "recovering" as const } : {}),
            ...(pbx
              ? {
                  summary: {
                    ...handoffSummaryFields(item.summary),
                    pbxAgentDrop: {
                      agentId: command.agentId,
                      priorLeaseEpoch: session.leaseEpoch,
                    },
                    ...(item.mediaAckAt
                      ? {
                          pbxEndedMediaAck: {
                            bridgeAttempt: item.bridgeAttempts,
                            leaseEpoch: session.leaseEpoch,
                            mediaAckAt: item.mediaAckAt,
                            mediaAckVersion: item.mediaAckVersion,
                          },
                        }
                      : {}),
                  },
                }
              : {}),
          };
        },
      );
    afterCommit?.();
    return result;
  }

  async verifyPbxAgentDrop(
    command: VerifyPbxHandoffOwnerCommand & {
      priorLeaseEpoch: number;
      proof: PbxHandoffBridgeProof;
    },
  ): Promise<{ redispatched: true }> {
    return this.handoffQueueService.readWith(
      command.handoffId,
      async (item, executor) => {
        const session = await this.sessionRepository.findSessionById(
          command.voiceSessionId,
          executor,
          executor !== undefined,
        );
        const summary = handoffSummaryFields(item.summary);
        if (
          !matchesActivePbxSession(session, item, command) ||
          !isWaitingOrPendingHandoffSession(session) ||
          session.leaseEpoch !== command.priorLeaseEpoch + 1 ||
          (item.status !== "queued" && item.status !== "assigned") ||
          item.bridgeAttempts !== command.expectedBridgeAttempt ||
          !isDeepStrictEqual(summary.pbxBridge, command.proof) ||
          !isDeepStrictEqual(summary.pbxAgentDrop, {
            agentId: command.agentId,
            priorLeaseEpoch: command.priorLeaseEpoch,
          })
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_IDENTITY_MISMATCH",
            "No redispatch receipt matches this PBX drop.",
          );
        }
        return { redispatched: true };
      },
    );
  }
}
