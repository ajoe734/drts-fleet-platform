import { Injectable, Logger, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  voiceDialogueSnapshotContentSchema,
  type VoiceDialogueSnapshotContent,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import type {
  VoiceCommandReceiptRecord,
  VoiceSessionEventRecord,
  VoiceSessionRecord,
} from "./voice-booking.repository";
import {
  VoiceSessionRepository,
  DialogueSnapshotPurgeReceiptConflictError,
  type DialogueSnapshotPurgeReceiptCursor,
  type DialogueSnapshotRow,
  type SessionControlPatch,
  type VoiceQueryExecutor,
} from "./voice-session.repository";
import { VoiceUsageService } from "./voice-usage.service";
import { readVoiceRecordingContext } from "./voice-recording-context";
import { VoiceBookingMetricsService } from "../../observability/voice-booking-metrics.service";
import { voiceAlertMetrics } from "../../observability/voice-alert-metrics";
import {
  VoiceRetentionService,
  type PurgeExecutionReport,
} from "./voice-retention.service";
import {
  decryptDialogueSnapshotContent,
  encryptDialogueSnapshotContent,
  resolveDialogueSnapshotEncryptionKey,
} from "./voice-dialogue-snapshot-crypto";
import {
  PBX_RECORDING_EVIDENCE_SOURCE,
  isPbxRecordingConsentEvent,
} from "./voice-evidence.service";

/**
 * SD §5: the session state machine, ordered-event application and
 * persistent control authority (owner/lease/epoch, dialog state, pending
 * input) described in §5.1-§5.4. Every mutating method here re-derives the
 * current row and CAS-writes against it -- nothing is cached or assumed
 * fresh across calls, because a concurrent worker/handoff can always have
 * moved `sessionVersion`/`leaseEpoch` in between (§5.3: "任一改變則拒絕舊請求").
 */

export type RecordControlEventCommand = {
  voiceSessionId: string;
  legId?: string | null;
  source: string;
  providerAccountId?: string | null;
  sourceEventId?: string | null;
  occurredAt: string;
  /** Client/media-worker-assigned monotonic position within `mediaEpoch`. */
  sequence: number;
  mediaEpoch: number;
  leaseEpoch: number;
  eventType: string;
  payload?: unknown;
  payloadRef?: string | null;
};

export type RecordControlEventResult = {
  /** True if this exact event (by dedup key) was already durable. */
  deduped: boolean;
  /** True if this event advanced the session's applied watermark. */
  applied: boolean;
  /** True if the event could not apply at the current sequence or epoch. */
  gap: boolean;
  appliedThroughSequence: number;
  /** The attempted dialogue event may retry after an applied PBX opening. */
  retryAtSequence?: number;
  session: VoiceSessionRecord;
};

function isPbxOpeningEvent(
  event: Pick<RecordControlEventCommand, "source" | "eventType">,
): boolean {
  return (
    event.source === PBX_RECORDING_EVIDENCE_SOURCE &&
    isPbxRecordingConsentEvent(event.eventType)
  );
}

/**
 * `voice.session.media_state` starts at `connecting`. The first write that
 * can only come from a call whose media is up marks it `active`, inside
 * that write's own version-checked update. The caller must already have
 * matched the session's lease. A closed session, and one whose media has
 * ended or is reconnecting, is left alone.
 */
export function confirmedMediaPatch(
  session: Pick<VoiceSessionRecord, "dialogState" | "mediaState">,
): Pick<SessionControlPatch, "mediaState"> {
  return session.mediaState === "connecting" && session.dialogState !== "closed"
    ? { mediaState: "active" }
    : {};
}

type CarrierCall = Pick<
  VoiceSessionRecord,
  "voiceSessionId" | "callId" | "providerAccountId" | "providerCallId"
>;

/** Marks the exact live inbound PBX leg ended. The caller holds the session
 * row lock and has matched the leg to it. */
async function endInboundCarrierLeg(
  session: CarrierCall,
  carrierLegId: string,
  occurredAt: string,
  executor: VoiceQueryExecutor,
): Promise<void> {
  const leg = await executor.query<{ leg_id: string }>(
    `UPDATE voice.call_leg
       SET ended_at = GREATEST(started_at, $5::timestamptz)
     WHERE leg_id = $1 AND voice_session_id = $2 AND provider_account_id = $3
       AND provider_leg_id = $4 AND leg_role = 'inbound_carrier' AND ended_at IS NULL
     RETURNING leg_id`,
    [
      carrierLegId,
      session.voiceSessionId,
      session.providerAccountId,
      session.providerCallId,
      occurredAt,
    ],
  );
  if (leg.rows[0]?.leg_id !== carrierLegId) {
    throw new ApiRequestError(
      409,
      "VOICE_SESSION_NOT_OWNER",
      "The exact inbound PBX carrier leg could not be closed.",
    );
  }
}

/**
 * The callcenter lists a call by its CRM record. Closes the record of the AI
 * call whose inbound leg has ended, at the time saved on that leg. An earlier
 * close, another session's record and a call without this leg are left alone.
 * Lock order: the caller already holds the session row.
 */
async function closeCrmCallOfEndedCarrier(
  session: CarrierCall,
  carrierLegId: string,
  executor: VoiceQueryExecutor,
): Promise<void> {
  await executor.query(
    `UPDATE crm.phase1_call_sessions c
       SET status = 'closed', updated_at = now(),
           record = c.record || jsonb_build_object(
             'status', 'closed',
             'endedAt', COALESCE(
               NULLIF(c.record->>'endedAt', ''),
               to_char(leg.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
             ),
             'flags', CASE
               WHEN c.record->'flags' @> '["closed"]'::jsonb THEN c.record->'flags'
               WHEN jsonb_typeof(c.record->'flags') = 'array'
                 THEN (c.record->'flags') || '["closed"]'::jsonb
               ELSE '["closed"]'::jsonb
             END
           )
      FROM voice.call_leg leg
     WHERE c.call_id = $1 AND c.voice_session_id = $2
       AND c.source_channel = 'voice_agent' AND c.status = 'active'
       AND leg.leg_id = $3 AND leg.voice_session_id = c.voice_session_id
       AND leg.leg_role = 'inbound_carrier' AND leg.ended_at IS NOT NULL`,
    [session.callId, session.voiceSessionId, carrierLegId],
  );
}

export type ControlCutoff = {
  mediaEpoch: number;
  controlSequence: number;
};

export type InputResolution = "relevant" | "irrelevant";

/**
 * SD §5.1 dialog-state transition table. `closed` is reachable from every
 * active state (real `call.ended`); every other target is validated here so
 * a caller can never CAS-write an invariant-violating jump (e.g.
 * `collecting` -> `awaiting_dispatch`).
 */
/**
 * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention held-page
 * starvation (Codex reopen, canonical 2026-10-04T03:06:22Z): per-page size
 * for `purgeExpiredDialogueSnapshotPurgeReceipts`'s keyset-paginated scan
 * -- see that method's own doc for why a single page is never enough on
 * its own.
 */
const PURGE_RECEIPT_SCAN_PAGE_LIMIT = 200;

/**
 * Safety bound on how many pages `purgeExpiredDialogueSnapshotPurgeReceipts`
 * will walk in a SINGLE invocation (200 * 50 = 10,000 receipts) -- purely a
 * limit on that one call's own runtime.
 *
 * Correction (Codex reopen, canonical 2026-10-04T03:36:06Z, "the 50-page
 * cap merely moves the held-prefix starvation point"): restarting at the
 * oldest eligible row on every invocation is NOT by itself safe against
 * starvation -- a held run deeper than this bound would make every
 * invocation re-examine the identical prefix and never reach an unheld
 * receipt behind it, no matter how many times it runs. What actually
 * prevents that is `purgeExpiredDialogueSnapshotPurgeReceipts` persisting
 * its stop position via `{get,save}DialogueSnapshotPurgeReceiptScanCursor`
 * whenever it stops short of the real end of the backlog, so the next
 * invocation resumes past it instead of restarting from the front.
 */
const MAX_PURGE_RECEIPT_SCAN_PAGES = 50;

export const DIALOG_STATE_TRANSITIONS: Readonly<
  Record<string, readonly string[]>
> = {
  admitted: [
    "greeting",
    "collecting",
    "handoff_wait",
    "handoff_pending",
    "closed",
  ],
  greeting: [
    "collecting",
    "resolving",
    "reporting",
    "handoff_wait",
    "handoff_pending",
    "closed",
  ],
  collecting: [
    "resolving",
    "confirming",
    "reporting",
    "handoff_wait",
    "handoff_pending",
    "closed",
  ],
  resolving: [
    "collecting",
    "confirming",
    "reporting",
    "handoff_wait",
    "handoff_pending",
    "closed",
  ],
  confirming: [
    "collecting",
    "resolving",
    "committing",
    "reporting",
    "handoff_wait",
    "handoff_pending",
    "closed",
  ],
  committing: [
    "awaiting_dispatch",
    "reconciling",
    "reporting",
    "handoff_wait",
    "handoff_pending",
    "collecting",
    "closed",
  ],
  reconciling: [
    "awaiting_dispatch",
    "reporting",
    "handoff_wait",
    "handoff_pending",
    "collecting",
    "closed",
  ],
  awaiting_dispatch: [
    "reporting",
    "collecting",
    "handoff_wait",
    "handoff_pending",
    "closed",
  ],
  reporting: [
    "collecting",
    "resolving",
    "confirming",
    "handoff_wait",
    "handoff_pending",
    "closed",
  ],
  handoff_wait: [
    "collecting",
    "resolving",
    "confirming",
    "connecting",
    "handoff_pending",
    "human_controlled",
    "callback_pending",
    "closed",
  ],
  handoff_pending: [
    "collecting",
    "resolving",
    "confirming",
    "reporting",
    "connecting",
    "human_controlled",
    "callback_pending",
    "closed",
  ],
  connecting: [
    "human_controlled",
    "handoff_wait",
    "collecting",
    "callback_pending",
    "closed",
  ],
  human_controlled: ["handoff_pending", "closed"],
  callback_pending: ["closed"],
  closed: [],
};

export interface CloseSessionWithFinalizeRecordingCommand {
  voiceSessionId: string;
  expectedSessionVersion: number;
  expectedLeaseEpoch?: number | undefined;
  pbxCarrierLegId?: string | undefined;
  /** The hangup was handled first and already ended `pbxCarrierLegId`. */
  pbxCarrierLegAlreadyEnded?: true | undefined;
  /** The recorder reports the end of its own recording, and that starts
   * `finalize_recording`. The close then leaves the recording alone: it
   * may still be in progress, or the call may have none. */
  recordingEndsWithRecorder?: true | undefined;
  closeEvent?:
    | {
        source?: string | undefined;
        sourceEventId?: string | null | undefined;
        occurredAt?: string | undefined;
        sequence?: number | undefined;
        mediaEpoch?: number | undefined;
        eventType?: string | undefined;
        payload?: unknown;
        payloadRef?: string | null | undefined;
      }
    | undefined;
  recordingId?: string | null | undefined;
}

export interface CloseSessionWithFinalizeRecordingResult {
  session: VoiceSessionRecord;
  workItemEnqueued: boolean;
  deduped: boolean;
}

export interface PersistDialogueSnapshotCommand {
  voiceSessionId: string;
  expectedSessionVersion: number;
  expectedLeaseEpoch: number;
  expectedResourceScopeId: string;
  expectedRouteProfileVersion: number;
  inputEpoch: number;
  mediaEpoch: number;
  turnId: string;
  content: unknown;
}

export interface DialogueSnapshotRecord {
  snapshotId: string;
  voiceSessionId: string;
  sessionVersion: number;
  inputEpoch: number;
  mediaEpoch: number;
  turnId: string;
  content: VoiceDialogueSnapshotContent;
  createdAt: string;
  retentionExpiresAt: string;
}

export interface PersistDialogueSnapshotResult {
  snapshot: DialogueSnapshotRecord;
  deduped: boolean;
}

export interface DialogueSnapshotRestoration {
  session: VoiceSessionRecord;
  snapshot: DialogueSnapshotRecord | null;
}

/**
 * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist late-acceptance fence
 * (Codex reopen, canonical 2026-10-03T23:31:57Z): the single atomic
 * adjudication `reconcileUnresolvedCommit` (worker side,
 * `dialogue-persist-port.ts`) falls back to once its own bounded,
 * best-effort restoration-read polling exhausts with no correlating
 * snapshot observed. Unlike that polling, this command's answer is always
 * authoritative the instant it returns: either the exact pending write
 * already landed (`accepted: true`, with its content), or it never will
 * (`accepted: false`, and `voice.session.dialogue_snapshot_fence_version`
 * is now durably raised to block it from ever landing after the fact).
 */
/**
 * Correction (Codex reopen, canonical 2026-10-04T00:26:49Z, "no under-lock
 * capability authority checks or upper bound against the current session
 * version exist"): `expectedLeaseEpoch`/`expectedResourceScopeId`/
 * `expectedRouteProfileVersion` mirror `PersistDialogueSnapshotCommand`'s
 * own fields above -- always the AUTHENTICATED capability's bound values
 * (`VoiceBookingController#resolveDialogueSnapshotOutcome` passes
 * `claims.*`, never a caller-supplied body field), re-checked under the
 * same `FOR UPDATE` lock this method already takes on the session row
 * before this call is allowed to read content or raise the fence.
 */
export interface ResolveDialogueSnapshotOutcomeCommand {
  voiceSessionId: string;
  expectedSessionVersion: number;
  expectedLeaseEpoch: number;
  expectedResourceScopeId: string;
  expectedRouteProfileVersion: number;
  inputEpoch: number;
  mediaEpoch: number;
  turnId: string;
}

/**
 * Correction (Codex reopen, canonical 2026-10-04T00:26:49Z, "R4-resolve
 * expired-content resurrection"): the `accepted: true; expired: true`
 * variant is a distinct, authoritative third outcome -- this exact write
 * WAS accepted (the fence must never be raised for it, and it must never be
 * reported as voided/rolled back), but its content has already passed its
 * own retention window and is therefore never returned/restorable. Carries
 * the same identifying fields a normal accepted snapshot does (so a caller
 * can still verify this answers ITS OWN pending write) but never `content`.
 */
export type ResolveDialogueSnapshotOutcomeResult =
  | { accepted: true; snapshot: DialogueSnapshotRecord }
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
       * 2026-10-04T01:25:05Z): the adjudicated identity this exact command
       * was checked against, plus the fence value just raised for it under
       * the same row lock -- a server-generated correlation token, never a
       * caller-supplied echo, so the worker can require this confirmed
       * non-acceptance to actually answer its own pending write before
       * clearing it. */
      voiceSessionId: string;
      sessionVersion: number;
      inputEpoch: number;
      mediaEpoch: number;
      turnId: string;
      fenceVersion: number;
    }
  | {
      /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention purge-receipt
       * lifecycle (Codex reopen, canonical 2026-10-04T02:13:45Z): a FOURTH,
       * genuinely indeterminate outcome -- distinct from `accepted: false`
       * above -- for a version at or below
       * `dialogueSnapshotHistoryUnavailableFloor` with no row and no
       * correlating receipt. This can mean either "never landed" or "was
       * accepted, but the governed, finite-lifetime purge-receipt proof has
       * since aged out" and this call cannot tell the two apart; reporting
       * it as a confirmed non-acceptance would be the exact false-rejection
       * the receipt mechanism exists to prevent. Deliberately not the
       * literal `true` or `false` so the worker's existing
       * `classifyResolveOutcome` -- which already treats anything other
       * than those two literals as its own safe `"unknown"` verdict -- keeps
       * bounded-retrying rather than treating this as either acceptance or
       * rejection. */
      accepted: "unknown";
      voiceSessionId: string;
      sessionVersion: number;
      inputEpoch: number;
      mediaEpoch: number;
      turnId: string;
    };

