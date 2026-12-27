import { randomUUID } from "node:crypto";
import { Injectable, Optional } from "@nestjs/common";
import { ApiRequestError } from "../../common/api-envelope";
import {
  type VoiceCtiAdapter,
  type VoiceCtiTransferTargetKind,
  type VoiceHangupReason,
} from "./voice-cti.adapter";
import {
  compareHandoffQueueItems,
  deriveHandoffStatus,
  type HandoffQueueItem,
  type HandoffQueueStatus,
  OPEN_HANDOFF_STATUSES,
  type QueueExecutor,
  VoiceHandoffQueueRepository,
} from "./voice-handoff-queue.repository";

export type { HandoffQueueItem, HandoffQueueStatus };

export interface EnqueueHandoffInput {
  handoffId?: string | undefined;
  voiceSessionId: string;
  callId: string;
  resourceScopeId: string;
  priority?: "normal" | "urgent" | "emergency" | undefined;
  reason: string;
  targetKind?: VoiceCtiTransferTargetKind | undefined;
  target?: string | undefined;
  summary?: unknown;
}

/**
 * SD §5.4 / §12.5 Callcenter handoff queue and control transfer manager.
 *
 * Rules:
 * - Maintains queue for incoming human handoffs.
 * - CTI clear/bridge 不確定時保留 pending 而非宣稱已接通.
 * - Handles queue timeout / unanswered (未接).
 * - Handles post-bridge drop (接後掉線): if agent drops while caller is still on the line,
 *   allows re-dispatching (重新分派) back to queue or coordinator.
 *
 * CALLCENTER-AI-ASSIST-20261111: items are stored in `voice.handoff` when a
 * database is configured, so a waiting caller survives an API restart and
 * every API instance and module sees the same queue. Without a database
 * (unit tests, fixtures) the same rules run over an in-process Map.
 */
@Injectable()
export class VoiceHandoffQueueService {
  private readonly items = new Map<string, HandoffQueueItem>();
  private readonly memoryUpdates = new Map<string, Promise<unknown>>();

  constructor(
    @Optional() private readonly repository?: VoiceHandoffQueueRepository,
  ) {}

  get durable() {
    return this.repository?.isEnabled() ?? false;
  }

  async enqueue(
    input: EnqueueHandoffInput,
    executor?: QueueExecutor,
  ): Promise<HandoffQueueItem> {
    const handoffId = input.handoffId ?? randomUUID();
    const now = new Date().toISOString();

    const item: HandoffQueueItem = {
      handoffId,
      voiceSessionId: input.voiceSessionId,
      callId: input.callId,
      resourceScopeId: input.resourceScopeId,
      priority: input.priority ?? "normal",
      reason: input.reason,
      status: "queued",
      handoffStatus: "queued",
      assignedAgentId: null,
      targetKind: input.targetKind ?? "human_queue",
      target: input.target ?? "ops-default-queue",
      summary: input.summary ?? null,
      enqueuedAt: now,
      updatedAt: now,
      redispatchCount: 0,
      bridgeAttempts: 0,
      lastError: null,
    };

    if (this.durable) {
      return this.repository!.save(item, executor);
    }
    return this.withMemoryUpdate(handoffId, () => {
      const existing = this.items.get(handoffId);
      if (
        existing &&
        (existing.voiceSessionId !== item.voiceSessionId ||
          existing.callId !== item.callId ||
          existing.resourceScopeId !== item.resourceScopeId)
      ) {
        throw new ApiRequestError(
          409,
          "VOICE_HANDOFF_IDENTITY_MISMATCH",
          "Handoff is already bound to a different call.",
        );
      }
      const next = existing
        ? {
            ...existing,
            reason: item.reason,
            priority: item.priority,
            summary:
              existing.status === "connected" ? existing.summary : item.summary,
            updatedAt: now,
            ...(existing.status === "queued"
              ? { target: item.target, targetKind: item.targetKind }
              : {}),
          }
        : item;
      this.items.set(handoffId, next);
      return { ...next };
    });
  }

