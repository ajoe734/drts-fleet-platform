import type {
  TrustedExecutionContext,
  VoiceAgentToolCall,
  VoiceCapabilityTokenClaims,
  VoiceHandoffPublicStatus,
  VoiceToolExecutionResult,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import type {
  VoiceHandoffCoordinationPort,
  VoiceVerifiedExecutionContext,
} from "./voice-customer-service-ports";
import { VoiceBookingRepository } from "./voice-booking.repository";
import { VoiceHandoffService } from "./voice-handoff.service";

export interface HandoffExecutionContext {
  claims: VoiceCapabilityTokenClaims;
  trustedContext: TrustedExecutionContext;
  signal: AbortSignal;
}

/**
 * Trusted handoff ports backing `request_handoff`, `get_handoff_status`, and
 * `cancel_handoff` through `VoiceHandoffService`.
 */
export class VoiceHandoffToolPorts {
  constructor(
    private readonly repository: VoiceBookingRepository,
    private readonly handoffService: VoiceHandoffService,
  ) {}

  async executeHandoffTool(
    toolCall: Extract<
      VoiceAgentToolCall,
      { name: "request_handoff" | "get_handoff_status" | "cancel_handoff" }
    >,
    context: HandoffExecutionContext,
  ): Promise<VoiceToolExecutionResult> {
    context.signal.throwIfAborted();
    const session = await this.repository.findSessionById(
      context.claims.voiceSessionId,
    );
    if (!session) {
      throw new ApiRequestError(
        403,
        "VOICE_SESSION_NOT_OWNER",
        "Voice session not found.",
      );
    }
    context.signal.throwIfAborted();

    if (toolCall.name === "request_handoff") {
      const queued = await this.handoffService.enqueueWaitingHandoff({
        voiceSessionId: context.claims.voiceSessionId,
        initiatedBy: toolCall.args.initiated_by,
        reasonSummary: toolCall.args.reason_summary,
        customerGoal: toolCall.args.customer_goal,
        expectedLeaseEpoch: context.claims.leaseEpoch,
      });
      return {
        tool: "request_handoff",
        outcome: queued.status === "unavailable" ? "unavailable" : "ok",
        data: {
          handoff_ref: queued.handoffRef,
          status: queued.status,
          handoff_version: queued.handoffVersion,
          conversation_mode: queued.conversationMode,
          can_continue_dialogue: queued.conversationMode === "handoff_wait",
          can_cancel: queued.canCancel,
          estimated_wait_seconds: null,
          active_retry: false,
        },
        suggested_next_actions: ["get_handoff_status", "cancel_handoff"],
        correlation_ref: context.trustedContext.executionRef,
      };
    }

    if (toolCall.name === "get_handoff_status") {
      const status = await this.handoffService.getHandoffStatus(
        context.claims.voiceSessionId,
        toolCall.args.handoff_ref,
      );
      if (!status) {
        return {
          tool: "get_handoff_status",
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
          error_message: "Handoff reference not found for this session.",
          data: {},
          correlation_ref: context.trustedContext.executionRef,
        };
      }
      return {
        tool: "get_handoff_status",
        outcome: "ok",
        data: {
          handoff_ref: status.handoffRef,
          status: toPublicHandoffStatus(status.status, status.mediaAcked),
          conversation_mode: status.conversationMode,
          can_cancel: status.canCancel,
          media_acked: status.mediaAcked,
          assigned_agent_id: status.assignedAgentId,
        },
        correlation_ref: context.trustedContext.executionRef,
      };
    }

    // cancel_handoff
    const cancelled = await this.handoffService.cancelHandoff({
      voiceSessionId: context.claims.voiceSessionId,
      handoffRef: toolCall.args.handoff_ref,
      expectedLeaseEpoch: context.claims.leaseEpoch,
    });
    if (!cancelled.ok) {
      return {
        tool: "cancel_handoff",
        outcome: "rejected",
        error_code: cancelled.errorCode,
        error_message: cancelled.message,
        data: { handoff_ref: toolCall.args.handoff_ref },
        correlation_ref: context.trustedContext.executionRef,
      };
    }
    return {
      tool: "cancel_handoff",
      outcome: "ok",
      data: {
        handoff_ref: cancelled.handoffRef,
        status: cancelled.status,
        conversation_mode: cancelled.session.conversationMode ?? "active",
      },
      correlation_ref: context.trustedContext.executionRef,
    };
  }
}

export function toPublicHandoffStatus(
  rawStatus: string,
  mediaAcked: boolean,
): VoiceHandoffPublicStatus {
  if (rawStatus === "connected" || rawStatus === "completed") {
    return mediaAcked ? "connected" : "connecting";
  }
  if (rawStatus === "bridging") {
    return "connecting";
  }
  if (rawStatus === "assigned") {
    return "ringing";
  }
  if (rawStatus === "failed") {
    return "unavailable";
  }
  if (rawStatus === "caller_dropped" || rawStatus === "agent_dropped") {
    return "recovering";
  }
  if (
    rawStatus === "requested" ||
    rawStatus === "queued" ||
    rawStatus === "ringing" ||
    rawStatus === "connecting" ||
    rawStatus === "recovering" ||
    rawStatus === "cancelled" ||
    rawStatus === "unavailable"
  ) {
    return rawStatus;
  }
  return "queued";
}

export function createVoiceHandoffCoordinationPort(
  handoffService: Pick<
    VoiceHandoffService,
    "enqueueWaitingHandoff" | "getHandoffStatus" | "cancelHandoff"
  >,
): VoiceHandoffCoordinationPort {
  return {
    async requestHandoff(
      args,
      ctx: VoiceVerifiedExecutionContext,
    ): Promise<VoiceToolExecutionResult> {
      try {
        const queued = await handoffService.enqueueWaitingHandoff({
          voiceSessionId: ctx.trusted.voiceSessionId,
          initiatedBy: args.initiated_by,
          reasonSummary: args.reason_summary,
          customerGoal: args.customer_goal,
          expectedLeaseEpoch: ctx.trusted.leaseEpoch,
        });
        return {
          tool: "request_handoff",
          outcome: queued.status === "unavailable" ? "unavailable" : "ok",
          data: {
            handoff_ref: queued.handoffRef,
            status: queued.status,
            handoff_version: queued.handoffVersion,
            conversation_mode: queued.conversationMode,
            can_continue_dialogue: queued.conversationMode === "handoff_wait",
            can_cancel: queued.canCancel,
            estimated_wait_seconds: null,
          },
          suggested_next_actions: ["get_handoff_status", "cancel_handoff"],
          correlation_ref: ctx.trusted.executionRef,
        };
      } catch (err) {
        if (err instanceof ApiRequestError) {
          return {
            tool: "request_handoff",
            outcome: "rejected",
            error_code:
              err.code === "VOICE_SESSION_NOT_OWNER"
                ? "OWNER_CHANGED"
                : "RESOURCE_NOT_ACCESSIBLE",
            error_message: err.message,
            data: {},
            correlation_ref: ctx.trusted.executionRef,
          };
        }
        throw err;
      }
    },

    async getHandoffStatus(
      args,
      ctx: VoiceVerifiedExecutionContext,
    ): Promise<VoiceToolExecutionResult> {
      const status = await handoffService.getHandoffStatus(
        ctx.trusted.voiceSessionId,
        args.handoff_ref,
      );
      if (!status) {
        return {
          tool: "get_handoff_status",
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
          error_message: "Handoff reference not found for this session.",
          data: {},
          correlation_ref: ctx.trusted.executionRef,
        };
      }
      const publicStatus = toPublicHandoffStatus(
        status.status,
        status.mediaAcked,
      );
      return {
        tool: "get_handoff_status",
        outcome: "ok",
        data: {
          handoff_ref: status.handoffRef,
          status: publicStatus,
          conversation_mode: status.conversationMode,
          can_cancel: status.canCancel,
          media_acked: status.mediaAcked,
          assigned_agent_id: status.assignedAgentId,
        },
        correlation_ref: ctx.trusted.executionRef,
      };
    },

    async cancelHandoff(
      args,
      ctx: VoiceVerifiedExecutionContext,
    ): Promise<VoiceToolExecutionResult> {
      const cancelled = await handoffService.cancelHandoff({
        voiceSessionId: ctx.trusted.voiceSessionId,
        handoffRef: args.handoff_ref,
        expectedLeaseEpoch: ctx.trusted.leaseEpoch,
      });
      if (!cancelled.ok) {
        return {
          tool: "cancel_handoff",
          outcome: "rejected",
          error_code: cancelled.errorCode,
          error_message: cancelled.message,
          data: { handoff_ref: args.handoff_ref },
          correlation_ref: ctx.trusted.executionRef,
        };
      }
      return {
        tool: "cancel_handoff",
        outcome: "ok",
        data: {
          handoff_ref: cancelled.handoffRef,
          status: cancelled.status,
          conversation_mode: cancelled.session.conversationMode ?? "active",
        },
        correlation_ref: ctx.trusted.executionRef,
      };
    },

    async replaceOpenHandoffForCallback(input) {
      const cancelled = await handoffService.cancelHandoff({
        voiceSessionId: input.voiceSessionId,
        handoffRef: input.handoffRef,
        expectedLeaseEpoch: input.expectedLeaseEpoch,
        replacedByCallbackId: input.callbackRef,
      });
      if (cancelled.ok) {
        return {
          replaced: true,
          status: "cancelled",
        };
      }
      const current = await handoffService.getHandoffStatus(
        input.voiceSessionId,
        input.handoffRef,
      );
      const publicStatus = current
        ? toPublicHandoffStatus(current.status, current.mediaAcked)
        : "connecting";
      return {
        replaced: false,
        status: publicStatus,
        reason: cancelled.errorCode,
      };
    },
  };
}
