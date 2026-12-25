import { Injectable, Optional } from "@nestjs/common";
import type { QueryResultRow } from "pg";

import { ApiRequestError } from "../../common/api-envelope";
import { DatabaseService } from "../../common/db";
import type { VoiceCtiTransferTargetKind } from "./voice-cti.adapter";

export type HandoffQueueStatus =
  | "queued"
  | "ringing"
  | "assigned"
  | "bridging"
  | "connecting"
  | "connected"
  | "unanswered"
  | "caller_dropped"
  | "agent_dropped"
  | "cancelled"
  | "unavailable"
  | "recovering"
  | "failed"
  | "completed";

export interface HandoffQueueItem {
  handoffId: string;
  voiceSessionId: string;
  callId: string;
  resourceScopeId: string;
  priority: "normal" | "urgent" | "emergency";
  reason: string;
  status: HandoffQueueStatus;
  handoffStatus?: string;
  reboundLeaseEpoch?: number | null;
  mediaAckAt?: string | null;
  mediaAckVersion?: number | null;
  cancelledAt?: string | null;
  replacedByCallbackId?: string | null;
  assignedAgentId: string | null;
  targetKind: VoiceCtiTransferTargetKind;
  target: string;
  summary: unknown;
  enqueuedAt: string;
  updatedAt: string;
  redispatchCount: number;
  bridgeAttempts: number;
  lastError: string | null;
}

/** V0086 `voice.handoff.state` is the coarse lifecycle its "one active
 * handoff per session" index relies on; the queue keeps the detailed status
 * in `queue_status` (V0136) and `handoff_status` (V0147). */
export function coarseHandoffState(status: HandoffQueueStatus) {
  switch (status) {
    case "queued":
    case "ringing":
    case "unanswered":
    case "agent_dropped":
    case "recovering":
      return "queued";
    case "assigned":
    case "bridging":
    case "connecting":
      return "claimed";
    case "connected":
      return "active";
    case "completed":
      return "completed";
    case "caller_dropped":
    case "cancelled":
    case "unavailable":
    case "failed":
      return "abandoned";
  }
}

/** Canonical mapping from detailed `queue_status` to `handoff_status` (V0147 / handoffPublicStatusSchema). */
export function deriveHandoffStatus(
  status: HandoffQueueStatus,
):
  | "queued"
  | "ringing"
  | "connecting"
  | "connected"
  | "cancelled"
  | "unavailable"
  | "recovering" {
  switch (status) {
    // A reserved attempt is `bridging` while the phone rings. Only the
    // takeover, which sets `connecting` itself, ends the time to withdraw.
    case "assigned":
    case "ringing":
    case "bridging":
      return "ringing";
    case "connecting":
      return "connecting";
    case "connected":
    case "completed":
      return "connected";
    case "cancelled":
      return "cancelled";
    case "unavailable":
    case "failed":
      return "unavailable";
    case "caller_dropped":
    case "agent_dropped":
    case "recovering":
      return "recovering";
    case "queued":
    case "unanswered":
      return "queued";
  }
}

export const OPEN_HANDOFF_STATUSES: readonly HandoffQueueStatus[] = [
  "queued",
  "ringing",
  "assigned",
  "bridging",
  "connecting",
  "connected",
  "unanswered",
  "agent_dropped",
  "recovering",
];

const PRIORITY_RANK = { emergency: 0, urgent: 1, normal: 2 } as const;

export function compareHandoffQueueItems(
  left: HandoffQueueItem,
  right: HandoffQueueItem,
) {
  return (
    PRIORITY_RANK[left.priority] - PRIORITY_RANK[right.priority] ||
    left.enqueuedAt.localeCompare(right.enqueuedAt)
  );
}