  async getHandoffItem(handoffId: string): Promise<HandoffQueueItem | null> {
    if (this.durable) {
      // Public handoff refs are opaque strings. Only issued UUIDs can
      // identify a stored handoff. Reject others before PostgreSQL casts.
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(handoffId))
        return null;
      return this.repository!.find(handoffId);
    }
    const item = this.items.get(handoffId);
    return item ? { ...item } : null;
  }

  /** The open handoff a session already has, so a repeated request reuses it. */
  async findActiveForSession(
    voiceSessionId: string,
    executor?: QueueExecutor,
    forUpdate = false,
  ): Promise<HandoffQueueItem | null> {
    if (this.durable) {
      return this.repository!.findActiveForSession(
        voiceSessionId,
        executor,
        forUpdate,
      );
    }
    const item = [...this.items.values()].find(
      (candidate) =>
        candidate.voiceSessionId === voiceSessionId &&
        OPEN_HANDOFF_STATUSES.includes(candidate.status),
    );
    return item ? { ...item } : null;
  }

  async listPbxCarrierRecovery(
    principalId: string,
    entityId: string,
    startedAt: string,
    afterHandoffId: string | null,
    nodeName: string | null,
  ): Promise<HandoffQueueItem[]> {
    return this.durable
      ? this.repository!.listPbxCarrierRecovery(
          principalId,
          entityId,
          startedAt,
          afterHandoffId,
          nodeName,
        )
      : [];
  }

  /** Open items (waiting, being bridged or connected), most urgent first. */
  async listQueuedItems(): Promise<HandoffQueueItem[]> {
    if (this.durable) {
      return this.repository!.listOpen();
    }
    return [...this.items.values()]
      .filter((item) => OPEN_HANDOFF_STATUSES.includes(item.status))
      .sort(compareHandoffQueueItems)
      .map((item) => ({ ...item }));
  }

  async assignAgent(
    handoffId: string,
    agentId: string,
  ): Promise<HandoffQueueItem> {
    return this.mutate(handoffId, (item) => {
      if (item.status !== "queued") {
        throw new ApiRequestError(
          409,
          "VOICE_HANDOFF_INVALID_STATE",
          `Cannot assign agent to handoff in '${item.status}' state.`,
        );
      }
      item.assignedAgentId = agentId;
      item.status = "assigned";
      item.handoffStatus = "ringing";
      return item;
    });
  }

  async claimSession(
    input: {
      callId: string;
      operatorId: string;
    },
    executor?: QueueExecutor,
  ): Promise<HandoffQueueItem | null> {
    const open = this.durable
      ? await this.repository!.findOpenByCallId(input.callId, executor)
      : ([...this.items.values()].find(
          (i) =>
            i.callId === input.callId &&
            OPEN_HANDOFF_STATUSES.includes(i.status),
        ) ?? null);
    if (!open) {
      return null;
    }
    return this.mutate(
      open.handoffId,
      (item) => {
        if (!OPEN_HANDOFF_STATUSES.includes(item.status)) {
          throw new ApiRequestError(
            409,
            "VOICE_HANDOFF_INVALID_STATE",
            "This handoff is no longer open.",
          );
        }
        if (
          item.status === "assigned" ||
          item.status === "bridging" ||
          item.status === "connected"
        ) {
          if (item.assignedAgentId === input.operatorId) return null;
          if (item.assignedAgentId !== null) {
            throw new ApiRequestError(
              409,
              "VOICE_HANDOFF_ALREADY_ASSIGNED",
              "Another operator already owns this handoff.",
            );
          }
        }
        const status =
          item.status === "bridging" || item.status === "connected"
            ? item.status
            : "assigned";
        return {
          ...item,
          assignedAgentId: input.operatorId,
          status,
          handoffStatus: deriveHandoffStatus(status),
        };
      },
      executor,
    );
  }

  /**
   * Request CTI warm transfer / bridge to agent leg.
   * Acceptance rule: CTI clear/bridge 不確定時保留 pending 而非宣稱已接通.
   * Even after requestTransfer returns accepted, status remains "bridging" (pending)
   * until confirmBridge is explicitly called upon bridge establishment verification.
   */
  async requestBridge(
    handoffId: string,
    ctiAdapter?: VoiceCtiAdapter,
    requestedProviderName?: string,
    fromCallLegId?: string,
  ): Promise<HandoffQueueItem> {
    let reserved = false;
    const item = await this.mutate(handoffId, (current) => {
      if (current.status === "bridging" || current.status === "connected")
        return null;
      if (current.status !== "assigned" && current.status !== "queued") {
        throw new ApiRequestError(
          409,
          "VOICE_HANDOFF_INVALID_STATE",
          "This handoff is not waiting for a bridge.",
        );
      }
      reserved = true;
      return {
        ...current,
        status: "bridging",
        bridgeAttempts: current.bridgeAttempts + 1,
        lastError: null,
      };
    });

    if (!reserved || !ctiAdapter || !requestedProviderName) {
      return item;
    }
    let lastError: string | null = null;
    try {
      const transferResult = await ctiAdapter.requestTransfer(
        requestedProviderName,
        {
          callId: item.callId,
          fromCallLegId: fromCallLegId ?? `leg-${item.callId}-customer`,
          targetKind: item.targetKind,
          target: item.target,
        },
      );
      if (!transferResult.accepted) {
        // Transfer was rejected by provider
        lastError = "transfer_rejected_by_provider";
      }
      // Even if transferResult.accepted is true, the media bridge is still
      // pending in the telephony network: retain "bridging" (pending)!
    } catch (err) {
      lastError = err instanceof Error ? err.message : "bridge_request_failed";
      // Preserve "bridging" (pending) state rather than asserting connected or cleared
    }
    if (lastError === null) {
      return item;
    }
    return this.mutate(handoffId, (current) => {
      if (
        current.status !== "bridging" ||
        current.bridgeAttempts !== item.bridgeAttempts
      )
        return null;
      return { ...current, lastError };
    });
  }

  async reserveAssignedBridge<T>(
    handoffId: string,
    bind: (
      item: HandoffQueueItem,
      executor?: QueueExecutor,
    ) => Promise<T | null>,
    summary?: (
      item: HandoffQueueItem,
      binding: T,
      bridgeAttempt: number,
    ) => HandoffQueueItem["summary"],
  ): Promise<{ binding: T; bridgeAttempt: number } | null> {
    return this.updateWithResult(handoffId, async (item, executor) => {
      if (item.status !== "assigned" || !item.assignedAgentId)
        return { result: null, next: null };
      const binding = await bind(item, executor);
      if (binding === null) return { result: null, next: null };
      const bridgeAttempt = item.bridgeAttempts + 1;
      return {
        result: { binding, bridgeAttempt },
        next: {
          ...item,
          status: "bridging",
          bridgeAttempts: bridgeAttempt,
          lastError: null,
          summary: summary
            ? summary(item, binding, bridgeAttempt)
            : item.summary,
        },
      };
    });
  }

  /**
   * Only after CTI confirms the bridge event is the item marked connected.
   */
  async confirmBridge(handoffId: string): Promise<HandoffQueueItem> {
    return this.mutate(handoffId, (item) => {
      if (item.status === "connected") return null;
      if (
        item.status !== "bridging" &&
        !(item.status === "assigned" && item.assignedAgentId !== null)
      ) {
        throw new ApiRequestError(
          409,
          "VOICE_HANDOFF_INVALID_STATE",
          "This handoff has no active bridge attempt.",
        );
      }
      return { ...item, status: "connected" };
    });
  }

  /**
   * Confirm the queue and session together after external bridge verification.
   * A replay reads the already committed state without rewriting either row.
   */
  async completeBridgeWith<T>(
    handoffId: string,
    complete: (item: HandoffQueueItem, executor?: QueueExecutor) => Promise<T>,
    connectedSummary?: (item: HandoffQueueItem) => unknown,
  ): Promise<T> {
    return this.updateWithResult(handoffId, async (item, executor) => {
      if (item.status !== "bridging" && item.status !== "connected") {
        throw new ApiRequestError(
          409,
          "VOICE_HANDOFF_INVALID_STATE",
          "Handoff is not awaiting bridge confirmation.",
        );
      }
      const result = await complete(item, executor);
      const next =
        item.status === "connected"
          ? null
          : {
              ...item,
              status: "connected" as const,
              summary: connectedSummary ? connectedSummary(item) : item.summary,
            };
      return { result, next };
    });
  }

  async finishCallDropWith<T>(
    handoffId: string,
    dropReason: VoiceHangupReason,
    callerStillConnected: boolean,
    finish: (
      item: HandoffQueueItem,
      executor?: QueueExecutor,
    ) => Promise<{
      result: T;
      replay?: boolean;
      summary?: HandoffQueueItem["summary"];
      /** Public status of a caller who waits again; `queued` by default. */
      handoffStatus?: "recovering";
    }>,
  ): Promise<T> {
    return this.updateWithResult(handoffId, async (item, executor) => {
      const active = callerStillConnected
        ? item.status === "connected"
        : OPEN_HANDOFF_STATUSES.includes(item.status) ||
          item.status === "caller_dropped";
      if (!active) {
        throw new ApiRequestError(
          409,
          "VOICE_HANDOFF_INVALID_STATE",
          "The handoff has no current leg for this drop.",
        );
      }

      const { result, replay, summary, handoffStatus } = await finish(
        item,
        executor,
      );
      if (replay) return { result, next: null };
      if (callerStillConnected) {
        return {
          result,
          next: {
            ...item,
            summary: summary ?? item.summary,
            status: "queued",
            handoffStatus: handoffStatus ?? "queued",
            assignedAgentId: null,
            // The media ACK belongs to the attempt that just ended.
            mediaAckAt: null,
            mediaAckVersion: null,
            redispatchCount: item.redispatchCount + 1,
            lastError: `agent_drop:${dropReason}`,
          },
        };
      }
      return {
        result,
        next: {
          ...item,
          status: "caller_dropped",
          lastError: `caller_hangup:${dropReason}`,
        },
      };
    });
  }

  async readWith<T>(
    handoffId: string,
    read: (item: HandoffQueueItem, executor?: QueueExecutor) => Promise<T>,
  ): Promise<T> {
    return this.updateWithResult(handoffId, async (item, executor) => ({
      result: await read(item, executor),
      next: null,
    }));
  }

  async updateSummaryWith<T>(
    handoffId: string,
    build: (
      item: HandoffQueueItem,
      executor?: QueueExecutor,
    ) => Promise<{ result: T; summary?: HandoffQueueItem["summary"] }>,
    executor?: QueueExecutor,
  ): Promise<T> {
    return this.updateWithResult(
      handoffId,
      async (item, tx) => {
        const { result, summary } = await build(item, tx);
        return {
          result,
          next: summary === undefined ? null : { ...item, summary },
        };
      },
      executor,
    );
  }

  /**
   * Agent unanswered / queue timeout (未接).
   */
  async handleUnanswered(
    handoffId: string,
    reason?: string,
  ): Promise<HandoffQueueItem> {
    return this.mutate(handoffId, (item) => {
      item.status = "unanswered";
      item.lastError = reason ?? "agent_unanswered_timeout";
      return item;
    });
  }

  async recordReservedBridgeFailure(
    handoffId: string,
    error: string,
    verify: (
      item: HandoffQueueItem,
      executor?: QueueExecutor,
    ) => Promise<{ handoffStatus: "recovering" } | void>,
  ): Promise<void> {
    await this.mutate(handoffId, async (item, executor) => {
      const verified = await verify(item, executor);
      if (item.status === "unanswered" && item.lastError === error) return null;
      if (item.status !== "bridging") {
        throw new ApiRequestError(
          409,
          "VOICE_HANDOFF_INVALID_STATE",
          "The reserved attempt is no longer awaiting an answer.",
        );
      }
      return { ...item, ...verified, status: "unanswered", lastError: error };
    });
  }

  /**
   * Call drop handler (接後掉線 / 排隊掛斷).
   * Distinguishes whether caller disconnected or agent disconnected.
   */
  async handleCallDrop(
    handoffId: string,
    dropReason: VoiceHangupReason,
    callerStillConnected: boolean,
  ): Promise<{ item: HandoffQueueItem; redispatchable: boolean }> {
    const item = await this.mutate(handoffId, (current) => {
      if (!callerStillConnected) {
        // Caller hung up: handoff terminates
        current.status = "caller_dropped";
        current.lastError = `caller_hangup:${dropReason}`;
      } else {
        // Agent hung up/dropped, but caller is still on the line:
        // This is接後掉線 with caller active -> redispatchable!
        current.status = "agent_dropped";
        current.lastError = `agent_drop:${dropReason}`;
      }
      return current;
    });
    return { item, redispatchable: callerStillConnected };
  }

  /**
   * Re-dispatch an unanswered or agent-dropped handoff (重新分派).
   */
  async redispatch(
    handoffId: string,
    newTarget?: string,
  ): Promise<HandoffQueueItem> {
    return this.mutate(handoffId, (item) => {
      if (item.status !== "agent_dropped" && item.status !== "unanswered") {
        throw new ApiRequestError(
          409,
          "VOICE_HANDOFF_NOT_REDISPATCHABLE",
          `Cannot redispatch handoff in '${item.status}' status; only agent_dropped or unanswered handoffs can be redispatched.`,
        );
      }
      item.status = "queued";
      item.assignedAgentId = null;
      item.mediaAckAt = null;
      item.mediaAckVersion = null;
      item.redispatchCount += 1;
      if (newTarget) {
        item.target = newTarget;
      }
      return item;
    });
  }

  /** The agent finished the call (order submitted or call closed). */
  async complete(handoffId: string): Promise<HandoffQueueItem> {
    return this.mutate(handoffId, (item) => {
      item.status = "completed";
      return item;
    });
  }

  /** Generic atomic read-modify-write helper for coordinator takeover / cancel / media ack. */
  async mutateItemWith<T>(
    handoffId: string,
    change: (
      item: HandoffQueueItem,
      executor?: QueueExecutor,
    ) => Promise<{ result: T; next: HandoffQueueItem | null }>,
    executor?: QueueExecutor,
  ): Promise<T> {
    return this.updateWithResult(handoffId, change, executor);
  }

  private async updateWithResult<T>(
    handoffId: string,
    change: (
      item: HandoffQueueItem,
      executor?: QueueExecutor,
    ) => Promise<{ result: T; next: HandoffQueueItem | null }>,
    executor?: QueueExecutor,
  ): Promise<T> {
    let result!: T;
    await this.mutate(
      handoffId,
      async (item, executor) => {
        const changed = await change(item, executor);
        result = changed.result;
        return changed.next;
      },
      executor,
    );
    return result;
  }

  private async mutate(
    handoffId: string,
    change: (
      item: HandoffQueueItem,
      executor?: QueueExecutor,
    ) => HandoffQueueItem | null | Promise<HandoffQueueItem | null>,
    executor?: QueueExecutor,
  ): Promise<HandoffQueueItem> {
    const apply = async (
      current: HandoffQueueItem | null,
      executor?: QueueExecutor,
    ) => {
      if (!current) {
        throw new ApiRequestError(
          404,
          "VOICE_HANDOFF_NOT_FOUND",
          `Handoff queue item '${handoffId}' not found.`,
        );
      }
      const next = await change({ ...current }, executor);
      if (next) {
        if (
          next.status !== current.status &&
          next.handoffStatus === current.handoffStatus
        ) {
          next.handoffStatus = deriveHandoffStatus(next.status);
        }
        next.updatedAt = new Date().toISOString();
      }
      return next;
    };
    if (this.durable) {
      return this.repository!.update(handoffId, apply, executor);
    }
    return this.withMemoryUpdate(handoffId, async () => {
      const current = this.items.get(handoffId) ?? null;
      const next = await apply(current);
      if (next) this.items.set(handoffId, next);
      return { ...(next ?? current!) };
    });
  }

  private withMemoryUpdate<T>(
    handoffId: string,
    update: () => T | Promise<T>,
  ): Promise<T> {
    const previous = this.memoryUpdates.get(handoffId) ?? Promise.resolve();
    const current = previous.then(update, update);
    this.memoryUpdates.set(handoffId, current);
    const settled = () => {
      if (this.memoryUpdates.get(handoffId) === current)
        this.memoryUpdates.delete(handoffId);
    };
    void current.then(settled, settled);
    return current;
  }
}
