import type { OwnedOrderRecord } from "@drts/contracts";
import { validateFinalRecordingResult } from "./voice-media-recording.adapter";
import {
  forwardRef,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
} from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { ApiRequestError } from "../../common/api-envelope";
import { generateDeterministicUuid } from "../../common/durable-identity";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import {
  VOICE_BOOKING_RESULT_DELIVERY,
  type VoiceBookingResultDelivery,
} from "./voice-booking-result-delivery";
import { OwnedMobilityRepository } from "../owned-mobility/owned-mobility.repository";
import { prepareVoiceOrder } from "../owned-mobility/voice-order-preparation";
import {
  VoiceBookingCommandService,
  VoiceBookingRejection,
  lockVoiceCommand,
  type VoiceBookingCommandProof,
} from "./voice-booking-command.service";
import { OwnedAutonomousDispatchExecutorService } from "../owned-mobility/owned-autonomous-dispatch-executor.service";
import { VoiceCallbackService } from "./voice-callback.service";
import {
  VoiceEvidenceService,
  VOICE_MEDIA_RECORDING_ADAPTER,
  type VoiceMediaRecordingAdapter,
} from "./voice-evidence.service";
import type { VoiceQueryExecutor } from "./voice-booking.repository";
import {
  readFinalizedCallRecording,
  readVerifiedConfirmationCheckpoint,
  readVoiceRecordingContext,
} from "./voice-recording-context";

/**
 * Feature-owned wait limits for a `request_dispatch` work item waiting on call
 * recording evidence before failing into the existing ops repair flow.
 *
 * These limits are independent of PBX call-authority token TTL
 * (`VOICE_PBX_CALL_AUTHORITY_TTL_SECONDS`, which only bounds presenting an
 * unused admission token) and ASR stream duration limits (`maxDurationMs` in
 * `provider-composition.ts`), neither of which defines call lifetime:
 * - `DEFAULT_VOICE_DISPATCH_RECORDING_FINALIZE_WAIT_MAX_MS` (5 min): maximum
 *   post-call wait measured from call end or `finalize_recording` creation.
 * - `DEFAULT_VOICE_DISPATCH_RECORDING_WAIT_MAX_MS` (60 min): total safety cap
 *   measured from `request_dispatch` work item creation (or last ops repair),
 *   preventing unbounded waiting if a call never closes.
 */
export const DEFAULT_VOICE_DISPATCH_RECORDING_FINALIZE_WAIT_MAX_MS = 300_000;
export const DEFAULT_VOICE_DISPATCH_RECORDING_WAIT_MAX_MS = 3_600_000;
export const VOICE_DISPATCH_RECORDING_WAIT_POLL_DELAY_SECONDS = 5;
export const VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX =
  "VOICE_DISPATCH_WAITING_FOR_RECORDING";
export const VOICE_DISPATCH_RECORDING_WAIT_TIMEOUT_ERROR_PREFIX =
  "VOICE_DISPATCH_RECORDING_WAIT_TIMEOUT";
export const VOICE_DISPATCH_RECORDING_FINALIZE_FAILED_ERROR_PREFIX =
  "VOICE_DISPATCH_RECORDING_FINALIZE_FAILED";

function resolvePositiveWaitMs(
  overrideMs: number | undefined,
  fallbackMs: number,
): number {
  if (
    typeof overrideMs === "number" &&
    Number.isFinite(overrideMs) &&
    overrideMs > 0
  ) {
    return Math.floor(overrideMs);
  }
  return fallbackMs;
}

function readRecordingOnlyComplianceBlock(error: unknown): {
  message: string;
  orderId?: string;
} | null {
  if (
    !(error instanceof ApiRequestError) ||
    error.code !== "DISPATCH_COMPLIANCE_BLOCKED"
  ) {
    return null;
  }
  const response = error.getResponse();
  const envelope =
    response && typeof response === "object"
      ? (
          response as {
            error?: {
              code?: unknown;
              message?: unknown;
              details?: Record<string, unknown>;
            };
          }
        ).error
      : undefined;
  const details = envelope?.details;
  const gateTypes = details?.gateTypes;
  if (
    !Array.isArray(gateTypes) ||
    gateTypes.length === 0 ||
    !gateTypes.every((gateType) => gateType === "recording")
  ) {
    return null;
  }
  const message =
    typeof envelope?.message === "string" && envelope.message.trim().length > 0
      ? envelope.message.trim()
      : "Order cannot dispatch until recording compliance gate is cleared.";
  const orderId =
    typeof details?.orderId === "string" && details.orderId.trim().length > 0
      ? details.orderId.trim()
      : undefined;
  return orderId ? { message, orderId } : { message };
}

function nextOrderAggregateVersion(
  rawVersion: number | string | null | undefined,
  recordVersion: unknown,
): number {
  const candidate = rawVersion ?? recordVersion;
  const currentVersion =
    typeof candidate === "number" || typeof candidate === "string"
      ? Number(candidate)
      : 1;
  return Number.isFinite(currentVersion) && currentVersion > 0
    ? Math.trunc(currentVersion) + 1
    : 2;
}

export class LeaseFencedError extends Error {
  constructor(
    message = "Work item lease was superseded or expired; execution fenced",
  ) {
    super(message);
    this.name = "LeaseFencedError";
  }
}

export interface VoiceWorkItemRecord {
  workId: string;
  commandId?: string | null;
  voiceSessionId?: string | null;
  workType: string;
  dedupeKey: string;
  payloadRef?: string | null;
  leaseEpoch: number;
  attempt: number;
  createdAt?: string | null;
}

export interface VoiceWorkExecutionResult {
  workId: string;
  workType: string;
  commandId?: string | null | undefined;
  success: boolean;
  result?: unknown;
  error?: string;
  fenced?: boolean;
  deferred?: boolean;
}

export type CustomWorkItemHandler = (
  work: VoiceWorkItemRecord,
  runner: VoiceCommandRunnerService,
) => Promise<unknown>;

const STALE_RECORDING_FLAGS = new Set([
  "recording_pending",
  "recording_pending_callback",
  "recording_missing",
]);

function boundRecordingFlags(value: unknown): string[] {
  const flags = Array.isArray(value)
    ? value.filter((flag): flag is string => typeof flag === "string")
    : [];
  const hasStale = flags.some((flag) => STALE_RECORDING_FLAGS.has(flag));
  const boundCount = flags.filter((flag) => flag === "recording_bound").length;
  if (!hasStale && boundCount === 1) {
    return [...flags];
  }
  return [
    ...flags.filter(
      (flag) => flag !== "recording_bound" && !STALE_RECORDING_FLAGS.has(flag),
    ),
    "recording_bound",
  ];
}

/**
 * Shared "booking succeeded" tail (SD §7.2): records the append-only audit
 * intent for a committed order and enqueues its dispatch/notify/audit
 * follow-up work through the existing `commands.enqueue` dedupe path
 * (`voice.work_item.dedupe_key`), in the same transaction as the order
 * commit. `execute()` below (the checkpoint/proof-gated background path)
 * and `VoiceDomainToolPorts`'s confirmation-tool `create_booking` effect
 * (VOICE-R03-CONFIRM-TX-DISPATCH-20261210) both call this instead of each
 * maintaining their own copy, so neither path can create an order that
 * never gets dispatched. `ON CONFLICT DO NOTHING` on the audit insert makes
 * a retried call -- the confirmation-tool path's recovery when a prior
 * attempt in the same transaction already wrote it -- a no-op rather than
 * a duplicate-key failure.
 */
export async function recordBookingAuditAndEnqueueFollowUp(
  commands: VoiceBookingCommandService,
  tx: VoiceQueryExecutor,
  commandId: string,
  orderId: string,
  voiceSessionId: string,
  auditRecord: Record<string, unknown>,
): Promise<void> {
  await tx.query(
    `INSERT INTO voice.booking_audit_intent (command_id, order_id, record)
     VALUES ($1,$2,$3::jsonb)
     ON CONFLICT (command_id) DO NOTHING`,
    [commandId, orderId, JSON.stringify(auditRecord)],
  );
  for (const type of [
    "request_dispatch",
    "notify_booking_result",
    "publish_booking_audit",
  ] as const) {
    await commands.enqueue(tx, commandId, voiceSessionId, type);
  }
}

/**
 * Trusted in-process background runner & executor for voice operations.
 *
 * SD §3.4, §15:
 * - media / API separated deployment
 * - warm instance & persistent CPU to process background jobs after last call terminates
 * - handles: pending booking commands, driver deadlines/timeouts, recording finalize, callbacks
 * - DB lease fencing across revisions: no duplicate side-effects
 * - graceful shutdown drain on SIGTERM / revision switch
 */