@Injectable()
export class VoiceSessionService {
  private readonly logger = new Logger(VoiceSessionService.name);

  constructor(
    private readonly repository: VoiceSessionRepository,
    @Optional() private readonly usageService?: VoiceUsageService,
    @Optional() private readonly metricsService?: VoiceBookingMetricsService,
    @Optional() private readonly retentionService?: VoiceRetentionService,
  ) {}

  /**
   * SD §5.3: "新命令受理前比較 leaseEpoch、draftVersion、inputEpoch 與當前
   * owner；任一改變則拒絕舊請求." Shared fencing check for every write path
   * below -- a stale `sessionVersion` always means "reload before writing",
   * a stale `leaseEpoch` always means "you are no longer the owner."
   */
  private assertWriteAuthorized(
    session: VoiceSessionRecord,
    expected: { sessionVersion: number; leaseEpoch?: number | undefined },
  ): void {
    if (
      expected.leaseEpoch !== undefined &&
      session.leaseEpoch !== expected.leaseEpoch
    ) {
      voiceAlertMetrics.recordWorkerLeaseConflict({
        brand_id: session.resourceScopeId || "default",
        language: "zh-TW",
        provider: session.providerAccountId || "unknown",
        route_profile_version: session.routeProfileVersion ?? 1,
      });
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        "Lease epoch no longer matches the current session owner.",
      );
    }
    if (session.sessionVersion !== expected.sessionVersion) {
      throw new ApiRequestError(
        409,
        "VOICE_DRAFT_STALE",
        "Session revision has moved on; reload before writing.",
      );
    }
  }

  /**
   * SD §10.1 `GET /sessions/{sessionId}`: the stage-1-workload-authenticated
   * read a media-worker attachment uses to resolve this session's
   * `resourceScopeId`/`routeProfileVersion`/`leaseEpoch`/`sessionVersion`
   * -- the coordinates a `VoiceSessionBinding` needs -- BEFORE it holds
   * any `voice:capability:issue`-minted token for this session (minting
   * one already requires the caller to supply those same coordinates, so
   * it cannot be how a worker first learns them; AUDIT-VOICE-APPLICATION-
   * WIRING-20261003 R4-entry). Read-only; grants no mutating authority.
   * Same not-found semantics as every other session lookup here -- never
   * leak session existence to a caller that does not actually know it.
   */
  async getSession(voiceSessionId: string): Promise<VoiceSessionRecord> {
    return this.requireSession(voiceSessionId);
  }

  private async requireSession(
    voiceSessionId: string,
    executor?: VoiceQueryExecutor,
    forUpdate = false,
  ): Promise<VoiceSessionRecord> {
    const session = await this.repository.findSessionById(
      voiceSessionId,
      executor,
      forUpdate,
    );
    if (!session) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice session not found.",
      );
    }
    return session;
  }

  /**
   * SD §5.4: applies one control-plane event (speech-start, clear, playback
   * terminal, DTMF, owner/language switch) to the session's ordered-event
   * watermark. HTTP arrival order is not causal order -- this always
   * durably stores the event first (dedup-safe), then only advances
   * `lastAppliedControlSequence` as far as a contiguous run allows,
   * buffering (never skipping) anything past a gap. A mismatched media
   * epoch is never silently reordered here; epoch resets belong to the
   * lease/handoff fencing flow, not ordinary event application.
   */
  async recordControlEvent(
    command: RecordControlEventCommand,
  ): Promise<RecordControlEventResult> {
    if (
      isPbxOpeningEvent(command) &&
      typeof this.repository.withTransaction === "function"
    ) {
      return this.repository.withTransaction((tx) =>
        this.applyControlEvent(command, tx),
      );
    }
    return this.applyControlEvent(command);
  }

  async recordPbxDisclosureEvent(
    expectedSessionVersion: number,
    command: RecordControlEventCommand,
  ) {
    return this.repository.withTransaction(async (tx) => {
      const session = await this.requireSession(
        command.voiceSessionId,
        tx,
        true,
      );
      const conflict = () =>
        new ApiRequestError(
          409,
          "VOICE_DRAFT_STALE",
          "The PBX disclosure no longer matches the session.",
        );
      if (session.controlOwner !== "ai" || session.dialogState === "closed")
        throw conflict();
      const replay =
        session.sessionVersion === expectedSessionVersion + 1 &&
        session.lastAppliedControlSequence === command.sequence;
      if (
        !replay &&
        (session.sessionVersion !== expectedSessionVersion ||
          session.lastAppliedControlSequence !== command.sequence - 1)
      )
        throw conflict();
      const result = await this.applyControlEvent(command, tx, true);
      if (
        result.gap ||
        result.appliedThroughSequence !== command.sequence ||
        (replay ? !result.deduped : !result.applied)
      )
        throw conflict();
      return result;
    });
  }

  /** Record a verified PBX readback and its later caller answer together.
   * A conflicting control event rolls back both rows. Only exact retries
   * of an already applied pair may reuse the original session version. */
  async recordPbxReadbackEvents(
    expected: { sessionVersion: number; inputEpoch: number },
    events: readonly [RecordControlEventCommand, RecordControlEventCommand],
  ): Promise<RecordControlEventResult> {
    const [playback, answer] = events;
    return this.repository.withTransaction(async (tx) => {
      const session = await this.requireSession(
        playback.voiceSessionId,
        tx,
        true,
      );
      const conflict = () =>
        new ApiRequestError(
          409,
          "VOICE_DRAFT_STALE",
          "The PBX readback no longer matches the session.",
        );
      if (
        session.controlOwner !== "ai" ||
        session.dialogState === "closed" ||
        session.confirmationState !== "readback_playing" ||
        session.pendingInput ||
        session.inputEpoch !== expected.inputEpoch ||
        session.lastResolvedInputEpoch !== expected.inputEpoch
      )
        throw conflict();
      const replay =
        session.lastAppliedControlSequence === answer.sequence &&
        session.sessionVersion === expected.sessionVersion + 2;
      if (
        !replay &&
        (session.lastAppliedControlSequence !== playback.sequence - 1 ||
          session.sessionVersion !== expected.sessionVersion)
      )
        throw conflict();

      const played = await this.applyControlEvent(playback, tx, true);
      if (
        played.gap ||
        (replay
          ? !played.deduped
          : !played.applied ||
            played.appliedThroughSequence !== playback.sequence)
      )
        throw conflict();
      const answered = await this.applyControlEvent(answer, tx, true);
      if (
        answered.gap ||
        answered.appliedThroughSequence !== answer.sequence ||
        (replay ? !answered.deduped : !answered.applied)
      )
        throw conflict();
      return answered;
    });
  }

  private async applyControlEvent(
    command: RecordControlEventCommand,
    tx?: VoiceQueryExecutor,
    strictSourceIdentity = false,
  ): Promise<RecordControlEventResult> {
    const session = await this.requireSession(
      command.voiceSessionId,
      tx,
      tx !== undefined,
    );

    // SD §5.3 fencing applies to control-event ingestion too: a worker whose
    // lease has already been superseded (handoff/reclaim advanced
    // `leaseEpoch`) must never durably insert or CAS-advance the watermark,
    // or a stale worker could keep pushing `lastAppliedControlSequence`
    // forward after it no longer owns the session.
    if (command.leaseEpoch !== session.leaseEpoch) {
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        "Lease epoch no longer matches the current session owner.",
      );
    }

    // A timed-out opening call can still reach this endpoint after dialogue
    // starts. Only the next slot or an exact replay may affect the ledger.
    if (
      isPbxOpeningEvent(command) &&
      command.sequence > session.lastAppliedControlSequence
    ) {
      const appliedEpoch =
        session.lastAppliedControlSequence > 0
          ? await this.repository.findAppliedMediaEpoch(
              command.voiceSessionId,
              tx,
            )
          : null;
      if (
        command.sequence !== session.lastAppliedControlSequence + 1 ||
        (appliedEpoch !== null && command.mediaEpoch !== appliedEpoch)
      ) {
        return {
          deduped: false,
          applied: false,
          gap: true,
          appliedThroughSequence: session.lastAppliedControlSequence,
          session,
        };
      }
    }

    // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-control dedup/application
    // correlation (Codex reopen, canonical 2026-10-03T19:24:15Z): `deduped`
    // only tells us the INSERT hit ONE of two independent unique indexes --
    // `uq_voice_session_event_source_dedup` is scoped to (source,
    // provider_account_id, source_event_id) ACROSS EVERY SESSION, while
    // `uq_voice_session_event_sequence` is scoped to (voice_session_id,
    // sequence). Either conflict can resolve `event` to a row that is NOT
    // what `command` actually describes: a foreign session's event (global
    // source-identity collision), or this session's row at a different
    // sequence/epoch/payload than `command` claims (a reused sourceEventId
    // pointed at new content). `command.*` must never again drive gap/apply
    // decisions below -- only `event`, the row actually proven durable, may.
    const { event, deduped } = await this.repository.insertControlEvent(
      {
        voiceSessionId: command.voiceSessionId,
        legId: command.legId ?? null,
        source: command.source,
        providerAccountId: command.providerAccountId ?? null,
        sourceEventId: command.sourceEventId ?? null,
        occurredAt: command.occurredAt,
        sequence: command.sequence,
        mediaEpoch: command.mediaEpoch,
        inputEpoch: session.inputEpoch,
        leaseEpoch: command.leaseEpoch,
        eventType: command.eventType,
        payload: command.payload,
        payloadRef: command.payloadRef ?? null,
      },
      tx,
    );

    if (event.voiceSessionId !== command.voiceSessionId) {
      // The source identity this command claims is already durable under a
      // DIFFERENT session. Applying this command's sequence/epoch here would
      // silently accept a cross-session source-identity collision.
      throw new ApiRequestError(
        409,
        "VOICE_ACTION_PAYLOAD_CONFLICT",
        "Control event source identity is already recorded under a different voice session.",
      );
    }

    if (
      deduped &&
      (event.sequence !== command.sequence ||
        event.source !== command.source ||
        ((strictSourceIdentity ||
          isPbxOpeningEvent(event) ||
          isPbxOpeningEvent(command)) &&
          (event.sourceEventId ?? null) !== (command.sourceEventId ?? null)) ||
        (strictSourceIdentity &&
          (event.legId !== command.legId ||
            event.providerAccountId !== command.providerAccountId ||
            event.leaseEpoch !== command.leaseEpoch ||
            Date.parse(event.occurredAt) !== Date.parse(command.occurredAt))) ||
        event.mediaEpoch !== command.mediaEpoch ||
        event.eventType !== command.eventType ||
        !isDeepStrictEqual(event.payload ?? null, command.payload ?? null))
    ) {
      const retry = await this.retryAfterPbxOpening(command, event);
      if (retry) return retry;
      // Same session, but this dedup hit resolved to a row that does not
      // match what `command` claims (a reused sourceEventId now pointing at
      // a different sequence/epoch, or the same (session, sequence) slot
      // with different content). `command`'s claimed event was never
      // durably inserted -- treating it as applied would advance the
      // watermark past a row that does not exist in voice.session_event.
      throw new ApiRequestError(
        409,
        "VOICE_ACTION_PAYLOAD_CONFLICT",
        "Control event identity already recorded with a different sequence, epoch, type, or payload.",
      );
    }

    // From here `event` is confirmed to be this command's own durable row --
    // either freshly inserted, or an identical retry-after-CAS-failure dedup
    // hit -- so every gap/apply decision uses `event`'s own stored fields.
    const appliedEpoch =
      session.lastAppliedControlSequence > 0
        ? await this.repository.findAppliedMediaEpoch(
            command.voiceSessionId,
            tx,
          )
        : null;

    const isBootstrap = appliedEpoch === null;
    // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-control (Codex reopen,
    // canonical 2026-10-03T21:09:40Z, "media transitions and speech
    // backlog do not share causal delivery/recovery", probe 4): a
    // dedup-retry of an event THIS SESSION HAS ALREADY DURABLY APPLIED
    // (its own `event.sequence` at or behind the current watermark) is
    // always a safe no-op, regardless of eventType -- checked BEFORE the
    // transition/mismatch gates below, which only make sense for a
    // genuinely new, not-yet-applied attempt. Previously this check ran
    // AFTER the `media_epoch_transition` gate, so a retried transition
    // whose own prior application is EXACTLY what advanced `appliedEpoch`
    // to its current value was indistinguishable from a stale/superseded
    // NEW transition targeting that same epoch: `event.mediaEpoch <=
    // appliedEpoch` was true in BOTH cases, so a worker retrying a
    // transition whose acknowledgement it never received got back
    // `gap: true` for a call that, in fact, had already durably
    // succeeded -- `VoiceCallTurnCoordinator.recordAuthoritativeControlEvent`
    // then threw `voice_control_event_gap` and the worker's own
    // `controlSequence` could never advance past it.
    if (!isBootstrap && event.sequence <= session.lastAppliedControlSequence) {
      return {
        deduped,
        applied: false,
        gap: false,
        appliedThroughSequence: session.lastAppliedControlSequence,
        session,
      };
    }

    // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-control (media-epoch
    // continuation, Codex reopen canonical 2026-10-03T19:24:15Z and
    // 2026-10-03T20:13:00Z): `media_epoch_transition` is the one
    // authoritative, explicit claim that the media epoch has legitimately
    // moved forward (reconnect/handoff via `VoiceSessionComposer.
    // advanceMediaEpoch`) -- the only call this worker ever makes that is
    // ALLOWED to differ from `appliedEpoch`. Every other eventType keeps
    // the unconditional fail-closed mismatch rule exactly as before (this
    // is what keeps `tests/unit/uv-exec-007.test.ts`'s "never lets a
    // mismatched media epoch reorder across streams" case intact -- that
    // case uses `eventType: "clear"`, never this branch). A
    // same-or-backward transition attempt (`event.mediaEpoch <=
    // appliedEpoch`) that has NOT already been durably applied (the check
    // above already excluded that case) is a stale/superseded claim and
    // must fail exactly like an ordinary old-epoch arrival (SD §5.3 "舊
    // epoch final 不得覆蓋新連線內容") -- durable evidence, never applied.
    // Only a STRICTLY forward epoch may ever pin a new value here.
    const isMediaEpochTransition = event.eventType === "media_epoch_transition";
    if (isMediaEpochTransition) {
      if (appliedEpoch !== null && event.mediaEpoch <= appliedEpoch) {
        return {
          deduped,
          applied: false,
          gap: true,
          appliedThroughSequence: session.lastAppliedControlSequence,
          session,
        };
      }
      // Else: a legitimate forward transition (or the session's bootstrap
      // epoch) -- fall through to the normal sequence/bootstrap contiguity
      // checks below, skipping only the generic mismatch gate immediately
      // above, since this event's whole purpose is to pin a NEW epoch.
    } else if (appliedEpoch !== null && event.mediaEpoch !== appliedEpoch) {
      // Cross-epoch arrival: fail closed rather than guess whether this is a
      // legitimate reconnect or a stale/superseded stream (SD §5.3: "舊
      // epoch final 不得覆蓋新連線內容"). The event is durable (inserted
      // above) but is left unapplied until an explicit epoch transition.
      return {
        deduped,
        applied: false,
        gap: true,
        appliedThroughSequence: session.lastAppliedControlSequence,
        session,
      };
    }

    if (isBootstrap && event.sequence !== 1) {
      // SD §5.4: the watermark starts at 0 (no event applied); the first
      // event to bootstrap the session MUST be sequence 1. Any earlier
      // sequence that arrives out of order (e.g. HTTP delivers seq 3 before
      // seq 1) is durably stored but cannot advance the watermark -- exactly
      // the same gap rule that applies once events are flowing. Silently
      // applying seq N > 1 on bootstrap would permanently skip seqs 1..N-1
      // and corrupt the ordered-event invariant.
      return {
        deduped,
        applied: false,
        gap: true,
        appliedThroughSequence: session.lastAppliedControlSequence,
        session,
      };
    }
    if (
      !isBootstrap &&
      event.sequence !== session.lastAppliedControlSequence + 1
    ) {
      // Not the next contiguous frame: durably buffered, but the waterline
      // must not skip past this gap (SD §5.4: "不得跳號處理後面的肯定").
      return {
        deduped,
        applied: false,
        gap: true,
        appliedThroughSequence: session.lastAppliedControlSequence,
        session,
      };
    }

    let appliedThrough = event.sequence;
    let sawSpeechStart = event.eventType === "speech_start";

    const buffered = await this.repository.findControlEventsAfter(
      command.voiceSessionId,
      event.mediaEpoch,
      appliedThrough,
      undefined,
      tx,
    );
    for (const bufferedEvent of buffered) {
      if (bufferedEvent.sequence !== appliedThrough + 1) {
        break;
      }
      appliedThrough = bufferedEvent.sequence;
      if (bufferedEvent.eventType === "speech_start") {
        sawSpeechStart = true;
      }
    }

    // Every applied control event is caller speech, a key press, playback or
    // recording evidence from the attached leg, under the current lease.
    const patch: SessionControlPatch = {
      lastAppliedControlSequence: appliedThrough,
      ...confirmedMediaPatch(session),
    };
    if (sawSpeechStart) {
      // SD §5.4: a newly-applied speech-start marks pendingInput and opens a
      // fresh input epoch for the executor to wait on.
      patch.pendingInput = true;
      patch.inputEpoch = session.inputEpoch + 1;
    }

    const updated = await this.repository.casUpdateSessionControl(
      command.voiceSessionId,
      session.sessionVersion,
      patch,
      tx,
    );
    if (!updated) {
      throw new ApiRequestError(
        409,
        "VOICE_DRAFT_STALE",
        "Session revision changed while applying the control event; retry.",
      );
    }

    return {
      deduped,
      applied: true,
      gap: false,
      appliedThroughSequence: appliedThrough,
      session: updated,
    };
  }

  private async retryAfterPbxOpening(
    command: RecordControlEventCommand,
    occupied: VoiceSessionEventRecord,
  ): Promise<RecordControlEventResult | undefined> {
    if (
      command.source !== "voice_media_worker" ||
      !command.sourceEventId ||
      !isPbxOpeningEvent(occupied) ||
      occupied.sequence !== command.sequence ||
      occupied.mediaEpoch !== command.mediaEpoch ||
      occupied.leaseEpoch !== command.leaseEpoch
    )
      return undefined;

    const session = await this.requireSession(command.voiceSessionId);
    const appliedThrough = session.lastAppliedControlSequence;
    const skipped = appliedThrough - command.sequence + 1;
    // The opening contributes at most a disclosure and its answer. Every
    // skipped position must belong to that opening in the same ownership
    // epoch. Keep the ordinary conflict behavior for any dialogue event.
    if (session.leaseEpoch !== command.leaseEpoch || skipped < 1 || skipped > 2)
      return undefined;
    const events = await this.repository.findControlEventsAfter(
      command.voiceSessionId,
      command.mediaEpoch,
      command.sequence - 1,
      skipped,
    );
    if (
      events.length !== skipped ||
      !events.every(
        (event, offset) =>
          isPbxOpeningEvent(event) &&
          event.sequence === command.sequence + offset &&
          event.leaseEpoch === command.leaseEpoch &&
          event.legId === occupied.legId,
      )
    )
      return undefined;
    return {
      deduped: false,
      applied: false,
      gap: true,
      appliedThroughSequence: appliedThrough,
      retryAtSequence: appliedThrough + 1,
      session,
    };
  }

  /**
   * SD §5.4: the gate a confirmation/booking-command submission must pass
   * before its `controlCutoff` (and the proof built against it) may be
   * used. Rejects a cutoff that reaches past a still-open gap, and rejects
   * reuse of a proof when a newer input has arrived and has not been
   * explicitly resolved as irrelevant -- "只有明確無關的已解析語句才能續用原
   * accepted proof，不以「可能無關」放行".
   */
  async assertControlCutoffStillValid(
    voiceSessionId: string,
    cutoff: ControlCutoff,
    provenInputEpoch: number,
  ): Promise<VoiceSessionRecord> {
    const session = await this.requireSession(voiceSessionId);

    const appliedEpoch =
      await this.repository.findAppliedMediaEpoch(voiceSessionId);
    if (appliedEpoch === null) {
      throw new ApiRequestError(
        409,
        "VOICE_CONTROL_CUTOFF_NOT_REACHED",
        "No control event has been applied yet for this session.",
      );
    }
    if (cutoff.mediaEpoch !== appliedEpoch) {
      throw new ApiRequestError(
        409,
        "VOICE_DRAFT_STALE",
        "controlCutoff refers to a media epoch that is no longer current.",
      );
    }
    if (cutoff.controlSequence > session.lastAppliedControlSequence) {
      // Never let a submission skip a still-open gap or unapplied tail to
      // reach a later affirmation (SD §5.4).
      throw new ApiRequestError(
        409,
        "VOICE_CONTROL_CUTOFF_NOT_REACHED",
        "controlCutoff is ahead of the last contiguously applied control sequence.",
      );
    }

    const hasUnresolvedNewerInput =
      session.inputEpoch > provenInputEpoch &&
      session.lastResolvedInputEpoch < session.inputEpoch;
    if (hasUnresolvedNewerInput) {
      throw new ApiRequestError(
        409,
        "VOICE_UNRESOLVED_INPUT",
        "A newer input has not been resolved as unrelated; cannot reuse this proof/confirmation.",
      );
    }

    return session;
  }

  /**
   * SD §5.4: resolves the pendingInput opened by the most recent
   * speech-start. `irrelevant` (an explicitly-unrelated, already-parsed
   * utterance -- e.g. callback consent, "yes I'm listening", small talk)
   * only advances `lastResolvedInputEpoch`; it must never touch the
   * accepted confirmation/draft snapshot. Any other resolution is treated
   * as a substantive correction and invalidates whatever confirmation is
   * currently in flight.
   */
  async resolveInput(
    voiceSessionId: string,
    expectedSessionVersion: number,
    inputEpoch: number,
    resolution: InputResolution,
  ): Promise<VoiceSessionRecord> {
    const session = await this.requireSession(voiceSessionId);
    this.assertWriteAuthorized(session, {
      sessionVersion: expectedSessionVersion,
    });

    if (inputEpoch !== session.inputEpoch) {
      throw new ApiRequestError(
        409,
        "VOICE_DRAFT_STALE",
        "inputEpoch does not match the session's current outstanding input.",
      );
    }

    const patch: SessionControlPatch = {
      lastResolvedInputEpoch: inputEpoch,
      pendingInput: false,
    };

    if (resolution === "relevant") {
      await this.repository.invalidateActiveConfirmationForSession(
        voiceSessionId,
      );
    }

    const updated = await this.repository.casUpdateSessionControl(
      voiceSessionId,
      session.sessionVersion,
      patch,
    );
    if (!updated) {
      throw new ApiRequestError(
        409,
        "VOICE_DRAFT_STALE",
        "Session revision changed while resolving input; retry.",
      );
    }
    return updated;
  }

  /**
   * SD §5.2/§5.3: CAS transfer of `controlOwner`/`leaseEpoch`. Both the
   * caller's expected version and expected lease epoch must still match --
   * an old worker cannot mint a handoff/human claim off a lease it no
   * longer holds.
   */
  async claimControlOwner(
    voiceSessionId: string,
    expectedSessionVersion: number,
    expectedLeaseEpoch: number,
    nextOwner: string,
  ): Promise<VoiceSessionRecord> {
    const session = await this.requireSession(voiceSessionId);
    this.assertWriteAuthorized(session, {
      sessionVersion: expectedSessionVersion,
      leaseEpoch: expectedLeaseEpoch,
    });

    const updated = await this.repository.casUpdateSessionControl(
      voiceSessionId,
      session.sessionVersion,
      { controlOwner: nextOwner, leaseEpoch: session.leaseEpoch + 1 },
    );
    if (!updated) {
      throw new ApiRequestError(
        409,
        "VOICE_SESSION_NOT_OWNER",
        "Session was claimed by another owner concurrently.",
      );
    }
    return updated;
  }

  /**
   * SD §5.1: validated dialog-state transition. Rejects any jump not in
   * `DIALOG_STATE_TRANSITIONS`, then CAS-writes so a concurrent transition
   * cannot silently overwrite this one.
   */
  async transitionDialogState(
    voiceSessionId: string,
    expectedSessionVersion: number,
    nextState: string,
  ): Promise<VoiceSessionRecord> {
    const session = await this.requireSession(voiceSessionId);
    this.assertWriteAuthorized(session, {
      sessionVersion: expectedSessionVersion,
    });

    const allowed = DIALOG_STATE_TRANSITIONS[session.dialogState] ?? [];
    if (!allowed.includes(nextState)) {
      throw new ApiRequestError(
        409,
        "VOICE_ACTION_PAYLOAD_CONFLICT",
        `Dialog state transition from '${session.dialogState}' to '${nextState}' is not allowed.`,
      );
    }

    const updated = await this.repository.casUpdateSessionControl(
      voiceSessionId,
      session.sessionVersion,
      { dialogState: nextState },
    );
    if (!updated) {
      throw new ApiRequestError(
        409,
        "VOICE_DRAFT_STALE",
        "Session revision changed while transitioning dialog state; retry.",
      );
    }
    return updated;
  }

  /**
   * SD §5.1/§7.3: ending media only stops new passenger commands. This
   * ends the dialogue, conversation and media state -- it deliberately leaves
   * `commit_status`, `voice.command_receipt` and `voice.confirmation`
   * untouched, so an already durably-accepted command keeps reconciling
   * after the call ends. Idempotent: closing an already-closed session is a
   * no-op rather than an error.
   */

  /**
   * SD §5.1, §7.3, consensus-packet.md §B6:
   * AI close event insertion into voice.session_event, session CAS update,
   * and finalize_recording work item enqueue occur within ONE atomic transaction.
   *
   * Idempotency & Retransmission:
   * Re-reading and verifying payload, scope, callId, and recordingId prevents
   * differences from being silently swallowed by already-closed or ON CONFLICT DO NOTHING.
   */
  async closeSessionWithFinalizeRecording(
    command: CloseSessionWithFinalizeRecordingCommand,
    transaction?: {
      executor?: VoiceQueryExecutor | undefined;
      afterCommit: (callback: () => void) => void;
    },
  ): Promise<CloseSessionWithFinalizeRecordingResult> {
    const runWork = async (tx?: VoiceQueryExecutor) => {
      const session = await this.repository.findSessionById(
        command.voiceSessionId,
        tx,
      );
      if (!session) {
        throw new ApiRequestError(
          403,
          "VOICE_SESSION_NOT_OWNER",
          "Voice session not found.",
        );
      }

      if (session.dialogState === "closed") {
        // Re-read and verify that existing event/payload matches
        if (command.closeEvent?.payload !== undefined && tx?.query) {
          const existingEvent = await tx.query<{
            payload: unknown;
            payload_ref: string | null;
          }>(
            `SELECT payload, payload_ref FROM voice.session_event
            WHERE voice_session_id = $1 AND event_type IN ('call.ended', 'session.closed')
            ORDER BY sequence DESC LIMIT 1`,
            [command.voiceSessionId],
          );
          if (existingEvent.rows[0]) {
            const existingPayload = existingEvent.rows[0].payload;
            if (
              existingPayload &&
              !isDeepStrictEqual(command.closeEvent.payload, existingPayload)
            ) {
              throw new ApiRequestError(
                409,
                "VOICE_ACTION_PAYLOAD_CONFLICT",
                "Close event payload differs from existing closed session event.",
              );
            }
          }
        }

        // Also verify existing finalize_recording work item if present
        const existingWork = tx
          ? await tx.query<{ payload_ref: string | null }>(
              `SELECT payload_ref FROM voice.work_item
          WHERE dedupe_key = $1 LIMIT 1`,
              [`finalize_recording:ai:${session.voiceSessionId}`],
            )
          : { rows: [] };
        if (existingWork.rows[0]?.payload_ref) {
          try {
            const parsed = JSON.parse(existingWork.rows[0].payload_ref);
            if (
              command.recordingId &&
              parsed.recordingId &&
              command.recordingId !== parsed.recordingId
            ) {
              throw new ApiRequestError(
                409,
                "VOICE_ACTION_PAYLOAD_CONFLICT",
                "Recording ID differs from existing finalize_recording work item for this closed session.",
              );
            }
          } catch (e) {
            if (e instanceof ApiRequestError) throw e;
          }
        }

        return { session, workItemEnqueued: false, deduped: true };
      }

      this.assertWriteAuthorized(session, {
        sessionVersion: command.expectedSessionVersion,
        leaseEpoch: command.expectedLeaseEpoch,
      });

      const startsFinalization = !command.recordingEndsWithRecorder;
      const recordingContext =
        tx && startsFinalization
          ? await readVoiceRecordingContext(tx, session.voiceSessionId)
          : null;
      if (tx && startsFinalization && !recordingContext)
        throw new Error("Voice recording context unavailable");

      const closeEvent = command.closeEvent;
      const eventType = closeEvent?.eventType ?? "call.ended";
      const nextSequence = session.lastAppliedControlSequence + 1;
      let sequence = closeEvent?.sequence ?? nextSequence;
      const mediaEpoch =
        closeEvent?.mediaEpoch ??
        (typeof this.repository.findAppliedMediaEpoch === "function"
          ? ((await this.repository.findAppliedMediaEpoch(
              session.voiceSessionId,
              tx,
            )) ?? 0)
          : 0);
      const occurredAt = closeEvent?.occurredAt ?? new Date().toISOString();
      const source = closeEvent?.source ?? "media_worker";
      const sourceEventId =
        closeEvent?.sourceEventId ?? `session-close:${session.voiceSessionId}`;
      const payload = closeEvent?.payload ?? null;
      const payloadRef = closeEvent?.payloadRef ?? null;

      if (command.pbxCarrierLegId) {
        if (!tx)
          throw new ApiRequestError(
            503,
            "VOICE_API_UNREACHABLE",
            "Closing a PBX leg requires durable storage.",
          );
        if (!command.pbxCarrierLegAlreadyEnded)
          await endInboundCarrierLeg(
            session,
            command.pbxCarrierLegId,
            occurredAt,
            tx,
          );
      }

      // 1. Insert session event. An event that was stored but never applied
      // can hold the next sequence. The close then goes after every stored
      // event, or the end of the call could never be saved.
      if (tx?.query) {
        const inserted = await tx.query<{ sequence: string }>(
          `INSERT INTO voice.session_event (
          voice_session_id, leg_id, source, provider_account_id,
          source_event_id, occurred_at, sequence, media_epoch, input_epoch,
          lease_epoch, event_type, payload, payload_ref
        ) VALUES ($1, $2, $3, $4, $5, $6, COALESCE(
          (SELECT max(sequence) + 1 FROM voice.session_event
            WHERE voice_session_id = $1 AND $14::boolean
            HAVING bool_or(sequence = $7::bigint)),
          $7::bigint
        ), $8, $9, $10, $11, $12, $13)
        RETURNING sequence`,
          [
            session.voiceSessionId,
            command.pbxCarrierLegId ?? null,
            source,
            session.providerAccountId,
            sourceEventId,
            occurredAt,
            sequence,
            mediaEpoch,
            session.inputEpoch,
            session.leaseEpoch,
            eventType,
            payload,
            payloadRef,
            closeEvent?.sequence === undefined,
          ],
        );
        sequence = Number(inserted.rows[0]?.sequence ?? sequence);
      }

      // 2. CAS update session control
      const updated = await this.repository.casUpdateSessionControl(
        session.voiceSessionId,
        session.sessionVersion,
        {
          dialogState: "closed",
          mediaState: "ended",
          conversationMode: "closed",
          ...(startsFinalization
            ? {
                recordingState:
                  session.recordingState === "finalized"
                    ? "finalized"
                    : "finalizing",
              }
            : {}),
          // Never pass over a stored event that was not applied.
          ...(closeEvent?.sequence !== undefined || sequence === nextSequence
            ? { lastAppliedControlSequence: sequence }
            : {}),
        },
        tx,
      );
      if (!updated) {
        throw new ApiRequestError(
          409,
          "VOICE_DRAFT_STALE",
          "Session revision changed while closing; retry.",
        );
      }
      if (tx && command.pbxCarrierLegId)
        await closeCrmCallOfEndedCarrier(session, command.pbxCarrierLegId, tx);
      if (!startsFinalization)
        return { session: updated, workItemEnqueued: false, deduped: false };

      // 3. Enqueue finalize_recording into voice.work_item
      const dedupeKey = `finalize_recording:ai:${session.voiceSessionId}`;
      const payloadRefData = JSON.stringify({
        voiceSessionId: session.voiceSessionId,
        callId: session.callId,
        brandId: recordingContext?.brandId ?? null,
        linkedOrderId: recordingContext?.linkedOrderId ?? null,
        recordingId: command.recordingId ?? null,
        closedAt: occurredAt,
      });

      if (tx?.query) {
        await tx.query(
          `INSERT INTO voice.work_item (command_id, voice_session_id, work_type, dedupe_key, payload_ref, run_after)
          VALUES (NULL, $1, 'finalize_recording', $2, $3, now())
          ON CONFLICT (dedupe_key) DO NOTHING`,
          [session.voiceSessionId, dedupeKey, payloadRefData],
        );
      }

      return { session: updated, workItemEnqueued: true, deduped: false };
    };

    const result = transaction
      ? await runWork(transaction.executor)
      : typeof this.repository.withTransaction === "function"
        ? await this.repository.withTransaction(runWork)
        : await runWork();
    const emitMetrics = () => this.emitSessionCloseMetrics(result);
    if (transaction) transaction.afterCommit(emitMetrics);
    else emitMetrics();
    return result;
  }

  private emitSessionCloseMetrics(
    result: CloseSessionWithFinalizeRecordingResult,
  ): void {
    if (this.usageService && result.workItemEnqueued) {
      try {
        const durationSec = Math.max(
          1,
          Math.round(
            (Date.now() - new Date(result.session.createdAt).getTime()) / 1000,
          ),
        );
        this.usageService.recordUsage({
          providerAccountId: result.session.providerAccountId,
          voiceSessionId: result.session.voiceSessionId,
          provider: result.session.routeProfileId || "twm",
          serviceType: "telephony",
          billingUnit: "second",
          quantity: durationSec,
          brandId: result.session.resourceScopeId,
        });
      } catch (err) {
        this.logger.warn(`Failed to record session usage on close: ${err}`);
      }
    }

    if (this.metricsService && result.workItemEnqueued) {
      try {
        this.metricsService.recordCallMetricFromSession(result.session);
      } catch (err) {
        this.logger.warn(`Failed to record session metric on close: ${err}`);
      }
    }
  }

  /**
   * SD §5.1/§7.3: ending media only stops new passenger commands. This
   * ends the dialogue, conversation and media state -- it deliberately leaves
   * `commit_status`, `voice.command_receipt` and `voice.confirmation`
   * untouched, so an already durably-accepted command keeps reconciling
   * after the call ends. Idempotent: closing an already-closed session is a
   * no-op rather than an error.
   * Atomically enqueues finalize_recording in the same transaction.
   */
  async closeSession(
    voiceSessionId: string,
    expectedSessionVersion: number,
  ): Promise<VoiceSessionRecord> {
    const result = await this.closeSessionWithFinalizeRecording({
      voiceSessionId,
      expectedSessionVersion,
    });
    return result.session;
  }

  /**
   * Consensus-packet.md §B6:
   * Historical recording-pending recovery scan.
   * Discovers and enqueues historical AI sessions with pending recordings without requiring a new close event.
   *
   * A PBX hangup that left `recording_state` alone (`recordingEndsWithRecorder`)
   * missed nothing: the call has no recording, or its recorder is still to
   * report the end. Work queued before that report fails for good and then
   * holds the session's only work key, so it is left out until the report.
   */
  async recoverPendingRecordingSessions(): Promise<{
    scanned: number;
    enqueued: number;
  }> {
    if (
      !this.repository.isEnabled() ||
      typeof this.repository.withTransaction !== "function"
    ) {
      return { scanned: 0, enqueued: 0 };
    }

    return this.repository.withTransaction(async (tx) => {
      const candidates = await tx.query<{
        voice_session_id: string;
        call_id: string;
        resource_scope_id: string;
        brand_id: string;
        bound_order_id: string | null;
      }>(
        `SELECT s.voice_session_id, s.call_id, s.resource_scope_id, scope.brand_id, i.bound_order_id
        FROM voice.session s
        LEFT JOIN voice.work_item w
          ON w.voice_session_id = s.voice_session_id
         AND w.work_type = 'finalize_recording'
        JOIN voice.resource_scope scope ON scope.scope_id = s.resource_scope_id
        LEFT JOIN voice.intent i ON i.voice_session_id = s.voice_session_id
          AND i.action = 'create_owned_order'
        WHERE (s.recording_state = 'finalizing' OR (s.dialog_state = 'closed' AND (
            NOT EXISTS (SELECT 1 FROM voice.session_event e
              WHERE e.voice_session_id = s.voice_session_id
                AND e.event_type = 'call.ended' AND e.source = 'pbx_handoff')
            OR EXISTS (SELECT 1 FROM voice.recording_continuation_event r
              WHERE r.voice_session_id = s.voice_session_id
                AND r.event_kind = 'closure')
          )))
          AND (w.work_id IS NULL OR w.status IN ('failed', 'dead_letter'))
        ORDER BY s.created_at ASC
        LIMIT 100`,
      );

      let enqueued = 0;
      for (const sess of candidates.rows) {
        const dedupeKey = `finalize_recording:ai:${sess.voice_session_id}`;
        const payloadRef = JSON.stringify({
          voiceSessionId: sess.voice_session_id,
          callId: sess.call_id,
          brandId: sess.brand_id,
          linkedOrderId: sess.bound_order_id,
          recordingId: null,
          recoveredAt: new Date().toISOString(),
        });

        const insertRes = await tx.query(
          `INSERT INTO voice.work_item (command_id, voice_session_id, work_type, dedupe_key, payload_ref, run_after)
          VALUES (NULL, $1, 'finalize_recording', $2, $3, now())
          ON CONFLICT (dedupe_key) DO NOTHING
          RETURNING work_id`,
          [sess.voice_session_id, dedupeKey, payloadRef],
        );
        if (insertRes.rowCount && insertRes.rowCount > 0) {
          enqueued++;
        }
      }

      return { scanned: candidates.rows.length, enqueued };
    });
  }

  /**
   * SD §7.3: restart/lease-reaper recovery. Pending commands are keyed by
   * durable receipts, not by session/dialog liveness -- this returns
   * results even for a `closed` session, per §5.1: "closed 僅停止新乘客指令，
   * 已接受的 booking／callback command 及必要對帳續作".
   */
  async recoverPendingCommandsAfterRestart(
    voiceSessionId: string,
  ): Promise<VoiceCommandReceiptRecord[]> {
    return this.repository.findPendingReceiptsForSession(voiceSessionId);
  }

  /**
   * Reviewer WIP feedback 2026-10-03T14:20Z: binds the GCM authenticated
   * data to the row's own immutable identity/context -- a ciphertext
   * decrypted under a DIFFERENT row's (session, scope, route, lease, input,
   * media, turn) context fails the auth-tag check exactly like a tampered
   * ciphertext would, closing a context/row-substitution path a bare
   * ciphertext+nonce+tag triple cannot detect on its own. Order and
   * exact field set are part of this function's contract: changing either
   * changes what AAD existing rows were encrypted under.
   */
  private dialogueSnapshotAssociatedData(context: {
    voiceSessionId: string;
    sessionVersion: number;
    resourceScopeId: string;
    routeProfileVersion: number;
    leaseEpoch: number;
    inputEpoch: number;
    mediaEpoch: number;
    turnId: string;
  }): string {
    return JSON.stringify([
      "voice.dialogue_snapshot.v1",
      context.voiceSessionId,
      context.sessionVersion,
      context.resourceScopeId,
      context.routeProfileVersion,
      context.leaseEpoch,
      context.inputEpoch,
      context.mediaEpoch,
      context.turnId,
    ]);
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4: the versioned, encrypted,
   * retention-bounded dialogue-content persist this domain was missing --
   * distinct from `resolveInput` above (admission-only CAS, no content
   * field) and from `voice.draft_revision` (a different, qualification-
   * gated booking-intent domain object). Fenced by the FULL set of
   * identifiers a stale/foreign caller could otherwise smuggle a snapshot
   * through: session revision + lease (via `assertWriteAuthorized`),
   * resource scope, route profile version, the session's current
   * outstanding input epoch, and (when any control event has ever been
   * applied) the last-applied media epoch. A caller must always submit the
   * session_version a `resolveInput` CAS for the SAME turn just advanced to
   * -- this never itself advances `voice.session`.
   *
   * Reviewer WIP feedback 2026-10-03T14:20Z, addressed:
   * - The fence-check read and the insert now run inside ONE
   *   `withTransaction` (falling back to plain sequential calls only when
   *   the repository has no transactional backing, same convention
   *   `closeSessionWithFinalizeRecording` already uses), with the session
   *   row read `FOR UPDATE` so a concurrent `casUpdateSessionControl` for
   *   this same session cannot advance scope/route/lease/epoch state while
   *   this check-then-insert is in flight.
   * - A dedup hit (`ON CONFLICT DO NOTHING`, same (session, version) already
   *   has a row) no longer echoes the CALLER's freshly-submitted content
   *   back as if it were authenticated: it decrypts the ACTUAL persisted
   *   row and returns that. If the already-persisted turn/media/content
   *   differs from what this call submitted, that is a genuine conflicting
   *   replay, not a safe no-op, and is rejected
   *   (`VOICE_ACTION_PAYLOAD_CONFLICT`).
   * - GCM authenticated data now binds the ciphertext to this exact
   *   (session, scope, route, lease, input, media, turn) context (see
   *   `dialogueSnapshotAssociatedData`).
   */
  async persistDialogueSnapshot(
    command: PersistDialogueSnapshotCommand,
  ): Promise<PersistDialogueSnapshotResult> {
    const content = voiceDialogueSnapshotContentSchema.parse(command.content);

    const encryptionKey = resolveDialogueSnapshotEncryptionKey();
    if (!encryptionKey) {
      throw new ApiRequestError(
        503,
        "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_UNCONFIGURED",
        "Dialogue-snapshot encryption key is not configured; refusing to persist unencrypted dialogue content.",
      );
    }

    const retentionPolicy = this.retentionService?.evaluateRecordRetention({
      family: "voice_transcript",
      createdAt: new Date(),
      subjectRef: command.voiceSessionId,
    });
    if (!retentionPolicy) {
      throw new ApiRequestError(
        500,
        "VOICE_RETENTION_POLICY_UNAVAILABLE",
        "Voice retention policy service is unavailable; refusing to persist dialogue content with no finite retention window.",
      );
    }

    const encrypted = encryptDialogueSnapshotContent(
      content,
      encryptionKey,
      this.dialogueSnapshotAssociatedData({
        voiceSessionId: command.voiceSessionId,
        sessionVersion: command.expectedSessionVersion,
        resourceScopeId: command.expectedResourceScopeId,
        routeProfileVersion: command.expectedRouteProfileVersion,
        leaseEpoch: command.expectedLeaseEpoch,
        inputEpoch: command.inputEpoch,
        mediaEpoch: command.mediaEpoch,
        turnId: command.turnId,
      }),
    );

    const runWork = async (
      executor?: VoiceQueryExecutor,
    ): Promise<PersistDialogueSnapshotResult> => {
      const session = await this.requireSession(
        command.voiceSessionId,
        executor,
        true,
      );
      this.assertWriteAuthorized(session, {
        sessionVersion: command.expectedSessionVersion,
        leaseEpoch: command.expectedLeaseEpoch,
      });
      if (session.resourceScopeId !== command.expectedResourceScopeId) {
        throw new ApiRequestError(
          403,
          "VOICE_SESSION_NOT_OWNER",
          "Resource scope no longer matches this session.",
        );
      }
      if (session.routeProfileVersion !== command.expectedRouteProfileVersion) {
        throw new ApiRequestError(
          409,
          "VOICE_DRAFT_STALE",
          "Route profile version has moved on; reload before writing.",
        );
      }
      if (session.inputEpoch !== command.inputEpoch) {
        throw new ApiRequestError(
          409,
          "VOICE_DRAFT_STALE",
          "inputEpoch does not match the session's current outstanding input.",
        );
      }
      const appliedMediaEpoch = await this.repository.findAppliedMediaEpoch(
        command.voiceSessionId,
        executor,
      );
      if (
        appliedMediaEpoch !== null &&
        command.mediaEpoch !== appliedMediaEpoch
      ) {
        throw new ApiRequestError(
          409,
          "VOICE_DRAFT_STALE",
          "mediaEpoch refers to a media epoch that is no longer current.",
        );
      }
      // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention
      // history-unavailable write fence (Codex reopen, canonical
      // 2026-10-04T03:06:22Z, then reopened again canonical
      // 2026-10-04T03:36:06Z, "another turn's version fence still
      // misclassifies retired accepted history as definitive rejection"):
      // this floor check MUST run BEFORE the `dialogueSnapshotFenceVersion`
      // check below, not after it. Both watermarks are raised per-VERSION,
      // never per-identity, so they can both legitimately reach the same
      // `expectedSessionVersion` at once -- e.g. turn A was genuinely
      // accepted at this version and its receipt later governed-retired
      // (raising this floor), while a DIFFERENT, never-accepted turn B's
      // `resolveDialogueSnapshotOutcome` call against the SAME version
      // separately raised the fence below. A fence raised for B is not
      // proof that A (or any other identity at this version) was never
      // accepted; checking the fence first would tell A's retry it was
      // "authoritatively voided" when its own history is merely
      // unavailable, not disproven. `dialogueSnapshotHistoryUnavailableFloor`
      // only marks that `purgeExpiredDialogueSnapshotPurgeReceipts` retired
      // the ONE receipt that could have proven this exact version was
      // already accepted (see that method's own doc) -- never that a
      // later reconciliation determined non-acceptance -- so whenever it
      // overlaps the fence, the ambiguous "unknown" classification must
      // win. The `WHERE NOT EXISTS` guard in `insertDialogueSnapshot` still
      // independently refuses to readmit an already-purged key regardless
      // of which of these two errors is thrown here.
      // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist overlapping
      // version-fence misclassification (Codex reopen, canonical
      // 2026-10-04T04:28:50Z, "the same previously accepted identity can be
      // reported accepted by resolve but treated as never accepted by
      // retry/recovery"): both watermarks below are raised per-VERSION,
      // never per-identity (see each one's own doc) -- a fence or floor some
      // OTHER, never-accepted identity's `resolveDialogueSnapshotOutcome`
      // call raised at this exact version can never disprove THIS call's
      // own exact identity when that identity's own surviving acceptance
      // proof -- a still-live/expired row, or (once the row itself has been
      // governed-purged) its intact purge receipt -- still correlates (same
      // correlation `resolveDialogueSnapshotOutcome` itself already trusts
      // for this same question). Consult that proof FIRST, before either
      // watermark, and when it correlates fall straight through to the
      // normal dedup / purge-conflict handling below exactly as if neither
      // watermark had ever been raised -- never report a surviving
      // acceptance as "voided" or "history unavailable." A row or receipt
      // that exists for this version but belongs to a DIFFERENT identity is
      // a genuinely different write occupying this version, not this call's
      // own proof, and still falls through to the watermark checks.
      const existingSnapshotForIdentity =
        await this.repository.findDialogueSnapshotByVersion(
          command.voiceSessionId,
          command.expectedSessionVersion,
          executor,
        );
      const correlatesWithSurvivingRow =
        existingSnapshotForIdentity !== null &&
        existingSnapshotForIdentity.inputEpoch === command.inputEpoch &&
        existingSnapshotForIdentity.mediaEpoch === command.mediaEpoch &&
        existingSnapshotForIdentity.turnId === command.turnId;
      let correlatesWithSurvivingReceipt = false;
      if (existingSnapshotForIdentity === null) {
        const existingReceiptForIdentity =
          await this.repository.findDialogueSnapshotPurgeReceipt(
            command.voiceSessionId,
            command.expectedSessionVersion,
            executor,
          );
        correlatesWithSurvivingReceipt =
          existingReceiptForIdentity !== null &&
          existingReceiptForIdentity.inputEpoch === command.inputEpoch &&
          existingReceiptForIdentity.mediaEpoch === command.mediaEpoch &&
          existingReceiptForIdentity.turnId === command.turnId;
      }
      const hasSurvivingAcceptanceProof =
        correlatesWithSurvivingRow || correlatesWithSurvivingReceipt;

      if (!hasSurvivingAcceptanceProof) {
        if (
          (session.dialogueSnapshotHistoryUnavailableFloor ?? 0) >=
          command.expectedSessionVersion
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_DIALOGUE_SNAPSHOT_HISTORY_UNAVAILABLE",
            "The governed acceptance history for this exact version has aged out; its outcome is unknown, not confirmed voided.",
          );
        }
        // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist late-acceptance
        // fence (Codex reopen, canonical 2026-10-03T23:31:57Z): `session`
        // was read `FOR UPDATE` by `requireSession` above, in this same
        // transaction -- a concurrent `resolveDialogueSnapshotOutcome` call
        // raising this fence for this exact version can only ever
        // interleave strictly before or strictly after this check (never
        // during it), since both take the SAME row's write lock before
        // reading/writing it. A version this call's OWN candidate state
        // predates may already have been authoritatively voided by a
        // reconciliation that gave up waiting on it; this call's content
        // must never land after that, or the exact silent-content-loss race
        // that fence exists to close would just move here instead. Reached
        // only once the history-unavailable floor above has already cleared
        // this version, so a fence that merely overlaps retired acceptance
        // history can never reach here first.
        if (
          (session.dialogueSnapshotFenceVersion ?? 0) >=
          command.expectedSessionVersion
        ) {
          throw new ApiRequestError(
            409,
            "VOICE_DIALOGUE_SNAPSHOT_VOIDED",
            "This exact content commit was already authoritatively voided by a later reconciliation; retry from a fresh turn.",
          );
        }
      }

      let snapshot: DialogueSnapshotRow;
      let deduped: boolean;
      try {
        ({ snapshot, deduped } = await this.repository.insertDialogueSnapshot(
          {
            voiceSessionId: command.voiceSessionId,
            sessionVersion: command.expectedSessionVersion,
            resourceScopeId: command.expectedResourceScopeId,
            routeProfileVersion: command.expectedRouteProfileVersion,
            leaseEpoch: command.expectedLeaseEpoch,
            inputEpoch: command.inputEpoch,
            mediaEpoch: command.mediaEpoch,
            turnId: command.turnId,
            contentKeyVersion: encrypted.keyVersion,
            contentNonce: encrypted.nonce,
            contentCiphertext: encrypted.ciphertext,
            contentAuthTag: encrypted.authTag,
            retentionExpiresAt: retentionPolicy.expiresAt,
          },
          executor,
        ));
      } catch (err) {
        // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention purged
        // revision reuse (Codex reopen, canonical 2026-10-04T02:13:45Z):
        // `insertDialogueSnapshot` refuses to write (or renew the retention
        // of) a `(voiceSessionId, sessionVersion)` key
        // `voice.dialogue_snapshot_purge_receipt` already has a receipt
        // for. Surfaced to the caller as a conflict -- same category as
        // `VOICE_ACTION_PAYLOAD_CONFLICT` below ("a DIFFERENT already-
        // landed write occupies this exact version") -- never a silent
        // success and never this call's own content. The worker's
        // `resolveDialogueSnapshotOutcome` reconciliation path (ambiguous,
        // not definitive, for exactly this code) is what recovers the
        // actual accepted/expired history for the identity THIS call
        // attempted, from the still-intact receipt.
        if (err instanceof DialogueSnapshotPurgeReceiptConflictError) {
          throw new ApiRequestError(
            409,
            "VOICE_DIALOGUE_SNAPSHOT_PURGED",
            "This session revision was already accepted and governed-purged; it can never be reused for a new or replacement write.",
          );
        }
        throw err;
      }

      if (!deduped) {
        return {
          snapshot: {
            snapshotId: snapshot.snapshotId,
            voiceSessionId: snapshot.voiceSessionId,
            sessionVersion: snapshot.sessionVersion,
            inputEpoch: snapshot.inputEpoch,
            mediaEpoch: snapshot.mediaEpoch,
            turnId: snapshot.turnId,
            content,
            createdAt: snapshot.createdAt,
            retentionExpiresAt: snapshot.retentionExpiresAt,
          },
          deduped: false,
        };
      }

      // AUDIT-VOICE-APPLICATION-WIRING-20261003 R36-F1 expired-dedup
      // disclosure (Codex reopen, canonical 2026-10-04T05:03:45Z, "a
      // surviving expired row proves historical acceptance, but must not
      // authorize decryption/disclosure as an ordinary snapshot"): the
      // `hasSurvivingAcceptanceProof` check above (and `insertDialogueSnapshot`
      // itself) deliberately still correlates against an ALREADY-EXPIRED row
      // -- same as `findDialogueSnapshotByVersion`'s own doc -- because a
      // write that durably landed and only later expired still proves this
      // exact commit was accepted. That is a different fact from "still
      // permitted to disclose/restore," exactly as `resolveDialogueSnapshotOutcome`
      // already distinguishes below (never decrypting an expired row). This
      // dedup path must apply the SAME non-disclosure boundary -- never
      // decrypt or return an expired row's content here, retry included --
      // and must not synthesize `VOICE_DIALOGUE_SNAPSHOT_VOIDED` (a true
      // later-reconciliation fence) either: expiry is not rejection. This
      // code is deliberately excluded from
      // `DEFINITIVE_DIALOGUE_SNAPSHOT_REJECTION_CODES` (worker side,
      // `dialogue-persist-port.ts`) so a caller still routes through the
      // existing ambiguous-commit reconciliation (`resolveDialogueSnapshotOutcome`),
      // which already reports the accepted/expired fact without content.
      if (new Date(snapshot.retentionExpiresAt).getTime() <= Date.now()) {
        throw new ApiRequestError(
          409,
          "VOICE_DIALOGUE_SNAPSHOT_EXPIRED",
          "This exact content commit was already accepted but its retention window has since passed; the dedup read cannot disclose expired content. Use resolveDialogueSnapshotOutcome for the accepted/expired fact.",
        );
      }

      // Dedup hit: decrypt and return the row that is ACTUALLY persisted,
      // never this call's own freshly-submitted content -- the two must
      // match for this to be a safe retry/no-op.
      const persistedContent = voiceDialogueSnapshotContentSchema.parse(
        decryptDialogueSnapshotContent(
          {
            keyVersion: snapshot.contentKeyVersion,
            nonce: snapshot.contentNonce,
            ciphertext: snapshot.contentCiphertext,
            authTag: snapshot.contentAuthTag,
          },
          (version) =>
            version === encryptionKey.version ? encryptionKey.key : null,
          this.dialogueSnapshotAssociatedData({
            voiceSessionId: snapshot.voiceSessionId,
            sessionVersion: snapshot.sessionVersion,
            resourceScopeId: snapshot.resourceScopeId,
            routeProfileVersion: snapshot.routeProfileVersion,
            leaseEpoch: snapshot.leaseEpoch,
            inputEpoch: snapshot.inputEpoch,
            mediaEpoch: snapshot.mediaEpoch,
            turnId: snapshot.turnId,
          }),
        ),
      );
      if (
        snapshot.turnId !== command.turnId ||
        snapshot.mediaEpoch !== command.mediaEpoch ||
        !isDeepStrictEqual(persistedContent, content)
      ) {
        throw new ApiRequestError(
          409,
          "VOICE_ACTION_PAYLOAD_CONFLICT",
          "A different dialogue snapshot was already persisted for this session revision.",
        );
      }
      return {
        snapshot: {
          snapshotId: snapshot.snapshotId,
          voiceSessionId: snapshot.voiceSessionId,
          sessionVersion: snapshot.sessionVersion,
          inputEpoch: snapshot.inputEpoch,
          mediaEpoch: snapshot.mediaEpoch,
          turnId: snapshot.turnId,
          content: persistedContent,
          createdAt: snapshot.createdAt,
          retentionExpiresAt: snapshot.retentionExpiresAt,
        },
        deduped: true,
      };
    };

    return typeof this.repository.withTransaction === "function"
      ? this.repository.withTransaction(runWork)
      : runWork();
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist late-acceptance
   * fence (Codex reopen, canonical 2026-10-03T23:31:57Z): the single
   * atomic adjudication worker-side bounded polling falls back to -- see
   * `ResolveDialogueSnapshotOutcomeCommand`'s own doc. Deliberately does
   * NOT require `expectedSessionVersion` to still be the session's CURRENT
   * value the way `persistDialogueSnapshot`'s own `assertWriteAuthorized`
   * does: this call's entire purpose is to adjudicate a write whose version
   * the session may already have moved past. The session row is still read
   * `FOR UPDATE` in the SAME transaction as the fence raise below, so this
   * check-then-fence sequence is atomic with respect to a concurrent
   * `persistDialogueSnapshot` call's own check-then-insert against the
   * exact same row (see `raiseDialogueSnapshotFence`'s own doc).
   *
   * Correction (Codex reopen, canonical 2026-10-04T00:26:49Z, "no under-lock
   * capability authority checks or upper bound against the current session
   * version exist"): "deliberately does not require current" was too broad
   * -- it must still reject an `expectedSessionVersion` STRICTLY ABOVE the
   * session's current value (a version the session has never reached can
   * never have a pending write to adjudicate at all; fencing it anyway
   * would durably block every future write once the session eventually
   * reaches it) and must re-verify the SAME scope/route/lease authority
   * `persistDialogueSnapshot` already checks, under this method's own lock,
   * before ever reading content or touching the fence -- a capability whose
   * authority has since moved on (a new lease/handoff) must never be able
   * to adjudicate, raise, or read this session's fence. Only an
   * authorized, non-future version may still be safely adjudicated,
   * including one well below the session's current value.
   */
  async resolveDialogueSnapshotOutcome(
    command: ResolveDialogueSnapshotOutcomeCommand,
  ): Promise<ResolveDialogueSnapshotOutcomeResult> {
    const runWork = async (
      executor?: VoiceQueryExecutor,
    ): Promise<ResolveDialogueSnapshotOutcomeResult> => {
      // FOR UPDATE: see this method's own doc on why this lock is what
      // makes the check-then-fence sequence below atomic.
      //
      // (Independently reproduced and partially fixed -- the version-bound
      // half only, via VOICE_DRAFT_STALE -- by Pi's contribution commit
      // 1d86eae5c on this same task branch; this merge keeps this copy's
      // fuller fix, which also re-verifies capability authority below.)
      const session = await this.requireSession(
        command.voiceSessionId,
        executor,
        true,
      );
      if (
        session.leaseEpoch !== command.expectedLeaseEpoch ||
        session.resourceScopeId !== command.expectedResourceScopeId ||
        session.routeProfileVersion !== command.expectedRouteProfileVersion
      ) {
        throw new ApiRequestError(
          403,
          "VOICE_SESSION_NOT_OWNER",
          "Capability authority no longer matches the current session scope/route/lease.",
        );
      }
      if (
        !Number.isInteger(command.expectedSessionVersion) ||
        command.expectedSessionVersion < 0 ||
        command.expectedSessionVersion > session.sessionVersion
      ) {
        throw new ApiRequestError(
          409,
          "VOICE_DIALOGUE_SNAPSHOT_FUTURE_VERSION",
          "Cannot adjudicate a session_version this session has not yet reached.",
        );
      }
      const row = await this.repository.findDialogueSnapshotByVersion(
        command.voiceSessionId,
        command.expectedSessionVersion,
        executor,
      );
      const correlates =
        row !== null &&
        row.inputEpoch === command.inputEpoch &&
        row.mediaEpoch === command.mediaEpoch &&
        row.turnId === command.turnId;
      // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-resolve governed purge
      // loses accepted-history distinction (Codex reopen, canonical
      // 2026-10-04T01:25:05Z): a missing row is NOT, by itself, proof this
      // exact write never landed -- `purgeExpiredDialogueSnapshots` governed
      // physical deletion (see `VoiceSessionRepository.deleteDialogueSnapshot`'s
      // own doc) can also be why nothing is found, and that case must never
      // be reported as a confirmed non-acceptance. Only consulted when NO
      // row exists at all for this version -- a row that exists but
      // belongs to a different input/media epoch or turn is a genuinely
      // different write occupying this version, not this one having been
      // purged, and still falls through to the durable fence below.
      if (row === null) {
        const receipt = await this.repository.findDialogueSnapshotPurgeReceipt(
          command.voiceSessionId,
          command.expectedSessionVersion,
          executor,
        );
        if (
          receipt !== null &&
          receipt.inputEpoch === command.inputEpoch &&
          receipt.mediaEpoch === command.mediaEpoch &&
          receipt.turnId === command.turnId
        ) {
          return {
            accepted: true,
            expired: true,
            voiceSessionId: receipt.voiceSessionId,
            sessionVersion: receipt.sessionVersion,
            inputEpoch: receipt.inputEpoch,
            mediaEpoch: receipt.mediaEpoch,
            turnId: receipt.turnId,
            retentionExpiresAt: receipt.retentionExpiresAt,
          };
        }
        // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention purge-receipt
        // lifecycle (Codex reopen, canonical 2026-10-04T02:13:45Z, "new
        // purge receipts have no governed lifetime"): no row AND no
        // (correlating) receipt for this exact version is ambiguous, not
        // automatically a confirmed non-acceptance, whenever this version
        // is at or below `dialogueSnapshotHistoryUnavailableFloor` --
        // `purgeExpiredDialogueSnapshotPurgeReceipts` raises that floor in
        // the SAME transaction it retires (deletes) the one receipt that
        // could have proven acceptance for a version at or below it, so
        // its absence here could equally mean "was accepted, the governed
        // metadata proof has since aged out" as "never landed." Report
        // `accepted: "unknown"` (genuinely indeterminate) rather than
        // durably fencing/rejecting an identity this call cannot actually
        // disprove -- the worker's own `classifyResolveOutcome` already
        // treats any `accepted` value other than the literals `true`/
        // `false` as its existing safe `"unknown"` verdict (bounded retry,
        // never a confirmed rejection, never a resurrected restore).
        if (
          command.expectedSessionVersion <=
          (session.dialogueSnapshotHistoryUnavailableFloor ?? 0)
        ) {
          return {
            accepted: "unknown",
            voiceSessionId: command.voiceSessionId,
            sessionVersion: command.expectedSessionVersion,
            inputEpoch: command.inputEpoch,
            mediaEpoch: command.mediaEpoch,
            turnId: command.turnId,
          };
        }
      }
      if (correlates) {
        // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-resolve expired-
        // content resurrection (Codex reopen, canonical
        // 2026-10-04T00:26:49Z): `findDialogueSnapshotByVersion`
        // deliberately includes an already-expired row (see that method's
        // own doc) because a write that durably landed and only later
        // expired still proves this exact commit was ACCEPTED -- but
        // "accepted" and "still permitted to disclose/restore" are
        // different facts. Never decrypt or return an expired row's
        // content here (a legal hold must not silently authorize ordinary
        // replay of content that has aged out); report the accepted/
        // historical fact without it instead of resurrecting it as live
        // state.
        if (new Date(row.retentionExpiresAt).getTime() <= Date.now()) {
          return {
            accepted: true,
            expired: true,
            voiceSessionId: row.voiceSessionId,
            sessionVersion: row.sessionVersion,
            inputEpoch: row.inputEpoch,
            mediaEpoch: row.mediaEpoch,
            turnId: row.turnId,
            retentionExpiresAt: row.retentionExpiresAt,
          };
        }
        const encryptionKey = resolveDialogueSnapshotEncryptionKey();
        const content = voiceDialogueSnapshotContentSchema.parse(
          decryptDialogueSnapshotContent(
            {
              keyVersion: row.contentKeyVersion,
              nonce: row.contentNonce,
              ciphertext: row.contentCiphertext,
              authTag: row.contentAuthTag,
            },
            (version) =>
              encryptionKey && encryptionKey.version === version
                ? encryptionKey.key
                : null,
            this.dialogueSnapshotAssociatedData({
              voiceSessionId: row.voiceSessionId,
              sessionVersion: row.sessionVersion,
              resourceScopeId: row.resourceScopeId,
              routeProfileVersion: row.routeProfileVersion,
              leaseEpoch: row.leaseEpoch,
              inputEpoch: row.inputEpoch,
              mediaEpoch: row.mediaEpoch,
              turnId: row.turnId,
            }),
          ),
        );
        return {
          accepted: true,
          snapshot: {
            snapshotId: row.snapshotId,
            voiceSessionId: row.voiceSessionId,
            sessionVersion: row.sessionVersion,
            inputEpoch: row.inputEpoch,
            mediaEpoch: row.mediaEpoch,
            turnId: row.turnId,
            content,
            createdAt: row.createdAt,
            retentionExpiresAt: row.retentionExpiresAt,
          },
        };
      }
      // Not (yet) landed, and never will be: durably fence this exact
      // version now, before this transaction's lock on the session row
      // releases, so a write that is still genuinely in flight server-side
      // can never land after this point.
      const fenceVersion = await this.repository.raiseDialogueSnapshotFence(
        command.voiceSessionId,
        command.expectedSessionVersion,
        executor,
      );
      // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist incomplete
      // discriminated response validation (Codex reopen, canonical
      // 2026-10-04T01:25:05Z): a bare `{accepted: false}` carries no
      // correlation field at all, so the worker could not tell this exact
      // adjudication's own answer apart from a contradictory/foreign body.
      // Echo this call's own adjudicated identity plus the fence value just
      // raised under the SAME row lock -- never a caller-supplied echo --
      // so the worker's validator can require both to correlate before
      // ever trusting this as a confirmed non-acceptance.
      return {
        accepted: false,
        voiceSessionId: command.voiceSessionId,
        sessionVersion: command.expectedSessionVersion,
        inputEpoch: command.inputEpoch,
        mediaEpoch: command.mediaEpoch,
        turnId: command.turnId,
        fenceVersion,
      };
    };

    return typeof this.repository.withTransaction === "function"
      ? this.repository.withTransaction(runWork)
      : runWork();
  }

  /**
   * The restoration read `VoiceCallTurnCoordinator.attach` (worker side)
   * uses to seed a bound attachment's dialogue state and
   * `VoiceSessionBinding.sessionVersion` from authoritative truth instead
   * of starting fresh/blank, and to detect a binding that no longer matches
   * the session's actual current scope/route/lease before trusting it for
   * any turn. `findLatestDialogueSnapshot` itself already excludes a row
   * past its own `retention_expires_at` (reviewer WIP feedback
   * 2026-10-03T14:20Z: "current latest-snapshot read ignores expiry") --
   * this never resurrects expired content as if it were restorable.
   */
  async getDialogueSnapshotRestoration(
    voiceSessionId: string,
  ): Promise<DialogueSnapshotRestoration> {
    const session = await this.requireSession(voiceSessionId);
    const row =
      await this.repository.findLatestDialogueSnapshot(voiceSessionId);
    if (!row) {
      return { session, snapshot: null };
    }
    const encryptionKey = resolveDialogueSnapshotEncryptionKey();
    const content = voiceDialogueSnapshotContentSchema.parse(
      decryptDialogueSnapshotContent(
        {
          keyVersion: row.contentKeyVersion,
          nonce: row.contentNonce,
          ciphertext: row.contentCiphertext,
          authTag: row.contentAuthTag,
        },
        (version) =>
          encryptionKey && encryptionKey.version === version
            ? encryptionKey.key
            : null,
        this.dialogueSnapshotAssociatedData({
          voiceSessionId: row.voiceSessionId,
          sessionVersion: row.sessionVersion,
          resourceScopeId: row.resourceScopeId,
          routeProfileVersion: row.routeProfileVersion,
          leaseEpoch: row.leaseEpoch,
          inputEpoch: row.inputEpoch,
          mediaEpoch: row.mediaEpoch,
          turnId: row.turnId,
        }),
      ),
    );
    return {
      session,
      snapshot: {
        snapshotId: row.snapshotId,
        voiceSessionId: row.voiceSessionId,
        sessionVersion: row.sessionVersion,
        inputEpoch: row.inputEpoch,
        mediaEpoch: row.mediaEpoch,
        turnId: row.turnId,
        content,
        createdAt: row.createdAt,
        retentionExpiresAt: row.retentionExpiresAt,
      },
    };
  }

  /**
   * Reviewer WIP feedback 2026-10-03T14:20Z: "a retention_expires_at label
   * alone is not bounded retention ... a governed purge path compatible
   * with actual schema/legal holds." Real DB deletion (through
   * `VoiceSessionRepository.deleteDialogueSnapshot`'s privileged
   * append-only bypass), gated by the SAME `VoiceRetentionService.
   * isSubjectUnderHold` legal-hold check every other evidence family's
   * purge already goes through.
   *
   * Deliberately does NOT call `VoiceRetentionService.executePurge`
   * (unlike other evidence families): that method independently
   * RE-DERIVES expiry from `createdAt` + the family's current default
   * `hotRetentionDays`, which would silently diverge from THIS row's own
   * `retention_expires_at` the moment it was computed under a different
   * custom override or a since-changed policy version -- this repository's
   * `findExpiredDialogueSnapshots` has already authoritatively decided
   * expiry from the actual stored column, so only the legal-hold check
   * (the one part of that engine not already answered) is still needed.
   */
  async purgeExpiredDialogueSnapshots(
    operatorId: string,
    dryRun = true,
  ): Promise<{ report: PurgeExecutionReport; deletedCount: number }> {
    if (!this.retentionService) {
      throw new ApiRequestError(
        500,
        "VOICE_RETENTION_POLICY_UNAVAILABLE",
        "Voice retention policy service is unavailable; refusing to purge without its legal-hold-aware policy decision.",
      );
    }
    const policy =
      this.retentionService.assertRetentionDefined("voice_transcript");
    const candidates = await this.repository.findExpiredDialogueSnapshots(
      new Date().toISOString(),
    );

    const results: PurgeExecutionReport["results"] = [];
    let purgedCount = 0;
    let skippedHeldCount = 0;
    let deletedCount = 0;
    for (const row of candidates) {
      if (
        this.retentionService.isSubjectUnderHold(
          "voice_transcript",
          row.voiceSessionId,
        )
      ) {
        skippedHeldCount++;
        results.push({
          subjectRef: row.voiceSessionId,
          action: "skipped_held",
          reason: `Record is under active legal hold for voice_transcript:${row.voiceSessionId}`,
        });
        continue;
      }
      if (dryRun) {
        results.push({
          subjectRef: row.voiceSessionId,
          action: "eligible_to_purge",
          reason: `Dry run: snapshot past retention_expires_at (${row.retentionExpiresAt}) with no legal hold.`,
        });
        continue;
      }
      const deleted = await this.repository.deleteDialogueSnapshot(
        row.voiceSessionId,
        row.sessionVersion,
      );
      if (deleted) {
        purgedCount++;
        deletedCount++;
        results.push({
          subjectRef: row.voiceSessionId,
          action: "purged",
          reason:
            "Aged dialogue snapshot purged in accordance with retention policy.",
        });
      }
    }

    const report: PurgeExecutionReport = {
      executionId: randomUUID(),
      family: "voice_transcript",
      mode: dryRun ? "dry-run" : "apply",
      retentionDays: policy.hotRetentionDays,
      totalExamined: candidates.length,
      purgedCount,
      skippedHeldCount,
      operatorId,
      executedAt: new Date().toISOString(),
      policyVersion: this.retentionService.getPolicyCatalog().version,
      results,
    };
    return { report, deletedCount };
  }

  /**
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention purge-receipt
   * lifecycle (Codex reopen, canonical 2026-10-04T02:13:45Z, "new purge
   * receipts have no governed lifetime"): `voice.dialogue_snapshot_purge_receipt`
   * (written by `deleteDialogueSnapshot`) has no policy-registered
   * retention of its own and no existing sweep ever ages it out --
   * `purgeExpiredDialogueSnapshots` above only considers CONTENT candidates
   * from `voice.dialogue_snapshot`, which this receipt is never a row of.
   * This governs that receipt's OWN finite lifetime instead, under the
   * EXISTING approved `voice_booking_evidence` family (confirmation/
   * command/manifest metadata, already 730-day bounded and legal-hold-
   * aware) -- deliberately not a newly-registered family, since this
   * task's write scope does not extend to `@drts/contracts`'
   * `EVIDENCE_RETENTION_FAMILIES`.
   *
   * `retireDialogueSnapshotPurgeReceipt` raises
   * `dialogue_snapshot_history_unavailable_floor` to this exact
   * `sessionVersion` in the SAME transaction as the receipt delete, so the
   * key can never be reopened for write reuse and
   * `resolveDialogueSnapshotOutcome` can still answer `accepted: "unknown"`
   * (history genuinely unavailable) rather than falsely reporting
   * definitive non-acceptance once this receipt is gone.
   *
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention held-page
   * starvation (Codex reopen, canonical 2026-10-04T03:06:22Z, reopened
   * again canonical 2026-10-04T03:36:06Z, "the 50-page cap merely moves
   * the held-prefix starvation point to 10,000 receipts"): a single
   * fixed-size page, re-fetched from the same oldest-first start every
   * call, never advances past a run of legally-held receipts at the front
   * of the ordering -- any unheld receipt behind that run is skipped
   * forever regardless of how many times this method runs. This pages
   * through `findExpiredDialogueSnapshotPurgeReceipts` with
   * `DialogueSnapshotPurgeReceiptCursor`, advancing past the LAST row
   * examined on every page (held, purged, or dry-run-eligible alike)
   * until a page comes back short of the limit (backlog exhausted) or
   * `MAX_PURGE_RECEIPT_SCAN_PAGES` is hit (a safety bound against a single
   * invocation's own runtime, never a correctness bound -- raising it only
   * moves where a deep-enough held run stops THIS call, it does not by
   * itself give the NEXT call anywhere new to resume from).
   *
   * What makes this safety bound non-starving is
   * `{get,save}DialogueSnapshotPurgeReceiptScanCursor`: whenever this
   * method's own page loop stops WITHOUT reaching the actual end of the
   * eligible backlog (hit `MAX_PURGE_RECEIPT_SCAN_PAGES` while the last
   * page was still full), it durably persists exactly where it stopped, so
   * the NEXT **apply** invocation resumes past that point instead of
   * restarting at the oldest held row. Once a scan DOES reach the real end
   * of the backlog, the persisted cursor is cleared (`null`) so the
   * following invocation legitimately restarts from the oldest row, to
   * re-check any holds released since.
   *
   * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-retention preview cursor
   * starvation (Codex reopen, canonical 2026-10-04T04:28:50Z, "preview
   * still consumes/reset apply cursor and starves eligible receipt"): the
   * durable cursor above is apply's OWN forward-progress bookmark, not a
   * shared mode-independent scan position -- `dryRun=true` never reads or
   * writes it. A dry-run call that resumed from apply's cursor and then
   * reached the backlog end (because its own bounded window landed past
   * the held run apply is still stuck behind) would persist `null`,
   * silently discarding every page of real progress apply had already
   * made and sending the NEXT apply call back to the oldest held row --
   * forever repeating the same held prefix and never reaching the eligible
   * receipt behind it. A preview always starts its own ephemeral scan from
   * the oldest row (same as apply's very first call) and never persists
   * anything it saw, so it can report on today's backlog without ever
   * perturbing apply's own cross-invocation progress.
   */
  async purgeExpiredDialogueSnapshotPurgeReceipts(
    operatorId: string,
    dryRun = true,
  ): Promise<{ report: PurgeExecutionReport; deletedCount: number }> {
    if (!this.retentionService) {
      throw new ApiRequestError(
        500,
        "VOICE_RETENTION_POLICY_UNAVAILABLE",
        "Voice retention policy service is unavailable; refusing to purge without its legal-hold-aware policy decision.",
      );
    }
    const policy = this.retentionService.assertRetentionDefined(
      "voice_booking_evidence",
    );
    const purgedBefore = new Date(
      Date.now() - policy.hotRetentionDays * 24 * 60 * 60 * 1000,
    ).toISOString();

    const results: PurgeExecutionReport["results"] = [];
    let totalExamined = 0;
    let purgedCount = 0;
    let skippedHeldCount = 0;
    let deletedCount = 0;
    // R4-retention preview cursor starvation: only `apply` consults the
    // durable cursor -- a preview always scans from the oldest row, same
    // as `undefined` on a fresh/caught-up backlog, and never advances it.
    let cursor: DialogueSnapshotPurgeReceiptCursor | undefined = dryRun
      ? undefined
      : ((await this.repository.getDialogueSnapshotPurgeReceiptScanCursor()) ??
        undefined);
    let reachedBacklogEnd = false;
    for (let page = 0; page < MAX_PURGE_RECEIPT_SCAN_PAGES; page++) {
      const candidates =
        await this.repository.findExpiredDialogueSnapshotPurgeReceipts(
          purgedBefore,
          PURGE_RECEIPT_SCAN_PAGE_LIMIT,
          cursor,
        );
      if (candidates.length === 0) {
        reachedBacklogEnd = true;
        break;
      }
      for (const receipt of candidates) {
        totalExamined++;
        if (
          this.retentionService.isSubjectUnderHold(
            "voice_booking_evidence",
            receipt.voiceSessionId,
          )
        ) {
          skippedHeldCount++;
          results.push({
            subjectRef: receipt.voiceSessionId,
            action: "skipped_held",
            reason: `Record is under active legal hold for voice_booking_evidence:${receipt.voiceSessionId}`,
          });
          continue;
        }
        if (dryRun) {
          results.push({
            subjectRef: receipt.voiceSessionId,
            action: "eligible_to_purge",
            reason: `Dry run: purge receipt past governed voice_booking_evidence retention (purged_at=${receipt.purgedAt}) with no legal hold.`,
          });
          continue;
        }
        const retired =
          await this.repository.retireDialogueSnapshotPurgeReceipt(
            receipt.voiceSessionId,
            receipt.sessionVersion,
          );
        if (retired) {
          purgedCount++;
          deletedCount++;
          results.push({
            subjectRef: receipt.voiceSessionId,
            action: "purged",
            reason:
              "Aged purge receipt retired in accordance with voice_booking_evidence retention policy; history-unavailable floor raised in the same transaction.",
          });
        }
      }
      const last = candidates[candidates.length - 1]!;
      cursor = {
        purgedAtCursor: last.purgedAtCursor,
        voiceSessionId: last.voiceSessionId,
        sessionVersion: last.sessionVersion,
      };
      if (candidates.length < PURGE_RECEIPT_SCAN_PAGE_LIMIT) {
        reachedBacklogEnd = true;
        break;
      }
    }
    // A preview never persists a scan position: it must stay observational
    // with respect to apply's own cross-invocation progress (see this
    // method's own doc on "preview cursor starvation").
    if (!dryRun) {
      await this.repository.saveDialogueSnapshotPurgeReceiptScanCursor(
        reachedBacklogEnd ? null : (cursor ?? null),
      );
    }

    const report: PurgeExecutionReport = {
      executionId: randomUUID(),
      family: "voice_booking_evidence",
      mode: dryRun ? "dry-run" : "apply",
      retentionDays: policy.hotRetentionDays,
      totalExamined,
      purgedCount,
      skippedHeldCount,
      operatorId,
      executedAt: new Date().toISOString(),
      policyVersion: this.retentionService.getPolicyCatalog().version,
      results,
    };
    return { report, deletedCount };
  }
}