type HandoffRow = QueryResultRow & {
  handoff_id: string;
  voice_session_id: string;
  call_id: string | null;
  resource_scope_id: string | null;
  reason: string;
  queue_status: HandoffQueueStatus;
  agent_id: string | null;
  priority: HandoffQueueItem["priority"];
  target_kind: VoiceCtiTransferTargetKind;
  target: string;
  summary: unknown;
  enqueued_at: Date | string;
  updated_at: Date | string;
  redispatch_count: number;
  bridge_attempts: number;
  last_error: string | null;
  handoff_status?: string | null;
  rebound_lease_epoch?: number | null;
  media_ack_at?: Date | string | null;
  media_ack_version?: number | null;
  cancelled_at?: Date | string | null;
  replaced_by_callback_id?: string | null;
};

function mapRow(row: HandoffRow): HandoffQueueItem {
  return {
    handoffId: row.handoff_id,
    voiceSessionId: row.voice_session_id,
    callId: row.call_id ?? "",
    resourceScopeId: row.resource_scope_id ?? "",
    priority: row.priority,
    reason: row.reason,
    status: row.queue_status,
    ...(row.handoff_status !== undefined && row.handoff_status !== null
      ? { handoffStatus: row.handoff_status }
      : {}),
    ...(row.rebound_lease_epoch !== undefined
      ? { reboundLeaseEpoch: row.rebound_lease_epoch }
      : {}),
    ...(row.media_ack_at !== undefined
      ? {
          mediaAckAt: row.media_ack_at
            ? new Date(row.media_ack_at).toISOString()
            : null,
        }
      : {}),
    ...(row.media_ack_version !== undefined
      ? { mediaAckVersion: row.media_ack_version }
      : {}),
    ...(row.cancelled_at !== undefined
      ? {
          cancelledAt: row.cancelled_at
            ? new Date(row.cancelled_at).toISOString()
            : null,
        }
      : {}),
    ...(row.replaced_by_callback_id !== undefined
      ? { replacedByCallbackId: row.replaced_by_callback_id }
      : {}),
    assignedAgentId: row.agent_id,
    targetKind: row.target_kind,
    target: row.target,
    summary: row.summary ?? null,
    enqueuedAt: new Date(row.enqueued_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    redispatchCount: row.redispatch_count,
    bridgeAttempts: row.bridge_attempts,
    lastError: row.last_error,
  };
}

export type QueueExecutor = Pick<DatabaseService, "query">;

/**
 * Durable storage for the human handoff queue in `voice.handoff`. Before
 * V0136 the queue lived in a per-module in-memory Map: an API restart lost
 * every waiting caller, and the voice module and the callcenter module each
 * held a different Map, so a takeover never found the AI's handoff.
 */
@Injectable()
export class VoiceHandoffQueueRepository {
  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  async save(
    item: HandoffQueueItem,
    executor: QueueExecutor = this.databaseService!,
  ): Promise<HandoffQueueItem> {
    const result = await executor.query<HandoffRow>(
      `INSERT INTO voice.handoff AS handoff (
         handoff_id, voice_session_id, call_id, resource_scope_id, reason,
         state, queue_status, agent_id, priority, target_kind, target,
         summary, enqueued_at, redispatch_count, bridge_attempts, last_error
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16)
       ON CONFLICT (handoff_id) DO UPDATE SET
         reason = EXCLUDED.reason,
         call_id = COALESCE(handoff.call_id, EXCLUDED.call_id),
         resource_scope_id = COALESCE(handoff.resource_scope_id, EXCLUDED.resource_scope_id),
         priority = EXCLUDED.priority,
         target_kind = CASE WHEN handoff.queue_status = 'queued' THEN EXCLUDED.target_kind ELSE handoff.target_kind END,
         target = CASE WHEN handoff.queue_status = 'queued' THEN EXCLUDED.target ELSE handoff.target END,
         summary = CASE
           WHEN handoff.queue_status = 'connected' THEN handoff.summary
           WHEN handoff.summary ? 'pbxCarrierRecovery' THEN
             (CASE WHEN jsonb_typeof(EXCLUDED.summary) = 'object' THEN EXCLUDED.summary ELSE '{}'::jsonb END)
             || jsonb_build_object('pbxCarrierRecovery', handoff.summary -> 'pbxCarrierRecovery')
           ELSE EXCLUDED.summary
         END
       WHERE handoff.voice_session_id = EXCLUDED.voice_session_id
         AND (handoff.call_id IS NULL OR handoff.call_id = EXCLUDED.call_id)
         AND (handoff.resource_scope_id IS NULL OR handoff.resource_scope_id = EXCLUDED.resource_scope_id)
       RETURNING *`,
      [
        item.handoffId,
        item.voiceSessionId,
        item.callId || null,
        item.resourceScopeId || null,
        item.reason,
        coarseHandoffState(item.status),
        item.status,
        item.assignedAgentId,
        item.priority,
        item.targetKind,
        item.target,
        JSON.stringify(item.summary ?? null),
        item.enqueuedAt,
        item.redispatchCount,
        item.bridgeAttempts,
        item.lastError,
      ],
    );
    if (!result.rows[0]) {
      throw new ApiRequestError(
        409,
        "VOICE_HANDOFF_IDENTITY_MISMATCH",
        "Handoff is already bound to a different call.",
      );
    }
    return mapRow(result.rows[0]);
  }

  async find(
    handoffId: string,
    executor: QueueExecutor = this.databaseService!,
    forUpdate = false,
  ): Promise<HandoffQueueItem | null> {
    const result = await executor.query<HandoffRow>(
      `SELECT * FROM voice.handoff WHERE handoff_id = $1${forUpdate ? " FOR UPDATE" : ""}`,
      [handoffId],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  }

  async findActiveForSession(
    voiceSessionId: string,
    executor: QueueExecutor = this.databaseService!,
    forUpdate = false,
  ): Promise<HandoffQueueItem | null> {
    const result = await executor.query<HandoffRow>(
      `SELECT * FROM voice.handoff
       WHERE voice_session_id = $1 AND state IN ('queued', 'claimed', 'active')
       LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
      [voiceSessionId],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  }

  async listPbxCarrierRecovery(
    principalId: string,
    entityId: string,
    startedAt: string,
    afterHandoffId: string | null,
    nodeName: string | null,
  ): Promise<HandoffQueueItem[]> {
    const result = await this.databaseService!.query<HandoffRow>(
      `SELECT h.* FROM voice.handoff AS h
       JOIN voice.session AS s ON s.voice_session_id = h.voice_session_id
         AND s.call_id = h.call_id AND s.resource_scope_id = h.resource_scope_id
       WHERE h.state IN ('queued', 'claimed', 'active') AND s.media_state = 'active'
         AND ((s.dialog_state = 'handoff_pending' AND s.control_owner IN ('coordinator', 'handoff'))
           OR (s.dialog_state = 'handoff_wait' AND s.control_owner = 'ai')
           OR (s.dialog_state = 'human_controlled' AND s.control_owner = 'human' AND h.queue_status = 'connected'))
         AND h.summary #>> '{pbxCarrierRecovery,principalId}' = $1
         AND h.summary #>> '{pbxCarrierRecovery,proof,instance,entityId}' = $2
         AND (
           (h.summary #>> '{pbxCarrierRecovery,proof,instance,startedAt}' = $3
             AND (h.summary #>> '{pbxCarrierRecovery,proof,instance,nodeName}' IS NULL
               OR h.summary #>> '{pbxCarrierRecovery,proof,instance,nodeName}' = $5))
           OR ($5::text IS NOT NULL AND h.summary #>> '{pbxCarrierRecovery,proof,instance,nodeName}' = $5
             AND h.summary #>> '{pbxCarrierRecovery,proof,channelCreatedAt}' < $3)
         )
         AND ($4::uuid IS NULL OR h.handoff_id > $4::uuid)
       ORDER BY h.handoff_id
       LIMIT 25`,
      [principalId, entityId, startedAt, afterHandoffId, nodeName],
    );
    return result.rows.map(mapRow);
  }

  async findOpenByCallId(
    callId: string,
    executor: QueueExecutor = this.databaseService!,
  ): Promise<HandoffQueueItem | null> {
    const result = await executor.query<HandoffRow>(
      `SELECT handoff.* FROM voice.handoff AS handoff
       WHERE handoff.call_id = $1 AND handoff.queue_status = ANY($2::text[])
         AND NOT EXISTS (
           SELECT 1 FROM voice.session AS s
            WHERE s.voice_session_id = handoff.voice_session_id AND s.call_id = handoff.call_id
              AND (s.dialog_state = 'closed' OR s.media_state = 'ended')
         )
       ORDER BY handoff.enqueued_at DESC
       LIMIT 1`,
      [callId, OPEN_HANDOFF_STATUSES],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  }

  async listOpen(limit = 200): Promise<HandoffQueueItem[]> {
    const result = await this.databaseService!.query<HandoffRow>(
      `SELECT handoff.* FROM voice.handoff AS handoff
       WHERE handoff.state IN ('queued', 'claimed', 'active')
         AND NOT EXISTS (
           SELECT 1 FROM voice.session AS s
            WHERE s.voice_session_id = handoff.voice_session_id AND s.call_id = handoff.call_id
              AND (s.dialog_state = 'closed' OR s.media_state = 'ended')
         )
       ORDER BY CASE handoff.priority WHEN 'emergency' THEN 0 WHEN 'urgent' THEN 1 ELSE 2 END,
                handoff.enqueued_at
       LIMIT $1`,
      [limit],
    );
    return result.rows.map(mapRow);
  }

  /** Atomic read-modify-write of one item; `mutate` may throw to abort. */
  async update(
    handoffId: string,
    mutate: (
      item: HandoffQueueItem | null,
      executor: QueueExecutor,
    ) => HandoffQueueItem | null | Promise<HandoffQueueItem | null>,
    executor?: QueueExecutor,
  ): Promise<HandoffQueueItem> {
    if (executor) return this.updateLocked(handoffId, mutate, executor);
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '3s'");
      const result = await this.updateLocked(handoffId, mutate, client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async updateLocked(
    handoffId: string,
    mutate: (
      item: HandoffQueueItem | null,
      executor: QueueExecutor,
    ) => HandoffQueueItem | null | Promise<HandoffQueueItem | null>,
    executor: QueueExecutor,
  ): Promise<HandoffQueueItem> {
    const current = await this.find(handoffId, executor, true);
    const next = await mutate(current ? { ...current } : null, executor);
    if (!next) {
      if (!current)
        throw new Error("Cannot retain a missing handoff queue item.");
      return current;
    }
    const result = await executor.query<HandoffRow>(
      `UPDATE voice.handoff SET
         state = $2, queue_status = $3, agent_id = $4, target = $5,
         redispatch_count = $6, bridge_attempts = $7, last_error = $8, summary = $9::jsonb,
         handoff_status = COALESCE($10, handoff_status),
         rebound_lease_epoch = COALESCE($11, rebound_lease_epoch),
         media_ack_at = $12, media_ack_version = $13,
         cancelled_at = COALESCE($14, cancelled_at),
         replaced_by_callback_id = COALESCE($15, replaced_by_callback_id)
       WHERE handoff_id = $1
       RETURNING *`,
      [
        handoffId,
        coarseHandoffState(next.status),
        next.status,
        next.assignedAgentId,
        next.target,
        next.redispatchCount,
        next.bridgeAttempts,
        next.lastError,
        JSON.stringify(next.summary ?? null),
        next.handoffStatus ?? null,
        next.reboundLeaseEpoch ?? null,
        next.mediaAckAt ?? null,
        next.mediaAckVersion ?? null,
        next.cancelledAt ?? null,
        next.replacedByCallbackId ?? null,
      ],
    );
    return mapRow(result.rows[0]!);
  }
}