@Injectable()
export class VoiceCommandRunnerService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(VoiceCommandRunnerService.name);
  private readonly customHandlers = new Map<string, CustomWorkItemHandler>();

  private isDraining = false;
  private readonly activeExecutions = new Set<Promise<unknown>>();
  private loopRunning = false;
  private loopTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly commands: VoiceBookingCommandService,
    readonly orders: OwnedMobilityRepository,
    @Optional()
    @Inject(forwardRef(() => OwnedAutonomousDispatchExecutorService))
    readonly dispatchExecutor?: OwnedAutonomousDispatchExecutorService,
    @Optional()
    @Inject(forwardRef(() => VoiceCallbackService))
    readonly callbackService?: VoiceCallbackService,
    @Optional()
    @Inject(forwardRef(() => VoiceEvidenceService))
    readonly evidenceService?: VoiceEvidenceService,
    @Optional()
    @Inject(VOICE_MEDIA_RECORDING_ADAPTER)
    readonly mediaAdapter?: VoiceMediaRecordingAdapter,
    @Optional()
    readonly auditNotificationService?: AuditNotificationService,
    @Optional()
    @Inject(VOICE_BOOKING_RESULT_DELIVERY)
    readonly bookingResultDelivery?: VoiceBookingResultDelivery | null,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.VOICE_BACKGROUND_RUNNER_ENABLED !== "true") return;
    if (!this.commands.repository.isEnabled())
      throw new Error("Voice background runner requires PostgreSQL");
    // Start after all domain modules have restored their persisted state.
    // Recording and callbacks still require their durable provider wiring;
    // leave those work items pending rather than running legacy placeholders.
    this.startBackgroundLoop({
      supportedTypes: [
        "execute_booking_command",
        "request_dispatch",
        "publish_booking_audit",
        "notify_booking_result",
        ...(this.mediaAdapter || this.evidenceService?.hasMediaAdapter()
          ? ["finalize_recording"]
          : []),
      ],
    });
  }

  async onModuleDestroy(): Promise<void> {
    const result = await this.drain(9000);
    if (!result.inFlightCompleted)
      this.logger.warn(
        "Voice runner shutdown deadline reached; durable leases remain recoverable",
      );
  }

  registerHandler(workType: string, handler: CustomWorkItemHandler): void {
    this.customHandlers.set(workType, handler);
  }

  get draining(): boolean {
    return this.isDraining;
  }

  get running(): boolean {
    return this.loopRunning;
  }

  async execute(commandId: string) {
    const repository = this.commands.repository;
    const receipt = await repository.findReceiptById(commandId);
    if (!receipt) throw new Error("Voice command not found");
    if (receipt.status !== "pending") return receipt;

    const proof = await repository.withTransaction(async (tx) => {
      await tx.query("SET LOCAL statement_timeout = '5s'");
      const row = await tx.query<{ proof: VoiceBookingCommandProof }>(
        "SELECT proof FROM voice.booking_command_proof WHERE command_id = $1",
        [commandId],
      );
      if (!row.rows[0]) throw new Error("Accepted command proof missing");
      return row.rows[0].proof;
    });

    if (!this.commands.access)
      throw new Error("Command executor authority unavailable");
    const credential = await this.commands.access.credentialForCommand(
      commandId,
      proof,
    );
    const checkpoint = await this.commands.evidence.requireCheckpoint(
      credential,
      proof.callId,
      proof.checkpoint.checkpointId,
    );
    if (!isDeepStrictEqual(checkpoint, proof.checkpoint))
      throw new Error("Command checkpoint changed");

    return repository.withTransaction(async (tx) => {
      const locked = await lockVoiceCommand(
        repository,
        tx,
        proof.request.voiceSessionId,
        receipt.intentId,
      );
      const current = await repository.findReceiptById(commandId, tx);
      if (!current) throw new Error("Command disappeared");
      if (current.status !== "pending") return current;
      this.commands.replay(current, proof.request);
      if (
        current.brandId !== proof.authority.brandId ||
        current.callId !== proof.callId ||
        current.intentId !== proof.request.intentId ||
        current.action !== "create_owned_order"
      )
        throw new Error("Command proof scope mismatch");

      const bound = await tx.query(
        `SELECT order_id FROM ops.phase1_owned_orders
        WHERE voice_intent_id = $1 OR call_id = $2 FOR UPDATE`,
        [current.intentId, current.callId],
      );
      if (bound.rows.length || locked.intent.boundOrderId || current.orderId)
        throw new Error(
          "Pending command has an order; manual reconciliation required",
        );

      let snapshot;
      try {
        snapshot = await this.commands.validate(locked, proof, true);
      } catch (error) {
        const domainFailure =
          error instanceof VoiceBookingRejection ||
          (error instanceof ApiRequestError &&
            [
              "VOICE_CONFIRMATION_REQUIRED",
              "VOICE_SERVICE_AREA_REVIEW_REQUIRED",
              "BOOKING_REQUIREMENTS_INVALID",
              "MULTI_TAXI_SERVICE_PRODUCT_NOT_ALLOWED",
            ].includes(error.code));
        if (!domainFailure || !(error instanceof ApiRequestError)) throw error;
        await tx.query(
          `UPDATE voice.command_receipt SET status = 'rejected',
          error_code = $2, error_reason = 'Accepted booking prerequisites no longer hold',
          result_version = result_version + 1 WHERE command_id = $1`,
          [commandId, error.code],
        );
        await tx.query(
          "UPDATE voice.session SET commit_status = 'rejected', session_version = session_version + 1 WHERE voice_session_id = $1",
          [locked.session.voiceSessionId],
        );
        await tx.query(
          "UPDATE voice.intent SET status = 'rejected' WHERE intent_id = $1",
          [current.intentId],
        );
        await this.commands.enqueue(
          tx,
          commandId,
          locked.session.voiceSessionId,
          "notify_booking_result",
        );
        await this.complete(tx, commandId);
        return (await repository.findReceiptById(commandId, tx))!;
      }

      const order = prepareVoiceOrder({
        commandId,
        callId: current.callId,
        intentId: current.intentId,
        resourceScopeId: proof.authority.resourceScopeId,
        confirmationId: proof.request.confirmationId,
        recordingId: checkpoint.recordingId!,
        checkpointId: checkpoint.checkpointId,
        actorId: proof.authority.actorId,
        snapshotHash: proof.request.snapshotHash,
        snapshot,
      });
      // A recording can finish while an already accepted booking is still
      // pending. Preserve that completed manifest when the original order
      // finally commits, rather than replacing it with the checkpoint ID.
      const finalizedRecording = await readFinalizedCallRecording(
        tx,
        current.callId,
      );
      if (finalizedRecording) Object.assign(order, finalizedRecording);
      // `validate` locked this scope. The order keeps its brand and operating
      // unit, because the scope row can be given to others later.
      const scope = await repository.findResourceScopeById(
        proof.authority.resourceScopeId,
        tx,
      );
      if (scope?.brandId !== proof.authority.brandId)
        throw new Error("Resource scope of the command cannot be proved");
      Object.assign(order, {
        brandId: scope.brandId,
        operatingUnitId: scope.operatingUnitId,
      });
      await this.orders.insertVoiceOrder(tx, order);

      const call = await tx.query(
        `UPDATE crm.phase1_call_sessions
        SET record = record || $2::jsonb, updated_at = now()
        WHERE call_id = $1 AND (linked_order_id IS NULL OR linked_order_id = $3)
        RETURNING call_id`,
        [
          current.callId,
          JSON.stringify({
            linkedOrderId: order.orderId,
            voiceSessionId: locked.session.voiceSessionId,
            sourceChannel: "voice_agent",
            customerConfirmationId: proof.request.confirmationId,
            recordingEvidenceRef: order.recordingEvidenceRef,
          }),
          order.orderId,
        ],
      );
      if (call.rowCount !== 1)
        throw new Error("Call link unavailable or already bound");

      const consumed = await tx.query(
        `UPDATE voice.confirmation SET state = 'consumed', consumed_command_id = $2
        WHERE confirmation_id = $1 AND state = 'accepted' AND expires_at > clock_timestamp() RETURNING confirmation_id`,
        [proof.request.confirmationId, commandId],
      );
      if (consumed.rowCount !== 1)
        throw new Error(
          "Confirmation expired before order commit; retry same command",
        );

      await tx.query(
        "UPDATE voice.intent SET status = 'committed', bound_order_id = $2 WHERE intent_id = $1",
        [current.intentId, order.orderId],
      );
      await tx.query(
        `UPDATE voice.command_receipt SET status = 'succeeded', order_id = $2,
        result_version = result_version + 1 WHERE command_id = $1`,
        [commandId, order.orderId],
      );
      await tx.query(
        `UPDATE voice.session SET commit_status = 'succeeded', confirmation_state = 'consumed',
        outcome = 'auto_booking_created', session_version = session_version + 1,
        dialog_state = CASE WHEN dialog_state IN ('committing','reconciling') THEN 'awaiting_dispatch' ELSE dialog_state END
        WHERE voice_session_id = $1`,
        [locked.session.voiceSessionId],
      );
      await recordBookingAuditAndEnqueueFollowUp(
        this.commands,
        tx,
        commandId,
        order.orderId,
        locked.session.voiceSessionId,
        {
          action: "voice.booking.created",
          actorType: "voice_agent",
          actorId: proof.authority.actorId,
          brandId: current.brandId,
          resourceScopeId: proof.authority.resourceScopeId,
          callId: current.callId,
          intentId: current.intentId,
          confirmationId: proof.request.confirmationId,
          snapshotHash: proof.request.snapshotHash,
          checkpointId: checkpoint.checkpointId,
        },
      );

      await this.complete(tx, commandId);
      return (await repository.findReceiptById(commandId, tx))!;
    });
  }

  /** Legacy complete method for backward compatibility */
  private async complete(tx: VoiceQueryExecutor, commandId: string) {
    await tx.query(
      "UPDATE voice.work_item SET status = 'completed', leased_until = NULL WHERE command_id = $1 AND work_type = 'execute_booking_command'",
      [commandId],
    );
  }

  /**
   * Complete work item with strict lease_epoch CAS check.
   * If another worker/revision overtakes the lease, 0 rows are updated and LeaseFencedError is thrown.
   */
  async completeWorkItem(
    tx: VoiceQueryExecutor,
    workId: string,
    leaseEpoch: number,
  ): Promise<void> {
    const res = await tx.query(
      `UPDATE voice.work_item
      SET status = 'completed', leased_until = NULL, last_error = NULL
      WHERE work_id = $1 AND lease_epoch = $2 AND status = 'leased'
      RETURNING work_id`,
      [workId, leaseEpoch],
    );
    if (res.rowCount !== 1) {
      throw new LeaseFencedError(
        `Work item ${workId} was overtaken by another revision/lease (expected epoch ${leaseEpoch})`,
      );
    }
  }

  /**
   * Records a started or terminal attempt audit event if voice.phase1_work_item_attempt_audits exists.
   * Tolerates schemas/environments where V0101 has not been applied (e.g. legacy UV matrix suites).
   */
  private async recordAttemptAudit(
    tx: VoiceQueryExecutor,
    params: {
      workId: string;
      attemptNo: number;
      leaseEpoch: number;
      attemptStage: "started" | "terminal";
      outcome: "started" | "completed" | "failed" | "fenced";
      errorMessage?: string | null;
    },
  ): Promise<void> {
    try {
      const check = await tx.query<{ exists: boolean }>(
        `SELECT to_regclass('voice.phase1_work_item_attempt_audits') IS NOT NULL AS exists`,
      );
      if (check.rows.length > 0 && !check.rows[0]?.exists) {
        return;
      }
    } catch {
      return;
    }

    if (params.attemptStage === "started") {
      await tx.query(
        `INSERT INTO voice.phase1_work_item_attempt_audits (
          work_id, attempt_no, lease_epoch, attempt_stage, outcome, started_at
        ) VALUES ($1, $2, $3, 'started', 'started', now())
        ON CONFLICT (work_id, lease_epoch, attempt_no, attempt_stage) DO NOTHING`,
        [params.workId, params.attemptNo, params.leaseEpoch],
      );
    } else if (params.outcome === "completed") {
      await tx.query(
        `INSERT INTO voice.phase1_work_item_attempt_audits (
          work_id, attempt_no, lease_epoch, attempt_stage, outcome, finished_at
        ) VALUES ($1, $2, $3, 'terminal', 'completed', now())
        ON CONFLICT (work_id, lease_epoch, attempt_no, attempt_stage) DO NOTHING`,
        [params.workId, params.attemptNo, params.leaseEpoch],
      );
    } else if (params.outcome === "fenced") {
      await tx.query(
        `INSERT INTO voice.phase1_work_item_attempt_audits (
          work_id, attempt_no, lease_epoch, attempt_stage, outcome, error_message, finished_at
        ) VALUES ($1, $2, $3, 'terminal', 'fenced', $4, now())
        ON CONFLICT (work_id, lease_epoch, attempt_no, attempt_stage) DO NOTHING`,
        [
          params.workId,
          params.attemptNo,
          params.leaseEpoch,
          params.errorMessage ?? null,
        ],
      );
    } else {
      await tx.query(
        `INSERT INTO voice.phase1_work_item_attempt_audits (
          work_id, attempt_no, lease_epoch, attempt_stage, outcome, error_message, finished_at
        ) VALUES ($1, $2, $3, 'terminal', 'failed', $4, now())
        ON CONFLICT (work_id, lease_epoch, attempt_no, attempt_stage) DO NOTHING`,
        [
          params.workId,
          params.attemptNo,
          params.leaseEpoch,
          params.errorMessage ?? null,
        ],
      );
    }
  }

  /**
   * Completes a work item within a transaction after checking lease fencing.
   * For finalize_recording, updates call session and single order domain state.
   * Also appends terminal 'completed' event to voice.phase1_work_item_attempt_audits.
   */
  async completeWorkItemWithDomainState(
    tx: VoiceQueryExecutor,
    record: VoiceWorkItemRecord,
    result: unknown,
  ): Promise<void> {
    const workId = record.workId ?? (record as any).work_id;
    const leaseEpoch = record.leaseEpoch ?? (record as any).lease_epoch;
    const attempt = record.attempt ?? (record as any).attempt_count ?? 0;
    const workType = record.workType ?? (record as any).work_type;

    // 1. Lease fencing CAS check: ensure this lease still holds and mark completed atomically
    const res = await tx.query(
      `UPDATE voice.work_item
      SET status = 'completed', leased_until = NULL, last_error = NULL
      WHERE work_id = $1 AND lease_epoch = $2 AND status = 'leased'
      RETURNING work_id`,
      [workId, leaseEpoch],
    );

    if (res.rowCount !== 1) {
      if (workType === "execute_booking_command") {
        const leaseCheck = await tx.query<{
          work_id: string;
          lease_epoch: number;
          status: string;
        }>(
          `SELECT work_id, lease_epoch, status
          FROM voice.work_item
          WHERE work_id = $1`,
          [workId],
        );
        const currentWork = leaseCheck.rows[0];
        const isAlreadyCompletedBooking =
          currentWork?.status === "completed" &&
          currentWork?.lease_epoch === leaseEpoch;

        if (!isAlreadyCompletedBooking) {
          throw new LeaseFencedError(
            `Work item ${workId} was overtaken by another revision/lease (expected epoch ${leaseEpoch}, found ${currentWork?.lease_epoch})`,
          );
        }
      } else {
        throw new LeaseFencedError(
          `Work item ${workId} was overtaken by another revision/lease (expected epoch ${leaseEpoch})`,
        );
      }
    }

    // 2. Domain state updates based on workType
    if (workType === "finalize_recording") {
      const finalResult = (result ?? {}) as {
        scope?: {
          brandId?: string;
          callId?: string;
          recordingId?: string;
          legId?: string | null;
        };
        manifestRef?: {
          objectKey?: string;
          objectVersion?: string;
          checksum?: string;
          byteLength?: number;
          durableAt?: string;
        };
        recordingId?: string | null;
        requestedRecordingId?: string | null;
        recordingUrl?: string | null;
        linkedOrderId?: string | null;
        voiceSessionId?: string | null;
        verifiedAt?: string | null;
      };

      let parsedPayload: Record<string, unknown> = {};
      if (record.payloadRef) {
        try {
          parsedPayload = JSON.parse(record.payloadRef);
        } catch {
          parsedPayload = {};
        }
      }

      let callId =
        finalResult.scope?.callId ??
        (parsedPayload.callId as string | undefined) ??
        record.dedupeKey.replace(/^finalize_recording:(ai:|call:)?/, "");
      const recordingUrl =
        finalResult.recordingUrl ??
        (parsedPayload.recordingUrl as string | undefined) ??
        null;
      const voiceSessionId =
        record.voiceSessionId ??
        finalResult.voiceSessionId ??
        (parsedPayload.voiceSessionId as string | undefined) ??
        null;
      const requestedOrderId =
        finalResult.linkedOrderId ??
        (parsedPayload.linkedOrderId as string | undefined) ??
        null;
      let linkedOrderIds = requestedOrderId ? [requestedOrderId] : [];
      let crmLinkedOrderId: string | null = null;

      // AUDIT-VOICE-APPLICATION-REGRESSION-20261018 review round 2 (F3):
      // this is the single choke point every finalize_recording completion
      // actually reaches (handleFinalizeRecording's own real-adapter
      // result, any future registered custom handler, and direct test
      // callers alike) -- require the FULL verified manifest/recording
      // identity contract (`VoiceEvidenceService.FinalizeRecordingResult`)
      // here rather than in any one upstream caller, and rather than
      // accepting a truthy `objectKey`/`checksum` alone (a key-only or
      // partial manifestRef used to pass this guard; `recordingId` could
      // silently fall back to a payload value or a fabricated
      // `rec-${callId}` with no connection to what was actually recorded).
      // A missing/incomplete manifest is NOT the same as "no audit table"
      // or "no linked order": those are optional, honestly-absent context
      // this method already tolerates; a recording finalize result with
      // incomplete object/version/checksum/coverage evidence, no verified
      // recording identity, or a recording identity that does not match
      // what was actually requested (`scope.recordingId`) is never a
      // legitimate completion. Thrown inside the same transaction as the
      // lease-fencing `status = 'completed'` update above, so a real
      // rollback (see `VoiceBookingRepository.withTransaction`) leaves the
      // work item exactly as `leased` for `executeNextWorkItem`'s own
      // existing retry/fencing catch to handle, the same as any other
      // execution failure.
      const verified = validateFinalRecordingResult(finalResult);
      if (
        (typeof parsedPayload.recordingId === "string" &&
          parsedPayload.recordingId !== verified.recordingId) ||
        (!voiceSessionId &&
          typeof parsedPayload.callId === "string" &&
          parsedPayload.callId !== verified.scope.callId) ||
        (!voiceSessionId &&
          typeof parsedPayload.brandId === "string" &&
          parsedPayload.brandId !== verified.scope.brandId) ||
        (typeof parsedPayload.legId === "string" &&
          parsedPayload.legId !== verified.scope.legId)
      )
        throw new Error(
          "voice_recording_manifest_unverified: requested recording scope mismatch",
        );
      const recordingId = verified.recordingId;
      const manifestEvidenceRef = verified.manifestRef.objectKey;

      if (voiceSessionId) {
        // Booking commits hold the original session before touching the call.
        // Use that same ordering, then read the now-current bound order.
        await tx.query(
          "SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
          [voiceSessionId],
        );
        const context = await readVoiceRecordingContext(tx, voiceSessionId);
        if (!context) throw new Error("Voice recording context unavailable");
        if (
          verified.scope.callId !== context.callId ||
          verified.scope.brandId !== context.brandId
        )
          throw new Error(
            "voice_recording_manifest_unverified: original session scope mismatch",
          );
        if (!parsedPayload.recordingId) {
          const canonical =
            await this.commands.repository.resolveRecordingContinuationScope(
              voiceSessionId,
              tx,
            );
          if (!isDeepStrictEqual(canonical, verified.scope))
            throw new Error(
              "voice_recording_manifest_unverified: durable recording identity mismatch",
            );
        }
        callId = context.callId;
        linkedOrderIds = context.linkedOrderIds;
      }

      // Update call session in crm.phase1_call_sessions
      if (callId) {
        const callRow = await tx.query<{ record?: unknown }>(
          `SELECT record FROM crm.phase1_call_sessions WHERE call_id = $1 FOR UPDATE`,
          [callId],
        );
        if (callRow.rows[0]) {
          const raw = callRow.rows[0].record;
          const existingRecord =
            typeof raw === "string"
              ? JSON.parse(raw)
              : ((raw ?? {}) as Record<string, unknown>);
          if (
            typeof existingRecord.linkedOrderId === "string" &&
            existingRecord.linkedOrderId.trim().length > 0
          ) {
            crmLinkedOrderId = existingRecord.linkedOrderId.trim();
          }
          const updatedRecord = {
            ...existingRecord,
            recordingId,
            recordingUrl: recordingUrl ?? existingRecord.recordingUrl ?? null,
            recordingState: "bound",
            recordingEvidenceRef: manifestEvidenceRef ?? recordingId,
            flags: boundRecordingFlags(existingRecord.flags),
          };
          await tx.query(
            `UPDATE crm.phase1_call_sessions
            SET record = $2::jsonb, updated_at = now()
            WHERE call_id = $1`,
            [callId, JSON.stringify(updatedRecord)],
          );
        }
      }

      // The voice schema uses finalized; the separate CRM projection is bound.
      if (voiceSessionId) {
        await tx.query(
          `UPDATE voice.session
          SET recording_state = 'finalized', session_version = session_version + 1
          WHERE voice_session_id = $1`,
          [voiceSessionId],
        );
      }

      // A change or cancellation can link an older order to this session.
      // Only the originating call (or its explicit legacy CRM link) may bind it.
      for (const orderId of [...new Set(linkedOrderIds)].sort()) {
        const orderRow = await tx.query<{
          record:
            | (Partial<OwnedOrderRecord> & { recordingEvidenceRef?: string })
            | string
            | null;
          aggregate_version?: number | string | null;
        }>(
          `SELECT record, aggregate_version FROM ops.phase1_owned_orders WHERE order_id = $1
           AND (call_id = $2 OR (call_id IS NULL AND order_id = $3))
           FOR UPDATE`,
          [orderId, callId, crmLinkedOrderId],
        );
        if (!orderRow.rows[0]) continue;
        const rawOrder = orderRow.rows[0].record;
        const order = (
          typeof rawOrder === "string" ? JSON.parse(rawOrder) : (rawOrder ?? {})
        ) as Partial<OwnedOrderRecord> & { recordingEvidenceRef?: string };
        const canWakeDispatch =
          order.status !== "cancelled" && order.status !== "completed";
        const complianceFlags = boundRecordingFlags(order.complianceFlags);
        const alreadyBound =
          order.recordingId === recordingId &&
          order.recordingEvidenceRef === manifestEvidenceRef &&
          order.status !== "recording_pending" &&
          isDeepStrictEqual(order.complianceFlags, complianceFlags);
        if (!alreadyBound) {
          const nextVersion = nextOrderAggregateVersion(
            orderRow.rows[0].aggregate_version,
            order.aggregateVersion,
          );

          const patch = {
            recordingId,
            recordingEvidenceRef: manifestEvidenceRef,
            complianceFlags,
            ...(order.status === "recording_pending"
              ? { status: "ready_for_dispatch" }
              : {}),
            aggregateVersion: nextVersion,
            updatedAt: new Date().toISOString(),
          };
          await tx.query(
            `UPDATE ops.phase1_owned_orders
             SET record = COALESCE(record, '{}'::jsonb) || $2::jsonb,
                 status = COALESCE($2::jsonb ->> 'status', status),
                 updated_at = ($2::jsonb ->> 'updatedAt')::timestamptz
             WHERE order_id = $1`,
            [orderId, JSON.stringify(patch)],
          );
        }

        if (canWakeDispatch) {
          await tx.query(
            `UPDATE voice.work_item w
             SET run_after = now(),
                 last_error = CASE
                   WHEN w.last_error LIKE $2 THEN NULL
                   ELSE w.last_error
                 END
             FROM voice.command_receipt r
             WHERE w.command_id = r.command_id
               AND r.order_id = $1
               AND w.work_type = 'request_dispatch'
               AND w.status = 'pending'`,
            [orderId, `${VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX}%`],
          );
        }
      }
    }

    // 3. Record terminal 'completed' attempt audit
    await this.recordAttemptAudit(tx, {
      workId,
      attemptNo: attempt,
      leaseEpoch,
      attemptStage: "terminal",
      outcome: "completed",
    });
  }

  /**
   * Generic work item enqueueing supporting all voice background jobs.
   * Retransmission / duplicate submission reads back existing row and checks payload/metadata match;
   * rejects differing payloads with VOICE_ACTION_PAYLOAD_CONFLICT.
   */
  async enqueueWorkItem(
    tx: VoiceQueryExecutor,
    item: {
      commandId?: string | null;
      voiceSessionId?: string | null;
      workType: string;
      dedupeKey: string;
      payloadRef?: string | null;
      runAfter?: Date | string;
    },
  ): Promise<void> {
    const res = await tx.query(
      `INSERT INTO voice.work_item (command_id, voice_session_id, work_type, dedupe_key, payload_ref, run_after)
      VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, now()))
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING work_id`,
      [
        item.commandId ?? null,
        item.voiceSessionId ?? null,
        item.workType,
        item.dedupeKey,
        item.payloadRef ?? null,
        item.runAfter
          ? typeof item.runAfter === "string"
            ? item.runAfter
            : item.runAfter.toISOString()
          : null,
      ],
    );

    if (res.rowCount === 0) {
      // Deduplication collision: verify metadata and payload match
      const existing = await tx.query<{
        work_id: string;
        command_id: string | null;
        voice_session_id: string | null;
        work_type: string;
        dedupe_key: string;
        payload_ref: string | null;
      }>(
        `SELECT work_id, command_id, voice_session_id, work_type, dedupe_key, payload_ref
        FROM voice.work_item
        WHERE dedupe_key = $1 LIMIT 1`,
        [item.dedupeKey],
      );
      const row = existing.rows[0];
      if (row) {
        if (
          row.work_type !== item.workType ||
          (row.voice_session_id ?? null) !== (item.voiceSessionId ?? null) ||
          (row.command_id ?? null) !== (item.commandId ?? null)
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_ACTION_PAYLOAD_CONFLICT",
            `Deduplication conflict on '${item.dedupeKey}': work metadata differs.`,
          );
        }

        if (item.payloadRef && row.payload_ref) {
          let incomingParsed: unknown;
          let existingParsed: unknown;
          try {
            incomingParsed = JSON.parse(item.payloadRef);
            existingParsed = JSON.parse(row.payload_ref);
          } catch {
            incomingParsed = item.payloadRef;
            existingParsed = row.payload_ref;
          }

          if (!isDeepStrictEqual(incomingParsed, existingParsed)) {
            throw new ApiRequestError(
              409,
              "VOICE_ACTION_PAYLOAD_CONFLICT",
              `Deduplication conflict on '${item.dedupeKey}': payload differs from existing record.`,
            );
          }
        }
      }
    }
  }

  /**
   * Controlled ops-authorized repair of failed work items on the existing voice.work_item row.
   * Consensus-packet.md §B7:
   * - In-place repair verifying work_id, previous failed status, and expected_lease_epoch
   * - Request-level idempotency on (work_id, request_id) returns existing audit
   * - Inserts immutable audit into voice.phase1_work_item_repair_audits
   * - Resets attempt count to 0 with finite allocatedMaxAttempts budget
   * - Preserves work ID, command ID, voice session ID, payload, and receipt
   */
  async repairFailedWorkItem(params: {
    workId: string;
    requestId: string;
    actorId: string;
    reason: string;
    expectedLeaseEpoch: number;
    allocatedMaxAttempts?: number | undefined;
  }): Promise<{
    repairId: string;
    workId: string;
    requestId: string;
    actorId: string;
    reason: string;
    expectedLeaseEpoch: number;
    previousStatus: string;
    previousAttemptCount: number;
    previousLastError: string | null;
    allocatedMaxAttempts: number;
    createdAt: string;
    deduped?: boolean;
  }> {
    const repository = this.commands.repository;
    const allocatedMaxAttempts = params.allocatedMaxAttempts ?? 5;

    return repository.withTransaction(async (tx) => {
      await tx.query("SET LOCAL lock_timeout = '2s'");
      await tx.query("SET LOCAL statement_timeout = '5s'");

      // Check deduplication first on (work_id, request_id)
      const existingAudit = await tx.query<{
        repair_id: string;
        work_id: string;
        request_id: string;
        actor_id: string;
        reason: string;
        expected_lease_epoch: number;
        previous_status: string;
        previous_attempt_count: number;
        previous_last_error: string | null;
        allocated_max_attempts: number;
        created_at: Date | string;
      }>(
        `SELECT * FROM voice.phase1_work_item_repair_audits
        WHERE work_id = $1 AND request_id = $2 LIMIT 1`,
        [params.workId, params.requestId],
      );
      if (existingAudit.rows[0]) {
        const row = existingAudit.rows[0];
        return {
          repairId: row.repair_id,
          workId: row.work_id,
          requestId: row.request_id,
          actorId: row.actor_id,
          reason: row.reason,
          expectedLeaseEpoch: row.expected_lease_epoch,
          previousStatus: row.previous_status,
          previousAttemptCount: row.previous_attempt_count,
          previousLastError: row.previous_last_error,
          allocatedMaxAttempts: row.allocated_max_attempts,
          createdAt: new Date(row.created_at).toISOString(),
          deduped: true,
        };
      }

      // Lock existing work item row
      const workRow = await tx.query<{
        work_id: string;
        status: string;
        attempt: number;
        lease_epoch: number;
        last_error: string | null;
      }>(
        `SELECT work_id, status, attempt, lease_epoch, last_error
        FROM voice.work_item
        WHERE work_id = $1 FOR UPDATE`,
        [params.workId],
      );
      const work = workRow.rows[0];
      if (!work) {
        throw new ApiRequestError(
          404,
          "WORK_ITEM_NOT_FOUND",
          `Voice work item ${params.workId} not found.`,
        );
      }

      if (work.status !== "failed") {
        throw new ApiRequestError(
          409,
          "WORK_ITEM_NOT_FAILED",
          `Cannot repair work item ${params.workId} with status '${work.status}'; only 'failed' items can be repaired.`,
        );
      }

      if (work.lease_epoch !== params.expectedLeaseEpoch) {
        throw new ApiRequestError(
          409,
          "LEASE_EPOCH_MISMATCH",
          `Work item ${params.workId} lease epoch mismatch: expected ${params.expectedLeaseEpoch}, found ${work.lease_epoch}.`,
        );
      }

      // Insert audit into append-only voice.phase1_work_item_repair_audits
      const auditInsert = await tx.query<{
        repair_id: string;
        work_id: string;
        request_id: string;
        actor_id: string;
        reason: string;
        expected_lease_epoch: number;
        previous_status: string;
        previous_attempt_count: number;
        previous_last_error: string | null;
        allocated_max_attempts: number;
        created_at: Date | string;
      }>(
        `INSERT INTO voice.phase1_work_item_repair_audits (
          work_id, request_id, actor_id, reason, expected_lease_epoch,
          previous_status, previous_attempt_count, previous_last_error, allocated_max_attempts
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING *`,
        [
          work.work_id,
          params.requestId,
          params.actorId,
          params.reason,
          params.expectedLeaseEpoch,
          work.status,
          work.attempt,
          work.last_error,
          allocatedMaxAttempts,
        ],
      );
      const audit = auditInsert.rows[0];
      if (!audit) {
        throw new Error("Failed to insert repair audit record");
      }

      // Update work item in-place
      await tx.query(
        `UPDATE voice.work_item
        SET status = 'pending',
            attempt = 0,
            run_after = now(),
            leased_until = NULL,
            last_error = NULL
        WHERE work_id = $1`,
        [params.workId],
      );

      return {
        repairId: audit.repair_id,
        workId: audit.work_id,
        requestId: audit.request_id,
        actorId: audit.actor_id,
        reason: audit.reason,
        expectedLeaseEpoch: audit.expected_lease_epoch,
        previousStatus: audit.previous_status,
        previousAttemptCount: audit.previous_attempt_count,
        previousLastError: audit.previous_last_error,
        allocatedMaxAttempts: audit.allocated_max_attempts,
        createdAt: new Date(audit.created_at).toISOString(),
        deduped: false,
      };
    });
  }

  /**
   * Core dispatcher claiming 1 work item across supported background work types.
   * Uses SKIP LOCKED and lease_epoch CAS fencing to prevent cross-revision duplicate execution.
   */
  async runOnce(options?: {
    supportedTypes?: string[] | undefined;
    maxAttempts?: number | undefined;
    recordingWaitMaxMs?: number | undefined;
    recordingFinalizeWaitMaxMs?: number | undefined;
  }): Promise<VoiceWorkExecutionResult | null> {
    if (this.isDraining) {
      return null;
    }

    // Track the full claim, domain effect and queue acknowledgement, so drain
    // cannot return while a claimed item is still being committed or retried.
    const execution = this.executeNextWorkItem(options);
    this.activeExecutions.add(execution);
    try {
      return await execution;
    } finally {
      this.activeExecutions.delete(execution);
    }
  }

  private async executeNextWorkItem(options?: {
    supportedTypes?: string[] | undefined;
    maxAttempts?: number | undefined;
    recordingWaitMaxMs?: number | undefined;
    recordingFinalizeWaitMaxMs?: number | undefined;
  }): Promise<VoiceWorkExecutionResult | null> {
    const repository = this.commands.repository;
    const maxAttempts = options?.maxAttempts ?? 5;
    const recordingWaitMaxMs = resolvePositiveWaitMs(
      options?.recordingWaitMaxMs,
      DEFAULT_VOICE_DISPATCH_RECORDING_WAIT_MAX_MS,
    );
    const recordingFinalizeWaitMaxMs = resolvePositiveWaitMs(
      options?.recordingFinalizeWaitMaxMs,
      DEFAULT_VOICE_DISPATCH_RECORDING_FINALIZE_WAIT_MAX_MS,
    );

    const supportedTypes = options?.supportedTypes ?? null;

    const work = await repository.withTransaction(async (tx) => {
      await tx.query("SET LOCAL lock_timeout = '2s'");
      await tx.query("SET LOCAL statement_timeout = '5s'");
      const rows = await tx.query<{
        work_id: string;
        command_id: string | null;
        voice_session_id: string | null;
        work_type: string;
        dedupe_key: string;
        payload_ref: string | null;
        lease_epoch: number;
        attempt: number;
        created_at?: Date | string | null;
      }>(
        `
        WITH candidate AS (
          SELECT work_id FROM voice.work_item
          WHERE ((status = 'pending' AND run_after <= now()) OR (status = 'leased' AND leased_until < now()))
          AND ($1::text[] IS NULL OR work_type = ANY($1))
          ORDER BY run_after, work_id FOR UPDATE SKIP LOCKED LIMIT 1
        ) UPDATE voice.work_item w SET status = 'leased', attempt = attempt + 1,
          lease_epoch = lease_epoch + 1, leased_until = now() + interval '30 seconds'
          FROM candidate c WHERE w.work_id = c.work_id
          RETURNING w.work_id, w.command_id, w.voice_session_id, w.work_type, w.dedupe_key, w.payload_ref, w.lease_epoch, w.attempt, w.created_at`,
        [supportedTypes],
      );
      return rows.rows[0];
    });

    if (!work) return null;

    // Record 'started' attempt audit
    await repository.withTransaction(async (tx) => {
      await this.recordAttemptAudit(tx, {
        workId: work.work_id,
        attemptNo: work.attempt,
        leaseEpoch: work.lease_epoch,
        attemptStage: "started",
        outcome: "started",
      });
    });

    const record: VoiceWorkItemRecord = {
      workId: work.work_id,
      commandId: work.command_id,
      voiceSessionId: work.voice_session_id,
      workType: work.work_type,
      dedupeKey: work.dedupe_key,
      payloadRef: work.payload_ref,
      leaseEpoch: work.lease_epoch,
      attempt: work.attempt,
      createdAt:
        work.created_at instanceof Date
          ? work.created_at.toISOString()
          : typeof work.created_at === "string"
            ? work.created_at
            : null,
    };

    const executePromise = this.dispatchWorkItem(record);

    try {
      const result = await executePromise;

      // Complete work item with lease fencing check and domain state update
      await repository.withTransaction(async (tx) => {
        await tx.query("SET LOCAL lock_timeout = '2s'");
        await tx.query("SET LOCAL statement_timeout = '5s'");
        await this.completeWorkItemWithDomainState(tx, record, result);
      });

      return {
        workId: record.workId,
        workType: record.workType,
        commandId: record.commandId,
        success: true,
        result,
      };
    } catch (error) {
      if (error instanceof LeaseFencedError) {
        this.logger.warn(
          `[VoiceRunner] Fenced on ${record.workType} (${record.workId}): ${error.message}`,
        );

        await repository.withTransaction(async (tx) => {
          await this.recordAttemptAudit(tx, {
            workId: record.workId,
            attemptNo: record.attempt,
            leaseEpoch: record.leaseEpoch,
            attemptStage: "terminal",
            outcome: "fenced",
            errorMessage: error.message,
          });
        });

        return {
          workId: record.workId,
          workType: record.workType,
          commandId: record.commandId,
          success: false,
          fenced: true,
          error: error.message,
        };
      }

      if (record.workType === "request_dispatch") {
        const recordingBlock = readRecordingOnlyComplianceBlock(error);
        if (recordingBlock) {
          return this.handleRecordingBlockedDispatch(record, recordingBlock, {
            totalWaitMaxMs: recordingWaitMaxMs,
            finalizeWaitMaxMs: recordingFinalizeWaitMaxMs,
          });
        }
      }

      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[VoiceRunner] Failed ${record.workType} (${record.workId}): ${errorMsg}`,
      );

      await repository.withTransaction(async (tx) => {
        await tx.query("SET LOCAL lock_timeout = '2s'");
        await tx.query("SET LOCAL statement_timeout = '5s'");
        await tx.query(
          `UPDATE voice.work_item
          SET status = CASE WHEN attempt >= $3 THEN 'failed' ELSE 'pending' END,
              leased_until = NULL,
              run_after = now() + (interval '1 second' * LEAST(30, 1 << LEAST(attempt, 5))),
              last_error = $4
          WHERE work_id = $1 AND status = 'leased' AND lease_epoch = $2`,
          [record.workId, record.leaseEpoch, maxAttempts, errorMsg],
        );
        await this.recordAttemptAudit(tx, {
          workId: record.workId,
          attemptNo: record.attempt,
          leaseEpoch: record.leaseEpoch,
          attemptStage: "terminal",
          outcome: "failed",
          errorMessage: errorMsg,
        });
      });

      return {
        workId: record.workId,
        workType: record.workType,
        commandId: record.commandId,
        success: false,
        error: errorMsg,
      };
    }
  }

  private async dispatchWorkItem(work: VoiceWorkItemRecord): Promise<unknown> {
    const custom = this.customHandlers.get(work.workType);
    if (custom) {
      return custom(work, this);
    }

    switch (work.workType) {
      case "execute_booking_command": {
        if (!work.commandId)
          throw new Error("Missing commandId for execute_booking_command");
        return this.execute(work.commandId);
      }

      case "dispatch_timeout":
      case "autonomous_dispatch_timeout": {
        return this.handleDispatchTimeout(work);
      }

      case "finalize_recording": {
        return this.handleFinalizeRecording(work);
      }

      case "execute_callback": {
        return this.handleExecuteCallback(work);
      }

      case "request_dispatch": {
        if (!work.commandId)
          throw new Error("Missing commandId for request_dispatch");
        const receipt = await this.commands.repository.findReceiptById(
          work.commandId,
        );
        if (receipt?.status !== "succeeded" || !receipt.orderId)
          throw new Error(
            "Committed booking order unavailable for request_dispatch",
          );
        if (!this.dispatchExecutor)
          throw new Error("Automatic dispatch executor is unavailable");
        const precheck = await this.prepareOrderForRequestDispatch(work, {
          orderId: receipt.orderId,
          callId: receipt.callId,
          brandId: receipt.brandId,
        });
        if (precheck.skipResult) {
          return precheck.skipResult;
        }
        return this.dispatchExecutor.requestDispatch(receipt.orderId, {
          requestId: receipt.commandId,
        });
      }

      case "publish_booking_audit": {
        return this.handlePublishBookingAudit(work);
      }

      case "notify_booking_result": {
        return this.handleNotifyBookingResult(work);
      }

      default:
        throw new Error(
          `Unhandled or unsupported work_type: ${work.workType}; stub execution forbidden`,
        );
    }
  }

  private async prepareOrderForRequestDispatch(
    work: VoiceWorkItemRecord,
    receipt: { orderId: string; callId: string; brandId: string },
  ): Promise<{ skipResult: unknown | null }> {
    return this.commands.repository.withTransaction(async (tx) => {
      await tx.query("SET LOCAL lock_timeout = '2s'");
      await tx.query("SET LOCAL statement_timeout = '5s'");

      const leaseRes = await tx.query<{
        work_id?: string;
        status?: string;
        lease_epoch?: number;
      }>(
        `SELECT work_id, status, lease_epoch
         FROM voice.work_item
         WHERE work_id = $1`,
        [work.workId],
      );
      if (leaseRes.rowCount === 0) {
        throw new LeaseFencedError(
          `Work item ${work.workId} no longer exists; execution fenced`,
        );
      }
      const leaseRow = leaseRes.rows[0];
      if (
        leaseRow &&
        ((typeof leaseRow.status === "string" &&
          leaseRow.status !== "leased") ||
          (typeof leaseRow.lease_epoch === "number" &&
            leaseRow.lease_epoch !== work.leaseEpoch))
      ) {
        throw new LeaseFencedError(
          `Work item ${work.workId} was overtaken by another revision/lease (expected epoch ${work.leaseEpoch}, found ${leaseRow.lease_epoch ?? "unknown"})`,
        );
      }

      const orderRes = await tx.query<{
        status?: string | null;
        record?:
          | (Partial<OwnedOrderRecord> & {
              recordingEvidenceRef?: string;
              customerConfirmationId?: string;
            })
          | string
          | null;
        aggregate_version?: number | string | null;
      }>(
        `SELECT status, record, aggregate_version
         FROM ops.phase1_owned_orders
         WHERE order_id = $1
         FOR UPDATE`,
        [receipt.orderId],
      );
      const orderRow = orderRes.rows[0];
      if (
        !orderRow ||
        (typeof orderRow.status !== "string" && orderRow.record == null)
      ) {
        return { skipResult: null };
      }
      const order = (
        typeof orderRow.record === "string"
          ? JSON.parse(orderRow.record)
          : (orderRow.record ?? {})
      ) as Partial<OwnedOrderRecord> & {
        recordingEvidenceRef?: string;
        customerConfirmationId?: string;
      };
      const effectiveStatus =
        typeof orderRow.status === "string" ? orderRow.status : order.status;
      if (effectiveStatus === "cancelled" || effectiveStatus === "completed") {
        return {
          skipResult: {
            status: "terminal",
            reason:
              effectiveStatus === "cancelled"
                ? "order_cancelled"
                : "order_completed",
            orderId: receipt.orderId,
          },
        };
      }

      const hasRecordingId =
        typeof order.recordingId === "string" &&
        order.recordingId.trim().length > 0;
      if (hasRecordingId) {
        return { skipResult: null };
      }
      if (order.callId && order.callId !== receipt.callId) {
        return { skipResult: null };
      }

      const finalized = await readFinalizedCallRecording(tx, receipt.callId);
      const confirmationId =
        typeof order.customerConfirmationId === "string" &&
        order.customerConfirmationId.trim().length > 0
          ? order.customerConfirmationId.trim()
          : null;
      const verifiedCheckpoint =
        !finalized && confirmationId
          ? await readVerifiedConfirmationCheckpoint(tx, {
              callId: receipt.callId,
              brandId: receipt.brandId,
              voiceSessionId: work.voiceSessionId ?? null,
              confirmationId,
            })
          : null;
      const evidence = finalized ?? verifiedCheckpoint;
      if (
        !evidence ||
        !evidence.recordingId.trim() ||
        !evidence.recordingEvidenceRef.trim()
      ) {
        return { skipResult: null };
      }

      const nextVersion = nextOrderAggregateVersion(
        orderRow.aggregate_version,
        order.aggregateVersion,
      );
      const patch = {
        recordingId: evidence.recordingId.trim(),
        recordingEvidenceRef: evidence.recordingEvidenceRef.trim(),
        complianceFlags: boundRecordingFlags(order.complianceFlags),
        ...(effectiveStatus === "recording_pending"
          ? { status: "ready_for_dispatch" }
          : {}),
        aggregateVersion: nextVersion,
        updatedAt: new Date().toISOString(),
      };
      await tx.query(
        `UPDATE ops.phase1_owned_orders
         SET record = COALESCE(record, '{}'::jsonb) || $2::jsonb,
             status = COALESCE($2::jsonb ->> 'status', status),
             updated_at = ($2::jsonb ->> 'updatedAt')::timestamptz
         WHERE order_id = $1`,
        [receipt.orderId, JSON.stringify(patch)],
      );
      return { skipResult: null };
    });
  }

  private async handleRecordingBlockedDispatch(
    record: VoiceWorkItemRecord,
    block: { message: string; orderId?: string },
    limits: { totalWaitMaxMs: number; finalizeWaitMaxMs: number },
  ): Promise<VoiceWorkExecutionResult> {
    const repository = this.commands.repository;
    return repository.withTransaction(async (tx) => {
      await tx.query("SET LOCAL lock_timeout = '2s'");
      await tx.query("SET LOCAL statement_timeout = '5s'");

      let orderId = block.orderId ?? null;
      if (!orderId && record.commandId) {
        const receiptRow = await tx.query<{ order_id: string | null }>(
          `SELECT order_id FROM voice.command_receipt WHERE command_id = $1 LIMIT 1`,
          [record.commandId],
        );
        orderId = receiptRow.rows[0]?.order_id ?? null;
      }

      if (orderId) {
        // Lock the order row so finalize_recording cannot commit a binding
        // between this order read and the finalize_recording status read below.
        const orderRes = await tx.query<{
          status?: string | null;
          record?: Partial<OwnedOrderRecord> | string | null;
          aggregate_version?: number | string | null;
        }>(
          `SELECT status, record, aggregate_version
           FROM ops.phase1_owned_orders
           WHERE order_id = $1
           FOR UPDATE`,
          [orderId],
        );
        const orderRow = orderRes.rows[0];
        if (orderRow) {
          const order = (
            typeof orderRow.record === "string"
              ? JSON.parse(orderRow.record)
              : (orderRow.record ?? {})
          ) as Partial<OwnedOrderRecord>;
          const effectiveStatus =
            typeof orderRow.status === "string"
              ? orderRow.status
              : order.status;
          if (
            effectiveStatus === "cancelled" ||
            effectiveStatus === "completed"
          ) {
            const completeRes = await tx.query(
              `UPDATE voice.work_item
               SET status = 'completed', leased_until = NULL, last_error = NULL
               WHERE work_id = $1 AND status = 'leased' AND lease_epoch = $2
               RETURNING work_id`,
              [record.workId, record.leaseEpoch],
            );
            if (completeRes.rowCount !== 1) {
              const message =
                "Work item lease was superseded while handling cancelled order";
              await this.recordAttemptAudit(tx, {
                workId: record.workId,
                attemptNo: record.attempt,
                leaseEpoch: record.leaseEpoch,
                attemptStage: "terminal",
                outcome: "fenced",
                errorMessage: message,
              });
              return {
                workId: record.workId,
                workType: record.workType,
                commandId: record.commandId,
                success: false,
                fenced: true,
                error: message,
              };
            }
            await this.recordAttemptAudit(tx, {
              workId: record.workId,
              attemptNo: record.attempt,
              leaseEpoch: record.leaseEpoch,
              attemptStage: "terminal",
              outcome: "completed",
            });
            return {
              workId: record.workId,
              workType: record.workType,
              commandId: record.commandId,
              success: true,
              result: {
                status: "terminal",
                reason:
                  effectiveStatus === "cancelled"
                    ? "order_cancelled"
                    : "order_completed",
                orderId,
              },
            };
          }

          if (
            typeof order.recordingId === "string" &&
            order.recordingId.trim().length > 0
          ) {
            const wakeRes = await tx.query(
              `UPDATE voice.work_item
               SET status = 'pending',
                   attempt = GREATEST(attempt - 1, 0),
                   leased_until = NULL,
                   run_after = now(),
                   last_error = NULL
               WHERE work_id = $1 AND status = 'leased' AND lease_epoch = $2
               RETURNING work_id`,
              [record.workId, record.leaseEpoch],
            );
            if (wakeRes.rowCount !== 1) {
              const message =
                "Work item lease was superseded while waking bound recording dispatch";
              await this.recordAttemptAudit(tx, {
                workId: record.workId,
                attemptNo: record.attempt,
                leaseEpoch: record.leaseEpoch,
                attemptStage: "terminal",
                outcome: "fenced",
                errorMessage: message,
              });
              return {
                workId: record.workId,
                workType: record.workType,
                commandId: record.commandId,
                success: false,
                fenced: true,
                error: message,
              };
            }
            await this.recordAttemptAudit(tx, {
              workId: record.workId,
              attemptNo: record.attempt,
              leaseEpoch: record.leaseEpoch,
              attemptStage: "terminal",
              outcome: "failed",
              errorMessage: `${VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX}: recording bound concurrently; retrying immediately`,
            });
            return {
              workId: record.workId,
              workType: record.workType,
              commandId: record.commandId,
              success: false,
              deferred: true,
              error: `${VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX}: ${block.message}`,
            };
          }
        }
      }

      let terminalFailureReason: string | null = null;
      let sessionEnded = false;
      let sessionEndedElapsedMs: number | null = null;
      let finalizeWorkElapsedMs: number | null = null;
      if (record.voiceSessionId) {
        const sessionRes = await tx.query<{
          recording_state: string | null;
          dialog_state?: string | null;
          media_state?: string | null;
          updated_at?: Date | string | null;
          updated_elapsed_ms?: number | string | null;
        }>(
          `SELECT recording_state,
                  dialog_state,
                  media_state,
                  updated_at,
                  EXTRACT(EPOCH FROM (now() - updated_at)) * 1000 AS updated_elapsed_ms
           FROM voice.session
           WHERE voice_session_id = $1
           LIMIT 1`,
          [record.voiceSessionId],
        );
        const sessionRow = sessionRes.rows[0];
        const recordingState = sessionRow?.recording_state ?? null;
        if (recordingState === "failed" || recordingState === "expired") {
          terminalFailureReason = `${VOICE_DISPATCH_RECORDING_FINALIZE_FAILED_ERROR_PREFIX}: Voice session ${record.voiceSessionId} recording_state is '${recordingState}'.`;
        }
        sessionEnded =
          sessionRow != null &&
          (sessionRow.dialog_state === "closed" ||
            sessionRow.media_state === "ended" ||
            sessionRow.recording_state === "finalizing");
        if (sessionEnded && sessionRow) {
          const rawUpdatedElapsed = sessionRow.updated_elapsed_ms;
          if (rawUpdatedElapsed !== null && rawUpdatedElapsed !== undefined) {
            const parsed = Number(rawUpdatedElapsed);
            if (Number.isFinite(parsed)) {
              sessionEndedElapsedMs = parsed;
            }
          } else if (sessionRow.updated_at != null) {
            const parsed =
              Date.now() -
              (sessionRow.updated_at instanceof Date
                ? sessionRow.updated_at.getTime()
                : Date.parse(sessionRow.updated_at));
            if (Number.isFinite(parsed)) {
              sessionEndedElapsedMs = parsed;
            }
          }
        }

        if (!terminalFailureReason) {
          const finalizeRes = await tx.query<{
            work_id: string;
            status: string;
            last_error: string | null;
            created_at?: Date | string | null;
            elapsed_ms?: number | string | null;
          }>(
            `SELECT work_id,
                    status,
                    last_error,
                    created_at,
                    EXTRACT(EPOCH FROM (now() - created_at)) * 1000 AS elapsed_ms
             FROM voice.work_item
             WHERE voice_session_id = $1 AND work_type = 'finalize_recording'
             ORDER BY created_at DESC
             LIMIT 1`,
            [record.voiceSessionId],
          );
          const finalizeRow = finalizeRes.rows[0];
          if (finalizeRow) {
            if (
              finalizeRow.status === "failed" ||
              finalizeRow.status === "dead_letter"
            ) {
              terminalFailureReason = `${VOICE_DISPATCH_RECORDING_FINALIZE_FAILED_ERROR_PREFIX}: finalize_recording work ${finalizeRow.work_id} ended with status '${finalizeRow.status}'${finalizeRow.last_error ? ` (${finalizeRow.last_error})` : ""}.`;
            } else if (finalizeRow.status === "completed") {
              terminalFailureReason = `${VOICE_DISPATCH_RECORDING_FINALIZE_FAILED_ERROR_PREFIX}: finalize_recording work ${finalizeRow.work_id} completed without binding recording evidence.`;
            } else {
              const rawFinalizeElapsed = finalizeRow.elapsed_ms;
              if (
                rawFinalizeElapsed !== null &&
                rawFinalizeElapsed !== undefined
              ) {
                const parsed = Number(rawFinalizeElapsed);
                if (Number.isFinite(parsed)) {
                  finalizeWorkElapsedMs = parsed;
                }
              } else if (finalizeRow.created_at != null) {
                const parsed =
                  Date.now() -
                  (finalizeRow.created_at instanceof Date
                    ? finalizeRow.created_at.getTime()
                    : Date.parse(finalizeRow.created_at));
                if (Number.isFinite(parsed)) {
                  finalizeWorkElapsedMs = parsed;
                }
              }
            }
          }
        }
      }

      if (!terminalFailureReason) {
        const elapsedRes = await tx.query<{
          created_at?: Date | string | null;
          elapsed_ms?: number | string | null;
        }>(
          `SELECT created_at,
                  EXTRACT(EPOCH FROM (now() - created_at)) * 1000 AS elapsed_ms
           FROM voice.work_item
           WHERE work_id = $1`,
          [record.workId],
        );
        let repairElapsedMs: number | null = null;
        const repairTableCheck = await tx
          .query<{
            exists: boolean;
          }>(
            `SELECT to_regclass('voice.phase1_work_item_repair_audits') IS NOT NULL AS exists`,
          )
          .catch(() => ({ rows: [{ exists: false }] }));
        if (repairTableCheck.rows[0]?.exists) {
          const repairRes = await tx.query<{
            repaired_at?: Date | string | null;
            repair_elapsed_ms?: number | string | null;
          }>(
            `SELECT MAX(created_at) AS repaired_at,
                    EXTRACT(EPOCH FROM (now() - MAX(created_at))) * 1000 AS repair_elapsed_ms
             FROM voice.phase1_work_item_repair_audits
             WHERE work_id = $1`,
            [record.workId],
          );
          const rawRepairElapsed = repairRes.rows[0]?.repair_elapsed_ms;
          if (rawRepairElapsed !== null && rawRepairElapsed !== undefined) {
            const parsed = Number(rawRepairElapsed);
            if (Number.isFinite(parsed)) {
              repairElapsedMs = parsed;
            }
          }
        }
        const rawWorkElapsed = elapsedRes.rows[0]?.elapsed_ms;
        const rawWorkElapsedMs =
          rawWorkElapsed !== null && rawWorkElapsed !== undefined
            ? Number(rawWorkElapsed)
            : record.createdAt
              ? Date.now() - Date.parse(record.createdAt)
              : 0;

        const rawFinalizeElapsedMs =
          finalizeWorkElapsedMs ??
          (sessionEnded ? sessionEndedElapsedMs : null);
        if (
          rawFinalizeElapsedMs !== null &&
          Number.isFinite(rawFinalizeElapsedMs)
        ) {
          const finalizeElapsedMs =
            repairElapsedMs !== null
              ? Math.min(rawFinalizeElapsedMs, repairElapsedMs)
              : rawFinalizeElapsedMs;
          if (finalizeElapsedMs >= limits.finalizeWaitMaxMs) {
            terminalFailureReason = `${VOICE_DISPATCH_RECORDING_WAIT_TIMEOUT_ERROR_PREFIX}: Waited ${Math.floor(finalizeElapsedMs)}ms after call end/finalize start (finalize limit ${limits.finalizeWaitMaxMs}ms) for call recording evidence.`;
          }
        }

        if (!terminalFailureReason) {
          const totalElapsedMs =
            repairElapsedMs !== null
              ? Math.min(rawWorkElapsedMs, repairElapsedMs)
              : rawWorkElapsedMs;
          if (
            Number.isFinite(totalElapsedMs) &&
            totalElapsedMs >= limits.totalWaitMaxMs
          ) {
            terminalFailureReason = `${VOICE_DISPATCH_RECORDING_WAIT_TIMEOUT_ERROR_PREFIX}: Waited ${Math.floor(totalElapsedMs)}ms since dispatch work creation (total limit ${limits.totalWaitMaxMs}ms) for call recording evidence.`;
          }
        }
      }

      if (terminalFailureReason) {
        this.logger.error(
          `[VoiceRunner] Failed ${record.workType} (${record.workId}): ${terminalFailureReason}`,
        );
        const failRes = await tx.query(
          `UPDATE voice.work_item
           SET status = 'failed',
               leased_until = NULL,
               last_error = $3
           WHERE work_id = $1 AND status = 'leased' AND lease_epoch = $2
           RETURNING work_id`,
          [record.workId, record.leaseEpoch, terminalFailureReason],
        );
        if (failRes.rowCount !== 1) {
          const message =
            "Work item lease was superseded while failing recording-wait dispatch";
          await this.recordAttemptAudit(tx, {
            workId: record.workId,
            attemptNo: record.attempt,
            leaseEpoch: record.leaseEpoch,
            attemptStage: "terminal",
            outcome: "fenced",
            errorMessage: message,
          });
          return {
            workId: record.workId,
            workType: record.workType,
            commandId: record.commandId,
            success: false,
            fenced: true,
            error: message,
          };
        }
        await this.recordAttemptAudit(tx, {
          workId: record.workId,
          attemptNo: record.attempt,
          leaseEpoch: record.leaseEpoch,
          attemptStage: "terminal",
          outcome: "failed",
          errorMessage: terminalFailureReason,
        });
        return {
          workId: record.workId,
          workType: record.workType,
          commandId: record.commandId,
          success: false,
          error: terminalFailureReason,
        };
      }

      const waitingMsg = `${VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX}: ${block.message}`;
      this.logger.warn(
        `[VoiceRunner] Deferring ${record.workType} (${record.workId}): ${waitingMsg}`,
      );
      const deferRes = await tx.query(
        `UPDATE voice.work_item
         SET status = 'pending',
             attempt = GREATEST(attempt - 1, 0),
             leased_until = NULL,
             run_after = now() + (interval '1 second' * $3),
             last_error = $4
         WHERE work_id = $1 AND status = 'leased' AND lease_epoch = $2
         RETURNING work_id`,
        [
          record.workId,
          record.leaseEpoch,
          VOICE_DISPATCH_RECORDING_WAIT_POLL_DELAY_SECONDS,
          waitingMsg,
        ],
      );
      if (deferRes.rowCount !== 1) {
        const message =
          "Work item lease was superseded while deferring recording-wait dispatch";
        await this.recordAttemptAudit(tx, {
          workId: record.workId,
          attemptNo: record.attempt,
          leaseEpoch: record.leaseEpoch,
          attemptStage: "terminal",
          outcome: "fenced",
          errorMessage: message,
        });
        return {
          workId: record.workId,
          workType: record.workType,
          commandId: record.commandId,
          success: false,
          fenced: true,
          error: message,
        };
      }
      await this.recordAttemptAudit(tx, {
        workId: record.workId,
        attemptNo: record.attempt,
        leaseEpoch: record.leaseEpoch,
        attemptStage: "terminal",
        outcome: "failed",
        errorMessage: waitingMsg,
      });
      return {
        workId: record.workId,
        workType: record.workType,
        commandId: record.commandId,
        success: false,
        deferred: true,
        error: waitingMsg,
      };
    });
  }

  private async handleNotifyBookingResult(work: VoiceWorkItemRecord) {
    if (!work.commandId || !work.voiceSessionId)
      throw new Error("Missing booking context for notify_booking_result");
    const receipt = await this.commands.repository.findReceiptById(
      work.commandId,
    );
    if (!receipt || !["succeeded", "rejected"].includes(receipt.status))
      throw new Error("Final booking result unavailable for notification");
    if (!this.bookingResultDelivery || !this.auditNotificationService)
      throw new Error("Booking result delivery is unavailable");
    let tenantId: string | null = null;
    if (receipt.orderId) {
      const order = await this.commands.repository.withTransaction(
        async (tx) => {
          const result = await tx.query<{ tenant_id: string | null }>(
            "SELECT tenant_id FROM ops.phase1_owned_orders WHERE order_id = $1",
            [receipt.orderId],
          );
          return result.rows[0];
        },
      );
      if (!order)
        throw new Error("Committed booking order unavailable for notification");
      tenantId = order.tenant_id;
    } else if (receipt.status === "succeeded") {
      throw new Error("Committed booking order unavailable for notification");
    }
    const delivery = await this.bookingResultDelivery.deliver({
      idempotencyKey: work.dedupeKey,
      commandId: receipt.commandId,
      voiceSessionId: work.voiceSessionId,
      brandId: receipt.brandId,
      callId: receipt.callId,
      orderId: receipt.orderId,
      bookingStatus: receipt.status as "succeeded" | "rejected",
      errorCode: receipt.errorCode,
    });
    const audit = await this.auditNotificationService.recordAuditLogAsync({
      auditId: generateDeterministicUuid(
        "voice_booking_result_notification",
        work.dedupeKey,
      ),
      actorId: null,
      actorType: "system",
      tenantId,
      moduleName: "voice_booking",
      actionName: "voice.booking.result_notification",
      resourceType: receipt.orderId ? "owned_order" : "voice_command",
      resourceId: receipt.orderId ?? receipt.commandId,
      requestId: receipt.commandId,
      newValuesSummary: {
        commandId: receipt.commandId,
        orderId: receipt.orderId,
        bookingStatus: receipt.status,
        deliveryStatus: delivery.status,
        provider: this.bookingResultDelivery.provider,
        providerMessageId: delivery.providerMessageId,
        simulated: delivery.status === "simulated",
      },
    });
    return {
      status: delivery.status,
      commandId: receipt.commandId,
      orderId: receipt.orderId,
      provider: this.bookingResultDelivery.provider,
      providerMessageId: delivery.providerMessageId,
      auditId: audit.auditId,
    };
  }

  private async handlePublishBookingAudit(work: VoiceWorkItemRecord) {
    if (!work.commandId)
      throw new Error("Missing commandId for publish_booking_audit");
    const receipt = await this.commands.repository.findReceiptById(
      work.commandId,
    );
    if (receipt?.status !== "succeeded" || !receipt.orderId)
      throw new Error(
        "Committed booking order unavailable for publish_booking_audit",
      );
    if (!this.auditNotificationService)
      throw new Error("Booking audit publisher is unavailable");

    const intent = await this.commands.repository.withTransaction(
      async (tx) => {
        const result = await tx.query<{
          order_id: string;
          tenant_id: string | null;
          record: Record<string, unknown>;
        }>(
          `SELECT i.order_id, i.record, o.tenant_id
         FROM voice.booking_audit_intent i
         JOIN ops.phase1_owned_orders o ON o.order_id = i.order_id
         WHERE i.command_id = $1`,
          [receipt.commandId],
        );
        return result.rows[0];
      },
    );
    if (!intent || intent.order_id !== receipt.orderId)
      throw new Error("Committed booking audit intent unavailable");

    // The original booking transaction owns the immutable intent. Publish it
    // through the existing audit sink; a retry uses the same original work key.
    // The executor is system-owned, while the original voice actor and scope
    // remain intact in the intent copied into the business record.
    const auditId = generateDeterministicUuid(
      "voice_booking_audit",
      work.dedupeKey,
    );
    const audit = await this.auditNotificationService.recordAuditLogAsync({
      auditId,
      actorId: null,
      actorType: "system",
      tenantId: intent.tenant_id,
      moduleName: "voice_booking",
      actionName: "voice.booking.created",
      resourceType: "owned_order",
      resourceId: receipt.orderId,
      requestId: receipt.commandId,
      newValuesSummary: {
        ...intent.record,
        commandId: receipt.commandId,
        orderId: receipt.orderId,
      },
    });
    return {
      status: "published",
      commandId: receipt.commandId,
      orderId: receipt.orderId,
      auditId: audit.auditId,
    };
  }

  private async handleDispatchTimeout(
    work: VoiceWorkItemRecord,
  ): Promise<unknown> {
    let payload: Record<string, unknown> = {};
    if (work.payloadRef) {
      try {
        payload = JSON.parse(work.payloadRef);
      } catch {
        payload = { raw: work.payloadRef };
      }
    }

    if (
      this.dispatchExecutor &&
      payload.orderId &&
      payload.targetAssignmentId
    ) {
      return this.dispatchExecutor.handleOfferTimeout({
        orderId: String(payload.orderId),
        targetJobId: String(payload.targetJobId ?? ""),
        round: Number(payload.round ?? 1),
        targetAssignmentId: String(payload.targetAssignmentId),
        assignmentVersion: Number(payload.assignmentVersion ?? 1),
        acceptanceDeadline: String(
          payload.acceptanceDeadline ?? new Date().toISOString(),
        ),
      });
    }

    return { handled: true, type: "dispatch_timeout", payload };
  }

  private async handleFinalizeRecording(
    work: VoiceWorkItemRecord,
  ): Promise<unknown> {
    let payload: Record<string, unknown> = {};
    if (work.payloadRef) {
      try {
        payload = JSON.parse(work.payloadRef);
      } catch {
        payload = { recordingId: work.payloadRef };
      }
    }

    const hasAdapter =
      this.mediaAdapter !== undefined ||
      this.evidenceService?.hasMediaAdapter() === true;
    if (!hasAdapter) {
      // AUDIT-VOICE-APPLICATION-REGRESSION-20261018: a missing adapter used
      // to return a fabricated `handled: true` success here, which
      // `executeNextWorkItem` then fed straight into
      // `completeWorkItemWithDomainState` -- marking this work item
      // "completed" and writing CRM/session/order "recording_bound"/
      // "finalized" state with no manifest/object/checksum ever verified
      // (see this method's own doc). Throwing instead leaves the real
      // `voice.work_item` row exactly where `executeNextWorkItem`'s
      // existing catch block already puts any other failure: retried with
      // backoff, then `failed` after `maxAttempts`, with
      // `completeWorkItemWithDomainState` never reached for it. A genuinely
      // missing recorder/call-authority provider stays honestly
      // incomplete/retryable, never a fake recorded/finalized domain write.
      throw new Error(
        "voice_recording_adapter_unavailable: no VOICE_MEDIA_RECORDING_ADAPTER is configured; finalize_recording cannot be honestly completed",
      );
    }

    let callId =
      (payload.callId as string | undefined) ??
      work.dedupeKey.replace(/^finalize_recording:(ai:|call:)?/, "");
    let brandId = (payload.brandId as string | undefined) ?? "default";
    let legId = (payload.legId as string | undefined) ?? null;
    let linkedOrderId = (payload.linkedOrderId as string | undefined) ?? null;

    if (work.voiceSessionId) {
      const context = await this.commands.repository.withTransaction((tx) =>
        readVoiceRecordingContext(tx, work.voiceSessionId!),
      );
      if (!context) throw new Error("Voice recording context unavailable");
      callId = context.callId;
      brandId = context.brandId;
      linkedOrderId = context.linkedOrderId;
    }
    let recordingId = (payload.recordingId as string | undefined) ?? "";
    if (work.voiceSessionId && (!recordingId || !legId)) {
      const canonical =
        await this.commands.repository.resolveRecordingContinuationScope(
          work.voiceSessionId,
        );
      if (canonical.brandId !== brandId || canonical.callId !== callId)
        throw new Error("voice_recording_context_mismatch");
      recordingId = canonical.recordingId;
      legId = canonical.legId;
    }

    let finalResult: unknown;
    if (this.mediaAdapter) {
      finalResult = await this.mediaAdapter.finalizeRecording({
        scope: { brandId, callId, recordingId, legId },
        voiceSessionId: work.voiceSessionId,
        linkedOrderId,
      });
    } else if (this.evidenceService) {
      finalResult = await this.evidenceService.finalizeRecording({
        scope: { brandId, callId, recordingId, legId },
        voiceSessionId: work.voiceSessionId,
        linkedOrderId,
      });
    }

    // AUDIT-VOICE-APPLICATION-REGRESSION-20261018 review round 2 (F3): the
    // VERIFIED `recordingId`/`verifiedAt` the adapter actually finalized and
    // attested to -- NOT the locally computed `recordingId` above, which is
    // the canonical journal identity this method asks the adapter to finalize.
    // An
    // adapter finalizing a different segment than requested must surface as
    // a mismatch at `completeWorkItemWithDomainState`'s verification choke
    // point, not be silently overwritten by the unverified guess.
    const verifiedRecordingId = (
      finalResult as { recordingId?: unknown } | undefined
    )?.recordingId;
    const verifiedAt = (finalResult as { verifiedAt?: unknown } | undefined)
      ?.verifiedAt;

    return {
      handled: true,
      type: "finalize_recording",
      voiceSessionId: work.voiceSessionId,
      callId,
      recordingId:
        typeof verifiedRecordingId === "string" && verifiedRecordingId
          ? verifiedRecordingId
          : null,
      requestedRecordingId: recordingId,
      linkedOrderId,
      scope: (finalResult as any)?.scope ?? null,
      coverage: (finalResult as any)?.coverage ?? null,
      manifestRef: (finalResult as any)?.manifestRef ?? null,
      recordingUrl: (finalResult as any)?.recordingUrl ?? null,
      verifiedAt: typeof verifiedAt === "string" ? verifiedAt : null,
      finalizedAt: new Date().toISOString(),
    };
  }

  private async handleExecuteCallback(
    work: VoiceWorkItemRecord,
  ): Promise<unknown> {
    let payload: Record<string, unknown> = {};
    if (work.payloadRef) {
      try {
        payload = JSON.parse(work.payloadRef);
      } catch {
        payload = { taskId: work.payloadRef };
      }
    }

    if (!this.callbackService || !payload.taskId)
      throw new Error("Callback task/service unavailable");
    const task = await this.callbackService.getTaskForRead(
      String(payload.taskId),
    );
    if (!task) throw new Error("Callback task unavailable");
    if (task.status === "pending") {
      return this.callbackService.claimCallbackForWrite({
        taskId: task.taskId,
        expectedVersion: task.version,
        operatorId: "voice-runner-system",
        leaseDurationMs: 60000,
      });
    }
    return task;
  }

  /**
   * Continuous background runner loop.
   * Runs persistently even when there are 0 active calls (persistent_runner_idle_evidence).
   */
  startBackgroundLoop(options?: {
    pollIntervalMs?: number | undefined;
    idleBackoffMs?: number | undefined;
    supportedTypes?: string[] | undefined;
  }): { stop: () => Promise<void>; isRunning: () => boolean } {
    if (this.loopRunning) {
      return {
        stop: async () => {
          await this.drain();
        },
        isRunning: () => this.loopRunning,
      };
    }

    this.loopRunning = true;
    this.isDraining = false;
    const pollInterval = options?.pollIntervalMs ?? 500;
    const idleBackoff = options?.idleBackoffMs ?? 1000;
    const supportedTypes = options?.supportedTypes;

    const poll = async () => {
      if (!this.loopRunning || this.isDraining) return;

      try {
        const result = await this.runOnce(
          supportedTypes !== undefined ? { supportedTypes } : undefined,
        );
        const delay = result ? pollInterval : idleBackoff;
        if (this.loopRunning && !this.isDraining) {
          this.loopTimer = setTimeout(() => void poll(), delay);
        }
      } catch (err) {
        this.logger.error(`Error in voice runner loop: ${err}`);
        if (this.loopRunning && !this.isDraining) {
          this.loopTimer = setTimeout(() => void poll(), idleBackoff);
        }
      }
    };

    void poll();

    return {
      stop: async () => {
        await this.drain();
      },
      isRunning: () => this.loopRunning,
    };
  }

  /**
   * Gracefully drains the runner:
   * 1. Stops scheduling new items.
   * 2. Awaits current in-flight execution.
   * 3. Cleanly stops the background loop.
   */
  async drain(
    timeoutMs = 15000,
  ): Promise<{ drained: boolean; inFlightCompleted: boolean }> {
    this.isDraining = true;
    this.loopRunning = false;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }

    let inFlightCompleted = true;
    if (this.activeExecutions.size > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Drain timeout exceeded")),
            timeoutMs,
          );
        });
        await Promise.race([
          Promise.allSettled([...this.activeExecutions]),
          timeout,
        ]);
      } catch {
        inFlightCompleted = false;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    return { drained: true, inFlightCompleted };
  }
}
